# E10: a sealed circle on testnet, with the draw record on CKB

**Question:** does a whole sealed circle work on real money and a real chain? That means: promises held on Fiber, the draw record written to CKB testnet and checked there by every device, a miss kept, a backup paid on delivery from the kept promise, and everything opening together. Does every shannon end where the rules say it should (deliverables/29 §4.4, §4.7, §7 D8)?

## Setup

The same three local fnn v0.10.1 testnet nodes as E1 to E9 (`infra/local/fiber.sh`):

| Node | Plays |
|---|---|
| 8341 | the hub, with the real backend (engine, circle service, both drivers, API) in-process and a fresh database |
| 8340 | mika (the host), ama, and the on-call maker |
| 8342 | kofi, who misses, and esi |

- Each member is a real `Member` client (`packages/client`). Each pays its promise from its own node through `fiberNodePayer`.
- The maker is a real `Deliverer` on 8340.
- The hub writes draw records with `ckbHatWriter` (`HAT=ckb-testnet`) to `https://testnet.ckbapp.dev/`, from its own record address:
  - address: `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq0a409cxvrfdwmltn729fjw8vs2al9tygc2j4cpy`
  - funded with 2,000 testnet CKB in `0xd4d062573fad03d7467a5ed973321f19f1755487fb2fd684a3b7e93446480e30`
- The circle is an exchange of 4 with a 10 CKB promise. A miss calls a backup maker, and names are shown at the opening.

```bash
node --disable-warning=ExperimentalWarning experiments/e10/e10.ts
```

The circle's own dates (sign-ups, sealing, opening) are days apart by rule, so the script moves the circle's clock. Fiber and CKB run in real time: every hold, payment and record is real.

Each run is appended to `results.jsonl`. Console output is kept per run: `run-1.log` to `run-3.log` for the failures, `run.log` for the pass.

## What happens

1. Four people join, and each promise is held on the hub (`Received`).
2. Sign-ups close and the devices run the draw. The hub writes the 32-byte record to CKB as the data of its one record cell. The circle stays in the drawing state until that transaction is committed.
3. Every device checks the hat (§4.4). It checks the record against the final list and its own seat, then asks a CKB node directly for the transaction. The transaction must be committed, output 0 must hold the record, and output 0 must be locked by the hub lock published at `GET /hub`. A wrong record is refused.
4. Three people seal a piece; kofi doesn't.
5. Sealing closes:
   - the three promises are returned (invoices `Cancelled`);
   - kofi's is kept (`Paid`).
6. The device of the person kofi was making for asks for a backup, with no name on it. The on-call maker sees the card, takes it and delivers. The hub pays the maker the whole kept promise.
7. The opening: each device checks the released key against the record and opens its piece. The person who was missed opens the backup.

**Passes if:**
- every device sees the record committed on chain, and a wrong record is refused;
- three promises `RETURNED`/`Cancelled`, and kofi's `KEPT`/`Paid`;
- the waiting notice carries the right card;
- the backup pledge `SETTLED`, with payout equal to the whole promise, and the maker's payment `Success`;
- everyone opens exactly what was made for them, and the missed person opens the backup;
- no live TLCs remain on any of the circle's hashes.

## Results (2026-12-08, times UTC)

| Run | Result |
|---|---|
| 12:17 | FAIL: a race between the hub keeping a promise and the device asking for a backup (fixed in code) |
| 12:18 | FAIL: the record writer couldn't spend its own record cell (fixed in code); holds cancelled by hand |
| 12:24 | FAIL: the harness never let the devices run after the take, so the missed person had nothing to open |
| 12:26 | **PASS** |

**The passing run:**

| Step | Time |
|---|---|
| four promises held | 1.0 s |
| draw record sent to CKB | 3.2 s after the holds |
| record committed | 27.0 s after sending (earlier runs: 18.8 s, 9.4 s) |
| sealing close: 3 returned, 1 kept | 0.16 s |
| delivery → maker paid | 1.05 s |

- Record: `0x81f1d652…9c522bac`, in transaction `0x076e9416b5dd9edaee541fc981d233993269d9f9d705f146c944121d68850f02`.
- All four devices returned `recordMatches`, `finalListMatches`, `mySeatOnce` and `chainStatus: "committed"`, and a made-up record was refused.
- Openings:
  - mika: "for mika, from ama"
  - kofi: "for kofi, from esi"
  - esi: "for esi, from mika"
  - ama, who was missed: "a backup comic, made on call", from the on-call maker
- Money, from channel balances and the record address:

  | | Change |
  |---|---|
  | 8342 (kofi, who missed) | −10 CKB |
  | 8340 (the maker) | +10 CKB |
  | the hub's channels | 0 |
  | the hub's record address | −7,740 shannons (one CKB transaction fee) |

  The kept promise went to the maker whole, and the hub earned nothing from the miss (D8). The other three got their promises back untouched. Every shannon is accounted for.

- No live TLCs remained on any of the five hashes (four promises and the backup).

**Failures on the way:**
- **12:17, a race.** At sealing close the waiting device asked for a backup while the hub was still settling kofi's promise (`KEEPING`). The hub answered "no missed promise", the error escaped the device's step, and the device never asked again. It had also saved fresh backup keys before posting, and would have made new ones on every try. Fixed:
  - the hub now answers 503 "the missed promise is still being kept; ask again shortly" while a promise is `KEEPING`;
  - the device treats that as "try again", and reuses the backup keys it saved.

  Both sides have regression tests. Kofi's promise was kept and nobody was owed anything. Because no backup was made, the hub kept the 10 CKB, which is what the rules say for a miss with no backup.
- **12:18, the record cell.** ccc's default input search spends only cells with no data. After the first record, the hub's whole balance sits in its record cell, which carries 32 bytes. So the second write found "Insufficient CKB". Fixed: the writer searches for cells with the plain lock and at most 32 bytes of data, and passes that search to the fee step too. The circle timed out in drawing. Its four holds were cancelled by hand on the hub (`cancel_invoice`), every invoice is `Cancelled`, and no TLCs remained.
- **12:24, the harness.** After the on-call maker took the backup, the script waited for the payment but never let the members' devices step. The missed person's device never pinned the backup request to its backup key, so at the opening it had nothing to open. Everything else passed, including the money. The script now lets the devices run after the take and while waiting for the opening.

## Found on the way

- **The record write is cheap and quick enough.** It costs 7,740 shannons a write. Commit times were 9 to 27 s over three writes, against a drawing window that is hours long.
- **One rolling cell.** Each write spends the previous record cell and puts the change, with the new record as its data, into output 0. The hub never holds more than one cell, and an old record stays readable in its own transaction.
- **The harness hurries the hub's retries.** The script zeroes every row's next check time on each step. So in the 12:18 run the record writer retried about every 2 s instead of every 30 s. The real driver waits 30 s after a failed write and 10 s between checks of a sent one.
- **Not tested here:**
  - a record that's lost (dropped from the pool) and written again;
  - a record still pending when sealing would close.

  Both are covered by unit tests with a fake chain (`apps/backend/test/circles.test.ts`) and can't be forced on a public testnet.
