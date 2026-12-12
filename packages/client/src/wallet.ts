// How the app reaches money: the buyer pays the hub's invoice, the deliverer's node
// issues the payout invoice. Both are interfaces so the web app can plug in whatever
// wallet the person has.
import type { Hex } from "../../crypto/src/handover.ts";
import type { Currency, FiberClient, InvoiceStatus, ParsedInvoice, PaymentStatus } from "../../fiber-rpc/src/index.ts";

export interface Payer {
  /** Start paying an invoice. Resolves once the payment is sent, not once it settles. */
  pay(invoice: string): Promise<void>;
  /**
   * The preimage this payer's own node learned when the payment settled, if it can tell.
   * Null when it can't (e.g. an external wallet); the app then uses the hub's copy, which
   * it checks against the payment hash, so either way nothing is taken on trust.
   */
  preimage(paymentHash: Hex): Promise<Hex | null>;
}

export interface PayoutInvoicer {
  /** An invoice on the deliverer's own node, for exactly this preimage and amount. */
  invoice(p: { amount: bigint; preimage: Hex; currency: Currency; description: string }): Promise<string>;
  /** Subcontracting needs more of the node: hold invoices, paying, settling. Absent for a plain invoicer. */
  hold?: HoldNode;
}

/**
 * What subcontracting needs from the person's own node. The subcontractor holds the hub's
 * payout and pays the deliverer's margin; the deliverer holds the margin until it checks it.
 */
export interface HoldNode {
  /** An invoice whose preimage this node does not know yet. fnn allows one invoice per hash, ever. */
  holdInvoice(p: { amount: bigint; paymentHash: Hex; currency: Currency; description: string; expirySec: number; finalExpiryDeltaMs: number }): Promise<string>;
  invoice(paymentHash: Hex): Promise<{ address: string; status: InvoiceStatus; invoice: ParsedInvoice } | null>;
  settle(paymentHash: Hex, preimage: Hex): Promise<void>;
  cancel(paymentHash: Hex): Promise<void>;
  /** Decode an invoice on this node, to check it before paying. */
  inspect(invoice: string): Promise<ParsedInvoice>;
  /** `tlcExpiryLimitMs`: the latest the payment's first TLC may expire, as a span from now. */
  pay(invoice: string, opts?: { tlcExpiryLimitMs?: number }): Promise<void>;
  payment(paymentHash: Hex): Promise<{ status: PaymentStatus; preimage: Hex | null; failedError: string | null } | null>;
  /** The payments arriving at this node on this hash (not ones it forwards). */
  incoming(paymentHash: Hex): Promise<{ amount: bigint; expiryMs: number }[]>;
}

/** A Fiber node the person runs (or a wallet exposing the same RPC). */
export function fiberNodePayer(node: FiberClient, timeoutSec = 60): Payer {
  return {
    async pay(invoice) {
      await node.sendPayment(invoice, timeoutSec);
    },
    async preimage(hash) {
      const p = await node.getPayment(hash);
      return p?.status === "Success" ? p.preimage : null;
    },
  };
}

/**
 * For a wallet the app can't talk to: hand the invoice to the person (QR, copy) and wait.
 * `show` is the UI's job.
 */
export function externalWalletPayer(show: (invoice: string) => void | Promise<void>): Payer {
  return {
    async pay(invoice) {
      await show(invoice);
    },
    async preimage() {
      return null;
    },
  };
}

export function fiberNodeInvoicer(node: FiberClient, expirySec = 3600, timeoutSec = 60): PayoutInvoicer & { hold: HoldNode } {
  return {
    async invoice(p) {
      return (await node.newInvoice({ ...p, expirySec })).address;
    },
    hold: {
      async holdInvoice(p) {
        return (await node.newHoldInvoice(p)).address;
      },
      invoice: (h) => node.getInvoice(h),
      settle: (h, preimage) => node.settleInvoice(h, preimage),
      cancel: (h) => node.cancelInvoice(h),
      inspect: (inv) => node.parseInvoice(inv),
      async pay(inv, opts) {
        await node.sendPayment(inv, timeoutSec, opts);
      },
      payment: (h) => node.getPayment(h),
      async incoming(h) {
        return (await node.listChannels()).flatMap((c) => c.pendingTlcs)
          .filter((t) => t.paymentHash === h && t.direction === "Inbound" && !t.forwarded && t.status === "Committed")
          .map((t) => ({ amount: t.amount ?? -1n, expiryMs: t.expiryMs }));
      },
    },
  };
}
