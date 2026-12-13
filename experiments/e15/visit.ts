// One visit by one member: a fresh process that does one thing and exits, like opening the app and
// closing it again. Only the saved file stays behind.
import { readFileSync, writeFileSync } from "node:fs";
import * as m from "./member.ts";
const [what, url, file, ...a] = process.argv.slice(2);
const call = async (path: string, body?: unknown) => {
  const r = await fetch(url + path, body ? { method: "POST", body: JSON.stringify(body) } : undefined), b: any = await r.json();
  if (!r.ok) throw Object.assign(new Error(b.error), { status: r.status });
  return b;
};
const api: m.Api = {
  view: () => call("/view"), audit: () => call("/audit"), join: (j) => call("/join", j), seats: (shares, proof) => call("/seats", { shares, proof }),
  missed: (id, share, proof) => call("/missed", { id, share, proof }), leave: (id, seat, r1, sig) => call("/leave", { id, seat, r1, sig }),
};
const me = () => JSON.parse(readFileSync(file, "utf8")) as m.Saved;
let out: unknown;
if (what === "join") { const s = await m.join(api, a[0], a[1], a[2]); writeFileSync(file, JSON.stringify(s), { mode: 0o600 }); out = { id: s.id, tries: s.tries }; }
if (what === "look") out = await m.look(api, me());
if (what === "leave") { await m.leave(api, me()); out = "left"; }
if (what === "waiting") out = await m.findWaiting(api, me(), Number(a[0]));
console.log(JSON.stringify(out));
