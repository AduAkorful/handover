# Handover client

Everything the web app does except drawing it: keys, encryption, API calls, wallet hooks, and the buyer and deliverer flows. It runs in the browser (WebCrypto, IndexedDB, fetch) and in Node, with no dependencies. The UI is on hold until the design direction is agreed.

| File | Job |
|---|---|
| `src/api.ts` | Typed calls to the backend; base64 without `Buffer` |
| `src/store.ts` | Where secrets live: `IndexedDbStore` in the browser, `MemoryStore` in tests |
| `src/wallet.ts` | `Payer` (buyer pays the hub's invoice) and `PayoutInvoicer` (deliverer's node issues the payout invoice; its optional `HoldNode` does subcontracting); adapters for a Fiber node and for an external wallet |
| `src/buyer.ts` | `Buyer`: ask, pay, wait, preview, open, review, receipt; pools: `startPool`, `back`, `leave` (the rest works the same for a pledge); `verifiedReviews()` for a deliverer's page |
| `src/deliverer.ts` | `Deliverer`: create or load an account, upload hashes, offers (single or pooled), inbox, decline, deliver (a pool goes to every held backer at once); `subcontract`, `endSubcontract` and `tick()`, which moves any handed-on request one step on this device |

## What the client checks, so the hub doesn't have to be trusted

- **Deliverer's keys:** pinned when the buyer asks. A different key later is refused.
- **Preimage:** taken from the buyer's own wallet if it can provide it, otherwise from the hub. Either way it is checked against the payment hash.
- **Deliverable and preview:** checked against the deliverer's signature before opening. For a pool, that signature names this backer's keys and their wrapped content key.
- **Pools:** the deliverer's keys on the pool must match their profile before backing. A device backs a pool once (its keys are stored per request). Leaving is signed with the pledge's review key, so nobody else can take a backer's pledge back.
- **Receipts and reviews:** verified in the browser. Reviews signed under a key other than the one on the deliverer's profile are marked unverified.
- **Subcontracting, buyer:** a delivery signed by someone other than the deliverer opens only if the deliverer's pinned key signed a handoff to that key, for this request and hash.
- **Subcontracting, subcontractor:** reads the handoff only if the deliverer signed it. Pays the margin only after checking the sealed, signed margin invoice: same hash, at most the agreed margin, CKB, a hold of at most 4 h. The payment's TLC is capped to resolve 160 min + 1 h before its own payout hold would fail by itself.
- **Subcontracting, deliverer:** makes no invoice on a handed-on hash, so it can still take the request back and deliver itself. Makes the margin invoice only after the subcontractor's signed "payout held" and its signed delivery. Settles only for exactly one payment of exactly the blinded amount, so a hub paying the invoice itself to learn the secret is refused.
- **Deliverer's device:** checks that the hub's slot for a request rebuilds the right preimage from its own seed, and that the hub still has its keys.

## Tested

- **2026-12-08, subcontracting:** `test/subcontract.test.ts` 5/5:
  - the whole chain;
  - the hub paying the margin invoice itself (refused);
  - take back, decline and hand on again, then self-delivery;
  - the hub's checks;
  - a tampered margin caught by the buyer.

  On testnet see `experiments/e9`.
- **2026-12-08, pools:** `test/flows.test.ts` 7/7, adding three devices backing one pool (one with an external wallet) and a backer leaving. On testnet see `experiments/e6`.

**2026-12-07:**

- **Unit tests:** `test/flows.test.ts`, 5/5. The real API and driver run over HTTP with a fake hub node. The tests cover:
  - the whole loop;
  - an external wallet;
  - a dishonest hub swapping keys, the preimage, the file or the preview (each caught);
  - decline;
  - hash top-ups.
- **In a real browser** (the app's built-in Chromium 156) against the three local testnet nodes, using `npm run web:dev` and `apps/web/dev/harness.html`: 8/8 rounds delivered, opened and reviewed, and all reviews verified in the browser.
  - That browser run covered WebCrypto X25519 and Ed25519 plus IndexedDB.
  - A separate earlier run failed 5/5 because the hub ran out of channel funds to pay the deliverer. All five buyers were released and refunded.
  - Other browsers (Safari, Firefox) haven't been tried yet.

## Open questions for the app

- **Paying from a browser:** fnn's RPC is for a node operator. The dev server forwards it from localhost. Real buyers need either a wallet that speaks Fiber or a QR flow (`externalWalletPayer`).
- **Key protection:** secrets sit in IndexedDB unencrypted until sign-in (passkeys, WebAuthn PRF) is built. Losing the deliverer's seed strands payouts for hashes already uploaded, so backup or export is needed.
- **No sign-in yet:** the deliverer endpoints have no authentication.
- **Updates:** polling for now; push can come later.
