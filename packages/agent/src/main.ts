// Starts the Handover MCP server on stdio. Configure with environment variables:
//
//   HANDOVER_API                 the hub's API, e.g. http://127.0.0.1:8080       (required)
//   HANDOVER_FIBER_RPC           the agent's own Fiber node RPC                  (required)
//   HANDOVER_FIBER_TOKEN         a Biscuit for that node, if it requires one
//   HANDOVER_CURRENCY            Fibt (testnet, default) or Fibb (mainnet)
//   HANDOVER_STORE               keys and ledger file (default ~/.handover/agent.json)
//   HANDOVER_OUT_DIR             where non-text deliverables are saved (default ~/.handover/deliverables)
//   HANDOVER_MAX_PER_REQUEST_CKB, HANDOVER_MAX_PER_DAY_CKB, HANDOVER_MAX_TOTAL_CKB,
//   HANDOVER_MAX_OPEN, HANDOVER_ALLOWED_HANDLES (comma-separated)          spending limits
//
//   node --disable-warning=ExperimentalWarning packages/agent/src/main.ts
import { homedir } from "node:os";
import path from "node:path";
import { createApi } from "../../client/src/api.ts";
import { createFiberClient, type Currency } from "../../fiber-rpc/src/index.ts";
import { AgentBuyer, fiberNodeWallet } from "./agent.ts";
import { FileStore } from "./filestore.ts";
import { McpServer } from "./mcp.ts";
import { formatCkb, policyFromEnv } from "./policy.ts";

const env = process.env;
const need = (k: string) => env[k] || (console.error(`handover-mcp: set ${k}`), process.exit(2));

const home = path.join(homedir(), ".handover");
const currency = (env.HANDOVER_CURRENCY ?? "Fibt") as Currency;
const policy = policyFromEnv(env);
const node = createFiberClient(need("HANDOVER_FIBER_RPC"), { token: env.HANDOVER_FIBER_TOKEN });
const agent = new AgentBuyer(createApi(need("HANDOVER_API")), new FileStore(env.HANDOVER_STORE ?? path.join(home, "agent.json")), fiberNodeWallet(node), policy, {
  currency,
  outDir: env.HANDOVER_OUT_DIR ?? path.join(home, "deliverables"),
});

console.error(
  `handover-mcp: ready on stdio (${currency}; limits ${formatCkb(policy.maxPerRequest)} per request, ` +
  `${formatCkb(policy.maxPerDay)} per day, ${formatCkb(policy.maxTotal)} total CKB)`,
);
await new McpServer(agent).serve(process.stdin, process.stdout);
