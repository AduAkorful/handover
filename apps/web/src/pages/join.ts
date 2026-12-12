// Join from an invite link: what this circle is, what you'd put down (less with a record), your
// name and request card, then join. The honoree of a letters circle joins with their own link.
import { type CircleSettingsView, Member, type PublicCircleView } from "../../../../packages/client/src/index.ts";
import { adopt, LABELS, myCids, myRecord, template } from "../circles.ts";
import { ckb, dayTime, field, h, icon, message, plural, toast } from "../dom.ts";
import { api, HANDLE, memberOpts, myName, payer, setMyName, store, toHandle } from "../env.ts";
import type { Page } from "../main.ts";
import { places } from "../letters.ts";
import { liveRing, type Seat } from "../ring.ts";

export const join: Page = async ([code, circleKey, honoreeCode], ctx) => {
  const pub = await api.circles.byCode(code).catch(() => {
    throw new Error("We can't find that circle. Check the link, or ask whoever sent it for a new one.");
  });
  if ((await myCids()).includes(pub.cid)) {
    location.replace(`#/circle/${pub.cid}`);
    return [];
  }
  const honoree = !!honoreeCode;
  if (!honoree && !circleKey) throw new Error("This link is missing its last part. Ask for the whole link: it's what lets you open the circle's pieces.");
  if (pub.state !== "OPEN") return closed(pub);

  const s = pub.settings;
  const promise = honoree ? 0n : BigInt(pub.promiseAmount);
  const err = h("p", { class: "err", role: "alert" });
  const f = { you: myName() || (honoree ? s.honoree ?? "" : ""), card: "" };
  const record = promise > 0n && s.record ? await myRecord() : [];
  const counted = new Set(record.map((m) => m.cid)).size;
  const share = s.record && counted >= s.record.min ? (s.record.share === "half" ? 2n : 0n) : 1n;
  const toPay = share === 1n ? promise : share === 2n ? promise / 2n : 0n;

  const nameField = honoree
    ? null
    : field("Your name in circles", h("input", {
      class: "in", value: f.you, placeholder: "e.g. kofi", autocomplete: "nickname",
      oninput: (e: Event) => { f.you = (e.target as HTMLInputElement).value; },
    }), "Lowercase letters, numbers and _. Everyone in the circle sees it.");
  const cardField = !honoree && s.who === "loop" && s.ask === "card"
    ? field("Your request card", h("textarea", {
      class: "in", placeholder: "What you'd love, what to avoid, formats you like", style: "min-height:110px",
      oninput: (e: Event) => { f.card = (e.target as HTMLTextAreaElement).value; },
    }), "Only the person who draws you sees it. You can change it until sign-ups close.")
    : null;

  const btn = h("button", { class: "btn full", type: "button" },
    honoree ? "Join to open them on the day" : toPay > 0n ? `Join and put down ${ckb(toPay)}` : "Join") as HTMLButtonElement;
  btn.addEventListener("click", async () => {
    const handle = honoree ? s.honoree ?? "" : toHandle(f.you);
    if (!HANDLE.test(handle)) { err.textContent = "Add the name you go by in circles (2 to 24 letters, numbers or _)."; return; }
    if (!honoree && s.who === "one" && handle === s.honoree) { err.textContent = `That name is kept for ${s.honoree}. Pick another.`; return; }
    btn.disabled = true;
    btn.textContent = toPay > 0n ? "Joining, and setting aside your promise…" : "Joining…";
    err.textContent = "";
    try {
      const m = await Member.join(api, store, payer(), {
        code, circleKey: (circleKey || null) as `0x${string}` | null, handle,
        ...(cardField ? { card: f.card } : {}), ...(honoree ? { honoreeCode } : {}), ...(record.length ? { record } : {}),
      }, memberOpts());
      if (!honoree) setMyName(handle);
      adopt(m);
      toast(m.joined && m.joined.share < 1 ? `You're in. Your record lowered your promise.` : "You're in.");
      location.hash = `#/circle/${m.cid}`;
    } catch (e) {
      err.textContent = message(e);
      btn.disabled = false;
      btn.textContent = "Try again";
    }
  });

  const stage = h("div", { class: "stage" });
  const seats: Seat[] = [...Array.from({ length: pub.members }, () => ({ hidden: true })), { empty: true }];
  queueMicrotask(() => {
    const r = liveRing(stage, s.who === "one"
      ? { shape: "one", seats: places(seats.filter((x) => !x.empty)), lines: "faint", rim: `Opens ${dayTime(pub.opensAt)}`, hub: s.honoree ?? "", label: honoree ? "Everyone writing to you" : `Everyone writing to ${s.honoree}` }
      : { shape: "loop", seats: places(seats.filter((x) => !x.empty)), lines: "none", rim: `Opens ${dayTime(pub.opensAt)}`, center: { big: String(pub.members), small: "in so far" }, label: `${plural(pub.members, "person")} in. A seat is open for you.` });
    ctx.cleanup(() => r.dispose());
  });
  const word = s.who === "one" ? "letter" : pub.template === "feedback" ? "review" : "piece";
  return [
    h("div", { class: "page-head" }, h("div", null,
      h("span", { class: "chip" }, template(pub.template).name),
      h("h1", null, honoree ? `People are writing to you` : pub.name),
      h("p", null, honoree
        ? `${pub.host} started ${pub.name}. Everyone's letters open for you together on ${dayTime(pub.opensAt)}. You won't see who's writing, or what, before then.`
        : `${pub.host} invited you. ${plural(pub.members, "person")} in so far. Sign-ups close ${dayTime(pub.joinBy)}.`))),
    h("div", { class: "cgrid" },
      stage,
      h("div", { class: "card panel" },
        honoree ? null : h("h2", null, "How it works"),
        honoree ? null : rules(pub, s, word),
        promise > 0n ? promiseNote(promise, toPay, s, counted) : null,
        nameField, cardField, err, btn,
        h("p", { class: "small muted" }, "Everything you make is sealed on your device. Nobody can peek, not even us."))),
  ];
};

function rules(pub: PublicCircleView, s: CircleSettingsView, word: string) {
  const li = (ic: string, ...t: (string | Node)[]) => h("li", { class: "li", style: "flex-wrap:nowrap;align-items:flex-start" }, icon(ic), h("span", null, ...t));
  return h("ul", { class: "list" },
    li("ring", s.who === "loop" ? `You'll draw one person and make a ${word} for them. Someone else draws you. Nobody sees the loop.` : `Everyone writes to ${s.honoree}.`),
    s.ask === "host" && s.prompt ? li("brush", "The prompt: ", h("i", null, s.prompt)) : li("brush", "You'll work from your person's request card."),
    li("lock", `Seal it by ${dayTime(pub.sealBy)}: `, s.seal.map((x) => LABELS.seal[x].toLowerCase()).join(", "), "."),
    li("gift", `Everything opens together ${dayTime(pub.opensAt)}. ${s.names === "never" ? "Names are never shown." : "Names are shown then."}`));
}

function promiseNote(full: bigint, toPay: bigint, s: CircleSettingsView, counted: number) {
  const miss = s.miss === "backup" ? "it pays a backup maker, so your person still gets something" : "it goes to the group pot";
  const rec = s.record
    ? toPay < full
      ? `You've finished ${plural(counted, "circle")} on time, so you put down ${toPay ? "half" : "nothing"}.`
      : `Anyone who's finished ${s.record.min} circles on time puts down ${s.record.share === "half" ? "half" : "nothing"}.${counted ? ` You have ${counted} so far.` : ""}`
    : null;
  return h("div", { class: "note" }, icon("coin"), h("span", null,
    h("b", null, toPay > 0n ? `${ckb(toPay)} promise. ` : "No promise for you. "),
    toPay > 0n ? `It comes back by itself when sealing closes, if yours is sealed. If it isn't, ${miss}.` : "",
    rec ? h("span", { style: "display:block;margin-top:6px" }, rec) : null));
}

function closed(pub: PublicCircleView): Node[] {
  return [
    h("div", { class: "page-head" }, h("div", null,
      h("span", { class: "chip" }, template(pub.template).name),
      h("h1", null, pub.name),
      h("p", null, pub.state === "CANCELLED" ? "This circle was cancelled. Every promise came back." : "Sign-ups for this circle have closed. Ask the host to run it again, and you can join the next round."))),
    h("a", { class: "btn alt", href: "#/" }, "Your circles"),
  ];
}
