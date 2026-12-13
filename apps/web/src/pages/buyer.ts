// The buyer's pages: find someone, ask, pay, receive, review. Every check on what the hub
// sends happens in packages/client; these pages show the outcome in plain words and keep
// the payment plumbing out of sight.
import { ApiError, Buyer, FINAL_STATES, type Receipt, type RequestView, VerificationError, verifiedReviews, verifyReceipt } from "../../../../packages/client/src/index.ts";
import { action, avatar, ckb, copyButton, download, h, icon, left, lines, message, plural, sheet, short, show, span, stars, track, when } from "../dom.ts";
import { api, appAddress, payer, store, payNode } from "../env.ts";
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
  const connected = !!payNode();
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

export const request: Page = async ([idText], ctx) => {
  const id = Number(idText);
  const b = buyer();
  let s;
  try {
    s = await b.secrets(id);
  } catch {
    return [h("section", null,
      h("h1", null, "Made on another device."),
      h("p", { class: "lede" }, "This request can only be opened in the browser it was made in."),
      h("a", { class: "btn", href: `#/receipt/${id}` }, "Look for its receipt"),
    )];
  }
  const title = h("h1");
  const body = h("div", { class: "col" });
  let drawn = "";
  let stop = false;
  ctx.cleanup(() => (stop = true));

  async function draw(v: RequestView) {
    const key = `${v.state}/${v.pledgeState}`;
    if (key === drawn) return;
    drawn = key;
    const [head, parts] = await (v.state === "AWAITING_PAYMENT" ? awaiting(v) : v.state === "DELIVERED" ? delivered(v) : other(v));
    if (stop) return;
    title.replaceChildren(...head);
    body.replaceChildren(...parts);
  }

  type View = [(Node | string)[], Node[]];
  const tidy = (n: (Node | null | false)[]) => n.filter(Boolean) as Node[];

  function awaiting(v: RequestView): View {
    const err = h("p", { class: "err" });
    const said = h("p", { class: "note", role: "status" });
    const connected = !!payNode();
    const code = [
      h("div", { class: "code", tabIndex: 0 }, v.invoice),
      h("div", { class: "row" }, copyButton(v.invoice!, "Copy payment code"), v.invoiceExpiresAt ? h("span", { class: "tag" }, `Good for ${left(v.invoiceExpiresAt)}`) : null),
    ];
    return [["One step left: ", h("em", null, "set the money aside.")], tidy([
      track(1),
      h("p", null, "It's held for you, not spent. It only moves when your delivery arrives, and comes straight back if it doesn't."),
      connected ? action(`Set aside ${ckb(v.amount)}`, async () => { await b.pay(v.invoice!); said.textContent = "On its way…"; }, { errEl: err }) : null,
      connected
        ? h("details", null, h("summary", null, "Pay from a different wallet"), h("div", { class: "col" }, code))
        : h("div", { class: "col" }, h("p", { class: "note" }, "Paste this code into your wallet app to pay. This page moves on by itself."), code),
      said, err,
    ])];
  }

  async function other(v: RequestView): Promise<View> {
    if (v.state === "OPEN")
      return [["Reserved. ", h("em", null, `Over to @${s!.handle}.`)], [
        track(2),
        h("p", null, "Nothing more to do. Your delivery will appear right here."),
        lines([["Due by", when(v.deliveryDeadline)], ["Time left", left(v.deliveryDeadline, Date.now())], ["If it's late", "money comes back by itself"]]),
      ]];
    if (v.state === "DELIVERING") {
      const pre = await b.preview(id).catch(() => null);
      return [["It's ", h("em", null, "arriving…")], tidy([
        track(2),
        h("p", null, "Your delivery is here and the payment is going through. A few seconds."),
        pre ? h("div", { class: "preview" }, h("span", { class: "tag" }, "A first peek"), show(pre.mime, pre.data, ctx.cleanup)) : null,
      ])];
    }
    if (v.state === "RELEASED")
      return [["Released. ", h("em", null, "You paid nothing.")], [
        track(2, "Released"),
        h("p", null, `${RELEASED[v.releaseReason ?? ""] ?? "The request ended without a delivery."} Your money is back with you.`),
        h("a", { class: "btn plain", href: `#/@${s!.handle}` }, `Back to @${s!.handle}`),
      ]];
    return [["This one ", h("em", null, "timed out.")], [
      track(1, "Closed"),
      h("p", null, "No payment arrived in time, so the request was closed. Nothing was charged."),
      h("a", { class: "btn", href: `#/@${s!.handle}` }, "Ask again"),
    ]];
  }

  async function delivered(v: RequestView): Promise<View> {
    let opened;
    try {
      opened = await b.open(id);
    } catch (e) {
      const bad = e instanceof VerificationError;
      return [[bad ? "Something's off." : "Couldn't open it."], tidy([
        bad ? h("p", null, `What arrived isn't what @${s!.handle} sent, so it wasn't opened. Try again in a moment.`) : null,
        h("p", { class: "err" }, message(e)),
      ])];
    }
    const work = unpack(opened.data);
    const receipt = await b.receipt(id);
    return [["It's here. ", h("em", null, "Delivered and paid.")], [
      track(3),
      h("span", { class: "stamp" }, "Delivered + paid"),
      show(work.mime, work.data, ctx.cleanup) ?? h("p", null, `A file: ${work.name}`),
      h("div", { class: "row" },
        action(`Save ${work.name}`, () => download(work.name, work.mime, work.data), { class: "plain" }),
        h("a", { class: "btn plain", href: `#/receipt/${id}` }, "See receipt"),
      ),
      h("p", { class: "note" }, `✓ Exactly what @${s!.handle} sent, and only you can open it.`),
      h("hr", { class: "cut" }),
      receipt.review ? reviewed(receipt) : reviewForm(opened.preview, v),
    ]];
  }

  function reviewed(r: Receipt) {
    return h("div", { class: "col" }, h("h2", null, "Your review"),
      h("span", { class: "stars" }, stars(r.review!.rating)), r.review!.text ? h("p", { class: "quote" }, r.review!.text) : null);
  }

  function reviewForm(preview: { mime: string; data: Uint8Array } | null, v: RequestView) {
    let rating = 0;
    const rate = h("div", { class: "rate", role: "radiogroup", "aria-label": "Rating" }, [1, 2, 3, 4, 5].map((n) =>
      h("button", { type: "button", role: "radio", "aria-label": `${n} of 5`, onclick: () => { rating = n; paint(); } }, "★")));
    const paint = () => [...rate.children].forEach((c, i) => { c.classList.toggle("on", i < rating); c.setAttribute("aria-checked", String(i + 1 === rating)); });
    paint();
    const text = h("textarea", { placeholder: "A line or two for the next person", "aria-label": "Your review", maxLength: 1500, style: "min-height:4.5rem" }) as HTMLTextAreaElement;
    const share = h("input", { type: "checkbox" }) as HTMLInputElement;
    const err = h("p", { class: "err" });
    return h("div", { class: "col" },
      h("h2", null, "How was it?"),
      rate, text,
      preview ? h("label", { class: "check" }, share, "Show the peek with my review") : null,
      action("Post review", async () => {
        if (!rating) throw new Error("Pick a star rating first.");
        await b.review(id, { rating, text: text.value.trim(), showPreview: share.checked });
        drawn = "";
        await draw(v);
      }, { errEl: err }),
      err,
      h("p", { class: "note" }, "Marked as a verified purchase. Your name isn't shown."),
    );
  }

  async function poll() {
    while (!stop) {
      try {
        const v = await b.status(id);
        await draw(v);
        if (FINAL_STATES.has(v.state)) return;
      } catch (e) {
        console.error(e);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  const first = await b.status(id);
  await draw(first);
  if (!FINAL_STATES.has(first.state)) poll();

  return [
    h("section", null, h("p", { class: "eyebrow" }, h("a", { href: `#/@${s.handle}` }, `@${s.handle}`), ` · ${when(s.createdAt)}`), title),
    sheet("canary",
      h("div", { class: "sheethead" }, h("span", null, no(id)), h("span", null, "Buyer's copy")),
      s.text ? h("p", { class: "quote" }, s.text) : null,
      h("div", { class: "amount" }, ckb(first.amount)),
      body,
    ),
  ];
};

export const receipt: Page = async ([idText]) => {
  const id = Number(idText);
  let r: Receipt;
  try {
    r = await api.receipt(id);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 409 || e.status === 404))
      return [h("section", null, h("h1", null, "No receipt yet."), h("p", { class: "lede" }, "Receipts appear once a request has been delivered and paid."))];
    throw e;
  }
  const check = await verifyReceipt(r);
  const page = await api.profile(r.deliverer.handle).catch(() => null);
  const ok = check.ok && page?.signingPublicKey === r.deliverer.signingPublicKey;
  const link = `${location.origin}${location.pathname}#/receipt/${id}`;
  return [
    sheet("white",
      h("div", { class: "sheethead" }, h("span", null, `Receipt ${no(id)}`), h("span", null, "Original")),
      h("h1", null, ok ? "Delivered and paid" : "This receipt doesn't check out"),
      h("div", { class: "amount" }, ckb(r.amount)),
      ok ? h("span", { class: "stamp" }, "Verified") : h("span", { class: "stamp quiet" }, "Not verified"),
      lines([
        ["Delivered by", h("a", { href: `#/@${r.deliverer.handle}` }, `@${r.deliverer.handle}`)],
        ["When", when(r.deliveredAt)],
        ["Paid in full", ok ? "yes" : "can't confirm"],
      ]),
      r.review ? h("div", { class: "col" }, h("span", { class: "stars" }, stars(r.review.rating)), r.review.text ? h("p", { class: "quote" }, r.review.text) : null,
        h("span", { class: "tag ok" }, "From the person who paid for this")) : null,
      h("p", { class: "note" }, ok
        ? "Checked just now by your own browser. It doesn't rely on Handover's word."
        : "Your browser checked this receipt and it doesn't add up. Don't rely on it."),
      h("details", null, h("summary", null, "Technical details"),
        lines([
          ["Payment", h("span", { title: r.paymentHash }, short(r.paymentHash))],
          ["Proof", h("span", { title: r.preimage }, short(r.preimage))],
          ["Signed by", h("span", { title: r.deliverer.signingPublicKey }, short(r.deliverer.signingPublicKey))],
          ["Result", check.ok ? (ok ? "all checks pass" : "signer isn't this page's owner") : check.reason],
        ])),
    ),
    h("div", { class: "row" },
      copyButton(link, "Copy link"),
      action("Save a copy", () => download(`handover-receipt-${id}.json`, "application/json", new TextEncoder().encode(JSON.stringify(r, null, 2))), { class: "plain slim" }),
    ),
  ];
};
