// The deliverer's side, as the web app runs it. The slot seed and keys never leave the
// device: the hub only ever gets payment hashes, public keys, ciphertext and signatures.
import { actionMessage, giftMessage, openChipInNote, openCircleKey, openThanks, unpad, wrapForHonoree } from "../../crypto/src/circles.ts";
import * as c from "../../crypto/src/handover.ts";
import { type Currency, HOLD_AUTO_FAIL_MS, HOP_EXPIRY_DELTA_MS } from "../../fiber-rpc/src/index.ts";
import { type AnyRequestView, ApiError, fromBase64, type HandoverApi, type PoolView, type RequestView, toBase64 } from "./api.ts";
import { type DelivererSecrets, KEYS, type SecretStore } from "./store.ts";
import type { HoldNode, PayoutInvoicer } from "./wallet.ts";

export interface InboxItem {
  request: AnyRequestView;
  /** The buyer's request, decrypted on this device (pools are public). Null if it couldn't be opened. */
  text: string | null;
  /** "subcontractor": another deliverer handed this request to you. */
  role: "deliverer" | "subcontractor";
  /** A circle backup: no sealed note; the person's card was read in the circle when it was taken. */
  backup?: boolean;
  /** A circle's chip-in gift: `text` is the host's note, opened from the copy sealed to this maker. */
  gift?: boolean;
  error?: string;
}

/** Subcontracting timings (milliseconds). See apps/backend/src/types.ts and experiments/e9. */
export const SUBCONTRACT = {
  /** The subcontractor's payout hold invoice. The hub refuses it unless its hold has this much left, plus 1 h. */
  payoutHoldMs: 12 * 3600_000,
  /** The deliverer's margin hold invoice: fnn's 160 min minimum plus an hour to settle it. */
  marginHoldMs: 220 * 60_000,
  /**
   * The longest margin hold a subcontractor accepts: with the hub's 4 h hop its payment then
   * resolves by 8 h. The hub's payout TLC to it expires ≥ 16 h out, so the hold auto-fails no
   * sooner than 13 h 20 min.
   */
  maxMarginHoldMs: 4 * 3600_000,
  /** The margin payment is capped to resolve this long before the payout hold would fail by itself. */
  settleMarginMs: 60 * 60_000,
  /** The margin is reduced by a random amount up to this share, so the hub can't guess the exact invoice amount. */
  marginBlindBps: 100,
  marginBlindMax: 1n << 24n,
};

/** What a tick did, for logs and the UI. */
export interface SubcontractStep { requestId: number; role: "deliverer" | "subcontractor"; did: string }

export interface DelivererOptions {
  currency: Currency;
  /** Upload more payment hashes when fewer than this many are free. */
  minFreeSlots?: number;
  slotBatchSize?: number;
}

const td = new TextDecoder();

export class Deliverer {
  readonly api: HandoverApi;
  readonly store: SecretStore;
  readonly invoicer: PayoutInvoicer;
  readonly opts: DelivererOptions;
  private s: DelivererSecrets;
  /** fnn allows one invoice per hash per node, so a retried delivery reuses the invoice it made. */
  private payoutInvoices = new Map<string, string>();

  private constructor(api: HandoverApi, store: SecretStore, invoicer: PayoutInvoicer, s: DelivererSecrets, opts: DelivererOptions) {
    this.api = api;
    this.store = store;
    this.invoicer = invoicer;
    this.s = s;
    this.opts = opts;
  }

  get id() { return this.s.delivererId; }
  get handle() { return this.s.handle; }

  /** New account: make a seed and keys on this device, register the public keys, upload hashes. */
  static async create(
    api: HandoverApi, store: SecretStore, invoicer: PayoutInvoicer,
    p: { handle: string; displayName: string }, opts: DelivererOptions,
  ) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const x25519 = await c.generateX25519();
    const ed25519 = await c.generateEd25519();
    const { id } = await api.registerDeliverer({
      handle: p.handle, displayName: p.displayName, x25519PublicKey: x25519.publicKey, signingPublicKey: ed25519.publicKey,
    });
    // Saved before anything else: losing the seed after hashes are uploaded would strand payouts.
    const s: DelivererSecrets = { delivererId: id, handle: p.handle, seed: c.toHex(seed), x25519, ed25519 };
    await store.set(KEYS.deliverer(p.handle), s);
    const d = new Deliverer(api, store, invoicer, s, opts);
    await d.topUp();
    return d;
  }

  static async load(api: HandoverApi, store: SecretStore, invoicer: PayoutInvoicer, handle: string, opts: DelivererOptions) {
    const s = await store.get<DelivererSecrets>(KEYS.deliverer(handle));
    if (!s) throw new Error(`no deliverer @${handle} on this device`);
    const profile = await api.profile(handle);
    if (profile.signingPublicKey !== s.ed25519.publicKey || profile.x25519PublicKey !== s.x25519.publicKey)
      throw new Error(`the hub's keys for @${handle} don't match this device`);
    return new Deliverer(api, store, invoicer, s, opts);
  }

  /**
   * The maker's consent to a circle backup: their deliverer key signs the same action message
   * the member signed, so nobody can sign a maker up without them (deliverables/29 §4.8).
   */
  async signCircleAction(circleId: string, action: string, payload: string, time: number): Promise<c.Hex> {
    return c.sign(this.s.ed25519, await actionMessage({ circleId, action, body: new TextEncoder().encode(payload), time }));
  }

  /** An on-call maker opens the circle key the host sealed to them, to read waiting cards. */
  openCircleKey(circleId: string, sealedKey: Uint8Array) {
    return openCircleKey(this.s.x25519, sealedKey, circleId);
  }

  /** Thank-you notes for a backup this maker made: sealed to their key, read only here. */
  async thanks(requestId: number): Promise<string[]> {
    const { cid, notes } = await this.api.circles.thanks(requestId);
    return Promise.all(notes.map(async (n) => new TextDecoder().decode(unpad(await openThanks(this.s.x25519, fromBase64(n), cid)))));
  }

  /** Upload the next batch of payment hashes, signed. */
  async topUp(count = this.opts.slotBatchSize ?? 50) {
    const { nextSlot } = await this.api.profile(this.handle);
    const batch = await c.slotBatch(c.fromHex(this.s.seed, 32), nextSlot, count);
    return this.api.addSlots(this.id, batch, await c.sign(this.s.ed25519, c.slotBatchMessage(batch)));
  }

  /** Keeps enough free hashes for new requests. Call it when the app opens. */
  async ensureSlots() {
    const { freeSlots } = await this.api.profile(this.handle);
    if (freeSlots < (this.opts.minFreeSlots ?? 10)) await this.topUp();
  }

  /** For a pooled offer `priceShannons` is the smallest pledge and `goalShannons` the total needed. */
  createOffer(p: { title: string; description?: string; priceShannons: bigint; deliveryWindowSec: number; goalShannons?: bigint }) {
    return this.api.createOffer({
      delivererId: this.id, title: p.title, description: p.description, price: p.priceShannons.toString(), deliveryWindowSec: p.deliveryWindowSec,
      ...(p.goalShannons != null ? { pooled: true, goal: p.goalShannons.toString() } : {}),
    });
  }

  async inbox(): Promise<InboxItem[]> {
    const items = await this.api.inbox(this.id);
    return Promise.all(items.map(async (request) => {
      if (request.kind === "pooled") {
        if (!request.circle) return { request, text: request.text, role: "deliverer" as const };
        // A circle's chip in: `text` is sealed under the circle key; the maker reads its own copy.
        try {
          const note = await openChipInNote(this.s.x25519, fromBase64(request.makerNote ?? ""), request.circle.cid);
          return { request, text: td.decode(note), role: "deliverer" as const, gift: true };
        } catch (e) {
          return { request, text: null, role: "deliverer" as const, gift: true, error: e instanceof Error ? e.message : String(e) };
        }
      }
      const role = this.isSub(request) ? "subcontractor" as const : "deliverer" as const;
      if (role === "deliverer" && !request.requestCiphertext) return { request, text: null, role, backup: true };
      try {
        const text = role === "subcontractor"
          ? (await this.openHandoff(request)).text
          : td.decode(await c.openRequest(this.s.x25519, request.buyerPublicKey, fromBase64(request.requestCiphertext ?? "")));
        return { request, text, role };
      } catch (e) {
        return { request, text: null, role, error: e instanceof Error ? e.message : String(e) };
      }
    }));
  }

  decline(requestId: number) {
    return this.api.decline(requestId);
  }

  /**
   * Seal the work to the buyer, sign what was delivered and to whom, and hand the hub an
   * invoice from the deliverer's own node on the same payment hash. Payment arrives when
   * the hub pays that invoice; the buyer can open the work only after that.
   */
  async deliver(requestId: number, p: { data: Uint8Array; preview?: { mime: string; data: Uint8Array } }) {
    const v = await this.api.request(requestId);
    if (v.kind === "single" && this.isSub(v)) return this.deliverAsSub(v, p);
    if (v.deliverer.handle !== this.handle) throw new Error(`request ${requestId} is not for @${this.handle}`);
    if (v.kind === "pooled") return this.deliverPooled(requestId, p);
    if (v.state !== "OPEN") throw new Error(`request ${requestId} is ${v.state}`);
    // Checked before making the payout invoice: fnn allows one invoice per hash, and the
    // margin invoice will need it (found in experiments/e9).
    if (v.subcontract && v.subcontract.state !== "ENDED")
      throw new Error(`request ${requestId} is handed to @${v.subcontract.handle}; take it back before delivering it yourself`);
    const preimage = await c.slotSecret(c.fromHex(this.s.seed, 32), v.slot);
    if ((await c.paymentHash(preimage)) !== v.paymentHash) throw new Error("the hub's slot doesn't match this device's seed");
    const ciphertext = await c.sealDeliverable(this.s.x25519, v.buyerPublicKey, preimage, p.data);
    const commitment = await c.sign(this.s.ed25519, await c.commitmentMessage({
      requestId, paymentHash: v.paymentHash, ciphertext,
      buyerPublicKey: v.buyerPublicKey, reviewPublicKey: v.reviewPublicKey, preview: p.preview?.data,
    }));
    const payoutInvoice = await this.payoutInvoice(requestId, preimage, v.paymentHash, v.payoutAmount);
    return this.api.deliver(requestId, {
      payoutInvoice, ciphertext: toBase64(ciphertext), commitment,
      preview: p.preview ? { mime: p.preview.mime, data: toBase64(p.preview.data) } : undefined,
    });
  }

  /**
   * A pool: the work is encrypted once under a fresh content key; each backer held right now
   * gets that key sealed to them (W_j), a signature naming them, and a payout invoice on their
   * hash. If someone joins or leaves meanwhile the hub refuses, and this tries again.
   */
  async deliverPooled(requestId: number, p: { data: Uint8Array; preview?: { mime: string; data: Uint8Array } }): Promise<PoolView> {
    const ck = c.newContentKey();
    const ciphertext = await c.sealPooled(ck, requestId, p.data);
    for (let attempt = 0; ; attempt++) {
      const v = await this.api.pool(requestId);
      if (v.deliverer.handle !== this.handle) throw new Error(`request ${requestId} is not for @${this.handle}`);
      if (v.state !== "FUNDED") throw new Error(`pool ${requestId} is ${v.state}`);
      // Checked before any payout invoice is made: a node allows one invoice per hash, ever.
      if (v.circle && (!v.circle.honoreeIK || !v.circle.openingPublic))
        throw new Error("this circle's sign-ups haven't closed yet: deliver once they have");
      const seed = c.fromHex(this.s.seed, 32);
      const backers = await Promise.all(v.pledges.filter((x) => x.state === "HELD").map(async (x) => {
        const preimage = await c.slotSecret(seed, x.slot);
        if ((await c.paymentHash(preimage)) !== x.paymentHash) throw new Error("the hub's slot doesn't match this device's seed");
        const wrappedKey = await c.wrapContentKey(this.s.x25519, x.buyerPublicKey, preimage, ck);
        const commitment = await c.sign(this.s.ed25519, await c.commitmentMessage({
          requestId, paymentHash: x.paymentHash, ciphertext, wrappedKey,
          buyerPublicKey: x.buyerPublicKey, reviewPublicKey: x.reviewPublicKey, preview: p.preview?.data,
        }));
        const payoutInvoice = await this.payoutInvoice(requestId, preimage, x.paymentHash, x.payoutAmount);
        return { paymentHash: x.paymentHash, wrappedKey: toBase64(wrappedKey), commitment, payoutInvoice };
      }));
      // A circle's gift also opens for the honoree, at the opening and not before (W_h).
      let honoree: { wrappedKey: string; commitment: c.Hex } | undefined;
      if (v.circle) {
        const { cid, honoreeIK, openingPublic } = v.circle as { cid: c.Hex; honoreeIK: c.Hex; openingPublic: c.Hex };
        const wrapped = await wrapForHonoree(this.s.x25519, honoreeIK, openingPublic, cid, requestId, ck);
        const msg = await giftMessage({ circleId: cid, requestId, ciphertextSha256: c.toHex(await c.sha256(ciphertext)), wrappedKey: wrapped, honoreeIK, openingPublic });
        honoree = { wrappedKey: toBase64(wrapped), commitment: await c.sign(this.s.ed25519, msg) };
      }
      try {
        return await this.api.deliverPooled(requestId, {
          ciphertext: toBase64(ciphertext), backers, honoree,
          preview: p.preview ? { mime: p.preview.mime, data: toBase64(p.preview.data) } : undefined,
        });
      } catch (e) {
        if (attempt < 2 && e instanceof ApiError && e.status === 409 && /exactly|changed/.test(e.message)) continue;
        throw e;
      }
    }
  }

}

/** Uniform in [0, n). */
function randomBelow(n: bigint): bigint {
  if (n <= 1n) return 0n;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let x = 0n;
  for (const b of bytes) x = (x << 8n) | BigInt(b);
  return x % n; // 128 random bits for n < 2^25: bias is negligible
}
