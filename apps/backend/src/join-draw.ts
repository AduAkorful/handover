// The hub's side of the join-time draw (packages/crypto/src/draw.ts). Members shuffle as they join,
// so once sign-ups close the hub can fix the draw by itself, with nobody's app open.
//
// The hub holds one of the list's two locks. Its half, h, is worked out from the at-rest key, so
// there's nothing to store and nothing to lose between showing the lock and the first entry.
import * as d from "../../../packages/crypto/src/draw.ts";
import { sealTo } from "../../../packages/crypto/src/circles.ts";
import { fromHex, generateX25519, type Hex, toHex, verify } from "../../../packages/crypto/src/handover.ts";
import { noteCircle } from "./circle-engine.ts";
import type { AtRest, CircleRow, MemberRow, PromiseRow } from "./circles.ts";
import { type Db, tx } from "./db.ts";
import { UserError } from "./types.ts";

/** Everyone who ever joined keeps an entry in the list, so this also bounds those who left or never paid. */
export const MAX_ENTRIES = 100;
/** Someone else joined first: shuffle the newer list. Apps retry on this status. */
export const STALE = 412;

const HEX32 = /^0x[0-9a-f]{64}$/, ENTRY = /^0x[0-9a-f]{256}$/, SIG = /^0x[0-9a-f]{128}$/;
/** nonce ‖ padded card ‖ tag. */
export const LOCKED_CARD_BYTES = 12 + 4096 + 16;
const ENTRY_BYTES = 128;

/** What a person sends as they join: their entry, the list they left, and the proofs of both. */
export interface Step {
  version: number;
  entry: Hex;
  entryProof: d.EntryProof;
  list: Hex[];
  proof: d.ShuffleProof;
  sig: Hex;
  /** Their request card, locked. Absent when the host sets the prompt. */
  card?: string | null;
}
interface DrawRow {
  circle_id: number; circle_pub: Hex; hub_pub: Hex; hub_proof: string;
  shares: string | null; dropped: string | null; shares_proof: string | null;
  seats: string | null; kept: string | null; card_shares: string | null;
}
interface StepRow {
  at: number; member_id: number; entry: Hex; entry_proof: string; list: Uint8Array; proof: string; before_hash: Hex; after_hash: Hex; sig: Hex;
}
export interface Checked { version: number; entry: Hex; entryProof: string; list: Uint8Array; proof: string; before: Hex; after: Hex; sig: Hex; card: Uint8Array | null }

const pack = (l: d.Entry[]) => Buffer.concat(l.map(d.entryBytes));
const unpack = (b: Uint8Array) => Array.from({ length: b.length / ENTRY_BYTES }, (_, i) => d.entryFrom(b.slice(i * ENTRY_BYTES, (i + 1) * ENTRY_BYTES)));
const hexList = (l: d.Entry[]) => l.map(d.entryHex);

export class JoinDraw {
  private readonly db: Db;
  private readonly atRest: AtRest;
  private readonly locks = new Map<string, d.Lock>();
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(db: Db, atRest: AtRest) {
    this.db = db;
    this.atRest = atRest;
  }

  // ---------- the hub's lock ----------

  private secret(cid: string, circlePub: string) {
    const b = this.atRest.derive("handover/draw-lock", Buffer.concat([fromHex(cid, 16), fromHex(circlePub, 32)]));
    return b.reduce((n, x) => (n << 8n) | BigInt(x), 0n) % d.L || 1n;
  }
  /** The lock the host needs before making the circle, with the proof that the hub's half is its own. */
  async lockFor(cid: unknown, circlePub: unknown) {
    if (typeof cid !== "string" || !/^0x[0-9a-f]{32}$/.test(cid)) throw new UserError("cid must be 16 bytes of hex");
    const circle = pointOf(circlePub, "circlePub"), h = this.secret(cid, circlePub as string);
    return { hubPub: d.hex(d.share(h, d.G)), hubProof: await d.proveHub(h, cid, circle) };
  }
  private lock(cid: string, circlePub: string) {
    const k = `${cid}${circlePub}`, had = this.locks.get(k);
    if (had) return had;
    const made = new d.Lock(cid, d.share(this.secret(cid, circlePub), d.G), pointOf(circlePub, "circlePub"));
    if (this.locks.size >= 50) this.locks.delete(this.locks.keys().next().value!);
    this.locks.set(k, made);
    return made;
  }

  row(circleId: number) {
    return this.db.prepare("select * from draws where circle_id = ?").get(circleId) as DrawRow | undefined;
  }
  private steps(circleId: number) {
    return this.db.prepare("select * from draw_steps where circle_id = ? order by at").all(circleId) as unknown as StepRow[];
  }
  private last(circleId: number) {
    return this.db.prepare("select * from draw_steps where circle_id = ? order by at desc limit 1").get(circleId) as StepRow | undefined;
  }

  // ---------- joining ----------

  /** The first step: the host's own entry, checked before the circle exists. */
  async checkFirst(cid: string, ivk: Hex, raw: any) {
    const circlePub = raw?.circlePub;
    pointOf(circlePub, "draw.circlePub");
    const step = shape(raw);
    if (step.version !== 0) throw new UserError("the first person starts the list");
    return { circlePub: circlePub as Hex, ...(await this.lockFor(cid, circlePub)), step: await this.check(this.lock(cid, circlePub), cid, ivk, [], step) };
  }
  start(circleId: number, memberId: number, f: Awaited<ReturnType<JoinDraw["checkFirst"]>>) {
    this.db.prepare("insert into draws (circle_id, circle_pub, hub_pub, hub_proof) values (?, ?, ?, ?)").run(circleId, f.circlePub, f.hubPub, JSON.stringify(f.hubProof));
    this.add(circleId, memberId, f.step);
  }

  /**
   * Checks a joiner's step. The proofs take up to a second, so steps for one circle are checked one
   * at a time: whoever is too late hears it at once, before any of that work.
   */
  async checkNext(c: CircleRow, ivk: Hex, raw: unknown): Promise<Checked> {
    const step = shape(raw);
    const before = this.queue.get(c.cid) ?? Promise.resolve();
    const run = before.catch(() => {}).then(() => {
      const row = this.row(c.id)!, last = this.last(c.id);
      this.fresh(c.id, step.version);
      return this.check(this.lock(c.cid, row.circle_pub), c.cid, ivk, last ? unpack(last.list) : [], step);
    });
    this.queue.set(c.cid, run);
    try {
      return await run;
    } finally {
      if (this.queue.get(c.cid) === run) this.queue.delete(c.cid);
    }
  }
  private fresh(circleId: number, version: number) {
    const n = (this.db.prepare("select count(*) n from draw_steps where circle_id = ?").get(circleId) as { n: number }).n;
    if (version !== n) throw new UserError("someone joined just now; try again", STALE);
    if (n >= MAX_ENTRIES) throw new UserError("too many people have joined and left this circle; start a new one", 409);
  }
  private async check(lock: d.Lock, cid: string, ivk: Hex, from: d.Entry[], s: Step & { cardBytes: Uint8Array | null }): Promise<Checked> {
    if (s.list.length !== from.length + 1) throw new UserError(`the list must have ${from.length + 1} entries`);
    const who = d.whoIs(cid, ivk);
    let mine: d.Entry, to: d.Entry[], ok = false;
    try {
      [mine, ...to] = [s.entry, ...s.list].map(d.entryOf);
      ok = await d.checkEntry(lock, who, mine, s.entryProof);
    } catch {
      throw new UserError("that isn't a list of entries");
    }
    if (!ok) throw new UserError("that entry isn't this person's own");
    const before = await d.listHash(from), after = await d.listHash(to);
    if (!(await verify(ivk, d.stepMessage(cid, s.version, before, fromHex(s.entry, ENTRY_BYTES), after), s.sig))) throw new UserError("the shuffle isn't signed by this person", 401);
    if (!(await d.checkShuffle(lock, who, [...from, mine], to, s.proof).catch(() => false))) throw new UserError("that list isn't the old one, shuffled");
    return {
      version: s.version, entry: s.entry, entryProof: JSON.stringify(s.entryProof), list: pack(to), proof: JSON.stringify(s.proof),
      before: toHex(before), after: toHex(after), sig: s.sig, card: s.cardBytes,
    };
  }
  /** Inside the transaction that adds the member. */
  add(circleId: number, memberId: number, s: Checked) {
    this.fresh(circleId, s.version);
    this.db.prepare(
      "insert into draw_steps (circle_id, at, member_id, entry, entry_proof, list, proof, before_hash, after_hash, sig) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(circleId, s.version, memberId, s.entry, s.entryProof, s.list, s.proof, s.before, s.after, s.sig);
    if (s.card) this.db.prepare("insert into cards (circle_id, member_id, blob) values (?, ?, ?)").run(circleId, memberId, s.card);
  }

  // ---------- sign-ups closed ----------

  /** Takes the hub's lock off every seat and fixes the record. Safe to run again: the first one counts. */
  async fix(c: CircleRow) {
    const row = this.row(c.id)!, steps = this.steps(c.id), h = this.secret(c.cid, row.circle_pub);
    const list = unpack(steps[steps.length - 1].list);
    const out = new Set((this.db.prepare("select id from members where circle_id = ? and state != 'IN'").all(c.id) as { id: number }[]).map((m) => m.id));
    const gone = steps.filter((s) => out.has(s.member_id)).map((s) => ({ at: s.at, a: d.entryOf(s.entry).a1 }));
    const as = [...list.map((e) => e.a1), ...gone.map((g) => g.a)], all = as.map((a) => d.share(h, a));
    const shares = all.slice(0, list.length).map(d.hex), dropped = gone.map((g, i) => ({ at: g.at, share: d.hex(all[list.length + i]) }));
    const proof = await d.proveShares(h, d.point(row.hub_pub), as, all);
    const opening = await generateX25519(), hash = await d.listHash(list);
    const record = await d.drawRecord({
      cid: c.cid, circle: row.circle_pub, hub: row.hub_pub, listHash: hash, shares, dropped, openingPublic: opening.publicKey, opensAt: c.opens_at,
    });
    tx(this.db, () => {
      const r = this.db.prepare(
        `update circles set final_list_sha256 = ?, opening_public = ?, opening_private_enc = ?, record = ?, next_check_at = 0
         where id = ? and state = 'DRAWING' and record is null`,
      ).run(toHex(hash), opening.publicKey, this.atRest.seal(fromHex(opening.privateKey, 32)), record, c.id);
      if (r.changes !== 1) return;
      this.db.prepare("update draws set shares = ?, dropped = ?, shares_proof = ? where circle_id = ?").run(JSON.stringify(shares), JSON.stringify(dropped), JSON.stringify(proof), c.id);
      noteCircle(this.db, c.id, "DRAWING", "scheduler", { locked: record });
    });
  }

  // ---------- what apps read ----------

  /** Everything a member needs to join, or to read the draw and check it. */
  async view(c: CircleRow) {
    const row = this.need(c), steps = this.steps(c.id);
    const ivks = new Map((this.db.prepare("select id, ivk from members where circle_id = ?").all(c.id) as { id: number; ivk: Hex }[]).map((m) => [m.id, m.ivk]));
    const list = steps.length ? unpack(steps[steps.length - 1].list) : [];
    return {
      state: c.state, circlePub: row.circle_pub, hubPub: row.hub_pub, hubProof: JSON.parse(row.hub_proof), version: steps.length, list: hexList(list),
      steps: steps.map((s) => ({ member: s.member_id, ivk: ivks.get(s.member_id)!, entry: s.entry, before: s.before_hash, after: s.after_hash, sig: s.sig })),
      shares: parsed<Hex[]>(row.shares), dropped: parsed<{ at: number; share: Hex }[]>(row.dropped) ?? [], sharesProof: parsed<d.SharesProof>(row.shares_proof),
      record: c.record, recordTxHash: c.record_tx_hash, openingPublic: c.opening_public, opensAt: c.opens_at,
      seats: parsed<Hex[]>(row.seats), cardShares: parsed<string[]>(row.card_shares), missed: await this.missed(c, row, steps),
    };
  }
  /** Every proof and every list between the first person and the last. Read once per circle, by whoever opens it first. */
  audit(c: CircleRow) {
    this.need(c);
    const steps = this.steps(c.id);
    return { steps: steps.map((s) => ({ entryProof: JSON.parse(s.entry_proof) as d.EntryProof, list: hexList(unpack(s.list)), proof: JSON.parse(s.proof) as d.ShuffleProof })) };
  }
  private need(c: CircleRow) {
    const row = this.row(c.id);
    if (!row) throw new UserError("this circle draws after sign-ups, not as people join", 409);
    return row;
  }
  seatsOf(circleId: number) {
    return parsed<Hex[]>(this.row(circleId)?.seats ?? null);
  }

  // ---------- the first look ----------

  /**
   * Whoever opens the app first takes the circle's lock off. Nobody has to say who they are: only
   * someone with the circle's key can make this proof, and there's one right answer.
   */
  async postSeats(c: CircleRow, p: any) {
    const row = this.need(c);
    if (!["MAKING", "BACKUP", "WAITING", "OPENED"].includes(c.state) || !row.shares) throw new UserError("the draw isn't fixed yet", 409);
    if (row.seats) return { ok: true };
    const steps = this.steps(c.id), list = unpack(steps[steps.length - 1].list), dropped = JSON.parse(row.dropped!) as { at: number; share: Hex }[];
    const gone = dropped.map((g) => ({ entry: d.entryOf(steps[g.at].entry), hub: d.point(g.share) }));
    const as = [...list.map((e) => e.a1), ...gone.map((g) => g.entry.a1)];
    const circle = points(p?.shares, as.length);
    if (!(await d.checkShares(d.point(row.circle_pub), as, circle, p.proof).catch(() => false))) throw new UserError("those seats are wrong");
    let kept;
    try {
      kept = d.seatsOf(list, (JSON.parse(row.shares) as Hex[]).map(d.point), circle.slice(0, list.length), gone.map((g, i) => ({ ...g, circle: circle[list.length + i] })));
    } catch (e) {
      throw new UserError((e as Error).message, 409);
    }
    const h = this.secret(c.cid, row.circle_pub), n = kept.length;
    // A card's lock loses the hub's half only for the person making for that seat.
    const cards = await Promise.all(kept.map(async (x, i) =>
      Buffer.from(await sealTo(d.seatKey(d.point(kept[(i - 1 + n) % n].seat)), d.halfCard(h, x.entry), d.CARD_HALF, c.cid)).toString("base64")));
    const at = new Map(list.map((e, i) => [e, i]));
    this.db.prepare("update draws set seats = ?, kept = ?, card_shares = ? where circle_id = ? and seats is null")
      .run(JSON.stringify(kept.map((x) => x.seat)), JSON.stringify(kept.map((x) => at.get(x.entry))), JSON.stringify(cards), c.id);
    return { ok: true };
  }

  // ---------- a piece that didn't come ----------

  /** Once sealing closes, the hub's half of the lock on the seat of each person who sealed nothing. */
  private async missed(c: CircleRow, row: DrawRow, steps: StepRow[]) {
    if (!["BACKUP", "WAITING", "OPENED"].includes(c.state) || JSON.parse(c.settings).miss !== "backup") return [];
    const h = this.secret(c.cid, row.circle_pub), hub = d.point(row.hub_pub);
    const done = new Map((this.db.prepare("select member_id, seat from draw_misses where circle_id = ?").all(c.id) as { member_id: number; seat: number }[]).map((r) => [r.member_id, r.seat]));
    return Promise.all(this.missers(c).map(async (id) => {
      const a = d.entryOf(steps.find((s) => s.member_id === id)!.entry).a1, share = d.share(h, a);
      return { member: id, share: d.hex(share), proof: await d.proveShares(h, hub, [a], [share]), seat: done.get(id) ?? null };
    }));
  }
  private missers(c: CircleRow) {
    return (this.db.prepare(
      `select m.id from members m where m.circle_id = ? and m.state = 'IN' and m.role = 'member'
       and not exists (select 1 from pieces p where p.circle_id = m.circle_id and p.member_id = m.id) order by m.id`,
    ).all(c.id) as { id: number }[]).map((m) => m.id);
  }

  /**
   * Anyone with the circle's key takes the other half off, which shows whose turn it is to wait: the
   * seat after. The notice goes up without a name, and without that person having to come back.
   */
  async postMissed(c: CircleRow, p: any, now: number) {
    const row = this.need(c), member = Number(p?.member);
    if (!["BACKUP", "WAITING", "OPENED"].includes(c.state) || JSON.parse(c.settings).miss !== "backup" || !this.missers(c).includes(member)) throw new UserError("nobody missed there", 404);
    if (!row.seats) throw new UserError("nobody has opened the draw yet", 409);
    if (this.db.prepare("select 1 from draw_misses where member_id = ?").get(member)) return { ok: true };
    const steps = this.steps(c.id), e = d.entryOf(steps.find((s) => s.member_id === member)!.entry), h = this.secret(c.cid, row.circle_pub);
    const [share] = points([p.share], 1);
    if (!(await d.checkShares(d.point(row.circle_pub), [e.a1], [share], p.proof).catch(() => false))) throw new UserError("that seat is wrong");
    const seats = JSON.parse(row.seats) as Hex[], kept = JSON.parse(row.kept!) as number[];
    const seat = seats.indexOf(d.hex(e.b1.subtract(d.share(h, e.a1)).subtract(share)));
    if (seat < 0) throw new UserError("that seat isn't in the draw", 409);
    const next = (seat + 1) % seats.length, who = d.point(seats[next]);
    const card = d.halfCard(h, unpack(steps[steps.length - 1].list)[kept[next]]);
    return tx(this.db, () => {
      const cur = this.db.prepare("select * from circles where id = ?").get(c.id) as unknown as CircleRow;
      if (this.db.prepare("select 1 from draw_misses where member_id = ?").get(member)) return { ok: true };
      // Their own promise pays for it. One who put nothing down, or whose hold lapsed, leaves an unpaid notice.
      const pr = this.db.prepare("select * from promises where member_id = ? order by id desc limit 1").get(member) as PromiseRow | undefined;
      if (pr?.state === "HELD" || pr?.state === "KEEPING") throw new UserError("the missed promise is still being kept; ask again shortly", 503);
      const paid = pr?.state === "KEPT" ? pr.id : null;
      const state = cur.state === "BACKUP" ? "WAITING" : paid ? "OWED" : "UNMADE";
      this.db.prepare("insert into draw_misses (member_id, circle_id, seat) values (?, ?, ?)").run(member, c.id, seat);
      const r = this.db.prepare(
        `insert into waiting (circle_id, member_id, draw_key, card, backup_key, review_key, promise_id, state, created_at) values (?, null, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(c.id, d.seatKey(who), card, d.seatKey(who), d.seatSigningKey(who), paid, state, now);
      noteCircle(this.db, c.id, cur.state, "api", { waiting: Number(r.lastInsertRowid), unpaid: paid ? undefined : true });
      return { ok: true };
    });
  }

  /** The person waiting says so, signing with the seat's own key. From here the hub knows who to pay. */
  async claim(c: CircleRow, m: MemberRow, p: any) {
    this.need(c);
    const w = this.db.prepare("select id, member_id, draw_key, review_key from waiting where id = ? and circle_id = ?").get(Number(p?.waitingId), c.id) as
      { id: number; member_id: number | null; draw_key: Hex; review_key: Hex } | undefined;
    if (!w) throw new UserError("no such notice", 404);
    if (w.member_id === m.id) return { ok: true };
    if (w.member_id != null || m.state !== "IN") throw new UserError("that notice is someone else's", 403);
    if (!SIG.test(p.seatSig ?? "") || !(await verify(w.review_key, d.claimSeatMessage(c.cid, m.ivk, w.draw_key), p.seatSig))) throw new UserError("that seat isn't yours", 403);
    const r = this.db.prepare("update waiting set member_id = ? where id = ? and member_id is null and not exists (select 1 from waiting where member_id = ?)").run(m.id, w.id, m.id);
    if (r.changes !== 1) throw new UserError("that notice is someone else's", 403);
    return { ok: true };
  }
}

// ---------- small helpers ----------

const parsed = <T>(s: string | null): T | null => (s == null ? null : JSON.parse(s));
function pointOf(h: unknown, name: string) {
  try {
    if (typeof h !== "string" || !HEX32.test(h)) throw new Error();
    const p = d.point(h);
    if (p.is0()) throw new Error();
    return p;
  } catch {
    throw new UserError(`${name} must be a point`);
  }
}
function points(l: unknown, n: number) {
  if (!Array.isArray(l) || l.length !== n) throw new UserError(`expected ${n} shares`);
  return l.map((x) => {
    try { return d.point(String(x)); } catch { throw new UserError("a share isn't a point"); }
  });
}
/** Sizes and shapes first, before anything slow. */
function shape(raw: any): Step & { cardBytes: Uint8Array | null } {
  if (!raw || typeof raw !== "object") throw new UserError("this circle needs a newer version of the app; reload the page", 426);
  if (!Number.isSafeInteger(raw.version) || raw.version < 0) throw new UserError("draw.version is required");
  if (!ENTRY.test(raw.entry ?? "") || !SIG.test(raw.sig ?? "")) throw new UserError("draw.entry and draw.sig are required");
  if (!Array.isArray(raw.list) || raw.list.length > MAX_ENTRIES || raw.list.some((x: unknown) => typeof x !== "string" || !ENTRY.test(x))) throw new UserError("draw.list must be a list of entries");
  if (!raw.entryProof || !raw.proof) throw new UserError("draw.entryProof and draw.proof are required");
  let cardBytes: Uint8Array | null = null;
  if (raw.card != null) {
    cardBytes = typeof raw.card === "string" ? new Uint8Array(Buffer.from(raw.card, "base64")) : new Uint8Array(0);
    if (cardBytes.length !== LOCKED_CARD_BYTES) throw new UserError(`a locked card is ${LOCKED_CARD_BYTES} bytes`);
  }
  return { ...raw, cardBytes };
}
