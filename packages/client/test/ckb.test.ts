// "Check the hat" asks a CKB node directly (deliverables/29 §4.4): a fake node answers here.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { recordOnChain, type RecordLock, VerificationError } from "../src/index.ts";

const TX = `0x${"11".repeat(32)}`;
const RECORD = `0x${"22".repeat(32)}` as const;
const LOCK: RecordLock = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"33".repeat(20)}` };

/** A fake node that answers get_transaction with `result`, and records what it was asked. */
function node(result: unknown, asked: unknown[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    asked.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const tx = (over: { data?: string; lock?: RecordLock; hash?: string } = {}) => ({
  hash: over.hash ?? TX,
  outputs: [{ capacity: "0x22ecb25c00", lock: over.lock ?? LOCK, type: null }],
  outputs_data: [over.data ?? RECORD],
});

test("committed: the record is the first output's data, under the hub's lock", async () => {
  const asked: any[] = [];
  const s = await recordOnChain({ rpcUrl: "http://ckb.test/", fetch: node({ transaction: tx(), tx_status: { status: "committed" } }, asked) }, TX, RECORD, LOCK);
  assert.equal(s, "committed");
  assert.equal(asked[0].url, "http://ckb.test/");
  assert.deepEqual(asked[0].body.params, [TX]);
  assert.equal(asked[0].body.method, "get_transaction");
});

test("pending, missing and unreachable are reported, not thrown", async () => {
  assert.equal(await recordOnChain({ fetch: node({ transaction: tx(), tx_status: { status: "proposed" } }) }, TX, RECORD, LOCK), "pending");
  assert.equal(await recordOnChain({ fetch: node({ transaction: null, tx_status: { status: "unknown" } }) }, TX, RECORD, LOCK), "missing");
  assert.equal(await recordOnChain({ fetch: (async () => { throw new Error("offline"); }) as typeof fetch }, TX, RECORD, LOCK), "unreachable");
  assert.equal(await recordOnChain({ fetch: (async () => new Response("", { status: 502 })) as typeof fetch }, TX, RECORD, LOCK), "unreachable");
});

test("a transaction holding anything else, or under another lock, is refused", async () => {
  const committed = (t: unknown) => node({ transaction: t, tx_status: { status: "committed" } });
  const wrong = [
    tx({ data: `0x${"23".repeat(32)}` }),
    tx({ lock: { ...LOCK, args: `0x${"34".repeat(20)}` } }),
    tx({ lock: { ...LOCK, hash_type: "data1" } }),
    tx({ hash: `0x${"12".repeat(32)}` }),
  ];
  for (const t of wrong) await assert.rejects(recordOnChain({ fetch: committed(t) }, TX, RECORD, LOCK), VerificationError);
  await assert.rejects(recordOnChain({ fetch: committed(tx()) }, TX, RECORD, null), /doesn't say whose record/);
});
