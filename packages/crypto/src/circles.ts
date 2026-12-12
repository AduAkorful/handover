// Sealed circles crypto, v1 (deliverables/29 §4). WebCrypto only, like handover.ts.
//
// Keys per member and circle
//   identity (ik, IK) X25519 and (isk, IVK) Ed25519: signs actions, receives onion layers
//   draw key (x, X) X25519: the member's anonymous seat; cards and pieces for them are sealed to X
// Key-private sealing ("sealTo"): E ‖ nonce ‖ AES-GCM. No recipient field, so a reader trial-opens.
//   key = HKDF(ikm X25519(e, X), info = domain ‖ circle_id ‖ extra ‖ E ‖ X), AAD = circle_id ‖ E
// Onion layer for shuffler s:   sealTo(IK_s, inner, domain "circles/v1/layer", extra u8 attempt ‖ u8 round)
//   The innermost payload is the bare draw key X (32 bytes). 60 bytes per layer.
// Card (member at seat i → giver at i−1): sealTo(X_{i−1}, pad(card, 4096), "circles/v1/card")
// Piece (giver at i → seat i+1), one ephemeral e, Z = X25519(e, X_{i+1}):
//   tag  = E ‖ nonce ‖ AES-GCM under HKDF(Z, "circles/v1/tag" ‖ circle_id ‖ E ‖ X), AAD = circle_id ‖ E;
//          plaintext u8 version ‖ SHA-256(body) ‖ u8 hint kind ‖ u32be hint length ‖ hint, padded so the
//          whole tag is exactly TAG_BYTES
//   body = nonce ‖ AES-GCM under HKDF(Z ‖ Z_o, "circles/v1/piece" ‖ circle_id ‖ E ‖ X), AAD = circle_id ‖ E;
//          Z_o = X25519(e, ρ), where (r, ρ) is the circle's opening key pair: the hub makes it at the draw,
//          puts ρ in the hat's record and releases r at the opening. Nobody, the recipient included, can
//          open a body before then; the hub, with r, gets Z_o but never Z.
//          plaintext u32be header length ‖ header JSON ‖ content, padded to a size bucket
// Circle key C (32 bytes, travels only in the invite link's fragment):
//   AES-GCM under HKDF(C, "circles/v1/circle" ‖ circle_id ‖ purpose), AAD = circle_id ‖ purpose
// Chip in: the honoree's wrapped content key W_h = AES-GCM of CK under
//   HKDF(X25519(d, IK_h) ‖ X25519(d, ρ), "circles/v1/chip-in" ‖ circle_id ‖ u64be request_id),
//   AAD = circle_id ‖ u64be request_id, where d is the maker's X25519 key
//   The maker signs (its delivery key) "circles/v1/gift" ‖ circle_id ‖ u64be request_id ‖ SHA-256(ciphertext) ‖
//   SHA-256(W_h) ‖ IK_h ‖ ρ, so the hub and the honoree can check W_h belongs to this gift, honoree and opening.
// Padding: 0x80 then zeros (ISO/IEC 7816-4), to a fixed size.
// Signed messages (Ed25519 by IVK unless noted) — see the builders at the end.

import {
  aeadOpen, aeadSeal, concat, fromHex, generateX25519, type Hex, hkdfAesKey, importPrivate, importPublic, type KeyPair, sha256, toHex, u64be, verify,
} from "./handover.ts";

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

export const CIRCLE_DOMAIN = {
  layer: "circles/v1/layer",
  card: "circles/v1/card",
  tag: "circles/v1/tag",
  piece: "circles/v1/piece",
  circle: "circles/v1/circle",
  onCall: "circles/v1/on-call",
  chipIn: "circles/v1/chip-in",
  chipInMaker: "circles/v1/chip-in-maker",
  gift: "circles/v1/gift",
  thanks: "circles/v1/thanks",
  action: "circles/v1/action",
  round: "circles/v1/round",
  go: "circles/v1/go",
  hat: "circles/v1/hat",
  claim: "circles/v1/claim",
  pieceSig: "circles/v1/piece-sig",
  showedUp: "circles/v1/showed-up",
  shuffler: "circles/v1/shuffler",
  shelf: "circles/v1/shelf",
  invite: "circles/v1/invite",
  record: "circles/v1/record",
} as const;

export const CIRCLE_ID_BYTES = 16;
export const DRAW_KEY_BYTES = 32;
export const LAYER_OVERHEAD = 32 + 12 + 16;
export const CARD_BYTES = 4096;
export const TAG_BYTES = 48 * 1024;
export const MAX_HINT_TEXT_CHARS = 280;
export const MAX_HINT_IMAGE_BYTES = 40 * 1024;
export const MAX_PIECE_BYTES = 10 * 1024 * 1024;
export const PIECE_BUCKETS = [16 * 1024, 256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 11 * 1024 * 1024] as const;
export const MAX_SHUFFLERS = 5;

const OVERHEAD = 12 + 16; // nonce + GCM tag
const TAG_PLAINTEXT_BYTES = TAG_BYTES - 32 - OVERHEAD;

function circleIdBytes(circleId: string) {
  return fromHex(circleId, CIRCLE_ID_BYTES);
}

function u8(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 255) throw new RangeError(`bad byte ${n}`);
  return Uint8Array.of(n);
}

function u16be(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new RangeError(`bad u16 ${n}`);
  return Uint8Array.of(n >> 8, n & 0xff);
}

function u32be(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`bad u32 ${n}`);
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function readU32(b: Uint8Array, at: number) {
  if (at + 4 > b.length) throw new Error("decryption failed");
  return new DataView(b.buffer, b.byteOffset + at, 4).getUint32(0);
}

export function newCircleId(): Hex {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(CIRCLE_ID_BYTES)));
}

export function newSecret32(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

// ---------- padding ----------

export function pad(data: Uint8Array, size: number): Uint8Array {
  if (data.length + 1 > size) throw new RangeError(`too large: ${data.length} bytes won't fit in ${size}`);
  const out = new Uint8Array(size);
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

export function unpad(data: Uint8Array): Uint8Array {
  let i = data.length - 1;
  while (i >= 0 && data[i] === 0) i--;
  if (i < 0 || data[i] !== 0x80) throw new Error("bad padding");
  return data.subarray(0, i);
}

/** The smallest bucket a piece's plaintext pads up to. */
export function bucketFor(plaintextBytes: number): number {
  for (const b of PIECE_BUCKETS) if (plaintextBytes + 1 + OVERHEAD <= b) return b - OVERHEAD;
  throw new RangeError("piece is too large");
}

// ---------- X25519 with explicit ephemerals (so tests can fix them) ----------

async function dh(own: KeyPair, theirPublic: Hex): Promise<Uint8Array> {
  const priv = await importPrivate("X25519", own);
  const pub = await importPublic("X25519", theirPublic);
  const z = new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pub }, priv, 256));
  if (z.every((x) => x === 0)) throw new Error("invalid public key");
  return z;
}

async function ephemeral(eph?: KeyPair): Promise<KeyPair> {
  return eph ?? generateX25519();
}

// ---------- key-private sealing ----------

interface SealOpts {
  eph?: KeyPair;
  nonce?: Uint8Array;
}

function sealInfo(domain: string, circleId: string, extra: Uint8Array, E: Uint8Array, X: Uint8Array) {
  return concat(enc.encode(domain), circleIdBytes(circleId), extra, E, X);
}

/** Seal to a public key with no recipient field: E ‖ nonce ‖ ciphertext. */
export async function sealTo(recipient: Hex, plaintext: Uint8Array, domain: string, circleId: string, extra = new Uint8Array(0), o: SealOpts = {}) {
  const e = await ephemeral(o.eph);
  const E = fromHex(e.publicKey, 32), X = fromHex(recipient, 32);
  const key = await hkdfAesKey(await dh(e, recipient), sealInfo(domain, circleId, extra, E, X));
  return concat(E, await aeadSeal(key, plaintext, concat(circleIdBytes(circleId), E), o.nonce));
}

/** Open a blob made by sealTo. Throws "decryption failed" if it isn't for this key. */
export async function openFrom(own: KeyPair, sealed: Uint8Array, domain: string, circleId: string, extra = new Uint8Array(0)) {
  if (sealed.length < 32 + OVERHEAD) throw new Error("decryption failed");
  const E = sealed.subarray(0, 32);
  let z: Uint8Array;
  try {
    z = await dh(own, toHex(E));
  } catch {
    throw new Error("decryption failed");
  }
  const key = await hkdfAesKey(z, sealInfo(domain, circleId, extra, E, fromHex(own.publicKey, 32)));
  return aeadOpen(key, sealed.subarray(32), concat(circleIdBytes(circleId), E));
}

/** Try every blob; return the index and plaintext of each one that opens for this key. */
export async function trialOpen(own: KeyPair, blobs: Uint8Array[], domain: string, circleId: string, extra?: Uint8Array) {
  const found: { index: number; plaintext: Uint8Array }[] = [];
  for (let i = 0; i < blobs.length; i++) {
    try {
      found.push({ index: i, plaintext: await openFrom(own, blobs[i], domain, circleId, extra) });
    } catch { /* not ours */ }
  }
  return found;
}

