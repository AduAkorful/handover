// Money: what's ready to use, what's set aside in promises (and when each comes back), and your
// history, with your record of pieces made on time.
import { summarizeRecord } from "../../../../packages/client/src/index.ts";
import { lastView, memberFor, myCids, myRecord, onChange } from "../circles.ts";
import { ckb, ckbShort, day, h, icon, plural } from "../dom.ts";
import { api, isLocal, node, wallet } from "../env.ts";
import type { Page } from "../main.ts";

const SET_ASIDE = new Set(["AWAITING_PAYMENT", "HELD", "KEEPING", "RETURNING"]);

export const money: Page = async (_, ctx) => {
  ctx.cleanup(onChange(() => ctx.refresh()));
  const w = wallet();
  let ready: bigint | null = null;
  if (w.payRpc) {
    try { ready = (await node(w.payRpc).listChannels()).reduce((n, c) => n + c.localBalance, 0n); } catch { ready = null; }
  }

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

  const record = await myRecord();
  const hub = await api.hub().catch(() => ({ publicKey: null }));
  const sum = await summarizeRecord(record.map((m) => m.showedUpStatement!).filter(Boolean), hub.publicKey ?? undefined);

  const when = (r: (typeof rows)[number]) => ({
    AWAITING_PAYMENT: "Waiting for you to set it aside", HELD: `Back by itself when sealing closes, ${day(r.v.sealBy)}, if yours is sealed`,
    KEEPING: "Being kept: yours wasn't sealed in time", RETURNING: "Coming back now",
    RETURNED: "Came back to you", KEPT: "Kept", PAYING_ON: "Paying it on", PAID_ON: r.v.settings.miss === "pot" ? "Went to the group pot" : "Paid a backup maker",
    ABANDONED: "Never set aside",
  } as Record<string, string>)[r.pr.state] ?? r.pr.state;
  const line = (r: (typeof rows)[number]) => h("li", null,
    h("a", { class: "grow", href: `#/circle/${r.cid}` }, h("b", null, r.v.name), h("br"), h("span", { class: "small muted" }, when(r))),
    h("span", { class: `amt${r.pr.state === "RETURNED" ? " pos" : ""}` }, ckb(r.pr.amount)));

  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Money"),
      h("p", null, "Promises come back by themselves. We never hold your money: it's set aside where it is, and moves only when a circle says so."))),
    h("div", { class: "mgrid" },
      h("div", { class: "card pad", style: "display:grid;gap:10px" },
        h("p", { class: "lb", style: "margin:0" }, "Ready to use"),
        h("div", { class: "big", title: ready == null ? null : ckb(ready) }, ready == null ? "—" : ckbShort(ready), h("small", null, "CKB")),
        h("p", { class: "small muted", style: "margin:0" }, ready == null
          ? h("span", null, "Can't read your balance. ", h("a", { href: "#/settings" }, "Check Settings"), ".")
          : isLocal ? "Test money in the wallet on this computer." : "In your connected wallet.")),
      h("div", { class: "card pad", style: "display:grid;gap:10px" },
        h("p", { class: "lb", style: "margin:0" }, "Set aside in promises"),
        h("div", { class: "big" }, ckbShort(total), h("small", null, "CKB")),
        aside.length ? h("ul", { class: "list" }, aside.map(line)) : h("p", { class: "small muted", style: "margin:0" }, "Nothing set aside right now."))),
    h("div", { class: "sech" }, h("h2", null, "Your record")),
    h("div", { class: "card pad", style: "display:grid;gap:10px" },
      sum.circles
        ? h("p", { style: "margin:0" }, icon("check"), ` ${plural(sum.circles, "piece")} made on time, ${sum.first ? `since ${day(sum.first)}` : ""}.`)
        : h("p", { class: "muted", style: "margin:0" }, "No pieces yet. Each one you seal on time is signed and kept on this device."),
      h("p", { class: "small muted", style: "margin:0" }, "Some circles ask less of a promise from people with a record. It's kept on this device only; a circle sees how many you've made, never which circles.")),
    h("div", { class: "sech" }, h("h2", null, "History")),
    past.length ? h("div", { class: "card pad" }, h("ul", { class: "list" }, past.map(line))) : h("div", { class: "card pad" }, h("p", { class: "muted" }, "Nothing yet. When a promise comes back, it shows up here.")),
  ];
};
