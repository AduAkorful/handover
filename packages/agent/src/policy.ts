// Spending limits for an agent that pays on its own. The person who runs the agent sets
// them; the agent can read them but not change them (no tool does).
//
// What counts against a limit: money the agent has committed and not got back. That is a
// payment sent but not yet held, a held one, and one paid out to the deliverer. A request
// that is released (declined, missed its deadline, goal missed) stops counting, so a
// deliverer who never delivers costs the agent nothing but time.
//
// Every limit is checked before the agent asks the hub for an invoice, and again before it
// pays, inside one lock, so two tool calls at once can't both squeeze under a limit.

export const SHANNONS_PER_CKB = 1_0000_0000n;
const CKB_DECIMALS = 8;

export interface SpendingPolicy {
  /** Most one request or pledge may cost, in shannons. */
  maxPerRequest: bigint;
  /** Most committed in any 24 hours, in shannons. */
  maxPerDay: bigint;
  /** Most committed over the agent's life, in shannons. */
  maxTotal: bigint;
  /** Most requests waiting on a deliverer at once. */
  maxOpen: number;
  /** Deliverer handles the agent may pay. Empty: any deliverer. */
  allowedHandles: string[];
}

export const DEFAULT_POLICY: SpendingPolicy = {
  maxPerRequest: 100n * SHANNONS_PER_CKB,
  maxPerDay: 500n * SHANNONS_PER_CKB,
  maxTotal: 1000n * SHANNONS_PER_CKB,
  maxOpen: 5,
  allowedHandles: [],
};

/** "12.5" → 1_250_000_000n. Refuses more than 8 decimals, signs, exponents and junk. */
export function parseCkb(s: string | number): bigint {
  const str = String(s).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(str);
  if (!m) throw new Error(`not a CKB amount: ${JSON.stringify(s)}`);
  const frac = m[2] ?? "";
  if (frac.length > CKB_DECIMALS) throw new Error(`CKB has at most ${CKB_DECIMALS} decimals: ${str}`);
  return BigInt(m[1]) * SHANNONS_PER_CKB + BigInt(frac.padEnd(CKB_DECIMALS, "0"));
}

export function formatCkb(shannons: bigint | string): string {
  const v = BigInt(shannons);
  const whole = v / SHANNONS_PER_CKB;
  const frac = (v % SHANNONS_PER_CKB).toString().padStart(CKB_DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Reads limits from the environment (amounts in CKB). Unset values keep the defaults. */
export function policyFromEnv(env: Record<string, string | undefined>): SpendingPolicy {
  const p = { ...DEFAULT_POLICY };
  if (env.HANDOVER_MAX_PER_REQUEST_CKB) p.maxPerRequest = parseCkb(env.HANDOVER_MAX_PER_REQUEST_CKB);
  if (env.HANDOVER_MAX_PER_DAY_CKB) p.maxPerDay = parseCkb(env.HANDOVER_MAX_PER_DAY_CKB);
  if (env.HANDOVER_MAX_TOTAL_CKB) p.maxTotal = parseCkb(env.HANDOVER_MAX_TOTAL_CKB);
  if (env.HANDOVER_MAX_OPEN) {
    p.maxOpen = Number(env.HANDOVER_MAX_OPEN);
    if (!Number.isInteger(p.maxOpen) || p.maxOpen < 1) throw new Error("HANDOVER_MAX_OPEN must be a whole number of at least 1");
  }
  if (env.HANDOVER_ALLOWED_HANDLES)
    p.allowedHandles = env.HANDOVER_ALLOWED_HANDLES.split(",").map((h) => h.trim().replace(/^@/, "")).filter(Boolean);
  if (p.maxPerRequest > p.maxPerDay || p.maxPerDay > p.maxTotal)
    throw new Error("limits must satisfy per request ≤ per day ≤ total");
  return p;
}

/**
 * reserved: payment sent or about to be, not yet seen held.
 * held: the hub holds it; it comes back if nothing is delivered.
 * spent: paid out to the deliverer.
 * returned: released or never paid; no longer counts.
 */
export type LedgerState = "reserved" | "held" | "spent" | "returned";

export interface LedgerEntry {
  requestId: number;
  paymentHash: string;
  handle: string;
  amount: string;
  at: number;
  state: LedgerState;
}

export const COMMITTED: ReadonlySet<LedgerState> = new Set(["reserved", "held", "spent"]);
export const OPEN: ReadonlySet<LedgerState> = new Set(["reserved", "held"]);
const DAY_MS = 24 * 3600_000;

export interface Usage {
  committedTotal: bigint;
  committedToday: bigint;
  spent: bigint;
  held: bigint;
  open: number;
}

export function usage(entries: LedgerEntry[], now = Date.now()): Usage {
  const u: Usage = { committedTotal: 0n, committedToday: 0n, spent: 0n, held: 0n, open: 0 };
  for (const e of entries) {
    if (!COMMITTED.has(e.state)) continue;
    const a = BigInt(e.amount);
    u.committedTotal += a;
    if (e.at > now - DAY_MS) u.committedToday += a;
    if (e.state === "spent") u.spent += a;
    else {
      u.held += a;
      u.open++;
    }
  }
  return u;
}

/** Why this payment is not allowed, or null if it is. */
export function refusal(p: SpendingPolicy, entries: LedgerEntry[], handle: string, amount: bigint, now = Date.now()): string | null {
  if (amount <= 0n) return "amount must be more than zero";
  if (p.allowedHandles.length && !p.allowedHandles.includes(handle))
    return `@${handle} is not on this agent's list of deliverers it may pay (${p.allowedHandles.map((h) => "@" + h).join(", ")})`;
  if (amount > p.maxPerRequest) return `costs ${formatCkb(amount)} CKB; the limit per request is ${formatCkb(p.maxPerRequest)} CKB`;
  const u = usage(entries, now);
  if (u.open >= p.maxOpen) return `already ${u.open} requests waiting on deliverers; the limit is ${p.maxOpen}`;
  if (u.committedToday + amount > p.maxPerDay)
    return `would bring the last 24 hours to ${formatCkb(u.committedToday + amount)} CKB; the daily limit is ${formatCkb(p.maxPerDay)} CKB`;
  if (u.committedTotal + amount > p.maxTotal)
    return `would bring the total to ${formatCkb(u.committedTotal + amount)} CKB; the overall limit is ${formatCkb(p.maxTotal)} CKB`;
  return null;
}
