// A member's side of a sealed circle, as the web app runs it (deliverables/29 §6.2).
//
// The hub is untrusted for everything that matters. This device checks the shuffler choice,
// every round's signature chain, that its own onion went in and its own key came out exactly
// once, that the locked record is the one it agreed to, and that the key released at the
// opening is the one in that record. Every secret (identity keys, draw keys, the circle key,
// backup keys) stays in the SecretStore.
import * as cc from "../../crypto/src/circles.ts";
import { fromHex, generateEd25519, generateX25519, type Hex, type KeyPair, openPooled, sha256, sign, toHex, verify } from "../../crypto/src/handover.ts";
import type { Currency } from "../../fiber-rpc/src/index.ts";
import {
  type CircleSettingsView, type CircleView, type DrawView, fromBase64, type HandoverApi, type LockView, type PromiseResult, type ShowedUpStatement, type WaitingView,
  ApiError, type SignedBody, toBase64,
} from "./api.ts";
import { Buyer, VerificationError } from "./buyer.ts";
import { type ChainOptions, type ChainStatus, recordOnChain } from "./ckb.ts";
import type { Deliverer } from "./deliverer.ts";
import { type BuyerRequestSecrets, KEYS, type SecretStore } from "./store.ts";
import type { Payer, PayoutInvoicer } from "./wallet.ts";

const te = new TextEncoder(), td = new TextDecoder();
/** What a waiting card is sealed for, under the circle key. */
const WAITING_PURPOSE = "waiting";
/** The chip-in note, under the circle key, padded so its length says nothing. */
const CHIP_IN_PURPOSE = "chip-in";
const CHIP_IN_NOTE_BYTES = cc.CHIP_IN_NOTE_BYTES;
/** Under the old circle key: the next round's code and circle key (§4.10.3). */
const NEXT_PURPOSE = "next";
/** Under the circle key: a member's birthday, day and month (§4.10.4). */
const BIRTHDAY_PURPOSE = "birthday";
/** The app reminds members of a birthday this far ahead. */
export const BIRTHDAY_REMINDER_DAYS = 14;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** A commission must be due at least this long before sealing closes (§4.9.4). */
export const COMMISSION_MARGIN_MS = 12 * HOUR;

export const CIRCLE_KEYS = { circle: (cid: string) => `circle/${cid}` };

export interface CircleSecrets {
  cid: Hex;
  memberId: number;
  handle: string;
  role: "member" | "honoree";
  /** The circle key C from the invite link's fragment. Null if this device joined without it. */
  circleKey: Hex | null;
  ik: KeyPair;
  ivk: KeyPair;
  /** A fresh draw key per draw attempt; the locked attempt's key is this member's seat. */
  draws: Record<string, KeyPair>;
  onions: number[];
  /** attempt → the final-list hash this device said go to. */
  wentGo: Record<string, Hex>;
  /** This member's request card, as they wrote it. */
  card?: string;
  cardPosted?: boolean;
  /** Made when this member's piece didn't come: the backup is sealed to b and reviewed with rk. */
  backup?: { b: KeyPair; rk: KeyPair; waitingId: number; requestId?: number };
  /** Requests this member made to a maker for their piece (§4.9.4). */
  commissions?: number[];
  /** Names never: the reply key put in this member's piece header, so thank-you notes reach them. */
  replyKeys?: KeyPair[];
  /** Shelf items this member posted. */
  shelved?: number[];
  /** The hub's statement that this member showed up, once fetched. */
  showedUp?: ShowedUpStatement;
  createdAt: number;
}

export interface CreateCircle {
  name: string;
  template: string;
  settings: Omit<CircleSettingsView, "honoree">;
  promiseShannons: bigint;
  joinBy: number;
  sealBy: number;
  opensAt: number;
  handle: string;
  honoree?: string;
  card?: string;
  /** The circle this one is made after: a next round, or letters from a circle. */
  after?: Hex;
}

/** An old membership on this device, presented when joining a circle that lowers the promise for a record. */
export type RecordEntry = { statement: ShowedUpStatement; sig: Hex };

export interface MemberOptions {
  currency?: Currency;
  /** For being paid: a promise owed to this member, or the pot for a host. */
  invoicer?: PayoutInvoicer;
  now?: () => number;
  /** The CKB testnet node "Check the hat" asks directly (default: the public one the Fiber nodes use). */
  chain?: ChainOptions;
}

export interface OpenedPiece {
  name?: string;
  type?: string;
  content: Uint8Array;
  hint?: cc.Hint;
  /** When names are shown: the maker's identity key, checked against their signature (kept, with the key it was made for, for the shelf). */
  from?: { ivk: Hex; handle: string | null; sig: Hex; recipient: Hex };
  /** A backup made by someone else when the first piece didn't come. */
  backup?: { requestId: number; handle: string };
  /** The gift the circle chipped in for, made by this maker (only for the honoree). */
  gift?: { requestId: number; handle: string };
  /** Names never: the giver's reply key, for a thank-you note. */
  reply?: Hex;
  /** Made for nothing by a volunteer, for a miss with no promise behind it. */
  volunteered?: true;
}

/** What `invites()` finds: a letters circle started from this one. */
export type LettersInvite =
  | { kind: "writer"; code: string; circleKey: Hex; for: string; name: string }
  | { kind: "honoree"; code: string; honoreeCode: string; name: string };

/** A shelf item as members see it. */
export interface ShelfItem {
  id: number;
  name?: string;
  type?: string;
  content: Uint8Array;
  /** Names shown: who made it, checked against their signature. */
  from?: { ivk: Hex; handle: string | null };
  mine: boolean;
}

/** A circle's chip in as a member sees it, with the note opened under the circle key. */
export interface ChipIn {
  requestId: number;
  maker: string;
  note: string;
  state: string;
  goal: string;
  minPledge: string;
  pledged: string;
  backers: number;
  /** Funding closes when sealing closes; the gift is due an hour before the opening. */
  fundingDeadline: number;
  deliveryDeadline: number;
}

/** What `checkHat` found. Green only if every field is true. */
export interface HatCheck {
  finalListMatches: boolean;
  recordMatches: boolean;
  mySeatOnce: boolean;
  /** True only when this device saw the record committed on chain under the hub's lock. */
  onchain: boolean;
  /** "offchain" when the hub kept it offchain; "unchecked" unless the chain was asked. */
  chainStatus: ChainStatus | "offchain" | "unchecked";
  record: Hex;
  recordTxHash: string | null;
}

export class Member {
  readonly api: HandoverApi;
  readonly store: SecretStore;
  readonly payer: Payer;
  readonly opts: MemberOptions;
  private s: CircleSecrets;

  private constructor(api: HandoverApi, store: SecretStore, payer: Payer, s: CircleSecrets, opts: MemberOptions) {
    this.api = api;
    this.store = store;
    this.payer = payer;
    this.s = s;
    this.opts = opts;
  }

  get cid() { return this.s.cid; }
  get memberId() { return this.s.memberId; }
  get handle() { return this.s.handle; }
  /** For the invite link's fragment (#/c/:code/:C), which browsers never send to the hub. */
  get circleKey() { return this.s.circleKey; }
  get role() { return this.s.role; }
  /** This member's request card as they wrote it. */
  get card() { return this.s.card ?? ""; }
  get cardPosted() { return !!this.s.cardPosted; }
  /** Requests this member made to a maker for their piece. */
  get commissions() { return [...(this.s.commissions ?? [])]; }
  /** The hub's statement that this member showed up, once fetched. */
  get showedUpStatement() { return this.s.showedUp ?? null; }
  get joinedAt() { return this.s.createdAt; }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  // ---------- starting and joining ----------

  /** The host starts a circle: makes its id, circle key and their own keys here, then pays their promise. */
  static async create(api: HandoverApi, store: SecretStore, payer: Payer, p: CreateCircle, opts: MemberOptions = {}) {
    const cid = cc.newCircleId();
    const circleKey = toHex(cc.newSecret32());
    const ik = await generateX25519(), ivk = await generateEd25519();
    const payload = {
      cid, name: p.name, template: p.template, settings: p.settings, promiseAmount: p.promiseShannons.toString(),
      joinBy: p.joinBy, sealBy: p.sealBy, opensAt: p.opensAt, host: { handle: p.handle, ik: ik.publicKey, ivk: ivk.publicKey },
      ...(p.honoree ? { honoree: { handle: p.honoree } } : {}),
      ...(p.after ? { after: p.after } : {}),
    };
    const r = await api.circles.create(await signedBy(ivk, cid, "create", payload, (opts.now ?? Date.now)()));
    const m = await Member.save(api, store, payer, {
      cid, memberId: r.memberId, handle: p.handle, role: "member", circleKey, ik, ivk, draws: {}, onions: [], wentGo: {}, card: p.card,
      createdAt: Date.now(),
    }, opts);
    await m.payPromise(r);
    return { member: m, code: r.code, honoreeCode: r.honoreeCode, circleKey };
  }

  /**
   * Someone with the invite link joins. The honoree of a letters circle also gives their honoree code.
   * `record`: old memberships on this device; where the circle lowers the promise for a record, each
   * one's statement goes with a signature binding it to this circle and the new key (§4.10.6).
   */
  static async join(
    api: HandoverApi, store: SecretStore, payer: Payer,
    p: { code: string; circleKey: Hex | null; handle: string; card?: string; honoreeCode?: string; record?: Member[] },
    opts: MemberOptions = {},
  ) {
    const pub = await api.circles.byCode(p.code);
    const ik = await generateX25519(), ivk = await generateEd25519();
    const role = p.honoreeCode ? "honoree" as const : "member" as const;
    const record = pub.settings.record && p.record?.length ? await Promise.all(p.record.map((m) => m.recordEntry(pub.cid, ik.publicKey))) : null;
    const payload = {
      handle: p.handle, ik: ik.publicKey, ivk: ivk.publicKey, ...(p.honoreeCode ? { role, honoreeCode: p.honoreeCode } : {}), ...(record ? { record } : {}),
    };
    const r = await api.circles.join(pub.cid, await signedBy(ivk, pub.cid, "join", payload, (opts.now ?? Date.now)()));
    const m = await Member.save(api, store, payer, {
      cid: pub.cid, memberId: r.memberId, handle: p.handle, role, circleKey: p.circleKey, ik, ivk, draws: {}, onions: [], wentGo: {},
      card: p.card, createdAt: Date.now(),
    }, opts);
    await m.payPromise(r);
    m.joined = { recordCount: r.recordCount ?? 0, share: r.share ?? 1 };
    return m;
  }

  /** At joining: how many of the presented statements counted, and the share of the promise put down (1, 0.5 or 0). */
  joined?: { recordCount: number; share: number };

  static async load(api: HandoverApi, store: SecretStore, payer: Payer, cid: string, opts: MemberOptions = {}) {
    const s = await store.get<CircleSecrets>(CIRCLE_KEYS.circle(cid));
    if (!s) throw new Error(`this device isn't in circle ${cid}`);
    const m = new Member(api, store, payer, s, opts);
    const me = (await m.view()).members.find((x) => x.id === s.memberId);
    if (me && (me.ik !== s.ik.publicKey || me.ivk !== s.ivk.publicKey)) throw new VerificationError("the hub's keys for you don't match this device");
    return m;
  }

  private static async save(api: HandoverApi, store: SecretStore, payer: Payer, s: CircleSecrets, opts: MemberOptions) {
    // Saved before paying: losing the keys after joining would strand this member's seat.
    await store.set(CIRCLE_KEYS.circle(s.cid), s);
    return new Member(api, store, payer, s, opts);
  }

  private async persist() {
    await this.store.set(CIRCLE_KEYS.circle(this.s.cid), this.s);
  }

  private async payPromise(r: PromiseResult) {
    if (r.invoice) await this.payer.pay(r.invoice);
  }

  /** A promise link that lapsed (or a payment that came back) before sign-ups close: get a new one and pay it. */
  async renewPromise() {
    const r = await this.api.circles.promise(this.cid, await this.signed("promise", {}));
    await this.payPromise(r);
    return r;
  }

  /** Before the draw: write or change the request card. It is sealed and posted after the draw. */
  async setCard(text: string) {
    if (te.encode(text).length > cc.CARD_BYTES - 1) throw new RangeError("the card is too long");
    if (this.s.cardPosted) throw new Error("your card is already sealed");
    this.s.card = text;
    await this.persist();
  }

  /** The circle page. A letters circle leaves its writers out unless a writer signs for them. */
  async view(): Promise<CircleView> {
    const v = await this.api.circles.view(this.cid, this.memberId);
    if (!v.hidden || this.s.role !== "member") return v;
    try {
      return await this.api.circles.viewAs(this.cid, await this.signed("view", {}));
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) return v; // no longer in the circle
      throw e;
    }
  }

  /** This member's own state: their promise, and their waiting notice if their piece didn't come. */
  async mine() {
    return this.api.circles.me(this.cid, await this.signed("mine", {}));
  }

  leave() {
    return this.signed("leave", {}).then((b) => this.api.circles.leave(this.cid, b));
  }

  cancel() {
    return this.signed("cancel", {}).then((b) => this.api.circles.cancel(this.cid, b));
  }

  // ---------- signing ----------

  private signed(action: string, payload: unknown) {
    return this.signedRaw(action, JSON.stringify(payload), this.now());
  }

  private async signedRaw(action: string, payload: string, time: number): Promise<SignedBody> {
    const sig = await sign(this.s.ivk, await cc.actionMessage({ circleId: this.cid, action, body: te.encode(payload), time }));
    return { payload, time, sig, member: this.memberId };
  }
}

/** An on-call maker (not a member) takes a backup with only their maker key. */
export async function takeBackupOnCall(api: HandoverApi, maker: Deliverer, cid: string, waitingId: number, now = Date.now()) {
  const payload = JSON.stringify({ waitingId, delivererId: maker.id });
  const makerSig = await maker.signCircleAction(cid, "take", payload, now);
  return api.circles.take(cid, waitingId, { payload, time: now, sig: makerSig, makerSig });
}

/** For an on-call maker's inbox: each circle's waiting cards, opened with the circle key sealed to them. */
export async function onCallCards(api: HandoverApi, maker: Deliverer) {
  const circles = await api.onCallFor(maker.id);
  return Promise.all(circles.map(async (c) => {
    const key = await maker.openCircleKey(c.cid, fromBase64(c.sealedKey));
    return { cid: c.cid, name: c.name, opensAt: c.opensAt, waiting: await readCards(c, key, c.cid) };
  }));
}

async function readCards(list: WaitingView, key: Uint8Array, cid: string) {
  return Promise.all(list.waiting.map(async (w) => {
    let card: string | null = null;
    try {
      card = td.decode(cc.unpad(await cc.openForCircle(key, cid, WAITING_PURPOSE, fromBase64(w.card))));
    } catch {
      card = null; // sealed under another key: not from this circle's invite
    }
    return { id: w.id, state: w.state, card, amount: w.amount, unpaid: w.unpaid, open: w.state === "WAITING" };
  }));
}

async function signedBy(ivk: KeyPair, cid: string, action: string, payload: unknown, time: number): Promise<SignedBody> {
  const body = JSON.stringify(payload);
  return { payload: body, time, sig: await sign(ivk, await cc.actionMessage({ circleId: cid, action, body: te.encode(body), time })) };
}

const hexBytes = (h: string) => fromHex(h, 32);
/** The hub names bodies by SHA-256 in plain hex. */
const sameSha = (digest: Uint8Array, named: string) => toHex(digest).slice(2) === named.replace(/^0x/, "").toLowerCase();

/** A shelf item's header: when names are shown, the giver's signature and the key it was made for. */
interface ShelfHeader { name?: string; type?: string; hint?: cc.Hint; giver?: { ivk: Hex; sig: Hex; recipient: Hex } }
/** Nonce and tag around a sealed shelf item. */
const SHELF_OVERHEAD = 28;

function u32be(n: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A maker's record, worked out on this device from their showed-up statements (§4.10.5). The hub keeps no tally. */
export async function summarizeRecord(statements: ShowedUpStatement[], hubKey?: Hex) {
  const ok: ShowedUpStatement[] = [];
  for (const s of statements) if ((await cc.verifyShowedUp(s as cc.ShowedUp, hubKey)).ok) ok.push(s);
  const circles = new Set(ok.map((s) => s.circleId));
  const times = ok.map((s) => s.sealedAt).sort((a, b) => a - b);
  return { circles: circles.size, first: times[0] ?? null, last: times.at(-1) ?? null, unchecked: statements.length - ok.length };
}

/** A commission at any time (§4.10.7): an ordinary request to a maker's offer, paid on delivery, with nothing about any circle. */
export async function askMaker(api: HandoverApi, store: SecretStore, payer: Payer, p: { handle: string; offerId: number; text: string }) {
  const r = await new Buyer(api, store, payer).ask(p);
  await payer.pay(r.invoice);
  return r;
}
