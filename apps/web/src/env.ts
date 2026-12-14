// What every page shares: the hub's API, this device's key store, and the person's wallet.
// The wallet is a Fiber node inside this page (wallet.ts), once one is connected. On localhost
// the test nodes behind the dev server stand in until then.
import type { Currency } from "../../../packages/fiber-rpc/src/index.ts";
import { createFiberClient, type FiberClient } from "../../../packages/fiber-rpc/src/index.ts";
import {
  createApi, fiberNodeInvoicer, fiberNodePayer, IndexedDbStore,
  type Payer, type PayoutInvoicer,
} from "../../../packages/client/src/index.ts";
import { ckb } from "./dom.ts";
import { connection, walletNode, walletStatus, walletUp } from "./wallet.ts";

export const api = createApi(location.origin + "/api");
export const store = new IndexedDbStore();
/** `shared.localhost` stands in for a public address, to try one on this computer (dev/server.ts). */
export const isLocal = location.hostname !== "shared.localhost" && (["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) || location.hostname.endsWith(".localhost"));
export const CURRENCY: Currency = "Fibt";

/** This computer's test nodes, which the test version uses until a wallet is connected. */
const testNode = (who: "buyer" | "deliverer") => createFiberClient(new URL(`/rpc/${who}`, location.origin).href);

/** Where this person's money is, to pay from and to be paid into. Null until a wallet is connected. */
export const payNode = (): FiberClient | null => (connection() ? walletNode : isLocal ? testNode("buyer") : null);
export const payoutNode = (): FiberClient | null => (connection() ? walletNode : isLocal ? testNode("deliverer") : null);

export function payer(): Payer {
  const n = payNode();
  return n ? plainPayer(n) : { pay: async () => { throw new Error("Connect your wallet first. The button is at the top of the page."); }, preimage: async () => null };
}

const SETTLE_CHECKS = 4, SETTLE_CHECK_MS = 500;

/** The wallet's payments, with failures said in plain words: too little ready, not reachable, or didn't go through. */
function plainPayer(n: FiberClient): Payer {
  const p = fiberNodePayer(n);
  return {
    ...p,
    async pay(invoice) {
      const [inv, channels] = await (connection() ? walletUp() : Promise.resolve()).then(() => Promise.all([n.parseInvoice(invoice), n.listChannels()])).catch((e) => {
        console.error(e);
        throw new Error("Your wallet isn't answering yet. Give it a moment, then try again.");
      });
      // The most one payment can be: it goes out over one connection.
      const most = channels.reduce((m, c) => (c.state === "ChannelReady" && c.canSend > m ? c.canSend : m), 0n);
      const all = channels.reduce((s, c) => s + (c.state === "ChannelReady" ? c.canSend : 0n), 0n);
      if (inv.amount != null && inv.amount > most && inv.amount <= all) throw new Error(`This needs ${ckb(inv.amount)} from a single top-up, and the most in one of yours is ${ckb(most)}. Add ${ckb(inv.amount)} or more in one go under Money.`);
      if (inv.amount != null && inv.amount > most) throw new Error(`This needs ${ckb(inv.amount)}, and you have ${ckb(most)} ready. Add money under Money, or wait for a promise to come back.`);
      try {
        await p.pay(invoice);
        // A payment can be taken on and then fail a moment later.
        for (let i = 0; i < SETTLE_CHECKS; i++) {
          await new Promise((r) => setTimeout(r, SETTLE_CHECK_MS));
          const now = await n.getPayment(inv.paymentHash).catch(() => null);
          if (now?.status === "Failed") throw new Error(now.failedError ?? "failed");
        }
      } catch (e) {
        console.error(e);
        throw new Error("The payment didn't go through. Try again in a minute.");
      }
    },
  };
}

/** A connected wallet that can't take in this much yet. The page offers the way to fix it (connect.ts). */
export class NeedsRoom extends Error {}

export function invoicer(): PayoutInvoicer {
  const n = payoutNode();
  if (n && connection()) {
    const p = fiberNodeInvoicer(n);
    return { ...p, async invoice(q) {
      // Asked to pay a wallet with no room, the hub gives up after a few tries and the buyer gets their money back.
      await walletUp();
      if (walletStatus().canReceive < q.amount) throw new NeedsRoom(`Your wallet isn't ready to be paid ${ckb(q.amount)} yet. Press "Get ready to be paid" first.`);
      return p.invoice(q);
    } };
  }
  if (n) return fiberNodeInvoicer(n);
  return { invoice: async () => { throw new Error("Connect your wallet first, so there's somewhere to pay you."); } };
}

// ---------- you, on this device ----------

const NAME_KEY = "handover.name";
/** The name this person goes by in circles (a circle handle: 2–24 of a-z, 0-9, _). */
export const myName = () => localStorage.getItem(NAME_KEY) ?? "";
export const setMyName = (n: string) => localStorage.setItem(NAME_KEY, n);
export const HANDLE = /^[a-z0-9_]{2,24}$/;
export const toHandle = (s: string) => s.trim().toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, "").slice(0, 24);

// ---------- the hub's clock and address ----------
// Signed actions carry the time and the hub refuses any more than 2 minutes off, so a phone
// whose clock is wrong follows the hub's. On this computer the dev server can move the circles'
// clock forward to the next stage (their dates are days apart by rule), and the same reading
// keeps up with it.

/** Closer than this, the device's own clock is right. */
const CLOCK_SLACK_MS = 5000;
let offset = 0;
/** The built app knows its own main address (build.ts). A preview of it can ask visitors to sign in, so links never use that one. */
const built = document.querySelector<HTMLMetaElement>('meta[name="handover-site"]')?.content ?? null;
let site = built;
export const now = () => Date.now() + offset;
/** Where invited people open the app: the hub's public address, or the one this page is at. */
export const appAddress = () => site ?? `${location.origin}${location.pathname}`;
/** Whether a link made here opens anywhere but on this computer. */
export const linksTravel = () => !isLocal || site !== null;
export const clockOff = () => offset !== 0;
/** True if the hub answered. */
export async function syncHub(): Promise<boolean> {
  const sent = Date.now();
  const hub = await api.hub().catch(() => null); // unreachable: keep what we had
  if (!hub) return false;
  site = hub.site ?? built;
  const off = Math.round(hub.now - (sent + Date.now()) / 2);
  if (Math.abs(off - offset) > CLOCK_SLACK_MS) offset = Math.abs(off) > CLOCK_SLACK_MS ? off : 0;
  return true;
}
export async function skipTo(to: number) {
  const r = await fetch("/dev/clock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to }) });
  offset = (await r.json()).offset ?? offset;
}

export const memberOpts = () => ({ currency: CURRENCY, invoicer: invoicer(), now });
