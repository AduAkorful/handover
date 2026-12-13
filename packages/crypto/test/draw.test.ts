// The join-time draw. The attacks on it are in experiments/e15; this checks the app's use of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fromHex, generateEd25519, generateX25519, type Hex, sharedSecret, toHex, verify } from "../src/handover.ts";
import * as d from "../src/draw.ts";

const rand = (n: number) => toHex(new Uint8Array(randomBytes(n)));

async function drawOf(n: number) {
  const cid = rand(16), c = await d.circleScalar(randomBytes(32), cid), h = d.randomScalar();
  const lock = new d.Lock(cid, d.G.multiply(h), d.G.multiply(c));
  const people = [];
  let list: d.Entry[] = [];
  for (let i = 0; i < n; i++) {
    const draw = await generateX25519(), ivk = await generateEd25519(), who = d.whoIs(cid, ivk.publicKey);
    const { entry, proof, mine } = await d.makeEntry(lock, who, d.seatPoint(draw.privateKey));
    assert.ok(await d.checkEntry(lock, who, entry, proof));
    const from = [...list, entry], s = await d.shuffleList(lock, who, from);
    assert.ok(await d.checkShuffle(lock, who, from, s.to, s.proof));
    list = s.to;
    people.push({ draw, ivk, entry, mine });
  }
  return { cid, c, h, lock, list, people };
}

test("a seat's keys are the X25519 key it was made from, and an Ed25519 key that can sign", async () => {
  for (let i = 0; i < 8; i++) {
    const k = await generateX25519(), p = d.point(d.hex(d.seatPoint(k.privateKey)));
    assert.equal(d.seatKey(p), k.publicKey);
    const other = await generateX25519();
    assert.deepEqual(await sharedSecret(k, other.publicKey), await sharedSecret(other, d.seatKey(p)));
    const msg = new Uint8Array(randomBytes(40)), sig = await d.signWithSeat(k.privateKey, msg);
    assert.ok(await verify(d.seatSigningKey(p), msg, sig), "WebCrypto accepts it as an ordinary signature");
    msg[0] ^= 1;
    assert.equal(await verify(d.seatSigningKey(p), msg, sig), false);
  }
});

test("everyone gets one seat once both locks are off, and whoever left is skipped", async () => {
  const { c, h, list, people } = await drawOf(5);
  const hub = list.map((e) => d.share(h, e.a1)), circle = list.map((e) => d.share(c, e.a1));
  const all = d.seatsOf(list, hub, circle, []).map((x) => x.seat);
  assert.deepEqual([...all].sort(), people.map((p) => d.hex(p.mine.seat)).sort());

  const left = people[2], gone = { entry: left.entry, hub: d.share(h, left.entry.a1), circle: d.share(c, left.entry.a1) };
  const kept = d.seatsOf(list, hub, circle, [gone]).map((x) => x.seat);
  assert.deepEqual(kept, all.filter((x) => x !== d.hex(left.mine.seat)));
  assert.throws(() => d.seatsOf(list, hub, circle, [{ ...gone, hub: d.share(h + 1n, left.entry.a1) }]), /isn't in the list/);
  assert.throws(() => d.seatsOf(list, hub, circle, [gone, gone]), /isn't in the list/);
  assert.throws(() => d.seatsOf(list, hub.slice(1), circle, []), /missing/);
});

test("half a card's lock opens the card with the circle's key, and not without it", async () => {
  const { cid, c, h, list, people } = await drawOf(3);
  const blobs = await Promise.all(people.map((p, i) => d.lockCard(p.mine.card, cid, Uint8Array.of(i))));
  const found = await Promise.all(list.map(async (e) => (await d.findCard(d.cardFrom(d.halfCard(h, e), c), cid, blobs))![0]));
  assert.deepEqual(found.sort(), [0, 1, 2]);
  assert.equal(await d.findCard(d.cardFrom(d.halfCard(h, list[0]), c + 1n), cid, blobs), null);
});

test("the record changes with anything that decides the seats", async () => {
  const p = (n: number) => d.hex(d.G.multiply(BigInt(n))), base = {
    cid: rand(16), circle: p(2), hub: p(3), listHash: fromHex(rand(32)), shares: [p(4), p(5)],
    dropped: [{ at: 1, share: p(6) }], openingPublic: rand(32), opensAt: 1_800_000_000,
  };
  const was = await d.drawRecord(base), seen = new Set<Hex>([was]);
  const changes = [{ cid: rand(16) }, { circle: p(7) }, { hub: p(7) }, { listHash: fromHex(rand(32)) }, { shares: [p(5), p(4)] }, { dropped: [] },
    { dropped: [{ at: 0, share: p(6) }] }, { openingPublic: rand(32) }, { opensAt: 1_800_000_001 }];
  for (const x of changes) seen.add(await d.drawRecord({ ...base, ...x }));
  assert.equal(seen.size, changes.length + 1);
  assert.equal(await d.drawRecord({ ...base }), was);
});
