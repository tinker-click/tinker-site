// Tests for public/_tinker/host.js, the wrapper's answers to a published app: run with
// `node service/test_host.js`. The script runs against a pretend page (the app's frame,
// the pictures' block, fetch), and the app's calls are posted to it as the app would.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const src = fs.readFileSync(path.join(__dirname, "..", "public", "_tinker", "host.js"), "utf8");
const sha = (c) => c.repeat(64);
const CAT = Buffer.from("\x89PNG-cat", "latin1");
const SEA = Buffer.from("\xff\xd8\xff-sea", "latin1");
const SUN = Buffer.from("RIFF-sun", "latin1");
const SERVED = { [sha("a")]: CAT, [sha("b")]: SEA, [sha("c")]: SUN };
const INLINE = Buffer.from("\x89PNG-old", "latin1").toString("base64");

const BLOCK = {
  files: [
    { id: 7, name: "cat.png", mime: "image/png", size: CAT.length, created_at: 5, sha256: sha("a") },
    { id: 9, name: "old.png", mime: "image/png", size: 7, created_at: 4, data: INLINE },
  ],
  folders: [
    { folder: "pictures", path: "2024/sea.jpg", mime: "image/jpeg", size: SEA.length, modified: 3, sha256: sha("b") },
    { folder: "pictures", path: "2024/summer/a.png", mime: "image/png", size: 1, modified: 3, sha256: sha("a") },
    { folder: "pictures", path: "top.png", mime: "image/png", size: 1, modified: 3, sha256: sha("a") },
  ],
  fetched: [{ url: "https://example.com/sun.webp", mime: "image/webp", sha256: sha("c") }],
};

function page(block) {
  const replies = new Map();
  const fetches = [];
  const frameWindow = { postMessage: (m) => replies.set(m.id, m) };
  const frame = { contentWindow: frameWindow, dataset: { src: "/ann/pics/raw" }, src: "" };
  let onMessage = null;
  const elements = {
    app: frame,
    "tinker-files": block ? { textContent: JSON.stringify(block) } : null,
    "tinker-gun": null,
  };
  const store = new Map();
  const context = {
    document: { getElementById: (id) => elements[id] || null, body: { dataset: { key: "ann/pics" } } },
    window: { addEventListener: (type, fn) => type === "message" && (onMessage = fn) },
    location: { origin: "https://tinker.click" },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: async (url) => {
      fetches.push(url);
      const name = url.split("/~f/")[1];
      const bytes = SERVED[name];
      return bytes
        ? { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }
        : { ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
    },
    atob: (s) => Buffer.from(s, "base64").toString("latin1"),
    btoa: (s) => Buffer.from(s, "latin1").toString("base64"),
    TextDecoder,
    Uint8Array,
    Promise,
    Object,
    JSON,
    Array,
    Set,
    Map,
    Number,
    String,
    Error,
  };
  vm.runInNewContext(src, context);
  let seq = 0;
  const call = (method, args = {}) => {
    const id = ++seq;
    onMessage({ source: frameWindow, data: { __tenkts: "call", id, method, args } });
    return new Promise((resolve, reject) => {
      const wait = () => {
        const m = replies.get(id);
        if (!m) return setTimeout(wait, 1);
        // A plain copy: objects made in the page's context have that context's prototypes.
        m.ok ? resolve(m.value === undefined ? m.value : JSON.parse(JSON.stringify(m.value))) : reject(new Error(m.error));
      };
      wait();
    });
  };
  return { call, fetches, frame };
}

(async () => {
  const p = page(BLOCK);
  assert.strictEqual(p.frame.src, "/ann/pics/raw", "the app loads once the host listens");

  // Stored pictures: listed with the others, read from the site once, addressed there.
  const list = await p.call("vfile_list", { mime: "image/" });
  assert.deepStrictEqual(list.files.map((f) => f.id), [7, 9]);
  const read = await p.call("vfile_read", { id: 7, encoding: "base64" });
  assert.strictEqual(read.content, CAT.toString("base64"));
  assert.strictEqual(read.file.name, "cat.png");
  await p.call("vfile_read", { id: 7, encoding: "base64" });
  assert.deepStrictEqual(p.fetches, [`https://tinker.click/ann/pics/~f/${sha("a")}`], "fetched once");
  assert.strictEqual(await p.call("vfile_url", { id: 7 }), `https://tinker.click/ann/pics/~f/${sha("a")}`);
  // A picture in the block itself: read from it; it has no address, so the runtime reads it.
  assert.strictEqual((await p.call("vfile_read", { id: 9, encoding: "base64" })).content, INLINE);
  await assert.rejects(p.call("vfile_url", { id: 9 }), /not available in published apps/);
  await assert.rejects(p.call("vfile_read", { id: 8 }), /No such file/);

  // Shared folders, as far as the page's pictures go, in the desktop's shapes.
  assert.deepStrictEqual(await p.call("list_folders"), { folders: [{ name: "pictures", path: "" }] });
  const top = await p.call("folder_list", { folder: "pictures", path: "" });
  assert.deepStrictEqual(top.entries.map((e) => [e.name, e.is_dir]), [["2024", true], ["top.png", false]]);
  const in2024 = await p.call("folder_list", { folder: "pictures", path: "2024/" });
  assert.deepStrictEqual(in2024.entries.map((e) => e.path), ["2024/summer", "2024/sea.jpg"]);
  assert.strictEqual(in2024.total, 2);
  const onlyPng = await p.call("folder_list", { folder: "pictures", path: "2024", extensions: [".png"] });
  assert.deepStrictEqual(onlyPng.entries.map((e) => e.path), ["2024/summer"]);
  const found = await p.call("folder_search", { folder: "pictures", query: "2024 SEA" });
  assert.deepStrictEqual(found.results.map((e) => e.path), ["2024/sea.jpg"]);
  const all = await p.call("folder_search", { folder: "pictures", query: "", extensions: ["png"] });
  assert.deepStrictEqual(all.results.map((e) => e.path), ["2024/summer/a.png", "top.png"]);
  const sea = await p.call("folder_read", { folder: "pictures", path: "2024/sea.jpg", encoding: "base64" });
  assert.deepStrictEqual([sea.mime, sea.content], ["image/jpeg", SEA.toString("base64")]);
  assert.strictEqual(
    await p.call("folder_url", { folder: "pictures", path: "/2024/sea.jpg" }),
    `https://tinker.click/ann/pics/~f/${sha("b")}`
  );
  await assert.rejects(p.call("folder_read", { folder: "pictures", path: "2024/other.jpg" }), /No such file/);
  await assert.rejects(p.call("folder_list", { folder: "documents", path: "" }), /No such shared folder/);
  await assert.rejects(p.call("folder_list", { folder: "pictures", path: "nowhere" }), /No such folder/);
  await assert.rejects(p.call("folder_write", { folder: "pictures", path: "x.txt", content: "x" }), /not available/);

  // tinker.fetch: the pictures the app showed from the web, and nothing else.
  const sun = await p.call("http_request", { url: "https://example.com/sun.webp", encoding: "base64" });
  assert.deepStrictEqual(sun, { status: 200, headers: { "content-type": "image/webp" }, body: SUN.toString("base64") });
  await assert.rejects(p.call("http_request", { url: "https://example.com/other.png" }), /not available/);
  await assert.rejects(
    p.call("http_request", { url: "https://example.com/sun.webp", method: "POST", encoding: "base64" }),
    /not available/
  );

  // A picture the site cannot load fails, and is tried again when asked again.
  const q = page({ files: [{ id: 1, name: "x.png", mime: "image/png", size: 1, created_at: 1, sha256: sha("d") }] });
  await assert.rejects(q.call("vfile_read", { id: 1, encoding: "base64" }), /could not be loaded/);
  await assert.rejects(q.call("vfile_read", { id: 1, encoding: "base64" }), /could not be loaded/);
  assert.strictEqual(q.fetches.length, 2);

  // A page without pictures: nothing is there, and the rest is as before.
  const none = page(null);
  assert.deepStrictEqual(await none.call("vfile_list"), { count: 0, files: [] });
  assert.deepStrictEqual(await none.call("list_folders"), { folders: [] });
  await assert.rejects(none.call("folder_list", { folder: "pictures", path: "" }), /No such shared folder/);
  await assert.rejects(none.call("ask", { prompt: "hi" }), /language model is not available/);
  await none.call("storage_set", { key: "k", value: [1] });
  assert.deepStrictEqual(await none.call("storage_get", { key: "k" }), [1]);

  console.log("host ok");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
