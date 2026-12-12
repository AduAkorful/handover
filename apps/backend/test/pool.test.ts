// Pooled requests end to end against the fake hub node: backers join and pay, the pool
// fills, one delivery reaches everyone, each backer is paid out, settled and unlocked on
// their own. Also every way a pool ends without delivering.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import * as c from "../../../packages/crypto/src/handover.ts";
import { verifyReceipt } from "../../../packages/crypto/src/receipt.ts";
import { slotHashes, slotSecret } from "../../../packages/crypto/src/slots.ts";
import type { Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { openDb } from "../src/db.ts";
import { Driver } from "../src/driver.ts";
import { moveRequest, TransitionError } from "../src/engine.ts";
import { Service } from "../src/service.ts";
import { DEFAULT_CONFIG, type HubConfig, UserError } from "../src/types.ts";
import { FakeFiber } from "./fake-fiber.ts";

const SEED = new Uint8Array(32).fill(9);
const CKB = 1_0000_0000n;
const MIN = 10n * CKB;
const GOAL = 30n * CKB;
const WINDOW_SEC = 3600;
const DAY_SEC = 86_400;
const quiet = { info() {}, error() {} };
const te = new TextEncoder(), td = new TextDecoder();

let fiber: FakeFiber, svc: Service, driver: Driver, cfg: HubConfig, offerId: number, delivererId: number;
let dx: c.KeyPair, dsk: c.KeyPair;

interface Backer { b: c.KeyPair; rk: c.KeyPair; requestId: number; hash: Hex; invoice: string }

async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "handover-pool-"));
  cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs") };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  svc = new Service(db, fiber, cfg);
  driver = new Driver(db, fiber, cfg, quiet);
  dx = await c.generateX25519();
  dsk = await c.generateEd25519();
  delivererId = svc.registerDeliverer({ handle: "bea", displayName: "Bea", x25519PublicKey: dx.publicKey, signingPublicKey: dsk.publicKey }).id;
  const slots = slotHashes(SEED, 0, 20);
  for (const s of slots) fiber.deliverer.set(s.paymentHash, slotSecret(SEED, s.slot));
  await svc.addSlots(delivererId, slots, await c.sign(dsk, c.slotBatchMessage(slots)));
  offerId = svc.createOffer({
    delivererId, title: "Market-sizing review", price: MIN.toString(), goal: GOAL.toString(), pooled: true, deliveryWindowSec: WINDOW_SEC,
  }).id;
}

async function drain(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    svc.db.exec("update pledges set next_check_at = 0");
    await driver.tick();
  }
}

async function keys() {
  return { b: await c.generateX25519(), rk: await c.generateEd25519() };
}

async function start(amount = MIN, text = "Size the EU market for refillable cleaning products") {
  const k = await keys();
  const r = await svc.createPool({
    offerId, text, fundingPeriodSec: DAY_SEC, amount: amount.toString(), buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey,
  });
  return { ...k, requestId: r.requestId, hash: r.paymentHash, invoice: r.invoice } as Backer;
}

async function join(requestId: number, amount = MIN) {
  const k = await keys();
  const r = await svc.pledge(requestId, { amount: amount.toString(), buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey });
  return { ...k, requestId, hash: r.paymentHash, invoice: r.invoice } as Backer;
}

async function pays(...backers: Backer[]) {
  for (const x of backers) fiber.buyerPays(x.hash);
  await drain(3);
}

const pool = (id: number, hash?: string) => svc.view(id, hash) as ReturnType<Service["view"]> & Record<string, any>;
const pledgeState = (x: Backer) => pool(x.requestId, x.hash).mine.state;

/** A funded pool with three backers: 10 + 10 + 15 CKB against a 30 CKB goal. */
async function funded() {
  const a = await start();
  await pays(a);
  const b = await join(a.requestId);
  const cc = await join(a.requestId, 15n * CKB);
  await pays(b, cc);
  assert.equal(pool(a.requestId).state, "FUNDED");
  return { id: a.requestId, backers: [a, b, cc] };
}

/** What the deliverer's device sends for a pool: one ciphertext, then per held backer W_j, a signature and an invoice. */
async function poolDelivery(id: number, text = "TAM €2.1bn, SAM €340m. Full workings attached.", preview?: Buffer) {
  const v = pool(id);
  const ck = c.newContentKey();
  const ciphertext = Buffer.from(await c.sealPooled(ck, id, te.encode(text)));
  const backers = [];
  for (const p of v.pledges.filter((x: any) => x.state === "HELD")) {
    const preimage = await c.slotSecret(SEED, p.slot);
    assert.equal(await c.paymentHash(preimage), p.paymentHash);
    const wrappedKey = Buffer.from(await c.wrapContentKey(dx, p.buyerPublicKey, preimage, ck));
    const commitment = await c.sign(dsk, await c.commitmentMessage({
      requestId: id, paymentHash: p.paymentHash, ciphertext, wrappedKey, buyerPublicKey: p.buyerPublicKey, reviewPublicKey: p.reviewPublicKey, preview,
    }));
    backers.push({ paymentHash: p.paymentHash, wrappedKey, commitment, payoutInvoice: payoutInvoice(p.paymentHash, BigInt(p.payoutAmount)) });
  }
  return { ciphertext, backers, preview: preview ? { mime: "text/plain", data: preview } : undefined };
}

const payoutInvoice = (hash: string, amount: bigint) => `del:${JSON.stringify({ hash, amount: amount.toString() })}`;

/** A backer's device opening the delivery: check the signature naming them, unwrap, decrypt. */
async function open(x: Backer) {
  const v = pool(x.requestId, x.hash);
  const me = v.mine;
  assert.ok(me.preimage, "settled backer has the secret");
  assert.equal(await c.paymentHash(me.preimage), x.hash);
  const blob = readFileSync(svc.blobPath(x.requestId)!);
  const wrapped = Buffer.from(me.wrappedKey, "base64");
  const msg = await c.commitmentMessage({
    requestId: x.requestId, paymentHash: x.hash, ciphertext: blob, wrappedKey: wrapped, buyerPublicKey: x.b.publicKey, reviewPublicKey: x.rk.publicKey,
    preview: v.preview ? Buffer.from(v.preview.data, "base64") : undefined,
  });
  assert.ok(await c.verify(dsk.publicKey, msg, me.commitment), "deliverer signed this delivery to this backer");
  const ck = await c.unwrapContentKey(x.b, dx.publicKey, me.preimage, wrapped);
  return td.decode(await c.openPooled(ck, x.requestId, blob));
}

async function rejects(p: Promise<unknown> | (() => unknown), status: number, re?: RegExp) {
  await assert.rejects(async () => (typeof p === "function" ? p() : p), (e: unknown) => {
    assert.ok(e instanceof UserError, String(e));
    assert.equal(e.status, status, e.message);
    if (re) assert.match(e.message, re);
    return true;
  });
}

describe("pooled request", () => {
  beforeEach(() => setup());

  test("backers fill the pool, one delivery pays everyone out and unlocks it for each", async () => {
    const a = await start();
    assert.equal(pool(a.requestId).state, "AWAITING_PAYMENT");
    // Nobody can join until the starter has paid.
    await rejects(join(a.requestId), 409, /AWAITING_PAYMENT/);
    await pays(a);
    let v = pool(a.requestId);
    assert.equal(v.state, "COLLECTING");
    assert.equal(v.pledged, MIN.toString());
    assert.equal(v.backers, 1);
    assert.equal(v.text, "Size the EU market for refillable cleaning products");

    const b = await join(a.requestId);
    const cc = await join(a.requestId, 15n * CKB);
    // Each backer has their own hash and hold invoice.
    assert.equal(new Set([a.hash, b.hash, cc.hash]).size, 3);
    assert.ok(pool(a.requestId, b.hash).mine.invoice);
    await pays(b);
    assert.equal(pool(a.requestId).state, "COLLECTING");
    const before = Date.now();
    await pays(cc);
    v = pool(a.requestId);
    assert.equal(v.state, "FUNDED");
    assert.equal(v.pledged, (35n * CKB).toString());
    // The delivery window starts when the goal is reached.
    assert.ok(v.deliveryDeadline >= before + WINDOW_SEC * 1000 && v.deliveryDeadline <= Date.now() + WINDOW_SEC * 1000);

    await svc.deliverPooled(a.requestId, await poolDelivery(a.requestId, undefined, Buffer.from("TAM €2.1bn…")));
    assert.equal(pool(a.requestId).state, "DELIVERING");
    // No secret is shown before the payouts settle.
    assert.equal(pool(a.requestId, a.hash).mine.preimage, null);
    await drain();
    v = pool(a.requestId);
    assert.equal(v.state, "DELIVERED");
    assert.equal(v.settledCount, 3);
    assert.equal(fiber.calls.filter((x) => x === "send_payment").length, 3);
    for (const x of [a, b, cc]) {
      assert.equal(fiber.invoices.get(x.hash)!.status, "Paid");
      assert.equal(await open(x), "TAM €2.1bn, SAM €340m. Full workings attached.");
    }
    // One file stored once; the hub can't read it.
    assert.ok(!readFileSync(svc.blobPath(a.requestId)!).includes(Buffer.from("TAM")));
  });

  test("every backer gets a receipt of their own and can review", async () => {
    const { id, backers } = await funded();
    await svc.deliverPooled(id, await poolDelivery(id));
    await drain();
    for (const [i, x] of backers.entries()) {
      const receipt = svc.receipt(id, x.hash);
      assert.ok(receipt.wrappedKeySha256);
      assert.deepEqual(await verifyReceipt(receipt), { ok: true });
      const signature = await c.sign(x.rk, await c.reviewMessage({ requestId: id, paymentHash: x.hash, rating: 5 - i, text: `backer ${i}`, showPreview: false }));
      const reviewed = await svc.review(id, { rating: 5 - i, text: `backer ${i}`, showPreview: false, signature, paymentHash: x.hash });
      assert.deepEqual(await verifyReceipt(reviewed), { ok: true });
    }
    // Another backer's key can't review someone else's pledge.
    const [a, b] = backers;
    const forged = await c.sign(b.rk, await c.reviewMessage({ requestId: id, paymentHash: a.hash, rating: 1, text: "", showPreview: false }));
    await rejects(svc.review(id, { rating: 1, text: "", showPreview: false, signature: forged, paymentHash: a.hash }), 401);
    const page = svc.reviews("bea");
    assert.equal(page.count, 3);
    assert.equal(page.average, 4);
    // Receipts need the backer's hash.
    await rejects(() => svc.receipt(id), 400, /paymentHash/);
  });

  test("goal missed at the funding deadline: every held backer is released", async () => {
    const a = await start();
    await pays(a);
    const b = await join(a.requestId);
    await pays(b);
    svc.db.prepare("update requests set funding_deadline = ? where id = ?").run(Date.now() - 1, a.requestId);
    await drain();
    const v = pool(a.requestId);
    assert.equal(v.state, "GOAL_MISSED");
    for (const x of [a, b]) {
      assert.equal(pledgeState(x), "RELEASED");
      assert.equal(pool(x.requestId, x.hash).mine.releaseReason, "goal_missed");
      assert.equal(fiber.invoices.get(x.hash)!.status, "Cancelled");
    }
    await rejects(join(a.requestId), 409, /GOAL_MISSED/);
  });

  test("a pool everyone left still ends at its funding deadline", async () => {
    const a = await start();
    await pays(a);
    await svc.leave(a.requestId, { paymentHash: a.hash, signature: await c.sign(a.rk, c.leaveMessage({ requestId: a.requestId, paymentHash: a.hash })) });
    await drain();
    assert.equal(pool(a.requestId).state, "COLLECTING");
    assert.equal(pool(a.requestId).backers, 0);
    svc.db.prepare("update requests set funding_deadline = ? where id = ?").run(Date.now() - 1, a.requestId);
    await driver.tick();
    assert.equal(pool(a.requestId).state, "GOAL_MISSED");
  });

  test("a backer leaving drops a funded pool back to collecting; only they can do it", async () => {
    const { id, backers: [a, b, cc] } = await funded();
    const wrongKey = await c.sign(b.rk, c.leaveMessage({ requestId: id, paymentHash: cc.hash }));
    await rejects(svc.leave(id, { paymentHash: cc.hash, signature: wrongKey }), 401);
    const sig = await c.sign(cc.rk, c.leaveMessage({ requestId: id, paymentHash: cc.hash }));
    await svc.leave(id, { paymentHash: cc.hash, signature: sig });
    let v = pool(id);
    assert.equal(v.state, "COLLECTING");
    assert.equal(v.pledged, (20n * CKB).toString());
    // Back to the funding deadline plus the window, the most a held pledge was promised.
    assert.equal(v.deliveryDeadline, v.fundingDeadline + WINDOW_SEC * 1000);
    await drain();
    assert.equal(pledgeState(cc), "RELEASED");
    assert.equal(pool(id, cc.hash).mine.releaseReason, "backer_left");
    // Someone else tops it up again.
    const d = await join(id, 10n * CKB);
    await pays(d);
    v = pool(id);
    assert.equal(v.state, "FUNDED");
    assert.equal(v.backers, 3);
    await svc.deliverPooled(id, await poolDelivery(id));
    // From delivery on, pledges can't be taken back.
    const late = await c.sign(a.rk, c.leaveMessage({ requestId: id, paymentHash: a.hash }));
    await rejects(svc.leave(id, { paymentHash: a.hash, signature: late }), 409, /DELIVERING/);
    await drain();
    assert.equal(pool(id).state, "DELIVERED");
    assert.equal(pool(id).settledCount, 3);
  });

  test("decline releases every held backer", async () => {
    const { id, backers } = await funded();
    svc.decline(id);
    await drain();
    assert.equal(pool(id).state, "RELEASED");
    for (const x of backers) {
      assert.equal(pledgeState(x), "RELEASED");
      assert.equal(pool(id, x.hash).mine.releaseReason, "declined");
    }
    await rejects(() => svc.decline(id), 409);
  });

  test("delivery deadline passes on a funded pool: everyone released", async () => {
    const { id, backers } = await funded();
    svc.db.prepare("update requests set delivery_deadline = ? where id = ?").run(Date.now() - 1, id);
    await drain();
    assert.equal(pool(id).state, "RELEASED");
    for (const x of backers) assert.equal(pool(id, x.hash).mine.releaseReason, "deadline");
  });

  test("delivery must name exactly the held backers", async () => {
    const { id } = await funded();
    const stale = await poolDelivery(id);
    const d = await join(id);
    await pays(d);
    await rejects(svc.deliverPooled(id, stale), 409, /exactly/);
    const missing = await poolDelivery(id);
    missing.backers.pop();
    await rejects(svc.deliverPooled(id, missing), 409, /exactly/);
    const tampered = await poolDelivery(id);
    tampered.backers[0].wrappedKey = Buffer.from(tampered.backers[1].wrappedKey);
    await rejects(svc.deliverPooled(id, tampered), 401, /commitment/);
    const badInvoice = await poolDelivery(id);
    badInvoice.backers[0].payoutInvoice = payoutInvoice(badInvoice.backers[0].paymentHash, 1n);
    await rejects(svc.deliverPooled(id, badInvoice), 400, /amount/);
    // A pool isn't delivered through the single-request route.
    await rejects(svc.deliver(id, { payoutInvoice: "", ciphertext: Buffer.alloc(40), commitment: "" }), 400, /backers/);
    await svc.deliverPooled(id, await poolDelivery(id));
    await drain();
    assert.equal(pool(id).settledCount, 4);
  });

  test("a payment that arrives after delivery started goes straight back", async () => {
    const { id } = await funded();
    const late = await join(id);
    await svc.deliverPooled(id, await poolDelivery(id));
    fiber.buyerPays(late.hash);
    await drain();
    assert.equal(pool(id).state, "DELIVERED");
    assert.equal(pool(id).settledCount, 3);
    assert.equal(pledgeState(late), "RELEASED");
    assert.equal(pool(id, late.hash).mine.releaseReason, "closed");
    await rejects(join(id), 409, /DELIVERED/);
  });

  test("an unpaid invoice is cancelled once the pool starts delivering", async () => {
    const { id } = await funded();
    const late = await join(id);
    await svc.deliverPooled(id, await poolDelivery(id));
    await drain();
    assert.equal(fiber.invoices.get(late.hash)!.status, "Cancelled");
    assert.equal(pledgeState(late), "ABANDONED");
    assert.equal(pool(id).state, "DELIVERED");
  });

  test("one failed payout releases that backer; the others are delivered", async () => {
    const { id, backers: [a, b, cc] } = await funded();
    const send = fiber.sendPayment.bind(fiber);
    fiber.sendPayment = async (address: string) => {
      if (address.includes(b.hash)) throw new Error("no path found");
      return send(address);
    };
    await svc.deliverPooled(id, await poolDelivery(id));
    await drain(20);
    const v = pool(id);
    assert.equal(v.state, "DELIVERED");
    assert.equal(v.settledCount, 2);
    assert.equal(v.releasedCount, 1);
    assert.equal(pool(id, b.hash).mine.releaseReason, "payout_failed");
    assert.equal(pool(id, b.hash).mine.preimage, null);
    await rejects(() => svc.receipt(id, b.hash), 409);
    assert.ok(await open(a));
    assert.ok(await open(cc));
  });

  test("every payout failing ends the pool released, with nobody charged", async () => {
    const { id, backers } = await funded();
    fiber.payoutMode = "refuse";
    await svc.deliverPooled(id, await poolDelivery(id));
    await drain(20);
    assert.equal(pool(id).state, "RELEASED");
    for (const x of backers) assert.equal(fiber.invoices.get(x.hash)!.status, "Cancelled");
  });

  test("a starter who never pays abandons the pool", async () => {
    const a = await start();
    fiber.expire(a.hash);
    await drain();
    assert.equal(pool(a.requestId).state, "ABANDONED");
  });

  test("the holds asked for cover funding plus delivery", async () => {
    const a = await start();
    const asked = fiber.invoices.get(a.hash)!.invoice.finalExpiryDeltaMs!;
    const floor = (DAY_SEC + WINDOW_SEC) * 1000 + Math.max(cfg.payoutMarginMs, cfg.releaseMarginMs) + cfg.holdSlackMs;
    assert.ok(asked <= floor && asked > floor - 5000, `${asked} vs ${floor}`);
  });

  test("bad input is refused", async () => {
    const k = await keys();
    const base = { offerId, text: "x", fundingPeriodSec: DAY_SEC, amount: MIN.toString(), buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey };
    await rejects(svc.createPool({ ...base, amount: (MIN - 1n).toString() }), 400, /smallest pledge/);
    await rejects(svc.createPool({ ...base, text: " " }), 400, /text/);
    await rejects(svc.createPool({ ...base, fundingPeriodSec: 30 * DAY_SEC }), 400, /fundingPeriodSec/);
    await rejects(svc.createRequest({ offerId, buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey, requestCiphertext: "" }), 409, /pooled/);
    assert.throws(() => svc.createOffer({ delivererId, title: "t", price: "100", goal: "99", pooled: true, deliveryWindowSec: 3600 }), /goal/);
    const single = svc.createOffer({ delivererId, title: "t", price: "100", deliveryWindowSec: 3600 }).id;
    await rejects(svc.createPool({ ...base, offerId: single }), 409, /not pooled/);
  });

  test("the engine keeps single and pooled transitions apart", async () => {
    const a = await start();
    assert.throws(() => moveRequest(svc.db, a.requestId, "AWAITING_PAYMENT", "OPEN", "api"), TransitionError);
    const single = svc.createOffer({ delivererId, title: "t", price: "100", deliveryWindowSec: 3600 }).id;
    const k = await keys();
    const sealed = await c.sealRequest(k.b, dx.publicKey, te.encode("hi"));
    const r = await svc.createRequest({ offerId: single, buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey, requestCiphertext: Buffer.from(sealed).toString("base64") });
    assert.throws(() => moveRequest(svc.db, r.requestId, "AWAITING_PAYMENT", "COLLECTING", "api"), TransitionError);
  });

  test("open pools show on the deliverer's page and in their inbox", async () => {
    const { id } = await funded();
    const profile = svc.profile("bea");
    assert.deepEqual(profile.pools.map((p: any) => [p.id, p.state]), [[id, "FUNDED"]]);
    assert.equal(profile.offers[0].pooled, true);
    assert.deepEqual(svc.inbox(delivererId).map((r: any) => r.id), [id]);
  });
});
