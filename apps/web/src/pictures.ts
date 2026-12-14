// Your picture in circles: chosen once, kept on this device, and sent to each circle sealed under
// that circle's key (circles.ts). And other people's, opened here and checked before they're shown.
import { PICTURE_BYTES } from "../../../packages/crypto/src/circles.ts";
import type { CircleView, Member } from "../../../packages/client/src/index.ts";
import { avatar, h, icon, message, toast } from "./dom.ts";

/** Saved as a square this wide: sharp at the size it's drawn, and small to send. */
const SIDE = 192;
/** Wider than any picture this app makes. A small file can claim to be enormous and use up a phone's memory. */
const MOST_SIDE = 1024;
const QUALITIES = [.86, .76, .64, .5, .35];

// ---------- yours ----------

const KEY = "handover.picture";
/** `at` tells one choice from the next. No `jpeg`: it was taken down. */
interface Mine { at: number; jpeg: string | null }
/** Null if this person never chose one here, so nothing they set on another device is touched. */
export const myPicture = (): Mine | null => JSON.parse(localStorage.getItem(KEY) ?? "null");
function keep(jpeg: string | null) {
  localStorage.setItem(KEY, JSON.stringify({ at: Date.now(), jpeg } satisfies Mine));
  changed();
}
/** Yours, to draw from. */
export const myFace = () => { const j = myPicture()?.jpeg; return j ? `data:image/jpeg;base64,${j}` : null; };
export const pictureBytes = (m: Mine) => (m.jpeg == null ? null : Uint8Array.from(atob(m.jpeg), (c) => c.charCodeAt(0)));

/** Cuts the middle square out of a picture and draws it small. Redrawing it also leaves behind where and when it was taken. */
async function shrink(file: Blob): Promise<string> {
  const img = await createImageBitmap(file).catch(() => { throw new Error("That picture can't be opened here. Try a JPG or PNG."); });
  const side = Math.min(img.width, img.height);
  const c = document.createElement("canvas");
  c.width = c.height = SIDE;
  const g = c.getContext("2d")!;
  g.fillStyle = "#fff"; // a see-through picture would come out black
  g.fillRect(0, 0, SIDE, SIDE);
  g.imageSmoothingQuality = "high";
  g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, SIDE, SIDE);
  img.close();
  for (const q of QUALITIES) {
    const jpeg = c.toDataURL("image/jpeg", q).split(",")[1];
    if (jpeg.length * .75 < PICTURE_BYTES - 1) return jpeg;
  }
  throw new Error("That picture couldn't be made small enough. Try another one.");
}

/** The control that adds, changes or removes your picture. `after` runs once it's kept. */
export function picturePicker(name: () => string, after: () => void) {
  const err = h("p", { class: "err", role: "alert" });
  const file = h("input", { type: "file", accept: "image/*", class: "sr", tabIndex: -1, "aria-hidden": "true" }) as HTMLInputElement;
  const face = h("span", { class: "face" }), row = h("div", { class: "row" });
  const box = h("div", { class: "picker" }, face, h("div", null, row, err, file));
  const set = (jpeg: string | null, said: string) => { keep(jpeg); paint(); toast(said); after(); };
  const paint = () => {
    const mine = myFace(), has = mine != null;
    face.replaceChildren(has ? avatar(name() || "?", false, mine) : h("span", { class: "av none" }, icon("camera")));
    row.replaceChildren(
      h("button", { class: "btn alt sm", type: "button", onclick: () => file.click() }, has ? "Change picture" : "Add a picture"),
      ...(has ? [h("button", { class: "btn ghost sm", type: "button", onclick: () => set(null, "Picture removed.") }, "Remove")] : []));
  };
  file.addEventListener("change", async () => {
    const f = file.files?.[0];
    file.value = "";
    if (!f) return;
    err.textContent = "";
    try { set(await shrink(f), "Picture saved."); } catch (e) { err.textContent = message(e); }
  });
  paint();
  return box;
}

// ---------- everyone's ----------

/** How wide and tall a JPEG says it is, or null if it isn't one. */
export function jpegSize(b: Uint8Array): [number, number] | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length && b[i] === 0xff; i += 2 + (b[i + 2] << 8 | b[i + 3])) {
    const kind = b[i + 1];
    if (kind >= 0xc0 && kind <= 0xcf && kind !== 0xc4 && kind !== 0xc8 && kind !== 0xcc) return [b[i + 7] << 8 | b[i + 8], b[i + 5] << 8 | b[i + 6]];
  }
  return null;
}

/** By circle and hash: an address to draw from, or null for one that can't be shown. */
const faces = new Map<string, string | null>();
const loading = new Map<string, Promise<string | null>>();
let changes = 0, tell = () => {};
function changed() { changes++; tell(); }
/** Called when a picture arrives or yours changes, so drawings with people in them can be redrawn. */
export const onFace = (f: () => void) => { tell = f; };
/** Goes up each time. */
export const faceChanges = () => changes;

/** A member's picture: ready, on its way, or null. Only ask where their name is shown. */
export function faceOf(m: Member, x: Pick<CircleView["members"][number], "id" | "ivk" | "picture"> | undefined): string | Promise<string | null> | null {
  if (!x || !m.circleKey) return null;
  if (x.id === m.memberId && myPicture()) return myFace(); // yours shows at once, before it's sent
  if (!x.picture) return null;
  const key = `${m.cid}/${x.picture}`, ready = faces.get(key);
  if (ready !== undefined) return ready;
  let p = loading.get(key);
  if (!p) {
    p = m.picture(x).then((b) => {
      const size = b && jpegSize(b);
      return size && Math.min(...size) > 0 && Math.max(...size) <= MOST_SIDE ? URL.createObjectURL(new Blob([b as Uint8Array<ArrayBuffer>], { type: "image/jpeg" })) : null;
    }).then((url) => { faces.set(key, url); changed(); return url; })
      .catch((e) => { console.error(e); return null; }) // the letter stays, and the next look asks again
      .finally(() => loading.delete(key));
    loading.set(key, p);
  }
  return p;
}
/** The same, for a drawing: what's ready now. */
export function faceNow(m: Member, x: Parameters<typeof faceOf>[1]) {
  const f = faceOf(m, x);
  return typeof f === "string" ? f : undefined;
}
