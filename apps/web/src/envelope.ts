// What the web app puts inside a sealed deliverable: a small header (file name and type)
// followed by the bytes. Deliverables without the header (other clients) are shown as
// text when they are valid UTF-8, and offered as a download otherwise.
const MAGIC = new TextEncoder().encode("HOV1");

export interface Work { name: string; mime: string; data: Uint8Array }

export function pack(w: Work): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify({ name: w.name, mime: w.mime }));
  const out = new Uint8Array(8 + head.length + w.data.length);
  out.set(MAGIC);
  new DataView(out.buffer).setUint32(4, head.length);
  out.set(head, 8);
  out.set(w.data, 8 + head.length);
  return out;
}

export function unpack(b: Uint8Array): Work {
  if (b.length >= 8 && MAGIC.every((v, i) => b[i] === v)) {
    const n = new DataView(b.buffer, b.byteOffset).getUint32(4);
    if (8 + n <= b.length) {
      try {
        const head = JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + n)));
        return { name: String(head.name ?? "delivery").replace(/[\\/]/g, "_"), mime: String(head.mime ?? ""), data: b.subarray(8 + n) };
      } catch { /* fall through to raw */ }
    }
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return { name: "delivery.txt", mime: "text/plain", data: b };
  } catch {
    return { name: "delivery.bin", mime: "application/octet-stream", data: b };
  }
}

/** What a maker's written delivery is called inside; nobody chose it, so it isn't shown as a title. */
export const TEXT_DELIVERY = "delivery.txt";
export const titleOf = (name?: string) => (name === TEXT_DELIVERY ? undefined : name);
