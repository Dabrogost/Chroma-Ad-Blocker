/**
 * Chroma Ad-Blocker - User-provided scriptlet resources.
 *
 * This is intentionally separate from filter-list subscriptions. Filter lists
 * may only call bundled scriptlets; this module manages code the user
 * explicitly adds through the Advanced settings UI and registers via
 * chrome.userScripts.
 */

'use strict';

import { parseScriptletRule } from '../subscriptions/parser.js';
import { validateRemoteHttpsUrl } from '../core/remoteUrl.js';

const FETCH_TIMEOUT = 30000;
const MAX_RESOURCE_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESOURCE_CODE_BYTES = 512 * 1024;
const MAX_USER_SOURCES = 20;
const MAX_RULE_TEXT_BYTES = 256 * 1024;
const MAX_USER_RULES = 1000;
const MAX_RULE_LINE_LENGTH = 8192;
const MAX_SOURCE_NAME_LEN = 120;
const RESOURCE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const JS_MIME_RE = /^(?:application|text)\/(?:x-)?(?:javascript|ecmascript)$/i;

export const USER_SCRIPTLET_STORAGE_KEYS = Object.freeze({
  sources: 'userScriptletSources',
  resources: 'userScriptletResources',
  ruleText: 'userScriptletRuleText',
  rules: 'userScriptletRules'
});

let _userScriptletStorageTail = Promise.resolve();

function serializeUserScriptletStorage(task) {
  const run = _userScriptletStorageTail.then(task);
  _userScriptletStorageTail = run.catch(() => {});
  return run;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function safeString(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

export function validateUserScriptletSourceUrl(input) {
  return validateRemoteHttpsUrl(input, { label: 'Resource', stripHash: true });
}

export function normalizeUserScriptletName(name) {
  const cleaned = String(name || '').trim().toLowerCase();
  return cleaned.endsWith('.js') ? cleaned.slice(0, -3) : cleaned;
}

function normalizeSourceKind(source) {
  return source?.kind === 'local' ? 'local' : 'url';
}

function resourceAliases(name) {
  const full = String(name || '').trim().toLowerCase();
  const normalized = normalizeUserScriptletName(full);
  return Array.from(new Set([full, normalized].filter(Boolean)));
}

function parseHeaderLine(line) {
  const match = line.match(/^([a-z0-9][a-z0-9._-]{0,127})\s+((?:application|text|image|audio|video|font|model|multipart)\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*)(?:\s+(.*))?$/i);
  if (!match) return null;
  return {
    name: match[1],
    mime: match[2].toLowerCase(),
    rest: match[3] ?? ''
  };
}

function isCommentLine(line) {
  return line.startsWith('!') || (line.startsWith('#') && !line.startsWith('##')) || line.startsWith('[') || line.startsWith('//');
}

function hasUboResourceHeader(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || isCommentLine(line)) continue;
    return !!parseHeaderLine(line);
  }
  return false;
}

function deriveLocalResourceName(rawName) {
  const trimmed = safeString(rawName, MAX_SOURCE_NAME_LEN);
  if (!trimmed) return null;

  if (RESOURCE_NAME_RE.test(trimmed)) {
    const canonical = normalizeUserScriptletName(trimmed);
    if (!canonical || !RESOURCE_NAME_RE.test(canonical)) return null;
    const displayName = trimmed.toLowerCase().endsWith('.js') ? trimmed : `${trimmed}.js`;
    return { canonical, displayName };
  }

  let slug = trimmed.toLowerCase();
  if (slug.endsWith('.js')) slug = slug.slice(0, -3);
  slug = slug
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 124);
  if (!slug || !RESOURCE_NAME_RE.test(slug)) return null;
  return { canonical: slug, displayName: `${slug}.js` };
}

export function parseLocalUserScriptletInput(text, options = {}) {
  if (typeof text !== 'string') throw new Error('Scriptlet code must be text');
  const maxBytes = options.maxBytes || MAX_RESOURCE_RESPONSE_BYTES;
  const inputBytes = utf8ByteLength(text);
  if (inputBytes > maxBytes) {
    throw new Error(`User scriptlet resource is too large: ${inputBytes} bytes exceeds ${maxBytes} byte limit`);
  }
  if (!text.trim()) {
    throw new Error('Scriptlet code is required');
  }

  if (hasUboResourceHeader(text)) {
    return parseUserScriptletResourceText(text, options);
  }

  const code = text.replace(/\r\n?/g, '\n').trim();
  const codeBytes = utf8ByteLength(code);
  if (codeBytes > MAX_RESOURCE_CODE_BYTES) {
    throw new Error(`Scriptlet code is too large: ${codeBytes} bytes exceeds ${MAX_RESOURCE_CODE_BYTES} byte limit`);
  }

  const derived = deriveLocalResourceName(options.name);
  if (!derived) {
    throw new Error('Resource name is required for plain JavaScript (or start with a uBO resource header such as name.js text/javascript)');
  }

  return {
    resources: [{
      name: derived.canonical,
      displayName: derived.displayName,
      aliases: resourceAliases(derived.displayName),
      mime: 'text/javascript',
      code,
      codeBytes
    }],
    skipped: {
      malformed: 0,
      unsupportedMime: 0,
      empty: 0,
      duplicate: 0,
      overlong: 0
    }
  };
}

export function parseUserScriptletResourceText(text, options = {}) {
  if (typeof text !== 'string') throw new Error('Resource response must be text');
  const maxBytes = options.maxBytes || MAX_RESOURCE_RESPONSE_BYTES;
  const responseBytes = utf8ByteLength(text);
  if (responseBytes > maxBytes) {
    throw new Error(`User scriptlet resource is too large: ${responseBytes} bytes exceeds ${maxBytes} byte limit`);
  }

  const resources = [];
  const skipped = {
    malformed: 0,
    unsupportedMime: 0,
    empty: 0,
    duplicate: 0,
    overlong: 0
  };
  const seen = new Set();
  let current = null;
  let skippingUnsupported = false;

  const finalize = () => {
    if (!current) return;
    const pending = current;
    current = null;
    const code = pending.lines.join('\n').trim();
    if (!code) {
      skipped.empty++;
      return;
    }
    const codeBytes = utf8ByteLength(code);
    if (codeBytes > MAX_RESOURCE_CODE_BYTES) {
      skipped.overlong++;
      return;
    }
    const canonicalName = normalizeUserScriptletName(pending.name);
    if (!canonicalName || !RESOURCE_NAME_RE.test(canonicalName)) {
      skipped.malformed++;
      return;
    }
    if (seen.has(canonicalName)) {
      skipped.duplicate++;
      return;
    }
    seen.add(canonicalName);
    resources.push({
      name: canonicalName,
      displayName: pending.name,
      aliases: resourceAliases(pending.name),
      mime: pending.mime,
      code,
      codeBytes
    });
  };

  const normalizedText = text.replace(/\r\n?/g, '\n');
  const lines = normalizedText.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const header = line ? parseHeaderLine(line) : null;

    if (header) {
      finalize();
      skippingUnsupported = false;
      if (!RESOURCE_NAME_RE.test(header.name)) {
        skipped.malformed++;
        continue;
      }
      const baseMime = header.mime.split(';')[0];
      if (!JS_MIME_RE.test(baseMime)) {
        skipped.unsupportedMime++;
        skippingUnsupported = true;
        continue;
      }
      current = {
        name: header.name,
        mime: baseMime,
        lines: header.rest ? [header.rest] : []
      };
      continue;
    }

    if (!current) {
      if (!line || isCommentLine(line) || skippingUnsupported) continue;
      skipped.malformed++;
      continue;
    }

    current.lines.push(rawLine);
  }

  finalize();

  if (resources.length === 0) {
    throw new Error('No JavaScript scriptlet resources found');
  }

  return { resources, skipped };
}

export function parseUserScriptletRuleText(text, options = {}) {
  if (typeof text !== 'string') {
    return { ok: false, rules: [], errors: [{ line: 0, message: 'Rules must be text' }] };
  }
  const maxBytes = options.maxBytes || MAX_RULE_TEXT_BYTES;
  const textBytes = utf8ByteLength(text);
  if (textBytes > maxBytes) {
    return {
      ok: false,
      rules: [],
      errors: [{ line: 0, message: `Rules exceed ${maxBytes} byte limit` }]
    };
  }

  const rules = [];
  const errors = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');

  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const line = lines[index].trim();
    if (!line || isCommentLine(line)) continue;

    if (line.length > MAX_RULE_LINE_LENGTH) {
      errors.push({ line: lineNumber, message: 'Rule line is too long' });
      continue;
    }
    if (rules.length >= MAX_USER_RULES) {
      errors.push({ line: lineNumber, message: `User scriptlet rule limit is ${MAX_USER_RULES}` });
      break;
    }

    const parsed = parseScriptletRule(line);
    if (!parsed) {
      errors.push({ line: lineNumber, message: 'Invalid scriptlet rule' });
      continue;
    }

    rules.push({
      ...parsed,
      scriptlet: normalizeUserScriptletName(parsed.scriptlet),
      source: 'user'
    });
  }

  return { ok: errors.length === 0, rules, errors };
}

function getHeader(res, name) {
  if (!res.headers || typeof res.headers.get !== 'function') return null;
  return res.headers.get(name);
}

async function readResponseTextWithLimit(res, maxBytes) {
  const contentLength = Number(getHeader(res, 'content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`User scriptlet resource is too large: ${contentLength} bytes exceeds ${maxBytes} byte limit`);
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    const bytes = utf8ByteLength(text);
    if (bytes > maxBytes) {
      throw new Error(`User scriptlet resource is too large: ${bytes} bytes exceeds ${maxBytes} byte limit`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let bytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    bytes += value.byteLength !== undefined ? value.byteLength : utf8ByteLength(String(value));
    if (bytes > maxBytes) {
      if (typeof reader.cancel === 'function') await reader.cancel().catch(() => {});
      throw new Error(`User scriptlet resource is too large: exceeds ${maxBytes} byte limit`);
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join('');
}

async function sha256Hex(text) {
  try {
    if (!globalThis.crypto?.subtle || typeof TextEncoder === 'undefined') return null;
    const bytes = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function makeSourceId() {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const suffix = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `usr_${Date.now().toString(36)}_${suffix}`;
}

async function fetchUserScriptletSource(source) {
  const requestedUrl = validateUserScriptletSourceUrl(source?.url);
  if (!requestedUrl.ok) throw new Error(`Unsafe resource URL: ${requestedUrl.error}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  const headers = {};
  if (source.etag) headers['If-None-Match'] = source.etag;
  if (source.lastModified) headers['If-Modified-Since'] = source.lastModified;

  try {
    const res = await fetch(source.url, { signal: controller.signal, cache: 'no-cache', headers });
    const finalUrl = validateUserScriptletSourceUrl(res.url || source.url);
    if (!finalUrl.ok) {
      if (typeof res.body?.cancel === 'function') await res.body.cancel().catch(() => {});
      throw new Error(`Unsafe resource redirect: ${finalUrl.error}`);
    }
    const etag = getHeader(res, 'etag');
    const lastModified = getHeader(res, 'last-modified');
    if (res.status === 304) {
      return {
        notModified: true,
        etag: etag || source.etag || null,
        lastModified: lastModified || source.lastModified || null
      };
    }
    if (!res.ok) {
      if (typeof res.body?.cancel === 'function') await res.body.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    return {
      text: await readResponseTextWithLimit(res, MAX_RESOURCE_RESPONSE_BYTES),
      etag: etag || null,
      lastModified: lastModified || null
    };
  } finally {
    clearTimeout(timer);
  }
}

function sourceSafeView(source) {
  const item = asObject(source);
  const kind = normalizeSourceKind(item);
  return {
    id: item.id,
    kind,
    name: item.name,
    url: kind === 'url' ? (item.url || '') : '',
    addedAt: item.addedAt || null,
    lastUpdated: item.lastUpdated || 0,
    lastError: item.lastError || null,
    sha256: item.sha256 || null,
    resourceCount: Number(item.resourceCount) || 0,
    resourceNames: asArray(item.resourceNames).slice()
  };
}

function buildResourceEntries(parsedResources, sourceId, updatedAt) {
  return parsedResources.map(resource => ({
    name: resource.name,
    displayName: resource.displayName,
    aliases: resource.aliases,
    sourceId,
    mime: resource.mime,
    code: resource.code,
    codeBytes: resource.codeBytes,
    updatedAt
  }));
}

function collectResourceNamesForSource(resources, source) {
  const names = new Set();
  for (const resource of Object.values(asObject(resources))) {
    if (resource?.sourceId !== source?.id) continue;
    for (const name of [resource.name, resource.displayName, ...asArray(resource.aliases)]) {
      const normalized = normalizeUserScriptletName(name);
      if (normalized) names.add(normalized);
    }
  }
  for (const name of asArray(source?.resourceNames)) {
    const normalized = normalizeUserScriptletName(name);
    if (normalized) names.add(normalized);
  }
  return names;
}

function pruneRuleTextForRemovedResources(ruleText, removedResourceNames) {
  if (!(removedResourceNames instanceof Set) || removedResourceNames.size === 0) return null;
  const lines = String(ruleText || '').replace(/\r\n?/g, '\n').split('\n');
  let changed = false;
  const keptLines = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const parsed = line && !isCommentLine(line) ? parseScriptletRule(line) : null;
    if (parsed && removedResourceNames.has(normalizeUserScriptletName(parsed.scriptlet))) {
      changed = true;
      continue;
    }
    keptLines.push(rawLine);
  }

  if (!changed) return null;
  const nextRuleText = keptLines.join('\n').trim();
  const parsed = parseUserScriptletRuleText(nextRuleText);
  return {
    ruleText: parsed.ok && parsed.rules.length > 0 ? nextRuleText : '',
    rules: parsed.ok ? parsed.rules : []
  };
}

async function attachHashes(entries) {
  return Promise.all(entries.map(async entry => ({
    ...entry,
    sha256: await sha256Hex(entry.code)
  })));
}

function mergeSourceResources(existingResources, sourceId, entries) {
  const next = { ...asObject(existingResources) };
  for (const [name, resource] of Object.entries(next)) {
    if (resource?.sourceId === sourceId) delete next[name];
  }

  for (const entry of entries) {
    if (next[entry.name] && next[entry.name]?.sourceId !== sourceId) {
      throw new Error(`Scriptlet resource name already exists: ${entry.name}`);
    }
    next[entry.name] = entry;
  }

  return next;
}

async function prepareFetchedSource(source, fetched) {
  const now = Date.now();
  if (fetched.notModified) {
    return {
      notModified: true,
      now,
      etag: fetched.etag,
      lastModified: fetched.lastModified
    };
  }

  const parsed = parseUserScriptletResourceText(fetched.text || '');
  const entries = await attachHashes(buildResourceEntries(parsed.resources, source.id, now));
  const sourceHash = await sha256Hex(fetched.text || '');
  const resourceNames = entries.map(entry => entry.displayName || entry.name);

  return {
    notModified: false,
    now,
    entries,
    sourceHash,
    resourceNames,
    etag: fetched.etag,
    lastModified: fetched.lastModified,
    skipped: parsed.skipped
  };
}

function buildUpdatedSourceRecord(item, prepared) {
  if (prepared.notModified) {
    return {
      ...item,
      lastUpdated: prepared.now,
      lastError: null,
      etag: prepared.etag,
      lastModified: prepared.lastModified
    };
  }

  return {
    ...item,
    lastUpdated: prepared.now,
    lastError: null,
    etag: prepared.etag,
    lastModified: prepared.lastModified,
    sha256: prepared.sourceHash,
    resourceCount: prepared.entries.length,
    resourceNames: prepared.resourceNames
  };
}

export async function getUserScriptletSettings() {
  const {
    userScriptletSources = [],
    userScriptletResources = {},
    userScriptletRuleText = '',
    userScriptletRules = []
  } = await chrome.storage.local.get([
    USER_SCRIPTLET_STORAGE_KEYS.sources,
    USER_SCRIPTLET_STORAGE_KEYS.resources,
    USER_SCRIPTLET_STORAGE_KEYS.ruleText,
    USER_SCRIPTLET_STORAGE_KEYS.rules
  ]);

  return {
    sources: asArray(userScriptletSources).map(sourceSafeView),
    ruleText: typeof userScriptletRuleText === 'string' ? userScriptletRuleText : '',
    parsedRuleCount: asArray(userScriptletRules).length,
    availableResourceNames: Object.values(asObject(userScriptletResources))
      .map(resource => resource?.displayName || resource?.name)
      .filter(Boolean)
      .sort()
  };
}

export async function addUserScriptletSource(input) {
  const kind = normalizeSourceKind(input);
  if (kind === 'local') {
    const rawText = typeof input?.text === 'string' ? input.text : '';
    let parsed;
    try {
      parsed = parseLocalUserScriptletInput(rawText, { name: input?.name });
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    const now = Date.now();
    const sourceId = makeSourceId();
    const entries = await attachHashes(buildResourceEntries(parsed.resources, sourceId, now));
    const sourceHash = await sha256Hex(rawText);
    const resourceNames = entries.map(entry => entry.displayName || entry.name);
    const savedSource = {
      id: sourceId,
      kind: 'local',
      name: safeString(input?.name, MAX_SOURCE_NAME_LEN) || resourceNames[0] || entries[0].name,
      url: '',
      text: rawText,
      addedAt: now,
      lastUpdated: now,
      lastError: null,
      etag: null,
      lastModified: null,
      sha256: sourceHash,
      resourceCount: entries.length,
      resourceNames
    };

    try {
      return await serializeUserScriptletStorage(async () => {
        const { userScriptletSources = [], userScriptletResources = {} } = await chrome.storage.local.get([
          USER_SCRIPTLET_STORAGE_KEYS.sources,
          USER_SCRIPTLET_STORAGE_KEYS.resources
        ]);
        const latestSources = asArray(userScriptletSources);
        if (latestSources.length >= MAX_USER_SOURCES) {
          return { ok: false, error: `User resource limit is ${MAX_USER_SOURCES}` };
        }

        const nextResources = mergeSourceResources(userScriptletResources, sourceId, entries);
        const nextSources = latestSources.concat(savedSource);

        await chrome.storage.local.set({
          [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources,
          [USER_SCRIPTLET_STORAGE_KEYS.resources]: nextResources
        });

        return {
          ok: true,
          resourceCount: entries.length,
          resourceNames,
          skipped: parsed.skipped,
          source: sourceSafeView(savedSource)
        };
      });
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  const validation = validateUserScriptletSourceUrl(input?.url);
  if (!validation.ok) return { ok: false, error: validation.error };

  const precheck = await serializeUserScriptletStorage(async () => {
    const { userScriptletSources = [] } = await chrome.storage.local.get([
      USER_SCRIPTLET_STORAGE_KEYS.sources
    ]);
    const sources = asArray(userScriptletSources);
    if (sources.length >= MAX_USER_SOURCES) return { ok: false, error: `User resource limit is ${MAX_USER_SOURCES}` };
    if (sources.some(source => normalizeSourceKind(source) === 'url' && source?.url === validation.url)) {
      return { ok: false, error: 'Resource URL already added' };
    }
    return { ok: true };
  });
  if (!precheck.ok) return precheck;

  const now = Date.now();
  const source = {
    id: makeSourceId(),
    kind: 'url',
    name: safeString(input?.name, MAX_SOURCE_NAME_LEN) || validation.hostname,
    url: validation.url,
    addedAt: now,
    lastUpdated: 0,
    lastError: null,
    etag: null,
    lastModified: null,
    sha256: null,
    resourceCount: 0,
    resourceNames: []
  };

  try {
    const fetched = await fetchUserScriptletSource(source);
    const prepared = await prepareFetchedSource(source, fetched);
    return await serializeUserScriptletStorage(async () => {
      const { userScriptletSources = [], userScriptletResources = {} } = await chrome.storage.local.get([
        USER_SCRIPTLET_STORAGE_KEYS.sources,
        USER_SCRIPTLET_STORAGE_KEYS.resources
      ]);
      const latestSources = asArray(userScriptletSources);
      if (latestSources.length >= MAX_USER_SOURCES) {
        return { ok: false, error: `User resource limit is ${MAX_USER_SOURCES}` };
      }
      if (latestSources.some(item => normalizeSourceKind(item) === 'url' && item?.url === validation.url)) {
        return { ok: false, error: 'Resource URL already added' };
      }
      if (prepared.notModified) {
        return { ok: false, error: 'Resource response was unexpectedly empty' };
      }

      const nextResources = mergeSourceResources(userScriptletResources, source.id, prepared.entries);
      const savedSource = buildUpdatedSourceRecord(source, prepared);
      const nextSources = latestSources.concat(savedSource);

      await chrome.storage.local.set({
        [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources,
        [USER_SCRIPTLET_STORAGE_KEYS.resources]: nextResources
      });

      return {
        ok: true,
        resourceCount: prepared.entries.length,
        resourceNames: prepared.resourceNames,
        skipped: prepared.skipped,
        source: sourceSafeView(savedSource)
      };
    });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function getUserScriptletSource(id) {
  const { userScriptletSources = [] } = await chrome.storage.local.get([
    USER_SCRIPTLET_STORAGE_KEYS.sources
  ]);
  const found = asArray(userScriptletSources).find(item => item?.id === id);
  if (!found) return { ok: false, error: 'User scriptlet resource not found' };
  if (normalizeSourceKind(found) !== 'local') {
    return { ok: false, error: 'Only local scriptlet sources can be edited' };
  }
  return {
    ok: true,
    source: {
      ...sourceSafeView(found),
      text: typeof found.text === 'string' ? found.text : ''
    }
  };
}

export async function updateUserScriptletSource(id, input) {
  const rawText = typeof input?.text === 'string' ? input.text : '';
  let parsed;
  try {
    parsed = parseLocalUserScriptletInput(rawText, { name: input?.name });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  const now = Date.now();
  const entries = await attachHashes(buildResourceEntries(parsed.resources, id, now));
  const sourceHash = await sha256Hex(rawText);
  const resourceNames = entries.map(entry => entry.displayName || entry.name);

  try {
    return await serializeUserScriptletStorage(async () => {
      const { userScriptletSources = [], userScriptletResources = {} } = await chrome.storage.local.get([
        USER_SCRIPTLET_STORAGE_KEYS.sources,
        USER_SCRIPTLET_STORAGE_KEYS.resources
      ]);
      const latestSources = asArray(userScriptletSources);
      const currentSource = latestSources.find(item => item?.id === id);
      if (!currentSource) {
        return { ok: false, error: 'User scriptlet resource not found' };
      }
      if (normalizeSourceKind(currentSource) !== 'local') {
        return { ok: false, error: 'Only local scriptlet sources can be edited' };
      }

      const nextResources = mergeSourceResources(userScriptletResources, currentSource.id, entries);
      const updatedSource = {
        ...currentSource,
        kind: 'local',
        name: safeString(input?.name, MAX_SOURCE_NAME_LEN) || resourceNames[0] || entries[0].name,
        url: '',
        text: rawText,
        lastUpdated: now,
        lastError: null,
        sha256: sourceHash,
        resourceCount: entries.length,
        resourceNames
      };
      const nextSources = latestSources.map(item => item?.id === id ? updatedSource : item);

      await chrome.storage.local.set({
        [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources,
        [USER_SCRIPTLET_STORAGE_KEYS.resources]: nextResources
      });

      return {
        ok: true,
        resourceCount: entries.length,
        resourceNames,
        skipped: parsed.skipped,
        source: sourceSafeView(updatedSource)
      };
    });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function refreshUserScriptletSource(id) {
  const source = await serializeUserScriptletStorage(async () => {
    const {
      userScriptletSources = [],
      userScriptletResources = {}
    } = await chrome.storage.local.get([
      USER_SCRIPTLET_STORAGE_KEYS.sources,
      USER_SCRIPTLET_STORAGE_KEYS.resources
    ]);
    const found = asArray(userScriptletSources).find(item => item?.id === id);
    if (!found) return null;
    if (normalizeSourceKind(found) === 'local') return { __local: true };
    const hasCached = Object.values(asObject(userScriptletResources)).some(r => r?.sourceId === id);
    return hasCached ? { ...found } : { ...found, etag: null, lastModified: null };
  });
  if (!source) return { ok: false, error: 'User scriptlet resource not found' };
  if (source.__local) return { ok: false, error: 'Local scriptlet sources cannot be refreshed' };

  try {
    const fetched = await fetchUserScriptletSource(source);
    const prepared = await prepareFetchedSource(source, fetched);
    return await serializeUserScriptletStorage(async () => {
      const { userScriptletSources = [], userScriptletResources = {} } = await chrome.storage.local.get([
        USER_SCRIPTLET_STORAGE_KEYS.sources,
        USER_SCRIPTLET_STORAGE_KEYS.resources
      ]);
      const latestSources = asArray(userScriptletSources);
      const currentSource = latestSources.find(item => item?.id === id);
      if (!currentSource) {
        return { ok: false, error: 'User scriptlet resource not found' };
      }

      if (prepared.notModified) {
        const hasCached = Object.values(asObject(userScriptletResources)).some(r => r?.sourceId === id);
        if (!hasCached) {
          throw new Error('Resource cache is missing on 304 Not Modified response');
        }
        const nextSources = latestSources.map(item =>
          item?.id === id ? buildUpdatedSourceRecord(item, prepared) : item
        );
        await chrome.storage.local.set({ [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources });
        return { ok: true, notModified: true };
      }

      const nextResources = mergeSourceResources(userScriptletResources, currentSource.id, prepared.entries);
      const nextSources = latestSources.map(item =>
        item?.id === id ? buildUpdatedSourceRecord(item, prepared) : item
      );

      await chrome.storage.local.set({
        [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources,
        [USER_SCRIPTLET_STORAGE_KEYS.resources]: nextResources
      });

      return {
        ok: true,
        resourceCount: prepared.entries.length,
        resourceNames: prepared.resourceNames,
        skipped: prepared.skipped
      };
    });
  } catch (err) {
    const error = err?.message || String(err);
    await serializeUserScriptletStorage(async () => {
      const { userScriptletSources = [] } = await chrome.storage.local.get([
        USER_SCRIPTLET_STORAGE_KEYS.sources
      ]);
      const latestSources = asArray(userScriptletSources);
      if (!latestSources.some(item => item?.id === id)) return;
      const nextSources = latestSources.map(item => item?.id === id ? { ...item, lastError: error } : item);
      await chrome.storage.local.set({ [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources });
    });
    return { ok: false, error };
  }
}

export async function removeUserScriptletSource(id) {
  return serializeUserScriptletStorage(async () => {
    const {
      userScriptletSources = [],
      userScriptletResources = {},
      userScriptletRuleText = ''
    } = await chrome.storage.local.get([
      USER_SCRIPTLET_STORAGE_KEYS.sources,
      USER_SCRIPTLET_STORAGE_KEYS.resources,
      USER_SCRIPTLET_STORAGE_KEYS.ruleText
    ]);
    const sources = asArray(userScriptletSources);
    const removedSource = sources.find(source => source?.id === id);
    const nextSources = sources.filter(source => source?.id !== id);
    if (nextSources.length === sources.length) return { ok: false, error: 'User scriptlet resource not found' };

    const nextResources = { ...asObject(userScriptletResources) };
    const removedResourceNames = collectResourceNamesForSource(nextResources, removedSource);
    for (const [name, resource] of Object.entries(nextResources)) {
      if (resource?.sourceId === id) delete nextResources[name];
    }
    const prunedRules = pruneRuleTextForRemovedResources(userScriptletRuleText, removedResourceNames);

    const update = {
      [USER_SCRIPTLET_STORAGE_KEYS.sources]: nextSources,
      [USER_SCRIPTLET_STORAGE_KEYS.resources]: nextResources
    };
    if (prunedRules) {
      update[USER_SCRIPTLET_STORAGE_KEYS.ruleText] = prunedRules.ruleText;
      update[USER_SCRIPTLET_STORAGE_KEYS.rules] = prunedRules.rules;
    }

    await chrome.storage.local.set(update);
    return { ok: true };
  });
}

export async function setUserScriptletRuleText(text) {
  const ruleText = typeof text === 'string' ? text : '';
  const parsed = parseUserScriptletRuleText(ruleText);
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.errors[0]?.line
        ? `Line ${parsed.errors[0].line}: ${parsed.errors[0].message}`
        : (parsed.errors[0]?.message || 'Invalid user scriptlet rules'),
      errors: parsed.errors.slice(0, 20)
    };
  }

  return serializeUserScriptletStorage(async () => {
    await chrome.storage.local.set({
      [USER_SCRIPTLET_STORAGE_KEYS.ruleText]: ruleText,
      [USER_SCRIPTLET_STORAGE_KEYS.rules]: parsed.rules
    });
    return { ok: true, parsedRuleCount: parsed.rules.length };
  });
}

export async function exportUserScriptletSettings() {
  const { userScriptletSources = [], userScriptletRuleText = '' } = await chrome.storage.local.get([
    USER_SCRIPTLET_STORAGE_KEYS.sources,
    USER_SCRIPTLET_STORAGE_KEYS.ruleText
  ]);
  const sources = [];
  for (const source of asArray(userScriptletSources)) {
    if (normalizeSourceKind(source) === 'local') {
      if (typeof source?.text !== 'string' || !source.text.trim()) continue;
      sources.push({
        kind: 'local',
        name: safeString(source?.name, MAX_SOURCE_NAME_LEN),
        text: source.text
      });
      continue;
    }
    if (!validateUserScriptletSourceUrl(source?.url).ok) continue;
    sources.push({
      name: safeString(source?.name, MAX_SOURCE_NAME_LEN),
      url: source.url
    });
  }

  return {
    sources,
    ruleText: typeof userScriptletRuleText === 'string' ? userScriptletRuleText : ''
  };
}

function makeImportedSourceId(url, index) {
  // Imported sources replace the complete user-source collection, so a stable
  // ID derived from their normalized URL and position is sufficient and keeps
  // staging free of clocks, randomness, storage, and other external state.
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `usr_import_${index.toString(36)}_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function userScriptletValidationFailure(message, errors = []) {
  return {
    ok: false,
    error: message,
    errors: errors.length > 0 ? errors : [{ path: 'userScriptlets', message }]
  };
}

/**
 * Validate and construct the complete user-scriptlet storage image for a
 * settings import. This function performs no storage or network operations.
 */
export function stageUserScriptletSettings(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return userScriptletValidationFailure('Invalid user-scriptlet settings');
  }

  if (payload.sources !== undefined && !Array.isArray(payload.sources)) {
    return userScriptletValidationFailure('User-scriptlet sources must be an array', [{
      path: 'userScriptlets.sources',
      message: 'Sources must be an array'
    }]);
  }

  const candidates = payload.sources || [];
  if (candidates.length > MAX_USER_SOURCES) {
    return userScriptletValidationFailure(`User resource limit is ${MAX_USER_SOURCES}`, [{
      path: 'userScriptlets.sources',
      message: `Source count exceeds the ${MAX_USER_SOURCES} source limit`
    }]);
  }

  const sources = [];
  let stagedResources = {};
  const usedUrls = new Set();
  const importedAt = Number.isFinite(options?.importedAt)
    ? Math.max(0, Math.trunc(options.importedAt))
    : 0;

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    const path = `userScriptlets.sources[${index}]`;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return userScriptletValidationFailure(`Invalid user-scriptlet source at index ${index}`, [{
        path,
        message: 'Source must be an object'
      }]);
    }
    if (candidate.kind !== undefined && candidate.kind !== 'url' && candidate.kind !== 'local') {
      return userScriptletValidationFailure(`Invalid user-scriptlet source kind at index ${index}`, [{
        path: `${path}.kind`,
        message: 'Source kind must be "url" or "local"'
      }]);
    }
    if (candidate.name !== undefined && typeof candidate.name !== 'string') {
      return userScriptletValidationFailure(`Invalid user-scriptlet source name at index ${index}`, [{
        path: `${path}.name`,
        message: 'Source name must be text'
      }]);
    }
    if (typeof candidate.name === 'string' && candidate.name.trim().length > MAX_SOURCE_NAME_LEN) {
      return userScriptletValidationFailure(`User-scriptlet source name is too long at index ${index}`, [{
        path: `${path}.name`,
        message: `Source name exceeds the ${MAX_SOURCE_NAME_LEN} character limit`
      }]);
    }

    if (candidate.kind === 'local') {
      if (candidate.url !== undefined && candidate.url !== '') {
        return userScriptletValidationFailure(`Local user-scriptlet source at index ${index} cannot specify a URL`, [{
          path: `${path}.url`,
          message: 'Local source cannot specify a URL'
        }]);
      }
      if (typeof candidate.text !== 'string') {
        return userScriptletValidationFailure(`Invalid local user-scriptlet source code at index ${index}`, [{
          path: `${path}.text`,
          message: 'Local source code must be text'
        }]);
      }
      let parsedLocal;
      try {
        parsedLocal = parseLocalUserScriptletInput(candidate.text, { name: candidate.name });
      } catch (err) {
        const msg = err?.message || String(err);
        return userScriptletValidationFailure(`Invalid local user-scriptlet source at index ${index}: ${msg}`, [{
          path: `${path}.text`,
          message: msg
        }]);
      }
      const name = safeString(candidate.name, MAX_SOURCE_NAME_LEN);
      const sourceId = makeImportedSourceId(`local:${name}:${candidate.text}`, index);
      const entries = buildResourceEntries(parsedLocal.resources, sourceId, importedAt)
        .map(entry => ({ ...entry, sha256: null }));
      try {
        stagedResources = mergeSourceResources(stagedResources, sourceId, entries);
      } catch (err) {
        const msg = err?.message || String(err);
        return userScriptletValidationFailure(`Invalid local user-scriptlet source at index ${index}: ${msg}`, [{
          path: `${path}.text`,
          message: msg
        }]);
      }
      const resourceNames = entries.map(entry => entry.displayName || entry.name);
      sources.push({
        id: sourceId,
        kind: 'local',
        name: name || resourceNames[0] || entries[0].name,
        url: '',
        text: candidate.text,
        addedAt: importedAt,
        lastUpdated: importedAt,
        lastError: null,
        etag: null,
        lastModified: null,
        sha256: null,
        resourceCount: entries.length,
        resourceNames
      });
      continue;
    }

    if (candidate.text !== undefined) {
      return userScriptletValidationFailure(`URL user-scriptlet source at index ${index} cannot include inline code`, [{
        path: `${path}.text`,
        message: 'URL source cannot include inline code'
      }]);
    }

    const validation = validateUserScriptletSourceUrl(candidate.url);
    if (!validation.ok) {
      return userScriptletValidationFailure(`Invalid user-scriptlet source URL at index ${index}: ${validation.error}`, [{
        path: `${path}.url`,
        message: validation.error
      }]);
    }
    if (usedUrls.has(validation.url)) {
      return userScriptletValidationFailure(`Duplicate user-scriptlet source URL at index ${index}`, [{
        path: `${path}.url`,
        message: 'Source URL is duplicated'
      }]);
    }
    usedUrls.add(validation.url);

    sources.push({
      id: makeImportedSourceId(validation.url, index),
      kind: 'url',
      name: safeString(candidate.name, MAX_SOURCE_NAME_LEN) || validation.hostname,
      url: validation.url,
      addedAt: importedAt,
      lastUpdated: 0,
      lastError: null,
      etag: null,
      lastModified: null,
      sha256: null,
      resourceCount: 0,
      resourceNames: []
    });
  }

  if (payload.ruleText !== undefined && typeof payload.ruleText !== 'string') {
    return userScriptletValidationFailure('User-scriptlet rules must be text', [{
      path: 'userScriptlets.ruleText',
      message: 'Rules must be text'
    }]);
  }

  const ruleText = payload.ruleText || '';
  const parsed = parseUserScriptletRuleText(ruleText);
  if (!parsed.ok) {
    const errors = parsed.errors.slice(0, 20).map(error => ({
      path: error.line
        ? `userScriptlets.ruleText:${error.line}`
        : 'userScriptlets.ruleText',
      line: error.line,
      message: error.message
    }));
    const first = parsed.errors[0];
    const message = first?.line
      ? `Invalid user-scriptlet rule at line ${first.line}: ${first.message}`
      : (first?.message || 'Invalid user-scriptlet rules');
    return userScriptletValidationFailure(message, errors);
  }

  return {
    ok: true,
    storage: {
      [USER_SCRIPTLET_STORAGE_KEYS.sources]: sources,
      [USER_SCRIPTLET_STORAGE_KEYS.resources]: stagedResources,
      [USER_SCRIPTLET_STORAGE_KEYS.ruleText]: ruleText,
      [USER_SCRIPTLET_STORAGE_KEYS.rules]: parsed.rules
    },
    importedSources: sources.length,
    importedRules: parsed.rules.length
  };
}
