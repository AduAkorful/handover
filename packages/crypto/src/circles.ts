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

/** The kinds of circle. The app offers these and the hub accepts no others. */
export const TEMPLATE_IDS = ["exchange", "gifts", "feedback", "letters", "own"] as const;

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

// ---------- the draw: onions, rounds, shufflers ----------

function layerExtra(attempt: number, round: number) {
  return concat(u8(attempt), u8(round));
}

/**
 * Wrap a draw key in one layer per shuffler; shufflers[0] peels first. `ephs` and `nonces`
 * (one per layer, outermost first) are for test vectors only.
 */
export async function buildOnion(drawKey: Hex, shufflers: Hex[], circleId: string, attempt: number, test?: { ephs: KeyPair[]; nonces: Uint8Array[] }) {
  let blob = fromHex(drawKey, DRAW_KEY_BYTES);
  for (let j = shufflers.length - 1; j >= 0; j--) {
    blob = await sealTo(shufflers[j], blob, CIRCLE_DOMAIN.layer, circleId, layerExtra(attempt, j), {
      eph: test?.ephs[j], nonce: test?.nonces[j],
    });
  }
  return blob;
}

/** Expected size of an onion entry after `peeled` of `k` layers are removed. */
export function onionBytes(k: number, peeled: number) {
  return DRAW_KEY_BYTES + (k - peeled) * LAYER_OVERHEAD;
}

/** A uniform integer in [0, n) from crypto randomness, by rejection sampling. */
export function randomBelow(n: number, rand: (buf: Uint32Array) => Uint32Array = (b) => globalThis.crypto.getRandomValues(b)): number {
  if (!Number.isInteger(n) || n <= 0 || n > 2 ** 32) throw new RangeError(`bad bound ${n}`);
  const limit = 2 ** 32 - (2 ** 32 % n);
  const buf = new Uint32Array(1);
  for (;;) {
    rand(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

/** Fisher–Yates, in place. */
export function shuffle<T>(items: T[], rand?: (buf: Uint32Array) => Uint32Array): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1, rand);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Shuffler j's round: peel its layer off every entry, check they all open, are the right
 * size and are distinct, then shuffle. Throws if anything is wrong, so the member signs no-go.
 */
export async function peelAndShuffle(own: KeyPair, list: Uint8Array[], circleId: string, attempt: number, round: number, k: number, rand?: (buf: Uint32Array) => Uint32Array) {
  const out: Uint8Array[] = [];
  const want = onionBytes(k, round + 1);
  for (const entry of list) {
    if (entry.length !== onionBytes(k, round)) throw new Error("an entry has the wrong size");
    let inner: Uint8Array;
    try {
      inner = await openFrom(own, entry, CIRCLE_DOMAIN.layer, circleId, layerExtra(attempt, round));
    } catch {
      throw new Error("an entry doesn't open");
    }
    if (inner.length !== want) throw new Error("an entry has the wrong size");
    out.push(inner);
  }
  const seen = new Set(out.map((b) => toHex(b)));
  if (seen.size !== out.length) throw new Error("two entries are the same");
  return shuffle(out, rand);
}

/** Members who shuffle, in peel order: the host first, then by SHA-256(circle_id ‖ IK). */
export async function pickShufflers(circleId: string, hostIK: Hex, memberIKs: Hex[], max = MAX_SHUFFLERS): Promise<Hex[]> {
  const others = await Promise.all(
    memberIKs.filter((ik) => ik.toLowerCase() !== hostIK.toLowerCase()).map(async (ik) => ({
      ik,
      rank: toHex(await sha256(concat(enc.encode(CIRCLE_DOMAIN.shuffler), circleIdBytes(circleId), fromHex(ik, 32)))),
    })),
  );
  others.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  return [hostIK, ...others.slice(0, Math.min(memberIKs.length, max) - 1).map((o) => o.ik)];
}

/** Canonical encoding of a list of blobs, for hashing: u32be count ‖ (u32be length ‖ bytes)… */
export function encodeList(list: Uint8Array[]): Uint8Array {
  return concat(u32be(list.length), ...list.flatMap((b) => [u32be(b.length), b]));
}

export async function listHash(list: Uint8Array[]): Promise<Hex> {
  return toHex(await sha256(encodeList(list)));
}

/**
 * Checks a member runs on the final list before signing go. Returns this member's seat.
 * Signature chain and "my onion is in the posted list" are checked by the caller, which has them.
 */
export function findSeat(finalList: Uint8Array[], drawKey: Hex, n: number): number {
  if (finalList.length !== n) throw new Error(`the final list has ${finalList.length} entries, expected ${n}`);
  if (finalList.some((x) => x.length !== DRAW_KEY_BYTES)) throw new Error("an entry in the final list isn't a key");
  if (new Set(finalList.map((b) => toHex(b))).size !== n) throw new Error("the final list has a repeated entry");
  const mine = fromHex(drawKey, DRAW_KEY_BYTES);
  const seats = finalList.flatMap((x, i) => (sameBytes(x, mine) ? [i] : []));
  if (seats.length !== 1) throw new Error("my draw key isn't in the final list");
  return seats[0];
}

/** In a loop the member at seat i makes for seat i+1, and receives from seat i−1. */
export const personOf = (seat: number, n: number) => (seat + 1) % n;
export const giverOf = (seat: number, n: number) => (seat - 1 + n) % n;

// ---------- cards ----------

export const sealCard = async (giverDrawKey: Hex, card: Uint8Array, circleId: string, o?: SealOpts) =>
  sealTo(giverDrawKey, pad(card, CARD_BYTES), CIRCLE_DOMAIN.card, circleId, undefined, o);

/** The giver trial-opens every card; exactly one should open. */
export async function findMyCard(drawKey: KeyPair, cards: Uint8Array[], circleId: string) {
  const found = await trialOpen(drawKey, cards, CIRCLE_DOMAIN.card, circleId);
  if (found.length !== 1) throw new Error(found.length ? "more than one card opened" : "no card is for me");
  return { index: found[0].index, card: unpad(found[0].plaintext) };
}

// ---------- pieces: tag (with hint) and body ----------

export const HINT_KIND = { none: 0, text: 1, jpeg: 2, png: 3, webp: 4 } as const;
export type Hint = { kind: "text"; text: string } | { kind: "jpeg" | "png" | "webp"; data: Uint8Array };

function encodeHint(h?: Hint): { kind: number; bytes: Uint8Array } {
  if (!h) return { kind: HINT_KIND.none, bytes: new Uint8Array(0) };
  if (h.kind === "text") {
    if ([...h.text].length > MAX_HINT_TEXT_CHARS) throw new RangeError(`a hint is at most ${MAX_HINT_TEXT_CHARS} characters`);
    return { kind: HINT_KIND.text, bytes: enc.encode(h.text) };
  }
  if (h.data.length > MAX_HINT_IMAGE_BYTES) throw new RangeError("the hint picture is too large");
  return { kind: HINT_KIND[h.kind], bytes: h.data };
}

function decodeHint(kind: number, bytes: Uint8Array): Hint | undefined {
  if (kind === HINT_KIND.none) return undefined;
  if (kind === HINT_KIND.text) return { kind: "text", text: new TextDecoder().decode(bytes) };
  const name = (Object.keys(HINT_KIND) as (keyof typeof HINT_KIND)[]).find((k) => HINT_KIND[k] === kind);
  if (name === "jpeg" || name === "png" || name === "webp") return { kind: name, data: bytes };
  throw new Error("unknown hint kind");
}

/** Bytes the giver's signature covers for the hint. */
export function hintBytes(h?: Hint): Uint8Array {
  const { kind, bytes } = encodeHint(h);
  return concat(u8(kind), bytes);
}

export interface PieceHeader {
  name?: string;
  type?: string;
  /** Names shown: the giver's IVK and their signature (pieceSigMessage). */
  giver?: { ivk: Hex; sig: Hex };
  /** Names never: a reply key the giver keeps, so a thank-you note can reach them without a name (§4.10.2). */
  reply?: Hex;
  /** Names shown: the giver's own maker page, if they chose to send it along (§4.10.7). Their claim, not signed. */
  maker?: string;
}

export interface SealedPiece {
  /** E ‖ nonce ‖ ciphertext, exactly TAG_BYTES. */
  tag: Uint8Array;
  /** nonce ‖ ciphertext, a bucket size. */
  body: Uint8Array;
}

async function pieceKeys(z: Uint8Array, zo: Uint8Array, circleId: string, E: Uint8Array, X: Uint8Array) {
  const id = circleIdBytes(circleId);
  return {
    tagKey: await hkdfAesKey(z, concat(enc.encode(CIRCLE_DOMAIN.tag), id, E, X)),
    bodyKey: await hkdfAesKey(concat(z, zo), concat(enc.encode(CIRCLE_DOMAIN.piece), id, E, X)),
    aad: concat(id, E),
  };
}

/**
 * Giver side: seal a piece to the recipient's key (their draw key, or the honoree's identity
 * key in letters circles) and the circle's opening key ρ.
 */
export async function sealPiece(
  recipient: Hex,
  openingPublic: Hex,
  circleId: string,
  piece: { header: PieceHeader; content: Uint8Array; hint?: Hint },
  o: SealOpts & { bodyNonce?: Uint8Array } = {},
): Promise<SealedPiece> {
  if (piece.content.length > MAX_PIECE_BYTES) throw new RangeError("the piece is larger than 10 MB");
  const e = await ephemeral(o.eph);
  const E = fromHex(e.publicKey, 32), X = fromHex(recipient, 32);
  const { tagKey, bodyKey, aad } = await pieceKeys(await dh(e, recipient), await dh(e, openingPublic), circleId, E, X);
  const header = enc.encode(JSON.stringify(piece.header));
  const plain = concat(u32be(header.length), header, piece.content);
  const body = await aeadSeal(bodyKey, pad(plain, bucketFor(plain.length)), aad, o.bodyNonce);
  const hint = encodeHint(piece.hint);
  const tagPlain = concat(u8(1), await sha256(body), u8(hint.kind), u32be(hint.bytes.length), hint.bytes);
  const tag = concat(E, await aeadSeal(tagKey, pad(tagPlain, TAG_PLAINTEXT_BYTES), aad, o.nonce));
  return { tag, body };
}

export interface OpenedTag {
  index: number;
  /** SHA-256 of the body this tag goes with. */
  bodySha256: Hex;
  hint?: Hint;
}

/** Recipient side, any time: which tags are for me, and their hints. */
export async function findMyTags(own: KeyPair, tags: Uint8Array[], circleId: string): Promise<OpenedTag[]> {
  const X = fromHex(own.publicKey, 32);
  const out: OpenedTag[] = [];
  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    if (t.length !== TAG_BYTES) continue;
    const E = t.subarray(0, 32);
    let z: Uint8Array;
    try {
      z = await dh(own, toHex(E));
    } catch {
      continue;
    }
    const id = circleIdBytes(circleId);
    const key = await hkdfAesKey(z, concat(enc.encode(CIRCLE_DOMAIN.tag), id, E, X));
    let plain: Uint8Array;
    try {
      plain = unpad(await aeadOpen(key, t.subarray(32), concat(id, E)));
    } catch {
      continue;
    }
    if (plain[0] !== 1 || plain.length < 38) throw new Error("unknown tag version");
    const len = readU32(plain, 34);
    if (38 + len !== plain.length) throw new Error("bad tag");
    out.push({ index: i, bodySha256: toHex(plain.subarray(1, 33)), hint: decodeHint(plain[33], plain.subarray(38, 38 + len)) });
  }
  return out;
}

/** Recipient side, after the opening: needs the tag (for E), the body and the released r. */
export async function openPiece(own: KeyPair, opening: KeyPair, circleId: string, tag: Uint8Array, body: Uint8Array) {
  const E = tag.subarray(0, 32);
  const X = fromHex(own.publicKey, 32);
  const { bodyKey, aad } = await pieceKeys(await dh(own, toHex(E)), await dh(opening, toHex(E)), circleId, E, X);
  const plain = unpad(await aeadOpen(bodyKey, body, aad));
  const hl = readU32(plain, 0);
  if (4 + hl > plain.length) throw new Error("bad piece");
  const header = JSON.parse(new TextDecoder().decode(plain.subarray(4, 4 + hl))) as PieceHeader;
  return { header, content: plain.subarray(4 + hl) };
}

/** Check that a released opening private key r is the half of ρ in the hat's record. */
export async function openingKeyMatches(r: Hex, openingPublic: Hex): Promise<boolean> {
  try {
    return (await publicFromPrivate(r)).toLowerCase() === openingPublic.toLowerCase();
  } catch {
    return false;
  }
}

/** X25519 public key from a private scalar: X25519(d, 9). */
export async function publicFromPrivate(privateKey: Hex): Promise<Hex> {
  const base = new Uint8Array(32);
  base[0] = 9;
  const pkcs8 = concat(fromHex("0x302e020100300506032b656e04220420"), fromHex(privateKey, 32));
  const priv = await subtle.importKey("pkcs8", pkcs8, { name: "X25519" }, true, ["deriveBits"]);
  const pub = await subtle.importKey("raw", base, { name: "X25519" }, false, []);
  return toHex(new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pub }, priv, 256)));
}

// ---------- circle key C ----------

async function circleKey(c: Uint8Array, circleId: string, purpose: string) {
  if (c.length !== 32) throw new RangeError("circle key must be 32 bytes");
  const ad = concat(circleIdBytes(circleId), enc.encode(purpose));
  return { key: await hkdfAesKey(c, concat(enc.encode(CIRCLE_DOMAIN.circle), ad)), aad: ad };
}

export async function sealForCircle(c: Uint8Array, circleId: string, purpose: string, data: Uint8Array, nonce?: Uint8Array) {
  const { key, aad } = await circleKey(c, circleId, purpose);
  return aeadSeal(key, data, aad, nonce);
}

export async function openForCircle(c: Uint8Array, circleId: string, purpose: string, sealed: Uint8Array) {
  const { key, aad } = await circleKey(c, circleId, purpose);
  return aeadOpen(key, sealed, aad);
}

/** Host → on-call maker: C sealed to the maker's X25519 key. */
export const sealCircleKeyTo = (makerPublic: Hex, c: Uint8Array, circleId: string, o?: SealOpts) =>
  sealTo(makerPublic, c, CIRCLE_DOMAIN.onCall, circleId, undefined, o);

export async function openCircleKey(maker: KeyPair, sealed: Uint8Array, circleId: string) {
  const c = await openFrom(maker, sealed, CIRCLE_DOMAIN.onCall, circleId);
  if (c.length !== 32) throw new Error("decryption failed");
  return c;
}

/**
 * Host → chip-in maker: a copy of the chip-in note sealed to the maker's X25519 key, so the maker
 * can read what to make while the hub still can't. The note is padded to CHIP_IN_NOTE_BYTES first,
 * so every sealed copy is the same size.
 */
export const CHIP_IN_NOTE_BYTES = 1024;
export const SEALED_CHIP_IN_MAKER_BYTES = 32 + CHIP_IN_NOTE_BYTES + OVERHEAD;

export async function sealChipInNoteTo(makerPublic: Hex, note: Uint8Array, circleId: string, o?: SealOpts) {
  return sealTo(makerPublic, pad(note, CHIP_IN_NOTE_BYTES), CIRCLE_DOMAIN.chipInMaker, circleId, undefined, o);
}

export async function openChipInNote(maker: KeyPair, sealed: Uint8Array, circleId: string) {
  if (sealed.length !== SEALED_CHIP_IN_MAKER_BYTES) throw new Error("decryption failed");
  return unpad(await openFrom(maker, sealed, CIRCLE_DOMAIN.chipInMaker, circleId));
}

/** Recipient → giver, after the opening: a thank-you note sealed to the giver's identity key. */
export const sealThanks = (giverIK: Hex, note: Uint8Array, circleId: string, o?: SealOpts) =>
  sealTo(giverIK, note, CIRCLE_DOMAIN.thanks, circleId, undefined, o);

export const openThanks = (own: KeyPair, sealed: Uint8Array, circleId: string) =>
  openFrom(own, sealed, CIRCLE_DOMAIN.thanks, circleId);

/** A thank-you note is padded to 2 KB, so every sealed note is the same size. */
export const NOTE_BYTES = 2048;
export const SEALED_NOTE_BYTES = 32 + NOTE_BYTES + OVERHEAD;

// ---------- after the opening (§4.10) ----------

/**
 * A shelf item, sealed under the circle key C with a key of its own:
 * AES-GCM under HKDF(C, "circles/v1/shelf" ‖ circle_id ‖ nonce). Output: nonce ‖ ciphertext.
 */
export async function sealShelfItem(c: Uint8Array, circleId: string, plaintext: Uint8Array, nonce = globalThis.crypto.getRandomValues(new Uint8Array(12))) {
  if (c.length !== 32) throw new RangeError("circle key must be 32 bytes");
  const id = circleIdBytes(circleId);
  const key = await hkdfAesKey(c, concat(enc.encode(CIRCLE_DOMAIN.shelf), id, nonce));
  return aeadSeal(key, plaintext, id, nonce);
}

export async function openShelfItem(c: Uint8Array, circleId: string, sealed: Uint8Array) {
  if (c.length !== 32) throw new RangeError("circle key must be 32 bytes");
  if (sealed.length < OVERHEAD) throw new Error("decryption failed");
  const id = circleIdBytes(circleId);
  const key = await hkdfAesKey(c, concat(enc.encode(CIRCLE_DOMAIN.shelf), id, sealed.subarray(0, 12)));
  return aeadOpen(key, sealed, id);
}

/** Run it again: the next round's code and circle key, sealed under this round's C (purpose "next"). */
export const NEXT_NOTICE_BYTES = 256;
export const SEALED_NEXT_NOTICE_BYTES = NEXT_NOTICE_BYTES + OVERHEAD;
/** A birthday (day and month), sealed under C (purpose "birthday"). */
export const BIRTHDAY_BYTES = 16;
export const SEALED_BIRTHDAY_BYTES = BIRTHDAY_BYTES + OVERHEAD;

/** A member's picture, under the circle key: every one is padded to this, so its size says nothing. */
export const PICTURE_BYTES = 24 * 1024;
export const SEALED_PICTURE_BYTES = PICTURE_BYTES + OVERHEAD;

/** An invite to a letters circle started from this one, sealed to one member's identity key. Padded, so all invites are one size. */
export const INVITE_BYTES = 512;
export const SEALED_INVITE_BYTES = 32 + INVITE_BYTES + OVERHEAD;

export const sealInvite = (memberIK: Hex, invite: Uint8Array, parentCircleId: string, o?: SealOpts) =>
  sealTo(memberIK, pad(invite, INVITE_BYTES), CIRCLE_DOMAIN.invite, parentCircleId, undefined, o);

export async function findMyInvites(own: KeyPair, invites: Uint8Array[], parentCircleId: string) {
  return (await trialOpen(own, invites, CIRCLE_DOMAIN.invite, parentCircleId)).map((f) => unpad(f.plaintext));
}

/**
 * Signed with an old circle's identity signing key when joining a new one with a record:
 * binds that old membership to the new circle and the new identity key, so it can't be replayed.
 */
export function recordMessage(f: { circleId: string; ik: string }) {
  return concat(enc.encode(CIRCLE_DOMAIN.record), circleIdBytes(f.circleId), fromHex(f.ik, 32));
}

// ---------- chip in: the honoree's wrapped content key ----------

async function chipInKey(z: Uint8Array, zo: Uint8Array, circleId: string, requestId: number) {
  const ad = concat(circleIdBytes(circleId), u64be(requestId));
  return { key: await hkdfAesKey(concat(z, zo), concat(enc.encode(CIRCLE_DOMAIN.chipIn), ad)), aad: ad };
}

/** Maker side: W_h, opened by the honoree only once r is released. */
export async function wrapForHonoree(maker: KeyPair, honoreeIK: Hex, openingPublic: Hex, circleId: string, requestId: number, ck: Uint8Array, nonce?: Uint8Array) {
  if (ck.length !== 32) throw new RangeError("content key must be 32 bytes");
  const { key, aad } = await chipInKey(await dh(maker, honoreeIK), await dh(maker, openingPublic), circleId, requestId);
  return aeadSeal(key, ck, aad, nonce);
}

/** Honoree side, after the opening. */
export async function unwrapForHonoree(honoree: KeyPair, opening: KeyPair, makerPublic: Hex, circleId: string, requestId: number, wrapped: Uint8Array) {
  const { key, aad } = await chipInKey(await dh(honoree, makerPublic), await dh(opening, makerPublic), circleId, requestId);
  const ck = await aeadOpen(key, wrapped, aad);
  if (ck.length !== 32) throw new Error("decryption failed");
  return ck;
}

// ---------- signed messages ----------

/** Every write to the hub, signed by the member's IVK. */
export async function actionMessage(f: { circleId: string; action: string; body: Uint8Array; time: number }) {
  const a = enc.encode(f.action);
  return concat(enc.encode(CIRCLE_DOMAIN.action), circleIdBytes(f.circleId), u8(a.length), a, await sha256(f.body), u64be(f.time));
}

/** Shuffler j: "I turned this list into that one." */
export function roundMessage(f: { circleId: string; attempt: number; round: number; inputHash: string; outputHash: string }) {
  return concat(enc.encode(CIRCLE_DOMAIN.round), circleIdBytes(f.circleId), u8(f.attempt), u8(f.round), fromHex(f.inputHash, 32), fromHex(f.outputHash, 32));
}

/** Every member: go (ok) or no-go over the final list. */
export function goMessage(f: { circleId: string; attempt: number; ok: boolean; finalHash: string }) {
  return concat(enc.encode(CIRCLE_DOMAIN.go), circleIdBytes(f.circleId), u8(f.attempt), u8(f.ok ? 1 : 0), fromHex(f.finalHash, 32));
}

/** The hat's record, written to CKB: commits to the final list, the opening key ρ, the time and the count. */
export async function hatRecord(f: { circleId: string; finalHash: string; openingPublic: string; opensAt: number; n: number }): Promise<Hex> {
  return toHex(await sha256(concat(
    enc.encode(CIRCLE_DOMAIN.hat), circleIdBytes(f.circleId), fromHex(f.finalHash, 32), fromHex(f.openingPublic, 32), u64be(f.opensAt), u16be(f.n),
  )));
}

/** Names shown: "this draw key was mine". Signed by IVK after the opening. */
export function claimMessage(f: { circleId: string; drawKey: string }) {
  return concat(enc.encode(CIRCLE_DOMAIN.claim), circleIdBytes(f.circleId), fromHex(f.drawKey, 32));
}

/** Names shown: the giver signs what they made, for whom, with which hint. Goes inside the body. */
export async function pieceSigMessage(f: { circleId: string; recipient: string; content: Uint8Array; hint?: Hint }) {
  return concat(enc.encode(CIRCLE_DOMAIN.pieceSig), circleIdBytes(f.circleId), fromHex(f.recipient, 32), await sha256(f.content), await sha256(hintBytes(f.hint)));
}

/** Signed by the maker of a chip-in gift: W_h is for this honoree and this opening (§4.9.3). */
export async function giftMessage(f: { circleId: string; requestId: number; ciphertextSha256: string; wrappedKey: Uint8Array; honoreeIK: string; openingPublic: string }) {
  return concat(enc.encode(CIRCLE_DOMAIN.gift), circleIdBytes(f.circleId), u64be(f.requestId), fromHex(f.ciphertextSha256, 32),
    await sha256(f.wrappedKey), fromHex(f.honoreeIK, 32), fromHex(f.openingPublic, 32));
}

/** Signed by the hub: this member sealed on time. */
export function showedUpMessage(f: { circleId: string; ik: string; handle: string; sealedAt: number; record: string }) {
  const h = enc.encode(f.handle);
  return concat(enc.encode(CIRCLE_DOMAIN.showedUp), circleIdBytes(f.circleId), fromHex(f.ik, 32), u8(h.length), h, u64be(f.sealedAt), fromHex(f.record, 32));
}

// ---------- proof you showed up (§4.9.6) ----------

/** The hub's signed statement that a member sealed on time. `record` is the hat's record (zeros for letters circles, which have no draw). */
export interface ShowedUp {
  version: 1;
  circleId: Hex;
  ik: Hex;
  handle: string;
  sealedAt: number;
  record: Hex;
  hubPublicKey: Hex;
  signature: Hex;
}

/** Checks a showed-up statement offline. It rests on the hub's signature alone, so it trusts the hub. */
export async function verifyShowedUp(s: ShowedUp, trustedHubKey?: Hex): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (s.version !== 1) return { ok: false, reason: "unknown version" };
  if (trustedHubKey && trustedHubKey.toLowerCase() !== s.hubPublicKey.toLowerCase()) return { ok: false, reason: "signed by a different hub" };
  const msg = showedUpMessage({ circleId: s.circleId, ik: s.ik, handle: s.handle, sealedAt: s.sealedAt, record: s.record });
  if (!(await verify(s.hubPublicKey, msg, s.signature))) return { ok: false, reason: "the hub's signature doesn't match" };
  return { ok: true };
}
