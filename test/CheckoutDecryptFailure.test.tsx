// The accepted screen when the payment address hasn't resolved: still
// decrypting, or failed to decrypt. Demo mode always decrypts to a fixed
// address, so the real hook is wrapped and its decrypt fields overridden once
// the order reaches the accepted phase.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

const override = vi.hoisted(() => ({
  current: null as null | { decryptedUpi: string | null; decryptFailed: boolean },
}));

vi.mock("../src/core/order-machine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/order-machine")>();
  return {
    ...actual,
    useOrderMachine: (opts: Parameters<typeof actual.useOrderMachine>[0]) => {
      const m = actual.useOrderMachine(opts);
      return override.current && m.state.phase === "accepted"
        ? { ...m, state: { ...m.state, ...override.current } }
        : m;
    },
  };
});

import { Checkout } from "../src/widgets/Checkout";

const USER = "0xe35DccC12404638B4e733881Df6D57D07B5d70E2" as `0x${string}`;

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const stubSigner = {
  address: USER,
  sendTransaction: vi.fn(async () => ({ hash: "0xtx" as `0x${string}` })),
};

function renderCheckout(currency = "INR") {
  return render(
    <Checkout
      demo
      mode="modal"
      open
      currency={currency}
      productName="Test order"
      usdcAmount={10n * 1_000_000n}
      signer={stubSigner as never}
      placeOrder={async () => ({ orderId: "demo1", txHash: "0xdemo" })}
    />,
  );
}

/** Places the order and advances demo timers into the accepted phase. */
async function reachAcceptedPhase() {
  fireEvent.click(screen.getByRole("button", { name: /pay/i }));
  await act(async () => {
    vi.advanceTimersByTime(5000);
  });
  await screen.findByText(/Pay exactly/i);
}

/** Both "I've paid" buttons: the in-flow CTA and the pinned bar's copy. */
function confirmButtons(): HTMLElement[] {
  return screen.getAllByRole("button", { name: /I've sent|I've made the payment/i, hidden: true });
}

describe("Checkout — payment address not resolved", () => {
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

  it.each(["INR", "BRL", "ARS"])("%s: a decrypt failure shows an error, with nothing to copy or scan", async (currency) => {
    override.current = { decryptedUpi: null, decryptFailed: true };
    renderCheckout(currency);
    await reachAcceptedPhase();

    expect(screen.getByRole("alert")).toHaveTextContent(/Couldn't load the payment details/i);
    expect(screen.getByRole("alert")).toHaveTextContent(/Order #demo1/);
    expect(screen.queryByText(/Session changed/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Copy$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "QR" })).not.toBeInTheDocument();
  });

  it("keeps \"I've paid\" usable after a decrypt failure: the user may have paid from another browser", async () => {
    override.current = { decryptedUpi: null, decryptFailed: true };
    renderCheckout();
    await reachAcceptedPhase();

    const buttons = confirmButtons();
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toBeEnabled();
  });

  it("drops the \"confirm below\" line once the payment window has closed", async () => {
    override.current = { decryptedUpi: null, decryptFailed: true };
    renderCheckout();
    await reachAcceptedPhase();
    expect(screen.getByRole("alert")).toHaveTextContent(/confirm below/i);

    await act(async () => {
      vi.advanceTimersByTime(6 * 60 * 1000);
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent(/confirm below/i);
    expect(screen.getByRole("alert")).toHaveTextContent(/Contact support with Order #demo1/);
  });

  it("holds \"I've paid\" while the address is still decrypting", async () => {
    override.current = { decryptedUpi: null, decryptFailed: false };
    renderCheckout();
    await reachAcceptedPhase();

    expect(screen.getByText(/Decrypting payment details/i)).toBeInTheDocument();
    const buttons = confirmButtons();
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toBeDisabled();
  });

  it("enables \"I've paid\" once the address is on screen", async () => {
    renderCheckout();
    await reachAcceptedPhase();

    expect(screen.getByRole("img", { name: "QR" })).toBeInTheDocument();
    for (const b of confirmButtons()) expect(b).toBeEnabled();
  });
});
