/**
 * Chroma Ad-Blocker — YouTube Ad Accelerator (Isolated World)
 *
 * Dynamically registered via chrome.scripting only when master protection
 * and Ad Acceleration are enabled. Runs in the ISOLATED world so it uses
 * pristine DOM/timer APIs directly without any MAIN-world bridge.
 */

(function() {
  'use strict';

  const DEBUG = false;
  const LOADED_GUARD = '__CHROMA_YT_ACCELERATOR_LOADED__';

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

  if (window[LOADED_GUARD]) {
    return;
  }
  window[LOADED_GUARD] = true;

  // ─── CONFIG & WHITELIST (FAIL-CLOSED) ─────
  const CONFIG_DEFAULTS = Object.freeze({
    enabled: true,
    acceleration: false,
    accelerationSpeed: 8,
    checkIntervalMs: 300
  });

  const CONFIG_VALIDATORS = Object.freeze({
    enabled:           (v) => typeof v === 'boolean',
    acceleration:      (v) => typeof v === 'boolean',
    accelerationSpeed: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 16,
    checkIntervalMs:   (v) => typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 5000
  });

  const SOURCE_CONFIG = Object.assign(Object.create(null), {
    enabled: false,
    acceleration: false,
    accelerationSpeed: 8,
    checkIntervalMs: 300
  });
  const CONFIG = Object.assign(Object.create(null), SOURCE_CONFIG);

  let configReady = false;
  let isWhitelisted = false;
  let pendingConfigPatch = null;
  let pendingWhitelistState = null;

  function getValidatedConfigPatch(source) {
    const patch = Object.create(null);
    if (!source || typeof source !== 'object' || Array.isArray(source)) return patch;
    for (const [key, validate] of Object.entries(CONFIG_VALIDATORS)) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      const value = source[key];
      if (validate(value)) patch[key] = value;
    }
    return patch;
  }

  function matchesCurrentHostname(whitelist) {
    if (!Array.isArray(whitelist)) return false;
    const hostname = String(window.location.hostname || '').toLowerCase().replace(/\.$/, '');
    return whitelist.some((domain) => {
      if (typeof domain !== 'string') return false;
      const normalized = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
      return normalized.length > 0 &&
        (hostname === normalized || hostname.endsWith('.' + normalized));
    });
  }

  function refreshEffectiveConfig() {
    Object.assign(CONFIG, SOURCE_CONFIG);
    if (isWhitelisted) {
      CONFIG.enabled = false;
      CONFIG.acceleration = false;
    }
  }

  function applyValidatedConfig(source, useDefaults = false) {
    if (useDefaults) Object.assign(SOURCE_CONFIG, CONFIG_DEFAULTS);
    Object.assign(SOURCE_CONFIG, getValidatedConfigPatch(source));
    refreshEffectiveConfig();
  }

  function shouldAccelerate() {
    return CONFIG.acceleration === true;
  }

  // ─── STATE ─────
  let targetAdVideo = null;
  let adOverlayHost = null;
  let adOverlayRoot = null;
  let skipListenerAdded = false;
  let pollingInterval = null;
  let activePollIntervalMs = null;

  let chromaAdSessionActive = false;
  let chromaAdSkipped = false;
  let lastAdDetectTime = 0;
  let cachedCurrentAd = 1;
  let cachedTotalAds = 1;
  let lastVideoDuration = 0;
  let _chromaFastWatcher = false;
  let fastWatcherRafId = null;

  const videoState = new WeakMap();
  function getVideoState(video) {
    let s = videoState.get(video);
    if (!s) {
      s = {
        listenersAdded: false,
        chromaMuted: false,
        savedVolume: null,
        savedPlaybackRate: null,
        appliedPlaybackRate: null
      };
      videoState.set(video, s);
    }
    return s;
  }

  function applyAcceleratedPlaybackRate(video, state) {
    if (state.appliedPlaybackRate == null) state.savedPlaybackRate = video.playbackRate;
    if (video.playbackRate !== CONFIG.accelerationSpeed) {
      video.playbackRate = CONFIG.accelerationSpeed;
    }
    state.appliedPlaybackRate = CONFIG.accelerationSpeed;
  }

  function restorePlaybackRate(video, state) {
    if (state.appliedPlaybackRate != null && video.playbackRate === state.appliedPlaybackRate) {
      video.playbackRate = state.savedPlaybackRate ?? 1;
    }
    state.savedPlaybackRate = null;
    state.appliedPlaybackRate = null;
  }

  // Anti-Detection: Session stylesheet toggle (replaces observable body class mutations)
  let sessionSheet = null;

  function ensureSessionSheet() {
    if (sessionSheet || typeof CSSStyleSheet !== 'function') return;
    sessionSheet = new CSSStyleSheet();
    sessionSheet.replaceSync(`
      .ytp-ad-player-overlay,
      .ytp-ad-player-overlay-instream-info {
        z-index: 2147483647 !important;
        pointer-events: none !important;
      }
      .ytp-ad-skip-button-container,
      .ytp-ad-skip-button-slot,
      .ytp-skip-ad-button,
      .videoAdUiSkipButton,
      [id^="skip-button:"] {
        z-index: 2147483647 !important;
        border: 1.5px solid #FE0034 !important;
        border-radius: 24px !important;
        box-shadow: 0 0 15px rgba(254, 0, 52, 0.4),
                    inset 0 0 6px rgba(254, 0, 52, 0.2) !important;
        transition: border-color 0.15s linear, box-shadow 0.15s linear !important;
        overflow: hidden !important;
      }
      .html5-video-player.ytp-autohide .ytp-chrome-bottom,
      .html5-video-player .ytp-chrome-bottom {
        opacity: 1 !important;
        visibility: visible !important;
      }
      .ytp-play-progress,
      .ytp-load-progress,
      .ytp-ad-progress-list,
      .ytp-hover-progress {
        opacity: 0 !important;
        visibility: hidden !important;
      }
    `);
  }

  function activateSessionSheet() {
    ensureSessionSheet();
    try {
      const sheets = document.adoptedStyleSheets;
      if (!sessionSheet || !sheets || typeof sheets.length !== 'number') return;
      const list = Array.from(sheets);
      if (!list.includes(sessionSheet)) {
        document.adoptedStyleSheets = [...list, sessionSheet];
      }
    } catch (_) {}
  }

  function deactivateSessionSheet() {
    try {
      const sheets = document.adoptedStyleSheets;
      if (!sessionSheet || !sheets || typeof sheets.length !== 'number') return;
      const list = Array.from(sheets);
      if (list.includes(sessionSheet)) {
        document.adoptedStyleSheets = list.filter(s => s !== sessionSheet);
      }
    } catch (_) {}
  }

  // ─── AD ACCELERATION ─────
  function initAdOverlay() {
    if (adOverlayHost) return;

    adOverlayHost = document.createElement('div');
    adOverlayHost.id = 'chroma-host-' + Math.random().toString(36).substring(2, 9);
    adOverlayRoot = adOverlayHost.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        display: block !important;
        position: absolute !important;
        top: 0 !important; left: 0 !important;
        width: 100% !important; height: 100% !important;
        z-index: 2147483640 !important;
        pointer-events: none !important;
        contain: strict !important;
        margin: 0 !important; padding: 0 !important;
        box-sizing: border-box !important;
        visibility: hidden !important;
        transition: visibility 0s 0.2s;
      }
      :host(.active) {
        visibility: visible !important;
        transition: none;
      }
      .chroma-screen {
        position: absolute !important;
        top: 0 !important; left: 0 !important;
        width: 100% !important; height: 100% !important;
        background: rgba(15, 15, 18, 0.8) !important;
        backdrop-filter: blur(12px) !important;
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
        justify-content: center !important;
        color: white !important;
        font-family: 'YouTube Noto', Roboto, Arial, sans-serif !important;
        opacity: 0 !important;
        transition: opacity 0.2s ease !important;
        box-sizing: border-box !important;
        pointer-events: none !important;
      }
      :host(.active) .chroma-screen {
        opacity: 1 !important;
        pointer-events: all !important;
      }
      .chroma-spinner {
        width: 48px; height: 48px;
        border: 4px solid rgba(255,255,255,0.1) !important;
        border-top-color: #FE0034 !important;
        border-radius: 50% !important;
        animation: chroma-spin 1s linear infinite !important;
        margin-bottom: 20px !important;
      }
      @keyframes chroma-spin { 100% { transform: rotate(360deg); } }
      .chroma-checkmark {
        width: 48px; height: 48px;
        border: 4px solid #FE0034;
        border-radius: 50%;
        margin-bottom: 20px;
        position: relative;
      }
      .chroma-checkmark::after {
        content: '';
        position: absolute;
        top: 6px; left: 16px;
        width: 10px; height: 20px;
        border: solid #FE0034;
        border-width: 0 4px 4px 0;
        transform: rotate(45deg);
      }
      .chroma-title {
        font-size: 24px; font-weight: 600; margin-bottom: 8px;
        text-shadow: 0 2px 12px rgba(0,0,0,0.8);
      }
      .chroma-subtitle {
        font-size: 15px; color: #eee;
        text-shadow: 0 1px 4px rgba(0,0,0,0.5);
        margin-top: 8px !important;
        text-align: center !important;
        max-width: 80% !important;
      }
      .chroma-progress-container {
        position: absolute;
        bottom: 0;
        left: 0;
        width: 100%;
        height: 2px;
        background: rgba(255, 255, 255, 0.1);
        overflow: hidden;
      }
      .chroma-progress-bar {
        height: 100%;
        width: 0%;
        background: #FE0034;
        transition: width 0.2s linear, background 0.15s linear;
        box-shadow: 0 0 12px rgba(254, 0, 52, 0.4);
      }
    `;

    const screen = document.createElement('div');
    screen.className = 'chroma-screen';

    const spinner = document.createElement('div');
    spinner.className = 'chroma-spinner';

    const title = document.createElement('div');
    title.className = 'chroma-title';
    title.textContent = 'Chroma Active';

    const subtitle = document.createElement('div');
    subtitle.className = 'chroma-subtitle';
    subtitle.textContent = 'Accelerating Ad...';

    const progressContainer = document.createElement('div');
    progressContainer.className = 'chroma-progress-container';

    const progressBar = document.createElement('div');
    progressBar.className = 'chroma-progress-bar';
    progressContainer.appendChild(progressBar);

    screen.appendChild(spinner);
    screen.appendChild(title);
    screen.appendChild(subtitle);
    screen.appendChild(progressContainer);

    adOverlayRoot.appendChild(style);
    adOverlayRoot.appendChild(screen);

    const playerContainer = document.querySelector('.html5-video-player') || document.querySelector('#movie_player');
    if (playerContainer && !playerContainer.contains(adOverlayHost)) {
      playerContainer.appendChild(adOverlayHost);
    }
  }

  function updateAdOverlay(video, effectiveAdShowing, rawAdShowing, adUIElement = null) {
    if (!CONFIG.acceleration || !effectiveAdShowing) {
      if (adOverlayHost && adOverlayHost.classList.contains('active')) {
        adOverlayHost.classList.remove('active');

        cachedCurrentAd = 1;
        cachedTotalAds = 1;
        lastVideoDuration = 0;
      }
      return;
    }

    if (!adOverlayHost) {
      initAdOverlay();
    }

    const playerContainer = video.closest('.html5-video-player') || video.parentElement;
    if (playerContainer && !playerContainer.contains(adOverlayHost)) {
      playerContainer.appendChild(adOverlayHost);
    }

    if (!adOverlayHost.classList.contains('active')) {
      adOverlayHost.classList.add('active');
    }

    if (rawAdShowing) {
      if (video && video.duration > 0) {
        if (lastVideoDuration > 0 && Math.abs(video.duration - lastVideoDuration) > 1) {
          if (cachedCurrentAd < cachedTotalAds) {
            cachedCurrentAd++;
          }
        }
        lastVideoDuration = video.duration;
      }

      const adTextSource = adUIElement || playerContainer;
      if (adTextSource) {
        const playerText = adTextSource.textContent || '';
        const parsedTextMatch = playerText.match(/(?:[^\d]|^)([0-9]+)\s*(?:of|de|sur|out of|von|di)\s*([0-9]+)(?:[^\d]|$)/i);
        if (parsedTextMatch) {
          const parsedCurrent = parseInt(parsedTextMatch[1], 10);
          const parsedTotal = parseInt(parsedTextMatch[2], 10);
          if (parsedTotal > 1 && parsedCurrent <= parsedTotal) {
            cachedCurrentAd = Math.max(cachedCurrentAd, parsedCurrent);
            cachedTotalAds = Math.max(cachedTotalAds, parsedTotal);
          }
        }
      }
    }

    const isOnFinalAd = (cachedCurrentAd || 1) >= (cachedTotalAds || 1);
    const isAdMediaFinished = video && video.duration > 0 && video.currentTime >= video.duration - 0.5;
    const isAdsDone = (isOnFinalAd && (!rawAdShowing || isAdMediaFinished)) || chromaAdSkipped;

    const spinner = adOverlayRoot.querySelector('.chroma-spinner, .chroma-checkmark');
    const titleEl = adOverlayRoot.querySelector('.chroma-title');
    const subtitleEl = adOverlayRoot.querySelector('.chroma-subtitle');
    const progressBar = adOverlayRoot.querySelector('.chroma-progress-bar');

    if (isAdsDone) {
      if (spinner && spinner.className !== 'chroma-checkmark') spinner.className = 'chroma-checkmark';
      if (titleEl) titleEl.textContent = 'Ads Cleared';
      if (subtitleEl) subtitleEl.textContent = 'Loading Video...';
      if (progressBar) progressBar.style.width = '100%';
    } else {
      if (spinner && spinner.className !== 'chroma-spinner') spinner.className = 'chroma-spinner';
      if (titleEl) titleEl.textContent = 'Chroma Active';

      if (subtitleEl) {
        if (cachedTotalAds > 1) {
          subtitleEl.textContent = `Accelerating Ad (${cachedCurrentAd} of ${cachedTotalAds})...`;
        } else {
          subtitleEl.textContent = 'Accelerating Ad...';
        }
      }

      if (video && video.duration > 0 && rawAdShowing) {
        let videoPercent = (video.currentTime / video.duration) * 100;
        if (videoPercent > 100) videoPercent = 100;

        let totalPercent = videoPercent;
        if (cachedTotalAds > 1 && cachedCurrentAd <= cachedTotalAds) {
          const segmentSize = 100 / cachedTotalAds;
          const basePercent = (cachedCurrentAd - 1) * segmentSize;
          totalPercent = basePercent + (videoPercent / cachedTotalAds);
        }

        if (progressBar) progressBar.style.width = `${totalPercent}%`;
      }
    }
  }

  const enforceMuteHandler = () => {
    if (chromaAdSessionActive && targetAdVideo) {
      const isAdDetected = document.querySelector('.ad-showing, .ad-interrupting') ||
        document.querySelector('.ytp-ad-simple-ad-badge, .ytp-ad-duration-remaining, .ytp-ad-preview-text');
      if (!isAdDetected) {
        return;
      }

      if (!targetAdVideo.muted) {
        targetAdVideo.muted = true;
      }
      if (targetAdVideo.volume > 0) {
        targetAdVideo.volume = 0;
      }
    }
  };

  function cleanupVideoState() {
    if (!targetAdVideo) return;

    try {
      targetAdVideo.removeEventListener('volumechange', enforceMuteHandler);
      targetAdVideo.removeEventListener('play', enforceMuteHandler);

      const state = videoState.get(targetAdVideo);
      if (state) {
        restorePlaybackRate(targetAdVideo, state);
        if (state.chromaMuted && targetAdVideo.muted) targetAdVideo.muted = false;
        if (state.savedVolume != null && targetAdVideo.volume === 0) {
          targetAdVideo.volume = state.savedVolume;
        }
        state.listenersAdded = false;
        state.chromaMuted = false;
        state.savedVolume = null;
      }

      targetAdVideo = null;
    } catch (err) {
      if (DEBUG) console.warn('[Chroma Ad-Blocker] Error during video cleanup:', err);
    }
  }

  function handleAdAcceleration() {
    if (!CONFIG.enabled || !CONFIG.acceleration) return;

    let currentAdVideo = document.querySelector('.video-ads video, .ytp-ad-module video');
    let hasAdUI = document.querySelector(
      '.ytp-ad-simple-ad-badge, .ytp-ad-duration-remaining, .ytp-ad-text, .ytp-ad-preview-text, .ytp-ad-visit-advertiser-button'
    );

    if (!currentAdVideo) {
      const adPlayer = document.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting');
      if (adPlayer) {
        currentAdVideo = adPlayer.querySelector('video');
      }
    }

    let rawAdShowing = !!currentAdVideo;

    if (!rawAdShowing && hasAdUI) {
      currentAdVideo = document.querySelector('#movie_player video, .html5-main-video');
      rawAdShowing = !!currentAdVideo;
    }

    const video = currentAdVideo || targetAdVideo || document.querySelector('#movie_player video, .html5-main-video');
    if (!video) {
      if (!chromaAdSessionActive) {
        deactivateSessionSheet();
        if (adOverlayHost) adOverlayHost.classList.remove('active');
      }
      return;
    }

    if (rawAdShowing && currentAdVideo) {
      targetAdVideo = currentAdVideo;
    }

    if (rawAdShowing) {
      if (!chromaAdSessionActive) {
        if (DEBUG) console.log('[Chroma Ad-Blocker] Ad Session Detected');
        chromaAdSkipped = false;
        startFastAdWatcher();
      }
      chromaAdSessionActive = true;
      lastAdDetectTime = Date.now();
    }

    if (!rawAdShowing) {
      const now = Date.now();
      const timeSinceAd = lastAdDetectTime ? now - lastAdDetectTime : 0;
      const mainVideo = document.querySelector('.html5-main-video');
      const isMainVideoReady = mainVideo && mainVideo.readyState >= 3;

      if (isMainVideoReady || timeSinceAd > 5000) {
        chromaAdSessionActive = false;
        targetAdVideo = null;
      }
    }

    if (chromaAdSessionActive) {
      activateSessionSheet();
    } else {
      deactivateSessionSheet();
    }

    updateAdOverlay(video, chromaAdSessionActive, rawAdShowing, hasAdUI);

    const state = getVideoState(video);
    if (!state.listenersAdded) {
      state.listenersAdded = true;
      video.addEventListener('volumechange', enforceMuteHandler);
      video.addEventListener('play', enforceMuteHandler);
    }

    if (chromaAdSessionActive) {
      if (!video.muted) {
        video.muted = true;
        state.chromaMuted = true;
      }
      if (video.volume > 0) {
        if (state.savedVolume == null) {
          state.savedVolume = video.volume;
        }
        video.volume = 0;
      }

      if (rawAdShowing) applyAcceleratedPlaybackRate(video, state);
    } else {
      if (video.muted && state.chromaMuted) {
        video.muted = false;
      }
      const savedVol = state.savedVolume;
      if (savedVol != null) {
        if (savedVol > 0) {
          video.volume = savedVol;
        }
        state.savedVolume = null;
      }
      restorePlaybackRate(video, state);
      state.chromaMuted = false;
    }
  }

  function startFastAdWatcher() {
    if (_chromaFastWatcher) return;
    _chromaFastWatcher = true;

    const raf = (cb) => {
      if (typeof window.requestAnimationFrame === 'function') {
        return window.requestAnimationFrame(cb);
      }
      if (typeof requestAnimationFrame === 'function') {
        return requestAnimationFrame(cb);
      }
      return null;
    };

    function check() {
      fastWatcherRafId = null;
      if (!chromaAdSessionActive || !CONFIG.enabled || !CONFIG.acceleration) {
        _chromaFastWatcher = false;
        return;
      }
      handleAdAcceleration();
      if (!chromaAdSessionActive || !CONFIG.enabled || !CONFIG.acceleration) {
        _chromaFastWatcher = false;
        return;
      }
      fastWatcherRafId = raf(check);
    }
    fastWatcherRafId = raf(check);
  }

  function stopPolling() {
    if (pollingInterval == null) return;
    clearInterval(pollingInterval);
    pollingInterval = null;
    activePollIntervalMs = null;
  }

  function startPolling() {
    if (!(CONFIG.enabled && shouldAccelerate())) {
      stopPolling();
      return;
    }
    if (pollingInterval != null && activePollIntervalMs === CONFIG.checkIntervalMs) {
      return;
    }
    stopPolling();
    pollingInterval = setInterval(handleAdAcceleration, CONFIG.checkIntervalMs);
    activePollIntervalMs = CONFIG.checkIntervalMs;
  }

  function resetAdAccelerationSession() {
    if (adOverlayHost) adOverlayHost.classList.remove('active');
    chromaAdSessionActive = false;
    chromaAdSkipped = false;
    _chromaFastWatcher = false;
    if (fastWatcherRafId != null) {
      const id = fastWatcherRafId;
      fastWatcherRafId = null;
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      } else if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(id);
      }
    }
    deactivateSessionSheet();
    cleanupVideoState();
    lastAdDetectTime = 0;
    lastVideoDuration = 0;
    cachedCurrentAd = 1;
    cachedTotalAds = 1;
  }

  function initSkipButtonListener() {
    if (skipListenerAdded) return;
    skipListenerAdded = true;

    document.addEventListener('click', (e) => {
      if (!chromaAdSessionActive) return;
      if (!e || !e.target || typeof e.target.closest !== 'function') return;

      try {
        const skipButton = e.target.closest([
          '.ytp-ad-skip-button-container',
          '.ytp-ad-skip-button-slot',
          '.ytp-skip-ad-button',
          '.videoAdUiSkipButton',
          '[id^="skip-button:"]'
        ].join(','));

        if (skipButton) {
          chromaAdSkipped = true;
          if (targetAdVideo) {
            const rawAdShowing = document.getElementsByClassName('ad-showing').length > 0;
            updateAdOverlay(targetAdVideo, true, rawAdShowing);
          }
        }
      } catch (err) {
        if (DEBUG) console.warn('[Chroma Ad-Blocker] Error in skip button listener:', err);
      }
    }, true);
  }

  function syncRuntimeState() {
    if (CONFIG.enabled && shouldAccelerate()) {
      ensureSessionSheet();
      startPolling();
      initSkipButtonListener();
    } else {
      stopPolling();
      resetAdAccelerationSession();
    }
  }

  function onYTNavigate() {
    resetAdAccelerationSession();
    startPolling();
  }

  document.addEventListener('yt-navigate-finish', onYTNavigate);
  document.addEventListener('yt-page-data-updated', onYTNavigate);

  // ─── CHROME STORAGE / MESSAGE LIFECYCLE ─────
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type !== 'CONFIG_UPDATE') return;
      if (!configReady) {
        pendingConfigPatch = {
          ...(pendingConfigPatch || {}),
          ...getValidatedConfigPatch(msg.config)
        };
        return;
      }
      applyValidatedConfig(msg.config, false);
      syncRuntimeState();
    });
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let changed = false;

      if (changes.whitelist) {
        const nextWhitelisted = matchesCurrentHostname(changes.whitelist.newValue);
        if (!configReady) {
          pendingWhitelistState = nextWhitelisted;
        } else if (nextWhitelisted !== isWhitelisted) {
          isWhitelisted = nextWhitelisted;
          refreshEffectiveConfig();
          changed = true;
        }
      }

      if (changes.config) {
        const patch = getValidatedConfigPatch(changes.config.newValue);
        if (!configReady) {
          pendingConfigPatch = { ...(pendingConfigPatch || {}), ...patch };
        } else {
          applyValidatedConfig(patch, false);
          changed = true;
        }
      }

      if (changed) {
        syncRuntimeState();
      }
    });
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
    chrome.storage.local.get(['config', 'whitelist']).then((data) => {
      isWhitelisted = matchesCurrentHostname(data?.whitelist);
      if (pendingWhitelistState !== null) {
        isWhitelisted = pendingWhitelistState;
        pendingWhitelistState = null;
      }
      applyValidatedConfig(data?.config || {}, true);
      if (pendingConfigPatch) {
        applyValidatedConfig(pendingConfigPatch, false);
        pendingConfigPatch = null;
      }
      configReady = true;
      syncRuntimeState();
    }).catch(() => {
      Object.assign(SOURCE_CONFIG, {
        enabled: false,
        acceleration: false,
        accelerationSpeed: 8,
        checkIntervalMs: 300
      });
      if (pendingWhitelistState !== null) {
        isWhitelisted = pendingWhitelistState;
        pendingWhitelistState = null;
      }
      refreshEffectiveConfig();
      if (pendingConfigPatch) {
        applyValidatedConfig(pendingConfigPatch, false);
        pendingConfigPatch = null;
      }
      configReady = true;
      syncRuntimeState();
    });
  }

  // ─── TESTING EXPORTS ─────
  if (typeof globalThis !== 'undefined' && globalThis.__CHROMA_INTERNAL_TEST_STRICT__ === true) {
    globalThis.CONFIG = CONFIG;
    globalThis.shouldAccelerate = shouldAccelerate;
    globalThis.initAdOverlay = initAdOverlay;
    globalThis.handleAdAcceleration = handleAdAcceleration;
    globalThis.resetAdAccelerationSession = resetAdAccelerationSession;
    globalThis.__CHROMA_STATE_BRIDGE__ = {
      get chromaAdSessionActive() { return chromaAdSessionActive; },
      set chromaAdSessionActive(v) { chromaAdSessionActive = v; },
      get chromaAdSkipped() { return chromaAdSkipped; },
      set chromaAdSkipped(v) { chromaAdSkipped = v; },
      get lastAdDetectTime() { return lastAdDetectTime; },
      set lastAdDetectTime(v) { lastAdDetectTime = v; }
    };
  }
})();
