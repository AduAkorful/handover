// E9: subcontracting through the real hub on the testnet nodes. A deliverer hands a paid
// request to a subcontractor for a margin; the subcontractor delivers; the payout chains on
// the buyer's one payment hash:
//
//   buyer ──hold H──▶ hub ──hold H (12 h)──▶ subcontractor ──margin, hold H (220 min)──▶ deliverer
//
// The deliverer's device releases P only after the subcontractor's signed "payout held"
// statement and only for exactly the sealed margin amount. Then the subcontractor learns P,
// settles, the hub learns P, settles the buyer, and the buyer opens the file.
//
// Three local nodes exist (infra/local/fiber.sh), so as in E8 the deliverer's node (8342) also
// pays as the buyer; the subcontractor is node 8340; the hub is 8341 running the real backend
// in this process. With --probe, the hub's node tries to pay the margin invoice itself, by
// hash, one shannon over the agreed margin, to learn P. fnn refuses: the hub's own payout on H
// is still in flight and a node runs one payment per hash. (A hub with a second node could
// send it; the deliverer's device then refuses to settle anything but the exact sealed amount,
// covered in packages/client/test/subcontract.test.ts. A 4th testnet node needs funding.)
// Everything is then cancelled and returned.
//
//   node --disable-warning=ExperimentalWarning experiments/e9/e9.ts [cycles] [--probe]
import { appendFileSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApi as createServer } from "../../apps/backend/src/api.ts";
import { openDb } from "../../apps/backend/src/db.ts";
import { Driver } from "../../apps/backend/src/driver.ts";
import { Service } from "../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../apps/backend/src/types.ts";
import {
  Buyer, createApi, Deliverer, fiberNodeInvoicer, fiberNodePayer, MemoryStore, type RequestView, verifyReceipt,
} from "../../packages/client/src/index.ts";
import { createFiberClient, type FiberClient, type Hex } from "../../packages/fiber-rpc/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROBE = process.argv.includes("--probe");
const CYCLES = Number(process.argv.find((a, i) => i >= 2 && /^\d+$/.test(a)) ?? 2);
const CKB = 1_0000_0000n;
const PRICE = 10n * CKB, MARGIN = 2n * CKB;
const t0 = Date.now();
const say = (m: string, d: object = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`, Object.keys(d).length ? JSON.stringify(d) : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Record each payment's TLC expiry cap, to compare with the expiry the next node sees.
const caps = new Map<string, number>();
function recording(name: string, n: FiberClient): FiberClient {
  return { ...n, async sendPayment(inv, t, opts) {
    if (opts?.tlcExpiryLimitMs != null) caps.set(`${name}:${(await n.parseInvoice(inv)).paymentHash}`, Date.now() + opts.tlcExpiryLimitMs);
    return n.sendPayment(inv, t, opts);
  } };
}
const hub = recording("hub", createFiberClient("http://127.0.0.1:8341"));
const subNode = recording("sub", createFiberClient("http://127.0.0.1:8340"));
const delNode = createFiberClient("http://127.0.0.1:8342");
/** Expiry of the TLCs arriving at a node on this hash. */
const arriving = async (n: FiberClient, h: Hex) =>
  (await n.listChannels()).flatMap((c) => c.pendingTlcs).filter((t) => t.paymentHash === h && t.direction === "Inbound" && !t.forwarded).map((t) => t.expiryMs);

const dir = mkdtempSync(path.join(tmpdir(), "handover-e9-"));
const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 300, heldPollMs: 1000 };
const svc = new Service(openDb(path.join(dir, "e9.db")), hub, cfg);
const errors: string[] = [];
const driver = new Driver(svc.db, hub, cfg, { info() {}, error: (m, d) => { errors.push(`${m} ${JSON.stringify(d)}`); console.error("[driver]", m, d); } });
svc.onChange = (id) => driver.kick(id);
driver.start();
const server = createServer(svc, { info() {}, error: (m, d) => console.error("[api]", m, d) }).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const api = createApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);

const tag = Date.now() % 1e6;
const ama = await Deliverer.create(api, new MemoryStore(), fiberNodeInvoicer(delNode), { handle: `e9a_${tag}`, displayName: "E9 deliverer" }, { currency: "Fibt" });
const kojo = await Deliverer.create(api, new MemoryStore(), fiberNodeInvoicer(subNode), { handle: `e9s_${tag}`, displayName: "E9 subcontractor" }, { currency: "Fibt" });
const offerId = (await ama.createOffer({ title: "Translate a letter", priceShannons: PRICE, deliveryWindowSec: 3600 })).id;
const buyer = new Buyer(api, new MemoryStore(), fiberNodePayer(delNode), { pollMs: 300 });

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(300);
  }
}
/** TLCs still live on this hash. A removed one stays listed as RemoveAckConfirmed until the channel's next update. */
async function tlcsOn(h: Hex) {
  let n = 0;
  for (const node of [hub, subNode, delNode]) for (const c of await node.listChannels()) n += c.pendingTlcs.filter((t) => t.paymentHash === h && !/Remove/.test(t.status)).length;
  return n;
}
const balances = async () => Object.fromEntries(await Promise.all(([["sub", subNode], ["hub", hub], ["del", delNode]] as [string, FiberClient][]).map(
  async ([k, n]) => [k, (await n.listChannels()).map((c) => c.localBalance.toString())])));

async function cycle(i: number) {
  const r: Record<string, unknown> = { cycle: i };
  const asked = await buyer.ask({ handle: ama.handle, offerId, text: `E9 #${i}: translate "Thank you for the letter" into French` });
  const H = asked.paymentHash as Hex;
  r.hash = H;
  await buyer.pay(asked.invoice);
  await buyer.waitFor(asked.requestId, (v) => v.state === "OPEN", { timeoutMs: 60_000 });
  const id = asked.requestId;
  const open: RequestView = await api.request(id);
  r.buyerHoldHours = +(((open.holdExpiresAt ?? 0) - Date.now()) / 3600_000).toFixed(2);

  await ama.subcontract(id, { subHandle: kojo.handle, marginShannons: MARGIN });
  const item = (await kojo.inbox()).find((x) => x.request.id === id);
  if (item?.role !== "subcontractor" || !item.text?.includes("Thank you")) throw new Error("subcontractor could not read the handoff");
  const refused = await ama.deliver(id, { data: new TextEncoder().encode("x") }).then(() => "accepted", (e) => String(e.message));
  r.delivererBlocked = /handed to/.test(refused);

  const tDeliver = Date.now();
  await kojo.deliver(id, {
    data: new TextEncoder().encode("Merci pour la lettre."),
    preview: { mime: "text/plain", data: new TextEncoder().encode("Merci") },
  });

  const steps: string[] = [];
  let probe: Hex | null = null;
  const seen: Record<string, number> = {};
  for (let n = 0; ; n++) {
    for (const [who, d] of [["sub", kojo], ["del", ama]] as const) {
      // Each node's incoming TLC must expire no later than the payer's cap; look before each tick settles it.
      for (const [k, n] of [["sub", subNode], ["del", delNode]] as const)
        if (seen[k] == null) { const e = await arriving(n, H); if (e.length) seen[k] = Math.max(...e); }
      for (const s of await d.tick()) steps.push(`${((Date.now() - tDeliver) / 1000).toFixed(2)}s ${who}: ${s.did}`);
    }
    if (PROBE && (await delNode.getInvoice(H))?.status === "Open") {
      // The hub's node knows H, the deliverer's node and the agreed margin, not the sealed amount.
      const inv = await delNode.getInvoice(H);
      const pk = inv!.invoice.payeePublicKey!;
      const res = await rpc(8341, "send_payment", { target_pubkey: pk, amount: hx(MARGIN + 1n), payment_hash: H, final_tlc_expiry_delta: hx(220n * 60_000n) });
      probe = H;
      r.probeError = res.error?.message ?? null;
      steps.push(`probe: hub paid ${MARGIN + 1n} by hash (${res.error?.message ?? res.result?.status})`);
      break;
    }
    if ((await api.request(id)).state === "DELIVERED") break;
    if (n > 600) throw new Error(`stuck: ${steps.join(" | ")}`);
    await sleep(200);
  }
  r.steps = steps;
  const hrs = (t?: number) => (t == null ? null : +((t - tDeliver) / 3600_000).toFixed(2));
  // Hours after delivery: the buyer's hold, the hub's cap and what the subcontractor saw,
  // the subcontractor's cap and what the deliverer saw (the margin crosses the hub, one hop).
  r.expiryHours = {
    buyerHold: hrs((await api.request(id)).holdExpiresAt ?? undefined),
    hubCap: hrs(caps.get(`hub:${H}`)), subIncoming: hrs(seen.sub),
    subCap: hrs(caps.get(`sub:${H}`)), delIncoming: hrs(seen.del),
  };
  r.capsHeld = seen.sub != null && seen.sub <= caps.get(`hub:${H}`)! + 60_000 && (PROBE || (seen.del != null && seen.del <= caps.get(`sub:${H}`)! + 60_000));

  if (PROBE) {
    // Nothing was released: P is unknown to the hub. Return everything.
    r.hubLearnedP = (await hub.getPayment(H))?.preimage != null;
    r.delivererInvoice = (await delNode.getInvoice(H))?.status;
    await delNode.cancelInvoice(H);
    await subNode.cancelInvoice(H);
    const v = await buyer.waitFor(id, (x: any) => x.state === "RELEASED", { timeoutMs: 180_000 });
    r.outcome = v.state;
    r.stuckTlcs = await until("no TLCs on H", async () => ((await tlcsOn(H)) === 0 ? "0" : null), 60_000).then(Number);
    return r;
  }

  r.deliverToSettledMs = Date.now() - tDeliver;
  const opened = await buyer.open(id);
  r.opened = new TextDecoder().decode(opened.data);
  const receipt = await buyer.receipt(id);
  r.receiptOk = (await verifyReceipt(receipt)).ok && receipt.subcontract?.handle === kojo.handle;
  const sInv = await subNode.getInvoice(H), dInv = await delNode.getInvoice(H);
  r.invoices = { hub: (await hub.getInvoice(H))?.status, sub: sInv?.status, del: dInv?.status };
  r.marginPaid = dInv?.invoice.amount?.toString();
  r.finalDeltas = { subPayoutMin: (sInv?.invoice.finalExpiryDeltaMs ?? 0) / 60_000, delMarginMin: (dInv?.invoice.finalExpiryDeltaMs ?? 0) / 60_000 };
  r.fees = { hubPayout: (await hub.getPayment(H))?.feeShannons.toString(), subMargin: (await subNode.getPayment(H))?.feeShannons.toString() };
  r.stuckTlcs = await until("no TLCs on H", async () => ((await tlcsOn(H)) === 0 ? "0" : null), 60_000).then(Number);
  return r;
}

const hx = (n: bigint) => "0x" + n.toString(16);
async function rpc(port: number, method: string, params: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [params] }),
  });
  return res.json();
}

const result: Record<string, unknown> = { at: new Date().toISOString(), mode: PROBE ? "probe" : "honest", cycles: CYCLES, runs: [] as unknown[] };
try {
  result.before = await balances();
  for (let i = 1; i <= CYCLES; i++) {
    const r = await cycle(i);
    (result.runs as unknown[]).push(r);
    say(`cycle ${i} done`, r);
  }
  result.after = await balances();
  const runs = result.runs as any[];
  result.pass = PROBE
    ? runs.every((r) => r.hubLearnedP === false && r.outcome === "RELEASED" && r.stuckTlcs === 0 && /session already exists/i.test(r.probeError ?? "") && r.capsHeld)
    : runs.every((r) => r.receiptOk && r.capsHeld && r.delivererBlocked && r.opened === "Merci pour la lettre." && r.stuckTlcs === 0
      && r.invoices.hub === "Paid" && r.invoices.sub === "Paid" && r.invoices.del === "Paid");
  result.driverErrors = errors;
} catch (e) {
  result.pass = false;
  result.error = e instanceof Error ? e.message : String(e);
  result.driverErrors = errors;
} finally {
  say(result.pass ? "PASS" : "FAIL", result);
  appendFileSync(path.join(here, "results.jsonl"), JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
  driver.stop();
  server.close();
  process.exit(result.pass ? 0 : 1);
}
