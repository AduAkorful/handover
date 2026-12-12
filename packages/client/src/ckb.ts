// The device's own look at the chain (deliverables/29 §4.4): fetch the hat's record transaction
// from a public CKB testnet node, not through the hub, and check it holds the record in a cell
// owned by the lock the hub publishes. No CKB library: one JSON-RPC call over fetch.
import type { Hex } from "../../crypto/src/handover.ts";
import { VerificationError } from "./buyer.ts";

/** The public CKB testnet node the Fiber nodes also use. */
export const DEFAULT_CKB_RPC = "https://testnet.ckbapp.dev/";

export interface ChainOptions {
  rpcUrl?: string;
  fetch?: typeof fetch;
}

/** The lock script that owns a hub's record cells, in CKB RPC shape (GET /hub). */
export interface RecordLock {
  code_hash: Hex;
  hash_type: string;
  args: Hex;
}

export type ChainStatus = "committed" | "pending" | "missing" | "unreachable";

/**
 * Where the record stands on chain. `committed` only when the transaction is in a block and its
 * first output holds exactly the record under the hub's lock; `pending` while it's on its way;
 * `missing` when this node doesn't know the transaction; `unreachable` when the node can't be
 * asked. A transaction that holds something else is a lie, and throws.
 */
export async function recordOnChain(
  o: ChainOptions, txHash: string, record: Hex, lock: RecordLock | null,
): Promise<ChainStatus> {
  if (!lock) throw new VerificationError("the hub says the draw is on chain but doesn't say whose record it is");
  let res;
  try {
    const r = await (o.fetch ?? fetch)(o.rpcUrl ?? DEFAULT_CKB_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_transaction", params: [txHash] }),
    });
    if (!r.ok) return "unreachable";
    res = (await r.json())?.result;
  } catch {
    return "unreachable";
  }
  const status = res?.tx_status?.status;
  const t = res?.transaction;
  if (status === "pending" || status === "proposed") return "pending";
  if (status !== "committed" || !t) return "missing";
  const out = t.outputs?.[0]?.lock;
  const same = t.hash === txHash && t.outputs_data?.[0] === record &&
    out?.code_hash === lock.code_hash && out?.hash_type === lock.hash_type && out?.args === lock.args;
  if (!same) throw new VerificationError("the transaction on chain doesn't hold this draw's record");
  return "committed";
}
