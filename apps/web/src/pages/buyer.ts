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

