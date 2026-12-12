// Typed client for the Handover backend's HTTP API. Runs in the browser and in Node.
import type { RecordLock } from "./ckb.ts";
import type { Hex } from "../../crypto/src/handover.ts";
import type { Receipt } from "../../crypto/src/receipt.ts";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Offer {
  id: number;
  title: string;
  description: string;
  asset: "CKB";
  /** Shannons, decimal string. */
  price: string;
  delivery_window: number;
  /** Pooled: price is the smallest pledge, goal the total needed before the deliverer starts. */
  pooled: boolean;
  goal: string | null;
}

export interface Profile {
  id: number;
  handle: string;
  displayName: string;
  x25519PublicKey: Hex;
  signingPublicKey: Hex;
  freeSlots: number;
  nextSlot: number;
  offers: Offer[];
  /** Pools still collecting, funded or being delivered. */
  pools: PoolView[];
  rating: { count: number; average: number | null };
}

export type RequestState =
  | "AWAITING_PAYMENT" | "OPEN" | "COLLECTING" | "FUNDED" | "DELIVERING" | "DELIVERED" | "RELEASED" | "GOAL_MISSED" | "ABANDONED";
export type PledgeState =
  | "CREATED" | "AWAITING_PAYMENT" | "HELD" | "PAYING_OUT" | "PAID_OUT" | "SETTLED" | "RELEASING" | "RELEASED" | "ABANDONED";

export interface Preview { mime: string; data: string /* base64 */ }

export interface RequestView {
  id: number;
  kind: "single";
  deliverer: { handle: string; x25519PublicKey: Hex; signingPublicKey: Hex };
  buyerPublicKey: Hex;
  reviewPublicKey: Hex;
  requestCiphertext: string;
  state: RequestState;
  pledgeState: PledgeState;
  /** Short status word for people, e.g. "Reserved", "Delivered & paid". */
  status: string;
  asset: string;
  amount: string;
  payoutAmount: string;
  paymentHash: Hex;
  slot: number;
  invoice: string | null;
  invoiceExpiresAt: number | null;
  deliveryDeadline: number;
  holdExpiresAt: number | null;
  releaseReason: string | null;
  ciphertextSha256: Hex | null;
  commitment: Hex | null;
  preview: Preview | null;
  preimage: Hex | null;
  /** Set when the deliverer handed the request to someone else (the newest handoff, live or ended). */
  subcontract: SubcontractView | null;
}

export interface SubcontractView {
  handle: string;
  signingPublicKey: Hex;
  x25519PublicKey: Hex;
  margin: string;
  /** The request text and content key, sealed to the subcontractor (base64). */
  handoff: string;
  delegation: Hex;
  heldSignature: Hex | null;
  /** The deliverer's margin invoice, sealed to the subcontractor (base64), once the payout is held. */
  marginInvoice: string | null;
  marginSignature: Hex | null;
  state: "ACTIVE" | "DELIVERED" | "ENDED";
  endedBy: "deliverer" | "subcontractor" | null;
}

/** A pooled request as anyone sees it, plus `mine` when asked with the backer's payment hash. */
export interface PoolView {
  id: number;
  kind: "pooled";
  deliverer: { handle: string; x25519PublicKey: Hex; signingPublicKey: Hex };
  offer: { id: number; title: string };
  text: string;
  state: RequestState;
  asset: string;
  goal: string;
  minPledge: string;
  pledged: string;
  backers: number;
  settledCount: number;
  releasedCount: number;
  fundingDeadline: number;
  deliveryDeadline: number;
  deliveryWindowSec: number;
  ciphertextSha256: Hex | null;
  preview: Preview | null;
  /** A circle's chip-in gift (deliverables/29 §4.9.3): who W_h is for, null until sign-ups close. */
  circle: null | { cid: Hex; honoreeIK: Hex | null; openingPublic: Hex | null };
  /** W_h and the maker's signature over it, once delivered. */
  gift: null | { wrappedKey: string; commitment: Hex };
  /** A circle pool's note sealed to the maker (`text` is sealed under the circle key). */
  makerNote: string | null;
  pledges: {
    paymentHash: Hex; slot: number; buyerPublicKey: Hex; reviewPublicKey: Hex;
    amount: string; payoutAmount: string; state: PledgeState; holdExpiresAt: number | null;
  }[];
  mine: null | {
    paymentHash: Hex;
    amount: string;
    state: PledgeState;
    status: string;
    invoice: string | null;
    invoiceExpiresAt: number | null;
    holdExpiresAt: number | null;
    releaseReason: string | null;
    buyerPublicKey: Hex;
    reviewPublicKey: Hex;
    wrappedKey: string | null;
    commitment: Hex | null;
    preimage: Hex | null;
  };
}

export type AnyRequestView = RequestView | PoolView;

export interface PledgeResult { requestId: number; invoice: string; paymentHash: Hex; amount: string; asset: string; invoiceExpiresAt: number }

export interface ReviewsPage {
  count: number;
  average: number | null;
  reviews: { receipt: Receipt; preview: Preview | null }[];
}

export interface DeliverBody {
  payoutInvoice: string;
  ciphertext: string;
  commitment: Hex;
  preview?: Preview;
}

export interface DeliverPooledBody {
  ciphertext: string;
  preview?: Preview;
  backers: { paymentHash: Hex; wrappedKey: string; commitment: Hex; payoutInvoice: string }[];
  honoree?: { wrappedKey: string; commitment: Hex };
}

export interface ReviewBody { rating: number; text: string; showPreview: boolean; signature: Hex; paymentHash?: Hex }

