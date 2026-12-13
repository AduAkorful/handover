// One member's app. It works only while they're there: joining, and later whenever they look.
import { concat, fromHex, generateEd25519, generateX25519, type Hex, type KeyPair, sign, toHex, verify } from "../../packages/crypto/src/handover.ts";
import { openFrom, pad, unpad } from "../../packages/crypto/src/circles.ts";
import type { Hub, Join } from "./hub.ts";
import * as s from "./shuffle.ts";

export const CARD_BYTES = 4096;
const CARD_AAD = "circles/v2/card-share";
const te = new TextEncoder(), td = new TextDecoder();
const toB64 = (b: Uint8Array) => { let o = ""; for (let i = 0; i < b.length; i += 8192) o += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(o); };
const fromB64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
const whoIs = (cid: string, ivk: Hex) => concat(fromHex(cid, 16), fromHex(ivk, 32));
const entries = (l: Hex[]) => l.map((x) => s.entryFrom(fromHex(x, 128)));
export type View = Awaited<ReturnType<Hub["view"]>>;
export interface Api {
  view(): Promise<View>;
  audit(): Promise<{ history: Hex[][]; proofs: s.ShuffleProof[] }>;
  join(j: Join): Promise<{ id: number }>;
  seats(shares: Hex[], proof: { c: string; z: string }): Promise<unknown>;
  missed(id: number, share: Hex, proof: { c: string; z: string }): Promise<{ waiting: number }>;
  leave(id: number, seat: Hex, r1: string, sig: Hex): Promise<unknown>;
}
/** What stays on the device between visits. */
export interface Saved { cid: string; key: Hex; name: string; id: number; draw: KeyPair; ivk: KeyPair; seat: Hex; r1: string; out: Hex }

async function lockFor(v: View, key: Hex) {
  const c = await s.circleScalar(fromHex(key, 32), v.cid), lock = new s.Lock(v.cid, s.point(v.hub), s.G.multiply(c));
  if (!(await s.checkHub(lock, v.hubProof))) throw new Untrusted("the hub's lock isn't its own");
  return { c, lock };
}

export async function buildJoin(v: View, key: Hex, name: string, wish: string, ids?: { draw: KeyPair; ivk: KeyPair }) {
  const draw = ids?.draw ?? (await generateX25519()), ivk = ids?.ivk ?? (await generateEd25519());
  const { lock } = await lockFor(v, key), who = whoIs(v.cid, ivk.publicKey), seat = s.seatPoint(draw.privateKey);
  const { entry, proof, mine } = await s.makeEntry(lock, who, seat);
  const from = [...entries(v.list), entry], shuffled = await s.shuffleList(lock, who, from), out = await s.listHash(shuffled.to);
  const join: Join = {
    version: v.version, name, ivk: ivk.publicKey, entry: toHex(s.entryBytes(entry)), entryProof: proof,
    list: shuffled.to.map((e) => toHex(s.entryBytes(e))), proof: shuffled.proof,
    card: toB64(await s.lockCard(mine.card, v.cid, pad(te.encode(wish), CARD_BYTES))),
    sig: await sign(ivk, s.stepMessage(v.cid, v.version, await s.listHash(entries(v.list)), s.entryBytes(entry), out)),
  };
  return { join, saved: { cid: v.cid, key, name, id: -1, draw, ivk, seat: s.hex(seat), r1: mine.r1.toString(16), out: toHex(out) } as Saved };
}

/** Join. If someone else joined meanwhile, shuffle the newer list instead. */
export async function join(api: Api, key: Hex, name: string, wish: string): Promise<Saved & { tries: number }> {
  for (let tries = 1; ; tries++) {
    const { join, saved } = await buildJoin(await api.view(), key, name, wish);
    try { return { ...saved, id: (await api.join(join)).id, tries }; } catch (e: any) { if (e.status !== 409 || !/just now/.test(e.message) || tries > 200) throw e; }
  }
}

export class Untrusted extends Error {}
/** Everyone's signed step, in order, each starting where the last one ended, with my own among them. */
export async function checkSteps(me: Saved, v: View) {
  let before = toHex(await s.listHash([]));
  if (v.steps.length !== v.members.length) throw new Untrusted("a step is missing");
  for (const [i, x] of v.steps.entries()) {
    const m = v.members[i];
    if (x.member !== i || m.id !== i || x.before !== before) throw new Untrusted(`step ${i} doesn't follow the one before`);
    if (!(await verify(m.ivk, s.stepMessage(v.cid, i, fromHex(x.before, 32), fromHex(m.entry, 128), fromHex(x.after, 32)), x.sig))) throw new Untrusted(`step ${i} isn't signed`);
    before = x.after;
  }
  if (before !== toHex(await s.listHash(entries(v.list)))) throw new Untrusted("the last list isn't the one that was signed");
  if (v.members[me.id]?.ivk !== me.ivk.publicKey || v.steps[me.id].after !== me.out) throw new Untrusted("my own shuffle was swapped");
}
/**
 * Before taking the circle's lock off, check every entry and shuffle again. The hub checked them as
 * people joined, but a dishonest hub can add a fake member whose seat is tied to someone else's.
 */
export async function checkAll(api: Api, lock: s.Lock, v: View) {
  const { history, proofs } = await api.audit();
  let from: s.Entry[] = [];
  for (const [i, m] of v.members.entries()) {
    const who = whoIs(v.cid, m.ivk), mine = entries([m.entry])[0], to = entries(history[i + 1]);
    if (toHex(await s.listHash(to)) !== v.steps[i].after) throw new Untrusted(`list ${i} isn't the one that was signed`);
    if (!(await s.checkEntry(lock, who, mine, m.entryProof))) throw new Untrusted(`entry ${i} isn't that person's own`);
    if (!(await s.checkShuffle(lock, who, [...from, mine], to, proofs[i]))) throw new Untrusted(`shuffle ${i} changed the list`);
    from = to;
  }
}

/** Look at the circle once sign-ups have closed: who do I make for, and what would they like? */
export async function look(api: Api, me: Saved, checks = { all: true }) {
  let v = await api.view();
  if (v.open) return null;
  await checkSteps(me, v);
  const { c, lock } = await lockFor(v, me.key), l = entries(v.list);
  const mine = l.map((e) => s.share(c, e.a1)), gone = new Set(v.members.map((m) => m.left).filter(Boolean));
  const first = !v.seats;
  if (first) {
    if (checks.all) await checkAll(api, lock, v);
    await api.seats(mine.map(s.hex), await s.proveShares(c, s.G.multiply(c), l.map((e) => e.a1), mine)); v = await api.view();
  }
  const seats = l.map((e, i) => s.hex(e.b1.subtract(s.point(v.shares[i])).subtract(mine[i]))).filter((x) => !gone.has(x));
  if (JSON.stringify(seats) !== JSON.stringify(v.seats)) throw new Untrusted("the seats don't match the locked list");
  if (seats.filter((x) => x === me.seat).length !== 1) throw new Untrusted("I'm not in the draw");
  const seat = seats.indexOf(me.seat), person = (seat + 1) % seats.length;
  const wish = await wishOf(me.draw, c, v, v.cardShares.find((x) => x.seat === person)!.sealed);
  return { seat, person, of: seats.length, personKey: s.seatKey(s.point(seats[person])), wish, first };
}
export async function wishOf(reader: KeyPair, c: bigint, v: View, sealed: string) {
  const b = await openFrom(reader, fromB64(sealed), CARD_AAD, v.cid);
  const card = s.point(toHex(b.slice(32))).subtract(s.share(c, s.point(toHex(b.slice(0, 32)))));
  const t = await s.findCard(card, v.cid, v.cards.map(fromB64));
  return t && td.decode(unpad(t));
}

export async function leave(api: Api, me: Saved) {
  await api.leave(me.id, me.seat, me.r1, await sign(me.ivk, te.encode(`leave ${me.cid} ${me.seat}`)));
}

/** Someone missed. Any member's app can work out who was counting on them, without naming them. */
export async function findWaiting(api: Api, me: Saved, missed: number) {
  const v = await api.view();
  await checkSteps(me, v);
  if (missed === me.id) throw new Untrusted("I didn't miss");
  const { c } = await lockFor(v, me.key), a = entries([v.members[missed].entry])[0].a1, sh = s.share(c, a);
  return api.missed(missed, s.hex(sh), await s.proveShares(c, s.G.multiply(c), [a], [sh]));
}
