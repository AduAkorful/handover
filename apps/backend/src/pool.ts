// Pooled requests (architecture §4.2): many pledges, one delivery. Each pledge moves on its
// own (held, paid out, settled, released); the request's state is worked out from them here.
// Both the API and the driver call these inside the same transaction as the pledge change.
import { type Db, tx } from "./db.ts";
import { type Cause, movePledge, moveRequest, type RequestState, TERMINAL_PLEDGE } from "./engine.ts";
import type { HubConfig, PledgeRow, RequestRow } from "./types.ts";

/** Pledges whose money counts toward the goal: held, or on the way to the deliverer. */
export const COUNTED: ReadonlySet<string> = new Set(["HELD", "PAYING_OUT", "PAID_OUT", "SETTLED"]);

/** Pool states in which a backer may join, leave, or the deliverer may decline. */
export const POOL_OPEN: ReadonlySet<RequestState> = new Set(["COLLECTING", "FUNDED"]);

type Margins = Pick<HubConfig, "payoutMarginMs" | "releaseMarginMs">;

export function poolPledges(db: Db, requestId: number): PledgeRow[] {
  return db.prepare("select * from pledges where request_id = ? order by id").all(requestId) as unknown as PledgeRow[];
}

export function poolTotals(pledges: PledgeRow[]) {
  let pledged = 0n, held = 0n, backers = 0, settled = 0, released = 0;
  for (const p of pledges) {
    if (COUNTED.has(p.state)) {
      pledged += BigInt(p.amount);
      backers++;
    }
    if (p.state === "HELD") held += BigInt(p.amount);
    if (p.state === "SETTLED") settled++;
    if (p.state === "RELEASED" || p.state === "RELEASING") released++;
  }
  return { pledged, held, backers, settled, released };
}

/** While collecting, the deadline is an upper bound: funding deadline plus the window. */
export const collectingDeadline = (req: RequestRow) => req.funding_deadline! + req.delivery_window! * 1000;

/**
 * Brings the request's state in line with its pledges. Safe to call any time; does nothing
 * for a single request or when nothing changed.
 */
export function reconcilePool(db: Db, cfg: Margins, requestId: number, cause: Cause, now = Date.now()) {
  tx(db, () => {
    for (let i = 0; i < 3; i++) {
      const req = db.prepare("select * from requests where id = ?").get(requestId) as unknown as RequestRow | undefined;
      if (!req || req.kind !== "pooled") return;
      const pledges = poolPledges(db, requestId);
      const { held, settled } = poolTotals(pledges);
      const goal = BigInt(req.goal!);
      const next = decide(req, pledges, held, goal, settled);
      if (!next) return;
      let patch: Record<string, number | null> = {};
      if (next === "FUNDED") {
        // I3/I9 as for a single request: the deadline ends early enough to pay out every held
        // pledge. The window starts now, when the goal is reached.
        const holds = pledges.filter((p) => p.state === "HELD").map((p) => p.hold_expires_at ?? 0);
        const limit = Math.min(...holds) - Math.max(cfg.payoutMarginMs, cfg.releaseMarginMs);
        // A circle's chip-in gift is due by the opening less an hour, whenever the goal is reached.
        const due = req.circle_id != null ? collectingDeadline(req) : now + req.delivery_window! * 1000;
        patch = { delivery_deadline: Math.min(due, limit) };
      } else if (next === "COLLECTING" && req.state === "FUNDED") {
        patch = { delivery_deadline: collectingDeadline(req) };
      } else if (next === "DELIVERED") {
        patch = { delivered_at: now, closed_at: now };
      } else if (next === "RELEASED" || next === "ABANDONED") {
        patch = { closed_at: now };
      }
      moveRequest(db, req.id, req.state, next, cause, { held: held.toString(), goal: goal.toString(), settled }, patch);
    }
  });
}

function decide(req: RequestRow, pledges: PledgeRow[], held: bigint, goal: bigint, settled: number): RequestState | null {
  switch (req.state) {
    case "AWAITING_PAYMENT":
      if (pledges.some((p) => p.state === "HELD")) return "COLLECTING";
      if (pledges.every((p) => TERMINAL_PLEDGE.has(p.state))) return "ABANDONED";
      return null;
    case "COLLECTING":
      return held >= goal ? "FUNDED" : null;
    case "FUNDED":
      return held < goal ? "COLLECTING" : null;
    case "DELIVERING": {
      // Pledges still waiting for payment when delivery started are closed out separately
      // and never count; the delivery is done when every pledge that was delivered to is.
      const delivered = pledges.filter((p) => p.commitment != null);
      if (!delivered.every((p) => TERMINAL_PLEDGE.has(p.state))) return null;
      return settled > 0 ? "DELIVERED" : "RELEASED";
    }
    default:
      return null;
  }
}

/** Ends a pool that never delivered: the request closes and every held pledge is released. */
export function closePool(
  db: Db, req: RequestRow, to: "GOAL_MISSED" | "RELEASED", reason: string, cause: Cause, now = Date.now(),
): number[] {
  return tx(db, () => {
    moveRequest(db, req.id, req.state, to, cause, { reason }, { closed_at: now });
    const released: number[] = [];
    for (const p of poolPledges(db, req.id)) {
      if (p.state !== "HELD") continue;
      movePledge(db, p.id, "HELD", "RELEASING", cause, { reason }, { release_reason: reason, next_check_at: 0 });
      released.push(p.id);
    }
    return released;
  });
}
