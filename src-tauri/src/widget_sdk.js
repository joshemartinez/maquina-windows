/* Maquina widget SDK: injected into every widget page. Documented in docs/widget-api.md */
(function () {
  "use strict";
  var pending = {};
  var nextId = 1;
  var listeners = {};

  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.maquina !== 1) return;
    if (typeof m.id === "number" && pending[m.id]) {
      var p = pending[m.id];
      delete pending[m.id];
      if (m.error) p.reject(new Error(m.error));
      else p.resolve(m.result);
    } else if (m.event && listeners[m.event]) {
      listeners[m.event].forEach(function (cb) {
        try { cb(m.data); } catch (err) { console.error(err); }
      });
    }
  });

  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      window.parent.postMessage({ maquina: 1, id: id, method: method, params: params || {} }, "*");
    });
  }

  function applyTheme(t) {
    var s = document.documentElement.style;
    s.setProperty("--maquina-bg", t.bg);
    s.setProperty("--maquina-fg", t.fg);
    s.setProperty("--maquina-border", t.border);
    s.setProperty("--maquina-accent", t.accent);
    s.setProperty("--maquina-hover", "color-mix(in srgb, " + t.fg + " 10%, transparent)");
  }

  var api = {
    version: 1,
    theme: null,
    call: call,
    on: function (event, cb) { (listeners[event] = listeners[event] || []).push(cb); },
    workspace: { info: function () { return call("workspace.info"); } },
    terminals: {
      list: function () { return call("terminals.list"); },
      read: function (id, maxChars) { return call("terminals.read", { id: id, maxChars: maxChars }); },
      write: function (id, text, opts) { return call("terminals.write", { id: id, text: text, enter: !(opts && opts.enter === false) }); },
      open: function (opts) { return call("terminals.open", opts || {}); }
    },
    browser: { open: function (url) { return call("browser.open", { url: url }); } },
    notify: function (title, body) { return call("notify", { title: title, body: body }); },
    storage: {
      get: function (key) { return call("storage.get", { key: key }); },
      set: function (key, value) { return call("storage.set", { key: key, value: value }); }
    }
  };

  api.ready = call("__init").then(function (info) {
    api.theme = info.theme;
    api.widget = info.widget;
    applyTheme(info.theme);
    return info;
  });
  api.on("theme", function (t) { api.theme = t; applyTheme(t); });

  window.maquina = api;
})();
