// Hash router and shell. Each page builds its own DOM and registers cleanups (timers,
// subscriptions, blob URLs). The circles tick in the background on every page.
import { onChange, startTicker } from "./circles.ts";
import { h, hue, icon, message, toast } from "./dom.ts";
import { clockOff, isLocal, myName, syncHub } from "./env.ts";
import { about } from "./pages/about.ts";
import { ask, profile, receipt, request, requests } from "./pages/buyer.ts";
import { circlePage } from "./pages/circle.ts";
import { walletButton } from "./pages/connect.ts";
import { myFace } from "./pictures.ts";
import { home } from "./pages/home.ts";
import { join } from "./pages/join.ts";
import { money } from "./pages/money.ts";
import { proof } from "./pages/proof.ts";
import { settings } from "./pages/settings.ts";
import { invitePage, start } from "./pages/start.ts";
import { studio } from "./pages/studio.ts";
import { backFromJoyId, finishJoyId, startWallet } from "./wallet.ts";
import { paintBar, setTheme, theme } from "./theme.ts";

export interface Ctx {
  cleanup(fn: () => void): void;
  refresh(): void;
  /** The test bar's button for this page (this computer only). */
  testAction(label: string, fn: () => Promise<void>): void;
}
export type Page = (args: string[], ctx: Ctx) => Promise<(Node | null)[]>;

const HANDLE = "@([a-z0-9_]{2,32})";
const HEX = "(0x[0-9a-f]+)";
const routes: [RegExp, Page, string][] = [
  [/^\/?$/, home, "home"],
  [/^\/new$/, start, "new"],
  [/^\/new\/(exchange|gifts|feedback|letters|own)$/, start, "new"],
  [new RegExp(`^/new/invite/${HEX}$`), invitePage, "new"],
  [/^\/c\/([A-Za-z0-9_-]+)\/for\/([A-Za-z0-9_-]+)$/, (a, c) => join([a[0], "", a[1]], c), "home"],
  [/^\/c\/([A-Za-z0-9_-]+)(?:\/(0x[0-9a-f]{64}))?$/, join, "home"],
  [new RegExp(`^/circle/${HEX}(?:\\?(.*))?$`), circlePage, "home"],
  [/^\/money$/, money, "money"],
  [/^\/proof(?:\/([A-Za-z0-9_-]+))?$/, proof, "money"],
  [/^\/settings$/, settings, "settings"],
  [/^\/about$/, about, "about"],
  [/^\/makers$/, studio, "makers"],
  [/^\/studio$/, studio, "makers"],
  [/^\/requests$/, requests, "makers"],
  [new RegExp(`^/${HANDLE}$`), profile, "makers"],
  [new RegExp(`^/${HANDLE}/ask/(\\d+)$`), ask, "makers"],
  [/^\/r\/(\d+)$/, request, "makers"],
  [/^\/receipt\/(\d+)$/, receipt, "makers"],
];

const NAV: [string, string, string, string][] = [
  ["home", "#/", "Circles", "ring"],
  ["new", "#/new", "Start a circle", "plus"],
  ["money", "#/money", "Money", "coin"],
  ["makers", "#/makers", "Makers", "brush"],
];

const app = document.getElementById("app")!;
const testbar = document.getElementById("testbar")!;
let cleanups: (() => void)[] = [];
let turn = 0;
let shown: string | null = null;

function themeButton() {
  const b = h("button", { class: "btn ghost sm iconbtn", type: "button" });
  const paint = () => {
    const to = theme() === "dark" ? "light" : "dark";
    b.replaceChildren(icon(to === "dark" ? "moon" : "sun"));
    b.title = `Switch to ${to} colours`;
    b.setAttribute("aria-label", b.title);
  };
  b.addEventListener("click", () => { setTheme(theme() === "dark" ? "light" : "dark"); paint(); });
  paint();
  return b;
}

function chrome(section: string) {
  const tabs = () => NAV.map(([id, href, label, ic]) => h("a", { class: "tab", href, "aria-current": id === section ? "page" : null }, icon(ic), h("span", null, label)));
  document.getElementById("tabs")!.replaceChildren(...tabs());
  document.getElementById("tabbar")!.replaceChildren(...tabs());
  const name = myName();
  document.getElementById("me")!.replaceChildren(...[
    walletButton(),
    themeButton(),
    // Once you have a name, the circle with your picture or letter opens Settings instead.
    name ? null : h("a", { class: "btn ghost sm iconbtn", title: "Settings", href: "#/settings", "aria-current": section === "settings" ? "page" : null }, icon("gear"), h("span", { class: "sr" }, "Settings")),
    name ? h("a", { href: "#/settings", class: "av", style: `--h:${hue(name)}`, title: "Settings", "aria-label": `Settings, ${name}`, "aria-current": section === "settings" ? "page" : null, id: "you" }) : null,
  ].filter((x) => x !== null));
  you();
}

/** Your picture in the corner, or your letter. Changes as soon as you pick another. */
function you() {
  const el = document.getElementById("you"), face = myFace();
  if (!el || el.dataset.face === (face ?? "")) return;
  el.dataset.face = face ?? "";
  el.replaceChildren(face ? h("img", { src: face, alt: "" }) : myName()[0].toUpperCase());
}
onChange(you);

function setTest(label?: string, fn?: () => Promise<void>) {
  if (!isLocal) return;
  testbar.hidden = false;
  const b = label && fn ? h("button", { type: "button" }, label) as HTMLButtonElement : null;
  b?.addEventListener("click", async () => {
    b.disabled = true;
    try { await fn!(); } catch (e) { alert(message(e)); } finally { b.disabled = false; }
  });
  testbar.replaceChildren(h("span", null, h("b", null, "Test version. "), "Test money on this computer. Circles' dates are days apart, so this bar can move their clock ahead."), ...(b ? [b] : []));
}

/** How long a page may take before the old one makes way for a sign that it's coming. */
const PATIENCE_MS = 150;
const waiting = () => h("div", { class: "waiting", role: "status" }, h("span", { class: "sr" }, "One moment…"), h("i", null), h("i", null), h("i", null));

async function render() {
  const mine = ++turn;
  for (const fn of cleanups.splice(0)) fn();
  const path = decodeURIComponent(location.hash.slice(1)) || "/";
  const hit = routes.map(([re, page, section]) => ({ m: path.match(re), page, section })).find((r) => r.m);
  chrome(hit?.section ?? "");
  setTest();
  const ctx: Ctx = {
    cleanup: (fn) => (mine === turn ? cleanups.push(fn) : fn()),
    refresh: render,
    testAction: (label, fn) => { if (mine === turn) setTest(label, fn); },
  };
  // A page redrawing itself stays up until the new one is ready. Going somewhere else shouldn't look stuck.
  const moved = path !== shown;
  shown = path;
  const slow = setTimeout(() => { if (moved && mine === turn) { app.replaceChildren(waiting()); window.scrollTo(0, 0); } }, app.querySelector(".loading") ? 0 : PATIENCE_MS);
  let nodes: (Node | null)[];
  try {
    if (!hit) throw new Error("There's no page at this address.");
    nodes = await hit.page(hit.m!.slice(1).map((x) => x ?? ""), ctx);
  } catch (e) {
    console.error(e);
    nodes = [h("div", { class: "page-head" }, h("div", null, h("h1", null, "That didn't work."), h("p", null, message(e)))), h("a", { class: "btn alt", href: "#/" }, "Back to your circles")];
  }
  clearTimeout(slow);
  if (mine !== turn) return;
  let swapped = false;
  const swap = () => {
    if (swapped) return;
    swapped = true;
    app.replaceChildren(...nodes.filter((x): x is Node => x !== null));
    window.scrollTo(0, 0);
    (app.querySelector("h1") as HTMLElement | null)?.setAttribute("tabindex", "-1");
  };
  if ((document as any).startViewTransition && document.visibilityState === "visible" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const t = (document as any).startViewTransition(swap);
    t.ready.catch(() => {});
    t.finished.catch(() => {});
    // The transition waits for a frame, which a background tab may not get for a while: the page
    // mustn't wait with it.
    setTimeout(() => { if (!swapped) { t.skipTransition?.(); swap(); } }, 300);
  } else swap();
}

// JoyID and the approval page come back to /index.html, which is the same page as the plain address.
if (location.pathname === "/index.html") history.replaceState(null, "", `/${location.search}${location.hash}`);
if (backFromJoyId()) {
  const said = await finishJoyId().catch((e) => { console.error(e); return message(e); });
  if (said) toast(said);
}
addEventListener("hashchange", render);
// The hub's clock first, since pages offer dates from it. If the hub is slow, the page doesn't wait
// long, and a device whose clock was right last time doesn't wait at all.
const CLOCK_KEY = "handover.clock";
const synced = syncHub().then((heard) => { if (heard) localStorage.setItem(CLOCK_KEY, clockOff() ? "off" : "right"); });
if (isLocal || localStorage.getItem(CLOCK_KEY) !== "right") await Promise.race([synced, new Promise((r) => setTimeout(r, 1500))]);
// The wallet is a big download the first time, so what the person came to see goes first.
await Promise.race([render(), new Promise((r) => setTimeout(r, 3000))]);
startWallet();
startTicker();
paintBar();
