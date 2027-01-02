const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

const embedRulesSrc = read('extension/background/youtubeEmbedRules.js').replace(/^export\s+/gm, '');
const spotifyRulesSrc = read('extension/background/spotifyRules.js').replace('export function', 'function');
const defaultDynamicRulesSrc = read('extension/background/defaultDynamicRules.js')
  .replace('export function getDefaultDynamicRules', 'globalThis.getDefaultDynamicRules = function');
const dnrStateSrc = read('extension/background/dnrState.js')
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*[^;]+;/g, '')
  .replace(/^export\s+/gm, '');

const rulesCtx = vm.createContext({});
vm.runInContext(embedRulesSrc, rulesCtx);
vm.runInContext(spotifyRulesSrc, rulesCtx);
vm.runInContext(defaultDynamicRulesSrc, rulesCtx);

const getYoutubeEmbedRules = (config, whitelist) =>
  JSON.parse(JSON.stringify(rulesCtx.getYoutubeEmbedRules(config, whitelist)));
const MINT_RULE_ID = vm.runInContext('YOUTUBE_EMBED_MINT_RULE_ID', rulesCtx);
const active = { enabled: true, stripping: true };

test('YouTube embed mint DNR rule fails closed and respects whitelist', () => {
  assert.equal(MINT_RULE_ID, 3100);
  for (const config of [
    undefined,
    {},
    { enabled: true },
    { enabled: false, stripping: true },
    { enabled: true, stripping: false },
    { enabled: true, stripping: 'true' }
  ]) {
    assert.deepEqual(getYoutubeEmbedRules(config), []);
  }
  for (const domain of ['youtube.com', 'www.youtube.com', 'YOUTUBE.COM', '.www.youtube.com.']) {
    assert.deepEqual(getYoutubeEmbedRules(active, [domain]), []);
  }
  // Independent of networkBlocking and unaffected by unrelated whitelist entries.
  assert.equal(getYoutubeEmbedRules({ ...active, networkBlocking: false }, ['example.com']).length, 1);
  assert.equal(getYoutubeEmbedRules({ stripping: true }).length, 1);
});

test('YouTube embed mint DNR rule targets only ?eb=1 with youtube-nocookie Referer', () => {
  const [rule] = getYoutubeEmbedRules(active);
  assert.equal(rule.id, 3100);
  assert.equal(rule.priority, 10);
  assert.deepEqual(rule.action, {
    type: 'modifyHeaders',
    requestHeaders: [
      {
        header: 'Referer',
        operation: 'set',
        value: 'https://www.youtube-nocookie.com/'
      }
    ]
  });
  assert.deepEqual(rule.condition.resourceTypes, ['xmlhttprequest', 'other']);

  const re = new RegExp(rule.condition.regexFilter);
  assert.equal(re.test('https://www.youtube.com/embed/jNQXAC9IVRw?eb=1'), true);
  assert.equal(re.test('https://www.youtube.com/embed/jNQXAC9IVRw'), false);
  assert.equal(re.test('https://www.youtube.com/embed/QdGBT4Rdq54'), false);
  assert.equal(re.test('https://www.youtube.com/embed/QdGBT4Rdq54?eb=1'), false);
  assert.equal(re.test('https://www.youtube.com/embed/jNQXAC9IVRw?eb=1&extra=1'), false);
});

test('dnrState reconciles YouTube embed rule lifecycle and classifies it neutrally', async () => {
  let config = { ...active, networkBlocking: false };
  let whitelist = [];
  let installed = [];
  const chrome = {
    runtime: { getManifest: () => ({ declarative_net_request: { rule_resources: [] } }) },
    storage: { local: { get: async () => ({ config, whitelist }), set: async () => {} } },
    declarativeNetRequest: {
      getEnabledRulesets: async () => [],
      getDynamicRules: async () => installed,
      updateEnabledRulesets: async () => {},
      updateDynamicRules: async ({ removeRuleIds = [], addRules = [] }) => {
        installed = installed.filter(r => !removeRuleIds.includes(r.id)).concat(addRules);
      }
    }
  };
  const boot = () => {
    const c = vm.createContext({
      chrome,
      getSpotifyRules: rulesCtx.getSpotifyRules,
      getYoutubeEmbedRules: rulesCtx.getYoutubeEmbedRules,
      getDefaultDynamicRules: () => [],
      clearHealthDiagnostic: async () => {},
      recordHealthDiagnostic: async () => {},
      buildSubscriptionRuleApplication: async () => ({ networkRules: [] }),
      prepareSubscriptionRules: r => r
    });
    vm.runInContext(dnrStateSrc, c);
    return c;
  };

  let dnr = boot();
  await dnr.reconcileNetworkDnr('test');
  assert.deepEqual(installed.map(r => r.id), [3100]);
  assert.equal(dnr.classifyDnrMatch({ rule: { ruleId: 3100 } }).type, 'match');

  // Deduplicates across repeated reconciliations and worker restarts.
  await dnr.reconcileNetworkDnr('test-repeat');
  assert.deepEqual(installed.map(r => r.id), [3100]);
  dnr = boot();
  await dnr.reconcileNetworkDnr('test-restart');
  assert.deepEqual(installed.map(r => r.id), [3100]);

  // Survives acceleration: false even with networkBlocking: true.
  config = { enabled: true, stripping: true, networkBlocking: true, acceleration: false };
  await dnr.reconcileNetworkDnr('test-accel-off');
  const ruleAfterAccelOff = installed.find(r => r.id === 3100);
  assert.equal(ruleAfterAccelOff.action.type, 'modifyHeaders');

  // Removed when whitelisted, stripping disabled, or master disabled.
  whitelist = ['youtube.com'];
  await dnr.reconcileNetworkDnr('test-whitelist');
  assert.equal(installed.some(r => r.id === 3100), false);

  whitelist = [];
  config = { enabled: true, stripping: false, networkBlocking: true };
  await dnr.reconcileNetworkDnr('test-stripping-off');
  assert.equal(installed.some(r => r.id === 3100), false);

  config = { enabled: false, stripping: true, networkBlocking: true };
  await dnr.reconcileNetworkDnr('test-master-off');
  assert.equal(installed.some(r => r.id === 3100), false);
});

test('configHandlers.handleConfigSet reconciles DNR when stripping toggles', async () => {
  const storage = { config: { enabled: true, stripping: true, networkBlocking: true }, proxyConfigs: [] };
  let dnrCalls = 0;
  const src = read('extension/background/handlers/configHandlers.js')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/^export\s+/gm, '');
  const sandbox = {
    MSG: { CONFIG_UPDATE: 'CONFIG_UPDATE' },
    reconcileSubscriptionRuntimeState: async () => {},
    syncUserScripts: async () => {},
    validateConfig: c => c,
    serializeConfigMutation: fn => fn(),
    isNetworkProtectionActive: c => c?.enabled !== false && c?.networkBlocking !== false,
    syncActionBadge: async () => {},
    updateDNRState: async () => { dnrCalls++; },
    syncProxyState: async () => {},
    syncWebRtcLeakProtection: async () => {},
    syncBrowserPrivacyHardening: async () => {},
    syncGeolocationProtection: async () => {},
    clearHealthDiagnostic: async () => {},
    chrome: {
      storage: {
        local: {
          get: async keys => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.map(k => [k, storage[k]]));
          },
          set: async vals => Object.assign(storage, vals)
        }
      },
      tabs: { query: async () => [], sendMessage: async () => {} }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  await sandbox.handleConfigSet({ config: { stripping: false } });
  assert.equal(dnrCalls, 1);
  await sandbox.handleConfigSet({ config: { stripping: true } });
  assert.equal(dnrCalls, 2);
});

test('static and default dynamic DNR rules do not block mint, player, or get_watch endpoints', () => {
  const urls = [
    'https://www.youtube.com/embed/jNQXAC9IVRw?eb=1',
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false'
  ];

  const matchUrlFilter = (filter, url) => {
    if (!filter) return false;
    let re = filter.replace(/[.+?^{}()|[\]\\*]/g, '\\$&');
    re = re.replace(/\\\*/g, '.*');
    re = re.replace(/^\\\|\\\|/, '^https?://([^/]+\\.)?');
    re = re.replace(/^\\\|/, '^');
    re = re.replace(/\\\|$/, '$');
    re = re.replace(/\\\^/g, '(?:[^a-zA-Z0-9_.%-]|$)');
    return new RegExp(re, 'i').test(url);
  };

  const manifest = JSON.parse(read('extension/manifest.json'));
  const blockers = [];
  for (const res of manifest.declarative_net_request.rule_resources) {
    const rules = JSON.parse(read(`extension/${res.path}`));
    for (const rule of rules) {
      if (rule.action?.type !== 'block') continue;
      for (const url of urls) {
        let matched = false;
        if (rule.condition?.urlFilter) {
          try {
            if (matchUrlFilter(rule.condition.urlFilter, url)) matched = true;
          } catch {}
        }
        if (rule.condition?.regexFilter && new RegExp(rule.condition.regexFilter, 'i').test(url)) {
          matched = true;
        }
        if (matched) blockers.push({ ruleset: res.id, id: rule.id, url, condition: rule.condition });
      }
    }
  }
  assert.deepEqual(blockers, []);

  // Also check default dynamic rules (no block rules match any of the 3 URLs).
  const defaultDynamic = JSON.parse(JSON.stringify(rulesCtx.getDefaultDynamicRules({ trackingUrlCleanup: true })));
  const dynamicBlockers = defaultDynamic.filter(rule => {
    if (rule.action?.type !== 'block') return false;
    return urls.some(url =>
      (rule.condition?.urlFilter && matchUrlFilter(rule.condition.urlFilter, url)) ||
      (rule.condition?.regexFilter && new RegExp(rule.condition.regexFilter, 'i').test(url))
    );
  });
  assert.deepEqual(dynamicBlockers, []);
});
