// Proof you finished a piece on time (§4.9.6): share it from Money, or check one someone sent.
// The proof rides in the part of the address browsers never send to us.
import type { ShowedUpStatement } from "../../../../packages/client/src/index.ts";
import { verifyShowedUp, type ShowedUp } from "../../../../packages/crypto/src/circles.ts";
import { avatar, copyButton, day, dayTime, dialog, download, field, h, icon, lines, message, short } from "../dom.ts";
import { api, appAddress } from "../env.ts";
import type { Page } from "../main.ts";

const te = new TextEncoder(), td = new TextDecoder();
const MAX_PROOF_FILE = 10_000;

const pack = (s: ShowedUpStatement) => btoa(String.fromCharCode(...te.encode(JSON.stringify(s)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unpackProof = (t: string) => readProof(td.decode(Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));

const HEX32 = /^0x[0-9a-f]{64}$/i;
function readProof(text: string): ShowedUpStatement {
  let s: ShowedUpStatement;
  try { s = JSON.parse(text); } catch { throw new Error("That isn't a proof from Handover. Ask for the link or file again."); }
  const ok = s && typeof s === "object" && typeof s.handle === "string" && Number.isSafeInteger(s.sealedAt)
    && [s.ik, s.record, s.hubPublicKey].every((x) => typeof x === "string" && HEX32.test(x)) && typeof s.circleId === "string" && typeof s.signature === "string";
  if (!ok) throw new Error("That isn't a proof from Handover. Ask for the link or file again.");
  return s;
}

/** Share one circle's proof. Says first what it gives away. */
export function shareProof(s: ShowedUpStatement, circle: string) {
  const link = `${appAddress()}#/proof/${pack(s)}`;
  dialog("Share this proof", (close) => [
    h("p", null, `It says ${s.handle} sealed a piece on time on ${day(s.sealedAt)}. Anyone you send it to can check it.`),
    h("div", { class: "warn" }, icon("eye"), h("span", null, `It also tells them you were in ${circle}, and they could look up who else was. Nobody sees it unless you share it.`)),
    h("div", { class: "row" },
      copyButton(link, "Copy link"),
      h("button", { class: "btn plain slim", type: "button", onclick: () => download(`handover-proof-${day(s.sealedAt).replace(/\W+/g, "-").toLowerCase()}.json`, "application/json", te.encode(JSON.stringify(s, null, 2))) }, "Save a copy"),
      h("button", { class: "btn plain slim", type: "button", onclick: close }, "Close")),
  ]);
}

export const proof: Page = async ([packed]) => {
  if (!packed) return picker();
  let s: ShowedUpStatement;
  try { s = unpackProof(packed); } catch { throw new Error("That proof link is damaged. Ask for the whole link again."); }
  return checked(s);
};

function picker(): Node[] {
  const err = h("p", { class: "err", role: "alert" });
  const out = h("div", null);
  const file = h("input", { class: "in", type: "file", accept: "application/json,.json", onchange: async () => {
    err.textContent = ""; out.replaceChildren();
    const f = file.files?.[0];
    if (!f) return;
    try {
      if (f.size > MAX_PROOF_FILE) throw new Error("That isn't a proof from Handover. Ask for the link or file again.");
      out.replaceChildren(...(await checked(readProof(await f.text()))));
    } catch (e) { err.textContent = message(e); }
  } }) as HTMLInputElement;
  return [
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Check a proof"), h("p", null, "Someone sent you a file saying they finished a piece on time? Choose it here. If they sent a link, just open it."))),
    h("div", { class: "card pad stack", style: "max-width:640px" }, field("Proof file", file), err), out,
  ];
}

async function checked(s: ShowedUpStatement): Promise<Node[]> {
  // Without our published key there is nothing to check against, so that's never a pass.
  const { publicKey } = await api.hub();
  const r = publicKey ? await verifyShowedUp(s as ShowedUp, publicKey).catch((e) => ({ ok: false as const, reason: message(e) })) : { ok: false as const, reason: "this server publishes no key" };
  return [h("div", { class: "card pad stack", style: "max-width:640px;margin-top:22px" },
    h("div", { class: "row" }, r.ok ? avatar(s.handle) : icon("lock"), h("h1", { style: "font-size:30px" }, r.ok ? `${s.handle} finished on time` : "This proof doesn't check out")),
    r.ok
      ? h("p", null, `${s.handle} sealed a piece for someone in a circle on ${dayTime(s.sealedAt)}, before sealing closed.`)
      : h("p", null, "It was changed, or it didn't come from here. Don't rely on it."),
    r.ok ? h("p", { class: "small muted" }, "Handover signed this, so it's as good as our word. It covers one piece, and can't say whether they missed others. Ask whoever sent it to confirm it's theirs.") : null,
    h("details", { class: "small" }, h("summary", null, "Advanced"),
      lines([["Circle", h("span", { title: s.circleId }, short(s.circleId))], ["Signed by", h("span", { title: s.hubPublicKey }, short(s.hubPublicKey))], ["Result", r.ok ? "the signature matches this server's key" : r.reason]])))];
}
