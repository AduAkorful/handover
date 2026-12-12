// Below the ring: who's in and how the circle is set up, how the secret is kept, and the extras
// (promise, chip in, commission, backups, makers on call, shelf, notes, pot, run again, letters,
// birthdays, leave or cancel).
import { Buyer, type CircleView, type HatCheck, KEYS, type Member } from "../../../../packages/client/src/index.ts";
import { adopt, honoreeOf, inCircle, isHost, LABELS, me, myMaker, pieceWord } from "../circles.ts";
import { action, avatar, ckb, dayTime, field, h, icon, message, parseCkb, plural, short, toast } from "../dom.ts";
import { unpack } from "../envelope.ts";
import { api, now, payer, store, toHandle } from "../env.ts";
import { pieceBody, sealForm } from "./pieces.ts";
import { rememberInvite } from "./start.ts";
import { rememberBackup } from "./studio.ts";

const HOUR = 3600_000, DAY = 24 * HOUR;
/** Chip in only when the opening is at most 9.5 days away: a pledge is held until then. */
const CHIP_IN_SPAN = 9.5 * DAY;
const EXPLORER_TX = "https://testnet.explorer.nervos.org/transaction/";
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
      avatar(x.handle, true), x.handle,
      x.id === m.memberId ? h("span", { class: "muted" }, "(you)") : null,
      x.id === v.hostMemberId ? h("span", { class: "muted" }, "· host") : null,
      x.state === "PENDING" ? h("span", { class: "muted" }, "· promise not set aside yet") : null,
      x.role === "honoree" ? h("span", { class: "muted" }, `· ${m.role === "honoree" ? "the letters are for you" : "for them"}`) : null,
      showSeal && x.role === "member" && x.sealed ? h("span", { class: "tick", title: "Sealed", "aria-label": "sealed" }, icon("check")) : null))),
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
      ...(promise > 0n || s.miss !== "none" ? row("If someone misses", LABELS.miss[s.miss]) : []),
      ...(s.record ? row("People with a record", `${s.record.min}+ pieces on time put down ${s.record.share === "half" ? "half" : "nothing"}`) : []),
      ...row("Names", LABELS.names[s.names])),
    secretBox(m, v));
}

function secretBox(m: Member, v: CircleView) {
  const letters = v.settings.who === "one";
  const out = h("div", { class: "box" }, h("h3", null, "How the secret is kept"));
  if (letters) {
    out.append(h("p", { class: "small muted", style: "margin:0" }, "Letters are sealed on each writer's phone to ", h("b", null, honoreeOf(v)), " and to a key we only release at the opening. Letters have no draw, so nothing goes on chain."));
    return out;
  }
  out.append(h("p", { class: "small muted", style: "margin:0" }, `${v.locked ? "Every phone shuffled the hat in turn and agreed" : "Every phone shuffles the hat in turn and agrees"} on the result before it's locked. The locked hat's record is written to CKB testnet, so anyone can check it never changed.`));
  if (!v.locked) return out;
  const res = h("div", { style: "display:grid;gap:6px" });
  const show = (r: HatCheck | string) => {
    if (typeof r === "string") { res.replaceChildren(h("p", { class: "err" }, r)); return; }
    const ok = (b: boolean, t: string) => h("div", { class: "row small" }, b ? icon("check") : h("span", { class: "err" }, "✕"), t);
    res.replaceChildren(
      ok(r.finalListMatches, "The hat locked is the one your phone agreed to"),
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

