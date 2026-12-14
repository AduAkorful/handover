// Below the ring: who's in and how the circle is set up, how the secret is kept, and the extras
// (promise, chip in, commission, backups, makers on call, shelf, notes, pot, run again, letters,
// birthdays, leave or cancel).
import { Buyer, type CircleView, type HatCheck, KEYS, type Member, type ShelfItem, verifiedReviews } from "../../../../packages/client/src/index.ts";
import { adopt, honoreeOf, inCircle, isHost, LABELS, lastView, me, myMaker, pieceWord, promiseLater, roundsOf, tickAll } from "../circles.ts";
import { action, avatar, ckb, dayTime, dialog, field, h, icon, message, parseCkb, plural, short, stars, toast } from "../dom.ts";
import { titleOf, unpack } from "../envelope.ts";
import { api, now, payer, store, toHandle } from "../env.ts";
import { faceOf, myPicture, picturePicker } from "../pictures.ts";
import { payReady } from "./connect.ts";
import { askMaker, pieceBody, sealForm } from "./pieces.ts";
import { rememberInvite } from "./start.ts";
import { rememberBackup } from "./studio.ts";

const HOUR = 3600_000, DAY = 24 * HOUR;
/** Chip in only when the opening is at most 9.5 days away: a pledge is held until then. */
const CHIP_IN_SPAN = 9.5 * DAY;
const EXPLORER_TX = "https://testnet.explorer.nervos.org/transaction/";
const openFolds = new Set<string>();
const hatResults = new Map<string, HatCheck | string>();
type Opts = { clean: (fn: () => void) => void; /** Runs each time the circle is checked again, without redrawing the card. */ live: (f: () => Promise<void>) => void; again: () => Promise<void>; lettersFor: string | null };

// ---------- people and settings (repainted every tick) ----------

export function peopleCard(m: Member, v: CircleView) {
  const mine = me(m, v), people = [...inCircle(v), ...(mine?.state === "PENDING" ? [mine] : [])];
  const showSeal = v.state !== "OPEN" && v.state !== "CANCELLED";
  const s = v.settings;
  const row = (k: string, val: string | Node) => [h("dt", null, k), h("dd", null, val)];
  const promise = BigInt(v.promiseAmount);
  return h("div", { class: "card pad", style: "display:grid;gap:18px;align-content:start" },
    h("h2", null, "People"),
    h("div", { class: "people" }, people.map((x) => h("span", { class: "pp" },
      avatar(x.handle, true, faceOf(m, x)), x.handle,
      x.id === m.memberId ? h("span", { class: "muted" }, "(you)") : null,
      x.id === v.hostMemberId ? h("span", { class: "muted" }, "· host") : null,
      x.state === "PENDING" ? h("span", { class: "muted" }, "· promise not set aside yet") : null,
      x.role === "honoree" ? h("span", { class: "muted" }, `· ${m.role === "honoree" ? "the letters are for you" : "for them"}`) : null,
      showSeal && x.role === "member" && x.sealed ? h("span", { class: "tick", title: "Sealed", "aria-label": "sealed" }, icon("check")) : null))),
    mine && m.circleKey && v.state !== "CANCELLED" ? h("div", null, h("button", { class: "btn alt sm", type: "button", onclick: () => pictureDialog(m) }, icon("camera"), mine.picture || myPicture()?.jpeg ? "Change your picture" : "Add your picture")) : null,
    v.hidden ? h("p", { class: "small muted", style: "margin:0" }, `${plural(v.hidden.writers, "person")} writing. ${v.settings.names === "never" ? "Names are never shown." : "You'll see who when it opens."}`) : null,
    v.withRecord && isHost(m, v) ? h("p", { class: "small muted", style: "margin:0" }, `${plural(v.withRecord, "person")} joined with a record.`) : null,
    h("h2", null, "This circle"),
    h("dl", { class: "setl" },
      ...row("Who makes for whom", s.who === "one" ? `Everyone writes to ${honoreeOf(v)}` : LABELS.who.loop),
      ...row("What's asked", s.ask === "card" ? LABELS.ask.card : s.prompt ? h("span", null, "The prompt: ", h("i", null, s.prompt)) : LABELS.ask.host),
      ...row("What can be sealed", s.seal.map((x) => LABELS.seal[x]).join(", ")),
      ...row("Sign-ups close", dayTime(v.joinBy)),
      ...row("Sealing closes", dayTime(v.sealBy)),
      ...row("Opens", dayTime(v.opensAt)),
      ...row("Promise", promise > 0n ? `${ckb(promise)}, back by itself if yours is sealed` : "None"),
      ...(promise > 0n || s.miss !== "none" ? row("If someone misses", promise === 0n && s.miss === "backup" ? LABELS.stepIn : LABELS.miss[s.miss]) : []),
      ...(s.record ? row("People with a record", `${s.record.min}+ pieces on time put down ${s.record.share === "half" ? "half" : "nothing"}`) : []),
      ...row("Names", LABELS.names[s.names])),
    secretBox(m, v));
}

function pictureDialog(m: Member) {
  dialog("Your picture", (close) => [
    h("p", { class: "muted", style: "margin:0" }, "It goes next to your name in every circle you're in. Only people in those circles can see it."),
    picturePicker(() => m.handle, () => void tickAll()),
    h("div", { class: "row" }, h("button", { class: "btn", type: "button", onclick: close }, "Done")),
  ]);
}

function secretBox(m: Member, v: CircleView) {
  const letters = v.settings.who === "one";
  const out = h("div", { class: "box" }, h("h3", null, "How the secret is kept"));
  if (letters) {
    out.append(h("p", { class: "small muted", style: "margin:0" }, "Letters are sealed on each writer's phone to ", h("b", null, honoreeOf(v)), " and to a key we only release at the opening. Letters have no draw, so nothing is written onchain."));
    return out;
  }
  const joined = v.draw === "join";
  out.append(h("p", { class: "small muted", style: "margin:0" }, joined
    ? `Everyone's phone shuffles the hat once, as they join, so we can't see who has whom. ${v.locked ? "It was locked when sign-ups closed, and" : "It locks when sign-ups close, and"} its record is written to CKB testnet, so anyone can check it never changed.`
    : `${v.locked ? "Every phone shuffled the hat in turn and agreed" : "Every phone shuffles the hat in turn and agrees"} on the result before it ${v.locked ? "was" : "is"} locked. The locked hat's record is written to CKB testnet, so anyone can check it never changed.`));
  if (joined) out.append(h("p", { class: "small muted", style: "margin:0" }, "Share the invite link only with the group. If our server got hold of it, or worked together with someone in the circle, it could trace the loop."));
  if (!v.locked) return out;
  const res = h("div", { style: "display:grid;gap:6px" });
  const show = (r: HatCheck | string) => {
    if (typeof r === "string") { res.replaceChildren(h("p", { class: "err" }, r)); return; }
    const ok = (b: boolean, t: string) => h("div", { class: "row small" }, b ? icon("check") : h("span", { class: "err" }, "✕"), t);
    res.replaceChildren(
      ok(r.finalListMatches, joined ? "Everyone's shuffle checks out, yours included" : "The hat locked is the one your phone agreed to"),
      ok(r.mySeatOnce, "You're in it exactly once"),
      ok(r.recordMatches, "Its record matches what your phone saw"),
      ok(r.onchain, r.onchain ? "The record is on CKB testnet" : r.chainStatus === "offchain" ? "This test server kept the record offchain" : `On CKB testnet: ${r.chainStatus}`),
      h("details", { class: "small" }, h("summary", null, "Advanced"),
        h("p", { class: "muted", style: "overflow-wrap:anywhere" }, `Record: ${r.record}`),
        r.recordTxHash && r.recordTxHash !== "offchain"
          ? h("p", null, h("a", { href: EXPLORER_TX + r.recordTxHash, target: "_blank", rel: "noopener noreferrer" }, `Transaction ${short(r.recordTxHash)}`))
          : null));
  };
  const prev = hatResults.get(m.cid);
  if (prev) show(prev);
  out.append(action("Check the hat", async () => {
    try {
      const r = await m.checkHat({ onChain: true });
      hatResults.set(m.cid, r);
      show(r);
    } catch (e) {
      hatResults.set(m.cid, message(e));
      show(message(e));
    }
  }, { class: "alt sm" }), res);
  return out;
}

// ---------- the extras (rebuilt when the stage changes) ----------

export async function moreCard(m: Member, v: CircleView, o: Opts): Promise<HTMLElement | null> {
  const you = me(m, v);
  if (!you) return null;
  const IN = you.state === "IN" || you.state === "PENDING";
  const boxes = (await Promise.all([
    promiseBox(v),
    v.state === "BACKUP" && IN ? backupsBox(m, v, o) : null,
    v.settings.who === "one" && IN ? chipInBox(m, v, o) : null,
    v.settings.who === "loop" && m.role === "member" && IN && ["OPEN", "DRAWING", "MAKING"].includes(v.state) ? commissionBox(m, v, o) : null,
    v.settings.miss === "backup" && ["OPEN", "DRAWING", "MAKING", "BACKUP"].includes(v.state) ? onCallBox(m, v) : null,
    v.state === "OPENED" && m.circleKey ? shelfBox(m, o) : null,
    v.after || v.runsAgain ? roundsBox(m, v, o) : null,
    v.state === "OPENED" ? notesBox(m) : null,
    v.state === "OPENED" && isHost(m, v) && v.settings.miss === "pot" ? potBox(m, o) : null,
    v.state === "OPENED" && isHost(m, v) && !v.runsAgain ? runAgainBox(m, v) : null,
    v.settings.who === "loop" && m.circleKey && v.state !== "CANCELLED" && IN ? lettersBox(m, v, o) : null,
    v.settings.who === "loop" && m.circleKey && v.state !== "CANCELLED" && IN ? birthdayBox(m) : null,
    v.state === "OPEN" && IN ? leaveBox(m, v, o) : null,
  ])).filter((x): x is HTMLElement => !!x);
  if (!boxes.length) return null;
  const folds = boxes.filter((x) => x.classList.contains("fold"));
  if (o.lettersFor) for (const f of folds) if (f.querySelector("summary")?.textContent === "Letters for someone here") (f as HTMLDetailsElement).open = true;
  // What you had open stays open when the card is rebuilt.
  for (const f of folds as HTMLDetailsElement[]) {
    const key = `${m.cid}/${f.querySelector("summary")?.textContent}`;
    if (openFolds.has(key)) f.open = true;
    f.addEventListener("toggle", () => { if (f.isConnected) f.open ? openFolds.add(key) : openFolds.delete(key); });
  }
  return h("div", { class: "card pad extras" }, ...boxes.filter((x) => !folds.includes(x)), folds.length ? h("div", { class: "folds" }, ...folds) : null);
}

const box = (title: string, ...kids: (Node | string | null)[]) => h("section", { class: "box" }, h("h3", null, title), ...kids);
/** Something you can do but don't have to: one line until you open it. */
const fold = (ic: string, title: string, ...kids: (Node | string | null)[]) => h("details", { class: "fold" }, h("summary", null, icon(ic), h("span", null, title)), h("div", { class: "stack" }, ...kids));
const p = (...t: (Node | string | null)[]) => h("p", { class: "small muted", style: "margin:0" }, ...t);

function promiseBox(v: CircleView) {
  const pr = v.promise;
  if (!pr || BigInt(pr.amount) === 0n) return null;
  const words: Record<string, string> = {
    CREATED: "Not set aside yet.", AWAITING_PAYMENT: "Waiting for you to set it aside.", ABANDONED: "Not set aside. It can be set aside again until sign-ups close.",
    HELD: "Set aside. It comes back by itself when sealing closes, if yours is sealed.", RETURNING: "Coming back to you now.", RETURNED: "Back with you.",
    KEEPING: "Sealing closed before yours was sealed, so it's being kept.", KEPT: v.settings.miss === "pot" ? "Kept for the group pot." : "Kept to pay a backup maker.",
    PAYING_ON: v.settings.miss === "pot" ? "Going to the group pot." : "Paying a backup maker.", PAID_ON: v.settings.miss === "pot" ? "Went to the group pot." : "Paid a backup maker.",
  };
  return box("Your promise", h("div", { class: "row" }, h("span", { class: "amt" }, ckb(pr.amount)), h("span", { class: "muted" }, words[pr.state] ?? pr.state)));
}

async function backupsBox(m: Member, v: CircleView, o: Opts) {
  const you = me(m, v)!;
  if (!you.sealed && !isHost(m, v)) return null;
  let cards: Awaited<ReturnType<Member["backupCards"]>>;
  try { cards = await m.backupCards(); } catch (e) { return box("A piece is missing", p(message(e))); }
  const sig = (cs: typeof cards) => cs.map((c) => `${c.id}:${c.open}`).join();
  const was = sig(cards);
  o.live(async () => { if (sig(await m.backupCards()) !== was) await o.again(); });
  if (!cards.length) return null;
  cards = cards.filter((c) => c.open);
  if (!cards.length) return box("A piece is missing", p("Someone's already on it. It opens with everything else."));
  const err = h("p", { class: "err", role: "alert" });
  return box(`${plural(cards.length, "piece")} missing. Step in?`,
    p(`Someone's person didn't get a ${pieceWord(v)}. Make one and it opens with everything else. You won't learn who it's for.`),
    ...cards.map((c) => h("div", { class: "rc" },
      h("b", null, c.unpaid ? "Made for nothing, as a kindness" : `Pays ${ckb(c.amount)} on delivery`),
      v.settings.ask === "card" ? h("div", { class: "body" }, c.card?.trim() || "Their card is blank.") : v.settings.prompt ? h("div", { class: "body" }, v.settings.prompt) : null,
      c.unpaid
        ? volunteerToggle(m, v, c.id, o)
        : action("Make it", async () => {
          const maker = await myMaker(true, m.handle);
          const t = await m.takeBackup(maker, c.id);
          rememberBackup(t.requestId, v.name, v.settings.ask === "card" ? { card: c.card } : { prompt: v.settings.prompt });
          toast("It's yours. Deliver it from Makers.");
          location.hash = "#/makers";
        }, { errEl: err }))),
    err);
}

function volunteerToggle(m: Member, v: CircleView, waitingId: number, o: Opts) {
  const d = h("details", null, h("summary", { class: "btn sm" }, "Make one"));
  d.addEventListener("toggle", () => {
    if ((d as HTMLDetailsElement).open && d.childElementCount === 1) d.append(sealForm(`${m.cid}/v${waitingId}`, v, { seal: (piece) => m.volunteer(waitingId, piece), hint: false, done: o.again }));
  });
  return d;
}

async function chipInBox(m: Member, v: CircleView, o: Opts) {
  const err = h("p", { class: "err", role: "alert" });
  if (v.chipIn && m.role === "honoree") {
    // They don't hold the writers' key, so they can't read the note or the maker's name in it.
    if (["AWAITING_PAYMENT", "GOAL_MISSED", "RELEASED", "ABANDONED"].includes(v.chipIn.state) || v.state === "OPENED") return null;
    return box("A gift from everyone", p(["DELIVERING", "DELIVERED"].includes(v.chipIn.state) ? "It's made. It opens for you with your letters." : "People are chipping in for something made for you. It opens with your letters."));
  }
  if (v.chipIn) {
    let ci;
    try { ci = await m.chipIn(); } catch (e) { return box("Chip in for a gift", p(message(e))); }
    if (!ci) return null;
    const goal = BigInt(ci.goal), got = BigInt(ci.pledged);
    const pct = goal > 0n ? Number((got * 100n) / goal) : 0;
    const words: Record<string, string> = {
      AWAITING_PAYMENT: "It isn't open yet.", COLLECTING: `Open until ${dayTime(ci.fundingDeadline)}.`, FUNDED: `Funded. ${ci.maker} is making it, due ${dayTime(ci.deliveryDeadline)}.`,
      DELIVERING: "It's made, and being paid for now.", DELIVERED: `Made and paid for. It opens for ${honoreeOf(v)} with the letters.`,
      GOAL_MISSED: "It didn't reach its goal. Every pledge came back by itself.", RELEASED: "It wasn't made. Every pledge came back by itself.", ABANDONED: "It never opened, so nothing was set aside.",
    };
    const amount = h("input", { class: "in", inputmode: "decimal", placeholder: `At least ${ckb(ci.minPledge)}` }) as HTMLInputElement;
    const bar = h("i", { style: `width:${Math.min(100, pct)}%` }), said = p(`${ckb(got)} of ${ckb(goal)} from ${plural(ci.backers, "person")}. ${words[ci.state] ?? ""}`);
    if (ci.state === "COLLECTING") o.live(async () => {
      const c = await m.chipIn();
      if (!c) return;
      bar.style.width = `${goal > 0n ? Math.min(100, Number((BigInt(c.pledged) * 100n) / goal)) : 0}%`;
      said.textContent = `${ckb(c.pledged)} of ${ckb(goal)} from ${plural(c.backers, "person")}. ${words[c.state] ?? ""}`;
    });
    return box(`Chip in for ${honoreeOf(v)}'s gift`,
      h("div", { class: "rc" }, h("b", null, `Made by ${ci.maker}`), h("div", { class: "body" }, ci.note)),
      h("div", { class: "meter", role: "progressbar", "aria-valuenow": String(pct), "aria-valuemin": "0", "aria-valuemax": "100" }, bar),
      said,
      ci.state === "COLLECTING" ? h("div", { class: "row" }, field("Amount in CKB", amount),
        action("Chip in", async () => {
          await m.chipInto(parseCkb(amount.value));
          toast("You chipped in. It comes back by itself if the gift isn't made."); await o.again();
        }, { errEl: err })) : null,
      ci.state === "DELIVERED" && (await store.get(KEYS.request(ci.requestId))) ? seeGift(m, o) : null,
      err);
  }
  if (!isHost(m, v) || !["OPEN", "DRAWING", "MAKING"].includes(v.state) || v.opensAt - now() > CHIP_IN_SPAN) return null;
  const handle = h("input", { class: "in", placeholder: "Their maker name" }) as HTMLInputElement;
  const offers = h("div", { style: "display:grid;gap:10px" });
  const note = h("textarea", { class: "in", style: "min-height:90px", placeholder: `What the maker should make for ${honoreeOf(v)}` }) as HTMLTextAreaElement;
  let picked: number | null = null;
  const start = h("div", { hidden: true, style: "display:grid;gap:12px" },
    offers, field("A note for the maker", note, "Sealed for the maker and the circle. We can't read it."),
    action("Start the chip in", async () => {
      if (picked == null) throw new Error("Pick one of their offers.");
      if (!note.value.trim()) throw new Error("Say what the maker should make.");
      await m.startChipIn({ maker: toHandle(handle.value), offerId: picked, note: note.value.trim() });
      toast("Chip in started."); await o.again();
    }, { errEl: err }));
  return box(`Chip in for a gift for ${honoreeOf(v)}`,
    p("Pick a maker's group offer. Everyone can chip in; the maker is paid only when the gift is delivered, and it opens with the letters. If it isn't made, every pledge comes back by itself."),
    h("div", { class: "row" }, field("Maker", handle), action("See their offers", async () => {
      const prof = await api.profile(toHandle(handle.value));
      const group = prof.offers.filter((x) => x.pooled);
      picked = null;
      start.hidden = !group.length;
      offers.replaceChildren(...group.map((x) => h("label", { class: "pick" },
        h("input", { type: "radio", name: "ci", onchange: () => { picked = x.id; } }),
        h("span", null, h("b", null, x.title), h("br"), h("span", { class: "small muted" }, `${ckb(x.goal ?? "0")} together, ${ckb(x.price)} or more each`)))));
      if (!group.length) throw new Error(`${prof.handle} has no offer for a group to chip in on.`);
      (offers.querySelector("input") as HTMLInputElement).click();
    }, { class: "alt sm", errEl: err })),
    start, err);
}

/** The people who paid for the gift can look at it as soon as it's made. */
function seeGift(m: Member, o: Opts) {
  const out = h("div", null), err = h("p", { class: "err", role: "alert" });
  return h("div", { class: "stack" },
    action("See what you chipped in for", async () => {
      const g = unpack((await m.chipInGift()).data);
      out.replaceChildren(h("div", { class: "piece" }, pieceBody({ name: titleOf(g.name), type: g.mime, content: g.data }, o.clean)));
    }, { class: "alt", errEl: err }), err, out);
}

const COMMISSION: Record<string, string> = {
  AWAITING_PAYMENT: "waiting for your payment to be set aside", DELIVERED: "made and paid for",
  RELEASED: "not made, so your money came back", ABANDONED: "not paid, so it wasn't asked for",
};

async function commissionBox(m: Member, v: CircleView, o: Opts) {
  const err = h("p", { class: "err", role: "alert" });
  const read = () => Promise.all(m.commissions.map(async (id) => ({ id, r: await api.request(id).catch(() => null) })));
  let mine = await read();
  const list = h("div", null);
  const draw = () => list.replaceChildren(...mine.map(({ id, r }) => h("div", { class: "li" },
    h("span", { class: "grow" }, r ? h("a", { href: `#/r/${id}` }, `${r.deliverer.handle}: ${COMMISSION[r.state] ?? "being made"}`) : `Request ${id}`),
    r?.state === "DELIVERED" && v.state === "MAKING"
      ? action("Seal it for your person", async () => {
        const opened = await new Buyer(api, store, payer()).open(id);
        const w = unpack(opened.data);
        await m.seal({ content: w.data, name: titleOf(w.name), type: w.mime });
        toast("Sealed."); await o.again();
      }, { class: "sm", errEl: err }) : null)));
  draw();
  const states = () => mine.map((x) => x.r?.state).join();
  o.live(async () => {
    if (!mine.length) return;
    const was = states();
    mine = await read();
    if (states() !== was) draw();
  });
  if (me(m, v)?.sealed && !mine.length) return null;
  const handle = h("input", { class: "in", placeholder: "Their maker name" }) as HTMLInputElement;
  const offers = h("div", { style: "display:grid;gap:10px" });
  const text = h("textarea", { class: "in", style: "min-height:90px", placeholder: "Paste the request card in if there is one" }) as HTMLTextAreaElement;
  let picked: number | null = null;
  const ask = h("div", { hidden: true, style: "display:grid;gap:12px" }, offers, field("What to make", text),
    action("Ask and pay on delivery", async () => {
      if (picked == null) throw new Error("Pick one of their offers.");
      if (!text.value.trim()) throw new Error("Say what to make.");
      await m.commission({ handle: toHandle(handle.value), offerId: picked, text: text.value.trim() });
      toast("Asked. You're only charged when it's delivered."); await o.again();
    }, { errEl: err }));
  return fold("brush", `Ask a maker to make your ${pieceWord(v)}`,
    p("Paid on delivery. The maker reads what you write here, but never learns the circle or who it's for. It must be due at least 12 hours before sealing closes."),
    mine.length ? list : null,
    ...(me(m, v)?.sealed ? [] : [
      h("div", { class: "row" }, field("Maker", handle), action("See their offers", async () => {
        const prof = await api.profile(toHandle(handle.value));
        const solo = prof.offers.filter((x) => !x.pooled);
        picked = null;
        ask.hidden = !solo.length;
        offers.replaceChildren(...solo.map((x) => h("label", { class: "pick" },
          h("input", { type: "radio", name: "cm", onchange: () => { picked = x.id; } }),
          h("span", null, h("b", null, x.title), h("br"), h("span", { class: "small muted" }, `${ckb(x.price)}, within ${plural(Math.round(x.delivery_window / 3600), "hour")}`)))));
        if (!solo.length) throw new Error(`${prof.handle} has no offer for one person.`);
        (offers.querySelector("input") as HTMLInputElement).click();
      }, { class: "alt sm", errEl: err })),
      ask]),
    err);
}

/** Each on-call maker's reviews, checked on this device once per visit. */
const ratings = new Map<string, ReturnType<typeof verifiedReviews>>();
function onCallMaker(x: string, remove: HTMLElement | null = null) {
  const said = h("span", { class: "small muted" }, "Checking their reviews…");
  let r = ratings.get(x);
  if (!r) { r = verifiedReviews(api, x); ratings.set(x, r); r.catch(() => ratings.delete(x)); }
  r.then((v) => {
    said.replaceChildren(v.verifiedCount
      ? h("span", null, h("span", { class: "stars", "aria-hidden": "true" }, stars(Math.round(v.verifiedAverage!))), ` ${v.verifiedAverage} from ${plural(v.verifiedCount, "checked review")}`)
      : "No reviews yet");
  }, () => { said.textContent = "Can't check their reviews right now"; });
  return h("div", { class: "li" }, avatar(x, true), h("span", { class: "grow" }, h("a", { href: `#/@${x}` }, `@${x}`), h("br"), said), remove);
}

function onCallBox(m: Member, v: CircleView) {
  const host = isHost(m, v);
  if (!host && !v.onCall.length) return null;
  const list = [...v.onCall];
  const paid = v.promiseAmount === "0" ? "This circle has no promise, so it's a kindness." : "They're paid from the missed promise, on delivery.";
  const err = h("p", { class: "err", role: "alert" });
  const ul = h("div", null);
  const draw = () => ul.replaceChildren(...list.map((x) => onCallMaker(x, host
    ? action("Remove", async () => { await m.removeOnCall(x); list.splice(list.indexOf(x), 1); draw(); }, { class: "plain sm", errEl: err }) : null)));
  draw();
  if (!host) return fold("ring", `Backup makers on call (${list.length})`,
    p(`If a piece is missing, these makers can step in. ${paid} They see the card of whoever is left waiting, never a name.`), ul);
  const handle = h("input", { class: "in", placeholder: "Their maker name" }) as HTMLInputElement;
  return fold("ring", "Backup makers on call",
    p(`If a piece is missing, makers you trust can step in too. ${paid} Everyone in the circle sees who they are.`),
    ul,
    h("div", { class: "row" }, field("Maker", handle), action("Add", async () => {
      const x = toHandle(handle.value);
      await m.addOnCall(x);
      if (!list.includes(x)) list.push(x);
      draw(); handle.value = ""; toast(`${x} is on call.`);
    }, { class: "alt sm", errEl: err })),
    err);
}

async function shelfBox(m: Member, o: Opts) {
  let items, v: CircleView;
  try { [items, v] = await Promise.all([m.shelf(), lastView(m.cid) ?? m.view()]); } catch (e) { return box("The shelf", p(message(e))); }
  const err = h("p", { class: "err", role: "alert" });
  return box("The shelf",
    p(items.length ? "What people chose to share with the circle." : "Nothing here yet. Put something you got on the shelf to share it with the circle."),
    ...items.map((it) => shelfItem(m, v, it, o, it.mine ? action("Take it down", async () => { await m.removeFromShelf(it.id); await o.again(); }, { class: "plain sm", errEl: err }) : null)),
    err);
}

function shelfItem(m: Member, v: CircleView, it: ShelfItem, o: Opts, down: HTMLElement | null = null) {
  return h("div", { class: "piece" },
      h("div", { class: "from" }, it.from?.handle ? avatar(it.from.handle, true, faceOf(m, v.members.find((x) => x.ivk === it.from!.ivk))) : icon("gift"), it.from?.handle ? `Made by ${it.from.handle}` : "From the circle", titleOf(it.name) ? h("span", { class: "muted" }, ` · ${it.name}`) : null),
      pieceBody({ name: it.name, type: it.type ?? "application/octet-stream", content: it.content }, o.clean),
      it.maker ? askMaker(it.maker) : null,
      down);
}

/** Every round of this circle, with what each one left on its shelf (§4.10.3). */
async function roundsBox(m: Member, v: CircleView, o: Opts) {
  let list;
  try { list = await roundsOf(m, v); } catch (e) { return box("Rounds", p(message(e))); }
  if (list.length < 2) return null;
  return box("Rounds", h("ol", { class: "rounds" }, list.map((r, i) => {
    const here = r.cid === v.cid;
    const when = r.state === "CANCELLED" ? "Cancelled" : r.state === "OPENED" ? `Opened ${dayTime(r.opensAt)}` : `Opens ${dayTime(r.opensAt)}`;
    const shelf = !here && r.state === "OPENED" && r.m?.circleKey ? roundShelf(r.m, o) : null;
    return h("li", { "aria-current": here ? "true" : null },
      h("div", { class: "row" },
        h("span", { class: "grow" }, h("b", null, `Round ${i + 1}`), here ? h("span", { class: "muted" }, " (this one)") : null, h("br"), h("span", { class: "small muted" }, when, !r.m && !r.invite ? ". You weren't in it." : "")),
        here ? null : r.m ? h("a", { class: "btn plain sm", href: `#/circle/${r.cid}` }, "Open") : r.invite && r.state === "OPEN" ? h("a", { class: "btn sm", href: r.invite }, "See the invite") : null),
      shelf);
  })));
}

/** Another round's shelf, read when you open it. */
function roundShelf(m: Member, o: Opts) {
  const d = h("details", { class: "small" }, h("summary", null, "Its shelf")) as HTMLDetailsElement;
  const body = h("div", { class: "stack", style: "margin-top:12px" }, p("One moment…"));
  d.append(body);
  d.addEventListener("toggle", async () => {
    if (!d.open || d.dataset.read) return;
    d.dataset.read = "1";
    try {
      const [items, v] = await Promise.all([m.shelf(), lastView(m.cid) ?? m.view()]);
      body.replaceChildren(...(items.length ? items.map((it) => shelfItem(m, v, it, o)) : [p("Nothing was put on it.")]));
    } catch (e) { delete d.dataset.read; body.replaceChildren(p(message(e))); }
  });
  return d;
}

async function notesBox(m: Member) {
  let notes: string[];
  try { notes = await m.thanks(); } catch (e) { return box("Thank-you notes", p(message(e))); }
  return box("Thank-you notes for you",
    notes.length ? null : p("None yet. They show up here, sealed so only you can read them."),
    ...notes.map((n) => h("blockquote", { class: "quote", style: "margin:0;white-space:pre-wrap" }, n)));
}

async function potBox(m: Member, o: Opts) {
  const pot = await api.circles.potView(m.cid).catch(() => null);
  if (!pot || (pot.amount === "0" && !pot.payout)) return null;
  const err = h("p", { class: "err", role: "alert" });
  return box("The group pot",
    p(`${plural(pot.kept, "promise")} kept: ${ckb(pot.amount)}.`),
    pot.payout ? null : payReady(o.clean, (k) => m.nameWallet(k)),
    pot.payout ? p(pot.payout.state === "PAID" ? `${ckb(pot.payout.amount)} paid to you.` : `Paying ${ckb(pot.payout.amount)} to you.`)
      : action("Collect the pot", async () => { await m.claimPot(); toast("On its way to you."); await o.again(); }, { errEl: err }),
    err);
}

function runAgainBox(m: Member, v: CircleView) {
  const err = h("p", { class: "err", role: "alert" });
  const t0 = now();
  const gapSeal = v.sealBy - v.joinBy, gapOpen = v.opensAt - v.sealBy;
  const joinBy = Math.max(t0 + DAY, v.joinBy + Math.ceil((t0 - v.joinBy) / (7 * DAY)) * 7 * DAY);
  return box("Run it again",
    p(`Same kind of circle and settings, with new dates: sign-ups close ${dayTime(joinBy)}, sealing ${dayTime(joinBy + gapSeal)}, opens ${dayTime(joinBy + gapSeal + gapOpen)}. Nobody is carried over; everyone here gets an invite.`),
    err,
    action("Run it again", async () => {
      const next = await m.runAgain({ handle: m.handle, joinBy, sealBy: joinBy + gapSeal, opensAt: joinBy + gapSeal + gapOpen, card: m.card });
      adopt(next.member);
      rememberInvite(next.member.cid, { code: next.code, circleKey: next.circleKey, honoreeCode: next.honoreeCode ?? null });
      location.hash = next.member.unpaid ? promiseLater(next.member, "The next round is made") : `#/new/invite/${next.member.cid}`;
    }, { errEl: err }));
}

function lettersBox(m: Member, v: CircleView, o: Opts) {
  const others = inCircle(v).filter((x) => x.role === "member" && x.id !== m.memberId);
  if (others.length < 2) return null;
  const err = h("p", { class: "err", role: "alert" });
  const pick = h("select", { class: "in" }, others.map((x) => h("option", { value: x.handle, selected: x.handle === o.lettersFor }, x.handle))) as HTMLSelectElement;
  const prompt = h("textarea", { class: "in", style: "min-height:80px" }, "") as HTMLTextAreaElement;
  prompt.value = "A memory, a thank-you, or a wish for the year ahead.";
  const opens = h("input", { class: "in", type: "date" }) as HTMLInputElement;
  const d = new Date(now() + 7 * DAY);
  opens.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const det = h("details", { open: !!o.lettersFor }, h("summary", { class: "btn plain sm" }, "Start letters for someone"),
    h("div", { style: "display:grid;gap:12px;margin-top:12px" },
      p("Everyone else here gets an invite to write. The person it's for learns that letters are coming, but not who's writing until they open."),
      field("Who for", pick), field("What to write", prompt), field("Opens on", opens, "At 9 am that day. Writing closes an hour before."),
      err,
      action("Start letters", async () => {
        const open = new Date(`${opens.value}T09:00`).getTime();
        if (!(open > now() + 3 * HOUR)) throw new Error("Pick a day after today.");
        const made = await m.startLetters({
          for: pick.value, name: `Letters for ${pick.value}`, prompt: prompt.value.trim(), handle: m.handle,
          joinBy: Math.min(open - 2 * HOUR, now() + 2 * DAY), sealBy: open - HOUR, opensAt: open,
        });
        adopt(made.member);
        rememberInvite(made.member.cid, { code: made.code, circleKey: made.circleKey, honoreeCode: null });
        toast(`Letters for ${pick.value} started.`);
        location.hash = `#/circle/${made.member.cid}`;
      }, { errEl: err })));
  return fold("gift", "Letters for someone here", p("For a birthday, a farewell, or just because."), det);
}

function birthdayBox(m: Member) {
  const err = h("p", { class: "err", role: "alert" });
  const inp = h("input", { class: "in", type: "date" }) as HTMLInputElement;
  return fold("gift", "Your birthday",
    p("Share the day (not the year) with this circle, so they can start letters for you. Only people in the circle can read it."),
    h("div", { class: "row" }, field("Birthday", inp),
      action("Share", async () => {
        if (!inp.value) throw new Error("Pick the day.");
        const [, mo, da] = inp.value.split("-").map(Number);
        await m.setBirthday({ day: da, month: mo });
        toast("Birthday shared with the circle.");
      }, { class: "alt sm", errEl: err }),
      action("Take it down", async () => { await m.setBirthday(null); toast("Taken down."); }, { class: "plain sm", errEl: err })),
    err);
}

function leaveBox(m: Member, v: CircleView, o: Opts) {
  const promised = BigInt(v.promiseAmount) > 0n;
  const err = h("p", { class: "err", role: "alert" });
  if (isHost(m, v))
    return fold("back", "Cancel the circle", p(`Before sign-ups close you can call it off.${promised ? " Every promise comes back by itself." : ""}`), err,
      action("Cancel the circle", async () => {
        if (!confirm(`Cancel ${v.name}? ${promised ? "Everyone's promise comes back, and it" : "It"} can't be started again.`)) return;
        await m.cancel(); toast("Cancelled."); await o.again();
      }, { class: "plain sm", errEl: err }));
  return fold("back", "Leave", p(`You can leave until sign-ups close.${v.promise && BigInt(v.promise.amount) > 0n ? " Your promise comes back by itself." : ""}`), err,
    action("Leave this circle", async () => {
      if (!confirm(`Leave ${v.name}?`)) return;
      await m.leave(); toast("You left."); await o.again();
    }, { class: "plain sm", errEl: err }));
}

