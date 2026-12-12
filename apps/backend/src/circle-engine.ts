// The only place that changes circle or promise state (deliverables/29 §2.4, §4.7). Like
// engine.ts: every change is checked against the allowed transitions and written to `events`
// in the same transaction.
import { type Db, tx } from "./db.ts";
import { bigintJson, type Cause, TransitionError } from "./engine.ts";

export const CIRCLE_STATES = ["OPEN", "DRAWING", "MAKING", "BACKUP", "WAITING", "OPENED", "CANCELLED"] as const;
export type CircleState = (typeof CIRCLE_STATES)[number];

const CIRCLE_NEXT: Record<CircleState, CircleState[]> = {
  // Letters circles skip the draw.
  OPEN: ["DRAWING", "MAKING", "CANCELLED"],
  DRAWING: ["MAKING", "CANCELLED"],
  MAKING: ["BACKUP", "WAITING"],
  BACKUP: ["WAITING"],
  WAITING: ["OPENED"],
  OPENED: [],
  CANCELLED: [],
};

export const PROMISE_STATES = [
  "CREATED", "AWAITING_PAYMENT", "HELD", "RETURNING", "RETURNED", "KEEPING", "KEPT", "PAYING_ON", "PAID_ON", "ABANDONED",
] as const;
export type PromiseState = (typeof PROMISE_STATES)[number];

export const TERMINAL_PROMISE: ReadonlySet<PromiseState> = new Set(["RETURNED", "PAID_ON", "ABANDONED"]);

const PROMISE_NEXT: Record<PromiseState, PromiseState[]> = {
  CREATED: ["AWAITING_PAYMENT", "ABANDONED"],
  AWAITING_PAYMENT: ["HELD", "ABANDONED"],
  // P1: KEEPING only when the member has no piece when sealing closes.
  HELD: ["RETURNING", "KEEPING"],
  RETURNING: ["RETURNED"],
  // RETURNED from KEEPING only if the hold lapsed on the node before it could be settled.
  KEEPING: ["KEPT", "RETURNED"],
  // A kept promise is paid on to a backup maker, the person waiting or the pot.
  KEPT: ["PAYING_ON"],
  PAYING_ON: ["PAID_ON", "KEPT"],
  RETURNED: [],
  PAID_ON: [],
  ABANDONED: [],
};

type Patch = Record<string, string | number | bigint | null>;
const COLUMN = /^[a-z][a-z0-9_]*$/;

function move(db: Db, table: "circles" | "promises", entity: "circle" | "promise", allowed: Record<string, string[]>, id: number, from: string, to: string, cause: Cause, detail?: unknown, patch: Patch = {}) {
  if (!allowed[from]?.includes(to)) throw new TransitionError(`${entity} ${id}: ${from} -> ${to} is not allowed`, from);
  tx(db, () => {
    const cols = Object.keys(patch);
    for (const c of cols) if (!COLUMN.test(c)) throw new Error(`bad column ${c}`);
    const set = ["state = ?", ...cols.map((c) => `${c} = ?`)].join(", ");
    const values = cols.map((c) => (typeof patch[c] === "bigint" ? patch[c]!.toString() : patch[c]));
    const r = db.prepare(`update ${table} set ${set} where id = ? and state = ?`).run(to, ...values, id, from);
    if (r.changes !== 1) {
      const row = db.prepare(`select state from ${table} where id = ?`).get(id) as { state: string } | undefined;
      throw new TransitionError(`${entity} ${id}: expected ${from}, found ${row?.state ?? "nothing"}`, row?.state ?? null);
    }
    db.prepare("insert into events (entity, entity_id, from_state, to_state, cause, detail, at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(entity, id, from, to, cause, detail === undefined ? null : JSON.stringify(detail, bigintJson), Date.now());
  });
}

export const moveCircle = (db: Db, id: number, from: CircleState, to: CircleState, cause: Cause, detail?: unknown, patch?: Patch) =>
  move(db, "circles", "circle", CIRCLE_NEXT, id, from, to, cause, detail, patch);

export const movePromise = (db: Db, id: number, from: PromiseState, to: PromiseState, cause: Cause, detail?: unknown, patch?: Patch) =>
  move(db, "promises", "promise", PROMISE_NEXT, id, from, to, cause, detail, patch);

/** Notes something that happened to a circle without changing its state (a new draw attempt, a member removed). */
export function noteCircle(db: Db, id: number, state: CircleState, cause: Cause, detail: unknown) {
  db.prepare("insert into events (entity, entity_id, from_state, to_state, cause, detail, at) values ('circle', ?, ?, ?, ?, ?, ?)")
    .run(id, state, state, cause, JSON.stringify(detail, bigintJson), Date.now());
}
