// The order poll against a stubbed chain: the waits it now gives an end to.
//   • Matching (PLACED): ends at placed time + the currency's placed window.
//     The live keeper cancels unmatched buy orders 181-239s after placement
//     (85 of 85 checked, 9-11 Dec 2026); the screen used to say only
//     "typically 2-3 minutes".
//   • An id the Diamond has no order for reads as PLACED with a zero placed
//     time and is never cancelled: that used to be "Matching" forever.
//   • Failing status reads were swallowed silently.
//   • Paid: ends at paid time + the currency's paid window.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const readContract = vi.fn();
const getBlock = vi.fn();
const waitForTransactionReceipt = vi.fn();

vi.mock("viem", async () => {
  const actual = await vi.importActual<typeof import("viem")>("viem");
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({ readContract, getBlock, waitForTransactionReceipt })),
  };
});

import { stringToHex, ContractFunctionRevertedError, ContractFunctionZeroDataError, HttpRequestError } from "viem";
import { setActiveOrder, getActiveOrder } from "../src/core/active-orders-store";
import {
  useOrderMachine,
  ORDER_MISSING_AFTER_READS,
  ORDER_MISSING_AFTER_MS,
  STATUS_UNREACHABLE_AFTER_FAILURES,
  EXPIRY_CONFIG_TRIES,
} from "../src/core/order-machine";

const DIAMOND = "0x4cad6eC90e65baBec9335cAd728DDC610c316368" as const;
const BRL = stringToHex("BRL", { size: 32 });
const signer = {
  address: "0xe35DccC12404638B4e733881Df6D57D07B5d70E2" as `0x${string}`,
  sendTransaction: vi.fn(),
};

type Chain = {
  status: number;
  placedTimestamp: bigint;
  acceptedTimestamp?: bigint;
  paidTimestamp?: bigint;
  expiry?: { placedExpiry: number; acceptedExpiry: number; paidExpiry: number };
  fail?: boolean;
  // Reads answer after this long, from the chain state when they were sent.
  delayMs?: number;
  acceptedMerchant?: string;
  // getOrderExpiry only: "transport" = RPC error (retry), "revert" = no
  // getter, "empty" = a node answered "0x" (retry), "otherRevert" = a bare
  // "execution reverted" from a node (retry).
  expiryError?: "transport" | "revert" | "empty" | "otherRevert";
};
let chain: Chain;
const CHAIN_NOW = 1_797_000_000n;
// 3s polls it takes to call an order missing (10 reads over 3 minutes).
const MISSING_POLLS = Math.max(ORDER_MISSING_AFTER_READS, Math.ceil(ORDER_MISSING_AFTER_MS / 3000));

function wire() {
  readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
    const sent = chain;
    if (sent.delayMs) await new Promise((r) => setTimeout(r, sent.delayMs));
    const chainNow = chain;
    chain = sent;
    try {
      return answer(functionName);
    } finally {
      chain = chainNow;
    }
  });
  const answer = (functionName: string) => {
    if (chain.fail) throw new HttpRequestError({ url: "https://rpc.test", details: "request limit reached" });
    switch (functionName) {
      case "getOrdersById":
        return {
          status: chain.status,
          placedTimestamp: chain.placedTimestamp,
          currency: chain.placedTimestamp === 0n ? `0x${"0".repeat(64)}` : BRL,
          amount: 50_000_000n,
          fiatAmount: 295_000_000n,
          encUpi: "",
          acceptedMerchant: chain.acceptedMerchant ?? `0x${"0".repeat(40)}`,
        };
      case "getAdditionalOrderDetails":
        return {
          fixedFeePaid: 0n, tipsPaid: 0n,
          acceptedTimestamp: chain.acceptedTimestamp ?? 0n,
          paidTimestamp: chain.paidTimestamp ?? 0n,
          reserved2: 0n, actualUsdtAmount: 0n, actualFiatAmount: 0n,
        };
      case "getOrderExpiry":
        if (chain.expiryError === "transport") throw new Error("request limit reached");
        if (chain.expiryError === "revert") {
          // What the prod Diamond answers for a selector it doesn't have.
          throw new ContractFunctionRevertedError({ abi: [], functionName: "getOrderExpiry", message: "Diamond: Function does not exist" });
        }
        if (chain.expiryError === "otherRevert") {
          throw new ContractFunctionRevertedError({ abi: [], functionName: "getOrderExpiry", message: "execution reverted" });
        }
        if (chain.expiryError === "empty") throw new ContractFunctionZeroDataError({ functionName: "getOrderExpiry" });
        return chain.expiry ?? { placedExpiry: 180, acceptedExpiry: 300, paidExpiry: 300 };
      default:
        throw new Error(`unexpected read ${functionName}`);
    }
  };
  getBlock.mockImplementation(async () => {
    if (chain.fail) throw new HttpRequestError({ url: "https://rpc.test", details: "request limit reached" });
    return { timestamp: CHAIN_NOW };
  });
}

const expiryReads = () => readContract.mock.calls.filter(([a]) => (a as { functionName: string }).functionName === "getOrderExpiry").length;

function track(orderId = "923999", extra: Partial<Parameters<typeof useOrderMachine>[0]> = {}) {
  return renderHook(() =>
    useOrderMachine({ orderId, signer: signer as never, chainId: 8453, diamondAddress: DIAMOND, ...extra }),
  );
}

/** Lets the initial fetch and `n` 3s polls run. */
async function polls(n: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
  }
}

describe("order poll: waits get an end", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    readContract.mockReset();
    getBlock.mockReset();
    wire();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a waiting order gets its matching deadline from chain time, not the device clock", async () => {
    // Placed 60s ago on chain, 180s window → 120s left, measured from now.
    chain = { status: 0, placedTimestamp: CHAIN_NOW - 60n };
    const { result } = track();
    await polls(0);
    const left = result.current.state.placedDeadlineMs! - Date.now();
    expect(left).toBeGreaterThan(119_000);
    expect(left).toBeLessThanOrEqual(120_000);
    expect(result.current.state.orderMissing).toBe(false);
  });

  it("a currency with no expiry config gets the contract's 180s default", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW, expiry: { placedExpiry: 0, acceptedExpiry: 0, paidExpiry: 0 } };
    const { result } = track();
    await polls(0);
    expect(result.current.state.placedDeadlineMs! - Date.now()).toBeGreaterThan(179_000);
  });

  it("an id the Diamond has no order for is reported missing after a few reads, not on the first", async () => {
    chain = { status: 0, placedTimestamp: 0n };
    const { result } = track();
    // Ten empty reads in 30s is a lagging node, not a missing order.
    await polls(ORDER_MISSING_AFTER_READS);
    expect(result.current.state.orderMissing).toBe(false);
    await polls(MISSING_POLLS - ORDER_MISSING_AFTER_READS - 2);
    expect(result.current.state.orderMissing).toBe(false);
    await polls(2);
    expect(result.current.state.orderMissing).toBe(true);
    expect(result.current.state.placedDeadlineMs).toBeNull();
  });

  it("a run of failed reads says so on screen, and clears when reads work again", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW, fail: true };
    const { result } = track();
    await polls(STATUS_UNREACHABLE_AFTER_FAILURES - 2);
    expect(result.current.state.statusUnreachable).toBe(false);
    await polls(2);
    expect(result.current.state.statusUnreachable).toBe(true);
    chain = { ...chain, fail: false };
    await polls(1);
    expect(result.current.state.statusUnreachable).toBe(false);
  });

  it("a paid order gets the seller's deadline: paid time + the paid window", async () => {
    chain = {
      status: 2,
      placedTimestamp: CHAIN_NOW - 100n,
      acceptedTimestamp: CHAIN_NOW - 90n,
      paidTimestamp: CHAIN_NOW - 30n,
    };
    const { result } = track();
    await polls(0);
    expect(result.current.state.phase).toBe("paid");
    const left = result.current.state.paidDeadlineMs! - Date.now();
    expect(left).toBeGreaterThan(269_000);
    expect(left).toBeLessThanOrEqual(270_000);
  });

  it("a cancelled order that had been marked paid is labelled an unconfirmed payment", async () => {
    chain = {
      status: 4,
      placedTimestamp: CHAIN_NOW - 400n,
      acceptedTimestamp: CHAIN_NOW - 390n,
      paidTimestamp: CHAIN_NOW - 380n,
    };
    const { result } = track();
    await polls(0);
    expect(result.current.state.phase).toBe("cancelled");
    expect(result.current.state.cancelReason).toBe("payment-unconfirmed");
  });

  it("an unmatched order the keeper cancelled is 'not matched' (the not-charged copy)", async () => {
    chain = { status: 4, placedTimestamp: CHAIN_NOW - 200n };
    const { result } = track();
    await polls(0);
    expect(result.current.state.cancelReason).toBe("not-matched");
  });

  it("a cancelled legacy order (no timestamps) that a seller had taken never says 'not charged'", async () => {
    chain = { status: 4, placedTimestamp: CHAIN_NOW - 900n, acceptedMerchant: "0x1111111111111111111111111111111111111111" };
    const { result } = track();
    await polls(0);
    expect(result.current.state.cancelReason).toBe("after-accept");
  });

  it("a failed config read is retried, never swapped for the default window", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW, expiry: { placedExpiry: 120, acceptedExpiry: 300, paidExpiry: 300 }, expiryError: "transport" };
    const { result } = track();
    await polls(4);
    expect(result.current.state.placedDeadlineMs).toBeNull();
    chain = { ...chain, expiryError: undefined };
    await polls(1);
    // The configured 120s, not the 180s default.
    const left = result.current.state.placedDeadlineMs! - Date.now();
    expect(left).toBeGreaterThan(100_000);
    expect(left).toBeLessThanOrEqual(120_000);
  });

  it("a Diamond without the config getter shows no countdown, and stops asking", async () => {
    // An older Diamond uses one global expiry this widget can't read, so the
    // contract's per-currency defaults would be a wrong promise.
    chain = { status: 0, placedTimestamp: CHAIN_NOW, expiryError: "revert" };
    const { result } = track();
    await polls(3);
    expect(result.current.state.placedDeadlineMs).toBeNull();
    expect(expiryReads()).toBe(1);
  });

  it("a revert other than 'no such function' is retried, not taken as 'no getter'", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW, expiry: { placedExpiry: 120, acceptedExpiry: 300, paidExpiry: 300 }, expiryError: "otherRevert" };
    const { result } = track();
    // One read short of the cap.
    await polls(EXPIRY_CONFIG_TRIES - 2);
    expect(result.current.state.placedDeadlineMs).toBeNull();
    chain = { ...chain, expiryError: undefined };
    await polls(1);
    expect(result.current.state.placedDeadlineMs! - Date.now()).toBeLessThanOrEqual(120_000);
  });

  it("a paid order whose paid time reads as 0 (node a block behind) keeps asking until it gets one", async () => {
    chain = { status: 2, placedTimestamp: CHAIN_NOW - 200n, acceptedTimestamp: CHAIN_NOW - 100n, paidTimestamp: 0n };
    const { result } = track();
    await polls(0);
    expect(result.current.state.phase).toBe("paid");
    expect(result.current.state.paidDeadlineMs).toBeNull();
    chain = { ...chain, paidTimestamp: CHAIN_NOW - 30n };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.state.paidDeadlineMs! - Date.now()).toBeGreaterThan(260_000);
  });

  it("a config getter that keeps answering '0x' is given up on after a few tries: no countdown, no more reads", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW, expiryError: "empty" };
    const { result } = track();
    await polls(EXPIRY_CONFIG_TRIES - 1);
    expect(expiryReads()).toBe(EXPIRY_CONFIG_TRIES);
    await polls(3);
    expect(expiryReads()).toBe(EXPIRY_CONFIG_TRIES);
    expect(result.current.state.placedDeadlineMs).toBeNull();
  });

  it("a host id that isn't a number is 'can't find this order' at once, not a network problem", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW };
    const { result } = track("ord_abc");
    await polls(STATUS_UNREACHABLE_AFTER_FAILURES + 2);
    expect(result.current.state.statusUnreachable).toBe(false);
    expect(result.current.state.orderMissing).toBe(true);
  });

  it("order reads that fail at the contract (wrong Diamond) end on 'can't find this order', not a network notice", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW };
    readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
      throw new ContractFunctionZeroDataError({ functionName });
    });
    const { result } = track();
    await polls(MISSING_POLLS);
    expect(result.current.state.statusUnreachable).toBe(false);
    expect(result.current.state.orderMissing).toBe(true);
  });

  it("a hex order id is read like any other, not called missing", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW - 60n };
    const { result } = track("0xe1f0f");
    await polls(1);
    expect(result.current.state.orderMissing).toBe(false);
    expect(result.current.state.placedDeadlineMs).not.toBeNull();
  });

  it("flaky config answers are never cached: a later read still gets the real window", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW - 200n, expiry: { placedExpiry: 120, acceptedExpiry: 300, paidExpiry: 300 }, expiryError: "empty" };
    const { result } = track();
    await polls(EXPIRY_CONFIG_TRIES - 1);
    // The matching wait gives up on a countdown...
    expect(result.current.state.placedDeadlineMs).toBeNull();
    // ...but nothing is cached: the paid wait, once the node answers, uses
    // the configured 300s (270s left), not the 600s default.
    chain = { ...chain, expiryError: undefined, status: 2, acceptedTimestamp: CHAIN_NOW - 100n, paidTimestamp: CHAIN_NOW - 30n };
    await polls(1);
    expect(result.current.state.phase).toBe("paid");
    const left = result.current.state.paidDeadlineMs! - Date.now();
    expect(left).toBeGreaterThan(260_000);
    expect(left).toBeLessThanOrEqual(270_000);
  });

  it("an empty answer from the config getter is retried, not taken as 'no getter'", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW, expiry: { placedExpiry: 120, acceptedExpiry: 300, paidExpiry: 300 }, expiryError: "empty" };
    const { result } = track();
    // One read short of the cap.
    await polls(EXPIRY_CONFIG_TRIES - 2);
    expect(result.current.state.placedDeadlineMs).toBeNull();
    chain = { ...chain, expiryError: undefined };
    await polls(1);
    expect(result.current.state.placedDeadlineMs! - Date.now()).toBeLessThanOrEqual(120_000);
  });

  it("a stored resumable id with no order behind it is dropped, so Pay places a new order", async () => {
    const key = { user: signer.address, chainId: 8453, currency: "BRL", usdcAmount: 50_000_000n };
    setActiveOrder(key, { orderId: "999999999", txHash: "0xabc" });
    chain = { status: 0, placedTimestamp: 0n };
    const { result } = renderHook(() =>
      useOrderMachine({
        signer: signer as never, chainId: 8453, diamondAddress: DIAMOND,
        selectedCurrency: { symbol: "BRL", circleId: 1n } as never,
        usdcAmount: 50_000_000n,
        placeOrder: vi.fn(),
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.state.orderId).toBe("999999999");
    for (let i = 0; i <= Math.ceil(ORDER_MISSING_AFTER_MS / 8000); i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8000);
      });
    }
    expect(result.current.state.orderId).toBeNull();
    expect(getActiveOrder(key)).toBeNull();
  });

  it("leaving the missing-order screen keeps a different, live order in the resume store", async () => {
    const key = { user: signer.address, chainId: 8453, currency: "BRL", usdcAmount: 50_000_000n };
    setActiveOrder(key, { orderId: "111", txHash: "0xabc" });
    chain = { status: 0, placedTimestamp: 0n };
    const { result } = renderHook(() =>
      useOrderMachine({
        orderId: "923999", signer: signer as never, chainId: 8453, diamondAddress: DIAMOND,
        selectedCurrency: { symbol: "BRL", circleId: 1n } as never,
        usdcAmount: 50_000_000n,
      }),
    );
    await polls(MISSING_POLLS);
    expect(result.current.state.orderMissing).toBe(true);
    act(() => result.current.startNewPayment());
    expect(getActiveOrder(key)?.orderId).toBe("111");
  });

  it("'Cancel it now' losing the race to the keeper ends on the cancelled screen, not an error, and tells the host once", async () => {
    chain = { status: 0, placedTimestamp: CHAIN_NOW - 200n };
    const onCancel = vi.fn();
    const { result } = renderHook(() =>
      useOrderMachine({ orderId: "923999", signer: signer as never, chainId: 8453, diamondAddress: DIAMOND, onCancel }),
    );
    await polls(0);
    expect(result.current.state.phase).toBe("placed");
    // The keeper cancels first; the user's cancel tx then fails.
    chain = { ...chain, status: 4 };
    signer.sendTransaction.mockRejectedValueOnce(new Error("execution reverted: OrderStatusInvalid"));
    await act(async () => {
      await result.current.cancelOrder();
    });
    expect(result.current.state.phase).toBe("cancelled");
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.cancelReason).toBe("not-matched");
    await polls(2);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("'I've paid' shows the seller's countdown at once, from the paid tx's block", async () => {
    chain = { status: 1, placedTimestamp: CHAIN_NOW - 200n, acceptedTimestamp: CHAIN_NOW - 60n };
    const { result } = track();
    await polls(0);
    expect(result.current.state.phase).toBe("accepted");
    signer.sendTransaction.mockResolvedValueOnce({ hash: "0xpaid" });
    waitForTransactionReceipt.mockResolvedValueOnce({ status: "success", blockNumber: 123n });
    await act(async () => {
      await result.current.markPaid();
    });
    expect(result.current.state.phase).toBe("paid");
    // Paid at the receipt block (CHAIN_NOW), 300s window, chain head CHAIN_NOW.
    const left = result.current.state.paidDeadlineMs! - Date.now();
    expect(left).toBeGreaterThan(299_000);
    expect(left).toBeLessThanOrEqual(300_000);
  });

  it("a read of the old order still in flight when the user leaves the missing screen doesn't land on the form", async () => {
    chain = { status: 0, placedTimestamp: 0n };
    const { result } = track("923999", { placeOrder: vi.fn() });
    await polls(MISSING_POLLS);
    expect(result.current.state.orderMissing).toBe(true);
    // The order shows up as ACCEPTED, but that answer is slow (12s).
    chain = { status: 1, placedTimestamp: CHAIN_NOW - 200n, acceptedTimestamp: CHAIN_NOW - 10n, delayMs: 12_000 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    act(() => result.current.startNewPayment());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(result.current.state.phase).toBe("checkout");
    expect(result.current.state.orderId).toBeNull();
  });

  it("'Start a new payment' leaves the missing-order screen for the form, with no onCancel (nothing was cancelled)", async () => {
    chain = { status: 0, placedTimestamp: 0n };
    const onCancel = vi.fn();
    const { result } = renderHook(() =>
      useOrderMachine({ orderId: "923999", signer: signer as never, chainId: 8453, diamondAddress: DIAMOND, onCancel, placeOrder: vi.fn() }),
    );
    await polls(MISSING_POLLS);
    expect(result.current.state.orderMissing).toBe(true);
    act(() => result.current.startNewPayment());
    expect(onCancel).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("checkout");
    expect(result.current.state.orderId).toBeNull();
  });

  it("a tracking-only widget (no placeOrder) keeps watching the id after Close, and follows it if it turns up", async () => {
    chain = { status: 0, placedTimestamp: 0n };
    const { result } = track();
    await polls(MISSING_POLLS);
    act(() => result.current.dropMissingOrder());
    expect(result.current.state.orderId).toBe("923999");
    chain = { status: 1, placedTimestamp: CHAIN_NOW - 200n, acceptedTimestamp: CHAIN_NOW - 10n };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(result.current.state.phase).toBe("accepted");
  });
});
