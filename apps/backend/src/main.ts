// Starts the Handover backend: database, hub driver and HTTP API.
//   HUB_RPC   hub fnn RPC URL (default http://127.0.0.1:8341)
//   DATA_DIR  database and blobs (default apps/backend/data)
//   PORT      HTTP port (default 8400)
//   HOST      what to listen on (default 127.0.0.1, this computer only)
//   HUB_WS    the hub node's peer port, like ws://127.0.0.1:8228. Set it to let wallets in web pages
//             reach the node through this server's own port
//   HUB_NODE_AT  how those wallets find it, like /dns4/hub.example.com/tcp/443/wss
//   HAT       where locked draw records go: "offchain" (default) or "ckb-testnet"
//   SITE      the https address people open the app at, which invite links use
//   CKB_RPC   CKB testnet RPC for HAT=ckb-testnet (default https://testnet.ckbapp.dev/, as the Fiber nodes use)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { createChannelDesk, createFiberClient, httpCall } from "../../../packages/fiber-rpc/src/index.ts";
import { createApi, hubNode } from "./api.ts";
import { CircleDriver } from "./circle-driver.ts";
import { AtRest, CircleService } from "./circles.ts";
import { openDb } from "./db.ts";
import { Driver } from "./driver.ts";
import { ckbHatWriter, offchainHatWriter } from "./hat.ts";
import { ckbBalance, Rooms } from "./rooms.ts";
import { loadAtRestKey, loadCkbKey, loadHubKey } from "./keys.ts";
import { openNodeDoor } from "./node-door.ts";
import { Service } from "./service.ts";
import { DEFAULT_CONFIG, type HubConfig, type Logger } from "./types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR ?? path.join(here, "..", "data");
mkdirSync(dataDir, { recursive: true });

const cfg: HubConfig = { ...DEFAULT_CONFIG, blobDir: path.join(dataDir, "blobs") };
const log: Logger = {
  info: (msg, data) => console.log(JSON.stringify({ at: new Date().toISOString(), level: "info", msg, ...data })),
  error: (msg, data) => console.error(JSON.stringify({ at: new Date().toISOString(), level: "error", msg, ...data })),
};

const db = openDb(path.join(dataDir, "handover.db"));
const rpc = process.env.HUB_RPC ?? "http://127.0.0.1:8341";
const fiber = createFiberClient(rpc);
const svc = new Service(db, fiber, cfg);
const driver = new Driver(db, fiber, cfg, log);
svc.onChange = (id) => driver.kick(id);
driver.start();

const hatMode = process.env.HAT ?? "offchain";
if (hatMode !== "offchain" && hatMode !== "ckb-testnet") throw new Error(`HAT=${hatMode}: use "offchain" or "ckb-testnet"`);
const hat = hatMode === "ckb-testnet"
  ? await ckbHatWriter({ rpcUrl: process.env.CKB_RPC ?? "https://testnet.ckbapp.dev/", privateKey: loadCkbKey(path.join(dataDir, "ckb.key")), log })
  : offchainHatWriter(log);
// The hub's record address needs testnet CKB before a draw can lock (about 100 CKB, kept and reused).
if (hat.chain) log.info("draw records go to CKB testnet", { address: hat.chain.address });
const circles = new CircleService(db, fiber, cfg, new AtRest(loadAtRestKey(path.join(dataDir, "at-rest.key"))), {
  requests: svc,
  hubKey: await loadHubKey(path.join(dataDir, "hub-key.json")),
  chain: hat.chain,
});
const circleDriver = new CircleDriver(circles, hat, log);
circleDriver.start();

const port = Number(process.env.PORT ?? 8400);
// How wallets inside a web page reach the hub's node. Without it, pages can't connect one.
const nodeAt = process.env.HUB_NODE_AT;
const node = nodeAt ? hubNode(nodeAt, (await httpCall(rpc)("node_info")).pubkey) : undefined;
const desk = createChannelDesk(httpCall(rpc));
const rooms = new Rooms(svc, circles, desk, ckbBalance(process.env.CKB_RPC ?? "https://testnet.ckbapp.dev/", desk), log);
rooms.start();
const site = process.env.SITE ? new URL(process.env.SITE).href : null;
const api = createApi(svc, log, circles, node, rooms, () => site);
if (process.env.HUB_WS) openNodeDoor(api, process.env.HUB_WS);
const host = process.env.HOST ?? "127.0.0.1";
api.listen(port, host, () => log.info("listening", { host, port }));

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    driver.stop();
    circleDriver.stop();
    process.exit(0);
  });
