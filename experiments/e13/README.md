# E13: a Fiber wallet inside the page

**Question.** Can one Connect wallet button replace running a Fiber node, and what happens to the
money when Handover is closed midway?

**Answer.** Yes for promises, on testnet. A Fiber node in the page took money in, held a promise,
got it back and returned everything. Closing the page lost no money in any case tried. JoyID's
payment approval is untested.

Run by hand on 2026-12-12 in the desktop app's built-in Chromium, with `@nervosnetwork/fiber-js`
0.10.1 against the local hub (fnn v0.10.1). Amounts were read from the hub's node and from CKB.

## Results

| Step | Result |
|---|---|
| Connect the test wallet | No typing, no addresses |
| Add 50 CKB | Transfer about 30 s, connection about 100 s |
| Join a circle with a 10 CKB promise | 3 s; held at the hub |
| Host cancels, page open | All 50 CKB back within 27 s |
| Host cancels, **page closed** | The return waits. 50 CKB back 12 s after reopening |
| Close **while the transfer is sent** | Found a bug: the money arrived unnoticed. Fixed, and the money was used |
| Close **while the connection is agreed** | Both sides drop it; the wallet starts again |
| Close **at the signing stage** | Finished by itself after reopening |
| Two tabs, close the first | The second took over in 8 s |
| Disconnect, **close midway** | Finished after reopening. 394 CKB went out and 394 came back, less under 0.001 |
| Sign in with JoyID | Worked in the founder's own Chrome |
| Approve a payment with JoyID | **Not tested.** The approval page is ready up to JoyID's window |

## Fixed along the way

- The hub refused anything under 100 CKB, and the page waited forever. The hub now takes small
  amounts, and a stalled attempt is dropped after a minute.
- "Ready" showed before the hub was back on the line, so paying straight after opening failed.
  Payments now wait; opening takes 10 to 15 s.
- JoyID sends a signed payment only to a popup, never back by redirect.
- A top-up is written down before it's sent.
- Disconnect was blocked by promises that had already come back.

## Limits

- **Receiving.** A new wallet can be paid nothing until it has spent. Solved after this run: the
  hub now puts money in for someone who's owed (`experiments/e14`).
- **Cost.** About 162 CKB on top of the amount, returned on Disconnect. The hub locks 100 per
  connection too.
- **Closed for days** is untested. If a promise expires while the page is closed, either side may
  close the connection onchain.
- **Lost browser data is lost money.** There is no recovery.
- Not tried: phones, Safari, Firefox.
