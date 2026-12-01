/*
 * Content-script bridge, loaded in every frame right before the shared
 * recorder (src/recorder/injected.js, the same file the studio injects).
 *
 * Both run in the extension's isolated world, so the page cannot see or call
 * them. The bridge gives the recorder the two hooks it expects from the studio:
 *   window.__rp_emit(event)  defined only while this tab is being recorded,
 *                            so nothing is captured anywhere else
 *   window.__rp_state()      the current mode, asked once at start-up
 * and adds the iframe path that Playwright's frame.frameElement() supplies in
 * the studio: a child frame asks its parent which <iframe> it lives in.
 */
(() => {
  if (window.__hw_bridge) return;
  window.__hw_bridge = true;
  const isTop = window === window.top;

  const send = (msg) => {
    try { return chrome.runtime.sendMessage(msg).catch(() => undefined); } catch (e) { return Promise.resolve(undefined); }
  };

  // --- frame path -------------------------------------------------------------
  let framePathPromise = null;
  const pendingPath = new Map();
  let reqSeq = 0;

  function frameElementFor(source) {
    const visit = (root) => {
      for (const el of root.querySelectorAll('iframe,frame')) if (el.contentWindow === source) return el;
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { const f = visit(el.shadowRoot); if (f) return f; }
      return null;
    };
    return visit(document);
  }

  /** Hops from the top page down to this frame (undefined in the top frame). */
  function framePath() {
    if (isTop) return Promise.resolve(undefined);
    if (!framePathPromise) {
      framePathPromise = new Promise((resolve) => {
        const id = `${Date.now()}-${++reqSeq}`;
        pendingPath.set(id, resolve);
        window.parent.postMessage({ __hw: 'framePathReq', id }, '*');
        // A parent without the bridge (should not happen with all_frames) must not block recording.
        setTimeout(() => { if (pendingPath.delete(id)) { framePathPromise = null; resolve([]); } }, 1500);
      });
    }
    return framePathPromise;
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object' || typeof d.__hw !== 'string') return;
    if (d.__hw === 'framePathReq' && ev.source && ev.source !== window) {
      const el = frameElementFor(ev.source);
      if (!el || !window.__rp) return;
      const desc = window.__rp.describe(el);
      void framePath().then((own) => {
        const hop = { selectors: desc.selectors, name: el.getAttribute('name') || undefined };
        ev.source.postMessage({ __hw: 'framePathRes', id: d.id, hops: [...(own || []), hop] }, '*');
      });
    } else if (d.__hw === 'framePathRes' && ev.source === window.parent) {
      const resolve = pendingPath.get(d.id);
      if (!resolve) return;
      pendingPath.delete(d.id);
      const hops = Array.isArray(d.hops) ? d.hops : [];
      if (hops.length) hops[hops.length - 1].url = location.href;
      resolve(hops);
    }
  }, true);

  // --- recorder hooks -----------------------------------------------------------
  let queue = Promise.resolve();
  function emit(ev) {
    // Keep events in order even when a child frame is still learning its path.
    queue = queue.then(() => framePath()).then((path) => send({ t: 'event', ev, framePath: path && path.length ? path : undefined }));
  }

  function apply(mode) {
    if (mode && mode !== 'off') window.__rp_emit = emit;
    else delete window.__rp_emit;
    if (window.__rp) window.__rp.setMode(mode || 'off');
  }

  const hello = send({ t: 'hello', top: isTop }).then((r) => {
    const state = r && r.ok ? r.data : undefined;
    const mode = state && state.recording ? state.mode : 'off';
    apply(mode);
    return mode;
  });
  window.__rp_state = () => hello;

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.t === 'mode') apply(msg.mode);
  });
})();
