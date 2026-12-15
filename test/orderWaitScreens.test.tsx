// A paid buy order the seller never confirms. The protocol's keeper cancels it
// once its paid window (`getOrderExpiresAt`) passes. Before this, the widget
// showed "Verifying your payment, usually under a minute" with no end for
// those minutes, then "Order cancelled. You were not charged." to a user who
// may well have paid. Leaked orders 923331 and 923368 (11 Dec 2026) ran
// exactly this path.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import {
  reducer,
  INITIAL,
  cancelReasonFromChain,
  paidWindowSeconds,
  paidDeadlineLocalMs,
  strongerCancelReason,
  DEFAULT_PAID_EXPIRY_S,
} from "../src/core/order-machine";

describe("paid deadline + cancel reason (pure)", () => {
  const accepted = { ...INITIAL, phase: "accepted" as const, orderId: "42" };

  it("PAID moves to paid; the deadline arrives with a later PAID and then sticks", () => {
    const paid = reducer(accepted, { type: "PAID" });
    expect(paid.phase).toBe("paid");
    expect(paid.paidDeadlineMs).toBeNull();
    const synced = reducer(paid, { type: "PAID", deadlineMs: 1_800_000_000_000 });
    expect(synced.paidDeadlineMs).toBe(1_800_000_000_000);
    expect(reducer(synced, { type: "PAID" }).paidDeadlineMs).toBe(1_800_000_000_000);
  });

  it("a late PAID never pulls a finished order back to the paid screen", () => {
    const paid = reducer(accepted, { type: "PAID" });
    const completed = reducer(paid, { type: "COMPLETED" });
    expect(reducer(completed, { type: "PAID", deadlineMs: 1 })).toBe(completed);
    const cancelled = reducer(paid, { type: "CANCELLED" });
    expect(reducer(cancelled, { type: "PAID", deadlineMs: 1 })).toBe(cancelled);
  });

  it("the paid window mirrors the contract: unset config means the 600s default", () => {
    // Live INR / BRL / ARS config on 11 Dec 2026.
    expect(paidWindowSeconds({ placedExpiry: 180, paidExpiry: 300 })).toBe(300n);
    expect(paidWindowSeconds({ placedExpiry: 0, paidExpiry: 0 })).toBe(DEFAULT_PAID_EXPIRY_S);
    // placedExpiry 0 means unset even if paidExpiry has a value.
    expect(paidWindowSeconds({ placedExpiry: 0, paidExpiry: 120 })).toBe(600n);
  });

  it("the deadline is the time left on chain, so a skewed device clock doesn't matter", () => {
    // Paid at chain time 1000, window 300, chain now 1100 → 200s left,
    // whatever the device clock says.
    expect(paidDeadlineLocalMs(1000n, 300n, 1100n, 5_000_000)).toBe(5_000_000 + 200_000);
    expect(paidDeadlineLocalMs(1000n, 300n, 1100n, 9_999_000)).toBe(9_999_000 + 200_000);
  });

  it("a lagging node's older block never adds time beyond the window", () => {
    // Block from before the paid tx: count the full window, not more.
    expect(paidDeadlineLocalMs(1000n, 300n, 980n, 5_000_000)).toBe(5_000_000 + 300_000);
  });

  it("the cancel reason is the furthest stage the chain or this widget saw", () => {
    // Lagging node / legacy order: chain says not-matched, the widget saw paid.
    expect(strongerCancelReason("not-matched", "paid")).toBe("payment-unconfirmed");
    expect(strongerCancelReason("after-accept", "paid")).toBe("payment-unconfirmed");
    // Resumed order: the widget was only on "placed", the chain knows it was paid.
    expect(strongerCancelReason("payment-unconfirmed", "placed")).toBe("payment-unconfirmed");
    expect(strongerCancelReason("not-matched", "placed")).toBe("not-matched");
    // A user cancel never hides that a seller had taken the order.
    expect(strongerCancelReason("user", "accepted")).toBe("after-accept");
    expect(strongerCancelReason("user", "placed")).toBe("user");
  });

  it("CANCELLED from the paid phase is an unconfirmed payment, never 'not charged'", () => {
    const paid = reducer(accepted, { type: "PAID" });
    expect(reducer(paid, { type: "CANCELLED" }).cancelReason).toBe("payment-unconfirmed");
  });

  it("CANCELLED from accepted is an expired window; from placed, no match", () => {
    expect(reducer(accepted, { type: "CANCELLED" }).cancelReason).toBe("after-accept");
    const placed = { ...INITIAL, phase: "placed" as const, orderId: "42" };
    expect(reducer(placed, { type: "CANCELLED" }).cancelReason).toBe("not-matched");
  });

  it("a user cancel before any match says 'user'; after a match it can't claim 'not charged'", () => {
    const placed = { ...INITIAL, phase: "placed" as const, orderId: "42" };
    expect(reducer(placed, { type: "CANCELLED", reason: "user" }).cancelReason).toBe("user");
    expect(reducer(accepted, { type: "CANCELLED", reason: "user" }).cancelReason).toBe("after-accept");
  });

  it("a deadline read for one order never lands on another", () => {
    const placedB = { ...INITIAL, phase: "placed" as const, orderId: "B" };
    expect(reducer(placedB, { type: "PLACED_DEADLINE", deadlineMs: 1, orderId: "A" })).toBe(placedB);
    expect(reducer(placedB, { type: "PLACED_DEADLINE", deadlineMs: 1, orderId: "B" }).placedDeadlineMs).toBe(1);
    const paidB = { ...placedB, phase: "paid" as const };
    expect(reducer(paidB, { type: "PAID", deadlineMs: 1, orderId: "A" })).toBe(paidB);
  });

  it("a late form-phase read can't clear a resumed order mid-flow", () => {
    const placed = { ...INITIAL, phase: "placed" as const, orderId: "42" };
    expect(reducer(placed, { type: "RESUMABLE_CLEARED" })).toBe(placed);
  });

  it("a late ACCEPTED never pulls a cancelled order back to the payment details", () => {
    const placed = { ...INITIAL, phase: "placed" as const, orderId: "42" };
    const cancelled = reducer(placed, { type: "CANCELLED", reason: "user" });
    const late = reducer(cancelled, {
      type: "ACCEPTED", fiatAmount: 1n, usdcAmount: 1n, currency: "BRL", fee: 0n, actualUsdcAmount: 1n, acceptedTimestamp: 1n,
    });
    expect(late).toBe(cancelled);
  });

  it("a late ACCEPTED never pulls a paid order back to 'I've paid'", () => {
    const paid = reducer(accepted, { type: "PAID" });
    const late = reducer(paid, {
      type: "ACCEPTED", fiatAmount: 1n, usdcAmount: 1n, currency: "BRL", fee: 0n, actualUsdcAmount: 1n, acceptedTimestamp: 1n,
    });
    expect(late).toBe(paid);
  });

  it("a repeat CANCELLED only strengthens the reason, never weakens it", () => {
    const paid = reducer(accepted, { type: "PAID" });
    const first = reducer(paid, { type: "CANCELLED" });
    expect(reducer(first, { type: "CANCELLED", reason: "not-matched" })).toBe(first);
    const placed = { ...INITIAL, phase: "placed" as const, orderId: "42" };
    const weak = reducer(placed, { type: "CANCELLED", reason: "not-matched" });
    expect(reducer(weak, { type: "CANCELLED", reason: "payment-unconfirmed" }).cancelReason).toBe("payment-unconfirmed");
  });

  it("reads the reason from the chain's timestamps (a cancel keeps them)", () => {
    expect(cancelReasonFromChain(0n, 0n)).toBe("not-matched");
    expect(cancelReasonFromChain(0n, 0n, `0x${"0".repeat(40)}`)).toBe("not-matched");
    expect(cancelReasonFromChain(0n, 0n, "0x1111111111111111111111111111111111111111")).toBe("after-accept");
    expect(cancelReasonFromChain(1_796_992_938n, 0n)).toBe("after-accept");
    expect(cancelReasonFromChain(1_796_992_938n, 1_796_992_946n)).toBe("payment-unconfirmed");
  });
});

// ─── Rendered screens ───────────────────────────────────────────────────
// Demo mode walks placed → accepted → paid → completed on timers. The real hook
// is wrapped so a test can pin the state once the order reaches "paid".
const override = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
  // Applied while the demo order sits in "placed" (the matching wait).
  placed: null as null | Record<string, unknown>,
  dropMissingOrder: null as null | (() => void),
}));

vi.mock("../src/core/order-machine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/order-machine")>();
  return {
    ...actual,
    useOrderMachine: (opts: Parameters<typeof actual.useOrderMachine>[0]) => {
      const m = actual.useOrderMachine(opts);
      if (override.placed && m.state.phase === "placed") {
        return {
          ...m, state: { ...m.state, ...override.placed },
          ...(override.dropMissingOrder ? { dropMissingOrder: override.dropMissingOrder } : {}),
        };
      }
      return override.current && (m.state.phase === "paid" || m.state.phase === "completed")
        ? { ...m, state: { ...m.state, ...override.current } }
        : m;
    },
  };
});

import { Checkout } from "../src/widgets/Checkout";

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const stubSigner = {
  address: "0xe35DccC12404638B4e733881Df6D57D07B5d70E2" as `0x${string}`,
  sendTransaction: vi.fn(async () => ({ hash: "0xtx" as `0x${string}` })),
};

function renderCheckout(extra: Record<string, unknown> = {}) {
  return render(
    <Checkout
      {...extra}
      demo
      mode="modal"
      open
      currency="BRL"
      productName="Test order"
      usdcAmount={50n * 1_000_000n}
      signer={stubSigner as never}
      placeOrder={async () => ({ orderId: "demo1", txHash: "0xdemo" })}
    />,
  );
}

/** Places the order, waits for the demo accept, then marks it paid. */
async function reachPaidPhase() {
  fireEvent.click(screen.getByRole("button", { name: /pay/i }));
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });
  await screen.findByText(/Pay exactly/i);
  const [cta] = screen.getAllByRole("button", { name: /I've sent|I've made the payment/i, hidden: true });
  await act(async () => {
    fireEvent.click(cta);
  });
}

describe("Checkout — paid order the seller doesn't confirm", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    override.current = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows how long the seller has to confirm, not an open-ended spinner", async () => {
    override.current = {
      phase: "paid",
      paidDeadlineMs: Date.now() + 200_000,
    };
    renderCheckout();
    await reachPaidPhase();

    expect(screen.getByText("Verifying your payment")).toBeInTheDocument();
    expect(screen.getByText(/The seller has 3:\d\d to confirm they received BRL/)).toBeInTheDocument();
    expect(screen.queryByText(/Usually under a minute/)).not.toBeInTheDocument();
  });

  it("before the deadline is read, waits without claiming the time ran out", async () => {
    override.current = { phase: "paid", paidDeadlineMs: null };
    renderCheckout();
    await reachPaidPhase();

    expect(screen.getByText("Verifying your payment")).toBeInTheDocument();
    expect(screen.getByText(/Waiting for the seller to confirm/)).toBeInTheDocument();
    expect(screen.queryByText("Seller hasn't confirmed")).not.toBeInTheDocument();
  });

  it("says the window ran out, warns against paying again, and gives the order number", async () => {
    override.current = {
      phase: "paid",
      paidDeadlineMs: Date.now() - 5_000,
    };
    renderCheckout();
    await reachPaidPhase();

    expect(screen.getByText("Seller hasn't confirmed")).toBeInTheDocument();
    expect(screen.getByText(/Don't send the money again/)).toBeInTheDocument();
    expect(screen.getByText(/^Order #demo\d+$/)).toBeInTheDocument();
    expect(screen.queryByText("Verifying your payment")).not.toBeInTheDocument();
  });

  it("a paid order the protocol cancelled never says 'You were not charged'", async () => {
    override.current = { phase: "cancelled", cancelReason: "payment-unconfirmed" };
    renderCheckout();
    await reachPaidPhase();

    expect(screen.getByText("Payment not confirmed")).toBeInTheDocument();
    expect(screen.getByText(/cancelled before the seller confirmed your payment/)).toBeInTheDocument();
    expect(screen.getByText(/^Order #demo\d+$/)).toBeInTheDocument();
    expect(screen.queryByText(/You were not charged/)).not.toBeInTheDocument();
  });

  it("an accepted order whose window closed tells a user who paid what to do", async () => {
    override.current = { phase: "cancelled", cancelReason: "after-accept" };
    renderCheckout();
    await reachPaidPhase();

    expect(screen.getByText(/cancelled before a payment was confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/^Order #demo\d+$/)).toBeInTheDocument();
    expect(screen.queryByText(/You were not charged/)).not.toBeInTheDocument();
  });

  it("an order no seller took still says 'You were not charged'", async () => {
    override.current = { phase: "cancelled", cancelReason: "not-matched" };
    renderCheckout();
    await reachPaidPhase();

    expect(screen.getByText(/You were not charged/)).toBeInTheDocument();
    expect(screen.queryByText(/^Order #demo\d+$/)).not.toBeInTheDocument();
  });
});

// Demo mode sits in "placed" for 5s before the fake accept; these tests stay
// inside that window and pin the matching-wait state.
describe("Checkout — matching wait", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    override.placed = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function placeOnly() {
    fireEvent.click(screen.getByRole("button", { name: /pay/i }));
    await act(async () => {
      vi.advanceTimersByTime(10);
    });
  }

  it("says when an untaken order is cancelled, and that nothing is charged", async () => {
    override.placed = { placedDeadlineMs: Date.now() + 150_000 };
    renderCheckout();
    await placeOnly();

    expect(screen.getByText("Matching your order")).toBeInTheDocument();
    expect(screen.getByText(/If no one takes it within 2:\d\d, it's cancelled automatically and you won't be charged/)).toBeInTheDocument();
  });

  it("once the window has passed: no seller took it, nothing to pay, and a way to cancel now", async () => {
    override.placed = { placedDeadlineMs: Date.now() - 1_000 };
    renderCheckout();
    await placeOnly();

    expect(screen.getByText("No seller took this order")).toBeInTheDocument();
    expect(screen.getByText(/don't need to pay anything/)).toBeInTheDocument();
    expect(screen.queryByText("Matching your order")).not.toBeInTheDocument();

    override.placed = null;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Cancel it now/i }));
    });
    expect(await screen.findByText(/You were not charged/)).toBeInTheDocument();
  });

  it("an order the network doesn't have fails clearly instead of matching forever", async () => {
    override.placed = { orderMissing: true };
    renderCheckout();
    await placeOnly();

    expect(screen.getByText("Can't find this order")).toBeInTheDocument();
    expect(screen.queryByText("Matching your order")).not.toBeInTheDocument();
    // No promise that nothing is owed (the id may live on another deployment):
    // say not to pay, and give the order number for support.
    expect(screen.getByText(/Don't send money for it/)).toBeInTheDocument();
    expect(screen.queryByText(/nothing is owed/)).not.toBeInTheDocument();
    expect(screen.getByText(/^Order #demo\d+$/)).toBeInTheDocument();
  });

  it("closing the missing-order screen with the header × also drops the dead id", async () => {
    override.placed = { orderMissing: true };
    const drop = vi.fn();
    override.dropMissingOrder = drop;
    const onClose = vi.fn();
    renderCheckout({ onClose });
    await placeOnly();
    fireEvent.click(screen.getByRole("button", { name: "×" }));
    expect(drop).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    override.dropMissingOrder = null;
  });

  it("failing status reads show a notice while the poll keeps trying", async () => {
    override.placed = { statusUnreachable: true };
    renderCheckout();
    await placeOnly();

    expect(screen.getByRole("status")).toHaveTextContent(/Can't reach the network to check this order/);
    expect(screen.getByText("Matching your order")).toBeInTheDocument();
  });
});

describe("Checkout — cancelling after the payment details were shown", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("never says 'not charged', and gives the order number for support", async () => {
    renderCheckout();
    fireEvent.click(screen.getByRole("button", { name: /pay/i }));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await screen.findByText(/Pay exactly/i);

    fireEvent.click(screen.getByRole("button", { name: /^Cancel order$/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Yes, cancel/i }));
    });

    expect(await screen.findByText(/cancelled before a payment was confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/^Order #demo\d+$/)).toBeInTheDocument();
    expect(screen.queryByText(/You were not charged/)).not.toBeInTheDocument();
  });
});
