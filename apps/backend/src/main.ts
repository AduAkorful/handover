// Starts the Handover backend: database, hub driver and HTTP API.
//   HUB_RPC   hub fnn RPC URL (default http://127.0.0.1:8341)
//   DATA_DIR  database and blobs (default apps/backend/data)
//   PORT      HTTP port (default 8400), bound to 127.0.0.1
//   HAT       where locked draw records go: "offchain" (default) or "ckb-testnet"
//   CKB_RPC   CKB testnet RPC for HAT=ckb-testnet (default https://testnet.ckbapp.dev/, as the Fiber nodes use)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { createFiberClient } from "../../../packages/fiber-rpc/src/index.ts";
import { createApi } from "./api.ts";
import { CircleDriver } from "./circle-driver.ts";
import { AtRest, CircleService } from "./circles.ts";
import { openDb } from "./db.ts";
import { Driver } from "./driver.ts";
import { ckbHatWriter, offchainHatWriter } from "./hat.ts";
import { loadAtRestKey, loadCkbKey, loadHubKey } from "./keys.ts";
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
const fiber = createFiberClient(process.env.HUB_RPC ?? "http://127.0.0.1:8341");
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
createApi(svc, log, circles).listen(port, "127.0.0.1", () => log.info("listening", { port }));

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    driver.stop();
    circleDriver.stop();
    process.exit(0);
  });
