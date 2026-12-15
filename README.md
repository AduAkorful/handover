# Handover

**Secret exchanges where everyone gets something.** A group makes things for each other in
secret: each person makes one piece for one other person, seals it, and everything opens
together on a set date. Think of a gift draw, a writing exchange, or letters for someone's
farewell.

Two things usually go wrong with these. Somebody has to know who drew whom, and somebody
always forgets to send theirs. Handover deals with both:

- **The draw is hidden from everyone, including our server.** Each phone shuffles the hat
  once, as its owner joins, and learns only its own person. Nobody has to come back for
  the draw.
- **A missed piece gets made anyway.** Joining can ask for a small promise, such as
  20 CKB. Seal your piece on time and it comes back by itself. Miss, and it pays a backup
  maker the moment they deliver a piece for the person left waiting.

Built on [Fiber](https://github.com/nervosnetwork/fiber), CKB's payment channel network.

> **Status:** a working prototype, live at https://handover-circles.vercel.app on CKB testnet
> with test money only. Don't use it with real money.

## What you can do

| Circle | Who makes for whom |
|---|---|
| Creative exchange | each for the next person, in a hidden loop |
| Gift draw | the same, for gifts |
| Feedback round | the same, with names never shown |
| Letters for someone | everyone writes to one person |
| Make your own | your choice of the above |

Around a circle you can also chip in for a group gift, commission a maker if you can't make
your own piece, put makers on call for backups, keep what you received on a shared shelf,
send thank-you notes, and run the circle again. You can add a picture of yourself, which only
people in your circles can see.

[How circles work](docs/how-circles-work.md) explains all of it in plain words.

## How it works

1. **Promises are held, not collected.** Each promise is a Fiber hold invoice. The money is
   set aside on the way to the hub, and the hub either lets it go back or keeps it once
   sealing closes.
2. **The draw runs on the phones, as people join.** The list of seats has two locks: one key
   is in the invite link, the other is on the server. Each phone adds its own locked seat,
   shuffles and re-locks the whole list, and proves it changed nothing else. When sign-ups
   close, the server takes its lock off and the draw is fixed, with every phone closed. The
   next one to open the circle checks everyone's shuffle and takes the other lock off.
3. **The result is locked on CKB.** A 32-byte record of the finished draw is written to CKB
   testnet, so any member can check that it never changed.
4. **Pieces are sealed on the device.** They open only at the opening, when the hub releases
   its half of the key. It can't read a piece with that half.
5. **Backups are paid by delivery.** The maker's payment and the key to their piece depend on
   the same secret. Collecting the payment reveals the secret, so payment and delivery
   happen together and nobody has to approve them.

### What our server can see

| | Server |
|---|---|
| Who is in a circle, who sealed on time, and what each promise was | yes |
| Who drew whom | no |
| Request cards and pieces | no |

There are limits. If the server got the invite link, or worked together with one member, it
could trace the loop. If someone misses, the server learns their place in it, and the place
of the person left waiting once they're back. The shuffle's maths is new code that no expert
has reviewed. The rest are in [How circles work](docs/how-circles-work.md#what-we-can-and-cant-see).

### Fees

Circles are free. The hub takes 10% of paid work that gets delivered, which means
commissions and chip-in gifts. It takes nothing from a missed promise.

## Run it

You need Node 22.18 or newer.

```bash
npm ci
```

```bash
npm test
```

The tests use a stand-in for the Fiber node, so they need nothing else. There is no build
step.

### The app

The app needs three Fiber nodes on your computer, connected to CKB testnet.

1. Download [`fnn` v0.10.1](https://github.com/nervosnetwork/fiber/releases/tag/v0.10.1) and
   put the `fnn` program and its `config` folder in `infra/local/bin/`.
2. Create the nodes and start them:

   ```bash
   infra/local/fiber.sh init
   ```

   ```bash
   infra/local/fiber.sh start
   ```

3. Show their addresses, then send each one testnet CKB: at least 1,100 for `buyer`, 1,200
   for `hub` and 200 for `deliverer`.

   ```bash
   infra/local/fiber.sh info
   ```

4. Open the channels between them (once):

   ```bash
   node experiments/e1/e1.mjs setup
   ```

5. Start the app and open <http://localhost:8500>:

   ```bash
   npm run web:dev
   ```

Circles are kept between restarts; `npm run web:dev -- --fresh` starts over. The
[demo walkthrough](docs/demo-walkthrough.md) runs a whole circle with four people in four
tabs, and a test button skips ahead to the next date.

By default the dev server keeps the draw record off the chain. To write it to CKB testnet,
start it with `HAT=ckb-testnet` and a funded key in `apps/backend/data/ckb.key`.

## Tested on testnet

Each experiment is a script that ran against real Fiber testnet nodes. Its folder has the
code and the recorded results, including the failed runs.

| | Question | Result |
|---|---|---|
| [E1](experiments/e1/README.md) | Can one node hold a payment and pay it onward with the same secret, even across restarts? | Yes |
| [E5](experiments/e5/README.md) | Does a held payment come back when nothing is delivered? | Yes |
| [E6](experiments/e6/README.md) | Can several people fund one delivery? | Yes |
| [E7](experiments/e7/README.md) | Can an AI agent buy from a person, within spending limits? | Yes |
| [E9](experiments/e9/README.md) | Can a maker hand work on, with everyone paid in one step? | Yes |
| [E10](experiments/e10/README.md) | Does a whole circle work, with a missed piece and its record on CKB? | Yes |
| [E11](experiments/e11/README.md) | Does chipping in work, including when the goal isn't reached? | Yes |

## What's in here

| Folder | What it is |
|---|---|
| [`apps/web`](apps/web/README.md) | The web app: plain TypeScript, no framework |
| [`apps/backend`](apps/backend/README.md) | The hub: circles, payments and the HTTP API, on SQLite |
| `packages/crypto` | The draw, sealing and signatures, checked against an independent Python version |
| [`packages/client`](packages/client/README.md) | What each person's device does, including every check on the server |
| [`packages/agent`](packages/agent/README.md) | Lets an AI agent request and pay for work, with spending limits |
| `packages/fiber-rpc` | A typed client for the Fiber node |
| `experiments` | The testnet experiments above |
| `infra/local` | The script that runs the three local nodes |
| [`infra/render`](infra/render/README.md) | Runs the hub and its node on Render, with the pages on Vercel |

## Known limits

- The app is live on testnet (Vercel, with the hub on Render). A circle has been started on it
  and one full circle has been run on a local copy with scripted people, but no outside group
  has used it. It hasn't been checked in Safari or Firefox, and a phone has only been tried in
  the browser's phone-size view.
- After a failed payment, a Fiber node avoids that channel for up to about 13 hours. The hub
  clears this with a probe when it pays a direct peer (`experiments/e12`). A maker further
  away can still go unpaid: the hub gives up after three quick tries and the backer is refunded.
- The app's keys are stored unprotected in the browser.
- Everyone's app has to be open at some point during the draw, because each phone takes a turn.
- The code hasn't had a security audit.

## Licence

Handover is not open source. All rights are reserved: see [LICENSE](LICENSE).

The fonts, Gloock and Figtree, are under the SIL Open Font License. Their licence texts are
in [`apps/web/fonts`](apps/web/fonts).
