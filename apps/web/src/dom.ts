// Small DOM and formatting helpers. Everything is built with textContent, never innerHTML:
// names, reviews and deliverables come from other people.
type Kid = Node | string | number | null | undefined | false | Kid[];

export type { Kid };

export function h(tag: string, props: Record<string, any> | null = null, ...kids: Kid[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el) (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  add(el, kids);
  return el;
}

function add(el: Node, kids: Kid[]) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) add(el, k);
    else el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

/** Label : value rows, like a till receipt. */
export function lines(rows: [string, Kid][]) {
  return h("dl", { class: "lines" }, rows.filter(([, v]) => v != null && v !== false).map(([k, v]) => h("div", null, h("dt", null, k), h("i"), h("dd", null, v))));
}

/** A card on the maker pages. The tone is kept for callers; in Wax every copy is the same paper. */
export function sheet(_tone: "white" | "canary" | "pink", ...kids: Kid[]) {
  return h("div", { class: "stack-copy" }, h("div", { class: "sheet" }, kids));
}

/** Asked, reserved, delivered: `done` steps are complete and the next one is in progress. */
export function track(done: number, ended?: string) {
  const steps = ["Asked", "Reserved", ended ?? "Delivered"];
  return h("ol", { class: "track" }, steps.map((s, i) => h("li", { class: ended && i === 2 ? "off" : i < done ? "done" : i === done ? "now" : "" }, s)));
}

const SHANNONS = 100_000_000n;

/** Shannons (decimal string or bigint) as CKB, without trailing zeros. */
export function ckb(shannons: string | bigint): string {
  const n = BigInt(shannons);
  const frac = (n % SHANNONS).toString().padStart(8, "0").replace(/0+$/, "");
  return `${(n / SHANNONS).toLocaleString("en-US")}${frac ? "." + frac : ""} CKB`;
}

/** For balances: two decimals at most, rounded down. The full figure goes in a title. */
export const ckbShort = (shannons: string | bigint) => ckb((BigInt(shannons) / 1_000_000n) * 1_000_000n).replace(" CKB", "");

export function parseCkb(s: string): bigint {
  const m = s.trim().match(/^(\d+)(?:\.(\d{1,8}))?$/);
  if (!m) throw new Error("Enter a price like 120 or 12.5");
  return BigInt(m[1]) * SHANNONS + BigInt((m[2] ?? "").padEnd(8, "0"));
}

export function span(sec: number): string {
  if (sec < 3600) return plural(Math.max(1, Math.round(sec / 60)), "minute");
  if (sec < 48 * 3600) return plural(Math.round(sec / 3600), "hour");
  return plural(Math.round(sec / 86400), "day");
}

/** Time left until a moment, e.g. "2 d 3 h". */
export function left(untilMs: number, from = Date.now()): string {
  const s = Math.max(0, Math.floor((untilMs - from) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
}

export const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const IRREGULAR: Record<string, string> = { person: "people" };
export const plural = (n: number, w: string) => `${n} ${n === 1 ? w : IRREGULAR[w] ?? `${w}s`}`;
export const short = (hex: string) => (hex.length > 20 ? `${hex.slice(0, 10)}…${hex.slice(-6)}` : hex);
export const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A button that runs an async action, shows it's busy, and puts any failure in `errEl`. */
export function action(label: string, fn: () => Promise<unknown> | unknown, opts: { class?: string; errEl?: HTMLElement } = {}) {
  const b = h("button", { type: "button", class: `btn ${opts.class ?? ""}` }, label) as HTMLButtonElement;
  b.addEventListener("click", async () => {
    b.disabled = true;
    if (opts.errEl) opts.errEl.textContent = "";
    try {
      await fn();
    } catch (e) {
      if (opts.errEl) opts.errEl.textContent = message(e);
      else console.error(e);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

export function copyButton(text: string, label = "Copy") {
  const b = h("button", { type: "button", class: "btn plain slim" }, label) as HTMLButtonElement;
  b.addEventListener("click", async () => {
    await navigator.clipboard.writeText(text);
    b.textContent = "Copied";
    setTimeout(() => (b.textContent = label), 1500);
  });
  return b;
}

const IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const isImage = (mime: string) => IMAGES.has(mime);

/** Shows bytes someone else sent: text as text, known image types as an image, nothing else rendered. */
export function show(mime: string, data: Uint8Array, cleanup: (fn: () => void) => void): HTMLElement | null {
  if (mime === "text/plain") return h("div", { class: "letter" }, new TextDecoder().decode(data));
  if (!isImage(mime)) return null;
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  cleanup(() => URL.revokeObjectURL(url));
  return h("img", { class: "work", src: url, alt: "" });
}

export function download(name: string, mime: string, data: Uint8Array) {
  const url = URL.createObjectURL(new Blob([data], { type: mime || "application/octet-stream" }));
  const a = h("a", { href: url, download: name }) as HTMLAnchorElement;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const SVG = "http://www.w3.org/2000/svg";
/** An SVG element; attributes set as given. */
export function s(tag: string, attrs: Record<string, string | number | null | undefined> = {}, ...kids: (Node | null | false | undefined)[]): SVGElement {
  const el = document.createElementNS(SVG, tag);
  let style = "";
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    // var() works in style, not in presentation attributes
    if ((k === "fill" || k === "stroke") && String(v).includes("var(")) style += `${k}:${v};`;
    else if (k === "style") style += String(v);
    else el.setAttribute(k, String(v));
  }
  if (style) el.setAttribute("style", style);
  for (const k of kids) if (k) el.appendChild(k);
  return el;
}

const ICONS: Record<string, [string, Record<string, string | number>][]> = {
  back: [["path", { d: "M15 18l-6-6 6-6" }]],
  lock: [["rect", { x: 5, y: 11, width: 14, height: 9, rx: 2 }], ["path", { d: "M8 11V8a4 4 0 0 1 8 0v3" }]],
  coin: [["circle", { cx: 12, cy: 12, r: 8 }], ["path", { d: "M12 8v8M9.5 10.5h4a1.5 1.5 0 0 1 0 3h-3a1.5 1.5 0 0 0 0 3h4" }]],
  ring: [["circle", { cx: 12, cy: 12, r: 7 }], ["circle", { cx: 12, cy: 5, r: 2, fill: "currentColor" }], ["circle", { cx: 18, cy: 15, r: 2, fill: "currentColor" }], ["circle", { cx: 6, cy: 15, r: 2, fill: "currentColor" }]],
  wallet: [["path", { d: "M18 8V6a1 1 0 0 0-1-1H6a2 2 0 0 0 0 4h13a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2V7" }], ["path", { d: "M16 14h.01" }]],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  eye: [["path", { d: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" }], ["circle", { cx: 12, cy: 12, r: 3 }]],
  clock: [["circle", { cx: 12, cy: 12, r: 8 }], ["path", { d: "M12 8v4l3 2" }]],
  check: [["path", { d: "M5 12l5 5 9-10" }]],
  brush: [["path", { d: "M14 4l6 6-8 8H6v-6z" }], ["path", { d: "M4 20l2-2" }]],
  gear: [["path", { d: "M10.0 5.7L10.4 2.7L13.6 2.7L14.0 5.7L15.1 6.2L17.4 4.3L19.7 6.6L17.8 8.9L18.3 10.0L21.3 10.4L21.3 13.6L18.3 14.0L17.8 15.1L19.7 17.4L17.4 19.7L15.1 17.8L14.0 18.3L13.6 21.3L10.4 21.3L10.0 18.3L8.9 17.8L6.6 19.7L4.3 17.4L6.2 15.1L5.7 14.0L2.7 13.6L2.7 10.4L5.7 10.0L6.2 8.9L4.3 6.6L6.6 4.3L8.9 6.2z" }], ["circle", { cx: 12, cy: 12, r: 2.8 }]],
  sun: [["circle", { cx: 12, cy: 12, r: 4 }], ["path", { d: "M12 2v2.5M12 19.5v2.5M2 12h2.5M19.5 12h2.5M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.100l1.8-1.8M17.3 6.7l1.8-1.8" }]],
  moon: [["path", { d: "M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a6.8 6.8 0 0 0 10.7 10.7z" }]],
  camera: [["path", { d: "M4 8h3l1.6-2.5h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" }], ["circle", { cx: 12, cy: 13, r: 3.4 }]],
  copy: [["rect", { x: 9, y: 9, width: 11, height: 11, rx: 2 }], ["path", { d: "M15 6V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h1" }]],
  link: [["path", { d: "M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" }]],
  send: [["path", { d: "M21 3L10 14M21 3l-7 18-4-7-7-4z" }]],
  qr: [["path", { d: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2M20 14v2M14 20h2M18 18h2v2" }]],
  gift: [["rect", { x: 4, y: 10, width: 16, height: 10, rx: 2 }], ["path", { d: "M3 7h18v3H3zM12 7v13M12 7c-2-4-6-3-5 0M12 7c2-4 6-3 5 0" }]],
};
export function icon(name: keyof typeof ICONS | string) {
  return s("svg", { class: "i", viewBox: "0 0 24 24", "aria-hidden": "true" }, ...(ICONS[name] ?? []).map(([t, a]) => s(t, a)));
}

/** A stable hue for a name, for its seat and avatar. */
/** Ten colours that are easy to tell apart, picked by name, so a group never comes out all one colour. */
const HUES = [208, 338, 44, 152, 268, 16, 182, 300, 84, 236];
export function hue(name: string) {
  const had = given.get(name);
  if (had != null) return had;
  let x = 2166136261;
  for (const c of name) x = Math.imul(x ^ c.charCodeAt(0), 16777619);
  x = (x ^ (x >>> 15)) >>> 0;
  // Two people only share a colour once all ten are out.
  const used = new Set([...given.values()].slice(given.size - (given.size % HUES.length)));
  while (used.has(HUES[x % HUES.length])) x++;
  given.set(name, HUES[x % HUES.length]);
  try { localStorage.setItem(TINTS, JSON.stringify([...given])); } catch { /* colours can differ next time */ }
  return given.get(name)!;
}
// Kept on this device, so people keep their colour between visits.
const TINTS = "handover.tints";
const given = new Map<string, number>((() => { try { return JSON.parse(localStorage.getItem(TINTS) ?? "[]"); } catch { return []; } })());

/** Someone's picture, or the first letter of their name until there is one. */
export function avatar(name: string, small = false, picture: string | Promise<string | null> | null = null) {
  const el = h("span", { class: `av${small ? " sm" : ""}`, style: `--h:${hue(name)}`, "aria-hidden": "true" }, (name[0] ?? "?").toUpperCase());
  const put = (src: string | null) => { if (src) el.replaceChildren(h("img", { src, alt: "", decoding: "sync" })); };
  if (picture instanceof Promise) void picture.then(put); else put(picture);
  return el;
}

/** Dates as people say them: "Sat 12 Dec, 8 pm". */
export function day(ms: number) {
  return new Date(ms).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}
export function clockTime(ms: number) {
  const d = new Date(ms), hr = d.getHours(), m = d.getMinutes();
  return `${hr % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""}\u00a0${hr < 12 ? "am" : "pm"}`;
}
export const dayTime = (ms: number) => `${day(ms)}, ${clockTime(ms)}`;

let toastTimer = 0;
/** A short message at the foot of the screen, also read out. */
export function toast(text: string) {
  const layer = document.getElementById("layer")!;
  layer.querySelector(".toast")?.remove();
  layer.appendChild(h("div", { class: "toast", role: "status" }, text));
  document.getElementById("live")!.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => layer.querySelector(".toast")?.remove(), 3600) as unknown as number;
}

/** A modal sheet. Returns a function that closes it. Escape and the scrim close it too. */
export function dialog(title: string, build: (close: () => void) => Kid[]) {
  const layer = document.getElementById("layer")!;
  const back = document.activeElement as HTMLElement | null;
  const id = `dlg${Date.now()}`;
  const close = () => { scrim.remove(); removeEventListener("keydown", esc); removeEventListener("hashchange", close); back?.focus?.(); };
  const esc = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
  const box = h("div", { class: "card dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": id }, h("h2", { id }, title), build(close));
  const scrim = h("div", { class: "scrim", onclick: (e: Event) => { if (e.target === scrim) close(); } }, box);
  layer.appendChild(scrim);
  addEventListener("keydown", esc);
  addEventListener("hashchange", close); // going back on a phone leaves the box behind otherwise
  (box.querySelector("button, input, textarea, a") as HTMLElement | null)?.focus();
  return close;
}

/** A field with its label. */
export function field(label: string, input: HTMLElement, help?: Kid) {
  if (!input.id) input.id = `f${Math.random().toString(36).slice(2, 8)}`;
  return h("div", { class: "field" }, h("label", { class: "lb", for: input.id }, label), input, help ? h("small", null, help) : null);
}

/** A row of choices, one pressed. `later` choices show but can't be picked. */
export function choices<T extends string | number>(label: string, opts: { v: T; l: string; later?: boolean; off?: boolean }[], value: T, set: (v: T) => void) {
  const g = h("div", { class: "seg", role: "group", "aria-label": label });
  const paint = (cur: T) => {
    g.replaceChildren(...opts.map((o) => h("button", {
      type: "button", class: "opt", "aria-pressed": String(o.v === cur), disabled: o.later || o.off,
      onclick: () => { set(o.v); paint(o.v); },
    }, o.l, o.later ? h("span", { class: "later" }, "Coming later") : null)));
  };
  paint(value);
  return g;
}
