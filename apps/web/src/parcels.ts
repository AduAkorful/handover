// The loop picture: everyone in the circle has a parcel, and a red thread runs from each one to
// the person it's for. A parcel stands open until it's sealed, then it's lidded, tied and waxed.
// The thread is only drawn where you're allowed to see it.
import { hue, s } from "./dom.ts";
import { bigSeal, blob, INK, WAX, WAX_LOW, words } from "./letters.ts";
import type { RingSpec, Seat } from "./ring.ts";

const PAPER = "#FFF6E6", edge = { stroke: INK, "stroke-width": 1.2, "stroke-linejoin": "round", "stroke-linecap": "round" };
const tones = (name: string | undefined, hidden?: boolean) => {
  const H = hidden || !name ? 345 : hue(name), S = hidden ? 30 : 46;
  return { face: `hsl(${H} ${S}% ${hidden ? 74 : 80}%)`, lid: `hsl(${H} ${S}% ${hidden ? 66 : 71}%)`, deep: `hsl(${H} ${S - 8}% 52%)` };
};

/** A gift box standing on (0, 0), `w` wide. */
function parcel(p: Seat, w: number, how: "open" | "shut" | "opened", seed: number): SVGElement {
  const g = s("g", {}), bh = w * .62, lw = w * 1.12, lh = w * .2, x = -w / 2;
  if (p.empty) {
    const dash = { fill: "none", stroke: "var(--ink)", "stroke-width": 1.3, "stroke-dasharray": "5 5" };
    g.append(s("rect", { x, y: -bh, width: w, height: bh, rx: 3, ...dash, opacity: .34 }), s("rect", { x: -lw / 2, y: -bh - lh, width: lw, height: lh, rx: 3, ...dash, opacity: .34 }));
    return g;
  }
  const c = tones(p.name, p.hidden), letter = p.hidden ? "" : (p.name?.[0] ?? "").toUpperCase();
  g.append(s("ellipse", { cx: 0, cy: 1, rx: w * .62, ry: w * .07, fill: "#000", opacity: .16 }));
  if (how !== "shut") {
    // The inside, tissue paper standing up, and the lid leaning behind.
    g.append(s("rect", { x: -lw / 2, y: -lh / 2, width: lw, height: lh, rx: 3, fill: c.lid, ...edge, transform: `translate(${w * .5} ${-bh * .62}) rotate(68)` }));
    if (how === "opened") g.append(s("rect", { x: -w * .27, y: -bh - w * .46, width: w * .5, height: w * .6, rx: 2, fill: "#FFFDF9", ...edge, transform: `rotate(-6 0 ${-bh})` }),
      s("path", { d: `M${-w * .17} ${-bh - w * .3}h${w * .3}M${-w * .17} ${-bh - w * .18}h${w * .2}`, stroke: INK, "stroke-width": 1.3, opacity: .4, "stroke-linecap": "round", transform: `rotate(-6 0 ${-bh})` }));
    const up = w * (how === "opened" ? .16 : .2);
    g.append(s("path", { d: `M${x + 2} ${-bh + 2}l${w * .1} ${-up}l${w * .14} ${up * .6}l${w * .13} ${-up}l${w * .13} ${up * .7}l${w * .14} ${-up * .9}l${w * .13} ${up * .6}l${w * .12} ${-up * .7}L${-x - 2} ${-bh + 2}z`, fill: PAPER, ...edge }));
  }
  g.append(s("rect", { x, y: -bh, width: w, height: bh, rx: 2.5, fill: c.face, ...edge }));
  if (how === "shut") {
    g.append(s("rect", { x: -w * .075, y: -bh, width: w * .15, height: bh, fill: PAPER, ...edge }),
      s("rect", { x: -lw / 2, y: -bh - lh, width: lw, height: lh, rx: 2.5, fill: c.lid, ...edge }),
      s("rect", { x: -w * .075, y: -bh - lh, width: w * .15, height: lh, fill: PAPER, ...edge }),
      s("path", { d: `M0 ${-bh - lh}C${-w * .12} ${-bh - lh - w * .3} ${-w * .42} ${-bh - lh - w * .22} ${-w * .3} ${-bh - lh - w * .06}Q${-w * .2} ${-bh - lh} 0 ${-bh - lh}C${w * .12} ${-bh - lh - w * .3} ${w * .42} ${-bh - lh - w * .22} ${w * .3} ${-bh - lh - w * .06}Q${w * .2} ${-bh - lh} 0 ${-bh - lh}z`, fill: PAPER, ...edge }));
    if (p.sealed) {
      const r = w * .22, y = -bh * .48;
      g.append(s("path", { d: blob(0, y + 1.5, r, seed, .07), fill: WAX_LOW }), s("path", { d: blob(0, y, r, seed, .07), fill: WAX }), s("circle", { cx: 0, cy: y, r: r * .74, fill: "none", stroke: "#fff", "stroke-width": 1, opacity: .35 }));
      if (letter) g.append(words(letter, 0, y + r * .36, `400 ${(r * 1.02).toFixed(0)}px var(--display)`, "#fff"));
    } else if (p.hidden) g.append(s("circle", { cx: 0, cy: -bh * .48, r: w * .17, fill: PAPER, ...edge }), words("?", 0, -bh * .48 + w * .09, `700 ${(w * .25).toFixed(0)}px var(--body)`, INK));
  } else if (letter) g.append(words(letter, 0, -bh * .28, `700 ${(w * .34).toFixed(0)}px var(--body)`, INK));
  return g;
}

/** The top hat the slips are drawn from. Centred on (cx, cy). */
function hat(cx: number, cy: number, r: number) {
  const felt = "#4A1526";
  return s("g", { transform: `translate(${cx} ${cy})` },
    s("ellipse", { cx: 0, cy: r * .78, rx: r * 1.15, ry: r * .16, fill: "#000", opacity: .18 }),
    s("path", { d: `M${-r * .62} ${-r * .55}L${-r * .72} ${r * .6}Q0 ${r * .86} ${r * .72} ${r * .6}L${r * .62} ${-r * .55}z`, fill: felt, ...edge }),
    s("path", { d: `M${-r * .655} ${-r * .12}Q0 ${r * .1} ${r * .655} ${-r * .12}L${r * .625} ${-r * .45}Q0 ${-r * .22} ${-r * .625} ${-r * .45}z`, fill: WAX, ...edge }),
    s("ellipse", { cx: 0, cy: -r * .58, rx: r * 1.12, ry: r * .28, fill: "#5E1D31", ...edge }),
    s("ellipse", { cx: 0, cy: -r * .6, rx: r * .62, ry: r * .15, fill: "#1B060C", ...edge }));
}

const slip = (w: number, turn: number) => s("g", { transform: `rotate(${turn})` },
  s("rect", { x: -w / 2, y: -w * .32, width: w, height: w * .64, rx: 2, fill: PAPER, ...edge }), s("path", { d: `M0 ${-w * .32}V${w * .32}`, stroke: INK, "stroke-width": 1, opacity: .2 }), words("?", 0, w * .16, `700 ${(w * .46).toFixed(0)}px var(--body)`, WAX));

export function loopScene(o: RingSpec, w: number, ht: number): SVGElement {
  const n = Math.max(1, o.seats.length), small = Math.min(w, ht);
  const pw = Math.max(24, Math.min(66, small * .155, (small * 1.75) / n)), tall = pw * 1.05;
  const cx = w / 2, cy = ht / 2 + 4, rx = Math.min(w / 2 - pw * .8 - 12, ht * .68), ry = ht / 2 - tall / 2 - 26;
  // Two at the top when there's room for it, so the seal in the middle can be large.
  const A = (i: number) => -Math.PI / 2 - (n > 2 ? Math.PI / n : n === 2 ? Math.PI / 2 : 0) + (i * 2 * Math.PI) / n;
  const P = (a: number, k = 1): [number, number] => [cx + rx * k * Math.cos(a), cy + ry * k * Math.sin(a)];
  const svg = s("svg", { viewBox: `0 0 ${w} ${ht}`, role: "img", "aria-label": o.label });

  if (o.shuffling) {
    const g = s("g", { class: "ring-spin", style: `transform-origin:${cx}px ${cy}px` });
    o.seats.forEach((_, i) => { const a = A(i), k = Math.min(1, ry / rx); g.append(s("g", { transform: `translate(${P(a, 1)[0] * k + cx * (1 - k)} ${P(a)[1]})` }, slip(pw * .8, ((i * 47) % 50) - 25))); });
    svg.append(g, hat(cx, cy, Math.min(ry * .5, 74)));
    return svg;
  }

  /** The thread from seat i to the next: a loose arc that stops short of both parcels. */
  const thread = (i: number, delay?: number) => {
    const from = P(A(i)), to = P(A(i + 1)), on: [number, number][] = [], N = 90;
    const hits = ([x, y]: [number, number], [px, py]: [number, number]) => Math.abs(x - px) < pw * .74 && y > py - tall * .66 && y < py + tall * .42 + 27;
    for (let k = 0; k <= N; k++) { const t = k / N, q = P(A(i) + (A(i + 1) - A(i)) * t, 1 + .03 * Math.sin(t * Math.PI * 2)); if (!hits(q, from) && !hits(q, to)) on.push(q); }
    if (on.length < 4) return s("g", {});
    const pts = on.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`), [x1, y1] = on[on.length - 1], [x0, y0] = on[Math.max(0, on.length - 5)], deg = (Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI, cls = delay != null ? "ring-drawin" : null, style = delay != null ? `animation-delay:${delay.toFixed(2)}s` : null;
    return s("g", {}, s("path", { d: `M${pts.join("L")}`, pathLength: 1, fill: "none", stroke: "var(--thread)", "stroke-width": 2.6, "stroke-linecap": "round", class: cls, style }),
      s("path", { d: "M-9 -5.5L2 0L-9 5.5", fill: "none", stroke: "var(--thread)", "stroke-width": 2.6, "stroke-linecap": "round", "stroke-linejoin": "round", transform: `translate(${x1.toFixed(1)} ${y1.toFixed(1)}) rotate(${deg.toFixed(0)})`, class: delay != null ? "ring-fade" : null, style: delay != null ? `animation-delay:${(delay + .4).toFixed(2)}s` : null }));
  };
  if (o.lines !== "all" || n < 2) svg.append(s("ellipse", { cx, cy, rx, ry, fill: "none", stroke: "var(--ink)", "stroke-width": 1, "stroke-dasharray": "1 8", "stroke-linecap": "round", opacity: .45 }));
  if (n > 1) {
    const you = o.seats.findIndex((x) => x.you);
    if (o.lines === "all") o.seats.forEach((_, i) => svg.append(thread(i, o.drawIn ? .25 + i * .14 : undefined)));
    if (o.lines === "you" && you >= 0) svg.append(thread(you));
  }

  o.seats.forEach((p, i) => {
    const [x, y] = P(A(i)), how = o.lines === "all" && !o.shut ? "opened" : p.sealed || p.hidden ? "shut" : "open";
    const g = s("g", { class: o.drawIn || o.fresh ? "ring-pop" : null, style: o.drawIn || o.fresh ? `animation-delay:${(.06 + i * (o.drawIn ? .14 : .06)).toFixed(2)}s` : null });
    const b = parcel(p, pw, how, i + 1);
    b.setAttribute("transform", `translate(${x.toFixed(1)} ${(y + tall * .42).toFixed(1)})`);
    if (p.pending) b.setAttribute("opacity", ".5");
    g.append(b);
    const label = p.label ?? (p.you ? "you" : p.name);
    if (label && (n <= 12 || p.you || p.mark)) {
      const t = words(label, x, y + tall * .42 + 18, `${p.you || p.mark ? 750 : 550} 14px var(--body)`, p.you || p.mark ? "var(--seal-text)" : "var(--ink)", "paint-order:stroke;stroke:var(--band);stroke-width:4px;");
      g.append(t);
    }
    svg.append(g);
  });

  if (o.center) {
    // As large as fits between the parcels and their names.
    const room = Math.min(...o.seats.map((_, i) => { const [x, y] = P(A(i)), dx = Math.max(0, Math.abs(x - cx) - pw * .74); return Math.hypot(dx, y < cy ? Math.max(0, cy - (y + tall * .42 + 24)) : Math.max(0, y - tall * .7 - cy)); }));
    const rim = o.rim ? 22 : 0, hr = Math.max(28, Math.min(78, room - rim - 8));
    svg.append(...bigSeal(cx, cy, hr, { red: true, name: o.center.big, small: o.center.small, rim: o.rim }));
  }
  return svg;
}

