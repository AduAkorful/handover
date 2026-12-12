# E9: subcontracting through the real hub, on testnet

**Question:** can a deliverer hand a paid request to a subcontractor for a margin, with everyone paid in one step on the buyer's single payment hash, and without the hub being able to take the subcontractor's payout?

## Setup

The same three local fnn v0.10.1 testnet nodes as E1 to E8 (`infra/local/fiber.sh`):

| Node | Plays |
|---|---|
| 8341 | the hub, with the real backend (engine, driver, API) in-process and a fresh database |
| 8340 | the subcontractor's own node |
| 8342 | the deliverer's own node, and also the buyer (there is no fourth node) |

The deliverer and the subcontractor are real `Deliverer` clients (`packages/client`), each driving its own node through `fiberNodeInvoicer`. The buyer is a real `Buyer`. The offer is 10 CKB; the payout is 9 CKB; the agreed margin is 2 CKB.

```bash
node --disable-warning=ExperimentalWarning experiments/e9/e9.ts [cycles]        # honest
node --disable-warning=ExperimentalWarning experiments/e9/e9.ts 1 --probe       # the hub tries to learn P
```

Each run is appended to `results.jsonl`; the console output of the latest runs is in `run.log`.

## The protocol

```
buyer ──hold H──▶ hub ──hold H (12 h)──▶ subcontractor ──margin, hold H (220 min)──▶ deliverer
```

1. **Handoff.** The deliverer posts the request text and its content key `K_i`, sealed to the subcontractor, and signs a delegation (request, hash, the subcontractor's keys, margin). It does not hand over `P` and makes no invoice yet, so it can take the request back and deliver it itself.
2. **Delivery.** The subcontractor seals the file under `K_i`, signs the commitment with its own key, and gives the hub a **hold invoice** for the payout on its own node. The hub accepts only the subcontractor's signature while the handoff is live.
3. **Held.** The hub pays it. The payment waits on the subcontractor's node, which doesn't know `P`. The subcontractor signs "payout held".
4. **Margin invoice.** The deliverer's device checks that signature and the commitment, then makes a hold invoice for the margin less a random amount (up to 1 % or 2^24 shannons), seals it to the subcontractor and signs it. The hub stores only the sealed bytes.
5. **Margin.** The subcontractor's device opens it, checks hash, amount ≤ margin, currency and hold length, and pays it.
6. **Release.** The deliverer's device settles with `P` only if exactly one payment of exactly the sealed amount is arriving.
7. **Unwind.** The subcontractor learns `P` from its margin payment and settles; the hub learns `P` from its payout and settles the buyer.

The deliverer is paid first and can't be skipped; the subcontractor can't be paid without paying the deliverer; the hub can't settle the buyer without paying the subcontractor.

**Passes if** (honest): the deliverer is refused when it tries to deliver a handed-on request; the buyer opens the subcontractor's file; the receipt verifies and names the subcontractor; all three invoices are `Paid`; no live TLCs remain; and every TLC expired no later than its payer's cap (below).
**Passes if** (probe): the hub never learns `P`, the buyer is released, no live TLCs remain.

## Results (2026-12-08)

| Run | Mode | Result |
|---|---|---|
| 07:36 | honest, 2 cycles | FAIL, then fixed (see below) |
| 07:45 | honest, 2 cycles | PASS |
| 07:46 | honest, 1 cycle, expiries recorded | PASS |
| 07:46, 07:48 | probe | FAIL: harness bugs (below), money returned both times |
| 07:49 | probe | PASS |

**Honest runs** (3 cycles in all):
- Every cycle went the same way. From delivery to the subcontractor settling took about 1 s; the whole cycle took about 1.4 s:

  | Time after delivery | Step |
  |---|---|
  | 0.25 s | subcontractor: payout held |
  | 0.27 s | deliverer: sent the margin invoice |
  | 0.50 s | subcontractor: paid the margin |
  | 0.74 s | deliverer: settled the margin |
  | 0.96 s | subcontractor: settled the payout |

- The buyer opened "Merci pour la lettre." each time, and the receipt verified and named the subcontractor.
- Margins paid: 199 427 875, 199 446 647 and 199 716 777 shannons (2 CKB less the random blinding). The margin crossed the hub, which charged 0.1 % to forward it.
- Money over the 2-cycle run, from channel balances:
  - the buyer/deliverer node paid 20 CKB and received 3.99 CKB in margins;
  - the subcontractor gained 14.007 CKB (2 × (9 CKB − margin − forwarding fee));
  - the hub kept 2 CKB in fees plus 0.0040 CKB in forwarding fees.

  Every shannon is accounted for.

**Probe run:**
- fnn refused the hub's probe payment with "Payment session already exists": the hub's own payout on `H` was still in flight, and a node runs one payment per hash.
- So the hub's node could not pay the margin invoice to learn `P`. A hub with a **second** node could. Against that, the deliverer's device settles only for exactly the blinded amount. That defence is tested in `packages/client/test/subcontract.test.ts`, where the hub pays margin + 1 and the deliverer refuses. Testing it on testnet needs a fourth funded node.
- Everything was cancelled; every balance came back exactly.

**Failures on the way:**
- **07:36:** the experiment's own check that the deliverer is blocked called `deliver()`, which first made an ordinary 9 CKB invoice on the deliverer's node and only then was refused by the hub. That used up the hash (fnn allows one invoice per hash, ever), so the margin invoice could not be made, and the subcontractor rightly refused the 9 CKB invoice as more than the agreed margin. Fixed in the client: `deliver()` refuses a handed-on request before making any invoice. A unit test checks that no invoice exists afterwards. Cleaned up by cancelling all three invoices; all money returned.
- **07:46 probe:** the harness waited for the probe to arrive, but fnn had refused it (above).
- **07:48 probe:** the harness counted removed TLCs as stuck. A removed TLC stays listed as `RemoveAckConfirmed` until the channel's next update. The check now ignores those.

## fnn v0.10.1 behaviour found on the way

Measured on these nodes on 2026-12-08 with small probe scripts:

- **One invoice per hash, ever.** A node refuses a second invoice on a hash even after the first was cancelled ("invoice already exists"). So a device must not create any invoice on a hash it might need later.
- **No payment secret.** fnn invoices carry none. `send_payment` with `target_pubkey`, `amount` and `payment_hash` (no invoice) pays a hold invoice, and the invoice shows `Received`. Anyone who knows the hash and the payee can pay it.
- **Amounts:** overpaying is accepted; underpaying is refused (the invoice stays `Open`, the payment `Failed`). So a hub guessing a blinded amount must start below it and step up one payment at a time, about a million tries for a 2 CKB margin, each one visible to the deliverer.
- **The payee sees each payment.** `list_channels` `pending_tlcs` shows each incoming TLC with its amount, direction and `Committed` status, so the deliverer can check for exactly one payment of exactly its amount.
- **Payment sessions:** one live payment per hash per node ("Payment session already exists"). A retry after `Failed` on the same hash is allowed.
- **TLC expiry is padded, and can be capped.** Without a cap, fnn set the hub's payout TLC to expire 52 h out for a 12 h hold invoice, and 262.67 h (about 11 days) out for an ordinary invoice. The payer's default cap (`tlc_expiry_limit`) is 14 days. With a cap, the expiry is the invoice's final delta plus 4 h for the hop, plus some whole number of 4 h steps, never above the cap:

  | Invoice | Cap | TLC expiry |
  |---|---|---|
  | 12 h hold | 16, 17, 20 or 24 h | 16 h |
  | 12 h hold | 36 h | 28 h |
  | 12 h hold | below 16 h | "no path found" |
  | ordinary (160 min) | 7, 8 or 12 h | 6.67 h |
  | ordinary (160 min) | 6 h | "no path found" |

- **Hold invoices fail by themselves** about 160 min before their incoming TLC expires.

### Why the cap matters, and what changed

Before this change the hub paid out with no cap. A payee running a modified node could keep the hub's payout TLC open past the buyer's hold and only then reveal `P`. The hub would then have paid out while the buyer's payment had already gone back. This applied to every payout, not just subcontracting.

Now:
- **The hub** caps its payout at the buyer's hold limit − 160 min − the 1 h release margin (`payoutTlcLimitMs`), and starts a payout only if that cap is at least the payout invoice's final delta + 4 h (`payoutNeedMs`).
  - For an ordinary invoice that is 10 h 20 min of hold left (`payoutMarginMs`), up from 220 min.
  - For a subcontractor's 12 h hold invoice it is 19 h 40 min, checked at handoff and at delivery.
  - Hold floors and deadlines grew to match. A single request's floor also reserves 9 h so it can still be handed on near the deadline.
- **The subcontractor** caps its margin payment the same way against its own incoming payout TLC (expiry − 160 min − 1 h). It doesn't pay if that cap is under the margin invoice's delta + 4 h.

Measured in the 07:46 honest run (hours after delivery):

| Buyer's hold | Hub's cap | Subcontractor's TLC | Subcontractor's cap | Deliverer's TLC |
|---|---|---|---|---|
| 165.33 | 161.67 | 84 | 80.33 | 43.67 |

In the probe run the buyer's hold was shorter (25.33 h). The hub capped at 21.67 h, and the subcontractor's TLC came in at 16 h, fnn's minimum for a 12 h hold.

**Limits:**
- A payout that needs more than one hop needs another 4 h per extra hop under the cap. Without it fnn finds no route: the payout is refused, retried and, if it still fails, the buyer is released. Nobody loses money.
- One case is untested here: a long chain where the hold is too short for the route. On testnet every payout was direct, or crossed only the hub.
