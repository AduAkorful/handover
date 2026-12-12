// E10: a sealed circle on the testnet nodes (deliverables/29 §8, §9). The real backend runs in
// this process on the hub's node; four members are real `Member` devices paying real promises
// from the two other nodes; the draw's record goes to CKB testnet and every device checks it
// there; one member misses, their promise is kept, and an on-call maker makes the backup and is
// paid on delivery from it. Everything opens together at the end.
//
//   node 8340: the host (mika), ama, and the on-call maker
//   node 8341: the hub (backend in-process)
//   node 8342: kofi, who misses, and esi
//
// The circle's dates follow its own clock, which this script moves (sign-ups, sealing and the
// opening are days apart by rule). Fiber and CKB run in real time: every hold is real, and the
// script waits for the CKB record to be committed. The hub's CKB key is apps/backend/data/ckb.key.
//
//   node --disable-warning=ExperimentalWarning experiments/e10/e10.ts
import { appendFileSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApi as createServer } from "../../apps/backend/src/api.ts";
import { CircleDriver } from "../../apps/backend/src/circle-driver.ts";
import { AtRest, CircleService, type PromiseRow } from "../../apps/backend/src/circles.ts";
import { openDb } from "../../apps/backend/src/db.ts";
import { Driver } from "../../apps/backend/src/driver.ts";
import { ckbHatWriter } from "../../apps/backend/src/hat.ts";
import { loadCkbKey } from "../../apps/backend/src/keys.ts";
import { Service } from "../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../apps/backend/src/types.ts";
import { generateEd25519, type Hex } from "../../packages/crypto/src/handover.ts";
import {
  createApi, Deliverer, fiberNodeInvoicer, fiberNodePayer, Member, MemoryStore, onCallCards, recordOnChain, takeBackupOnCall,
} from "../../packages/client/src/index.ts";
import { createFiberClient, type FiberClient } from "../../packages/fiber-rpc/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const CKB = 1_0000_0000n;
const PROMISE = 10n * CKB;
const HOUR = 3600_000, DAY = 24 * HOUR;
const CKB_RPC = "https://testnet.ckbapp.dev/";
const t0 = Date.now();
const say = (m: string, d: object = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`, Object.keys(d).length ? JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const te = new TextEncoder(), td = new TextDecoder();
const quiet = { info() {}, error() {} };

const hubNode = createFiberClient("http://127.0.0.1:8341");
const nodeA = createFiberClient("http://127.0.0.1:8340");
const nodeB = createFiberClient("http://127.0.0.1:8342");
const nodes: [string, FiberClient][] = [["n8340", nodeA], ["hub", hubNode], ["n8342", nodeB]];

// ---------- the hub ----------
const dir = mkdtempSync(path.join(tmpdir(), "handover-e10-"));
const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 300, heldPollMs: 1000 };
const db = openDb(path.join(dir, "e10.db"));
const errors: string[] = [];
const log = { info() {}, error: (m: string, d?: unknown) => { errors.push(`${m} ${JSON.stringify(d)}`); console.error("[hub]", m, d); } };
const svc = new Service(db, hubNode, cfg);
const engine = new Driver(db, hubNode, cfg, log);
const hat = await ckbHatWriter({ rpcUrl: CKB_RPC, privateKey: loadCkbKey(path.join(here, "../../apps/backend/data/ckb.key")), log: { info: (m, d) => say(`[hat] ${m}`, d as object), error: log.error } });
const circles = new CircleService(db, hubNode, cfg, new AtRest(crypto.getRandomValues(new Uint8Array(32))), { requests: svc, hubKey: await generateEd25519(), chain: hat.chain });
let clock = Date.now();
circles.now = () => clock;
const circleDriver = new CircleDriver(circles, hat, log);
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
async function onchainBalance() {
  const r = await fetch(CKB_RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_cells_capacity", params: [{ script: hat.chain.lock, script_type: "lock" }] }),
  }).then((x) => x.json());
  return BigInt(r.result.capacity);
}
/** Promise and TLC state for a payment hash, across all three nodes. */
async function liveTlcs(h: Hex) {
  let n = 0;
  for (const [, node] of nodes) for (const c of await node.listChannels()) n += c.pendingTlcs.filter((t) => t.paymentHash === h && !/Remove/.test(t.status)).length;
  return n;
}
const promiseRow = (memberId: number) => db.prepare("select * from promises where member_id = ? order by id desc limit 1").get(memberId) as unknown as PromiseRow;
const opts = () => ({ now: () => clock, currency: "Fibt" as const, chain: { rpcUrl: CKB_RPC } });

const result: Record<string, any> = { at: new Date().toISOString(), promiseShannons: PROMISE, hubRecordAddress: hat.chain.address };
try {
  result.before = { channels: await balances(), hubOnchain: await onchainBalance() };
  say("before", result.before);

  // ---------- setup: a maker on call, a circle of four, real promises ----------
  const tag = Date.now() % 1e6;
  const maker = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(nodeA), { handle: `e10m_${tag}`, displayName: "E10 backup maker" }, { currency: "Fibt" });
  await maker.createOffer({ title: "Backup zines", priceShannons: 1n, deliveryWindowSec: 3600 });

  const settings = { who: "loop", ask: "card", seal: ["write", "file"], miss: "backup", names: "reveal" } as const;
  const { member: host, code, circleKey } = await Member.create(api, new MemoryStore(), fiberNodePayer(nodeA), {
    name: `E10 zine swap ${tag}`, template: "exchange", settings, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "mika", card: "a zine about rivers",
  }, opts());
  const cid = (await host.view()).cid;
  await host.addOnCall(maker.handle);
  const ms = [host];
  for (const [handle, card, node] of [["ama", "anything with birds", nodeA], ["kofi", "a short comic", nodeB], ["esi", "a poem, please", nodeB]] as const)
    ms.push(await Member.join(createApi(base), new MemoryStore(), fiberNodePayer(node), { code, circleKey, handle, card }, opts()));
  const joinedAt = Date.now();
  await until("all four promises held", async () => (await host.view()).members.filter((m) => m.state === "IN").length === 4);
  result.promisesHeldSec = (Date.now() - joinedAt) / 1000;
  const memberIds = new Map((await host.view()).members.map((m) => [m.handle, m.id]));
  result.promiseHashes = Object.fromEntries([...memberIds].map(([h, id]) => [h, promiseRow(id).payment_hash]));
  result.heldInvoices = Object.fromEntries(await Promise.all([...memberIds].map(async ([h, id]) => [h, (await hubNode.getInvoice(promiseRow(id).payment_hash as Hex))?.status])));
  say("four promises held", { sec: result.promisesHeldSec, invoices: result.heldInvoices });

  // ---------- the draw, and the record on CKB testnet ----------
  clock += DAY;
  await settle(ms);
  const lockedAt = Date.now();
  await until("the record is committed and making starts", async () => {
    await settle(ms);
    return (await host.view()).state === "MAKING";
  }, 300_000);
  result.recordCommitSec = (Date.now() - lockedAt) / 1000;
  const lock = circles.lockView(cid);
  result.record = lock.record;
  result.recordTxHash = lock.recordTxHash;
  say("draw locked on CKB testnet", { tx: lock.recordTxHash, sec: result.recordCommitSec });
  result.hatChecks = {};
  for (const m of ms) {
    const h = await m.checkHat({ onChain: true });
    result.hatChecks[m.handle] = { recordMatches: h.recordMatches, finalListMatches: h.finalListMatches, mySeatOnce: h.mySeatOnce, chainStatus: h.chainStatus };
  }
  // A device asking about a record the hub didn't write is told so.
  result.wrongRecordRefused = await recordOnChain({ rpcUrl: CKB_RPC }, lock.recordTxHash!, `0x${"00".repeat(32)}`, hat.chain.lock).then(() => false, () => true);
  say("every device checked the hat on chain", result.hatChecks);

  // ---------- cards, pieces, one miss ----------
  await settle(ms);
  const cards = new Map([["mika", "a zine about rivers"], ["ama", "anything with birds"], ["kofi", "a short comic"], ["esi", "a poem, please"]]);
  const forWhom = new Map<Member, string>();
  for (const m of ms) {
    const p = await m.myPerson();
    forWhom.set(m, [...cards].find(([, text]) => text === p.card)![0]);
  }
  const kofi = ms.find((m) => m.handle === "kofi")!;
  const waiter = ms.find((m) => m.handle === forWhom.get(kofi))!;
  for (const m of ms) if (m !== kofi) await m.seal({ content: te.encode(`for ${forWhom.get(m)}, from ${m.handle}`), name: "piece.txt", type: "text/plain", hint: { kind: "text", text: "unfold slowly" } });
  result.waiter = waiter.handle;
  say("three pieces sealed; kofi misses", { waiter: waiter.handle });

  // ---------- sealing closes: three promises come back, kofi's is kept ----------
  clock += 3 * DAY;
  const closedAt = Date.now();
  await until("promises cancelled or settled", async () => {
    await settle(ms);
    return [...memberIds].every(([h, id]) => promiseRow(id).state === (h === "kofi" ? "KEPT" : "RETURNED"));
  });
  result.sealingCloseSec = (Date.now() - closedAt) / 1000;
  result.promiseStates = Object.fromEntries([...memberIds].map(([h, id]) => [h, promiseRow(id).state]));
  result.closedInvoices = Object.fromEntries(await Promise.all([...memberIds].map(async ([h, id]) => [h, (await hubNode.getInvoice(promiseRow(id).payment_hash as Hex))?.status])));
  say("sealing closed", { states: result.promiseStates, invoices: result.closedInvoices, sec: result.sealingCloseSec });

  // ---------- the backup: an on-call maker takes it and is paid on delivery ----------
  const notice = await until("the waiting notice is up", async () => {
    await settle(ms);
    const inbox = await onCallCards(api, maker);
    return inbox.find((c) => c.cid === cid)?.waiting.find((w) => w.state === "WAITING") ?? null;
  });
  result.noticeCardMatches = notice.card === cards.get(waiter.handle);
  const taken = await takeBackupOnCall(api, maker, cid, notice.id, clock);
  // The waiting device pins the backup request to its backup key before anything is delivered.
  await settle(ms);
  const deliveredAt = Date.now();
  await maker.deliver(taken.requestId, { data: te.encode("a backup comic, made on call") });
  await until("the maker is paid and the kept promise paid on", async () => promiseRow(memberIds.get("kofi")!).state === "PAID_ON");
  result.backupPaidSec = (Date.now() - deliveredAt) / 1000;
  const pledge = db.prepare("select * from pledges where request_id = ?").get(taken.requestId) as any;
  result.backup = { requestId: taken.requestId, pledgeState: pledge.state, amount: pledge.amount, payout: pledge.payout_amount, hash: pledge.payment_hash };
  result.makerPayment = (await hubNode.getPayment(pledge.payment_hash))?.status;
  say("backup paid on delivery", { ...result.backup, payment: result.makerPayment, sec: result.backupPaidSec });

  // ---------- the opening ----------
  clock += 2 * DAY;
  await until("opened", async () => { await settle(ms); return (await host.view()).state === "OPENED"; });
  result.opened = {};
  for (const m of ms) {
    const got = await m.open();
    result.opened[m.handle] = got.map((p) => ({ text: td.decode(p.content), from: p.from?.handle ?? null, backup: p.backup?.handle ?? null }));
  }
  say("everything opened", result.opened);

  // ---------- balances ----------
  const hashes = [...Object.values(result.promiseHashes as Record<string, Hex>), result.backup.hash as Hex];
  result.liveTlcs = await until("no live TLCs on the circle's hashes", async () => {
    let n = 0;
    for (const h of hashes) n += await liveTlcs(h);
    return n === 0 ? "0" : null;
  }, 120_000).then(Number);
  result.after = { channels: await balances(), hubOnchain: await onchainBalance() };
  const d = (k: string) => BigInt(result.after.channels[k]) - BigInt(result.before.channels[k]);
  result.deltas = { n8340: d("n8340"), hub: d("hub"), n8342: d("n8342"), hubOnchain: result.after.hubOnchain - result.before.hubOnchain };
  say("balances", result.deltas);

  const opened = result.opened as Record<string, { text: string; from: string | null; backup: string | null }[]>;
  result.pass = Object.values(result.hatChecks).every((h: any) => h.recordMatches && h.finalListMatches && h.mySeatOnce && h.chainStatus === "committed")
    && result.wrongRecordRefused
    && result.promiseStates.kofi === "KEPT" && result.closedInvoices.kofi === "Paid"
    && ["mika", "ama", "esi"].every((h) => result.promiseStates[h] === "RETURNED" && result.closedInvoices[h] === "Cancelled")
    && result.noticeCardMatches && result.backup.pledgeState === "SETTLED" && result.backup.payout === PROMISE.toString() && result.makerPayment === "Success"
    && opened[waiter.handle][0]?.text === "a backup comic, made on call" && opened[waiter.handle][0]?.backup === maker.handle
    && ms.filter((m) => m !== waiter).every((m) => opened[m.handle][0]?.text === `for ${m.handle}, from ${opened[m.handle][0]?.from}`)
    && result.liveTlcs === 0
    && result.deltas.n8340 === PROMISE && result.deltas.n8342 === -PROMISE && result.deltas.hub === 0n
    && result.deltas.hubOnchain < 0n && result.deltas.hubOnchain > -CKB;
  result.driverErrors = errors;
} catch (e) {
  result.pass = false;
  result.error = e instanceof Error ? e.stack ?? e.message : String(e);
  result.driverErrors = errors;
} finally {
  say(result.pass ? "PASS" : "FAIL", { error: result.error });
  appendFileSync(path.join(here, "results.jsonl"), JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
  server.close();
  process.exit(result.pass ? 0 : 1);
}
