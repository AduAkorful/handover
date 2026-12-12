// The hub's own keys, kept in its data directory and readable only by the hub.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generateEd25519, type KeyPair } from "../../../packages/crypto/src/handover.ts";

const KEY = /^0x[0-9a-f]{64}$/;

/** The at-rest key for promise preimages and opening keys: made once. */
export function loadAtRestKey(file: string): Uint8Array {
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  const key = readFileSync(file);
  if (key.length !== 32) throw new Error(`${file} must hold exactly 32 bytes`);
  return new Uint8Array(key);
}

/** The hub's Ed25519 key for showed-up statements (deliverables/29 §4.9.6). Its public half is at GET /hub. */
export async function loadHubKey(file: string): Promise<KeyPair> {
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(await generateEd25519()), { mode: 0o600, flag: "wx" });
  const k = JSON.parse(readFileSync(file, "utf8"));
  if (!KEY.test(k?.publicKey ?? "") || !KEY.test(k?.privateKey ?? "")) throw new Error(`${file} must hold an Ed25519 key pair`);
  return { publicKey: k.publicKey, privateKey: k.privateKey };
}

/** secp256k1's group order: a private key must be in [1, N). */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * The hub's CKB key, which owns its draw-record cells (deliverables/29 §4.4). Kept apart from the
 * Fiber node's key so the node and the hub never spend the same cells.
 */
export function loadCkbKey(file: string): `0x${string}` {
  if (!existsSync(file)) {
    let k: bigint;
    do k = BigInt(`0x${randomBytes(32).toString("hex")}`); while (k === 0n || k >= SECP256K1_N);
    writeFileSync(file, `0x${k.toString(16).padStart(64, "0")}\n`, { mode: 0o600, flag: "wx" });
  }
  const key = readFileSync(file, "utf8").trim();
  const k = KEY.test(key) ? BigInt(key) : 0n;
  if (k === 0n || k >= SECP256K1_N) throw new Error(`${file} must hold a secp256k1 private key (0x and 64 hex digits)`);
  return key as `0x${string}`;
}
