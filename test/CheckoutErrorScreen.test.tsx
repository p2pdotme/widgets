// The placement error screen offers Try again only for a retryable failure.
// A failure that can't succeed on a plain retry (screening rejection, limits,
// a host setup bug) offers Back to the form instead, so it isn't re-submitted
// (and re-screened, with a fresh wallet prompt) on a loop.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { reducer, INITIAL } from "../src/core/order-machine";

const override = vi.hoisted(() => ({
  current: null as null | { errorRetryable: boolean },
  dismissError: null as null | (() => void),
  handlePlaceOrder: null as null | (() => void),
}));

vi.mock("../src/core/order-machine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/order-machine")>();
  return {
    ...actual,
    useOrderMachine: (opts: Parameters<typeof actual.useOrderMachine>[0]) => {
      const m = actual.useOrderMachine(opts);
      if (!override.current) return m;
      return {
        ...m,
        state: { ...m.state, phase: "error", error: "Something failed", ...override.current },
        dismissError: override.dismissError ?? m.dismissError,
        handlePlaceOrder: override.handlePlaceOrder ?? m.handlePlaceOrder,
      };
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

function renderCheckout({ withPlaceOrder = true, onClose }: { withPlaceOrder?: boolean; onClose?: () => void } = {}) {
  return render(
    <Checkout
      demo
      currency="INR"
      productName="Test order"
      usdcAmount={10n * 1_000_000n}
      signer={{ address: USER, sendTransaction: vi.fn() } as never}
      placeOrder={withPlaceOrder ? async () => ({ orderId: "demo1", txHash: "0xdemo" }) : undefined}
      onClose={onClose}
    />,
  );
}

describe("order reducer: error retryability", () => {
  it("ERROR defaults to retryable", () => {
    const s = reducer(INITIAL, { type: "ERROR", message: "x" });
    expect(s.phase).toBe("error");
    expect(s.errorRetryable).toBe(true);
  });

  it("ERROR records a non-retryable failure", () => {
    const s = reducer(INITIAL, { type: "ERROR", message: "x", retryable: false });
    expect(s.errorRetryable).toBe(false);
  });

  it("ERROR_DISMISSED returns to the form and clears the error", () => {
    const err = reducer(INITIAL, { type: "ERROR", message: "x", retryable: false });
    const s = reducer(err, { type: "ERROR_DISMISSED" });
    expect(s.phase).toBe("checkout");
    expect(s.error).toBeNull();
    expect(s.errorRetryable).toBe(true);
  });

  it("ERROR_DISMISSED outside the error screen changes nothing", () => {
    const placing = reducer(INITIAL, { type: "PLACING" });
    expect(reducer(placing, { type: "ERROR_DISMISSED" })).toBe(placing);
  });
});

describe("Checkout error screen", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    override.current = null;
    override.dismissError = null;
    override.handlePlaceOrder = null;
    vi.unstubAllGlobals();
  });

  it("offers Try again for a retryable failure", () => {
    const retry = vi.fn();
    override.current = { errorRetryable: true };
    override.handlePlaceOrder = retry;
    renderCheckout();

    expect(screen.queryByRole("button", { name: /^Back$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Try again$/ }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("offers Back, not Try again, for a failure that can't succeed on retry", () => {
    const dismiss = vi.fn();
    const retry = vi.fn();
    override.current = { errorRetryable: false };
    override.dismissError = dismiss;
    override.handlePlaceOrder = retry;
    renderCheckout();

    expect(screen.queryByRole("button", { name: /^Try again$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Back$/ }));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it("offers no Back without placeOrder, since there's no form to go back to", () => {
    override.current = { errorRetryable: false };
    renderCheckout({ withPlaceOrder: false });

    expect(screen.queryByRole("button", { name: /^Back$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Try again$/ })).not.toBeInTheDocument();
  });

  it("offers the host's Close instead, when there's no placeOrder", () => {
    const onClose = vi.fn();
    override.current = { errorRetryable: false };
    renderCheckout({ withPlaceOrder: false, onClose });

    fireEvent.click(screen.getByRole("button", { name: /^Close$/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
