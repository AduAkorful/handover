// Room to be paid. A wallet can only receive what the hub's side of its connection holds, so a new
// one can't be paid at all. The hub answers every connection request itself (its node's auto-accept
// is off) and puts in, beyond the usual reserve, exactly what that wallet's owner is owed right
// then: money already set aside for them. Nothing is guessed, and paying them uses it up.
import type { ChannelDesk, ChannelInfo } from "../../../packages/fiber-rpc/src/index.ts";
import { verify, walletMessage } from "../../../packages/crypto/src/handover.ts";
import type { CircleService, Signed } from "./circles.ts";
import { MAX_SKEW_MS, type Service } from "./service.ts";
import { type Logger, UserError } from "./types.ts";

const CKB = 100_000_000n;
/** What the hub's own side must keep in a connection; none of it can be paid out. */
const RESERVE = 100n * CKB;
/** The funding transaction's change has to be a cell of its own, plus its fee. */
const CHANGE = 62n * CKB;
const TICK_MS = 1000;
const PUBKEY = /^0[23][0-9a-f]{64}$/, SIG = /^0x[0-9a-f]{128}$/;
/** Open, or signed and about to be. One still being agreed can fall through, so it isn't counted. */
const LIVE = /^(ChannelReady|AwaitingChannelReady|AwaitingTxSignatures)$/;

type Owner = { kind: "maker" | "member"; id: number };
/** `owed`: what they'd be paid now. `short`: how much of it their wallet has no room for yet. */
export interface Room { owed: bigint; short: bigint; able: boolean }

/** What these payments still need, given the room in each connection. A payment can't be split across two. */
export function shortfall(owed: bigint[], rooms: bigint[]): bigint {
  const left = [...rooms];
  let short = 0n;
  for (const n of [...owed].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))) {
    // The tightest fit, so a large room isn't used up by a small payment.
    const at = left.reduce((best, r, i) => (r >= n && (best < 0 || r < left[best]) ? i : best), -1);
    if (at < 0) short += n;
    else left[at] -= n;
  }
  return short;
}

export class Rooms {
  private readonly svc: Service;
  private readonly circles: CircleService;
  private readonly desk: ChannelDesk;
  private readonly funds: () => Promise<bigint>;
  private readonly log: Logger;
  private readonly answered = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  /** `funds`: the hub's onchain money, for new connections. */
  constructor(svc: Service, circles: CircleService, desk: ChannelDesk, funds: () => Promise<bigint>, log: Logger) {
    this.svc = svc;
    this.circles = circles;
    this.desk = desk;
    this.funds = funds;
    this.log = log;
  }

  start() {
    const run = async () => {
      try { await this.tick(); } catch (e) { this.log.error("answering connections failed", { error: String(e) }); }
      this.timer = setTimeout(run, TICK_MS);
    };
    void run();
  }
  stop() { clearTimeout(this.timer); }

  /** A maker names their wallet, and hears whether it has room for what they're owed. */
  async forMaker(id: number, p: { pubkey?: unknown; time?: unknown; signature?: unknown }): Promise<Room> {
    const d = this.svc.deliverer(id), pubkey = pub(p.pubkey);
    if (!Number.isSafeInteger(p.time) || Math.abs(Date.now() - (p.time as number)) > MAX_SKEW_MS) throw new UserError("time is missing or more than 2 minutes off", 401);
    if (typeof p.signature !== "string" || !SIG.test(p.signature) || !(await verify(d.signing_public_key, walletMessage({ pubkey, time: p.time as number }), p.signature)))
      throw new UserError("signature doesn't verify", 401);
    return this.name({ kind: "maker", id }, pubkey);
  }

  async forMember(cid: string, s: Signed): Promise<Room> {
    const { memberId, pubkey } = await this.circles.nameWallet(cid, s);
    return this.name({ kind: "member", id: memberId }, pub(pubkey));
  }

  private async name(o: Owner, pubkey: string): Promise<Room> {
    this.svc.db.prepare(
      `insert into wallets (owner_kind, owner_id, pubkey, named_at) values (?, ?, ?, ?)
       on conflict (owner_kind, owner_id) do update set pubkey = excluded.pubkey, named_at = excluded.named_at`,
    ).run(o.kind, o.id, pubkey, Date.now());
    const channels = await this.svc.fiber.listChannels();
    const owed = this.owedTo(pubkey), short = shortfall(owed, roomIn(channels, pubkey));
    // Said before they move any money: a connection made without the room would only lock it up.
    const able = short === 0n || (this.allowed(short, channels) && (await this.funds()) >= short + RESERVE + CHANGE);
    return { owed: owed.reduce((a, b) => a + b, 0n), short, able };
  }

  /** Everyone paid into this wallet counts: one person can be a maker and in several circles. */
  private owedTo(pubkey: string): bigint[] {
    const owners = this.svc.db.prepare("select owner_kind as kind, owner_id as id from wallets where pubkey = ?").all(pubkey) as unknown as Owner[];
    return owners.flatMap((o) => (o.kind === "maker" ? this.svc.owedTo(o.id) : this.circles.owedTo(o.id)));
  }

  private allowed(room: bigint, channels: ChannelInfo[]) {
    const named = new Set((this.svc.db.prepare("select distinct pubkey from wallets").all() as { pubkey: string }[]).map((w) => w.pubkey));
    const out = channels.filter((c) => named.has(c.peerPubkey) && LIVE.test(c.state)).reduce((n, c) => n + c.canSend, 0n);
    return room <= this.svc.cfg.maxRoomEach && out + room <= this.svc.cfg.maxRoomAll;
  }

  /** Answer everyone waiting for a connection. */
  async tick() {
    for (const r of await this.desk.requests()) {
      if (this.answered.has(r.channelId)) continue;
      const channels = await this.svc.fiber.listChannels();
      let room = shortfall(this.owedTo(r.peerPubkey), roomIn(channels, r.peerPubkey));
      if (room > 0n && !(this.allowed(room, channels) && (await this.funds()) >= room + RESERVE + CHANGE)) {
        this.log.error("not enough to make room, connecting without it", { peer: r.peerPubkey, room: String(room) });
        room = 0n;
      }
      this.answered.add(r.channelId);
      try {
        await this.desk.accept(r.channelId, RESERVE + room);
        this.log.info("connected a wallet", { peer: r.peerPubkey, theirs: String(r.theirs), room: String(room) });
      } catch (e) {
        // They left, or asked for something the node refuses. Their wallet asks again with a new id.
        this.log.error("couldn't accept a connection", { peer: r.peerPubkey, error: String(e) });
      }
    }
  }
}

const roomIn = (channels: ChannelInfo[], pubkey: string) => channels.filter((c) => c.peerPubkey === pubkey && LIVE.test(c.state)).map((c) => c.canSend);

function pub(v: unknown): string {
  if (typeof v !== "string" || !PUBKEY.test(v)) throw new UserError("pubkey is required");
  return v;
}

/** The node's own onchain balance, from a CKB node's indexer. */
export function ckbBalance(rpcUrl: string, desk: Pick<ChannelDesk, "fundingLock">): () => Promise<bigint> {
  let lock: unknown;
  return async () => {
    lock ??= await desk.fundingLock();
    const res = await fetch(rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script: lock, script_type: "lock", filter: { output_data_len_range: ["0x0", "0x1"] } }] }),
    });
    const b: any = await res.json();
    if (b.error) throw new Error(`get_cells_capacity: ${b.error.message}`);
    return BigInt(b.result?.capacity ?? 0);
  };
}
