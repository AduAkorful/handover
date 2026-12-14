# The hub on Render, the pages on Vercel

One paid Render service runs the hub: the backend and its Fiber node together, with their files on
an attached disk. Vercel serves the pages and passes `/api` on to it. Wallets in people's browsers
reach the node through the same Render address.

It can't run on Render's free plan. Free services have no disk and can be restarted at any time,
which would wipe the node's payment records.

| File | What it does |
|---|---|
| [`render.yaml`](../../render.yaml) | The service, its disk and its settings |
| `build.sh` | Installs the packages and Fiber node v0.10.1, checked against its published checksum |
| `start.sh` | Starts both, and stops both if either stops, so Render starts them again together |

Listed on 2026-12-13 at $7 a month for the service and $0.25 per GB a month for the 5 GB disk.

## Setting it up

1. **Push the repo to GitHub.** It can be private. Render and Vercel both deploy from it.
2. **Render:** New → Blueprint, and pick the repo. It asks for `SITE`: the address the app will have
   on Vercel, like `https://handover.vercel.app/`. If you don't know it yet, leave it empty: links
   then use the address the Vercel build was made with.
3. **Fund two testnet addresses** from the [CKB faucet](https://faucet.nervos.org). Both are in
   the service's first log lines:
   - `address`, under `hub`: the node's. It pays for wallets' payment connections and backups.
   - `draw records go to CKB testnet`: needs about 100 CKB before a draw can be recorded.
4. **Check it:** `https://<name>.onrender.com/hub` should show a `node` address ending in
   `/tcp/443/wss/p2p/…`.
5. **Vercel:** import the same repo and set `HUB_API=https://<name>.onrender.com` for Production and
   Preview. The build asks the hub first and stops if people couldn't join through it.
6. **Try a link:** start a circle on the Vercel address and open its link on a phone, off your wifi.

## Looking after it

- **Never change `FIBER_SECRET_KEY_PASSWORD`.** The node can't read its key without it.
- **Never restore a disk snapshot while payments are open.** It puts the node's records back to an
  earlier day, and using old records can cost the hub the money in its connections.
- **Never run a second copy with the same disk files.** Two nodes with one set of records can lose money.
- **A push to `handover-build` deploys.** Vercel deploys on every push. Render skips pushes that only
  touch the pages, docs, experiments or Markdown files. Any other push closes the hub for a minute or
  so while it restarts, so pick a quiet moment.
- Deleting the service or its disk deletes every circle, piece and key on it, with no way back.

## Running it here

```bash
infra/render/build.sh
```

```bash
DATA=/tmp/hub FIBER_SECRET_KEY_PASSWORD=test PORT=8610 HOST=127.0.0.1 HUB_NODE_AT=/ip4/127.0.0.1/tcp/8610/ws infra/render/start.sh
```

Set `P2P_PORT` and `RPC_PORT` if 8228 and 8227 are taken.

## What was checked

On this computer, from a clean copy of the repo: the build and start commands; refusing to start
without the disk or the password, and refusing a node download with the wrong checksum; another
Fiber node connecting through the public port, and the node's RPC not being reachable there; the
same keys and circles after a restart; a crash of either part stopping both; a circle created
on the Vercel build and joined from its link as someone else. The two used about 170 MB of memory
with nobody connected.

Not checked: Render and Vercel themselves, memory with many people connected, and 10 MB files
through Vercel.
