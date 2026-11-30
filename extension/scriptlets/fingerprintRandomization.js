/**
 * Chroma Ad-Blocker — Fingerprint Randomization Scriptlet
 *
 * Self-executing IIFE. Loaded as a static JS file via
 * chrome.scripting.registerContentScripts at document_start in the MAIN world,
 * which gives the same ordering guarantee as a manifest content_script — i.e.
 * the patches install BEFORE any page script runs and snapshots prototypes.
 *
 * Strategy: Brave-style farbling. Per-document, host-separated seed
 * adds sub-perceptual noise to canvas/audio/WebGL reads and clamps a small set
 * of navigator fields. Goal is to randomize the fingerprint hash on each page
 * load while keeping reads deterministic inside that document, so repeated
 * reads cannot average the noise out and cross-site correlation breaks - NOT
 * to reduce uniqueness scores
 * on tests like amiunique. Wrappers are Proxy-based so .name/.length/typeof
 * and Function.prototype.toString all match native, defeating standard probes.
 *
 * Vectors: canvas2d, WebGL1+2, AudioBuffer, Navigator (hwConcurrency,
 * deviceMemory, language(s), userAgentData high-entropy values).
 *
 * Out of band: when this scriptlet is not registered (toggle off), the page
 * sees a vanilla environment — zero observable hooks.
 */

(function installFingerprintRandomization() {
  'use strict';
  let quietConsole = false;
  try {
    quietConsole = self.__CHROMA_QUIET_CONSOLE__ === true;
    if ('__CHROMA_QUIET_CONSOLE__' in self) {
      delete self.__CHROMA_QUIET_CONSOLE__;
    }
  } catch (_) {}
  try {
    // ─── Capture natives BEFORE any patching ─────
    const _Object = Object;
    const _Proxy = Proxy;
    const _Reflect = Reflect;
    const _WeakSet = WeakSet;
    const _WeakMap = WeakMap;
    const _Set = Set;
    const _defineProperty = Object.defineProperty;
    const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const _hasOwnProperty = Object.prototype.hasOwnProperty;
    const _fnToString = Function.prototype.toString;
    const _Uint8Array = Uint8Array;
    const _isArray = Array.isArray;
    const _promiseThen = self.Promise && self.Promise.prototype && self.Promise.prototype.then;
    const _crypto = self.crypto;
    const _document = self.document;
    const _Document = self.Document;
    const nativeCreateElement =
      (_Document && _Document.prototype && _Document.prototype.createElement) ||
      (_document && _document.createElement);

    const Canvas = self.HTMLCanvasElement;
    const OffCanvas = self.OffscreenCanvas;
    const Ctx2D = self.CanvasRenderingContext2D;
    const OffCtx2D = self.OffscreenCanvasRenderingContext2D;
    const GL1 = self.WebGLRenderingContext;
    const GL2 = self.WebGL2RenderingContext;
    const AudioBuf = self.AudioBuffer;
    const _Navigator = self.Navigator;
    function warn(message, error) {
      if (quietConsole) return;
      try { console.warn(message, error); } catch (_) {}
    }

    // Seed derivation: fresh per-document salt plus full-hostname domain
    // separation. The salt is intentionally not persisted, so revisiting the
    // same site later gets a different fingerprint surface. Avoid rough eTLD+1
    // guessing; without the public suffix list, collapsing hostnames can
    // accidentally link unrelated sites such as *.co.uk.
    let host = '';
    try { host = String(self.location.hostname || '').toLowerCase(); } catch (e) {}
    const seedScope = host;

    let salt = '';
    try {
      const buf = new _Uint8Array(8);
      _crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length; i++) {
        const h = buf[i].toString(16);
        salt += h.length < 2 ? '0' + h : h;
      }
    } catch (e) {
      // Sandboxed iframes etc. — fall back to a fresh random seed; consistency
      // within this document only.
      try {
        salt = String(Date.now()) + ':' + String(Math.random());
      } catch (e2) {
        salt = '0';
      }
    }

    function fnv1a(str) {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      return h >>> 0;
    }
    const seed = fnv1a(seedScope + '|' + salt);

    // ─── Wrapper toolkit: Proxy + native-toString camouflage ─────
    const wrappedSet = new _WeakSet();
    // Map wrappedFn → original target so toString can return target's source.
    const targetMap = new _WeakMap();

    function wrap(target, applyHook) {
      if (typeof target !== 'function') return target;
      const handler = {
        apply(t, thisArg, args) {
          return applyHook(t, thisArg, args);
        }
      };
      const p = new _Proxy(target, handler);
      try { wrappedSet.add(p); } catch (e) {}
      try { targetMap.set(p, target); } catch (e) {}
      return p;
    }

    // Replace Function.prototype.toString with a Proxy whose apply trap
    // returns the *original* native source for our wrappers, and otherwise
    // defers to the real toString. This makes
    //   HTMLCanvasElement.prototype.toDataURL.toString()
    // and
    //   Function.prototype.toString.call(HTMLCanvasElement.prototype.toDataURL)
    // both return "function toDataURL() { [native code] }" exactly as a
    // vanilla browser would.
    const toStringProxy = new _Proxy(_fnToString, {
      apply(target, thisArg, args) {
        try {
          if (thisArg && wrappedSet.has(thisArg)) {
            const orig = targetMap.get(thisArg);
            if (orig) return _fnToString.call(orig);
          }
        } catch (e) {}
        return _fnToString.apply(thisArg, args);
      }
    });
    try {
      wrappedSet.add(toStringProxy);
      targetMap.set(toStringProxy, _fnToString);
      _defineProperty(Function.prototype, 'toString', {
        value: toStringProxy,
        writable: true,
        configurable: true
      });
    } catch (e) {}

    function replaceProtoMethod(proto, name, makeWrapper) {
      if (!proto) return;
      let desc;
      try { desc = _getOwnPropertyDescriptor(proto, name); } catch (e) { return; }
      if (!desc || typeof desc.value !== 'function') return;
      const orig = desc.value;
      const wrapped = makeWrapper(orig);
      try {
        _defineProperty(proto, name, {
          value: wrapped,
          writable: desc.writable !== false,
          configurable: desc.configurable !== false,
          enumerable: desc.enumerable === true
        });
      } catch (e) {}
    }

    function replaceProtoGetter(proto, name, makeGetter) {
      if (!proto) return;
      let desc;
      try { desc = _getOwnPropertyDescriptor(proto, name); } catch (e) { return; }
      if (!desc || typeof desc.get !== 'function') return;
      const origGet = desc.get;
      const wrapped = makeGetter(origGet);
      try {
        _defineProperty(proto, name, {
          get: wrapped,
          set: desc.set,
          configurable: desc.configurable !== false,
          enumerable: desc.enumerable === true
        });
      } catch (e) {}
    }

    // ─── Vector 1: Canvas 2D & WebGL export farbling ─────
    try {
      // Deterministic per (seed × (x, y)): repeated reads of the same pixels
      // (including overlapping getImageData sub-rects and toDataURL/toBlob)
      // produce identical noise within a document, so a fingerprinter cannot
      // average it out or spot sub-rect vs. full-canvas discrepancies.
      function hashCoord(x, y) {
        let h = (seed ^ Math.imul(x | 0, 0x9E3779B1)) >>> 0;
        h = (h ^ Math.imul(y | 0, 0x85EBCA6B)) >>> 0;
        h = Math.imul(h ^ (h >>> 16), 0x85EBCA6B) >>> 0;
        h = Math.imul(h ^ (h >>> 13), 0xC2B2AE35) >>> 0;
        return (h ^ (h >>> 16)) >>> 0;
      }

      function pixelsDiffer(data, a, b) {
        return data[a] !== data[b] ||
          data[a + 1] !== data[b + 1] ||
          data[a + 2] !== data[b + 2] ||
          data[a + 3] !== data[b + 3];
      }

      // Two-pass read-then-flip so neighbor checks see unmodified source pixels
      // and flat/transparent canvases (solid-fill canary tests) stay untouched.
      // Distribution: ~1 in 16 non-transparent edge/textured pixels.
      function collectFarbleFlips(data, width, height, offsetX, offsetY) {
        if (!data || data.length < 4) return null;
        let w = width | 0;
        let h = height | 0;
        if (w <= 0 || h <= 0 || (w * h * 4) !== data.length) {
          w = data.length >>> 2;
          h = 1;
        }
        const ox = offsetX | 0;
        const oy = offsetY | 0;
        const rowBytes = w << 2;
        const flips = [];

        for (let y = 0; y < h; y++) {
          const rowOff = y * rowBytes;
          const gy = oy + y;
          for (let x = 0; x < w; x++) {
            const off = rowOff + (x << 2);
            // Skip fully transparent pixels (preserves blank canvases, avoids
            // premultiplied-alpha roundtrip loss and PNG deflate bloat).
            if (data[off + 3] === 0) continue;

            const hv = hashCoord(ox + x, gy);
            if ((hv & 15) !== 0) continue;

            // Only perturb pixels on color/alpha transitions so solid-color
            // and 1×1 canary canvases return exact unmodified pixels.
            const isEdge =
              (x > 0 && pixelsDiffer(data, off, off - 4)) ||
              (x + 1 < w && pixelsDiffer(data, off, off + 4)) ||
              (y > 0 && pixelsDiffer(data, off, off - rowBytes)) ||
              (y + 1 < h && pixelsDiffer(data, off, off + rowBytes));
            if (!isEdge) continue;

            // 1..7 ensures at least one RGB LSB flips; alpha is never touched.
            flips.push(off, ((hv >>> 4) % 7) + 1);
          }
        }
        return flips.length > 0 ? flips : null;
      }

      // Involution: applying the same flips twice restores the buffer exactly.
      function applyFarbleFlips(data, flips) {
        for (let i = 0; i < flips.length; i += 2) {
          const off = flips[i];
          const mask = flips[i + 1];
          if (mask & 1) data[off]     ^= 1;
          if (mask & 2) data[off + 1] ^= 1;
          if (mask & 4) data[off + 2] ^= 1;
        }
      }

      const nativeToDataURL = Canvas && Canvas.prototype.toDataURL;
      const nativeToBlob = Canvas && Canvas.prototype.toBlob;
      const nativeCanvasGetContext = Canvas && Canvas.prototype.getContext;
      const nativeOffToBlob = OffCanvas && OffCanvas.prototype.convertToBlob;
      const nativeOffGetContext = OffCanvas && OffCanvas.prototype.getContext;
      const nativeGetImageData = Ctx2D && Ctx2D.prototype.getImageData;
      const nativePutImageData = Ctx2D && Ctx2D.prototype.putImageData;
      const nativeDrawImage = Ctx2D && Ctx2D.prototype.drawImage;
      const nativeOffGetImageData = OffCtx2D && OffCtx2D.prototype.getImageData;
      const nativeOffPutImageData = OffCtx2D && OffCtx2D.prototype.putImageData;
      const nativeOffDrawImage = OffCtx2D && OffCtx2D.prototype.drawImage;

      // Non-2D canvases (e.g. WebGL1/WebGL2) return null from getContext('2d').
      // Copy their rendered bitmap into a detached 2D staging canvas, farble
      // edge pixels there, and encode from the staging canvas so the live
      // WebGL framebuffer is never mutated.
      function encodeNon2DWithFarble(canvas, isOffCanvas, w, h, encode, encodeArgs) {
        let staging, stagingCtx, draw, get, put;
        try {
          if (isOffCanvas) {
            if (!OffCanvas || !nativeOffGetContext || !nativeOffDrawImage || !nativeOffGetImageData || !nativeOffPutImageData) {
              return _Reflect.apply(encode, canvas, encodeArgs);
            }
            staging = new OffCanvas(w, h);
            stagingCtx = nativeOffGetContext.call(staging, '2d');
            draw = nativeOffDrawImage;
            get = nativeOffGetImageData;
            put = nativeOffPutImageData;
          } else {
            const doc = _document || self.document;
            if (!doc || !nativeCreateElement || !nativeCanvasGetContext || !nativeDrawImage || !nativeGetImageData || !nativePutImageData) {
              return _Reflect.apply(encode, canvas, encodeArgs);
            }
            staging = nativeCreateElement.call(doc, 'canvas');
            staging.width = w;
            staging.height = h;
            stagingCtx = nativeCanvasGetContext.call(staging, '2d');
            draw = nativeDrawImage;
            get = nativeGetImageData;
            put = nativePutImageData;
          }
          if (!stagingCtx) return _Reflect.apply(encode, canvas, encodeArgs);
          draw.call(stagingCtx, canvas, 0, 0);
          const img = get.call(stagingCtx, 0, 0, w, h);
          if (!img || !img.data) return _Reflect.apply(encode, canvas, encodeArgs);
          const flips = collectFarbleFlips(img.data, img.width | 0, img.height | 0, 0, 0);
          if (!flips) return _Reflect.apply(encode, canvas, encodeArgs);
          applyFarbleFlips(img.data, flips);
          put.call(stagingCtx, img, 0, 0);
        } catch (e) {
          // Tainted canvas (SecurityError), lost WebGL context, etc. — let
          // native encode run and surface its authentic behavior/error.
          return _Reflect.apply(encode, canvas, encodeArgs);
        }
        return _Reflect.apply(encode, staging, encodeArgs);
      }

      // Snapshot → farble → run encoder → restore. Avoids cumulative drift
      // and visible mutation if the page reads the canvas back.
      // toBlob/convertToBlob are async but spec says the bitmap is captured
      // synchronously at the call site, so restoring after the sync return
      // is safe — the encoder works against the snapshot it already took.
      function encodeWithFarble(canvas, encode, encodeArgs) {
        if (!canvas || typeof canvas !== 'object') {
          return _Reflect.apply(encode, canvas, encodeArgs);
        }
        const w = canvas.width | 0, h = canvas.height | 0;
        if (w <= 0 || h <= 0) return _Reflect.apply(encode, canvas, encodeArgs);
        const isOffCanvas = !!(OffCanvas && canvas instanceof OffCanvas);
        const getCtx = isOffCanvas ? nativeOffGetContext : nativeCanvasGetContext;
        let ctx;
        try {
          ctx = getCtx ? getCtx.call(canvas, '2d') : canvas.getContext('2d');
        } catch (e) {
          return _Reflect.apply(encode, canvas, encodeArgs);
        }
        if (!ctx) {
          return encodeNon2DWithFarble(canvas, isOffCanvas, w, h, encode, encodeArgs);
        }
        const isOff = !!(OffCtx2D && ctx instanceof OffCtx2D);
        const get = isOff ? nativeOffGetImageData : nativeGetImageData;
        const put = isOff ? nativeOffPutImageData : nativePutImageData;
        if (!get || !put) return _Reflect.apply(encode, canvas, encodeArgs);

        let img;
        try { img = get.call(ctx, 0, 0, w, h); } catch (e) { return _Reflect.apply(encode, canvas, encodeArgs); }
        if (!img || !img.data) return _Reflect.apply(encode, canvas, encodeArgs);

        const flips = collectFarbleFlips(img.data, img.width | 0, img.height | 0, 0, 0);
        if (!flips) return _Reflect.apply(encode, canvas, encodeArgs);

        applyFarbleFlips(img.data, flips);
        try { put.call(ctx, img, 0, 0); } catch (e) {}
        try {
          return _Reflect.apply(encode, canvas, encodeArgs);
        } finally {
          try {
            applyFarbleFlips(img.data, flips);
            put.call(ctx, img, 0, 0);
          } catch (e) {}
        }
      }

      if (nativeToDataURL) {
        replaceProtoMethod(Canvas.prototype, 'toDataURL', function (orig) {
          return wrap(orig, function (t, thisArg, args) {
            return encodeWithFarble(thisArg, t, args);
          });
        });
      }
      if (nativeToBlob) {
        replaceProtoMethod(Canvas.prototype, 'toBlob', function (orig) {
          return wrap(orig, function (t, thisArg, args) {
            return encodeWithFarble(thisArg, t, args);
          });
        });
      }
      if (OffCanvas && nativeOffToBlob) {
        replaceProtoMethod(OffCanvas.prototype, 'convertToBlob', function (orig) {
          return wrap(orig, function (t, thisArg, args) {
            return encodeWithFarble(thisArg, t, args);
          });
        });
      }

      // getImageData: farble the returned buffer in place. Don't mutate the
      // canvas itself — getImageData is read-only by contract.
      function makeGetImageDataWrapper(orig) {
        return wrap(orig, function (t, thisArg, args) {
          const result = _Reflect.apply(t, thisArg, args);
          try {
            if (result && result.data) {
              let sx = Number(args[0]) | 0;
              let sy = Number(args[1]) | 0;
              const sw = Number(args[2]) | 0;
              const sh = Number(args[3]) | 0;
              if (sw < 0) sx += sw;
              if (sh < 0) sy += sh;
              const flips = collectFarbleFlips(
                result.data,
                result.width | 0,
                result.height | 0,
                sx,
                sy
              );
              if (flips) applyFarbleFlips(result.data, flips);
            }
          } catch (e) {}
          return result;
        });
      }
      if (nativeGetImageData) {
        replaceProtoMethod(Ctx2D.prototype, 'getImageData', makeGetImageDataWrapper);
      }
      if (OffCtx2D && nativeOffGetImageData) {
        replaceProtoMethod(OffCtx2D.prototype, 'getImageData', makeGetImageDataWrapper);
      }
    } catch (e) {
      warn('[Chroma FPR] canvas vector failed:', e);
    }

    // ─── Vector 2: WebGL ─────
    try {
      // Do not hard-spoof WebGL vendor/renderer. A fake fixed GPU can be more
      // identifying than the native value when it conflicts with the platform.
      function makeReadPixelsWrapper(orig) {
        return wrap(orig, function (t, thisArg, args) {
          const r = _Reflect.apply(t, thisArg, args);
          // args: x, y, w, h, format, type, pixels.
          // Only farble byte-typed buffers — XOR'ing Uint16/Float32 elements
          // would corrupt them catastrophically (int coercion).
          const pixels = args[6];
          try {
            if ((pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray)
                && pixels.length >= 4) {
              let s = seed ^ 0xA5A5A5A5;
              const sample = Math.max(1, pixels.length >>> 8);
              for (let i = 0; i < sample; i++) {
                s = (s + 0x9E3779B1) >>> 0;
                s = Math.imul(s ^ (s >>> 16), 0x85EBCA6B) >>> 0;
                const idx = s % pixels.length;
                pixels[idx] = pixels[idx] ^ 1;
              }
            }
          } catch (e) {}
          return r;
        });
      }

      if (GL1) {
        replaceProtoMethod(GL1.prototype, 'readPixels', makeReadPixelsWrapper);
      }
      if (GL2) {
        replaceProtoMethod(GL2.prototype, 'readPixels', makeReadPixelsWrapper);
      }
    } catch (e) {
      warn('[Chroma FPR] webgl vector failed:', e);
    }

    // ─── Vector 3: AudioBuffer farbling ─────
    try {
      function farbleAudio(arr) {
        if (!arr || typeof arr.length !== 'number' || arr.length === 0) return;
        // Magnitude 1e-7 — well below auditory threshold and below most
        // float32 quantization noise. Sparse: ~1 sample per 1000.
        let s = seed ^ 0xC0FFEE;
        const sample = Math.max(1, arr.length / 1000) | 0;
        for (let i = 0; i < sample; i++) {
          s = (s + 0x9E3779B1) >>> 0;
          s = Math.imul(s ^ (s >>> 16), 0x85EBCA6B) >>> 0;
          const idx = s % arr.length;
          // Deterministic ±1e-7
          const sign = (s & 1) ? 1 : -1;
          arr[idx] = arr[idx] + sign * 1e-7;
        }
      }

      const farbledAudioChannels = new _WeakSet();
      const farbledAudioBuffers = new _WeakMap();

      if (AudioBuf) {
        replaceProtoMethod(AudioBuf.prototype, 'getChannelData', function (orig) {
          return wrap(orig, function (t, thisArg, args) {
            const r = _Reflect.apply(t, thisArg, args);
            try {
              if (r && !farbledAudioChannels.has(r)) {
                farbledAudioChannels.add(r);
                farbleAudio(r);
              }
              if (r && thisArg && typeof thisArg === 'object') {
                const chIdx = Number(args[0]) | 0;
                let channels = farbledAudioBuffers.get(thisArg);
                if (!channels) {
                  channels = new _Set();
                  farbledAudioBuffers.set(thisArg, channels);
                }
                channels.add(chIdx);
              }
            } catch (e) {}
            return r;
          });
        });
        replaceProtoMethod(AudioBuf.prototype, 'copyFromChannel', function (orig) {
          return wrap(orig, function (t, thisArg, args) {
            const r = _Reflect.apply(t, thisArg, args);
            try {
              const chIdx = Number(args[1]) | 0;
              const channels = thisArg && typeof thisArg === 'object' ? farbledAudioBuffers.get(thisArg) : null;
              if (!channels || !channels.has(chIdx)) {
                farbleAudio(args[0]);
              }
            } catch (e) {}
            return r;
          });
        });
      }
    } catch (e) {
      warn('[Chroma FPR] audio vector failed:', e);
    }

    // ─── Vector 4: Navigator clamping ─────
    // Note: navigator.plugins is intentionally NOT touched. Modern Chrome
    // returns the same 5 stub PDF entries to every user, so its entropy is
    // already near-zero; overriding would create a divergence from the
    // browser default and become its own signature.
    try {
      // hardwareConcurrency → 8 (most common bucket per Chrome telemetry).
      // Pass the native getter as the wrap target so `.toString()` on the
      // descriptor's get function returns the original native source.
      replaceProtoGetter(_Navigator.prototype, 'hardwareConcurrency', function (origGet) {
        return wrap(origGet, function () { return 8; });
      });
      // deviceMemory → 8. Only present on some browsers; replaceProtoGetter
      // is a no-op if the descriptor isn't a getter.
      replaceProtoGetter(_Navigator.prototype, 'deviceMemory', function (origGet) {
        return wrap(origGet, function () { return 8; });
      });

      // Language preferences can be a high-entropy ordered list. Preserve the
      // primary locale for compatibility, but collapse the exposed preference
      // list to the primary tag plus its base language.
      function normalizeLanguageTag(value) {
        if (typeof value !== 'string') return null;
        const clean = value.trim().replace(/_/g, '-');
        if (!clean) return null;
        const parts = clean.split('-').filter(Boolean);
        if (!parts.length || !/^[a-z]{2,3}$/i.test(parts[0])) return null;
        const language = parts[0].toLowerCase();
        const region = parts.find(function (part, index) {
          return index > 0 && /^[a-z]{2}$/i.test(part);
        });
        return region ? language + '-' + region.toUpperCase() : language;
      }

      function getNativeLanguageFallback() {
        try {
          const nativeLanguages = self.navigator && self.navigator.languages;
          if (nativeLanguages && nativeLanguages.length) {
            const fromList = normalizeLanguageTag(nativeLanguages[0]);
            if (fromList) return fromList;
          }
        } catch (e) {}
        try {
          const fromLanguage = normalizeLanguageTag(self.navigator && self.navigator.language);
          if (fromLanguage) return fromLanguage;
        } catch (e) {}
        return 'en-US';
      }

      const normalizedLanguage = getNativeLanguageFallback();
      const baseLanguage = normalizedLanguage.split('-')[0];
      const normalizedLanguages = _Object.freeze(
        normalizedLanguage === baseLanguage
          ? [baseLanguage]
          : [normalizedLanguage, baseLanguage]
      );

      replaceProtoGetter(_Navigator.prototype, 'language', function (origGet) {
        return wrap(origGet, function () { return normalizedLanguage; });
      });
      replaceProtoGetter(_Navigator.prototype, 'languages', function (origGet) {
        return wrap(origGet, function () { return normalizedLanguages; });
      });

      // userAgentData.getHighEntropyValues: neutralize genuinely high-entropy
      // hints in place so requested keys remain present and spec-compliant,
      // while preserving coarse hints (architecture, bitness) already exposed
      // by the frozen HTTP User-Agent header.
      const uad = self.navigator && self.navigator.userAgentData;
      if (uad && typeof uad.getHighEntropyValues === 'function') {
        const proto = _Object.getPrototypeOf(uad);
        const desc = _getOwnPropertyDescriptor(proto, 'getHighEntropyValues');
        if (desc && typeof desc.value === 'function') {
          const orig = desc.value;
          function reduceVersion(ver) {
            if (typeof ver !== 'string' || !ver) return '';
            const dot = ver.indexOf('.');
            const major = dot === -1 ? ver : ver.slice(0, dot);
            if (!/^\d+$/.test(major)) return '';
            return major + '.0.0.0';
          }
          function sanitizeHighEntropy(res) {
            try {
              if (!res || typeof res !== 'object') return res;
              if (_hasOwnProperty.call(res, 'model')) res.model = '';
              if (_hasOwnProperty.call(res, 'platformVersion')) res.platformVersion = '';
              if (_hasOwnProperty.call(res, 'wow64')) res.wow64 = false;
              if (_hasOwnProperty.call(res, 'formFactors')) res.formFactors = [];
              if (_hasOwnProperty.call(res, 'formFactor')) {
                res.formFactor = _isArray(res.formFactor) ? [] : '';
              }
              if (_hasOwnProperty.call(res, 'uaFullVersion')) {
                res.uaFullVersion = reduceVersion(res.uaFullVersion);
              }
              if (_hasOwnProperty.call(res, 'fullVersionList') && _isArray(res.fullVersionList)) {
                const list = res.fullVersionList;
                const reduced = new Array(list.length);
                for (let i = 0; i < list.length; i++) {
                  const entry = list[i];
                  if (entry && typeof entry === 'object') {
                    reduced[i] = {
                      brand: entry.brand,
                      version: reduceVersion(entry.version)
                    };
                  } else {
                    reduced[i] = entry;
                  }
                }
                res.fullVersionList = reduced;
              }
            } catch (e) {}
            return res;
          }
          const wrapped = wrap(orig, function (t, thisArg, args) {
            const ret = _Reflect.apply(t, thisArg, args);
            if (!ret || typeof ret.then !== 'function') return ret;
            return _promiseThen
              ? _promiseThen.call(ret, sanitizeHighEntropy)
              : ret.then(sanitizeHighEntropy);
          });
          try {
            _defineProperty(proto, 'getHighEntropyValues', {
              value: wrapped,
              writable: desc.writable !== false,
              configurable: desc.configurable !== false,
              enumerable: desc.enumerable === true
            });
          } catch (e) {}
        }
      }
    } catch (e) {
      warn('[Chroma FPR] navigator vector failed:', e);
    }
  } catch (e) {
    if (!quietConsole) {
      try { console.warn('[Chroma FPR] installer crashed:', e); } catch (_) {}
    }
  }
})();
