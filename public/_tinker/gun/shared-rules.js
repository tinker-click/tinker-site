// Shared page data on GUN: the rules every participant applies the same way.
//
// The owner's Tinker, a visitor's browser, a member's Tinker and the super node all
// read the same graph, and each one works out the same view from it with these
// functions: which records count, who wrote them, which claim won. The super node also
// refuses writes that break them (`checkWrite`), but a client never relies on that alone:
// a record that breaks the rules is left out of the view everywhere (`view`).
//
// No dependencies, so the super node (Node.js) and the host pages import the same file.
// docs/GUN-SHARED-DATA-DESIGN.md has the design; the limits and the defaults mirror
// `tinker_core::shared` (core/src/shared.rs): change both together.

export const LIMITS = {
  collections: 10,
  perVisitor: { default: 10, max: 100 },
  records: { default: 500, max: 2000 },
  visitorValue: 4 * 1024, // bytes of JSON in a record a visitor or member writes
  ownerValue: 64 * 1024, // bytes of JSON in a record the owner writes
  key: 100,
  name: 40,
};

// Where things are in the graph. Every soul is in a signed space (`~<pub>`), so nobody
// can write there without the key or a certificate from it.
export const souls = {
  /** The app's root: `manifest` and `cert` keys, both written by the owner. */
  app: (owner, uid) => `~${owner}/apps/${uid}`,
  /** One collection's records. */
  collection: (owner, uid, name) => `~${owner}/apps/${uid}/c/${name}`,
  /** The arbiter's decisions for one collection, in the arbiter's own space. */
  claims: (arbiter, owner, uid, name) => `~${arbiter}/claims/${owner}/${uid}/${name}`,
  /** The certificate path a visitor-writable collection is granted under (no leading `~pub/`). */
  certPath: (uid, name) => `apps/${uid}/c/${name}`,
};

const PUB = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;
const UID = /^[A-Za-z0-9_-]{1,64}$/;

export const isPub = (s) => typeof s === "string" && PUB.test(s);

/** What a soul is: `{kind: "app"|"collection"|"claims", owner, uid, name?, arbiter?}`, or null. */
export function parseSoul(soul) {
  if (typeof soul !== "string" || soul[0] !== "~") return null;
  const parts = soul.slice(1).split("/");
  if (parts[1] === "apps" && isPub(parts[0]) && UID.test(parts[2] || "")) {
    if (parts.length === 3) return { kind: "app", owner: parts[0], uid: parts[2] };
    if (parts.length === 5 && parts[3] === "c" && checkName(parts[4]) === null)
      return { kind: "collection", owner: parts[0], uid: parts[2], name: parts[4] };
    return { kind: "other", owner: parts[0], uid: parts[2] };
  }
  if (parts[1] === "claims" && parts.length === 5 && isPub(parts[0]) && isPub(parts[2]) && UID.test(parts[3]))
    return { kind: "claims", arbiter: parts[0], owner: parts[2], uid: parts[3], name: parts[4] };
  return null;
}

export function checkName(name) {
  return typeof name === "string" && name.length >= 1 && name.length <= LIMITS.name && /^[A-Za-z0-9_-]+$/.test(name)
    ? null
    : `“${name}” is not a collection name: use letters, digits, _ and - (up to ${LIMITS.name}).`;
}

/** A record key as apps use it: 1 to 100 characters, no control characters and no `~`. */
export function checkKey(key) {
  if (typeof key !== "string" || !key.length || [...key].length > LIMITS.key || /[\u0000-\u001f\u007f~]/.test(key))
    return `A key is 1 to ${LIMITS.key} characters, without line breaks or “~”.`;
  return null;
}

/**
 * The key a record is stored under. The owner's records use the key as it is; anyone
 * else's end in `~<their pub>`, which their certificate requires, so nobody can write
 * over another person's record.
 */
export const gunKey = (key, writer, owner) => (writer === owner ? key : `${key}~${writer}`);

/** `{key, writer}` from a stored key, or null when it is not one of ours. */
export function splitKey(stored, owner) {
  const at = stored.indexOf("~");
  if (at < 0) return checkKey(stored) === null ? { key: stored, writer: owner } : null;
  const key = stored.slice(0, at);
  const writer = stored.slice(at + 1);
  if (checkKey(key) !== null || !isPub(writer) || writer === owner) return null;
  return { key, writer };
}

/**
 * A manifest as the owner publishes it: the `tinker-shared` collections with their
 * defaults filled in (`tinker_core::shared::parse` does that on the desktop), plus
 * `open`, `epochs` (a `clear` moves a collection to a new epoch) and `members`.
 * Returns `{manifest}` or `{error}`.
 */
export function normalizeManifest(raw) {
  if (!raw || typeof raw !== "object") return { error: "The page has no shared data." };
  const src = raw.collections || {};
  const names = Object.keys(src);
  if (!names.length) return { error: "The tinker-shared block names no collections." };
  if (names.length > LIMITS.collections) return { error: `A page can have up to ${LIMITS.collections} shared collections.` };
  const collections = {};
  for (const name of names) {
    const err = checkName(name);
    if (err) return { error: err };
    const c = src[name] || {};
    const write = c.write ?? "visitors";
    if (!["owner", "visitors", "members"].includes(write)) return { error: `“${name}”: write is owner, visitors or members.` };
    const read = c.read ?? (write === "owner" ? "public" : "private");
    if (!["public", "private", "members"].includes(read)) return { error: `“${name}”: read is public, private or members.` };
    if (read === "members" && write === "visitors") return { error: `“${name}”: visitors cannot write what only members read.` };
    const perVisitor = c.perVisitor ?? LIMITS.perVisitor.default;
    const max = c.max ?? LIMITS.records.default;
    if (!(Number.isInteger(perVisitor) && perVisitor >= 1 && perVisitor <= LIMITS.perVisitor.max))
      return { error: `perVisitor of “${name}” must be 1 to ${LIMITS.perVisitor.max}.` };
    if (!(Number.isInteger(max) && max >= 1 && max <= LIMITS.records.max))
      return { error: `max of “${name}” must be 1 to ${LIMITS.records.max}.` };
    collections[name] = { write, read, perVisitor, max };
  }
  const epochs = {};
  for (const name of names) epochs[name] = Number.isInteger(raw.epochs?.[name]) ? raw.epochs[name] : 0;
  const members = {};
  for (const [pub, m] of Object.entries(raw.members || {}))
    if (isPub(pub) && m && (m.role === "member" || m.role === "viewer"))
      members[pub] = { role: m.role, name: String(m.name || "").slice(0, 80), epub: typeof m.epub === "string" ? m.epub : undefined };
  const obj = (x) => (x && typeof x === "object" ? x : null);
  return {
    manifest: {
      v: 1,
      collections,
      open: raw.open !== false,
      epochs,
      members,
      ownerEpub: typeof raw.ownerEpub === "string" ? raw.ownerEpub : undefined,
      groupKeys: obj(raw.groupKeys),
      locked: obj(raw.locked),
    },
  };
}

/** Who someone is to this page. */
export function roleOf(manifest, owner, pub) {
  if (pub === owner) return "owner";
  const m = manifest.members?.[pub];
  if (m) return m.role; // "member" or "viewer"
  return "visitor";
}

/** Whether `role` may add records to collection `c`. */
export function mayWrite(c, role, open) {
  if (role === "owner") return true;
  if (role === "viewer") return false;
  if (c.write === "owner") return false;
  if (c.write === "members") return role === "member";
  return role === "member" || open; // visitors, while the page takes answers
}

/** A stored record: the app's value (or its ciphertext) with times, epoch and claim flag. */
export function encodeRecord({ v, e, ek, g, at, updated, epoch, claim, moved }) {
  const r = { at, u: updated, ep: epoch };
  if (moved) r.mv = String(moved).slice(0, 64); // moved from the old engine: who sent it there
  if (e !== undefined) {
    r.e = e;
    if (ek) r.ek = ek; // sealed for the owner by its writer (private)
    if (g) r.g = g === true ? 1 : g; // sealed with the members' group key of that generation
  } else r.v = v === undefined ? null : v;
  if (claim) r.cl = 1;
  return JSON.stringify(r);
}

export function decodeRecord(s) {
  if (typeof s !== "string") return null;
  try {
    const r = JSON.parse(s);
    if (!r || typeof r !== "object" || !Number.isFinite(r.at) || !Number.isInteger(r.ep)) return null;
    return {
      v: r.v, e: r.e, ek: r.ek, g: Number.isInteger(r.g) && r.g > 0 ? r.g : 0, at: r.at, updated: Number.isFinite(r.u) ? r.u : r.at, epoch: r.ep,
      claim: r.cl === 1, moved: typeof r.mv === "string" ? r.mv : undefined,
    };
  } catch {
    return null;
  }
}

const bytes = (s) => (typeof TextEncoder !== "undefined" ? new TextEncoder().encode(s).length : s.length);

/** The size limit for a record written by `role`. */
export const valueLimit = (role) => (role === "owner" ? LIMITS.ownerValue : LIMITS.visitorValue);

/**
 * Whether the super node should take this write. `stored` is the raw string as it goes
 * in the graph (`null` for a tombstone), `signer` the pub that signed it (SEA's `*`,
 * or the owner when there is none), `existing` the collection's current records
 * (Map of stored key → decoded record). Returns null or why not.
 */
export function checkWrite({ manifest, owner, name, stored, value, signer, existing }) {
  const c = manifest.collections[name];
  if (!c) return `This page has no shared collection “${name}”.`;
  const k = splitKey(stored, owner);
  if (!k) return "That is not a record key.";
  if (k.writer !== signer) return "A record must be written by the person its key names.";
  const role = roleOf(manifest, owner, signer);
  if (value === null) return null; // removing your own record is always allowed
  if (!mayWrite(c, role, manifest.open)) return manifest.open ? "Only the owner adds records here." : "This page is not taking answers now.";
  if (typeof value !== "string") return "A record is stored as text.";
  if (bytes(value) > valueLimit(role) + 2048) return "That record is too large.";
  const r = decodeRecord(value);
  if (!r) return "That is not a record.";
  if (r.epoch !== (manifest.epochs[name] || 0)) return "That record belongs to data that was cleared.";
  if (role === "owner") return null;
  if (existing.has(stored) && existing.get(stored)) return null; // updating your own
  let mine = 0;
  let all = 0;
  for (const [sk, rec] of existing) {
    if (!rec || rec.epoch !== r.epoch) continue;
    all++;
    if (splitKey(sk, owner)?.writer === signer) mine++;
  }
  if (mine >= c.perVisitor) return `You can send up to ${c.perVisitor} here.`;
  if (all >= c.max) return `“${name}” is full.`;
  return null;
}

/**
 * The collection as `tinker.shared` shows it, from the graph. `raw` is a Map of stored
 * key → stored string (or null), `claims` a Map of key → arbiter decision
 * (`{w: winner pub}`), `me` the viewer's pub, `reveal(record, writer)` returns the
 * value the viewer may see or `undefined` (private records, locked pages).
 * Records are ordered by time; past `perVisitor` and `max` they are left out, oldest
 * first kept, so everyone leaves out the same ones.
 */
export function view({ manifest, owner, name, raw, claims, me, reveal }) {
  const c = manifest.collections[name];
  const epoch = manifest.epochs[name] || 0;
  const rows = [];
  for (const [sk, s] of raw) {
    if (s == null) continue;
    const k = splitKey(sk, owner);
    const r = decodeRecord(s);
    if (!k || !r || r.epoch !== epoch) continue;
    rows.push({ sk, ...k, r });
  }
  rows.sort((a, b) => a.r.at - b.r.at || (a.sk < b.sk ? -1 : 1));
  // Limits first, in time order, so everyone drops the same records.
  const per = new Map();
  let counted = 0;
  const kept = [];
  for (const row of rows) {
    if (row.writer !== owner) {
      const n = (per.get(row.writer) || 0) + 1;
      per.set(row.writer, n);
      if (n > c.perVisitor || counted >= c.max) continue;
      counted++;
    }
    kept.push(row);
  }
  // Then one record per key: the owner's; else the claim the arbiter chose (a claim it
  // has not decided yet shows nobody's); else the first sent.
  const byKey = new Map();
  for (const row of kept) (byKey.get(row.key) || byKey.set(row.key, []).get(row.key)).push(row);
  const out = [];
  for (const [key, list] of byKey) {
    let row = list.find((x) => x.writer === owner);
    if (!row) {
      const won = claims?.get(key)?.w;
      row = list.some((x) => x.r.claim) ? list.find((x) => x.r.claim && x.writer === won) : list[0];
    }
    if (!row) continue;
    const rec = {
      key,
      mine: row.writer === me && !row.r.moved,
      at: row.r.at,
      updated: row.r.updated,
      // A record moved from the old engine was a visitor's, written over by the owner's app.
      author: row.r.moved ? "visitor:" + row.r.moved : row.writer === owner ? "owner" : row.writer,
    };
    const value = reveal(row.r, row.writer, c, row.sk);
    if (value !== undefined) rec.value = value;
    out.push(rec);
  }
  return out.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
}

/** Whether `key` is taken for a claim by someone other than `pub`. */
export function takenBy(claims, key, pub) {
  const w = claims?.get(key)?.w;
  return w && w !== pub ? w : null;
}

/** The arbiter's choice for a claim, as stored in its space. */
export const encodeClaim = (winner, at) => JSON.stringify({ w: winner, at });
export function decodeClaim(s) {
  if (typeof s !== "string") return null;
  try {
    const r = JSON.parse(s);
    return r && isPub(r.w) ? r : null;
  } catch {
    return null;
  }
}
