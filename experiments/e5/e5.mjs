// E5: release semantics on the Fiber path (plans/deliverables/12 §4.6, §8).
// Does a held payment return to the buyer when the hub cancels it, when it
// times out, after a hub restart, and when the payout to the deliverer fails?
// And does fnn refuse a cancel once the deliverer has been paid (rule I6)?
//
//   node e5.mjs [case ...]     default: all cases
//
// Cases (count):
//   decline (10)        Received -> cancel_invoice -> buyer released
//   expiry (3)          short invoice expiry, paid: still held after 60 s? cancel still releases?
//   expired-unpaid (3)  invoice expires before payment -> payment must fail
//   after-payout (3)    deliverer paid, then cancel_invoice -> must be refused; buyer settles
//   payout-fails (3)    deliverer offline, payout fails -> cancel -> buyer released
//   restart (3)         Received -> restart hub -> cancel -> buyer released
//   cancel-open (3)     cancel before payment -> buyer's payment must fail
//
// Results are appended to experiments/e5/results.jsonl.
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  FIBER_SH, PRICE, PAYOUT, hx, sleep, rpc, waitFor, waitRpcUp, restart, reconnect, newSecret, localBalance, pendingTlcs,
} from "../lib/fiber.mjs";

const RESULTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "results.jsonl");
const LONG_EXPIRY = 3600n; // seconds; long enough that only our cancel can release

async function holdInvoice(hash, expirySec = LONG_EXPIRY) {
  return rpc("hub", "new_invoice", {
    amount: hx(PRICE),
    currency: "Fibt",
    description: "handover e5",
    payment_hash: hash,
    hash_algorithm: "sha256",
    expiry: hx(expirySec),
  });
}

const hubStatus = async (hash) => (await rpc("hub", "get_invoice", { payment_hash: hash })).status;
const buyerPayment = (hash) => rpc("buyer", "get_payment", { payment_hash: hash });

async function payAndHold(hash, expirySec) {
  const inv = await holdInvoice(hash, expirySec);
  await rpc("buyer", "send_payment", { invoice: inv.invoice_address });
  await waitFor("hub Received", async () => (await hubStatus(hash)) === "Received");
  return inv;
}

async function expectBuyerReleased(hash, before, timeoutMs = 60_000, nodes) {
  const p = await waitFor("buyer payment Failed", async () => {
    const x = await buyerPayment(hash);
    if (x.status === "Success") throw Object.assign(new Error("buyer payment SUCCEEDED, expected release"), { hard: true });
    return x.status === "Failed" ? x : false;
  }, { timeoutMs, everyMs: 1000 });
  await waitFor("no pending TLCs", async () => (await pendingTlcs(nodes)) === 0, { timeoutMs: 30_000 });
  const after = await localBalance("buyer", "hub");
  if (after !== before) throw new Error(`buyer balance ${after} != ${before} before the payment`);
  return { buyer_error: p.failed_error, hub_status: await hubStatus(hash) };
}

// ---------- cases ----------

const cases = {
  async decline() {
    const { hash } = newSecret();
    const before = await localBalance("buyer", "hub");
    await payAndHold(hash);
    const t = Date.now();
    const c = await rpc("hub", "cancel_invoice", { payment_hash: hash });
    const r = await expectBuyerReleased(hash, before);
    return { cancel_returned: c.status, release_ms: Date.now() - t, ...r };
  },

  async expiry() {
    // fnn v0.10.1 (network.rs timeout_hold_tlc): once an invoice is Received, its invoice
    // expiry is ignored; the held TLC is only removed near the TLC's own expiry, which the
    // buyer's node sets. Check that: pay a 20 s invoice, wait 60 s, expect it still held.
    // Then check our cancel still releases it, and record the TLC expiry the buyer chose.
    const EXP = 20n;
    const { hash } = newSecret();
    const before = await localBalance("buyer", "hub");
    await payAndHold(hash, EXP);
    await sleep(60_000);
    const st = await hubStatus(hash);
    const bp = (await buyerPayment(hash)).status;
    if (st !== "Received" || bp !== "Inflight") throw new Error(`after 60 s: hub ${st}, buyer ${bp}; expected Received/Inflight`);
    let tlcExpiryH = null;
    for (const c of (await rpc("hub", "list_channels", {})).channels)
      for (const t of c.pending_tlcs) if (t.payment_hash === hash) tlcExpiryH = (Number(BigInt(t.expiry)) - Date.now()) / 3.6e6;
    await rpc("hub", "cancel_invoice", { payment_hash: hash });
    const r = await expectBuyerReleased(hash, before);
    return { invoice_expiry_s: Number(EXP), held_after_60s: true, tlc_expiry_hours_ahead: Number(tlcExpiryH?.toFixed(1)), ...r };
  },

  async "expired-unpaid"() {
    // An invoice that expires before anyone pays it must refuse payment.
    const { hash } = newSecret();
    const before = await localBalance("buyer", "hub");
    const inv = await holdInvoice(hash, 10n);
    await sleep(15_000);
    let payResult;
    try {
      await rpc("buyer", "send_payment", { invoice: inv.invoice_address });
      const p = await waitFor("buyer payment terminal", async () => {
        const x = await buyerPayment(hash);
        return x.status === "Failed" || x.status === "Success" ? x : false;
      });
      if (p.status === "Success") throw Object.assign(new Error("paid an EXPIRED invoice"), { hard: true });
      payResult = `payment Failed: ${p.failed_error}`;
    } catch (e) {
      if (e.hard) throw e;
      payResult = `send_payment refused: ${e.message}`;
    }
    await waitFor("no pending TLCs", async () => (await pendingTlcs()) === 0, { timeoutMs: 30_000 });
    if ((await localBalance("buyer", "hub")) !== before) throw new Error("buyer balance changed");
    return { pay_result: payResult, hub_status: await hubStatus(hash) };
  },

  async "after-payout"() {
    const { hash, preimage } = newSecret();
    const before = await localBalance("buyer", "hub");
    await payAndHold(hash);
    const del = await rpc("deliverer", "new_invoice", {
      amount: hx(PAYOUT), currency: "Fibt", description: "handover e5 payout",
      payment_preimage: preimage, hash_algorithm: "sha256", expiry: hx(900n),
    });
    await rpc("hub", "send_payment", { invoice: del.invoice_address });
    await waitFor("payout Success", async () => (await rpc("hub", "get_payment", { payment_hash: hash })).status === "Success");
    let cancelError = null;
    try {
      await rpc("hub", "cancel_invoice", { payment_hash: hash });
    } catch (e) {
      cancelError = e.message;
    }
    if (!cancelError) throw Object.assign(new Error("cancel_invoice was ACCEPTED after the payout"), { hard: true });
    // The buyer must still end up paying (fnn settles by itself; see E1 finding 2).
    await rpc("hub", "settle_invoice", { payment_hash: hash, payment_preimage: preimage }).catch(() => {});
    await waitFor("buyer Success", async () => (await buyerPayment(hash)).status === "Success");
    await waitFor("no pending TLCs", async () => (await pendingTlcs()) === 0, { timeoutMs: 30_000 });
    const paid = before - (await localBalance("buyer", "hub"));
    if (paid !== PRICE) throw new Error(`buyer paid ${paid}, expected ${PRICE}`);
    return { cancel_error: cancelError, hub_status: await hubStatus(hash) };
  },

  async "payout-fails"() {
    const { hash, preimage } = newSecret();
    const del = await rpc("deliverer", "new_invoice", {
      amount: hx(PAYOUT), currency: "Fibt", description: "handover e5 payout",
      payment_preimage: preimage, hash_algorithm: "sha256", expiry: hx(900n),
    });
    const before = await localBalance("buyer", "hub");
    await payAndHold(hash);
    execFileSync(FIBER_SH, ["stop", "deliverer"], { stdio: "ignore" });
    try {
      await sleep(3000);
      let payoutError;
      try {
        await rpc("hub", "send_payment", { invoice: del.invoice_address, timeout: hx(30n) });
        const p = await waitFor("payout Failed", async () => {
          const x = await rpc("hub", "get_payment", { payment_hash: hash });
          if (x.status === "Success") throw Object.assign(new Error("payout succeeded to an offline node?"), { hard: true });
          return x.status === "Failed" ? x : false;
        }, { timeoutMs: 120_000, everyMs: 1000 });
        payoutError = `payment Failed: ${p.failed_error}`;
      } catch (e) {
        if (e.hard) throw e;
        payoutError = `send_payment refused: ${e.message}`;
      }
      const c = await rpc("hub", "cancel_invoice", { payment_hash: hash });
      // The deliverer is offline here, so only check the nodes that are up.
      const r = await expectBuyerReleased(hash, before, 60_000, ["buyer", "hub"]);
      return { payout_error: payoutError, cancel_returned: c.status, ...r };
    } finally {
      execFileSync(FIBER_SH, ["start", "deliverer"], { stdio: "ignore" });
      await waitRpcUp("deliverer");
      await reconnect();
    }
  },

  async restart() {
    const { hash } = newSecret();
    const before = await localBalance("buyer", "hub");
    await payAndHold(hash);
    restart("hub");
    await waitRpcUp("hub");
    await reconnect();
    const st = await hubStatus(hash);
    if (st !== "Received") throw new Error(`after restart hub invoice is ${st}`);
    const c = await rpc("hub", "cancel_invoice", { payment_hash: hash });
    const r = await expectBuyerReleased(hash, before);
    return { status_after_restart: st, cancel_returned: c.status, ...r };
  },

  async "cancel-open"() {
    const { hash } = newSecret();
    const before = await localBalance("buyer", "hub");
    const inv = await holdInvoice(hash);
    const c = await rpc("hub", "cancel_invoice", { payment_hash: hash });
    let payResult;
    try {
      await rpc("buyer", "send_payment", { invoice: inv.invoice_address });
      const p = await waitFor("buyer payment terminal", async () => {
        const x = await buyerPayment(hash);
        return x.status === "Failed" || x.status === "Success" ? x : false;
      });
      if (p.status === "Success") throw Object.assign(new Error("paid a CANCELLED invoice"), { hard: true });
      payResult = `payment Failed: ${p.failed_error}`;
    } catch (e) {
      if (e.hard) throw e;
      payResult = `send_payment refused: ${e.message}`;
    }
    await waitFor("no pending TLCs", async () => (await pendingTlcs()) === 0, { timeoutMs: 30_000 });
    const after = await localBalance("buyer", "hub");
    if (after !== before) throw new Error(`buyer balance changed by ${before - after}`);
    return { cancel_returned: c.status, pay_result: payResult, hub_status: await hubStatus(hash) };
  },
};

const COUNTS = { decline: 10, expiry: 3, "expired-unpaid": 3, "after-payout": 3, "payout-fails": 3, restart: 3, "cancel-open": 3 };

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(COUNTS);
const summary = {};
for (const name of wanted) {
  if (!cases[name]) throw new Error(`unknown case ${name}`);
  summary[name] = [0, COUNTS[name]];
  for (let i = 1; i <= COUNTS[name]; i++) {
    const at = new Date().toISOString();
    try {
      const r = await cases[name]();
      summary[name][0]++;
      console.log(`${name} #${i} PASS ${JSON.stringify(r)}`);
      appendFileSync(RESULTS, JSON.stringify({ at, case: name, i, ok: true, ...r }) + "\n");
    } catch (e) {
      console.log(`${name} #${i} FAIL ${e.message}`);
      appendFileSync(RESULTS, JSON.stringify({ at, case: name, i, ok: false, error: e.message, rpcError: e.rpcError }) + "\n");
    }
  }
}
console.log("\n" + Object.entries(summary).map(([k, [p, n]]) => `${k}: ${p}/${n}`).join("\n"));
