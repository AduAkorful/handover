// HTTP API. JSON in and out; amounts are decimal strings in the smallest unit.
// Nobody logs in: whatever changes a maker's, backer's or member's things is signed with their own key.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { CircleService } from "./circles.ts";
import { bigintJson } from "./engine.ts";
import type { Rooms } from "./rooms.ts";
import type { Service } from "./service.ts";
import { type Logger, UserError } from "./types.ts";

type Handler = (m: RegExpMatchArray, body: any, url: URL) => Promise<unknown> | unknown;

const b64 = (s: unknown, field: string) => {
  if (typeof s !== "string") throw new UserError(`${field} (base64) is required`);
  return Buffer.from(s, "base64");
};
const preview = (p: any) => p ? { mime: String(p.mime), data: Buffer.from(String(p.data), "base64") } : undefined;
// Pooled requests: the asking backer names their pledge by its payment hash.
const hashParam = (url: URL) => url.searchParams.get("hash") ?? undefined;

// A circle's public id: 16 bytes of hex.
const CID = "(0x[0-9a-f]{32})";
const route = (re: string) => new RegExp(`^/circles/${CID}${re}$`);
const memberParam = (url: URL) => (url.searchParams.has("member") ? Number(url.searchParams.get("member")) : undefined);

/** Sealed circles (deliverables/29 §5.2). Every write is a signed envelope: { payload, time, sig, member }. */
function circleRoutes(c: CircleService, node?: HubNode, site?: () => string | null): [string, RegExp, Handler][] {
  return [
    ["POST", /^\/circles$/, (_m, b) => c.create(b)],
    ["POST", /^\/circles\/draw-lock$/, (_m, b) => c.drawLock(b)],
    ["GET", /^\/circles\/c\/([A-Za-z0-9_-]{12})$/, (m) => c.publicView(m[1])],
    ["GET", route(""), (m, _b, url) => c.view(m[1], memberParam(url))],
    ["POST", route("/view"), (m, b) => c.viewAs(m[1], b)],
    ["GET", route("/events"), (m) => c.events(m[1])],
    ["POST", route("/join"), (m, b) => c.join(m[1], b)],
    ["POST", route("/leave"), (m, b) => c.leave(m[1], b)],
    ["POST", route("/cancel"), (m, b) => c.cancel(m[1], b)],
    ["GET", route("/hat"), (m) => c.hatView(m[1])],
    ["GET", route("/hat/audit"), (m) => c.hatAudit(m[1])],
    ["POST", route("/hat/seats"), (m, b) => c.postSeats(m[1], b)],
    ["POST", route("/hat/missed"), (m, b) => c.postMissed(m[1], b)],
    ["GET", route("/draw"), (m) => c.draw(m[1])],
    ["POST", route("/onion"), (m, b) => c.postOnion(m[1], b)],
    ["POST", route("/rounds/(\\d)"), (m, b) => c.postRound(m[1], Number(m[2]), b)],
    ["POST", route("/go"), (m, b) => c.postGo(m[1], b)],
    ["GET", route("/lock"), (m) => c.lockView(m[1])],
    ["GET", route("/cards"), (m) => c.cards(m[1])],
    ["POST", route("/cards"), (m, b) => c.postCard(m[1], b)],
    ["GET", route("/pieces"), (m) => c.pieces(m[1])],
    ["POST", route("/pieces"), (m, b) => c.postPiece(m[1], b)],
    ["GET", route("/opening"), (m) => c.opening(m[1])],
    ["POST", route("/promise"), (m, b) => c.renewPromise(m[1], b)],
    ["POST", route("/me"), (m, b) => c.mine(m[1], b)],
    ["GET", route("/waiting"), (m) => c.waitingList(m[1])],
    ["POST", route("/waiting"), (m, b) => c.postWaiting(m[1], b)],
    ["POST", route("/waiting/claim"), (m, b) => c.claimWaiting(m[1], b)],
    ["POST", route("/waiting/(\\d+)/take"), (m, b) => c.take(m[1], Number(m[2]), b)],
    ["POST", route("/waiting-payout"), (m, b) => c.waitingPayout(m[1], b)],
    ["GET", route("/pot"), (m) => c.potView(m[1])],
    ["POST", route("/pot"), (m, b) => c.setPot(m[1], b)],
    ["POST", route("/on-call"), (m, b) => c.addOnCall(m[1], b)],
    ["POST", route("/on-call/remove"), (m, b) => c.removeOnCall(m[1], b)],
    ["POST", route("/showed-up"), (m, b) => c.showedUp(m[1], b)],
    ["POST", route("/chip-in"), (m, b) => c.startChipIn(m[1], b)],
    ["POST", route("/waiting/(\\d+)/volunteer"), (m, b) => c.volunteer(m[1], Number(m[2]), b)],
    // After the opening (§4.10)
    ["GET", route("/shelf"), (m) => c.shelf(m[1])],
    ["POST", route("/shelf"), (m, b) => c.postShelf(m[1], b)],
    ["DELETE", route("/shelf/(\\d+)"), (m, b) => c.removeShelf(m[1], Number(m[2]), b)],
    ["GET", route("/notes"), (m) => c.notes(m[1])],
    ["POST", route("/notes"), (m, b) => c.postNote(m[1], b)],
    ["GET", route("/next"), (m) => c.next(m[1])],
    ["POST", route("/next"), (m, b) => c.postNext(m[1], b)],
    ["POST", route("/letters"), (m, b) => c.postLetters(m[1], b)],
    ["GET", route("/invites"), (m) => c.invites(m[1])],
    ["POST", route("/birthday"), (m, b) => c.setBirthday(m[1], b)],
    ["POST", route("/picture"), (m, b) => c.setPicture(m[1], b)],
    ["GET", /^\/requests\/(\d+)\/thanks$/, (m) => c.thanksFor(Number(m[1]))],
    ["GET", /^\/deliverers\/(\d+)\/on-call$/, (m) => c.onCallFor(Number(m[1]))],
    ["GET", /^\/hub$/, () => ({ publicKey: c.hubKey?.publicKey ?? null, chain: c.chain, node: node ?? null, site: site?.() ?? null, now: c.now() })],
  ];
}

/** Where a wallet inside a web page connects: the hub's node over WebSocket. */
export interface HubNode { pubkey: string; address: string }

/** `at`: how pages reach the node, e.g. /dns4/hub.example/tcp/443/wss. The node's id is added from its public key. */
export function hubNode(at: string, pubkey: string): HubNode {
  const id = `1220${createHash("sha256").update(Buffer.from(pubkey, "hex")).digest("hex")}`;
  return { pubkey, address: `${at}/p2p/${base58(BigInt(`0x${id}`))}` };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(n: bigint) {
  let out = "";
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out;
  return out;
}

/** `site`: where people open the app, for invite links. Null when only this computer can. */
export function createApi(svc: Service, log: Logger, circles?: CircleService, node?: HubNode, rooms?: Rooms, site?: () => string | null) {
  const routes: [string, RegExp, Handler][] = [
    ...(circles ? circleRoutes(circles, node, site) : []),
    ...(rooms ? [["POST", /^\/deliverers\/(\d+)\/wallet$/, (m, b) => rooms.forMaker(Number(m[1]), b)] as [string, RegExp, Handler]] : []),
    ...(rooms && circles ? [["POST", route("/wallet"), (m, b) => rooms.forMember(m[1], b)] as [string, RegExp, Handler]] : []),
    ["GET", /^\/health$/, () => ({ ok: true })],
    ["POST", /^\/deliverers$/, (_m, b) => svc.registerDeliverer({
      handle: b.handle, displayName: b.displayName, x25519PublicKey: b.x25519PublicKey, signingPublicKey: b.signingPublicKey,
    })],
    ["GET", /^\/deliverers\/@([a-z0-9_]+)$/, (m) => svc.profile(m[1])],
    ["GET", /^\/deliverers\/@([a-z0-9_]+)\/reviews$/, (m) => svc.reviews(m[1])],
    ["GET", /^\/deliverers\/(\d+)\/inbox$/, (m) => svc.inbox(Number(m[1]))],
    ["POST", /^\/deliverers\/(\d+)\/slots$/, (m, b) => svc.addSlots(Number(m[1]), b.slots, b.signature)],
    ["POST", /^\/offers$/, async (_m, b) => {
      const o = await svc.signedByMaker(b.delivererId, "offer", b);
      return svc.createOffer({
        delivererId: b.delivererId, title: o.title, description: o.description, price: o.price, deliveryWindowSec: o.deliveryWindowSec,
        pooled: o.pooled === true, goal: o.goal,
      });
    }],
    ["POST", /^\/pools$/, (_m, b) => svc.createPool({
      offerId: b.offerId, text: b.text, fundingPeriodSec: b.fundingPeriodSec, amount: b.amount,
      buyerPublicKey: b.buyerPublicKey, reviewPublicKey: b.reviewPublicKey,
    })],
    ["POST", /^\/requests\/(\d+)\/pledges$/, (m, b) => svc.pledge(Number(m[1]), {
      amount: b.amount, buyerPublicKey: b.buyerPublicKey, reviewPublicKey: b.reviewPublicKey,
    })],
    ["POST", /^\/requests\/(\d+)\/leave$/, (m, b) => svc.leave(Number(m[1]), { paymentHash: b.paymentHash, signature: b.signature })],
    ["POST", /^\/requests$/, (_m, b) => svc.createRequest({
      offerId: b.offerId, buyerPublicKey: b.buyerPublicKey, reviewPublicKey: b.reviewPublicKey, requestCiphertext: b.requestCiphertext,
    })],
    ["GET", /^\/requests\/(\d+)\/receipt$/, (m, _b, url) => svc.receipt(Number(m[1]), hashParam(url))],
    ["POST", /^\/requests\/(\d+)\/review$/, (m, b) => svc.review(Number(m[1]), {
      rating: b.rating, text: b.text, showPreview: b.showPreview === true, signature: b.signature, paymentHash: b.paymentHash,
    })],
    ["GET", /^\/requests\/(\d+)$/, (m, _b, url) => svc.view(Number(m[1]), hashParam(url))],
    ["GET", /^\/requests\/(\d+)\/events$/, (m) => svc.events(Number(m[1]))],
    ["POST", /^\/requests\/(\d+)\/subcontract$/, (m, b) => svc.subcontract(Number(m[1]), {
      subHandle: b.subHandle, margin: b.margin, handoff: b.handoff, delegation: b.delegation,
    })],
    ["POST", /^\/requests\/(\d+)\/subcontract\/end$/, (m, b) => svc.endSubcontract(Number(m[1]), { signature: b.signature })],
    ["POST", /^\/requests\/(\d+)\/subcontract\/held$/, (m, b) => svc.subHeld(Number(m[1]), { signature: b.signature })],
    ["POST", /^\/requests\/(\d+)\/subcontract\/margin$/, (m, b) => svc.subMargin(Number(m[1]), { sealedInvoice: b.sealedInvoice, signature: b.signature })],
    ["POST", /^\/requests\/(\d+)\/decline$/, async (m, b) => {
      const id = Number(m[1]);
      const p = await svc.signedByMaker(svc.makerOf(id), "decline", b);
      if (p.requestId !== id) throw new UserError("signed for another request", 401);
      return svc.decline(id);
    }],
    ["POST", /^\/requests\/(\d+)\/deliver$/, (m, b) => {
      if (Array.isArray(b.backers)) return svc.deliverPooled(Number(m[1]), {
        ciphertext: b64(b.ciphertext, "ciphertext"), preview: preview(b.preview),
        backers: b.backers.map((x: any) => ({
          paymentHash: x?.paymentHash, wrappedKey: b64(x?.wrappedKey, "wrappedKey"), commitment: x?.commitment, payoutInvoice: x?.payoutInvoice,
        })),
        honoree: b.honoree ? { wrappedKey: b64(b.honoree.wrappedKey, "honoree.wrappedKey"), commitment: b.honoree.commitment } : undefined,
      });
      return svc.deliver(Number(m[1]), {
        payoutInvoice: b.payoutInvoice, ciphertext: b64(b.ciphertext, "ciphertext"), commitment: b.commitment, preview: preview(b.preview),
      });
    }],
  ];

  return createServer(async (req, res) => {
    if (!URL.canParse(req.url ?? "/", "http://localhost")) return send(res, 400, { error: "bad address" });
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      // Sealed bodies are public by design: none opens before the opening key is released.
      const body = circles && url.pathname.match(/^\/circles\/(0x[0-9a-f]{32})\/bodies\/([0-9a-f]{64})$/);
      if (req.method === "GET" && body) {
        const file = circles!.bodyPath(body[1], body[2]);
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" });
        createReadStream(file).pipe(res);
        return;
      }
      const picture = circles && url.pathname.match(/^\/circles\/(0x[0-9a-f]{32})\/pictures\/([0-9a-f]{64})$/);
      if (req.method === "GET" && picture) {
        const data = circles!.picture(picture[1], picture[2]);
        // Kept by the browser that asked, not by anything in between: a picture can be taken down.
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "private, max-age=86400, immutable" });
        res.end(data);
        return;
      }
      // The ciphertext is public by design: only the settled buyer can decrypt it.
      const blob = url.pathname.match(/^\/requests\/(\d+)\/deliverable$/);
      if (req.method === "GET" && blob) {
        const file = svc.blobPath(Number(blob[1]));
        if (!file) throw new UserError("no deliverable", 404);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        createReadStream(file).pipe(res);
        return;
      }
      for (const [method, re, handler] of routes) {
        const m = url.pathname.match(re);
        if (!m || method !== req.method) continue;
        const body = method === "POST" || method === "DELETE" ? await readJson(req, svc.cfg.maxBlobBytes * 2) : {};
        return send(res, 200, await handler(m, body, url));
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof UserError) return send(res, e.status, { error: e.message });
      log.error("request failed", { path: url.pathname, error: String(e) });
      send(res, 500, { error: "internal error" });
    }
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, bigintJson));
}

async function readJson(req: IncomingMessage, limit: number): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new UserError("body too large", 413);
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new UserError("body must be JSON");
  }
}
