import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Screening is configured on every call here, so the buy must be placed only
// on an explicit `approved: true`. Anything else (declined signature, network
// error, non-2xx, a response without a decision, a signer that can't sign)
// must refuse the order without calling placeOrder.

const encryptPayload = vi.fn();
const getFingerprint = vi.fn();
const getSignedHeaders = vi.fn();
vi.mock("@p2pdotme/sdk/fraud-engine", () => ({
  // The Fingerprint Pro device check (#93) is covered in b2bFraudEngine.test.ts.
  captureDevice: vi.fn(async () => ({ status: "disabled" })),
  encryptPayload: (...args: unknown[]) => encryptPayload(...args),
  getFingerprint: (...args: unknown[]) => getFingerprint(...args),
  getSignedHeaders: (...args: unknown[]) => getSignedHeaders(...args),
}));

import {
  processB2BBuyOrder,
  SCREENING_TIMEOUT_MS,
  SIGNATURE_TIMEOUT_MS,
} from "../src/core/b2b-fraud-engine";
import { P2PError } from "../src/core/errors";

const WALLET = "0x2240be4196be8f91f1981d5b3d4086c601612310";
const screening = {
  apiUrl: "https://fe.example/api/v1",
  encryptionKey: "11".repeat(32),
  orderSource: "partner-checkout",
};
const signer = {
  address: WALLET as `0x${string}`,
  sendTransaction: vi.fn(),
  signMessage: vi.fn(async () => "0xsig"),
};
const HEADERS = { "X-Signer-Address": WALLET, "X-Signature": "0xsig", "X-Timestamp": "1" };

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Routes the widget's fetches; `screeningAnswer` is the b2b-buy-order reply. */
function routeFetch(screeningAnswer: () => Promise<Response> | Response) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/fingerprint-log")) return json({ success: true });
    if (url.endsWith("/activity-logs/b2b-buy-order")) return screeningAnswer();
    if (url.endsWith("/activity-logs/link-order")) return json({ success: true });
    throw new Error(`unexpected fetch ${url}`);
  });
}

function placeOrderSpy() {
  return vi.fn(async () => ({ orderId: "900001", txHash: "0xabc" }));
}

async function run(
  placeOrder: ReturnType<typeof placeOrderSpy>,
  overrides: { signer?: unknown; isLivenessVerified?: boolean } = {},
) {
  return processB2BBuyOrder({
    signer: (overrides.signer ?? signer) as never,
    screening: screening as never,
    placeOrder: placeOrder as never,
    isLivenessVerified: overrides.isLivenessVerified,
  });
}

async function expectRefused(
  promise: Promise<unknown>,
  code: string,
): Promise<P2PError> {
  const err = await promise.then(
    () => {
      throw new Error("expected the buy to be refused");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(P2PError);
  expect((err as P2PError).code).toBe(code);
  return err as P2PError;
}

describe("processB2BBuyOrder fails closed", () => {
  beforeEach(() => {
    encryptPayload.mockReset().mockResolvedValue("ciphertext");
    getFingerprint.mockReset().mockResolvedValue({ visitorId: "v1", confidence: 0.9 });
    getSignedHeaders.mockReset().mockResolvedValue(HEADERS);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("places the order on approved=true and links it", async () => {
    const fetchSpy = routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    const placeOrder = placeOrderSpy();

    const result = await run(placeOrder);

    expect(result).toEqual({ orderId: "900001", txHash: "0xabc" });
    expect(placeOrder).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(fetchSpy.mock.calls.some(([u]) => String(u).endsWith("/link-order"))).toBe(true),
    );
  });

  it("refuses on approved=false", async () => {
    routeFetch(() =>
      json({ success: true, approved: false, reason: "user_blacklisted", activity_log_id: 7 }),
    );
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_REJECTED");

    expect(err.retryable).toBe(false);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses when the user declines the screening signature", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") {
        throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      }
      return HEADERS;
    });
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_SIGN_REJECTED");

    expect(err.retryable).toBe(true);
    expect(err.category).toBe("screening");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("stops at the first prompt when the user declines the fingerprint-log signature", async () => {
    const fetchSpy = routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "fingerprint-log") {
        throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      }
      return HEADERS;
    });
    const placeOrder = placeOrderSpy();

    await expectRefused(run(placeOrder), "SCREENING_SIGN_REJECTED");

    // One prompt only: the screening signature is never asked for.
    expect(getSignedHeaders).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("treats a WalletConnect-style 'disapproved' as a decline", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") throw new Error("User disapproved requested methods");
      return HEADERS;
    });
    const placeOrder = placeOrderSpy();

    await expectRefused(run(placeOrder), "SCREENING_SIGN_REJECTED");

    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("calls a signing failure that isn't a decline SCREENING_SIGN_FAILED, not the user's doing", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") throw new Error("Internal JSON-RPC error.");
      return HEADERS;
    });
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(true);
    expect(err.userMessage).not.toMatch(/approve/i);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it.each([
    "The method personal_sign is not supported",
    "personal_sign not supported by this wallet",
  ])("doesn't offer a retry when the wallet says %j (no code)", async (message) => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") throw new Error(message);
      return HEADERS;
    });

    const err = await expectRefused(run(placeOrderSpy()), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(false);
  });

  it("asks the user to close the open prompt when the wallet says one is already pending (-32002)", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") {
        throw Object.assign(
          new Error("Request of type 'personal_sign' already pending for origin https://shop.example. Please wait."),
          { code: -32002 },
        );
      }
      return HEADERS;
    });

    const err = await expectRefused(run(placeOrderSpy()), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(true);
    expect(err.userMessage).toMatch(/open in your wallet/i);
  });

  it("asks to close the open prompt when 'already pending' comes without a code", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") throw new Error("Request of type 'personal_sign' already pending");
      return HEADERS;
    });

    const err = await expectRefused(run(placeOrderSpy()), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(true);
    expect(err.userMessage).toMatch(/open in your wallet/i);
  });

  it("doesn't blame an open prompt for a -32002 that isn't about one", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") {
        throw Object.assign(new Error("Requested resource not available"), { code: -32002 });
      }
      return HEADERS;
    });

    const err = await expectRefused(run(placeOrderSpy()), "SCREENING_SIGN_FAILED");

    expect(err.userMessage).not.toMatch(/open in your wallet/i);
  });

  it("doesn't offer a retry when the wallet says 'Method not found' without a code", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") throw new Error("Method not found");
      return HEADERS;
    });

    const err = await expectRefused(run(placeOrderSpy()), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(false);
  });

  it("doesn't offer a retry to a wallet without personal_sign (JSON-RPC -32601)", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") {
        throw Object.assign(new Error("Method not found"), { code: -32601 });
      }
      return HEADERS;
    });

    const err = await expectRefused(run(placeOrderSpy()), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(false);
  });

  it("doesn't offer a retry to a wallet that can't sign at all (EIP-1193 4200)", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockImplementation(async (_signer: unknown, purpose: string) => {
      if (purpose === "activity-log") {
        throw Object.assign(new Error("The requested method is not supported"), { code: 4200 });
      }
      return HEADERS;
    });
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_SIGN_FAILED");

    expect(err.retryable).toBe(false);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("fails a signature prompt left unanswered, instead of spinning forever", async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
      getSignedHeaders.mockReturnValue(new Promise(() => {})); // wallet never answers
      const placeOrder = placeOrderSpy();

      const outcome = run(placeOrder).then(
        () => null,
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(SIGNATURE_TIMEOUT_MS);
      const err = (await outcome) as P2PError;

      expect(err).toBeInstanceOf(P2PError);
      expect(err.code).toBe("SCREENING_SIGN_FAILED");
      expect(err.retryable).toBe(true);
      // The prompt is still open in the wallet: the user must deal with it first.
      expect(err.userMessage).toMatch(/open in your wallet/i);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(placeOrder).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blames the device clock for a 401 Signature expired, without a retry", async () => {
    // The widget signs right before sending and caps the wait far below the
    // engine's 300 s, so only a skewed clock can expire the signature.
    routeFetch(() => json({ detail: "Signature expired (412s old, max 300s)" }, 401));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_CONFIG_ERROR");

    expect(err.retryable).toBe(false);
    expect(err.userMessage).toMatch(/clock/i);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("still times out a hung engine where AbortController is missing", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("AbortController", undefined);
    try {
      vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => {})); // never answers
      const placeOrder = placeOrderSpy();

      const outcome = run(placeOrder).then(
        () => null,
        (e: unknown) => e,
      );
      // 5 s fingerprint log (fail-open), then the screening's own limit.
      await vi.advanceTimersByTimeAsync(5_000 + SCREENING_TIMEOUT_MS);
      const err = (await outcome) as P2PError;

      expect(err).toBeInstanceOf(P2PError);
      expect(err.code).toBe("SCREENING_API_ERROR");
      expect(placeOrder).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("stops at the first prompt when the wallet can't sign the fingerprint log", async () => {
    const fetchSpy = routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    getSignedHeaders.mockRejectedValue(new Error("Method not supported"));
    const placeOrder = placeOrderSpy();

    await expectRefused(run(placeOrder), "SCREENING_SIGN_FAILED");

    expect(getSignedHeaders).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("gives the screening request a timeout and refuses when it fires", async () => {
    let signal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/fingerprint-log")) return json({ success: true });
      signal = init?.signal;
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const placeOrder = placeOrderSpy();

    await expectRefused(run(placeOrder), "SCREENING_API_ERROR");

    expect(signal).toBeInstanceOf(AbortSignal);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses when the fraud engine can't be reached", async () => {
    routeFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_API_ERROR");

    expect(err.retryable).toBe(true);
    expect(err.cause).toBeInstanceOf(TypeError);
    expect(err.userMessage).not.toMatch(/can still proceed/i);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it.each([408, 429, 500, 503])("refuses on a %i, as a retryable outage", async (status) => {
    routeFetch(() => json({ detail: "nope" }, status));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_API_ERROR");

    expect(err.retryable).toBe(true);
    expect(err.message).toContain(String(status));
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404])("refuses on a %i, as an error a retry won't fix", async (status) => {
    routeFetch(() => json({ detail: "nope" }, status));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_CONFIG_ERROR");

    expect(err.retryable).toBe(false);
    expect(err.message).toContain(String(status));
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it.each([
    ["no approved field", { success: true, activity_log_id: 41 }],
    ["approved as a string", { success: true, approved: "true", activity_log_id: 41 }],
    ["a null body", null],
  ])("refuses a 200 with %s, as a wrong-endpoint setup error", async (_label, body) => {
    routeFetch(() => json(body));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_CONFIG_ERROR");

    expect(err.retryable).toBe(false);

    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses a 200 that isn't JSON", async () => {
    routeFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_CONFIG_ERROR");

    expect(err.message).toMatch(/apiUrl/);

    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses an approval without an activity_log_id", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: null }));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_CONFIG_ERROR");

    expect(err.retryable).toBe(false);

    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses when encrypting the screening payload fails", async () => {
    routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    // The fingerprint log encrypts first and is fail-open; the screening's
    // encryption is the one that must stop the buy.
    encryptPayload.mockImplementation(async (_p: string, aad: string) => {
      if (aad.startsWith("b2b_buy_order|")) throw new Error("crypto.subtle unavailable");
      return "ciphertext";
    });
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(run(placeOrder), "SCREENING_CONFIG_ERROR");

    expect(err.retryable).toBe(false);

    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("refuses, without any request, when the signer has no signMessage", async () => {
    const fetchSpy = routeFetch(() => json({ success: true, approved: true, activity_log_id: 41 }));
    const placeOrder = placeOrderSpy();

    const err = await expectRefused(
      run(placeOrder, { signer: { address: WALLET, sendTransaction: vi.fn() } }),
      "SCREENING_SIGNER_MISSING",
    );

    expect(err.retryable).toBe(false);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("gives the fingerprint log a timeout, and places when it fires", async () => {
    let fpSignal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/fingerprint-log")) {
        fpSignal = init?.signal;
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (url.endsWith("/activity-logs/b2b-buy-order")) {
        return json({ success: true, approved: true, activity_log_id: 41 });
      }
      return json({ success: true });
    });
    const placeOrder = placeOrderSpy();

    await run(placeOrder);

    expect(fpSignal).toBeInstanceOf(AbortSignal);
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });

  it("times requests out without AbortSignal.timeout (Safari < 16)", async () => {
    const original = AbortSignal.timeout;
    (AbortSignal as { timeout?: unknown }).timeout = undefined;
    try {
      const signals: Array<AbortSignal | null | undefined> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        signals.push(init?.signal);
        return json({ success: true, approved: true, activity_log_id: 41 });
      });

      await run(placeOrderSpy());

      expect(signals.length).toBeGreaterThanOrEqual(2);
      for (const s of signals.slice(0, 2)) expect(s).toBeInstanceOf(AbortSignal);
    } finally {
      AbortSignal.timeout = original;
    }
  });

  it("still places when only the fingerprint log fails (that step stays fail-open)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/fingerprint-log")) return json({ detail: "down" }, 503);
      if (url.endsWith("/activity-logs/b2b-buy-order")) {
        return json({ success: true, approved: true, activity_log_id: 41 });
      }
      return json({ success: true });
    });
    const placeOrder = placeOrderSpy();

    await run(placeOrder);

    expect(placeOrder).toHaveBeenCalledTimes(1);
  });

  it("asks for liveness instead of placing when flagged, and places once verified", async () => {
    routeFetch(() =>
      json({ success: true, approved: true, activity_log_id: 41, liveliness_required: true }),
    );
    const unverified = placeOrderSpy();
    await expectRefused(run(unverified), "SCREENING_LIVENESS_REQUIRED");
    expect(unverified).not.toHaveBeenCalled();

    const verified = placeOrderSpy();
    await run(verified, { isLivenessVerified: true });
    expect(verified).toHaveBeenCalledTimes(1);
  });
});
