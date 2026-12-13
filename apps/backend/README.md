# Handover backend

Runs the hub: issues hold invoices, tracks held payments, pays the deliverer on delivery, settles the buyer's payment, and releases it on decline or at the deadline. Design: `plans/architecture.md`.

**Scope so far:** single and pooled requests, CKB, Fiber rail; the request text and the deliverable are end-to-end encrypted; slot batches and deliveries are signed by the deliverer; an optional preview is delivered alongside; every delivery has a receipt anyone can verify, and the buyer can attach a signed review. A single request can be handed on to a subcontractor for a margin (below); agents buy through `packages/agent`. Not built yet: pooled screens in the web app, passkey auth, WebSocket push. Lightning was put off on 2026-12-07 (see below).

**What the hub can and can't see:** it stores only ciphertext. It learns `P_i` when it pays the deliverer, but the deliverable key also needs `Z`, the X25519 secret shared by buyer and deliverer, so the hub can't read the deliverable. Crypto spec and test vectors: `packages/crypto` (vectors generated independently with Python's `cryptography` package).

Node ≥ 22.18 runs the TypeScript directly. The one dependency, `@ckb-ccc/core`, writes draw records to CKB.

```bash
npm test            # unit tests against a fake hub node
npm run backend     # API on 127.0.0.1:8400, hub RPC from HUB_RPC (default http://127.0.0.1:8341)
# HUB_NODE_AT=/ip4/…/tcp/…/ws  where browsers reach the hub, so wallets in a page can connect
# SITE=https://…               where people open the app, which invite links use
node --disable-warning=ExperimentalWarning apps/backend/scripts/e2e.ts   # against the local testnet nodes
```

## Layout

| File | Job |
|---|---|
| `src/db.ts` | SQLite schema (`node:sqlite`) |
| `src/engine.ts` | Allowed transitions; every change written to `events` in the same transaction |
| `src/service.ts` | User actions: register, upload slot hashes, offers, requests, pools, pledges, leave, decline, deliver |
| `src/pool.ts` | Pooled requests: works out the request's state from its pledges; closes a pool and releases its backers |
| `src/driver.ts` | Poller, deadline scheduler and reconciler in one idempotent step per pledge, plus a sweep for pool deadlines |
| `src/rooms.ts` | Answers every connection request to the hub's node, with room for what that wallet's owner is owed |
| `src/api.ts` | HTTP API |
| `../../packages/fiber-rpc` | Typed fnn v0.10.1 RPC client |
| `../../packages/crypto` | Crypto v1: slot secrets, X25519 + HKDF + AES-GCM sealing, Ed25519 signatures (WebCrypto, so it also runs in the browser); `receipt.ts` verifies receipts and reviews |

## API

| Method | Path | Body |
|---|---|---|
| POST | `/deliverers` | `handle`, `displayName`, `x25519PublicKey`, `signingPublicKey` |
| GET | `/deliverers/@:handle` | public keys, offers, open pools, free slots, `nextSlot`, rating |
| GET | `/deliverers/@:handle/reviews` | rating, reviews with receipts, previews the buyers chose to show |
| GET | `/deliverers/:id/inbox` | open requests (sealed) and pools |
| POST | `/deliverers/:id/slots` | `slots: [{slot, paymentHash}]`, `signature` (Ed25519 over the batch) |
| POST | `/deliverers/:id/wallet` | `pubkey` (the node they're paid into), `time` (real time, within 2 min), `signature` (over `walletMessage`) → `owed`, `short`, `able` |
| POST | `/circles/:cid/wallet` | a member's signed action `wallet` with `pubkey` → the same |
| POST | `/offers` | `delivererId`, `title`, `price` (shannons, string), `deliveryWindowSec` (60 s to about 9.1 days; 9.5 days for a pool, less its funding period); for a pool `pooled: true` and `goal` (`price` is then the smallest pledge) |
| POST | `/pools` | `offerId`, `text` (public), `fundingPeriodSec`, `amount`, `buyerPublicKey`, `reviewPublicKey` → the starter's `invoice`, `paymentHash` |
| POST | `/requests/:id/pledges` | `amount`, `buyerPublicKey`, `reviewPublicKey` → this backer's `invoice`, `paymentHash` |
| POST | `/requests/:id/leave` | `paymentHash`, `signature` (by that pledge's review key over `leaveMessage`) |
| POST | `/requests` | `offerId`, `buyerPublicKey` (X25519), `reviewPublicKey` (Ed25519), `requestCiphertext` (base64, sealed to the deliverer) → `invoice` for the buyer to pay, `paymentHash` |
| GET | `/requests/:id` | status, deadline, hold limit, `slot`, `payoutAmount`, preview; `preimage` once settled. A pool shows goal, pledged, backers and held pledges; `?hash=` adds that backer's own pledge (`mine`: invoice, wrapped key, signature, preimage once settled) |
| GET | `/requests/:id/receipt` | receipt (delivered requests only; for a pool `?hash=` picks the backer); check it with `verifyReceipt()` |
| POST | `/requests/:id/review` | `rating` 1-5, `text` (≤ 2000 bytes), `showPreview`, `signature` (by the request's review key); for a pool also `paymentHash` |
| GET | `/requests/:id/events` | event log |
| POST | `/requests/:id/decline` | |
| POST | `/requests/:id/deliver` | `payoutInvoice` (deliverer's invoice on the same hash, 90%), `ciphertext` (base64, sealed under `K_i`), `commitment` (Ed25519 over request id, hash, ciphertext hash, the buyer's two keys and the preview hash), optional `preview` `{mime, data}` (text/plain, JPEG, PNG or WebP, ≤ 64 KB) |
| POST | `/requests/:id/deliver` (pool) | `ciphertext` (one file, sealed under the content key), optional `preview`, and `backers: [{paymentHash, wrappedKey, commitment, payoutInvoice}]`, exactly one per pledge held now |
| GET | `/requests/:id/deliverable` | ciphertext |
| POST | `/requests/:id/subcontract` | `subHandle`, `margin` (shannons, below the payout), `handoff` (text and content key, sealed to the subcontractor), `delegation` (deliverer's signature over request, hash, the subcontractor's keys and margin) |
| POST | `/requests/:id/subcontract/end` | `signature` by the deliverer or the subcontractor over `subEndMessage`; only before delivery |
| POST | `/requests/:id/subcontract/held` | `signature` by the subcontractor: the hub's payout is held on its node |
| POST | `/requests/:id/subcontract/margin` | `sealedInvoice` (the deliverer's margin invoice, sealed to the subcontractor), `signature` by the deliverer over its SHA-256 |

There are no logins. Anything that changes a maker's, backer's or member's things has to be signed with
their own key, including posting an offer and declining a request. What's readable without a key is
public or sealed. There's no limit yet on how many sign-ups or requests one person can send.

It listens on localhost unless `HOST` says otherwise. With `HUB_WS` set, it also passes WebSocket
connections on to the hub node's peer port, so wallets can reach it through the same address
([`infra/render`](../../infra/render/README.md)).

## Behaviour worth knowing

- **Connections:** the hub's node must have `auto_accept_channel_ckb_funding_amount: 0`
  (`infra/local/fiber.sh` sets it), because the backend answers instead. While the backend is
  down, nobody can connect a wallet or top one up. Everyone gets 100 CKB, the reserve that stays
  locked; someone who's owed gets that much on top. Limits: `maxRoomEach` 1,000 CKB a connection,
  `maxRoomAll` 10,000 in total. Run one backend per hub node. Balance checks use `CKB_RPC`.

- **Hold length:** the hub's invoice sets `final_expiry_delta` to the delivery window + 10 h 20 min + 1 h, plus 9 h for a single request (so it can still be handed on), so the buyer's payment is held at least that long and the whole window survives. The window starts once the payment is held.
- **Deadline:** the delivery deadline is pulled in to end at least `payoutMarginMs` (10 h 20 min) before the payment's real hold limit, read from the channel's TLC once the invoice is `Received`. So any on-time delivery can still be paid out (I9), and an unanswered request is released well before fnn would (I3).
- **Payout:** the hub pays the deliverer's invoice on the same hash; the preimage comes back from `get_payment` and is only then stored (I2). A refused or failed payout is retried up to 3 times, then the buyer is released. If fnn finds no path to a direct peer because an earlier payment failed, the client first clears that with a probe nobody can claim (`experiments/e12`). A payout in flight is never cancelled (I6).
- **Payout expiry cap:** the payout's TLC is capped (`tlc_expiry_limit`) to expire 160 min + 1 h before the buyer's hold limit, since fnn fails a held invoice by itself 160 min before its TLC expires. Without the cap fnn let the payout TLC run for days (`experiments/e9`), and a payee could reveal the preimage after the buyer's payment had gone back. fnn needs the cap to be at least the payout invoice's final delta + 4 h, so a payout starts only with that much hold left (`payoutNeedMs`): 10 h 20 min for an ordinary invoice.
- **Subcontracting (single requests):** the deliverer hands the request text and content key to another deliverer, sealed, for a margin. The hub then accepts a delivery only under the subcontractor's key, and the payout invoice must be the subcontractor's hold invoice (12 h; needs 19 h 40 min of hold left). The payout chains on the buyer's one hash: hub → subcontractor (held) → deliverer's margin hold invoice, which only the deliverer's device can settle, and only for the exact blinded amount it sealed to the subcontractor. Until delivery either side can end the handoff and the deliverer can deliver itself. Receipts of a subcontracted request name both. Protocol and testnet results: `experiments/e9`.
- **Preview:** sent unencrypted with the delivery, so the buyer sees it at once and it can be shown with a review. It is signed into the commitment, so the deliverer can't swap it later. It is shown at delivery, not before payment: a "see it, then decide" preview would need a buyer veto, which is the approve step Handover exists to remove.
- **Receipts and reviews:** a receipt shows that the payment settled (`SHA-256(preimage) = paymentHash`) and that the deliverer signed this delivery to these buyer keys. A review must be signed by the review key named in that signature, so only the buyer who paid can review, once. `verifyReceipt()` runs in any browser with no trust in the hub. What it can't rule out: a deliverer buying from themselves to fake reviews, at the cost of the hub's fee each time.
- **Pooled requests:** each backer's pledge has its own hash, hold invoice and payout; the request only adds a goal. States: `AWAITING_PAYMENT` (the starter hasn't paid, so nobody else can join) → `COLLECTING` → `FUNDED` (held total ≥ goal) → `DELIVERING` → `DELIVERED`. A pool that misses its funding deadline ends `GOAL_MISSED`; decline or a passed delivery deadline ends it `RELEASED`; either way every held backer is released. A backer can leave until delivery starts, and a funded pool that drops below its goal goes back to collecting.
  - **Holds:** every pledge's invoice asks for a hold that lasts until the pool's latest possible delivery deadline (funding deadline + window, or the fixed deadline once funded) plus the usual margins. So funding period + window must fit in 10 days.
  - **Deadline:** the window starts when the goal is reached, pulled in to end 10 h 20 min before the shortest hold among the held pledges.
  - **Delivery:** the file is encrypted once under a random content key, which is sealed to each backer under their own `P_j` and shared key (`W_j`, 60 bytes). The deliverer signs one commitment per backer, naming the file, `W_j` and that backer's keys, so each backer has a receipt of their own. The hub refuses a delivery that doesn't name exactly the pledges held at that moment.
  - **Payouts:** each pledge pays out and settles on its own. One failed payout releases that backer only; the pool is `DELIVERED` once every delivered pledge is settled or released, and `RELEASED` if none settled. A payment that arrives after delivery started goes straight back (`release_reason: closed`), and unpaid invoices are cancelled then.
  - **Limits:** at most 100 live pledges per pool (a channel carries at most 125 in-flight TLCs). The pool text is public, since backers need to read what they are paying for.
- **Crash safety:** state is written before each RPC call. On restart the driver compares every unfinished pledge with the node and finishes it; `PAID_OUT` goes first (I8).

## Results (2026-12-08): subcontracting and the payout cap

- Unit tests 86/86, including 5 for subcontracting (`packages/client/test/subcontract.test.ts`) and 2 for the payout cap.
- On the three local testnet nodes (`experiments/e9`): 3 subcontracted requests delivered; the buyer opened each file and every receipt verified. About 1 s from the subcontractor's delivery to the last settle. Every TLC expired within its payer's cap, and every balance change adds up. A hub probe on the hash was refused by fnn; the money was returned.

## Results (2026-12-08): pooled requests

- Unit tests 67/67: 26 engine and service, 17 pooled (`test/pool.test.ts`), 17 crypto, 7 client flows over HTTP.
- On the three local testnet nodes (`experiments/e6`): a pool of 3 backers and a pool of 10, all paid from the buyer node. Every pledge was held, paid out to the deliverer and settled; every backer verified the deliverer's signature, unwrapped the key and opened the file; every receipt verified. From delivery to the last settle: 1.6 s for 3, 2.3 s for 10. No driver errors.

## Results (2026-12-07)

- With previews, receipts and reviews (third run): unit tests 39/39 (25 engine and service, 14 crypto). End to end 12/12: happy 5/5, decline 3/3, deadline 2/2, restart 2/2. In every delivered case the buyer checked the preview against the commitment, signed a 5-star review, fetched the receipt and verified it independently against the preimage from its own node and the bytes it downloaded; each review then appeared on the deliverer's page with its preview. One earlier attempt stopped part way because the buyer's channel ran out of test liquidity (moved 600 test CKB back from the hub) and because the script misread a balance of exactly 0 as "not settled yet" (fixed in the script).
- Second run, with encryption: 31/31 unit tests: 19 for the engine and service, 12 for the crypto library against the Python vectors.
- End to end with encryption (second run, same cases): 12/12. In each delivered case the deliverer read the sealed request from the inbox, and the buyer verified the deliverer's commitment and decrypted the deliverable with the preimage from its own node.
- First run, before encryption: 16/16 unit tests, and end to end on the three local testnet nodes (`scripts/e2e-results.jsonl`): happy path 5/5, decline 3/3, deadline 2/2, backend stopped right after a delivery and restarted 2/2. Buyer charged exactly 10 CKB per delivered request; every release returned the full amount. About 2 s from payment to held and from delivery to settled, mostly polling interval.

## Hold limits: now guaranteed a minimum

Tested on 2026-12-07 (third run):
- The hold is the invoice's `final_expiry_delta` plus a random whole number of 4 h steps. fnn's default delta is 160 min.
- The payer's `final_tlc_expiry_delta` on `send_payment` made no difference: 8 h gave 194.7 h, 30 days gave 150.7 h.
- fnn refuses a delta over 14 days. At exactly 14 days no route could be built; at 10 days payment worked. So the hub asks for at most 10 days, which caps offers at about 9.1 days (9.5 for a pool).

With the minimum set, every request in the browser run kept its full 2 h window. The shortest hold seen was 14.7 h against a 6.7 h minimum.

Before the fix, the hold limit came only from the buyer's node (E5). Across the 19 hold limits logged so far (`e2e-results.jsonl`) it ranged from **18.7 h to 326.7 h** with no clear pattern. The driver handles it safely (the deadline is pulled in to 220 min before the limit), so a long delivery window could be cut to less than a day.

## Hub liquidity

The hub pays deliverers from its own channels, and money held from buyers doesn't move there by itself. When the hub's channel to the deliverer ran dry in the browser run, every payout failed and all five buyers were released and refunded, which is the designed behaviour. A real hub needs outbound liquidity at least equal to the payouts in flight, and has to rebalance as buyer payments settle.

## Lightning

Put off on 2026-12-07. The Cross-Chain Hub only pairs Fiber testnet with Bitcoin testnet, and Fiber devnet with regtest, so a local Lightning test needs a full CKB devnet. To be revisited near the end if time allows.
