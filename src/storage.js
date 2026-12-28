import {
  STORAGE_KEYS,
  MAX_SCOPES,
  MAX_LOG_ENTRIES,
  normalizeSettings,
  hashText,
  utf8ByteLength,
} from './config.js';

const SENSITIVE_KEY_RE =
  /^(authorization|api[-_]?key|x[-_]?api[-_]?key|openrouter[-_]?api[-_]?key|typesafe[-_]?api[-_]?key|custom[-_]?api[-_]?key|ollama[-_]?api[-_]?key|token|secret|password|private[-_]?key|cookie)$/i;
const MAX_WIRE_SNAPSHOTS = 16;
const MAX_WIRE_SNAPSHOT_ENTRY_BYTES = 64 * 1024;
const STR_POOL_KEY = '__jevStrPool';
const STR_REF_KEY = '__jevStrRef';
const STR_PATCH_KEY = '__jevStrPatch';
const STR_POOL_MIN_LEN = 256;
const STR_PATCH_MIN_LEN = 4096;
const STR_PATCH_MIN_SAVING = 1024;
const MAX_PATCH_BASES = 64;
const MAX_SCOPE_BYTES = 4 * 1024 * 1024;
const MAX_MEM_FALLBACK_SCOPES = 4;
const MAX_MEM_FALLBACK_SCOPE_BYTES = 12 * 1024 * 1024;
const MAX_MEM_FALLBACK_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_STALE_DISK_CUTOFFS = MAX_SCOPES * 4;
const EXPAND_FAIL = Symbol('expand_fail');

function serializedBytes(obj) {
  return utf8ByteLength(JSON.stringify(obj));
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  return (
    Object.prototype.toString.call(value) === '[object Object]' &&
    Object.getPrototypeOf(proto) === null
  );
}

function defineSafeProp(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function deepCloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = deepCloneValue(value[i]);
    }
    return out;
  }
  if (value instanceof Date || Object.prototype.toString.call(value) === '[object Date]') {
    return new Date(value.getTime());
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    defineSafeProp(out, k, deepCloneValue(value[k]));
  }
  return out;
}

function compactScopePayload(payload, options = {}) {
  if (!isPlainObject(payload)) return payload;
  if (
    hasOwn(payload, STR_POOL_KEY) ||
    hasOwn(payload, STR_REF_KEY) ||
    hasOwn(payload, STR_PATCH_KEY)
  ) {
    return payload;
  }

  const enablePatch = Boolean(options?.enablePatch);
  const counts = new Map();
  let hasCollision = false;

  const scan = (node) => {
    if (hasCollision) return;
    if (typeof node === 'string') {
      if (node.length >= STR_POOL_MIN_LEN) {
        counts.set(node, (counts.get(node) || 0) + 1);
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        scan(node[i]);
        if (hasCollision) return;
      }
      return;
    }
    if (!isPlainObject(node)) return;
    if (
      hasOwn(node, STR_POOL_KEY) ||
      hasOwn(node, STR_REF_KEY) ||
      hasOwn(node, STR_PATCH_KEY)
    ) {
      hasCollision = true;
      return;
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      scan(node[keys[i]]);
      if (hasCollision) return;
    }
  };

  const rootKeys = Object.keys(payload);
  for (let i = 0; i < rootKeys.length; i += 1) {
    const k = rootKeys[i];
    if (k === 'scopeKey' || k === 'updatedAt') continue;
    scan(payload[k]);
    if (hasCollision) return payload;
  }

  const pool = [];
  const poolIndex = new Map();
  for (const [str, count] of counts) {
    if (count >= 2) {
      poolIndex.set(str, pool.length);
      pool.push(str);
    }
  }

  const patchMap = new Map();
  if (enablePatch) {
    const largeStrings = [];
    for (const str of counts.keys()) {
      if (str.length >= STR_PATCH_MIN_LEN) {
        largeStrings.push(str);
      }
    }
    largeStrings.sort((a, b) => b.length - a.length);

    const candidateBases = [];
    const candidateBaseSet = new Set();
    for (const str of pool) {
      if (str.length >= STR_PATCH_MIN_LEN && !candidateBaseSet.has(str)) {
        candidateBaseSet.add(str);
        candidateBases.push(str);
        if (candidateBases.length >= MAX_PATCH_BASES) break;
      }
    }
    if (candidateBases.length < MAX_PATCH_BASES) {
      for (const str of largeStrings) {
        if (!candidateBaseSet.has(str)) {
          candidateBaseSet.add(str);
          candidateBases.push(str);
          if (candidateBases.length >= MAX_PATCH_BASES) break;
        }
      }
    }

    const patchBases = new Set();
    for (const s of largeStrings) {
      if (poolIndex.has(s) || patchBases.has(s)) continue;
      const head = s.slice(0, 64);
      const tail = s.slice(-64);
      let best = null;
      let bestMidLen = Infinity;
      for (let i = 0; i < candidateBases.length; i += 1) {
        const base = candidateBases[i];
        if (base === s || patchMap.has(base)) continue;
        if (base.slice(0, 64) !== head && base.slice(-64) !== tail) continue;
        const minLen = Math.min(base.length, s.length);
        let p = 0;
        while (p < minLen && base.charCodeAt(p) === s.charCodeAt(p)) p += 1;
        let q = 0;
        const rem = minLen - p;
        while (
          q < rem &&
          base.charCodeAt(base.length - 1 - q) === s.charCodeAt(s.length - 1 - q)
        ) {
          q += 1;
        }
        const midLen = s.length - p - q;
        if (p + q < s.length * 0.5 || s.length - midLen < STR_PATCH_MIN_SAVING) continue;
        if (midLen < bestMidLen) {
          bestMidLen = midLen;
          best = { base, p, q };
        }
      }
      if (best) {
        let baseIdx = poolIndex.get(best.base);
        if (baseIdx === undefined) {
          baseIdx = pool.length;
          poolIndex.set(best.base, baseIdx);
          pool.push(best.base);
        }
        patchBases.add(best.base);
        patchMap.set(s, [baseIdx, best.p, best.q, s.slice(best.p, s.length - best.q)]);
      }
    }
  }

  if (pool.length === 0 && patchMap.size === 0) return payload;

  const replace = (node) => {
    if (typeof node === 'string') {
      const idx = poolIndex.get(node);
      if (idx !== undefined) return { [STR_REF_KEY]: idx };
      const patch = patchMap.get(node);
      if (patch !== undefined) return { [STR_PATCH_KEY]: patch };
      return node;
    }
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const out = new Array(node.length);
      for (let i = 0; i < node.length; i += 1) {
        out[i] = replace(node[i]);
      }
      return out;
    }
    if (!isPlainObject(node)) return node;
    const out = {};
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      defineSafeProp(out, k, replace(node[k]));
    }
    return out;
  };

  const compacted = {};
  for (let i = 0; i < rootKeys.length; i += 1) {
    const k = rootKeys[i];
    if (k === 'scopeKey' || k === 'updatedAt') {
      defineSafeProp(compacted, k, payload[k]);
    } else {
      defineSafeProp(compacted, k, replace(payload[k]));
    }
  }
  compacted[STR_POOL_KEY] = pool;
  return compacted;
}

function expandScopePayload(data) {
  if (!isPlainObject(data)) return null;
  if (!hasOwn(data, STR_POOL_KEY)) return data;
  const pool = data[STR_POOL_KEY];
  if (!Array.isArray(pool)) return null;
  for (let i = 0; i < pool.length; i += 1) {
    if (typeof pool[i] !== 'string') return null;
  }

  const expand = (node) => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const out = new Array(node.length);
      for (let i = 0; i < node.length; i += 1) {
        const val = expand(node[i]);
        if (val === EXPAND_FAIL) return EXPAND_FAIL;
        out[i] = val;
      }
      return out;
    }
    if (!isPlainObject(node)) return node;
    const keys = Object.keys(node);
    if (keys.length === 1 && keys[0] === STR_REF_KEY) {
      const idx = node[STR_REF_KEY];
      if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length) {
        return EXPAND_FAIL;
      }
      return pool[idx];
    }
    if (keys.length === 1 && keys[0] === STR_PATCH_KEY) {
      const tuple = node[STR_PATCH_KEY];
      if (!Array.isArray(tuple) || tuple.length !== 4) {
        return EXPAND_FAIL;
      }
      const [idx, p, q, mid] = tuple;
      if (
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= pool.length ||
        !Number.isInteger(p) ||
        p < 0 ||
        !Number.isInteger(q) ||
        q < 0 ||
        typeof mid !== 'string' ||
        p + q > pool[idx].length
      ) {
        return EXPAND_FAIL;
      }
      const base = pool[idx];
      return base.slice(0, p) + mid + (q > 0 ? base.slice(base.length - q) : '');
    }
    const out = {};
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const val = expand(node[k]);
      if (val === EXPAND_FAIL) return EXPAND_FAIL;
      defineSafeProp(out, k, val);
    }
    return out;
  };

  const out = {};
  const rootKeys = Object.keys(data);
  for (let i = 0; i < rootKeys.length; i += 1) {
    const k = rootKeys[i];
    if (k === STR_POOL_KEY) continue;
    const val = expand(data[k]);
    if (val === EXPAND_FAIL) return null;
    defineSafeProp(out, k, val);
  }
  return out;
}

export function redactString(input) {
  if (typeof input !== 'string') return input;
  return input
    .replace(/\bsk-or-[A-Za-z0-9_-]{8,}\b/gi, 'sk-or-[REDACTED]')
    .replace(/\b(?:sk|ts)[-_](?:live|test|proj|key|v\d+)?[-_]?[A-Za-z0-9_-]{14,}\b/gi, 'sk-[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/(https?:\/\/)([^\s/@<>"]+:[^\s/@<>"]+)@/gi, '$1[REDACTED]@')
    .replace(
      /(https?:\/\/[^\s<>"'?#]+)\?([^\s<>"'#]+)/gi,
      '$1?[REDACTED]'
    );
}

export function redactObject(value, depth = 0) {
  if (depth > 8) return '[MaxDepth]';
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = v ? '[REDACTED]' : '';
    } else {
      out[k] = redactObject(v, depth + 1);
    }
  }
  return out;
}

export function maskApiKeyPreview(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  if (!s) return '미등록';
  if (s.length <= 12) return '••••••';
  return `${s.slice(0, 8)}…${s.slice(-4)}`;
}

export function createDefaultStats() {
  return {
    schemaVersion: 1,
    totalRequests: 0,
    fastPathSkips: 0,
    blueprintReuseHits: 0,
    jevCalls: 0,
    jevErrors: 0,
    jevInputTokens: 0,
    jevCostUsd: 0,
    jevTotalLatencyMs: 0,
    prefixKeptCount: 0,
    autoRebaseCount: 0,
    manualRebaseCount: 0,
    relocatedBlocksCount: 0,
    refDeduplicatedCount: 0,
    lastResolvedModel: '',
    serverUsageCount: 0,
    serverPromptTokens: 0,
    serverCachedTokens: 0,
    serverCacheWriteTokens: 0,
    lastServerHitPct: null,
    lastServerModel: null,
    lastServerPromptTokens: null,
    lastServerCachedTokens: null,
    lastServerCostUsd: null,
    lastServerEvidence: null,
    lastServerUnavailableReason: null,
    lastUpdatedAt: null,
  };
}

function safeJsonParse(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed);
  } catch {
    return fallback;
  }
}

function createMemoryDriver() {
  const map = new Map();
  return {
    async getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

export function createStorage(api) {
  const memLocal = createMemoryDriver();
  const memPlugin = createMemoryDriver();
  const memBeforeLastTurn = new Map();
  const memScopeFallback = new Map();
  const staleDiskCutoffByKey = new Map();
  const scopeDiagByKey = new Map();
  const skippedScopes = new Map();
  let lastSaveScopeKey = null;
  let localDriverPromise = null;
  let writeChain = Promise.resolve();
  let lastSavedAtMs = 0;
  let optedOut = false;
  const diag = {
    pluginWriteFailureCount: 0,
    lastSettingsWriteFailed: false,
    scopeSkipped: false,
    lastScopeReadOutcome: null,
    lastScopeSaveOutcome: null,
    lastSkippedSaveOutcome: null,
  };

  function syncScopeSkipped() {
    diag.scopeSkipped = skippedScopes.size > 0;
    if (skippedScopes.size === 0) {
      diag.lastSkippedSaveOutcome = null;
    } else {
      let latest = null;
      for (const reason of skippedScopes.values()) latest = reason;
      diag.lastSkippedSaveOutcome = latest;
    }
  }

  function setMemBeforeLastTurn(scopeKey, updatedAt, snapshot) {
    memBeforeLastTurn.delete(scopeKey);
    memBeforeLastTurn.set(scopeKey, {
      updatedAt,
      snapshot: deepCloneValue(snapshot),
    });
    while (memBeforeLastTurn.size > MAX_SCOPES) {
      const oldestKey = memBeforeLastTurn.keys().next().value;
      memBeforeLastTurn.delete(oldestKey);
    }
  }

  function setStaleDiskCutoff(scopeKey, iso) {
    if (!scopeKey || typeof iso !== 'string' || !iso) return;
    const prev = staleDiskCutoffByKey.get(scopeKey);
    const next = prev && prev > iso ? prev : iso;
    staleDiskCutoffByKey.delete(scopeKey);
    staleDiskCutoffByKey.set(scopeKey, next);
    while (staleDiskCutoffByKey.size > MAX_STALE_DISK_CUTOFFS) {
      staleDiskCutoffByKey.delete(staleDiskCutoffByKey.keys().next().value);
    }
  }

  function setMemScopeFallback(
    scopeKey,
    updatedAt,
    payload,
    diskCleanupFailed = false,
    precompacted = null
  ) {
    let compactObj;
    let bytes;
    if (precompacted && precompacted.payload !== undefined && Number.isFinite(precompacted.bytes)) {
      compactObj = precompacted.payload;
      bytes = precompacted.bytes;
    } else {
      compactObj = compactScopePayload(payload, { enablePatch: true });
      bytes = serializedBytes(compactObj);
    }
    if (bytes > MAX_MEM_FALLBACK_SCOPE_BYTES) {
      memScopeFallback.delete(scopeKey);
      return false;
    }
    memScopeFallback.delete(scopeKey);
    memScopeFallback.set(scopeKey, {
      updatedAt,
      payload: deepCloneValue(compactObj),
      diskCleanupFailed: Boolean(diskCleanupFailed),
      bytes,
    });
    let totalBytes = 0;
    for (const entry of memScopeFallback.values()) {
      totalBytes += entry.bytes || 0;
    }
    let evictedAny = false;
    while (
      memScopeFallback.size > MAX_MEM_FALLBACK_SCOPES ||
      (memScopeFallback.size > 1 && totalBytes > MAX_MEM_FALLBACK_TOTAL_BYTES)
    ) {
      const oldestKey = memScopeFallback.keys().next().value;
      const oldest = memScopeFallback.get(oldestKey);
      totalBytes -= oldest?.bytes || 0;
      memScopeFallback.delete(oldestKey);
      if (skippedScopes.delete(oldestKey)) evictedAny = true;
    }
    if (evictedAny) syncScopeSkipped();
    return true;
  }

  function readMemScopeFallback(scopeKey) {
    const fb = memScopeFallback.get(scopeKey);
    if (!fb) return null;
    memScopeFallback.delete(scopeKey);
    memScopeFallback.set(scopeKey, fb);
    const expanded = expandScopePayload(deepCloneValue(fb.payload));
    if (!expanded) {
      memScopeFallback.delete(scopeKey);
      if (skippedScopes.delete(scopeKey)) syncScopeSkipped();
      return null;
    }
    return { expanded, fb };
  }

  function recordScopeDiag(scopeKey, patch) {
    if (!scopeKey || !patch || typeof patch !== 'object') return;
    const prev = scopeDiagByKey.get(scopeKey);
    const next = { ...(prev || {}), ...patch };
    if (hasOwn(patch, 'save') && patch.save !== 'error') {
      delete next.stage;
      delete next.payloadVerified;
    }
    scopeDiagByKey.delete(scopeKey);
    scopeDiagByKey.set(scopeKey, next);
    while (scopeDiagByKey.size > MAX_SCOPES) {
      const oldestKey = scopeDiagByKey.keys().next().value;
      scopeDiagByKey.delete(oldestKey);
    }
    if (hasOwn(patch, 'read')) diag.lastScopeReadOutcome = patch.read;
    if (hasOwn(patch, 'save')) {
      diag.lastScopeSaveOutcome = patch.save;
      lastSaveScopeKey = scopeKey;
    }
  }

  function isQuotaError(err) {
    if (!err) return false;
    const name = typeof err === 'object' ? String(err.name || '') : '';
    const code = typeof err === 'object' ? err.code : undefined;
    const msg = typeof err === 'object' ? String(err.message || '') : String(err);
    return (
      name === 'QuotaExceededError' ||
      name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      code === 22 ||
      code === 1014 ||
      /quota/i.test(msg)
    );
  }

  function enqueue(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function getLocalDriver() {
    if (!localDriverPromise) {
      localDriverPromise = (async () => {
        if (api && typeof api.getLocalPluginStorage === 'function') {
          try {
            const drv = await api.getLocalPluginStorage();
            if (drv && typeof drv.getItem === 'function' && typeof drv.setItem === 'function') {
              return { driver: drv, structured: true, kind: 'localPluginStorage' };
            }
          } catch {
            // Fall through to safeLocalStorage
          }
        }
        if (
          api &&
          api.safeLocalStorage &&
          typeof api.safeLocalStorage.getItem === 'function' &&
          typeof api.safeLocalStorage.setItem === 'function'
        ) {
          return { driver: api.safeLocalStorage, structured: false, kind: 'safeLocalStorage' };
        }
        return { driver: memLocal, structured: true, kind: 'memory' };
      })();
    }
    return localDriverPromise;
  }

  function getPluginDriver() {
    if (
      api &&
      api.pluginStorage &&
      typeof api.pluginStorage.getItem === 'function' &&
      typeof api.pluginStorage.setItem === 'function'
    ) {
      return { driver: api.pluginStorage, structured: false, kind: 'pluginStorage' };
    }
    return { driver: memPlugin, structured: true, kind: 'memory' };
  }

  async function readLocalJson(key, fallback) {
    const { driver } = await getLocalDriver();
    const raw = await driver.getItem(key);
    return safeJsonParse(raw, fallback);
  }

  async function writeLocalJson(key, value) {
    const { driver, structured } = await getLocalDriver();
    return (await driver.setItem(key, structured ? value : JSON.stringify(value))) !== false;
  }

  async function removeLocalKey(key) {
    const { driver } = await getLocalDriver();
    if (typeof driver.removeItem !== 'function') return false;
    return (await driver.removeItem(key)) !== false;
  }

  async function readPluginJson(key, fallback) {
    const { driver } = getPluginDriver();
    const raw = await driver.getItem(key);
    return safeJsonParse(raw, fallback);
  }

  async function writePluginJson(key, value) {
    const { driver, structured } = getPluginDriver();
    const ok = (await driver.setItem(key, structured ? value : JSON.stringify(value))) !== false;
    if (!ok) diag.pluginWriteFailureCount += 1;
    return ok;
  }

  function scopeStorageKey(scopeKey) {
    return `${STORAGE_KEYS.localScopePrefix}${hashText(scopeKey)}`;
  }

  function wireScopeId(scopeKey) {
    return hashText(scopeKey);
  }

  async function deleteWireSnapshotInternal(scopeKey) {
    if (!scopeKey) return;
    try {
      const id = wireScopeId(scopeKey);
      const raw = await readLocalJson(STORAGE_KEYS.localWireSnapshots, {});
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      if (!Object.prototype.hasOwnProperty.call(raw, id)) return;
      const next = { ...raw };
      delete next[id];
      await writeLocalJson(STORAGE_KEYS.localWireSnapshots, next);
    } catch {
      // Best-effort device-local cache cleanup
    }
  }

  async function clearWireSnapshotsInternal() {
    await removeLocalKey(STORAGE_KEYS.localWireSnapshots).catch(() => {});
  }

  async function clearAuthStateInternal() {
    await removeLocalKey(STORAGE_KEYS.localAuthCooldown).catch(() => {});
  }

  return {
    getDiagnosticStatus() {
      return { ...diag };
    },

    getScopeDiagnostic(scopeKey) {
      return scopeKey && scopeDiagByKey.has(scopeKey)
        ? { ...scopeDiagByKey.get(scopeKey) }
        : {};
    },

    async getLocalStorageKind() {
      const info = await getLocalDriver();
      return info.kind;
    },

    // --- Provider API Keys (strictly device-local, never synced to pluginStorage) ---
    async getApiKey(provider = 'openrouter') {
      const storageKey =
        provider === 'typesafe'
          ? STORAGE_KEYS.localTypesafeApiKey
          : provider === 'custom'
            ? STORAGE_KEYS.localCustomApiKey
            : STORAGE_KEYS.localApiKey;
      const { driver } = await getLocalDriver();
      const raw = await driver.getItem(storageKey);
      if (typeof raw === 'string') return raw.trim();
      if (raw && typeof raw === 'object' && typeof raw.key === 'string') return raw.key.trim();
      return '';
    },

    async setApiKey(apiKey, provider = 'openrouter') {
      const storageKey =
        provider === 'typesafe'
          ? STORAGE_KEYS.localTypesafeApiKey
          : provider === 'custom'
            ? STORAGE_KEYS.localCustomApiKey
            : STORAGE_KEYS.localApiKey;
      const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
      return enqueue(async () => {
        if (!trimmed) {
          await removeLocalKey(storageKey);
          return '';
        }
        const { driver, structured } = await getLocalDriver();
        await driver.setItem(storageKey, structured ? { key: trimmed } : trimmed);
        return trimmed;
      });
    },

    // --- Settings (synced pluginStorage, guaranteed API-key-free) ---
    async getSettings() {
      const raw = await readPluginJson(STORAGE_KEYS.settings, null);
      const cfg = normalizeSettings(raw);
      return optedOut ? { ...cfg, debugLogging: false } : cfg;
    },

    async saveSettings(next) {
      const normalized = normalizeSettings(next);
      if (!normalized.debugLogging) optedOut = true;
      return enqueue(async () => {
        let ok = false;
        try {
          ok = await writePluginJson(STORAGE_KEYS.settings, normalized);
        } catch {
          diag.pluginWriteFailureCount += 1;
          ok = false;
        }
        diag.lastSettingsWriteFailed = !ok;
        if (ok) {
          optedOut = !normalized.debugLogging;
        }
        return normalized;
      });
    },

    // --- Per-chat Scope State (Baseline Snapshot + Append Ledger) in device-local LRU ---
    async getScopeState(scopeKey) {
      if (!scopeKey) return null;
      const preReadEntry = memBeforeLastTurn.get(scopeKey);
      const preReadFallback = memScopeFallback.get(scopeKey);
      const preReadSkipped = skippedScopes.get(scopeKey);
      let data;
      try {
        data = await readLocalJson(scopeStorageKey(scopeKey), null);
      } catch (err) {
        const hit = readMemScopeFallback(scopeKey);
        if (hit) {
          recordScopeDiag(scopeKey, { read: 'read_error_mem_fallback' });
          return hit.expanded;
        }
        recordScopeDiag(scopeKey, { read: 'read_error' });
        throw err;
      }
      if (data == null) {
        const hit = readMemScopeFallback(scopeKey);
        if (hit) {
          recordScopeDiag(scopeKey, { read: 'mem_fallback' });
          return hit.expanded;
        }
        recordScopeDiag(scopeKey, { read: 'missing' });
        return null;
      }
      if (typeof data !== 'object' || Array.isArray(data)) {
        recordScopeDiag(scopeKey, { read: 'invalid_type' });
        return null;
      }
      if (data.scopeKey !== scopeKey) {
        recordScopeDiag(scopeKey, { read: 'scope_mismatch' });
        return null;
      }
      const expanded = expandScopePayload(data);
      if (!expanded) {
        recordScopeDiag(scopeKey, { read: 'expand_failed' });
        return null;
      }
      const staleCutoff = staleDiskCutoffByKey.get(scopeKey);
      const curFallback = memScopeFallback.get(scopeKey);
      const diskTooOld =
        Boolean(staleCutoff && String(expanded.updatedAt || '') < staleCutoff) ||
        Boolean(
          curFallback &&
            curFallback.diskCleanupFailed &&
            String(expanded.updatedAt || '') < String(curFallback.updatedAt || '')
        );
      if (diskTooOld) {
        const hit = readMemScopeFallback(scopeKey);
        if (hit) {
          recordScopeDiag(scopeKey, { read: 'mem_fallback' });
          return hit.expanded;
        }
        recordScopeDiag(scopeKey, { read: 'stale_disk_ignored' });
        return null;
      }
      staleDiskCutoffByKey.delete(scopeKey);
      if (curFallback === preReadFallback) {
        memScopeFallback.delete(scopeKey);
      }
      if (
        preReadSkipped !== undefined &&
        skippedScopes.get(scopeKey) === preReadSkipped &&
        skippedScopes.delete(scopeKey)
      ) {
        syncScopeSkipped();
      }
      recordScopeDiag(scopeKey, { read: 'disk' });
      if (expanded.beforeLastTurn == null) {
        const entry = memBeforeLastTurn.get(scopeKey);
        if (entry) {
          if (entry.updatedAt === expanded.updatedAt) {
            return {
              ...expanded,
              beforeLastTurn: deepCloneValue(entry.snapshot),
            };
          }
          if (entry === preReadEntry) {
            memBeforeLastTurn.delete(scopeKey);
          }
        }
      }
      return expanded;
    },

    async saveScopeState(scopeKey, state) {
      if (!scopeKey || !state) return null;
      return enqueue(async () => {
        const nowMs = Math.max(Date.now(), lastSavedAtMs + 1);
        lastSavedAtMs = nowMs;
        const nowIso = new Date(nowMs).toISOString();
        const origBeforeLastTurn = state.beforeLastTurn != null ? state.beforeLastTurn : null;
        let strippedBeforeLastTurn = false;
        const origLogicalPayload = { ...state, scopeKey, updatedAt: nowIso };
        const logicalPayload = { ...origLogicalPayload };
        let diskSource = logicalPayload;
        let diskPayload = compactScopePayload(diskSource);
        const failStage = (err, stage, payloadVerified) => {
          recordScopeDiag(scopeKey, { save: 'error', stage, payloadVerified });
          if (err && typeof err === 'object') {
            try {
              err.saveStage = stage;
              err.payloadVerified = payloadVerified;
            } catch {
              // Non-extensible error object; scopeDiagByKey still holds the metadata.
            }
          }
          throw err;
        };
        let index;
        try {
          index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        } catch (idxReadErr) {
          failStage(idxReadErr, 'index_read', false);
        }
        const scopes =
          index && typeof index.scopes === 'object' && !Array.isArray(index.scopes)
            ? { ...index.scopes }
            : {};

        const targetKey = scopeStorageKey(scopeKey);
        const cleanupDiskBeforeFallback = async () => {
          let removed = false;
          try {
            removed = await removeLocalKey(targetKey);
          } catch {
            removed = false;
          }
          if (removed) {
            staleDiskCutoffByKey.delete(scopeKey);
            delete scopes[scopeKey];
            await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes }).catch(() => {});
          } else {
            setStaleDiskCutoff(scopeKey, nowIso);
          }
          return removed;
        };

        const handleOversizedScope = async (
          fullCompact,
          fullBytes,
          strippedCompact = null,
          strippedBytes = Infinity
        ) => {
          const removed = await cleanupDiskBeforeFallback();
          memBeforeLastTurn.delete(scopeKey);
          let chosen = null;
          if (fullCompact && fullBytes <= MAX_MEM_FALLBACK_SCOPE_BYTES) {
            chosen = { payload: fullCompact, bytes: fullBytes };
          } else if (strippedCompact && strippedBytes <= MAX_MEM_FALLBACK_SCOPE_BYTES) {
            chosen = { payload: strippedCompact, bytes: strippedBytes };
          }
          if (chosen && setMemScopeFallback(scopeKey, nowIso, null, !removed, chosen)) {
            skippedScopes.set(scopeKey, 'oversized_mem_fallback');
            syncScopeSkipped();
            recordScopeDiag(scopeKey, { save: 'oversized_mem_fallback' });
            return null;
          }
          skippedScopes.set(scopeKey, 'oversized_skip');
          syncScopeSkipped();
          recordScopeDiag(scopeKey, { save: 'oversized_skip' });
          memScopeFallback.delete(scopeKey);
          return null;
        };

        let diskBytes = serializedBytes(diskPayload);
        if (diskBytes > MAX_SCOPE_BYTES) {
          const fullCompact = compactScopePayload(origLogicalPayload, { enablePatch: true });
          const fullBytes = serializedBytes(fullCompact);
          diskPayload = fullCompact;
          diskBytes = fullBytes;
          let strippedCompact = null;
          let strippedBytes = Infinity;
          if (diskBytes > MAX_SCOPE_BYTES && origLogicalPayload.beforeLastTurn != null) {
            logicalPayload.beforeLastTurn = null;
            diskSource = logicalPayload;
            strippedBeforeLastTurn = true;
            strippedCompact = compactScopePayload(diskSource, { enablePatch: true });
            strippedBytes = serializedBytes(strippedCompact);
            diskPayload = strippedCompact;
            diskBytes = strippedBytes;
          }
          if (diskBytes > MAX_SCOPE_BYTES) {
            return handleOversizedScope(fullCompact, fullBytes, strippedCompact, strippedBytes);
          }
        }

        scopes[scopeKey] = {
          updatedAt: nowIso,
          turnCount: Array.isArray(logicalPayload.ledger?.turns) ? logicalPayload.ledger.turns.length : 0,
        };

        const failSkipWithFallback = async (reason) => {
          const removed = await cleanupDiskBeforeFallback();
          memBeforeLastTurn.delete(scopeKey);
          const fullCompact = compactScopePayload(origLogicalPayload, { enablePatch: true });
          const fullBytes = serializedBytes(fullCompact);
          let chosen = null;
          if (fullBytes <= MAX_MEM_FALLBACK_SCOPE_BYTES) {
            chosen = { payload: fullCompact, bytes: fullBytes };
          } else if (origLogicalPayload.beforeLastTurn != null) {
            const strippedCompact = compactScopePayload(
              { ...origLogicalPayload, beforeLastTurn: null },
              { enablePatch: true }
            );
            const strippedBytes = serializedBytes(strippedCompact);
            if (strippedBytes <= MAX_MEM_FALLBACK_SCOPE_BYTES) {
              chosen = { payload: strippedCompact, bytes: strippedBytes };
            }
          }
          if (!chosen || !setMemScopeFallback(scopeKey, nowIso, null, !removed, chosen)) {
            memScopeFallback.delete(scopeKey);
            skippedScopes.set(scopeKey, 'oversized_skip');
            syncScopeSkipped();
            recordScopeDiag(scopeKey, { save: 'oversized_skip' });
            return null;
          }
          skippedScopes.set(scopeKey, `${reason}_mem_fallback`);
          syncScopeSkipped();
          recordScopeDiag(scopeKey, { save: `${reason}_mem_fallback` });
          return null;
        };

        const tryPersistScope = async (diskObj) => {
          const wrote = await writeLocalJson(targetKey, diskObj);
          if (!wrote) return 'write_false';
          const { driver, kind } = await getLocalDriver();
          if (kind === 'memory') return 'ok';
          try {
            const rawBack = await driver.getItem(targetKey);
            const parsed = typeof rawBack === 'string' ? safeJsonParse(rawBack, null) : rawBack;
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              !isPlainObject(parsed) ||
              parsed.scopeKey !== scopeKey
            ) {
              return 'write_unverified';
            }
            if (typeof parsed.updatedAt === 'string' && parsed.updatedAt > nowIso) {
              return !hasOwn(parsed, STR_POOL_KEY) || Array.isArray(parsed[STR_POOL_KEY])
                ? 'superseded'
                : 'write_unverified';
            }
            if (parsed.updatedAt !== nowIso) return 'write_unverified';
            if (hasOwn(diskObj, STR_POOL_KEY)) {
              return hasOwn(parsed, STR_POOL_KEY) &&
                Array.isArray(parsed[STR_POOL_KEY]) &&
                parsed[STR_POOL_KEY].length === diskObj[STR_POOL_KEY].length
                ? 'ok'
                : 'write_unverified';
            }
            return !hasOwn(parsed, STR_POOL_KEY) || Array.isArray(parsed[STR_POOL_KEY])
              ? 'ok'
              : 'write_unverified';
          } catch {
            return 'write_unverified';
          }
        };

        const attemptWrite = async (diskObj) => {
          try {
            return await tryPersistScope(diskObj);
          } catch (err) {
            if (isQuotaError(err)) return 'quota';
            failStage(err, 'scope_write', false);
          }
        };

        let status = await attemptWrite(diskPayload);
        if (status !== 'ok' && status !== 'superseded' && diskSource.beforeLastTurn != null) {
          diskSource = { ...origLogicalPayload, beforeLastTurn: null };
          strippedBeforeLastTurn = true;
          diskPayload = compactScopePayload(diskSource);
          let retryBytes = serializedBytes(diskPayload);
          if (retryBytes > MAX_SCOPE_BYTES) {
            diskPayload = compactScopePayload(diskSource, { enablePatch: true });
            retryBytes = serializedBytes(diskPayload);
          }
          if (retryBytes > MAX_SCOPE_BYTES) {
            const fullCompact = compactScopePayload(origLogicalPayload, { enablePatch: true });
            const fullBytes = serializedBytes(fullCompact);
            return handleOversizedScope(fullCompact, fullBytes, diskPayload, retryBytes);
          }
          status = await attemptWrite(diskPayload);
        }
        if (status === 'quota') {
          const oldestOthers = Object.entries(scopes)
            .filter(([k]) => k !== scopeKey)
            .sort((a, b) => String(a[1]?.updatedAt || '').localeCompare(String(b[1]?.updatedAt || '')))
            .map(([k]) => k);
          for (const oldKey of oldestOthers) {
            delete scopes[oldKey];
            memBeforeLastTurn.delete(oldKey);
            memScopeFallback.delete(oldKey);
            skippedScopes.delete(oldKey);
            await removeLocalKey(scopeStorageKey(oldKey)).catch(() => {});
            status = await attemptWrite(diskPayload);
            if (status !== 'quota') break;
          }
        }
        if (status === 'superseded') {
          memScopeFallback.delete(scopeKey);
          staleDiskCutoffByKey.delete(scopeKey);
          memBeforeLastTurn.delete(scopeKey);
          skippedScopes.delete(scopeKey);
          syncScopeSkipped();
          recordScopeDiag(scopeKey, { save: 'superseded' });
          return null;
        }
        if (status !== 'ok') return failSkipWithFallback(status);

        memScopeFallback.delete(scopeKey);
        staleDiskCutoffByKey.delete(scopeKey);
        if (strippedBeforeLastTurn && origBeforeLastTurn != null) {
          setMemBeforeLastTurn(scopeKey, nowIso, origBeforeLastTurn);
        } else {
          memBeforeLastTurn.delete(scopeKey);
        }
        // Enforce LRU cap (MAX_SCOPES) only after the new scope write succeeds.
        const sortedKeys = Object.entries(scopes)
          .sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')))
          .map(([k]) => k);
        const evicted = sortedKeys.slice(MAX_SCOPES);
        for (const oldKey of evicted) {
          delete scopes[oldKey];
          memBeforeLastTurn.delete(oldKey);
          memScopeFallback.delete(oldKey);
          skippedScopes.delete(oldKey);
          try {
            await removeLocalKey(scopeStorageKey(oldKey));
          } catch (evictErr) {
            failStage(evictErr, 'evict_remove', true);
          }
        }
        try {
          const idxWrote = await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes });
          if (!idxWrote) return failSkipWithFallback('write_false');
        } catch (idxErr) {
          if (isQuotaError(idxErr)) return failSkipWithFallback('quota');
          failStage(idxErr, 'index_write', true);
        }
        skippedScopes.delete(scopeKey);
        syncScopeSkipped();
        recordScopeDiag(scopeKey, { save: strippedBeforeLastTurn ? 'disk_stripped' : 'disk' });
        return diskSource;
      });
    },

    async deleteScopeState(scopeKey) {
      if (!scopeKey) return;
      return enqueue(async () => {
        const targetKey = scopeStorageKey(scopeKey);
        const removed = await removeLocalKey(targetKey);
        if (!removed && (await readLocalJson(targetKey, null)) != null) {
          throw new Error('scope_delete_failed');
        }
        memBeforeLastTurn.delete(scopeKey);
        memScopeFallback.delete(scopeKey);
        staleDiskCutoffByKey.delete(scopeKey);
        scopeDiagByKey.delete(scopeKey);
        skippedScopes.delete(scopeKey);
        syncScopeSkipped();
        if (lastSaveScopeKey === scopeKey) {
          diag.lastScopeSaveOutcome = null;
          lastSaveScopeKey = null;
        }
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        if (index && index.scopes && Object.prototype.hasOwnProperty.call(index.scopes, scopeKey)) {
          delete index.scopes[scopeKey];
          await writeLocalJson(STORAGE_KEYS.localScopeIndex, index);
        }
        await deleteWireSnapshotInternal(scopeKey);
      });
    },

    async clearAllScopes() {
      return enqueue(async () => {
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        const scopesObj =
          index && typeof index.scopes === 'object' && !Array.isArray(index.scopes)
            ? index.scopes
            : {};
        const keys = Object.keys(scopesObj);
        const remainingScopes = {};
        const failedKeys = new Set();
        let firstErr = null;
        for (const k of keys) {
          const targetKey = scopeStorageKey(k);
          let removed = false;
          try {
            removed = await removeLocalKey(targetKey);
          } catch (err) {
            firstErr ??= err;
            removed = false;
          }
          if (!removed) {
            let stillPresent = true;
            try {
              stillPresent = (await readLocalJson(targetKey, null)) != null;
            } catch {
              stillPresent = true;
            }
            if (stillPresent) {
              remainingScopes[k] = scopesObj[k];
              failedKeys.add(k);
              continue;
            }
          }
          memBeforeLastTurn.delete(k);
          memScopeFallback.delete(k);
          staleDiskCutoffByKey.delete(k);
          scopeDiagByKey.delete(k);
          skippedScopes.delete(k);
        }
        for (const map of [
          memBeforeLastTurn,
          memScopeFallback,
          staleDiskCutoffByKey,
          scopeDiagByKey,
          skippedScopes,
        ]) {
          for (const k of [...map.keys()]) {
            if (!failedKeys.has(k)) map.delete(k);
          }
        }
        if (failedKeys.size > 0) {
          await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: remainingScopes }).catch(() => {});
          syncScopeSkipped();
          if (lastSaveScopeKey && !failedKeys.has(lastSaveScopeKey)) {
            diag.lastScopeSaveOutcome = null;
            lastSaveScopeKey = null;
          }
          throw firstErr || new Error('scope_clear_failed');
        }
        await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        diag.scopeSkipped = false;
        diag.lastScopeReadOutcome = null;
        diag.lastScopeSaveOutcome = null;
        diag.lastSkippedSaveOutcome = null;
        lastSaveScopeKey = null;
        await clearWireSnapshotsInternal();
        await clearAuthStateInternal();
      });
    },

    // --- Jev usage.cost & cache statistics ---
    async getStats() {
      const raw = await readPluginJson(STORAGE_KEYS.stats, null);
      return { ...createDefaultStats(), ...(raw && typeof raw === 'object' ? raw : {}) };
    },

    async updateStats(mutator) {
      return enqueue(async () => {
        const current = await this.getStats();
        const next = { ...current };
        mutator(next);
        next.lastUpdatedAt = new Date().toISOString();
        await writePluginJson(STORAGE_KEYS.stats, next);
        return next;
      });
    },

    async resetStats() {
      return enqueue(async () => {
        const fresh = createDefaultStats();
        await writePluginJson(STORAGE_KEYS.stats, fresh);
        return fresh;
      });
    },

    // --- Masked diagnostic logs (ring buffer, max 80 entries) ---
    async getLogs() {
      const raw = await readPluginJson(STORAGE_KEYS.logs, []);
      return Array.isArray(raw) ? raw : [];
    },

    async appendLog(severity, event, details = null) {
      return enqueue(async () => {
        if (optedOut || !(await this.getSettings()).debugLogging || optedOut) {
          return null;
        }
        const logs = await this.getLogs();
        const entry = {
          time: new Date().toISOString(),
          severity: String(severity || 'info'),
          event: String(event || 'unknown'),
          details: details != null ? redactObject(details) : null,
        };
        const updated = [entry, ...logs].slice(0, MAX_LOG_ENTRIES);
        if (optedOut) return null;
        return (await writePluginJson(STORAGE_KEYS.logs, updated)) ? entry : null;
      });
    },

    async clearLogs() {
      return enqueue(async () => {
        await writePluginJson(STORAGE_KEYS.logs, []);
      });
    },

    // --- Device-local response badge cache (hashes + numbers only, max 30 entries) ---
    async getResponseBadges() {
      const raw = await readLocalJson(STORAGE_KEYS.localBadges, []);
      return Array.isArray(raw) ? raw : [];
    },

    async saveResponseBadges(list) {
      return enqueue(async () => {
        const trimmed = Array.isArray(list) ? list.slice(0, 30) : [];
        await writeLocalJson(STORAGE_KEYS.localBadges, trimmed);
        return trimmed;
      });
    },

    // --- Device-local compact zero-PII wire snapshots (max 16 scopes) ---
    async getWireSnapshot(scopeKey) {
      if (!scopeKey) return null;
      try {
        const raw = await readLocalJson(STORAGE_KEYS.localWireSnapshots, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const id = wireScopeId(scopeKey);
        const entry = Object.prototype.hasOwnProperty.call(raw, id) ? raw[id] : null;
        if (
          entry &&
          typeof entry === 'object' &&
          typeof entry.throughUpdatedAt === 'string' &&
          Array.isArray(entry.snap)
        ) {
          return entry;
        }
        return null;
      } catch {
        return null;
      }
    },

    async saveWireSnapshot(scopeKey, entry) {
      if (
        !scopeKey ||
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.throughUpdatedAt !== 'string' ||
        !Array.isArray(entry.snap)
      ) {
        return false;
      }
      return enqueue(async () => {
        const compactSnap = entry.snap.map((s) => ({
          role: String(s?.role || 'user'),
          fp: String(s?.fp || ''),
          pin: typeof s?.pin === 'string' ? s.pin : '',
          tok: Number.isFinite(s?.tok) ? s.tok : 0,
          len: Number.isFinite(s?.len) ? s.len : typeof s?.text === 'string' ? s.text.length : 0,
        }));
        const rec = {
          throughUpdatedAt: entry.throughUpdatedAt,
          savedAt: Number.isFinite(entry.savedAt) ? entry.savedAt : Date.now(),
          snap: compactSnap,
          ...(Number.isInteger(entry.emittedDiffSeg) && entry.emittedDiffSeg > 0
            ? { emittedDiffSeg: entry.emittedDiffSeg }
            : {}),
          ...(entry.bridgedZero ? { bridgedZero: true } : {}),
        };
        if (utf8ByteLength(JSON.stringify(rec)) > MAX_WIRE_SNAPSHOT_ENTRY_BYTES) {
          await deleteWireSnapshotInternal(scopeKey);
          return false;
        }
        try {
          const id = wireScopeId(scopeKey);
          const raw = await readLocalJson(STORAGE_KEYS.localWireSnapshots, {});
          const next =
            raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
          delete next[id];
          next[id] = rec;
          while (Object.keys(next).length > MAX_WIRE_SNAPSHOTS) {
            delete next[Object.keys(next)[0]];
          }
          await writeLocalJson(STORAGE_KEYS.localWireSnapshots, next);
          return true;
        } catch {
          return false;
        }
      });
    },

    async deleteWireSnapshot(scopeKey) {
      if (!scopeKey) return;
      return enqueue(() => deleteWireSnapshotInternal(scopeKey));
    },

    async clearWireSnapshots() {
      return enqueue(() => clearWireSnapshotsInternal());
    },

    // --- Device-local credential-scoped auth cooldown / verification state (zero-PII hashes, max 8) ---
    async getAuthState() {
      try {
        const raw = await readLocalJson(STORAGE_KEYS.localAuthCooldown, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      } catch {
        return {};
      }
    },

    async setAuthEntry(credHash, entry) {
      if (!credHash || typeof credHash !== 'string' || !entry || typeof entry !== 'object') {
        return false;
      }
      return enqueue(async () => {
        try {
          const raw = await readLocalJson(STORAGE_KEYS.localAuthCooldown, {});
          const next =
            raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
          next[credHash] = entry;
          const entries = Object.entries(next);
          if (entries.length > 8) {
            entries.sort((a, b) => Number(b[1]?.at || 0) - Number(a[1]?.at || 0));
            const trimmed = Object.fromEntries(entries.slice(0, 8));
            await writeLocalJson(STORAGE_KEYS.localAuthCooldown, trimmed);
          } else {
            await writeLocalJson(STORAGE_KEYS.localAuthCooldown, next);
          }
          return true;
        } catch {
          return false;
        }
      });
    },

    async clearAuthState() {
      return enqueue(() => clearAuthStateInternal());
    },
  };
}
