// Delivery receipts and verified reviews (improvement A).
//
// A receipt lets anyone check, without trusting Handover's server:
//   1. Payment: SHA-256(preimage) = paymentHash. The preimage only exists outside the
//      deliverer's device once the hub's payout to the deliverer has succeeded.
//   2. Delivery: the deliverer's signature over the request id, payment hash, the
//      ciphertext's hash, the buyer's keys and the preview's hash.
//      For a pooled request the signature also names this backer's wrapped content key,
//      so every backer has a receipt of their own.
//   3. Review (if any): signed by the buyer's review key RK, which the deliverer's
//      signature in (2) names as the buyer of this delivery.
//      If the deliverer handed the work to a subcontractor, (2) is signed by the subcontractor
//      and the receipt carries the deliverer's signed delegation naming them, so the chain
//      still starts at the deliverer's key.
// So a review can only come from the key the deliverer actually delivered to, on a
// payment that settled. What it can't rule out: a deliverer paying for their own requests
// to fake reviews. That costs them the hub's fee on every fake one.
import { commitmentMessageFromHashes, delegationMessage, type Hex, paymentHash, reviewMessage, sha256, toHex, verify } from "./handover.ts";

export interface Receipt {
  version: 1;
  requestId: number;
  deliverer: { handle: string; signingPublicKey: Hex };
  paymentHash: Hex;
  preimage: Hex;
  amount: string;
  asset: string;
  deliveredAt: number;
  ciphertextSha256: Hex;
  buyerPublicKey: Hex;
  reviewPublicKey: Hex;
  previewSha256: Hex;
  /** Pooled requests: SHA-256 of this backer's wrapped content key. Absent for single requests. */
  wrappedKeySha256?: Hex;
  commitment: Hex;
  /** Present when a subcontractor delivered: who, what they paid the deliverer, and the deliverer's delegation. */
  subcontract?: { handle: string; signingPublicKey: Hex; x25519PublicKey: Hex; margin: string; delegation: Hex };
  review: null | { rating: number; text: string; showPreview: boolean; signature: Hex; createdAt: number };
}

export type ReceiptCheck = { ok: true } | { ok: false; reason: string };

export async function verifyReceipt(r: Receipt): Promise<ReceiptCheck> {
  try {
    if (r.version !== 1) return { ok: false, reason: "unknown receipt version" };
    if ((await paymentHash(r.preimage)) !== r.paymentHash) return { ok: false, reason: "preimage does not match the payment hash" };
    let signer = r.deliverer.signingPublicKey;
    if (r.subcontract) {
      const delegation = delegationMessage({
        requestId: r.requestId, paymentHash: r.paymentHash, subSigningPublicKey: r.subcontract.signingPublicKey,
        subX25519PublicKey: r.subcontract.x25519PublicKey, margin: BigInt(r.subcontract.margin),
      });
      if (!(await verify(r.deliverer.signingPublicKey, delegation, r.subcontract.delegation)))
        return { ok: false, reason: "the deliverer did not hand this request to that subcontractor" };
      signer = r.subcontract.signingPublicKey;
    }
    if (!(await verify(signer, commitmentMessageFromHashes(r), r.commitment)))
      return { ok: false, reason: `${r.subcontract ? "subcontractor" : "deliverer"}'s signature does not match this delivery` };
    if (r.review) {
      const msg = await reviewMessage({
        requestId: r.requestId, paymentHash: r.paymentHash, rating: r.review.rating, text: r.review.text, showPreview: r.review.showPreview,
      });
      if (!(await verify(r.reviewPublicKey, msg, r.review.signature))) return { ok: false, reason: "review is not signed by this buyer" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Checks that a downloaded ciphertext or preview is the one the receipt commits to. */
export async function matchesHash(data: Uint8Array, expected: Hex): Promise<boolean> {
  return toHex(await sha256(data)) === expected;
}
