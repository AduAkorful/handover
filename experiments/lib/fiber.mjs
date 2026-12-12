// Shared helpers for Handover experiments: local fnn nodes from infra/local/fiber.sh.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIBER_SH = path.resolve(HERE, "../../infra/local/fiber.sh");
export const CKB_RPC = "https://testnet.ckbapp.dev/"; // from the official fnn testnet config

export const NODES = {
  buyer: { rpc: 8340, p2p: 8240 },
  hub: { rpc: 8341, p2p: 8241 },
  deliverer: { rpc: 8342, p2p: 8242 },
};

export const CKB = 100_000_000n; // shannons per CKB
export const CHANNEL_FUNDING = 1000n * CKB;
export const PRICE = 10n * CKB; // what the buyer pays per cycle
export const PAYOUT = (PRICE * 9n) / 10n; // deliverer gets 90%

export const hx = (n) => "0x" + n.toString(16);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256 = (buf) => createHash("sha256").update(buf).digest();

let rpcId = 0;
export async function rpc(node, method, params) {
  const res = await fetch(`http://127.0.0.1:${NODES[node].rpc}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params === undefined ? [] : [params] }),
  });
  const body = await res.json();
  if (body.error) {
    const e = new Error(`${node}.${method}: ${body.error.message}`);
    e.rpcError = body.error;
    throw e;
  }
  return body.result;
}

export async function ckbRpc(method, params) {
  const res = await fetch(CKB_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`ckb.${method}: ${body.error.message}`);
  return body.result;
}

export async function waitFor(label, fn, { timeoutMs = 60_000, everyMs = 500 } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e.message;
    }
    await sleep(everyMs);
  }
  throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)})`);
}

export async function waitRpcUp(node) {
  await waitFor(`${node} rpc`, () => rpc(node, "node_info").then(() => true), { timeoutMs: 120_000 });
}

export function peerId(node) {
  const out = execFileSync(FIBER_SH, ["info"], { encoding: "utf8" });
  const m = out.match(new RegExp(`${node}\\n[\\s\\S]*?tcp/${NODES[node].p2p}/p2p/(Qm\\w+)`));
  if (!m) throw new Error(`no peer id for ${node}`);
  return m[1];
}

export function restart(node) {
  execFileSync(FIBER_SH, ["restart", node], { stdio: "ignore" });
}

export async function reconnect() {
  // After a restart the peers reconnect on their own; wait until both channels are usable again.
  for (const [a, b] of [["buyer", "hub"], ["hub", "deliverer"]]) {
    const pk = (await rpc(b, "node_info")).pubkey;
    await waitFor(`${a}<->${b} reconnected`, async () => {
      const peers = (await rpc(a, "list_peers")).peers;
      if (!peers.some((p) => p.pubkey === pk)) {
        await rpc(a, "connect_peer", { address: `/ip4/127.0.0.1/tcp/${NODES[b].p2p}/p2p/${peerId(b)}` }).catch(() => {});
        return false;
      }
      const cs = (await rpc(a, "list_channels", { pubkey: pk })).channels;
      return cs.some((c) => c.state.state_name === "ChannelReady" && c.enabled !== false);
    }, { timeoutMs: 120_000, everyMs: 2000 });
  }
}


/** A fresh deliverer slot secret P and its SHA-256 payment hash H, both 0x-hex. */
export function newSecret() {
  const p = randomBytes(32);
  return { preimage: "0x" + p.toString("hex"), hash: "0x" + sha256(p).toString("hex") };
}

/** Local balance (shannons) of `node` in its channel with `peer`. */
export async function localBalance(node, peer) {
  const pk = (await rpc(peer, "node_info")).pubkey;
  const c = (await rpc(node, "list_channels", { pubkey: pk })).channels.find((x) => x.state.state_name === "ChannelReady");
  return BigInt(c.local_balance);
}

/**
 * Unresolved TLC count across every channel of every node. A TLC whose removal both sides have
 * acknowledged (status RemoveAckConfirmed) is resolved: fnn only prunes it from the list at the
 * next commitment update, so it is not counted.
 */
export async function pendingTlcs(nodes = Object.keys(NODES)) {
  let n = 0;
  for (const node of nodes)
    for (const c of (await rpc(node, "list_channels", {})).channels)
      n += c.pending_tlcs.filter((t) => Object.values(t.status)[0] !== "RemoveAckConfirmed").length;
  return n;
}
