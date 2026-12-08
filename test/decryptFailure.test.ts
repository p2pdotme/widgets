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

type OrderMachine = typeof import("../src/core/order-machine");

const ok = (value: string) => ({ isOk: () => true, value });
const err = () => ({ isOk: () => false, error: new Error("wrong identity") });

describe("decryptAndDispatch", () => {
  // resolveIdentity caches the identity at module level, so each test gets a
  // fresh copy of order-machine and none depends on another's cache.
  let decryptAndDispatch: OrderMachine["decryptAndDispatch"];

  beforeEach(async () => {
    sdk.storeGet.mockReset().mockResolvedValue({ id: "relay" });
    sdk.decrypt.mockReset();
    vi.resetModules();
    ({ decryptAndDispatch } = await import("../src/core/order-machine"));
  });

  async function run() {
    const dispatch = vi.fn();
    await decryptAndDispatch("enc", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    return dispatch.mock.calls[0][0];
  }

  it("dispatches the decrypted address", async () => {
    sdk.decrypt.mockResolvedValue(ok("merchant@okhdfc"));
    expect(await run()).toEqual({ type: "DECRYPTED_UPI", upi: "merchant@okhdfc" });
  });

  it("dispatches DECRYPT_FAILED on a Result-Err, never a placeholder address", async () => {
    sdk.decrypt.mockResolvedValue(err());
    expect(await run()).toEqual({ type: "DECRYPT_FAILED" });
  });

  it("treats an empty decrypted address as a failure", async () => {
    sdk.decrypt.mockResolvedValue(ok("  "));
    expect(await run()).toEqual({ type: "DECRYPT_FAILED" });
  });

  it("dispatches DECRYPT_FAILED when decrypt throws", async () => {
    sdk.decrypt.mockRejectedValue(new Error("bad ciphertext"));
    expect(await run()).toEqual({ type: "DECRYPT_FAILED" });
  });

  it("dispatches DECRYPT_FAILED when reading the relay identity throws", async () => {
    sdk.storeGet.mockRejectedValue(new Error("SecurityError: localStorage is blocked"));
    expect(await run()).toEqual({ type: "DECRYPT_FAILED" });
    expect(sdk.decrypt).not.toHaveBeenCalled();
  });
});

describe("decrypt reducer transitions", () => {
  let reducer: OrderMachine["reducer"];
  let INITIAL: OrderMachine["INITIAL"];

  beforeEach(async () => {
    ({ reducer, INITIAL } = await import("../src/core/order-machine"));
  });

  it("starts with no address and no failure", () => {
    expect(INITIAL.decryptedUpi).toBeNull();
    expect(INITIAL.decryptFailed).toBe(false);
  });

  it("DECRYPT_FAILED keeps the address null", () => {
    const s = reducer(INITIAL, { type: "DECRYPT_FAILED" });
    expect(s.decryptFailed).toBe(true);
    expect(s.decryptedUpi).toBeNull();
  });

  it("a late failure never replaces an address already on screen", () => {
    const shown = reducer(INITIAL, { type: "DECRYPTED_UPI", upi: "merchant@okhdfc" });
    const s = reducer(shown, { type: "DECRYPT_FAILED" });
    expect(s.decryptedUpi).toBe("merchant@okhdfc");
    expect(s.decryptFailed).toBe(false);
  });

  it("a later successful decrypt clears the failure", () => {
    const failed = reducer(INITIAL, { type: "DECRYPT_FAILED" });
    const s = reducer(failed, { type: "DECRYPTED_UPI", upi: "merchant@okhdfc" });
    expect(s.decryptFailed).toBe(false);
    expect(s.decryptedUpi).toBe("merchant@okhdfc");
  });
});
