/**
 * Chroma Ad-Blocker — Scriptlet Library
 * Each function is completely self-contained — no imports, no external references.
 * Functions are passed directly to chrome.scripting.executeScript as `func`.
 * Each receives a single `args` array of strings.
 */

'use strict';

// ─── SCRIPTLET IMPLEMENTATIONS ─────

/**
 * Throws a ReferenceError when a property is read.
 * Kills adblock detectors that check for window.adsbygoogle, window._googletag_config etc.
 * args[0]: dot-notation property path e.g. 'adsbygoogle' or 'google_ad_client'
 */
export function abortOnPropertyRead(args) {
  const prop = args[0];
  if (!prop) return;

  const abort = () => { throw new ReferenceError(prop + ' is not defined'); };
  const parts = prop.split('.');
  if (parts.some(part => !part)) return;
  const installed = new WeakMap();
  const trap = (obj, index) => {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
    const seen = installed.get(obj) || new Set();
    if (seen.has(index)) return;
    seen.add(index);
    installed.set(obj, seen);
    const key = parts[index];
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (index === parts.length - 1) {
        Object.defineProperty(obj, key, {
          get: abort,
          set() {},
          enumerable: desc ? desc.enumerable : false,
          configurable: true
        });
        return;
      }
      // Keep absent parents absent. A fabricated object can itself change the
      // page's initialization branch. Follow assignments and lazy getters so
      // the leaf remains protected when a publisher replaces its namespace.
      let ownOrProtoDesc = desc;
      if (!ownOrProtoDesc) {
        let proto = Object.getPrototypeOf(obj);
        while (proto) {
          const candidate = Object.getOwnPropertyDescriptor(proto, key);
          if (candidate) {
            ownOrProtoDesc = candidate;
            break;
          }
          proto = Object.getPrototypeOf(proto);
        }
      }
      const accessor = Boolean(ownOrProtoDesc && !('value' in ownOrProtoDesc));
      if (desc && !desc.configurable) {
        trap(accessor ? obj[key] : desc.value, index + 1);
        return;
      }
      let value = ownOrProtoDesc && 'value' in ownOrProtoDesc ? ownOrProtoDesc.value : undefined;
      if (!accessor) trap(value, index + 1);
      Object.defineProperty(obj, key, {
        configurable: true,
        enumerable: desc ? desc.enumerable : false,
        get() {
          const current = accessor ? ownOrProtoDesc.get?.call(this) : value;
          trap(current, index + 1);
          return current;
        },
        set: accessor ? (ownOrProtoDesc.set && function(next) {
          ownOrProtoDesc.set.call(this, next);
          trap(ownOrProtoDesc.get?.call(this), index + 1);
        }) : (ownOrProtoDesc?.writable === false ? undefined : function(next) {
          value = next;
          trap(next, index + 1);
        })
      });
    } catch (_) {}
  };
  trap(window, 0);
}

/**
 * Throws a ReferenceError when a property is written.
 * args[0]: dot-notation property path
 */
export function abortOnPropertyWrite(args) {
  const prop = args[0];
  if (!prop) return;

  const parts = prop.split('.');
  if (parts.some(part => !part)) return;
  let obj = window;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!(parts[i] in obj)) return;
    obj = obj[parts[i]];
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
  }

  const last = parts[parts.length - 1];
  try {
    Object.defineProperty(obj, last, {
      set() { throw new ReferenceError(prop + ' is read-only'); },
      get() { return undefined; },
      configurable: true
    });
  } catch (e) {}
}

/**
 * Forces a property to a constant value permanently.
 * args[0]: dot-notation property path
 * args[1]: value string — supports: true, false, null, undefined, noopFunc,
 *          trueFunc, falseFunc, emptyArray, emptyObj, or any numeric string
 */
export function setConstant(args) {
  const prop = args[0];
  let raw  = args[1];
  if (!prop || raw === undefined) return;

  let value;
  if (raw === 'true')        value = true;
  else if (raw === 'false')  value = false;
  else if (raw === 'null')   value = null;
  else if (raw === 'undefined') value = undefined;
  else if (raw === 'noopFunc')  value = function() {};
  else if (raw === 'trueFunc')  value = function() { return true; };
  else if (raw === 'falseFunc') value = function() { return false; };
  else if (raw === 'emptyArray') value = [];
  else if (raw === 'emptyObj')   value = {};
  else if (typeof raw === 'string' && raw.trim() !== '' && !isNaN(raw)) value = Number(raw);
  else                      value = raw;

  const parts = prop.split('.');
  if (parts.some(part => !part)) return;
  let obj = window;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!(parts[i] in obj)) obj[parts[i]] = Object.create(null);
    obj = obj[parts[i]];
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
  }

  const last = parts[parts.length - 1];
  try {
    Object.defineProperty(obj, last, {
      get: () => value,
      set() {},
      configurable: false,
      enumerable: true
    });
  } catch (e) {}
}

/**
 * Prevents setTimeout calls whose handler matches a pattern.
 * args[0]: string or /regex/ pattern to match against fn.toString()
 * args[1]: (optional) exact delay value to match
 */
export function noSetTimeoutIf(args) {
  const pattern = args[0];
  const delay   = args[1];
  if (!pattern) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (str) => re ? re.test(str) : String(str).includes(pattern);

  const orig = window.setTimeout;
  window.setTimeout = function(fn, d) {
    const fnStr = typeof fn === 'function' ? fn.toString() : String(fn);
    if (matches(fnStr) && (delay === undefined || String(d) === String(delay))) return -1;
    return orig.apply(this, arguments);
  };
  try { Object.defineProperty(window.setTimeout, 'name', { value: orig.name || 'setTimeout', configurable: true }); } catch (e) {}
  window.setTimeout.toString = () => orig.toString();
}

/**
 * Prevents setInterval calls whose handler matches a pattern.
 * args[0]: string or /regex/ pattern
 * args[1]: (optional) exact delay value to match
 */
export function noSetIntervalIf(args) {
  const pattern = args[0];
  const delay   = args[1];
  if (!pattern) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (str) => re ? re.test(str) : String(str).includes(pattern);

  const orig = window.setInterval;
  window.setInterval = function(fn, d) {
    const fnStr = typeof fn === 'function' ? fn.toString() : String(fn);
    if (matches(fnStr) && (delay === undefined || String(d) === String(delay))) return -1;
    return orig.apply(this, arguments);
  };
  try { Object.defineProperty(window.setInterval, 'name', { value: orig.name || 'setInterval', configurable: true }); } catch (e) {}
  window.setInterval.toString = () => orig.toString();
}

/**
 * Blocks fetch() calls to URLs matching a pattern.
 * Returns an empty 200 response for blocked calls.
 * args[0]: URL string pattern, /regex/, or '*' to block all
 */
export function preventFetch(args) {
  const pattern = args[0] || '*';

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (url) => {
    if (pattern === '*') return true;
    if (re) return re.test(url);
    return url.includes(pattern);
  };

  const orig = window.fetch;
  const wrappedFetch = function(input) {
    const url = typeof input === 'string'
      ? input
      : (input && typeof input.url === 'string'
          ? input.url
          : (input && typeof input.href === 'string' ? input.href : ''));
    if (matches(url)) {
      return Promise.resolve(new Response(new Blob([''], { type: 'text/plain' }), { status: 200 }));
    }
    return orig.apply(this, arguments);
  };
  try { Object.defineProperty(wrappedFetch, 'name', { value: orig.name || 'fetch', configurable: true }); } catch (e) {}
  try { Object.defineProperty(wrappedFetch, 'length', { value: typeof orig.length === 'number' ? orig.length : 1, configurable: true }); } catch (e) {}
  try {
    const prevToString = Function.prototype.toString;
    const origLabel = prevToString.call(orig);
    const spoofLabel = prevToString.call(prevToString);
    const targets = new WeakMap();
    targets.set(wrappedFetch, origLabel);
    const spoof = {
      toString() {
        if (targets.has(this)) return targets.get(this);
        try {
          return prevToString.call(this);
        } catch (err) {
          if (typeof Error === 'function' && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, spoof); } catch (_) {}
          }
          throw err;
        }
      }
    }.toString;
    targets.set(spoof, spoofLabel);
    Object.defineProperty(Function.prototype, 'toString', {
      value: spoof,
      writable: true,
      configurable: true
    });
  } catch (e) {
    try { Object.defineProperty(wrappedFetch, 'toString', { value: () => orig.toString(), configurable: true }); } catch (_) {}
  }
  window.fetch = wrappedFetch;
}

/**
 * Blocks XMLHttpRequest calls to URLs matching a pattern.
 * Silently aborts the request without firing error events.
 * args[0]: URL string pattern, /regex/, or '*' to block all
 */
export function preventXhr(args) {
  const pattern = args[0] || '*';

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (url) => {
    if (pattern === '*') return true;
    if (re) return re.test(url);
    return url.includes(pattern);
  };

  const OrigXHR = window.XMLHttpRequest;
  const proto = OrigXHR && OrigXHR.prototype;
  if (!proto || typeof proto.open !== 'function' || typeof proto.send !== 'function') return;

  const blockedInstances = new WeakSet();
  const targets = new WeakMap();

  const nativeOpen = proto.open;
  const wrappedOpen = function(method, url) {
    blockedInstances.delete(this);
    if (matches(String(url))) {
      blockedInstances.add(this);
      return;
    }
    return nativeOpen.apply(this, arguments);
  };
  try { Object.defineProperty(wrappedOpen, 'name', { value: nativeOpen.name || 'open', configurable: true }); } catch (e) {}
  try { Object.defineProperty(wrappedOpen, 'length', { value: typeof nativeOpen.length === 'number' ? nativeOpen.length : 2, configurable: true }); } catch (e) {}

  const nativeSend = proto.send;
  const wrappedSend = function() {
    if (blockedInstances.has(this)) return;
    return nativeSend.apply(this, arguments);
  };
  try { Object.defineProperty(wrappedSend, 'name', { value: nativeSend.name || 'send', configurable: true }); } catch (e) {}
  try { Object.defineProperty(wrappedSend, 'length', { value: typeof nativeSend.length === 'number' ? nativeSend.length : 0, configurable: true }); } catch (e) {}

  const nativeSetRequestHeader = typeof proto.setRequestHeader === 'function' ? proto.setRequestHeader : null;
  let wrappedSetRequestHeader = null;
  if (nativeSetRequestHeader) {
    wrappedSetRequestHeader = function() {
      if (blockedInstances.has(this)) return;
      return nativeSetRequestHeader.apply(this, arguments);
    };
    try { Object.defineProperty(wrappedSetRequestHeader, 'name', { value: nativeSetRequestHeader.name || 'setRequestHeader', configurable: true }); } catch (e) {}
    try { Object.defineProperty(wrappedSetRequestHeader, 'length', { value: typeof nativeSetRequestHeader.length === 'number' ? nativeSetRequestHeader.length : 2, configurable: true }); } catch (e) {}
  }

  let spoofInstalled = false;
  try {
    const prevToString = Function.prototype.toString;
    targets.set(wrappedOpen, prevToString.call(nativeOpen));
    targets.set(wrappedSend, prevToString.call(nativeSend));
    if (wrappedSetRequestHeader) targets.set(wrappedSetRequestHeader, prevToString.call(nativeSetRequestHeader));
    const spoofLabel = prevToString.call(prevToString);
    const spoof = {
      toString() {
        if (targets.has(this)) return targets.get(this);
        try {
          return prevToString.call(this);
        } catch (err) {
          if (typeof Error === 'function' && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, spoof); } catch (_) {}
          }
          throw err;
        }
      }
    }.toString;
    targets.set(spoof, spoofLabel);
    Object.defineProperty(Function.prototype, 'toString', {
      value: spoof,
      writable: true,
      configurable: true
    });
    spoofInstalled = true;
  } catch (e) {}

  const installProtoMethod = (key, wrapped, nativeFn) => {
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!spoofInstalled) {
      try { Object.defineProperty(wrapped, 'toString', { value: () => nativeFn.toString(), configurable: true }); } catch (e) {}
    }
    try {
      Object.defineProperty(proto, key, {
        value: wrapped,
        writable: desc ? desc.writable !== false : true,
        enumerable: desc ? desc.enumerable : false,
        configurable: desc ? desc.configurable !== false : true
      });
    } catch (e) {
      proto[key] = wrapped;
    }
  };

  installProtoMethod('open', wrappedOpen, nativeOpen);
  installProtoMethod('send', wrappedSend, nativeSend);
  if (wrappedSetRequestHeader) {
    installProtoMethod('setRequestHeader', wrappedSetRequestHeader, nativeSetRequestHeader);
  }
}

/**
 * Hides elements matching a CSS selector and watches for re-addition.
 * args[0]: CSS selector
 */
export function hideElement(args) {
  const selector = args[0];
  if (!selector) return;

  const hide = () => {
    try {
      document.querySelectorAll(selector).forEach(el => {
        if (el.style.display !== 'none') {
          el.style.setProperty('display', 'none', 'important');
        }
      });
    } catch (e) {}
  };

  hide();

  let pending = false;
  const scheduleHide = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      hide();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  // Budget persistent observer churn to one DOM sweep per frame/timer tick.
  const observeTarget = document.documentElement || document;
  if (!observeTarget) return;
  new MutationObserver(scheduleHide).observe(observeTarget, {
    childList: true,
    subtree: true
  });
}


/**
 * Reverses 'overflow: hidden' on <html> or <body> and removes fixed positioning.
 * Useful for bypassing "Adblock Detected" overlays that freeze the page.
 */
export function releaseScrollLock() {
  const release = () => {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      const s = el.style;
      if (s.overflow === 'hidden' || s.overflowY === 'hidden') {
        s.removeProperty('overflow');
        s.removeProperty('overflow-y');
      }
      if (el === document.body && s.position === 'fixed') {
        s.removeProperty('position');
        s.removeProperty('top');
      }
    }
  };

  release();
  let pending = false;
  const scheduleRelease = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      release();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  // Budget persistent observer churn to one DOM sweep per frame/timer tick.
  const observeTarget = document.documentElement || document;
  if (!observeTarget) return;
  new MutationObserver(scheduleRelease).observe(observeTarget, {
    attributes: true,
    attributeFilter: ['style', 'class'],
    subtree: true
  });
}


/**
 * Protects <style> and <link rel="stylesheet"> elements from being removed.
 * Some sites (Raptive/CafeMedia) delete their own CSS when they detect adblockers.
 */
export function protectStylesheets() {
  const isNonEmptyStyleElement = (el) => {
    if (el.textContent && el.textContent.trim()) return true;
    if (el.childElementCount > 0) return true;
    try {
      return !!(el.sheet && el.sheet.cssRules && el.sheet.cssRules.length > 0);
    } catch (_) {
      return false;
    }
  };

  const isStyle = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'STYLE') return isNonEmptyStyleElement(el);
    if (tag === 'LINK') {
      const rel = el.getAttribute('rel');
      if (!rel || !rel.toLowerCase().includes('stylesheet')) return false;
      // Ignore empty probe <link rel="stylesheet"> nodes (no href) used by anti-adblock checks.
      const href = el.getAttribute('href');
      return !!(href && href.trim());
    }
    return false;
  };

  const installMethod = (proto, name, makeWrapper) => {
    if (!proto) return;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    const orig = desc && typeof desc.value === 'function' ? desc.value : proto[name];
    if (typeof orig !== 'function' || (desc && desc.configurable === false && desc.writable === false)) return;
    const wrapped = makeWrapper(orig);
    try { Object.defineProperty(wrapped, 'name', { value: orig.name || name, configurable: true }); } catch (e) {}
    try { Object.defineProperty(wrapped, 'length', { value: orig.length, configurable: true }); } catch (e) {}
    try {
      const prevToString = Function.prototype.toString;
      const origLabel = prevToString.call(orig);
      const spoofLabel = prevToString.call(prevToString);
      const targets = new WeakMap();
      targets.set(wrapped, origLabel);
      const spoof = {
        toString() {
          if (targets.has(this)) return targets.get(this);
          try {
            return prevToString.call(this);
          } catch (err) {
            if (typeof Error === 'function' && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, spoof); } catch (_) {}
            }
            throw err;
          }
        }
      }.toString;
      targets.set(spoof, spoofLabel);
      Object.defineProperty(Function.prototype, 'toString', {
        value: spoof,
        writable: true,
        configurable: true
      });
    } catch (e) {}
    try {
      Object.defineProperty(proto, name, {
        value: wrapped,
        configurable: desc ? desc.configurable : true,
        writable: desc ? desc.writable : true,
        enumerable: desc ? desc.enumerable : true
      });
    } catch (e) {}
  };

  // Wrap Node.prototype.removeChild
  installMethod(Node.prototype, 'removeChild', (origRemoveChild) => function(child) {
    if (isStyle(child) && (!('parentNode' in child) || child.parentNode === this)) return child;
    return origRemoveChild.call(this, child);
  });

  // Wrap Element.prototype.remove
  installMethod(Element.prototype, 'remove', (origRemove) => function() {
    if (isStyle(this)) return;
    return origRemove.call(this);
  });

  // Wrap Element.prototype.replaceChildren
  installMethod(Element.prototype, 'replaceChildren', (origReplaceChildren) => function(...newChildren) {
    if (this === document.head || this === document.documentElement) {
      const existing = Array.from(this.children).filter(isStyle);
      origReplaceChildren.call(this, ...newChildren);
      for (const s of existing) {
        if (!this.contains(s)) this.appendChild(s);
      }
      return;
    }
    return origReplaceChildren.call(this, ...newChildren);
  });
}


/**
 * Prevents scripts from clearing the document, body, or head via innerHTML.
 * Used to bypass Dotdash Meredith/Mantle anti-adblock logic.
 */
export function preventInnerHTMLClear() {
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  if (!desc || !desc.configurable) return;

  Object.defineProperty(Element.prototype, 'innerHTML', {
    get() { return desc.get.call(this); },
    set(v) {
      if ((this === document.body || this === document.documentElement || this === document.head)
          && (v == null || String(v).trim() === '')) {
        return;
      }
      return desc.set.call(this, v);
    },
    configurable: false,
    enumerable: true,
  });
}


/**
 * Hides an element matching a selector, or one of its ancestors.
 * args[0]: selector to find the ad
 * args[1]: (optional) ancestor selector to hide instead. If omitted, hides the element itself.
 */
export function hideUpward(args) {
  const selector = args[0];
  const ancestor = args[1];
  if (!selector) return;

  const hide = () => {
    try {
      document.querySelectorAll(selector).forEach(el => {
        let target = el;
        if (ancestor) {
          const up = el.closest(ancestor);
          if (up) target = up;
        }
        if (target.style.display !== 'none') {
          target.style.setProperty('display', 'none', 'important');
        }
      });
    } catch (e) {}
  };

  hide();

  let pending = false;
  const scheduleHide = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      hide();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  // Budget persistent observer churn to one DOM sweep per frame/timer tick.
  const observeTarget = document.documentElement || document;
  if (!observeTarget) return;
  new MutationObserver(scheduleHide).observe(observeTarget, {
    childList: true,
    subtree: true
  });
}

/**
 * Crawls Reddit's feed for promoted markers and hides the containing post.
 * The promoted marker is more stable than Reddit's generated post ids, so this
 * walks upward from that marker instead of targeting a single #t3_* element.
 */
export function redditPromotedAds() {
  const MARKER_SELECTOR = '.promoted-name-container, [class*="promoted-name-container"]';
  const POST_SELECTOR = 'shreddit-post, article, [data-testid="post-container"], [id^="t3_"]';
  const PROMOTED_RE = /\b(promoted|sponsored)\b/i;
  let pending = false;

  const isPromotedMarker = (el) => {
    const text = (el && el.textContent || '').replace(/\s+/g, ' ').trim();
    return !text || PROMOTED_RE.test(text);
  };

  const hidePost = (post) => {
    if (!post || post.nodeType !== 1 || post.getAttribute('data-chroma-reddit-promoted') === '1') return;
    post.setAttribute('data-chroma-reddit-promoted', '1');
    post.setAttribute('aria-hidden', 'true');
    if (post.style) post.style.setProperty('display', 'none', 'important');
  };

  const crawl = (root) => {
    try {
      const found = [];
      if (root && root.nodeType === 1 && root.matches && root.matches(MARKER_SELECTOR)) found.push(root);
      const queryRoot = root && (root.nodeType === 1 || root.nodeType === 9 || root.nodeType === 11) ? root : document;
      if (queryRoot && queryRoot.querySelectorAll) {
        queryRoot.querySelectorAll(MARKER_SELECTOR).forEach(el => found.push(el));
      }

      found.forEach(marker => {
        if (!isPromotedMarker(marker)) return;
        hidePost(marker.closest(POST_SELECTOR));
      });
    } catch (e) {}
  };

  const scheduleCrawl = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      crawl(document);
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  const start = () => {
    crawl(document);
    const root = document.documentElement || document.body;
    if (!root) return;
    new MutationObserver(scheduleCrawl).observe(root, {
      childList: true,
      subtree: true
    });
  };

  if (document.documentElement || document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}


/**
 * Removes a CSS class from matching elements and watches for re-addition.
 * Useful for removing classes that trigger paywall overlays.
 * args[0]: class name to remove
 * args[1]: (optional) CSS selector to scope removal. Defaults to '*'
 */
export function removeClass(args) {
  const className = args[0];
  const selector  = args[1] || '*';
  if (!className) return;

  const remove = () => {
    try {
      document.querySelectorAll(selector).forEach(el => {
        if (el.classList.contains(className)) el.classList.remove(className);
      });
    } catch (e) {}
  };

  remove();

  let pending = false;
  const scheduleRemove = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      remove();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  // Budget persistent observer churn to one DOM sweep per frame/timer tick.
  const observeTarget = document.documentElement || document;
  if (!observeTarget) return;
  new MutationObserver(scheduleRemove).observe(observeTarget, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class']
  });
}


/**
 * Removes attribute(s) from matching elements and watches for re-addition.
 * args[0]: space-separated list of attribute names (e.g. 'style data-ad')
 * args[1]: (optional) CSS selector to scope removal. Defaults to '[<attr>]' for each attr.
 * args[2]: (optional) 'asap' to observe document directly and run synchronously
 *          inside the MutationObserver callback instead of deferring to rAF.
 */
export function removeAttr(args) {
  const attrStr = args[0];
  const selector = args[1];
  const asap = args[2] === 'asap';
  if (!attrStr) return;

  const attrs = attrStr.split(/\s+/).filter(Boolean);
  if (attrs.length === 0) return;

  const sel = selector || attrs.map(a => `[${a}]`).join(',');

  const remove = () => {
    try {
      document.querySelectorAll(sel).forEach(el => {
        for (let i = 0; i < attrs.length; i++) {
          const attr = attrs[i];
          if (el.hasAttribute(attr)) el.removeAttribute(attr);
          if (/^on[a-z]+$/i.test(attr)) {
            try { el[attr.toLowerCase()] = null; } catch (_) {}
          }
        }
      });
    } catch (e) {}
  };

  remove();

  if (asap) {
    new MutationObserver(remove).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: attrs
    });
    return;
  }

  let pending = false;
  const scheduleRemove = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      remove();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  // Budget persistent observer churn to one DOM sweep per frame/timer tick.
  const observeTarget = document.documentElement || document;
  if (!observeTarget) return;
  new MutationObserver(scheduleRemove).observe(observeTarget, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: attrs
  });
}


/**
 * set-attr(selector, attr, value)
 * Sets a safe DOM attribute on matching elements immediately and via MutationObserver.
 * Rejects event-handler and executable/navigation attributes for safety.
 */
export function setAttr(args) {
  const selector = args[0];
  const attr = args[1];
  const value = args[2] !== undefined ? String(args[2]) : '';
  if (!selector || !attr) return;
  if (/^on/i.test(attr) || /^(?:src|srcdoc|href|xlink:href|action|formaction|integrity|nonce|style)$/i.test(attr)) {
    return;
  }

  const apply = () => {
    try {
      document.querySelectorAll(selector).forEach(el => {
        if (el.getAttribute(attr) !== value) {
          el.setAttribute(attr, value);
        }
      });
    } catch (e) {}
  };

  apply();

  if (typeof MutationObserver !== 'function') return;
  try {
    new MutationObserver(apply).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [attr]
    });
  } catch (e) {}
}


/**
 * Clears matching node text, including parser-inserted inline ad scripts.
 * Like uBO's rmnt, mutation handling must run before the parser executes the
 * script; deferring to an animation frame or removing the node is too late.
 * args[0]: tag name (e.g. 'script') or '*' for any
 * args[1]: string or /regex/ pattern to match against textContent
 * args[2..]: optional key/value pairs; 'stay', '1' keeps watching after parsing
 */
export function removeNodeText(args) {
  const tag = (args[0] || '*').toLowerCase();
  const pattern = args[1] || '';
  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };
  const regexParts = parseRegexLiteral(pattern);
  let re;
  try { re = regexParts ? new RegExp(regexParts[0], regexParts[1]) : null; }
  catch { return; }
  const matches = text => {
    if (!re) return text.includes(pattern);
    re.lastIndex = 0;
    return re.test(text);
  };
  const cleared = new WeakSet();
  const clear = node => {
    if (!node || node === document.currentScript || node.nodeType !== 1) return;
    if (tag !== '*' && node.nodeName.toLowerCase() !== tag) return;
    if (node.textContent && (cleared.has(node) || matches(node.textContent))) {
      cleared.add(node);
      node.textContent = '';
    }
  };
  const visit = root => {
    clear(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      clear(node);
      if (node.nodeName === 'TEMPLATE') visit(node.content);
    }
    if (root.nodeName === 'TEMPLATE') visit(root.content);
  };
  const handle = records => {
    for (const record of records) {
      // A streamed response can add an empty <script> first, then deliver its
      // text in later chunks. Recheck that script as its text is added/extended.
      clear(record.type === 'characterData' ? record.target.parentNode : record.target);
      for (const node of record.addedNodes) visit(node);
    }
  };
  // Observe the document even when documentElement does not exist yet.
  const observer = new MutationObserver(handle);
  observer.observe(document, { childList: true, characterData: true, subtree: true });
  visit(document);

  let stay = false;
  for (let i = 2; i < args.length; i += 2) {
    if (args[i] === 'stay' && args[i + 1] === '1') stay = true;
  }
  if (stay) {
    if (tag === 'script') {
      const clearBeforeInsert = node => {
        if (!node || typeof node !== 'object') return;
        if (node.nodeType === 11) visit(node);
        else clear(node);
      };
      const wrapInsert = (proto, name, inspectArgs) => {
        if (!proto) return;
        const desc = Object.getOwnPropertyDescriptor(proto, name);
        const orig = desc && typeof desc.value === 'function' ? desc.value : proto[name];
        if (typeof orig !== 'function' || (desc && desc.configurable === false && desc.writable === false)) return;
        const wrapped = function() {
          try { inspectArgs(arguments); } catch (_) {}
          return orig.apply(this, arguments);
        };
        try { Object.defineProperty(wrapped, 'name', { value: orig.name || name, configurable: true }); } catch (_) {}
        if (typeof orig.length === 'number') {
          try { Object.defineProperty(wrapped, 'length', { value: orig.length, configurable: true }); } catch (_) {}
        }
        try { wrapped.toString = () => orig.toString(); } catch (_) {}
        try {
          Object.defineProperty(proto, name, {
            value: wrapped,
            configurable: desc ? desc.configurable : true,
            writable: desc ? desc.writable : true,
            enumerable: desc ? desc.enumerable : true
          });
        } catch (_) {}
      };
      if (typeof Node === 'function' && Node.prototype) {
        wrapInsert(Node.prototype, 'appendChild', a => clearBeforeInsert(a[0]));
        wrapInsert(Node.prototype, 'insertBefore', a => clearBeforeInsert(a[0]));
      }
      if (typeof Element === 'function' && Element.prototype) {
        wrapInsert(Element.prototype, 'append', a => {
          for (let i = 0; i < a.length; i++) clearBeforeInsert(a[i]);
        });
        wrapInsert(Element.prototype, 'prepend', a => {
          for (let i = 0; i < a.length; i++) clearBeforeInsert(a[i]);
        });
      }
    }
    return;
  }
  const stop = () => {
    if (document.readyState === 'loading') return;
    handle(observer.takeRecords());
    observer.disconnect();
    document.removeEventListener('readystatechange', stop, true);
  };
  if (document.readyState === 'loading') document.addEventListener('readystatechange', stop, true);
  else stop();
}


/**
 * Blocks addEventListener calls whose type and/or handler match a pattern.
 * args[0]: event type pattern — string or /regex/, '*' or empty matches any
 * args[1]: (optional) handler pattern — matched against handler.toString()
 */
export function preventAddEventListener(args) {
  const typePat = args[0];
  const handlerPat = args[1];

  let invalidRegex = false;
  const compile = (p) => {
    if (!p || p === '*') return null;
    if (typeof p === 'string' && p.length >= 2 && p[0] === '/') {
      let esc = false;
      let inClass = false;
      let unclosedBracket = false;
      let closeIdx = -1;
      for (let i = 1; i < p.length; i++) {
        const ch = p[i];
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (inClass) { if (ch === ']') inClass = false; continue; }
        if (ch === '[' && !unclosedBracket) {
          let e2 = false;
          let hasClose = false;
          for (let j = i + 1; j < p.length; j++) {
            if (e2) { e2 = false; continue; }
            if (p[j] === '\\') { e2 = true; continue; }
            if (p[j] === ']') { hasClose = true; break; }
          }
          if (hasClose) { inClass = true; continue; }
          unclosedBracket = true;
        }
        if (ch === '/') { closeIdx = i; break; }
      }
      if (closeIdx > 1 && closeIdx === p.lastIndexOf('/')) {
        const body = p.slice(1, closeIdx);
        const rawFlags = p.slice(closeIdx + 1);
        if (/^[dgimsuvy]*$/.test(rawFlags) && !(rawFlags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(rawFlags))) {
          try {
            const re = new RegExp(body, rawFlags.replace(/[gy]/g, ''));
            return (s) => re.test(String(s));
          } catch (e) {
            invalidRegex = true;
            return null;
          }
        }
      }
    }
    return (s) => String(s).includes(p);
  };

  const matchType = compile(typePat);
  const matchHandler = compile(handlerPat);
  if (invalidRegex) return;

  const orig = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, listener) {
    try {
      const typeOk = !matchType || matchType(type);
      const handlerOk = !matchHandler || matchHandler(
        typeof listener === 'function' ? listener.toString() :
        (listener && typeof listener.handleEvent === 'function' ? listener.handleEvent.toString() : String(listener))
      );
      if (typeOk && handlerOk) return;
    } catch (e) {}
    return orig.apply(this, arguments);
  };
  try { Object.defineProperty(EventTarget.prototype.addEventListener, 'name', { value: orig.name || 'addEventListener', configurable: true }); } catch (e) {}
  EventTarget.prototype.addEventListener.toString = () => orig.toString();
}


/**
 * Sets a cookie to a fixed value to satisfy consent/dismiss prompts.
 * Mirrors uBlock's safelist: only well-known consent tokens are allowed
 * to prevent abuse via filter lists.
 * args[0]: cookie name
 * args[1]: cookie value (one of the allowed tokens below, or numeric)
 * args[2]: (optional) path, defaults to '/'
 */
export function setCookie(args) {
  const name = args[0];
  const value = args[1];
  const path = args[2] || '/';
  if (!name || value === undefined) return;

  const ALLOWED = new Set([
    'true', 'True', 'false', 'False',
    'yes', 'Yes', 'no', 'No',
    'ok', 'OK', 'accept', 'accepted', 'reject', 'rejected',
    'allow', 'deny',
    'on', 'off',
    '0', '1',
    '', 'null', 'undefined'
  ]);

  if (!ALLOWED.has(value) && !/^-?\d+$/.test(value)) return;

  try {
    const enc = encodeURIComponent(name) + '=' + encodeURIComponent(value);
    document.cookie = enc + '; path=' + path;
  } catch (e) {}
}


/**
 * Blocks window.open() calls whose URL matches a pattern.
 * Returns a no-op window-like object so callers chaining .focus()/.close() don't throw.
 * args[0]: URL string pattern, /regex/, or '*' / empty for any
 */
export function preventWindowOpen(args) {
  const pattern = args[0] || '*';

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (url) => {
    if (pattern === '*') return true;
    if (re) return re.test(url);
    return String(url).includes(pattern);
  };

  const noopWin = new Proxy(function() {}, {
    get(_t, k) {
      if (k === 'closed') return true;
      if (k === 'location') return { href: '', assign() {}, replace() {}, reload() {} };
      if (k === 'document') return { write() {}, writeln() {}, open() {}, close() {} };
      return function() {};
    },
    set() { return true; }
  });

  const patched = new WeakSet();
  const patchWindow = (win) => {
    if (!win || (typeof win !== 'object' && typeof win !== 'function') || patched.has(win)) return;
    try {
      const orig = win.open;
      if (typeof orig !== 'function') return;
      patched.add(win);
      const wrapped = function(url) {
        if (matches(url || '')) return noopWin;
        return orig.apply(this, arguments);
      };
      try { Object.defineProperty(wrapped, 'name', { value: orig.name || 'open', configurable: true }); } catch (e) {}
      wrapped.toString = () => orig.toString();
      win.open = wrapped;
    } catch (e) {}
  };

  patchWindow(window);

  for (const ctorName of ['HTMLIFrameElement', 'HTMLFrameElement']) {
    const ctor = window[ctorName];
    if (!ctor || !ctor.prototype) continue;
    const desc = Object.getOwnPropertyDescriptor(ctor.prototype, 'contentWindow');
    if (!desc || typeof desc.get !== 'function' || !desc.configurable) continue;
    const origGet = desc.get;
    const wrappedGet = function() {
      const cw = origGet.call(this);
      if (cw) patchWindow(cw);
      return cw;
    };
    try { Object.defineProperty(wrappedGet, 'name', { value: origGet.name || 'get contentWindow', configurable: true }); } catch (e) {}
    wrappedGet.toString = () => origGet.toString();
    try {
      Object.defineProperty(ctor.prototype, 'contentWindow', {
        get: wrappedGet,
        enumerable: desc.enumerable,
        configurable: true
      });
    } catch (e) {}
  }
}


/**
 * Sets a localStorage item to a fixed value. Whitelisted to consent tokens
 * to mirror uBlock's safety model — a malicious filter can't write arbitrary
 * payloads.
 * args[0]: storage key
 * args[1]: value (allowed token or numeric string)
 */
export function setLocalStorageItem(args) {
  const key = args[0];
  const value = args[1];
  if (!key || value === undefined) return;

  const ALLOWED = new Set([
    'true', 'True', 'false', 'False',
    'yes', 'Yes', 'no', 'No',
    'ok', 'OK', 'accept', 'accepted', 'reject', 'rejected',
    'allow', 'deny',
    'on', 'off',
    '0', '1',
    '', 'null', 'undefined',
    '{}', '[]'
  ]);

  if (!ALLOWED.has(value) && !/^-?\d+$/.test(value)) return;

  try {
    window.localStorage.setItem(key, value);
  } catch (e) {}
}


/**
 * Replaces matching text inside nodes of a given tag.
 * args[0]: tag name (e.g. 'script') or '*' for any
 * args[1]: pattern — string or /regex/ — matched against textContent
 * args[2]: replacement string (use '' to strip)
 */
export function replaceNodeText(args) {
  const tag = (args[0] || '*').toLowerCase();
  const pattern = args[1];
  const replacement = args[2] !== undefined ? args[2] : '';
  if (!pattern) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      const flags = regexParts[1];
      re = new RegExp(regexParts[0], flags.includes('g') ? flags : flags + 'g');
    } catch (e) { return; }
  }

  const replaceIn = (str) => re ? str.replace(re, replacement) : str.split(pattern).join(replacement);

  const sweep = () => {
    try {
      if (tag === '*') {
        if (typeof document.createTreeWalker === 'function' && typeof NodeFilter === 'object' && NodeFilter) {
          const walker = document.createTreeWalker(document.documentElement || document, NodeFilter.SHOW_TEXT);
          let textNode;
          while ((textNode = walker.nextNode())) {
            const before = textNode.nodeValue;
            if (!before) continue;
            const after = replaceIn(before);
            if (after !== before) textNode.nodeValue = after;
          }
        } else if (document.documentElement) {
          const walkText = (node) => {
            if (!node) return;
            if (node.nodeType === 3) {
              const before = node.nodeValue ?? node.textContent;
              if (!before) return;
              const after = replaceIn(before);
              if (after !== before) {
                if ('nodeValue' in node) node.nodeValue = after;
                else node.textContent = after;
              }
              return;
            }
            const children = node.childNodes;
            if (children && children.length) {
              for (let i = 0; i < children.length; i++) walkText(children[i]);
            }
          };
          walkText(document.documentElement);
        }
        return;
      }
      const nodes = document.getElementsByTagName(tag);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n || !n.textContent) continue;
        const before = n.textContent;
        const after = replaceIn(before);
        if (after !== before) n.textContent = after;
      }
    } catch (e) {}
  };

  sweep();

  let pending = false;
  const scheduleSweep = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      sweep();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 50);
  };

  // Budget persistent observer churn to one DOM sweep per frame/timer tick.
  const observeTarget = document.documentElement || document;
  if (!observeTarget) return;
  new MutationObserver(scheduleSweep).observe(observeTarget, {
    childList: true,
    subtree: true,
    characterData: true
  });
}


/**
 * Prevents requestAnimationFrame calls whose handler matches a pattern.
 * Useful for breaking ad/anti-adblock loops that schedule via rAF.
 * args[0]: string or /regex/ pattern matched against fn.toString()
 *          ('*' or empty matches any)
 */
export function preventRequestAnimationFrame(args) {
  const pattern = args[0] || '*';

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (str) => {
    if (pattern === '*') return true;
    if (re) return re.test(str);
    return String(str).includes(pattern);
  };

  const orig = window.requestAnimationFrame;
  window.requestAnimationFrame = function(fn) {
    const fnStr = typeof fn === 'function' ? fn.toString() : String(fn);
    if (matches(fnStr)) return 0;
    return orig.apply(this, arguments);
  };
  try { Object.defineProperty(window.requestAnimationFrame, 'name', { value: orig.name || 'requestAnimationFrame', configurable: true }); } catch (e) {}
  window.requestAnimationFrame.toString = () => orig.toString();
}


/**
 * Aborts the currently-executing script when it reads a watched property.
 * When the getter fires, inspects document.currentScript and throws if its
 * inline text or src URL matches the needle. Used heavily by anti-adblock
 * and consent-wall lists to neutralize detector scripts.
 * args[0]: dot-notation property path (e.g. 'document.cookie' or 'foo.bar')
 * args[1]: (optional) needle — string or /regex/ matched against script.text or script.src.
 *          Empty/'*' matches any current script.
 */
export function abortCurrentScript(args) {
  const prop = args[0];
  const needle = args[1];
  if (!prop) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(needle);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const needleMatches = (str) => {
    if (!needle || needle === '*') return true;
    if (re) return re.test(str);
    return String(str).includes(needle);
  };

  let checking = false;
  const shouldAbort = () => {
    if (checking) return false;
    checking = true;
    try {
      const cs = document.currentScript;
      if (!cs) return false;
      const haystack = (cs.src || cs.textContent || '');
      return needleMatches(haystack);
    } catch (e) {
      return false;
    } finally {
      checking = false;
    }
  };

  const parts = prop.split('.');
  if (parts.some(part => !part)) return;
  const last = parts[parts.length - 1];

  // Walk to the parent object, creating intermediate stubs only if missing.
  let obj = window;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (obj[k] === undefined || obj[k] === null) {
      try {
        Object.defineProperty(obj, k, { value: Object.create(null), writable: true, configurable: true });
      } catch (e) { return; }
    }
    obj = obj[k];
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
  }

  let ownDesc;
  let protoDesc;
  try {
    ownDesc = Object.getOwnPropertyDescriptor(obj, last);
    if (ownDesc && !ownDesc.configurable) return;
    if (!ownDesc) {
      let proto = Object.getPrototypeOf(obj);
      while (proto) {
        const candidate = Object.getOwnPropertyDescriptor(proto, last);
        if (candidate) {
          protoDesc = candidate;
          break;
        }
        proto = Object.getPrototypeOf(proto);
      }
    }
  } catch (e) { return; }

  const activeDesc = ownDesc || protoDesc;
  const isAccessor = Boolean(activeDesc && !('value' in activeDesc));
  let stored = ownDesc && 'value' in ownDesc ? ownDesc.value : undefined;
  let hasOwnValue = Boolean(ownDesc && 'value' in ownDesc);

  const readUnderlying = (receiver) => {
    if (isAccessor) {
      return activeDesc.get ? activeDesc.get.call(receiver) : undefined;
    }
    if (hasOwnValue) return stored;
    if (!protoDesc) return stored;
    let proto = Object.getPrototypeOf(obj);
    while (proto) {
      const candidate = Object.getOwnPropertyDescriptor(proto, last);
      if (candidate) {
        return 'value' in candidate
          ? candidate.value
          : (candidate.get ? candidate.get.call(receiver) : undefined);
      }
      proto = Object.getPrototypeOf(proto);
    }
    return undefined;
  };

  let setter;
  if (isAccessor) {
    setter = activeDesc.set ? function(v) { activeDesc.set.call(this, v); } : undefined;
  } else if (activeDesc && activeDesc.writable === false) {
    setter = undefined;
  } else {
    setter = function(v) {
      stored = v;
      hasOwnValue = true;
    };
  }

  try {
    Object.defineProperty(obj, last, {
      get() {
        if (shouldAbort()) throw new ReferenceError(prop + ' aborted');
        return readUnderlying(this);
      },
      set: setter,
      enumerable: ownDesc ? ownDesc.enumerable : !protoDesc,
      configurable: true
    });
  } catch (e) {}
}


/**
 * Sets a sessionStorage item. Same safelist as setLocalStorageItem.
 * args[0]: storage key
 * args[1]: value (allowed token or numeric string)
 */
export function setSessionStorageItem(args) {
  const key = args[0];
  const value = args[1];
  if (!key || value === undefined) return;

  const ALLOWED = new Set([
    'true', 'True', 'false', 'False',
    'yes', 'Yes', 'no', 'No',
    'ok', 'OK', 'accept', 'accepted', 'reject', 'rejected',
    'allow', 'deny',
    'on', 'off',
    '0', '1',
    '', 'null', 'undefined',
    '{}', '[]'
  ]);

  if (!ALLOWED.has(value) && !/^-?\d+$/.test(value)) return;

  try {
    window.sessionStorage.setItem(key, value);
  } catch (e) {}
}


/**
 * Blocks src assignments on elements of a given tag whose URL matches a pattern.
 * Hooks both the src property setter and setAttribute('src', ...).
 * args[0]: tag name (e.g. 'img', 'script', 'iframe')
 * args[1]: URL pattern — string or /regex/, '*' / empty matches any
 */
export function preventElementSrcLoading(args) {
  const tag = (args[0] || '').toLowerCase();
  const pattern = args[1] || '*';
  if (!tag) return;

  const tagToProto = {
    img:    'HTMLImageElement',
    script: 'HTMLScriptElement',
    iframe: 'HTMLIFrameElement',
    video:  'HTMLVideoElement',
    audio:  'HTMLAudioElement',
    source: 'HTMLSourceElement',
    embed:  'HTMLEmbedElement',
    track:  'HTMLTrackElement'
  };
  const ctorName = tagToProto[tag];
  if (!ctorName || !window[ctorName]) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (url) => {
    if (pattern === '*') return true;
    if (re) return re.test(url);
    return String(url).includes(pattern);
  };

  const proto = window[ctorName].prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'src');
  if (!desc || !desc.set) return;

  const origSet = desc.set;
  const origGet = desc.get;

  try {
    Object.defineProperty(proto, 'src', {
      get() { return origGet ? origGet.call(this) : ''; },
      set(v) {
        if (matches(String(v))) return;
        return origSet.call(this, v);
      },
      configurable: true
    });
  } catch (e) { return; }

  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    if (typeof name === 'string' &&
        name.toLowerCase() === 'src' &&
        this.tagName && this.tagName.toLowerCase() === tag &&
        matches(String(value))) {
      return;
    }
    return origSetAttr.apply(this, arguments);
  };
  try { Object.defineProperty(Element.prototype.setAttribute, 'name', { value: origSetAttr.name || 'setAttribute', configurable: true }); } catch (e) {}
  Element.prototype.setAttribute.toString = () => origSetAttr.toString();
}


/**
 * Prunes ad segments from HLS (.m3u8) playlists.
 * Patches fetch and XHR; when a response is a playlist whose URL matches
 * args[1] (or any .m3u8 URL if omitted), drops segments whose tag block
 * or URI matches args[0].
 * args[0]: segment needle — string or /regex/
 * args[1]: (optional) playlist URL pattern — string or /regex/
 */
export function m3uPrune(args) {
  const needle = args[0];
  const urlPattern = args[1];
  if (!needle) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  const compile = (p) => {
    if (!p) return null;
    const regexParts = parseRegexLiteral(p);
    if (regexParts) {
      try { return new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, '')); } catch (e) { return null; }
    }
    return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  };
  const needleRe = compile(needle);
  const urlRe = urlPattern ? compile(urlPattern) : null;
  if (!needleRe || (urlPattern && !urlRe)) return;

  const isPlaylistUrl = (url) => {
    const u = String(url || '');
    if (urlRe) return urlRe.test(u);
    return /\.m3u8?(\?|$)/i.test(u);
  };

  const SEGMENT_TAGS = ['#EXTINF', '#EXT-X-DISCONTINUITY', '#EXT-X-CUE', '#EXT-X-SCTE35',
                        '#EXT-X-KEY', '#EXT-X-BYTERANGE', '#EXT-X-DATERANGE',
                        '#EXT-X-PROGRAM-DATE-TIME', '#EXT-X-MAP'];

  const prune = (text) => {
    if (typeof text !== 'string' || !text.includes('#EXTM3U')) return text;
    const lines = text.split(/\r?\n/);
    const out = [];
    let pending = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let isSegmentTag = false;
      for (let j = 0; j < SEGMENT_TAGS.length; j++) {
        if (line.startsWith(SEGMENT_TAGS[j])) { isSegmentTag = true; break; }
      }
      if (isSegmentTag) { pending.push(line); continue; }
      if (line.startsWith('#') || line === '') {
        if (pending.length) { for (const t of pending) out.push(t); pending = []; }
        out.push(line);
        continue;
      }
      const blob = pending.join('\n') + '\n' + line;
      if (needleRe.test(blob)) { pending = []; continue; }
      if (pending.length) { for (const t of pending) out.push(t); pending = []; }
      out.push(line);
    }
    if (pending.length) for (const t of pending) out.push(t);
    return out.join('\n');
  };

  const origFetch = window.fetch;
  window.fetch = function(input) {
    const url = typeof input === 'string'
      ? input
      : (input && typeof input.url === 'string'
          ? input.url
          : (input && typeof input.href === 'string' ? input.href : ''));
    const promise = origFetch.apply(this, arguments);
    if (!isPlaylistUrl(url)) return promise;
    return promise.then((resp) => {
      try {
        const clone = resp.clone();
        return clone.text().then((text) => {
          const pruned = prune(text);
          if (pruned === text) return resp;
          return new Response(pruned, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
        }).catch(() => resp);
      } catch (e) { return resp; }
    });
  };
  try { Object.defineProperty(window.fetch, 'name', { value: origFetch.name || 'fetch', configurable: true }); } catch (e) {}
  window.fetch.toString = () => origFetch.toString();

  const OrigXHR = window.XMLHttpRequest;
  function PatchedXHR() {
    const xhr = new OrigXHR();
    let watchedUrl = '';
    let responseOverridden = false;
    const nativeOpen = xhr.open;
    const origOpen = nativeOpen.bind(xhr);
    xhr.open = function(method, url) {
      if (responseOverridden) {
        delete xhr.responseText;
        delete xhr.response;
        responseOverridden = false;
      }
      watchedUrl = String(url || '');
      return origOpen.apply(xhr, arguments);
    };
    try { Object.defineProperty(xhr.open, 'name', { value: nativeOpen.name || 'open', configurable: true }); } catch (e) {}
    xhr.open.toString = () => nativeOpen.toString();
    xhr.addEventListener('readystatechange', function() {
      if (xhr.readyState !== 4 || !isPlaylistUrl(watchedUrl)) return;
      try {
        const text = xhr.responseText;
        const pruned = prune(text);
        if (pruned === text) return;
        responseOverridden = true;
        Object.defineProperty(xhr, 'responseText', { value: pruned, configurable: true });
        Object.defineProperty(xhr, 'response',     { value: pruned, configurable: true });
      } catch (e) {}
    });
    return xhr;
  }
  PatchedXHR.prototype = OrigXHR.prototype;
  try { Object.setPrototypeOf(PatchedXHR, OrigXHR); } catch (e) {}
  for (const key of ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']) {
    if (key in OrigXHR) {
      try {
        Object.defineProperty(PatchedXHR, key, {
          value: OrigXHR[key],
          writable: false,
          enumerable: true,
          configurable: true
        });
      } catch (e) {}
    }
  }
  try { Object.defineProperty(PatchedXHR, 'name', { value: OrigXHR.name || 'XMLHttpRequest', configurable: true }); } catch (e) {}
  PatchedXHR.toString = () => OrigXHR.toString();
  Object.defineProperty(window, 'XMLHttpRequest', { value: PatchedXHR, writable: true, configurable: true });
}

/**
 * Removes matching <Period> elements from static multi-period MPEG-DASH (.mpd)
 * manifests fetched via window.fetch or XMLHttpRequest, retiming surviving
 * periods contiguously from PT0S and updating MPD mediaPresentationDuration.
 * Leaves dynamic live manifests untouched.
 * args[0]: period match pattern — string or /regex/
 * args[1]: (optional) manifest URL pattern — string or /regex/ (defaults to /\.mpd(?:\?|$)/i)
 */
export function mpdPrune(args) {
  const needle = args && args[0];
  const urlPattern = args && args[1];
  if (!needle) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  const compile = (p) => {
    if (!p) return null;
    const regexParts = parseRegexLiteral(p);
    if (regexParts) {
      try { return new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, '')); } catch (e) { return null; }
    }
    return new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  };

  const needleRe = compile(needle);
  const urlRe = urlPattern ? compile(urlPattern) : null;
  if (!needleRe || (urlPattern && !urlRe)) return;

  const isMpdUrl = (url) => {
    const u = String(url || '');
    if (urlRe) return urlRe.test(u);
    return /\.mpd(?:\?|$)/i.test(u);
  };

  const parseIsoDuration = (str) => {
    if (typeof str !== 'string') return null;
    const m = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(str.trim());
    if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
    const total = (m[1] ? Number(m[1]) * 3600 : 0) +
                  (m[2] ? Number(m[2]) * 60 : 0) +
                  (m[3] ? Number(m[3]) : 0);
    return Number.isFinite(total) && total >= 0 ? total : null;
  };

  const formatIsoDuration = (sec) => sec === 0 ? 'PT0S' : 'PT' + sec.toFixed(3) + 'S';

  const pruneMpd = (text) => {
    if (typeof text !== 'string' || !text.includes('<MPD')) return text;
    const mpdOpenMatch = /<MPD\b[^>]*>/i.exec(text);
    if (!mpdOpenMatch || !/\btype\s*=\s*["']static["']/i.test(mpdOpenMatch[0])) return text;

    const periodRe = /<Period\b[^>]*>[\s\S]*?<\/Period>/gi;
    const matches = [];
    let match;
    while ((match = periodRe.exec(text)) !== null) {
      matches.push({ start: match.index, end: match.index + match[0].length, xml: match[0] });
    }
    if (matches.length === 0) return text;

    let removedCount = 0;
    let keptCount = 0;
    const replacements = [];
    let cursor = 0;

    for (let i = 0; i < matches.length; i++) {
      const item = matches[i];
      if (needleRe.test(item.xml)) {
        removedCount++;
        replacements.push({ start: item.start, end: item.end, xml: '' });
        continue;
      }
      const openMatch = /^<Period\b[^>]*>/i.exec(item.xml);
      if (!openMatch) return text;
      const openTag = openMatch[0];
      const durMatch = /\bduration\s*=\s*["']([^"']+)["']/i.exec(openTag);
      const dur = durMatch ? parseIsoDuration(durMatch[1]) : null;
      if (dur === null) return text;

      const startAttrValue = formatIsoDuration(cursor);
      const updatedOpenTag = /\bstart\s*=\s*["'][^"']*["']/i.test(openTag)
        ? openTag.replace(/\bstart\s*=\s*["'][^"']*["']/i, 'start="' + startAttrValue + '"')
        : openTag.slice(0, -1) + ' start="' + startAttrValue + '">';

      replacements.push({
        start: item.start,
        end: item.end,
        xml: updatedOpenTag + item.xml.slice(openTag.length)
      });
      cursor += dur;
      keptCount++;
    }

    if (removedCount === 0 || keptCount === 0) return text;

    let out = '';
    let pos = 0;
    for (let i = 0; i < replacements.length; i++) {
      const rep = replacements[i];
      out += text.slice(pos, rep.start) + rep.xml;
      pos = rep.end;
    }
    out += text.slice(pos);

    const nextTotal = formatIsoDuration(cursor);
    out = out.replace(/<MPD\b[^>]*>/i, (mpdTag) => {
      if (/\bmediaPresentationDuration\s*=\s*["'][^"']*["']/i.test(mpdTag)) {
        return mpdTag.replace(
          /\bmediaPresentationDuration\s*=\s*["'][^"']*["']/i,
          'mediaPresentationDuration="' + nextTotal + '"'
        );
      }
      return mpdTag;
    });

    return out;
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    const wrappedFetch = function(input, init) {
      const url = typeof input === 'string'
        ? input
        : (input && typeof input.url === 'string'
            ? input.url
            : (input && typeof input.href === 'string' ? input.href : ''));
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const promise = origFetch.apply(this, arguments);
      if (method !== 'GET' || !isMpdUrl(url)) return promise;
      return promise.then((resp) => {
        try {
          if (!resp || resp.ok === false || typeof resp.clone !== 'function') return resp;
          return resp.clone().text().then((text) => {
            const pruned = pruneMpd(text);
            if (pruned === text) return resp;
            let headers = resp.headers;
            if (typeof Headers === 'function' && resp.headers) {
              try {
                const clonedHeaders = new Headers(resp.headers);
                clonedHeaders.delete('content-length');
                clonedHeaders.delete('content-encoding');
                headers = clonedHeaders;
              } catch (_) {}
            }
            const next = new Response(pruned, {
              status: resp.status,
              statusText: resp.statusText,
              headers
            });
            if (resp.url) {
              try { Object.defineProperty(next, 'url', { value: resp.url, configurable: true }); } catch (_) {}
            }
            return next;
          }).catch(() => resp);
        } catch (e) { return resp; }
      });
    };
    try { Object.defineProperty(wrappedFetch, 'name', { value: origFetch.name || 'fetch', configurable: true }); } catch (e) {}
    if (typeof origFetch.length === 'number') {
      try { Object.defineProperty(wrappedFetch, 'length', { value: origFetch.length, configurable: true }); } catch (e) {}
    }
    try { wrappedFetch.toString = () => origFetch.toString(); } catch (e) {}
    window.fetch = wrappedFetch;
  }

  const OrigXHR = window.XMLHttpRequest;
  if (typeof OrigXHR === 'function') {
    function PatchedXHR() {
      const xhr = new OrigXHR();
      let watchedMethod = 'GET';
      let watchedUrl = '';
      let responseOverridden = false;
      const nativeOpen = xhr.open;
      const origOpen = nativeOpen.bind(xhr);
      xhr.open = function(method, url) {
        if (responseOverridden) {
          delete xhr.responseText;
          delete xhr.response;
          responseOverridden = false;
        }
        watchedMethod = String(method || 'GET').toUpperCase();
        watchedUrl = String(url || '');
        return origOpen.apply(xhr, arguments);
      };
      try { Object.defineProperty(xhr.open, 'name', { value: nativeOpen.name || 'open', configurable: true }); } catch (e) {}
      xhr.open.toString = () => nativeOpen.toString();
      xhr.addEventListener('readystatechange', function() {
        if (xhr.readyState !== 4 || watchedMethod !== 'GET' || !isMpdUrl(watchedUrl)) return;
        if (typeof xhr.status === 'number' && xhr.status !== 0 && (xhr.status < 200 || xhr.status >= 300)) return;
        try {
          if (!xhr.responseType || xhr.responseType === 'text') {
            const text = xhr.responseText;
            const pruned = pruneMpd(text);
            if (pruned === text) return;
            responseOverridden = true;
            Object.defineProperty(xhr, 'responseText', { value: pruned, configurable: true });
            Object.defineProperty(xhr, 'response',     { value: pruned, configurable: true });
          } else if (xhr.responseType === 'arraybuffer') {
            const buf = xhr.response;
            const isAb = buf instanceof ArrayBuffer || Object.prototype.toString.call(buf) === '[object ArrayBuffer]';
            if (!isAb || typeof TextDecoder !== 'function' || typeof TextEncoder !== 'function') return;
            const text = new TextDecoder('utf-8').decode(buf);
            const pruned = pruneMpd(text);
            if (pruned === text) return;
            const encodedBuf = new TextEncoder().encode(pruned).buffer;
            responseOverridden = true;
            Object.defineProperty(xhr, 'response', { value: encodedBuf, configurable: true });
          }
        } catch (e) {}
      });
      return xhr;
    }
    PatchedXHR.prototype = OrigXHR.prototype;
    try { Object.setPrototypeOf(PatchedXHR, OrigXHR); } catch (e) {}
    for (const key of ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']) {
      if (key in OrigXHR) {
        try {
          Object.defineProperty(PatchedXHR, key, {
            value: OrigXHR[key],
            writable: false,
            enumerable: true,
            configurable: true
          });
        } catch (e) {}
      }
    }
    try { Object.defineProperty(PatchedXHR, 'name', { value: OrigXHR.name || 'XMLHttpRequest', configurable: true }); } catch (e) {}
    PatchedXHR.toString = () => OrigXHR.toString();
    Object.defineProperty(window, 'XMLHttpRequest', { value: PatchedXHR, writable: true, configurable: true });
  }
}

/**
 * Synchronizes Pluto TV VOD v3/session.json responses after ad periods are pruned
 * from the static DASH manifest. Clears adBreaks, removes creative and trailing
 * promo/bumper clips, and re-chains surviving content clips contiguously from
 * streamStartTime. Leaves Live TV (streamType === 'channel') untouched.
 */
export function plutoVodSession() {
  if (typeof Response !== 'function' || !Response.prototype || typeof Response.prototype.json !== 'function') {
    return;
  }

  const cleanSession = (result) => {
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      !result.streamInfo ||
      result.streamInfo.streamType !== 'episode' ||
      !Array.isArray(result.adBreaks)
    ) {
      return result;
    }

    try {
      result.adBreaks = [];
      if (Array.isArray(result.clips) && result.clips.length > 0) {
        const primary = result.clips.find(c => c && c.type === 'clip');
        const primaryClipId = primary && primary.clipID ? primary.clipID : null;
        const filtered = result.clips.filter(clip => {
          if (!clip || typeof clip !== 'object') return false;
          if (clip.type === 'creative') return false;
          if (
            primaryClipId &&
            clip.clipID &&
            clip.clipID !== primaryClipId &&
            /(?:promo|bumper)/i.test(String(clip.name || ''))
          ) {
            return false;
          }
          return true;
        });
        if (filtered.length > 0) {
          result.clips = filtered;
          const baseMs = typeof result.streamStartTime === 'string' ? Date.parse(result.streamStartTime) : NaN;
          if (Number.isFinite(baseMs)) {
            let cursor = baseMs;
            for (let i = 0; i < result.clips.length; i++) {
              const clip = result.clips[i];
              const origStart = Date.parse(clip.startTime);
              const origEnd = Date.parse(clip.endTime);
              if (Number.isFinite(origStart) && Number.isFinite(origEnd) && origEnd >= origStart) {
                const dur = origEnd - origStart;
                clip.startTime = new Date(cursor).toISOString();
                clip.endTime = new Date(cursor + dur).toISOString();
                cursor += dur;
              }
            }
          }
        }
      }
    } catch (_) {}

    return result;
  };

  const origResponseJson = Response.prototype.json;
  const wrappedJson = function() {
    const result = origResponseJson.apply(this, arguments);
    return result && typeof result.then === 'function'
      ? result.then(cleanSession)
      : cleanSession(result);
  };
  try { Object.defineProperty(wrappedJson, 'name', { value: origResponseJson.name || 'json', configurable: true }); } catch (e) {}
  if (typeof origResponseJson.length === 'number') {
    try { Object.defineProperty(wrappedJson, 'length', { value: origResponseJson.length, configurable: true }); } catch (e) {}
  }
  try { wrappedJson.toString = () => origResponseJson.toString(); } catch (e) {}
  try {
    Object.defineProperty(Response.prototype, 'json', {
      value: wrappedJson,
      writable: true,
      configurable: true
    });
  } catch (_) {
    try { Response.prototype.json = wrappedJson; } catch (__) {}
  }
}


/**
 * Disables VOD SSAI ad insertion and pause ads on Sling TV /stream/auth JSON
 * responses by rewriting ssai_manifest to match ad-free VOD responses
 * (dai_vod_enable=false, removing supports_slot_template), clearing
 * ad_manifest, and disabling qvt.playback_info.dai_vod_enable / ad_info.
 * Leaves Live TV and DVR streams untouched.
 */
export function slingVodSsai() {
  const HOST_RE = /^(?:[a-z0-9-]+\.)*(?:movetv\.com|dishtech\.org)$/i;
  const VOD_PATH_RE = /^\/manifest\/vod\//i;
  const VOD_TYPE_RE = /^(?:svod|tvod|vod)$/i;

  const cleanStreamAuth = (result) => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    if (typeof result.ssai_manifest !== 'string') return result;

    try {
      const url = new URL(result.ssai_manifest);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return result;
      if (!HOST_RE.test(url.hostname)) return result;
      if (!VOD_PATH_RE.test(url.pathname)) return result;

      const qvt = result.qvt && typeof result.qvt === 'object' && !Array.isArray(result.qvt)
        ? result.qvt
        : null;
      const playbackInfo = qvt && qvt.playback_info && typeof qvt.playback_info === 'object' && !Array.isArray(qvt.playback_info)
        ? qvt.playback_info
        : null;
      if (playbackInfo && typeof playbackInfo.content_type === 'string' && !VOD_TYPE_RE.test(playbackInfo.content_type)) {
        return result;
      }

      url.searchParams.delete('supports_slot_template');
      url.searchParams.set('dai_vod_enable', 'false');
      result.ssai_manifest = url.toString();

      if (Object.prototype.hasOwnProperty.call(result, 'ad_manifest')) {
        result.ad_manifest = null;
      }
      if (playbackInfo) {
        playbackInfo.dai_vod_enable = false;
        delete playbackInfo.ad_info;
      }
    } catch (_) {}

    return result;
  };

  const origParse = JSON.parse;
  JSON.parse = function(text, reviver) {
    return cleanStreamAuth(origParse.call(this, text, reviver));
  };
  try { Object.defineProperty(JSON.parse, 'name', { value: origParse.name || 'parse', configurable: true }); } catch (e) {}
  JSON.parse.toString = () => origParse.toString();

  if (typeof Response === 'function' && Response.prototype && typeof Response.prototype.json === 'function') {
    const origResponseJson = Response.prototype.json;
    const wrappedJson = function() {
      const result = origResponseJson.apply(this, arguments);
      return result && typeof result.then === 'function'
        ? result.then(cleanStreamAuth)
        : cleanStreamAuth(result);
    };
    try { Object.defineProperty(wrappedJson, 'name', { value: origResponseJson.name || 'json', configurable: true }); } catch (e) {}
    if (typeof origResponseJson.length === 'number') {
      try { Object.defineProperty(wrappedJson, 'length', { value: origResponseJson.length, configurable: true }); } catch (e) {}
    }
    try { wrappedJson.toString = () => origResponseJson.toString(); } catch (e) {}
    try {
      Object.defineProperty(Response.prototype, 'json', {
        value: wrappedJson,
        writable: true,
        configurable: true
      });
    } catch (_) {
      try { Response.prototype.json = wrappedJson; } catch (__) {}
    }
  }
}


/**
 * Provides a minimal Google IMA SDK stub when ima3.js is blocked so players
 * like videojs-ima initialize cleanly, receive an AdsManager, and immediately
 * exit preroll via AD_ERROR without throwing ReferenceError: google is not
 * defined or hanging videojs-contrib-ads.
 */
export function googleIma() {
  const google = (window.google && typeof window.google === 'object')
    ? window.google
    : (window.google = {});
  if (google.ima && typeof google.ima.AdsLoader === 'function') return;

  const noop = () => {};

  class ImaSdkSettings {
    setLocale() {}
    setVpaidMode() {}
    setDisableFlashAds() {}
    setDisableCustomPlaybackForIOS10Plus() {}
    setPpid() {}
    setFeatureFlags() {}
    setNumRedirects() {}
    setPlayerType() {}
    setPlayerVersion() {}
    setAutoPlayAdBreaks() {}
    setCompanionBackfill() {}
    setCookiesEnabled() {}
    setSessionId() {}
    getLocale() { return 'en'; }
    getVpaidMode() { return ImaSdkSettings.VpaidMode.ENABLED; }
    getCompanionBackfill() { return ImaSdkSettings.CompanionBackfillMode.ALWAYS; }
    isCookiesEnabled() { return false; }
  }
  ImaSdkSettings.VpaidMode = { DISABLED: 0, ENABLED: 1, INSECURE: 2 };
  ImaSdkSettings.CompanionBackfillMode = { ALWAYS: 'always', ON_MASTER_AD: 'on_master_ad' };

  const settings = new ImaSdkSettings();
  const ViewMode = { NORMAL: 'normal', FULLSCREEN: 'fullscreen' };

  class AdError {
    constructor(type, code, vastCode, message) {
      this._type = type;
      this._code = code;
      this._vastCode = vastCode;
      this._message = message;
    }
    getType() { return this._type; }
    getErrorCode() { return this._code; }
    getVastErrorCode() { return this._vastCode; }
    getMessage() { return this._message; }
    toString() { return `AdError ${this._code}: ${this._message}`; }
  }

  class AdErrorEvent {
    constructor(error, userRequestContext) {
      this._error = error;
      this._userRequestContext = userRequestContext;
    }
    getError() { return this._error; }
    getUserRequestContext() { return this._userRequestContext; }
  }
  AdErrorEvent.Type = { AD_ERROR: 'adError' };

  const AdEvent = {
    Type: {
      LOADED: 'loaded',
      STARTED: 'start',
      COMPLETE: 'complete',
      ALL_ADS_COMPLETED: 'allAdsCompleted',
      CONTENT_PAUSE_REQUESTED: 'contentPauseRequested',
      CONTENT_RESUME_REQUESTED: 'contentResumeRequested',
      SKIPPED: 'skip',
      AD_BREAK_READY: 'adBreakReady',
      CLICK: 'click',
      FIRST_QUARTILE: 'firstQuartile',
      MIDPOINT: 'midpoint',
      THIRD_QUARTILE: 'thirdQuartile',
      PAUSED: 'pause',
      RESUMED: 'resume',
      USER_CLOSE: 'userClose',
      VOLUME_CHANGED: 'volumeChange',
      VOLUME_MUTED: 'mute',
      AD_BUFFERING: 'adBuffering',
      AD_PROGRESS: 'adProgress',
      DURATION_CHANGE: 'durationChange',
      IMPRESSION: 'impression',
      LINEAR_CHANGED: 'linearChanged',
      LOG: 'log',
      SKIPPABLE_STATE_CHANGED: 'skippableStateChanged'
    }
  };

  class AdDisplayContainer {
    initialize() {}
    destroy() {}
  }

  class AdsRequest {}
  class AdsRenderingSettings {}

  const dispatch = (listeners, type, evt) => {
    const set = listeners.get(type);
    if (!set) return false;
    let called = false;
    for (const fn of Array.from(set)) {
      if (typeof fn !== 'function') continue;
      called = true;
      try { fn(evt); } catch (_) {}
    }
    return called;
  };

  const addListener = (listeners, type, fn) => {
    if (typeof fn !== 'function') return;
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
  };

  const removeListener = (listeners, type, fn) => {
    const set = listeners.get(type);
    if (set) set.delete(fn);
  };

  class AdsManager {
    constructor() {
      this._listeners = new Map();
      this._volume = 1;
    }
    addEventListener(type, fn) { addListener(this._listeners, type, fn); }
    removeEventListener(type, fn) { removeListener(this._listeners, type, fn); }
    init() {}
    stop() {}
    pause() {}
    resume() {}
    skip() {}
    discardAdBreak() {}
    collapse() {}
    resize() {}
    destroy() {}
    updateAdsRenderingSettings() {}
    setVolume(v) { this._volume = v; }
    getVolume() { return this._volume; }
    getRemainingTime() { return 0; }
    getCuePoints() { return []; }
    isCustomClickTrackingUsed() { return false; }
    isCustomPlaybackUsed() { return false; }
    start() {
      const evt = new AdErrorEvent(
        new AdError('adPlayError', 1009, 1009, 'Ad playback skipped'),
        {}
      );
      dispatch(this._listeners, AdErrorEvent.Type.AD_ERROR, evt);
    }
  }

  class AdsManagerLoadedEvent {
    constructor(adsManager, userRequestContext) {
      this._adsManager = adsManager;
      this._userRequestContext = userRequestContext;
    }
    getAdsManager() { return this._adsManager; }
    getUserRequestContext() { return this._userRequestContext; }
  }
  AdsManagerLoadedEvent.Type = { ADS_MANAGER_LOADED: 'adsManagerLoaded' };

  class AdsLoader {
    constructor() {
      this._listeners = new Map();
    }
    getSettings() { return settings; }
    addEventListener(type, fn) { addListener(this._listeners, type, fn); }
    removeEventListener(type, fn) { removeListener(this._listeners, type, fn); }
    contentComplete() {}
    destroy() {}
    requestAds(_adsRequest, userRequestContext) {
      const ctx = userRequestContext || {};
      Promise.resolve().then(() => {
        const loaded = new AdsManagerLoadedEvent(new AdsManager(), ctx);
        const handled = dispatch(
          this._listeners,
          AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED,
          loaded
        );
        if (!handled) {
          const errEvt = new AdErrorEvent(
            new AdError('adLoadError', 1009, 1009, 'Ad playback skipped'),
            ctx
          );
          dispatch(this._listeners, AdErrorEvent.Type.AD_ERROR, errEvt);
        }
      });
    }
  }

  noop();
  google.ima = {
    VERSION: '3.600.0',
    settings,
    ImaSdkSettings,
    AdDisplayContainer,
    AdsLoader,
    AdsRequest,
    AdsRenderingSettings,
    AdsManager,
    AdsManagerLoadedEvent,
    AdErrorEvent,
    AdError,
    AdEvent,
    ViewMode
  };
}


/**
 * Unwraps GumGum SSAI HLS segment URLs (`ssai.gumgum.com/...?gg.content=...`)
 * back to their underlying content segment URLs and removes only the wrapper
 * `#EXT-X-DISCONTINUITY` and `#EXT-X-KEY:METHOD=NONE` lines bordering those
 * unwrapped blocks. Leaves unrelated discontinuities and real keys untouched.
 */
export function gumgumHlsUnwrap() {
  const PLAYLIST_URL_RE = /\/api\/cine-media\/playlist\b|\.m3u8(?:\?|$)/i;
  const GUMGUM_HOST_RE = /^(?:[a-z0-9-]+\.)*gumgum\.com$/i;
  const KEY_NONE_RE = /^#EXT-X-KEY:METHOD=NONE\b/i;

  const isPlaylistUrl = (url) => PLAYLIST_URL_RE.test(String(url || ''));

  const isSkippableTagBeforeUri = (trimmed) =>
    trimmed === '' ||
    trimmed.startsWith('#EXTINF:') ||
    KEY_NONE_RE.test(trimmed) ||
    trimmed.startsWith('#EXT-X-BYTERANGE:') ||
    trimmed.startsWith('#EXT-X-PROGRAM-DATE-TIME:');

  const extractContentUrl = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      if (!GUMGUM_HOST_RE.test(parsed.hostname)) return null;
      const target = parsed.searchParams.get('gg.content');
      if (!target || /[\r\n]/.test(target)) return null;
      const targetUrl = new URL(target);
      if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') return null;
      if (GUMGUM_HOST_RE.test(targetUrl.hostname)) return null;
      return targetUrl.toString();
    } catch (_) {
      return null;
    }
  };

  const unwrapPlaylist = (text) => {
    if (
      typeof text !== 'string' ||
      !text.includes('#EXTM3U') ||
      !text.includes('gumgum.com/') ||
      !text.includes('gg.content=')
    ) {
      return text;
    }

    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const rawLines = text.split(/\r?\n/);
    const hasRealKey = rawLines.some(
      (line) => line.trim().startsWith('#EXT-X-KEY:') && !KEY_NONE_RE.test(line.trim())
    );

    const unwrappedLines = new Array(rawLines.length);
    const wasUnwrapped = new Array(rawLines.length).fill(false);
    let unwrappedCount = 0;

    for (let i = 0; i < rawLines.length; i++) {
      const replacement = extractContentUrl(rawLines[i]);
      if (replacement) {
        unwrappedLines[i] = replacement;
        wasUnwrapped[i] = true;
        unwrappedCount++;
      } else {
        unwrappedLines[i] = rawLines[i];
      }
    }

    if (unwrappedCount === 0) return text;

    const nextUriUnwrapped = (startIdx) => {
      for (let j = startIdx + 1; j < rawLines.length; j++) {
        const trimmed = rawLines[j].trim();
        if (isSkippableTagBeforeUri(trimmed)) continue;
        if (trimmed.startsWith('#')) return false;
        return wasUnwrapped[j];
      }
      return false;
    };

    const prevUriUnwrapped = (startIdx) => {
      for (let j = startIdx - 1; j >= 0; j--) {
        const trimmed = rawLines[j].trim();
        if (trimmed === '') continue;
        if (trimmed.startsWith('#')) return false;
        return wasUnwrapped[j];
      }
      return false;
    };

    const out = [];
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = rawLines[i].trim();
      if (trimmed === '#EXT-X-DISCONTINUITY' && (nextUriUnwrapped(i) || prevUriUnwrapped(i))) {
        continue;
      }
      if (!hasRealKey && KEY_NONE_RE.test(trimmed) && nextUriUnwrapped(i)) {
        continue;
      }
      out.push(unwrappedLines[i]);
    }
    return out.join(eol);
  };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function(input) {
      const url = typeof input === 'string'
        ? input
        : (input && typeof input.url === 'string'
            ? input.url
            : (input && typeof input.href === 'string' ? input.href : ''));
      const promise = origFetch.apply(this, arguments);
      if (!isPlaylistUrl(url)) return promise;
      return promise.then((resp) => {
        try {
          const clone = resp.clone();
          return clone.text().then((text) => {
            const nextText = unwrapPlaylist(text);
            if (nextText === text) return resp;
            const next = new Response(nextText, {
              status: resp.status,
              statusText: resp.statusText,
              headers: resp.headers
            });
            if (resp.url) {
              try { Object.defineProperty(next, 'url', { value: resp.url, configurable: true }); } catch (_) {}
            }
            return next;
          }).catch(() => resp);
        } catch (e) { return resp; }
      });
    };
    try { Object.defineProperty(window.fetch, 'name', { value: origFetch.name || 'fetch', configurable: true }); } catch (e) {}
    window.fetch.toString = () => origFetch.toString();
  }

  const OrigXHR = window.XMLHttpRequest;
  if (typeof OrigXHR === 'function') {
    function PatchedXHR() {
      const xhr = new OrigXHR();
      let watchedUrl = '';
      let responseOverridden = false;
      const nativeOpen = xhr.open;
      const origOpen = nativeOpen.bind(xhr);
      xhr.open = function(method, url) {
        if (responseOverridden) {
          delete xhr.responseText;
          delete xhr.response;
          responseOverridden = false;
        }
        watchedUrl = String(url || '');
        return origOpen.apply(xhr, arguments);
      };
      try { Object.defineProperty(xhr.open, 'name', { value: nativeOpen.name || 'open', configurable: true }); } catch (e) {}
      xhr.open.toString = () => nativeOpen.toString();
      xhr.addEventListener('readystatechange', function() {
        if (xhr.readyState !== 4 || !isPlaylistUrl(watchedUrl)) return;
        if (xhr.responseType && xhr.responseType !== 'text') return;
        try {
          const text = xhr.responseText;
          const nextText = unwrapPlaylist(text);
          if (nextText === text) return;
          responseOverridden = true;
          Object.defineProperty(xhr, 'responseText', { value: nextText, configurable: true });
          Object.defineProperty(xhr, 'response',     { value: nextText, configurable: true });
        } catch (e) {}
      });
      return xhr;
    }
    PatchedXHR.prototype = OrigXHR.prototype;
    try { Object.setPrototypeOf(PatchedXHR, OrigXHR); } catch (e) {}
    for (const key of ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']) {
      if (key in OrigXHR) {
        try {
          Object.defineProperty(PatchedXHR, key, {
            value: OrigXHR[key],
            writable: false,
            enumerable: true,
            configurable: true
          });
        } catch (e) {}
      }
    }
    try { Object.defineProperty(PatchedXHR, 'name', { value: OrigXHR.name || 'XMLHttpRequest', configurable: true }); } catch (e) {}
    PatchedXHR.toString = () => OrigXHR.toString();
    Object.defineProperty(window, 'XMLHttpRequest', { value: PatchedXHR, writable: true, configurable: true });
  }
}


/**
 * Signals videojs-contrib-ads to skip preroll/postroll waits immediately
 * (and zeros prerollTimeout/postrollTimeout) when ad schedules are blocked,
 * without touching players that do not have contrib-ads initialized.
 */
export function videojsNoAds() {
  if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return;

  const hookedPlayers = new WeakSet();

  const getPlayer = (target) => {
    if (!target || typeof target !== 'object') return null;
    try {
      if (target.player && typeof target.player === 'object') return target.player;
    } catch (e) {}
    try {
      if (typeof target.closest === 'function') {
        const host = target.closest('video-js, .video-js');
        if (host && host.player && typeof host.player === 'object') return host.player;
      }
    } catch (e) {}
    return null;
  };

  const skipContribAds = (player) => {
    if (!player || typeof player !== 'object') return;
    let ads;
    try { ads = player.ads; } catch (e) { return; }
    if (!ads || typeof ads !== 'object') return;

    try {
      if (ads.settings && typeof ads.settings === 'object') {
        ads.settings.prerollTimeout = 0;
        ads.settings.postrollTimeout = 0;
      }
    } catch (e) {}

    let inBreak = false;
    let resuming = false;
    try { inBreak = typeof ads.inAdBreak === 'function' && !!ads.inAdBreak(); } catch (e) {}
    try { resuming = typeof ads.isContentResuming === 'function' && !!ads.isContentResuming(); } catch (e) {}

    if (!inBreak && !resuming && typeof player.trigger === 'function') {
      try {
        if (!ads.nopreroll_) player.trigger('nopreroll');
      } catch (e) {}
      try {
        if (!ads.nopostroll_) player.trigger('nopostroll');
      } catch (e) {}
    }

    if (!hookedPlayers.has(player) && typeof player.on === 'function') {
      hookedPlayers.add(player);
      try {
        player.on('contentchanged', () => {
          skipContribAds(player);
          Promise.resolve().then(() => skipContribAds(player));
        });
      } catch (e) {}
    }
  };

  const onMediaEvent = (event) => {
    const player = getPlayer(event && event.target);
    if (player) skipContribAds(player);
  };

  document.addEventListener('loadstart', onMediaEvent, true);
  document.addEventListener('play', onMediaEvent, true);
  document.addEventListener('ended', onMediaEvent, true);
}

/**
 * Promotes Warner Bros Discovery (WBD) Bolt playbackInfo.fallback (clean
 * single-video DASH manifest and empty ssaiInfo breaks) over SSAI-stitched
 * manifests on both VOD and Live TV while preserving result.fallback (Bolt's
 * H(e, t) reads e.fallback.ssaiInfo without optional chaining) and DRM/CDN
 * metadata.
 */
export function wbdBoltSsai() {
  const promoteFallback = (result) => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const manifest = result.manifest;
    const fb = result.fallback;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return result;
    if (!fb || typeof fb !== 'object' || Array.isArray(fb)) return result;
    const fbManifest = fb.manifest;
    if (!fbManifest || typeof fbManifest !== 'object' || Array.isArray(fbManifest)) return result;
    if (manifest.type !== 'ssai' || fbManifest.type !== 'single-video') return result;
    if (typeof fbManifest.url !== 'string' || !/^https?:\/\//i.test(fbManifest.url)) return result;

    try {
      result.manifest = fbManifest;
      if (fb.ssaiInfo && typeof fb.ssaiInfo === 'object' && !Array.isArray(fb.ssaiInfo)) {
        result.ssaiInfo = fb.ssaiInfo;
      }
      if (Array.isArray(fb.videos)) result.videos = fb.videos;
      if (fb.cdn && typeof fb.cdn === 'object' && !Array.isArray(fb.cdn)) result.cdn = fb.cdn;
      if (fb.drm && typeof fb.drm === 'object' && !Array.isArray(fb.drm)) result.drm = fb.drm;
      if (Array.isArray(fb.capabilities)) result.capabilities = fb.capabilities;
      if (Object.prototype.hasOwnProperty.call(fb, 'playlistId')) result.playlistId = fb.playlistId;
    } catch (_) {}

    return result;
  };

  const origParse = JSON.parse;
  JSON.parse = function(text, reviver) {
    return promoteFallback(origParse.call(this, text, reviver));
  };
  try { Object.defineProperty(JSON.parse, 'name', { value: origParse.name || 'parse', configurable: true }); } catch (e) {}
  JSON.parse.toString = () => origParse.toString();

  if (typeof Response === 'function' && Response.prototype && typeof Response.prototype.json === 'function') {
    const origResponseJson = Response.prototype.json;
    const wrappedJson = function() {
      const result = origResponseJson.apply(this, arguments);
      return result && typeof result.then === 'function'
        ? result.then(promoteFallback)
        : promoteFallback(result);
    };
    try { Object.defineProperty(wrappedJson, 'name', { value: origResponseJson.name || 'json', configurable: true }); } catch (e) {}
    if (typeof origResponseJson.length === 'number') {
      try { Object.defineProperty(wrappedJson, 'length', { value: origResponseJson.length, configurable: true }); } catch (e) {}
    }
    try { wrappedJson.toString = () => origResponseJson.toString(); } catch (e) {}
    try {
      Object.defineProperty(Response.prototype, 'json', {
        value: wrappedJson,
        writable: true,
        configurable: true
      });
    } catch (_) {
      try { Response.prototype.json = wrappedJson; } catch (__) {}
    }
  }
}

/**
 * Disables ChatGPT's first-party Bazaar ad Statsig feature gates and runtime
 * layer flags inside client-bootstrap statsig-columns-v1 and standard Statsig
 * JSON payloads before reviver decoding, without touching SSE ad visibility,
 * suppress_ads (hBSo tamper check), or non-ad gates.
 */
export function chatgptNoAds() {
  const DISABLED_GATES = new Set([
    '1357702419',
    '665873859',
    '912212197',
    '1250100759',
    '1968468115'
  ]);
  const AD_LAYER_ID = '1402002035';
  const AD_LAYER_FLAGS = [
    'enabled',
    'conversation_ads_hydration_enabled',
    'enable_image_gen_render_while_streaming'
  ];
  const TARGET_NEEDLES = [
    '1357702419',
    '665873859',
    '912212197',
    '1250100759',
    '1968468115',
    '1402002035'
  ];

  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  const patchLayerValue = (val) => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
    let mutated = false;
    for (let i = 0; i < AD_LAYER_FLAGS.length; i++) {
      const flag = AD_LAYER_FLAGS[i];
      if (hasOwn(val, flag) && val[flag] !== false) {
        val[flag] = false;
        mutated = true;
      }
    }
    return mutated;
  };

  const patchColumnsV1 = (arr) => {
    if (!Array.isArray(arr) || arr.length < 5 || arr[0] !== 'statsig-columns-v1') return false;
    let mutated = false;

    const gateTables = arr[2];
    if (Array.isArray(gateTables)) {
      for (let t = 0; t < gateTables.length; t++) {
        const table = gateTables[t];
        if (!Array.isArray(table) || table.length < 4) continue;
        const cols = table[1];
        const names = table[2];
        if (!Array.isArray(cols) || !Array.isArray(names)) continue;
        const valIdx = cols.indexOf('value');
        if (valIdx === -1) continue;
        const valCol = table[3 + valIdx];
        if (!Array.isArray(valCol)) continue;
        for (let i = 0; i < names.length; i++) {
          if (DISABLED_GATES.has(names[i]) && i < valCol.length && valCol[i] !== false) {
            valCol[i] = false;
            mutated = true;
          }
        }
      }
    }

    const layerTables = arr[4];
    if (Array.isArray(layerTables)) {
      for (let t = 0; t < layerTables.length; t++) {
        const table = layerTables[t];
        if (!Array.isArray(table) || table.length < 4) continue;
        const cols = table[1];
        const names = table[2];
        if (!Array.isArray(cols) || !Array.isArray(names)) continue;
        const valIdx = cols.indexOf('value');
        if (valIdx === -1) continue;
        const valCol = table[3 + valIdx];
        if (!Array.isArray(valCol)) continue;
        const idx = names.indexOf(AD_LAYER_ID);
        if (idx !== -1 && idx < valCol.length && patchLayerValue(valCol[idx])) {
          mutated = true;
        }
      }
    }

    return mutated;
  };

  const patchStatsigObject = (obj, origParse) => {
    if (!obj || typeof obj !== 'object') return false;
    if (Array.isArray(obj)) return patchColumnsV1(obj);
    let mutated = false;

    if (hasOwn(obj, 'statsigPayload')) {
      if (typeof obj.statsigPayload === 'string' && obj.statsigPayload.length > 0) {
        try {
          const inner = origParse.call(JSON, obj.statsigPayload);
          if (patchStatsigObject(inner, origParse)) {
            obj.statsigPayload = JSON.stringify(inner);
            mutated = true;
          }
        } catch (_) {}
      } else if (obj.statsigPayload && typeof obj.statsigPayload === 'object') {
        if (patchStatsigObject(obj.statsigPayload, origParse)) {
          mutated = true;
        }
      }
    }

    if (hasOwn(obj, 'feature_gates') && obj.feature_gates && typeof obj.feature_gates === 'object') {
      for (const gateId of DISABLED_GATES) {
        if (hasOwn(obj.feature_gates, gateId)) {
          const gate = obj.feature_gates[gateId];
          if (gate && typeof gate === 'object' && hasOwn(gate, 'value') && gate.value !== false) {
            gate.value = false;
            mutated = true;
          }
        }
      }
    }

    if (hasOwn(obj, 'layer_configs') && obj.layer_configs && typeof obj.layer_configs === 'object' &&
        hasOwn(obj.layer_configs, AD_LAYER_ID)) {
      const layer = obj.layer_configs[AD_LAYER_ID];
      if (layer && typeof layer === 'object' && hasOwn(layer, 'value') && patchLayerValue(layer.value)) {
        mutated = true;
      }
    }

    return mutated;
  };

  const origParse = JSON.parse;
  const hasTargetNeedle = (str) => {
    for (let i = 0; i < TARGET_NEEDLES.length; i++) {
      if (str.includes(TARGET_NEEDLES[i])) return true;
    }
    return false;
  };

  JSON.parse = function(text, reviver) {
    if (typeof text === 'string') {
      const isColumnsV1 = text.length > 24 && /^\s*\[\s*"statsig-columns-v1"/.test(text.slice(0, 64));
      const isRevivedStatsig = typeof reviver === 'function' &&
        (text.includes('"feature_gates"') || text.includes('"layer_configs"') || text.includes('"statsigPayload"')) &&
        hasTargetNeedle(text);
      if (isColumnsV1 || isRevivedStatsig) {
        try {
          const pre = origParse.call(JSON, text);
          if (patchStatsigObject(pre, origParse)) {
            if (typeof reviver === 'function') {
              return origParse.call(this, JSON.stringify(pre), reviver);
            }
            return pre;
          }
        } catch (_) {}
      }
    }
    const parsed = origParse.call(this, text, reviver);
    try { patchStatsigObject(parsed, origParse); } catch (_) {}
    return parsed;
  };
  try { Object.defineProperty(JSON.parse, 'name', { value: origParse.name || 'parse', configurable: true }); } catch (e) {}
  JSON.parse.toString = () => origParse.toString();

  if (typeof Response === 'function' && Response.prototype && typeof Response.prototype.json === 'function') {
    const origResponseJson = Response.prototype.json;
    const wrappedJson = function() {
      const result = origResponseJson.apply(this, arguments);
      const patch = (val) => {
        try { patchStatsigObject(val, origParse); } catch (_) {}
        return val;
      };
      return result && typeof result.then === 'function'
        ? result.then(patch)
        : patch(result);
    };
    try { Object.defineProperty(wrappedJson, 'name', { value: origResponseJson.name || 'json', configurable: true }); } catch (e) {}
    if (typeof origResponseJson.length === 'number') {
      try { Object.defineProperty(wrappedJson, 'length', { value: origResponseJson.length, configurable: true }); } catch (e) {}
    }
    try { wrappedJson.toString = () => origResponseJson.toString(); } catch (e) {}
    try {
      Object.defineProperty(Response.prototype, 'json', {
        value: wrappedJson,
        writable: true,
        configurable: true
      });
    } catch (_) {
      try { Response.prototype.json = wrappedJson; } catch (__) {}
    }
  }
}

/**
 * Sets a cookie like setCookie, then reloads the page once if the cookie
 * wasn't already at the desired value. Used to push consent walls into
 * their dismissed state on first visit.
 * args[0]: cookie name
 * args[1]: value (allowed token or numeric — same safelist as setCookie)
 * args[2]: (optional) path, defaults to '/'
 */
export function setCookieReload(args) {
  const name = args[0];
  const value = args[1];
  const path = args[2] || '/';
  if (!name || value === undefined) return;

  const ALLOWED = new Set([
    'true', 'True', 'false', 'False',
    'yes', 'Yes', 'no', 'No',
    'ok', 'OK', 'accept', 'accepted', 'reject', 'rejected',
    'allow', 'deny',
    'on', 'off',
    '0', '1',
    '', 'null', 'undefined'
  ]);
  if (!ALLOWED.has(value) && !/^-?\d+$/.test(value)) return;

  let already = false;
  try {
    const enc = encodeURIComponent(name) + '=';
    const found = (document.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(enc));
    if (found && decodeURIComponent(found.slice(enc.length)) === value) already = true;
  } catch (e) {}

  try {
    document.cookie = encodeURIComponent(name) + '=' + encodeURIComponent(value) + '; path=' + path;
  } catch (e) { return; }

  if (!already) {
    try { window.location.reload(); } catch (e) {}
  }
}


/**
 * Removes cookies whose name matches a pattern, on this page and any
 * subsequent re-additions (polled). Expires the cookie on the page's
 * host plus each parent domain and root path to maximize removal.
 * args[0]: cookie name needle — string or /regex/
 */
export function cookieRemover(args) {
  const pattern = args[0];
  if (!pattern) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (name) => re ? re.test(name) : name === pattern || name.includes(pattern);

  const buildDomains = () => {
    const host = location.hostname;
    if (!host) return [''];
    const parts = host.split('.');
    const domains = [''];
    for (let i = 0; i < parts.length - 1; i++) {
      domains.push(parts.slice(i).join('.'));
      domains.push('.' + parts.slice(i).join('.'));
    }
    return domains;
  };

  const expire = () => {
    let raw;
    try { raw = document.cookie; } catch (e) { return; }
    if (!raw) return;
    const domains = buildDomains();
    const paths = ['/', location.pathname || '/'];
    raw.split(';').forEach((c) => {
      const eq = c.indexOf('=');
      const name = (eq > -1 ? c.slice(0, eq) : c).trim();
      if (!name || !matches(name)) return;
      for (let p = 0; p < paths.length; p++) {
        for (let d = 0; d < domains.length; d++) {
          let s = encodeURIComponent(name) + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=' + paths[p];
          if (domains[d]) s += '; domain=' + domains[d];
          try { document.cookie = s; } catch (e) {}
        }
      }
    });
  };

  expire();
  try { setInterval(expire, 1000); } catch (e) {}
}


/**
 * Spoofs getComputedStyle/getBoundingClientRect for matching elements,
 * making blocked ad slots appear visible to anti-adblock detectors.
 * args[0]: CSS selector (or '*')
 * args[1]: property name — CSS prop ('display'), or a synthetic key
 *          ('width', 'height', 'top', 'left', 'right', 'bottom', 'x', 'y')
 *          for getBoundingClientRect
 * args[2]: value to report
 */
export function spoofCss(args) {
  const selector = args[0];
  const prop = args[1];
  const value = args[2];
  if (!selector || !prop || value === undefined) return;

  const isMatch = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (selector === '*') return true;
    try { return el.matches(selector); } catch (e) { return false; }
  };

  const cssProps = new Set([
    'display', 'visibility', 'opacity', 'position',
    'pointer-events', 'z-index', 'overflow', 'clip-path'
  ]);
  const rectProps = new Set(['width', 'height', 'top', 'left', 'right', 'bottom', 'x', 'y']);

  if (cssProps.has(prop)) {
    const camelProp = prop.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const origGCS = window.getComputedStyle;
    window.getComputedStyle = function(el, pseudo) {
      const cs = origGCS.call(this, el, pseudo);
      if (!isMatch(el)) return cs;
      return new Proxy(cs, {
        get(t, k) {
          if (k === 'getPropertyValue') {
            return function(name) {
              if (typeof name === 'string' && name.toLowerCase() === prop) return value;
              return t.getPropertyValue(name);
            };
          }
          if (k === prop || k === camelProp) return value;
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        }
      });
    };
    try { Object.defineProperty(window.getComputedStyle, 'name', { value: origGCS.name || 'getComputedStyle', configurable: true }); } catch (e) {}
    window.getComputedStyle.toString = () => origGCS.toString();
  }

  if (rectProps.has(prop)) {
    const numeric = Number(value) || 0;
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function() {
      const r = origRect.apply(this, arguments);
      if (!isMatch(this)) return r;
      const o = {
        x: r.x, y: r.y, top: r.top, left: r.left,
        right: r.right, bottom: r.bottom,
        width: r.width, height: r.height
      };
      o[prop] = numeric;
      return o;
    };
    try { Object.defineProperty(Element.prototype.getBoundingClientRect, 'name', { value: origRect.name || 'getBoundingClientRect', configurable: true }); } catch (e) {}
    Element.prototype.getBoundingClientRect.toString = () => origRect.toString();
  }
}


/**
 * Blocks eval() calls whose code string matches a pattern.
 * Returns undefined for blocked calls.
 * args[0]: string or /regex/ pattern to match against eval input
 */
export function noEvalIf(args) {
  const pattern = args[0];
  if (!pattern) return;

  const parseRegexLiteral = (p) => {
    if (typeof p !== 'string' || p.length < 2 || p[0] !== '/') return null;
    let esc = false;
    let inClass = false;
    let unclosedBracket = false;
    let closeIdx = -1;
    for (let i = 1; i < p.length; i++) {
      const ch = p[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[' && !unclosedBracket) {
        let e2 = false;
        let hasClose = false;
        for (let j = i + 1; j < p.length; j++) {
          if (e2) { e2 = false; continue; }
          if (p[j] === '\\') { e2 = true; continue; }
          if (p[j] === ']') { hasClose = true; break; }
        }
        if (hasClose) { inClass = true; continue; }
        unclosedBracket = true;
      }
      if (ch === '/') { closeIdx = i; break; }
    }
    if (closeIdx <= 1 || closeIdx !== p.lastIndexOf('/')) return null;
    const body = p.slice(1, closeIdx);
    const flags = p.slice(closeIdx + 1);
    if (!/^[dgimsuvy]*$/.test(flags)) return null;
    if (flags && /^[A-Za-z0-9_-]+$/.test(body) && !/^(?:i|g|gi|ig)$/.test(flags)) return null;
    return [body, flags];
  };

  let re = null;
  const regexParts = parseRegexLiteral(pattern);
  if (regexParts) {
    try {
      re = new RegExp(regexParts[0], regexParts[1].replace(/[gy]/g, ''));
    } catch (e) { return; }
  }
  const matches = (str) => re ? re.test(str) : String(str).includes(pattern);

  const orig = window.eval;
  window.eval = function(code) {
    if (matches(String(code))) return undefined;
    return orig.call(this, code);
  };
  try { Object.defineProperty(window.eval, 'name', { value: orig.name || 'eval', configurable: true }); } catch (e) {}
  window.eval.toString = () => orig.toString();
}

/**
 * Intercepts JSON.parse and prunes specified dot-notation paths from the object.
 * Walks only the supplied paths, never recursively searching unrelated branches.
 * '*' visits object values; '[]' visits array items; '[-]' / '{-}' remove array
 * items / object entries when the remaining path exists (uBO filter syntax).
 * args[0]: space-separated list of paths (e.g. 'adPlacements playerResponse.adSlots')
 */
export function jsonPrune(args) {
  const pathsStr = args[0];
  if (!pathsStr) return;
  const paths = pathsStr.split(/\s+/).filter(Boolean).map(path => path.split('.'))
    .filter(parts => parts.every(Boolean) && parts.length <= 64);
  if (paths.length === 0) return;

  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  // The same walker checks removal predicates without changing the candidate.
  const walk = (obj, parts, index, remove) => {
    if (!obj || typeof obj !== 'object') return false;
    const key = parts[index];
    const last = index === parts.length - 1;
    if (key === '[-]' || key === '{-}') {
      if (last || (key === '[-]' && !Array.isArray(obj)) ||
          (key === '{-}' && Array.isArray(obj))) return false;
      let matched = false;
      // Reverse array order so splicing adjacent matches never skips an item.
      const keys = Object.keys(obj);
      if (key === '[-]') keys.reverse();
      for (const child of keys) {
        if (key === '[-]' && !/^(0|[1-9]\d*)$/.test(child)) continue;
        if (!walk(obj[child], parts, index + 1, false)) continue;
        if (!remove) return true;
        if (key === '[-]') Array.prototype.splice.call(obj, Number(child), 1);
        else delete obj[child];
        matched = true;
      }
      return matched;
    }
    if (key === '*' || key === '[]') {
      if (key === '[]' && !Array.isArray(obj)) return false;
      let matched = false;
      for (const child of Object.keys(obj)) {
        if (last) {
          if (!remove) return true;
          delete obj[child];
          matched = true;
        } else if (walk(obj[child], parts, index + 1, remove)) {
          if (!remove) return true;
          matched = true;
        }
      }
      return matched;
    }
    // JSON paths must not follow inherited properties into shared prototypes.
    if (!hasOwn(obj, key)) return false;
    if (!last) return walk(obj[key], parts, index + 1, remove);
    if (remove) delete obj[key];
    return true;
  };

  const pruneObject = (result) => {
    if (!result || typeof result !== 'object') return result;

    for (const parts of paths) {
      // A reviver or caller may return frozen objects. Pruning must not break valid JSON.
      try { walk(result, parts, 0, true); } catch (_) {}
    }
    return result;
  };

  const origParse = JSON.parse;
  JSON.parse = function(text, reviver) {
    return pruneObject(origParse.call(this, text, reviver));
  };
  try { Object.defineProperty(JSON.parse, 'name', { value: origParse.name || 'parse', configurable: true }); } catch (e) {}
  JSON.parse.toString = () => origParse.toString();

  if (typeof Response === 'function' && Response.prototype && typeof Response.prototype.json === 'function') {
    const origResponseJson = Response.prototype.json;
    const wrappedJson = function() {
      const result = origResponseJson.apply(this, arguments);
      return result && typeof result.then === 'function'
        ? result.then(pruneObject)
        : pruneObject(result);
    };
    try { Object.defineProperty(wrappedJson, 'name', { value: origResponseJson.name || 'json', configurable: true }); } catch (e) {}
    if (typeof origResponseJson.length === 'number') {
      try { Object.defineProperty(wrappedJson, 'length', { value: origResponseJson.length, configurable: true }); } catch (e) {}
    }
    try { wrappedJson.toString = () => origResponseJson.toString(); } catch (e) {}
    try {
      Object.defineProperty(Response.prototype, 'json', {
        value: wrappedJson,
        writable: true,
        configurable: true
      });
    } catch (_) {
      try { Response.prototype.json = wrappedJson; } catch (__) {}
    }
  }
}

// ─── SCRIPTLET MAP ─────
/**
 * Maps filter list scriptlet names to their implementation functions.
 * Both uBlock Origin and AdGuard naming conventions are included where they differ.
 */
export const SCRIPTLET_MAP = new Map([
  ['abort-on-property-read',  abortOnPropertyRead],
  ['aopr',                    abortOnPropertyRead], // uBlock alias
  ['abort-on-property-write', abortOnPropertyWrite],
  ['aopw',                    abortOnPropertyWrite], // uBlock alias
  ['set-constant',            setConstant],
  ['set',                     setConstant], // uBlock alias
  ['no-setTimeout-if',        noSetTimeoutIf],
  ['nostif',                  noSetTimeoutIf], // uBlock alias
  ['prevent-setTimeout',      noSetTimeoutIf], // uBlock alias
  ['no-setInterval-if',       noSetIntervalIf],
  ['nosiif',                  noSetIntervalIf], // uBlock alias
  ['prevent-fetch',           preventFetch],
  ['no-fetch-if',             preventFetch], // uBlock alias
  ['prevent-xhr',             preventXhr],
  ['no-xhr-if',               preventXhr], // uBlock alias
  ['remove-class',            removeClass],
  ['rc',                      removeClass], // uBlock alias
  ['remove-attr',             removeAttr],
  ['ra',                      removeAttr], // uBlock alias
  ['set-attr',                setAttr],
  ['remove-node-text',        removeNodeText],
  ['rmnt',                    removeNodeText], // uBlock alias
  ['prevent-addEventListener', preventAddEventListener],
  ['aeld',                    preventAddEventListener], // uBlock alias
  ['no-addEventListener-if',  preventAddEventListener], // alt name
  ['set-cookie',              setCookie],
  ['set-local-storage-item',  setLocalStorageItem],
  ['sls',                     setLocalStorageItem], // uBlock alias
  ['set-session-storage-item', setSessionStorageItem],
  ['sss',                     setSessionStorageItem], // uBlock alias
  ['replace-node-text',       replaceNodeText],
  ['rpnt',                    replaceNodeText], // uBlock alias
  ['prevent-requestAnimationFrame', preventRequestAnimationFrame],
  ['no-raf-if',               preventRequestAnimationFrame], // uBlock alias
  ['norafif',                 preventRequestAnimationFrame], // uBlock alias
  ['abort-current-script',    abortCurrentScript],
  ['acs',                     abortCurrentScript], // uBlock alias
  ['abort-current-inline-script', abortCurrentScript],
  ['acis',                    abortCurrentScript], // uBlock alias
  ['prevent-element-src-loading', preventElementSrcLoading],
  ['m3u-prune',               m3uPrune],
  ['mpd-prune',               mpdPrune],
  ['pluto-vod-session',       plutoVodSession],
  ['sling-vod-ssai',          slingVodSsai],
  ['google-ima',              googleIma],
  ['gumgum-hls-unwrap',       gumgumHlsUnwrap],
  ['videojs-no-ads',          videojsNoAds],
  ['wbd-bolt-ssai',           wbdBoltSsai],
  ['chatgpt-no-ads',          chatgptNoAds],
  ['spoof-css',               spoofCss],
  ['set-cookie-reload',       setCookieReload],
  ['cookie-remover',          cookieRemover],
  ['cookie-remover.js',       cookieRemover], // legacy filename form
  ['remove-cookie',           cookieRemover], // alt name
  ['prevent-window-open',     preventWindowOpen],
  ['nowoif',                  preventWindowOpen], // uBlock alias
  ['no-window-open-if',       preventWindowOpen], // alt name
  ['no-eval-if',              noEvalIf],
  ['json-prune',              jsonPrune],
  ['hide-element',            hideElement],
  ['hide-upward',             hideUpward],
  ['reddit-promoted-ads',     redditPromotedAds],
  ['reddit-promoted',         redditPromotedAds],
  ['release-scroll-lock',     releaseScrollLock],
  ['protect-stylesheets',     protectStylesheets],
  ['prevent-innerhtml-clear',  preventInnerHTMLClear]
]);
