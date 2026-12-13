// The web app's flows against the real API, engine and driver over HTTP, with a fake hub node.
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
import { DEFAULT_CONFIG } from "../../../apps/backend/src/types.ts";
import { FakeFiber } from "../../../apps/backend/test/fake-fiber.ts";
import { generateEd25519, type Hex, type KeyPair, makerMessage, sign } from "../../crypto/src/handover.ts";
import {
  ApiError, Buyer, createApi, Deliverer, externalWalletPayer, fiberNodeInvoicer, MemoryStore, type Payer, VerificationError, verifiedReviews,
} from "../src/index.ts";

const te = new TextEncoder(), td = new TextDecoder();
const quiet = { info() {}, error() {} };
const PRICE = 10_0000_0000n;

let fiber: FakeFiber, driver: Driver, server: ReturnType<typeof createServer>, base: string;
let deliverer: Deliverer, offerId: number;

/** The buyer's wallet: pays by making the fake hub node hold the payment; knows the preimage once settled. */
const walletPayer = (): Payer => ({
  async pay(invoice) { fiber.buyerPays(invoice.slice(4) as Hex); },
  async preimage(h) { return fiber.invoices.get(h)?.status === "Paid" ? fiber.deliverer.get(h) ?? null : null; },
});
const external = () => externalWalletPayer((inv) => fiber.buyerPays(inv.slice(4) as Hex));

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "handover-client-"));
  const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 5, heldPollMs: 5 };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  const svc = new Service(db, fiber, cfg);
  driver = new Driver(db, fiber, cfg, quiet);
  svc.onChange = (id) => driver.kick(id);
  driver.start();
  server = createServer(svc, quiet).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  deliverer = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(fiber), { handle: "ama", displayName: "Ama" }, { currency: "Fibt" });
  offerId = (await deliverer.createOffer({ title: "Birthday video", priceShannons: PRICE, deliveryWindowSec: 3600 })).id;
});

afterEach(() => {
  driver.stop();
  server.close();
});

const buyerWith = (payer: Payer, api = createApi(base)) => new Buyer(api, new MemoryStore(), payer, { pollMs: 5 });

async function paidRequest(buyer: Buyer, text = "A video for Kofi, please") {
  const r = await buyer.ask({ handle: "ama", offerId, text });
  await buyer.pay(r.invoice);
  await buyer.waitFor(r.requestId, (v) => v.state === "OPEN", { timeoutMs: 5000 });
  return r.requestId;
}

const work = { data: te.encode("the full video"), preview: { mime: "text/plain", data: te.encode("first 3 seconds") } };

test("ask, pay, read, deliver, open, review: the whole loop", async () => {
  const buyer = buyerWith(walletPayer());
  const id = await paidRequest(buyer);

  const [item] = await deliverer.inbox();
  assert.equal(item.request.id, id);
  assert.equal(item.text, "A video for Kofi, please");
  await deliverer.deliver(id, work);

  const v = await buyer.waitForOutcome(id, { timeoutMs: 5000 });
  assert.equal(v.state, "DELIVERED");
  const preview = await buyer.preview(id);
  assert.equal(td.decode(preview!.data), "first 3 seconds");
  const opened = await buyer.open(id);
  assert.equal(td.decode(opened.data), "the full video");
  assert.equal(opened.preimageSource, "wallet");

  const receipt = await buyer.review(id, { rating: 5, text: "He loved it", showPreview: true });
  assert.equal(receipt.review!.rating, 5);
  const page = await verifiedReviews(createApi(base), "ama");
  assert.equal(page.verifiedCount, 1);
  assert.equal(page.verifiedAverage, 5);
  assert.equal(td.decode(page.reviews[0].preview!.data), "first 3 seconds");
  assert.deepEqual((await buyer.myRequests()).map((r) => r.requestId), [id]);
});

test("an external wallet: the hub's preimage is used, after checking it", async () => {
  const buyer = buyerWith(external());
  const id = await paidRequest(buyer);
  await deliverer.deliver(id, { data: te.encode("done") });
  await buyer.waitForOutcome(id, { timeoutMs: 5000 });
  const opened = await buyer.open(id);
  assert.equal(td.decode(opened.data), "done");
  assert.equal(opened.preimageSource, "hub");
  assert.equal(await buyer.preview(id), null);
});

test("a dishonest hub is caught: swapped keys, preimage, deliverable or preview", async () => {
  type Tamper = (url: string, body: any) => any;
  let tamper: Tamper = (_u, b) => b;
  let swapBlob = false;
  const tampering: typeof fetch = async (input, init) => {
    const url = String(input);
    const res = await fetch(input, init);
    if (url.endsWith("/deliverable") && swapBlob) return new Response(new Uint8Array(200));
    if (!/\/requests\/\d+$/.test(url) || init?.method === "POST") return res;
    return Response.json(tamper(url, await res.json()));
  };
  const buyer = buyerWith(external(), createApi(base, tampering));
  const id = await paidRequest(buyer);
  await deliverer.deliver(id, work);
  await buyer.waitForOutcome(id, { timeoutMs: 5000 });

  const other = "0x" + "11".repeat(32);
  const cases: [string, Tamper, boolean][] = [
    ["deliverer's key", (_u, b) => ({ ...b, deliverer: { ...b.deliverer, signingPublicKey: other } }), false],
    ["preimage", (_u, b) => ({ ...b, preimage: other }), false],
    ["preview", (_u, b) => ({ ...b, preview: { mime: "text/plain", data: btoa("something else") } }), false],
    ["deliverable", (_u, b) => b, true],
  ];
  for (const [what, t, blob] of cases) {
    tamper = t;
    swapBlob = blob;
    await assert.rejects(buyer.open(id), VerificationError, what);
  }
  tamper = (_u, b) => ({ ...b, preview: { mime: "text/plain", data: btoa("something else") } });
  await assert.rejects(buyer.preview(id), VerificationError);
  tamper = (_u, b) => b;
  swapBlob = false;
  assert.equal(td.decode((await buyer.open(id)).data), "the full video");
});

test("decline: the buyer is released and there is nothing to open", async () => {
  const buyer = buyerWith(walletPayer());
  const id = await paidRequest(buyer);
  await deliverer.decline(id);
  const v = await buyer.waitForOutcome(id, { timeoutMs: 5000 });
  assert.equal(v.state, "RELEASED");
  assert.equal(v.releaseReason, "declined");
  await assert.rejects(buyer.open(id), /RELEASED/);
});

test("only the maker can decline their requests or post offers in their name", async () => {
  const id = await paidRequest(buyerWith(walletPayer()));
  const api = createApi(base), me = (await api.profile("ama")).id;
  const other = await generateEd25519();
  const signed = async (key: KeyPair, action: "offer" | "decline", body: object, time = Date.now()) => {
    const payload = JSON.stringify(body);
    return { payload, time, signature: await sign(key, await makerMessage({ delivererId: me, action, payload, time })) };
  };
  const refused = (p: Promise<unknown>) => assert.rejects(p, (e: ApiError) => e instanceof ApiError && e.status === 401);
  const offer = { title: "Not mine", price: "1", deliveryWindowSec: 3600 };
  await refused(api.decline(id, {} as never));
  await refused(api.decline(id, await signed(other, "decline", { requestId: id })));
  await refused(api.createOffer({ delivererId: me, ...offer } as never));
  await refused(api.createOffer({ delivererId: me, ...(await signed(other, "offer", offer)) }));

  const mine: KeyPair = (deliverer as any).s.ed25519;
  await refused(api.decline(id, await signed(mine, "decline", { requestId: id + 1 })));
  await refused(api.decline(id, await signed(mine, "offer", { requestId: id })));
  await refused(api.decline(id, await signed(mine, "decline", { requestId: id }, Date.now() - 600_000)));
  await refused(api.decline(id, { ...(await signed(mine, "decline", { requestId: 0 })), payload: JSON.stringify({ requestId: id }) }));
  assert.equal((await api.request(id)).state, "OPEN");
  assert.equal((await api.decline(id, await signed(mine, "decline", { requestId: id }))).state, "RELEASED");
});

test("deliverer device: reload checks keys, hashes are topped up without overlap", async () => {
  const api = createApi(base);
  assert.equal((await api.profile("ama")).freeSlots, 50);
  await deliverer.topUp(20);
  const p = await api.profile("ama");
  assert.equal(p.freeSlots, 70);
  assert.equal(p.nextSlot, 70);
  await deliverer.ensureSlots(); // enough free: no upload
  assert.equal((await api.profile("ama")).freeSlots, 70);
  await assert.rejects(Deliverer.load(api, new MemoryStore(), fiberNodeInvoicer(fiber), "ama", { currency: "Fibt" }), /no deliverer/);
  await assert.rejects(deliverer.createOffer({ title: "too long", priceShannons: 1n, deliveryWindowSec: 30 * 86400 }), ApiError);
});

test("a pool: three devices back it, one delivery, each opens it and reviews", async () => {
  const poolOffer = (await deliverer.createOffer({ title: "Group shout-out", priceShannons: PRICE, goalShannons: 3n * PRICE, deliveryWindowSec: 3600 })).id;
  const [a, b, cc] = [buyerWith(walletPayer()), buyerWith(external()), buyerWith(walletPayer())];
  const started = await a.startPool({ handle: "ama", offerId: poolOffer, text: "Shout out the Thursday run club", amountShannons: PRICE, fundingPeriodSec: 86_400 });
  const id = started.requestId;
  await a.pay(started.invoice);
  await a.waitFor(id, (v) => v.state === "COLLECTING", { timeoutMs: 5000 });
  // A device backs a pool only once.
  await assert.rejects(a.back({ requestId: id, amountShannons: PRICE }), /already backs/);
  for (const [buyer, amount] of [[b, PRICE], [cc, 2n * PRICE]] as const) {
    const r = await buyer.back({ requestId: id, amountShannons: amount });
    await buyer.pay(r.invoice);
  }
  const funded = await a.waitFor(id, (v) => v.state === "FUNDED", { timeoutMs: 5000 });
  assert.equal(funded.backers, 3);
  assert.equal(funded.mine.status, "Reserved");

  const [item] = await deliverer.inbox();
  assert.equal(item.request.id, id);
  assert.equal(item.text, "Shout out the Thursday run club");
  await deliverer.deliver(id, work);

  for (const [i, buyer] of [a, b, cc].entries()) {
    const v = await buyer.waitForOutcome(id, { timeoutMs: 5000 });
    assert.equal(v.mine.state, "SETTLED");
    assert.equal(td.decode((await buyer.preview(id))!.data), "first 3 seconds");
    const opened = await buyer.open(id);
    assert.equal(td.decode(opened.data), "the full video");
    assert.equal(opened.preimageSource, i === 1 ? "hub" : "wallet");
    await buyer.review(id, { rating: 4, text: `backer ${i}`, showPreview: false });
  }
  const page = await verifiedReviews(createApi(base), "ama");
  assert.equal(page.verifiedCount, 3);
  assert.equal(page.verifiedAverage, 4);
  const done = await a.waitFor(id, (v) => v.state === "DELIVERED", { timeoutMs: 5000 });
  assert.equal(done.settledCount, 3);
});

test("a pool: a backer takes their pledge back before delivery", async () => {
  const poolOffer = (await deliverer.createOffer({ title: "Group shout-out", priceShannons: PRICE, goalShannons: 5n * PRICE, deliveryWindowSec: 3600 })).id;
  const a = buyerWith(walletPayer()), b = buyerWith(walletPayer());
  const r = await a.startPool({ handle: "ama", offerId: poolOffer, text: "Shout out", amountShannons: PRICE, fundingPeriodSec: 86_400 });
  await a.pay(r.invoice);
  await a.waitFor(r.requestId, (v) => v.state === "COLLECTING", { timeoutMs: 5000 });
  const j = await b.back({ requestId: r.requestId, amountShannons: PRICE });
  await b.pay(j.invoice);
  await b.waitFor(r.requestId, (v) => v.mine.state === "HELD", { timeoutMs: 5000 });
  await b.leave(r.requestId);
  const v = await b.waitForOutcome(r.requestId, { timeoutMs: 5000 });
  assert.equal(v.mine.state, "RELEASED");
  assert.equal(v.mine.releaseReason, "backer_left");
  assert.equal(v.backers, 1);
  // Someone else's device can't leave for them.
  await assert.rejects(buyerWith(walletPayer()).leave(r.requestId), /no keys/);
});
