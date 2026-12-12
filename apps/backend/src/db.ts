// SQLite schema (plans/architecture.md §3). Amounts are integers in the asset's
// smallest unit, stored as TEXT so they survive as bigint. Times are ms since the epoch.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const SCHEMA = `
create table if not exists deliverers (
  id                integer primary key,
  handle            text not null unique,
  display_name      text not null,
  x25519_public_key  text not null,
  signing_public_key text not null,
  max_open_requests integer not null default 200,
  created_at        integer not null
);

create table if not exists offers (
  id              integer primary key,
  deliverer_id    integer not null references deliverers(id),
  title           text not null,
  description     text not null default '',
  asset           text not null check (asset in ('CKB')),
  price           text not null,
  delivery_window integer not null,
  -- Pooled offers: price is the smallest pledge, goal the total the deliverer needs.
  pooled          integer not null default 0,
  goal            text,
  active          integer not null default 1,
  created_at      integer not null
);

-- Signed batches of slot hashes (file 12 §3), kept so anyone can check the hub
-- only ever used hashes the deliverer published.
create table if not exists hash_batches (
  id           integer primary key,
  deliverer_id integer not null references deliverers(id),
  first_slot   integer not null,
  last_slot    integer not null,
  slots        text not null,
  signature    text not null,
  uploaded_at  integer not null
);

-- I7: a payment hash is assigned to at most one pledge, ever.
create table if not exists hash_slots (
  deliverer_id integer not null references deliverers(id),
  slot         integer not null,
  payment_hash text not null unique,
  status       text not null check (status in ('available', 'assigned', 'burned')),
  pledge_id    integer unique,
  primary key (deliverer_id, slot)
);

create table if not exists requests (
  id                  integer primary key,
  deliverer_id        integer not null references deliverers(id),
  -- Null for a circle backup: the hub asks on behalf of the person waiting, not through an offer.
  offer_id            integer references offers(id),
  kind                text not null check (kind in ('single', 'pooled')),
  asset               text not null,
  -- Single: encrypted to the deliverer. Pooled: plain request_text, since every backer reads it.
  request_ciphertext  text,
  request_text        text,
  goal                text,
  funding_deadline    integer,
  delivery_window     integer,
  -- Pooled: funding_deadline + window while collecting, then fixed when the goal is reached.
  delivery_deadline   integer not null,
  state               text not null,
  deliverable_blob_id integer references blobs(id),
  ciphertext_sha256   text,
  commitment          text,
  preview_mime        text,
  preview             text,
  preview_sha256      text,
  payout_mode         text not null default 'same_hash',
  -- Chip in (deliverables/29 §4.9.3): the circle whose hidden pool this is. Its text is a note
  -- sealed under the circle key, and the delivery carries W_h for the honoree, signed by the maker.
  circle_id           integer,
  gift_wrapped_key    text,
  gift_commitment     text,
  -- The same note sealed to the maker's own key, so the maker reads it and the hub doesn't.
  maker_note          text,
  created_at          integer not null,
  delivered_at        integer,
  closed_at           integer
);

create table if not exists pledges (
  id                 integer primary key,
  request_id         integer not null references requests(id),
  rail               text not null check (rail in ('fiber')),
  -- hub: a circle backup, paid from a kept promise. There is no buyer invoice; hold_expires_at
  -- is set as if a hold ran out at the backup deadline, so every payout check applies unchanged.
  funded_by          text not null default 'buyer' check (funded_by in ('buyer', 'hub')),
  buyer_public_key   text not null,
  review_public_key  text not null,
  slot               integer not null,
  payment_hash       text not null unique,
  amount             text not null,
  asset              text not null,
  hub_invoice        text,
  invoice_expires_at integer,
  hold_expires_at    integer,
  payout_amount      text not null,
  payout_invoice     text,
  payout_attempts    integer not null default 0,
  payout_error       text,
  preimage           text,
  -- Pooled only: W_j and the deliverer's signature naming this backer.
  wrapped_key        text,
  commitment         text,
  state              text not null,
  release_reason     text,
  next_check_at      integer not null default 0,
  created_at         integer not null,
  held_at            integer,
  settled_at         integer,
  released_at        integer
);
create index if not exists pledges_active on pledges(state, next_check_at);

create table if not exists blobs (
  id           integer primary key,
  sha256       text not null unique,
  size         integer not null,
  storage_path text not null,
  created_at   integer not null
);

-- One review per settled pledge, signed by that buyer's review key (improvement A).
-- A single request has one; a pooled request one per backer.
create table if not exists reviews (
  pledge_id    integer primary key references pledges(id),
  request_id   integer not null references requests(id),
  rating       integer not null check (rating between 1 and 5),
  text         text not null,
  show_preview integer not null,
  signature    text not null,
  created_at   integer not null
);

-- Subcontracting (E): the deliverer hands a single OPEN request to another deliverer for a
-- margin. At most one live (ACTIVE or DELIVERED) row per request.
create table if not exists subcontracts (
  id               integer primary key,
  request_id       integer not null references requests(id),
  sub_deliverer_id integer not null references deliverers(id),
  margin           text not null,
  -- Sealed to the subcontractor (base64) and signed by the deliverer; set after delivery.
  margin_invoice   text,
  margin_signature text,
  handoff          text not null,
  delegation       text not null,
  held_signature   text,
  state            text not null check (state in ('ACTIVE', 'DELIVERED', 'ENDED')),
  created_at       integer not null,
  delivered_at     integer,
  ended_at         integer,
  ended_by         text check (ended_by in ('deliverer', 'subcontractor'))
);
create unique index if not exists subcontracts_live on subcontracts(request_id) where state <> 'ENDED';
create index if not exists subcontracts_sub on subcontracts(sub_deliverer_id, state);

create table if not exists events (
  id        integer primary key,
  entity    text not null check (entity in ('request', 'pledge', 'circle', 'promise')),
  entity_id integer not null,
  from_state text,
  to_state  text not null,
  cause     text not null,
  detail    text,
  at        integer not null
);
create index if not exists events_entity on events(entity, entity_id);

`;

// Bumped when the schema changes. There are no migrations yet: an older database is refused.
const SCHEMA_VERSION = 8;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
  const version = (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
  const fresh = !db.prepare("select 1 from sqlite_master where type = 'table' and name = 'requests'").get();
  if (!fresh && version !== SCHEMA_VERSION)
    throw new Error(`database ${path} has schema ${version}, this hub needs ${SCHEMA_VERSION}; move it aside and start fresh`);
  db.exec(SCHEMA);
  db.exec(`pragma user_version = ${SCHEMA_VERSION}`);
  return db;
}

// Runs fn inside one write transaction. Nested calls join the outer one.
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("begin immediate");
  try {
    const r = fn();
    db.exec("commit");
    return r;
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
}

/** Stores a file once by its SHA-256 and returns its blobs row. */
export function storeBlob(db: Db, blobDir: string, data: Uint8Array): number {
  const sha = createHash("sha256").update(data).digest("hex");
  const existing = db.prepare("select id from blobs where sha256 = ?").get(sha) as { id: number } | undefined;
  if (existing) return existing.id;
  mkdirSync(blobDir, { recursive: true });
  const file = path.join(blobDir, sha);
  if (!existsSync(file)) writeFileSync(file, data);
  const r = db.prepare("insert into blobs (sha256, size, storage_path, created_at) values (?, ?, ?, ?)").run(sha, data.length, file, Date.now());
  return Number(r.lastInsertRowid);
}
