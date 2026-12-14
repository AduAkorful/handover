// Builds the app for Vercel: bundled pages in .vercel/output, with /api passed on to the hub's
// server. Vercel can't run that server (it keeps a database, works around the clock and has a
// Fiber node beside it), so it has to be up somewhere else first.
//
//   HUB_API=https://hub.example.com npm run web:build
//   SITE                             the address invite links use. Default: the project's main address on Vercel
//
// The build asks the hub a question before anything else and stops if the answer wouldn't let
// an invited person join, so a deploy that went through is one whose links work.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
for (const d of ["src", "vendor", "fonts"]) mkdirSync(path.join(PAGES, d), { recursive: true });

// Each file is named after what's in it, so browsers can keep it for good: a changed file has a new name.
const named = new Map<string, string>();
/** Writes a file under its lasting name, and remembers it for whoever mentions the plain one. */
function put(name: string, data: string | Uint8Array) {
  const { dir, name: base, ext } = path.posix.parse(name);
  const to = `${dir}/${base}.${createHash("sha256").update(data).digest("hex").slice(0, 10)}${ext}`;
  writeFileSync(path.join(PAGES, to), data);
  named.set(name, to);
  return to;
}
const withNames = (text: string) => [...named].reduce((t, [from, to]) => t.replaceAll(from, to), text);

const common = { bundle: true, format: "esm", platform: "browser", minify: true, target: "es2022", logLevel: "warning", write: false } as const;
const bundle = async (entry: string, more: object = {}) => (await build({ ...common, ...more, entryPoints: [path.join(WEB, entry)] })).outputFiles[0].text;

// Fiber ships its 12 MB program written out as text inside a script, which nearly doubles the
// download. Here it's a file of its own, fetched by the worker that runs it.
const fiber = readFileSync(path.join(ROOT, "node_modules/@nervosnetwork/fiber-js/dist/index.js"), "utf8");
const START = 'Q(989)("', BIG = 1_000_000;
const programs = fiber.split(START).slice(1).map((x) => x.slice(0, x.indexOf('"'))).filter((x) => x.length > BIG);
if (programs.length !== 1 || !programs[0].startsWith("AGFzbQ")) stop("fiber-js isn't laid out the way this build expects. Check how it carries its program.");
const wasm = put("vendor/fiber.wasm", Buffer.from(programs[0], "base64"));
// This lands inside a single-quoted string, so no single quotes or backslashes.
const fetched = `(()=>{const r=new XMLHttpRequest;r.open("GET",self.location.origin+"/${wasm}",false);r.responseType="arraybuffer";r.send();if(r.status!==200)throw new Error("The wallet program did not load");return r.response})()`;
put("vendor/fiber.js", fiber.replace(`${START}${programs[0]}")`, () => fetched).replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n"));
put("vendor/ckb.js", await bundle("vendor/ckb.ts", { define: { global: "globalThis" } }));
for (const f of readdirSync(path.join(WEB, "fonts"))) {
  const data = readFileSync(path.join(WEB, "fonts", f));
  f.endsWith(".woff2") ? put(`fonts/${f}`, data) : writeFileSync(path.join(PAGES, "fonts", f), data);
}
for (const page of ["main", "approve"]) put(`src/${page}.js`, withNames(await bundle(`src/${page}.ts`, { external: ["/vendor/*"] })));
put("src/styles.css", withNames(readFileSync(path.join(WEB, "src/styles.css"), "utf8")));
cpSync(path.join(WEB, "logo.svg"), path.join(PAGES, "logo.svg"));
for (const page of ["index.html", "approve.html"])
  writeFileSync(path.join(PAGES, page), withNames(readFileSync(path.join(WEB, page), "utf8")
    .replaceAll("/apps/web/", "/").replace(/(src="\/src\/\w+)\.ts"/, '$1.js"'))
    .replace("</title>", `</title>\n<meta name="handover-site" content="${site.replaceAll('"', "%22")}">`));

writeFileSync(path.join(OUT, "config.json"), JSON.stringify({
  version: 3,
  routes: [
    // Fiber in the page needs an isolated page. approve.html has to hear back from JoyID's popup, so it can't be one.
    { src: "^/(?!approve\\.html$).*$", headers: { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" }, continue: true },
    { src: "^/api/(.*)$", dest: `${api}/$1` },
    { handle: "filesystem" },
    { handle: "hit" },
    { src: "^/(src|vendor|fonts)/.+\\.[0-9a-f]{10}\\.\\w+$", headers: { "cache-control": "public, max-age=31536000, immutable" }, continue: true },
  ],
}, null, 2));
console.log(`Built. Invite links will start with ${site}, and the hub is ${api}.`);
