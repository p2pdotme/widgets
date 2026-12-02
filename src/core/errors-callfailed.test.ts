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

// ─── NotEnoughEligibleMerchants: same outcome wrapped or direct ─────

const NO_MERCHANT_MESSAGE = "No P2P merchant can take this order right now. Please try again shortly.";

test("CallFailed(NotEnoughEligibleMerchants) classifies exactly like the direct revert", () => {
  const data = callFailed("0x5d04ff4c");
  const err = {
    name: "EstimateGasExecutionError",
    shortMessage: "Execution reverted for an unknown reason.",
    cause: { cause: { data } },
  };
  const wrapped = classifyError(err);
  const direct = classifyError({ data: "0x5d04ff4c" });
  for (const p of [wrapped, direct]) {
    assert.strictEqual(p.code, "REVERT_KNOWN");
    assert.strictEqual(p.category, "revert");
    assert.strictEqual(p.retryable, true);
    assert.strictEqual(p.userMessage, NO_MERCHANT_MESSAGE);
    assert.strictEqual(p.revertSelector, "0x5d04ff4c");
    assert.strictEqual(p.revertName, "NotEnoughEligibleMerchants");
  }
  assert.strictEqual(wrapped.revertData, data);
  assert.strictEqual(wrapped.innerRevertData, "0x5d04ff4c");
  assert.ok(wrapped.message.includes("CallFailed"));
  assert.strictEqual(direct.revertData, "0x5d04ff4c");
  assert.strictEqual(direct.innerRevertData, undefined);
});

test("noEligibleMerchantsError (SDK routing path) is unchanged", () => {
  const p = noEligibleMerchantsError({});
  assert.strictEqual(p.code, "ROUTING_NO_MERCHANTS");
  assert.strictEqual(p.category, "routing");
  assert.strictEqual(p.retryable, false);
  assert.strictEqual(p.userMessage, "No eligible P2P merchants were found to fulfill this transaction.");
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

test("inner unknown, wrapper registered by the host: the host's entry wins, the inner hint stays", () => {
  registerRevertSelectors({
    [CALL_FAILED]: {
      name: "CallFailed",
      userMessage: "Your payment didn't go through. Please contact support.",
      hint: "Proxy call failed.",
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
  assert.ok(p.hint && p.hint.startsWith("Proxy call failed."));
  assert.ok(p.hint && p.hint.includes(`cast 4byte ${UNREGISTERED}`));
  assert.ok(p.hint && p.hint.includes(`registerRevertSelectors({ "${UNREGISTERED}"`));
});

test("inner registered still beats a host-registered wrapper", () => {
  registerRevertSelectors({
    [CALL_FAILED]: { name: "CallFailed", userMessage: "Your payment didn't go through.", retryable: false },
  });
  const p = classifyError({ data: callFailed("0xee5603c8") });
  assert.strictEqual(p.code, "REVERT_KNOWN");
  assert.strictEqual(p.revertName, "B2BIntegratorInactive");
  assert.strictEqual(p.revertSelector, "0xee5603c8");

  // NotEnoughEligibleMerchants stays retryable with its own message even
  // though the host's wrapper entry says retryable:false.
  const noMerchant = classifyError({ data: callFailed("0x5d04ff4c") });
  assert.strictEqual(noMerchant.code, "REVERT_KNOWN");
  assert.strictEqual(noMerchant.revertName, "NotEnoughEligibleMerchants");
  assert.strictEqual(noMerchant.revertSelector, "0x5d04ff4c");
  assert.strictEqual(noMerchant.retryable, true);
  assert.strictEqual(noMerchant.userMessage, NO_MERCHANT_MESSAGE);
});

test("name-only inner entry takes userMessage and retryable from a host-registered wrapper", () => {
  const WRAPPER_MESSAGE = "Your payment didn't go through. Please contact support.";
  registerRevertSelectors({
    [CALL_FAILED]: { name: "CallFailed", userMessage: WRAPPER_MESSAGE, retryable: false },
  });
  // OnlyDiamond is built in with a name and a hint only.
  const data = callFailed("0x06b3b5a7");
  const p = classifyError({ data });
  assert.strictEqual(p.code, "REVERT_KNOWN");
  assert.strictEqual(p.revertName, "OnlyDiamond");
  assert.strictEqual(p.revertSelector, "0x06b3b5a7");
  assert.strictEqual(p.userMessage, WRAPPER_MESSAGE);
  assert.strictEqual(p.retryable, false);
  assert.strictEqual(p.hint, "Only the P2P Diamond can call this integrator entry.");
  assert.strictEqual(p.revertData, data);
  assert.strictEqual(p.innerRevertData, "0x06b3b5a7");

  // The inner entry's own userMessage still wins where it has one.
  const upi = classifyError({ data: callFailed("0xaa60ec26") });
  assert.strictEqual(upi.revertName, "InvalidOrderUpi");
  assert.strictEqual(upi.userMessage, "Your payment address could not be accepted by the protocol.");
  assert.strictEqual(upi.retryable, false);
});

test("a host's own entry for NotEnoughEligibleMerchants is used as registered", () => {
  registerRevertSelectors({
    "0x5d04ff4c": { name: "NoMerchant", userMessage: "Our merchants are offline.", retryable: false },
  });
  for (const data of ["0x5d04ff4c", callFailed("0x5d04ff4c")]) {
    const p = classifyError({ data });
    assert.strictEqual(p.code, "REVERT_KNOWN");
    assert.strictEqual(p.category, "revert");
    assert.strictEqual(p.revertName, "NoMerchant");
    assert.strictEqual(p.userMessage, "Our merchants are offline.");
    assert.strictEqual(p.retryable, false);
  }
});
