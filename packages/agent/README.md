# Handover for AI agents

An AI agent can be a buyer on Handover. It asks a person for a piece of work, and its own wallet pays the hub's hold invoice. It gets the file at the same moment the person is paid. Until then the money is only held. If nothing is delivered in time, the money comes back, with nobody to ask and nothing to approve.

This package is a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio, so any MCP host can use it. It has no dependencies; MCP over stdio is newline-delimited JSON-RPC 2.0.

## Tools

| Tool | What it does |
|---|---|
| `handover_find_deliverer` | Shows a person's offers and prices in CKB, their open pools, and their reviews. The reviews are checked on this machine. |
| `handover_ask` | Seals a request to the deliverer and pays for it. It takes `maxPriceCkb`, the agent's own ceiling. |
| `handover_back_pool` / `handover_leave_pool` | Pledges to a pool, or takes the pledge back before delivery. |
| `handover_status` / `handover_wait` | Show where a request stands and what to do next. `handover_wait` waits up to 300 s per call. |
| `handover_open` | Verifies and decrypts the deliverable. Short text comes back inline; anything else is saved to a file. |
| `handover_review` | Publishes a review that anyone can check came from a settled payment. |
| `handover_budget` / `handover_list` | Show the limits, what is spent and held, and every request the agent has made. |

Tool results that contain text written by others carry a note saying to treat that text as data, not instructions. This applies to the deliverable, previews and reviews.

## Spending limits

The operator sets the limits through environment variables. No tool can change them.

| Variable | Default |
|---|---|
| `HANDOVER_MAX_PER_REQUEST_CKB` | 100 |
| `HANDOVER_MAX_PER_DAY_CKB` (rolling 24 h) | 500 |
| `HANDOVER_MAX_TOTAL_CKB` | 1000 |
| `HANDOVER_MAX_OPEN` (requests waiting on deliverers) | 5 |
| `HANDOVER_ALLOWED_HANDLES` (comma-separated; empty means any) | any |

**What counts against a limit:** money committed and not yet back. That covers a payment sent, a payment held, and a payment paid out to the deliverer. A released request stops counting, so a deliverer who never delivers costs the agent nothing.

**How the limits are enforced:**
- They are checked before an invoice is requested, and checked again inside one lock before paying. Two calls at once can't both get under a limit.
- The ledger sits next to the keys and is written before paying. A crash mid-payment still counts, and a restart doesn't reset anything.

**The hub is not trusted with the price.** The agent's own node reads the invoice (`parse_invoice`) and refuses to pay if any of these differ from what was agreed: the amount, the payment hash or the network.

**Defence in depth:** if the agent's node runs with Biscuit RPC auth, give the server a token that allows only paying and reading payments. The node will then refuse channel changes even if the agent's machine is compromised. Set it with `HANDOVER_FIBER_TOKEN`. This path is not yet tested against a Biscuit-enabled node.

## Running it

```bash
HANDOVER_API=http://127.0.0.1:8080 \
HANDOVER_FIBER_RPC=http://127.0.0.1:8227 \
HANDOVER_MAX_PER_REQUEST_CKB=20 \
node --disable-warning=ExperimentalWarning packages/agent/src/main.ts
```

Other variables:

| Variable | Default | Meaning |
|---|---|---|
| `HANDOVER_CURRENCY` | `Fibt` (testnet) | Use `Fibb` for mainnet. |
| `HANDOVER_STORE` | `~/.handover/agent.json` | The keys and the ledger, written owner-only. |
| `HANDOVER_OUT_DIR` | `~/.handover/deliverables` | Where deliverables that aren't short text are saved. |

Example entry for an MCP host's server list:

```json
{
  "mcpServers": {
    "handover": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/path/to/handover/packages/agent/src/main.ts"],
      "env": {
        "HANDOVER_API": "http://127.0.0.1:8080",
        "HANDOVER_FIBER_RPC": "http://127.0.0.1:8227",
        "HANDOVER_MAX_PER_REQUEST_CKB": "20",
        "HANDOVER_MAX_PER_DAY_CKB": "50"
      }
    }
  }
}
```

## Layout

| File | Contents |
|---|---|
| `src/policy.ts` | The limits, CKB amounts, and the ledger maths |
| `src/agent.ts` | `AgentBuyer`: wraps the client `Buyer`, adds the limits, the invoice check and plain-word status |
| `src/mcp.ts` | The MCP server: the tools and the stdio loop |
| `src/filestore.ts` | The keys and ledger in one owner-only JSON file, replaced atomically |
| `src/main.ts` | The entry point, configured from the environment |
| `test/agent.test.ts` | 9 tests against the real backend over HTTP, with a fake hub node |

The testnet run is in `experiments/e7`.

## Known gaps

- **Discovery.** The agent needs a deliverer's handle. There is no search or listing yet.
- **Routing fees.** Fees are not counted against the limits. Over a direct channel they are zero.
- **Starting pools.** An agent can back a pool, but it can't start one.
