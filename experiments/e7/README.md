# E7: an AI agent buys from a person on testnet, through MCP

**Question:** can an agent, through the MCP server alone, ask a person for work, pay from its own wallet within the limits its operator set, and get a verified file the moment the person is paid?

## Setup

The same three local fnn v0.10.1 testnet nodes as E1, E5 and E6 (`infra/local/fiber.sh`): buyer (8340), hub (8341) and deliverer (8342).

- The real backend (engine, driver, API) runs in-process with a fresh database.
- The MCP server (`packages/agent/src/main.ts`) runs as a separate process. It is configured only through environment variables, and its wallet is the buyer node.
- The limits are 20 CKB per request, 40 CKB a day, 40 CKB in total, and at most 2 open requests.
- The "agent" is a scripted MCP client. It speaks newline-delimited JSON-RPC over the server's stdin and stdout and makes the calls a model would make. **It is not a language model.** E7 tests the server, the limits and the money, not a model's choices.

```bash
node --disable-warning=ExperimentalWarning experiments/e7/e7.ts
```

Each run is appended to `results.jsonl`, and the console output of the latest run is in `run.log`.

**Steps:**
1. `initialize` and `tools/list`.
2. `handover_find_deliverer`.
3. `handover_ask` on a 30 CKB offer. This must be refused by the 20 CKB limit.
4. `handover_ask` on a 10 CKB offer.
5. The deliverer's device reads the sealed request and delivers.
6. `handover_wait`, then `handover_open`, then `handover_review`, then `handover_budget`.

**Passes if:**
- the over-limit ask is refused;
- the file opens and is verified;
- the hub invoice is `Paid`;
- the budget shows 10 CKB spent.

## Results (2026-12-08)

Two runs, both PASS.

| | Run 1 | Run 2 |
|---|---|---|
| Ask → paid (agent's node read the invoice, then paid) | 72 ms | 65 ms |
| Delivery → agent sees "delivered" | 1.53 s | 1.53 s |
| Buyer node charged | 10 CKB (no routing fee: direct channel) | 10 CKB |
| Over-limit ask | refused, no invoice made | refused |
| Driver errors | none | none |

- The agent's own node read the hub's invoice (`parse_invoice`) and checked the amount and payment hash before paying.
- While the request waited, `handover_budget` showed the 10 CKB as held, not spent. After settlement it showed 10 CKB spent and 0 held.
- The review was published and verified as coming from a settled payment.

**Not covered:**
- a real language model driving the tools;
- a Biscuit-protected node (the local nodes run without `rpc.biscuit_public_key`, so the `HANDOVER_FIBER_TOKEN` path is untested);
- pools through MCP on testnet (covered by the unit tests against the fake node).
