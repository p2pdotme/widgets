import * as fraudEngineSdk from "@p2pdotme/sdk/fraud-engine";
import {
  encryptPayload,
  getFingerprint,
  getSignedHeaders,
  type FraudEngineSigner,
} from "@p2pdotme/sdk/fraud-engine";
import type {
  CheckoutSigner,
  PlaceOrderResult,
  ScreeningConfig,
} from "../types";
import {
  classifyError,
  livenessRequiredError,
  P2PError,
  logP2PError,
  screeningApiError,
  screeningFailedError,
  screeningRejectedError,
  screeningConfigError,
  screeningLogError,
  screeningSignError,
  SIGNATURE_PROMPT_TIMEOUT,
  screeningSignerMissingError,
  type P2PErrorContext,
} from "./errors";

interface B2BScreeningResponse {
  activity_log_id: number | null;
  approved?: boolean;
  reason?: string | null;
  message?: string | null;
  restricted_until?: string | null;
  /** Backend flagged this buyer (sybil cluster / rapid cancellations):
   *  the client must complete a liveness check before the order proceeds. */
  liveliness_required?: boolean;
}

interface ProcessArgs {
  signer: CheckoutSigner;
  screening: ScreeningConfig;
  placeOrder: () => Promise<PlaceOrderResult>;
  /** On-chain `livenessVerified(user)` (or gate-off) — when the caller has
   *  already cleared the user, a `liveliness_required` response is honoured
   *  without re-prompting, so the placed order proceeds. */
  isLivenessVerified?: boolean;
}

export async function processB2BBuyOrder(
  args: ProcessArgs,
): Promise<PlaceOrderResult> {
  const ctx: P2PErrorContext = {
    flow: "screening",
    user: args.signer?.address,
  };
  // Fail closed: screening is configured, so a buy is placed only on an
  // explicit approval from the fraud engine. A signer that can't sign
  // can't be screened, so the order is refused, never placed unscreened.
  const fraudSigner = toFraudEngineSigner(args.signer);
  if (!fraudSigner) {
    throw screeningSignerMissingError(ctx);
  }

  // Fingerprint Pro device check, started first so it runs beside
  // everything below. Never awaited: the buy never waits for it and
  // it can't fail the buy. It reuses the screening's signed headers
  // (no second wallet prompt) and joins the screening through its
  // activity_log_id. The fraud engine decides whether it runs at all.
  // The headers settle the moment the screening is signed, not when it
  // answers, so a slow screening never runs the check out of time;
  // only the activity_log_id waits for the answer. Settling twice is a
  // no-op.
  let settleHeaders: (headers: Record<string, string> | null) => void =
    () => {};
  const signedHeaders = new Promise<Record<string, string> | null>(
    (resolve) => {
      settleHeaders = resolve;
    },
  );
  let settleActivityLogId: (id: number | null) => void = () => {};
  const activityLogIdSettled = new Promise<number | null>((resolve) => {
    settleActivityLogId = resolve;
  });
  startDeviceCheck({
    apiUrl: args.screening.apiUrl,
    signer: fraudSigner,
    trigger: "b2b_buy_order",
    source: args.screening.orderSource,
    signedHeaders,
    activityLogId: activityLogIdSettled,
  });

  // Fire-and-await fingerprint log first, with a short timeout.
  // Doing this before the activity log ensures the backend cluster
  // gate sees the most up-to-date wallet→fingerprint mapping for
  // this device/domain. Failures are fail-open: a missing
  // fingerprint must never block a buy. The one exception is its
  // signature: a user who declines this prompt has declined the
  // verification, so the buy stops here rather than raising a second
  // prompt for the screening that they would decline as well.
  try {
    await postFingerprintLog(fraudSigner, args.screening);
  } catch (err) {
    if (
      err instanceof P2PError &&
      (err.code === "SCREENING_SIGN_REJECTED" || err.code === "SCREENING_SIGN_FAILED")
    ) {
      // Nothing was signed: let the device check skip instead of waiting.
      settleHeaders(null);
      settleActivityLogId(null);
      throw classifyError(err, ctx);
    }
    logP2PError(classifyError(err, ctx));
  }

  // Fail-closed semantics: placeOrder runs only on `approved=true`.
  // A declined signature, a network error, a non-2xx, or a response
  // without an approval all stop the buy here (after the device check's
  // promises settle below), and an explicit `approved=false` is a hard
  // reject.
  let screeningResponse: B2BScreeningResponse | null = null;
  let screeningError: unknown;
  try {
    screeningResponse = await postB2BActivityLog(
      fraudSigner,
      args.screening,
      settleHeaders,
    );
  } catch (err) {
    screeningError = err;
  }
  // On every path, rejection included (the device is evidence then
  // too). If the screening never signed, the headers settle as null
  // here and the device check skips before any billed identification.
  settleHeaders(null);
  settleActivityLogId(screeningResponse?.activity_log_id ?? null);

  if (!screeningResponse) {
    throw screeningFailedError(screeningError, ctx);
  }

  if (screeningResponse.approved === false) {
    throw screeningRejectedError(screeningResponse, ctx);
  }

  // Screening may approve but require a liveness (proof-of-personhood)
  // check first (sybil-cluster / rapid-cancellation suspects). Don't place
  // the order — the caller surfaces the liveness step and retries once the
  // user is verified. Already-verified users pass straight through.
  if (
    screeningResponse?.liveliness_required === true &&
    args.isLivenessVerified !== true
  ) {
    throw livenessRequiredError(screeningResponse, ctx);
  }

  const activityLogId = screeningResponse.activity_log_id ?? null;
  const result = await args.placeOrder();

  if (activityLogId !== null) {
    void linkOrder(
      fraudSigner,
      args.screening,
      activityLogId,
      result.orderId,
    ).catch((err) => logP2PError(classifyError(err, { ...ctx, orderId: result.orderId })));
  }

  return result;
}

function toFraudEngineSigner(s: CheckoutSigner): FraudEngineSigner | null {
  if (!s.signMessage) return null;
  return {
    address: s.address,
    signerAddress: s.signerAddress ?? s.address,
    signMessage: s.signMessage,
  };
}

async function postB2BActivityLog(
  signer: FraudEngineSigner,
  screening: ScreeningConfig,
  onSigned?: (headers: Record<string, string>) => void,
): Promise<B2BScreeningResponse> {
  const userAddress = signer.address.toLowerCase();
  const timestamp = Date.now();
  const aad = `b2b_buy_order|${userAddress}|${timestamp}`;

  const od = screening.orderDetails ?? {};
  const ud = screening.userDetails ?? {};
  const payload = JSON.stringify({
    user_details: {
      currency: ud.currency,
      country: ud.country,
      language: ud.language,
      login_method: ud.loginMethod,
      login_email: ud.loginEmail,
      login_phone: ud.loginPhone,
    },
    transaction_details: {
      crypto_amount: od.cryptoAmount,
      fiat_amount: od.fiatAmount,
      currency: od.currency,
      recipient_address: od.recipientAddress,
      fee: od.fee,
      amount_after_fee: od.amountAfterFee,
      payment_method: od.paymentMethod,
      estimated_processing_time: od.estimatedProcessingTime,
      order_timestamp: timestamp,
      order_source: screening.orderSource,
    },
    device_details: getMinimalDeviceDetails(),
    // Used by the backend B2B cluster gate to scope rejection to
    // the originating product domain. Ecosystem wallets shared
    // across products are not blocked across the whole ecosystem.
    domain: getDomain(),
  });

  let encrypted: string;
  try {
    encrypted = await encryptPayload(payload, aad, screening.encryptionKey);
  } catch (err) {
    // A bad key or no crypto.subtle (insecure context): retrying won't help.
    throw screeningConfigError(
      `Couldn't encrypt the screening payload: ${err instanceof Error ? err.message : String(err)}`,
      { flow: "screening", user: userAddress },
      err,
    );
  }
  const headers = await signScreening(signer, "activity-log", userAddress);
  onSigned?.(headers);

  const endpoint = "/activity-logs/b2b-buy-order";
  const url = `${trimSlash(screening.apiUrl)}${endpoint}`;
  // Screening fails closed, so a hung engine must end as a retryable error
  // rather than an endless spinner. The timeout covers the body read too.
  const data = await withTimeout(SCREENING_TIMEOUT_MS, async (signal) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        user_address: userAddress,
        timestamp,
        encrypted_payload: encrypted,
      }),
      signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw screeningApiError(
        res.status,
        endpoint,
        { flow: "screening", user: userAddress },
        detail,
      );
    }
    try {
      return (await res.json()) as B2BScreeningResponse | null;
    } catch (err) {
      // A timeout while reading the body is still a timeout.
      if (signal?.aborted) throw err;
      // A 200 that isn't JSON is a wrong apiUrl (e.g. an SPA host
      // answering index.html), which a retry won't fix.
      throw screeningConfigError(
        `${endpoint} answered 200 with a body that isn't JSON; check screening.apiUrl (it must include /api/v1)`,
        { flow: "screening", user: userAddress },
        err,
      );
    }
  });
  // Fail closed: anything but an explicit boolean decision is no answer,
  // and a 200 without one is the wrong endpoint, not an outage.
  if (
    !data ||
    typeof data !== "object" ||
    (data.approved !== true && data.approved !== false)
  ) {
    throw screeningConfigError(
      `${endpoint} answered 200 without an approved decision; check screening.apiUrl`,
      { flow: "screening", user: userAddress },
    );
  }
  // Reject responses legitimately omit activity_log_id only when the
  // backend short-circuited before persisting (shouldn't happen, but
  // defensively allow null on approved=false). For approved!=false
  // we still require activity_log_id so the post-tx /link-order call
  // has something to bind to.
  if (data.approved !== false && data.activity_log_id == null) {
    // The engine answered, so this isn't an outage a retry would clear.
    throw screeningConfigError(
      `${endpoint} approved without an activity_log_id`,
      { flow: "screening", user: userAddress },
    );
  }
  return data;
}

async function linkOrder(
  signer: FraudEngineSigner,
  screening: ScreeningConfig,
  activityLogId: number,
  orderId: string,
): Promise<void> {
  const headers = await getSignedHeaders(signer, "link-order");
  const endpoint = "/activity-logs/link-order";
  const url = `${trimSlash(screening.apiUrl)}${endpoint}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      activity_log_id: activityLogId,
      order_id: orderId,
      user_address: signer.address.toLowerCase(),
    }),
  });
  if (!res.ok) {
    throw screeningLogError(res.status, endpoint, {
      flow: "screening",
      user: signer.address,
      orderId,
    });
  }
}

function getMinimalDeviceDetails(): Record<string, unknown> {
  if (typeof navigator === "undefined") return {};
  const screenObj = typeof screen !== "undefined" ? screen : null;
  const tz =
    typeof Intl !== "undefined"
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : undefined;
  return {
    user_agent: navigator.userAgent,
    platform: navigator.platform,
    language: navigator.language,
    languages: Array.from(navigator.languages ?? []),
    screen_width: screenObj?.width ?? 0,
    screen_height: screenObj?.height ?? 0,
    device_pixel_ratio:
      typeof window !== "undefined" ? window.devicePixelRatio : 1,
    timezone: tz,
    timezone_offset: new Date().getTimezoneOffset(),
    cookies_enabled: navigator.cookieEnabled,
    do_not_track: navigator.doNotTrack ?? null,
    online: navigator.onLine,
    touch_support: typeof window !== "undefined" && "ontouchstart" in window,
    max_touch_points: navigator.maxTouchPoints ?? 0,
    vendor: navigator.vendor ?? "",
    app_version: navigator.appVersion,
    color_depth: screenObj?.colorDepth ?? 0,
    pixel_depth: screenObj?.pixelDepth ?? 0,
  };
}

/**
 * How long the b2b-buy-order request may take before the buy is refused.
 * Generous on purpose: the engine saves an approval before it answers and
 * counts it as an order in progress, so giving up on a slow answer that
 * did approve makes a retry come back `order_in_progress`.
 */
export const SCREENING_TIMEOUT_MS = 30_000;
/** The fingerprint log is fail-open, so it gets a short leash. */
export const FINGERPRINT_LOG_TIMEOUT_MS = 5_000;
/**
 * How long a screening signature prompt may stay unanswered (a dropped
 * WalletConnect session never settles). The engine refuses signatures
 * older than 300 s anyway.
 */
export const SIGNATURE_TIMEOUT_MS = 120_000;

/**
 * Runs `run` with an AbortSignal that fires after `ms`, and clears the
 * timer when it settles. AbortController + setTimeout rather than
 * AbortSignal.timeout, which Safari < 16 and older WebViews lack.
 */
async function withTimeout<T>(
  ms: number,
  run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof AbortController === "undefined") {
      // Can't cancel the request, but the buy still mustn't hang on it.
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
      });
      return await Promise.race([run(undefined), expired]);
    }
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), ms);
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Signs a screening request. Any failure here is the signing step, however
 * the wallet words it (see screeningSignError), and a prompt left
 * unanswered for SIGNATURE_TIMEOUT_MS fails as SCREENING_SIGN_FAILED.
 */
async function signScreening(
  signer: FraudEngineSigner,
  action: "activity-log" | "fingerprint-log",
  userAddress: string,
): Promise<Record<string, string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unanswered = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(
            new Error(
              `Wallet didn't answer the ${action} signature request within ${SIGNATURE_TIMEOUT_MS / 1000} s`,
            ),
            // The prompt stays open in the wallet: screeningSignError says so.
            { name: SIGNATURE_PROMPT_TIMEOUT },
          ),
        ),
      SIGNATURE_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([getSignedHeaders(signer, action), unanswered]);
  } catch (err) {
    throw screeningSignError(err, { flow: "screening", user: userAddress });
  } finally {
    clearTimeout(timer);
  }
}

function trimSlash(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

/**
 * Embedding hostname for B2B contexts. Stripped to hostname so
 * scheme/port don't fragment clusters. Empty string in non-browser
 * envs (SSR, jsdom missing window) — the backend treats empty as
 * "unknown" and skips cluster filtering.
 */
function getDomain(): string {
  if (typeof window !== "undefined" && window.location) {
    return window.location.hostname || "";
  }
  return "";
}

/**
 * POST /fingerprint-log. Fire-before-order so the backend cluster
 * gate sees the freshest wallet→fingerprint mapping for this device.
 * Short timeout + fail-open: a missing fingerprint must not block
 * the buy. A failed signature throws SCREENING_SIGN_REJECTED or
 * SCREENING_SIGN_FAILED, which the caller does not swallow.
 */
async function postFingerprintLog(
  signer: FraudEngineSigner,
  screening: ScreeningConfig,
): Promise<void> {
  const fingerprintResult = await getFingerprint(3000);
  if (!fingerprintResult) {
    return;
  }
  const userAddress = signer.address.toLowerCase();
  const timestamp = Date.now();
  const aad = `fingerprint|${userAddress}|${timestamp}`;
  const payload = JSON.stringify({
    fingerprint_id: fingerprintResult.visitorId,
    is_b2b: true,
    domain: getDomain(),
  });
  const encrypted = await encryptPayload(payload, aad, screening.encryptionKey);
  const headers = await signScreening(signer, "fingerprint-log", userAddress);

  const endpoint = "/fingerprint-log";
  const url = `${trimSlash(screening.apiUrl)}${endpoint}`;
  // A hung engine must not stall the buy here, before the screening.
  const res = await withTimeout(FINGERPRINT_LOG_TIMEOUT_MS, (signal) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        user_address: userAddress,
        timestamp,
        encrypted_payload: encrypted,
      }),
      signal,
    }),
  );
  if (!res.ok) {
    throw screeningLogError(res.status, endpoint, {
      flow: "screening",
      user: userAddress,
    });
  }
}

type CaptureDevice = (params: {
  apiUrl: string;
  signer: FraudEngineSigner;
  trigger: "b2b_buy_order";
  source?: string;
  signedHeaders?: PromiseLike<Record<string, string> | null>;
  activityLogId?: PromiseLike<number | null>;
}) => Promise<unknown>;

/** The SDK's DeviceCaptureResult, as far as this file reads it. */
type CaptureResult = { status?: string; reason?: string };

/**
 * Worth a console warning: no device data came of it. "sent" and
 * "disabled" (the engine has it off) are normal, and so is "skipped" for
 * a trigger the engine doesn't want.
 */
function captureWentWrong(result: CaptureResult | null | undefined): boolean {
  const status = result?.status;
  if (status === "failed" || status === "unavailable") return true;
  return status === "skipped" && result?.reason !== "trigger_off";
}

/**
 * Start the SDK's Fingerprint Pro capture without ever touching the buy;
 * anything that goes wrong is only logged. Looked up at runtime so a host
 * app that resolved an SDK without `captureDevice` still checks out
 * normally.
 *
 * Through Reflect.get, not `fraudEngineSdk.captureDevice`: webpack checks a
 * namespace member access against the module's exports and fails a Next.js
 * production build when it is missing. npm dedupes our
 * `npm:@p2p-foundation/sdk` alias onto a host's own `@p2pdotme/sdk` 1.3.x,
 * which has no `captureDevice`, so that build broke (payqr, 1.13.0 tarball).
 */
function startDeviceCheck(params: Parameters<CaptureDevice>[0]): void {
  try {
    const capture = Reflect.get(fraudEngineSdk, "captureDevice") as
      | CaptureDevice
      | undefined;
    if (typeof capture !== "function") return;
    void capture(params).then(
      (result) => {
        const r = result as CaptureResult | null | undefined;
        if (captureWentWrong(r)) {
          console.warn("[p2p-widget:screening] device check did not complete", {
            status: r?.status,
            reason: r?.reason,
          });
        }
      },
      (err: unknown) => {
        console.warn("[p2p-widget:screening] device check failed", err);
      },
    );
  } catch (err) {
    // Never let the device check affect checkout; just say why.
    console.warn("[p2p-widget:screening] device check failed", err);
  }
}
