const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function createMockElement(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    classList: {
      add: () => {},
      remove: () => {},
      contains: () => false,
      toggle: () => {}
    },
    style: {
      setProperty: () => {},
      removeProperty: () => {},
      display: '',
      width: '',
      height: ''
    },
    dataset: {},
    appendChild: (child) => child,
    remove: function() { this.removed = true; },
    closest: (selector) => null,
    contains: (other) => false,
    textContent: '',
    innerHTML: '',
    querySelector: () => null,
    querySelectorAll: () => [],
    parentElement: null,
    getAttribute: () => null,
    setAttribute: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    matches: () => false
  };
  return el;
}

const contentJsCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content', 'content.js'), 'utf8');

// ─── CONTENT SCRIPT GENERIC FUNCTIONALITY ─────
test('Content script generic functionality', async (t) => {
  const createSandbox = (setupDoc, options = {}) => {
    const sentMessages = [];
    const documentListeners = {};
    const dispatchedEvents = [];
    const storageChangeListeners = [];
    let runtimeMessageListener = null;
    let activeObservers = 0;
    let observeCalls = 0;
    let disconnectCalls = 0;
    const observedTargets = [];
    const location = options.location || { hostname: 'www.youtube.com', href: 'https://www.youtube.com/' };
    const sandbox = {
      chrome: {
        runtime: {
          sendMessage: (msg) => {
            sentMessages.push(msg);
            return Promise.resolve({ ok: true });
          },
          onMessage: { addListener: listener => { runtimeMessageListener = listener; } }
        },
        storage: {
          local: {
            get: () => options.storageGet ? options.storageGet() : Promise.resolve(options.storage || {}),
            set: () => Promise.resolve()
          },
          onChanged: {
            addListener: listener => { storageChangeListeners.push(listener); }
          }
        }
      },
      CSSStyleSheet: class {
        constructor() {
          this.content = '';
        }
        replaceSync(content) {
          this.content = content;
        }
      },
      document: {
        readyState: 'complete',
        createElement: (tag) => createMockElement(tag),
        getElementById: () => null,
        querySelector: () => createMockElement(),
        querySelectorAll: () => [],
        head: createMockElement('head'),
        body: createMockElement('body'),
        documentElement: createMockElement('html'),
        addEventListener: (type, fn) => {
          if (!documentListeners[type]) documentListeners[type] = [];
          documentListeners[type].push(fn);
        },
        dispatchEvent: (event) => {
          dispatchedEvents.push(event);
          const listeners = documentListeners[event?.type] || [];
          listeners.forEach(fn => fn(event));
          return true;
        },
        getElementsByClassName: () => [],
        _adoptedStyleSheets: [],
        get adoptedStyleSheets() { return this._adoptedStyleSheets; },
        set adoptedStyleSheets(val) { this._adoptedStyleSheets = val; }
      },
      setInterval: () => {},
      clearInterval: () => {},
      setTimeout: (fn) => fn(),
      MutationObserver: class {
        observe(target) {
          if (!target || typeof target !== 'object') {
            throw new TypeError("Failed to execute 'observe' on 'MutationObserver': parameter 1 is not of type 'Node'.");
          }
          observedTargets.push(target);
          observeCalls++;
          activeObservers++;
        }
        disconnect() {
          disconnectCalls++;
          activeObservers = Math.max(0, activeObservers - 1);
        }
      },
      requestAnimationFrame: (cb) => cb(),
      console: console,
      Object: Object,
      Array: Array,
      Number: Number,
      String: String,
      Boolean: Boolean,
      Math: Math,
      Date: Date,
      URL,
      Promise: Promise,
      Error: Error,
      CustomEvent: class {
        constructor(type, init = {}) {
          this.type = type;
          this.detail = init.detail;
        }
      },
      window: { 
        location,
        addEventListener: () => {},
        removeEventListener: () => {},
        requestAnimationFrame: (cb) => cb(),
        // Visibility Calculation Dimensions: Standard 1080p targets.
        innerHeight: 1000,
        innerWidth: 1000
      },
      location,
      __CHROMA_INTERNAL_TEST_STRICT__: true,
      Node: { ELEMENT_NODE: 1 },
      MSG: {
        CONFIG_GET: 'CONFIG_GET',
        CONFIG_SET: 'CONFIG_SET',
        CONFIG_UPDATE: 'CONFIG_UPDATE',
        STATS_RESET: 'STATS_RESET'
      },
      HIDE_SELECTORS: ['.ad-showing', '#masthead-ad'],
      WARNING_SELECTOR_COMBINED: 'ytd-enforcement-message-view-model',
      notifyBackground: () => Promise.resolve()
    };
    sandbox.__sentMessages = sentMessages;
    sandbox.__dispatchedEvents = dispatchedEvents;
    sandbox.__emitStorageChange = changes => {
      storageChangeListeners.forEach(listener => listener(changes, 'local'));
    };
    sandbox.__sendRuntimeMessage = message => runtimeMessageListener?.(message);
    sandbox.__getObserverState = () => ({ activeObservers, observeCalls, disconnectCalls, observedTargets });
    sandbox.globalThis = sandbox;

    if (setupDoc) setupDoc(sandbox.document);

    vm.createContext(sandbox);
    vm.runInContext(contentJsCode, sandbox);
    return sandbox;
  };

  await t.test('injectAllCSS functionality', async (st) => {
    const sandbox = createSandbox();
    
    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = true;
    sandbox.CONFIG.hideMerch = false;
    sandbox.CONFIG.hideOffers = false;
    sandbox.CONFIG.hideShorts = false;
    sandbox.CONFIG.suppressWarnings = false;
    sandbox.setHideSelectors(['.ad-showing', '#masthead-ad']);

    sandbox.injectAllCSS();
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 1, 'Should have exactly 1 stylesheet for cosmetic');
    assert.ok(sandbox.document.adoptedStyleSheets[0].content.includes('display: none'), 'Stylesheet should contain hiding rules');
  });

  await t.test('invalid cosmetic selectors do not drop the whole hide sheet', async (st) => {
    const sandbox = createSandbox((doc) => {
      const originalQuerySelector = doc.querySelector;
      doc.querySelector = (sel) => {
        if (sel === 'BAD[') throw new Error('Invalid selector');
        return originalQuerySelector(sel);
      };
    });

    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = true;
    sandbox.CONFIG.hideMerch = false;
    sandbox.CONFIG.hideOffers = false;
    sandbox.CONFIG.hideShorts = false;
    sandbox.CONFIG.suppressWarnings = false;
    sandbox.setHideSelectors(['.ad-showing', 'BAD[', '#masthead-ad']);

    sandbox.injectAllCSS();

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 1, 'Should keep the cosmetic stylesheet');
    const css = sandbox.document.adoptedStyleSheets[0].content;
    assert.match(css, /\.ad-showing\s*\{/);
    assert.match(css, /#masthead-ad\s*\{/);
    assert.doesNotMatch(css, /BAD\[/);
  });

  await t.test('injectAllCSS refreshes cosmetic CSS when hide selectors change', async (st) => {
    const sandbox = createSandbox();

    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = true;
    sandbox.CONFIG.hideMerch = false;
    sandbox.CONFIG.hideOffers = false;
    sandbox.CONFIG.hideShorts = false;
    sandbox.CONFIG.suppressWarnings = false;

    sandbox.setHideSelectors(['.first-ad']);
    sandbox.injectAllCSS();
    const firstSheet = sandbox.document.adoptedStyleSheets[0];

    sandbox.setHideSelectors(['.second-ad']);
    sandbox.injectAllCSS();

    assert.notStrictEqual(sandbox.document.adoptedStyleSheets[0], firstSheet, 'Should replace stale cosmetic sheet');
    assert.match(sandbox.document.adoptedStyleSheets[0].content, /\.second-ad\s*\{/);
    assert.doesNotMatch(sandbox.document.adoptedStyleSheets[0].content, /\.first-ad\s*\{/);
  });

  await t.test('suppressAdblockWarnings functionality', async (st) => {
    let removed = false;
    const warning = createMockElement();
    warning.remove = () => { removed = true; };
    warning.matches = () => true;

    const sandbox = createSandbox((doc) => {
      doc.querySelectorAll = () => [warning];
    });
    
    sandbox.setWarningSelector('ytd-enforcement-message-view-model');

    sandbox.suppressAdblockWarnings();
    assert.strictEqual(removed, true);
  });

  await t.test('removeLeftoverAdContainers functionality', async (st) => {
    const adChild = createMockElement();
    adChild.id = 'ad-slot-test';
    const sandbox = createSandbox((doc) => {
      doc.querySelectorAll = (sel) => {
        if (sel.includes('ad-slot')) return [adChild];
        return [];
      };
    });

    sandbox.removeLeftoverAdContainers();
    assert.strictEqual(adChild.style.display, 'none');
  });

  await t.test('removeLeftoverAdContainers respects disabled cosmetic filtering', async (st) => {
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';
    adNode.querySelectorAll = () => [];
    const sandbox = createSandbox();

    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = false;
    sandbox.CONFIG.suppressWarnings = false;

    sandbox.removeLeftoverAdContainers(adNode);

    assert.notStrictEqual(adNode.removed, true);
    assert.notStrictEqual(adNode.style.display, 'none');
  });

  await t.test('removeLeftoverAdContainers runs when cosmetic filtering is enabled', async (st) => {
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';
    adNode.querySelectorAll = () => [];
    const sandbox = createSandbox();

    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = true;

    sandbox.removeLeftoverAdContainers(adNode);

    assert.strictEqual(adNode.removed, true);
    assert.strictEqual(adNode.style.display, 'none');
  });

  await t.test('removeLeftoverAdContainers preserves player-managed ad container mounts like #ds-ad-container-root', async (st) => {
    const makeNode = (id, insidePlayer) => {
      const node = createMockElement();
      node.nodeType = 1;
      node.id = id;
      node.querySelectorAll = () => [];
      node.closest = (sel) => {
        if (!insidePlayer) return null;
        return sel.includes('.dice-player-overlay') ? {} : null;
      };
      return node;
    };

    const dsRootStandalone = makeNode('ds-ad-container-root', false);
    const dsRootInOverlay = makeNode('ds-ad-container-root', true);
    const playerAdContainer = makeNode('ad-container-player', true);
    const playerAdSlot = makeNode('ad-slot-inner', true);
    const standaloneAdContainer = makeNode('ad-container-banner', false);
    const standaloneAdSlot = makeNode('ad-slot-test', false);

    const sandbox = createSandbox();
    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = true;

    sandbox.removeLeftoverAdContainers([
      dsRootStandalone,
      dsRootInOverlay,
      playerAdContainer,
      playerAdSlot,
      standaloneAdContainer,
      standaloneAdSlot
    ]);

    for (const kept of [dsRootStandalone, dsRootInOverlay, playerAdContainer, playerAdSlot]) {
      assert.notStrictEqual(kept.removed, true, `must not remove ${kept.id}`);
      assert.notStrictEqual(kept.style.display, 'none', `must not hide ${kept.id}`);
    }
    for (const removed of [standaloneAdContainer, standaloneAdSlot]) {
      assert.strictEqual(removed.removed, true, `must remove standalone ${removed.id}`);
      assert.strictEqual(removed.style.display, 'none', `must hide standalone ${removed.id}`);
    }
  });

  await t.test('content stats events batch cosmetic, warning, and zapper events', async (st) => {
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';
    adNode.querySelectorAll = () => [];
    const warning = createMockElement();
    warning.remove = () => { warning.removed = true; };
    warning.matches = () => true;

    const sandbox = createSandbox((doc) => {
      doc.querySelectorAll = (sel) => {
        if (sel === 'ytd-enforcement-message-view-model') return [warning];
        return [];
      };
    });

    sandbox.setWarningSelector('ytd-enforcement-message-view-model');
    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = true;
    sandbox.CONFIG.suppressWarnings = true;
    await new Promise(resolve => setImmediate(resolve));

    sandbox.suppressAdblockWarnings();
    sandbox.removeLeftoverAdContainers(adNode);
    sandbox.queueStatsEvent({ layer: 'zapper', type: 'hit', count: 1, domain: 'spoofed.example', ts: 1 });
    sandbox.flushStatsQueue();

    const events = sandbox.__sentMessages
      .filter(msg => msg.type === 'STATS_EVENT_BATCH')
      .flatMap(msg => msg.events);
    assert.ok(events.length > 0, 'expected stats batch events');
    assert.ok(events.some(event => event.eventType === 'warning_suppression'));
    assert.ok(events.some(event => event.eventType === 'cosmetic_hide'));
    assert.ok(events.some(event => event.eventType === 'zapper_hit'));
    assert.ok(events.every(event => Object.keys(event).length === 1));
  });

  await t.test('buffers bounded scriptlet startup events until configuration allows reporting', async () => {
    for (const outcome of ['enabled', 'disabled', 'whitelisted', 'failed']) {
      let resolveConfig;
      let rejectConfig;
      const configReady = new Promise((resolve, reject) => {
        resolveConfig = resolve;
        rejectConfig = reject;
      });
      const sandbox = createSandbox(null, { storageGet: () => configReady });
      for (let index = 0; index < 1000; index++) {
        sandbox.document.dispatchEvent({
          type: '__CHROMA_SCRIPTLET_STATS__',
          detail: { type: index % 2 ? 'error' : 'hit', count: 100000, source: 'private' }
        });
      }
      const events = () => sandbox.__sentMessages
        .filter(msg => msg.type === 'STATS_EVENT_BATCH').flatMap(msg => msg.events);
      assert.strictEqual(events().length, 0, 'nothing leaves the page before config is known');
      if (outcome === 'failed') rejectConfig(new Error('storage unavailable'));
      else resolveConfig({
        config: { enabled: outcome !== 'disabled' },
        whitelist: outcome === 'whitelisted' ? ['youtube.com'] : []
      });
      await new Promise(resolve => setImmediate(resolve));
      sandbox.flushStatsQueue();
      assert.strictEqual(events().length, outcome === 'enabled' ? 20 : 0, outcome);
      assert.ok(events().every(event => Object.keys(event).length === 1));
      if (outcome === 'enabled') {
        assert.strictEqual(events().filter(event => event.eventType === 'scriptlet_hit').length, 10);
        assert.strictEqual(events().filter(event => event.eventType === 'scriptlet_error').length, 10);
        sandbox.document.dispatchEvent({ type: '__CHROMA_SCRIPTLET_STATS__', detail: { type: 'hit' } });
        sandbox.flushStatsQueue();
        assert.strictEqual(events().length, 20, 'startup events share the normal quota');
      }
    }
  });

  await t.test('scriptlet telemetry bridge records only aggregate event type', async (st) => {
    const sandbox = createSandbox();
    await new Promise(resolve => setImmediate(resolve));

    sandbox.document.dispatchEvent({
      type: '__CHROMA_SCRIPTLET_STATS__',
      detail: {
        type: 'error',
        scriptlet: 'set-constant',
        source: 'private-list-id',
        error: 'secret error detail'
      }
    });
    sandbox.flushStatsQueue();

    const event = sandbox.__sentMessages
      .filter(msg => msg.type === 'STATS_EVENT_BATCH')
      .flatMap(msg => msg.events)
      .find(item => item.eventType === 'scriptlet_error');

    assert.ok(event, 'expected scriptlet stats event');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(event)), { eventType: 'scriptlet_error' });
  });

  await t.test('forged scriptlet telemetry is enum-gated, master-gated, and rate bounded', async () => {
    const sandbox = createSandbox();
    await new Promise(resolve => setImmediate(resolve));

    sandbox.document.dispatchEvent({
      type: '__CHROMA_SCRIPTLET_STATS__',
      detail: { type: 'unknown', count: 100000, source: 'private-list-id' }
    });
    for (let index = 0; index < 1000; index++) {
      sandbox.document.dispatchEvent({
        type: '__CHROMA_SCRIPTLET_STATS__',
        detail: { type: 'hit', count: 100000, source: `forged-${index}` }
      });
    }

    let events = sandbox.__sentMessages
      .filter(msg => msg.type === 'STATS_EVENT_BATCH')
      .flatMap(msg => msg.events);
    assert.strictEqual(events.length, 20);
    assert.ok(events.every(event => event.eventType === 'scriptlet_hit'));
    assert.ok(events.every(event => Object.keys(event).length === 1));

    const disabled = createSandbox(null, {
      storage: { config: { enabled: false }, whitelist: [] }
    });
    await new Promise(resolve => setImmediate(resolve));
    disabled.document.dispatchEvent({
      type: '__CHROMA_SCRIPTLET_STATS__',
      detail: { type: 'hit' }
    });
    events = disabled.__sentMessages.filter(msg => msg.type === 'STATS_EVENT_BATCH');
    assert.deepStrictEqual(events, []);

    const whitelisted = createSandbox(null, {
      storage: { config: { enabled: true }, whitelist: ['youtube.com'] }
    });
    await new Promise(resolve => setImmediate(resolve));
    whitelisted.document.dispatchEvent({
      type: '__CHROMA_SCRIPTLET_STATS__',
      detail: { type: 'hit' }
    });
    events = whitelisted.__sentMessages.filter(msg => msg.type === 'STATS_EVENT_BATCH');
    assert.deepStrictEqual(events, []);
  });

  await t.test('publishes quiet console config to MAIN-world quiet layer', async () => {
    const sandbox = createSandbox(null, {
      storage: {
        config: { enabled: true },
        whitelist: []
      }
    });
    await new Promise(resolve => setImmediate(resolve));

    const event = sandbox.__dispatchedEvents.find(item => item?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__');

    assert.ok(event, 'quiet console config event should be dispatched');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(event.detail)), {
      enabled: true,
      quietConsole: false
    });
  });

  await t.test('subscription cosmetics apply globally except on negated domains', async () => {
    const rules = [
      null,
      {
        domains: null,
        excludedDomains: ['example.com'],
        selector: '.global-except-example',
        isException: false
      },
      {
        domains: null,
        excludedDomains: ['bad/domain'],
        selector: '.malformed-must-not-broaden',
        isException: false
      },
      {
        domains: [],
        excludedDomains: null,
        selector: '.empty-inclusion-must-not-be-global',
        isException: false
      },
      {
        domains: null,
        excludedDomains: [],
        selector: '.empty-exclusion-must-not-be-global',
        isException: false
      },
      {
        domains: 'example.com',
        excludedDomains: null,
        selector: '.non-array-inclusion-must-not-apply',
        isException: false
      }
    ];
    const makeStorage = () => ({
      config: { enabled: true, cosmetic: true },
      HIDE_SELECTORS: [],
      whitelist: [],
      subscriptionCosmeticRules: rules
    });

    const included = createSandbox(null, {
      location: { hostname: 'news.test', href: 'https://news.test/' },
      storage: makeStorage()
    });
    const excluded = createSandbox(null, {
      location: { hostname: 'cdn.example.com', href: 'https://cdn.example.com/' },
      storage: makeStorage()
    });
    await new Promise(resolve => setImmediate(resolve));

    const includedCss = included.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    const excludedCss = excluded.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.match(includedCss, /\.global-except-example/);
    assert.doesNotMatch(excludedCss, /\.global-except-example/);
    assert.doesNotMatch(includedCss, /\.malformed-must-not-broaden/);
    assert.doesNotMatch(excludedCss, /\.malformed-must-not-broaden/);
    assert.doesNotMatch(includedCss, /\.empty-inclusion-must-not-be-global/);
    assert.doesNotMatch(includedCss, /\.empty-exclusion-must-not-be-global/);
    assert.doesNotMatch(includedCss, /\.non-array-inclusion-must-not-apply/);
  });

  await t.test('a tab loaded while master-off restores subscription cosmetics live on re-enable', async () => {
    const sandbox = createSandbox(null, {
      location: { hostname: 'news.test', href: 'https://news.test/' },
      storage: {
        config: { enabled: false, cosmetic: true },
        HIDE_SELECTORS: [],
        whitelist: [],
        subscriptionCosmeticRules: []
      }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);

    sandbox.__emitStorageChange({
      subscriptionCosmeticRules: {
        oldValue: [],
        newValue: [{
          domains: null,
          excludedDomains: null,
          selector: '.restored-subscription-ad',
          isException: false
        }]
      }
    });
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0, 'master-off remains inert');

    sandbox.__sendRuntimeMessage({
      type: 'CONFIG_UPDATE',
      config: { enabled: true, cosmetic: true }
    });
    const restoredCss = sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.match(restoredCss, /\.restored-subscription-ad/);

    sandbox.__sendRuntimeMessage({
      type: 'CONFIG_UPDATE',
      config: { enabled: false }
    });
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
  });

  await t.test('disabled cosmetic mode does not record cleanup events', async (st) => {
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';
    adNode.querySelectorAll = () => [];
    const sandbox = createSandbox();

    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = false;
    sandbox.removeLeftoverAdContainers(adNode);
    sandbox.flushStatsQueue();

    const batch = sandbox.__sentMessages.find(msg => msg.type === 'STATS_EVENT_BATCH');
    assert.strictEqual(batch, undefined);
  });

  await t.test('Dailymotion retains ad bait while scoped cosmetics and Zapper still work', async () => {
    for (const hostname of ['www.dailymotion.com', 'geo.dailymotion.com', 'notdailymotion.com']) {
      const sandbox = createSandbox(null, {
        location: { hostname, href: `https://${hostname}/` },
        storage: {
          HIDE_SELECTORS: ['.ad-test'],
          subscriptionCosmeticRules: [
            { domains: null, selector: '.generic-bait', isException: false },
            { domains: null, excludedDomains: ['other.test'], selector: '.negative-only-bait', isException: false },
            { domains: ['dailymotion.com'], selector: '.dm-display-ad', isException: false }
          ],
          localCosmeticRules: [{ domain: hostname, selector: '#user-picked-ad', source: 'zapper', enabled: true }]
        }
      });
      await new Promise(resolve => setImmediate(resolve));
      const css = sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
      const bait = createMockElement();
      bait.nodeType = 1;
      bait.id = 'ad-slot-bait';
      sandbox.removeLeftoverAdContainers(bait);
      if (hostname === 'notdailymotion.com') {
        assert.match(css, /\.ad-test/);
        assert.match(css, /\.generic-bait/);
        assert.strictEqual(bait.removed, true);
      } else {
        assert.doesNotMatch(css, /\.ad-test|\.generic-bait|\.negative-only-bait/);
        assert.match(css, /\.dm-display-ad/);
        assert.strictEqual(bait.removed, undefined);
        sandbox.__emitStorageChange({ subscriptionCosmeticRules: { newValue: [
          { domains: null, selector: '.new-generic-bait', isException: false },
          { domains: ['dailymotion.com'], selector: '.new-dm-ad', isException: false }
        ] } });
        const refreshed = sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
        assert.doesNotMatch(refreshed, /\.new-generic-bait/);
        assert.match(refreshed, /\.new-dm-ad/);
      }
      assert.match(css, /#user-picked-ad/);
    }
  });

  await t.test('Filmzie retains ad bait while scoped cosmetics and Zapper still work', async () => {
    for (const hostname of ['filmzie.com', 'www.filmzie.com', 'notfilmzie.com']) {
      const sandbox = createSandbox(null, {
        location: { hostname, href: `https://${hostname}/` },
        storage: {
          HIDE_SELECTORS: ['.pub300x250', '.text-ad'],
          subscriptionCosmeticRules: [
            { domains: null, selector: '.generic-bait', isException: false },
            { domains: ['filmzie.com'], selector: '[id^="div-gpt-"]', isException: false }
          ],
          localCosmeticRules: [{ domain: hostname, selector: '#user-picked-ad', source: 'zapper', enabled: true }]
        }
      });
      await new Promise(resolve => setImmediate(resolve));
      const css = sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
      const bait = createMockElement();
      bait.nodeType = 1;
      bait.id = 'ad-slot-bait';
      sandbox.removeLeftoverAdContainers(bait);
      if (hostname === 'notfilmzie.com') {
        assert.match(css, /\.pub300x250/);
        assert.match(css, /\.generic-bait/);
        assert.strictEqual(bait.removed, true);
      } else {
        assert.doesNotMatch(css, /\.pub300x250|\.text-ad|\.generic-bait/);
        assert.match(css, /\[id\^="div-gpt-"\]/);
        assert.strictEqual(bait.removed, undefined);
      }
      assert.match(css, /#user-picked-ad/);
    }
  });

  await t.test('disabled cosmetic mode does not hide or count optional cosmetic sections', async (st) => {
    const shortsShelf = createMockElement();
    const sandbox = createSandbox((doc) => {
      doc.querySelectorAll = (sel) => {
        if (sel === 'ytd-reel-shelf-renderer') return [shortsShelf];
        return [];
      };
    });

    sandbox.CONFIG.enabled = true;
    sandbox.CONFIG.cosmetic = false;
    sandbox.CONFIG.hideShorts = true;
    sandbox.CONFIG.hideMerch = false;
    sandbox.CONFIG.hideOffers = false;
    sandbox.CONFIG.suppressWarnings = false;
    sandbox.injectAllCSS();
    sandbox.flushStatsQueue();

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    const batch = sandbox.__sentMessages.find(msg => msg.type === 'STATS_EVENT_BATCH');
    assert.strictEqual(batch, undefined);
  });

  await t.test('YouTube and Twitch host checks require exact host or subdomain', async (st) => {
    const fakeYoutube = createSandbox(null, {
      location: { hostname: 'notyoutube.com', href: 'https://notyoutube.com/' }
    });
    fakeYoutube.CONFIG.enabled = true;
    fakeYoutube.CONFIG.cosmetic = true;
    fakeYoutube.CONFIG.suppressWarnings = true;
    fakeYoutube.injectAllCSS();

    const fakeYoutubeCss = fakeYoutube.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.doesNotMatch(fakeYoutubeCss, /ytd-enforcement-dialog-view-model/);

    const fakeTwitch = createSandbox(null, {
      location: { hostname: 'not-twitch.tv', href: 'https://not-twitch.tv/' }
    });
    fakeTwitch.CONFIG.enabled = true;
    fakeTwitch.CONFIG.cosmetic = true;
    fakeTwitch.injectAllCSS();

    const fakeTwitchCss = fakeTwitch.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.doesNotMatch(fakeTwitchCss, /data-a-target="video-ad-label"/);

    const realTwitch = createSandbox(null, {
      location: { hostname: 'clips.twitch.tv', href: 'https://clips.twitch.tv/' }
    });
    realTwitch.CONFIG.enabled = true;
    realTwitch.CONFIG.cosmetic = true;
    realTwitch.injectAllCSS();

    const realTwitchCss = realTwitch.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.match(realTwitchCss, /data-a-target="video-ad-label"/);
  });

  await t.test('De-AMP URL transforms only supported AMP viewer URLs', () => {
    const sandbox = createSandbox();

    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://www.google.com/amp/s/example.com/story'),
      'https://example.com/story'
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://google.com/amp/example.com/story'),
      'http://example.com/story'
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://example-com.cdn.ampproject.org/c/s/example.com/story'),
      'https://example.com/story'
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://publisher.example/amp/story'),
      null
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://google.evil.com/amp/s/example.com/story'),
      null
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://www.google.com/amp/s'),
      null
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://www.google.com/amp/s/'),
      null
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://example-com.cdn.ampproject.org/c/s'),
      null
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://www.google.com/amp/foo'),
      null
    );
    assert.strictEqual(
      sandbox.getDeAmpRedirectUrl('https://www.google.com/amp/s/localhost/admin'),
      null
    );
  });

  await t.test('De-AMP skips current and target whitelisted domains', () => {
    const sandbox = createSandbox();
    const target = 'https://example.com/story';

    assert.strictEqual(
      sandbox.shouldSkipDeAmpRedirect(target, 'www.google.com', ['example.com']),
      true
    );
    assert.strictEqual(
      sandbox.shouldSkipDeAmpRedirect(target, 'www.google.com', ['google.com']),
      true
    );
    assert.strictEqual(
      sandbox.shouldSkipDeAmpRedirect(target, 'www.google.com', ['other.example']),
      false
    );
    assert.strictEqual(
      sandbox.shouldSkipDeAmpRedirect(target, 'www.google.com', ['bad/path', '-bad.example.com']),
      false
    );
  });

  await t.test('De-AMP redirects only when the opt-in toggle is enabled', async () => {
    const redirects = [];
    const location = {
      hostname: 'www.google.com',
      href: 'https://www.google.com/amp/s/example.com/story',
      replace: url => redirects.push(url)
    };

    createSandbox(null, {
      location,
      storage: {
        config: { enabled: true, deAmpLinks: true },
        whitelist: []
      }
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepStrictEqual(redirects, ['https://example.com/story']);

    redirects.length = 0;
    createSandbox(null, {
      location,
      storage: {
        config: { enabled: true, deAmpLinks: false },
        whitelist: []
      }
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepStrictEqual(redirects, []);
  });

  await t.test('whitelisted tab remains inert across CONFIG_UPDATE and YouTube SPA navigation', async () => {
    const warning = createMockElement();
    warning.matches = () => true;
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';

    const sandbox = createSandbox(
      (doc) => {
        doc.querySelectorAll = (sel) => {
          if (sel === 'ytd-enforcement-message-view-model') return [warning];
          if (sel.includes('ad-slot')) return [adNode];
          return [];
        };
      },
      {
        location: { hostname: 'WWW.YOUTUBE.COM.', href: 'https://www.youtube.com/watch?v=1' },
        storage: {
          config: { enabled: true, cosmetic: true, suppressWarnings: true, hideShorts: true },
          whitelist: ['youtube.com.'],
          HIDE_SELECTORS: ['.ad-showing'],
          WARNING_SELECTORS: ['ytd-enforcement-message-view-model'],
          localCosmeticRules: [{ domain: 'youtube.com', selector: '.zapper-ad', source: 'zapper', enabled: true }],
          subscriptionCosmeticRules: [{ domains: ['youtube.com'], selector: '.sub-ad', isException: false }]
        }
      }
    );
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().observeCalls, 0);

    sandbox.__sendRuntimeMessage({
      type: 'CONFIG_UPDATE',
      config: { enabled: true, cosmetic: true, suppressWarnings: true, hideShorts: true, hideMerch: true, hideOffers: true }
    });
    sandbox.document.dispatchEvent({ type: 'yt-navigate-finish' });
    sandbox.suppressAdblockWarnings();
    sandbox.removeLeftoverAdContainers(adNode);

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().observeCalls, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);
    assert.notStrictEqual(warning.removed, true);
    assert.notStrictEqual(adNode.removed, true);
  });

  await t.test('early CONFIG_UPDATE before init resolves is torn down when domain is whitelisted', async () => {
    let resolveStorage;
    const pendingStorage = new Promise(resolve => { resolveStorage = resolve; });
    const sandbox = createSandbox(null, {
      location: { hostname: 'www.youtube.com', href: 'https://www.youtube.com/' },
      storageGet: () => pendingStorage
    });

    sandbox.__sendRuntimeMessage({
      type: 'CONFIG_UPDATE',
      config: { enabled: true, cosmetic: true, suppressWarnings: true }
    });
    assert.ok(sandbox.document.adoptedStyleSheets.length > 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);

    resolveStorage({
      config: { enabled: true, cosmetic: true, suppressWarnings: true, quietConsole: true },
      whitelist: ['youtube.com'],
      HIDE_SELECTORS: ['.ad-showing'],
      WARNING_SELECTORS: ['ytd-enforcement-message-view-model'],
      subscriptionCosmeticRules: [],
      localCosmeticRules: []
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);
    assert.ok(sandbox.__getObserverState().disconnectCalls >= 1);
    const lastQuietEvent = sandbox.__dispatchedEvents
      .filter(event => event?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__')
      .at(-1);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(lastQuietEvent.detail)), {
      enabled: false,
      quietConsole: true
    });
  });

  await t.test('live chrome.storage.onChanged whitelist updates tear down and restore cosmetics', async () => {
    const warning = createMockElement();
    warning.matches = () => true;
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';

    const sandbox = createSandbox(
      (doc) => {
        doc.querySelectorAll = (sel) => {
          if (sel === 'ytd-enforcement-message-view-model') return [warning];
          if (sel.includes('ad-slot')) return [adNode];
          return [];
        };
      },
      {
        location: { hostname: 'www.youtube.com', href: 'https://www.youtube.com/' },
        storage: {
          config: { enabled: true, cosmetic: true, suppressWarnings: true, quietConsole: true },
          whitelist: [],
          HIDE_SELECTORS: ['.builtin-ad'],
          WARNING_SELECTORS: ['ytd-enforcement-message-view-model'],
          subscriptionCosmeticRules: [{ domains: ['youtube.com'], selector: '.sub-ad', isException: false }],
          localCosmeticRules: [{ domain: 'youtube.com', selector: '.zapper-ad', source: 'zapper', enabled: true }]
        }
      }
    );
    await new Promise(resolve => setImmediate(resolve));

    const initialCss = sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.match(initialCss, /\.builtin-ad/);
    assert.match(initialCss, /\.sub-ad/);
    assert.match(initialCss, /\.zapper-ad/);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);

    warning.removed = false;
    adNode.removed = false;

    // Add domain to whitelist live
    sandbox.__emitStorageChange({
      whitelist: { oldValue: [], newValue: ['youtube.com'] }
    });

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);
    assert.notStrictEqual(warning.removed, true);
    assert.notStrictEqual(adNode.removed, true);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(sandbox.__dispatchedEvents.filter(e => e?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__').at(-1).detail)),
      { enabled: false, quietConsole: true }
    );

    // CONFIG_UPDATE while whitelisted must remain inactive
    sandbox.__sendRuntimeMessage({
      type: 'CONFIG_UPDATE',
      config: { enabled: true, cosmetic: true, suppressWarnings: true }
    });
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);

    // Remove domain from whitelist live -> restores cosmetics, observer, quietConsole, and cleanup
    sandbox.__emitStorageChange({
      whitelist: { oldValue: ['youtube.com'], newValue: [] }
    });

    const restoredCss = sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n');
    assert.match(restoredCss, /\.builtin-ad/);
    assert.match(restoredCss, /\.sub-ad/);
    assert.match(restoredCss, /\.zapper-ad/);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);
    assert.strictEqual(warning.removed, true);
    assert.strictEqual(adNode.removed, true);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(sandbox.__dispatchedEvents.filter(e => e?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__').at(-1).detail)),
      { enabled: true, quietConsole: true }
    );
  });

  await t.test('startObserver falls back to document when documentElement is null at document_start', async () => {
    const sandbox = createSandbox(
      (doc) => {
        doc.documentElement = null;
        doc.body = null;
      },
      {
        storageGet: () => Promise.reject(new Error('storage offline'))
      }
    );
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(sandbox.__getObserverState().observeCalls, 1);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);
    assert.strictEqual(sandbox.__getObserverState().observedTargets[0], sandbox.document);
  });

  await t.test('filters invalid WARNING_SELECTORS entries without breaking valid warning suppression', async () => {
    const validWarning = createMockElement();
    const sandbox = createSandbox(
      (doc) => {
        const originalQuerySelector = doc.querySelector;
        doc.querySelector = (sel) => {
          if (sel === '[invalid-selector') throw new SyntaxError('Invalid selector');
          return originalQuerySelector(sel);
        };
        doc.querySelectorAll = (sel) => {
          if (sel.includes('[invalid-selector')) throw new SyntaxError('Invalid selector');
          if (sel.includes('.real-warning')) return [validWarning];
          return [];
        };
      },
      {
        storage: {
          config: { enabled: true, cosmetic: true, suppressWarnings: true },
          whitelist: [],
          HIDE_SELECTORS: ['.ad-banner'],
          WARNING_SELECTORS: ['.real-warning', '[invalid-selector']
        }
      }
    );
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(validWarning.removed, true);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);
  });

  await t.test('early CONFIG_UPDATE disabling protection is not overwritten by stale init storage read', async () => {
    let resolveStorage;
    const pendingStorage = new Promise(resolve => { resolveStorage = resolve; });
    const sandbox = createSandbox(null, {
      location: { hostname: 'www.youtube.com', href: 'https://www.youtube.com/' },
      storageGet: () => pendingStorage
    });

    sandbox.__sendRuntimeMessage({
      type: 'CONFIG_UPDATE',
      config: { enabled: false, cosmetic: false, suppressWarnings: false }
    });

    resolveStorage({
      config: { enabled: true, cosmetic: true, suppressWarnings: true, quietConsole: true },
      whitelist: [],
      HIDE_SELECTORS: ['.ad-showing'],
      WARNING_SELECTORS: ['ytd-enforcement-message-view-model'],
      subscriptionCosmeticRules: [],
      localCosmeticRules: []
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(sandbox.CONFIG.enabled, false);
    assert.strictEqual(sandbox.CONFIG.cosmetic, false);
    assert.strictEqual(sandbox.CONFIG.suppressWarnings, false);
    assert.strictEqual(sandbox.CONFIG.quietConsole, true);
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);
  });

  await t.test('cross-origin subframes respect whitelisted ancestorOrigins on init and live storage updates', async () => {
    const warning = createMockElement();
    warning.matches = () => true;
    const adNode = createMockElement();
    adNode.nodeType = 1;
    adNode.id = 'ad-slot-test';

    // Simulate a DOMStringList (array-like without Array.prototype methods)
    const ancestorOrigins = {
      0: 'null',
      1: 'https://k.twitchcdn.net',
      2: 'https://www.twitch.tv',
      length: 3
    };

    const sandbox = createSandbox(
      (doc) => {
        doc.querySelectorAll = (sel) => {
          if (sel === 'ytd-enforcement-message-view-model') return [warning];
          if (sel.includes('ad-slot')) return [adNode];
          return [];
        };
      },
      {
        location: {
          hostname: 'challenge.example.net',
          href: 'https://challenge.example.net/fp',
          ancestorOrigins
        },
        storage: {
          config: { enabled: true, cosmetic: true, suppressWarnings: true, quietConsole: true },
          whitelist: ['twitch.tv'],
          HIDE_SELECTORS: ['.builtin-ad'],
          WARNING_SELECTORS: ['ytd-enforcement-message-view-model'],
          subscriptionCosmeticRules: [],
          localCosmeticRules: []
        }
      }
    );
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);
    assert.notStrictEqual(warning.removed, true);
    assert.notStrictEqual(adNode.removed, true);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(sandbox.__dispatchedEvents.filter(e => e?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__').at(-1).detail)),
      { enabled: false, quietConsole: true }
    );

    // Removing the ancestor from whitelist live activates cosmetics, observer, and Quiet Console
    sandbox.__emitStorageChange({
      whitelist: { oldValue: ['twitch.tv'], newValue: [] }
    });
    assert.match(
      sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n'),
      /\.builtin-ad/
    );
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);
    assert.strictEqual(warning.removed, true);
    assert.strictEqual(adNode.removed, true);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(sandbox.__dispatchedEvents.filter(e => e?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__').at(-1).detail)),
      { enabled: true, quietConsole: true }
    );

    // Re-adding the ancestor to whitelist live tears everything back down
    sandbox.__emitStorageChange({
      whitelist: { oldValue: [], newValue: ['twitch.tv'] }
    });
    assert.strictEqual(sandbox.document.adoptedStyleSheets.length, 0);
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 0);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(sandbox.__dispatchedEvents.filter(e => e?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__').at(-1).detail)),
      { enabled: false, quietConsole: true }
    );
  });

  await t.test('cross-origin subframe whitelist ignores lookalike and non-HTTP(S) ancestorOrigins', async () => {
    const sandbox = createSandbox(null, {
      location: {
        hostname: 'widget.example.net',
        href: 'https://widget.example.net/frame',
        ancestorOrigins: {
          0: 'chrome-extension://twitch.tv',
          1: 'https://evil-twitch.tv',
          length: 2
        }
      },
      storage: {
        config: { enabled: true, cosmetic: true, suppressWarnings: true, quietConsole: true },
        whitelist: ['twitch.tv'],
        HIDE_SELECTORS: ['.builtin-ad'],
        WARNING_SELECTORS: [],
        subscriptionCosmeticRules: [],
        localCosmeticRules: []
      }
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.match(
      sandbox.document.adoptedStyleSheets.map(sheet => sheet.content).join('\n'),
      /\.builtin-ad/
    );
    assert.strictEqual(sandbox.__getObserverState().activeObservers, 1);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(sandbox.__dispatchedEvents.filter(e => e?.type === '__CHROMA_QUIET_CONSOLE_CONFIG__').at(-1).detail)),
      { enabled: true, quietConsole: true }
    );
  });
});
