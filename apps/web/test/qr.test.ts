// The QR encoder, checked against qrencode (an independent encoder) where it's installed, and
// against its own error correction for the seal drawn over the middle.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { blockOf, qr, spare, underSeal } from "../src/qr.ts";

const link = (n: number) => `http://localhost:8500/apps/web/index.html#/c/Ab3_${"x".repeat(n)}/0x${"4f".repeat(32)}`;
let installed = true;
try { execFileSync("qrencode", ["-V"], { stdio: "ignore" }); } catch { installed = false; }

test("qr: every module matches qrencode's, in every version", { skip: !installed && "qrencode isn't installed" }, () => {
  const seen = new Set<number>();
  for (let n = 1; n <= 482; n += n < 60 ? 4 : 9) {
    // Punctuation between letters keeps qrencode in byte mode from end to end.
    const text = "a;b{c}".repeat(90).slice(0, n);
    const out = execFileSync("qrencode", ["-8", "-l", "Q", "-m", "0", "-t", "ASCII", "-o", "-", text]).toString().split("\n").filter((l) => l.length);
    const theirs = out.map((l) => l.match(/../g)!.map((c) => c === "##"));
    const f = [10, 11, 12].map((i) => Number(theirs[8][14 - i]) ^ ((0x5412 >> i) & 1));
    const mine = qr(text, f[0] | (f[1] << 1) | (f[2] << 2));
    assert.equal(mine.size, theirs.length, `${n} bytes`);
    assert.deepEqual(mine.dark, theirs, `${n} bytes, version ${mine.version}`);
    seen.add(mine.version);
  }
  assert.equal(seen.size, 20);
});

test("qr: the seal in the middle covers less than the code can repair", () => {
  for (const text of [link(0), link(12), link(60), link(150), "http://localhost:8500/apps/web/index.html#/@mika"]) {
    const q = qr(text), hit = new Map<number, Set<number>>();
    for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++)
      if (underSeal(q.size, x, y) && q.owner[y][x] >= 0) {
        const b = blockOf(q.version, q.owner[y][x]);
        hit.set(b, (hit.get(b) ?? new Set()).add(q.owner[y][x]));
      }
    const worst = Math.max(...[...hit.values()].map((s) => s.size));
    assert.ok(worst <= spare(q.version) * .7, `version ${q.version}: ${worst} of ${spare(q.version)} repairs used`);
  }
});

test("qr: text that's too long is refused", () => {
  assert.throws(() => qr("x".repeat(483)), /too long/);
});
