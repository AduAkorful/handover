// The buyer's pages: find someone, ask, pay, receive, review. Every check on what the hub
// sends happens in packages/client; these pages show the outcome in plain words and keep
// the payment plumbing out of sight.
import { ApiError, Buyer, FINAL_STATES, type Receipt, type RequestView, VerificationError, verifiedReviews, verifyReceipt } from "../../../../packages/client/src/index.ts";
import { action, avatar, ckb, copyButton, download, h, icon, left, lines, message, plural, sheet, short, show, span, stars, track, when } from "../dom.ts";
import { api, now, payer, store, wallet } from "../env.ts";
import { unpack } from "../envelope.ts";
import type { Page } from "../main.ts";

const buyer = () => new Buyer(api, store, payer());
const no = (id: number) => `No. ${String(id).padStart(5, "0")}`;

export const home: Page = async (_, ctx) => {
  const input = h("input", { placeholder: "their handle", "aria-label": "Their handle", autocapitalize: "none", autocomplete: "off", spellcheck: false, required: true }) as HTMLInputElement;
  const go = (e: Event) => {
    e.preventDefault();
    location.hash = `#/@${input.value.trim().replace(/^@/, "").toLowerCase()}`;
  };

  // The ticket plays the whole story on a loop: asked, reserved, delivered and paid.
  const slot = h("div", { class: "col" });
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let step = still ? 3 : 1;
  const paint = () => slot.replaceChildren(
    track(step),
    step >= 3 ? h("span", { class: "stamp" }, "Delivered + paid") : h("span", { class: "stamp quiet" }, step === 1 ? "Waiting for payment" : "Reserved, not spent"),
  );
  paint();
  if (!still) {
    const t = setInterval(() => { step = step >= 3 ? 1 : step + 1; paint(); }, 2200);
    ctx.cleanup(() => clearInterval(t));
  }

  return [
    h("div", { class: "hero" },
      h("div", { class: "col" },
        h("h1", null, "Pay when it's ", h("em", null, "delivered.")),
        h("p", { class: "lede" }, "Ask someone for a piece of work. Your money is set aside when you ask and only moves at the moment the work lands with you. Nothing arrives? Nothing is paid."),
        h("form", { class: "finder", onsubmit: go }, input, h("button", { class: "btn", style: "width:auto" }, "Find them")),
        h("p", { class: "note" }, "Do work for others? ", h("a", { href: "#/studio" }, "Get paid the moment you deliver"), "."),
      ),
      sheet("canary",
        h("div", { class: "sheethead" }, h("span", null, "Example request"), h("span", null, "Buyer's copy")),
        h("p", { class: "quote" }, "A birthday video for my sister"),
        h("div", { class: "amount" }, "120 CKB"),
        slot,
        h("p", { class: "note" }, "Every delivery leaves a receipt anyone can check."),
      ),
    ),
  ];
};

export const profile: Page = async ([handle], ctx) => {
  let p, rev;
  try {
    [p, rev] = await Promise.all([api.profile(handle), verifiedReviews(api, handle)]);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404)
      return [h("section", null, h("h1", null, "No one here."), h("p", { class: "lede" }, `There's no page at @${handle}. Check the spelling, or `, h("a", { href: "#/" }, "look again"), "."))];
    throw e;
  }
  const closed = p.freeSlots === 0;
  return [h("div", { class: "cgrid maker" },
    h("section", null,
      h("div", { class: "who" }, avatar(p.handle), h("p", { class: "eyebrow" }, `@${p.handle}`)),
      h("h1", null, p.displayName),
      h("p", { class: "lede" }, rev.verifiedCount
        ? `${stars(Math.round(rev.verifiedAverage!))} ${rev.verifiedAverage} from ${plural(rev.verifiedCount, "verified review")}`
        : "New here. No reviews yet."),
      h("ul", { class: "points" },
        h("li", null, icon("coin"), h("span", null, "Your money is set aside when you ask, and moves only when the work lands with you.")),
        h("li", null, icon("back"), h("span", null, "Nothing arrives in time? It comes back by itself.")),
        h("li", null, icon("lock"), h("span", null, "Only you can open what they deliver."))),
    ),
    h("div", { class: "col2" },
    p.offers.length
      ? sheet("white",
          h("div", { class: "sheethead" }, h("span", null, "On offer"), h("span", null, closed ? "Fully booked" : "Pay on delivery")),
          h("ul", { class: "list" }, p.offers.map((o) => h("li", null,
            h("div", { class: "head" }, h("span", null, o.title), h("span", { class: "price" }, o.goal ? `${ckb(o.goal)} goal` : ckb(o.price))),
            o.description ? h("p", null, o.description) : null,
            h("span", { class: "tag" }, o.goal ? `For a group, ${ckb(o.price)} or more each. Delivered within ${span(o.delivery_window)} of reaching the goal, or nobody pays` : `Delivered within ${span(o.delivery_window)}, or you pay nothing`),
            closed ? null : o.pooled ? h("p", { class: "note" }, "To ask for this, start letters for someone and turn on chip in.") : h("a", { class: "btn", href: `#/@${p.handle}/ask/${o.id}` }, "Ask for this"),
          ))),
        )
      : h("p", { class: "lede" }, "Nothing on offer yet."),
    rev.reviews.length ? sheet("white",
      h("div", { class: "sheethead" }, h("span", null, "Reviews"), h("span", null, "From paid deliveries only")),
      h("ul", { class: "list" }, rev.reviews.map(({ receipt, preview, check }) => h("li", null,
        h("span", { class: "stars", "aria-label": `${receipt.review!.rating} of 5` }, stars(receipt.review!.rating)),
        receipt.review!.text ? h("p", { class: "quote" }, receipt.review!.text) : null,
        preview ? h("div", { class: "preview" }, h("span", { class: "tag" }, "A peek at what was delivered"), show(preview.mime, preview.data, ctx.cleanup)) : null,
        check.ok
          ? h("a", { class: "tag ok", href: `#/receipt/${receipt.requestId}` }, `Verified purchase · ${when(receipt.deliveredAt)} · see receipt`)
          : h("span", { class: "tag bad" }, "This review couldn't be verified"),
      ))),
    ) : null)),
  ];
};

export const ask: Page = async ([handle, offerId]) => {
  const p = await api.profile(handle);
  const offer = p.offers.find((o) => o.id === Number(offerId));
  if (!offer) throw new Error(`@${handle} doesn't have that offer any more.`);
  const connected = !!wallet().payRpc;
  const text = h("textarea", { required: true, maxLength: 4000, placeholder: "Who it's for, what you'd like, anything they should know" }) as HTMLTextAreaElement;
  const err = h("p", { class: "err" });
  const send = h("button", { class: "btn" }, connected ? `Ask and set aside ${ckb(offer.price)}` : "Continue to payment") as HTMLButtonElement;
  const submit = async (e: Event) => {
    e.preventDefault();
    send.disabled = true;
    err.textContent = "";
    try {
      const b = buyer();
      const r = await b.ask({ handle, offerId: offer.id, text: text.value.trim() });
      // With a connected wallet, asking and paying are one tap. If paying fails, the request page offers it again.
      if (connected) await b.pay(r.invoice).catch((e2) => console.error(e2));
      location.hash = `#/r/${r.requestId}`;
    } catch (e2) {
      err.textContent = message(e2);
      send.disabled = false;
    }
  };
  return [
    h("section", null, h("p", { class: "eyebrow" }, h("a", { href: `#/@${handle}` }, `← ${p.displayName}`)), h("h1", null, offer.title)),
    sheet("canary",
      h("div", { class: "sheethead" }, h("span", null, "Your request"), h("span", null, "Buyer's copy")),
      h("div", { class: "amount" }, ckb(offer.price)),
      lines([["Delivered within", span(offer.delivery_window)], ["If it doesn't arrive", "you pay nothing"]]),
      h("form", { onsubmit: submit },
        h("label", null, "What would you like?", text),
        h("p", { class: "note" }, `Private: only ${p.displayName} can read this.`),
        send, err,
      ),
    ),
  ];
};

export const requests: Page = async () => {
  const mine = await buyer().myRequests();
  const rows = await Promise.all(mine.map(async (s) => ({ s, v: await api.request(s.requestId).catch(() => null) })));
  return [
    h("section", null, h("h1", null, "Your requests")),
    rows.length ? sheet("canary",
      h("div", { class: "sheethead" }, h("span", null, plural(rows.length, "request")), h("span", null, "On this device")),
      h("ul", { class: "list" }, rows.map(({ s, v }) => h("li", null,
        h("div", { class: "head" }, h("a", { href: `#/r/${s.requestId}` }, s.text ? clip(s.text) : `Request ${s.requestId}`)),
        h("span", { class: "tag" }, `${v ? WORD[v.state] : "Unknown"} · @${s.handle} · ${when(s.createdAt)}`),
      ))),
    ) : h("p", { class: "lede" }, "Nothing yet. ", h("a", { href: "#/" }, "Find someone"), " and ask them for something."),
  ];
};

const clip = (s: string, n = 70) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const WORD: Record<string, string> = {
  AWAITING_PAYMENT: "Waiting for payment", OPEN: "Reserved", DELIVERING: "Arriving", DELIVERED: "Delivered and paid", RELEASED: "Released, nothing paid", ABANDONED: "Not paid",
};
const RELEASED: Record<string, string> = {
  declined: "They couldn't take this one on.",
  deadline: "It wasn't delivered in time.",
  hold_expiry: "It wasn't delivered in time.",
  node_cancelled: "The payment was cancelled.",
  payout_failed: "The delivery couldn't be completed.",
};

