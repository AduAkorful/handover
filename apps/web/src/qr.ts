// QR codes for share links, made on this device: a link carries the circle's key, so it
// never goes to an image service. Byte mode, error level Q (about a quarter of the code can
// be unreadable), which leaves room for the seal in the middle. Versions 1 to 20, 482 bytes.

const MAX_VERSION = 20;
/** Level Q, by version (index 0 unused): error-correction bytes per block, and blocks. */
const ECC = [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30];
const BLOCKS = [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20];
const LEVEL_Q = 3;

export interface Qr { size: number; version: number; mask: number; dark: boolean[][]; /** Which codeword each module belongs to, -1 for fixed patterns. */ owner: number[][] }

/** Data and error bytes that fit a version once the fixed patterns are placed. */
function rawBytes(v: number) {
  let bits = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const n = Math.floor(v / 7) + 2;
    bits -= (25 * n - 10) * n - 55;
    if (v >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

// Arithmetic in GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Uint8Array(510), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function remainder(data: number[], n: number) {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((g, j) => { next[j] ^= g; next[j + 1] ^= mul(g, EXP[i]); });
    gen = next;
  }
  const rem = new Array(n).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift()!;
    rem.push(0);
    for (let i = 0; i < n; i++) rem[i] ^= mul(gen[i + 1], f);
  }
  return rem as number[];
}

function codewords(bytes: Uint8Array, v: number) {
  const bits: number[] = [];
  const put = (x: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((x >> i) & 1); };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = (rawBytes(v) - ECC[v] * BLOCKS[v]) * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let p = 0xec; data.length < cap / 8; p ^= 0xec ^ 0x11) data.push(p);

  // Split into blocks (the last few are one byte longer), then interleave.
  const total = rawBytes(v), nb = BLOCKS[v], short = nb - (total % nb), len = Math.floor(total / nb) - ECC[v];
  const blocks: number[][] = [], checks: number[][] = [];
  for (let i = 0, at = 0; i < nb; i++) {
    const n = len + (i < short ? 0 : 1);
    blocks.push(data.slice(at, at + n));
    checks.push(remainder(blocks[i], ECC[v]));
    at += n;
  }
  const out: number[] = [];
  for (let i = 0; i <= len; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ECC[v]; i++) for (const c of checks) out.push(c[i]);
  return out;
}

/** Which block a codeword (by its place in the interleaved run) belongs to. */
export function blockOf(v: number, i: number) {
  const total = rawBytes(v), nb = BLOCKS[v], short = nb - (total % nb), len = Math.floor(total / nb) - ECC[v];
  if (i < len * nb) return i % nb;
  i -= len * nb;
  return i < nb - short ? short + i : (i - (nb - short)) % nb;
}
/** How many wrong codewords a block can have and still be read. */
export const spare = (v: number) => Math.floor(ECC[v] / 2);

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function alignment(v: number) {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2, size = v * 4 + 17;
  const step = Math.ceil((size - 13) / (2 * n - 2)) * 2;
  return [6, ...Array.from({ length: n - 1 }, (_, i) => size - 7 - (n - 2 - i) * step)];
}

/** The QR code for a text. `mask` picks one of the eight patterns; left out, the clearest is used. */
export function qr(text: string, mask?: number): Qr {
  const bytes = new TextEncoder().encode(text);
  let v = 1;
  while (v <= MAX_VERSION && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 > (rawBytes(v) - ECC[v] * BLOCKS[v]) * 8) v++;
  if (v > MAX_VERSION) throw new Error("That's too long for a QR code.");
  const size = v * 4 + 17;
  const base = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const owner = Array.from({ length: size }, () => new Array<number>(size).fill(-2));
  const fix = (x: number, y: number, on: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    base[y][x] = on;
    owner[y][x] = -1;
  };

  for (let i = 0; i < size; i++) { fix(i, 6, i % 2 === 0); fix(6, i, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]])
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      fix(cx + dx, cy + dy, d !== 2 && d !== 4);
    }
  const al = alignment(v);
  al.forEach((cx, i) => al.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) fix(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const format = (g: boolean[][], m: number) => {
    const d = (LEVEL_Q << 3) | m;
    let r = d;
    for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >> 9) * 0x537);
    const bits = ((d << 10) | r) ^ 0x5412, bit = (i: number) => ((bits >> i) & 1) === 1;
    const set = (x: number, y: number, on: boolean) => { g[y][x] = on; owner[y][x] = -1; };
    for (let i = 0; i < 6; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(base, 0);
  if (v >= 7) {
    let r = v;
    for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >> 11) * 0x1f25);
    const bits = (v << 12) | r;
    for (let i = 0; i < 18; i++) {
      const on = ((bits >> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      fix(a, b, on); fix(b, a, on);
    }
  }

  // The codewords run in two-wide columns from the right, up then down, skipping column 6.
  const cw = codewords(bytes, v);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let k = 0; k < size; k++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - k : k;
      if (owner[y][x] !== -2) continue;
      if (i < cw.length * 8) { base[y][x] = ((cw[i >> 3] >> (7 - (i & 7))) & 1) === 1; owner[y][x] = i >> 3; i++; }
      else owner[y][x] = cw.length; // spare bits, masked like the rest
    }
  }

  const masked = (m: number) => {
    const g = base.map((row, y) => row.map((on, x) => (owner[y][x] >= 0 ? on !== MASKS[m](x, y) : on)));
    format(g, m);
    return g;
  };
  let best = mask ?? 0, dark = masked(best);
  if (mask == null) {
    let low = penalty(dark);
    for (let m = 1; m < 8; m++) {
      const g = masked(m), p = penalty(g);
      if (p < low) { low = p; best = m; dark = g; }
    }
  }
  return { size, version: v, mask: best, dark, owner: owner.map((r) => r.map((o) => (o === cw.length ? -1 : o))) };
}

/** The standard's score for patterns that are hard to scan: long runs, solid squares, false corners, imbalance. */
function penalty(g: boolean[][]) {
  const n = g.length;
  let score = 0, on = 0;
  const lines = [...g, ...g.map((_, x) => g.map((row) => row[x]))];
  for (const line of lines) {
    for (let a = 0; a < n;) {
      let b = a;
      while (b < n && line[b] === line[a]) b++;
      if (b - a >= 5) score += b - a - 2;
      a = b;
    }
    const str = line.map((c) => (c ? "1" : "0")).join("");
    for (const bad of ["10111010000", "00001011101"]) for (let at = str.indexOf(bad); at >= 0; at = str.indexOf(bad, at + 1)) score += 40;
  }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (g[y][x]) on++;
    if (x + 1 < n && y + 1 < n && g[y][x] === g[y][x + 1] && g[y][x] === g[y + 1][x] && g[y][x] === g[y + 1][x + 1]) score += 3;
  }
  return score + Math.floor(Math.abs((on * 20) / (n * n) - 10)) * 10;
}

/** The clear space for the seal: the modules within this many of the middle. */
export const sealRadius = (size: number) => size * .115;
export const underSeal = (size: number, x: number, y: number) => {
  const c = size / 2, dx = Math.max(Math.abs(x + .5 - c) - .5, 0), dy = Math.max(Math.abs(y + .5 - c) - .5, 0);
  return Math.hypot(dx, dy) < sealRadius(size);
};
