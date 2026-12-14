// The letters picture: a table seen from above. The person being written to is the gold seal in
// the middle, with the date postmarked round it; each writer is an envelope. An envelope lies
// open until its letter is sealed, then it's closed under red wax, and at the opening they all
// stand open with the letter drawn out. Places nobody has taken yet are dashed outlines.
import { hue, s } from "./dom.ts";
import type { RingSpec, Seat } from "./ring.ts";

export const INK = "#2A0B14", WAX = "#B3122E", WAX_LOW = "#7F0B20";
let uid = 0;

/** Seats plus the places still free: a table laid for six, or one more than have come. */
export const places = (seats: Seat[]): Seat[] => [...seats, ...Array.from({ length: Math.max(1, 6 - seats.length) }, () => ({ empty: true }))];

/** A pressed-wax outline: a circle with a slow wobble, always the same for the same seed. */
export function blob(cx: number, cy: number, r: number, seed = 1, depth = .05) {
  const n = 44, at = (i: number) => {
    const a = (i / n) * 2 * Math.PI, k = r * (1 + depth * (.6 * Math.sin(5 * a + seed) + .4 * Math.sin(8 * a + seed * 2.3)));
    return [cx + k * Math.cos(a), cy + k * Math.sin(a)];
  };
  const mid = (i: number) => { const [a, b] = at(i), [c, d] = at(i + 1); return `${((a + c) / 2).toFixed(1)} ${((b + d) / 2).toFixed(1)}`; };
  return `M${mid(0)}${Array.from({ length: n }, (_, i) => { const [x, y] = at(i + 1); return `Q${x.toFixed(1)} ${y.toFixed(1)} ${mid(i + 1)}`; }).join("")}z`;
}

export function words(t: string, x: number, y: number, font: string, fill: string, more = "") {
  const el = s("text", { x, y, "text-anchor": "middle", style: `font:${font};fill:${fill};${more}` });
  el.textContent = t;
  return el;
}

/** A round picture with a paper edge, for where a letter would go. */
export function portrait(src: string, cx: number, cy: number, r: number) {
  const id = `pt${++uid}`;
  return s("g", {}, s("clipPath", { id }, s("circle", { cx, cy, r })),
    s("circle", { cx, cy, r: r + 2, fill: "#FFF6E6", stroke: INK, "stroke-width": 1.2 }),
    s("image", { href: src, x: cx - r, y: cy - r, width: 2 * r, height: 2 * r, preserveAspectRatio: "xMidYMid slice", "clip-path": `url(#${id})` }));
}

function envelope(p: Seat, w: number, opened: boolean, seed: number, mini: boolean) {
  const h = w * .64, x = -w / 2, y = -h / 2, r = w * .05;
  const g = s("g", {});
  if (p.empty) {
    g.append(s("rect", { x, y, width: w, height: h, rx: r, fill: "none", stroke: "var(--ink)", "stroke-width": 1.3, "stroke-dasharray": "5 5", opacity: .34 }),
      s("path", { d: `M${x + w * .04} ${y + h * .06}L0 ${h * .1}L${-x - w * .04} ${y + h * .06}`, fill: "none", stroke: "var(--ink)", "stroke-width": 1.3, "stroke-dasharray": "5 5", opacity: .22 }));
    return g;
  }
  const H = p.hidden || !p.name ? 348 : hue(p.name), sat = p.hidden ? 34 : 46;
  const front = `hsl(${H} ${sat}% 80%)`, fold = `hsl(${H} ${sat}% 72%)`, inside = `hsl(${H} ${sat - 6}% 58%)`;
  const edge = { stroke: INK, "stroke-width": mini ? .8 : 1.2, "stroke-linejoin": "round" };
  const open = !mini && (opened || !p.sealed); // cards are too small for an open one
  if (!mini) g.append(s("rect", { x: x + 1, y: y + 5, width: w, height: h, rx: r, fill: "#000", opacity: .18 }));
  if (open) {
    g.append(s("path", { d: `M${x} ${y + r}L${-w * .07} ${y - h * .5}Q0 ${y - h * .58} ${w * .07} ${y - h * .5}L${-x} ${y + r}z`, fill: inside, ...edge }));
    const up = opened ? h * .72 : h * .24, pw = w * .82;
    g.append(s("rect", { x: -pw / 2, y: y - up, width: pw, height: up + h * .5, rx: 2, fill: "#FFFDF9", ...edge }));
    if (!mini) for (let i = 0; i < (opened ? 4 : 1); i++) g.append(s("path", { d: `M${-pw * .36} ${y - up + h * (.15 + i * .14)}H${pw * (i % 2 ? .2 : .34)}`, stroke: INK, "stroke-width": 1.4, opacity: .38, "stroke-linecap": "round" }));
    g.append(s("path", { d: `M${x} ${y + r}L0 ${h * .16}L${-x} ${y + r}V${-y - r}Q${-x} ${-y} ${-x - r} ${-y}H${x + r}Q${x} ${-y} ${x} ${-y - r}z`, fill: front, ...edge }),
      s("path", { d: `M${x + r * .6} ${-y - r * .4}L${-w * .1} ${h * .1}M${-x - r * .6} ${-y - r * .4}L${w * .1} ${h * .1}`, fill: "none", stroke: INK, "stroke-width": mini ? .6 : 1, opacity: .35 }));
    if (!mini && p.face) g.append(portrait(p.face, 0, h * .12, h * .44));
    else if (!mini && p.name) g.append(words(p.name[0].toUpperCase(), 0, h * .43, `700 ${(h * .34).toFixed(0)}px var(--body)`, INK));
  } else {
    g.append(s("rect", { x, y, width: w, height: h, rx: r, fill: front, ...edge }),
      s("path", { d: `M${x + r * .6} ${-y - r * .4}L${-w * .08} ${h * .02}M${-x - r * .6} ${-y - r * .4}L${w * .08} ${h * .02}`, fill: "none", stroke: INK, "stroke-width": 1, opacity: .3 }),
      s("path", { d: `M${x + r * .3} ${y + r * .5}L${-w * .06} ${h * .13}Q0 ${h * .2} ${w * .06} ${h * .13}L${-x - r * .3} ${y + r * .5}z`, fill: fold, ...edge }));
    const wr = h * (p.face && !mini ? .56 : .3), wy = h * (p.face && !mini ? .04 : .12);
    g.append(s("path", { d: blob(0, wy + 1.5, wr, seed, .07), fill: WAX_LOW }), s("path", { d: blob(0, wy, wr, seed, .07), fill: WAX }));
    if (!mini) {
      if (p.face) g.append(portrait(p.face, 0, wy, wr * .76));
      else g.append(s("circle", { cx: 0, cy: wy, r: wr * .74, fill: "none", stroke: "#fff", "stroke-width": 1, opacity: .35 }));
      if (p.name && !p.face) g.append(words(p.name[0].toUpperCase(), 0, wy + wr * .36, `400 ${(wr * 1.02).toFixed(0)}px var(--display)`, "#fff"));
    }
  }
  return g;
}

/**
 * The big seal in the middle of every circle picture: gold with a name for letters, red with a
 * count for loops, and the date postmarked round it.
 */
export function bigSeal(cx: number, cy: number, hr: number, o: { name?: string; red?: boolean; small?: string; rim?: string }): SVGElement[] {
  const id = `ws${++uid}`, [hi, mid, low, under, line, light, ink] = o.red
    ? ["#D8465C", "#B3122E", "#8C0D23", "#5E0716", "#5E0716", "#FFB9C2", "#FFF3EE"]
    : ["#F0CC85", "#D6A24A", "#B27C2A", "#8E5F1B", "#7A4F12", "#FFF0CC", INK];
  const out: SVGElement[] = [
    s("defs", {}, s("radialGradient", { id: `${id}w`, cx: .36, cy: .3, r: .85 }, s("stop", { offset: 0, "stop-color": hi }), s("stop", { offset: .55, "stop-color": mid }), s("stop", { offset: 1, "stop-color": low }))),
    s("path", { d: blob(cx, cy + 5, hr, 2, .035), fill: "#000", opacity: .2 }),
    s("path", { d: blob(cx, cy + 2.5, hr, 2, .035), fill: under }), s("path", { d: blob(cx, cy, hr, 2, .035), fill: `url(#${id}w)` }),
    s("circle", { cx, cy, r: hr * .82, fill: "none", stroke: line, "stroke-width": 1.2, opacity: .55 }),
    s("circle", { cx, cy: cy + 1.2, r: hr * .82, fill: "none", stroke: light, "stroke-width": 1, opacity: .5 }),
  ];
  if (o.name) {
    const size = Math.min(hr * (o.small ? .62 : .56), (hr * 1.46) / (Math.max(2, o.name.length) * .5)), y = cy + size * .3 - (o.small ? hr * .12 : 0);
    if (!o.red) out.push(words(o.name, cx, y + 1, `400 ${size.toFixed(1)}px var(--display)`, light, "opacity:.7;"));
    // Gloock's slash is a hairline that vanishes at small sizes, so counts like 2/4 use the text face.
    out.push(words(o.name, cx, y, o.name.includes("/") ? `700 ${(size * .9).toFixed(1)}px var(--body)` : `400 ${size.toFixed(1)}px var(--display)`, ink, ""));
    if (o.small) out.push(words(o.small, cx, y + Math.max(15, hr * .3), `600 ${Math.max(12, hr * .2).toFixed(1)}px var(--body)`, ink, "opacity:.9;"));
  }
  if (o.rim) {
    const R = hr + 10, round = 2 * Math.PI * R, unit = `${o.rim.toUpperCase()}  ·  `;
    const size = Math.min(14, round / (unit.length * .74)), times = Math.max(1, Math.floor(round / (unit.length * size * .74)));
    const along = s("textPath", { href: `#${id}r`, textLength: (round - 2).toFixed(0) });
    along.textContent = unit.repeat(times);
    out.push(s("path", { id: `${id}r`, d: `M${cx} ${cy - R}a${R} ${R} 0 1 1 -.01 0`, fill: "none" }),
      s("g", { class: "postmark", style: `transform-origin:${cx}px ${cy}px` }, s("text", { style: `font:650 ${size.toFixed(1)}px var(--body);fill:var(--ink);opacity:.72;white-space:pre;` }, along)));
  }
  return out;
}

/**
 * The letters picture for cards: too small for the whole table, so it's the bundle instead. One
 * cream envelope in front, addressed and stamped, with the writers' envelopes fanned behind it,
 * one per writer up to seven. At the opening the letters stand out of it.
 */
export function lettersBundle(o: RingSpec, w: number, ht: number): SVGElement {
  const svg = s("svg", { viewBox: `0 0 ${w} ${ht}`, "aria-hidden": "true" });
  const opened = o.lines === "all", back = o.seats.slice(0, 7), n = back.length;
  const ew = Math.min(w * .5, ht * .82), eh = ew * .62, cx = w / 2, cy = ht * (opened ? .67 : .62);
  const edge = { stroke: INK, "stroke-width": 1.2, "stroke-linejoin": "round" };
  svg.append(s("ellipse", { cx, cy: cy + eh / 2 + 3, rx: ew * .62, ry: 5, fill: "#000", opacity: .13 }));

  // Each writer's envelope turns about a point below the front one, like cards in a hand.
  const step = n < 2 ? 0 : Math.min(21, 84 / (n - 1));
  back.forEach((p, i) => {
    const a = n < 2 ? -9 : (i - (n - 1) / 2) * step, e = envelope({ ...p, sealed: true }, ew * .72, false, i + 1, true);
    e.setAttribute("transform", `rotate(${a.toFixed(1)} ${cx} ${(cy + eh * .75).toFixed(1)}) translate(${cx} ${(cy - eh * .52).toFixed(1)})`);
    svg.append(e);
  });

  const x = cx - ew / 2, y = cy - eh / 2, front = s("g", { transform: `rotate(-3 ${cx} ${cy})` });
  if (opened) {
    front.append(s("path", { d: `M${x} ${y + 2}L${cx - 5} ${y - eh * .42}Q${cx} ${y - eh * .48} ${cx + 5} ${y - eh * .42}L${x + ew} ${y + 2}z`, fill: "#D9BFA0", ...edge }));
    [[-4, .4], [3, .3]].forEach(([turn, up]) => {
      const g = s("g", { transform: `rotate(${turn} ${cx} ${cy})` }, s("rect", { x: x + ew * .1, y: y - eh * up, width: ew * .8, height: eh, rx: 2, fill: "#FFFDF9", ...edge }));
      for (let k = 0; k < 2; k++) g.append(s("path", { d: `M${x + ew * .18} ${y - eh * (up - .1 - k * .1)}h${ew * (k ? .4 : .58)}`, stroke: INK, "stroke-width": 1.2, opacity: .35, "stroke-linecap": "round" }));
      front.append(g);
    });
  }
  front.append(s("rect", { x, y, width: ew, height: eh, rx: 4, fill: "#FFF6E6", ...edge }));
  // Stamp and postmark.
  const sw = ew * .17, sh = sw * 1.2, sx = x + ew - sw - ew * .06, sy = y + eh * .1;
  front.append(s("rect", { x: sx, y: sy, width: sw, height: sh, fill: "#fff", stroke: WAX, "stroke-width": 1.4, "stroke-dasharray": "2 1.4" }),
    s("path", { d: blob(sx + sw / 2, sy + sh / 2, sw * .31, 2, .07), fill: WAX }));
  for (let k = 0; k < 3; k++) front.append(s("path", { d: `M${sx - ew * .2} ${sy + sh * (.3 + k * .22)}q${ew * .04} -3 ${ew * .08} 0t${ew * .08} 0t${ew * .08} 0`, fill: "none", stroke: INK, "stroke-width": 1, opacity: .4 }));
  const name = o.hub ?? "";
  if (name) {
    const size = Math.min(eh * .4, (ew * .84) / (Math.max(3, name.length) * .52));
    front.append(words(name, cx, y + eh * .8, `400 ${size.toFixed(1)}px var(--display)`, INK, ""));
  } else for (let k = 0; k < 2; k++) front.append(s("path", { d: `M${x + ew * .2} ${y + eh * (.62 + k * .16)}h${ew * (k ? .34 : .5)}`, stroke: INK, "stroke-width": 1.6, opacity: .55, "stroke-linecap": "round" }));
  svg.append(front);
  return svg;
}

export function lettersScene(o: RingSpec, w: number, ht: number): SVGElement {
  const n = Math.max(1, o.seats.length), opened = o.lines === "all";
  const cx = w / 2, cy = ht / 2 + 6;
  // Two at the top rather than one, so the middle has the most room.
  const A = (i: number) => -Math.PI / 2 - Math.PI / n + (i * 2 * Math.PI) / n;
  const small = Math.min(w, ht);
  const ew = Math.max(30, Math.min(86, small * .2, (small * 2.1) / n)), eh = ew * .64;
  const rx = Math.min(w / 2 - ew / 2 - 16, ht * .68), ry = ht / 2 - eh / 2 - 34;
  const P = (i: number): [number, number] => [cx + rx * Math.cos(A(i)), cy + ry * Math.sin(A(i))];
  const svg = s("svg", { viewBox: `0 0 ${w} ${ht}`, role: "img", "aria-label": o.label });

  // The seal, as large as the envelopes above and below it leave room for.
  const vert = Math.min(...o.seats.map((_, i) => Math.abs(P(i)[1] - cy) < eh ? ry : Math.abs(P(i)[1] - cy)));
  const rim = o.rim ? 19 : 0;
  const hr = Math.max(34, Math.min(82, vert - eh / 2 - rim - 12, rx - ew / 2 - rim - 12));

  svg.append(s("ellipse", { cx, cy, rx, ry, fill: "none", stroke: "var(--ink)", "stroke-width": 1, "stroke-dasharray": "1 8", "stroke-linecap": "round", opacity: .4 }));

  o.seats.forEach((p, i) => {
    const [x, y] = P(i), up = y < cy - 4, tilt = ((i * 37) % 13) - 6;
    const g = s("g", { class: (o.drawIn || o.fresh) ? "ring-pop" : null, style: (o.drawIn || o.fresh) ? `animation-delay:${(.08 + i * (o.drawIn ? .16 : .06)).toFixed(2)}s` : null });
    const e = envelope(p, ew, opened && !p.empty, i + 1, false);
    e.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${tilt})`);
    g.append(e);
    const label = p.you ? "you" : p.name;
    if (label && (n <= 12 || p.you)) {
      const lift = p.sealed && !opened ? eh / 2 : opened ? eh * 1.22 : eh * 1.05;
      g.append(words(label, x, up ? y - lift - 9 : y + eh / 2 + 20, `${p.you ? 750 : 550} 14px var(--body)`, p.you ? "var(--seal-text)" : "var(--ink)"));
    }
    svg.append(g);
  });

  svg.append(...bigSeal(cx, cy, hr, { name: o.hub, rim: o.rim }));
  return svg;
}
