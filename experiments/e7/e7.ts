// E7: an AI agent buys from a person on the real testnet nodes, through the MCP server.
//
// The MCP server runs as its own process (packages/agent/src/main.ts), spoken to over stdio
// exactly as an MCP host would. Its wallet is the buyer node (8340); the hub (8341) runs the
// real backend in this process; the deliverer's device uses node 8342. The "agent" here is a
// scripted MCP client making the calls a model would make, not a language model: this tests
// the server, the limits and the money, not a model's judgement.
//
//   node --disable-warning=ExperimentalWarning experiments/e7/e7.ts
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createApi as createServer } from "../../apps/backend/src/api.ts";
import { openDb } from "../../apps/backend/src/db.ts";
import { Driver } from "../../apps/backend/src/driver.ts";
import { Service } from "../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../apps/backend/src/types.ts";
import { createApi, Deliverer, fiberNodeInvoicer, MemoryStore } from "../../packages/client/src/index.ts";
import { createFiberClient } from "../../packages/fiber-rpc/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const CKB = 1_0000_0000n;
const t0 = Date.now();
const say = (msg: string, data: object = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`, Object.keys(data).length ? JSON.stringify(data) : "");

const hub = createFiberClient("http://127.0.0.1:8341");
const buyerNode = createFiberClient("http://127.0.0.1:8340");
const delivererNode = createFiberClient("http://127.0.0.1:8342");

const dir = mkdtempSync(path.join(tmpdir(), "handover-e7-"));
const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 500, heldPollMs: 2000 };
const svc = new Service(openDb(path.join(dir, "e7.db")), hub, cfg);
const errors: string[] = [];
const driver = new Driver(svc.db, hub, cfg, { info() {}, error: (m, d) => { errors.push(`${m} ${JSON.stringify(d)}`); console.error("[driver]", m, d); } });
svc.onChange = (id) => driver.kick(id);
driver.start();
const server = createServer(svc, { info() {}, error: (m, d) => console.error("[api]", m, d) }).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const api = createApi(apiUrl);

// The MCP server as a separate process, configured only through its environment.
const mcp = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(root, "packages/agent/src/main.ts")], {
  env: {
    PATH: process.env.PATH,
    HOME: dir,
    HANDOVER_API: apiUrl,
    HANDOVER_FIBER_RPC: "http://127.0.0.1:8340",
    HANDOVER_CURRENCY: "Fibt",
    HANDOVER_STORE: path.join(dir, "agent.json"),
    HANDOVER_MAX_PER_REQUEST_CKB: "20",
    HANDOVER_MAX_PER_DAY_CKB: "40",
    HANDOVER_MAX_TOTAL_CKB: "40",
    HANDOVER_MAX_OPEN: "2",
  },
  stdio: ["pipe", "pipe", "inherit"],
});
const waiting = new Map<number, (m: any) => void>();
createInterface({ input: mcp.stdout! }).on("line", (l) => {
  const m = JSON.parse(l);
  waiting.get(m.id)?.(m);
  waiting.delete(m.id);
});
let nextId = 1;
function rpc(method: string, params?: object): Promise<any> {
  const id = nextId++;
  mcp.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((r) => waiting.set(id, r));
}
async function tool(name: string, args: object = {}) {
  const m = await rpc("tools/call", { name, arguments: args });
  if (m.error) throw new Error(`${name}: ${m.error.message}`);
  return m.result as { isError?: boolean; content: { text: string }[]; structuredContent?: any };
}

const result: Record<string, unknown> = { at: new Date().toISOString() };
try {
  const balance = async () => (await buyerNode.listChannels())[0].localBalance;
  const before = await balance();
  const deliverer = await Deliverer.create(api, new MemoryStore(), fiberNodeInvoicer(delivererNode), {
    handle: `e7_${Date.now() % 1e6}`, displayName: "E7 fact-checker",
  }, { currency: "Fibt" });
  const offerId = (await deliverer.createOffer({ title: "Fact-check a paragraph", priceShannons: 10n * CKB, deliveryWindowSec: 3600 })).id;
  const pricey = (await deliverer.createOffer({ title: "Long report", priceShannons: 30n * CKB, deliveryWindowSec: 3600 })).id;

  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e7-scripted-agent", version: "0" } });
  mcp.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const tools = (await rpc("tools/list")).result.tools.map((t: any) => t.name);
  say("mcp ready", { protocol: init.result.protocolVersion, tools: tools.length });

  const found = (await tool("handover_find_deliverer", { handle: deliverer.handle })).structuredContent;
  say("found", { offers: found.offers.map((o: any) => `${o.title} ${o.priceCkb} CKB`) });

  // Over the per-request limit: refused before any invoice exists.
  const refused = await tool("handover_ask", { handle: deliverer.handle, offerId: pricey, text: "A long report", maxPriceCkb: "30" });
  say("over-limit ask", { refused: refused.isError === true, why: refused.content[0].text });

  const tAsk = Date.now();
  const asked = await tool("handover_ask", {
    handle: deliverer.handle, offerId, maxPriceCkb: "10",
    text: "E7: check the year in: 'The Nervos CKB mainnet launched in 2019.'",
  });
  if (asked.isError) throw new Error(asked.content[0].text);
  const id = asked.structuredContent.requestId;
  say("asked and paid", { id, ms: Date.now() - tAsk });

  // The deliverer's device: read the sealed request, deliver.
  let item;
  for (let i = 0; i < 120 && !item; i++) {
    item = (await deliverer.inbox()).find((x) => x.request.id === id && x.request.state === "OPEN");
    if (!item) await new Promise((r) => setTimeout(r, 500));
  }
  if (!item) throw new Error("request never reached the deliverer's inbox");
  const held = (await tool("handover_budget")).structuredContent;
  say("deliverer read it", { text: item.text, agentHeldCkb: held.heldCkb });
  const tDeliver = Date.now();
  await deliverer.deliver(id, {
    data: new TextEncoder().encode("Correct: CKB mainnet (Lina) launched on 16 November 2019."),
    preview: { mime: "text/plain", data: new TextEncoder().encode("Correct.") },
  });

  const waited = (await tool("handover_wait", { requestId: id, timeoutSec: 120 })).structuredContent;
  result.deliverToSettledMs = Date.now() - tDeliver;
  if (waited.outcome !== "delivered") throw new Error(`outcome ${waited.outcome}: ${waited.next}`);
  const opened = (await tool("handover_open", { requestId: id })).structuredContent;
  say("agent opened", { text: opened.text, verified: opened.verified });
  const reviewed = (await tool("handover_review", { requestId: id, rating: 5, text: "Right, with the date." })).structuredContent;
  const budget = (await tool("handover_budget")).structuredContent;
  const hubInvoice = await hub.getInvoice((await api.request(id)).paymentHash);
  const after = await balance();
  Object.assign(result, {
    requestId: id,
    tools,
    overLimitRefused: refused.isError === true,
    heldWhileWaiting: held.heldCkb,
    opened: opened.text,
    verified: opened.verified,
    reviewPublished: reviewed.published,
    budgetAfter: { spent: budget.spentCkb, held: budget.heldCkb, canSpendNow: budget.canSpendNowCkb },
    hubInvoice: hubInvoice?.status,
    buyerSpentShannons: (before - after).toString(),
    driverErrors: errors,
  });
  result.pass = result.overLimitRefused === true && opened.verified === true && hubInvoice?.status === "Paid" && budget.spentCkb === "10";
} catch (e) {
  result.pass = false;
  result.error = e instanceof Error ? e.message : String(e);
} finally {
  say(result.pass ? "PASS" : "FAIL", result);
  appendFileSync(path.join(here, "results.jsonl"), JSON.stringify(result) + "\n");
  mcp.stdin!.end();
  mcp.kill();
  driver.stop();
  server.close();
  process.exit(result.pass ? 0 : 1);
}
