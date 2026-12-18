// Your circles: the next thing waiting on you, invitations (letters started from a circle,
// next rounds, birthdays coming up), every circle with its ring, and templates to start from.
import type { CircleView, Member } from "../../../../packages/client/src/index.ts";
import {
  forget, isGone, lastError, lastView, memberFor, myCids, nextStep, onChange, status, template, writersOf,
  honoreeOf,
} from "../circles.ts";
import { day, h, icon, plural } from "../dom.ts";
import { api } from "../env.ts";
import type { Page } from "../main.ts";
import { cardPicture, liveRing } from "../ring.ts";
import { templateTiles } from "./start.ts";

/** The invitations last shown, kept up while they're read again. */
let lastInvites: Node[] = [];

interface Loaded { cid: string; m: Member | null; v: CircleView | null }

export const home: Page = async (_, ctx) => {
  ctx.cleanup(onChange(() => ctx.refresh()));
  const cids = await myCids();
  const loaded: Loaded[] = await Promise.all(cids.map(async (cid) => {
    try {
      const m = await memberFor(cid);
      return { cid, m, v: lastView(cid) ?? (await m.view()) };
    } catch {
      return { cid, m: null, v: null };
    }
  }));

  if (!cids.length) return welcome(ctx);

  const live = loaded.filter((x): x is Loaded & { m: Member; v: CircleView } => !!x.m && !!x.v);
  const steps = live.map((x) => ({ ...x, step: nextStep(x.m, x.v) })).filter((x) => x.step);
  const top = steps[0];
  const rest = loaded.filter((x) => x.cid !== top?.cid); // the one on top isn't shown twice
  // Reading every circle's invitations takes a moment, so the page doesn't wait for them.
  const invites = h("div", { style: "display:contents" }, ...lastInvites);
  void invitations(live).then((got) => { lastInvites = got; invites.replaceChildren(...got); }).catch((e) => console.error(e));

  return [
    h("div", { class: "page-head" }, h("h1", null, "Your circles"), h("a", { class: "btn", href: "#/new" }, icon("plus"), "Start a circle")),
    top ? h("div", { class: "card next" },
      h("div", { class: "mini" }, miniFor(top.v, 200, 200)),
      h("div", null,
        h("span", { class: "chip" }, template(top.v.template).name),
        h("h2", null, top.step!.title),
        h("p", { class: "muted" }, `${top.v.name}. ${top.step!.detail}.`),
        top.v.state === "OPENED" ? null : h("p", { class: "small muted", style: "margin-top:6px" }, `Opens ${day(top.v.opensAt)}`),
        h("div", { class: "row", style: "margin-top:16px" },
          h("a", { class: "btn", href: `#/circle/${top.cid}` }, "Open circle"),
          steps.length > 1 ? h("span", { class: "small muted" }, `${plural(steps.length - 1, "more thing")} waiting below`) : null),
      )) : null,
    invites,
    rest.length ? h("div", { class: "grid" }, rest.map(card)) : null,
    h("div", { class: "sech" }, h("h2", null, "Start something new")),
    templateTiles(),
  ];

  function card(x: Loaded) {
    if (!x.m || !x.v) {
      const err = isGone(x.cid) ? "This circle isn't on this server any more." : lastError(x.cid) ?? "Can't reach this circle right now.";
      return h("div", { class: "card cc" },
        h("div", { class: "mini" }),
        h("h3", null, "A circle on this device"),
        h("p", { class: "small muted" }, err),
        isGone(x.cid) ? h("button", { class: "btn alt sm", type: "button", onclick: async () => { await forget(x.cid); ctx.refresh(); } }, "Remove it from this device") : null);
    }
    const v = x.v, step = nextStep(x.m, v);
    return h("a", { class: "card cc", href: `#/circle/${x.cid}` },
      h("div", { class: "mini" }, miniFor(v, 240, 150)),
      h("div", null, h("h3", null, v.name), h("p", { class: "small muted", style: "margin-top:4px" }, template(v.template).name, x.m.role === "honoree" ? " · for you" : "")),
      step ? h("span", { class: "chip gold" }, step.title) : null,
      h("div", { class: "st" }, h("span", null, status(v)), h("span", { class: "nowrap" }, v.state === "OPENED" ? "" : `Opens ${day(v.opensAt)}`)));
  }
};

function miniFor(v: CircleView, w: number, ht: number) {
  const { names: known, count } = writersOf(v);
  return cardPicture(v.template, { who: v.settings.who, names: known ?? Array.from({ length: count }, (_, i) => String(i)), opened: v.state === "OPENED", hub: honoreeOf(v) }, w, ht);
}

/** Letters started from your circles, next rounds and birthdays coming up. Each is skipped once you're in. */
async function invitations(live: { m: Member; v: CircleView }[]): Promise<Node[]> {
  const mine = new Set(await myCids());
  const out: Node[] = [];
  const seen = new Set<string>();
  const notMine = async (code: string) => {
    if (seen.has(code)) return false;
    seen.add(code);
    try {
      return !mine.has((await api.circles.byCode(code)).cid);
    } catch {
      return false;
    }
  };
  const birthdays = new Map<string, { handle: string; inDays: number; cid: string; started: boolean }>();
  await Promise.all(live.map(async ({ m, v }) => {
    if (!m.circleKey) return;
    try {
      for (const i of await m.invites()) {
        if (!(await notMine(i.code))) continue;
        out.push(i.kind === "writer"
          ? banner(`Letters for ${i.for}`, `${v.name} is writing to ${i.for}. Add yours.`, "Write a letter", `#/c/${i.code}/${i.circleKey}`)
          : banner(i.name, `People from ${v.name} are writing to you. Join to open them on the day.`, "Join", `#/c/${i.code}/for/${i.honoreeCode}`));
      }
      if (v.state === "OPENED" || v.runsAgain) {
        const next = await m.nextRound().catch(() => null);
        if (next && (await notMine(next.code))) out.push(banner(`${v.name} is running again`, "The host started the next round. Nobody is carried over; join if you'd like in.", "See the next round", `#/c/${next.code}/${next.circleKey}`));
      }
      for (const b of await m.birthdayReminders()) {
        const prev = birthdays.get(b.handle);
        if (!prev || (b.started && !prev.started)) birthdays.set(b.handle, { handle: b.handle, inDays: b.inDays, cid: v.cid, started: b.started });
      }
    } catch { /* a circle that can't be read right now shows its own error on its card */ }
  }));
  for (const b of birthdays.values()) {
    const when = b.inDays === 0 ? "today" : b.inDays === 1 ? "tomorrow" : `in ${b.inDays} days`;
    out.push(b.started
      ? banner(`${b.handle}'s birthday is ${when}`, "Letters for them are already started. Look for the invite above.", null, null)
      : banner(`${b.handle}'s birthday is ${when}`, "Start a letters circle for them with the people from your circle.", "Start letters", `#/circle/${b.cid}?letters=${encodeURIComponent(b.handle)}`));
  }
  return out;
}

function banner(title: string, text: string, cta: string | null, href: string | null) {
  return h("div", { class: "invite", role: "region", "aria-label": title },
    h("span", { class: "seal", "aria-hidden": "true" }, icon("gift")),
    h("p", null, h("b", null, title), h("br"), text),
    cta && href ? h("a", { class: "btn sm", href }, cta) : null);
}

function welcome(ctx: Parameters<Page>[1]): Node[] {
  const stage = h("div", { class: "stage", style: "min-height:380px" }, h("p", { class: "cap" }, "An example, once it's open: everyone made something for the next person."));
  const ring = liveRing(stage, {
    shape: "loop", lines: "all", drawIn: true, center: { big: "Open" }, label: "An example circle of six people, each making something for the next",
    seats: ["ama", "kofi", "mika", "juno", "wren", "lena"].map((name) => ({ name })),
  });
  ctx.cleanup(() => ring.dispose());
  return [
    h("div", { class: "cgrid welcome" },
      h("div", { class: "stack" },
        h("h1", null, "Make something for someone. Seal it. Open it together."),
        h("p", { class: "lede" }, "Everyone in a circle makes something for one other person, or all for the same one. It stays sealed until it opens for everyone at once. Nobody can peek, not even us."),
        h("div", { class: "row", style: "margin-top:8px" }, h("a", { class: "btn", href: "#/new" }, icon("plus"), "Start a circle"), h("a", { class: "btn plain", href: "#/about" }, "How it works")),
        h("p", { class: "note" }, icon("ring"), h("span", null, "Got an invite link? Open it, and you'll land on the circle's page."))),
      stage),
    h("div", { class: "sech" }, h("h2", null, "Pick one to start")),
    templateTiles(),
  ];
}
