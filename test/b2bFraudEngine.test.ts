import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captureDevice = vi.fn();
vi.mock("@p2pdotme/sdk/fraud-engine", () => ({
  captureDevice: (...args: unknown[]) => captureDevice(...args),
  encryptPayload: vi.fn(async () => "ciphertext"),
  getFingerprint: vi.fn(async () => ({ visitorId: "oss-visitor", confidence: 0.5 })),
  getSignedHeaders: vi.fn(async () => ({
    "X-Signer-Address": "0xsigner",
    "X-Signature": "0xsig",
    "X-Timestamp": "1",
  })),
}));

import * as sdk from "@p2pdotme/sdk/fraud-engine";
import { processB2BBuyOrder } from "../src/core/b2b-fraud-engine";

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

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function routeFetch(screeningResponse: unknown) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/fingerprint-log")) return json({ success: true });
    if (url.endsWith("/activity-logs/b2b-buy-order")) return json(screeningResponse);
    if (url.endsWith("/activity-logs/link-order")) return json({ success: true });
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe("processB2BBuyOrder + Fingerprint Pro", () => {
  beforeEach(() => {
    captureDevice.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("places the order without waiting for the device check", async () => {
    routeFetch({ approved: true, activity_log_id: 41 });
    captureDevice.mockReturnValue(new Promise(() => {})); // never settles
    const placeOrder = vi.fn(async () => ({ orderId: "900001", txHash: "0xabc" }));

    const result = await processB2BBuyOrder({
      signer: signer as never,
      screening: screening as never,
      placeOrder: placeOrder as never,
    });

    expect(result).toEqual({ orderId: "900001", txHash: "0xabc" });
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });

  it("captures as b2b_buy_order, reusing the screening's signature", async () => {
    routeFetch({ approved: true, activity_log_id: 41 });
    captureDevice.mockResolvedValue({ status: "sent" });

    await processB2BBuyOrder({
      signer: signer as never,
      screening: screening as never,
      placeOrder: (async () => ({ orderId: "900002", txHash: "0x1" })) as never,
    });

    expect(captureDevice).toHaveBeenCalledTimes(1);
    const params = captureDevice.mock.calls[0]?.[0];
    expect(params).toMatchObject({
      apiUrl: screening.apiUrl,
      trigger: "b2b_buy_order",
      source: "partner-checkout",
    });
    expect(params.signer.address).toBe(WALLET);
    await expect(params.activityLogId).resolves.toBe(41);
    // The headers the b2b-buy-order screening was signed with.
    await expect(params.signedHeaders).resolves.toEqual({
      "X-Signer-Address": "0xsigner",
      "X-Signature": "0xsig",
      "X-Timestamp": "1",
    });
  });

  it("checkout survives a device check that throws or rejects", async () => {
    for (const broken of [
      () => {
        throw new TypeError("captureDevice is not a function");
      },
      () => Promise.reject(new Error("boom")),
    ]) {
      routeFetch({ approved: true, activity_log_id: 43 });
      captureDevice.mockImplementation(broken);
      const placeOrder = vi.fn(async () => ({ orderId: "900005", txHash: "0x5" }));

      const result = await processB2BBuyOrder({
        signer: signer as never,
        screening: screening as never,
        placeOrder: placeOrder as never,
      });

      expect(result).toEqual({ orderId: "900005", txHash: "0x5" });
      vi.restoreAllMocks();
    }
  });

  it("still captures, with the log id, when the screening rejects", async () => {
    routeFetch({ approved: false, activity_log_id: 42, reason: "user_blacklisted" });
    captureDevice.mockResolvedValue({ status: "sent" });
    const placeOrder = vi.fn();

    await expect(
      processB2BBuyOrder({
        signer: signer as never,
        screening: screening as never,
        placeOrder: placeOrder as never,
      }),
    ).rejects.toBeTruthy();

    expect(placeOrder).not.toHaveBeenCalled();
    await expect(captureDevice.mock.calls[0]?.[0].activityLogId).resolves.toBe(42);
  });

  it("settles the log id as null when the engine is unreachable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    captureDevice.mockResolvedValue({ status: "failed" });
    const placeOrder = vi.fn(async () => ({ orderId: "900003", txHash: "0x2" }));

    // Screening fails closed: no answer, no order.
    await expect(
      processB2BBuyOrder({
        signer: signer as never,
        screening: screening as never,
        placeOrder: placeOrder as never,
      }),
    ).rejects.toMatchObject({ code: "SCREENING_API_ERROR" });
    expect(placeOrder).not.toHaveBeenCalled();

    await expect(captureDevice.mock.calls[0]?.[0].activityLogId).resolves.toBeNull();
    // It still signed (then the POST failed), so the headers are there.
    await expect(captureDevice.mock.calls[0]?.[0].signedHeaders).resolves.toMatchObject({
      "X-Signature": "0xsig",
    });
  });

  it("hands the signature over when the screening is signed, not when it answers", async () => {
    let answer: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/fingerprint-log")) return json({ success: true });
      if (url.endsWith("/activity-logs/b2b-buy-order")) {
        await answered;
        return json({ approved: true, activity_log_id: 44 });
      }
      if (url.endsWith("/activity-logs/link-order")) return json({ success: true });
      throw new Error(`unexpected fetch ${url}`);
    });
    captureDevice.mockResolvedValue({ status: "sent" });
    const placeOrder = vi.fn(async () => ({ orderId: "900006", txHash: "0x6" }));

    const buy = processB2BBuyOrder({
      signer: signer as never,
      screening: screening as never,
      placeOrder: placeOrder as never,
    });
    await vi.waitFor(() => expect(captureDevice).toHaveBeenCalledTimes(1));
    const params = captureDevice.mock.calls[0]?.[0];
    // The screening is still waiting on the engine, yet its headers are out.
    await expect(params.signedHeaders).resolves.toMatchObject({ "X-Signature": "0xsig" });
    let logId: number | null | undefined;
    void params.activityLogId.then((id: number | null) => {
      logId = id;
    });
    await Promise.resolve();
    expect(logId).toBeUndefined();
    expect(placeOrder).not.toHaveBeenCalled();

    answer();
    await expect(buy).resolves.toEqual({ orderId: "900006", txHash: "0x6" });
    await expect(params.activityLogId).resolves.toBe(44);
  });

  it("warns when the device check comes to nothing, and only then", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cases: Array<[unknown, boolean]> = [
      [{ status: "sent", eventId: "e1" }, false],
      [{ status: "disabled" }, false],
      [{ status: "skipped", reason: "trigger_off" }, false],
      [{ status: "skipped", reason: "no_screening_signature" }, true],
      [{ status: "unavailable", reason: "script_load_fail" }, true],
      [{ status: "failed", reason: "http_401" }, true],
    ];
    for (const [result, warns] of cases) {
      routeFetch({ approved: true, activity_log_id: 45 });
      captureDevice.mockReset();
      captureDevice.mockResolvedValue(result);
      warn.mockClear();

      await processB2BBuyOrder({
        signer: signer as never,
        screening: screening as never,
        placeOrder: (async () => ({ orderId: "900007", txHash: "0x7" })) as never,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const deviceWarnings = warn.mock.calls.filter(([m]) => String(m).includes("device check"));
      expect(deviceWarnings.length, JSON.stringify(result)).toBe(warns ? 1 : 0);
    }
  });

  it("warns when the device check rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    routeFetch({ approved: true, activity_log_id: 46 });
    captureDevice.mockRejectedValue(new Error("boom"));

    await processB2BBuyOrder({
      signer: signer as never,
      screening: screening as never,
      placeOrder: (async () => ({ orderId: "900008", txHash: "0x8" })) as never,
    });

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("[p2p-widget:screening] device check failed", expect.any(Error)),
    );
  });

  it("skips the device check, and refuses the buy, when the signer can't sign", async () => {
    const placeOrder = vi.fn(async () => ({ orderId: "900004", txHash: "0x3" }));

    await expect(
      processB2BBuyOrder({
        signer: { address: WALLET, sendTransaction: vi.fn() } as never,
        screening: screening as never,
        placeOrder: placeOrder as never,
      }),
    ).rejects.toMatchObject({ code: "SCREENING_SIGNER_MISSING" });

    expect(captureDevice).not.toHaveBeenCalled();
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("lets the device check skip when the fingerprint-log signature is declined", async () => {
    routeFetch({ approved: true, activity_log_id: 41 });
    captureDevice.mockResolvedValue({ status: "skipped", reason: "no_screening_signature" });
    vi.mocked(sdk.getSignedHeaders).mockRejectedValueOnce(
      Object.assign(new Error("User rejected the request."), { code: 4001 }),
    );
    const placeOrder = vi.fn(async () => ({ orderId: "900005", txHash: "0x4" }));

    await expect(
      processB2BBuyOrder({
        signer: signer as never,
        screening: screening as never,
        placeOrder: placeOrder as never,
      }),
    ).rejects.toMatchObject({ code: "SCREENING_SIGN_REJECTED" });

    expect(placeOrder).not.toHaveBeenCalled();
    // Both promises settle as null, so the check skips instead of waiting forever.
    const params = captureDevice.mock.calls[0]?.[0];
    await expect(params.signedHeaders).resolves.toBeNull();
    await expect(params.activityLogId).resolves.toBeNull();
  });
});
