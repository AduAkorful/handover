// The deliverer's side: set up, list offers, read requests, deliver or decline.
// The seed and keys are made and kept on this device; the backup file is the only copy.
import { Deliverer, type DelivererSecrets, type InboxItem, KEYS, onCallCards, takeBackupOnCall } from "../../../../packages/client/src/index.ts";
import { cardPicture } from "../ring.ts";
import { qrButton } from "../share.ts";
import { action, avatar, ckb, copyButton, dayTime, download, h, isImage, left, message, parseCkb, plural, sheet, span } from "../dom.ts";
import { api, appAddress, CURRENCY, invoicer, now, store, payoutNode } from "../env.ts";
import { connection, walletPubkey } from "../wallet.ts";
import { payReady } from "./connect.ts";
import { pack, TEXT_DELIVERY } from "../envelope.ts";
import type { Ctx, Page } from "../main.ts";

const MAX_PREVIEW = 60 * 1024;
const te = new TextEncoder();

export const studio: Page = async (_, ctx) => {
  const keys = await store.keys("deliverer/");
  if (!keys.length) return setup(ctx);
  const handle = keys[0].slice("deliverer/".length);
  let d: Deliverer;
  try {
    d = await Deliverer.load(api, store, invoicer(), handle, { currency: CURRENCY });
  } catch (e) {
    // The keys here don't belong to a page on this server (or the server can't be reached).
    return [
      h("section", null, h("h1", null, `Can't open @${handle}.`), h("p", { class: "lede" }, "This browser remembers the page, but the server doesn't recognise it. Save your recovery file before removing it."),
        h("p", { class: "note" }, message(e))),
      backup(handle),
      action("Remove this page from this browser", async () => {
        if (confirm(`Remove @${handle} from this browser? Without your recovery file there's no way back in.`)) { await store.delete(KEYS.deliverer(handle)); ctx.refresh(); }
      }, { class: "plain" }),
    ];
  }
  await d.ensureSlots();
  const [profile, inbox] = await Promise.all([api.profile(handle), d.inbox()]);
  const link = `${location.origin}${location.pathname}#/@${handle}`;
  if (inbox.some((i) => i.request.state === "DELIVERING")) {
    const t = setTimeout(ctx.refresh, 3000);
    ctx.cleanup(() => clearTimeout(t));
  }

  return [
    h("section", { class: "wide" },
      h("div", { class: "who" }, avatar(handle), h("p", { class: "eyebrow" }, `@${handle}`)),
      h("h1", null, inbox.length ? [plural(inbox.length, "request"), " ", h("em", null, "waiting on you.")] : ["All ", h("em", null, "caught up.")]),
      h("div", { class: "row" }, h("a", { class: "mono small wrap", href: `#/@${handle}` }, link.replace(/^https?:\/\//, "")), copyButton(link, "Copy your link"), qrButton({ link, title: `@${handle}`, text: "" })),
      connection() ? payReady(ctx.cleanup, (k) => d.nameWallet(k)) : payoutNode() ? null : h("p", { class: "note" }, h("span", null, "Connect your wallet before you deliver, so there's somewhere to pay you. The button is at the top.")),
    ),
    h("div", { class: "cgrid" }, h("div", { class: "col2" },
    ...inbox.map((item) => inboxItem(d, item, ctx)),
    inbox.length ? null : h("div", { class: "card pad stack" }, h("div", { class: "mini shelfart" }, cardPicture("exchange", { who: "loop", names: [handle, "ama", "juno"] }, 340, 170)), h("h2", null, "Nothing waiting"), h("p", { class: "muted" }, "Share your link. Requests show up here with the money already set aside.")),
    await onCall(d, ctx)), h("div", { class: "col2" },
    sheet("white",
      h("div", { class: "sheethead" }, h("span", null, "Your offers"), h("span", null, profile.displayName)),
      profile.offers.length ? h("ul", { class: "list" }, profile.offers.map((o) => h("li", null,
        h("div", { class: "head" }, h("span", null, o.title), h("span", { class: "price" }, o.goal ? `${ckb(o.goal)} goal` : ckb(o.price))),
        h("span", { class: "tag" }, o.goal ? `For a group, ${ckb(o.price)} or more each. Delivered within ${span(o.delivery_window)} of reaching the goal` : `Delivered within ${span(o.delivery_window)}`),
      ))) : h("p", null, "Add your first offer so people have something to ask for."),
      offerForm(d, ctx, !profile.offers.length),
    ),
    backup(handle))),
  ].filter(Boolean) as Node[];
};

const BACKUP_NOTE = "handover.backup.";
/** A backup request carries no note: keep the card it was taken for, to show while making it. */
export function rememberBackup(requestId: number, circle: string, brief: { card?: string | null; prompt?: string | null }) {
  localStorage.setItem(BACKUP_NOTE + requestId, JSON.stringify({ circle, ...brief }));
}
function backupNote(requestId: number): string {
  try {
    const b = JSON.parse(localStorage.getItem(BACKUP_NOTE + requestId) ?? "") as { circle: string; card?: string | null; prompt?: string | null };
    const brief = b.prompt?.trim() ? `The prompt: ${b.prompt.trim()}` : b.card?.trim() ? `Their card: ${b.card.trim()}` : "Their card is blank: surprise them.";
    return `A missing piece for ${b.circle}. ${brief}`;
  } catch {
    return "A missing piece for a circle. It opens with everything else.";
  }
}

function inboxItem(d: Deliverer, { request: r, text: sealedText, error, backup, gift }: InboxItem, ctx: Ctx) {
  const text = backup ? backupNote(r.id)
    : gift ? (sealedText != null
      ? `A gift a circle chipped in for. Their note: ${sealedText}`
      : "A gift a circle chipped in for. Their note couldn't be opened on this device, so make what your offer says.")
    : sealedText;
  if (r.state === "DELIVERING")
    return sheet("pink", h("div", { class: "sheethead" }, h("span", null, `No. ${String(r.id).padStart(5, "0")}`), h("span", null, "Your copy")),
      text ? h("p", { class: "quote" }, text) : null, h("span", { class: "stamp quiet" }, "Payment arriving…"));

  const words = h("textarea", { placeholder: "Write your delivery here, or attach a file below" }) as HTMLTextAreaElement;
  const file = h("input", { type: "file" }) as HTMLInputElement;
  const teaser = h("input", { placeholder: "A line the buyer sees first", maxLength: 500 }) as HTMLInputElement;
  const blur = h("input", { type: "checkbox", checked: true }) as HTMLInputElement;
  const blurRow = h("label", { class: "check", hidden: true }, blur, "Add a small blurred peek of the image");
  file.addEventListener("change", () => { blurRow.hidden = !(file.files?.[0] && isImage(file.files[0].type)); });
  const err = h("p", { class: "err" });

  async function deliver() {
    const f = file.files?.[0];
    if (!f && !words.value.trim()) throw new Error("Write something or attach a file first.");
    const data = f
      ? pack({ name: f.name, mime: f.type || "application/octet-stream", data: new Uint8Array(await f.arrayBuffer()) })
      : pack({ name: TEXT_DELIVERY, mime: "text/plain", data: te.encode(words.value) });
    // Everything owed counts, not just this piece: without room the payment fails and the buyer is refunded.
    if (connection() && BigInt((await d.nameWallet(await walletPubkey())).short) > 0n)
      throw new Error("Your wallet doesn't have room for this payment yet. Get it ready at the top of this page, then deliver.");
    let preview;
    if (teaser.value.trim()) preview = { mime: "text/plain", data: te.encode(teaser.value.trim()) };
    else if (f && isImage(f.type) && blur.checked) preview = { mime: "image/jpeg", data: await blurred(f) };
    await d.deliver(r.id, { data, preview });
    ctx.refresh();
  }

  return sheet("pink",
    h("div", { class: "sheethead" }, h("span", null, `No. ${String(r.id).padStart(5, "0")}`), h("span", null, `Due in ${left(r.deliveryDeadline, Date.now())}`)),
    text != null ? h("p", { class: "quote" }, text) : h("p", { class: "err" }, `This request couldn't be read: ${error}`),
    h("div", { class: "amount" }, ckb(r.kind === "pooled" ? r.pledged : r.payoutAmount)),
    h("p", { class: "note" }, r.kind === "pooled"
      ? "Chipped in so far. It's yours the moment you deliver, less the 10% fee."
      : "Already set aside for you. It's yours the moment you deliver."),
    h("details", null,
      h("summary", null, "Deliver it"),
      h("div", { class: "col" },
        words,
        h("label", null, "Or attach a file (up to 9 MB)", file),
        h("label", null, "A first peek (optional)", teaser),
        blurRow,
        h("p", { class: "note" }, "Only the buyer can open your work. The peek may appear publicly with their review."),
        h("div", { class: "row" },
          action("Deliver and get paid", deliver, { errEl: err }),
          action("Decline", async () => { if (confirm("Decline this request? The buyer gets their money back.")) { await d.decline(r.id); ctx.refresh(); } }, { class: "plain", errEl: err }),
        ),
        err,
      ),
    ),
  );
}

/** A small, blurred JPEG of an image, for the public preview. */
async function blurred(f: File): Promise<Uint8Array> {
  const bmp = await createImageBitmap(f);
  const scale = Math.min(1, 320 / Math.max(bmp.width, bmp.height));
  const c = h("canvas", { width: Math.round(bmp.width * scale), height: Math.round(bmp.height * scale) }) as HTMLCanvasElement;
  const g = c.getContext("2d")!;
  g.filter = "blur(7px)";
  g.drawImage(bmp, 0, 0, c.width, c.height);
  for (const q of [0.6, 0.4, 0.25]) {
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", q));
    if (blob && blob.size <= MAX_PREVIEW) return new Uint8Array(await blob.arrayBuffer());
  }
  throw new Error("Couldn't make a small enough peek. Write a line instead.");
}

function offerForm(d: Deliverer, ctx: Ctx, open = false) {
  const title = h("input", { required: true, maxLength: 120, placeholder: "A birthday video, made for you" }) as HTMLInputElement;
  const about = h("input", { maxLength: 400, placeholder: "What they get (optional)" }) as HTMLInputElement;
  const price = h("input", { required: true, inputMode: "decimal", placeholder: "120" }) as HTMLInputElement;
  const n = h("input", { required: true, type: "number", min: "1", max: "216", value: "3" }) as HTMLInputElement;
  const unit = h("select", null, h("option", { value: "86400" }, "days"), h("option", { value: "3600" }, "hours")) as HTMLSelectElement;
  // A group offer: several people chip in, and it's made once the goal is reached (a circle's chip in uses these).
  const goal = h("input", { inputMode: "decimal", placeholder: "60" }) as HTMLInputElement;
  const goalRow = h("label", { hidden: true }, "Goal in CKB: it's made once this much is in", goal);
  const priceLabel = h("span", null, "Price in CKB");
  const windowNote = h("span", null, "when the buyer pays");
  const group = h("input", { type: "checkbox", onchange: () => {
    goalRow.hidden = !group.checked;
    goal.required = group.checked;
    windowNote.textContent = group.checked ? "when the goal is reached" : "when the buyer pays";
    priceLabel.textContent = group.checked ? "Smallest share in CKB" : "Price in CKB";
  } }) as HTMLInputElement;
  const err = h("p", { class: "err" });
  const submit = async (e: Event) => {
    e.preventDefault();
    err.textContent = "";
    try {
      await d.createOffer({
        title: title.value.trim(), description: about.value.trim() || undefined, priceShannons: parseCkb(price.value), deliveryWindowSec: Number(n.value) * Number(unit.value),
        ...(group.checked ? { goalShannons: parseCkb(goal.value) } : {}),
      });
      ctx.refresh();
    } catch (e2) {
      err.textContent = message(e2);
    }
  };
  return h("details", { open },
    h("summary", null, "Add an offer"),
    h("form", { onsubmit: submit },
      h("label", null, "What you'll deliver", title),
      h("label", null, "Details", about),
      h("label", { class: "check" }, group, "For a group: several people chip in"),
      h("div", { class: "pair" }, h("label", null, priceLabel, price), h("label", null, "Delivered within", h("div", { class: "pair" }, n, unit))),
      goalRow,
      h("p", { class: "note" }, h("span", null, "Up to 9 days, counted from ", windowNote, ". Handover keeps 10% of each payment.")),
      h("button", { class: "btn" }, "Add offer"), err,
    ),
  );
}

function backup(handle: string) {
  const err = h("p", { class: "err" });
  return h("section", null,
    h("h2", null, "Recovery file"),
    h("p", { class: "note" }, "Your account lives in this browser, with no password to reset. This file is the only way back in on another device, so keep it somewhere safe and private."),
    action("Save recovery file", async () => {
      const s = await store.get<DelivererSecrets>(KEYS.deliverer(handle));
      download(`handover-${handle}-recovery.json`, "application/json", te.encode(JSON.stringify(s, null, 2)));
    }, { class: "plain", errEl: err }),
    err,
  );
}

function setup(ctx: Ctx): Node[] {
  const handle = h("input", { required: true, pattern: "[a-z0-9_]{2,32}", placeholder: "sample_maker", autocapitalize: "none", spellcheck: false }) as HTMLInputElement;
  const name = h("input", { required: true, maxLength: 60, placeholder: "Sample Maker" }) as HTMLInputElement;
  const err = h("p", { class: "err" });
  const go = h("button", { class: "btn" }, "Create my page") as HTMLButtonElement;
  const create = async (e: Event) => {
    e.preventDefault();
    go.disabled = true;
    err.textContent = "";
    try {
      await Deliverer.create(api, store, invoicer(), { handle: handle.value.trim(), displayName: name.value.trim() }, { currency: CURRENCY });
      ctx.refresh();
    } catch (e2) {
      err.textContent = message(e2);
      go.disabled = false;
    }
  };
  const file = h("input", { type: "file", accept: "application/json,.json" }) as HTMLInputElement;
  const rerr = h("p", { class: "err" });
  file.addEventListener("change", async () => {
    try {
      const s = JSON.parse(await file.files![0].text()) as DelivererSecrets;
      if (!s?.handle || !s.seed || !s.x25519?.publicKey || !s.ed25519?.publicKey) throw new Error("That isn't a Handover recovery file.");
      const p = await api.profile(s.handle);
      if (p.signingPublicKey !== s.ed25519.publicKey) throw new Error(`This file doesn't match @${s.handle}.`);
      await store.set(KEYS.deliverer(s.handle), s);
      ctx.refresh();
    } catch (e) {
      rerr.textContent = message(e);
    }
  });
  return [h("div", { class: "cgrid welcome" },
    h("section", null,
      h("h1", null, "Get paid the moment ", h("em", null, "you deliver.")),
      h("p", { class: "lede" }, "Set a price and a deadline. The buyer's money is set aside before you start, and handing over the work is what releases it to you. No chasing, no working on trust."),
      h("div", { class: "mini shelfart" }, cardPicture("exchange", { who: "loop", names: ["ama", "juno", "mika", "kofi"] }, 420, 200)),
    ),
    sheet("pink",
      h("div", { class: "sheethead" }, h("span", null, "Your page"), h("span", null, "Takes a minute")),
      h("form", { onsubmit: create },
        h("label", null, "Pick a handle (a-z, 0-9, _)", handle),
        h("label", null, "Your name, as buyers see it", name),
        go, err,
        h("p", { class: "note" }, "No password. You'll save a recovery file right after."),
      ),
      h("details", null, h("summary", null, "Already have a page? Restore it"), h("div", { class: "col" }, h("label", null, "Your recovery file", file), rerr)),
    )),
  ];
}

/** Circles whose host put you on call: missing pieces you can make, paid from the missed promise on delivery. */
async function onCall(d: Deliverer, ctx: Ctx) {
  let circles;
  try { circles = await onCallCards(api, d); } catch { return null; }
  const open = circles.flatMap((c) => c.waiting.filter((w) => w.open && !w.unpaid).map((w) => ({ c, w })));
  if (!circles.length) return null;
  const err = h("p", { class: "err", role: "alert" });
  return sheet("white",
    h("div", { class: "sheethead" }, h("span", null, "On call for circles"), h("span", null, plural(circles.length, "circle"))),
    open.length ? h("ul", { class: "list" }, open.map(({ c, w }) => h("li", null,
      h("div", { class: "head" }, h("span", null, c.name), h("span", { class: "price" }, ckb(w.amount))),
      h("p", { style: "white-space:pre-wrap" }, w.card?.trim() || "Their card is blank."),
      h("span", { class: "tag" }, `Opens ${dayTime(c.opensAt)}. Paid on delivery.`),
      action("Make it", async () => {
        const t = await takeBackupOnCall(api, d, c.cid, w.id, now());
        rememberBackup(t.requestId, c.name, { card: w.card });
        ctx.refresh();
      }, { errEl: err }),
    ))) : h("p", null, "Nothing's missing. If a piece doesn't arrive, it shows up here."),
    err,
  );
}
