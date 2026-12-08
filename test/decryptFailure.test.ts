import { describe, it, expect, vi, beforeEach } from "vitest";

// The SDK's relay store and decrypt are mocked so each test can pick the
// outcome: a decrypted address, a Result-Err (the order was encrypted to a
// relay identity this browser no longer holds), or a throw from the
// localStorage read inside resolveIdentity (corrupt identity JSON, or storage
// blocked in a sandboxed iframe).
const sdk = vi.hoisted(() => ({
  storeGet: vi.fn(async (): Promise<unknown> => ({ id: "relay" })),
  decrypt: vi.fn(),
}));

vi.mock("@p2pdotme/sdk/orders", () => ({
  createLocalStorageRelayStore: () => ({ get: sdk.storeGet, set: async () => {} }),
  createRelayIdentity: () => ({ id: "fresh" }),
  createOrders: () => ({}),
  decryptPaymentAddress: sdk.decrypt,
}));

import { decryptAndDispatch, reducer, INITIAL } from "../src/core/order-machine";

const ok = (value: string) => ({ isOk: () => true, value });
const err = () => ({ isOk: () => false, error: new Error("wrong identity") });

describe("decryptAndDispatch", () => {
  beforeEach(() => {
    sdk.storeGet.mockReset().mockResolvedValue({ id: "relay" });
    sdk.decrypt.mockReset();
  });

  it("dispatches the decrypted address", async () => {
    sdk.decrypt.mockResolvedValue(ok("merchant@okhdfc"));
    const dispatch = vi.fn();
    await decryptAndDispatch("enc", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "DECRYPTED_UPI", upi: "merchant@okhdfc" });
  });

  it("dispatches DECRYPT_FAILED on a Result-Err, never a placeholder address", async () => {
    sdk.decrypt.mockResolvedValue(err());
    const dispatch = vi.fn();
    await decryptAndDispatch("enc", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "DECRYPT_FAILED" });
  });

  it("dispatches DECRYPT_FAILED when decrypt throws", async () => {
    sdk.decrypt.mockRejectedValue(new Error("bad ciphertext"));
    const dispatch = vi.fn();
    await decryptAndDispatch("enc", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "DECRYPT_FAILED" });
  });

  // Runs last in this block: resolveIdentity caches the first identity it
  // reads, so a throw is only reachable before any successful read. Reset
  // modules to get a fresh, uncached copy of order-machine.
  it("dispatches DECRYPT_FAILED when reading the relay identity throws", async () => {
    vi.resetModules();
    const fresh = await import("../src/core/order-machine");
    sdk.storeGet.mockRejectedValue(new Error("SecurityError: localStorage is blocked"));
    const dispatch = vi.fn();
    await fresh.decryptAndDispatch("enc", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "DECRYPT_FAILED" });
    expect(sdk.decrypt).not.toHaveBeenCalled();
  });
});

describe("decrypt reducer transitions", () => {
  it("starts with no address and no failure", () => {
    expect(INITIAL.decryptedUpi).toBeNull();
    expect(INITIAL.decryptFailed).toBe(false);
  });

  it("DECRYPT_FAILED keeps the address null", () => {
    const s = reducer(INITIAL, { type: "DECRYPT_FAILED" });
    expect(s.decryptFailed).toBe(true);
    expect(s.decryptedUpi).toBeNull();
  });

  it("a later successful decrypt clears the failure", () => {
    const failed = reducer(INITIAL, { type: "DECRYPT_FAILED" });
    const s = reducer(failed, { type: "DECRYPTED_UPI", upi: "merchant@okhdfc" });
    expect(s.decryptFailed).toBe(false);
    expect(s.decryptedUpi).toBe("merchant@okhdfc");
  });
});
