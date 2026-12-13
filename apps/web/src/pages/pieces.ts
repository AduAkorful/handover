// Pieces: the sealing form, the envelope with its hint, and an opened piece. Drafts live in
// memory per circle, so the circle page can repaint every 5 s without losing what you typed.
import type { CircleView, OpenedPiece } from "../../../../packages/client/src/index.ts";
import type { Hint } from "../../../../packages/crypto/src/circles.ts";
import { type Draft, draftPiece, draftReady, emptyDraft, MAX_FILE, pieceWord, safeLink, textOf } from "../circles.ts";
import { dayTime, download, h, isImage, message, toast } from "../dom.ts";
import { titleOf, unpack } from "../envelope.ts";
import { myName } from "../env.ts";

/** The hub's limit on a hint written on the envelope. */
const MAX_HINT = 280;
const MIN_WRITING = 20;
const drafts = new Map<string, Draft>();

const MODE_LABEL = { write: "Writing", file: "Picture or file", link: "Link" } as const;

/**
 * The form for your piece. `seal` does the sealing (your own piece, a volunteer piece);
 * `again` says one is sealed already, so this one replaces it.
 */
export function sealForm(
  key: string, v: CircleView,
  o: { seal: (p: { content: Uint8Array; name?: string; type: string; hint?: Hint; maker?: string }) => Promise<unknown>; again?: boolean; hint?: boolean; done: () => void; /** Your own maker page, offered to go along with the piece. */ maker?: string | null },
) {
  const modes = v.settings.seal;
  let d = drafts.get(key);
  if (!d || !modes.includes(d.mode)) { d = emptyDraft(modes[0]); drafts.set(key, d); }
  const draft = d;
  // On by default only when it's the name they already know: another name would be news to them.
  draft.maker ??= !!o.maker && v.members.some((x) => x.handle === o.maker && x.handle === myName());
  const word = pieceWord(v);
  const body = h("div", { style: "display:grid;gap:12px" });
  const err = h("p", { class: "err", role: "alert" });
  const btn = h("button", { class: "btn full", type: "button" }) as HTMLButtonElement;

  const ready = () => {
    btn.disabled = !draftReady(draft);
    btn.textContent = o.again ? `Seal the new ${word} instead` : `Seal it`;
  };
  const bind = (key: "title" | "text" | "link" | "hint") => (e: Event) => { draft[key] = (e.target as HTMLInputElement).value; ready(); };

  function paint() {
    const tabs = modes.length > 1 ? h("div", { class: "sub", role: "group", "aria-label": "What you're sealing" },
      modes.map((m) => h("button", { type: "button", "aria-pressed": String(m === draft.mode), onclick: () => { draft.mode = m; paint(); } }, MODE_LABEL[m]))) : null;
    let input: HTMLElement;
    if (draft.mode === "write") {
      const count = h("span", { class: "small muted" });
      const ta = h("textarea", { class: "in", value: draft.text, placeholder: v.settings.who === "one" ? "Dear…" : `Your ${word}`, style: "min-height:180px",
        "aria-label": `Your ${word}`,
        oninput: (e: Event) => { draft.text = (e.target as HTMLTextAreaElement).value; tally(); ready(); } });
      const tally = () => { const n = draft.text.trim().length; count.textContent = n < MIN_WRITING ? `${MIN_WRITING - n} more characters to go` : ""; };
      tally();
      input = h("div", { style: "display:grid;gap:6px" }, ta, count);
    } else if (draft.mode === "link") {
      input = h("div", { class: "field" }, h("label", { class: "lb", for: "pl" }, "Link"),
        h("input", { class: "in", id: "pl", type: "url", inputmode: "url", value: draft.link, placeholder: "https://…", oninput: bind("link") }),
        h("span", { class: "small muted" }, "Your person sees the link when it opens. Make sure they can open it without your account."));
    } else {
      const chosen = h("span", { class: "small muted" }, draft.file ? `${draft.file.name}, ${(draft.file.size / 1024 / 1024).toFixed(1)} MB` : "Up to 10 MB.");
      const fi = h("input", { class: "in", id: "pf", type: "file", onchange: (e: Event) => {
        const f = (e.target as HTMLInputElement).files?.[0] ?? null;
        err.textContent = f && f.size > MAX_FILE ? "That file is over 10 MB." : "";
        draft.file = f && f.size <= MAX_FILE ? f : null;
        chosen.textContent = draft.file ? `${draft.file.name}, ${(draft.file.size / 1024 / 1024).toFixed(1)} MB` : "Up to 10 MB.";
        ready();
      } });
      input = h("div", { class: "field" }, h("label", { class: "lb", for: "pf" }, "Picture or file"), fi, chosen);
    }
    body.replaceChildren(...[
      tabs,
      h("div", { class: "field" }, h("label", { class: "lb", for: "pt" }, "Title ", h("span", { class: "muted" }, "(optional)")),
        h("input", { class: "in", id: "pt", value: draft.title, maxLength: 120, placeholder: v.settings.who === "one" ? "e.g. From the Lagos trip" : "e.g. The lighthouse keeper", oninput: bind("title") })),
      input,
      o.hint === false ? null : h("div", { class: "field" }, h("label", { class: "lb", for: "ph" }, "A hint on the envelope ", h("span", { class: "muted" }, "(optional)")),
        h("input", { class: "in", id: "ph", value: draft.hint, maxLength: MAX_HINT, placeholder: "Something to wonder about until it opens", oninput: bind("hint") }),
        h("span", { class: "small muted" }, "Shows on the outside before it opens. The inside stays sealed.")),
      o.maker && v.settings.names === "reveal" ? h("label", { class: "pick" },
        h("input", { type: "checkbox", checked: draft.maker, onchange: (e: Event) => { draft.maker = (e.target as HTMLInputElement).checked; } }),
        h("span", null, `Send my maker page, @${o.maker}, with it`, h("br"), h("span", { class: "small muted" }, "So they can ask you for something later. Shows when it opens."))) : null,
    ].filter((x): x is HTMLElement => x !== null));
    ready();
  }

  btn.addEventListener("click", async () => {
    if (!draftReady(draft)) return;
    btn.disabled = true;
    btn.textContent = "Sealing…";
    err.textContent = "";
    try {
      const p = await draftPiece(draft);
      const hint = o.hint === false || !draft.hint.trim() ? undefined : { kind: "text" as const, text: draft.hint.trim() };
      await o.seal({ ...p, hint, ...(o.maker && draft.maker ? { maker: o.maker } : {}) });
      drafts.delete(key);
      toast(`Sealed. Nobody can open it before ${dayTime(v.opensAt)}.`);
      o.done();
    } catch (e) {
      err.textContent = message(e);
      ready();
    }
  });

  paint();
  return h("div", { style: "display:grid;gap:14px" }, body, err, btn);
}

/** Opens a maker's offers. Nothing about the circle goes with it, and nothing is looked up until it's tapped. */
export const askMaker = (handle: string) => h("a", { class: "btn plain sm", style: "justify-self:start", href: `#/@${handle}` }, `Ask @${handle} for something`);

export function hintNode(hint: Hint | undefined, cleanup: (fn: () => void) => void): Node | null {
  if (!hint) return null;
  if (hint.kind === "text") return h("span", null, `“${hint.text}”`);
  const url = URL.createObjectURL(new Blob([hint.data], { type: `image/${hint.kind}` }));
  cleanup(() => URL.revokeObjectURL(url));
  return h("img", { src: url, alt: "A picture hint" });
}

/** The sealed envelope. `label` sits on the wax: "Opens Sat", or "Break the seal". */
export function envelope(label: string, hint: Hint | undefined, cleanup: (fn: () => void) => void) {
  return h("div", { class: "env" },
    h("div", { class: "flap", "aria-hidden": "true" }),
    h("div", { class: "wax", "aria-hidden": "true" }, h("i"), h("i"), h("span", null, label)),
    hint ? h("div", { class: "hint" }, hintNode(hint, cleanup)) : null);
}

interface Shown { name?: string; type: string; content: Uint8Array }

/** Deliveries (backups, the chip-in gift) come packed with their own name and type. */
export function asShown(p: Pick<OpenedPiece, "name" | "type" | "content">): Shown {
  if (p.type) return { name: p.name, type: p.type, content: p.content };
  try {
    const w = unpack(p.content);
    return { name: titleOf(w.name), type: w.mime, content: w.data };
  } catch {
    return { name: p.name ?? "piece", type: "application/octet-stream", content: p.content };
  }
}

/** What's inside: writing as a quote, a link, a picture, or a file to save. */
export function pieceBody(p: Shown, cleanup: (fn: () => void) => void): Node {
  if (p.type === "text/plain") return h("blockquote", null, textOf(p.content));
  if (p.type === "text/uri-list") {
    const url = safeLink(p.content);
    return url ? h("p", null, h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url)) : h("blockquote", null, textOf(p.content));
  }
  const save = h("button", { type: "button", class: "btn alt sm", onclick: () => download(p.name ?? "piece", p.type, p.content) }, `Save ${p.name ?? "the file"}`);
  if (isImage(p.type)) {
    const url = URL.createObjectURL(new Blob([p.content], { type: p.type }));
    cleanup(() => URL.revokeObjectURL(url));
    return h("div", { style: "display:grid;gap:10px" }, h("img", { src: url, alt: p.name ?? "A picture" }), h("div", null, save));
  }
  return h("div", { class: "row" }, h("span", { class: "muted" }, `${p.name ?? "A file"} (${p.type})`), save);
}

/** Your sealed piece, as it stands. Only a summary: the device doesn't keep a copy once it's sealed. */
export function sealedNote(v: CircleView) {
  return h("p", { class: "note" }, h("span", null, `Your ${pieceWord(v)} is sealed. You can replace it until ${dayTime(v.sealBy)}. The newest one is the one that opens.`));
}
