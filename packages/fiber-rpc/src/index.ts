// Typed client for the subset of the fnn v0.10.1 JSON-RPC that Handover uses.
// Amounts are bigint in shannons (CKB) or the UDT's base unit; fnn wants them as hex.
// Times from fnn are hex milliseconds since the epoch; we return them as numbers.

export type Hex = `0x${string}`;
export type InvoiceStatus = "Open" | "Received" | "Paid" | "Cancelled" | "Expired";
export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";
export type Currency = "Fibb" | "Fibt" | "Fibd";

export class FiberRpcError extends Error {
  readonly code: number;
  readonly method: string;
  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message}`);
    this.method = method;
    this.code = code;
  }
}

export interface ParsedInvoice {
  currency: Currency;
  amount: bigint | null;
  paymentHash: Hex;
  timestampMs: number;
  expirySec: number | null;
  payeePublicKey: string | null;
  hashAlgorithm: string | null;
  udtTypeScript: unknown | null;
  finalExpiryDeltaMs: number | null;
}

export interface InvoiceInfo {
  address: string;
  status: InvoiceStatus;
  invoice: ParsedInvoice;
}

export interface PaymentInfo {
  paymentHash: Hex;
  status: PaymentStatus;
  preimage: Hex | null;
  failedError: string | null;
  feeShannons: bigint;
}

export interface PendingTlc {
  paymentHash: Hex;
  expiryMs: number;
  status: string;
  /** Shannons (or UDT units) this TLC carries. */
  amount?: bigint;
  /** Inbound: paid to this node (or forwarded through it); Outbound: sent by it. */
  direction?: string;
  /** The TLC is passing through this node to another channel. */
  forwarded?: boolean;
}

export interface ChannelInfo {
  channelId: Hex;
  peerPubkey: string;
  state: string;
  /** This side's money, counting what it has offered in payments still held. */
  localBalance: bigint;
  remoteBalance: bigint;
  /** What this side can pay now: its balance less what's held in payments it sent. The reserve was never in it. */
  canSend: bigint;
  /** What the other side can pay this one now. */
  canReceive: bigint;
  pendingTlcs: PendingTlc[];
}

export interface NewHoldInvoice {
  amount: bigint;
  currency: Currency;
  paymentHash: Hex;
  expirySec: number;
  description?: string;
  /** Minimum hold the payer's final TLC must allow (fnn `final_expiry_delta`, at most 14 days). */
  finalExpiryDeltaMs?: number;
}

/** An ordinary invoice whose preimage the node knows; the deliverer's node uses it for payouts. */
export interface NewInvoice {
  amount: bigint;
  currency: Currency;
  preimage: Hex;
  expirySec: number;
  description?: string;
}

export interface FiberClient {
  newInvoice(p: NewInvoice): Promise<{ address: string; invoice: ParsedInvoice }>;
  newHoldInvoice(p: NewHoldInvoice): Promise<{ address: string; invoice: ParsedInvoice }>;
  getInvoice(paymentHash: Hex): Promise<InvoiceInfo | null>;
  settleInvoice(paymentHash: Hex, preimage: Hex): Promise<void>;
  cancelInvoice(paymentHash: Hex): Promise<void>;
  parseInvoice(address: string): Promise<ParsedInvoice>;
  /**
   * `tlcExpiryLimitMs` caps how far out the first TLC of this payment expires. fnn needs at least
   * the invoice's final delta plus 4 h per hop ({@link HOP_EXPIRY_DELTA_MS}), else "no path found".
   *
   * After a failed payment fnn avoids that channel, for up to about 13 h (experiments/e12). If it
   * finds no path and the payee is this node's direct peer, a probe that can't be claimed clears that
   * record and the payment is sent again, which can take 10 s.
   */
  sendPayment(invoiceAddress: string, timeoutSec?: number, opts?: { tlcExpiryLimitMs?: number }): Promise<PaymentInfo>;
  getPayment(paymentHash: Hex): Promise<PaymentInfo | null>;
  listChannels(): Promise<ChannelInfo[]>;
}

// fnn v0.10.1 timings, measured on testnet 2026-12-08 (experiments/e9/README.md).
/** A held invoice fails by itself this long before its incoming TLC expires. */
export const HOLD_AUTO_FAIL_MS = 160 * 60_000;
/** What each hop adds to a payment's TLC expiry. A payment with `tlc_expiry_limit` needs at least final delta + this. */
export const HOP_EXPIRY_DELTA_MS = 4 * 3600_000;

const hx = (n: bigint | number) => `0x${n.toString(16)}`;
const num = (h: string | undefined | null) => (h == null ? null : Number(BigInt(h)));

function attr(attrs: Record<string, unknown>[], key: string): unknown {
  for (const a of attrs) if (key in a) return a[key];
  return undefined;
}

// fnn wire format → ParsedInvoice.
export function toParsedInvoice(raw: any): ParsedInvoice {
  const attrs: Record<string, unknown>[] = raw.data.attrs ?? [];
  const pk = attr(attrs, "payee_public_key");
  return {
    currency: raw.currency,
    amount: raw.amount == null ? null : BigInt(raw.amount),
    paymentHash: raw.data.payment_hash,
    timestampMs: Number(BigInt(raw.data.timestamp)),
    expirySec: num(attr(attrs, "expiry_time") as string),
    payeePublicKey: typeof pk === "string" ? pk : null,
    hashAlgorithm: (attr(attrs, "hash_algorithm") as string) ?? null,
    // Attribute name not pinned down from the docs, so match any UDT attribute.
    udtTypeScript: attrs.flatMap((a) => Object.entries(a)).find(([k]) => /udt/i.test(k))?.[1] ?? null,
    finalExpiryDeltaMs: num(attr(attrs, "final_htlc_minimum_expiry_delta") as string),
  };
}

function toPayment(raw: any): PaymentInfo {
  return {
    paymentHash: raw.payment_hash,
    status: raw.status,
    preimage: raw.payment_preimage ?? null,
    failedError: raw.failed_error ?? null,
    feeShannons: raw.fee == null ? 0n : BigInt(raw.fee),
  };
}

// fnn answers "not found" lookups with a generic error; these are the messages it uses.
const NOT_FOUND = /not found/i;
const NO_PATH = /no path found/i;
/** A direct peer rejects a probe in well under a second. */
const PROBE_WAIT_MS = 10_000;

/** One call to a node. `params` is the method's single argument, or undefined for none. */
export type FiberCall = (method: string, params?: unknown) => Promise<any>;

/**
 * A node's JSON-RPC over HTTP.
 *
 * `token`: a Biscuit for a node started with `rpc.biscuit_public_key`, sent as a Bearer
 * token. fnn checks it per method, so a token can allow paying without allowing channel
 * changes.
 */
export function httpCall(url: string, opts: { timeoutMs?: number; token?: string } = {}): FiberCall {
  let id = 0;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  return async (method, params) => {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params === undefined ? [] : [params] }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    const body: any = await res.json();
    if (body.error) throw new FiberRpcError(method, body.error.code, body.error.message);
    return body.result;
  };
}

/** A connection someone asked this node for, which it hasn't answered yet. */
export interface ChannelRequest { channelId: Hex; peerPubkey: string; theirs: bigint }
/** What a hub needs to answer connection requests itself (its node's auto-accept turned off). */
export interface ChannelDesk {
  requests(): Promise<ChannelRequest[]>;
  accept(channelId: Hex, funding: bigint): Promise<void>;
  /** The lock the node's own onchain money sits under, to look up how much it can still put in. */
  fundingLock(): Promise<{ code_hash: Hex; hash_type: string; args: Hex }>;
}
export function createChannelDesk(call: FiberCall): ChannelDesk {
  return {
    async requests() {
      const { channels } = await call("list_channels", { only_pending: true });
      // Ours to answer, in CKB, and with nothing agreed yet. Once answered it's listed again under
      // its lasting id, with the greeting (INIT_SENT) flags set.
      return channels
        .filter((c: any) => c.is_acceptor && c.state?.state_name === "NegotiatingFunding" && !/INIT_SENT/.test(String(c.state.state_flags)) && !c.channel_outpoint && !c.failure_detail && !c.funding_udt_type_script)
        .map((c: any) => ({ channelId: c.channel_id, peerPubkey: c.pubkey, theirs: BigInt(c.remote_balance) }));
    },
    async accept(channelId, funding) {
      await call("accept_channel", { temporary_channel_id: channelId, funding_amount: hx(funding) });
    },
    async fundingLock() {
      return (await call("node_info")).default_funding_lock_script;
    },
  };
}

/** `at`: a node's RPC address, or a way to call one that has no address (the node inside the web page). */
export function createFiberClient(at: string | FiberCall, opts: { timeoutMs?: number; token?: string } = {}): FiberClient {
  const call = typeof at === "string" ? httpCall(at, opts) : at;

  // Payee → the last probe sent to it, so a payee that sits on one can't tie up a second.
  const probes = new Map<string, Hex>();

  /**
   * Show fnn that the direct channel to this invoice's payee works. The probe carries the invoice's
   * amount over that one hop, locked to a random hash: nobody can claim it, so the payee rejects
   * it, and reaching the payee clears fnn's record of the failure up to that amount.
   *
   * The payout itself can't go over an explicit route: fnn takes no expiry cap there and adds up
   * to 14 days, long enough for a payee to outlast the buyer's hold (experiments/e12).
   */
  async function probeDirect(invoiceAddress: string, tlcExpiryLimitMs?: number): Promise<boolean> {
    const inv = toParsedInvoice((await call("parse_invoice", { invoice: invoiceAddress })).invoice);
    const payee = inv.payeePublicKey;
    if (!payee || inv.amount == null || inv.udtTypeScript) return false;
    // A cap this short is the reason there is no path, and a probe can't change that.
    if (tlcExpiryLimitMs != null && inv.finalExpiryDeltaMs != null && inv.finalExpiryDeltaMs + HOP_EXPIRY_DELTA_MS > tlcExpiryLimitMs) return false;
    const status = async (hash: Hex) => {
      try {
        return (await call("get_payment", { payment_hash: hash })).status as string;
      } catch (e) {
        if (e instanceof FiberRpcError && NOT_FOUND.test(e.message)) return "Failed";
        throw e;
      }
    };
    const last = probes.get(payee);
    if (last && (await status(last)) !== "Failed") return false;
    const bytes = crypto.getRandomValues(new Uint8Array(32)); // web crypto: this client runs in browsers too
    const hash: Hex = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    try {
      const { router_hops: router } = await call("build_router", { amount: hx(inv.amount), hops_info: [{ pubkey: payee }] });
      probes.set(payee, hash);
      await call("send_payment_with_router", { payment_hash: hash, router });
    } catch (e) {
      if (e instanceof FiberRpcError) return false; // not a direct peer, or not enough balance
      throw e;
    }
    for (const end = Date.now() + PROBE_WAIT_MS; Date.now() < end; ) {
      await new Promise((ok) => setTimeout(ok, 200));
      if ((await status(hash)) === "Failed") return true;
    }
    return false;
  }

  return {
    async newInvoice(p) {
      const r = await call("new_invoice", {
        amount: hx(p.amount),
        currency: p.currency,
        description: p.description ?? "",
        payment_preimage: p.preimage,
        hash_algorithm: "sha256",
        expiry: hx(p.expirySec),
      });
      return { address: r.invoice_address, invoice: toParsedInvoice(r.invoice) };
    },

    async newHoldInvoice(p) {
      const r = await call("new_invoice", {
        amount: hx(p.amount),
        currency: p.currency,
        description: p.description ?? "",
        payment_hash: p.paymentHash,
        hash_algorithm: "sha256",
        expiry: hx(p.expirySec),
        ...(p.finalExpiryDeltaMs ? { final_expiry_delta: hx(p.finalExpiryDeltaMs) } : {}),
      });
      return { address: r.invoice_address, invoice: toParsedInvoice(r.invoice) };
    },

    async getInvoice(paymentHash) {
      try {
        const r = await call("get_invoice", { payment_hash: paymentHash });
        return { address: r.invoice_address, status: r.status, invoice: toParsedInvoice(r.invoice) };
      } catch (e) {
        if (e instanceof FiberRpcError && NOT_FOUND.test(e.message)) return null;
        throw e;
      }
    },

    async settleInvoice(paymentHash, preimage) {
      await call("settle_invoice", { payment_hash: paymentHash, payment_preimage: preimage });
    },

    async cancelInvoice(paymentHash) {
      await call("cancel_invoice", { payment_hash: paymentHash });
    },

    async parseInvoice(address) {
      return toParsedInvoice((await call("parse_invoice", { invoice: address })).invoice);
    },

    async sendPayment(invoiceAddress, timeoutSec, opts) {
      const started = Date.now();
      const send = async () => {
        const params: Record<string, unknown> = { invoice: invoiceAddress };
        if (timeoutSec) params.timeout = hx(timeoutSec);
        // The cap counts from the call, so time spent on a probe comes off it.
        if (opts?.tlcExpiryLimitMs != null) params.tlc_expiry_limit = hx(Math.floor(opts.tlcExpiryLimitMs - (Date.now() - started)));
        return toPayment(await call("send_payment", params));
      };
      try {
        return await send();
      } catch (e) {
        // Refused while building the route, so nothing was sent and a second try can't pay twice.
        if (!(e instanceof FiberRpcError && NO_PATH.test(e.message))) throw e;
        if (!(await probeDirect(invoiceAddress, opts?.tlcExpiryLimitMs))) throw e;
        return send();
      }
    },

    async getPayment(paymentHash) {
      try {
        return toPayment(await call("get_payment", { payment_hash: paymentHash }));
      } catch (e) {
        if (e instanceof FiberRpcError && NOT_FOUND.test(e.message)) return null;
        throw e;
      }
    },

    async listChannels() {
      const r = await call("list_channels", {});
      return r.channels.map((c: any) => ({
        channelId: c.channel_id,
        peerPubkey: c.pubkey,
        state: c.state?.state_name ?? JSON.stringify(c.state),
        localBalance: BigInt(c.local_balance),
        remoteBalance: BigInt(c.remote_balance),
        canSend: BigInt(c.local_balance) - BigInt(c.offered_tlc_balance ?? 0),
        canReceive: BigInt(c.remote_balance) - BigInt(c.received_tlc_balance ?? 0),
        pendingTlcs: c.pending_tlcs.map((t: any) => ({
          paymentHash: t.payment_hash,
          expiryMs: Number(BigInt(t.expiry)),
          status: typeof t.status === "object" ? String(Object.values(t.status)[0]) : String(t.status),
          ...(t.amount != null ? { amount: BigInt(t.amount) } : {}),
          ...(typeof t.status === "object" ? { direction: Object.keys(t.status)[0] } : {}),
          forwarded: t.forwarding_channel_id != null,
        })),
      }));
    },
  };
}
