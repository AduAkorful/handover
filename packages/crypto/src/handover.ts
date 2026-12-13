// Handover crypto, v1 (plans/deliverables/12 §3). WebCrypto only, so the same code runs
// in the browser (deliverer and buyer devices) and in Node (backend checks, tests).
//
// Keys
//   Deliverer: X25519 (d, D) for encryption; Ed25519 (sk, VK) for signatures; seed S for slot secrets.
//   Buyer:     per request, ephemeral X25519 (b, B) for encryption and Ed25519 (rk, RK) for a review.
// Secrets
//   P_i = HMAC-SHA256(S, "delivered/v1/" ‖ i)        H_i = SHA-256(P_i)
//   Z   = X25519(d, B) = X25519(b, D)
// Request text (buyer → deliverer)
//   key = HKDF-SHA256(ikm Z, salt ∅, info "delivered/v1/request" ‖ B ‖ D), AES-256-GCM, AAD = B ‖ D
// Deliverable (deliverer → buyer)
//   K_i = HKDF-SHA256(ikm P_i ‖ Z, salt ∅, info "delivered/v1/content" ‖ H_i), AES-256-GCM, AAD = H_i
//   The hub learns P_i when it pays out, but never Z, so it can't read the deliverable.
// Pooled deliverable (one file, many backers j, each with their own slot i_j and key B_j)
//   CK  = 32 random bytes (content key), made once per delivery
//   C   = AES-256-GCM under HKDF(ikm CK, salt ∅, info "delivered/v1/pooled-content" ‖ u64be request_id), AAD = u64be request_id
//   W_j = AES-256-GCM of CK under HKDF(ikm P_j ‖ Z_j, salt ∅, info "delivered/v1/wrap" ‖ H_j), AAD = H_j
//   A backer opens W_j once their own payment settles, then C. The file is stored once.
// Signatures (Ed25519) over domain-separated messages
//   slot batch:  "delivered/v1/slots"      ‖ (u64be slot ‖ H)…
//   commitment:  "delivered/v1/commitment" ‖ u64be request_id ‖ H_i ‖ SHA-256(ciphertext) ‖ B ‖ RK ‖ SHA-256(preview)
//                (signed by the deliverer: "I delivered this file, with this preview, to this buyer")
//   pooled:      "delivered/v1/pooled-commitment" ‖ u64be request_id ‖ H_j ‖ SHA-256(C) ‖ SHA-256(W_j) ‖ B_j ‖ RK_j ‖ SHA-256(preview)
//                (one per backer, so each backer's receipt stands on its own)
//   leave:       "delivered/v1/leave" ‖ u64be request_id ‖ H_j   (signed by the backer's RK: take my pledge back)
//   review:      "delivered/v1/review" ‖ u64be request_id ‖ H_i ‖ u8 rating ‖ u8 flags ‖ SHA-256(text)
//                (signed by the buyer's RK; flags bit 0 = show the preview with the review)
// Subcontracting (deliverer A hands a single request to subcontractor S, keys X_S and VK_S)
//   handoff:     A → S, sealed under HKDF(ikm X25519(d_A, X_S), salt ∅, info "delivered/v1/handoff" ‖ u64be request_id ‖ H_i),
//                AAD = u64be request_id ‖ H_i. Carries the request text and K_i, never P_i, so S can seal
//                the deliverable for the buyer but can't settle anything on H_i.
//   delegation:  "delivered/v1/subcontract" ‖ u64be request_id ‖ H_i ‖ VK_S ‖ X_S ‖ u64be margin
//                (signed by A: "S may deliver this request for me; S pays me margin on H_i")
//                The commitment is then signed by S, and a receipt carries the delegation.
//   held:        "delivered/v1/sub-held" ‖ u64be request_id ‖ H_i ‖ u64be amount
//                (signed by S: "the hub's payout to me is locked on H_i"; A settles the margin only after it)
//   end:         "delivered/v1/sub-end" ‖ u64be request_id ‖ H_i   (signed by A to take it back, or by S to decline)
//   An empty preview hashes as SHA-256 of zero bytes.
// Sealed box format: nonce (12 bytes) ‖ AES-GCM ciphertext and tag. Hex for keys, hashes and signatures.

export type Hex = `0x${string}`;

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const NONCE_BYTES = 12;

export const DOMAIN = {
  slot: "delivered/v1/",
  slots: "delivered/v1/slots",
  request: "delivered/v1/request",
  content: "delivered/v1/content",
  commitment: "delivered/v1/commitment",
  pooledContent: "delivered/v1/pooled-content",
  wrap: "delivered/v1/wrap",
  pooledCommitment: "delivered/v1/pooled-commitment",
  leave: "delivered/v1/leave",
  review: "delivered/v1/review",
  handoff: "delivered/v1/handoff",
  subcontract: "delivered/v1/subcontract",
  subHeld: "delivered/v1/sub-held",
  subEnd: "delivered/v1/sub-end",
  marginKey: "delivered/v1/sub-margin-key",
  subMargin: "delivered/v1/sub-margin",
  wallet: "delivered/v1/wallet",
  maker: "delivered/v1/maker",
} as const;

// ---------- encoding ----------

export function toHex(b: Uint8Array): Hex {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s as Hex;
}

export function fromHex(h: string, bytes?: number): Uint8Array {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 || /[^0-9a-fA-F]/.test(s)) throw new TypeError("bad hex");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  if (bytes != null && out.length !== bytes) throw new RangeError(`expected ${bytes} bytes, got ${out.length}`);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u64be(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`bad integer ${n}`);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n));
  return b;
}

function u64big(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 64n) throw new RangeError(`bad amount ${n}`);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n);
  return b;
}

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// ---------- hashes and slot secrets ----------

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest("SHA-256", data));
}

export async function slotSecret(seed: Uint8Array, slot: number): Promise<Hex> {
  if (seed.length !== 32) throw new RangeError("seed must be 32 bytes");
  if (!Number.isSafeInteger(slot) || slot < 0) throw new RangeError(`bad slot ${slot}`);
  const key = await subtle.importKey("raw", seed, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(new Uint8Array(await subtle.sign("HMAC", key, enc.encode(DOMAIN.slot + slot))));
}

export async function paymentHash(preimage: Hex): Promise<Hex> {
  return toHex(await sha256(fromHex(preimage, 32)));
}

export async function slotBatch(seed: Uint8Array, first: number, count: number) {
  const out: { slot: number; paymentHash: Hex }[] = [];
  for (let k = 0; k < count; k++) out.push({ slot: first + k, paymentHash: await paymentHash(await slotSecret(seed, first + k)) });
  return out;
}

// ---------- keys ----------

export interface KeyPair {
  publicKey: Hex;
  privateKey: Hex;
}

async function generate(alg: "X25519" | "Ed25519"): Promise<KeyPair> {
  const usages: KeyUsage[] = alg === "X25519" ? ["deriveBits"] : ["sign", "verify"];
  const kp = (await subtle.generateKey({ name: alg }, true, usages)) as CryptoKeyPair;
  const jwk = await subtle.exportKey("jwk", kp.privateKey);
  return { publicKey: toHex(unb64url(jwk.x!)), privateKey: toHex(unb64url(jwk.d!)) };
}

export const generateX25519 = () => generate("X25519");
export const generateEd25519 = () => generate("Ed25519");

function importPrivate(alg: "X25519" | "Ed25519", kp: KeyPair) {
  const jwk: JsonWebKey = { kty: "OKP", crv: alg, x: b64url(fromHex(kp.publicKey, 32)), d: b64url(fromHex(kp.privateKey, 32)) };
  return subtle.importKey("jwk", jwk, { name: alg }, false, alg === "X25519" ? ["deriveBits"] : ["sign"]);
}

function importPublic(alg: "X25519" | "Ed25519", pub: Hex) {
  return subtle.importKey("raw", fromHex(pub, 32), { name: alg }, false, alg === "X25519" ? [] : ["verify"]);
}

/** Z = X25519(own private, their public). */
export async function sharedSecret(own: KeyPair, theirPublic: Hex): Promise<Uint8Array> {
  const priv = await importPrivate("X25519", own);
  const pub = await importPublic("X25519", theirPublic);
  const z = new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pub }, priv, 256));
  // RFC 7748 §6.1: reject the all-zero output from a low-order public key.
  if (z.every((x) => x === 0)) throw new Error("invalid public key");
  return z;
}

async function hkdf(ikm: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const base = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
    base,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

// ---------- AEAD ----------

async function seal(key: CryptoKey, plaintext: Uint8Array, aad: Uint8Array, nonce?: Uint8Array): Promise<Uint8Array> {
  const iv = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  if (iv.length !== NONCE_BYTES) throw new RangeError("nonce must be 12 bytes");
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plaintext));
  return concat(iv, ct);
}

async function open(key: CryptoKey, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  if (sealed.length < NONCE_BYTES + 16) throw new Error("ciphertext too short");
  try {
    return new Uint8Array(await subtle.decrypt(
      { name: "AES-GCM", iv: sealed.subarray(0, NONCE_BYTES), additionalData: aad },
      key,
      sealed.subarray(NONCE_BYTES),
    ));
  } catch {
    throw new Error("decryption failed");
  }
}

// ---------- request text: buyer → deliverer ----------

async function requestKey(z: Uint8Array, buyerPublic: Hex, delivererPublic: Hex) {
  const B = fromHex(buyerPublic, 32), D = fromHex(delivererPublic, 32);
  return { key: await hkdf(z, concat(enc.encode(DOMAIN.request), B, D)), aad: concat(B, D) };
}

/** Buyer side. `buyer` is the ephemeral pair (b, B) made for this request. */
export async function sealRequest(buyer: KeyPair, delivererPublic: Hex, text: Uint8Array, nonce?: Uint8Array) {
  const { key, aad } = await requestKey(await sharedSecret(buyer, delivererPublic), buyer.publicKey, delivererPublic);
  return seal(key, text, aad, nonce);
}

/** Deliverer side. */
export async function openRequest(deliverer: KeyPair, buyerPublic: Hex, sealed: Uint8Array) {
  const { key, aad } = await requestKey(await sharedSecret(deliverer, buyerPublic), buyerPublic, deliverer.publicKey);
  return open(key, sealed, aad);
}

// ---------- deliverable: deliverer → buyer ----------

async function contentKey(preimage: Hex, z: Uint8Array, domain: string = DOMAIN.content) {
  const h = fromHex(await paymentHash(preimage), 32);
  return { key: await hkdf(concat(fromHex(preimage, 32), z), concat(enc.encode(domain), h)), aad: h };
}

/** Deliverer side: encrypt under K_i = HKDF(P_i ‖ Z, …). */
export async function sealDeliverable(deliverer: KeyPair, buyerPublic: Hex, preimage: Hex, data: Uint8Array, nonce?: Uint8Array) {
  const { key, aad } = await contentKey(preimage, await sharedSecret(deliverer, buyerPublic));
  return seal(key, data, aad, nonce);
}

/** Buyer side, once the payment settled and returned P_i. */
export async function openDeliverable(buyer: KeyPair, delivererPublic: Hex, preimage: Hex, sealed: Uint8Array) {
  const { key, aad } = await contentKey(preimage, await sharedSecret(buyer, delivererPublic));
  return open(key, sealed, aad);
}

/** K_i as bytes, for handing to a subcontractor. It opens this one deliverable and nothing else. */
export async function deliverableKey(deliverer: KeyPair, buyerPublic: Hex, preimage: Hex): Promise<Uint8Array> {
  const { key } = await contentKey(preimage, await sharedSecret(deliverer, buyerPublic));
  return new Uint8Array(await subtle.exportKey("raw", key));
}

/** Subcontractor side: seal with K_i received in the handoff. Opens with openDeliverable. */
export async function sealWithDeliverableKey(k: Uint8Array, paymentHash: Hex, data: Uint8Array, nonce?: Uint8Array) {
  if (k.length !== 32) throw new RangeError("deliverable key must be 32 bytes");
  const key = await subtle.importKey("raw", k, "AES-GCM", false, ["encrypt"]);
  return seal(key, data, fromHex(paymentHash, 32), nonce);
}

// ---------- subcontract handoff: deliverer → subcontractor ----------

async function handoffKey(z: Uint8Array, requestId: number, paymentHash: string, domain: string = DOMAIN.handoff) {
  const ad = concat(u64be(requestId), fromHex(paymentHash, 32));
  return { key: await hkdf(z, concat(enc.encode(domain), ad)), aad: ad };
}

export async function sealHandoff(deliverer: KeyPair, subPublic: Hex, requestId: number, paymentHash: Hex, data: Uint8Array, nonce?: Uint8Array) {
  const { key, aad } = await handoffKey(await sharedSecret(deliverer, subPublic), requestId, paymentHash);
  return seal(key, data, aad, nonce);
}

export async function openHandoff(sub: KeyPair, delivererPublic: Hex, requestId: number, paymentHash: Hex, sealed: Uint8Array) {
  const { key, aad } = await handoffKey(await sharedSecret(sub, delivererPublic), requestId, paymentHash);
  return open(key, sealed, aad);
}

/**
 * The margin invoice, deliverer → subcontractor. Sealed so the hub never learns its amount:
 * fnn invoices carry no payment secret, so anyone who knows the hash, the payee's node and
 * the exact amount can pay one. The deliverer releases P_i only for exactly that amount.
 */
export async function sealMarginInvoice(deliverer: KeyPair, subPublic: Hex, requestId: number, paymentHash: Hex, invoice: string, nonce?: Uint8Array) {
  const { key, aad } = await handoffKey(await sharedSecret(deliverer, subPublic), requestId, paymentHash, DOMAIN.marginKey);
  return seal(key, enc.encode(invoice), aad, nonce);
}

export async function openMarginInvoice(sub: KeyPair, delivererPublic: Hex, requestId: number, paymentHash: Hex, sealed: Uint8Array) {
  const { key, aad } = await handoffKey(await sharedSecret(sub, delivererPublic), requestId, paymentHash, DOMAIN.marginKey);
  return new TextDecoder().decode(await open(key, sealed, aad));
}

// ---------- pooled deliverable: one file, a key wrapped per backer ----------

export const CONTENT_KEY_BYTES = 32;

export function newContentKey(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(CONTENT_KEY_BYTES));
}

async function pooledKey(contentKey: Uint8Array, requestId: number) {
  if (contentKey.length !== CONTENT_KEY_BYTES) throw new RangeError("content key must be 32 bytes");
  const id = u64be(requestId);
  return { key: await hkdf(contentKey, concat(enc.encode(DOMAIN.pooledContent), id)), aad: id };
}

export async function sealPooled(contentKey: Uint8Array, requestId: number, data: Uint8Array, nonce?: Uint8Array) {
  const { key, aad } = await pooledKey(contentKey, requestId);
  return seal(key, data, aad, nonce);
}

export async function openPooled(contentKey: Uint8Array, requestId: number, sealed: Uint8Array) {
  const { key, aad } = await pooledKey(contentKey, requestId);
  return open(key, sealed, aad);
}

/** Deliverer side: W_j, the content key sealed to one backer under P_j ‖ Z_j. */
export async function wrapContentKey(deliverer: KeyPair, buyerPublic: Hex, preimage: Hex, ck: Uint8Array, nonce?: Uint8Array) {
  if (ck.length !== CONTENT_KEY_BYTES) throw new RangeError("content key must be 32 bytes");
  const { key, aad } = await contentKey(preimage, await sharedSecret(deliverer, buyerPublic), DOMAIN.wrap);
  return seal(key, ck, aad, nonce);
}

/** Backer side, once their own payment settled and returned P_j. */
export async function unwrapContentKey(buyer: KeyPair, delivererPublic: Hex, preimage: Hex, wrapped: Uint8Array) {
  const { key, aad } = await contentKey(preimage, await sharedSecret(buyer, delivererPublic), DOMAIN.wrap);
  const ck = await open(key, wrapped, aad);
  if (ck.length !== CONTENT_KEY_BYTES) throw new Error("decryption failed");
  return ck;
}

// ---------- signatures ----------

export function slotBatchMessage(slots: { slot: number; paymentHash: string }[]): Uint8Array {
  return concat(enc.encode(DOMAIN.slots), ...slots.flatMap((s) => [u64be(s.slot), fromHex(s.paymentHash, 32)]));
}

export interface CommitmentFields {
  requestId: number;
  paymentHash: string;
  ciphertext: Uint8Array;
  buyerPublicKey: string;
  reviewPublicKey: string;
  preview?: Uint8Array;
  /** Pooled requests only: this backer's wrapped content key W_j. */
  wrappedKey?: Uint8Array;
}

export async function commitmentMessage(f: CommitmentFields): Promise<Uint8Array> {
  return commitmentMessageFromHashes({
    ...f,
    ciphertextSha256: toHex(await sha256(f.ciphertext)),
    previewSha256: toHex(await sha256(f.preview ?? new Uint8Array(0))),
    wrappedKeySha256: f.wrappedKey ? toHex(await sha256(f.wrappedKey)) : undefined,
  });
}

/** The same message, built from the hashes a receipt carries instead of the files. */
export function commitmentMessageFromHashes(f: {
  requestId: number;
  paymentHash: string;
  ciphertextSha256: string;
  buyerPublicKey: string;
  reviewPublicKey: string;
  previewSha256: string;
  /** Present for a pooled request: the message then uses the pooled layout. */
  wrappedKeySha256?: string | null;
}): Uint8Array {
  if (f.wrappedKeySha256) return concat(
    enc.encode(DOMAIN.pooledCommitment),
    u64be(f.requestId),
    fromHex(f.paymentHash, 32),
    fromHex(f.ciphertextSha256, 32),
    fromHex(f.wrappedKeySha256, 32),
    fromHex(f.buyerPublicKey, 32),
    fromHex(f.reviewPublicKey, 32),
    fromHex(f.previewSha256, 32),
  );
  return concat(
    enc.encode(DOMAIN.commitment),
    u64be(f.requestId),
    fromHex(f.paymentHash, 32),
    fromHex(f.ciphertextSha256, 32),
    fromHex(f.buyerPublicKey, 32),
    fromHex(f.reviewPublicKey, 32),
    fromHex(f.previewSha256, 32),
  );
}

export const MAX_REVIEW_TEXT_BYTES = 2000;

export interface ReviewFields {
  requestId: number;
  paymentHash: string;
  rating: number;
  text: string;
  showPreview: boolean;
}

export async function reviewMessage(f: ReviewFields): Promise<Uint8Array> {
  if (!Number.isInteger(f.rating) || f.rating < 1 || f.rating > 5) throw new RangeError("rating must be 1-5");
  const text = enc.encode(f.text);
  if (text.length > MAX_REVIEW_TEXT_BYTES) throw new RangeError("review text is too long");
  return concat(
    enc.encode(DOMAIN.review),
    u64be(f.requestId),
    fromHex(f.paymentHash, 32),
    Uint8Array.of(f.rating, f.showPreview ? 1 : 0),
    await sha256(text),
  );
}

/** Anything else a maker tells the hub to do: `payload` is the exact JSON text sent with it. */
export async function makerMessage(f: { delivererId: number; action: "offer" | "decline"; payload: string; time: number }): Promise<Uint8Array> {
  const action = enc.encode(f.action);
  return concat(enc.encode(DOMAIN.maker), u64be(f.delivererId), Uint8Array.of(action.length), action, await sha256(enc.encode(f.payload)), u64be(f.time));
}

/** A maker naming the wallet they're paid into, by its node's public key (33 bytes, no 0x). */
export function walletMessage(f: { pubkey: string; time: number }): Uint8Array {
  return concat(enc.encode(DOMAIN.wallet), u64be(f.time), fromHex(`0x${f.pubkey}`, 33));
}

/** A backer asks for their pledge back before delivery starts. Signed with their review key RK. */
export function leaveMessage(f: { requestId: number; paymentHash: string }): Uint8Array {
  return concat(enc.encode(DOMAIN.leave), u64be(f.requestId), fromHex(f.paymentHash, 32));
}

export interface DelegationFields {
  requestId: number;
  paymentHash: string;
  subSigningPublicKey: string;
  subX25519PublicKey: string;
  /** Shannons the subcontractor pays the deliverer, on the same hash. */
  margin: bigint;
}

/** Signed by the deliverer: this subcontractor may deliver this request and pays them `margin`. */
export function delegationMessage(f: DelegationFields): Uint8Array {
  return concat(
    enc.encode(DOMAIN.subcontract), u64be(f.requestId), fromHex(f.paymentHash, 32),
    fromHex(f.subSigningPublicKey, 32), fromHex(f.subX25519PublicKey, 32), u64big(f.margin),
  );
}

/** Signed by the subcontractor once the hub's payout to them is locked on their node. */
export function subHeldMessage(f: { requestId: number; paymentHash: string; amount: bigint }): Uint8Array {
  return concat(enc.encode(DOMAIN.subHeld), u64be(f.requestId), fromHex(f.paymentHash, 32), u64big(f.amount));
}

/** Signed by the deliverer over the sealed margin invoice, so nobody else can replace it on the hub. */
export function subMarginMessage(f: { requestId: number; paymentHash: string; sealedSha256: string }): Uint8Array {
  return concat(enc.encode(DOMAIN.subMargin), u64be(f.requestId), fromHex(f.paymentHash, 32), fromHex(f.sealedSha256, 32));
}

/** Ends a subcontract before delivery: signed by the deliverer (take it back) or the subcontractor (decline). */
export function subEndMessage(f: { requestId: number; paymentHash: string }): Uint8Array {
  return concat(enc.encode(DOMAIN.subEnd), u64be(f.requestId), fromHex(f.paymentHash, 32));
}

export async function sign(signer: KeyPair, message: Uint8Array): Promise<Hex> {
  return toHex(new Uint8Array(await subtle.sign("Ed25519", await importPrivate("Ed25519", signer), message)));
}

export async function verify(publicKey: Hex, message: Uint8Array, signature: string): Promise<boolean> {
  try {
    return await subtle.verify("Ed25519", await importPublic("Ed25519", publicKey), fromHex(signature, 64), message);
  } catch {
    return false;
  }
}

// ---------- building blocks shared with circles.ts ----------

export { concat, u64be, hkdf as hkdfAesKey, seal as aeadSeal, open as aeadOpen, importPrivate, importPublic };
