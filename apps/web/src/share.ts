// Sharing a link: an invitation with the link's QR code as its stamp. One link is shown at a
// time, so the one meant for the writers can't be sent to the person they're writing to.
import { choices, dialog, h, icon, s, toast, type Kid } from "./dom.ts";
import { isLocal } from "./env.ts";
import { qr, sealRadius, underSeal } from "./qr.ts";

export interface Share {
  link: string;
  /** The invitation's small line, name and detail. */
  top?: string;
  title: string;
  detail?: string;
  /** What goes in the message, before the link. */
  text: string;
  /** Who it's for, when there's more than one link. */
  tab?: string;
  note?: Kid;
}

/** The QR code as a postage stamp: wine on white in both themes, so any camera can read it. */
export function stamp(link: string, label: string) {
  const q = qr(link), n = q.size, quiet = 4, edge = 2.6, W = n + (quiet + edge) * 2, o = quiet + edge;
  let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n;) {
    if (!q.dark[y][x] || underSeal(n, x, y)) { x++; continue; }
    let e = x;
    while (e < n && q.dark[y][e] && !underSeal(n, e, y)) e++;
    d += `M${x + o} ${y + o}h${e - x}v1h${x - e}z`;
    x = e;
  }
  // The perforated edge: half circles bitten out of each side.
  const bites = 13, step = W / bites, r = step * .28, flat = (step - 2 * r) / 2;
  const side = (dx: number, dy: number) => Array.from({ length: bites }, () =>
    `l${dx * flat} ${dy * flat}a${r} ${r} 0 0 0 ${dx * 2 * r} ${dy * 2 * r}l${dx * flat} ${dy * flat}`).join("");
  const c = W / 2, sr = sealRadius(n) - .9;
  return s("svg", { class: "stamp-qr", viewBox: `0 0 ${W} ${W}`, role: "img", "aria-label": label },
    s("path", { d: `M0 0${side(1, 0)}${side(0, 1)}${side(-1, 0)}${side(0, -1)}z`, fill: "#fff" }),
    s("path", { d, fill: "#2A0B14", "shape-rendering": "crispEdges" }),
    s("circle", { cx: c, cy: c, r: sr, fill: "#B3122E" }),
    s("circle", { cx: c, cy: c, r: sr * .42, fill: "none", stroke: "#fff", "stroke-width": sr * .16 }),
    s("path", { d: [[0, -1], [0, 1], [-1, 0], [1, 0]].map(([x, y]) => `M${c + x * sr * .56} ${c + y * sr * .56}L${c + x * sr * .78} ${c + y * sr * .78}`).join(""), stroke: "#fff", "stroke-width": sr * .16, "stroke-linecap": "round" }));
}

async function copy(text: string, said: string) {
  try { await navigator.clipboard.writeText(text); toast(said); }
  catch { prompt("Copy this:", text); }
}

const LOCAL = "Test version: this link opens only on this computer, so a phone can't follow it yet.";

function big(x: Share) {
  dialog(x.title, (close) => [
    h("p", { class: "muted" }, "Point a phone's camera at it to open the link."),
    h("div", { class: "qr-big" }, stamp(x.link, `QR code for ${x.title}`)),
    isLocal ? h("p", { class: "small muted" }, LOCAL) : null,
    h("button", { class: "btn alt", type: "button", onclick: close }, "Close"),
  ]);
}

function card(x: Share) {
  const message = `${x.text}\n${x.link}`;
  const canSend = typeof navigator.share === "function";
  return [
    h("div", { class: "invitation" },
      h("div", { class: "words" },
        x.top ? h("span", { class: "small muted" }, x.top) : null,
        h("strong", null, x.title),
        x.detail ? h("span", { class: "small" }, x.detail) : null),
      h("button", { class: "stampbtn", type: "button", "aria-label": `Show the QR code for ${x.title} larger`, onclick: () => big(x) }, stamp(x.link, ""))),
    h("div", { class: "row" },
      canSend
        ? h("button", { class: "btn", type: "button", onclick: () => navigator.share({ title: x.title, text: x.text, url: x.link }).catch(() => {}) }, icon("send"), "Send invite")
        : h("button", { class: "btn", type: "button", onclick: () => copy(message, "Copied. Paste it in your chat.") }, icon("copy"), "Copy invite message"),
      h("button", { class: "btn alt", type: "button", onclick: () => copy(x.link, "Link copied.") }, icon("link"), "Copy link only")),
    x.note ? h("p", { class: "small muted" }, x.note) : null,
    isLocal ? h("p", { class: "small muted" }, LOCAL) : null,
  ];
}

export function shareBlock(list: Share[]) {
  const body = h("div", { class: "share" });
  const show = (i: number) => body.replaceChildren(...card(list[i]).filter((n): n is HTMLElement => n !== null));
  show(0);
  return h("div", { class: "share" },
    list.length > 1 ? choices("Who to invite", list.map((x, i) => ({ v: i, l: x.tab ?? x.title })), 0, show) : null, body);
}

/** For pages where the link is a small part: one button that opens the QR code. */
export const qrButton = (x: Share) => h("button", { class: "btn plain slim", type: "button", onclick: () => big(x) }, icon("qr"), "Show QR code");
