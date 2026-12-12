// When fnn refuses a route because of an earlier failure, the client probes the direct channel and
// pays again (experiments/e12). A scripted stand-in for the node answers here.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createFiberClient, HOP_EXPIRY_DELTA_MS } from "../src/index.ts";

const HASH = "0x" + "11".repeat(32);
const FINAL = 9_600_000;
const INVOICE = {
  currency: "Fibt",
  amount: "0x12a05f200",
  data: {
    payment_hash: HASH,
    timestamp: "0x1",
    attrs: [{ payee_public_key: "02aa" }, { final_htlc_minimum_expiry_delta: `0x${FINAL.toString(16)}` }],
  },
};
const SENT = { payment_hash: HASH, status: "Created", fee: "0x0" };
const NO_PATH = "Send payment error: Failed to build route, PathFind error: no path found";

async function withNode(replies: Record<string, unknown>, fn: (url: string, calls: { method: string; params: any }[]) => Promise<void>) {
  const calls: { method: string; params: any }[] = [];
  const srv = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const { method, params } = JSON.parse(body);
    calls.push({ method, params: params[0] });
    const reply = replies[method];
    const r = typeof reply === "function" ? reply() : reply;
    res.end(JSON.stringify(typeof r === "string" ? { error: { code: -32000, message: r } } : { result: r }));
  });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, calls);
  } finally {
    srv.close();
  }
}

const hops = [{ target: "02aa" }];
const SEND = ["send_payment", "parse_invoice"];
const methods = (calls: { method: string }[]) => calls.map((c) => c.method);

test("no path found: probes the direct peer with an unclaimable hash, then pays with the cap", async () => {
  let sends = 0;
  const node = { send_payment: () => (++sends === 1 ? NO_PATH : SENT), parse_invoice: { invoice: INVOICE }, build_router: { router_hops: hops }, send_payment_with_router: SENT, get_payment: { status: "Failed" } };
  await withNode(node, async (url, calls) => {
    const cap = FINAL + HOP_EXPIRY_DELTA_MS;
    assert.equal((await createFiberClient(url).sendPayment("inv", 60, { tlcExpiryLimitMs: cap })).status, "Created");
    assert.deepEqual(methods(calls), [...SEND, "build_router", "send_payment_with_router", "get_payment", "send_payment"]);
    assert.deepEqual(calls[2]!.params, { amount: INVOICE.amount, hops_info: [{ pubkey: "02aa" }] });
    const probe = calls[3]!.params;
    assert.deepEqual(probe.router, hops);
    assert.match(probe.payment_hash, /^0x[0-9a-f]{64}$/);
    assert.notEqual(probe.payment_hash, HASH);
    assert.equal(probe.invoice, undefined, "the payout never takes an explicit route");
    const left = Number(calls[5]!.params.tlc_expiry_limit);
    assert.ok(left < cap && left > cap - 5_000, "time spent on the probe comes off the cap");
  });
});

test("no path found: a cap too short for one hop sends no probe", async () => {
  await withNode({ send_payment: NO_PATH, parse_invoice: { invoice: INVOICE } }, async (url, calls) => {
    await assert.rejects(createFiberClient(url).sendPayment("inv", 60, { tlcExpiryLimitMs: FINAL + HOP_EXPIRY_DELTA_MS - 1 }), /no path found/);
    assert.deepEqual(methods(calls), SEND);
  });
});

test("no path found: a payee who isn't a direct peer keeps the first error", async () => {
  await withNode({ send_payment: NO_PATH, parse_invoice: { invoice: INVOICE }, build_router: "no route from hops" }, async (url, calls) => {
    await assert.rejects(createFiberClient(url).sendPayment("inv"), /no path found/);
    assert.deepEqual(methods(calls), [...SEND, "build_router"]);
  });
});

test("a payee who sits on a probe gets neither the payout nor a second probe", async () => {
  await withNode({ send_payment: NO_PATH, parse_invoice: { invoice: INVOICE }, build_router: { router_hops: hops }, send_payment_with_router: SENT, get_payment: { status: "Inflight" } }, async (url, calls) => {
    const c = createFiberClient(url);
    await assert.rejects(c.sendPayment("inv"), /no path found/);
    await assert.rejects(c.sendPayment("inv"), /no path found/);
    assert.equal(methods(calls).filter((m) => m === "send_payment_with_router").length, 1);
    assert.equal(methods(calls).filter((m) => m === "send_payment").length, 2);
  });
});

test("any other refusal is never retried: the payment may exist", async () => {
  await withNode({ send_payment: "Payment session already exists" }, async (url, calls) => {
    await assert.rejects(createFiberClient(url).sendPayment("inv"), /already exists/);
    assert.equal(calls.length, 1);
  });
});
