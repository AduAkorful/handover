// Connecting a wallet, adding money to it, and taking it all back. One button for everyone:
// what runs underneath never shows.
import { action, ckb, ckbShort, copyButton, dialog, field, h, icon, message, parseCkb, toast } from "../dom.ts";
import type { RoomView } from "../../../../packages/client/src/index.ts";
import { isLocal } from "../env.ts";
import type { Ctx } from "../main.ts";
import { addMoney, type Connection, connection, connectJoyId, connectTest, costOf, disconnect, homeBalance, onWallet, type Status, testMoneyForJoyId, walletPubkey, walletStatus } from "../wallet.ts";

const TEST_CKB = 400;
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

const homeName = (c: Connection) => (c.kind === "joyid" ? "JoyID" : "test wallet");
const BALANCE_MS = 30_000;

/** What was last seen in the person's own wallet, so it shows at once the next time. */
let homeHas: bigint | null = null;
/** An amount that fills itself in: what's in the person's own wallet, apart from what they've added here. */
function homeAmount() {
  const el = h("span", { class: "amt" }, homeHas === null ? "Checking…" : ckb(homeHas));
  const look = () => homeBalance().then((n) => { homeHas = n; el.textContent = ckb(n); },
    (e) => { console.error(e); if (homeHas === null) el.textContent = "Couldn't check"; });
  void look();
  return { el, look };
}
const addressRow = (c: Connection) => h("div", { class: "addr" },
  h("span", { class: "grow" }, h("span", { class: "small muted" }, `${c.kind === "joyid" ? "JoyID" : "Test wallet"} address`), h("br"), h("span", { title: c.home }, short(c.home))),
  copyButton(c.home, "Copy address"));

export const connectButton = () => h("button", { class: "btn sm", type: "button", onclick: connect }, "Connect", h("span", { class: "more" }, " wallet"));

export function connect() {
  const err = h("p", { class: "err", role: "alert" });
  dialog("Connect your wallet", (close) => [
    h("p", null, "Use JoyID, a CKB wallet that opens with your fingerprint or face. If you don't have one yet, JoyID makes it for you on the next screen."),
    h("p", { class: "small muted" }, "Connecting doesn't move any money. You choose how much to add after."),
    err,
    action("Continue with JoyID", connectJoyId, { errEl: err }),
    isLocal ? action("Use a test wallet", async () => { await connectTest(); location.hash = "#/money"; location.reload(); }, { class: "alt", errEl: err }) : null,
    h("button", { class: "btn plain", type: "button", onclick: close }, "Not now"),
  ]);
}

const SAYS: Record<Status["phase"], string> = {
  starting: "Opening your wallet…",
  empty: "Nothing added yet. Add some money from your wallet to make promises with.",
  arriving: "Your money is on its way. This usually takes a minute or two. Keep this page open.",
  opening: "Your money arrived and is being made ready. A minute or two more. Keep this page open.",
  ready: "Ready to use.",
  returning: "Sending everything back to your wallet. Keep this page open until it's done, a few minutes.",
  trouble: "Something needs your attention.",
};

/** The connected wallet on the Money page. It keeps itself up to date. */
export function walletCard(ctx: Ctx) {
  const c = connection();
  if (!c) return h("div", { class: "card pad", style: "display:grid;gap:12px;align-content:start" },
    h("p", { class: "lb", style: "margin:0" }, "Your wallet"),
    h("p", { style: "margin:0" }, "Connect a wallet to make promises and get paid."),
    h("div", { class: "row" }, connectButton()));
  const card = h("div", { class: "card pad", style: "display:grid;gap:10px;align-content:start" });
  const has = homeAmount(), address = addressRow(c);
  const timer = setInterval(has.look, BALANCE_MS);
  ctx.cleanup(() => clearInterval(timer));
  const own = h("div", { class: "own" },
    h("div", { class: "addr" }, h("span", { class: "grow" }, `In your ${homeName(c)}`), has.el), address);
  let phase = walletStatus().phase;
  const paint = () => {
    if (walletStatus().phase !== phase) { phase = walletStatus().phase; void has.look(); }
    const s = walletStatus(), settled = s.phase === "ready" || s.phase === "empty";
    card.replaceChildren(...[
      h("p", { class: "lb", style: "margin:0" }, "Ready to use"),
      h("div", { class: "big", title: ckb(s.ready) }, s.phase === "starting" ? "—" : ckbShort(s.ready), h("small", null, "CKB")),
      s.phase === "ready" ? null : h("p", { class: settled ? "small muted" : "note", role: "status", style: "margin:0" }, settled ? null : icon("clock"), h("span", null, s.note ?? SAYS[s.phase])),
      settled ? h("div", { class: "row" }, h("button", { class: s.phase === "empty" ? "btn sm" : "btn alt sm", type: "button", onclick: add }, icon("plus"), "Add money"),
        h("button", { class: "btn plain sm", type: "button", onclick: openWallet }, "Disconnect")) : null,
      own,
    ].filter((x): x is HTMLElement => !!x));
  };
  paint();
  ctx.cleanup(onWallet(paint));
  return card;
}

/**
 * Being paid takes room in the wallet, which the hub puts in once there's something to pay. Shows
 * nothing unless this person is owed more than their wallet can take in. `ask` names the wallet to
 * the hub as theirs and says what's missing.
 */
export function payReady(clean: (fn: () => void) => void, ask: (pubkey: string) => Promise<RoomView>, then?: () => void) {
  const slot = h("div", { style: "display:contents" });
  if (!connection()) return slot;
  const joy = connection()!.kind === "joyid";
  let phase: Status["phase"] | null = null, making = false;
  const note = (t: string) => slot.replaceChildren(h("p", { class: "note", role: "status" }, icon("clock"), h("span", null, t)));
  const look = async () => {
    const was = phase;
    phase = walletStatus().phase;
    if (phase === was) return;
    if (phase === "arriving" || phase === "opening") { making = true; return note("Getting your wallet ready to be paid. This takes a few minutes. Keep this page open."); }
    if (phase !== "ready" && phase !== "empty") return slot.replaceChildren();
    const r = await walletPubkey().then(ask);
    const short = BigInt(r.short);
    if (short === 0n) {
      if (BigInt(r.owed) > 0n) slot.replaceChildren(h("p", { class: "note" }, icon("check"), h("span", null, "Your wallet is ready to be paid.")));
      else slot.replaceChildren();
      if (making) then?.();
      making = false;
      return;
    }
    if (!r.able) return note(`You're owed ${ckb(r.owed)}, and Handover can't make that much room in your wallet right now. Your money stays set aside. Try again later.`);
    const { total } = await costOf(0n);
    const err = h("p", { class: "err", role: "alert" });
    slot.replaceChildren(h("div", { class: "card pad", style: "display:grid;gap:10px;justify-items:start" },
      h("h3", null, "Get ready to be paid"),
      h("p", { style: "margin:0" }, `You're owed ${ckb(r.owed)}, and your wallet needs room for ${short === BigInt(r.owed) ? "it" : `${ckb(short)} of it`}. `,
        total > 0n ? `That takes about ${ckbShort(total)} CKB from your ${joy ? "JoyID" : "test wallet"}, which comes back when you disconnect, less small network fees.` : "You already have what that takes."),
      err,
      action("Get ready to be paid", async () => { await addMoney(0n); toast("Getting your wallet ready."); }, { errEl: err })));
  };
  const safely = () => void look().catch((e) => { console.error(e); phase = null; });
  safely();
  clean(onWallet(safely));
  return slot;
}

/** Add money from the person's own wallet, with everything it will take shown before they approve. */
function add() {
  const joy = connection()!.kind === "joyid";
  const amount = h("input", { class: "in", inputmode: "decimal", placeholder: "e.g. 50" }) as HTMLInputElement;
  const err = h("p", { class: "err", role: "alert" });
  const bill = h("ul", { class: "list" });
  const has = homeAmount();
  let turn = 0;
  const show = async () => {
    const mine = ++turn;
    let n = 0n;
    try { n = parseCkb(amount.value || "0"); } catch { /* still typing */ }
    const c = await costOf(n).catch((e) => { console.error(e); return null; });
    if (mine !== turn || !c) return;
    const line = (what: string, why: string | null, v: string) => h("li", null, h("span", { class: "grow" }, what, why ? [h("br"), h("span", { class: "small muted" }, why)] : null), h("span", { class: "amt" }, v));
    bill.replaceChildren(
      h("li", null, h("span", { class: "grow" }, joy ? "In your JoyID now" : "In your test wallet now"), has.el),
      line("Yours to use", null, ckb(c.amount)),
      line("Kept while you're connected", "Comes back when you disconnect, less small network fees.", ckb(c.kept)),
      ...(c.here > 0n ? [line("Already in Handover", "Left from last time, so it's used first.", `−${ckb(c.here)}`)] : []),
      line(joy ? "Leaves your JoyID" : "Leaves your test wallet", null, ckb(c.total)));
  };
  amount.addEventListener("input", show);
  void show();
  dialog("Add money", (close) => [
    field("How much do you want to use?", amount, "In CKB."),
    bill, err,
    h("div", { class: "row" },
      action(joy ? "Continue to JoyID" : "Add it", async () => {
        let n = 0n;
        try { n = parseCkb(amount.value); } catch { /* said below */ }
        if (n <= 0n) throw new Error("Enter an amount in CKB.");
        await addMoney(n);
        close();
        toast("Your money is on its way.");
      }, { errEl: err }),
      h("button", { class: "btn plain", type: "button", onclick: close }, "Cancel")),
    joy && isLocal ? action(`Send ${TEST_CKB} test CKB to your JoyID first`, async () => { await testMoneyForJoyId(TEST_CKB); toast(`${TEST_CKB} test CKB sent to your JoyID.`); }, { class: "plain", errEl: err }) : null,
  ]);
  amount.focus();
}

/** Which wallet is connected, and the way out. In Settings and behind the wallet button. */
function walletDetails(c: Connection) {
  const err = h("p", { class: "err", role: "alert" });
  const home = homeName(c);
  const text = [
    h("p", { style: "margin:0" }, homeAmount().el, ` in your ${home}`),
    addressRow(c),
    h("p", { class: "small muted", style: "margin:0" }, `Disconnecting sends everything back to your ${home}, less small network fees. If you've added money, keep Handover open for the few minutes that takes.`),
    h("p", { class: "small muted", style: "margin:0" }, "Your money in Handover is kept in this browser, and only moves while Handover is open. Circles run on their dates without you, but a returned promise reaches your wallet the next time you open Handover. Disconnect before clearing this browser's data."),
    err,
  ];
  const out = action("Disconnect wallet", async () => {
    await disconnect();
    location.hash = "#/money"; // where it shows the money going back
  }, { class: "alt", errEl: err });
  return { text, out };
}

/** Always in the header: the way in, then the connected wallet and the way out. */
export function walletButton() {
  return connection() ? h("button", { class: "btn alt sm walletbtn", type: "button", "aria-label": "Your wallet, connected", title: "Your wallet", onclick: openWallet }, icon("wallet"), h("span", null, "Wallet")) : connectButton();
}

function openWallet() {
  const c = connection();
  if (!c) return connect();
  const now = h("div", { style: "display:grid;gap:6px" });
  const { text, out } = walletDetails(c);
  const paint = () => {
    const s = walletStatus(), settled = s.phase === "ready" || s.phase === "empty";
    now.replaceChildren(settled
      ? h("p", { style: "margin:0" }, h("b", null, ckb(s.ready)), " ready to use")
      : h("p", { class: "note", role: "status", style: "margin:0" }, icon("clock"), h("span", null, s.note ?? SAYS[s.phase])));
    for (const el of [...text, out]) el.style.display = s.phase === "returning" ? "none" : "";
  };
  paint();
  const off = onWallet(() => (now.isConnected ? paint() : off()));
  const close = dialog("Your wallet", (shut) => [now, text, h("div", { class: "row" }, out, h("button", { class: "btn plain", type: "button", onclick: shut }, "Close"))]);
  out.addEventListener("click", () => {
    // Already on the Money page, nothing navigates, so close once it's under way.
    const done = onWallet(() => { if (walletStatus().phase === "returning") { done(); close(); } });
  });
}

/** The wallet's place in Settings. */
export function walletSettings() {
  const c = connection(), mine = c && walletDetails(c);
  return h("div", { class: "card pad", style: "margin-top:22px;display:grid;gap:12px;justify-items:start" },
    h("h2", null, "Your wallet"),
    mine ? [mine.text, mine.out] : [
      h("p", { class: "muted", style: "margin:0" }, isLocal ? "None connected. Until you connect one, the test version uses shared test money on this computer." : "None connected."),
      connectButton()]);
}
