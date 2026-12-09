// Runs inside every proxied page. It sends the URLs the page builds with
// JavaScript (fetch, XHR, new images, links...) through the proxy too.
(function () {
  'use strict';
  var C = window.__PX;
  if (!C || window.__PX_READY) return;
  window.__PX_READY = true;

  var ORIGIN = location.origin;
  var SKIP = /^(?:#|(?:data|blob|javascript|mailto|tel|sms|about|chrome|intent):)/i;
  var PROXIED = /^\/_px\/https?\//;

  // The real address of the current page, kept up to date after pushState or <base>.
  function realBase() {
    try {
      var b = new URL(document.baseURI);
      if (b.origin === ORIGIN) {
        var m = /^\/_px\/(https?)\/([^\/?#]+)([^#]*)$/.exec(b.pathname + b.search);
        if (m) return m[1] + '://' + m[2] + (m[3] && m[3][0] !== '?' ? m[3] : '/' + (m[3] || ''));
      }
    } catch (e) {}
    return C.base;
  }

  function prox(u) {
    if (u == null) return u;
    var s = String(u).trim();
    if (!s || SKIP.test(s)) return u;
    if (PROXIED.test(s)) return s;
    if (s.indexOf(ORIGIN + '/') === 0) {
      var rest = s.slice(ORIGIN.length);
      if (PROXIED.test(rest) || rest.indexOf('/__px/') === 0) return s;
      s = rest; // a root path on this server: it belongs to the proxied site
    }
    var abs;
    try { abs = new URL(s, realBase()); } catch (e) { return u; }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return u;
    return '/_px/' + abs.protocol.slice(0, -1) + '/' + abs.host + abs.pathname + abs.search + abs.hash;
  }
  function proxSrcset(v) {
    return String(v).split(/,(?=\s*\S)/).map(function (p) {
      var m = /^(\s*)(\S+)([\s\S]*)$/.exec(p);
      return m ? m[1] + prox(m[2]) + m[3] : p;
    }).join(',');
  }

  // fetch / XHR / beacons / EventSource / workers / window.open
  var oFetch = window.fetch;
  if (oFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) input = new Request(prox(input.url), input);
        else input = prox(input);
      } catch (e) {}
      return oFetch.call(this, input, init);
    };
  }
  var oOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = prox(u);
    return oOpen.apply(this, args);
  };
  if (navigator.sendBeacon) {
    var oBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (u, d) { return oBeacon(prox(u), d); };
  }
  function wrapCtor(name) {
    var O = window[name];
    if (!O) return;
    var W = function (u, opts) { return new O(prox(u), opts); };
    W.prototype = O.prototype;
    try { window[name] = W; } catch (e) {}
  }
  wrapCtor('EventSource');
  wrapCtor('Worker');
  wrapCtor('SharedWorker');
  var oWinOpen = window.open;
  window.open = function (u) {
    var args = Array.prototype.slice.call(arguments);
    if (u) args[0] = prox(u);
    return oWinOpen.apply(this, args);
  };
  ['pushState', 'replaceState'].forEach(function (k) {
    var o = history[k];
    history[k] = function (state, title, url) {
      if (url != null) {
        try { return o.call(this, state, title, prox(url)); } catch (e) {}
      }
      return o.call(this, state, title);
    };
  });

  // A site's service worker would take over this whole server, so turn them off.
  if (navigator.serviceWorker) {
    try {
      navigator.serviceWorker.register = function () { return Promise.reject(new Error('Service workers are off in the proxy.')); };
    } catch (e) {}
  }

  // Element properties such as img.src = '...'
  function hook(Ctor, prop, fn) {
    if (!Ctor) return;
    var d = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
    if (!d || !d.set) return;
    Object.defineProperty(Ctor.prototype, prop, {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set: function (v) { d.set.call(this, fn(v)); }
    });
  }
  [['HTMLAnchorElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLLinkElement', 'href'], ['HTMLBaseElement', 'href'],
   ['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'], ['HTMLFrameElement', 'src'],
   ['HTMLMediaElement', 'src'], ['HTMLSourceElement', 'src'], ['HTMLTrackElement', 'src'], ['HTMLEmbedElement', 'src'],
   ['HTMLInputElement', 'src'], ['HTMLFormElement', 'action'], ['HTMLObjectElement', 'data'], ['HTMLVideoElement', 'poster']
  ].forEach(function (p) { hook(window[p[0]], p[1], prox); });
  hook(window.HTMLImageElement, 'srcset', proxSrcset);
  hook(window.HTMLSourceElement, 'srcset', proxSrcset);

  var URL_ATTRS = { href: 1, src: 1, action: 1, formaction: 1, poster: 1 };
  var oSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase();
    if (URL_ATTRS[n]) value = prox(value);
    else if (n === 'srcset') value = proxSrcset(value);
    return oSetAttr.call(this, name, value);
  };

  // Elements added with innerHTML and similar
  var SELECTOR = '[href],[src],[action],[srcset],[poster],[formaction]';
  function fixEl(el) {
    if (!el.getAttribute) return;
    for (var n in URL_ATTRS) {
      var v = el.getAttribute(n);
      if (v != null) { var p = prox(v); if (p !== v) oSetAttr.call(el, n, p); }
    }
    var ss = el.getAttribute('srcset');
    if (ss != null) { var ps = proxSrcset(ss); if (ps !== ss) oSetAttr.call(el, 'srcset', ps); }
  }
  new MutationObserver(function (list) {
    list.forEach(function (m) {
      m.addedNodes.forEach(function (node) {
        if (node.nodeType !== 1) return;
        fixEl(node);
        if (node.querySelectorAll) Array.prototype.forEach.call(node.querySelectorAll(SELECTOR), fixEl);
      });
    });
  }).observe(document.documentElement, { childList: true, subtree: true });

  // A small home button so you can always get back to the address bar.
  function addButton() {
    var inBlankTab = false;
    try { inBlankTab = window.parent !== window && !!window.parent.__PX_BLANK; } catch (e) {}
    if ((window.top !== window && !inBlankTab) || !document.body) return;
    var host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;left:10px;bottom:10px;z-index:2147483647';
    var root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    root.innerHTML = '<a href="/" title="Proxy home" style="display:block;width:36px;height:36px;border-radius:50%;' +
      'background:#3b82f6;color:#fff;font:20px/36px system-ui,sans-serif;text-align:center;text-decoration:none;' +
      'opacity:.55;box-shadow:0 2px 6px rgba(0,0,0,.3)">&#8962;</a>';
    var a = root.querySelector('a');
    a.addEventListener('mouseenter', function () { a.style.opacity = '1'; });
    a.addEventListener('mouseleave', function () { a.style.opacity = '.55'; });
    document.body.appendChild(host);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addButton);
  else addButton();
})();
