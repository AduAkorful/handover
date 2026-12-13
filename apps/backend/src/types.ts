import { type Currency, HOLD_AUTO_FAIL_MS, type Hex, HOP_EXPIRY_DELTA_MS } from "../../../packages/fiber-rpc/src/index.ts";
import type { PledgeState, RequestKind, RequestState } from "./engine.ts";

export interface HubConfig {
  currency: Currency;
  /** How long a buyer has to start paying the hub's hold invoice. */
  invoiceExpirySec: number;
  /** Deliverer's share of each pledge, in basis points. */
  payoutShareBps: number;
  /** I3: a hold is released at least this long before the TLC expiry. */
  releaseMarginMs: number;
  /** I9: a payout starts only if the hold has more than this left. */
  payoutMarginMs: number;
  /** Extra hold asked for on top of the delivery window and margins. */
  holdSlackMs: number;
  /** Largest minimum hold the hub asks for. fnn allows 14 days; at 14 days no route was found (2026-12-07). */
  maxFinalExpiryDeltaMs: number;
  /**
   * Subcontracting (E): the longest final expiry delta a subcontractor's payout hold invoice
   * may ask for. Their node must hold the hub's payment while it pays the deliverer's margin.
   */
  subcontractHoldMs: number;
  /** Extra hold a single request asks for, so it can still be handed to a subcontractor near its deadline. */
  subcontractReserveMs: number;
  /** Room to be paid: the most the hub puts into one connection beyond its own reserve, and into all of them. */
  maxRoomEach: bigint;
  maxRoomAll: bigint;
  maxPayoutAttempts: number;
  payoutTimeoutSec: number;
  pollMs: number;
  heldPollMs: number;
  blobDir: string;
  maxBlobBytes: number;
  maxPreviewBytes: number;
}

export const DEFAULT_CONFIG: Omit<HubConfig, "blobDir"> = {
  currency: "Fibt",
  invoiceExpirySec: 900,
  payoutShareBps: 9000,
  releaseMarginMs: 60 * 60_000,
  // Hold left needed to start a payout to an ordinary invoice: the hub caps its payout TLC to
  // expire before its own hold auto-fails (160 min before the buyer's TLC) with an hour to
  // settle, and fnn needs that cap ≥ the invoice's 160 min final delta + 4 h for the hop.
  // 160 + 240 + 160 + 60 min = 10 h 20 min (payoutNeedMs, experiments/e9).
  payoutMarginMs: (160 + 240 + 160 + 60) * 60_000,
  holdSlackMs: 60 * 60_000,
  maxFinalExpiryDeltaMs: 10 * 24 * 3600_000,
  // The subcontractor's payout hold invoice. The hub's payout TLC to it then expires ≥ 16 h out;
  // the margin TLC (deliverer's 220 min + a 4 h hop = 7 h 40 min) must resolve before that hold
  // auto-fails, 160 min before (experiments/e9). The hub needs payoutNeedMs(12 h) = 19 h 40 min.
  subcontractHoldMs: 12 * 3600_000,
  // Added to a single request's hold floor, so at the deadline the hold still covers a
  // subcontractor's payout: 19 h 40 min needed − (10 h 20 min + 1 h slack) = 8 h 20 min, rounded up.
  subcontractReserveMs: 9 * 3600_000,
  maxRoomEach: 1_000n * 100_000_000n,
  maxRoomAll: 10_000n * 100_000_000n,
  maxPayoutAttempts: 3,
  payoutTimeoutSec: 60,
  pollMs: 1000,
  heldPollMs: 5000,
  maxBlobBytes: 10 * 1024 * 1024,
  maxPreviewBytes: 64 * 1024,
};

/**
 * The minimum hold the hub's invoice asks for, so the whole delivery window survives the
 * deadline rule (deadline = hold limit − margin). fnn adds a random number of 4 h steps on top.
 */
export const holdFloorMs = (cfg: Pick<HubConfig, "payoutMarginMs" | "releaseMarginMs" | "holdSlackMs">, windowSec: number) =>
  windowSec * 1000 + Math.max(cfg.payoutMarginMs, cfg.releaseMarginMs) + cfg.holdSlackMs;

/** A single request's hold also covers a subcontractor's payout hold, if the deliverer hands it on. */
export const singleHoldFloorMs = (cfg: HubConfig, windowSec: number) => holdFloorMs(cfg, windowSec) + cfg.subcontractReserveMs;

/** fnn's final expiry delta for an invoice that names none. */
export const DEFAULT_FINAL_EXPIRY_DELTA_MS = 160 * 60_000;

/**
 * The hold left that a payout to an invoice with this final delta needs: the payout TLC is
 * capped at hold − auto-fail − release margin ({@link payoutTlcLimitMs}), and fnn needs that
 * cap ≥ final delta + one 4 h hop.
 */
export const payoutNeedMs = (cfg: Pick<HubConfig, "releaseMarginMs">, finalDeltaMs: number) =>
  finalDeltaMs + HOP_EXPIRY_DELTA_MS + HOLD_AUTO_FAIL_MS + cfg.releaseMarginMs;

/**
 * The latest the hub's payout TLC may expire, as a span from now: the payee could hold it to
 * the end and only then reveal the secret, and the hub still has to settle the buyer before
 * its own hold fails by itself.
 */
export const payoutTlcLimitMs = (cfg: Pick<HubConfig, "releaseMarginMs">, holdExpiresAt: number, now = Date.now()) =>
  holdExpiresAt - now - HOLD_AUTO_FAIL_MS - cfg.releaseMarginMs;

/**
 * A circle backup has no buyer hold. Its pledge is given the hold a buyer's would need to run
 * out at `payBy`, so payoutTlcLimitMs caps the payout to resolve by then and every check that
 * measures against hold_expires_at applies unchanged (deliverables/29 §4.8).
 */
export const backupHoldExpiresAt = (cfg: Pick<HubConfig, "releaseMarginMs">, payBy: number) =>
  payBy + HOLD_AUTO_FAIL_MS + cfg.releaseMarginMs;

/** Most backers in one pooled request (architecture §2; a channel carries at most 125 in-flight TLCs). */
export const MAX_POOL_PLEDGES = 100;

export const maxDeliveryWindowSec = (cfg: HubConfig) =>
  Math.floor((cfg.maxFinalExpiryDeltaMs - holdFloorMs(cfg, 0)) / 1000);

export interface PledgeRow {
  id: number;
  request_id: number;
  rail: "fiber";
  funded_by: "buyer" | "hub";
  buyer_public_key: Hex;
  review_public_key: Hex;
  slot: number;
  payment_hash: Hex;
  amount: string;
  asset: string;
  hub_invoice: string | null;
  invoice_expires_at: number | null;
  hold_expires_at: number | null;
  payout_amount: string;
  payout_invoice: string | null;
  payout_attempts: number;
  payout_error: string | null;
  preimage: Hex | null;
  wrapped_key: string | null;
  commitment: Hex | null;
  state: PledgeState;
  release_reason: string | null;
  next_check_at: number;
  created_at: number;
  held_at: number | null;
  settled_at: number | null;
  released_at: number | null;
}

export interface RequestRow {
  id: number;
  deliverer_id: number;
  offer_id: number | null;
  kind: RequestKind;
  asset: string;
  request_ciphertext: string | null;
  request_text: string | null;
  goal: string | null;
  funding_deadline: number | null;
  delivery_window: number | null;
  delivery_deadline: number;
  state: RequestState;
  deliverable_blob_id: number | null;
  ciphertext_sha256: string | null;
  commitment: Hex | null;
  preview_mime: string | null;
  preview: string | null;
  preview_sha256: Hex | null;
  payout_mode: string;
  circle_id: number | null;
  gift_wrapped_key: string | null;
  gift_commitment: Hex | null;
  maker_note: string | null;
  created_at: number;
  delivered_at: number | null;
  closed_at: number | null;
}

export interface SubcontractRow {
  id: number;
  request_id: number;
  sub_deliverer_id: number;
  margin: string;
  margin_invoice: string | null;
  margin_signature: Hex | null;
  handoff: string;
  delegation: Hex;
  held_signature: Hex | null;
  state: "ACTIVE" | "DELIVERED" | "ENDED";
  created_at: number;
  delivered_at: number | null;
  ended_at: number | null;
  ended_by: "deliverer" | "subcontractor" | null;
}

export interface OfferRow {
  id: number;
  deliverer_id: number;
  title: string;
  description: string;
  asset: "CKB";
  price: string;
  delivery_window: number;
  pooled: number;
  goal: string | null;
  active: number;
  created_at: number;
}

export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}
