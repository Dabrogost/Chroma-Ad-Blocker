const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('node:crypto');

const parserJsCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'subscriptions', 'parser.js'), 'utf8')
  .replace(/^export\s+/gm, '');

const remoteUrlJsCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'core', 'remoteUrl.js'), 'utf8')
  .replace(/^export\s+/gm, '')
  + '\n globalThis.__validateRemoteHttpsUrl = validateRemoteHttpsUrl;';

const userResourcesJsCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'scriptlets', 'userResources.js'), 'utf8')
  .replace("import { parseScriptletRule } from '../subscriptions/parser.js';", 'var parseScriptletRule = globalThis._parseScriptletRule;')
  .replace("import { validateRemoteHttpsUrl } from '../core/remoteUrl.js';", 'var validateRemoteHttpsUrl = globalThis._validateRemoteHttpsUrl;')
  .replace(/^export\s+/gm, '')
  + `
    globalThis.__userResourcesExports = {
      USER_SCRIPTLET_STORAGE_KEYS,
      validateUserScriptletSourceUrl,
      normalizeUserScriptletName,
      parseUserScriptletResourceText,
      parseLocalUserScriptletInput,
      parseUserScriptletRuleText,
      getUserScriptletSettings,
      getUserScriptletSource,
      addUserScriptletSource,
      updateUserScriptletSource,
      refreshUserScriptletSource,
      removeUserScriptletSource,
      setUserScriptletRuleText,
      exportUserScriptletSettings,
      stageUserScriptletSettings
    };
  `;

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadParser() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(parserJsCode, sandbox);
  return sandbox;
}

function makeHeaders(values = {}) {
  const lower = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    get: name => lower[String(name).toLowerCase()] || null
  };
}

function loadUserResources(options = {}) {
  const storage = options.storage || {};
  const parser = loadParser();
  const fetchCalls = [];
  const sandbox = {
    _parseScriptletRule: parser.parseScriptletRule,
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            if (Array.isArray(keys)) return Object.fromEntries(keys.map(key => [key, storage[key]]));
            if (typeof keys === 'string') return { [keys]: storage[keys] };
            return { ...storage };
          },
          set: async (values) => Object.assign(storage, values)
        }
      }
    },
    fetch: options.fetch || (async (url) => {
      fetchCalls.push({ url });
      return {
        ok: true,
        status: 200,
        headers: makeHeaders({ etag: '"v1"', 'last-modified': 'Fri, 19 Jun 2026 12:00:00 GMT' }),
        text: async () => options.fetchText || ''
      };
    }),
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    Uint8Array,
    Date: options.Date || Date,
    Math,
    console,
    setTimeout,
    clearTimeout,
    crypto: options.crypto || webcrypto
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(remoteUrlJsCode, sandbox);
  sandbox._validateRemoteHttpsUrl = sandbox.__validateRemoteHttpsUrl;
  vm.runInContext(userResourcesJsCode, sandbox);
  return { api: sandbox.__userResourcesExports, storage, fetchCalls };
}

test('user scriptlet resource parser', async (t) => {
  await t.test('parses one-line uBO resources and normalizes .js names', () => {
    const { api } = loadUserResources();
    const parsed = api.parseUserScriptletResourceText(
      'resource-name.js text/javascript (function() { window.__resourceLoaded = true; })();'
    );

    assert.strictEqual(parsed.resources.length, 1);
    assert.strictEqual(parsed.resources[0].name, 'resource-name');
    assert.strictEqual(parsed.resources[0].displayName, 'resource-name.js');
    assert.deepStrictEqual(plain(parsed.resources[0].aliases), ['resource-name.js', 'resource-name']);
    assert.match(parsed.resources[0].code, /__resourceLoaded/);
  });

  await t.test('parses user rules with existing subscription scriptlet syntax', () => {
    const { api } = loadUserResources();
    const parsed = api.parseUserScriptletRuleText([
      '! comment',
      'example.com##+js(resource-name.js)',
      'example.com##+js(custom-resource, "hello, world")',
      '~example.net##+js(global-resource)'
    ].join('\n'));

    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.rules.length, 3);
    assert.deepStrictEqual(plain(parsed.rules[0]), {
      domains: ['example.com'],
      excludedDomains: null,
      scriptlet: 'resource-name',
      args: [],
      runAt: 'document_start',
      source: 'user'
    });
    assert.deepStrictEqual(plain(parsed.rules[1].args), ['hello, world']);
    assert.deepStrictEqual(plain(parsed.rules[2]), {
      domains: null,
      excludedDomains: ['example.net'],
      scriptlet: 'global-resource',
      args: [],
      runAt: 'document_start',
      source: 'user'
    });
  });

  await t.test('rejects non-JavaScript resources', () => {
    const { api } = loadUserResources();
    assert.throws(
      () => api.parseUserScriptletResourceText('not-code text/plain alert(1)'),
      /No JavaScript scriptlet resources found/
    );
  });
});

test('user scriptlet resource storage manager', async (t) => {
  const resourceText = 'resource-name.js text/javascript (function() { window.__resourceLoaded = true; })();';

  await t.test('adds a source, stores cached code, and exposes only safe settings metadata', async () => {
    const { api, storage } = loadUserResources({ fetchText: resourceText });
    const added = await api.addUserScriptletSource({
      name: 'Example Resources',
      url: 'https://cdn.example.com/scriptlet-resources.js#ignored'
    });

    assert.strictEqual(added.ok, true);
    assert.strictEqual(storage.userScriptletSources.length, 1);
    assert.strictEqual(storage.userScriptletSources[0].url.endsWith('#ignored'), false);
    assert.strictEqual(storage.userScriptletSources[0].resourceCount, 1);
    assert.match(storage.userScriptletResources['resource-name'].code, /__resourceLoaded/);

    const rules = await api.setUserScriptletRuleText('example.com##+js(resource-name)');
    assert.deepStrictEqual(plain(rules), { ok: true, parsedRuleCount: 1 });
    assert.strictEqual(storage.userScriptletRules[0].scriptlet, 'resource-name');

    const settings = await api.getUserScriptletSettings();
    assert.strictEqual(JSON.stringify(settings).includes('__resourceLoaded'), false);
    assert.deepStrictEqual(plain(settings.availableResourceNames), ['resource-name.js']);
  });

  await t.test('rejects unsafe source URLs before fetch', async () => {
    const { api, fetchCalls } = loadUserResources({ fetchText: resourceText });

    const unsafeUrls = [
      'https://localhost/resource.js',
      'https://localhost./resource.js',
      'https://source.localhost./resource.js',
      'https://0.0.0.0/resource.js',
      'https://10.0.0.1/resource.js',
      'https://100.64.0.1/resource.js',
      'https://127.0.0.1/resource.js',
      'https://169.254.1.1/resource.js',
      'https://172.16.0.1/resource.js',
      'https://192.0.0.1/resource.js',
      'https://192.0.2.1/resource.js',
      'https://192.88.99.1/resource.js',
      'https://192.168.0.1/resource.js',
      'https://198.18.0.1/resource.js',
      'https://198.51.100.1/resource.js',
      'https://203.0.113.1/resource.js',
      'https://224.0.0.1/resource.js',
      'https://240.0.0.1/resource.js',
      'https://2130706433/resource.js',
      'https://0x7f000001/resource.js',
      'https://[::]/resource.js',
      'https://[::1]/resource.js',
      'https://[::ffff:127.0.0.1]/resource.js',
      'https://[::ffff:192.168.1.1]/resource.js',
      'https://[fc00::1]/resource.js',
      'https://[fd00::1]/resource.js',
      'https://[fe80::1]/resource.js',
      'https://[ff02::1]/resource.js',
      'https://[4000::1]/resource.js',
      'https://user:pass@example.com/resource.js',
      'https://example.com:8443/resource.js'
    ];
    for (const url of unsafeUrls) {
      assert.strictEqual(api.validateUserScriptletSourceUrl(url).ok, false, url);
    }

    assert.strictEqual(api.validateUserScriptletSourceUrl('https://example.com/resource.js').ok, true);
    assert.strictEqual(api.validateUserScriptletSourceUrl('https://93.184.216.34/resource.js').ok, true);
    assert.strictEqual(api.validateUserScriptletSourceUrl('https://[2606:4700:4700::1111]/resource.js').ok, true);
    assert.strictEqual(api.validateUserScriptletSourceUrl('https://[::ffff:8.8.8.8]/resource.js').ok, true);

    const added = await api.addUserScriptletSource({ url: 'https://127.0.0.1/resource.js' });
    assert.strictEqual(added.ok, false);
    assert.strictEqual(fetchCalls.length, 0);
  });

  await t.test('rejects a public-to-private resource redirect before accepting its body', async () => {
    let bodyRead = false;
    const { api, storage } = loadUserResources({
      fetch: async () => ({
        url: 'https://[::ffff:10.0.0.8]/resources.js',
        ok: true,
        status: 200,
        headers: makeHeaders(),
        text: async () => {
          bodyRead = true;
          return resourceText;
        }
      })
    });

    const added = await api.addUserScriptletSource({ url: 'https://cdn.example.com/resources.js' });

    assert.strictEqual(added.ok, false);
    assert.match(added.error, /Unsafe resource redirect/);
    assert.strictEqual(bodyRead, false);
    assert.strictEqual(storage.userScriptletSources, undefined);
    assert.strictEqual(storage.userScriptletResources, undefined);
  });

  await t.test('revalidates a stored resource URL before refresh fetch', async () => {
    let fetchCalled = false;
    const storage = {
      userScriptletSources: [{
        id: 'legacy-private',
        name: 'Legacy private',
        url: 'https://[fd00::5]/resources.js',
        lastError: null
      }],
      userScriptletResources: {}
    };
    const { api } = loadUserResources({
      storage,
      fetch: async () => {
        fetchCalled = true;
        throw new Error('must not fetch');
      }
    });

    const result = await api.refreshUserScriptletSource('legacy-private');

    assert.strictEqual(result.ok, false);
    assert.match(result.error, /Unsafe resource URL/);
    assert.strictEqual(fetchCalled, false);
    assert.match(storage.userScriptletSources[0].lastError, /Unsafe resource URL/);
  });

  await t.test('refresh errors preserve last good cached resources and store coarse error state', async () => {
    const storage = {};
    const first = loadUserResources({ storage, fetchText: resourceText });
    const added = await first.api.addUserScriptletSource({ url: 'https://cdn.example.com/resources.js' });
    assert.strictEqual(added.ok, true);
    const id = storage.userScriptletSources[0].id;
    const cachedCode = storage.userScriptletResources['resource-name'].code;

    const second = loadUserResources({
      storage,
      fetch: async () => ({
        ok: false,
        status: 503,
        headers: makeHeaders(),
        text: async () => ''
      })
    });
    const refreshed = await second.api.refreshUserScriptletSource(id);

    assert.strictEqual(refreshed.ok, false);
    assert.match(refreshed.error, /HTTP 503/);
    assert.strictEqual(storage.userScriptletResources['resource-name'].code, cachedCode);
    assert.match(storage.userScriptletSources[0].lastError, /HTTP 503/);
  });

  await t.test('refresh preserves all resources beyond one registration batch', async () => {
    const storage = {};
    const first = loadUserResources({ storage, fetchText: resourceText });
    const added = await first.api.addUserScriptletSource({ url: 'https://cdn.example.com/resources.js' });
    assert.strictEqual(added.ok, true);
    const id = storage.userScriptletSources[0].id;
    const resourceBundle = Array.from({ length: 101 }, (_, index) => (
      `resource-${index}.js text/javascript (() => { globalThis.__resource${index} = true; })();`
    )).join('\n');

    const second = loadUserResources({ storage, fetchText: resourceBundle });
    const refreshed = await second.api.refreshUserScriptletSource(id);

    assert.strictEqual(refreshed.ok, true);
    assert.strictEqual(refreshed.resourceCount, 101);
    assert.strictEqual(storage.userScriptletSources[0].resourceCount, 101);
    assert.strictEqual(storage.userScriptletSources[0].resourceNames.length, 101);
    assert.strictEqual(Object.keys(storage.userScriptletResources).length, 101);
    assert.match(storage.userScriptletResources['resource-100'].code, /__resource100/);

    const settings = await second.api.getUserScriptletSettings();
    assert.strictEqual(settings.sources[0].resourceNames.length, 101);
    assert.ok(settings.availableResourceNames.includes('resource-100.js'));
  });

  await t.test('not-modified refresh preserves cached resources', async () => {
    const storage = {};
    const first = loadUserResources({ storage, fetchText: resourceText });
    const added = await first.api.addUserScriptletSource({ url: 'https://cdn.example.com/resources.js' });
    assert.strictEqual(added.ok, true);
    const id = storage.userScriptletSources[0].id;
    const cachedCode = storage.userScriptletResources['resource-name'].code;

    const second = loadUserResources({
      storage,
      fetch: async () => ({
        ok: false,
        status: 304,
        headers: makeHeaders({ etag: '"v1"' }),
        text: async () => ''
      })
    });
    const refreshed = await second.api.refreshUserScriptletSource(id);

    assert.deepStrictEqual(plain(refreshed), { ok: true, notModified: true });
    assert.strictEqual(storage.userScriptletResources['resource-name'].code, cachedCode);
    assert.strictEqual(storage.userScriptletSources[0].lastError, null);
  });

  await t.test('duplicate resource names across sources are rejected atomically', async () => {
    const storage = {};
    const first = loadUserResources({ storage, fetchText: resourceText });
    const firstAdd = await first.api.addUserScriptletSource({ url: 'https://cdn.example.com/one.js' });
    assert.strictEqual(firstAdd.ok, true);

    const second = loadUserResources({ storage, fetchText: resourceText });
    const secondAdd = await second.api.addUserScriptletSource({ url: 'https://cdn.example.com/two.js' });

    assert.strictEqual(secondAdd.ok, false);
    assert.match(secondAdd.error, /already exists/);
    assert.strictEqual(storage.userScriptletSources.length, 1);
    assert.strictEqual(Object.keys(storage.userScriptletResources).length, 1);
  });

  await t.test('removing a source clears cached resources and matching user rules', async () => {
    const storage = {};
    const { api } = loadUserResources({
      storage,
      fetch: async (url) => {
        const isSecond = String(url).includes('/two.js');
        const name = isSecond ? 'beta.js' : 'alpha.js';
        return {
          ok: true,
          status: 200,
          headers: makeHeaders(),
          text: async () => `${name} text/javascript (function() { window.__${name.slice(0, -3)} = true; })();`
        };
      }
    });

    const alpha = await api.addUserScriptletSource({ url: 'https://cdn.example.com/one.js' });
    const beta = await api.addUserScriptletSource({ url: 'https://cdn.example.com/two.js' });
    assert.strictEqual(alpha.ok, true);
    assert.strictEqual(beta.ok, true);

    const alphaId = storage.userScriptletSources[0].id;
    const betaId = storage.userScriptletSources[1].id;
    const saved = await api.setUserScriptletRuleText([
      '! keep comment',
      'example.com##+js(alpha)',
      'twitch.tv##+js(beta)'
    ].join('\n'));
    assert.deepStrictEqual(plain(saved), { ok: true, parsedRuleCount: 2 });

    const removedAlpha = await api.removeUserScriptletSource(alphaId);
    assert.deepStrictEqual(plain(removedAlpha), { ok: true });
    assert.strictEqual(storage.userScriptletResources.alpha, undefined);
    assert.ok(storage.userScriptletResources.beta);
    assert.doesNotMatch(storage.userScriptletRuleText, /alpha/);
    assert.match(storage.userScriptletRuleText, /beta/);
    assert.deepStrictEqual(plain(storage.userScriptletRules.map(rule => rule.scriptlet)), ['beta']);

    const removedBeta = await api.removeUserScriptletSource(betaId);
    assert.deepStrictEqual(plain(removedBeta), { ok: true });
    assert.deepStrictEqual(plain(storage.userScriptletResources), {});
    assert.strictEqual(storage.userScriptletRuleText, '');
    assert.deepStrictEqual(plain(storage.userScriptletRules), []);
  });

  await t.test('stages a complete deterministic storage image without mutation', () => {
    const storage = {
      userScriptletSources: [{ id: 'old-source' }],
      userScriptletResources: { old: { code: 'old code' } },
      userScriptletRuleText: 'old.example##+js(old)',
      userScriptletRules: [{ scriptlet: 'old' }]
    };
    const before = plain(storage);
    const { api } = loadUserResources({ storage });
    const payload = {
      sources: [{ name: 'Imported', url: 'https://cdn.example.com/resources.js#ignored' }],
      ruleText: 'example.org##+js(imported-scriptlet.js)'
    };

    const first = api.stageUserScriptletSettings(payload, { importedAt: 1234 });
    const second = api.stageUserScriptletSettings(payload, { importedAt: 1234 });

    assert.strictEqual(first.ok, true);
    assert.deepStrictEqual(plain(storage), before);
    assert.deepStrictEqual(plain(first), plain(second));
    assert.strictEqual(first.storage.userScriptletSources.length, 1);
    assert.strictEqual(first.storage.userScriptletSources[0].addedAt, 1234);
    assert.strictEqual(first.storage.userScriptletSources[0].url, 'https://cdn.example.com/resources.js');
    assert.match(first.storage.userScriptletSources[0].id, /^usr_import_/);
    assert.deepStrictEqual(plain(first.storage.userScriptletResources), {});
    assert.strictEqual(first.storage.userScriptletRuleText, payload.ruleText);
    assert.strictEqual(first.storage.userScriptletRules[0].scriptlet, 'imported-scriptlet');
    assert.strictEqual(first.importedSources, 1);
    assert.strictEqual(first.importedRules, 1);
  });

  await t.test('malformed imported rule text is rejected without erasing stored state', async () => {
    const storage = {
      userScriptletSources: [{ id: 'old-source', url: 'https://cdn.example.com/old.js' }],
      userScriptletResources: { old: { name: 'old', code: 'function oldCode() {}' } },
      userScriptletRuleText: 'old.example##+js(old)',
      userScriptletRules: [{ scriptlet: 'old' }]
    };
    const before = plain(storage);
    const { api } = loadUserResources({ storage });
    const payload = {
      sources: [{ name: 'Imported', url: 'https://cdn.example.com/imported.js' }],
      ruleText: 'example.org##+js('
    };

    const staged = api.stageUserScriptletSettings(payload);
    assert.strictEqual(staged.ok, false);
    assert.match(staged.error, /Invalid user-scriptlet rule at line 1/);
    assert.strictEqual(staged.storage, undefined);
    assert.deepStrictEqual(plain(storage), before);

  });

  await t.test('invalid or duplicate imported sources fail validation instead of being dropped', () => {
    const { api } = loadUserResources();

    const unsafe = api.stageUserScriptletSettings({
      sources: [{ url: 'https://127.0.0.1/resources.js' }],
      ruleText: ''
    });
    assert.strictEqual(unsafe.ok, false);
    assert.match(unsafe.error, /Invalid user-scriptlet source URL/);

    const duplicate = api.stageUserScriptletSettings({
      sources: [
        { url: 'https://cdn.example.com/resources.js#one' },
        { url: 'https://cdn.example.com/resources.js#two' }
      ],
      ruleText: ''
    });
    assert.strictEqual(duplicate.ok, false);
    assert.match(duplicate.error, /Duplicate user-scriptlet source URL/);
  });

  await t.test('concurrent refresh and remove does not resurrect deleted source or its resources', async () => {
    for (const outcome of ['resolve', 'reject']) {
      let resolveFetch;
      let rejectFetch;
      const pendingFetch = new Promise((resolve, reject) => {
        resolveFetch = resolve;
        rejectFetch = reject;
      });
      let isRefreshCall = false;
      const storage = {};
      const { api } = loadUserResources({
        storage,
        fetch: async () => {
          if (!isRefreshCall) {
            return {
              ok: true,
              status: 200,
              headers: makeHeaders({ etag: '"v1"' }),
              text: async () => 'alpha.js text/javascript (() => { globalThis.__alpha = 1; })();'
            };
          }
          return pendingFetch;
        }
      });

      const added = await api.addUserScriptletSource({ url: 'https://cdn.example.com/alpha.js' });
      assert.strictEqual(added.ok, true);
      const sourceId = storage.userScriptletSources[0].id;

      isRefreshCall = true;
      const refreshPromise = api.refreshUserScriptletSource(sourceId);
      await new Promise(resolve => setImmediate(resolve));

      const removed = await api.removeUserScriptletSource(sourceId);
      assert.deepStrictEqual(plain(removed), { ok: true });
      assert.strictEqual(storage.userScriptletSources.length, 0);
      assert.strictEqual(storage.userScriptletResources.alpha, undefined);

      if (outcome === 'resolve') {
        resolveFetch({
          ok: true,
          status: 200,
          headers: makeHeaders({ etag: '"v2"' }),
          text: async () => 'alpha.js text/javascript (() => { globalThis.__alpha = 2; })();'
        });
      } else {
        rejectFetch(new Error('network timeout'));
      }

      const refreshResult = await refreshPromise;
      assert.strictEqual(refreshResult.ok, false);
      assert.strictEqual(storage.userScriptletSources.length, 0, `${outcome}: removed source must not resurrect`);
      assert.strictEqual(storage.userScriptletResources.alpha, undefined, `${outcome}: removed resource must not resurrect`);
    }
  });

  await t.test('concurrent refreshes across distinct sources preserve all updates and handle parse errors', async () => {
    const deferredByUrl = new Map();
    const makeDeferred = () => {
      let resolve;
      const promise = new Promise(r => { resolve = r; });
      return { promise, resolve };
    };
    let refreshMode = false;
    const storage = {};
    const { api } = loadUserResources({
      storage,
      fetch: async (url) => {
        if (!refreshMode) {
          const name = String(url).includes('one') ? 'one.js' : 'two.js';
          return {
            ok: true,
            status: 200,
            headers: makeHeaders(),
            text: async () => `${name} text/javascript (() => { globalThis.__${name.slice(0, -3)} = 1; })();`
          };
        }
        return deferredByUrl.get(String(url)).promise;
      }
    });

    await api.addUserScriptletSource({ url: 'https://cdn.example.com/one.js' });
    await api.addUserScriptletSource({ url: 'https://cdn.example.com/two.js' });
    const id1 = storage.userScriptletSources[0].id;
    const id2 = storage.userScriptletSources[1].id;

    refreshMode = true;
    const d1 = makeDeferred();
    const d2 = makeDeferred();
    deferredByUrl.set('https://cdn.example.com/one.js', d1);
    deferredByUrl.set('https://cdn.example.com/two.js', d2);

    const p1 = api.refreshUserScriptletSource(id1);
    const p2 = api.refreshUserScriptletSource(id2);
    await new Promise(resolve => setImmediate(resolve));

    d2.resolve({
      ok: true,
      status: 200,
      headers: makeHeaders(),
      text: async () => 'two.js text/javascript (() => { globalThis.__two = 2; })();'
    });
    d1.resolve({
      ok: true,
      status: 200,
      headers: makeHeaders(),
      text: async () => 'one.js text/javascript (() => { globalThis.__one = 2; })();'
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r2.ok, true);
    assert.match(storage.userScriptletResources.one.code, /__one = 2/);
    assert.match(storage.userScriptletResources.two.code, /__two = 2/);
    assert.ok(storage.userScriptletSources[0].lastUpdated > 0);
    assert.ok(storage.userScriptletSources[1].lastUpdated > 0);

    // Invalid parsed resource response must return { ok: false, error } and record lastError
    const dInvalid = makeDeferred();
    deferredByUrl.set('https://cdn.example.com/one.js', dInvalid);
    const pInvalid = api.refreshUserScriptletSource(id1);
    dInvalid.resolve({
      ok: true,
      status: 200,
      headers: makeHeaders(),
      text: async () => 'not valid javascript resource format'
    });
    const rInvalid = await pInvalid;
    assert.strictEqual(rInvalid.ok, false);
    assert.match(rInvalid.error, /No JavaScript scriptlet resources found/);
    assert.match(storage.userScriptletSources.find(s => s.id === id1).lastError, /No JavaScript scriptlet resources found/);
    assert.match(storage.userScriptletResources.one.code, /__one = 2/);
  });

  await t.test('concurrent identical addUserScriptletSource calls reject duplicates cleanly', async () => {
    const storage = {};
    const { api } = loadUserResources({
      storage,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: makeHeaders(),
        text: async () => 'dup.js text/javascript (() => { globalThis.__dup = 1; })();'
      })
    });

    const [first, second] = await Promise.all([
      api.addUserScriptletSource({ url: 'https://cdn.example.com/dup.js' }),
      api.addUserScriptletSource({ url: 'https://cdn.example.com/dup.js' })
    ]);

    const okCount = [first, second].filter(r => r.ok === true).length;
    const dupFailCount = [first, second].filter(r => r.ok === false && /already/i.test(r.error)).length;
    assert.strictEqual(okCount, 1);
    assert.strictEqual(dupFailCount, 1);
    assert.strictEqual(storage.userScriptletSources.length, 1);
  });

  await t.test('parses and prunes domainless ##+js(...) rules without dropping them as comments', async () => {
    const { api, storage } = loadUserResources({
      fetch: async url => ({
        ok: true,
        status: 200,
        headers: makeHeaders(),
        text: async () => url.includes('global')
          ? 'global-helper.js text/javascript (() => { globalThis.__global = 1; })();'
          : 'keep-helper.js text/javascript (() => { globalThis.__keep = 1; })();'
      })
    });

    const parsed = api.parseUserScriptletRuleText([
      '! Filter list header comment',
      '# Host-style comment',
      '##+js(global-helper, arg1)',
      'example.com##+js(keep-helper)'
    ].join('\n'));
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.errors.length, 0);
    assert.strictEqual(parsed.rules.length, 2);
    assert.strictEqual(parsed.rules[0].domains, null);
    assert.strictEqual(parsed.rules[0].scriptlet, 'global-helper');
    assert.deepStrictEqual(plain(parsed.rules[0].args), ['arg1']);

    const globalSrc = await api.addUserScriptletSource({ url: 'https://cdn.example.com/global.js' });
    await api.addUserScriptletSource({ url: 'https://cdn.example.com/keep.js' });
    const saved = await api.setUserScriptletRuleText([
      '# comment line',
      '##+js(global-helper, arg1)',
      'example.com##+js(keep-helper)'
    ].join('\n'));
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(storage.userScriptletRules.length, 2);

    await api.removeUserScriptletSource(globalSrc.source.id);
    assert.strictEqual(storage.userScriptletRuleText, '# comment line\nexample.com##+js(keep-helper)');
    assert.strictEqual(storage.userScriptletRules.length, 1);
    assert.strictEqual(storage.userScriptletRules[0].scriptlet, 'keep-helper');
  });

  await t.test('resource parser preserves JS division lines and skips base64 non-JS resources', () => {
    const { api } = loadUserResources();
    const bundle = [
      'calc.js text/javascript;charset=utf-8',
      'function ratio(total, count) {',
      '  return total/count',
      '}',
      '',
      'pixel.png image/png;base64 iVBORw0KGgoAAAANSUhEUg==',
      '',
      'other.js application/javascript (function() { window.__other = true; })();'
    ].join('\n');

    const parsed = api.parseUserScriptletResourceText(bundle);
    assert.strictEqual(parsed.resources.length, 2);
    assert.strictEqual(parsed.skipped.unsupportedMime, 1);
    assert.strictEqual(parsed.resources[0].name, 'calc');
    assert.match(parsed.resources[0].code, /return total\/count/);
    assert.doesNotMatch(parsed.resources[0].code, /pixel\.png|iVBOR/);
    assert.strictEqual(parsed.resources[1].name, 'other');
  });

  await t.test('refresh avoids conditional headers and rejects 304 when cached resources for the source are missing', async () => {
    const seenHeaders = [];
    const storage = {
      userScriptletSources: [{
        id: 'missing-cache',
        name: 'Missing Cache',
        url: 'https://cdn.example.com/missing.js',
        etag: '"v9"',
        lastModified: 'Fri, 19 Jun 2026 12:00:00 GMT',
        lastError: null,
        resourceCount: 1,
        resourceNames: ['alpha.js']
      }],
      userScriptletResources: {}
    };
    const { api } = loadUserResources({
      storage,
      fetch: async (_url, init) => {
        seenHeaders.push(init?.headers || {});
        return {
          ok: false,
          status: 304,
          headers: makeHeaders({ etag: '"v9"' }),
          text: async () => ''
        };
      }
    });

    const res = await api.refreshUserScriptletSource('missing-cache');
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /cache.*missing.*304/i);
    assert.deepStrictEqual(plain(seenHeaders), [{}]);
  });
});

test('local user scriptlet sources', async (t) => {
  await t.test('parses plain JavaScript with friendly or .js name and uBO resource pastes', () => {
    const { api } = loadUserResources();

    const plainFriendly = api.parseLocalUserScriptletInput('(() => { window.__ok = 1; })();', {
      name: 'Unlock Scroll'
    });
    assert.strictEqual(plainFriendly.resources.length, 1);
    assert.strictEqual(plainFriendly.resources[0].name, 'unlock-scroll');
    assert.strictEqual(plainFriendly.resources[0].displayName, 'unlock-scroll.js');
    assert.strictEqual(plainFriendly.resources[0].mime, 'text/javascript');
    assert.match(plainFriendly.resources[0].code, /__ok = 1/);

    const plainWithExt = api.parseLocalUserScriptletInput('(() => { window.__ext = 1; })();', {
      name: 'My-Fix.js'
    });
    assert.strictEqual(plainWithExt.resources[0].name, 'my-fix');
    assert.strictEqual(plainWithExt.resources[0].displayName, 'My-Fix.js');

    const uboMulti = api.parseLocalUserScriptletInput([
      'first.js text/javascript (() => { window.__first = 1; })();',
      'second.js application/javascript (() => { window.__second = 2; })();'
    ].join('\n'));
    assert.strictEqual(uboMulti.resources.length, 2);
    assert.deepStrictEqual(plain(uboMulti.resources.map(r => r.name)), ['first', 'second']);

    // Plain JS containing a template literal line that looks like a header must not split
    const templatePlain = api.parseLocalUserScriptletInput([
      'const msg = `',
      'fake.js text/javascript not-a-resource',
      '`;',
      'window.__msg = msg;'
    ].join('\n'), { name: 'safe-template' });
    assert.strictEqual(templatePlain.resources.length, 1);
    assert.strictEqual(templatePlain.resources[0].name, 'safe-template');
    assert.match(templatePlain.resources[0].code, /fake\.js text\/javascript/);

    assert.throws(
      () => api.parseLocalUserScriptletInput('not-code.txt text/plain hello'),
      /No JavaScript scriptlet resources found/
    );
    assert.throws(
      () => api.parseLocalUserScriptletInput('(() => {})();', { name: '' }),
      /Resource name is required/
    );
    assert.throws(
      () => api.parseLocalUserScriptletInput('   ', { name: 'empty' }),
      /Scriptlet code is required/
    );
    assert.throws(
      () => api.parseLocalUserScriptletInput('x'.repeat(512 * 1024 + 1), { name: 'huge' }),
      /exceeds .* limit/i
    );
  });

  await t.test('supports add, safe listing, edit, collision checks, refresh rejection, and removal pruning', async () => {
    const storage = {};
    const { api, fetchCalls } = loadUserResources({
      storage,
      fetchText: 'remote-patch.js text/javascript (() => { window.__remote = 1; })();'
    });

    const remote = await api.addUserScriptletSource({
      name: 'Remote Source',
      url: 'https://cdn.example.com/remote.js'
    });
    assert.strictEqual(remote.ok, true);

    // Collision with remote source is rejected atomically
    const collision = await api.addUserScriptletSource({
      kind: 'local',
      name: 'remote-patch',
      text: '(() => { window.__shadow = 1; })();'
    });
    assert.strictEqual(collision.ok, false);
    assert.match(collision.error, /already exists/);
    assert.strictEqual(storage.userScriptletSources.length, 1);

    const added = await api.addUserScriptletSource({
      kind: 'local',
      name: 'Unlock Scroll',
      text: '(() => { window.__localSecret = 1; })();'
    });
    assert.strictEqual(added.ok, true);
    assert.strictEqual(added.source.kind, 'local');
    assert.strictEqual(added.source.url, '');
    assert.deepStrictEqual(plain(added.resourceNames), ['unlock-scroll.js']);
    assert.strictEqual(fetchCalls.length, 1);

    // getUserScriptletSettings never exposes raw local script code
    const settings = await api.getUserScriptletSettings();
    assert.strictEqual(JSON.stringify(settings).includes('__localSecret'), false);
    const localMeta = settings.sources.find(s => s.id === added.source.id);
    assert.strictEqual(localMeta.kind, 'local');
    assert.strictEqual(localMeta.text, undefined);

    // getUserScriptletSource returns raw text for local sources and rejects URL sources
    const fetchedLocal = await api.getUserScriptletSource(added.source.id);
    assert.strictEqual(fetchedLocal.ok, true);
    assert.strictEqual(fetchedLocal.source.text, '(() => { window.__localSecret = 1; })();');
    assert.strictEqual((await api.getUserScriptletSource(remote.source.id)).ok, false);

    // refresh rejects local sources without calling fetch
    const refreshed = await api.refreshUserScriptletSource(added.source.id);
    assert.strictEqual(refreshed.ok, false);
    assert.match(refreshed.error, /cannot be refreshed/i);
    assert.strictEqual(fetchCalls.length, 1);

    // Save rules referencing the local script
    await api.setUserScriptletRuleText([
      'example.com##+js(unlock-scroll)',
      'example.net##+js(remote-patch)'
    ].join('\n'));
    assert.strictEqual(storage.userScriptletRules.length, 2);

    // Update local script rejects collision with another source and rejects URL sources
    assert.strictEqual(
      (await api.updateUserScriptletSource(added.source.id, {
        name: 'remote-patch',
        text: '(() => {})();'
      })).ok,
      false
    );
    assert.strictEqual(
      (await api.updateUserScriptletSource(remote.source.id, {
        name: 'remote-patch',
        text: '(() => {})();'
      })).ok,
      false
    );

    // Rename local script keeps existing rules intact (so they show Missing until updated)
    const updated = await api.updateUserScriptletSource(added.source.id, {
      name: 'scroll-fix',
      text: '(() => { window.__localSecret = 2; })();'
    });
    assert.strictEqual(updated.ok, true);
    assert.deepStrictEqual(plain(updated.resourceNames), ['scroll-fix.js']);
    assert.strictEqual(storage.userScriptletResources['unlock-scroll'], undefined);
    assert.match(storage.userScriptletResources['scroll-fix'].code, /__localSecret = 2/);
    assert.strictEqual(storage.userScriptletRules.length, 2);

    // Update back to unlock-scroll and remove to verify rule pruning
    await api.updateUserScriptletSource(added.source.id, {
      name: 'unlock-scroll',
      text: '(() => { window.__localSecret = 3; })();'
    });
    const removed = await api.removeUserScriptletSource(added.source.id);
    assert.strictEqual(removed.ok, true);
    assert.strictEqual(storage.userScriptletResources['unlock-scroll'], undefined);
    assert.doesNotMatch(storage.userScriptletRuleText, /unlock-scroll/);
    assert.match(storage.userScriptletRuleText, /remote-patch/);
  });

  await t.test('exports and deterministically stages mixed URL and local backups', async () => {
    const storage = {};
    const { api } = loadUserResources({
      storage,
      fetchText: 'remote-only.js text/javascript (() => { window.__remoteSecret = 1; })();'
    });

    await api.addUserScriptletSource({
      name: 'Remote',
      url: 'https://cdn.example.com/remote.js'
    });
    await api.addUserScriptletSource({
      kind: 'local',
      name: 'Local Bundle',
      text: 'local-one.js text/javascript (() => { window.__localOne = 1; })();'
    });
    await api.setUserScriptletRuleText('example.com##+js(local-one)\nexample.org##+js(remote-only)');

    const exported = await api.exportUserScriptletSettings();
    assert.strictEqual(exported.sources.length, 2);
    assert.deepStrictEqual(plain(exported.sources[0]), {
      name: 'Remote',
      url: 'https://cdn.example.com/remote.js'
    });
    assert.deepStrictEqual(plain(exported.sources[1]), {
      kind: 'local',
      name: 'Local Bundle',
      text: 'local-one.js text/javascript (() => { window.__localOne = 1; })();'
    });
    assert.strictEqual(JSON.stringify(exported).includes('__remoteSecret'), false);

    const stagedA = api.stageUserScriptletSettings(exported, { importedAt: 4242 });
    const stagedB = api.stageUserScriptletSettings(exported, { importedAt: 4242 });
    assert.strictEqual(stagedA.ok, true);
    assert.deepStrictEqual(plain(stagedA), plain(stagedB));
    assert.strictEqual(stagedA.importedSources, 2);
    assert.strictEqual(stagedA.importedRules, 2);
    assert.strictEqual(stagedA.storage.userScriptletSources[0].kind, 'url');
    assert.strictEqual(stagedA.storage.userScriptletSources[1].kind, 'local');
    assert.strictEqual(stagedA.storage.userScriptletResources['remote-only'], undefined);
    assert.ok(stagedA.storage.userScriptletResources['local-one']);
    assert.match(stagedA.storage.userScriptletResources['local-one'].code, /__localOne = 1/);
    assert.strictEqual(stagedA.storage.userScriptletResources['local-one'].sha256, null);

    // Invalid backup entries fail cleanly without mutating storage
    assert.strictEqual(api.stageUserScriptletSettings({
      sources: [{ kind: 'bogus', url: 'https://cdn.example.com/x.js' }],
      ruleText: ''
    }).ok, false);
    assert.strictEqual(api.stageUserScriptletSettings({
      sources: [{ kind: 'local', name: 'Bad', url: 'https://cdn.example.com/x.js', text: '(() => {})();' }],
      ruleText: ''
    }).ok, false);
    assert.strictEqual(api.stageUserScriptletSettings({
      sources: [{ kind: 'url', url: 'https://cdn.example.com/x.js', text: '(() => {})();' }],
      ruleText: ''
    }).ok, false);
    assert.strictEqual(api.stageUserScriptletSettings({
      sources: [
        { kind: 'local', name: 'dup', text: '(() => { window.__a = 1; })();' },
        { kind: 'local', name: 'dup.js', text: '(() => { window.__b = 2; })();' }
      ],
      ruleText: ''
    }).ok, false);
    assert.strictEqual(api.stageUserScriptletSettings({
      sources: [{ kind: 'local', name: 'missing-text' }],
      ruleText: ''
    }).ok, false);
  });
});
