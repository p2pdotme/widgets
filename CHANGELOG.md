# Changelog

All notable changes to `@p2p-foundation/widgets` (published as `@p2pdotme/widgets` up to 1.11.0) are documented here.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
and the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. While
the package is `0.x`, minor releases may introduce additive prop changes;
patch releases stay backward-compatible.

## [1.13.1](https://github.com/p2pdotme/widgets/compare/v1.13.0...v1.13.1) (2026-12-16)


### Bug Fixes

* **screening:** fail closed when screening is configured ([#97](https://github.com/p2pdotme/widgets/issues/97)) ([2848884](https://github.com/p2pdotme/widgets/commit/2848884650abcc652062d0f81c6af35b00433424))
* **checkout:** give every order wait an end, and fail clearly when it can't ([#98](https://github.com/p2pdotme/widgets/issues/98)) ([cc29692](https://github.com/p2pdotme/widgets/commit/cc296924678e23fdfd50be826dd3ee65719a6a8e))

## [1.13.0](https://github.com/p2pdotme/widgets/compare/v1.12.0...v1.13.0) (2026-12-11)


### Features

* **b2b:** Fingerprint Pro device check on partner buy orders ([#93](https://github.com/p2pdotme/widgets/issues/93)) ([fb2d922](https://github.com/p2pdotme/widgets/commit/fb2d922e4272d0cf899a1d24d30ae04c77b296c5))

### Bug Fixes

* **checkout:** show a decrypt failure as an error, never as the address ([#92](https://github.com/p2pdotme/widgets/issues/92)) ([5fcf40e](https://github.com/p2pdotme/widgets/commit/5fcf40e86e7ee5953335a55ba021c4cceb641b76))
* **b2b:** look up captureDevice so a host on the old SDK still builds ([#95](https://github.com/p2pdotme/widgets/issues/95)) ([b73b9ad](https://github.com/p2pdotme/widgets/commit/b73b9adc68a549fa13c5605754212ce404b204ce))

### Dependencies

* The SDK is now `@p2p-foundation/sdk` ^1.0.2, still imported as `@p2pdotme/sdk` through an npm alias (was `@p2pdotme/sdk` ^1.2.23). Apps that alias the SDK the same way share one copy with the widgets. A host that still installs the real `@p2pdotme/sdk` 1.3.x builds and checks out as before, without the device check.

## [1.12.0](https://github.com/p2pdotme/widgets/compare/v1.11.0...v1.12.0) (2026-12-07)


### ⚠ Package renamed

* Published as **`@p2p-foundation/widgets`** from this release on. `@p2pdotme/widgets` stays at 1.11.0 and gets no further releases. To upgrade, replace `@p2pdotme/widgets` with `@p2p-foundation/widgets` in `package.json` and in every import (including the `/checkout`, `/cashout`, `/payment-history` and `/support` subpaths). The API is unchanged.

### Bug Fixes

* **errors:** classify the revert inside UserProxy's CallFailed ([#90](https://github.com/p2pdotme/widgets/issues/90)) ([254f2aa](https://github.com/p2pdotme/widgets/commit/254f2aa))

## [1.11.0](https://github.com/p2pdotme/widgets/compare/v1.10.0...v1.11.0) (2026-11-18)


### Features

* **support:** show the 3-tier dispute ladder and let the order's user appeal ([#88](https://github.com/p2pdotme/widgets/issues/88)) ([9a8599d](https://github.com/p2pdotme/widgets/commit/9a8599dfbf74fc57e92804b369a7f2573545a8e3))

## [1.10.0](https://github.com/p2pdotme/widgets/compare/v1.9.0...v1.10.0) (2026-11-17)


### Features

* **support:** send and show files in the per-order support chat ([#86](https://github.com/p2pdotme/widgets/issues/86)) ([75cb337](https://github.com/p2pdotme/widgets/commit/75cb33795f8053d93beee2103f14eb60bcd88811))

## [1.9.0](https://github.com/p2pdotme/widgets/compare/v1.8.1...v1.9.0) (2026-09-01)


### Features

* **checkout:** catalog-driven payment display — packed IDs, rail QRs, canonical labels ([#80](https://github.com/p2pdotme/widgets/issues/80)) ([5718cd3](https://github.com/p2pdotme/widgets/commit/5718cd38cc6fae1d397cd5002e56a149c24c7abe))

## [1.8.1](https://github.com/p2pdotme/widgets/compare/v1.8.0...v1.8.1) (2026-08-19)


### Bug Fixes

* **checkout:** render QR codes locally instead of via a third-party image API ([#78](https://github.com/p2pdotme/widgets/issues/78)) ([43195c8](https://github.com/p2pdotme/widgets/commit/43195c80c6c73484d4683c4b921afb6fe08f2bba))

## [1.8.0](https://github.com/p2pdotme/widgets/compare/v1.7.2...v1.8.0) (2026-08-10)


### Features

* **checkout:** make confirming a paid order a visible second step ([#70](https://github.com/p2pdotme/widgets/issues/70)) ([178ac06](https://github.com/p2pdotme/widgets/commit/178ac065c1b8d295b1e18c2f5c16bc24131e0b78))

## [1.7.2](https://github.com/p2pdotme/widgets/compare/v1.7.1...v1.7.2) (2026-07-22)


### Bug Fixes

* **liveness:** receive the wizard postMessage in openVerifyPopup so the popup returns ([#67](https://github.com/p2pdotme/widgets/issues/67)) ([e3b5edb](https://github.com/p2pdotme/widgets/commit/e3b5edb221d5fa628327b51a02cf75490e81791c))

## [1.7.1](https://github.com/p2pdotme/widgets/compare/v1.7.0...v1.7.1) (2026-07-20)


### Bug Fixes

* **checkout:** render a real scan-to-pay Pix QR for BRL ([d9ad83f](https://github.com/p2pdotme/widgets/commit/d9ad83f93f27e989422f22049552b82975f7bb70))

## [1.7.0](https://github.com/p2pdotme/widgets/compare/v1.6.0...v1.7.0) (2026-07-19)


### Features

* **checkout:** non-INR QR opens a copy page for cross-device paste ([#63](https://github.com/p2pdotme/widgets/issues/63)) ([81b30b2](https://github.com/p2pdotme/widgets/commit/81b30b2751d456a6bb420927ac0005091073fd6f))

## [1.6.0](https://github.com/p2pdotme/widgets/compare/v1.5.0...v1.6.0) (2026-07-07)


### Features

* **cashout:** fiat-denominated withdrawal via fiatPayoutAmount ([#56](https://github.com/p2pdotme/widgets/issues/56)) ([b002736](https://github.com/p2pdotme/widgets/commit/b0027369c12945badbbafe9b4ad4a7ccfe2a9e7c))

## [1.5.0](https://github.com/p2pdotme/widgets/compare/v1.4.0...v1.5.0) (2026-07-06)


### Features

* **checkout:** opt-in liveness gate (anti-sybil) handled by the widget ([#49](https://github.com/p2pdotme/widgets/issues/49)) ([bb8f1c3](https://github.com/p2pdotme/widgets/commit/bb8f1c39c49a8b29c2de8358f1f843539d80436b))
* **checkout:** price the order in fiat via fiatChargeAmount ([#50](https://github.com/p2pdotme/widgets/issues/50)) ([7799e43](https://github.com/p2pdotme/widgets/commit/7799e43a2dbd64b040b033d4ea71c5c2fa94b19b))

## [1.4.0](https://github.com/p2pdotme/widgets/compare/v1.3.1...v1.4.0) (2026-06-14)


### Features

* **support:** bridge-proxied user chat via UserSupportPanel ([#26](https://github.com/p2pdotme/widgets/issues/26)) ([7174fbb](https://github.com/p2pdotme/widgets/commit/7174fbb64e60038a18c9650311f2da4ca27370ae))

## [Unreleased]

### Changed — Support user chat moves off the Chatwoot website SDK onto the bridge proxy

- `<ContactSupport>`: the chat path no longer boots the Chatwoot website
  SDK (`bootChatwoot` / `openChatwoot` + the HMAC `setUser` handshake). It
  now renders the embedded `UserSupportPanel`, which reads and writes the
  user's own per-order conversation through the bridge `/me/*` routes
  (`api/userBridge.ts`), authenticated by wallet sign-in and gated on
  on-chain ownership. This removes the silent-anonymous-visitor failure
  that occurred when the bridge `hmacSecret` drifted from the Chatwoot
  inbox `hmac_token` (user couldn't see ops replies; own messages spawned
  a new anonymous conversation).

### Added

- `UserSupportPanel` (+ `UserSupportPanelProps`) exported from
  `@p2pdotme/widgets/support`: a standalone customer-side per-order chat
  panel (the user-side mirror of `OpsSupportPanel`) that any p2p product
  can drop in without re-implementing the website-SDK/HMAC path.
  Sign-in is routed through `ensureUserSession`, whose in-flight guard
  collapses the mount + first-poll race into a single wallet prompt; send
  failures surface a reason (instead of the bubble silently vanishing), a
  declined signature offers an explicit retry rather than re-prompting on a
  loop, post-load poll blips show a quiet reconnecting hint, and the other
  side always renders as a neutral "Support" so a per-operator identity
  cannot leak to the customer.

## [1.3.1](https://github.com/p2pdotme/widgets/compare/v1.3.0...v1.3.1) (2026-06-10)


### Bug Fixes

* build before typecheck:examples in verify ([#23](https://github.com/p2pdotme/widgets/issues/23)) ([5ae57bf](https://github.com/p2pdotme/widgets/commit/5ae57bf89b6da88fb503a7038a94840c2a396b77))

## [1.3.0](https://github.com/p2pdotme/widgets/compare/v1.2.1...v1.3.0) (2026-06-10)


### Features

* **support:** &lt;Support mode="ops"&gt; inline ops dispute panel + customer p2p_tag banner ([#17](https://github.com/p2pdotme/widgets/issues/17)) ([d03b238](https://github.com/p2pdotme/widgets/commit/d03b238350840075ed81aecf7886bb45bc62ccfd))

## [1.2.1] — 2026-06-07

### Fixed — Support widget (`<ContactSupport>` / `<OrderAction>`)

- `ContactSupport`: the chat-open effect listed `modalState.kind` in its
  own deps and set it mid-flight, cancelling the in-flight async before
  `openChatwoot` — so the "Loading chat" overlay never dismissed (chat
  opened underneath). The effect is now keyed solely on `chatAttempt`, so
  neither a self-set state nor a prop change re-fires it.
- `OrderAction`: `useNowTick` armed an unconditional 1s `setInterval` in
  every row forever (a per-second render storm across order history). The
  ticker now arms only for time-live rows via a new `OrderActionState.live`
  flag; static / terminal rows never tick. `themeToCssVars` is memoized.

### Changed — Checkout concurrency gate: one in-flight order at a time

- The `<Checkout>` (onramp) pending-order gate now blocks a new placement
  whenever **any** order is pending, regardless of amount or credit. The
  user lands on the "Finish your pending order first" screen and must
  complete or cancel the pending order (with a **Resume that order**
  affordance when `onResumeRequest` is wired) before placing another.
- Removed the previous same-amount **auto-resume** and the credit-gated
  different-amount allowance. Credit still drives the pre-order breakdown
  but no longer affects the block / allow decision. Stale legacy retail
  orders are still filtered out (`keepOnlyB2BPending`) so a "pending
  forever" order can't permanently lock the user out. No public API
  change; internal `computeGateDecision` no longer takes a `credit` arg.

### Changed — Screening rejection copy

- The `user_restricted` screening rejection now surfaces a generic
  "We saw unusual activity — please wait for some time as a minor update"
  message instead of disclosing the repeated-cancellation reason and an
  exact retry countdown. `restrictedUntil` is still carried on the error
  context; the internal `formatRestrictionTime` helper was removed.

## [1.2.0] — 2026-06-06

### Added — Offramp v2 (allocation-funded cashout)

- Opt-in, backward-compatible support for the TradeStars offramp v2
  (per-user-proxy allocation). New `CashoutProps.fetchAvailableOfframp`
  sources the Max / insufficient-amount affordance from an integrator
  allocation instead of the wallet's `balanceOf`.
- Retry-from-cancelled: the offramp machine retains `feeUsdc` and exposes
  `retryPlace` / `canRetryPlace`; the cancelled screen gains a Try-again
  button that re-places a fresh SELL for the same amount.
- `<PaymentHistory>` gains optional `resolveExtraAddresses`, which merges
  the user's per-user-proxy offramp orders (`order.user`) with the EOA's,
  de-duped and re-sorted, bypassing the B2B intersection.

### Changed — chainId-bound multi-signer support sign-in

- Support sign-in (`<Support>` / bridge) is now multi-signer aware
  (EOA + ERC-1271 + ERC-6492). The signed message and `POST /auth/sign-in`
  body bind the wallet's `chainId`
  (`${purpose}:${address}:${chainId}:${timestamp}`) so an ERC-1271
  signature can't be replayed across chains.
- `SupportSigner` gains a `getChainId` resolver; the chainId is resolved
  **live** from the connected wallet at sign time (Privy parses its CAIP-2
  id; Thirdweb reads the active chain). It is **mandatory** — sign-in
  throws before signing/POSTing if it can't be resolved (no default).
  Privy + Thirdweb adapters carry it through.
- **Lockstep / breaking:** must ship together with the companion bridge
  multi-signer release, or sign-in 401s on a message-format mismatch.

## [1.1.2] — 2026-05-27

### Added — B2B order filtering (`<PaymentHistory>`)

- New `b2bOnly`, `integrators`, and `integratorNames` props. In B2B mode
  the canonical order list is intersected with the connected user's
  `b2Borders` subgraph set, so only genuine B2B orders (placed through an
  integrator gateway) render. `integrators` further restricts the list to
  an address allow-list (case-insensitive, implies `b2bOnly`), and rows
  are tagged with their integrator label when the visible list spans more
  than one.
- New `core/b2b-orders` module — `fetchB2BMap` (the `b2Borders`
  user→integrator lookup) plus the pure `filterPendingToB2B` /
  `keepOnlyB2BPending` helpers — shared by the widget and the checkout gate.

### Added — Screening hard-reject + device fingerprint

- The opt-in B2B fraud screening flow now honours a backend
  `approved: false` response as a **hard reject**: the order is not placed
  and a `screeningRejectedError` is passed to `onError`.
- A `POST /fingerprint-log` fires before the order is placed — fail-open
  with a short timeout, so a missing fingerprint never blocks a buy — so
  the backend cluster gate sees the freshest wallet→device mapping.
- The activity-log payload now includes the originating `domain`, letting
  the backend scope a rejection to the product domain (ecosystem wallets
  are shared across apps).
- New exported errors: `screeningRejectedError`, `screeningApiError`.

### Changed

- Checkout concurrency gate narrows the host's pending-order list to the
  user's B2B orders (via `keepOnlyB2BPending`) before deciding whether to
  block a new placement. Legacy retail orders — including ones stuck
  "pending" from before auto-cancellation existed — no longer gate. Falls
  back to the prior behaviour if the subgraph lookup can't run.

### Notes
- All additions are non-breaking; existing consumers see no behavioural
  change unless they opt into `b2bOnly` / `integrators` or `screening`.
- typecheck + examples typecheck + tests + ESM/CJS/dts build all clean
  (`npm run verify`).

## [1.1.0] — 2026-05-15

### Added — Smart per-row action layout (`<PaymentHistoryWithSupport>`)

Three-layer per-row layout driven by a pure state machine over the
order's on-chain status, dispute lifecycle, and dispute window:

- **A** — informational status line, always rendered (e.g. `Paid · dispute opens in 8m`).
- **B** — action button: `Resume order` / `Raise dispute · <countdown>` / hidden when not actionable.
- **C** — support launcher: dispute-open / dispute-resolved / chat-active / chat-new.

Opt out by passing `actionMode="chat"` on `<PaymentHistoryWithSupport>` —
the prior single-launcher layout is preserved verbatim under that flag.
Default is `"smart"`.

New exports (`@p2pdotme/widgets/support` unless noted):

- `OrderAction` — composes the three layers per row; 1 Hz tick while any
  countdown is under 60s, optimistic flip when a dispute broadcasts.
- `RaiseDisputeStep` — confirm → form → submitting → done/error state
  machine; encodes `raiseDispute(orderId, redactTransId)`, fires
  `onSubmitted` on tx broadcast (hash known, receipt pending) so the
  parent can optimistically flip the row.
- `useOrderStates` — multicall3-batched on-chain reads with a sub-tick
  cadence under 60s, shipped as a standalone hook for embedders without
  a `PaymentHistory` feed.
- `computeOrderAction` / `formatRemaining` — pure logic (no UI), exposed
  under `@p2pdotme/widgets` for hosts building bespoke layouts.

New props:

- `<PaymentHistoryWithSupport>` — `actionMode: "smart" | "chat"` (default `"smart"`),
  and `support.txSigner` (`CheckoutSigner` shape) required for the
  Raise-dispute action.
- `<Support>` — `chatState: "active" | "new"` drives the launcher label
  ("Continue support" + green pip vs "Get help") when `disputeStatus="none"`.

Dispute windows match the on-chain enforcement in
`OrderProcessorFacet.raiseDispute`: BUY/PAID is disputable
[15 min, 24 h] after `placedAt`; SELL or PAY/COMPLETED is disputable
[30 min, 7 d] after `placedAt`. Dispute lifecycle short-circuits status
flow — a raised or settled dispute is always the most relevant state.

### Changed
- `<Support>` launcher label adapts to `chatState` when no dispute is
  open: `"Get help"` (new thread) → `"Continue support"` (active thread)
  with a green status dot.

### Notes
- 125 tests pass (70 node:test on pure logic, 55 vitest on UI surface);
  typecheck + examples typecheck + ESM/CJS/dts build all clean.
- All additions are non-breaking — existing 1.0.0 consumers see the
  new smart layout automatically; pass `actionMode="chat"` to keep the
  prior behavior verbatim.

## [1.0.0] — 2026-05-14

### Changed — BREAKING

This release renames the package and restructures it into subpath exports.
There has been no prior npm publish under the old name, so existing
consumers are unaffected; for internal staging that hit a pre-release
build, the migration is:

- **Package name** `@p2pdotme/checkout-widget` → **`@p2pdotme/widgets`**.
- **Widget components**
  - `P2PCheckout` → `Checkout`
  - `P2POfframp` → `Cashout`
  - `P2POrderHistory` → `PaymentHistory`
- **Subpath exports** — widgets no longer live on the bare entry:
  - `import { Checkout }       from "@p2pdotme/widgets/checkout"`
  - `import { Cashout }        from "@p2pdotme/widgets/cashout"`
  - `import { PaymentHistory } from "@p2pdotme/widgets/payment-history"`
  - Bare `@p2pdotme/widgets` exposes only shared types + helpers.
- **Types**
  - `P2PCheckoutProps` → `CheckoutProps`
  - `P2POfframpProps` → `CashoutProps`
  - `P2POrderHistoryProps` → `PaymentHistoryProps`
  - `OfframpPhase` → `CashoutPhase`
  - `PlaceOfframpContext` → `PlaceCashoutContext`
  - `PlaceOfframpResult` → `PlaceCashoutResult`
- **Callback prop** `placeOfframp` → `placeCashout` on `CashoutProps`.

`P2PError`, `P2PTheme`, `CheckoutSigner`, `CurrencyOption`, `OrderStatus`,
`DeliverUpiContext`, `ReconcileContext` keep their names — the `P2P`
prefix on error/theme distinguishes them from native `Error` / generic
`Theme`, and the UPI/Reconcile types mirror on-chain selector names.

### Added
- **Unified error system** — a single `P2PError` class (subclass of `Error`)
  is now passed to every `onError` callback, with a stable `code`, a
  jargon-free `userMessage`, structured `context`, optional `revertSelector`
  / `revertName` / `hint`, and the original `cause` preserved end-to-end.
- **Revert selector registry** — the eight B2B Gateway custom errors and
  25+ Diamond order-flow selectors are decoded by name out of the box.
  `registerRevertSelectors({...})` lets hosts extend the registry at runtime
  so integrator-specific custom errors get friendly messages and structured
  log lines instead of "Execution reverted for an unknown reason".
- **Public exports**: `P2PError`, `classifyError`, `logP2PError`,
  `registerRevertSelectors`, `lookupRevertSelector`, and the
  `P2PErrorCode` / `P2PErrorCategory` / `P2PErrorFlow` / `P2PErrorContext`
  type unions.
- README §"Error handling" + §"Subpath exports" sections document the
  codes, branching pattern, registry extension recipe, and the layout.
- CI workflow (`.github/workflows/ci.yml`) runs typecheck + examples
  typecheck + tests + build on Node 18 and Node 20.
- `npm run verify` script chains all of the above locally.

### Changed
- **Support widget — production-ready UX pass.**
  - **Theming unified with `P2PTheme`.** `SupportTheme` is now a type
    alias of `P2PTheme`; the modal honors the same `--p2p-*` tokens as
    `<Checkout>` / `<Cashout>` / `<PaymentHistory>`. The old
    `SupportTheme` shape (`colorPrimary` / `colorBg` / `colorText` /
    `colorMuted` / `radius` / `font`) and `--support-*` CSS variables
    are removed. Hosts that already pass a `P2PTheme` (e.g.
    `theme={CHECKOUT_THEME}`) now actually see the support modal pick
    up dark mode / accent / radii without any change on their end.
  - **No more silent close on `chatwoot: null`.** When the bridge returns
    a session without an inbox binding (order pre-acceptance, or a
    circle whose inbox hasn't been provisioned in
    `CHATWOOT_INBOX_BY_CIRCLE`), the modal now renders an actionable
    "Support not available yet" state with a Retry button instead of
    silently closing. Same wallet-lane silent refresh is preserved on
    `<PaymentHistoryWithSupport>` (used for the "Active support" pip).
  - **Error classification + Retry on every failure.** Errors are
    bucketed into `userRejected` (EIP-1193 4001 + "user rejected" /
    "user denied" / "user cancelled" / wagmi-style names),
    `auth` (4xx from `/auth/sign-in`), `network` (5xx + `Failed to
    fetch` / fetch failures), `chatwoot` (SDK boot failure), and
    `unknown`. Each renders a friendly title + body, the raw cause as
    monospace muted detail for debugging, and Retry + Close buttons.
  - **Accessibility.** `role="dialog"` + `aria-modal` now live on the
    content card (not the backdrop), `aria-busy` is set during the
    signing / loading-chat phases, focus returns to the launcher on
    close, and Escape closes (via the shared `<Modal>` portal).
  - **Launcher polish.** The launcher uses the shared secondary-button
    style so it sits flush next to `PaymentHistory`'s Resume button,
    with a small dispute-status dot (red for open, green for resolved)
    instead of relying on label alone.
- `@p2pdotme/sdk` bumped from `^1.1.3` to `^1.1.6` (patch).
- `examples/basic-checkout.tsx` rewritten against the renamed prop shape
  — uses the three host callbacks (`placeCashout` / `deliverUpi` /
  `reconcile`) and a viem private-key signer (Privy / wagmi recipes
  still live in the README).
- tsup config switched to multi-entry with `splitting: true`. Shared
  internals get a single hashed chunk both ESM entries point at.

### Removed
- `src/core/place-error.ts` — its diagnostic logger is now subsumed by the
  unified `src/core/errors.ts`. (Internal module — not previously exported.)

## [0.1.0] — initial public release

- `<Checkout>` buy widget — currency picker, on-chain quote, fiat
  breakdown, "Pay now", merchant-pubkey-encrypted payment delivery,
  status polling, mark-paid, cancel, auto-cancel countdown.
- `<Cashout>` USDC-to-fiat widget — integrator-agnostic Diamond
  orchestration plus three host callbacks (place / deliver / reconcile).
- `<PaymentHistory>` subgraph-backed list with optimistic terminal
  updates and resume-into-tracking.
- Credit accounting (`fetchCredit` / `fetchPendingOrders` hooks).
- B2B fraud-engine screening (opt-in via `screening` prop).
- CSS-variables theming + `theme` prop.
- SDK-sourced currency metadata.
