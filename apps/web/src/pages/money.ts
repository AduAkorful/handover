// Money: what's ready to use, what's set aside in promises (and when each comes back), and your
// history, with your record of pieces made on time.
import { summarizeRecord } from "../../../../packages/client/src/index.ts";
import { newSecret32 } from "../../../../packages/crypto/src/circles.ts";
import { toHex } from "../../../../packages/crypto/src/handover.ts";
import { lastView, memberFor, myCids, myRecord, onChange } from "../circles.ts";
import { action, ckb, ckbShort, copyButton, day, dialog, field, h, icon, parseCkb, plural, toast } from "../dom.ts";
import type { FiberClient } from "../../../../packages/fiber-rpc/src/index.ts";
import { api, CURRENCY, isLocal, payNode } from "../env.ts";
import { connection } from "../wallet.ts";
import { connectButton, walletCard } from "./connect.ts";
import type { Page } from "../main.ts";
import { stamp } from "../share.ts";
import { shareProof } from "./proof.ts";

const SET_ASIDE = new Set(["AWAITING_PAYMENT", "HELD", "KEEPING", "RETURNING"]);

export const money: Page = async (_, ctx) => {
  ctx.cleanup(onChange(() => ctx.refresh()));
  const n = connection() ? null : payNode(); // a connected wallet draws its own card
  let ready: bigint | null = null;
  if (n) {
    try { ready = (await n.listChannels()).reduce((x, c) => x + (c.state === "ChannelReady" ? c.canSend : 0n), 0n); } catch { ready = null; }
  }

  const recorded = myRecord();
  // The hub's name is only needed to check a record.
  const summed = recorded.then(async (record) => {
    const hub = record.length ? await api.hub().catch(() => null) : null;
    return summarizeRecord(record.map((r) => r.statement), hub?.publicKey ?? undefined);
  });
  const rows = (await Promise.all((await myCids()).map(async (cid) => {
    try {
      const m = await memberFor(cid);
      const v = lastView(cid) ?? (await m.view());
      return v.promise && BigInt(v.promise.amount) > 0n ? { cid, v, pr: v.promise } : null;
    } catch {
      return null;
    }
  }))).filter((x) => !!x);
  const aside = rows.filter((r) => SET_ASIDE.has(r.pr.state));
  const past = rows.filter((r) => !SET_ASIDE.has(r.pr.state) && r.pr.state !== "CREATED");
  const total = aside.reduce((n, r) => n + BigInt(r.pr.amount), 0n);

  const record = await recorded, sum = await summed;

  const when = (r: (typeof rows)[number]) => ({
    AWAITING_PAYMENT: "Waiting for you to set it aside", HELD: `Back by itself when sealing closes, ${day(r.v.sealBy)}, if yours is sealed`,
    KEEPING: "Being kept: yours wasn't sealed in time", RETURNING: "Coming back now",
    RETURNED: "Came back to you", KEPT: "Kept: yours wasn't sealed in time", PAYING_ON: "Paying it on", PAID_ON: r.v.settings.miss === "pot" ? "Went to the group pot" : "Paid a backup maker",
    ABANDONED: "Never set aside",
  } as Record<string, string>)[r.pr.state] ?? r.pr.state;
  const line = (r: (typeof rows)[number]) => h("li", null,
    h("a", { class: "grow", href: `#/circle/${r.cid}` }, h("b", null, r.v.name), h("br"), h("span", { class: "small muted" }, when(r))),
    h("span", { class: `amt${r.pr.state === "RETURNED" ? " pos" : ""}` }, ckb(r.pr.amount)));

  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Money"),
      h("p", null, "Promises come back by themselves. We never hold your money: it's set aside where it is, and moves only when a circle says so."))),
    h("div", { class: "mgrid" },
      n == null ? walletCard(ctx) : h("div", { class: "card pad", style: "display:grid;gap:10px" },
        h("p", { class: "lb", style: "margin:0" }, "Ready to use"),
        h("div", { class: "big", title: ready == null ? null : ckb(ready) }, ready == null ? "—" : ckbShort(ready), h("small", null, "CKB")),
        h("p", { class: "small muted", style: "margin:0" }, ready == null ? "Can't read this computer's test balance." : "Shared test money on this computer, until you connect a wallet."),
        h("div", { class: "row" }, connectButton(), ready == null ? null : h("button", { class: "btn alt sm", type: "button", onclick: () => askForMoney(n, ctx.refresh) }, icon("plus"), "Add money"))),
      h("div", { class: "card pad", style: "display:grid;gap:10px" },
        h("p", { class: "lb", style: "margin:0" }, "Set aside in promises"),
        h("div", { class: "big" }, ckbShort(total), h("small", null, "CKB")),
        aside.length ? h("ul", { class: "list" }, aside.map(line)) : h("p", { class: "small muted", style: "margin:0" }, "Nothing set aside right now."))),
    h("div", { class: "sech" }, h("h2", null, "Your record")),
    h("div", { class: "card pad", style: "display:grid;gap:10px" },
      sum.circles
        ? h("p", { style: "margin:0" }, icon("check"), ` ${plural(sum.circles, "piece")} made on time, ${sum.first ? `since ${day(sum.first)}` : ""}.`)
        : h("p", { class: "muted", style: "margin:0" }, "No pieces yet. Each one you seal on time is signed and kept on this device."),
      h("p", { class: "small muted", style: "margin:0" }, "Some circles ask less of a promise from people with a record. It's kept on this device only; a host sees only how many people joined with one."),
      record.length ? h("ul", { class: "list" }, record.map((r) => h("li", null,
        h("span", { class: "grow" }, h("b", null, r.name), h("br"), h("span", { class: "small muted" }, `Sealed on time, ${day(r.statement.sealedAt)}`)),
        h("button", { class: "btn plain sm", type: "button", onclick: () => shareProof(r.statement, r.name) }, "Share proof")))) : null,
      h("p", { class: "small", style: "margin:0" }, h("a", { href: "#/proof" }, "Check a proof someone sent you"))),
    h("div", { class: "sech" }, h("h2", null, "History")),
    past.length ? h("div", { class: "card pad" }, h("ul", { class: "list" }, past.map(line))) : h("div", { class: "card pad" }, h("p", { class: "muted" }, "Nothing yet. When a promise comes back, it shows up here.")),
  ];
};

const REQUEST_SEC = 3600, CHECK_MS = 2000;

/** Money in from any other wallet: a code to pay, watched until it arrives. */
export function askForMoney(w: FiberClient, refresh: () => void) {
  let timer = 0;
  const amount = h("input", { class: "in", inputmode: "decimal", placeholder: "e.g. 50" }) as HTMLInputElement;
  const err = h("p", { class: "err", role: "alert" });
  const body = h("div", { class: "stack" });
  const close = dialog("Add money", () => [body]);
  const stop = () => { clearInterval(timer); close(); };
  body.replaceChildren(
    h("p", { class: "muted" }, "Pick an amount and you'll get a code. Pay it from the wallet or exchange your money is in now."),
    field("Amount in CKB", amount), err,
    h("div", { class: "row" },
      action("Get the code", async () => {
        const n = parseCkb(amount.value);
        if (n <= 0n) throw new Error("Enter an amount in CKB.");
        // What can come in over one connection: more than this would just fail for whoever pays it.
        const room = (await w.listChannels()).reduce((m, c) => (c.state === "ChannelReady" && c.canReceive > m ? c.canReceive : m), 0n);
        if (n > room) throw new Error(room > 0n ? `Up to ${ckb(room)} can come in at once right now.` : "Nothing can come in this way yet. It can once you've paid something from here.");
        const made = await w.newInvoice({ amount: n, currency: CURRENCY, preimage: toHex(newSecret32()), expirySec: REQUEST_SEC, description: "Add money" });
        const said = h("p", { class: "note", role: "status" }, icon("clock"), h("span", null, "Waiting for it to be paid. The code works for an hour."));
        body.replaceChildren(
          h("p", null, "Pay this code to add ", h("b", null, ckb(n)), "."),
          h("div", { style: "width:min(100%,260px);justify-self:center" }, stamp(made.address, `Code to pay ${ckb(n)}`)),
          h("textarea", { class: "in mono small", readOnly: true, rows: 4, "aria-label": "Code to pay", onclick: (e: Event) => (e.target as HTMLTextAreaElement).select() }, made.address),
          isLocal ? h("p", { class: "small muted" }, "Test version: only test money from the Fiber testnet can pay it.") : h("span", null),
          said,
          h("div", { class: "row" }, copyButton(made.address, "Copy the code"), h("button", { class: "btn plain slim", type: "button", onclick: stop }, "Close")));
        timer = window.setInterval(async () => {
          if (!body.isConnected) return clearInterval(timer);
          const i = await w.getInvoice(made.invoice.paymentHash).catch(() => null);
          if (i?.status === "Paid") { stop(); toast(`${ckb(n)} added.`); refresh(); }
          else if (i?.status === "Expired" || i?.status === "Cancelled") { clearInterval(timer); said.replaceChildren(icon("clock"), h("span", null, "This code has run out. Close this and get a new one.")); }
        }, CHECK_MS);
      }, { errEl: err }),
      h("button", { class: "btn plain", type: "button", onclick: stop }, "Cancel")));
  amount.focus();
}
