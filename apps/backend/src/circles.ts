// Sealed circles: what members do (deliverables/29 §4, §5.2). Each action writes its state
// change first; anything that moves money happens in the circle driver afterwards.
//
// Every write is signed by the member's identity signing key over actionMessage(cid, action,
// payload, time). The payload is sent as a JSON string, so the signed bytes are exactly the
// bytes received; nothing has to be re-serialised to check a signature.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  actionMessage, CARD_BYTES, CIRCLE_DOMAIN, goMessage, hatRecord, listHash, MAX_SHUFFLERS, onionBytes, PIECE_BUCKETS, roundMessage, TAG_BYTES,
} from "../../../packages/crypto/src/circles.ts";
import { findMyTags, publicFromPrivate, type ShowedUp, showedUpMessage } from "../../../packages/crypto/src/circles.ts";
import {
  recordMessage, SEALED_BIRTHDAY_BYTES, SEALED_INVITE_BYTES, SEALED_NEXT_NOTICE_BYTES, SEALED_NOTE_BYTES, verifyShowedUp,
} from "../../../packages/crypto/src/circles.ts";
import { fromHex, generateX25519, type KeyPair, sign, toHex, verify } from "../../../packages/crypto/src/handover.ts";
import { paymentHashOf } from "../../../packages/crypto/src/slots.ts";
import { type FiberClient, HOLD_AUTO_FAIL_MS, type Hex } from "../../../packages/fiber-rpc/src/index.ts";
import { type CircleState, moveCircle, movePromise, noteCircle, type PromiseState } from "./circle-engine.ts";
import { type Db, storeBlob, tx } from "./db.ts";
import { recordCreated } from "./engine.ts";
import { closePool } from "./pool.ts";
import type { Service } from "./service.ts";
import { type HubConfig, type RequestRow, UserError } from "./types.ts";

// ---------- settings ----------

export const TEMPLATES = ["exchange", "gift", "feedback", "letters", "custom"] as const;
export type Template = (typeof TEMPLATES)[number];

export interface CircleSettings {
  /** loop: each makes for the next (hidden). one: everyone makes for one person (letters). */
  who: "loop" | "one";
  /** card: each person's own request card. host: the host's prompt. */
  ask: "card" | "host";
  prompt?: string;
  seal: ("write" | "file" | "link")[];
  miss: "backup" | "pot" | "none";
  names: "reveal" | "never";
  /** §4.10.6: members with a record of at least `min` pieces put down half the promise, or none. */
  record?: { min: number; share: "half" | "none" };
}

export const MIN_LOOP = 3;
export const MAX_MEMBERS = 50;
export const MAX_DRAW_ATTEMPTS = 3;
export const DRAW_TIMEOUT_MS = 24 * 3600_000;
const MAX_TIME_SKEW_MS = 2 * 60_000;
const MAX_NAME = 80;
const MAX_PROMPT = 2000;
const HANDLE = /^[a-z0-9_]{2,24}$/;
const KEY = /^0x[0-9a-f]{64}$/;
const SIG = /^0x[0-9a-f]{128}$/;
const CID = /^0x[0-9a-f]{32}$/;
const CARD_SEALED_BYTES = 32 + 12 + CARD_BYTES + 16;
// A waiting card is sealed under the circle key: nonce ‖ padded card ‖ tag.
const WAITING_CARD_BYTES = 12 + CARD_BYTES + 16;
// The circle key sealed to an on-call maker: E ‖ nonce ‖ C ‖ tag.
const SEALED_CIRCLE_KEY_BYTES = 32 + 12 + 32 + 16;
const ZERO_RECORD = `0x${"00".repeat(32)}` as Hex;
const BODY_SIZES = new Set<number>(PIECE_BUCKETS);
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** A record counts circles from this hub that had at least this many members (§4.10.6). */
export const RECORD_MIN_MEMBERS = 4;
const RECORD_MIN_PIECES = 2;
const RECORD_DEFAULT_PIECES = 3;
const MAX_RECORD_STATEMENTS = 50;
/** A second letters circle for the same person from the same circle is refused for this long (§4.10.4). */
export const LETTERS_AGAIN_MS = 30 * DAY;
/** Room for a shelf item's header around a backup's content. */
const SHELF_HEADER_SLACK = 1024;
const FULL_SHARE = 10_000, HALF_SHARE = 5_000;

export interface Signed {
  payload: string;
  time: number;
  sig: string;
  /** Which member signs (absent when creating or joining: then the payload carries the keys). */
  member?: number;
}

/** Where a written record stands: on chain for good, still on its way, or lost (write it again). */
export type HatStatus = "committed" | "pending" | "gone";

/** Where apps check records: the chain, and the lock script that owns the hub's record cells (CKB RPC shape). */
export interface HatChain {
  network: "testnet";
  address: string;
  lock: { code_hash: Hex; hash_type: string; args: Hex };
}

/** Writes the hat's record to CKB (deliverables/29 §4.4). */
export interface HatWriter {
  /** Write the record, or find it already written; returns the transaction hash. */
  write(record: Hex): Promise<string>;
  status(txHash: string): Promise<HatStatus>;
  readonly chain: HatChain | null;
}

export interface CircleRow {
  id: number;
  cid: Hex;
  code: string;
  name: string;
  template: Template;
  settings: string;
  host_member_id: number | null;
  promise_amount: string;
  join_by: number;
  seal_by: number;
  opens_at: number;
  state: CircleState;
  draw_attempt: number;
  draw_started_at: number | null;
  shufflers: string | null;
  final_list_sha256: Hex | null;
  opening_private_enc: string | null;
  opening_public: Hex | null;
  record: Hex | null;
  record_tx_hash: string | null;
  pot_invoice: string | null;
  after_circle_id: number | null;
  next_check_at: number;
  created_at: number;
}

export interface MemberRow {
  id: number;
  circle_id: number;
  role: "member" | "honoree";
  handle: string;
  ik: Hex;
  ivk: Hex;
  state: "PENDING" | "IN" | "LEFT" | "REMOVED";
  created_at: number;
  joined_at: number | null;
  left_at: number | null;
  birthday_blob: Uint8Array | null;
  record_count: number;
  share_bps: number;
}

export interface PromiseRow {
  id: number;
  circle_id: number;
  member_id: number;
  payment_hash: Hex;
  preimage_enc: string;
  amount: string;
  hub_invoice: string | null;
  invoice_expires_at: number | null;
  hold_expires_at: number | null;
  state: PromiseState;
  release_reason: string | null;
  paid_on_to: string | null;
  next_check_at: number;
  created_at: number;
  held_at: number | null;
  settled_at: number | null;
  returned_at: number | null;
}

export interface WaitingRow {
  id: number;
  circle_id: number;
  member_id: number;
  draw_key: Hex;
  card: Uint8Array;
  backup_key: Hex;
  review_key: Hex;
  /** Null for an unpaid notice (§4.10.6). */
  promise_id: number | null;
  request_id: number | null;
  state: "WAITING" | "TAKEN" | "DELIVERED" | "OWED" | "PAYING" | "PAID" | "UNMADE";
  volunteer_member_id: number | null;
  volunteer_deliverer_id: number | null;
  volunteer_tag: Uint8Array | null;
  volunteer_body_blob_id: number | null;
  created_at: number;
}

export interface PayoutRow {
  id: number;
  circle_id: number;
  kind: "waiting" | "pot";
  waiting_id: number | null;
  invoice: string;
  payment_hash: Hex;
  amount: string;
  state: "SENDING" | "SENT" | "PAID" | "FAILED";
  attempts: number;
  error: string | null;
  next_check_at: number;
  created_at: number;
}

/** The hold a promise asks for: until sealing closes, plus time to settle or cancel before it fails by itself. */
export const promiseHoldMs = (cfg: Pick<HubConfig, "releaseMarginMs" | "holdSlackMs">, sealBy: number, now: number) =>
  sealBy - now + cfg.releaseMarginMs + HOLD_AUTO_FAIL_MS + cfg.holdSlackMs;

