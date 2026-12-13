// Sealed circles through the service and driver, with a fake hub node (deliverables/29 §8).
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import * as cc from "../../../packages/crypto/src/circles.ts";
import { generateEd25519, generateX25519, type KeyPair, openDeliverable, sealDeliverable, commitmentMessage, sign, slotBatchMessage, toHex } from "../../../packages/crypto/src/handover.ts";
import { paymentHashOf, slotHashes, slotSecret } from "../../../packages/crypto/src/slots.ts";
import type { Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { CircleDriver } from "../src/circle-driver.ts";
import { AtRest, CircleService, type HatStatus, type Signed } from "../src/circles.ts";
import { openDb } from "../src/db.ts";
import { Driver } from "../src/driver.ts";
import { Service } from "../src/service.ts";
import { DEFAULT_CONFIG, type HubConfig, UserError } from "../src/types.ts";
import { FakeFiber } from "./fake-fiber.ts";

const HOUR = 3600_000, DAY = 24 * HOUR;
const PROMISE = 5_0000_0000n; // 5 CKB
const quiet = { info() {}, error() {} };
const te = new TextEncoder(), td = new TextDecoder();

let fiber: FakeFiber, svc: CircleService, driver: CircleDriver, cfg: HubConfig, clock: number;
let requests: Service, engine: Driver, hubKey: KeyPair;
let hat: { records: string[]; fail: boolean; status: HatStatus; asked: number };

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "circles-test-"));
  cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs") };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  requests = new Service(db, fiber, cfg);
  engine = new Driver(db, fiber, cfg, quiet);
  hubKey = await generateEd25519();
  svc = new CircleService(db, fiber, cfg, new AtRest(randomBytes(32)), { requests, hubKey });
  clock = Date.now();
  svc.now = () => clock;
  fiber.now = () => clock;
  hat = { records: [], fail: false, status: "committed", asked: 0 };
  driver = new CircleDriver(svc, {
    chain: null,
    async write(record) {
      if (hat.fail) throw new Error("ckb down");
      hat.records.push(record);
      return `0x${"ab".repeat(31)}${hat.records.length.toString(16).padStart(2, "0")}`;
    },
    async status() {
      hat.asked++;
      return hat.status;
    },
  }, quiet);
});

/** Lets the driver catch up with everything due at the current clock. */
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    // Promises poll the node every second; here the clock stands still, so poll now.
    svc.db.exec("update promises set next_check_at = 0");
    svc.db.exec("update pledges set next_check_at = 0");
    svc.db.exec("update payouts set next_check_at = 0");
    await engine.tick();
    await driver.tick();
  }
}

async function advance(ms: number) {
  clock += ms;
  await drain();
}

interface Person {
  handle: string;
  ik: KeyPair;
  ivk: KeyPair;
  draw: KeyPair;
  id?: number;
  paymentHash?: Hex;
}

async function person(handle: string): Promise<Person> {
  return { handle, ik: await generateX25519(), ivk: await generateEd25519(), draw: await generateX25519() };
}

async function signed(p: Person, cid: string, action: string, payload: unknown, opts: { member?: boolean; time?: number } = {}): Promise<Signed> {
  const body = JSON.stringify(payload);
  const time = opts.time ?? clock;
  const sig = await sign(p.ivk, await cc.actionMessage({ circleId: cid, action, body: te.encode(body), time }));
  return { payload: body, time, sig, member: opts.member === false ? undefined : p.id };
}

const keys = (p: Person) => ({ handle: p.handle, ik: p.ik.publicKey, ivk: p.ivk.publicKey });
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

const LOOP = { who: "loop", ask: "card", seal: ["write", "file"], miss: "backup", names: "reveal" };

async function makeCircle(host: Person, over: Record<string, unknown> = {}) {
  const cid = cc.newCircleId();
  const payload = {
    cid, name: "Winter zine swap", template: "exchange", settings: LOOP, promiseAmount: PROMISE.toString(),
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, host: keys(host), ...over,
  };
  const r = await svc.create(await signed(host, cid, "create", payload, { member: false }));
  host.id = r.memberId;
  host.paymentHash = r.paymentHash;
  return { cid, ...r };
}

async function join(cid: string, p: Person, extra: Record<string, unknown> = {}) {
  const r = await svc.join(cid, await signed(p, cid, "join", { ...keys(p), ...extra }, { member: false }));
  p.id = r.memberId;
  p.paymentHash = r.paymentHash;
  return r;
}

/** Each person's node pays their promise; the hub sees it held. */
async function pay(...ps: Person[]) {
  for (const p of ps) if (p.paymentHash) fiber.buyerPays(p.paymentHash);
  await drain();
}

/** A circle of n with everyone's promise held. */
async function fullCircle(n: number, over: Record<string, unknown> = {}) {
  const ps = await Promise.all(Array.from({ length: n }, (_, i) => person(`p${i}`)));
  const c = await makeCircle(ps[0], over);
  for (const p of ps.slice(1)) await join(c.cid, p);
  await pay(...ps);
  return { c, ps };
}

/** Runs the draw through the service, every member following the protocol. */
async function runDraw(cid: string, ps: Person[], o: { noGo?: Person } = {}) {
  let d = svc.draw(cid);
  const shufflerIKs = d.shufflers.map((id) => ps.find((p) => p.id === id)!.ik.publicKey);
  for (const p of ps.filter((p) => d.members.some((m) => m.id === p.id))) {
    const onion = await cc.buildOnion(p.draw.publicKey, shufflerIKs, cid, d.attempt);
    await svc.postOnion(cid, await signed(p, cid, "onion", { attempt: d.attempt, onion: b64(onion) }));
  }
  const k = d.shufflers.length;
  for (let j = 0; j < k; j++) {
    d = svc.draw(cid);
    const s = ps.find((p) => p.id === d.shufflers[j])!;
    const input = j === 0 ? d.onions.map((o) => unb64(o.onion)) : d.rounds[j - 1].list.map(unb64);
    const out = await cc.peelAndShuffle(s.ik, input, cid, d.attempt, j, k);
    const roundSig = await sign(s.ivk, cc.roundMessage({ circleId: cid, attempt: d.attempt, round: j, inputHash: await cc.listHash(input), outputHash: await cc.listHash(out) }));
    await svc.postRound(cid, j, await signed(s, cid, "round", { attempt: d.attempt, list: out.map(b64), roundSig }));
  }
  d = svc.draw(cid);
  const final = d.rounds[k - 1].list.map(unb64);
  const finalHash = await cc.listHash(final);
  let last: { locked: boolean } = { locked: false };
  for (const p of ps.filter((p) => d.members.some((m) => m.id === p.id))) {
    cc.findSeat(final, p.draw.publicKey, final.length);
    const ok = p !== o.noGo;
    const goSig = await sign(p.ivk, cc.goMessage({ circleId: cid, attempt: d.attempt, ok, finalHash }));
    last = await svc.postGo(cid, await signed(p, cid, "go", { attempt: d.attempt, ok, goSig }));
    if (!ok) break;
  }
  await drain();
  return { final, last };
}

/** Who each member makes for, by index into ps. */
function pairs(ps: Person[], final: Uint8Array[]) {
  const n = final.length;
  const bySeat = new Map(ps.map((p) => [cc.findSeat(final, p.draw.publicKey, n), p]));
  return new Map(ps.map((p) => [p, bySeat.get(cc.personOf(cc.findSeat(final, p.draw.publicKey, n), n))!]));
}

async function sealFor(giver: Person, recipient: Person, cid: string, text: string) {
  const v = svc.lockView(cid);
  const piece = await cc.sealPiece(recipient.draw.publicKey, v.openingPublic as Hex, cid, {
    header: { name: "piece.txt", type: "text/plain" }, content: te.encode(text), hint: { kind: "text", text: `from ${giver.handle}` },
  });
  return svc.postPiece(cid, await signed(giver, cid, "piece", { tag: b64(piece.tag), body: b64(piece.body) }));
}

const promiseOf = (p: Person) => svc.db.prepare("select * from promises where member_id = ? order by id desc limit 1").get(p.id!) as any;
const circleState = (cid: string) => svc.circle(cid).state;

// ---------- create and join ----------

test("create: the host's promise is a hold invoice for the right amount and hold", async () => {
  const host = await person("host");
  const c = await makeCircle(host);
  assert.ok(c.invoice && c.code);
  const inv = await fiber.getInvoice(c.paymentHash!);
  assert.equal(inv!.invoice.amount, PROMISE);
  // Held until sealing closes, plus time for the hub to settle or cancel.
  assert.ok(inv!.invoice.finalExpiryDeltaMs! >= 3 * DAY + HOUR);
  assert.ok(inv!.invoice.finalExpiryDeltaMs! <= cfg.maxFinalExpiryDeltaMs);
  assert.equal(promiseOf(host).state, "AWAITING_PAYMENT");
  // The preimage is stored only encrypted, and is the one behind the invoice.
  assert.equal(paymentHashOf(toHex(svc.atRest.open(promiseOf(host).preimage_enc))), c.paymentHash);
  assert.equal(svc.view(c.cid).members[0].state, "PENDING");
});

test("create refuses bad dates, a forged signature and a stale time", async () => {
  const host = await person("host");
  await assert.rejects(makeCircle(host, { sealBy: clock + DAY + HOUR }), /24 hours after sign-ups/);
  await assert.rejects(makeCircle(host, { opensAt: clock + 4 * DAY + HOUR }), /24 hours after sealing/);
  await assert.rejects(makeCircle(host, { sealBy: clock + 12 * DAY, opensAt: clock + 14 * DAY }), /9 days/);
  // Without a promise the hold limit doesn't apply.
  await makeCircle(host, { sealBy: clock + 12 * DAY, opensAt: clock + 14 * DAY, promiseAmount: "0" });

  const cid = cc.newCircleId(), other = await person("mallory");
  const payload = { cid, name: "x", template: "exchange", settings: LOOP, promiseAmount: "0", joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 3 * DAY, host: keys(host) };
  const forged = await signed(other, cid, "create", payload, { member: false });
  await assert.rejects(svc.create(forged), /signature/);
  await assert.rejects(svc.create(await signed(host, cid, "create", payload, { member: false, time: clock - 5 * 60_000 })), /2 minutes/);
  // A signature for one action can't be replayed as another.
  const s = await signed(host, cid, "join", payload, { member: false });
  await assert.rejects(svc.create(s), /signature/);
});

test("join: a member is in once their promise is held; a duplicate key is refused", async () => {
  const [host, ana] = [await person("host"), await person("ana")];
  const c = await makeCircle(host);
  await join(c.cid, ana);
  assert.equal(svc.view(c.cid).members.find((m) => m.id === ana.id)!.state, "PENDING");
  await pay(ana);
  assert.equal(promiseOf(ana).state, "HELD");
  assert.equal(svc.view(c.cid).members.find((m) => m.id === ana.id)!.state, "IN");
  const copy = await person("ana2");
  copy.ik = ana.ik;
  await assert.rejects(join(c.cid, copy), /already in this circle/);
  await assert.rejects(join(c.cid, { ...(await person("ana")) }), /already in this circle/);
});

test("a payment held too briefly for the circle goes straight back", async () => {
  const [host, ana] = [await person("host"), await person("ana")];
  const c = await makeCircle(host);
  await join(c.cid, ana);
  fiber.buyerPays(ana.paymentHash!, 2 * DAY);
  await drain();
  const p = promiseOf(ana);
  assert.equal(p.state, "RETURNED");
  assert.equal(p.release_reason, "hold_too_short");
  assert.equal(svc.view(c.cid).members.find((m) => m.id === ana.id)!.state, "PENDING");
});

test("leaving before sign-ups close returns the promise", async () => {
  const [host, ana] = [await person("host"), await person("ana")];
  const c = await makeCircle(host);
  await join(c.cid, ana);
  await pay(host, ana);
  await svc.leave(c.cid, await signed(ana, c.cid, "leave", {}));
  await drain();
  assert.equal(promiseOf(ana).state, "RETURNED");
  assert.equal((await fiber.getInvoice(ana.paymentHash!))!.status, "Cancelled");
  await assert.rejects(svc.leave(c.cid, await signed(host, c.cid, "leave", {})), /host can't leave/);
});

test("too few people: the circle is cancelled at sign-up close and every promise comes back", async () => {
  const { c, ps } = await fullCircle(2);
  const late = await person("late");
  await join(c.cid, late); // never pays
  await advance(DAY);
  assert.equal(circleState(c.cid), "CANCELLED");
  for (const p of ps) assert.equal(promiseOf(p).state, "RETURNED");
  assert.equal(promiseOf(late).state, "ABANDONED");
  assert.equal((await fiber.getInvoice(late.paymentHash!))!.status, "Cancelled");
  await assert.rejects(join(c.cid, await person("later")), /closed/);
});

// ---------- the draw ----------

test("the draw: everyone finds one seat, the record is written, the hub never learns the pairs", async () => {
  const { c, ps } = await fullCircle(5);
  await advance(DAY);
  assert.equal(circleState(c.cid), "DRAWING");
  const d = svc.draw(c.cid);
  assert.equal(d.shufflers.length, 5);
  assert.equal(d.shufflers[0], ps[0].id, "the host shuffles first");
  const expected = await cc.pickShufflers(c.cid, ps[0].ik.publicKey, ps.map((p) => p.ik.publicKey));
  assert.deepEqual(d.shufflers.map((id) => ps.find((p) => p.id === id)!.ik.publicKey), expected);
  const { final, last } = await runDraw(c.cid, ps);
  assert.equal(last.locked, true);
  assert.equal(circleState(c.cid), "MAKING");
  const v = svc.lockView(c.cid);
  assert.equal(hat.records.length, 1);
  assert.equal(hat.records[0], v.record);
  assert.equal(v.recordTxHash, `0x${"ab".repeat(31)}01`);
  // Anyone can recompute the record from what the hub published.
  assert.equal(await cc.hatRecord({ circleId: c.cid, finalHash: await cc.listHash(final), openingPublic: v.openingPublic!, opensAt: v.opensAt, n: 5 }), v.record);
  const seats = ps.map((p) => cc.findSeat(final, p.draw.publicKey, 5));
  assert.equal(new Set(seats).size, 5);
  // Nothing the hub stores names a draw key next to a member.
  const db = JSON.stringify(svc.db.prepare("select * from members").all());
  for (const p of ps) assert.ok(!db.includes(p.draw.publicKey));
});

test("only shuffler j may post round j, with the right sizes and a valid round signature", async () => {
  const { c, ps } = await fullCircle(4);
  await advance(DAY);
  const d = svc.draw(c.cid);
  const shufflerIKs = d.shufflers.map((id) => ps.find((p) => p.id === id)!.ik.publicKey);
  await assert.rejects(svc.postRound(c.cid, 0, await signed(ps[0], c.cid, "round", { attempt: 0, list: [], roundSig: "0x" + "00".repeat(64) })), /onion/);
  for (const p of ps) {
    const onion = await cc.buildOnion(p.draw.publicKey, shufflerIKs, c.cid, 0);
    await svc.postOnion(c.cid, await signed(p, c.cid, "onion", { attempt: 0, onion: b64(onion) }));
  }
  await assert.rejects(svc.postOnion(c.cid, await signed(ps[1], c.cid, "onion", { attempt: 0, onion: b64(new Uint8Array(cc.onionBytes(4, 0))) })), /already/);
  const input = svc.draw(c.cid).onions.map((o) => unb64(o.onion));
  const wrong = ps.find((p) => p.id === d.shufflers[1])!;
  const out = await cc.peelAndShuffle(ps[0].ik, input, c.cid, 0, 0, 4);
  const msg = cc.roundMessage({ circleId: c.cid, attempt: 0, round: 0, inputHash: await cc.listHash(input), outputHash: await cc.listHash(out) });
  await assert.rejects(svc.postRound(c.cid, 0, await signed(wrong, c.cid, "round", { attempt: 0, list: out.map(b64), roundSig: await sign(wrong.ivk, msg) })), /another shuffler/);
  await assert.rejects(svc.postRound(c.cid, 0, await signed(ps[0], c.cid, "round", { attempt: 0, list: out.slice(1).map(b64), roundSig: await sign(ps[0].ivk, msg) })), /4 entries/);
  await assert.rejects(svc.postRound(c.cid, 0, await signed(ps[0], c.cid, "round", { attempt: 0, list: out.map(b64), roundSig: await sign(wrong.ivk, msg) })), /roundSig/);
  await svc.postRound(c.cid, 0, await signed(ps[0], c.cid, "round", { attempt: 0, list: out.map(b64), roundSig: await sign(ps[0].ivk, msg) }));
});

test("a no-go starts a fresh attempt; three failures cancel the circle", async () => {
  const { c, ps } = await fullCircle(3);
  await advance(DAY);
  await runDraw(c.cid, ps, { noGo: ps[2] });
  assert.equal(svc.draw(c.cid).attempt, 1);
  assert.equal(circleState(c.cid), "DRAWING");
  await runDraw(c.cid, ps, { noGo: ps[1] });
  await runDraw(c.cid, ps, { noGo: ps[1] });
  assert.equal(circleState(c.cid), "CANCELLED");
  for (const p of ps) assert.equal(promiseOf(p).state, "RETURNED");
});

test("a member who never posts their onion is dropped after a day and the draw runs again", async () => {
  const { c, ps } = await fullCircle(4);
  await advance(DAY);
  const d = svc.draw(c.cid);
  const shufflerIKs = d.shufflers.map((id) => ps.find((p) => p.id === id)!.ik.publicKey);
  for (const p of ps.slice(0, 3)) {
    await svc.postOnion(c.cid, await signed(p, c.cid, "onion", { attempt: 0, onion: b64(await cc.buildOnion(p.draw.publicKey, shufflerIKs, c.cid, 0)) }));
  }
  await advance(DAY);
  assert.equal(svc.draw(c.cid).attempt, 1);
  assert.equal(svc.member(ps[3].id!).state, "REMOVED");
  assert.equal(promiseOf(ps[3]).state, "RETURNED");
  await runDraw(c.cid, ps.slice(0, 3));
  assert.equal(circleState(c.cid), "MAKING");
});

test("if the record can't be written, the draw retries it and still locks", async () => {
  const { c, ps } = await fullCircle(3);
  await advance(DAY);
  hat.fail = true;
  await runDraw(c.cid, ps);
  assert.equal(circleState(c.cid), "DRAWING");
  hat.fail = false;
  await advance(60_000);
  assert.equal(circleState(c.cid), "MAKING");
});

test("making starts only once the record is committed; a lost record is written again", async () => {
  const { c, ps } = await fullCircle(3);
  await advance(DAY);
  hat.status = "pending";
  await runDraw(c.cid, ps);
  assert.equal(circleState(c.cid), "DRAWING");
  assert.equal(svc.lockView(c.cid).recordTxHash, `0x${"ab".repeat(31)}01`);
  const asked = hat.asked;
  await advance(10_000);
  assert.ok(hat.asked > asked, "the driver looks at a pending record again");
  assert.equal(circleState(c.cid), "DRAWING");

  // The transaction was dropped: the hub writes the record again and follows the new one.
  hat.status = "gone";
  await advance(10_000);
  hat.status = "committed";
  await advance(10_000);
  assert.equal(circleState(c.cid), "MAKING");
  assert.ok(hat.records.length >= 2);
  assert.ok(hat.records.every((r) => r === hat.records[0]));
  assert.notEqual(svc.lockView(c.cid).recordTxHash, `0x${"ab".repeat(31)}01`);
});

test("a record still pending when sealing would close cancels the circle", async () => {
  const { c, ps } = await fullCircle(3);
  await advance(DAY);
  hat.status = "pending";
  await runDraw(c.cid, ps);
  await advance(3 * DAY);
  assert.equal(circleState(c.cid), "CANCELLED");
  for (const p of ps) assert.equal(promiseOf(p).state, "RETURNED");
});

// ---------- cards, pieces, sealing close, opening ----------

test("the whole loop: cards, pieces, a missed piece keeps that promise only (P1), the opening", async () => {
  const { c, ps } = await fullCircle(4);
  await advance(DAY);
  const { final } = await runDraw(c.cid, ps);
  const makesFor = pairs(ps, final);

  // Each member seals a card for whoever makes for them.
  for (const p of ps) {
    const giver = [...makesFor].find(([, r]) => r === p)![0];
    const card = await cc.sealCard(giver.draw.publicKey, te.encode(`${p.handle} likes maps`), c.cid);
    await svc.postCard(c.cid, await signed(p, c.cid, "card", { card: b64(card) }));
  }
  const cards = svc.cards(c.cid).cards.map(unb64);
  for (const p of ps) {
    const mine = await cc.findMyCard(p.draw, cards, c.cid);
    assert.equal(td.decode(mine.card), `${makesFor.get(p)!.handle} likes maps`);
  }

  // Everyone but ps[3] seals; ps[0] replaces theirs.
  for (const p of ps.slice(0, 3)) await sealFor(p, makesFor.get(p)!, c.cid, `for ${makesFor.get(p)!.handle}`);
  await sealFor(ps[0], makesFor.get(ps[0])!, c.cid, `for ${makesFor.get(ps[0])!.handle}, take two`);
  assert.equal(svc.pieces(c.cid).pieces.length, 3);
  assert.deepEqual(svc.view(c.cid).members.map((m) => m.sealed), [true, true, true, false]);
  // Recipients see their hint before the opening.
  const recipient = makesFor.get(ps[1])!;
  const tags = await cc.findMyTags(recipient.draw, svc.pieces(c.cid).pieces.map((x) => unb64(x.tag)), c.cid);
  assert.equal(tags.length, 1);
  assert.deepEqual(tags[0].hint, { kind: "text", text: "from p1" });
  await assert.rejects(Promise.resolve().then(() => svc.opening(c.cid)), /not open yet/);

  await advance(3 * DAY);
  assert.equal(circleState(c.cid), "BACKUP");
  for (const p of ps.slice(0, 3)) assert.equal(promiseOf(p).state, "RETURNED");
  assert.equal(promiseOf(ps[3]).state, "KEPT");
  assert.equal((await fiber.getInvoice(ps[3].paymentHash!))!.status, "Paid");
  await assert.rejects(sealFor(ps[3], makesFor.get(ps[3])!, c.cid, "too late"), /sealing has closed/);

  // Backups close an hour before the opening.
  await advance(2 * DAY - HOUR);
  assert.equal(circleState(c.cid), "WAITING");
  await advance(HOUR);
  assert.equal(circleState(c.cid), "OPENED");
  const { openingPrivate, openingPublic } = svc.opening(c.cid);
  assert.ok(await cc.openingKeyMatches(openingPrivate as Hex, openingPublic as Hex));
  const opening = { privateKey: openingPrivate as Hex, publicKey: openingPublic as Hex };
  for (const p of ps.slice(0, 3)) {
    const r = makesFor.get(p)!;
    const all = svc.pieces(c.cid).pieces;
    const [t] = await cc.findMyTags(r.draw, all.map((x) => unb64(x.tag)), c.cid);
    const body = readFileSync(svc.bodyPath(c.cid, t.bodySha256.slice(2)));
    const got = await cc.openPiece(r.draw, opening, c.cid, unb64(all[t.index].tag), new Uint8Array(body));
    assert.equal(td.decode(got.content), p === ps[0] ? `for ${r.handle}, take two` : `for ${r.handle}`);
  }
});

test("with the pot rule, a miss goes straight to waiting", async () => {
  const { c, ps } = await fullCircle(3, { settings: { ...LOOP, miss: "pot" }, opensAt: clock + 5 * DAY });
  await advance(DAY);
  await runDraw(c.cid, ps);
  await advance(3 * DAY);
  assert.equal(circleState(c.cid), "WAITING");
  for (const p of ps) assert.equal(promiseOf(p).state, "KEPT");
});

test("pieces must be padded: tag size and body bucket are checked", async () => {
  const { c, ps } = await fullCircle(3);
  await advance(DAY);
  await runDraw(c.cid, ps);
  await assert.rejects(svc.postPiece(c.cid, await signed(ps[0], c.cid, "piece", { tag: b64(new Uint8Array(100)), body: b64(new Uint8Array(16 * 1024)) })), /tag is/);
  await assert.rejects(svc.postPiece(c.cid, await signed(ps[0], c.cid, "piece", { tag: b64(new Uint8Array(cc.TAG_BYTES)), body: b64(new Uint8Array(1000)) })), /bucket/);
  const stranger = await person("stranger");
  stranger.id = ps[0].id;
  await assert.rejects(svc.postPiece(c.cid, await signed(stranger, c.cid, "piece", { tag: "", body: "" })), /signature/);
});

// ---------- letters ----------

test("letters: the honoree joins with their code, puts down no promise, and writers seal to them", async () => {
  const host = await person("host"), dami = await person("dami"), ana = await person("ana");
  const c = await makeCircle(host, {
    template: "letters", settings: { who: "one", ask: "host", prompt: "A memory with Dami", seal: ["write"], miss: "pot", names: "reveal" },
    honoree: { handle: "dami" }, sealBy: clock + 2 * DAY, opensAt: clock + 3 * DAY,
  });
  assert.ok(c.honoreeCode);
  await assert.rejects(join(c.cid, await person("dami")), /kept for the person/);
  await assert.rejects(join(c.cid, dami, { role: "honoree", honoreeCode: "wrong" }), /honoree code/);
  const r = await join(c.cid, dami, { role: "honoree", honoreeCode: c.honoreeCode });
  assert.equal(r.invoice, null);
  assert.equal(svc.member(dami.id!).state, "IN");
  await join(c.cid, ana);
  await pay(host, ana);
  assert.ok(!("honoreeCode" in svc.publicView(c.code).settings));
  await advance(DAY);
  assert.equal(circleState(c.cid), "MAKING");
  const opening = svc.circle(c.cid).opening_public as Hex;
  const letter = await cc.sealPiece(dami.ik.publicKey, opening, c.cid, { header: {}, content: te.encode("Remember the lake") });
  await svc.postPiece(c.cid, await signed(ana, c.cid, "piece", { tag: b64(letter.tag), body: b64(letter.body) }));
  await advance(DAY);
  assert.equal(promiseOf(ana).state, "RETURNED");
  assert.equal(promiseOf(host).state, "KEPT");
  assert.equal(circleState(c.cid), "WAITING");
});

test("user errors carry a status", async () => {
  await assert.rejects(Promise.resolve().then(() => svc.circle("0x" + "00".repeat(16))), (e: unknown) => e instanceof UserError && e.status === 404);
});

test("every kind of circle the app offers can be created, and no other", async () => {
  for (const template of cc.TEMPLATE_IDS) await makeCircle(await person("host"), { template });
  await assert.rejects(makeCircle(await person("host"), { template: "gift" }), /template must be one of/);
});

// ---------- over HTTP ----------

test("http: create, the join page, a signed join, and errors as status codes", async () => {
  const { createApi } = await import("../src/api.ts");
  const { Service } = await import("../src/service.ts");
  const server = createApi(new Service(svc.db, fiber, cfg), quiet, svc, undefined, undefined, () => "https://handover.example/").listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (p: string, body: unknown) => fetch(base + p, { method: "POST", body: JSON.stringify(body) });
  try {
    const hub = await (await fetch(`${base}/hub`)).json();
    assert.equal(hub.site, "https://handover.example/");
    assert.equal(hub.now, clock);
    // An address that can't be read is refused, and the server stays up.
    assert.equal(await new Promise((r) => httpGet({ port: new URL(base).port, path: "//" }, (res) => r(res.resume().statusCode))), 400);
    const host = await person("host"), ana = await person("ana");
    const cid = cc.newCircleId();
    const payload = { cid, name: "Zines", template: "exchange", settings: LOOP, promiseAmount: "0", joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 4 * DAY, host: keys(host) };
    const made = await post("/circles", await signed(host, cid, "create", payload, { member: false }));
    assert.equal(made.status, 200);
    const { code } = await made.json();
    const page = await (await fetch(`${base}/circles/c/${code}`)).json();
    assert.equal(page.name, "Zines");
    assert.equal(page.host, "host");
    const bad = await signed(ana, cid, "join", keys(ana), { member: false });
    bad.sig = "0x" + "11".repeat(64);
    assert.equal((await post(`/circles/${cid}/join`, bad)).status, 401);
    assert.equal((await post(`/circles/${cid}/join`, await signed(ana, cid, "join", keys(ana), { member: false }))).status, 200);
    const view = await (await fetch(`${base}/circles/${cid}`)).json();
    assert.deepEqual(view.members.map((m: { handle: string; state: string }) => [m.handle, m.state]), [["host", "IN"], ["ana", "IN"]]);
    assert.equal((await fetch(`${base}/circles/${cid}/bodies/${"00".repeat(32)}`)).status, 404);
    assert.equal((await fetch(`${base}/circles/${cid}/opening`)).status, 403);
  } finally {
    server.close();
  }
});

// ---------- backups, payouts, makers on call, showed up (§4.8, §4.9.5, §4.9.6) ----------

// D8: a kept promise goes on whole; the 10% fee is only on paid work (requests).
const PAYOUT = PROMISE;
// The fake node stamps invoices with the wall clock; the test clock runs days ahead.
const inv = (amount: bigint) => `del:${JSON.stringify({ hash: toHex(randomBytes(32)), amount: amount.toString(), expiry: 30 * 86400 })}`;

/** A maker with a deliverer key, slots on their node and an offer. */
async function maker(handle: string) {
  const x = await generateX25519(), sk = await generateEd25519();
  const id = requests.registerDeliverer({ handle, displayName: handle, x25519PublicKey: x.publicKey, signingPublicKey: sk.publicKey }).id;
  const seed = new Uint8Array(randomBytes(32));
  const slots = slotHashes(seed, 0, 3);
  for (const s of slots) fiber.deliverer.set(s.paymentHash, slotSecret(seed, s.slot));
  await requests.addSlots(id, slots, await sign(sk, slotBatchMessage(slots)));
  requests.createOffer({ delivererId: id, title: "Zines", price: "100000000", deliveryWindowSec: 3600 });
  return { id, handle, x, sk };
}
type Maker = Awaited<ReturnType<typeof maker>>;

/** Everyone seals except `misser`; sealing closes. Returns who is left waiting. */
async function oneMiss(n: number, over: Record<string, unknown> = {}) {
  const { c, ps } = await fullCircle(n, over);
  await advance(DAY);
  const { final } = await runDraw(c.cid, ps);
  const to = pairs(ps, final);
  const misser = ps[n - 1];
  for (const p of ps) if (p !== misser) await sealFor(p, to.get(p)!, c.cid, `for ${to.get(p)!.handle}`);
  await advance(3 * DAY);
  return { c, ps, to, misser, waiter: to.get(misser)! };
}

async function postWaiting(cid: string, p: Person) {
  const backup = await generateX25519(), review = await generateEd25519();
  const r = await svc.postWaiting(cid, await signed(p, cid, "waiting", {
    drawPrivate: p.draw.privateKey, card: b64(randomBytes(12 + cc.CARD_BYTES + 16)), backupKey: backup.publicKey, reviewKey: review.publicKey,
  }));
  return { ...r, backup, review };
}

async function take(cid: string, waitingId: number, m: Maker, by?: Person) {
  const payload = JSON.stringify({ waitingId, delivererId: m.id });
  const makerSig = await sign(m.sk, await cc.actionMessage({ circleId: cid, action: "take", body: te.encode(payload), time: clock }));
  const env = by ? await signed(by, cid, "take", JSON.parse(payload)) : { payload, time: clock, sig: makerSig };
  return svc.take(cid, waitingId, { ...env, payload, makerSig });
}

async function deliverBackup(m: Maker, t: { requestId: number; paymentHash: Hex; backupKey: Hex }, review: KeyPair, text: string) {
  const preimage = fiber.deliverer.get(t.paymentHash)!;
  const ciphertext = Buffer.from(await sealDeliverable(m.x, t.backupKey, preimage, te.encode(text)));
  const commitment = await sign(m.sk, await commitmentMessage({
    requestId: t.requestId, paymentHash: t.paymentHash, ciphertext, buyerPublicKey: t.backupKey, reviewPublicKey: review.publicKey,
  }));
  const payoutInvoice = `del:${JSON.stringify({ hash: t.paymentHash, amount: PAYOUT.toString() })}`;
  await requests.deliver(t.requestId, { payoutInvoice, ciphertext, commitment });
  return ciphertext;
}

const waitingRow = (id: number) => svc.db.prepare("select * from waiting where id = ?").get(id) as any;

test("backup: the person waiting proves it, a member who sealed takes it, is paid on delivery, and it opens at the opening", async () => {
  const { c, ps, misser, waiter } = await oneMiss(4);
  assert.equal(circleState(c.cid), "BACKUP");
  assert.equal(promiseOf(misser).state, "KEPT");

  // Nobody else can claim a backup: a member whose piece came, or a key from outside the draw.
  const got = ps.find((p) => p !== waiter)!;
  await assert.rejects(postWaiting(c.cid, got), /a piece was sealed for you/);
  const outsider = { ...got, draw: await generateX25519() };
  await assert.rejects(postWaiting(c.cid, outsider), /isn't in this circle's draw/);

  const w = await postWaiting(c.cid, waiter);
  await assert.rejects(postWaiting(c.cid, waiter), /already asked/);
  const list = svc.waitingList(c.cid);
  assert.equal(list.waiting.length, 1);
  assert.equal(list.waiting[0].amount, PAYOUT.toString());
  assert.equal(list.waiting[0].unpaid, false);
  assert.ok(!JSON.stringify(list).includes(waiter.draw.publicKey) && !("member_id" in list.waiting[0]));

  const m1 = await maker("maker_one");
  await assert.rejects(take(c.cid, w.waitingId, m1, misser), /whose piece is sealed/);
  await assert.rejects(take(c.cid, w.waitingId, m1, waiter), /your own backup/);
  await assert.rejects(take(c.cid, w.waitingId, m1), /not on call/);
  const giver = ps.find((p) => p !== misser && p !== waiter)!;
  const other = await maker("maker_two");
  // The maker's own key must agree: a member can't sign someone else up.
  await assert.rejects(svc.take(c.cid, w.waitingId, { ...(await signed(giver, c.cid, "take", { waitingId: w.waitingId, delivererId: other.id })), makerSig: `0x${"00".repeat(64)}` }), /makerSig/);

  const t = await take(c.cid, w.waitingId, m1, giver);
  assert.equal(t.backupKey, w.backup.publicKey);
  assert.equal(waitingRow(w.waitingId).state, "TAKEN");
  assert.equal(promiseOf(misser).state, "PAYING_ON");
  const fourth = ps.find((p) => p !== misser && p !== waiter && p !== giver)!;
  await assert.rejects(take(c.cid, w.waitingId, other, fourth), /no longer open/);

  await deliverBackup(m1, t, w.review, "A backup zine");
  await drain();
  assert.equal(promiseOf(misser).state, "PAID_ON");
  assert.equal(waitingRow(w.waitingId).state, "DELIVERED");
  // The maker is paid now; the key to the piece waits for the opening.
  assert.equal(fiber.payments.get(t.paymentHash)!.status, "Success");
  assert.equal(requests.view(t.requestId).preimage, null);
  assert.throws(() => requests.receipt(t.requestId), /opening/);

  await advance(2 * DAY);
  assert.equal(circleState(c.cid), "OPENED");
  const opening = svc.opening(c.cid);
  assert.equal(opening.backups.length, 1);
  const stored = readFileSync(requests.blobPath(t.requestId)!);
  const opened = await openDeliverable(w.backup, m1.x.publicKey, opening.backups[0].preimage, new Uint8Array(stored));
  assert.equal(td.decode(opened), "A backup zine");
  assert.ok(requests.view(t.requestId).preimage);
});

test("backup: while the missed promise is still being kept, the waiting notice is refused with 'ask again'", async () => {
  const { c, misser, waiter } = await oneMiss(3);
  const pr = promiseOf(misser);
  svc.db.prepare("update promises set state = 'KEEPING' where id = ?").run(pr.id);
  await assert.rejects(postWaiting(c.cid, waiter), (e: any) => e.status === 503 && /ask again shortly/.test(e.message));
  svc.db.prepare("update promises set state = 'KEPT' where id = ?").run(pr.id);
  const w = await postWaiting(c.cid, waiter);
  assert.equal(waitingRow(w.waitingId).promise_id, pr.id);
});

test("backup: if nobody takes it, the person waiting is paid the whole kept promise", async () => {
  const { c, misser, waiter } = await oneMiss(3);
  const w = await postWaiting(c.cid, waiter);
  await advance(2 * DAY - HOUR);
  assert.equal(circleState(c.cid), "WAITING");
  assert.equal(waitingRow(w.waitingId).state, "OWED");
  // Their wallet gets room for exactly this, once they've named it themselves.
  assert.deepEqual(await svc.nameWallet(c.cid, await signed(waiter, c.cid, "wallet", { pubkey: "02" })), { memberId: waiter.id, pubkey: "02" });
  assert.deepEqual([svc.owedTo(waiter.id!), svc.owedTo(misser.id!)], [[PAYOUT], []]);
  await assert.rejects(svc.waitingPayout(c.cid, await signed(waiter, c.cid, "waiting-payout", { invoice: inv((PROMISE * 9n) / 10n) })), /amount must be/);
  await assert.rejects(svc.waitingPayout(c.cid, await signed(misser, c.cid, "waiting-payout", { invoice: inv(PAYOUT) })), /not waiting/);
  const r = await svc.waitingPayout(c.cid, await signed(waiter, c.cid, "waiting-payout", { invoice: inv(PAYOUT) }));
  assert.equal(r.amount, PAYOUT.toString());
  await drain();
  assert.equal(waitingRow(w.waitingId).state, "PAID");
  assert.deepEqual(svc.owedTo(waiter.id!), []);
  assert.equal(promiseOf(misser).state, "PAID_ON");
  const me = await svc.mine(c.cid, await signed(waiter, c.cid, "mine", {}));
  assert.equal(me.waiting!.payout!.state, "PAID");
});

test("backup: a failed payout leaves the promise kept and the person owed again", async () => {
  const { c, misser, waiter } = await oneMiss(3);
  const w = await postWaiting(c.cid, waiter);
  await advance(2 * DAY - HOUR);
  fiber.payoutMode = "fail";
  const invoice = inv(PAYOUT);
  await svc.waitingPayout(c.cid, await signed(waiter, c.cid, "waiting-payout", { invoice }));
  await drain(8);
  assert.equal(waitingRow(w.waitingId).state, "OWED");
  assert.equal(promiseOf(misser).state, "KEPT");
  fiber.payoutMode = "succeed";
  const again = inv(PAYOUT);
  await assert.rejects(svc.waitingPayout(c.cid, await signed(waiter, c.cid, "waiting-payout", { invoice })), /used before/);
  await svc.waitingPayout(c.cid, await signed(waiter, c.cid, "waiting-payout", { invoice: again }));
  await drain();
  assert.equal(waitingRow(w.waitingId).state, "PAID");
});

test("backup: a backup that isn't delivered in time is open again for someone else", async () => {
  const { c, ps, misser, waiter } = await oneMiss(4);
  const w = await postWaiting(c.cid, waiter);
  const m1 = await maker("maker_one");
  const giver = ps.find((p) => p !== misser && p !== waiter)!;
  const t = await take(c.cid, w.waitingId, m1, giver);
  // The engine runs on the wall clock: move this request's deadline into the past.
  svc.db.prepare("update requests set delivery_deadline = ? where id = ?").run(Date.now() - 1, t.requestId);
  await drain();
  assert.equal(promiseOf(misser).state, "KEPT");
  assert.equal(waitingRow(w.waitingId).state, "WAITING");
  assert.equal(svc.waitingList(c.cid).waiting[0].requestId, null);
});

test("pot: after the opening the host is paid every kept promise, whole", async () => {
  const { c, ps, misser } = await oneMiss(3, { settings: { ...LOOP, miss: "pot" }, opensAt: clock + 5 * DAY });
  const host = ps[0];
  await assert.rejects(svc.setPot(c.cid, await signed(host, c.cid, "pot", { invoice: inv(PAYOUT) })), /after the opening/);
  await advance(DAY);
  assert.equal(circleState(c.cid), "OPENED");
  await assert.rejects(svc.setPot(c.cid, await signed(ps[1], c.cid, "pot", { invoice: inv(PAYOUT) })), /only the host/);
  await svc.setPot(c.cid, await signed(host, c.cid, "pot", { invoice: inv(PAYOUT) }));
  await drain();
  assert.equal(promiseOf(misser).state, "PAID_ON");
  await assert.rejects(svc.setPot(c.cid, await signed(host, c.cid, "pot", { invoice: inv(PAYOUT) })), /empty/);
});

test("on call: the host lists a maker, who sees the notice (never the members) and can take it", async () => {
  const { c: made, ps } = await fullCircle(4);
  const host = ps[0];
  const m = await maker("on_call");
  const sealedKey = b64(randomBytes(32 + 12 + 32 + 16));
  await assert.rejects(svc.addOnCall(made.cid, await signed(ps[1], made.cid, "on-call", { handle: "on_call", sealedKey })), /host/);
  await assert.rejects(svc.addOnCall(made.cid, await signed(host, made.cid, "on-call", { handle: "nobody", sealedKey })), /not found/);
  await svc.addOnCall(made.cid, await signed(host, made.cid, "on-call", { handle: "on_call", sealedKey }));
  assert.equal(svc.onCallFor(m.id).length, 1);
  assert.equal(svc.onCallFor(m.id)[0].sealedKey, sealedKey);
  assert.deepEqual(svc.view(made.cid).onCall, ["on_call"]);
  // Without the sealed key: it's random, so a short handle turns up in its base64 now and then.
  assert.ok(!JSON.stringify(svc.onCallFor(m.id).map(({ sealedKey: _, ...c }) => c)).includes(ps[1].handle));

  await advance(DAY);
  const { final } = await runDraw(made.cid, ps);
  const to = pairs(ps, final);
  const misser = ps[3];
  for (const p of ps) if (p !== misser) await sealFor(p, to.get(p)!, made.cid, "x");
  await advance(3 * DAY);
  const w = await postWaiting(made.cid, to.get(misser)!);
  assert.equal(svc.onCallFor(m.id)[0].waiting.length, 1);
  const t = await take(made.cid, w.waitingId, m);
  assert.ok(t.requestId);
  assert.equal(waitingRow(w.waitingId).state, "TAKEN");

  await svc.removeOnCall(made.cid, await signed(host, made.cid, "on-call-remove", { handle: "on_call" }));
  assert.equal(svc.onCallFor(m.id).length, 0);
  assert.deepEqual(svc.view(made.cid).onCall, []);
});

test("showed up: the hub signs a statement for a member who sealed in time, and nobody else", async () => {
  const { c, ps, misser } = await oneMiss(3);
  const sealer = ps.find((p) => p !== misser)!;
  const s = await svc.showedUp(c.cid, await signed(sealer, c.cid, "showed-up", {}));
  assert.equal(s.ik, sealer.ik.publicKey);
  assert.equal(s.record, svc.circle(c.cid).record);
  assert.deepEqual(await cc.verifyShowedUp(s, hubKey.publicKey), { ok: true });
  assert.equal((await cc.verifyShowedUp({ ...s, sealedAt: s.sealedAt - 1 }, hubKey.publicKey)).ok, false);
  assert.equal((await cc.verifyShowedUp(s, (await generateEd25519()).publicKey)).ok, false);
  await assert.rejects(svc.showedUp(c.cid, await signed(misser, c.cid, "showed-up", {})), /no piece of yours/);
});

test("promise link: a member whose link lapsed gets a new one before sign-ups close", async () => {
  const host = await person("host"), ana = await person("ana");
  const c = await makeCircle(host);
  await join(c.cid, ana);
  fiber.expire(ana.paymentHash!);
  await drain();
  assert.equal(promiseOf(ana).state, "ABANDONED");
  const r = await svc.renewPromise(c.cid, await signed(ana, c.cid, "promise", {}));
  assert.ok(r.invoice && r.paymentHash !== ana.paymentHash);
  fiber.buyerPays(r.paymentHash!);
  await drain();
  assert.equal(svc.member(ana.id!).state, "IN");
  await assert.rejects(svc.renewPromise(c.cid, await signed(ana, c.cid, "promise", {})), /already in/);
});

test("promise link: an unpaid link is cancelled for a new one at once, but not once a payment is on it", async () => {
  const host = await person("host"), ana = await person("ana");
  const c = await makeCircle(host);
  await join(c.cid, ana);
  const r = await svc.renewPromise(c.cid, await signed(ana, c.cid, "promise", {}));
  assert.notEqual(r.paymentHash, ana.paymentHash);
  assert.equal((await fiber.getInvoice(ana.paymentHash! as `0x${string}`))?.status, "Cancelled");
  fiber.buyerPays(r.paymentHash!);
  await assert.rejects(svc.renewPromise(c.cid, await signed(ana, c.cid, "promise", {})), /on its way/);
  assert.equal((await fiber.getInvoice(r.paymentHash! as `0x${string}`))?.status, "Received");
  await drain();
  assert.equal(svc.member(ana.id!).state, "IN");
});

test("miss rule none is only for circles with no promise", async () => {
  await assert.rejects(makeCircle(await person("host"), { settings: { ...LOOP, miss: "none" } }), /backup maker or the pot/);
  const c = await makeCircle(await person("host2"), { settings: { ...LOOP, miss: "none" }, promiseAmount: "0" });
  assert.ok(c.cid);
});

// ---------- after the opening (§4.10) ----------

const LETTERS = { who: "one", ask: "host", prompt: "A memory with them", seal: ["write"], miss: "none", names: "reveal" };

/** A circle of n where everyone seals, run to its opening. */
async function openedCircle(n: number, over: Record<string, unknown> = {}, text = (to: Person) => `for ${to.handle}`) {
  const { c, ps } = await fullCircle(n, over);
  await advance(DAY);
  const { final } = await runDraw(c.cid, ps);
  const to = pairs(ps, final);
  for (const p of ps) await sealFor(p, to.get(p)!, c.cid, text(to.get(p)!));
  await advance(5 * DAY);
  assert.equal(circleState(c.cid), "OPENED");
  return { c, ps, to };
}

const statement = async (cid: string, p: Person) => svc.showedUp(cid, await signed(p, cid, "showed-up", {}));

/** n opened circles of 4 in which the same person sealed, never as host: their statements and old keys. */
async function aRecord(n: number) {
  const out: { st: cc.ShowedUp; old: Person }[] = [];
  for (let i = 0; i < n; i++) {
    const { c, ps } = await openedCircle(4);
    out.push({ st: await statement(c.cid, ps[1]), old: ps[1] });
  }
  return out;
}

/** What a joining device sends: each statement, with a signature by that old membership over the new circle and IK. */
const recordFor = (cid: string, joiner: Person, entries: { st: cc.ShowedUp; old: Person }[]) =>
  Promise.all(entries.map(async (e) => ({ statement: e.st, sig: await sign(e.old.ivk, cc.recordMessage({ circleId: cid, ik: joiner.ik.publicKey })) })));

const shelve = async (cid: string, p: Person, item: Uint8Array) => svc.postShelf(cid, await signed(p, cid, "shelf", { item: b64(item) }));

test("shelf: after the opening a member shelves what they received, readable only under the circle key, and can take it down", async () => {
  const { c: early, ps: eps } = await fullCircle(3);
  const C = cc.newSecret32();
  const item = await cc.sealShelfItem(C, early.cid, cc.pad(te.encode("a zine"), cc.PIECE_BUCKETS[0] - 28));
  await assert.rejects(shelve(early.cid, eps[0], item), /after the opening/);
  const { c, ps } = await openedCircle(3);

  const mine = await cc.sealShelfItem(C, c.cid, cc.pad(te.encode("a zine"), cc.PIECE_BUCKETS[0] - 28));
  await assert.rejects(shelve(c.cid, ps[0], mine.subarray(1)), /padded to a piece size/);
  await assert.rejects(shelve(c.cid, ps[0], await cc.sealShelfItem(C, c.cid, cc.pad(te.encode("big"), cc.PIECE_BUCKETS[1] - 28))), /at most 16384/);
  const { id } = await shelve(c.cid, ps[0], mine);
  await assert.rejects(shelve(c.cid, ps[0], mine), /everything you received/);

  const sh = svc.shelf(c.cid);
  assert.equal(sh.bucket, cc.PIECE_BUCKETS[0]);
  assert.deepEqual(Object.keys(sh.items[0]).sort(), ["body", "id", "postedAt"]);
  const body = new Uint8Array(readFileSync(svc.bodyPath(c.cid, sh.items[0].body)));
  assert.equal(td.decode(cc.unpad(await cc.openShelfItem(C, c.cid, body))), "a zine");
  await assert.rejects(cc.openShelfItem(cc.newSecret32(), c.cid, body), /decryption failed/);

  await assert.rejects(svc.removeShelf(c.cid, id, await signed(ps[1], c.cid, "shelf-remove", { id })), /isn't one of your/);
  await svc.removeShelf(c.cid, id, await signed(ps[0], c.cid, "shelf-remove", { id }));
  assert.equal(svc.shelf(c.cid).items.length, 0);
  assert.throws(() => svc.bodyPath(c.cid, sh.items[0].body), /no such piece/);
  // Taken down, it can go up again.
  await shelve(c.cid, ps[0], mine);
});

test("shelf: in a names-never circle every item is padded to the circle's largest piece", async () => {
  const { c, ps } = await openedCircle(3, { settings: { ...LOOP, names: "never" } }, (to) => (to === undefined ? "" : to.handle === "p1" ? "x".repeat(20_000) : "short"));
  const C = cc.newSecret32();
  assert.equal(svc.shelf(c.cid).bucket, cc.PIECE_BUCKETS[1]);
  await assert.rejects(shelve(c.cid, ps[0], await cc.sealShelfItem(C, c.cid, cc.pad(te.encode("short"), cc.PIECE_BUCKETS[0] - 28))), /padded to 262144/);
  await shelve(c.cid, ps[0], await cc.sealShelfItem(C, c.cid, cc.pad(te.encode("short"), cc.PIECE_BUCKETS[1] - 28)));
});

test("thank-you notes: after the opening, one per piece received, one size, opened only by the giver", async () => {
  const { c, ps, to } = await openedCircle(3);
  const giver = ps[0], recipient = to.get(giver)!;
  const note = (text: string) => cc.sealThanks(giver.ik.publicKey, cc.pad(te.encode(text), cc.NOTE_BYTES), c.cid);
  await assert.rejects(svc.postNote(c.cid, await signed(recipient, c.cid, "note", { note: b64((await note("x")).subarray(1)) })), /2108 bytes/);
  await svc.postNote(c.cid, await signed(recipient, c.cid, "note", { note: b64(await note("thank you, it's on my wall")) }));
  await assert.rejects(svc.postNote(c.cid, await signed(recipient, c.cid, "note", { note: b64(await note("again")) })), /one thank-you per piece/);
  const other = ps.find((p) => p !== giver && p !== recipient)!;
  await svc.postNote(c.cid, await signed(other, c.cid, "note", { note: b64(await cc.sealThanks(recipient.ik.publicKey, cc.pad(te.encode("ta"), cc.NOTE_BYTES), c.cid)) }));

  const notes = svc.notes(c.cid).notes.map(unb64);
  assert.deepEqual(notes.map((n) => n.length), [cc.SEALED_NOTE_BYTES, cc.SEALED_NOTE_BYTES]);
  const mine = await cc.trialOpen(giver.ik, notes, cc.CIRCLE_DOMAIN.thanks, c.cid);
  assert.deepEqual(mine.map((f) => td.decode(cc.unpad(f.plaintext))), ["thank you, it's on my wall"]);
  assert.equal((await cc.trialOpen(other.ik, notes, cc.CIRCLE_DOMAIN.thanks, c.cid)).length, 0);
  // A note can name only a backup made for the sender.
  await assert.rejects(svc.postNote(c.cid, await signed(other, c.cid, "note", { note: b64(await note("x")), requestId: 1 })), /backup made for you/);
});

test("run it again: the host links the next round; its notice opens under the old circle key; nobody is carried over", async () => {
  const { c, ps } = await openedCircle(3);
  const newHost = await person("host_again");
  const child = await makeCircle(newHost, { after: c.cid, joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY });
  assert.equal(svc.view(child.cid).after, c.cid);
  const C = cc.newSecret32();
  const notice = await cc.sealForCircle(C, c.cid, "next", cc.pad(te.encode(JSON.stringify({ code: child.code })), cc.NEXT_NOTICE_BYTES));
  await assert.rejects(svc.postNext(c.cid, await signed(ps[1], c.cid, "next", { child: child.cid, notice: b64(notice) })), /only the host/);
  const stray = await makeCircle(await person("stray"));
  await assert.rejects(svc.postNext(c.cid, await signed(ps[0], c.cid, "next", { child: stray.cid, notice: b64(notice) })), /made after this circle/);
  await assert.rejects(svc.postNext(child.cid, await signed(newHost, child.cid, "next", { child: child.cid, notice: b64(notice) })), /after its opening/);
  assert.equal(svc.next(c.cid).notice, null);

  await svc.postNext(c.cid, await signed(ps[0], c.cid, "next", { child: child.cid, notice: b64(notice) }));
  assert.equal(svc.view(c.cid).runsAgain, true);
  const opened = JSON.parse(td.decode(cc.unpad(await cc.openForCircle(C, c.cid, "next", unb64(svc.next(c.cid).notice!)))));
  assert.equal(opened.code, child.code);
  assert.deepEqual(svc.view(child.cid).members.map((m) => m.handle), ["host_again"]);
  await assert.rejects(svc.postNext(c.cid, await signed(ps[0], c.cid, "next", { child: child.cid, notice: b64(notice) })), /already runs again/);
});

test("letters from a circle: invites for every member but the honoree, their own link, and no second one within 30 days", async () => {
  const { c, ps } = await fullCircle(4);
  const [starter, honoree] = [ps[1], ps[2]];
  const others = ps.filter((p) => p !== starter && p !== honoree);
  let n = 0;
  const letters = async (over: Record<string, unknown> = {}) => makeCircle(await person(`starter_l${n++}`), {
    after: c.cid, template: "letters", settings: LETTERS, promiseAmount: "0", honoree: { handle: honoree.handle }, ...over,
  });
  const invite = (p: Person, what: string) => cc.sealInvite(p.ik.publicKey, te.encode(what), c.cid);
  const post = async (by: Person, child: string, to: Person[], o: { honoreeInvite?: Uint8Array } = {}) => svc.postLetters(c.cid, await signed(by, c.cid, "letters", {
    child, honoreeInvite: b64(o.honoreeInvite ?? await invite(honoree, "honoree link")), invites: await Promise.all(to.map(async (p) => ({ member: p.id, invite: b64(await invite(p, "writer invite")) }))),
  }));

  const child = await letters();
  await assert.rejects(post(starter, child.cid, [...others, honoree]), /never go to the person the letters are for/);
  const self = await makeCircle(await person("self_l"), { after: c.cid, template: "letters", settings: LETTERS, promiseAmount: "0", honoree: { handle: starter.handle } });
  await assert.rejects(post(starter, self.cid, others), /for yourself/);
  const elsewhere = await makeCircle(await person("else_l"), { template: "letters", settings: LETTERS, promiseAmount: "0", honoree: { handle: honoree.handle } });
  await assert.rejects(post(starter, elsewhere.cid, others), /made after this circle/);
  await post(starter, child.cid, others);

  const blobs = svc.invites(c.cid).invites.map(unb64);
  assert.equal(blobs.length, 1 + others.length);
  assert.ok(blobs.every((b) => b.length === cc.SEALED_INVITE_BYTES));
  assert.deepEqual((await cc.findMyInvites(honoree.ik, blobs, c.cid)).map((x) => td.decode(x)), ["honoree link"]);
  for (const p of others) assert.deepEqual((await cc.findMyInvites(p.ik, blobs, c.cid)).map((x) => td.decode(x)), ["writer invite"]);
  assert.deepEqual(await cc.findMyInvites(starter.ik, blobs, c.cid), []);

  await assert.rejects(post(starter, child.cid, others), /already posted/);
  const again = await letters();
  await assert.rejects(post(others[0], again.cid, [starter]), /in the last 30 days/);
  clock += 31 * DAY;
  const later = await letters({ joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY });
  await post(others[0], later.cid, [starter]);
});

test("a record lowers the promise: only opened circles of 4 or more, with a promise, not hosted by the one presenting", async () => {
  await assert.rejects(makeCircle(await person("h0"), { settings: { ...LOOP, record: { min: 2, share: "half" } }, promiseAmount: "0", settings_: 1 }), /this circle has none/);
  await assert.rejects(makeCircle(await person("h1"), { settings: { ...LOOP, record: { min: 1, share: "half" } } }), /record.min/);

  const [a, f] = await aRecord(2);
  const small = await openedCircle(3);
  const b = { st: await statement(small.c.cid, small.ps[1]), old: small.ps[1] };
  const own = await openedCircle(4);
  const d = { st: await statement(own.c.cid, own.ps[0]), old: own.ps[0] };
  const free = await openedCircle(4, { promiseAmount: "0", settings: { ...LOOP, miss: "none" } });
  const e = { st: await statement(free.c.cid, free.ps[1]), old: free.ps[1] };
  const { c: unopened, ps: ups } = await fullCircle(4);
  await advance(DAY);
  const { final } = await runDraw(unopened.cid, ups);
  const to = pairs(ups, final);
  for (const p of ups) await sealFor(p, to.get(p)!, unopened.cid, "x");
  await advance(3 * DAY);
  assert.notEqual(circleState(unopened.cid), "OPENED");
  const u = { st: await statement(unopened.cid, ups[1]), old: ups[1] };

  const n1 = await makeCircle(await person("n1host"), { settings: { ...LOOP, record: { min: 2, share: "half" } } });
  const ama = await person("ama");
  const r1 = await join(n1.cid, ama, { record: await recordFor(n1.cid, ama, [a, b, d, e, u]) });
  assert.equal(r1.recordCount, 1);
  assert.equal(r1.amount, PROMISE.toString());

  // The same membership can't count twice in one circle, and a statement can't be lent: its signature binds the new IK.
  const ama2 = await person("ama2");
  await assert.rejects(join(n1.cid, ama2, { record: await recordFor(n1.cid, ama2, [a, f]) }), /already used/);
  const lent = await recordFor(n1.cid, ama, [f]);
  await assert.rejects(join(n1.cid, ama2, { record: lent }), /doesn't verify/);
  const forged = [{ statement: { ...f.st, sealedAt: f.st.sealedAt - 1 }, sig: (await recordFor(n1.cid, ama2, [f]))[0].sig }];
  await assert.rejects(join(n1.cid, ama2, { record: forged }), /doesn't verify/);

  const n2 = await makeCircle(await person("n2host"), { settings: { ...LOOP, record: { min: 2, share: "half" } } });
  const ama3 = await person("ama3");
  const r2 = await join(n2.cid, ama3, { record: await recordFor(n2.cid, ama3, [a, f]) });
  assert.equal(r2.recordCount, 2);
  assert.equal(r2.amount, (PROMISE / 2n).toString());
  assert.equal(svc.view(n2.cid).withRecord, 1);
  assert.ok(!JSON.stringify(svc.view(n2.cid)).includes(a.st.circleId));
});

test("a missed piece with no promise posts an unpaid notice; a volunteer makes it and it opens at the opening", async () => {
  const rec = await aRecord(2);
  const ps = [await person("host"), await person("p1"), await person("p2")];
  const c = await makeCircle(ps[0], { settings: { ...LOOP, record: { min: 2, share: "none" } } });
  for (const p of ps.slice(1)) await join(c.cid, p);
  const ama = await person("ama");
  const r = await join(c.cid, ama, { record: await recordFor(c.cid, ama, rec) });
  assert.equal(r.invoice, null);
  assert.equal(svc.member(ama.id!).state, "IN");
  await pay(...ps);
  const all = [...ps, ama];
  await advance(DAY);
  const { final } = await runDraw(c.cid, all);
  const to = pairs(all, final);
  for (const p of all) if (p !== ama) await sealFor(p, to.get(p)!, c.cid, `for ${to.get(p)!.handle}`);
  await advance(3 * DAY);
  assert.equal(circleState(c.cid), "BACKUP");
  assert.equal(svc.db.prepare("select count(*) n from promises where circle_id = ? and state = 'KEPT'").get(svc.circle(c.cid).id)!.n, 0);

  const waiter = to.get(ama)!;
  const w = await postWaiting(c.cid, waiter);
  assert.equal(w.unpaid, true);
  const [notice] = svc.waitingList(c.cid).waiting;
  assert.equal(notice.unpaid, true);
  assert.equal(notice.amount, "0");
  assert.equal(notice.backupKey, w.backup.publicKey);
  const m = await maker("would_be_paid");
  await assert.rejects(take(c.cid, w.waitingId, m, ps[0]), /unpaid/);

  const vol = ps.find((p) => p !== waiter)!;
  const piece = await cc.sealPiece(notice.backupKey!, svc.lockView(c.cid).openingPublic as Hex, c.cid, { header: { name: "backup.txt" }, content: te.encode("made for free") });
  const volunteer = async (p: Person) => svc.volunteer(c.cid, w.waitingId, await signed(p, c.cid, "volunteer", { waitingId: w.waitingId, tag: b64(piece.tag), body: b64(piece.body) }));
  await assert.rejects(volunteer(waiter), /your own backup/);
  await volunteer(vol);
  await assert.rejects(volunteer(vol), /no longer open/);
  assert.equal(waitingRow(w.waitingId).state, "DELIVERED");

  await advance(2 * DAY);
  assert.equal(circleState(c.cid), "OPENED");
  const made = svc.waitingList(c.cid).waiting[0].piece!;
  const body = new Uint8Array(readFileSync(svc.bodyPath(c.cid, made.body)));
  const op = svc.opening(c.cid);
  const opened = await cc.openPiece(w.backup, { publicKey: op.openingPublic as Hex, privateKey: op.openingPrivate! }, c.cid, unb64(made.tag), body);
  assert.equal(td.decode(opened.content), "made for free");
  await assert.rejects(svc.waitingPayout(c.cid, await signed(waiter, c.cid, "waiting-payout", { invoice: inv(0n) })), /unpaid/);
});

test("half a promise: the kept half funds the backup", async () => {
  const rec = await aRecord(2);
  const ps = [await person("host"), await person("p1"), await person("p2")];
  const c = await makeCircle(ps[0], { settings: { ...LOOP, record: { min: 2, share: "half" } } });
  for (const p of ps.slice(1)) await join(c.cid, p);
  const ama = await person("ama");
  await join(c.cid, ama, { record: await recordFor(c.cid, ama, rec) });
  const all = [...ps, ama];
  await pay(...all);
  await advance(DAY);
  const { final } = await runDraw(c.cid, all);
  const to = pairs(all, final);
  for (const p of all) if (p !== ama) await sealFor(p, to.get(p)!, c.cid, "x");
  await advance(3 * DAY);
  assert.equal(promiseOf(ama).state, "KEPT");
  assert.equal(promiseOf(ama).amount, (PROMISE / 2n).toString());
  const w = await postWaiting(c.cid, to.get(ama)!);
  assert.equal(svc.waitingList(c.cid).waiting[0].amount, (PROMISE / 2n).toString());
  const t = await take(c.cid, w.waitingId, await maker("half_maker"), ps.find((p) => p !== to.get(ama))!);
  const pledge = svc.db.prepare("select amount from pledges where request_id = ?").get(t.requestId) as { amount: string };
  assert.equal(pledge.amount, (PROMISE / 2n).toString());
});

test("birthdays: sealed under the circle key, one size; the hub only stores the blob", async () => {
  const { c, ps } = await fullCircle(3);
  const C = cc.newSecret32();
  const sealed = await cc.sealForCircle(C, c.cid, "birthday", cc.pad(te.encode("3-3"), cc.BIRTHDAY_BYTES));
  await assert.rejects(svc.setBirthday(c.cid, await signed(ps[1], c.cid, "birthday", { birthday: b64(sealed.subarray(1)) })), /44 bytes/);
  await svc.setBirthday(c.cid, await signed(ps[1], c.cid, "birthday", { birthday: b64(sealed) }));
  const m = svc.view(c.cid).members.find((x) => x.id === ps[1].id)!;
  assert.equal(td.decode(cc.unpad(await cc.openForCircle(C, c.cid, "birthday", unb64(m.birthday!)))), "3-3");
  assert.equal(svc.view(c.cid).members.find((x) => x.id === ps[0].id)!.birthday, null);
});
