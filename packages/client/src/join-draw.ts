// A member's side of the join-time draw (packages/crypto/src/draw.ts): shuffling on the way in,
// and checking everyone's shuffles before taking the circle's lock off.
import { CARD_BYTES, pad, trialOpen, unpad } from "../../crypto/src/circles.ts";
import * as d from "../../crypto/src/draw.ts";
import { fromHex, type Hex, type KeyPair, sign, toHex, verify } from "../../crypto/src/handover.ts";
import { type CircleView, fromBase64, type HandoverApi, type HatView, toBase64 } from "./api.ts";
import { VerificationError } from "./buyer.ts";

const te = new TextEncoder(), td = new TextDecoder();
const entries = (l: Hex[]) => l.map(d.entryOf);

/** What this device keeps from joining: the lock on its request card, and the list as it left it. */
export interface Entered { card: Hex; after: Hex }
/**
 * The draw once checked. From then on, only the record has to match. `entries`: each member's own
 * locked seat, kept so the hub can't later pass one person's off as another's.
 */
export interface SeenDraw { record: Hex; openingPublic: Hex; opensAt: number; seats: Hex[]; entries: Record<string, Hex> }

/** The circle's half of the lock comes from the invite link, so the hub can't make it up. */
async function lockFor(cid: string, circleKey: Hex, hub: { hubPub: Hex; hubProof: { c: string; z: string } }, circlePub?: Hex) {
  const c = await d.circleScalar(fromHex(circleKey, 32), cid), circle = d.share(c, d.G);
  if (circlePub && circlePub !== d.hex(circle)) throw new VerificationError("this invite link isn't for this circle");
  const lock = new d.Lock(cid, d.point(hub.hubPub), circle);
  if (!(await d.checkHub(lock, hub.hubProof).catch(() => false))) throw new VerificationError("the hub's lock on the draw isn't its own");
  return { c, lock };
}

export const lockCard = async (card: Hex, cid: string, text: string) => toBase64(await d.lockCard(d.point(card), cid, pad(te.encode(text), CARD_BYTES)));

/** This person's entry, put into the list and shuffled with it. `card`: null when the host sets the prompt. */
export async function enter(p: {
  cid: string; circleKey: Hex; ivk: KeyPair; draw: KeyPair; card: string | null;
  hat: { hubPub: Hex; hubProof: { c: string; z: string }; circlePub?: Hex; version: number; list: Hex[] };
}) {
  const { lock } = await lockFor(p.cid, p.circleKey, p.hat, p.hat.circlePub);
  const who = d.whoIs(p.cid, p.ivk.publicKey), from = entries(p.hat.list);
  const { entry, proof: entryProof, mine } = await d.makeEntry(lock, who, d.seatPoint(p.draw.privateKey));
  const { to, proof } = await d.shuffleList(lock, who, [...from, entry]);
  const after = await d.listHash(to), card = d.hex(mine.card);
  return {
    send: {
      circlePub: d.hex(lock.circle), version: p.hat.version, entry: d.entryHex(entry), entryProof, list: to.map(d.entryHex), proof,
      sig: await sign(p.ivk, d.stepMessage(p.cid, p.hat.version, await d.listHash(from), d.entryBytes(entry), after)),
      card: p.card == null ? null : await lockCard(card, p.cid, p.card),
    },
    entered: { card, after: toHex(after) } satisfies Entered,
  };
}

export interface Me { cid: string; memberId: number; circleKey: Hex; ivk: KeyPair; draw: KeyPair; entered: Entered }

/** Everyone's signed step, in order, each starting where the last one ended, with this device's own among them. */
async function checkSteps(me: Me, h: HatView, v: CircleView) {
  let before = toHex(await d.listHash([]));
  const ivkOf = new Map(v.members.map((m) => [m.id, m.ivk])), seen = new Set<number>();
  for (const [i, s] of h.steps.entries()) {
    if (s.before !== before || seen.has(s.member)) throw new VerificationError("the list of who joined doesn't follow on");
    seen.add(s.member);
    const shown = ivkOf.get(s.member);
    if (shown && shown !== s.ivk) throw new VerificationError("someone's key in the draw isn't the one the circle shows");
    if (!(await verify(s.ivk, d.stepMessage(me.cid, i, fromHex(s.before, 32), fromHex(s.entry, 128), fromHex(s.after, 32)), s.sig))) throw new VerificationError("someone's shuffle isn't signed by them");
    before = s.after;
  }
  if (before !== toHex(await d.listHash(entries(h.list)))) throw new VerificationError("the last list isn't the one that was signed");
  const mine = h.steps.find((s) => s.member === me.memberId);
  if (mine?.ivk !== me.ivk.publicKey || mine.after !== me.entered.after) throw new VerificationError("your own shuffle was swapped");
  // Skipped in the draw and shown in the circle have to agree, or someone could be cut out unseen.
  const gone = new Set(h.dropped.map((g) => h.steps[g.at]?.member));
  if (gone.has(me.memberId)) throw new VerificationError("the hub left you out of the draw");
  for (const m of v.members) if (m.role === "member" && m.state === "IN" && (gone.has(m.id) || !seen.has(m.id))) throw new VerificationError(`${m.handle} is in the circle but not in the draw`);
}

/**
 * The first person to look checks every entry and shuffle again. The hub did as people joined, but a
 * dishonest one could add a made-up member whose seat is tied to someone else's. Takes a few seconds
 * in a big circle, so it lets the page breathe between people.
 */
async function checkAll(api: HandoverApi, me: Me, lock: d.Lock, h: HatView) {
  const { steps } = await api.circles.hatAudit(me.cid);
  if (steps.length !== h.steps.length) throw new VerificationError("the hub didn't show every shuffle");
  let from: d.Entry[] = [];
  for (const [i, s] of h.steps.entries()) {
    const who = d.whoIs(me.cid, s.ivk), entry = d.entryOf(s.entry), to = entries(steps[i].list);
    if (toHex(await d.listHash(to)) !== s.after) throw new VerificationError("a list isn't the one that was signed");
    if (!(await d.checkEntry(lock, who, entry, steps[i].entryProof).catch(() => false))) throw new VerificationError("an entry isn't that person's own");
    if (!(await d.checkShuffle(lock, who, [...from, entry], to, steps[i].proof).catch(() => false))) throw new VerificationError("someone changed the list as they shuffled it");
    from = to;
    await new Promise((r) => setTimeout(r));
  }
}

/** Works out the seats, checking everything behind them, and passes the circle's half on if nobody has yet. */
export async function readDraw(api: HandoverApi, me: Me, v: CircleView): Promise<SeenDraw> {
  const h = await api.circles.hat(me.cid);
  if (!h.record || !h.shares || !h.sharesProof || !h.openingPublic) throw new Error("the draw isn't fixed yet");
  const { c, lock } = await lockFor(me.cid, me.circleKey, h, h.circlePub);
  await checkSteps(me, h, v);
  const list = entries(h.list), gone = h.dropped.map((g) => ({ entry: d.entryOf(h.steps[g.at].entry), hub: d.point(g.share) }));
  const hub = h.shares.map(d.point), as = [...list.map((e) => e.a1), ...gone.map((g) => g.entry.a1)];
  if (hub.length !== list.length || !(await d.checkShares(lock.hub, as, [...hub, ...gone.map((g) => g.hub)], h.sharesProof).catch(() => false)))
    throw new VerificationError("the hub took its lock off wrongly");
  const record = await d.drawRecord({
    cid: me.cid, circle: h.circlePub, hub: h.hubPub, listHash: await d.listHash(list), shares: h.shares, dropped: h.dropped, openingPublic: h.openingPublic, opensAt: v.opensAt,
  });
  if (record !== h.record || h.opensAt !== v.opensAt) throw new VerificationError("the draw isn't the one in its record");
  if (!h.seats) await checkAll(api, me, lock, h);

  const mine = as.map((a) => d.share(c, a));
  let seats: Hex[];
  try {
    seats = d.seatsOf(list, hub, mine.slice(0, list.length), gone.map((g, i) => ({ ...g, circle: mine[list.length + i] }))).map((x) => x.seat);
  } catch (e) {
    throw new VerificationError((e as Error).message);
  }
  if (seats.filter((s) => s === d.hex(d.seatPoint(me.draw.privateKey))).length !== 1) throw new VerificationError("your seat isn't in the draw");
  if (h.seats && JSON.stringify(h.seats) !== JSON.stringify(seats)) throw new VerificationError("the hub shows other seats than the draw's");
  if (!h.seats) await api.circles.seats(me.cid, { shares: mine.map(d.hex), proof: await d.proveShares(c, lock.circle, as, mine) });
  return { record, openingPublic: h.openingPublic, opensAt: h.opensAt, seats: seats.map((s) => d.seatKey(d.point(s))),
    entries: Object.fromEntries(h.steps.map((s) => [s.member, d.hex(d.entryOf(s.entry).a1)])) };
}

/** The request card of whoever this device makes for: half its lock was sealed to this seat, the rest is the circle's key. */
export async function personsCard(api: HandoverApi, me: Pick<Me, "cid" | "circleKey" | "draw">): Promise<string | null> {
  const { cardShares } = await api.circles.hat(me.cid);
  const [half] = await trialOpen(me.draw, (cardShares ?? []).map(fromBase64), d.CARD_HALF, me.cid);
  if (!half) return null;
  return openCard(half.plaintext, me.circleKey, me.cid, (await api.circles.cards(me.cid)).cards);
}
/** A waiting notice carries the same half, for whoever might make the backup. */
export async function openCard(half: Uint8Array, circleKey: Hex, cid: string, cards: string[]): Promise<string | null> {
  try {
    const found = await d.findCard(d.cardFrom(half, await d.circleScalar(fromHex(circleKey, 32), cid)), cid, cards.map(fromBase64));
    return found && td.decode(unpad(found));
  } catch {
    return null;
  }
}
/**
 * Helps work out whose seat a missing piece came from, which puts up the notice for the person after.
 * Returns how many notices that put up; zero while a missed promise is still being kept.
 */
export async function passOnMisses(api: HandoverApi, me: Me, seen: SeenDraw, v: CircleView, iSealed: boolean) {
  const h = await api.circles.hat(me.cid);
  const { c, lock } = await lockFor(me.cid, me.circleKey, h, h.circlePub);
  let n = 0;
  for (const m of h.missed.filter((x) => x.seat == null)) {
    const who = v.members.find((x) => x.id === m.member);
    if (who?.state !== "IN" || who.sealed || (m.member === me.memberId && iSealed)) throw new VerificationError("the hub says someone missed who didn't");
    const a = d.point(seen.entries[m.member]);
    if (!(await d.checkShares(lock.hub, [a], [d.point(m.share)], m.proof).catch(() => false))) throw new VerificationError("the hub took its lock off wrongly");
    const share = d.share(c, a);
    try {
      await api.circles.missed(me.cid, { member: m.member, share: d.hex(share), proof: await d.proveShares(c, lock.circle, [a], [share]) });
      n++;
    } catch (e) {
      if ((e as { status?: number }).status !== 503) throw e;
    }
  }
  return n;
}

/** Says "that notice is mine" with the seat's own key, which only this device has. */
export const seatSignature = (cid: string, ivk: Hex, draw: KeyPair) => d.signWithSeat(draw.privateKey, d.claimSeatMessage(cid, ivk, draw.publicKey));
/** The key a backup for this seat is reviewed with. It signs through `signWithSeat`, hence `seat`. */
export const seatReviewKey = (draw: KeyPair): KeyPair & { seat: true } => ({ publicKey: d.seatSigningKey(d.seatPoint(draw.privateKey)), privateKey: draw.privateKey, seat: true });
