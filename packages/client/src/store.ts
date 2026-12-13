// Where a device keeps its secrets. Nothing here is ever sent to the hub.
//
// Deliverer: the slot seed (every payout preimage derives from it) and two key pairs.
// Buyer: per request (for a pool, per pledge; one per pool on a device), the X25519 key that opens the deliverable and the Ed25519 key that
// signs the review, plus the deliverer's keys as seen when asking (pinned, so a later
// swap by the hub is caught).
//
// IndexedDbStore keeps them in plain form for now. Wrapping them with a passkey (WebAuthn
// PRF) is planned with sign-in; until then anyone with access to the browser profile can
// read them.
import type { Hex, KeyPair } from "../../crypto/src/handover.ts";

export interface DelivererSecrets {
  delivererId: number;
  handle: string;
  seed: Hex;
  x25519: KeyPair;
  ed25519: KeyPair;
}

export interface BuyerRequestSecrets {
  requestId: number;
  paymentHash: Hex;
  handle: string;
  delivererX25519: Hex;
  delivererSigning: Hex;
  b: KeyPair;
  /** `seat`: the review key is a circle seat's own, which signs a little differently. */
  rk: KeyPair & { seat?: true };
  /** What the buyer asked for, so the app can show it again. Optional. */
  text?: string;
  /** A pledge to a pooled request (this device backs it, possibly having started it). */
  pooled?: boolean;
  createdAt: number;
}

export interface SecretStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
}

export const KEYS = {
  deliverer: (handle: string) => `deliverer/${handle}`,
  request: (id: number) => `request/${id}`,
};

export class MemoryStore implements SecretStore {
  private m = new Map<string, string>();
  async get<T>(key: string) {
    const v = this.m.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async set<T>(key: string, value: T) {
    this.m.set(key, JSON.stringify(value));
  }
  async delete(key: string) {
    this.m.delete(key);
  }
  async keys(prefix: string) {
    return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

/** Browser storage: one IndexedDB object store of JSON values. */
export class IndexedDbStore implements SecretStore {
  private db: Promise<IDBDatabase>;
  private storeName: string;
  constructor(name = "handover", storeName = "secrets") {
    this.storeName = storeName;
    this.db = new Promise((resolve, reject) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(storeName);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }
  private async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const t = db.transaction(this.storeName, mode);
      const r = fn(t.objectStore(this.storeName));
      t.oncomplete = () => resolve(r.result as T);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  async get<T>(key: string) {
    return (await this.run<T | undefined>("readonly", (s) => s.get(key))) ?? undefined;
  }
  async set<T>(key: string, value: T) {
    await this.run("readwrite", (s) => s.put(value, key));
  }
  async delete(key: string) {
    await this.run("readwrite", (s) => s.delete(key));
  }
  async keys(prefix: string) {
    const all = await this.run<IDBValidKey[]>("readonly", (s) => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + "￿")));
    return all.map(String).sort();
  }
}
