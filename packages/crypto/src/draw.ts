// The draw for loop circles: it's finished by the time sign-ups close, so nobody has to come back
// for it. Each member shuffles the locked list once, as they join. The list has two locks: the
// circle key c (from the invite link, never at the hub) and the hub's h. Every entry is ElGamal
// under H = cG + hG in ristretto255, so anyone can re-lock and shuffle it without reading it.
//
//   joining   in + my entry → shuffle, re-lock → out, with a proof that nothing else changed
//   closing   the hub takes off h and writes the record. No member is needed
//   after     whoever opens the app first takes off c and posts the seats, with a proof
//
// What it doesn't stop: the hub and any one member together can read the draw.
// First tested in experiments/e15, which still attacks this file. Not reviewed by an expert yet.
import { pippenger } from "@noble/curves/abstract/curve.js";
import { ed25519, ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
import { aeadOpen, aeadSeal, concat, fromHex, type Hex, hkdfAesKey, sha256, toHex, u64be } from "./handover.ts";
import { shuffle } from "./circles.ts";

const P = ristretto255.Point;
type Pt = InstanceType<typeof P>;
export const L = P.Fn.ORDER;
const te = new TextEncoder();
const D = "circles/v2/";
export const G = P.BASE;

const mod = (a: bigint) => ((a % L) + L) % L;
const toInt = (b: Uint8Array) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
export const randomScalar = (): bigint => { for (;;) { const n = mod(toInt(crypto.getRandomValues(new Uint8Array(64)))); if (n) return n; } };
const mul = (p: Pt, n: bigint) => (n === 0n ? P.ZERO : p.multiply(n));
const mulPublic = (p: Pt, n: bigint) => (n === 0n ? P.ZERO : p.multiplyUnsafe(n));
const sha512 = async (...parts: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest("SHA-512", concat(...parts) as BufferSource));
const toScalar = async (...parts: Uint8Array[]) => mod(toInt(await sha512(...parts)));
const u16 = (n: number) => new Uint8Array([n >>> 8, n]);
const u32 = (n: number) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);

// ---------- seats are ordinary X25519 keys ----------

/** The list works in ristretto255; pieces are sealed with X25519. k is clamped, so k/8 is whole. */
export function seatPoint(x25519Private: Hex): Pt {
  const b = fromHex(x25519Private, 32).slice();
  b[0] &= 248; b[31] &= 127; b[31] |= 64;
  return mul(G, mod(toInt(b) / 8n));
}
/** Times 8 clears the part ristretto leaves open, and gives back exactly the clamped key's point. */
const edwards = (p: Pt) => ed25519.Point.fromBytes((p as any).ep.toBytes()).multiplyUnsafe(8n).toBytes();
/** The X25519 public key for a seat. */
export const seatKey = (p: Pt): Hex => toHex(ed25519.utils.toMontgomery(edwards(p)));
/** The Ed25519 public key for the same seat, so whoever sits there can sign without saying who they are. */
export const seatSigningKey = (p: Pt): Hex => toHex(edwards(p));

/** An ordinary Ed25519 signature under seatSigningKey, made with the seat's X25519 private key. */
export async function signWithSeat(x25519Private: Hex, message: Uint8Array): Promise<Hex> {
  const b = fromHex(x25519Private, 32).slice();
  b[0] &= 248; b[31] &= 127; b[31] |= 64;
  const a = mod(toInt(b)), B = ed25519.Point.BASE, A = B.multiply(a).toBytes();
  const r = await toScalar(te.encode(`${D}seat-sig`), crypto.getRandomValues(new Uint8Array(64)), b, message);
  const R = B.multiply(r).toBytes(), k = await toScalar(R, A, message);
  return toHex(concat(R, littleEndian(mod(r + k * a))));
}
const littleEndian = (n: bigint) => Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * i)) & 255n));

// ---------- the locks ----------

/** c from the circle key in the invite link. */
export const circleScalar = (circleKey: Uint8Array, cid: string) => toScalar(te.encode(`${D}lock`), fromHex(cid, 16), circleKey);
export class Lock {
  readonly H: Pt;
  readonly cid: string;
  readonly hub: Pt;
  readonly circle: Pt;
  constructor(cid: string, hub: Pt, circle: Pt) {
    this.cid = cid; this.hub = hub; this.circle = circle;
    this.H = hub.add(circle);
    this.H.precompute(8, false);
  }
  context() { return concat(fromHex(this.cid, 16), this.hub.toBytes(), this.circle.toBytes()); }
}
G.precompute(8, false);

/** A locked seat and a locked card key. */
export interface Entry { a1: Pt; b1: Pt; a2: Pt; b2: Pt }
export const entryBytes = (e: Entry) => concat(e.a1.toBytes(), e.b1.toBytes(), e.a2.toBytes(), e.b2.toBytes());
export function entryFrom(b: Uint8Array): Entry {
  if (b.length !== 128) throw new Error("an entry is 128 bytes");
  const at = (i: number) => P.fromBytes(b.slice(i * 32, i * 32 + 32));
  return { a1: at(0), b1: at(1), a2: at(2), b2: at(3) };
}
export const entryHex = (e: Entry) => toHex(entryBytes(e));
export const entryOf = (h: string) => entryFrom(fromHex(h, 128));
export const listHash = (l: Entry[]) => sha256(concat(u32(l.length), ...l.map(entryBytes)));

const relock = (lock: Lock, e: Entry, r1: bigint, r2: bigint): Entry =>
  ({ a1: e.a1.add(mul(G, r1)), b1: e.b1.add(mul(lock.H, r1)), a2: e.a2.add(mul(G, r2)), b2: e.b2.add(mul(lock.H, r2)) });

// ---------- my entry ----------

export interface Mine { seat: Pt; card: Pt; r1: bigint; r2: bigint }
export interface EntryProof { c: string; z1: string; z2: string }
/** Locks my seat and card key, and proves I made them, so nobody can enter a copy of someone else's. */
export async function makeEntry(lock: Lock, who: Uint8Array, seat: Pt): Promise<{ entry: Entry; proof: EntryProof; mine: Mine }> {
  const r1 = randomScalar(), r2 = randomScalar(), card = mul(G, randomScalar());
  const entry = { a1: mul(G, r1), b1: seat.add(mul(lock.H, r1)), a2: mul(G, r2), b2: card.add(mul(lock.H, r2)) };
  const k1 = randomScalar(), k2 = randomScalar();
  const c = await toScalar(te.encode(`${D}entry`), lock.context(), who, entryBytes(entry), mul(G, k1).toBytes(), mul(G, k2).toBytes());
  return { entry, mine: { seat, card, r1, r2 }, proof: { c: c.toString(16), z1: mod(k1 + c * r1).toString(16), z2: mod(k2 + c * r2).toString(16) } };
}
/**
 * The hub shows it knows h. Without this it could wait for C and answer with X - C, where it knows
 * x: the circle's lock would cancel out and the hub could read the whole list alone.
 */
export async function proveHub(h: bigint, cid: string, circle: Pt) {
  const pub = mul(G, h), k = randomScalar(), c = await toScalar(te.encode(`${D}hub`), fromHex(cid, 16), circle.toBytes(), pub.toBytes(), mul(G, k).toBytes());
  return { c: c.toString(16), z: mod(k + c * h).toString(16) };
}
export async function checkHub(lock: Lock, p: { c: string; z: string }) {
  const c = num(p.c), t = mulPublic(G, num(p.z)).subtract(mulPublic(lock.hub, c));
  return c === (await toScalar(te.encode(`${D}hub`), fromHex(lock.cid, 16), lock.circle.toBytes(), lock.hub.toBytes(), t.toBytes()));
}

const num = (s: unknown) => { if (typeof s !== "string" || !/^[0-9a-f]{1,64}$/.test(s)) throw new Error("bad number"); const n = BigInt(`0x${s}`); if (n >= L) throw new Error("bad number"); return n; };
export async function checkEntry(lock: Lock, who: Uint8Array, e: Entry, p: EntryProof) {
  const c = num(p.c), z1 = num(p.z1), z2 = num(p.z2);
  const t = (a: Pt, z: bigint) => mulPublic(G, z).subtract(mulPublic(a, c)).toBytes();
  return c === (await toScalar(te.encode(`${D}entry`), lock.context(), who, entryBytes(e), t(e.a1, z1), t(e.a2, z2)));
}

// ---------- shuffling, with a proof ----------
// Terelius and Wikström's proof of a shuffle, as set out by Haenni, Locher, Koenig and Dubuis
// ("Pseudo-Code Algorithms for Verifiable Re-Encryption Mix-Nets", 2017), with two ciphertexts per
// entry moved by the same permutation. It shows `to` is `from`, re-locked and reordered, and nothing
// else, without showing the order. Written new here.

/** to[i] = from[perm[i]], locked again with r1[i] and r2[i]. */
export interface Way { perm: number[]; r1: bigint[]; r2: bigint[] }
export const freshWay = (n: number): Way => ({ perm: shuffle([...Array(n).keys()]), r1: Array.from({ length: n }, randomScalar), r2: Array.from({ length: n }, randomScalar) });
export const walk = (lock: Lock, from: Entry[], w: Way) => w.perm.map((p, i) => relock(lock, from[p], w.r1[i], w.r2[i]));

/** Points nobody knows a relation between: [0] is the chain's start, the rest one per entry. */
const bases: Pt[] = [];
function base(i: number): Pt {
  while (bases.length <= i) bases.push(ristretto255_hasher.hashToCurve(concat(te.encode(`${D}base`), u32(bases.length))) as Pt);
  return bases[i];
}
base(0).precompute(8, false);
const sum = (xs: bigint[]) => mod(xs.reduce((a, b) => a + b, 0n));
const dot = (a: bigint[], b: bigint[]) => mod(a.reduce((n, x, i) => n + x * b[i], 0n));
const msm = (ps: Pt[], ks: bigint[]): Pt => pippenger(P as any, ps as any, ks.map(mod)) as Pt;

export interface ShuffleProof { c: Hex[]; chain: Hex[]; t: Hex[]; tc: Hex[]; s: string[]; sc: string[]; sp: string[] }

const statement = async (lock: Lock, who: Uint8Array, from: Entry[], to: Entry[], c: Uint8Array[]) =>
  sha512(te.encode(`${D}shuffle`), lock.context(), who, await listHash(from), await listHash(to), ...c);
const weights = (seed: Uint8Array, n: number) => Promise.all(Array.from({ length: n }, (_, i) => toScalar(seed, te.encode("u"), u32(i))));

export async function shuffleList(lock: Lock, who: Uint8Array, from: Entry[]): Promise<{ to: Entry[]; proof: ShuffleProof }> {
  const way = freshWay(from.length), to = walk(lock, from, way);
  return { to, proof: await proveShuffle(lock, who, from, to, way) };
}

export async function proveShuffle(lock: Lock, who: Uint8Array, from: Entry[], to: Entry[], way: Way): Promise<ShuffleProof> {
  const n = from.length, each = [...Array(n).keys()];
  // Commit to the permutation: c[perm[i]] hides base i.
  const r = each.map(randomScalar), c: Pt[] = [];
  way.perm.forEach((p, i) => { c[p] = mul(G, r[p]).add(base(i + 1)); });
  const cb = c.map((x) => x.toBytes()), seed = await statement(lock, who, from, to, cb);
  const u = await weights(seed, n), up = way.perm.map((p) => u[p]);
  // A chain of commitments to the weights' running product: the same in either order.
  const rc = each.map(randomScalar), R: bigint[] = [], U: bigint[] = [];
  each.forEach((i) => { R[i] = mod(rc[i] + up[i] * (i ? R[i - 1] : 0n)); U[i] = mod(up[i] * (i ? U[i - 1] : 1n)); });
  const chain = each.map((i) => mul(G, R[i]).add(mul(base(0), U[i])));
  const v: bigint[] = Array(n).fill(1n);
  for (let i = n - 2; i >= 0; i--) v[i] = mod(up[i + 1] * v[i + 1]);

  const w = [0, 1, 2, 3, 4].map(randomScalar), wc = each.map(randomScalar), wp = each.map(randomScalar);
  const t = [
    mul(G, w[0]), mul(G, w[1]), mul(G, w[2]).add(msm(each.map((i) => base(i + 1)), wp)),
    msm(to.map((e) => e.b1), wp).subtract(mul(lock.H, w[3])), msm(to.map((e) => e.a1), wp).subtract(mul(G, w[3])),
    msm(to.map((e) => e.b2), wp).subtract(mul(lock.H, w[4])), msm(to.map((e) => e.a2), wp).subtract(mul(G, w[4])),
  ];
  const tc = each.map((i) => mul(G, mod(wc[i] + wp[i] * (i ? R[i - 1] : 0n))).add(mul(base(0), mod(wp[i] * (i ? U[i - 1] : 1n)))));
  const [hb, tb, tcb] = [chain, t, tc].map((l) => l.map((x) => x.toBytes()));
  const ch = await toScalar(seed, te.encode("c"), ...hb, ...tb, ...tcb);
  const z = (a: bigint, b: bigint) => mod(a + ch * b).toString(16);
  return {
    c: cb.map(toHex), chain: hb.map(toHex), t: tb.map(toHex), tc: tcb.map(toHex),
    s: [z(w[0], sum(r)), z(w[1], dot(rc, v)), z(w[2], dot(r, u)), z(w[3], dot(way.r1, up)), z(w[4], dot(way.r2, up))],
    sc: each.map((i) => z(wc[i], rc[i])), sp: each.map((i) => z(wp[i], up[i])),
  };
}

export async function checkShuffle(lock: Lock, who: Uint8Array, from: Entry[], to: Entry[], p: ShuffleProof): Promise<boolean> {
  const n = from.length, each = [...Array(n).keys()];
  if (!n || to.length !== n || [p.c, p.chain, p.tc, p.sc, p.sp].some((x) => !Array.isArray(x) || x.length !== n) || p.t?.length !== 7 || p.s?.length !== 5) return false;
  const [cb, hb, tb, tcb] = [p.c, p.chain, p.t, p.tc].map((l) => l.map((x) => fromHex(x, 32)));
  const [c, chain, t, tc] = [cb, hb, tb, tcb].map((l) => l.map((x) => P.fromBytes(x)));
  const s = p.s.map(num), sc = p.sc.map(num), sp = p.sp.map(num);
  const seed = await statement(lock, who, from, to, cb), u = await weights(seed, n);
  const ch = await toScalar(seed, te.encode("c"), ...hb, ...tb, ...tcb);
  const bs = each.map((i) => base(i + 1)), neg = u.map((x) => -x * ch), is = (a: Pt, b: Pt) => a.equals(b);
  const add = (l: Pt[]) => l.reduce((a, b) => a.add(b), P.ZERO);
  const row = (f: (e: Entry) => Pt, key: Pt, z: bigint) => msm([...from.map(f), ...to.map(f)], [...neg, ...sp]).subtract(mulPublic(key, z));
  if (!is(t[0], mulPublic(G, s[0]).subtract(mulPublic(add(c).subtract(add(bs)), ch)))) return false;
  if (!is(t[1], mulPublic(G, s[1]).subtract(mulPublic(chain[n - 1].subtract(mulPublic(base(0), u.reduce((a, b) => mod(a * b), 1n))), ch)))) return false;
  if (!is(t[2], mulPublic(G, s[2]).add(msm([...c, ...bs], [...neg, ...sp])))) return false;
  if (!is(t[3], row((e) => e.b1, lock.H, s[3])) || !is(t[4], row((e) => e.a1, G, s[3]))) return false;
  if (!is(t[5], row((e) => e.b2, lock.H, s[4])) || !is(t[6], row((e) => e.a2, G, s[4]))) return false;
  // Every link of the chain at once, under weights picked now: a bad link passes 1 time in 2^252.
  const k = each.map(randomScalar), prev = each.map((i) => (i ? chain[i - 1] : base(0)));
  return is(mulPublic(G, dot(k, sc)), msm([...tc, ...chain, ...prev], [...k, ...k.map((x) => x * ch), ...k.map((x, i) => -x * sp[i])]));
}

// ---------- taking the locks off ----------

/** One holder's part of unlocking a point locked with a. */
export const share = (secret: bigint, a: Pt) => mul(a, secret);

/** Proof that every share was made with the same secret as `pub`, without showing it. */
export interface SharesProof { c: string; z: string }
export async function proveShares(secret: bigint, pub: Pt, as: Pt[], shares: Pt[]): Promise<SharesProof> {
  const [a, s] = await fold(pub, as, shares), k = randomScalar();
  const c = await toScalar(te.encode(`${D}shares`), pub.toBytes(), a.toBytes(), s.toBytes(), mul(G, k).toBytes(), mul(a, k).toBytes());
  return { c: c.toString(16), z: mod(k + c * secret).toString(16) };
}
export async function checkShares(pub: Pt, as: Pt[], shares: Pt[], p: SharesProof) {
  if (as.length !== shares.length) return false;
  const [a, s] = await fold(pub, as, shares), c = num(p.c), z = num(p.z);
  const t1 = mulPublic(G, z).subtract(mulPublic(pub, c)), t2 = mulPublic(a, z).subtract(mulPublic(s, c));
  return c === (await toScalar(te.encode(`${D}shares`), pub.toBytes(), a.toBytes(), s.toBytes(), t1.toBytes(), t2.toBytes()));
}
async function fold(pub: Pt, as: Pt[], shares: Pt[]): Promise<[Pt, Pt]> {
  const seed = await sha512(te.encode(`${D}fold`), pub.toBytes(), ...as.map((x) => x.toBytes()), ...shares.map((x) => x.toBytes()));
  const w = await Promise.all(as.map((_, i) => toScalar(seed, u32(i))));
  return [msm(as, w), msm(shares, w)];
}

// ---------- wish cards ----------

const cardAad = (cid: string) => concat(te.encode(`${D}card`), fromHex(cid, 16));
const cardKey = (card: Pt, cid: string) => hkdfAesKey(card.toBytes(), cardAad(cid));
export const lockCard = async (card: Pt, cid: string, padded: Uint8Array) => aeadSeal(await cardKey(card, cid), padded, cardAad(cid));
/** Cards carry no name: the maker tries each one, and theirs opens. */
export async function findCard(card: Pt, cid: string, blobs: Uint8Array[]) {
  const k = await cardKey(card, cid);
  for (const b of blobs) try { return await aeadOpen(k, b, cardAad(cid)); } catch { /* someone else's */ }
  return null;
}

/** What the hub gives the person making for a seat: that card's lock with only the circle's half left. */
export const halfCard = (h: bigint, e: Entry) => concat(e.a2.toBytes(), e.b2.subtract(share(h, e.a2)).toBytes());
export const CARD_HALF = `${D}card-share`;
export function cardFrom(half: Uint8Array, c: bigint): Pt {
  if (half.length !== 64) throw new Error("half a card lock is 64 bytes");
  return P.fromBytes(half.slice(32)).subtract(share(c, P.fromBytes(half.slice(0, 32))));
}

// ---------- what people sign, and the record ----------

/** Who is joining: ties every proof to this person in this circle. */
export const whoIs = (cid: string, ivk: string) => concat(fromHex(cid, 16), fromHex(ivk, 32));

/** Signed by whoever shuffled: the list they were given, the entry they added, the list they left. */
export const stepMessage = (cid: string, at: number, before: Uint8Array, entry: Uint8Array, after: Uint8Array) =>
  concat(te.encode(`${D}step`), fromHex(cid, 16), u32(at), before, entry, after);
/** Signed with a seat's own key: "the notice about this missed piece is mine, and I'm this member". */
export const claimSeatMessage = (cid: string, ivk: string, seat: string) =>
  concat(te.encode(`${D}claim-seat`), fromHex(cid, 16), fromHex(ivk, 32), fromHex(seat, 32));

/**
 * The hat's record, written to CKB as sign-ups close. From here the seats are fixed: the list, the
 * hub's half of every lock, and who dropped out. Only the circle's half is left to take off.
 */
export async function drawRecord(f: {
  cid: string; circle: string; hub: string; listHash: Uint8Array; shares: string[];
  dropped: { at: number; share: string }[]; openingPublic: string; opensAt: number;
}): Promise<Hex> {
  return toHex(await sha256(concat(
    te.encode(`${D}hat`), fromHex(f.cid, 16), fromHex(f.circle, 32), fromHex(f.hub, 32), f.listHash,
    u16(f.shares.length), ...f.shares.map((x) => fromHex(x, 32)),
    u16(f.dropped.length), ...f.dropped.flatMap((d) => [u16(d.at), fromHex(d.share, 32)]),
    fromHex(f.openingPublic, 32), u64be(f.opensAt),
  )));
}

/** The seats, in order, once both halves are off: the list without whoever dropped out. */
export function seatsOf(list: Entry[], hubShares: Pt[], circleShares: Pt[], gone: { entry: Entry; hub: Pt; circle: Pt }[]) {
  if (list.length !== hubShares.length || list.length !== circleShares.length) throw new Error("a share is missing");
  const off = new Set(gone.map((g) => hex(g.entry.b1.subtract(g.hub).subtract(g.circle))));
  const all = list.map((e, i) => ({ entry: e, seat: hex(e.b1.subtract(hubShares[i]).subtract(circleShares[i])) }));
  if (new Set(all.map((x) => x.seat)).size !== all.length) throw new Error("a seat is there twice");
  const kept = all.filter((x) => !off.has(x.seat));
  if (off.size !== gone.length || kept.length !== list.length - gone.length) throw new Error("someone who left isn't in the list");
  return kept;
}
export const point = (h: string) => P.fromBytes(fromHex(h, 32));
export const hex = (p: Pt) => toHex(p.toBytes());
export type { Pt };
