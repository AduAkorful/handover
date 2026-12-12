// End-to-end check of the backend against the local testnet nodes (infra/local/fiber.sh):
// the backend drives the hub node; this script plays the buyer and the deliverer.
//
//   node apps/backend/scripts/e2e.ts [happy|decline|deadline|restart ...]
//
// Results are appended to apps/backend/scripts/e2e-results.jsonl.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as c from "../../../packages/crypto/src/handover.ts";
import { matchesHash, verifyReceipt } from "../../../packages/crypto/src/receipt.ts";
import { slotHashes, slotSecret } from "../../../packages/crypto/src/slots.ts";
import { createFiberClient, type Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { createApi } from "../src/api.ts";
import { openDb } from "../src/db.ts";
import { Driver } from "../src/driver.ts";
import { Service } from "../src/service.ts";
import { DEFAULT_CONFIG, type HubConfig } from "../src/types.ts";

const RESULTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "e2e-results.jsonl");
const PORT = 8401;
const API = `http://127.0.0.1:${PORT}`;
const PRICE = 10_0000_0000n; // 10 CKB
const hub = createFiberClient("http://127.0.0.1:8341");
const buyer = createFiberClient("http://127.0.0.1:8340");
const deliverer = "http://127.0.0.1:8342";

const dir = mkdtempSync(path.join(tmpdir(), "handover-e2e-"));
const cfg: HubConfig = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs") };
const log = { info() {}, error: (m: string, d?: object) => console.error("  [backend]", m, JSON.stringify(d)) };
const db = openDb(path.join(dir, "e2e.db"));
const svc = new Service(db, hub, cfg);
let driver = new Driver(db, hub, cfg, log);
svc.onChange = (id) => driver.kick(id);
driver.start();
const server = createApi(svc, log).listen(PORT, "127.0.0.1");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(method: string, p: string, body?: unknown): Promise<any> {
  const r = await fetch(API + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${j.error}`);
  return j;
}

async function rawRpc(url: string, method: string, params: unknown): Promise<any> {
  const r: any = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [params] }) })).json();
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

async function until<T>(label: string, fn: () => Promise<T | false | null | undefined>, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(500);
  }
  throw new Error(`timed out: ${label}`);
}

async function buyerBalance() {
  const hubPk = (await rawRpc("http://127.0.0.1:8341", "node_info", {})).pubkey;
  const c = (await buyer.listChannels()).find((x) => x.peerPubkey === hubPk && x.state === "ChannelReady")!;
  return c.localBalance;
}

const requestState = (id: number) => api("GET", `/requests/${id}`);

// ---------- setup: one deliverer with fresh slots ----------
// The deliverer's device: seed and keys never leave it.
const seed = randomBytes(32);
const dx = await c.generateX25519();
const dsk = await c.generateEd25519();
const handle = `e2e_${Date.now().toString(36)}`;
const { id: delivererId } = await api("POST", "/deliverers", {
  handle, displayName: "E2E deliverer", x25519PublicKey: dx.publicKey, signingPublicKey: dsk.publicKey,
});
const batch = slotHashes(seed, 0, 50);
await api("POST", `/deliverers/${delivererId}/slots`, { slots: batch, signature: await c.sign(dsk, c.slotBatchMessage(batch)) });
const te = new TextEncoder(), td = new TextDecoder();
// The buyer's browser keeps, per request, b (decryption) and rk (signs the review).
const buyerKeys = new Map<number, { b: c.KeyPair; rk: c.KeyPair }>();
const offer = await api("POST", "/offers", { delivererId, title: "e2e", price: PRICE.toString(), deliveryWindowSec: 3600 });
const shortOffer = await api("POST", "/offers", { delivererId, title: "e2e short", price: PRICE.toString(), deliveryWindowSec: 60 });
const slotOf = new Map<string, number>(slotHashes(seed, 0, 50).map((s) => [s.paymentHash, s.slot]));

async function newPaidRequest(offerId = offer.id) {
  const before = await buyerBalance();
  // Buyer's browser: fetch the deliverer's public key, make an ephemeral key, seal the request.
  const profile = await api("GET", `/deliverers/@${handle}`);
  const b = await c.generateX25519();
  const rk = await c.generateEd25519();
  const sealed = await c.sealRequest(b, profile.x25519PublicKey, te.encode(`request at ${Date.now()}`));
  const r = await api("POST", "/requests", {
    offerId, buyerPublicKey: b.publicKey, reviewPublicKey: rk.publicKey, requestCiphertext: Buffer.from(sealed).toString("base64"),
  });
  buyerKeys.set(r.requestId, { b, rk });
  const t0 = Date.now();
  await buyer.sendPayment(r.invoice);
  const v = await until("request OPEN", async () => ((await requestState(r.requestId)).state === "OPEN" ? requestState(r.requestId) : false));
  return { id: r.requestId as number, hash: v.paymentHash as Hex, before, heldMs: Date.now() - t0, holdHours: (v.holdExpiresAt - Date.now()) / 3.6e6 };
}

async function deliver(id: number, hash: Hex) {
  const preimage = slotSecret(seed, slotOf.get(hash)!);
  // Deliverer's device: read the request from the inbox, seal the answer, sign the commitment.
  const item = (await api("GET", `/deliverers/${delivererId}/inbox`)).find((x: any) => x.id === id);
  const asked = td.decode(await c.openRequest(dx, item.buyerPublicKey, Buffer.from(item.requestCiphertext, "base64")));
  if (!asked.startsWith("request at ")) throw new Error("deliverer could not read the request");
  const ciphertext = await c.sealDeliverable(dx, item.buyerPublicKey, preimage, te.encode(`answer to request ${id}`));
  const preview = te.encode(`preview of answer ${id}`);
  const commitment = await c.sign(dsk, await c.commitmentMessage({
    requestId: id, paymentHash: hash, ciphertext, buyerPublicKey: item.buyerPublicKey, reviewPublicKey: item.reviewPublicKey, preview,
  }));
  const inv = await rawRpc(deliverer, "new_invoice", {
    amount: `0x${((PRICE * 9n) / 10n).toString(16)}`, currency: "Fibt", description: `handover e2e ${id}`,
    payment_preimage: preimage, hash_algorithm: "sha256", expiry: "0xe10",
  });
  await api("POST", `/requests/${id}/deliver`, {
    payoutInvoice: inv.invoice_address, ciphertext: Buffer.from(ciphertext).toString("base64"), commitment,
    preview: { mime: "text/plain", data: Buffer.from(preview).toString("base64") },
  });
  return preimage;
}

async function expectSettled(id: number, hash: Hex, preimage: Hex, before: bigint) {
  const v = await until("DELIVERED", async () => ((await requestState(id)).state === "DELIVERED" ? requestState(id) : false));
  if (v.preimage !== preimage) throw new Error("view preimage mismatch");
  const bp = await until("buyer Success", async () => {
    const p = await buyer.getPayment(hash);
    return p?.status === "Success" ? p : false;
  });
  if (bp.preimage !== preimage) throw new Error("buyer got a different preimage");
  // Buyer's browser: the preimage comes from the buyer's own node, not from us. Check the
  // deliverer's commitment, then decrypt.
  const blob = new Uint8Array(await (await fetch(`${API}/requests/${id}/deliverable`)).arrayBuffer());
  const { b, rk } = buyerKeys.get(id)!;
  const preview = Buffer.from(v.preview.data, "base64");
  const msg = await c.commitmentMessage({ requestId: id, paymentHash: hash, ciphertext: blob, buyerPublicKey: b.publicKey, reviewPublicKey: rk.publicKey, preview });
  if (!(await c.verify(v.deliverer.signingPublicKey, msg, v.commitment))) throw new Error("commitment does not verify");
  if (td.decode(preview) !== `preview of answer ${id}`) throw new Error("wrong preview");
  const text = td.decode(await c.openDeliverable(b, v.deliverer.x25519PublicKey, bp.preimage!, blob));
  if (text !== `answer to request ${id}`) throw new Error(`decrypted ${text}`);
  const del = await rawRpc(deliverer, "get_invoice", { payment_hash: hash });
  if (del.status !== "Paid") throw new Error(`deliverer invoice ${del.status}`);
  // until() needs a truthy value; a balance of 0n is falsy, so wrap it.
  const paid = before - (await until("buyer balance settled", async () => {
    const b = await buyerBalance();
    return before - b === PRICE ? { b } : false;
  }, 30_000)).b;
  // Improvement A: the buyer signs a review; the receipt then checks out with no trust in the hub,
  // against the preimage from the buyer's own node and the bytes the buyer downloaded.
  const rating = 5, reviewText = `review of ${id}`;
  const signature = await c.sign(rk, await c.reviewMessage({ requestId: id, paymentHash: hash, rating, text: reviewText, showPreview: true }));
  await api("POST", `/requests/${id}/review`, { rating, text: reviewText, showPreview: true, signature });
  const receipt = await api("GET", `/requests/${id}/receipt`);
  const check = await verifyReceipt(receipt);
  if (!check.ok) throw new Error(`receipt: ${check.reason}`);
  if (receipt.preimage !== bp.preimage || receipt.buyerPublicKey !== b.publicKey || receipt.reviewPublicKey !== rk.publicKey)
    throw new Error("receipt is for someone else");
  if (!(await matchesHash(blob, receipt.ciphertextSha256)) || !(await matchesHash(preview, receipt.previewSha256)))
    throw new Error("receipt hashes don't match the downloaded bytes");
  const page = await api("GET", `/deliverers/@${handle}/reviews`);
  const listed = page.reviews.find((x: any) => x.receipt.requestId === id);
  if (!listed?.preview || !(await verifyReceipt(listed.receipt)).ok) throw new Error("review not listed with its preview and receipt");
  return { paid: paid.toString(), review_verified: true, reviews_on_page: page.count };
}

async function expectReleased(id: number, hash: Hex, before: bigint, reason: string) {
  const v = await until("RELEASED", async () => ((await requestState(id)).pledgeState === "RELEASED" ? requestState(id) : false), 120_000);
  if (v.releaseReason !== reason) throw new Error(`release reason ${v.releaseReason}, expected ${reason}`);
  await until("buyer Failed", async () => (await buyer.getPayment(hash))?.status === "Failed");
  await until("buyer balance back", async () => (await buyerBalance()) === before, 30_000);
  return { release_reason: v.releaseReason };
}

const cases: Record<string, [number, () => Promise<object>]> = {
  happy: [5, async () => {
    const { id, hash, before, heldMs, holdHours } = await newPaidRequest();
    const t = Date.now();
    const preimage = await deliver(id, hash);
    const r = await expectSettled(id, hash, preimage, before);
    return { request: id, held_ms: heldMs, deliver_to_settled_ms: Date.now() - t, hold_hours: Number(holdHours.toFixed(1)), ...r };
  }],
  decline: [3, async () => {
    const { id, hash, before } = await newPaidRequest();
    const t = Date.now();
    await api("POST", `/requests/${id}/decline`);
    const r = await expectReleased(id, hash, before, "declined");
    return { request: id, release_ms: Date.now() - t, ...r };
  }],
  deadline: [2, async () => {
    const { id, hash, before } = await newPaidRequest(shortOffer.id);
    const r = await expectReleased(id, hash, before, "deadline");
    return { request: id, ...r };
  }],
  restart: [2, async () => {
    // The backend dies right after accepting the delivery; a fresh driver must finish it.
    const { id, hash, before } = await newPaidRequest();
    driver.stop();
    svc.onChange = () => {};
    const preimage = await deliver(id, hash);
    await sleep(3000);
    const stuck = (await requestState(id)).pledgeState;
    driver = new Driver(db, hub, cfg, log);
    svc.onChange = (pid) => driver.kick(pid);
    driver.start();
    const r = await expectSettled(id, hash, preimage, before);
    return { request: id, state_while_down: stuck, ...r };
  }],
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(cases);
const summary: string[] = [];
for (const name of wanted) {
  const [n, fn] = cases[name] ?? (() => { throw new Error(`unknown case ${name}`); })();
  let pass = 0;
  for (let i = 1; i <= n; i++) {
    const at = new Date().toISOString();
    try {
      const r = await fn();
      pass++;
      console.log(`${name} #${i} PASS ${JSON.stringify(r)}`);
      appendFileSync(RESULTS, JSON.stringify({ at, case: name, i, ok: true, ...r }) + "\n");
    } catch (e) {
      console.log(`${name} #${i} FAIL ${(e as Error).message}`);
      appendFileSync(RESULTS, JSON.stringify({ at, case: name, i, ok: false, error: (e as Error).message }) + "\n");
    }
  }
  summary.push(`${name}: ${pass}/${n}`);
}
console.log("\n" + summary.join("\n"));
driver.stop();
server.close();
process.exit(0);
