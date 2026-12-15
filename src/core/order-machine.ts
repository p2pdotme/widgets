import { useReducer, useCallback, useEffect, useMemo, useRef } from "react";
import { createPublicClient, http, encodeFunctionData, fromHex, stringToHex, BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError } from "viem";
import { baseSepolia, base } from "viem/chains";
import {
  decryptPaymentAddress,
  createLocalStorageRelayStore,
  createRelayIdentity,
  createOrders,
  type RelayIdentity,
} from "@p2pdotme/sdk/orders";

// SDK 1.1.3 dropped the singleton `getRelayIdentity` from /payload.
// Resolve the identity from localStorage (creating one if needed), cached.
let cachedIdentity: RelayIdentity | null = null;
async function resolveIdentity(): Promise<RelayIdentity> {
  if (cachedIdentity) return cachedIdentity;
  const store = createLocalStorageRelayStore();
  let id = await store.get();
  if (!id) { id = createRelayIdentity(); await store.set(id); }
  cachedIdentity = id;
  return id;
}

import type { CheckoutSigner, CheckoutPhase, PlaceOrderResult, PlaceOrderContext, CurrencyOption, PendingOrderSummary, ScreeningConfig, LivenessConfig } from "../types";
import { OrderStatus } from "../types";
import { DIAMOND_ABI, readSmallOrderFixedFee, LIVENESS_GATE_ABI, fetchLivenessStatus } from "./contracts";
import { DEMO_FIAT_RATE } from "./config";
import { processB2BBuyOrder } from "./b2b-fraud-engine";
import { getActiveOrder, setActiveOrder, removeActiveOrder, keyFor, type ActiveOrderKey } from "./active-orders-store";
import { deriveGate } from "./credit-math";
import { grossFiatForOrder, computeAmountResolution, type AmountResolution } from "./price-math";
import { keepOnlyB2BPending } from "./b2b-orders";
import { computeLivenessGate, createLivenessSession, redeemLivenessAttestation, openVerifyPopup } from "./liveness";
import {
  toP2PError,
  noEligibleMerchantsError,
  missingRoutingInputsError,
  type P2PErrorContext,
} from "./errors";

// Decrypt the merchant's payment address and record the outcome. Shared by the
// poll loop and the resume path. Any failure, a Result-Err (the order was
// encrypted to a relay identity this browser no longer holds) or a throw
// (resolveIdentity reads localStorage, which throws on corrupt identity JSON or
// in a storage-blocked iframe), becomes DECRYPT_FAILED. Both call sites run
// after ACCEPTED has set `acceptedTimestamp`, so the poll never comes back to
// retry: without this, a throw left the screen on "Decrypting…" for good, and
// an Err put the old "Session changed" placeholder where the address goes,
// where it was copyable and QR-encoded as if it were a payee.
// Exported for unit tests (not re-exported from the package entrypoints).
export async function decryptAndDispatch(
  encUpi: string,
  dispatch: (action: OrderAction) => void,
): Promise<void> {
  try {
    const recipientIdentity = await resolveIdentity();
    const result = await decryptPaymentAddress({ encrypted: encUpi, recipientIdentity });
    // An empty address is a failure too: there is nothing to pay to, and an
    // empty `decryptedUpi` would leave the screen on "Decrypting…".
    const upi = result.isOk() ? result.value.trim() : "";
    dispatch(upi ? { type: "DECRYPTED_UPI", upi } : { type: "DECRYPT_FAILED" });
  } catch {
    dispatch({ type: "DECRYPT_FAILED" });
  }
}

interface OrderState {
  phase: CheckoutPhase;
  orderId: string | null;
  txHash: string | null;
  usdcAmount: bigint | null;
  fiatAmount: bigint | null;
  currency: string;
  decryptedUpi: string | null;
  // True when the payment address couldn't be decrypted. `decryptedUpi` stays
  // null, so nothing can render or QR-encode a placeholder as the address.
  decryptFailed: boolean;
  error: string | null;
  // False when the error screen's failure can't succeed on a plain retry
  // (P2PError.retryable === false): the screen offers Back, not Try again.
  errorRetryable: boolean;
  // Pre-order quote — `buyPrice` is fiat-per-USDC at 6 decimals, fetched from
  // the diamond's `getPriceConfig`. Used to derive the routing `fiatAmount`
  // and to render the price breakdown before the user clicks "Pay now".
  buyPrice: bigint | null;
  smallOrderThreshold: bigint | null;
  smallOrderFixedFee: bigint | null;
  // Post-order breakdown from `getAdditionalOrderDetails` — populated when the
  // merchant accepts. `fee` is the protocol's fixed fee paid in USDC (6 dec);
  // `actualUsdcAmount` is the net USDC the user actually receives.
  fee: bigint | null;
  actualUsdcAmount: bigint | null;
  // Unix seconds, from `getAdditionalOrderDetails.acceptedTimestamp`. Used to
  // drive the auto-cancellation countdown on the accepted screen.
  acceptedTimestamp: bigint | null;
  // When the seller's window to confirm a PAID order closes, in this
  // device's clock (ms). After it the keeper may cancel the order. Worked out
  // from chain values only (paid time + the currency's paid window, against
  // the latest block's time) so a skewed device clock can't shift it. null
  // until that read lands. Drives the countdown on "Verifying your payment",
  // which before had no end.
  paidDeadlineMs: number | null;
  // Same for a PLACED order no seller has taken yet: placed time + the
  // currency's placed window. After it the keeper cancels the order (3-4 min
  // on the live chain), so the "Matching your order" wait has a known end.
  placedDeadlineMs: number | null;
  // The Diamond has no order under this id (a zero placed time on repeated
  // reads): e.g. a stale tracked id, or an id from another deployment. Such an
  // order is never cancelled by the keeper, so without this the matching
  // screen waited forever.
  orderMissing: boolean;
  // Order-status reads have been failing for a while (RPC down or rate
  // limited). The poll keeps retrying; the screen says so instead of
  // spinning silently.
  statusUnreachable: boolean;
  // Why the order ended up cancelled, so the cancelled screen tells the truth.
  // Only "not-matched" (no seller ever took it) and "user" (cancelled from
  // this widget before paying) can promise "you were not charged".
  cancelReason: CancelReason | null;
  // True if the on-chain price-config fetch failed for the current currency.
  // Lets the widget release the "Pay now" gate without a stuck spinner —
  // the user can still proceed (SDK routing falls back to a 0n fiatAmount,
  // i.e., no eligibility filter), they just won't see a fee breakdown.
  priceConfigFailed: boolean;

  // ─── Credit accounting (host-supplied via fetchCredit / fetchPendingOrders) ─
  // `credit` is the integrator-side redeemable balance (USDC, 6 dec).
  // `null` means the host didn't provide a fetcher OR the fetch is still
  // in flight on initial mount. Distinguished from `0n` (fetcher returned
  // zero) so the UI can hide the credit row entirely until we know.
  credit: bigint | null;
  // Pending-order list from the host. null = unfetched; [] = none. The gate
  // status is DERIVED from this plus the resolved order amount (see
  // `deriveGate` / the hook return), never stored — so it always reflects the
  // current amount, not one captured when the credit fetch fired.
  pendingOrders: PendingOrderSummary[] | null;
  // True when the host's `placeOrder` returned `creditOnly: true`. Drives
  // the success-screen copy and tells the polling loop to short-circuit.
  creditOnly: boolean;

  // ─── Liveness gate (host-supplied via `liveness` config) ────────────
  // The prompt TRIGGER is the fraud engine's `liveliness_required` screening
  // response (suspect-scoped) — NOT a blanket on-chain read. The on-chain read
  // is verify-once only: it sets `livenessCleared` (user is already verified,
  // or the integrator isn't enforcing), which lets an already-cleared suspect
  // skip the prompt. `livenessGate` drives the UI: "loading" until the
  // verify-once read resolves; "ok" = not currently gated; "required" = the
  // screening flag fired (must verify); "verifying" = wizard + submit in
  // flight. `livenessError` holds a user-facing message on a failed verify.
  livenessGate: "loading" | "ok" | "required" | "verifying";
  // True when the user needs no liveness check: already verified on-chain, or
  // the integrator's gate is off. Passed to screening as `isLivenessVerified`
  // so a cleared user bypasses a `liveliness_required` response.
  livenessCleared: boolean;
  livenessError: string | null;
}

/**
 * How far a cancelled order got, which decides what the cancelled screen may
 * say. A BUY order the user marked paid can only be cancelled by the expiry
 * keeper or an admin; an accepted one also by the user (from any tab). The
 * copy for the chain-derived reasons is worded to hold for each of those.
 */
//   not-matched         no seller ever took it ("you were not charged")
//   after-accept        a seller took it and the payment details were shown,
//                       but no payment was confirmed (expired, or cancelled)
//   payment-unconfirmed the user marked it paid; the seller never confirmed
//   user                cancelled from this widget before any seller took it
export type CancelReason = "not-matched" | "after-accept" | "payment-unconfirmed" | "user";

/** The contract's `DEFAULT_PAID_EXPIRY` (OrderProcessorStorage). */
export const DEFAULT_PAID_EXPIRY_S = 600n;
/** The contract's `DEFAULT_PLACED_EXPIRY` (OrderProcessorStorage). */
export const DEFAULT_PLACED_EXPIRY_S = 180n;

/**
 * The seconds a PLACED order waits for a seller before it expires, from the
 * currency's `getOrderExpiry` config (0 = unset → the contract default).
 */
export function placedWindowSeconds(cfg: { placedExpiry: number | bigint }): bigint {
  return BigInt(cfg.placedExpiry) === 0n ? DEFAULT_PLACED_EXPIRY_S : BigInt(cfg.placedExpiry);
}

/** An order counts as missing only after this many consecutive empty reads
 *  (placed time 0) spanning at least ORDER_MISSING_AFTER_MS. A real order
 *  shows up at once (the relay waits for the placement to confirm); the span
 *  rides out a load-balanced node that lags, and is the matching window, so
 *  an order that does turn up later has already been cancelled unmatched. */
export const ORDER_MISSING_AFTER_READS = 10;
export const ORDER_MISSING_AFTER_MS = 180_000;
/** Consecutive failed status reads before the screen says it can't reach the
 *  network (~15s in the placed phase's 3s poll). */
export const STATUS_UNREACHABLE_AFTER_FAILURES = 5;

/**
 * The seconds a seller has to confirm a PAID order, from the currency's
 * `getOrderExpiry` config. Mirrors `libOrderProcessorFacet.getOrderExpiresAt`:
 * a config whose `placedExpiry` is 0 is unset, and all three windows fall back
 * to the defaults; otherwise `paidExpiry` applies as written.
 */
export function paidWindowSeconds(cfg: { placedExpiry: number | bigint; paidExpiry: number | bigint }): bigint {
  return BigInt(cfg.placedExpiry) === 0n ? DEFAULT_PAID_EXPIRY_S : BigInt(cfg.paidExpiry);
}

/**
 * The paid deadline in this device's clock: the time left on chain
 * (`paidTs + windowS - chainNowS`) added to the local time the chain time was
 * read at. A device clock that is minutes off therefore doesn't matter.
 */
export function paidDeadlineLocalMs(paidTs: bigint, windowS: bigint, chainNowS: bigint, localNowMs: number): number {
  // A lagging node can answer with a block older than the paid one; the order
  // can't have been paid in the future, so never count more than the window.
  const now = chainNowS > paidTs ? chainNowS : paidTs;
  return localNowMs + Number(paidTs + windowS - now) * 1000;
}

// What the Diamond answers for a selector no facet has: prod reverts with
// Error("Diamond: Function does not exist"); contracts-v4 also defines a
// no-argument FunctionNotFound().
const FUNCTION_NOT_FOUND_SELECTOR = "0x403e7fa6";
/** Unrecognised reverts / empty answers from getOrderExpiry before the
 *  contract defaults are used instead. */
export const EXPIRY_CONFIG_TRIES = 10;
export function isMissingFunctionRevert(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (!reverted) return false;
  return (
    /function does not exist/i.test(reverted.reason ?? "") ||
    reverted.signature === FUNCTION_NOT_FOUND_SELECTOR ||
    reverted.data?.errorName === "FunctionNotFound"
  );
}

// "user" and "not-matched" both mean no seller ever took the order.
const CANCEL_RANK: Record<CancelReason, number> = {
  "not-matched": 0, "user": 0, "after-accept": 1, "payment-unconfirmed": 2,
};

function maxCancelReason(a: CancelReason, b: CancelReason): CancelReason {
  return CANCEL_RANK[b] > CANCEL_RANK[a] ? b : a;
}

/**
 * The reason to show for a cancel: the furthest stage either source saw,
 * because the chain read can come from a lagging node or a legacy order with
 * no timestamps, while this widget may itself have shown the payment details
 * or taken "I've paid". On a tie the given reason wins ("user" over
 * "not-matched"). A user cancel never hides that a seller had taken it.
 */
export function strongerCancelReason(given: CancelReason | undefined, phase: CheckoutPhase): CancelReason {
  const fromPhase: CancelReason =
    phase === "paid" ? "payment-unconfirmed" : phase === "accepted" ? "after-accept" : "not-matched";
  return given === undefined ? fromPhase : maxCancelReason(given, fromPhase);
}

/**
 * Cancel reason from what the chain recorded before the cancel. The Diamond's
 * cancel zeroes the fee and actual amounts but keeps the accepted / paid
 * timestamps and the accepting merchant, so these still say how far the order
 * got. Orders from before the timestamps existed have both at 0; for those
 * the merchant (set on accept, never cleared) still shows a seller took it.
 */
export function cancelReasonFromChain(acceptedTs: bigint, paidTs: bigint, acceptedMerchant?: string): CancelReason {
  if (paidTs > 0n) return "payment-unconfirmed";
  if (acceptedTs > 0n) return "after-accept";
  if (acceptedMerchant && !/^0x0{40}$/i.test(acceptedMerchant)) return "after-accept";
  return "not-matched";
}

const reasonFromReads = (o: any, d: any): CancelReason =>
  cancelReasonFromChain(BigInt(d.acceptedTimestamp ?? 0n), BigInt(d.paidTimestamp ?? 0n), o?.acceptedMerchant);

type OrderAction =
  | { type: "PLACING" }
  | { type: "PLACED"; orderId: string; txHash: string }
  | { type: "ACCEPTED"; fiatAmount: bigint; usdcAmount: bigint; currency: string; fee: bigint; actualUsdcAmount: bigint; acceptedTimestamp: bigint }
  | { type: "DECRYPTED_UPI"; upi: string }
  | { type: "DECRYPT_FAILED" }
  // `deadlineMs`: the seller's confirm deadline (local clock) once read.
  // `orderId` on a deadline: a slow read for one order must not land on the next.
  | { type: "PAID"; deadlineMs?: number; orderId?: string }
  // The matching wait's end (local clock), once read. Placed phase only.
  | { type: "PLACED_DEADLINE"; deadlineMs: number; orderId: string }
  | { type: "ORDER_MISSING"; missing: boolean }
  | { type: "RESET_MISSING" }
  | { type: "STATUS_REACHABLE"; reachable: boolean }
  | { type: "COMPLETED" }
  // `reason` from the chain when known; otherwise derived from the phase the
  // order was in when the cancel was seen.
  | { type: "CANCELLED"; reason?: CancelReason }
  | { type: "ERROR"; message: string; retryable?: boolean }
  // Leave the error screen for the checkout form (non-retryable errors).
  | { type: "ERROR_DISMISSED" }
  | { type: "INLINE_ERROR"; message: string | null }
  | { type: "PRICE_CONFIG"; currency: string; buyPrice: bigint; smallOrderThreshold: bigint; smallOrderFixedFee: bigint }
  | { type: "PRICE_CONFIG_FAILED" }
  // Clears a stale failure flag at the start of a fresh price-config read
  // (e.g. currency switch) so a prior currency's failure can't flash the
  // "rate unavailable" banner over the new currency while it loads.
  | { type: "PRICE_CONFIG_RESET" }
  // Used while phase=checkout to hold a resumable order in the background.
  // RESUMABLE_FOUND attaches an orderId without flipping out of "checkout"
  // — the user still sees the form. Pay-now uses this id to skip placement.
  | { type: "RESUMABLE_FOUND"; orderId: string; txHash: string }
  | { type: "RESUMABLE_CLEARED" }
  // Credit-accounting actions.
  | { type: "CREDIT_LOADED"; credit: bigint; pending: PendingOrderSummary[] }
  | { type: "CREDIT_ONLY_PLACED"; orderId: string; txHash: string }
  // Liveness-gate actions.
  // Feature off (no config) → cleared, no gate. STATUS carries the verify-once
  // read result. REQUIRED is the screening-flag trigger (resets phase so the
  // block renders). VERIFYING/VERIFIED/VERIFY_FAILED drive the wizard.
  | { type: "LIVENESS_OFF" }
  | { type: "LIVENESS_STATUS"; cleared: boolean }
  | { type: "LIVENESS_REQUIRED" }
  | { type: "LIVENESS_VERIFYING" }
  | { type: "LIVENESS_VERIFIED" }
  | { type: "LIVENESS_VERIFY_FAILED"; message: string };

// Exported for unit tests (order-machine internals are not re-exported from the
// package entrypoints, so this doesn't widen the public API).
export const INITIAL: OrderState = {
  phase: "checkout", orderId: null, txHash: null,
  usdcAmount: null, fiatAmount: null, currency: "INR",
  decryptedUpi: null, decryptFailed: false, error: null, errorRetryable: true,
  buyPrice: null, smallOrderThreshold: null, smallOrderFixedFee: null,
  fee: null, actualUsdcAmount: null,
  acceptedTimestamp: null,
  paidDeadlineMs: null, placedDeadlineMs: null, orderMissing: false, statusUnreachable: false,
  cancelReason: null,
  priceConfigFailed: false,
  credit: null, pendingOrders: null,
  creditOnly: false,
  livenessGate: "loading", livenessCleared: false, livenessError: null,
};

export function reducer(state: OrderState, action: OrderAction): OrderState {
  switch (action.type) {
    case "PLACING": return { ...state, phase: "placing", error: null };
    case "PLACED": return {
      ...state, phase: "placed", orderId: action.orderId, txHash: action.txHash,
      placedDeadlineMs: null, paidDeadlineMs: null, cancelReason: null, orderMissing: false, statusUnreachable: false,
      error: null,
    };
    // "Start a new payment" from the can't-find-this-order screen.
    case "RESET_MISSING":
      return state.orderMissing
        ? { ...state, phase: "checkout", orderId: null, txHash: null, orderMissing: false, placedDeadlineMs: null, paidDeadlineMs: null, cancelReason: null, error: null }
        : state;
    case "PLACED_DEADLINE":
      return state.phase === "placed" && state.orderId === action.orderId ? { ...state, placedDeadlineMs: action.deadlineMs } : state;
    case "ORDER_MISSING":
      return state.phase === "placed" && state.orderMissing !== action.missing ? { ...state, orderMissing: action.missing } : state;
    case "STATUS_REACHABLE": return state.statusUnreachable === !action.reachable ? state : { ...state, statusUnreachable: !action.reachable };
    // A poll that read ACCEPTED before "I've paid", a cancel or a completion
    // landed must not pull the order back to the payment details.
    case "ACCEPTED": if (state.phase === "paid" || state.phase === "cancelled" || state.phase === "completed") return state;
      return {
      ...state, phase: "accepted", orderMissing: false,
      fiatAmount: action.fiatAmount, usdcAmount: action.usdcAmount, currency: action.currency,
      fee: action.fee, actualUsdcAmount: action.actualUsdcAmount,
      acceptedTimestamp: action.acceptedTimestamp,
    };
    case "DECRYPTED_UPI": return { ...state, decryptedUpi: action.upi, decryptFailed: false };
    // A failure never replaces an address already on screen: resume and the
    // placed-phase poll can both decrypt, and the loser of that race may fail.
    case "DECRYPT_FAILED": return state.decryptedUpi ? state : { ...state, decryptedUpi: null, decryptFailed: true };
    // A PAID can arrive after an await (the deadline read) that a COMPLETED or
    // CANCELLED overtook; it must not pull a finished order back to "paid".
    case "PAID":
      if (state.phase === "completed" || state.phase === "cancelled") return state;
      if (action.orderId !== undefined && action.orderId !== state.orderId) return state;
      return {
        ...state, phase: "paid", error: null, orderMissing: false,
        paidDeadlineMs: action.deadlineMs ?? state.paidDeadlineMs,
      };
    case "COMPLETED": return { ...state, phase: "completed" };
    case "CANCELLED": {
      // A repeat (the poll and the user's own cancel, or two overlapping
      // reads) may only strengthen the reason already shown, never weaken it.
      if (state.phase === "cancelled") {
        const next = action.reason && state.cancelReason ? maxCancelReason(state.cancelReason, action.reason) : state.cancelReason;
        return next === state.cancelReason ? state : { ...state, cancelReason: next };
      }
      return { ...state, phase: "cancelled", error: null, orderMissing: false, cancelReason: strongerCancelReason(action.reason, state.phase) };
    }
    case "ERROR": return {
      ...state, phase: "error", error: action.message,
      errorRetryable: action.retryable ?? true,
    };
    case "ERROR_DISMISSED": return state.phase === "error"
      ? { ...state, phase: "checkout", error: null, errorRetryable: true }
      : state;
    case "INLINE_ERROR": return { ...state, error: action.message };
    case "PRICE_CONFIG": return {
      ...state, currency: action.currency, buyPrice: action.buyPrice,
      smallOrderThreshold: action.smallOrderThreshold, smallOrderFixedFee: action.smallOrderFixedFee,
      priceConfigFailed: false,
    };
    case "PRICE_CONFIG_FAILED": return { ...state, priceConfigFailed: true };
    case "PRICE_CONFIG_RESET": return state.priceConfigFailed ? { ...state, priceConfigFailed: false } : state;
    case "RESUMABLE_FOUND": return { ...state, orderId: action.orderId, txHash: action.txHash };
    // Only the form holds a resumable id; a late read must not clear a
    // resumed order mid-flow.
    case "RESUMABLE_CLEARED": return state.phase === "checkout" ? { ...state, orderId: null, txHash: null } : state;
    case "CREDIT_LOADED": return {
      ...state, credit: action.credit, pendingOrders: action.pending,
    };
    case "CREDIT_ONLY_PLACED": return {
      ...state, phase: "completed",
      orderId: action.orderId, txHash: action.txHash,
      creditOnly: true,
    };
    // No config → feature off: cleared, never gated.
    case "LIVENESS_OFF": return { ...state, livenessGate: "ok", livenessCleared: true };
    // Verify-once read resolved: record cleared status; release the button
    // (loading → ok). Never sets "required" — the screening flag does that.
    case "LIVENESS_STATUS": return {
      ...state, livenessCleared: action.cleared,
      livenessGate: state.livenessGate === "loading" ? "ok" : state.livenessGate,
    };
    // Screening returned `liveliness_required`. The order was NOT placed, so
    // reset phase back to the form and surface the block.
    case "LIVENESS_REQUIRED": return { ...state, phase: "checkout", livenessGate: "required", error: null };
    case "LIVENESS_VERIFYING": return { ...state, livenessGate: "verifying", livenessError: null };
    case "LIVENESS_VERIFIED": return { ...state, livenessGate: "ok", livenessCleared: true, livenessError: null };
    case "LIVENESS_VERIFY_FAILED": return { ...state, livenessGate: "required", livenessError: action.message };
    default: return state;
  }
}

export interface UseOrderMachineOpts {
  orderId?: string;
  placeOrder?: (ctx: PlaceOrderContext) => Promise<PlaceOrderResult>;
  signer: CheckoutSigner;
  chainId: number;
  diamondAddress: `0x${string}`;
  rpcUrl?: string;
  demo?: boolean;
  demoCurrency?: string;
  selectedCurrency?: CurrencyOption;
  // Routing inputs — only required when `selectedCurrency.circleId` is undefined.
  subgraphUrl?: string;
  usdcAddress?: `0x${string}`;
  usdcAmount?: bigint;
  fiatAmount?: bigint;
  // All-in fiat total (6-dec). Alternative to `usdcAmount`; the widget
  // converts it to a USDC order amount via the selected currency's buyPrice.
  fiatChargeAmount?: bigint;
  screening?: ScreeningConfig;
  // Credit accounting (optional; both must be set for the gate to engage).
  fetchCredit?: (user: `0x${string}`) => Promise<bigint>;
  fetchPendingOrders?: (user: `0x${string}`) => Promise<PendingOrderSummary[]>;
  // Liveness gate (optional). When set, gate the order on a simple-kyc check.
  liveness?: LivenessConfig;
  onOrderPlaced?: (orderId: string, txHash: string) => void;
  onComplete?: (orderId: string) => void;
  onError?: (error: Error) => void;
  onCancel?: (orderId: string) => void;
}

export function useOrderMachine(opts: UseOrderMachineOpts) {
  const initState: OrderState = opts.orderId
    ? { ...INITIAL, phase: "placed", orderId: opts.orderId, txHash: "" }
    : INITIAL;
  const [state, dispatch] = useReducer(reducer, initState);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const chain = opts.chainId === 84532 ? baseSepolia : base;
  const publicClient = useMemo(
    () => createPublicClient({ chain, transport: http(opts.rpcUrl) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [opts.chainId, opts.rpcUrl],
  );

  // ─── Amount resolution ──────────────────────────────────────────────
  // The order amount arrives one of two ways:
  //   • usdcAmount        → used as-is (the original contract).
  //   • fiatChargeAmount  → an all-in fiat total; convert to a USDC order
  //     amount via the selected currency's on-chain buyPrice, backing the
  //     protocol small-order fee out of the POST-CREDIT delta (issue #51).
  // `status` drives the UI: "pending" holds the Pay button while the rate /
  // async credit read loads; "too-small" / "unavailable" surface a blocking
  // error; "ready" exposes the resolved `usdcAmount`; "none" = tracking-only.
  // Decision is a pure function (computeAmountResolution) so it's unit-tested
  // directly and the hook just maps props + reducer state onto it.
  const selSym = opts.selectedCurrency?.symbol;
  const hasCurrency = opts.selectedCurrency !== undefined;
  const demoCur = selSym ?? opts.demoCurrency ?? "INR";
  // Mutually-exclusive misconfig — warn (don't throw); `usdcAmount` wins.
  useEffect(() => {
    if (opts.usdcAmount !== undefined && opts.fiatChargeAmount !== undefined) {
      // eslint-disable-next-line no-console
      console.warn(
        "[p2p-widget] Pass either `usdcAmount` or `fiatChargeAmount`, not both — using `usdcAmount`.",
      );
    }
  }, [opts.usdcAmount, opts.fiatChargeAmount]);
  const amountResolution = useMemo<AmountResolution>(
    () =>
      computeAmountResolution({
        usdcAmount: opts.usdcAmount,
        fiatChargeAmount: opts.fiatChargeAmount,
        demo: opts.demo,
        demoRate: DEMO_FIAT_RATE[demoCur] ?? 1,
        hasSelectedCurrency: hasCurrency,
        selectedSymbol: selSym,
        priceLoadedCurrency: state.currency,
        buyPrice: state.buyPrice,
        threshold: state.smallOrderThreshold,
        fixedFee: state.smallOrderFixedFee,
        priceConfigFailed: state.priceConfigFailed,
        credit: state.credit,
      }),
    [
      opts.usdcAmount, opts.fiatChargeAmount, opts.demo, demoCur, hasCurrency, selSym,
      state.currency, state.buyPrice, state.smallOrderThreshold, state.smallOrderFixedFee,
      state.priceConfigFailed, state.credit,
    ],
  );
  const resolvedUsdcAmount = amountResolution.usdcAmount;

  // Composite key for the resumable-order store. null when the host hasn't
  // supplied enough context (no signer / no currency picker / no resolved
  // amount) — in that mode the machine just acts like the previous version
  // (no resume). In fiat mode the key stays null until the rate resolves.
  const storeKey = useMemo<ActiveOrderKey | null>(() => {
    if (!opts.signer?.address || !opts.selectedCurrency || resolvedUsdcAmount === undefined) return null;
    return {
      user: opts.signer.address,
      chainId: opts.chainId,
      currency: opts.selectedCurrency.symbol,
      usdcAmount: resolvedUsdcAmount,
    };
  }, [opts.signer?.address, opts.chainId, opts.selectedCurrency?.symbol, resolvedUsdcAmount]);
  const storeKeyStr = storeKey ? keyFor(storeKey) : null;
  // Drops the stored resumable order only if it is this one: the store may
  // hold a different, live order under the same key.
  const removeStoredOrder = (orderId: string | null) => {
    if (!storeKey || !orderId) return;
    if (getActiveOrder(storeKey)?.orderId === orderId) removeActiveOrder(storeKey);
  };

  // Hold a ref to current state so the resumable-store effect can decide
  // whether to attach a stored order without re-firing on every state tick.
  const stateRef = useRef(state);
  stateRef.current = state;
  // The host hears an order's end once, even when the poll and the user's
  // own cancel (or two overlapping reads) both see it.
  const hostToldEndOf = useRef<string | null>(null);
  const tellHostEnd = (kind: "cancel" | "complete", orderId: string) => {
    if (hostToldEndOf.current === orderId) return;
    hostToldEndOf.current = orderId;
    if (kind === "cancel") opts.onCancel?.(orderId);
    else opts.onComplete?.(orderId);
  };

  // The order id whose paid / placed deadline has been read. The poll keeps
  // trying until a read succeeds, then stops.
  const paidDeadlineSyncedFor = useRef<string | null>(null);
  const placedDeadlineSyncedFor = useRef<string | null>(null);
  // Expiry config by currency (static, read once per currency). A Diamond
  // without the getter (the call reverts) gets the contract defaults; a
  // transport error is retried on the next poll instead.
  const expiryByCurrency = useRef(new Map<string, { placedExpiry: number; paidExpiry: number } | null>());
  // Consecutive empty / failed status reads (see ORDER_MISSING_AFTER_READS,
  // STATUS_UNREACHABLE_AFTER_FAILURES).
  const emptyOrderReads = useRef(0);
  const firstEmptyReadAt = useRef(0);
  const expiryFailures = useRef(new Map<string, number>());
  // The order's raw currency bytes from the last status read (markPaid
  // needs them for the paid window; the decoded symbol may be a fallback).
  const currencyHexOf = useRef<{ orderId: string; hex: `0x${string}` } | null>(null);
  // Counts one status read; true once the order has read as absent for long
  // enough to call it missing.
  const countEmptyRead = (empty: boolean): boolean => {
    if (!empty) {
      emptyOrderReads.current = 0;
      return false;
    }
    if (emptyOrderReads.current === 0) firstEmptyReadAt.current = Date.now();
    emptyOrderReads.current += 1;
    return (
      emptyOrderReads.current >= ORDER_MISSING_AFTER_READS &&
      Date.now() - firstEmptyReadAt.current >= ORDER_MISSING_AFTER_MS
    );
  };
  const failedStatusReads = useRef(0);

  // A wait's end in this device's clock: `startTs` (the order's on-chain
  // placed or paid time, set once and never cleared, so a non-zero value is
  // right whichever block the node had reached) plus the currency's window,
  // measured against the latest block's time. Returns undefined when it isn't
  // known yet or a read fails (the poll retries).
  const readWaitDeadlineMs = useCallback(async (
    currencyHex: `0x${string}`, startTs: bigint, which: "placed" | "paid",
  ): Promise<number | null | undefined> => {
    // undefined: couldn't read now, ask again on a later poll.
    // null: this Diamond's window can't be known; show no countdown and stop
    // asking (a wrong countdown would announce a cancel that isn't coming).
    if (startTs <= 0n) return undefined;
    const readConfig = async () => {
      const cacheKey = `${opts.chainId}:${opts.diamondAddress.toLowerCase()}:${currencyHex}`;
      const cached = expiryByCurrency.current.get(cacheKey);
      if (cached !== undefined) return cached;
      try {
        const cfg = (await publicClient.readContract({
          address: opts.diamondAddress, abi: DIAMOND_ABI,
          functionName: "getOrderExpiry", args: [currencyHex, 0],
        })) as { placedExpiry: number; paidExpiry: number };
        expiryByCurrency.current.set(cacheKey, cfg);
        expiryFailures.current.delete(cacheKey);
        return cfg;
      } catch (err) {
        // The Diamond's own "no such function" revert means the getter is
        // absent. Any other revert, or an empty "0x" answer, can come from a
        // flaky node, so it is retried, but only a few times: an RPC that
        // strips revert data would otherwise keep the countdown away for good.
        // Network errors are retried for as long as they last.
        if (!isMissingFunctionRevert(err)) {
          const contractLevel =
            err instanceof BaseError &&
            err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError) !== null;
          if (!contractLevel) throw err;
          const fails = (expiryFailures.current.get(cacheKey) ?? 0) + 1;
          expiryFailures.current.set(cacheKey, fails);
          if (fails < EXPIRY_CONFIG_TRIES) throw err;
          // Unknown for this order (each order reads its deadline once); not
          // cached, so a later read can still get the real config.
          expiryFailures.current.delete(cacheKey);
          return null;
        }
        // No per-currency getter: an older Diamond, whose expiry is a single
        // global setting this widget can't read. No countdown there.
        expiryByCurrency.current.set(cacheKey, null);
        return null;
      }
    };
    try {
      // Local time from before the reads: a slow answer then shortens the
      // countdown a little rather than stretching it past the chain's end.
      const localStart = Date.now();
      const [cfg, block] = await Promise.all([
        readConfig(),
        publicClient.getBlock({ blockTag: "latest" }),
      ]);
      if (cfg === null) return null;
      const windowS = which === "paid" ? paidWindowSeconds(cfg) : placedWindowSeconds(cfg);
      return paidDeadlineLocalMs(startTs, windowS, block.timestamp, localStart);
    } catch {
      return undefined;
    }
  }, [opts.diamondAddress, opts.chainId, publicClient]);
  // Counters belong to one order.
  useEffect(() => {
    emptyOrderReads.current = 0;
    failedStatusReads.current = 0;
    dispatch({ type: "STATUS_REACHABLE", reachable: true });
  }, [state.orderId]);

  const readPaidDeadlineMs = useCallback(
    (currencyHex: `0x${string}`, paidTs: bigint) => readWaitDeadlineMs(currencyHex, paidTs, "paid"),
    [readWaitDeadlineMs],
  );

  // Moves to "paid" at once, then adds the deadline when it can be read.
  const enterPaid = useCallback(async (orderId: string, currencyHex: `0x${string}`, paidTs: bigint) => {
    if (stateRef.current.orderId !== orderId) return;
    if (stateRef.current.phase !== "paid") dispatch({ type: "PAID", orderId });
    // No paid time yet: the details read may have hit a node a block
    // behind the status read. The next poll reads it again (no extra call).
    if (paidTs <= 0n) return;
    const deadlineMs = await readPaidDeadlineMs(currencyHex, paidTs);
    if (deadlineMs === undefined) return;
    if (deadlineMs === null) {
      paidDeadlineSyncedFor.current = orderId;
      return;
    }
    paidDeadlineSyncedFor.current = orderId;
    dispatch({ type: "PAID", deadlineMs, orderId });
  }, [readPaidDeadlineMs]);

  const fetchOrderStatus = useCallback(async () => {
    // Credit-only orders aren't on the Diamond — `state.orderId` is a host-
    // chosen sentinel (e.g. "0" for LotPot's credit-only path). Reading
    // getOrdersById against it would revert. Skip entirely.
    if (state.creditOnly) return;
    if (!state.orderId || state.orderId.startsWith("demo")) return;
    const readFor = state.orderId;
    const stale = () => stateRef.current.orderId !== readFor;
    let readsDone = false;
    // An id that can't be an on-chain order (a host's own id) is missing
    // outright: no read can ever find it.
    let asNumber: bigint | null = null;
    try { asNumber = BigInt(readFor); } catch { /* not a number in any base */ }
    if (asNumber === null || asNumber < 0n) {
      if (state.phase === "checkout") {
        removeStoredOrder(readFor);
        dispatch({ type: "RESUMABLE_CLEARED" });
      } else if (state.phase === "placed") {
        dispatch({ type: "ORDER_MISSING", missing: true });
      }
      return;
    }
    try {
      const [rawOrder, details] = await Promise.all([
        publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getOrdersById", args: [BigInt(state.orderId)] }),
        publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getAdditionalOrderDetails", args: [BigInt(state.orderId)] }),
      ]);
      // The user may have left this order meanwhile ("Start a new payment"):
      // its answer must not land on the form or on the next order.
      if (stale()) return;
      const o = rawOrder as any;
      const d = details as any;
      const status = Number(o.status) as OrderStatus;
      currencyHexOf.current = { orderId: readFor, hex: o.currency as `0x${string}` };
      readsDone = true;
      failedStatusReads.current = 0;
      dispatch({ type: "STATUS_REACHABLE", reachable: true });

      let cur = "";
      try { cur = fromHex(o.currency as `0x${string}`, "string").replace(/\0/g, ""); } catch { cur = "INR"; }

      // Background poll while the user is still on the form, holding a
      // resumable order in state.orderId. Only act on terminal status —
      // anything else stays parked until the user clicks "Pay now". This
      // is what surfaces auto-cancellations: a stored order that the
      // protocol has already expired gets silently dropped here so the
      // user doesn't try to resume a dead order.
      if (state.phase === "checkout") {
        // The user pressed Pay (resumed this order) while the read was out.
        if (stateRef.current.phase !== "checkout") return;
        const noOrder = status === OrderStatus.PLACED && BigInt(o.placedTimestamp ?? 0n) === 0n;
        const missing = countEmptyRead(noOrder);
        if (status === OrderStatus.CANCELLED || status === OrderStatus.COMPLETED || missing) {
          removeStoredOrder(state.orderId);
          dispatch({ type: "RESUMABLE_CLEARED" });
        }
        return;
      }

      // Resume-safe: walk the local state machine forward to whatever the
      // chain says, regardless of where we currently are. A page refresh
      // mid-flow lands here with `state.phase === "placed"` and may need to
      // jump straight to accepted / paid / completed in one tick.

      if (status === OrderStatus.CANCELLED) {
        if (state.phase !== "cancelled") {
          removeStoredOrder(state.orderId);
          dispatch({
            type: "CANCELLED",
            reason: reasonFromReads(o, d),
          });
          tellHostEnd("cancel", state.orderId);
        }
        return;
      }

      // Waiting for a seller. Give the wait its on-chain end, and catch an id
      // the Diamond has no order for: its status reads as PLACED (0) with a
      // zero placed time, and the keeper never cancels it.
      if (status === OrderStatus.PLACED && state.phase === "placed") {
        const placedTs = BigInt(o.placedTimestamp ?? 0n);
        if (placedTs === 0n) {
          if (countEmptyRead(true)) {
            dispatch({ type: "ORDER_MISSING", missing: true });
          }
        } else {
          countEmptyRead(false);
          dispatch({ type: "ORDER_MISSING", missing: false });
          if (placedDeadlineSyncedFor.current !== state.orderId) {
            const orderId = state.orderId;
            const deadlineMs = await readWaitDeadlineMs(o.currency as `0x${string}`, placedTs, "placed");
            if (deadlineMs === null) placedDeadlineSyncedFor.current = orderId;
            else if (deadlineMs !== undefined) {
              placedDeadlineSyncedFor.current = orderId;
              dispatch({ type: "PLACED_DEADLINE", deadlineMs, orderId });
            }
          }
        }
        return;
      }

      const needsAcceptedData = state.acceptedTimestamp === null;
      const isAtLeastAccepted =
        status === OrderStatus.ACCEPTED ||
        status === OrderStatus.PAID ||
        status === OrderStatus.COMPLETED;

      if (isAtLeastAccepted && needsAcceptedData) {
        const actualFiat = d.actualFiatAmount > 0n ? d.actualFiatAmount : o.fiatAmount;
        const actualUsdc = d.actualUsdtAmount > 0n ? d.actualUsdtAmount : o.amount;
        const acceptedTs =
          d.acceptedTimestamp && d.acceptedTimestamp > 0n
            ? BigInt(d.acceptedTimestamp)
            : BigInt(Math.floor(Date.now() / 1000));
        dispatch({
          type: "ACCEPTED",
          fiatAmount: actualFiat,
          usdcAmount: o.amount,
          currency: cur,
          fee: BigInt(d.fixedFeePaid ?? 0n),
          actualUsdcAmount: actualUsdc,
          acceptedTimestamp: acceptedTs,
        });
        await decryptAndDispatch(o.encUpi, dispatch);
        if (stale()) return;
      }

      if (
        status === OrderStatus.PAID &&
        state.phase !== "completed" &&
        (state.phase !== "paid" || paidDeadlineSyncedFor.current !== state.orderId)
      ) {
        await enterPaid(state.orderId, o.currency as `0x${string}`, BigInt(d.paidTimestamp ?? 0n));
      }

      if (status === OrderStatus.COMPLETED && state.phase !== "completed") {
        removeStoredOrder(state.orderId);
        dispatch({ type: "COMPLETED" });
        tellHostEnd("complete", state.orderId);
      }
    } catch (err) {
      // Keep polling; after a run of failed chain reads, say so on screen.
      // Anything else (a bad host id, a throwing host callback) isn't the
      // network.
      if (stale()) return;
      if (readsDone || !(err instanceof BaseError)) return;
      // A revert or an empty answer is the contract or its address (e.g. the
      // wrong Diamond), not the network: it counts toward "can't find this
      // order", like an empty order read, not toward "can't reach".
      if (err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError) !== null) {
        if (state.phase === "placed" && countEmptyRead(true)) dispatch({ type: "ORDER_MISSING", missing: true });
        return;
      }
      if (state.phase !== "placed" && state.phase !== "accepted" && state.phase !== "paid") return;
      failedStatusReads.current += 1;
      if (failedStatusReads.current >= STATUS_UNREACHABLE_AFTER_FAILURES) {
        dispatch({ type: "STATUS_REACHABLE", reachable: false });
      }
    }
  }, [state.orderId, state.phase, state.acceptedTimestamp, opts.diamondAddress, storeKeyStr, enterPaid, readWaitDeadlineMs]);

  // Fire one immediate fetch as soon as we have an orderId (covers the
  // resume-from-localStorage case — no 3s "Finding merchant" flash for orders
  // that were already accepted before the refresh).
  const didInitialFetch = useRef<string | null>(null);
  useEffect(() => {
    if (state.creditOnly) return;
    if (!state.orderId || state.orderId.startsWith("demo") || didInitialFetch.current === state.orderId) return;
    didInitialFetch.current = state.orderId;
    fetchOrderStatus();
  }, [state.orderId, fetchOrderStatus, state.creditOnly]);

  useEffect(() => {
    if (pollingRef.current) clearInterval(pollingRef.current);
    if (!state.orderId || state.orderId.startsWith("demo")) return;
    let interval: number | null = null;
    if (state.phase === "placed") interval = state.orderMissing ? 15000 : 3000;
    else if (state.phase === "accepted") interval = 15000;
    else if (state.phase === "paid") interval = 10000;
    // Slower poll while the user holds the resumable order on the form —
    // we only need to notice the auto-cancel before they click "Pay now".
    else if (state.phase === "checkout") interval = 8000;
    if (interval) pollingRef.current = setInterval(fetchOrderStatus, interval);
    return () => { if (pollingRef.current) clearInterval(pollingRef.current); };
  }, [state.phase, state.orderId, state.orderMissing, fetchOrderStatus]);

  // Attach (or detach) a resumable order whenever the composite store key
  // changes — currency switch, amount edit, signer rotation. Gated on
  // phase=checkout so it can't override a mid-flow orderId.
  useEffect(() => {
    if (stateRef.current.phase !== "checkout") return;
    if (!storeKey) {
      if (stateRef.current.orderId) dispatch({ type: "RESUMABLE_CLEARED" });
      return;
    }
    const entry = getActiveOrder(storeKey);
    if (entry) {
      dispatch({ type: "RESUMABLE_FOUND", orderId: entry.orderId, txHash: entry.txHash });
    } else if (stateRef.current.orderId) {
      dispatch({ type: "RESUMABLE_CLEARED" });
    }
  }, [storeKeyStr]);

  // Fetch on-chain price config for the selected currency so we can derive a
  // pre-order fiat quote + fee estimate. One read per currency change; no
  // polling — buy-price is effectively static for the duration of checkout.
  //
  // Source-of-truth precedence:
  //   • post-ACCEPTED → `state.currency` (chain-confirmed; survives resume
  //     when the host didn't pass a `currencies` prop)
  //   • pre-ACCEPTED  → `opts.selectedCurrency?.symbol` (what the user picked)
  const currencySymbol = state.acceptedTimestamp !== null
    ? state.currency
    : opts.selectedCurrency?.symbol;
  useEffect(() => {
    if (opts.demo || !currencySymbol) return;
    // Clear any prior currency's failure before the new read so a stale flag
    // can't surface "rate unavailable" over the freshly-picked currency
    // (no-op when already clear — the reducer returns the same state).
    dispatch({ type: "PRICE_CONFIG_RESET" });
    let cancelled = false;
    const currencyHex = stringToHex(currencySymbol, { size: 32 });
    (async () => {
      try {
        const [price, threshold, fixedFee] = await Promise.all([
          publicClient.readContract({
            address: opts.diamondAddress, abi: DIAMOND_ABI,
            functionName: "getPriceConfig", args: [currencyHex],
          }) as Promise<{ buyPrice: bigint }>,
          publicClient.readContract({
            address: opts.diamondAddress, abi: DIAMOND_ABI,
            functionName: "getSmallOrderThreshold", args: [currencyHex],
          }) as Promise<bigint>,
          // V22 charges half the unified fee on BUY; reads from the
          // typed selector and falls back to the deprecated one for
          // pre-V22 Diamonds. See `readSmallOrderFixedFee`.
          readSmallOrderFixedFee(publicClient, opts.diamondAddress, currencyHex, "buy"),
        ]);
        if (cancelled) return;
        dispatch({
          type: "PRICE_CONFIG",
          currency: currencySymbol,
          buyPrice: price.buyPrice,
          smallOrderThreshold: threshold,
          smallOrderFixedFee: fixedFee,
        });
      } catch {
        // Quote fetch is best-effort; routing falls back to the explicit
        // `fiatAmount` prop (or 0n) and the UI omits the breakdown. Mark
        // the failure so the widget can release the "Pay now" gate instead
        // of waiting on a fetch that won't recover.
        if (!cancelled) dispatch({ type: "PRICE_CONFIG_FAILED" });
      }
    })();
    return () => { cancelled = true; };
  }, [currencySymbol, opts.diamondAddress, opts.demo]);

  // Credit + pending-order fetch. Runs on mount, on signer rotation, and
  // after each completion (so post-redemption credit refreshes). When the
  // host didn't supply both callbacks, we record empty credit/pending here so
  // the derived gate resolves to allow instead of hanging on "loading".
  //
  // Why both must be set: enforcing the rule with only one callback leaves
  // a half-state — e.g. seeing credit but not knowing if a pending order
  // exists means we either over- or under-block. Easier to require both
  // up-front than to define partial-mode semantics.
  //
  // Keyed on the signer ALONE — credit and pending orders don't depend on the
  // order amount, so the fetch runs once. In fiatChargeAmount mode the amount
  // isn't known until the on-chain rate resolves (after this fetch); the gate
  // folds that later-arriving amount in via `deriveGate` at the return, with no
  // refetch. Keying on the amount here would fire a second fetch and, worse,
  // decide the gate from an amount still `undefined` at fetch time.
  const fetchKeyStr = opts.signer?.address ?? "";
  useEffect(() => {
    if (!opts.fetchCredit || !opts.fetchPendingOrders || !opts.signer?.address) {
      // No gate wired — record empty credit/pending so the derived gate is
      // allow and the UI doesn't hang on "loading".
      dispatch({ type: "CREDIT_LOADED", credit: 0n, pending: [] });
      return;
    }
    // Re-fetch is gated on `phase === "checkout"` so we don't churn the
    // gate state mid-flow; the post-completion refresh hook below
    // re-triggers explicitly when needed.
    if (state.phase !== "checkout") return;
    const userAddr = opts.signer.address;
    let cancelled = false;
    (async () => {
      try {
        const [credit, pending] = await Promise.all([
          opts.fetchCredit!(userAddr),
          opts.fetchPendingOrders!(userAddr),
        ]);
        if (cancelled) return;
        // Only B2B orders (placed through an integrator gateway) can race the
        // integrator's proxy credit, so only they should gate a new placement.
        // Narrow the host's pending list to the user's B2B order set from the
        // subgraph; legacy retail orders — including ones stuck "pending"
        // forever from before auto-cancellation existed — fall out and no
        // longer block. Resilient: passes through unchanged if it can't run.
        const b2bPending = await keepOnlyB2BPending(pending, opts.subgraphUrl, userAddr);
        if (cancelled) return;
        dispatch({ type: "CREDIT_LOADED", credit, pending: b2bPending });
      } catch {
        // Treat fetch failure as no-credit/no-pending so the user can
        // still place an order — better than blocking on a transient RPC
        // blip. The host's `onError` is reserved for placement-side
        // failures; failed credit reads aren't user-facing.
        if (!cancelled) {
          dispatch({ type: "CREDIT_LOADED", credit: 0n, pending: [] });
        }
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchKeyStr, state.phase]);

  // Liveness verify-once read. Reads livenessVerified(user) + livenessRequired()
  // and records whether the user is CLEARED (already verified, or the gate is
  // off) — it does NOT gate here. The prompt trigger is the fraud engine's
  // `liveliness_required` screening response, which is suspect-scoped; blanket-
  // gating on `livenessRequired()` would prompt every non-suspect user, since
  // the NEW integrator (V2) enforces only against fraud-engine-flagged wallets.
  //
  // No config → cleared (feature off). A read that reverts (integrator without
  // the gate) or an RPC blip → cleared=true (fail-open): the on-chain
  // validateOrder is the authoritative backstop, and a suspect that can't route
  // to the gate-less OLD integrator (no V1 credit) still reverts there. Re-reads
  // only while phase=checkout.
  const livenessKey = `${opts.liveness?.integratorAddress ?? ""}|${opts.signer?.address ?? ""}`;
  useEffect(() => {
    if (!opts.liveness || !opts.signer?.address) {
      dispatch({ type: "LIVENESS_OFF" });
      return;
    }
    if (state.phase !== "checkout") return;
    const cfg = opts.liveness;
    const userAddr = opts.signer.address;
    let cancelled = false;
    (async () => {
      try {
        const status = await fetchLivenessStatus(cfg.integratorAddress, userAddr, {
          chainId: opts.chainId,
          rpcUrl: opts.rpcUrl,
        });
        if (cancelled) return;
        // Cleared ⟺ computeLivenessGate is "ok" (gate off OR already verified).
        dispatch({ type: "LIVENESS_STATUS", cleared: computeLivenessGate(status, true) === "ok" });
      } catch {
        if (!cancelled) dispatch({ type: "LIVENESS_STATUS", cleared: true });
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livenessKey, state.phase]);

  // Inline fast-forward: when the user clicks Pay on a resumable order,
  // dispatch PLACED to flip out of the form, then read on-chain status
  // and walk the state machine forward to ACCEPTED / PAID / COMPLETED /
  // CANCELLED in one shot — avoids the 3s "Finding a merchant" flash on
  // an order that was already accepted while the modal was closed.
  // Mirrors the relevant branches of fetchOrderStatus; failures fall
  // back to the regular polling loop.
  const resumeOrder = useCallback(async (orderId: string, txHash: string) => {
    dispatch({ type: "PLACED", orderId, txHash });
    opts.onOrderPlaced?.(orderId, txHash);
    try {
      const [rawOrder, details] = await Promise.all([
        publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getOrdersById", args: [BigInt(orderId)] }),
        publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getAdditionalOrderDetails", args: [BigInt(orderId)] }),
      ]);
      const o = rawOrder as any;
      const d = details as any;
      const status = Number(o.status) as OrderStatus;
      currencyHexOf.current = { orderId, hex: o.currency as `0x${string}` };
      failedStatusReads.current = 0;
      dispatch({ type: "STATUS_REACHABLE", reachable: true });

      if (status === OrderStatus.CANCELLED) {
        removeStoredOrder(orderId);
        dispatch({
          type: "CANCELLED",
          reason: reasonFromReads(o, d),
        });
        tellHostEnd("cancel", orderId);
        return;
      }

      if (status >= OrderStatus.ACCEPTED) {
        let cur = "INR";
        try { cur = fromHex(o.currency as `0x${string}`, "string").replace(/\0/g, ""); } catch {}
        const actualFiat = d.actualFiatAmount > 0n ? d.actualFiatAmount : o.fiatAmount;
        const actualUsdc = d.actualUsdtAmount > 0n ? d.actualUsdtAmount : o.amount;
        const acceptedTs = d.acceptedTimestamp && d.acceptedTimestamp > 0n
          ? BigInt(d.acceptedTimestamp)
          : BigInt(Math.floor(Date.now() / 1000));
        dispatch({
          type: "ACCEPTED",
          fiatAmount: actualFiat,
          usdcAmount: o.amount,
          currency: cur,
          fee: BigInt(d.fixedFeePaid ?? 0n),
          actualUsdcAmount: actualUsdc,
          acceptedTimestamp: acceptedTs,
        });
        await decryptAndDispatch(o.encUpi, dispatch);

        if (status === OrderStatus.PAID) {
          await enterPaid(orderId, o.currency as `0x${string}`, BigInt(d.paidTimestamp ?? 0n));
        }
        if (status === OrderStatus.COMPLETED) {
          removeStoredOrder(orderId);
          dispatch({ type: "COMPLETED" });
          tellHostEnd("complete", orderId);
        }
      }
    } catch {
      // Non-fatal — the regular polling loop will catch up.
    }
  }, [opts, storeKeyStr]);

  const handlePlaceOrder = useCallback(async () => {
    if (!opts.placeOrder) return;

    // Resume short-circuit. The mount-time `RESUMABLE_FOUND` effect
    // populates `state.orderId` async, so a fast click before it fires
    // would miss the resume and place a duplicate. Read the store
    // synchronously as a safety net. "Pending" here means any non-
    // terminal status — PLACED, ACCEPTED, PAID all resume to the
    // tracking flow, which then fast-forwards to the right phase via
    // the inline chain fetch below. The 8s background poll handles
    // the cancellation case by clearing the entry before we get here.
    if (state.phase === "checkout") {
      let resumeOrderId = state.orderId;
      let resumeTxHash = state.txHash;
      if (!resumeOrderId && storeKey) {
        const stored = getActiveOrder(storeKey);
        if (stored) {
          resumeOrderId = stored.orderId;
          resumeTxHash = stored.txHash;
        }
      }
      if (resumeOrderId && !resumeOrderId.startsWith("demo")) {
        await resumeOrder(resumeOrderId, resumeTxHash ?? "");
        return;
      }
    }

    // Fiat all-in mode that hasn't resolved to a placeable USDC amount. The
    // Pay button is already gated on this, but guard defensively so a fast
    // click can't fire a zero/negative order before the rate lands (or when
    // the entered total is too small to cover the fee).
    if (!opts.demo && opts.fiatChargeAmount !== undefined && resolvedUsdcAmount === undefined) {
      const message =
        amountResolution.status === "too-small"
          ? "This amount is too small to process — it doesn't cover the transaction fee. Please use a larger amount."
          : amountResolution.status === "unavailable"
            ? "Couldn't load the exchange rate to price this order. Please try again."
            : "Still loading the exchange rate — please wait a moment and try again.";
      dispatch({ type: "INLINE_ERROR", message });
      return;
    }

    dispatch({ type: "PLACING" });

    if (opts.demo) {
      const fakeId = `demo${Date.now()}`;
      dispatch({ type: "PLACED", orderId: fakeId, txHash: "0xdemo" });
      opts.onOrderPlaced?.(fakeId, "0xdemo");
      const cur = opts.selectedCurrency?.symbol ?? opts.demoCurrency ?? "INR";
      // Honor the resolved amount in demo too (fiat mode converts via the
      // static demo rate); default to 10 USDC when no amount was supplied.
      const demoUsdc = resolvedUsdcAmount ?? BigInt(10 * 1e6);
      setTimeout(() => {
        const rate = DEMO_FIAT_RATE[cur] ?? 1;
        const demoFee = 100_000n; // demo: 0.10 USDC
        const demoFiat = opts.fiatChargeAmount ?? BigInt(Math.round(Number(demoUsdc) * rate));
        dispatch({
          type: "ACCEPTED",
          fiatAmount: demoFiat,
          usdcAmount: demoUsdc,
          currency: cur,
          fee: demoFee,
          // Clamp so a tiny fiatChargeAmount can't render a negative "you
          // receive" in demo (demo-only; no funds move).
          actualUsdcAmount: demoUsdc > demoFee ? demoUsdc - demoFee : 0n,
          acceptedTimestamp: BigInt(Math.floor(Date.now() / 1000)),
        });
        dispatch({ type: "DECRYPTED_UPI", upi: "p2pdemo@upi" });
      }, 5000);
      return;
    }

    const errorCtx: P2PErrorContext = {
      flow: "place-buy",
      chainId: opts.chainId,
      user: opts.signer?.address,
      diamondAddress: opts.diamondAddress,
      currency: opts.selectedCurrency?.symbol,
      circleId: opts.selectedCurrency?.circleId?.toString(),
      amountUsdc: resolvedUsdcAmount?.toString(),
    };
    try {
      let resolvedCurrency = opts.selectedCurrency;
      // Credit-only short-circuit: when credit fully covers the order, no
      // Diamond order is placed (the integrator redeems credit directly into
      // upstream goods), so the resolved circleId is unused on-chain.
      // Skip SDK routing — otherwise the SDK would probe `checkAssignable`
      // against the FULL `usdcAmount`, which can fail for unrelated reasons
      // (sole merchant has an ongoing order, daily cap, etc.) and block a
      // redemption that doesn't actually need a merchant. The host's
      // `placeOrder` callback is expected to return `creditOnly: true` here.
      const creditCoversFully =
        state.credit !== null &&
        resolvedUsdcAmount !== undefined &&
        resolvedUsdcAmount > 0n &&
        state.credit >= resolvedUsdcAmount;
      if (resolvedCurrency && resolvedCurrency.circleId === undefined && creditCoversFully) {
        // 0n is a sentinel — integrators that take the credit-only path
        // (e.g. LotPot's `userPlaceOrder` when `credit >= total`) ignore
        // the circleId argument entirely; we just need *something* to
        // pass through to the host callback.
        resolvedCurrency = { ...resolvedCurrency, circleId: 0n };
      }
      if (resolvedCurrency && resolvedCurrency.circleId === undefined) {
        if (!opts.subgraphUrl || !opts.usdcAddress || resolvedUsdcAmount === undefined) {
          throw missingRoutingInputsError(
            "Routing requires subgraphUrl, usdcAddress, and an amount (usdcAmount or fiatChargeAmount) when circleId is omitted on CurrencyOption.",
            errorCtx,
          );
        }
        // Resolved USDC order amount is known here (guarded above).
        const orderUsdc: bigint = resolvedUsdcAmount;
        // GROSS fiat the merchant validates against (subtotal + small-order
        // fee, in fiat). Precedence: explicit routing override → the all-in
        // fiat the integrator already gave us → derived from on-chain price.
        // Falls back to 0n if buyPrice hasn't loaded, letting the SDK route
        // without an eligibility filter.
        const routingFiat =
          opts.fiatAmount ??
          opts.fiatChargeAmount ??
          (state.buyPrice
            ? grossFiatForOrder(orderUsdc, state.buyPrice, state.smallOrderThreshold, state.smallOrderFixedFee)
            : 0n);

        const orders = createOrders({
          publicClient: publicClient as any,
          diamondAddress: opts.diamondAddress,
          usdcAddress: opts.usdcAddress,
          subgraphUrl: opts.subgraphUrl,
          relayIdentityStore: createLocalStorageRelayStore(),
        });
        const prepared = await orders.placeOrder.prepare({
          orderType: 0, // BUY
          // Widget's CurrencyOption.symbol is `string`; SDK validates against
          // its CurrencyCode enum at runtime via Zod. Cast to satisfy TS.
          currency: resolvedCurrency.symbol as any,
          user: opts.signer.address,
          amount: orderUsdc,
          fiatAmount: routingFiat,
          recipientAddr: opts.signer.address,
          preferredPaymentChannelConfigId: resolvedCurrency.paymentChannelConfigId ?? 0n,
        });
        if (prepared.isErr()) {
          // SDK error (e.g. "No eligible circles") is protocol jargon —
          // surface as a user-friendly routing error with the SDK error
          // preserved on err.cause for diagnostics.
          throw noEligibleMerchantsError(errorCtx, prepared.error);
        }
        const routedCircleId = prepared.value.meta?.circleId;
        if (routedCircleId === undefined) {
          throw noEligibleMerchantsError(errorCtx);
        }
        resolvedCurrency = { ...resolvedCurrency, circleId: routedCircleId };
      }

      // Fiat handed back to the host alongside the resolved USDC amount: the
      // exact all-in total in fiat mode, else the gross derived from the
      // resolved amount. Lets payment-gateway `placeOrder` callbacks encode
      // the widget-computed amount into their integrator tx.
      const contextFiat =
        opts.fiatChargeAmount ??
        (resolvedUsdcAmount !== undefined && state.buyPrice
          ? grossFiatForOrder(resolvedUsdcAmount, state.buyPrice, state.smallOrderThreshold, state.smallOrderFixedFee)
          : undefined);
      const runPlace = () =>
        opts.placeOrder!({
          currency: resolvedCurrency,
          usdcAmount: resolvedUsdcAmount,
          fiatAmount: contextFiat,
        });
      const result = opts.screening
        ? await processB2BBuyOrder({
            signer: opts.signer,
            screening: opts.screening,
            placeOrder: runPlace,
            // Cleared users (already verified on-chain, or the gate is off)
            // pass a `liveliness_required` response through without prompting.
            isLivenessVerified: state.livenessCleared,
          })
        : await runPlace();

      // Credit-only fast path: the host's integrator skipped the Diamond
      // entirely and redeemed credit on the spot (e.g. LotPot's
      // `userPlaceOrder` returning orderId=0 with credit covering the
      // total). No order tracking is needed — snap to the redeemed
      // success screen and fire onComplete immediately. The active-order
      // store is intentionally NOT touched here: no Diamond order id
      // means nothing to resume on a page reload.
      if (result.creditOnly) {
        dispatch({ type: "CREDIT_ONLY_PLACED", orderId: result.orderId, txHash: result.txHash });
        opts.onOrderPlaced?.(result.orderId, result.txHash);
        opts.onComplete?.(result.orderId);
        return;
      }

      dispatch({ type: "PLACED", orderId: result.orderId, txHash: result.txHash });
      if (storeKey) setActiveOrder(storeKey, { orderId: result.orderId, txHash: result.txHash });
      opts.onOrderPlaced?.(result.orderId, result.txHash);
    } catch (err: unknown) {
      const p2p = toP2PError(err, errorCtx);
      if (p2p.code === "SCREENING_LIVENESS_REQUIRED") {
        // Not an error: screening requires a one-time liveness check for
        // this (suspect) buyer. Surface the gate and let the user retry the
        // order once verified — the order was NOT placed. LIVENESS_REQUIRED
        // resets phase from "placing" back to "checkout" so the block renders.
        dispatch({ type: "LIVENESS_REQUIRED" });
        return;
      }
      dispatch({ type: "ERROR", message: p2p.userMessage, retryable: p2p.retryable });
      opts.onError?.(p2p);
    }
  }, [opts]);

  const markPaid = useCallback(async () => {
    if (!state.orderId) return;
    if (opts.demo) {
      dispatch({ type: "PAID" });
      const demoId = state.orderId;
      setTimeout(() => {
        if (stateRef.current.orderId !== demoId) return;
        dispatch({ type: "COMPLETED" });
        tellHostEnd("complete", demoId);
      }, 10000);
      return;
    }
    dispatch({ type: "INLINE_ERROR", message: null });
    try {
      const data = encodeFunctionData({ abi: DIAMOND_ABI, functionName: "paidBuyOrder", args: [BigInt(state.orderId)] });
      const { hash } = await opts.signer.sendTransaction({ to: opts.diamondAddress, data, gasLimit: 300000 });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error("The payment confirmation failed on chain");
      dispatch({ type: "PAID" });
      // The seller's deadline at once: the order's paid time is this tx's
      // block time. If that read fails, the paid-phase poll adds it.
      const orderId = state.orderId;
      const known = currencyHexOf.current;
      if (known && known.orderId === orderId) {
        try {
          const blk = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
          await enterPaid(orderId, known.hex, blk.timestamp);
        } catch {
          // The poll will retry.
        }
      }
    } catch (err: unknown) {
      // Keep the user on the accepted screen so they can retry. Dumping to a
      // dedicated error phase would erase the payment-details + order context.
      const p2p = toP2PError(err, {
        flow: "mark-paid",
        chainId: opts.chainId,
        user: opts.signer?.address,
        diamondAddress: opts.diamondAddress,
        orderId: state.orderId ?? undefined,
      });
      dispatch({ type: "INLINE_ERROR", message: p2p.userMessage });
    }
  }, [state.orderId, opts, enterPaid, publicClient]);

  // Leaving the can't-find-this-order screen: drop the id from the resume
  // store (only now, so an order that turns up late is still resumable while
  // the screen is open) and go back to the form.
  // The host gets no onCancel: nothing was cancelled on chain (see onCancel's
  // doc). A tracking-only widget (no placeOrder) has no form to go back to,
  // so it keeps watching the id; if the order turns up, the real callbacks
  // follow.
  const dropMissingOrder = useCallback(() => {
    const { orderMissing, orderId } = stateRef.current;
    if (!orderMissing || !orderId) return;
    removeStoredOrder(orderId);
    if (opts.placeOrder) dispatch({ type: "RESET_MISSING" });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeKeyStr, opts.placeOrder]);
  // Same action; the name reads better at the "Start a new payment" button.
  const startNewPayment = dropMissingOrder;

  const cancelOrder = useCallback(async () => {
    if (!state.orderId) return;
    if (opts.demo) {
      dispatch({ type: "CANCELLED", reason: stateRef.current.phase === "accepted" ? "after-accept" : "user" });
      tellHostEnd("cancel", state.orderId);
      return;
    }
    dispatch({ type: "INLINE_ERROR", message: null });
    try {
      const data = encodeFunctionData({
        abi: [{ name: "cancelOrder", type: "function", stateMutability: "nonpayable", inputs: [{ name: "_orderId", type: "uint256" }], outputs: [] }],
        functionName: "cancelOrder", args: [BigInt(state.orderId)],
      });
      const { hash } = await opts.signer.sendTransaction({ to: opts.diamondAddress, data, gasLimit: 300000 });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error("The cancel transaction failed on chain");
      removeStoredOrder(state.orderId);
      // The poll may have seen the cancel first (it already told the host).
      if (stateRef.current.phase === "cancelled") return;
      // Reason from where the order is now, not when the button was pressed:
      // a seller may have accepted meanwhile (maybe seen in another tab), so
      // ask the chain too, and never claim "not charged" if it was taken.
      let reason: CancelReason = stateRef.current.phase === "accepted" ? "after-accept" : "user";
      try {
        const [o, d] = (await Promise.all([
          publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getOrdersById", args: [BigInt(state.orderId)] }),
          publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getAdditionalOrderDetails", args: [BigInt(state.orderId)] }),
        ])) as [any, any];
        reason = maxCancelReason(reason, reasonFromReads(o, d));
      } catch {
        // The local phase is the best we have.
      }
      // Re-read after the await (TS keeps the narrowing from above).
      if ((stateRef.current.phase as CheckoutPhase) === "cancelled") return;
      dispatch({ type: "CANCELLED", reason });
      tellHostEnd("cancel", state.orderId);
    } catch (err: unknown) {
      // The keeper (or another tab) cancelled it first, so the user's cancel
      // reverted: that is the outcome they wanted, not an error. The poll
      // may not have seen it yet ("Cancel it now" races the keeper), so ask.
      if (stateRef.current.phase === "cancelled") return;
      try {
        const [o, d] = (await Promise.all([
          publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getOrdersById", args: [BigInt(state.orderId)] }),
          publicClient.readContract({ address: opts.diamondAddress, abi: DIAMOND_ABI, functionName: "getAdditionalOrderDetails", args: [BigInt(state.orderId)] }),
        ])) as [any, any];
        if (Number(o.status) === OrderStatus.CANCELLED) {
          removeStoredOrder(state.orderId);
          dispatch({ type: "CANCELLED", reason: reasonFromReads(o, d) });
          tellHostEnd("cancel", state.orderId);
          return;
        }
      } catch {
        // Fall through to the error.
      }
      if ((stateRef.current.phase as CheckoutPhase) === "cancelled") return;
      // Inline-only: keep the accepted-screen context so the user sees what
      // went wrong and can retry / sign in again. The old behavior flipped
      // phase to "error" and blanked the modal.
      const p2p = toP2PError(err, {
        flow: "cancel",
        chainId: opts.chainId,
        user: opts.signer?.address,
        diamondAddress: opts.diamondAddress,
        orderId: state.orderId ?? undefined,
      });
      dispatch({ type: "INLINE_ERROR", message: p2p.userMessage });
    }
  }, [state.orderId, opts]);

  // Leave the error screen for the checkout form (non-retryable errors).
  const dismissError = useCallback(() => dispatch({ type: "ERROR_DISMISSED" }), []);

  // Run the one-time liveness check: open the hosted wizard in a popup, redeem
  // the returned code for an attestation, and submit it on-chain. Mirrors the
  // markPaid write pattern (encodeFunctionData → signer.sendTransaction →
  // wait). The on-chain `livenessVerified[user]` flag makes this verify-once.
  const startLivenessVerification = useCallback(async () => {
    const cfg = opts.liveness;
    if (!cfg || !opts.signer?.address) return;
    dispatch({ type: "LIVENESS_VERIFYING" });
    try {
      const verifyState = `lv-${Math.random().toString(36).slice(2)}`;
      const returnUrl = window.location.origin + window.location.pathname;
      const { widget_url } = await createLivenessSession(cfg.proxyUrl, {
        wallet_pubkey: opts.signer.address,
        redirect_uri: returnUrl,
        tenant: cfg.tenant,
        state: verifyState,
      });
      const code = await openVerifyPopup(widget_url, window.location.origin, verifyState);
      if (!code) {
        dispatch({
          type: "LIVENESS_VERIFY_FAILED",
          message: "Verification was not completed. Please try again.",
        });
        return;
      }
      const att = await redeemLivenessAttestation(cfg.proxyUrl, code);
      const data = encodeFunctionData({
        abi: LIVENESS_GATE_ABI,
        functionName: "submitLivenessAttestation",
        args: [att.nullifier, att.limit, att.expiry, att.signature],
      });
      const { hash } = await opts.signer.sendTransaction({
        to: cfg.integratorAddress,
        data,
        gasLimit: 250000,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      dispatch({ type: "LIVENESS_VERIFIED" });
    } catch (err: unknown) {
      const p2p = toP2PError(err, {
        flow: "liveness",
        chainId: opts.chainId,
        user: opts.signer?.address,
      });
      dispatch({ type: "LIVENESS_VERIFY_FAILED", message: p2p.userMessage });
    }
  }, [opts]);

  // Concurrency gate, DERIVED (not stored) so it recomputes from the current
  // resolved amount every render — see `deriveGate`. Keeps fiatChargeAmount
  // mode from flashing an enabled Pay button to a user with a pending order in
  // the window after the rate resolves but before an amount-keyed refetch used
  // to correct the gate. The fetch above is signer-keyed and runs once.
  const gateWired = Boolean(
    opts.fetchCredit && opts.fetchPendingOrders && opts.signer?.address,
  );
  const gate = useMemo(
    () => deriveGate(gateWired, state.pendingOrders, resolvedUsdcAmount),
    [gateWired, state.pendingOrders, resolvedUsdcAmount],
  );

  return {
    state,
    handlePlaceOrder,
    markPaid,
    cancelOrder,
    startNewPayment,
    dropMissingOrder,
    startLivenessVerification,
    dismissError,
    // Effective order amount + its resolution status, so the widget renders
    // the breakdown / gates the Pay button consistently in both usdcAmount
    // and fiatChargeAmount modes.
    resolvedUsdcAmount,
    amountStatus: amountResolution.status,
    // Derived credit/concurrency gate: "loading" | { allow } | { reject }.
    gate,
  };
}
