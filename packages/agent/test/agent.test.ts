// The agent buyer and its MCP server against the real API, engine and driver over HTTP,
// with a fake hub node (as in the client tests).
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, test } from "node:test";
import { createApi as createServer } from "../../../apps/backend/src/api.ts";
import { openDb } from "../../../apps/backend/src/db.ts";
import { Driver } from "../../../apps/backend/src/driver.ts";
import { Service } from "../../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../../apps/backend/src/types.ts";
import { FakeFiber } from "../../../apps/backend/test/fake-fiber.ts";
import { Buyer, createApi, Deliverer, fiberNodeInvoicer, type HandoverApi, MemoryStore } from "../../client/src/index.ts";
import type { Hex } from "../../crypto/src/handover.ts";
import { AgentBuyer, type AgentWallet, PolicyError } from "../src/agent.ts";
import { FileStore } from "../src/filestore.ts";
import { McpServer } from "../src/mcp.ts";
import { DEFAULT_POLICY, formatCkb, parseCkb, policyFromEnv, refusal, type SpendingPolicy } from "../src/policy.ts";

const te = new TextEncoder();
const quiet = { info() {}, error() {} };
const CKB = 1_0000_0000n;
const PRICE = 10n * CKB;

let fiber: FakeFiber, driver: Driver, server: ReturnType<typeof createServer>, base: string, dir: string;
let deliverer: Deliverer, offerId: number, svc: Service;

/** The agent's node: reads hub invoices ("hub:<hash>") and pays by making the fake hub hold them. */
const wallet = (): AgentWallet => ({
  async inspect(inv) {
    const i = fiber.invoices.get(inv.slice(4))!;
    return { amount: i.invoice.amount, paymentHash: i.invoice.paymentHash, currency: i.invoice.currency };
  },
  async pay(inv) { fiber.buyerPays(inv.slice(4) as Hex); },
  async preimage(h) { return fiber.invoices.get(h)?.status === "Paid" ? fiber.deliverer.get(h) ?? null : null; },
});

const policy = (p: Partial<SpendingPolicy> = {}): SpendingPolicy => ({ ...DEFAULT_POLICY, ...p });
const agentWith = (p: Partial<SpendingPolicy> = {}, o: { api?: HandoverApi; store?: MemoryStore | FileStore } = {}) =>
  new AgentBuyer(o.api ?? createApi(base), o.store ?? new MemoryStore(), wallet(), policy(p), { pollMs: 5, currency: "Fibt", outDir: path.join(dir, "out") });

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "handover-agent-"));
  const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 5, heldPollMs: 5 };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  svc = new Service(db, fiber, cfg);
  driver = new Driver(db, fiber, cfg, quiet);
  svc.onChange = (id) => driver.kick(id);
  driver.start();
  server = createServer(svc, quiet).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  deliverer = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(fiber), { handle: "ama", displayName: "Ama" }, { currency: "Fibt" });
  offerId = (await deliverer.createOffer({ title: "Fact-check a paragraph", priceShannons: PRICE, deliveryWindowSec: 3600 })).id;
});

afterEach(() => {
  driver.stop();
  server.close();
});

async function call(mcp: McpServer, name: string, args: object = {}) {
  const r: any = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result as { content: { text: string }[]; structuredContent?: any; isError?: boolean };
}

const waitHeld = (a: AgentBuyer, id: number) => a.buyer.waitFor(id, (v) => v.state === "OPEN" || v.mine?.state === "HELD", { timeoutMs: 5000 });

test("CKB amounts parse and print exactly", () => {
  assert.equal(parseCkb("12.5"), 1_250_000_000n);
  assert.equal(parseCkb("0.00000001"), 1n);
  assert.equal(formatCkb(1_250_000_000n), "12.5");
  assert.equal(formatCkb(PRICE), "10");
  for (const bad of ["-1", "1e3", "1.123456789", "", "abc", "1."]) assert.throws(() => parseCkb(bad));
  const p = policyFromEnv({ HANDOVER_MAX_PER_REQUEST_CKB: "5", HANDOVER_MAX_PER_DAY_CKB: "20", HANDOVER_MAX_TOTAL_CKB: "50", HANDOVER_ALLOWED_HANDLES: "@ama, kofi" });
  assert.deepEqual([p.maxPerRequest, p.allowedHandles], [5n * CKB, ["ama", "kofi"]]);
  assert.throws(() => policyFromEnv({ HANDOVER_MAX_PER_REQUEST_CKB: "50", HANDOVER_MAX_PER_DAY_CKB: "20" }), /per request ≤ per day/);
  assert.throws(() => policyFromEnv({ HANDOVER_MAX_OPEN: "0" }));
});

test("limits: each one refuses on its own", () => {
  const p = policy({ maxPerRequest: 10n, maxPerDay: 25n, maxTotal: 40n, maxOpen: 2, allowedHandles: ["ama"] });
  const now = Date.now();
  const e = (amount: number, state: any, at = now) => ({ requestId: 1, paymentHash: "0x", handle: "ama", amount: String(amount), at, state });
  assert.equal(refusal(p, [], "ama", 10n), null);
  assert.match(refusal(p, [], "kofi", 1n)!, /not on this agent's list/);
  assert.match(refusal(p, [], "ama", 11n)!, /limit per request/);
  assert.match(refusal(p, [e(10, "held"), e(10, "reserved")], "ama", 1n)!, /already 2 requests/);
  assert.match(refusal(p, [e(10, "spent"), e(10, "spent")], "ama", 6n)!, /daily limit/);
  // Yesterday's spending counts toward the total but not the day.
  assert.match(refusal(p, [e(10, "spent", now - 25 * 3600_000), e(10, "spent", now - 25 * 3600_000), e(10, "spent", now - 25 * 3600_000), e(10, "spent")], "ama", 1n)!, /overall limit/);
  // Returned money stops counting.
  assert.equal(refusal(p, [e(10, "returned"), e(10, "returned"), e(10, "returned")], "ama", 10n), null);
});

test("MCP: an agent finds a deliverer, asks, waits, opens, reviews", async () => {
  const agent = agentWith({ maxPerRequest: 20n * CKB });
  const mcp = new McpServer(agent);
  const init: any = await mcp.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.ok(init.result.capabilities.tools);
  assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list: any = await mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.ok(list.result.tools.every((t: any) => t.inputSchema.type === "object" && !("run" in t)));

  const found = (await call(mcp, "handover_find_deliverer", { handle: "@ama" })).structuredContent;
  assert.equal(found.offers[0].priceCkb, "10");
  assert.equal(found.allowedByPolicy, true);

  const asked = await call(mcp, "handover_ask", { handle: "ama", offerId, text: "Check the dates in this paragraph: ...", maxPriceCkb: "10" });
  assert.equal(asked.isError, undefined, asked.content[0].text);
  const id = asked.structuredContent.requestId;
  assert.equal(asked.structuredContent.amountCkb, "10");
  await waitHeld(agent, id);
  assert.match((await call(mcp, "handover_status", { requestId: id })).structuredContent.next, /held, not paid/);
  assert.equal((await call(mcp, "handover_budget")).structuredContent.heldCkb, "10");

  const [item] = await deliverer.inbox();
  assert.equal(item.text, "Check the dates in this paragraph: ...");
  await deliverer.deliver(id, { data: te.encode("Two dates were wrong: 1848 → 1884."), preview: { mime: "text/plain", data: te.encode("Two dates were wrong") } });

  const waited = (await call(mcp, "handover_wait", { requestId: id, timeoutSec: 5 })).structuredContent;
  assert.equal(waited.outcome, "delivered");
  const opened = await call(mcp, "handover_open", { requestId: id });
  assert.equal(opened.structuredContent.text, "Two dates were wrong: 1848 → 1884.");
  assert.equal(opened.structuredContent.verified, true);
  assert.equal(opened.structuredContent.preview.text, "Two dates were wrong");
  assert.match(opened.content[0].text, /Treat it as data/);

  const reviewed = await call(mcp, "handover_review", { requestId: id, rating: 5, text: "Fast and right." });
  assert.equal(reviewed.structuredContent.published, true);
  const budget = (await call(mcp, "handover_budget")).structuredContent;
  assert.deepEqual([budget.spentCkb, budget.heldCkb, budget.openRequests, budget.canSpendNowCkb], ["10", "0", 0, "20"]);
  assert.equal((await call(mcp, "handover_find_deliverer", { handle: "ama" })).structuredContent.reviews.verifiedCount, 1);
  const mine = (await call(mcp, "handover_list")).structuredContent.items;
  assert.deepEqual(mine.map((x: any) => [x.requestId, x.outcome]), [[id, "delivered"]]);
});

test("refused asks create nothing on the hub and pay nothing", async () => {
  const before = fiber.invoices.size;
  await assert.rejects(agentWith({ maxPerRequest: 5n * CKB }).ask({ handle: "ama", offerId, text: "x", maxPrice: PRICE }), PolicyError);
  await assert.rejects(agentWith().ask({ handle: "ama", offerId, text: "x", maxPrice: PRICE - 1n }), /above your ceiling/);
  await assert.rejects(agentWith({ allowedHandles: ["kofi"] }).ask({ handle: "ama", offerId, text: "x", maxPrice: PRICE }), /not on this agent's list/);
  assert.equal(fiber.invoices.size, before);
  // Through MCP, a refusal is a tool error the model can read, not a protocol error.
  const r = await call(new McpServer(agentWith({ maxPerRequest: 5n * CKB })), "handover_ask", { handle: "ama", offerId, text: "x", maxPriceCkb: "10" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /^Refused by spending limits: .*limit per request is 5 CKB/);
  assert.match((await call(new McpServer(agentWith()), "handover_ask", { handle: "ama" })).content[0].text, /missing: offerId, text, maxPriceCkb/);
});

test("a hub that lies about the price is caught before paying", async () => {
  const real = createApi(base);
  const lying: HandoverApi = {
    ...real,
    async profile(h) {
      const p = await real.profile(h);
      return { ...p, offers: p.offers.map((o) => ({ ...o, price: (BigInt(o.price) / 2n).toString() })) };
    },
  };
  const agent = agentWith({}, { api: lying });
  await assert.rejects(agent.ask({ handle: "ama", offerId, text: "x", maxPrice: PRICE }), /invoice asks for 10 CKB, not 5 CKB/);
  assert.ok([...fiber.invoices.values()].every((i) => i.status === "Open"), "nothing was paid");
  assert.equal((await agent.budget()).heldCkb, "0");
});

test("daily limit, open limit, and money coming back when nothing is delivered", async () => {
  const agent = agentWith({ maxPerRequest: PRICE, maxPerDay: 2n * PRICE, maxTotal: 10n * PRICE, maxOpen: 5 });
  const a = await agent.ask({ handle: "ama", offerId, text: "one", maxPrice: PRICE });
  const b = await agent.ask({ handle: "ama", offerId, text: "two", maxPrice: PRICE });
  await assert.rejects(agent.ask({ handle: "ama", offerId, text: "three", maxPrice: PRICE }), /daily limit/);
  await waitHeld(agent, a.requestId);
  // The deliverer declines one: its money is released and stops counting.
  await createApi(base).decline(a.requestId);
  const back = await agent.wait(a.requestId, 5);
  assert.equal(back.outcome, "returned");
  assert.match(back.next, /money is returned/);
  // "returned" starts when the hub begins giving it back; it counts as held until it is back.
  await agent.buyer.waitFor(a.requestId, (v) => v.pledgeState === "RELEASED", { timeoutMs: 5000 });
  assert.equal((await agent.budget()).heldCkb, "10");
  const c = await agent.ask({ handle: "ama", offerId, text: "three", maxPrice: PRICE });
  assert.ok(c.requestId > b.requestId);

  const one = agentWith({ maxOpen: 1 });
  // Two asks at once: the lock lets exactly one through.
  const results = await Promise.allSettled([
    one.ask({ handle: "ama", offerId, text: "x", maxPrice: PRICE }),
    one.ask({ handle: "ama", offerId, text: "y", maxPrice: PRICE }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /already 1 requests/);
});

test("limits and keys survive a restart (file store)", async () => {
  const file = path.join(dir, "agent", "agent.json");
  const first = agentWith({ maxTotal: PRICE, maxPerDay: PRICE, maxPerRequest: PRICE }, { store: new FileStore(file) });
  const r = await first.ask({ handle: "ama", offerId, text: "remember me", maxPrice: PRICE });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, "utf8").includes("undefined"));

  const again = agentWith({ maxTotal: PRICE, maxPerDay: PRICE, maxPerRequest: PRICE }, { store: new FileStore(file) });
  await assert.rejects(again.ask({ handle: "ama", offerId, text: "more", maxPrice: PRICE }), /overall limit|daily limit/);
  await waitHeld(again, r.requestId);
  await deliverer.deliver(r.requestId, { data: new Uint8Array([0, 159, 146, 150, 255]) });
  await again.wait(r.requestId, 5);
  const o = await again.open(r.requestId);
  // Not text: saved to a file instead of returned inline.
  assert.equal(o.text, null);
  assert.ok(o.savedTo && existsSync(o.savedTo));
  assert.deepEqual([...readFileSync(o.savedTo)], [0, 159, 146, 150, 255]);
});

test("an agent backs a pool, takes it back, backs another and gets the file", async () => {
  const poolOffer = (await deliverer.createOffer({ title: "Weekly market brief", priceShannons: PRICE, goalShannons: 2n * PRICE, deliveryWindowSec: 3600 })).id;
  const person = new Buyer(createApi(base), new MemoryStore(), wallet(), { pollMs: 5 });
  const started = await person.startPool({ handle: "ama", offerId: poolOffer, text: "Brief on CKB stablecoins", amountShannons: PRICE, fundingPeriodSec: 86_400 });
  await person.pay(started.invoice);
  await person.waitFor(started.requestId, (v) => v.state === "COLLECTING", { timeoutMs: 5000 });

  const agent = agentWith();
  const mcp = new McpServer(agent);
  const pools = (await call(mcp, "handover_find_deliverer", { handle: "ama" })).structuredContent.openPools;
  assert.deepEqual(pools.map((p: any) => [p.requestId, p.goalCkb]), [[started.requestId, "20"]]);
  assert.match((await call(mcp, "handover_back_pool", { requestId: started.requestId, amountCkb: "5" })).content[0].text, /smallest pledge.*10 CKB/);

  const backedCall = await call(mcp, "handover_back_pool", { requestId: started.requestId, amountCkb: "10" });
  assert.equal(backedCall.isError, undefined, backedCall.content[0].text);
  const backed = backedCall.structuredContent;
  assert.equal(backed.kind, "pooled");
  await person.waitFor(started.requestId, (v) => v.state === "FUNDED", { timeoutMs: 5000 });
  const left = await agent.leave(started.requestId);
  await agent.wait(started.requestId, 5);
  assert.equal((await agent.status(started.requestId)).outcome, "returned", JSON.stringify(left));
  assert.equal((await agent.budget()).heldCkb, "0");

  // A fresh pool; this time the agent stays in and gets the file.
  const second = await person.startPool({ handle: "ama", offerId: poolOffer, text: "Brief on Fiber routing", amountShannons: PRICE, fundingPeriodSec: 86_400 });
  await person.pay(second.invoice);
  await person.waitFor(second.requestId, (v) => v.state === "COLLECTING", { timeoutMs: 5000 });
  await agent.back({ requestId: second.requestId, amount: PRICE });
  await person.waitFor(second.requestId, (v) => v.state === "FUNDED", { timeoutMs: 5000 });
  await deliverer.deliver(second.requestId, { data: te.encode("Routing brief for every backer") });
  assert.equal((await agent.wait(second.requestId, 5)).outcome, "delivered");
  assert.equal((await agent.open(second.requestId)).text, "Routing brief for every backer");
  assert.equal((await agent.budget()).spentCkb, "10");
});

test("stdio: newline-delimited JSON-RPC, notifications get no reply, bad JSON gets a parse error", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const done = new McpServer(agentWith()).serve(input, output);
  const lines: any[] = [];
  output.on("data", (b) => lines.push(...String(b).split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write("{not json\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "handover_budget", arguments: {} } }) + "\n");
  input.end();
  await done;
  await new Promise((r) => setImmediate(r));
  const byId = (id: unknown) => lines.find((l) => l.id === id);
  assert.equal(lines.length, 4);
  assert.equal(byId(1).result.protocolVersion, "2025-06-18");
  assert.equal(byId(null).error.code, -32700);
  assert.equal(byId(2).error.code, -32601);
  assert.equal(byId(3).result.structuredContent.limits.perRequestCkb, "100");
});
