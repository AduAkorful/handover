// E11: chip in for a group gift on the testnet nodes (deliverables/29 §4.9.3, §9). The real
// backend runs in this process on the hub's node. A letters circle for dami chips in toward an
// illustration from a maker: two writers' pledges are real holds, the maker delivers with the
// honoree's wrapped key W_h and is paid on delivery, less the 10% fee, and dami opens the gift
// together with the letters at the opening. A second circle misses its goal, and its pledge
// comes back when sealing closes.
//
//   node 8340: dami (the honoree) and both makers
//   node 8341: the hub (backend in-process)
//   node 8342: the writers, who chip in (mika, the host, and ana; ola and ben in the second circle)
//
// The circles' dates follow their own clock, which this script moves (sign-ups, sealing and the
// opening are days apart by rule). Fiber runs in real time: every hold and payout is real.
// Letters circles have no draw, so nothing is written to CKB here.
//
//   node --disable-warning=ExperimentalWarning experiments/e11/e11.ts
import { appendFileSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApi as createServer } from "../../apps/backend/src/api.ts";
import { CircleDriver } from "../../apps/backend/src/circle-driver.ts";
import { AtRest, CircleService } from "../../apps/backend/src/circles.ts";
import { openDb } from "../../apps/backend/src/db.ts";
import { Driver } from "../../apps/backend/src/driver.ts";
import { offchainHatWriter } from "../../apps/backend/src/hat.ts";
import { Service } from "../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../apps/backend/src/types.ts";
import { generateEd25519, type Hex } from "../../packages/crypto/src/handover.ts";
import { createApi, Deliverer, fiberNodeInvoicer, fiberNodePayer, Member, MemoryStore } from "../../packages/client/src/index.ts";
import { createFiberClient, type FiberClient } from "../../packages/fiber-rpc/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const CKB = 1_0000_0000n;
const GOAL = 8n * CKB;
const HOUR = 3600_000, DAY = 24 * HOUR;
const t0 = Date.now();
const json = (d: unknown) => JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
const say = (m: string, d: object = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`, Object.keys(d).length ? json(d) : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const te = new TextEncoder(), td = new TextDecoder();
const quiet = { info() {}, error() {} };

const hubNode = createFiberClient("http://127.0.0.1:8341");
const nodeA = createFiberClient("http://127.0.0.1:8340");
const nodeB = createFiberClient("http://127.0.0.1:8342");
const nodes: [string, FiberClient][] = [["n8340", nodeA], ["hub", hubNode], ["n8342", nodeB]];

// ---------- the hub ----------
const dir = mkdtempSync(path.join(tmpdir(), "handover-e11-"));
const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 300, heldPollMs: 1000 };
const db = openDb(path.join(dir, "e11.db"));
const errors: string[] = [];
const log = { info() {}, error: (m: string, d?: unknown) => { errors.push(`${m} ${JSON.stringify(d)}`); console.error("[hub]", m, d); } };
const svc = new Service(db, hubNode, cfg);
const engine = new Driver(db, hubNode, cfg, log);
const circles = new CircleService(db, hubNode, cfg, new AtRest(crypto.getRandomValues(new Uint8Array(32))), { requests: svc, hubKey: await generateEd25519() });
let clock = Date.now();
circles.now = () => clock;
const circleDriver = new CircleDriver(circles, offchainHatWriter(quiet), log);
const server = createServer(svc, quiet, circles).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const api = createApi(base);

/** The hub catches up with everything due now, by both clocks. */
async function hub() {
  db.exec("update promises set next_check_at = 0; update pledges set next_check_at = 0; update payouts set next_check_at = 0; update circles set next_check_at = 0");
  await engine.tick();
  await circleDriver.tick();
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    await hub();
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(1000);
  }
}

/** Every device does what it owes and the hub reacts, until nobody has anything left to do. */
async function settle(ms: Member[]) {
  for (let i = 0; i < 30; i++) {
    let any = false;
    for (const m of ms) if ((await m.tick()).length) any = true;
    await hub();
    if (!any) return;
    await sleep(300);
  }
  throw new Error("devices never settled");
}

const local = async (n: FiberClient) => (await n.listChannels()).reduce((s, c) => s + c.localBalance, 0n);
const balances = async () => Object.fromEntries(await Promise.all(nodes.map(async ([k, n]) => [k, await local(n)] as const)));
async function liveTlcs(h: Hex) {
  let n = 0;
  for (const [, node] of nodes) for (const c of await node.listChannels()) n += c.pendingTlcs.filter((t) => t.paymentHash === h && !/Remove/.test(t.status)).length;
  return n;
}
const opts = () => ({ now: () => clock, currency: "Fibt" as const });
const LETTERS = { who: "one", ask: "host", prompt: "A memory with Dami", seal: ["write"], miss: "none", names: "reveal" } as const;

/** A letters circle with no promise: the host and one writer pay from 8342, the honoree is on 8340. */
async function letters(name: string, host: string, writer: string, honoree: string) {
  const { member: h, code, circleKey, honoreeCode } = await Member.create(api, new MemoryStore(), fiberNodePayer(nodeB), {
    name, template: "letters", settings: LETTERS, promiseShannons: 0n,
    joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 4 * DAY, handle: host, honoree,
  }, opts());
  const w = await Member.join(createApi(base), new MemoryStore(), fiberNodePayer(nodeB), { code, circleKey, handle: writer }, opts());
  const o = await Member.join(createApi(base), new MemoryStore(), fiberNodePayer(nodeA), { code, circleKey, handle: honoree, honoreeCode: honoreeCode! }, opts());
  return { host: h, writer: w, honoree: o, cid: (await h.view()).cid };
}

const result: Record<string, any> = { at: new Date().toISOString(), goalShannons: GOAL };
try {
  result.before = { channels: await balances() };
  say("before", result.before);

  // ---------- setup: two makers with pooled offers, two letters circles ----------
  const tag = Date.now() % 1e6;
  const lina = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(nodeA), { handle: `e11l_${tag}`, displayName: "E11 illustrator" }, { currency: "Fibt" });
  const linaOffer = await lina.createOffer({ title: "A small illustration", priceShannons: 2n * CKB, deliveryWindowSec: DAY / 1000, goalShannons: GOAL });
  const tobi = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(nodeA), { handle: `e11t_${tag}`, displayName: "E11 printmaker" }, { currency: "Fibt" });
  const tobiOffer = await tobi.createOffer({ title: "A small print", priceShannons: 2n * CKB, deliveryWindowSec: DAY / 1000, goalShannons: GOAL });

  const A = await letters(`E11 letters for Dami ${tag}`, "mika", "ana", "dami");
  const B = await letters(`E11 letters for Kwame ${tag}`, "ola", "ben", "kwame");
  await hub();

  // ---------- circle A: chip in, hidden from the maker's page and the hub ----------
  const NOTE = "Dami at the lake, in ink";
  await A.host.startChipIn({ maker: lina.handle, offerId: linaOffer.id, note: NOTE });
  const ci = (await A.writer.chipIn())!;
  const pool0 = await api.pool(ci.requestId);
  result.hidden = {
    noteOpens: ci.note === NOTE,
    notOnMakersPage: !(await api.profile(lina.handle)).pools.some((p) => p.id === ci.requestId),
    hubTextIsNotTheNote: !pool0.text.includes("lake"),
  };
  say("chip in started", { requestId: ci.requestId, ...result.hidden });

  const pledgedAt = Date.now();
  await A.host.chipInto(5n * CKB);
  await A.writer.chipInto(3n * CKB);
  await until("the pool is funded", async () => (await api.pool(ci.requestId)).state === "FUNDED");
  result.fundedSec = (Date.now() - pledgedAt) / 1000;
  const funded = await api.pool(ci.requestId);
  result.pledgeHashes = funded.pledges.map((p) => p.paymentHash);
  result.heldInvoices = await Promise.all(funded.pledges.map(async (p) => (await hubNode.getInvoice(p.paymentHash))?.status));
  result.fundedDeadline = { deliveryDeadline: funded.deliveryDeadline, opensLessHour: (await A.host.view()).opensAt - HOUR };
  say("pool funded with real holds", { sec: result.fundedSec, invoices: result.heldInvoices });

  // Before sign-ups close the opening key doesn't exist: the maker's app refuses before any payout invoice is made.
  result.earlyDeliveryRefused = await lina.deliverPooled(ci.requestId, { data: te.encode("too early") }).then(() => false, (e) => /opening key|sign-ups/.test(String(e)));
  result.payoutInvoicesBeforeKey = (await api.pool(ci.requestId)).pledges.filter((p) => p.state !== "HELD").length;

  // ---------- circle B: one pledge, short of the goal ----------
  await B.host.startChipIn({ maker: tobi.handle, offerId: tobiOffer.id, note: "Kwame's first bike" });
  const ciB = (await B.writer.chipIn())!;
  await B.writer.chipInto(3n * CKB);
  await until("circle B's pledge is held", async () => (await api.pool(ciB.requestId)).pledges.some((p) => p.state === "HELD"));
  const poolB = await api.pool(ciB.requestId);
  result.goalMissed = { requestId: ciB.requestId, hash: poolB.pledges[0].paymentHash, heldInvoice: (await hubNode.getInvoice(poolB.pledges[0].paymentHash))?.status };
  say("circle B: 3 of 8 CKB held", result.goalMissed);

  // ---------- sign-ups close: the opening keys are made; the maker delivers with W_h ----------
  clock += DAY;
  await settle([A.host, A.writer, A.honoree, B.host, B.writer, B.honoree]);
  result.statesAfterSignups = { A: (await A.host.view()).state, B: (await B.host.view()).state };
  const deliveredAt = Date.now();
  await lina.deliverPooled(ci.requestId, { data: te.encode("an ink drawing of Dami at the lake") });
  await until("the gift is delivered and the maker paid", async () => {
    const p = await api.pool(ci.requestId);
    return p.state === "DELIVERED" && p.pledges.every((x) => x.state === "SETTLED");
  });
  result.deliveredSec = (Date.now() - deliveredAt) / 1000;
  const delivered = await api.pool(ci.requestId);
  result.payouts = delivered.pledges.map((p) => ({ amount: p.amount, payout: p.payoutAmount, state: p.state }));
  result.makerPayments = await Promise.all(delivered.pledges.map(async (p) => (await hubNode.getPayment(p.paymentHash))?.status));
  result.settledInvoices = await Promise.all(delivered.pledges.map(async (p) => (await hubNode.getInvoice(p.paymentHash))?.status));
  result.giftStored = delivered.gift != null;
  say("delivered; maker paid on delivery", { sec: result.deliveredSec, payouts: result.payouts, payments: result.makerPayments });

  // The writers paid for it, so they see it now; dami sees nothing before the opening.
  result.backersSeeGift = td.decode((await A.writer.chipInGift()).data);
  result.honoreeEarlyRefused = await A.honoree.open().then(() => false, (e) => /not open yet/.test(String(e)));

  await A.host.seal({ content: te.encode("The lake, 2019") });
  await A.writer.seal({ content: te.encode("Your laugh") });
  await B.host.seal({ content: te.encode("Happy birthday, Kwame") });

  // ---------- sealing closes: circle B's pool missed its goal, and the pledge comes back ----------
  clock += DAY;
  const closedAt = Date.now();
  // The public pool view lists only pledges that count toward the goal, so read the pledge's own state.
  const pledgeState = (h: Hex) => (db.prepare("select state from pledges where payment_hash = ?").get(h) as { state: string }).state;
  await until("circle B's pledge comes back", async () => (await api.pool(ciB.requestId)).state === "GOAL_MISSED" && pledgeState(result.goalMissed.hash) === "RELEASED");
  result.goalMissed.pledgeState = pledgeState(result.goalMissed.hash);
  result.goalMissed.releaseSec = (Date.now() - closedAt) / 1000;
  result.goalMissed.state = (await api.pool(ciB.requestId)).state;
  // Every status fnn reports for 3 s after the hub's release, to show it stays cancelled.
  const trace: string[] = [];
  for (const start = Date.now(); Date.now() - start < 3000; await sleep(20)) {
    const s = (await hubNode.getInvoice(result.goalMissed.hash))?.status ?? "null";
    if (trace.at(-1)?.split("@")[0] !== s) trace.push(`${s}@${Date.now() - start}ms`);
  }
  result.goalMissed.invoiceTrace = trace;
  result.goalMissed.invoice = (await hubNode.getInvoice(result.goalMissed.hash))?.status;
  result.goalMissed.payment = (await nodeB.getPayment(result.goalMissed.hash))?.status;
  say("circle B: goal missed, pledge returned", result.goalMissed);

  // ---------- the opening ----------
  clock += 2 * DAY;
  await until("opened", async () => { await settle([A.host, A.writer, A.honoree]); return (await A.host.view()).state === "OPENED"; });
  const got = await A.honoree.open();
  result.opened = got.map((p) => ({ text: td.decode(p.content), from: p.from?.handle ?? null, gift: p.gift?.handle ?? null }));
  say("dami opened everything", result.opened);

  // ---------- balances ----------
  const hashes = [...result.pledgeHashes, result.goalMissed.hash] as Hex[];
  result.liveTlcs = await until("no live TLCs on the pools' hashes", async () => {
    let n = 0;
    for (const h of hashes) n += await liveTlcs(h);
    return n === 0 ? "0" : null;
  }, 120_000).then(Number);
  result.after = { channels: await balances() };
  const d = (k: string) => BigInt(result.after.channels[k]) - BigInt(result.before.channels[k]);
  result.deltas = { n8340: d("n8340"), hub: d("hub"), n8342: d("n8342") };
  say("balances", result.deltas);

  const fee = GOAL / 10n;
  const openedLetters = result.opened.filter((x: any) => !x.gift).map((x: any) => x.text).sort();
  const gift = result.opened.find((x: any) => x.gift);
  result.pass = Object.values(result.hidden).every(Boolean)
    && result.heldInvoices.every((s: string) => s === "Received")
    && result.fundedDeadline.deliveryDeadline === result.fundedDeadline.opensLessHour
    && result.earlyDeliveryRefused && result.payoutInvoicesBeforeKey === 0
    && result.statesAfterSignups.A === "MAKING"
    && json(result.payouts.map((p: any) => [p.amount, p.payout]).sort()) === json([[(3n * CKB).toString(), (27n * CKB / 10n).toString()], [(5n * CKB).toString(), (45n * CKB / 10n).toString()]].sort())
    && result.makerPayments.every((s: string) => s === "Success") && result.settledInvoices.every((s: string) => s === "Paid")
    && result.giftStored && result.backersSeeGift === "an ink drawing of Dami at the lake" && result.honoreeEarlyRefused
    && result.goalMissed.heldInvoice === "Received" && result.goalMissed.state === "GOAL_MISSED" && result.goalMissed.pledgeState === "RELEASED"
    && result.goalMissed.invoice === "Cancelled" && result.goalMissed.invoiceTrace.every((t: string) => t.startsWith("Cancelled")) && result.goalMissed.payment === "Failed"
    && json(openedLetters) === json(["The lake, 2019", "Your laugh"])
    && gift?.text === "an ink drawing of Dami at the lake" && gift?.gift === lina.handle
    && result.liveTlcs === 0
    && result.deltas.n8342 === -GOAL && result.deltas.n8340 === GOAL - fee && result.deltas.hub === fee;
  result.driverErrors = errors;
} catch (e) {
  result.pass = false;
  result.error = e instanceof Error ? e.stack ?? e.message : String(e);
  result.driverErrors = errors;
} finally {
  say(result.pass ? "PASS" : "FAIL", { error: result.error });
  appendFileSync(path.join(here, "results.jsonl"), json(result) + "\n");
  server.close();
  process.exit(result.pass ? 0 : 1);
}
