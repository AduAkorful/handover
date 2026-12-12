// What every page shares: the hub's API, this device's key store, and the person's wallet.
// A wallet here means a Fiber node's RPC address. On localhost the dev server's proxies to
// the local testnet nodes are the default; anywhere else there is none until one is set,
// and paying falls back to showing the invoice for the person's own wallet.
import type { Currency } from "../../../packages/fiber-rpc/src/index.ts";
import { createFiberClient } from "../../../packages/fiber-rpc/src/index.ts";
import {
  createApi, externalWalletPayer, fiberNodeInvoicer, fiberNodePayer, IndexedDbStore,
  type Payer, type PayoutInvoicer,
} from "../../../packages/client/src/index.ts";

export const api = createApi(location.origin + "/api");
export const store = new IndexedDbStore();
export const isLocal = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) || location.hostname.endsWith(".localhost");
export const CURRENCY: Currency = "Fibt";

export interface WalletSettings { payRpc: string; payoutRpc: string }
const KEY = "handover.wallet";

export function wallet(): WalletSettings {
  const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as WalletSettings | null;
  return saved ?? (isLocal ? { payRpc: "/rpc/buyer", payoutRpc: "/rpc/deliverer" } : { payRpc: "", payoutRpc: "" });
}

export function saveWallet(w: WalletSettings) {
  localStorage.setItem(KEY, JSON.stringify(w));
}

export const node = (rpc: string) => createFiberClient(new URL(rpc, location.origin).href);

export function payer(): Payer {
  const { payRpc } = wallet();
  return payRpc ? fiberNodePayer(node(payRpc)) : externalWalletPayer(() => {});
}

export function invoicer(): PayoutInvoicer {
  const { payoutRpc } = wallet();
  if (payoutRpc) return fiberNodeInvoicer(node(payoutRpc));
  return { invoice: async () => { throw new Error("Payouts aren't set up yet. Set them up under Settings first."); } };
}

// ---------- you, on this device ----------

const NAME_KEY = "handover.name";
/** The name this person goes by in circles (a circle handle: 2–24 of a-z, 0-9, _). */
export const myName = () => localStorage.getItem(NAME_KEY) ?? "";
export const setMyName = (n: string) => localStorage.setItem(NAME_KEY, n);
export const HANDLE = /^[a-z0-9_]{2,24}$/;
export const toHandle = (s: string) => s.trim().toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, "").slice(0, 24);

// ---------- the test clock ----------
// On this computer the dev server can move the circles' clock forward to the next stage
// (a circle's dates are days apart by rule). Signed actions carry the time, so the app
// reads the same clock. Anywhere else the offset stays 0.

let offset = 0;
export const now = () => Date.now() + offset;
export const testClockOffset = () => offset;
export async function syncClock() {
  if (!isLocal) return;
  try {
    offset = (await (await fetch("/dev/clock")).json()).offset ?? 0;
  } catch { /* no dev server: real time */ }
}
export async function skipTo(to: number) {
  const r = await fetch("/dev/clock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to }) });
  offset = (await r.json()).offset ?? offset;
}

export const memberOpts = () => ({ currency: CURRENCY, invoicer: invoicer(), now });
