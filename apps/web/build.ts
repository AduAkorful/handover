// Builds the app for Vercel: bundled pages in .vercel/output, with /api passed on to the hub's
// server. Vercel can't run that server (it keeps a database, works around the clock and has a
// Fiber node beside it), so it has to be up somewhere else first.
//
//   HUB_API=https://hub.example.com npm run web:build
//   SITE                             the address invite links use. Default: the project's main address on Vercel
//
// The build asks the hub a question before anything else and stops if the answer wouldn't let
// an invited person join, so a deploy that went through is one whose links work.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const WEB = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(WEB, "../..");
const OUT = path.join(ROOT, ".vercel/output"), PAGES = path.join(OUT, "static");

const stop = (why: string): never => { console.error(`\nNot built: ${why}\n`); process.exit(1); };
const local = (u: URL) => ["127.0.0.1", "localhost"].includes(u.hostname) || u.hostname.endsWith(".localhost");
function address(name: string, value: string | undefined) {
  if (!value || !URL.canParse(value)) return stop(`set ${name} to a full https address.`);
  const u = new URL(value);
  if (u.protocol !== "https:" && !local(u)) return stop(`${name} has to start with https://, or browsers refuse it.`);
  return u;
}

const onVercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
const site = address("SITE", process.env.SITE ?? (onVercel && `https://${onVercel}/`)).href;
const hubApi = address("HUB_API", process.env.HUB_API);
const api = hubApi.href.replace(/\/+$/, "");

// One push can deploy both, and the hub closes for a minute or so while it restarts: wait for it.
const ask = () => fetch(`${api}/hub`, { signal: AbortSignal.timeout(15_000) })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`it answered ${r.status}`))));
const giveUpAt = Date.now() + (onVercel ? 4 * 60_000 : 0);
let hub: any;
while (!hub) {
  hub = await ask().catch(async (e) => {
    if (Date.now() >= giveUpAt) return stop(`the hub at ${api} isn't answering (${e.message}). Start it first.`);
    await new Promise((r) => setTimeout(r, 5_000));
  });
}
if (!hub.node) stop("the hub doesn't say where wallets reach it, so nobody could put down a promise. Start it with HUB_NODE_AT.");
if (!local(hubApi) && !/\/wss(\/|$)/.test(hub.node.address)) stop(`wallets reach the hub at ${hub.node.address}, and a page on https can only use a /wss address. Change HUB_NODE_AT.`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(PAGES, "vendor"), { recursive: true });
const common = { bundle: true, format: "esm", platform: "browser", minify: true, target: "es2022", logLevel: "warning" } as const;
await build({ ...common, entryPoints: ["main", "approve"].map((f) => path.join(WEB, `src/${f}.ts`)), outdir: path.join(PAGES, "src"), external: ["/vendor/*"] });
await build({ ...common, entryPoints: [path.join(WEB, "vendor/ckb.ts")], outfile: path.join(PAGES, "vendor/ckb.js"), define: { global: "globalThis" } });
cpSync(path.join(ROOT, "node_modules/@nervosnetwork/fiber-js/dist/index.js"), path.join(PAGES, "vendor/fiber.js"));
cpSync(path.join(WEB, "src/styles.css"), path.join(PAGES, "src/styles.css"));
cpSync(path.join(WEB, "fonts"), path.join(PAGES, "fonts"), { recursive: true });
cpSync(path.join(WEB, "logo.svg"), path.join(PAGES, "logo.svg"));
for (const page of ["index.html", "approve.html"])
  writeFileSync(path.join(PAGES, page), readFileSync(path.join(WEB, page), "utf8")
    .replaceAll("/apps/web/", "/").replace(/(src="\/src\/\w+)\.ts"/, '$1.js"')
    .replace("</title>", `</title>\n<meta name="handover-site" content="${site.replaceAll('"', "%22")}">`));

writeFileSync(path.join(OUT, "config.json"), JSON.stringify({
  version: 3,
  routes: [
    // Fiber in the page needs an isolated page. approve.html has to hear back from JoyID's popup, so it can't be one.
    { src: "^/(?!approve\\.html$).*$", headers: { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" }, continue: true },
    { src: "^/api/(.*)$", dest: `${api}/$1` },
    { handle: "filesystem" },
  ],
}, null, 2));
console.log(`Built. Invite links will start with ${site}, and the hub is ${api}.`);
