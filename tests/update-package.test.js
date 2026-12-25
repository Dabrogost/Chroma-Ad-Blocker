const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const updatePackageCode = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background', 'updatePackage.js'), 'utf8')
  .replace("import { checkForUpdate } from './updateCheck.js';", 'var checkForUpdate = globalThis.checkForUpdate;')
  .replace("import { UPDATE_TRUST } from './updateTrust.js';", 'var UPDATE_TRUST = globalThis.UPDATE_TRUST;')
  .replace(/^export\s+/gm, '')
  + '\nglobalThis.__updatePackageExports = { inspectLatestUpdatePackage, inspectUpdateZip, readZipEntries };';

const TEST_UPDATE_TRUST = (() => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicJwk = publicKey.export({ format: 'jwk' });
  publicJwk.key_ops = ['verify'];
  publicJwk.ext = true;
  const privateJwk = privateKey.export({ format: 'jwk' });
  privateJwk.key_ops = ['sign'];
  privateJwk.ext = true;
  return {
    schema: 'chroma-update-manifest-v1',
    signatureAlgorithm: 'ECDSA_P256_SHA256',
    keyId: 'test-update-signing-key',
    publicKeyJwk: publicJwk,
    privateJwk
  };
})();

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

function exactArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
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

function makeManifest(version = '1.0.2') {
  return {
    manifest_version: 3,
    name: 'Chroma Ad-Blocker',
    version,
    background: { service_worker: 'background/background.js' },
    action: {
      default_popup: 'ui/popup.html',
      default_icon: { 16: 'icons/icon16.png' }
    },
    options_ui: { page: 'ui/settings.html' },
    icons: { 16: 'icons/icon16.png' },
    content_scripts: [{ js: ['content/content.js'], css: ['content/content.css'] }],
    declarative_net_request: {
      rule_resources: [{ id: 'custom_static_rules', path: 'rules/rules_custom.json' }]
    }
  };
}

function makePackageZip({ manifest = makeManifest(), omit = [], extraEntries = [] } = {}) {
  const omitted = new Set(omit);
  const entries = [
    { name: 'manifest.json', content: JSON.stringify(manifest) },
    { name: 'background/background.js', content: "'use strict';" },
    { name: 'ui/popup.html', content: '<!doctype html>' },
    { name: 'ui/settings.html', content: '<!doctype html>' },
    { name: 'icons/icon16.png', content: 'png' },
    { name: 'content/content.js', content: "'use strict';" },
    { name: 'content/content.css', content: 'body{}' },
    { name: 'rules/rules_custom.json', content: '[]' },
    ...extraEntries
  ].filter(entry => !omitted.has(entry.name));
  return makeZip(entries);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function canonicalizeUpdateManifest(manifest) {
  return stableStringify({
    schema: manifest.schema,
    version: manifest.version,
    package: {
      name: manifest.package.name,
      bytes: manifest.package.bytes,
      sha256: String(manifest.package.sha256).toLowerCase()
    }
  });
}

function base64UrlEncode(buffer) {
  return Buffer.from(buffer)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function signUpdateManifest(manifest, {
  privateJwk = TEST_UPDATE_TRUST.privateJwk,
  keyId = TEST_UPDATE_TRUST.keyId,
  algorithm = TEST_UPDATE_TRUST.signatureAlgorithm
} = {}) {
  const key = crypto.createPrivateKey({ key: privateJwk, format: 'jwk' });
  const signature = crypto.sign('sha256', Buffer.from(canonicalizeUpdateManifest(manifest), 'utf8'), {
    key,
    dsaEncoding: 'ieee-p1363'
  });
  return {
    ...manifest,
    signature: {
      algorithm,
      keyId,
      value: base64UrlEncode(signature)
    }
  };
}

function makeUpdateManifestBuffer(zip, {
  version = '1.0.2',
  name = 'chroma-ad-blocker-v1.0.2.zip',
  bytes = zip.byteLength,
  sha256 = sha256Hex(zip),
  signed = true,
  signatureOverrides = {}
} = {}) {
  const manifest = {
    schema: 'chroma-update-manifest-v1',
    version,
    package: { name, bytes, sha256 }
  };
  let updateManifest = signed ? signUpdateManifest(manifest) : manifest;
  if (updateManifest.signature && Object.keys(signatureOverrides).length > 0) {
    updateManifest = {
      ...updateManifest,
      signature: {
        ...updateManifest.signature,
        ...signatureOverrides
      }
    };
  }
  return Buffer.from(JSON.stringify(updateManifest));
}

function makeUpdateManifestAsset(buffer, tag = 'v1.0.2') {
  return {
    name: 'updates.json',
    downloadUrl: `https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/${tag}/updates.json`,
    size: buffer.byteLength
  };
}

function loadUpdatePackage({ checkForUpdate, fetch, manifestVersion = '1.0.1' } = {}) {
  const sandbox = {
    console,
    Blob,
    Response,
    DecompressionStream,
    TextDecoder,
    TextEncoder,
    DataView,
    Uint8Array,
    ArrayBuffer,
    URL,
    atob: globalThis.atob,
    crypto: globalThis.crypto,
    UPDATE_TRUST: {
      schema: TEST_UPDATE_TRUST.schema,
      signatureAlgorithm: TEST_UPDATE_TRUST.signatureAlgorithm,
      keyId: TEST_UPDATE_TRUST.keyId,
      publicKeyJwk: TEST_UPDATE_TRUST.publicKeyJwk
    },
    checkForUpdate: checkForUpdate || (async () => ({ updateAvailable: false })),
    fetch: fetch || (async () => ({ ok: false })),
    chrome: {
      runtime: {
        getManifest: () => ({ name: 'Chroma Ad-Blocker', version: manifestVersion })
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(updatePackageCode, sandbox);
  return sandbox.__updatePackageExports;
}

test('update package ZIP inspection', async (t) => {
  await t.test('inspects a valid release package ZIP without writing files', async () => {
    const api = loadUpdatePackage();
    const zip = makePackageZip();

    const result = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.package.version, '1.0.2');
    assert.strictEqual(result.package.manifest.name, 'Chroma Ad-Blocker');
    assert.ok(result.package.entryCount >= result.package.requiredEntryCount);
    assert.ok(result.package.files.some(file => file.path === 'manifest.json' && file.size > 0));
    assert.ok(result.package.files.every(file => typeof file.path === 'string' && Number.isFinite(file.size)));
  });

  await t.test('rejects packages missing manifest-referenced files', async () => {
    const api = loadUpdatePackage();
    const zip = makePackageZip({ omit: ['background/background.js'] });

    const result = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_manifest_files');
    assert.match(result.reason, /background\/background\.js/);
  });

  await t.test('rejects unsafe paths before package installation exists', async () => {
    const api = loadUpdatePackage();
    const zip = makePackageZip({ extraEntries: [{ name: '../evil.js', content: 'bad' }] });

    const result = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'unsafe_zip_path');
  });

  await t.test('rejects unsafe manifest-referenced paths and missing string default_icon', async () => {
    const api = loadUpdatePackage();
    const unsafeManifest = makeManifest();
    unsafeManifest.background.service_worker = '../outside/evil.js';
    const unsafeZip = makePackageZip({ manifest: unsafeManifest });

    const unsafeResult = await api.inspectUpdateZip(exactArrayBuffer(unsafeZip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(unsafeResult.ok, false);
    assert.strictEqual(unsafeResult.code, 'unsafe_manifest_path');

    const stringIconManifest = makeManifest();
    stringIconManifest.action.default_icon = 'icons/missing.png';
    const missingIconZip = makePackageZip({ manifest: stringIconManifest });

    const missingIconResult = await api.inspectUpdateZip(exactArrayBuffer(missingIconZip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(missingIconResult.ok, false);
    assert.strictEqual(missingIconResult.code, 'missing_manifest_files');
    assert.match(missingIconResult.reason, /icons\/missing\.png/);
  });

  await t.test('rejects corrupt non-manifest ZIP entries during inspection', async () => {
    const api = loadUpdatePackage();
    const zip = makePackageZip();
    // Corrupt one compressed byte inside the second entry (background/background.js) while leaving manifest.json intact.
    const secondLocalOffset = zip.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 1);
    assert.ok(secondLocalOffset > 0);
    const dataOffset = secondLocalOffset + 30 + 'background/background.js'.length;
    zip[dataOffset] ^= 0xff;

    const result = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'invalid_zip');
  });

  await t.test('rejects GitHub release asset URLs containing path traversal or query strings', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip);
    const traversalManifestAsset = {
      name: 'updates.json',
      downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/../../../../../attacker/evil/releases/download/v1.0.2/updates.json',
      size: updateManifestBytes.byteLength
    };
    const apiManifestTrav = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset: traversalManifestAsset,
        updateManifestStatus: 'found'
      })
    });

    const manifestRes = await apiManifestTrav.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(manifestRes.ok, false);
    assert.strictEqual(manifestRes.code, 'invalid_update_manifest_url');

    const validManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const apiZipQuery = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/other.zip?x=/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset: validManifestAsset,
        updateManifestStatus: 'found'
      }),
      fetch: async () => ({
        ok: true,
        headers: { get: () => String(updateManifestBytes.byteLength) },
        arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
      })
    });

    const zipRes = await apiZipQuery.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(zipRes.ok, false);
    assert.strictEqual(zipRes.code, 'invalid_asset_url');
  });

  await t.test('downloads the exact release asset and inspects its package shape', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip);
    const asset = {
      name: 'chroma-ad-blocker-v1.0.2.zip',
      downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
      size: zip.byteLength
    };
    const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const calls = [];
    const api = loadUpdatePackage({
      checkForUpdate: async options => {
        calls.push({ type: 'check', options });
        return {
          updateAvailable: true,
          latestVersion: '1.0.2',
          release: { version: '1.0.2', tagName: 'v1.0.2' },
          asset,
          assetStatus: 'found',
          updateManifestAsset,
          updateManifestStatus: 'found'
        };
      },
      fetch: async (url, options) => {
        calls.push({ type: 'fetch', url, options });
        if (url === updateManifestAsset.downloadUrl) {
          return {
            ok: true,
            headers: { get: name => name.toLowerCase() === 'content-length' ? String(updateManifestBytes.byteLength) : 'application/json' },
            arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
          };
        }
        return {
          ok: true,
          headers: { get: name => name.toLowerCase() === 'content-length' ? String(zip.byteLength) : 'application/zip' },
          arrayBuffer: async () => exactArrayBuffer(zip)
        };
      }
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.updateAvailable, true);
    assert.strictEqual(result.package.version, '1.0.2');
    assert.strictEqual(result.package.downloadBytes, zip.byteLength);
    assert.strictEqual(result.package.sha256, sha256Hex(zip));
    assert.strictEqual(result.package.verifiedBy, 'signed-updates.json');
    assert.strictEqual(result.package.signatureKeyId, TEST_UPDATE_TRUST.keyId);
    assert.strictEqual(result.updateManifest.package.sha256, sha256Hex(zip));
    assert.strictEqual(result.updateManifest.signature.keyId, TEST_UPDATE_TRUST.keyId);
    assert.ok(result.package.files.some(file => file.path === 'background/background.js'));
    assert.strictEqual(calls[0].type, 'check');
    assert.strictEqual(calls[0].options.force, true);
    assert.strictEqual(calls[1].type, 'fetch');
    assert.strictEqual(calls[1].url, updateManifestAsset.downloadUrl);
    assert.strictEqual(calls[2].type, 'fetch');
    assert.strictEqual(calls[2].url, asset.downloadUrl);
  });

  await t.test('rejects downloads that do not match GitHub release metadata size', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip, { bytes: zip.byteLength + 1 });
    const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength + 1
        },
        assetStatus: 'found',
        updateManifestAsset,
        updateManifestStatus: 'found'
      }),
      fetch: async url => {
        if (url === updateManifestAsset.downloadUrl) {
          return {
            ok: true,
            headers: { get: () => String(updateManifestBytes.byteLength) },
            arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
          };
        }
        return {
          ok: true,
          headers: { get: () => String(zip.byteLength) },
          arrayBuffer: async () => exactArrayBuffer(zip)
        };
      }
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'download_size_mismatch');
  });

  await t.test('requires updates.json before guided package inspection', async () => {
    const zip = makePackageZip();
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset: null,
        updateManifestStatus: 'missing'
      }),
      fetch: async () => {
        throw new Error('ZIP should not be fetched without updates.json');
      }
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_update_manifest');
    assert.match(result.reason, /updates\.json/);
  });

  await t.test('rejects unsigned updates.json before downloading the ZIP', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip, { signed: false });
    const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset,
        updateManifestStatus: 'found'
      }),
      fetch: async url => {
        if (url !== updateManifestAsset.downloadUrl) {
          throw new Error('ZIP should not be fetched without a signed updates.json');
        }
        return {
          ok: true,
          headers: { get: () => String(updateManifestBytes.byteLength) },
          arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
        };
      }
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'missing_update_signature');
    assert.match(result.reason, /not signed/i);
  });

  await t.test('rejects updates.json with an invalid signature before downloading the ZIP', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip, {
      signatureOverrides: { value: base64UrlEncode(Buffer.alloc(64)) }
    });
    const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset,
        updateManifestStatus: 'found'
      }),
      fetch: async url => {
        if (url !== updateManifestAsset.downloadUrl) {
          throw new Error('ZIP should not be fetched when updates.json signature fails');
        }
        return {
          ok: true,
          headers: { get: () => String(updateManifestBytes.byteLength) },
          arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
        };
      }
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'invalid_update_signature');
    assert.match(result.reason, /signature/i);
  });

  await t.test('rejects downloads whose SHA-256 does not match updates.json', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip, { sha256: '0'.repeat(64) });
    const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset,
        updateManifestStatus: 'found'
      }),
      fetch: async url => {
        if (url === updateManifestAsset.downloadUrl) {
          return {
            ok: true,
            headers: { get: () => String(updateManifestBytes.byteLength) },
            arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
          };
        }
        return {
          ok: true,
          headers: { get: () => String(zip.byteLength) },
          arrayBuffer: async () => exactArrayBuffer(zip)
        };
      }
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'download_hash_mismatch');
    assert.strictEqual(result.updateAvailable, true);
    assert.strictEqual(result.latestVersion, '1.0.2');
  });

  await t.test('accepts 4-part newer ZIP manifest version over 3-part installed version', async () => {
    const zip = makePackageZip({ manifest: makeManifest('1.10.2.1') });
    const inspected = await loadUpdatePackage({ manifestVersion: '1.10.2' }).inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.10.2.1',
      currentManifest: { name: 'Chroma Ad-Blocker', version: '1.10.2' }
    });
    assert.strictEqual(inspected.ok, true);
    assert.strictEqual(inspected.package.version, '1.10.2.1');
  });

  await t.test('reports unavailable release metadata as an inspection failure', async () => {
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: false,
        latestVersion: null,
        assetStatus: 'unavailable'
      })
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.updateAvailable, false);
    assert.strictEqual(result.code, 'release_unavailable');
    assert.match(result.reason, /metadata could not be reached/i);
  });

  await t.test('rejects case-insensitive duplicate ZIP entries for cross-platform safety', async () => {
    const api = loadUpdatePackage();
    const zip = makePackageZip({
      extraEntries: [
        { name: 'docs/ToS.md', content: 'A' },
        { name: 'docs/tos.md', content: 'B' }
      ]
    });

    const result = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'duplicate_zip_entry');
  });

  await t.test('rejects tmp/ and temp/ directories consistently with package builder', async () => {
    const api = loadUpdatePackage();
    const zip = makePackageZip({
      extraEntries: [{ name: 'tmp/scratch.js', content: 'x' }]
    });
    const result = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'forbidden_zip_path');
  });

  await t.test('handles EOCD magic bytes inside trailing ZIP comment and rejects local header mismatches', async () => {
    const api = loadUpdatePackage();
    const baseZip = makePackageZip();
    const fakeComment = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const zipWithComment = Buffer.concat([baseZip, fakeComment]);
    // Update the real EOCD comment length field (last 2 bytes of baseZip)
    zipWithComment.writeUInt16LE(fakeComment.length, baseZip.length - 2);

    const commentRes = await api.inspectUpdateZip(exactArrayBuffer(zipWithComment), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(commentRes.ok, true);

    // Tamper local header filename of first entry (manifest.json -> xanifest.json)
    const tampered = Buffer.from(baseZip);
    const localNameOffset = 30;
    assert.strictEqual(tampered.subarray(localNameOffset, localNameOffset + 13).toString('utf8'), 'manifest.json');
    tampered[localNameOffset] = 'x'.charCodeAt(0);
    const mismatchRes = await api.inspectUpdateZip(exactArrayBuffer(tampered), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(mismatchRes.ok, false);
    assert.strictEqual(mismatchRes.code, 'invalid_zip');
    assert.match(mismatchRes.reason, /filename mismatch/i);
  });

  await t.test('enforces streaming cap during inflateRaw for zip-bomb defense', async () => {
    const api = loadUpdatePackage();
    const manifest = makeManifest('1.0.2');
    const bigPayload = Buffer.alloc(256 * 1024, 0);
    const zip = makeZip([
      { name: 'manifest.json', content: JSON.stringify(manifest) },
      { name: 'background/background.js', content: "'use strict';" },
      { name: 'ui/popup.html', content: '<!doctype html>' },
      { name: 'ui/settings.html', content: '<!doctype html>' },
      { name: 'icons/icon16.png', content: 'png' },
      { name: 'content/content.js', content: "'use strict';" },
      { name: 'content/content.css', content: 'body{}' },
      { name: 'rules/rules_custom.json', content: '[]' },
      { name: 'bomb.bin', content: bigPayload }
    ]);
    // Overwrite bomb.bin's central directory uncompressedSize to 10 bytes
    const cdStart = zip.readUInt32LE(zip.length - 6);
    const bombNameIdx = zip.indexOf(Buffer.from('bomb.bin'), cdStart);
    assert.ok(bombNameIdx > cdStart);
    const bombCdOffset = bombNameIdx - 46;
    zip.writeUInt32LE(10, bombCdOffset + 24);

    const res = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.code, 'zip_too_large');
  });

  await t.test('streams and cancels oversized updates.json without calling arrayBuffer()', async () => {
    let arrayBufferCalled = false;
    let readerCancelled = false;
    const chunk = new Uint8Array(40 * 1024);
    let readCount = 0;
    const api = loadUpdatePackage({
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: 100
        },
        assetStatus: 'found',
        updateManifestAsset: {
          name: 'updates.json',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/updates.json',
          size: 0
        },
        updateManifestStatus: 'found'
      }),
      fetch: async () => ({
        ok: true,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              readCount += 1;
              if (readCount <= 3) return { done: false, value: chunk };
              return { done: true, value: undefined };
            },
            cancel: async () => { readerCancelled = true; },
            releaseLock: () => {}
          })
        },
        arrayBuffer: async () => {
          arrayBufferCalled = true;
          return new ArrayBuffer(0);
        }
      })
    });

    const result = await api.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'update_manifest_too_large');
    assert.strictEqual(arrayBufferCalled, false);
    assert.strictEqual(readerCancelled, true);
  });

  await t.test('reports malformed base64url and wrong-length signatures as invalid_update_signature', async () => {
    const zip = makePackageZip();
    for (const badSig of ['AAAAA', 'AAAA']) {
      const updateManifestBytes = makeUpdateManifestBuffer(zip, {
        signatureOverrides: { value: badSig }
      });
      const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
      const api = loadUpdatePackage({
        checkForUpdate: async () => ({
          updateAvailable: true,
          latestVersion: '1.0.2',
          asset: {
            name: 'chroma-ad-blocker-v1.0.2.zip',
            downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
            size: zip.byteLength
          },
          assetStatus: 'found',
          updateManifestAsset,
          updateManifestStatus: 'found'
        }),
        fetch: async () => ({
          ok: true,
          headers: { get: () => String(updateManifestBytes.byteLength) },
          arrayBuffer: async () => exactArrayBuffer(updateManifestBytes)
        })
      });

      const res = await api.inspectLatestUpdatePackage({ force: true });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'invalid_update_signature');
      assert.doesNotMatch(res.reason, /not valid JSON/i);
    }
  });

  await t.test('enforces minimum_chrome_version when browser version is known and fails open when unknown', async () => {
    const api = loadUpdatePackage();
    const manifest = makeManifest('1.0.2');
    manifest.minimum_chrome_version = '140';
    const zip = makePackageZip({ manifest });

    const blocked = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' },
      currentBrowserVersion: '130.0.0.0'
    });
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'unsupported_browser_version');

    const allowed = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' },
      currentBrowserVersion: '140.0.0.0'
    });
    assert.strictEqual(allowed.ok, true);

    const failOpen = await api.inspectUpdateZip(exactArrayBuffer(zip), {
      expectedVersion: '1.0.2',
      currentManifest: { version: '1.0.1' }
    });
    assert.strictEqual(failOpen.ok, true);
  });

  await t.test('verifies signatures against secondary keys in UPDATE_TRUST.trustedKeys and reports rate limits', async () => {
    const successor = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const succPub = successor.publicKey.export({ format: 'jwk' });
    succPub.key_ops = ['verify'];
    succPub.ext = true;
    const succPriv = successor.privateKey.export({ format: 'jwk' });
    const zip = makePackageZip();
    const manifest = {
      schema: 'chroma-update-manifest-v1',
      version: '1.0.2',
      package: { name: 'chroma-ad-blocker-v1.0.2.zip', bytes: zip.byteLength, sha256: sha256Hex(zip) }
    };
    const signed = signUpdateManifest(manifest, { privateJwk: succPriv, keyId: 'chroma-update-signing-2027-01' });
    const manifestBuf = Buffer.from(JSON.stringify(signed));
    const manifestAsset = makeUpdateManifestAsset(manifestBuf);

    const sandbox = {
      console, Blob, Response, DecompressionStream, TextDecoder, TextEncoder,
      DataView, Uint8Array, ArrayBuffer, URL, atob: globalThis.atob, crypto: globalThis.crypto,
      UPDATE_TRUST: {
        schema: TEST_UPDATE_TRUST.schema,
        signatureAlgorithm: TEST_UPDATE_TRUST.signatureAlgorithm,
        keyId: TEST_UPDATE_TRUST.keyId,
        publicKeyJwk: TEST_UPDATE_TRUST.publicKeyJwk,
        trustedKeys: {
          [TEST_UPDATE_TRUST.keyId]: TEST_UPDATE_TRUST.publicKeyJwk,
          'chroma-update-signing-2027-01': succPub
        }
      },
      checkForUpdate: async () => ({
        updateAvailable: true,
        latestVersion: '1.0.2',
        asset: {
          name: 'chroma-ad-blocker-v1.0.2.zip',
          downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
          size: zip.byteLength
        },
        assetStatus: 'found',
        updateManifestAsset: manifestAsset,
        updateManifestStatus: 'found'
      }),
      fetch: async url => {
        if (url === manifestAsset.downloadUrl) {
          return { ok: true, headers: { get: () => String(manifestBuf.byteLength) }, arrayBuffer: async () => exactArrayBuffer(manifestBuf) };
        }
        return { ok: true, headers: { get: () => String(zip.byteLength) }, arrayBuffer: async () => exactArrayBuffer(zip) };
      },
      chrome: { runtime: { getManifest: () => ({ name: 'Chroma Ad-Blocker', version: '1.0.1' }) } }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(updatePackageCode, sandbox);

    const res = await sandbox.__updatePackageExports.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.package.signatureKeyId, 'chroma-update-signing-2027-01');

    const rateApi = loadUpdatePackage({
      checkForUpdate: async () => ({ updateAvailable: false, latestVersion: null, assetStatus: 'rate-limited' })
    });
    const rateRes = await rateApi.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(rateRes.ok, false);
    assert.strictEqual(rateRes.code, 'release_rate_limited');
    assert.match(rateRes.reason, /rate limit/i);
  });

  await t.test('stages verified ZIP bytes in IndexedDB cache during inspection and clears cache when current', async () => {
    const zip = makePackageZip();
    const updateManifestBytes = makeUpdateManifestBuffer(zip);
    const updateManifestAsset = makeUpdateManifestAsset(updateManifestBytes);
    const asset = {
      name: 'chroma-ad-blocker-v1.0.2.zip',
      downloadUrl: 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/v1.0.2/chroma-ad-blocker-v1.0.2.zip',
      size: zip.byteLength
    };
    const dbStores = new Map();
    const mockIndexedDB = {
      open: dbName => {
        const req = {};
        if (!dbStores.has(dbName)) dbStores.set(dbName, new Map());
        const storeMap = dbStores.get(dbName);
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

    let updateAvailable = true;
    const sandbox = {
      console, Blob, Response, DecompressionStream, TextDecoder, TextEncoder,
      DataView, Uint8Array, ArrayBuffer, URL, atob: globalThis.atob, crypto: globalThis.crypto,
      indexedDB: mockIndexedDB,
      UPDATE_TRUST: {
        schema: TEST_UPDATE_TRUST.schema,
        signatureAlgorithm: TEST_UPDATE_TRUST.signatureAlgorithm,
        keyId: TEST_UPDATE_TRUST.keyId,
        publicKeyJwk: TEST_UPDATE_TRUST.publicKeyJwk
      },
      checkForUpdate: async () => (updateAvailable ? {
        updateAvailable: true,
        latestVersion: '1.0.2',
        release: { version: '1.0.2', tagName: 'v1.0.2' },
        asset,
        assetStatus: 'found',
        updateManifestAsset,
        updateManifestStatus: 'found'
      } : { updateAvailable: false, latestVersion: null, assetStatus: 'none' }),
      fetch: async url => {
        if (url === updateManifestAsset.downloadUrl) {
          return { ok: true, headers: { get: () => String(updateManifestBytes.byteLength) }, arrayBuffer: async () => exactArrayBuffer(updateManifestBytes) };
        }
        return { ok: true, headers: { get: () => String(zip.byteLength) }, arrayBuffer: async () => exactArrayBuffer(zip) };
      },
      chrome: { runtime: { getManifest: () => ({ name: 'Chroma Ad-Blocker', version: '1.0.1' }) } }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(updatePackageCode, sandbox);

    const inspected = await sandbox.__updatePackageExports.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(inspected.ok, true);
    assert.strictEqual(inspected.package.stagedInCache, true);
    const cached = dbStores.get('chroma-updater-cache')?.get('stagedZip');
    assert.ok(cached);
    assert.strictEqual(cached.kind, 'chroma-staged-update-package');
    assert.strictEqual(cached.sha256, sha256Hex(zip));
    assert.strictEqual(cached.bytes.byteLength, zip.byteLength);

    updateAvailable = false;
    const current = await sandbox.__updatePackageExports.inspectLatestUpdatePackage({ force: true });
    assert.strictEqual(current.ok, true);
    assert.strictEqual(current.updateAvailable, false);
    assert.strictEqual(dbStores.get('chroma-updater-cache')?.has('stagedZip'), false);
  });
});
