// The only place that changes request or pledge state (plans/architecture.md §4).
// Every change is checked against the allowed-transition table and written to
// `events` in the same transaction as the state change.
import { type Db, tx } from "./db.ts";

export const PLEDGE_STATES = [
  "CREATED", "AWAITING_PAYMENT", "HELD", "PAYING_OUT", "PAID_OUT", "SETTLED", "RELEASING", "RELEASED", "ABANDONED",
] as const;
export type PledgeState = (typeof PLEDGE_STATES)[number];

export const REQUEST_STATES = [
  "AWAITING_PAYMENT", "OPEN", "COLLECTING", "FUNDED", "DELIVERING", "DELIVERED", "RELEASED", "GOAL_MISSED", "ABANDONED",
] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

export const TERMINAL_PLEDGE: ReadonlySet<PledgeState> = new Set(["SETTLED", "RELEASED", "ABANDONED"]);

const PLEDGE_NEXT: Record<PledgeState, PledgeState[]> = {
  CREATED: ["AWAITING_PAYMENT", "ABANDONED"],
  AWAITING_PAYMENT: ["HELD", "ABANDONED"],
  HELD: ["PAYING_OUT", "RELEASING"],
  // I6: a pledge leaves PAYING_OUT only once the payout has succeeded or definitively failed.
  PAYING_OUT: ["PAID_OUT", "RELEASING"],
  PAID_OUT: ["SETTLED"],
  RELEASING: ["RELEASED"],
  SETTLED: [],
  RELEASED: [],
  ABANDONED: [],
};

export type RequestKind = "single" | "pooled";

export const TERMINAL_REQUEST: ReadonlySet<RequestState> = new Set(["DELIVERED", "RELEASED", "GOAL_MISSED", "ABANDONED"]);

// One pledge: the request follows it.
const SINGLE_NEXT: Partial<Record<RequestState, RequestState[]>> = {
  AWAITING_PAYMENT: ["OPEN", "ABANDONED"],
  OPEN: ["DELIVERING", "RELEASED"],
  DELIVERING: ["DELIVERED", "RELEASED"],
};

// Many pledges (architecture §4.2). AWAITING_PAYMENT is the starter's pledge before it is held,
// so an unpaid pool never shows up as open to others. DELIVERING ends RELEASED only if no payout settled.
const POOLED_NEXT: Partial<Record<RequestState, RequestState[]>> = {
  AWAITING_PAYMENT: ["COLLECTING", "ABANDONED"],
  COLLECTING: ["FUNDED", "GOAL_MISSED", "RELEASED"],
  FUNDED: ["COLLECTING", "DELIVERING", "RELEASED"],
  DELIVERING: ["DELIVERED", "RELEASED"],
};

const REQUEST_NEXT: Record<RequestKind, Partial<Record<RequestState, RequestState[]>>> = { single: SINGLE_NEXT, pooled: POOLED_NEXT };

export type Cause = "api" | "poller" | "scheduler" | "reconciler";

export class TransitionError extends Error {
  readonly current: string | null;
  constructor(message: string, current: string | null) {
    super(message);
    this.current = current;
  }
}

type Patch = Record<string, string | number | bigint | null>;

const COLUMN = /^[a-z][a-z0-9_]*$/;

function move(
  db: Db,
  table: "pledges" | "requests",
  entity: "pledge" | "request",
  allowed: Partial<Record<string, string[]>>,
  id: number,
  from: string,
  to: string,
  cause: Cause,
  detail?: unknown,
  patch: Patch = {},
): void {
  if (!allowed[from]?.includes(to)) throw new TransitionError(`${entity} ${id}: ${from} -> ${to} is not allowed`, from);
  tx(db, () => {
    const cols = Object.keys(patch);
    for (const c of cols) if (!COLUMN.test(c)) throw new Error(`bad column ${c}`);
    const set = ["state = ?", ...cols.map((c) => `${c} = ?`)].join(", ");
    const values = cols.map((c) => {
      const v = patch[c];
      return typeof v === "bigint" ? v.toString() : v;
    });
    // The WHERE on the old state makes concurrent transitions lose cleanly.
    const r = db.prepare(`update ${table} set ${set} where id = ? and state = ?`).run(to, ...values, id, from);
    if (r.changes !== 1) {
      const row = db.prepare(`select state from ${table} where id = ?`).get(id) as { state: string } | undefined;
      throw new TransitionError(`${entity} ${id}: expected ${from}, found ${row?.state ?? "nothing"}`, row?.state ?? null);
    }
    db.prepare("insert into events (entity, entity_id, from_state, to_state, cause, detail, at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(entity, id, from, to, cause, detail === undefined ? null : JSON.stringify(detail, bigintJson), Date.now());
  });
}

export function movePledge(db: Db, id: number, from: PledgeState, to: PledgeState, cause: Cause, detail?: unknown, patch?: Patch) {
  move(db, "pledges", "pledge", PLEDGE_NEXT, id, from, to, cause, detail, patch);
}

export function moveRequest(db: Db, id: number, from: RequestState, to: RequestState, cause: Cause, detail?: unknown, patch?: Patch) {
  const row = db.prepare("select kind from requests where id = ?").get(id) as { kind: RequestKind } | undefined;
  if (!row) throw new TransitionError(`request ${id}: not found`, null);
  move(db, "requests", "request", REQUEST_NEXT[row.kind], id, from, to, cause, detail, patch);
}

export function recordCreated(db: Db, entity: "pledge" | "request" | "circle" | "promise", id: number, state: string, cause: Cause, detail?: unknown) {
  db.prepare("insert into events (entity, entity_id, from_state, to_state, cause, detail, at) values (?, ?, null, ?, ?, ?, ?)")
    .run(entity, id, state, cause, detail === undefined ? null : JSON.stringify(detail, bigintJson), Date.now());
}

export function bigintJson(_k: string, v: unknown) {
  return typeof v === "bigint" ? v.toString() : v;
}
