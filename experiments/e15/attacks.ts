// Attacks on the join-time shuffle, by the backend and by members.   node experiments/e15/attacks.ts
// Each one that should fail has a control next to it that works, so a pass means something.
// Passing is evidence, not a proof: the maths needs a review by someone who does this for a living.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fromHex, generateEd25519, type Hex, sign, toHex } from "../../packages/crypto/src/handover.ts";
import { Hub, type Join, whoIs } from "./hub.ts";
import * as m from "./member.ts";
import * as s from "./shuffle.ts";

const rand = (n: number) => `0x${randomBytes(n).toString("hex")}` as Hex;
const entries = (l: Hex[]) => l.map((x) => s.entryFrom(fromHex(x, 128)));
const ship = (e: s.Entry) => toHex(s.entryBytes(e));
const apiOf = (h: Hub): m.Api => ({
  view: () => h.view(), audit: async () => h.audit(), join: (j) => h.join(j), seats: (x, p) => h.postSeats(x, p),
  missed: (i, x, p) => h.postMissed(i, x, p), leave: (i, x, r, g) => h.leave(i, x, r, g),
});
async function circle(n: number, make = (cid: string, C: Hex) => new Hub(cid, C)) {
  const key = rand(32), cid = rand(16), c = await s.circleScalar(fromHex(key, 32), cid), hub = make(cid, s.hex(s.G.multiply(c))), api = apiOf(hub);
  const people: m.Saved[] = [];
  for (let i = 0; i < n; i++) people.push(await m.join(api, key, `p${i}`, `wish ${i}`));
  return { key, cid, c, hub, api, people };
}
const ok = (t: string) => console.log(`  ok  ${t}`);
const refused = (p: Promise<unknown>, why: RegExp) => assert.rejects(p, why);

// ---------- the backend, after the fact ----------
console.log("the backend, with everything it was ever sent");
{
  const N = 6, ROUNDS = 40;
  /** Follows each person's entry through every list. `open` is whatever the attacker can unlock with. */
  const trace = (hub: Hub, open: bigint) => {
    const plain = (e: s.Entry) => s.hex(e.b1.subtract(e.a1.multiply(open)));
    const last = entries(hub.list).map(plain);
    return hub.members.map((x) => last.indexOf(plain(entries([x.entry])[0])));
  };
  let alone = 0, withLink = 0, byOrder = 0, byGap = 0, byCard = 0;
  const jump = Array.from({ length: N }, () => Array(N).fill(0));
  for (let k = 0; k < ROUNDS; k++) {
    const { hub, c, people, api } = await circle(N);
    await hub.close();
    const saw = [];
    for (const p of people) saw.push((await m.look(api, p))!);
    const truth = saw.map((x) => x.seat), L = s.L;
    trace(hub, hub.h).forEach((x, i) => (alone += Number(x === truth[i])));
    trace(hub, (hub.h + c) % L).forEach((x, i) => (withLink += Number(x === truth[i])));
    hub.members.forEach((_, i) => (byOrder += Number(i === truth[i])));
    // The seats are public by now. Entry minus seat should be r·H: is it recognisable for any pairing?
    const seats = hub.seats!.map(s.point);
    hub.members.forEach((x, i) => {
      const e = entries([x.entry])[0], gaps = seats.map((q) => s.hex(e.b1.subtract(e.a1.multiply(hub.h)).subtract(q)));
      const known = new Set(hub.history.flatMap((l) => entries(l).flatMap((y) => [s.hex(y.a1), s.hex(y.b1), s.hex(y.b1.subtract(y.a1.multiply(hub.h)))])));
      byGap += gaps.filter((g) => known.has(g)).length;
    });
    // Cards were posted by name: does the hub's half of a card's lock open any of them?
    const fin = entries(hub.list), cards = hub.members.map((x) => Uint8Array.from(Buffer.from(x.card, "base64")));
    for (const e of fin) if (await s.findCard(e.b2.subtract(s.share(hub.h, e.a2)), hub.cid, cards)) byCard++;
    saw.forEach((x, i) => jump[i][truth.indexOf(x.person)]++);
  }
  const all = N * ROUNDS, pct = (x: number) => `${((100 * x) / all).toFixed(1)}%`;
  console.log(`      ${ROUNDS} circles of ${N}; a blind guess is right ${(100 / N).toFixed(1)}% of the time`);
  assert.equal(alone, 0); ok("unlocking with the hub's half alone: never finds a seat");
  assert.equal(withLink, all); ok("control: with the invite link's key as well, right 100% of the time");
  const sd = Math.sqrt(all * (1 / N) * (1 - 1 / N)), near = (x: number) => Math.abs(x - all / N) < 4 * sd;
  assert.ok(near(byOrder)); ok(`guessing by the order people joined: ${pct(byOrder)}`);
  assert.equal(byGap, 0); ok("matching entries to the finished seats: no match, right or wrong");
  assert.equal(byCard, 0); ok("opening a wish card without the circle's key: never");
  const want = ROUNDS / (N - 1), chi = jump.flatMap((r, i) => r.filter((_, j) => i !== j)).reduce((a, x) => a + (x - want) ** 2 / want, 0);
  assert.ok(chi < 60, `uneven: ${chi}`); // 24 to 29 degrees of freedom: 60 is past 1 in 1000
  ok(`who makes for whom is evenly spread (chi-squared ${chi.toFixed(1)}; over 60 would be suspicious)`);
}

{
  // The same question with far more draws: where does each joiner end up? Shuffles only, no proofs.
  const N = 5, ROUNDS = 1500, c = s.randomScalar(), lock = new s.Lock(rand(16), s.G, s.G.multiply(c)), at = Array.from({ length: N }, () => Array(N).fill(0));
  const seats = Array.from({ length: N }, (_, i) => s.G.multiply(BigInt(i + 1))), ids = seats.map(s.hex);
  for (let k = 0; k < ROUNDS; k++) {
    let l: s.Entry[] = [];
    for (const q of seats) { l = [...l, { a1: s.G, b1: q.add(lock.H), a2: s.G, b2: lock.H }]; l = s.walk(lock, l, s.freshWay(l.length)); }
    l.forEach((e, pos) => at[ids.indexOf(s.hex(e.b1.subtract(e.a1.multiply(c + 1n))))][pos]++);
  }
  const want = ROUNDS / N, chi = at.flat().reduce((a, x) => a + (x - want) ** 2 / want, 0);
  assert.ok(chi < 39.3, `uneven: ${chi}`); // 16 degrees of freedom, 1 in 1000
  ok(`${ROUNDS} more draws of ${N}: joining first or last doesn't move your seat (chi-squared ${chi.toFixed(1)}; over 39 would be suspicious)`);
}

// ---------- the backend, cheating ----------
console.log("a backend that cheats while people join");
{
  // It picks its half of the lock after seeing the circle's, so the two cancel.
  const x = s.randomScalar();
  class Cancelling extends Hub {
    constructor(cid: string, C: Hex) { super(cid, C); (this as any).lock = new s.Lock(cid, s.G.multiply(x).subtract(s.point(C)), s.point(C)); }
  }
  const key = rand(32), cid = rand(16), C = s.G.multiply(await s.circleScalar(fromHex(key, 32), cid)), bad = new Cancelling(cid, s.hex(C));
  const seat = s.G.multiply(7n), { entry } = await s.makeEntry(bad.lock, new Uint8Array(32), seat);
  assert.ok(entry.b1.subtract(entry.a1.multiply(x)).equals(seat)); ok("control: a lock chosen to cancel the circle's lets it read entries alone");
  await refused(m.join(apiOf(bad), key, "ama", "w"), /isn't its own/); ok("members' apps refuse that lock");
}
/** A fake member, made by the backend without the invite link, whose seat is Ama's plus a known amount. */
async function tagged() {
  const t = await circle(3), { hub, api, key } = t, d = s.G.multiply(s.randomScalar());
  const ivk = await generateEd25519(), who = whoIs(hub.cid, ivk.publicKey), before = hub.list;
  const own = await s.makeEntry(hub.lock, who, s.G.multiply(s.randomScalar())), ama = entries([hub.members[0].entry])[0];
  const from = [...entries(before), own.entry], sh = await s.shuffleList(hub.lock, who, from);
  // Swap the fake's own line for Ama's entry, shifted by d. It can spot its own line: it made it.
  const way = s.freshWay(from.length), to = s.walk(hub.lock, from, way), r = s.randomScalar();
  const tag = { a1: ama.a1.add(s.G.multiply(r)), b1: ama.b1.add(d).add(hub.lock.H.multiply(r)), a2: own.entry.a2, b2: own.entry.b2 };
  to[way.perm.indexOf(from.length - 1)] = tag;
  const after = await s.listHash(to), card = Buffer.from(randomBytes(4124)).toString("base64");
  hub.members.push({ id: 3, name: "nobody", ivk: ivk.publicKey, entry: ship(own.entry), entryProof: own.proof, card });
  hub.steps.push({ member: 3, before: toHex(await s.listHash(entries(before))), after: toHex(after), sig: await sign(ivk, s.stepMessage(hub.cid, 3, await s.listHash(entries(before)), s.entryBytes(own.entry), after)) });
  hub.list = to.map(ship); hub.history.push(hub.list); hub.proofs.push(sh.proof);
  t.people.push(await m.join(api, key, "late", "w")); // someone honest still joins after
  await hub.close();
  return { ...t, d };
}
{
  const a = await tagged();
  const l = await m.look(a.api, a.people[1], { all: false }), seats = a.hub.seats!.map(s.point);
  const found = seats.findIndex((p) => seats.some((q) => q.equals(p.add(a.d))));
  assert.ok(l && s.hex(seats[found]) === a.people[0].seat); ok("control: if apps checked signatures only, a fake member would give away Ama's seat");
  const b = await tagged();
  await refused(m.look(b.api, b.people[1]), /shuffle 3 changed the list/); assert.equal(b.hub.seats, null);
  ok("apps check every shuffle before taking their lock off, so it learns nothing");
}
{
  // Skipping a shuffle, swapping the last list, dropping someone, showing a list out of order.
  const spoil = async (f: (h: Hub, t: Awaited<ReturnType<typeof circle>>) => unknown, why: RegExp, t: string) => {
    const c = await circle(4); await f(c.hub, c); await c.hub.close();
    await refused(m.look(c.api, c.people[0]), why); assert.equal(c.hub.seats, null); ok(t);
  };
  await spoil((h) => { h.list = [...h.list].reverse(); }, /isn't the one that was signed/, "reordering the last list: noticed");
  await spoil(async (h) => { const ivk = await generateEd25519(), x = h.steps[2], e = fromHex(h.members[2].entry, 128); h.members[2].ivk = ivk.publicKey; x.sig = await sign(ivk, s.stepMessage(h.cid, 2, fromHex(x.before, 32), e, fromHex(x.after, 32))); },
    /isn't that person's own/, "signing someone's step as an invented person: noticed");
  await spoil((h) => { h.steps.splice(2, 1); h.members.splice(2, 1); h.members.forEach((x, i) => (x.id = i)); h.steps.forEach((x, i) => (x.member = i)); h.history.splice(3, 1); h.proofs.splice(2, 1); }, /doesn't follow/, "cutting someone out of the middle: noticed");
  const c = await circle(4), h = c.hub; h.list = h.history[3]; h.steps.length = 3; h.members.length = 3; h.history.length = 4; h.proofs.length = 3; await h.close();
  await m.look(c.api, c.people[0]); await refused(m.look(c.api, c.people[3]), /swapped|isn't in|undefined/); ok("pretending the last person never joined: that person notices (the others can't)");
}

// ---------- members, cheating ----------
console.log("a member who cheats");
{
  const t = await circle(4), { hub, api, key } = t;
  /** A join that is honest apart from what `f` does to the new list. The proof is the best it can give. */
  const cheat = async (f: (to: s.Entry[]) => void) => {
    const { join, saved } = await m.buildJoin(await api.view(), key, "mallory", "w"), to = entries(join.list);
    f(to);
    const v = await api.view(), j: Join = { ...join, list: to.map(ship) };
    j.sig = await sign(saved.ivk, s.stepMessage(v.cid, v.version, await s.listHash(entries(v.list)), fromHex(join.entry, 128), await s.listHash(to)));
    return hub.join(j);
  };
  const honest = cheat(() => {}); await honest; ok("control: the same join, left alone, is accepted");
  await refused(cheat((l) => { l[0] = l[1]; }), /shuffled/); ok("dropping someone and doubling another: refused");
  await refused(cheat((l) => { [l[0].a2, l[0].b2, l[1].a2, l[1].b2] = [l[1].a2, l[1].b2, l[0].a2, l[0].b2]; }), /shuffled/); ok("swapping two people's wish cards: refused");
  await refused(cheat((l) => { l[0].b1 = l[0].b1.add(s.G); }), /shuffled/); ok("nudging one seat: refused");
  await refused(cheat((l) => { l.pop(); }), /shuffled/); ok("a shorter list: refused");
  // A proof made honestly from a false order: re-prove the tampered list with the true way.
  const v = await api.view(), ivk = await generateEd25519(), who = whoIs(hub.cid, ivk.publicKey), mine = await s.makeEntry(hub.lock, who, s.G.multiply(9n));
  const from = [...entries(v.list), mine.entry], way = s.freshWay(from.length), good = s.walk(hub.lock, from, way);
  assert.ok(await s.checkShuffle(hub.lock, who, from, good, await s.proveShuffle(hub.lock, who, from, good, way)));
  // Someone dropped and someone else doubled, with the best proof there is: the honest order's.
  const bad = s.walk(hub.lock, from, { ...way, perm: way.perm.map((p) => (p === 0 ? 1 : p)) });
  assert.ok(!(await s.checkShuffle(hub.lock, who, from, bad, await s.proveShuffle(hub.lock, who, from, bad, way))));
  for (let k = 0; k < 20; k++) {
    const to = good.map((e) => ({ ...e })), i = k % to.length, f = (["a1", "b1", "a2", "b2"] as const)[k % 4]; to[i][f] = to[i][f].add(s.G.multiply(s.randomScalar()));
    assert.ok(!(await s.checkShuffle(hub.lock, who, from, to, await s.proveShuffle(hub.lock, who, from, to, way))));
  }
  ok("proving a false list with a fresh proof, 21 ways: none pass");
  // Every field of a good proof matters.
  const p = await s.proveShuffle(hub.lock, who, from, good, way);
  for (const k of Object.keys(p) as (keyof s.ShuffleProof)[]) for (const i of p[k].keys()) {
    const q = structuredClone(p); q[k][i] = /^0x/.test(q[k][i]) ? s.hex(s.point(q[k][i]).add(s.G)) : ((BigInt(`0x${q[k][i]}`) + 1n) % s.L).toString(16);
    assert.ok(!(await s.checkShuffle(hub.lock, who, from, good, q)), `${k}[${i}] isn't checked`);
  }
  ok("changing any one number in a good proof: refused");

  // Copying someone's entry, or one related to it.
  const ama = hub.members[0], j = (await m.buildJoin(await api.view(), key, "mallory", "w")).join;
  await refused(hub.join({ ...j, entry: ama.entry, entryProof: ama.entryProof }), /own/); ok("entering a copy of someone's entry: refused");
  const e = entries([ama.entry])[0]; e.b1 = e.b1.add(s.G);
  await refused(hub.join({ ...j, entry: ship(e), entryProof: ama.entryProof }), /own/); ok("entering one built from someone's: refused");

  // A member has the circle's key but not the hub's, so the list stays shut to them until it closes.
  const seats = new Set(t.people.map((x) => x.seat));
  assert.ok(hub.history.every((l) => entries(l).every((x) => !seats.has(s.hex(x.b1.subtract(x.a1.multiply(t.c)))))));
  ok("reading the list with the circle's key alone: nothing");
  await hub.close();
  const one = (await m.look(api, t.people[0]))!, other = hub.cards.find((x) => x.seat !== one.person)!;
  await assert.rejects(m.wishOf(t.people[0].draw, t.c, await hub.view(), other.sealed)); ok("reading a wish card that's for someone else: refused");
}

// ---------- a limit, shown on purpose ----------
console.log("known limits, shown working");
{
  const { hub, api, people } = await circle(5); await hub.close();
  const saw = []; for (const p of people) saw.push((await m.look(api, p))!);
  hub.miss(2); await m.findWaiting(api, people[0], 2);
  assert.equal(hub.missed[0].seat, saw[2].seat);
  console.log("  --  a backend that falsely says someone missed learns that person's seat (their own app can see it was accused)");
  console.log("  --  a backend working with any one member, or given the invite link, can trace everyone (the control at the top)");
}
console.log("\nall held");
