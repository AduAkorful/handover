// Slot secrets (file 12 §3): P_i = HMAC-SHA256(S, "delivered/v1/" ‖ i), H_i = SHA-256(P_i).
// The deliverer keeps the seed S on their device; the backend only ever sees H_i
// until a payout reveals P_i.
import { createHash, createHmac } from "node:crypto";

export type Hex = `0x${string}`;

const DOMAIN = "delivered/v1/";

const toHex = (b: Uint8Array): Hex => `0x${Buffer.from(b).toString("hex")}`;
const fromHex = (h: string): Buffer => Buffer.from(h.startsWith("0x") ? h.slice(2) : h, "hex");

export function slotSecret(seed: Uint8Array, slot: number): Hex {
  if (!Number.isSafeInteger(slot) || slot < 0) throw new RangeError(`bad slot ${slot}`);
  if (seed.length !== 32) throw new RangeError("seed must be 32 bytes");
  return toHex(createHmac("sha256", seed).update(DOMAIN + slot).digest());
}

export function paymentHashOf(preimage: Hex): Hex {
  const p = fromHex(preimage);
  if (p.length !== 32) throw new RangeError("preimage must be 32 bytes");
  return toHex(createHash("sha256").update(p).digest());
}

export function slotHashes(seed: Uint8Array, first: number, count: number): { slot: number; paymentHash: Hex }[] {
  return Array.from({ length: count }, (_, k) => ({
    slot: first + k,
    paymentHash: paymentHashOf(slotSecret(seed, first + k)),
  }));
}
