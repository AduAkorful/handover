# E6 — pooled requests on testnet

**Question:** does one delivery pay out and settle many hold invoices on the same hub, each on its own payment hash, and can every backer open the file? File 28 §4 listed "settling many invoices in a batch" as untested.

## Setup

The same three local fnn v0.10.1 testnet nodes as E1 and E5 (`infra/local/fiber.sh`): buyer (8340), hub (8341), deliverer (8342). The script runs the real backend (engine, driver, API) in-process with a fresh database, and the client package as each device would. Every backer pays from the buyer node with its own keys; every pledge is 10 CKB and the goal is 10 CKB × backers.

```bash
node --disable-warning=ExperimentalWarning experiments/e6/e6.ts 3    # 3 backers
node --disable-warning=ExperimentalWarning experiments/e6/e6.ts 10   # 10 backers
```

Each run is appended to `results.jsonl`; console output is in `run.log` (3) and `run10.log` (10).

**Passes if:** the pool ends `DELIVERED` with every pledge settled, every hub invoice is `Paid`, and every backer verifies the deliverer's signature, unwraps the content key with its own secret and opens the file.

## Results (2026-12-08)

| Backers | Result | Delivery → last settle | Buyer charged |
|---|---|---|---|
| 3 | PASS | 1.6 s | 30 CKB |
| 10 | PASS | 2.3 s | 100 CKB |

- Payouts ran in parallel (the driver takes up to 50 pledges per tick). No retries and no driver errors.
- Every backer took the secret from its own node (`preimageFrom: wallet`) and every receipt verified.
- The holds the buyer node granted varied a lot, from about 13 h to 13 days for the same requested minimum (about 5 h here). Once a pool is funded its deadline is set by the shortest hold, so one backer's short hold can shorten the deliverer's window. With a 10-minute window it made no difference here.

Not covered: more than one buyer node (all pledges came over one channel, so up to 10 TLCs in flight on it), and the 100-backer limit.
