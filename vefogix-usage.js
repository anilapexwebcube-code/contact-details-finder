// Vefogix Studio - usage only. Which extension was used, for what (opened, a run, a draft, an
// export) and how many items - never what is searched, found, read or written. Sent to the Vefogix
// Studio website (its /api/ext/track) so the team sees who uses which tool; a Vefogix Studio
// teammate's usage shows in their own dashboard.
// Who: the Google account Chrome is signed in with (chrome.identity) - else this install's own id.
// Works in a module or classic service worker and in extension pages:
//   import "./lib/vefogix-usage.js"  ·  importScripts("vefogix-usage.js")  ·  <script src="vefogix-usage.js">
// then VefogixUsage.init("<extension id>") once, and VefogixUsage.track("run", 25) where it is used.
// The same file is in every Vefogix extension - keep them the same.
(() => {
  if (globalThis.VefogixUsage) return;
  const ENDPOINT = "https://vefogixstudio.vercel.app/api/ext/track";
  const KEY = "vefogixUsage";                 // chrome.storage.local → { install, queue }
  const MAX_QUEUE = 500;
  let ext = null;
  let flushing = null;

  const store = chrome.storage && chrome.storage.local;
  async function load() {
    const s = (store && (await store.get(KEY))[KEY]) || {};
    if (!s.install) {
      s.install = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      s.queue = [];
      if (store) await store.set({ [KEY]: s });
    }
    if (!Array.isArray(s.queue)) s.queue = [];
    return s;
  }
  function email() {
    return new Promise((resolve) => {
      try {
        if (!chrome.identity || !chrome.identity.getProfileUserInfo) return resolve(null);
        chrome.identity.getProfileUserInfo({ accountStatus: "ANY" }, (u) => resolve((u && u.email) || null));
      } catch { resolve(null); }
    });
  }

  async function flush() {
    if (!ext || !store) return;
    if (flushing) return flushing;
    flushing = (async () => {
      const s = await load();
      if (!s.queue.length) return;
      const batch = s.queue.slice(0, 50);
      let res;
      try {
        res = await fetch(ENDPOINT, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ext, install: s.install, version: chrome.runtime.getManifest().version, email: await email(), events: batch }),
        });
      } catch { return; }                       // offline - sent with the next event / start
      if (res.ok || res.status === 400 || res.status === 413) {   // done (or never valid): off the queue
        const cur = await load();
        cur.queue = cur.queue.slice(batch.length);
        await store.set({ [KEY]: cur });
        if (cur.queue.length) setTimeout(flush, 1500);
      }
    })().catch(() => {}).finally(() => { flushing = null; });
    return flushing;
  }

  async function track(action, count, detail) {
    if (!ext || !store) return;
    try {
      const s = await load();
      const e = { action: String(action).toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40), at: new Date().toISOString() };
      if (Number(count) > 0) e.count = Math.round(Number(count));
      if (detail) e.detail = String(detail).slice(0, 120);
      s.queue = s.queue.concat(e).slice(-MAX_QUEUE);
      await store.set({ [KEY]: s });
      flush();
    } catch { /* usage is best effort */ }
  }

  // once a day: "still installed" - so Studio shows the extension as connected before it is used
  const HELLO_EVERY = 20 * 60 * 60 * 1000;
  async function hello() {
    try {
      const s = await load();
      if (s.hello && Date.now() - s.hello < HELLO_EVERY) return flush();
      s.hello = Date.now();
      s.queue = s.queue.concat({ action: "hello", at: new Date().toISOString() }).slice(-MAX_QUEUE);
      await store.set({ [KEY]: s });
    } catch { /* usage is best effort */ }
    return flush();
  }

  globalThis.VefogixUsage = {
    init(id) { ext = id; if (store) hello(); },
    track,
    flush,
  };
})();
