// The wallet inside the page. A Fiber node runs here, in this browser, with its own keys, and
// keeps one connection to the hub. Money comes in by one ordinary CKB transfer the person
// approves in the wallet they already have (JoyID), and goes back there when they disconnect.
//
// The node pauses whenever Handover isn't open. Only one tab may run it (two would disagree
// about who owns what), so the first tab open does, and the others ask it.
import type { ccc as Ccc } from "@ckb-ccc/core";
import { createApi, IndexedDbStore } from "../../../packages/client/src/index.ts";
import { createFiberClient, type ChannelInfo, type FiberCall, type FiberClient, FiberRpcError } from "../../../packages/fiber-rpc/src/index.ts";

type Hex = `0x${string}`;
type Vendor = typeof import("../vendor/ckb.ts");

const CKB_RPC = "https://testnet.ckbapp.dev/";
const CKB = 100_000_000n;
/** What each side of a connection must leave in it, for a return address of the usual length. */
const RESERVE = 100n * CKB;
const USUAL_ARGS = 20;
const TICK_MS = 4000, FIRST_TICK_MS = 1500, APART_MS = 30_000, START_MS = 60_000, CALL_MS = 60_000, RETRY_OPEN_MS = 20_000, STALLED_MS = 60_000, NEVER_SENT_MS = 600_000, MAX_OPENS = 6;
/** The least a cell for `lock` can hold: its own size, at 1 CKB a byte. A JoyID address needs 63. */
const smallest = (lock: Ccc.Script) => BigInt(8 + 32 + 1 + (lock.args.length - 2) / 2) * CKB;
/** Left in this page's wallet by the funding transaction. Enough that, on its own, it could still go home. */
const change = (home: Ccc.Script) => smallest(home) + CKB;

export type Kind = "joyid" | "test";
/** Written before the money is sent, so a page closed at any moment still knows to expect it. */
/** `amount` is 0 when the connection is only there to be paid through. */
interface Adding { amount: string; since: number; txHash?: Hex; opens: number; openedAt?: number; before?: string[] }
interface Saved {
  kind: Kind;
  /** Where the money came from, and goes back to. */
  home: string;
  joyid?: { publicKey: Hex; keyType: string };
  fiberKey: Hex;
  ckbKey: Hex;
  adding?: Adding;
  /** `closing`: every connection being closed, each paying into this wallet before anything goes home. */
  leaving?: { sweep?: Hex; closing?: Hex[] };
}
export type Phase = "starting" | "empty" | "arriving" | "opening" | "ready" | "returning" | "trouble";
export interface Status { phase: Phase; ready: bigint; canReceive: bigint; note?: string }

/** Kept out of backups: the same keys running in two browsers would lose money. */
export const WALLET_KEY = "wallet";
const FLAG = "handover.wallet";
const store = new IndexedDbStore();
const load = () => store.get<Saved>(WALLET_KEY);

export interface Connection { kind: Kind; home: string }
/** The connected wallet, if there is one. Read from this device, without starting anything. */
export function connection(): Connection | null {
  try {
    const c = JSON.parse(localStorage.getItem(FLAG) ?? "null");
    return c?.kind && c.home ? c : null;
  } catch { return null; }
}

async function save(s: Saved) {
  await store.set(WALLET_KEY, s);
  localStorage.setItem(FLAG, JSON.stringify({ kind: s.kind, home: s.home }));
}

let vendor: Promise<Vendor> | null = null;
const ckbLib = () => (vendor ??= import(/* the bundle of vendor/ckb.ts */ "/vendor/ckb.js" as string) as Promise<Vendor>);
const newKey = (): Hex => `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
const keyBytes = (h: Hex) => Uint8Array.from(h.slice(2).match(/../g)!, (x) => parseInt(x, 16));
const hex = (n: bigint) => `0x${n.toString(16)}`;

// ---------- what the rest of the app sees ----------

let status: Status = { phase: "starting", ready: 0n, canReceive: 0n };
const listeners = new Set<() => void>();
export const walletStatus = () => status;
export function onWallet(fn: () => void) { listeners.add(fn); return () => void listeners.delete(fn); }
function tell(s: Status) {
  const same = s.phase === status.phase && s.ready === status.ready && s.note === status.note && s.canReceive === status.canReceive;
  status = s;
  if (!same) for (const fn of [...listeners]) fn();
}

// ---------- one tab runs the node, the others ask it ----------

type Ask = { ask: number; from: string; method: string; params?: unknown };
type Answer = { answer: number; to: string; ok?: unknown; error?: string; code?: number };
const ME = crypto.randomUUID();
let channel: BroadcastChannel | null = null;
let running: Promise<FiberCall> | null = null;
let leader = false;
let asked = 0;
const waiting = new Map<number, { ask: Ask; done: (a: Answer) => void }>();

const call: FiberCall = async (method, params) => {
  if (leader) return (await running!)(method, params);
  startWallet(); // asked for before the page got round to it
  if (!started) throw new Error("No wallet is connected.");
  return new Promise((resolve, reject) => {
    const ask: Ask = { ask: ++asked, from: ME, method, params };
    const timer = setTimeout(() => { waiting.delete(ask.ask); reject(new Error("The wallet isn't answering. Close other Handover tabs and reload this one.")); }, CALL_MS);
    waiting.set(ask.ask, { ask, done: (a) => {
      clearTimeout(timer);
      waiting.delete(ask.ask);
      a.error == null ? resolve(a.ok) : reject(new FiberRpcError(method, a.code ?? -1, a.error));
    } });
    channel!.postMessage(ask);
  });
};
async function answer(m: Ask): Promise<Answer> {
  const a: Answer = { answer: m.ask, to: m.from };
  try { a.ok = await (await running!)(m.method, m.params); }
  catch (err) { a.error = err instanceof Error ? err.message : String(err); a.code = err instanceof FiberRpcError ? err.code : -1; }
  return a;
}
/** The wallet's Fiber node, for paying and getting paid. Calls wait while it starts. */
export const walletNode: FiberClient = createFiberClient(call);

let started = false;
/** Start the connected wallet, if there is one. Safe to call again. */
export function startWallet() {
  if (started || !connection()) return;
  started = true;
  channel = new BroadcastChannel("handover.wallet");
  channel.onmessage = async (e: MessageEvent<Ask | Answer | { status: Status } | { lead: true } | { gone: true }>) => {
    const m = e.data;
    if ("gone" in m) location.reload();
    else if ("status" in m) { if (!leader) tell(m.status); }
    // A new tab took over: ask it again. Fiber takes an invoice only once, so nothing is paid twice.
    else if ("lead" in m) for (const w of waiting.values()) channel!.postMessage(w.ask);
    else if ("answer" in m) { if (m.to === ME) waiting.get(m.answer)?.done(m); }
    else if (leader) channel!.postMessage(await answer(m));
  };
  void navigator.locks.request("handover.wallet", async () => {
    leader = true;
    running = startNode();
    channel!.postMessage({ lead: true });
    for (const w of [...waiting.values()]) void answer(w.ask).then(w.done);
    running.catch((e) => { console.error(e); publish({ phase: "trouble", ready: 0n, canReceive: 0n, note: "Your wallet couldn't start in this browser. Reload the page to try again." }); });
    await running;
    for (;;) {
      try { publish(await step()); }
      catch (e) { console.error(e); publish({ ...status, note: "Having trouble reaching the network. Still trying." }); }
      await new Promise((r) => setTimeout(r, status.phase === "starting" ? FIRST_TICK_MS : TICK_MS));
    }
  }).catch((e) => console.error(e));
}

/** Wait for the wallet to be up and connected. After opening the page that takes about 15 seconds. */
export async function walletUp() {
  const until = Date.now() + START_MS;
  while (status.phase === "starting") {
    if (Date.now() > until) throw new Error("the wallet didn't connect in time");
    await new Promise((r) => setTimeout(r, 300));
  }
}

function publish(s: Status) {
  tell(s);
  channel!.postMessage({ status: s });
}

async function startNode(): Promise<FiberCall> {
  const s = (await load())!;
  const { Fiber } = await import("/vendor/fiber.js" as string);
  const f = new Fiber();
  // Only the hub is dialled, so no public nodes to start from and no address to announce.
  const config = (f.getDefaultConfig("testnet", CKB_RPC) as string)
    .replace(/bootnode_addrs:[\s\S]*?announce_listening_addr: *\S+/, "bootnode_addrs: []\n  announce_listening_addr: false")
    .replace("/ip4/0.0.0.0/", "/ip4/127.0.0.1/");
  await f.start(config, keyBytes(s.fiberKey), keyBytes(s.ckbKey), undefined, "error", `/handover-${s.fiberKey.slice(2, 14)}`);
  return async (method, params) => {
    try { return await f.invokeCommand(method, params === undefined ? [] : [params]); }
    catch (e) { throw new FiberRpcError(method, -1, (e instanceof Error ? e.message : String(e)).replace(/^(Error: )+/, "")); }
  };
}

// ---------- moving money between the person's wallet and this one ----------

async function pageWallet(s: Saved) {
  const { ccc } = await ckbLib();
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC });
  return { ccc, client, signer: new ccc.SignerCkbPrivateKey(client, s.ckbKey), home: (await ccc.Address.fromString(s.home, client)).script };
}

const script = (s: Ccc.Script) => ({ code_hash: s.codeHash, hash_type: s.hashType, args: s.args });
const reserve = (home: Ccc.Script) => RESERVE + BigInt(Math.max(0, (home.args.length - 2) / 2 - USUAL_ARGS)) * CKB;

/** What's in the person's own wallet, which Handover can't touch until they add some of it. */
export async function homeBalance(): Promise<bigint> {
  const { ccc } = await ckbLib();
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC });
  return client.getBalanceSingle((await ccc.Address.fromString(connection()!.home, client)).script);
}

/** `here`: money already in this page's own wallet (change from last time), used before any more is asked for. */
export interface Cost { amount: bigint; kept: bigint; here: bigint; total: bigint }
/** What adding `amount` takes from the person's wallet. All but what they spend comes back when they disconnect. */
export async function costOf(amount: bigint): Promise<Cost> {
  const s = (await load())!;
  const { home, signer } = await pageWallet(s);
  const kept = reserve(home) + change(home), need = amount + kept - (await signer.getBalance());
  // What's sent has to be a cell of its own (in this page's wallet), so never less than that.
  const least = smallest((await signer.getRecommendedAddressObj()).script) + CKB;
  const total = need <= 0n ? 0n : need < least ? least : need;
  return { amount, kept, here: amount + kept > total ? amount + kept - total : 0n, total };
}

let peerAt: { pubkey: string; address: string } | null = null;
async function hubPeer() {
  peerAt ??= (await createApi(location.origin + "/api").hub()).node;
  if (!peerAt) throw new Error("This hub doesn't take connected wallets yet.");
  return peerAt;
}

/** This wallet's public name on the payment network, which is how the hub knows whom to pay. */
export const walletPubkey = async (): Promise<string> => (await call("node_info")).pubkey;

let apart: number | null = null;
const OVER = /^Closed$|^Stale$/i;

/** One look at where things stand, doing whatever comes next. Runs in the leading tab only. */
async function step(): Promise<Status> {
  const s = await load();
  if (!s) return { phase: "empty", ready: 0n, canReceive: 0n };
  const peer = await hubPeer();
  const { peers } = await call("list_peers");
  const connected = peers.some((p: any) => p.pubkey === peer.pubkey);
  if (!connected) await call("connect_peer", { address: peer.address });
  const channels = (await walletNode.listChannels()).filter((c) => !OVER.test(c.state));
  const open = channels.filter((c) => c.state === "ChannelReady");
  const ready = open.reduce((n, c) => n + c.canSend, 0n), canReceive = open.reduce((m, c) => (c.canReceive > m ? c.canReceive : m), 0n);
  const here = { ready, canReceive };
  // Connections are listed as ready before the hub is back on the line, and nothing can move until it is.
  if (!connected) {
    apart ??= Date.now();
    return { phase: "starting", ...here, ...(Date.now() - apart > APART_MS ? { note: "Can't reach Handover right now. Still trying." } : {}) };
  }
  apart = null;

  if (s.leaving) return await leave(s, channels);

  const a = s.adding;
  if (!a) return { phase: open.length ? "ready" : "empty", ...here };
  const made = a.before && channels.find((c) => !a.before!.includes(c.channelId) || c.state !== "ChannelReady");
  if (made) {
    if (made.state !== "ChannelReady") {
      // The hub never answered, or said no, which a node isn't told. Nothing is signed yet, so it's safe to drop.
      if (made.state === "NegotiatingFunding" && Date.now() - a.openedAt! > STALLED_MS) {
        await call("abandon_channel", { channel_id: made.channelId });
        s.adding = { ...a, openedAt: undefined };
        await save(s);
      }
      return { phase: "opening", ...here };
    }
    delete s.adding;
    await save(s);
    return { phase: "ready", ...here };
  }
  // Asked for but not there: both sides dropped it (the page closed, say). Once signed, it would be listed.
  if (a.openedAt && Date.now() - a.openedAt < RETRY_OPEN_MS) return { phase: "opening", ...here };
  if (a.opens >= MAX_OPENS) return { phase: "trouble", ...here, note: "Your money arrived, but it couldn't be made ready to use. Disconnect to send it back to your wallet." };
  const { signer, client, home } = await pageWallet(s);
  const funding = BigInt(a.amount) + reserve(home);
  // What's left over stays in this page's wallet, so it only has to fit there.
  if ((await signer.getBalance()) < funding + smallest((await signer.getRecommendedAddressObj()).script) + CKB) {
    // Never sent after all: stop expecting it. Were it to turn up later, the next top-up would use it.
    if (!a.opens && Date.now() - a.since > NEVER_SENT_MS && !(a.txHash && (await client.getTransaction(a.txHash)))) {
      delete s.adding;
      await save(s);
    }
    return { phase: "arriving", ...here };
  }
  // Written down first, so a page closed right here doesn't open two.
  s.adding = { ...a, opens: a.opens + 1, openedAt: Date.now(), before: open.map((c) => c.channelId) };
  await save(s);
  await call("open_channel", { pubkey: peer.pubkey, funding_amount: hex(funding), public: false, shutdown_script: script(home) });
  return { phase: "opening", ...here };
}

async function leave(s: Saved, channels: ChannelInfo[]): Promise<Status> {
  const back: Status = { phase: "returning", ready: 0n, canReceive: 0n };
  const { ccc, client, signer, home } = await pageWallet(s);
  // Closed into this page's own wallet, then sent home with whatever else is here in one payment.
  // Fiber pays a closing only to a plain address, which a JoyID one isn't, and the change from
  // adding money may be too small to go home on its own.
  const own = (await signer.getRecommendedAddressObj()).script;
  // One never agreed is dropped: nothing in it was signed, so nothing comes from it.
  for (const c of channels.filter((c) => c.state === "NegotiatingFunding")) await call("abandon_channel", { channel_id: c.channelId });
  channels = channels.filter((c) => c.state !== "NegotiatingFunding");
  // Written down before closing, so nothing is sent home until each closing has paid in.
  const closing = [...new Set([...(s.leaving!.closing ?? []), ...channels.map((c) => c.channelId)])];
  if (closing.length !== (s.leaving!.closing ?? []).length) {
    s.leaving = { ...s.leaving, closing };
    await save(s);
  }
  // Done here rather than on the click, so a page closed halfway carries on where it was.
  for (const c of channels.filter((c) => c.state === "ChannelReady")) {
    await call("shutdown_channel", { channel_id: c.channelId, close_script: script(own), fee_rate: hex(1000n) });
  }
  if (channels.length) return back;
  // A connection is listed as closed before its closing is in a block, and only then is the money here.
  if (closing.length) {
    const { channels: all } = await call("list_channels", { include_closed: true });
    for (const id of closing) {
      const tx = all.find((c: any) => c.channel_id === id)?.shutdown_transaction_hash;
      if (!tx || (await client.getTransaction(tx))?.status !== "committed") return back;
    }
  }
  if (s.leaving!.sweep) {
    const t = await client.getTransaction(s.leaving!.sweep);
    if (t?.status !== "committed") return back;
  }
  // Checked again after each payment home, in case more turned up that it didn't include.
  const left = await signer.getBalance();
  if (left >= smallest(home) + CKB / 1000n) {
    const tx = ccc.Transaction.from({ outputs: [{ lock: home }] });
    await tx.completeInputsAll(signer);
    await tx.completeFeeChangeToOutput(signer, 0);
    s.leaving = { ...s.leaving, sweep: await signer.sendTransaction(tx) };
    await save(s);
    return back;
  }
  await store.delete(WALLET_KEY);
  localStorage.removeItem(FLAG);
  channel!.postMessage({ gone: true });
  location.reload();
  return back;
}

/** Close the connection and send everything back. Money still set aside has to come back first. */
export async function disconnect() {
  const s = (await load())!;
  const channels = (await walletNode.listChannels()).filter((c) => !OVER.test(c.state));
  // A promise that has come back stays listed a while, already settled.
  if (channels.some((c) => c.pendingTlcs.some((t) => t.status !== "RemoveAckConfirmed"))) throw new Error("Some of your money is set aside in a promise. It has to come back before you can disconnect.");
  if (s.adding && s.adding.opens < MAX_OPENS) throw new Error("Your money is still getting ready. Try again in a few minutes.");
  delete s.adding;
  s.leaving = {};
  await save(s);
  tell({ phase: "returning", ready: 0n, canReceive: 0n });
}

// ---------- JoyID ----------
// The page that runs the node is cut off from popups. Signing in can go there and back in this
// tab, with the answer in the address. Approving a payment can't (JoyID answers that only to a
// popup), so it has a small page of its own, approve.html, that isn't cut off.

const AWAY = "handover.away", APPROVE = "handover.approve";
const joyConfig = () => ({ redirectURL: new URL("index.html", location.href).href, joyidAppURL: "https://testnet.joyid.dev", name: "Handover", logo: new URL("logo.svg", location.href).href });
/** Nothing is read from a return we didn't ask for. */
export const backFromJoyId = () => new URL(location.href).searchParams.has("joyid-redirect");

export async function connectJoyId() {
  const { buildJoyIDURL } = await ckbLib();
  sessionStorage.setItem(AWAY, "1");
  location.assign(buildJoyIDURL(joyConfig(), "redirect", "/auth"));
  return new Promise<never>(() => {}); // the page is leaving
}

/** Finish what took the person to JoyID. Says what happened, for a message. */
export async function finishJoyId(): Promise<string> {
  const at = location.href, away = sessionStorage.getItem(AWAY);
  sessionStorage.removeItem(AWAY);
  history.replaceState(null, "", `${location.pathname}#/money`);
  if (!away) return "";
  const { getRedirectResponse, ccc } = await ckbLib();
  let data: any;
  try { data = getRedirectResponse(at); }
  catch (e) { console.error(e); return "JoyID didn't connect. Nothing changed."; }
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC });
  await ccc.Address.fromString(data.address, client); // throws on anything that isn't a testnet address
  if (!connection()) await save({ kind: "joyid", home: data.address, joyid: { publicKey: ccc.hexFrom(data.pubkey), keyType: data.keyType }, fiberKey: newKey(), ckbKey: newKey() });
  return "Wallet connected.";
}

/** What's left in their wallet has to be a cell of its own. */
async function enough(has: bigint, total: bigint, home: Ccc.Script) {
  const { ccc } = await ckbLib();
  const left = smallest(home) + CKB;
  if (has < total + left) throw new Error(`Your JoyID has ${ccc.fixedPointToString(has)} CKB. This takes ${ccc.fixedPointToString(total)}, and JoyID needs about ${ccc.fixedPointToString(left)} left over.`);
}

/** One ordinary transfer from the person's JoyID to this page's wallet, ready for them to approve. */
async function joyTransfer(s: Saved, total: bigint) {
  const { ccc, client, signer, home } = await pageWallet(s);
  const { CkbSigner } = await ckbLib();
  const me = { address: s.home, publicKey: s.joyid!.publicKey, keyType: s.joyid!.keyType };
  const joy = new CkbSigner(client, "Handover", joyConfig().logo, joyConfig().joyidAppURL, undefined, { get: async () => me, set: async () => {} });
  const to = await signer.getRecommendedAddressObj();
  const tx = ccc.Transaction.from({ outputs: [{ lock: to.script, capacity: total }] });
  try {
    await tx.completeInputsByCapacity(joy);
    await tx.completeFeeBy(joy);
  } catch (e) {
    console.error(e);
    await enough(await joy.getBalance(), total, home);
    throw new Error("Couldn't prepare that. Try again in a minute.");
  }
  return { client, joy, tx: await joy.prepareTransaction(tx) };
}

export interface Approval { amount: bigint; total: bigint; approve: () => Promise<void> }
/** For approve.html: the top-up waiting for the person's yes, if there is one. */
export async function waitingApproval(): Promise<Approval | null> {
  const asked = sessionStorage.getItem(APPROVE), s = await load();
  if (!asked || s?.kind !== "joyid" || s.adding || s.leaving) return null;
  const amount = BigInt(asked), { total } = await costOf(amount);
  const { client, joy, tx } = await joyTransfer(s, total);
  return { amount, total, approve: async () => {
    // Signing trims the transaction it's given, so each try gets its own copy.
    const signed = await joy.signOnlyTransaction(tx.clone()), txHash = signed.hash();
    s.adding = { amount: String(amount), since: Date.now(), txHash, opens: 0 };
    await save(s);
    sessionStorage.removeItem(APPROVE);
    try { await client.sendTransaction(signed); }
    catch (e) {
      console.error(e);
      if (await client.getTransaction(txHash)) return; // it went out all the same
      delete s.adding;
      await save(s);
      sessionStorage.setItem(APPROVE, String(amount));
      throw new Error("The network didn't take that. No money moved. Try again in a minute.");
    }
  } };
}

/** Put money in from the person's wallet. With JoyID this goes on to the page where they approve it. */
export async function addMoney(amount: bigint) {
  const s = (await load())!;
  if (s.adding) throw new Error("Your last top-up is still on its way. Wait for it first.");
  const { total } = await costOf(amount);
  if (s.kind === "joyid" && total > 0n) {
    const { client, home } = await pageWallet(s);
    await enough(await client.getBalanceSingle(home), total, home);
    sessionStorage.setItem(APPROVE, String(amount));
    location.assign(new URL("approve.html", location.href).href);
    return new Promise<never>(() => {});
  }
  s.adding = { amount: String(amount), since: Date.now(), opens: 0 };
  await save(s);
  if (total === 0n) return;
  // It's on its way from here on, however long the answer takes.
  const to = await (await pageWallet(s)).signer.getRecommendedAddress();
  testMoney(to, total).catch(async (e) => {
    console.error(e);
    const now = await load();
    if (now?.adding && !now.adding.opens) { delete now.adding; await save(now); }
  });
}

// ---------- on this computer: a wallet with test money, no JoyID needed ----------

async function testMoney(to: string, shannons: bigint): Promise<{ txHash: Hex }> {
  const r = await fetch("/dev/money", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to, ckb: Number((shannons + CKB - 1n) / CKB) }) });
  const b = await r.json();
  if (!r.ok) throw new Error(b.error);
  return b;
}

/** Test money for the connected JoyID, on this computer only. */
export const testMoneyForJoyId = (ckb: number) => testMoney(connection()!.home, BigInt(ckb) * CKB);

export async function connectTest() {
  const { home } = await (await fetch("/dev/money")).json();
  await save({ kind: "test", home, fiberKey: newKey(), ckbKey: newKey() });
}
