# E12: payouts refused after an earlier failure

**Question.** The hub refused to pay the deliverer node more than about 36 CKB ("no path found")
over a channel holding 461 CKB. Why, and can the hub pay anyway?

**Answer.** fnn v0.10.1 remembers failed payments and won't use a channel it thinks has under a 1%
chance of working. A payment of the wrong amount to a direct peer marks the whole channel as
failed. fnn's own formula then allows 0 CKB for about 9 hours, 30 at 11 hours, 36 from 11.5 to
12.5 hours, and has no limit after about 13. The original failure was a deliberate wrong-amount
test on 8 December at 07:29, and the refusals came 11.6 hours later. The memory is saved to disk,
so restarting the node doesn't clear it.

## The fix

Any payment that reaches the payee clears the memory up to its amount, even if the payee rejects
it. When fnn finds no path, `sendPayment` in `packages/fiber-rpc`:

1. sends the invoice's amount straight to the payee, locked to a random hash, so nobody can claim it;
2. waits for the payee to reject it;
3. sends the real payment normally, with its expiry cap.

**The payment must not take the explicit route itself.** `send_payment_with_router` has no expiry
cap and fnn adds random time, up to 14 days in all. The first version did this, and its payout
expired after 234.67 hours against a 20-hour cap. A payee could hold that past the buyer's hold
and take the hub's money.

## Run

Needs the local testnet nodes and 50 CKB on the hub → deliverer channel. It sends the money back.
It leaves the channel with a failure on record, so fnn alone refuses more than 50 CKB for hours.

```bash
node --disable-warning=ExperimentalWarning experiments/e12/e12.ts
```

## Results (2026-12-12, `results.jsonl`)

| Run | Result |
|---|---|
| 1–3 | The trigger was wrong: fnn rejected the payment for a hash mismatch, which isn't held against the channel |
| 4 | fnn refused every amount. The explicit route paid 50 CKB, but expired after 234.67 h (unsafe, dropped) |
| 5 | fnn refused every amount. Probe, then payment: 50 CKB paid in 0.8 s, expiring after 14.67 h |

## Limits

- It works only for the hub's direct peers with enough balance in one channel.
- A payee can sit on a probe. It can't claim the money, but that amount is tied up until the probe
  expires, up to 14 days. The client won't send that payee another while it waits, though a
  restart forgets this.
