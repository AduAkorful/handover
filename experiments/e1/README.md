# E1 — same-hash hold and forward on one node

**Question:** can one fnn v0.10.1 node hold an incoming hold invoice on hash `H`, pay an outgoing invoice with the same `H`, learn the preimage from `get_payment`, and then settle the incoming invoice with it?

If yes, the hub is one node (Mode A). If no, the hub becomes two nodes (hub-in holds, hub-out pays).

## Setup

- Three local fnn v0.10.1 nodes on CKB testnet, from `infra/local/fiber.sh`: `buyer`, `hub`, `deliverer`.
- Channels: `buyer → hub` and `hub → deliverer`, 1,000 CKB each, opened by the first node. The accepting node adds 100 CKB of its own (fnn default).
- Funding needed onchain: buyer ≥ 1,100 CKB, hub ≥ 1,200 CKB, deliverer ≥ 200 CKB (channel funding, the 100 CKB auto-accept contribution, cell capacity and fees).

## Steps per cycle

1. Deliverer secret `P` (32 random bytes), `H = SHA-256(P)`.
2. Hub: `new_invoice` with `payment_hash: H`, `hash_algorithm: sha256` (hold invoice), 10 CKB.
3. Buyer: `send_payment`. Wait for the hub invoice to be `Received`.
4. Deliverer: `new_invoice` with `payment_preimage: P`, 9 CKB. Check its hash is `H`.
5. Hub: `send_payment` to the deliverer's invoice (**the E1 question**). Wait for `Success`; check `get_payment` returns `P`.
6. Hub: `settle_invoice(H, P)`. Wait for hub invoice `Paid`, buyer payment `Success` with `P`, deliverer invoice `Paid`.
7. Check no pending TLCs remain on any channel.

`--restart` also restarts the hub after step 3 and after step 5.

## Pass criterion

20/20 cycles pass, with and without restarts; preimage returned by `get_payment`; no stuck TLCs.

## Run

```bash
../../infra/local/fiber.sh start
node e1.mjs balances
node e1.mjs setup
node e1.mjs run 20
node e1.mjs run 20 --restart
```

Each cycle is appended to `results.jsonl`.

## Result (2026-12-07): **PASS**

One fnn v0.10.1 node can hold the buyer's payment on `H`, pay the deliverer on the same `H`, learn `P` from `get_payment`, and settle. **The hub is one node (Mode A).** The two-node hub and Mode A-lite are not needed.

| Run | Cycles | Passed | Notes |
|---|---|---|---|
| First check | 1 | 1 | |
| Run 1 | 20 | 19 | #1 failed only because `settle_invoice` returned "Invoice is already paid": fnn had settled first (finding 2). Money moved correctly. The script now treats this as success |
| `--no-settle` | 3 | 3 | `settle_invoice` never called; fnn settled by itself after ~8 s, ~60 s, ~60 s |
| Run 2 (clean) | 20 | **20** | |
| Run 3 (`--restart`, hub restarted twice per cycle) | 20 | **20** | Held invoice still `Received` after a restart; after the second restart fnn had already settled every time |
| Check after moving helpers to `experiments/lib` | 1 | 1 | |

- **Totals:** 65 cycles, 650 CKB paid by the buyer, 585 CKB received by the deliverer, 65 CKB kept by the hub. Channel balances match exactly. No pending TLCs after any cycle.
- **Timing (run 2, median):** 0.52 s from payment to `Received`; 0.52 s for the payout; **1.55 s** from the buyer's payment to fully settled. Local nodes on one machine, so real network latency will add to this.
- Raw data: `results.jsonl`.

## Findings

1. **Same-hash forward works on one node.** fnn keeps the incoming hold invoice and the outgoing payment on the same hash apart; `get_payment` on the hub returns the deliverer's preimage.
2. **fnn settles the held invoice by itself once it knows the preimage.** When the payout succeeds, the preimage is stored and a periodic task (it appears to run about every 60 s) settles any held invoice with that hash. Calling `settle_invoice` immediately just makes it faster. Consequences:
   - The backend must treat "Invoice is already paid" as success.
   - Rule I8 (settle a paid-out pledge immediately) is enforced by fnn itself as well: even if our backend is down, the buyer's payment settles within about a minute, including after a hub restart.
3. **A held invoice survives a hub restart.** It is still `Received` after the restart, and the payout and settle complete normally.
4. **`cancel_invoice` on a `Received` invoice** (read from the v0.10.1 source, not yet tested; that is E5): allowed unless the node already has the preimage. The RPC docs say only `Open` invoices can be cancelled; the code is broader. After a payout succeeds the preimage is stored, so fnn itself refuses a cancel then, which backs up rule I6. While the payout is still in flight the preimage isn't stored yet, so our own engine must still enforce I6.

## Not covered

- Multi-hop routes (buyer and deliverer were direct peers of the hub).
- Wrapped-BTC (UDT) channels; this used CKB channels only. E2 covers UDT.
- A deliverer offline at payout time, or a payout that fails: not tested.
- Restarting the buyer or deliverer nodes.
