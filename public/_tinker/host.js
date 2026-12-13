// The host side of a published app. The app runs in a sandboxed iframe and asks its
// host (this page) for things with postMessage, exactly as it does inside the Tinker
// desktop app. Here only the harmless ones are answered; the rest are refused.
(() => {
  "use strict";
  const frame = document.getElementById("app");
  const prefix = "tinker:" + document.body.dataset.key + ":";

  const store = {
    get(key) {
      try {
        const raw = localStorage.getItem(prefix + key);
        return raw == null ? null : JSON.parse(raw);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        if (value == null) localStorage.removeItem(prefix + key);
        else localStorage.setItem(prefix + key, JSON.stringify(value));
      } catch {
        throw new Error("This browser would not save the data.");
      }
      return null;
    },
  };

  // Pictures the owner chose to include. The service cut the list out of the app and put it
  // in this page: stored pictures (tinker.files.list / info / read / url), pictures the app
  // showed from shared folders (tinker.folder.*) and from the web (tinker.fetch of the same
  // address). A picture is in the list itself (`data`, pages published before the server
  // kept pictures) or named by its SHA-256 and served at <this page>/~f/<sha256>. Nothing
  // else about the owner's files is available: no descriptions, tags or sources, no other
  // files, and no saving or deleting.
  const pictures = (() => {
    try {
      const el = document.getElementById("tinker-files");
      const raw = (el && JSON.parse(el.textContent)) || {};
      const list = (k) => (Array.isArray(raw[k]) ? raw[k] : []);
      return { files: list("files"), folders: list("folders"), fetched: list("fetched") };
    } catch {
      return { files: [], folders: [], fetched: [] };
    }
  })();
  const bundle = pictures.files;
  // Where a picture kept by the server is: on this site, beside the page.
  const pictureUrl = (f) => `${location.origin}/${document.body.dataset.key}/~f/${f.sha256}`;
  const toBase64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  // A picture's bytes as base64: from the list, or fetched once from the site.
  const fetched = new Map();
  const base64Of = (f) => {
    if (typeof f.data === "string") return Promise.resolve(f.data);
    if (!fetched.has(f.sha256)) {
      const got = fetch(pictureUrl(f))
        .then((r) => {
          if (!r.ok) throw new Error("The picture could not be loaded.");
          return r.arrayBuffer();
        })
        .then(toBase64);
      fetched.set(f.sha256, got);
      got.catch(() => fetched.delete(f.sha256)); // asked for again, it is tried again
    }
    return fetched.get(f.sha256);
  };
  // Pictures in the list itself have no address: the runtime reads them instead.
  const NO_URL = "This feature is not available in published apps.";
  const urlOf = (f) => {
    if (!f.sha256) throw new Error(NO_URL);
    return pictureUrl(f);
  };

  // Shared folders, as far as the page's pictures go: each folder holds the pictures listed
  // in it, and the folders between them. The answers have the desktop's shapes (folders.rs).
  const extOf = (path) => {
    const i = path.lastIndexOf(".");
    return i < 0 ? "" : path.slice(i + 1).toLowerCase();
  };
  const exts = (a) => (Array.isArray(a.extensions) ? a.extensions.map((e) => String(e).replace(/^\./, "").toLowerCase()) : []);
  const wanted = (f, a) => {
    const want = exts(a);
    return !want.length || want.includes(extOf(f.path));
  };
  const inFolder = (name) => {
    const found = pictures.folders.filter((f) => f.folder === String(name));
    if (!found.length) throw new Error("No such shared folder.");
    return found;
  };
  const trim = (p) => String(p || "").replace(/^\/+|\/+$/g, "");
  const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);
  const fileEntry = (f) => ({ path: f.path, name: nameOf(f.path), is_dir: false, size: f.size, modified: f.modified || null });
  const dirEntry = (path) => ({ path, name: nameOf(path), is_dir: true, size: 0, modified: null });
  const findPicture = (a) => {
    const path = trim(a.path);
    const f = inFolder(a.folder).find((x) => x.path === path);
    if (!f) throw new Error("No such file.");
    return f;
  };
  const folderMethods = {
    list_folders: () => ({ folders: [...new Set(pictures.folders.map((f) => f.folder))].map((name) => ({ name, path: "" })) }),
    folder_list: (a) => {
      const at = trim(a.path);
      const under = at ? at + "/" : "";
      const dirs = new Set();
      const files = [];
      for (const f of inFolder(a.folder)) {
        if (!f.path.startsWith(under)) continue;
        const rest = f.path.slice(under.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) dirs.add(under + rest.slice(0, slash));
        else if (wanted(f, a)) files.push(fileEntry(f));
      }
      if (at && !files.length && !dirs.size) throw new Error("No such folder.");
      const byName = (x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase());
      const entries = [...[...dirs].map(dirEntry).sort(byName), ...files.sort(byName)];
      const limit = Number(a.limit) > 0 ? Number(a.limit) : 500;
      return { folder: String(a.folder), path: at, entries: entries.slice(0, limit), total: entries.length, truncated: entries.length > limit };
    },
    folder_search: (a) => {
      const words = String(a.query || "").toLowerCase().split(/\s+/).filter(Boolean);
      const at = trim(a.path);
      const limit = Number(a.limit) > 0 ? Number(a.limit) : 200;
      const results = inFolder(a.folder)
        .filter((f) => (!at || f.path.startsWith(at + "/")) && wanted(f, a))
        .filter((f) => words.every((w) => f.path.toLowerCase().includes(w)))
        .map(fileEntry)
        .sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
      return { folder: String(a.folder), results: results.slice(0, limit), truncated: results.length > limit };
    },
    folder_read: async (a) => {
      const f = findPicture(a);
      const b64 = await base64Of(f);
      return { folder: f.folder, path: f.path, size: f.size, mime: f.mime, content: a.encoding === "base64" ? b64 : decode(b64) };
    },
    folder_url: (a) => urlOf(findPicture(a)),
  };

  // tinker.fetch of a picture the app showed from the web: answered with the copy the page
  // carries, as the web answered it then. Any other request is refused.
  const httpRequest = async (a) => {
    const method = String(a.method || "GET").toUpperCase();
    const f = pictures.fetched.find((x) => x.url === String(a.url));
    if (!f || method !== "GET") throw new Error("This feature is not available in published apps.");
    const b64 = await base64Of(f);
    return { status: 200, headers: { "content-type": f.mime }, body: a.encoding === "base64" ? b64 : decode(b64) };
  };
  const meta = (f) => ({
    id: f.id, name: f.name, mime: f.mime, kind: "image", size: f.size, sha256: "",
    description: "", tags: [], source: "", source_path: null, original_modified_at: null,
    created_at: f.created_at, updated_at: f.created_at, last_opened_at: null, open_count: 0,
  });
  const find = (id) => {
    const f = bundle.find((x) => x.id === Number(id));
    if (!f) throw new Error("No such file.");
    return f;
  };
  const decode = (b64) => {
    const bin = atob(b64);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  };

  // Shared page data (tinker.shared): bookings, sign-ups, answers, kept on GUN (see below).
  // A page with an access code asks for it here, outside the app, once per browser.
  const key = document.body.dataset.key;
  const kept = {}; // when the browser keeps nothing (private mode, storage blocked)
  const local = {
    get(k) {
      try {
        return localStorage.getItem(k);
      } catch {
        return kept[k] ?? null;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(k, v);
      } catch {
        kept[k] = v;
      }
    },
  };
  const codeKey = "tinker-code:" + key;

  // The access code: a small dialog over the app. Cancelling it leaves a button in the
  // corner to try again, instead of asking at every poll.
  let asking = null;
  let declined = false;
  const askCode = (wrong) =>
    asking ||
    (asking = new Promise((resolve) => {
      const dialog = document.createElement("dialog");
      dialog.id = "code";
      const text = document.createElement("p");
      text.textContent = "This page asks for an access code. Whoever shared it with you has it.";
      const input = document.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.maxLength = 40;
      input.setAttribute("aria-label", "Access code");
      const note = document.createElement("p");
      note.className = "wrong";
      note.textContent = wrong ? "That code is not right." : "";
      const row = document.createElement("div");
      row.className = "buttons";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "primary";
      ok.textContent = "Continue";
      row.append(cancel, ok);
      dialog.append(text, input, note, row);
      document.body.append(dialog);
      const finish = (code) => {
        dialog.close();
        dialog.remove();
        asking = null;
        resolve(code);
      };
      ok.addEventListener("click", () => input.value.trim() && finish(input.value.trim()));
      cancel.addEventListener("click", () => finish(null));
      dialog.addEventListener("cancel", (e) => (e.preventDefault(), finish(null)));
      input.addEventListener("keydown", (e) => e.key === "Enter" && ok.click());
      dialog.showModal();
      input.focus();
    }));
  const retryButton = () => {
    if (document.getElementById("code-again")) return;
    const b = document.createElement("button");
    b.id = "code-again";
    b.type = "button";
    b.textContent = "Enter the access code";
    b.addEventListener("click", () => {
      declined = false;
      b.remove();
      methods.shared_list({}).catch(() => {}); // asks for the code; the app's next poll then sees the data
    });
    document.body.append(b);
  };

  // A page whose shared data lives on GUN (#tinker-gun, set by the service): the calls go to
  // the data host in gun-visitor.js, which signs this browser's writes with a key kept here.
  // A locked page is opened with the access code, asked for in the same dialog. A page
  // without it shares nothing.
  const onGun = !!document.getElementById("tinker-gun");
  const gun = onGun ? new Promise((resolve) => (window.__tinkerGunReady = resolve)) : null;
  async function gunList(a) {
    const g = await gun;
    const page = await g.list(a);
    if (!page.locked) return page;
    let code = local.get(codeKey);
    if (code && (await g.enterCode(code))) return g.list({});
    for (let tries = 0; tries < 5 && !declined; tries++) {
      const given = await askCode(!!code);
      if (!given) {
        declined = true;
        retryButton();
        break;
      }
      if (await g.enterCode(given)) {
        local.set(codeKey, given);
        return g.list({});
      }
      code = given;
    }
    return page; // what is taken shows; what is in it waits for the code
  }
  const gunOp = async (a) => (await gun).op({ op: a.op, collection: a.collection, key: a.key, value: a.value });

  const NOT_SHARED = "This page is not taking answers.";
  const methods = {
    shared_list: (a) => (onGun ? gunList(a) : Promise.reject(new Error(NOT_SHARED))),
    shared_op: (a) => (onGun ? gunOp(a) : Promise.reject(new Error(NOT_SHARED))),
    storage_get: (a) => store.get(String(a.key)),
    storage_set: (a) => store.set(String(a.key), a.value),
    vfile_list: (a) => {
      const q = String(a.query || "").toLowerCase();
      const mime = String(a.mime || "");
      const limit = Number(a.limit) > 0 ? Number(a.limit) : 50;
      const files = bundle
        .filter((f) => (!q || f.name.toLowerCase().includes(q)) && (!mime || f.mime.startsWith(mime)))
        .slice(0, limit)
        .map(meta);
      return { count: files.length, files };
    },
    vfile_info: (a) => ({ file: meta(find(a.id)) }),
    vfile_read: async (a) => {
      const f = find(a.id);
      const b64 = await base64Of(f);
      return { file: meta(f), content: a.encoding === "base64" ? b64 : decode(b64) };
    },
    vfile_url: (a) => urlOf(find(a.id)),
    ...folderMethods,
    http_request: httpRequest,
  };
  const refusals = {
    ask: "Asking a language model is not available in published apps.",
  };

  const reply = (id, ok, payload) =>
    frame.contentWindow.postMessage(
      ok ? { __tenkts: "result", id, ok: true, value: payload } : { __tenkts: "result", id, ok: false, error: payload },
      "*"
    );

  // The app is loaded only now, with this listener already in place. If the frame started
  // while the page was still being read (a page with pictures is large), its first calls,
  // such as reading its saved data, would arrive before anyone listened and be lost.
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || typeof m !== "object" || m.__tenkts !== "call") return;
    const { id, method } = m;
    const run = Object.prototype.hasOwnProperty.call(methods, method) ? methods[method] : null;
    if (!run) {
      reply(id, false, refusals[method] || "This feature is not available in published apps.");
      return;
    }
    // Some answers (shared data) come from the network, so every one is a promise.
    Promise.resolve()
      .then(() => run(m.args || {}))
      .then(
        (value) => reply(id, true, value),
        (err) => reply(id, false, (err && err.message) || "Failed")
      );
  });
  frame.src = frame.dataset.src;
})();
