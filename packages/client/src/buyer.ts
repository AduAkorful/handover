// The buyer's side, as the web app runs it. The hub is treated as untrusted for anything
// that matters: the deliverer's keys are pinned when asking, the preimage is checked
// against the payment hash, and the deliverable is checked against the deliverer's
// signature before it is opened.
import { signWithSeat } from "../../crypto/src/draw.ts";
import * as c from "../../crypto/src/handover.ts";
import { type Receipt, type ReceiptCheck, verifyReceipt } from "../../crypto/src/receipt.ts";
import { type AnyRequestView, fromBase64, type HandoverApi, type PoolView, type RequestView, toBase64 } from "./api.ts";
import { type BuyerRequestSecrets, KEYS, type SecretStore } from "./store.ts";
import type { Payer } from "./wallet.ts";

/** Something the hub sent doesn't match what the buyer's device knows or can check. */
export class VerificationError extends Error {}

export interface Opened {
  data: Uint8Array;
  preview: { mime: string; data: Uint8Array } | null;
  preimage: c.Hex;
  /** Where the preimage came from: the buyer's own wallet, or the hub (checked against the hash). */
  preimageSource: "wallet" | "hub";
}

export const FINAL_STATES = new Set(["DELIVERED", "RELEASED", "GOAL_MISSED", "ABANDONED"]);
/** A backer's own pledge is done: their file can be opened, or their money is back. */
export const FINAL_PLEDGE = new Set(["SETTLED", "RELEASED", "ABANDONED"]);

/** Done for this device: a single request has ended, or this backer's own pledge has. */
export function isOutcome(v: AnyRequestView): boolean {
  if (v.kind === "pooled") return FINAL_STATES.has(v.state) || (!!v.mine && FINAL_PLEDGE.has(v.mine.state));
  return FINAL_STATES.has(v.state);
}

const te = new TextEncoder();

export class Buyer {
  readonly api: HandoverApi;
  readonly store: SecretStore;
  readonly payer: Payer;
  readonly opts: { pollMs?: number };

  constructor(api: HandoverApi, store: SecretStore, payer: Payer, opts: { pollMs?: number } = {}) {
    this.api = api;
    this.store = store;
    this.payer = payer;
    this.opts = opts;
  }

  /** Seal the request to the deliverer and get the hub's invoice. Keys stay on this device. */
  async ask(p: { handle: string; offerId: number; text: string }) {
    const profile = await this.api.profile(p.handle);
    if (!profile.offers.some((o) => o.id === p.offerId)) throw new Error(`@${p.handle} has no offer ${p.offerId}`);
    const b = await c.generateX25519();
    const rk = await c.generateEd25519();
    const sealed = await c.sealRequest(b, profile.x25519PublicKey, te.encode(p.text));
    const r = await this.api.createRequest({
      offerId: p.offerId, buyerPublicKey: b.publicKey, reviewPublicKey: rk.publicKey, requestCiphertext: toBase64(sealed),
    });
    const secrets: BuyerRequestSecrets = {
      requestId: r.requestId, paymentHash: r.paymentHash, handle: p.handle,
      delivererX25519: profile.x25519PublicKey, delivererSigning: profile.signingPublicKey,
      b, rk, text: p.text, createdAt: Date.now(),
    };
    await this.store.set(KEYS.request(r.requestId), secrets);
    return r;
  }

  /**
   * Start a pool on a pooled offer: the text is public (every backer reads it), and this
   * device makes the first pledge. Others can join once it is paid.
   */
  async startPool(p: { handle: string; offerId: number; text: string; amountShannons: bigint; fundingPeriodSec: number }) {
    const profile = await this.api.profile(p.handle);
    if (!profile.offers.some((o) => o.id === p.offerId && o.pooled)) throw new Error(`@${p.handle} has no pooled offer ${p.offerId}`);
    const k = await this.newKeys();
    const r = await this.api.createPool({
      offerId: p.offerId, text: p.text, fundingPeriodSec: p.fundingPeriodSec, amount: p.amountShannons.toString(),
      buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey,
    });
    await this.keep(r.requestId, r.paymentHash, profile, k, p.text);
    return r;
  }

  /** Join someone's pool with a pledge of this size (at least the smallest pledge). */
  async back(p: { requestId: number; amountShannons: bigint }) {
    if (await this.store.get(KEYS.request(p.requestId))) throw new Error("this device already backs that pool");
    const v = await this.api.pool(p.requestId);
    const profile = await this.api.profile(v.deliverer.handle);
    if (profile.x25519PublicKey !== v.deliverer.x25519PublicKey || profile.signingPublicKey !== v.deliverer.signingPublicKey)
      throw new VerificationError("the pool and the deliverer's page show different keys");
    const k = await this.newKeys();
    const r = await this.api.pledge(p.requestId, { amount: p.amountShannons.toString(), buyerPublicKey: k.b.publicKey, reviewPublicKey: k.rk.publicKey });
    await this.keep(r.requestId, r.paymentHash, profile, k, v.text);
    return r;
  }

  /** Take this device's pledge back, before delivery starts. */
  async leave(requestId: number) {
    const s = await this.secrets(requestId);
    if (!s.pooled) throw new Error("only a pledge to a pool can be taken back");
    const signature = await c.sign(s.rk, c.leaveMessage({ requestId, paymentHash: s.paymentHash }));
    return this.api.leave(requestId, { paymentHash: s.paymentHash, signature });
  }

  private async newKeys() {
    return { b: await c.generateX25519(), rk: await c.generateEd25519() };
  }

  private async keep(requestId: number, paymentHash: c.Hex, profile: { handle: string; x25519PublicKey: c.Hex; signingPublicKey: c.Hex }, k: { b: c.KeyPair; rk: c.KeyPair }, text: string) {
    const secrets: BuyerRequestSecrets = {
      requestId, paymentHash, handle: profile.handle,
      delivererX25519: profile.x25519PublicKey, delivererSigning: profile.signingPublicKey,
      b: k.b, rk: k.rk, text, pooled: true, createdAt: Date.now(),
    };
    await this.store.set(KEYS.request(requestId), secrets);
  }

  pay(invoice: string) {
    return this.payer.pay(invoice);
  }

  /** The request as this device sees it: for a pool it includes this backer's own pledge (`mine`). */
  async status(requestId: number): Promise<AnyRequestView> {
    const s = await this.store.get<BuyerRequestSecrets>(KEYS.request(requestId));
    return s?.pooled ? this.api.pool(requestId, s.paymentHash) : this.api.request(requestId);
  }

  /** Polls until `done` says so. The web app can swap this for push later. */
  async waitFor(requestId: number, done: (v: any) => boolean, o: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    const end = Date.now() + (o.timeoutMs ?? 10 * 60_000);
    for (;;) {
      o.signal?.throwIfAborted();
      const v = await this.status(requestId);
      if (done(v)) return v;
      if (Date.now() > end) throw new Error(`timed out waiting on request ${requestId} (state ${v.state})`);
      await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 1500));
    }
  }

  /** Delivered, released or never paid (for a pool: this backer's own pledge). */
  waitForOutcome(requestId: number, o?: { timeoutMs?: number; signal?: AbortSignal }) {
    return this.waitFor(requestId, isOutcome, o);
  }

  async secrets(requestId: number): Promise<BuyerRequestSecrets> {
    const s = await this.store.get<BuyerRequestSecrets>(KEYS.request(requestId));
    if (!s) throw new Error(`no keys for request ${requestId} on this device`);
    return s;
  }

  async myRequests(): Promise<BuyerRequestSecrets[]> {
    const keys = await this.store.keys("request/");
    const all = await Promise.all(keys.map((k) => this.store.get<BuyerRequestSecrets>(k)));
    return all.filter((x): x is BuyerRequestSecrets => !!x).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Fetch, check and decrypt the deliverable. Throws VerificationError on anything that doesn't add up. */
  async open(requestId: number): Promise<Opened> {
    const s = await this.secrets(requestId);
    if (s.pooled) return this.openPooled(s);
    const v = await this.api.request(requestId);
    if (v.state !== "DELIVERED") throw new Error(`request ${requestId} is ${v.state}, not delivered`);
    checkPinned(v, s);
    const fromWallet = await this.payer.preimage(s.paymentHash);
    const preimage = fromWallet ?? v.preimage;
    if (!preimage) throw new Error("no preimage yet");
    if ((await c.paymentHash(preimage)) !== s.paymentHash) throw new VerificationError("preimage does not match the payment");
    const blob = await this.api.deliverable(requestId);
    const preview = v.preview ? { mime: v.preview.mime, data: fromBase64(v.preview.data) } : null;
    const msg = await c.commitmentMessage({
      requestId, paymentHash: s.paymentHash, ciphertext: blob,
      buyerPublicKey: s.b.publicKey, reviewPublicKey: s.rk.publicKey, preview: preview?.data,
    });
    if (!v.commitment || !(await c.verify(await signerFor(v, s), msg, v.commitment)))
      throw new VerificationError("the deliverable or preview is not the one the deliverer signed");
    let data: Uint8Array;
    try {
      data = await c.openDeliverable(s.b, s.delivererX25519, preimage, blob);
    } catch {
      throw new VerificationError("the deliverable could not be decrypted");
    }
    return { data, preview, preimage, preimageSource: fromWallet ? "wallet" : "hub" };
  }

  /** The preview, checked against the deliverer's signature. Available as soon as it's delivered. */
  async preview(requestId: number) {
    const s = await this.secrets(requestId);
    if (s.pooled) return this.previewPooled(s);
    const v = await this.api.request(requestId);
    if (!v.preview || !v.commitment || !v.ciphertextSha256) return null;
    checkPinned(v, s);
    const data = fromBase64(v.preview.data);
    const msg = c.commitmentMessageFromHashes({
      requestId, paymentHash: s.paymentHash, ciphertextSha256: v.ciphertextSha256,
      buyerPublicKey: s.b.publicKey, reviewPublicKey: s.rk.publicKey, previewSha256: c.toHex(await c.sha256(data)),
    });
    if (!(await c.verify(await signerFor(v, s), msg, v.commitment))) throw new VerificationError("the preview is not the one the deliverer signed");
    return { mime: v.preview.mime, data };
  }

  async review(requestId: number, p: { rating: number; text: string; showPreview: boolean }): Promise<Receipt> {
    const s = await this.secrets(requestId);
    const msg = await c.reviewMessage({ requestId, paymentHash: s.paymentHash, ...p });
    const signature = s.rk.seat ? await signWithSeat(s.rk.privateKey, msg) : await c.sign(s.rk, msg);
    const receipt = await this.api.review(requestId, { ...p, signature, ...(s.pooled ? { paymentHash: s.paymentHash } : {}) });
    await this.checkReceipt(receipt, s);
    return receipt;
  }

  async receipt(requestId: number): Promise<Receipt> {
    const s = await this.secrets(requestId);
    const receipt = await this.api.receipt(requestId, s.pooled ? s.paymentHash : undefined);
    await this.checkReceipt(receipt, s);
    return receipt;
  }

  /** A pool: this backer's secret unwraps the content key, which opens the one shared file. */
  private async openPooled(s: BuyerRequestSecrets): Promise<Opened> {
    const v = await this.api.pool(s.requestId, s.paymentHash);
    const me = checkPinnedPool(v, s);
    if (me.state !== "SETTLED") throw new Error(`your pledge is ${me.state}, not delivered`);
    const fromWallet = await this.payer.preimage(s.paymentHash);
    const preimage = fromWallet ?? me.preimage;
    if (!preimage) throw new Error("no preimage yet");
    if ((await c.paymentHash(preimage)) !== s.paymentHash) throw new VerificationError("preimage does not match the payment");
    if (!me.wrappedKey || !me.commitment) throw new VerificationError("the hub sent no key for this backer");
    const wrapped = fromBase64(me.wrappedKey);
    const blob = await this.api.deliverable(s.requestId);
    const preview = v.preview ? { mime: v.preview.mime, data: fromBase64(v.preview.data) } : null;
    const msg = await c.commitmentMessage({
      requestId: s.requestId, paymentHash: s.paymentHash, ciphertext: blob, wrappedKey: wrapped,
      buyerPublicKey: s.b.publicKey, reviewPublicKey: s.rk.publicKey, preview: preview?.data,
    });
    if (!(await c.verify(s.delivererSigning, msg, me.commitment)))
      throw new VerificationError("the deliverable, key or preview is not the one the deliverer signed for you");
    let data: Uint8Array;
    try {
      const ck = await c.unwrapContentKey(s.b, s.delivererX25519, preimage, wrapped);
      data = await c.openPooled(ck, s.requestId, blob);
    } catch {
      throw new VerificationError("the deliverable could not be decrypted");
    }
    return { data, preview, preimage, preimageSource: fromWallet ? "wallet" : "hub" };
  }

  private async previewPooled(s: BuyerRequestSecrets) {
    const v = await this.api.pool(s.requestId, s.paymentHash);
    const me = checkPinnedPool(v, s);
    if (!v.preview || !me.commitment || !me.wrappedKey || !v.ciphertextSha256) return null;
    const data = fromBase64(v.preview.data);
    const msg = c.commitmentMessageFromHashes({
      requestId: s.requestId, paymentHash: s.paymentHash, ciphertextSha256: v.ciphertextSha256,
      wrappedKeySha256: c.toHex(await c.sha256(fromBase64(me.wrappedKey))),
      buyerPublicKey: s.b.publicKey, reviewPublicKey: s.rk.publicKey, previewSha256: c.toHex(await c.sha256(data)),
    });
    if (!(await c.verify(s.delivererSigning, msg, me.commitment))) throw new VerificationError("the preview is not the one the deliverer signed");
    return { mime: v.preview.mime, data };
  }

  private async checkReceipt(r: Receipt, s: BuyerRequestSecrets) {
    const check = await verifyReceipt(r);
    if (!check.ok) throw new VerificationError(`receipt: ${check.reason}`);
    if (r.requestId !== s.requestId || r.paymentHash !== s.paymentHash || r.buyerPublicKey !== s.b.publicKey
      || r.reviewPublicKey !== s.rk.publicKey || r.deliverer.signingPublicKey !== s.delivererSigning)
      throw new VerificationError("receipt is for a different request, buyer or deliverer");
  }
}

function checkPinnedPool(v: PoolView, s: BuyerRequestSecrets) {
  const me = v.mine;
  if (!me || me.paymentHash !== s.paymentHash || me.buyerPublicKey !== s.b.publicKey || me.reviewPublicKey !== s.rk.publicKey)
    throw new VerificationError("the hub returned a different pledge");
  if (v.deliverer.x25519PublicKey !== s.delivererX25519 || v.deliverer.signingPublicKey !== s.delivererSigning)
    throw new VerificationError("the deliverer's keys changed since you pledged");
  return me;
}

/**
 * Who signed the delivery: the deliverer you asked, or someone they handed it to. A
 * subcontractor counts only with the deliverer's own signature (key pinned when you asked)
 * naming that subcontractor's keys for this request.
 */
async function signerFor(v: RequestView, s: BuyerRequestSecrets): Promise<c.Hex> {
  const sc = v.subcontract;
  if (!sc || sc.state !== "DELIVERED") return s.delivererSigning;
  const ok = await c.verify(s.delivererSigning, c.delegationMessage({
    requestId: v.id, paymentHash: s.paymentHash, subSigningPublicKey: sc.signingPublicKey, subX25519PublicKey: sc.x25519PublicKey, margin: BigInt(sc.margin),
  }), sc.delegation);
  if (!ok) throw new VerificationError("the deliverer did not hand this request to the person who delivered it");
  return sc.signingPublicKey;
}

function checkPinned(v: RequestView, s: BuyerRequestSecrets) {
  if (v.paymentHash !== s.paymentHash || v.buyerPublicKey !== s.b.publicKey || v.reviewPublicKey !== s.rk.publicKey)
    throw new VerificationError("the hub returned a different request");
  if (v.deliverer.x25519PublicKey !== s.delivererX25519 || v.deliverer.signingPublicKey !== s.delivererSigning)
    throw new VerificationError("the deliverer's keys changed since the request was made");
}

/**
 * A deliverer's public reviews, each checked in this browser: receipt valid, and any shown
 * preview is the one the deliverer signed. The deliverer's signing key is the one the hub
 * publishes on their profile; reviews signed under any other key are marked unverified.
 */
export async function verifiedReviews(api: HandoverApi, handle: string) {
  const [page, profile] = await Promise.all([api.reviews(handle), api.profile(handle)]);
  const reviews = await Promise.all(page.reviews.map(async ({ receipt, preview }) => {
    let check: ReceiptCheck = await verifyReceipt(receipt);
    if (check.ok && receipt.deliverer.signingPublicKey !== profile.signingPublicKey) check = { ok: false, reason: "signed under a different deliverer key" };
    const previewBytes = preview ? fromBase64(preview.data) : null;
    if (check.ok && previewBytes && c.toHex(await c.sha256(previewBytes)) !== receipt.previewSha256)
      check = { ok: false, reason: "preview does not match the receipt" };
    return { receipt, preview: preview && previewBytes ? { mime: preview.mime, data: previewBytes } : null, check };
  }));
  const ok = reviews.filter((r) => r.check.ok);
  const average = ok.length ? Math.round((ok.reduce((n, r) => n + r.receipt.review!.rating, 0) / ok.length) * 10) / 10 : null;
  // The hub's count covers all reviews; only the listed page can be checked here.
  return { hubCount: page.count, hubAverage: page.average, verifiedCount: ok.length, verifiedAverage: average, reviews };
}
