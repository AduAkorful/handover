import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import * as c from "../../../packages/crypto/src/handover.ts";
import { matchesHash, verifyReceipt } from "../../../packages/crypto/src/receipt.ts";
import { slotHashes, slotSecret } from "../../../packages/crypto/src/slots.ts";
import type { Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { openDb } from "../src/db.ts";
import { Driver } from "../src/driver.ts";
import { movePledge } from "../src/engine.ts";
import { Service } from "../src/service.ts";
import { DEFAULT_CONFIG, type HubConfig, UserError } from "../src/types.ts";
import { FakeFiber } from "./fake-fiber.ts";

const SEED = new Uint8Array(32).fill(7);
const PRICE = 10_0000_0000n; // 10 CKB in shannons
const quiet = { info() {}, error() {} };

let fiber: FakeFiber, svc: Service, driver: Driver, cfg: HubConfig, offerId: number, delivererId: number;
let dx: c.KeyPair, dsk: c.KeyPair, buyer: c.KeyPair, rk: c.KeyPair;

async function setup(over: Partial<HubConfig> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "handover-test-"));
  cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), ...over };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  svc = new Service(db, fiber, cfg);
  driver = new Driver(db, fiber, cfg, quiet);
  dx = await c.generateX25519();
  dsk = await c.generateEd25519();
  buyer = await c.generateX25519();
  rk = await c.generateEd25519();
  delivererId = svc.registerDeliverer({ handle: "alice", displayName: "Alice", x25519PublicKey: dx.publicKey, signingPublicKey: dsk.publicKey }).id;
  const slots = slotHashes(SEED, 0, 5);
  for (const s of slots) fiber.deliverer.set(s.paymentHash, slotSecret(SEED, s.slot));
  await svc.addSlots(delivererId, slots, await c.sign(dsk, c.slotBatchMessage(slots)));
  offerId = svc.createOffer({ delivererId, title: "A short video", price: PRICE.toString(), deliveryWindowSec: 3600 }).id;
}

async function drain(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    svc.db.exec("update pledges set next_check_at = 0");
    await driver.tick();
  }
}

async function ask(text = "Please record a hello") {
  const sealed = await c.sealRequest(buyer, dx.publicKey, new TextEncoder().encode(text));
  return svc.createRequest({
    offerId, buyerPublicKey: buyer.publicKey, reviewPublicKey: rk.publicKey, requestCiphertext: Buffer.from(sealed).toString("base64"),
  });
}

/** What the deliverer's device sends: sealed deliverable, signed commitment, payout invoice. */
async function delivery(id: number, hash: string, text = "Hello!", invoice = payoutInvoice(hash), preview?: { mime: string; data: Buffer }) {
  const preimage = fiber.deliverer.get(hash)!;
  const ciphertext = Buffer.from(await c.sealDeliverable(dx, buyer.publicKey, preimage, new TextEncoder().encode(text)));
  const commitment = await c.sign(dsk, await commitFor(id, hash, ciphertext, preview?.data));
  return { payoutInvoice: invoice, ciphertext, commitment, preview };
}

const commitFor = (id: number, hash: string, ciphertext: Uint8Array, preview?: Uint8Array, b = buyer.publicKey, r = rk.publicKey) =>
  c.commitmentMessage({ requestId: id, paymentHash: hash as Hex, ciphertext, buyerPublicKey: b, reviewPublicKey: r, preview });

async function signedReview(id: number, hash: string, rating = 5, text = "Great", showPreview = true, key = rk) {
  const signature = await c.sign(key, await c.reviewMessage({ requestId: id, paymentHash: hash as Hex, rating, text, showPreview }));
  return { rating, text, showPreview, signature };
}

async function delivered(preview?: { mime: string; data: Buffer }) {
  const { id, hash } = await heldRequest();
  await svc.deliver(id, await delivery(id, hash, "Hello!", payoutInvoice(hash), preview));
  await drain();
  assert.equal(svc.view(id).state, "DELIVERED");
  return { id, hash };
}

async function heldRequest() {
  const r = await ask();
  const hash = svc.view(r.requestId).paymentHash as Hex;
  fiber.buyerPays(hash);
  await drain(2);
  return { id: r.requestId, hash };
}

const payoutInvoice = (hash: string, amount = (PRICE * 9n) / 10n, extra = {}) =>
  `del:${JSON.stringify({ hash, amount: amount.toString(), ...extra })}`;

describe("single request", () => {
  beforeEach(() => setup());

  test("pay, deliver, deliverer paid, buyer settled", async () => {
    const r = await ask();
    assert.equal(svc.view(r.requestId).status, "Waiting for payment");
    const { paymentHash } = svc.view(r.requestId);
    fiber.buyerPays(paymentHash as Hex);
    await drain(2);
    assert.equal(svc.view(r.requestId).state, "OPEN");
    assert.equal(svc.view(r.requestId).status, "Reserved");
    assert.equal(svc.view(r.requestId).preimage, null);

    await svc.deliver(r.requestId, await delivery(r.requestId, paymentHash));
    await drain();
    const v = svc.view(r.requestId);
    assert.equal(v.state, "DELIVERED");
    assert.equal(v.status, "Delivered & paid");
    assert.equal(v.preimage, slotSecret(SEED, 0));
    assert.equal(fiber.invoices.get(paymentHash)!.status, "Paid");
    // The payout TLC was capped to expire before the hub's own hold fails by itself.
    const hold = svc.db.prepare("select hold_expires_at from pledges where payment_hash = ?").get(paymentHash) as { hold_expires_at: number };
    const limit = fiber.limits.get(paymentHash)!;
    assert.ok(limit <= hold.hold_expires_at - Date.now() - 160 * 60_000 - cfg.releaseMarginMs + 5_000);
    assert.ok(limit >= 160 * 60_000 + 4 * 3600_000);
    // The buyer can read the deliverable with the preimage; the stored blob is ciphertext.
    const blob = readFileSync(svc.blobPath(r.requestId)!);
    const text = new TextDecoder().decode(await c.openDeliverable(buyer, dx.publicKey, v.preimage!, blob));
    assert.equal(text, "Hello!");
    assert.ok(!blob.includes(Buffer.from("Hello!")));
    // And the deliverer can read the request text; the hub only stores ciphertext.
    const asked = await c.openRequest(dx, v.buyerPublicKey, Buffer.from(v.requestCiphertext, "base64"));
    assert.equal(new TextDecoder().decode(asked), "Please record a hello");
    assert.deepEqual(
      svc.events(r.requestId).filter((e: any) => e.entity === "pledge").map((e: any) => e.to_state),
      ["CREATED", "AWAITING_PAYMENT", "HELD", "PAYING_OUT", "PAID_OUT", "SETTLED"],
    );
  });

  test("settle answering 'already paid' counts as success (fnn auto-settle)", async () => {
    fiber.autoSettleOnPayout = true;
    const { id, hash } = await heldRequest();
    await svc.deliver(id, await delivery(id, hash));
    await drain();
    assert.equal(svc.view(id).state, "DELIVERED");
  });

  test("decline releases the buyer", async () => {
    const { id, hash } = await heldRequest();
    svc.decline(id);
    await drain(3);
    const v = svc.view(id);
    assert.equal(v.state, "RELEASED");
    assert.equal(v.pledgeState, "RELEASED");
    assert.equal(v.releaseReason, "declined");
    assert.equal(fiber.invoices.get(hash)!.status, "Cancelled");
  });

  test("the delivery deadline releases the buyer", async () => {
    const { id, hash } = await heldRequest();
    svc.db.prepare("update requests set delivery_deadline = ? where id = ?").run(Date.now() - 1, id);
    await drain(3);
    assert.equal(svc.view(id).releaseReason, "deadline");
    assert.equal(svc.view(id).pledgeState, "RELEASED");
    assert.equal(fiber.invoices.get(hash)!.status, "Cancelled");
    await assert.rejects(svc.deliver(id, await delivery(id, hash)), UserError);
  });

  test("I3: the deadline is pulled in to end before the hold does", async () => {
    const r = await ask();
    const hash = svc.view(r.requestId).paymentHash as Hex;
    fiber.buyerPays(hash, cfg.payoutMarginMs + 30 * 60_000); // hold shorter than the window plus the margins
    await drain(1);
    const v = svc.view(r.requestId);
    assert.equal(v.deliveryDeadline, v.holdExpiresAt! - cfg.payoutMarginMs);
    assert.ok(v.deliveryDeadline < Date.now() + 3600_000);
  });

  test("the hub's invoice asks for a hold that keeps the whole delivery window", async () => {
    const r = await ask();
    const hash = svc.view(r.requestId).paymentHash as Hex;
    assert.equal(fiber.invoices.get(hash)!.invoice.finalExpiryDeltaMs, 3600_000 + cfg.payoutMarginMs + cfg.holdSlackMs + cfg.subcontractReserveMs);
    const t = Date.now();
    fiber.buyerPays(hash); // the minimum the invoice allows
    await drain(1);
    const v = svc.view(r.requestId);
    assert.ok(v.deliveryDeadline >= t + 3600_000 && v.deliveryDeadline <= Date.now() + 3600_000, "deadline is the full window");
    assert.throws(() => svc.createOffer({ delivererId, title: "too long", price: "1", deliveryWindowSec: 10 * 86400 }), /at most/);
    svc.createOffer({ delivererId, title: "nine days", price: "1", deliveryWindowSec: 9 * 86400 });
  });

  test("an unpaid invoice that expires abandons the request", async () => {
    const r = await ask();
    fiber.expire(svc.view(r.requestId).paymentHash as Hex);
    await drain(2);
    assert.equal(svc.view(r.requestId).state, "ABANDONED");
    assert.equal(svc.view(r.requestId).status, "Not paid");
  });

  test("payout refused every time: release only after the attempts run out (I6)", async () => {
    fiber.payoutMode = "refuse";
    const { id, hash } = await heldRequest();
    await svc.deliver(id, await delivery(id, hash));
    await drain(10);
    assert.equal(svc.view(id).releaseReason, "payout_failed");
    assert.equal(svc.view(id).pledgeState, "RELEASED");
    assert.equal(fiber.calls.filter((c) => c === "send_payment").length, cfg.maxPayoutAttempts);
    assert.ok(fiber.calls.every((c) => !c.startsWith("cancel_invoice:") || c === "cancel_invoice:none"));
  });

  test("payout in flight: never cancelled while it might still succeed (I6)", async () => {
    fiber.payoutMode = "hang";
    const { id, hash } = await heldRequest();
    await svc.deliver(id, await delivery(id, hash));
    await drain(10);
    assert.equal(svc.view(id).pledgeState, "PAYING_OUT");
    assert.ok(!fiber.calls.some((c) => c.startsWith("cancel_invoice")));
    // The payout then completes.
    fiber.payments.set(hash, { paymentHash: hash, status: "Success", preimage: fiber.deliverer.get(hash)!, failedError: null, feeShannons: 0n });
    await drain();
    assert.equal(svc.view(id).state, "DELIVERED");
  });

  test("payout fails then retries and succeeds", async () => {
    fiber.payoutMode = "fail";
    const { id, hash } = await heldRequest();
    await svc.deliver(id, await delivery(id, hash));
    await drain(1);
    fiber.payoutMode = "succeed";
    await drain();
    assert.equal(svc.view(id).state, "DELIVERED");
  });

  test("deliver checks the payout invoice", async () => {
    const { id, hash } = await heldRequest();
    const other = slotHashes(SEED, 4, 1)[0].paymentHash;
    const bad = [
      payoutInvoice(other),
      payoutInvoice(hash, PRICE),
      payoutInvoice(hash, undefined, { currency: "Fibb" }),
      payoutInvoice(hash, undefined, { udt: { code_hash: "0x00" } }),
      "not an invoice",
    ];
    for (const inv of bad) await assert.rejects(svc.deliver(id, await delivery(id, hash, "x", inv)), UserError, inv);
    assert.equal(svc.view(id).state, "OPEN");
  });

  test("I1: deliver needs the deliverer's signed commitment to this exact ciphertext", async () => {
    const { id, hash } = await heldRequest();
    const good = await delivery(id, hash);
    const other = await delivery(id, hash, "something else");
    const stranger = await c.generateEd25519();
    const cases = [
      { ...good, commitment: other.commitment }, // signature for a different ciphertext
      { ...good, commitment: await c.sign(stranger, await commitFor(id, hash, good.ciphertext)) },
      { ...good, commitment: await c.sign(dsk, await commitFor(id + 1, hash, good.ciphertext)) },
      // signed for someone else's keys, or for a preview that isn't the one sent
      { ...good, commitment: await c.sign(dsk, await commitFor(id, hash, good.ciphertext, undefined, (await c.generateX25519()).publicKey)) },
      { ...good, commitment: await c.sign(dsk, await commitFor(id, hash, good.ciphertext, undefined, undefined, stranger.publicKey)) },
      { ...good, preview: { mime: "text/plain", data: Buffer.from("teaser") } },
      { ...good, commitment: "0x00" },
    ];
    for (const d of cases) await assert.rejects(svc.deliver(id, d), /commitment/);
    assert.equal(svc.view(id).state, "OPEN");
    await svc.deliver(id, good);
    assert.equal(svc.view(id).state, "DELIVERING");
    assert.equal(svc.view(id).commitment, good.commitment);
  });

  test("slot batches must be signed by the deliverer", async () => {
    const batch = slotHashes(new Uint8Array(32).fill(9), 0, 3);
    const stranger = await c.generateEd25519();
    await assert.rejects(svc.addSlots(delivererId, batch, await c.sign(stranger, c.slotBatchMessage(batch))), /signature/);
    const sig = await c.sign(dsk, c.slotBatchMessage(batch));
    await assert.rejects(svc.addSlots(delivererId, [...batch.slice(0, 2), { ...batch[2], slot: 7 }], sig), /signature/);
    await svc.addSlots(delivererId, batch.map((s) => ({ ...s, slot: s.slot + 10 })), await c.sign(dsk, c.slotBatchMessage(batch.map((s) => ({ ...s, slot: s.slot + 10 })))));
  });

  test("requests must carry a buyer key and a sealed text", async () => {
    const keys = { offerId, buyerPublicKey: buyer.publicKey, reviewPublicKey: rk.publicKey };
    await assert.rejects(svc.createRequest({ ...keys, buyerPublicKey: "0x12", requestCiphertext: "AAAA" }), /buyerPublicKey/);
    await assert.rejects(svc.createRequest({ ...keys, reviewPublicKey: "", requestCiphertext: "AAAA" }), /reviewPublicKey/);
    await assert.rejects(svc.createRequest({ ...keys, requestCiphertext: "AAAA" }), /size/);
    await assert.rejects(svc.createRequest({ ...keys, requestCiphertext: "not base64!" }), /base64/);
  });

  test("I9: no payout when the hold is too close to its limit", async () => {
    // The deadline normally prevents this; check the guard in deliver() on its own.
    const { id, hash } = await heldRequest();
    svc.db.prepare("update pledges set hold_expires_at = ?").run(Date.now() + cfg.payoutMarginMs - 60_000);
    await assert.rejects(svc.deliver(id, await delivery(id, hash)), /hold limit/);
  });

  test("I9: a payout invoice with a longer final delta needs that much more hold", async () => {
    // The payout TLC is capped at hold − 160 min − release margin, and fnn needs final delta + 4 h.
    const { id, hash } = await heldRequest();
    svc.db.prepare("update pledges set hold_expires_at = ?").run(Date.now() + cfg.payoutMarginMs + 30 * 60_000);
    const long = payoutInvoice(hash, undefined, { final: 6 * 3600_000 });
    await assert.rejects(svc.deliver(id, await delivery(id, hash, "Hello!", long)), /longer hold/);
    await svc.deliver(id, await delivery(id, hash));
    await drain();
    assert.equal(svc.view(id).state, "DELIVERED");
  });

  test("I7: a hash is never assigned twice and duplicate uploads are refused", async () => {
    const hashes = new Set<string>();
    for (let i = 0; i < 5; i++) hashes.add(svc.view((await ask()).requestId).paymentHash);
    assert.equal(hashes.size, 5);
    await assert.rejects(ask(), /no free slots/);
    const again = slotHashes(SEED, 0, 1);
    await assert.rejects(svc.addSlots(delivererId, again, await c.sign(dsk, c.slotBatchMessage(again))), /already uploaded/);
    const bobSk = await c.generateEd25519();
    const otherId = svc.registerDeliverer({ handle: "bob", displayName: "Bob", x25519PublicKey: dx.publicKey, signingPublicKey: bobSk.publicKey }).id;
    const stolen = [{ slot: 99, paymentHash: [...hashes][0] }];
    await assert.rejects(svc.addSlots(otherId, stolen, await c.sign(bobSk, c.slotBatchMessage(stolen))), /already uploaded/);
  });
});

describe("previews, receipts and reviews", () => {
  beforeEach(() => setup());

  test("a preview is signed into the commitment and shown with the delivery", async () => {
    const preview = { mime: "text/plain", data: Buffer.from("Hello! (first 3 seconds)") };
    const { id } = await delivered(preview);
    const v = svc.view(id);
    assert.deepEqual(v.preview, { mime: "text/plain", data: preview.data.toString("base64") });
    const r = svc.receipt(id);
    assert.ok(await matchesHash(preview.data, r.previewSha256));
    assert.deepEqual(await verifyReceipt(r), { ok: true });
  });

  test("previews must be a small image or text", async () => {
    const { id, hash } = await heldRequest();
    const cases = [
      { mime: "text/html", data: Buffer.from("<script>") },
      { mime: "image/png", data: Buffer.alloc(0) },
      { mime: "image/png", data: Buffer.alloc(cfg.maxPreviewBytes + 1) },
    ];
    for (const p of cases) await assert.rejects(svc.deliver(id, await delivery(id, hash, "x", payoutInvoice(hash), p)), /preview/);
    assert.equal(svc.view(id).state, "OPEN");
  });

  test("receipt: only once delivered, and it verifies without the hub", async () => {
    const { id, hash } = await heldRequest();
    assert.throws(() => svc.receipt(id), /delivered/);
    await svc.deliver(id, await delivery(id, hash));
    await drain();
    const r = svc.receipt(id);
    assert.equal(r.preimage, slotSecret(SEED, 0));
    assert.equal(r.review, null);
    assert.deepEqual(await verifyReceipt(r), { ok: true });
    assert.ok(await matchesHash(readFileSync(svc.blobPath(id)!), r.ciphertextSha256));
  });

  test("reviews: only from the buyer's key, only after delivery, one per request", async () => {
    const { id, hash } = await heldRequest();
    await assert.rejects(svc.review(id, await signedReview(id, hash)), /delivered/);
    await svc.deliver(id, await delivery(id, hash));
    await drain();
    const stranger = await c.generateEd25519();
    await assert.rejects(svc.review(id, await signedReview(id, hash, 5, "Great", true, stranger)), /signed/);
    await assert.rejects(svc.review(id, { ...(await signedReview(id, hash)), rating: 4 }), /signed/);
    await assert.rejects(svc.review(id, { ...(await signedReview(id, hash)), rating: 0 }), /rating/);
    await assert.rejects(svc.review(id, { ...(await signedReview(id, hash)), text: "x".repeat(2001) }), /too long/);
    const r = await svc.review(id, await signedReview(id, hash, 4, "Good, a bit late"));
    assert.equal(r.review!.rating, 4);
    assert.deepEqual(await verifyReceipt(r), { ok: true });
    await assert.rejects(svc.review(id, await signedReview(id, hash)), /already/);
  });

  test("a released request can't be reviewed", async () => {
    const { id, hash } = await heldRequest();
    svc.decline(id);
    await drain(3);
    await assert.rejects(svc.review(id, await signedReview(id, hash)), /delivered/);
  });

  test("the deliverer's page: rating, receipts, and previews only where the buyer allowed", async () => {
    const preview = { mime: "text/plain", data: Buffer.from("teaser") };
    const a = await delivered(preview);
    const b = await delivered(preview);
    await svc.review(a.id, await signedReview(a.id, a.hash, 5, "Loved it", true));
    await svc.review(b.id, await signedReview(b.id, b.hash, 4, "Good", false));
    const page = svc.reviews("alice");
    assert.equal(page.count, 2);
    assert.equal(page.average, 4.5);
    const byId = new Map(page.reviews.map((r) => [r.receipt.requestId, r]));
    assert.deepEqual(byId.get(a.id)!.preview, { mime: "text/plain", data: preview.data.toString("base64") });
    assert.equal(byId.get(b.id)!.preview, null);
    for (const r of page.reviews) assert.deepEqual(await verifyReceipt(r.receipt), { ok: true });
    assert.deepEqual(svc.profile("alice").rating, { count: 2, average: 4.5 });
  });
});

describe("recovery after a crash", () => {
  beforeEach(() => setup());

  test("CREATED pledge whose invoice fnn did create is adopted", async () => {
    fiber.failNewInvoice = true; // fnn made it, but the call errored
    await assert.rejects(ask());
    const id = (svc.db.prepare("select id from requests").get() as { id: number }).id;
    assert.equal(svc.view(id).pledgeState, "CREATED");
    await drain(1);
    assert.equal(svc.view(id).pledgeState, "AWAITING_PAYMENT");
    assert.ok(svc.view(id).invoice);
  });

  test("CREATED pledge with no invoice is abandoned after a minute", async () => {
    fiber.newHoldInvoice = async () => { throw new Error("down"); };
    await assert.rejects(ask());
    const id = (svc.db.prepare("select id from requests").get() as { id: number }).id;
    await drain(1);
    assert.equal(svc.view(id).pledgeState, "CREATED");
    svc.db.prepare("update pledges set created_at = ?").run(Date.now() - 61_000);
    await drain(1);
    assert.equal(svc.view(id).state, "ABANDONED");
  });

  test("PAID_OUT after a restart is settled first (I8)", async () => {
    const { id, hash } = await heldRequest();
    await svc.deliver(id, await delivery(id, hash));
    // Simulate a crash right after the payout: the payment succeeded on the node,
    // our state still says PAYING_OUT. A fresh driver must finish the job.
    await fiber.sendPayment(payoutInvoice(hash));
    driver = new Driver(svc.db, fiber, cfg, quiet);
    await drain();
    assert.equal(svc.view(id).state, "DELIVERED");
    assert.equal(fiber.calls.filter((c) => c === "send_payment").length, 1, "must not pay twice");
  });

  test("illegal transitions are refused", () => {
    assert.throws(() => movePledge(svc.db, 1, "HELD", "SETTLED", "api"), /not allowed/);
    assert.throws(() => movePledge(svc.db, 1, "PAYING_OUT", "HELD", "api"), /not allowed/);
  });
});
