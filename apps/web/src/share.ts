// Sharing a link: an invitation with the link's QR code as its stamp. One link is shown at a
// time, so the one meant for the writers can't be sent to the person they're writing to.
import { choices, dialog, h, icon, s, toast, type Kid } from "./dom.ts";
import { linksTravel } from "./env.ts";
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

/** The mark from logo.svg, in its own 64-unit square. */
const logo = () => [
  ...[[32, 32, 26], [16, 18, 10], [47, 15, 9], [52, 42, 9], [25, 52, 9]].map(([cx, cy, r]) => s("circle", { cx, cy, r, fill: "#B01C33" })),
  s("circle", { cx: 32, cy: 32, r: 20.5, fill: "#C42A43" }),
  s("path", { fill: "#FFF3EE", d: "M19 20h11v2.5h-2.6v19H30V44H19v-2.5h2.6v-19H19zM34 20h11v2.5h-2.6v19H45V44H34v-2.5h2.6v-19H34zM26 34c4-6 8 2 12.5-4v3.5c-4.5 6-8.5-2-12.5 4z" }),
];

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
    s("g", { transform: `translate(${c - sr} ${c - sr}) scale(${sr / 32})` }, ...logo()));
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
    linksTravel() ? null : h("p", { class: "small muted" }, LOCAL),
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
    linksTravel() ? null : h("p", { class: "small muted" }, LOCAL),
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
