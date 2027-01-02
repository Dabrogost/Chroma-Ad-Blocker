/**
 * Chroma Ad-Blocker — YouTube Handler
 * 
 * Portions of the YouTube ad-stripping and SABR startup recovery logic
 * are derived from Brave Browser's ad-blocking scriptlets and are subject to 
 * the Mozilla Public License, v. 2.0. You can obtain a copy of the MPL 2.0 
 * at https://mozilla.org/MPL/2.0/.
 */

(function() {
  'use strict';

  const DEBUG = false;

  function isYouTubeHost(hostname) {
    const normalized = String(hostname || '').toLowerCase().replace(/\.$/, '');
    return normalized === 'youtube.com' ||
      normalized.endsWith('.youtube.com') ||
      normalized === 'youtube-nocookie.com' ||
      normalized.endsWith('.youtube-nocookie.com');
  }

  if (!isYouTubeHost(window.location && window.location.hostname)) {
    return;
  }

  // ─── CONFIG ─────
  // Use Object.create(null) to protect against Prototype Pollution
  const CONFIG = Object.create(null);
  Object.assign(CONFIG, {
    enabled: false, // Fail closed until the private bridge authenticates config
    stripping: false,
    acceleration: false,
    accelerationSpeed: 8, // Default playback rate supported for ad acceleration
    checkIntervalMs: 300,  // Interval between ad state checks (ms)
  });

  // Whitelist of allowed config keys for secure updates.
  const VALID_CONFIG_KEYS = ['enabled', 'stripping', 'acceleration', 'accelerationSpeed', 'checkIntervalMs'];

  const CONFIG_VALIDATORS = Object.freeze({
    enabled:           (v) => typeof v === 'boolean',
    stripping:         (v) => typeof v === 'boolean',
    acceleration:      (v) => typeof v === 'boolean',
    accelerationSpeed: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 16,
    checkIntervalMs:   (v) => typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 5000
  });

  function applyConfig(source) {
    for (const key of VALID_CONFIG_KEYS) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        const val = source[key];
        if (CONFIG_VALIDATORS[key](val)) CONFIG[key] = val;
      }
    }
  }

  // Capture native fetch/XHR/JSON primitives before anything else in this file
  // modifies them or installs traps, so Tier-1/2 helpers always bypass hooks.
  const _nativeToString = Function.prototype.toString;
  const _nativeFetch = window.fetch;
  const _nativeXHROpen = XMLHttpRequest.prototype.open;
  const _nativeXHRSend = XMLHttpRequest.prototype.send;
  const _nativeJSONParse = JSON.parse;
  const _nativeJSONStringify = JSON.stringify;

  // ─── AD FIELD STRIPPING (PRIMARY BLOCKER) ─────
  // Deletes ad payload fields from YouTube API responses before the player reads them.
  // Native APIs are captured here — before the beacon suppression IIFE below patches XHR —
  // so the wrap order is: beacon suppression → our wrapper → native (correct chain).
  // This is the entire page-to-isolated telemetry contract. Keep these two
  // constants aligned with protection.js; no payload metadata crosses worlds.
  const MAIN_STATS_EVENT = '__CHROMA_STATS_EVENT__';
  const YOUTUBE_PAYLOAD_MODIFIED = 'youtube_payload_modified';

  function emitStatsEvent(eventType) {
    if (eventType !== YOUTUBE_PAYLOAD_MODIFIED) return;
    try {
      document.dispatchEvent(new CustomEvent(MAIN_STATS_EVENT, { detail: eventType }));
    } catch (_) {}
  }

  function createPayloadStats() {
    return {
      fieldsPruned: 0,
      adObjectsRemoved: 0
    };
  }

  function finishPayloadStats(stats) {
    if (!stats) return;
    // Keep YouTube playback hot paths quiet: unmodified player/next/browse
    // payload inspections can be frequent, especially while streaming through
    // an authenticated proxy, and they do not represent useful protection work.
    if (stats.fieldsPruned === 0 && stats.adObjectsRemoved === 0) return;
    emitStatsEvent(YOUTUBE_PAYLOAD_MODIFIED);
  }

  function cleanYoutubePayload(data) {
    const stats = createPayloadStats();
    let modified = false;
    if (stripAdFields(data, stats)) modified = true;
    if (data?.playerResponse && stripAdFields(data.playerResponse, stats)) modified = true;
    if (stripResponseAds(data, stats)) modified = true;
    finishPayloadStats(stats);
    return modified;
  }

  const AD_FIELDS = [
    'adPlacements',
    'adSlots',
    'playerAds',
    'adBreakParams',
    'adBreakHeartbeatParams',
    'adInferredBlockingStatus',
  ];

  function stripAdFields(obj, stats = null) {
    if (!obj || typeof obj !== 'object') return false;
    let stripped = false;
    for (const field of AD_FIELDS) {
      if (field in obj) {
        delete obj[field];
        if (stats) stats.fieldsPruned++;
        stripped = true;
      }
    }
    return stripped;
  }

  const SHORTS_AD_RENDERER_FIELDS = [
    'adsOverlay',
    'shortsAdsRenderer',
    'sequenceItemInPlayerAdLayoutRenderer',
  ];

  const JSON_PARSE_AD_SIGNAL_NEEDLES = [
    ...AD_FIELDS,
    ...SHORTS_AD_RENDERER_FIELDS,
    'promotedSparklesTextSearchRenderer',
    'searchPyvRenderer',
    'adSlotRenderer',
    'adClientParams',
  ];

  function mightContainYoutubeAdPayloadSignal(text) {
    if (typeof text !== 'string') return true;
    for (let i = 0; i < JSON_PARSE_AD_SIGNAL_NEEDLES.length; i++) {
      if (text.includes(JSON_PARSE_AD_SIGNAL_NEEDLES[i])) return true;
    }
    return false;
  }

  function hasOwn(value, key) {
    return !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key);
  }

  function getResponseRenderer(item) {
    const content = item?.richItemRenderer?.content;
    return (
      content?.reelVideoRenderer ||
      content?.reelItemRenderer ||
      content ||
      item?.reelVideoRenderer ||
      item?.reelItemRenderer ||
      item
    );
  }

  function hasShortsAdSignal(item) {
    const renderer = getResponseRenderer(item);
    if (!renderer || typeof renderer !== 'object') return false;

    return !!(
      hasOwn(renderer, 'adsOverlay') ||
      hasOwn(renderer, 'shortsAdsRenderer') ||
      hasOwn(renderer, 'sequenceItemInPlayerAdLayoutRenderer') ||
      renderer?.fulfillmentContent?.fulfilledLayout?.sequenceItemInPlayerAdLayoutRenderer ||
      renderer?.command?.reelWatchEndpoint?.adClientParams?.isAd === true ||
      renderer?.reelWatchEndpoint?.adClientParams?.isAd === true
    );
  }

  function stripShortsAdFields(value, stats = null) {
    if (!value || typeof value !== 'object') return false;
    let stripped = false;

    for (const field of SHORTS_AD_RENDERER_FIELDS) {
      if (hasOwn(value, field)) {
        delete value[field];
        if (stats) stats.fieldsPruned++;
        stripped = true;
      }
    }

    const fulfilledLayout = value?.fulfillmentContent?.fulfilledLayout;
    if (hasOwn(fulfilledLayout, 'sequenceItemInPlayerAdLayoutRenderer')) {
      delete fulfilledLayout.sequenceItemInPlayerAdLayoutRenderer;
      if (stats) stats.adObjectsRemoved++;
      stripped = true;
    }

    return stripped;
  }

  function isResponseAdItem(item) {
    return !!(
      item?.promotedSparklesTextSearchRenderer ||
      item?.searchPyvRenderer ||
      item?.adSlotRenderer ||
      item?.richItemRenderer?.content?.adSlotRenderer ||
      hasShortsAdSignal(item)
    );
  }

  function pruneResponseAdItems(value, seen = new WeakSet(), stats = null) {
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);

    let stripped = false;

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        const item = value[i];
        if (isResponseAdItem(item)) {
          value.splice(i, 1);
          if (stats) stats.adObjectsRemoved++;
          stripped = true;
        } else if (pruneResponseAdItems(item, seen, stats)) {
          stripped = true;
        }
      }
      return stripped;
    }

    if (stripShortsAdFields(value, stats)) stripped = true;

    for (const key of Object.keys(value)) {
      if (pruneResponseAdItems(value[key], seen, stats)) stripped = true;
    }

    return stripped;
  }

  function stripResponseAds(data, stats = null) {
    if (!data) return false;
    let stripped = false;
    try {
      const contents =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
          ?.sectionListRenderer?.contents ||
        data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
          ?.content?.richGridRenderer?.contents;
      if (Array.isArray(contents)) {
        for (let i = contents.length - 1; i >= 0; i--) {
          const item = contents[i];
          if (isResponseAdItem(item)) {
            contents.splice(i, 1);
            if (stats) stats.adObjectsRemoved++;
            stripped = true;
          }
        }
      }
      if (pruneResponseAdItems(data, new WeakSet(), stats)) stripped = true;
    } catch (_) {}
    return stripped;
  }

  // Initial payload cleanup cache (handles late config activation after document_start).
  // Retroactively strips initial payloads when CONFIG arrives after inline script execution.
  const _cleanedInitialPayloads = typeof WeakSet === 'function' ? new WeakSet() : null;

  function cleanInitialPayload(value) {
    if (!CONFIG.enabled || !CONFIG.stripping || !value || typeof value !== 'object') return;
    if (_cleanedInitialPayloads) {
      if (_cleanedInitialPayloads.has(value)) return;
      _cleanedInitialPayloads.add(value);
    }
    cleanYoutubePayload(value);
  }

  // ─── 3-TIER SERVER-SIDE /WATCH OVERRIDE ─────
  // Tier 1: WEB_EMBEDDED_PLAYER (56) with youtube-nocookie.com Referer + EHF
  // Tier 2: WEB_CREATOR (62) for signed-in embed-disabled videos
  // Tier 3: Original WEB (1) fallback (Chroma stripping + Brave SABR + acceleration)
  const WATCH_MINT_URL = 'https://www.youtube.com/embed/jNQXAC9IVRw?eb=1';
  const WATCH_PLAYER_API_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
  const WATCH_EMBED_ORIGIN = 'https://www.youtube-nocookie.com/';
  const WATCH_YOUTUBE_ORIGIN = 'https://www.youtube.com';
  const WATCH_EHF_TTL_MS = 20 * 60 * 1000;
  const WATCH_DEFAULT_CLIENT_VERSION = '2.20261222.00.00';
  const WATCH_EMBED_AD_KEYS = ['adPlacements', 'playerAds', 'adSlots'];

  const YTCFG_GUARD = Symbol('chroma_ytcfg_wrapped');
  const APP_GUARD = Symbol('chroma_app_wrapped');
  const CREATE_GUARD = Symbol('chroma_create_wrapped');
  const OBJ_GUARD = Symbol('chroma_obj_wrapped');

  let cachedVisitorData = '';
  let cachedClientVersion = WATCH_DEFAULT_CLIENT_VERSION;
  let cachedSts = 20802;
  let cachedHl = 'en';
  let cachedGl = 'US';
  let cachedSessionIndex = '0';
  let cachedDelegatedSessionId = '';
  let ehfCache = null; // { visitorData, ehf, mintedAt }
  let inFlightMint = null; // { visitorData, promise }
  const embedFailedVideoIds = new Set();
  const creatorFailedVideoIds = new Set();
  const consumedInitialVideoIds = new Set();
  let pendingInitial = null; // { videoId, origResponse, embedResponse, source, status, navigation, promise }
  let watchNavigation = 0;
  let activeStreamTier = { videoId: '', tier: 'web' }; // 'pending' | 'embed' | 'creator' | 'web'

  const watchOverrideStats = {
    ehfMints: 0,
    ehfErrors: 0,
    spaEmbedHits: 0,
    spaCreatorHits: 0,
    spaFallbacks: 0,
    spaEhfRetries: 0,
    getWatchEmbedHits: 0,
    getWatchCreatorHits: 0,
    getWatchFallbacks: 0,
    initialEmbedHits: 0,
    initialCreatorHits: 0,
    initialFallbacks: 0,
    lastVideoId: '',
    lastMode: '',
    lastStatus: ''
  };

  function getCurrentLocationInfo() {
    const loc = (window && window.location) || (typeof location !== 'undefined' ? location : null) || {};
    const hostname = String(loc.hostname || '').toLowerCase().replace(/\.$/, '');
    let href = typeof loc.href === 'string' && loc.href ? loc.href : '';
    let pathname = typeof loc.pathname === 'string' ? loc.pathname : '';
    if (!pathname && href) {
      try {
        pathname = new URL(href).pathname;
      } catch (_) {}
    }
    if (!href) {
      href = hostname ? `https://${hostname}${pathname || '/'}` : 'https://www.youtube.com/';
    }
    return { hostname, pathname, href };
  }

  function isWatchOverrideScope() {
    const info = getCurrentLocationInfo();
    return info.hostname === 'www.youtube.com' && !info.pathname.startsWith('/embed/');
  }

  function isWatchOverrideEnabled() {
    return CONFIG.enabled === true && CONFIG.stripping === true && isWatchOverrideScope();
  }

  function setActiveStreamTier(videoId, tier) {
    const vid = typeof videoId === 'string' ? videoId : '';
    activeStreamTier = { videoId: vid, tier };
    if (tier !== 'web' && sabrRecovery && (!vid || sabrRecovery.videoId === vid)) {
      sabrRecovery = null;
    }
  }

  function isTier12Owned(videoId) {
    const vid = typeof videoId === 'string' ? videoId : '';
    if (pendingInitial && pendingInitial.status !== 'fallback' && (!vid || pendingInitial.videoId === vid)) {
      return true;
    }
    if (
      activeStreamTier.videoId &&
      (!vid || activeStreamTier.videoId === vid) &&
      (activeStreamTier.tier === 'embed' ||
        activeStreamTier.tier === 'creator' ||
        activeStreamTier.tier === 'pending')
    ) {
      return true;
    }
    return false;
  }

  function hasWatchPlayerAds(resp) {
    if (!resp || typeof resp !== 'object') return false;
    return WATCH_EMBED_AD_KEYS.some(key => Array.isArray(resp[key]) && resp[key].length > 0);
  }

  function stripWatchPlayerAds(resp) {
    const clean = { ...resp };
    for (const key of WATCH_EMBED_AD_KEYS) {
      delete clean[key];
    }
    return clean;
  }

  function mergeEmbedResponse(origResp, embedResp) {
    const merged = { ...origResp };
    if (embedResp.streamingData) {
      merged.streamingData = embedResp.streamingData;
    }
    if (embedResp.playbackTracking) {
      merged.playbackTracking = embedResp.playbackTracking;
    }
    if (origResp.playabilityStatus?.status !== 'OK' && embedResp.playabilityStatus) {
      merged.playabilityStatus = embedResp.playabilityStatus;
    }
    if ('adBreakHeartbeatParams' in embedResp) {
      merged.adBreakHeartbeatParams = embedResp.adBreakHeartbeatParams;
    } else {
      delete merged.adBreakHeartbeatParams;
    }
    if (origResp.playerConfig || embedResp.playerConfig?.mediaCommonConfig) {
      const nextPlayerConfig = { ...(origResp.playerConfig || {}) };
      delete nextPlayerConfig.daiConfig;
      delete nextPlayerConfig.embeddedPlayerConfig;
      if (embedResp.playerConfig?.mediaCommonConfig) {
        nextPlayerConfig.mediaCommonConfig = embedResp.playerConfig.mediaCommonConfig;
      }
      merged.playerConfig = nextPlayerConfig;
    }
    for (const key of WATCH_EMBED_AD_KEYS) {
      delete merged[key];
    }
    return merged;
  }

  function serializePayload(obj) {
    const parts = [];
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
      const encoded = _nativeJSONStringify(value);
      if (encoded === undefined) continue;
      parts.push(`${_nativeJSONStringify(key)}:${encoded}`);
    }
    return `{${parts.join(',')}}`;
  }

  async function parseResponseJsonNative(res) {
    if (typeof res.text === 'function') {
      return _nativeJSONParse(await res.text());
    }
    return res.json();
  }

  function buildRewrittenJsonHeaders(origHeaders, forceJsonContentType = false) {
    if (typeof Headers === 'function') {
      const outHeaders = new Headers(origHeaders || undefined);
      outHeaders.delete('content-encoding');
      outHeaders.delete('content-length');
      if (forceJsonContentType || !outHeaders.get('content-type')) {
        outHeaders.set('content-type', 'application/json; charset=UTF-8');
      }
      return outHeaders;
    }
    const out = {};
    if (origHeaders && typeof origHeaders === 'object') {
      for (const [key, value] of Object.entries(origHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'content-encoding' || lower === 'content-length') continue;
        out[key] = value;
      }
    }
    const hasContentType = Object.keys(out).some(k => k.toLowerCase() === 'content-type');
    if (forceJsonContentType || !hasContentType) {
      out['content-type'] = 'application/json; charset=UTF-8';
    }
    return out;
  }

  async function ensureEncryptedHostFlags(visitorData, { forceRefresh = false } = {}) {
    if (typeof _nativeFetch !== 'function' || !isWatchOverrideEnabled()) return null;
    const requestedVd = typeof visitorData === 'string' ? visitorData : '';

    if (
      !forceRefresh &&
      ehfCache &&
      (!requestedVd || ehfCache.visitorData === requestedVd) &&
      Date.now() - ehfCache.mintedAt < WATCH_EHF_TTL_MS
    ) {
      return { ehf: ehfCache.ehf, visitorData: ehfCache.visitorData, fresh: false };
    }

    if (!forceRefresh && inFlightMint && inFlightMint.visitorData === requestedVd) {
      return inFlightMint.promise;
    }

    const promise = (async () => {
      try {
        const headers = {};
        if (requestedVd) {
          headers['X-Goog-Visitor-Id'] = requestedVd;
        }
        const res = await _nativeFetch.call(window, WATCH_MINT_URL, {
          method: 'GET',
          credentials: 'same-origin',
          headers
        });
        if (!res.ok) {
          watchOverrideStats.ehfErrors++;
          if (DEBUG) console.debug('[Chroma] EHF mint HTTP error:', res.status);
          return null;
        }
        const html = await res.text();
        const ehfMatch = html.match(/encryptedHostFlags\\?":\\?"([^"\\]+)/);
        if (!ehfMatch) {
          watchOverrideStats.ehfErrors++;
          if (DEBUG) console.debug('[Chroma] EHF mint missing encryptedHostFlags');
          return null;
        }
        const vdMatch = html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
        const resolvedVd = requestedVd || (vdMatch ? vdMatch[1] : '');
        if (!cachedVisitorData && resolvedVd) {
          cachedVisitorData = resolvedVd;
        }
        ehfCache = {
          visitorData: resolvedVd,
          ehf: ehfMatch[1],
          mintedAt: Date.now()
        };
        watchOverrideStats.ehfMints++;
        return { ehf: ehfCache.ehf, visitorData: resolvedVd, fresh: true };
      } catch (err) {
        watchOverrideStats.ehfErrors++;
        if (DEBUG) console.debug('[Chroma] EHF mint failed:', err);
        return null;
      } finally {
        if (inFlightMint && inFlightMint.promise === promise) {
          inFlightMint = null;
        }
      }
    })();

    inFlightMint = { visitorData: requestedVd, promise };
    return promise;
  }

  function recordConfigValues(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (typeof obj.INNERTUBE_CLIENT_VERSION === 'string' && obj.INNERTUBE_CLIENT_VERSION) {
      cachedClientVersion = obj.INNERTUBE_CLIENT_VERSION;
    }
    if (typeof obj.STS === 'number' && Number.isFinite(obj.STS)) {
      cachedSts = obj.STS;
    }
    const hl =
      (typeof obj.HL === 'string' && obj.HL) ||
      (typeof obj.INNERTUBE_CONTEXT?.client?.hl === 'string' && obj.INNERTUBE_CONTEXT.client.hl) ||
      '';
    if (hl) {
      cachedHl = hl;
    }
    const gl =
      (typeof obj.GL === 'string' && obj.GL) ||
      (typeof obj.INNERTUBE_CONTEXT?.client?.gl === 'string' && obj.INNERTUBE_CONTEXT.client.gl) ||
      '';
    if (gl) {
      cachedGl = gl;
    }
    if (typeof obj.SESSION_INDEX === 'string' || typeof obj.SESSION_INDEX === 'number') {
      cachedSessionIndex = String(obj.SESSION_INDEX);
    }
    if (typeof obj.DELEGATED_SESSION_ID === 'string' && obj.DELEGATED_SESSION_ID) {
      cachedDelegatedSessionId = obj.DELEGATED_SESSION_ID;
    }
    const vd =
      (typeof obj.VISITOR_DATA === 'string' && obj.VISITOR_DATA) ||
      (typeof obj.INNERTUBE_CONTEXT?.client?.visitorData === 'string' && obj.INNERTUBE_CONTEXT.client.visitorData) ||
      '';
    if (vd && vd !== cachedVisitorData) {
      cachedVisitorData = vd;
      if (isWatchOverrideEnabled()) {
        ensureEncryptedHostFlags(cachedVisitorData).catch(() => {});
      }
    }
  }

  function inspectYtcfgObject(obj) {
    if (!obj || typeof obj !== 'object') return;
    try {
      if (obj.data_ && typeof obj.data_ === 'object') {
        recordConfigValues(obj.data_);
      }
      if (typeof obj.d === 'function') {
        const data = obj.d();
        if (data && typeof data === 'object' && data !== obj.data_) {
          recordConfigValues(data);
        }
      }
    } catch (_) {}
  }

  function wrapYtcfg(obj) {
    if (!obj || typeof obj !== 'object' || obj[YTCFG_GUARD]) return obj;
    obj[YTCFG_GUARD] = true;

    const hookSet = (fn) => {
      if (typeof fn !== 'function' || fn[YTCFG_GUARD]) return fn;
      const wrapped = function (...args) {
        try {
          if (args.length > 1) {
            const [key, val] = args;
            if (
              key === 'VISITOR_DATA' ||
              key === 'INNERTUBE_CLIENT_VERSION' ||
              key === 'STS' ||
              key === 'HL' ||
              key === 'GL' ||
              key === 'SESSION_INDEX' ||
              key === 'DELEGATED_SESSION_ID' ||
              key === 'INNERTUBE_CONTEXT'
            ) {
              recordConfigValues({ [key]: val });
            }
          } else if (args[0] && typeof args[0] === 'object') {
            recordConfigValues(args[0]);
          }
        } catch (_) {}
        return fn.apply(this, args);
      };
      wrapped[YTCFG_GUARD] = true;
      return wrapped;
    };

    if (typeof obj.set === 'function') {
      obj.set = hookSet(obj.set);
    }

    inspectYtcfgObject(obj);
    return obj;
  }

  if (isWatchOverrideScope()) {
    let ytcfgRef = window.ytcfg ? wrapYtcfg(window.ytcfg) : undefined;
    if (!ytcfgRef) {
      try {
        Object.defineProperty(window, 'ytcfg', {
          configurable: true,
          enumerable: true,
          get() {
            return ytcfgRef;
          },
          set(val) {
            ytcfgRef = wrapYtcfg(val);
          }
        });
      } catch (_) {}
    }
  }

  function isPlayerApiUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl, getCurrentLocationInfo().href);
      return parsed.hostname === 'www.youtube.com' && parsed.pathname === '/youtubei/v1/player';
    } catch (_) {
      return false;
    }
  }

  function isGetWatchApiUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl, getCurrentLocationInfo().href);
      return parsed.hostname === 'www.youtube.com' && parsed.pathname === '/youtubei/v1/get_watch';
    } catch (_) {
      return false;
    }
  }

  function isShortsPlayerRequest(payload) {
    if (getCurrentLocationInfo().pathname.startsWith('/shorts/')) return true;
    const currentUrl = payload?.playbackContext?.contentPlaybackContext?.currentUrl;
    if (typeof currentUrl === 'string' && currentUrl.includes('/shorts/')) return true;
    const originalUrl = payload?.context?.client?.originalUrl;
    if (typeof originalUrl === 'string' && originalUrl.includes('/shorts/')) return true;
    return false;
  }

  function isRequestInstance(value) {
    return typeof Request === 'function' && value instanceof Request;
  }

  async function readBodyAsBytes(body, requestObj) {
    if (body == null) {
      if (requestObj && typeof requestObj.clone === 'function') {
        const buf = await requestObj.clone().arrayBuffer();
        return new Uint8Array(buf);
      }
      return null;
    }
    if (typeof body?.getReader === 'function') {
      return null;
    }
    if (typeof body === 'string') {
      if (typeof TextEncoder !== 'function') return null;
      return new TextEncoder().encode(body);
    }
    if (typeof ArrayBuffer === 'function' && body instanceof ArrayBuffer) {
      return new Uint8Array(body);
    }
    if (typeof ArrayBuffer === 'function' && ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    if (typeof Blob === 'function' && body instanceof Blob) {
      const buf = await body.arrayBuffer();
      return new Uint8Array(buf);
    }
    return null;
  }

  async function decodeRequestPayload(body, requestObj, contentEncoding) {
    const isGzipHeader = typeof contentEncoding === 'string' && contentEncoding.toLowerCase().includes('gzip');
    if (typeof body === 'string' && !isGzipHeader) {
      return _nativeJSONParse(body);
    }
    const bytes = await readBodyAsBytes(body, requestObj);
    if (!bytes || bytes.byteLength === 0) return null;
    const isGzip = isGzipHeader || (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b);
    let text;
    if (isGzip) {
      if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') return null;
      const sourceStream = typeof Blob === 'function'
        ? new Blob([bytes]).stream()
        : new Response(bytes).body;
      if (!sourceStream) return null;
      const stream = sourceStream.pipeThrough(new DecompressionStream('gzip'));
      text = await new Response(stream).text();
    } else {
      if (typeof TextDecoder !== 'function') return null;
      text = new TextDecoder().decode(bytes);
    }
    return _nativeJSONParse(text);
  }

  function buildEmbedPlayerRequest(origInput, origInit, payload, ehfInfo) {
    const isReq = isRequestInstance(origInput);
    const url = isReq ? origInput.url : String(origInput);
    const origContext = payload.context && typeof payload.context === 'object' ? payload.context : {};
    const origClient = origContext.client && typeof origContext.client === 'object' ? origContext.client : {};
    const origPlaybackCtx =
      payload.playbackContext && typeof payload.playbackContext === 'object' ? payload.playbackContext : {};
    const origContentCtx =
      origPlaybackCtx.contentPlaybackContext && typeof origPlaybackCtx.contentPlaybackContext === 'object'
        ? origPlaybackCtx.contentPlaybackContext
        : {};

    const usedVisitorData = ehfInfo.visitorData || origClient.visitorData || cachedVisitorData;
    const embedPayload = {
      ...payload,
      context: {
        ...origContext,
        client: {
          ...origClient,
          clientName: 'WEB_EMBEDDED_PLAYER',
          clientScreen: 'EMBED',
          ...(usedVisitorData ? { visitorData: usedVisitorData } : {})
        },
        thirdParty: {
          ...(origContext.thirdParty && typeof origContext.thirdParty === 'object' ? origContext.thirdParty : {}),
          embedUrl: WATCH_EMBED_ORIGIN
        }
      },
      playbackContext: {
        ...origPlaybackCtx,
        contentPlaybackContext: {
          ...origContentCtx,
          encryptedHostFlags: ehfInfo.ehf
        }
      }
    };

    const baseHeaders = origInit?.headers ?? (isReq ? origInput.headers : undefined);
    const headers = new Headers(baseHeaders);
    headers.set('X-YouTube-Client-Name', '56');
    headers.delete('Content-Encoding');
    headers.delete('x-goog-eom-visitor-id');
    headers.set('Content-Type', 'application/json');
    if (usedVisitorData) {
      headers.set('X-Goog-Visitor-Id', usedVisitorData);
    }

    const init = {
      method: 'POST',
      headers,
      body: serializePayload(embedPayload)
    };

    const preservedKeys = [
      'credentials',
      'mode',
      'cache',
      'redirect',
      'referrerPolicy',
      'integrity',
      'keepalive',
      'signal'
    ];
    for (const key of preservedKeys) {
      const value = origInit && key in origInit ? origInit[key] : isReq ? origInput[key] : undefined;
      if (value !== undefined) {
        init[key] = value;
      }
    }

    return { url, init };
  }

  function toCreatorClientVersion(webVersion) {
    const ver = typeof webVersion === 'string' && webVersion ? webVersion : cachedClientVersion || WATCH_DEFAULT_CLIENT_VERSION;
    if (ver.startsWith('2.')) {
      return `1.${ver.slice(2)}`;
    }
    if (ver.startsWith('1.')) {
      return ver;
    }
    return WATCH_DEFAULT_CLIENT_VERSION.replace(/^2\./, '1.');
  }

  function getSapisidCookie() {
    try {
      const cookie = (typeof document !== 'undefined' && document?.cookie) || window.document?.cookie || '';
      const match = cookie.match(/(?:^|; )(?:__Secure-3PAPISID|SAPISID)=([^;]+)/);
      return match ? match[1] : '';
    } catch (_) {
      return '';
    }
  }

  async function getCreatorAuthHeaders(existingHeaders = null) {
    if (existingHeaders) {
      const existingAuth = existingHeaders.get('Authorization');
      if (existingAuth) {
        return {
          authorization: existingAuth,
          authUser: existingHeaders.get('X-Goog-AuthUser') || cachedSessionIndex || '0',
          pageId: existingHeaders.get('X-Goog-PageId') || cachedDelegatedSessionId || ''
        };
      }
    }

    const sapisid = getSapisidCookie();
    if (!sapisid) {
      return null;
    }

    const subtle = typeof crypto !== 'undefined' && crypto?.subtle ? crypto.subtle : window.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== 'function' || typeof TextEncoder !== 'function') {
      return null;
    }

    try {
      const ts = Math.floor(Date.now() / 1000);
      const inputBytes = new TextEncoder().encode(`${ts} ${sapisid} ${WATCH_YOUTUBE_ORIGIN}`);
      const digestBuf = await subtle.digest('SHA-1', inputBytes);
      const hash = Array.from(new Uint8Array(digestBuf))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
      return {
        authorization: `SAPISIDHASH ${ts}_${hash}`,
        authUser: cachedSessionIndex || '0',
        pageId: cachedDelegatedSessionId || ''
      };
    } catch (_) {
      return null;
    }
  }

  function buildCreatorPlayerRequest(origInput, origInit, payload, authInfo) {
    const isReq = isRequestInstance(origInput);
    const url = isReq ? origInput.url : String(origInput);
    const origContext = payload.context && typeof payload.context === 'object' ? payload.context : {};
    const origClient = origContext.client && typeof origContext.client === 'object' ? origContext.client : {};
    const origPlaybackCtx =
      payload.playbackContext && typeof payload.playbackContext === 'object' ? payload.playbackContext : {};
    const origContentCtx =
      origPlaybackCtx.contentPlaybackContext && typeof origPlaybackCtx.contentPlaybackContext === 'object'
        ? origPlaybackCtx.contentPlaybackContext
        : {};

    const creatorVersion = toCreatorClientVersion(origClient.clientVersion || cachedClientVersion);
    const usedVisitorData = origClient.visitorData || cachedVisitorData;
    const creatorClient = {
      ...origClient,
      clientName: 'WEB_CREATOR',
      clientVersion: creatorVersion,
      ...(usedVisitorData ? { visitorData: usedVisitorData } : {})
    };
    delete creatorClient.clientScreen;

    const creatorContext = {
      ...origContext,
      client: creatorClient
    };
    delete creatorContext.thirdParty;

    const creatorContentCtx = { ...origContentCtx };
    delete creatorContentCtx.encryptedHostFlags;
    if (typeof creatorContentCtx.signatureTimestamp !== 'number') {
      creatorContentCtx.signatureTimestamp = cachedSts;
    }

    const creatorPayload = {
      ...payload,
      context: creatorContext,
      playbackContext: {
        ...origPlaybackCtx,
        contentPlaybackContext: creatorContentCtx
      }
    };

    const baseHeaders = origInit?.headers ?? (isReq ? origInput.headers : undefined);
    const headers = new Headers(baseHeaders);
    headers.set('X-YouTube-Client-Name', '62');
    headers.set('X-YouTube-Client-Version', creatorVersion);
    headers.delete('Content-Encoding');
    headers.delete('x-goog-eom-visitor-id');
    headers.set('Content-Type', 'application/json');
    if (!headers.get('Authorization') && authInfo?.authorization) {
      headers.set('Authorization', authInfo.authorization);
    }
    if (!headers.get('X-Origin')) {
      headers.set('X-Origin', WATCH_YOUTUBE_ORIGIN);
    }
    if (!headers.get('X-Goog-AuthUser') && authInfo?.authUser) {
      headers.set('X-Goog-AuthUser', authInfo.authUser);
    }
    if (!headers.get('X-Goog-PageId') && authInfo?.pageId) {
      headers.set('X-Goog-PageId', authInfo.pageId);
    }
    if (usedVisitorData) {
      headers.set('X-Goog-Visitor-Id', usedVisitorData);
    }

    const init = {
      method: 'POST',
      headers,
      body: serializePayload(creatorPayload)
    };

    const preservedKeys = [
      'credentials',
      'mode',
      'cache',
      'redirect',
      'referrerPolicy',
      'integrity',
      'keepalive',
      'signal'
    ];
    for (const key of preservedKeys) {
      const value = origInit && key in origInit ? origInit[key] : isReq ? origInput[key] : undefined;
      if (value !== undefined) {
        init[key] = value;
      }
    }
    if (init.credentials === undefined) {
      init.credentials = 'same-origin';
    }

    return { url, init };
  }

  async function fetchDirectCreatorPlayerResponse(videoId, origResp) {
    const authInfo = await getCreatorAuthHeaders();
    if (!authInfo) {
      return null;
    }

    const creatorVersion = toCreatorClientVersion(cachedClientVersion);
    const payload = {
      videoId,
      context: {
        client: {
          clientName: 'WEB_CREATOR',
          clientVersion: creatorVersion,
          hl: cachedHl,
          gl: cachedGl,
          ...(cachedVisitorData ? { visitorData: cachedVisitorData } : {})
        }
      },
      playbackContext: {
        contentPlaybackContext: {
          signatureTimestamp: cachedSts
        }
      }
    };

    const headers = {
      'Content-Type': 'application/json',
      Authorization: authInfo.authorization,
      'X-Origin': WATCH_YOUTUBE_ORIGIN,
      'X-Goog-AuthUser': authInfo.authUser,
      'X-YouTube-Client-Name': '62',
      'X-YouTube-Client-Version': creatorVersion
    };
    if (authInfo.pageId) {
      headers['X-Goog-PageId'] = authInfo.pageId;
    }
    if (cachedVisitorData) {
      headers['X-Goog-Visitor-Id'] = cachedVisitorData;
    }

    try {
      const res = await _nativeFetch.call(window, WATCH_PLAYER_API_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: serializePayload(payload)
      });
      if (!res.ok) {
        creatorFailedVideoIds.add(videoId);
        return null;
      }
      const data = await parseResponseJsonNative(res);
      const status = data?.playabilityStatus?.status;
      if (status === 'OK' && Boolean(data?.streamingData)) {
        watchOverrideStats.lastVideoId = videoId;
        watchOverrideStats.lastStatus = 'OK';
        watchOverrideStats.lastMode = 'initial-creator';
        return { response: mergeEmbedResponse(origResp, data), source: 'creator' };
      }
      creatorFailedVideoIds.add(videoId);
      return null;
    } catch (err) {
      if (DEBUG) console.debug('[Chroma] Direct creator player fetch failed:', err);
      return null;
    }
  }

  async function fetchDirectEmbedPlayerResponse(videoId, origResp) {
    if (!embedFailedVideoIds.has(videoId)) {
      let ehfInfo = await ensureEncryptedHostFlags(cachedVisitorData);
      if (ehfInfo) {
        const doFetch = async (info) => {
          const payload = {
            videoId,
            context: {
              client: {
                clientName: 'WEB_EMBEDDED_PLAYER',
                clientVersion: cachedClientVersion,
                clientScreen: 'EMBED',
                hl: cachedHl,
                gl: cachedGl,
                ...(info.visitorData ? { visitorData: info.visitorData } : {})
              },
              thirdParty: { embedUrl: WATCH_EMBED_ORIGIN }
            },
            playbackContext: {
              contentPlaybackContext: {
                signatureTimestamp: cachedSts,
                encryptedHostFlags: info.ehf
              }
            }
          };

          const headers = {
            'Content-Type': 'application/json',
            'X-YouTube-Client-Name': '56',
            'X-YouTube-Client-Version': cachedClientVersion
          };
          if (info.visitorData) {
            headers['X-Goog-Visitor-Id'] = info.visitorData;
          }

          const res = await _nativeFetch.call(window, WATCH_PLAYER_API_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers,
            body: serializePayload(payload)
          });
          if (!res.ok) return null;
          return parseResponseJsonNative(res);
        };

        try {
          let data = await doFetch(ehfInfo);
          let status = data?.playabilityStatus?.status;
          if (status === 'ERROR' && !ehfInfo.fresh) {
            const refreshed = await ensureEncryptedHostFlags(cachedVisitorData, { forceRefresh: true });
            if (refreshed) {
              ehfInfo = refreshed;
              data = await doFetch(refreshed);
              status = data?.playabilityStatus?.status;
            }
          }
          watchOverrideStats.lastVideoId = videoId;
          watchOverrideStats.lastStatus = status || 'UNKNOWN';
          if (status === 'OK') {
            watchOverrideStats.lastMode = 'initial-embed';
            return { response: mergeEmbedResponse(origResp, data), source: 'embed' };
          }
          embedFailedVideoIds.add(videoId);
        } catch (err) {
          if (DEBUG) console.debug('[Chroma] Direct embed player fetch failed:', err);
        }
      }
    }

    if (!creatorFailedVideoIds.has(videoId)) {
      const creatorOutcome = await fetchDirectCreatorPlayerResponse(videoId, origResp);
      if (creatorOutcome) {
        return creatorOutcome;
      }
    }

    watchOverrideStats.lastVideoId = videoId;
    watchOverrideStats.lastMode = 'initial-fallback';
    return null;
  }

  function startInitialOverride(resp) {
    if (!isWatchOverrideEnabled()) return false;
    if (getCurrentLocationInfo().pathname !== '/watch') return false;
    const videoId = resp?.videoDetails?.videoId;
    if (!videoId || typeof videoId !== 'string') return false;
    if (!hasWatchPlayerAds(resp)) return false;
    if (consumedInitialVideoIds.has(videoId)) return false;
    if (embedFailedVideoIds.has(videoId) && creatorFailedVideoIds.has(videoId)) return false;
    if (pendingInitial && pendingInitial.videoId === videoId) return true;

    const entry = {
      videoId,
      origResponse: resp,
      embedResponse: null,
      source: '',
      status: 'pending',
      navigation: watchNavigation,
      promise: null
    };

    entry.promise = fetchDirectEmbedPlayerResponse(videoId, resp).then((result) => {
      if (entry.navigation !== watchNavigation) {
        entry.status = 'stale';
        return entry;
      }
      if (result && result.response && isWatchOverrideEnabled()) {
        entry.embedResponse = result.response;
        entry.source = result.source;
        entry.status = 'resolved';
        setActiveStreamTier(videoId, result.source);
      } else {
        entry.status = 'fallback';
        setActiveStreamTier(videoId, 'web');
        if (CONFIG.enabled && CONFIG.stripping) {
          cleanInitialPayload(resp);
        }
      }
      return entry;
    });

    pendingInitial = entry;
    return true;
  }

  function wrapCreateFn(fn) {
    if (typeof fn !== 'function' || fn[CREATE_GUARD]) return fn;
    const wrapped = function (container, config, wpcc) {
      const rawResp = config?.args?.raw_player_response;
      const vid = rawResp?.videoDetails?.videoId;
      if (typeof vid === 'string' && vid) {
        consumedInitialVideoIds.add(vid);
      }
      if (
        isWatchOverrideEnabled() &&
        getCurrentLocationInfo().pathname === '/watch' &&
        pendingInitial &&
        vid === pendingInitial.videoId
      ) {
        const entry = pendingInitial;
        if (entry.status === 'resolved' && entry.embedResponse) {
          if (entry.source === 'creator') {
            watchOverrideStats.initialCreatorHits++;
            watchOverrideStats.lastMode = 'initial-creator';
          } else {
            watchOverrideStats.initialEmbedHits++;
            watchOverrideStats.lastMode = 'initial-embed';
          }
          watchOverrideStats.lastVideoId = vid;
          watchOverrideStats.lastStatus = 'OK';
          setActiveStreamTier(vid, entry.source);
          emitStatsEvent(YOUTUBE_PAYLOAD_MODIFIED);
          const nextConfig = {
            ...config,
            args: { ...config.args, raw_player_response: entry.embedResponse }
          };
          return fn.call(this, container, nextConfig, wpcc);
        }
        if (entry.status === 'pending') {
          setActiveStreamTier(vid, 'pending');
          const origArgs = config.args;
          const pausedConfig = {
            ...config,
            args: {
              ...origArgs,
              autoplay: '0',
              raw_player_response: stripWatchPlayerAds(rawResp)
            }
          };
          const player = fn.call(this, container, pausedConfig, wpcc);
          entry.promise.then((done) => {
            if (done.navigation !== watchNavigation) return;
            if (done.status === 'resolved' && done.embedResponse && isWatchOverrideEnabled()) {
              if (done.source === 'creator') {
                watchOverrideStats.initialCreatorHits++;
                watchOverrideStats.lastMode = 'initial-creator';
              } else {
                watchOverrideStats.initialEmbedHits++;
                watchOverrideStats.lastMode = 'initial-embed';
              }
              watchOverrideStats.lastVideoId = vid;
              watchOverrideStats.lastStatus = 'OK';
              setActiveStreamTier(vid, done.source);
              emitStatsEvent(YOUTUBE_PAYLOAD_MODIFIED);
              if (typeof player?.loadVideoByPlayerVars === 'function') {
                player.loadVideoByPlayerVars({ ...origArgs, raw_player_response: done.embedResponse });
              }
            } else {
              watchOverrideStats.initialFallbacks++;
              watchOverrideStats.lastVideoId = vid;
              watchOverrideStats.lastMode = 'initial-fallback';
              setActiveStreamTier(vid, 'web');
              if (CONFIG.enabled && CONFIG.stripping) {
                cleanInitialPayload(entry.origResponse);
              }
              if (typeof player?.loadVideoByPlayerVars === 'function') {
                player.loadVideoByPlayerVars({ ...origArgs, raw_player_response: entry.origResponse });
              }
            }
          });
          return player;
        }
        watchOverrideStats.initialFallbacks++;
        setActiveStreamTier(vid, 'web');
        cleanInitialPayload(rawResp);
      }
      return fn.apply(this, arguments);
    };
    wrapped[CREATE_GUARD] = true;
    return wrapped;
  }

  function wrapApplicationObject(app) {
    if (!app || typeof app !== 'object' || app[APP_GUARD]) return app;
    app[APP_GUARD] = true;

    for (const methodName of ['create', 'createAlternate']) {
      let current = typeof app[methodName] === 'function' ? wrapCreateFn(app[methodName]) : app[methodName];
      try {
        Object.defineProperty(app, methodName, {
          configurable: true,
          enumerable: true,
          get() {
            return current;
          },
          set(val) {
            current = typeof val === 'function' ? wrapCreateFn(val) : val;
          }
        });
      } catch (_) {
        if (typeof app[methodName] === 'function') {
          app[methodName] = wrapCreateFn(app[methodName]);
        }
      }
    }
    return app;
  }

  function wrapPlayerObject(playerObj) {
    if (!playerObj || typeof playerObj !== 'object' || playerObj[OBJ_GUARD]) return playerObj;
    playerObj[OBJ_GUARD] = true;
    let appRef = playerObj.Application ? wrapApplicationObject(playerObj.Application) : playerObj.Application;
    try {
      Object.defineProperty(playerObj, 'Application', {
        configurable: true,
        enumerable: true,
        get() {
          return appRef;
        },
        set(val) {
          appRef = val ? wrapApplicationObject(val) : val;
        }
      });
    } catch (_) {
      if (playerObj.Application) {
        wrapApplicationObject(playerObj.Application);
      }
    }
    return playerObj;
  }

  function wrapYtObject(ytObj) {
    if (!ytObj || typeof ytObj !== 'object' || ytObj[OBJ_GUARD]) return ytObj;
    ytObj[OBJ_GUARD] = true;
    let playerRef = ytObj.player ? wrapPlayerObject(ytObj.player) : ytObj.player;
    try {
      Object.defineProperty(ytObj, 'player', {
        configurable: true,
        enumerable: true,
        get() {
          return playerRef;
        },
        set(val) {
          playerRef = val ? wrapPlayerObject(val) : val;
        }
      });
    } catch (_) {
      if (ytObj.player) {
        wrapPlayerObject(ytObj.player);
      }
    }
    return ytObj;
  }

  if (isWatchOverrideScope()) {
    let ytRef = window.yt ? wrapYtObject(window.yt) : undefined;
    try {
      Object.defineProperty(window, 'yt', {
        configurable: true,
        enumerable: true,
        get() {
          return ytRef;
        },
        set(val) {
          ytRef = val ? wrapYtObject(val) : val;
        }
      });
    } catch (_) {
      if (window.yt) {
        wrapYtObject(window.yt);
      }
    }
  }

  // Hook ytInitialPlayerResponse — checks hasWatchPlayerAds BEFORE any
  // stripping so direct /watch loads can claim Tier 1/2 instead of stripping
  // in place. Only strips in place when Tier 1/2 is inactive, inapplicable,
  // or falls back to Tier 3.
  let _ytInitialPlayerResponse = window.ytInitialPlayerResponse;
  if (_ytInitialPlayerResponse && typeof _ytInitialPlayerResponse === 'object' && CONFIG.enabled && CONFIG.stripping) {
    if (!startInitialOverride(_ytInitialPlayerResponse)) {
      cleanInitialPayload(_ytInitialPlayerResponse);
    }
  }
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      enumerable: true,
      get() {
        const isPendingOrActiveOverride = Boolean(
          pendingInitial &&
          pendingInitial.origResponse === _ytInitialPlayerResponse &&
          pendingInitial.status !== 'fallback'
        );
        if (!isPendingOrActiveOverride) {
          cleanInitialPayload(_ytInitialPlayerResponse);
        }
        return _ytInitialPlayerResponse;
      },
      set(value) {
        _ytInitialPlayerResponse = value;
        if (value && typeof value === 'object' && CONFIG.enabled && CONFIG.stripping) {
          const claimed = startInitialOverride(value);
          if (!claimed) {
            cleanInitialPayload(value);
          }
        }
      }
    });
  } catch (_) {}

  // Hook ytInitialData — strips ad fields and promoted feed items from page-level data.
  let _ytInitialData = window.ytInitialData;
  try {
    Object.defineProperty(window, 'ytInitialData', {
      configurable: true,
      get() {
        cleanInitialPayload(_ytInitialData);
        return _ytInitialData;
      },
      set(value) {
        if (value && typeof value === 'object') {
          cleanInitialPayload(value);
        }
        _ytInitialData = value;
      }
    });
  } catch (_) {}

  // Re-check any already-captured initial payloads once the bridge activates stripping.
  function reconcileInitialPayloads() {
    if (isWatchOverrideEnabled()) {
      inspectYtcfgObject(window.ytcfg);
      if (cachedVisitorData) {
        ensureEncryptedHostFlags(cachedVisitorData).catch(() => {});
      }
      if (_ytInitialPlayerResponse && typeof _ytInitialPlayerResponse === 'object') {
        const claimed = startInitialOverride(_ytInitialPlayerResponse);
        if (!claimed) {
          cleanInitialPayload(_ytInitialPlayerResponse);
        }
      }
    } else {
      if (!CONFIG.enabled || !CONFIG.stripping) {
        pendingInitial = null;
        setActiveStreamTier('', 'web');
        sabrRecovery = null;
      }
      cleanInitialPayload(_ytInitialPlayerResponse);
    }
    cleanInitialPayload(_ytInitialData);
  }

  // Brave's fresh-session/backoff approach, adapted to Chroma's config and
  // navigation lifecycle: https://github.com/brave/adblock-resources/pull/334
  // Decode UMP framing and NextRequestPolicy field 4 explicitly; never scan
  // arbitrary media/cookie bytes for 0x20. Wire definitions are documented at
  // https://github.com/LuanRT/googlevideo/tree/main/protos/video_streaming
  const SABR_CONTROL_LIMIT = 1000;
  let sabrNavigation = 0;
  let sabrRecovery = null;

  function requestUrl(resource) {
    return typeof resource === 'string' ? resource : resource?.url || resource?.href || '';
  }

  function readUmpInteger(bytes, cursor) {
    if (cursor.pos >= bytes.length) throw new Error('Truncated UMP integer');
    const first = bytes[cursor.pos++];
    const extra = first < 128 ? 0 : first < 192 ? 1 : first < 224 ? 2 : first < 240 ? 3 : 4;
    if (cursor.pos + extra > bytes.length) throw new Error('Truncated UMP integer');
    let value = extra === 4 ? 0 : first & (127 >> extra);
    let factor = extra === 4 ? 1 : 2 ** (7 - extra);
    for (let i = 0; i < extra; i++, factor *= 256) value += bytes[cursor.pos++] * factor;
    return value;
  }

  function readProtoInteger(bytes, cursor, end) {
    let value = 0;
    for (let i = 0; i < 8 && cursor.pos < end; i++) {
      const byte = bytes[cursor.pos++];
      value += (byte & 127) * 2 ** (7 * i);
      if (!Number.isSafeInteger(value)) break;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf integer');
  }

  function patchSabrBackoff(bytes) {
    if (!bytes.length || bytes.length >= SABR_CONTROL_LIMIT) return null;
    const cursor = { pos: 0 };
    const fields = [];
    try {
      while (cursor.pos < bytes.length) {
        const type = readUmpInteger(bytes, cursor);
        const length = readUmpInteger(bytes, cursor);
        const end = cursor.pos + length;
        if (end > bytes.length || type === 20 || type === 21 || type === 22) return null;
        if (type === 35) { // NEXT_REQUEST_POLICY; its payload is protobuf.
          while (cursor.pos < end) {
            const tag = readProtoInteger(bytes, cursor, end);
            const field = Math.floor(tag / 8);
            const wire = tag % 8;
            if (!field) return null;
            if (wire === 0) {
              const start = cursor.pos;
              const value = readProtoInteger(bytes, cursor, end);
              if (field === 4 && value > 500 && value < 100000) fields.push([start, cursor.pos]);
            } else if (wire === 1) cursor.pos += 8;
            else if (wire === 2) {
              const size = readProtoInteger(bytes, cursor, end);
              cursor.pos += size;
            } else if (wire === 5) cursor.pos += 4;
            else return null;
            if (cursor.pos > end) return null;
          }
        }
        cursor.pos = end;
      }
    } catch (_) { return null; }
    if (!fields.length) return null;
    const patched = bytes.slice();
    // Preserve encoded widths (and consequently every enclosing UMP length).
    for (const [start, end] of fields) {
      let remaining = 100;
      for (let pos = start; pos < end; pos++) {
        patched[pos] = (remaining & 127) | (pos < end - 1 ? 128 : 0);
        remaining = Math.floor(remaining / 128);
      }
    }
    return patched;
  }

  function getSabrStartup(expected = null) {
    try {
      if (!(CONFIG.enabled && CONFIG.stripping)) return null;
      const page = new URL(window.location.href);
      if (!['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(page.hostname) || page.pathname !== '/watch') return null;
      const videoId = page.searchParams.get('v');
      if (isTier12Owned(videoId)) return null;
      const player = document.querySelector('#movie_player');
      const video = player?.querySelector('video');
      const response = player?.getPlayerResponse?.();
      if (!videoId || response?.videoDetails?.videoId !== videoId || response.playabilityStatus?.status !== 'OK') return null;
      if (response.videoDetails.isLive || response.videoDetails.isLiveContent || response.videoDetails.isPostLiveDvr) return null;
      const logo = document.querySelector('a#logo[title]');
      if (/premium/i.test(logo?.getAttribute('title') || '') ||
          _ytInitialData?.topbar?.desktopTopbarRenderer?.logo?.topbarLogoRenderer?.iconImage?.iconType === 'YOUTUBE_PREMIUM_LOGO') return null;
      if (expected && (sabrRecovery !== expected || expected.navigation !== sabrNavigation || expected.videoId !== videoId || expected.player !== player)) return null;
      if (!sabrRecovery || sabrRecovery.videoId !== videoId || sabrRecovery.player !== player) {
        sabrRecovery = { navigation: sabrNavigation, videoId, player, retried: false, patches: 0, played: false, requestUntil: 0, playlistRestores: 0 };
      }
      const state = sabrRecovery;
      if (!video || state.played) return null;
      const requestedStart = response.playerConfig?.playbackStartConfig?.startSeconds;
      const startSeconds = Number.isFinite(requestedStart) && requestedStart >= 0 ? requestedStart : 0;
      // A pre-start seek can expose currentTime=startSeconds at HAVE_NOTHING.
      if ((video.currentTime > 1 && Math.abs(video.currentTime - startSeconds) > 1) ||
          video.readyState >= 2 || video.buffered?.length > 0) {
        state.played = true;
        return null;
      }
      // The first SABR request can start while cued (5), before buffering (3).
      // Rejecting it here loses the response carrying the initial ad backoff.
      if (video.readyState !== 0 || ![-1, 3, 5].includes(player.getPlayerState?.()) ||
          player.classList?.contains('ad-showing') || player.classList?.contains('ad-interrupting')) return null;
      return state;
    } catch (_) { return null; }
  }

  function restoreSabrPlaylist(state) {
    try {
      const page = new URL(window.location.href);
      if (sabrRecovery !== state || state.navigation !== sabrNavigation || !state.playlist || state.playlistRestores >= 2 ||
          !(CONFIG.enabled && CONFIG.stripping) || Date.now() > state.requestUntil ||
          page.searchParams.get('v') !== state.videoId || page.searchParams.get('list') !== state.playlist.id) return;
      if (state.player.getPlaylistId?.() === state.playlist.id) return;
      state.playlistRestores++;
      state.playlist.manager.setPlaylistData(state.playlist.data);
      state.playlist.manager.setPlayerPlaybackControlData({ playlistPanelRenderer: state.playlist.data });
    } catch (_) {}
  }

  function retrySabrSession(state) {
    if (state.retried || !getSabrStartup(state)) return;
    const player = state.player;
    if (typeof player.cancelPlayback !== 'function' || typeof player.loadVideoById !== 'function') return;
    try {
      const page = new URL(window.location.href);
      const list = page.searchParams.get('list');
      if (list) {
        const manager = document.querySelector('yt-playlist-manager');
        const data = manager?.getPlaylistData?.();
        // A retry must not silently turn a radio/playlist session into a single video.
        if (!data || typeof manager.setPlaylistData !== 'function' || typeof manager.setPlayerPlaybackControlData !== 'function') return;
        state.playlist = { id: list, manager, data: _nativeJSONParse(JSON.stringify(data)) };
      }
      const start = player.getPlayerResponse?.()?.playerConfig?.playbackStartConfig?.startSeconds;
      state.startSeconds = Number.isFinite(start) && start >= 0 ? start : 0;
      state.retried = true;
      // Let the shortened backoff succeed first. Cancel only if still stalled,
      // then reload immediately; never temporarily replace the player's methods.
      window.setTimeout(() => {
        if (!getSabrStartup(state)) return;
        try {
          const data = player.getVideoData?.();
          if (data) data.isInlinePlaybackNoAd = true;
          state.requestUntil = Date.now() + 5000;
          player.cancelPlayback();
          player.loadVideoById(state.videoId, state.startSeconds);
          restoreSabrPlaylist(state);
        } catch (_) { state.requestUntil = 0; }
      }, 1000);
    } catch (_) {}
  }

  function sabrPlayerRequestState(url) {
    const state = sabrRecovery;
    if (!state || !state.requestUntil || Date.now() > state.requestUntil ||
        !(CONFIG.enabled && CONFIG.stripping)) return null;
    if (isTier12Owned(state.videoId)) return null;
    try {
      const target = new URL(url, getCurrentLocationInfo().href);
      if (!isYouTubeHost(target.hostname) || target.pathname !== '/youtubei/v1/player' ||
          new URL(getCurrentLocationInfo().href).searchParams.get('v') !== state.videoId) return null;
      return state;
    } catch (_) { return null; }
  }

  function prepareSabrPlayerBody(url, body) {
    const state = sabrPlayerRequestState(url);
    if (!state || typeof body !== 'string' || body.length > 1000000) return body;
    try {
      const data = _nativeJSONParse(body);
      if (data.videoId !== state.videoId || !data.playbackContext?.contentPlaybackContext) return body;
      data.playbackContext.contentPlaybackContext.isInlinePlaybackNoAd = true;
      // Experimental WEB player context from uAssets. The inline hint alone
      // can still receive another ad backoff on the fresh session.
      // https://github.com/uBlockOrigin/uAssets/blob/master/filters/experimental.txt
      if (data.context?.client?.clientName === 'WEB') data.params = 'eAFgAQ';
      return JSON.stringify(data);
    } catch (_) { return body; }
  }

  async function prepareSabrFetchBody(url, body, headers, ownedStream = false) {
    const state = sabrPlayerRequestState(url);
    if (!state || (!ownedStream && typeof body?.getReader === 'function')) return body;
    let reader, timer, expired = false;
    try {
      if (new Headers(headers).get('content-encoding')?.toLowerCase() !== 'gzip') {
        return prepareSabrPlayerBody(url, body);
      }
      if (typeof DecompressionStream !== 'function' || typeof CompressionStream !== 'function') return body;
      // Current WEB player requests are gzip-compressed before fetch. Bound
      // both encoded and decoded bodies, retaining the caller's original on failure.
      const read = async stream => {
        if (expired) throw new Error('Expired player request');
        reader = stream.getReader();
        const chunks = [];
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (expired) throw new Error('Expired player request');
          if (done) break;
          size += value.length;
          if (size > 1000000) throw new Error('Oversized player request');
          chunks.push(value);
        }
        reader.releaseLock();
        reader = null;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        return bytes;
      };
      const prepare = async () => {
        const compressed = await read(new Response(body).body);
        const decoded = await read(new Response(compressed).body.pipeThrough(new DecompressionStream('gzip')));
        const text = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
        const prepared = prepareSabrPlayerBody(url, text);
        if (prepared === text) return body;
        const encoded = await read(new Response(prepared).body.pipeThrough(new CompressionStream('gzip')));
        return sabrPlayerRequestState(url) === state ? encoded : body;
      };
      return await Promise.race([
        prepare(),
        new Promise(resolve => { timer = window.setTimeout(() => { expired = true; resolve(body); }, 200); })
      ]);
    } catch (_) { return body; }
    finally {
      expired = true;
      if (timer !== undefined) window.clearTimeout(timer);
      if (reader) reader.cancel().catch(() => {});
    }
  }

  function sabrRequestState(url) {
    try {
      const target = new URL(url);
      if (target.protocol !== 'https:' || !target.hostname.endsWith('.googlevideo.com') ||
          target.pathname !== '/videoplayback' || target.searchParams.get('sabr') !== '1') return null;
      const currentVid = new URL(getCurrentLocationInfo().href).searchParams.get('v');
      if (isTier12Owned(currentVid)) return null;
      const state = getSabrStartup();
      return state && state.patches < 2 ? state : null;
    } catch (_) { return null; }
  }

  async function recoverSabrResponse(response, state) {
    if (!response.ok || !response.body || !getSabrStartup(state) || state.patches >= 2) return response;
    let reader;
    let timeout;
    try {
      // Inspect a clone with both a size and time bound. The original response
      // remains usable on unknown framing, normal media, cancellation, or errors.
      reader = response.clone().body.getReader();
      const chunks = [];
      let total = 0;
      const read = async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            const bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
            return bytes;
          }
          total += value.length;
          if (total >= SABR_CONTROL_LIMIT) return null;
          chunks.push(value);
        }
      };
      const bytes = await Promise.race([
        read(),
        new Promise(resolve => { timeout = window.setTimeout(() => resolve(null), 100); })
      ]);
      if (!bytes || !getSabrStartup(state) || state.patches >= 2) return response;
      const patched = patchSabrBackoff(bytes);
      if (!patched) return response;
      const result = new Response(patched, { status: response.status, statusText: response.statusText, headers: response.headers });
      for (const key of ['url', 'type', 'redirected']) {
        Object.defineProperty(result, key, { value: response[key], configurable: true });
      }
      state.patches++;
      retrySabrSession(state);
      // No consumer will read the original branch after returning patched bytes.
      response.body.cancel().catch(() => {});
      return result;
    } catch (_) { return response; }
    finally {
      if (timeout !== undefined) window.clearTimeout(timeout);
      if (reader) reader.cancel().catch(() => {});
    }
  }

  const YT_API_PATHS = [
    '/youtubei/v1/player',
    '/youtubei/v1/next',
    '/youtubei/v1/browse',
    '/youtubei/v1/search',
    '/youtubei/v1/reel',
  ];

  async function handleGetWatchFetch(self, input, init, isReq) {
    let payload = null;
    let reqHeaders = null;
    try {
      reqHeaders = new Headers(init?.headers ?? (isReq ? input.headers : undefined));
      payload = await decodeRequestPayload(init?.body, isReq ? input : null, reqHeaders.get('Content-Encoding'));
    } catch (_) {
      return _nativeFetch.call(self, input, init);
    }

    const playerReq = payload?.playerRequest;
    const videoId = playerReq?.videoId;
    if (!playerReq || typeof playerReq !== 'object' || typeof videoId !== 'string') {
      return _nativeFetch.call(self, input, init);
    }

    const clientName = payload.context?.client?.clientName;
    if (clientName && clientName !== 'WEB') {
      return _nativeFetch.call(self, input, init);
    }

    const stripFallbackGetWatch = async (origRes) => {
      try {
        const items = await parseResponseJsonNative(origRes.clone());
        if (!Array.isArray(items)) return origRes;
        const stats = createPayloadStats();
        let modified = false;
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          if (stripAdFields(item, stats)) modified = true;
          if (item.playerResponse && stripAdFields(item.playerResponse, stats)) modified = true;
          if (stripResponseAds(item, stats)) modified = true;
        }
        finishPayloadStats(stats);
        if (!modified) return origRes;
        return new Response(_nativeJSONStringify(items), {
          status: origRes.status,
          statusText: origRes.statusText,
          headers: buildRewrittenJsonHeaders(origRes.headers, true)
        });
      } catch (_) {
        return origRes;
      }
    };

    if (embedFailedVideoIds.has(videoId) && creatorFailedVideoIds.has(videoId)) {
      setActiveStreamTier(videoId, 'web');
      watchOverrideStats.getWatchFallbacks++;
      watchOverrideStats.lastVideoId = videoId;
      watchOverrideStats.lastMode = 'get-watch-fallback';
      const origRes = await _nativeFetch.call(self, input, init);
      return CONFIG.enabled && CONFIG.stripping ? stripFallbackGetWatch(origRes) : origRes;
    }

    const payloadVd =
      (typeof payload.context?.client?.visitorData === 'string' && payload.context.client.visitorData) ||
      reqHeaders.get('X-Goog-Visitor-Id') ||
      cachedVisitorData;
    if (payloadVd && !cachedVisitorData) {
      cachedVisitorData = payloadVd;
    }
    if (typeof payload.context?.client?.clientVersion === 'string' && payload.context.client.clientVersion) {
      cachedClientVersion = payload.context.client.clientVersion;
    }
    const sts = playerReq.playbackContext?.contentPlaybackContext?.signatureTimestamp;
    if (typeof sts === 'number' && Number.isFinite(sts)) {
      cachedSts = sts;
    }

    const origWatchPromise = _nativeFetch.call(self, input, init);

    const embedInitBase = { headers: reqHeaders };
    for (const key of ['credentials', 'mode', 'cache', 'redirect', 'referrerPolicy', 'integrity', 'keepalive', 'signal']) {
      const value = init && key in init ? init[key] : isReq ? input[key] : undefined;
      if (value !== undefined) {
        embedInitBase[key] = value;
      }
    }

    const embedPromise = (async () => {
      const playerPayload = { ...playerReq, context: payload.context };
      let lastStatus = '';

      if (!embedFailedVideoIds.has(videoId)) {
        try {
          let ehfInfo = await ensureEncryptedHostFlags(payloadVd);
          if (ehfInfo) {
            let embedReq = buildEmbedPlayerRequest(WATCH_PLAYER_API_URL, embedInitBase, playerPayload, ehfInfo);
            let res = await _nativeFetch.call(window, embedReq.url, embedReq.init);
            let data = null;
            let status = '';
            if (res.ok) {
              data = await parseResponseJsonNative(res);
              status = data?.playabilityStatus?.status || '';

              if (status === 'ERROR' && !ehfInfo.fresh) {
                const refreshed = await ensureEncryptedHostFlags(payloadVd, { forceRefresh: true });
                if (refreshed) {
                  watchOverrideStats.spaEhfRetries++;
                  ehfInfo = refreshed;
                  embedReq = buildEmbedPlayerRequest(WATCH_PLAYER_API_URL, embedInitBase, playerPayload, refreshed);
                  res = await _nativeFetch.call(window, embedReq.url, embedReq.init);
                  if (res.ok) {
                    data = await parseResponseJsonNative(res);
                    status = data?.playabilityStatus?.status || '';
                  } else {
                    data = null;
                    status = '';
                  }
                }
              }
            }

            if (status === 'OK') {
              return { status: 'OK', source: 'embed', data };
            }
            embedFailedVideoIds.add(videoId);
            lastStatus = status || (res.ok ? 'UNKNOWN' : `HTTP_${res.status}`);
          }
        } catch (err) {
          if (DEBUG) console.debug('[Chroma] get_watch embed override fetch failed:', err);
          lastStatus = lastStatus || 'ERROR';
        }
      }

      if (!creatorFailedVideoIds.has(videoId)) {
        try {
          const authInfo = await getCreatorAuthHeaders(reqHeaders);
          if (authInfo) {
            const creatorReq = buildCreatorPlayerRequest(WATCH_PLAYER_API_URL, embedInitBase, playerPayload, authInfo);
            const cRes = await _nativeFetch.call(window, creatorReq.url, creatorReq.init);
            if (cRes.ok) {
              const cData = await parseResponseJsonNative(cRes);
              const cStatus = cData?.playabilityStatus?.status || '';
              if (cStatus === 'OK' && Boolean(cData?.streamingData)) {
                return { status: 'OK', source: 'creator', data: cData };
              }
              creatorFailedVideoIds.add(videoId);
              lastStatus = cStatus || lastStatus || 'UNKNOWN';
            } else {
              creatorFailedVideoIds.add(videoId);
              lastStatus = lastStatus || 'ERROR';
            }
          }
        } catch (err) {
          if (DEBUG) console.debug('[Chroma] get_watch creator override fetch failed:', err);
          lastStatus = lastStatus || 'ERROR';
        }
      }

      return { status: lastStatus || 'UNKNOWN', source: 'fallback', data: null };
    })();

    const [origRes, embedOutcome] = await Promise.all([origWatchPromise, embedPromise]);
    if (!isWatchOverrideEnabled()) return origRes;
    if (!embedOutcome || embedOutcome.status !== 'OK' || !embedOutcome.data) {
      setActiveStreamTier(videoId, 'web');
      watchOverrideStats.getWatchFallbacks++;
      watchOverrideStats.lastVideoId = videoId;
      watchOverrideStats.lastMode = 'get-watch-fallback';
      watchOverrideStats.lastStatus = embedOutcome?.status || 'ERROR';
      return CONFIG.enabled && CONFIG.stripping ? stripFallbackGetWatch(origRes) : origRes;
    }

    try {
      const items = await parseResponseJsonNative(origRes.clone());
      if (!Array.isArray(items)) return origRes;
      let replaced = false;
      const nextItems = items.map(item => {
        if (!item || typeof item !== 'object') return item;
        const nextItem = { ...item };
        if (item.playerResponse && typeof item.playerResponse === 'object') {
          replaced = true;
          nextItem.playerResponse = mergeEmbedResponse(item.playerResponse, embedOutcome.data);
        }
        if (item.watchNextResponse && typeof item.watchNextResponse === 'object') {
          stripResponseAds(nextItem.watchNextResponse);
        }
        return nextItem;
      });
      if (!replaced) return origRes;

      setActiveStreamTier(videoId, embedOutcome.source);
      emitStatsEvent(YOUTUBE_PAYLOAD_MODIFIED);

      if (embedOutcome.source === 'creator') {
        watchOverrideStats.getWatchCreatorHits++;
        watchOverrideStats.lastMode = 'get-watch-creator';
      } else {
        watchOverrideStats.getWatchEmbedHits++;
        watchOverrideStats.lastMode = 'get-watch-embed';
      }
      watchOverrideStats.lastVideoId = videoId;
      watchOverrideStats.lastStatus = 'OK';
      return new Response(_nativeJSONStringify(nextItems), {
        status: origRes.status,
        statusText: origRes.statusText,
        headers: buildRewrittenJsonHeaders(origRes.headers, true)
      });
    } catch (_) {
      return origRes;
    }
  }

  async function trySpaPlayerOverride(self, input, init, isReq) {
    let payload = null;
    let reqHeaders = null;
    try {
      reqHeaders = new Headers(init?.headers ?? (isReq ? input.headers : undefined));
      payload = await decodeRequestPayload(init?.body, isReq ? input : null, reqHeaders.get('Content-Encoding'));
    } catch (_) {
      return null;
    }

    if (!payload || typeof payload !== 'object' || typeof payload.videoId !== 'string') {
      return null;
    }

    const clientName = payload.context?.client?.clientName;
    if (clientName && clientName !== 'WEB') {
      return null;
    }

    if (isShortsPlayerRequest(payload)) {
      return null;
    }

    const videoId = payload.videoId;
    if (embedFailedVideoIds.has(videoId) && creatorFailedVideoIds.has(videoId)) {
      setActiveStreamTier(videoId, 'web');
      watchOverrideStats.spaFallbacks++;
      watchOverrideStats.lastVideoId = videoId;
      watchOverrideStats.lastMode = 'web-fallback';
      return null;
    }

    const payloadVd =
      (typeof payload.context?.client?.visitorData === 'string' && payload.context.client.visitorData) ||
      reqHeaders.get('X-Goog-Visitor-Id') ||
      cachedVisitorData;
    if (payloadVd && !cachedVisitorData) {
      cachedVisitorData = payloadVd;
    }
    if (typeof payload.context?.client?.clientVersion === 'string' && payload.context.client.clientVersion) {
      cachedClientVersion = payload.context.client.clientVersion;
    }
    const sts = payload.playbackContext?.contentPlaybackContext?.signatureTimestamp;
    if (typeof sts === 'number' && Number.isFinite(sts)) {
      cachedSts = sts;
    }

    let status = '';
    if (!embedFailedVideoIds.has(videoId)) {
      try {
        let ehfInfo = await ensureEncryptedHostFlags(payloadVd);
        if (ehfInfo) {
          let embedReq = buildEmbedPlayerRequest(input, init, payload, ehfInfo);
          let response = await _nativeFetch.call(self, embedReq.url, embedReq.init);
          if (!response.ok) {
            status = `HTTP_${response.status}`;
            embedFailedVideoIds.add(videoId);
          } else {
            try {
              const data = await parseResponseJsonNative(response.clone());
              status = data?.playabilityStatus?.status || '';
            } catch (_) {
              if (!isWatchOverrideEnabled()) return null;
              setActiveStreamTier(videoId, 'embed');
              return response;
            }

            if (status === 'ERROR' && !ehfInfo.fresh) {
              const refreshed = await ensureEncryptedHostFlags(payloadVd, { forceRefresh: true });
              if (refreshed) {
                watchOverrideStats.spaEhfRetries++;
                ehfInfo = refreshed;
                embedReq = buildEmbedPlayerRequest(input, init, payload, refreshed);
                response = await _nativeFetch.call(self, embedReq.url, embedReq.init);
                if (!response.ok) {
                  status = `HTTP_${response.status}`;
                } else {
                  try {
                    const retryData = await parseResponseJsonNative(response.clone());
                    status = retryData?.playabilityStatus?.status || '';
                  } catch (_) {
                    if (!isWatchOverrideEnabled()) return null;
                    setActiveStreamTier(videoId, 'embed');
                    return response;
                  }
                }
              }
            }

            if (status === 'OK') {
              if (!isWatchOverrideEnabled()) return null;
              setActiveStreamTier(videoId, 'embed');
              emitStatsEvent(YOUTUBE_PAYLOAD_MODIFIED);
              watchOverrideStats.lastVideoId = videoId;
              watchOverrideStats.lastStatus = 'OK';
              watchOverrideStats.spaEmbedHits++;
              watchOverrideStats.lastMode = 'embed';
              return response;
            }

            embedFailedVideoIds.add(videoId);
          }
        }
      } catch (err) {
        if (DEBUG) console.debug('[Chroma] SPA embed player fetch failed:', err);
        status = status || 'ERROR';
      }
    }

    if (!creatorFailedVideoIds.has(videoId)) {
      try {
        const authInfo = await getCreatorAuthHeaders(reqHeaders);
        if (authInfo) {
          const creatorReq = buildCreatorPlayerRequest(input, init, payload, authInfo);
          const creatorRes = await _nativeFetch.call(self, creatorReq.url, creatorReq.init);
          if (creatorRes.ok) {
            const cData = await parseResponseJsonNative(creatorRes.clone());
            const cStatus = cData?.playabilityStatus?.status || '';
            if (cStatus === 'OK' && Boolean(cData?.streamingData)) {
              if (!isWatchOverrideEnabled()) return null;
              setActiveStreamTier(videoId, 'creator');
              emitStatsEvent(YOUTUBE_PAYLOAD_MODIFIED);
              watchOverrideStats.lastVideoId = videoId;
              watchOverrideStats.lastStatus = 'OK';
              watchOverrideStats.spaCreatorHits++;
              watchOverrideStats.lastMode = 'creator';
              return creatorRes;
            }
            creatorFailedVideoIds.add(videoId);
            status = cStatus || status;
          } else {
            creatorFailedVideoIds.add(videoId);
          }
        }
      } catch (err) {
        if (DEBUG) console.debug('[Chroma] SPA creator player fetch failed:', err);
      }
    }

    setActiveStreamTier(videoId, 'web');
    watchOverrideStats.lastVideoId = videoId;
    watchOverrideStats.lastStatus = status || 'UNKNOWN';
    watchOverrideStats.spaFallbacks++;
    watchOverrideStats.lastMode = 'web-fallback';
    return null;
  }

  // Fetch wrapper — handles 3-tier /watch server-side ad-free playback,
  // Brave SABR Tier-3 recovery, and strips ad fields from remaining YouTube API responses.
  window.fetch = function fetch(...args) {
    const self = this;
    return (async () => {
      const input = args[0];
      const init = args[1];
      const isReq = isRequestInstance(input);
      const url = requestUrl(input);
      const method = (init?.method || (isReq ? input.method : 'GET')).toUpperCase();
      const overrideEnabled = isWatchOverrideEnabled();

      if (overrideEnabled && method === 'POST' && isGetWatchApiUrl(url)) {
        return handleGetWatchFetch(self, input, init, isReq);
      }

      if (overrideEnabled && method === 'POST' && isPlayerApiUrl(url) && !sabrPlayerRequestState(url)) {
        const overrideRes = await trySpaPlayerOverride(self, input, init, isReq);
        if (overrideRes) {
          return overrideRes;
        }
      }

      if (args[1]?.body) {
        const headers = args[1].headers ?? args[0]?.headers;
        const body = await prepareSabrFetchBody(url, args[1].body, headers);
        if (body !== args[1].body) args[1] = { ...args[1], body };
      } else if (CONFIG.enabled && CONFIG.stripping && sabrRecovery?.requestUntil >= Date.now() &&
          url.includes('/youtubei/v1/player') && isRequestInstance(args[0])) {
        try {
          const headers = new Headers(args[1]?.headers ?? args[0].headers);
          const body = headers.get('content-encoding')?.toLowerCase() === 'gzip'
            ? args[0].clone().body : await args[0].clone().text();
          const prepared = await prepareSabrFetchBody(url, body, headers, true);
          if (prepared !== body) args[0] = new Request(args[0], { body: prepared });
        } catch (_) {} // A consumed/uncloneable request follows native fetch semantics.
      }
      const sabrState = sabrRequestState(url);
      const response = await _nativeFetch.apply(self, args);
      if (!(CONFIG.enabled && CONFIG.stripping)) return response;

      if (sabrState) return recoverSabrResponse(response, sabrState);
      if (YT_API_PATHS.some(p => url.includes(p))) {
        try {
          const clone = response.clone();
          const json = await clone.json();
          const modified = cleanYoutubePayload(json);
          if (modified) {
            return new Response(_nativeJSONStringify(json), {
              status: response.status,
              statusText: response.statusText,
              headers: buildRewrittenJsonHeaders(response.headers),
            });
          }
        } catch (_) {}
      }
      return response;
    })();
  };
  try {
    Object.defineProperty(window.fetch, 'length', {
      value: typeof _nativeFetch?.length === 'number' ? _nativeFetch.length : 1,
      configurable: true
    });
  } catch (_) {}
  // Save reference before YouTube's scripts re-wrap window.fetch, so the
  // toString spoof can map our wrapper even after it's no longer the outermost fetch.
  const _ourFetch = window.fetch;

  const _xhrRespTextDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
  const _xhrRespDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
  const _canInterceptXhrGetters = Boolean(
    _xhrRespTextDesc && typeof _xhrRespTextDesc.get === 'function' && _xhrRespTextDesc.configurable !== false &&
    _xhrRespDesc && typeof _xhrRespDesc.get === 'function' && _xhrRespDesc.configurable !== false
  );
  let _wrappedRespTextGet = null;
  let _wrappedRespGet = null;

  if (_canInterceptXhrGetters) {
    const stripXhrText = (xhr, origText) => {
      const cache = xhr._chromaStrippedCache;
      if (cache && cache.computedText) return cache.text;
      let nextText = origText;
      try {
        if (origText && mightContainYoutubeAdPayloadSignal(origText)) {
          const json = _nativeJSONParse(origText);
          if (cleanYoutubePayload(json)) {
            nextText = JSON.stringify(json);
          }
        }
      } catch (_) {}
      xhr._chromaStrippedCache = { ...(cache || {}), computedText: true, text: nextText };
      return nextText;
    };

    const stripXhrJson = (xhr, origJson) => {
      const cache = xhr._chromaStrippedCache;
      if (cache && cache.computedJson) return cache.modified ? cache.json : origJson;
      let nextJson = origJson;
      let modified = false;
      try {
        if (origJson && typeof origJson === 'object') {
          const serialized = JSON.stringify(origJson);
          if (serialized && mightContainYoutubeAdPayloadSignal(serialized)) {
            const cloned = _nativeJSONParse(serialized);
            if (cleanYoutubePayload(cloned)) {
              nextJson = cloned;
              modified = true;
            }
          }
        }
      } catch (_) {}
      xhr._chromaStrippedCache = { ...(cache || {}), computedJson: true, modified, json: nextJson };
      return modified ? nextJson : origJson;
    };

    _wrappedRespTextGet = function responseText() {
      const origText = _xhrRespTextDesc.get.call(this);
      if (this.readyState !== 4 || !this._chromaShouldStrip) return origText;
      const rt = this.responseType;
      if (rt && rt !== '' && rt !== 'text') return origText;
      return stripXhrText(this, origText);
    };

    _wrappedRespGet = function response() {
      const origResp = _xhrRespDesc.get.call(this);
      if (this.readyState !== 4 || !this._chromaShouldStrip) return origResp;
      const rt = this.responseType;
      if (rt === 'json') return stripXhrJson(this, origResp);
      if (!rt || rt === '' || rt === 'text') return stripXhrText(this, _xhrRespTextDesc.get.call(this));
      return origResp;
    };

    try {
      Object.defineProperty(XMLHttpRequest.prototype, 'responseText', {
        ..._xhrRespTextDesc,
        get: _wrappedRespTextGet
      });
      Object.defineProperty(XMLHttpRequest.prototype, 'response', {
        ..._xhrRespDesc,
        get: _wrappedRespGet
      });
    } catch (_) {}
  }

  // XHR wrapper — saves the request URL so the send wrapper can check it.
  // The beacon suppression IIFE (below) captures this as its _origOpen, giving the
  // correct chain: beacon suppression → this wrapper → native open.
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    if (this._chromaResponseOverridden) {
      delete this.responseText;
      delete this.response;
      this._chromaResponseOverridden = false;
    }
    this._chromaStrippedCache = null;
    this._chromaYTUrl = String(url);
    this._chromaShouldStrip = false;
    if (!_canInterceptXhrGetters && !this._chromaReadyStateHooked && typeof this.addEventListener === 'function') {
      this._chromaReadyStateHooked = true;
      this.addEventListener('readystatechange', function() {
        if (this.readyState !== 4 || !this._chromaShouldStrip) return;
        try {
          const rt = this.responseType;
          if (rt && rt !== '' && rt !== 'text' && rt !== 'json') return;
          const text = rt === 'json' ? JSON.stringify(this.response) : this.responseText;
          if (!text || !mightContainYoutubeAdPayloadSignal(text)) return;
          const json = _nativeJSONParse(text);
          const modified = cleanYoutubePayload(json);
          if (modified) {
            this._chromaResponseOverridden = true;
            if (rt === 'json') {
              Object.defineProperty(this, 'response', {
                value: json,
                writable: false,
                configurable: true
              });
            } else {
              const stripped = JSON.stringify(json);
              Object.defineProperty(this, 'responseText', { value: stripped, writable: false, configurable: true });
              Object.defineProperty(this, 'response', {
                value: stripped,
                writable: false,
                configurable: true
              });
            }
          }
        } catch (_) {}
      });
    }
    return _nativeXHROpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function(...args) {
    const url = this._chromaYTUrl || '';
    if (args.length) args[0] = prepareSabrPlayerBody(url, args[0]);
    this._chromaShouldStrip = Boolean(
      CONFIG.enabled && CONFIG.stripping && YT_API_PATHS.some(p => url.includes(p))
    );
    return _nativeXHRSend.apply(this, args);
  };

  function isOwnedCleanPlayerResponse(pr) {
    const vid = pr && typeof pr === 'object' ? pr?.videoDetails?.videoId : '';
    return typeof vid === 'string' && vid.length > 0 && isTier12Owned(vid) && !hasWatchPlayerAds(pr);
  }

  // JSON.parse catch-all — strips ad fields from every parsed object regardless of
  // how the bytes arrived (worker-side processing, batched RPC, etc.).
  // Preserves adBreakHeartbeatParams on Tier-1/2-owned player responses.
  JSON.parse = function(text, reviver) {
    const result = _nativeJSONParse.call(this, text, reviver);
    if (!(CONFIG.enabled && CONFIG.stripping)) return result;
    if (!mightContainYoutubeAdPayloadSignal(text)) return result;
    try {
      if (result && typeof result === 'object') {
        if (Array.isArray(result)) {
          if (result.some(item => item && typeof item === 'object' && isOwnedCleanPlayerResponse(item.playerResponse))) {
            const stats = createPayloadStats();
            for (const item of result) {
              if (!item || typeof item !== 'object') continue;
              const pr = item.playerResponse;
              const prOwned = isOwnedCleanPlayerResponse(pr);
              stripAdFields(item, stats);
              if (pr && !prOwned) stripAdFields(pr, stats);
              if (item.watchNextResponse) stripResponseAds(item.watchNextResponse, stats);
            }
            finishPayloadStats(stats);
            return result;
          }
        } else if (isOwnedCleanPlayerResponse(result)) {
          return result;
        } else if (isOwnedCleanPlayerResponse(result.playerResponse)) {
          const stats = createPayloadStats();
          stripAdFields(result, stats);
          if (result.watchNextResponse) stripResponseAds(result.watchNextResponse, stats);
          finishPayloadStats(stats);
          return result;
        }
        cleanYoutubePayload(result);
      }
    } catch (_) {}
    return result;
  };

  // Integrity Layer: resolve the secure bridge lazily so a late handshake still
  // upgrades future DOM/timer work to the pristine API cache.
  const FALLBACK_API = {
    querySelector: (s) => document.querySelector(s),
    setInterval: (fn, delay) => window.setInterval(fn, delay),
    clearInterval: (id) => window.clearInterval(id),
    addDocEventListener: (evt, cb, opts) => document.addEventListener(evt, cb, opts)
  };

  const getBridgeApi = () => window.__CHROMA_INTERNAL__ && window.__CHROMA_INTERNAL__.api;
  const getBridgeConfig = () => window.__CHROMA_INTERNAL__ && window.__CHROMA_INTERNAL__.config;
  const getBridgeRevision = () => window.__CHROMA_INTERNAL__ && window.__CHROMA_INTERNAL__.revision;
  let lastBridgeRevision = -1;
  function rememberBridgeRevision() {
    const revision = getBridgeRevision();
    if (Number.isSafeInteger(revision) && revision >= 0) lastBridgeRevision = revision;
  }
  const API = new Proxy(FALLBACK_API, {
    get(target, key) {
      const bridgeApi = getBridgeApi();
      return (bridgeApi && bridgeApi[key]) || target[key];
    }
  });

  const safeQuery = (s) => API.querySelector(s);
  const safeSetInterval = (f, t) => {
    const api = getBridgeApi() || FALLBACK_API;
    return { api, id: api.setInterval(f, t) };
  };
  const safeClearInterval = (timer) => {
    if (!timer) return;
    const api = timer.api || getBridgeApi() || FALLBACK_API;
    api.clearInterval(Object.prototype.hasOwnProperty.call(timer, 'id') ? timer.id : timer);
  };

  // ─── ACTIVEVIEW / PTRACKING BEACON SUPPRESSION ─────
  // Suppresses activeview and ptracking beacons when no ad session is active,
  // preventing post-session observer floods. When Ad Acceleration is enabled,
  // inspects the live player DOM so beacons fire normally during active ads.
  function isAdPlaybackActiveForBeacons() {
    if (!CONFIG.acceleration) return false;
    try {
      return Boolean(
        safeQuery('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting') ||
        safeQuery('.video-ads video, .ytp-ad-module video')
      );
    } catch (_) {
      return false;
    }
  }

  (function() {
    const _origOpen = XMLHttpRequest.prototype.open;

    XMLHttpRequest.prototype.open = function(method, url) {
      this._chromaSuppressed = false;
      if (CONFIG.enabled &&
          (CONFIG.stripping || CONFIG.acceleration) &&
          typeof url === 'string' &&
          !isAdPlaybackActiveForBeacons() &&
          (url.includes('/pcs/activeview') || url.includes('/ptracking'))) {
        this._chromaSuppressed = true;
        return;
      }
      return _origOpen.apply(this, arguments);
    };

    const _origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function() {
      if (this._chromaSuppressed) return;
      return _origSend.apply(this, arguments);
    };
  })();

  // ─── TOSTRING SPOOFING ─────
  // Placed after beacon suppression so the Map captures the final XHR wrappers,
  // not the intermediate stripping wrappers that beacon suppression overlays.
  // fetch is omitted — YouTube's own scripts re-wrap window.fetch after document_start,
  // so we can't make their outer wrapper appear native (nor do we need to).
  (function() {
    const _targets = new Map([
      [_ourFetch,                       'function fetch() { [native code] }'],
      [XMLHttpRequest.prototype.open,   'function open() { [native code] }'],
      [XMLHttpRequest.prototype.send,   'function send() { [native code] }'],
      [JSON.parse,                      'function parse() { [native code] }'],
    ]);
    if (_wrappedRespTextGet) {
      _targets.set(_wrappedRespTextGet, 'function get responseText() { [native code] }');
    }
    if (_wrappedRespGet) {
      _targets.set(_wrappedRespGet, 'function get response() { [native code] }');
    }

    const _spoof = {
      toString() {
        if (_targets.has(this)) return _targets.get(this);
        if (typeof _nativeToString !== 'function') return '';
        try {
          return _nativeToString.call(this);
        } catch (err) {
          if (typeof Error === 'function' && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, _spoof); } catch (_) {}
          }
          throw err;
        }
      }
    }.toString;

    const _nativeLabel = typeof _nativeToString === 'function'
      ? _nativeToString.call(_nativeToString)
      : 'function toString() { [native code] }';
    _targets.set(_spoof, _nativeLabel);

    try {
      Object.defineProperty(Function.prototype, 'toString', {
        value: _spoof,
        writable: true,
        configurable: true
      });
    } catch (_) {
      try { Function.prototype.toString = _spoof; } catch (__) {}
    }
  })();

  // ─── NAVIGATION & EVENT HANDLERS ─────
  API.addDocEventListener('yt-navigate-start', (event) => {
    watchNavigation++;
    sabrNavigation++;
    sabrRecovery = null;
    pendingInitial = null;
    const targetVid = event?.detail?.endpoint?.watchEndpoint?.videoId || '';
    if (!targetVid || activeStreamTier.videoId !== targetVid) {
      setActiveStreamTier('', 'web');
    }
  });
  API.addDocEventListener('playing', event => {
    if (sabrRecovery && event.target === sabrRecovery.player.querySelector('video')) sabrRecovery.played = true;
  }, true);
  API.addDocEventListener('yt-page-data-updated', () => {
    if (sabrRecovery) restoreSabrPlaylist(sabrRecovery);
  });

  API.addDocEventListener('__CHROMA_CONFIG_UPDATE__', () => {
    const revision = getBridgeRevision();
    if (!Number.isSafeInteger(revision) || revision <= lastBridgeRevision) return;
    const bridgeConfig = getBridgeConfig();
    if (!bridgeConfig) return;
    applyConfig(bridgeConfig);
    lastBridgeRevision = revision;
    reconcileInitialPayloads();

    if (DEBUG) console.log('[Chroma] YouTube handler updated config:', CONFIG);
  });

  function init() {
    // 1. Initial check (might be ready if script is deferred or loaded slowly)
    const hasInitialConfig = !!getBridgeConfig();
    if (hasInitialConfig) {
      // SECURITY: Handshake Configuration Validation
      applyConfig(getBridgeConfig());
      rememberBridgeRevision();
      reconcileInitialPayloads();
    } else {
      // Safety Fallback: Poll for isolated-world sentinel before activating.
      let _pollCount = 0;
      const _pollId = safeSetInterval(() => {
        const config = getBridgeConfig();
        _pollCount++;

        if (config) {
          safeClearInterval(_pollId);
          applyConfig(config);
          rememberBridgeRevision();
          reconcileInitialPayloads();
        } else if (_pollCount >= 40) {
          safeClearInterval(_pollId);
        }
      }, 50); // Polling frequency (50ms) for initialization check
    }
  }

  init();

  // ─── TESTING EXPORTS ─────
  if (typeof globalThis !== 'undefined' && globalThis.__CHROMA_INTERNAL_TEST_STRICT__ === true) {
    globalThis.CONFIG = CONFIG;
    globalThis.stripAdFields = stripAdFields;
    globalThis.stripResponseAds = stripResponseAds;
    globalThis.mightContainYoutubeAdPayloadSignal = mightContainYoutubeAdPayloadSignal;
    globalThis.patchSabrBackoff = patchSabrBackoff;

    // Test hook: exposes internal state to the Node vm test harness.
    globalThis.__CHROMA_STATE_BRIDGE__ = {
      get activeStreamTier() { return { ...activeStreamTier }; },
      get watchOverrideStats() { return { ...watchOverrideStats }; },
      mergeEmbedResponse
    };
  }
})();
