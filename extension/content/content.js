/**
 * Chroma Ad-Blocker — Cosmetic Filtering & Warning Suppression
 * Runs as a content script on all URLs (Isolated World).
 * Handles CSS injection, DOM mutation cleanup, and anti-adblock warning removal.
 */

(function() {
  'use strict';

  const DEBUG = false;


  // ─── CONFIG ─────
  const CONFIG = {
    enabled: true,
    cosmetic: true,
    hideShorts: false,
    hideMerch: true,
    hideOffers: true,
    suppressWarnings: true,
    deAmpLinks: false,
    quietConsole: false,
  };

  function normalizeHostname(value) {
    return String(value || '').trim().toLowerCase().replace(/\.$/, '');
  }

  function isHostOrSubdomain(hostname, domain) {
    if (typeof domain !== 'string') return false;
    const normalizedHost = normalizeHostname(hostname);
    const normalizedDomain = normalizeHostname(domain);
    if (!normalizedHost || !normalizedDomain) return false;
    return normalizedHost === normalizedDomain || normalizedHost.endsWith('.' + normalizedDomain);
  }

  function isStoredSubscriptionDomain(domain) {
    if (
      typeof domain !== 'string' ||
      domain.length > 253 ||
      !domain.includes('.') ||
      domain.startsWith('.') ||
      domain.endsWith('.') ||
      !/^[a-z0-9.-]+$/i.test(domain)
    ) {
      return false;
    }
    const labels = domain.split('.');
    if (/^[0-9.]+$/.test(domain) && (
      labels.length !== 4 ||
      labels.some(label => !/^\d{1,3}$/.test(label) || Number(label) > 255)
    )) {
      return false;
    }
    return labels.every(label =>
      label.length > 0 &&
      label.length <= 63 &&
      !label.startsWith('-') &&
      !label.endsWith('-')
    );
  }

  function subscriptionDomainRuleApplies(rule, hostname) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
    if (rule.domains != null && (!Array.isArray(rule.domains) || rule.domains.length === 0)) return false;
    if (rule.excludedDomains != null &&
        (!Array.isArray(rule.excludedDomains) || rule.excludedDomains.length === 0)) return false;
    const includedDomains = rule.domains || [];
    const excludedDomains = rule.excludedDomains || [];
    if (
      includedDomains.some(domain => !isStoredSubscriptionDomain(domain)) ||
      excludedDomains.some(domain => !isStoredSubscriptionDomain(domain))
    ) {
      return false;
    }
    const included = includedDomains.length === 0 ||
      includedDomains.some(domain => isHostOrSubdomain(hostname, domain));
    const excluded = excludedDomains.some(domain => isHostOrSubdomain(hostname, domain));
    return included && !excluded;
  }

  const currentHostname = normalizeHostname(window.location.hostname);

  // Include HTTP(S) ancestor frame hostnames so cross-origin subframes inside a
  // whitelisted top-level site also stay inactive for cosmetics, warning
  // suppression, and Quiet Console (matching DNR's allowAllRequests tree scope).
  function getFrameHostnames() {
    const hosts = new Set();
    if (currentHostname) hosts.add(currentHostname);
    try {
      const ancestors = window.location && window.location.ancestorOrigins;
      if (ancestors && typeof ancestors.length === 'number') {
        for (let i = 0; i < ancestors.length; i++) {
          const origin = ancestors[i];
          if (typeof origin !== 'string' || !origin || origin === 'null') continue;
          try {
            const parsed = new URL(origin);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
            const host = normalizeHostname(parsed.hostname);
            if (host) hosts.add(host);
          } catch (_) {}
        }
      }
    } catch (_) {}
    return Array.from(hosts);
  }

  const frameHostnames = getFrameHostnames();

  function isFrameWhitelisted(whitelist) {
    if (!Array.isArray(whitelist) || whitelist.length === 0) return false;
    return whitelist.some(domain =>
      frameHostnames.some(hostname => isHostOrSubdomain(hostname, domain))
    );
  }

  const isYouTube = isHostOrSubdomain(currentHostname, 'youtube.com');
  const isTwitch  = isHostOrSubdomain(currentHostname, 'twitch.tv');
  // Dailymotion and Filmzie measure generic ad bait. Keep site-specific and
  // user-picked cosmetics, but do not hide/remove those probes with generic heuristics.
  // https://github.com/uBlockOrigin/uAssets/issues/4399
  const isGenericCosmeticsSkippedHost = (hostname) =>
    isHostOrSubdomain(hostname, 'dailymotion.com') || isHostOrSubdomain(hostname, 'filmzie.com');
  const skipGenericCosmetics = isGenericCosmeticsSkippedHost(currentHostname);
  const QUIET_CONSOLE_CONFIG_EVENT = '__CHROMA_QUIET_CONSOLE_CONFIG__';

  // ─── STATE ─────
  let observer = null;
  let BUILTIN_HIDE_SELECTORS = [];
  let SUBSCRIPTION_HIDE_SELECTORS = [];
  let HIDE_SELECTORS = [];
  let LOCAL_ZAPPER_SELECTORS = [];
  let WARNING_SELECTOR_COMBINED = '';
  let IS_WHITELISTED = false;
  const liveUpdatedConfigKeys = new Set();
  let liveWhitelistUpdated = false;
  let liveLocalCosmeticUpdated = false;
  let liveSubscriptionCosmeticUpdated = false;
  let statsQueue = [];
  let statsTimer = null;
  let statsConfigReady = false;
  // document_start scriptlets can report before the async config read finishes.
  // Retain only bounded enums; normal gates and quotas still decide acceptance.
  let pendingScriptletStats = [];
  const STATS_FLUSH_MS = 750;
  const STATS_BATCH_CAP = 50;
  const STATS_WINDOW_MS = 60_000;
  const STATS_WINDOW_CAP = 20;
  const STATS_EVENT_TYPES = Object.freeze({
    COSMETIC_HIDE: 'cosmetic_hide',
    WARNING_SUPPRESSION: 'warning_suppression',
    ZAPPER_HIT: 'zapper_hit',
    SCRIPTLET_HIT: 'scriptlet_hit',
    SCRIPTLET_ERROR: 'scriptlet_error'
  });
  let statsWindowStartedAt = Date.now();
  let statsWindowCount = 0;
  const countedElementsByKey = new Map();
  
  // Track our adopted stylesheets to allow toggling without clobbering other extensions
  const chromaSheets = new Map();
  const chromaSheetContent = new Map();

  function getStatsEventType(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    if (event.layer === 'cosmetic' && event.type === 'hide') return STATS_EVENT_TYPES.COSMETIC_HIDE;
    if (event.layer === 'warning' && event.type === 'suppression') return STATS_EVENT_TYPES.WARNING_SUPPRESSION;
    if (event.layer === 'zapper' && event.type === 'hit') return STATS_EVENT_TYPES.ZAPPER_HIT;
    if (event.layer === 'scriptlet' && event.type === 'hit') return STATS_EVENT_TYPES.SCRIPTLET_HIT;
    if (event.layer === 'scriptlet' && event.type === 'error') return STATS_EVENT_TYPES.SCRIPTLET_ERROR;
    return null;
  }

  function isStatsFeatureActive(eventType) {
    if (!statsConfigReady || CONFIG.enabled !== true || IS_WHITELISTED) return false;
    if (eventType === STATS_EVENT_TYPES.COSMETIC_HIDE) return CONFIG.cosmetic === true;
    if (eventType === STATS_EVENT_TYPES.WARNING_SUPPRESSION) return CONFIG.suppressWarnings === true;
    return eventType === STATS_EVENT_TYPES.ZAPPER_HIT ||
      eventType === STATS_EVENT_TYPES.SCRIPTLET_HIT ||
      eventType === STATS_EVENT_TYPES.SCRIPTLET_ERROR;
  }

  function reconcilePendingStats() {
    if (CONFIG.enabled !== true || IS_WHITELISTED) {
      statsQueue.length = 0;
      statsWindowStartedAt = Date.now();
      statsWindowCount = 0;
    } else {
      statsQueue = statsQueue.filter(({ eventType }) => isStatsFeatureActive(eventType));
    }

    if (statsQueue.length === 0 && statsTimer) {
      clearTimeout(statsTimer);
      statsTimer = null;
    }
  }

  function queueStatsEvent(event) {
    const eventType = getStatsEventType(event);
    if (!eventType || !isStatsFeatureActive(eventType)) return;

    const now = Date.now();
    if (now - statsWindowStartedAt >= STATS_WINDOW_MS) {
      statsWindowStartedAt = now;
      statsWindowCount = 0;
    }
    if (statsWindowCount >= STATS_WINDOW_CAP) return;
    statsWindowCount++;
    statsQueue.push({ eventType });

    if (statsQueue.length >= STATS_BATCH_CAP) {
      flushStatsQueue();
      return;
    }

    if (!statsTimer) statsTimer = setTimeout(flushStatsQueue, STATS_FLUSH_MS);
  }

  function flushStatsQueue() {
    if (statsTimer) {
      clearTimeout(statsTimer);
      statsTimer = null;
    }

    const events = statsQueue.splice(0, STATS_BATCH_CAP);
    if (events.length === 0) return;

    try {
      chrome.runtime.sendMessage({ type: 'STATS_EVENT_BATCH', events }).catch(() => {});
    } catch (_) {}
  }

  const supportsQuietConsolePort = Boolean(
    typeof MessageChannel === 'function' &&
    typeof window !== 'undefined' &&
    window &&
    typeof window.addEventListener === 'function' &&
    typeof window.dispatchEvent === 'function' &&
    typeof crypto === 'object' && crypto && typeof crypto.getRandomValues === 'function'
  );
  let quietConsolePort = null;
  let quietConsoleCandidate = null;
  let latestQuietConsoleDetail = null;

  if (supportsQuietConsolePort) {
    const releaseCandidate = (target, keepPort = false) => {
      if (!target) return;
      try { target.port.onmessage = null; } catch (_) {}
      if (!keepPort) {
        try { target.port.close(); } catch (_) {}
        try { target.peer.close(); } catch (_) {}
      }
      if (quietConsoleCandidate === target) quietConsoleCandidate = null;
    };

    const handleQcMainReady = (event) => {
      if (typeof event?.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      if (quietConsolePort) return;
      const readyToken = event?.detail?.readyToken;
      if (typeof readyToken !== 'string' || readyToken.length < 8 || readyToken.length > 160) return;

      let current = null;
      try {
        const bytes = new Uint32Array(4);
        crypto.getRandomValues(bytes);
        const portNonce = '__CHROMA_QC_PT_' + Array.from(bytes, n => n.toString(16).padStart(8, '0')).join('') + '__';
        const rejected = window.dispatchEvent(new CustomEvent('__CHROMA_QC_DELIVERY__', {
          cancelable: true,
          detail: { portNonce, readyToken }
        }));
        if (rejected) return;

        if (quietConsoleCandidate) releaseCandidate(quietConsoleCandidate);
        const channel = new MessageChannel();
        current = { port: channel.port1, peer: channel.port2 };
        quietConsoleCandidate = current;
        current.port.onmessage = (msgEvent) => {
          if (quietConsoleCandidate !== current || msgEvent?.data?.type !== 'CHROMA_QC_PORT_READY') return;
          quietConsolePort = current.port;
          window.removeEventListener('__CHROMA_QC_MAIN_READY__', handleQcMainReady, true);
          releaseCandidate(current, true);
          if (latestQuietConsoleDetail) {
            try { quietConsolePort.postMessage(latestQuietConsoleDetail); } catch (_) {}
          }
        };
        try {
          window.dispatchEvent(new MessageEvent(portNonce, { ports: [channel.port2] }));
        } catch (_) {
          window.dispatchEvent(new CustomEvent(portNonce, { detail: { port: channel.port2 } }));
        }
        if (latestQuietConsoleDetail) {
          current.port.postMessage(latestQuietConsoleDetail);
        }
      } catch (_) {
        if (current) releaseCandidate(current);
      }
    };

    window.addEventListener('__CHROMA_QC_MAIN_READY__', handleQcMainReady, true);
    try { window.dispatchEvent(new CustomEvent('__CHROMA_QC_ISO_READY__')); } catch (_) {}
  }

  function publishQuietConsoleConfig() {
    const detail = {
      enabled: CONFIG.enabled !== false && !IS_WHITELISTED,
      quietConsole: CONFIG.quietConsole === true
    };
    latestQuietConsoleDetail = detail;
    if (supportsQuietConsolePort) {
      if (quietConsolePort) {
        try { quietConsolePort.postMessage(detail); } catch (_) {}
      } else if (quietConsoleCandidate) {
        try { quietConsoleCandidate.port.postMessage(detail); } catch (_) {}
      }
      return;
    }
    try {
      document.dispatchEvent(new CustomEvent(QUIET_CONSOLE_CONFIG_EVENT, { detail }));
    } catch (_) {}
  }

  function getSeenElements(key) {
    if (!countedElementsByKey.has(key)) countedElementsByKey.set(key, new WeakSet());
    return countedElementsByKey.get(key);
  }

  function countNewSelectorMatches(selectors, key) {
    if (!Array.isArray(selectors) || selectors.length === 0) return 0;
    const seen = getSeenElements(key);
    let count = 0;
    for (const selector of selectors) {
      try {
        document.querySelectorAll(selector).forEach(el => {
          if (!el || seen.has(el)) return;
          seen.add(el);
          count++;
        });
      } catch (_) {}
    }
    return count;
  }

  function recordSelectorStats(styleDef) {
    if (IS_WHITELISTED || !styleDef.stats || !styleDef.isEnabled()) return;
    const count = countNewSelectorMatches(styleDef.stats.selectors, styleDef.id);
    if (count > 0) {
      queueStatsEvent({ ...styleDef.stats.event, count });
    }
  }

  function getValidSelectors(selectors) {
    if (!Array.isArray(selectors)) return [];

    const out = [];
    const seen = new Set();

    for (const raw of selectors) {
      if (typeof raw !== 'string') continue;
      const selector = raw.trim();
      if (!selector || seen.has(selector)) continue;

      try {
        document.querySelector(selector);
        out.push(selector);
        seen.add(selector);
      } catch {
        if (DEBUG) console.warn('[Chroma] Dropping invalid cosmetic selector:', selector);
      }
    }

    return out;
  }

  function getMatchingSubscriptionCosmeticSelectors(rules, hostname = currentHostname) {
    if (!Array.isArray(rules)) return [];
    const exceptionSelectors = new Set(
      rules
        .filter(rule => rule?.isException === true && subscriptionDomainRuleApplies(rule, hostname))
        .map(rule => rule.selector)
    );
    return getValidSelectors(
      rules
        .filter(rule =>
          rule?.isException === false &&
          (!isGenericCosmeticsSkippedHost(hostname) || rule.domains?.length > 0) &&
          !exceptionSelectors.has(rule?.selector) &&
          subscriptionDomainRuleApplies(rule, hostname)
        )
        .map(rule => rule.selector)
    );
  }

  function rebuildHideSelectors() {
    HIDE_SELECTORS = getValidSelectors([
      ...(skipGenericCosmetics ? [] : BUILTIN_HIDE_SELECTORS),
      ...SUBSCRIPTION_HIDE_SELECTORS
    ]);
  }

  function buildHideCSS(selectors) {
    const body = `
      display: none !important;
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
      height: 0 !important;
      width: 0 !important;
      min-height: 0 !important;
      overflow: hidden !important;
    `;

    return selectors.map(selector => `${selector} {${body}}`).join('\n');
  }

  function buildLocalZapperCSS(selectors) {
    return selectors.map(selector => `${selector} { display: none !important; }`).join('\n');
  }

  function domainMatches(hostname, domain) {
    return hostname === domain || hostname.endsWith('.' + domain);
  }

  function isValidHostname(hostname) {
    if (typeof hostname !== 'string' || hostname.length < 1 || hostname.length > 253) return false;
    if (hostname.startsWith('.') || hostname.endsWith('.')) return false;
    return hostname.split('.').every(label =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/i.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-')
    );
  }

  function isGoogleAmpViewerHost(hostname) {
    return hostname === 'www.google.com' || hostname === 'google.com';
  }

  function buildAmpTargetUrl(rawTarget, protocol) {
    if (typeof rawTarget !== 'string') return null;
    const target = rawTarget.replace(/^\/+/, '');
    if (!target || target.includes('\\')) return null;
    const slashIndex = target.indexOf('/');
    const hostname = (slashIndex === -1 ? target : target.slice(0, slashIndex)).toLowerCase();
    if (!isValidHostname(hostname) || !hostname.includes('.')) return null;
    const path = slashIndex === -1 ? '/' : '/' + target.slice(slashIndex + 1);
    try {
      return new URL(`${protocol}//${hostname}${path}`).href;
    } catch (_) {
      return null;
    }
  }

  function getDeAmpRedirectUrl(inputUrl) {
    let url;
    try {
      url = new URL(inputUrl);
    } catch (_) {
      return null;
    }

    const hostname = url.hostname.toLowerCase();
    const path = url.pathname;

    const matchAmpViewerPath = (prefix) => {
      if (!path.startsWith(prefix)) return null;
      const rest = path.slice(prefix.length);
      if (!rest || rest === 's') return null;
      if (rest.startsWith('s/')) return buildAmpTargetUrl(rest.slice(2), 'https:');
      return buildAmpTargetUrl(rest, 'http:');
    };

    if (isGoogleAmpViewerHost(hostname)) {
      return matchAmpViewerPath('/amp/');
    }

    if (hostname.endsWith('.cdn.ampproject.org')) {
      return matchAmpViewerPath('/c/');
    }

    return null;
  }

  function shouldSkipDeAmpRedirect(targetUrl, currentHostname, whitelist) {
    if (!Array.isArray(whitelist)) return false;
    const current = typeof currentHostname === 'string' ? currentHostname.trim().toLowerCase() : '';
    let targetHostname = '';
    try { targetHostname = new URL(targetUrl).hostname.toLowerCase(); } catch (_) {}
    return whitelist.some(rawDomain => {
      const domain = typeof rawDomain === 'string' ? rawDomain.trim().toLowerCase() : '';
      return isValidHostname(domain) &&
        (domainMatches(current, domain) || domainMatches(targetHostname, domain));
    });
  }

  function getMatchingLocalZapperSelectors(rules, hostname = currentHostname) {
    if (!Array.isArray(rules)) return [];
    const normalizedHost = normalizeHostname(hostname);
    if (!normalizedHost) return [];

    return getValidSelectors(
      rules
        .filter(rule =>
          rule &&
          rule.source === 'zapper' &&
          rule.enabled === true &&
          typeof rule.domain === 'string' &&
          typeof rule.selector === 'string' &&
          domainMatches(normalizedHost, normalizeHostname(rule.domain))
        )
        .map(rule => rule.selector)
    );
  }

  function shouldRunDomCleanup() {
    return !IS_WHITELISTED && CONFIG.enabled && CONFIG.cosmetic && !skipGenericCosmetics;
  }

  function shouldRunObserver() {
    return !IS_WHITELISTED && CONFIG.enabled && (CONFIG.cosmetic || CONFIG.suppressWarnings);
  }

  // ─── COSMETIC FILTERING ─────
  function injectAllCSS() {
    const styles = [
      {
        id: 'chroma-cosmetic',
        content: `
          ${buildHideCSS(HIDE_SELECTORS)}
          #player-theater-container, #player-container-id {
            max-width: unset !important;
          }
          .ytp-chrome-bottom {
            z-index: 9999999 !important; /* High layer for player controls */
          }
        `,
        isEnabled: () => CONFIG.enabled && CONFIG.cosmetic,
        stats: {
          selectors: HIDE_SELECTORS,
          event: { layer: 'cosmetic', type: 'hide' }
        }
      },
      {
        id: 'chroma-local-zapper',
        content: buildLocalZapperCSS(LOCAL_ZAPPER_SELECTORS),
        isEnabled: () => CONFIG.enabled && CONFIG.cosmetic && LOCAL_ZAPPER_SELECTORS.length > 0,
        stats: {
          selectors: LOCAL_ZAPPER_SELECTORS,
          event: { layer: 'zapper', type: 'hit' }
        }
      },
      {
        id: 'chroma-shorts',
        content: `
          ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
          ytd-rich-shelf-renderer[is-shorts],
          ytd-reel-shelf-renderer,
          ytd-guide-entry-renderer:has([title^="Shorts"]),
          ytd-mini-guide-entry-renderer[aria-label="Shorts"],
          ytd-bottom-pivot-link-renderer:has([title="Shorts"]),
          yt-chip-cloud-chip-renderer:has([title="Shorts"]) {
            display: none !important;
          }
        `,
        isEnabled: () => CONFIG.enabled && CONFIG.cosmetic && CONFIG.hideShorts,
        stats: {
          selectors: [
            'ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts])',
            'ytd-rich-shelf-renderer[is-shorts]',
            'ytd-reel-shelf-renderer',
            'ytd-guide-entry-renderer:has([title^="Shorts"])',
            'ytd-mini-guide-entry-renderer[aria-label="Shorts"]',
            'ytd-bottom-pivot-link-renderer:has([title="Shorts"])',
            'yt-chip-cloud-chip-renderer:has([title="Shorts"])'
          ],
          event: { layer: 'cosmetic', type: 'hide', subtype: 'youtube_shorts' }
        }
      },
      {
        id: 'chroma-merch',
        content: `
          ytd-merch-shelf-renderer,
          ytd-companion-slot-renderer,
          ytd-shopping-panel-renderer,
          ytd-horizontal-card-list-renderer:has(ytd-shopping-carousel-item-renderer) {
            display: none !important;
          }
        `,
        isEnabled: () => CONFIG.enabled && CONFIG.cosmetic && CONFIG.hideMerch,
        stats: {
          selectors: [
            'ytd-merch-shelf-renderer',
            'ytd-companion-slot-renderer',
            'ytd-shopping-panel-renderer',
            'ytd-horizontal-card-list-renderer:has(ytd-shopping-carousel-item-renderer)'
          ],
          event: { layer: 'cosmetic', type: 'hide', subtype: 'youtube_merch' }
        }
      },
      {
        id: 'chroma-enforcement',
        content: `
          ytd-enforcement-dialog-view-model,
          tp-yt-paper-dialog:has(ytd-enforcement-dialog-view-model),
          ytd-popup-container:has(ytd-enforcement-dialog-view-model),
          ytd-mealbar-promo-renderer,
          ytd-statement-banner-renderer,
          yt-notification-action-renderer,
          tp-yt-paper-toast,
          ytd-popup-container tp-yt-paper-toast,
          snackbar-view-model {
            display: none !important;
          }
        `,
        isEnabled: () => CONFIG.enabled && CONFIG.suppressWarnings && isYouTube,
        stats: {
          selectors: [
            'ytd-enforcement-dialog-view-model',
            'tp-yt-paper-dialog:has(ytd-enforcement-dialog-view-model)',
            'ytd-popup-container:has(ytd-enforcement-dialog-view-model)',
            'ytd-mealbar-promo-renderer',
            'ytd-statement-banner-renderer',
            'yt-notification-action-renderer',
            'tp-yt-paper-toast',
            'ytd-popup-container tp-yt-paper-toast',
            'snackbar-view-model'
          ],
          event: { layer: 'warning', type: 'suppression' }
        }
      },
      {
        id: 'chroma-offers',
        content: `
          ytd-tvfilm-offer-module-renderer,
          ytd-movie-offer-module-renderer,
          ytd-offer-module-renderer,
          ytd-compact-movie-renderer,
          ytd-compact-tvfilm-renderer {
            display: none !important;
          }
        `,
        isEnabled: () => CONFIG.enabled && CONFIG.cosmetic && CONFIG.hideOffers,
        stats: {
          selectors: [
            'ytd-tvfilm-offer-module-renderer',
            'ytd-movie-offer-module-renderer',
            'ytd-offer-module-renderer',
            'ytd-compact-movie-renderer',
            'ytd-compact-tvfilm-renderer'
          ],
          event: { layer: 'cosmetic', type: 'hide', subtype: 'youtube_offers' }
        }
      },
      {
        id: 'chroma-twitch-cosmetic',
        content: `
          .ads-manager,
          .ad-slot,
          [class*="ad-banner"],
          .tw-interstitial,
          .ad-overlay,
          [data-target="ad-slot"],
          [data-test-selector="ad-banner-default-text"],
          [data-a-target="video-ad-label"],
          [data-a-target="sda-panel"],
          [data-a-target="outstream-ax-overlay"],
          .premium-ad-slot,
          .stream-display-ad__wrapper,
          #stream-lowerthird,
          .video-ad-display,
          .video-ad-label,
          .player-ad-notice,
          .player-ad-notice__label,
          .outstream-vertical-video,
          .outstream-mirror-pbyp-video,
          .outstream-home-page-video,
          .squeezeback,
          .headliner,
          .pause-ad,
          .promotions-list,
          .home-carousel-ad {
            display: none !important;
          }
        `,
        isEnabled: () => CONFIG.enabled && CONFIG.cosmetic && isTwitch,
        stats: {
          selectors: [
            '.ads-manager',
            '.ad-slot',
            '[class*="ad-banner"]',
            '.tw-interstitial',
            '.ad-overlay',
            '[data-target="ad-slot"]',
            '[data-test-selector="ad-banner-default-text"]',
            '[data-a-target="video-ad-label"]'
          ],
          event: { layer: 'cosmetic', type: 'hide', subtype: 'twitch' }
        }
      }
    ];

    styles.forEach(styleDef => {
      let sheet = chromaSheets.get(styleDef.id);
      if (!sheet || chromaSheetContent.get(styleDef.id) !== styleDef.content) {
        const nextSheet = new CSSStyleSheet();
        try {
          nextSheet.replaceSync(styleDef.content);
        } catch (e) {
          if (DEBUG) console.error(`[Chroma] Failed to parse CSS for ${styleDef.id}:`, e);
          return;
        }

        if (sheet) {
          const currentSheets = document.adoptedStyleSheets || [];
          if (currentSheets.includes(sheet)) {
            document.adoptedStyleSheets = currentSheets.map(s => s === sheet ? nextSheet : s);
          }
        }

        sheet = nextSheet;
        chromaSheets.set(styleDef.id, sheet);
        chromaSheetContent.set(styleDef.id, styleDef.content);
      }

      const isEnabled = !IS_WHITELISTED && styleDef.isEnabled();
      const currentSheets = document.adoptedStyleSheets || [];

      if (isEnabled && !currentSheets.includes(sheet)) {
        document.adoptedStyleSheets = [...currentSheets, sheet];
        recordSelectorStats(styleDef);
      } else if (!isEnabled && currentSheets.includes(sheet)) {
        document.adoptedStyleSheets = currentSheets.filter(s => s !== sheet);
      } else if (isEnabled) {
        recordSelectorStats(styleDef);
      }
    });
  }


  // ─── ANTI-ADBLOCK WARNING SUPPRESSION ─────
  function suppressAdblockWarnings(nodes) {

    if (IS_WHITELISTED || !CONFIG.enabled || !CONFIG.suppressWarnings || !WARNING_SELECTOR_COMBINED) return;

    let removedCount = 0;

    try {
      if (!nodes) {
        const els = document.querySelectorAll(WARNING_SELECTOR_COMBINED);
        if (els.length > 0) {
          els.forEach(el => {
            el.remove();
            removedCount++;
          });
        }
      } else {
        const nodesToProcess = Array.isArray(nodes) ? nodes : [nodes];
        for (const node of nodesToProcess) {
          if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;

          if (typeof node.matches === 'function' && node.matches(WARNING_SELECTOR_COMBINED)) {
            node.remove();
            removedCount++;
            continue;
          }

          if (node.firstElementChild && typeof node.querySelectorAll === 'function') {
            const els = node.querySelectorAll(WARNING_SELECTOR_COMBINED);
            if (els.length > 0) {
              els.forEach(el => {
                el.remove();
                removedCount++;
              });
            }
          }
        }
      }
    } catch (e) {
      if (DEBUG) console.warn('[Chroma] Invalid warning selector:', e);
    }

    if (removedCount > 0) {
      queueStatsEvent({ layer: 'warning', type: 'suppression', count: removedCount });
    }

    if (removedCount > 0 && isYouTube) {
      const video = document.querySelector('video');
      if (video && video.paused) {
        video.play().catch(() => {});
      }
    }
  }

  // ─── DOM OBSERVER ─────
  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function startObserver() {
    stopObserver();

    let pendingNodes = new Set();
    let pendingFrame = false;

    observer = new MutationObserver((mutations) => {
      let hasNewNodes = false;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            pendingNodes.add(node);
            hasNewNodes = true;
          }
        }
      }

      if (hasNewNodes && !pendingFrame) {
        pendingFrame = true;
        requestAnimationFrame(() => {
          const nodesToProcess = Array.from(pendingNodes);
          pendingNodes.clear();

          if (nodesToProcess.length > 0) {
            suppressAdblockWarnings(nodesToProcess);
            if (shouldRunDomCleanup()) {
              removeLeftoverAdContainers(nodesToProcess);
            }
          }
          pendingFrame = false;
        });
      }
    });

    const observeTarget = document.documentElement || document;
    if (!observeTarget) return;
    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
    });
  }

  function removeLeftoverAdContainers(nodes) {
    if (!shouldRunDomCleanup()) return;

    const nodesToProcess = Array.isArray(nodes) ? nodes : [nodes || document];
    let removedCount = 0;

    for (const node of nodesToProcess) {
      if (!node) continue;

      const isElement = node.nodeType === Node.ELEMENT_NODE;

      const processAdContainer = (el) => {
        if (!el || !el.id || typeof el.id !== 'string') return;
        
        // Exclusion: Internal extension styles and critical site elements
        const id = el.id.toLowerCase();
        const EXCLUDE_IDS = ['chroma', 'masthead', 'player', 'content', 'columns', 'guide', 'secondary', 'primary'];
        if (EXCLUDE_IDS.some(ex => id.includes(ex))) return;
        if (
          typeof el.closest === 'function' &&
          el.closest('.dice-player-wrapper, .dice-player-overlay, #dice-player, .video-js')
        ) {
          return;
        }

        // Matching: Restrictive ad-like ID patterns
        // We look for patterns that are typical of ad injections but not general UI.
        const isAdPattern = /^(ad[_-]container|ad[_-]slot|google_ads_iframe|taboola-|outbrain-)/i.test(id) || 
                           (id.includes('ad-container') && !id.includes('video-ad-container') && !id.includes('ds-ad-container'));

        if (isAdPattern) {
          if (DEBUG) console.log('[Chroma Ad-Blocker] Removing suspicious container:', el.id);
          el.style.display = 'none';
          el.remove();
          removedCount++;
        }
      };

      if (isElement && node.id) {
        processAdContainer(node);
      }
      if (typeof node.querySelectorAll === 'function') {
        node.querySelectorAll('[id*="ad-container"], [id*="ad_container"], [id*="ad-slot"]').forEach(processAdContainer);
      }
    }

    if (removedCount > 0) {
      queueStatsEvent({
        layer: 'cosmetic',
        type: 'hide',
        subtype: 'leftover_ad_container',
        count: removedCount
      });
    }
  }

  // ─── NAVIGATION HANDLING (SPA) ─────
  function onYTNavigate() {
    if (IS_WHITELISTED) return;
    [500, 1500].forEach(delay => { // 500ms catches initial DOM swap; 1500ms catches lazy-rendered ad slots
      setTimeout(() => {
        if (IS_WHITELISTED) return;
        suppressAdblockWarnings();
        if (shouldRunDomCleanup()) {
          removeLeftoverAdContainers();
        }
      }, delay);
    });
  }

  if (isYouTube) {
    document.addEventListener('yt-navigate-finish', onYTNavigate);
    document.addEventListener('yt-page-data-updated', onYTNavigate);
  }

  // ─── MESSAGE LISTENER ─────
  // Hardcoded type string — messaging.js is only injected on bridge-enabled sites,
  // but content.js runs on <all_urls>. Using window.MSG here would silently
  // drop config updates on all other sites.
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'CONFIG_UPDATE' && msg.config && typeof msg.config === 'object') {
      for (const key of Object.keys(msg.config)) {
        liveUpdatedConfigKeys.add(key);
      }
      Object.assign(CONFIG, msg.config);
      reconcilePendingStats();
      publishQuietConsoleConfig();
      
      if (shouldRunObserver()) {
        startObserver();
      } else {
        stopObserver();
      }

      injectAllCSS();
    }
  });

  if (chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let cosmeticRuntimeChanged = false;
      let whitelistStateChanged = false;

      if (changes.localCosmeticRules) {
        liveLocalCosmeticUpdated = true;
        LOCAL_ZAPPER_SELECTORS = getMatchingLocalZapperSelectors(changes.localCosmeticRules.newValue || []);
        cosmeticRuntimeChanged = true;
      }
      if (changes.subscriptionCosmeticRules) {
        liveSubscriptionCosmeticUpdated = true;
        SUBSCRIPTION_HIDE_SELECTORS = getMatchingSubscriptionCosmeticSelectors(
          changes.subscriptionCosmeticRules.newValue || []
        );
        rebuildHideSelectors();
        cosmeticRuntimeChanged = true;
      }
      if (changes.whitelist) {
        liveWhitelistUpdated = true;
        const whitelist = Array.isArray(changes.whitelist.newValue) ? changes.whitelist.newValue : [];
        const nextWhitelisted = isFrameWhitelisted(whitelist);
        if (nextWhitelisted !== IS_WHITELISTED) {
          IS_WHITELISTED = nextWhitelisted;
          whitelistStateChanged = true;
        }
      }

      if (whitelistStateChanged) {
        reconcilePendingStats();
        publishQuietConsoleConfig();
        if (shouldRunObserver()) {
          startObserver();
        } else {
          stopObserver();
        }
        injectAllCSS();
        if (!IS_WHITELISTED) {
          if (CONFIG.enabled && CONFIG.suppressWarnings) {
            suppressAdblockWarnings();
          }
          if (shouldRunDomCleanup()) {
            removeLeftoverAdContainers();
          }
        }
        return;
      }

      if (IS_WHITELISTED) return;
      if (cosmeticRuntimeChanged) injectAllCSS();
    });
  }

  // ─── INIT ─────
  document.addEventListener('__CHROMA_SCRIPTLET_STATS__', (event) => {
    let eventType = null;
    try {
      const detail = event?.detail;
      if (!detail || typeof detail !== 'object' || Array.isArray(detail) ||
          !Object.prototype.hasOwnProperty.call(detail, 'type')) return;
      if (detail.type === 'hit' || detail.type === 'error') eventType = detail.type;
    } catch (_) {
      return;
    }
    if (!eventType) return;
    if (!statsConfigReady) {
      if (pendingScriptletStats && pendingScriptletStats.length < STATS_WINDOW_CAP) {
        pendingScriptletStats.push(eventType);
      }
      return;
    }
    queueStatsEvent({
      layer: 'scriptlet',
      type: eventType
    });
  }, true);

  async function init() {
    try {
      const data = await chrome.storage.local.get(['config', 'HIDE_SELECTORS', 'WARNING_SELECTORS', 'whitelist', 'subscriptionCosmeticRules', 'localCosmeticRules']);

      if (data.config && typeof data.config === 'object') {
        for (const [key, value] of Object.entries(data.config)) {
          if (!liveUpdatedConfigKeys.has(key)) {
            CONFIG[key] = value;
          }
        }
      }

      const whitelist = data.whitelist || [];
      const hostname = window.location.hostname;
      const deAmpTarget = getDeAmpRedirectUrl(window.location.href);
      if (
        CONFIG.enabled &&
        CONFIG.deAmpLinks === true &&
        deAmpTarget &&
        !shouldSkipDeAmpRedirect(deAmpTarget, hostname, whitelist)
      ) {
        pendingScriptletStats = null;
        try { window.location.replace(deAmpTarget); } catch (_) {}
        return;
      }

      if (!liveWhitelistUpdated) {
        IS_WHITELISTED = isFrameWhitelisted(whitelist);
      }
      statsConfigReady = true;
      const startupEvents = pendingScriptletStats;
      pendingScriptletStats = null;
      for (const type of startupEvents || []) queueStatsEvent({ layer: 'scriptlet', type });

      if (data.HIDE_SELECTORS) {
        BUILTIN_HIDE_SELECTORS = getValidSelectors(data.HIDE_SELECTORS);
      }

      if (!liveSubscriptionCosmeticUpdated) {
        SUBSCRIPTION_HIDE_SELECTORS = getMatchingSubscriptionCosmeticSelectors(
          data.subscriptionCosmeticRules || [],
          currentHostname
        );
      }
      rebuildHideSelectors();

      if (!liveLocalCosmeticUpdated) {
        LOCAL_ZAPPER_SELECTORS = getMatchingLocalZapperSelectors(data.localCosmeticRules || [], currentHostname);
      }

      if (data.WARNING_SELECTORS) {
        WARNING_SELECTOR_COMBINED = getValidSelectors(data.WARNING_SELECTORS).join(',');
      }

      reconcilePendingStats();
      publishQuietConsoleConfig();
      if (IS_WHITELISTED) {
        stopObserver();
        injectAllCSS();
        if (DEBUG) console.log('[Chroma] Domain is whitelisted. Staying inactive.');
        return;
      }

      injectAllCSS();

      if (shouldRunObserver()) {
        startObserver();
      }

      if (CONFIG.enabled && CONFIG.suppressWarnings) {
        suppressAdblockWarnings();
      }

      if (shouldRunDomCleanup()) {
        removeLeftoverAdContainers();
      }
    } catch (err) {
      pendingScriptletStats = null;
      if (DEBUG) console.warn('[Chroma Ad-Blocker] Init fetch failed, using defaults.', err);
      injectAllCSS();
      if (shouldRunObserver()) {
        startObserver();
      }
      if (CONFIG.enabled && CONFIG.suppressWarnings) {
        suppressAdblockWarnings();
      }
      if (shouldRunDomCleanup()) {
        removeLeftoverAdContainers();
      }
    }
  }

  init();

  // ─── TESTING EXPORTS ─────
  if (typeof globalThis !== 'undefined' && globalThis.__CHROMA_INTERNAL_TEST_STRICT__ === true) {
    /** @type {Object} */
    globalThis.CONFIG = CONFIG;
    /** @returns {void} */
    globalThis.injectAllCSS = injectAllCSS;
    /** @param {NodeList|Element[]|Element} [nodes] @returns {void} */
    globalThis.suppressAdblockWarnings = suppressAdblockWarnings;
    /** @param {NodeList|Element[]|Element} [nodes] @returns {void} */
    globalThis.removeLeftoverAdContainers = removeLeftoverAdContainers;
    /** @param {string} val @returns {void} */
    globalThis.setWarningSelector = (val) => { WARNING_SELECTOR_COMBINED = val; };
    /** @param {string[]} val @returns {void} */
    globalThis.setHideSelectors = (val) => {
      BUILTIN_HIDE_SELECTORS = getValidSelectors(val);
      rebuildHideSelectors();
    };
    /** @param {Object[]} val @param {string} [hostname] @returns {string[]} */
    globalThis.getMatchingLocalZapperSelectors = getMatchingLocalZapperSelectors;
    /** @param {Object[]} val @returns {void} */
    globalThis.setLocalZapperRules = (val) => { LOCAL_ZAPPER_SELECTORS = getMatchingLocalZapperSelectors(val); };
    globalThis.queueStatsEvent = queueStatsEvent;
    globalThis.flushStatsQueue = flushStatsQueue;
    globalThis.getPendingStatsQueue = () => statsQueue.slice();
    globalThis.getDeAmpRedirectUrl = getDeAmpRedirectUrl;
    globalThis.shouldSkipDeAmpRedirect = shouldSkipDeAmpRedirect;
  }
})();
