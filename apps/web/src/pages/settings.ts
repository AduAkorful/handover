// Settings: your name in circles, your wallet, and a backup of this device's circles and maker account.
import { action, download, field, h, toast } from "../dom.ts";
import { HANDLE, myName, setMyName, store, toHandle } from "../env.ts";
import { WALLET_KEY } from "../wallet.ts";
import { tickAll } from "../circles.ts";
import { picturePicker } from "../pictures.ts";
import { walletSettings } from "./connect.ts";
import type { Page } from "../main.ts";

const BACKUP_VERSION = 1;
const te = new TextEncoder();

export const settings: Page = async (_, ctx) => {
  const name = h("input", { class: "in", value: myName(), placeholder: "e.g. kofi", autocomplete: "nickname" }) as HTMLInputElement;
  const nameErr = h("p", { class: "err", role: "alert" });

  const file = h("input", { class: "in", type: "file", accept: "application/json,.json" }) as HTMLInputElement;
  const bErr = h("p", { class: "err", role: "alert" });

  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Settings"))),
    h("div", { class: "mgrid" },
      h("div", { class: "card pad", style: "display:grid;gap:14px;align-content:start" },
        h("h2", null, "You in circles"),
        h("div", { class: "field" }, h("span", null, "Picture"), picturePicker(myName, () => void tickAll()), h("small", null, "Shown next to your name in every circle you're in. Only people in those circles can see it, and we can't.")),
        field("Name", name, "Lowercase letters, numbers and _. New circles use it; circles you're already in keep the name you joined with."),
        nameErr,
        action("Save name", () => {
          const n = toHandle(name.value);
          if (!HANDLE.test(n)) throw new Error("2 to 24 letters, numbers or _.");
          setMyName(n); name.value = n; toast("Name saved."); ctx.refresh();
        }, { errEl: nameErr })),
      h("div", { class: "card pad", style: "display:grid;gap:14px;align-content:start" },
        h("h2", null, "Keep a backup"),
        h("p", { class: "muted", style: "margin:0" }, "Your circles and anything sealed for you open only on this device. Save a backup file so a new browser can open them too. Keep it private: whoever has it can open your pieces. It doesn't hold your money."),
        action("Save a backup file", async () => {
          const keys = await store.keys("");
          const secrets: Record<string, unknown> = {};
          for (const k of keys) if (k !== WALLET_KEY) secrets[k] = await store.get(k);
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
          for (const [k, val] of Object.entries(b.secrets)) if (k !== WALLET_KEY && (await store.get(k)) === undefined) { await store.set(k, val); added++; }
          for (const [k, val] of Object.entries(b.local ?? {})) if (k.startsWith("handover.") && k !== "handover.wallet" && localStorage.getItem(k) == null) localStorage.setItem(k, val);
          toast(added ? `Brought in ${added} item${added === 1 ? "" : "s"}. Anything already here was kept.` : "Nothing new: this device already has all of it.");
          location.hash = "#/";
          location.reload();
        }, { class: "alt", errEl: bErr }))),
    walletSettings(),
    h("p", { class: "muted", style: "margin-top:22px" }, "New to Handover? ", h("a", { href: "#/about" }, "Read how it works"), "."),
  ];
};
