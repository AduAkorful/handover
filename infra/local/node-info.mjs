// Reads a node_info JSON-RPC response on stdin and prints the node's pubkey,
// local peer address and CKB testnet funding address.
// Usage: node node-info.mjs <name> <fiber_port>
import { readFileSync } from "node:fs";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

const [name, fiberPort, peerIdFromLog] = process.argv.slice(2);
const res = JSON.parse(readFileSync(0, "utf8"));
if (res.error) {
  console.log(`${name}: error ${JSON.stringify(res.error)}`);
  process.exit(0);
}
const info = res.result;
const lock = info.default_funding_lock_script;

console.log(`${name}`);
console.log(`  pubkey   ${info.pubkey}`);
console.log(`  peer     /ip4/127.0.0.1/tcp/${fiberPort}/p2p/${peerIdHint(info)}`);
console.log(`  address  ${fullAddress(process.env.HRP || "ckt", lock)}`);
console.log(`  channels ${parseInt(info.channel_count, 16)} (pending ${parseInt(info.pending_channel_count, 16)}), peers ${parseInt(info.peers_count, 16)}`);

function peerIdHint(i) {
  // node_info lists the node's own multiaddrs; take the peer id from the first one.
  const a = (i.addresses || []).find((x) => x.includes("/p2p/"));
  return a ? a.split("/p2p/")[1] : peerIdFromLog || "<unknown>";
}

// CKB full address format (RFC 0021): bech32m(hrp, 0x00 | code_hash | hash_type | args)
function fullAddress(hrp, script) {
  const hashType = { data: 0, type: 1, data1: 2, data2: 4 }[script.hash_type];
  const bytes = [0x00, ...hex(script.code_hash), hashType, ...hex(script.args)];
  return bech32mEncode(hrp, convertBits(bytes, 8, 5));
}

function hex(s) {
  const h = s.startsWith("0x") ? s.slice(2) : s;
  return h.match(/../g)?.map((b) => parseInt(b, 16)) ?? [];
}

function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i];
  }
  return chk >>> 0;
}
function hrpExpand(hrp) {
  return [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
}
function bech32mEncode(hrp, data) {
  const values = hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0]);
  const mod = polymod(values) ^ 0x2bc830a3;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + data.concat(checksum).map((d) => CHARSET[d]).join("");
}
function convertBits(data, from, to) {
  let acc = 0, bits = 0;
  const out = [], maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (bits > 0) out.push((acc << (to - bits)) & maxv);
  return out;
}
