// User actions: register, upload hashes, create offers and requests, decline, deliver.
// Each action writes its state change first; RPC calls that move money happen in the
// driver afterwards, so a crash always leaves a state the driver can finish (§4.3).
import { createHash } from "node:crypto";
import { giftMessage, SEALED_CHIP_IN_MAKER_BYTES } from "../../../packages/crypto/src/circles.ts";
import {
  commitmentMessage, delegationMessage, leaveMessage, makerMessage, MAX_REVIEW_TEXT_BYTES, reviewMessage, sha256, slotBatchMessage, subEndMessage,
  subHeldMessage, subMarginMessage, toHex, verify,
} from "../../../packages/crypto/src/handover.ts";
import type { Receipt } from "../../../packages/crypto/src/receipt.ts";
import type { FiberClient, Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { type Db, storeBlob, tx } from "./db.ts";
import { movePledge, moveRequest, recordCreated, TERMINAL_PLEDGE, TransitionError } from "./engine.ts";
import { closePool, collectingDeadline, COUNTED, POOL_OPEN, poolPledges, poolTotals, reconcilePool } from "./pool.ts";
import {
  backupHoldExpiresAt, DEFAULT_FINAL_EXPIRY_DELTA_MS, holdFloorMs, type HubConfig, MAX_POOL_PLEDGES, maxDeliveryWindowSec, type OfferRow, payoutNeedMs, type PledgeRow, type RequestRow, singleHoldFloorMs, type SubcontractRow,
  UserError,
} from "./types.ts";

const HASH = /^0x[0-9a-f]{64}$/;
const KEY = HASH; // 32-byte public keys, same shape
const SIG = /^0x[0-9a-f]{128}$/;
// AES-GCM output: 12-byte nonce + 16-byte tag at least.
const MIN_SEALED = 28;
const MAX_REQUEST_BYTES = 16 * 1024;
const PREVIEW_TYPES = new Set(["text/plain", "image/jpeg", "image/png", "image/webp"]);
const HANDLE = /^[a-z0-9_]{2,32}$/;
// W_j: 12-byte nonce + 32-byte content key + 16-byte tag.
const WRAPPED_KEY_BYTES = 60;
const MAX_POOL_TEXT_BYTES = 4000;
/** How far a signed instruction's time may be from ours. */
export const MAX_SKEW_MS = 120_000;
/** A chip-in must stay open at least this long, so people have a chance to see it. */
const MIN_CHIP_IN_MS = 3_600_000;
const MIN_FUNDING_SEC = 600;
// The handoff carries the request text (≤ 16 KB sealed) and the content key, JSON-escaped.
const MAX_HANDOFF_BYTES = 64 * 1024;
const OPEN_STATES = "('AWAITING_PAYMENT','OPEN','COLLECTING','FUNDED','DELIVERING')";
// A backup maker gets at least this long to deliver.
export const MIN_BACKUP_WINDOW_MS = 60 * 60_000;

export class Service {
  readonly db: Db;
  readonly fiber: FiberClient;
  readonly cfg: HubConfig;
  /** Called after a user action so the driver handles the pledge without waiting for its next tick. */
  onChange: (pledgeId: number) => void = () => {};

  constructor(db: Db, fiber: FiberClient, cfg: HubConfig) {
    this.db = db;
    this.fiber = fiber;
    this.cfg = cfg;
  }

  /** The deliverer's device makes both key pairs and keeps the private halves. */
  registerDeliverer(p: { handle: string; displayName: string; x25519PublicKey: string; signingPublicKey: string }) {
    if (!HANDLE.test(p.handle)) throw new UserError("handle must be 2-32 characters: a-z, 0-9, _");
    if (!p.displayName?.trim()) throw new UserError("displayName is required");
    if (!KEY.test(p.x25519PublicKey ?? "")) throw new UserError("x25519PublicKey must be 32 bytes of hex");
    if (!KEY.test(p.signingPublicKey ?? "")) throw new UserError("signingPublicKey must be 32 bytes of hex");
    try {
      const r = this.db
        .prepare("insert into deliverers (handle, display_name, x25519_public_key, signing_public_key, created_at) values (?, ?, ?, ?, ?)")
        .run(p.handle, p.displayName.trim(), p.x25519PublicKey, p.signingPublicKey, Date.now());
      return { id: Number(r.lastInsertRowid) };
    } catch (e) {
      if (/UNIQUE/.test(String(e))) throw new UserError("handle is taken", 409);
      throw e;
    }
  }

  /**
   * Stores a batch of slot hashes signed by the deliverer's device.
   * I7: a hash already known anywhere is refused.
   */
  /** What's set aside for this maker and theirs on delivery, one amount per payment. Handed-on work pays whoever took it on. */
  owedTo(delivererId: number): bigint[] {
    return (this.db.prepare(
      `select p.payout_amount from pledges p join requests r on r.id = p.request_id
       left join subcontracts s on s.request_id = r.id and s.state <> 'ENDED'
       where coalesce(s.sub_deliverer_id, r.deliverer_id) = ? and r.state in ('OPEN', 'FUNDED') and p.state = 'HELD'`,
    ).all(delivererId) as { payout_amount: string }[]).map((p) => BigInt(p.payout_amount));
  }

  async addSlots(delivererId: number, slots: { slot: number; paymentHash: string }[], signature: string) {
    const d = this.deliverer(delivererId);
    if (!Array.isArray(slots) || slots.length === 0 || slots.length > 1000) throw new UserError("send 1-1000 slots");
    for (const s of slots) {
      if (!Number.isSafeInteger(s.slot) || s.slot < 0) throw new UserError(`bad slot ${s.slot}`);
      if (!HASH.test(s.paymentHash)) throw new UserError(`bad payment hash for slot ${s.slot}`);
    }
    if (!SIG.test(signature ?? "") || !(await verify(d.signing_public_key, slotBatchMessage(slots), signature)))
      throw new UserError("signature does not match this batch and deliverer", 401);
    try {
      tx(this.db, () => {
        this.db.prepare(
          "insert into hash_batches (deliverer_id, first_slot, last_slot, slots, signature, uploaded_at) values (?, ?, ?, ?, ?, ?)",
        ).run(delivererId, slots[0].slot, slots[slots.length - 1].slot, JSON.stringify(slots), signature, Date.now());
        const ins = this.db.prepare(
          "insert into hash_slots (deliverer_id, slot, payment_hash, status) values (?, ?, ?, 'available')",
        );
        for (const s of slots) ins.run(delivererId, s.slot, s.paymentHash);
      });
    } catch (e) {
      if (/UNIQUE|PRIMARY KEY/.test(String(e))) throw new UserError("a slot or payment hash was already uploaded", 409);
      throw e;
    }
    return { added: slots.length, available: this.availableSlots(delivererId) };
  }

  availableSlots(delivererId: number): number {
    return (this.db.prepare("select count(*) n from hash_slots where deliverer_id = ? and status = 'available'")
      .get(delivererId) as { n: number }).n;
  }

  /** A pooled offer: `price` is the smallest pledge, `goal` the total the deliverer needs to start. */
  /** Reads what a maker signed: { payload, time, signature }, where payload is JSON text. */
  async signedByMaker(delivererId: number, action: "offer" | "decline", s: { payload?: unknown; time?: unknown; signature?: unknown }): Promise<any> {
    if (!Number.isSafeInteger(delivererId)) throw new UserError("delivererId is required");
    const d = this.deliverer(delivererId);
    if (typeof s.payload !== "string" || typeof s.signature !== "string" || !SIG.test(s.signature)) throw new UserError("this has to be signed by the maker", 401);
    if (!Number.isSafeInteger(s.time) || Math.abs(Date.now() - (s.time as number)) > MAX_SKEW_MS) throw new UserError("time is missing or more than 2 minutes off", 401);
    if (!(await verify(d.signing_public_key, await makerMessage({ delivererId, action, payload: s.payload, time: s.time as number }), s.signature)))
      throw new UserError("signature doesn't verify", 401);
    let p: unknown;
    try { p = JSON.parse(s.payload); } catch { throw new UserError("payload must be JSON"); }
    if (p === null || typeof p !== "object") throw new UserError("payload must be an object");
    return p;
  }

  /** Who a request is for. */
  makerOf(requestId: number): number {
    return this.req(requestId).deliverer_id;
  }

  createOffer(p: {
    delivererId: number; title: string; description?: string; price: string; deliveryWindowSec: number; pooled?: boolean; goal?: string;
  }) {
    this.deliverer(p.delivererId);
    if (!p.title?.trim()) throw new UserError("title is required");
    const price = parseAmount(p.price);
    if (price <= 0n) throw new UserError("price must be positive");
    const goal = p.pooled ? parseAmount(p.goal) : null;
    if (goal != null && goal < price) throw new UserError("goal must be at least the smallest pledge (price)");
    if (!Number.isSafeInteger(p.deliveryWindowSec) || p.deliveryWindowSec < 60) throw new UserError("deliveryWindowSec must be at least 60");
    // A pool's early pledges are held through funding and delivery, so leave room for funding.
    // A single request also keeps room for a subcontractor's payout hold.
    const maxWindow = maxDeliveryWindowSec(this.cfg) - (p.pooled ? MIN_FUNDING_SEC : Math.ceil(this.cfg.subcontractReserveMs / 1000));
    if (p.deliveryWindowSec > maxWindow)
      throw new UserError(`deliveryWindowSec can be at most ${maxWindow} (the longest hold a payment can carry)`);
    const r = this.db
      .prepare(`insert into offers (deliverer_id, title, description, asset, price, delivery_window, pooled, goal, created_at)
                values (?, ?, ?, 'CKB', ?, ?, ?, ?, ?)`)
      .run(p.delivererId, p.title.trim(), p.description ?? "", price.toString(), p.deliveryWindowSec, p.pooled ? 1 : 0, goal?.toString() ?? null, Date.now());
    return { id: Number(r.lastInsertRowid) };
  }

  /**
   * A buyer asks for something. The request text arrives already encrypted to the
   * deliverer (only they can read it). Assigns a fresh hash slot and issues the hub's hold invoice.
   */
  async createRequest(p: { offerId: number; buyerPublicKey: string; reviewPublicKey: string; requestCiphertext: string }) {
    const offer = this.offer(p.offerId);
    if (offer.pooled) throw new UserError("this offer is pooled: start a pool instead", 409);
    checkKeys(p);
    const sealed = decodeBase64(p.requestCiphertext, "requestCiphertext");
    if (sealed.length < MIN_SEALED || sealed.length > MAX_REQUEST_BYTES) throw new UserError("requestCiphertext has a bad size");
    const now = Date.now();
    const amount = BigInt(offer.price);

    const { requestId, pledgeId, paymentHash } = tx(this.db, () => {
      this.checkCapacity(offer.deliverer_id);
      const req = this.db.prepare(
        `insert into requests (deliverer_id, offer_id, kind, asset, request_ciphertext, delivery_deadline, state, created_at)
         values (?, ?, 'single', ?, ?, ?, 'AWAITING_PAYMENT', ?)`,
      ).run(offer.deliverer_id, offer.id, offer.asset, sealed.toString("base64"), now + offer.delivery_window * 1000, now);
      const requestId = Number(req.lastInsertRowid);
      recordCreated(this.db, "request", requestId, "AWAITING_PAYMENT", "api");
      return { requestId, ...this.allocatePledge(requestId, offer.deliverer_id, offer.asset, amount, p, now) };
    });
    const inv = await this.issueHold(pledgeId, paymentHash, amount, requestId, singleHoldFloorMs(this.cfg, offer.delivery_window));
    return { requestId, paymentHash, amount: amount.toString(), asset: offer.asset, ...inv };
  }

  /**
   * Someone starts a pool on a pooled offer: the request text (public, so others can read
   * what they're backing) and their own first pledge. Others can join once it is paid.
   */
  async createPool(p: {
    offerId: number; text: string; fundingPeriodSec: number; amount: string; buyerPublicKey: string; reviewPublicKey: string;
  }) {
    const offer = this.offer(p.offerId);
    if (!offer.pooled) throw new UserError("this offer is not pooled", 409);
    checkKeys(p);
    if (typeof p.text !== "string" || !p.text.trim()) throw new UserError("text is required");
    if (Buffer.byteLength(p.text) > MAX_POOL_TEXT_BYTES) throw new UserError("text is too long");
    const maxFunding = Math.floor(this.cfg.maxFinalExpiryDeltaMs / 1000) - Math.ceil(holdFloorMs(this.cfg, offer.delivery_window) / 1000);
    if (!Number.isSafeInteger(p.fundingPeriodSec) || p.fundingPeriodSec < MIN_FUNDING_SEC || p.fundingPeriodSec > maxFunding)
      throw new UserError(`fundingPeriodSec must be ${MIN_FUNDING_SEC}-${maxFunding} for this offer`);
    const amount = this.pledgeAmount(offer, p.amount);
    const now = Date.now();
    const fundingDeadline = now + p.fundingPeriodSec * 1000;

    const { requestId, pledgeId, paymentHash } = tx(this.db, () => {
      this.checkCapacity(offer.deliverer_id);
      const req = this.db.prepare(
        `insert into requests (deliverer_id, offer_id, kind, asset, request_text, goal, funding_deadline, delivery_window,
                               delivery_deadline, state, created_at)
         values (?, ?, 'pooled', ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', ?)`,
      ).run(offer.deliverer_id, offer.id, offer.asset, p.text.trim(), offer.goal, fundingDeadline, offer.delivery_window,
        fundingDeadline + offer.delivery_window * 1000, now);
      const requestId = Number(req.lastInsertRowid);
      recordCreated(this.db, "request", requestId, "AWAITING_PAYMENT", "api", { kind: "pooled", goal: offer.goal });
      return { requestId, ...this.allocatePledge(requestId, offer.deliverer_id, offer.asset, amount, p, now) };
    });
    const inv = await this.issueHold(pledgeId, paymentHash, amount, requestId, this.poolHoldMs(this.req(requestId), now));
    return { requestId, paymentHash, amount: amount.toString(), asset: offer.asset, ...inv };
  }

  /** Another backer joins an open pool with their own pledge and hold invoice. */
  async pledge(requestId: number, p: { amount: string; buyerPublicKey: string; reviewPublicKey: string }) {
    const req = this.req(requestId);
    if (req.kind !== "pooled") throw new UserError("only a pooled request takes pledges", 409);
    checkKeys(p);
    const offer = this.offer(req.offer_id, false);
    const amount = this.pledgeAmount(offer, p.amount);
    const now = Date.now();
    const { pledgeId, paymentHash } = tx(this.db, () => {
      const r = this.req(requestId);
      if (!POOL_OPEN.has(r.state)) throw new UserError(`this pool is ${r.state} and takes no new pledges`, 409);
      if ((r.state === "COLLECTING" || r.circle_id != null) && now >= r.funding_deadline!) throw new UserError("this pool's funding deadline has passed", 409);
      const live = poolPledges(this.db, requestId).filter((x) => !TERMINAL_PLEDGE.has(x.state)).length;
      if (live >= MAX_POOL_PLEDGES) throw new UserError(`a pool can have at most ${MAX_POOL_PLEDGES} backers`, 409);
      if (this.poolHoldMs(r, now) > this.cfg.maxFinalExpiryDeltaMs) throw new UserError("too late to join this pool", 409);
      return this.allocatePledge(requestId, offer.deliverer_id, offer.asset, amount, p, now);
    });
    const inv = await this.issueHold(pledgeId, paymentHash, amount, requestId, this.poolHoldMs(this.req(requestId), now));
    return { requestId, paymentHash, amount: amount.toString(), asset: req.asset, ...inv };
  }

  /** A backer takes their pledge back before delivery starts, signed with their review key. */
  async leave(requestId: number, p: { paymentHash: string; signature: string }) {
    const req = this.req(requestId);
    if (req.kind !== "pooled") throw new UserError("only a pooled request can be left", 409);
    const pledge = this.pledgeByHash(requestId, p.paymentHash);
    if (!SIG.test(p.signature ?? "") || !(await verify(pledge.review_public_key, leaveMessage({ requestId, paymentHash: pledge.payment_hash }), p.signature)))
      throw new UserError("not signed by this pledge's backer", 401);
    tx(this.db, () => {
      const r = this.req(requestId);
      if (!POOL_OPEN.has(r.state)) throw new UserError(`this pool is ${r.state}; pledges can be taken back only before delivery`, 409);
      this.moveOrConflict(() => movePledge(this.db, pledge.id, "HELD", "RELEASING", "api", undefined, { release_reason: "backer_left", next_check_at: 0 }));
      reconcilePool(this.db, this.cfg, requestId, "api");
    });
    this.onChange(pledge.id);
    return this.view(requestId, pledge.payment_hash);
  }

  /** The deliverer turns the request down; the buyer's held payment is released. */
  decline(requestId: number) {
    const pool = this.req(requestId);
    if (pool.kind === "pooled") {
      if (!POOL_OPEN.has(pool.state)) throw new UserError(`pool is ${pool.state}; only a collecting or funded pool can be declined`, 409);
      let released: number[] = [];
      try {
        released = closePool(this.db, pool, "RELEASED", "declined", "api");
      } catch (e) {
        if (e instanceof TransitionError) throw new UserError(`pool is ${e.current}; try again`, 409);
        throw e;
      }
      for (const id of released) this.onChange(id);
      return this.view(requestId);
    }
    const { req, pledge } = this.requestWithPledge(requestId);
    if (req.state !== "OPEN") throw new UserError(`request is ${req.state}; only an OPEN request can be declined`, 409);
    tx(this.db, () => {
      this.moveOrConflict(() => movePledge(this.db, pledge.id, "HELD", "RELEASING", "api", undefined, { release_reason: "declined" }));
      moveRequest(this.db, req.id, "OPEN", "RELEASED", "api", { reason: "declined" }, { closed_at: Date.now() });
    });
    this.onChange(pledge.id);
    return this.view(requestId);
  }

  /**
   * The deliverer delivers: the deliverable encrypted under K_i, their signed commitment
   * to it, and an invoice from their own node for the payout on the same payment hash
   * (Mode A). Payout happens in the driver.
   */
  async deliver(requestId: number, p: {
    payoutInvoice: string;
    ciphertext: Buffer;
    commitment: string;
    preview?: { mime: string; data: Buffer };
  }) {
    const { req, pledge } = this.requestWithPledge(requestId);
    if (req.kind === "pooled") throw new UserError("a pooled request is delivered with one entry per backer (backers)", 400);
    if (req.state !== "OPEN") throw new UserError(`request is ${req.state}; only an OPEN request can be delivered`, 409);
    const now = Date.now();
    if (now >= req.delivery_deadline) throw new UserError("the delivery deadline has passed", 409);
    // I9: there must be time left to pay out and settle before the hold runs out.
    if (pledge.hold_expires_at == null || pledge.hold_expires_at - now <= this.cfg.payoutMarginMs)
      throw new UserError("too close to the payment's hold limit to pay out safely", 409);
    this.checkDeliverable(p);
    const d = this.deliverer(req.deliverer_id);
    // E: while a subcontract is active, only the subcontractor delivers, and signs with their own key.
    const sub = this.liveSubcontract(req.id, "ACTIVE");
    const subD = sub ? this.deliverer(sub.sub_deliverer_id) : null;
    // The deliverer signs who they delivered to (B, RK) and the preview; receipts and reviews rely on it.
    const msg = await commitmentMessage({
      requestId: req.id,
      paymentHash: pledge.payment_hash,
      ciphertext: p.ciphertext,
      buyerPublicKey: pledge.buyer_public_key,
      reviewPublicKey: pledge.review_public_key,
      preview: p.preview?.data,
    });
    if (!SIG.test(p.commitment ?? "")) throw new UserError("commitment must be a 64-byte signature in hex");
    if (!(await verify(subD?.signing_public_key ?? d.signing_public_key, msg, p.commitment))) {
      if (subD && (await verify(d.signing_public_key, msg, p.commitment)))
        throw new UserError(`this request is handed to @${subD.handle}; take it back before delivering it yourself`, 409);
      throw new UserError("commitment signature does not match this request and ciphertext", 401);
    }

    await this.checkPayoutInvoice(p.payoutInvoice, pledge, now);

    // I1: the deliverable and the signed commitment are stored before the pledge can reach PAYING_OUT.
    const blobId = this.storeBlob(p.ciphertext);
    const sha = toHex(await sha256(p.ciphertext));
    const previewSha = toHex(await sha256(p.preview?.data ?? new Uint8Array(0)));
    tx(this.db, () => {
      moveRequest(this.db, req.id, "OPEN", "DELIVERING", "api", { blob: blobId }, {
        deliverable_blob_id: blobId,
        ciphertext_sha256: sha,
        commitment: p.commitment,
        preview_mime: p.preview?.mime ?? null,
        preview: p.preview ? p.preview.data.toString("base64") : null,
        preview_sha256: previewSha,
      });
      this.moveOrConflict(() => movePledge(this.db, pledge.id, "HELD", "PAYING_OUT", "api", undefined, {
        payout_invoice: p.payoutInvoice,
        next_check_at: 0,
      }));
      if (sub) {
        const r = this.db.prepare("update subcontracts set state = 'DELIVERED', delivered_at = ? where id = ? and state = 'ACTIVE'").run(now, sub.id);
        if (r.changes !== 1) throw new UserError("the subcontract changed; try again", 409);
      }
    });
    this.onChange(pledge.id);
    return this.view(requestId);
  }

  // ---------- subcontracting (E) ----------

  /**
   * The deliverer hands an OPEN single request to another deliverer for a margin. The hub
   * stores what the subcontractor needs: the request and K_i sealed to them, and the
   * deliverer's signed delegation. The hub never sees P_i. The margin invoice comes later
   * (subMargin), once the subcontractor's payout is held, so until then the deliverer's node
   * has no invoice on this hash and can still deliver the request itself.
   */
  async subcontract(requestId: number, p: { subHandle: string; margin: string; handoff: string; delegation: string }) {
    const { req, pledge } = this.requestWithPledge(requestId);
    if (req.kind !== "single") throw new UserError("only a single request can be handed on", 400);
    if (pledge.funded_by === "hub") throw new UserError("a circle backup can't be handed on", 400);
    if (req.state !== "OPEN") throw new UserError(`request is ${req.state}; only an OPEN request can be handed on`, 409);
    const now = Date.now();
    if (now >= req.delivery_deadline) throw new UserError("the delivery deadline has passed", 409);
    if (this.liveSubcontract(req.id)) throw new UserError("this request is already handed on; take it back first", 409);
    // The subcontractor's payout hold must fit inside the buyer's hold (I9, payoutNeedMs).
    if (pledge.hold_expires_at == null || pledge.hold_expires_at - now <= payoutNeedMs(this.cfg, this.cfg.subcontractHoldMs))
      throw new UserError("too close to the payment's hold limit for a subcontractor to be paid", 409);
    const d = this.deliverer(req.deliverer_id);
    const sub = this.db.prepare("select * from deliverers where handle = ?").get(String(p.subHandle ?? "")) as DelivererRow | undefined;
    if (!sub) throw new UserError("subcontractor not found", 404);
    if (sub.id === d.id) throw new UserError("a request can't be handed to its own deliverer");
    const margin = parseAmount(p.margin);
    if (margin <= 0n || margin >= BigInt(pledge.payout_amount))
      throw new UserError(`margin must be more than 0 and less than the payout (${pledge.payout_amount})`);
    const handoff = decodeBase64(p.handoff, "handoff");
    if (handoff.length < MIN_SEALED || handoff.length > MAX_HANDOFF_BYTES) throw new UserError("handoff has a bad size");
    const msg = delegationMessage({
      requestId: req.id, paymentHash: pledge.payment_hash, subSigningPublicKey: sub.signing_public_key as Hex,
      subX25519PublicKey: sub.x25519_public_key as Hex, margin,
    });
    if (!SIG.test(p.delegation ?? "") || !(await verify(d.signing_public_key, msg, p.delegation)))
      throw new UserError("delegation signature does not match this request, subcontractor and margin", 401);

    try {
      tx(this.db, () => {
        const cur = this.req(req.id);
        if (cur.state !== "OPEN") throw new UserError(`request is ${cur.state}; only an OPEN request can be handed on`, 409);
        this.db.prepare(
          `insert into subcontracts (request_id, sub_deliverer_id, margin, handoff, delegation, state, created_at)
           values (?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        ).run(req.id, sub.id, margin.toString(), handoff.toString("base64"), p.delegation, now);
        this.note(req.id, cur.state, { subcontract: "handed", to: sub.handle, margin: margin.toString() });
      });
    } catch (e) {
      if (e instanceof Error && /UNIQUE/.test(e.message)) throw new UserError("this request is already handed on; take it back first", 409);
      throw e;
    }
    return this.view(requestId);
  }

  /** The deliverer takes the request back, or the subcontractor declines it. Only before delivery. */
  async endSubcontract(requestId: number, p: { signature: string }) {
    const { req, pledge } = this.requestWithPledge(requestId);
    const sub = this.liveSubcontract(requestId);
    if (!sub) throw new UserError("this request is not handed on", 409);
    if (sub.state !== "ACTIVE") throw new UserError("the subcontractor has already delivered", 409);
    const msg = subEndMessage({ requestId, paymentHash: pledge.payment_hash });
    if (!SIG.test(p.signature ?? "")) throw new UserError("signature must be a 64-byte signature in hex");
    const by = (await verify(this.deliverer(req.deliverer_id).signing_public_key, msg, p.signature))
      ? "deliverer"
      : (await verify(this.deliverer(sub.sub_deliverer_id).signing_public_key, msg, p.signature)) ? "subcontractor" : null;
    if (!by) throw new UserError("signature is not the deliverer's or the subcontractor's", 401);
    tx(this.db, () => {
      const r = this.db.prepare("update subcontracts set state = 'ENDED', ended_at = ?, ended_by = ? where id = ? and state = 'ACTIVE'")
        .run(Date.now(), by, sub.id);
      if (r.changes !== 1) throw new UserError("the subcontract changed; try again", 409);
      this.note(req.id, req.state, { subcontract: by === "deliverer" ? "taken back" : "declined" });
    });
    return this.view(requestId);
  }

  /**
   * The subcontractor's node holds the hub's payout. They sign that, so the deliverer's
   * device knows the margin it is about to be paid comes from a real delivery (not from the
   * hub probing for P_i) before it releases P_i.
   */
  async subHeld(requestId: number, p: { signature: string }) {
    const { pledge } = this.requestWithPledge(requestId);
    const sub = this.liveSubcontract(requestId, "DELIVERED");
    if (!sub) throw new UserError("no delivered subcontract on this request", 409);
    const msg = subHeldMessage({ requestId, paymentHash: pledge.payment_hash, amount: BigInt(pledge.payout_amount) });
    if (!SIG.test(p.signature ?? "") || !(await verify(this.deliverer(sub.sub_deliverer_id).signing_public_key, msg, p.signature)))
      throw new UserError("signature is not the subcontractor's statement for this payout", 401);
    if (!sub.held_signature) {
      this.db.prepare("update subcontracts set held_signature = ? where id = ?").run(p.signature, sub.id);
      this.note(requestId, this.req(requestId).state, { subcontract: "payout held by subcontractor" });
    }
    return this.view(requestId);
  }

  /**
   * The deliverer's device, having checked the subcontractor's held statement, posts its
   * margin invoice sealed to the subcontractor and signed. Sealed because fnn invoices carry no
   * payment secret: whoever knows the exact amount could pay it and learn P_i. Re-posting
   * (a fresh invoice) is allowed, only with the deliverer's signature.
   */
  async subMargin(requestId: number, p: { sealedInvoice: string; signature: string }) {
    const { req, pledge } = this.requestWithPledge(requestId);
    const sub = this.liveSubcontract(requestId, "DELIVERED");
    if (!sub) throw new UserError("no delivered subcontract on this request", 409);
    if (!sub.held_signature) throw new UserError("the subcontractor has not confirmed the payout is held yet", 409);
    const sealed = decodeBase64(p.sealedInvoice, "sealedInvoice");
    if (sealed.length < MIN_SEALED || sealed.length > 4096) throw new UserError("sealedInvoice has a bad size");
    const msg = subMarginMessage({ requestId, paymentHash: pledge.payment_hash, sealedSha256: toHex(await sha256(sealed)) });
    if (!SIG.test(p.signature ?? "") || !(await verify(this.deliverer(req.deliverer_id).signing_public_key, msg, p.signature)))
      throw new UserError("signature is not the deliverer's for this margin invoice", 401);
    this.db.prepare("update subcontracts set margin_invoice = ?, margin_signature = ? where id = ?").run(sealed.toString("base64"), p.signature, sub.id);
    this.note(requestId, req.state, { subcontract: "margin invoice sent" });
    return this.view(requestId);
  }

  /** The newest subcontract on a request, live ones only unless asked (state). */
  private liveSubcontract(requestId: number, state?: "ACTIVE" | "DELIVERED") {
    return this.db.prepare(
      `select * from subcontracts where request_id = ? and ${state ? "state = ?" : "state <> 'ENDED'"} order by id desc limit 1`,
    ).get(...(state ? [requestId, state] : [requestId])) as unknown as SubcontractRow | undefined;
  }

  private subcontractView(requestId: number) {
    const s = this.db.prepare("select * from subcontracts where request_id = ? order by id desc limit 1").get(requestId) as unknown as SubcontractRow | undefined;
    if (!s) return null;
    const sd = this.deliverer(s.sub_deliverer_id);
    return {
      handle: sd.handle,
      signingPublicKey: sd.signing_public_key,
      x25519PublicKey: sd.x25519_public_key,
      margin: s.margin,
      /** Sealed to the subcontractor; only their device can read it. */
      marginInvoice: s.margin_invoice,
      marginSignature: s.margin_signature,
      handoff: s.handoff,
      delegation: s.delegation,
      heldSignature: s.held_signature,
      state: s.state,
      endedBy: s.ended_by,
    };
  }

  /** An event that changes no state, kept in the request's history. */
  private note(requestId: number, state: string, detail: unknown) {
    this.db.prepare("insert into events (entity, entity_id, from_state, to_state, cause, detail, at) values ('request', ?, ?, ?, 'api', ?, ?)")
      .run(requestId, state, state, JSON.stringify(detail), Date.now());
  }

  /** For a pooled request, `paymentHash` picks the asking backer's pledge (their invoice, key, secret). */
  view(requestId: number, paymentHash?: string) {
    const r = this.req(requestId);
    if (r.kind === "pooled") return this.poolView(r, paymentHash);
    const { req, pledge } = this.requestWithPledge(requestId);
    const d = this.deliverer(req.deliverer_id);
    return {
      id: req.id,
      kind: "single" as const,
      deliverer: { handle: d.handle, x25519PublicKey: d.x25519_public_key, signingPublicKey: d.signing_public_key },
      buyerPublicKey: pledge.buyer_public_key,
      requestCiphertext: req.request_ciphertext,
      state: req.state,
      status: statusWord(pledge.state),
      asset: req.asset,
      amount: pledge.amount,
      payoutAmount: pledge.payout_amount,
      paymentHash: pledge.payment_hash,
      // The deliverer's device rebuilds P_i from its seed and this slot.
      slot: pledge.slot,
      invoice: pledge.state === "AWAITING_PAYMENT" ? pledge.hub_invoice : null,
      invoiceExpiresAt: pledge.invoice_expires_at,
      deliveryDeadline: req.delivery_deadline,
      holdExpiresAt: pledge.hold_expires_at,
      releaseReason: pledge.release_reason,
      ciphertextSha256: req.ciphertext_sha256,
      commitment: req.commitment,
      reviewPublicKey: pledge.review_public_key,
      preview: req.preview ? { mime: req.preview_mime, data: req.preview } : null,
      // P_i lets the buyer decrypt; it exists only once the deliverer has been paid (I2, I5),
      // and for a circle backup only from the opening.
      preimage: pledge.state === "SETTLED" && !this.backupLocked(req.id) ? pledge.preimage : null,
      hubFunded: pledge.funded_by === "hub",
      pledgeState: pledge.state,
      subcontract: this.subcontractView(req.id),
    };
  }

  /**
   * A receipt anyone can check offline with verifyReceipt(): the payment settled, and the
   * deliverer signed that they delivered this file and preview to this buyer.
   */
  receipt(requestId: number, paymentHash?: string): Receipt {
    const req = this.req(requestId);
    const pledge = this.pledgeFor(req, paymentHash);
    const done = req.kind === "pooled" ? pledge.state === "SETTLED" : req.state === "DELIVERED";
    if (!done || !pledge.preimage) throw new UserError("receipts exist only for delivered requests", 409);
    if (this.backupLocked(req.id)) throw new UserError("this backup's receipt is ready at the opening", 409);
    const d = this.deliverer(req.deliverer_id);
    const review = this.db.prepare("select * from reviews where pledge_id = ?").get(pledge.id) as ReviewRow | undefined;
    const pooled = req.kind === "pooled";
    return {
      version: 1,
      requestId: req.id,
      deliverer: { handle: d.handle, signingPublicKey: d.signing_public_key },
      paymentHash: pledge.payment_hash,
      preimage: pledge.preimage,
      amount: pledge.amount,
      asset: pledge.asset,
      deliveredAt: (pooled ? pledge.settled_at : req.delivered_at)!,
      ciphertextSha256: req.ciphertext_sha256 as Hex,
      buyerPublicKey: pledge.buyer_public_key,
      reviewPublicKey: pledge.review_public_key,
      previewSha256: req.preview_sha256!,
      ...(pooled ? { wrappedKeySha256: sha256Hex(Buffer.from(pledge.wrapped_key!, "base64")) } : {}),
      commitment: (pooled ? pledge.commitment : req.commitment)!,
      ...(subcontractReceipt(pooled ? null : this.subcontractView(req.id))),
      review: review
        ? { rating: review.rating, text: review.text, showPreview: !!review.show_preview, signature: review.signature, createdAt: review.created_at }
        : null,
    };
  }

  /** A review, signed with the key the buyer made when asking. Only for delivered requests; one each. */
  async review(requestId: number, p: { rating: number; text: string; showPreview: boolean; signature: string; paymentHash?: string }) {
    const req = this.req(requestId);
    const pledge = this.pledgeFor(req, p.paymentHash);
    if (req.kind === "pooled" ? pledge.state !== "SETTLED" : req.state !== "DELIVERED")
      throw new UserError("only a delivered request can be reviewed", 409);
    if (typeof p.text !== "string") throw new UserError("text is required (it may be empty)");
    if (Buffer.byteLength(p.text) > MAX_REVIEW_TEXT_BYTES) throw new UserError("review text is too long");
    if (!Number.isInteger(p.rating) || p.rating < 1 || p.rating > 5) throw new UserError("rating must be 1-5");
    const msg = await reviewMessage({ requestId, paymentHash: pledge.payment_hash, rating: p.rating, text: p.text, showPreview: !!p.showPreview });
    if (!SIG.test(p.signature ?? "") || !(await verify(pledge.review_public_key, msg, p.signature)))
      throw new UserError("review is not signed by this request's buyer", 401);
    try {
      this.db.prepare("insert into reviews (pledge_id, request_id, rating, text, show_preview, signature, created_at) values (?, ?, ?, ?, ?, ?, ?)")
        .run(pledge.id, requestId, p.rating, p.text, p.showPreview ? 1 : 0, p.signature, Date.now());
    } catch (e) {
      if (/UNIQUE|PRIMARY KEY/.test(String(e))) throw new UserError("this request already has a review", 409);
      throw e;
    }
    return this.receipt(requestId, pledge.payment_hash);
  }

  /** Public reviews on a deliverer's page, each with its receipt; previews only where the buyer allowed it. */
  reviews(handle: string, limit = 20) {
    const d = this.db.prepare("select id from deliverers where handle = ?").get(handle) as { id: number } | undefined;
    if (!d) throw new UserError("there's no maker by that name", 404);
    const summary = this.db.prepare(
      `select count(*) count, avg(rating) average from reviews r join requests q on q.id = r.request_id where q.deliverer_id = ?`,
    ).get(d.id) as { count: number; average: number | null };
    const rows = this.db.prepare(
      `select r.request_id, p.payment_hash, q.preview_mime, q.preview from reviews r
       join requests q on q.id = r.request_id join pledges p on p.id = r.pledge_id
       where q.deliverer_id = ? order by r.created_at desc limit ?`,
    ).all(d.id, Math.min(Math.max(limit, 1), 100)) as { request_id: number; payment_hash: Hex; preview_mime: string | null; preview: string | null }[];
    return {
      count: summary.count,
      average: summary.average == null ? null : Math.round(summary.average * 10) / 10,
      reviews: rows.map((r) => {
        const receipt = this.receipt(r.request_id, r.payment_hash);
        const preview = receipt.review?.showPreview && r.preview ? { mime: r.preview_mime, data: r.preview } : null;
        return { receipt, preview };
      }),
    };
  }

  events(requestId: number) {
    this.req(requestId);
    return this.db.prepare(
      `select entity, entity_id, from_state, to_state, cause, detail, at from events
       where (entity = 'request' and entity_id = ?)
          or (entity = 'pledge' and entity_id in (select id from pledges where request_id = ?)) order by id`,
    ).all(requestId, requestId);
  }

  blobPath(requestId: number): string | null {
    const req = this.db.prepare("select deliverable_blob_id from requests where id = ?").get(requestId) as RequestRow | undefined;
    if (!req?.deliverable_blob_id) return null;
    return (this.db.prepare("select storage_path from blobs where id = ?").get(req.deliverable_blob_id) as { storage_path: string }).storage_path;
  }

  // ---------- helpers ----------

  /** Public profile: what a buyer's browser needs to encrypt a request. */
  profile(handle: string) {
    const d = this.db.prepare("select * from deliverers where handle = ?").get(handle) as DelivererRow | undefined;
    if (!d) throw new UserError("there's no maker by that name", 404);
    const offers = (this.db.prepare(
      "select id, title, description, asset, price, delivery_window, pooled, goal from offers where deliverer_id = ? and active = 1",
    ).all(d.id) as any[]).map((o) => ({ ...o, pooled: !!o.pooled }));
    const pools = (this.db.prepare(
      "select id from requests where deliverer_id = ? and kind = 'pooled' and circle_id is null and state in ('COLLECTING','FUNDED','DELIVERING') order by funding_deadline",
    ).all(d.id) as { id: number }[]).map((r) => this.view(r.id));
    return {
      id: d.id, handle: d.handle, displayName: d.display_name, x25519PublicKey: d.x25519_public_key,
      signingPublicKey: d.signing_public_key, freeSlots: this.availableSlots(d.id), offers, pools,
      nextSlot: ((this.db.prepare("select max(last_slot) m from hash_batches where deliverer_id = ?").get(d.id) as { m: number | null }).m ?? -1) + 1,
      rating: (({ count, average }) => ({ count, average }))(this.reviews(d.handle, 1)),
    };
  }

  /** The deliverer's inbox. Request texts are ciphertext; only their device can open them. */
  inbox(delivererId: number) {
    this.deliverer(delivererId);
    // Also requests handed to this deliverer as a subcontractor (E).
    const ids = this.db.prepare(
      `select id from requests where state in ('OPEN','COLLECTING','FUNDED','DELIVERING')
         and (deliverer_id = ? or id in (select request_id from subcontracts where sub_deliverer_id = ? and state <> 'ENDED'))
       order by delivery_deadline`,
    ).all(delivererId, delivererId) as { id: number }[];
    return ids.map((r) => this.view(r.id));
  }

  // ---------- pooled ----------

  /**
   * The deliverer delivers to every backer at once: one ciphertext, and for each held pledge
   * the wrapped content key W_j, a signature naming that backer, and a payout invoice on that
   * pledge's hash. The set must be exactly the pledges held right now.
   */
  async deliverPooled(requestId: number, p: {
    ciphertext: Buffer;
    preview?: { mime: string; data: Buffer };
    backers: { paymentHash: string; wrappedKey: Buffer; commitment: string; payoutInvoice: string }[];
    /** A circle's chip-in gift: W_h for the honoree, and the maker's signature over it (deliverables/29 §4.9.3). */
    honoree?: { wrappedKey: Buffer; commitment: string };
  }) {
    const req = this.req(requestId);
    if (req.kind !== "pooled") throw new UserError("not a pooled request", 400);
    if (req.state !== "FUNDED") throw new UserError(`pool is ${req.state}; only a funded pool can be delivered`, 409);
    const now = Date.now();
    if (now >= req.delivery_deadline) throw new UserError("the delivery deadline has passed", 409);
    const gift = this.giftFor(req);
    if (gift && !p.honoree) throw new UserError("a circle's gift needs the honoree's wrapped key (honoree)", 400);
    if (!gift && p.honoree) throw new UserError("only a circle's gift has an honoree", 400);
    this.checkDeliverable(p);
    if (!Array.isArray(p.backers) || p.backers.length === 0) throw new UserError("backers is required");
    const held = poolPledges(this.db, requestId).filter((x) => x.state === "HELD");
    const byHash = new Map(held.map((x) => [x.payment_hash, x]));
    const given = new Set(p.backers.map((b) => b.paymentHash));
    if (given.size !== p.backers.length || given.size !== held.length || held.some((x) => !given.has(x.payment_hash)))
      throw new UserError("backers must be exactly the pledges held now; fetch the pool and try again", 409);
    const d = this.deliverer(req.deliverer_id);
    const ciphertextSha256 = toHex(await sha256(p.ciphertext));
    const previewSha256 = toHex(await sha256(p.preview?.data ?? new Uint8Array(0)));
    for (const b of p.backers) {
      const pledge = byHash.get(b.paymentHash)!;
      // I9 per backer: each payout needs time to finish before that backer's hold runs out.
      if (pledge.hold_expires_at == null || pledge.hold_expires_at - now <= this.cfg.payoutMarginMs)
        throw new UserError(`too close to the hold limit of pledge ${pledge.id} to pay out safely; wait for it to be released`, 409);
      if (b.wrappedKey?.length !== WRAPPED_KEY_BYTES) throw new UserError(`wrappedKey for ${b.paymentHash} must be ${WRAPPED_KEY_BYTES} bytes`);
      const msg = await commitmentMessage({
        requestId, paymentHash: pledge.payment_hash, ciphertext: p.ciphertext, wrappedKey: b.wrappedKey,
        buyerPublicKey: pledge.buyer_public_key, reviewPublicKey: pledge.review_public_key, preview: p.preview?.data,
      });
      if (!SIG.test(b.commitment ?? "") || !(await verify(d.signing_public_key, msg, b.commitment)))
        throw new UserError(`commitment for ${b.paymentHash} does not match this pool, backer and ciphertext`, 401);
      await this.checkPayoutInvoice(b.payoutInvoice, pledge, now);
    }
    if (gift) {
      if (p.honoree!.wrappedKey?.length !== WRAPPED_KEY_BYTES) throw new UserError(`honoree.wrappedKey must be ${WRAPPED_KEY_BYTES} bytes`);
      const msg = await giftMessage({ circleId: gift.cid, requestId, ciphertextSha256, wrappedKey: p.honoree!.wrappedKey, honoreeIK: gift.honoreeIK, openingPublic: gift.openingPublic });
      if (!SIG.test(p.honoree!.commitment ?? "") || !(await verify(d.signing_public_key, msg, p.honoree!.commitment)))
        throw new UserError("the honoree's key isn't signed by this maker for this gift, honoree and opening", 401);
    }

    // I1: everything is stored before any pledge reaches PAYING_OUT.
    const blobId = this.storeBlob(p.ciphertext);
    tx(this.db, () => {
      const still = poolPledges(this.db, requestId).filter((x) => x.state === "HELD").map((x) => x.payment_hash);
      if (still.length !== given.size || still.some((h) => !given.has(h)))
        throw new UserError("the backers changed while delivering; fetch the pool and try again", 409);
      this.moveOrConflict(() => moveRequest(this.db, requestId, "FUNDED", "DELIVERING", "api", { blob: blobId, backers: given.size }, {
        deliverable_blob_id: blobId,
        ciphertext_sha256: ciphertextSha256,
        preview_mime: p.preview?.mime ?? null,
        preview: p.preview ? p.preview.data.toString("base64") : null,
        preview_sha256: previewSha256,
        ...(gift ? { gift_wrapped_key: p.honoree!.wrappedKey.toString("base64"), gift_commitment: p.honoree!.commitment } : {}),
      }));
      for (const b of p.backers) {
        movePledge(this.db, byHash.get(b.paymentHash)!.id, "HELD", "PAYING_OUT", "api", undefined, {
          payout_invoice: b.payoutInvoice,
          wrapped_key: b.wrappedKey.toString("base64"),
          commitment: b.commitment,
          next_check_at: 0,
        });
      }
    });
    for (const x of held) this.onChange(x.id);
    return this.view(requestId);
  }

  private poolView(req: RequestRow, paymentHash?: string) {
    const d = this.deliverer(req.deliverer_id);
    const offer = this.offer(req.offer_id, false);
    const pledges = poolPledges(this.db, req.id);
    const t = poolTotals(pledges);
    const mine = paymentHash ? pledges.find((x) => x.payment_hash === paymentHash) : undefined;
    if (paymentHash && !mine) throw new UserError("no pledge with that payment hash in this pool", 404);
    return {
      id: req.id,
      kind: "pooled" as const,
      deliverer: { handle: d.handle, x25519PublicKey: d.x25519_public_key, signingPublicKey: d.signing_public_key },
      offer: { id: offer.id, title: offer.title },
      text: req.request_text,
      state: req.state,
      asset: req.asset,
      goal: req.goal,
      minPledge: offer.price,
      pledged: t.pledged.toString(),
      backers: t.backers,
      settledCount: t.settled,
      releasedCount: t.released,
      fundingDeadline: req.funding_deadline,
      deliveryDeadline: req.delivery_deadline,
      deliveryWindowSec: req.delivery_window,
      ciphertextSha256: req.ciphertext_sha256,
      preview: req.preview ? { mime: req.preview_mime, data: req.preview } : null,
      // A circle's chip-in gift: who W_h is for (the honoree's key and the opening key ρ come from
      // the circle, so the maker takes them from the hub), and W_h once delivered.
      circle: req.circle_id == null ? null : this.giftFor(req, false),
      gift: req.gift_wrapped_key ? { wrappedKey: req.gift_wrapped_key, commitment: req.gift_commitment } : null,
      // A circle pool's note sealed to the maker (text is sealed under the circle key). Null otherwise.
      makerNote: req.maker_note ?? null,
      // What the deliverer's device needs to wrap a key and sign for each backer.
      // Public keys here are made per pledge, so they say nothing about who a backer is.
      pledges: pledges.filter((x) => COUNTED.has(x.state)).map((x) => ({
        paymentHash: x.payment_hash, slot: x.slot, buyerPublicKey: x.buyer_public_key, reviewPublicKey: x.review_public_key,
        amount: x.amount, payoutAmount: x.payout_amount, state: x.state, holdExpiresAt: x.hold_expires_at,
      })),
      mine: mine ? {
        paymentHash: mine.payment_hash,
        amount: mine.amount,
        state: mine.state,
        status: statusWord(mine.state),
        invoice: mine.state === "AWAITING_PAYMENT" ? mine.hub_invoice : null,
        invoiceExpiresAt: mine.invoice_expires_at,
        holdExpiresAt: mine.hold_expires_at,
        releaseReason: mine.release_reason,
        buyerPublicKey: mine.buyer_public_key,
        reviewPublicKey: mine.review_public_key,
        wrappedKey: mine.wrapped_key,
        commitment: mine.commitment,
        preimage: mine.state === "SETTLED" ? mine.preimage : null,
      } : null,
    };
  }

  /** Smallest pledge is the offer's price; amounts above it are welcome. */
  private pledgeAmount(offer: OfferRow, raw: string): bigint {
    const amount = parseAmount(raw);
    if (amount < BigInt(offer.price)) throw new UserError(`the smallest pledge is ${offer.price}`);
    return amount;
  }

  /**
   * The minimum hold for a pool pledge made now: it must last until the pool's latest
   * possible delivery deadline, plus the same margins a single request gets.
   */
  private poolHoldMs(req: RequestRow, now: number) {
    const end = req.state === "FUNDED" ? req.delivery_deadline : collectingDeadline(req);
    return Math.max(end - now, 0) + Math.max(this.cfg.payoutMarginMs, this.cfg.releaseMarginMs) + this.cfg.holdSlackMs;
  }

  // ---------- shared ----------

  private checkCapacity(delivererId: number) {
    const open = (this.db.prepare(`select count(*) n from requests where deliverer_id = ? and state in ${OPEN_STATES}`)
      .get(delivererId) as { n: number }).n;
    if (open >= this.deliverer(delivererId).max_open_requests) throw new UserError("this deliverer has too many open requests", 409);
  }

  /**
   * Inside a transaction: take the deliverer's next free hash (I7) and store a pledge on it:
   * CREATED for a buyer, or already HELD when the hub pays (`hubHold`, a circle backup).
   */
  private allocatePledge(
    requestId: number, delivererId: number, asset: string, amount: bigint, keys: { buyerPublicKey: string; reviewPublicKey: string }, now: number,
    hubHold?: number,
  ) {
    const slot = this.db.prepare(
      "select slot, payment_hash from hash_slots where deliverer_id = ? and status = 'available' order by slot limit 1",
    ).get(delivererId) as { slot: number; payment_hash: Hex } | undefined;
    if (!slot) throw new UserError("this deliverer has no free slots; try again later", 409);
    // A hub-funded pledge pays on a kept promise, which goes on whole: the hub never earns when someone misses (deliverables/29 §7, D8).
    const payout = hubHold == null ? (amount * BigInt(this.cfg.payoutShareBps)) / 10_000n : amount;
    const state = hubHold == null ? "CREATED" : "HELD";
    const pl = this.db.prepare(
      `insert into pledges (request_id, rail, funded_by, buyer_public_key, review_public_key, slot, payment_hash, amount, asset, payout_amount,
         hold_expires_at, state, created_at, held_at)
       values (?, 'fiber', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(requestId, hubHold == null ? "buyer" : "hub", keys.buyerPublicKey, keys.reviewPublicKey, slot.slot, slot.payment_hash, amount.toString(), asset,
      payout.toString(), hubHold ?? null, state, now, hubHold == null ? null : now);
    const pledgeId = Number(pl.lastInsertRowid);
    const taken = this.db.prepare(
      "update hash_slots set status = 'assigned', pledge_id = ? where deliverer_id = ? and slot = ? and status = 'available'",
    ).run(pledgeId, delivererId, slot.slot);
    if (taken.changes !== 1) throw new Error("slot was taken concurrently");
    recordCreated(this.db, "pledge", pledgeId, state, "api", { slot: slot.slot, payment_hash: slot.payment_hash, ...(hubHold == null ? {} : { funded_by: "hub" }) });
    return { pledgeId, paymentHash: slot.payment_hash, slot: slot.slot };
  }

  /**
   * A circle backup (deliverables/29 §4.8): a single request to `delivererId` for the person
   * waiting (buyer key B), paid by the hub from a kept promise. The pledge starts HELD with the
   * hold a buyer's would need to run out at `payBy` ({@link backupHoldExpiresAt}), and the
   * deadline follows from it as for any single request. Runs inside the caller's transaction.
   */
  createBackup(p: { delivererId: number; buyerPublicKey: string; reviewPublicKey: string; amount: bigint; payBy: number }, now: number) {
    checkKeys(p);
    this.deliverer(p.delivererId);
    return tx(this.db, () => {
      this.checkCapacity(p.delivererId);
      const hold = backupHoldExpiresAt(this.cfg, p.payBy);
      const deadline = hold - Math.max(this.cfg.payoutMarginMs, this.cfg.releaseMarginMs);
      if (deadline - now < MIN_BACKUP_WINDOW_MS) throw new UserError("too close to the opening for a backup to be made and paid", 409);
      const r = this.db.prepare(
        `insert into requests (deliverer_id, offer_id, kind, asset, delivery_deadline, state, created_at) values (?, null, 'single', 'CKB', ?, 'OPEN', ?)`,
      ).run(p.delivererId, deadline, now);
      const requestId = Number(r.lastInsertRowid);
      recordCreated(this.db, "request", requestId, "OPEN", "api", { backup: true });
      const pl = this.allocatePledge(requestId, p.delivererId, "CKB", p.amount, p, now, hold);
      return { requestId, ...pl, deliveryDeadline: deadline };
    });
  }

  /**
   * A circle's chip-in (deliverables/29 §4.9.3): a pooled request on the maker's pooled offer,
   * never listed on their page. It is due an hour before the opening, whenever the goal is reached,
   * and collects until sealing closes, or earlier if the maker needs that time to deliver. Its text is the note sealed under the circle key.
   * Runs inside the caller's transaction.
   */
  createCirclePool(p: { circleId: number; offerId: number; note: string; makerNote: string; goal?: string; fundingDeadline: number; dueBy: number }, now: number) {
    const offer = this.offer(p.offerId);
    if (!offer.pooled) throw new UserError("chip in needs a pooled offer: one with a goal", 409);
    if (typeof p.note !== "string" || !p.note || Buffer.byteLength(p.note) > MAX_POOL_TEXT_BYTES) throw new UserError("note (sealed, base64) is required and at most 4000 bytes");
    if (decodeBase64(p.makerNote, "makerNote").length !== SEALED_CHIP_IN_MAKER_BYTES)
      throw new UserError(`makerNote (the note sealed to the maker) must be ${SEALED_CHIP_IN_MAKER_BYTES} bytes`);
    const goal = p.goal == null ? BigInt(offer.goal!) : parseAmount(p.goal);
    if (goal < BigInt(offer.goal!)) throw new UserError(`the goal can't be under what the maker needs (${offer.goal})`);
    const fundingDeadline = Math.min(p.fundingDeadline, p.dueBy - offer.delivery_window * 1000);
    if (fundingDeadline < now + MIN_CHIP_IN_MS) throw new UserError("there isn't time for this maker to deliver before the opening; try one who's quicker", 409);
    if (p.dueBy - now + Math.max(this.cfg.payoutMarginMs, this.cfg.releaseMarginMs) + this.cfg.holdSlackMs > this.cfg.maxFinalExpiryDeltaMs) {
      const days = (this.cfg.maxFinalExpiryDeltaMs - Math.max(this.cfg.payoutMarginMs, this.cfg.releaseMarginMs) - this.cfg.holdSlackMs + 3600_000) / 86_400_000;
      throw new UserError(`chip in can be turned on only when the opening is at most ${Math.floor(days * 10) / 10} days away`, 409);
    }
    return tx(this.db, () => {
      this.checkCapacity(offer.deliverer_id);
      const r = this.db.prepare(
        `insert into requests (deliverer_id, offer_id, kind, asset, request_text, maker_note, goal, funding_deadline, delivery_window, delivery_deadline, circle_id, state, created_at)
         values (?, ?, 'pooled', ?, ?, ?, ?, ?, ?, ?, ?, 'COLLECTING', ?)`,
      ).run(offer.deliverer_id, offer.id, offer.asset, p.note, p.makerNote, goal.toString(), fundingDeadline, Math.floor((p.dueBy - fundingDeadline) / 1000), p.dueBy, p.circleId, now);
      const requestId = Number(r.lastInsertRowid);
      recordCreated(this.db, "request", requestId, "COLLECTING", "api", { kind: "pooled", goal: goal.toString(), circle: p.circleId });
      return { requestId, delivererId: offer.deliverer_id };
    });
  }

  /** For a circle's pool: the circle, its honoree's key and its opening key. Null for an ordinary pool. */
  private giftFor(req: RequestRow, ready?: true): { cid: Hex; honoreeIK: Hex; openingPublic: Hex } | null;
  private giftFor(req: RequestRow, ready: false): { cid: Hex; honoreeIK: Hex | null; openingPublic: Hex | null } | null;
  private giftFor(req: RequestRow, ready = true) {
    if (req.circle_id == null) return null;
    const c = this.db.prepare("select cid, opening_public from circles where id = ?").get(req.circle_id) as { cid: Hex; opening_public: Hex | null };
    const h = this.db.prepare("select ik from members where circle_id = ? and role = 'honoree' and state = 'IN'").get(req.circle_id) as { ik: Hex } | undefined;
    // Null until sign-ups close: the opening key is made then, and the maker's device waits for it.
    if (ready && (!c.opening_public || !h)) throw new UserError("the circle's opening key isn't made yet: deliver once sign-ups have closed", 409);
    return { cid: c.cid, honoreeIK: h?.ik ?? null, openingPublic: c.opening_public };
  }

  /** A circle backup's P_i (the key to the piece) is shown only once the circle has opened. */
  private backupLocked(requestId: number) {
    const r = this.db.prepare("select c.state from waiting w join circles c on c.id = w.circle_id where w.request_id = ?").get(requestId) as { state: string } | undefined;
    return r != null && r.state !== "OPENED";
  }

  /**
   * Issue the hub's hold invoice for a stored pledge. If this call fails or the process dies
   * here, the driver finds the CREATED pledge and either adopts the invoice or abandons it.
   */
  private async issueHold(pledgeId: number, paymentHash: Hex, amount: bigint, requestId: number, finalExpiryDeltaMs: number) {
    const inv = await this.fiber.newHoldInvoice({
      amount,
      currency: this.cfg.currency,
      paymentHash,
      expirySec: this.cfg.invoiceExpirySec,
      description: `Handover request ${requestId}`,
      finalExpiryDeltaMs,
    });
    const expiresAt = inv.invoice.timestampMs + (inv.invoice.expirySec ?? this.cfg.invoiceExpirySec) * 1000;
    movePledge(this.db, pledgeId, "CREATED", "AWAITING_PAYMENT", "api", { invoice: inv.address }, {
      hub_invoice: inv.address,
      invoice_expires_at: expiresAt,
    });
    this.onChange(pledgeId);
    return { invoice: inv.address, invoiceExpiresAt: expiresAt };
  }

  private checkDeliverable(p: { ciphertext: Buffer; preview?: { mime: string; data: Buffer } }) {
    if (!p.ciphertext?.length) throw new UserError("ciphertext is required");
    if (p.ciphertext.length < MIN_SEALED) throw new UserError("ciphertext is too short");
    if (p.ciphertext.length > this.cfg.maxBlobBytes) throw new UserError("ciphertext is too large", 413);
    if (p.preview) {
      if (!PREVIEW_TYPES.has(p.preview.mime)) throw new UserError(`preview type must be one of ${[...PREVIEW_TYPES].join(", ")}`);
      if (!p.preview.data?.length || p.preview.data.length > this.cfg.maxPreviewBytes) throw new UserError("preview is empty or too large");
    }
  }

  /** Mode A: the payout invoice is the deliverer's own, on the pledge's hash, for exactly its payout amount. */
  private async checkPayoutInvoice(invoice: string, pledge: PledgeRow, now: number) {
    let inv;
    try {
      inv = await this.fiber.parseInvoice(invoice);
    } catch {
      throw new UserError("payoutInvoice is not a valid Fiber invoice");
    }
    if (inv.paymentHash !== pledge.payment_hash) throw new UserError("payoutInvoice must use this request's payment hash");
    if (inv.currency !== this.cfg.currency) throw new UserError(`payoutInvoice must be in ${this.cfg.currency}`);
    if (inv.udtTypeScript != null) throw new UserError("payoutInvoice must be in CKB");
    if (inv.amount !== BigInt(pledge.payout_amount)) throw new UserError(`payoutInvoice amount must be ${pledge.payout_amount}`);
    if (inv.hashAlgorithm != null && inv.hashAlgorithm !== "sha256") throw new UserError("payoutInvoice must use sha256");
    if (inv.expirySec != null && inv.timestampMs + inv.expirySec * 1000 < now + 10 * 60_000)
      throw new UserError("payoutInvoice expires too soon");
    // I9 for any final expiry delta: a subcontractor's hold invoice asks for hours, and the
    // hub's TLC to it must resolve before the buyer's hold can fail.
    const finalDelta = inv.finalExpiryDeltaMs ?? DEFAULT_FINAL_EXPIRY_DELTA_MS;
    if (pledge.hold_expires_at == null || pledge.hold_expires_at - now <= payoutNeedMs(this.cfg, finalDelta))
      throw new UserError("payoutInvoice asks for a longer hold than this payment has left", 409);
  }


  private offer(id: number, activeOnly = true) {
    const o = this.db.prepare(`select * from offers where id = ?${activeOnly ? " and active = 1" : ""}`).get(id) as OfferRow | undefined;
    if (!o) throw new UserError("offer not found", 404);
    return o;
  }

  private req(id: number) {
    const r = this.db.prepare("select * from requests where id = ?").get(id) as unknown as RequestRow | undefined;
    if (!r) throw new UserError("request not found", 404);
    return r;
  }

  private pledgeByHash(requestId: number, paymentHash: string) {
    if (!HASH.test(paymentHash ?? "")) throw new UserError("paymentHash is required for a pooled request");
    const p = this.db.prepare("select * from pledges where request_id = ? and payment_hash = ?").get(requestId, paymentHash) as unknown as PledgeRow | undefined;
    if (!p) throw new UserError("no pledge with that payment hash in this request", 404);
    return p;
  }

  private pledgeFor(req: RequestRow, paymentHash?: string) {
    if (req.kind === "pooled") return this.pledgeByHash(req.id, paymentHash ?? "");
    return this.requestWithPledge(req.id).pledge;
  }

  deliverer(id: number) {
    const d = this.db.prepare("select * from deliverers where id = ?").get(id) as DelivererRow | undefined;
    if (!d) throw new UserError("there's no maker by that name", 404);
    return d;
  }

  requestWithPledge(requestId: number): { req: RequestRow; pledge: PledgeRow } {
    const req = this.db.prepare("select * from requests where id = ?").get(requestId) as RequestRow | undefined;
    if (!req) throw new UserError("request not found", 404);
    const pledge = this.db.prepare("select * from pledges where request_id = ?").get(requestId) as unknown as PledgeRow;
    return { req, pledge };
  }

  private moveOrConflict(fn: () => void) {
    try {
      fn();
    } catch (e) {
      if (e instanceof TransitionError) throw new UserError(`payment is ${e.current}; try again`, 409);
      throw e;
    }
  }

  private storeBlob(data: Buffer): number {
    return storeBlob(this.db, this.cfg.blobDir, data);
  }
}

interface ReviewRow {
  pledge_id: number;
  request_id: number;
  rating: number;
  text: string;
  show_preview: number;
  signature: Hex;
  created_at: number;
}

interface DelivererRow {
  id: number;
  handle: string;
  display_name: string;
  x25519_public_key: Hex;
  signing_public_key: Hex;
  max_open_requests: number;
}

function subcontractReceipt(s: { state: string; handle: string; signingPublicKey: Hex; x25519PublicKey: Hex; margin: string; delegation: string } | null) {
  if (!s || s.state !== "DELIVERED") return {};
  return { subcontract: { handle: s.handle, signingPublicKey: s.signingPublicKey, x25519PublicKey: s.x25519PublicKey, margin: s.margin, delegation: s.delegation as Hex } };
}

function checkKeys(p: { buyerPublicKey: string; reviewPublicKey: string }) {
  if (!KEY.test(p.buyerPublicKey ?? "")) throw new UserError("buyerPublicKey must be 32 bytes of hex");
  if (!KEY.test(p.reviewPublicKey ?? "")) throw new UserError("reviewPublicKey must be 32 bytes of hex");
}

const sha256Hex = (b: Buffer) => `0x${createHash("sha256").update(b).digest("hex")}` as Hex;

function decodeBase64(s: unknown, field: string): Buffer {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new UserError(`${field} must be base64`);
  return Buffer.from(s, "base64");
}

export function parseAmount(s: unknown): bigint {
  if (typeof s !== "string" || !/^\d{1,30}$/.test(s)) throw new UserError("amounts are decimal strings in the smallest unit");
  return BigInt(s);
}

/** The three words buyers see (file 10). */
export function statusWord(state: PledgeRow["state"]): string {
  switch (state) {
    case "CREATED":
    case "AWAITING_PAYMENT":
      return "Waiting for payment";
    case "HELD":
    case "PAYING_OUT":
    case "PAID_OUT":
      return "Reserved";
    case "SETTLED":
      return "Delivered & paid";
    case "RELEASING":
    case "RELEASED":
      return "Released";
    case "ABANDONED":
      return "Not paid";
  }
}
