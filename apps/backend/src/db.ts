// SQLite schema (plans/architecture.md §3). Amounts are integers in the asset's
// smallest unit, stored as TEXT so they survive as bigint. Times are ms since the epoch.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const waitingTable = (name: string) => `create table if not exists ${name} (
  id         integer primary key,
  circle_id  integer not null references circles(id),
  -- Null until the person waiting says it's theirs: with a join-time draw only their seat is known.
  member_id  integer unique references members(id),
  draw_key   text not null,
  card       blob not null,
  backup_key text not null,
  review_key text not null,
  promise_id integer unique references promises(id),
  request_id integer references requests(id),
  state      text not null check (state in ('WAITING', 'TAKEN', 'DELIVERED', 'OWED', 'PAYING', 'PAID', 'UNMADE')),
  volunteer_member_id    integer references members(id),
  volunteer_deliverer_id integer references deliverers(id),
  volunteer_tag          blob,
  volunteer_body_blob_id integer references blobs(id),
  created_at integer not null,
  unique (circle_id, draw_key)
);`;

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

-- ---------- sealed circles (deliverables/29 §5.1) ----------

-- cid is the 16-byte circle id used in every signed message and seal; id is internal.
create table if not exists circles (
  id                  integer primary key,
  cid                 text not null unique,
  code                text not null unique,
  name                text not null,
  template            text not null,
  settings            text not null,
  host_member_id      integer,
  promise_amount      text not null,
  join_by             integer not null,
  seal_by             integer not null,
  opens_at            integer not null,
  state               text not null,
  draw_attempt        integer not null default 0,
  draw_started_at     integer,
  shufflers           text,
  final_list_sha256   text,
  opening_private_enc text,
  opening_public      text,
  record              text,
  record_tx_hash      text,
  pot_invoice         text,
  -- The round before (run it again) or the circle letters were started from (§4.10).
  after_circle_id     integer references circles(id),
  next_check_at       integer not null default 0,
  created_at          integer not null
);
create index if not exists circles_due on circles(state, next_check_at);
create index if not exists circles_after on circles(after_circle_id);

create table if not exists members (
  id              integer primary key,
  circle_id       integer not null references circles(id),
  role            text not null check (role in ('member', 'honoree')),
  handle          text not null,
  ik              text not null,
  ivk             text not null,
  state           text not null check (state in ('PENDING', 'IN', 'LEFT', 'REMOVED')),
  created_at      integer not null,
  joined_at       integer,
  left_at         integer,
  -- Day and month, sealed under the circle key; the hub can't read it (§4.10.4).
  birthday_blob   blob,
  -- Counted showed-up statements presented at join, and the share of the promise put down (§4.10.6).
  record_count    integer not null default 0,
  share_bps       integer not null default 10000 check (share_bps in (0, 5000, 10000)),
  unique (circle_id, handle),
  unique (circle_id, ik),
  unique (circle_id, ivk)
);

-- A member's picture, sealed under the circle key. Kept out of members, which every look at a
-- circle reads. A new table needs no new schema version: "if not exists" adds it to a live database.
create table if not exists pictures (
  member_id integer primary key references members(id),
  sha256    text not null,
  blob      blob not null
);

create table if not exists onions (
  circle_id integer not null references circles(id),
  attempt   integer not null,
  member_id integer not null references members(id),
  blob      blob not null,
  sig       text not null,
  primary key (circle_id, attempt, member_id)
);

create table if not exists rounds (
  circle_id   integer not null references circles(id),
  attempt     integer not null,
  j           integer not null,
  shuffler_id integer not null references members(id),
  list        blob not null,
  sig         text not null,
  primary key (circle_id, attempt, j)
);

create table if not exists gos (
  circle_id integer not null references circles(id),
  attempt   integer not null,
  member_id integer not null references members(id),
  ok        integer not null,
  sig       text not null,
  primary key (circle_id, attempt, member_id)
);

-- The join-time draw (packages/crypto/src/draw.ts). A loop circle without a row here still uses the
-- older draw above, which ran after sign-ups closed.
create table if not exists draws (
  circle_id    integer primary key references circles(id),
  circle_pub   text not null,
  hub_pub      text not null,
  hub_proof    text not null,
  -- Set as sign-ups close: the hub's half of every lock, and the same for whoever dropped out.
  shares       text,
  dropped      text,
  shares_proof text,
  -- Set by the first person to look: the seats in order, where each was in the list, and the card locks.
  seats        text,
  kept         text,
  card_shares  text
);

-- One per person who joined, in order: their locked entry and the list as they left it.
create table if not exists draw_steps (
  circle_id   integer not null references circles(id),
  at          integer not null,
  member_id   integer not null unique references members(id),
  entry       text not null,
  entry_proof text not null,
  list        blob not null,
  proof       text not null,
  before_hash text not null,
  after_hash  text not null,
  sig         text not null,
  primary key (circle_id, at)
);

-- Whose piece didn't come, once someone in the circle has worked out which seat was theirs.
create table if not exists draw_misses (
  member_id integer primary key references members(id),
  circle_id integer not null references circles(id),
  seat      integer not null
);

create table if not exists cards (
  circle_id integer not null references circles(id),
  member_id integer not null references members(id),
  blob      blob not null,
  primary key (circle_id, member_id)
);

-- One piece slot per member (the giver). The server never knows whom it is for.
create table if not exists pieces (
  circle_id    integer not null references circles(id),
  member_id    integer not null references members(id),
  tag          blob not null,
  body_blob_id integer not null references blobs(id),
  sealed_at    integer not null,
  primary key (circle_id, member_id)
);

-- A promise: a hub hold invoice the hub itself can settle (§4.7). preimage_enc is the hub's
-- preimage Q, encrypted at rest.
create table if not exists promises (
  id                 integer primary key,
  circle_id          integer not null references circles(id),
  -- A member may get a new promise link if the first one lapsed; at most one is live.
  member_id          integer not null references members(id),
  payment_hash       text not null unique,
  preimage_enc       text not null,
  amount             text not null,
  hub_invoice        text,
  invoice_expires_at integer,
  hold_expires_at    integer,
  state              text not null,
  release_reason     text,
  paid_on_to         text,
  next_check_at      integer not null default 0,
  created_at         integer not null,
  held_at            integer,
  settled_at         integer,
  returned_at        integer
);
create index if not exists promises_active on promises(state, next_check_at);

-- A member whose piece didn't come. draw_key is the public half of the draw key they revealed
-- to prove it; the card is sealed under the circle key. promise_id is the kept promise that pays,
-- or null for an unpaid notice: the one who missed put down no promise (§4.10.6), and a
-- volunteer seals the backup as a piece to backup_key (volunteer_tag, volunteer_body_blob_id).
--   WAITING  open for a backup maker      TAKEN    a backup request is running
--   DELIVERED the backup was paid for, or a volunteer sealed it
--   OWED     the deadline passed: pay the person waiting
--   PAYING   a payout to them is in flight PAID    paid to the person waiting
--   UNMADE   an unpaid notice nobody made
${waitingTable("waiting")}

-- The wallet each person is paid into, as they named it themselves (signed). Private to the hub.
create table if not exists wallets (
  owner_kind text not null check (owner_kind in ('maker', 'member')),
  owner_id   integer not null,
  pubkey     text not null,
  named_at   integer not null,
  primary key (owner_kind, owner_id)
);
create index if not exists wallets_pubkey on wallets(pubkey);

-- Money the hub sends on from kept promises: to a person left waiting, or to the pot keeper.
create table if not exists payouts (
  id           integer primary key,
  circle_id    integer not null references circles(id),
  kind         text not null check (kind in ('waiting', 'pot')),
  waiting_id   integer references waiting(id),
  invoice      text not null,
  payment_hash text not null unique,
  amount       text not null,
  state        text not null check (state in ('SENDING', 'SENT', 'PAID', 'FAILED')),
  attempts     integer not null default 0,
  error        text,
  next_check_at integer not null default 0,
  created_at   integer not null
);

create table if not exists claims (
  circle_id integer not null references circles(id),
  member_id integer not null references members(id),
  draw_key  text not null,
  sig       text not null,
  primary key (circle_id, member_id)
);

create table if not exists on_call (
  circle_id    integer not null references circles(id),
  deliverer_id integer not null references deliverers(id),
  sealed_key   blob not null,
  primary key (circle_id, deliverer_id)
);

-- ---------- after the opening (§4.10) ----------

-- A piece a member received, sealed again under the circle key and put on the circle's shelf.
create table if not exists shelf (
  id          integer primary key,
  circle_id   integer not null references circles(id),
  member_id   integer not null references members(id),
  blob_id     integer not null references blobs(id),
  size_bucket integer not null,
  posted_at   integer not null,
  removed_at  integer
);
create index if not exists shelf_circle on shelf(circle_id, removed_at);

-- Thank-you notes, padded to 2 KB and sealed to the giver (key-private). request_id is set for a
-- note to a backup maker, which goes to their inbox rather than the circle's notes.
create table if not exists notes (
  id         integer primary key,
  circle_id  integer not null references circles(id),
  member_id  integer not null references members(id),
  request_id integer references requests(id),
  blob       blob not null,
  posted_at  integer not null
);
create index if not exists notes_circle on notes(circle_id);
create index if not exists notes_request on notes(request_id);

-- Run it again: the next round's code and circle key, sealed under this round's circle key.
create table if not exists next_rounds (
  circle_id       integer primary key references circles(id),
  child_circle_id integer not null unique references circles(id),
  blob            blob not null,
  posted_at       integer not null
);

-- Letters from a circle: one invite per member of the parent, sealed to their identity key.
-- kind 'honoree' is the honoree's own link (with the honoree code), never the writers' invite.
create table if not exists invites (
  circle_id        integer not null references circles(id),
  parent_circle_id integer not null references circles(id),
  member_id        integer not null references members(id),
  kind             text not null check (kind in ('writer', 'honoree')),
  blob             blob not null,
  posted_at        integer not null,
  primary key (circle_id, member_id)
);
create index if not exists invites_parent on invites(parent_circle_id);

-- Which old memberships a record was built from, so one can't count twice in the same circle.
create table if not exists record_uses (
  circle_id     integer not null references circles(id),
  old_member_id integer not null references members(id),
  member_id     integer not null references members(id),
  primary key (circle_id, old_member_id)
);
`;

// Bumped when the schema changes. There are no migrations yet: an older database is refused.
const SCHEMA_VERSION = 9;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
  const version = (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
  const fresh = !db.prepare("select 1 from sqlite_master where type = 'table' and name = 'requests'").get();
  if (!fresh && version === 8) waitingMayBeUnclaimed(db);
  else if (!fresh && version !== SCHEMA_VERSION)
    throw new Error(`database ${path} has schema ${version}, this hub needs ${SCHEMA_VERSION}; move it aside and start fresh`);
  db.exec(SCHEMA);
  db.exec(`pragma user_version = ${SCHEMA_VERSION}`);
  return db;
}

/** 8 to 9: a waiting notice can go up before anyone knows whose it is. SQLite can't drop "not null", so the table is made again. */
function waitingMayBeUnclaimed(db: Db) {
  db.exec("pragma foreign_keys = off");
  try {
    tx(db, () => {
      db.exec(`${waitingTable("waiting_9")}
        insert into waiting_9 select * from waiting;
        drop table waiting;
        alter table waiting_9 rename to waiting;
        pragma user_version = 9;`);
      if (db.prepare("pragma foreign_key_check").all().length) throw new Error("the database's links broke while updating it; nothing was changed");
    });
  } finally {
    db.exec("pragma foreign_keys = on");
  }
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
