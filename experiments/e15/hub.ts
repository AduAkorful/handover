// The backend's side of the draw. Everything it ever holds about a circle is in `Hub`, so the
// attacks in attacks.ts can use all of it.
import { concat, fromHex, type Hex, sha256, toHex, verify } from "../../packages/crypto/src/handover.ts";
import { sealTo } from "../../packages/crypto/src/circles.ts";
import * as s from "./shuffle.ts";

const te = new TextEncoder();
export interface Member { id: number; name: string; ivk: Hex; entry: Hex; entryProof: s.EntryProof; card: string; left?: Hex }
export interface Step { member: number; before: Hex; after: Hex; sig: Hex }
export interface Join { version: number; name: string; ivk: Hex; entry: Hex; entryProof: s.EntryProof; list: Hex[]; proof: s.ShuffleProof; card: string; sig: Hex }

export class Refused extends Error { readonly status: number; constructor(m: string, status = 400) { super(m); this.status = status; } }
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const entries = (l: Hex[]) => l.map((x) => s.entryFrom(fromHex(x, 128)));
export const CARD_AAD = "circles/v2/card-share";
/** Who is joining: ties every proof to this person in this circle. */
export const whoIs = (cid: string, ivk: Hex) => concat(fromHex(cid, 16), fromHex(ivk, 32));

export class Hub {
  readonly lock: s.Lock;
  readonly h: bigint;
  list: Hex[] = [];
  members: Member[] = [];
  steps: Step[] = [];
  /** Every list and every proof, so whoever takes the circle's lock off can check all of it. */
  history: Hex[][] = [[]];
  proofs: s.ShuffleProof[] = [];
  open = true;
  shares: Hex[] = [];
  record: Hex | null = null;
  seats: Hex[] | null = null;
  cards: { seat: number; sealed: string }[] = [];
  missed: { member: number; share: Hex; seat?: number }[] = [];

  readonly cid: string;
  readonly circlePub: Hex;

  constructor(cid: string, circlePub: Hex, h = s.randomScalar()) {
    this.cid = cid; this.circlePub = circlePub; this.h = h;
    this.lock = new s.Lock(cid, s.G.multiply(h), s.point(circlePub));
  }

  /** What anyone in the circle may read. Cards are in the order of their hashes, without names. */
  async view() {
    const cards = await Promise.all(this.members.filter((m) => !m.left).map(async (m) => ({ k: toHex(await sha256(Buffer.from(m.card, "base64"))), c: m.card })));
    return {
      cid: this.cid, hub: s.hex(this.lock.hub), hubProof: await s.proveHub(this.h, this.cid, this.lock.circle), open: this.open, version: this.steps.length, list: this.list,
      members: this.members.map((m) => ({ id: m.id, name: m.name, ivk: m.ivk, entry: m.entry, entryProof: m.entryProof, left: m.left ?? null })), steps: this.steps,
      shares: this.shares, record: this.record, seats: this.seats, cardShares: this.cards, missed: this.missed,
      cards: this.open ? [] : cards.sort((a, b) => (a.k < b.k ? -1 : 1)).map((x) => x.c),
    };
  }

  audit() { return { history: this.history, proofs: this.proofs }; }

  async join(j: Join) {
    if (!this.open) throw new Refused("sign-ups have closed", 409);
    if (j.version !== this.steps.length) throw new Refused("someone joined just now", 409);
    if (this.members.some((m) => m.ivk === j.ivk)) throw new Refused("already in", 409);
    const who = whoIs(this.cid, j.ivk), mine = entries([j.entry])[0], from = [...entries(this.list), mine], to = entries(j.list);
    if (!(await s.checkEntry(this.lock, who, mine, j.entryProof))) throw new Refused("that entry isn't this person's own");
    if (!(await s.checkShuffle(this.lock, who, from, to, j.proof))) throw new Refused("that list isn't the old one, shuffled");
    const before = await s.listHash(from.slice(0, -1)), after = await s.listHash(to);
    if (!(await verify(j.ivk, s.stepMessage(this.cid, j.version, before, fromHex(j.entry, 128), after), j.sig))) throw new Refused("not signed");
    if (j.version !== this.steps.length || !this.open) throw new Refused("someone joined just now", 409); // checking took a while
    const id = this.members.length;
    this.members.push({ id, name: j.name, ivk: j.ivk, entry: j.entry, entryProof: j.entryProof, card: j.card });
    this.steps.push({ member: id, before: toHex(before), after: toHex(after), sig: j.sig });
    this.list = j.list;
    this.history.push(j.list);
    this.proofs.push(j.proof);
    return { id };
  }

  /** Someone leaving shows which seat was theirs. It stays in the list and is skipped at the end. */
  async leave(id: number, seat: Hex, r1: string, sig: Hex) {
    const m = this.members[id];
    if (!this.open || !m || m.left) throw new Refused("can't leave now", 409);
    if (!(await verify(m.ivk, te.encode(`leave ${this.cid} ${seat}`), sig))) throw new Refused("not signed");
    const e = entries([m.entry])[0], r = BigInt(`0x${r1}`);
    if (!e.a1.equals(s.G.multiply(r)) || !e.b1.equals(s.point(seat).add(this.lock.H.multiply(r)))) throw new Refused("that wasn't their seat");
    m.left = seat;
  }

  /** Sign-ups closed. Needs nobody: takes the hub's lock off the seats and fixes the record. */
  async close() {
    this.open = false;
    this.shares = entries(this.list).map((e) => s.hex(s.share(this.h, e.a1)));
    this.record = toHex(await sha256(concat(te.encode("circles/v2/hat"), fromHex(this.cid, 16), await s.listHash(entries(this.list)),
      ...this.shares.map((x) => fromHex(x, 32)), ...this.members.flatMap((m) => (m.left ? [fromHex(m.left, 32)] : [])))));
  }

  /** The first person to look takes the circle's lock off and posts the seats, with a proof. */
  async postSeats(circleShares: Hex[], proof: { c: string; z: string }) {
    if (this.open) throw new Refused("not yet", 409);
    if (this.seats) return;
    const l = entries(this.list), cs = circleShares.map(s.point);
    if (!(await s.checkShares(this.lock.circle, l.map((e) => e.a1), cs, proof))) throw new Refused("those seats are wrong");
    const gone = new Set(this.members.flatMap((m) => (m.left ? [m.left] : [])));
    const kept = l.map((e, i) => ({ e, seat: s.hex(e.b1.subtract(s.point(this.shares[i])).subtract(cs[i])) })).filter((x) => !gone.has(x.seat));
    const seats = kept.map((x) => x.seat), n = seats.length;
    if (new Set(seats).size !== n) throw new Refused("a seat is there twice");
    // Each card's key loses the hub's lock only for the person making for that seat.
    this.cards = await Promise.all(kept.map(async (x, i) => ({ seat: i, sealed: b64(await this.cardShareFor(x.e, seats[(i - 1 + n) % n])) })));
    this.seats = seats;
  }
  private cardShareFor(e: s.Entry, reader: Hex) {
    return sealTo(s.seatKey(s.point(reader)), concat(e.a2.toBytes(), e.b2.subtract(s.share(this.h, e.a2)).toBytes()), CARD_AAD, this.cid);
  }

  /** Sealing closed and this member has no piece: let the circle see which seat was theirs. */
  miss(id: number) {
    this.missed.push({ member: id, share: s.hex(s.share(this.h, entries([this.members[id].entry])[0].a1)) });
  }
  /** Anyone in the circle works that seat out, so the person after it can get a backup. */
  async postMissed(id: number, circleShare: Hex, proof: { c: string; z: string }) {
    const m = this.missed.find((x) => x.member === id);
    if (!m || !this.seats) throw new Refused("nothing missed there", 404);
    const e = entries([this.members[id].entry])[0], c = s.point(circleShare);
    if (!(await s.checkShares(this.lock.circle, [e.a1], [c], proof))) throw new Refused("that seat is wrong");
    m.seat = this.seats.indexOf(s.hex(e.b1.subtract(s.point(m.share)).subtract(c)));
    return { waiting: (m.seat + 1) % this.seats.length };
  }
}
