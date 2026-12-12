// An AI agent as a buyer (improvement C). The agent asks a person for something, its own
// wallet pays the hub's hold invoice, and it gets the file in the same moment the money
// reaches the deliverer. Until then the money is only held: if nothing is delivered it comes
// back, with nobody to ask and nothing to approve.
//
// This wraps the same Buyer the web app uses (same keys, same checks on everything the hub
// sends) and adds what an unattended buyer needs:
//   - spending limits the agent can't change (policy.ts), kept in a ledger next to its keys;
//   - a check of the hub's invoice against the price before paying: amount and payment hash
//     are read from the invoice by the agent's own node, not taken from the hub's reply;
//   - answers in plain words that say what the agent can do next.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as c from "../../crypto/src/handover.ts";
import type { AnyRequestView, HandoverApi, PledgeResult, PledgeState, PoolView, RequestView } from "../../client/src/api.ts";
import { Buyer, isOutcome, VerificationError, verifiedReviews } from "../../client/src/buyer.ts";
import type { BuyerRequestSecrets, SecretStore } from "../../client/src/store.ts";
import type { Payer } from "../../client/src/wallet.ts";
import type { Currency, FiberClient } from "../../fiber-rpc/src/index.ts";
import { formatCkb, type LedgerEntry, type LedgerState, OPEN, refusal, type SpendingPolicy, usage } from "./policy.ts";

/** A payment the agent's limits don't allow. Nothing was asked for and nothing was paid. */
export class PolicyError extends Error {}

/** The agent's wallet: it pays, and it can read an invoice itself before paying. */
export interface AgentWallet extends Payer {
  inspect(invoice: string): Promise<{ amount: bigint | null; paymentHash: string; currency: string }>;
}

export function fiberNodeWallet(node: FiberClient, timeoutSec = 60): AgentWallet {
  return {
    async inspect(invoice) {
      const p = await node.parseInvoice(invoice);
      return { amount: p.amount, paymentHash: p.paymentHash, currency: p.currency };
    },
    async pay(invoice) {
      await node.sendPayment(invoice, timeoutSec);
    },
    async preimage(hash) {
      const p = await node.getPayment(hash);
      return p?.status === "Success" ? p.preimage : null;
    },
  };
}

export interface AgentOptions {
  pollMs?: number;
  /** The network the agent's wallet is on; an invoice for any other is refused. */
  currency?: Currency;
  /** Where deliverables that aren't short text are saved. */
  outDir?: string;
  /** Deliverables up to this size that are valid UTF-8 come back inline. */
  maxInlineBytes?: number;
}

const LEDGER = "agent/ledger";
const td = new TextDecoder("utf-8", { fatal: true });

function ledgerState(s: PledgeState | undefined): LedgerState | null {
  switch (s) {
    case "CREATED": case "AWAITING_PAYMENT": return "reserved";
    // Money on its way back still counts until it is back.
    case "HELD": case "PAYING_OUT": case "RELEASING": return "held";
    case "PAID_OUT": case "SETTLED": return "spent";
    case "RELEASED": case "ABANDONED": return "returned";
    default: return null;
  }
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

export class AgentBuyer {
  readonly buyer: Buyer;
  readonly api: HandoverApi;
  readonly store: SecretStore;
  readonly wallet: AgentWallet;
  readonly policy: SpendingPolicy;
  readonly opts: AgentOptions;
  private lock: Promise<unknown> = Promise.resolve();

  constructor(api: HandoverApi, store: SecretStore, wallet: AgentWallet, policy: SpendingPolicy, opts: AgentOptions = {}) {
    this.api = api;
    this.store = store;
    this.wallet = wallet;
    this.policy = policy;
    this.opts = opts;
    this.buyer = new Buyer(api, store, wallet, { pollMs: opts.pollMs });
  }

  /** A deliverer's page: what they offer, at what price, and reviews checked on this machine. */
  async find(handle: string) {
    handle = handle.replace(/^@/, "");
    const [p, r] = await Promise.all([this.api.profile(handle), verifiedReviews(this.api, handle)]);
    return {
      handle: p.handle,
      displayName: p.displayName,
      allowedByPolicy: !this.policy.allowedHandles.length || this.policy.allowedHandles.includes(p.handle),
      acceptingRequests: p.freeSlots > 0,
      offers: p.offers.map((o) => ({
        offerId: o.id, title: o.title, description: o.description,
        ...(o.pooled
          ? { kind: "pooled", minPledgeCkb: formatCkb(o.price), goalCkb: formatCkb(o.goal!) }
          : { kind: "single", priceCkb: formatCkb(o.price) }),
        deliveryWindowHours: Math.round((o.delivery_window / 3600) * 10) / 10,
      })),
      openPools: p.pools.filter((v) => v.state === "COLLECTING" || v.state === "FUNDED").map((v) => ({
        requestId: v.id, text: v.text, state: v.state, pledgedCkb: formatCkb(v.pledged), goalCkb: formatCkb(v.goal),
        minPledgeCkb: formatCkb(v.minPledge), backers: v.backers, fundingDeadline: iso(v.fundingDeadline),
      })),
      reviews: {
        verifiedCount: r.verifiedCount,
        verifiedAverage: r.verifiedAverage,
        recent: r.reviews.filter((x) => x.check.ok).slice(0, 5).map((x) => ({ rating: x.receipt.review!.rating, text: x.receipt.review!.text })),
      },
    };
  }

  /**
   * Ask a deliverer for something and pay for it. The text is sealed to the deliverer on this
   * machine; only they can read it. `maxPrice` is the agent's own ceiling for this request.
   */
  async ask(p: { handle: string; offerId: number; text: string; maxPrice: bigint }) {
    const handle = p.handle.replace(/^@/, "");
    const offer = (await this.api.profile(handle)).offers.find((o) => o.id === p.offerId);
    if (!offer) throw new Error(`@${handle} has no offer ${p.offerId}`);
    if (offer.pooled) throw new Error(`offer ${p.offerId} is pooled: back one of @${handle}'s open pools instead`);
    const price = BigInt(offer.price);
    if (price > p.maxPrice) throw new PolicyError(`offer costs ${formatCkb(price)} CKB, above your ceiling of ${formatCkb(p.maxPrice)} CKB`);
    const r = await this.spend(handle, price, () => this.buyer.ask({ handle, offerId: p.offerId, text: p.text }));
    return this.status(r.requestId);
  }

  /** Join an open pool with a pledge. The pool's text is public. */
  async back(p: { requestId: number; amount: bigint }) {
    const v = await this.api.pool(p.requestId);
    if (v.kind !== "pooled") throw new Error(`request ${p.requestId} is not a pool`);
    if (p.amount < BigInt(v.minPledge)) throw new Error(`the smallest pledge to this pool is ${formatCkb(v.minPledge)} CKB`);
    await this.spend(v.deliverer.handle, p.amount, () => this.buyer.back({ requestId: p.requestId, amountShannons: p.amount }));
    return this.status(p.requestId);
  }

  /** Take a pledge back before delivery starts; the held money is released. */
  async leave(requestId: number) {
    await this.buyer.leave(requestId);
    return this.status(requestId);
  }

  private spend(handle: string, amount: bigint, create: () => Promise<PledgeResult>) {
    return this.locked(async () => {
      const entries = await this.refresh();
      const why = refusal(this.policy, entries, handle, amount);
      if (why) throw new PolicyError(why);
      const r = await create();
      // The hub is not trusted with the price: the agent's own node reads the invoice.
      const inv = await this.wallet.inspect(r.invoice);
      if (inv.paymentHash !== r.paymentHash) throw new VerificationError("the invoice is for a different payment than the hub said");
      if (inv.amount !== amount)
        throw new VerificationError(`the invoice asks for ${inv.amount == null ? "any amount" : formatCkb(inv.amount) + " CKB"}, not ${formatCkb(amount)} CKB`);
      if (this.opts.currency && inv.currency !== this.opts.currency) throw new VerificationError(`the invoice is on ${inv.currency}, not ${this.opts.currency}`);
      // Recorded before paying, so a crash mid-payment still counts against the limits.
      entries.push({ requestId: r.requestId, paymentHash: r.paymentHash, handle, amount: amount.toString(), at: Date.now(), state: "reserved" });
      await this.store.set(LEDGER, entries);
      try {
        await this.wallet.pay(r.invoice);
      } catch (e) {
        throw new Error(`payment for request ${r.requestId} did not go through (${e instanceof Error ? e.message : e}). It stays counted against your limits until the request shows it was never paid.`);
      }
      return r;
    });
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  /** Brings the ledger up to date with the hub for anything still open. */
  private async refresh(): Promise<LedgerEntry[]> {
    const entries = (await this.store.get<LedgerEntry[]>(LEDGER)) ?? [];
    let changed = false;
    for (const e of entries) {
      if (!OPEN.has(e.state)) continue;
      try {
        const next = ledgerState(this.pledgeState(await this.buyer.status(e.requestId)));
        if (next && next !== e.state) {
          e.state = next;
          changed = true;
        }
      } catch {
        // Hub unreachable: keep counting it as it was.
      }
    }
    if (changed) await this.store.set(LEDGER, entries);
    return entries;
  }

  private pledgeState(v: AnyRequestView): PledgeState | undefined {
    return v.kind === "pooled" ? v.mine?.state : v.pledgeState;
  }

  /** Limits, what is committed against them, and what is left. */
  async budget() {
    const entries = await this.locked(() => this.refresh());
    const u = usage(entries);
    const p = this.policy;
    const min = (a: bigint, b: bigint) => (a < b ? a : b);
    const left = (limit: bigint, used: bigint) => (limit > used ? limit - used : 0n);
    return {
      limits: {
        perRequestCkb: formatCkb(p.maxPerRequest), perDayCkb: formatCkb(p.maxPerDay), totalCkb: formatCkb(p.maxTotal),
        maxOpenRequests: p.maxOpen, allowedDeliverers: p.allowedHandles.length ? p.allowedHandles.map((h) => "@" + h) : "any",
      },
      spentCkb: formatCkb(u.spent),
      heldCkb: formatCkb(u.held),
      openRequests: u.open,
      canSpendNowCkb: formatCkb(min(p.maxPerRequest, min(left(p.maxPerDay, u.committedToday), left(p.maxTotal, u.committedTotal)))),
    };
  }

  /** The request as the agent sees it, with what to do next. */
  async status(requestId: number) {
    const s = await this.buyer.secrets(requestId);
    const v = await this.buyer.status(requestId);
    return this.describe(v, s);
  }

  /** Waits until the request ends for this agent, or the timeout passes (then says where it is). */
  async wait(requestId: number, timeoutSec: number) {
    const s = await this.buyer.secrets(requestId);
    try {
      await this.buyer.waitFor(requestId, isOutcome, { timeoutMs: timeoutSec * 1000 });
    } catch (e) {
      if (!(e instanceof Error && /timed out/.test(e.message))) throw e;
    }
    return this.describe(await this.buyer.status(requestId), s);
  }

  private describe(v: AnyRequestView, s: BuyerRequestSecrets) {
    const pooled = v.kind === "pooled";
    const mine = pooled ? (v as PoolView).mine : null;
    const single = pooled ? null : (v as RequestView);
    const pledge = pooled ? mine?.state : single!.pledgeState;
    const reason = pooled ? mine?.releaseReason : single!.releaseReason;
    const deliverer = `@${v.deliverer.handle}`;
    const deadline = iso(v.deliveryDeadline);
    let outcome: "waiting" | "delivered" | "returned";
    let next: string;
    if (pledge === "SETTLED") {
      outcome = "delivered";
      next = "Delivered and paid. Call handover_open to get the file.";
    } else if (pledge === "RELEASED" || pledge === "ABANDONED" || pledge === "RELEASING") {
      outcome = "returned";
      next = pledge === "ABANDONED"
        ? "The payment never arrived, so nothing was paid."
        : `Nothing was delivered to you, so the money is returned (${reason ?? "released"}). Nothing to do.`;
    } else {
      outcome = "waiting";
      if (pledge === "CREATED" || pledge === "AWAITING_PAYMENT") next = "Payment sent; waiting for the hub to see it. Check again shortly.";
      else if (v.state === "COLLECTING")
        next = `The pool has ${formatCkb((v as PoolView).pledged)} of ${formatCkb((v as PoolView).goal)} CKB. If the goal isn't reached by ${iso((v as PoolView).fundingDeadline)}, your money comes back.`;
      else if (v.state === "DELIVERING" || pledge === "PAYING_OUT" || pledge === "PAID_OUT")
        next = `${deliverer} has delivered; the payment is completing. Check again in a few seconds.`;
      else next = `Your money is held, not paid. ${deliverer} has until ${deadline} to deliver; if they don't, it comes back. Use handover_wait.`;
    }
    return {
      requestId: v.id,
      kind: v.kind,
      deliverer,
      asked: s.text ?? null,
      amountCkb: formatCkb(pooled ? mine?.amount ?? "0" : single!.amount),
      state: v.state,
      outcome,
      deliveryDeadline: deadline,
      hasPreview: !!v.preview,
      next,
    };
  }

  /**
   * The deliverable, checked against the deliverer's signature and the payment before it is
   * opened. Short UTF-8 text comes back inline; anything else is saved to a file.
   */
  async open(requestId: number) {
    const o = await this.buyer.open(requestId);
    const receipt = await this.buyer.receipt(requestId);
    const sha256 = c.toHex(await c.sha256(o.data));
    let text: string | null = null;
    if (o.data.length <= (this.opts.maxInlineBytes ?? 64 * 1024)) {
      try {
        text = td.decode(o.data);
      } catch {
        // not text
      }
    }
    let savedTo: string | null = null;
    if (text === null) {
      const dir = this.opts.outDir ?? path.resolve("handover-deliverables");
      mkdirSync(dir, { recursive: true });
      savedTo = path.join(dir, `request-${requestId}.bin`);
      writeFileSync(savedTo, o.data, { mode: 0o600 });
    }
    let previewText: string | null = null;
    if (o.preview?.mime.startsWith("text/")) {
      try {
        previewText = td.decode(o.preview.data);
      } catch {
        // not text
      }
    }
    return {
      requestId,
      deliverer: `@${receipt.deliverer.handle}`,
      verified: true,
      checks: "Signed by the deliverer for this request, and the payment settled (preimage matches the payment hash).",
      bytes: o.data.length,
      sha256,
      text,
      savedTo,
      preview: o.preview ? { mime: o.preview.mime, text: previewText } : null,
      paidCkb: formatCkb(receipt.amount),
      deliveredAt: iso(receipt.deliveredAt),
    };
  }

  /** A verified review, signed with this request's review key. Only a settled request can be reviewed. */
  async review(requestId: number, p: { rating: number; text: string }) {
    if (!Number.isInteger(p.rating) || p.rating < 1 || p.rating > 5) throw new Error("rating must be a whole number from 1 to 5");
    const receipt = await this.buyer.review(requestId, { rating: p.rating, text: p.text, showPreview: false });
    return { requestId, deliverer: `@${receipt.deliverer.handle}`, rating: receipt.review!.rating, published: true };
  }

  /** Everything this agent has asked for or backed, newest first. */
  async list() {
    const all = await this.buyer.myRequests();
    return Promise.all(all.map(async (s) => {
      try {
        return this.describe(await this.buyer.status(s.requestId), s);
      } catch (e) {
        return { requestId: s.requestId, deliverer: `@${s.handle}`, error: e instanceof Error ? e.message : String(e) };
      }
    }));
  }

}
