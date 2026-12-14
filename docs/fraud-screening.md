# Fraud screening — integrator guide

This page is for partners integrating `<Checkout>` who need their orders to
be **accepted by merchants**. The merchant app rejects any order that has no
screening record, so wiring this up is mandatory for production traffic.

What the widget does once configured: on Pay-now, it sends an encrypted log
to the p2p.me fraud engine, runs your `placeOrder` callback, then links the
on-chain `orderId` back to the log so the merchant app sees the order as
screened+approved.

---

## 0. What you'll receive from p2p.me

Two values, one set per environment (testnet / mainnet):

| Value | Description |
|---|---|
| `FRAUD_ENGINE_API_URL` | Base URL **including the `/api/v1` prefix**. Testnet: `https://fe.p2p.lol/api/v1` |
| `FRAUD_ENGINE_ENCRYPTION_KEY` | 64-char hex AES-256-GCM key (32 bytes). Treat as a shared secret — must match our backend. |

---

## 1. Set env vars in your app

```env
# .env / .env.local (Vite)
VITE_FRAUD_ENGINE_API_URL=https://fe.p2p.lol/api/v1
VITE_FRAUD_ENGINE_ENCRYPTION_KEY=<the hex value we sent you>
VITE_FRAUD_ENGINE_ORDER_SOURCE=<your-app-name>   # free-form analytics tag
```

Use `NEXT_PUBLIC_…` for Next.js or `REACT_APP_…` for CRA. The widget reads no
env vars itself — you pipe these into the `screening` prop in step 3.

---

## 2. Add `signMessage` to your `CheckoutSigner`

The widget needs an EIP-191 signature to authenticate to the fraud engine. For
Privy:

```ts
const signer: CheckoutSigner = useMemo(() => ({
  address: wallet.address as `0x${string}`,
  sendTransaction: async (tx) => { /* unchanged */ },
  // 👇 ADD THIS
  signMessage: async (message) => {
    const provider = await wallet.getEthereumProvider();
    return (await provider.request({
      method: "personal_sign",
      params: [message, wallet.address],
    })) as string;
  },
  // 👇 ONLY for ERC-4337 smart wallets — point at the admin EOA that signs
  // signerAddress: wallet.adminEOA as `0x${string}`,
}), [wallet]);
```

For wagmi/viem, `walletClient.signMessage({ message })` works the same shape.

---

## 3. Pass the `screening` prop to `<Checkout>`

```tsx
<Checkout
  signer={signer}
  placeOrder={placeOrder}
  currencies={CURRENCIES}
  amount="…"
  productName="…"
  // ↓ NEW
  screening={{
    apiUrl: import.meta.env.VITE_FRAUD_ENGINE_API_URL,
    encryptionKey: import.meta.env.VITE_FRAUD_ENGINE_ENCRYPTION_KEY,
    orderSource: import.meta.env.VITE_FRAUD_ENGINE_ORDER_SOURCE,
    orderDetails: {
      cryptoAmount: 5,         // USDC the user is buying
      fiatAmount: 415,         // expected fiat amount (optional)
      currency: "INR",         // ISO code of the fiat side
    },
    userDetails: {             // all optional, useful for analytics
      country: "IN",
      loginMethod: "google",
    },
  }}
/>
```

That's the whole integration. After this is wired, on every Pay-now click the
widget fires three calls in this order:

1. `POST /api/v1/activity-logs/b2b-buy-order` (encrypted log) → `200 {approved, activity_log_id}`
2. Your existing `placeOrder` callback (the on-chain `userPlaceOrder` tx),
   **only if step 1 answered `approved: true`** (see §6)
3. `PATCH /api/v1/activity-logs/link-order` (fire-and-forget, links the orderId) → `200`

Once step 3 lands, the merchant app's poll sees `screened: true, status: approved`
and accepts the order.

---

## 4. Verify

Open DevTools → Network → click Pay-now. Expect:

| Request | Expected |
|---|---|
| `POST …/b2b-buy-order` | `200 {success:true, approved:true, activity_log_id:N}` |
| (on-chain tx in your provider's logs) | confirms |
| `PATCH …/link-order` | `200 {success:true}` |

If only the on-chain tx fires, the `screening` prop isn't reaching
`<Checkout>` (step 3). If `signMessage` is missing from the signer, Pay-now
fails with `SCREENING_SIGNER_MISSING` and no order is placed (step 2).

---

## 5. Common errors

| HTTP / symptom | Cause | Fix |
|---|---|---|
| **No fraud-engine requests at all** | `screening` prop not passed | revisit step 3 |
| `SCREENING_SIGNER_MISSING`, no order placed | `signMessage` not on signer | revisit step 2 |
| `400 Failed to decrypt payload` | `VITE_FRAUD_ENGINE_ENCRYPTION_KEY` doesn't match our backend | use the exact value we provided |
| `401 Signature expired` | client clock > 5 min off | sync system clock |
| `401 Signature does not match signer` | smart wallet signs with admin EOA but `address` is the smart account | set `signerAddress` on the `CheckoutSigner` to the admin EOA |
| `404` on `b2b-buy-order` | wrong base URL | must include `/api/v1` |
| `404 Activity log not found` on link-order | step-1 POST didn't land | check step-1 response body |

---

## 6. Fail-closed guarantees (since 1.13.1)

Once `screening` is configured, the widget places a buy **only** when step 1
answers `approved: true`. Anything else stops the buy before your
`placeOrder` runs, and `onError` gets a `P2PError`:

| What happened | `err.code` | Retryable |
|---|---|---|
| Backend answered `approved: false` | `SCREENING_REJECTED` | no |
| User declined a signature request (fingerprint log or screening) | `SCREENING_SIGN_REJECTED` | yes |
| The wallet failed to sign for another reason, or left the prompt unanswered for 2 minutes (the message then asks the user to close the open request first, as it does when the wallet refuses a new one as "already pending") | `SCREENING_SIGN_FAILED` | yes (no, for a wallet that can't sign at all: EIP-1193 4200, JSON-RPC -32601, or an unsupported-method message) |
| Network error, 30 s timeout, 5xx / 408 / 429 | `SCREENING_API_ERROR` | yes |
| Any other 4xx (see §5; a 401 `Signature expired` means the device clock is off and says so), a 200 that isn't JSON or has no `approved` decision (wrong `apiUrl`), an approval without `activity_log_id`, or a payload that couldn't be encrypted (bad key, no `crypto.subtle` outside HTTPS) | `SCREENING_CONFIG_ERROR` | no |
| `signer.signMessage` missing | `SCREENING_SIGNER_MISSING` | no (host setup bug) |

The user sees the error screen, with **Try again** for a retryable error and
**Back** (to the checkout form) for the others; nothing is charged. Before 1.13.1
these failures (except `approved: false`) were fail-open: the order was
placed unscreened.

A response with `liveliness_required: true` is not an error: if the host
configured the [liveness gate](./liveness-gate.md) and the user isn't verified
yet, the widget opens the liveness step instead of placing (no `onError`).
Without a `liveness` config the flag is ignored and the approved order is
placed.

Still fail-open, because the order is unaffected: the fingerprint log sent
before step 1 (except a declined or failed signature, above), and the step 3
`link-order` call after the order is placed.

---

## 7. Device check (Fingerprint Pro)

From **1.13.0** of `@p2p-foundation/widgets`, `<Checkout>` also runs a
device check on Pay-now, using
[Fingerprint Pro](https://fingerprint.com/). p2p.me will require it for every
partner after the migration window, so plan to upgrade.

**What you do:** upgrade the package and redeploy. No new props, keys or env
vars.

```bash
npm install @p2p-foundation/widgets@^1.13.0   # or: bun add / pnpm add / yarn add
```

Still on `@p2pdotme/widgets`? That package stops at 1.11.0 and never gets the
device check: switch to `@p2p-foundation/widgets` first (CHANGELOG, 1.12.0).

**Only if your site sends a Content-Security-Policy header**, add:

```
script-src  https://fpnpmcdn.net
connect-src https://api.fpjs.io https://*.api.fpjs.io
worker-src  blob:
```

If `GET …/fingerprint-pro/config` for your host returns an `endpoints` list
(a p2p.me proxy host, such as `https://edge.p2p.lol`), also add that host to
`script-src` and `connect-src`: the check then loads from and talks to it.

Without them the check is skipped (the order still goes through), but your
traffic will show as "not upgraded" on our side.

**How it behaves**

- It never blocks or slows the order: it runs beside the screening call and
  the widget never waits for it.
- No extra wallet prompt: it reuses the signature the screening call already
  made.
- p2p.me switches it on and off from our side, per site; nothing ships in your
  code to change that.
- Only an event id is sent to p2p.me. The Fingerprint agent itself sends
  device signals to Fingerprint (through the proxy host, if the config names
  one); page paths and query strings are hashed before they reach
  Fingerprint, and only your hostname is kept.

**Verify** (DevTools → Network → Pay-now), in addition to the table in step 4:

| Request | Expected |
|---|---|
| `GET …/fingerprint-pro/config?domain=<your host>` | `200 {"enabled": true, …}` once we've switched it on for you (`{"enabled": false}` before that) |
| request to the config's `endpoints` host, or else `*.fpjs.io` (or `fpnpmcdn.net`) | `200` |
| `POST …/fingerprint-pro` | `200 {"accepted": true}` |

If `POST …/fingerprint-pro` never appears while config says `enabled: true`,
check the console for a CSP error and add the lines above.
