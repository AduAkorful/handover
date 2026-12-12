// Moves circles through their dates and promises through the hub node (deliverables/29 §5.3).
// Like driver.ts it is poller, scheduler and reconciler in one: each step reads what is true
// now and does the next safe thing, so it is also what runs after a restart.
import { FiberRpcError, HOLD_AUTO_FAIL_MS } from "../../../packages/fiber-rpc/src/index.ts";
import { movePromise, TERMINAL_PROMISE } from "./circle-engine.ts";
import { type CircleRow, type CircleService, DRAW_TIMEOUT_MS, type HatWriter, type MemberRow, type PayoutRow, type PromiseRow } from "./circles.ts";
import { tx } from "./db.ts";
import { TransitionError } from "./engine.ts";
import { toHex } from "../../../packages/crypto/src/handover.ts";
import type { Logger } from "./types.ts";

const HOUR = 3600_000;
/** CKB testnet makes a block about every 10 seconds: look at a sent record about that often. */
const HAT_CHECK_MS = 10_000;
const HAT_RETRY_MS = 30_000;
const ACTIVE_CIRCLE = "('OPEN', 'DRAWING', 'MAKING', 'BACKUP', 'WAITING')";
// KEPT and PAYING_ON move with backups and payouts, swept separately in tick().
const ACTIVE_PROMISE = "('CREATED', 'AWAITING_PAYMENT', 'HELD', 'RETURNING', 'KEEPING')";

export class CircleDriver {
  readonly svc: CircleService;
  readonly hat: HatWriter;
  readonly log: Logger;
  private busyCircles = new Set<number>();
  private busyPromises = new Set<number>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(svc: CircleService, hat: HatWriter, log: Logger) {
    this.svc = svc;
    this.hat = hat;
    this.log = log;
    svc.onPromise = (id) => void this.runPromise(id);
    svc.onCircle = (id) => void this.runCircle(id);
  }

  private get db() {
    return this.svc.db;
  }
  private get cfg() {
    return this.svc.cfg;
  }
  private get fiber() {
    return this.svc.fiber;
  }
  private now() {
    return this.svc.now();
  }

  start() {
    if (this.timer) return;
    const loop = async () => {
      if (!this.running) {
        this.running = true;
        try {
          await this.tick();
        } catch (e) {
          this.log.error("circle tick failed", { error: String(e) });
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

  async tick(now = this.now()) {
    // Promises first: a payment that arrived just before sign-ups close should count.
    const promises = this.db.prepare(`select id from promises where state in ${ACTIVE_PROMISE} and next_check_at <= ? order by next_check_at limit 100`)
      .all(now) as { id: number }[];
    await Promise.all(promises.map((r) => this.runPromise(r.id)));
    const circles = this.db.prepare(`select id from circles where state in ${ACTIVE_CIRCLE} and next_check_at <= ? order by next_check_at limit 50`)
      .all(now) as { id: number }[];
    for (const r of circles) await this.runCircle(r.id);
    // A circle step may have moved promises (kept, returned): step them in the same tick.
    const moved = this.db.prepare(`select id from promises where state in ('RETURNING', 'KEEPING') and next_check_at <= ?`).all(now) as { id: number }[];
    await Promise.all(moved.map((r) => this.runPromise(r.id)));
    // A backup is a request in the pay-on-delivery engine; its driver moves it, this one follows.
    const backups = this.db.prepare("select * from promises where state = 'PAYING_ON' and paid_on_to like 'backup:%'").all() as unknown as PromiseRow[];
    for (const p of backups) this.svc.backupEnded(p);
    const payouts = this.db.prepare("select id from payouts where state in ('SENDING', 'SENT') and next_check_at <= ? limit 50").all(now) as { id: number }[];
    for (const r of payouts) await this.runPayout(r.id);
  }

  // ---------- helpers ----------

  /** The hub must settle or cancel before this: the hold fails by itself HOLD_AUTO_FAIL before the TLC expires. */
  private settleBy(holdExpiresAt: number) {
    return holdExpiresAt - HOLD_AUTO_FAIL_MS - this.cfg.releaseMarginMs;
  }

  private async tlcExpiry(paymentHash: string): Promise<number | null> {
    let min: number | null = null;
    for (const ch of await this.fiber.listChannels())
      for (const t of ch.pendingTlcs) if (t.paymentHash === paymentHash && (min == null || t.expiryMs < min)) min = t.expiryMs;
    return min;
  }

  private laterCircle(id: number, at: number) {
    this.db.prepare("update circles set next_check_at = ? where id = ?").run(at, id);
  }

  private laterPromise(id: number, at: number) {
    this.db.prepare("update promises set next_check_at = ? where id = ?").run(at, id);
  }

  private circle(id: number) {
    return this.db.prepare("select * from circles where id = ?").get(id) as unknown as CircleRow | undefined;
  }

  private circleOf(p: PromiseRow) {
    return this.circle(p.circle_id)!;
  }

  private member(id: number) {
    return this.db.prepare("select * from members where id = ?").get(id) as unknown as MemberRow;
  }

  private promise(id: number) {
    return this.db.prepare("select * from promises where id = ?").get(id) as unknown as PromiseRow | undefined;
  }
}
