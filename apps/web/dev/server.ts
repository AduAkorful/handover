// Dev server for the web app, no dependencies: serves the repo's TypeScript to the browser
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
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2" };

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
  out.on("error", (e) => { res.writeHead(502); res.end(String(e)); });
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

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/dev/clock") return clock(req, res);
  if (url.pathname.startsWith("/api/")) return forward(req, res, backendPort, url.pathname.slice(4) + url.search);
  const rpc = url.pathname.match(/^\/rpc\/(buyer|deliverer)$/);
  if (rpc) return forward(req, res, NODES[rpc[1]], "/");
  if (url.pathname === "/") { res.writeHead(302, { location: "/apps/web/index.html" }); return res.end(); }
  const file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (!SERVED.some((d) => file.startsWith(d)) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404);
    return res.end("not found");
  }
  if (file.endsWith(".ts")) {
    res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
    return res.end(stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" }));
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(file).pipe(res);
}).listen(PORT, "127.0.0.1", () => console.log(`app http://127.0.0.1:${PORT}/  harness http://127.0.0.1:${PORT}/apps/web/dev/harness.html  (backend data in ${dir}, draw records ${hatMode})`));
