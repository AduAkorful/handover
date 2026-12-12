# E5 — releasing a held payment (Fiber path)

**Question:** when nothing is delivered, does the buyer's held payment return to them? Cases: the deliverer declines, the deadline passes, the hub restarts while holding, the payout to the deliverer fails. And does fnn refuse to cancel once the deliverer has been paid (rule I6)?

The Lightning half of E5 (the release propagating through the Cross-Chain Hub to a Lightning wallet) needs E2's setup and is not covered here.

## Setup

Same three local fnn v0.10.1 nodes and channels as E1 (`infra/local/fiber.sh`, `experiments/e1`). Every payment is 10 CKB. Helpers are shared in `experiments/lib/fiber.mjs`.

```bash
node e5.mjs                 # all cases
node e5.mjs decline restart # some cases
```

Each case is appended to `results.jsonl`.

## Cases and pass checks

| Case | What happens | Passes if |
|---|---|---|
| `decline` | Buyer pays, invoice `Received`, hub calls `cancel_invoice` | Buyer payment `Failed`, hub invoice `Cancelled`, buyer balance unchanged, nothing pending |
| `expiry` | Invoice with a 20 s expiry is paid; nothing else happens for 60 s; then cancel | Still held after 60 s; cancel then releases |
| `expired-unpaid` | Invoice with a 10 s expiry; buyer tries to pay after 15 s | Payment refused; balance unchanged |
| `after-payout` | Buyer pays; hub pays the deliverer; then hub tries `cancel_invoice` | Cancel refused; buyer pays exactly once |
| `payout-fails` | Deliverer node stopped; hub tries to pay it; then cancel | Payout fails; cancel releases the buyer |
| `restart` | Buyer pays; hub restarted; then cancel | Still `Received` after restart; cancel releases |
| `cancel-open` | Hub cancels before the buyer pays; buyer then pays | Payment fails with `InvoiceCancelled`; balance unchanged |

## Result (2026-12-07): **PASS** (with one design correction)

| Case | Final run | Notes |
|---|---|---|
| decline | **10/10** | Buyer released about **1.03 s** after `cancel_invoice` every time |
| expiry | **3/3** | Still `Received` 60 s after a 20 s invoice expiry (finding 2) |
| expired-unpaid | **3/3** | Buyer's node refuses: "invoice is expired"; hub invoice `Expired` |
| after-payout | **3/3** | fnn refuses: "invoice can not be canceled because payment preimage already exists" |
| payout-fails | **3/3** | Hub's `send_payment` refused with "no path found" (deliverer offline); cancel released the buyer |
| restart | **3/3** | Still `Received` after the restart; cancel released |
| cancel-open | **3/3** | `InvoiceCancelled` |

**28/28 in the final runs.** Earlier attempts that failed, all kept in `results.jsonl` (52 rows, 31 passing):
- 3 `decline` runs: my "nothing pending" check counted a payment already removed and acknowledged by both sides (`RemoveAckConfirmed`), which fnn only prunes at the next channel update. The buyer's balance was already back. Fixed the check.
- 3 `expiry` runs (first version): expected fnn to release a paid invoice at its invoice expiry. It doesn't (finding 2). The 3 held payments stayed held for 10–20 minutes until I cancelled them; they then released normally. The case was rewritten to test the real behaviour.
- 12 later runs failed only because those 3 held payments were still pending, plus 3 `payout-fails` runs where the check queried the stopped deliverer node. Script problems, not fnn behaviour.

**Money:** across E5 the buyer paid only for the 6 `after-payout` cycles (60 CKB) and the deliverer received 54 CKB; every other payment returned in full. Channel balances match. Nothing unresolved at the end.

## Findings

1. **Cancelling a `Received` invoice works and releases the buyer in about a second**, including after a hub restart and after being held for 20 minutes. The RPC docs say only `Open` invoices can be cancelled; that is out of date for v0.10.1.
2. **Once an invoice is `Received`, its `expiry` no longer matters.** fnn does not release the held payment at invoice expiry. It keeps it until close to the payment's own timelock (TLC expiry), which the **buyer's** node chooses. Here that was **7 to 12 days ahead** (174.6 h, 222.6 h and 290.6 h in the three runs; it varies run to run). Consequences:
   - Invoice `expiry` can stay short (the time allowed to pay). A short expiry does not cut a hold short.
   - fnn will **not** release at our delivery deadline. The scheduler must call `cancel_invoice` at the deadline (rule I3).
   - The hold limit must be read from the actual TLC in `list_channels` after `Received`, not assumed from `final_expiry_delta`. The design's `hold_expires_at` should come from that value.
3. **An expired, unpaid invoice can't be paid.** The buyer's node refuses it before sending anything.
4. **fnn enforces rule I6 after a payout:** once the hub has the preimage, `cancel_invoice` is refused. While a payout is still in flight it isn't stored yet, so our engine must still enforce I6 itself.
5. **A payout to an offline deliverer fails immediately** ("no path found") instead of hanging, and the buyer can then be released cleanly.

## Not covered

- The Lightning path (needs E2).
- A payout that starts and then fails mid-route (here it was refused before sending).
- Letting a hold actually reach its TLC expiry: that is days away with these settings.
- Multi-hop routes; restarting the buyer or deliverer nodes.
