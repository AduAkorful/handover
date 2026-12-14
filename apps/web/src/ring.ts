// The circle pictures. A loop circle is parcels on a red thread (parcels.ts), a letters circle is
// envelopes round a name (letters.ts); this file holds what they share and keeps them sized.
//
// Built with createElementNS; names go in as text nodes, never markup.
import { lettersBundle, lettersScene } from "./letters.ts";
import { type Kind, loopScene, shelf } from "./parcels.ts";

export interface Seat {
  name?: string;
  /** Their picture, if they have one. Only ever set with a name. */
  face?: string;
  you?: boolean;
  /** Ringed in seal red: you, or your person. */
  mark?: boolean;
  sealed?: boolean;
  /** A seat nobody has taken yet. */
  empty?: boolean;
  /** Held for someone whose promise isn't set aside yet. */
  pending?: boolean;
  /** Words under the seat, in place of the name. */
  label?: string;
  /** A seat whose person you don't know. */
  hidden?: boolean;
}

export interface RingSpec {
  shape: "loop" | "one";
  seats: Seat[];
  /** Loop: "all" draws every arrow, "you" only yours. Letters: "all" or "faint". */
  lines: "none" | "you" | "all" | "faint";
  center?: { big: string; small?: string };
  /** Letters: the name in the middle. */
  hub?: string;
  /** The words postmarked round the seal. */
  rim?: string;
  /** Set the pieces down one by one, the first time they're drawn. */
  fresh?: boolean;
  /** Seats as "?" tokens, turning slowly: the shuffle. */
  shuffling?: boolean;
  /** Draw the arrows in one by one (the opening). */
  drawIn?: boolean;
  label: string;
  /** Loop: the thread is shown but the parcels are still shut. */
  shut?: boolean;
}

export const ring = (o: RingSpec, w: number, ht: number): SVGElement => (o.shape === "one" ? lettersScene : loopScene)(o, w, ht);

/** Keeps a ring sized to its box. `update` swaps the picture; `drawIn` animations play once per call. */
export function liveRing(box: HTMLElement, spec: RingSpec) {
  let cur: RingSpec = { fresh: true, ...spec };
  const draw = () => {
    // Room at the foot for the caption, so it never sits on a seat.
    const capH = box.querySelector(":scope > .cap")?.textContent ? 34 : 0;
    const w = box.clientWidth, ht = box.clientHeight - capH;
    if (!w || ht <= 0) return;
    box.querySelector(":scope > svg")?.remove();
    const svg = ring(cur, w, ht);
    svg.style.height = `${ht}px`;
    box.prepend(svg);
  };
  const ro = new ResizeObserver(() => { draw(); cur = { ...cur, drawIn: false, fresh: false }; });
  ro.observe(box);
  return {
    update(next: RingSpec) { cur = next; draw(); cur = { ...cur, drawIn: false, fresh: false }; },
    dispose() { ro.disconnect(); },
  };
}

/** The small picture on a card: the bundle for letters, a shelf of made things for everything else. */
export function cardPicture(template: string, o: { who: "loop" | "one"; names: string[]; opened?: boolean; hub?: string }, w = 240, ht = 150) {
  if (o.who === "one") return lettersBundle({ shape: "one", label: "", seats: o.names.map((name) => ({ name })), lines: o.opened ? "all" : "faint", hub: o.hub }, w, ht);
  return shelf(template as Kind, o.names, !!o.opened, w, ht);
}
