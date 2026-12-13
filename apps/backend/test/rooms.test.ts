// Room to be paid: who it's for, how much, and what stops it. The hub's node is a fake.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { generateEd25519, type KeyPair, sign, walletMessage } from "../../../packages/crypto/src/handover.ts";
import type { ChannelInfo, ChannelRequest, Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { AtRest, CircleService } from "../src/circles.ts";
import { openDb } from "../src/db.ts";
import { Rooms, shortfall } from "../src/rooms.ts";
import { Service } from "../src/service.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { FakeFiber } from "./fake-fiber.ts";

const CKB = 100_000_000n, RESERVE = 100n * CKB;
const WALLET = `02${"aa".repeat(32)}`, OTHER = `03${"bb".repeat(32)}`;

let svc: Service, rooms: Rooms, asked: ChannelRequest[], accepted: [string, bigint][], channels: ChannelInfo[], funds: bigint, errors: string[], refuse: boolean;

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rooms-test-"));
  const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs") }, db = openDb(path.join(dir, "t.db")), fiber = new FakeFiber();
  asked = []; accepted = []; channels = []; funds = 5_000n * CKB; errors = []; refuse = false;
  fiber.listChannels = async () => channels as any;
  svc = new Service(db, fiber, cfg);
  const circles = new CircleService(db, fiber, cfg, new AtRest(randomBytes(32)), { requests: svc, hubKey: await generateEd25519() });
  rooms = new Rooms(svc, circles, {
    requests: async () => asked,
    accept: async (id, funding) => { if (refuse) throw new Error("gone"); accepted.push([id, funding]); },
    fundingLock: async () => { throw new Error("unused"); },
  }, async () => funds, { info() {}, error: (m: string) => void errors.push(m) } as any);
});

const channel = (peerPubkey: string, canSend: bigint, state = "ChannelReady") => ({ channelId: "0x01", peerPubkey, state, canSend, canReceive: 0n, localBalance: 0n, remoteBalance: 0n, pendingTlcs: [] }) as unknown as ChannelInfo;
const ask = (peerPubkey: string, id = "0x0a") => asked.push({ channelId: id as Hex, peerPubkey, theirs: RESERVE });

let n = 0;
async function maker() {
  const key = await generateEd25519(), handle = `maker${++n}`;
  const id = Number(svc.db.prepare("insert into deliverers (handle, display_name, x25519_public_key, signing_public_key, created_at) values (?, ?, ?, ?, 0)").run(handle, handle, key.publicKey, key.publicKey).lastInsertRowid);
  return { id, key };
}
/** Paid work waiting on this maker, worth `amount` to them. */
function work(makerId: number, amount: bigint, o: { state?: string; pledge?: string; sub?: number } = {}) {
  const req = Number(svc.db.prepare("insert into requests (deliverer_id, kind, asset, delivery_deadline, state, created_at) values (?, 'single', 'CKB', 0, ?, 0)").run(makerId, o.state ?? "OPEN").lastInsertRowid);
  svc.db.prepare(
    `insert into pledges (request_id, rail, buyer_public_key, review_public_key, slot, payment_hash, amount, asset, payout_amount, state, created_at)
     values (?, 'fiber', 'k', 'k', ?, ?, ?, 'CKB', ?, ?, 0)`,
  ).run(req, req, `h${req}`, String(amount), String(amount), o.pledge ?? "HELD");
  if (o.sub) svc.db.prepare("insert into subcontracts (request_id, sub_deliverer_id, margin, handoff, delegation, state, created_at) values (?, ?, '0', '', '', 'ACTIVE', 0)").run(req, o.sub);
}
const named = async (m: { id: number; key: KeyPair }, pubkey = WALLET, time = Date.now()) =>
  rooms.forMaker(m.id, { pubkey, time, signature: await sign(m.key, walletMessage({ pubkey, time })) });

test("shortfall: payments aren't split, and big rooms aren't wasted on small ones", () => {
  assert.equal(shortfall([], []), 0n);
  assert.equal(shortfall([5n], []), 5n);
  assert.equal(shortfall([5n], [3n, 3n]), 5n);
  assert.equal(shortfall([5n], [5n]), 0n);
  assert.equal(shortfall([4n, 9n], [9n, 4n]), 0n);
  assert.equal(shortfall([6n, 6n], [10n]), 6n);
});

test("a maker who's owed gets that much room on top of the reserve; a stranger gets the reserve", async () => {
  const m = await maker();
  work(m.id, 90n * CKB);
  assert.deepEqual(await named(m), { owed: 90n * CKB, short: 90n * CKB, able: true });
  ask(WALLET, "0x0a"); ask(OTHER, "0x0b");
  await rooms.tick();
  assert.deepEqual(accepted, [["0x0a", RESERVE + 90n * CKB], ["0x0b", RESERVE]]);
  await rooms.tick(); // still listed while the two sides sign: answered once
  assert.equal(accepted.length, 2);
});

test("only money set aside and not yet paid counts", async () => {
  const m = await maker();
  work(m.id, 10n * CKB, { pledge: "AWAITING_PAYMENT" });
  work(m.id, 20n * CKB, { pledge: "PAID", state: "DELIVERED" });
  work(m.id, 40n * CKB);
  assert.equal((await named(m)).owed, 40n * CKB);
});

test("handed-on work makes room for the one who took it, not the one who handed it on", async () => {
  const a = await maker(), b = await maker();
  work(a.id, 40n * CKB, { sub: b.id });
  assert.equal((await named(a, WALLET)).short, 0n);
  assert.equal((await named(b, OTHER)).short, 40n * CKB);
});

test("room already there is used first, and a closing connection has none", async () => {
  const m = await maker();
  work(m.id, 50n * CKB); work(m.id, 30n * CKB);
  channels = [channel(WALLET, 60n * CKB), channel(WALLET, 500n * CKB, "ShuttingDown"), channel(OTHER, 500n * CKB)];
  assert.deepEqual(await named(m), { owed: 80n * CKB, short: 30n * CKB, able: true });
  ask(WALLET);
  await rooms.tick();
  assert.deepEqual(accepted, [["0x0a", RESERVE + 30n * CKB]]);
});

test("short of money or over a limit: they're told first, and still connected without the room", async () => {
  const m = await maker();
  work(m.id, 90n * CKB);
  funds = 251n * CKB; // 90 + 100 + 62 is needed
  assert.equal((await named(m)).able, false);
  ask(WALLET);
  await rooms.tick();
  assert.deepEqual(accepted, [["0x0a", RESERVE]]);
  assert.equal(errors.length, 1);
  funds = 252n * CKB;
  assert.equal((await named(m)).able, true);

  funds = 100_000n * CKB;
  work(m.id, 1_000n * CKB);
  assert.equal((await named(m)).able, false, "over the limit for one person");
  const o = await maker();
  work(o.id, 500n * CKB);
  channels = [channel(WALLET, 9_800n * CKB)];
  assert.equal((await named(o, OTHER)).able, false, "over the limit for everyone");
});

test("a connection that falls through doesn't stop the others", async () => {
  ask(WALLET);
  refuse = true;
  await rooms.tick();
  assert.equal(errors.length, 1);
  refuse = false;
  ask(WALLET, "0x0c");
  await rooms.tick();
  assert.deepEqual(accepted, [["0x0c", RESERVE]]);
});

test("naming a wallet takes the maker's own signature, over that wallet and a fresh time", async () => {
  const m = await maker(), other = await maker(), time = Date.now();
  const signature = await sign(m.key, walletMessage({ pubkey: WALLET, time }));
  await assert.rejects(rooms.forMaker(other.id, { pubkey: WALLET, time, signature }), /signature/);
  await assert.rejects(rooms.forMaker(m.id, { pubkey: OTHER, time, signature }), /signature/);
  await assert.rejects(rooms.forMaker(m.id, { pubkey: "02ab", time, signature }), /pubkey/);
  await assert.rejects(named(m, WALLET, time - 600_000), /time/);
  // A new wallet replaces the old one, which is then owed nothing.
  work(m.id, 40n * CKB);
  await named(m, WALLET);
  await named(m, OTHER);
  ask(WALLET);
  await rooms.tick();
  assert.deepEqual(accepted, [["0x0a", RESERVE]]);
});
