// E6: a pooled request on the real testnet nodes. Three pledges from the buyer node, one
// delivery, three payouts from the hub to the deliverer and three settles. Runs the real
// backend, engine and driver in-process and the client package as the devices would.
//
//   node --disable-warning=ExperimentalWarning experiments/e6/e6.ts [backers]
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
import { Buyer, createApi, Deliverer, fiberNodeInvoicer, fiberNodePayer, MemoryStore } from "../../packages/client/src/index.ts";
import { createFiberClient } from "../../packages/fiber-rpc/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKERS = Number(process.argv[2] ?? 3);
const CKB = 1_0000_0000n;
const MIN = 10n * CKB;
const t0 = Date.now();
const say = (msg: string, data: object = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`, Object.keys(data).length ? JSON.stringify(data) : "");

const hub = createFiberClient("http://127.0.0.1:8341");
const buyerNode = createFiberClient("http://127.0.0.1:8340");
const delivererNode = createFiberClient("http://127.0.0.1:8342");

const dir = mkdtempSync(path.join(tmpdir(), "handover-e6-"));
const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 500, heldPollMs: 2000 };
const svc = new Service(openDb(path.join(dir, "e6.db")), hub, cfg);
const errors: string[] = [];
const driver = new Driver(svc.db, hub, cfg, { info() {}, error: (m, d) => { errors.push(`${m} ${JSON.stringify(d)}`); console.error("[driver]", m, d); } });
svc.onChange = (id) => driver.kick(id);
driver.start();
const server = createServer(svc, { info() {}, error: (m, d) => console.error("[api]", m, d) }).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const api = createApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);

const result: Record<string, unknown> = { at: new Date().toISOString(), backers: BACKERS };
try {
  const balance = async () => (await buyerNode.listChannels())[0].localBalance;
  const before = await balance();
  const deliverer = await Deliverer.create(api, new MemoryStore(), fiberNodeInvoicer(delivererNode), {
    handle: `e6_${Date.now() % 1e6}`, displayName: "E6",
  }, { currency: "Fibt" });
  const offerId = (await deliverer.createOffer({
    title: "E6 pool", priceShannons: MIN, goalShannons: MIN * BigInt(BACKERS), deliveryWindowSec: 600,
  })).id;
  const buyers = Array.from({ length: BACKERS }, () => new Buyer(api, new MemoryStore(), fiberNodePayer(buyerNode), { pollMs: 500 }));
  const wait = { timeoutMs: 120_000 };

  const first = await buyers[0].startPool({ handle: deliverer.handle, offerId, text: "E6: pooled request on testnet", amountShannons: MIN, fundingPeriodSec: 600 });
  const id = first.requestId;
  await buyers[0].pay(first.invoice);
  await buyers[0].waitFor(id, (v) => v.state === "COLLECTING", wait);
  say("pool collecting", { id });
  for (const b of buyers.slice(1)) {
    const r = await b.back({ requestId: id, amountShannons: MIN });
    await b.pay(r.invoice);
  }
  const funded = await buyers[0].waitFor(id, (v) => v.state === "FUNDED", wait);
  say("pool funded", { backers: funded.backers, pledged: funded.pledged, holds: funded.pledges.map((p: any) => new Date(p.holdExpiresAt).toISOString()) });

  const tDeliver = Date.now();
  await deliverer.deliver(id, { data: new TextEncoder().encode("E6 deliverable: one file for every backer") });
  say("delivered; paying out");
  const opened: string[] = [];
  for (const b of buyers) {
    const v = await b.waitForOutcome(id, wait);
    if (v.mine.state !== "SETTLED") throw new Error(`backer pledge ended ${v.mine.state} (${v.mine.releaseReason})`);
    const o = await b.open(id);
    opened.push(new TextDecoder().decode(o.data));
    say("backer opened", { hash: v.mine.paymentHash.slice(0, 12), preimageFrom: o.preimageSource });
  }
  const done = await buyers[0].waitFor(id, (v) => v.state === "DELIVERED", wait);
  result.deliverToAllSettledMs = Date.now() - tDeliver;
  const invoices = await Promise.all(done.pledges.map((p: any) => hub.getInvoice(p.paymentHash)));
  const receipts = await Promise.all(buyers.map((b) => b.receipt(id)));
  const after = await balance();
  Object.assign(result, {
    requestId: id,
    state: done.state,
    settled: done.settledCount,
    hubInvoices: invoices.map((i) => i?.status),
    allOpened: opened.every((x) => x === "E6 deliverable: one file for every backer"),
    receiptsVerified: receipts.length,
    buyerSpentShannons: (before - after).toString(),
    driverErrors: errors,
  });
  result.pass = done.state === "DELIVERED" && done.settledCount === BACKERS && invoices.every((i) => i?.status === "Paid") && result.allOpened === true;
} catch (e) {
  result.pass = false;
  result.error = e instanceof Error ? e.message : String(e);
} finally {
  say(result.pass ? "PASS" : "FAIL", result);
  appendFileSync(path.join(here, "results.jsonl"), JSON.stringify(result) + "\n");
  driver.stop();
  server.close();
  process.exit(result.pass ? 0 : 1);
}
