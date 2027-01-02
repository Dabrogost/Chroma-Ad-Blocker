const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const scriptPath = path.join(__dirname, '..', 'extension', 'content', 'yt_accelerator.js');
const acceleratorCode = fs.readFileSync(scriptPath, 'utf8');

function createMockElement(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    classList: {
      add() { this.active = true; },
      remove() { this.active = false; },
      contains() { return !!this.active; }
    },
    style: {
      setProperty: () => {},
      removeProperty: () => {},
      display: '',
      width: '',
      height: '',
      playbackRate: 1
    },
    dataset: {},
    childrenArray: [],
    appendChild(child) {
      this.childrenArray.push(child);
      return child;
    },
    attachShadow({ mode }) {
      this.shadowRoot = {
        mode,
        childrenArray: [],
        appendChild(child) {
          this.childrenArray.push(child);
          return child;
        },
        querySelector(sel) {
          return this.childrenArray.find(c =>
            (sel.includes('.') && c.className === sel.split('.')[1]) ||
            (sel.includes('#') && c.id === sel.split('#')[1])
          );
        }
      };
      return this.shadowRoot;
    },
    remove() { this.removed = true; },
    closest: () => null,
    contains: () => false,
    textContent: '',
    innerHTML: '',
    querySelector: () => null,
    querySelectorAll: () => [],
    parentElement: null,
    getAttribute: () => null,
    setAttribute: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    muted: false,
    volume: 1,
    playbackRate: 1
  };
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

function createSandbox({
  hostname = 'www.youtube.com',
  storageData = { config: { enabled: true, acceleration: true, accelerationSpeed: 8 }, whitelist: [] },
  storageError = null,
  setupDoc = null
} = {}) {
  let messageListener = null;
  let storageChangeListener = null;
  let intervalsStarted = 0;
  let docListenerCount = 0;

  const doc = {
    readyState: 'complete',
    createElement: tag => createMockElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByClassName: () => [],
    head: createMockElement('head'),
    body: createMockElement('body'),
    documentElement: createMockElement('html'),
    adoptedStyleSheets: [],
    _listeners: {},
    addEventListener(evt, cb) {
      docListenerCount++;
      (this._listeners[evt] = this._listeners[evt] || []).push(cb);
    },
    removeEventListener() {},
    dispatchEvent(e) {
      (this._listeners[e.type] || []).forEach(cb => cb(e));
    }
  };
  if (setupDoc) setupDoc(doc);

  const win = {
    location: { hostname },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: cb => cb(),
    setInterval: () => ++intervalsStarted,
    clearInterval: () => {},
    setTimeout: fn => fn(),
    clearTimeout: () => {}
  };

  const sandbox = {
    window: win,
    location: { hostname },
    document: doc,
    console,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Date,
    Promise,
    Error,
    WeakMap,
    CSSStyleSheet: class {
      constructor() { this._css = ''; }
      replaceSync(css) { this._css = css; }
    },
    setInterval: () => ++intervalsStarted,
    clearInterval: () => {},
    setTimeout: fn => fn(),
    clearTimeout: () => {},
    requestAnimationFrame: () => {},
    chrome: {
      runtime: {
        onMessage: { addListener: fn => { messageListener = fn; } }
      },
      storage: {
        local: {
          get: async () => {
            if (storageError) throw storageError;
            return storageData;
          }
        },
        onChanged: { addListener: fn => { storageChangeListener = fn; } }
      }
    },
    __CHROMA_INTERNAL_TEST_STRICT__: true
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(acceleratorCode, sandbox);
  return {
    sandbox,
    doc,
    win,
    sendMessage: msg => messageListener && messageListener(msg),
    emitStorageChange: (changes, area = 'local') => storageChangeListener && storageChangeListener(changes, area),
    getIntervalsStarted: () => intervalsStarted,
    getDocListenerCount: () => docListenerCount
  };
}

test('YouTube ad accelerator (isolated world)', async (t) => {
  await t.test('shouldAccelerate reflects acceleration independently of stripping', async () => {
    const off = createSandbox({ storageData: { config: { enabled: true, acceleration: false, stripping: true } } });
    await flushMicrotasks();
    assert.strictEqual(off.sandbox.shouldAccelerate(), false);

    const onNoStrip = createSandbox({ storageData: { config: { enabled: true, acceleration: true, stripping: false } } });
    await flushMicrotasks();
    assert.strictEqual(onNoStrip.sandbox.shouldAccelerate(), true);

    const onBoth = createSandbox({ storageData: { config: { enabled: true, acceleration: true, stripping: true } } });
    await flushMicrotasks();
    assert.strictEqual(onBoth.sandbox.shouldAccelerate(), true);
  });

  await t.test('initAdOverlay creates closed Shadow DOM with expected elements', async () => {
    const createdElements = [];
    const { sandbox } = createSandbox({
      setupDoc(doc) {
        const origCreate = doc.createElement;
        doc.createElement = tag => {
          const el = origCreate(tag);
          createdElements.push(el);
          return el;
        };
      }
    });
    await flushMicrotasks();

    sandbox.initAdOverlay();

    const host = createdElements.find(el => el.tagName === 'DIV' && el.shadowRoot);
    assert.ok(host, 'adOverlayHost should be created with a shadow root');
    assert.strictEqual(host.shadowRoot.mode, 'closed');
    assert.match(host.id, /^chroma-host-[a-z0-9]+$/);
    const screen = host.shadowRoot.childrenArray.find(el => el.className === 'chroma-screen');
    assert.ok(screen);
    assert.ok(screen.childrenArray.find(el => el.className === 'chroma-spinner'));
    assert.ok(screen.childrenArray.find(el => el.className === 'chroma-title'));
    assert.ok(screen.childrenArray.find(el => el.className === 'chroma-subtitle'));
    assert.ok(screen.childrenArray.find(el => el.className === 'chroma-progress-container'));
  });

  await t.test('handleAdAcceleration mutes and accelerates active ads', async () => {
    const mockVideo = createMockElement('video');
    const { sandbox } = createSandbox({
      setupDoc(doc) {
        doc.querySelector = sel => {
          if (sel.includes('.ad-showing')) return createMockElement('div');
          if (sel.includes('video')) return mockVideo;
          return null;
        };
        doc.getElementsByClassName = cls => cls === 'ad-showing' ? [createMockElement()] : [];
      }
    });
    await flushMicrotasks();

    sandbox.handleAdAcceleration();
    assert.strictEqual(sandbox.__CHROMA_STATE_BRIDGE__.chromaAdSessionActive, true);
    assert.strictEqual(mockVideo.playbackRate, 8);
    assert.strictEqual(mockVideo.muted, true);
  });

  await t.test('accepts positive fractional accelerationSpeed', async () => {
    const mockVideo = createMockElement('video');
    const { sandbox } = createSandbox({
      storageData: { config: { enabled: true, acceleration: true, accelerationSpeed: 0.5 }, whitelist: [] },
      setupDoc(doc) {
        doc.querySelector = sel => sel.includes('video') ? mockVideo : null;
        doc.getElementsByClassName = cls => cls === 'ad-showing' ? [createMockElement()] : [];
      }
    });
    await flushMicrotasks();

    sandbox.handleAdAcceleration();
    assert.strictEqual(mockVideo.playbackRate, 0.5);
  });

  await t.test('disabling acceleration via CONFIG_UPDATE restores Chroma-owned state only', async () => {
    const mockVideo = createMockElement('video');
    const { sandbox, sendMessage } = createSandbox({
      setupDoc(doc) {
        doc.querySelector = sel => sel.includes('video') ? mockVideo : null;
        doc.getElementsByClassName = cls => cls === 'ad-showing' ? [createMockElement()] : [];
      }
    });
    await flushMicrotasks();

    sandbox.handleAdAcceleration();
    assert.strictEqual(mockVideo.playbackRate, 8);
    assert.strictEqual(mockVideo.muted, true);

    sendMessage({ type: 'CONFIG_UPDATE', config: { enabled: true, acceleration: false, accelerationSpeed: 8 } });
    assert.strictEqual(mockVideo.playbackRate, 1);
    assert.strictEqual(mockVideo.muted, false);

    sendMessage({ type: 'CONFIG_UPDATE', config: { enabled: true, acceleration: true, accelerationSpeed: 8 } });
    sandbox.handleAdAcceleration();
    mockVideo.playbackRate = 2;

    sendMessage({ type: 'CONFIG_UPDATE', config: { enabled: true, acceleration: false, accelerationSpeed: 8 } });
    assert.strictEqual(mockVideo.playbackRate, 2, 'cleanup must preserve a later page-owned rate');
  });

  await t.test('unmutes immediately when main content starts during debounce', async () => {
    const mockVideo = createMockElement('video');
    mockVideo.readyState = 4;
    mockVideo.paused = false;
    mockVideo.currentTime = 1;
    let adShowing = true;

    const { sandbox } = createSandbox({
      setupDoc(doc) {
        doc.querySelector = sel => {
          if (adShowing && sel.includes('.ad-showing')) return createMockElement('div');
          if (!adShowing && (sel.includes('.ad-showing') || sel.includes('.video-ads') || sel.includes('.ytp-ad-module') || sel.includes('.ytp-ad-simple-ad-badge'))) {
            return null;
          }
          if (sel.includes('#movie_player') || sel.includes('.html5-main-video') || sel.includes('video')) return mockVideo;
          return null;
        };
      }
    });
    await flushMicrotasks();

    sandbox.handleAdAcceleration();
    assert.strictEqual(sandbox.__CHROMA_STATE_BRIDGE__.chromaAdSessionActive, true);
    assert.strictEqual(mockVideo.muted, true);

    adShowing = false;
    sandbox.handleAdAcceleration();
    assert.strictEqual(sandbox.__CHROMA_STATE_BRIDGE__.chromaAdSessionActive, false);
    assert.strictEqual(mockVideo.muted, false);
  });

  await t.test('preserves user pre-muted state across ad end and mid-ad disable', async () => {
    const mockVideo = createMockElement('video');
    mockVideo.muted = true;
    mockVideo.volume = 0.7;
    mockVideo.readyState = 4;
    let adShowing = true;

    const { sandbox, sendMessage } = createSandbox({
      setupDoc(doc) {
        doc.querySelector = sel => {
          if (sel.includes('.ad-showing')) return adShowing ? createMockElement('div') : null;
          if (sel.includes('.video-ads') || sel.includes('.ytp-ad-module') || sel.includes('.ytp-ad-simple-ad-badge')) {
            return adShowing ? mockVideo : null;
          }
          if (sel.includes('#movie_player') || sel.includes('.html5-main-video') || sel === 'video') return mockVideo;
          return null;
        };
      }
    });
    await flushMicrotasks();

    sandbox.handleAdAcceleration();
    adShowing = false;
    sandbox.handleAdAcceleration();
    assert.strictEqual(mockVideo.muted, true);
    assert.strictEqual(mockVideo.volume, 0.7);

    adShowing = true;
    sandbox.handleAdAcceleration();
    sendMessage({ type: 'CONFIG_UPDATE', config: { enabled: true, acceleration: false } });
    assert.strictEqual(mockVideo.muted, true);
  });

  await t.test('navigation does not start polling when acceleration is off', async () => {
    const h = createSandbox({
      storageData: { config: { enabled: true, acceleration: false }, whitelist: [] }
    });
    await flushMicrotasks();

    h.doc.dispatchEvent({ type: 'yt-navigate-finish' });
    h.doc.dispatchEvent({ type: 'yt-page-data-updated' });
    assert.strictEqual(h.getIntervalsStarted(), 0);
  });

  await t.test('navigation mid-ad clears active overlay and session stylesheet without destination video', async () => {
    const mockPlayer = createMockElement('div');
    mockPlayer.className = 'html5-video-player ad-showing';
    const mockVideo = createMockElement('video');
    mockVideo.closest = sel => sel === '.html5-video-player' ? mockPlayer : null;
    let hasVideo = true;
    const createdElements = [];

    const { sandbox, doc } = createSandbox({
      setupDoc(d) {
        const origCreate = d.createElement;
        d.createElement = tag => {
          const el = origCreate(tag);
          createdElements.push(el);
          return el;
        };
        d.querySelector = sel => {
          if (!hasVideo && (sel.includes('video') || sel.includes('ad-showing'))) return null;
          if (sel.includes('.ad-showing') || sel.includes('.html5-video-player')) return mockPlayer;
          if (sel.includes('video')) return hasVideo ? mockVideo : null;
          return null;
        };
      }
    });
    await flushMicrotasks();

    sandbox.handleAdAcceleration();
    const overlayHost = createdElements.find(el => el.tagName === 'DIV' && el.shadowRoot);
    assert.ok(overlayHost);
    assert.strictEqual(overlayHost.classList.contains('active'), true);
    assert.strictEqual(doc.adoptedStyleSheets.length, 1);

    hasVideo = false;
    doc.dispatchEvent({ type: 'yt-navigate-finish' });
    assert.strictEqual(sandbox.__CHROMA_STATE_BRIDGE__.chromaAdSessionActive, false);
    assert.strictEqual(overlayHost.classList.contains('active'), false);
    assert.strictEqual(doc.adoptedStyleSheets.length, 0);
  });

  await t.test('live whitelist deactivation and restoration via chrome.storage.onChanged', async () => {
    const mockVideo = createMockElement('video');
    const h = createSandbox({
      setupDoc(doc) {
        doc.querySelector = sel => sel.includes('video') ? mockVideo : null;
      }
    });
    await flushMicrotasks();
    assert.strictEqual(h.sandbox.CONFIG.enabled, true);
    assert.strictEqual(h.sandbox.CONFIG.acceleration, true);

    h.emitStorageChange({ whitelist: { newValue: ['youtube.com'] } });
    assert.strictEqual(h.sandbox.CONFIG.enabled, false);
    assert.strictEqual(h.sandbox.CONFIG.acceleration, false);

    h.emitStorageChange({ whitelist: { newValue: [] } });
    assert.strictEqual(h.sandbox.CONFIG.enabled, true);
    assert.strictEqual(h.sandbox.CONFIG.acceleration, true);
  });

  await t.test('fails closed when storage read rejects or returns disabled config', async () => {
    const errCase = createSandbox({ storageError: new Error('storage failed') });
    await flushMicrotasks();
    assert.strictEqual(errCase.sandbox.CONFIG.enabled, false);
    assert.strictEqual(errCase.sandbox.CONFIG.acceleration, false);
    assert.strictEqual(errCase.getIntervalsStarted(), 0);

    const emptyCase = createSandbox({ storageData: {} });
    await flushMicrotasks();
    assert.strictEqual(emptyCase.sandbox.CONFIG.enabled, true);
    assert.strictEqual(emptyCase.sandbox.CONFIG.acceleration, false);
    assert.strictEqual(emptyCase.getIntervalsStarted(), 0);
  });

  await t.test('singleton guard prevents duplicate initialization on re-injection', async () => {
    const h = createSandbox();
    await flushMicrotasks();
    const listenersBefore = h.getDocListenerCount();
    vm.runInContext(acceleratorCode, h.sandbox);
    await flushMicrotasks();
    assert.strictEqual(h.getDocListenerCount(), listenersBefore);
    assert.strictEqual(h.win.__CHROMA_YT_ACCELERATOR_LOADED__, true);
  });

  await t.test('non-YouTube host exits cleanly without attaching listeners', async () => {
    const h = createSandbox({ hostname: 'example.com' });
    await flushMicrotasks();
    assert.strictEqual(h.getDocListenerCount(), 0);
    assert.strictEqual(h.sandbox.CONFIG, undefined);
    assert.strictEqual(h.win.__CHROMA_YT_ACCELERATOR_LOADED__, undefined);
  });

  await t.test('unrelated CONFIG_UPDATE keeps polling interval; changed checkIntervalMs restarts it', async () => {
    let intervalsCleared = 0;
    const h = createSandbox({
      storageData: { config: { enabled: true, acceleration: true, accelerationSpeed: 8, checkIntervalMs: 300 }, whitelist: [] }
    });
    h.sandbox.clearInterval = () => { intervalsCleared++; };
    await flushMicrotasks();
    assert.strictEqual(h.getIntervalsStarted(), 1);

    h.sendMessage({ type: 'CONFIG_UPDATE', config: { enabled: true, acceleration: true, accelerationSpeed: 12, checkIntervalMs: 300 } });
    assert.strictEqual(h.getIntervalsStarted(), 1, 'unchanged checkIntervalMs must not recreate interval');
    assert.strictEqual(intervalsCleared, 0);

    h.sendMessage({ type: 'CONFIG_UPDATE', config: { enabled: true, acceleration: true, accelerationSpeed: 12, checkIntervalMs: 500 } });
    assert.strictEqual(h.getIntervalsStarted(), 2, 'changed checkIntervalMs must restart interval');
    assert.strictEqual(intervalsCleared, 1);
  });

  await t.test('resetAdAccelerationSession cancels queued requestAnimationFrame', async () => {
    const cancelledRafIds = [];
    let nextRafId = 100;
    const mockVideo = createMockElement('video');
    const h = createSandbox({
      setupDoc(doc) {
        doc.querySelector = sel => {
          if (sel.includes('.ad-showing')) return createMockElement('div');
          if (sel.includes('video')) return mockVideo;
          return null;
        };
        doc.getElementsByClassName = cls => cls === 'ad-showing' ? [createMockElement()] : [];
      }
    });
    h.win.requestAnimationFrame = () => ++nextRafId;
    h.win.cancelAnimationFrame = id => { cancelledRafIds.push(id); };
    await flushMicrotasks();

    h.sandbox.handleAdAcceleration();
    assert.strictEqual(h.sandbox.__CHROMA_STATE_BRIDGE__.chromaAdSessionActive, true);

    h.sandbox.resetAdAccelerationSession();
    assert.deepStrictEqual(cancelledRafIds, [101]);
  });
});
