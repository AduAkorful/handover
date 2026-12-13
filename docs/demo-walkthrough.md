# Demo walkthrough: four people on one computer

How to run both demos from the spec (§1) in the web app, with four browser profiles and
the test clock. Both demos have been walked through end to end in the app's built-in
browser.

## Before you start

1. Start the three local testnet Fiber nodes: buyer 8340, hub 8341, deliverer 8342.
2. Start the app:

   ```bash
   npm run web:dev
   ```

   Circles and the test clock are kept between restarts. To begin again with empty data:

   ```bash
   npm run web:dev -- --fresh
   ```

3. Open four tabs, one per person. Each origin keeps its own storage, so they behave like
   four phones:

   | Person | Address |
   |---|---|
   | ama | http://localhost:8500 |
   | kofi | http://kofi.localhost:8500 |
   | mika | http://mika.localhost:8500 |
   | juno | http://juno.localhost:8500 |

4. Keep every promise well under what the hub's channel to the maker holds (about 460 CKB on
   the test nodes), since backup payouts come out of it.

The dark bar at the top is for testing only. On a circle page it has a button that moves
the circles' clock to the next stage ("Skip ahead: …"). Only the circles' clock moves;
payments still run on real time.

Every tab checks for news every 5 seconds. Only the person acting needs their tab open: the
draw needs nobody.

## Demo 1: a creative exchange with a backup

1. **ama** opens **Start a circle → Creative exchange**. Name it "Lanternfall Winter
   Exchange", set the promise to **20** (or a custom amount under 20), and add a request
   card. Create it, then copy the invite link.
2. **kofi, mika and juno** each open the link in their own tab, pick a name, fill in a
   request card and join. Each puts down the promise. The ring fills a seat for each one.
3. On ama's circle page, press **Skip ahead: sign-ups close**. The draw is
   already done, so the ring soon shows only your own line: "your person". To make the point,
   close the other three tabs first and open them again after.
   Under "How the secret is kept", **Check the hat** confirms the locked hat and its record.
4. Everyone except **mika** makes a piece and seals it. ama can add a hint to the envelope.
   Each person sees "Something's waiting for you" as soon as their piece arrives.
5. Press **Skip ahead: sealing closes**. The sealed promises come back by themselves. mika's
   is kept, and a backup card appears for the others, with no name on it. The person left
   waiting doesn't see it.
6. **kofi** takes the backup card, opens **Makers**, makes the piece and delivers it. kofi
   is paid from mika's promise as it's delivered.
7. Press **Skip ahead: opens**. Each person presses **Break the seal**. Pieces open,
   names appear, and the ring draws the whole loop.
8. After the opening: say thank you to whoever made yours, put it on the shelf, and as ama
   press **Run it again**.

## Demo 2: letters for someone, with chip in

Here **juno** is the person the letters are for, **ama** and **kofi** write, and **mika**
is the maker of the group gift.

1. **mika** opens **Makers**, sets up a maker account and adds an offer. Tick **For a
   group: several people chip in**, set the smallest share (for example 5 CKB) and the goal
   (for example 10 CKB), and pick how long delivery takes. Chipping in closes early enough
   for the maker to deliver before the opening. If that would leave less than an hour to
   chip in, the app says so and asks for a quicker maker.
2. **ama** opens **Start a circle → Letters for someone**, sets "Who is it for?" to
   `juno`, and creates it. The invite page has two tabs, each with its link and QR
   code: **The writers** and **Only juno**.
3. **juno** opens the second link and joins. **kofi** joins from the writers' link.
4. On ama's circle page, under **Chip in for a gift**, ama enters `mika`, presses **See their offers**, picks the group offer, writes a note for the circle and starts the chip
   in.
5. **ama** and **kofi** each chip in. When the goal is reached, the gift is funded.
6. Press **Skip ahead: sign-ups close**. **mika** delivers the gift from Makers and is
   paid as it's delivered, less the 10% fee. ama and kofi, who chipped in, can see it
   straight away; juno can't.
7. ama and kofi write their letters and seal them.
8. Press **Skip ahead: opens**. **juno** breaks the seal and opens both letters
   and the gift together.

## Notes

- **Demo 2 passed in the browser on 2026-12-12.** Watch for the clock: the circle's dates
  follow the test clock, while payments, holds and the request driver use real time. Start from a freshly started dev server: after a lot of skipping
  ahead, chip-ins are refused as too late.
- mika's Makers inbox shows ama's note with the gift. The note is sealed to mika and to
  the circle, so the server can't read it.
- To reset one person, see "Four people on one computer" in `apps/web/README.md`.
