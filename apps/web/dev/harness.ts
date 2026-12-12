// Runs the buyer and deliverer flows in this browser: WebCrypto keys, IndexedDB storage,
// the hub's API, and payments through the local testnet nodes.
import { createFiberClient } from "../../../packages/fiber-rpc/src/index.ts";
import {
  Buyer, createApi, Deliverer, fiberNodeInvoicer, fiberNodePayer, IndexedDbStore, verifiedReviews,
} from "../../../packages/client/src/index.ts";

const out = document.getElementById("log")!;
const log = (s: string) => { out.textContent += s + "\n"; console.log(s); };
const te = new TextEncoder(), td = new TextDecoder();
const results: any[] = [];
(window as any).harness = { results, done: false };

async function run(rounds: number) {
  const api = createApi(location.origin + "/api");
  const store = new IndexedDbStore(`handover-harness-${Date.now()}`);
  const buyerNode = createFiberClient(location.origin + "/rpc/buyer");
  const delivererNode = createFiberClient(location.origin + "/rpc/deliverer");
  const handle = `web_${Date.now().toString(36)}`;
  log(`browser: ${navigator.userAgent}`);
  const d = await Deliverer.create(api, store, fiberNodeInvoicer(delivererNode), { handle, displayName: "Harness" }, { currency: "Fibt" });
  const windowSec = 2 * 3600;
  const { id: offerId } = await d.createOffer({ title: "harness", priceShannons: 10_0000_0000n, deliveryWindowSec: windowSec });
  log(`deliverer @${handle} registered, ${(await api.profile(handle)).freeSlots} hashes uploaded`);
  // Reload from IndexedDB, as a returning deliverer would.
  const d2 = await Deliverer.load(api, store, fiberNodeInvoicer(delivererNode), handle, { currency: "Fibt" });
  const buyer = new Buyer(api, store, fiberNodePayer(buyerNode), { pollMs: 500 });

  for (let i = 1; i <= rounds; i++) {
    const t0 = performance.now();
    try {
      const r = await buyer.ask({ handle, offerId, text: `harness request ${i}` });
      await buyer.pay(r.invoice);
      const held = await buyer.waitFor(r.requestId, (v) => v.state !== "AWAITING_PAYMENT", { timeoutMs: 60_000 });
      const windowLeftH = (held.deliveryDeadline - Date.now()) / 3.6e6;
      const holdH = (held.holdExpiresAt! - Date.now()) / 3.6e6;
      const item = (await d2.inbox()).find((x) => x.request.id === r.requestId)!;
      if (item.text !== `harness request ${i}`) throw new Error("deliverer read the wrong text");
      await d2.deliver(r.requestId, { data: te.encode(`answer ${i}`), preview: { mime: "text/plain", data: te.encode(`preview ${i}`) } });
      const v = await buyer.waitForOutcome(r.requestId, { timeoutMs: 60_000 });
      if (v.state !== "DELIVERED") throw new Error(`ended ${v.state}`);
      const opened = await buyer.open(r.requestId);
      if (td.decode(opened.data) !== `answer ${i}`) throw new Error("wrong deliverable");
      await buyer.review(r.requestId, { rating: 5, text: `review ${i}`, showPreview: true });
      const res = {
        ok: true, round: i, request: r.requestId, preimage_from: opened.preimageSource,
        window_left_h: +windowLeftH.toFixed(2), hold_h: +holdH.toFixed(1), ms: Math.round(performance.now() - t0),
      };
      results.push(res);
      log(`round ${i} PASS ${JSON.stringify(res)}`);
    } catch (e) {
      results.push({ ok: false, round: i, error: String(e) });
      log(`round ${i} FAIL ${e}`);
    }
  }
  const page = await verifiedReviews(api, handle);
  log(`reviews: hub says ${page.hubCount}, verified in this browser ${page.verifiedCount}, average ${page.verifiedAverage}`);
  log(`stored on this device: ${(await store.keys("")).length} entries`);
  (window as any).harness.page = { hub: page.hubCount, verified: page.verifiedCount };
}

document.getElementById("run")!.onclick = () =>
  run(Number((document.getElementById("n") as HTMLInputElement).value)).catch((e) => log(`ERROR ${e?.stack ?? e}`))
    .finally(() => { (window as any).harness.done = true; });
