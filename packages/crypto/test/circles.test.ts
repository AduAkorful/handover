import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as c from "../src/circles.ts";
import { fromHex, generateEd25519, generateX25519, type Hex, type KeyPair, sha256, sign, toHex, verify } from "../src/handover.ts";

const te = new TextEncoder(), td = new TextDecoder();
const circleId = c.newCircleId();

async function members(n: number) {
  return Promise.all(Array.from({ length: n }, async () => ({ ik: await generateX25519(), draw: await generateX25519() })));
}

/** Runs a whole draw in-process and returns the final list. `tamper` lets a shuffler cheat. */
async function runDraw(ms: { ik: KeyPair; draw: KeyPair }[], opts: { attempt?: number; tamper?: (round: number, list: Uint8Array[]) => Uint8Array[] } = {}) {
  const attempt = opts.attempt ?? 0;
  const shufflerIKs = await c.pickShufflers(circleId, ms[0].ik.publicKey, ms.map((m) => m.ik.publicKey));
  const k = shufflerIKs.length;
  let list = await Promise.all(ms.map((m) => c.buildOnion(m.draw.publicKey, shufflerIKs, circleId, attempt)));
  const onions = list;
  for (let j = 0; j < k; j++) {
    const shuffler = ms.find((m) => m.ik.publicKey === shufflerIKs[j])!;
    list = await c.peelAndShuffle(shuffler.ik, list, circleId, attempt, j, k);
    if (opts.tamper) list = opts.tamper(j, list);
  }
  return { list, onions, k };
}

test("a draw of 3, 5 and 12: every member finds exactly one seat", async () => {
  for (const n of [3, 5, 12]) {
    const ms = await members(n);
    const { list, k } = await runDraw(ms);
    assert.equal(k, Math.min(n, 5));
    const seats = ms.map((m) => c.findSeat(list, m.draw.publicKey, n));
    assert.deepEqual([...seats].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i));
    for (const s of seats) assert.notEqual(c.personOf(s, n), s);
  }
});

test("the host always shuffles, first; the rest are picked by hash, not by the hub", async () => {
  const ms = await members(9);
  const iks = ms.map((m) => m.ik.publicKey);
  const a = await c.pickShufflers(circleId, iks[4], iks);
  const b = await c.pickShufflers(circleId, iks[4], [...iks].reverse());
  assert.equal(a.length, 5);
  assert.equal(a[0], iks[4]);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, 5);
});

test("a shuffler dropping, duplicating or swapping in an entry is caught", async () => {
  const ms = await members(5);
  const drop = await runDraw(ms, { tamper: (j, l) => (j === 4 ? l.slice(1) : l) });
  assert.throws(() => c.findSeat(drop.list, ms[0].draw.publicKey, 5), /entries/);

  const dup = await runDraw(ms, { tamper: (j, l) => (j === 4 ? [l[0], ...l.slice(0, 4)] : l) });
  assert.throws(() => c.findSeat(dup.list, ms[0].draw.publicKey, 5), /repeated/);

  const outsider = await generateX25519();
  const swap = await runDraw(ms, { tamper: (j, l) => (j === 4 ? [fromHex(outsider.publicKey), ...l.slice(1)] : l) });
  const missing = ms.filter((m) => { try { c.findSeat(swap.list, m.draw.publicKey, 5); return false; } catch { return true; } });
  assert.equal(missing.length, 1, "exactly the swapped-out member notices");
});

test("a mid-draw shuffler can't slip in an entry: the next shuffler refuses it", async () => {
  const ms = await members(5);
  await assert.rejects(runDraw(ms, { tamper: (j, l) => (j === 1 ? [l[0], l[0], ...l.slice(2)] : l) }), /same/);
  await assert.rejects(runDraw(ms, { tamper: (j, l) => (j === 1 ? [crypto.getRandomValues(new Uint8Array(l[0].length)), ...l.slice(1)] : l) }), /open/);
});

test("onions from another attempt or round don't open", async () => {
  const ms = await members(3);
  const iks = await c.pickShufflers(circleId, ms[0].ik.publicKey, ms.map((m) => m.ik.publicKey));
  const onion = await c.buildOnion(ms[1].draw.publicKey, iks, circleId, 0);
  await assert.rejects(c.peelAndShuffle(ms[0].ik, [onion], circleId, 1, 0, 3), /open/);
  await assert.rejects(c.peelAndShuffle(ms[0].ik, [onion], c.newCircleId(), 0, 0, 3), /open/);
});

test("shuffle is uniform (chi-square over 60k shuffles of 5)", () => {
  const counts = new Map<string, number>();
  const runs = 60_000;
  for (let i = 0; i < runs; i++) {
    const key = c.shuffle([0, 1, 2, 3, 4]).join("");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  assert.equal(counts.size, 120);
  const exp = runs / 120;
  const chi = [...counts.values()].reduce((s, o) => s + (o - exp) ** 2 / exp, 0);
  // 119 degrees of freedom: p = 0.0001 at about 182.
  assert.ok(chi < 182, `chi-square ${chi.toFixed(1)}`);
});

test("randomBelow rejects the biased tail", () => {
  let calls = 0;
  const rand = (b: Uint32Array) => { b[0] = calls++ === 0 ? 0xffffffff : 7; return b; };
  assert.equal(c.randomBelow(3, rand), 1);
  assert.equal(calls, 2);
});

