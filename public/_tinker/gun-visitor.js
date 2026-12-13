// Shared data on GUN for a visitor of a published app (docs/GUN-SHARED-DATA-DESIGN.md in
// the Tinker repository). Loaded by the wrapper only for pages whose data lives on GUN: the
// page carries {owner, uid, relay, arbiter} in #tinker-gun, set by pages_service.py from
// what the Tinker server says about the page.
//
// It runs the same data host as the Tinker desktop (gun/gun-host.js, copied by
// tools/sync-gun.sh) with this browser's key pair for the page, kept in this site's
// storage, which the app in its sandboxed frame never sees. host.js waits for it
// (window.__tinkerGunReady) and sends it the app's shared_list and shared_op calls.

import { createDataHost } from "./gun/gun-host.js?v=98e31a19e0";

const ready = window.__tinkerGunReady;
const key = document.body.dataset.key;

const failing = (message) => {
  const no = () => Promise.reject(new Error(message));
  return { list: no, op: no, enterCode: () => Promise.resolve(false) };
};

async function visitorPair(SEA) {
  const name = "tinker-gun-pair:" + key;
  try {
    const kept = JSON.parse(localStorage.getItem(name) || "null");
    if (kept && kept.pub && kept.priv && kept.epub && kept.epriv) return kept;
  } catch {}
  const pair = await SEA.pair();
  try {
    localStorage.setItem(name, JSON.stringify(pair));
  } catch {} // private mode: this visit only
  return pair;
}

(async () => {
  try {
    const Gun = window.Gun;
    if (!Gun || !Gun.SEA || !crypto.subtle) throw new Error("This browser cannot open the page's shared data.");
    const cfg = JSON.parse(document.getElementById("tinker-gun").textContent);
    const pair = await visitorPair(Gun.SEA);
    const host = createDataHost({
      Gun,
      SEA: Gun.SEA,
      peers: [cfg.relay],
      pair,
      arbiter: cfg.arbiter || undefined,
      // IndexedDB (gun/rindexed.js): what was seen stays for the next visit and offline.
      gunOptions: { localStorage: false, file: "tinker-gun:" + key },
    });
    const space = host.space(cfg.owner, cfg.uid);
    ready({
      list: (a) => space.list(a),
      op: (a) => space.op(a),
      enterCode: (code) => space.enterCode(code),
    });
  } catch (e) {
    ready(failing((e && e.message) || "The page's shared data cannot be opened."));
  }
})();
