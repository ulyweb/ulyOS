/* ulyOS · sandbox/preview.js — loader for the script-enabled HTML preview (see preview.html).
   ulyOS loads preview.html in <iframe sandbox="allow-scripts ..."> (never allow-same-origin), then sends the file's
   HTML with postMessage. We only accept it from our own parent, once, and only when we really are in an opaque origin. */
(function () {
  'use strict';
  var sandboxed = self.origin === 'null' && window.parent !== window;
  if (!sandboxed) {
    // opened directly or framed without the sandbox: never render anything that is sent to us
    document.body.textContent = 'This page only works inside the ulyOS preview.';
    return;
  }

  // The sandbox has no storage of its own; give pages an in-memory localStorage / sessionStorage so ones that only
  // want a scratch store do not crash. Nothing is saved after the window closes.
  function memoryStorage() {
    var m = new Map();
    return {
      get length() { return m.size; },
      key: function (i) { var k = Array.from(m.keys())[i]; return k === undefined ? null : k; },
      getItem: function (k) { k = String(k); return m.has(k) ? m.get(k) : null; },
      setItem: function (k, v) { m.set(String(k), String(v)); },
      removeItem: function (k) { m.delete(String(k)); },
      clear: function () { m.clear(); },
    };
  }
  function shimStorage() {
    ['localStorage', 'sessionStorage'].forEach(function (name) {
      try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (e) { /* leave as is */ }
    });
  }

  window.addEventListener('message', function onMessage(e) {
    if (e.source !== window.parent || !e.data || e.data.type !== 'ulyos-preview' || typeof e.data.html !== 'string') return;
    window.removeEventListener('message', onMessage);   // one document per frame
    shimStorage();
    document.open();
    document.write(e.data.html);
    document.close();
  });
  window.parent.postMessage({ type: 'ulyos-preview-ready' }, '*');
})();
