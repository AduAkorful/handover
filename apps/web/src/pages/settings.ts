// Settings: your name in circles, a backup of this device's circles and maker account, and,
// under Advanced, the payment connection (the one place it shows).
import { action, download, field, h, toast } from "../dom.ts";
import { HANDLE, isLocal, myName, node, saveWallet, setMyName, store, toHandle, wallet } from "../env.ts";
import type { Page } from "../main.ts";

const BACKUP_VERSION = 1;
const te = new TextEncoder();

export const settings: Page = async (_, ctx) => {
  const name = h("input", { class: "in", value: myName(), placeholder: "e.g. kofi", autocomplete: "nickname" }) as HTMLInputElement;
  const nameErr = h("p", { class: "err", role: "alert" });

  const w = wallet();
  const pay = h("input", { class: "in", value: w.payRpc, placeholder: "http://127.0.0.1:8227", autocomplete: "off" }) as HTMLInputElement;
  const payout = h("input", { class: "in", value: w.payoutRpc, placeholder: "http://127.0.0.1:8227", autocomplete: "off" }) as HTMLInputElement;
  const said = h("p", { class: "small muted", role: "status" });
  const err = h("p", { class: "err", role: "alert" });
  const test = async (rpc: string, what: string) => {
    if (!rpc) throw new Error(`Nothing set for ${what}.`);
    await node(rpc).listChannels();
    said.textContent = `Connected for ${what}.`;
  };

  const file = h("input", { class: "in", type: "file", accept: "application/json,.json" }) as HTMLInputElement;
  const bErr = h("p", { class: "err", role: "alert" });

  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Settings"))),
    h("div", { class: "mgrid" },
      h("div", { class: "card pad", style: "display:grid;gap:14px;align-content:start" },
        h("h2", null, "Your name in circles"),
        field("Name", name, "Lowercase letters, numbers and _. New circles use it; circles you're already in keep the name you joined with."),
        nameErr,
        action("Save name", () => {
          const n = toHandle(name.value);
          if (!HANDLE.test(n)) throw new Error("2 to 24 letters, numbers or _.");
          setMyName(n); name.value = n; toast("Name saved."); ctx.refresh();
        }, { errEl: nameErr })),
      h("div", { class: "card pad", style: "display:grid;gap:14px;align-content:start" },
        h("h2", null, "Keep a backup"),
        h("p", { class: "muted", style: "margin:0" }, "Your circles and anything sealed for you open only on this device. Save a backup file so a new browser can open them too. Keep it private: whoever has it can open your pieces."),
        action("Save a backup file", async () => {
          const keys = await store.keys("");
          const secrets: Record<string, unknown> = {};
          for (const k of keys) secrets[k] = await store.get(k);
          const local: Record<string, string> = {};
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i)!;
            if (k.startsWith("handover.") && k !== "handover.wallet") local[k] = localStorage.getItem(k)!;
          }
          download(`handover-backup-${new Date().toISOString().slice(0, 10)}.json`, "application/json", te.encode(JSON.stringify({ version: BACKUP_VERSION, secrets, local })));
        }, { class: "alt" }),
        field("Bring in a backup", file),
        bErr,
        action("Bring it in", async () => {
          const f = file.files?.[0];
          if (!f) throw new Error("Choose a backup file first.");
          let b: { version: number; secrets: Record<string, unknown>; local: Record<string, string> };
          try { b = JSON.parse(await f.text()); } catch { throw new Error("That isn't a backup file."); }
          if (b?.version !== BACKUP_VERSION || typeof b.secrets !== "object") throw new Error("That isn't a backup file from this app.");
          let added = 0;
          for (const [k, val] of Object.entries(b.secrets)) if ((await store.get(k)) === undefined) { await store.set(k, val); added++; }
          for (const [k, val] of Object.entries(b.local ?? {})) if (k.startsWith("handover.") && localStorage.getItem(k) == null) localStorage.setItem(k, val);
          toast(added ? `Brought in ${added} item${added === 1 ? "" : "s"}. Anything already here was kept.` : "Nothing new: this device already has all of it.");
          location.hash = "#/";
          location.reload();
        }, { class: "alt", errEl: bErr }))),
    h("div", { class: "card pad", style: "margin-top:22px" },
      h("details", null,
        h("summary", { style: "cursor:pointer;font-weight:700" }, "Advanced: payments"),
        h("div", { style: "display:grid;gap:14px;margin-top:14px" },
          h("p", { class: "muted", style: "margin:0" }, isLocal
            ? "Test version: payments use the two Fiber test nodes on this computer, one for paying and one for getting paid."
            : "Payments go through a Fiber node you run. Promises are hold invoices on that node: they're never taken unless the circle's rule says so."),
          field("Node address for paying", pay), field("Node address for getting paid", payout),
          h("div", { class: "row" },
            action("Save", () => { saveWallet({ payRpc: pay.value.trim(), payoutRpc: payout.value.trim() }); said.textContent = "Saved."; }),
            action("Test paying", () => test(pay.value.trim(), "paying"), { class: "plain", errEl: err }),
            action("Test getting paid", () => test(payout.value.trim(), "getting paid"), { class: "plain", errEl: err })),
          said, err))),
  ];
};
