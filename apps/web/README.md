# Handover web app

Sealed circles in the **Wax** design: a deep wine ground, blush paper cards, Gloock for
headlines, Figtree for text and seal red for the things that are yours. The picture in
the middle of every circle shows where it is. In a loop, everyone is a parcel on a red
thread round a red seal: dashed boxes fill as people join, "?" slips circle a hat during
the draw, only your own stretch of thread shows while pieces are made, and all of it is
drawn when everything opens. In a letters circle, envelopes sit round a gold seal with
the person's name. The opening date is postmarked round the seal.

The older pay-on-delivery screens (a maker's page, asking, paying, receipts) still work
and sit under **Makers**.

## Rules for the screens

- **Plain words.** The main screens never say escrow, invoice, hold, preimage, node,
  keys, hash or signature ("Connect wallet" is the one exception). People "put down a promise", "seal" a piece and
  "break the seal". The technical words appear only under **Advanced**: on
  the circle page's "How the secret is kept", and under a step error.
- **No framework and no build step.** Pages are TypeScript that build DOM nodes with
  `h()`. Nothing uses `innerHTML`; names and pieces go in as text nodes.
- **All protocol work is in `packages/client`** (`Member`, `Deliverer`, `Buyer`). The app
  calls it and shows the result. Every check on what the hub sends happens there.
- **Polling.** Every circle on this device ticks every 5 s while the app is open, on any
  page. No circle waits for it: people shuffle as they join, and whatever is left (checking the
  draw, putting up a notice for a missing piece) is done by whoever opens the app next.

## Run it

```bash
npm run web:dev
```

Then open http://localhost:8500/. This needs the three local testnet Fiber nodes
running: buyer 8340, hub 8341 and deliverer 8342. The dev server:

- runs the backend in-process. Circles, maker accounts and the test clock are kept in
  `/tmp/handover-web-<port>` between restarts; `npm run web:dev -- --fresh` starts over.
  `PORT=8600` runs a second, separate one;
- passes `/rpc/buyer` to 8340 and `/rpc/deliverer` to 8342, so each browser profile pays
  from the test nodes until it connects a wallet;
- bundles `vendor/ckb.ts` (CKB and JoyID) and `vendor/curves.ts` (the draw's maths) with esbuild, and serves Fiber's browser package as it is;
- sends test CKB from the app's own testnet wallet (`POST /dev/money`), for the test wallet and JoyID;
- sets the isolation headers Fiber needs in the browser on every page except `approve.html`;
- keeps a **test clock** for circles. A circle's dates are days apart by rule, so
  `POST /dev/clock {to}` moves the circles' clock forward (never back). The dark test
  bar at the top of a circle page has the button for this: "Skip ahead: sealing closes"
  and so on. Fiber and the request driver still run on real time.

### Putting it on Vercel

Vercel hosts the pages. It can't host the hub's server, which keeps its files on disk, works around
the clock and needs its Fiber node beside it. That goes on Render first:
[`infra/render`](../../infra/render/README.md) has the steps for both.

Deploy on Vercel as **Production**: preview addresses can ask visitors to sign in to Vercel, so links
always use the project's main address. With a custom domain, set `SITE=https://<your domain>/` on both.

The build asks the hub a question first and stops if it isn't answering, has no node address, or
gives one a page on https can't use. So if it deployed, the hub was reachable then. The hub has to
stay up after that, and each browser keeps its place in a circle under the address it joined at:
settle on the domain before inviting people.

`HUB_API=http://127.0.0.1:8501/api SITE=http://localhost:8600/ npm run web:build` builds it here
against the dev server.

Built files are named after their contents, so browsers keep them for good and fetch only what changed.
Fiber's program, which its package carries as text inside a script, becomes a file of its own: about
5.5 MB to download instead of 7. The build stops if a new version of the package is laid out differently.

### Letting a phone or a friend open an invite link

Links made on this computer start with `localhost`, which nothing else can open. With the dev
server running, this gives the app a public https address until you press Ctrl+C:

```bash
node apps/web/dev/share.ts
```

Every link and QR code in the app uses that address while it's up. What's behind it is a second
server (`PORT` + 1) with only the pages, the API and the hub's node for wallets: the test nodes,
test money and test clock aren't reachable from outside. The tunnel company can see the traffic, so
use it for trying things out.
The address changes each time, and now and then while it's up. Earlier links then stop working,
and so does a visitor's place in a circle, because their browser keeps it under the old address.
A circle people will really finish needs a fixed address.

`http://shared.localhost:8501` is that same outside view, on this computer.

### Four people on one computer

Each origin has its own storage, so these are four separate people in one browser:

| Origin | Used as |
|---|---|
| `http://localhost:8500` | ama (host) |
| `http://kofi.localhost:8500` | kofi |
| `http://mika.localhost:8500` | mika |
| `http://juno.localhost:8500` | juno |

To reset one, open `/apps/web/dev/harness.html` on that origin (no app page open, or the
delete waits), clear localStorage except `handover.wallet` and `handover.name`, and run
`indexedDB.deleteDatabase('handover')`.

## Pages

| Address | What it is |
|---|---|
| `#/` | Your circles: the next thing waiting on you, invitations, every circle with its ring, templates. With no circles yet, a short welcome |
| `#/new`, `#/new/:template` | Start a circle from a template (exchange, gifts, feedback, letters, own), with a live ring and a plain summary of the rules |
| `#/new/invite/:cid` | The invite link to share, and the honoree's own link for letters |
| `#/c/:code/:key` | Join from an invite: the rules, the promise (less with a record), your name and request card |
| `#/c/:code/for/:honoreeCode` | The honoree's link for a letters circle |
| `#/circle/:cid` | One circle through all its stages: sign-ups, draw, making and sealing, sealing closed, opening, after. Below the ring: people, settings, how the secret is kept, and the extras |
| `#/money` | What's ready, what's set aside in promises and when each comes back, history, your record |
| `#/makers` | On-call makers and the maker account: offers (for one person, or for a group to chip in on), backups to make, requests, deliver or decline |
| `#/proof`, `#/proof/…` | Check a proof that someone finished a piece on time, from a link or a file |
| `#/settings` | Your picture and name in circles, your wallet, and a backup of this device |
| `#/@handle`, `#/@handle/ask/:offer`, `#/r/:id`, `#/receipt/:id`, `#/requests` | The pay-on-delivery request screens |

The circle page's extras (in `circle-extras.ts`): the promise, chip in, commission your
piece, backups waiting for a maker, makers on call, the shelf, thank-you notes, the pot,
run it again, letters from a circle, birthdays, and leave or cancel.

## The wallet

**Connect wallet** is the same for everyone, and nobody types an address. Behind it, `src/wallet.ts`
runs a Fiber node inside the page, with one connection to the hub.

- **JoyID** (or, on this computer, a test wallet) sends one ordinary CKB transfer to the page. The
  page opens the connection itself. Disconnect closes it and sends everything back.
- Signing in to JoyID goes there and back in the same tab. JoyID answers a payment only to a
  popup, which an isolated page can't hear, so approval has its own page, `approve.html`.
- Adding 50 CKB takes 212: 100 stays locked in the connection, 62 covers the change and fees. Both
  come back on Disconnect. Each later top-up locks another 100.
- **Being paid** takes room on the hub's side of the connection, and a new wallet has none. When
  someone is owed more than their wallet can take in, the Makers page and the circle show **Get
  ready to be paid** (`payReady` in `pages/connect.ts`). It opens a connection with nothing in it
  of theirs to spend, and the hub puts in exactly what they're owed
  (`apps/backend/src/rooms.ts`). Delivering waits until there's room, because a payment that
  fails three times refunds the buyer.
- The wallet runs only while Handover is open, in one tab; other tabs ask that one.
- A Wallet button stays in the header once connected, with Disconnect in it.
- Its keys stay in this browser and out of backups, because two copies running would lose money.

What was tried and what happened: `experiments/e13`, and `experiments/e14` for being paid.

## Files

- `approve.html`, `src/approve.ts`: where a JoyID payment is approved.
- `src/wallet.ts`, `src/pages/connect.ts`: the wallet, and its button, card and Settings section.
- `logo.svg`: the wax seal.
- `index.html`, `src/styles.css`: the shell and the whole look.
- `fonts/`: Gloock and Figtree (Latin and extended Latin), served by the app itself, with
  their SIL Open Font Licence texts. Keep those files next to the fonts. Other scripts fall
  back to the system font.
- `src/main.ts`: hash router, header and tab bar, test bar, view transitions (with a
  300 ms fallback, since a background tab may not get a frame).
- `src/dom.ts`: DOM and formatting helpers (`h`, `field`, `ckb`, `dayTime`, `plural`).
- `src/env.ts`: the API, the key store, the payer and your name.
- `src/circles.ts`: this device's circles. Loads them, ticks them every 5 s, keeps the
  last view and the last step error of each, and tells the open page when one changes.
  Also the templates and the plain labels for every setting.
- `src/ring.ts`: what the circle pictures share. `liveRing` keeps one sized to its box;
  `cardPicture` is the still one on cards. The drawings are SVG built with
  `createElementNS`: `src/parcels.ts` (loops, and a shelf of made things for each
  template) and `src/letters.ts` (envelopes, and the big seal both use).
- `src/share.ts`, `src/qr.ts`: the invite card with its QR code, made on the device.
- `src/theme.ts`: light and dark, switched by the moon or sun button in the header.
- `src/envelope.ts`: file name and type wrapped around a piece.
- `src/pages/`:
  - `home.ts`, `start.ts`, `join.ts`;
  - `circle.ts` (the stages, the step strip and the panel for each stage),
    `circle-extras.ts` (everything below the ring), `pieces.ts` (sealing form, envelope
    with its hint, an opened piece);
  - `money.ts`, `settings.ts`, `studio.ts` (Makers), `buyer.ts` (requests).
- `dev/`: the dev server and a plain test harness.

## Checked so far

In the app's built-in Chromium on 2026-12-08, against the three local testnet nodes, with
four profiles:

- ama started a creative exchange; kofi, mika and juno joined from the link.
- The draw ran across the four browsers and every ring showed "your person".
- ama sealed with a hint; juno saw her request card and the hint envelope; juno and kofi
  sealed; mika missed.
- At sealing close the backup notice appeared for the others (not for the person waiting,
  whose own card would give it away). kofi took it from Makers and delivered it.
- At the opening, ama broke her seal. juno opened hers: the ring named ama as her giver.
  juno thanked ama (the note shows for ama) and put the piece on her shelf.
- Run it again made a new circle and showed its invite page.

On 2026-12-12:

- The letters demo with chip in, in four profiles: the honoree's page showed no names and
  nothing about the gift before the opening; the maker was paid 9 of the 10 CKB (the fee
  is 10%); the writers could see the gift once it was made; juno broke the seal and read
  both letters and the gift.
- Every main screen, and a four-person loop with no promise from start to opening, in
  headless Chromium at 1180 and 390 px wide. Nothing overflowed at phone width. Dark was
  checked on home, templates, setup, Money and an opened loop.
- A chip-in shows in the total a few seconds after paying, without a reload.

Later on 2026-12-12, in the built-in Chromium with five profiles and the testnet nodes,
where node balances were compared before and after:

- A 10 CKB and a 50 CKB promise, missed, each paying a backup maker in full on delivery.
- A circle with no promise: juno missed, mika was told nothing had arrived, ama stepped in
  and made one, and mika opened it with everything else.
- Commissioning your piece, the shelf, thank-you notes, a second round joined with a record
  at half the promise, proofs (a real one passes; edited, cut-off and wrong-hub ones don't),
  birthdays, and letters started from inside a circle.
- A letters circle with a gift chipped in for by two people, made and opened.
- A first promise that fails to pay: the seat is kept and the circle page finishes it.
- Phone width in light and dark. Nothing overflowed.

Bugs found on the first run and fixed: the panel not updating while a request card or hint
arrived; a host seeing their own backup notice; the Makers inbox failing on backups;
"Due in" using the real clock; invoice expiry measured against the test clock; a failing
tick freezing the circle view; raw errors leaking technical words into the main screen;
breaking the seal failing after a released backup; the ring caption overlapping a seat;
and the page not updating in a background tab.

On 2026-12-13, with the join-time draw:

- Three people joined and every tab was closed. The draw was fixed on its own. One person never
  sealed, the person waiting was away, and the third one's app put up the notice and they stepped
  in. All three then opened what was made for them. Draw records were kept offchain in this run,
  and no promises were put down.
- The same again with 10 CKB promises on the test nodes and records on CKB testnet. With every tab
  closed, the record was confirmed 13 s after sign-ups closed, and a CKB node the app doesn't use
  returned the same 32 bytes ([transaction](https://testnet.explorer.nervos.org/transaction/0x290bbbeb50a8c5e1ee14da8558dbe85699db0a33b5c844c0f5430b29d6fe03e9)).
  With every tab closed at sealing too, two promises came back and the third was kept. It paid all
  10 CKB to the backup maker on delivery. The person waiting first came back after the opening and
  still got their piece.
- A circle of 50, with one member in the browser and the rest from a script: joining took 1.6 s.
  With the record on CKB the draw took about 30 s to lock, then that member's person showed 6 s later.
- Found and fixed: after a first check that took over half a second, the ring could stay without
  "your person" until the page was reopened; and in a big circle the page still showed sign-ups as
  open while it checked.

## Not yet checked

- Collecting a group pot, and a pooled gift, with a connected wallet.
- Approving a payment in JoyID (signing in works; the approval needs a person's passkey).
- A wallet left closed for days, past a promise's expiry.
- Paying an Add money code from another wallet.
- In the browser, a funded gift that's never made (a test covers it: every pledge comes back).
- A real phone, Safari and Firefox. No phone has scanned the QR code yet. Joining has been
  checked through the outside view on this computer, at phone size, and on the Vercel build
  served by its own routing rules. It is deployed to Vercel now, but nobody has joined from a
  phone there. Large files (up to 10 MB) pass through Vercel on their way to the hub, and that
  size hasn't been tried there.
- The opening animations with the window in front (the checks ran in a background pane,
  which skips animation frames).

## Known gaps

- **Circles started before 2026-12-13 still use the older draw**, where each member's app has to take
  its turn within 24 hours of sign-ups closing or they're dropped; if it's the host, the circle ends.
- **The first person back in a big circle waits for the checks**: about 5 seconds of work at 50 people,
  on the page's main thread in short pieces. Not tried on a phone.
- **Joining slows the hub in a big circle**: it checks each shuffle itself, 0.7 s at 50 people, and
  answers nobody else meanwhile.
- **Payouts to makers who aren't the hub's direct peers.** After a failed payment fnn avoids
  that channel for up to about 13 hours. The hub clears this with a probe for a direct peer
  (`experiments/e12`); for anyone further away it gives up after three quick tries.
- After a lot of skipping ahead, chip-ins and commissions are refused: payments run on real
  time, so the circle's dates end up too far off. Start the dev server with `--fresh`.
- **Getting ready to be paid is slow and repeats.** Once a payment has used up the room, the next
  one needs another connection: two to four minutes and about 100 CKB more locked on each side,
  until the maker spends some or disconnects (`experiments/e14`).
- **Clearing the browser's data loses the money in a connected wallet.** There is no recovery yet.
- A promise must fit in one top-up: two of 50 and 20 can't make one of 60.
- The wallet works on testnet only, and only with this hub.
- Only you and whoever made yours are named in an opened loop. Your device learns who made
  yours, never the rest of the loop.
- Keys are stored unprotected in IndexedDB (passkey protection is planned).
