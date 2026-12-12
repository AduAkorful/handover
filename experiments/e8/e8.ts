// E8: subcontracting on one payment hash. Can a payout run hub → subcontractor → deliverer
// on the buyer's hash, so all three are paid in one step?
//
// fnn allows one outgoing payment per hash per node (checked 2026-12-08: a second
// send_payment on the same hash fails with "Payment session already exists", even after the
// first succeeded). So the hub can't pay the deliverer and the subcontractor separately on
// the buyer's hash. Instead the payout is a chain:
//
//   buyer ──hold H──▶ hub ──hold H──▶ subcontractor ──pays H──▶ deliverer (knows P)
//
// The subcontractor's node holds the hub's payment (it doesn't know P), pays the deliverer's
// margin invoice on H, learns P from that payment, and settles. The hub learns P from its
// payment to the subcontractor and settles the buyer's hold. The deliverer is paid first and
// can't be skipped; the subcontractor can't be paid without paying the deliverer.
//
// Only three local nodes exist, so the deliverer node also plays the buyer: it pays the hub's
// hold invoice and later receives the margin on the same hash. The subcontractor is the
// "buyer" node. The margin payment routes subcontractor → hub → deliverer, so the hub also
// forwards a TLC on H while holding its own invoice and payment on H.
//
//   node --disable-warning=ExperimentalWarning experiments/e8/e8.ts [cycles]
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { createFiberClient, type FiberClient, type Hex } from "../../packages/fiber-rpc/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const CYCLES = Number(process.argv[2] ?? 3);
const CKB = 1_0000_0000n;
const PRICE = 10n * CKB, PAYOUT = 9n * CKB, MARGIN = 2n * CKB;
const H_MS = 3600_000;

const hub = createFiberClient("http://127.0.0.1:8341");
const sub = createFiberClient("http://127.0.0.1:8340");
const del = createFiberClient("http://127.0.0.1:8342");
const t0 = Date.now();
const say = (m: string, d: object = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`, Object.keys(d).length ? JSON.stringify(d) : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(300);
  }
}

const status = async (n: FiberClient, h: Hex) => (await n.getInvoice(h))?.status;
/** TLCs still open on this hash (other runs may leave holds of their own on these channels). */
async function pendingTlcs(h?: Hex) {
  let n = 0;
  for (const node of [hub, sub, del]) for (const c of await node.listChannels()) n += c.pendingTlcs.filter((t) => !h || t.paymentHash === h).length;
  return n;
}

async function cycle(i: number) {
  const P = ("0x" + randomBytes(32).toString("hex")) as Hex;
  const H = ("0x" + createHash("sha256").update(Buffer.from(P.slice(2), "hex")).digest("hex")) as Hex;
  const r: Record<string, unknown> = { cycle: i, hash: H };
  const ts = Date.now();

  // 1. The buyer pays the hub's hold invoice. Holds shrink along the chain so each node
  //    settles its incoming TLC well before it expires.
  const hubInv = await hub.newHoldInvoice({ amount: PRICE, currency: "Fibt", paymentHash: H, expirySec: 900, finalExpiryDeltaMs: 24 * H_MS });
  await del.sendPayment(hubInv.address, 60);
  await until("hub invoice Received", async () => (await status(hub, H)) === "Received");
  r.held = Date.now() - ts;

  // 2. Delivery: the subcontractor's hold invoice (no preimage) and the deliverer's margin invoice.
  const subInv = await sub.newHoldInvoice({ amount: PAYOUT, currency: "Fibt", paymentHash: H, expirySec: 900, finalExpiryDeltaMs: 8 * H_MS });
  const delInv = await del.newInvoice({ amount: MARGIN, currency: "Fibt", preimage: P, expirySec: 900 });
  if (delInv.invoice.paymentHash !== H || subInv.invoice.paymentHash !== H) throw new Error("hash mismatch");

  // 3. The hub pays the subcontractor; it stays held there.
  const tPay = Date.now();
  await hub.sendPayment(subInv.address, 60);
  await until("subcontractor invoice Received", async () => (await status(sub, H)) === "Received");
  r.subHeld = Date.now() - tPay;

  // 4. The subcontractor pays the deliverer's margin on the same hash and learns P.
  await sub.sendPayment(delInv.address, 60);
  const subPay = await until("subcontractor payment Success", async () => {
    const p = await sub.getPayment(H);
    if (p?.status === "Failed") throw new Error(`margin payment failed: ${p.failedError}`);
    return p?.status === "Success" && p;
  });
  if (subPay.preimage !== P) throw new Error("subcontractor learned the wrong preimage");
  r.marginPaid = Date.now() - tPay;

  // 5. The subcontractor settles; the hub's payment succeeds and returns P.
  await sub.settleInvoice(H, subPay.preimage);
  const hubPay = await until("hub payment Success", async () => {
    const p = await hub.getPayment(H);
    if (p?.status === "Failed") throw new Error(`hub payment failed: ${p.failedError}`);
    return p?.status === "Success" && p;
  });
  if (hubPay.preimage !== P) throw new Error("hub learned the wrong preimage");

  // 6. The hub settles the buyer's hold.
  await hub.settleInvoice(H, hubPay.preimage);
  await until("hub invoice Paid", async () => (await status(hub, H)) === "Paid");
  await until("buyer payment Success", async () => (await del.getPayment(H))?.status === "Success");
  await until("subcontractor invoice Paid", async () => (await status(sub, H)) === "Paid");
  await until("deliverer invoice Paid", async () => (await status(del, H)) === "Paid");
  r.allSettled = Date.now() - tPay;
  r.stuckTlcs = await until("no pending TLCs", async () => ((await pendingTlcs(H)) === 0 ? "0" : null), 30_000).then(Number);
  r.fees = { buyer: (await del.getPayment(H))!.feeShannons.toString(), hub: hubPay.feeShannons.toString(), sub: subPay.feeShannons.toString() };
  return r;
}

const result: Record<string, unknown> = { at: new Date().toISOString(), cycles: CYCLES, runs: [] as unknown[] };
const bal = async () => Object.fromEntries(await Promise.all(([["hub", hub], ["sub", sub], ["del", del]] as const).map(async ([k, n]) =>
  [k, (await n.listChannels()).map((c) => c.localBalance.toString())])));
try {
  result.before = await bal();
  for (let i = 1; i <= CYCLES; i++) {
    const r = await cycle(i);
    (result.runs as unknown[]).push(r);
    say(`cycle ${i} PASS`, r);
  }
  result.after = await bal();
  result.pass = true;
} catch (e) {
  result.pass = false;
  result.error = e instanceof Error ? e.message : String(e);
  result.pendingTlcsAll = await pendingTlcs().catch(() => "?");
} finally {
  say(result.pass ? "PASS" : "FAIL", result);
  appendFileSync(path.join(here, "results.jsonl"), JSON.stringify(result) + "\n");
}
