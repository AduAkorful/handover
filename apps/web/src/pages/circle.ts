// One circle: where it is (the stage strip and the ring), what it needs from you now (the panel),
// and everything else below. The page repaints when the 5 s tick sees the circle change; the
// panel is rebuilt only when its stage changes, so typing in it survives the tick.
import type { CircleView, HatCheck, Member, OpenedPiece } from "../../../../packages/client/src/index.ts";
import { giverOf, personOf } from "../../../../packages/crypto/src/circles.ts";
import {
  honoreeOf, inCircle, isGone, isHost, LABELS, lastError, lastView, markOpened, me, memberFor, myMaker, myMakerPage, nextMoment, onChange, opened, pieceWord, stages,
  status, template, tickAll, writersOf,
} from "../circles.ts";
import { action, avatar, ckb, day, dayTime, dialog, h, icon, left, message, plural, toast } from "../dom.ts";
import { now, payNode, skipTo } from "../env.ts";
import { titleOf } from "../envelope.ts";
import type { Page } from "../main.ts";
import { places } from "../letters.ts";
import { liveRing, type RingSpec, type Seat } from "../ring.ts";
import { faceNow, faceOf, faceChanges } from "../pictures.ts";
import { connectButton, payReady } from "./connect.ts";
import { moreCard, peopleCard } from "./circle-extras.ts";
import { askMaker, asShown, envelope, hintNode, pieceBody, sealedNote, sealForm } from "./pieces.ts";
import { inviteBlock, savedInvite } from "./start.ts";

type Hat = HatCheck & { lock: { finalList: string[] }; seat: number };
/** Opened pieces stay in memory while the app is open, so a repaint doesn't open them again. */
const openedPieces = new Map<string, OpenedPiece[]>();
const hats = new Map<string, Hat>();
/** The first look at a big draw checks everyone's shuffle, which takes seconds: the page doesn't wait longer than this. */
const SLOW = 150;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const circlePage: Page = async ([cid, query], ctx) => {
  let m: Member;
  try {
    m = await memberFor(cid);
  } catch (e) {
    throw new Error(isGone(cid) ? "This circle isn't on this server any more." : message(e));
  }
  let v = lastView(cid) ?? (await m.view());
  const params = new URLSearchParams(query ?? "");

  const head = h("div", { class: "page-head", style: "margin-top:4px" });
  const strip = h("ol", { class: "steps", "aria-label": "Where this circle is" });
  const cap = h("p", { class: "cap" });
  const stage = h("div", { class: "stage" }, cap);
  const panel = h("div", { class: "card panel", "aria-live": "polite" });
  const more = h("div", { style: "display:contents" });
  const below = h("div", { class: "below" });
  const ring = liveRing(stage, { shape: "loop", seats: [], lines: "none", label: "" });
  ctx.cleanup(() => ring.dispose());

  let blobs: (() => void)[] = [];
  const clean = (fn: () => void) => blobs.push(fn);
  ctx.cleanup(() => blobs.forEach((f) => f()));
  let panelKey = "", moreKey = "", moreLive: (() => Promise<void>)[] = [];
  let drawTimer = 0, moreTurn = 0;
  ctx.cleanup(() => clearInterval(drawTimer));
  let busy = false, missed: "no" | "yes" | "force" = "no", closed = false, checking = false;
  ctx.cleanup(() => { closed = true; });
  // Parts of the panel that change without a stage change (a card or a piece arriving) update in
  // place, so a half-typed piece keeps its focus.
  let live: (() => Promise<void>)[] = [];

  /** After your own action: read the circle again now rather than at the next tick. */
  const again = async () => {
    await tickAll();
    v = lastView(cid) ?? (await m.view());
    await paint(true);
  };

  const draw = (spec: RingSpec) => { cap.textContent = spec.label; ring.update(spec); };
  async function paint(force = false) {
    if (busy) { missed = force || missed === "force" ? "force" : "yes"; return; }
    busy = true;
    try {
      const you = me(m, v);
      head.replaceChildren(h("div", null,
        h("span", { class: "chip" }, template(v.template).name, m.role === "honoree" ? " · for you" : ""),
        h("h1", null, v.name),
        h("p", null, line(m, v))));
      const st = stages(v);
      strip.replaceChildren(...st.names.map((n, i) => h("li", { class: v.state === "CANCELLED" ? "off" : i < st.now ? "done" : i === st.now ? "now" : "", "aria-current": i === st.now ? "step" : null },
        h("b", null, i < st.now ? "✓" : String(i + 1)), h("span", null, n))));
      const spec = await ringSpec(m, v);
      draw(spec);
      // Drawn before the first check of the draw was done: fill in your place once it is.
      if (!checking && v.locked && v.settings.who === "loop" && (spec.lines === "faint" || !hats.has(cid))) {
        checking = true;
        void hatFor(m).then((hat) => { checking = false; if (hat && hat.seat >= 0 && !closed) void paint(); });
      }

      const key = [v.state, you?.state, you?.sealed, v.promise?.state, v.chipIn?.state, opened(cid), v.locked, v.hidden ? `${v.hidden.writers}/${v.hidden.sealed}` : ""].join("|");
      if (force || key !== panelKey) {
        panelKey = key;
        for (const f of blobs.splice(0)) f();
        clearInterval(drawTimer);
        live = [];
        panel.replaceChildren(...(await buildPanel()));
      } else {
        await Promise.all(live.map((f) => f().catch(() => {})));
      }
      const people = peopleCard(m, v);
      const extra = [key, v.runsAgain, v.onCall.join()].join("|");
      if (force || extra !== moreKey) {
        moreKey = extra;
        moreLive = [];
        const mine = ++moreTurn;
        const made = moreCard(m, v, { clean, again, live: (f) => moreLive.push(f), lettersFor: params.get("letters") })
          .then((card) => { if (mine === moreTurn && !closed) more.replaceChildren(...(card ? [card] : [])); });
        // The first time, the circle shows without waiting for the extras below it.
        if (more.isConnected) await made;
        else made.catch((e) => console.error(e));
      }
      below.replaceChildren(people, more);
      const next = nextMoment(v);
      if (next && v.state !== "CANCELLED") ctx.testAction(`Skip ahead: ${next.what.toLowerCase()}`, async () => { await skipTo(next.at + 1000); await again(); });
      else ctx.testAction("", async () => {});
    } finally {
      busy = false;
    }
    // Not waited for: a page still on its way shows what it has, then catches up.
    if (missed !== "no" && !closed) { const all = missed === "force"; missed = "no"; void paint(all).catch((e) => console.error(e)); }
  }

  async function buildPanel(): Promise<Node[]> {
    const you = me(m, v);
    const word = pieceWord(v);
    const err = h("p", { class: "err", role: "alert" });
    if (v.state === "CANCELLED") return [h("h2", null, "This circle was cancelled"), h("p", { class: "muted" }, v.promiseAmount !== "0" ? "Every promise came back by itself. Nothing was opened." : "Nothing was opened.")];
    if (!you || you.state === "LEFT" || you.state === "REMOVED")
      return [h("h2", null, "You're not in this circle any more"), h("p", { class: "muted" }, "If you put down a promise, it came back by itself.")];
    const owed = v.promise && v.state === "OPEN" && ["CREATED", "AWAITING_PAYMENT", "ABANDONED"].includes(v.promise.state) ? v.promise : null;
    if (owed) {
      if (!payNode()) return [
        h("h2", null, "Connect your wallet to finish"),
        h("p", { class: "muted" }, `Your seat is kept until sign-ups close ${dayTime(v.joinBy)}. This circle asks for a ${ckb(owed.amount)} promise, set aside from your wallet. It comes back by itself when sealing closes, if yours is sealed.`),
        h("div", { class: "row" }, connectButton()),
      ];
      if (m.unpaid) err.textContent = message(m.unpaid);
      return [
        h("h2", null, "Finish setting aside your promise"),
        h("p", { class: "muted" }, `Your seat is kept until sign-ups close ${dayTime(v.joinBy)}. The ${ckb(owed.amount)} comes back by itself when sealing closes, if yours is sealed.`),
        err, action(`Set aside ${ckb(owed.amount)}`, async () => { await m.renewPromise(); toast("Promise set aside."); await again(); }, { errEl: err }),
      ];
    }

    if (m.role === "honoree") {
      if (v.state !== "OPENED") {
        const { count, sealed } = writersOf(v);
        return [
          h("h2", null, "Letters are on their way"),
          h("p", { class: "muted" }, `${plural(count, "person")} writing. ${sealed ? `${sealed} sealed so far. ` : ""}They all open for you together ${dayTime(v.opensAt)}.`),
          envelope(`Opens ${day(v.opensAt)}`, undefined, clean),
          h("p", { class: "small muted" }, `Nobody, including us, can read them before then. ${v.settings.names === "never" ? "Names are never shown." : "You'll see who wrote each one when they open."}`),
        ];
      }
      return opening();
    }

    switch (v.state) {
      case "OPEN": return openPanel();
      case "DRAWING": return drawingPanel();
      case "MAKING": case "BACKUP": case "WAITING": return makingPanel();
      case "OPENED": return opening();
    }
    return [h("p", null, status(v))];

    function openPanel(): Node[] {
      const host = isHost(m, v);
      const out: Node[] = [
        h("h2", null, host ? "Your circle is open" : "You're in"),
        h("p", { class: "muted" }, `Sign-ups close ${dayTime(v.joinBy)}, in ${left(v.joinBy, now())}. ${v.settings.who === "loop" ? "Then you'll see who you're making for. Nobody has to be here for the draw." : `Then everyone writes to ${honoreeOf(v)}.`}`),
      ];
      const inv = host ? savedInvite(cid) : null;
      if (inv) out.push(inviteBlock(inv, v));
      else if (m.circleKey) out.push(h("p", { class: "small muted" }, "Know someone who'd like in? Ask ", h("b", null, inCircle(v).find((x) => x.id === v.hostMemberId)?.handle ?? "the host"), " for the link."));
      if (v.settings.who === "loop" && v.settings.ask === "card" && m.role === "member") out.push(cardEditor());
      if (v.settings.ask === "host" && v.settings.prompt) out.push(h("div", { class: "rc" }, h("b", null, "The prompt"), h("div", { class: "body" }, v.settings.prompt)));
      return out;
    }

    function cardEditor() {
      const ta = h("textarea", { class: "in", id: "card", value: m.card, style: "min-height:120px", placeholder: "What you'd love, what to avoid, formats you like" }) as HTMLTextAreaElement;
      const e2 = h("p", { class: "err", role: "alert" });
      return h("div", { class: "box" }, h("h3", null, "Your request card"),
        h("p", { class: "small muted", style: "margin:0" }, "Only the person who draws you sees it. You can change it until sign-ups close."),
        ta, e2, action("Save card", async () => { await m.setCard(ta.value); toast("Card saved."); }, { class: "alt", errEl: e2 }));
    }

    function drawingPanel(): Node[] {
      if (v.draw === "join") return [
        h("h2", null, "The draw is being locked"),
        h("p", { class: "muted" }, "Everyone shuffled the hat as they joined, so there's nothing left to do. In a minute or two you'll see who you're making for. You can close the app and come back any time."),
      ];
      const progress = h("p", { class: "small muted" }, "Starting…");
      const meter = h("div", { class: "meter", role: "progressbar", "aria-label": "Shuffling", "aria-valuemin": "0", "aria-valuemax": "100" }, h("i", { style: "width:4%" }));
      const read = async () => {
        try {
          const d = await m.api.circles.draw(cid);
          const n = d.members.length;
          const steps = n + d.shufflers.length + n;
          const done = d.onions.length + d.rounds.length + d.gos.length;
          const pct = Math.max(4, Math.round((done / steps) * 100));
          (meter.firstChild as HTMLElement).style.width = `${pct}%`;
          meter.setAttribute("aria-valuenow", String(pct));
          progress.textContent = d.gos.length === n ? "Everyone agreed. Writing the hat's record…" : d.rounds.length ? `${plural(d.rounds.length, "phone")} of ${d.shufflers.length} shuffled.` : `${d.onions.length} of ${n} names in the hat.`;
        } catch { /* the next read tries again */ }
      };
      void read();
      drawTimer = setInterval(read, 3000) as unknown as number;
      return [
        h("h2", null, "The hat is being shuffled"),
        h("p", { class: "muted" }, "Each phone in the circle shuffles the names in turn, so nobody, including us, can see who has whom. Keep this page open: your phone takes its turn by itself."),
        meter, progress,
      ];
    }

    async function makingPanel(): Promise<Node[]> {
      const out: Node[] = [];
      const letters = v.settings.who === "one";
      const sealing = v.state === "MAKING";
      out.push(h("h2", null, letters ? `Your letter for ${honoreeOf(v)}` : `Your ${word}`));
      if (letters) {
        if (v.settings.prompt) out.push(h("div", { class: "rc" }, h("b", null, "What to write"), h("div", { class: "body" }, v.settings.prompt)));
      } else {
        const slot = h("div", null);
        let shown = "";
        slot.append(h("p", { class: "loading" }, "Checking the draw…"));
        const fill = async () => {
          if (shown && !shown.startsWith("null|null") && !shown.startsWith("!")) return; // a card doesn't change after the draw
          let node: Node, sig: string;
          try {
            const p = await m.myPerson();
            sig = `${p.prompt}|${p.card}`;
            node = p.prompt != null
              ? h("div", { class: "rc" }, h("b", null, "Your person, and the prompt"), h("div", { class: "body" }, p.prompt))
              : p.card != null
                ? h("div", { class: "rc" }, h("b", null, "Your person's request card"), h("div", { class: "body" }, p.card.trim() || "They left it blank. Surprise them."))
                : h("div", { class: "rc" }, h("b", null, "Your person's request card"), h("div", { class: "body muted" }, v.draw === "join" ? "We couldn't open their card. Make something you'd love to get yourself." : "On its way: it shows here as soon as their phone sends it."));
          } catch (e) {
            sig = `!${message(e)}`;
            node = h("p", { class: "err" }, message(e));
          }
          if (sig !== shown) { shown = sig; slot.replaceChildren(node); }
        };
        await Promise.race([fill(), pause(SLOW)]);
        live.push(fill);
        out.push(slot);
      }
      const hasPromise = !!v.promise && BigInt(v.promise.amount) > 0n;
      if (sealing) {
        const page = await myMakerPage();
        if (!you!.sealed) out.push(h("p", { class: "small muted", style: "margin:0" }, `Seal it by ${dayTime(v.sealBy)}, in ${left(v.sealBy, now())}.${hasPromise ? " Your promise comes back by itself when sealing closes." : ""}`));
        if (you!.sealed) {
          out.push(sealedNote(v));
          if (hasPromise) out.push(h("p", { class: "small muted", style: "margin:0" }, "Your promise comes back by itself when sealing closes."));
          const d = h("details", null, h("summary", { class: "btn plain sm" }, `Replace your ${word}`));
          d.addEventListener("toggle", () => {
            if ((d as HTMLDetailsElement).open && d.childElementCount === 1) d.append(sealForm(cid, v, { seal: (p) => m.replace(p), again: true, maker: page, done: again }));
          }, { once: false });
          out.push(d);
        } else {
          out.push(sealForm(cid, v, { seal: (p) => m.seal(p), maker: page, done: again }));
        }
      } else {
        out.push(you!.sealed
          ? h("p", { class: "note" }, icon("check"), h("span", null, `Yours is sealed. ${hasPromise ? v.promise!.state === "RETURNED" ? "Your promise is back with you. " : "Your promise is on its way back. " : ""}It opens ${dayTime(v.opensAt)}.`))
          : h("p", { class: "warn" }, `Sealing closed before yours was sealed. ${v.settings.miss === "backup" ? hasPromise ? "Your promise pays a backup maker, so your person still gets something." : "Someone in the circle can step in and make one for your person." : v.settings.miss === "pot" && hasPromise ? "Your promise went to the group pot." : ""}`));
      }
      if (!letters) {
        const slot = h("div", { style: "display:contents" });
        let count = -1;
        const fill = async () => {
          const tags = await m.arrived().catch(() => null); // shows once the hat is locked
          if (!tags || tags.length === count) return;
          count = tags.length;
          slot.replaceChildren(...(tags.length ? [h("div", { class: "box" },
            h("h3", null, "Something's waiting for you"),
            ...tags.map((t) => envelope(`Opens ${day(v.opensAt)}`, t.hint, clean)),
            h("p", { class: "small muted", style: "margin:0" }, `It stays sealed until ${dayTime(v.opensAt)}, for everyone at once.`))] : []));
        };
        await Promise.race([fill(), pause(SLOW)]);
        live.push(fill);
        out.push(slot);
      }
      if (v.state === "BACKUP" || v.state === "WAITING") {
        // The next phone to open the circle puts the notice up, and yours claims it.
        const slot = h("div", { style: "display:contents" });
        const fill = async () => {
          const mine = await m.mine();
          const say = (t: string) => slot.replaceChildren(h("p", { class: "note" }, icon("gift"), h("span", null, t)));
          if (mine.waiting) say(
            mine.waiting.requestId != null ? "Nothing arrived for you, so a backup maker is making yours. It opens with everything else."
              : mine.waiting.unpaid ? "Nothing arrived for you. Someone in the circle may make one for you." : "Nothing arrived for you. We're finding a backup maker.");
          else if (!letters && v.settings.miss === "none" && (await m.arrived())?.length === 0) say("Nothing was sealed for you this time.");
        };
        await Promise.race([fill().catch(() => {}), pause(SLOW)]);
        live.push(fill);
        out.push(slot);
      }
      return out;
    }

    function opening(): Node[] {
      const area = h("div", { style: "display:grid;gap:16px" });
      const title = h("h2", null, m.role === "honoree" ? "Your letters are here" : "It's open");
      const show = (pieces: OpenedPiece[]) => {
        if (pieces.length) return area.replaceChildren(...pieces.map((p) => pieceCard(p)));
        const none = h("p", { class: "muted" }, m.role === "honoree" ? "No letters arrived." : "Nothing arrived for you this time.");
        area.replaceChildren(none);
        if (m.role === "honoree") return;
        const ready = h("div", { style: "display:contents" });
        area.append(ready);
        const fill = async () => {
          const { waiting: w } = await m.mine();
          if (!w || w.unpaid) return;
          none.textContent = w.state === "PAID"
            ? `Nobody made yours in time, so the missed promise, ${ckb(w.amount)}, came to you.`
            : `Nobody made yours in time, so the missed promise, ${ckb(w.amount)}, is ${w.state === "OWED" ? "yours" : "on its way to you"}.`;
          if (w.state !== "OWED") ready.replaceChildren();
          else if (!ready.childElementCount) ready.append(payReady(clean, (k) => m.nameWallet(k)));
        };
        void fill().catch(() => {});
        live.push(fill);
      };
      const load = async () => {
        let pieces = openedPieces.get(cid);
        if (!pieces) { pieces = await m.open(); openedPieces.set(cid, pieces); }
        return pieces;
      };
      if (opened(cid)) {
        area.append(h("p", { class: "loading" }, "Opening…"));
        load().then((p) => { show(p); draw(openedRing(m, v, p, false)); }).catch((e) => area.replaceChildren(h("p", { class: "err" }, message(e))));
        return [title, area];
      }
      const env = envelope("Break the seal", undefined, clean);
      const b = h("button", { class: "btn full", type: "button" }, "Break the seal") as HTMLButtonElement;
      b.addEventListener("click", async () => {
        b.disabled = true;
        env.classList.add("open");
        err.textContent = "";
        try {
          const [p] = await Promise.all([load(), new Promise((r) => setTimeout(r, 750))]);
          markOpened(cid);
          b.remove();
          env.remove();
          show(p);
          draw(openedRing(m, v, p, true));
        } catch (e) {
          env.classList.remove("open");
          err.textContent = message(e);
          b.disabled = false;
        }
      });
      return [title, h("p", { class: "muted" }, `Everything in the circle opened at the same moment, ${dayTime(v.opensAt)}.`), env, err, b, area];
    }

    function pieceCard(p: OpenedPiece) {
      const shown = asShown(p);
      const who = p.gift ? `A gift from everyone, made by ${p.gift.handle}` : p.backup ? `From ${p.backup.handle}, a backup maker` : p.volunteered && !p.from?.handle ? "Made for you by someone in the circle"
        : p.from?.handle ? `From ${p.from.handle}${p.volunteered ? ", who stepped in" : ""}` : "From someone in the circle";
      const e2 = h("p", { class: "err", role: "alert" });
      const maker = p.backup?.handle ?? p.gift?.handle ?? p.maker;
      const thankable = !p.gift && (p.backup || p.reply || p.from);
      return h("article", { class: "piece gift" },
        h("div", { class: "from" }, p.from?.handle ? avatar(p.from.handle, true, faceOf(m, v.members.find((x) => x.ivk === p.from!.ivk))) : icon("gift"), h("span", null, who)),
        titleOf(shown.name) && shown.type !== "application/octet-stream" ? h("h3", null, shown.name) : null,
        p.hint ? h("p", { class: "small muted", style: "margin:0" }, "On the envelope: ", hintNode(p.hint, clean)) : null,
        pieceBody(shown, clean),
        e2,
        h("div", { class: "row" },
          thankable ? done(p, "thanked") ? h("span", { class: "tag" }, icon("check"), " Thanks sent") : h("button", { class: "btn sm", type: "button", onclick: () => thankDialog(p) }, "Say thank you") : null,
          !p.gift && m.circleKey ? done(p, "shelved") ? h("span", { class: "tag" }, icon("check"), " On the shelf")
            : action("Put it on the shelf", async () => { await m.shelve(p); markDone(p, "shelved"); toast("It's on the shelf."); await again(); }, { class: "alt sm", errEl: e2 }) : null,
          maker ? askMaker(maker) : null));
    }

    // What you did with each piece, kept on this device so the card says so next time.
    function pieceKey(p: OpenedPiece, what: string) {
      return `handover.did.${cid}.${what}.${p.backup?.requestId ?? p.from?.handle ?? ""}.${p.name ?? ""}.${p.content.length}`;
    }
    function done(p: OpenedPiece, what: string) { return localStorage.getItem(pieceKey(p, what)) != null; }
    function markDone(p: OpenedPiece, what: string) { localStorage.setItem(pieceKey(p, what), "1"); }

    function thankDialog(p: OpenedPiece) {
      dialog("Say thank you", (close) => {
        const ta = h("textarea", { class: "in", style: "min-height:140px", maxLength: 1500, placeholder: "What you loved about it" }) as HTMLTextAreaElement;
        const e2 = h("p", { class: "err", role: "alert" });
        return [
          h("p", { class: "muted" }, p.from?.handle ? `Sealed so only ${p.from.handle} can read it.` : "Sealed so only whoever made it can read it. Their name stays hidden."),
          ta, e2,
          h("div", { class: "row" },
            action("Send thanks", async () => {
              if (!ta.value.trim()) throw new Error("Write a few words first.");
              await m.thank(p, ta.value.trim()); markDone(p, "thanked"); close(); toast("Thanks sent."); await again();
            }, { errEl: e2 }),
            h("button", { class: "btn plain", type: "button", onclick: close }, "Cancel")),
        ];
      });
    }
  }

  const trouble = h("div", { class: "warn trouble", role: "status", hidden: true });
  const showTrouble = () => {
    const e = lastError(cid);
    trouble.hidden = !e;
    // The raw reason can name payment parts, so it stays under Advanced (§2.1).
    trouble.replaceChildren(...(e ? [
      h("span", null, "This device couldn't finish its part just now. It tries again by itself every few seconds."),
      h("details", { class: "small" }, h("summary", null, "Advanced"), e),
    ] : []));
  };
  let faces = faceChanges();
  ctx.cleanup(onChange(() => {
    showTrouble();
    const nv = lastView(cid);
    if (nv && JSON.stringify(nv) !== JSON.stringify(v)) { v = nv; void paint(); }
    else if (faces !== faceChanges()) void paint();
    faces = faceChanges();
  }));
  // A card or a pledge arriving doesn't change the circle itself, so they're asked for on their own.
  const asking = setInterval(() => { for (const f of [...live, ...moreLive]) void f().catch(() => {}); }, 4000);
  ctx.cleanup(() => clearInterval(asking));
  await paint(true);
  showTrouble();
  return [
    h("a", { class: "back", href: "#/" }, icon("back"), "Your circles"),
    head, strip, trouble,
    h("div", { class: "cgrid" }, stage, panel),
    below,
  ];
};

function line(m: Member, v: CircleView) {
  const { count: n, sealed } = writersOf(v);
  switch (v.state) {
    case "OPEN": return `${plural(n, "person")} ${v.settings.who === "one" ? "writing" : "in"}. Sign-ups close ${dayTime(v.joinBy)}.`;
    case "DRAWING": return v.draw === "turns" ? "Sign-ups closed. The hat is being shuffled." : "Sign-ups closed. The draw is being locked.";
    case "MAKING": return `${status(v)}. Sealing closes ${dayTime(v.sealBy)}. Opens ${dayTime(v.opensAt)}.`;
    case "BACKUP": return `Sealing closed. Backups are being made. Opens ${dayTime(v.opensAt)}.`;
    case "WAITING": return `${sealed === n ? "Everything's sealed" : "Sealing closed"}. Opens ${dayTime(v.opensAt)}.`;
    case "OPENED": return `Opened ${dayTime(v.opensAt)}.${isHost(m, v) ? " You hosted it." : ""}`;
    default: return "Cancelled.";
  }
}

async function hatFor(m: Member): Promise<Hat | null> {
  let hat = hats.get(m.cid);
  if (!hat) {
    try { hat = (await m.checkHat()) as Hat; hats.set(m.cid, hat); } catch { return null; }
  }
  return hat;
}

async function ringSpec(m: Member, v: CircleView): Promise<RingSpec> {
  const people = inCircle(v);
  const writers = people.filter((x) => x.role === "member");
  const seat = (x: CircleView["members"][number]): Seat => ({ name: x.handle, face: faceNow(m, x), you: x.id === m.memberId, sealed: v.state !== "OPEN" && x.sealed });
  if (v.settings.who === "one") {
    // For the person it's for, the letters stay sealed in the picture until they break the seal.
    const opening = v.state === "OPENED" && (m.role !== "honoree" || opened(m.cid));
    const { count, sealed } = writersOf(v);
    const seats: Seat[] = v.hidden ? Array.from({ length: count }, (_, i) => ({ hidden: true, sealed: i < sealed })) : writers.map(seat);
    return {
      shape: "one", seats: v.state === "OPEN" ? places(seats) : seats, rim: v.state === "OPENED" ? `Opened ${day(v.opensAt)}` : `Opens ${dayTime(v.opensAt)}`, lines: opening ? "all" : "faint", hub: honoreeOf(v),
      label: `${opening ? "Everyone wrote" : `${plural(count, "person")} writing`} to ${m.role === "honoree" ? "you" : honoreeOf(v)}`,
    };
  }
  if (v.state === "CANCELLED") return { shape: "loop", lines: "none", seats: writers.length ? writers.map(seat) : places([]), center: { big: "Called off" }, label: "" };
  const rim = v.state === "OPENED" ? `Opened ${day(v.opensAt)}` : `Opens ${dayTime(v.opensAt)}`;
  if (v.state === "OPEN") {
    const waiting = me(m, v)?.state === "PENDING";
    return {
      shape: "loop", lines: "none", rim, seats: places([...(waiting ? [{ name: m.handle, face: faceNow(m, me(m, v)), you: true, pending: true }] : []), ...writers.map(seat)]),
      center: { big: String(writers.length), small: "in so far" }, label: waiting ? "Your place is kept until your promise is set aside." : `${plural(writers.length, "person")} in. There's room for more.`,
    };
  }
  if (v.state === "DRAWING")
    return { shape: "loop", lines: "none", shuffling: true, seats: writers.map(() => ({ hidden: true })), label: v.draw === "turns" ? "The hat is being shuffled. Nobody can see the loop." : "The draw is being locked. Nobody can see the loop." };
  const hat = v.locked ? await Promise.race([hatFor(m), pause(SLOW).then(() => null)]) : null;
  const n = hat?.lock.finalList.length ?? writers.length;
  const mySeat = hat?.seat ?? -1;
  const seats: Seat[] = Array.from({ length: n }, (_, i) => i === mySeat ? { name: m.handle, face: faceNow(m, me(m, v)), you: true, sealed: me(m, v)?.sealed } : i === personOf(mySeat, n) && mySeat >= 0 ? { hidden: true, mark: true, label: "your person" } : { hidden: true });
  if (v.state === "OPENED") {
    const got = openedPieces.get(m.cid);
    if (got) return openedRing(m, v, got, false);
    return { shape: "loop", lines: "all", shut: true, seats: seats.map((x) => ({ ...x, mark: false, label: x.you ? undefined : x.label && "" })), center: { big: "Open" }, rim, label: "Break your seal to see the loop" };
  }
  const sealed = writers.filter((x) => x.sealed).length;
  return {
    shape: "loop", lines: mySeat >= 0 ? "you" : "faint", rim, seats, center: { big: `${sealed}/${n}`, small: "sealed" },
    label: mySeat >= 0 ? "Your thread runs to your person. The rest stays hidden until it opens." : "The loop is locked and hidden.",
  };
}

/** The loop once open: you, and the name of whoever made yours (when names are shown). */
function openedRing(m: Member, v: CircleView, pieces: OpenedPiece[], drawIn: boolean): RingSpec {
  if (v.settings.who === "one")
    return { shape: "one", seats: v.hidden ? Array.from({ length: v.hidden.writers }, () => ({ hidden: true })) : inCircle(v).filter((x) => x.role === "member").map((x) => ({ name: x.handle, face: faceNow(m, x), you: x.id === m.memberId })), lines: "all", hub: honoreeOf(v), rim: `Opened ${day(v.opensAt)}`, drawIn, label: `Everyone wrote to ${m.role === "honoree" ? "you" : honoreeOf(v)}` };
  const hat = hats.get(m.cid);
  const n = hat?.lock.finalList.length ?? inCircle(v).length;
  const mySeat = hat?.seat ?? -1;
  const giver = pieces.find((p) => p.from?.handle && !p.backup && !p.volunteered)?.from ?? null;
  const seats: Seat[] = Array.from({ length: n }, (_, i) =>
    i === mySeat ? { name: m.handle, face: faceNow(m, me(m, v)), you: true } : mySeat >= 0 && i === giverOf(mySeat, n) && giver?.handle ? { name: giver.handle, face: faceNow(m, v.members.find((x) => x.ivk === giver.ivk)), mark: true } : { hidden: true });
  return { shape: "loop", lines: "all", seats, drawIn, center: { big: "Open" }, rim: `Opened ${day(v.opensAt)}`, label: giver?.handle ? `${giver.handle} made yours` : "Open for everyone" };
}

