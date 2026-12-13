// Times the join and the first look in a real browser.   node experiments/e15/browser.ts  → open the address it prints
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { join as path, normalize } from "node:path";
import { fromHex, type Hex } from "../../packages/crypto/src/handover.ts";
import { Hub } from "./hub.ts";
import * as m from "./member.ts";
import { circleScalar, G, hex } from "./shuffle.ts";

const root = path(import.meta.dirname, "../.."), rand = (n: number) => `0x${randomBytes(n).toString("hex")}` as Hex;
const hubs = new Map<number, Hub>(), ready: any[] = [];
for (const n of [5, 12, 25, 50]) {
  const key = rand(32), cid = rand(16), hub = new Hub(cid, hex(G.multiply(await circleScalar(fromHex(key, 32), cid))));
  const api = { view: () => hub.view(), join: (j: any) => hub.join(j) } as any;
  let before: any, me: any, ms = 0;
  for (let i = 0; i < n; i++) {
    if (i === n - 1) before = structuredClone(await hub.view());
    const { join, saved } = await m.buildJoin(await api.view(), key, `p${i}`, `wish ${i}`), t = performance.now();
    saved.id = (await hub.join(join)).id; ms = performance.now() - t;
    me ??= saved;
  }
  await hub.close();
  hubs.set(n, hub); ready.push({ n, key, before, me, hubMs: Math.round(ms) });
  console.log(`${n} people ready; the hub's check of the last join took ${Math.round(ms)} ms`);
}
const page = `<!doctype html><meta charset=utf-8><title>E15 timing</title><script type=importmap>{"imports":{"@noble/curves/":"/node_modules/@noble/curves/","@noble/hashes/":"/node_modules/@noble/hashes/"}}</script><pre id=o>running</pre><script type=module>
import * as m from "/experiments/e15/member.ts";
const o = document.getElementById("o"), put = (t) => (o.textContent += "\\n" + t);
const get = async (u, b) => (await fetch(u, b && { method: "POST", body: JSON.stringify(b) })).json();
for (const x of await get("/ready")) {
  const times = [];
  for (let k = 0; k < 3; k++) { const t = performance.now(); var j = await m.buildJoin(x.before, x.key, "me", "a wish"); times.push(performance.now() - t); }
  const api = { view: () => get("/view/" + x.n), audit: () => get("/audit/" + x.n), seats: (shares, proof) => get("/seats/" + x.n, { shares, proof }) };
  const t = performance.now(), l = await m.look(api, x.me), first = performance.now() - t, t2 = performance.now(); await m.look(api, x.me);
  put(x.n + " people: join " + times.map(Math.round).join("/") + " ms, sends " + Math.round(JSON.stringify(j.join).length / 1024) + " KB; first look " + Math.round(first) + " ms (" + l.first + "), later look " + Math.round(performance.now() - t2) + " ms; downloads " + Math.round((JSON.stringify(await api.audit()).length + JSON.stringify(await api.view()).length) / 1024) + " KB");
}
put("done");
</script>`;
createServer(async (q, r) => {
  const u = new URL(q.url!, "http://x"), json = (b: unknown) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify(b ?? {})); };
  try {
    const [, what, n] = u.pathname.split("/"), hub = hubs.get(Number(n));
    if (u.pathname === "/") { r.writeHead(200, { "content-type": "text/html" }); return r.end(page); }
    if (what === "ready") return json(ready);
    if (what === "view") return json(await hub!.view());
    if (what === "audit") return json(hub!.audit());
    if (what === "seats") { let t = ""; for await (const x of q) t += x; const b = JSON.parse(t); return json(await hub!.postSeats(b.shares, b.proof)); }
    const f = normalize(u.pathname);
    if (!/^\/(experiments\/e15|packages|node_modules\/@noble)\/.*\.(ts|js)$/.test(f)) { r.writeHead(404); return r.end(); }
    const t = readFileSync(path(root, f), "utf8");
    r.writeHead(200, { "content-type": "text/javascript" }); r.end(f.endsWith(".ts") ? stripTypeScriptTypes(t) : t);
  } catch (e: any) { r.writeHead(400); r.end(e.message); }
}).listen(8515, "127.0.0.1", () => console.log("open http://localhost:8515"));
