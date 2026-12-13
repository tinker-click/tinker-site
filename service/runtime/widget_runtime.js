(() => {
  "use strict";
  // Bridge from a sandboxed widget to the host page. The host validates the
  // sender, asks the user for approval where needed, and replies by id.
  const pending = new Map();
  let seq = 0;
  const call = (method, args) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      parent.postMessage({ __tenkts: "call", id, method, args: args || {} }, "*");
    });
  // On Android and iOS the page is top level, so `parent` is itself and the host is their native handler.
  const hasHost = parent !== window || !!window.tenktsHost || !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.tenkts);

  // Live theme: the host sends the tokens in force and again whenever the theme
  // or appearance changes. They go in a style element that follows the runtime
  // defaults. Values are checked so a message cannot smuggle in other CSS.
  const SAFE_VALUE = /^[^;{}<>\\@]{0,300}$/;
  const applyTheme = (m) => {
    if (!m.tokens || typeof m.tokens !== "object") return;
    let css = "";
    for (const [name, value] of Object.entries(m.tokens)) {
      if (/^--tk-[a-z0-9-]+$/.test(name) && typeof value === "string" && value && SAFE_VALUE.test(value)) {
        css += `${name}:${value};`;
      }
    }
    let el = document.getElementById("tk-theme");
    if (!el) {
      el = document.createElement("style");
      el.id = "tk-theme";
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = `:root{color-scheme:${m.dark ? "dark" : "light"};${css}}`;
    document.documentElement.setAttribute("data-tk-mode", m.dark ? "dark" : "light");
    // "tenkts-theme" is the old name; apps saved before the rename still listen for it.
    for (const name of ["tinker-theme", "tenkts-theme"]) {
      window.dispatchEvent(new CustomEvent(name, { detail: { dark: !!m.dark } }));
    }
  };

  // Bridge to the other windows when the screen is split (split_ui). The host
  // relays opaque payloads between the frames of one task: to every other
  // window, or to the one named with `to`. Incoming messages wait until the
  // page has registered a handler with peer.on / peer.handle, so a message
  // sent while another window loads is not lost.
  const peerState = { role: "main", index: 0, count: 1, open: false };
  const peerListeners = new Set();
  const peerChange = new Set();
  const peerWaiting = new Map(); // request id → { resolve, reject, timer }
  const peerEarly = [];
  let peerHandler = null;
  let peerSeq = 0;
  let peerReady;
  const peerReadyP = new Promise((r) => (peerReady = r));
  const peerPost = (payload, to) => parent.postMessage({ __tenkts: "peer", payload, to }, "*");
  const peerDeliver = (p, from) => {
    if (p.k === "res") {
      const w = peerWaiting.get(p.id);
      if (!w) return;
      peerWaiting.delete(p.id);
      clearTimeout(w.timer);
      p.error != null ? w.reject(new Error(String(p.error))) : w.resolve(p.data);
    } else if (p.k === "req") {
      Promise.resolve()
        .then(() => peerHandler(p.data, from))
        .then(
          (data) => peerPost({ k: "res", id: p.id, data }, from),
          (err) => peerPost({ k: "res", id: p.id, error: (err && err.message) || String(err) }, from)
        );
    } else if (p.k === "msg") {
      for (const fn of [...peerListeners]) {
        try {
          fn(p.data, from);
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }
      }
    }
  };
  const peerReceive = (p, from) => {
    if (!p || typeof p !== "object") return;
    const listening = p.k === "req" ? !!peerHandler : p.k === "msg" ? peerListeners.size > 0 : true;
    if (listening) peerDeliver(p, from);
    else peerEarly.push([p, from]);
  };
  const peerFlush = () => {
    for (const [p, from] of peerEarly.splice(0)) peerReceive(p, from);
  };

  // A WebGL canvas is cleared once it has been composited, so reading it back later
  // (toDataURL) gives a blank picture. The runtime runs before the app's scripts, so
  // WebGL contexts are created with preserveDrawingBuffer on, which keeps them readable.
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (typeof type === "string" && /^(experimental-)?webgl2?$/.test(type)) {
      attrs = { ...(attrs || {}), preserveDrawingBuffer: true };
    }
    return getContext.call(this, type, attrs);
  };

  // In `root`, a copy of the page, each canvas replaced by a picture of the live one.
  const canvasesToImages = (root) => {
    const live = document.querySelectorAll("canvas");
    root.querySelectorAll("canvas").forEach((c, i) => {
      try {
        const img = document.createElement("img");
        img.src = live[i].toDataURL();
        img.className = c.className;
        img.style.cssText = c.style.cssText;
        img.width = live[i].clientWidth;
        img.height = live[i].clientHeight;
        c.replaceWith(img);
      } catch {}
    });
  };

  // The page as it looks now, as HTML without scripts (for /export-to-pdf): form
  // fields keep what was typed, canvases and blob: pictures become data URLs, and
  // styles added through the CSSOM are written out.
  const snapshot = () => {
    const root = document.documentElement.cloneNode(true);
    const fields = document.querySelectorAll("input, textarea, select");
    root.querySelectorAll("input, textarea, select").forEach((el, i) => {
      const src = fields[i];
      if (!src) return;
      if (src.type === "checkbox" || src.type === "radio") el.toggleAttribute("checked", src.checked);
      else if (el.tagName === "TEXTAREA") el.textContent = src.value;
      else if (el.tagName === "SELECT") [...el.options].forEach((o, j) => o.toggleAttribute("selected", !!src.options[j]?.selected));
      else if (src.type !== "file" && src.type !== "password") el.setAttribute("value", src.value);
    });
    const styles = document.querySelectorAll("style");
    root.querySelectorAll("style").forEach((s, i) => {
      try {
        const rules = styles[i]?.sheet?.cssRules;
        if (rules?.length && !styles[i].textContent.trim()) s.textContent = [...rules].map((r) => r.cssText).join("\n");
      } catch {}
    });
    const imgs = document.querySelectorAll("img");
    root.querySelectorAll("img").forEach((el, i) => {
      const src = imgs[i];
      if (!src?.currentSrc.startsWith("blob:") || !src.naturalWidth) return;
      try {
        const c = document.createElement("canvas");
        c.width = src.naturalWidth;
        c.height = src.naturalHeight;
        c.getContext("2d").drawImage(src, 0, 0);
        el.src = c.toDataURL();
        el.removeAttribute("srcset");
      } catch {}
    });
    canvasesToImages(root);
    for (const s of root.querySelectorAll("script, iframe, video, audio, noscript")) s.remove();
    return "<!doctype html>" + root.outerHTML;
  };

  // A picture of the window as it looks now (for the /discover gallery): the page
  // is serialized into an SVG foreignObject and painted to a canvas of w × h.
  // Resolves to a JPEG data URL; rejects where the browser taints the canvas.
  const capture = async (w, h) => {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const root = document.documentElement.cloneNode(true);
    for (const s of root.querySelectorAll("script, iframe, video")) s.remove();
    canvasesToImages(root);
    const xml = new XMLSerializer().serializeToString(root);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`;
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    });
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    const bg = getComputedStyle(document.body || document.documentElement).backgroundColor;
    ctx.fillStyle = bg && bg !== "rgba(0, 0, 0, 0)" ? bg : "#fff";
    ctx.fillRect(0, 0, w, h);
    const k = Math.max(w / vw, h / vh); // cover: crop what overflows, evenly on both sides
    ctx.drawImage(img, (w - vw * k) / 2, (h - vh * k) / 2, vw * k, vh * k);
    // WebP is much smaller; a browser without it answers with a PNG, so ask for JPEG then.
    const webp = canvas.toDataURL("image/webp", 0.5);
    return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/jpeg", 0.5);
  };

  window.addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (m && m.__tenkts === "theme") return applyTheme(m);
    if (m && m.__tenkts === "capture") {
      return capture(Number(m.w) || 320, Number(m.h) || 200).then(
        (data) => parent.postMessage({ __tenkts: "captured", id: m.id, data }, "*"),
        () => parent.postMessage({ __tenkts: "captured", id: m.id, data: null }, "*")
      );
    }
    if (m && m.__tenkts === "snapshot") {
      let html = null;
      try {
        html = snapshot();
      } catch {}
      return parent.postMessage({ __tenkts: "snapshotted", id: m.id, html }, "*");
    }
    if (m && m.__tenkts === "midi") return midiEvent(m);
    if (m && m.__tenkts === "tts") return ttsSynthesis && ttsSynthesis._event(m);
    if (m && m.__tenkts === "peer") return peerReceive(m.payload, m.from);
    if (m && m.__tenkts === "peer-state") {
      peerState.role = m.role === "second" ? "second" : "main";
      peerState.index = Number.isInteger(m.index) ? m.index : peerState.role === "main" ? 0 : 1;
      peerState.count = Number.isInteger(m.count) ? m.count : m.open ? 2 : 1;
      peerState.open = peerState.count > 1;
      peerReady({ ...peerState });
      for (const fn of [...peerChange]) {
        try {
          fn({ ...peerState });
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }
      }
      return;
    }
    if (!m || m.__tenkts !== "result") return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.ok ? p.resolve(m.value) : p.reject(new Error(m.error || "Failed"));
  });

  // Shared page data (tinker.shared). The host answers shared_list with every collection
  // the asker may see, only {seq, unchanged} when nothing changed since `since`, or, when
  // it can, only what changed ({seq, changes, records, removed}), so the last answer is
  // kept here. Watchers poll every few seconds (less often while the
  // page is hidden) and hear only of changes.
  const shared = { seq: null, data: null, inflight: null, timer: null };
  const sharedWatchers = new Set();
  /** Bring the last whole answer up to date: what was removed first (a key can be removed and taken again), in the server's order. */
  const sharedMerge = (d, r) => {
    for (const { collection, key } of r.removed || []) {
      const c = d.collections[collection];
      if (c) c.records = c.records.filter((x) => x.key !== key);
    }
    const touched = new Set();
    for (const { collection, ...rec } of r.records || []) {
      const c = (d.collections[collection] ||= { records: [] });
      const at = c.records.findIndex((x) => x.key === rec.key);
      if (at >= 0) c.records[at] = rec;
      else c.records.push(rec);
      touched.add(c);
    }
    for (const c of touched) c.records.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    d.seq = r.seq;
    d.open = r.open;
    d.role = r.role;
  };
  const sharedFetch = () => {
    if (shared.inflight) return shared.inflight;
    shared.inflight = call("shared_list", { since: shared.seq, changes: true })
      .then((r) => {
        if (r && r.changes && shared.data) {
          sharedMerge(shared.data, r);
          shared.seq = r.seq;
        } else if (!r || !r.unchanged) {
          shared.data = r;
          shared.seq = r && r.seq != null ? r.seq : null;
        }
        return shared.data;
      })
      .finally(() => (shared.inflight = null));
    return shared.inflight;
  };
  const sharedRecords = (d, collection) => {
    const c = d && d.collections && d.collections[collection];
    if (!c) throw new Error(`There is no shared collection "${collection}": declare it in the tinker-shared block.`);
    return c.records.map((r) => ({ ...r }));
  };
  // `synced`: every change has reached the network (false while offline); `locked`: a visitor
  // who has not entered the page's access code yet sees which keys are taken, not what is in them.
  const sharedInfo = (d) => ({ role: d.role, open: d.open !== false, synced: d.synced !== false, locked: !!d.locked });
  const sharedNotify = () => {
    const d = shared.data;
    if (!d) return;
    for (const w of sharedWatchers) {
      if (w.seq === shared.seq && w.seq != null) continue;
      w.seq = shared.seq;
      try {
        w.fn(sharedRecords(d, w.collection), sharedInfo(d));
      } catch (e) {
        report("tinker.shared.watch: " + (e && e.message ? e.message : e));
      }
    }
  };
  const sharedPoll = () => {
    clearTimeout(shared.timer);
    shared.timer = null;
    if (!sharedWatchers.size) return;
    sharedFetch()
      .then(sharedNotify, () => {})
      .finally(() => {
        if (sharedWatchers.size && !shared.timer) shared.timer = setTimeout(sharedPoll, document.hidden ? 15000 : 4000);
      });
  };
  // After a change the watchers hear of it at once, not at the next poll.
  // (A fetch already under way may have started before the change, so wait for it.)
  const sharedOp = (op) =>
    call("shared_op", op).then((r) => {
      (shared.inflight || Promise.resolve()).catch(() => {}).then(sharedPoll);
      return r;
    });

  // Pictures as URLs for <img src> (tinker.files.url, tinker.folder.url). A host that serves
  // them answers `vfile_url` / `folder_url` with an address (the published page); the others
  // read the picture once and make it a blob: URL. Each picture is read once (the same
  // promise for every caller) and a few at a time, so a gallery can ask for all of them.
  const urls = new Map();
  const noUrlFrom = new Set(); // methods the host has said it does not answer
  const reads = { running: 0, queue: [] };
  const readSome = (fn) =>
    new Promise((resolve, reject) => {
      const next = () => {
        reads.running++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            reads.running--;
            const more = reads.queue.shift();
            if (more) more();
          });
      };
      reads.running < 4 ? next() : reads.queue.push(next);
    });
  const toBlobUrl = (base64, mime) => {
    const bin = atob(base64 || "");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: mime || "application/octet-stream" }));
  };
  const pictureUrl = (key, urlMethod, args, read) => {
    if (urls.has(key)) return urls.get(key);
    const asked = (async () => {
      if (!noUrlFrom.has(urlMethod)) {
        try {
          const url = await call(urlMethod, args);
          if (typeof url === "string" && url) return url;
        } catch (e) {
          // A host without the method says so; any other refusal is the answer.
          if (!/unknown method|not available/i.test(String((e && e.message) || e))) throw e;
        }
        noUrlFrom.add(urlMethod);
      }
      return readSome(read);
    })();
    urls.set(key, asked);
    asked.catch(() => urls.delete(key)); // a failed read can be asked for again
    return asked;
  };

  const tinker = {
    // The windows of a split screen: 0 is the app, 1, 2, … the extra ones to its right.
    // peer.ready resolves with {role: "main" | "second", index, count, open}.
    peer: {
      ready: peerReadyP,
      /** "main" for window 0, "second" for any other. */
      get role() {
        return peerState.role;
      },
      /** This window's number. */
      get index() {
        return peerState.index;
      },
      /** How many windows are on screen. */
      get count() {
        return peerState.count;
      },
      /** True when there is at least one other window. */
      get open() {
        return peerState.open;
      },
      /** Send any structured-cloneable value to every other window, or only to window `to`. Returns false when there is nobody to send to. */
      send(data, to) {
        if (to != null) {
          if (!Number.isInteger(to) || to === peerState.index || to < 0 || to >= peerState.count) return false;
        } else if (!peerState.open) return false;
        peerPost({ k: "msg", data }, to);
        return true;
      },
      /** Listen for send() from the other windows: fn(data, from), `from` being the sender's number. Returns a function that stops listening. */
      on(fn) {
        peerListeners.add(fn);
        setTimeout(peerFlush);
        return () => peerListeners.delete(fn);
      },
      /** Answer request() calls from the other windows: fn(data, from) returns the reply (or a promise of it). */
      handle(fn) {
        peerHandler = typeof fn === "function" ? fn : null;
        setTimeout(peerFlush);
      },
      /** Ask another window and wait for its handle() reply. `opts` is a timeout in ms (default 10000) or {timeout, to}; `to` is needed when there are more than two windows. */
      request(data, opts = {}) {
        const o = typeof opts === "number" ? { timeout: opts } : opts || {};
        const timeoutMs = o.timeout ?? 10000;
        const to = o.to ?? (peerState.count === 2 ? 1 - peerState.index : undefined);
        if (!peerState.open) return Promise.reject(new Error("There is no other window."));
        if (!Number.isInteger(to) || to === peerState.index || to < 0 || to >= peerState.count)
          return Promise.reject(new Error("Say which window to ask: request(data, {to: windowNumber})."));
        return new Promise((resolve, reject) => {
          const id = ++peerSeq;
          const timer = setTimeout(() => {
            peerWaiting.delete(id);
            reject(new Error("The other window did not answer."));
          }, timeoutMs);
          peerWaiting.set(id, { resolve, reject, timer });
          peerPost({ k: "req", id, data }, to);
        });
      },
      /** Called with {role, index, count, open} when windows open or close. */
      onChange(fn) {
        peerChange.add(fn);
        return () => peerChange.delete(fn);
      },
    },
    readFile: (path, opts = {}) => call("read_file", { path, encoding: opts.encoding }),
    writeFile: (path, content) => call("write_file", { path, content: String(content) }),
    listDir: (path) => call("list_dir", { path }),
    fetch: (url, opts = {}) =>
      call("http_request", {
        url: String(url),
        method: opts.method,
        headers: opts.headers,
        body: opts.body == null ? undefined : String(opts.body),
        encoding: opts.encoding,
      }),
    folders: () => call("list_folders", {}),
    folder: {
      list: (folder, path, opts = {}) =>
        call("folder_list", { folder, path, extensions: opts.extensions, limit: opts.limit }),
      search: (folder, query, opts = {}) =>
        call("folder_search", {
          folder, query, path: opts.path, extensions: opts.extensions,
          include_dirs: opts.includeDirs, limit: opts.limit,
        }),
      read: (folder, path, opts = {}) =>
        call("folder_read", { folder, path, encoding: opts.encoding }),
      write: (folder, path, content, opts = {}) =>
        call("folder_write", { folder, path, content: String(content), encoding: opts.encoding }),
      delete: (folder, path) => call("folder_delete", { folder, path }),
      // A URL for <img src>: the picture read once, as a blob: URL here and its address on a published page.
      url: (folder, path) =>
        pictureUrl("folder:" + JSON.stringify([folder, path]), "folder_url", { folder, path }, () =>
          call("folder_read", { folder, path, encoding: "base64" }).then((r) => toBlobUrl(r.content, r.mime))
        ),
    },
    // Files kept in the app's database (documents, pictures, anything), with metadata.
    files: {
      save: (name, content, opts = {}) =>
        call("vfile_save", {
          name, content: content == null ? undefined : String(content), encoding: opts.encoding,
          from_path: opts.fromPath, mime: opts.mime, description: opts.description,
          tags: opts.tags, source: opts.source, folder: opts.folder,
        }),
      list: (opts = {}) =>
        call("vfile_list", { query: opts.query, mime: opts.mime, tag: opts.tag, limit: opts.limit }),
      info: (id) => call("vfile_info", { id }),
      read: (id, opts = {}) => call("vfile_read", { id, encoding: opts.encoding }),
      // A URL for <img src>: the picture read once, as a blob: URL here and its address on a published page.
      url: (id) =>
        pictureUrl("file:" + Number(id), "vfile_url", { id: Number(id) }, () =>
          call("vfile_read", { id: Number(id), encoding: "base64" }).then((r) => toBlobUrl(r.content, r.file && r.file.mime))
        ),
      open: (id) => call("vfile_open", { id }),
      export: (id, path) => call("vfile_export", { id, path }),
      delete: (id) => call("vfile_delete", { id }),
    },
    // Tell the host about a failure the app caught, so it can be repaired (/auto-fix).
    reportError: (err, where = "") => {
      const e = err instanceof Error ? err : new Error(String(err));
      const line = (e.stack || "").split("\n").find((l) => /:\d+:\d+/.test(l));
      report((where ? where + ": " : "") + e.message + (line ? " @" + line.trim() : ""));
    },
    // Connectors the user set up in /connectors (email, ...). Credentials stay in the app.
    connectors: () => call("list_connectors", {}),
    connector: (id, tool, args = {}) => call("connector", { tool: `${id}_${tool}`, args }),
    run: (command, opts = {}) => call("run_command", { command, cwd: opts.cwd }),
    browse: (url) => call("browse", { url: String(url) }),
    answer: (text) => call("answer", { text: String(text) }),
    ask: (prompt, opts = {}) => call("ask", { prompt: String(prompt), system: opts.system }),
    // For tk.synth: where the synthesizer and the current SoundFont load from, and the font's credits.
    soundfont: () => call("soundfont_current", {}),
    storage: {
      get: (key) => call("storage_get", { key: String(key) }),
      set: (key, value) => call("storage_set", { key: String(key), value }),
      remove: (key) => call("storage_set", { key: String(key), value: null }),
    },
    // What the visitors of the published page send back, and its owner sees here.
    shared: {
      /** {role: "owner" | "visitor" | "unpublished", open}: open is false when the owner stopped taking answers. */
      info: () => sharedFetch().then(sharedInfo),
      role: () => sharedFetch().then((d) => d.role),
      /** The records of `collection` you may see: [{key, value, mine, at, updated, author}]. */
      list: (collection) => sharedFetch().then((d) => sharedRecords(d, String(collection))),
      /** Take `key` if nobody holds it: {ok: true} or {ok: false, taken: true}. */
      claim: (collection, key, value) => sharedOp({ op: "claim", collection: String(collection), key: String(key), value }),
      /** A new record; resolves {ok, key}. */
      add: (collection, value) => sharedOp({ op: "add", collection: String(collection), value }),
      remove: (collection, key) => sharedOp({ op: "remove", collection: String(collection), key: String(key) }),
      /** Owner only: write `key`, whoever holds it. */
      put: (collection, key, value) => sharedOp({ op: "put", collection: String(collection), key: String(key), value }),
      /** Owner only: empty `collection`. */
      clear: (collection) => sharedOp({ op: "clear", collection: String(collection) }),
      /** fn(records, info) now and whenever the records change; returns a function that stops it. */
      watch(collection, fn) {
        const w = { collection: String(collection), fn, seq: undefined };
        sharedWatchers.add(w);
        sharedPoll();
        return () => sharedWatchers.delete(w);
      },
    },
  };
  Object.freeze(tinker.shared);
  Object.freeze(tinker.storage);
  Object.freeze(tinker.folder);
  Object.freeze(tinker.files);
  Object.freeze(tinker.peer);
  Object.freeze(tinker);
  Object.defineProperty(window, "tinker", { value: tinker });
  // The old name, for apps saved before the rename.
  Object.defineProperty(window, "tenkts", { value: tinker });

  // Camera and microphone: ask the user in Tinker before the browser API runs.
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    const getUserMedia = md.getUserMedia.bind(md);
    md.getUserMedia = async (constraints = {}) => {
      const audio = !!constraints.audio;
      const video = !!constraints.video;
      if (audio || video) {
        try {
          await call("media_access", { audio, video });
        } catch (e) {
          throw new DOMException("The user denied access.", "NotAllowedError");
        }
      }
      return getUserMedia(constraints);
    };
  }

  // MIDI: the standard Web MIDI API, served by the host. WKWebView, WebKitGTK and Android
  // WebView have none, so Tinker replaces navigator.requestMIDIAccess everywhere (the
  // protocol is in docs/midi-protocol.md). Not installed in a page that has no host.
  const midiPorts = new Map(); // id → port object, shared by every access object
  const midiAccesses = new Set();
  const midiInvalid = (data) => {
    if (!data || typeof data.length !== "number" || !data.length) return "A MIDI message needs at least one byte.";
    for (let i = 0; i < data.length; i++) {
      if (!Number.isInteger(data[i]) || data[i] < 0 || data[i] > 255) return "MIDI bytes are whole numbers from 0 to 255.";
    }
    if (data[0] < 0x80) return "A MIDI message starts with a status byte (128 or more); running status is not accepted.";
    return "";
  };
  class MIDIMessageEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.data = init.data;
    }
  }
  class MIDIConnectionEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.port = init.port || null;
    }
  }
  class MIDIPort extends EventTarget {
    constructor(info) {
      super();
      this.id = info.id;
      this.type = info.type;
      this.version = "";
      this._set(info);
      this.onstatechange = null;
    }
    _set(info) {
      this.name = info.name || "";
      this.manufacturer = info.manufacturer || "";
      this.state = info.state === "disconnected" ? "disconnected" : "connected";
      this.connection = info.connection || this.connection || "closed";
    }
    _changed() {
      const ev = new MIDIConnectionEvent("statechange", { port: this });
      if (typeof this.onstatechange === "function") this.onstatechange(ev);
      this.dispatchEvent(ev);
      for (const a of midiAccesses) {
        a.dispatchEvent(new MIDIConnectionEvent("statechange", { port: this }));
        if (typeof a.onstatechange === "function") a.onstatechange(new MIDIConnectionEvent("statechange", { port: this }));
      }
    }
    async open() {
      if (this.state === "disconnected") throw new DOMException("The device is not connected.", "InvalidStateError");
      if (this.connection === "open") return this;
      await call("midi_open", { id: this.id });
      this.connection = "open";
      this._changed();
      return this;
    }
    async close() {
      if (this.connection === "closed") return this;
      this.connection = "closed";
      call("midi_close", { id: this.id }).catch(() => {});
      this._changed();
      return this;
    }
  }
  class MIDIInput extends MIDIPort {
    constructor(info) {
      super({ ...info, type: "input" });
      this._onmessage = null;
    }
    get onmidimessage() {
      return this._onmessage;
    }
    set onmidimessage(fn) {
      this._onmessage = typeof fn === "function" ? fn : null;
      if (this._onmessage) this.open().catch(() => {});
    }
    addEventListener(type, fn, opts) {
      super.addEventListener(type, fn, opts);
      if (type === "midimessage") this.open().catch(() => {});
    }
  }
  class MIDIOutput extends MIDIPort {
    constructor(info) {
      super({ ...info, type: "output" });
    }
    send(data, timestamp) {
      const bad = midiInvalid(data);
      if (bad) throw new TypeError(bad);
      if (this.state === "disconnected") throw new DOMException("The device is not connected.", "InvalidStateError");
      if (data[0] === 0xf0 && !midiSysex) throw new DOMException("System exclusive was not allowed. Ask with requestMIDIAccess({sysex: true}).", "InvalidAccessError");
      const delay = typeof timestamp === "number" && timestamp > 0 ? Math.max(0, timestamp - performance.now()) : 0;
      call("midi_send", { id: this.id, data: Array.from(data), delay }).catch((e) => console.warn("MIDI send failed: " + ((e && e.message) || e)));
    }
    clear() {}
  }
  class MIDIAccess extends EventTarget {
    constructor() {
      super();
      this.inputs = new Map();
      this.outputs = new Map();
      this.onstatechange = null;
    }
    get sysexEnabled() {
      return midiSysex;
    }
  }
  let midiSysex = false;
  let midiGranted = null; // the promise of the access in force
  /** Bring the ports up to date with the host's lists; announce what changed. */
  const midiSync = (inputs, outputs, quiet) => {
    const seen = new Set();
    const changed = [];
    for (const info of [...(inputs || []).map((i) => ({ ...i, type: "input" })), ...(outputs || []).map((o) => ({ ...o, type: "output" }))]) {
      seen.add(info.id);
      let port = midiPorts.get(info.id);
      if (!port) {
        port = info.type === "input" ? new MIDIInput(info) : new MIDIOutput(info);
        midiPorts.set(info.id, port);
        changed.push(port);
      } else {
        const before = port.state + port.connection + port.name;
        port._set(info);
        if (before !== port.state + port.connection + port.name) changed.push(port);
      }
    }
    for (const [id, port] of [...midiPorts]) {
      if (seen.has(id)) continue;
      port.state = "disconnected";
      port.connection = "closed";
      midiPorts.delete(id);
      changed.push(port);
    }
    for (const a of midiAccesses) {
      a.inputs.clear();
      a.outputs.clear();
      for (const [id, port] of midiPorts) (port.type === "input" ? a.inputs : a.outputs).set(id, port);
    }
    if (!quiet) for (const port of changed) port._changed();
  };
  const midiEvent = (m) => {
    if (m.ev === "ports") return midiSync(m.inputs, m.outputs, false);
    if (m.ev !== "message") return;
    const port = midiPorts.get(m.id);
    if (!port || port.type !== "input" || port.connection !== "open") return;
    const ev = new MIDIMessageEvent("midimessage", { data: Uint8Array.from(m.data || []) });
    if (typeof m.t === "number") Object.defineProperty(ev, "timeStamp", { value: m.t });
    try {
      if (typeof port._onmessage === "function") port._onmessage(ev);
      port.dispatchEvent(ev);
    } catch (err) {
      setTimeout(() => {
        throw err;
      });
    }
  };
  if (hasHost) {
    const requestMIDIAccess = async (options = {}) => {
      const sysex = !!(options && options.sysex);
      let r;
      try {
        r = await call("midi_access", { sysex });
      } catch (e) {
        throw new DOMException("The user denied access.", "NotAllowedError");
      }
      midiSysex = midiSysex || sysex;
      const access = new MIDIAccess();
      midiAccesses.add(access);
      midiSync(r && r.inputs, r && r.outputs, true);
      return access;
    };
    Object.defineProperty(navigator, "requestMIDIAccess", { value: requestMIDIAccess, configurable: true, writable: true });
    for (const [name, cls] of Object.entries({ MIDIAccess, MIDIPort, MIDIInput, MIDIOutput, MIDIMessageEvent, MIDIConnectionEvent })) {
      Object.defineProperty(window, name, { value: cls, configurable: true, writable: true });
    }
  }

  // Speech recognition: the standard API, served by Whisper in the host (docs/speech-protocol.md).
  // The page listens to the microphone itself, cuts what it hears into utterances by loudness
  // and sends each one to the host, so no model ships in the page. The person downloads one in
  // /speech, or when the host offers it as a page starts listening; without one the recognizer
  // fails with "service-not-allowed". Not installed in a page that has no host.
  const SR_RATE = 16000;
  const srEncode = (f32) => {
    const i16 = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i]));
      i16[i] = v < 0 ? v * 32768 : v * 32767;
    }
    const u8 = new Uint8Array(i16.buffer);
    let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const srJoin = (chunks) => {
    const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) (out.set(c, at), (at += c.length));
    return out;
  };
  const srResample = (f32, from) => {
    if (from === SR_RATE) return f32;
    const out = new Float32Array(Math.round((f32.length * SR_RATE) / from));
    const step = from / SR_RATE;
    for (let i = 0; i < out.length; i++) {
      const x = i * step, a = Math.floor(x), b = Math.min(a + 1, f32.length - 1);
      out[i] = f32[a] + (f32[b] - f32[a]) * (x - a);
    }
    return out;
  };
  /** Whisper writes tags such as [BLANK_AUDIO] or (music) for what is not speech. */
  const srClean = (t) => String(t || "").replace(/[\[(][^\])]*[\])]/g, " ").replace(/\s+/g, " ").trim();
  const srList = (items) => Object.assign(items, { item: (i) => items[i] });
  class SpeechRecognitionEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.resultIndex = init.resultIndex || 0;
      this.results = init.results || srList([]);
    }
  }
  class SpeechRecognitionErrorEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.error = init.error || "";
      this.message = init.message || "";
    }
  }
  const SR_WORKLET =
    "class P extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(2048);this.n=0}" +
    "process(i){const c=i[0][0];if(c){for(let k=0;k<c.length;k++){this.b[this.n++]=c[k];" +
    "if(this.n===2048){this.port.postMessage(this.b.slice());this.n=0}}}return true}}registerProcessor('tk-speech',P)";
  class SpeechRecognition extends EventTarget {
    constructor() {
      super();
      this.lang = "";
      this.continuous = false;
      this.interimResults = false;
      this.maxAlternatives = 1;
      this.grammars = null;
      for (const n of ["start", "end", "error", "result", "nomatch", "audiostart", "audioend", "soundstart", "soundend", "speechstart", "speechend"]) this["on" + n] = null;
      this._on = false;
    }
    _emit(type, init) {
      const ev = type === "error" ? new SpeechRecognitionErrorEvent(type, init) : type === "result" ? new SpeechRecognitionEvent(type, init) : new Event(type);
      try {
        if (typeof this["on" + type] === "function") this["on" + type](ev);
        this.dispatchEvent(ev);
      } catch (err) {
        setTimeout(() => {
          throw err;
        });
      }
    }
    start() {
      if (this._on) throw new DOMException("The recognizer is already running.", "InvalidStateError");
      this._on = true;
      this._results = srList([]);
      this._noise = null;
      this._hits = 0;
      this._pre = [];
      this._preLen = 0;
      this._reset();
      this._idle = 0;
      this._queue = Promise.resolve();
      this._uid = 0;
      this._run = (this._run || 0) + 1;
      this._emit("start");
      this._open().catch((e) => this._fail("audio-capture", (e && e.message) || String(e)));
    }
    stop() {
      if (!this._on) return;
      if (this._speaking) this._endUtterance();
      this._finish();
    }
    abort() {
      if (!this._on) return;
      this._speaking = false;
      this._uid++;
      this._finish(true);
    }
    _reset() {
      this._speaking = false;
      this._utt = [];
      this._uttLen = 0;
      this._silence = 0;
      this._lastInterim = 0;
    }
    async _open() {
      let status = await call("speech_status", {});
      if (!this._on) return;
      if (!status || !status.ready) {
        // The host offers to download one (a host that cannot rejects this).
        status = await call("speech_offer", {}).catch(() => null);
        if (!this._on) return;
      }
      if (!status || !status.ready) return this._fail("service-not-allowed", "No speech model is installed. Download one in /speech.");
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e) {
        return this._fail(e && e.name === "NotFoundError" ? "audio-capture" : "not-allowed", (e && e.message) || "");
      }
      if (!this._on) return stream.getTracks().forEach((t) => t.stop());
      const AC = window.AudioContext || window.webkitAudioContext;
      let ctx;
      try {
        ctx = new AC({ sampleRate: SR_RATE });
      } catch {
        ctx = new AC();
      }
      this._stream = stream;
      this._ctx = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      mute.connect(ctx.destination);
      let node;
      if (ctx.audioWorklet) {
        const url = URL.createObjectURL(new Blob([SR_WORKLET], { type: "text/javascript" }));
        try {
          await ctx.audioWorklet.addModule(url);
          node = new AudioWorkletNode(ctx, "tk-speech");
          node.port.onmessage = (e) => this._in(e.data);
        } catch {
          node = null; // a page that may not load blob scripts: the older processor node does the same
        }
        URL.revokeObjectURL(url);
      }
      if (!node) {
        node = ctx.createScriptProcessor(2048, 1, 1);
        node.onaudioprocess = (e) => this._in(new Float32Array(e.inputBuffer.getChannelData(0)));
      }
      src.connect(node);
      node.connect(mute);
      this._node = node;
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      this._emit("audiostart");
    }
    _in(chunk) {
      if (this._on) this._feed(srResample(chunk, this._ctx ? this._ctx.sampleRate : SR_RATE));
    }
    /** One block of 16 kHz samples: find where speech starts and ends, and ask for interim text while it goes on. */
    _feed(chunk) {
      const dur = chunk.length / SR_RATE;
      let sum = 0;
      for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
      const rms = Math.sqrt(sum / chunk.length);
      const loud = rms > Math.max(0.012, (this._noise ?? 0) * 3);
      if (!this._speaking) {
        this._noise = this._noise == null ? rms : this._noise * 0.95 + rms * 0.05;
        this._pre.push(chunk);
        this._preLen += chunk.length;
        while (this._preLen > SR_RATE * 0.4 && this._pre.length > 1) this._preLen -= this._pre.shift().length;
        this._hits = loud ? this._hits + 1 : 0;
        if (this._hits >= 2) {
          this._speaking = true;
          this._uid++;
          this._utt = this._pre.slice();
          this._uttLen = this._preLen;
          this._pre = [];
          this._preLen = 0;
          this._hits = 0;
          this._idle = 0;
          this._emit("speechstart");
        } else {
          this._idle += dur;
          if (!this.continuous && this._idle >= 8 && !this._results.length) this._fail("no-speech", "Nothing was heard.");
        }
        return;
      }
      this._utt.push(chunk);
      this._uttLen += chunk.length;
      this._silence = loud ? 0 : this._silence + dur;
      if (this._silence >= 0.8 || this._uttLen >= SR_RATE * 25) return this._endUtterance();
      if (this.interimResults && this._uttLen - this._lastInterim >= SR_RATE && !this._busy) {
        this._lastInterim = this._uttLen;
        this._interim();
      }
    }
    _lang() {
      const l = String(this.lang || "").split("-")[0].toLowerCase();
      return l || "auto";
    }
    async _text(chunks) {
      const samples = srJoin(chunks);
      if (samples.length < SR_RATE * 0.3) return "";
      const r = await call("speech_transcribe", { pcm: srEncode(samples.length > SR_RATE * 30 ? samples.subarray(samples.length - SR_RATE * 30) : samples), lang: this._lang() });
      return srClean(r && r.text);
    }
    async _interim() {
      const uid = this._uid;
      this._busy = true;
      try {
        const text = await this._text(this._utt.slice());
        if (!this._on || !this._speaking || uid !== this._uid || !text) return;
        this._put(text, false);
      } catch (e) {
        if (this._on) this._fail("network", (e && e.message) || String(e));
      } finally {
        this._busy = false;
      }
    }
    _put(text, isFinal) {
      const index = this._results.length - (this._live ? 1 : 0);
      const result = Object.assign(srList([{ transcript: text, confidence: isFinal ? 0.9 : 0 }]), { isFinal });
      if (this._live) this._results[index] = result;
      else this._results.push(result);
      this._live = !isFinal;
      this._emit("result", { resultIndex: index, results: this._results });
    }
    _endUtterance() {
      const chunks = this._utt;
      // Not `_uid`: the next sentence may start while this one is transcribed, and that must not lose it.
      const run = this._run;
      this._reset();
      this._emit("speechend");
      this._queue = this._queue.then(async () => {
        try {
          const text = await this._text(chunks);
          if (!this._on || run !== this._run) return;
          if (text) this._put(text, true);
          else if (this._live) {
            this._results.pop();
            this._live = false;
          }
        } catch (e) {
          if (this._on && run === this._run) this._fail("network", (e && e.message) || String(e));
          return;
        }
        if (this._on && !this.continuous) this._finish();
      });
    }
    _fail(error, message) {
      if (!this._on) return;
      this._emit("error", { error, message });
      this._finish(true);
    }
    _finish(now) {
      const done = () => {
        if (!this._on) return;
        this._on = false;
        this._live = false;
        const heard = !!this._ctx;
        try {
          if (this._node) this._node.disconnect();
          if (this._stream) this._stream.getTracks().forEach((t) => t.stop());
          if (this._ctx) this._ctx.close().catch(() => {});
        } catch {}
        this._node = this._stream = this._ctx = null;
        if (heard) this._emit("audioend");
        this._emit("end");
      };
      if (now) done();
      else this._queue.then(done);
    }
  }
  if (hasHost) {
    for (const [name, cls] of Object.entries({ SpeechRecognition, webkitSpeechRecognition: SpeechRecognition, SpeechRecognitionEvent, SpeechRecognitionErrorEvent })) {
      Object.defineProperty(window, name, { value: cls, configurable: true, writable: true });
    }
  }

  // Speaking: the standard speechSynthesis, with the voices of a model the person chose in
  // /speech added to the system's (docs/speech-protocol.md). An utterance with no voice uses the
  // model's default for its language; anything else goes to the system as before. A host without
  // voices rejects voices_status and nothing here is installed.
  const installVoices = (list) => {
    const ss = window.speechSynthesis;
    const NativeUtterance = window.SpeechSynthesisUtterance;
    const voiceList = list.map((v) => Object.freeze({ name: v.name, lang: v.lang, voiceURI: v.engine + ":" + v.id, localService: true, default: false, _id: v.id, _default: v.default }));
    class Utterance extends NativeUtterance {
      get voice() {
        return this._model || super.voice;
      }
      set voice(v) {
        this._model = v && v._id ? v : null;
        super.voice = this._model ? null : v;
      }
    }
    const langOf = (u) => u.lang || document.documentElement.lang || navigator.language || "en-US";
    const defaultFor = (lang) => {
      const l = lang.toLowerCase().replace("_", "-");
      const base = l.split("-")[0];
      const british = ["en-gb", "en-ie", "en-au", "en-nz", "en-za", "en-in"].includes(l);
      return voiceList.find((v) => v._default && v.lang.toLowerCase() === (british ? "en-gb" : l)) || voiceList.find((v) => v._default && v.lang.toLowerCase().split("-")[0] === base);
    };
    /** Sentences, so the first is heard soon; no piece is over `max` characters. */
    const pieces = (text, max = 600) => {
      const out = [];
      for (const s of String(text).match(/[^.!?。！？\n]+[.!?。！？]*\s*|[.!?。！？\n]+/g) || []) {
        for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
      }
      return out.filter((s) => /[\p{L}\p{N}]/u.test(s));
    };
    const event = (u, type, extra) => {
      try {
        const Cls = type === "error" ? window.SpeechSynthesisErrorEvent : window.SpeechSynthesisEvent;
        u.dispatchEvent(new Cls(type, { utterance: u, ...extra }));
      } catch {
        u.dispatchEvent(new Event(type));
      }
    };
    let ctx = null;
    let source = null;
    let run = 0; // cancel() moves on, and what was under way stops when it sees that
    let paused = false;
    const queue = [];
    let playing = null;
    const fetchPiece = (u, text) =>
      call("voices_say", { voice: u.voice._id, text, speed: Math.max(0.5, Math.min(2, u.rate || 1)) });
    const play = (r, volume) =>
      new Promise((resolve) => {
        const bytes = atob(r.pcm);
        const n = bytes.length >> 1;
        if (!n) return resolve();
        const buffer = ctx.createBuffer(1, n, r.rate);
        const samples = buffer.getChannelData(0);
        for (let i = 0; i < n; i++) {
          const v = bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8);
          samples[i] = (v > 32767 ? v - 65536 : v) / 32768;
        }
        const gain = ctx.createGain();
        gain.gain.value = volume;
        gain.connect(ctx.destination);
        source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(gain);
        source.onended = () => (gain.disconnect(), resolve());
        source.start();
      });
    const next = async () => {
      if (playing || !queue.length) return;
      const mine = run;
      const u = (playing = queue.shift());
      const parts = pieces(u.text);
      let failed = false;
      try {
        event(u, "start", {});
        let coming = parts.length ? fetchPiece(u, parts[0]) : null;
        for (let i = 0; i < parts.length && run === mine; i++) {
          const r = await coming;
          // The next one is made while this one plays, so there is no gap between sentences.
          coming = i + 1 < parts.length ? fetchPiece(u, parts[i + 1]) : null;
          coming?.catch(() => {});
          if (run !== mine) break;
          await play(r, u.volume ?? 1);
        }
      } catch (e) {
        failed = true;
        if (run === mine) event(u, "error", { error: "synthesis-failed" });
      }
      if (run !== mine) return;
      playing = null;
      if (!failed) event(u, "end", {});
      next();
    };
    const nativeSpeak = ss.speak.bind(ss);
    const nativeCancel = ss.cancel.bind(ss);
    const nativePause = ss.pause.bind(ss);
    const nativeResume = ss.resume.bind(ss);
    const nativeVoices = ss.getVoices.bind(ss);
    const nativeSpeaking = () => Object.getOwnPropertyDescriptor(window.SpeechSynthesis.prototype, "speaking").get.call(ss);
    const nativePending = () => Object.getOwnPropertyDescriptor(window.SpeechSynthesis.prototype, "pending").get.call(ss);
    const nativePaused = () => Object.getOwnPropertyDescriptor(window.SpeechSynthesis.prototype, "paused").get.call(ss);
    ss.getVoices = () => [...voiceList, ...nativeVoices()];
    ss.speak = (u) => {
      const native = u.voice && !u._model;
      const model = !native && (u._model || defaultFor(langOf(u)));
      if (!model) return nativeSpeak(u);
      if (!(u instanceof Utterance)) return nativeSpeak(u);
      u.voice = model;
      // Made here, inside the user's click, so the browser lets it play.
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === "suspended" && !paused) ctx.resume().catch(() => {});
      queue.push(u);
      next();
    };
    ss.cancel = () => {
      run++;
      queue.length = 0;
      playing = null;
      paused = false;
      try {
        source?.stop();
      } catch {}
      source = null;
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
      nativeCancel();
    };
    ss.pause = () => {
      if (playing) {
        paused = true;
        ctx?.suspend().catch(() => {});
      }
      nativePause();
    };
    ss.resume = () => {
      paused = false;
      ctx?.resume().catch(() => {});
      nativeResume();
    };
    Object.defineProperty(ss, "speaking", { configurable: true, get: () => !!playing || nativeSpeaking() });
    Object.defineProperty(ss, "pending", { configurable: true, get: () => queue.length > 0 || nativePending() });
    Object.defineProperty(ss, "paused", { configurable: true, get: () => paused || nativePaused() });
    Object.defineProperty(window, "SpeechSynthesisUtterance", { value: Utterance, configurable: true, writable: true });
    ss.dispatchEvent(new Event("voiceschanged"));
  };
  if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
    const asked = call("voices_status", {}).then((s) => {
      if (s && s.ready && s.voices && s.voices.length) installVoices(s.voices);
    });
    // tk.speech.voices waits for this, so its first answer has them.
    Object.defineProperty(window, "__tinkerVoicesAsked", { value: asked.catch(() => {}) });
  }

  // Speaking: Android's WebView has no speechSynthesis, so there the standard API is served by the
  // host's TextToSpeech (docs/speech-protocol.md). iOS and the desktop keep their browser's own:
  // only Android's page has `tenktsHost`. The queue is here; the host says one utterance at a time.
  let ttsSynthesis = null;
  class SpeechSynthesisEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.utterance = init.utterance || null;
      this.charIndex = init.charIndex || 0;
      this.charLength = init.charLength || 0;
      this.elapsedTime = init.elapsedTime || 0;
      this.name = init.name || "";
    }
  }
  class SpeechSynthesisErrorEvent extends SpeechSynthesisEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.error = init.error || "";
    }
  }
  class SpeechSynthesisVoice {
    constructor(v) {
      this.name = v.name;
      this.voiceURI = v.voiceURI;
      this.lang = v.lang;
      this.localService = !!v.local;
      this.default = !!v.default;
    }
  }
  class SpeechSynthesisUtterance extends EventTarget {
    constructor(text) {
      super();
      this.text = text == null ? "" : String(text);
      this.lang = "";
      this.voice = null;
      this.volume = 1;
      this.rate = 1;
      this.pitch = 1;
      for (const n of ["start", "end", "error", "pause", "resume", "boundary", "mark"]) this["on" + n] = null;
    }
  }
  class SpeechSynthesis extends EventTarget {
    constructor() {
      super();
      this.onvoiceschanged = null;
      this._voices = [];
      this._waiting = [];
      this._now = null; // { u, text, at (the last boundary, where a resume goes on from), started }
      this._id = 0; // the utterance the host is on; events of any other are stale
      this._paused = false;
    }
    get speaking() {
      return !!this._now;
    }
    get pending() {
      return this._waiting.length > 0;
    }
    get paused() {
      return this._paused;
    }
    /** Starts the engine the first time. Settles when the voices are known, however that went. */
    get _voicesReady() {
      return (this._loading ||= call("tts_voices", {})
        .then((list) => (this._voices = (list || []).map((v) => new SpeechSynthesisVoice(v))))
        .catch(() => {})
        .then(() => this._fire(this, "voiceschanged", new Event("voiceschanged"))));
    }
    getVoices() {
      return [...this._voices];
    }
    speak(u) {
      if (!(u instanceof SpeechSynthesisUtterance)) throw new TypeError("speak() takes a SpeechSynthesisUtterance.");
      this._waiting.push(u);
      this._next();
    }
    cancel() {
      const now = this._now;
      const waiting = this._waiting.splice(0);
      this._now = null;
      this._paused = false;
      this._id++;
      if (now) {
        call("tts_stop", {}).catch(() => {});
        this._fail(now.u, "interrupted");
      }
      for (const u of waiting) this._fail(u, "canceled");
    }
    /** The engine cannot pause: it stops, and resume says the rest from the last word it reached. */
    pause() {
      if (this._paused) return;
      this._paused = true;
      if (!this._now) return;
      this._id++;
      call("tts_stop", {}).catch(() => {});
      this._utter(this._now.u, "pause");
    }
    resume() {
      if (!this._paused) return;
      this._paused = false;
      if (!this._now) return this._next();
      this._utter(this._now.u, "resume");
      this._say();
    }
    _next() {
      if (this._now || this._paused || !this._waiting.length) return;
      const u = this._waiting.shift();
      this._now = { u, text: u.text, at: 0, started: false };
      this._say();
    }
    _say() {
      const { u, text, at } = this._now;
      this._now.from = at; // the host counts from where this run starts
      const id = ++this._id;
      call("tts_speak", { id, text: text.slice(at), lang: u.lang, voice: u.voice ? u.voice.voiceURI : "", rate: u.rate, pitch: u.pitch, volume: u.volume }).catch(() =>
        this._event({ ev: "error", id, error: "synthesis-unavailable" })
      );
    }
    _event(m) {
      const now = this._now;
      if (!now || m.id !== this._id) return;
      if (m.ev === "start") {
        if (!now.started) this._utter(now.u, "start");
        now.started = true;
      } else if (m.ev === "boundary") {
        const charIndex = now.from + (m.charIndex || 0);
        now.at = charIndex;
        this._utter(now.u, "boundary", { name: "word", charIndex, charLength: m.charLength || 0 });
      } else if (m.ev === "end" || m.ev === "error") {
        this._now = null;
        if (m.ev === "end") this._utter(now.u, "end", { charIndex: now.text.length });
        else this._fail(now.u, m.error || "synthesis-failed");
        this._next();
      }
    }
    _utter(u, type, init = {}) {
      this._fire(u, type, new SpeechSynthesisEvent(type, { ...init, utterance: u }));
    }
    _fail(u, error) {
      this._fire(u, "error", new SpeechSynthesisErrorEvent("error", { utterance: u, error }));
    }
    _fire(target, type, ev) {
      try {
        if (typeof target["on" + type] === "function") target["on" + type](ev);
        target.dispatchEvent(ev);
      } catch (err) {
        setTimeout(() => {
          throw err;
        });
      }
    }
  }
  if (window.tenktsHost) {
    ttsSynthesis = new SpeechSynthesis();
    // A getter, as in browsers, so a page that never speaks never starts the engine, and one that
    // does has its voices on the way before its first getVoices (it may only look once).
    Object.defineProperty(window, "speechSynthesis", {
      get() {
        ttsSynthesis._voicesReady;
        return ttsSynthesis;
      },
      configurable: true,
    });
    for (const [name, cls] of Object.entries({ SpeechSynthesis, SpeechSynthesisUtterance, SpeechSynthesisVoice, SpeechSynthesisEvent, SpeechSynthesisErrorEvent })) {
      Object.defineProperty(window, name, { value: cls, configurable: true, writable: true });
    }
  }

  // Second windows: only blank ones open (popups.rs), and the app fills them.
  // Web addresses go to the browser view instead, after approval. The windows
  // close with the app that opened them.
  const opened = new Set();
  const named = new Map(); // window name → window, so open("", name) finds it again
  const nativeOpen = window.open.bind(window);
  window.open = (url, target, features) => {
    const u = url == null ? "" : String(url).trim();
    if (/^https?:\/\//i.test(u)) {
      tinker.browse(u).catch(() => {});
      return null;
    }
    const name = target == null ? "" : String(target);
    const reuse = !u && name && !/^_/.test(name) ? named.get(name) : null;
    if (reuse && !reuse.closed) return reuse;
    // WebKit hands the native handler an empty URL for open(""), which it refuses.
    const w = nativeOpen(u || "about:blank", target, features);
    if (w) {
      opened.add(w);
      if (name && !/^_/.test(name)) named.set(name, w);
    }
    return w;
  };
  // A file dropped on an app that does not take it must not open in place of
  // the page. These run last, so an app that handles drops still gets them.
  for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, (e) => {
      if (e.defaultPrevented || ![...(e.dataTransfer?.types || [])].includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "none";
    });
  }
  window.addEventListener("pagehide", () => {
    for (const w of opened) {
      try {
        w.close();
      } catch {}
    }
  });

  // Ask for the current theme as early as possible (this script runs in <head>).
  parent.postMessage({ __tenkts: "ready" }, "*");

  const report = (message) =>
    parent.postMessage({ __tenkts: "error", message: String(message).slice(0, 2000) }, "*");
  window.addEventListener("error", (e) => {
    report(e.message + (e.lineno ? ` (line ${e.lineno})` : ""));
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    report("Unhandled rejection: " + ((r && r.message) || r));
  });

  // App-level shortcuts keep working while the widget has focus.
  window.addEventListener(
    "keydown",
    (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      const key =
        e.key === "F11" ? "F11"
        : mod && k === "q" ? "quit"
        : mod && k === "l" ? "focus"
        : mod && k === "n" ? "new"
        : mod && k === "r" ? "clear"
        : e.ctrlKey && e.key === "Tab" ? "swap"
        : mod && !e.altKey && (e.key === "+" || e.key === "=") ? "zoom-in"
        : mod && !e.altKey && (e.key === "-" || e.key === "_") ? "zoom-out"
        : mod && !e.altKey && e.key === "0" ? "zoom-reset"
        : "";
      if (key) {
        e.preventDefault();
        parent.postMessage({ __tenkts: "key", key }, "*");
      }
    },
    true
  );
  // A press anywhere in the page selects its window (the host cannot see clicks inside a frame).
  addEventListener("pointerdown", () => parent.postMessage({ __tenkts: "pointer" }, "*"), true);

  // Whether the page has a scrollbar, for the window bar over it (the host cannot see inside a frame).
  // The scrollbar takes its width from the page, so the observer fires when one comes or goes.
  let scrollbar;
  new ResizeObserver(() => {
    const on = innerWidth - document.documentElement.clientWidth > 1;
    if (on === scrollbar) return;
    scrollbar = on;
    parent.postMessage({ __tenkts: "scrollbar", on }, "*");
  }).observe(document.documentElement);
})();
