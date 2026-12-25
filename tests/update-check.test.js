const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const updateCheckCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background', 'updateCheck.js'), 'utf8')
  .replace(/^export\s+/gm, '')
  + '\nglobalThis.__updateCheckExports = { checkForUpdate, selectReleaseAsset, selectUpdateManifestAsset, normalizeReleaseMetadata };';

function createSandbox({
  manifestVersion = '1.0.1',
  releaseResponse,
  initialStorage = {}
} = {}) {
  const storageState = { ...initialStorage };
  const fetchCalls = [];
  const sandbox = {
    console,
    Date,
    chrome: {
      runtime: {
        getManifest: () => ({ name: 'Chroma Ad-Blocker', version: manifestVersion })
      },
      storage: {
        local: {
          get: async key => ({ [key]: storageState[key] }),
          set: async value => Object.assign(storageState, value)
        }
      }
    },
    fetch: async (url, options) => {
      fetchCalls.push({ url, options });
      return releaseResponse || { ok: false };
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(updateCheckCode, sandbox);
  return {
    sandbox,
    storageState,
    fetchCalls,
    api: sandbox.__updateCheckExports
  };
}

function makeRelease({
  tag = 'v1.0.2',
  assetName = 'chroma-ad-blocker-v1.0.2.zip',
  assetUrl,
  size = 153600,
  includeUpdateManifest = true
} = {}) {
  const assets = [];
  if (assetName) {
    assets.push({
      name: assetName,
      browser_download_url: assetUrl || `https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/${tag}/${assetName}`,
      size,
      content_type: 'application/zip',
      updated_at: '2026-06-20T00:00:00Z'
    });
  }
  if (includeUpdateManifest) {
    assets.push({
      name: 'updates.json',
      browser_download_url: `https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/${tag}/updates.json`,
      size: 160,
      content_type: 'application/json',
      updated_at: '2026-06-20T00:00:00Z'
    });
  }

  return {
    tag_name: tag,
    name: `Chroma ${tag}`,
    html_url: `https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/tag/${tag}`,
    published_at: '2026-06-20T00:00:00Z',
    prerelease: false,
    draft: false,
    assets
  };
}

test('update check release ZIP metadata', async (t) => {
  await t.test('selects only the exact versioned Chroma release ZIP', () => {
    const { api } = createSandbox();
    const release = makeRelease({
      tag: 'v1.0.2',
      assetName: 'chroma-ad-blocker-v1.0.2.zip'
    });

    const asset = api.selectReleaseAsset(release, '1.0.2');
    assert.strictEqual(asset.name, 'chroma-ad-blocker-v1.0.2.zip');
    assert.strictEqual(asset.downloadUrl, 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip');
    assert.strictEqual(api.selectUpdateManifestAsset(release).name, 'updates.json');

    assert.strictEqual(api.selectReleaseAsset(makeRelease({ assetName: 'source.zip' }), '1.0.2'), null);
    assert.strictEqual(api.selectReleaseAsset(makeRelease({
      assetUrl: 'https://example.com/chroma-ad-blocker-v1.0.2.zip'
    }), '1.0.2'), null);
    assert.strictEqual(api.selectReleaseAsset(makeRelease({
      assetUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/../../../../../attacker/evil/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip'
    }), '1.0.2'), null);
    assert.strictEqual(api.selectReleaseAsset(makeRelease({
      assetUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/other.zip?x=/chroma-ad-blocker-v1.0.2.zip'
    }), '1.0.2'), null);
    assert.strictEqual(api.selectReleaseAsset(makeRelease({
      assetUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2%2F..%2Fevil/chroma-ad-blocker-v1.0.2.zip'
    }), '1.0.2'), null);
    assert.strictEqual(api.selectUpdateManifestAsset({
      assets: [{
        name: 'updates.json',
        browser_download_url: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/../../../../../attacker/evil/releases/download/v1.0.2/updates.json'
      }]
    }), null);
    assert.strictEqual(api.selectUpdateManifestAsset(makeRelease({ includeUpdateManifest: false })), null);
  });

  await t.test('returns and caches direct ZIP metadata for available updates', async () => {
    const release = makeRelease();
    const { api, storageState, fetchCalls } = createSandbox({
      releaseResponse: {
        ok: true,
        json: async () => release
      }
    });

    const result = await api.checkForUpdate();
    assert.strictEqual(result.updateAvailable, true);
    assert.strictEqual(result.latestVersion, '1.0.2');
    assert.strictEqual(result.release.version, '1.0.2');
    assert.strictEqual(result.assetStatus, 'found');
    assert.strictEqual(result.asset.name, 'chroma-ad-blocker-v1.0.2.zip');
    assert.strictEqual(result.updateManifestStatus, 'found');
    assert.strictEqual(result.updateManifestAsset.name, 'updates.json');
    assert.strictEqual(fetchCalls.length, 1);

    assert.strictEqual(storageState.updateCheckCache.latestVersion, '1.0.2');
    assert.strictEqual(storageState.updateCheckCache.asset.downloadUrl, result.asset.downloadUrl);
    assert.strictEqual(storageState.updateCheckCache.updateManifestAsset.downloadUrl, result.updateManifestAsset.downloadUrl);

    const cached = await api.checkForUpdate();
    assert.strictEqual(cached.updateAvailable, true);
    assert.strictEqual(cached.asset.name, 'chroma-ad-blocker-v1.0.2.zip');
    assert.strictEqual(cached.updateManifestAsset.name, 'updates.json');
    assert.strictEqual(fetchCalls.length, 1);
  });

  await t.test('reports missing asset without hiding the available update', async () => {
    const { api } = createSandbox({
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ assetName: null })
      }
    });

    const result = await api.checkForUpdate();
    assert.strictEqual(result.updateAvailable, true);
    assert.strictEqual(result.latestVersion, '1.0.2');
    assert.strictEqual(result.assetStatus, 'missing');
    assert.strictEqual(result.asset, null);
  });

  await t.test('compares 2-part and 4-part versions and rejects prerelease downgrades cleanly', async () => {
    const fourPart = createSandbox({
      manifestVersion: '1.10.2',
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ tag: 'v1.10.2.1', assetName: 'chroma-ad-blocker-v1.10.2.1.zip' })
      }
    });
    const resFour = await fourPart.api.checkForUpdate({ force: true });
    assert.strictEqual(resFour.updateAvailable, true);
    assert.strictEqual(resFour.latestVersion, '1.10.2.1');

    const twoPart = createSandbox({
      manifestVersion: '1.0',
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ tag: 'v1.0.1', assetName: 'chroma-ad-blocker-v1.0.1.zip' })
      }
    });
    const resTwo = await twoPart.api.checkForUpdate({ force: true });
    assert.strictEqual(resTwo.updateAvailable, true);

    const equalFour = createSandbox({
      manifestVersion: '1.10.2.0',
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ tag: 'v1.10.2', assetName: 'chroma-ad-blocker-v1.10.2.zip' })
      }
    });
    const resEq = await equalFour.api.checkForUpdate({ force: true });
    assert.strictEqual(resEq.updateAvailable, false);

    const pre = createSandbox({
      manifestVersion: '1.10.2',
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ tag: 'v1.10.2-beta.1', assetName: 'chroma-ad-blocker-v1.10.2-beta.1.zip' })
      }
    });
    const resPre = await pre.api.checkForUpdate({ force: true });
    assert.strictEqual(resPre.updateAvailable, false);

    const higherPre = createSandbox({
      manifestVersion: '1.10.2',
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ tag: 'v1.11.0-beta.1', assetName: 'chroma-ad-blocker-v1.11.0-beta.1.zip' })
      }
    });
    const resHigherPre = await higherPre.api.checkForUpdate({ force: true });
    assert.strictEqual(resHigherPre.updateAvailable, false);
  });

  await t.test('ignores future-timestamped cache, skips draft/prerelease, and surfaces rate limits', async () => {
    const futureCache = createSandbox({
      manifestVersion: '1.0.1',
      initialStorage: {
        updateCheckCache: {
          latestVersion: '1.0.1',
          checkedAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
          release: { version: '1.0.1' },
          asset: null,
          assetStatus: 'none'
        }
      },
      releaseResponse: {
        ok: true,
        json: async () => makeRelease({ tag: 'v1.0.2' })
      }
    });
    const skewedResult = await futureCache.api.checkForUpdate();
    assert.strictEqual(futureCache.fetchCalls.length, 1);
    assert.strictEqual(skewedResult.updateAvailable, true);
    assert.strictEqual(skewedResult.latestVersion, '1.0.2');

    const draftRelease = makeRelease({ tag: 'v1.0.9' });
    draftRelease.draft = true;
    const draftBox = createSandbox({
      manifestVersion: '1.0.1',
      releaseResponse: { ok: true, json: async () => draftRelease }
    });
    const draftRes = await draftBox.api.checkForUpdate({ force: true });
    assert.strictEqual(draftRes.updateAvailable, false);
    assert.strictEqual(draftRes.assetStatus, 'none');

    const preRelease = makeRelease({ tag: 'v1.0.9' });
    preRelease.prerelease = true;
    const preBox = createSandbox({
      manifestVersion: '1.0.1',
      releaseResponse: { ok: true, json: async () => preRelease }
    });
    const preRes = await preBox.api.checkForUpdate({ force: true });
    assert.strictEqual(preRes.updateAvailable, false);

    const rate403 = createSandbox({
      releaseResponse: {
        ok: false,
        status: 403,
        headers: { get: name => (name.toLowerCase() === 'x-ratelimit-remaining' ? '0' : null) }
      }
    });
    const res403 = await rate403.api.checkForUpdate({ force: true });
    assert.strictEqual(res403.updateAvailable, false);
    assert.strictEqual(res403.assetStatus, 'rate-limited');

    const rate429 = createSandbox({
      releaseResponse: { ok: false, status: 429, headers: { get: () => null } }
    });
    const res429 = await rate429.api.checkForUpdate({ force: true });
    assert.strictEqual(res429.updateAvailable, false);
    assert.strictEqual(res429.assetStatus, 'rate-limited');
  });

  await t.test('attaches AbortSignal timeout when AbortController is available', async () => {
    const fetchCalls = [];
    const sandbox = {
      console,
      Date,
      URL,
      AbortController,
      setTimeout,
      clearTimeout,
      chrome: {
        runtime: { getManifest: () => ({ name: 'Chroma Ad-Blocker', version: '1.0.1' }) },
        storage: { local: { get: async () => ({}), set: async () => {} } }
      },
      fetch: async (url, options) => {
        fetchCalls.push({ url, options });
        return { ok: true, json: async () => makeRelease() };
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(updateCheckCode, sandbox);
    await sandbox.__updateCheckExports.checkForUpdate({ force: true });
    assert.strictEqual(fetchCalls.length, 1);
    assert.ok(fetchCalls[0].options.signal, 'Expected AbortSignal to be passed to fetch');
  });
});
