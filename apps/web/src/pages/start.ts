// Start a circle: pick a template, set it up with a live ring and a plain summary, then
// invite. Dates follow §2.3: a promise is held for at most about 9 days, a loop's sealing
// closes an hour or more after sign-ups, and a backup maker needs a day before the opening.
import { type CircleSettingsView, type CircleView, Member } from "../../../../packages/client/src/index.ts";
import { adopt, LABELS, LATER_TEMPLATES, memberFor, promiseLater, template, TEMPLATES, type TemplateId } from "../circles.ts";
import { choices, ckb, dayTime, field, h, icon, message, parseCkb } from "../dom.ts";
import { api, appAddress, HANDLE, memberOpts, myName, now, payer, setMyName, store, toHandle } from "../env.ts";
import type { Page } from "../main.ts";
import { places } from "../letters.ts";
import { faceNow, faceOf, picturePicker } from "../pictures.ts";
import { cardPicture, liveRing, type RingSpec } from "../ring.ts";
import { type Share, shareBlock } from "../share.ts";

const HOUR = 3600_000, DAY = 24 * HOUR;
/** A promise is held from joining until sealing closes, plus margins: about 9 days at most. */
const PROMISE_SPAN = 9 * DAY;
/** §4.10.6: the default number of pieces made on time that counts as a record. */
const RECORD_PIECES = 3, RECORD_MIN = 2, RECORD_MAX = 50;

export const start: Page = async ([tpl], ctx) => {
  if (!tpl) return picker();
  return setup(tpl as TemplateId, ctx);
};

function picker(): Node[] {
  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "What are you starting?"), h("p", null, "Pick the closest one. You can change every setting next."))),
    templateTiles(),
    h("div", { class: "sech" }, h("h2", null, "Coming later")),
    h("div", { class: "tgrid" }, LATER_TEMPLATES.map((t) => h("div", { class: "card tc later" },
      h("div", { class: "mini" }, cardPicture(t.id, { who: "loop", names: ["ama", "mika", "juno"] }, 230, 120)), h("h3", null, t.name), h("p", { class: "small muted" }, t.line)))),
  ];
}

const SAMPLE = ["ama", "juno", "mika", "kofi", "wren"];
export function templateTiles() {
  return h("div", { class: "tgrid" }, TEMPLATES.map((t) => h("a", { class: "card tc", href: `#/new/${t.id}` },
    h("div", { class: "mini" }, cardPicture(t.id, { who: t.settings.who, names: t.id === "own" ? ["kofi"] : t.settings.who === "one" ? SAMPLE : SAMPLE.slice(0, t.id === "exchange" ? 4 : 3) }, 230, 120)),
    h("h3", null, t.name), h("p", { class: "small muted" }, t.line))));
}

const at = (daysAhead: number, hour: number) => {
  const d = new Date(now());
  d.setDate(d.getDate() + daysAhead);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
};
const toLocal = (ms: number) => {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocal = (s: string) => new Date(s).getTime();

function setup(id: TemplateId, ctx: Parameters<Page>[1]): Node[] {
  const t = template(id);
  const d = {
    name: "", honoree: "", prompt: "", card: "", you: myName(),
    ...structuredClone(t.settings),
    promise: String(t.promise), custom: "", recordShare: "off" as "off" | "half" | "none", recordMin: String(RECORD_PIECES),
    joinBy: at(1, 20), sealBy: at(t.settings.who === "loop" ? 4 : 3, 18), opensAt: at(t.settings.who === "loop" ? 5 : 3, 20),
  };
  const err = h("p", { class: "err", role: "alert" });
  const sum = h("div", { class: "stack" });
  let moreOpen = t.id === "own";
  const stage = h("div", { class: "stage" });
  const ring = liveRing(stage, preview());
  ctx.cleanup(() => ring.dispose());
  const body = h("div", { class: "card pad" });

  function preview(): RingSpec {
    const you = toHandle(d.you), names = [you || "you", ...["ama", "kofi", "mika", "juno", "esi", "wren", "dami", "lua"].filter((x) => x !== you && x !== toHandle(d.honoree)).slice(0, 6)];
    return d.who === "one"
      ? { shape: "one", seats: names.map((n, i) => ({ name: n, you: i === 0, sealed: i % 2 === 1 })), lines: "faint", rim: `Opens ${dayTime(d.opensAt)}`, hub: toHandle(d.honoree) || "?", label: "Preview: everyone makes for one person" }
      : { shape: "loop", seats: names.map((n, i) => ({ name: n, you: i === 0, sealed: i % 2 === 1 })), lines: "all", shut: true, center: { big: String(names.length), small: "people" }, rim: `Opens ${dayTime(d.opensAt)}`, label: "Preview: each makes for the next in a hidden loop" };
  }

  const promiseShannons = () => {
    if (d.promise === "custom") {
      const v = d.custom.trim() ? parseCkb(d.custom) : 0n;
      if (v <= 0n) throw new Error("Enter the promise in CKB, or pick None.");
      return v;
    }
    return BigInt(d.promise) * 100_000_000n;
  };

  function summary() {
    const s: [string, string][] = [];
    s.push(d.who === "loop" ? ["ring", "Each person makes something for the next in a hidden loop. Nobody, including us, can see the loop."] : ["ring", `Everyone makes something for ${toHandle(d.honoree) || "one person"}.`]);
    s.push(["brush", d.ask === "card" ? "Makers work from the request card of the person they drew." : "Everyone works from your prompt."]);
    let p = 0n;
    try { p = promiseShannons(); } catch { /* shown as an error on create */ }
    if (p > 0n) s.push(["coin", `${ckb(p)} each as a promise. It comes back by itself when sealing closes, if theirs is sealed.${d.recordShare !== "off" ? ` People who've made ${d.recordMin.trim() || "?"} or more pieces on time put down ${d.recordShare === "half" ? "half" : "nothing"}.` : ""} ${{ backup: "If someone misses, it pays a backup maker, so their person still gets something.", pot: "If someone misses, it goes to the group pot.", none: "" }[d.miss]}`]);
    else if (d.miss === "backup") s.push(["gift", "If someone misses, anyone in the circle can step in and make one, as a kindness."]);
    s.push(["lock", d.names === "never" ? "Names are never shown." : "Names are shown when it opens."]);
    const when = (l: string, ms: number) => h("li", null, h("b", null, l), h("span", null, Number.isNaN(ms) ? "Pick a date" : dayTime(ms)));
    sum.replaceChildren(
      h("ol", { class: "dates" }, when("Sign-ups close", d.joinBy), when("Sealing closes", d.sealBy), when("Everything opens", d.opensAt)),
      h("ul", { class: "points" }, s.map(([i, t]) => h("li", null, icon(i), h("span", null, t)))));
  }

  function problems(): string | null {
    const t0 = now();
    if (!HANDLE.test(toHandle(d.you))) return "Add the name you go by in circles (2 to 24 letters, numbers or _).";
    if (d.who === "one" && !HANDLE.test(toHandle(d.honoree))) return "Add who the letters are for (2 to 24 letters, numbers or _).";
    if (d.who === "one" && toHandle(d.honoree) === toHandle(d.you)) return "You can't start letters for yourself.";
    if (d.ask === "host" && !d.prompt.trim()) return "Add the prompt everyone will work from.";
    if (Number.isNaN(d.joinBy) || Number.isNaN(d.sealBy) || Number.isNaN(d.opensAt)) return "Pick all three dates.";
    if (d.joinBy <= t0 + 2 * 60_000) return "Sign-ups need to stay open a little while.";
    if (d.who === "loop" && d.sealBy < d.joinBy + HOUR) return "Sealing needs to close at least an hour after sign-ups, so there's time to make something.";
    if (d.who === "one" && d.sealBy < d.joinBy) return "Sealing can't close before sign-ups do.";
    const gap = d.miss === "backup" ? DAY : HOUR;
    if (d.opensAt < d.sealBy + gap) return d.miss === "backup" ? "Open at least a day after sealing closes, so someone has time to step in." : "Open at least an hour after sealing closes.";
    let p: bigint;
    try { p = promiseShannons(); } catch (e) { return message(e); }
    if (p > 0n && d.miss === "none") return "With a promise, choose what happens to it if someone misses.";
    if (p > 0n && d.sealBy - t0 > PROMISE_SPAN) return "A promise can be held for about 9 days, so with one, sealing must close within 9 days from now.";
    const min = Number(d.recordMin);
    if (p > 0n && d.recordShare !== "off" && !(Number.isInteger(min) && min >= RECORD_MIN && min <= RECORD_MAX)) return `Under People with a record, pick a number of pieces from ${RECORD_MIN} to ${RECORD_MAX}.`;
    return null;
  }

  const picture = h("div", { class: "field" }, h("span", null, "Your picture ", h("span", { class: "muted", style: "font-weight:400" }, "(optional)")), picturePicker(() => toHandle(d.you), () => {}), h("small", null, "Only people in your circles can see it."));

  function paint() {
    const isOne = d.who === "one";
    const noPromise = d.promise === "0";
    if (isOne) d.ask = "host";
    if (noPromise) { d.miss = isOne ? "none" : d.miss === "pot" ? "backup" : d.miss; d.recordShare = "off"; }
    else if (isOne && d.miss === "backup") d.miss = "pot";
    else if (d.miss === "none") d.miss = isOne ? "pot" : "backup";
    const date = (label: string, key: "joinBy" | "sealBy" | "opensAt", help?: string) => {
      const inp = h("input", { class: "in", type: "datetime-local", value: toLocal(d[key]), oninput: (e: Event) => { d[key] = fromLocal((e.target as HTMLInputElement).value); refresh(); } });
      return field(label, inp, help);
    };
    const text = (label: string, key: "name" | "honoree" | "prompt" | "card" | "you", ph: string, area = false, help?: string) =>
      field(label, h(area ? "textarea" : "input", { class: "in", value: d[key], placeholder: ph, style: area ? "min-height:90px" : null, oninput: (e: Event) => { d[key] = (e.target as HTMLInputElement).value; refresh(key === "honoree" || key === "you"); } }), help);
    const who = h("div", { class: "srow" }, h("h3", null, "Who makes for whom"),
      choices("Who makes for whom", [{ v: "loop", l: LABELS.who.loop }, { v: "one", l: LABELS.who.one }], d.who, (v) => { d.who = v as any; paint(); }));
    const asked = h("div", { class: "srow" }, h("h3", null, "What's asked"),
      choices("What's asked", [{ v: "card", l: LABELS.ask.card }, { v: "host", l: LABELS.ask.host }], d.ask, (v) => { d.ask = v as any; paint(); }));
    body.replaceChildren(...[
      d.you && myName() ? null : h("div", { class: "srow" }, text("Your name in circles", "you", "e.g. kofi", false, "Lowercase letters, numbers and _. People in your circles see it."), picture),
      h("div", { class: "srow" }, text("Name", "name", t.placeholder)),
      isOne ? h("div", { class: "srow" }, text("Who is it for?", "honoree", "Their name in circles, e.g. dami", false, "They get their own link and can't see who's writing until it opens.")) : null,
      d.ask === "host" ? h("div", { class: "srow" }, text(isOne ? "What should people write?" : "Your prompt", "prompt", isOne ? "A memory, a thank-you or advice for what's next" : "What should everyone make?", true)) : null,
      t.id === "own" ? who : null,
      isOne || t.id !== "own" ? null : asked,
      d.ask === "card" && !isOne ? h("div", { class: "srow" }, text("Your own request card", "card", "What you'd love, what to avoid, formats you like", true, "Only the person who draws you sees it.")) : null,
      h("div", { class: "srow" }, h("h3", null, "Dates"),
        h("div", { class: "when" }, date("Sign-ups close", "joinBy"), date("Sealing closes", "sealBy"), date("Everything opens", "opensAt"))),
      h("div", { class: "srow" }, h("h3", null, "Promise"),
        choices("Promise", [{ v: "0", l: "None" }, { v: "10", l: "10 CKB" }, { v: "20", l: "20 CKB" }, { v: "50", l: "50 CKB" }, { v: "custom", l: "Other" }], d.promise, (v) => { d.promise = v; paint(); }),
        d.promise === "custom" ? field("Amount in CKB", h("input", { class: "in", inputmode: "decimal", value: d.custom, placeholder: "e.g. 15", oninput: (e: Event) => { d.custom = (e.target as HTMLInputElement).value; refresh(); } })) : null,
        h("p", { class: "note" }, icon("coin"), h("span", null, "Refundable. It comes back by itself when sealing closes, if theirs is sealed."))),
      h("details", { class: "moreset", open: moreOpen, ontoggle: (e: Event) => { moreOpen = (e.target as HTMLDetailsElement).open; } },
        h("summary", null, h("b", null, "More settings"), h("span", { class: "small muted" }, "What people can seal, missed pieces, names")),
        t.id === "own" ? null : who,
        isOne || t.id === "own" ? null : asked,
        h("div", { class: "srow" }, h("h3", null, "What people can seal"), sealPicker()),
        h("div", { class: "srow" }, h("h3", null, "If someone misses"),
          choices("If someone misses", noPromise ? [...(isOne ? [] : [{ v: "backup" as const, l: LABELS.stepIn }]), { v: "none" as const, l: LABELS.miss.none }] : [
            ...(isOne ? [] : [{ v: "backup" as const, l: LABELS.miss.backup }]), { v: "pot" as const, l: "Promise goes to the group pot" },
          ], d.miss, (v) => { d.miss = v as any; refresh(); }),
          noPromise ? h("p", { class: "small muted" }, isOne ? "Add a promise to send it to a group pot." : "Without a promise, stepping in is a kindness. Add a promise to pay a backup maker or a group pot.") : null),
        noPromise ? null : h("div", { class: "srow" }, h("h3", null, "People with a record"),
          choices("People with a record", [
            { v: "off", l: "Same for everyone" }, { v: "half", l: "They put down half" }, { v: "none", l: "They put down nothing" },
          ], d.recordShare, (v) => { d.recordShare = v; paint(); }),
          d.recordShare === "off" ? null : field("Pieces on time that count as a record", h("input", {
            class: "in", type: "number", min: String(RECORD_MIN), max: String(RECORD_MAX), value: d.recordMin, style: "max-width:140px",
            oninput: (e: Event) => { d.recordMin = (e.target as HTMLInputElement).value; refresh(); },
          }), `From ${RECORD_MIN} to ${RECORD_MAX}. Only circles with a promise and at least 4 people count, and not ones they hosted.`),
          h("p", { class: "small muted" }, "A record is the pieces someone has finished on time in other circles. You only see how many people joined with one.")),
        h("div", { class: "srow" }, h("h3", null, "Names"),
          choices("Names", [{ v: "reveal", l: LABELS.names.reveal }, { v: "never", l: LABELS.names.never }], d.names, (v) => { d.names = v as any; refresh(); })),
        h("p", { class: "small muted" }, "Coming later: secret askers, question decks, voice notes, opening one a day, and missed promises to charity.")),
    ].filter((x): x is HTMLElement => x !== null));
    refresh(true);
  }

  function sealPicker() {
    const g = h("div", { class: "seg", role: "group", "aria-label": "What people can seal" });
    const all: ["write" | "file" | "link", string][] = [["write", "Writing"], ["file", "Picture or file (up to 10 MB)"], ["link", "Link"]];
    const draw = () => g.replaceChildren(...all.map(([v, l]) => h("button", {
      type: "button", class: "opt", "aria-pressed": String(d.seal.includes(v)),
      onclick: () => { if (d.seal.includes(v)) { if (d.seal.length > 1) d.seal = d.seal.filter((x) => x !== v); } else d.seal = [...d.seal, v]; draw(); },
    }, l)));
    draw();
    return g;
  }

  function refresh(ringToo = false) {
    summary();
    err.textContent = "";
    if (ringToo) ring.update(preview());
  }

  const create = h("button", { class: "btn full", type: "button" }, "Create circle") as HTMLButtonElement;
  create.addEventListener("click", async () => {
    const problem = problems();
    if (problem) {
      if (/misses|a record/.test(problem) && !moreOpen) { moreOpen = true; paint(); }
      err.textContent = problem;
      return;
    }
    create.disabled = true;
    create.textContent = "Creating, and setting aside your promise…";
    try {
      const handle = toHandle(d.you);
      setMyName(handle);
      const settings: CircleSettingsView = {
        who: d.who, ask: d.ask, seal: d.seal, miss: d.miss, names: d.names,
        ...(d.ask === "host" ? { prompt: d.prompt.trim() } : {}),
        ...(d.recordShare !== "off" && d.promise !== "0" ? { record: { min: Number(d.recordMin), share: d.recordShare } } : {}),
      };
      const made = await Member.create(api, store, payer(), {
        name: d.name.trim() || (d.who === "one" ? `Letters for ${toHandle(d.honoree)}` : t.placeholder), template: t.id, settings,
        promiseShannons: promiseShannons(), joinBy: d.joinBy, sealBy: d.sealBy, opensAt: d.opensAt, handle,
        ...(d.who === "one" ? { honoree: toHandle(d.honoree) } : {}), ...(d.ask === "card" ? { card: d.card } : {}),
      }, memberOpts());
      adopt(made.member);
      rememberInvite(made.member.cid, { code: made.code, circleKey: made.circleKey, honoreeCode: made.honoreeCode ?? null });
      location.hash = made.member.unpaid ? promiseLater(made.member, "Your circle is made") : `#/new/invite/${made.member.cid}`;
    } catch (e) {
      err.textContent = message(e);
      create.disabled = false;
      create.textContent = "Create circle";
    }
  });

  paint();
  return [
    h("a", { class: "back", href: "#/new" }, icon("back"), "Templates"),
    h("div", { class: "page-head", style: "margin-top:4px" }, h("h1", null, t.id === "own" ? "Set up your circle" : `Set up your ${t.name.toLowerCase()}`)),
    h("div", { class: "setup" }, body, h("aside", { class: "card spv", "aria-label": "Preview" }, stage, sum), h("div", { class: "create" }, err, create)),
  ];
}

// ---------- invite ----------

export interface InviteLinks { code: string; circleKey: string; honoreeCode: string | null }
const INVITE_KEY = (cid: string) => `handover.invite.${cid}`;
export const rememberInvite = (cid: string, i: InviteLinks) => localStorage.setItem(INVITE_KEY(cid), JSON.stringify(i));
export const savedInvite = (cid: string): InviteLinks | null => JSON.parse(localStorage.getItem(INVITE_KEY(cid)) ?? "null");
export const inviteLink = (code: string, key: string) => `${appAddress()}#/c/${code}/${key}`;
export const honoreeLink = (code: string, honoreeCode: string) => `${appAddress()}#/c/${code}/for/${honoreeCode}`;

/** The invitations to send. The circle key rides in the part of the address browsers never send to us. */
export function inviteBlock(i: InviteLinks, v: CircleView) {
  const who = v.settings.who === "one" ? v.settings.honoree : undefined;
  const join = `Join by ${dayTime(v.joinBy)}`;
  const list: Share[] = [{
    link: inviteLink(i.code, i.circleKey), tab: "The writers", title: v.name,
    top: who ? `Write to ${who}` : "You're invited to", detail: join,
    text: who ? `We're writing to ${who}: ${v.name}. ${join}. Keep it between us: they won't see who's writing until it opens.` : `You're invited to ${v.name}. ${join}.`,
    note: who ? `For everyone except ${who}.` : "People join from their browser, with nothing to install.",
  }];
  if (who && i.honoreeCode) list.push({
    link: honoreeLink(i.code, i.honoreeCode), tab: `Only ${who}`, title: v.name,
    top: "Sealed for you", detail: `They open ${dayTime(v.opensAt)}`,
    text: `${who}, people are writing to you. ${join}, and the letters open together ${dayTime(v.opensAt)}.`,
    note: `Send this one only to ${who}. It lets them open the letters on the day, and doesn't show who's writing before then.`,
  });
  return shareBlock(list);
}

export const invitePage: Page = async ([cid]) => {
  const i = savedInvite(cid);
  const m = await memberFor(cid), v = await m.view();
  if (!i) throw new Error("This device doesn't have the invite link for that circle.");
  const stage = h("div", { class: "stage" });
  const people = v.members.filter((x) => x.role === "member");
  const seats = () => places(people.map((x) => ({ name: x.handle, face: faceNow(m, x), you: x.id === m.memberId })));
  queueMicrotask(() => {
    const spec: RingSpec = v.settings.who === "one"
      ? { shape: "one", seats: seats(), lines: "faint", rim: `Opens ${dayTime(v.opensAt)}`, hub: v.settings.honoree ?? "", label: "The circle so far" }
      : { shape: "loop", seats: seats(), lines: "none", rim: `Opens ${dayTime(v.opensAt)}`, center: { big: String(people.length), small: "in so far" }, label: "The circle so far" };
    const ring = liveRing(stage, spec);
    // Pictures come in a moment later.
    void Promise.all(people.map((x) => faceOf(m, x))).then(() => ring.update({ ...spec, seats: seats() }));
  });
  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Invite your people"), h("p", null, `${v.name} is ready. Send the invite to your group chat, or let people scan the code. Sign-ups close ${dayTime(v.joinBy)}.`))),
    h("div", { class: "cgrid" }, stage, h("div", { class: "card panel" },
      h("h2", null, "Send the invite"),
      inviteBlock(i, v),
      h("a", { class: "btn alt", href: `#/circle/${cid}` }, "Open the circle"))),
  ];
};
