// E1: can one fnn v0.10.1 node hold an incoming hold invoice on hash H,
// pay an outgoing invoice with the same H, learn the preimage, and then
// settle the incoming invoice with it? (plans/deliverables/12 §4.4, §8)
//
// Nodes come from infra/local/fiber.sh: buyer -> hub -> deliverer.
//
//   node e1.mjs balances          onchain CKB per node (testnet)
//   node e1.mjs setup             connect peers, open buyer->hub and hub->deliverer channels
//   node e1.mjs channels          channel states and balances
//   node e1.mjs run [N] [--restart] [--no-settle]
//                                 N cycles (default 20); --restart restarts the hub
//                                 after Received and again after the payout;
//                                 --no-settle never calls settle_invoice
//
// Results are appended to experiments/e1/results.jsonl.
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  NODES, CKB, CHANNEL_FUNDING, PRICE, PAYOUT, hx, sleep, sha256,
  rpc, ckbRpc, waitFor, waitRpcUp, peerId, restart, reconnect,
} from "../lib/fiber.mjs";
import { randomBytes } from "node:crypto";

const RESULTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "results.jsonl");

// ---------- commands ----------

async function balances() {
  for (const node of Object.keys(NODES)) {
    const info = await rpc(node, "node_info");
    const lock = info.default_funding_lock_script;
    const cap = await ckbRpc("get_cells_capacity", [{ script: lock, script_type: "lock" }]);
    const ckb = cap ? Number(BigInt(cap.capacity)) / 1e8 : 0;
    console.log(`${node.padEnd(10)} ${ckb.toFixed(2)} CKB onchain`);
  }
}

async function channels() {
  for (const node of Object.keys(NODES)) {
    const { channels } = await rpc(node, "list_channels", {});
    for (const c of channels) {
      console.log(
        `${node.padEnd(10)} peer ${c.pubkey.slice(0, 10)}… state ${c.state.state_name ?? JSON.stringify(c.state)} ` +
          `local ${Number(BigInt(c.local_balance)) / 1e8} remote ${Number(BigInt(c.remote_balance)) / 1e8} ` +
          `pending_tlcs ${c.pending_tlcs.length}`,
      );
    }
    if (!channels.length) console.log(`${node.padEnd(10)} no channels`);
  }
}

async function ensureChannel(from, to) {
  const toInfo = await rpc(to, "node_info");
  const existing = (await rpc(from, "list_channels", { pubkey: toInfo.pubkey })).channels;
  if (existing.some((c) => c.state.state_name === "ChannelReady")) {
    console.log(`${from} -> ${to}: channel ready`);
    return;
  }
  if (!existing.length) {
    await rpc(from, "connect_peer", { address: `/ip4/127.0.0.1/tcp/${NODES[to].p2p}/p2p/${peerId(to)}` });
    await sleep(2000);
    const r = await rpc(from, "open_channel", { pubkey: toInfo.pubkey, funding_amount: hx(CHANNEL_FUNDING), public: true });
    console.log(`${from} -> ${to}: opening, temporary id ${r.temporary_channel_id}`);
  } else {
    console.log(`${from} -> ${to}: pending (${existing[0].state.state_name})`);
  }
  await waitFor(
    `${from}->${to} ChannelReady`,
    async () => {
      const cs = (await rpc(from, "list_channels", { pubkey: toInfo.pubkey })).channels;
      return cs.some((c) => c.state.state_name === "ChannelReady");
    },
    { timeoutMs: 15 * 60_000, everyMs: 5000 },
  );
  console.log(`${from} -> ${to}: channel ready`);
}

async function setup() {
  await ensureChannel("buyer", "hub");
  await ensureChannel("hub", "deliverer");
}

async function cycle(i, { restartHub }) {
  const t0 = Date.now();
  const steps = {};
  const mark = (k) => (steps[k] = Date.now() - t0);

  // Deliverer's slot secret and its hash (file 12 §3).
  const preimage = randomBytes(32);
  const hash = "0x" + sha256(preimage).toString("hex");
  const preimageHex = "0x" + preimage.toString("hex");

  // 1. Hub issues a hold invoice on H (no preimage).
  const hubInv = await rpc("hub", "new_invoice", {
    amount: hx(PRICE),
    currency: "Fibt",
    description: `handover e1 #${i}`,
    payment_hash: hash,
    hash_algorithm: "sha256",
    expiry: hx(900n),
  });
  mark("hub_invoice");

  // 2. Buyer pays it.
  await rpc("buyer", "send_payment", { invoice: hubInv.invoice_address });
  await waitFor("hub invoice Received", async () => (await rpc("hub", "get_invoice", { payment_hash: hash })).status === "Received");
  mark("received");

  if (restartHub) {
    restart("hub");
    await waitRpcUp("hub");
    await reconnect();
    const st = (await rpc("hub", "get_invoice", { payment_hash: hash })).status;
    if (st !== "Received") throw new Error(`after restart hub invoice is ${st}, expected Received`);
    mark("restart1");
  }

  // 3. Deliverer creates an ordinary invoice with the preimage; its hash must equal H.
  const delInv = await rpc("deliverer", "new_invoice", {
    amount: hx(PAYOUT),
    currency: "Fibt",
    description: `handover e1 payout #${i}`,
    payment_preimage: preimageHex,
    hash_algorithm: "sha256",
    expiry: hx(900n),
  });
  const delHash = (await rpc("deliverer", "parse_invoice", { invoice: delInv.invoice_address })).invoice.data.payment_hash;
  if (delHash !== hash) throw new Error(`deliverer invoice hash ${delHash} != ${hash}`);

  // 4. THE E1 QUESTION: the hub pays an invoice with the same hash it is holding.
  await rpc("hub", "send_payment", { invoice: delInv.invoice_address });
  const pay = await waitFor("hub payout Success", async () => {
    const p = await rpc("hub", "get_payment", { payment_hash: hash });
    if (p.status === "Failed") throw Object.assign(new Error(`payout failed: ${p.failed_error}`), { fatal: true });
    return p.status === "Success" ? p : false;
  });
  mark("paid_out");
  if (pay.payment_preimage !== preimageHex) throw new Error(`get_payment preimage ${pay.payment_preimage} != expected`);

  if (restartHub) {
    restart("hub");
    await waitRpcUp("hub");
    await reconnect();
    mark("restart2");
  }

  // 5. Hub settles the buyer's held payment with the learned preimage (I2).
  // fnn may already have settled it on its own once the payout revealed the preimage
  // (see README, finding 2), so "already paid" counts as success here.
  if (noSettle) {
    mark("auto_settle_wait");
  } else {
    try {
      await rpc("hub", "settle_invoice", { payment_hash: hash, payment_preimage: pay.payment_preimage });
      steps.settle_call = "ok";
    } catch (e) {
      if (!/already paid/i.test(e.message)) throw e;
      steps.settle_call = "already_paid";
    }
  }
  await waitFor("hub invoice Paid", async () => (await rpc("hub", "get_invoice", { payment_hash: hash })).status === "Paid");
  const buyerPay = await waitFor("buyer payment Success", async () => {
    const p = await rpc("buyer", "get_payment", { payment_hash: hash });
    return p.status === "Success" ? p : false;
  });
  mark("settled");
  if (buyerPay.payment_preimage !== preimageHex) throw new Error("buyer learned a different preimage");

  const delStatus = (await rpc("deliverer", "get_invoice", { payment_hash: hash })).status;
  if (delStatus !== "Paid") throw new Error(`deliverer invoice is ${delStatus}, expected Paid`);

  // 6. No stuck TLCs on any channel.
  const stuck = await waitFor("no pending TLCs", async () => {
    let n = 0;
    for (const node of Object.keys(NODES)) {
      for (const c of (await rpc(node, "list_channels", {})).channels) n += c.pending_tlcs.length;
    }
    return n === 0 ? "none" : false;
  }, { timeoutMs: 30_000 });

  return { hash, steps, stuck };
}

async function run(n, opts) {
  let pass = 0;
  for (let i = 1; i <= n; i++) {
    const at = new Date().toISOString();
    try {
      const r = await cycle(i, opts);
      pass++;
      console.log(`#${i} PASS  ${JSON.stringify(r.steps)}`);
      appendFileSync(RESULTS, JSON.stringify({ at, i, ok: true, restartHub: opts.restartHub, noSettle, ...r }) + "\n");
    } catch (e) {
      console.log(`#${i} FAIL  ${e.message}`);
      appendFileSync(RESULTS, JSON.stringify({ at, i, ok: false, restartHub: opts.restartHub, noSettle, error: e.message, rpcError: e.rpcError }) + "\n");
      if (e.fatal) break; // a definitive "can't pay the same hash" answer; no point repeating
    }
  }
  console.log(`\n${pass}/${n} passed`);
}

const [cmd, ...rest] = process.argv.slice(2);
const n = Number(rest.find((a) => /^\d+$/.test(a)) ?? 20);
const restartHub = rest.includes("--restart");
const noSettle = rest.includes("--no-settle"); // never call settle_invoice: does fnn settle by itself?
const commands = { balances, setup, channels, run: () => run(n, { restartHub }) };
if (!commands[cmd]) {
  console.log("usage: node e1.mjs balances | setup | channels | run [N] [--restart]");
  process.exit(1);
}
await commands[cmd]();
