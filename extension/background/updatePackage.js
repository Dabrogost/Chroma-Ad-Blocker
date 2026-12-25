/**
 * Release package download and ZIP inspection for guided unpacked updates.
 * This module never writes files; it only validates package bytes in memory.
 */

'use strict';

import { checkForUpdate } from './updateCheck.js';
import { UPDATE_TRUST } from './updateTrust.js';

const EXPECTED_EXTENSION_NAME = 'Chroma Ad-Blocker';
const RELEASE_DOWNLOAD_PREFIX = 'https://github.com/Dabrogost/Chroma-Ad-Blocker/releases/download/';
const UPDATE_MANIFEST_ASSET_NAME = 'updates.json';
const UPDATE_MANIFEST_SCHEMA = UPDATE_TRUST.schema;
const UPDATE_MANIFEST_VERIFICATION = 'signed-updates.json';
const MAX_ZIP_BYTES = 200 * 1024 * 1024;
const MAX_UPDATE_MANIFEST_BYTES = 64 * 1024;
const MAX_ENTRY_COUNT = 30000;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 350 * 1024 * 1024;
const MANIFEST_FETCH_TIMEOUT_MS = 15 * 1000;
const ZIP_FETCH_TIMEOUT_MS = 60 * 1000;
const ZIP_INFLATE_CONCURRENCY = 6;
const PACKAGE_CACHE_DB_NAME = 'chroma-updater-cache';
const PACKAGE_CACHE_DB_VERSION = 1;
const PACKAGE_CACHE_STORE_NAME = 'packages';
const STAGED_PACKAGE_KEY = 'stagedZip';
const STAGED_PACKAGE_KIND = 'chroma-staged-update-package';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP64_SIZE_SENTINEL = 0xffffffff;
const ZIP64_COUNT_SENTINEL = 0xffff;

const FORBIDDEN_PACKAGE_PATH_PATTERNS = [
  { label: 'tests/', regex: /^tests\// },
  { label: 'node_modules/', regex: /^node_modules\// },
  { label: '.git/', regex: /^\.git\// },
  { label: '.github/', regex: /^\.github\// },
  { label: 'logs/', regex: /(^|\/)logs\// },
  { label: 'tmp/', regex: /(^|\/)(tmp|temp)\//i },
  { label: 'temporary files', regex: /(^|\/)(tmp|temp|Thumbs\.db|\.DS_Store|.*\.(log|tmp|temp|swp))$/i }
];

const CRC_TABLE = (() => {
  const table = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

class PackageInspectionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PackageInspectionError';
    this.code = code;
  }
}

function fail(code, message) {
  return { ok: false, code, reason: message };
}

function normalizeVersion(version) {
  return String(version || '').trim().replace(/^v/i, '');
}

function parseVersionParts(version) {
  const normalized = normalizeVersion(version);
  if (!normalized) return null;
  const [coreWithPre] = normalized.split('+');
  const dashIdx = coreWithPre.indexOf('-');
  const core = dashIdx === -1 ? coreWithPre : coreWithPre.slice(0, dashIdx);
  const prerelease = dashIdx === -1 ? '' : coreWithPre.slice(dashIdx + 1);
  if (!/^\d+(?:\.\d+){0,3}$/.test(core)) return null;
  const parts = core.split('.').map(Number);
  while (parts.length < 4) parts.push(0);
  return { parts, prerelease };
}

function isNewerVersion(local, remote) {
  const l = parseVersionParts(local);
  const r = parseVersionParts(remote);
  if (!l || !r) return false;
  if (r.prerelease) return false;
  for (let i = 0; i < 4; i++) {
    if (r.parts[i] !== l.parts[i]) return r.parts[i] > l.parts[i];
  }
  if (l.prerelease && !r.prerelease) return true;
  return false;
}

function formatBytes(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return '0 B';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function crc32(bytes) {
  let crc = 0 ^ -1;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function toUint8Array(input) {
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (Object.prototype.toString.call(input) === '[object ArrayBuffer]') return new Uint8Array(input);
  throw new PackageInspectionError('invalid_zip', 'Package data is not a byte buffer.');
}

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function canonicalizeUpdateManifest(updateManifest) {
  return stableStringify({
    schema: updateManifest.schema,
    version: updateManifest.version,
    package: {
      name: updateManifest.package.name,
      bytes: updateManifest.package.bytes,
      sha256: String(updateManifest.package.sha256).toLowerCase()
    }
  });
}

function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json has an invalid signature encoding.');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json has an invalid signature encoding.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isSafeZipPath(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name)) return false;
  if (name.endsWith('/')) return false;
  return name.split('/').every(part => part && part !== '.' && part !== '..');
}

function assertSafeZipPath(name) {
  if (!isSafeZipPath(name)) {
    throw new PackageInspectionError('unsafe_zip_path', `Release ZIP contains unsafe path: ${name || '(empty)'}.`);
  }
  for (const pattern of FORBIDDEN_PACKAGE_PATH_PATTERNS) {
    if (pattern.regex.test(name)) {
      throw new PackageInspectionError('forbidden_zip_path', `Release ZIP contains forbidden ${pattern.label} entry: ${name}.`);
    }
  }
}

function findEndOfCentralDirectory(view) {
  const minOffset = Math.max(0, view.byteLength - 22 - 0xffff);
  let fallbackOffset = -1;
  for (let offset = view.byteLength - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength !== view.byteLength) continue;
      if (fallbackOffset === -1) fallbackOffset = offset;
      const entryCount = view.getUint16(offset + 10, true);
      const cdSize = view.getUint32(offset + 12, true);
      const cdOffset = view.getUint32(offset + 16, true);
      if (entryCount === ZIP64_COUNT_SENTINEL || cdSize === ZIP64_SIZE_SENTINEL || cdOffset === ZIP64_SIZE_SENTINEL) {
        return offset;
      }
      if (entryCount >= 1 && cdOffset + cdSize <= offset && cdOffset + 4 <= view.byteLength && view.getUint32(cdOffset, true) === CENTRAL_DIRECTORY_SIGNATURE) {
        return offset;
      }
    }
  }
  if (fallbackOffset !== -1) return fallbackOffset;
  throw new PackageInspectionError('invalid_zip', 'Release package is not a valid ZIP archive.');
}

export function readZipEntries(input) {
  const zipBytes = toUint8Array(input);
  if (zipBytes.byteLength < 22) {
    throw new PackageInspectionError('invalid_zip', 'Release package is too small to be a ZIP archive.');
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntryCount = view.getUint16(eocdOffset + 8, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  let offset = cdOffset;

  if (
    diskEntryCount === ZIP64_COUNT_SENTINEL
    || entryCount === ZIP64_COUNT_SENTINEL
    || centralDirectorySize === ZIP64_SIZE_SENTINEL
    || cdOffset === ZIP64_SIZE_SENTINEL
  ) {
    throw new PackageInspectionError('unsupported_zip', 'Release ZIP uses ZIP64 structures, which are not supported by this updater.');
  }
  if (diskNumber !== 0 || cdDisk !== 0 || diskEntryCount !== entryCount) {
    throw new PackageInspectionError('unsupported_zip', 'Release ZIP uses multi-disk archives, which are not supported by this updater.');
  }
  if (entryCount < 1 || entryCount > MAX_ENTRY_COUNT) {
    throw new PackageInspectionError('invalid_zip', 'Release ZIP has an unexpected number of entries.');
  }
  if (cdOffset + centralDirectorySize > eocdOffset) {
    throw new PackageInspectionError('invalid_zip', 'Release ZIP central directory is out of bounds.');
  }

  const entries = [];
  const seen = new Set();
  const seenLower = new Set();
  let totalUncompressedBytes = 0;

  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > zipBytes.byteLength || view.getUint32(offset, true) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new PackageInspectionError('invalid_zip', `Release ZIP central directory entry ${index} is malformed.`);
    }

    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const entryCrc32 = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const fileNameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLength;

    if (nameEnd + extraLength + commentLength > zipBytes.byteLength) {
      throw new PackageInspectionError('invalid_zip', 'Release ZIP entry name is out of bounds.');
    }
    if (
      compressedSize === ZIP64_SIZE_SENTINEL
      || uncompressedSize === ZIP64_SIZE_SENTINEL
      || localHeaderOffset === ZIP64_SIZE_SENTINEL
    ) {
      throw new PackageInspectionError('unsupported_zip', 'Release ZIP uses ZIP64 entries, which are not supported by this updater.');
    }
    if ((flags & 0x1) !== 0) {
      throw new PackageInspectionError('unsupported_zip', 'Release ZIP contains encrypted entries.');
    }
    if (method !== 0 && method !== 8) {
      throw new PackageInspectionError('unsupported_zip', `Release ZIP uses unsupported compression method ${method}.`);
    }

    const name = decodeUtf8(zipBytes.subarray(nameStart, nameEnd));
    assertSafeZipPath(name);
    const lowerName = name.toLowerCase();
    if (seen.has(name) || seenLower.has(lowerName)) {
      throw new PackageInspectionError('duplicate_zip_entry', `Release ZIP contains duplicate entry: ${name}.`);
    }
    seen.add(name);
    seenLower.add(lowerName);

    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new PackageInspectionError('zip_too_large', 'Release ZIP expands beyond the updater safety limit.');
    }

    entries.push({
      name,
      flags,
      method,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });

    offset = nameEnd + extraLength + commentLength;
  }

  if (offset !== cdOffset + centralDirectorySize) {
    throw new PackageInspectionError('invalid_zip', 'Release ZIP central directory size does not match entry records.');
  }

  return { entries, totalUncompressedBytes };
}

function readCompressedEntryBytes(zipBytes, entry) {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > zipBytes.byteLength || view.getUint32(offset, true) !== LOCAL_FILE_SIGNATURE) {
    throw new PackageInspectionError('invalid_zip', `Release ZIP local header is malformed for ${entry.name}.`);
  }
  const localMethod = view.getUint16(offset + 8, true);
  if (localMethod !== entry.method) {
    throw new PackageInspectionError('invalid_zip', `Release ZIP local header compression method mismatch for ${entry.name}.`);
  }
  const fileNameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const localNameStart = offset + 30;
  const localNameEnd = localNameStart + fileNameLength;
  const dataStart = localNameEnd + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart > zipBytes.byteLength || dataEnd > zipBytes.byteLength) {
    throw new PackageInspectionError('invalid_zip', `Release ZIP data is out of bounds for ${entry.name}.`);
  }
  const localName = decodeUtf8(zipBytes.subarray(localNameStart, localNameEnd));
  if (localName !== entry.name) {
    throw new PackageInspectionError('invalid_zip', `Release ZIP local header filename mismatch for ${entry.name}.`);
  }
  return zipBytes.subarray(dataStart, dataEnd);
}

function concatUint8Arrays(chunks, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function inflateRaw(bytes, maxBytes = MAX_TOTAL_UNCOMPRESSED_BYTES) {
  if (typeof DecompressionStream !== 'function') {
    throw new PackageInspectionError('unsupported_zip', 'This browser cannot inspect compressed ZIP entries.');
  }
  const limit = Math.max(0, Math.min(Number(maxBytes) || 0, MAX_TOTAL_UNCOMPRESSED_BYTES));
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    if (typeof stream?.getReader !== 'function') {
      const out = new Uint8Array(await new Response(stream).arrayBuffer());
      if (out.byteLength > limit) {
        throw new PackageInspectionError('zip_too_large', 'Release ZIP entry expands beyond its declared safety limit.');
      }
      return out;
    }
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = toUint8Array(value);
        total += chunk.byteLength;
        if (total > limit) {
          await reader.cancel?.();
          throw new PackageInspectionError('zip_too_large', 'Release ZIP entry expands beyond its declared safety limit.');
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
    return concatUint8Arrays(chunks, total);
  } catch (error) {
    if (error instanceof PackageInspectionError) throw error;
    throw new PackageInspectionError('invalid_zip', 'Release ZIP contains corrupt compressed entry data.');
  }
}

async function readEntryBytes(zipBytes, entry) {
  const compressed = readCompressedEntryBytes(zipBytes, entry);
  const bytes = entry.method === 0 ? compressed : await inflateRaw(compressed, entry.uncompressedSize);
  if (bytes.byteLength !== entry.uncompressedSize) {
    throw new PackageInspectionError('invalid_zip', `Release ZIP entry has an invalid size: ${entry.name}.`);
  }
  if (crc32(bytes) !== entry.crc32) {
    throw new PackageInspectionError('invalid_zip', `Release ZIP entry failed checksum validation: ${entry.name}.`);
  }
  return bytes;
}

function normalizeManifestPath(path) {
  if (typeof path !== 'string' || path.includes('*') || path.includes('\\')) return null;
  const normalized = path.trim().replace(/^\/+/, '');
  return isSafeZipPath(normalized) ? normalized : null;
}

function assertSafeManifestGlob(path) {
  if (typeof path !== 'string') {
    throw new PackageInspectionError('unsafe_manifest_path', 'Release ZIP manifest references an invalid file path.');
  }
  const normalized = path.trim().replace(/^\/+/, '');
  if (!normalized || normalized.includes('\\') || /^[a-z]:/i.test(normalized) || normalized.endsWith('/')) {
    throw new PackageInspectionError('unsafe_manifest_path', `Release ZIP manifest references an unsafe file path: ${path}.`);
  }
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new PackageInspectionError('unsafe_manifest_path', `Release ZIP manifest references an unsafe file path: ${path}.`);
  }
}

function collectManifestReferencedPaths(manifest) {
  const paths = new Set(['manifest.json']);
  const addRequired = value => {
    if (value == null) return;
    const normalized = normalizeManifestPath(value);
    if (!normalized) {
      throw new PackageInspectionError('unsafe_manifest_path', `Release ZIP manifest references an unsafe file path: ${String(value)}.`);
    }
    paths.add(normalized);
  };
  const addIconSource = icons => {
    if (icons == null) return;
    if (typeof icons === 'string') {
      addRequired(icons);
      return;
    }
    if (typeof icons !== 'object' || Array.isArray(icons)) {
      throw new PackageInspectionError('unsafe_manifest_path', 'Release ZIP manifest has an invalid icon path entry.');
    }
    Object.values(icons).forEach(addRequired);
  };

  addRequired(manifest?.background?.service_worker);
  addRequired(manifest?.action?.default_popup);
  addIconSource(manifest?.action?.default_icon);
  addIconSource(manifest?.icons);
  addRequired(manifest?.options_ui?.page);
  addRequired(manifest?.options_page);

  for (const script of manifest?.content_scripts || []) {
    for (const file of script.js || []) addRequired(file);
    for (const file of script.css || []) addRequired(file);
  }
  for (const resource of manifest?.declarative_net_request?.rule_resources || []) {
    addRequired(resource.path);
  }
  for (const group of manifest?.web_accessible_resources || []) {
    for (const resource of group.resources || []) {
      if (typeof resource === 'string' && resource.includes('*')) {
        assertSafeManifestGlob(resource);
      } else {
        addRequired(resource);
      }
    }
  }

  return [...paths].sort();
}

function buildPackageFileList(entries) {
  return entries
    .map(entry => ({
      path: entry.name,
      size: entry.uncompressedSize
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function parseCurrentChromeVersion() {
  const nav = globalThis.navigator;
  const brands = nav?.userAgentData?.brands;
  if (Array.isArray(brands)) {
    const chromiumBrand = brands.find(b => b?.brand === 'Chromium' && typeof b?.version === 'string');
    const chromeBrand = brands.find(b => b?.brand === 'Google Chrome' && typeof b?.version === 'string');
    const candidate = (chromiumBrand || chromeBrand)?.version?.trim();
    if (candidate && parseVersionParts(candidate)) return candidate;
  }
  if (typeof nav?.userAgent === 'string') {
    const match = nav.userAgent.match(/\bChrome\/(\d+(?:\.\d+){0,3})\b/i);
    if (match && parseVersionParts(match[1])) return match[1];
  }
  return null;
}

function validateManifest(manifest, expectedVersion, currentManifest, { currentBrowserVersion } = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new PackageInspectionError('invalid_manifest', 'Release ZIP manifest.json is not a JSON object.');
  }
  if (manifest.manifest_version !== 3) {
    throw new PackageInspectionError('invalid_manifest', 'Release ZIP is not a Manifest V3 extension.');
  }
  if (manifest.name !== EXPECTED_EXTENSION_NAME) {
    throw new PackageInspectionError('invalid_manifest', 'Release ZIP is not Chroma Ad-Blocker.');
  }

  const manifestVersion = normalizeVersion(manifest.version);
  const targetVersion = normalizeVersion(expectedVersion);
  if (!manifestVersion || manifestVersion !== targetVersion) {
    throw new PackageInspectionError('version_mismatch', `Release ZIP manifest is v${manifestVersion || 'unknown'}, expected v${targetVersion || 'unknown'}.`);
  }
  if (currentManifest?.version && !isNewerVersion(currentManifest.version, manifestVersion)) {
    throw new PackageInspectionError('version_not_newer', `Release ZIP v${manifestVersion} is not newer than the installed v${currentManifest.version}.`);
  }

  const minChromeVersion = typeof manifest.minimum_chrome_version === 'string'
    ? manifest.minimum_chrome_version.trim()
    : '';
  if (minChromeVersion && parseVersionParts(minChromeVersion)) {
    const browserVersion = currentBrowserVersion !== undefined
      ? currentBrowserVersion
      : parseCurrentChromeVersion();
    if (browserVersion && isNewerVersion(browserVersion, minChromeVersion)) {
      throw new PackageInspectionError(
        'unsupported_browser_version',
        `Release ZIP requires Chrome ${minChromeVersion} or newer (this browser reports ${browserVersion}).`
      );
    }
  }

  return manifestVersion;
}

async function sha256Hex(arrayBuffer) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function requiredSha256Hex(arrayBuffer) {
  const hash = await sha256Hex(arrayBuffer);
  if (!hash) {
    throw new PackageInspectionError('sha256_unavailable', 'This browser cannot verify the release ZIP SHA-256.');
  }
  return hash;
}

const RELEASE_DOWNLOAD_PREFIX_PATH = '/Dabrogost/Chroma-Ad-Blocker/releases/download/';

function validateGitHubReleaseAssetUrl(asset, expectedName) {
  if (!asset || typeof asset !== 'object') return false;
  if (asset.name !== expectedName || typeof expectedName !== 'string' || !expectedName) return false;
  if (expectedName.includes('/') || expectedName.includes('\\') || expectedName === '.' || expectedName === '..') return false;
  const downloadUrl = asset.downloadUrl;
  if (typeof downloadUrl !== 'string' || !downloadUrl.startsWith(RELEASE_DOWNLOAD_PREFIX)) return false;
  if (downloadUrl.includes('?') || downloadUrl.includes('#') || downloadUrl.includes('\\') || /\s/.test(downloadUrl)) {
    return false;
  }

  const remainder = downloadUrl.slice(RELEASE_DOWNLOAD_PREFIX.length);
  const segments = remainder.split('/');
  if (segments.length !== 2) return false;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
  }
  if (segments[1] !== expectedName) return false;

  if (typeof URL === 'function') {
    try {
      const url = new URL(downloadUrl);
      if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) {
        return false;
      }
      if (url.search || url.hash || url.pathname !== `${RELEASE_DOWNLOAD_PREFIX_PATH}${remainder}`) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function validateAssetDownloadUrl(asset) {
  if (typeof asset?.name !== 'string' || !asset.name.endsWith('.zip')) return false;
  return validateGitHubReleaseAssetUrl(asset, asset.name);
}

function resolveTrustedPublicKey(keyId) {
  if (typeof keyId !== 'string' || !keyId) return null;
  if (UPDATE_TRUST.trustedKeys && Object.prototype.hasOwnProperty.call(UPDATE_TRUST.trustedKeys, keyId)) {
    return UPDATE_TRUST.trustedKeys[keyId];
  }
  if (keyId === UPDATE_TRUST.keyId && UPDATE_TRUST.publicKeyJwk) {
    return UPDATE_TRUST.publicKeyJwk;
  }
  return null;
}

async function verifyUpdateManifestSignature(updateManifest) {
  const signature = updateManifest.signature;
  if (!signature || typeof signature !== 'object') {
    throw new PackageInspectionError('missing_update_signature', 'Release updates.json is not signed by Chroma.');
  }
  if (signature.algorithm !== UPDATE_TRUST.signatureAlgorithm) {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json uses an unsupported signature algorithm.');
  }
  const publicKeyJwk = resolveTrustedPublicKey(signature.keyId);
  if (!publicKeyJwk) {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json was signed by an unknown key.');
  }
  if (!globalThis.crypto?.subtle) {
    throw new PackageInspectionError('invalid_update_signature', 'This browser cannot verify the release updates.json signature.');
  }

  const signatureBytes = base64UrlToBytes(signature.value);
  if (signatureBytes.byteLength !== 64) {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json has an invalid signature length.');
  }

  const payload = new TextEncoder().encode(canonicalizeUpdateManifest(updateManifest));
  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      publicKeyJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      signatureBytes,
      payload
    );
  } catch {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json signature could not be verified.');
  }

  if (!ok) {
    throw new PackageInspectionError('invalid_update_signature', 'Release updates.json signature could not be verified.');
  }

  return {
    algorithm: signature.algorithm,
    keyId: signature.keyId
  };
}

async function validateUpdateManifest(updateManifest, { expectedVersion, asset }) {
  if (!updateManifest || typeof updateManifest !== 'object') {
    throw new PackageInspectionError('invalid_update_manifest', 'Release updates.json is not a JSON object.');
  }
  if (updateManifest.schema !== UPDATE_MANIFEST_SCHEMA) {
    throw new PackageInspectionError('invalid_update_manifest', 'Release updates.json has an unsupported schema.');
  }
  const manifestVersion = normalizeVersion(updateManifest.version);
  const targetVersion = normalizeVersion(expectedVersion);
  if (!manifestVersion || manifestVersion !== targetVersion) {
    throw new PackageInspectionError('update_manifest_version_mismatch', `Release updates.json is v${manifestVersion || 'unknown'}, expected v${targetVersion || 'unknown'}.`);
  }

  const packageInfo = updateManifest.package;
  const expectedBytes = Number(packageInfo?.bytes);
  const expectedSha256 = String(packageInfo?.sha256 || '').trim().toLowerCase();
  if (!packageInfo || typeof packageInfo !== 'object') {
    throw new PackageInspectionError('invalid_update_manifest', 'Release updates.json is missing package metadata.');
  }
  if (packageInfo.name !== asset?.name) {
    throw new PackageInspectionError('update_manifest_asset_mismatch', 'Release updates.json does not name the expected ZIP asset.');
  }
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_ZIP_BYTES) {
    throw new PackageInspectionError('invalid_update_manifest', 'Release updates.json has an invalid ZIP byte size.');
  }
  if (Number(asset?.size) > 0 && expectedBytes !== Number(asset.size)) {
    throw new PackageInspectionError('update_manifest_size_mismatch', 'Release updates.json byte size does not match GitHub asset metadata.');
  }
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new PackageInspectionError('invalid_update_manifest', 'Release updates.json has an invalid ZIP SHA-256.');
  }

  const normalizedManifest = {
    schema: updateManifest.schema,
    version: manifestVersion,
    package: {
      name: packageInfo.name,
      bytes: expectedBytes,
      sha256: expectedSha256
    }
  };
  const signature = await verifyUpdateManifestSignature({
    ...normalizedManifest,
    signature: updateManifest.signature
  });

  return {
    ...normalizedManifest,
    signature
  };
}

async function readBoundedResponseBuffer(response, maxBytes, tooLargeCode, tooLargeMessage) {
  const rawContentLength = response.headers?.get?.('content-length');
  if (rawContentLength !== null && rawContentLength !== undefined && rawContentLength !== '') {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new PackageInspectionError(tooLargeCode, tooLargeMessage);
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = toUint8Array(value);
        loaded += chunk.byteLength;
        if (loaded > maxBytes) {
          await reader.cancel?.();
          throw new PackageInspectionError(tooLargeCode, tooLargeMessage);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = concatUint8Arrays(chunks, loaded);
    return merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength);
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new PackageInspectionError(tooLargeCode, tooLargeMessage);
  }
  return arrayBuffer;
}

async function fetchBoundedBufferWithTimeout(url, options, {
  timeoutMs,
  maxBytes,
  downloadFailedCode,
  downloadFailedMessage,
  timeoutMessage,
  tooLargeCode,
  tooLargeMessage
}) {
  const canAbort = typeof AbortController === 'function' && typeof setTimeout === 'function';
  const controller = canAbort ? new AbortController() : null;
  let timedOut = false;
  const timer = controller ? setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs) : null;

  try {
    const fetchOptions = controller ? { ...options, signal: controller.signal } : options;
    const response = await fetch(url, fetchOptions);
    if (!response.ok) {
      throw new PackageInspectionError(downloadFailedCode, downloadFailedMessage);
    }
    return await readBoundedResponseBuffer(response, maxBytes, tooLargeCode, tooLargeMessage);
  } catch (error) {
    if (error instanceof PackageInspectionError) throw error;
    if (timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new PackageInspectionError('download_timeout', timeoutMessage);
    }
    throw new PackageInspectionError(downloadFailedCode, downloadFailedMessage);
  } finally {
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
  }
}

async function downloadUpdateManifest(asset, update) {
  if (!validateGitHubReleaseAssetUrl(asset, UPDATE_MANIFEST_ASSET_NAME)) {
    throw new PackageInspectionError('invalid_update_manifest_url', 'Release updates.json does not use the expected direct GitHub asset URL.');
  }
  if (Number(asset.size) > MAX_UPDATE_MANIFEST_BYTES) {
    throw new PackageInspectionError('update_manifest_too_large', 'Release updates.json exceeds the updater safety limit.');
  }

  const bytes = await fetchBoundedBufferWithTimeout(
    asset.downloadUrl,
    {
      headers: { Accept: 'application/json' },
      cache: 'no-cache'
    },
    {
      timeoutMs: MANIFEST_FETCH_TIMEOUT_MS,
      maxBytes: MAX_UPDATE_MANIFEST_BYTES,
      downloadFailedCode: 'update_manifest_download_failed',
      downloadFailedMessage: 'Release updates.json download failed.',
      timeoutMessage: 'Release updates.json download timed out.',
      tooLargeCode: 'update_manifest_too_large',
      tooLargeMessage: 'Release updates.json exceeds the updater safety limit.'
    }
  );
  if (Number(asset.size) > 0 && bytes.byteLength !== Number(asset.size)) {
    throw new PackageInspectionError('update_manifest_size_mismatch', 'Downloaded updates.json size does not match GitHub release metadata.');
  }

  let manifest;
  try {
    manifest = JSON.parse(decodeUtf8(toUint8Array(bytes)));
  } catch {
    throw new PackageInspectionError('invalid_update_manifest', 'Release updates.json is not valid JSON.');
  }

  return await validateUpdateManifest(manifest, {
    expectedVersion: update.latestVersion,
    asset: update.asset
  });
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const list = Array.from(items);
  if (list.length === 0) return;
  const workerCount = Math.max(1, Math.min(concurrency, list.length));
  let nextIndex = 0;
  let firstError = null;

  const worker = async () => {
    while (!firstError) {
      const index = nextIndex++;
      if (index >= list.length) break;
      try {
        await workerFn(list[index], index);
      } catch (error) {
        if (!firstError) firstError = error;
        break;
      }
    }
  };

  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }
  await Promise.allSettled(workers);
  if (firstError) throw firstError;
}

export async function inspectUpdateZip(
  arrayBuffer,
  { expectedVersion, currentManifest = chrome.runtime.getManifest(), currentBrowserVersion } = {}
) {
  try {
    const zipBytes = toUint8Array(arrayBuffer);
    if (zipBytes.byteLength > MAX_ZIP_BYTES) {
      return fail('zip_too_large', 'Release ZIP exceeds the updater download safety limit.');
    }

    const { entries, totalUncompressedBytes } = readZipEntries(zipBytes);
    const entryNames = new Set(entries.map(entry => entry.name));
    const manifestEntry = entries.find(entry => entry.name === 'manifest.json');
    if (!manifestEntry) {
      return fail('missing_manifest', 'Release ZIP does not contain manifest.json at the archive root.');
    }

    // Validate local headers, decompression, sizes, and CRC32 for every entry, not just manifest.json.
    let manifestBytes = null;
    await runWithConcurrency(entries, ZIP_INFLATE_CONCURRENCY, async entry => {
      const entryBytes = await readEntryBytes(zipBytes, entry);
      if (entry.name === 'manifest.json') {
        manifestBytes = entryBytes;
      }
    });
    const manifest = JSON.parse(decodeUtf8(manifestBytes));
    const version = validateManifest(manifest, expectedVersion, currentManifest, { currentBrowserVersion });
    const referencedPaths = collectManifestReferencedPaths(manifest);
    const missingPaths = referencedPaths.filter(path => !entryNames.has(path));
    if (missingPaths.length > 0) {
      return fail('missing_manifest_files', `Release ZIP is missing manifest-referenced file: ${missingPaths[0]}.`);
    }

    return {
      ok: true,
      package: {
        version,
        manifest,
        entryCount: entries.length,
        totalUncompressedBytes,
        requiredEntryCount: referencedPaths.length,
        files: buildPackageFileList(entries)
      }
    };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return fail('invalid_manifest', 'Release ZIP manifest.json is not valid JSON.');
    }
    return fail(error?.code || 'invalid_zip', error?.message || 'Release ZIP could not be inspected.');
  }
}

async function downloadAssetBytes(asset) {
  if (!validateAssetDownloadUrl(asset)) {
    throw new PackageInspectionError('invalid_asset_url', 'Release asset does not use the expected direct GitHub ZIP URL.');
  }
  if (asset.size > MAX_ZIP_BYTES) {
    throw new PackageInspectionError('zip_too_large', 'Release ZIP exceeds the updater download safety limit.');
  }

  const arrayBuffer = await fetchBoundedBufferWithTimeout(
    asset.downloadUrl,
    {
      headers: { Accept: 'application/zip, application/octet-stream' },
      cache: 'no-cache'
    },
    {
      timeoutMs: ZIP_FETCH_TIMEOUT_MS,
      maxBytes: MAX_ZIP_BYTES,
      downloadFailedCode: 'download_failed',
      downloadFailedMessage: 'Release ZIP download failed.',
      timeoutMessage: 'Release ZIP download timed out.',
      tooLargeCode: 'zip_too_large',
      tooLargeMessage: 'Release ZIP exceeds the updater download safety limit.'
    }
  );
  if (Number(asset.size) > 0 && arrayBuffer.byteLength !== Number(asset.size)) {
    throw new PackageInspectionError('download_size_mismatch', 'Downloaded ZIP size does not match GitHub release metadata.');
  }

  return arrayBuffer;
}

function openPackageCacheDb() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const request = indexedDB.open(PACKAGE_CACHE_DB_NAME, PACKAGE_CACHE_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PACKAGE_CACHE_STORE_NAME)) {
          db.createObjectStore(PACKAGE_CACHE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function stageVerifiedUpdatePackage({ version, sha256, downloadBytes, bytes }) {
  const db = await openPackageCacheDb();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(PACKAGE_CACHE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(PACKAGE_CACHE_STORE_NAME);
      const exactBuffer = Object.prototype.toString.call(bytes) === '[object ArrayBuffer]'
        ? bytes
        : toUint8Array(bytes).slice().buffer;
      store.put({
        kind: STAGED_PACKAGE_KIND,
        version,
        sha256,
        downloadBytes,
        stagedAt: Date.now(),
        bytes: exactBuffer
      }, STAGED_PACKAGE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      try { db.close(); } catch {}
      resolve(false);
    }
  });
}

async function clearStagedUpdatePackage() {
  const db = await openPackageCacheDb();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(PACKAGE_CACHE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(PACKAGE_CACHE_STORE_NAME);
      if (typeof store?.get !== 'function' || typeof store?.delete !== 'function') {
        db.close();
        resolve(false);
        return;
      }
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch {}
        resolve(value);
      };
      const getReq = store.get(STAGED_PACKAGE_KEY);
      getReq.onsuccess = () => {
        if (getReq.result?.kind === STAGED_PACKAGE_KIND) {
          store.delete(STAGED_PACKAGE_KEY);
        } else {
          finish(true);
        }
      };
      getReq.onerror = () => finish(false);
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
    } catch {
      try { db.close(); } catch {}
      resolve(false);
    }
  });
}

export async function inspectLatestUpdatePackage(options = {}) {
  let update = null;
  try {
    update = await checkForUpdate({ force: options.force === true });
    if (!update?.updateAvailable) {
      if (update?.assetStatus === 'rate-limited') {
        return {
          ok: false,
          updateAvailable: false,
          latestVersion: null,
          package: null,
          code: 'release_rate_limited',
          reason: 'GitHub API rate limit reached. Try again later.'
        };
      }
      if (update?.assetStatus === 'unavailable' || update?.assetStatus === 'missing-version') {
        return {
          ok: false,
          updateAvailable: false,
          latestVersion: null,
          package: null,
          code: 'release_unavailable',
          reason: 'Latest release metadata could not be reached.'
        };
      }
      await clearStagedUpdatePackage();
      return {
        ok: true,
        updateAvailable: false,
        latestVersion: null,
        package: null,
        reason: 'No newer release package is available.'
      };
    }

    if (update.assetStatus !== 'found' || !update.asset) {
      return {
        ok: false,
        updateAvailable: true,
        latestVersion: update.latestVersion,
        release: update.release || null,
        asset: update.asset || null,
        code: 'missing_asset',
        reason: `Latest release is missing chroma-ad-blocker-v${normalizeVersion(update.latestVersion)}.zip.`
      };
    }
    if (update.updateManifestStatus !== 'found' || !update.updateManifestAsset) {
      return {
        ok: false,
        updateAvailable: true,
        latestVersion: update.latestVersion,
        release: update.release || null,
        asset: update.asset,
        updateManifestAsset: update.updateManifestAsset || null,
        code: 'missing_update_manifest',
        reason: 'Latest release is missing updates.json for guided package verification.'
      };
    }

    const updateManifest = await downloadUpdateManifest(update.updateManifestAsset, update);
    const bytes = await downloadAssetBytes(update.asset);
    const hash = await requiredSha256Hex(bytes);
    if (bytes.byteLength !== updateManifest.package.bytes) {
      throw new PackageInspectionError('download_size_mismatch', 'Downloaded ZIP size does not match updates.json.');
    }
    if (hash !== updateManifest.package.sha256) {
      throw new PackageInspectionError('download_hash_mismatch', 'Downloaded ZIP SHA-256 does not match updates.json.');
    }

    const inspection = await inspectUpdateZip(bytes, {
      expectedVersion: update.latestVersion,
      currentManifest: chrome.runtime.getManifest()
    });

    if (!inspection.ok) {
      return {
        ok: false,
        updateAvailable: true,
        latestVersion: update.latestVersion,
        release: update.release || null,
        asset: update.asset,
        updateManifest,
        code: inspection.code,
        reason: inspection.reason
      };
    }

    const stagedInCache = await stageVerifiedUpdatePackage({
      version: inspection.package.version,
      sha256: hash,
      downloadBytes: bytes.byteLength,
      bytes
    });

    return {
      ok: true,
      updateAvailable: true,
      latestVersion: update.latestVersion,
      release: update.release || null,
      asset: update.asset,
      updateManifest,
      package: {
        ...inspection.package,
        downloadBytes: bytes.byteLength,
        sha256: hash,
        stagedInCache,
        verifiedBy: UPDATE_MANIFEST_VERIFICATION,
        signatureKeyId: updateManifest.signature.keyId
      },
      reason: `Release ZIP inspected: v${inspection.package.version}, ${inspection.package.entryCount} files, ${formatBytes(bytes.byteLength)}.`
    };
  } catch (error) {
    const hasAvailableUpdate = update?.updateAvailable === true;
    return {
      ok: false,
      updateAvailable: hasAvailableUpdate,
      latestVersion: hasAvailableUpdate ? (update.latestVersion || null) : null,
      ...(hasAvailableUpdate ? {
        release: update.release || null,
        asset: update.asset || null
      } : {}),
      package: null,
      code: error?.code || 'package_inspection_failed',
      reason: error?.message || 'Release package inspection failed.'
    };
  }
}
