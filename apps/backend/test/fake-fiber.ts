// An in-memory stand-in for the hub's fnn node, with just enough behaviour to drive
// the engine: hold invoices, a buyer paying, payouts that succeed, fail or are refused.
import type { FiberClient, Hex, InvoiceStatus, ParsedInvoice, PaymentInfo } from "../../../packages/fiber-rpc/src/index.ts";
import { FiberRpcError, HOP_EXPIRY_DELTA_MS } from "../../../packages/fiber-rpc/src/index.ts";
import { paymentHashOf } from "../../../packages/crypto/src/slots.ts";

interface Inv { address: string; status: InvoiceStatus; invoice: ParsedInvoice }

export class FakeFiber implements FiberClient {
  invoices = new Map<string, Inv>();
  payments = new Map<string, PaymentInfo>();
  tlcs = new Map<string, number>();
  /** The node's clock; tests that move the hub's clock move this one too. */
  now = () => Date.now();
  /** Preimages the deliverer's node would reveal, by hash. */
  deliverer = new Map<string, Hex>();
  payoutMode: "succeed" | "refuse" | "fail" | "hang" = "succeed";
  autoSettleOnPayout = false;
  calls: string[] = [];
  /** Payments to invoices on other fake nodes (subcontracting): returns a live payment the network updates. */
  router?: (address: string, tlcExpiryLimitMs?: number) => PaymentInfo | undefined;
  failNewInvoice = false;

  async newHoldInvoice(p: { amount: bigint; currency: any; paymentHash: Hex; expirySec: number; finalExpiryDeltaMs?: number }) {
    this.calls.push("new_invoice");
    if (this.invoices.has(p.paymentHash)) throw new FiberRpcError("new_invoice", -1, "Duplicated invoice found");
    const invoice: ParsedInvoice = {
      currency: p.currency, amount: p.amount, paymentHash: p.paymentHash, timestampMs: this.now(), expirySec: p.expirySec,
      payeePublicKey: "hub", hashAlgorithm: "sha256", udtTypeScript: null, finalExpiryDeltaMs: p.finalExpiryDeltaMs ?? 9_600_000,
    };
    const address = `hub:${p.paymentHash}`;
    this.invoices.set(p.paymentHash, { address, status: "Open", invoice });
    if (this.failNewInvoice) throw new Error("socket hang up");
    return { address, invoice };
  }

  /** The deliverer's node making its payout invoice: it learns the preimage. */
  async newInvoice(p: { amount: bigint; currency: any; preimage: Hex; expirySec: number }) {
    const hash = paymentHashOf(p.preimage) as Hex;
    this.deliverer.set(hash, p.preimage);
    const address = `del:${JSON.stringify({ hash, amount: p.amount.toString(), currency: p.currency })}`;
    return { address, invoice: await this.parseInvoice(address) };
  }

  async getInvoice(h: Hex) {
    const i = this.invoices.get(h);
    return i ? { address: i.address, status: i.status, invoice: i.invoice } : null;
  }

  async settleInvoice(h: Hex, preimage: Hex) {
    this.calls.push("settle_invoice");
    const i = this.invoices.get(h)!;
    if (i.status === "Paid") throw new FiberRpcError("settle_invoice", -1, "Invoice is already paid");
    if (paymentHashOf(preimage) !== h) throw new FiberRpcError("settle_invoice", -1, "Hash mismatch");
    i.status = "Paid";
    this.tlcs.delete(h);
  }

  async cancelInvoice(h: Hex) {
    this.calls.push(`cancel_invoice:${this.payments.get(h)?.status ?? "none"}`);
    const i = this.invoices.get(h)!;
    if (this.payments.get(h)?.status === "Success")
      throw new FiberRpcError("cancel_invoice", -1, "invoice can not be canceled because payment preimage already exists");
    if (i.status === "Paid") throw new FiberRpcError("cancel_invoice", -1, "invoice already paid");
    i.status = "Cancelled";
    this.tlcs.delete(h);
  }

  /** Deliverer invoices are encoded as "del:<json>". */
  async parseInvoice(address: string): Promise<ParsedInvoice> {
    if (!address.startsWith("del:")) throw new FiberRpcError("parse_invoice", -1, "invalid invoice");
    const j = JSON.parse(address.slice(4));
    return {
      currency: j.currency ?? "Fibt", amount: BigInt(j.amount), paymentHash: j.hash, timestampMs: this.now(),
      expirySec: j.expiry ?? 3600, payeePublicKey: j.node ?? "deliverer", hashAlgorithm: "sha256", udtTypeScript: j.udt ?? null,
      finalExpiryDeltaMs: j.final ?? 9_600_000,
    };
  }

  /** The `tlcExpiryLimitMs` of each payout, by hash. */
  limits = new Map<string, number>();

  async sendPayment(address: string, _timeoutSec?: number, opts?: { tlcExpiryLimitMs?: number }): Promise<PaymentInfo> {
    this.calls.push("send_payment");
    const { hash, final } = JSON.parse(address.slice(4));
    if (opts?.tlcExpiryLimitMs != null) {
      this.limits.set(hash, opts.tlcExpiryLimitMs);
      // As fnn: a cap below the final delta plus one hop finds no route.
      if (opts.tlcExpiryLimitMs < (final ?? 9_600_000) + HOP_EXPIRY_DELTA_MS)
        throw new FiberRpcError("send_payment", -1, "Failed to build route, PathFind error: no path found");
    }
    const routed = this.router?.(address, opts?.tlcExpiryLimitMs);
    if (routed) {
      this.payments.set(hash, routed);
      return { ...routed };
    }
    if (this.payoutMode === "refuse") throw new FiberRpcError("send_payment", -1, "Failed to build route, PathFind error: no path found");
    const pay: PaymentInfo = { paymentHash: hash, status: "Inflight", preimage: null, failedError: null, feeShannons: 0n };
    if (this.payoutMode === "succeed") {
      pay.status = "Success";
      pay.preimage = this.deliverer.get(hash)!;
      if (this.autoSettleOnPayout) this.invoices.get(hash)!.status = "Paid";
    } else if (this.payoutMode === "fail") {
      pay.status = "Failed";
      pay.failedError = "TemporaryChannelFailure";
    }
    this.payments.set(hash, pay);
    return { ...pay };
  }

  async getPayment(h: Hex) {
    const p = this.payments.get(h);
    return p ? { ...p } : null;
  }

  async listChannels() {
    return [{
      channelId: "0x01" as Hex, peerPubkey: "buyer", state: "ChannelReady", localBalance: 0n, remoteBalance: 0n, canSend: 0n, canReceive: 0n,
      pendingTlcs: [...this.tlcs].map(([paymentHash, expiryMs]) => ({ paymentHash: paymentHash as Hex, expiryMs, status: "Committed" })),
    }];
  }

  // ---------- test controls ----------

  /** The buyer's node pays the hub invoice; fnn marks it Received and holds it. */
  /** By default the buyer's node grants exactly the invoice's minimum hold (the worst case). */
  buyerPays(h: Hex, holdMs?: number) {
    const i = this.invoices.get(h)!;
    holdMs ??= i.invoice.finalExpiryDeltaMs ?? 7 * 24 * 3600_000;
    i.status = "Received";
    this.tlcs.set(h, this.now() + holdMs);
  }

  expire(h: Hex) {
    this.invoices.get(h)!.status = "Expired";
  }
}
