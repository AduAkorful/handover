// This device's circles: loaded once, ticked every 5 s while the app is open (so whatever
// this phone can do gets done; no circle waits for it), and announced to whichever page is showing when they change.
import { ApiError, CIRCLE_KEYS, type CircleSettingsView, type CircleView, Deliverer, Member, type ShowedUpStatement } from "../../../packages/client/src/index.ts";
import type { TEMPLATE_IDS } from "../../../packages/crypto/src/circles.ts";
import { ckb, dayTime, message, toast } from "./dom.ts";
import { myPicture, onFace, pictureBytes } from "./pictures.ts";
import { api, CURRENCY, invoicer, memberOpts, NeedsRoom, payer, store, syncHub } from "./env.ts";

const members = new Map<string, Promise<Member>>();
const views = new Map<string, CircleView>();
const sigs = new Map<string, string>();
const errors = new Map<string, string>();
/** Circles this device knows but the hub doesn't (a test server that started over). */
const gone = new Set<string>();
const listeners = new Set<() => void>();

export async function myCids(): Promise<string[]> {
  const keys = await store.keys("circle/");
  const out = keys.map((k) => k.slice("circle/".length));
  // Newest first.
  const made = await Promise.all(out.map(async (cid) => (await store.get<{ createdAt: number }>(CIRCLE_KEYS.circle(cid)))?.createdAt ?? 0));
  return out.map((cid, i) => ({ cid, t: made[i] })).sort((a, b) => b.t - a.t).map((x) => x.cid);
}

export function memberFor(cid: string): Promise<Member> {
  let p = members.get(cid);
  if (!p) {
    p = Member.load(api, store, payer(), cid, memberOpts()).then((m) => {
      if (m.first && !views.has(cid)) { views.set(cid, m.first); sigs.set(cid, JSON.stringify(m.first)); }
      return m;
    });
    p.catch((e) => {
      members.delete(cid);
      if (e instanceof ApiError && e.status === 404) gone.add(cid);
    });
    members.set(cid, p);
  }
  return p;
}

/** After creating or joining: the Member is already in hand. */
export function adopt(m: Member) {
  members.set(m.cid, Promise.resolve(m));
  gone.delete(m.cid);
  void m.view().then((v) => sharePicture(m, v)).catch(() => {}); // the ticker sends it if this can't
}

export const lastView = (cid: string) => views.get(cid) ?? null;
export const lastError = (cid: string) => errors.get(cid) ?? null;
export const isGone = (cid: string) => gone.has(cid);

export function onChange(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

// A copy: a page that redraws itself here signs up again at once, and a Set being looped
// over would visit the new entry too, for ever.
const announce = () => { for (const fn of [...listeners]) fn(); };

/** Reads a circle again. True if anything about it changed. */
async function read(m: Member): Promise<boolean> {
  const v = await m.view(), sig = JSON.stringify(v);
  views.set(m.cid, v);
  if (sig === sigs.get(m.cid)) return false;
  sigs.set(m.cid, sig);
  return true;
}

onFace(announce);

// ---------- your picture ----------

/** Which of your pictures this device last sent to a circle. */
const SHARED = (cid: string) => `handover.pictured.${cid}`;
const RETRY_MS = 60_000;
const retryAt = new Map<string, number>();

/** Gives a circle the picture you chose on this device, or takes down the one you removed. True if it changed. */
async function sharePicture(m: Member, v: CircleView): Promise<boolean> {
  const mine = myPicture(), you = v.members.find((x) => x.id === m.memberId);
  if (!mine || !m.circleKey || !you || localStorage.getItem(SHARED(m.cid)) === String(mine.at) || (retryAt.get(m.cid) ?? 0) > Date.now()) return false;
  retryAt.set(m.cid, Date.now() + RETRY_MS);
  const jpeg = pictureBytes(mine), send = jpeg != null || !!you.picture;
  if (send) await m.setPicture(jpeg);
  localStorage.setItem(SHARED(m.cid), String(mine.at));
  retryAt.delete(m.cid);
  return send;
}

/** Checking a big draw for the first time takes seconds: past this, pages hear where the circle is without waiting for it. */
const SLOW = 500;

let running: Promise<void> | null = null;
/** Does what this device owes each circle, then reads each one again. Runs one at a time. */
export function tickAll(): Promise<void> {
  running ??= (async () => {
    let changed = false;
    try {
      await syncHub();
      for (const cid of await myCids()) {
        if (gone.has(cid)) continue;
        try {
          const m = await memberFor(cid);
          // A step this device owes can fail (a payment, say) while the circle moves on: show
          // where the circle is either way, and keep the step's error to retry next time.
          let stepError: unknown = null;
          if (views.get(cid)?.state !== "CANCELLED") {
            const step = m.tick().then(() => {}, (e) => { if (!(e instanceof NeedsRoom)) stepError = e; }); // the page asks for room itself
            const slow = await Promise.race([step.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), SLOW))]);
            if (slow && (await read(m).catch(() => false))) announce();
            await step;
          }
          if (await read(m)) changed = true;
          // A picture that can't be sent is no trouble worth telling anyone about: it's tried again.
          if (await sharePicture(m, views.get(cid)!).catch(() => false) && (await read(m))) changed = true;
          if (stepError) throw stepError;
          if (errors.delete(cid)) changed = true;
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) gone.add(cid);
          const was = errors.get(cid);
          errors.set(cid, message(e));
          if (was !== message(e)) changed = true;
        }
      }
    } finally {
      running = null;
    }
    if (changed) announce();
  })();
  return running;
}

let timer = 0;
export function startTicker() {
  if (timer) return;
  void tickAll();
  timer = setInterval(() => void tickAll(), 5000) as unknown as number;
}

export async function forget(cid: string) {
  await store.delete(CIRCLE_KEYS.circle(cid));
  members.delete(cid);
  views.delete(cid);
  sigs.delete(cid);
  gone.delete(cid);
}

// ---------- what circles are ----------

export type TemplateId = (typeof TEMPLATE_IDS)[number];
type Settings = Omit<CircleSettingsView, "honoree">;
export interface Template { id: TemplateId; name: string; line: string; placeholder: string; promise: number; settings: Settings }

export const TEMPLATES: Template[] = [
  { id: "exchange", name: "Creative exchange", line: "Fic, art, zines or playlists, made for someone in a hidden loop.", placeholder: "Winter fic and art exchange", promise: 50,
    settings: { who: "loop", ask: "card", seal: ["write", "file", "link"], miss: "backup", names: "reveal" } },
  { id: "gifts", name: "Gift draw", line: "A classic draw for family, friends or the office.", placeholder: "Family gift draw", promise: 20,
    settings: { who: "loop", ask: "card", seal: ["write", "file", "link"], miss: "backup", names: "reveal" } },
  { id: "feedback", name: "Feedback round", line: "Everyone reviews someone else's work. Nobody sees other reviews first.", placeholder: "Studio crit, week 13", promise: 20,
    settings: { who: "loop", ask: "host", seal: ["write"], miss: "pot", names: "never" } },
  { id: "letters", name: "Letters for someone", line: "Everyone writes to one person. Opened on the day.", placeholder: "Letters for Dami", promise: 0,
    settings: { who: "one", ask: "host", seal: ["write", "file"], miss: "none", names: "reveal" } },
  { id: "own", name: "Make your own", line: "Start blank and choose every setting.", placeholder: "Our circle", promise: 0,
    settings: { who: "loop", ask: "host", seal: ["write"], miss: "none", names: "reveal" } },
];
export const LATER_TEMPLATES = [
  { id: "questions", name: "Party questions", line: "Each person gets a question from a secret asker." },
  { id: "capsule", name: "Prediction capsule", line: "Everyone answers the same question. Opens on a far-off date." },
];
export const template = (id: string) => TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[TEMPLATES.length - 1];

/** What a made thing is called in this kind of circle. */
export function pieceWord(v: Pick<CircleView, "template" | "settings">) {
  if (v.settings.who === "one") return "letter";
  if (v.template === "feedback") return "review";
  if (v.template === "gifts" || v.template === "exchange") return "gift";
  return "piece";
}

export const LABELS = {
  who: { loop: "Each makes for the next, in a hidden loop", one: "Everyone makes for one person" },
  ask: { card: "Their request card", host: "The host's prompt" },
  seal: { write: "Writing", file: "Picture or file", link: "Link" },
  miss: { backup: "A backup maker steps in", pot: "Their promise goes to the group pot", none: "Nothing happens" },
  stepIn: "Someone steps in and makes one",
  names: { reveal: "Shown when it opens", never: "Never shown" },
} as const;

/** The stage strip: where this circle is. */
export function stages(v: CircleView) {
  const letters = v.settings.who === "one";
  const names = letters ? ["Join", "Write", "Opens"] : ["Join", "Draw", "Make and seal", "Opens"];
  const at: Record<string, number> = letters
    ? { OPEN: 0, DRAWING: 1, MAKING: 1, BACKUP: 1, WAITING: 2, OPENED: 3, CANCELLED: -1 }
    : { OPEN: 0, DRAWING: 1, MAKING: 2, BACKUP: 2, WAITING: 3, OPENED: 4, CANCELLED: -1 };
  return { names, now: at[v.state] ?? 0 };
}

/** The moment this circle moves on by itself, if it's waiting on the clock. */
export function nextMoment(v: CircleView): { at: number; what: string } | null {
  if (v.state === "OPEN") return { at: v.joinBy, what: "Sign-ups close" };
  if (v.state === "MAKING" || v.state === "DRAWING") return { at: v.sealBy, what: "Sealing closes" };
  if (v.state === "BACKUP" || v.state === "WAITING") return { at: v.opensAt, what: "Opens" };
  return null;
}

export const me = (m: Member, v: CircleView) => v.members.find((x) => x.id === m.memberId);
export const isHost = (m: Member, v: CircleView) => v.hostMemberId === m.memberId;
export const inCircle = (v: CircleView) => v.members.filter((x) => x.state === "IN");
export const honoreeOf = (v: CircleView) => v.members.find((x) => x.role === "honoree")?.handle ?? v.settings.honoree ?? "them";

/**
 * Who's making something. The person a letters circle is for only learns how many are writing and
 * how many have sealed, until it opens: `names` is null for them.
 */
export function writersOf(v: CircleView): { count: number; sealed: number; names: string[] | null } {
  if (v.hidden) return { count: v.hidden.writers, sealed: v.hidden.sealed, names: null };
  const w = inCircle(v).filter((x) => x.role === "member");
  return { count: w.length, sealed: w.filter((x) => x.sealed).length, names: w.map((x) => x.handle) };
}

/** What this circle needs from you next, for the home page and the circle card. */
export function nextStep(m: Member, v: CircleView): { title: string; detail: string } | null {
  const you = me(m, v);
  const word = pieceWord(v);
  if (!you || you.state === "LEFT" || you.state === "REMOVED") return null;
  if (v.state === "OPEN") {
    if (v.promise && ["CREATED", "AWAITING_PAYMENT", "ABANDONED"].includes(v.promise.state)) return { title: "Finish setting aside your promise", detail: `${ckb(v.promise.amount)}, back by itself` };
    if (m.role === "member" && v.settings.who === "loop" && v.settings.ask === "card" && !m.card.trim()) return { title: "Fill in your request card", detail: `Sign-ups close ${dayTime(v.joinBy)}` };
    if (isHost(m, v)) return { title: "Invite your people", detail: `${writersOf(v).count} in so far. Sign-ups close ${dayTime(v.joinBy)}` };
    return null;
  }
  if (v.state === "DRAWING" && v.draw === "turns") return { title: "The hat is being shuffled", detail: "Your phone takes its turn while the app is open" };
  if (v.state === "MAKING" && m.role === "member" && !you.sealed)
    return { title: v.settings.who === "one" ? `Write your letter for ${honoreeOf(v)}` : `Make your ${word} for your person`, detail: `Due ${dayTime(v.sealBy)}` };
  if (v.state === "BACKUP" && v.settings.miss === "backup" && (you.sealed || isHost(m, v))) return { title: "A piece is missing. Step in?", detail: v.promiseAmount === "0" ? "Make one as a kindness" : "A backup maker is paid on delivery" };
  if (v.state === "OPENED" && !opened(v.cid)) return { title: "It's open", detail: "Break the seal" };
  return null;
}

/** One line on where a circle is, for its card. */
export function status(v: CircleView) {
  const { count: n, sealed } = writersOf(v);
  switch (v.state) {
    case "OPEN": return v.settings.who === "one" ? `${n} writing` : `${n} in`;
    case "DRAWING": return v.draw === "turns" ? "Shuffling the hat" : "Locking the draw";
    case "MAKING": return `${sealed} of ${n} sealed`;
    case "BACKUP": return "Backups being made";
    case "WAITING": return sealed === n ? "All sealed" : "Sealing closed";
    case "OPENED": return "Opened";
    default: return "Cancelled";
  }
}

const OPENED_KEY = (cid: string) => `handover.opened.${cid}`;
export const opened = (cid: string) => localStorage.getItem(OPENED_KEY(cid)) === "1";
export const markOpened = (cid: string) => localStorage.setItem(OPENED_KEY(cid), "1");

// ---------- pieces as bytes ----------

const te = new TextEncoder(), td = new TextDecoder();
export const MAX_FILE = 10 * 1024 * 1024;
export type Draft = { mode: "write" | "file" | "link"; title: string; text: string; link: string; file: File | null; hint: string; /** Send your maker page along. Unset: only if it has your circle name. */ maker?: boolean };
export const emptyDraft = (mode: Draft["mode"] = "write"): Draft => ({ mode, title: "", text: "", link: "", file: null, hint: "" });

export function draftReady(d: Draft) {
  if (d.mode === "write") return d.text.trim().length >= 20;
  if (d.mode === "link") return /^https?:\/\/\S+\.\S+/.test(d.link.trim());
  return !!d.file && d.file.size <= MAX_FILE;
}

export async function draftPiece(d: Draft): Promise<{ content: Uint8Array; name?: string; type: string }> {
  const name = d.title.trim() || undefined;
  if (d.mode === "write") return { content: te.encode(d.text), name, type: "text/plain" };
  if (d.mode === "link") return { content: te.encode(d.link.trim()), name, type: "text/uri-list" };
  const f = d.file!;
  if (f.size > MAX_FILE) throw new Error("Files can be up to 10 MB.");
  return { content: new Uint8Array(await f.arrayBuffer()), name: name ?? f.name, type: f.type || "application/octet-stream" };
}

export const textOf = (b: Uint8Array) => td.decode(b);
export function safeLink(b: Uint8Array): string | null {
  const t = td.decode(b).trim();
  try {
    const u = new URL(t);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

// ---------- your record (§4.10.5) ----------

/** The hub counts a circle toward a lower promise only if it had at least this many makers (§4.10.6). */
const RECORD_MIN_MEMBERS = 4;

export interface RecordEntryHere {
  m: Member; statement: ShowedUpStatement; name: string;
  /** Counts toward a lower promise: the circle had a promise and enough people, and you didn't host it. */
  counts: boolean;
}

/**
 * Memberships on this device whose piece was sealed on time, newest first, each with the hub's
 * signed statement. A statement is fetched once a circle has opened, then kept with the membership.
 */
export async function myRecord(): Promise<RecordEntryHere[]> {
  const out: RecordEntryHere[] = [];
  for (const cid of await myCids()) {
    if (gone.has(cid)) continue;
    try {
      const m = await memberFor(cid);
      if (m.role !== "member") continue;
      const v = views.get(cid) ?? (await m.view());
      if (v.state !== "OPENED" || !(m.showedUpStatement || me(m, v)?.sealed)) continue;
      const statement = m.showedUpStatement ?? (await m.showedUp());
      const makers = v.members.filter((x) => x.role === "member" && x.state === "IN").length;
      out.push({ m, statement, name: v.name, counts: BigInt(v.promiseAmount) > 0n && makers >= RECORD_MIN_MEMBERS && !isHost(m, v) });
    } catch { /* a circle that can't be read now doesn't count yet */ }
  }
  return out.sort((a, b) => b.statement.sealedAt - a.statement.sealedAt);
}

// ---------- rounds of one circle (§4.10.3) ----------

export interface Round {
  cid: string; name: string; state: string; opensAt: number;
  /** Null for a round this device isn't in. */
  m: Member | null;
  /** The newest round's invite, if you aren't in it yet. */
  invite?: string;
}

/** Every round of this circle, oldest first. Letters started from a circle aren't a round of it. */
export async function roundsOf(m: Member, v: CircleView): Promise<Round[]> {
  const mine = new Set(await myCids());
  const entry = async (x: CircleView): Promise<Round> => ({ cid: x.cid, name: x.name, state: x.state, opensAt: x.opensAt, m: mine.has(x.cid) ? await memberFor(x.cid).catch(() => null) : null });
  const out = [await entry(v)];
  const seen = new Set<string>([v.cid]);
  for (let cur = v; cur.after && !seen.has(cur.after);) {
    const prev = await api.circles.view(cur.after);
    if (!prev.runsAgain || prev.settings.who !== cur.settings.who) break;
    seen.add(prev.cid);
    out.unshift(await entry(prev));
    cur = prev;
  }
  for (let cur: Member | null = m; cur?.circleKey;) {
    const next = await cur.nextRound().catch(() => null);
    if (!next) break;
    const pub = await api.circles.byCode(next.code);
    if (seen.has(pub.cid)) break;
    seen.add(pub.cid);
    const here = mine.has(pub.cid) ? await memberFor(pub.cid).catch(() => null) : null;
    out.push({ cid: pub.cid, name: pub.name, state: pub.state, opensAt: pub.opensAt, m: here, ...(here ? {} : { invite: `#/c/${next.code}/${next.circleKey}` }) });
    cur = here;
  }
  return out;
}

// ---------- your maker account ----------

/**
 * The maker account on this device, which a backup is paid into. A member taking a paid backup
 * without one gets one made under their circle name.
 */
export async function myMaker(make: false): Promise<Deliverer | null>;
export async function myMaker(make: true, handle: string): Promise<Deliverer>;
export async function myMaker(make: boolean, handle?: string): Promise<Deliverer | null> {
  const keys = await store.keys("deliverer/");
  if (keys.length) return Deliverer.load(api, store, invoicer(), keys[0].slice("deliverer/".length), { currency: CURRENCY });
  if (!make) return null;
  return Deliverer.create(api, store, invoicer(), { handle: handle!, displayName: handle! }, { currency: CURRENCY });
}

/** This device's maker page, if it has something on offer: what "ask them for something" can open. */
export async function myMakerPage(): Promise<string | null> {
  const d = await myMaker(false).catch(() => null);
  if (!d) return null;
  const p = await api.profile(d.handle).catch(() => null);
  return p?.offers.some((o) => !o.goal) ? d.handle : null;
}

/** The promise didn't go through, but the seat is kept: gives the page that says why and where it can be finished. */
export function promiseLater(m: Member, kept: string) {
  toast(`${kept}. One step left: your promise.`);
  return `#/circle/${m.cid}`;
}
