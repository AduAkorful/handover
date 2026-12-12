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

test("cards: only the giver's draw key opens one; padding hides length", async () => {
  const ms = await members(4);
  const cards = await Promise.all(ms.map((m, i) => c.sealCard(ms[(i + 3) % 4].draw.publicKey, te.encode(`card ${i}`), circleId)));
  assert.ok(cards.every((x) => x.length === cards[0].length));
  for (let g = 0; g < 4; g++) {
    const mine = await c.findMyCard(ms[g].draw, cards, circleId);
    assert.equal(td.decode(mine.card), `card ${(g + 1) % 4}`);
  }
  const hub = await generateX25519();
  await assert.rejects(c.findMyCard(hub, cards, circleId), /no card/);
  await assert.rejects(c.sealCard(ms[0].draw.publicKey, new Uint8Array(c.CARD_BYTES), circleId), /too large/);
});

test("pieces: the tag opens at once, the body only with the opening key; the hub can't read either", async () => {
  const [giver, recipient] = await members(2);
  const opening = await generateX25519();
  const sealed = await c.sealPiece(recipient.draw.publicKey, opening.publicKey, circleId, {
    header: { name: "map.txt", type: "text/plain" },
    content: te.encode("Where the Map Ends"),
    hint: { kind: "text", text: "a 3,000-word fic" },
  });
  assert.equal(sealed.tag.length, c.TAG_BYTES);
  assert.equal(sealed.body.length, 16 * 1024);

  const other = await c.sealPiece(giver.draw.publicKey, opening.publicKey, circleId, { header: {}, content: te.encode("x") });
  const tags = await c.findMyTags(recipient.draw, [other.tag, sealed.tag], circleId);
  assert.equal(tags.length, 1);
  assert.equal(tags[0].index, 1);
  assert.deepEqual(tags[0].hint, { kind: "text", text: "a 3,000-word fic" });
  assert.equal(tags[0].bodySha256, toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", sealed.body))));

  const got = await c.openPiece(recipient.draw, opening, circleId, sealed.tag, sealed.body);
  assert.equal(td.decode(got.content), "Where the Map Ends");
  assert.equal(got.header.name, "map.txt");

  // Before the opening the recipient has no r; a wrong key fails.
  await assert.rejects(c.openPiece(recipient.draw, await generateX25519(), circleId, sealed.tag, sealed.body), /decryption failed/);
  // The hub has r but not the draw key.
  const hub = await generateX25519();
  await assert.rejects(c.openPiece(hub, opening, circleId, sealed.tag, sealed.body), /decryption failed/);
  assert.equal((await c.findMyTags(hub, [sealed.tag], circleId)).length, 0);
});

test("hint tags are the same size with or without a hint, text or picture", async () => {
  const r = await generateX25519(), o = await generateX25519();
  const sizes = await Promise.all([
    c.sealPiece(r.publicKey, o.publicKey, circleId, { header: {}, content: te.encode("a") }),
    c.sealPiece(r.publicKey, o.publicKey, circleId, { header: {}, content: te.encode("a"), hint: { kind: "text", text: "x".repeat(280) } }),
    c.sealPiece(r.publicKey, o.publicKey, circleId, { header: {}, content: te.encode("a"), hint: { kind: "png", data: new Uint8Array(c.MAX_HINT_IMAGE_BYTES) } }),
  ]);
  assert.ok(sizes.every((p) => p.tag.length === c.TAG_BYTES));
  const t = await c.findMyTags(r, [sizes[2].tag], circleId);
  assert.equal(t[0].hint?.kind, "png");
  await assert.rejects(c.sealPiece(r.publicKey, o.publicKey, circleId, { header: {}, content: te.encode("a"), hint: { kind: "text", text: "x".repeat(281) } }), /280/);
  await assert.rejects(c.sealPiece(r.publicKey, o.publicKey, circleId, { header: {}, content: te.encode("a"), hint: { kind: "jpeg", data: new Uint8Array(c.MAX_HINT_IMAGE_BYTES + 1) } }), /too large/);
});

test("piece bodies pad to buckets", () => {
  assert.equal(c.bucketFor(10) + 28, 16 * 1024);
  assert.equal(c.bucketFor(16 * 1024) + 28, 256 * 1024);
  assert.equal(c.bucketFor(5 * 1024 * 1024) + 28, 11 * 1024 * 1024);
  assert.throws(() => c.bucketFor(11 * 1024 * 1024), /too large/);
});

test("the released opening key is checked against ρ", async () => {
  const o = await generateX25519(), x = await generateX25519();
  assert.ok(await c.openingKeyMatches(o.privateKey, o.publicKey));
  assert.ok(!(await c.openingKeyMatches(x.privateKey, o.publicKey)));
  assert.ok(!(await c.openingKeyMatches("0x1234", o.publicKey)));
});

test("circle key: seals waiting cards; on-call makers get it sealed to them", async () => {
  const C = c.newSecret32();
  const sealed = await c.sealForCircle(C, circleId, "waiting", te.encode("Likes: maps"));
  assert.equal(td.decode(await c.openForCircle(C, circleId, "waiting", sealed)), "Likes: maps");
  await assert.rejects(c.openForCircle(C, circleId, "chip-in", sealed), /decryption failed/);
  await assert.rejects(c.openForCircle(c.newSecret32(), circleId, "waiting", sealed), /decryption failed/);
  const maker = await generateX25519();
  const forMaker = await c.sealCircleKeyTo(maker.publicKey, C, circleId);
  assert.deepEqual(await c.openCircleKey(maker, forMaker, circleId), C);
});

test("chip-in note: a fixed-size copy opens only for its maker, in its circle", async () => {
  const maker = await generateX25519(), other = await generateX25519();
  const short = await c.sealChipInNoteTo(maker.publicKey, te.encode("ink"), circleId);
  const long = await c.sealChipInNoteTo(maker.publicKey, te.encode("Dami at the lake, in ink. ".repeat(30)), circleId);
  assert.equal(short.length, c.SEALED_CHIP_IN_MAKER_BYTES);
  assert.equal(long.length, c.SEALED_CHIP_IN_MAKER_BYTES);
  assert.equal(td.decode(await c.openChipInNote(maker, short, circleId)), "ink");
  await assert.rejects(c.openChipInNote(other, short, circleId), /decryption failed/);
  await assert.rejects(c.openChipInNote(maker, short, c.newCircleId()), /decryption failed/);
  // Not interchangeable with the on-call key, which uses the same key pair.
  await assert.rejects(c.openCircleKey(maker, short, circleId), /decryption failed/);
  assert.throws(() => c.pad(new Uint8Array(c.CHIP_IN_NOTE_BYTES), c.CHIP_IN_NOTE_BYTES), /too large/);
});

test("chip in: the honoree unwraps the content key only with r", async () => {
  const maker = await generateX25519(), honoree = await generateX25519(), opening = await generateX25519();
  const ck = c.newSecret32();
  const w = await c.wrapForHonoree(maker, honoree.publicKey, opening.publicKey, circleId, 7, ck);
  assert.deepEqual(await c.unwrapForHonoree(honoree, opening, maker.publicKey, circleId, 7, w), ck);
  await assert.rejects(c.unwrapForHonoree(honoree, await generateX25519(), maker.publicKey, circleId, 7, w), /decryption failed/);
  await assert.rejects(c.unwrapForHonoree(honoree, opening, maker.publicKey, circleId, 8, w), /decryption failed/);
});

test("thank-you notes open only for the giver", async () => {
  const giver = await generateX25519();
  const n = await c.sealThanks(giver.publicKey, te.encode("thank you!"), circleId);
  assert.equal(td.decode(await c.openThanks(giver, n, circleId)), "thank you!");
  await assert.rejects(c.openThanks(await generateX25519(), n, circleId), /decryption failed/);
});

test("shelf items open only under the circle key, each under a key of its own", async () => {
  const C = c.newSecret32();
  const a = await c.sealShelfItem(C, circleId, te.encode("a poem"));
  const b = await c.sealShelfItem(C, circleId, te.encode("a poem"));
  assert.notDeepEqual(a, b);
  assert.equal(a.length, te.encode("a poem").length + 28);
  assert.equal(td.decode(await c.openShelfItem(C, circleId, a)), "a poem");
  await assert.rejects(c.openShelfItem(c.newSecret32(), circleId, a), /decryption failed/);
  await assert.rejects(c.openShelfItem(C, c.newCircleId(), a), /decryption failed/);
  // Sealed under C for another purpose, it doesn't open as a shelf item.
  await assert.rejects(c.openShelfItem(C, circleId, await c.sealForCircle(C, circleId, "shelf", te.encode("x"))), /decryption failed/);
});

test("invites: one size, and only the member they're sealed to finds them", async () => {
  const [ama, kofi] = [await generateX25519(), await generateX25519()];
  const invites = [await c.sealInvite(ama.publicKey, te.encode("for ama"), circleId), await c.sealInvite(kofi.publicKey, te.encode("for kofi, longer"), circleId)];
  assert.deepEqual(invites.map((i) => i.length), [c.SEALED_INVITE_BYTES, c.SEALED_INVITE_BYTES]);
  assert.deepEqual((await c.findMyInvites(ama, invites, circleId)).map((x) => td.decode(x)), ["for ama"]);
  assert.deepEqual(await c.findMyInvites(await generateX25519(), invites, circleId), []);
  assert.deepEqual(await c.findMyInvites(ama, invites, c.newCircleId()), []);
});

test("a record signature binds the new circle and the new identity key", async () => {
  const k = await generateEd25519();
  const ik = (await generateX25519()).publicKey, other = (await generateX25519()).publicKey;
  const sig = await sign(k, c.recordMessage({ circleId, ik }));
  assert.ok(await verify(k.publicKey, c.recordMessage({ circleId, ik }), sig));
  assert.ok(!(await verify(k.publicKey, c.recordMessage({ circleId, ik: other }), sig)));
  assert.ok(!(await verify(k.publicKey, c.recordMessage({ circleId: c.newCircleId(), ik }), sig)));
});

test("signed messages: go, round, claim, piece, showed-up and actions verify and bind their fields", async () => {
  const k = await generateEd25519();
  const h = ("0x" + "11".repeat(32)) as Hex, h2 = ("0x" + "22".repeat(32)) as Hex;
  const go = c.goMessage({ circleId, attempt: 0, ok: true, finalHash: h });
  const sig = await sign(k, go);
  assert.ok(await verify(k.publicKey, go, sig));
  assert.ok(!(await verify(k.publicKey, c.goMessage({ circleId, attempt: 0, ok: false, finalHash: h }), sig)));
  assert.ok(!(await verify(k.publicKey, c.goMessage({ circleId, attempt: 1, ok: true, finalHash: h }), sig)));
  const a = await c.actionMessage({ circleId, action: "seal", body: te.encode("{}"), time: 1 });
  const b = await c.actionMessage({ circleId, action: "seal", body: te.encode("{}"), time: 2 });
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(c.roundMessage({ circleId, attempt: 0, round: 0, inputHash: h, outputHash: h2 }), c.roundMessage({ circleId, attempt: 0, round: 1, inputHash: h, outputHash: h2 }));
  const p1 = await c.pieceSigMessage({ circleId, recipient: h, content: te.encode("a"), hint: { kind: "text", text: "x" } });
  const p2 = await c.pieceSigMessage({ circleId, recipient: h, content: te.encode("a"), hint: { kind: "text", text: "y" } });
  assert.notDeepEqual(p1, p2);
  assert.throws(() => c.showedUpMessage({ circleId, ik: h, handle: "x".repeat(256), sealedAt: 1, record: h }), /bad byte/);
});

test("hat record changes with every committed field", async () => {
  const base = { circleId, finalHash: "0x" + "11".repeat(32), openingPublic: "0x" + "22".repeat(32), opensAt: 1_800_000_000_000, n: 10 };
  const r = await c.hatRecord(base);
  for (const change of [{ finalHash: "0x" + "33".repeat(32) }, { openingPublic: "0x" + "33".repeat(32) }, { opensAt: 1 }, { n: 11 }])
    assert.notEqual(await c.hatRecord({ ...base, ...change }), r);
});

