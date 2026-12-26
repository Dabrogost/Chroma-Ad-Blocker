/**
 * Chroma Ad-Blocker - Shared UI logic.
 * Coordinates shared popup/settings controls and delegates proxy rendering.
 */

'use strict';

const ChromaApp = (() => {
  const { $, escapeHTML, appendElement, clearElement, setText, addKeyboardActivation } = globalThis.ChromaDom;
  const { getRegistrableDomain } = globalThis.ChromaDomain;

  const RELEASES_PAGE = 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/latest';
  const PROXY_SETTINGS_PATH = 'ui/settings.html#proxySection';
  const UPDATE_SETTINGS_PATH = 'ui/settings.html#updatesSection';
  const SETTINGS_SECTION_IDS = [
    'protectionSection',
    'filterListsSection',
    'proxySection',
    'healthSection',
    'statsSection',
    'updatesSection',
    'userScriptletsSection',
    'zapperRulesSection',
    'requestLogSection',
    'backupSection'
  ];
  const CONFIG_TOGGLES = [
    ['toggleNetwork',      'networkBlocking',          true],
    ['toggleTrackingUrlCleanup', 'trackingUrlCleanup', true],
    ['toggleDeAmpLinks',   'deAmpLinks',               false],
    ['toggleStripping',    'stripping',                true],
    ['toggleSpotifyAdBlocking', 'spotifyAdBlocking',   false],
    ['toggleAcceleration', 'acceleration',             false],
    ['toggleCosmetic',     'cosmetic',                 true],
    ['toggleShorts',       'hideShorts',               false],
    ['toggleMerch',        'hideMerch',                true],
    ['toggleOffers',       'hideOffers',               true],
    ['toggleWarnings',     'suppressWarnings',         true],
    ['toggleQuietConsole', 'quietConsole',             false, { masterLinked: false }],
    ['toggleShowBlockedBadge', 'showBlockedBadge',     true,  { masterLinked: false }],
    ['toggleFingerprintRandomization', 'fingerprintRandomization', false],
    ['toggleBrowserPrivacyHardening', 'browserPrivacyHardening', false],
    ['toggleGeolocationProtection', 'geolocationProtection', false],
  ];

  function publishUpdateCheckResult(result) {
    globalThis.ChromaLatestUpdateCheck = result || null;
    const EventCtor = globalThis.CustomEvent || globalThis.window?.CustomEvent;
    const target = typeof globalThis.dispatchEvent === 'function' ? globalThis : globalThis.window;
    if (typeof EventCtor === 'function' && typeof target?.dispatchEvent === 'function') {
      target.dispatchEvent(new EventCtor('chroma:update-check-result', { detail: result || null }));
    }
  }

  function isSettingsPage() {
    const path = globalThis.location?.pathname || '';
    return path.endsWith('/settings.html') || path.endsWith('\\settings.html');
  }

  function openProxySettings() {
    const url = chrome.runtime.getURL(PROXY_SETTINGS_PATH);
    if (chrome.tabs?.create) {
      chrome.tabs.create({ url });
    } else if (chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      window.open(url);
    }
  }

  function openSettingsPage() {
    if (chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      window.open(chrome.runtime.getURL('ui/settings.html'));
    }
  }

  function openUpdatesSettings() {
    const url = chrome.runtime.getURL(UPDATE_SETTINGS_PATH);
    if (isSettingsPage()) {
      globalThis.location.hash = '#updatesSection';
      const section = $('updatesSection') || $('updaterPanel');
      section?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' });
    } else if (chrome.tabs?.create) {
      chrome.tabs.create({ url });
    } else {
      window.open(url);
    }
  }

  function scrollToSettingsHash() {
    const hash = globalThis.location?.hash || '';
    let sectionId = '';
    try {
      sectionId = hash.startsWith('#') ? decodeURIComponent(hash.slice(1)) : '';
    } catch {
      sectionId = '';
    }
    if (!SETTINGS_SECTION_IDS.includes(sectionId)) return;

    const scroll = (behavior = 'smooth') => {
      $(sectionId)?.scrollIntoView?.({ behavior: scrollBehavior(behavior), block: 'start' });
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => scroll());
    } else {
      Promise.resolve().then(scroll);
    }
    setTimeout(() => scroll('auto'), 160);
  }

  function formatCount(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString() : '0';
  }

  function trimCompactDecimal(value) {
    return value.toFixed(1).replace(/\.0$/, '');
  }

  function formatCompactCount(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    const absolute = Math.abs(number);
    if (absolute < 1000) return Math.round(number).toLocaleString();

    const units = [
      { value: 1e12, suffix: 't' },
      { value: 1e9, suffix: 'b' },
      { value: 1e6, suffix: 'm' },
      { value: 1e3, suffix: 'k' }
    ];

    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      if (absolute < unit.value) continue;

      const scaled = number / unit.value;
      if (Math.abs(Number(scaled.toFixed(1))) >= 1000 && i > 0) {
        const larger = units[i - 1];
        return `${trimCompactDecimal(number / larger.value)}${larger.suffix}`;
      }
      return `${trimCompactDecimal(scaled)}${unit.suffix}`;
    }

    return formatCount(number);
  }

  function formatSubscriptionCompatibility(sub, runtimeStats = {}) {
    const compatibility = sub?.compatibility || {};
    const translated = Number(compatibility.translatedRegexFilter) || 0;
    const unsupported = Number(compatibility.unsupportedUrlFilter) || 0;
    const browserUnsupported = Number(runtimeStats.browserUnsupportedRegexRuleCount) || 0;
    const regexQuotaTrimmed = Number(runtimeStats.regexQuotaTrimCount) || 0;
    const budgetTrimmed = Number(runtimeStats.budgetTrimCount) || 0;
    const parts = [];
    if (translated > 0) {
      parts.push(`${formatCount(translated)} translated`);
    }
    if (unsupported > 0) {
      parts.push(`${formatCount(unsupported)} parser-skipped`);
    }
    if (browserUnsupported > 0) {
      parts.push(`${formatCount(browserUnsupported)} unsupported by this browser`);
    }
    if (regexQuotaTrimmed > 0) {
      parts.push(`${formatCount(regexQuotaTrimmed)} regex quota-limited`);
    }
    if (budgetTrimmed > 0) {
      parts.push(`${formatCount(budgetTrimmed)} budget-limited`);
    }
    return parts.length ? `Network compatibility: ${parts.join(' \u00b7 ')}` : '';
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Number(seconds) || 0);
    if (total < 60) return `${Math.round(total)}s`;
    if (total < 3600) return `${Math.round(total / 60)}m`;
    return `${(total / 3600).toFixed(total < 36000 ? 1 : 0)}h`;
  }

  function formatStatusLabel(value) {
    const label = String(value || 'unknown');
    return label.charAt(0).toUpperCase() + label.slice(1);
  }

  function getStatsTotals(stats) {
    return stats?.totals || {};
  }

  function getCleanupTotal(totals) {
    return (Number(totals?.cosmeticHides) || 0) + (Number(totals?.youtubePayloadCleans) || 0);
  }

  function getProxyActivityTotal(totals) {
    return (Number(totals?.proxyTests) || 0) + (Number(totals?.proxyAuthChallenges) || 0);
  }

  function setSectionLoading(id) {
    const el = $(id);
    if (!el) return;
    el.classList.add('is-loading');
    el.classList.remove('is-hydrated', 'hydration-fade-in');
  }

  function setSectionReady(id) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('is-loading');
    el.classList.add('is-hydrated', 'hydration-fade-in');
  }

  function setSectionError(id, message) {
    const el = $(id);
    if (!el) return;
    clearElement(el);
    appendElement(el, 'div', 'hydration-error', message);
    setSectionReady(id);
  }

  function appendLoadingRow(parent, text) {
    const row = appendElement(parent, 'div', 'toggle-row loading-row');
    appendElement(row, 'span', 'loading-text', text);
    return row;
  }

  function setStatsControlsPending(pending, { disable = pending } = {}) {
    ['statsModeSelect', 'statsRetentionSelect'].forEach(id => {
      const el = $(id);
      if (!el) return;
      el.disabled = !!disable;
      el.classList.toggle('control-pending', !!pending);
    });
  }

  function setControlsPending(pending) {
    const ids = ['toggleEnabled', 'toggleWhitelist', 'toggleFprWhitelist', ...CONFIG_TOGGLES.map(([id]) => id)];
    ids.forEach(id => {
      const el = $(id);
      if (!el) return;
      el.disabled = pending;
      el.classList.toggle('control-pending', pending);
      el.closest?.('.toggle-row')?.classList.toggle('control-pending', pending);
    });
    document.querySelectorAll('.speed-btn').forEach(btn => {
      btn.disabled = pending;
      btn.classList.toggle('control-pending', pending);
    });
  }

  function setControlPending(id, pending, options = {}) {
    const el = $(id);
    if (!el) return;
    const disable = options.disable ?? true;
    const visual = options.visual ?? true;
    el.disabled = pending && disable;
    el.classList.toggle('control-pending', pending && visual);
    el.closest?.('.toggle-row')?.classList.toggle('control-pending', pending && visual);
  }

  async function safeHydrateSection(name, fn) {
    try {
      return await fn();
    } catch (error) {
      console.error(`Chroma ${name} hydration failed:`, error);
      return null;
    }
  }

  const healthPanel = globalThis.ChromaHealthUI?.createController({
    $,
    appendElement,
    formatCount,
    formatStatusLabel,
    setSectionLoading,
    setSectionReady,
    notifyBackground,
    MSG,
    isSettingsPage
  }) || { loadHealthPanel: async () => {} };

  function loadHealthPanel() {
    return healthPanel.loadHealthPanel();
  }

  let reduceMotion = false;
  let animatedBorderGlow = false;

  function scrollBehavior(behavior = 'smooth') {
    return reduceMotion || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : behavior;
  }

  async function initAppearancePreferences() {
    const motionToggle = $('toggleReduceMotion');
    const motionFeedback = motionToggle ? controlFeedback('toggleReduceMotion') : null;
    const borderGlowToggle = $('toggleAnimatedBorderGlow');
    const borderGlowFeedback = borderGlowToggle ? controlFeedback('toggleAnimatedBorderGlow') : null;

    const applyMotion = value => {
      reduceMotion = value === true;
      document.documentElement.classList.toggle('reduce-motion', reduceMotion);
      if (motionToggle) motionToggle.checked = reduceMotion;
    };

    const applyBorderGlow = value => {
      animatedBorderGlow = value === true;
      document.documentElement.classList.toggle('animated-border-glow', animatedBorderGlow);
      if (borderGlowToggle) borderGlowToggle.checked = animatedBorderGlow;
    };

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.uiReduceMotion) applyMotion(changes.uiReduceMotion.newValue);
      if (changes.uiAnimatedBorderGlow) applyBorderGlow(changes.uiAnimatedBorderGlow.newValue);
    });

    if (motionToggle) motionToggle.disabled = true;
    if (borderGlowToggle) borderGlowToggle.disabled = true;
    try {
      const stored = await chrome.storage.local.get(['uiReduceMotion', 'uiAnimatedBorderGlow']);
      applyMotion(stored.uiReduceMotion);
      applyBorderGlow(stored.uiAnimatedBorderGlow);
    } catch (error) {
      if (motionFeedback) motionFeedback.textContent = 'Could not load the motion preference. Choose it again to retry.';
      if (borderGlowFeedback) borderGlowFeedback.textContent = 'Could not load the border glow preference. Choose it again to retry.';
      console.error('Chroma appearance preferences could not be loaded:', error);
    } finally {
      if (motionToggle) motionToggle.disabled = false;
      if (borderGlowToggle) borderGlowToggle.disabled = false;
    }

    motionToggle?.addEventListener('change', async () => {
      const previous = reduceMotion;
      applyMotion(motionToggle.checked);
      motionToggle.disabled = true;
      if (motionFeedback) motionFeedback.textContent = '';
      try {
        await chrome.storage.local.set({ uiReduceMotion: reduceMotion });
      } catch (error) {
        applyMotion(previous);
        if (motionFeedback) motionFeedback.textContent = 'Could not save the motion preference. Please try again.';
        console.error('Chroma motion preference could not be saved:', error);
      } finally {
        motionToggle.disabled = false;
      }
    });

    borderGlowToggle?.addEventListener('change', async () => {
      const previous = animatedBorderGlow;
      applyBorderGlow(borderGlowToggle.checked);
      borderGlowToggle.disabled = true;
      if (borderGlowFeedback) borderGlowFeedback.textContent = '';
      try {
        await chrome.storage.local.set({ uiAnimatedBorderGlow: animatedBorderGlow });
      } catch (error) {
        applyBorderGlow(previous);
        if (borderGlowFeedback) borderGlowFeedback.textContent = 'Could not save the border glow preference. Please try again.';
        console.error('Chroma border glow preference could not be saved:', error);
      } finally {
        borderGlowToggle.disabled = false;
      }
    });
  }

  function controlFeedback(id) {
    const control = $(id);
    const parent = control?.closest('.toggle-row')?.querySelector('.toggle-info');
    if (!parent) return $('protectionFeedback');
    let feedback = parent.querySelector('.control-feedback');
    if (!feedback) {
      feedback = appendElement(parent, 'span', 'control-feedback');
      feedback.setAttribute('role', 'status');
      feedback.setAttribute('aria-live', 'polite');
    }
    return feedback;
  }

  async function sendMutation(message, feedback = null) {
    if (typeof feedback === 'string') feedback = $(feedback);
    if (feedback) feedback.textContent = '';
    try {
      const result = await notifyBackground(message);
      if (!result || result.ok === false) throw new Error(result?.error || 'No response');
      return result;
    } catch (error) {
      console.error('Chroma mutation failed:', error);
      if (feedback) feedback.textContent = 'Could not save this change. Please try again.';
      return null;
    }
  }

  function renderStatsHero(stats) {
    const totals = getStatsTotals(stats);
    setText('statProtectionEvents', formatCompactCount(totals.protectionEvents));
    setText('statBreakdownNetwork', formatCompactCount(totals.networkBlocks));
    setText('statBreakdownCleanup', formatCompactCount(getCleanupTotal(totals)));
    setText('statBreakdownScriptlets', formatCompactCount(totals.scriptletHits));
    setText('statBreakdownProxy', formatCompactCount(getProxyActivityTotal(totals)));
    $('cardNetwork')?.setAttribute('aria-busy', 'false');
  }

  function addStatsMiniCard(parent, label, value) {
    const card = appendElement(parent, 'div', 'stats-mini-card');
    appendElement(card, 'div', 'stats-mini-card__label', label);
    appendElement(card, 'div', 'stats-mini-card__value', value);
    return card;
  }

  function addStatsRow(parent, title, meta, value) {
    const row = appendElement(parent, 'div', 'stats-row');
    const main = appendElement(row, 'div');
    appendElement(main, 'div', 'stats-row__title', title);
    if (meta) appendElement(main, 'div', 'stats-row__meta', meta);
    appendElement(row, 'div', 'stats-row__value', value);
    return row;
  }

  function renderEmptyStatsList(parent, text) {
    appendElement(parent, 'div', 'stats-empty', text);
  }

  function getStatsBucketTotal(bucket) {
    return (
      (Number(bucket?.protectionEvents) || 0) +
      (Number(bucket?.networkAllows) || 0) +
      (Number(bucket?.unknownDnrMatches) || 0) +
      (Number(bucket?.scriptletErrors) || 0)
    );
  }

  function getRuleDisplayTitle(rule) {
    if (rule?.scriptlet) return rule.scriptlet;
    if (!rule?.ruleId) return rule?.key || 'Rule';
    const blocks = Number(rule.networkBlocks) || 0;
    const allows = Number(rule.networkAllows) || 0;
    if (allows > 0 && blocks === 0) return `Allow Rule ${rule.ruleId}`;
    if (allows > 0 && blocks > 0) return `Mixed Rule ${rule.ruleId}`;
    return `Rule ${rule.ruleId}`;
  }

  function getRuleDisplayMeta(rule) {
    const meta = [rule?.ruleSource, rule?.rulesetId].filter(Boolean);
    const blocks = Number(rule?.networkBlocks) || 0;
    const allows = Number(rule?.networkAllows) || 0;
    const unknown = Number(rule?.unknownDnrMatches) || 0;
    if (blocks > 0) meta.push(`Blocks ${formatCompactCount(blocks)}`);
    if (allows > 0) meta.push(`Allow-rule matches ${formatCompactCount(allows)}`);
    if (unknown > 0) meta.push(`Matches ${formatCompactCount(unknown)}`);
    return meta.join(' - ');
  }

  function getEventTitle(event) {
    if (event?.layer === 'youtube' && event?.type === 'payload') {
      const modified = (Number(event.payloadsModified) || 0) + (Number(event.fieldsPruned) || 0) + (Number(event.adObjectsRemoved) || 0);
      return modified > 0 ? 'Payload cleanup' : 'Payload inspection';
    }
    const layer = event?.layer || 'event';
    const type = event?.type || 'match';
    return `${layer} - ${type}`;
  }

  function getEventMeta(event) {
    const metaParts = [event.domain, event.resourceType, event.ruleSource, event.scriptlet].filter(Boolean);
    if (event.layer === 'youtube' && event.type === 'payload') {
      if (event.source) metaParts.push(event.source);
      if (Number(event.payloadsModified)) metaParts.push(`Modified ${formatCount(event.payloadsModified)}`);
      if (Number(event.fieldsPruned)) metaParts.push(`Fields ${formatCount(event.fieldsPruned)}`);
      if (Number(event.adObjectsRemoved)) metaParts.push(`Ad objects ${formatCount(event.adObjectsRemoved)}`);
    }
    if (event.url) metaParts.push(event.url);
    return metaParts.join(' - ');
  }

  function getEventValue(event) {
    if (event?.layer === 'youtube' && event?.type === 'payload') {
      return event.payloadsModified || event.payloadsInspected || event.count || 1;
    }
    return event?.count || 1;
  }

  function getEmptyStats() {
    return {
      settings: { mode: 'aggregated', retentionDays: 90 },
      totals: {},
      ranges: {
        today: {},
        last7Days: {},
        last30Days: {},
        allTime: {}
      },
      bySite: {},
      byRule: {},
      byDay: {},
      recentEvents: [],
      timeSavedSeconds: 0
    };
  }

  function renderStatsPanel(stats, { unavailable = false } = {}) {
    if (!isSettingsPage()) return;
    const totals = getStatsTotals(stats);
    const topCards = $('statisticsTopCards');
    const rangeSummary = $('statsRangeSummary');
    const sitesList = $('statsSitesList');
    const rulesList = $('statsRulesList');
    const timelineList = $('statsTimelineList');
    const eventsList = $('statsEventsList');
    const modeSelect = $('statsModeSelect');
    const retentionSelect = $('statsRetentionSelect');
    if (!topCards) return;
    const emptyText = unavailable ? 'No stats available.' : null;

    clearElement(topCards);
    addStatsMiniCard(topCards, 'Total Protection Events', formatCompactCount(totals.protectionEvents));
    addStatsMiniCard(topCards, 'Network Actions', formatCompactCount(totals.networkBlocks));
    addStatsMiniCard(topCards, 'Ad Cleanups', formatCompactCount(getCleanupTotal(totals)));
    addStatsMiniCard(topCards, 'Scriptlet Runs', formatCompactCount(totals.scriptletHits));
    addStatsMiniCard(topCards, 'Warnings Suppressed', formatCompactCount(totals.warningSuppressions));
    addStatsMiniCard(topCards, 'Local Zapper Hits', formatCompactCount(totals.zapperHits));
    addStatsMiniCard(topCards, 'Proxy Activity', formatCompactCount(getProxyActivityTotal(totals)));
    addStatsMiniCard(topCards, 'Time Saved (est.)', formatDuration(stats?.timeSavedSeconds));

    if (rangeSummary) {
      clearElement(rangeSummary);
      addStatsMiniCard(rangeSummary, 'Today (UTC)', formatCompactCount(stats?.ranges?.today?.protectionEvents));
      addStatsMiniCard(rangeSummary, '7 Days', formatCompactCount(stats?.ranges?.last7Days?.protectionEvents));
      addStatsMiniCard(rangeSummary, '30 Days', formatCompactCount(stats?.ranges?.last30Days?.protectionEvents));
      addStatsMiniCard(rangeSummary, 'All Time', formatCompactCount(stats?.ranges?.allTime?.protectionEvents));
    }

    if (sitesList) {
      clearElement(sitesList);
      const sites = Object.values(stats?.bySite || {})
        .sort((a, b) => getStatsBucketTotal(b) - getStatsBucketTotal(a))
        .slice(0, 10);
      if (sites.length === 0) renderEmptyStatsList(sitesList, emptyText || 'No site stats yet.');
      for (const site of sites) {
        const last = site.lastSeen ? new Date(site.lastSeen).toLocaleString() : 'Never';
        const meta = `Network ${formatCompactCount(site.networkBlocks)} - Allow-rule matches ${formatCompactCount(site.networkAllows)} - Cleanup ${formatCompactCount(getCleanupTotal(site))} - Last seen ${last}`;
        addStatsRow(sitesList, site.domain || 'unknown', meta, formatCompactCount(getStatsBucketTotal(site)));
      }
    }

    if (rulesList) {
      clearElement(rulesList);
      const rules = Object.values(stats?.byRule || {})
        .sort((a, b) => getStatsBucketTotal(b) - getStatsBucketTotal(a))
        .slice(0, 10);
      if (rules.length === 0) renderEmptyStatsList(rulesList, emptyText || 'No rule stats yet.');
      for (const rule of rules) {
        const title = getRuleDisplayTitle(rule);
        const meta = getRuleDisplayMeta(rule);
        const value = formatCompactCount(getStatsBucketTotal(rule));
        addStatsRow(rulesList, title, meta, value);
      }
    }

    if (timelineList) {
      clearElement(timelineList);
      const days = Object.values(stats?.byDay || {})
        .sort((a, b) => String(a.day).localeCompare(String(b.day)))
        .slice(-14);
      const max = Math.max(1, ...days.map(day => Number(day.protectionEvents) || 0));
      if (days.length === 0) renderEmptyStatsList(timelineList, emptyText || 'No timeline data yet.');
      for (const day of days) {
        const row = addStatsRow(timelineList, day.day, '', formatCompactCount(day.protectionEvents));
        const bar = appendElement(row.firstChild, 'div', 'stats-bar');
        const fill = appendElement(bar, 'div', 'stats-bar__fill');
        const fillLevel = Math.max(1, Math.min(20, Math.ceil(((day.protectionEvents || 0) / max) * 20)));
        fill.classList.add(`stats-bar__fill--${fillLevel}`);
      }
    }

    if (eventsList) {
      clearElement(eventsList);
      const events = Array.isArray(stats?.recentEvents) ? stats.recentEvents.slice(0, 12) : [];
      if (events.length === 0) renderEmptyStatsList(eventsList, emptyText || 'No recent events yet.');
      for (const event of events) {
        addStatsRow(eventsList, getEventTitle(event), getEventMeta(event), formatCompactCount(getEventValue(event)));
      }
    }

    if (modeSelect) modeSelect.value = stats?.settings?.mode || 'aggregated';
    if (retentionSelect) retentionSelect.value = String(stats?.settings?.retentionDays || 90);
    [
      'statisticsTopCards',
      'statsRangeSummary',
      'statsSitesList',
      'statsRulesList',
      'statsTimelineList',
      'statsEventsList'
    ].forEach(setSectionReady);
  }

  async function loadStatsUI() {
    let stats = null;
    let available = false;
    [
      'statisticsTopCards',
      'statsRangeSummary',
      'statsSitesList',
      'statsRulesList',
      'statsTimelineList',
      'statsEventsList'
    ].forEach(setSectionLoading);
    setStatsControlsPending(true);
    try {
      const message = isSettingsPage()
        ? { type: MSG.STATS_GET }
        : { type: MSG.STATS_GET, options: { summaryOnly: true } };
      stats = await notifyBackground(message) || null;
      if (stats?.ok === false) stats = null;
      available = !!stats;
    } catch (error) {
      console.error('Chroma stats failed to load:', error);
      stats = null;
    }
    renderStatsHero(stats);
    renderStatsPanel(available ? stats : getEmptyStats(), { unavailable: !available });
    setStatsControlsPending(false, { disable: !available });
    return stats;
  }

  async function initSharedUI() {
    const settingsMode = isSettingsPage();
    globalThis.ChromaComponents?.renderPageShell({ settingsMode });
    // Text fields can match :focus-visible after a pointer click. Keep the
    // navigation ring separate from their normal editing focus highlight.
    document.addEventListener('pointerdown', () => {
      document.documentElement.classList.add('pointer-navigation');
    }, true);
    document.addEventListener('keydown', event => {
      if (event.key === 'Tab') document.documentElement.classList.remove('pointer-navigation');
    }, true);
    safeHydrateSection('appearance preferences', initAppearancePreferences);

    let config = {};
    let configReady = false;
    let pendingProtectionMutations = 0;
    let refreshRequestLogUI = null;

    function isValidConfigResponse(value) {
      return Boolean(value && typeof value === 'object' && !Array.isArray(value) && value.ok !== false);
    }

    function hasPendingProtectionControls() {
      if (pendingProtectionMutations > 0) return true;
      if ($('toggleEnabled')?.classList?.contains?.('control-pending')) return true;
      if (CONFIG_TOGGLES.some(([id]) => $(id)?.classList?.contains?.('control-pending'))) return true;
      return !!document.querySelector('.speed-btn.control-pending');
    }

    const refreshOnStorageChange = (changes, area) => {
      if (area !== 'local') return;
      if (changes.statsV2) {
        safeHydrateSection('stats', loadStatsUI);
      }
      if (settingsMode && changes.localCosmeticRules) {
        safeHydrateSection('local zapper rules', loadLocalZapperRulesUI);
      }
      if (changes.requestLog && typeof refreshRequestLogUI === 'function') {
        safeHydrateSection('request log', () => refreshRequestLogUI());
      }
      if (
        configReady &&
        changes.config?.newValue &&
        typeof changes.config.newValue === 'object' &&
        !Array.isArray(changes.config.newValue) &&
        Object.keys(changes.config.newValue).length > 0 &&
        !hasPendingProtectionControls()
      ) {
        config = { ...config, ...changes.config.newValue };
        const enabled = config.enabled !== false;
        if ($('toggleEnabled')) {
          $('toggleEnabled').checked = enabled;
          updateStatusDot(enabled);
        }
        syncUI(config, enabled);
        syncSpeedUI(config.accelerationSpeed ?? 8, enabled && !!config.acceleration);
      }
    };

    if (!settingsMode) {
      chrome.storage.onChanged.addListener(refreshOnStorageChange);
      safeHydrateSection('stats', loadStatsUI);
    }

    const manifest = chrome.runtime.getManifest();
    if ($('versionText')) {
      $('versionText').textContent = `v${manifest.version} \u00b7 MV3`;
    }

    notifyBackground({ type: MSG.UPDATE_CHECK }).then(result => {
      publishUpdateCheckResult(result);
      if (!result || !result.updateAvailable) return;
      const guidedInstallReady = (
        result.assetStatus === 'found'
        && result.asset?.downloadUrl
        && result.updateManifestStatus === 'found'
        && result.updateManifestAsset?.downloadUrl
      );
      const banner = document.createElement('div');
      banner.id = 'updateBanner';
      banner.className = 'update-banner';

      const updateLink = document.createElement('a');
      updateLink.href = guidedInstallReady ? chrome.runtime.getURL(UPDATE_SETTINGS_PATH) : RELEASES_PAGE;
      if (!guidedInstallReady) {
        updateLink.target = '_blank';
        updateLink.rel = 'noopener';
      }
      updateLink.className = 'update-banner__link';
      updateLink.textContent = guidedInstallReady
        ? `Update to v${result.latestVersion}`
        : `\u2191 v${result.latestVersion} available`;

      const githubSpan = document.createElement('span');
      githubSpan.className = 'update-banner__source';
      githubSpan.textContent = guidedInstallReady ? 'guided install' : 'on GitHub';

      const dismissBtn = document.createElement('button');
      dismissBtn.id = 'dismissUpdate';
      dismissBtn.className = 'update-banner__dismiss';
      dismissBtn.title = 'Dismiss';
      dismissBtn.textContent = '\u2715';

      banner.appendChild(updateLink);
      banner.appendChild(githubSpan);
      banner.appendChild(dismissBtn);
      document.querySelector('.section-title')?.before(banner);
      if (guidedInstallReady) {
        updateLink.addEventListener('click', event => {
          event.preventDefault();
          openUpdatesSettings();
        });
      }
      dismissBtn.addEventListener('click', () => banner.remove());
    }).catch(error => console.error('Chroma update check failed:', error));

    let protectionMutationSeq = 0;
    const lastControlMutationSeq = new Map();

    const syncUI = (cfg, masterOn, minSeq = Infinity) => {
      for (const [elId, key, def, options = {}] of CONFIG_TOGGLES) {
        if ((lastControlMutationSeq.get(key) || 0) > minSeq) continue;
        if ($(elId)) {
          $(elId).checked = options.masterLinked === false
            ? (cfg[key] ?? config[key] ?? def)
            : (masterOn ? (cfg[key] ?? def) : false);
        }
      }
    };

    function syncSpeedUI(speed, accelerationOn) {
      const row = $('speedSelectorRow');
      if (row) row.classList.toggle('disabled', !accelerationOn);
      document.querySelectorAll('.speed-btn').forEach(btn => {
        const selected = parseInt(btn.dataset.speed) === speed;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-pressed', String(selected));
        btn.disabled = !accelerationOn || !!$('toggleAcceleration')?.disabled || btn.classList.contains('control-pending');
      });
      setText('accelerationSpeedHelp', accelerationOn
        ? 'Choose how quickly detected ads play while muted.'
        : 'Enable YouTube ad acceleration to choose a speed.');
    }

    function getActiveSpeed() {
      return parseInt(document.querySelector('.speed-btn.active')?.dataset.speed ?? config.accelerationSpeed ?? 8);
    }

    function captureProtectionState() {
      return {
        enabled: $('toggleEnabled')?.checked ?? true,
        speed: getActiveSpeed(),
        toggles: Object.fromEntries(CONFIG_TOGGLES.map(([id, key, def]) => [id, $(id)?.checked ?? (config[key] ?? def)]))
      };
    }

    function restoreProtectionState(state) {
      if (!state) return;
      if ($('toggleEnabled')) $('toggleEnabled').checked = state.enabled;
      updateStatusDot(state.enabled);
      for (const [id, checked] of Object.entries(state.toggles || {})) {
        if ($(id)) $(id).checked = checked;
      }
      syncSpeedUI(state.speed ?? 8, !!state.toggles?.toggleAcceleration && state.enabled);
      const rowFpr = $('rowFprWhitelist');
      const fprEnabled = $('toggleFingerprintRandomization')?.checked ?? state.toggles?.toggleFingerprintRandomization ?? !!config.fingerprintRandomization;
      if (rowFpr) rowFpr.classList.toggle('is-visible', !!(fprEnabled && $('toggleEnabled')?.checked));
    }

    function updateStatusDot(active) {
      setText('protectionStatusText', active ? 'Protection on' : 'Protection off');
      const dot = $('statusDot');
      if (!dot) return;
      if (active) {
        dot.classList.remove('off');
        dot.title = 'Active';
      } else {
        dot.classList.add('off');
        dot.title = 'Disabled';
      }
    }

    function showConfigLoadError(message) {
      const anchor = $('toggleNetwork') || $('toggleWhitelist');
      const controls = anchor?.closest?.('.protection-list');
      if (!controls || controls.querySelector('.hydration-error')) return;
      const error = document.createElement('div');
      error.className = 'hydration-error hydration-error--inline';
      error.textContent = message;
      controls.prepend(error);
    }

    function failSettingsHydration(message) {
      setText('protectionStatusText', 'Protection unavailable');
      showConfigLoadError(message);
      renderStatsHero(null);
      [
        'healthPanelBody',
        'statisticsTopCards',
        'statsRangeSummary',
        'statsSitesList',
        'statsRulesList',
        'statsTimelineList',
        'statsEventsList',
        'subscriptionList',
        'userScriptletSourceList',
        'proxyRouterContainer',
        'localZapperRules'
      ].forEach(id => setSectionError(id, 'Unavailable until the extension background responds.'));
      setStatsControlsPending(true);
      setControlsPending(true);
    }

    setControlsPending(true);
    setStatsControlsPending(true);

    function setProtectionTogglePending(id, pending) {
      setControlPending(id, pending, { disable: settingsMode, visual: settingsMode });
    }

    try {
      const configResponse = await notifyBackground({ type: MSG.CONFIG_GET });
      const validConfig = isValidConfigResponse(configResponse);
      if (!validConfig && settingsMode) {
        failSettingsHydration('Settings are unavailable until the extension background responds.');
        return;
      }
      config = validConfig ? configResponse : {};
    } catch (error) {
      console.error('Chroma config failed to load:', error);
      if (settingsMode) {
        failSettingsHydration('Settings are unavailable until the extension background responds.');
      } else {
        showConfigLoadError('Settings are unavailable until the extension background responds.');
      }
      return;
    }

    const isEnabled = config.enabled !== false;
    if ($('toggleEnabled')) {
      $('toggleEnabled').checked = isEnabled;
      updateStatusDot(isEnabled);
    }
    syncUI(config, isEnabled);
    setControlsPending(false);
    configReady = true;
    syncSpeedUI(config.accelerationSpeed ?? 8, isEnabled && !!config.acceleration);
    CONFIG_TOGGLES.forEach(([id]) => controlFeedback(id));
    setControlPending('toggleWhitelist', true);
    setControlPending('toggleFprWhitelist', true);

    document.querySelectorAll('.speed-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (btn.disabled || !$('toggleAcceleration')?.checked || !$('toggleEnabled')?.checked) return;
        const seq = ++protectionMutationSeq;
        lastControlMutationSeq.set('accelerationSpeed', seq);
        const previous = captureProtectionState();
        const speed = parseInt(btn.dataset.speed);
        syncSpeedUI(speed, $('toggleAcceleration')?.checked);
        document.querySelectorAll('.speed-btn').forEach(speedBtn => {
          speedBtn.disabled = true;
          speedBtn.classList.add('control-pending');
        });
        let result = null;
        pendingProtectionMutations++;
        try {
          result = await sendMutation({ type: MSG.CONFIG_SET, config: { accelerationSpeed: speed } }, controlFeedback('toggleAcceleration'));
        } finally {
          pendingProtectionMutations--;
        }
        if (result) {
          config.accelerationSpeed = speed;
        } else if ((lastControlMutationSeq.get('accelerationSpeed') || 0) === seq) {
          restoreProtectionState(previous);
        }
        document.querySelectorAll('.speed-btn').forEach(speedBtn => {
          speedBtn.classList.remove('control-pending');
        });
        syncSpeedUI(getActiveSpeed(), !!$('toggleAcceleration')?.checked && !!$('toggleEnabled')?.checked);
      });
    });

    for (const [elId, key, _def, options = {}] of CONFIG_TOGGLES) {
      $(elId)?.addEventListener('change', async (e) => {
        const seq = ++protectionMutationSeq;
        lastControlMutationSeq.set(key, seq);
        const isChecked = e.target.checked;
        const previous = captureProtectionState();
        previous.toggles[elId] = !isChecked;
        setProtectionTogglePending(elId, true);
        const nextConfig = { [key]: isChecked };
        let nextEnabled = $('toggleEnabled')?.checked;
        const masterReenabled = options.masterLinked !== false && isChecked && !$('toggleEnabled')?.checked;
        if (masterReenabled) {
          lastControlMutationSeq.set('enabled', seq);
          nextEnabled = true;
          nextConfig.enabled = true;
          $('toggleEnabled').checked = true;
          updateStatusDot(true);
        } else if (options.masterLinked !== false && !isChecked) {
          const anyOn = CONFIG_TOGGLES.some(([id, _key, _def, toggleOptions = {}]) =>
            toggleOptions.masterLinked !== false && $(id)?.checked
          );
          if (!anyOn && $('toggleEnabled')) {
            lastControlMutationSeq.set('enabled', seq);
            nextEnabled = false;
            nextConfig.enabled = false;
            $('toggleEnabled').checked = false;
            updateStatusDot(false);
          }
        }

        let result = null;
        pendingProtectionMutations++;
        try {
          result = await sendMutation({ type: MSG.CONFIG_SET, config: nextConfig }, controlFeedback(elId));
        } finally {
          pendingProtectionMutations--;
        }
        if (!result) {
          if ((lastControlMutationSeq.get(key) || 0) === seq) {
            restoreProtectionState(previous);
          }
          setProtectionTogglePending(elId, false);
          syncSpeedUI(getActiveSpeed(), !!$('toggleAcceleration')?.checked && !!$('toggleEnabled')?.checked);
          return;
        }
        config[key] = isChecked;
        if (typeof nextEnabled === 'boolean' && (lastControlMutationSeq.get('enabled') || 0) <= seq) {
          config.enabled = nextEnabled;
        }
        if (masterReenabled) syncUI(config, true, seq);
        setProtectionTogglePending(elId, false);
        syncSpeedUI(getActiveSpeed(), !!$('toggleAcceleration')?.checked && !!$('toggleEnabled')?.checked);
      });
    }

    $('toggleAcceleration')?.addEventListener('change', (e) => {
      const currentActiveSpeed = parseInt(document.querySelector('.speed-btn.active')?.dataset.speed ?? 8);
      syncSpeedUI(currentActiveSpeed, e.target.checked);
    });

    $('toggleEnabled')?.addEventListener('change', async (e) => {
      const seq = ++protectionMutationSeq;
      lastControlMutationSeq.set('enabled', seq);
      const active = e.target.checked;
      const previous = captureProtectionState();
      previous.enabled = !active;
      updateStatusDot(active);
      if (!settingsMode) syncUI(config, active, seq);
      setProtectionTogglePending('toggleEnabled', true);
      syncSpeedUI(getActiveSpeed(), false);
      pendingProtectionMutations++;
      try {
        const result = await sendMutation({ type: MSG.CONFIG_SET, config: { enabled: active } }, 'protectionFeedback');
        if (!result) {
          if ((lastControlMutationSeq.get('enabled') || 0) === seq) {
            restoreProtectionState(previous);
          }
          setProtectionTogglePending('toggleEnabled', false);
          syncSpeedUI(getActiveSpeed(), !!$('toggleAcceleration')?.checked && !!$('toggleEnabled')?.checked);
          return;
        }

        if ((lastControlMutationSeq.get('enabled') || 0) <= seq) {
          config.enabled = active;
        }

        if (!active) {
          if ((lastControlMutationSeq.get('enabled') || 0) <= seq) {
            syncUI(config, false, seq);
          }
        } else {
          const activeConfig = await notifyBackground({ type: MSG.CONFIG_GET });
          if (isValidConfigResponse(activeConfig)) {
            const mergedConfig = { ...config };
            for (const [k, v] of Object.entries(activeConfig)) {
              if ((lastControlMutationSeq.get(k) || 0) <= seq) {
                mergedConfig[k] = v;
              }
            }
            config = mergedConfig;
          }
          const effectiveEnabled = (lastControlMutationSeq.get('enabled') || 0) <= seq
            ? (config.enabled !== false)
            : !!$('toggleEnabled')?.checked;
          syncUI(config, effectiveEnabled, seq);
        }
        setProtectionTogglePending('toggleEnabled', false);
        const effectiveMaster = (lastControlMutationSeq.get('enabled') || 0) <= seq
          ? (config.enabled !== false)
          : !!$('toggleEnabled')?.checked;
        syncSpeedUI(config.accelerationSpeed ?? 8, effectiveMaster && !!config.acceleration);
      } finally {
        pendingProtectionMutations--;
      }
    });

    $('refreshHealthBtn')?.addEventListener('click', loadHealthPanel);
    if (settingsMode) {
      chrome.storage.onChanged.addListener(refreshOnStorageChange);
    }

    let openUserScriptletForm = null;

    wireStatsControls();
    wireSharedLinks();
    wireAddSubscriptionForm();
    wireUserScriptletControls();
    wireRequestLog();
    wireSettingsNav();

    if (!settingsMode) safeHydrateSection('site controls', hydrateSiteControls);
    if (settingsMode) {
      safeHydrateSection('stats', loadStatsUI);
      safeHydrateSection('subscriptions', loadSubscriptionUI);
      safeHydrateSection('health panel', loadHealthPanel);
      safeHydrateSection('user scriptlets', loadUserScriptletUI);
      safeHydrateSection('proxy router', loadProxyRouterSection);
      safeHydrateSection('local zapper rules', loadLocalZapperRulesUI);
    }

    function wireStatsControls() {
      async function saveStatsSettingsFromControls() {
        const mode = $('statsModeSelect')?.value || 'aggregated';
        const retentionDays = Number($('statsRetentionSelect')?.value || 90);
        setStatsControlsPending(true);
        await sendMutation({
          type: MSG.STATS_SETTINGS_SET,
          settings: {
            mode,
            retentionDays,
            storeFullUrls: mode === 'debug'
          }
        }, 'statsFeedback');
        await loadStatsUI();
      }

      $('statsModeSelect')?.addEventListener('change', saveStatsSettingsFromControls);
      $('statsRetentionSelect')?.addEventListener('change', saveStatsSettingsFromControls);
      $('resetAllStats')?.addEventListener('click', async () => {
        if (!confirm('Reset all local statistics? This cannot be undone.')) return;
        await sendMutation({ type: MSG.STATS_RESET, scope: 'all' }, 'statsFeedback');
        await loadStatsUI();
      });
      $('resetSiteStats')?.addEventListener('click', async () => {
        if (!confirm('Reset statistics for all sites? This cannot be undone.')) return;
        await sendMutation({ type: MSG.STATS_RESET, scope: 'sites' }, 'statsFeedback');
        await loadStatsUI();
      });
      $('resetRequestLogOnly')?.addEventListener('click', async () => {
        if (!confirm('Clear the request log? This cannot be undone.')) return;
        const result = await sendMutation({ type: MSG.STATS_RESET, scope: 'debugLog' }, 'statsFeedback');
        if (result && typeof refreshRequestLogUI === 'function') {
          await refreshRequestLogUI({ force: true });
        }
      });
      $('exportStatsJson')?.addEventListener('click', async () => {
        const exported = await notifyBackground({ type: MSG.STATS_EXPORT });
        if (!exported || exported.ok === false) return;
        const text = JSON.stringify(exported, null, 2);
        try {
          const blob = new Blob([text], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = `chroma-stats-${new Date().toISOString().slice(0, 10)}.json`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (_) {}
      });

      $('exportConfigJson')?.addEventListener('click', async () => {
        const exported = await notifyBackground({ type: MSG.CONFIG_EXPORT });
        if (!exported || exported.ok === false || exported.schema !== 'chroma-settings') {
          setText('settingsBackupStatus', exported?.error || 'Settings export failed.');
          return;
        }
        const text = JSON.stringify(exported, null, 2);
        try {
          const blob = new Blob([text], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = `chroma-settings-${new Date().toISOString().slice(0, 10)}.json`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          setText('settingsBackupStatus', 'Settings exported.');
        } catch (_) {
          setText('settingsBackupStatus', 'Settings export failed.');
        }
      });

      const importFile = $('importConfigFile');
      $('importConfigJson')?.addEventListener('click', () => importFile?.click());
      importFile?.addEventListener('change', async (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        setText('settingsBackupStatus', 'Importing settings...');
        let parsed;
        try {
          parsed = JSON.parse(await file.text());
        } catch {
          setText('settingsBackupStatus', 'Invalid settings JSON.');
          return;
        }

        const result = await notifyBackground({ type: MSG.CONFIG_IMPORT, settings: parsed });
        if (!result?.ok) {
          setText('settingsBackupStatus', result?.error || 'Settings import failed.');
          return;
        }
        setText('settingsBackupStatus', 'Settings imported. Refreshing UI...');
        try {
          const nextConfig = await notifyBackground({ type: MSG.CONFIG_GET });
          if (!isValidConfigResponse(nextConfig)) {
            throw new Error(nextConfig?.error || 'Could not reload settings');
          }
          config = nextConfig;
          const enabled = config.enabled !== false;
          const masterToggle = $('toggleEnabled');
          if (masterToggle) masterToggle.checked = enabled;
          updateStatusDot(enabled);
          syncUI(config, enabled);
          syncSpeedUI(config.accelerationSpeed ?? 8, enabled && !!config.acceleration);
          await Promise.all([
            loadSubscriptionUI(),
            loadUserScriptletUI(),
            loadProxyRouterSection(),
            loadHealthPanel()
          ]);
          setText('settingsBackupStatus', 'Settings imported.');
        } catch {
          setText('settingsBackupStatus', 'Settings imported. Reopen settings to refresh.');
        }
      });

    }

    function wireSharedLinks() {
      document.querySelectorAll('a[target="_blank"]').forEach(link => {
        link.addEventListener('click', (e) => {
          e.preventDefault();
          chrome.tabs.create({ url: link.href });
        });
      });

      const settingsIcon = $('settingsIcon');
      if (settingsIcon) {
        settingsIcon.addEventListener('click', (event) => {
          event.stopPropagation();
          openSettingsPage();
        });
      }

      const cardNetwork = $('cardNetwork');
      if (cardNetwork && settingsIcon) {
        cardNetwork.classList.add('stat-card--clickable');
        cardNetwork.title = 'Open Settings';
        cardNetwork.setAttribute('role', 'button');
        cardNetwork.setAttribute('tabindex', '0');
        cardNetwork.setAttribute('aria-label', 'Open Settings');
        addKeyboardActivation(cardNetwork, openSettingsPage);
      }
    }

    async function hydrateSiteControls() {
      let activeTab = null;
      try {
        [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      } catch (error) {
        console.error('Chroma active tab lookup failed:', error);
      }

      let currentDomain = '';
      if (activeTab?.url) {
        try {
          const url = new URL(activeTab.url);
          if (url.protocol.startsWith('http')) currentDomain = url.hostname;
        } catch (_) {}
      }

      const baseDomain = currentDomain ? getRegistrableDomain(currentDomain) : '';

      if (!currentDomain || !baseDomain) {
        $('toggleWhitelist')?.closest?.('.toggle-row')?.classList.add('disabled');
        setControlPending('toggleWhitelist', false);
        const whitelist = $('toggleWhitelist');
        if (whitelist) whitelist.disabled = true;
        const rowFpr = $('rowFprWhitelist');
        if (rowFpr) rowFpr.classList.remove('is-visible');
        setControlPending('toggleFprWhitelist', false);
        const fprSiteToggle = $('toggleFprWhitelist');
        if (fprSiteToggle) fprSiteToggle.disabled = true;
        const zapBtn = $('zapElementBtn');
        if (zapBtn) zapBtn.disabled = true;
        if ($('zapperStatus')) $('zapperStatus').textContent = 'Unavailable on this page';
        return;
      }
      const { whitelist = [] } = await notifyBackground({ type: MSG.WHITELIST_GET }) || { whitelist: [] };
      if ($('toggleWhitelist')) {
        $('toggleWhitelist').checked = whitelist.includes(baseDomain);
        setControlPending('toggleWhitelist', false);
        $('toggleWhitelist').addEventListener('change', async (e) => {
          const isChecked = e.target.checked;
          const previous = !isChecked;
          setControlPending('toggleWhitelist', true);
          const result = await sendMutation({ type: isChecked ? MSG.WHITELIST_ADD : MSG.WHITELIST_REMOVE, domain: baseDomain });
          if (result) {
            chrome.tabs.reload(activeTab.id);
          } else {
            e.target.checked = previous;
          }
          setControlPending('toggleWhitelist', false);
        });
      }

      const rowFpr = $('rowFprWhitelist');
      const fprToggle = $('toggleFingerprintRandomization');
      const fprSiteToggle = $('toggleFprWhitelist');
      const updateFprRowVisibility = () => {
        const fprEnabled = fprToggle ? fprToggle.checked : !!config.fingerprintRandomization;
        const visible = !!(fprEnabled && $('toggleEnabled')?.checked);
        if (rowFpr) rowFpr.classList.toggle('is-visible', visible);
      };
      updateFprRowVisibility();
      fprToggle?.addEventListener('change', updateFprRowVisibility);
      $('toggleEnabled')?.addEventListener('change', updateFprRowVisibility);

      const { fprWhitelist = [] } = await notifyBackground({ type: MSG.FPR_WHITELIST_GET }) || { fprWhitelist: [] };
      if (fprSiteToggle) {
        fprSiteToggle.checked = fprWhitelist.includes(baseDomain);
        setControlPending('toggleFprWhitelist', false);
        fprSiteToggle.addEventListener('change', async (e) => {
          const isChecked = e.target.checked;
          const previous = !isChecked;
          setControlPending('toggleFprWhitelist', true);
          const result = await sendMutation({ type: isChecked ? MSG.FPR_WHITELIST_ADD : MSG.FPR_WHITELIST_REMOVE, domain: baseDomain });
          if (result) {
            chrome.tabs.reload(activeTab.id);
          } else {
            e.target.checked = previous;
          }
          setControlPending('toggleFprWhitelist', false);
        });
      }

      const zapBtn = $('zapElementBtn');
      const zapStatus = $('zapperStatus');
      if (!zapBtn) return;
      if (!activeTab?.id) {
        zapBtn.disabled = true;
        if (zapStatus) zapStatus.textContent = 'Unavailable on this page';
        return;
      }
      zapBtn.addEventListener('click', async () => {
        zapBtn.disabled = true;
        if (zapStatus) zapStatus.textContent = 'Starting...';
        const result = await notifyBackground({ type: MSG.ZAPPER_START, tabId: activeTab.id });
        if (result?.ok) {
          if (zapStatus) zapStatus.textContent = 'Click an element on the page';
          setTimeout(() => window.close?.(), 250);
        } else {
          if (zapStatus) zapStatus.textContent = result?.error || 'Could not start zapper';
          zapBtn.disabled = false;
        }
      });
    }

    async function loadSubscriptionUI() {
      const list = $('subscriptionList');
      if (!list) return;
      setSectionLoading('subscriptionList');

      let subscriptions = [];
      try {
        const response = await notifyBackground({ type: MSG.SUBSCRIPTION_GET });
        if (!Array.isArray(response)) {
          throw new Error(response?.error || 'Subscriptions unavailable');
        }
        subscriptions = response;

        const {
          appliedNetworkStateVersion = 0,
          appliedNetworkRuleCount = 0,
          appliedNetworkRulesPerSub = {},
          subscriptionNetworkRuntime = null,
          healthDiagnostics = {},
          config = {}
        } = await chrome.storage.local.get([
          'appliedNetworkStateVersion',
          'appliedNetworkRuleCount',
          'appliedNetworkRulesPerSub',
          'subscriptionNetworkRuntime',
          'healthDiagnostics',
          'config'
        ]);
        const hasCommittedRuntime = appliedNetworkStateVersion === 1 &&
          subscriptionNetworkRuntime?.schemaVersion === 1;
        const runtimePerSub = hasCommittedRuntime && subscriptionNetworkRuntime.perSub &&
          typeof subscriptionNetworkRuntime.perSub === 'object'
          ? subscriptionNetworkRuntime.perSub
          : {};
        const networkProtectionRequested = config?.enabled !== false && config?.networkBlocking !== false;
        const totalParsed = subscriptions.reduce((sum, s) => sum + (s.ruleCount?.network || 0), 0);

        if (subscriptions.length === 0) {
          clearElement(list);
          appendLoadingRow(list, 'No subscriptions configured.');
          setSectionReady('subscriptionList');
          return;
        }

        const summaryBar = document.createElement('div');
        summaryBar.className = 'subscription-summary';
        const totalCosmetic = subscriptions.reduce((sum, s) => sum + (s.ruleCount?.cosmetic || 0), 0);
        const totalScriptlet = subscriptions.reduce((sum, s) => sum + (s.ruleCount?.scriptlet || 0), 0);
        summaryBar.textContent = `${totalParsed.toLocaleString()} parsed \u00b7 ${appliedNetworkRuleCount.toLocaleString()} applied \u00b7 ${totalCosmetic.toLocaleString()} cosmetic \u00b7 ${totalScriptlet.toLocaleString()} scriptlets`;

        clearElement(list);
        list.appendChild(summaryBar);
        if (healthDiagnostics?.dnrState) {
          appendElement(
            list,
            'div',
            'subscription-runtime-warning',
            'Network rule synchronization did not complete. Per-list counts show the last recorded browser state.'
          );
        }

        for (const sub of subscriptions) {
          const row = document.createElement('div');
          row.className = 'toggle-row';
          const lastUpdatedText = sub.lastUpdated ? new Date(sub.lastUpdated).toLocaleDateString() : 'Never';
          const info = appendElement(row, 'div', 'toggle-info');
          appendElement(info, 'div', 'name', sub.name);
          appendElement(info, 'div', 'desc', `Updated: ${lastUpdatedText}`);
          const runtimeStats = runtimePerSub[sub.id] || null;
          const applied = hasCommittedRuntime
            ? (Number(runtimeStats?.appliedNetworkRuleCount) || 0)
            : (Number(appliedNetworkRulesPerSub[sub.id]) || 0);

          if (sub.ruleCount) {
            const parts = [];
            if (!sub.cosmeticOnly && (sub.ruleCount.network > 0 || applied > 0)) {
              parts.push(`${applied.toLocaleString()} / ${sub.ruleCount.network.toLocaleString()} network`);
            }
            if (sub.ruleCount.cosmetic > 0) parts.push(`${sub.ruleCount.cosmetic.toLocaleString()} cosmetic`);
            if (sub.ruleCount.scriptlet > 0) parts.push(`${sub.ruleCount.scriptlet.toLocaleString()} scriptlets`);
            if (parts.length) appendElement(info, 'div', 'desc', parts.join(' \u00b7 '));
          }
          const compatibilityText = formatSubscriptionCompatibility(sub, runtimeStats || {});
          if (compatibilityText) appendElement(info, 'div', 'desc', compatibilityText);

          if (sub.pendingRemoval === true) {
            const text = applied > 0
              ? `Removal pending \u2014 ${formatCount(applied)} network rules are still active`
              : 'Removal pending \u2014 retry to finish cleanup';
            appendElement(info, 'div', 'subscription-runtime-status', text);
          } else if (hasCommittedRuntime && networkProtectionRequested && !sub.cosmeticOnly) {
            if (sub.enabled && !runtimeStats) {
              appendElement(info, 'div', 'subscription-runtime-status', 'Enable pending \u2014 not active in Chromium');
            } else if (!sub.enabled && runtimeStats && applied > 0) {
              appendElement(
                info,
                'div',
                'subscription-runtime-status',
                `Disable pending \u2014 ${formatCount(applied)} network rules are still active`
              );
            } else if (
              sub.enabled &&
              runtimeStats &&
              String(runtimeStats.sourceVersion ?? '') !== String(sub.version ?? '')
            ) {
              appendElement(
                info,
                'div',
                'subscription-runtime-status',
                'Update pending \u2014 the previous network version remains active'
              );
            }
          }

          if (sub.lastError) {
            const isRefreshError = sub.lastErrorScope === 'refresh';
            const error = appendElement(
              info,
              'div',
              isRefreshError ? 'subscription-error' : 'desc',
              `${isRefreshError ? 'Last refresh error' : 'Previous error'}: ${sub.lastError}`
            );
            error.title = sub.lastError;
          }

          const actions = appendElement(row, 'div', 'subscription-actions');
          if (sub.isCustom) {
            const deleteBtn = appendElement(
              actions,
              'button',
              'sub-delete-btn reset-btn inline-danger-btn compact-action-btn subscription-icon-btn action-btn action-btn--danger',
              sub.pendingRemoval === true ? 'Retry' : 'Remove'
            );
            deleteBtn.dataset.id = sub.id;
            deleteBtn.dataset.pendingRemoval = sub.pendingRemoval === true ? 'true' : 'false';
            deleteBtn.title = sub.pendingRemoval === true ? 'Retry removal' : 'Remove List';
            deleteBtn.setAttribute('aria-label', `${sub.pendingRemoval === true ? 'Retry removing' : 'Remove'} ${sub.name || 'filter list'}`);
            appendElement(actions, 'span', 'inline-separator');
          }

          const refreshBtn = appendElement(actions, 'button', 'sub-refresh-btn reset-btn compact-action-btn action-btn', 'Refresh');
          refreshBtn.dataset.id = sub.id;
          refreshBtn.title = 'Force refresh';
          refreshBtn.setAttribute('aria-label', `Refresh ${sub.name || 'filter list'}`);
          refreshBtn.disabled = sub.pendingRemoval === true;

          const toggleLabel = appendElement(actions, 'label', 'switch');
          const toggleInput = appendElement(toggleLabel, 'input', 'sub-toggle');
          toggleInput.type = 'checkbox';
          toggleInput.dataset.id = sub.id;
          toggleInput.checked = !!sub.enabled;
          toggleInput.disabled = sub.pendingRemoval === true;
          toggleInput.setAttribute('aria-label', `Enable ${sub.name || 'filter list'}`);
          appendElement(toggleLabel, 'span', 'slider');
          list.appendChild(row);
        }
      } catch (error) {
        console.error('Chroma subscriptions failed to load:', error);
        setSectionError('subscriptionList', 'Subscriptions unavailable.');
        return;
      }

      setSectionReady('subscriptionList');
      list.querySelectorAll('.sub-toggle').forEach(input => {
        input.addEventListener('change', async (e) => {
          const previous = !e.target.checked;
          e.target.disabled = true;
          e.target.classList.add('control-pending');
          const result = await sendMutation({ type: MSG.SUBSCRIPTION_SET, id: e.target.dataset.id, enabled: e.target.checked }, 'subscriptionFeedback');
          if (!result) e.target.checked = previous;
          await loadSubscriptionUI();
          await loadHealthPanel();
        });
      });
      list.querySelectorAll('.sub-refresh-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          const id = e.target.dataset.id;
          e.target.textContent = 'Refreshing';
          e.target.disabled = true;
          const result = await sendMutation({ type: MSG.SUBSCRIPTION_REFRESH, id }, 'subscriptionFeedback');
          e.target.textContent = result?.networkApplied === false
            ? 'Cached'
            : (result && result.ok ? 'Updated' : 'Failed');
          setTimeout(() => {
            e.target.textContent = 'Refresh';
            e.target.disabled = false;
            loadSubscriptionUI();
            loadHealthPanel();
          }, 1500);
        });
      });
      list.querySelectorAll('.sub-delete-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          if (e.target.dataset.pendingRemoval !== 'true' && !confirm('Remove this filter list?')) return;
          e.target.disabled = true;
          const result = await sendMutation({ type: MSG.SUBSCRIPTION_REMOVE, id: e.target.dataset.id }, 'subscriptionFeedback');
          loadSubscriptionUI();
          loadHealthPanel();
        });
      });
    }

    function wireAddSubscriptionForm() {
      const addBtn = $('addSubscriptionBtn');
      const form = $('addSubscriptionForm');
      const nameInput = $('newSubName');
      const urlInput = $('newSubUrl');
      const errEl = $('newSubError');
      const submitBtn = $('newSubAddBtn');
      const cancelBtn = $('newSubCancelBtn');
      if (!addBtn || !form) return;

      const showError = (message) => {
        if (!errEl) return;
        errEl.textContent = message;
        errEl.classList.remove('is-hidden');
      };
      const closeForm = () => {
        form.classList.add('is-hidden');
        if (nameInput) nameInput.value = '';
        if (urlInput) urlInput.value = '';
        if (errEl) {
          errEl.classList.add('is-hidden');
          errEl.textContent = '';
        }
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Add';
        }
      };

      addBtn.addEventListener('click', () => {
        if (form.classList.contains('is-hidden')) {
          form.classList.remove('is-hidden');
          urlInput?.focus?.();
        } else {
          closeForm();
        }
      });
      cancelBtn?.addEventListener('click', closeForm);

      const submitAdd = async () => {
        if (errEl) errEl.classList.add('is-hidden');
        const url = urlInput?.value.trim() || '';
        if (!url) return showError('URL required.');
        let parsed;
        try { parsed = new URL(url); } catch { return showError('Invalid URL.'); }
        if (parsed.protocol !== 'https:') return showError('Only https:// URLs are allowed.');

        const name = nameInput?.value.trim() || parsed.hostname;
        const id = 'custom_' + Date.now();
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Adding\u2026';
        }

        const addRes = await notifyBackground({ type: MSG.SUBSCRIPTION_ADD, subscription: { id, name, url } });
        if (!addRes || !addRes.ok) {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Add';
          }
          return showError(addRes?.error || 'Add failed.');
        }

        const refRes = await notifyBackground({ type: MSG.SUBSCRIPTION_REFRESH, id });
        if (!refRes || !refRes.ok) {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Add';
          }
          showError('Added, but fetch failed: ' + (refRes?.error || 'unknown'));
          await loadSubscriptionUI();
          return;
        }

        closeForm();
        await loadSubscriptionUI();
        await loadHealthPanel();
      };

      submitBtn?.addEventListener('click', submitAdd);
      urlInput?.addEventListener('keypress', (e) => { if (e.key === 'Enter') submitAdd(); });
      nameInput?.addEventListener('keypress', (e) => { if (e.key === 'Enter') submitAdd(); });
    }

    function formatUserScriptletSourceUpdated(source) {
      if (source?.lastUpdated) return new Date(source.lastUpdated).toLocaleString();
      return 'Never';
    }

    function setUserScriptletRulesStatus(message, isError = false) {
      const status = $('userScriptletRulesStatus');
      if (!status) return;
      status.textContent = message || '';
      status.classList.toggle('form-error', !!isError);
    }

    function setUserScriptletRulesPending(pending, { disable = !!pending } = {}) {
      const textarea = $('userScriptletRulesText');
      const saveBtn = $('saveUserScriptletRulesBtn');
      if (textarea) {
        textarea.readOnly = !!disable;
        textarea.classList.toggle('control-pending', !!pending);
        textarea.setAttribute('aria-busy', pending ? 'true' : 'false');
      }
      if (saveBtn) {
        saveBtn.disabled = !!disable;
        saveBtn.classList.toggle('control-pending', !!pending);
      }
    }

    function normalizeUserScriptletResourceName(name) {
      const cleaned = String(name || '').trim().toLowerCase();
      return cleaned.endsWith('.js') ? cleaned.slice(0, -3) : cleaned;
    }

    function extractUserScriptletRuleNames(ruleText) {
      const counts = new Map();
      const lines = String(ruleText || '').replace(/\r\n?/g, '\n').split('\n');
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('!') || (line.startsWith('#') && !line.startsWith('##')) || line.startsWith('[') || line.startsWith('//')) continue;
        const match = line.match(/##\+js\(\s*([^,\s)]+)/);
        const name = normalizeUserScriptletResourceName(match?.[1]?.replace(/^['"]|['"]$/g, ''));
        if (name) counts.set(name, (counts.get(name) || 0) + 1);
      }
      return counts;
    }

    function getUserScriptletLinkState(names, ruleText) {
      const ruleCounts = extractUserScriptletRuleNames(ruleText);
      const resources = Array.isArray(names)
        ? names.map(name => String(name || '').trim()).filter(Boolean)
        : [];
      const resourceKeys = new Set(resources.map(normalizeUserScriptletResourceName));
      const missing = [];
      for (const [name, ruleCount] of ruleCounts) {
        if (!resourceKeys.has(name)) missing.push({ name, ruleCount });
      }
      return {
        resources: resources.map(name => ({
          name,
          ruleCount: ruleCounts.get(normalizeUserScriptletResourceName(name)) || 0
        })),
        missing
      };
    }

    function formatLinkedResourceStatus(settings, linkState) {
      const savedRules = Number(settings?.parsedRuleCount || 0);
      const linkedResources = linkState.resources.filter(resource => resource.ruleCount > 0).length;
      const missingResources = linkState.missing.length;
      const parts = [`${savedRules.toLocaleString()} saved rule(s)`];
      if (linkedResources > 0) parts.push(`${linkedResources.toLocaleString()} linked resource(s)`);
      if (missingResources > 0) parts.push(`${missingResources.toLocaleString()} missing resource(s)`);
      return `${parts.join(' \u00b7 ')}.`;
    }

    function updateUserScriptletOverview(settings, sources, linkState) {
      const overview = $('userScriptletOverview');
      if (!overview) return;
      overview.classList.remove('is-loading');
      overview.hidden = !sources?.length && !settings?.parsedRuleCount && !settings?.availableResourceNames?.length;
      setText('userScriptletSourceCount', Number(sources?.length || 0).toLocaleString());
      setText('userScriptletResourceCount', Number(settings?.availableResourceNames?.length || 0).toLocaleString());
      setText('userScriptletRuleCount', Number(settings?.parsedRuleCount || 0).toLocaleString());
      setText('userScriptletMissingCount', Number(linkState?.missing?.length || 0).toLocaleString());
      overview.classList.toggle('has-missing', Number(linkState?.missing?.length || 0) > 0);
    }

    function renderUserScriptletResourceChips(names, linkState) {
      const wrap = $('userScriptletAvailableResources');
      const list = $('userScriptletAvailableResourceList');
      if (!wrap || !list) return;
      clearElement(list);
      const resources = linkState?.resources || getUserScriptletLinkState(names, '').resources;
      const missing = linkState?.missing || [];
      wrap.hidden = resources.length === 0 && missing.length === 0;
      list.classList.remove('is-loading');
      resources.slice(0, 30).forEach(resource => {
        const linked = resource.ruleCount > 0;
        const chip = appendElement(
          list,
          'span',
          `user-scriptlet-chip${linked ? ' user-scriptlet-chip--linked' : ''}`
        );
        appendElement(chip, 'span', 'user-scriptlet-chip__name', resource.name);
        appendElement(chip, 'span', 'user-scriptlet-chip__status', linked ? 'Linked' : 'Unused');
      });
      missing.slice(0, 10).forEach(resource => {
        const chip = appendElement(list, 'span', 'user-scriptlet-chip user-scriptlet-chip--missing');
        appendElement(chip, 'span', 'user-scriptlet-chip__name', resource.name);
        appendElement(chip, 'span', 'user-scriptlet-chip__status', 'Missing');
      });
      if (resources.length === 0 && missing.length === 0) {
        appendElement(list, 'span', 'user-scriptlet-chip user-scriptlet-chip--muted', 'No parsed resources');
      }
      if (resources.length > 30) {
        appendElement(list, 'span', 'user-scriptlet-chip user-scriptlet-chip--muted', `+${resources.length - 30}`);
      }
      if (missing.length > 10) {
        appendElement(list, 'span', 'user-scriptlet-chip user-scriptlet-chip--muted', `+${missing.length - 10} missing`);
      }
    }

    async function loadUserScriptletUI() {
      if (!settingsMode) return;
      const list = $('userScriptletSourceList');
      const textarea = $('userScriptletRulesText');
      if (!list) return;
      setSectionLoading('userScriptletPanel');
      setSectionLoading('userScriptletSourceList');
      setUserScriptletRulesPending(true);
      setUserScriptletRulesStatus('Loading rules...');

      let settings = null;
      try {
        settings = await notifyBackground({ type: MSG.USER_SCRIPTLETS_GET });
      } catch (error) {
        console.error('Chroma user scriptlets failed to load:', error);
      }

      if (!settings || settings.ok === false) {
        setSectionError('userScriptletSourceList', 'User scriptlets unavailable.');
        setUserScriptletRulesStatus(settings?.error || 'User scriptlets unavailable.', true);
        setUserScriptletRulesPending(false, { disable: true });
        setSectionReady('userScriptletPanel');
        return;
      }

      const sources = Array.isArray(settings.sources) ? settings.sources : [];
      clearElement(list);

      const summary = document.createElement('div');
      summary.className = 'subscription-summary';
      summary.textContent = `${sources.length.toLocaleString()} source(s) \u00b7 ${Number(settings.availableResourceNames?.length || 0).toLocaleString()} resource(s) \u00b7 ${Number(settings.parsedRuleCount || 0).toLocaleString()} rule(s)`;
      if (sources.length) list.appendChild(summary);

      if (sources.length === 0) {
        const empty = appendElement(list, 'div', 'settings-empty-state');
        appendElement(empty, 'p', '', 'No custom resources yet. Add a resource URL from a source you trust or create a local script, then use the rules editor to choose where it runs.');
      } else {
        for (const source of sources) {
          const isLocal = source.kind === 'local';
          const row = document.createElement('div');
          row.className = 'toggle-row user-scriptlet-source-row';
          const info = appendElement(row, 'div', 'toggle-info');
          appendElement(info, 'div', 'name', source.name || 'User scriptlet resource');
          if (isLocal) {
            appendElement(info, 'div', 'desc user-scriptlet-source-kind', 'Local script');
          } else {
            const urlLine = appendElement(info, 'div', 'desc user-scriptlet-source-url', source.url || '');
            urlLine.title = source.url || '';
          }
          appendElement(info, 'div', 'desc', `Updated: ${formatUserScriptletSourceUpdated(source)}`);
          const names = Array.isArray(source.resourceNames) ? source.resourceNames.filter(Boolean) : [];
          if (names.length > 0) {
            const shown = names.slice(0, 8).join(', ');
            appendElement(info, 'div', 'desc user-scriptlet-resource-names', `${source.resourceCount || names.length} resource(s): ${shown}${names.length > 8 ? '...' : ''}`);
          } else {
            appendElement(info, 'div', 'desc user-scriptlet-resource-names', 'No parsed resources yet.');
          }
          if (source.lastError) {
            const error = appendElement(info, 'div', 'subscription-error', `Error: ${source.lastError}`);
            error.title = source.lastError;
          }

          const actions = appendElement(row, 'div', 'subscription-actions');
          if (isLocal) {
            const editBtn = appendElement(actions, 'button', 'user-scriptlet-edit-btn reset-btn compact-action-btn action-btn', 'Edit');
            editBtn.type = 'button';
            editBtn.dataset.id = source.id;
            editBtn.title = 'Edit local script';
            editBtn.setAttribute('aria-label', `Edit ${source.name || 'local script'}`);
          } else {
            const refreshBtn = appendElement(actions, 'button', 'user-scriptlet-refresh-btn reset-btn compact-action-btn action-btn', 'Refresh');
            refreshBtn.type = 'button';
            refreshBtn.dataset.id = source.id;
            refreshBtn.title = 'Refresh resource';
            refreshBtn.setAttribute('aria-label', `Refresh ${source.name || 'user scriptlet resource'}`);
          }
          const deleteBtn = appendElement(actions, 'button', 'user-scriptlet-delete-btn reset-btn inline-danger-btn compact-action-btn action-btn action-btn--danger', 'Remove');
          deleteBtn.type = 'button';
          deleteBtn.dataset.id = source.id;
          deleteBtn.title = 'Remove resource';
          deleteBtn.setAttribute('aria-label', `Remove ${source.name || 'user scriptlet resource'}`);
          list.appendChild(row);
        }
      }

      if (textarea && document.activeElement !== textarea) {
        textarea.value = typeof settings.ruleText === 'string' ? settings.ruleText : '';
      }
      const linkState = getUserScriptletLinkState(settings.availableResourceNames, settings.ruleText);
      updateUserScriptletOverview(settings, sources, linkState);
      renderUserScriptletResourceChips(settings.availableResourceNames, linkState);
      setUserScriptletRulesStatus(formatLinkedResourceStatus(settings, linkState), linkState.missing.length > 0);
      setUserScriptletRulesPending(false);
      setSectionReady('userScriptletSourceList');
      setSectionReady('userScriptletPanel');

      list.querySelectorAll('.user-scriptlet-edit-btn').forEach(btn => {
        btn.addEventListener('click', async (event) => {
          const target = event.target;
          const id = target.dataset.id;
          const feedback = $('scriptletFeedback');
          if (feedback) feedback.textContent = '';
          target.disabled = true;
          let result = null;
          try {
            result = await notifyBackground({ type: MSG.USER_SCRIPTLET_SOURCE_GET, id });
          } catch (error) {
            console.error('Chroma local scriptlet load failed:', error);
          }
          target.disabled = false;
          if (!result?.ok || !result.source) {
            if (feedback) feedback.textContent = result?.error || 'Could not load local script.';
            return;
          }
          if (typeof openUserScriptletForm === 'function') {
            openUserScriptletForm('local-edit', result.source);
          }
        });
      });

      list.querySelectorAll('.user-scriptlet-refresh-btn').forEach(btn => {
        btn.addEventListener('click', async (event) => {
          const target = event.target;
          target.disabled = true;
          target.textContent = 'Refreshing';
          const result = await sendMutation({ type: MSG.USER_SCRIPTLET_SOURCE_REFRESH, id: target.dataset.id }, 'scriptletFeedback');
          target.textContent = result?.ok ? 'Updated' : 'Failed';
          setTimeout(() => {
            loadUserScriptletUI();
            loadHealthPanel();
          }, 800);
        });
      });

      list.querySelectorAll('.user-scriptlet-delete-btn').forEach(btn => {
        btn.addEventListener('click', async (event) => {
          if (!confirm('Remove this user scriptlet resource?')) return;
          const target = event.target;
          target.disabled = true;
          const result = await sendMutation({ type: MSG.USER_SCRIPTLET_SOURCE_REMOVE, id: target.dataset.id }, 'scriptletFeedback');
          if (result) {
            await loadUserScriptletUI();
            await loadHealthPanel();
          } else {
            target.disabled = false;
            target.title = 'Remove failed';
          }
        });
      });
    }

    function wireUserScriptletControls() {
      if (!settingsMode) return;
      const addUrlBtn = $('addUserScriptletSourceBtn');
      const addLocalBtn = $('addLocalUserScriptletBtn');
      const form = $('addUserScriptletSourceForm');
      const formTitle = $('userScriptletFormTitle');
      const nameLabel = $('newUserScriptletSourceNameLabel');
      const nameInput = $('newUserScriptletSourceName');
      const urlField = $('userScriptletUrlField');
      const urlInput = $('newUserScriptletSourceUrl');
      const codeField = $('userScriptletCodeField');
      const codeInput = $('newUserScriptletSourceCode');
      const errEl = $('newUserScriptletSourceError');
      const submitBtn = $('newUserScriptletSourceAddBtn');
      const cancelBtn = $('newUserScriptletSourceCancelBtn');
      const saveRulesBtn = $('saveUserScriptletRulesBtn');
      const rulesText = $('userScriptletRulesText');
      if (!addUrlBtn || !form) return;

      let formMode = 'url';
      let editingSourceId = null;

      const clearInvalid = () => {
        nameInput?.removeAttribute?.('aria-invalid');
        urlInput?.removeAttribute?.('aria-invalid');
        codeInput?.removeAttribute?.('aria-invalid');
        if (errEl) {
          errEl.classList.add('is-hidden');
          errEl.textContent = '';
        }
      };

      const showError = (message, invalidField = null) => {
        if (errEl) {
          errEl.textContent = message;
          errEl.classList.remove('is-hidden');
        }
        if (invalidField) {
          invalidField.setAttribute?.('aria-invalid', 'true');
          invalidField.focus?.();
        }
      };

      const defaultSubmitLabel = () => (formMode === 'local-edit' ? 'Save' : 'Add');

      const closeForm = () => {
        form.classList.add('is-hidden');
        formMode = 'url';
        editingSourceId = null;
        if (nameInput) nameInput.value = '';
        if (urlInput) urlInput.value = '';
        if (codeInput) codeInput.value = '';
        clearInvalid();
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Add';
        }
      };

      openUserScriptletForm = (mode, source = null) => {
        formMode = mode;
        editingSourceId = mode === 'local-edit' ? (source?.id || null) : null;
        clearInvalid();
        const isLocal = mode === 'local-add' || mode === 'local-edit';
        urlField?.classList.toggle('is-hidden', isLocal);
        codeField?.classList.toggle('is-hidden', !isLocal);
        if (formTitle) {
          formTitle.textContent = mode === 'local-edit'
            ? 'Edit local script'
            : (mode === 'local-add' ? 'Add local script' : 'Add resource URL');
        }
        if (nameLabel) {
          nameLabel.textContent = isLocal ? 'Name (required for plain JS)' : 'Name (optional)';
        }
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = defaultSubmitLabel();
        }
        if (cancelBtn) {
          cancelBtn.setAttribute('aria-label', isLocal ? 'Cancel editing local script' : 'Cancel adding user scriptlet resource');
        }
        if (mode === 'local-edit') {
          if (nameInput) nameInput.value = source?.name || '';
          if (codeInput) codeInput.value = source?.text || '';
          if (urlInput) urlInput.value = '';
        } else {
          if (nameInput) nameInput.value = '';
          if (urlInput) urlInput.value = '';
          if (codeInput) codeInput.value = '';
        }
        form.classList.remove('is-hidden');
        if (mode === 'local-edit') {
          codeInput?.focus?.();
        } else if (mode === 'local-add') {
          nameInput?.focus?.();
        } else {
          urlInput?.focus?.();
        }
      };

      addUrlBtn.addEventListener('click', () => {
        if (form.classList.contains('is-hidden') || formMode !== 'url') {
          openUserScriptletForm('url');
        } else {
          closeForm();
        }
      });
      addLocalBtn?.addEventListener('click', () => {
        if (form.classList.contains('is-hidden') || formMode !== 'local-add') {
          openUserScriptletForm('local-add');
        } else {
          closeForm();
        }
      });
      cancelBtn?.addEventListener('click', closeForm);
      nameInput?.addEventListener('input', clearInvalid);
      urlInput?.addEventListener('input', clearInvalid);
      codeInput?.addEventListener('input', clearInvalid);

      const submitForm = async (event) => {
        if (event?.preventDefault) event.preventDefault();
        clearInvalid();

        const name = nameInput?.value.trim() || '';
        if (formMode === 'url') {
          const url = urlInput?.value.trim() || '';
          if (!url) return showError('URL required.', urlInput);
          let parsed;
          try { parsed = new URL(url); } catch { return showError('Invalid URL.', urlInput); }
          if (parsed.protocol !== 'https:') return showError('Only https:// URLs are allowed.', urlInput);

          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Adding...';
          }
          let result = null;
          try {
            result = await notifyBackground({
              type: MSG.USER_SCRIPTLET_SOURCE_ADD,
              source: { name, url }
            });
          } catch (error) {
            console.error('Chroma user scriptlet source add failed:', error);
          }
          if (!result?.ok) {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Add';
            }
            return showError(result?.error || 'Add failed.', urlInput);
          }
          closeForm();
          await loadUserScriptletUI();
          await loadHealthPanel();
          return;
        }

        const text = codeInput?.value || '';
        if (!text.trim()) {
          return showError('Scriptlet code is required.', codeInput);
        }

        const isEdit = formMode === 'local-edit';
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = isEdit ? 'Saving...' : 'Adding...';
        }
        let result = null;
        try {
          result = await notifyBackground(
            isEdit
              ? {
                  type: MSG.USER_SCRIPTLET_SOURCE_UPDATE,
                  id: editingSourceId,
                  source: { name, text }
                }
              : {
                  type: MSG.USER_SCRIPTLET_SOURCE_ADD,
                  source: { kind: 'local', name, text }
                }
          );
        } catch (error) {
          console.error('Chroma local scriptlet save failed:', error);
        }
        if (!result?.ok) {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = defaultSubmitLabel();
          }
          const invalidTarget = /resource name/i.test(result?.error || '') ? nameInput : codeInput;
          return showError(result?.error || (isEdit ? 'Save failed.' : 'Add failed.'), invalidTarget);
        }
        closeForm();
        await loadUserScriptletUI();
        await loadHealthPanel();
      };

      form.addEventListener('submit', submitForm);

      saveRulesBtn?.addEventListener('click', async () => {
        if (!rulesText) return;
        saveRulesBtn.disabled = true;
        saveRulesBtn.textContent = 'Saving...';
        setUserScriptletRulesStatus('Saving rules...');
        let result = null;
        try {
          result = await notifyBackground({
            type: MSG.USER_SCRIPTLET_RULES_SET,
            ruleText: rulesText.value
          });
        } catch (error) {
          console.error('Chroma user scriptlet rules save failed:', error);
        }
        if (result?.ok) {
          setUserScriptletRulesStatus(`${Number(result.parsedRuleCount || 0).toLocaleString()} saved rule(s).`);
          await loadUserScriptletUI();
          await loadHealthPanel();
        } else {
          setUserScriptletRulesStatus(result?.error || 'Rules save failed.', true);
        }
        saveRulesBtn.disabled = false;
        saveRulesBtn.textContent = 'Save Rules';
      });
    }

    async function loadProxyRouterSection() {
      if (globalThis.ChromaProxyUI?.loadProxyRouterUI) {
        await globalThis.ChromaProxyUI.loadProxyRouterUI();
        scrollToProxyHash();
      }
    }

    function updateZapperOverview(rules) {
      const safeRules = Array.isArray(rules) ? rules : [];
      const domains = new Set(safeRules.map(rule => rule?.domain || 'unknown'));
      const enabledCount = safeRules.filter(rule => !!rule?.enabled).length;
      const disabledCount = Math.max(0, safeRules.length - enabledCount);

      setText('zapperDomainCount', formatCompactCount(domains.size));
      setText('zapperRuleCount', formatCompactCount(safeRules.length));
      setText('zapperEnabledCount', formatCompactCount(enabledCount));
      setText('zapperDisabledCount', formatCompactCount(disabledCount));
      setText('zapperRulesSummaryCount', safeRules.length ? `(${formatCount(safeRules.length)})` : '(0)');

      const overview = $('zapperOverview');
      if (overview) overview.hidden = safeRules.length === 0;
      if ($('zapperEmptyState')) $('zapperEmptyState').hidden = safeRules.length > 0;
      const detail = $('localZapperRules')?.closest('details');
      if (detail) detail.hidden = safeRules.length === 0;
      overview?.classList.toggle('is-empty', safeRules.length === 0);
      overview?.classList.toggle('has-paused', disabledCount > 0);
    }

    function formatZapperDate(value) {
      const timestamp = Number(value) || Date.now();
      const date = new Date(timestamp);
      if (Number.isNaN(date.getTime())) return 'Saved date unknown';
      return `Saved ${date.toLocaleDateString()}`;
    }

    function setZapperRuleRowState(row, enabled) {
      if (!row) return;
      row.classList.toggle('is-paused', !enabled);
      const chip = row.querySelector('.zapper-status-chip');
      if (!chip) return;
      chip.textContent = enabled ? 'Enabled' : 'Paused';
      chip.classList.toggle('zapper-status-chip--paused', !enabled);
    }

    async function loadLocalZapperRulesUI() {
      if (!settingsMode) return;
      const list = $('localZapperRules');
      if (!list) return;
      setSectionLoading('localZapperRules');

      let rules = [];
      try {
        const res = await notifyBackground({ type: MSG.ZAPPER_RULES_GET });
        if (!res || typeof res !== 'object' || res.ok === false || !Array.isArray(res.rules)) {
          throw new Error(res?.error || 'Local zapper rules unavailable');
        }
        rules = res.rules;
      } catch (error) {
        console.error('Chroma local zapper rules failed to load:', error);
        updateZapperOverview([]);
        if ($('zapperEmptyState')) $('zapperEmptyState').hidden = true;
        const detail = list.closest('details');
        if (detail) { detail.hidden = false; detail.open = true; }
        setSectionError('localZapperRules', 'Local zapper rules unavailable.');
        return;
      }

      updateZapperOverview(rules);
      clearElement(list);
      if (rules.length === 0) {
        appendLoadingRow(list, 'No local zapper rules saved.');
        setSectionReady('localZapperRules');
        return;
      }

      const grouped = rules.reduce((map, rule) => {
        const key = rule.domain || 'unknown';
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(rule);
        return map;
      }, new Map());

      for (const [domain, domainRules] of grouped) {
        const header = document.createElement('div');
        header.className = 'zapper-domain-header';
        appendElement(header, 'span', 'zapper-domain-header__name', domain);
        const enabledForDomain = domainRules.filter(rule => !!rule.enabled).length;
        const ruleLabel = domainRules.length === 1 ? 'rule' : 'rules';
        const domainSummary = `${formatCount(domainRules.length)} ${ruleLabel} \u00b7 ${formatCount(enabledForDomain)} enabled`;
        header.setAttribute('aria-label', `${domain}: ${domainSummary}`);
        appendElement(header, 'span', 'zapper-domain-header__count', domainSummary);
        list.appendChild(header);

        for (const rule of domainRules) {
          const row = document.createElement('div');
          row.className = `toggle-row zapper-rule-row${rule.enabled ? '' : ' is-paused'}`;
          const info = appendElement(row, 'div', 'toggle-info');
          const selector = appendElement(info, 'div', 'zapper-rule-selector', rule.selector);
          selector.title = rule.selector;
          const meta = appendElement(info, 'div', 'desc zapper-rule-meta');
          const chip = appendElement(meta, 'span', `zapper-status-chip${rule.enabled ? '' : ' zapper-status-chip--paused'}`, rule.enabled ? 'Enabled' : 'Paused');
          chip.setAttribute('aria-hidden', 'true');
          appendElement(meta, 'span', 'zapper-rule-date', formatZapperDate(rule.createdAt));

          const actions = appendElement(row, 'div', 'zapper-rule-actions');
          const toggleLabel = appendElement(actions, 'label', 'switch switch-sm');
          toggleLabel.title = rule.enabled ? 'Disable rule' : 'Enable rule';
          const toggleInput = appendElement(toggleLabel, 'input', 'zapper-rule-toggle');
          toggleInput.type = 'checkbox';
          toggleInput.dataset.id = rule.id;
          toggleInput.dataset.domain = domain;
          toggleInput.checked = !!rule.enabled;
          toggleInput.setAttribute('aria-label', `${rule.enabled ? 'Disable' : 'Enable'} zapper rule for ${domain}`);
          appendElement(toggleLabel, 'span', 'slider');

          const deleteBtn = appendElement(actions, 'button', 'reset-btn zapper-rule-delete inline-danger-btn compact-action-btn action-btn action-btn--danger', 'Delete Rule');
          deleteBtn.dataset.id = rule.id;
          deleteBtn.title = 'Delete rule';
          deleteBtn.setAttribute('aria-label', `Delete zapper rule for ${domain}`);
          list.appendChild(row);
        }
      }

      setSectionReady('localZapperRules');
      list.querySelectorAll('.zapper-rule-toggle').forEach(input => {
        input.addEventListener('change', async (event) => {
          const previous = !event.target.checked;
          event.target.disabled = true;
          event.target.classList.add('control-pending');
          const result = await sendMutation({
            type: MSG.ZAPPER_RULE_SET,
            id: event.target.dataset.id,
            enabled: event.target.checked
          });
          if (!result) event.target.checked = previous;
          if (result) {
            const rule = rules.find(item => item.id === event.target.dataset.id);
            if (rule) rule.enabled = event.target.checked;
            event.target.setAttribute('aria-label', `${event.target.checked ? 'Disable' : 'Enable'} zapper rule for ${event.target.dataset.domain || 'this domain'}`);
            event.target.closest('label')?.setAttribute('title', event.target.checked ? 'Disable rule' : 'Enable rule');
            setZapperRuleRowState(event.target.closest('.zapper-rule-row'), event.target.checked);
            updateZapperOverview(rules);
          }
          event.target.disabled = false;
          event.target.classList.remove('control-pending');
        });
      });
      list.querySelectorAll('.zapper-rule-delete').forEach(button => {
        button.addEventListener('click', async (event) => {
          event.target.disabled = true;
          const result = await sendMutation({ type: MSG.ZAPPER_RULE_REMOVE, id: event.target.dataset.id });
          if (result) {
            await loadLocalZapperRulesUI();
          } else {
            event.target.disabled = false;
            event.target.title = 'Delete failed';
          }
        });
      });
    }

    function wireRequestLog() {
      const toggleRow = $('logToggleRow');
      const toggleIndicator = $('logToggleBtn');
      const freezeBtn = $('logFreezeBtn');
      const entries = $('logEntries');
      if (!toggleRow || !entries) return;

      const RT_BADGE = {
        script: { label: 'JS', className: 'script' },
        xmlhttprequest: { label: 'XHR', className: 'xhr' },
        image: { label: 'IMG', className: 'image' },
        sub_frame: { label: 'FRM', className: 'frame' },
        main_frame: { label: 'DOC', className: 'document' },
        stylesheet: { label: 'CSS', className: 'css' },
        media: { label: 'MED', className: 'media' },
        websocket: { label: 'WS', className: 'websocket' },
        ping: { label: 'PNG', className: 'muted' },
        other: { label: 'OTH', className: 'muted' },
        object: { label: 'OBJ', className: 'muted' },
      };

      const formatLogUrl = (url) => {
        try {
          const parsed = new URL(url);
          const userPath = parsed.pathname.length > 22 ? parsed.pathname.slice(0, 20) + '\u2026' : parsed.pathname;
          return parsed.hostname + userPath;
        } catch {
          return String(url || '').slice(0, 40);
        }
      };
      const formatTimeAgo = (ts) => {
        const timestamp = Number(ts);
        if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Unknown';
        const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
        if (seconds < 60) return `${seconds}s`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
        return `${Math.floor(seconds / 3600)}h`;
      };

      let isOpen = false;
      let isFrozen = false;
      let logLoadSeq = 0;

      function updateLogState() {
        const summary = $('requestLogSummary');
        summary?.classList.toggle('is-frozen', isFrozen);
        setText('logStreamState', isFrozen ? 'Frozen' : 'Live');
      }

      function updateLogSummary(log) {
        const safeLog = Array.isArray(log) ? log : [];
        const typeCount = new Set(safeLog.map(entry => entry?.rt || 'unknown')).size;
        const latestTimestamp = safeLog.reduce((latest, entry) => {
          const timestamp = Number(entry?.ts) || 0;
          return timestamp > latest ? timestamp : latest;
        }, 0);
        const entryLabel = safeLog.length === 1 ? 'matched request' : 'matched requests';

        setText('logEntryCount', formatCompactCount(safeLog.length));
        setText('logTypeCount', formatCompactCount(typeCount));
        setText('logLatestTime', latestTimestamp ? formatTimeAgo(latestTimestamp) : 'None');
        setText('logHeaderDesc', safeLog.length ? `${formatCount(safeLog.length)} ${entryLabel} buffered` : 'No matched requests buffered');
        $('requestLogSummary')?.classList.toggle('has-entries', safeLog.length > 0);
        updateLogState();
      }

      async function getLogEntries() {
        try {
          const response = await notifyBackground({ type: MSG.LOG_GET });
          if (!Array.isArray(response)) return null;
          return response;
        } catch (error) {
          console.error('Chroma request log failed to load:', error);
          return null;
        }
      }

      async function refreshLogSummary(seq = ++logLoadSeq) {
        const log = await getLogEntries();
        if (seq !== logLoadSeq) return null;
        if (!log) {
          setText('logHeaderDesc', 'Request log unavailable.');
          setText('logStreamState', 'Unavailable');
          return null;
        }
        updateLogSummary(log);
        return log;
      }

      async function renderLog({ force = false } = {}) {
        if (isFrozen && !force) return;
        const seq = ++logLoadSeq;
        const log = await refreshLogSummary(seq);
        if (seq !== logLoadSeq || (isFrozen && !force)) return;
        clearElement(entries);
        if (!log) {
          appendElement(entries, 'div', 'log-empty', 'Request log unavailable.');
          return;
        }
        if (log.length === 0) {
          appendElement(entries, 'div', 'log-empty', 'No entries yet.');
          return;
        }

        for (const entry of log) {
          const badge = RT_BADGE[entry.rt] || { label: '???', className: 'unknown' };
          const row = document.createElement('div');
          row.className = 'log-entry';
          appendElement(row, 'span', `log-rt log-rt--${badge.className}`, badge.label);
          const url = appendElement(row, 'span', 'log-url', formatLogUrl(entry.url));
          url.title = entry.url;
          const timeText = formatTimeAgo(entry.ts);
          appendElement(row, 'span', 'log-time', timeText);
          row.setAttribute('aria-label', `${badge.label} request ${url.textContent} ${timeText}`);
          entries.appendChild(row);
        }
      }

      async function toggleRequestLog() {
        isOpen = !isOpen;
        toggleRow.setAttribute('aria-expanded', String(isOpen));
        toggleIndicator?.classList.toggle('open', isOpen);
        entries.classList.toggle('visible', isOpen);
        if (isOpen) await renderLog();
      }

      async function refreshRequestLog({ force = false } = {}) {
        if (isFrozen && !force) return;
        if (isOpen) {
          await renderLog({ force });
        } else {
          await refreshLogSummary();
        }
      }

      refreshRequestLogUI = refreshRequestLog;

      refreshLogSummary();

      freezeBtn?.addEventListener('click', async (event) => {
        event.stopPropagation();
        isFrozen = !isFrozen;
        freezeBtn.classList.toggle('is-active', isFrozen);
        freezeBtn.textContent = isFrozen ? 'Frozen' : 'Freeze';
        freezeBtn.setAttribute('aria-label', isFrozen ? 'Unfreeze request log' : 'Freeze request log');
        updateLogState();
        if (!isFrozen && isOpen) await renderLog();
      });
      toggleRow.addEventListener('click', toggleRequestLog);
    }

    function wireSettingsNav() {
      if (!settingsMode) return;
      const nav = document.querySelector('.settings-nav');
      if (!nav) return;
      const links = Array.from(nav.querySelectorAll('.settings-nav__link'));
      const sections = SETTINGS_SECTION_IDS.map(id => $(id)).filter(Boolean);
      if (!links.length || !sections.length) return;

      let activeId = '';
      let framePending = false;

      const updateScrollMargin = () => {
        const navTop = Number.parseFloat(globalThis.getComputedStyle?.(nav)?.top) || 10;
        const margin = Math.max(100, nav.offsetHeight + navTop + 24);
        document.documentElement.style.setProperty('--settings-scroll-margin', `${margin}px`);
      };
      updateScrollMargin();
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(updateScrollMargin).observe(nav);
      }

      const setActive = (sectionId) => {
        if (!sectionId || sectionId === activeId) return;
        activeId = sectionId;
        links.forEach(link => {
          const isActive = link.getAttribute('href') === `#${sectionId}`;
          link.classList.toggle('is-active', isActive);
          if (isActive) {
            link.setAttribute('aria-current', 'location');
            if (nav.scrollWidth > nav.clientWidth) {
              link.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            }
          } else {
            link.removeAttribute('aria-current');
          }
        });
      };

      const getCurrentSectionId = () => {
        const bottom = document.documentElement.scrollHeight - globalThis.innerHeight - 8;
        if ((globalThis.scrollY || 0) >= bottom) return sections[sections.length - 1]?.id;

        const navBottom = nav.getBoundingClientRect().bottom;
        const scrollMargin = Number.parseFloat(globalThis.getComputedStyle?.(sections[0])?.scrollMarginTop) || 100;
        const threshold = Math.max(scrollMargin + 4, navBottom + 24);
        let current = sections[0]?.id;
        for (const section of sections) {
          if (section.getBoundingClientRect().top <= threshold) {
            current = section.id;
          } else {
            break;
          }
        }
        return current;
      };

      const refreshActive = () => {
        framePending = false;
        setActive(getCurrentSectionId());
      };

      const scheduleRefresh = () => {
        if (framePending) return;
        framePending = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(refreshActive);
        } else {
          setTimeout(refreshActive, 0);
        }
      };

      links.forEach(link => {
        link.addEventListener('click', () => {
          const sectionId = link.getAttribute('href')?.slice(1);
          if (sectionId) setActive(sectionId);
        });
      });
      globalThis.window?.addEventListener?.('scroll', scheduleRefresh, { passive: true });
      globalThis.window?.addEventListener?.('resize', () => {
        updateScrollMargin();
        scheduleRefresh();
      });
      globalThis.window?.addEventListener?.('hashchange', () => {
        scrollToSettingsHash();
        scheduleRefresh();
      });
      refreshActive();
      scrollToSettingsHash();
    }
  }

  function scrollToProxyHash() {
    if (!['#proxy', '#proxySection'].includes(globalThis.location?.hash)) return;
    const scroll = (behavior = 'smooth') => {
      const section = $('proxySection') || $('proxyRouterContainer');
      section?.scrollIntoView({ behavior: scrollBehavior(behavior), block: 'start' });
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => scroll());
    } else {
      Promise.resolve().then(scroll);
    }
    [120, 360, 720].forEach(delay => {
      setTimeout(() => scroll('auto'), delay);
    });
  }

  return {
    $,
    escapeHTML,
    isSettingsPage,
    openProxySettings,
    openUpdatesSettings,
    initSharedUI,
    scrollBehavior,
    sendMutation,
    scrollToProxyHash
  };
})();

globalThis.ChromaApp = ChromaApp;
globalThis.openProxySettings = ChromaApp.openProxySettings;
globalThis.openUpdatesSettings = ChromaApp.openUpdatesSettings;
