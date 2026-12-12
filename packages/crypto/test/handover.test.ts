import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as c from "../src/handover.ts";
import { matchesHash, type Receipt, verifyReceipt } from "../src/receipt.ts";
import { paymentHashOf, slotSecret as slotSecretSync } from "../src/slots.ts";

const v = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));
const seed = c.fromHex(v.seed, 32);
const nonce = c.fromHex(v.nonce, 12);
const D: c.KeyPair = v.deliverer.x25519;
const SK: c.KeyPair = v.deliverer.ed25519;
const B: c.KeyPair = v.buyer.x25519;
const te = new TextEncoder(), td = new TextDecoder();
const P = v.slots[v.deliverable.slot].preimage as c.Hex;

test("slot secrets and hashes match the Python vectors (WebCrypto and node:crypto)", async () => {
  for (const s of v.slots) {
    assert.equal(await c.slotSecret(seed, s.slot), s.preimage);
    assert.equal(slotSecretSync(seed, s.slot), s.preimage);
    assert.equal(await c.paymentHash(s.preimage), s.paymentHash);
    assert.equal(paymentHashOf(s.preimage), s.paymentHash);
  }
  assert.deepEqual(await c.slotBatch(seed, 0, 5), v.slots.map((s: any) => ({ slot: s.slot, paymentHash: s.paymentHash })));
});

test("both sides derive the same shared secret", async () => {
  assert.equal(c.toHex(await c.sharedSecret(D, B.publicKey)), v.sharedSecret);
  assert.equal(c.toHex(await c.sharedSecret(B, D.publicKey)), v.sharedSecret);
});

test("request text: buyer seals, deliverer opens", async () => {
  const sealed = await c.sealRequest(B, D.publicKey, te.encode(v.request.plaintext), nonce);
  assert.equal(c.toHex(sealed), v.request.sealed);
  assert.equal(td.decode(await c.openRequest(D, B.publicKey, sealed)), v.request.plaintext);
});

test("deliverable: deliverer seals, buyer opens with P_i", async () => {
  const sealed = await c.sealDeliverable(D, B.publicKey, P, te.encode(v.deliverable.plaintext), nonce);
  assert.equal(c.toHex(sealed), v.deliverable.sealed);
  assert.equal(td.decode(await c.openDeliverable(B, D.publicKey, P, sealed)), v.deliverable.plaintext);
});

test("the hub, knowing P_i but not Z, can't open the deliverable", async () => {
  const hub = await c.generateX25519();
  const sealed = c.fromHex(v.deliverable.sealed);
  await assert.rejects(c.openDeliverable(hub, D.publicKey, P, sealed), /decryption failed/);
});

test("the buyer can't open the deliverable without P_i", async () => {
  const sealed = c.fromHex(v.deliverable.sealed);
  await assert.rejects(c.openDeliverable(B, D.publicKey, v.slots[0].preimage, sealed), /decryption failed/);
});

test("tampered ciphertext is rejected", async () => {
  const sealed = c.fromHex(v.deliverable.sealed);
  sealed[sealed.length - 1] ^= 1;
  await assert.rejects(c.openDeliverable(B, D.publicKey, P, sealed), /decryption failed/);
});

test("random nonces: sealing twice gives different ciphertexts that both open", async () => {
  const a = await c.sealRequest(B, D.publicKey, te.encode("hi"));
  const b = await c.sealRequest(B, D.publicKey, te.encode("hi"));
  assert.notEqual(c.toHex(a), c.toHex(b));
  assert.equal(td.decode(await c.openRequest(D, B.publicKey, a)), "hi");
});

test("slot batch signature matches and verifies; changes break it", async () => {
  const slots = v.slots.map((s: any) => ({ slot: s.slot, paymentHash: s.paymentHash }));
  const msg = c.slotBatchMessage(slots);
  assert.equal(c.toHex(msg), v.slotBatch.message);
  assert.equal(await c.sign(SK, msg), v.slotBatch.signature);
  assert.ok(await c.verify(SK.publicKey, msg, v.slotBatch.signature));
  slots[1].slot = 9;
  assert.ok(!(await c.verify(SK.publicKey, c.slotBatchMessage(slots), v.slotBatch.signature)));
  assert.ok(!(await c.verify(SK.publicKey, msg, "0x" + "00".repeat(64))));
  assert.ok(!(await c.verify(SK.publicKey, msg, "not hex")));
});

const RK: c.KeyPair = v.buyer.review;
const H = v.slots[v.deliverable.slot].paymentHash as c.Hex;
const fields = (preview?: string) => ({
  requestId: v.commitment.requestId, paymentHash: H, ciphertext: c.fromHex(v.deliverable.sealed),
  buyerPublicKey: B.publicKey, reviewPublicKey: RK.publicKey, preview: preview == null ? undefined : te.encode(preview),
});

test("delivery commitment matches and verifies, with and without a preview", async () => {
  const msg = await c.commitmentMessage(fields(v.commitment.preview));
  assert.equal(c.toHex(msg), v.commitment.message);
  assert.equal(await c.sign(SK, msg), v.commitment.signature);
  assert.ok(await c.verify(SK.publicKey, msg, v.commitment.signature));
  assert.equal(c.toHex(await c.commitmentMessage(fields())), v.commitment.messageNoPreview);
});

test("review message matches and verifies", async () => {
  const msg = await c.reviewMessage({ requestId: v.commitment.requestId, paymentHash: H, rating: v.review.rating, text: v.review.text, showPreview: true });
  assert.equal(c.toHex(msg), v.review.message);
  assert.equal(await c.sign(RK, msg), v.review.signature);
  await assert.rejects(c.reviewMessage({ requestId: 1, paymentHash: H, rating: 6, text: "", showPreview: false }), /rating/);
});

test("receipts verify, and any change breaks them", async () => {
  const good: Receipt = {
    version: 1, requestId: v.commitment.requestId, deliverer: { handle: "ama", signingPublicKey: SK.publicKey },
    paymentHash: H, preimage: P, amount: "1000000000", asset: "CKB", deliveredAt: 0,
    ciphertextSha256: c.toHex(await c.sha256(c.fromHex(v.deliverable.sealed))), buyerPublicKey: B.publicKey,
    reviewPublicKey: RK.publicKey, previewSha256: c.toHex(await c.sha256(te.encode(v.commitment.preview))),
    commitment: v.commitment.signature,
    review: { rating: 5, text: v.review.text, showPreview: true, signature: v.review.signature, createdAt: 0 },
  };
  assert.deepEqual(await verifyReceipt(good), { ok: true });
  const bad: [string, Partial<Receipt>][] = [
    ["preimage", { preimage: v.slots[0].preimage }],
    ["signature", { ciphertextSha256: c.toHex(new Uint8Array(32)) }],
    ["signature", { previewSha256: c.toHex(new Uint8Array(32)) }],
    ["signature", { reviewPublicKey: (await c.generateEd25519()).publicKey }],
    ["review", { review: { ...good.review!, rating: 1 } }],
    ["review", { review: { ...good.review!, text: "Terrible." } }],
    ["review", { review: { ...good.review!, showPreview: false } }],
  ];
  for (const [reason, change] of bad) {
    const r = await verifyReceipt({ ...good, ...change });
    assert.equal(r.ok, false, JSON.stringify(change));
    assert.match((r as { reason: string }).reason, new RegExp(reason));
  }
  assert.ok(await matchesHash(te.encode(v.commitment.preview), good.previewSha256));
});

test("generated keys work end to end", async () => {
  const d = await c.generateX25519(), b = await c.generateX25519(), sk = await c.generateEd25519();
  const sealed = await c.sealDeliverable(d, b.publicKey, P, te.encode("ok"));
  assert.equal(td.decode(await c.openDeliverable(b, d.publicKey, P, sealed)), "ok");
  const m = te.encode("m");
  assert.ok(await c.verify(sk.publicKey, m, await c.sign(sk, m)));
});

test("a low-order public key is refused", async () => {
  await assert.rejects(c.sharedSecret(B, ("0x" + "00".repeat(32)) as c.Hex));
});

test("pooled: one file, the content key wrapped per backer, matches the Python vectors", async () => {
  const ck = c.fromHex(v.pooled.contentKey, 32);
  const id = v.commitment.requestId;
  const sealed = await c.sealPooled(ck, id, te.encode(v.deliverable.plaintext), nonce);
  assert.equal(c.toHex(sealed), v.pooled.sealed);
  const wrapped = await c.wrapContentKey(D, B.publicKey, P, ck, nonce);
  assert.equal(c.toHex(wrapped), v.pooled.wrapped);
  const opened = await c.unwrapContentKey(B, D.publicKey, P, wrapped);
  assert.equal(td.decode(await c.openPooled(opened, id, sealed)), v.deliverable.plaintext);
  // The same file under another request id doesn't open.
  await assert.rejects(c.openPooled(opened, id + 1, sealed), /decryption failed/);
  // The hub knows P but not Z; another backer has their own P.
  await assert.rejects(c.unwrapContentKey(await c.generateX25519(), D.publicKey, P, wrapped), /decryption failed/);
  await assert.rejects(c.unwrapContentKey(B, D.publicKey, v.slots[0].preimage, wrapped), /decryption failed/);
});

test("pooled commitment matches, verifies, and differs from the single one", async () => {
  const sealed = c.fromHex(v.pooled.sealed), wrapped = c.fromHex(v.pooled.wrapped);
  const msg = await c.commitmentMessage({
    requestId: v.commitment.requestId, paymentHash: H, ciphertext: sealed,
    buyerPublicKey: B.publicKey, reviewPublicKey: RK.publicKey, preview: te.encode(v.commitment.preview), wrappedKey: wrapped,
  });
  assert.equal(c.toHex(msg), v.pooled.message);
  assert.equal(await c.sign(SK, msg), v.pooled.signature);
  assert.ok(await c.verify(SK.publicKey, msg, v.pooled.signature));
  const r: Receipt = {
    version: 1, requestId: v.commitment.requestId, deliverer: { handle: "ama", signingPublicKey: SK.publicKey },
    paymentHash: H, preimage: P, amount: "1", asset: "CKB", deliveredAt: 0,
    ciphertextSha256: c.toHex(await c.sha256(sealed)), buyerPublicKey: B.publicKey, reviewPublicKey: RK.publicKey,
    previewSha256: c.toHex(await c.sha256(te.encode(v.commitment.preview))),
    wrappedKeySha256: c.toHex(await c.sha256(wrapped)), commitment: v.pooled.signature, review: null,
  };
  assert.deepEqual(await verifyReceipt(r), { ok: true });
  assert.equal((await verifyReceipt({ ...r, wrappedKeySha256: c.toHex(new Uint8Array(32)) })).ok, false);
  assert.equal((await verifyReceipt({ ...r, wrappedKeySha256: undefined })).ok, false);
});

test("leave message matches and verifies", async () => {
  const msg = c.leaveMessage({ requestId: v.commitment.requestId, paymentHash: H });
  assert.equal(c.toHex(msg), v.leave.message);
  assert.equal(await c.sign(RK, msg), v.leave.signature);
  assert.ok(!(await c.verify(RK.publicKey, c.leaveMessage({ requestId: v.commitment.requestId + 1, paymentHash: H }), v.leave.signature)));
});

const SUB = v.subcontract;
const SX: c.KeyPair = SUB.x25519, SSK: c.KeyPair = SUB.ed25519;

test("subcontract: K_i handed over seals a deliverable the buyer opens as usual", async () => {
  const k = await c.deliverableKey(D, B.publicKey, P);
  assert.equal(c.toHex(k), v.deliverable.key);
  const sealed = await c.sealWithDeliverableKey(k, H, te.encode(v.deliverable.plaintext), nonce);
  assert.equal(c.toHex(sealed), v.deliverable.sealed);
  assert.equal(td.decode(await c.openDeliverable(B, D.publicKey, P, sealed)), v.deliverable.plaintext);
  await assert.rejects(c.sealWithDeliverableKey(k.subarray(1), H, te.encode("x")), RangeError);
});

test("subcontract handoff matches the Python vectors; only the subcontractor opens it", async () => {
  assert.equal(c.toHex(await c.sharedSecret(D, SX.publicKey)), SUB.sharedSecret);
  const id = v.commitment.requestId;
  const sealed = await c.sealHandoff(D, SX.publicKey, id, H, te.encode(SUB.handoffPlaintext), nonce);
  assert.equal(c.toHex(sealed), SUB.handoffSealed);
  assert.equal(td.decode(await c.openHandoff(SX, D.publicKey, id, H, sealed)), SUB.handoffPlaintext);
  await assert.rejects(c.openHandoff(B, D.publicKey, id, H, sealed));
  await assert.rejects(c.openHandoff(SX, D.publicKey, id + 1, H, sealed));
  // The handoff carries K_i but never P_i.
  assert.ok(!SUB.handoffPlaintext.includes(P.slice(2)));
});

test("margin invoice: sealed to the subcontractor, signed by the deliverer, unreadable to anyone else", async () => {
  const id = v.commitment.requestId, M = SUB.marginInvoice;
  const sealed = await c.sealMarginInvoice(D, SX.publicKey, id, H, M.plaintext, nonce);
  assert.equal(c.toHex(sealed), M.sealed);
  assert.equal(await c.openMarginInvoice(SX, D.publicKey, id, H, sealed), M.plaintext);
  await assert.rejects(c.openMarginInvoice(B, D.publicKey, id, H, sealed));
  // A handoff key does not open it (separate domain).
  await assert.rejects(c.openHandoff(SX, D.publicKey, id, H, sealed));
  const msg = c.subMarginMessage({ requestId: id, paymentHash: H, sealedSha256: c.toHex(await c.sha256(sealed)) });
  assert.equal(c.toHex(msg), M.message);
  assert.equal(await c.sign(SK, msg), M.signature);
});

test("delegation, held and end messages match and verify; receipts check the chain", async () => {
  const id = v.commitment.requestId;
  const del = c.delegationMessage({ requestId: id, paymentHash: H, subSigningPublicKey: SSK.publicKey, subX25519PublicKey: SX.publicKey, margin: BigInt(SUB.margin) });
  assert.equal(c.toHex(del), SUB.delegation.message);
  assert.equal(await c.sign(SK, del), SUB.delegation.signature);
  const held = c.subHeldMessage({ requestId: id, paymentHash: H, amount: BigInt(SUB.payout) });
  assert.equal(c.toHex(held), SUB.held.message);
  assert.equal(await c.sign(SSK, held), SUB.held.signature);
  const end = c.subEndMessage({ requestId: id, paymentHash: H });
  assert.equal(c.toHex(end), SUB.end.message);
  assert.equal(await c.sign(SK, end), SUB.end.signature);

  const sealed = c.fromHex(v.deliverable.sealed);
  const r: Receipt = {
    version: 1, requestId: id, deliverer: { handle: "ama", signingPublicKey: SK.publicKey },
    paymentHash: H, preimage: P, amount: "1", asset: "CKB", deliveredAt: 0,
    ciphertextSha256: c.toHex(await c.sha256(sealed)), buyerPublicKey: B.publicKey, reviewPublicKey: RK.publicKey,
    previewSha256: c.toHex(await c.sha256(te.encode(v.commitment.preview))), commitment: SUB.commitmentBySub, review: null,
    subcontract: { handle: "kojo", signingPublicKey: SSK.publicKey, x25519PublicKey: SX.publicKey, margin: SUB.margin, delegation: SUB.delegation.signature },
  };
  assert.deepEqual(await verifyReceipt(r), { ok: true });
  // A different margin, a forged delegation, or the subcontract left off: all fail.
  assert.match((await verifyReceipt({ ...r, subcontract: { ...r.subcontract!, margin: "1" } }) as any).reason, /did not hand/);
  assert.equal((await verifyReceipt({ ...r, subcontract: { ...r.subcontract!, delegation: await c.sign(SSK, del) } })).ok, false);
  assert.equal((await verifyReceipt({ ...r, subcontract: undefined })).ok, false);
  await assert.rejects(Promise.resolve().then(() => c.delegationMessage({ requestId: id, paymentHash: H, subSigningPublicKey: SSK.publicKey, subX25519PublicKey: SX.publicKey, margin: -1n })), RangeError);
});
