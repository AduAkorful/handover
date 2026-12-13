// Does the draw finish with every browser closed?   node experiments/e15/closed-browsers.ts [people]
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fromHex, type Hex } from "../../packages/crypto/src/handover.ts";
import { circleScalar, G, hex } from "./shuffle.ts";

const n = Number(process.argv[2] ?? 8), here = import.meta.dirname, dir = mkdtempSync(join(tmpdir(), "e15-"));
const randomHex = (n: number) => `0x${randomBytes(n).toString("hex")}` as Hex;
const key = randomHex(32), cid = randomHex(16); // the key is the invite link's; the hub below never gets it
const hub = spawn(process.execPath, [join(here, "serve.ts"), cid, hex(G.multiply(await circleScalar(fromHex(key, 32), cid)))], { stdio: ["ignore", "pipe", "inherit"] });
const url = `http://127.0.0.1:${await new Promise((ok) => hub.stdout.once("data", (d) => ok(String(d).trim())))}`;
let running = 0;
const visit = (what: string, i: number, ...a: string[]) => new Promise<any>((ok, no) => {
  running++;
  execFile(process.execPath, [join(here, "visit.ts"), what, url, join(dir, `${i}.json`), ...a], (e, o, err) => { running--; e ? no(new Error(err)) : ok(JSON.parse(o)); });
});
const clock = (path: string, body?: unknown) => fetch(url + path, { method: "POST", body: body ? JSON.stringify(body) : "" }).then((r) => r.json());
const view = () => fetch(`${url}/view`).then((r) => r.json()) as any;
try {
  const ids: number[] = [], half = n >> 1;
  for (let i = 0; i < half; i++) ids[i] = (await visit("join", i, key, `p${i}`, `wish ${i}`)).id;
  console.log(`${half} joined one at a time, each gone before the next arrived`);
  const rush = await Promise.all(Array.from({ length: n - half }, (_, k) => visit("join", half + k, key, `p${half + k}`, `wish ${half + k}`)));
  rush.forEach((r, k) => (ids[half + k] = r.id));
  console.log(`${n - half} joined at the same moment; shuffles each needed: ${rush.map((r) => r.tries).join(", ")}`);
  await visit("leave", 1);
  console.log("one person left before the draw");

  assert.equal(running, 0);
  await clock("/close");
  const v = await view();
  assert.ok(v.record && v.shares.length === n && !v.seats);
  console.log(`sign-ups closed with ${running} members running: the draw is fixed, record ${v.record.slice(0, 14)}…`);

  // Only two people come back at first: the one who'll miss, and one other.
  const back = [...Array(n).keys()].filter((i) => i !== 1), saw = new Map<number, any>();
  const misser = back[2], helper = back.at(-1)!;
  saw.set(misser, await visit("look", misser));
  await clock("/miss", { id: ids[misser] });
  const w = await visit("waiting", helper, String(ids[misser]));

  for (const i of back) if (i !== misser) saw.set(i, await visit("look", i));
  const bySeat = new Map([...saw].map(([i, x]) => [x.seat, i]));
  assert.equal(bySeat.size, n - 1);
  for (const [i, x] of saw) { const who = bySeat.get(x.person)!; assert.notEqual(who, i); assert.equal(x.wish, `wish ${who}`); }
  let at = back[0], steps = 0; do { at = bySeat.get(saw.get(at).person)!; steps++; } while (at !== back[0]);
  assert.equal(steps, n - 1);
  assert.deepEqual([...saw.values()].map((x) => x.first), [true, ...Array(n - 2).fill(false)]);
  console.log(`${n - 1} came back later, one at a time: one loop, nobody has themselves, each read the right wish`);
  const waiting = bySeat.get(w.waiting)!;
  assert.equal(w.waiting, saw.get(misser).person);
  console.log(waiting === helper ? "someone missed: the helper's app found who was waiting (by chance, the helper)" : "someone missed: another member's app found who was waiting, before that person had come back at all");
} finally { hub.kill(); rmSync(dir, { recursive: true }); }
