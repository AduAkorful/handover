// Subcontracting (E) against the real API, engine and driver over HTTP. The hub's node is the
// FakeFiber; the deliverer and the subcontractor each have a small fake node of their own.
// Payments chain on one hash, as on fnn: a payment to a hold invoice stays in flight until the
// payee settles it with the preimage, which the payer then learns.
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createApi as createServer } from "../../../apps/backend/src/api.ts";
import { openDb } from "../../../apps/backend/src/db.ts";
import { Driver } from "../../../apps/backend/src/driver.ts";
import { Service } from "../../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG, type HubConfig } from "../../../apps/backend/src/types.ts";
import { FakeFiber } from "../../../apps/backend/test/fake-fiber.ts";
import { paymentHashOf } from "../../crypto/src/slots.ts";
import type { Hex } from "../../crypto/src/handover.ts";
import { HOP_EXPIRY_DELTA_MS, type InvoiceStatus, type ParsedInvoice, type PaymentInfo } from "../../fiber-rpc/src/index.ts";
import {
  ApiError, Buyer, createApi, Deliverer, externalWalletPayer, fiberNodeInvoicer, type HoldNode, MemoryStore, SUBCONTRACT, VerificationError,
  verifyReceipt,
} from "../src/index.ts";

const te = new TextEncoder(), td = new TextDecoder();
const quiet = { info() {}, error() {} };
const CKB = 1_0000_0000n;
const PRICE = 10n * CKB; // payout 9 CKB at 90%
const MARGIN = 2n * CKB;

interface FakeInvoice { address: string; status: InvoiceStatus; invoice: ParsedInvoice; tlcs: { amount: bigint; expiryMs: number }[]; payers: PaymentInfo[] }

/** A person's own node: hold invoices, paying, settling. Payments route by the invoice's `node`. */
class FakeNode implements HoldNode {
  invoices = new Map<string, FakeInvoice>();
  payments = new Map<string, PaymentInfo>();
  readonly name: string;
  readonly net: Map<string, FakeNode>;
  constructor(name: string, net: Map<string, FakeNode>) {
    this.name = name;
    this.net = net;
    net.set(name, this);
  }
  async holdInvoice(p: { amount: bigint; paymentHash: Hex; currency: any; expirySec: number; finalExpiryDeltaMs: number }) {
    if (this.invoices.has(p.paymentHash)) throw new Error("new_invoice: invoice already exists");
    const address = `del:${JSON.stringify({ hash: p.paymentHash, amount: p.amount.toString(), currency: p.currency, final: p.finalExpiryDeltaMs, expiry: p.expirySec, node: this.name })}`;
    this.invoices.set(p.paymentHash, { address, status: "Open", invoice: await this.inspect(address), tlcs: [], payers: [] });
    return address;
  }
  async invoice(h: Hex) {
    const i = this.invoices.get(h);
    return i ? { address: i.address, status: i.status, invoice: i.invoice } : null;
  }
  async settle(h: Hex, preimage: Hex) {
    const i = this.invoices.get(h);
    if (!i || i.status !== "Received") throw new Error(`settle_invoice: invoice is ${i?.status}`);
    if (paymentHashOf(preimage) !== h) throw new Error("settle_invoice: Hash mismatch");
    i.status = "Paid";
    for (const p of i.payers) Object.assign(p, { status: "Success", preimage });
  }
  async cancel(h: Hex) {
    const i = this.invoices.get(h)!;
    i.status = "Cancelled";
    for (const p of i.payers) Object.assign(p, { status: "Failed", failedError: "IncorrectOrUnknownPaymentDetails" });
  }
  async inspect(address: string): Promise<ParsedInvoice> {
    const j = JSON.parse(address.slice(4));
    return {
      currency: j.currency, amount: BigInt(j.amount), paymentHash: j.hash, timestampMs: Date.now(), expirySec: j.expiry ?? 3600,
      payeePublicKey: j.node, hashAlgorithm: "sha256", udtTypeScript: null, finalExpiryDeltaMs: j.final ?? 9_600_000,
    };
  }
  limits = new Map<string, number>();
  async pay(address: string, opts?: { tlcExpiryLimitMs?: number }) {
    const j = JSON.parse(address.slice(4));
    const prev = this.payments.get(j.hash);
    if (prev && prev.status !== "Failed") throw new Error("send_payment: Payment session already exists");
    if (opts?.tlcExpiryLimitMs != null) this.limits.set(j.hash, opts.tlcExpiryLimitMs);
    this.payments.set(j.hash, receive(this.net, address, BigInt(j.amount), opts?.tlcExpiryLimitMs));
  }
  async payment(h: Hex) {
    const p = this.payments.get(h);
    return p ? { ...p } : null;
  }
  async incoming(h: Hex) {
    const i = this.invoices.get(h);
    return i?.status === "Received" ? [...i.tlcs] : [];
  }
}

/**
 * A payment arriving at the node named in the invoice. Less than the invoice amount is refused,
 * as fnn does. Its TLC expires at the final delta plus one 4 h hop, or at the payer's cap,
 * which must allow that much.
 */
function receive(net: Map<string, FakeNode>, address: string, amount: bigint, limitMs?: number): PaymentInfo {
  const j = JSON.parse(address.slice(4));
  const span = (j.final ?? 9_600_000) + HOP_EXPIRY_DELTA_MS;
  if (limitMs != null && limitMs < span) throw new Error("send_payment: Failed to build route, PathFind error: no path found");
  const pay: PaymentInfo = { paymentHash: j.hash, status: "Inflight", preimage: null, failedError: null, feeShannons: 0n };
  const i = net.get(j.node)?.invoices.get(j.hash);
  if (!i || i.status === "Paid" || i.status === "Cancelled" || amount < i.invoice.amount!) {
    Object.assign(pay, { status: "Failed", failedError: "IncorrectOrUnknownPaymentDetails" });
    return pay;
  }
  i.status = "Received";
  i.tlcs.push({ amount, expiryMs: Date.now() + Math.min(limitMs ?? span, span) });
  i.payers.push(pay);
  return pay;
}

let fiber: FakeFiber, svc: Service, driver: Driver, server: ReturnType<typeof createServer>, base: string, cfg: HubConfig;
let net: Map<string, FakeNode>, aNode: FakeNode, sNode: FakeNode;
let ama: Deliverer, kojo: Deliverer, offerId: number;

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "handover-sub-"));
  cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 5, heldPollMs: 5 };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  net = new Map();
  aNode = new FakeNode("ama", net);
  sNode = new FakeNode("kojo", net);
  // The hub pays a subcontractor's hold invoice through the fake network; anything else as before.
  fiber.router = (address, limitMs) => {
    const j = JSON.parse(address.slice(4));
    return j.node && net.has(j.node) ? receive(net, address, BigInt(j.amount), limitMs) : undefined;
  };
  svc = new Service(db, fiber, cfg);
  driver = new Driver(db, fiber, cfg, quiet);
  svc.onChange = (id) => driver.kick(id);
  driver.start();
  server = createServer(svc, quiet).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Ordinary payout invoices still come from the hub's fake (Mode A); hold work uses each person's node.
  const invoicer = (node: FakeNode) => ({ invoice: fiberNodeInvoicer(fiber).invoice, hold: node });
  ama = await Deliverer.create(createApi(base), new MemoryStore(), invoicer(aNode), { handle: "ama", displayName: "Ama" }, { currency: "Fibt" });
  kojo = await Deliverer.create(createApi(base), new MemoryStore(), invoicer(sNode), { handle: "kojo", displayName: "Kojo" }, { currency: "Fibt" });
  offerId = (await ama.createOffer({ title: "Translate a letter", priceShannons: PRICE, deliveryWindowSec: 3600 })).id;
});

afterEach(() => {
  driver.stop();
  server.close();
});

const buyerFor = () => new Buyer(createApi(base), new MemoryStore(), externalWalletPayer((inv) => fiber.buyerPays(inv.slice(4) as Hex)), { pollMs: 5 });

async function paidRequest(buyer: Buyer, text = "Translate this letter into French") {
  const r = await buyer.ask({ handle: "ama", offerId, text });
  await buyer.pay(r.invoice);
  await buyer.waitFor(r.requestId, (v) => v.state === "OPEN", { timeoutMs: 5000 });
  return r;
}

/** Both devices online: tick until the request settles (or give up). */
async function runUntilDelivered(buyer: Buyer, id: number) {
  const log: string[] = [];
  for (let i = 0; i < 200; i++) {
    for (const [who, d] of [["kojo", kojo], ["ama", ama]] as const)
      for (const s of await d.tick()) log.push(`${who}: ${s.did}`);
    const v = await buyer.status(id);
    if (v.state === "DELIVERED") return log;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`not delivered; steps: ${log.join(" | ")}`);
}

const work = { data: te.encode("Cher Kofi, ..."), preview: { mime: "text/plain", data: te.encode("Cher Kofi") } };

test("hand on, deliver as the subcontractor, chain the payout: everyone is paid and the buyer opens it", async () => {
  const buyer = buyerFor();
  const { requestId: id, paymentHash: H } = await paidRequest(buyer);

  await ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN });
  const [mine] = await ama.inbox();
  assert.equal(mine.role, "deliverer");
  const [theirs] = await kojo.inbox();
  assert.equal(theirs.role, "subcontractor");
  assert.equal(theirs.text, "Translate this letter into French");
  // The handoff carried the content key, not the payment secret; the deliverer's node has no invoice yet.
  assert.equal(aNode.invoices.size, 0);

  // While it is handed on, the deliverer can't deliver it themselves.
  // It's refused on the device, before any invoice uses up the hash on the deliverer's node.
  await assert.rejects(ama.deliver(id, work), /handed to @kojo/);
  assert.equal(aNode.invoices.size, 0);
  assert.equal(fiber.deliverer.get(H), undefined);

  await kojo.deliver(id, work);
  const sInv = sNode.invoices.get(H)!;
  assert.equal(sInv.invoice.amount, 9n * CKB);
  assert.equal(sInv.invoice.finalExpiryDeltaMs, SUBCONTRACT.payoutHoldMs);

  const log = await runUntilDelivered(buyer, id);
  assert.deepEqual(log, [
    "kojo: told the deliverer the payout is held",
    "ama: sent the margin invoice",
    "kojo: paid the margin",
    "ama: settled the margin",
    "kojo: settled the payout",
  ]);

  // Money: the subcontractor's hold was paid in full, the deliverer got the margin less a small random discount.
  assert.equal(sInv.status, "Paid");
  const aInv = aNode.invoices.get(H)!;
  assert.equal(aInv.status, "Paid");
  assert.ok(aInv.invoice.amount! <= MARGIN && aInv.invoice.amount! >= MARGIN - MARGIN / 100n);
  assert.equal(aInv.invoice.finalExpiryDeltaMs, SUBCONTRACT.marginHoldMs);
  assert.equal(fiber.invoices.get(H)!.status, "Paid");

  // Each payment's TLC was capped to resolve before the hold it depends on can fail by itself.
  const { hold_expires_at: hold } = svc.db.prepare("select hold_expires_at from pledges where payment_hash = ?").get(H) as { hold_expires_at: number };
  assert.ok(fiber.limits.get(H)! <= hold - Date.now() - 160 * 60_000 - cfg.releaseMarginMs + 5_000);
  assert.ok(fiber.limits.get(H)! >= SUBCONTRACT.payoutHoldMs + HOP_EXPIRY_DELTA_MS);
  assert.ok(sNode.limits.get(H)! <= SUBCONTRACT.payoutHoldMs + HOP_EXPIRY_DELTA_MS - 160 * 60_000 - SUBCONTRACT.settleMarginMs);
  assert.ok(sNode.limits.get(H)! >= SUBCONTRACT.marginHoldMs + HOP_EXPIRY_DELTA_MS);

  // The buyer opens it as usual, and the receipt names who delivered and on whose behalf.
  const opened = await buyer.open(id);
  assert.equal(td.decode(opened.data), "Cher Kofi, ...");
  assert.equal(td.decode((await buyer.preview(id))!.data), "Cher Kofi");
  const receipt = await buyer.review(id, { rating: 5, text: "Quick and right.", showPreview: false });
  assert.equal(receipt.subcontract?.handle, "kojo");
  assert.equal(receipt.deliverer.handle, "ama");
  assert.deepEqual(await verifyReceipt(receipt), { ok: true });
});

test("the deliverer releases nothing if the margin arrives in any amount but the sealed one", async () => {
  const buyer = buyerFor();
  const { requestId: id, paymentHash: H } = await paidRequest(buyer);
  await ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN });
  await kojo.deliver(id, work);
  // Kojo's node holds the payout and says so; Ama's device makes the sealed margin invoice.
  await kojo.tick();
  assert.deepEqual((await ama.tick()).map((s) => s.did), ["sent the margin invoice"]);
  // The hub can't read the invoice, but knows the agreed margin: it pays one shannon over it to learn P.
  const inv = aNode.invoices.get(H)!;
  const probe = receive(net, inv.address, MARGIN + 1n);
  assert.equal(probe.status, "Inflight");
  const [step] = await ama.tick();
  assert.match(step.did, /not releasing/);
  assert.equal(inv.status, "Received");
  assert.equal(probe.preimage, null);
});

test("take back, decline, hand on again; after taking it back the deliverer can still deliver it", async () => {
  const buyer = buyerFor();
  const { requestId: id } = await paidRequest(buyer);
  await ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN });
  await assert.rejects(ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN }), (e) => e instanceof ApiError && e.status === 409);

  let v: any = await kojo.endSubcontract(id); // the subcontractor declines
  assert.equal(v.subcontract.state, "ENDED");
  assert.equal(v.subcontract.endedBy, "subcontractor");
  assert.equal((await kojo.inbox()).length, 0);

  await ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN });
  v = await ama.endSubcontract(id); // the deliverer takes it back
  assert.equal(v.subcontract.endedBy, "deliverer");
  await assert.rejects(kojo.deliver(id, work));

  await ama.deliver(id, work);
  assert.equal((await buyer.waitForOutcome(id, { timeoutMs: 5000 })).state, "DELIVERED");
  assert.equal(td.decode((await buyer.open(id)).data), "Cher Kofi, ...");
  const receipt = await buyer.receipt(id);
  assert.equal(receipt.subcontract, undefined);
});

test("the hub refuses bad handoffs, forged statements, and holds too short to subcontract", async () => {
  const buyer = buyerFor();
  const { requestId: id, paymentHash: H } = await paidRequest(buyer);
  const api = createApi(base);
  const v: any = await api.request(id);
  const body = (margin: bigint) => ({ subHandle: "kojo", margin: margin.toString(), handoff: Buffer.alloc(64).toString("base64"), delegation: `0x${"11".repeat(64)}` as Hex });
  const status = (p: Promise<unknown>) => p.then(() => 200, (e) => (e as ApiError).status);

  assert.equal(await status(api.subcontract(id, body(0n))), 400);
  assert.equal(await status(api.subcontract(id, body(BigInt(v.payoutAmount)))), 400);
  assert.equal(await status(api.subcontract(id, { ...body(MARGIN), subHandle: "ama" })), 400);
  assert.equal(await status(api.subcontract(id, { ...body(MARGIN), subHandle: "nobody" })), 404);
  assert.equal(await status(api.subcontract(id, body(MARGIN))), 401); // the delegation isn't Ama's signature
  assert.equal(await status(api.endSubcontract(id, { signature: `0x${"22".repeat(64)}` })), 409);

  await ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN });
  assert.equal(await status(api.endSubcontract(id, { signature: `0x${"22".repeat(64)}` })), 401);
  assert.equal(await status(api.subHeld(id, { signature: `0x${"22".repeat(64)}` })), 409); // nothing delivered yet

  await kojo.deliver(id, work);
  assert.equal(await status(api.subHeld(id, { signature: `0x${"22".repeat(64)}` })), 401);
  assert.equal(await status(api.subMargin(id, { sealedInvoice: Buffer.alloc(64).toString("base64"), signature: `0x${"22".repeat(64)}` })), 409);
  assert.equal(await status(kojo.endSubcontract(id)), 409); // delivered: too late to decline

  // A request whose hold is too short for the subcontractor's 12 h payout hold can't be handed on.
  const r2 = await paidRequest(buyer, "second");
  svc.db.prepare("update pledges set hold_expires_at = ? where payment_hash = ?")
    .run(Date.now() + cfg.subcontractHoldMs + cfg.releaseMarginMs - 60_000, r2.paymentHash);
  await assert.rejects(ama.subcontract(r2.requestId, { subHandle: "kojo", marginShannons: MARGIN }), /too close to the payment's hold limit/);
  void H;
});

test("a buyer refuses a delivery by someone the deliverer never named", async () => {
  // The buyer's view of the hub rewrites the subcontract: a different margin breaks the deliverer's signature.
  let tamper = false;
  const lying = createApi(base, async (input, init) => {
    const res = await fetch(input, init);
    if (!tamper || !/\/requests\/\d+$/.test(String(input))) return res;
    const j: any = await res.json();
    if (j.subcontract) j.subcontract.margin = "1";
    return new Response(JSON.stringify(j), { status: res.status, headers: { "content-type": "application/json" } });
  });
  const store = new MemoryStore();
  const buyer = new Buyer(lying, store, externalWalletPayer((inv) => fiber.buyerPays(inv.slice(4) as Hex)), { pollMs: 5 });
  const { requestId: id } = await paidRequest(buyer);
  await ama.subcontract(id, { subHandle: "kojo", marginShannons: MARGIN });
  await kojo.deliver(id, work);
  await runUntilDelivered(buyer, id);
  assert.equal(td.decode((await buyer.open(id)).data), "Cher Kofi, ...");
  tamper = true;
  await assert.rejects(buyer.open(id), (e) => e instanceof VerificationError && /did not hand/.test(e.message));
  await assert.rejects(buyer.preview(id), VerificationError);
});
