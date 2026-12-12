// Moves every unfinished pledge forward by comparing our state with the hub node's.
// It is the poller, the deadline scheduler and the reconciler in one: each step reads
// the node's truth and does the next safe thing, so it is also what runs after a restart.
import { paymentHashOf } from "../../../packages/crypto/src/slots.ts";
import { type FiberClient, FiberRpcError } from "../../../packages/fiber-rpc/src/index.ts";
import { type Db, tx } from "./db.ts";
import { type Cause, movePledge, moveRequest, TERMINAL_PLEDGE, TransitionError } from "./engine.ts";
import { closePool, POOL_OPEN, reconcilePool } from "./pool.ts";
import { DEFAULT_FINAL_EXPIRY_DELTA_MS, type HubConfig, type Logger, payoutNeedMs, payoutTlcLimitMs, type PledgeRow, type RequestRow } from "./types.ts";

// I8 first: a pledge the hub has already paid out on must be settled before anything else.
const PRIORITY = `case state when 'PAID_OUT' then 0 when 'RELEASING' then 1 when 'PAYING_OUT' then 2 else 3 end`;

export class Driver {
  readonly db: Db;
  readonly fiber: FiberClient;
  readonly cfg: HubConfig;
  readonly log: Logger;
  private busy = new Set<number>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(db: Db, fiber: FiberClient, cfg: HubConfig, log: Logger) {
    this.db = db;
    this.fiber = fiber;
    this.cfg = cfg;
    this.log = log;
  }

  start() {
    if (this.timer) return;
    const loop = async () => {
      if (!this.running) {
        this.running = true;
        try {
          await this.tick();
        } catch (e) {
          this.log.error("tick failed", { error: String(e) });
        } finally {
          this.running = false;
        }
      }
      this.timer = setTimeout(loop, this.cfg.pollMs);
    };
    this.timer = setTimeout(loop, 0);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  kick(pledgeId: number) {
    void this.run(pledgeId);
  }

  async tick(now = Date.now()) {
    this.sweepPools(now);
    const due = this.db.prepare(
      `select id from pledges where state not in ('SETTLED','RELEASED','ABANDONED') and next_check_at <= ?
       order by ${PRIORITY}, next_check_at limit 50`,
    ).all(now) as { id: number }[];
    await Promise.all(due.map((r) => this.run(r.id)));
  }

  /**
   * Pool deadlines belong to the request, not to any one pledge, and a pool can have no held
   * pledge at all (everyone left), so they are checked here rather than in a pledge step.
   */
  sweepPools(now = Date.now()) {
    const due = this.db.prepare(
      `select * from requests where kind = 'pooled' and
       ((state = 'COLLECTING' and funding_deadline <= ?) or (state = 'FUNDED' and delivery_deadline <= ?))`,
    ).all(now, now) as unknown as RequestRow[];
    for (const req of due) {
      try {
        const released = req.state === "COLLECTING"
          ? closePool(this.db, req, "GOAL_MISSED", "goal_missed", "scheduler", now)
          : closePool(this.db, req, "RELEASED", "deadline", "scheduler", now);
        this.log.info("pool closed", { request: req.id, from: req.state, released: released.length });
      } catch (e) {
        if (!(e instanceof TransitionError)) this.log.error("pool sweep failed", { request: req.id, error: String(e) });
      }
    }
  }

  /** Runs one pledge until it stops making progress in this call. */
  async run(pledgeId: number) {
    if (this.busy.has(pledgeId)) return;
    this.busy.add(pledgeId);
    try {
      for (let i = 0; i < 5; i++) {
        const before = this.pledge(pledgeId);
        if (!before || TERMINAL_PLEDGE.has(before.state)) return;
        await this.step(before);
        const after = this.pledge(pledgeId);
        if (!after || after.state === before.state) return;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!(e instanceof TransitionError)) this.log.error("step failed", { pledge: pledgeId, error: msg });
      this.later(pledgeId, Date.now() + 5000);
    } finally {
      this.busy.delete(pledgeId);
    }
  }

  async step(p: PledgeRow) {
    switch (p.state) {
      case "CREATED":
        return this.created(p);
      case "AWAITING_PAYMENT":
        return this.awaitingPayment(p);
      case "HELD":
        return this.held(p);
      case "PAYING_OUT":
        return this.payingOut(p);
      case "PAID_OUT":
        return this.paidOut(p);
      case "RELEASING":
        return this.releasing(p);
    }
  }

  // The API stored the pledge but we don't know if fnn created the invoice.
  private async created(p: PledgeRow) {
    const inv = await this.fiber.getInvoice(p.payment_hash);
    if (inv) {
      const expiresAt = inv.invoice.timestampMs + (inv.invoice.expirySec ?? this.cfg.invoiceExpirySec) * 1000;
      movePledge(this.db, p.id, "CREATED", "AWAITING_PAYMENT", "reconciler", { adopted: inv.address }, {
        hub_invoice: inv.address,
        invoice_expires_at: expiresAt,
      });
      return;
    }
    // Give a slow new_invoice call time to return before giving up on it.
    if (Date.now() - p.created_at < 60_000) return this.later(p.id, p.created_at + 60_000);
    this.abandon(p, "CREATED", "reconciler", { reason: "invoice never created" });
  }

  private async awaitingPayment(p: PledgeRow) {
    const inv = await this.fiber.getInvoice(p.payment_hash);
    const status = inv?.status ?? null;
    if (status === "Received") {
      // fnn holds a Received payment until near the TLC expiry the buyer's node chose,
      // not the invoice expiry (E5 finding 2). Read it from the channel.
      const holdExpiresAt = await this.tlcExpiry(p.payment_hash);
      if (holdExpiresAt == null) return this.later(p.id, Date.now() + this.cfg.pollMs);
      const req = this.request(p.request_id);
      if (req.kind === "pooled") return this.heldPooled(p, req, holdExpiresAt);
      // I3 and I9: the deadline ends early enough that a delivery made just before it can
      // still be paid out, and an unanswered request is released well before the hold ends.
      // The window starts once the payment is held, not when the request was made; the
      // request row stores created_at + window, so the difference is the window.
      const window = req.delivery_deadline - req.created_at;
      const deadline = Math.min(Date.now() + window, holdExpiresAt - Math.max(this.cfg.payoutMarginMs, this.cfg.releaseMarginMs));
      tx(this.db, () => {
        movePledge(this.db, p.id, "AWAITING_PAYMENT", "HELD", "poller", { hold_expires_at: holdExpiresAt }, {
          held_at: Date.now(),
          hold_expires_at: holdExpiresAt,
          next_check_at: 0,
        });
        moveRequest(this.db, req.id, "AWAITING_PAYMENT", "OPEN", "poller", undefined, { delivery_deadline: deadline });
      });
      return;
    }
    if (status === "Expired" || status === "Cancelled" || status === null) {
      this.abandon(p, "AWAITING_PAYMENT", "poller", { invoice_status: status });
      return;
    }
    if (status === "Paid") {
      // Impossible without a preimage; never settle or release on our own here.
      this.log.error("hub invoice Paid while awaiting payment", { pledge: p.id });
      return this.later(p.id, Date.now() + 60_000);
    }
    // Still Open. After expiry plus a grace period, cancel so a late payment can't land.
    // A pool that closed or started delivering takes no more money: cancel at once.
    const req = this.request(p.request_id);
    const poolShut = req.kind === "pooled" && req.state !== "AWAITING_PAYMENT" && !POOL_OPEN.has(req.state);
    if (poolShut || (p.invoice_expires_at && Date.now() > p.invoice_expires_at + 30_000)) {
      await this.fiber.cancelInvoice(p.payment_hash).catch(() => {});
      return this.later(p.id, Date.now() + this.cfg.pollMs);
    }
    this.later(p.id, Date.now() + this.cfg.pollMs);
  }

  private async held(p: PledgeRow) {
    const req = this.request(p.request_id);
    const now = Date.now();
    const holdGuard = p.hold_expires_at != null && p.hold_expires_at - now <= this.cfg.releaseMarginMs;
    if (req.kind === "pooled") return this.heldInPool(p, req, holdGuard);
    if (now >= req.delivery_deadline || holdGuard) {
      tx(this.db, () => {
        movePledge(this.db, p.id, "HELD", "RELEASING", "scheduler", undefined, {
          release_reason: holdGuard ? "hold_expiry" : "deadline",
          next_check_at: 0,
        });
        moveRequest(this.db, req.id, "OPEN", "RELEASED", "scheduler", { reason: "deadline" }, { closed_at: now });
      });
      return;
    }
    // A circle backup has no invoice on the hub's node to watch.
    if (p.funded_by === "hub") return this.later(p.id, Math.min(req.delivery_deadline, now + this.cfg.heldPollMs));
    // Someone cancelled on the node directly: follow it.
    const inv = await this.fiber.getInvoice(p.payment_hash);
    if (inv && inv.status !== "Received") {
      this.log.error("held pledge's invoice changed on the node", { pledge: p.id, status: inv.status });
      if (inv.status === "Cancelled" || inv.status === "Expired") {
        tx(this.db, () => {
          movePledge(this.db, p.id, "HELD", "RELEASING", "reconciler", { invoice_status: inv.status }, { release_reason: "node_cancelled" });
          moveRequest(this.db, req.id, "OPEN", "RELEASED", "reconciler", undefined, { closed_at: now });
        });
        return;
      }
    }
    this.later(p.id, Math.min(req.delivery_deadline, now + this.cfg.heldPollMs));
  }

  private async payingOut(p: PledgeRow) {
    const pay = await this.fiber.getPayment(p.payment_hash);

    if (pay?.status === "Success") {
      // I2: the preimage comes only from a successful payout, and must match H.
      if (!pay.preimage || paymentHashOf(pay.preimage) !== p.payment_hash) {
        this.log.error("payout succeeded without a matching preimage", { pledge: p.id });
        return this.later(p.id, Date.now() + 60_000);
      }
      movePledge(this.db, p.id, "PAYING_OUT", "PAID_OUT", "poller", { fee: pay.feeShannons }, {
        preimage: pay.preimage,
        next_check_at: 0,
      });
      return;
    }
    if (pay?.status === "Created" || pay?.status === "Inflight") return this.later(p.id, Date.now() + this.cfg.pollMs);

    // Not sent yet, or failed. Only now is it safe to release (I6).
    const lastError = pay?.failedError ?? p.payout_error;
    // The payout TLC must expire before the buyer's hold fails by itself, or a payee holding it
    // to the end gets paid while the buyer's payment returns. fnn needs the cap ≥ final delta + 4 h.
    const finalDelta = (await this.fiber.parseInvoice(p.payout_invoice!)).finalExpiryDeltaMs ?? DEFAULT_FINAL_EXPIRY_DELTA_MS;
    const marginLeft = p.hold_expires_at != null && p.hold_expires_at - Date.now() > Math.max(this.cfg.payoutMarginMs, payoutNeedMs(this.cfg, finalDelta));
    if (p.payout_attempts >= this.cfg.maxPayoutAttempts || !marginLeft) {
      const req = this.request(p.request_id);
      tx(this.db, () => {
        movePledge(this.db, p.id, "PAYING_OUT", "RELEASING", "poller", { error: lastError, attempts: p.payout_attempts }, {
          release_reason: "payout_failed",
          next_check_at: 0,
        });
        // In a pool one failed payout releases one backer; the rest carry on.
        if (req.kind === "pooled") reconcilePool(this.db, this.cfg, req.id, "poller");
        else moveRequest(this.db, req.id, "DELIVERING", "RELEASED", "poller", { reason: "payout_failed" }, { closed_at: Date.now() });
      });
      return;
    }

    // Count the attempt before sending, so a crash mid-call can't cause unbounded retries.
    this.db.prepare("update pledges set payout_attempts = payout_attempts + 1 where id = ? and state = 'PAYING_OUT'").run(p.id);
    try {
      await this.fiber.sendPayment(p.payout_invoice!, this.cfg.payoutTimeoutSec, { tlcExpiryLimitMs: payoutTlcLimitMs(this.cfg, p.hold_expires_at!) });
      this.later(p.id, Date.now() + 500);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.info("payout refused", { pledge: p.id, attempt: p.payout_attempts + 1, error: msg });
      this.db.prepare("update pledges set payout_error = ? where id = ?").run(msg, p.id);
      this.later(p.id, Date.now() + 2000 * (p.payout_attempts + 1));
    }
  }

  private async paidOut(p: PledgeRow) {
    // A circle backup has no buyer invoice to settle: the hub paid from a kept promise.
    if (p.funded_by !== "hub") {
      try {
        await this.fiber.settleInvoice(p.payment_hash, p.preimage!);
      } catch (e) {
        // fnn settles by itself once it knows the preimage (E1 finding 2).
        if (!(e instanceof FiberRpcError && /already paid/i.test(e.message))) throw e;
      }
      const inv = await this.fiber.getInvoice(p.payment_hash);
      if (inv?.status !== "Paid") return this.later(p.id, Date.now() + this.cfg.pollMs);
    }
    const req = this.request(p.request_id);
    const now = Date.now();
    tx(this.db, () => {
      movePledge(this.db, p.id, "PAID_OUT", "SETTLED", "poller", undefined, { settled_at: now });
      if (req.kind === "pooled") reconcilePool(this.db, this.cfg, req.id, "poller", now);
      else moveRequest(this.db, req.id, "DELIVERING", "DELIVERED", "poller", undefined, { delivered_at: now, closed_at: now });
      this.burnSlot(p.id);
    });
  }

  private async releasing(p: PledgeRow) {
    const inv = p.funded_by === "hub" ? null : await this.fiber.getInvoice(p.payment_hash);
    const status = inv?.status ?? null;
    if (status === "Cancelled" || status === "Expired" || status === null) {
      tx(this.db, () => {
        movePledge(this.db, p.id, "RELEASING", "RELEASED", "poller", { invoice_status: status }, { released_at: Date.now() });
        this.burnSlot(p.id);
        reconcilePool(this.db, this.cfg, p.request_id, "poller");
      });
      return;
    }
    if (status === "Paid") {
      this.log.error("releasing pledge was settled on the node", { pledge: p.id });
      return this.later(p.id, Date.now() + 60_000);
    }
    try {
      await this.fiber.cancelInvoice(p.payment_hash);
    } catch (e) {
      // "preimage already exists" means a payout went through; that must never happen here (I6).
      this.log.error("cancel_invoice failed", { pledge: p.id, error: e instanceof Error ? e.message : String(e) });
      return this.later(p.id, Date.now() + 10_000);
    }
    this.later(p.id, Date.now() + this.cfg.pollMs);
  }

  // ---------- pooled ----------

  /** A backer's payment arrived. If the pool still takes money it counts; otherwise it goes straight back. */
  private heldPooled(p: PledgeRow, req: RequestRow, holdExpiresAt: number) {
    const open = req.state === "AWAITING_PAYMENT" || POOL_OPEN.has(req.state);
    tx(this.db, () => {
      movePledge(this.db, p.id, "AWAITING_PAYMENT", "HELD", "poller", { hold_expires_at: holdExpiresAt }, {
        held_at: Date.now(),
        hold_expires_at: holdExpiresAt,
        next_check_at: 0,
      });
      if (open) reconcilePool(this.db, this.cfg, req.id, "poller");
      else movePledge(this.db, p.id, "HELD", "RELEASING", "poller", { request_state: req.state }, { release_reason: "closed", next_check_at: 0 });
    });
  }

  /** Request deadlines are swept in sweepPools; a held pledge only watches its own hold. */
  private async heldInPool(p: PledgeRow, req: RequestRow, holdGuard: boolean) {
    const now = Date.now();
    let release: string | null = holdGuard ? "hold_expiry" : null;
    if (!release) {
      const inv = await this.fiber.getInvoice(p.payment_hash);
      if (inv && (inv.status === "Cancelled" || inv.status === "Expired")) {
        this.log.error("held pledge's invoice changed on the node", { pledge: p.id, status: inv.status });
        release = "node_cancelled";
      }
    }
    if (release) {
      tx(this.db, () => {
        movePledge(this.db, p.id, "HELD", "RELEASING", holdGuard ? "scheduler" : "reconciler", undefined, { release_reason: release, next_check_at: 0 });
        reconcilePool(this.db, this.cfg, req.id, "scheduler", now);
      });
      return;
    }
    const guardAt = p.hold_expires_at != null ? p.hold_expires_at - this.cfg.releaseMarginMs : now + this.cfg.heldPollMs;
    this.later(p.id, Math.min(guardAt, now + this.cfg.heldPollMs));
  }

  // ---------- helpers ----------

  private abandon(p: PledgeRow, from: "CREATED" | "AWAITING_PAYMENT", cause: Cause, detail: unknown) {
    tx(this.db, () => {
      movePledge(this.db, p.id, from, "ABANDONED", cause, detail);
      // A pool's request is abandoned only if its starter never paid; a later backer's unpaid
      // pledge just drops out.
      if (this.request(p.request_id).kind === "pooled") reconcilePool(this.db, this.cfg, p.request_id, cause);
      else moveRequest(this.db, p.request_id, "AWAITING_PAYMENT", "ABANDONED", cause, undefined, { closed_at: Date.now() });
      this.burnSlot(p.id);
    });
  }

  private async tlcExpiry(paymentHash: string): Promise<number | null> {
    let min: number | null = null;
    for (const c of await this.fiber.listChannels())
      for (const t of c.pendingTlcs)
        if (t.paymentHash === paymentHash && (min == null || t.expiryMs < min)) min = t.expiryMs;
    return min;
  }

  private burnSlot(pledgeId: number) {
    this.db.prepare("update hash_slots set status = 'burned' where pledge_id = ?").run(pledgeId);
  }

  private later(pledgeId: number, at: number) {
    this.db.prepare("update pledges set next_check_at = ? where id = ?").run(at, pledgeId);
  }

  private pledge(id: number) {
    return this.db.prepare("select * from pledges where id = ?").get(id) as unknown as PledgeRow | undefined;
  }

  private request(id: number) {
    return this.db.prepare("select * from requests where id = ?").get(id) as unknown as RequestRow;
  }
}
