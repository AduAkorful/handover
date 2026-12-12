// E12: why the hub refused payouts above about 36 CKB, and whether the client gets round it.
//
// A payment of the wrong amount makes fnn record the hub → deliverer channel as failed. The
// script causes that on purpose, shows fnn then refuses an ordinary payout, and pays it with
// packages/fiber-rpc. The payout goes to a hold invoice, so its TLC can be checked before it
// settles. It ends by sending the money back.
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createFiberClient, type Hex } from "../../packages/fiber-rpc/src/index.ts";
import { paymentHashOf } from "../../packages/crypto/src/slots.ts";

const HUB = "http://127.0.0.1:8341", DEL = "http://127.0.0.1:8342";
const hub = createFiberClient(HUB), del = createFiberClient(DEL);
const AMOUNT = 50n * 100_000_000n;
const FINAL_MS = 220 * 60_000;
const CAP_MS = 20 * 3600_000;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secret = () => `0x${randomBytes(32).toString("hex")}` as Hex;

async function raw(url: string, method: string, params: unknown): Promise<any> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [params] }) });
  return r.json();
}
async function until<T>(what: string, f: () => Promise<T | false | null | undefined>, ms = 60_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) { const v = await f(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
}
/** Would fnn's own routing pay this much? Moves nothing. */
async function routes(ckb: number): Promise<string> {
  const r = await raw(HUB, "send_payment", { target_pubkey: delKey, amount: `0x${(ckb * 1e8).toString(16)}`, keysend: true, dry_run: true });
  return r.error ? String(r.error.message).replace(/^.*error: /, "") : "ok";
}
const table = async () => Object.fromEntries(await Promise.all([1, 10, 36, 37, 50, 100].map(async (a) => [a, await routes(a)])));

const delKey: string = (await raw(DEL, "node_info", undefined)).result.pubkey;
const out: Record<string, unknown> = { at: new Date().toISOString(), amount: Number(AMOUNT) / 1e8 };
try {
  out.before = await table();
  log("before", out.before);

  // The trigger: one shannon less than a hold invoice asks for, as the E9 probe did.
  // That invoice used fnn's default hash, which is also what a payment sent by bare hash uses.
  const badHash = secret();
  await raw(DEL, "new_invoice", { amount: `0x${200_000_000n.toString(16)}`, currency: "Fibt", payment_hash: badHash, expiry: "0x258", final_expiry_delta: `0x${FINAL_MS.toString(16)}` });
  await raw(HUB, "send_payment", { target_pubkey: delKey, amount: `0x${199_999_999n.toString(16)}`, payment_hash: badHash, final_tlc_expiry_delta: `0x${FINAL_MS.toString(16)}` });
  const failed = await until("the wrong amount to fail", async () => { const p = await hub.getPayment(badHash); return p?.status === "Failed" && p; });
  out.trigger = failed.failedError;
  out.after = await table();
  log("after one wrong amount:", failed.failedError, out.after);

  const pre = secret(), hash = paymentHashOf(pre) as Hex;
  const inv = await del.newHoldInvoice({ amount: AMOUNT, currency: "Fibt", paymentHash: hash, expirySec: 3600 });
  const plain = await raw(HUB, "send_payment", { invoice: inv.address, tlc_expiry_limit: `0x${CAP_MS.toString(16)}` });
  out.fnnAlone = plain.error?.message ?? "sent";
  if (!plain.error) await del.cancelInvoice(hash);
  if (!plain.error) throw new Error("fnn paid by itself, so there was nothing to get round");

  const sentAt = Date.now();
  await hub.sendPayment(inv.address, 60, { tlcExpiryLimitMs: CAP_MS });
  await until("the payout to be held", async () => (await del.getInvoice(hash))?.status === "Received");
  const tlc = (await hub.listChannels()).flatMap((c) => c.pendingTlcs).find((t) => t.paymentHash === hash)!;
  out.tlcExpiryHours = +((tlc.expiryMs - sentAt) / 3600_000).toFixed(2);
  await del.settleInvoice(hash, pre);
  const paid = await until("the payout to succeed", async () => { const p = await hub.getPayment(hash); return p?.status === "Success" && p; });
  out.paid = { learnedPreimage: paid.preimage === pre, fee: Number(paid.feeShannons), seconds: +((Date.now() - sentAt) / 1000).toFixed(1) };
  out.afterPayout = await table();
  log("paid", out.tlcExpiryHours, "h", out.paid, out.afterPayout);

  const back = secret();
  const ret = await hub.newInvoice({ amount: AMOUNT, currency: "Fibt", preimage: back, expirySec: 600 });
  await del.sendPayment(ret.address, 60);
  await until("the money to come back", async () => (await del.getPayment(paymentHashOf(back) as Hex))?.status === "Success");

  // The cap must hold: a payee could otherwise keep the payout past the buyer's hold.
  out.pass = paid.preimage === pre && (out.tlcExpiryHours as number) <= CAP_MS / 3600_000;
} catch (e) {
  out.pass = false;
  out.error = e instanceof Error ? e.message : String(e);
}
log(out.pass ? "PASS" : "FAIL", out.error ?? "");
appendFileSync(new URL("results.jsonl", import.meta.url), JSON.stringify(out) + "\n");
process.exit(out.pass ? 0 : 1);
