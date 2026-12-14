// A member's side of a sealed circle, as the web app runs it (deliverables/29 §6.2).
//
// The hub is untrusted for everything that matters. This device checks that the people in the draw
// are the ones in the circle and each shuffled only as they should, that its own seat came out
// exactly once, that the draw is the one in the record, and that the key released at the opening
// is the one in that record. Circles made before people drew as they joined use the older draw,
// with its own checks (drawStep). Every secret (identity keys, draw keys, the circle key,
// backup keys) stays in the SecretStore.
import * as cc from "../../crypto/src/circles.ts";
import * as d from "../../crypto/src/draw.ts";
import { fromHex, generateEd25519, generateX25519, type Hex, type KeyPair, openPooled, sha256, sign, toHex, verify } from "../../crypto/src/handover.ts";
import type { Currency } from "../../fiber-rpc/src/index.ts";
import {
  type CircleSettingsView, type CircleView, type DrawView, fromBase64, type HandoverApi, type LockView, type PromiseResult, type ShowedUpStatement, type WaitingView,
  ApiError, type SignedBody, toBase64,
} from "./api.ts";
import { Buyer, VerificationError } from "./buyer.ts";
import { type ChainOptions, type ChainStatus, recordOnChain } from "./ckb.ts";
import type { Deliverer } from "./deliverer.ts";
import { enter, type Entered, lockCard, openCard, passOnMisses, personsCard, readDraw, seatReviewKey, seatSignature, type SeenDraw } from "./join-draw.ts";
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
/** Under the circle key: a member's picture. It names whose it is, so the hub can't show one person's as another's. */
const picturePurpose = (ivk: Hex) => `picture/${ivk}`;
/** The app reminds members of a birthday this far ahead. */
export const BIRTHDAY_REMINDER_DAYS = 14;
/** Joining shuffles the newest list; if people keep getting in first, this is when to give up. */
const JOIN_TRIES = 30;
/** The states in which the draw can be read. */
const PAST_DRAW = ["MAKING", "BACKUP", "WAITING", "OPENED"];
const HALF_CARD_BYTES = 64;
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
  /** Joined with a shuffle: the draw key is draws["0"], and this is what the checks and the card need. */
  entered?: Entered;
  seen?: SeenDraw;
  /** This member sealed a piece, so nobody can be told they missed. */
  sealed?: boolean;
  onions: number[];
  /** attempt → the final-list hash this device said go to. */
  wentGo: Record<string, Hex>;
  /** This member's request card, as they wrote it. */
  card?: string;
  cardPosted?: boolean;
  /** Made when this member's piece didn't come: the backup is sealed to b and reviewed with rk. */
  backup?: { b: KeyPair; rk: KeyPair & { seat?: true }; waitingId: number; requestId?: number };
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

/** What a member seals. `maker`: their own maker page, sent along only where names are shown. */
export interface PieceDraft { content: Uint8Array; name?: string; type?: string; hint?: cc.Hint; maker?: string }

/** A maker handle, as the hub allows them. Anything else in a header is dropped. */
const MAKER = /^[a-z0-9_]{2,32}$/;
const makerIn = (header: { maker?: string }) => (typeof header.maker === "string" && MAKER.test(header.maker) ? { maker: header.maker } : {});

export interface OpenedPiece {
  name?: string;
  type?: string;
  content: Uint8Array;
  hint?: cc.Hint;
  /** When names are shown: the maker's identity key, checked against their signature (kept, with the key it was made for, for the shelf). */
  from?: { ivk: Hex; handle: string | null; sig: Hex; recipient: Hex };
  /** Names shown: the giver's maker page, if they sent it along. */
  maker?: string;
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
  /** Names shown: the maker page of whoever made it, as the member who shelved it passed it on. */
  maker?: string;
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

/** The lock with its seats known. */
export type CheckedLock = LockView & { finalList: Hex[] };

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

  /**
   * The host starts a circle: makes its id, circle key and their own keys here, then pays their
   * promise. A failed payment doesn't throw: the circle exists by then, so the caller still gets
   * its invite, and `member.unpaid` says why. renewPromise() tries again.
   */
  static async create(api: HandoverApi, store: SecretStore, payer: Payer, p: CreateCircle, opts: MemberOptions = {}) {
    const cid = cc.newCircleId();
    const circleKey = toHex(cc.newSecret32());
    const ik = await generateX25519(), ivk = await generateEd25519();
    const draw = p.settings.who === "loop" ? await generateX25519() : null, circle = draw && d.hex(d.share(await d.circleScalar(hexBytes(circleKey), cid), d.G));
    const first = draw && await enter({
      cid, circleKey, ivk, draw, card: p.settings.ask === "card" ? p.card ?? "" : null, hat: { ...(await api.circles.drawLock(cid, circle!)), version: 0, list: [] },
    });
    const payload = {
      ...(first ? { draw: first.send } : {}), cid, name: p.name, template: p.template, settings: p.settings, promiseAmount: p.promiseShannons.toString(),
      joinBy: p.joinBy, sealBy: p.sealBy, opensAt: p.opensAt, host: { handle: p.handle, ik: ik.publicKey, ivk: ivk.publicKey },
      ...(p.honoree ? { honoree: { handle: p.honoree } } : {}),
      ...(p.after ? { after: p.after } : {}),
    };
    const r = await api.circles.create(await signedBy(ivk, cid, "create", payload, (opts.now ?? Date.now)()));
    const m = await Member.save(api, store, payer, {
      cid, memberId: r.memberId, handle: p.handle, role: "member", circleKey, ik, ivk, ...drewWith(draw, first), onions: [], wentGo: {}, card: p.card,
      createdAt: Date.now(),
    }, opts);
    await m.payFirstPromise(r);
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
    const draw = pub.draw === "join" ? await generateX25519() : null;
    if (draw && !p.circleKey) throw new Error("this invite link is missing its last part; ask for the whole link");
    let first: Awaited<ReturnType<typeof enter>> | null = null, r;
    for (let tries = 1; ; tries++) {
      first = draw && await enter({ cid: pub.cid, circleKey: p.circleKey!, ivk, draw, card: pub.settings.ask === "card" ? p.card ?? "" : null, hat: await api.circles.hat(pub.cid) });
      try {
        r = await api.circles.join(pub.cid, await signedBy(ivk, pub.cid, "join", { ...payload, ...(first ? { draw: first.send } : {}) }, (opts.now ?? Date.now)()));
        break;
      } catch (e) {
        // Someone joined in the meantime: shuffle the list they left.
        if (!(e instanceof ApiError && e.status === 412) || tries >= JOIN_TRIES) throw e;
      }
    }
    const m = await Member.save(api, store, payer, {
      cid: pub.cid, memberId: r.memberId, handle: p.handle, role, circleKey: p.circleKey, ik, ivk, ...drewWith(draw, first), onions: [], wentGo: {},
      card: p.card, createdAt: Date.now(),
    }, opts);
    await m.payFirstPromise(r);
    m.joined = { recordCount: r.recordCount ?? 0, share: r.share ?? 1 };
    return m;
  }

  /** Why the promise wasn't set aside when this device started or joined the circle; the seat is kept either way. */
  unpaid?: unknown;

  private async payFirstPromise(r: PromiseResult) {
    try {
      await this.payPromise(r);
    } catch (e) {
      this.unpaid = e;
    }
  }

  /** At joining: how many of the presented statements counted, and the share of the promise put down (1, 0.5 or 0). */
  joined?: { recordCount: number; share: number };

  /** The circle as it was when this device loaded it, so nobody has to ask again straight after. */
  first?: CircleView;

  static async load(api: HandoverApi, store: SecretStore, payer: Payer, cid: string, opts: MemberOptions = {}) {
    const s = await store.get<CircleSecrets>(CIRCLE_KEYS.circle(cid));
    if (!s) throw new Error(`this device isn't in circle ${cid}`);
    const m = new Member(api, store, payer, s, opts);
    const me = (m.first = await m.view()).members.find((x) => x.id === s.memberId);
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
    this.unpaid = undefined;
    return r;
  }

  /** Write or change the request card, until sealing closes. In an older circle, only until the draw: it's sealed and posted after it. */
  async setCard(text: string) {
    if (te.encode(text).length > cc.CARD_BYTES - 1) throw new RangeError("the card is too long");
    if (this.s.entered) {
      if ((await this.view()).settings.ask === "card") await this.api.circles.postCard(this.cid, await this.signed("card", { card: await lockCard(this.s.entered.card, this.cid, text) }));
      this.s.card = text;
      return this.persist();
    }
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

  /** Tell the hub which wallet to pay, by its node's public key. */
  async nameWallet(pubkey: string) {
    return this.api.circles.nameWallet(this.cid, await this.signed("wallet", { pubkey }));
  }

  leave() {
    return this.signed("leave", {}).then((b) => this.api.circles.leave(this.cid, b));
  }

  cancel() {
    return this.signed("cancel", {}).then((b) => this.api.circles.cancel(this.cid, b));
  }

  // ---------- the stage machine ----------

  /**
   * Does whatever this device can for the circle right now: read the draw, help put up a notice for
   * a missing piece, claim its own, take a payout owed. In an older circle also its part in the draw.
   * Nothing here has to happen on the day: whoever opens the app next does it.
   * Safe to call as often as the app likes; returns what it did.
   */
  async tick(): Promise<string[]> {
    const v = await this.view();
    const done: string[] = [];
    if (this.s.entered) {
      if (!PAST_DRAW.includes(v.state) || !this.inDraw(v)) return done;
      if (!this.s.seen) {
        await this.readHat(v);
        done.push("seat");
      }
      done.push(...(await this.seatWaiting(v)));
      if (this.s.backup?.waitingId) done.push(...(await this.followBackup(v)));
      return done;
    }
    if (v.state === "DRAWING") done.push(...(await this.drawStep(v)));
    if (PAST_DRAW.includes(v.state) && v.settings.who === "loop" && this.s.role === "member" && this.inDraw(v)) {
      if (v.state === "MAKING" && v.settings.ask === "card" && !this.s.cardPosted) {
        await this.postCard();
        done.push("card");
      }
      if (v.state === "BACKUP" && v.settings.miss === "backup" && !this.s.backup?.waitingId && (await this.arrived()).length === 0 && this.s.circleKey) {
        if (await this.askForBackup()) done.push("waiting");
      }
    }
    if (this.s.backup?.waitingId) done.push(...(await this.followBackup(v)));
    return done;
  }

  // ---------- the draw, made as people joined ----------

  private reading?: Promise<SeenDraw>;
  /** The seats, checked once and then kept. Several parts of a page may ask at the same moment. */
  private readHat(v: CircleView): Promise<SeenDraw> {
    if (this.s.seen) return Promise.resolve(this.s.seen);
    this.reading ??= readDraw(this.api, this.me(), v).then(async (seen) => {
      this.s.seen = seen;
      await this.persist();
      return seen;
    }).finally(() => { this.reading = undefined; });
    return this.reading;
  }
  private me() {
    return { cid: this.cid, memberId: this.memberId, circleKey: this.needCircleKey(), ivk: this.s.ivk, draw: this.drawKey(0), entered: this.s.entered! };
  }

  /** Once sealing closes: puts up a notice for every gap, and claims this member's own if their piece didn't come. */
  private async seatWaiting(v: CircleView): Promise<string[]> {
    if (v.settings.miss !== "backup" || !["BACKUP", "WAITING", "OPENED"].includes(v.state)) return [];
    const gaps = v.members.filter((m) => m.role === "member" && m.state === "IN" && !m.sealed).length;
    if (!gaps || this.s.backup) return [];
    const done: string[] = [];
    let { waiting } = await this.api.circles.waiting(this.cid);
    if (waiting.length < gaps && (await passOnMisses(this.api, this.me(), await this.readHat(v), v, !!this.s.sealed))) {
      done.push("gaps");
      ({ waiting } = await this.api.circles.waiting(this.cid));
    }
    const draw = this.drawKey(0), own = waiting.find((w) => w.backupKey === draw.publicKey);
    if (!own) return done;
    await this.api.circles.claimWaiting(this.cid, await this.signed("claim-waiting", { waitingId: own.id, seatSig: await seatSignature(this.cid, this.s.ivk.publicKey, draw) }));
    this.s.backup = { b: draw, rk: seatReviewKey(draw), waitingId: own.id };
    await this.persist();
    return [...done, "waiting"];
  }

  private inDraw(v: CircleView) {
    return v.members.some((m) => m.id === this.memberId && m.state === "IN");
  }

  private drawKey(attempt: number) {
    return this.s.draws[String(attempt)];
  }

  private async drawStep(v: CircleView): Promise<string[]> {
    const d = await this.api.circles.draw(this.cid);
    if (!d.members.some((m) => m.id === this.memberId)) return [];
    const done: string[] = [];
    const iks = await this.checkShufflers(v, d);
    if (!this.s.onions.includes(d.attempt)) {
      this.s.draws[String(d.attempt)] ??= await generateX25519();
      await this.persist();
      const onion = await cc.buildOnion(this.drawKey(d.attempt).publicKey, iks, this.cid, d.attempt);
      await this.api.circles.onion(this.cid, await this.signed("onion", { attempt: d.attempt, onion: toBase64(onion) }));
      this.s.onions.push(d.attempt);
      await this.persist();
      done.push("onion");
      return done;
    }
    const k = d.shufflers.length;
    if (d.onions.length !== d.members.length) return done;
    const lists = await this.checkRounds(d);
    const j = d.rounds.length;
    if (j < k && d.shufflers[j] === this.memberId) {
      const out = await cc.peelAndShuffle(this.s.ik, lists[j], this.cid, d.attempt, j, k);
      const roundSig = await sign(this.s.ivk, cc.roundMessage({
        circleId: this.cid, attempt: d.attempt, round: j, inputHash: await cc.listHash(lists[j]), outputHash: await cc.listHash(out),
      }));
      await this.api.circles.round(this.cid, j, await this.signed("round", { attempt: d.attempt, list: out.map(toBase64), roundSig }));
      done.push(`round ${j}`);
      return done;
    }
    if (j === k && !this.s.wentGo[String(d.attempt)] && !d.gos.some((g) => g.memberId === this.memberId)) {
      const final = lists[k];
      const finalHash = await cc.listHash(final);
      let ok = true;
      try {
        cc.findSeat(final, this.drawKey(d.attempt).publicKey, d.members.length);
      } catch {
        ok = false;
      }
      const goSig = await sign(this.s.ivk, cc.goMessage({ circleId: this.cid, attempt: d.attempt, ok, finalHash }));
      if (ok) this.s.wentGo[String(d.attempt)] = finalHash;
      await this.persist();
      await this.api.circles.go(this.cid, await this.signed("go", { attempt: d.attempt, ok, goSig }));
      done.push(ok ? "go" : "no-go");
    }
    return done;
  }

  /** The shufflers must be the ones every member can work out: the host, then by hash of IK. */
  private async checkShufflers(v: CircleView, d: DrawView): Promise<Hex[]> {
    const ikOf = new Map(d.members.map((m) => [m.id, m.ik]));
    const host = v.members.find((m) => m.id === v.hostMemberId);
    if (!host) throw new VerificationError("the host isn't in the draw");
    const expected = await cc.pickShufflers(this.cid, host.ik, d.members.map((m) => m.ik));
    const got = d.shufflers.map((id) => ikOf.get(id));
    if (expected.length !== got.length || expected.some((ik, i) => ik !== got[i])) throw new VerificationError("the hub picked other shufflers");
    return expected;
  }

  /** Every posted round is signed by its shuffler over exactly the list it was given. Returns input lists by round. */
  private async checkRounds(d: DrawView): Promise<Uint8Array[][]> {
    const ivkOf = new Map(d.members.map((m) => [m.id, m.ivk]));
    const lists: Uint8Array[][] = [d.onions.map((o) => fromBase64(o.onion))];
    for (const r of d.rounds) {
      const input = lists[r.j], out = r.list.map(fromBase64);
      if (r.shufflerId !== d.shufflers[r.j]) throw new VerificationError(`round ${r.j} came from the wrong shuffler`);
      const msg = cc.roundMessage({
        circleId: this.cid, attempt: d.attempt, round: r.j, inputHash: await cc.listHash(input), outputHash: await cc.listHash(out),
      });
      if (!(await verify(ivkOf.get(r.shufflerId)!, msg, r.sig))) throw new VerificationError(`round ${r.j}'s signature doesn't match its lists`);
      lists.push(out);
    }
    return lists;
  }

  /**
   * "Check the hat": the draw is the one this device checked (or, in an older circle, said go to), its
   * own key is in it once, and the record follows from what this device saw. With `onChain`, also
   * asks a CKB node for the record; `onchain` is false while the hub keeps it offchain.
   */
  async checkHat(opts: { onChain?: boolean } = {}): Promise<HatCheck & { lock: CheckedLock; seat: number }> {
    const v = await this.view();
    if (this.s.entered) {
      const seen = await this.readHat(v), lock = await this.api.circles.lock(this.cid);
      if (lock.record !== seen.record || lock.openingPublic !== seen.openingPublic || lock.opensAt !== seen.opensAt || v.opensAt !== seen.opensAt)
        throw new VerificationError("the draw isn't the one you checked");
      const ok = { finalListMatches: true, recordMatches: true, mySeatOnce: true, record: lock.record, recordTxHash: lock.recordTxHash };
      return { ...ok, ...(await this.chainCheck(lock, opts.onChain)), lock: { ...lock, finalList: seen.seats }, seat: seen.seats.indexOf(this.drawKey(0).publicKey) };
    }
    const lock = (await this.api.circles.lock(this.cid)) as CheckedLock;
    const final = lock.finalList.map((x) => fromHex(x, cc.DRAW_KEY_BYTES));
    const finalHash = await cc.listHash(final);
    const drawKey = this.drawKey(lock.attempt);
    let seat = -1;
    try {
      seat = cc.findSeat(final, drawKey?.publicKey ?? "0x", final.length);
    } catch {
      seat = -1;
    }
    const record = await cc.hatRecord({ circleId: this.cid, finalHash, openingPublic: lock.openingPublic, opensAt: v.opensAt, n: final.length });
    const check = {
      finalListMatches: finalHash === lock.finalHash && this.s.wentGo[String(lock.attempt)] === finalHash,
      recordMatches: record === lock.record && lock.opensAt === v.opensAt,
      mySeatOnce: seat >= 0,
      record: lock.record,
      recordTxHash: lock.recordTxHash,
    };
    if (!check.finalListMatches || !check.recordMatches || !check.mySeatOnce) throw new VerificationError("the locked draw isn't the one you agreed to");
    return { ...check, ...(await this.chainCheck(lock, opts.onChain)), lock, seat };
  }

  private async chainCheck(lock: LockView, ask?: boolean) {
    let chainStatus: HatCheck["chainStatus"] = "unchecked";
    if (lock.recordTxHash == null || lock.recordTxHash === "offchain") chainStatus = "offchain";
    else if (ask) chainStatus = await recordOnChain(this.opts.chain ?? {}, lock.recordTxHash, lock.record, (await this.api.hub()).chain?.lock ?? null);
    return { onchain: chainStatus === "committed", chainStatus };
  }

  /** Who this member makes for: their card (or the host's prompt) and the key their piece is sealed to. */
  async myPerson(): Promise<{ card: string | null; prompt: string | null; recipient: Hex; opening: Hex }> {
    const v = await this.view();
    if (v.settings.who === "one") {
      const honoree = v.members.find((m) => m.role === "honoree");
      if (!honoree || !v.openingPublic) throw new Error("the letters aren't open for writing yet");
      return { card: null, prompt: v.settings.prompt ?? null, recipient: honoree.ik, opening: v.openingPublic };
    }
    const { lock, seat } = await this.checkHat();
    const n = lock.finalList.length;
    const recipient = lock.finalList[cc.personOf(seat, n)];
    if (v.settings.ask !== "card") return { card: null, prompt: v.settings.prompt ?? null, recipient, opening: lock.openingPublic };
    if (this.s.entered) return { card: await personsCard(this.api, this.me()), prompt: null, recipient, opening: lock.openingPublic };
    const { cards } = await this.api.circles.cards(this.cid);
    let card: string | null = null;
    try {
      card = td.decode((await cc.findMyCard(this.drawKey(lock.attempt), cards.map(fromBase64), this.cid)).card);
    } catch {
      card = null; // their card isn't posted yet
    }
    return { card, prompt: null, recipient, opening: lock.openingPublic };
  }

  private async postCard() {
    const { lock, seat } = await this.checkHat();
    const giver = lock.finalList[cc.giverOf(seat, lock.finalList.length)];
    const sealed = await cc.sealCard(giver, te.encode(this.s.card ?? ""), this.cid);
    await this.api.circles.postCard(this.cid, await this.signed("card", { card: toBase64(sealed) }));
    this.s.cardPosted = true;
    await this.persist();
  }

  /** Seal (or replace, until sealing closes) this member's piece. The hint shows on the envelope before the opening. */
  async seal(piece: PieceDraft) {
    const v = await this.view();
    const { recipient, opening } = await this.myPerson();
    const header: cc.PieceHeader = { name: piece.name, type: piece.type };
    if (v.settings.names === "reveal") {
      const msg = await cc.pieceSigMessage({ circleId: this.cid, recipient, content: piece.content, hint: piece.hint });
      header.giver = { ivk: this.s.ivk.publicKey, sig: await sign(this.s.ivk, msg) };
      Object.assign(header, makerIn(piece));
    } else {
      header.reply = (await this.replyKey()).publicKey;
    }
    const sealed = await cc.sealPiece(recipient, opening, this.cid, { header, content: piece.content, hint: piece.hint });
    const r = await this.api.circles.postPiece(this.cid, await this.signed("piece", { tag: toBase64(sealed.tag), body: toBase64(sealed.body) }));
    if (!this.s.sealed) {
      this.s.sealed = true;
      await this.persist();
    }
    return r;
  }

  /** One reply key per member, saved before it goes into a piece, so a note sealed to it always opens here. */
  private async replyKey() {
    if (!this.s.replyKeys?.length) {
      this.s.replyKeys = [await generateX25519()];
      await this.persist();
    }
    return this.s.replyKeys[0];
  }

  /** Replacing is sealing again: the hub keeps the newest until sealing closes. */
  replace(piece: PieceDraft) {
    return this.seal(piece);
  }

  /** "Something's waiting for you": the tags that open for this member, with their hints. The pieces stay shut until the opening. */
  async arrived(): Promise<cc.OpenedTag[]> {
    const own = await this.receivingKey();
    if (!own) return [];
    const { pieces } = await this.api.circles.pieces(this.cid);
    return cc.findMyTags(own, pieces.map((p) => fromBase64(p.tag)), this.cid);
  }

  private async receivingKey(): Promise<KeyPair | null> {
    if (this.s.role === "honoree") return this.s.ik;
    const v = await this.view();
    if (!v.locked) return null;
    if (this.s.entered) return this.drawKey(0);
    return this.drawKey((await this.api.circles.lock(this.cid)).attempt) ?? null;
  }

  // ---------- backups ----------

  /** No tag opened for this member when sealing closed: post an unnamed notice with their card, sealed under the circle key. */
  /** Posts the waiting notice; false when the hub says to ask again shortly (the missed promise is still being kept). */
  private async askForBackup(): Promise<boolean> {
    const { lock } = await this.checkHat();
    // Saved before posting, so a retry reuses the same keys.
    if (!this.s.backup) {
      this.s.backup = { b: await generateX25519(), rk: await generateEd25519(), waitingId: 0 };
      await this.persist();
    }
    const { b, rk } = this.s.backup;
    const card = await cc.sealForCircle(hexBytes(this.s.circleKey!), this.cid, WAITING_PURPOSE, cc.pad(te.encode(this.s.card ?? ""), cc.CARD_BYTES));
    let r;
    try {
      r = await this.api.circles.postWaiting(this.cid, await this.signed("waiting", {
        drawPrivate: this.drawKey(lock.attempt).privateKey, card: toBase64(card), backupKey: b.publicKey, reviewKey: rk.publicKey,
      }));
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) return false;
      throw e;
    }
    this.s.backup.waitingId = r.waitingId;
    await this.persist();
    return true;
  }

  /** Pins the backup maker's keys once it's taken, and asks to be paid if nobody made it. */
  private async followBackup(v: CircleView): Promise<string[]> {
    const me = await this.api.circles.me(this.cid, await this.signed("mine", {}));
    const w = me.waiting;
    if (!w || !this.s.backup) return [];
    if (w.backupKey !== this.s.backup.b.publicKey) throw new VerificationError("the hub has another backup key for you");
    if (w.requestId == null && this.s.backup.requestId != null) {
      // The maker's request ended without a delivery: the notice is open again, or owed to you.
      delete this.s.backup.requestId;
      await this.persist();
    }
    if (w.requestId != null && this.s.backup.requestId !== w.requestId) {
      const req = await this.api.request(w.requestId);
      if (req.kind !== "single" || req.buyerPublicKey !== this.s.backup.b.publicKey || req.reviewPublicKey !== this.s.backup.rk.publicKey)
        throw new VerificationError("the backup request isn't sealed to your backup key");
      const pinned: BuyerRequestSecrets = {
        requestId: w.requestId, paymentHash: req.paymentHash, handle: req.deliverer.handle,
        delivererX25519: req.deliverer.x25519PublicKey, delivererSigning: req.deliverer.signingPublicKey,
        b: this.s.backup.b, rk: this.s.backup.rk, createdAt: Date.now(),
      };
      await this.store.set(KEYS.request(w.requestId), pinned);
      this.s.backup.requestId = w.requestId;
      await this.persist();
      return ["backup taken"];
    }
    if (w.state === "OWED" && this.opts.invoicer && v.state !== "BACKUP") {
      const amount = BigInt(w.amount);
      const invoice = await this.opts.invoicer.invoice({
        amount, preimage: toHex(cc.newSecret32()), currency: this.opts.currency ?? "Fibt", description: `Kept promise, circle ${this.cid}`,
      });
      await this.api.circles.waitingPayout(this.cid, await this.signed("waiting-payout", { invoice }));
      return ["paid out"];
    }
    return [];
  }

  /** Waiting notices this member could make a backup for, with their cards opened under the circle key. */
  async backupCards() {
    if (!this.s.circleKey) throw new Error("this device has no circle key; open the invite link again");
    const list = await this.api.circles.waiting(this.cid);
    // Your own notice is left out: making your own backup would give away whose it is.
    const own = this.s.backup?.waitingId;
    return (await readCards(this.api, list, hexBytes(this.s.circleKey), this.cid)).filter((c) => !own || c.id !== own);
  }

  /** Make a backup: becomes a request to this member's maker account, paid by the hub on delivery. */
  async takeBackup(maker: Deliverer, waitingId: number) {
    const payload = JSON.stringify({ waitingId, delivererId: maker.id });
    const time = this.now();
    const env = await this.signedRaw("take", payload, time);
    const makerSig = await maker.signCircleAction(this.cid, "take", payload, time);
    return this.api.circles.take(this.cid, waitingId, { ...env, makerSig });
  }

  /** Deliver a backup: the existing delivery, sealed to the waiting member's backup key. */
  deliverBackup(maker: Deliverer, requestId: number, data: Uint8Array) {
    return maker.deliver(requestId, { data });
  }

  // ---------- the opening ----------

  /** At the opening: check the released key against the record, then open every piece and backup for this member. */
  async open(): Promise<OpenedPiece[]> {
    const v = await this.view();
    if (v.state !== "OPENED") throw new Error("not open yet");
    const op = await this.api.circles.opening(this.cid);
    const rho = v.settings.who === "one" ? v.openingPublic! : (await this.checkHat()).lock.openingPublic;
    if (!op.openingPrivate || !(await cc.openingKeyMatches(op.openingPrivate, rho)))
      throw new VerificationError("the opening key isn't the one in the record");
    const opening = { publicKey: rho, privateKey: op.openingPrivate };
    // Someone who opens the app for the first time in weeks may still have a notice to claim.
    if (this.s.entered && this.inDraw(v)) {
      await this.seatWaiting(v);
      // Being paid can wait for the next tick; a wallet that's away shouldn't keep the pieces shut.
      if (this.s.backup && this.s.backup.requestId == null) await this.followBackup(v).catch((e) => { if (e instanceof VerificationError) throw e; });
    }
    const own = await this.receivingKey();
    const out: OpenedPiece[] = [];
    if (own) {
      const { pieces } = await this.api.circles.pieces(this.cid);
      const tags = pieces.map((p) => fromBase64(p.tag));
      for (const t of await cc.findMyTags(own, tags, this.cid)) {
        const body = await this.api.circles.body(this.cid, t.bodySha256);
        if (toHex(await sha256(body)) !== t.bodySha256) throw new VerificationError("a piece's body isn't the one its tag names");
        const { header, content } = await cc.openPiece(own, opening, this.cid, tags[t.index], body);
        out.push({
          name: header.name, type: header.type, content, hint: t.hint, from: await this.checkGiver(v, own.publicKey, header, content, t.hint), ...(v.settings.names === "reveal" ? makerIn(header) : {}),
          ...(v.settings.names === "never" && header.reply ? { reply: header.reply } : {}),
        });
      }
    }
    if (this.s.backup?.waitingId && this.s.backup.requestId == null) {
      const made = await this.volunteered(opening);
      if (made) out.push(made);
    }
    if (this.s.backup?.requestId != null && (await this.api.request(this.s.backup.requestId)).state === "DELIVERED") {
      const opened = await new Buyer(this.api, this.store, this.payer).open(this.s.backup.requestId);
      const s = await this.store.get<BuyerRequestSecrets>(KEYS.request(this.s.backup.requestId));
      out.push({ content: opened.data, backup: { requestId: this.s.backup.requestId, handle: s!.handle } });
    }
    if (this.s.role === "honoree" && v.chipIn?.state === "DELIVERED") out.push(await this.openGift(v.chipIn.requestId, opening));
    return out;
  }

  /** An unpaid notice that a volunteer made: their piece is sealed to this member's backup key and the opening key. */
  private async volunteered(opening: KeyPair): Promise<OpenedPiece | null> {
    const w = (await this.api.circles.waiting(this.cid)).waiting.find((x) => x.id === this.s.backup!.waitingId);
    if (!w?.unpaid || !w.piece) return null;
    if (w.backupKey !== this.s.backup!.b.publicKey) throw new VerificationError("the hub has another backup key for you");
    const tag = fromBase64(w.piece.tag);
    const body = await this.api.circles.body(this.cid, w.piece.body);
    if (!sameSha(await sha256(body), w.piece.body)) throw new VerificationError("the backup's body isn't the one the hub named");
    const v = await this.view();
    const { header, content } = await cc.openPiece(this.s.backup!.b, opening, this.cid, tag, body);
    return {
      name: header.name, type: header.type, content, volunteered: true, from: await this.checkGiver(v, this.s.backup!.b.publicKey, header, content), ...(v.settings.names === "reveal" ? makerIn(header) : {}),
      ...(v.settings.names === "never" && header.reply ? { reply: header.reply } : {}),
    };
  }

  /** The honoree's gift: W_h opens with their identity key and r, checked against the maker's signature. */
  private async openGift(requestId: number, opening: KeyPair): Promise<OpenedPiece> {
    const pool = await this.api.pool(requestId);
    const profile = await this.api.profile(pool.deliverer.handle);
    if (profile.x25519PublicKey !== pool.deliverer.x25519PublicKey || profile.signingPublicKey !== pool.deliverer.signingPublicKey)
      throw new VerificationError("the gift and its maker's page show different keys");
    if (!pool.gift) throw new VerificationError("the hub sent no key for your gift");
    const blob = await this.api.deliverable(requestId);
    const wrapped = fromBase64(pool.gift.wrappedKey);
    const msg = await cc.giftMessage({
      circleId: this.cid, requestId, ciphertextSha256: toHex(await sha256(blob)), wrappedKey: wrapped, honoreeIK: this.s.ik.publicKey, openingPublic: opening.publicKey,
    });
    if (!(await verify(pool.deliverer.signingPublicKey, msg, pool.gift.commitment)))
      throw new VerificationError("the gift, or its key, isn't the one the maker signed for you");
    try {
      const ck = await cc.unwrapForHonoree(this.s.ik, opening, pool.deliverer.x25519PublicKey, this.cid, requestId, wrapped);
      return { content: await openPooled(ck, requestId, blob), gift: { requestId, handle: pool.deliverer.handle } };
    } catch {
      throw new VerificationError("the gift could not be opened");
    }
  }

  private async checkGiver(v: CircleView, recipient: Hex, header: cc.PieceHeader, content: Uint8Array, hint?: cc.Hint) {
    if (!header.giver) return undefined;
    const msg = await cc.pieceSigMessage({ circleId: this.cid, recipient, content, hint });
    if (!(await verify(header.giver.ivk, msg, header.giver.sig))) throw new VerificationError("the maker's signature on a piece doesn't match");
    return { ivk: header.giver.ivk, handle: v.members.find((m) => m.ivk === header.giver!.ivk)?.handle ?? null, sig: header.giver.sig, recipient };
  }

  // ---------- host and extras ----------

  /** The host lists a maker who can be called on for backups; the circle key is sealed to their key so they can read waiting cards. */
  async addOnCall(handle: string) {
    if (!this.s.circleKey) throw new Error("this device has no circle key");
    const profile = await this.api.profile(handle);
    const sealedKey = await cc.sealCircleKeyTo(profile.x25519PublicKey, hexBytes(this.s.circleKey), this.cid);
    return this.api.circles.addOnCall(this.cid, await this.signed("on-call", { handle, sealedKey: toBase64(sealedKey) }));
  }

  async removeOnCall(handle: string) {
    return this.api.circles.removeOnCall(this.cid, await this.signed("on-call-remove", { handle }));
  }

  // ---------- chip in for a group gift (§4.9.3) ----------

  /**
   * The host turns on chip in with a maker's pooled offer. The note is sealed twice, under the
   * circle key for the members and to the maker's own key for the maker, so the hub reads neither.
   */
  async startChipIn(p: { maker: string; offerId: number; note: string; goalShannons?: bigint }) {
    if (!this.s.circleKey) throw new Error("this device has no circle key");
    const note = te.encode(p.note);
    if (note.length >= CHIP_IN_NOTE_BYTES) throw new Error(`the note is at most ${CHIP_IN_NOTE_BYTES - 1} bytes`);
    const sealed = await cc.sealForCircle(hexBytes(this.s.circleKey), this.cid, CHIP_IN_PURPOSE, cc.pad(note, CHIP_IN_NOTE_BYTES));
    const profile = await this.api.profile(p.maker);
    const makerNote = await cc.sealChipInNoteTo(profile.x25519PublicKey, note, this.cid);
    return this.api.circles.chipIn(this.cid, await this.signed("chip-in", {
      maker: p.maker, offerId: p.offerId, note: toBase64(sealed), makerNote: toBase64(makerNote),
      ...(p.goalShannons != null ? { goal: p.goalShannons.toString() } : {}),
    }));
  }

  /** The circle's chip in, if any, with its note opened. */
  async chipIn(): Promise<ChipIn | null> {
    const v = await this.view();
    if (!v.chipIn) return null;
    if (!this.s.circleKey) throw new Error("this device has no circle key; open the invite link again");
    const pool = await this.api.pool(v.chipIn.requestId);
    if (pool.deliverer.handle !== v.chipIn.maker) throw new VerificationError("the chip in names another maker");
    let note: string;
    try {
      note = td.decode(cc.unpad(await cc.openForCircle(hexBytes(this.s.circleKey), this.cid, CHIP_IN_PURPOSE, fromBase64(pool.text))));
    } catch {
      throw new VerificationError("the chip-in note isn't sealed under this circle's key");
    }
    return {
      requestId: pool.id, maker: pool.deliverer.handle, note, state: pool.state, goal: pool.goal, minPledge: pool.minPledge,
      pledged: pool.pledged, backers: pool.backers, fundingDeadline: pool.fundingDeadline, deliveryDeadline: pool.deliveryDeadline,
    };
  }

  /** Chip in: a pledge to the hidden pool, held until the gift is delivered and back by itself if it isn't. */
  async chipInto(amountShannons: bigint) {
    const ci = await this.chipIn();
    if (!ci) throw new Error("this circle has no chip in");
    if (this.s.role === "honoree") throw new Error("the gift is for you: the others chip in");
    const r = await new Buyer(this.api, this.store, this.payer).back({ requestId: ci.requestId, amountShannons });
    await this.payer.pay(r.invoice);
    return r;
  }

  /** For someone who chipped in: the gift, as soon as it's delivered. */
  async chipInGift() {
    const ci = await this.chipIn();
    if (!ci) throw new Error("this circle has no chip in");
    return new Buyer(this.api, this.store, this.payer).open(ci.requestId);
  }

  // ---------- commission your piece (§4.9.4) ----------

  /**
   * Ask a maker for this member's piece: an ordinary request, paid on delivery. The maker reads
   * `text` (whatever is pasted in, the card included) but never learns the circle or the person.
   * Only offers due at least 12 hours before sealing closes, since the promise rests on sealing.
   */
  async commission(p: { handle: string; offerId: number; text: string }) {
    const v = await this.view();
    if (v.settings.who !== "loop") throw new Error("commissions are for loop circles; in letters, write your own");
    if (!["OPEN", "DRAWING", "MAKING"].includes(v.state)) throw new Error("sealing has closed");
    const profile = await this.api.profile(p.handle);
    const offer = profile.offers.find((o) => o.id === p.offerId && !o.pooled);
    if (!offer) throw new Error(`@${p.handle} has no offer ${p.offerId} for one person`);
    const dueBy = this.now() + offer.delivery_window * 1000;
    const latest = v.sealBy - COMMISSION_MARGIN_MS;
    if (dueBy > latest)
      throw new Error(`@${p.handle} would be due ${new Date(dueBy).toISOString()}; a commission must be due at least 12 hours before sealing closes (${new Date(latest).toISOString()})`);
    const r = await new Buyer(this.api, this.store, this.payer).ask(p);
    await this.payer.pay(r.invoice);
    this.s.commissions = [...(this.s.commissions ?? []), r.requestId];
    await this.persist();
    return r;
  }

  /** "Seal it for your person": opens the delivered commission and seals it as this member's piece. */
  async sealCommission(requestId: number, meta: { name?: string; type?: string; hint?: cc.Hint } = {}) {
    if (!this.s.commissions?.includes(requestId)) throw new Error("that isn't one of your commissions");
    const opened = await new Buyer(this.api, this.store, this.payer).open(requestId);
    return this.seal({ content: opened.data, ...meta });
  }

  /** Pot rule, after the opening: the host is paid every kept promise, whole. */
  async claimPot() {
    if (!this.opts.invoicer) throw new Error("no wallet to be paid into");
    const { amount } = await this.api.circles.potView(this.cid);
    if (amount === "0") throw new Error("the pot is empty");
    const invoice = await this.opts.invoicer.invoice({
      amount: BigInt(amount), preimage: toHex(cc.newSecret32()), currency: this.opts.currency ?? "Fibt", description: `Pot, circle ${this.cid}`,
    });
    return this.api.circles.pot(this.cid, await this.signed("pot", { invoice }));
  }

  /** Proof you showed up: the hub's signed statement, checked against its published key and this circle's record. */
  async showedUp(): Promise<ShowedUpStatement> {
    const s = await this.api.circles.showedUp(this.cid, await this.signed("showed-up", {}));
    const { publicKey } = await this.api.hub();
    const ok = await cc.verifyShowedUp(s as cc.ShowedUp, publicKey ?? undefined);
    if (!ok.ok) throw new VerificationError(`the statement doesn't check: ${ok.reason}`);
    if (s.ik !== this.s.ik.publicKey || s.circleId !== this.cid) throw new VerificationError("the statement is about someone else");
    this.s.showedUp = s;
    await this.persist();
    return s;
  }

  /** This membership's part of a record presented to a new circle: the statement, and a signature over the new circle and key. */
  async recordEntry(newCid: string, newIk: Hex): Promise<RecordEntry> {
    const statement = this.s.showedUp ?? (await this.showedUp());
    return { statement, sig: await sign(this.s.ivk, cc.recordMessage({ circleId: newCid, ik: newIk })) };
  }

  // ---------- after the opening (§4.10) ----------

  /**
   * Put a piece you received on the shelf, sealed again under the circle key. When names are shown
   * the giver's signature goes inside; in names-never circles there's no giver and every item is
   * padded to the circle's largest size.
   */
  async shelve(piece: OpenedPiece) {
    const C = this.needCircleKey();
    if (piece.gift) throw new Error("the gift isn't a piece from the circle");
    const v = await this.view();
    const header: ShelfHeader = { name: piece.name, type: piece.type, hint: piece.hint };
    if (v.settings.names === "reveal" && piece.from) header.giver = { ivk: piece.from.ivk, sig: piece.from.sig, recipient: piece.from.recipient };
    if (v.settings.names === "reveal") Object.assign(header, makerIn({ maker: piece.backup?.handle ?? piece.maker }));
    const h = te.encode(JSON.stringify(header));
    const plain = concat(u32be(h.length), h, piece.content);
    const size = v.settings.names === "never" ? (await this.api.circles.shelf(this.cid)).bucket - SHELF_OVERHEAD : cc.bucketFor(plain.length);
    const sealed = await cc.sealShelfItem(hexBytes(C), this.cid, cc.pad(plain, size));
    const r = await this.api.circles.postShelf(this.cid, await this.signed("shelf", { item: toBase64(sealed) }));
    this.s.shelved = [...(this.s.shelved ?? []), r.id];
    await this.persist();
    return r;
  }

  /** The shelf: every item opened under the circle key, with the giver checked where names are shown. */
  async shelf(): Promise<ShelfItem[]> {
    const C = hexBytes(this.needCircleKey());
    const v = await this.view();
    const { items } = await this.api.circles.shelf(this.cid);
    const out: ShelfItem[] = [];
    for (const it of items) {
      const sealed = await this.api.circles.body(this.cid, it.body);
      if (!sameSha(await sha256(sealed), it.body)) throw new VerificationError("a shelf item isn't the one the hub named");
      const plain = cc.unpad(await cc.openShelfItem(C, this.cid, sealed));
      const hl = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
      const header = JSON.parse(td.decode(plain.subarray(4, 4 + hl))) as ShelfHeader;
      const content = plain.slice(4 + hl);
      let from: ShelfItem["from"];
      if (header.giver && v.settings.names === "reveal") {
        const msg = await cc.pieceSigMessage({ circleId: this.cid, recipient: header.giver.recipient, content, hint: header.hint });
        if (!(await verify(header.giver.ivk, msg, header.giver.sig))) throw new VerificationError("a shelf item's maker signature doesn't match");
        from = { ivk: header.giver.ivk, handle: v.members.find((m) => m.ivk === header.giver!.ivk)?.handle ?? null };
      }
      out.push({ id: it.id, name: header.name, type: header.type, content, from, ...(v.settings.names === "reveal" ? makerIn(header) : {}), mine: this.s.shelved?.includes(it.id) ?? false });
    }
    return out;
  }

  async removeFromShelf(id: number) {
    const r = await this.api.circles.removeShelf(this.cid, id, await this.signed("shelf-remove", { id }));
    this.s.shelved = (this.s.shelved ?? []).filter((x) => x !== id);
    await this.persist();
    return r;
  }

  /**
   * Say thank you for a piece: 2 KB, sealed so only its maker opens it. Names shown: to the giver's
   * identity key. Names never: to the reply key in the piece. A backup: to the maker's key, to their inbox.
   */
  async thank(piece: OpenedPiece, text: string) {
    const body = te.encode(text);
    if (body.length >= cc.NOTE_BYTES) throw new RangeError(`a note is at most ${cc.NOTE_BYTES - 1} bytes`);
    let to: Hex, requestId: number | undefined;
    if (piece.backup) {
      to = (await this.api.profile(piece.backup.handle)).x25519PublicKey;
      requestId = piece.backup.requestId;
    } else if (piece.reply) {
      to = piece.reply;
    } else if (piece.from) {
      const giver = (await this.view()).members.find((m) => m.ivk === piece.from!.ivk);
      if (!giver) throw new Error("the maker of this piece isn't in the circle");
      to = giver.ik;
    } else {
      throw new Error("this piece has no maker to thank");
    }
    const note = await cc.sealThanks(to, cc.pad(body, cc.NOTE_BYTES), this.cid);
    return this.api.circles.postNote(this.cid, await this.signed("note", { note: toBase64(note), ...(requestId != null ? { requestId } : {}) }));
  }

  /** Thank-you notes for this member: every note in the circle, trial-opened with the identity key and any reply key. */
  async thanks(): Promise<string[]> {
    const { notes } = await this.api.circles.notes(this.cid);
    const blobs = notes.map(fromBase64);
    const out: string[] = [];
    for (const k of [this.s.ik, ...(this.s.replyKeys ?? [])])
      for (const f of await cc.trialOpen(k, blobs, cc.CIRCLE_DOMAIN.thanks, this.cid)) out.push(td.decode(cc.unpad(f.plaintext)));
    return out;
  }

  /**
   * Volunteer for an unpaid notice: a miss with no promise behind it. The piece is sealed to the
   * notice's key and the opening key, opens at the opening, and nobody is paid.
   */
  async volunteer(waitingId: number, piece: Omit<PieceDraft, "hint">) {
    const v = await this.view();
    const w = (await this.api.circles.waiting(this.cid)).waiting.find((x) => x.id === waitingId);
    if (!w?.unpaid || !w.backupKey) throw new Error("that notice is paid: make it as a backup");
    const { lock } = await this.checkHat();
    const header: cc.PieceHeader = { name: piece.name, type: piece.type };
    if (v.settings.names === "reveal") {
      const msg = await cc.pieceSigMessage({ circleId: this.cid, recipient: w.backupKey, content: piece.content });
      header.giver = { ivk: this.s.ivk.publicKey, sig: await sign(this.s.ivk, msg) };
      Object.assign(header, makerIn(piece));
    } else {
      header.reply = (await this.replyKey()).publicKey;
    }
    const sealed = await cc.sealPiece(w.backupKey, lock.openingPublic, this.cid, { header, content: piece.content });
    return this.api.circles.volunteer(this.cid, waitingId, await this.signed("volunteer", { waitingId, tag: toBase64(sealed.tag), body: toBase64(sealed.body) }));
  }

  /**
   * Run it again: the host makes the next round (same kind of circle, new dates) and posts its code
   * and key, sealed under this circle's key, so members of this round can find it. Nobody is carried over.
   */
  async runAgain(p: {
    handle: string; joinBy: number; sealBy: number; opensAt: number; name?: string; card?: string; promiseShannons?: bigint;
    record?: CircleSettingsView["record"];
  }) {
    const C = hexBytes(this.needCircleKey());
    const v = await this.view();
    const { honoree, ...same } = v.settings;
    const settings = p.record ? { ...same, record: p.record } : same;
    const next = await Member.create(this.api, this.store, this.payer, {
      name: p.name ?? v.name, template: v.template, settings, promiseShannons: p.promiseShannons ?? BigInt(v.promiseAmount),
      joinBy: p.joinBy, sealBy: p.sealBy, opensAt: p.opensAt, handle: p.handle, card: p.card, after: this.cid,
      ...(v.settings.who === "one" && honoree ? { honoree } : {}), // letters run again for the same person
    }, this.opts);
    const notice = await cc.sealForCircle(C, this.cid, NEXT_PURPOSE, cc.pad(te.encode(JSON.stringify({ code: next.code, circleKey: next.circleKey })), cc.NEXT_NOTICE_BYTES));
    await this.api.circles.postNext(this.cid, await this.signed("next", { child: next.member.cid, notice: toBase64(notice) }));
    return next;
  }

  /** The next round, if the host ran it again: its invite code and key. Join it like any invite. */
  async nextRound(): Promise<{ code: string; circleKey: Hex } | null> {
    const { notice } = await this.api.circles.next(this.cid);
    if (!notice) return null;
    let r: { code: string; circleKey: Hex };
    try {
      r = JSON.parse(td.decode(cc.unpad(await cc.openForCircle(hexBytes(this.needCircleKey()), this.cid, NEXT_PURPOSE, fromBase64(notice)))));
    } catch {
      throw new VerificationError("the next-round notice isn't sealed under this circle's key");
    }
    const pub = await this.api.circles.byCode(r.code);
    const child = await this.api.circles.view(pub.cid);
    if (child.after !== this.cid) throw new VerificationError("the next round isn't linked to this circle");
    return r;
  }

  /**
   * Letters from a circle: start a letters circle for another member. Each other member gets an
   * invite sealed to them; the person it's for gets only their own link, never the writers'.
   */
  async startLetters(p: { for: string; name: string; prompt: string; joinBy: number; sealBy: number; opensAt: number; handle: string }) {
    const v = await this.view();
    const honoree = v.members.find((m) => m.handle === p.for && m.state === "IN");
    if (!honoree) throw new Error(`${p.for} isn't in this circle`);
    if (honoree.id === this.memberId) throw new Error("you can't start letters for yourself");
    const made = await Member.create(this.api, this.store, this.payer, {
      name: p.name, template: "letters", settings: { who: "one", ask: "host", prompt: p.prompt, seal: ["write"], miss: "none", names: "reveal" },
      promiseShannons: 0n, joinBy: p.joinBy, sealBy: p.sealBy, opensAt: p.opensAt, handle: p.handle, honoree: p.for, after: this.cid,
    }, this.opts);
    const writer: LettersInvite = { kind: "writer", code: made.code, circleKey: made.circleKey, for: p.for, name: p.name };
    const own: LettersInvite = { kind: "honoree", code: made.code, honoreeCode: made.honoreeCode!, name: p.name };
    const others = v.members.filter((m) => m.state === "IN" && m.id !== this.memberId && m.id !== honoree.id);
    const invites = await Promise.all(others.map(async (m) => ({ member: m.id, invite: toBase64(await cc.sealInvite(m.ik, te.encode(JSON.stringify(writer)), this.cid)) })));
    const honoreeInvite = toBase64(await cc.sealInvite(honoree.ik, te.encode(JSON.stringify(own)), this.cid));
    await this.api.circles.letters(this.cid, await this.signed("letters", { child: made.member.cid, invites, honoreeInvite }));
    return made;
  }

  /** Letters circles started from this one that this member is invited to. */
  async invites(): Promise<LettersInvite[]> {
    const { invites } = await this.api.circles.invites(this.cid);
    return (await cc.findMyInvites(this.s.ik, invites.map(fromBase64), this.cid)).map((b) => JSON.parse(td.decode(b)));
  }

  /** Share a birthday (day and month) with the circle, sealed under the circle key; null takes it down. */
  async setBirthday(b: { day: number; month: number } | null) {
    let birthday: string | null = null;
    if (b) {
      if (!Number.isInteger(b.month) || b.month < 1 || b.month > 12 || !Number.isInteger(b.day) || b.day < 1 || b.day > 31) throw new RangeError("not a date");
      birthday = toBase64(await cc.sealForCircle(hexBytes(this.needCircleKey()), this.cid, BIRTHDAY_PURPOSE, cc.pad(te.encode(`${b.day}-${b.month}`), cc.BIRTHDAY_BYTES)));
    }
    return this.api.circles.birthday(this.cid, await this.signed("birthday", { birthday }));
  }

  /** Show the circle a picture, sealed under the circle key and always the same size; null takes it down. */
  async setPicture(picture: Uint8Array | null) {
    const sealed = picture && toBase64(await cc.sealForCircle(hexBytes(this.needCircleKey()), this.cid, picturePurpose(this.s.ivk.publicKey), cc.pad(picture, cc.PICTURE_BYTES)));
    return this.api.circles.postPicture(this.cid, await this.signed("picture", { picture: sealed }));
  }

  /** A member's picture, checked against the hash in the view and opened. Null if they have none, or this device has no circle key. */
  async picture(of: Pick<CircleView["members"][number], "ivk" | "picture">): Promise<Uint8Array | null> {
    if (!of.picture || !this.s.circleKey) return null;
    const sealed = await this.api.circles.picture(this.cid, of.picture);
    if (!sameSha(await sha256(sealed), of.picture)) throw new VerificationError("a picture isn't the one the hub named");
    return cc.unpad(await cc.openForCircle(hexBytes(this.s.circleKey), this.cid, picturePurpose(of.ivk), sealed));
  }

  /** Members' birthdays, opened under the circle key. */
  async birthdays(): Promise<{ memberId: number; handle: string; day: number; month: number }[]> {
    const C = hexBytes(this.needCircleKey());
    const v = await this.view();
    const out = [];
    for (const m of v.members) {
      if (!m.birthday || m.state !== "IN") continue;
      const [day, month] = td.decode(cc.unpad(await cc.openForCircle(C, this.cid, BIRTHDAY_PURPOSE, fromBase64(m.birthday)))).split("-").map(Number);
      out.push({ memberId: m.id, handle: m.handle, day, month });
    }
    return out;
  }

  /** Birthdays in the next 14 days, other than this member's, and whether letters for them were already started here. */
  async birthdayReminders(now = this.now()) {
    const invites = await this.invites();
    const today = new Date(now);
    const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    return (await this.birthdays())
      .filter((b) => b.memberId !== this.memberId)
      .map((b) => {
        let next = Date.UTC(today.getUTCFullYear(), b.month - 1, b.day);
        if (next < start) next = Date.UTC(today.getUTCFullYear() + 1, b.month - 1, b.day);
        return { ...b, inDays: Math.round((next - start) / DAY), started: invites.some((i) => i.kind === "writer" && i.for === b.handle) };
      })
      .filter((b) => b.inDays <= BIRTHDAY_REMINDER_DAYS)
      .sort((a, b) => a.inDays - b.inDays);
  }

  private needCircleKey() {
    if (!this.s.circleKey) throw new Error("this device has no circle key; open the invite link again");
    return this.s.circleKey;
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
    return { cid: c.cid, name: c.name, opensAt: c.opensAt, waiting: await readCards(api, c, key, c.cid) };
  }));
}

async function readCards(api: HandoverApi, list: WaitingView, key: Uint8Array, cid: string) {
  // After a join-time draw a notice holds half the lock on the card that person wrote when they joined.
  const halves = list.waiting.some((w) => fromBase64(w.card).length === HALF_CARD_BYTES);
  const cards = halves ? (await api.circles.cards(cid)).cards : [];
  return Promise.all(list.waiting.map(async (w) => {
    let card: string | null = null;
    const sealed = fromBase64(w.card);
    if (sealed.length === HALF_CARD_BYTES) card = await openCard(sealed, toHex(key), cid, cards);
    else try {
      card = td.decode(cc.unpad(await cc.openForCircle(key, cid, WAITING_PURPOSE, sealed)));
    } catch {
      card = null; // sealed under another key: not from this circle's invite
    }
    return { id: w.id, state: w.state, card, amount: w.amount, unpaid: w.unpaid, open: w.state === "WAITING" };
  }));
}

/** The draw key this device joined with, kept where the older draw keeps its own. */
const drewWith = (draw: KeyPair | null, first: { entered: Entered } | null): Pick<CircleSecrets, "draws" | "entered"> => (draw && first ? { draws: { "0": draw }, entered: first.entered } : { draws: {} });

async function signedBy(ivk: KeyPair, cid: string, action: string, payload: unknown, time: number): Promise<SignedBody> {
  const body = JSON.stringify(payload);
  return { payload: body, time, sig: await sign(ivk, await cc.actionMessage({ circleId: cid, action, body: te.encode(body), time })) };
}

const hexBytes = (h: string) => fromHex(h, 32);
/** The hub names bodies by SHA-256 in plain hex. */
const sameSha = (digest: Uint8Array, named: string) => toHex(digest).slice(2) === named.replace(/^0x/, "").toLowerCase();

/** A shelf item's header: when names are shown, the giver's signature and the key it was made for. */
interface ShelfHeader { maker?: string; name?: string; type?: string; hint?: cc.Hint; giver?: { ivk: Hex; sig: Hex; recipient: Hex } }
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
