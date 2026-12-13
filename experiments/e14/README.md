# E14: being paid into a wallet in the page

**Question.** Can someone who has only just connected a wallet be paid?

**Answer.** Yes, on testnet. The hub puts the amount they're owed into their connection first. It
takes a few minutes, and again for each payment once the room is used.

Run by hand on 2026-12-12 in the desktop app's built-in Chromium, against the local hub (fnn
v0.10.1), with the test wallet. Amounts were read from the hub's node and from CKB.

## Results

| Step | Result |
|---|---|
| New maker, nothing added, 40 CKB job | Deliver refused until there was room |
| Get ready to be paid | About 1 min. The hub put in exactly the 36 CKB owed |
| Deliver | Paid on the first attempt, in under 4 s |
| Second job, page **closed while connecting** | Finished about 1.5 min after reopening, then paid |
| Missed promise of 10 CKB owed to a circle member | Ready in about 3 min, paid by itself about 35 s later |
| Disconnect with three connections | Closed in about 1 min. 363 CKB had gone in and 445 came back: all of it plus the 82 earned, less under 0.001 |
| Ordinary Add money (20, then 5 CKB) | Works; the hub added nothing beyond the usual 100 |

## Fixed along the way

- The backend answered each connection twice. The second answer was refused, so it did no harm.
- "On its way to you" stayed on screen after the money had arrived.
- Connect wallet vanished once connected, with Disconnect only in Settings. A Wallet button now
  stays at the top, and Disconnect is in it and on the Money page.

## Limits

- **One connection per payment** once the room is used: about 100 CKB more locked on each side,
  until the maker spends some or disconnects.
- **The hub's money is limited**: 1,000 CKB a connection and 10,000 in all. When it can't cover
  someone, they're told before anything moves.
- Room stays tied up if the request is then declined.
- **The page has to be open** to be paid, or for money to come back. Otherwise it waits.
- Not tried live: a group pot, handed-on work, pooled gifts, the hub running short, JoyID.
