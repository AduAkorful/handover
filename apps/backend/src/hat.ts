// Where the locked draw record goes (deliverables/29 §4.4): one cell on CKB testnet owned by the
// hub's key, with the 32-byte record as its data. A hub can also run with records kept offchain,
// and says so: apps then show "not on chain".
import type { ccc } from "@ckb-ccc/core";
import type { Hex } from "../../../packages/crypto/src/handover.ts";
import type { HatChain, HatStatus, HatWriter } from "./circles.ts";
import type { Logger } from "./types.ts";

/** Cells the record writer may spend: no type script, and no data or a 32-byte record. */
const SPENDABLE = { scriptLenRange: [0, 1] as [number, number], outputDataLenRange: [0, 33] as [number, number] };

/** Marks a record that was not written onchain. Apps show "not on chain" for it. */
export const OFFCHAIN = "offchain";

export function offchainHatWriter(log: Logger): HatWriter {
  return {
    chain: null,
    async write(record) {
      log.info("draw record kept offchain", { record });
      return OFFCHAIN;
    },
    async status() {
      return "committed";
    },
  };
}

/**
 * Writes each record as the data of the hub's one record cell. Every write spends the cells the
 * key owns and puts the change back into the new record cell, so the hub never locks up capacity
 * per circle, and the transactions stay on chain for anyone to fetch by hash.
 *
 * Before sending, it looks for a live cell already holding the record, so a write retried after a
 * crash finds the first one instead of writing twice. Writes run one at a time.
 */
export async function ckbHatWriter(o: { rpcUrl: string; privateKey: Hex; log: Logger; client?: ccc.Client }): Promise<HatWriter & { chain: HatChain }> {
  // Loaded only here, so a hub that keeps records offchain never loads the CKB library.
  const { ccc } = await import("@ckb-ccc/core");
  const client = o.client ?? new ccc.ClientPublicTestnet({ url: o.rpcUrl });
  const signer = new ccc.SignerCkbPrivateKey(client, o.privateKey);
  const { script: lock } = await signer.getRecommendedAddressObj();
  const address = await signer.getRecommendedAddress();
  const chain: HatChain = { network: "testnet", address, lock: { code_hash: lock.codeHash, hash_type: lock.hashType, args: lock.args } };
  let queue: Promise<unknown> = Promise.resolve();

  async function written(record: Hex) {
    for await (const cell of client.findCells({
      script: lock, scriptType: "lock", scriptSearchMode: "exact", withData: true,
      filter: { outputData: record, outputDataSearchMode: "exact" },
    })) return cell.outPoint.txHash;
    return null;
  }

  async function send(record: Hex) {
    const found = await written(record);
    if (found) return found;
    const tx = ccc.Transaction.from({ outputs: [{ lock }], outputsData: [record] });
    // ccc spends only data-free cells by default; the hub's balance lives in its last record cell.
    await tx.completeInputsByCapacity(signer, 0, SPENDABLE);
    await tx.completeFeeChangeToOutput(signer, 0, undefined, SPENDABLE);
    const txHash = await signer.sendTransaction(tx);
    o.log.info("draw record sent to CKB testnet", { record, txHash });
    return txHash;
  }

  return {
    chain,
    write(record) {
      const run = queue.then(() => send(record));
      queue = run.catch(() => {});
      return run;
    },
    async status(txHash): Promise<HatStatus> {
      const r = await client.getTransaction(txHash);
      if (r?.status === "committed") return "committed";
      if (r?.status === "pending" || r?.status === "proposed" || r?.status === "sent") return "pending";
      return "gone";
    },
  };
}
