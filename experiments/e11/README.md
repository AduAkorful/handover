# E11: chip in for a group gift, on testnet

**Question:** does chip in work with real money (deliverables/29 §4.9.3)? Writers' pledges should be real holds, and the maker should be paid on delivery, less the 10% fee. The person the circle is for should open the gift with the letters, and only at the opening. A chip in that misses its goal should give everyone's money back when sealing closes.

## Setup

The same three local fnn v0.10.1 testnet nodes as E1 to E10 (`infra/local/fiber.sh`):

| Node | Plays |
|---|---|
| 8341 | the hub, with the real backend (engine, circle service, both drivers, API) in-process and a fresh database |
| 8340 | dami and kwame (the people the circles are for) and both makers |
| 8342 | the writers, who chip in: mika (host) and ana in circle A, ola (host) and ben in circle B |

- Each member is a real `Member` client (`packages/client`), and each maker is a real `Deliverer`. Pledges are paid from 8342 through `fiberNodePayer`.
- **Circle A:** letters for dami, with no promise. Chip in toward an illustration from maker lina, whose offer needs 8 CKB and takes a day.
- **Circle B:** letters for kwame. Chip in toward maker tobi's 8 CKB offer, with only 3 CKB pledged.
- Letters circles have no draw, so nothing is written to CKB in this run.

```bash
node --disable-warning=ExperimentalWarning experiments/e11/e11.ts
```

The circles' dates (sign-ups, sealing, the opening) are days apart by rule, so the script moves the circles' clock. Fiber runs in real time: every hold, payout and cancel is real.

Each run is appended to `results.jsonl`. Console output is kept per run: `run-1.log` to `run-3.log` for the failures, `run.log` for the pass.

## What happens

1. The host of circle A starts a chip in with lina's offer and a note: "Dami at the lake, in ink". The note is sealed under the circle key.
2. mika pledges 5 CKB and ana 3 CKB. Both are held on the hub, and the pool is funded.
3. lina tries to deliver before sign-ups close. Her app refuses, because the opening key doesn't exist yet. It refuses before making any payout invoice.
4. In circle B, ben pledges 3 CKB toward 8.
5. Sign-ups close and the opening keys are made. lina delivers, with dami's wrapped key `W_h` and her signature over it. The hub pays her on delivery from both holds.
6. The writers open the gift (they paid for it). dami's app can't open anything yet.
7. mika and ana seal their letters. Sealing closes. Circle B's pool missed its goal, so it ends and ben's 3 CKB comes back.
8. The opening: dami's app checks lina's signature against dami's own key and the opening key. It then opens the two letters and the gift.

**Passes if:**
- the note opens for members, the pool isn't on lina's page, and the hub's copy doesn't contain the note;
- both holds are `Received` while funding;
- once funded, the delivery deadline is exactly an hour before the opening;
- the early delivery is refused, with no payout invoice made;
- both pledges are `SETTLED`, paid 4.5 and 2.7 CKB, with the maker's payments `Success` and the hub's invoices `Paid`;
- the writers open the gift on delivery, and dami's app refuses before the opening;
- circle B ends `GOAL_MISSED`, ben's pledge is `RELEASED`, his invoice is `Cancelled` and stays so, and his payment is `Failed`;
- dami opens both letters and the gift, from lina;
- no live TLCs remain on any of the three hashes;
- balances: 8342 −8 CKB, 8340 +7.2 CKB, hub +0.8 CKB.

## Results (2026-12-08, times UTC)

| Run | Result |
|---|---|
| 14:58:02 | FAIL: a script error (a variable hid a function) before anything was paid |
| 14:58:06 | FAIL in the script: it read circle B's invoice before the hub had cancelled it; every other check passed |
| 14:59:28 | FAIL in the script, the same way, now with a status trace showing it |
| 15:00:13 | **PASS** |

**The passing run:**

| Step | Time |
|---|---|
| two pledges held, pool funded | 1.09 s |
| delivery → maker paid from both holds | 2.09 s |
| sealing closes → circle B's pledge back (`Cancelled`) | 2.03 s |

- The note opened for members. It wasn't on lina's page, and the hub's copy was sealed.
- Once funded, the delivery deadline was exactly the opening less an hour.
- lina's early delivery was refused before any payout invoice was made.
- **Payouts:**
  - mika's 5 CKB paid 4.5 CKB, and ana's 3 CKB paid 2.7 CKB;
  - both of lina's payments `Success`, and both hub invoices `Paid`;
  - the writers opened "an ink drawing of Dami at the lake" as soon as it arrived;
  - dami's app refused to open before the opening.
- **Circle B:** it ended `GOAL_MISSED`. ben's pledge was `RELEASED`, his invoice stayed `Cancelled` for the 3 s watched, and his payment `Failed`, so his 3 CKB came back.
- **dami opened:** "The lake, 2019" from mika, "Your laugh" from ana, and the gift from lina.
- **Money,** from channel balances:

  | | Change |
  |---|---|
  | 8342 (the writers) | −8 CKB |
  | 8340 (the maker) | +7.2 CKB |
  | the hub | +0.8 CKB |

  That is the 10% fee on paid work delivered (§7), and nothing else. Circle B's 3 CKB came back whole. Every shannon is accounted for.
- No live TLCs remained on the three hashes.

**Failures on the way:**
- **14:58:02.** The script named a local variable `letters`, which hid the function of the same name. It failed before any circle was made.
- **14:58:06 and 14:59:28.** The script waited for "every pledge in circle B released" by reading the public pool view. That view lists only pledges that count toward the goal. Once ben's pledge started coming back the list was empty, so the wait ended at once, before the hub had cancelled the hold. The script then read the invoice as `Received`.
  - The hub was right both times. Its log shows it read `Cancelled` from fnn before marking the pledge `RELEASED`, and both invoices read `Cancelled` afterwards with no TLC left.
  - Fixed: the script waits on the pledge's own state in the hub's database, as e10 does for promises.
  - A separate probe (three 1 CKB holds paid, then cancelled, with status polled every 20 ms) showed fnn goes straight to `Cancelled` and never back.
  - Each of these runs also delivered circle A in full: 8 CKB in, 7.2 CKB to the maker, 0.8 CKB to the hub.

## Found on the way

- **The public pool view hides pledges that are coming back.** That's right for the pool page. But anything watching a pool should read the pledge itself, never infer "all released" from an empty list. The web app's chip-in screen will need the same care.
- **The fee shows on the hub's channels.** In e10 the hub earned nothing from a miss; here it kept exactly 10% of a delivered gift. Across the four runs, the three that delivered took 2.4 CKB in fees, and the probe moved nothing.
- **Not tested here:**
  - a gift not delivered by the opening less an hour, which the engine releases as for any pool;
  - a writer leaving the pool before it's funded.

  Both are ordinary pool paths. The engine's unit tests cover them, and E6 ran pools on testnet.
