// Dev server for the web app: serves the repo's TypeScript to the browser
// with types stripped (node:module stripTypeScriptTypes), runs the backend in-process
// against the hub node, and forwards /rpc/buyer and /rpc/deliverer to the local testnet
// nodes so a page can play both sides. Localhost only; not for deployment.
//
// Circles' dates are days apart by rule, so the dev server keeps a test clock: the circle
// service reads Date.now() plus an offset, and POST /dev/clock {to} moves it forward (never
// back) to a circle's next stage. Fiber still runs in real time, as in experiments e10 and e11.
//
//   node apps/web/dev/server.ts      then open http://127.0.0.1:8500/ (the app) or /apps/web/dev/harness.html
//   --fresh                          start over; otherwise circles and the clock are kept between runs
//   node apps/web/dev/share.ts       gives the app a public https address for a while, so invite links open on phones
//   HAT=ckb-testnet                  write draw records to CKB testnet with apps/backend/data/ckb.key
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { createChannelDesk, createFiberClient, httpCall } from "../../../packages/fiber-rpc/src/index.ts";
import { createApi, hubNode } from "../../backend/src/api.ts";
import { CircleDriver } from "../../backend/src/circle-driver.ts";
import { AtRest, CircleService } from "../../backend/src/circles.ts";
import { openDb } from "../../backend/src/db.ts";
import { Driver } from "../../backend/src/driver.ts";
import { ckbHatWriter, offchainHatWriter } from "../../backend/src/hat.ts";
import { loadAtRestKey, loadCkbKey, loadHubKey } from "../../backend/src/keys.ts";
import { openNodeDoor } from "../../backend/src/node-door.ts";
import { ckbBalance, Rooms } from "../../backend/src/rooms.ts";
import { Service } from "../../backend/src/service.ts";
import { DEFAULT_CONFIG } from "../../backend/src/types.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SERVED = ["apps/web", "packages"].map((d) => path.join(ROOT, d) + path.sep);
const PORT = Number(process.env.PORT ?? 8500);
const NODES: Record<string, number> = { buyer: 8340, deliverer: 8342 };
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".mjs": "text/javascript", ".wasm": "application/wasm" };

const dir = path.join(tmpdir(), `handover-web-${PORT}`);
if (process.argv.includes("--fresh")) rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true, mode: 0o700 });
const log = { info() {}, error: (m: string, d?: object) => console.error("[backend]", m, JSON.stringify(d)) };
const HUB_RPC = process.env.HUB_RPC ?? "http://127.0.0.1:8341";
const hub = createFiberClient(HUB_RPC);
const cfg = { ...DEFAULT_CONFIG, blobDir: path.join(dir, "blobs") };
const svc = new Service(openDb(path.join(dir, "web.db")), hub, cfg);
const driver = new Driver(svc.db, hub, cfg, log);
svc.onChange = (id) => driver.kick(id);
driver.start();

const hatMode = process.env.HAT ?? "offchain";
if (hatMode !== "offchain" && hatMode !== "ckb-testnet") throw new Error(`HAT=${hatMode}: use "offchain" or "ckb-testnet"`);
const hat = hatMode === "ckb-testnet"
  ? await ckbHatWriter({
    rpcUrl: process.env.CKB_RPC ?? "https://testnet.ckbapp.dev/", privateKey: loadCkbKey(path.join(ROOT, "apps/backend/data/ckb.key")),
    log: { info: (m, d) => console.log("[hat]", m, JSON.stringify(d ?? {})), error: log.error },
  })
  : offchainHatWriter(log);
const CLOCK = path.join(dir, "clock");
let offset = existsSync(CLOCK) ? Number(readFileSync(CLOCK, "utf8")) || 0 : 0;
/** The hub as the circles see it: when a link lapses and how long a payment is held are told on the test clock, like their dates. */
const onTestClock: typeof hub = {
  ...hub,
  newHoldInvoice: async (p) => {
    const r = await hub.newHoldInvoice(p);
    return { ...r, invoice: { ...r.invoice, timestampMs: r.invoice.timestampMs + offset } };
  },
  listChannels: async () => (await hub.listChannels()).map((c) => ({ ...c, pendingTlcs: c.pendingTlcs.map((t) => ({ ...t, expiryMs: t.expiryMs + offset })) })),
};
const circles = new CircleService(svc.db, onTestClock, cfg, new AtRest(loadAtRestKey(path.join(dir, "at-rest.key"))), {
  requests: svc, hubKey: await loadHubKey(path.join(dir, "hub-key.json")), chain: hat.chain,
});
circles.now = () => Date.now() + offset;
const circleDriver = new CircleDriver(circles, hat, log);
circleDriver.start();

const node = hubNode(process.env.HUB_NODE_AT ?? "/ip4/127.0.0.1/tcp/8241/ws", (await httpCall(HUB_RPC)("node_info")).pubkey);
const desk = createChannelDesk(httpCall(HUB_RPC));
const rooms = new Rooms(svc, circles, desk, ckbBalance(process.env.CKB_RPC ?? "https://testnet.ckbapp.dev/", desk), { ...log, info: (m, d) => console.log("[rooms]", m, JSON.stringify(d ?? {})) });
if (PORT === 8500) rooms.start(); // one desk answers for the hub's node, even with a second dev server up
/** The public address, while share.ts has one open. */
const SITE = path.join(dir, "site");
const site = () => (existsSync(SITE) ? readFileSync(SITE, "utf8").trim() || null : null);
const backend = createApi(svc, log, circles, node, rooms, site).listen(0, "127.0.0.1");
await new Promise((r) => backend.once("listening", r));
const backendPort = (backend.address() as { port: number }).port;

function forward(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, port: number, p: string) {
  const out = httpRequest({ host: "127.0.0.1", port, path: p, method: req.method, headers: { "content-type": req.headers["content-type"] ?? "" } }, (r) => {
    res.writeHead(r.statusCode ?? 502, { "content-type": r.headers["content-type"] ?? "application/octet-stream" });
    r.pipe(res);
  });
  out.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(out);
}

/** The test clock: GET reads the offset, POST {to} moves the circles' clock to `to` (forward only). */
function clock(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const reply = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ offset })); };
  if (req.method !== "POST") return reply();
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const to = Number(JSON.parse(body || "{}").to);
    if (Number.isSafeInteger(to)) {
      offset = Math.max(offset, to - Date.now());
      writeFileSync(CLOCK, String(offset));
    }
    await circleDriver.tick().catch((e) => log.error("tick after clock move", { error: String(e) }));
    reply();
  });
}

/** Packages the page loads by name, and nothing else from node_modules. */
const FIBER_JS = path.join(ROOT, "node_modules/@nervosnetwork/fiber-js/dist/index.js");
const CKB_JS = path.join(dir, "ckb.js");
await esbuild({
  entryPoints: [path.join(ROOT, "apps/web/vendor/ckb.ts")], outfile: CKB_JS,
  bundle: true, format: "esm", platform: "browser", minify: true, define: { global: "globalThis" }, logLevel: "warning",
});
const CURVES_JS = path.join(dir, "curves.js");
await esbuild({ entryPoints: [path.join(ROOT, "apps/web/vendor/curves.ts")], outfile: CURVES_JS, bundle: true, format: "esm", platform: "browser", minify: true, logLevel: "warning" });
const VENDOR: Record<string, string> = { "/vendor/fiber.js": FIBER_JS, "/vendor/ckb.js": CKB_JS, "/vendor/curves.js": CURVES_JS };

/** Test money for a wallet connected on this computer: POST {to, ckb} sends it from the app's own testnet wallet. */
const MAX_TEST_CKB = 500;
async function testHome() {
  const { ccc } = await import("@ckb-ccc/core");
  return new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), loadCkbKey(path.join(ROOT, "apps/backend/data/ckb.key"))).getRecommendedAddress();
}
let funding: Promise<unknown> = Promise.resolve();
async function testMoney(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const reply = (code: number, body: object) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.method === "GET") return reply(200, { home: await testHome() });
  // A page on another site can't send this type without asking first, and it's never told yes.
  if (req.method !== "POST" || req.headers["content-type"] !== "application/json") return reply(405, { error: "POST JSON" });
  let body = "";
  for await (const c of req) body += c;
  try {
    const { to, ckb } = JSON.parse(body);
    if (!Number.isSafeInteger(ckb) || ckb < 61 || ckb > MAX_TEST_CKB) throw new Error(`Between 61 and ${MAX_TEST_CKB} CKB at a time.`);
    const { ccc } = await import("@ckb-ccc/core");
    const client = new ccc.ClientPublicTestnet();
    const signer = new ccc.SignerCkbPrivateKey(client, loadCkbKey(path.join(ROOT, "apps/backend/data/ckb.key")));
    const { script } = await ccc.Address.fromString(to, client);
    const { script: home } = await signer.getRecommendedAddressObj();
    const sent = funding.catch(() => {}).then(async () => {
      // This wallet's money sits in its last draw-record cell: the change keeps that record.
      let record = "0x";
      for await (const cell of client.findCells({ script: home, scriptType: "lock", scriptSearchMode: "exact", withData: true })) if (cell.outputData.length === 66) record = cell.outputData;
      const tx = ccc.Transaction.from({ outputs: [{ lock: script, capacity: ccc.fixedPointFrom(ckb) }, { lock: home }], outputsData: ["0x", record] });
      const any = { scriptLenRange: [0, 1] as [number, number], outputDataLenRange: [0, 33] as [number, number] };
      await tx.completeInputsByCapacity(signer, 0, any);
      await tx.completeFeeChangeToOutput(signer, 1, undefined, any);
      const hash = await signer.sendTransaction(tx);
      await client.waitTransaction(hash, 0, 180_000); // the next one spends this one's change
      return hash;
    });
    funding = sent;
    reply(200, { txHash: await sent });
  } catch (e) {
    log.error("test money", { error: String(e) });
    reply(400, { error: e instanceof Error ? e.message : String(e) });
  }
}

type Res = import("node:http").ServerResponse;

/** Pages and scripts. */
function files(url: URL, res: Res, served: string[]) {
  // The Fiber node in the page shares memory between its workers, which browsers allow only on an isolated page.
  // The page for approving a payment is the exception: it has to hear back from JoyID's popup.
  if (url.pathname !== "/apps/web/approve.html") {
    res.setHeader("cross-origin-opener-policy", "same-origin");
    res.setHeader("cross-origin-embedder-policy", "require-corp");
  }
  if (url.pathname === "/") { res.writeHead(302, { location: "/apps/web/index.html" }); return res.end(); }
  const file = VENDOR[url.pathname] ?? path.join(ROOT, decodeURIComponent(url.pathname));
  if (!(url.pathname in VENDOR || served.some((d) => file.startsWith(d))) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404);
    return res.end("not found");
  }
  if (file.endsWith(".ts")) {
    res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
    const js = stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" });
    return res.end(js.replace(/from "@noble\/curves\/[^"]+"/g, 'from "/vendor/curves.js"'));
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(file).pipe(res);
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/dev/money") return void testMoney(req, res);
  if (url.pathname === "/dev/clock") return clock(req, res);
  if (url.pathname.startsWith("/api/")) return forward(req, res, backendPort, url.pathname.slice(4) + url.search);
  const rpc = url.pathname.match(/^\/rpc\/(buyer|deliverer)$/);
  if (rpc) return forward(req, res, NODES[rpc[1]], "/");
  files(url, res, SERVED);
}).listen(PORT, "127.0.0.1", () => console.log(`app http://127.0.0.1:${PORT}/  harness http://127.0.0.1:${PORT}/apps/web/dev/harness.html  (backend data in ${dir}, draw records ${hatMode})`));

// The same app as people elsewhere get it, for share.ts to put behind a public address: the pages,
// the API and the hub's node for wallets. The test nodes, test money and test clock stay here.
const SHARED = ["apps/web/index.html", "apps/web/approve.html", "apps/web/logo.svg", "apps/web/src", "apps/web/fonts", "packages/client/src", "packages/crypto/src", "packages/fiber-rpc/src"];
const sharedFiles = SHARED.map((d) => path.join(ROOT, d) + (path.extname(d) ? "" : path.sep));
const shared = createServer((req, res) => {
  let url: URL;
  // Anyone can send anything here: an address that can't be read mustn't take the server down.
  try { url = new URL(req.url ?? "/", "http://localhost"); decodeURIComponent(url.pathname); }
  catch { res.writeHead(400); return res.end("bad address"); }
  if (url.pathname === "/api/hub") {
    const s = site();
    const at = s && new URL(s).protocol === "https:" ? hubNode(`/dns4/${new URL(s).hostname}/tcp/443/wss`, node.pubkey) : node;
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ publicKey: circles.hubKey?.publicKey ?? null, chain: circles.chain, node: at, site: s, now: circles.now() }));
  }
  if (url.pathname.startsWith("/api/")) return forward(req, res, backendPort, url.pathname.slice(4) + url.search);
  files(url, res, sharedFiles);
});
openNodeDoor(shared, process.env.HUB_WS ?? "ws://127.0.0.1:8241");
shared.listen(PORT + 1, "127.0.0.1", () => console.log(`to share: http://127.0.0.1:${PORT + 1}/ (node apps/web/dev/share.ts gives it a public address)`));
