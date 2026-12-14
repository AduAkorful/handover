// Sealed circles end to end: Member devices against the real API, circle service, engine and
// drivers over HTTP, with a fake hub node and a clock the test moves (deliverables/29 §8).
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createApi as createServer } from "../../../apps/backend/src/api.ts";
import { CircleDriver } from "../../../apps/backend/src/circle-driver.ts";
import { AtRest, CircleService } from "../../../apps/backend/src/circles.ts";
import { openDb } from "../../../apps/backend/src/db.ts";
import { Driver } from "../../../apps/backend/src/driver.ts";
import { offchainHatWriter } from "../../../apps/backend/src/hat.ts";
import { Service } from "../../../apps/backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../../apps/backend/src/types.ts";
import { FakeFiber } from "../../../apps/backend/test/fake-fiber.ts";
import { generateEd25519, type Hex } from "../../crypto/src/handover.ts";
import { Buyer, createApi, Deliverer, fiberNodeInvoicer, Member, MemoryStore, type Payer, VerificationError } from "../src/index.ts";

const HOUR = 3600_000, DAY = 24 * HOUR;
const PROMISE = 5_0000_0000n;
const te = new TextEncoder(), td = new TextDecoder();
const quiet = { info() {}, error() {} };

let fiber: FakeFiber, circles: CircleService, circleDriver: CircleDriver, engine: Driver, server: ReturnType<typeof createServer>, base: string;
let clock: number;

const wallet = (): Payer => ({
  async pay(invoice) { fiber.buyerPays(invoice.slice(4) as Hex); },
  async preimage() { return null; },
});
const opts = () => ({ now: () => clock, currency: "Fibt" as const });

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "handover-circles-client-"));
  const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs"), pollMs: 5, heldPollMs: 5 };
  const db = openDb(path.join(dir, "t.db"));
  fiber = new FakeFiber();
  const svc = new Service(db, fiber, cfg);
  engine = new Driver(db, fiber, cfg, quiet);
  circles = new CircleService(db, fiber, cfg, new AtRest(randomBytes(32)), { requests: svc, hubKey: await generateEd25519() });
  clock = Date.now();
  circles.now = () => clock;
  fiber.now = () => clock;
  circleDriver = new CircleDriver(circles, offchainHatWriter(quiet), quiet);
  server = createServer(svc, quiet, circles).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => server.close());

/** The hub catches up with everything due now (both drivers, polling at once). */
async function hub(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    circles.db.exec("update promises set next_check_at = 0; update pledges set next_check_at = 0; update payouts set next_check_at = 0");
    await engine.tick();
    await circleDriver.tick();
  }
}

async function advance(ms: number) {
  clock += ms;
  await hub();
}

/** Every device does what it owes, and the hub reacts, until nobody has anything left to do. */
async function settle(ms: Member[]) {
  for (let i = 0; i < 20; i++) {
    let any = false;
    for (const m of ms) if ((await m.tick()).length) any = true;
    await hub(2);
    if (!any) return;
  }
  throw new Error("devices never settled");
}

const LOOP = { who: "loop", ask: "card", seal: ["write", "file"], miss: "backup", names: "reveal" } as const;

test("a first payment that fails keeps the seat and the invite, and can be finished later", async () => {
  const flaky = () => {
    const ok = wallet();
    let down = true;
    return { ...ok, pay: async (invoice: string) => { if (down) { down = false; throw new Error("no route"); } return ok.pay(invoice); } };
  };
  const made = await Member.create(createApi(base), new MemoryStore(), flaky(), {
    name: "Slow start", template: "exchange", settings: LOOP, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "host", card: "anything",
  }, opts());
  assert.match(String(made.member.unpaid), /no route/);
  const ama = await Member.join(createApi(base), new MemoryStore(), flaky(), { code: made.code, circleKey: made.circleKey, handle: "ama", card: "birds" }, opts());
  assert.match(String(ama.unpaid), /no route/);
  await hub();
  assert.equal((await ama.view()).members.filter((m) => m.state === "IN").length, 0);
  for (const m of [made.member, ama]) {
    await m.renewPromise();
    assert.equal(m.unpaid, undefined);
  }
  await hub();
  assert.equal((await ama.view()).members.filter((m) => m.state === "IN").length, 2);
});

test("a creative exchange of 4 with one miss: draw, cards, pieces, a backup paid on delivery, one opening", async () => {
  const api = createApi(base);
  const { member: host, code, circleKey } = await Member.create(api, new MemoryStore(), wallet(), {
    name: "Winter zine swap", template: "exchange", settings: LOOP, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "host", card: "a zine about rivers",
  }, opts());
  const ms = [host];
  for (const [handle, card] of [["ama", "anything with birds"], ["kofi", "a short comic"], ["esi", "a poem, please"]])
    ms.push(await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle, card }, opts()));
  await hub();
  assert.equal((await host.view()).members.filter((m) => m.state === "IN").length, 4);

  // Sign-ups close and the draw is already done, with no device open.
  await advance(DAY);
  assert.equal((await host.view()).state, "MAKING");
  assert.equal((await api.circles.lock(host.cid)).finalList, null);
  await ms[2].setCard("a short comic, no capes");
  for (const m of ms) {
    const hat = await m.checkHat();
    assert.ok(hat.recordMatches && hat.finalListMatches && hat.mySeatOnce);
    assert.equal(hat.onchain, false);
    assert.equal(hat.chainStatus, "offchain");
    assert.equal((await m.checkHat({ onChain: true })).chainStatus, "offchain");
  }

  // Cards went to givers; each device reads the card of the one person it makes for.
  await settle(ms);
  const cards = new Map([["host", "a zine about rivers"], ["ama", "anything with birds"], ["kofi", "a short comic, no capes"], ["esi", "a poem, please"]]);
  const forWhom = new Map<Member, string>();
  for (const m of ms) {
    const p = await m.myPerson();
    const who = [...cards].find(([, text]) => text === p.card)?.[0];
    assert.ok(who && who !== m.handle, `${m.handle} reads someone else's card`);
    forWhom.set(m, who!);
  }
  assert.equal(new Set(forWhom.values()).size, 4);

  // Everyone but one seals; the one they make for sees nothing waiting.
  const misser = ms[2];
  for (const m of ms) if (m !== misser) await m.seal({ content: te.encode(`for ${forWhom.get(m)}`), name: "piece.txt", type: "text/plain", hint: { kind: "text", text: "unfold slowly" } });
  const waiter = ms.find((m) => m.handle === forWhom.get(misser))!;
  for (const m of ms) assert.equal((await m.arrived()).length, m === waiter ? 0 : 1);
  assert.equal((await ms.find((m) => m !== waiter)!.arrived())[0].hint?.kind, "text");

  // Sealing closes: whoever opens the app next puts the notice up, with no name on it, and the person
  // waiting claims it when they're back. While the missed promise is still being kept, it waits.
  await advance(3 * DAY);
  const kept = circles.db.prepare("select id from promises where state = 'KEPT'").get() as { id: number };
  circles.db.prepare("update promises set state = 'KEEPING' where id = ?").run(kept.id);
  const giver = ms.find((m) => m !== misser && m !== waiter)!;
  assert.deepEqual(await giver.tick(), []);
  circles.db.prepare("update promises set state = 'KEPT' where id = ?").run(kept.id);
  assert.deepEqual(await giver.tick(), ["gaps"]);
  assert.equal((await giver.backupCards()).length, 1);
  assert.deepEqual(await waiter.tick(), ["waiting"]);
  assert.deepEqual(await waiter.backupCards(), []);
  const [notice] = await giver.backupCards();
  assert.equal(notice.card, cards.get(waiter.handle));
  assert.equal(notice.amount, PROMISE.toString());

  // A member who sealed makes the backup with their maker account; the hub pays on delivery.
  const maker = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(fiber), { handle: `${giver.handle}_makes`, displayName: giver.handle }, { currency: "Fibt" });
  await maker.createOffer({ title: "Backup zines", priceShannons: 1n, deliveryWindowSec: 3600 });
  await assert.rejects(misser.takeBackup(maker, notice.id), /whose piece is sealed/);
  const taken = await giver.takeBackup(maker, notice.id);
  await settle(ms);
  await giver.deliverBackup(maker, taken.requestId, te.encode("a backup zine about rivers"));
  await hub();
  assert.equal((await createApi(base).request(taken.requestId)).state, "DELIVERED");
  assert.equal((await createApi(base).request(taken.requestId)).preimage, null);
  await assert.rejects(waiter.open(), /not open yet/);

  // The opening: every device checks the released key against the record and opens what's theirs.
  await advance(2 * DAY);
  for (const m of ms) {
    const opened = await m.open();
    assert.equal(opened.length, 1, m.handle);
    if (m === waiter) {
      assert.equal(td.decode(opened[0].content), "a backup zine about rivers");
      assert.equal(opened[0].backup?.handle, maker.handle);
    } else {
      assert.equal(td.decode(opened[0].content), `for ${m.handle}`);
      assert.equal(opened[0].name, "piece.txt");
      const from = ms.find((x) => forWhom.get(x) === m.handle)!;
      assert.equal(opened[0].from?.handle, from.handle);
    }
  }

  const statement = await giver.showedUp();
  assert.equal(statement.handle, giver.handle);
  await assert.rejects(misser.showedUp(), /no piece of yours/);

  // A thank-you for the backup goes to its maker's inbox, not to the circle's notes.
  const [backup] = await waiter.open();
  await waiter.thank(backup, "Rivers! Thank you.");
  // Reviewing signs with the seat's own key, and the receipt checks out like any other.
  const buyer = new Buyer(createApi(base), waiter.store, wallet());
  assert.equal((await buyer.review(taken.requestId, { rating: 5, text: "rivers", showPreview: false })).review?.rating, 5);
  assert.deepEqual(await maker.thanks(taken.requestId), ["Rivers! Thank you."]);
  assert.deepEqual((await createApi(base).circles.notes(waiter.cid)).notes, []);
});

test("no promise behind a miss: the notice goes up unpaid, a member volunteers, and it opens at the opening", async () => {
  const a = await loopCircle("host", ["ama", "kofi", "esi"]);
  const b = await loopCircle("yaw", ["ama", "kofi", "esi"]);
  await runToOpening([...a, ...b]);
  const api = createApi(base);
  const { member: host, code, circleKey } = await Member.create(api, new MemoryStore(), wallet(), {
    name: "Spring swap", template: "exchange", settings: { ...LOOP, record: { min: 2, share: "none" } }, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "host", card: "anything",
  }, opts());
  const ama = await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: "ama", card: "birds", record: [a[1], b[1]] }, opts());
  assert.deepEqual(ama.joined, { recordCount: 2, share: 0 });
  const ms = [host, ama];
  for (const h of ["kofi", "esi"]) ms.push(await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: h, card: h }, opts()));
  await hub();
  assert.equal((await ama.view()).members.find((m) => m.handle === "ama")!.state, "IN");
  assert.equal((await ama.view()).promise, null);

  await advance(DAY);
  await settle(ms);
  await settle(ms);
  for (const m of ms) if (m !== ama) await m.seal({ content: te.encode(`from ${m.handle}`) });
  const waiter = (await Promise.all(ms.map(async (m) => [m, (await m.arrived()).length] as const))).find(([, n]) => n === 0)![0];
  await advance(3 * DAY);
  await settle(ms);
  const helper = ms.find((m) => m !== waiter && m !== ama)!;
  const [notice] = await helper.backupCards();
  assert.equal(notice.unpaid, true);
  assert.equal(notice.amount, "0");
  await helper.volunteer(notice.id, { content: te.encode("made for you, for nothing"), name: "gift.txt" });
  await advance(2 * DAY);
  const opened = await waiter.open();
  assert.equal(opened.length, 1);
  assert.equal(td.decode(opened[0].content), "made for you, for nothing");
  assert.equal(opened[0].volunteered, true);
  assert.equal(opened[0].from?.handle, helper.handle);
  await waiter.thank(opened[0], "Thank you for stepping in.");
  assert.deepEqual(await helper.thanks(), ["Thank you for stepping in."]);
});

test("a circle with no promise: a miss goes up unpaid, and a member steps in", async () => {
  const { member: host, code, circleKey } = await Member.create(createApi(base), new MemoryStore(), wallet(), {
    name: "Kind swap", template: "exchange", settings: LOOP, promiseShannons: 0n,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "host", card: "anything",
  }, opts());
  const ms = [host];
  for (const h of ["ama", "kofi", "esi"]) ms.push(await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: h, card: h }, opts()));
  await advance(DAY);
  await settle(ms);
  await settle(ms);
  const late = ms[1];
  for (const m of ms) if (m !== late) await m.seal({ content: te.encode(`from ${m.handle}`) });
  const waiter = (await Promise.all(ms.map(async (m) => [m, (await m.arrived()).length] as const))).find(([, n]) => n === 0)![0];
  await advance(3 * DAY);
  await settle(ms);
  assert.equal((await waiter.mine()).waiting!.unpaid, true);
  const helper = ms.find((m) => m !== waiter && m !== late)!;
  const notices = await helper.backupCards();
  assert.equal(notices.length, 1); // one miss, one notice
  await helper.volunteer(notices[0].id, { content: te.encode("a lighthouse"), name: "gift.txt" });
  await advance(2 * DAY);
  assert.deepEqual((await waiter.open()).map((p) => [td.decode(p.content), p.volunteered]), [["a lighthouse", true]]);
});

test("letters: the honoree joins with their code; writers seal to them; everything opens together", async () => {
  const api = createApi(base);
  const settings = { who: "one", ask: "host", prompt: "A memory with Dami", seal: ["write"], miss: "none", names: "reveal" } as const;
  const { member: host, code, circleKey, honoreeCode } = await Member.create(api, new MemoryStore(), wallet(), {
    name: "Letters for Dami", template: "letters", settings, promiseShannons: 0n,
    joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 3 * DAY, handle: "host", honoree: "dami",
  }, opts());
  const ana = await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: "ana" }, opts());
  const dami = await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: "dami", honoreeCode: honoreeCode! }, opts());
  await hub();

  // Writers see each other. dami, and anyone who just asks, get a count and no names or keys.
  const seen = async (m: Member) => (await m.view()).members.map((x) => x.handle).sort();
  const cid = host.cid, anaKey = (await host.view()).members.find((x) => x.handle === "ana")!.ik;
  assert.deepEqual(await seen(host), ["ana", "dami", "host"]);
  assert.deepEqual(await seen(ana), ["ana", "dami", "host"]);
  const anaId = (await ana.view()).members.find((x) => x.handle === "ana")!.id;
  const asAsker = await fetch(`${base}/circles/${cid}?member=${anaId}`).then((r) => r.json());
  for (const v of [await dami.view(), await api.circles.view(cid), asAsker]) {
    assert.deepEqual(v.hidden, { writers: 2, sealed: 0 });
    assert.deepEqual(v.members.map((x: { handle: string }) => x.handle), ["dami"]);
    assert.ok(!JSON.stringify(v).includes(anaKey));
    assert.ok(!JSON.stringify(v).includes('"ana"'));
  }
  // dami signing for the page, or claiming to be ana, gets no further.
  const asDami = await (dami as any).signed("view", {});
  assert.deepEqual((await api.circles.viewAs(cid, asDami)).hidden, { writers: 2, sealed: 0 });
  await assert.rejects(api.circles.viewAs(cid, { ...asDami, member: anaId }), /doesn't verify/);

  await advance(DAY);
  assert.equal((await host.view()).state, "MAKING");
  assert.equal((await ana.myPerson()).prompt, "A memory with Dami");
  await host.seal({ content: te.encode("The lake, 2019") });
  await ana.seal({ content: te.encode("Your laugh") });
  assert.equal((await dami.arrived()).length, 2);
  assert.deepEqual((await dami.view()).hidden, { writers: 2, sealed: 2 });
  await advance(2 * DAY);
  assert.deepEqual(await seen(dami), ["ana", "dami", "host"]);
  const letters = await dami.open();
  assert.deepEqual(letters.map((l) => td.decode(l.content)).sort(), ["The lake, 2019", "Your laugh"]);
  assert.deepEqual(letters.map((l) => l.from?.handle).sort(), ["ana", "host"]);
});

test("chip in: it closes before sealing when the maker needs the time", async () => {
  const { host, maker } = await lettersWithMaker();
  const long = await maker.createOffer({ title: "A painting", priceShannons: 2n * CKB, deliveryWindowSec: (3 * DAY) / 1000, goalShannons: 8n * CKB });
  await host.startChipIn({ maker: "lina", offerId: long.id, note: "a painting" });
  const v = await host.view(), ci = (await host.chipIn())!;
  assert.equal(ci.deliveryDeadline, v.opensAt - HOUR);
  assert.equal(ci.fundingDeadline, v.opensAt - HOUR - 3 * DAY);
  assert.ok(ci.fundingDeadline < v.sealBy);
});

test("older draw: a device refuses one where the hub swapped the shufflers", async () => {
  const api = createApi(base);
  const { member: host, code, circleKey } = await Member.create(api, new MemoryStore(), wallet(), {
    name: "Gift draw", template: "gifts", settings: LOOP, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "host",
  }, opts());
  const ms = [host];
  for (const handle of ["ama", "kofi"]) ms.push(await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle }, opts()));
  await hub();
  olderDraw(ms);
  await advance(DAY);
  const c = circles.circle((await host.view()).cid);
  const ids = JSON.parse(c.shufflers!) as number[];
  circles.db.prepare("update circles set shufflers = ? where id = ?").run(JSON.stringify([...ids].reverse()), c.id);
  await assert.rejects(ms[1].tick(), (e) => e instanceof VerificationError && /other shufflers/.test(e.message));
});

/** Puts a circle and its devices back on the older draw, as circles made before this one still are. */
function olderDraw(ms: Member[]) {
  const { id } = circles.circle(ms[0].cid);
  circles.db.exec(`delete from draw_steps where circle_id = ${id}; delete from draws where circle_id = ${id}; delete from cards where circle_id = ${id}`);
  for (const m of ms) Object.assign((m as any).s, { entered: undefined, draws: {} });
}

test("older draw: a circle that began with it still runs to the end, backup notice included", async () => {
  const ms = await loopCircle("host", ["ama", "kofi"]);
  olderDraw(ms);
  assert.equal((await ms[0].view()).draw, "turns");
  await advance(DAY);
  await settle(ms);
  await settle(ms);
  assert.equal((await ms[0].view()).state, "MAKING");
  const reads = await Promise.all(ms.map(async (m) => (await m.myPerson()).card));
  assert.deepEqual([...reads].sort(), ["ama's card", "host's card", "kofi's card"]);
  for (const m of ms.slice(1)) await m.seal({ content: te.encode("x") });
  await advance(3 * DAY);
  await settle(ms);
  const [notice] = (await Promise.all(ms.map((m) => m.backupCards()))).find((l) => l.length)!;
  assert.equal(notice.card, reads[0]);
});

// ---------- a hub that lies about the draw ----------

/** One device's view of the hub, with some answers changed on the way. */
function lying(m: Member, change: Partial<ReturnType<typeof createApi>["circles"]>) {
  Object.assign((m as any).api, { circles: { ...m.api.circles, ...change } });
}
const refuses = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e) => e instanceof VerificationError && re.test(e.message));

test("a device refuses a draw that leaves it out, hides who was left out, or isn't the one in the record", async () => {
  const ms = await loopCircle("host", ["ama", "kofi", "esi"]);
  await advance(DAY);
  const [host, ama, kofi, esi] = ms, real = createApi(base).circles, cid = host.cid;
  const hat = await real.hat(cid), at = hat.steps.findIndex((s) => s.member === ama.memberId);
  lying(ama, { hat: async () => ({ ...hat, dropped: [{ at, share: hat.shares![0] }] }) });
  await refuses(ama.tick(), /left you out/);
  lying(kofi, { hat: async () => ({ ...hat, dropped: [{ at, share: hat.shares![0] }] }) });
  await refuses(kofi.tick(), /ama is in the circle but not in the draw/);
  lying(kofi, { hat: async () => ({ ...hat, steps: hat.steps.slice(0, -1) }) });
  await refuses(kofi.tick(), /last list isn't/);
  lying(kofi, { hat: async () => ({ ...hat, shares: [hat.shares![1], hat.shares![0], ...hat.shares!.slice(2)] }) });
  await refuses(kofi.tick(), /took its lock off wrongly/);
  lying(kofi, { hat: async () => ({ ...hat, record: `0x${"12".repeat(32)}` }) });
  await refuses(kofi.tick(), /isn't the one in its record/);
  lying(kofi, { hat: real.hat, hatAudit: async () => { const a = await real.hatAudit(cid); a.steps[1].proof = a.steps[2].proof; return a; } });
  await refuses(kofi.tick(), /changed the list/);
  // Nothing was given away while it lied, and an honest answer still works.
  assert.equal((await real.hat(cid)).seats, null);
  assert.deepEqual(await esi.tick(), ["seat"]);
  // Once checked, the draw can't be changed on this device.
  lying(esi, { lock: async () => ({ ...(await real.lock(cid)), record: `0x${"12".repeat(32)}` }) });
  await refuses(esi.checkHat(), /isn't the one you checked/);
});

test("a device won't help the hub find a seat by saying someone missed who didn't", async () => {
  const ms = await loopCircle("host", ["ama", "kofi"]);
  await advance(DAY);
  await settle(ms);
  for (const m of ms.slice(0, 2)) await m.seal({ content: te.encode("x") });
  await advance(3 * DAY);
  const [host, ama, kofi] = ms, real = createApi(base).circles, hat = await real.hat(host.cid);
  const posted: unknown[] = [];
  const missed = async (_: string, b: unknown) => { posted.push(b); return { ok: true as const }; };
  lying(host, { missed, hat: async () => ({ ...hat, missed: [{ ...hat.missed[0], member: ama.memberId }] }) });
  await refuses(host.tick(), /someone missed who didn't/);
  // The right name with someone else's locked seat behind it.
  const swapped = hat.steps.map((s) => (s.member === kofi.memberId ? { ...s, entry: hat.steps.find((x) => x.member === ama.memberId)!.entry } : s));
  lying(host, { missed, hat: async () => ({ ...hat, steps: swapped, missed: [{ ...hat.missed[0], share: hat.shares![0] }] }) });
  await refuses(host.tick(), /took its lock off wrongly/);
  assert.equal(posted.length, 0);
});

test("joining: the link has to be this circle's, and two people joining at once both get in", async () => {
  const { member: host, code, circleKey } = await Member.create(createApi(base), new MemoryStore(), wallet(), {
    name: "Rush", template: "exchange", settings: LOOP, promiseShannons: 0n,
    joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 4 * DAY, handle: "host",
  }, opts());
  const go = (handle: string, key: Hex | null) => Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey: key, handle }, opts());
  await assert.rejects(go("ama", null), /missing its last part/);
  await refuses(go("ama", `0x${"07".repeat(32)}`), /isn't for this circle/);
  const ms = [host, ...(await Promise.all(["ama", "kofi", "esi", "yaw"].map((h) => go(h, circleKey))))];
  assert.equal((await host.view()).members.length, 5);
  await advance(DAY);
  await settle(ms);
  assert.equal(new Set(await Promise.all(ms.map(async (m) => (await m.myPerson()).recipient))).size, 5);
});

// ---------- chip in (§4.9.3) ----------

const CKB = 1_0000_0000n;
const LETTERS = { who: "one", ask: "host", prompt: "A memory with Dami", seal: ["write"], miss: "none", names: "reveal" } as const;

/** A letters circle for dami whose opening leaves a maker room for a one-day gift after sealing closes. */
async function lettersWithMaker() {
  const { member: host, code, circleKey, honoreeCode } = await Member.create(createApi(base), new MemoryStore(), wallet(), {
    name: "Letters for Dami", template: "letters", settings: LETTERS, promiseShannons: 0n,
    joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 4 * DAY, handle: "host", honoree: "dami",
  }, opts());
  const ana = await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: "ana" }, opts());
  const dami = await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: "dami", honoreeCode: honoreeCode! }, opts());
  const maker = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(fiber), { handle: "lina", displayName: "Lina" }, { currency: "Fibt" });
  const offer = await maker.createOffer({ title: "A small illustration", priceShannons: 2n * CKB, deliveryWindowSec: DAY / 1000, goalShannons: 8n * CKB });
  await hub();
  return { host, ana, dami, maker, offerId: offer.id };
}

test("chip in: writers chip in toward a hidden pool; the maker is paid on delivery; the gift opens for the honoree with the letters", async () => {
  const { host, ana, dami, maker, offerId } = await lettersWithMaker();
  await host.startChipIn({ maker: "lina", offerId, note: "Dami at the lake, in ink" });
  const ci = (await ana.chipIn())!;
  assert.equal(ci.note, "Dami at the lake, in ink");
  assert.equal(ci.maker, "lina");
  assert.equal(ci.goal, (8n * CKB).toString());
  // A circle's pool is never listed on the maker's page, so the surprise stays one.
  assert.ok(!(await createApi(base).profile("lina")).pools.some((p) => p.id === ci.requestId));
  assert.equal((await createApi(base).pool(ci.requestId)).text.includes("lake"), false);
  // The maker reads the note from a copy sealed to their own key; the hub holds only ciphertext.
  const item = (await maker.inbox()).find((x) => x.request.id === ci.requestId)!;
  assert.equal(item.gift, true);
  assert.equal(item.text, "Dami at the lake, in ink");
  assert.equal((await createApi(base).pool(ci.requestId)).makerNote?.includes("lake"), false);

  await host.chipInto(5n * CKB);
  await ana.chipInto(3n * CKB);
  await hub();
  assert.equal((await ana.chipIn())!.state, "FUNDED");
  await assert.rejects(maker.deliverPooled(ci.requestId, { data: te.encode("too early") }), /opening key|sign-ups/);

  // Sign-ups close; the letters start and the maker delivers with W_h for dami.
  await advance(DAY);
  await maker.deliverPooled(ci.requestId, { data: te.encode("an ink drawing of Dami at the lake") });
  await hub();
  const pool = await createApi(base).pool(ci.requestId);
  assert.equal(pool.state, "DELIVERED");
  // 10% of paid work delivered (§7): each backer's payout is 90%.
  assert.deepEqual(pool.pledges.map((p) => [p.amount, p.payoutAmount]).sort(), [[(3n * CKB).toString(), (27n * CKB / 10n).toString()], [(5n * CKB).toString(), (45n * CKB / 10n).toString()]]);
  // The backers paid for it, so they see it now.
  assert.equal(td.decode((await ana.chipInGift()).data), "an ink drawing of Dami at the lake");

  await host.seal({ content: te.encode("The lake, 2019") });
  await ana.seal({ content: te.encode("Your laugh") });
  await assert.rejects(dami.open(), /not open yet/);
  await advance(DAY);
  await advance(2 * DAY);
  const got = await dami.open();
  assert.deepEqual(got.filter((x) => !x.gift).map((l) => td.decode(l.content)).sort(), ["The lake, 2019", "Your laugh"]);
  const gift = got.find((x) => x.gift)!;
  assert.equal(td.decode(gift.content), "an ink drawing of Dami at the lake");
  assert.deepEqual(gift.gift, { requestId: ci.requestId, handle: "lina" });

  // Letters run again for the same person, who joins the next round with a new link of their own.
  const next = await host.runAgain({ handle: "host", joinBy: clock + DAY, sealBy: clock + 2 * DAY, opensAt: clock + 4 * DAY });
  assert.equal((await next.member.view()).settings.honoree, "dami");
  assert.ok(next.honoreeCode);
  assert.deepEqual(await ana.nextRound(), { code: next.code, circleKey: next.circleKey });
});

test("chip in: a swapped key for the honoree is caught at the opening", async () => {
  const { host, ana, dami, maker, offerId } = await lettersWithMaker();
  await host.startChipIn({ maker: "lina", offerId, note: "a drawing" });
  const { requestId } = (await ana.chipIn())!;
  await host.chipInto(8n * CKB);
  await advance(DAY);
  await maker.deliverPooled(requestId, { data: te.encode("a drawing") });
  await host.seal({ content: te.encode("hello") });
  await advance(3 * DAY);
  const row = circles.db.prepare("select gift_wrapped_key from requests where id = ?").get(requestId) as { gift_wrapped_key: string };
  const w = Buffer.from(row.gift_wrapped_key, "base64");
  w[w.length - 1] ^= 1;
  circles.db.prepare("update requests set gift_wrapped_key = ? where id = ?").run(w.toString("base64"), requestId);
  await assert.rejects(dami.open(), (e) => e instanceof VerificationError && /gift/.test(e.message));
});

test("chip in: a funded gift that's never made gives every pledge back, and the letters still open", async () => {
  const { host, ana, dami, offerId } = await lettersWithMaker();
  await host.startChipIn({ maker: "lina", offerId, note: "a drawing" });
  await host.chipInto(5n * CKB);
  await ana.chipInto(3n * CKB);
  await hub();
  assert.equal((await ana.chipIn())!.state, "FUNDED");
  await advance(DAY);
  await ana.seal({ content: te.encode("Your laugh") });
  const { requestId } = (await ana.chipIn())!;
  // The maker never delivers. Payments run on real time, which this test can't move, so their deadline is.
  circles.db.prepare("update requests set delivery_deadline = ? where id = ?").run(Date.now() - 1, requestId);
  await advance(3 * DAY);
  const pool = await createApi(base).pool(requestId);
  assert.equal(pool.state, "RELEASED");
  assert.equal(pool.releasedCount, 2);
  const got = await dami.open();
  assert.deepEqual(got.map((x) => [td.decode(x.content), !!x.gift]), [["Your laugh", false]]);
});

test("chip in: a goal not reached when sealing closes gives every pledge back", async () => {
  const { host, ana, offerId } = await lettersWithMaker();
  await host.startChipIn({ maker: "lina", offerId, note: "a drawing" });
  await ana.chipInto(3n * CKB);
  await hub();
  await advance(DAY);
  await advance(DAY);
  const { requestId } = (await ana.chipIn())!;
  const pool = await createApi(base).pool(requestId);
  assert.equal(pool.state, "GOAL_MISSED");
  assert.equal(pool.releasedCount, 1);
  assert.equal(pool.backers, 0);
});

test("chip in: only the host, only letters, one per circle, a goal the maker can work with, and a window that fits", async () => {
  const { host, ana, maker, offerId } = await lettersWithMaker();
  await assert.rejects(ana.startChipIn({ maker: "lina", offerId, note: "x" }), /host/);
  await assert.rejects(host.startChipIn({ maker: "lina", offerId, note: "x", goalShannons: 7n * CKB }), /goal/);
  const single = await maker.createOffer({ title: "A sketch", priceShannons: CKB, deliveryWindowSec: DAY / 1000 });
  await assert.rejects(host.startChipIn({ maker: "lina", offerId: single.id, note: "x" }), /pooled/);
  const slow = await maker.createOffer({ title: "A painting", priceShannons: CKB, deliveryWindowSec: 4 * DAY / 1000, goalShannons: 8n * CKB });
  await assert.rejects(host.startChipIn({ maker: "lina", offerId: slow.id, note: "x" }), /isn't time/);
  // Without the copy sealed to the maker, or with one of the wrong size, the maker couldn't read the note.
  const raw = (extra: object) => (host as any).signed("chip-in", { maker: "lina", offerId, note: "eA==", ...extra }).then((s: unknown) => createApi(base).circles.chipIn(host.cid, s as never));
  await assert.rejects(raw({}), /makerNote/);
  await assert.rejects(raw({ makerNote: "eA==" }), /makerNote/);
  await host.startChipIn({ maker: "lina", offerId, note: "x" });
  await assert.rejects(host.startChipIn({ maker: "lina", offerId, note: "x" }), /already/);

  const { member: loopHost } = await Member.create(createApi(base), new MemoryStore(), wallet(), {
    name: "Zines", template: "exchange", settings: LOOP, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "host",
  }, opts());
  await assert.rejects(loopHost.startChipIn({ maker: "lina", offerId, note: "x" }), /letters/);
});

// ---------- commission your piece (§4.9.4) ----------

test("commission: a member asks a maker, pays on delivery, seals what arrives, and their person opens it as theirs", async () => {
  const loop = { ...LOOP, miss: "none" } as const;
  const { member: host, code, circleKey } = await Member.create(createApi(base), new MemoryStore(), wallet(), {
    name: "Comic swap", template: "exchange", settings: loop, promiseShannons: 0n,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 5 * DAY, handle: "host", card: "a comic about cats",
  }, opts());
  const ms = [host];
  for (const [handle, card] of [["ama", "a comic about birds"], ["kofi", "a comic about rain"]])
    ms.push(await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle, card }, opts()));
  const maker = await Deliverer.create(createApi(base), new MemoryStore(), fiberNodeInvoicer(fiber), { handle: "tobi", displayName: "Tobi" }, { currency: "Fibt" });
  const quick = await maker.createOffer({ title: "A one-page comic", priceShannons: 4n * CKB, deliveryWindowSec: DAY / 1000 });
  const slow = await maker.createOffer({ title: "A long comic", priceShannons: 4n * CKB, deliveryWindowSec: 3 * DAY / 1000 });
  await hub();
  await advance(DAY);
  await settle(ms);

  const kofi = ms[2];
  const person = await kofi.myPerson();
  // Due after sealing closes less 12 hours: refused, with the deadline in the message.
  await assert.rejects(kofi.commission({ handle: "tobi", offerId: slow.id, text: person.card! }), /12 hours before sealing closes/);
  const r = await kofi.commission({ handle: "tobi", offerId: quick.id, text: `Please draw: ${person.card}` });
  await hub();
  const [item] = await maker.inbox();
  assert.equal(item.text, `Please draw: ${person.card}`);
  await maker.deliver(r.requestId, { data: te.encode("a one-page comic, made to order") });
  await hub();
  const req = await createApi(base).request(r.requestId);
  assert.equal(req.state, "DELIVERED");
  assert.equal(req.payoutAmount, (36n * CKB / 10n).toString());

  await kofi.sealCommission(r.requestId, { name: "comic.txt", type: "text/plain" });
  for (const m of ms) if (m !== kofi) await m.seal({ content: te.encode(`for ${m.handle}'s person`) });
  await advance(3 * DAY);
  await advance(DAY);
  let found = false;
  for (const m of ms) {
    const [piece] = await m.open();
    if (td.decode(piece.content) === "a one-page comic, made to order") {
      found = true;
      assert.equal(piece.from?.handle, "kofi");
      assert.equal(piece.name, "comic.txt");
    }
  }
  assert.ok(found, "kofi's person opened the commissioned piece");
});

test("commission: only in loop circles", async () => {
  const { ana, offerId } = await lettersWithMaker();
  await assert.rejects(ana.commission({ handle: "lina", offerId, text: "x" }), /loop/);
});

// ---------- after the opening (§4.10) ----------

/** Runs circles to their opening, every member sealing for their person. */
async function runToOpening(ms: Member[]) {
  await advance(DAY);
  await settle(ms);
  await settle(ms);
  for (const m of ms) await m.seal({ content: te.encode(`from ${m.handle}`), name: "piece.txt", type: "text/plain", hint: { kind: "text", text: "open me" }, maker: `${m.handle}_makes` });
  await advance(3 * DAY);
  await settle(ms);
  await advance(2 * DAY);
  await settle(ms);
}

async function loopCircle(host: string, others: string[], settings: Record<string, unknown> = LOOP) {
  const { member, code, circleKey } = await Member.create(createApi(base), new MemoryStore(), wallet(), {
    name: `${host}'s swap`, template: "exchange", settings: settings as any, promiseShannons: PROMISE,
    joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: host, card: `${host}'s card`,
  }, opts());
  const ms = [member];
  for (const h of others) ms.push(await Member.join(createApi(base), new MemoryStore(), wallet(), { code, circleKey, handle: h, card: `${h}'s card` }, opts()));
  await hub();
  return ms;
}

test("a circle opens, runs again, and a member joins round two with half the promise; shelf, notes, birthdays and letters on the way", async () => {
  const a = await loopCircle("host", ["ama", "kofi", "esi"]);
  const b = await loopCircle("yaw", ["ama", "kofi", "esi"]);
  await runToOpening([...a, ...b]);
  const [host, ama, kofi, esi] = a;
  assert.equal((await host.view()).state, "OPENED");
  assert.equal((await b[0].view()).state, "OPENED");

  // The shelf: ama puts up what she received, with its maker's signature inside; members see who made it.
  const [got] = await ama.open();
  assert.ok(got.from);
  const { id } = await ama.shelve(got);
  await assert.rejects(ama.shelve(got), /everything you received/);
  const seen = await esi.shelf();
  assert.equal(seen.length, 1);
  assert.equal(td.decode(seen[0].content), td.decode(got.content));
  assert.equal(seen[0].from?.handle, got.from!.handle);
  assert.equal(seen[0].mine, false);
  // The giver's maker page came along in the piece, and from there to the shelf.
  assert.equal(got.maker, `${got.from!.handle}_makes`);
  assert.equal(seen[0].maker, got.maker);
  assert.equal((await ama.shelf())[0].mine, true);

  // A thank-you note opens only for the one who made the piece.
  await ama.thank(got, "It's on my wall.");
  const maker = a.find((m) => m.handle === got.from!.handle)!;
  assert.deepEqual(await maker.thanks(), ["It's on my wall."]);
  for (const m of a.filter((x) => x !== maker)) assert.deepEqual(await m.thanks(), []);
  await ama.removeFromShelf(id);
  assert.equal((await esi.shelf()).length, 0);

  // Birthdays are sealed under the circle key; ama is reminded of kofi's, 10 days out.
  const soon = new Date(clock + 10 * DAY);
  await kofi.setBirthday({ day: soon.getUTCDate(), month: soon.getUTCMonth() + 1 });
  const [due] = await ama.birthdayReminders();
  assert.equal(due.handle, "kofi");
  assert.equal(due.inDays, 10);
  assert.equal(due.started, false);

  // Letters for kofi from this circle: the others get invites, kofi gets only his own link.
  const letters = await ama.startLetters({
    for: "kofi", name: "Letters for Kofi", prompt: "A day with Kofi", joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "ama",
  });
  const [toEsi] = await esi.invites();
  assert.equal(toEsi.kind, "writer");
  assert.equal(toEsi.code, letters.code);
  assert.equal((await host.invites())[0].kind, "writer");
  const toKofi = await kofi.invites();
  assert.deepEqual(toKofi.map((i) => i.kind), ["honoree"]);
  assert.ok(!JSON.stringify(toKofi).includes(letters.circleKey));
  assert.deepEqual(await ama.invites(), []);
  assert.equal((await esi.birthdayReminders())[0].started, true);
  await assert.rejects(esi.startLetters({
    for: "kofi", name: "More letters", prompt: "x", joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, handle: "esi",
  }), /in the last 30 days/);
  if (toEsi.kind !== "writer") throw new Error("unreachable");
  const writer = await Member.join(createApi(base), new MemoryStore(), wallet(), { code: toEsi.code, circleKey: toEsi.circleKey, handle: "esi" }, opts());
  assert.equal((await writer.view()).settings.honoree, "kofi");

  // Run it again, now with a record rule. Nobody is carried over: each joins from the notice.
  const next = await host.runAgain({ handle: "host", joinBy: clock + DAY, sealBy: clock + 4 * DAY, opensAt: clock + 6 * DAY, record: { min: 2, share: "half" } });
  assert.equal((await host.view()).runsAgain, true);
  const round2 = await next.member.view();
  assert.equal(round2.after, host.cid);
  assert.deepEqual(round2.members.map((m) => m.handle), ["host"]);
  const found = await ama.nextRound();
  assert.deepEqual(found, { code: next.code, circleKey: next.circleKey });

  // ama has two opened circles behind her (neither hosted by her): she puts down half.
  const ama2 = await Member.join(createApi(base), new MemoryStore(), wallet(), { ...found!, handle: "ama", record: [ama, b[1]] }, opts());
  assert.deepEqual(ama2.joined, { recordCount: 2, share: 0.5 });
  const kofi2 = await Member.join(createApi(base), new MemoryStore(), wallet(), { ...found!, handle: "kofi", record: [kofi] }, opts());
  assert.deepEqual(kofi2.joined, { recordCount: 1, share: 1 });
  await hub();
  assert.equal((await ama2.view()).promise?.amount, (PROMISE / 2n).toString());
  assert.equal((await kofi2.view()).promise?.amount, PROMISE.toString());
  const v2 = await next.member.view();
  assert.equal(v2.withRecord, 1);
  // The host sees a count, not the circles behind it (round one shows only as the round this follows).
  assert.ok(!JSON.stringify(v2).includes(b[1].cid));
});

test("names never: shelf items are all one size, and a thank-you reaches its maker through the reply key alone", async () => {
  const ms = await loopCircle("host", ["ama", "kofi", "esi"], { ...LOOP, names: "never" });
  await runToOpening(ms);
  const [ama] = [ms[1]];
  const [got] = await ama.open();
  assert.equal(got.from, undefined);
  assert.equal(got.maker, undefined); // a maker page would give the name away
  assert.ok(got.reply);
  await ama.shelve(got);
  const { items, bucket } = await ama.api.circles.shelf(ama.cid);
  assert.equal((await ama.api.circles.body(ama.cid, items[0].body)).length, bucket);
  const [item] = await ms[2].shelf();
  assert.equal(item.from, undefined);
  assert.equal(item.maker, undefined);
  assert.equal(td.decode(item.content), td.decode(got.content));

  await ama.thank(got, "Thank you, whoever you are.");
  const opened = await Promise.all(ms.map((m) => m.thanks()));
  assert.equal(opened.filter((t) => t.length === 1).length, 1);
  const maker = ms[opened.findIndex((t) => t.length === 1)];
  assert.notEqual(maker, ama);
  assert.equal(opened[ms.indexOf(maker)][0], "Thank you, whoever you are.");
});

test("pictures: members see each other's over HTTP, a device without the circle key sees none, and one can be taken down", async () => {
  const [host, ama] = await loopCircle("host", ["ama", "kofi", "esi"]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2, 0x80, 0, 0]); // ends like padding does
  await ama.setPicture(jpeg);
  const hers = async () => (await host.view()).members.find((m) => m.handle === "ama")!;
  assert.deepEqual(new Uint8Array((await host.picture(await hers()))!), jpeg);
  const kofi = (await host.view()).members.find((m) => m.handle === "kofi")!;
  assert.equal(await host.picture(kofi), null);
  // The hub passing hers off as kofi's.
  await assert.rejects(host.picture({ ...kofi, picture: (await hers()).picture }));
  await assert.rejects(ama.setPicture(new Uint8Array(24 * 1024)), /too large/);
  await ama.setPicture(null);
  assert.equal((await hers()).picture, null);
});
