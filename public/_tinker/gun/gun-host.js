// The data host: `tinker.shared` on GUN for one participant (the owner's Tinker, a
// member's Tinker, or a visitor's browser on tinker.click).
//
// It runs in a trusted page, never in the app: apps have no network and never see the
// keys. The bridge hands it the calls the runtime already makes (`shared_list` with
// `since`, `shared_op` with `op`), and it answers them from its copy of the graph, which
// GUN keeps in sync with the super node. Gun and SEA are passed in, so the same file runs
// in the host pages (window.Gun) and in the super node's tests (Node.js).
//
// docs/GUN-SHARED-DATA-DESIGN.md has the design; shared-rules.js the rules.

import {
  souls,
  normalizeManifest,
  roleOf,
  mayWrite,
  gunKey,
  splitKey,
  checkKey,
  encodeRecord,
  decodeRecord,
  valueLimit,
  view,
  takenBy,
  decodeClaim,
  isPub,
} from "./shared-rules.js?v=8ab156b0ca";

const CLAIM_WAIT = 8000; // how long a claim waits for the arbiter
const ACK_WAIT = 2500; // after this a write is kept locally and sent when the relay is back
const now = () => Date.now();
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
const sizeOf = (s) => new TextEncoder().encode(s).length;

/**
 * `peers`: the super node's address(es) (`gun_relay` in /v1/health), or [] for a copy
 * that stays on this device. `pair`: this participant's SEA key pair. `arbiter`: the
 * super node's arbiter pub (`gun_arbiter`). `gunOptions` go to Gun as they are (storage).
 */
export function createDataHost({ Gun, SEA, peers = [], pair, arbiter, gunOptions = {} }) {
  if (!pair?.pub || !pair?.priv) throw new Error("The data host needs a key pair.");
  const gun = Gun({ peers, axe: false, multicast: false, ...gunOptions });
  const user = gun.user();
  const ready = new Promise((resolve, reject) =>
    user.auth(pair, (ack) => (ack && ack.err ? reject(new Error(ack.err)) : resolve())),
  );

  // Writes not yet acknowledged by a relay: sent again whenever a peer (re)connects.
  const outbox = new Map();
  const send = (soul, key, value, opt) =>
    new Promise((resolve, reject) => {
      const id = soul + "\u0000" + key;
      outbox.set(id, { soul, key, value, opt });
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ synced: false });
      }, peers.length ? ACK_WAIT : 0);
      gun.get(soul).get(key).put(value, (ack) => {
        if (ack?.err) {
          outbox.delete(id);
          if (done) return;
          done = true;
          clearTimeout(t);
          reject(new Error(String(ack.err)));
          return;
        }
        if (ack?.ok || ack?.ok === 0) outbox.delete(id);
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve({ synced: true });
      }, opt ? { opt } : undefined);
    });
  gun.on("hi", () => {
    for (const { soul, key, value, opt } of outbox.values())
      gun.get(soul).get(key).put(value, (ack) => {
        if (ack && !ack.err) outbox.delete(soul + "\u0000" + key);
      }, opt ? { opt } : undefined);
  });

  const spaces = new Map();

  /** The shared data of app `uid` owned by `owner` (a pub). */
  function space(owner, uid) {
    const id = owner + "/" + uid;
    if (!spaces.has(id)) spaces.set(id, makeSpace(owner, uid));
    return spaces.get(id);
  }

  function makeSpace(owner, uid) {
    if (!isPub(owner)) throw new Error("That is not a page's owner.");
    const me = pair.pub;
    const s = {
      seq: 1,
      manifest: null,
      error: null,
      certs: {},
      raw: new Map(), // collection → Map(stored key → string|null)
      claims: new Map(), // collection → Map(key → {w, at})
      plain: new Map(), // stored string → decrypted value
      subs: [],
      waiters: new Set(),
      pageKey: null,
      ring: null, // the members' group keys: generation → key (a new one each time someone is taken out)
      ringFrom: null, // the wrapped ring it came from, to notice a new one
      code: null,
    };
    const bump = () => {
      s.seq++;
      for (const w of s.waiters) w();
    };
    const appSoul = souls.app(owner, uid);

    const onApp = (node) => {
      if (!node) return;
      if (typeof node.manifest === "string") {
        try {
          const m = normalizeManifest(JSON.parse(node.manifest));
          s.manifest = m.manifest || null;
          s.error = m.error || null;
          if (s.manifest) watchCollections();
        } catch {
          s.error = "The page's shared data could not be read.";
        }
      }
      for (const [k, v] of Object.entries(node)) if (k === "cert" || k.startsWith("mcert:")) s.certs[k] = v;
      unlock().finally(bump);
    };
    gun.get(appSoul).on(onApp);
    s.subs.push(() => gun.get(appSoul).off());

    const watched = new Set();
    function watchCollections() {
      for (const name of Object.keys(s.manifest.collections)) {
        if (watched.has(name)) continue;
        watched.add(name);
        const raw = new Map();
        s.raw.set(name, raw);
        const cSoul = souls.collection(owner, uid, name);
        gun.get(cSoul).on((node) => {
          if (!node) return;
          for (const [k, v] of Object.entries(node)) {
            if (k === "_") continue;
            if (raw.get(k) === v) continue;
            raw.set(k, v ?? null);
            if (typeof v === "string") decrypt(v, k);
          }
          bump();
        });
        s.subs.push(() => gun.get(cSoul).off());
        if (arbiter) {
          const decided = new Map();
          s.claims.set(name, decided);
          const aSoul = souls.claims(arbiter, owner, uid, name);
          gun.get(aSoul).on((node) => {
            if (!node) return;
            for (const [k, v] of Object.entries(node)) {
              if (k === "_") continue;
              const d = decodeClaim(v);
              if (d) decided.set(k, d);
              else decided.delete(k);
            }
            bump();
          });
          s.subs.push(() => gun.get(aSoul).off());
        }
      }
    }

    // Encryption. Private records: a secret between their writer and the owner (ECDH),
    // so only those two can read them. "members" collections: a group key the owner gives
    // each member. A page with an access code: everything else under a page key that the
    // code unwraps.
    const ownerEpub = () => s.manifest?.ownerEpub;
    async function unlock() {
      const m = s.manifest;
      if (!m) return;
      if (m.locked && !s.pageKey) {
        try {
          // A code that was removed leaves the page key in the open, so what was sent
          // under it stays readable without encrypting everything again.
          if (m.locked.open) s.pageKey = m.locked.open;
          else if (me === owner && m.locked.owner) s.pageKey = await SEA.decrypt(m.locked.owner, await SEA.secret(pair.epub, pair));
          else if (s.code) s.pageKey = await SEA.decrypt(m.locked.code, await SEA.work(s.code, m.locked.salt));
          else if (m.members?.[me] && m.locked.members?.[me])
            s.pageKey = await SEA.decrypt(m.locked.members[me], await SEA.secret(ownerEpub(), pair));
        } catch {}
        // What is already here is opened before anyone reads it (`enterCode` waits for this).
        if (s.pageKey) {
          const all = [];
          for (const raw of s.raw.values()) for (const [k, v] of raw) if (typeof v === "string") all.push(decrypt(v, k));
          await Promise.all(all);
        }
      }
      const wrapped = m.groupKeys?.[me === owner ? owner : me];
      if (wrapped && wrapped !== s.ringFrom) {
        try {
          const ring = await SEA.decrypt(wrapped, await SEA.secret(me === owner ? pair.epub : ownerEpub(), pair));
          // The first members had one key, not a ring: it is generation 1.
          const next = typeof ring === "string" ? { 1: ring } : ring && typeof ring === "object" ? ring : null;
          // An older manifest coming in late never takes a newer generation away.
          if (next && Math.max(0, ...Object.keys(next).map(Number)) >= ringGen()) {
            s.ring = next;
            s.ringFrom = wrapped;
            // Records sealed with a generation not held before can be opened now.
            const all = [];
            for (const raw of s.raw.values()) for (const [k, v] of raw) if (typeof v === "string") all.push(decrypt(v, k));
            await Promise.all(all);
          }
        } catch {}
      }
    }

    function ringGen() {
      return Math.max(0, ...Object.keys(s.ring || {}).map(Number));
    }

    async function decrypt(stored, sk) {
      const r = decodeRecord(stored);
      if (!r || r.e === undefined || s.plain.has(stored)) return;
      const k = splitKey(sk, owner);
      if (!k) return;
      let value;
      try {
        if (r.ek) {
          // Only the writer and the owner hold this secret.
          if (me === owner) value = await SEA.decrypt(r.e, await SEA.secret(r.ek, pair));
          else if (k.writer === me) value = await SEA.decrypt(r.e, await SEA.secret(ownerEpub(), pair));
        } else if (r.g && s.ring?.[r.g]) value = await SEA.decrypt(r.e, s.ring[r.g]);
        else if (s.pageKey) value = await SEA.decrypt(r.e, s.pageKey);
      } catch {}
      if (value !== undefined) {
        s.plain.set(stored, value);
        bump();
      }
    }

    function records(name) {
      const c = s.manifest.collections[name];
      const raw = s.raw.get(name) || new Map();
      const role = roleOf(s.manifest, owner, me);
      return view({
        manifest: s.manifest,
        owner,
        name,
        raw,
        claims: s.claims.get(name),
        me,
        reveal: (r, writer, _c, sk) => (r.e === undefined ? r.v : s.plain.get(raw.get(sk))),
      }).map((rec) => {
        // Who wrote a private record is the owner's business only.
        if (role !== "owner" && c.read === "private" && rec.author !== "owner") rec.author = rec.mine ? me : "visitor";
        return rec;
      });
    }

    /** What `shared_list` answers: the whole page, or `{seq, unchanged}`. */
    async function list(args = {}) {
      await ready;
      if (!s.manifest) await waitFor(() => s.manifest || s.error, 4000);
      if (!s.manifest) throw new Error(s.error || "This page shares nothing yet, or the server cannot be reached.");
      if (args.since != null && args.since === s.seq) return { seq: s.seq, unchanged: true };
      const role = roleOf(s.manifest, owner, me);
      const collections = {};
      for (const [name, c] of Object.entries(s.manifest.collections)) collections[name] = { ...c, records: records(name) };
      return {
        seq: s.seq,
        open: s.manifest.open,
        role,
        locked: !!s.manifest.locked && !s.pageKey,
        synced: outbox.size === 0,
        collections,
      };
    }

    function waitFor(test, ms) {
      if (test()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const w = () => {
          if (!test()) return;
          s.waiters.delete(w);
          clearTimeout(t);
          resolve(true);
        };
        const t = setTimeout(() => {
          s.waiters.delete(w);
          resolve(false);
        }, ms);
        s.waiters.add(w);
      });
    }

    async function seal(c, value, name) {
      const json = value === undefined ? null : value;
      if (c.read === "private") {
        // Sealed between its writer and the owner; the owner's own, for the owner alone.
        const to = me === owner ? pair.epub : ownerEpub();
        if (!to) throw new Error("The page is missing its owner's key; publish it again.");
        return { e: await SEA.encrypt(json, await SEA.secret(to, pair)), ek: pair.epub };
      }
      if (c.read === "members" && s.manifest.groupKeys) {
        const g = ringGen();
        if (!g) throw new Error("You are not a member of this app's data.");
        return { e: await SEA.encrypt(json, s.ring[g]), g };
      }
      if (s.manifest.locked) {
        if (!s.pageKey) throw new Error("This page needs its access code.");
        return { e: await SEA.encrypt(json, s.pageKey) };
      }
      return { v: json };
    }

    const certFor = () => s.certs["mcert:" + me] || s.certs.cert;

    async function write(name, key, rec) {
      const sk = gunKey(key, me, owner);
      const value = rec === null ? null : encodeRecord(rec);
      if (value && sizeOf(value) > valueLimit(roleOf(s.manifest, owner, me)) + 2048) throw new Error("That is too much to send at once.");
      let opt = null;
      if (me !== owner) {
        // A member's own certificate may arrive a moment after the manifest that names them.
        if (s.manifest.members[me]) await waitFor(() => s.certs["mcert:" + me], 3000);
        opt = { cert: certFor() };
        if (!opt.cert) throw new Error("This page is not taking answers.");
      }
      // Shown at once, before the relay has it; taken back if it is refused.
      const raw = s.raw.get(name);
      const before = raw.has(sk) ? raw.get(sk) : undefined;
      raw.set(sk, value);
      if (value) decrypt(value, sk);
      bump();
      try {
        return await send(souls.collection(owner, uid, name), sk, value, opt);
      } catch (e) {
        if (before === undefined) raw.delete(sk);
        else raw.set(sk, before);
        bump();
        throw e;
      }
    }

    /** What `shared_op` does: claim, add, remove, put, clear. */
    async function op(args) {
      await ready;
      if (!s.manifest) await waitFor(() => s.manifest || s.error, 4000);
      if (!s.manifest) throw new Error(s.error || "The server cannot be reached.");
      const name = String(args.collection ?? "");
      const c = s.manifest.collections[name];
      if (!c) throw new Error(`This page has no shared collection “${name}”.`);
      const role = roleOf(s.manifest, owner, me);
      const raw = s.raw.get(name);
      const epoch = s.manifest.epochs[name] || 0;
      // Counted from the graph, not the view: a claim the arbiter has not decided yet is
      // not shown, but it counts against the limit (as it does on the super node).
      const mineNow = () =>
        [...raw].filter(([sk, v]) => v != null && splitKey(sk, owner)?.writer === me && decodeRecord(v)?.epoch === epoch);
      const room = () => {
        if (role === "owner") {
          if (records(name).length >= c.max) throw new Error(`“${name}” is full.`);
          return;
        }
        if (!mayWrite(c, role, s.manifest.open))
          throw new Error(
            role === "viewer" ? "You can only look at this app's data." : s.manifest.open ? "Only the owner can change this." : "This page is not taking answers now.",
          );
        if (mineNow().length >= c.perVisitor) throw new Error(`You can send up to ${c.perVisitor} here.`);
        if (records(name).length >= c.max) throw new Error(`“${name}” is full.`);
      };
      let key = args.key == null ? null : String(args.key);
      const t = now();
      switch (args.op) {
        case "add": {
          room();
          key = randomKey();
          const r = await write(name, key, { ...(await seal(c, args.value, name)), at: t, updated: t, epoch });
          return { ok: true, key, seq: s.seq, ...r };
        }
        case "put": {
          if (role !== "owner") throw new Error("Only the owner can put records.");
          if (checkKey(key)) throw new Error(checkKey(key));
          const old = decodeRecord(raw.get(key));
          if (!old) room();
          const r = await write(name, key, { ...(await seal(c, args.value, name)), at: old?.at ?? t, updated: t, epoch });
          return { ok: true, key, seq: s.seq, ...r };
        }
        case "claim": {
          if (checkKey(key)) throw new Error(checkKey(key));
          const sk = gunKey(key, me, owner);
          const old = decodeRecord(raw.get(sk));
          const sealed = await seal(c, args.value, name);
          if (role === "owner") {
            const r = await write(name, key, { ...sealed, at: old?.at ?? t, updated: t, epoch });
            return { ok: true, key, seq: s.seq, ...r };
          }
          const claims = s.claims.get(name);
          if (!claims) throw new Error("Claims need the Tinker server, which this copy has no address for.");
          if (takenBy(claims, key, me) || records(name).some((r) => r.key === key && !r.mine)) return { ok: false, taken: true };
          if (!old) room();
          await write(name, key, { ...sealed, at: old?.at ?? t, updated: t, epoch, claim: true });
          const decided = await waitFor(() => claims.get(key), CLAIM_WAIT);
          if (!decided) throw new Error("The Tinker server did not answer; try again in a moment.");
          if (claims.get(key).w === me) return { ok: true, key, seq: s.seq };
          await write(name, key, null); // lost: take ours back
          return { ok: false, taken: true };
        }
        case "remove": {
          if (checkKey(key)) throw new Error(checkKey(key));
          if (role === "owner") {
            // The owner may remove anyone's record under this key.
            let removed = false;
            for (const [sk, v] of raw) {
              if (v == null || splitKey(sk, owner)?.key !== key) continue;
              removed = true;
              raw.set(sk, null);
              await send(souls.collection(owner, uid, name), sk, null, null);
            }
            bump();
            return { ok: true, key, removed, seq: s.seq };
          }
          const sk = gunKey(key, me, owner);
          if (raw.get(sk) == null) return { ok: true, key, removed: false };
          await write(name, key, null);
          return { ok: true, key, removed: true, seq: s.seq };
        }
        case "clear": {
          if (role !== "owner") throw new Error("Only the owner can clear a collection.");
          const m = { ...s.manifest, epochs: { ...s.manifest.epochs, [name]: epoch + 1 } };
          await publishManifest(m);
          for (const [sk, v] of raw) if (v != null) {
            raw.set(sk, null);
            send(souls.collection(owner, uid, name), sk, null, null);
          }
          bump();
          return { ok: true, key: null, seq: s.seq };
        }
        default:
          throw new Error(`Unknown change: ${args.op}`);
      }
    }

    // The owner's side: what the page shares, who may write, and the access code.

    async function publishManifest(m) {
      s.manifest = m;
      watchCollections();
      bump();
      return send(appSoul, "manifest", JSON.stringify(m), null);
    }

    const policies = (m, pred) =>
      Object.entries(m.collections)
        .filter(([, c]) => pred(c))
        .map(([name]) => ({ "#": { "=": souls.certPath(uid, name) }, "+": "*" }));

    // `m` is the manifest about to be published. Not `s.manifest`: while these writes are
    // on their way, GUN hands back the stored manifest, which does not have the change yet.
    async function writeCerts(m) {
      const pv = policies(m, (c) => c.write === "visitors");
      if (pv.length) {
        const cert = await SEA.certify("*", pv, pair);
        s.certs.cert = cert;
        await send(appSoul, "cert", cert, null);
      } else {
        s.certs.cert = null;
        await send(appSoul, "cert", null, null);
      }
      for (const [pub, mem] of Object.entries(m.members)) {
        const pm = mem.role === "member" ? policies(m, (c) => c.write !== "owner") : [];
        const cert = pm.length ? await SEA.certify(pub, pm, pair) : null;
        s.certs["mcert:" + pub] = cert;
        await send(appSoul, "mcert:" + pub, cert, null);
      }
    }

    /**
     * Publish or republish: `collections` as `tinker_core::shared` parsed them, `open`,
     * and `code` (a string sets the access code, "" removes it, undefined keeps it).
     */
    async function publish({ collections, open = true, code } = {}) {
      await ready;
      if (me !== owner) throw new Error("Only the owner publishes the page.");
      if (!s.manifest) await waitFor(() => s.manifest, peers.length ? 1500 : 0);
      const prev = s.manifest || { epochs: {}, members: {} };
      const n = normalizeManifest({ collections, open, epochs: prev.epochs, members: prev.members });
      if (n.error) throw new Error(n.error);
      const m = { ...n.manifest, ownerEpub: pair.epub, groupKeys: prev.groupKeys || null, locked: prev.locked || null };
      if (code !== undefined) {
        if (code) m.locked = await lockWith(code, m);
        else if (m.locked) {
          // No code any more: the page key goes in the open (see `unlock`).
          if (!s.pageKey) await unlock();
          m.locked = s.pageKey ? { open: s.pageKey } : null;
        }
      }
      await writeCerts(m);
      return publishManifest(m);
    }

    async function lockWith(code, m) {
      const pageKey = s.pageKey || SEA.random(32).toString("base64");
      const salt = SEA.random(16).toString("base64");
      const self = await SEA.secret(pair.epub, pair);
      const members = {};
      for (const pub of Object.keys(m.members)) {
        const epub = m.members[pub].epub;
        if (epub) members[pub] = await SEA.encrypt(pageKey, await SEA.secret(epub, pair));
      }
      s.pageKey = pageKey;
      // The code itself, for the owner alone: the Publish dialog shows it when publishing again.
      const ownerCode = await SEA.encrypt(code, self);
      return { salt, code: await SEA.encrypt(pageKey, await SEA.work(code, salt)), owner: await SEA.encrypt(pageKey, self), ownerCode, members };
    }

    /** The owner's settings of the space, for the Publish dialog: `{open, code, locked}`; null when it has none yet. */
    async function settings() {
      await ready;
      if (me !== owner) throw new Error("Only the owner can do that.");
      if (!s.manifest) await waitFor(() => s.manifest, peers.length ? 3000 : 0);
      const m = s.manifest;
      if (!m) return null;
      let code = "";
      if (m.locked?.ownerCode && !m.locked.open) {
        try {
          code = String((await SEA.decrypt(m.locked.ownerCode, await SEA.secret(pair.epub, pair))) ?? "");
        } catch {}
      }
      return { open: m.open !== false, code, locked: !!m.locked && !m.locked.open };
    }

    /**
     * Add or change a member: `{pub, epub, role: "member"|"viewer", name}`. An app never
     * published has no rules in its space yet: `collections` (its tinker-shared block) are
     * written first, closed to visitors.
     */
    async function setMember({ pub, epub, role = "member", name = "", collections }) {
      await ready;
      if (me !== owner) throw new Error("Only the owner shares the data.");
      if (!isPub(pub) || pub === owner) throw new Error("That is not a Tinker user's key.");
      if (!s.manifest) await waitFor(() => s.manifest, peers.length ? 3000 : 0);
      if (!s.manifest) {
        if (!collections) throw new Error("This app's data has no rules yet; send the app with its data again.");
        await publish({ collections, open: false });
      }
      const m = structuredClone(s.manifest);
      m.members[pub] = { role, name: String(name).slice(0, 80), epub };
      if (!ringGen()) s.ring = { 1: SEA.random(32).toString("base64") };
      m.groupKeys = { ...(m.groupKeys || {}) };
      if (!m.groupKeys[owner]) m.groupKeys[owner] = s.ringFrom = await SEA.encrypt(s.ring, await SEA.secret(pair.epub, pair));
      m.groupKeys[pub] = await SEA.encrypt(s.ring, await SEA.secret(epub, pair));
      if (m.locked && s.pageKey) m.locked = { ...m.locked, members: { ...m.locked.members, [pub]: await SEA.encrypt(s.pageKey, await SEA.secret(epub, pair)) } };
      await writeCerts(m);
      return publishManifest(m);
    }

    /**
     * Take a member out. What they already have stays with them; new writes need a new
     * certificate, and what the others write from now on is sealed with a new group key
     * that only they get (with the older ones, to read what is there).
     */
    async function removeMember(pub) {
      await ready;
      if (me !== owner) throw new Error("Only the owner shares the data.");
      if (!s.manifest) await waitFor(() => s.manifest, peers.length ? 3000 : 0);
      if (!s.manifest?.members[pub]) return;
      const m = structuredClone(s.manifest);
      delete m.members[pub];
      if (m.groupKeys) {
        delete m.groupKeys[pub];
        const g = ringGen();
        if (g) {
          const ring = { ...s.ring, [g + 1]: SEA.random(32).toString("base64") };
          const groupKeys = { [owner]: await SEA.encrypt(ring, await SEA.secret(pair.epub, pair)) };
          for (const [p, mem] of Object.entries(m.members)) if (mem.epub) groupKeys[p] = await SEA.encrypt(ring, await SEA.secret(mem.epub, pair));
          m.groupKeys = groupKeys;
          s.ring = ring;
          s.ringFrom = groupKeys[owner];
        }
      }
      if (m.locked?.members) delete m.locked.members[pub];
      s.certs["mcert:" + pub] = null;
      await send(appSoul, "mcert:" + pub, null, null);
      return publishManifest(m);
    }

    async function setOpen(open) {
      await ready;
      if (me !== owner) throw new Error("Only the owner can do that.");
      return publishManifest({ ...s.manifest, open: !!open });
    }

    /** A visitor's access code, for a locked page. Resolves whether it opened the page. */
    async function enterCode(code) {
      s.code = String(code);
      s.pageKey = null;
      await unlock();
      bump();
      return !!s.pageKey;
    }

    /**
     * Write records from the old engine into the space, as the owner (migration). `listing` is
     * what the server answered the owner (`{collections: {name: {records: [...]}}}`); each
     * record keeps its key, value and times and is marked as moved from its old author, so
     * apps still show it as a visitor's. Records already here unchanged are not written again,
     * so a move can be run again after the page took more answers.
     */
    async function importRecords(listing) {
      await ready;
      if (me !== owner) throw new Error("Only the owner moves the page's data.");
      if (!s.manifest) await waitFor(() => s.manifest, 4000);
      if (!s.manifest) throw new Error("Publish the page's rules into the space first.");
      let written = 0;
      for (const [name, col] of Object.entries(listing?.collections || {})) {
        const c = s.manifest.collections[name];
        if (!c) continue;
        const raw = s.raw.get(name);
        const epoch = s.manifest.epochs[name] || 0;
        for (const r of col.records || []) {
          if (checkKey(String(r.key))) continue;
          const at = Number(r.at) * 1000 || now();
          const updated = Number(r.updated) * 1000 || at;
          const old = decodeRecord(raw.get(r.key));
          if (old && old.updated >= updated) continue;
          const moved = r.author && r.author !== "owner" ? String(r.author) : "";
          await write(name, String(r.key), { ...(await seal(c, r.value, name)), at, updated, epoch, moved });
          written++;
        }
      }
      return written;
    }

    /** Who the data is shared with: `[{pub, epub, role, name}]`, once the manifest has come in (empty if it never was shared). */
    async function members() {
      await ready;
      if (!s.manifest) await waitFor(() => s.manifest, 3000);
      return Object.entries(s.manifest?.members || {}).map(([pub, m]) => ({ pub, epub: m.epub, role: m.role, name: m.name }));
    }

    function close() {
      for (const off of s.subs) off();
      s.subs = [];
      spaces.delete(owner + "/" + uid);
    }

    return { list, op, publish, importRecords, setOpen, setMember, removeMember, enterCode, members, settings, close, get seq() { return s.seq; } };
  }

  return {
    space,
    ready,
    pub: pair.pub,
    /** Writes waiting for the relay. */
    pending: () => outbox.size,
    /** Stop for good: signed out (the pair leaves memory) and disconnected, with no reconnecting. */
    close() {
      for (const sp of [...spaces.values()]) sp.close();
      try {
        user.leave();
      } catch {}
      try {
        // GUN reconnects a peer while it is listed in opt.peers: unlist it, then close the socket.
        const peersOpen = gun._.opt.peers || {};
        for (const [url, p] of Object.entries(peersOpen)) {
          delete peersOpen[url];
          clearTimeout(p.defer);
          try {
            p.wire && p.wire.close && p.wire.close();
          } catch {}
        }
      } catch {}
      try {
        gun.off();
      } catch {}
    },
    gun,
  };
}
