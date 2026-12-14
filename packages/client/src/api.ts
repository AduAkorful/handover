// Typed client for the Handover backend's HTTP API. Runs in the browser and in Node.
import type { RecordLock } from "./ckb.ts";
import type { EntryProof, ShuffleProof } from "../../crypto/src/draw.ts";
import type { Hex } from "../../crypto/src/handover.ts";
import type { Receipt } from "../../crypto/src/receipt.ts";

/** A maker's signed instruction: `payload` is the JSON text the signature covers. */
export interface SignedByMaker { payload: string; time: number; signature: Hex }

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Shannons. `short`: the part of `owed` the wallet has no room for yet; `able`: the hub can make that room. */
export interface RoomView { owed: string; short: string; able: boolean }

export interface Offer {
  id: number;
  title: string;
  description: string;
  asset: "CKB";
  /** Shannons, decimal string. */
  price: string;
  delivery_window: number;
  /** Pooled: price is the smallest pledge, goal the total needed before the deliverer starts. */
  pooled: boolean;
  goal: string | null;
}

export interface Profile {
  id: number;
  handle: string;
  displayName: string;
  x25519PublicKey: Hex;
  signingPublicKey: Hex;
  freeSlots: number;
  nextSlot: number;
  offers: Offer[];
  /** Pools still collecting, funded or being delivered. */
  pools: PoolView[];
  rating: { count: number; average: number | null };
}

export type RequestState =
  | "AWAITING_PAYMENT" | "OPEN" | "COLLECTING" | "FUNDED" | "DELIVERING" | "DELIVERED" | "RELEASED" | "GOAL_MISSED" | "ABANDONED";
export type PledgeState =
  | "CREATED" | "AWAITING_PAYMENT" | "HELD" | "PAYING_OUT" | "PAID_OUT" | "SETTLED" | "RELEASING" | "RELEASED" | "ABANDONED";

export interface Preview { mime: string; data: string /* base64 */ }

export interface RequestView {
  id: number;
  kind: "single";
  deliverer: { handle: string; x25519PublicKey: Hex; signingPublicKey: Hex };
  buyerPublicKey: Hex;
  reviewPublicKey: Hex;
  requestCiphertext: string;
  state: RequestState;
  pledgeState: PledgeState;
  /** Short status word for people, e.g. "Reserved", "Delivered & paid". */
  status: string;
  asset: string;
  amount: string;
  payoutAmount: string;
  paymentHash: Hex;
  slot: number;
  invoice: string | null;
  invoiceExpiresAt: number | null;
  deliveryDeadline: number;
  holdExpiresAt: number | null;
  releaseReason: string | null;
  ciphertextSha256: Hex | null;
  commitment: Hex | null;
  preview: Preview | null;
  preimage: Hex | null;
  /** Set when the deliverer handed the request to someone else (the newest handoff, live or ended). */
  subcontract: SubcontractView | null;
}

export interface SubcontractView {
  handle: string;
  signingPublicKey: Hex;
  x25519PublicKey: Hex;
  margin: string;
  /** The request text and content key, sealed to the subcontractor (base64). */
  handoff: string;
  delegation: Hex;
  heldSignature: Hex | null;
  /** The deliverer's margin invoice, sealed to the subcontractor (base64), once the payout is held. */
  marginInvoice: string | null;
  marginSignature: Hex | null;
  state: "ACTIVE" | "DELIVERED" | "ENDED";
  endedBy: "deliverer" | "subcontractor" | null;
}

/** A pooled request as anyone sees it, plus `mine` when asked with the backer's payment hash. */
export interface PoolView {
  id: number;
  kind: "pooled";
  deliverer: { handle: string; x25519PublicKey: Hex; signingPublicKey: Hex };
  offer: { id: number; title: string };
  text: string;
  state: RequestState;
  asset: string;
  goal: string;
  minPledge: string;
  pledged: string;
  backers: number;
  settledCount: number;
  releasedCount: number;
  fundingDeadline: number;
  deliveryDeadline: number;
  deliveryWindowSec: number;
  ciphertextSha256: Hex | null;
  preview: Preview | null;
  /** A circle's chip-in gift (deliverables/29 §4.9.3): who W_h is for, null until sign-ups close. */
  circle: null | { cid: Hex; honoreeIK: Hex | null; openingPublic: Hex | null };
  /** W_h and the maker's signature over it, once delivered. */
  gift: null | { wrappedKey: string; commitment: Hex };
  /** A circle pool's note sealed to the maker (`text` is sealed under the circle key). */
  makerNote: string | null;
  pledges: {
    paymentHash: Hex; slot: number; buyerPublicKey: Hex; reviewPublicKey: Hex;
    amount: string; payoutAmount: string; state: PledgeState; holdExpiresAt: number | null;
  }[];
  mine: null | {
    paymentHash: Hex;
    amount: string;
    state: PledgeState;
    status: string;
    invoice: string | null;
    invoiceExpiresAt: number | null;
    holdExpiresAt: number | null;
    releaseReason: string | null;
    buyerPublicKey: Hex;
    reviewPublicKey: Hex;
    wrappedKey: string | null;
    commitment: Hex | null;
    preimage: Hex | null;
  };
}

export type AnyRequestView = RequestView | PoolView;

export interface PledgeResult { requestId: number; invoice: string; paymentHash: Hex; amount: string; asset: string; invoiceExpiresAt: number }

export interface ReviewsPage {
  count: number;
  average: number | null;
  reviews: { receipt: Receipt; preview: Preview | null }[];
}

export interface DeliverBody {
  payoutInvoice: string;
  ciphertext: string;
  commitment: Hex;
  preview?: Preview;
}

export interface DeliverPooledBody {
  ciphertext: string;
  preview?: Preview;
  backers: { paymentHash: Hex; wrappedKey: string; commitment: Hex; payoutInvoice: string }[];
  honoree?: { wrappedKey: string; commitment: Hex };
}

export interface ReviewBody { rating: number; text: string; showPreview: boolean; signature: Hex; paymentHash?: Hex }

// ---------- sealed circles (deliverables/29 §5.2) ----------

/** Every circle write: the payload as sent, signed by the member's identity key over actionMessage. */
export interface SignedBody { payload: string; time: number; sig: Hex; member?: number; makerSig?: Hex }

export type CircleState = "OPEN" | "DRAWING" | "MAKING" | "BACKUP" | "WAITING" | "OPENED" | "CANCELLED";

export interface CircleSettingsView {
  who: "loop" | "one";
  ask: "card" | "host";
  prompt?: string;
  seal: ("write" | "file" | "link")[];
  miss: "backup" | "pot" | "none";
  names: "reveal" | "never";
  honoree?: string;
  /** A record lowers the promise (§4.10.6): members with at least `min` counted statements put down half, or none. */
  record?: { min: number; share: "half" | "none" };
}

export interface PromiseResult { paymentHash: Hex | null; invoice: string | null; invoiceExpiresAt?: number | null }

export interface CircleView {
  cid: Hex; code: string; name: string; template: string; settings: CircleSettingsView; state: CircleState;
  promiseAmount: string; joinBy: number; sealBy: number; opensAt: number; hostMemberId: number;
  draw: DrawKind; drawAttempt: number; locked: boolean; recordTxHash: string | null; openingPublic: Hex | null;
  members: { id: number; handle: string; role: "member" | "honoree"; state: string; ik: Hex; ivk: Hex; sealed: boolean; birthday: string | null; /** Its sealed picture's SHA-256. */ picture?: string | null }[];
  /** Letters, for anyone who isn't a writer: the writers are left out of `members` and only counted here. */
  hidden: null | { writers: number; sealed: number };
  /** The circle this one was made after (a next round, or letters from a circle). */
  after: Hex | null;
  /** How many members joined with a record and put down less. The host sees only this count. */
  withRecord: number;
  /** The host linked a next round. */
  runsAgain: boolean;
  /** Handles of the makers the host put on call for missed pieces (§4.9.5). */
  onCall: string[];
  /** The circle's chip in, if the host turned it on: its hidden pool and maker. */
  chipIn: null | { requestId: number; maker: string; state: RequestState };
  promise: null | { amount: string; state: string; invoice: string | null; invoiceExpiresAt: number | null; holdExpiresAt: number | null; reason: string | null };
}

export interface PublicCircleView {
  cid: Hex; name: string; template: string; settings: CircleSettingsView; promiseAmount: string;
  joinBy: number; sealBy: number; opensAt: number; state: CircleState; members: number; host: string; draw: DrawKind;
}

/** join: everyone shuffles as they join, and nobody has to be there on the day. turns: the older draw, after sign-ups. Letters have none. */
export type DrawKind = "join" | "turns" | null;

/** The join-time draw: what a joiner shuffles, and what everyone checks before reading it. */
export interface HatView {
  state: CircleState; circlePub: Hex; hubPub: Hex; hubProof: { c: string; z: string };
  version: number; list: Hex[];
  steps: { member: number; ivk: Hex; entry: Hex; before: Hex; after: Hex; sig: Hex }[];
  /** The hub's half of every lock, and of whoever dropped out, once sign-ups close. */
  shares: Hex[] | null; dropped: { at: number; share: Hex }[]; sharesProof: { c: string; z: string } | null;
  record: Hex | null; recordTxHash: string | null; openingPublic: Hex | null; opensAt: number;
  /** Once the first member has looked: the seats in order, and half of each request card's lock. */
  seats: Hex[] | null; cardShares: string[] | null;
  missed: { member: number; share: Hex; proof: { c: string; z: string }; seat: number | null }[];
}
export interface HatAudit { steps: { entryProof: EntryProof; list: Hex[]; proof: ShuffleProof }[] }

export interface DrawView {
  state: CircleState;
  attempt: number;
  members: { id: number; ik: Hex; ivk: Hex }[];
  shufflers: number[];
  onions: { memberId: number; onion: string; sig: Hex }[];
  rounds: { j: number; shufflerId: number; list: string[]; sig: Hex }[];
  gos: { memberId: number; ok: boolean; sig: Hex }[];
}

export interface LockView {
  attempt: number;
  /** Null in a join-time draw until a member has looked. */
  finalList: Hex[] | null; finalHash: Hex; openingPublic: Hex; opensAt: number; record: Hex; recordTxHash: string | null;
}

export interface WaitingView {
  state: CircleState;
  waiting: {
    id: number; state: string; card: string; requestId: number | null;
    /** What a backup maker is paid; "0" for an unpaid notice. */
    amount: string;
    /** No promise was kept for this miss: a volunteer makes it, for nothing. */
    unpaid: boolean;
    /** The key a volunteer seals to (and after a join-time draw, the seat it's for); once made, the piece. */
    backupKey?: Hex;
    piece?: { tag: string; body: Hex } | null;
  }[];
}

export interface MineView {
  memberId: number;
  state: string;
  promise: CircleView["promise"];
  waiting: null | {
    id: number; state: string; requestId: number | null; backupKey: Hex; amount: string; unpaid: boolean;
    payout: { id: number; state: string; amount: string } | null;
  };
}

export interface ShowedUpStatement {
  version: 1; circleId: string; ik: Hex; handle: string; sealedAt: number; record: Hex; hubPublicKey: Hex; signature: Hex;
}

export function createApi(baseUrl: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)) {
  const base = baseUrl.replace(/\/$/, "");
  async function call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(base + path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText);
    return json as T;
  }
  async function bytes(path: string): Promise<Uint8Array> {
    const res = await fetchImpl(base + path);
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as any).error ?? res.statusText);
    return new Uint8Array(await res.arrayBuffer());
  }
  const get = <T>(p: string) => call<T>("GET", p);
  const post = <T>(p: string, b: unknown = {}) => call<T>("POST", p, b);
  const del = <T>(p: string, b: unknown = {}) => call<T>("DELETE", p, b);

  return {
    health: () => get<{ ok: boolean }>("/health"),
    registerDeliverer: (b: { handle: string; displayName: string; x25519PublicKey: Hex; signingPublicKey: Hex }) =>
      post<{ id: number }>("/deliverers", b),
    profile: (handle: string) => get<Profile>(`/deliverers/@${handle}`),
    reviews: (handle: string) => get<ReviewsPage>(`/deliverers/@${handle}/reviews`),
    inbox: (delivererId: number) => get<AnyRequestView[]>(`/deliverers/${delivererId}/inbox`),
    addSlots: (delivererId: number, slots: { slot: number; paymentHash: Hex }[], signature: Hex) =>
      post<{ added: number; available: number }>(`/deliverers/${delivererId}/slots`, { slots, signature }),
    /** Name the wallet a maker is paid into; says whether it has room for what they're owed. */
    nameWallet: (delivererId: number, b: { pubkey: string; time: number; signature: Hex }) => post<RoomView>(`/deliverers/${delivererId}/wallet`, b),
    createOffer: (b: SignedByMaker & { delivererId: number }) => post<{ id: number }>("/offers", b),
    createRequest: (b: { offerId: number; buyerPublicKey: Hex; reviewPublicKey: Hex; requestCiphertext: string }) =>
      post<PledgeResult>("/requests", b),
    createPool: (b: { offerId: number; text: string; fundingPeriodSec: number; amount: string; buyerPublicKey: Hex; reviewPublicKey: Hex }) =>
      post<PledgeResult>("/pools", b),
    pledge: (id: number, b: { amount: string; buyerPublicKey: Hex; reviewPublicKey: Hex }) => post<PledgeResult>(`/requests/${id}/pledges`, b),
    leave: (id: number, b: { paymentHash: Hex; signature: Hex }) => post<PoolView>(`/requests/${id}/leave`, b),
    /** Any request; single and pooled come back in their own shapes (see `kind`). */
    request: (id: number) => get<AnyRequestView>(`/requests/${id}`) as Promise<any>,
    pool: (id: number, paymentHash?: Hex) => get<PoolView>(`/requests/${id}${paymentHash ? `?hash=${paymentHash}` : ""}`),
    events: (id: number) => get<unknown[]>(`/requests/${id}/events`),
    decline: (id: number, b: SignedByMaker) => post<RequestView>(`/requests/${id}/decline`, b),
    deliver: (id: number, b: DeliverBody) => post<RequestView>(`/requests/${id}/deliver`, b),
    deliverPooled: (id: number, b: DeliverPooledBody) => post<PoolView>(`/requests/${id}/deliver`, b),
    subcontract: (id: number, b: { subHandle: string; margin: string; handoff: string; delegation: Hex }) =>
      post<RequestView>(`/requests/${id}/subcontract`, b),
    endSubcontract: (id: number, b: { signature: Hex }) => post<RequestView>(`/requests/${id}/subcontract/end`, b),
    subHeld: (id: number, b: { signature: Hex }) => post<RequestView>(`/requests/${id}/subcontract/held`, b),
    subMargin: (id: number, b: { sealedInvoice: string; signature: Hex }) => post<RequestView>(`/requests/${id}/subcontract/margin`, b),
    async deliverable(id: number): Promise<Uint8Array> {
      const res = await fetchImpl(`${base}/requests/${id}/deliverable`);
      if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as any).error ?? res.statusText);
      return new Uint8Array(await res.arrayBuffer());
    },
    receipt: (id: number, paymentHash?: Hex) => get<Receipt>(`/requests/${id}/receipt${paymentHash ? `?hash=${paymentHash}` : ""}`),
    review: (id: number, b: ReviewBody) => post<Receipt>(`/requests/${id}/review`, b),
    /** `site`: where people open the app, if not only on the hub's own computer. `now`: the hub's clock. */
    hub: () => get<{ site: string | null; now: number; publicKey: Hex | null; chain: { network: "testnet"; address: string; lock: RecordLock } | null; node: { pubkey: string; address: string } | null }>("/hub"),
    onCallFor: (delivererId: number) =>
      get<(WaitingView & { cid: Hex; name: string; sealBy: number; opensAt: number; sealedKey: string })[]>(`/deliverers/${delivererId}/on-call`),
    circles: {
      create: (b: SignedBody) =>
        post<PromiseResult & { cid: Hex; code: string; honoreeCode: string | null; memberId: number }>("/circles", b),
      byCode: (code: string) => get<PublicCircleView>(`/circles/c/${code}`),
      view: (cid: string, member?: number) => get<CircleView>(`/circles/${cid}${member != null ? `?member=${member}` : ""}`),
      /** The same page for a member who signs: in a letters circle, only writers get the writers' names. */
      viewAs: (cid: string, b: SignedBody) => post<CircleView>(`/circles/${cid}/view`, b),
      events: (cid: string) => get<unknown[]>(`/circles/${cid}/events`),
      join: (cid: string, b: SignedBody) => post<PromiseResult & { memberId: number; recordCount: number; share: number }>(`/circles/${cid}/join`, b),
      leave: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/leave`, b),
      cancel: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/cancel`, b),
      promise: (cid: string, b: SignedBody) => post<PromiseResult>(`/circles/${cid}/promise`, b),
      me: (cid: string, b: SignedBody) => post<MineView>(`/circles/${cid}/me`, b),
      drawLock: (cid: string, circlePub: Hex) => post<Pick<HatView, "hubPub" | "hubProof">>("/circles/draw-lock", { cid, circlePub }),
      hat: (cid: string) => get<HatView>(`/circles/${cid}/hat`),
      hatAudit: (cid: string) => get<HatAudit>(`/circles/${cid}/hat/audit`),
      seats: (cid: string, b: { shares: Hex[]; proof: { c: string; z: string } }) => post<{ ok: true }>(`/circles/${cid}/hat/seats`, b),
      missed: (cid: string, b: { member: number; share: Hex; proof: { c: string; z: string } }) => post<{ ok: true }>(`/circles/${cid}/hat/missed`, b),
      claimWaiting: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/waiting/claim`, b),
      draw: (cid: string) => get<DrawView>(`/circles/${cid}/draw`),
      onion: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/onion`, b),
      round: (cid: string, j: number, b: SignedBody) => post<{ ok: true; outputHash: Hex }>(`/circles/${cid}/rounds/${j}`, b),
      go: (cid: string, b: SignedBody) => post<{ ok: true; locked: boolean }>(`/circles/${cid}/go`, b),
      lock: (cid: string) => get<LockView>(`/circles/${cid}/lock`),
      cards: (cid: string) => get<{ cards: string[] }>(`/circles/${cid}/cards`),
      postCard: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/cards`, b),
      pieces: (cid: string) => get<{ pieces: { tag: string; body: string }[] }>(`/circles/${cid}/pieces`),
      postPiece: (cid: string, b: SignedBody) => post<{ ok: true; sealedAt: number }>(`/circles/${cid}/pieces`, b),
      body: (cid: string, sha256: string) => bytes(`/circles/${cid}/bodies/${sha256.replace(/^0x/, "")}`),
      opening: (cid: string) =>
        get<{ openingPrivate: Hex | null; openingPublic: Hex; backups: { requestId: number; preimage: Hex }[] }>(`/circles/${cid}/opening`),
      waiting: (cid: string) => get<WaitingView>(`/circles/${cid}/waiting`),
      postWaiting: (cid: string, b: SignedBody) => post<{ waitingId: number; unpaid: boolean }>(`/circles/${cid}/waiting`, b),
      volunteer: (cid: string, waitingId: number, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/waiting/${waitingId}/volunteer`, b),
      take: (cid: string, waitingId: number, b: SignedBody) =>
        post<{ requestId: number; slot: number; paymentHash: Hex; deliveryDeadline: number; backupKey: Hex }>(`/circles/${cid}/waiting/${waitingId}/take`, b),
      waitingPayout: (cid: string, b: SignedBody) => post<{ payoutId: number; amount: string }>(`/circles/${cid}/waiting-payout`, b),
      pot: (cid: string, b: SignedBody) => post<{ payoutId: number; amount: string }>(`/circles/${cid}/pot`, b),
      nameWallet: (cid: string, b: SignedBody) => post<RoomView>(`/circles/${cid}/wallet`, b),
      potView: (cid: string) => get<{ amount: string; kept: number; payout: { state: string; amount: string } | null }>(`/circles/${cid}/pot`),
      addOnCall: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/on-call`, b),
      removeOnCall: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/on-call/remove`, b),
      showedUp: (cid: string, b: SignedBody) => post<ShowedUpStatement>(`/circles/${cid}/showed-up`, b),
      chipIn: (cid: string, b: SignedBody) => post<{ requestId: number }>(`/circles/${cid}/chip-in`, b),
      shelf: (cid: string) => get<{ bucket: number; items: { id: number; body: Hex; postedAt: number }[] }>(`/circles/${cid}/shelf`),
      postShelf: (cid: string, b: SignedBody) => post<{ id: number }>(`/circles/${cid}/shelf`, b),
      removeShelf: (cid: string, id: number, b: SignedBody) => del<{ ok: true }>(`/circles/${cid}/shelf/${id}`, b),
      notes: (cid: string) => get<{ notes: string[] }>(`/circles/${cid}/notes`),
      postNote: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/notes`, b),
      next: (cid: string) => get<{ notice: string | null }>(`/circles/${cid}/next`),
      postNext: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/next`, b),
      letters: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/letters`, b),
      invites: (cid: string) => get<{ invites: string[] }>(`/circles/${cid}/invites`),
      birthday: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/birthday`, b),
      postPicture: (cid: string, b: SignedBody) => post<{ ok: true }>(`/circles/${cid}/picture`, b),
      picture: (cid: string, sha256: string) => bytes(`/circles/${cid}/pictures/${sha256}`),
      /** A backup maker's thank-you notes for one backup they made. */
      thanks: (requestId: number) => get<{ cid: Hex; notes: string[] }>(`/requests/${requestId}/thanks`),
    },
  };
}

export type HandoverApi = ReturnType<typeof createApi>;

// Base64 without Buffer, so this file runs in the browser.
export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
