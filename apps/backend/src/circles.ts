// Sealed circles: what members do (deliverables/29 §4, §5.2). Each action writes its state
// change first; anything that moves money happens in the circle driver afterwards.
//
// Every write is signed by the member's identity signing key over actionMessage(cid, action,
// payload, time). The payload is sent as a JSON string, so the signed bytes are exactly the
// bytes received; nothing has to be re-serialised to check a signature.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import {
  actionMessage, CARD_BYTES, CIRCLE_DOMAIN, goMessage, hatRecord, listHash, MAX_SHUFFLERS, onionBytes, PIECE_BUCKETS, roundMessage, TAG_BYTES,
} from "../../../packages/crypto/src/circles.ts";
import { findMyTags, publicFromPrivate, type ShowedUp, showedUpMessage } from "../../../packages/crypto/src/circles.ts";
import {
  recordMessage, SEALED_BIRTHDAY_BYTES, SEALED_INVITE_BYTES, SEALED_NEXT_NOTICE_BYTES, SEALED_NOTE_BYTES, SEALED_PICTURE_BYTES, TEMPLATE_IDS, verifyShowedUp,
} from "../../../packages/crypto/src/circles.ts";
import { fromHex, generateX25519, type KeyPair, sign, toHex, verify } from "../../../packages/crypto/src/handover.ts";
import { point, seatKey } from "../../../packages/crypto/src/draw.ts";
import { paymentHashOf } from "../../../packages/crypto/src/slots.ts";
import { type FiberClient, HOLD_AUTO_FAIL_MS, type Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { type CircleState, moveCircle, movePromise, noteCircle, type PromiseState } from "./circle-engine.ts";
import { type Db, storeBlob, tx } from "./db.ts";
import { recordCreated } from "./engine.ts";
import { JoinDraw, LOCKED_CARD_BYTES } from "./join-draw.ts";
import { closePool } from "./pool.ts";
import type { Service } from "./service.ts";
import { type HubConfig, type RequestRow, UserError } from "./types.ts";

// ---------- settings ----------

export type Template = (typeof TEMPLATE_IDS)[number];

export interface CircleSettings {
  /** loop: each makes for the next (hidden). one: everyone makes for one person (letters). */
  who: "loop" | "one";
  /** card: each person's own request card. host: the host's prompt. */
  ask: "card" | "host";
  prompt?: string;
  seal: ("write" | "file" | "link")[];
  miss: "backup" | "pot" | "none";
  names: "reveal" | "never";
  /** §4.10.6: members with a record of at least `min` pieces put down half the promise, or none. */
  record?: { min: number; share: "half" | "none" };
}

export const MIN_LOOP = 3;
export const MAX_MEMBERS = 50;
export const MAX_DRAW_ATTEMPTS = 3;
/** How long each turn of the older draw may take. Circles made now draw as people join. */
export const DRAW_TIMEOUT_MS = 24 * 3600_000;
/** Room between sign-ups and sealing in a loop circle: the record has to reach CKB first. */
export const DRAW_ROOM_MS = 3600_000;
const MAX_TIME_SKEW_MS = 2 * 60_000;
const MAX_NAME = 80;
const MAX_PROMPT = 2000;
const HANDLE = /^[a-z0-9_]{2,24}$/;
const KEY = /^0x[0-9a-f]{64}$/;
const SIG = /^0x[0-9a-f]{128}$/;
const CID = /^0x[0-9a-f]{32}$/;
const CARD_SEALED_BYTES = 32 + 12 + CARD_BYTES + 16;
// A waiting card is sealed under the circle key: nonce ‖ padded card ‖ tag.
const WAITING_CARD_BYTES = 12 + CARD_BYTES + 16;
// The circle key sealed to an on-call maker: E ‖ nonce ‖ C ‖ tag.
const SEALED_CIRCLE_KEY_BYTES = 32 + 12 + 32 + 16;
const ZERO_RECORD = `0x${"00".repeat(32)}` as Hex;
const BODY_SIZES = new Set<number>(PIECE_BUCKETS);
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** A record counts circles from this hub that had at least this many members (§4.10.6). */
export const RECORD_MIN_MEMBERS = 4;
const RECORD_MIN_PIECES = 2;
const RECORD_DEFAULT_PIECES = 3;
const MAX_RECORD_STATEMENTS = 50;
/** A second letters circle for the same person from the same circle is refused for this long (§4.10.4). */
export const LETTERS_AGAIN_MS = 30 * DAY;
/** Room for a shelf item's header around a backup's content. */
const SHELF_HEADER_SLACK = 1024;
const FULL_SHARE = 10_000, HALF_SHARE = 5_000;

export interface Signed {
  payload: string;
  time: number;
  sig: string;
  /** Which member signs (absent when creating or joining: then the payload carries the keys). */
  member?: number;
}

/** Where a written record stands: on chain for good, still on its way, or lost (write it again). */
export type HatStatus = "committed" | "pending" | "gone";

/** Where apps check records: the chain, and the lock script that owns the hub's record cells (CKB RPC shape). */
export interface HatChain {
  network: "testnet";
  address: string;
  lock: { code_hash: Hex; hash_type: string; args: Hex };
}

/** Writes the hat's record to CKB (deliverables/29 §4.4). */
export interface HatWriter {
  /** Write the record, or find it already written; returns the transaction hash. */
  write(record: Hex): Promise<string>;
  status(txHash: string): Promise<HatStatus>;
  readonly chain: HatChain | null;
}

export interface CircleRow {
  id: number;
  cid: Hex;
  code: string;
  name: string;
  template: Template;
  settings: string;
  host_member_id: number | null;
  promise_amount: string;
  join_by: number;
  seal_by: number;
  opens_at: number;
  state: CircleState;
  draw_attempt: number;
  draw_started_at: number | null;
  shufflers: string | null;
  final_list_sha256: Hex | null;
  opening_private_enc: string | null;
  opening_public: Hex | null;
  record: Hex | null;
  record_tx_hash: string | null;
  pot_invoice: string | null;
  after_circle_id: number | null;
  next_check_at: number;
  created_at: number;
}

export interface MemberRow {
  id: number;
  circle_id: number;
  role: "member" | "honoree";
  handle: string;
  ik: Hex;
  ivk: Hex;
  state: "PENDING" | "IN" | "LEFT" | "REMOVED";
  created_at: number;
  joined_at: number | null;
  left_at: number | null;
  birthday_blob: Uint8Array | null;
  record_count: number;
  share_bps: number;
}

export interface PromiseRow {
  id: number;
  circle_id: number;
  member_id: number;
  payment_hash: Hex;
  preimage_enc: string;
  amount: string;
  hub_invoice: string | null;
  invoice_expires_at: number | null;
  hold_expires_at: number | null;
  state: PromiseState;
  release_reason: string | null;
  paid_on_to: string | null;
  next_check_at: number;
  created_at: number;
  held_at: number | null;
  settled_at: number | null;
  returned_at: number | null;
}

export interface WaitingRow {
  id: number;
  circle_id: number;
  /** Null until the person waiting claims it: with a join-time draw only their seat is known. */
  member_id: number | null;
  draw_key: Hex;
  card: Uint8Array;
  backup_key: Hex;
  review_key: Hex;
  /** Null for an unpaid notice (§4.10.6). */
  promise_id: number | null;
  request_id: number | null;
  state: "WAITING" | "TAKEN" | "DELIVERED" | "OWED" | "PAYING" | "PAID" | "UNMADE";
  volunteer_member_id: number | null;
  volunteer_deliverer_id: number | null;
  volunteer_tag: Uint8Array | null;
  volunteer_body_blob_id: number | null;
  created_at: number;
}

export interface PayoutRow {
  id: number;
  circle_id: number;
  kind: "waiting" | "pot";
  waiting_id: number | null;
  invoice: string;
  payment_hash: Hex;
  amount: string;
  state: "SENDING" | "SENT" | "PAID" | "FAILED";
  attempts: number;
  error: string | null;
  next_check_at: number;
  created_at: number;
}

/** The hold a promise asks for: until sealing closes, plus time to settle or cancel before it fails by itself. */
export const promiseHoldMs = (cfg: Pick<HubConfig, "releaseMarginMs" | "holdSlackMs">, sealBy: number, now: number) =>
  sealBy - now + cfg.releaseMarginMs + HOLD_AUTO_FAIL_MS + cfg.holdSlackMs;

// ---------- secrets at rest ----------

/** AES-256-GCM under the hub's at-rest key, for promise preimages and the opening key. */
export class AtRest {
  private key: Uint8Array;
  constructor(key: Uint8Array) {
    if (key.length !== 32) throw new Error("at-rest key must be 32 bytes");
    this.key = key;
  }
  seal(data: Uint8Array): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64");
  }
  open(sealed: string): Uint8Array {
    const b = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]);
  }
  /** 64 bytes that only this key gives for this label and context, so some secrets never need storing. */
  derive(label: string, context: Uint8Array): Uint8Array {
    return createHmac("sha512", this.key).update(`${label}\0`).update(context).digest();
  }
}

// ---------- the service ----------

export class CircleService {
  readonly db: Db;
  readonly fiber: FiberClient;
  readonly cfg: HubConfig;
  readonly atRest: AtRest;
  /** Called after a promise changes, so the driver can step it at once. */
  onPromise: (promiseId: number) => void = () => {};
  /** Called after a circle changes. */
  onCircle: (circleId: number) => void = () => {};
  now: () => number = Date.now;

  /** The pay-on-delivery engine, for backups (§4.8). */
  readonly requests: Service | null;
  /** The hub's Ed25519 key, for showed-up statements (§4.9.6). */
  readonly hubKey: KeyPair | null;

  /** Where this hub's draw records go, for apps to check them; null when they stay offchain. */
  readonly chain: HatChain | null;

  /** The draw made as people join. */
  readonly hat: JoinDraw;

  constructor(db: Db, fiber: FiberClient, cfg: HubConfig, atRest: AtRest, opts: { requests?: Service; hubKey?: KeyPair; chain?: HatChain | null } = {}) {
    this.db = db;
    this.fiber = fiber;
    this.cfg = cfg;
    this.atRest = atRest;
    this.hat = new JoinDraw(db, atRest);
    this.requests = opts.requests ?? null;
    this.hubKey = opts.hubKey ?? null;
    this.chain = opts.chain ?? null;
  }

  // ---------- create and join ----------

  /** The host starts a circle and becomes its first member. */
  async create(s: Signed) {
    const p = parse(s.payload);
    const host = this.checkNewMember(p.host);
    await this.checkSigned(s, p.cid, "create", host.ivk);
    if (!CID.test(p.cid ?? "")) throw new UserError("cid must be 16 bytes of hex");
    if (this.db.prepare("select 1 from circles where cid = ?").get(p.cid)) throw new UserError("a circle with this cid exists", 409);
    const name = String(p.name ?? "").trim();
    if (!name || name.length > MAX_NAME) throw new UserError(`name is required, at most ${MAX_NAME} characters`);
    if (!TEMPLATE_IDS.includes(p.template)) throw new UserError(`template must be one of ${TEMPLATE_IDS.join(", ")}`);
    const settings = checkSettings(p.settings);
    const promise = amountOf(p.promiseAmount);
    const now = this.now();
    const { joinBy, sealBy, opensAt } = { joinBy: Number(p.joinBy), sealBy: Number(p.sealBy), opensAt: Number(p.opensAt) };
    this.checkDates(settings, promise, now, joinBy, sealBy, opensAt);
    if (promise > 0n && settings.miss === "none") throw new UserError("with a promise, a missed piece goes to a backup maker or the pot");
    if (settings.record && promise === 0n) throw new UserError("a record lowers the promise; this circle has none");
    let after: number | null = null;
    if (p.after != null) {
      const parent = this.db.prepare("select id from circles where cid = ?").get(String(p.after).toLowerCase()) as { id: number } | undefined;
      if (!parent) throw new UserError("the circle this one comes after isn't on this hub", 404);
      after = parent.id;
    }
    if (settings.who === "one" && !HANDLE.test(p.honoree?.handle ?? "")) throw new UserError("a letters circle needs the honoree's handle");
    if (settings.who === "one" && p.honoree.handle === host.handle) throw new UserError("the honoree can't be the host");
    const honoreeCode = settings.who === "one" ? randomBytes(9).toString("base64url") : null;
    const code = randomBytes(9).toString("base64url");
    const first = settings.who === "loop" ? await this.hat.checkFirst(p.cid, host.ivk, p.draw) : null;

    const { circleId, memberId } = tx(this.db, () => {
      const r = this.db.prepare(
        `insert into circles (cid, code, name, template, settings, promise_amount, join_by, seal_by, opens_at, state, after_circle_id, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      ).run(p.cid, code, name, p.template, JSON.stringify({ ...settings, honoree: p.honoree?.handle, honoreeCode }), promise.toString(), joinBy, sealBy, opensAt, after, now);
      const circleId = Number(r.lastInsertRowid);
      recordCreated(this.db, "circle", circleId, "OPEN", "api", { template: p.template });
      const memberId = this.insertMember(circleId, "member", host, now);
      this.db.prepare("update circles set host_member_id = ? where id = ?").run(memberId, circleId);
      if (first) this.hat.start(circleId, memberId, first);
      return { circleId, memberId };
    });
    const inv = await this.promiseFor(circleId, memberId, promise, sealBy, now);
    return { cid: p.cid as Hex, code, honoreeCode, memberId, ...inv };
  }

  /** Someone with the invite link joins. The honoree of a letters circle joins with the honoree code. */
  async join(cid: string, s: Signed) {
    const c = this.circle(cid);
    const p = parse(s.payload);
    const m = this.checkNewMember(p);
    await this.checkSigned(s, c.cid, "join", m.ivk);
    const settings = this.settingsOf(c);
    const honoree = p.role === "honoree";
    if (honoree) {
      if (settings.who !== "one" || p.honoreeCode !== settings.honoreeCode) throw new UserError("not the honoree code for this circle", 403);
      if (m.handle !== settings.honoree) throw new UserError(`the honoree's handle is ${settings.honoree}`);
    } else if (settings.who === "one" && m.handle === settings.honoree) {
      throw new UserError("that handle is kept for the person this circle is for", 409);
    }
    // A record lowers the promise (§4.10.6): the statements are checked before anything is written.
    const record = !honoree && settings.record && p.record != null ? await this.checkRecord(c, m.ik, p.record) : null;
    const share = record && record.olds.length >= settings.record!.min ? (settings.record!.share === "half" ? HALF_SHARE : 0) : FULL_SHARE;
    if (c.state !== "OPEN" || this.now() >= c.join_by) throw new UserError("sign-ups for this circle have closed", 409);
    if (this.db.prepare("select 1 from members where circle_id = ? and (handle = ? or ik = ? or ivk = ?)").get(c.id, m.handle, m.ik, m.ivk))
      throw new UserError("that handle or key is already in this circle", 409);
    const step = this.hat.row(c.id) ? await this.hat.checkNext(c, m.ivk, p.draw) : null;
    const now = this.now();
    const memberId = tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "OPEN" || now >= cur.join_by) throw new UserError("sign-ups for this circle have closed", 409);
      const live = this.db.prepare("select count(*) n from members where circle_id = ? and state in ('PENDING', 'IN')").get(c.id) as { n: number };
      if (live.n >= MAX_MEMBERS) throw new UserError(`a circle has at most ${MAX_MEMBERS} people`, 409);
      const id = this.insertMember(c.id, honoree ? "honoree" : "member", m, now);
      if (step) this.hat.add(c.id, id, step);
      if (record) {
        this.db.prepare("update members set record_count = ?, share_bps = ? where id = ?").run(record.olds.length, share, id);
        for (const old of record.olds) {
          if (this.db.prepare("select 1 from record_uses where circle_id = ? and old_member_id = ?").get(c.id, old))
            throw new UserError("part of that record was already used to join this circle", 409);
          this.db.prepare("insert into record_uses (circle_id, old_member_id, member_id) values (?, ?, ?)").run(c.id, old, id);
        }
      }
      return id;
    });
    // The honoree makes nothing, so puts down no promise.
    const inv = await this.promiseFor(c.id, memberId, honoree ? 0n : shareOf(BigInt(c.promise_amount), share), c.seal_by, now);
    return { memberId, recordCount: record?.olds.length ?? 0, share: share / FULL_SHARE, ...inv };
  }

  /** A member leaves before sign-ups close; their promise comes back. */
  async leave(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "leave");
    tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "OPEN") throw new UserError("you can leave only before sign-ups close", 409);
      if (m.id === cur.host_member_id) throw new UserError("the host can't leave; cancel the circle instead", 409);
      this.dropMember(m.id, "LEFT", "member_left", this.now());
    });
    return { ok: true };
  }

  /** The host cancels before the draw. Every promise comes back. */
  cancel(cid: string, s: Signed) {
    return this.hostAction(cid, s, "cancel", (c) => {
      if (c.state !== "OPEN") throw new UserError("a circle can be cancelled only before sign-ups close", 409);
      this.cancelFrom(c, "host_cancelled");
    });
  }

  // ---------- the draw ----------

  /** The hub's half of a new circle's lock: the host needs it to put in the first entry. */
  drawLock(b: { cid?: unknown; circlePub?: unknown }) {
    return this.hat.lockFor(b?.cid, b?.circlePub);
  }
  hatView(cid: string) {
    return this.hat.view(this.circle(cid));
  }
  hatAudit(cid: string) {
    return this.hat.audit(this.circle(cid));
  }
  postSeats(cid: string, body: unknown) {
    return this.hat.postSeats(this.circle(cid), body);
  }
  postMissed(cid: string, body: unknown) {
    return this.hat.postMissed(this.circle(cid), body, this.now());
  }
  async claimWaiting(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "claim-waiting");
    return this.hat.claim(c, m, parse(s.payload));
  }

  // The older draw, for circles made before people drew as they joined: onions, turns, then everyone's go.

  async postOnion(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "onion");
    const p = parse(s.payload);
    const blob = b64(p.onion, "onion");
    tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "DRAWING" || p.attempt !== cur.draw_attempt) throw new UserError("not taking onions for this attempt", 409);
      if (this.hat.row(cur.id)) throw new UserError("this circle drew as people joined", 409);
      if (!this.inDraw(cur, m.id)) throw new UserError("you're not in this draw", 403);
      const k = this.shufflerIds(cur).length;
      if (blob.length !== onionBytes(k, 0)) throw new UserError(`an onion is ${onionBytes(k, 0)} bytes here`);
      const r = this.db.prepare("insert or ignore into onions (circle_id, attempt, member_id, blob, sig) values (?, ?, ?, ?, ?)")
        .run(cur.id, cur.draw_attempt, m.id, blob, s.sig);
      if (r.changes !== 1) throw new UserError("you already posted your onion for this attempt", 409);
    });
    return { ok: true };
  }

  /** Everything a member needs to shuffle or check the draw. Onions are in member-id order. */
  draw(cid: string) {
    const c = this.circle(cid);
    const onions = this.db.prepare("select member_id, blob, sig from onions where circle_id = ? and attempt = ? order by member_id")
      .all(c.id, c.draw_attempt) as { member_id: number; blob: Uint8Array; sig: string }[];
    const rounds = this.db.prepare("select j, shuffler_id, list, sig from rounds where circle_id = ? and attempt = ? order by j")
      .all(c.id, c.draw_attempt) as { j: number; shuffler_id: number; list: Uint8Array; sig: string }[];
    const gos = this.db.prepare("select member_id, ok, sig from gos where circle_id = ? and attempt = ?").all(c.id, c.draw_attempt) as any[];
    return {
      state: c.state,
      attempt: c.draw_attempt,
      members: this.drawMembers(c).map((m) => ({ id: m.id, ik: m.ik, ivk: m.ivk })),
      shufflers: c.shufflers ? this.shufflerIds(c) : [],
      onions: onions.map((o) => ({ memberId: o.member_id, onion: Buffer.from(o.blob).toString("base64"), sig: o.sig })),
      rounds: rounds.map((r) => ({ j: r.j, shufflerId: r.shuffler_id, list: decodeList(r.list).map((x) => Buffer.from(x).toString("base64")), sig: r.sig })),
      gos: gos.map((g) => ({ memberId: g.member_id, ok: g.ok === 1, sig: g.sig })),
    };
  }

  /** Shuffler j posts its output: one entry per member, each one layer thinner, signed over in → out. */
  async postRound(cid: string, j: number, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "round");
    const p = parse(s.payload);
    if (!Array.isArray(p.list)) throw new UserError("list is required");
    const out = p.list.map((x: unknown) => b64(x, "list entry"));
    if (!SIG.test(p.roundSig ?? "")) throw new UserError("roundSig is required");
    const { input, k } = this.roundInput(c, j);
    const inputHash = await listHash(input);
    if (p.attempt !== c.draw_attempt) throw new UserError("wrong attempt", 409);
    const shufflers = this.shufflerIds(c);
    if (shufflers[j] !== m.id) throw new UserError(`round ${j} belongs to another shuffler`, 403);
    if (out.length !== input.length) throw new UserError(`the list must have ${input.length} entries`);
    if (out.some((x: Uint8Array) => x.length !== onionBytes(k, j + 1))) throw new UserError("an entry has the wrong size");
    const outputHash = await listHash(out);
    if (!(await verify(m.ivk, roundMessage({ circleId: c.cid, attempt: c.draw_attempt, round: j, inputHash, outputHash }), p.roundSig)))
      throw new UserError("roundSig doesn't verify", 401);
    tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "DRAWING" || cur.draw_attempt !== p.attempt) throw new UserError("the draw moved on", 409);
      const r = this.db.prepare("insert or ignore into rounds (circle_id, attempt, j, shuffler_id, list, sig) values (?, ?, ?, ?, ?, ?)")
        .run(cur.id, cur.draw_attempt, j, m.id, encodeListBytes(out), p.roundSig);
      if (r.changes !== 1) throw new UserError(`round ${j} is already posted`, 409);
    });
    return { ok: true, outputHash };
  }

  /** Every member signs go (their key is there once, the list is sound) or no-go over the final list. */
  async postGo(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "go");
    const p = parse(s.payload);
    if (p.attempt !== c.draw_attempt) throw new UserError("wrong attempt", 409);
    const k = this.shufflerIds(c).length;
    const final = this.roundList(c, k - 1);
    if (!final) throw new UserError("the draw isn't finished", 409);
    const finalHash = await listHash(final);
    const ok = p.ok === true;
    if (!SIG.test(p.goSig ?? "") || !(await verify(m.ivk, goMessage({ circleId: c.cid, attempt: c.draw_attempt, ok, finalHash }), p.goSig)))
      throw new UserError("goSig doesn't verify", 401);
    let lock = false;
    tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "DRAWING" || cur.draw_attempt !== p.attempt) throw new UserError("the draw moved on", 409);
      if (!this.inDraw(cur, m.id)) throw new UserError("you're not in this draw", 403);
      const r = this.db.prepare("insert or ignore into gos (circle_id, attempt, member_id, ok, sig) values (?, ?, ?, ?, ?)")
        .run(cur.id, cur.draw_attempt, m.id, ok ? 1 : 0, p.goSig);
      if (r.changes !== 1) throw new UserError("you already answered for this attempt", 409);
      if (!ok) return this.redraw(cur, { reason: "no_go", member: m.id });
      const n = this.drawMembers(cur).length;
      const yes = (this.db.prepare("select count(*) n from gos where circle_id = ? and attempt = ? and ok = 1").get(cur.id, cur.draw_attempt) as { n: number }).n;
      if (yes === n) lock = true;
    });
    if (lock) await this.lock(c.cid, finalHash, final.length);
    return { ok: true, locked: lock };
  }

  /** All go: make the opening key, commit to it with the final list, and let the driver write the record. */
  private async lock(cid: string, finalHash: Hex, n: number) {
    const opening = await generateX25519();
    const c = this.circle(cid);
    const record = await hatRecord({ circleId: c.cid, finalHash, openingPublic: opening.publicKey, opensAt: c.opens_at, n });
    this.db.prepare(
      `update circles set final_list_sha256 = ?, opening_public = ?, opening_private_enc = ?, record = ?, next_check_at = 0
       where id = ? and state = 'DRAWING' and record is null`,
    ).run(finalHash, opening.publicKey, this.atRest.seal(fromHex(opening.privateKey, 32)), record, c.id);
    noteCircle(this.db, c.id, "DRAWING", "api", { locked: record });
    this.onCircle(c.id);
  }

  /** The locked draw: what every member checks against the onchain record. */
  lockView(cid: string) {
    const c = this.circle(cid);
    if (!c.record) throw new UserError("the draw isn't locked yet", 409);
    const tail = { finalHash: c.final_list_sha256, openingPublic: c.opening_public, opensAt: c.opens_at, record: c.record, recordTxHash: c.record_tx_hash };
    // The seats as X25519 keys, once someone has opened the app and taken the circle's lock off.
    if (this.hat.row(c.id)) return { attempt: 0, finalList: this.hat.seatsOf(c.id)?.map((x) => seatKey(point(x))) ?? null, ...tail };
    const k = this.shufflerIds(c).length;
    return {
      attempt: c.draw_attempt,
      finalList: this.roundList(c, k - 1)!.map((x) => toHex(x)),
      ...tail,
    };
  }

  // ---------- cards and pieces ----------

  async postCard(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "card");
    const blob = b64(parse(s.payload).card, "card");
    const early = this.hat.row(c.id) != null, size = early ? LOCKED_CARD_BYTES : CARD_SEALED_BYTES;
    if (blob.length !== size) throw new UserError(`a sealed card is ${size} bytes`);
    tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "MAKING" && !(early && ["OPEN", "DRAWING"].includes(cur.state))) throw new UserError(early ? "sealing has closed" : "cards are posted after the draw, before sealing closes", 409);
      if (m.state !== "IN" || m.role !== "member") throw new UserError("you're not in this circle", 403);
      this.db.prepare("insert into cards (circle_id, member_id, blob) values (?, ?, ?) on conflict (circle_id, member_id) do update set blob = excluded.blob")
        .run(cur.id, m.id, blob);
    });
    return { ok: true };
  }

  /** All cards, ordered by their hash so the order says nothing about who posted them. */
  cards(cid: string) {
    const c = this.circle(cid);
    // While people come and go, watching the list change would show which card is whose.
    if (c.state === "OPEN") return { cards: [] };
    const rows = this.db.prepare("select c.blob from cards c join members m on m.id = c.member_id where c.circle_id = ? and m.state = 'IN'").all(c.id) as { blob: Uint8Array }[];
    return { cards: sortByHash(rows.map((r) => Buffer.from(r.blob))).map((b) => b.toString("base64")) };
  }

  /** Seal or replace your piece. The tag and body sizes are fixed, so they say nothing about the content. */
  async postPiece(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "piece");
    const p = parse(s.payload);
    const tag = b64(p.tag, "tag"), body = b64(p.body, "body");
    if (tag.length !== TAG_BYTES) throw new UserError(`a tag is ${TAG_BYTES} bytes`);
    if (!BODY_SIZES.has(body.length)) throw new UserError("the body must be padded to a size bucket");
    const now = this.now();
    const blobId = storeBlob(this.db, this.cfg.blobDir, body);
    tx(this.db, () => {
      const cur = this.circle(cid);
      if (cur.state !== "MAKING" || now >= cur.seal_by) throw new UserError("sealing has closed", 409);
      if (m.state !== "IN" || m.role !== "member") throw new UserError("you're not in this circle", 403);
      this.db.prepare(
        `insert into pieces (circle_id, member_id, tag, body_blob_id, sealed_at) values (?, ?, ?, ?, ?)
         on conflict (circle_id, member_id) do update set tag = excluded.tag, body_blob_id = excluded.body_blob_id, sealed_at = excluded.sealed_at`,
      ).run(cur.id, m.id, tag, blobId, now);
    });
    return { ok: true, sealedAt: now };
  }

  /** All tags and their bodies' ids, ordered by tag hash. Bodies are public: nobody can open one before the opening. */
  pieces(cid: string) {
    const c = this.circle(cid);
    const rows = this.db.prepare("select p.tag, b.sha256 from pieces p join blobs b on b.id = p.body_blob_id where p.circle_id = ?")
      .all(c.id) as { tag: Uint8Array; sha256: string }[];
    const byTag = new Map(rows.map((r) => [Buffer.from(r.tag).toString("base64"), r.sha256]));
    return {
      pieces: sortByHash(rows.map((r) => Buffer.from(r.tag))).map((t) => {
        const tag = t.toString("base64");
        return { tag, body: byTag.get(tag)! };
      }),
    };
  }

  /** A piece's sealed body, by its SHA-256. Only bodies of this circle are served. */
  bodyPath(cid: string, sha: string): string {
    const c = this.circle(cid);
    // Pieces, backups made by volunteers, and live shelf items: all sealed, all public.
    const row = this.db.prepare(
      `select b.storage_path from blobs b where b.sha256 = ? and (
         b.id in (select body_blob_id from pieces where circle_id = ?)
         or b.id in (select volunteer_body_blob_id from waiting where circle_id = ?)
         or b.id in (select blob_id from shelf where circle_id = ? and removed_at is null))`,
    ).get(sha, c.id, c.id, c.id) as { storage_path: string } | undefined;
    if (!row) throw new UserError("no such piece", 404);
    return row.storage_path;
  }

  // ---------- the opening ----------

  /** After opens_at: the opening key's private half r, which every app checks against ρ in the record. */
  opening(cid: string) {
    const c = this.circle(cid);
    if (c.state !== "OPENED") throw new UserError("not open yet", 403);
    const backups = this.db.prepare(
      "select w.request_id, p.preimage from waiting w join pledges p on p.request_id = w.request_id where w.circle_id = ? and w.state = 'DELIVERED'",
    ).all(c.id) as { request_id: number; preimage: Hex }[];
    return {
      openingPrivate: c.opening_private_enc ? toHex(this.atRest.open(c.opening_private_enc)) : null, openingPublic: c.opening_public,
      backups: backups.map((b) => ({ requestId: b.request_id, preimage: b.preimage })),
    };
  }

  // ---------- views ----------

  /** The join page: what the circle is and what it asks, nothing secret. */
  publicView(code: string) {
    const c = this.db.prepare("select * from circles where code = ?").get(code) as CircleRow | undefined;
    if (!c) throw new UserError("no such circle", 404);
    const live = (this.db.prepare("select count(*) n from members where circle_id = ? and state = 'IN' and role = 'member'").get(c.id) as { n: number }).n;
    const host = this.db.prepare("select handle from members where id = ?").get(c.host_member_id) as { handle: string };
    return { cid: c.cid, name: c.name, template: c.template, settings: this.publicSettings(c), promiseAmount: c.promise_amount,
      joinBy: c.join_by, sealBy: c.seal_by, opensAt: c.opens_at, state: c.state, members: live, host: host.handle, draw: this.drawKind(c) };
  }

  /**
   * The circle page for a member who signs for it. In a letters circle only this gives the
   * writers' names; the person the letters are for signs too, and still gets only the counts.
   */
  async viewAs(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "view");
    return this.view(cid, m.id, m.role === "member");
  }

  /**
   * The circle page. With `member`, also that member's own promise. Anyone can read this, so in a
   * letters circle the writers are left out (a count only) until it opens with names shown.
   */
  view(cid: string, memberId?: number, asWriter = false) {
    const c = this.circle(cid);
    const settings = this.publicSettings(c);
    const hideWriters = settings.who === "one" && !asWriter && !(c.state === "OPENED" && settings.names === "reveal");
    const members = this.db.prepare("select * from members where circle_id = ? order by id").all(c.id) as unknown as MemberRow[];
    const sealed = new Set((this.db.prepare("select member_id from pieces where circle_id = ?").all(c.id) as { member_id: number }[]).map((r) => r.member_id));
    const pictures = new Map((this.db.prepare("select p.member_id, p.sha256 from pictures p join members m on m.id = p.member_id where m.circle_id = ?").all(c.id) as { member_id: number; sha256: string }[]).map((r) => [r.member_id, r.sha256]));
    const promise = memberId == null ? null : this.latestPromise(memberId, c.id);
    const after = c.after_circle_id == null ? null : (this.db.prepare("select cid from circles where id = ?").get(c.after_circle_id) as { cid: Hex }).cid;
    const live = members.filter((m) => m.state === "IN" || m.state === "PENDING");
    return {
      cid: c.cid, code: c.code, name: c.name, template: c.template, settings, state: c.state, after,
      // The host sees how many joined with a record, never from which circles (§4.10.6).
      withRecord: live.filter((m) => m.share_bps < FULL_SHARE).length,
      runsAgain: this.db.prepare("select 1 from next_rounds where circle_id = ?").get(c.id) != null,
      promiseAmount: c.promise_amount, joinBy: c.join_by, sealBy: c.seal_by, opensAt: c.opens_at, hostMemberId: c.host_member_id,
      draw: this.drawKind(c), drawAttempt: c.draw_attempt, locked: c.record != null, recordTxHash: c.record_tx_hash,
      // Letters have no draw to lock: writers seal against ρ from here (loops check it against the record).
      openingPublic: c.opening_public,
      chipIn: this.chipInView(c),
      onCall: (this.db.prepare("select d.handle from on_call o join deliverers d on d.id = o.deliverer_id where o.circle_id = ? order by d.handle").all(c.id) as { handle: string }[]).map((r) => r.handle),
      hidden: hideWriters ? {
        writers: live.filter((m) => m.role === "member" && m.state === "IN").length,
        sealed: live.filter((m) => m.role === "member" && sealed.has(m.id)).length,
      } : null,
      members: live.filter((m) => !hideWriters || m.role === "honoree").map((m) => ({
        id: m.id, handle: m.handle, role: m.role, state: m.state, ik: m.ik, ivk: m.ivk, sealed: sealed.has(m.id),
        birthday: m.birthday_blob ? Buffer.from(m.birthday_blob).toString("base64") : null,
        picture: pictures.get(m.id) ?? null,
      })),
      promise: promise ? {
        amount: promise.amount, state: promise.state, invoice: promise.hub_invoice, invoiceExpiresAt: promise.invoice_expires_at,
        holdExpiresAt: promise.hold_expires_at, reason: promise.release_reason,
      } : null,
    };
  }

  events(cid: string) {
    const c = this.circle(cid);
    return this.db.prepare("select from_state, to_state, cause, detail, at from events where entity = 'circle' and entity_id = ? order by id").all(c.id);
  }

  // ---------- used by the driver ----------

  /** Sign-ups closed: start the draw, or go straight to making for a letters circle. */
  async closeSignups(c: CircleRow) {
    const settings = this.settingsOf(c);
    const now = this.now();
    if (settings.who === "one") {
      tx(this.db, () => {
        this.dropPending(c.id, now);
        const ins = this.db.prepare("select role, count(*) n from members where circle_id = ? and state = 'IN' group by role").all(c.id) as { role: string; n: number }[];
        const writers = ins.find((r) => r.role === "member")?.n ?? 0, honoree = ins.find((r) => r.role === "honoree")?.n ?? 0;
        if (writers < 1 || honoree !== 1 || !this.hostIn(c)) return this.cancelFrom(c, honoree !== 1 ? "honoree_missing" : "too_few");
        moveCircle(this.db, c.id, "OPEN", "MAKING", "scheduler", { writers });
      });
      // Letters are sealed to the honoree's identity key and the opening key, made now.
      if (this.circle(c.cid).state === "MAKING") await this.makeOpeningKey(c);
      return;
    }
    tx(this.db, () => {
      this.dropPending(c.id, now);
      const n = this.drawMembers(c).length;
      if (n < MIN_LOOP || !this.hostIn(c)) return this.cancelFrom(c, !this.hostIn(c) ? "host_missing" : "too_few");
      moveCircle(this.db, c.id, "OPEN", "DRAWING", "scheduler", { members: n }, {
        shufflers: this.hat.row(c.id) ? null : JSON.stringify(this.shufflerOrder(c)), draw_attempt: 0, draw_started_at: now,
      });
    });
  }

  /**
   * Member ids that shuffle, in peel order: the host first, then by SHA-256(domain ‖ cid ‖ IK)
   * (the same order as pickShufflers in the crypto package, computed synchronously here so a
   * redraw can pick again inside its transaction).
   */
  private shufflerOrder(c: CircleRow): number[] {
    const rank = (ik: Hex) => createHash("sha256").update(CIRCLE_DOMAIN.shuffler).update(fromHex(c.cid, 16)).update(fromHex(ik, 32)).digest("hex");
    const others = this.drawMembers(c).filter((m) => m.id !== c.host_member_id).map((m) => ({ id: m.id, rank: rank(m.ik) }));
    others.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    return [c.host_member_id!, ...others.slice(0, Math.min(others.length + 1, MAX_SHUFFLERS) - 1).map((o) => o.id)];
  }

  /** The draw ran out of time: drop whoever held it up, then draw again. */
  drawTimedOut(c: CircleRow) {
    const now = this.now();
    tx(this.db, () => {
      const cur = this.circle(c.cid);
      if (cur.state !== "DRAWING" || cur.record) return;
      const members = this.drawMembers(cur).map((m) => m.id);
      const shufflers = this.shufflerIds(cur);
      const has = (sql: string) => new Set((this.db.prepare(sql).all(cur.id, cur.draw_attempt) as { member_id: number }[]).map((r) => r.member_id));
      const onions = has("select member_id from onions where circle_id = ? and attempt = ?");
      let late: number[];
      if (onions.size < members.length) late = members.filter((id) => !onions.has(id));
      else {
        const done = (this.db.prepare("select count(*) n from rounds where circle_id = ? and attempt = ?").get(cur.id, cur.draw_attempt) as { n: number }).n;
        if (done < shufflers.length) late = [shufflers[done]];
        else {
          const gos = has("select member_id from gos where circle_id = ? and attempt = ?");
          late = members.filter((id) => !gos.has(id));
        }
      }
      // The host can't be dropped: their circle ends instead.
      if (late.includes(cur.host_member_id!)) return this.cancelFrom(cur, "host_timed_out");
      for (const id of late) this.dropMember(id, "REMOVED", "draw_timeout", now);
      this.redraw(this.circle(c.cid), { reason: "timeout", removed: late });
    });
  }

  /** Write the locked record to CKB, then the circle moves on to making. */
  /**
   * One step of locking the hat: write the record if no transaction is known, otherwise follow it.
   * Making starts only once the record is committed; a lost transaction is written again, and the
   * writer finds a record already on chain before sending, so a retry never writes it twice.
   */
  async lockHat(c: CircleRow, hat: HatWriter): Promise<HatStatus | "sent"> {
    if (!c.record_tx_hash) {
      const txHash = await hat.write(c.record!);
      tx(this.db, () => {
        const cur = this.circle(c.cid);
        if (cur.state !== "DRAWING" || cur.record !== c.record || cur.record_tx_hash) return;
        this.db.prepare("update circles set record_tx_hash = ? where id = ?").run(txHash, c.id);
        noteCircle(this.db, c.id, "DRAWING", "scheduler", { record: c.record, sent: txHash });
      });
      return "sent";
    }
    const status = await hat.status(c.record_tx_hash);
    tx(this.db, () => {
      const cur = this.circle(c.cid);
      if (cur.state !== "DRAWING" || cur.record_tx_hash !== c.record_tx_hash) return;
      if (status === "committed")
        moveCircle(this.db, c.id, "DRAWING", "MAKING", "scheduler", { record: c.record, txHash: c.record_tx_hash });
      else if (status === "gone") {
        this.db.prepare("update circles set record_tx_hash = null where id = ?").run(c.id);
        noteCircle(this.db, c.id, "DRAWING", "scheduler", { record: c.record, gone: c.record_tx_hash });
      }
    });
    return status;
  }

  /**
   * Sealing closed. P1, in one transaction: a promise is kept only if its member has no piece.
   * Returns the members who missed.
   */
  closeSealing(c: CircleRow): number[] {
    const settings = this.settingsOf(c);
    const released: number[] = [];
    const out = tx(this.db, () => {
      const cur = this.circle(c.cid);
      if (cur.state !== "MAKING") return [];
      const makers = this.db.prepare("select id from members where circle_id = ? and state = 'IN' and role = 'member'").all(cur.id) as { id: number }[];
      const sealed = new Set((this.db.prepare("select member_id from pieces where circle_id = ?").all(cur.id) as { member_id: number }[]).map((r) => r.member_id));
      const missed = makers.filter((m) => !sealed.has(m.id)).map((m) => m.id);
      for (const m of makers) {
        const pr = this.latestPromise(m.id);
        if (!pr || pr.state !== "HELD") continue;
        if (sealed.has(m.id)) movePromise(this.db, pr.id, "HELD", "RETURNING", "scheduler", undefined, { release_reason: "sealed", next_check_at: 0 });
        else movePromise(this.db, pr.id, "HELD", "KEEPING", "scheduler", undefined, { release_reason: "missed", next_check_at: 0 });
      }
      const backup = missed.length > 0 && settings.miss === "backup" && settings.who === "loop";
      moveCircle(this.db, cur.id, "MAKING", backup ? "BACKUP" : "WAITING", "scheduler", { missed: missed.length });
      // Chip in closes with sealing: a pool still short of its goal gives every pledge back.
      const pool = this.db.prepare("select * from requests where circle_id = ? and state = 'COLLECTING'").get(cur.id) as unknown as RequestRow | undefined;
      if (pool) released.push(...closePool(this.db, pool, "GOAL_MISSED", "goal_missed", "scheduler", this.now()));
      return missed;
    });
    for (const id of released) this.requests?.onChange(id);
    return out;
  }

  /** An hour before the opening: a notice nobody took is now owed to the person waiting. */
  backupsClosed(c: CircleRow) {
    tx(this.db, () => {
      moveCircle(this.db, c.id, "BACKUP", "WAITING", "scheduler");
      // An unpaid notice nobody made has nothing to pay out.
      this.db.prepare("update waiting set state = case when promise_id is null then 'UNMADE' else 'OWED' end where circle_id = ? and state = 'WAITING'").run(c.id);
    });
  }

  opened(c: CircleRow) {
    moveCircle(this.db, c.id, "WAITING", "OPENED", "scheduler");
  }


  // ---------- a new promise link ----------

  /**
   * A member whose promise link lapsed, or whose payment failed or came back, before sign-ups close
   * gets a new one. A link nobody has paid is cancelled first, so a late payment on it bounces back.
   */
  async renewPromise(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "promise");
    const now = this.now();
    if (c.state !== "OPEN" || now >= c.join_by) throw new UserError("sign-ups for this circle have closed", 409);
    if (m.state !== "PENDING") throw new UserError("you're already in", 409);
    let last = this.latestPromise(m.id);
    if (last?.state === "AWAITING_PAYMENT") {
      if ((await this.fiber.getInvoice(last.payment_hash))?.status !== "Received") {
        // A failed cancel is caught by the check below: the link may have been cancelled or paid just now.
        await this.fiber.cancelInvoice(last.payment_hash).catch(() => {});
        const status = (await this.fiber.getInvoice(last.payment_hash))?.status ?? null;
        last = this.latestPromise(m.id)!;
        if (last.state === "AWAITING_PAYMENT" && (status === "Cancelled" || status === "Expired" || status === null))
          movePromise(this.db, last.id, "AWAITING_PAYMENT", "ABANDONED", "api", { renewed: true });
        last = this.latestPromise(m.id)!;
      }
    }
    if (last && !["ABANDONED", "RETURNED"].includes(last.state)) throw new UserError("your payment is on its way; give it a moment", 409);
    return this.promiseFor(c.id, m.id, shareOf(BigInt(c.promise_amount), m.share_bps), c.seal_by, now);
  }

  /** What only this member should see: their promise and whether they're waiting for a backup. */
  async mine(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "mine");
    const w = this.db.prepare("select * from waiting where member_id = ?").get(m.id) as WaitingRow | undefined;
    return {
      memberId: m.id, state: m.state, promise: this.view(cid, m.id).promise,
      waiting: w ? {
        id: w.id, state: w.state, requestId: w.request_id, backupKey: w.backup_key, payout: this.circlePayout(w.id),
        amount: this.noticeAmount(w).toString(), unpaid: w.promise_id == null,
      } : null,
    };
  }

  // ---------- backups (§4.8) ----------

  /**
   * A member whose piece didn't come posts a waiting notice. They prove it by revealing their
   * draw key: the hub checks it is in the locked list and that no sealed piece opens for it.
   * The hub learns this one member's seat (a disclosed leak, deliverables/29 §3).
   */
  async postWaiting(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "waiting");
    const p = parse(s.payload);
    if (this.hat.row(c.id)) throw new UserError("in this circle the notice goes up by itself", 409);
    if (c.state !== "BACKUP") throw new UserError("backups are asked for after sealing closes, before the opening", 409);
    if (m.state !== "IN" || m.role !== "member") throw new UserError("you're not in this circle", 403);
    if (!KEY.test(p.drawPrivate ?? "") || !KEY.test(p.backupKey ?? "") || !KEY.test(p.reviewKey ?? "")) throw new UserError("drawPrivate, backupKey and reviewKey are required");
    const card = b64(p.card, "card");
    if (card.length !== WAITING_CARD_BYTES) throw new UserError(`a waiting card is ${WAITING_CARD_BYTES} bytes`);
    const drawKey = await publicFromPrivate(p.drawPrivate);
    if (!this.lockView(cid).finalList!.includes(drawKey)) throw new UserError("that draw key isn't in this circle's draw", 403);
    const tags = (this.db.prepare("select tag from pieces where circle_id = ?").all(c.id) as { tag: Uint8Array }[]).map((r) => new Uint8Array(r.tag));
    if ((await findMyTags({ publicKey: drawKey, privateKey: p.drawPrivate }, tags, c.cid)).length)
      throw new UserError("a piece was sealed for you; it opens at the opening", 409);
    const id = tx(this.db, () => {
      if (this.circle(cid).state !== "BACKUP") throw new UserError("backups have closed", 409);
      if (this.db.prepare("select 1 from waiting where member_id = ? or (circle_id = ? and draw_key = ?)").get(m.id, c.id, drawKey))
        throw new UserError("you've already asked for a backup", 409);
      // The kept promise that pays for this backup, or the person waiting if nobody makes it.
      const funds = this.db.prepare(
        "select id from promises where circle_id = ? and state = 'KEPT' and id not in (select promise_id from waiting where promise_id is not null) order by id limit 1",
      ).get(c.id) as { id: number } | undefined;
      if (!funds) {
        // Settling a missed promise takes a moment after sealing closes: say so, and the device asks again.
        const keeping = this.db.prepare("select 1 from promises where circle_id = ? and state = 'KEEPING'").get(c.id);
        if (keeping) throw new UserError("the missed promise is still being kept; ask again shortly", 503);
        // §4.10.6: someone who put down no promise missed. The notice still goes up, unpaid, for a volunteer.
        if (!this.unpaidMissLeft(c)) throw new UserError("there's no missed promise to pay for a backup", 409);
      }
      try {
        const r = this.db.prepare(
          `insert into waiting (circle_id, member_id, draw_key, card, backup_key, review_key, promise_id, state, created_at)
           values (?, ?, ?, ?, ?, ?, ?, 'WAITING', ?)`,
        ).run(c.id, m.id, drawKey, card, p.backupKey, p.reviewKey, funds?.id ?? null, this.now());
        noteCircle(this.db, c.id, "BACKUP", "api", { waiting: Number(r.lastInsertRowid), unpaid: funds ? undefined : true });
        return { id: Number(r.lastInsertRowid), unpaid: !funds };
      } catch (e) {
        if (/UNIQUE/.test(String(e))) throw new UserError("you've already asked for a backup", 409);
        throw e;
      }
    });
    return { waitingId: id.id, unpaid: id.unpaid };
  }

  /**
   * Waiting notices with no names: the card (sealed under the circle key) and what a maker is
   * paid for each. An unpaid notice also carries its backup key, which a volunteer seals to,
   * and once made, the volunteer's sealed piece.
   */
  waitingList(cid: string) {
    const c = this.circle(cid);
    const rows = this.db.prepare("select * from waiting where circle_id = ? order by id").all(c.id) as unknown as WaitingRow[];
    // After a join-time draw the key is the seat's, which the circle knows already: it's how the person waiting finds their notice.
    const bySeat = this.hat.row(c.id) != null;
    return {
      state: c.state,
      waiting: rows.map((w) => ({
        id: w.id, state: w.state, card: Buffer.from(w.card).toString("base64"), requestId: w.request_id,
        amount: this.noticeAmount(w).toString(), unpaid: w.promise_id == null,
        ...(w.promise_id == null || bySeat ? { backupKey: w.backup_key } : {}),
        ...(w.promise_id == null ? { piece: this.volunteerPiece(w) } : {}),
      })),
    };
  }

  /**
   * An unpaid notice is made by a volunteer: someone allowed to take a backup (§2.5) seals it as a
   * piece to the notice's backup key and the opening key. Nobody is paid; it opens at the opening.
   */
  async volunteer(cid: string, waitingId: number, s: Signed & { makerSig?: string }) {
    const c = this.circle(cid);
    const p = parse(s.payload);
    if (p.waitingId !== waitingId) throw new UserError("the payload names another notice");
    const w = this.db.prepare("select * from waiting where id = ? and circle_id = ?").get(waitingId, c.id) as WaitingRow | undefined;
    if (!w) throw new UserError("no such notice", 404);
    let memberId: number | null = null, delivererId: number | null = null;
    if (s.member != null) {
      memberId = (await this.backupMember(c, s, w, "volunteer")).id;
    } else {
      const d = this.db.prepare("select id, signing_public_key from deliverers where id = ?").get(Number(p.delivererId)) as { id: number; signing_public_key: Hex } | undefined;
      if (!d) throw new UserError("maker not found", 404);
      await this.checkSignedBy(s, c.cid, "volunteer", d.signing_public_key, s.makerSig);
      if (!this.db.prepare("select 1 from on_call where circle_id = ? and deliverer_id = ?").get(c.id, d.id)) throw new UserError("you're not on call for this circle", 403);
      delivererId = d.id;
    }
    if (w.promise_id != null) throw new UserError("this notice is paid: take it as a backup", 409);
    const tag = b64(p.tag, "tag"), body = b64(p.body, "body");
    if (tag.length !== TAG_BYTES) throw new UserError(`a tag is ${TAG_BYTES} bytes`);
    if (!BODY_SIZES.has(body.length)) throw new UserError("the body must be padded to a size bucket");
    const blobId = storeBlob(this.db, this.cfg.blobDir, body);
    tx(this.db, () => {
      const cur = this.circle(cid);
      const fresh = this.db.prepare("select state from waiting where id = ?").get(w.id) as { state: string };
      if (cur.state !== "BACKUP" || fresh.state !== "WAITING") throw new UserError("this backup is no longer open", 409);
      this.db.prepare(
        "update waiting set state = 'DELIVERED', volunteer_member_id = ?, volunteer_deliverer_id = ?, volunteer_tag = ?, volunteer_body_blob_id = ? where id = ?",
      ).run(memberId, delivererId, tag, blobId, w.id);
      noteCircle(this.db, cur.id, "BACKUP", "api", { volunteered: w.id });
    });
    return { ok: true };
  }

  /**
   * A maker takes a backup. It becomes a single request in the pay-on-delivery engine, paid by
   * the hub from the kept promise. Allowed: members whose piece is sealed, the host, and makers
   * on call (D3). The maker's deliverer key also signs, so nobody is signed up without consent.
   */
  async take(cid: string, waitingId: number, s: Signed & { makerSig?: string }) {
    if (!this.requests) throw new UserError("backups aren't available on this hub", 501);
    const c = this.circle(cid);
    const p = parse(s.payload);
    if (p.waitingId !== waitingId) throw new UserError("the payload names another notice");
    const d = this.db.prepare("select id, signing_public_key from deliverers where id = ?").get(Number(p.delivererId)) as { id: number; signing_public_key: Hex } | undefined;
    if (!d) throw new UserError("maker not found", 404);
    await this.checkSignedBy(s, c.cid, "take", d.signing_public_key, s.makerSig);
    const w = this.db.prepare("select * from waiting where id = ? and circle_id = ?").get(waitingId, c.id) as WaitingRow | undefined;
    if (!w) throw new UserError("no such notice", 404);
    if (w.promise_id == null) throw new UserError("this notice is unpaid: it's made by a volunteer", 409);
    if (s.member != null) {
      await this.backupMember(c, s, w, "take");
    } else if (!this.db.prepare("select 1 from on_call where circle_id = ? and deliverer_id = ?").get(c.id, d.id)) {
      throw new UserError("you're not on call for this circle", 403);
    }
    const now = this.now();
    return tx(this.db, () => {
      const cur = this.circle(cid);
      const fresh = this.db.prepare("select state from waiting where id = ?").get(w.id) as { state: string };
      if (cur.state !== "BACKUP" || fresh.state !== "WAITING") throw new UserError("this backup is no longer open", 409);
      const pr = this.db.prepare("select * from promises where id = ?").get(w.promise_id!) as unknown as PromiseRow;
      const r = this.requests!.createBackup({
        delivererId: d.id, buyerPublicKey: w.backup_key, reviewPublicKey: w.review_key, amount: BigInt(pr.amount), payBy: cur.opens_at - HOUR,
      }, now);
      movePromise(this.db, pr.id, "KEPT", "PAYING_ON", "api", { backup: r.requestId }, { paid_on_to: `backup:${r.requestId}`, next_check_at: 0 });
      this.db.prepare("update waiting set state = 'TAKEN', request_id = ? where id = ?").run(r.requestId, w.id);
      noteCircle(this.db, cur.id, "BACKUP", "api", { taken: w.id, request: r.requestId });
      return { requestId: r.requestId, slot: r.slot, paymentHash: r.paymentHash, deliveryDeadline: r.deliveryDeadline, backupKey: w.backup_key };
    });
  }

  /** The backup request ended: paid → the promise is paid on; released → the notice is open again, or owed. */
  backupEnded(pr: PromiseRow) {
    const requestId = Number(pr.paid_on_to!.slice("backup:".length));
    const pledge = this.db.prepare("select state from pledges where request_id = ?").get(requestId) as { state: string };
    if (pledge.state !== "SETTLED" && pledge.state !== "RELEASED") return false;
    tx(this.db, () => {
      const w = this.db.prepare("select * from waiting where promise_id = ?").get(pr.id) as unknown as WaitingRow;
      const c = this.db.prepare("select * from circles where id = ?").get(pr.circle_id) as unknown as CircleRow;
      if (pledge.state === "SETTLED") {
        movePromise(this.db, pr.id, "PAYING_ON", "PAID_ON", "poller", { backup: requestId });
        this.db.prepare("update waiting set state = 'DELIVERED' where id = ?").run(w.id);
        return;
      }
      movePromise(this.db, pr.id, "PAYING_ON", "KEPT", "poller", { backup_released: requestId }, { paid_on_to: null });
      this.db.prepare("update waiting set state = ?, request_id = null where id = ?").run(c.state === "BACKUP" ? "WAITING" : "OWED", w.id);
    });
    return true;
  }

  /** The person waiting, once the backup deadline passed with no backup made: their invoice for the kept promise. */
  async waitingPayout(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "waiting-payout");
    const w = this.db.prepare("select * from waiting where member_id = ?").get(m.id) as WaitingRow | undefined;
    if (!w || w.circle_id !== c.id) throw new UserError("you're not waiting for a backup", 404);
    if (w.promise_id == null) throw new UserError("this notice was unpaid: there's nothing to pay out", 409);
    if (w.state !== "OWED") throw new UserError(w.state === "PAYING" || w.state === "PAID" ? "already being paid" : "not owed yet", 409);
    const amount = this.noticeAmount(w);
    const invoice = await this.checkInvoice(parse(s.payload).invoice, amount);
    return tx(this.db, () => {
      const fresh = this.db.prepare("select state from waiting where id = ?").get(w.id) as { state: string };
      if (fresh.state !== "OWED") throw new UserError("already being paid", 409);
      const id = this.insertPayout(c.id, "waiting", w.id, invoice, amount);
      movePromise(this.db, w.promise_id, "KEPT", "PAYING_ON", "api", { payout: id }, { paid_on_to: `payout:${id}` });
      this.db.prepare("update waiting set state = 'PAYING' where id = ?").run(w.id);
      return { payoutId: id, amount: amount.toString() };
    });
  }

  /** A member names the wallet they're paid into. */
  async nameWallet(cid: string, s: Signed): Promise<{ memberId: number; pubkey: unknown }> {
    const m = await this.signer(this.circle(cid), s, "wallet");
    return { memberId: m.id, pubkey: parse(s.payload).pubkey };
  }

  /** What the hub would pay this member now, one amount per payment: a kept promise they're owed, or the pot they keep. */
  owedTo(memberId: number): bigint[] {
    const w = this.db.prepare("select * from waiting where member_id = ? and state = 'OWED' and promise_id is not null").get(memberId) as WaitingRow | undefined;
    const c = this.db.prepare("select * from circles where host_member_id = ? and state = 'OPENED'").get(memberId) as CircleRow | undefined;
    const pot = c && this.settingsOf(c).miss === "pot" ? BigInt(this.potView(c.cid).amount) : 0n;
    return [...(w ? [this.noticeAmount(w)] : []), ...(pot > 0n ? [pot] : [])];
  }

  /** What the pot holds now (every kept promise, whole), and its payout once asked for. Amounts only, no names. */
  potView(cid: string) {
    const c = this.circle(cid);
    const kept = this.db.prepare("select amount from promises where circle_id = ? and state = 'KEPT'").all(c.id) as { amount: string }[];
    const po = this.db.prepare("select state, amount from payouts where circle_id = ? and kind = 'pot' order by id desc limit 1").get(c.id) as
      { state: string; amount: string } | undefined;
    return { amount: kept.reduce((n, k) => n + BigInt(k.amount), 0n).toString(), kept: kept.length, payout: po ?? null };
  }

  /** Pot rule: after the opening, the host's invoice for every kept promise, whole. */
  async setPot(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "pot");
    if (m.id !== c.host_member_id) throw new UserError("only the host keeps the pot", 403);
    if (this.settingsOf(c).miss !== "pot") throw new UserError("this circle has no pot", 409);
    if (c.state !== "OPENED") throw new UserError("the pot is paid after the opening", 409);
    const kept = this.db.prepare("select id, amount from promises where circle_id = ? and state = 'KEPT'").all(c.id) as { id: number; amount: string }[];
    if (!kept.length) throw new UserError("the pot is empty", 409);
    const amount = kept.reduce((n, k) => n + BigInt(k.amount), 0n);
    const invoice = await this.checkInvoice(parse(s.payload).invoice, amount);
    return tx(this.db, () => {
      const id = this.insertPayout(c.id, "pot", null, invoice, amount);
      for (const k of kept) movePromise(this.db, k.id, "KEPT", "PAYING_ON", "api", { payout: id }, { paid_on_to: `payout:${id}` });
      this.db.prepare("update circles set pot_invoice = ? where id = ?").run(invoice.address, c.id);
      return { payoutId: id, amount: amount.toString() };
    });
  }

  /** A payout ended: paid → its promises are paid on; failed → they're kept again, and a person waiting is owed again. */
  payoutEnded(payoutId: number, paid: boolean, detail: unknown) {
    tx(this.db, () => {
      const po = this.db.prepare("select * from payouts where id = ?").get(payoutId) as unknown as PayoutRow;
      this.db.prepare("update payouts set state = ? where id = ?").run(paid ? "PAID" : "FAILED", po.id);
      const linked = this.db.prepare("select id from promises where paid_on_to = ? and state = 'PAYING_ON'").all(`payout:${po.id}`) as { id: number }[];
      for (const p of linked) {
        if (paid) movePromise(this.db, p.id, "PAYING_ON", "PAID_ON", "poller", detail);
        else movePromise(this.db, p.id, "PAYING_ON", "KEPT", "poller", detail, { paid_on_to: null });
      }
      if (po.waiting_id) this.db.prepare("update waiting set state = ? where id = ?").run(paid ? "PAID" : "OWED", po.waiting_id);
      if (po.kind === "pot" && !paid) this.db.prepare("update circles set pot_invoice = null where id = ?").run(po.circle_id);
    });
  }

  // ---------- makers on call (§4.9.5) ----------

  /** The host adds a maker by handle, with the circle key sealed to that maker's key. */
  async addOnCall(cid: string, s: Signed) {
    return this.hostAction(cid, s, "on-call", (c) => {
      const p = parse(s.payload);
      if (this.settingsOf(c).miss !== "backup") throw new UserError("makers on call need the backup rule", 409);
      if (["OPENED", "CANCELLED", "WAITING"].includes(c.state)) throw new UserError("too late to add makers", 409);
      const d = this.db.prepare("select id from deliverers where handle = ?").get(String(p.handle ?? "")) as { id: number } | undefined;
      if (!d) throw new UserError("maker not found", 404);
      if (!this.db.prepare("select 1 from offers where deliverer_id = ? and active = 1").get(d.id)) throw new UserError("that maker has no offer", 409);
      const key = b64(p.sealedKey, "sealedKey");
      if (key.length !== SEALED_CIRCLE_KEY_BYTES) throw new UserError(`sealedKey is ${SEALED_CIRCLE_KEY_BYTES} bytes`);
      this.db.prepare("insert into on_call (circle_id, deliverer_id, sealed_key) values (?, ?, ?) on conflict do update set sealed_key = excluded.sealed_key")
        .run(c.id, d.id, key);
    });
  }

  async removeOnCall(cid: string, s: Signed) {
    return this.hostAction(cid, s, "on-call-remove", (c) => {
      const handle = String(parse(s.payload).handle ?? "");
      const r = this.db.prepare("delete from on_call where circle_id = ? and deliverer_id = (select id from deliverers where handle = ?)").run(c.id, handle);
      if (r.changes !== 1) throw new UserError("that maker isn't on call here", 404);
    });
  }

  /** For a maker's inbox: circles they're on call for, the circle key sealed to them, and open notices. Never the members. */
  onCallFor(delivererId: number) {
    const rows = this.db.prepare(
      "select c.*, o.sealed_key from on_call o join circles c on c.id = o.circle_id where o.deliverer_id = ? and c.state in ('OPEN', 'DRAWING', 'MAKING', 'BACKUP')",
    ).all(delivererId) as unknown as (CircleRow & { sealed_key: Uint8Array })[];
    return rows.map((c) => ({
      cid: c.cid, name: c.name, state: c.state, sealBy: c.seal_by, opensAt: c.opens_at, sealedKey: Buffer.from(c.sealed_key).toString("base64"),
      ...this.waitingList(c.cid),
    }));
  }

  // ---------- chip in for a group gift (§4.9.3) ----------

  /**
   * The host turns on chip in: a hidden pool on a maker's pooled offer, with a note sealed under
   * the circle key. Funding closes when sealing closes, or earlier if the maker needs the time; the
   * gift is due an hour before the opening.
   */
  async startChipIn(cid: string, s: Signed) {
    if (!this.requests) throw new UserError("chip in isn't available on this hub", 501);
    let out: { requestId: number } | null = null;
    await this.hostAction(cid, s, "chip-in", (c) => {
      const p = parse(s.payload);
      if (this.settingsOf(c).who !== "one") throw new UserError("chip in is for letters circles", 409);
      if (!["OPEN", "DRAWING", "MAKING"].includes(c.state)) throw new UserError("chip in must start before sealing closes", 409);
      if (this.db.prepare("select 1 from requests where circle_id = ? and state not in ('GOAL_MISSED', 'RELEASED', 'ABANDONED')").get(c.id))
        throw new UserError("this circle already has a chip in", 409);
      const d = this.db.prepare("select id from deliverers where handle = ?").get(String(p.maker ?? "")) as { id: number } | undefined;
      if (!d) throw new UserError("maker not found", 404);
      const offer = this.db.prepare("select deliverer_id from offers where id = ? and active = 1").get(Number(p.offerId)) as { deliverer_id: number } | undefined;
      if (!offer || offer.deliverer_id !== d.id) throw new UserError("that maker has no such offer", 404);
      const r = this.requests!.createCirclePool({
        circleId: c.id, offerId: Number(p.offerId), note: String(p.note ?? ""), makerNote: String(p.makerNote ?? ""), goal: p.goal == null ? undefined : String(p.goal),
        fundingDeadline: c.seal_by, dueBy: c.opens_at - HOUR,
      }, this.now());
      noteCircle(this.db, c.id, c.state, "api", { chipIn: r.requestId });
      out = { requestId: r.requestId };
    });
    return out!;
  }

  /** The circle's live chip in, if any: the pool's id and its maker. Amounts are on the pool itself. */
  private chipInView(c: CircleRow) {
    const r = this.db.prepare(
      "select r.id, r.state, d.handle from requests r join deliverers d on d.id = r.deliverer_id where r.circle_id = ? order by r.id desc limit 1",
    ).get(c.id) as { id: number; state: string; handle: string } | undefined;
    return r ? { requestId: r.id, maker: r.handle, state: r.state } : null;
  }

  // ---------- proof you showed up (§4.9.6) ----------

  /** After sealing closes: the hub's signed statement that this member sealed on time. */
  async showedUp(cid: string, s: Signed): Promise<ShowedUp> {
    if (!this.hubKey) throw new UserError("this hub doesn't sign statements", 501);
    const c = this.circle(cid);
    const m = await this.signer(c, s, "showed-up");
    if (!["BACKUP", "WAITING", "OPENED"].includes(c.state)) throw new UserError("statements are ready once sealing closes", 409);
    const piece = this.db.prepare("select sealed_at from pieces where circle_id = ? and member_id = ?").get(c.id, m.id) as { sealed_at: number } | undefined;
    if (!piece || piece.sealed_at >= c.seal_by) throw new UserError("no piece of yours was sealed in time", 404);
    const f = { circleId: c.cid, ik: m.ik, handle: m.handle, sealedAt: piece.sealed_at, record: c.record ?? ZERO_RECORD };
    return { version: 1, ...f, hubPublicKey: this.hubKey.publicKey, signature: await sign(this.hubKey, showedUpMessage(f)) };
  }

  // ---------- after the opening (§4.10) ----------

  /**
   * Put a piece you received on the shelf, sealed again under the circle key. The hub checks the
   * size (a piece bucket, at most the circle's largest; exactly that in names-never circles) and
   * that you shelve no more than you received. It can't see which piece it is.
   */
  async postShelf(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "shelf");
    if (c.state !== "OPENED") throw new UserError("the shelf opens after the opening", 409);
    if (m.state !== "IN") throw new UserError("you're not in this circle", 403);
    const item = b64(parse(s.payload).item, "item");
    const max = this.shelfBucket(c);
    if (!BODY_SIZES.has(item.length) || item.length > max) throw new UserError(`a shelf item is padded to a piece size, at most ${max} bytes`);
    if (this.settingsOf(c).names === "never" && item.length !== max) throw new UserError(`in this circle a shelf item is padded to ${max} bytes`);
    const blobId = storeBlob(this.db, this.cfg.blobDir, item);
    const now = this.now();
    const id = tx(this.db, () => {
      const live = this.db.prepare("select count(*) n from shelf where circle_id = ? and member_id = ? and removed_at is null").get(c.id, m.id) as { n: number };
      if (live.n >= this.piecesReceived(c, m)) throw new UserError("you've shelved everything you received", 409);
      const r = this.db.prepare("insert into shelf (circle_id, member_id, blob_id, size_bucket, posted_at) values (?, ?, ?, ?, ?)").run(c.id, m.id, blobId, item.length, now);
      return Number(r.lastInsertRowid);
    });
    return { id };
  }

  /** The shelf: live items' bodies by SHA-256 (served with the pieces), and the size names-never items pad to. No names. */
  shelf(cid: string) {
    const c = this.circle(cid);
    const rows = this.db.prepare(
      "select s.id, s.posted_at, b.sha256 from shelf s join blobs b on b.id = s.blob_id where s.circle_id = ? and s.removed_at is null order by s.id",
    ).all(c.id) as { id: number; posted_at: number; sha256: string }[];
    return { bucket: this.shelfBucket(c), items: rows.map((r) => ({ id: r.id, body: r.sha256, postedAt: r.posted_at })) };
  }

  /** Take your own item down. */
  async removeShelf(cid: string, id: number, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "shelf-remove");
    if (parse(s.payload).id !== id) throw new UserError("the payload names another item");
    const r = this.db.prepare("update shelf set removed_at = ? where id = ? and circle_id = ? and member_id = ? and removed_at is null").run(this.now(), id, c.id, m.id);
    if (r.changes !== 1) throw new UserError("that isn't one of your shelf items", 404);
    return { ok: true };
  }

  /**
   * A thank-you note, padded to 2 KB and sealed to the giver (key-private). The hub learns that a
   * member said thank you, never to whom. A note to a backup maker names the backup request and
   * goes to that maker's inbox; the hub already knows that pair (D7).
   */
  async postNote(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "note");
    if (c.state !== "OPENED") throw new UserError("thank-you notes are sent after the opening", 409);
    if (m.state !== "IN") throw new UserError("you're not in this circle", 403);
    const p = parse(s.payload);
    const note = b64(p.note, "note");
    if (note.length !== SEALED_NOTE_BYTES) throw new UserError(`a sealed note is ${SEALED_NOTE_BYTES} bytes`);
    const requestId = p.requestId == null ? null : Number(p.requestId);
    if (requestId != null && !this.db.prepare("select 1 from waiting where member_id = ? and request_id = ? and state = 'DELIVERED'").get(m.id, requestId))
      throw new UserError("that isn't a backup made for you", 403);
    const now = this.now();
    tx(this.db, () => {
      const sent = this.db.prepare("select count(*) n from notes where circle_id = ? and member_id = ?").get(c.id, m.id) as { n: number };
      if (sent.n >= this.piecesReceived(c, m)) throw new UserError("one thank-you per piece received", 409);
      this.db.prepare("insert into notes (circle_id, member_id, request_id, blob, posted_at) values (?, ?, ?, ?, ?)").run(c.id, m.id, requestId, note, now);
    });
    return { ok: true };
  }

  /** The circle's notes, ordered by hash so nothing says who sent which. Every giver trial-opens them all. */
  notes(cid: string) {
    const c = this.circle(cid);
    const rows = this.db.prepare("select blob from notes where circle_id = ? and request_id is null").all(c.id) as { blob: Uint8Array }[];
    return { notes: sortByHash(rows.map((r) => Buffer.from(r.blob))).map((b) => b.toString("base64")) };
  }

  /** A backup maker's inbox for one backup: the notes sealed to their key, and the circle they're from. */
  thanksFor(requestId: number) {
    const w = this.db.prepare("select circle_id from waiting where request_id = ?").get(requestId) as { circle_id: number } | undefined;
    if (!w) throw new UserError("no backup with that request", 404);
    const c = this.db.prepare("select cid from circles where id = ?").get(w.circle_id) as { cid: Hex };
    const rows = this.db.prepare("select blob from notes where request_id = ? order by id").all(requestId) as { blob: Uint8Array }[];
    return { cid: c.cid, notes: rows.map((r) => Buffer.from(r.blob).toString("base64")) };
  }

  /**
   * Run it again: the host links a new round (created with `after` naming this circle) and posts
   * its code and circle key, sealed under this circle's key. Nobody is carried over.
   */
  async postNext(cid: string, s: Signed) {
    return this.hostAction(cid, s, "next", (c) => {
      const p = parse(s.payload);
      if (c.state !== "OPENED") throw new UserError("a circle runs again after its opening", 409);
      const notice = b64(p.notice, "notice");
      if (notice.length !== SEALED_NEXT_NOTICE_BYTES) throw new UserError(`a next-round notice is ${SEALED_NEXT_NOTICE_BYTES} bytes`);
      const child = this.circle(String(p.child ?? ""));
      if (child.after_circle_id !== c.id) throw new UserError("the new round must be made after this circle", 409);
      if (child.state !== "OPEN") throw new UserError("the new round's sign-ups have closed", 409);
      if (child.template !== c.template || this.settingsOf(child).who !== this.settingsOf(c).who) throw new UserError("the new round must be the same kind of circle", 409);
      if (this.db.prepare("select 1 from next_rounds where circle_id = ? or child_circle_id = ?").get(c.id, child.id))
        throw new UserError("this circle already runs again", 409);
      this.db.prepare("insert into next_rounds (circle_id, child_circle_id, blob, posted_at) values (?, ?, ?, ?)").run(c.id, child.id, notice, this.now());
      noteCircle(this.db, c.id, c.state, "api", { next: child.cid });
    });
  }

  /** The next round's notice, sealed under this circle's key, or null. */
  next(cid: string) {
    const c = this.circle(cid);
    const r = this.db.prepare("select blob from next_rounds where circle_id = ?").get(c.id) as { blob: Uint8Array } | undefined;
    return { notice: r ? Buffer.from(r.blob).toString("base64") : null };
  }

  /**
   * Letters from a circle: a member links a letters circle (created with `after` naming this one)
   * for another member, with an invite sealed to each other member's identity key and the
   * honoree's own link sealed to theirs. Writers' invites never go to the honoree, and a second
   * letters circle for the same person from here is refused for 30 days.
   */
  async postLetters(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "letters");
    if (m.state !== "IN") throw new UserError("you're not in this circle", 403);
    if (c.state === "CANCELLED") throw new UserError("this circle was cancelled", 409);
    const p = parse(s.payload);
    const child = this.circle(String(p.child ?? ""));
    const cs = this.settingsOf(child);
    if (child.after_circle_id !== c.id || cs.who !== "one") throw new UserError("the letters circle must be made after this circle", 409);
    if (child.state !== "OPEN") throw new UserError("the letters circle's sign-ups have closed", 409);
    const members = this.db.prepare("select * from members where circle_id = ? and state = 'IN'").all(c.id) as unknown as MemberRow[];
    const honoree = members.find((x) => x.handle === cs.honoree);
    if (!honoree) throw new UserError("the person these letters are for isn't in this circle", 409);
    if (honoree.id === m.id) throw new UserError("you can't start letters for yourself", 403);
    const honoreeInvite = b64(p.honoreeInvite, "honoreeInvite");
    const invites = Array.isArray(p.invites) ? p.invites : [];
    const rows: [number, Uint8Array][] = [];
    for (const i of invites) {
      const to = members.find((x) => x.id === Number(i?.member));
      if (!to) throw new UserError("an invite names someone who isn't in this circle", 409);
      if (to.id === honoree.id) throw new UserError("writers' invites never go to the person the letters are for", 403);
      if (rows.some(([id]) => id === to.id)) throw new UserError("one invite per member");
      rows.push([to.id, b64(i.invite, "invite")]);
    }
    for (const blob of [honoreeInvite, ...rows.map(([, b]) => b)])
      if (blob.length !== SEALED_INVITE_BYTES) throw new UserError(`an invite is ${SEALED_INVITE_BYTES} bytes`);
    const now = this.now();
    tx(this.db, () => {
      if (this.db.prepare("select 1 from invites where circle_id = ?").get(child.id)) throw new UserError("these letters were already posted", 409);
      const recent = this.db.prepare(
        `select 1 from invites i join circles ch on ch.id = i.circle_id where i.parent_circle_id = ? and i.kind = 'honoree' and i.member_id = ?
         and ch.created_at > ? and ch.state != 'CANCELLED'`,
      ).get(c.id, honoree.id, now - LETTERS_AGAIN_MS);
      if (recent) throw new UserError(`letters for ${honoree.handle} were started here in the last 30 days: join those`, 409);
      const ins = this.db.prepare("insert into invites (circle_id, parent_circle_id, member_id, kind, blob, posted_at) values (?, ?, ?, ?, ?, ?)");
      ins.run(child.id, c.id, honoree.id, "honoree", honoreeInvite, now);
      for (const [id, blob] of rows) ins.run(child.id, c.id, id, "writer", blob, now);
      noteCircle(this.db, c.id, c.state, "api", { letters: child.cid });
    });
    return { ok: true };
  }

  /** Every invite posted from this circle, ordered by hash, with no names: each member trial-opens them. */
  invites(cid: string) {
    const c = this.circle(cid);
    const rows = this.db.prepare("select blob from invites where parent_circle_id = ?").all(c.id) as { blob: Uint8Array }[];
    return { invites: sortByHash(rows.map((r) => Buffer.from(r.blob))).map((b) => b.toString("base64")) };
  }

  /** A member's birthday (day and month), sealed under the circle key. The hub never learns the date. */
  async setBirthday(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "birthday");
    if (m.state !== "IN") throw new UserError("you're not in this circle", 403);
    const p = parse(s.payload);
    const blob = p.birthday == null ? null : b64(p.birthday, "birthday");
    if (blob && blob.length !== SEALED_BIRTHDAY_BYTES) throw new UserError(`a sealed birthday is ${SEALED_BIRTHDAY_BYTES} bytes`);
    this.db.prepare("update members set birthday_blob = ? where id = ?").run(blob, m.id);
    return { ok: true };
  }

  /**
   * A member's picture, sealed under the circle key; null takes it down. Its hash is listed with
   * the member, so a hidden letter writer's picture is as hidden as their name.
   */
  async setPicture(cid: string, s: Signed) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, "picture");
    const p = parse(s.payload);
    if (p.picture == null) {
      this.db.prepare("delete from pictures where member_id = ?").run(m.id);
      return { ok: true };
    }
    const blob = b64(p.picture, "picture");
    if (blob.length !== SEALED_PICTURE_BYTES) throw new UserError(`a sealed picture is ${SEALED_PICTURE_BYTES} bytes`);
    this.db.prepare("insert into pictures (member_id, sha256, blob) values (?, ?, ?) on conflict do update set sha256 = excluded.sha256, blob = excluded.blob")
      .run(m.id, createHash("sha256").update(blob).digest("hex"), blob);
    return { ok: true };
  }

  /** A sealed picture by its SHA-256. Only this circle's are served. */
  picture(cid: string, sha: string): Uint8Array {
    const c = this.circle(cid);
    const row = this.db.prepare("select p.blob from pictures p join members m on m.id = p.member_id where m.circle_id = ? and p.sha256 = ?").get(c.id, sha) as { blob: Uint8Array } | undefined;
    if (!row) throw new UserError("no such picture", 404);
    return row.blob;
  }

  // ---------- helpers ----------

  /**
   * The showed-up statements a joining member presents (§4.10.6). Counted: distinct circles from
   * this hub that had at least 4 members and a promise above zero, reached OPENED, and weren't
   * hosted by the presenter. Each comes with a signature by that membership's IVK over this circle
   * and the new IK, so a statement can't be lent to someone else.
   */
  private async checkRecord(c: CircleRow, newIk: Hex, list: unknown) {
    if (!this.hubKey) return { olds: [] as number[] };
    if (!Array.isArray(list) || list.length > MAX_RECORD_STATEMENTS) throw new UserError(`record is a list of at most ${MAX_RECORD_STATEMENTS} statements`);
    const counted = new Set<number>();
    const olds: number[] = [];
    for (const r of list as { statement?: ShowedUp; sig?: unknown }[]) {
      const st = r?.statement;
      if (!st || typeof st !== "object" || typeof r.sig !== "string" || !SIG.test(r.sig)) throw new UserError("each record entry is a statement and a signature");
      if (String(st.hubPublicKey).toLowerCase() !== this.hubKey.publicKey.toLowerCase()) continue; // another hub's: not counted
      if (!(await verifyShowedUp(st, this.hubKey.publicKey)).ok) throw new UserError("a statement in your record doesn't verify", 400);
      const old = this.db.prepare("select * from circles where cid = ?").get(String(st.circleId).toLowerCase()) as CircleRow | undefined;
      if (!old) continue;
      const om = this.db.prepare("select * from members where circle_id = ? and ik = ?").get(old.id, st.ik) as MemberRow | undefined;
      if (!om) continue;
      if (!(await verify(om.ivk, recordMessage({ circleId: c.cid, ik: newIk }), r.sig))) throw new UserError("a record signature doesn't verify", 401);
      if (old.id === c.id || counted.has(old.id)) continue;
      if (old.state !== "OPENED" || BigInt(old.promise_amount) === 0n || old.host_member_id === om.id) continue;
      const n = this.db.prepare("select count(*) n from members where circle_id = ? and role = 'member' and state = 'IN'").get(old.id) as { n: number };
      if (n.n < RECORD_MIN_MEMBERS) continue;
      counted.add(old.id);
      olds.push(om.id);
    }
    return { olds };
  }

  /** What a member received, so what they may shelve or thank for: one piece in a loop; every letter for the honoree. */
  private piecesReceived(c: CircleRow, m: MemberRow) {
    if (this.settingsOf(c).who === "loop") return m.role === "member" ? 1 : 0;
    if (m.role !== "honoree") return 0;
    return (this.db.prepare("select count(*) n from pieces where circle_id = ?").get(c.id) as { n: number }).n;
  }

  /** The largest piece bucket in the circle: the largest sealed piece or volunteer backup, or a delivered backup with room for a header. */
  private shelfBucket(c: CircleRow) {
    const piece = this.db.prepare(
      `select max(b.size) n from blobs b where b.id in (select body_blob_id from pieces where circle_id = ?)
       or b.id in (select volunteer_body_blob_id from waiting where circle_id = ?)`,
    ).get(c.id, c.id) as { n: number | null };
    const backup = this.db.prepare(
      `select max(b.size) n from waiting w join requests r on r.id = w.request_id join blobs b on b.id = r.deliverable_blob_id
       where w.circle_id = ? and w.state = 'DELIVERED'`,
    ).get(c.id) as { n: number | null };
    const fit = (n: number) => PIECE_BUCKETS.find((b) => b >= n) ?? PIECE_BUCKETS[PIECE_BUCKETS.length - 1];
    return Math.max(piece.n ?? PIECE_BUCKETS[0], backup.n == null ? 0 : fit(backup.n + SHELF_HEADER_SLACK));
  }

  private latestPromise(memberId: number, circleId?: number): PromiseRow | undefined {
    const r = this.db.prepare("select * from promises where member_id = ? order by id desc limit 1").get(memberId) as PromiseRow | undefined;
    return circleId == null || r?.circle_id === circleId ? r : undefined;
  }

  /** A kept promise goes on whole, to the backup maker, the person waiting or the pot (D8: no fee on misses). Half a promise pays half; none pays nothing. */
  private noticeAmount(w: WaitingRow) {
    if (w.promise_id == null) return 0n;
    return BigInt((this.db.prepare("select amount from promises where id = ?").get(w.promise_id) as { amount: string }).amount);
  }

  /** Members in the draw who put down no promise and sealed nothing, beyond the unpaid notices already up. */
  private unpaidMissLeft(c: CircleRow) {
    // Nothing was put down either because the circle has no promise, or because a record waived it.
    const missed = this.db.prepare(
      `select count(*) n from members m join circles c on c.id = m.circle_id
       where m.circle_id = ? and m.state = 'IN' and m.role = 'member' and (m.share_bps = 0 or c.promise_amount = '0')
       and not exists (select 1 from pieces p where p.circle_id = m.circle_id and p.member_id = m.id)`,
    ).get(c.id) as { n: number };
    const up = this.db.prepare("select count(*) n from waiting where circle_id = ? and promise_id is null").get(c.id) as { n: number };
    return missed.n > up.n;
  }

  private volunteerPiece(w: WaitingRow) {
    if (!w.volunteer_tag || w.volunteer_body_blob_id == null) return null;
    const b = this.db.prepare("select sha256 from blobs where id = ?").get(w.volunteer_body_blob_id) as { sha256: string };
    return { tag: Buffer.from(w.volunteer_tag).toString("base64"), body: b.sha256 };
  }

  /** A member may make a backup if their piece is sealed or they host, and it isn't their own notice. */
  private async backupMember(c: CircleRow, s: Signed, w: WaitingRow, action: string) {
    const m = await this.signer(c, s, action);
    const sealed = this.db.prepare("select 1 from pieces where circle_id = ? and member_id = ?").get(c.id, m.id);
    if (m.role !== "member" || m.state !== "IN" || !(sealed || m.id === c.host_member_id))
      throw new UserError("backups can be taken by members whose piece is sealed, the host, and makers on call", 403);
    if (m.id === w.member_id) throw new UserError("you can't make your own backup", 403);
    return m;
  }

  private circlePayout(waitingId: number) {
    const po = this.db.prepare("select id, state, amount from payouts where waiting_id = ? order by id desc limit 1").get(waitingId) as { id: number; state: string; amount: string } | undefined;
    return po ?? null;
  }

  /** An invoice the hub pays from its own balance: exactly `amount`, in CKB, not expiring soon, never paid before. */
  private async checkInvoice(raw: unknown, amount: bigint) {
    if (typeof raw !== "string" || !raw) throw new UserError("invoice is required");
    let inv;
    try {
      inv = await this.fiber.parseInvoice(raw);
    } catch {
      throw new UserError("invoice is not a valid Fiber invoice");
    }
    if (inv.currency !== this.cfg.currency) throw new UserError(`invoice must be in ${this.cfg.currency}`);
    if (inv.udtTypeScript != null) throw new UserError("invoice must be in CKB");
    if (inv.amount !== amount) throw new UserError(`invoice amount must be ${amount}`);
    // An invoice's expiry is the payee node's own clock, never the circles' (a test clock can run ahead of it).
    if (inv.expirySec != null && inv.timestampMs + inv.expirySec * 1000 < Date.now() + 10 * 60_000) throw new UserError("invoice expires too soon");
    if ((inv.finalExpiryDeltaMs ?? 0) > this.cfg.maxFinalExpiryDeltaMs) throw new UserError("invoice asks to hold the payment too long");
    if (this.db.prepare("select 1 from payouts where payment_hash = ?").get(inv.paymentHash)) throw new UserError("that invoice was used before", 409);
    return { address: raw, paymentHash: inv.paymentHash };
  }

  private insertPayout(circleId: number, kind: "waiting" | "pot", waitingId: number | null, invoice: { address: string; paymentHash: Hex }, amount: bigint) {
    const r = this.db.prepare(
      `insert into payouts (circle_id, kind, waiting_id, invoice, payment_hash, amount, state, created_at) values (?, ?, ?, ?, ?, ?, 'SENDING', ?)`,
    ).run(circleId, kind, waitingId, invoice.address, invoice.paymentHash, amount.toString(), this.now());
    noteCircle(this.db, circleId, this.circleState(circleId), "api", { payout: Number(r.lastInsertRowid), kind, amount: amount.toString() });
    return Number(r.lastInsertRowid);
  }

  private circleState(id: number) {
    return (this.db.prepare("select state from circles where id = ?").get(id) as { state: CircleState }).state;
  }

  /** Like checkSigned, for a second key over the same payload and time (a maker's deliverer key). */
  private async checkSignedBy(s: Signed, cid: string, action: string, key: Hex, sig: unknown) {
    if (typeof s?.payload !== "string" || !Number.isSafeInteger(s.time) || Math.abs(this.now() - s.time) > MAX_TIME_SKEW_MS) throw new UserError("not signed", 401);
    if (typeof sig !== "string" || !SIG.test(sig)) throw new UserError("makerSig is required", 401);
    const msg = await actionMessage({ circleId: cid, action, body: new TextEncoder().encode(s.payload), time: s.time });
    if (!(await verify(key, msg, sig))) throw new UserError("makerSig doesn't verify", 401);
  }

  circle(cid: string): CircleRow {
    const c = this.db.prepare("select * from circles where cid = ?").get(String(cid).toLowerCase()) as CircleRow | undefined;
    if (!c) throw new UserError("no such circle", 404);
    return c;
  }

  member(id: number): MemberRow {
    const m = this.db.prepare("select * from members where id = ?").get(id) as MemberRow | undefined;
    if (!m) throw new UserError("no such member", 404);
    return m;
  }

  settingsOf(c: CircleRow): CircleSettings & { honoree?: string; honoreeCode?: string } {
    return JSON.parse(c.settings);
  }

  private publicSettings(c: CircleRow) {
    const { honoreeCode: _, ...rest } = this.settingsOf(c);
    return rest;
  }

  private checkNewMember(p: any) {
    if (!p || typeof p !== "object") throw new UserError("member keys are required");
    const handle = String(p.handle ?? "");
    if (!HANDLE.test(handle)) throw new UserError("handle must be 2-24 of a-z, 0-9, _");
    for (const k of ["ik", "ivk"] as const) if (!KEY.test(p[k] ?? "")) throw new UserError(`${k} must be a 32-byte hex key`);
    if (p.ik === p.ivk) throw new UserError("ik and ivk must differ");
    return { handle, ik: p.ik as Hex, ivk: p.ivk as Hex };
  }

  private insertMember(circleId: number, role: "member" | "honoree", m: { handle: string; ik: Hex; ivk: Hex }, now: number) {
    try {
      const r = this.db.prepare("insert into members (circle_id, role, handle, ik, ivk, state, created_at) values (?, ?, ?, ?, ?, 'PENDING', ?)")
        .run(circleId, role, m.handle, m.ik, m.ivk, now);
      return Number(r.lastInsertRowid);
    } catch (e) {
      if (/UNIQUE/.test(String(e))) throw new UserError("that handle or key is already in this circle", 409);
      throw e;
    }
  }

  /** Makes the member's promise, or lets them in at once when there is none. */
  private async promiseFor(circleId: number, memberId: number, amount: bigint, sealBy: number, now: number) {
    if (amount === 0n) {
      this.db.prepare("update members set state = 'IN', joined_at = ? where id = ? and state = 'PENDING'").run(now, memberId);
      return { invoice: null, invoiceExpiresAt: null, amount: "0" };
    }
    const preimage = randomBytes(32);
    const paymentHash = paymentHashOf(toHex(preimage)) as Hex;
    const promiseId = tx(this.db, () => {
      const r = this.db.prepare(
        `insert into promises (circle_id, member_id, payment_hash, preimage_enc, amount, state, created_at)
         values (?, ?, ?, ?, ?, 'CREATED', ?)`,
      ).run(circleId, memberId, paymentHash, this.atRest.seal(preimage), amount.toString(), now);
      const id = Number(r.lastInsertRowid);
      recordCreated(this.db, "promise", id, "CREATED", "api", { member: memberId });
      return id;
    });
    const inv = await this.fiber.newHoldInvoice({
      amount, currency: this.cfg.currency, paymentHash, expirySec: this.cfg.invoiceExpirySec,
      description: "Sealed circle promise", finalExpiryDeltaMs: promiseHoldMs(this.cfg, sealBy, now),
    });
    const expiresAt = inv.invoice.timestampMs + (inv.invoice.expirySec ?? this.cfg.invoiceExpirySec) * 1000;
    movePromise(this.db, promiseId, "CREATED", "AWAITING_PAYMENT", "api", { invoice: inv.address }, { hub_invoice: inv.address, invoice_expires_at: expiresAt });
    this.onPromise(promiseId);
    return { invoice: inv.address, invoiceExpiresAt: expiresAt, amount: amount.toString(), paymentHash };
  }

  private checkDates(st: CircleSettings, promise: bigint, now: number, joinBy: number, sealBy: number, opensAt: number) {
    for (const [k, v] of [["joinBy", joinBy], ["sealBy", sealBy], ["opensAt", opensAt]] as const)
      if (!Number.isSafeInteger(v)) throw new UserError(`${k} must be a time in ms`);
    if (joinBy <= now + 60_000) throw new UserError("sign-ups must stay open for at least a minute");
    const drawRoom = st.who === "loop" ? DRAW_ROOM_MS : 0;
    if (sealBy < joinBy + drawRoom) throw new UserError(st.who === "loop" ? "sealing must close at least an hour after sign-ups" : "sealing can't close before sign-ups");
    const gap = st.miss === "backup" ? 24 * HOUR : HOUR;
    if (opensAt < sealBy + gap) throw new UserError(`the opening must be at least ${gap / HOUR} hour${gap > HOUR ? "s" : ""} after sealing closes`);
    if (promise > 0n && promiseHoldMs(this.cfg, sealBy, now) > this.cfg.maxFinalExpiryDeltaMs)
      throw new UserError("with a promise, sealing must close within about 9 days, the longest a promise can be held");
  }

  private async checkSigned(s: Signed, cid: string, action: string, ivk: Hex) {
    if (typeof s?.payload !== "string") throw new UserError("payload (a JSON string) is required");
    if (!Number.isSafeInteger(s.time) || Math.abs(this.now() - s.time) > MAX_TIME_SKEW_MS) throw new UserError("time is missing or more than 2 minutes off", 401);
    if (!SIG.test(s.sig ?? "") || !CID.test(String(cid).toLowerCase())) throw new UserError("not signed", 401);
    const msg = await actionMessage({ circleId: cid, action, body: new TextEncoder().encode(s.payload), time: s.time });
    if (!(await verify(ivk, msg, s.sig))) throw new UserError("signature doesn't verify", 401);
  }

  /** Checks a member's signed action and returns the member. */
  private async signer(c: CircleRow, s: Signed, action: string): Promise<MemberRow> {
    if (!Number.isSafeInteger(s?.member)) throw new UserError("member is required", 401);
    const m = this.member(s.member!);
    if (m.circle_id !== c.id) throw new UserError("not a member of this circle", 403);
    await this.checkSigned(s, c.cid, action, m.ivk);
    if (m.state === "LEFT" || m.state === "REMOVED") throw new UserError("you're no longer in this circle", 403);
    return m;
  }

  private async hostAction(cid: string, s: Signed, action: string, fn: (c: CircleRow) => void) {
    const c = this.circle(cid);
    const m = await this.signer(c, s, action);
    if (m.id !== c.host_member_id) throw new UserError("only the host can do that", 403);
    tx(this.db, () => fn(this.circle(cid)));
    this.onCircle(c.id);
    return { ok: true };
  }

  /** join: drawn as people joined. turns: the older draw, after sign-ups. Letters circles have none. */
  private drawKind(c: CircleRow): "join" | "turns" | null {
    return this.settingsOf(c).who === "one" ? null : this.hat.row(c.id) ? "join" : "turns";
  }

  private hostIn(c: CircleRow) {
    const h = this.db.prepare("select state from members where id = ?").get(c.host_member_id) as { state: string } | undefined;
    return h?.state === "IN";
  }

  /** Members in the current draw. */
  private drawMembers(c: CircleRow): MemberRow[] {
    return this.db.prepare("select * from members where circle_id = ? and state = 'IN' and role = 'member' order by id").all(c.id) as unknown as MemberRow[];
  }

  private inDraw(c: CircleRow, memberId: number) {
    return this.drawMembers(c).some((m) => m.id === memberId);
  }

  private shufflerIds(c: CircleRow): number[] {
    return c.shufflers ? JSON.parse(c.shufflers) : [];
  }

  /** The list shuffler j starts from: every onion (in member-id order), or round j−1's output. */
  private roundInput(c: CircleRow, j: number) {
    const shufflers = this.shufflerIds(c);
    if (c.state !== "DRAWING") throw new UserError("no draw is running", 409);
    if (!Number.isInteger(j) || j < 0 || j >= shufflers.length) throw new UserError("no such round", 404);
    let input: Uint8Array[];
    if (j === 0) {
      const n = this.drawMembers(c).length;
      const rows = this.db.prepare("select blob from onions where circle_id = ? and attempt = ? order by member_id").all(c.id, c.draw_attempt) as { blob: Uint8Array }[];
      if (rows.length !== n) throw new UserError("not every member has posted an onion yet", 409);
      input = rows.map((r) => new Uint8Array(r.blob));
    } else {
      const prev = this.roundList(c, j - 1);
      if (!prev) throw new UserError(`round ${j - 1} isn't posted yet`, 409);
      input = prev;
    }
    return { input, k: shufflers.length };
  }

  private roundList(c: CircleRow, j: number): Uint8Array[] | null {
    const r = this.db.prepare("select list from rounds where circle_id = ? and attempt = ? and j = ?").get(c.id, c.draw_attempt, j) as { list: Uint8Array } | undefined;
    return r ? decodeList(r.list) : null;
  }

  /** Start the draw again with fresh draw keys, or give up after three tries. */
  private redraw(c: CircleRow, detail: Record<string, unknown>) {
    const left = this.drawMembers(c).length;
    if (c.draw_attempt + 1 >= MAX_DRAW_ATTEMPTS || left < MIN_LOOP) return this.cancelFrom(c, left < MIN_LOOP ? "too_few" : "draw_failed");
    // Shufflers are picked again: a removed member can't hold up the next attempt.
    const shufflers = JSON.stringify(this.shufflerOrder(c));
    noteCircle(this.db, c.id, "DRAWING", "api", { ...detail, attempt: c.draw_attempt + 1, shufflers });
    this.db.prepare("update circles set draw_attempt = draw_attempt + 1, draw_started_at = ?, shufflers = ?, next_check_at = 0 where id = ?").run(this.now(), shufflers, c.id);
  }

  /** Ends the circle; every held promise comes back and unpaid ones are cancelled. Runs inside a transaction. */
  cancelFrom(c: CircleRow, reason: string) {
    const cur = this.circle(c.cid);
    moveCircle(this.db, cur.id, cur.state, "CANCELLED", "scheduler", { reason });
    const live = this.db.prepare("select id from promises where circle_id = ? and state = 'HELD'").all(cur.id) as { id: number }[];
    for (const p of live) movePromise(this.db, p.id, "HELD", "RETURNING", "scheduler", undefined, { release_reason: "circle_cancelled", next_check_at: 0 });
    this.db.prepare("update promises set next_check_at = 0 where circle_id = ? and state = 'AWAITING_PAYMENT'").run(cur.id);
  }

  /** Members who never paid their promise are dropped when sign-ups close. */
  private dropPending(circleId: number, now: number) {
    const pend = this.db.prepare("select id from members where circle_id = ? and state = 'PENDING'").all(circleId) as { id: number }[];
    for (const m of pend) this.dropMember(m.id, "REMOVED", "never_paid", now);
  }

  private dropMember(memberId: number, to: "LEFT" | "REMOVED", reason: string, now: number) {
    this.db.prepare("update members set state = ?, left_at = ? where id = ?").run(to, now, memberId);
    this.db.prepare("delete from pictures where member_id = ?").run(memberId);
    const p = this.latestPromise(memberId);
    // An unpaid invoice is cancelled by the driver once the member is out; a held one comes back.
    if (p?.state === "HELD") movePromise(this.db, p.id, "HELD", "RETURNING", "api", undefined, { release_reason: reason, next_check_at: 0 });
    else if (p) this.db.prepare("update promises set next_check_at = 0 where id = ?").run(p.id);
  }

  private async makeOpeningKey(c: CircleRow) {
    const opening = await generateX25519();
    this.db.prepare("update circles set opening_public = ?, opening_private_enc = ? where id = ? and opening_public is null")
      .run(opening.publicKey, this.atRest.seal(fromHex(opening.privateKey, 32)), c.id);
  }
}

// ---------- small helpers ----------

function parse(payload: string): any {
  try {
    const p = JSON.parse(payload);
    if (!p || typeof p !== "object") throw new Error();
    return p;
  } catch {
    throw new UserError("payload must be a JSON object");
  }
}

function b64(s: unknown, field: string): Uint8Array {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new UserError(`${field} (base64) is required`);
  return new Uint8Array(Buffer.from(s, "base64"));
}

/** A member's part of the promise: whole, half or none (§4.10.6). */
function shareOf(promise: bigint, shareBps: number): bigint {
  return (promise * BigInt(shareBps)) / BigInt(FULL_SHARE);
}

function amountOf(v: unknown): bigint {
  if (v == null || v === "" || v === "0") return 0n;
  if (typeof v !== "string" || !/^[0-9]{1,20}$/.test(v)) throw new UserError("promiseAmount must be shannons as a string");
  const a = BigInt(v);
  if (a > 100_000_0000_0000n) throw new UserError("promiseAmount is too large");
  return a;
}

function checkSettings(s: any): CircleSettings {
  if (!s || typeof s !== "object") throw new UserError("settings are required");
  const pick = <T extends string>(v: unknown, opts: readonly T[], name: string): T => {
    if (!opts.includes(v as T)) throw new UserError(`settings.${name} must be one of ${opts.join(", ")}`);
    return v as T;
  };
  const who = pick(s.who, ["loop", "one"] as const, "who");
  const ask = pick(s.ask, ["card", "host"] as const, "ask");
  const miss = pick(s.miss, ["backup", "pot", "none"] as const, "miss");
  const names = pick(s.names, ["reveal", "never"] as const, "names");
  if (!Array.isArray(s.seal) || !s.seal.length) throw new UserError("settings.seal must list what can be sealed");
  const seal = [...new Set(s.seal.map((x: unknown) => pick(x, ["write", "file", "link"] as const, "seal")))] as CircleSettings["seal"];
  const prompt = s.prompt == null ? undefined : String(s.prompt);
  if (ask === "host" && !prompt?.trim()) throw new UserError("settings.prompt is required when the host sets the prompt");
  if (prompt && prompt.length > MAX_PROMPT) throw new UserError("settings.prompt is too long");
  if (who === "one" && miss === "backup") throw new UserError("a letters circle can't use backups");
  let record: CircleSettings["record"];
  if (s.record != null) {
    if (who !== "loop") throw new UserError("a record lowers the promise in loop circles");
    const min = s.record.min == null ? RECORD_DEFAULT_PIECES : Number(s.record.min);
    if (!Number.isInteger(min) || min < RECORD_MIN_PIECES || min > MAX_RECORD_STATEMENTS) throw new UserError(`settings.record.min is a whole number from ${RECORD_MIN_PIECES}`);
    record = { min, share: pick(s.record.share, ["half", "none"] as const, "record.share") };
  }
  return { who, ask, prompt, seal, miss, names, ...(record ? { record } : {}) };
}

function encodeListBytes(list: Uint8Array[]): Uint8Array {
  const out = Buffer.alloc(4 + list.reduce((n, b) => n + 4 + b.length, 0));
  let o = out.writeUInt32BE(list.length, 0);
  for (const b of list) {
    o = out.writeUInt32BE(b.length, o);
    out.set(b, o);
    o += b.length;
  }
  return out;
}

function decodeList(blob: Uint8Array): Uint8Array[] {
  const b = Buffer.from(blob);
  const n = b.readUInt32BE(0);
  const out: Uint8Array[] = [];
  let o = 4;
  for (let i = 0; i < n; i++) {
    const len = b.readUInt32BE(o);
    out.push(new Uint8Array(b.subarray(o + 4, o + 4 + len)));
    o += 4 + len;
  }
  return out;
}

function sortByHash(items: Buffer[]): Buffer[] {
  const h = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  return items.map((b) => [h(b), b] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
}
