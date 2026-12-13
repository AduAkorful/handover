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

  private async sign(action: "offer" | "decline", body: object) {
    const payload = JSON.stringify(body), time = Date.now();
    return { payload, time, signature: await c.sign(this.s.ed25519, await c.makerMessage({ delivererId: this.id, action, payload, time })) };
  }

  /** For a pooled offer `priceShannons` is the smallest pledge and `goalShannons` the total needed. */
  async createOffer(p: { title: string; description?: string; priceShannons: bigint; deliveryWindowSec: number; goalShannons?: bigint }) {
    const offer = {
      title: p.title, description: p.description, price: p.priceShannons.toString(), deliveryWindowSec: p.deliveryWindowSec,
      ...(p.goalShannons != null ? { pooled: true, goal: p.goalShannons.toString() } : {}),
    };
    return this.api.createOffer({ delivererId: this.id, ...(await this.sign("offer", offer)) });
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

  /** Tell the hub which wallet to pay, by its node's public key. Real time: payments run on it. */
  async nameWallet(pubkey: string) {
    const time = Date.now();
    return this.api.nameWallet(this.id, { pubkey, time, signature: await c.sign(this.s.ed25519, c.walletMessage({ pubkey, time })) });
  }

  async decline(requestId: number) {
    return this.api.decline(requestId, await this.sign("decline", { requestId }));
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

  // ---------- subcontracting (E) ----------

  private get node(): HoldNode {
    if (!this.invoicer.hold) throw new Error("subcontracting needs your own Fiber node (hold invoices)");
    return this.invoicer.hold;
  }

  private isSub(v: AnyRequestView): v is RequestView {
    return v.kind === "single" && v.subcontract?.handle === this.handle && v.subcontract.state !== "ENDED";
  }

  /**
   * Hand an OPEN request to another deliverer, who keeps the payout less `marginShannons`
   * and pays you that margin on the same payment hash when they deliver. They get the request
   * text and the key the buyer's file must be sealed with; never your payment secret.
   * You must be online when they deliver: your device releases the secret once paid.
   */
  async subcontract(requestId: number, p: { subHandle: string; marginShannons: bigint }) {
    this.node;
    const v = await this.api.request(requestId);
    if (v.kind !== "single" || v.deliverer.handle !== this.handle) throw new Error(`request ${requestId} is not a single request for @${this.handle}`);
    if (v.state !== "OPEN") throw new Error(`request ${requestId} is ${v.state}`);
    if (p.marginShannons <= 0n || p.marginShannons >= BigInt(v.payoutAmount)) throw new Error(`margin must be between 0 and ${v.payoutAmount}`);
    const preimage = await this.preimageFor(v);
    // fnn allows one invoice per hash per node, ever; the margin invoice will need this hash.
    if (await this.node.invoice(v.paymentHash)) throw new Error("your node already has an invoice for this payment, so it can't be handed on");
    const text = td.decode(await c.openRequest(this.s.x25519, v.buyerPublicKey, fromBase64(v.requestCiphertext)));
    const k = await c.deliverableKey(this.s.x25519, v.buyerPublicKey, preimage);
    const sub = await this.api.profile(p.subHandle);
    const handoff = await c.sealHandoff(this.s.x25519, sub.x25519PublicKey, requestId, v.paymentHash,
      new TextEncoder().encode(JSON.stringify({ text, contentKey: c.toHex(k) })));
    const delegation = await c.sign(this.s.ed25519, c.delegationMessage({
      requestId, paymentHash: v.paymentHash, subSigningPublicKey: sub.signingPublicKey, subX25519PublicKey: sub.x25519PublicKey, margin: p.marginShannons,
    }));
    return this.api.subcontract(requestId, { subHandle: p.subHandle, margin: p.marginShannons.toString(), handoff: toBase64(handoff), delegation });
  }

  /** Take a handed-on request back (as its deliverer) or decline it (as the subcontractor). Only before delivery. */
  async endSubcontract(requestId: number) {
    const v: RequestView = await this.api.request(requestId);
    return this.api.endSubcontract(requestId, { signature: await c.sign(this.s.ed25519, c.subEndMessage({ requestId, paymentHash: v.paymentHash })) });
  }

  /** Subcontractor: open the handoff and check the deliverer really signed it over to this device's keys. */
  private async openHandoff(v: RequestView) {
    const sc = v.subcontract!;
    if (sc.signingPublicKey !== this.s.ed25519.publicKey || sc.x25519PublicKey !== this.s.x25519.publicKey)
      throw new Error("the handoff names different keys than this device's");
    const ok = await c.verify(v.deliverer.signingPublicKey, c.delegationMessage({
      requestId: v.id, paymentHash: v.paymentHash, subSigningPublicKey: sc.signingPublicKey, subX25519PublicKey: sc.x25519PublicKey, margin: BigInt(sc.margin),
    }), sc.delegation);
    if (!ok) throw new Error("the deliverer's signature on this handoff doesn't check out");
    const j = JSON.parse(td.decode(await c.openHandoff(this.s.x25519, v.deliverer.x25519PublicKey, v.id, v.paymentHash, fromBase64(sc.handoff))));
    if (typeof j.text !== "string" || !/^0x[0-9a-f]{64}$/.test(j.contentKey)) throw new Error("the handoff is malformed");
    return { text: j.text as string, contentKey: c.fromHex(j.contentKey, 32) };
  }

  /**
   * Subcontractor: seal with the handed-over key (the buyer opens it as if the deliverer had),
   * sign it with your own key, and give the hub a hold invoice from your node. Your node holds
   * the payout until you pay the deliverer's margin, which reveals the secret that releases it.
   */
  private async deliverAsSub(v: RequestView, p: { data: Uint8Array; preview?: { mime: string; data: Uint8Array } }) {
    if (v.state !== "OPEN" || v.subcontract!.state !== "ACTIVE") throw new Error(`request ${v.id} is ${v.state}`);
    const { contentKey } = await this.openHandoff(v);
    const ciphertext = await c.sealWithDeliverableKey(contentKey, v.paymentHash, p.data);
    const commitment = await c.sign(this.s.ed25519, await c.commitmentMessage({
      requestId: v.id, paymentHash: v.paymentHash, ciphertext,
      buyerPublicKey: v.buyerPublicKey, reviewPublicKey: v.reviewPublicKey, preview: p.preview?.data,
    }));
    const existing = await this.node.invoice(v.paymentHash);
    const payoutInvoice = existing?.status === "Open" && existing.invoice.amount === BigInt(v.payoutAmount)
      ? existing.address
      : await this.node.holdInvoice({
        amount: BigInt(v.payoutAmount), paymentHash: v.paymentHash, currency: this.opts.currency,
        description: `Handover request ${v.id} (subcontract)`, expirySec: 3600, finalExpiryDeltaMs: SUBCONTRACT.payoutHoldMs,
      });
    return this.api.deliver(v.id, {
      payoutInvoice, ciphertext: toBase64(ciphertext), commitment,
      preview: p.preview ? { mime: p.preview.mime, data: toBase64(p.preview.data) } : undefined,
    });
  }

  /**
   * Moves subcontracted payouts along. Call it every few seconds while the app is open (both
   * sides must be online when the subcontractor delivers). Each step is safe to repeat.
   *
   *   subcontractor: payout held → say so → pay the margin → learn the secret → settle
   *   deliverer:     held statement and delivery check out → margin invoice → exact amount arrives → settle
   */
  async tick(): Promise<SubcontractStep[]> {
    if (!this.invoicer.hold) return [];
    const steps: SubcontractStep[] = [];
    for (const v of await this.api.inbox(this.id)) {
      if (v.kind !== "single" || v.state !== "DELIVERING" || v.subcontract?.state !== "DELIVERED") continue;
      try {
        const did = this.isSub(v) ? await this.tickAsSub(v) : v.deliverer.handle === this.handle ? await this.tickAsDeliverer(v) : null;
        if (did) steps.push({ requestId: v.id, role: this.isSub(v) ? "subcontractor" : "deliverer", did });
      } catch (e) {
        steps.push({ requestId: v.id, role: this.isSub(v) ? "subcontractor" : "deliverer", did: `error: ${e instanceof Error ? e.message : e}` });
      }
    }
    return steps;
  }

  private async tickAsSub(v: RequestView): Promise<string | null> {
    const sc = v.subcontract!, H = v.paymentHash;
    const inv = await this.node.invoice(H);
    if (!inv || inv.status === "Paid" || inv.status === "Cancelled" || inv.status === "Expired") return null;
    if (inv.status !== "Received") return null; // the hub hasn't paid yet
    const pay = await this.node.payment(H);
    if (pay?.status === "Success" && pay.preimage) {
      if ((await c.paymentHash(pay.preimage)) !== H) throw new Error("the margin payment returned a wrong secret");
      await this.node.settle(H, pay.preimage);
      return "settled the payout";
    }
    if (!sc.heldSignature) {
      await this.api.subHeld(v.id, {
        signature: await c.sign(this.s.ed25519, c.subHeldMessage({ requestId: v.id, paymentHash: H, amount: BigInt(v.payoutAmount) })),
      });
      return "told the deliverer the payout is held";
    }
    if (pay && pay.status !== "Failed") return null; // margin payment in flight
    if (!sc.marginInvoice || !sc.marginSignature) return null;
    const sealed = fromBase64(sc.marginInvoice);
    const signed = await c.verify(v.deliverer.signingPublicKey, c.subMarginMessage({
      requestId: v.id, paymentHash: H, sealedSha256: c.toHex(await c.sha256(sealed)),
    }), sc.marginSignature);
    if (!signed) throw new Error("the margin invoice isn't signed by the deliverer");
    const invoice = await c.openMarginInvoice(this.s.x25519, v.deliverer.x25519PublicKey, v.id, H, sealed);
    const m = await this.node.inspect(invoice);
    if (m.paymentHash !== H) throw new Error("the margin invoice is for a different payment");
    if (m.amount == null || m.amount <= 0n || m.amount > BigInt(sc.margin)) throw new Error(`the margin invoice asks for more than the agreed ${sc.margin}`);
    if (m.currency !== this.opts.currency || m.udtTypeScript != null) throw new Error("the margin invoice is in the wrong currency");
    if ((m.finalExpiryDeltaMs ?? 0) > SUBCONTRACT.maxMarginHoldMs) throw new Error("the margin invoice asks for too long a hold");
    // The margin TLC must resolve before this node's own payout hold fails by itself, with time
    // to settle; otherwise the deliverer could take the secret late and leave the payout unpaid.
    const held = await this.node.incoming(H);
    if (!held.length) return null;
    const limit = Math.min(...held.map((t) => t.expiryMs)) - Date.now() - HOLD_AUTO_FAIL_MS - SUBCONTRACT.settleMarginMs;
    if (limit < (m.finalExpiryDeltaMs ?? 0) + HOP_EXPIRY_DELTA_MS) return "not paying the margin: too little of the payout hold is left";
    await this.node.pay(invoice, { tlcExpiryLimitMs: limit });
    return pay?.status === "Failed" ? `retried the margin (${pay.failedError})` : "paid the margin";
  }

  private async tickAsDeliverer(v: RequestView): Promise<string | null> {
    const sc = v.subcontract!, H = v.paymentHash;
    if (!sc.heldSignature) return null;
    const preimage = await this.preimageFor(v);
    // Only a real, held delivery gets a margin invoice: the subcontractor's statement that the
    // hub's payout is locked on their node, and their signature on what the hub stored.
    const held = await c.verify(sc.signingPublicKey, c.subHeldMessage({ requestId: v.id, paymentHash: H, amount: BigInt(v.payoutAmount) }), sc.heldSignature);
    if (!held) throw new Error("the subcontractor's held statement doesn't check out");
    if (!v.commitment || !v.ciphertextSha256) throw new Error("no delivery stored");
    const committed = await c.verify(sc.signingPublicKey, c.commitmentMessageFromHashes({
      requestId: v.id, paymentHash: H, ciphertextSha256: v.ciphertextSha256, buyerPublicKey: v.buyerPublicKey, reviewPublicKey: v.reviewPublicKey,
      previewSha256: c.toHex(await c.sha256(v.preview ? fromBase64(v.preview.data) : new Uint8Array(0))),
    }), v.commitment);
    if (!committed) throw new Error("the stored delivery isn't the one the subcontractor signed");

    const inv = await this.node.invoice(H);
    if (!inv) {
      const margin = BigInt(sc.margin);
      let blind = (margin * BigInt(SUBCONTRACT.marginBlindBps)) / 10_000n;
      if (blind > SUBCONTRACT.marginBlindMax) blind = SUBCONTRACT.marginBlindMax;
      const amount = margin - randomBelow(blind + 1n);
      const address = await this.node.holdInvoice({
        amount, paymentHash: H, currency: this.opts.currency, description: `Handover request ${v.id} (margin)`,
        // Payable for as long as the subcontractor's node can hold the payout; one invoice per hash, so it must not lapse early.
        expirySec: 8 * 3600, finalExpiryDeltaMs: SUBCONTRACT.marginHoldMs,
      });
      await this.postMargin(v, address);
      return "sent the margin invoice";
    }
    if (inv.invoice.amount == null || inv.invoice.amount > BigInt(sc.margin) || inv.invoice.finalExpiryDeltaMs !== SUBCONTRACT.marginHoldMs)
      throw new Error("your node has another invoice on this payment, so the margin can't be invoiced");
    if (inv.status === "Open") {
      // Re-send if the hub lost it or it can't be ours (it is sealed, so compare by opening).
      if (!sc.marginInvoice || (await c.openMarginInvoice(this.s.x25519, sc.x25519PublicKey, v.id, H, fromBase64(sc.marginInvoice)).catch(() => null)) !== inv.address) {
        await this.postMargin(v, inv.address);
        return "re-sent the margin invoice";
      }
      return null;
    }
    if (inv.status !== "Received") return null;
    // Release the secret only for exactly one payment of exactly the amount only the
    // subcontractor knows. Anything else may be the hub paying it to learn the secret.
    const arriving = await this.node.incoming(H);
    if (arriving.length !== 1 || arriving[0].amount !== inv.invoice.amount)
      throw new Error(`margin arrived as ${arriving.map((t) => t.amount).join(", ") || "nothing"}, expected exactly ${inv.invoice.amount}; not releasing`);
    await this.node.settle(H, preimage);
    return "settled the margin";
  }

  private async postMargin(v: RequestView, invoice: string) {
    const sealed = await c.sealMarginInvoice(this.s.x25519, v.subcontract!.x25519PublicKey, v.id, v.paymentHash, invoice);
    const signature = await c.sign(this.s.ed25519, c.subMarginMessage({
      requestId: v.id, paymentHash: v.paymentHash, sealedSha256: c.toHex(await c.sha256(sealed)),
    }));
    await this.api.subMargin(v.id, { sealedInvoice: toBase64(sealed), signature });
  }

  private async preimageFor(v: { slot: number; paymentHash: string }) {
    const preimage = await c.slotSecret(c.fromHex(this.s.seed, 32), v.slot);
    if ((await c.paymentHash(preimage)) !== v.paymentHash) throw new Error("the hub's slot doesn't match this device's seed");
    return preimage;
  }

  private async payoutInvoice(requestId: number, preimage: c.Hex, paymentHash: string, amount: string) {
    const cached = this.payoutInvoices.get(paymentHash);
    if (cached) return cached;
    const inv = await this.invoicer.invoice({
      amount: BigInt(amount), preimage, currency: this.opts.currency, description: `Handover request ${requestId}`,
    });
    this.payoutInvoices.set(paymentHash, inv);
    return inv;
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
