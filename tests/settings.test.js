const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { JSDOM } = require('jsdom');
const { GUIDE_PAGES } = require('../scripts/guide-manifest');

const domUtilsJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'dom-utils.js'), 'utf8');
const domainUtilsJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'domain-utils.js'), 'utf8');
const componentsJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'components.js'), 'utf8');
const healthUiJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'health-ui.js'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'app.js'), 'utf8');
const updaterUiJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'updater-ui.js'), 'utf8');
const proxyUiJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'proxy-ui.js'), 'utf8');
const uiCss = fs.readFileSync(path.join(__dirname, '..', 'extension', 'ui', 'ui.css'), 'utf8');

async function settleDomAsyncWork(turns = 20) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function settleDomTimerWork(turns = 5) {
  for (let i = 0; i < turns; i++) {
    await settleDomAsyncWork(20);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function countMessages(messages, type) {
  return messages.filter(message => message.type === type).length;
}

function assertNextUpdaterAction(doc, expectedId, expectedStepOverride = undefined) {
  const buttonIds = [
    'checkLatestReleaseBtn',
    'chooseInstallFolderBtn',
    'prepareUpdateBtn',
    'inspectPackageBtn',
    'buildInstallPlanBtn',
    'runFolderProbeBtn',
    'installUpdateBtn',
    'reloadChromaBtn'
  ];
  const stepByButtonId = {
    chooseInstallFolderBtn: 'updaterStepFolder',
    prepareUpdateBtn: 'updaterStepPackage',
    inspectPackageBtn: 'updaterStepPackage',
    buildInstallPlanBtn: 'updaterStepPlan',
    runFolderProbeBtn: 'updaterStepWrite',
    installUpdateBtn: 'updaterStepInstall',
    reloadChromaBtn: 'updaterStepInstall'
  };
  const expectedStepId = expectedStepOverride !== undefined
    ? expectedStepOverride
    : (expectedId ? stepByButtonId[expectedId] : null);

  buttonIds.forEach(buttonId => {
    const button = doc.querySelector(`#${buttonId}`);
    if (!button) return;
    const isExpected = buttonId === expectedId;
    assert.strictEqual(button.classList.contains('updater-action--next'), isExpected, `${buttonId} next-action state`);
    assert.strictEqual(button.getAttribute('aria-current'), isExpected ? 'step' : null, `${buttonId} aria-current`);
  });

  [...new Set(Object.values(stepByButtonId))].forEach(stepId => {
    const step = doc.querySelector(`#${stepId}`);
    if (!step) return;
    assert.strictEqual(step.classList.contains('updater-step--next'), stepId === expectedStepId, `${stepId} next-step state`);
  });
}
const CRC_TABLE = (() => {
  const table = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0 ^ -1;
  for (let i = 0; i < buffer.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '');
    const method = entry.method ?? 8;
    const compressed = method === 0 ? data : zlib.deflateRawSync(data);
    const entryCrc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entryCrc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(entryCrc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function exactArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function tamperFirstCentralDirectorySizes(buffer, { compressedSize, uncompressedSize }) {
  const out = Buffer.from(buffer);
  const centralOffset = out.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  if (centralOffset === -1) throw new Error('central directory not found');
  if (compressedSize !== undefined) out.writeUInt32LE(compressedSize, centralOffset + 20);
  if (uncompressedSize !== undefined) out.writeUInt32LE(uncompressedSize, centralOffset + 24);
  return out;
}

function createStreamingZipResponse(buffer, { chunkSize = 1024, onRead = () => {} } = {}) {
  let offset = 0;
  return {
    ok: true,
    headers: { get: name => (String(name).toLowerCase() === 'content-length' ? String(buffer.byteLength) : null) },
    body: {
      getReader: () => ({
        read: async () => {
          if (offset >= buffer.byteLength) return { done: true };
          const end = Math.min(buffer.byteLength, offset + chunkSize);
          const value = new Uint8Array(buffer.subarray(offset, end));
          offset = end;
          onRead(value.byteLength);
          return { done: false, value };
        },
        releaseLock: () => {}
      })
    },
    arrayBuffer: async () => {
      throw new Error('streaming response should not use arrayBuffer fallback');
    }
  };
}

function createSavedHandleIndexedDb(savedHandle) {
  let storedHandle = savedHandle;
  let deleteCalls = 0;
  return {
    _getStoredHandle: () => storedHandle,
    _getDeleteCalls: () => deleteCalls,
    open: () => {
      const openRequest = {};
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => {},
        transaction: (_storeName, mode) => {
          const tx = {
            objectStore: () => ({
              get: () => {
                const getRequest = {};
                setTimeout(() => {
                  getRequest.result = storedHandle;
                  getRequest.onsuccess?.();
                  tx.oncomplete?.();
                }, 0);
                return getRequest;
              },
              put: value => {
                storedHandle = value;
                if (mode === 'readwrite') {
                  setTimeout(() => tx.oncomplete?.(), 0);
                }
              },
              delete: () => {
                deleteCalls += 1;
                storedHandle = null;
                if (mode === 'readwrite') {
                  setTimeout(() => tx.oncomplete?.(), 0);
                }
              }
            }),
            oncomplete: null,
            onerror: null
          };
          return tx;
        },
        close: () => {}
      };

      setTimeout(() => {
        openRequest.result = db;
        openRequest.onsuccess?.();
      }, 0);
      return openRequest;
    }
  };
}

async function sha256Hex(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? exactArrayBuffer(buffer) : buffer;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function createSettingsHarness({
  url = 'chrome-extension://test/ui/settings.html',
  responses = {},
  pending = {},
  storage = {},
  fetch = async () => ({ ok: false }),
  confirm = () => true
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="appShell"></div></body>', {
    url,
    runScripts: 'outside-only'
  });
  const messages = [];
  const tabsCreated = [];
  const reloadCalls = [];
  const storageChangeListeners = [];
  const storageState = { ...storage };
  const defaultStats = {
    settings: { mode: 'aggregated', retentionDays: 90 },
    totals: { protectionEvents: 42, networkBlocks: 7, cosmeticHides: 2, youtubePayloadCleans: 1, scriptletHits: 3 },
    ranges: {
      today: { protectionEvents: 1 },
      last7Days: { protectionEvents: 7 },
      last30Days: { protectionEvents: 30 },
      allTime: { protectionEvents: 42 }
    },
    bySite: { example: { domain: 'example.com', protectionEvents: 4, lastSeen: Date.now() } },
    byRule: { r1: { ruleId: 1, networkBlocks: 4, ruleSource: 'test' } },
    byDay: { today: { day: '2026-05-12', protectionEvents: 4 } },
    recentEvents: [{ layer: 'network', type: 'block', domain: 'example.com', count: 2 }],
    timeSavedSeconds: 12
  };
  const defaultHealth = {
    overall: { status: 'healthy', issues: [] },
    manifest: { version: '1.0.1', minimumChromeVersion: '120' },
    master: { enabled: true, networkBlocking: true, trackingUrlCleanup: true },
    dnr: { enabledStaticRulesets: ['a'], expectedStaticRulesets: ['a'], staticRulesetsOk: true, appliedNetworkRuleCount: 12, whitelistRuleCount: 0, trackingUrlCleanupRuleCount: 1, trackingUrlCleanupActive: true },
    subscriptions: { enabled: 1, total: 1, appliedNetwork: 12, cosmetic: 4, scriptlet: 2, withErrors: 0 },
    scriptlets: { apiAvailable: true, registeredUserScriptCount: 2, storedRuleCount: 2 },
    fpr: { enabled: true, active: true, protectedSurfaces: ['Canvas', 'WebGL', 'Audio', 'Navigator', 'Language APIs'] },
    cosmetic: { subscriptionCosmeticRuleCount: 4, enabledLocalZapperRuleCount: 0, localZapperRuleCount: 0 },
    proxy: { configuredCount: 0, acceptedCount: 0, routedDomainCount: 0, globalProxyEnabled: false, globalProxyConfigured: false },
    webrtc: { available: true, mode: 'auto', protected: true },
    requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
  };

  const sandbox = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    console,
    confirm,
    setTimeout,
    clearTimeout,
    Blob: globalThis.Blob || dom.window.Blob,
    Response: globalThis.Response,
    DecompressionStream: globalThis.DecompressionStream,
    TextDecoder,
    TextEncoder,
    DataView,
    Uint8Array,
    ArrayBuffer,
    crypto: globalThis.crypto,
    fetch,
    URL: dom.window.URL,
    MSG: {
      CONFIG_GET: 'CONFIG_GET',
      CONFIG_SET: 'CONFIG_SET',
      CONFIG_EXPORT: 'CONFIG_EXPORT',
      UPDATE_CHECK: 'UPDATE_CHECK',
      UPDATE_PACKAGE_INSPECT: 'UPDATE_PACKAGE_INSPECT',
      STATS_GET: 'STATS_GET',
      STATS_RESET: 'STATS_RESET',
      STATS_EXPORT: 'STATS_EXPORT',
      STATS_SETTINGS_SET: 'STATS_SETTINGS_SET',
      HEALTH_GET: 'HEALTH_GET',
      PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
      PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
      PROXY_TEST: 'PROXY_TEST',
      SUBSCRIPTION_GET: 'SUBSCRIPTION_GET',
      SUBSCRIPTION_SET: 'SUBSCRIPTION_SET',
      SUBSCRIPTION_REFRESH: 'SUBSCRIPTION_REFRESH',
      SUBSCRIPTION_REMOVE: 'SUBSCRIPTION_REMOVE',
      SUBSCRIPTION_ADD: 'SUBSCRIPTION_ADD',
      USER_SCRIPTLETS_GET: 'USER_SCRIPTLETS_GET',
      USER_SCRIPTLET_SOURCE_GET: 'USER_SCRIPTLET_SOURCE_GET',
      USER_SCRIPTLET_SOURCE_ADD: 'USER_SCRIPTLET_SOURCE_ADD',
      USER_SCRIPTLET_SOURCE_UPDATE: 'USER_SCRIPTLET_SOURCE_UPDATE',
      USER_SCRIPTLET_SOURCE_REFRESH: 'USER_SCRIPTLET_SOURCE_REFRESH',
      USER_SCRIPTLET_SOURCE_REMOVE: 'USER_SCRIPTLET_SOURCE_REMOVE',
      USER_SCRIPTLET_RULES_SET: 'USER_SCRIPTLET_RULES_SET',
      ZAPPER_RULES_GET: 'ZAPPER_RULES_GET',
      ZAPPER_RULE_SET: 'ZAPPER_RULE_SET',
      ZAPPER_RULE_REMOVE: 'ZAPPER_RULE_REMOVE',
      ZAPPER_START: 'ZAPPER_START',
      WHITELIST_GET: 'WHITELIST_GET',
      WHITELIST_ADD: 'WHITELIST_ADD',
      WHITELIST_REMOVE: 'WHITELIST_REMOVE',
      FPR_WHITELIST_GET: 'FPR_WHITELIST_GET',
      FPR_WHITELIST_ADD: 'FPR_WHITELIST_ADD',
      FPR_WHITELIST_REMOVE: 'FPR_WHITELIST_REMOVE',
      LOG_GET: 'LOG_GET'
    },
    chrome: {
      runtime: {
        getManifest: () => ({ name: 'Chroma Ad-Blocker', version: '1.0.1' }),
        getURL: path => `chrome-extension://test/${path}`,
        openOptionsPage: () => {},
        reload: () => reloadCalls.push(Date.now())
      },
      storage: {
        local: {
          get: async keys => {
            if (typeof keys === 'string') return { [keys]: storageState[keys] };
            if (Array.isArray(keys)) {
              const result = {};
              keys.forEach(key => { result[key] = storageState[key]; });
              return result;
            }
            return storageState;
          },
          set: async value => Object.assign(storageState, value)
        },
        onChanged: {
          addListener: listener => {
            storageChangeListeners.push(listener);
          }
        }
      },
      tabs: {
        query: async () => [{ id: 7, url: 'https://www.example.com/watch' }],
        create: async info => {
          tabsCreated.push(info);
          return { id: tabsCreated.length, ...info };
        },
        reload: () => {}
      }
    },
    notifyBackground: msg => {
      messages.push(msg);
      if (pending[msg.type]) return pending[msg.type].promise;
      if (Object.prototype.hasOwnProperty.call(responses, msg.type)) {
        const value = responses[msg.type];
        if (value instanceof Error) return Promise.reject(value);
        return Promise.resolve(typeof value === 'function' ? value(msg) : value);
      }
      if (msg.type === 'CONFIG_GET') return Promise.resolve({ enabled: true, acceleration: false, cosmetic: true });
      if (msg.type === 'UPDATE_CHECK') return Promise.resolve(null);
      if (msg.type === 'UPDATE_PACKAGE_INSPECT') return Promise.resolve({ ok: true, updateAvailable: false });
      if (msg.type === 'STATS_GET') return Promise.resolve(defaultStats);
      if (msg.type === 'HEALTH_GET') return Promise.resolve(defaultHealth);
      if (msg.type === 'SUBSCRIPTION_GET') return Promise.resolve([]);
      if (msg.type === 'USER_SCRIPTLETS_GET') return Promise.resolve({
        sources: [],
        ruleText: '',
        parsedRuleCount: 0,
        availableResourceNames: []
      });
      if (msg.type === 'PROXY_CONFIG_GET') return Promise.resolve([]);
      if (msg.type === 'ZAPPER_RULES_GET') return Promise.resolve({ rules: [] });
      if (msg.type === 'WHITELIST_GET') return Promise.resolve({ whitelist: [] });
      if (msg.type === 'FPR_WHITELIST_GET') return Promise.resolve({ fprWhitelist: [] });
      if (msg.type === 'LOG_GET') return Promise.resolve([]);
      return Promise.resolve({ ok: true });
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext([domUtilsJs, domainUtilsJs, componentsJs, healthUiJs, appJs, updaterUiJs, proxyUiJs].join('\n'), sandbox);
  async function emitStorageChange(changes, area = 'local') {
    storageChangeListeners.forEach(listener => listener(changes, area));
    await settleDomAsyncWork();
  }
  return {
    dom,
    sandbox,
    messages,
    tabsCreated,
    reloadCalls,
    pending,
    storageState,
    emitStorageChange,
    getStorageChangeListenerCount: () => storageChangeListeners.length
  };
}

function createMockInstallDirectory(manifest, { files = [], failWritesFor = [] } = {}) {
  const writes = [];
  const removals = [];
  const failWriteSet = new Set(failWritesFor);

  function normalizeBytes(value = '') {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (Buffer.isBuffer(value)) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return new TextEncoder().encode(String(value));
  }

  function bytesToText(bytes) {
    return new TextDecoder().decode(bytes);
  }

  function createFileHandle(pathName, content = '') {
    let bytes = normalizeBytes(content);
    return {
      kind: 'file',
      _path: pathName,
      _getBytes: () => new Uint8Array(bytes),
      _setBytes: next => {
        bytes = normalizeBytes(next);
      },
      getFile: async () => ({
        size: bytes.byteLength,
        text: async () => bytesToText(bytes),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      }),
      createWritable: async () => {
        const chunks = [];
        return {
          write: async value => chunks.push(normalizeBytes(value)),
          close: async () => {
            if (failWriteSet.has(pathName)) throw new Error(`write failed: ${pathName}`);
            const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const out = new Uint8Array(total);
            let offset = 0;
            chunks.forEach(chunk => {
              out.set(chunk, offset);
              offset += chunk.byteLength;
            });
            bytes = out;
            writes.push({ path: pathName, bytes: new Uint8Array(bytes) });
          }
        };
      }
    };
  }

  function createDirectoryHandle(prefix = '') {
    const children = new Map();
    return {
      kind: 'directory',
      _prefix: prefix,
      _children: children,
      entries: async function* () {
        for (const entry of children.entries()) yield entry;
      },
      getFileHandle: async function(name, options = {}) {
        const child = children.get(name);
        if (child?.kind === 'file') return child;
        if (!child && options.create) {
          const pathName = prefix ? `${prefix}/${name}` : name;
          const file = createFileHandle(pathName, '');
          children.set(name, file);
          return file;
        }
        const error = new Error(`${name} not found`);
        error.name = 'NotFoundError';
        throw error;
      },
      getDirectoryHandle: async function(name, options = {}) {
        const child = children.get(name);
        if (child?.kind === 'directory') return child;
        if (!child && options.create) {
          const pathName = prefix ? `${prefix}/${name}` : name;
          const directory = createDirectoryHandle(pathName);
          children.set(name, directory);
          return directory;
        }
        const error = new Error(`${name} not found`);
        error.name = 'NotFoundError';
        throw error;
      },
      removeEntry: async function(name) {
        if (!children.has(name)) {
          const error = new Error(`${name} not found`);
          error.name = 'NotFoundError';
          throw error;
        }
        children.delete(name);
        removals.push(prefix ? `${prefix}/${name}` : name);
      }
    };
  }

  const root = createDirectoryHandle();

  function addFile(pathName, content = '') {
    const parts = pathName.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node._children.has(part)) {
        const prefix = node._prefix ? `${node._prefix}/${part}` : part;
        node._children.set(part, createDirectoryHandle(prefix));
      }
      node = node._children.get(part);
    }
    node._children.set(parts[parts.length - 1], createFileHandle(pathName, content));
  }

  addFile('manifest.json', JSON.stringify(manifest));
  files.forEach(file => addFile(file.path, file.content ?? 'x'.repeat(file.size || 0)));

  function getNode(pathName) {
    const parts = pathName.split('/').filter(Boolean);
    let node = root;
    for (const part of parts) {
      node = node?._children?.get(part);
      if (!node) return null;
    }
    return node;
  }

  const directory = {
    ...root,
    queryPermission: async () => 'prompt',
    requestPermission: async () => 'granted',
    _readText: pathName => {
      const node = getNode(pathName);
      return node?.kind === 'file' ? bytesToText(node._getBytes()) : null;
    },
    _readBytes: pathName => {
      const node = getNode(pathName);
      return node?.kind === 'file' ? node._getBytes() : null;
    },
    _exists: pathName => !!getNode(pathName),
    _writes: writes,
    _removals: removals
  };
  return directory;
}

test('settings page proxy and zapper management safety', async (t) => {
  await t.test('updater panel reports unsupported folder access', async () => {
    const harness = createSettingsHarness();

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    assert.ok(doc.querySelector('#updaterPanel'));
    assert.strictEqual(doc.querySelector('#checkLatestReleaseBtn').disabled, false);
    assert.strictEqual(doc.querySelector('#inspectPackageBtn').disabled, false);
    assert.strictEqual(doc.querySelector('#buildInstallPlanBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#chooseInstallFolderBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#runFolderProbeBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, true);
    assert.ok(doc.querySelector('#updaterStepSupport').classList.contains('updater-step--error'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Folder Access Unavailable/);
    assert.match(doc.querySelector('#updaterResult').textContent, /recent Chromium browser/i);
  });

  await t.test('updater verifies direct latest release ZIP metadata', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_CHECK: {
          updateAvailable: true,
          latestVersion: '1.0.2',
          release: { version: '1.0.2', tagName: 'v1.0.2' },
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
            size: 153600,
            contentType: 'application/zip',
            updatedAt: '2026-06-20T00:00:00Z'
          },
          assetStatus: 'found',
          updateManifestAsset: {
            name: 'updates.json',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/updates.json',
            size: 160,
            contentType: 'application/json',
            updatedAt: '2026-06-20T00:00:00Z'
          },
          updateManifestStatus: 'found'
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(60);

    const forcedChecks = harness.messages.filter(message => (
      message.type === 'UPDATE_CHECK' && message.options?.force === true
    ));
    assert.strictEqual(forcedChecks.length, 1);
    assert.ok(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--ok'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Release v1\.0\.2 Ready/);
    assert.match(doc.querySelector('#updaterResult').textContent, /Release ZIP and updates\.json found: chroma-ad-blocker-v1\.0\.2\.zip/);
  });

  await t.test('updater shows a settled current-version state when no update is available', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_CHECK: { updateAvailable: false }
      }
    });
    const directory = createMockInstallDirectory({
      manifest_version: 3,
      name: 'Chroma Ad-Blocker',
      version: '1.0.1'
    });
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork(80);

    const doc = harness.dom.window.document;
    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assertNextUpdaterAction(doc, null);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);
    assert.match(doc.querySelector('#updaterStatusDesc').textContent, /No update is available/);
    assert.strictEqual(doc.querySelector('#updaterResult').textContent, 'No newer release found. This install is already on v1.0.1');

    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);

    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assertNextUpdaterAction(doc, null);
    assert.ok(doc.querySelector('#updaterStepFolder').classList.contains('updater-step--ok'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);
    assert.match(doc.querySelector('#updaterStatusDesc').textContent, /install folder is verified/i);
    assert.strictEqual(doc.querySelector('#updaterResult').textContent, 'No newer release found. Chroma is already on v1.0.1');

    harness.dom.window.dispatchEvent(new harness.dom.window.CustomEvent('chroma:update-check-result', {
      detail: { updateAvailable: true, latestVersion: '1.0.2' }
    }));
    await settleDomAsyncWork(20);

    assert.strictEqual(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'), false);
    assertNextUpdaterAction(doc, 'prepareUpdateBtn');
  });

  await t.test('updater keeps current-version layout and copy while a forced update check is pending', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_CHECK: { updateAvailable: false }
      }
    });
    harness.sandbox.showDirectoryPicker = async () => createMockInstallDirectory({
      manifest_version: 3,
      name: 'Chroma Ad-Blocker',
      version: '1.0.1'
    });
    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork(80);

    const doc = harness.dom.window.document;
    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));

    const forcedCheck = deferred();
    harness.sandbox.notifyBackground = msg => {
      harness.messages.push(msg);
      if (msg.type === 'UPDATE_CHECK' && msg.options?.force === true) return forcedCheck.promise;
      return Promise.resolve(null);
    };

    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(20);

    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assertNextUpdaterAction(doc, null);
    assert.strictEqual(doc.querySelector('#checkLatestReleaseBtn').disabled, true);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);
    assert.match(doc.querySelector('#updaterStatusDesc').textContent, /No update is available/);
    assert.ok(doc.querySelector('#updaterResult').classList.contains('updater-result--checking'));
    assert.strictEqual(doc.querySelector('#updaterResult').getAttribute('aria-busy'), 'true');
    assert.strictEqual(doc.querySelector('#updaterResult').textContent, 'Checking GitHub release metadata...');

    forcedCheck.resolve({ updateAvailable: false });
    await settleDomAsyncWork(60);

    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assertNextUpdaterAction(doc, null);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);
    assert.strictEqual(doc.querySelector('#updaterResult').getAttribute('aria-busy'), 'false');
    assert.match(doc.querySelector('#updaterResult').textContent, /^Checked just now\. No newer release found\./);
  });

  await t.test('updater current-version hash entry does not auto-inspect the package', async () => {
    const harness = createSettingsHarness({
      url: 'chrome-extension://test/ui/settings.html#updatesSection',
      responses: {
        UPDATE_CHECK: { updateAvailable: false }
      }
    });
    harness.sandbox.showDirectoryPicker = async () => createMockInstallDirectory({
      manifest_version: 3,
      name: 'Chroma Ad-Blocker',
      version: '1.0.1'
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork(120);

    const packageChecks = harness.messages.filter(message => message.type === 'UPDATE_PACKAGE_INSPECT');
    const doc = harness.dom.window.document;
    assert.strictEqual(packageChecks.length, 0);
    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assertNextUpdaterAction(doc, null);
  });

  await t.test('updater surfaces errors instead of current-version state on missing-version or router failure', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_CHECK: {
          updateAvailable: false,
          latestVersion: null,
          release: null,
          asset: null,
          assetStatus: 'missing-version',
          updateManifestAsset: null,
          updateManifestStatus: 'none'
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork(80);

    const doc = harness.dom.window.document;
    assert.strictEqual(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'), false);
    assert.doesNotMatch(doc.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);

    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(60);

    assert.strictEqual(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'), false);
    assert.ok(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--error'));
    assert.strictEqual(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--ok'), false);
    assert.ok(doc.querySelector('#updaterResult').classList.contains('updater-result--error'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Release Assets Not Verified/);
    assert.match(doc.querySelector('#updaterResult').textContent, /could not be reached/i);

    harness.sandbox.notifyBackground = async msg => {
      harness.messages.push(msg);
      if (msg.type === 'UPDATE_CHECK') {
        return { ok: false, code: 'handler_error', error: 'Message handler failed' };
      }
      return null;
    };

    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(60);

    assert.strictEqual(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'), false);
    assert.ok(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--error'));
    assert.strictEqual(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--ok'), false);
    assert.ok(doc.querySelector('#updaterResult').classList.contains('updater-result--error'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Release Assets Not Verified/);
    assert.strictEqual(doc.querySelector('#updaterResult').textContent, 'Message handler failed');
  });

  await t.test('updater rejects latest release metadata without expected ZIP asset', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_CHECK: {
          updateAvailable: true,
          latestVersion: '1.0.2',
          release: { version: '1.0.2', tagName: 'v1.0.2' },
          asset: null,
          assetStatus: 'missing'
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(60);

    assert.ok(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--error'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Release Assets Not Verified/);
    assert.match(doc.querySelector('#updaterResult').textContent, /missing chroma-ad-blocker-v1\.0\.2\.zip/i);
  });

  await t.test('updater inspects latest package ZIP without writing files', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: { name: 'chroma-ad-blocker-v1.0.2.zip' },
          package: {
            version: '1.0.2',
            entryCount: 42,
            requiredEntryCount: 20,
            totalUncompressedBytes: 204800,
            downloadBytes: 65536,
            sha256: 'abc123'
          },
          reason: 'Release ZIP inspected.'
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#inspectPackageBtn').click();
    await settleDomAsyncWork(60);

    const packageChecks = harness.messages.filter(message => (
      message.type === 'UPDATE_PACKAGE_INSPECT' && message.options?.force === true
    ));
    assert.strictEqual(packageChecks.length, 1);
    assert.ok(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--ok'));
    assert.ok(doc.querySelector('#updaterStepPackage').classList.contains('updater-step--ok'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Package v1\.0\.2 Verified/);
    assert.match(doc.querySelector('#updaterResult').textContent, /42 files, 64\.0 KB/);
  });

  await t.test('updater hash handoff automatically inspects the package ZIP', async () => {
    const harness = createSettingsHarness({
      url: 'chrome-extension://test/ui/settings.html#updatesSection',
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: { name: 'chroma-ad-blocker-v1.0.2.zip' },
          package: {
            version: '1.0.2',
            entryCount: 12,
            downloadBytes: 8192,
            files: [{ path: 'manifest.json', size: 120 }]
          },
          reason: 'Release ZIP inspected.'
        }
      }
    });
    harness.sandbox.showDirectoryPicker = async () => createMockInstallDirectory({
      manifest_version: 3,
      name: 'Chroma Ad-Blocker',
      version: '1.0.1'
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork(120);

    const packageChecks = harness.messages.filter(message => (
      message.type === 'UPDATE_PACKAGE_INSPECT' && message.options?.force === true
    ));
    const doc = harness.dom.window.document;
    assert.strictEqual(packageChecks.length, 1);
    assert.ok(doc.querySelector('#updaterStepPackage').classList.contains('updater-step--ok'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Package v1\.0\.2 Verified/);
    assert.match(doc.querySelector('#updaterResult').textContent, /12 files, 8\.0 KB/);
  });

  await t.test('updater reports package ZIP inspection failures', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: false,
          updateAvailable: true,
          latestVersion: '1.0.2',
          code: 'missing_manifest_files',
          reason: 'Release ZIP is missing manifest-referenced file: background/background.js.'
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#inspectPackageBtn').click();
    await settleDomAsyncWork(60);

    assert.ok(doc.querySelector('#updaterStepPackage').classList.contains('updater-step--error'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Package ZIP Not Verified/);
    assert.match(doc.querySelector('#updaterResult').textContent, /missing manifest-referenced file/i);
  });

  await t.test('updater builds a dry-run install plan from package and folder files', async () => {
    const harness = createSettingsHarness({
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          package: {
            version: '1.0.2',
            entryCount: 4,
            downloadBytes: 4096,
            files: [
              { path: 'manifest.json', size: 120 },
              { path: 'background/background.js', size: 30 },
              { path: 'ui/popup.html', size: 20 },
              { path: 'docs/README.md', size: 10 }
            ]
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        files: [
          { path: 'background/background.js', size: 25 },
          { path: 'ui/old.html', size: 5 },
          { path: 'icons/icon16.png', size: 3 },
          { path: '.DS_Store', size: 2 }
        ]
      }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    assert.strictEqual(doc.querySelector('#buildInstallPlanBtn').disabled, true);

    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    assert.strictEqual(doc.querySelector('#buildInstallPlanBtn').disabled, false);

    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);

    assert.ok(doc.querySelector('#updaterStepPlan').classList.contains('updater-step--ok'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Install Plan for v1\.0\.2/);
    assert.strictEqual(doc.querySelector('#updaterPlanSummary').hidden, false);
    assert.strictEqual(doc.querySelector('#updaterPlanAddCount').textContent, '2');
    assert.strictEqual(doc.querySelector('#updaterPlanOverwriteCount').textContent, '2');
    assert.strictEqual(doc.querySelector('#updaterPlanRemoveCount').textContent, '2');
    assert.strictEqual(doc.querySelector('#updaterPlanIgnoreCount').textContent, '1');
    assert.match(doc.querySelector('#updaterPlanPreview').textContent, /docs\/README\.md/);
    assert.match(doc.querySelector('#updaterPlanPreview').textContent, /ui\/old\.html/);
    assert.match(doc.querySelector('#updaterResult').textContent, /2 add, 2 overwrite, 2 remove/);
    assert.deepStrictEqual(directory._writes, []);
    assert.deepStrictEqual(directory._removals, []);
  });

  await t.test('updater ignores generated metadata and leftover backup folders during planning', async () => {
    const harness = createSettingsHarness();
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        files: [
          { path: 'background/background.js', content: 'old background' },
          { path: '_metadata/generated_indexed_rulesets/rules.json', content: '{}' },
          { path: '.chroma-update-backup-20260620010101-old/manifest.json', content: '{"version":"1.0.0"}' }
        ]
      }
    );

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const files = await harness.sandbox.ChromaUpdaterUI._test.listInstallFiles(directory);
    assert.deepStrictEqual(Array.from(files).map(file => file.path), [
      'background/background.js',
      'manifest.json'
    ]);
  });

  await t.test('updater cancellation prevents confirmed install writes', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: '{"version":"1.0.2"}' },
      { name: 'background/background.js', content: 'new background' }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const hash = await sha256Hex(zip);
    const harness = createSettingsHarness({
      confirm: () => false,
      fetch: async () => {
        throw new Error('fetch should not run after cancel');
      },
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);

    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, false);
    const writesBefore = directory._writes.length;
    doc.querySelector('#installUpdateBtn').click();
    await settleDomAsyncWork(80);

    assert.strictEqual(directory._readText('background/background.js'), 'old background');
    assert.strictEqual(directory._writes.length, writesBefore);
    assert.match(doc.querySelector('#updaterResult').textContent, /Install canceled/);
  });

  await t.test('updater installs verified package with backup cleanup and refresh prompt', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 },
      { name: 'ui/popup.html', content: '<!doctype html>new', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const hash = await sha256Hex(zip);
    let streamedBytes = 0;
    const harness = createSettingsHarness({
      fetch: async () => createStreamingZipResponse(zip, {
        chunkSize: Math.max(1, Math.floor(zip.byteLength / 3)),
        onRead: bytes => { streamedBytes += bytes; }
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        files: [
          { path: 'background/background.js', content: 'old background' },
          { path: 'stale/old.js', content: 'stale' }
        ]
      }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    assertNextUpdaterAction(doc, 'chooseInstallFolderBtn');
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    assertNextUpdaterAction(doc, 'prepareUpdateBtn', 'updaterStepPackage');
    doc.querySelector('#inspectPackageBtn').click();
    await settleDomAsyncWork(80);
    assertNextUpdaterAction(doc, 'prepareUpdateBtn', 'updaterStepPlan');
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    assertNextUpdaterAction(doc, 'prepareUpdateBtn', 'updaterStepWrite');
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    assertNextUpdaterAction(doc, 'installUpdateBtn');
    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(8);
    assertNextUpdaterAction(doc, 'reloadChromaBtn');

    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--ok'));
    assert.strictEqual(streamedBytes, zip.byteLength);
    assert.strictEqual(directory._readText('background/background.js'), 'new background');
    assert.strictEqual(directory._readText('ui/popup.html'), '<!doctype html>new');
    assert.strictEqual(directory._readText('manifest.json'), zipEntries[0].content);
    assert.strictEqual(directory._exists('stale/old.js'), false);
    const packageWriteOrder = directory._writes
      .map(write => write.path)
      .filter(pathName => ['background/background.js', 'ui/popup.html', 'manifest.json'].includes(pathName));
    assert.deepStrictEqual(packageWriteOrder, ['background/background.js', 'ui/popup.html', 'manifest.json']);
    assert.ok(
      directory._removals.indexOf('stale/old.js') < directory._writes.map(write => write.path).lastIndexOf('manifest.json'),
      'manifest.json should be written after stale files are removed'
    );
    assert.strictEqual([...directory._children.keys()].some(name => name.startsWith('.chroma-update-backup-')), false);
    assert.deepStrictEqual(harness.tabsCreated, []);
    assert.deepStrictEqual(harness.reloadCalls, []);
    assert.strictEqual(doc.querySelector('#updaterReloadOverlay').hidden, false);
    assert.strictEqual(doc.querySelector('#updaterReloadOverlay').getAttribute('aria-hidden'), 'false');
    assert.strictEqual(doc.querySelector('#reloadChromaBtn').hidden, false);
    assert.strictEqual(doc.querySelector('#reloadChromaBtn').disabled, false);
    assert.strictEqual(doc.querySelector('.updater-reload-overlay #reloadChromaBtn'), doc.querySelector('#reloadChromaBtn'));
    assert.strictEqual(doc.querySelector('.updater-result-row #reloadChromaBtn'), null);
    assert.strictEqual(doc.querySelector('#checkLatestReleaseBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#chooseInstallFolderBtn').disabled, true);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Reload Needed/);
    assert.match(doc.querySelector('#updaterResult').textContent, /Update installed/);

    doc.querySelector('#reloadChromaBtn').click();
    assert.strictEqual(harness.reloadCalls.length, 1);
    assert.strictEqual(doc.querySelector('#reloadChromaBtn').disabled, true);
    assert.match(doc.querySelector('#updaterResult').textContent, /Reloading Chroma/);
  });

  await t.test('updater stops before writing when final ZIP hash changes', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: '0'.repeat(64),
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    const writesBeforeInstall = directory._writes.length;

    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(8);

    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--error'));
    assert.strictEqual(directory._readText('background/background.js'), 'old background');
    assert.strictEqual(directory._writes.length, writesBeforeInstall);
    assert.strictEqual([...directory._children.keys()].some(name => name.startsWith('.chroma-update-backup-')), false);
    assert.match(doc.querySelector('#updaterResult').textContent, /hash changed after package inspection/i);
  });

  await t.test('updater stops before reading an oversized final ZIP download', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const hash = await sha256Hex(zip);
    const maxZipBytes = 200 * 1024 * 1024;
    let arrayBufferCalled = false;
    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => {
          arrayBufferCalled = true;
          return exactArrayBuffer(zip);
        },
        headers: { get: () => String(maxZipBytes + 1) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: maxZipBytes + 1,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    const writesBeforeInstall = directory._writes.length;

    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(8);

    assert.strictEqual(arrayBufferCalled, false);
    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--error'));
    assert.strictEqual(directory._readText('background/background.js'), 'old background');
    assert.strictEqual(directory._writes.length, writesBeforeInstall);
    assert.strictEqual([...directory._children.keys()].some(name => name.startsWith('.chroma-update-backup-')), false);
    assert.match(doc.querySelector('#updaterResult').textContent, /exceeds the updater safety limit/i);
  });

  await t.test('updater rejects ZIP64 metadata in the final package before writing', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 }
    ];
    const zip = tamperFirstCentralDirectorySizes(makeZip(zipEntries), {
      compressedSize: 0xffffffff,
      uncompressedSize: 0xffffffff
    });
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const hash = await sha256Hex(zip);
    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    const writesBeforeInstall = directory._writes.length;

    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(8);

    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--error'));
    assert.strictEqual(directory._readText('background/background.js'), 'old background');
    assert.strictEqual(directory._writes.length, writesBeforeInstall);
    assert.strictEqual([...directory._children.keys()].some(name => name.startsWith('.chroma-update-backup-')), false);
    assert.match(doc.querySelector('#updaterResult').textContent, /ZIP64/i);
  });

  await t.test('updater rolls back overwritten and added files after a failed write', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 },
      { name: 'ui/popup.html', content: '<!doctype html>new', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const hash = await sha256Hex(zip);
    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        failWritesFor: ['ui/popup.html'],
        files: [
          { path: 'background/background.js', content: 'old background' },
          { path: 'stale/old.js', content: 'stale' }
        ]
      }
    );
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(8);

    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--error'));
    assert.strictEqual(directory._readText('background/background.js'), 'old background');
    assert.strictEqual(directory._readText('manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' }));
    assert.strictEqual(directory._exists('ui/popup.html'), false);
    assert.strictEqual(directory._readText('stale/old.js'), 'stale');
    assert.strictEqual([...directory._children.keys()].some(name => name.startsWith('.chroma-update-backup-')), false);
    assert.deepStrictEqual(harness.tabsCreated, []);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Install Rolled Back/);
    assert.match(doc.querySelector('#updaterResult').textContent, /rollback was attempted/i);
  });

  await t.test('updater preserves backup directory and reports incomplete rollback when restore fails', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 },
      { name: 'ui/popup.html', content: '<!doctype html>new', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({
      path: entry.name,
      size: Buffer.byteLength(entry.content)
    }));
    const hash = await sha256Hex(zip);
    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        failWritesFor: ['ui/popup.html'],
        files: [
          { path: 'background/background.js', content: 'old background' }
        ]
      }
    );
    const bgDir = await directory.getDirectoryHandle('background');
    const bgFile = await bgDir.getFileHandle('background.js');
    const origCreateWritable = bgFile.createWritable.bind(bgFile);
    let bgWrites = 0;
    bgFile.createWritable = async () => {
      bgWrites += 1;
      if (bgWrites >= 2) throw new Error('restore locked: background/background.js');
      return origCreateWritable();
    };
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(8);

    const backupNames = [...directory._children.keys()].filter(name => name.startsWith('.chroma-update-backup-'));
    assert.strictEqual(backupNames.length, 1);
    assert.strictEqual(directory._readText('background/background.js'), 'new background');
    assert.strictEqual(directory._readText(`${backupNames[0]}/background/background.js`), 'old background');
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Rollback Incomplete/i);
    assert.match(doc.querySelector('#updaterStatusDesc').textContent, new RegExp(backupNames[0]));
    assert.match(doc.querySelector('#updaterResult').textContent, /rollback was incomplete/i);
    assert.match(doc.querySelector('#updaterResult').textContent, new RegExp(backupNames[0]));
  });

  await t.test('updater validates Chroma folder and runs write probe', async () => {
    const harness = createSettingsHarness();
    const directory = createMockInstallDirectory({
      manifest_version: 3,
      name: 'Chroma Ad-Blocker',
      version: '1.0.1'
    });
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);

    assert.ok(doc.querySelector('#updaterStepFolder').classList.contains('updater-step--ok'));
    assert.strictEqual(doc.querySelector('#runFolderProbeBtn').disabled, false);
    assert.match(doc.querySelector('#updaterResult').textContent, /install folder verified/i);

    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);

    assert.ok(doc.querySelector('#updaterStepWrite').classList.contains('updater-step--ok'));
    assert.strictEqual(directory._writes.length, 1);
    assert.deepStrictEqual(directory._removals, ['.chroma-write-probe']);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Updater Ready/);
  });

  await t.test('updater reconnects a remembered folder when Chrome needs permission again', async () => {
    const harness = createSettingsHarness();
    const directory = createMockInstallDirectory({
      manifest_version: 3,
      name: 'Chroma Ad-Blocker',
      version: '1.0.1'
    });
    harness.sandbox.indexedDB = createSavedHandleIndexedDb(directory);
    harness.sandbox.showDirectoryPicker = async () => {
      throw new Error('reconnect should reuse the saved folder handle');
    };

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomTimerWork(6);

    const doc = harness.dom.window.document;
    assert.strictEqual(doc.querySelector('#chooseInstallFolderBtn').textContent, 'Reconnect Chroma Folder');
    assertNextUpdaterAction(doc, 'chooseInstallFolderBtn');
    assert.strictEqual(doc.querySelector('#buildInstallPlanBtn').disabled, true);
    assert.ok(doc.querySelector('#updaterStepFolder').classList.contains('updater-step--pending'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Folder Permission Needed/);
    assert.match(doc.querySelector('#updaterResult').textContent, /Chrome needs folder permission again/);

    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomTimerWork(8);

    assert.strictEqual(doc.querySelector('#chooseInstallFolderBtn').textContent, 'Change Chroma Folder');
    assertNextUpdaterAction(doc, 'prepareUpdateBtn');
    assert.strictEqual(doc.querySelector('#buildInstallPlanBtn').disabled, false);
    assert.strictEqual(doc.querySelector('#runFolderProbeBtn').disabled, false);
    assert.ok(doc.querySelector('#updaterStepFolder').classList.contains('updater-step--ok'));
    assert.match(doc.querySelector('#updaterResult').textContent, /install folder verified/i);
  });

  await t.test('updater reports folder permission separately from invalid folders', async () => {
    const harness = createSettingsHarness();
    const result = await harness.sandbox.ChromaUpdaterUI._test.verifyInstallDirectory(
      {
        getFileHandle: async () => {
          const error = new Error('permission denied');
          error.name = 'NotAllowedError';
          throw error;
        }
      },
      { name: 'Chroma Ad-Blocker', version: '1.0.1' }
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.permissionNeeded, true);
    assert.match(result.reason, /Reconnect Chroma Folder/);
  });

  await t.test('updater rejects a different Chroma install version', () => {
    const harness = createSettingsHarness();
    const result = harness.sandbox.ChromaUpdaterUI._test.validateInstallManifest(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '2.0.0' },
      { name: 'Chroma Ad-Blocker', version: '1.0.1' }
    );

    assert.strictEqual(result.ok, false);
    assert.match(result.reason, /running copy is v1\.0\.1/);
  });

  await t.test('updater reload action falls back to chrome extensions page', async () => {
    const harness = createSettingsHarness();
    delete harness.sandbox.chrome.runtime.reload;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const result = harness.sandbox.ChromaUpdaterUI._test.reloadChroma();
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.method, 'chrome://extensions');
    assert.deepStrictEqual(harness.reloadCalls, []);
    assert.strictEqual(harness.tabsCreated.length, 1);
    assert.strictEqual(harness.tabsCreated[0].url, 'chrome://extensions/');
  });

  await t.test('updater handles case-only renames, file-to-dir swaps, and empty directory pruning safely', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'docs/tos.md', content: 'new terms', method: 0 },
      { name: 'swap/entry.js', content: 'now inside dir', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({ path: entry.name, size: Buffer.byteLength(entry.content) }));
    const hash = await sha256Hex(zip);

    // Case-insensitive directory mock simulating Windows/macOS filesystems
    function createCaseInsensitiveDir(initialFiles) {
      const root = { kind: 'directory', children: new Map() };
      const keyOf = name => name.toLowerCase();
      for (const [rel, text] of Object.entries(initialFiles)) {
        const parts = rel.split('/');
        let dir = root;
        for (const p of parts.slice(0, -1)) {
          const k = keyOf(p);
          if (!dir.children.has(k)) dir.children.set(k, { name: p, node: { kind: 'directory', children: new Map() } });
          dir = dir.children.get(k).node;
        }
        const leaf = parts[parts.length - 1];
        dir.children.set(keyOf(leaf), { name: leaf, node: { kind: 'file', data: new TextEncoder().encode(text) } });
      }
      function wrapDir(node) {
        return {
          kind: 'directory',
          queryPermission: async () => 'granted',
          requestPermission: async () => 'granted',
          entries: async function* () {
            for (const { name, node: child } of node.children.values()) {
              yield [name, child.kind === 'directory' ? wrapDir(child) : wrapFile(child)];
            }
          },
          getDirectoryHandle: async (name, { create = false } = {}) => {
            const existing = node.children.get(keyOf(name));
            if (existing) {
              if (existing.node.kind !== 'directory') {
                const err = new Error(`${name} is a file`);
                err.name = 'TypeMismatchError';
                throw err;
              }
              return wrapDir(existing.node);
            }
            if (!create) { const e = new Error(name); e.name = 'NotFoundError'; throw e; }
            const dir = { kind: 'directory', children: new Map() };
            node.children.set(keyOf(name), { name, node: dir });
            return wrapDir(dir);
          },
          getFileHandle: async (name, { create = false } = {}) => {
            const existing = node.children.get(keyOf(name));
            if (existing) {
              if (existing.node.kind !== 'file') {
                const err = new Error(`${name} is a directory`);
                err.name = 'TypeMismatchError';
                throw err;
              }
              return wrapFile(existing.node);
            }
            if (!create) { const e = new Error(name); e.name = 'NotFoundError'; throw e; }
            const file = { kind: 'file', data: new Uint8Array(0) };
            node.children.set(keyOf(name), { name, node: file });
            return wrapFile(file);
          },
          removeEntry: async (name, { recursive = false } = {}) => {
            const existing = node.children.get(keyOf(name));
            if (!existing) { const e = new Error(name); e.name = 'NotFoundError'; throw e; }
            if (existing.node.kind === 'directory' && existing.node.children.size > 0 && !recursive) {
              const e = new Error(`not empty: ${name}`);
              e.name = 'InvalidModificationError';
              throw e;
            }
            node.children.delete(keyOf(name));
          }
        };
      }
      function wrapFile(fileNode) {
        return {
          kind: 'file',
          getFile: async () => ({
            size: fileNode.data.byteLength,
            text: async () => new TextDecoder().decode(fileNode.data),
            arrayBuffer: async () => fileNode.data.buffer.slice(fileNode.data.byteOffset, fileNode.data.byteOffset + fileNode.data.byteLength)
          }),
          createWritable: async () => {
            let pending = null;
            return {
              write: async data => { pending = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data); },
              close: async () => { if (pending !== null) fileNode.data = pending; },
              abort: async () => { pending = null; }
            };
          }
        };
      }
      function listAll(node = root, prefix = '') {
        const files = [];
        const dirs = [];
        for (const { name, node: child } of node.children.values()) {
          const full = prefix ? `${prefix}/${name}` : name;
          if (child.kind === 'directory') {
            dirs.push(full);
            const sub = listAll(child, full);
            files.push(...sub.files);
            dirs.push(...sub.dirs);
          } else {
            files.push(full);
          }
        }
        return { files, dirs };
      }
      return { handle: wrapDir(root), listAll };
    }

    const fsMock = createCaseInsensitiveDir({
      'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' }),
      'docs/ToS.md': 'old terms',
      'swap': 'old file that becomes a directory',
      'stale/legacy.js': 'to be removed',
      'keepdir/old.js': 'to be removed',
      'keepdir/.DS_Store': 'ignored os file'
    });

    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    harness.sandbox.showDirectoryPicker = async () => fsMock.handle;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(10);

    const tree = fsMock.listAll();
    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--ok'));
    assert.ok(tree.files.includes('docs/tos.md'), 'case-renamed file must survive install');
    assert.ok(tree.files.includes('swap/entry.js'), 'file-to-directory swap must succeed');
    assert.strictEqual(tree.dirs.includes('stale'), false, 'empty removed directory must be pruned');
    assert.ok(tree.dirs.includes('keepdir') && tree.files.includes('keepdir/.DS_Store'), 'directory with ignored file must not be pruned');
  });

  await t.test('updater aborts writable stream on probe error and restores manifest.json last on rollback', async () => {
    const harness = createSettingsHarness();
    let probeAborted = false;
    const failingProbeDir = {
      queryPermission: async () => 'granted',
      getFileHandle: async () => ({
        createWritable: async () => ({
          write: async () => { throw new Error('disk full'); },
          close: async () => {},
          abort: async () => { probeAborted = true; }
        })
      }),
      removeEntry: async () => {}
    };

    const probeResult = await harness.sandbox.ChromaUpdaterUI._test.runWriteProbe(failingProbeDir);
    assert.strictEqual(probeResult.ok, false);
    assert.strictEqual(probeAborted, true);

    // Verify rollback restores manifest.json last and incomplete rollback disarms installUpdateBtn
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 },
      { name: 'ui/popup.html', content: 'new popup', method: 0 },
      { name: 'ui/settings.html', content: 'new settings', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({ path: entry.name, size: Buffer.byteLength(entry.content) }));
    const hash = await sha256Hex(zip);
    const harness2 = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        failWritesFor: ['ui/settings.html'],
        files: [
          { path: 'background/background.js', content: 'old background' },
          { path: 'ui/popup.html', content: 'old popup' },
          { path: 'ui/settings.html', content: 'old settings' }
        ]
      }
    );
    harness2.sandbox.showDirectoryPicker = async () => directory;
    await harness2.sandbox.ChromaApp.initSharedUI();
    harness2.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness2.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    const writesBefore = directory._writes.length;
    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(10);

    const rootRestoreWrites = directory._writes
      .slice(writesBefore)
      .map(w => w.path)
      .filter(p => !p.startsWith('.chroma-update-backup-'));
    // After background/background.js & ui/popup.html fail on ui/settings.html, rollback restores manifest.json last
    assert.strictEqual(rootRestoreWrites[rootRestoreWrites.length - 1], 'manifest.json');
  });

  await t.test('updater disarms install button on incomplete rollback and stale release re-check', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 },
      { name: 'ui/popup.html', content: 'new popup', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({ path: entry.name, size: Buffer.byteLength(entry.content) }));
    const hash = await sha256Hex(zip);
    let releaseCheckResponse = { updateAvailable: false, assetStatus: 'unavailable' };

    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    const origNotify = harness.sandbox.notifyBackground;
    harness.sandbox.notifyBackground = msg => {
      if (msg.type === 'UPDATE_CHECK' && msg.options?.force === true) {
        harness.messages.push(msg);
        return Promise.resolve(releaseCheckResponse);
      }
      return origNotify(msg);
    };

    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      {
        failWritesFor: ['ui/popup.html'],
        files: [{ path: 'background/background.js', content: 'old background' }]
      }
    );
    const bgDir = await directory.getDirectoryHandle('background');
    const bgFile = await bgDir.getFileHandle('background.js');
    const origCreateWritable = bgFile.createWritable.bind(bgFile);
    let bgWrites = 0;
    bgFile.createWritable = async () => {
      bgWrites += 1;
      if (bgWrites >= 2) throw new Error('restore locked');
      return origCreateWritable();
    };
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, false);

    // 1) Failed Check Latest Release disarms install button
    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(60);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#updaterPlanSummary').hidden, true);

    // Re-arm and check newer version v1.0.3 disarms stale v1.0.2 install button
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, false);

    releaseCheckResponse = {
      updateAvailable: true,
      latestVersion: '1.0.3',
      release: { version: '1.0.3', tagName: 'v1.0.3' },
      assetStatus: 'found',
      asset: {
        name: 'chroma-ad-blocker-v1.0.3.zip',
        downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.3/chroma-ad-blocker-v1.0.3.zip',
        size: 100
      },
      updateManifestStatus: 'found',
      updateManifestAsset: {
        name: 'updates.json',
        downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.3/updates.json',
        size: 50
      }
    };
    doc.querySelector('#checkLatestReleaseBtn').click();
    await settleDomAsyncWork(60);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, true);

    // Re-arm and trigger incomplete rollback -> must disarm install button
    doc.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(80);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, false);
    doc.querySelector('#installUpdateBtn').click();
    await settleDomTimerWork(10);
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Rollback Incomplete/i);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#updaterPlanSummary').hidden, true);
  });

  await t.test('updater allows choosing a different folder when reconnect permission is denied and clears invalid saved handles', async () => {
    const oldDir = createMockInstallDirectory({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' });
    oldDir.requestPermission = async () => 'denied';
    const newDir = createMockInstallDirectory({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' });
    let pickerCalls = 0;

    const harness = createSettingsHarness();
    const idb = createSavedHandleIndexedDb(oldDir);
    harness.sandbox.indexedDB = idb;
    harness.sandbox.showDirectoryPicker = async () => {
      pickerCalls += 1;
      return newDir;
    };

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomTimerWork(6);

    const doc = harness.dom.window.document;
    const diffBtn = doc.querySelector('#chooseDifferentFolderBtn');
    assert.strictEqual(diffBtn.hidden, false);
    assert.strictEqual(diffBtn.disabled, false);

    // Deny reconnect -> Choose Different Folder remains available
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomTimerWork(6);
    assert.strictEqual(pickerCalls, 0);
    assert.strictEqual(diffBtn.hidden, false);

    // Click Choose Different Folder -> opens picker directly and verifies new folder
    diffBtn.click();
    await settleDomTimerWork(6);
    assert.strictEqual(pickerCalls, 1);
    assert.strictEqual(diffBtn.hidden, true);
    assert.ok(doc.querySelector('#updaterStepFolder').classList.contains('updater-step--ok'));
    assert.strictEqual(idb._getStoredHandle(), newDir);

    // Invalid remembered handle during restore is cleared from IndexedDB without breaking Current mode
    const invalidDir = createMockInstallDirectory({ manifest_version: 3, name: 'Other Extension', version: '1.0.1' });
    invalidDir.queryPermission = async () => 'granted';
    const harness2 = createSettingsHarness({
      responses: { UPDATE_CHECK: { updateAvailable: false } }
    });
    const idb2 = createSavedHandleIndexedDb(invalidDir);
    harness2.sandbox.indexedDB = idb2;
    harness2.sandbox.showDirectoryPicker = async () => newDir;

    await harness2.sandbox.ChromaApp.initSharedUI();
    harness2.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomTimerWork(8);

    const doc2 = harness2.dom.window.document;
    assert.strictEqual(idb2._getDeleteCalls(), 1);
    assert.strictEqual(idb2._getStoredHandle(), null);
    assert.ok(doc2.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assert.match(doc2.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);
  });

  await t.test('updater prevents init race and late passive check clobbering, and polishes release/probe/plan error states', async () => {
    // 1) Passive UPDATE_CHECK resolved before restoreSavedInstallFolder (permissionNeeded) keeps Chroma Is Current
    const permDir = createMockInstallDirectory({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' });
    const harness = createSettingsHarness({
      responses: { UPDATE_CHECK: { updateAvailable: false } }
    });
    harness.sandbox.indexedDB = createSavedHandleIndexedDb(permDir);
    harness.sandbox.showDirectoryPicker = async () => permDir;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomTimerWork(8);

    const doc = harness.dom.window.document;
    assert.ok(doc.querySelector('#updaterPanel').classList.contains('updater-panel--current'));
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Chroma Is Current/);
    assert.strictEqual(doc.querySelector('#chooseDifferentFolderBtn').hidden, false);

    // 2) Late passive { updateAvailable: false } cannot clobber a completed forced inspectLatestPackage
    const harness2 = createSettingsHarness({
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: { name: 'chroma-ad-blocker-v1.0.2.zip' },
          package: { version: '1.0.2', entryCount: 5, downloadBytes: 1024, sha256: 'a'.repeat(64), verifiedBy: 'signed-updates.json', files: [{ path: 'manifest.json', size: 10 }] }
        }
      }
    });
    await harness2.sandbox.ChromaApp.initSharedUI();
    harness2.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc2 = harness2.dom.window.document;
    doc2.querySelector('#inspectPackageBtn').click();
    await settleDomAsyncWork(60);
    assert.match(doc2.querySelector('#updaterStatusTitle').textContent, /Package v1\.0\.2 Verified/);

    harness2.dom.window.dispatchEvent(new harness2.dom.window.CustomEvent('chroma:update-check-result', {
      detail: { updateAvailable: false, assetStatus: 'none' }
    }));
    await settleDomAsyncWork(20);
    assert.match(doc2.querySelector('#updaterStatusTitle').textContent, /Package v1\.0\.2 Verified/);
    assert.strictEqual(doc2.querySelector('#updaterPanel').classList.contains('updater-panel--current'), false);

    // 3) missing_update_manifest sets updaterStepRelease to error; failed write probe updates status title/desc; NotAllowedError in plan transitions to permissionNeeded
    const harness3 = createSettingsHarness({
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: false,
          updateAvailable: true,
          latestVersion: '1.0.2',
          code: 'missing_update_manifest',
          reason: 'Latest release is missing updates.json'
        }
      }
    });
    const probeFailDir = createMockInstallDirectory({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' });
    probeFailDir.requestPermission = async () => 'denied';
    harness3.sandbox.showDirectoryPicker = async () => probeFailDir;

    await harness3.sandbox.ChromaApp.initSharedUI();
    harness3.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc3 = harness3.dom.window.document;
    doc3.querySelector('#inspectPackageBtn').click();
    await settleDomAsyncWork(60);
    assert.ok(doc3.querySelector('#updaterStepRelease').classList.contains('updater-step--error'));

    doc3.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(60);
    doc3.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(60);
    assert.ok(doc3.querySelector('#updaterStepWrite').classList.contains('updater-step--error'));
    assert.match(doc3.querySelector('#updaterStatusTitle').textContent, /Write Probe Failed/);

    // NotAllowedError during buildSelectedInstallPlan transitions to permissionNeeded
    harness3.sandbox.notifyBackground = async () => ({
      ok: true,
      updateAvailable: true,
      latestVersion: '1.0.2',
      package: { version: '1.0.2', entryCount: 1, downloadBytes: 100, files: [{ path: 'manifest.json', size: 10 }] }
    });
    probeFailDir.entries = async function* () {
      const err = new Error('revoked');
      err.name = 'NotAllowedError';
      throw err;
    };
    doc3.querySelector('#buildInstallPlanBtn').click();
    await settleDomAsyncWork(60);
    assert.strictEqual(doc3.querySelector('#chooseInstallFolderBtn').textContent, 'Reconnect Chroma Folder');
    assert.strictEqual(doc3.querySelector('#chooseDifferentFolderBtn').hidden, false);
    assert.match(doc3.querySelector('#updaterStatusTitle').textContent, /Folder Permission Needed/);
  });

  await t.test('updater runs bounded parallel writes, deduplicates directory creation, and drains in-flight writes before rollback', async () => {
    const ruleEntries = Array.from({ length: 12 }, (_, idx) => ({
      name: `rules/rule_${String(idx).padStart(2, '0')}.json`,
      content: `[{"id":${idx}}]`,
      method: 0
    }));
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      ...ruleEntries
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(entry => ({ path: entry.name, size: Buffer.byteLength(entry.content) }));
    const hash = await sha256Hex(zip);

    // Part 1: Verify bounded concurrency (2..6 in-flight), deduplicated getDirectoryHandle, and manifest.json written last
    let inFlight = 0;
    let maxInFlight = 0;
    let manifestInFlightCount = -1;
    let rulesDirCreateCalls = 0;
    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: ruleEntries.map(e => ({ path: e.name, content: '[]' })) }
    );
    const origGetDir = directory.getDirectoryHandle.bind(directory);
    directory.getDirectoryHandle = async (name, options = {}) => {
      if (name === 'rules' && options.create) rulesDirCreateCalls += 1;
      const dir = await origGetDir(name, options);
      if (name === 'rules' && !dir._wrappedForConcurrency) {
        dir._wrappedForConcurrency = true;
        const origGetFile = dir.getFileHandle.bind(dir);
        dir.getFileHandle = async (fileName, fileOpts) => {
          const fh = await origGetFile(fileName, fileOpts);
          if (!fh._wrappedForConcurrency) {
            fh._wrappedForConcurrency = true;
            const origCW = fh.createWritable.bind(fh);
            fh.createWritable = async () => {
              const w = await origCW();
              const origWrite = w.write.bind(w);
              w.write = async val => {
                inFlight += 1;
                if (inFlight > maxInFlight) maxInFlight = inFlight;
                await new Promise(r => setTimeout(r, 8));
                try {
                  return await origWrite(val);
                } finally {
                  inFlight -= 1;
                }
              };
              return w;
            };
          }
          return fh;
        };
      }
      return dir;
    };
    const manifestFh = await directory.getFileHandle('manifest.json');
    const origManifestCW = manifestFh.createWritable.bind(manifestFh);
    manifestFh.createWritable = async () => {
      manifestInFlightCount = inFlight;
      return origManifestCW();
    };

    const harness = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(zip),
        headers: { get: () => String(zip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    harness.sandbox.showDirectoryPicker = async () => directory;
    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(80);
    const plan1 = await harness.sandbox.ChromaUpdaterUI._test.buildSelectedInstallPlan();
    assert.strictEqual(plan1.ok, true, plan1.reason);
    doc.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(80);
    const installResult1 = await harness.sandbox.ChromaUpdaterUI._test.installSelectedUpdate();
    assert.strictEqual(installResult1.ok, true, installResult1.reason);

    assert.ok(doc.querySelector('#updaterStepInstall').classList.contains('updater-step--ok'));
    assert.ok(maxInFlight >= 2 && maxInFlight <= 6, `expected bounded concurrency in [2..6], got ${maxInFlight}`);
    assert.strictEqual(rulesDirCreateCalls, 1, `expected rules/ directory to be created/resolved once during install writes, got ${rulesDirCreateCalls}`);
    assert.strictEqual(manifestInFlightCount, 0, 'manifest.json must wait until all parallel writes finish');

    // Part 2: When one parallel write fails, rollback must wait for all in-flight sibling writes to settle first
    let siblingInFlight = 0;
    let inFlightWhenRollbackStarted = -1;
    const rollbackDir = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: ruleEntries.slice(0, 4).map(e => ({ path: e.name, content: 'old' })) }
    );
    const rbZipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      ...ruleEntries.slice(0, 4)
    ];
    const rbZip = makeZip(rbZipEntries);
    const rbFiles = rbZipEntries.map(e => ({ path: e.name, size: Buffer.byteLength(e.content) }));
    const rbHash = await sha256Hex(rbZip);

    const rulesDir = await rollbackDir.getDirectoryHandle('rules');
    let rule00Writes = 0;
    const rule00Fh = await rulesDir.getFileHandle('rule_00.json');
    const origR00CW = rule00Fh.createWritable.bind(rule00Fh);
    rule00Fh.createWritable = async () => {
      rule00Writes += 1;
      const w = await origR00CW();
      if (rule00Writes === 1) {
        const origW = w.write.bind(w);
        w.write = async val => {
          siblingInFlight += 1;
          await new Promise(r => setTimeout(r, 25));
          try {
            return await origW(val);
          } finally {
            siblingInFlight -= 1;
          }
        };
      } else if (rule00Writes === 2 && inFlightWhenRollbackStarted === -1) {
        inFlightWhenRollbackStarted = siblingInFlight;
      }
      return w;
    };
    const rule01Fh = await rulesDir.getFileHandle('rule_01.json');
    const origR01CW = rule01Fh.createWritable.bind(rule01Fh);
    let rule01Writes = 0;
    rule01Fh.createWritable = async () => {
      rule01Writes += 1;
      const w = await origR01CW();
      if (rule01Writes === 1) {
        w.write = async () => {
          await new Promise(r => setTimeout(r, 5));
          throw new Error('simulated mid-batch failure');
        };
      }
      return w;
    };

    const harness2 = createSettingsHarness({
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => exactArrayBuffer(rbZip),
        headers: { get: () => String(rbZip.byteLength) },
        url
      }),
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: rbFiles.length,
            downloadBytes: rbZip.byteLength,
            sha256: rbHash,
            verifiedBy: 'signed-updates.json',
            files: rbFiles
          }
        }
      }
    });
    harness2.sandbox.showDirectoryPicker = async () => rollbackDir;
    await harness2.sandbox.ChromaApp.initSharedUI();
    harness2.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc2 = harness2.dom.window.document;
    doc2.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(80);
    const plan2 = await harness2.sandbox.ChromaUpdaterUI._test.buildSelectedInstallPlan();
    assert.strictEqual(plan2.ok, true, plan2.reason);
    doc2.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(80);
    const installResult2 = await harness2.sandbox.ChromaUpdaterUI._test.installSelectedUpdate();
    assert.strictEqual(installResult2.ok, false);

    assert.strictEqual(inFlightWhenRollbackStarted, 0, 'rollback must wait until all in-flight parallel writes finish');
    assert.strictEqual(rollbackDir._readText('rules/rule_00.json'), 'old');
    assert.strictEqual(rollbackDir._readText('rules/rule_01.json'), 'old');
    assert.match(doc2.querySelector('#updaterStatusTitle').textContent, /Install Rolled Back/);
  });

  await t.test('updater installs from staged IndexedDB package without a second fetch and falls back cleanly on cache mismatch', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'cached background', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(e => ({ path: e.name, size: Buffer.byteLength(e.content) }));
    const hash = await sha256Hex(zip);

    function createMultiDbIndexedDb(initialDbs = {}) {
      const dbs = new Map();
      for (const [dbName, entries] of Object.entries(initialDbs)) {
        dbs.set(dbName, new Map(Object.entries(entries)));
      }
      return {
        _dbs: dbs,
        open: dbName => {
          if (!dbs.has(dbName)) dbs.set(dbName, new Map());
          const storeMap = dbs.get(dbName);
          const req = {};
          const db = {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => {},
            close: () => {},
            transaction: (_storeName, mode) => {
              const tx = {
                objectStore: () => ({
                  get: key => {
                    const getReq = {};
                    queueMicrotask(() => {
                      getReq.result = storeMap.get(key);
                      getReq.onsuccess?.();
                      if (mode === 'readonly') tx.oncomplete?.();
                    });
                    return getReq;
                  },
                  put: (value, key) => {
                    storeMap.set(key, value);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  delete: key => {
                    storeMap.delete(key);
                    queueMicrotask(() => tx.oncomplete?.());
                  }
                }),
                oncomplete: null,
                onerror: null,
                onabort: null
              };
              return tx;
            }
          };
          queueMicrotask(() => {
            req.result = db;
            req.onsuccess?.();
          });
          return req;
        }
      };
    }

    // Part 1: Staged package matches -> 0 network fetches and cache cleared after success
    let fetchCalls = 0;
    const idb1 = createMultiDbIndexedDb({
      'chroma-updater-cache': {
        stagedZip: {
          kind: 'chroma-staged-update-package',
          version: '1.0.2',
          sha256: hash,
          downloadBytes: zip.byteLength,
          bytes: exactArrayBuffer(zip)
        }
      }
    });
    const dir1 = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    const harness1 = createSettingsHarness({
      fetch: async () => {
        fetchCalls += 1;
        throw new Error('should not fetch when staged ZIP matches');
      },
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    harness1.sandbox.indexedDB = idb1;
    harness1.sandbox.showDirectoryPicker = async () => dir1;

    await harness1.sandbox.ChromaApp.initSharedUI();
    harness1.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc1 = harness1.dom.window.document;
    doc1.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(80);
    const plan1 = await harness1.sandbox.ChromaUpdaterUI._test.buildSelectedInstallPlan();
    assert.strictEqual(plan1.ok, true);
    doc1.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(80);
    const res1 = await harness1.sandbox.ChromaUpdaterUI._test.installSelectedUpdate();
    assert.strictEqual(res1.ok, true, res1.reason);
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(dir1._readText('background/background.js'), 'cached background');
    assert.strictEqual(idb1._dbs.get('chroma-updater-cache')?.has('stagedZip'), false, 'staged ZIP should be cleared after successful install');

    // Part 2: Corrupted staged ZIP -> detects mismatch, clears bad entry, falls back to fetch
    const corrupted = Buffer.from(zip);
    corrupted[corrupted.length - 1] ^= 0xff;
    let fallbackFetches = 0;
    const idb2 = createMultiDbIndexedDb({
      'chroma-updater-cache': {
        stagedZip: {
          kind: 'chroma-staged-update-package',
          version: '1.0.2',
          sha256: hash,
          downloadBytes: corrupted.byteLength,
          bytes: exactArrayBuffer(corrupted)
        }
      }
    });
    const dir2 = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    const harness2 = createSettingsHarness({
      fetch: async url => {
        fallbackFetches += 1;
        return {
          ok: true,
          arrayBuffer: async () => exactArrayBuffer(zip),
          headers: { get: () => String(zip.byteLength) },
          url
        };
      },
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    harness2.sandbox.indexedDB = idb2;
    harness2.sandbox.showDirectoryPicker = async () => dir2;

    await harness2.sandbox.ChromaApp.initSharedUI();
    harness2.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc2 = harness2.dom.window.document;
    doc2.querySelector('#chooseInstallFolderBtn').click();
    await settleDomAsyncWork(80);
    const plan2 = await harness2.sandbox.ChromaUpdaterUI._test.buildSelectedInstallPlan();
    assert.strictEqual(plan2.ok, true);
    doc2.querySelector('#runFolderProbeBtn').click();
    await settleDomAsyncWork(80);
    const res2 = await harness2.sandbox.ChromaUpdaterUI._test.installSelectedUpdate();
    assert.strictEqual(res2.ok, true, res2.reason);
    assert.strictEqual(fallbackFetches, 1);
    assert.strictEqual(dir2._readText('background/background.js'), 'cached background');
  });

  await t.test('updater one-click Prepare Update runs folder pick/reconnect, inspect, plan, and write probe in one step', async () => {
    const zipEntries = [
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.2' }), method: 0 },
      { name: 'background/background.js', content: 'new background', method: 0 }
    ];
    const zip = makeZip(zipEntries);
    const packageFiles = zipEntries.map(e => ({ path: e.name, size: Buffer.byteLength(e.content) }));
    const hash = await sha256Hex(zip);

    const directory = createMockInstallDirectory(
      { manifest_version: 3, name: 'Chroma Ad-Blocker', version: '1.0.1' },
      { files: [{ path: 'background/background.js', content: 'old background' }] }
    );
    const harness = createSettingsHarness({
      responses: {
        UPDATE_PACKAGE_INSPECT: {
          ok: true,
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
          },
          package: {
            version: '1.0.2',
            entryCount: packageFiles.length,
            downloadBytes: zip.byteLength,
            sha256: hash,
            verifiedBy: 'signed-updates.json',
            files: packageFiles
          }
        }
      }
    });
    harness.sandbox.showDirectoryPicker = async () => directory;

    await harness.sandbox.ChromaApp.initSharedUI();
    harness.sandbox.ChromaUpdaterUI.initUpdaterPanel();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    assert.strictEqual(doc.querySelector('#prepareUpdateBtn').disabled, false);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, true);
    assert.strictEqual(doc.querySelector('#updaterAdvancedSteps').open, false);

    // One call to prepareSelectedUpdate picks folder, verifies package, builds plan, and runs write probe
    const prep = await harness.sandbox.ChromaUpdaterUI._test.prepareSelectedUpdate();
    assert.strictEqual(prep.ok, true, prep.reason);
    assert.ok(doc.querySelector('#updaterStepFolder').classList.contains('updater-step--ok'));
    assert.ok(doc.querySelector('#updaterStepRelease').classList.contains('updater-step--ok'));
    assert.ok(doc.querySelector('#updaterStepPackage').classList.contains('updater-step--ok'));
    assert.ok(doc.querySelector('#updaterStepPlan').classList.contains('updater-step--ok'));
    assert.ok(doc.querySelector('#updaterStepWrite').classList.contains('updater-step--ok'));
    assert.strictEqual(doc.querySelector('#updaterPlanSummary').hidden, false);
    assert.strictEqual(doc.querySelector('#installUpdateBtn').disabled, false);
    assertNextUpdaterAction(doc, 'installUpdateBtn');
    assert.match(doc.querySelector('#updaterStatusTitle').textContent, /Ready to Install v1\.0\.2/);
  });

  await t.test('proxy credential UI never hydrates password fields from stored config', () => {
    assert.match(proxyUiJs, /appendInput\(inputGroup, 'password', 'chroma-input proxy-pass', '', pc\.hasCredentials \? 'Password saved' : '', 'Password \(optional\)'\)/);
    assert.doesNotMatch(proxyUiJs, /value="\$\{[^}]*password/i);
    assert.match(proxyUiJs, /delete pc\.username;/);
    assert.match(proxyUiJs, /delete pc\.password;/);
    assert.match(proxyUiJs, /delete pc\.authIv;/);
    assert.match(proxyUiJs, /delete pc\.authCipher;/);
  });

  await t.test('proxy config values render as DOM text and input values, never HTML', async () => {
    const maliciousName = '"><img src=x onerror=alert(1)>';
    const maliciousHost = 'proxy.example"><svg onload=alert(2)>';
    const maliciousPort = '8080"><iframe src=javascript:alert(3)>';
    const maliciousDomain = 'video.example"><img src=x onerror=alert(4)>';
    const harness = createSettingsHarness({
      responses: {
        PROXY_CONFIG_GET: [{
          id: 1,
          name: maliciousName,
          host: maliciousHost,
          port: maliciousPort,
          type: 'PROXY',
          accepted: true,
          enabled: true,
          domains: [{ host: maliciousDomain, enabled: true }],
          hasCredentials: true
        }]
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const container = harness.dom.window.document.querySelector('#proxyRouterContainer');
    const card = container.querySelector('.proxy-card');
    assert.strictEqual(container.querySelectorAll('img, svg, iframe').length, 0);
    assert.strictEqual(card.querySelector('.proxy-name').value, maliciousName);
    assert.strictEqual(card.querySelector('.proxy-host').value, maliciousHost);
    assert.strictEqual(card.querySelector('.proxy-port').value, maliciousPort);
    assert.strictEqual(card.querySelector('.proxy-title').textContent, `Active: ${maliciousName}`);
    assert.strictEqual(card.querySelector('.proxy-endpoint').textContent, `${maliciousHost}:${maliciousPort}`);
    assert.strictEqual(card.querySelector('.proxy-domain-name').textContent, maliciousDomain);
  });

  await t.test('user scriptlet resource values render as DOM text and textarea values, never HTML', async () => {
    const maliciousName = '"><img src=x onerror=alert(1)>';
    const maliciousUrl = 'https://cdn.example.com/resources.js?x="><iframe src=javascript:alert(2)>';
    const maliciousError = 'Failed at https://evil.example/<img src=x onerror=alert(3)>';
    const maliciousRuleText = 'example.com##+js(custom-scriptlet, "><img src=x onerror=alert(4)>)';
    const harness = createSettingsHarness({
      responses: {
        USER_SCRIPTLETS_GET: {
          sources: [{
            id: 'usr_test',
            name: maliciousName,
            url: maliciousUrl,
            lastUpdated: 0,
            lastError: maliciousError,
            resourceCount: 1,
            resourceNames: ['custom-scriptlet.js"><img src=x onerror=alert(5)>']
          }],
          ruleText: maliciousRuleText,
          parsedRuleCount: 1,
          availableResourceNames: ['custom-scriptlet.js']
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const list = harness.dom.window.document.querySelector('#userScriptletSourceList');
    assert.strictEqual(list.querySelectorAll('img, iframe').length, 0);
    assert.strictEqual(list.querySelector('.name').textContent, maliciousName);
    assert.strictEqual(list.querySelector('.user-scriptlet-source-url').textContent, maliciousUrl);
    assert.strictEqual(list.querySelector('.subscription-error').textContent, `Error: ${maliciousError}`);
    assert.strictEqual(harness.dom.window.document.querySelector('#userScriptletAvailableResourceList .user-scriptlet-chip__name').textContent, 'custom-scriptlet.js');
    assert.strictEqual(harness.dom.window.document.querySelector('#userScriptletAvailableResourceList .user-scriptlet-chip__status').textContent, 'Linked');
    assert.strictEqual(harness.dom.window.document.querySelector('#userScriptletRulesText').value, maliciousRuleText);
    assert.strictEqual(harness.dom.window.document.querySelector('#userScriptletRulesText').readOnly, false);
    assert.strictEqual(harness.dom.window.document.querySelector('#saveUserScriptletRulesBtn').disabled, false);
  });

  await t.test('user scriptlet resources show linked and missing rule state', async () => {
    const harness = createSettingsHarness({
      responses: {
        USER_SCRIPTLETS_GET: {
          sources: [{
            id: 'usr_vaft',
            name: 'VAFT',
            url: 'https://cdn.example.com/vaft.js',
            lastUpdated: Date.now(),
            lastError: null,
            resourceCount: 2,
            resourceNames: ['twitch-videoad.js', 'unused-helper.js']
          }],
          ruleText: [
            'twitch.tv##+js(twitch-videoad)',
            'example.com##+js(missing-helper)'
          ].join('\n'),
          parsedRuleCount: 2,
          availableResourceNames: ['twitch-videoad.js', 'unused-helper.js']
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const chips = Array.from(doc.querySelectorAll('#userScriptletAvailableResourceList .user-scriptlet-chip'));

    assert.ok(chips[0].classList.contains('user-scriptlet-chip--linked'));
    assert.strictEqual(chips[0].querySelector('.user-scriptlet-chip__name').textContent, 'twitch-videoad.js');
    assert.strictEqual(chips[0].querySelector('.user-scriptlet-chip__status').textContent, 'Linked');
    assert.strictEqual(chips[1].querySelector('.user-scriptlet-chip__name').textContent, 'unused-helper.js');
    assert.strictEqual(chips[1].querySelector('.user-scriptlet-chip__status').textContent, 'Unused');
    assert.ok(chips[2].classList.contains('user-scriptlet-chip--missing'));
    assert.strictEqual(chips[2].querySelector('.user-scriptlet-chip__name').textContent, 'missing-helper');
    assert.strictEqual(chips[2].querySelector('.user-scriptlet-chip__status').textContent, 'Missing');
    assert.strictEqual(doc.querySelector('#userScriptletRulesStatus').textContent, '2 saved rule(s) \u00b7 1 linked resource(s) \u00b7 1 missing resource(s).');
    assert.ok(doc.querySelector('#userScriptletRulesStatus').classList.contains('form-error'));
  });

  await t.test('domainless ##+js(...) rules count as linked and missing resources in UI', async () => {
    const harness = createSettingsHarness({
      responses: {
        USER_SCRIPTLETS_GET: {
          sources: [{
            id: 'usr_global',
            name: 'Global',
            url: 'https://cdn.example.com/global.js',
            lastUpdated: Date.now(),
            lastError: null,
            resourceCount: 1,
            resourceNames: ['global-helper.js']
          }],
          ruleText: [
            '# comment line',
            '##+js(global-helper, arg1)',
            '##+js(missing-global)'
          ].join('\n'),
          parsedRuleCount: 2,
          availableResourceNames: ['global-helper.js']
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const chips = Array.from(doc.querySelectorAll('#userScriptletAvailableResourceList .user-scriptlet-chip'));
    assert.strictEqual(chips.length, 2);
    assert.strictEqual(chips[0].querySelector('.user-scriptlet-chip__name').textContent, 'global-helper.js');
    assert.strictEqual(chips[0].querySelector('.user-scriptlet-chip__status').textContent, 'Linked');
    assert.strictEqual(chips[1].querySelector('.user-scriptlet-chip__name').textContent, 'missing-global');
    assert.strictEqual(chips[1].querySelector('.user-scriptlet-chip__status').textContent, 'Missing');
    assert.strictEqual(doc.querySelector('#userScriptletRulesStatus').textContent, '2 saved rule(s) \u00b7 1 linked resource(s) \u00b7 1 missing resource(s).');
  });

  await t.test('user scriptlet source add failures restore controls', async () => {
    const harness = createSettingsHarness({
      responses: {
        USER_SCRIPTLET_SOURCE_ADD: new Error('background unavailable')
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const originalError = console.error;
    console.error = () => {};
    try {
      doc.querySelector('#addUserScriptletSourceBtn').click();
      doc.querySelector('#newUserScriptletSourceUrl').value = 'https://cdn.example.com/resources.js';
      doc.querySelector('#newUserScriptletSourceAddBtn').click();
      await settleDomAsyncWork();
    } finally {
      console.error = originalError;
    }

    assert.strictEqual(doc.querySelector('#newUserScriptletSourceAddBtn').disabled, false);
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceAddBtn').textContent, 'Add');
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceError').textContent, 'Add failed.');
  });

  await t.test('local user scriptlets can be added, rendered safely, and edited from settings', async () => {
    const maliciousLocalName = 'Local Patch"><img src=x onerror=alert(9)>';
    const localCode = '(() => { window.__localPatch = true; })();';
    const harness = createSettingsHarness({
      responses: {
        USER_SCRIPTLETS_GET: {
          sources: [{
            id: 'usr_local_1',
            kind: 'local',
            name: maliciousLocalName,
            url: '',
            lastUpdated: Date.now(),
            lastError: null,
            resourceCount: 1,
            resourceNames: ['local-patch.js']
          }],
          ruleText: 'example.com##+js(local-patch)',
          parsedRuleCount: 1,
          availableResourceNames: ['local-patch.js']
        },
        USER_SCRIPTLET_SOURCE_GET: {
          ok: true,
          source: {
            id: 'usr_local_1',
            kind: 'local',
            name: 'local-patch',
            url: '',
            text: localCode
          }
        },
        USER_SCRIPTLET_SOURCE_ADD: { ok: true, resourceCount: 1, resourceNames: ['unlock-scroll.js'] },
        USER_SCRIPTLET_SOURCE_UPDATE: { ok: true, resourceCount: 1, resourceNames: ['local-patch.js'] }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const list = doc.querySelector('#userScriptletSourceList');
    assert.strictEqual(list.querySelectorAll('img, iframe').length, 0);
    assert.strictEqual(list.querySelector('.name').textContent, maliciousLocalName);
    assert.strictEqual(list.querySelector('.user-scriptlet-source-kind').textContent, 'Local script');
    assert.strictEqual(list.querySelector('.user-scriptlet-refresh-btn'), null);
    assert.ok(list.querySelector('.user-scriptlet-edit-btn'));

    // Add a new local script
    doc.querySelector('#addLocalUserScriptletBtn').click();
    assert.strictEqual(doc.querySelector('#userScriptletFormTitle').textContent, 'Add local script');
    assert.ok(doc.querySelector('#userScriptletUrlField').classList.contains('is-hidden'));
    assert.ok(!doc.querySelector('#userScriptletCodeField').classList.contains('is-hidden'));

    // Empty code validation sets aria-invalid and focuses textarea
    doc.querySelector('#newUserScriptletSourceAddBtn').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceError').textContent, 'Scriptlet code is required.');
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceCode').getAttribute('aria-invalid'), 'true');

    // Typing clears aria-invalid and submits local script
    doc.querySelector('#newUserScriptletSourceName').value = 'Unlock Scroll';
    doc.querySelector('#newUserScriptletSourceCode').value = '(() => { document.body.style.overflow = ""; })();';
    doc.querySelector('#newUserScriptletSourceCode').dispatchEvent(new harness.dom.window.Event('input'));
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceCode').getAttribute('aria-invalid'), null);
    doc.querySelector('#newUserScriptletSourceAddBtn').click();
    await settleDomAsyncWork();

    const addMsg = harness.messages.find(msg => msg.type === 'USER_SCRIPTLET_SOURCE_ADD');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(addMsg)), {
      type: 'USER_SCRIPTLET_SOURCE_ADD',
      source: {
        kind: 'local',
        name: 'Unlock Scroll',
        text: '(() => { document.body.style.overflow = ""; })();'
      }
    });

    // Edit existing local script
    doc.querySelector('.user-scriptlet-edit-btn').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.querySelector('#userScriptletFormTitle').textContent, 'Edit local script');
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceAddBtn').textContent, 'Save');
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceName').value, 'local-patch');
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceCode').value, localCode);

    doc.querySelector('#newUserScriptletSourceCode').value = '(() => { window.__localPatch = 2; })();';
    doc.querySelector('#newUserScriptletSourceAddBtn').click();
    await settleDomAsyncWork();

    const updateMsg = harness.messages.find(msg => msg.type === 'USER_SCRIPTLET_SOURCE_UPDATE');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(updateMsg)), {
      type: 'USER_SCRIPTLET_SOURCE_UPDATE',
      id: 'usr_local_1',
      source: {
        name: 'local-patch',
        text: '(() => { window.__localPatch = 2; })();'
      }
    });
  });

  await t.test('local user scriptlet save failure restores button and flags invalid field', async () => {
    const harness = createSettingsHarness({
      responses: {
        USER_SCRIPTLET_SOURCE_ADD: {
          ok: false,
          error: 'Resource name is required for plain JavaScript'
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('#addLocalUserScriptletBtn').click();
    doc.querySelector('#newUserScriptletSourceCode').value = 'console.log(1);';
    doc.querySelector('#newUserScriptletSourceAddBtn').click();
    await settleDomAsyncWork();

    assert.strictEqual(doc.querySelector('#newUserScriptletSourceAddBtn').disabled, false);
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceAddBtn').textContent, 'Add');
    assert.match(doc.querySelector('#newUserScriptletSourceError').textContent, /Resource name is required/);
    assert.strictEqual(doc.querySelector('#newUserScriptletSourceName').getAttribute('aria-invalid'), 'true');
  });

  await t.test('preserve, replace, and clear credential actions are encoded intentionally', () => {
    assert.match(proxyUiJs, /credentialAction: action/);
    assert.match(proxyUiJs, /if \(out\.credentialAction === 'replace'\)/);
    assert.match(proxyUiJs, /out\.username = credential\.username \|\| '';/);
    assert.match(proxyUiJs, /out\.password = credential\.password \|\| '';/);
    assert.match(proxyUiJs, /action: pendingCredentialAction === 'clear' \? 'clear' : 'preserve'/);
    assert.match(proxyUiJs, /Enter both username and password, or leave both blank to keep saved credentials\./);
  });

  await t.test('adding another proxy preserves unsaved proxy card drafts', () => {
    const addHandler = proxyUiJs.match(/addBtn\.onclick = async \(\) => \{[\s\S]*?scrollIntoView/);
    assert.ok(addHandler, 'expected settings add-proxy handler');
    assert.match(addHandler[0], /container\.insertBefore\(renderProxyCard\(newPc, proxyConfigs\.length - 1\), container\.querySelector\('\.proxy-chrome-service-bypass-control'\)\)/);
    assert.doesNotMatch(addHandler[0], /renderAll\(\)/);
  });

  await t.test('proxy destructive actions use compact button styling', () => {
    assert.match(proxyUiJs, /proxy-del-server-btn compact-action-btn action-btn/);
    assert.match(proxyUiJs, /d-del-btn inline-danger-btn compact-action-btn/);
    assert.match(proxyUiJs, /proxy-clear-settings-btn inline-danger-btn compact-action-btn/);
    assert.match(appJs, /zapper-rule-delete inline-danger-btn compact-action-btn/);
    assert.match(uiCss, /\.inline-danger-btn\.compact-action-btn\s*\{/);
    assert.match(uiCss, /\.inline-danger-btn\.compact-action-btn\s*\{[\s\S]*border: 1px solid var\(--border-glass\)/);
    assert.match(uiCss, /\.inline-danger-btn\.compact-action-btn\s*\{[\s\S]*background: rgba\(108, 92, 231, 0\.12\)/);
  });

  await t.test('proxy router cards separate enabled toggle from GLOBAL selection', async () => {
    const dom = new JSDOM('<!doctype html><div id="proxyRouterContainer"></div><button id="addProxyServerBtn"></button>', {
      url: 'chrome-extension://test/ui/settings.html#proxy',
      runScripts: 'outside-only'
    });
    let proxyConfigs = [
      {
        id: 1,
        name: 'VPN',
        host: 'vpn.example.com',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [],
        hasCredentials: false
      },
      {
        id: 2,
        name: 'BZ1',
        host: 'bz1.example.com',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [
          { host: 'youtube.com', enabled: true },
          { host: 'twitch.tv', enabled: true }
        ],
        hasCredentials: false
      }
    ];
    const config = { globalProxyEnabled: true, globalProxyId: 1 };
    const messages = [];
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      console,
      confirm: () => true,
      setTimeout,
      clearTimeout,
      MSG: {
        CONFIG_GET: 'CONFIG_GET',
        CONFIG_SET: 'CONFIG_SET',
        PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
        PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
        PROXY_TEST: 'PROXY_TEST'
      },
      ChromaApp: {
        scrollBehavior: () => 'smooth',
        sendMutation: message => sandbox.notifyBackground(message),
        $: id => dom.window.document.getElementById(id),
        escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, ch => ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        }[ch])),
        isSettingsPage: () => true,
        openProxySettings: () => {}
      },
      chrome: {
        storage: {
          local: {
            get: async key => {
              if (key === 'config') return { config };
              return {};
            }
          }
        }
      },
      notifyBackground: async msg => {
        messages.push(msg);
        if (msg.type === 'CONFIG_GET') return config;
        if (msg.type === 'PROXY_CONFIG_GET') return proxyConfigs;
        if (msg.type === 'PROXY_TEST') return { ok: true, ip: msg.proxyId === 1 ? '198.51.100.1' : '198.51.100.2' };
        if (msg.type === 'PROXY_CONFIG_SET') {
          proxyConfigs = msg.proxyConfigs;
          return { ok: true };
        }
        if (msg.type === 'CONFIG_SET') {
          Object.assign(config, msg.config);
          return { ok: true };
        }
        return {};
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext([domUtilsJs, proxyUiJs].join('\n'), sandbox);

    await sandbox.ChromaProxyUI.loadProxyRouterUI();
    await settleDomAsyncWork();

    const chromeBypassToggle = dom.window.document.querySelector('.proxy-chrome-service-bypass-toggle');
    const chromeBypassWarning = dom.window.document.querySelector('.proxy-chrome-service-bypass-warning');
    assert.ok(chromeBypassToggle, 'expected Chrome service bypass toggle');
    assert.strictEqual(chromeBypassToggle.checked, true);
    assert.match(
      dom.window.document.querySelector('.proxy-chrome-service-bypass-control .desc').textContent,
      /keep browser services working/
    );
    assert.strictEqual(chromeBypassWarning.classList.contains('is-hidden'), true);

    chromeBypassToggle.checked = false;
    chromeBypassToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(config.chromeServiceProxyBypass, false);
    assert.strictEqual(chromeBypassWarning.classList.contains('is-hidden'), false);
    assert.ok(messages.some(msg =>
      msg.type === 'CONFIG_SET' &&
      msg.config.chromeServiceProxyBypass === false
    ));

    chromeBypassToggle.checked = true;
    chromeBypassToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(config.chromeServiceProxyBypass, true);
    assert.strictEqual(chromeBypassWarning.classList.contains('is-hidden'), true);

    const cards = [...dom.window.document.querySelectorAll('.proxy-card')];
    assert.strictEqual(cards.length, 2);
    const proxyChildren = [...dom.window.document.querySelectorAll('#proxyRouterContainer > *')];
    assert.ok(
      proxyChildren.indexOf(cards[1]) <
        proxyChildren.indexOf(dom.window.document.querySelector('.proxy-chrome-service-bypass-control')),
      'proxy cards should render before global compatibility controls'
    );
    assert.strictEqual(cards[1].querySelector('.proxy-enabled-toggle').checked, true);
    assert.match(cards[1].querySelector('.proxy-status-text').textContent, /ROUTING 2 DOMAINS/);
    assert.strictEqual(cards[0].querySelector('.proxy-global-btn').classList.contains('is-active'), true);
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), false);
    assert.strictEqual(cards[0].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), true);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), false);

    cards[1].querySelector('.proxy-global-btn').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    assert.strictEqual(cards[0].querySelector('.proxy-global-btn').classList.contains('is-active'), false);
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), true);
    assert.strictEqual(cards[0].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), false);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), true);
    await settleDomAsyncWork();

    assert.strictEqual(config.globalProxyEnabled, true);
    assert.strictEqual(config.globalProxyId, 2);
    assert.strictEqual(proxyConfigs.find(pc => pc.id === 2).enabled, true);
    assert.strictEqual(cards[0].querySelector('.proxy-global-btn').classList.contains('is-active'), false);
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), true);
    assert.strictEqual(cards[0].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), false);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), true);
    assert.ok(messages.some(msg =>
      msg.type === 'PROXY_CONFIG_SET' &&
      msg.proxyConfigs.some(pc => pc.id === 2 && pc.enabled === true)
    ));

    const bz1EnabledToggle = cards[1].querySelector('.proxy-enabled-toggle');
    bz1EnabledToggle.checked = false;
    bz1EnabledToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(config.globalProxyEnabled, true);
    assert.strictEqual(config.globalProxyId, 2);
    assert.strictEqual(proxyConfigs.find(pc => pc.id === 2).enabled, false);
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), true);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), true);
    assert.match(cards[1].querySelector('.proxy-status-text').textContent, /DISABLED/);

    bz1EnabledToggle.checked = true;
    bz1EnabledToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(config.globalProxyEnabled, true);
    assert.strictEqual(config.globalProxyId, 2);
    assert.strictEqual(proxyConfigs.find(pc => pc.id === 2).enabled, true);
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), true);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), true);

    cards[1].querySelector('.proxy-global-btn').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), false);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), false);
    await settleDomAsyncWork();

    assert.strictEqual(config.globalProxyEnabled, false);
    assert.strictEqual(config.globalProxyId, null);
    assert.strictEqual(cards[1].querySelector('.proxy-global-btn').classList.contains('is-active'), false);
    assert.strictEqual(cards[1].querySelector('.proxy-domain-tools').classList.contains('is-hidden'), false);

    chromeBypassToggle.checked = false;
    chromeBypassToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(config.chromeServiceProxyBypass, false);
    assert.strictEqual(chromeBypassWarning.classList.contains('is-hidden'), true);

    cards[1].querySelector('.proxy-global-btn').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(config.globalProxyEnabled, true);
    assert.strictEqual(config.globalProxyId, 2);
    assert.strictEqual(chromeBypassWarning.classList.contains('is-hidden'), false);
  });

  await t.test('proxy domain names override generic toggle heading size', () => {
    assert.match(uiCss, /\.toggle-info \.name \{ font-size: 16px/);
    assert.match(uiCss, /\.toggle-info \.proxy-domain-name\s*\{[\s\S]*font-size: 13px/);
  });

  await t.test('toggle descriptions wrap instead of clipping', () => {
    assert.match(uiCss, /\.toggle-info \.desc\s*\{[\s\S]*white-space: normal/);
    assert.match(uiCss, /\.toggle-info \.desc\s*\{[\s\S]*overflow-wrap: anywhere/);
    assert.doesNotMatch(uiCss, /\.toggle-info \.desc \{[^\n]*white-space: nowrap/);
  });

  await t.test('active proxy global button has a distinct highlighted style', () => {
    assert.match(proxyUiJs, /appendProxyButton\(line, 'reset-btn proxy-global-btn compact-action-btn action-btn', 'Global fallback', 'Use as global fallback'\)/);
    assert.match(proxyUiJs, /proxy-enabled-toggle/);
    assert.match(uiCss, /\.proxy-global-btn\.is-active\s*\{/);
    assert.match(uiCss, /\.proxy-global-btn\.is-active\s*\{[\s\S]*box-shadow:/);
    assert.doesNotMatch(proxyUiJs, /proxy-global-toggle/);
  });

  await t.test('Chrome service bypass control is visible and wraps its description', () => {
    assert.match(proxyUiJs, /Bypass Chrome Browser Services/);
    assert.match(proxyUiJs, /chromeServiceProxyBypass: toggle\.checked/);
    assert.match(proxyUiJs, /config\.chromeServiceProxyBypass !== false/);
    assert.match(uiCss, /\.proxy-chrome-service-bypass-control \.desc\s*\{[\s\S]*white-space: normal/);
  });

  await t.test('zapper rules render selector text safely and expose disable/delete actions', () => {
    assert.match(appJs, /appendElement\(info, 'div', 'zapper-rule-selector', rule\.selector\)/);
    assert.match(appJs, /selector\.title = rule\.selector/);
    assert.match(appJs, /type: MSG\.ZAPPER_RULE_SET/);
    assert.match(appJs, /type: MSG\.ZAPPER_RULE_REMOVE/);
    assert.doesNotMatch(appJs, /escapeHTML\(rule\.selector\)/);
    assert.doesNotMatch(appJs, /zapper-rule-selector[\s\S]{0,200}innerHTML/);
  });

  await t.test('settings page supports direct proxy hash entry points', () => {
    assert.match(componentsJs, /id="proxySection"/);
    assert.match(appJs, /PROXY_SETTINGS_PATH = 'ui\/settings\.html#proxySection'/);
    assert.match(appJs, /\['#proxy', '#proxySection'\]\.includes\(globalThis\.location\?\.hash\)/);
    assert.match(appJs, /scrollIntoView\(\{ behavior: scrollBehavior\(behavior\), block: 'start' \}\)/);
  });

  await t.test('settings statistics panel is local-only and uses stats messages', () => {
    assert.match(componentsJs, /<h2 class="section-title-text">Statistics<\/h2>/);
    assert.match(componentsJs, /All statistics are stored locally/);
    assert.match(componentsJs, /statBreakdownProxy/);
    assert.doesNotMatch(componentsJs, /statBreakdownYoutube/);
    assert.match(componentsJs, /id="statisticsPanel"/);
    assert.match(componentsJs, /id="resetAllStats"/);
    assert.match(componentsJs, /id="resetSiteStats"/);
    assert.match(componentsJs, /id="resetRequestLogOnly"/);
    assert.match(componentsJs, /id="exportStatsJson"/);
    assert.match(appJs, /type: MSG\.STATS_GET/);
    assert.match(appJs, /type: MSG\.STATS_RESET, scope: 'sites'/);
    assert.match(appJs, /type: MSG\.STATS_RESET, scope: 'debugLog'/);
    assert.match(appJs, /type: MSG\.STATS_EXPORT/);
    assert.match(appJs, /type: MSG\.STATS_SETTINGS_SET/);
    assert.match(appJs, /Ad Cleanups/);
    assert.match(appJs, /Proxy Activity/);
    assert.match(appJs, /Time Saved \(est\.\)/);
    assert.match(appJs, /Allow Rule/);
    assert.match(appJs, /Allow-rule matches \$\{formatCompactCount\(allows\)\}/);
    assert.doesNotMatch(appJs, /YouTube Payload Cleans/);
  });

  await t.test('settings shell renders section skeletons synchronously', () => {
    const dom = new JSDOM('<!doctype html><body><div id="appShell"></div></body>', {
      url: 'chrome-extension://test/ui/settings.html',
      runScripts: 'outside-only'
    });
    const sandbox = { document: dom.window.document, globalThis: null };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(componentsJs, sandbox);

    sandbox.ChromaComponents.renderPageShell({ settingsMode: true });

    const statsCard = dom.window.document.querySelector('#cardNetwork');
    assert.strictEqual(statsCard.getAttribute('aria-busy'), 'true');
    assert.strictEqual(statsCard.querySelectorAll('.stat-hero-skeleton').length, 5);
    assert.match(dom.window.document.querySelector('#protectionStatusText').textContent, /Loading protection/);

    const navGuide = dom.window.document.querySelector('.settings-nav__guide');
    assert.ok(navGuide);
    assert.strictEqual(navGuide.href, 'chrome-extension://test/guide/index.html');
    assert.strictEqual(navGuide.target, '_blank');
    assert.strictEqual(navGuide.rel, 'noopener');
    assert.match(navGuide.getAttribute('aria-label'), /new tab/i);
    assert.strictEqual(navGuide.classList.contains('settings-nav__link'), false);
    assert.strictEqual(dom.window.document.querySelectorAll('.settings-nav__link').length, 10);

    const expectedGuideTargets = {
      protectionSection: 'chrome-extension://test/guide/pages/features.html#master-protection-lifecycle',
      filterListsSection: 'chrome-extension://test/guide/pages/filter-lists.html#custom-filter-list-subscriptions',
      proxySection: 'chrome-extension://test/guide/pages/media-proxy-router.html',
      healthSection: 'chrome-extension://test/guide/pages/statistics.html#health-panel',
      statsSection: 'chrome-extension://test/guide/pages/statistics.html#protection-intelligence',
      updatesSection: 'chrome-extension://test/guide/pages/install.html#updating-chroma',
      userScriptletsSection: 'chrome-extension://test/guide/pages/advanced-user-scriptlets.html#setup-flow',
      zapperRulesSection: 'chrome-extension://test/guide/pages/features.html#element-zapper',
      requestLogSection: 'chrome-extension://test/guide/pages/statistics.html#event-tracker'
    };
    for (const [sectionId, expectedHref] of Object.entries(expectedGuideTargets)) {
      const guideLink = dom.window.document.querySelector(`#${sectionId} .section-guide-link`);
      assert.ok(guideLink, `expected contextual guide link for ${sectionId}`);
      assert.strictEqual(guideLink.href, expectedHref);
      assert.strictEqual(guideLink.target, '_blank');
      assert.strictEqual(guideLink.rel, 'noopener');
      assert.strictEqual(guideLink.textContent.trim(), 'Guide');
      assert.match(guideLink.getAttribute('aria-label'), /new tab/i);
    }

    assert.strictEqual(dom.window.document.querySelectorAll('#healthPanelBody .health-section--skeleton').length, 9);
    assert.strictEqual(dom.window.document.querySelector('#healthPanelBody .skeleton-grid'), null);
    assert.ok(dom.window.document.querySelector('#statisticsTopCards .skeleton-card'));
    assert.ok(dom.window.document.querySelector('#statsSitesList .skeleton-row'));
    assert.ok(dom.window.document.querySelector('#subscriptionList .skeleton-row'));
    assert.ok(dom.window.document.querySelector('#userScriptletSourceList .skeleton-row'));
    assert.ok(dom.window.document.querySelector('#userScriptletAvailableResourceList .skeleton-line'));
    assert.strictEqual(dom.window.document.querySelector('#userScriptletRulesText').readOnly, true);
    assert.strictEqual(dom.window.document.querySelector('#saveUserScriptletRulesBtn').disabled, true);
    assert.strictEqual(dom.window.document.querySelector('#userScriptletRulesStatus').textContent, 'Loading rules...');
    assert.strictEqual(dom.window.document.querySelector('#addUserScriptletSourceBtn').textContent.trim(), 'Add resource URL');
    assert.ok(dom.window.document.querySelector('#proxyRouterContainer .skeleton-row'));
    assert.ok(dom.window.document.querySelector('#localZapperRules .skeleton-row'));
    assert.strictEqual(dom.window.document.querySelector('.zapper-rules-detail').open, false);
    assert.strictEqual(dom.window.document.querySelector('#statsModeSelect').disabled, true);
    assert.ok(dom.window.document.querySelector('#exportConfigJson'));
    assert.ok(dom.window.document.querySelector('#importConfigFile'));
  });

  await t.test('settings guide actions open packaged guide pages in new tabs', async () => {
    const harness = createSettingsHarness();
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    doc.querySelector('.settings-nav__guide').click();
    doc.querySelector('#proxySection .section-guide-link').click();

    assert.deepStrictEqual(harness.tabsCreated.map(tab => tab.url), [
      'chrome-extension://test/guide/index.html',
      'chrome-extension://test/guide/pages/media-proxy-router.html'
    ]);
  });

  await t.test('settings and generated guide deep links resolve in both directions', () => {
    const dom = new JSDOM('<!doctype html><body><div id="appShell"></div></body>', {
      url: 'chrome-extension://test/ui/settings.html',
      runScripts: 'outside-only'
    });
    const sandbox = { document: dom.window.document, globalThis: null };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(componentsJs, sandbox);
    sandbox.ChromaComponents.renderPageShell({ settingsMode: true });

    const settingsDocument = dom.window.document;
    const extensionRoot = path.join(__dirname, '..', 'extension');
    const settingsGuideLinks = [
      ...settingsDocument.querySelectorAll('.settings-nav__guide, .section-guide-link')
    ];

    assert.strictEqual(settingsGuideLinks.length, 10);
    for (const link of settingsGuideLinks) {
      const target = new URL(link.href);
      const relativePath = decodeURIComponent(target.pathname).replace(/^\/+/, '');
      const segments = relativePath.split('/');
      assert.strictEqual(target.protocol, 'chrome-extension:');
      assert.strictEqual(segments[0], 'guide', `${link.href} must stay inside the packaged guide`);
      assert.ok(!segments.includes('..'), `${link.href} contains an unsafe path segment`);

      const generatedPagePath = path.join(extensionRoot, ...segments);
      assert.ok(fs.existsSync(generatedPagePath), `${link.href} does not resolve to a generated guide page`);

      if (target.hash) {
        const generatedDocument = new JSDOM(fs.readFileSync(generatedPagePath, 'utf8')).window.document;
        const fragmentId = decodeURIComponent(target.hash.slice(1));
        assert.ok(
          generatedDocument.getElementById(fragmentId),
          `${link.href} does not resolve to a generated guide heading`
        );
      }
    }

    for (const page of GUIDE_PAGES.filter(candidate => candidate.settings)) {
      const generatedPagePath = path.join(extensionRoot, 'guide', 'pages', `${page.slug}.html`);
      assert.ok(fs.existsSync(generatedPagePath), `missing generated guide page for ${page.slug}`);
      const generatedDocument = new JSDOM(fs.readFileSync(generatedPagePath, 'utf8')).window.document;
      const settingsCta = generatedDocument.querySelector('.guide-settings-cta[data-settings-path]');
      assert.ok(settingsCta, `${page.slug} is missing its generated Settings link`);
      assert.strictEqual(settingsCta.dataset.settingsPath, page.settings.path);

      const target = new URL(settingsCta.dataset.settingsPath, 'chrome-extension://test/');
      const fragmentId = decodeURIComponent(target.hash.slice(1));
      assert.strictEqual(target.pathname, '/ui/settings.html');
      assert.ok(fragmentId, `${page.slug} Settings link is missing a section fragment`);
      assert.ok(
        settingsDocument.getElementById(fragmentId),
        `${page.slug} links to missing Settings section #${fragmentId}`
      );
    }
  });

  await t.test('popup shell renders stat shimmer without settings-only skeleton sections', () => {
    const dom = new JSDOM('<!doctype html><body><div id="appShell"></div></body>', {
      url: 'chrome-extension://test/ui/popup.html',
      runScripts: 'outside-only'
    });
    const sandbox = { document: dom.window.document, globalThis: null };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(componentsJs, sandbox);

    sandbox.ChromaComponents.renderPageShell({ settingsMode: false });

    const statsCard = dom.window.document.querySelector('#cardNetwork');
    assert.strictEqual(statsCard.getAttribute('aria-busy'), 'true');
    assert.strictEqual(statsCard.querySelectorAll('.stat-hero-skeleton').length, 5);
    assert.ok(Array.from(statsCard.querySelectorAll('.stat-hero-skeleton'))
      .every(skeleton => skeleton.getAttribute('aria-hidden') === 'true'));
    assert.strictEqual(dom.window.document.querySelector('#statProtectionEvents').textContent, '');
    assert.strictEqual(dom.window.document.querySelector('#statBreakdownNetwork').textContent, '');
    assert.strictEqual(dom.window.document.querySelector('#healthPanelBody'), null);
    assert.strictEqual(dom.window.document.querySelector('#statisticsTopCards'), null);
    assert.strictEqual(dom.window.document.querySelector('#localZapperRules'), null);
    assert.strictEqual(dom.window.document.querySelector('#subscriptionList'), null);
    assert.strictEqual(dom.window.document.querySelector('#userScriptletSourceList'), null);
    assert.strictEqual(dom.window.document.querySelector('#proxyRouterContainer'), null);
    assert.strictEqual(dom.window.document.querySelector('#requestLogPanel'), null);
    assert.strictEqual(dom.window.document.querySelector('#resetStats'), null);
    assert.strictEqual(dom.window.document.querySelector('#toggleNetwork'), null);
    assert.ok(dom.window.document.querySelector('#zapElementBtn'));
    assert.ok(dom.window.document.querySelector('#toggleWhitelist'));
    assert.strictEqual(dom.window.document.querySelector('.settings-nav__guide'), null);
    assert.strictEqual(dom.window.document.querySelector('.section-guide-link'), null);
    assert.strictEqual(dom.window.document.querySelector('#exportConfigJson'), null);
    assert.strictEqual(dom.window.document.querySelector('#importConfigFile'), null);
  });

  await t.test('popup stat shimmer hydrates and refreshes independently of slow config', async () => {
    const pendingStats = deferred();
    const pendingConfig = deferred();
    const harness = createSettingsHarness({
      url: 'chrome-extension://test/ui/popup.html',
      pending: {
        CONFIG_GET: pendingConfig,
        STATS_GET: pendingStats
      }
    });

    const initPromise = harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork(2);

    const doc = harness.dom.window.document;
    assert.ok(harness.messages.some(message => message.type === 'STATS_GET' && message.options?.summaryOnly === true));
    assert.strictEqual(doc.querySelector('#cardNetwork').getAttribute('aria-busy'), 'true');
    assert.strictEqual(doc.querySelectorAll('#cardNetwork .stat-hero-skeleton').length, 5);

    pendingStats.resolve({
      totals: {
        protectionEvents: 1200,
        networkBlocks: 7,
        cosmeticHides: 2,
        youtubePayloadCleans: 1,
        scriptletHits: 3,
        proxyTests: 2,
        proxyAuthChallenges: 1
      }
    });
    await settleDomAsyncWork();

    assert.strictEqual(doc.querySelectorAll('#cardNetwork .stat-hero-skeleton').length, 0);
    assert.strictEqual(doc.querySelector('#cardNetwork').getAttribute('aria-busy'), 'false');
    assert.strictEqual(doc.querySelector('#statProtectionEvents').textContent, '1.2k');
    assert.strictEqual(doc.querySelector('#statBreakdownNetwork').textContent, '7');
    assert.strictEqual(doc.querySelector('#statBreakdownCleanup').textContent, '3');
    assert.strictEqual(doc.querySelector('#statBreakdownScriptlets').textContent, '3');
    assert.strictEqual(doc.querySelector('#statBreakdownProxy').textContent, '3');

    const statsRequestsBeforeChange = harness.messages.filter(message => message.type === 'STATS_GET').length;
    await harness.emitStorageChange({ statsV2: { oldValue: null, newValue: {} } });
    assert.strictEqual(
      harness.messages.filter(message => message.type === 'STATS_GET').length,
      statsRequestsBeforeChange + 1
    );

    pendingConfig.resolve({ enabled: true, acceleration: false, cosmetic: true });
    await initPromise;
  });

  await t.test('popup stat shimmer settles when stats are unavailable', async () => {
    const harness = createSettingsHarness({
      url: 'chrome-extension://test/ui/popup.html',
      responses: { STATS_GET: null }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    assert.strictEqual(doc.querySelectorAll('#cardNetwork .stat-hero-skeleton').length, 0);
    assert.strictEqual(doc.querySelector('#cardNetwork').getAttribute('aria-busy'), 'false');
    assert.strictEqual(doc.querySelector('#statProtectionEvents').textContent, '0');
  });

  await t.test('health skeleton is replaced on success and on unavailable response', async () => {
    const success = createSettingsHarness();
    await success.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.strictEqual(success.dom.window.document.querySelector('#healthPanelBody .health-section--skeleton'), null);
    assert.match(success.dom.window.document.querySelector('#healthOverallLabel').textContent, /Healthy/);
    assert.ok(success.dom.window.document.querySelector('#healthPanelBody .health-section'));
    assert.match(success.dom.window.document.querySelector('#healthPanelBody').textContent, /De-AMP links\s*Disabled/);
    assert.match(success.dom.window.document.querySelector('#healthPanelBody').textContent, /Fingerprint Randomization\s*Active/);
    assert.match(success.dom.window.document.querySelector('#healthPanelBody').textContent, /Language APIs/);

    const failure = createSettingsHarness({ responses: { HEALTH_GET: null } });
    await failure.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.strictEqual(failure.dom.window.document.querySelector('#healthPanelBody .health-section--skeleton'), null);
    assert.match(failure.dom.window.document.querySelector('#healthOverallLabel').textContent, /Unavailable/);
    assert.match(failure.dom.window.document.querySelector('#healthPanelBody').textContent, /Could not load health diagnostics/);
  });

  await t.test('health panel distinguishes proxy intent, effective routing, conflicts, and incomplete release', async () => {
    const makeHealth = proxy => ({
      overall: { status: proxy.error || proxy.conflict ? 'degraded' : 'healthy', issues: [] },
      manifest: { version: '1.0.1', minimumChromeVersion: '120' },
      master: { enabled: true, networkBlocking: true },
      dnr: { enabledStaticRulesets: ['a'], expectedStaticRulesets: ['a'], staticRulesetsOk: true },
      subscriptions: { enabled: 0, total: 0, withErrors: 0 },
      scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 0 },
      fpr: { enabled: false, active: false },
      cosmetic: {},
      whitelist: {},
      proxy,
      webrtc: { available: true, mode: 'auto', controllable: true, protected: false, recommended: proxy.effectiveGlobalProxy === true },
      requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
    });
    const scenarios = [
      {
        name: 'paused global selection',
        proxy: {
          configuredCount: 1, acceptedCount: 1, routedDomainCount: 0,
          globalProxyEnabled: true, globalProxyConfigured: true, globalProxyRouteEnabled: false,
          requestedRouting: false, effectiveRouting: false, effectiveGlobalProxy: false,
          levelOfControl: 'controllable_by_this_extension', conflict: false, error: null
        },
        summary: 'Paused',
        global: 'Paused'
      },
      {
        name: 'external conflict',
        proxy: {
          configuredCount: 1, acceptedCount: 1, routedDomainCount: 0,
          globalProxyEnabled: true, globalProxyConfigured: true, globalProxyRouteEnabled: true,
          requestedRouting: true, effectiveRouting: false, effectiveGlobalProxy: false,
          levelOfControl: 'controlled_by_other_extensions', conflict: true, error: null
        },
        summary: 'Controlled elsewhere',
        global: 'Requested'
      },
      {
        name: 'effective global route',
        proxy: {
          configuredCount: 1, acceptedCount: 1, routedDomainCount: 0,
          globalProxyEnabled: true, globalProxyConfigured: true, globalProxyRouteEnabled: true,
          requestedRouting: true, effectiveRouting: true, effectiveGlobalProxy: true,
          levelOfControl: 'controlled_by_this_extension', conflict: false, error: null
        },
        summary: 'Global',
        global: 'Requested'
      },
      {
        name: 'effective domain routes',
        proxy: {
          configuredCount: 1, acceptedCount: 1, routedDomainCount: 2,
          globalProxyEnabled: false, globalProxyConfigured: false, globalProxyRouteEnabled: false,
          requestedRouting: true, effectiveRouting: true, effectiveGlobalProxy: false,
          levelOfControl: 'controlled_by_this_extension', conflict: false, error: null
        },
        summary: '2 routed',
        global: 'Disabled'
      },
      {
        name: 'incomplete release',
        proxy: {
          configuredCount: 1, acceptedCount: 1, routedDomainCount: 0,
          globalProxyEnabled: false, globalProxyConfigured: false, globalProxyRouteEnabled: false,
          requestedRouting: false, effectiveRouting: false, effectiveGlobalProxy: false,
          levelOfControl: 'controlled_by_this_extension', conflict: false,
          error: 'Proxy routing status mismatch'
        },
        summary: 'Release incomplete',
        global: 'Disabled'
      },
      {
        name: 'irrelevant external control',
        proxy: {
          configuredCount: 0, acceptedCount: 0, routedDomainCount: 0,
          globalProxyEnabled: false, globalProxyConfigured: false, globalProxyRouteEnabled: false,
          requestedRouting: false, effectiveRouting: false, effectiveGlobalProxy: false,
          levelOfControl: 'controlled_by_other_extensions', conflict: false, error: null
        },
        summary: 'Off',
        global: 'Disabled'
      }
    ];

    for (const scenario of scenarios) {
      const harness = createSettingsHarness({ responses: { HEALTH_GET: makeHealth(scenario.proxy) } });
      await harness.sandbox.ChromaApp.initSharedUI();
      await settleDomAsyncWork();

      const proxyChip = [...harness.dom.window.document.querySelectorAll('.health-summary-chip')]
        .find(chip => chip.querySelector('.health-summary-chip__label')?.textContent === 'Proxy');
      assert.ok(proxyChip, scenario.name);
      assert.strictEqual(proxyChip.querySelector('.health-summary-chip__value').textContent, scenario.summary, scenario.name);

      const globalMetric = [...harness.dom.window.document.querySelectorAll('.health-metric')]
        .find(row => row.querySelector('.health-metric__label')?.textContent === 'Global proxy');
      assert.ok(globalMetric, scenario.name);
      assert.strictEqual(globalMetric.querySelector('.health-metric__value').textContent, scenario.global, scenario.name);

      if (scenario.proxy.error) {
        assert.ok(proxyChip.classList.contains('health-summary-chip--warning'), scenario.name);
        const controlMetric = [...harness.dom.window.document.querySelectorAll('.health-metric')]
          .find(row => row.querySelector('.health-metric__label')?.textContent === 'Proxy control');
        assert.ok(controlMetric.querySelector('.health-metric__value').classList.contains('health-metric__value--warning'), scenario.name);
      }
    }
  });

  await t.test('health panel presents preserved proxy, list, and scriptlet requests as paused while master is off', async () => {
    const harness = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          overall: { status: 'disabled', issues: [{ severity: 'info', area: 'master', message: 'Chroma protection is disabled.' }] },
          manifest: { version: '1.0.1', minimumChromeVersion: '120' },
          master: { enabled: false, networkBlocking: true },
          dnr: {
            enabledStaticRulesets: [],
            expectedStaticRulesets: ['a'],
            staticRulesetsOk: false,
            appliedNetworkRuleCount: 0,
            whitelistRuleCount: 0
          },
          subscriptions: {
            enabled: 2,
            total: 3,
            appliedNetwork: 0,
            cosmetic: 40,
            scriptlet: 5,
            withErrors: 0
          },
          scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 5 },
          fpr: { enabled: false, active: false },
          cosmetic: { subscriptionCosmeticRuleCount: 40 },
          whitelist: {},
          proxy: {
            configuredCount: 1,
            acceptedCount: 1,
            routedDomainCount: 2,
            globalProxyEnabled: true,
            globalProxyConfigured: true,
            globalProxyRouteEnabled: true,
            requestedRouting: true,
            effectiveRouting: false,
            effectiveGlobalProxy: false,
            levelOfControl: 'controllable_by_this_extension',
            conflict: false,
            error: null
          },
          webrtc: { requested: false, enabled: false },
          browserPrivacy: { requested: false, enabled: false },
          geolocation: { requested: false, enabled: false },
          requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const summaryValue = label => {
      const chip = [...harness.dom.window.document.querySelectorAll('.health-summary-chip')]
        .find(candidate => candidate.querySelector('.health-summary-chip__label')?.textContent === label);
      assert.ok(chip, label);
      assert.ok(chip.classList.contains('health-summary-chip--disabled'), label);
      return chip.querySelector('.health-summary-chip__value').textContent;
    };
    const metricValue = label => {
      const row = [...harness.dom.window.document.querySelectorAll('.health-metric')]
        .find(candidate => candidate.querySelector('.health-metric__label')?.textContent === label);
      assert.ok(row, label);
      return row.querySelector('.health-metric__value');
    };

    assert.strictEqual(summaryValue('Lists'), '2 / 3 paused');
    assert.strictEqual(summaryValue('Scriptlets'), 'Paused');
    assert.strictEqual(summaryValue('Proxy'), 'Paused');
    assert.strictEqual(metricValue('Requested lists').textContent, '2 / 3 (Paused)');
    assert.strictEqual(metricValue('Requested routing').textContent, 'Paused');
    assert.strictEqual(metricValue('Effective routing').textContent, 'Paused');
    assert.strictEqual(metricValue('Global proxy').textContent, 'Paused');
    assert.ok(metricValue('Static rulesets').classList.contains('health-metric__value--disabled'));
  });

  await t.test('health panel distinguishes paused, externally controlled, and effective Chrome privacy state', async () => {
    const baseHealth = {
      overall: { status: 'healthy', issues: [] },
      manifest: { version: '1.0.1', minimumChromeVersion: '120' },
      master: { enabled: true, networkBlocking: true },
      dnr: { enabledStaticRulesets: ['a'], expectedStaticRulesets: ['a'], staticRulesetsOk: true },
      subscriptions: { enabled: 0, total: 0, withErrors: 0 },
      scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 0 },
      fpr: { enabled: false, active: false },
      cosmetic: {},
      whitelist: {},
      proxy: {
        configuredCount: 0, acceptedCount: 0, routedDomainCount: 0,
        globalProxyEnabled: false, globalProxyConfigured: false, globalProxyRouteEnabled: false,
        requestedRouting: false, effectiveRouting: false, effectiveGlobalProxy: false,
        conflict: false, error: null
      },
      requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
    };
    const settingKeys = ['thirdPartyCookiesAllowed', 'doNotTrackEnabled', 'adMeasurementEnabled', 'topicsEnabled', 'fledgeEnabled'];
    const metricValue = (document, label) => {
      const row = [...document.querySelectorAll('.health-metric')]
        .find(candidate => candidate.querySelector('.health-metric__label')?.textContent === label);
      assert.ok(row, label);
      return row.querySelector('.health-metric__value');
    };

    const paused = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          master: { enabled: false, networkBlocking: true },
          webrtc: {
            available: true, requestedMode: 'strict', requested: true, enabled: false,
            controlledByThisExtension: false, effective: false, released: true
          },
          browserPrivacy: {
            requested: true, enabled: false, available: true, controlled: false,
            effective: false, hardenedCount: 0, totalCount: 5, settings: []
          },
          geolocation: { requested: true, enabled: false, available: true, effective: false }
        }
      }
    });
    await paused.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    assert.strictEqual(metricValue(paused.dom.window.document, 'WebRTC leak protection').textContent, 'Strict (Paused)');
    assert.strictEqual(metricValue(paused.dom.window.document, 'Chrome Privacy Hardening').textContent, 'Paused');
    assert.strictEqual(metricValue(paused.dom.window.document, 'Geolocation Protection').textContent, 'Paused');

    const externalSettings = settingKeys.map(key => ({
      key,
      available: true,
      levelOfControl: 'controlled_by_other_extensions',
      controllable: false,
      controlledByThisExtension: false,
      effective: true,
      hardened: true,
      error: 'Chrome privacy setting is controlled elsewhere'
    }));
    const external = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          overall: { status: 'degraded', issues: [] },
          webrtc: {
            available: true, requestedMode: 'strict', requested: true, enabled: true,
            levelOfControl: 'controlled_by_other_extensions', controllable: false,
            controlledByThisExtension: false, effective: true, protected: true,
            error: 'WebRTC privacy setting is controlled elsewhere'
          },
          browserPrivacy: {
            requested: true, enabled: true, available: true, controlled: false,
            effective: true, hardenedCount: 5, totalCount: 5, blockedCount: 5, settings: externalSettings
          },
          geolocation: { requested: true, enabled: true, available: true, effective: false, setting: 'ask' }
        }
      }
    });
    await external.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    assert.match(metricValue(external.dom.window.document, 'WebRTC leak protection').textContent, /Controlled elsewhere/);
    assert.ok(metricValue(external.dom.window.document, 'WebRTC leak protection').classList.contains('health-metric__value--warning'));
    assert.strictEqual(metricValue(external.dom.window.document, 'Third-party cookies').textContent, 'Controlled elsewhere');
    assert.strictEqual(metricValue(external.dom.window.document, 'Geolocation Protection').textContent, 'Not blocked');

    const controllableSettings = settingKeys.map(key => ({
      key,
      available: true,
      levelOfControl: 'controllable_by_this_extension',
      controllable: true,
      controlledByThisExtension: false,
      effective: true,
      hardened: true,
      error: null
    }));
    const notApplied = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          overall: { status: 'degraded', issues: [] },
          webrtc: {
            available: true, requestedMode: 'strict', requested: true, enabled: true,
            levelOfControl: 'controllable_by_this_extension', controllable: true,
            controlledByThisExtension: false, effective: false, protected: false, error: null
          },
          browserPrivacy: {
            requested: true, enabled: true, available: true, controlled: false,
            effective: true, hardenedCount: 5, controlledCount: 0, totalCount: 5,
            blockedCount: 0, settings: controllableSettings
          },
          geolocation: { requested: false, enabled: false, available: true, effective: false }
        }
      }
    });
    await notApplied.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    assert.match(metricValue(notApplied.dom.window.document, 'WebRTC leak protection').textContent, /Not applied/);
    assert.strictEqual(metricValue(notApplied.dom.window.document, 'Chrome Privacy Hardening').textContent, 'Not fully applied');
    assert.strictEqual(metricValue(notApplied.dom.window.document, 'Third-party cookies').textContent, 'Not applied');

    const effectiveSettings = settingKeys.map(key => ({
      key,
      available: true,
      controlledByThisExtension: true,
      effective: true,
      hardened: true,
      error: null
    }));
    const effective = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          webrtc: {
            available: true, requestedMode: 'strict', requested: true, enabled: true,
            controlledByThisExtension: true, effective: true, protected: true, error: null
          },
          browserPrivacy: {
            requested: true, enabled: true, available: true, controlled: true,
            effective: true, hardenedCount: 5, totalCount: 5, settings: effectiveSettings
          },
          geolocation: { requested: true, enabled: true, available: true, effective: true, setting: 'block' }
        }
      }
    });
    await effective.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    assert.strictEqual(metricValue(effective.dom.window.document, 'WebRTC leak protection').textContent, 'Strict');
    assert.strictEqual(metricValue(effective.dom.window.document, 'Chrome Privacy Hardening').textContent, 'Active');
    assert.strictEqual(metricValue(effective.dom.window.document, 'Geolocation Protection').textContent, 'Blocked');
  });

  await t.test('health panel keeps Chrome privacy summary chip and detail rows consistent across external control and incomplete release states', async () => {
    const baseHealth = {
      overall: { status: 'healthy', issues: [] },
      manifest: { version: '1.0.1', minimumChromeVersion: '120' },
      master: { enabled: true, networkBlocking: true },
      dnr: { enabledStaticRulesets: ['a'], expectedStaticRulesets: ['a'], staticRulesetsOk: true },
      subscriptions: { enabled: 0, total: 0, withErrors: 0 },
      scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 0 },
      fpr: { enabled: false, active: false },
      cosmetic: {},
      whitelist: {},
      geolocation: { requested: false, enabled: false, available: true, effective: false },
      webrtc: { available: false, requestedMode: 'auto', requested: false, enabled: false, controlledByThisExtension: false, effective: false },
      proxy: {
        configuredCount: 0, acceptedCount: 0, routedDomainCount: 0,
        globalProxyEnabled: false, globalProxyConfigured: false, globalProxyRouteEnabled: false,
        requestedRouting: false, effectiveRouting: false, effectiveGlobalProxy: false,
        conflict: false, error: null
      },
      requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
    };
    const settingKeys = ['thirdPartyCookiesAllowed', 'doNotTrackEnabled', 'adMeasurementEnabled', 'topicsEnabled', 'fledgeEnabled'];
    const summaryChip = (document, label) => {
      const chip = [...document.querySelectorAll('.health-summary-chip')]
        .find(candidate => candidate.querySelector('.health-summary-chip__label')?.textContent === label);
      assert.ok(chip, label);
      return chip;
    };
    const metricValue = (document, label) => {
      const row = [...document.querySelectorAll('.health-metric')]
        .find(candidate => candidate.querySelector('.health-metric__label')?.textContent === label);
      assert.ok(row, label);
      return row.querySelector('.health-metric__value');
    };

    const externalSettings = settingKeys.map(key => ({
      key,
      available: true,
      levelOfControl: 'controlled_by_other_extensions',
      controllable: false,
      controlledByThisExtension: false,
      effective: true,
      hardened: true,
      error: 'Chrome privacy setting is controlled elsewhere'
    }));
    const external = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          overall: { status: 'degraded', issues: [] },
          browserPrivacy: {
            requested: true, enabled: true, available: true, controlled: false,
            active: true, effective: true, hardenedCount: 5, controlledCount: 0,
            totalCount: 5, blockedCount: 5, settings: externalSettings
          }
        }
      }
    });
    await external.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const externalChip = summaryChip(external.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(externalChip.querySelector('.health-summary-chip__value').textContent, 'Controlled elsewhere');
    assert.ok(externalChip.classList.contains('health-summary-chip--warning'));
    assert.strictEqual(metricValue(external.dom.window.document, 'Chrome Privacy Hardening').textContent, 'Controlled elsewhere');
    assert.ok(metricValue(external.dom.window.document, 'Chrome Privacy Hardening').classList.contains('health-metric__value--warning'));

    const notAppliedSettings = settingKeys.map(key => ({
      key,
      available: true,
      levelOfControl: 'controllable_by_this_extension',
      controllable: true,
      controlledByThisExtension: false,
      effective: true,
      hardened: true,
      error: null
    }));
    const notApplied = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          overall: { status: 'degraded', issues: [] },
          browserPrivacy: {
            requested: true, enabled: true, available: true, controlled: false,
            active: true, effective: true, hardenedCount: 5, controlledCount: 0,
            totalCount: 5, blockedCount: 0, settings: notAppliedSettings
          }
        }
      }
    });
    await notApplied.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const notAppliedChip = summaryChip(notApplied.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(notAppliedChip.querySelector('.health-summary-chip__value').textContent, 'Not fully applied');
    assert.ok(notAppliedChip.classList.contains('health-summary-chip--warning'));

    const effectiveSettings = settingKeys.map(key => ({
      key,
      available: true,
      controlledByThisExtension: true,
      effective: true,
      hardened: true,
      error: null
    }));
    const effective = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          browserPrivacy: {
            requested: true, enabled: true, available: true, controlled: true,
            active: true, effective: true, hardenedCount: 5, controlledCount: 5,
            totalCount: 5, blockedCount: 0, settings: effectiveSettings
          }
        }
      }
    });
    await effective.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const effectiveChip = summaryChip(effective.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(effectiveChip.querySelector('.health-summary-chip__value').textContent, 'Hardened');
    assert.ok(effectiveChip.classList.contains('health-summary-chip--ok'));

    const lingeringSettings = settingKeys.map(key => ({
      key,
      available: true,
      levelOfControl: 'controlled_by_this_extension',
      controllable: true,
      controlledByThisExtension: true,
      effective: false,
      hardened: true,
      error: null
    }));
    const disabledReleaseIncomplete = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          overall: { status: 'degraded', issues: [] },
          browserPrivacy: {
            requested: false, enabled: false, available: true, controlled: false,
            active: false, effective: false, hardenedCount: 5, controlledCount: 5,
            totalCount: 5, blockedCount: 0, settings: lingeringSettings
          }
        }
      }
    });
    await disabledReleaseIncomplete.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const disabledChip = summaryChip(disabledReleaseIncomplete.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(disabledChip.querySelector('.health-summary-chip__value').textContent, 'Release incomplete');
    assert.ok(disabledChip.classList.contains('health-summary-chip--warning'));
    for (const label of ['Chrome Privacy Hardening', 'Third-party cookies', 'Do Not Track', 'Privacy Sandbox ads']) {
      const val = metricValue(disabledReleaseIncomplete.dom.window.document, label);
      assert.strictEqual(val.textContent, 'Release incomplete', label);
      assert.ok(val.classList.contains('health-metric__value--warning'), label);
    }

    const pausedReleaseIncomplete = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          master: { enabled: false, networkBlocking: true },
          overall: { status: 'degraded', issues: [] },
          browserPrivacy: {
            requested: true, enabled: false, available: true, controlled: false,
            active: false, effective: false, hardenedCount: 5, controlledCount: 5,
            totalCount: 5, blockedCount: 0, settings: lingeringSettings
          }
        }
      }
    });
    await pausedReleaseIncomplete.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const pausedLingeringChip = summaryChip(pausedReleaseIncomplete.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(pausedLingeringChip.querySelector('.health-summary-chip__value').textContent, 'Release incomplete');
    assert.ok(pausedLingeringChip.classList.contains('health-summary-chip--warning'));
    for (const label of ['Chrome Privacy Hardening', 'Third-party cookies', 'Do Not Track', 'Privacy Sandbox ads']) {
      const val = metricValue(pausedReleaseIncomplete.dom.window.document, label);
      assert.strictEqual(val.textContent, 'Release incomplete', label);
      assert.ok(val.classList.contains('health-metric__value--warning'), label);
    }

    const pausedWithReconcileError = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          master: { enabled: false, networkBlocking: true },
          overall: { status: 'degraded', issues: [] },
          browserPrivacy: {
            requested: true, enabled: false, available: true, controlled: false,
            active: false, effective: false, hardenedCount: 0, controlledCount: 0,
            totalCount: 5, blockedCount: 0,
            reconciliationError: 'Browser privacy reconciliation failed',
            settings: []
          }
        }
      }
    });
    await pausedWithReconcileError.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const reconErrChip = summaryChip(pausedWithReconcileError.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(reconErrChip.querySelector('.health-summary-chip__value').textContent, 'Release incomplete');
    assert.ok(reconErrChip.classList.contains('health-summary-chip--warning'));
    const reconErrRow = metricValue(pausedWithReconcileError.dom.window.document, 'Chrome Privacy Hardening');
    assert.strictEqual(reconErrRow.textContent, 'Release incomplete');
    assert.ok(reconErrRow.classList.contains('health-metric__value--warning'));

    const cleanlyPaused = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          ...baseHealth,
          master: { enabled: false, networkBlocking: true },
          browserPrivacy: {
            requested: true, enabled: false, available: true, controlled: false,
            active: false, effective: false, hardenedCount: 0, controlledCount: 0,
            totalCount: 5, blockedCount: 0, reconciliationError: null, settings: []
          }
        }
      }
    });
    await cleanlyPaused.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const pausedChip = summaryChip(cleanlyPaused.dom.window.document, 'Chrome privacy hardening');
    assert.strictEqual(pausedChip.querySelector('.health-summary-chip__value').textContent, 'Paused');
    assert.ok(pausedChip.classList.contains('health-summary-chip--disabled'));
  });

  await t.test('health panel loads once on settings init and refresh button reloads it', async () => {
    const harness = createSettingsHarness();

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.strictEqual(countMessages(harness.messages, 'HEALTH_GET'), 1);

    const refreshButton = harness.dom.window.document.querySelector('#refreshHealthBtn');
    assert.ok(refreshButton);
    refreshButton.click();
    await settleDomAsyncWork();

    assert.strictEqual(countMessages(harness.messages, 'HEALTH_GET'), 2);
  });

  await t.test('storage stats changes refresh stats without invoking health diagnostics', async () => {
    const harness = createSettingsHarness();

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.strictEqual(harness.getStorageChangeListenerCount(), 2);
    const healthBefore = countMessages(harness.messages, 'HEALTH_GET');
    const statsBefore = countMessages(harness.messages, 'STATS_GET');

    await harness.emitStorageChange({ statsV2: { oldValue: {}, newValue: {} } }, 'local');

    assert.strictEqual(countMessages(harness.messages, 'STATS_GET'), statsBefore + 1);
    assert.strictEqual(countMessages(harness.messages, 'HEALTH_GET'), healthBefore);
  });

  await t.test('storage settings changes do not invoke health diagnostics', async () => {
    const harness = createSettingsHarness();

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const healthBefore = countMessages(harness.messages, 'HEALTH_GET');
    const changes = {
      config: { oldValue: {}, newValue: {} },
      subscriptions: { oldValue: [], newValue: [] },
      appliedNetworkRuleCount: { oldValue: 0, newValue: 1 },
      localCosmeticRules: { oldValue: [], newValue: [] },
      subscriptionCosmeticRules: { oldValue: [], newValue: [] },
      subscriptionScriptletRules: { oldValue: [], newValue: [] },
      proxyConfigs: { oldValue: [], newValue: [] },
      whitelist: { oldValue: [], newValue: [] },
      fprWhitelist: { oldValue: [], newValue: [] }
    };

    for (const [key, change] of Object.entries(changes)) {
      await harness.emitStorageChange({ [key]: change }, 'local');
      assert.strictEqual(countMessages(harness.messages, 'HEALTH_GET'), healthBefore, key);
    }
  });

  await t.test('open settings syncs config toggles and local zapper rules on storage changes without invoking health diagnostics', async () => {
    let localZapperRules = [];
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: { enabled: true, cosmetic: true, acceleration: false, accelerationSpeed: 8 },
        ZAPPER_RULES_GET: () => ({ rules: localZapperRules })
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const healthBefore = countMessages(harness.messages, 'HEALTH_GET');
    assert.strictEqual(doc.querySelector('#toggleEnabled').checked, true);
    assert.strictEqual(doc.querySelector('#toggleCosmetic').checked, true);

    await harness.emitStorageChange({
      config: {
        oldValue: { enabled: true, cosmetic: true, acceleration: false, accelerationSpeed: 8 },
        newValue: { enabled: false, cosmetic: true, acceleration: true, accelerationSpeed: 12 }
      }
    }, 'local');

    assert.strictEqual(doc.querySelector('#toggleEnabled').checked, false);
    assert.strictEqual(doc.querySelector('#toggleCosmetic').checked, false);

    await harness.emitStorageChange({
      config: {
        oldValue: { enabled: false, cosmetic: true, acceleration: true, accelerationSpeed: 12 },
        newValue: { enabled: true, cosmetic: false, acceleration: true, accelerationSpeed: 12 }
      }
    }, 'local');

    assert.strictEqual(doc.querySelector('#toggleEnabled').checked, true);
    assert.strictEqual(doc.querySelector('#toggleCosmetic').checked, false);
    assert.strictEqual(doc.querySelector('#toggleAcceleration').checked, true);
    assert.ok(doc.querySelector('.speed-btn[data-speed="12"]').classList.contains('active'));

    localZapperRules = [{
      id: 'zap_live_1',
      domain: 'example.com',
      selector: '#banner-ad',
      enabled: true,
      createdAt: 1700000000000
    }];
    await harness.emitStorageChange({
      localCosmeticRules: { oldValue: [], newValue: localZapperRules }
    }, 'local');

    assert.match(doc.querySelector('#localZapperRules').textContent, /#banner-ad/);
    assert.strictEqual(doc.querySelector('#zapperRuleCount').textContent, '1');
    assert.strictEqual(countMessages(harness.messages, 'HEALTH_GET'), healthBefore);
  });

  await t.test('health panel surfaces Allow User Scripts diagnostic', async () => {
    const harness = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          overall: {
            status: 'degraded',
            issues: [{
              severity: 'warning',
              area: 'scriptlets',
              message: 'Scriptlet protection unavailable. Enable Allow User Scripts for this extension in Chrome extension details; 1 subscription scriptlet rule cannot be registered until then.',
              action: 'Open Chrome extension details and enable Allow User Scripts.'
            }]
          },
          manifest: { version: '1.0.1', minimumChromeVersion: '120' },
          master: { enabled: true, networkBlocking: true },
          dnr: { enabledStaticRulesets: ['a'], expectedStaticRulesets: ['a'], staticRulesetsOk: true, appliedNetworkRuleCount: 12, whitelistRuleCount: 0 },
          subscriptions: { enabled: 1, total: 1, appliedNetwork: 12, cosmetic: 4, scriptlet: 1, withErrors: 0 },
          scriptlets: {
            apiAvailable: false,
            registeredUserScriptCount: null,
            storedRuleCount: 1,
            registrationStatus: 'unavailable',
            error: null
          },
          cosmetic: { subscriptionCosmeticRuleCount: 4, enabledLocalZapperRuleCount: 0, localZapperRuleCount: 0 },
          proxy: { configuredCount: 0, acceptedCount: 0, routedDomainCount: 0, globalProxyEnabled: false, globalProxyConfigured: false },
          webrtc: { available: true, mode: 'auto', protected: true },
          requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const bodyText = harness.dom.window.document.querySelector('#healthPanelBody').textContent;

    assert.match(bodyText, /UserScripts API\s*Unavailable/i);
    assert.match(bodyText, /Registered scripts\s*Unavailable/i);
    assert.match(bodyText, /Enable Allow User Scripts/i);
    assert.match(bodyText, /Chrome extension details/i);
  });

  await t.test('health panel reports Tracking URL Cleanup when its DNR rule is missing', async () => {
    const harness = createSettingsHarness({
      responses: {
        HEALTH_GET: {
          overall: {
            status: 'degraded',
            issues: [{
              severity: 'warning',
              area: 'trackingUrlCleanup',
              message: 'Tracking URL Cleanup is enabled but its DNR redirect rule is not registered.',
              action: 'Reload the extension, or turn Tracking URL Cleanup off and on.'
            }]
          },
          manifest: { version: '1.0.1', minimumChromeVersion: '120' },
          master: { enabled: true, networkBlocking: true, trackingUrlCleanup: true },
          dnr: {
            enabledStaticRulesets: ['a'],
            expectedStaticRulesets: ['a'],
            staticRulesetsOk: true,
            appliedNetworkRuleCount: 12,
            whitelistRuleCount: 0,
            trackingUrlCleanupRuleCount: 0,
            trackingUrlCleanupActive: false
          },
          subscriptions: { enabled: 1, total: 1, appliedNetwork: 12, cosmetic: 4, scriptlet: 0, withErrors: 0 },
          scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 0 },
          cosmetic: { subscriptionCosmeticRuleCount: 4, enabledLocalZapperRuleCount: 0, localZapperRuleCount: 0 },
          proxy: { configuredCount: 0, acceptedCount: 0, routedDomainCount: 0, globalProxyEnabled: false, globalProxyConfigured: false },
          webrtc: { available: true, mode: 'auto', protected: true },
          requestLog: { available: true, entryCount: 0, maxEntries: 200, note: '' }
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const bodyText = harness.dom.window.document.querySelector('#healthPanelBody').textContent;
    assert.match(bodyText, /Tracking URL cleanup\s*Not registered/i);
    assert.match(bodyText, /DNR redirect rule is not registered/i);
  });

  await t.test('stats skeleton is replaced on success and on unavailable response', async () => {
    const success = createSettingsHarness();
    await success.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.ok(success.messages.some(message => message.type === 'STATS_GET' && !message.options?.summaryOnly));
    assert.strictEqual(success.dom.window.document.querySelector('#cardNetwork .stat-hero-skeleton'), null);
    assert.strictEqual(success.dom.window.document.querySelector('#statProtectionEvents').textContent, '42');
    assert.match(success.dom.window.document.querySelector('#statisticsTopCards').textContent, /42/);
    assert.strictEqual(success.dom.window.document.querySelector('#statisticsTopCards .skeleton-card'), null);
    assert.match(success.dom.window.document.querySelector('#statisticsTopCards').textContent, /Total Protection Events/);
    assert.match(success.dom.window.document.querySelector('#statisticsTopCards').textContent, /Scriptlet Runs/);
    assert.match(success.dom.window.document.querySelector('#statisticsTopCards').textContent, /Network Actions/);
    assert.match(success.dom.window.document.querySelector('#statsRangeSummary').textContent, /Today \(UTC\)/);
    assert.match(success.dom.window.document.querySelector('#statsSitesList').textContent, /Allow-rule matches/);
    assert.match(success.dom.window.document.querySelector('#statisticsPanel').textContent, /Daily history retention/);
    assert.strictEqual(success.dom.window.document.querySelector('#statsModeSelect').disabled, false);

    const failure = createSettingsHarness({ responses: { STATS_GET: null } });
    await failure.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.strictEqual(failure.dom.window.document.querySelector('#cardNetwork .stat-hero-skeleton'), null);
    assert.strictEqual(failure.dom.window.document.querySelector('#statProtectionEvents').textContent, '0');
    assert.strictEqual(failure.dom.window.document.querySelector('#statisticsTopCards .skeleton-card'), null);
    assert.match(failure.dom.window.document.querySelector('#statsSitesList').textContent, /No stats available/);
    assert.strictEqual(failure.dom.window.document.querySelector('#statsModeSelect').disabled, true);
  });

  await t.test('config-backed toggles stay pending until CONFIG_GET resolves', async () => {
    const pendingConfig = deferred();
    const harness = createSettingsHarness({ pending: { CONFIG_GET: pendingConfig } });

    const initPromise = harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork(2);

    assert.strictEqual(harness.dom.window.document.querySelector('#toggleEnabled').disabled, true);
    assert.ok(harness.dom.window.document.querySelector('#toggleNetwork').classList.contains('control-pending'));
    assert.match(harness.dom.window.document.querySelector('#protectionStatusText').textContent, /Loading protection/);

    pendingConfig.resolve({ enabled: true, networkBlocking: false, acceleration: true, accelerationSpeed: 12 });
    await initPromise;
    await settleDomAsyncWork();

    assert.strictEqual(harness.dom.window.document.querySelector('#toggleEnabled').disabled, false);
    assert.strictEqual(harness.dom.window.document.querySelector('#toggleNetwork').checked, false);
    assert.strictEqual(harness.dom.window.document.querySelector('#toggleAcceleration').checked, true);
    assert.strictEqual(harness.dom.window.document.querySelector('#toggleQuietConsole').checked, false);
    assert.ok(harness.dom.window.document.querySelector('.speed-btn[data-speed="12"]').classList.contains('active'));
    assert.strictEqual(harness.dom.window.document.querySelector('#protectionStatusText').textContent, 'Protection on');
    assert.strictEqual(harness.dom.window.document.querySelector('#cardNetwork .stat-hero-skeleton'), null);
  });

  await t.test('quiet console toggle persists to config', async () => {
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: {
          enabled: true,
          networkBlocking: true,
          quietConsole: false
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const toggle = harness.dom.window.document.querySelector('#toggleQuietConsole');
    assert.ok(toggle);
    assert.strictEqual(toggle.checked, false);

    toggle.checked = true;
    toggle.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.ok(harness.messages.some(message =>
      message.type === 'CONFIG_SET' &&
      message.config?.quietConsole === true
    ));
  });

  await t.test('quiet console toggle is independent from master protection', async () => {
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: {
          enabled: false,
          networkBlocking: true,
          quietConsole: true
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const master = harness.dom.window.document.querySelector('#toggleEnabled');
    const quiet = harness.dom.window.document.querySelector('#toggleQuietConsole');
    assert.strictEqual(master.checked, false);
    assert.strictEqual(quiet.checked, true);

    harness.messages.length = 0;
    quiet.checked = false;
    quiet.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.ok(harness.messages.some(message =>
      message.type === 'CONFIG_SET' &&
      message.config?.quietConsole === false &&
      !Object.prototype.hasOwnProperty.call(message.config, 'enabled')
    ));
    assert.strictEqual(master.checked, false);
  });

  await t.test('stale master CONFIG_GET refresh does not overwrite concurrent sub-toggle state', async () => {
    let configGetCalls = 0;
    const delayedRefreshGet = deferred();
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: () => {
          configGetCalls++;
          if (configGetCalls === 1) {
            return { enabled: false, networkBlocking: true, cosmetic: true, quietConsole: true };
          }
          // Return pre-toggle snapshot out-of-order after concurrent quietConsole change
          return delayedRefreshGet.promise;
        },
        CONFIG_SET: { ok: true }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const master = doc.querySelector('#toggleEnabled');
    const quiet = doc.querySelector('#toggleQuietConsole');
    const cosmetic = doc.querySelector('#toggleCosmetic');

    // 1. User enables master switch; CONFIG_SET finishes, post-set CONFIG_GET stays in flight
    master.checked = true;
    master.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork(10);

    // 2. Concurrent click turns Quiet Console off while master's CONFIG_GET is still pending
    quiet.checked = false;
    quiet.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork(10);

    // 3. Stale CONFIG_GET (quietConsole: true, cosmetic: true) resolves after sub-toggle settled
    delayedRefreshGet.resolve({ enabled: true, networkBlocking: true, cosmetic: true, quietConsole: true });
    await settleDomAsyncWork(20);

    assert.strictEqual(master.checked, true);
    assert.strictEqual(cosmetic.checked, true);
    assert.strictEqual(quiet.checked, false);
  });

  await t.test('settings import keeps acceleration speed controls disabled when imported config omits acceleration', async () => {
    let importedConfig = { enabled: false, acceleration: true, accelerationSpeed: 12 };
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: () => ({ ...importedConfig }),
        CONFIG_IMPORT: () => {
          importedConfig = { enabled: true, accelerationSpeed: 8 };
          return { ok: true, imported: { configKeys: 2 } };
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const fileInput = doc.querySelector('#importConfigFile');
    const payload = JSON.stringify({
      schema: 'chroma-settings',
      version: 1,
      config: { enabled: true }
    });
    Object.defineProperty(fileInput, 'files', {
      value: [{ size: payload.length, text: async () => payload }],
      configurable: true
    });
    fileInput.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork(40);

    assert.strictEqual(doc.querySelector('#settingsBackupStatus').textContent, 'Settings imported.');
    assert.strictEqual(doc.querySelector('#toggleAcceleration').checked, false);
    assert.strictEqual(doc.querySelector('#speedSelectorRow').classList.contains('disabled'), true);
    assert.strictEqual(doc.querySelector('.speed-btn').disabled, true);
  });

  await t.test('settings config null keeps controls disabled and shows an error', async () => {
    const harness = createSettingsHarness({ responses: { CONFIG_GET: null } });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    assert.strictEqual(harness.dom.window.document.querySelector('#toggleEnabled').disabled, true);
    assert.strictEqual(harness.dom.window.document.querySelector('#toggleNetwork').disabled, true);
    assert.strictEqual(harness.dom.window.document.querySelector('#cardNetwork .stat-hero-skeleton'), null);
    assert.strictEqual(harness.dom.window.document.querySelector('#protectionStatusText').textContent, 'Protection unavailable');
    assert.match(harness.dom.window.document.querySelector('.hydration-error--inline').textContent, /Settings are unavailable/);
    [
      'healthPanelBody',
      'statisticsTopCards',
      'statsRangeSummary',
      'statsSitesList',
      'statsRulesList',
      'statsTimelineList',
      'statsEventsList',
      'subscriptionList',
      'proxyRouterContainer',
      'localZapperRules'
    ].forEach(id => {
      const section = harness.dom.window.document.getElementById(id);
      assert.ok(section, `${id} should exist`);
      assert.strictEqual(section.querySelector('.skeleton-row, .skeleton-card, .skeleton-grid'), null, `${id} should not keep skeletons`);
      assert.match(section.textContent, /Unavailable until the extension background responds/);
    });
    assert.strictEqual(harness.messages.some(message => message.type === 'STATS_GET'), false);
  });

  await t.test('mutating toggles roll back when background writes fail', async () => {
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: {
          enabled: true,
          networkBlocking: true,
          acceleration: false,
          cosmetic: true,
          fingerprintRandomization: true
        },
        CONFIG_SET: { ok: false, error: 'write failed' },
        WHITELIST_ADD: { ok: false, error: 'write failed' },
        FPR_WHITELIST_ADD: { ok: false, error: 'write failed' }
      }
    });
    const reloads = [];
    harness.sandbox.chrome.tabs.reload = id => reloads.push(id);

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const acceleration = harness.dom.window.document.querySelector('#toggleAcceleration');
    acceleration.checked = true;
    acceleration.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(acceleration.checked, false);

    const master = harness.dom.window.document.querySelector('#toggleEnabled');
    master.checked = false;
    master.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(master.checked, true);
    assert.strictEqual(harness.dom.window.document.querySelector('#toggleNetwork').checked, true);

    assert.strictEqual(harness.dom.window.document.querySelector('#toggleWhitelist'), null);
    assert.match(harness.dom.window.document.querySelector('#protectionFeedback').textContent, /Could not save/);
    assert.match(acceleration.closest('.toggle-row').textContent, /Could not save/);

    const popup = createSettingsHarness({
      url: 'chrome-extension://test/ui/popup.html',
      responses: {
        CONFIG_GET: { enabled: true, fingerprintRandomization: true },
        WHITELIST_ADD: { ok: false },
        FPR_WHITELIST_ADD: { ok: false }
      }
    });
    popup.sandbox.chrome.tabs.reload = id => reloads.push(id);
    await popup.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const whitelist = popup.dom.window.document.querySelector('#toggleWhitelist');
    whitelist.checked = true;
    whitelist.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(whitelist.checked, false);

    const fprWhitelist = popup.dom.window.document.querySelector('#toggleFprWhitelist');
    fprWhitelist.checked = true;
    fprWhitelist.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(fprWhitelist.checked, false);
    assert.deepStrictEqual(reloads, []);
  });

  await t.test('subscription controls roll back or stay visible when writes fail', async () => {
    const harness = createSettingsHarness({
      responses: {
        SUBSCRIPTION_GET: [{
          id: 'custom_test',
          name: 'Custom Test',
          url: 'https://lists.example/test.txt',
          enabled: true,
          isCustom: true,
          lastUpdated: 0,
          ruleCount: { network: 10, cosmetic: 0, scriptlet: 0 },
          compatibility: { translatedRegexFilter: 6, unsupportedUrlFilter: 1 }
        }],
        SUBSCRIPTION_SET: { ok: false, error: 'write failed' },
        SUBSCRIPTION_REMOVE: { ok: false, error: 'remove failed' }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const descTexts = Array.from(harness.dom.window.document.querySelectorAll('#subscriptionList .desc'))
      .map(node => node.textContent);
    assert.ok(descTexts.includes('Network compatibility: 6 translated \u00b7 1 parser-skipped'));

    const toggle = harness.dom.window.document.querySelector('.sub-toggle');
    toggle.checked = false;
    toggle.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    const rehydratedToggle = harness.dom.window.document.querySelector('.sub-toggle');
    assert.strictEqual(rehydratedToggle.checked, true);
    assert.strictEqual(rehydratedToggle.disabled, false);

    const deleteBtn = harness.dom.window.document.querySelector('.sub-delete-btn');
    deleteBtn.dispatchEvent(new harness.dom.window.Event('click', { bubbles: true }));
    await settleDomAsyncWork();

    const rehydratedDelete = harness.dom.window.document.querySelector('.sub-delete-btn');
    assert.strictEqual(rehydratedDelete.disabled, false);
    assert.ok(harness.dom.window.document.querySelector('.sub-toggle'));
  });

  await t.test('subscription UI distinguishes committed counts, compatibility skips, and pending removal', async () => {
    const subscriptions = [
      {
        id: 'legacy-regex',
        name: 'Legacy regex',
        enabled: true,
        version: 'new-version',
        ruleCount: { network: 0, cosmetic: 0, scriptlet: 0 },
        compatibility: { translatedRegexFilter: 1, unsupportedUrlFilter: 2 },
        lastError: 'old copied DNR error',
        lastErrorScope: 'legacy'
      },
      {
        id: 'pending-remove',
        name: 'Pending removal',
        enabled: true,
        isCustom: true,
        pendingRemoval: true,
        version: 'v1',
        ruleCount: { network: 4, cosmetic: 0, scriptlet: 0 }
      }
    ];
    const harness = createSettingsHarness({
      storage: {
        config: { enabled: true, networkBlocking: true },
        appliedNetworkStateVersion: 1,
        appliedNetworkRuleCount: 13,
        appliedNetworkRulesPerSub: { 'legacy-regex': 9, 'pending-remove': 4 },
        subscriptionNetworkRuntime: {
          schemaVersion: 1,
          protectionActive: true,
          appliedTotal: 13,
          perSub: {
            'legacy-regex': {
              sourceVersion: 'old-version',
              appliedNetworkRuleCount: 9,
              browserUnsupportedRegexRuleCount: 1,
              regexQuotaTrimCount: 0,
              budgetTrimCount: 0
            },
            'pending-remove': {
              sourceVersion: 'v1',
              appliedNetworkRuleCount: 4
            }
          }
        },
        healthDiagnostics: { dnrState: { severity: 'error' } }
      },
      responses: { SUBSCRIPTION_GET: subscriptions }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const text = harness.dom.window.document.querySelector('#subscriptionList').textContent;
    assert.match(text, /9 \/ 0 network/);
    assert.match(text, /1 unsupported by this browser/);
    assert.match(text, /2 parser-skipped/);
    assert.match(text, /Update pending .* previous network version remains active/);
    assert.match(text, /Previous error: old copied DNR error/);
    assert.match(text, /Removal pending .* 4 network rules are still active/);
    assert.match(text, /Per-list counts show the last recorded browser state/);

    const pendingRow = Array.from(harness.dom.window.document.querySelectorAll('#subscriptionList .toggle-row'))
      .find(row => row.textContent.includes('Pending removal'));
    assert.strictEqual(pendingRow.querySelector('.sub-toggle').disabled, true);
    assert.strictEqual(pendingRow.querySelector('.sub-refresh-btn').disabled, true);
    assert.strictEqual(pendingRow.querySelector('.sub-delete-btn').textContent, 'Retry');
  });

  await t.test('a failed atomic disable rehydrates requested state while showing committed rules', async () => {
    let enabled = true;
    const harness = createSettingsHarness({
      storage: {
        config: { enabled: true, networkBlocking: true },
        appliedNetworkStateVersion: 1,
        appliedNetworkRuleCount: 10,
        appliedNetworkRulesPerSub: { 'sub-a': 10 },
        subscriptionNetworkRuntime: {
          schemaVersion: 1,
          protectionActive: true,
          appliedTotal: 10,
          perSub: {
            'sub-a': { sourceVersion: 'v1', appliedNetworkRuleCount: 10 }
          }
        },
        healthDiagnostics: { dnrState: { severity: 'error' } }
      },
      responses: {
        SUBSCRIPTION_GET: () => [{
          id: 'sub-a',
          name: 'Sub A',
          enabled,
          version: 'v1',
          ruleCount: { network: 10, cosmetic: 0, scriptlet: 0 }
        }],
        SUBSCRIPTION_SET: msg => {
          enabled = msg.enabled;
          return { ok: true, requestedEnabled: enabled, networkApplied: false, networkRuntimeRetained: true };
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const toggle = harness.dom.window.document.querySelector('.sub-toggle');
    toggle.checked = false;
    toggle.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    const rehydrated = harness.dom.window.document.querySelector('.sub-toggle');
    const text = harness.dom.window.document.querySelector('#subscriptionList').textContent;
    assert.strictEqual(rehydrated.checked, false);
    assert.strictEqual(rehydrated.disabled, false);
    assert.match(text, /10 \/ 10 network/);
    assert.match(text, /Disable pending .* 10 network rules are still active/);
  });

  await t.test('local zapper controls roll back or stay visible when writes fail', async () => {
    const harness = createSettingsHarness({
      responses: {
        ZAPPER_RULES_GET: {
          rules: [{
            id: 'zapper_abc',
            domain: 'example.com',
            selector: '.ad-slot',
            enabled: true,
            createdAt: Date.now()
          }]
        },
        ZAPPER_RULE_SET: { ok: false, error: 'write failed' },
        ZAPPER_RULE_REMOVE: { ok: false, error: 'delete failed' }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const toggle = harness.dom.window.document.querySelector('.zapper-rule-toggle');
    toggle.checked = false;
    toggle.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(toggle.checked, true);
    assert.strictEqual(toggle.disabled, false);

    const deleteBtn = harness.dom.window.document.querySelector('.zapper-rule-delete');
    deleteBtn.dispatchEvent(new harness.dom.window.Event('click', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(deleteBtn.disabled, false);
    assert.match(deleteBtn.title, /failed/i);
    assert.ok(harness.dom.window.document.querySelector('.zapper-rule-toggle'));
  });

  await t.test('initSharedUI does not await slow settings section hydration', async () => {
    const slow = {
      STATS_GET: deferred(),
      HEALTH_GET: deferred(),
      SUBSCRIPTION_GET: deferred(),
      USER_SCRIPTLETS_GET: deferred(),
      PROXY_CONFIG_GET: deferred(),
      ZAPPER_RULES_GET: deferred()
    };
    const harness = createSettingsHarness({ pending: slow });

    await harness.sandbox.ChromaApp.initSharedUI();

    assert.ok(harness.messages.some(message => message.type === 'STATS_GET'));
    assert.ok(harness.messages.some(message => message.type === 'HEALTH_GET'));
    assert.ok(harness.messages.some(message => message.type === 'SUBSCRIPTION_GET'));
    assert.ok(harness.messages.some(message => message.type === 'USER_SCRIPTLETS_GET'));
    assert.ok(harness.messages.some(message => message.type === 'PROXY_CONFIG_GET'));
    assert.ok(harness.messages.some(message => message.type === 'ZAPPER_RULES_GET'));
    assert.ok(harness.dom.window.document.querySelector('#statisticsTopCards .skeleton-card'));
    assert.strictEqual(harness.dom.window.document.querySelector('#userScriptletRulesText').readOnly, true);
    assert.strictEqual(harness.dom.window.document.querySelector('#saveUserScriptletRulesBtn').disabled, true);
    assert.strictEqual(harness.dom.window.document.querySelector('#userScriptletRulesStatus').textContent, 'Loading rules...');

    slow.STATS_GET.resolve(null);
    slow.HEALTH_GET.resolve(null);
    slow.SUBSCRIPTION_GET.resolve([]);
    slow.USER_SCRIPTLETS_GET.resolve({
      sources: [],
      ruleText: '',
      parsedRuleCount: 0,
      availableResourceNames: []
    });
    slow.PROXY_CONFIG_GET.resolve([]);
    slow.ZAPPER_RULES_GET.resolve({ rules: [] });
  });

  await t.test('settings proxy hash scrolls proxy header after synchronous shell render', async () => {
    const harness = createSettingsHarness({ url: 'chrome-extension://test/ui/settings.html#proxySection' });
    await harness.sandbox.ChromaApp.initSharedUI();
    const section = harness.dom.window.document.querySelector('#proxySection');
    let scrollOptions = null;
    section.scrollIntoView = options => {
      scrollOptions = options;
    };

    harness.sandbox.ChromaApp.scrollToProxyHash();
    await settleDomAsyncWork();

    assert.strictEqual(scrollOptions?.behavior, 'smooth');
    assert.strictEqual(scrollOptions?.block, 'start');
  });

  await t.test('settings proxy hash ignores requestAnimationFrame timestamps', async () => {
    const harness = createSettingsHarness({ url: 'chrome-extension://test/ui/settings.html#proxySection' });
    await harness.sandbox.ChromaApp.initSharedUI();
    const section = harness.dom.window.document.querySelector('#proxySection');
    let scrollOptions = null;
    section.scrollIntoView = options => {
      scrollOptions = options;
    };
    harness.sandbox.requestAnimationFrame = callback => {
      callback(83.1);
    };

    harness.sandbox.ChromaApp.scrollToProxyHash();

    assert.strictEqual(scrollOptions?.behavior, 'smooth');
    assert.strictEqual(scrollOptions?.block, 'start');
  });

  await t.test('settings proxy hash still supports legacy proxy hash', async () => {
    const harness = createSettingsHarness({ url: 'chrome-extension://test/ui/settings.html#proxy' });
    await harness.sandbox.ChromaApp.initSharedUI();
    const section = harness.dom.window.document.querySelector('#proxySection');
    let scrolled = false;
    section.scrollIntoView = () => {
      scrolled = true;
    };

    harness.sandbox.ChromaApp.scrollToProxyHash();
    await settleDomAsyncWork();

    assert.strictEqual(scrolled, true);
  });

  await t.test('settings proxy hash scrolls proxy header again after proxy hydration', async () => {
    const slow = { PROXY_CONFIG_GET: deferred() };
    const harness = createSettingsHarness({
      url: 'chrome-extension://test/ui/settings.html#proxySection',
      pending: slow
    });
    await harness.sandbox.ChromaApp.initSharedUI();
    const section = harness.dom.window.document.querySelector('#proxySection');
    const scrollBlocks = [];
    section.scrollIntoView = options => {
      scrollBlocks.push(options?.block);
    };
    slow.PROXY_CONFIG_GET.resolve([]);
    await settleDomAsyncWork();

    assert.ok(scrollBlocks.includes('start'));
  });

  await t.test('settings proxy hash keeps realigning proxy header after delayed layout growth', async () => {
    const harness = createSettingsHarness({ url: 'chrome-extension://test/ui/settings.html#proxySection' });
    await harness.sandbox.ChromaApp.initSharedUI();
    const section = harness.dom.window.document.querySelector('#proxySection');
    const scrollCalls = [];
    section.scrollIntoView = options => {
      scrollCalls.push(options);
    };

    harness.sandbox.ChromaApp.scrollToProxyHash();
    await new Promise(resolve => setTimeout(resolve, 180));

    assert.strictEqual(scrollCalls.at(-1)?.behavior, 'auto');
    assert.strictEqual(scrollCalls.at(-1)?.block, 'start');
  });

  await t.test('settings labels activate controls once and forms have persistent names', async () => {
    const harness = createSettingsHarness();
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const doc = harness.dom.window.document;
    const network = doc.querySelector('#toggleNetwork');
    const previous = network.checked;
    harness.messages.length = 0;
    doc.querySelector('label[for="toggleNetwork"]').click();
    await settleDomAsyncWork();
    assert.strictEqual(network.checked, !previous);
    assert.strictEqual(countMessages(harness.messages, 'CONFIG_SET'), 1);
    assert.ok(doc.querySelector('#statsSection h2'));
    assert.strictEqual(doc.querySelector('#toggleWhitelist'), null);
    assert.strictEqual(doc.querySelector('#toggleFprWhitelist'), null);
    assert.strictEqual(doc.querySelector('#statisticsPanel #exportConfigJson'), null);
    assert.ok(doc.querySelector('.settings-backup #exportConfigJson'));
    for (const id of ['statsModeSelect', 'statsRetentionSelect', 'newSubName', 'newSubUrl', 'newUserScriptletSourceName', 'newUserScriptletSourceUrl', 'userScriptletRulesText']) {
      const control = doc.getElementById(id);
      assert.ok([...control.labels].some(label => label.textContent.trim()), `${id} needs a persistent label`);
    }
    assert.strictEqual(doc.querySelector('#logToggleRow').tagName, 'BUTTON');
    assert.strictEqual(doc.querySelector('#logToggleRow button'), null);
    assert.strictEqual(doc.querySelectorAll('#zapperRulesSection .section-guide-link').length, 1);
    assert.strictEqual(doc.querySelector('#zapperEmptyState .section-guide-link'), null);
    assert.strictEqual(doc.querySelectorAll('#proxyRouterContainer button').length, 0);
    assert.strictEqual(doc.querySelectorAll('#userScriptletSourceList .settings-empty-state button').length, 0);
  });

  await t.test('Spotify has an independent labeled toggle with persisted true and false values', async () => {
    for (const saved of [true, false, undefined]) {
      const config = { enabled: true, stripping: false };
      if (saved !== undefined) config.spotifyAdBlocking = saved;
      const harness = createSettingsHarness({ responses: { CONFIG_GET: config } });
      await harness.sandbox.ChromaApp.initSharedUI();
      await settleDomAsyncWork();
      const doc = harness.dom.window.document;
      const spotify = doc.querySelector('#toggleSpotifyAdBlocking');
      assert.strictEqual(spotify.checked, saved ?? false);
      assert.strictEqual(spotify.closest('.protection-group').querySelector('h3').textContent, 'Spotify');
      doc.querySelector('label[for="toggleSpotifyAdBlocking"]').click();
      await settleDomAsyncWork();
      const update = harness.messages.filter(message => message.type === 'CONFIG_SET').at(-1);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(update.config)), { spotifyAdBlocking: !(saved ?? false) });
      assert.strictEqual(doc.querySelector('#toggleStripping').checked, false);
      const spotifyValue = spotify.checked;
      doc.querySelector('label[for="toggleStripping"]').click();
      await settleDomAsyncWork();
      assert.strictEqual(spotify.checked, spotifyValue);
    }
  });

  await t.test('Spotify toggle restores its saved state when a pending save fails', async () => {
    const write = deferred();
    const harness = createSettingsHarness({ responses: {
      CONFIG_GET: { enabled: true, stripping: false, spotifyAdBlocking: true },
      CONFIG_SET: () => write.promise
    } });
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const doc = harness.dom.window.document;
    const spotify = doc.querySelector('#toggleSpotifyAdBlocking');
    doc.querySelector('label[for="toggleSpotifyAdBlocking"]').click();
    await settleDomAsyncWork();
    assert.strictEqual(spotify.disabled, true);
    write.resolve({ ok: false, error: 'Could not save settings' });
    await settleDomAsyncWork();
    assert.strictEqual(spotify.disabled, false);
    assert.strictEqual(spotify.checked, true);
    assert.strictEqual(doc.querySelector('#toggleStripping').checked, false);
    assert.match(spotify.closest('.toggle-row').textContent, /Could not save/);
  });

  await t.test('acceleration controls disable unavailable actions and restore failed selections', async () => {
    const write = deferred();
    let writes = 0;
    const harness = createSettingsHarness({ responses: {
      CONFIG_GET: { enabled: true, acceleration: false, accelerationSpeed: 8 },
      CONFIG_SET: () => ++writes === 1 ? write.promise : { ok: false }
    } });
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const doc = harness.dom.window.document;
    const speed = doc.querySelector('[data-speed="12"]');
    assert.strictEqual(speed.disabled, true);
    speed.click();
    assert.strictEqual(writes, 0);
    doc.querySelector('label[for="toggleAcceleration"]').click();
    await settleDomAsyncWork();
    assert.strictEqual(speed.disabled, true, 'speed stays disabled while activation is saving');
    write.resolve({ ok: true });
    await settleDomAsyncWork();
    assert.strictEqual(speed.disabled, false);
    speed.click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.querySelector('[data-speed="8"]').getAttribute('aria-pressed'), 'true');
    assert.strictEqual(speed.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(speed.disabled, false);
    assert.match(doc.querySelector('#toggleAcceleration').closest('.toggle-row').textContent, /Could not save/);
  });

  await t.test('all statistics reset actions require confirmation and use explicit scopes', async () => {
    let allow = false;
    const prompts = [];
    const harness = createSettingsHarness({ confirm: text => { prompts.push(text); return allow; } });
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const doc = harness.dom.window.document;
    assert.strictEqual(doc.querySelector('#resetStats'), null);
    for (const id of ['resetAllStats', 'resetSiteStats', 'resetRequestLogOnly']) doc.getElementById(id).click();
    await settleDomAsyncWork();
    assert.strictEqual(countMessages(harness.messages, 'STATS_RESET'), 0);
    assert.strictEqual(prompts.length, 3);
    assert.match(prompts[1], /all sites/);
    allow = true;
    for (const id of ['resetAllStats', 'resetSiteStats', 'resetRequestLogOnly']) doc.getElementById(id).click();
    await settleDomAsyncWork();
    assert.deepStrictEqual(harness.messages.filter(msg => msg.type === 'STATS_RESET').map(msg => msg.scope), ['all', 'sites', 'debugLog']);
  });

  await t.test('clearing request log refreshes summary and expanded entries, respects freeze on passive updates, and preserves state on failed resets', async () => {
    const initialEntries = [
      { ts: Date.now() - 5000, url: 'https://ads.example.com/tracker.js', rt: 'script' },
      { ts: Date.now() - 2000, url: 'https://pixel.example.org/beacon.png', rt: 'image' }
    ];
    let logEntries = initialEntries.slice();
    let nextResetResponse = { ok: true };

    const harness = createSettingsHarness({
      confirm: () => true,
      responses: {
        LOG_GET: () => logEntries.slice(),
        STATS_RESET: msg => {
          if (msg.scope === 'debugLog' && nextResetResponse.ok !== false) {
            logEntries = [];
          }
          return nextResetResponse;
        }
      }
    });
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '2');
    assert.strictEqual(doc.getElementById('logTypeCount').textContent, '2');
    assert.ok(doc.getElementById('requestLogSummary').classList.contains('has-entries'));

    doc.getElementById('logToggleRow').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 2);

    // Failed STATS_RESET must leave existing rendered entries untouched without extra LOG_GET.
    const logGetsBeforeFailure = countMessages(harness.messages, 'LOG_GET');
    nextResetResponse = { ok: false, error: 'Failed' };
    doc.getElementById('resetRequestLogOnly').click();
    await settleDomAsyncWork();
    assert.strictEqual(countMessages(harness.messages, 'LOG_GET'), logGetsBeforeFailure);
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '2');
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 2);

    // Successful STATS_RESET immediately refreshes both summary and expanded entries.
    nextResetResponse = { ok: true };
    doc.getElementById('resetRequestLogOnly').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '0');
    assert.strictEqual(doc.getElementById('logTypeCount').textContent, '0');
    assert.strictEqual(doc.getElementById('logLatestTime').textContent, 'None');
    assert.strictEqual(doc.getElementById('logHeaderDesc').textContent, 'No matched requests buffered');
    assert.strictEqual(doc.getElementById('requestLogSummary').classList.contains('has-entries'), false);
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 0);
    assert.strictEqual(doc.querySelector('#logEntries .log-empty')?.textContent, 'No entries yet.');

    // Unfrozen storage.onChanged refreshes collapsed summary and expanded rows live.
    logEntries = [{ ts: Date.now() - 1000, url: 'https://track.example.net/pixel.js', rt: 'script' }];
    await harness.emitStorageChange({ requestLog: { newValue: logEntries } });
    await settleDomAsyncWork();
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '1');
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 1);

    doc.getElementById('logToggleRow').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.getElementById('logToggleRow').getAttribute('aria-expanded'), 'false');
    logEntries = initialEntries.slice();
    await harness.emitStorageChange({ requestLog: { newValue: logEntries } });
    await settleDomAsyncWork();
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '2');

    // Expand again and freeze: passive requestLog storage changes must not overwrite frozen view.
    doc.getElementById('logToggleRow').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 2);
    doc.getElementById('logFreezeBtn').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.getElementById('logStreamState').textContent, 'Frozen');

    const logGetsWhileFrozen = countMessages(harness.messages, 'LOG_GET');
    logEntries = [];
    await harness.emitStorageChange({ requestLog: { newValue: [] } });
    await settleDomAsyncWork();
    assert.strictEqual(countMessages(harness.messages, 'LOG_GET'), logGetsWhileFrozen);
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '2');
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 2);

    // Explicit clear while frozen still force-refreshes to empty while staying Frozen.
    logEntries = initialEntries.slice();
    doc.getElementById('resetRequestLogOnly').click();
    await settleDomAsyncWork();
    assert.strictEqual(doc.getElementById('logEntryCount').textContent, '0');
    assert.strictEqual(doc.querySelectorAll('#logEntries .log-entry').length, 0);
    assert.strictEqual(doc.querySelector('#logEntries .log-empty')?.textContent, 'No entries yet.');
    assert.strictEqual(doc.getElementById('logStreamState').textContent, 'Frozen');
    assert.strictEqual(doc.getElementById('logFreezeBtn').classList.contains('is-active'), true);
  });

  await t.test('motion preference persists, synchronizes, and rolls back failed saves', async () => {
    const harness = createSettingsHarness({ storage: { uiReduceMotion: true } });
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();
    const doc = harness.dom.window.document;
    const toggle = doc.querySelector('#toggleReduceMotion');
    assert.strictEqual(toggle.checked, true);
    assert.ok(doc.documentElement.classList.contains('reduce-motion'));
    assert.strictEqual(harness.sandbox.ChromaApp.scrollBehavior(), 'instant');
    toggle.click();
    await settleDomAsyncWork();
    assert.strictEqual(harness.storageState.uiReduceMotion, false);
    assert.strictEqual(doc.documentElement.classList.contains('reduce-motion'), false);
    assert.strictEqual(harness.sandbox.ChromaApp.scrollBehavior(), 'smooth');

    await harness.emitStorageChange({ uiReduceMotion: { newValue: true } });
    assert.strictEqual(toggle.checked, true);
    assert.ok(doc.documentElement.classList.contains('reduce-motion'));
    harness.sandbox.chrome.storage.local.set = async () => { throw new Error('Save failed'); };
    toggle.click();
    await settleDomAsyncWork();
    assert.strictEqual(toggle.checked, true);
    assert.strictEqual(toggle.disabled, false);
    assert.match(toggle.closest('.toggle-row').textContent, /Could not save the motion preference/);
  });

  await t.test('animated border glow preference defaults off, persists, synchronizes, and rolls back failed saves', async () => {
    const harness = createSettingsHarness();
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const toggle = doc.querySelector('#toggleAnimatedBorderGlow');
    assert.ok(toggle);
    assert.strictEqual(toggle.checked, false);
    assert.strictEqual(doc.documentElement.classList.contains('animated-border-glow'), false);

    toggle.click();
    await settleDomAsyncWork();
    assert.strictEqual(harness.storageState.uiAnimatedBorderGlow, true);
    assert.strictEqual(doc.documentElement.classList.contains('animated-border-glow'), true);

    await harness.emitStorageChange({ uiAnimatedBorderGlow: { newValue: false } });
    assert.strictEqual(toggle.checked, false);
    assert.strictEqual(doc.documentElement.classList.contains('animated-border-glow'), false);

    harness.sandbox.chrome.storage.local.set = async () => { throw new Error('Save failed'); };
    toggle.click();
    await settleDomAsyncWork();
    assert.strictEqual(toggle.checked, false);
    assert.strictEqual(toggle.disabled, false);
    assert.strictEqual(doc.documentElement.classList.contains('animated-border-glow'), false);
    assert.match(toggle.closest('.toggle-row').textContent, /Could not save the border glow preference/);
  });

  await t.test('reduced-motion navigation avoids animated scrolling', async () => {
    const harness = createSettingsHarness({ url: 'chrome-extension://test/ui/settings.html#proxy' });
    harness.sandbox.matchMedia = () => ({ matches: true });
    await harness.sandbox.ChromaApp.initSharedUI();
    const calls = [];
    harness.dom.window.document.querySelector('#proxySection').scrollIntoView = options => calls.push(options);
    harness.sandbox.ChromaApp.scrollToProxyHash();
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.ok(calls.length);
    assert.ok(calls.every(call => call.behavior === 'instant'));
  });

  await t.test('re-enabling one child toggle after master-off restores preserved toggle states and speed controls', async () => {
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: {
          enabled: true,
          networkBlocking: true,
          cosmetic: true,
          stripping: true,
          hideShorts: false,
          acceleration: true,
          accelerationSpeed: 12,
          suppressWarnings: true
        }
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const master = doc.querySelector('#toggleEnabled');
    const network = doc.querySelector('#toggleNetwork');
    const cosmetic = doc.querySelector('#toggleCosmetic');
    const acceleration = doc.querySelector('#toggleAcceleration');
    const shorts = doc.querySelector('#toggleShorts');
    const speed12 = doc.querySelector('[data-speed="12"]');

    assert.strictEqual(master.checked, true);
    assert.strictEqual(network.checked, true);
    assert.strictEqual(acceleration.checked, true);
    assert.strictEqual(speed12.disabled, false);

    // Turn Master Protection off
    harness.messages.length = 0;
    master.checked = false;
    master.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    assert.strictEqual(master.checked, false);
    assert.strictEqual(network.checked, false);
    assert.strictEqual(cosmetic.checked, false);
    assert.strictEqual(acceleration.checked, false);
    assert.strictEqual(shorts.checked, false);
    assert.strictEqual(speed12.disabled, true);

    // Re-enable master by checking a single child toggle (#toggleShorts)
    harness.messages.length = 0;
    shorts.checked = true;
    shorts.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    const enableMsg = harness.messages.find(msg => msg.type === 'CONFIG_SET');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(enableMsg.config)), {
      hideShorts: true,
      enabled: true
    });
    assert.strictEqual(master.checked, true);
    assert.strictEqual(shorts.checked, true);
    assert.strictEqual(network.checked, true);
    assert.strictEqual(cosmetic.checked, true);
    assert.strictEqual(acceleration.checked, true);
    assert.strictEqual(speed12.disabled, false);
    assert.strictEqual(speed12.getAttribute('aria-pressed'), 'true');

    // Unchecking #toggleShorts must keep Master Protection enabled because preserved toggles are still on
    harness.messages.length = 0;
    shorts.checked = false;
    shorts.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    const disableShortsMsg = harness.messages.find(msg => msg.type === 'CONFIG_SET');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(disableShortsMsg.config)), {
      hideShorts: false
    });
    assert.strictEqual(master.checked, true);
    assert.strictEqual(network.checked, true);
  });

  await t.test('skeleton CSS includes reduced-motion handling', () => {
    assert.match(uiCss, /\.skeleton-line/);
    assert.match(uiCss, /@keyframes skeleton-shimmer/);
    assert.match(uiCss, /prefers-reduced-motion: reduce/);
    assert.match(uiCss, /\.hydration-fade-in/);
    assert.match(
      uiCss,
      /\.settings-nav\s*{[\s\S]*?animation:\s*border-cycle 16s linear infinite;[\s\S]*?}/
    );
    assert.match(
      uiCss,
      /\.settings-page footer\s*{[\s\S]*?animation:\s*border-cycle 16s linear infinite;[\s\S]*?}/
    );
    assert.match(
      uiCss,
      /@media \(prefers-reduced-motion: reduce\)\s*{\s*\*,\s*\*::before,\s*\*::after\s*{\s*animation:\s*none !important;\s*transition:\s*none !important;\s*scroll-behavior:\s*auto !important;/
    );
    assert.match(
      uiCss,
      /\.protection-list\.hydration-fade-in\s*{[\s\S]*?animation:\s*border-cycle 16s linear infinite,\s*hydration-fade-in 0\.18s ease-out;[\s\S]*?}/
    );
  });

  async function createProxyEditorHarness(initialProxies, onProxyConfigSet, initialConfig = {}) {
    const dom = new JSDOM('<!doctype html><div id="proxyRouterContainer"></div><button id="addProxyServerBtn"></button><div id="proxyFeedback"></div>', {
      url: 'chrome-extension://test/ui/settings.html#proxy',
      runScripts: 'outside-only'
    });
    let proxyConfigs = initialProxies.map(p => ({ ...p, domains: [...(p.domains || [])] }));
    const config = { globalProxyEnabled: false, globalProxyId: null, ...initialConfig };
    const messages = [];
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      console,
      confirm: () => true,
      setTimeout,
      clearTimeout,
      MSG: {
        CONFIG_GET: 'CONFIG_GET',
        CONFIG_SET: 'CONFIG_SET',
        PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
        PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
        PROXY_TEST: 'PROXY_TEST'
      },
      ChromaApp: {
        scrollBehavior: () => 'smooth',
        sendMutation: message => sandbox.notifyBackground(message),
        $: id => dom.window.document.getElementById(id),
        escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, ch => ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        }[ch])),
        isSettingsPage: () => true,
        openProxySettings: () => {}
      },
      chrome: {
        storage: {
          local: {
            get: async key => (key === 'config' ? { config } : {})
          }
        }
      },
      notifyBackground: async msg => {
        messages.push(msg);
        if (msg.type === 'CONFIG_GET') return config;
        if (msg.type === 'PROXY_CONFIG_GET') return proxyConfigs;
        if (msg.type === 'PROXY_CONFIG_SET') {
          if (onProxyConfigSet) {
            const custom = await onProxyConfigSet(msg, { proxyConfigs });
            if (custom) return custom;
          }
          proxyConfigs = msg.proxyConfigs;
          return { ok: true };
        }
        if (msg.type === 'CONFIG_SET') {
          Object.assign(config, msg.config);
          return { ok: true };
        }
        return {};
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext([domUtilsJs, proxyUiJs].join('\n'), sandbox);
    await sandbox.ChromaProxyUI.loadProxyRouterUI();
    await settleDomAsyncWork();
    return {
      dom,
      messages,
      getProxyConfigs: () => proxyConfigs,
      getCards: () => [...dom.window.document.querySelectorAll('.proxy-card')]
    };
  }

  await t.test('proxy clear button resets stale credential state and restores on save failure', async () => {
    let failNextSave = true;
    const harness = await createProxyEditorHarness(
      [{
        id: 1,
        name: 'Auth Proxy',
        host: 'vpn.example.com',
        port: '8080',
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [],
        hasCredentials: true
      }],
      () => {
        if (failNextSave) return { ok: false, error: 'Storage busy' };
        return null;
      }
    );

    let card = harness.getCards()[0];
    card.querySelector('.proxy-clear-settings-btn').click();
    await settleDomAsyncWork();

    card = harness.getCards()[0];
    assert.strictEqual(card.querySelector('.proxy-active-group').classList.contains('is-hidden'), false);
    assert.strictEqual(card.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);
    assert.match(card.querySelector('.proxy-error').textContent, /Storage busy/);

    failNextSave = false;
    card.querySelector('.proxy-clear-settings-btn').click();
    await settleDomAsyncWork();

    assert.deepStrictEqual(harness.getProxyConfigs(), []);
    card = harness.getCards()[0];
    assert.strictEqual(card.querySelector('.proxy-input-group').classList.contains('is-hidden'), false);
    assert.strictEqual(card.querySelector('.proxy-active-group').classList.contains('is-hidden'), true);
    assert.doesNotMatch(card.querySelector('.proxy-credential-help').textContent, /Credentials saved locally/);
    assert.notStrictEqual(card.querySelector('.proxy-pass').placeholder, 'Password saved');
    assert.strictEqual(card.querySelector('.proxy-clear-credentials-btn').classList.contains('is-hidden'), true);
  });

  await t.test('proxy accept failure rolls back mutated card state instead of poisoning sibling saves', async () => {
    let failFirstSave = true;
    const harness = await createProxyEditorHarness(
      [
        { id: 1, name: '', host: '', port: '', type: 'PROXY', accepted: false, enabled: true, domains: [], hasCredentials: false },
        { id: 2, name: '', host: '', port: '', type: 'PROXY', accepted: false, enabled: true, domains: [], hasCredentials: false }
      ],
      () => {
        if (failFirstSave) {
          failFirstSave = false;
          return { ok: false, errors: ['proxy[0]: invalid host'] };
        }
        return null;
      }
    );

    let cards = harness.getCards();
    cards[0].querySelector('.proxy-host').value = 'bad..host';
    cards[0].querySelector('.proxy-port').value = '8080';
    cards[0].querySelector('.proxy-accept-btn').click();
    await settleDomAsyncWork();

    assert.match(cards[0].querySelector('.proxy-error').textContent, /proxy\[0\]: invalid host/);
    assert.strictEqual(cards[0].querySelector('.proxy-input-group').classList.contains('is-hidden'), false);

    cards[1].querySelector('.proxy-host').value = 'good.example.com';
    cards[1].querySelector('.proxy-port').value = '3128';
    cards[1].querySelector('.proxy-accept-btn').click();
    await settleDomAsyncWork();

    const saved = harness.getProxyConfigs();
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].id, 2);
    assert.strictEqual(saved[0].host, 'good.example.com');
    assert.strictEqual(saved[0].port, '3128');
  });

  await t.test('proxy accept normalizes inline host:port input into active view', async () => {
    const harness = await createProxyEditorHarness([
      { id: 1, name: '', host: '', port: '', type: 'PROXY', accepted: false, enabled: true, domains: [], hasCredentials: false }
    ]);

    let card = harness.getCards()[0];
    card.querySelector('.proxy-host').value = 'https://proxy.example.com:8443/path';
    card.querySelector('.proxy-port').value = '';
    card.querySelector('.proxy-accept-btn').click();
    await settleDomAsyncWork();

    const saved = harness.getProxyConfigs();
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].host, 'proxy.example.com');
    assert.strictEqual(saved[0].port, '8443');

    card = harness.getCards()[0];
    assert.strictEqual(card.querySelector('.proxy-active-group').classList.contains('is-hidden'), false);
    assert.strictEqual(card.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);
    assert.strictEqual(card.querySelector('.proxy-host').value, 'proxy.example.com');
    assert.strictEqual(card.querySelector('.proxy-port').value, '8443');
    assert.match(card.querySelector('.proxy-active-group').textContent, /proxy\.example\.com:8443/);
  });

  await t.test('proxy delete and clear credentials roll back when background save fails', async () => {
    const harness = await createProxyEditorHarness(
      [{
        id: 1,
        name: 'Auth Proxy',
        host: 'vpn.example.com',
        port: '8080',
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [{ host: 'youtube.com', enabled: true }],
        hasCredentials: true
      }],
      () => ({ ok: false, error: 'Storage busy' })
    );

    const card = harness.getCards()[0];
    card.querySelector('.proxy-clear-credentials-btn').click();
    await settleDomAsyncWork();

    assert.strictEqual(card.querySelector('.proxy-clear-credentials-btn').classList.contains('is-hidden'), false);
    assert.strictEqual(card.querySelector('.proxy-pass').placeholder, 'Password saved');
    assert.match(card.querySelector('.proxy-error').textContent, /Storage busy/);
    assert.strictEqual(harness.getProxyConfigs().length, 1);

    card.querySelector('.proxy-del-server-btn').click();
    await settleDomAsyncWork();

    assert.strictEqual(harness.getCards().length, 1);
    assert.strictEqual(harness.getProxyConfigs().length, 1);
    assert.match(card.querySelector('.proxy-error').textContent, /Storage busy/);
  });

  await t.test('proxy domain add, toggle, and concurrent remove preserve valid state and indices', async () => {
    let failNextSave = true;
    let releaseFirstRemove = null;
    let removeSaves = 0;
    let holdConcurrentRemoves = false;

    const harness = await createProxyEditorHarness(
      [{
        id: 1,
        name: 'Main Proxy',
        host: 'vpn.example.com',
        port: '8080',
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [
          { host: 'alpha.example', enabled: true },
          { host: 'beta.example', enabled: true },
          { host: 'gamma.example', enabled: true }
        ],
        hasCredentials: false
      }],
      async () => {
        if (failNextSave) return { ok: false, error: 'Write rejected' };
        if (holdConcurrentRemoves) {
          removeSaves++;
          if (removeSaves === 1) {
            await new Promise(resolve => { releaseFirstRemove = resolve; });
          }
        }
        return null;
      }
    );

    const card = harness.getCards()[0];

    // Invalid domain is rejected client-side without mutating state.
    card.querySelector('.proxy-domain-input').value = 'bad host..example';
    card.querySelector('.proxy-add-domain-btn').click();
    await settleDomAsyncWork();
    assert.strictEqual(card.querySelectorAll('.proxy-domain-row').length, 3);
    assert.match(harness.dom.window.document.getElementById('proxyFeedback').textContent, /valid domain/);

    // Failed add rolls back and keeps user input for retry.
    card.querySelector('.proxy-domain-input').value = 'delta.example';
    card.querySelector('.proxy-add-domain-btn').click();
    await settleDomAsyncWork();
    assert.strictEqual(card.querySelectorAll('.proxy-domain-row').length, 3);
    assert.strictEqual(card.querySelector('.proxy-domain-input').value, 'delta.example');

    // Failed domain toggle rolls back checkbox and state.
    const firstToggle = card.querySelectorAll('.proxy-domain-row .d-toggle')[0];
    firstToggle.checked = false;
    firstToggle.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();
    assert.strictEqual(firstToggle.checked, true);
    assert.strictEqual(harness.getProxyConfigs()[0].domains[0].enabled, true);

    // Concurrent remove clicks resolve by domain identity instead of stale array index closures.
    failNextSave = false;
    holdConcurrentRemoves = true;
    const removeButtons = card.querySelectorAll('.proxy-domain-row .d-del-btn');
    removeButtons[0].click(); // alpha.example
    removeButtons[1].click(); // beta.example
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseFirstRemove?.();
    await settleDomAsyncWork();

    assert.deepStrictEqual(
      harness.getProxyConfigs()[0].domains.map(d => d.host),
      ['gamma.example']
    );
    assert.strictEqual(card.querySelectorAll('.proxy-domain-row').length, 1);
  });

  await t.test('deleting a non-last proxy and adding a new one preserves unique card IDs, focus, Edit target, and global state', async () => {
    const harness = await createProxyEditorHarness(
      [
        { id: 1, name: 'Proxy A', host: 'a.example.com', port: '8080', type: 'PROXY', accepted: true, enabled: true, domains: [], hasCredentials: false },
        { id: 2, name: 'Proxy B', host: 'b.example.com', port: '8080', type: 'PROXY', accepted: true, enabled: true, domains: [], hasCredentials: false }
      ],
      null,
      { globalProxyEnabled: true, globalProxyId: 1, chromeServiceProxyBypass: false }
    );
    const { document } = harness.dom.window;

    assert.strictEqual(
      document.querySelector('.proxy-chrome-service-bypass-warning')?.classList.contains('is-hidden'),
      false
    );

    // Delete Proxy A (index 0, currently active global fallback).
    harness.getCards()[0].querySelector('.proxy-del-server-btn').click();
    await settleDomAsyncWork();

    assert.strictEqual(harness.getCards().length, 1);
    assert.strictEqual(harness.getCards()[0].dataset.index, '0');
    assert.strictEqual(
      document.querySelector('.proxy-chrome-service-bypass-warning')?.classList.contains('is-hidden'),
      true
    );

    // Add Proxy C and verify focus lands on C's host input and all group IDs remain unique.
    document.getElementById('addProxyServerBtn').click();
    await settleDomAsyncWork();

    let cards = harness.getCards();
    assert.strictEqual(cards.length, 2);
    const cardB = cards[0];
    const cardC = cards[1];
    assert.strictEqual(document.activeElement, cardC.querySelector('.proxy-host'));

    const allInputGroupIds = [...document.querySelectorAll('.proxy-input-group')].map(el => el.id);
    const allActiveGroupIds = [...document.querySelectorAll('.proxy-active-group')].map(el => el.id);
    assert.strictEqual(new Set(allInputGroupIds).size, 2);
    assert.strictEqual(new Set(allActiveGroupIds).size, 2);

    // Save Proxy C and click Edit on Proxy C -> C opens while B stays in active view.
    cardC.querySelector('.proxy-host').value = 'c.example.com';
    cardC.querySelector('.proxy-port').value = '9090';
    cardC.querySelector('.proxy-accept-btn').click();
    await settleDomAsyncWork();

    cards = harness.getCards();
    const savedB = cards[0];
    const savedC = cards[1];
    assert.strictEqual(savedB.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);
    assert.strictEqual(savedC.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);

    savedC.querySelector('.proxy-edit-btn').click();
    assert.strictEqual(savedC.querySelector('.proxy-input-group').classList.contains('is-hidden'), false);
    assert.strictEqual(savedC.querySelector('.proxy-active-group').classList.contains('is-hidden'), true);
    assert.strictEqual(savedB.querySelector('.proxy-input-group').classList.contains('is-hidden'), true);
    assert.strictEqual(savedB.querySelector('.proxy-active-group').classList.contains('is-hidden'), false);
  });

  await t.test('popup disabled proxy card keeps muted status dot when global toggle save fails', async () => {
    const dom = new JSDOM('<!doctype html><div id="proxyRouterContainer"></div>', {
      url: 'chrome-extension://test/ui/popup.html',
      runScripts: 'outside-only'
    });
    const proxyConfigs = [{
      id: 1,
      name: 'Paused Proxy',
      host: 'paused.example.com',
      port: '8080',
      type: 'PROXY',
      accepted: true,
      enabled: false,
      domains: [{ host: 'example.com', enabled: true }],
      hasCredentials: false
    }];
    const config = { globalProxyEnabled: false, globalProxyId: null };
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      console,
      confirm: () => true,
      setTimeout,
      clearTimeout,
      MSG: {
        CONFIG_GET: 'CONFIG_GET',
        CONFIG_SET: 'CONFIG_SET',
        PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
        PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
        PROXY_TEST: 'PROXY_TEST'
      },
      ChromaApp: {
        scrollBehavior: () => 'smooth',
        sendMutation: message => sandbox.notifyBackground(message),
        $: id => dom.window.document.getElementById(id),
        isSettingsPage: () => false,
        openProxySettings: () => {}
      },
      notifyBackground: async msg => {
        if (msg.type === 'CONFIG_GET') return config;
        if (msg.type === 'PROXY_CONFIG_GET') return proxyConfigs;
        if (msg.type === 'PROXY_CONFIG_SET') return { ok: false, error: 'Storage busy' };
        return {};
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext([domUtilsJs, proxyUiJs].join('\n'), sandbox);
    await sandbox.ChromaProxyUI.loadProxyRouterUI();
    await settleDomAsyncWork();

    const card = dom.window.document.querySelector('.proxy-card');
    assert.ok(card);
    card.querySelector('.proxy-global-btn').click();
    await settleDomAsyncWork();

    const dot = card.querySelector('.proxy-status-dot');
    assert.strictEqual(card.querySelector('.proxy-status-text').textContent, 'DISABLED');
    assert.strictEqual(dot.classList.contains('proxy-status-dot--muted'), true);
    assert.strictEqual(dot.classList.contains('proxy-status-dot--online'), false);
  });

  await t.test('popup GLOBAL rollback preserves offline state and online IP instead of flipping offline proxies green', async () => {
    async function runPopupCase({ initialConfig, testResult, responses }) {
      const dom = new JSDOM('<div id="proxyRouterContainer"></div><button id="addProxyServerBtn"></button>');
      const proxyConfigs = [{
        id: 1,
        name: 'TestProxy',
        host: '1.2.3.4',
        port: 8080,
        type: 'PROXY',
        accepted: true,
        enabled: true,
        domains: [{ host: 'example.com', enabled: true }],
        hasCredentials: false
      }];
      const config = { ...initialConfig };
      const sandbox = {
        window: dom.window,
        document: dom.window.document,
        console,
        confirm: () => true,
        setTimeout,
        clearTimeout,
        MSG: {
          CONFIG_GET: 'CONFIG_GET',
          CONFIG_SET: 'CONFIG_SET',
          PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
          PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
          PROXY_TEST: 'PROXY_TEST'
        },
        ChromaApp: {
          scrollBehavior: () => 'smooth',
          sendMutation: message => sandbox.notifyBackground(message),
          $: id => dom.window.document.getElementById(id),
          isSettingsPage: () => false,
          openProxySettings: () => {}
        },
        notifyBackground: async msg => {
          if (msg.type === 'CONFIG_GET') return { ...config };
          if (msg.type === 'PROXY_CONFIG_GET') return proxyConfigs.map(p => ({ ...p }));
          if (msg.type === 'PROXY_TEST') return testResult;
          if (responses[msg.type]) return responses[msg.type];
          return { ok: true };
        }
      };
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext([domUtilsJs, proxyUiJs].join('\n'), sandbox);
      await sandbox.ChromaProxyUI.loadProxyRouterUI();
      await settleDomAsyncWork();

      const card = dom.window.document.querySelector('.proxy-card');
      card.querySelector('.proxy-global-btn').click();
      await settleDomAsyncWork();
      return {
        text: card.querySelector('.proxy-status-text').textContent,
        dot: card.querySelector('.proxy-status-dot')
      };
    }

    const offlineSaveFail = await runPopupCase({
      initialConfig: { globalProxyEnabled: false, globalProxyId: null },
      testResult: { ok: false, error: 'Timeout' },
      responses: { PROXY_CONFIG_SET: { ok: false, error: 'Storage busy' } }
    });
    assert.strictEqual(offlineSaveFail.text, 'Offline (Timeout)');
    assert.strictEqual(offlineSaveFail.dot.classList.contains('proxy-status-dot--offline'), true);
    assert.strictEqual(offlineSaveFail.dot.classList.contains('proxy-status-dot--online'), false);

    const offlineCfgFail = await runPopupCase({
      initialConfig: { globalProxyEnabled: false, globalProxyId: null },
      testResult: { ok: false, error: 'Timeout' },
      responses: { PROXY_CONFIG_SET: { ok: true }, CONFIG_SET: { ok: false, error: 'Storage busy' } }
    });
    assert.strictEqual(offlineCfgFail.text, 'Offline (Timeout)');
    assert.strictEqual(offlineCfgFail.dot.classList.contains('proxy-status-dot--offline'), true);

    const offlineDisableGlobalFail = await runPopupCase({
      initialConfig: { globalProxyEnabled: true, globalProxyId: 1 },
      testResult: { ok: false, error: 'Timeout' },
      responses: { CONFIG_SET: { ok: false, error: 'Storage busy' } }
    });
    assert.strictEqual(offlineDisableGlobalFail.text, 'Offline (Timeout)');
    assert.strictEqual(offlineDisableGlobalFail.dot.classList.contains('proxy-status-dot--offline'), true);

    const onlineIpPreserved = await runPopupCase({
      initialConfig: { globalProxyEnabled: false, globalProxyId: null },
      testResult: { ok: true, ip: '203.0.113.10' },
      responses: { PROXY_CONFIG_SET: { ok: true }, CONFIG_SET: { ok: false, error: 'Storage busy' } }
    });
    assert.strictEqual(onlineIpPreserved.text, 'ROUTING 1 DOMAIN (203.0.113.10)');
    assert.strictEqual(onlineIpPreserved.dot.classList.contains('proxy-status-dot--online'), true);
  });

  await t.test('settings proxy enable/disable rollback preserves offline state and enabling disabled proxies re-tests instead of claiming online', async () => {
    const dom = new JSDOM('<div id="proxyRouterContainer"></div><button id="addProxyServerBtn"></button><div id="proxyFeedback"></div>');
    const proxyConfigs = [{
      id: 1,
      name: 'DeadProxy',
      host: '1.2.3.4',
      port: 8080,
      type: 'PROXY',
      accepted: true,
      enabled: true,
      domains: [{ host: 'example.com', enabled: true }],
      hasCredentials: false
    }];
    const config = { globalProxyEnabled: false, globalProxyId: null, chromeServiceProxyBypass: true, webRtcLeakProtection: 'auto' };
    let failSave = true;
    let testCalls = 0;
    const sandbox = {
      window: dom.window,
      document: dom.window.document,
      console,
      confirm: () => true,
      setTimeout,
      clearTimeout,
      MSG: {
        CONFIG_GET: 'CONFIG_GET',
        CONFIG_SET: 'CONFIG_SET',
        PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
        PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
        PROXY_TEST: 'PROXY_TEST'
      },
      ChromaApp: {
        scrollBehavior: () => 'smooth',
        sendMutation: message => sandbox.notifyBackground(message),
        $: id => dom.window.document.getElementById(id),
        isSettingsPage: () => true,
        openProxySettings: () => {}
      },
      notifyBackground: async msg => {
        if (msg.type === 'CONFIG_GET') return { ...config };
        if (msg.type === 'PROXY_CONFIG_GET') return proxyConfigs.map(p => ({ ...p }));
        if (msg.type === 'PROXY_TEST') {
          testCalls++;
          return { ok: false, error: 'Timeout' };
        }
        if (msg.type === 'PROXY_CONFIG_SET') return failSave ? { ok: false, error: 'Save failed' } : { ok: true };
        return { ok: true };
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext([domUtilsJs, proxyUiJs].join('\n'), sandbox);
    await sandbox.ChromaProxyUI.loadProxyRouterUI();
    await settleDomAsyncWork();

    const card = dom.window.document.querySelector('.proxy-card');
    const txt = card.querySelector('.proxy-status-text');
    const dot = card.querySelector('.proxy-status-dot');
    const toggle = card.querySelector('.proxy-enabled-toggle');
    assert.strictEqual(txt.textContent, 'Offline (Timeout)');
    assert.strictEqual(dot.classList.contains('proxy-status-dot--offline'), true);

    // Failed disable must roll back to Offline (Timeout) + offline dot, not green online
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();
    assert.strictEqual(toggle.checked, true);
    assert.strictEqual(txt.textContent, 'Offline (Timeout)');
    assert.strictEqual(dot.classList.contains('proxy-status-dot--offline'), true);
    assert.strictEqual(dot.classList.contains('proxy-status-dot--online'), false);

    // Successful disable -> DISABLED, then re-enable triggers a fresh PROXY_TEST and shows Offline (Timeout)
    failSave = false;
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();
    assert.strictEqual(txt.textContent, 'DISABLED');
    assert.strictEqual(dot.classList.contains('proxy-status-dot--muted'), true);

    const testsBeforeReenable = testCalls;
    toggle.checked = true;
    toggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();
    assert.strictEqual(testCalls, testsBeforeReenable + 1);
    assert.strictEqual(txt.textContent, 'Offline (Timeout)');
    assert.strictEqual(dot.classList.contains('proxy-status-dot--offline'), true);
    assert.strictEqual(dot.classList.contains('proxy-status-dot--online'), false);

    // Disable again, then click Global fallback -> triggers PROXY_TEST and shows Offline (Timeout), not green online
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();
    const testsBeforeGlobal = testCalls;
    card.querySelector('.proxy-global-btn').click();
    await settleDomAsyncWork();
    assert.strictEqual(testCalls, testsBeforeGlobal + 1);
    assert.strictEqual(txt.textContent, 'Offline (Timeout)');
    assert.strictEqual(dot.classList.contains('proxy-status-dot--offline'), true);
    assert.strictEqual(dot.classList.contains('proxy-status-dot--online'), false);
  });

  await t.test('blocked request badge toggle renders in Appearance and persists independently of master state', async () => {
    const harness = createSettingsHarness({
      config: { enabled: false }
    });
    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const badgeToggle = harness.dom.window.document.getElementById('toggleShowBlockedBadge');
    assert.ok(badgeToggle);
    assert.strictEqual(badgeToggle.checked, true);
    assert.strictEqual(badgeToggle.disabled, false);

    harness.messages.length = 0;
    badgeToggle.checked = false;
    badgeToggle.dispatchEvent(new harness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork();

    const configSet = harness.messages.find(msg => msg.type === 'CONFIG_SET');
    assert.ok(configSet);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(configSet.config)), { showBlockedBadge: false });
  });

  await t.test('settings UI treats router handler_error responses as unavailable without crashing or exporting error JSON', async () => {
    const handlerError = { ok: false, code: 'handler_error', error: 'Message handler failed' };
    const consoleErrors = [];
    const origError = console.error;
    console.error = (...args) => consoleErrors.push(args.map(String).join(' '));
    try {
      const harness = createSettingsHarness({
        responses: {
          PROXY_CONFIG_GET: handlerError,
          SUBSCRIPTION_GET: handlerError,
          USER_SCRIPTLETS_GET: handlerError,
          LOG_GET: handlerError,
          STATS_GET: handlerError,
          CONFIG_EXPORT: handlerError,
          STATS_EXPORT: handlerError
        }
      });

      let blobCalls = 0;
      harness.sandbox.Blob = class MockBlob {
        constructor() { blobCalls += 1; }
      };
      harness.sandbox.URL = {
        createObjectURL: () => 'blob:mock',
        revokeObjectURL: () => {}
      };

      await harness.sandbox.ChromaApp.initSharedUI();
      await harness.sandbox.ChromaProxyUI.loadProxyRouterUI();
      await settleDomAsyncWork();

      const doc = harness.dom.window.document;
      assert.match(doc.getElementById('proxyRouterContainer')?.textContent || '', /Proxy router unavailable/);
      assert.match(doc.getElementById('subscriptionList')?.textContent || '', /unavailable/i);
      assert.match(doc.getElementById('userScriptletSourceList')?.textContent || '', /User scriptlets unavailable/);
      assert.strictEqual(doc.getElementById('logStreamState')?.textContent, 'Unavailable');

      const logToggle = doc.getElementById('requestLogSummary');
      logToggle?.click();
      await settleDomAsyncWork();
      assert.strictEqual(doc.getElementById('logStreamState')?.textContent, 'Unavailable');

      doc.getElementById('exportStatsJson')?.click();
      doc.getElementById('exportConfigJson')?.click();
      await settleDomAsyncWork();

      assert.strictEqual(blobCalls, 0);
      assert.strictEqual(doc.getElementById('settingsBackupStatus')?.textContent, 'Message handler failed');
      assert.strictEqual(consoleErrors.some(line => line.includes('TypeError')), false, consoleErrors.join('\n'));
    } finally {
      console.error = origError;
    }
  });

  await t.test('failed user scriptlets and stats loads clear control-pending and keep live config sync working', async () => {
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: { enabled: true, networkBlocking: true },
        USER_SCRIPTLETS_GET: { ok: false, code: 'handler_error', error: 'Message handler failed' },
        STATS_GET: null
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    const rulesText = doc.getElementById('userScriptletRulesText');
    const saveRulesBtn = doc.getElementById('saveUserScriptletRulesBtn');
    const statsMode = doc.getElementById('statsModeSelect');
    const statsRetention = doc.getElementById('statsRetentionSelect');

    assert.strictEqual(rulesText.readOnly, true);
    assert.strictEqual(saveRulesBtn.disabled, true);
    assert.strictEqual(rulesText.classList.contains('control-pending'), false);
    assert.strictEqual(saveRulesBtn.classList.contains('control-pending'), false);
    assert.strictEqual(rulesText.getAttribute('aria-busy'), 'false');

    assert.strictEqual(statsMode.disabled, true);
    assert.strictEqual(statsRetention.disabled, true);
    assert.strictEqual(statsMode.classList.contains('control-pending'), false);
    assert.strictEqual(statsRetention.classList.contains('control-pending'), false);

    assert.strictEqual(doc.getElementById('toggleEnabled').checked, true);
    await harness.emitStorageChange({
      config: { oldValue: { enabled: true }, newValue: { enabled: false } }
    }, 'local');

    assert.strictEqual(doc.getElementById('toggleEnabled').checked, false);
    assert.strictEqual(doc.getElementById('toggleNetwork').checked, false);
  });

  await t.test('concurrent statsV2 refresh does not suppress live config sync while in-flight master toggle does', async () => {
    let holdStats = false;
    let pendingStats = null;
    const pendingConfigSet = deferred();
    const harness = createSettingsHarness({
      responses: {
        CONFIG_GET: { enabled: true, networkBlocking: true, cosmetic: true },
        STATS_GET: () => {
          if (holdStats) {
            pendingStats = deferred();
            return pendingStats.promise;
          }
          return { version: 1, settings: { mode: 'aggregated', retentionDays: 90 }, totals: {} };
        },
        CONFIG_SET: () => pendingConfigSet.promise
      }
    });

    await harness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const doc = harness.dom.window.document;
    holdStats = true;
    await harness.emitStorageChange({ statsV2: { oldValue: {}, newValue: {} } }, 'local');
    assert.strictEqual(doc.getElementById('statsModeSelect').classList.contains('control-pending'), true);

    await harness.emitStorageChange({
      config: { oldValue: { enabled: true }, newValue: { enabled: false } }
    }, 'local');
    assert.strictEqual(doc.getElementById('toggleEnabled').checked, false);
    assert.strictEqual(doc.getElementById('toggleNetwork').checked, false);

    pendingStats.resolve({ version: 1, settings: { mode: 'aggregated', retentionDays: 90 }, totals: {} });
    holdStats = false;
    await settleDomAsyncWork();

    // Now simulate an in-flight master toggle CONFIG_SET mutation from this page.
    const master = doc.getElementById('toggleEnabled');
    master.checked = true;
    master.dispatchEvent(new harness.dom.window.Event('change'));
    await settleDomAsyncWork(2);
    assert.strictEqual(master.classList.contains('control-pending'), true);

    // An older/stale storage config event arriving while our mutation is in flight must be ignored.
    await harness.emitStorageChange({
      config: { oldValue: { enabled: true }, newValue: { enabled: false } }
    }, 'local');
    assert.strictEqual(master.checked, true);

    pendingConfigSet.resolve({ ok: true });
    await settleDomAsyncWork();
    assert.strictEqual(master.classList.contains('control-pending'), false);
  });

  await t.test('health panel and zapper rules UI show unavailable state on router error envelopes and null responses', async () => {
    const handlerError = { ok: false, code: 'handler_error', error: 'Message handler failed' };
    const origError = console.error;
    console.error = () => {};
    try {
      for (const zapperResponse of [handlerError, null]) {
        const harness = createSettingsHarness({
          responses: {
            HEALTH_GET: handlerError,
            ZAPPER_RULES_GET: zapperResponse
          }
        });

        await harness.sandbox.ChromaApp.initSharedUI();
        await settleDomAsyncWork();

        const doc = harness.dom.window.document;
        const overallLabel = doc.getElementById('healthOverallLabel');
        assert.strictEqual(overallLabel.textContent, 'Unavailable');
        assert.ok(overallLabel.classList.contains('health-status--error'));
        const chips = [...doc.querySelectorAll('.health-summary-chip')];
        assert.strictEqual(chips.length, 1);
        assert.match(chips[0].textContent, /Health.*Unavailable/);
        assert.strictEqual(doc.querySelectorAll('.health-summary-chip--ok').length, 0);
        assert.strictEqual(doc.getElementById('healthPanelBody').textContent, 'Could not load health diagnostics.');
        assert.strictEqual(doc.getElementById('refreshHealthBtn').disabled, false);

        const zapperList = doc.getElementById('localZapperRules');
        assert.strictEqual(doc.getElementById('zapperEmptyState').hidden, true);
        assert.strictEqual(zapperList.querySelector('.hydration-error')?.textContent, 'Local zapper rules unavailable.');
        const details = zapperList.closest('details');
        assert.strictEqual(details.hidden, false);
        assert.strictEqual(details.open, true);
      }
    } finally {
      console.error = origError;
    }
  });

  await t.test('CONFIG_GET router error envelopes fail settings hydration and prevent config pollution on refresh', async () => {
    const handlerError = { ok: false, code: 'handler_error', error: 'Message handler failed' };

    const initErrorHarness = createSettingsHarness({
      responses: {
        CONFIG_GET: handlerError
      }
    });
    await initErrorHarness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const initDoc = initErrorHarness.dom.window.document;
    assert.strictEqual(initDoc.getElementById('toggleEnabled').disabled, true);
    assert.strictEqual(initDoc.getElementById('toggleNetwork').disabled, true);
    assert.strictEqual(initDoc.getElementById('protectionStatusText').textContent, 'Protection unavailable');
    assert.match(initDoc.querySelector('.hydration-error--inline')?.textContent || '', /Settings are unavailable/);
    assert.strictEqual(initErrorHarness.messages.some(message => message.type === 'STATS_GET'), false);

    for (const postImportResponse of [handlerError, null]) {
      let configGetCalls = 0;
      const importRefreshHarness = createSettingsHarness({
        responses: {
          CONFIG_GET: () => {
            configGetCalls += 1;
            return configGetCalls === 1
              ? { enabled: true, networkBlocking: false, cosmetic: false, acceleration: false }
              : postImportResponse;
          },
          CONFIG_IMPORT: { ok: true, imported: { configKeys: 1 } }
        }
      });
      await importRefreshHarness.sandbox.ChromaApp.initSharedUI();
      await settleDomAsyncWork();

      const importDoc = importRefreshHarness.dom.window.document;
      assert.strictEqual(importDoc.getElementById('toggleNetwork').checked, false);
      assert.strictEqual(importDoc.getElementById('toggleCosmetic').checked, false);

      const fileInput = importDoc.getElementById('importConfigFile');
      const payload = JSON.stringify({ schema: 'chroma-settings', version: 1, config: { enabled: true } });
      Object.defineProperty(fileInput, 'files', {
        value: [{ size: payload.length, text: async () => payload }],
        configurable: true
      });
      fileInput.dispatchEvent(new importRefreshHarness.dom.window.Event('change', { bubbles: true }));
      await settleDomAsyncWork(40);

      assert.strictEqual(importDoc.getElementById('settingsBackupStatus').textContent, 'Settings imported. Reopen settings to refresh.');
      assert.strictEqual(importDoc.getElementById('toggleNetwork').checked, false);
      assert.strictEqual(importDoc.getElementById('toggleCosmetic').checked, false);
    }

    let masterConfigCalls = 0;
    const masterHarness = createSettingsHarness({
      responses: {
        CONFIG_GET: () => {
          masterConfigCalls += 1;
          return masterConfigCalls === 1
            ? { enabled: false, cosmetic: false, networkBlocking: true }
            : handlerError;
        },
        CONFIG_SET: { ok: true }
      }
    });
    await masterHarness.sandbox.ChromaApp.initSharedUI();
    await settleDomAsyncWork();

    const masterDoc = masterHarness.dom.window.document;
    const masterToggle = masterDoc.getElementById('toggleEnabled');
    assert.strictEqual(masterToggle.checked, false);
    assert.strictEqual(masterDoc.getElementById('toggleCosmetic').checked, false);

    masterToggle.checked = true;
    masterToggle.dispatchEvent(new masterHarness.dom.window.Event('change', { bubbles: true }));
    await settleDomAsyncWork(30);

    assert.strictEqual(masterToggle.checked, true);
    assert.strictEqual(masterDoc.getElementById('toggleCosmetic').checked, false);
  });

  await t.test('LOG_GET null and error envelopes render unavailable state in both summary and opened drawer', async () => {
    const handlerError = { ok: false, code: 'handler_error', error: 'Message handler failed' };
    for (const logResponse of [null, handlerError]) {
      const harness = createSettingsHarness({
        responses: {
          LOG_GET: logResponse
        }
      });
      await harness.sandbox.ChromaApp.initSharedUI();
      await settleDomAsyncWork();

      const doc = harness.dom.window.document;
      assert.strictEqual(doc.getElementById('logHeaderDesc').textContent, 'Request log unavailable.');
      assert.strictEqual(doc.getElementById('logStreamState').textContent, 'Unavailable');

      doc.getElementById('logToggleRow').click();
      await settleDomAsyncWork();

      assert.strictEqual(doc.getElementById('logHeaderDesc').textContent, 'Request log unavailable.');
      assert.strictEqual(doc.getElementById('logStreamState').textContent, 'Unavailable');
      assert.strictEqual(doc.querySelector('#logEntries .log-empty')?.textContent, 'Request log unavailable.');
      assert.doesNotMatch(doc.getElementById('logEntries').textContent, /No entries yet\./);
    }
  });

  await t.test('health panel reports failed disabled WebRTC release via reconciliationError as Release incomplete', async () => {
    for (const webrtcState of [
      {
        available: true,
        mode: 'off',
        requestedMode: 'off',
        requested: false,
        enabled: false,
        controlledByThisExtension: false,
        levelOfControl: 'controlled_by_other_extensions',
        reconciliationError: 'WebRTC reconciliation failed'
      },
      {
        available: true,
        mode: 'strict',
        requestedMode: 'strict',
        requested: true,
        enabled: false,
        controlledByThisExtension: false,
        levelOfControl: 'controlled_by_other_extensions',
        reconciliationError: 'WebRTC reconciliation failed'
      }
    ]) {
      const harness = createSettingsHarness({
        responses: {
          HEALTH_GET: {
            manifest: { version: '1.11.2', minimumChromeVersion: '122' },
            master: { enabled: webrtcState.requested ? false : true, networkBlocking: true },
            dnr: { enabledStaticRulesets: [], expectedStaticRulesets: [], staticRulesetsOk: true, appliedNetworkRuleCount: 0, whitelistRuleCount: 0 },
            subscriptions: { total: 0, enabled: 0, withErrors: 0, appliedNetwork: 0, cosmetic: 0, scriptlet: 0 },
            scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 0 },
            fpr: { enabled: false },
            cosmetic: {},
            whitelist: { fprDomainCount: 0 },
            proxy: { configuredCount: 0, acceptedCount: 0, routedDomainCount: 0, requestedRouting: false, effectiveRouting: false },
            webrtc: webrtcState,
            browserPrivacy: { requested: false, enabled: false, available: true, settings: [] },
            geolocation: { requested: false, enabled: false, available: true },
            requestLog: { available: true, entryCount: 0, maxEntries: 500 },
            overall: {
              status: 'degraded',
              issues: [{ severity: 'warning', area: 'webrtc', message: 'WebRTC leak protection could not release its Chrome privacy setting.' }]
            }
          }
        }
      });

      await harness.sandbox.ChromaApp.initSharedUI();
      await settleDomAsyncWork();

      const doc = harness.dom.window.document;
      const webrtcMetric = [...doc.querySelectorAll('#healthPanelBody .health-metric')]
        .find(row => row.querySelector('.health-metric__label')?.textContent === 'WebRTC leak protection');
      assert.ok(webrtcMetric, 'expected WebRTC leak protection metric row');
      const valueEl = webrtcMetric.querySelector('.health-metric__value');
      assert.strictEqual(valueEl.textContent, 'Release incomplete');
      assert.ok(valueEl.classList.contains('health-metric__value--warning'));
    }
  });

  await t.test('health panel reports unavailable Privacy Sandbox APIs as Unavailable instead of Not applied', async () => {
    const summaryChip = (doc, label) => {
      const chip = [...doc.querySelectorAll('.health-summary-chip')]
        .find(candidate => candidate.querySelector('.health-summary-chip__label')?.textContent === label);
      assert.ok(chip, label);
      return chip;
    };
    const metricValue = (doc, label) => {
      const row = [...doc.querySelectorAll('#healthPanelBody .health-metric')]
        .find(candidate => candidate.querySelector('.health-metric__label')?.textContent === label);
      assert.ok(row, label);
      return row.querySelector('.health-metric__value');
    };
    const buildSetting = (key, available) => ({
      key,
      available,
      levelOfControl: available ? 'controlled_by_this_extension' : 'not_controllable',
      controllable: available,
      controlledByThisExtension: available,
      effective: available,
      hardened: available,
      error: available ? null : 'Privacy API setting unavailable'
    });

    for (const unavailableKeys of [
      ['adMeasurementEnabled', 'topicsEnabled', 'fledgeEnabled'],
      ['fledgeEnabled']
    ]) {
      const settingKeys = [
        'thirdPartyCookiesAllowed',
        'doNotTrackEnabled',
        'adMeasurementEnabled',
        'topicsEnabled',
        'fledgeEnabled'
      ];
      const settings = settingKeys.map(key => buildSetting(key, !unavailableKeys.includes(key)));
      const availableCount = settings.filter(setting => setting.available).length;
      const harness = createSettingsHarness({
        responses: {
          HEALTH_GET: {
            manifest: { version: '1.11.2', minimumChromeVersion: '122' },
            master: { enabled: true, networkBlocking: true },
            dnr: { enabledStaticRulesets: [], expectedStaticRulesets: [], staticRulesetsOk: true, appliedNetworkRuleCount: 0, whitelistRuleCount: 0 },
            subscriptions: { total: 0, enabled: 0, withErrors: 0, appliedNetwork: 0, cosmetic: 0, scriptlet: 0 },
            scriptlets: { apiAvailable: true, registeredUserScriptCount: 0, storedRuleCount: 0 },
            fpr: { enabled: false },
            cosmetic: {},
            whitelist: { fprDomainCount: 0 },
            proxy: { configuredCount: 0, acceptedCount: 0, routedDomainCount: 0, requestedRouting: false, effectiveRouting: false },
            webrtc: { available: true, mode: 'off', requestedMode: 'off', requested: false, enabled: false, controlledByThisExtension: false },
            browserPrivacy: {
              requested: true,
              enabled: true,
              available: false,
              controlled: true,
              active: true,
              effective: true,
              hardenedCount: availableCount,
              controlledCount: availableCount,
              totalCount: settings.length,
              settings
            },
            geolocation: { requested: false, enabled: false, available: true },
            requestLog: { available: true, entryCount: 0, maxEntries: 500 },
            overall: {
              status: 'degraded',
              issues: [{ severity: 'warning', area: 'browserPrivacy', message: 'One or more browser privacy APIs are unavailable.' }]
            }
          }
        }
      });

      await harness.sandbox.ChromaApp.initSharedUI();
      await settleDomAsyncWork();

      const doc = harness.dom.window.document;
      const summary = summaryChip(doc, 'Chrome privacy hardening');
      assert.strictEqual(summary.querySelector('.health-summary-chip__value').textContent, 'Unavailable');
      assert.ok(summary.classList.contains('health-summary-chip--warning'));

      const overallMetric = metricValue(doc, 'Chrome Privacy Hardening');
      assert.strictEqual(overallMetric.textContent, 'Unavailable');
      assert.ok(overallMetric.classList.contains('health-metric__value--warning'));

      const cookiesMetric = metricValue(doc, 'Third-party cookies');
      assert.strictEqual(cookiesMetric.textContent, 'Hardened');
      assert.ok(cookiesMetric.classList.contains('health-metric__value--ok'));

      const dntMetric = metricValue(doc, 'Do Not Track');
      assert.strictEqual(dntMetric.textContent, 'Hardened');
      assert.ok(dntMetric.classList.contains('health-metric__value--ok'));

      const sandboxMetric = metricValue(doc, 'Privacy Sandbox ads');
      assert.strictEqual(sandboxMetric.textContent, 'Unavailable');
      assert.ok(sandboxMetric.classList.contains('health-metric__value--warning'));
    }
  });
});
