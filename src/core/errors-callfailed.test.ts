// UserProxy wraps every Diamond revert in `CallFailed(bytes reason)`. These
// tests live in their own file because the last ones register the wrapper's
// selector, and the revert registry is global for the whole process
// (node:test runs each file in its own process).
import { test } from "node:test";
import assert from "node:assert";
import {
  classifyError,
  logP2PError,
  noEligibleMerchantsError,
  registerRevertSelectors,
} from "./errors.ts";

const CALL_FAILED = "0xa5fa8d2b";
const UNREGISTERED = "0x12345678";

// abi.encodeWithSelector(CallFailed.selector, inner): what UserProxy reverts with.
const callFailed = (inner: string) => {
  const hex = inner.slice(2);
  const word = (n: number) => n.toString(16).padStart(64, "0");
  return CALL_FAILED + word(32) + word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");
};

// ─── NotEnoughEligibleMerchants: one outcome on every path ──────────

test("CallFailed(NotEnoughEligibleMerchants) classifies like the SDK's no-merchant error", () => {
  const data = callFailed("0x5d04ff4c");
  const err = {
    name: "EstimateGasExecutionError",
    shortMessage: "Execution reverted for an unknown reason.",
    cause: { cause: { data } },
  };
  const p = classifyError(err);
  const sdk = noEligibleMerchantsError({});
  assert.strictEqual(p.code, "ROUTING_NO_MERCHANTS");
  assert.strictEqual(p.category, sdk.category);
  assert.strictEqual(p.retryable, false);
  assert.strictEqual(p.userMessage, sdk.userMessage);
  assert.strictEqual(p.revertSelector, "0x5d04ff4c");
  assert.strictEqual(p.revertName, "NotEnoughEligibleMerchants");
  assert.strictEqual(p.revertData, data);
  assert.strictEqual(p.innerRevertData, "0x5d04ff4c");
  assert.ok(p.message.includes("CallFailed"));
});

test("a direct NotEnoughEligibleMerchants revert classifies the same way", () => {
  const p = classifyError({ data: "0x5d04ff4c" });
  assert.strictEqual(p.code, "ROUTING_NO_MERCHANTS");
  assert.strictEqual(p.retryable, false);
  assert.strictEqual(p.userMessage, noEligibleMerchantsError({}).userMessage);
  assert.strictEqual(p.revertData, "0x5d04ff4c");
  assert.strictEqual(p.innerRevertData, undefined);
});

// ─── Registry lookup order (wrapper not registered) ─────────────────

test("inner selector registered: classified by the inner revert, revertData keeps the wrapper", () => {
  const data = callFailed("0xee5603c8");
  const p = classifyError({ data });
  assert.strictEqual(p.code, "REVERT_KNOWN");
  assert.strictEqual(p.revertName, "B2BIntegratorInactive");
  assert.strictEqual(p.revertSelector, "0xee5603c8");
  assert.strictEqual(p.revertData, data);
  assert.strictEqual(p.innerRevertData, "0xee5603c8");
  assert.ok(p.message.includes("CallFailed"));
});

test("neither inner nor wrapper registered: REVERT_UNKNOWN on the inner selector", () => {
  const data = callFailed(UNREGISTERED);
  const p = classifyError({ data });
  assert.strictEqual(p.code, "REVERT_UNKNOWN");
  assert.strictEqual(p.revertSelector, UNREGISTERED);
  assert.strictEqual(p.revertData, data);
  assert.strictEqual(p.innerRevertData, UNREGISTERED);
  assert.ok(p.message.includes("CallFailed"));
  assert.ok(p.hint && p.hint.includes(`cast 4byte ${UNREGISTERED}`));
});

test("CallFailed with no readable inner revert stays REVERT_UNKNOWN on the wrapper", () => {
  for (const data of [callFailed("0x"), CALL_FAILED, `${CALL_FAILED}zz`]) {
    const p = classifyError({ data });
    assert.strictEqual(p.code, "REVERT_UNKNOWN");
    assert.strictEqual(p.revertSelector, CALL_FAILED);
    assert.strictEqual(p.revertData, data);
    assert.strictEqual(p.innerRevertData, undefined);
  }
});

test("logP2PError: the structured log carries the full blob and the inner revert", () => {
  const data = callFailed("0xee5603c8");
  const p = classifyError({ data }, { flow: "place-buy" });
  const realConsoleError = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    logP2PError(p);
  } finally {
    console.error = realConsoleError;
  }
  assert.strictEqual(calls.length, 1);
  const payload = calls[0][1] as Record<string, unknown>;
  assert.strictEqual(payload.revertData, data);
  assert.strictEqual(payload.innerRevertData, "0xee5603c8");
  assert.ok(String(payload.devMessage).includes("CallFailed"));
});

// ─── Host registered the wrapper itself (keep these last) ───────────

test("inner unknown, wrapper registered by the host: the host's entry wins", () => {
  registerRevertSelectors({
    [CALL_FAILED]: {
      name: "CallFailed",
      userMessage: "Your payment didn't go through. Please contact support.",
      retryable: false,
    },
  });
  const data = callFailed(UNREGISTERED);
  const p = classifyError({ data });
  assert.strictEqual(p.code, "REVERT_KNOWN");
  assert.strictEqual(p.revertName, "CallFailed");
  assert.strictEqual(p.userMessage, "Your payment didn't go through. Please contact support.");
  assert.strictEqual(p.retryable, false);
  assert.strictEqual(p.revertSelector, CALL_FAILED);
  assert.strictEqual(p.revertData, data);
  assert.strictEqual(p.innerRevertData, UNREGISTERED);
  assert.ok(p.message.includes(UNREGISTERED));
});

test("inner registered still beats a host-registered wrapper", () => {
  const p = classifyError({ data: callFailed("0xee5603c8") });
  assert.strictEqual(p.code, "REVERT_KNOWN");
  assert.strictEqual(p.revertName, "B2BIntegratorInactive");
  assert.strictEqual(p.revertSelector, "0xee5603c8");

  const noMerchants = classifyError({ data: callFailed("0x5d04ff4c") });
  assert.strictEqual(noMerchants.code, "ROUTING_NO_MERCHANTS");
  assert.strictEqual(noMerchants.retryable, false);
});
