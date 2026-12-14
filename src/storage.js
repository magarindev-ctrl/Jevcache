import {
  STORAGE_KEYS,
  MAX_SCOPES,
  MAX_LOG_ENTRIES,
  normalizeSettings,
  hashText,
} from './config.js';

const SENSITIVE_KEY_RE =
  /^(authorization|api[-_]?key|x[-_]?api[-_]?key|openrouter[-_]?api[-_]?key|typesafe[-_]?api[-_]?key|custom[-_]?api[-_]?key|ollama[-_]?api[-_]?key|token|secret|password|private[-_]?key|cookie)$/i;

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

/** @returns {JevcacheStats} */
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
    jevExactCostUsd: 0,
    jevEstimatedCostUsd: 0,
    jevTotalLatencyMs: 0,
    prefixKeptCount: 0,
    autoRebaseCount: 0,
    manualRebaseCount: 0,
    relocatedBlocksCount: 0,
    refDeduplicatedCount: 0,
    lastResolvedModel: '',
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

/**
 * @param {RisuaiApi | null | undefined} api
 * @returns {JevcacheStorage}
 */
export function createStorage(api) {
  const memLocal = createMemoryDriver();
  const memPlugin = createMemoryDriver();
  let localDriverPromise = null;
  /** @type {Promise<void>} */
  let writeChain = Promise.resolve();
  const scopeGenerations = new Map();
  let globalGeneration = 0;
  let liveDebugLogging = null;

  function getScopeGeneration(scopeKey) {
    return {
      global: globalGeneration,
      scope: scopeKey ? scopeGenerations.get(scopeKey) || 0 : 0,
    };
  }

  function captureGenerationSnapshot() {
    return {
      global: globalGeneration,
      scopes: new Map(scopeGenerations),
    };
  }

  function resolveGenerationFromSnapshot(snapshot, scopeKey) {
    if (!snapshot) return getScopeGeneration(scopeKey);
    return {
      global: snapshot.global,
      scope: scopeKey ? snapshot.scopes.get(scopeKey) || 0 : 0,
    };
  }

  function bumpScopeGeneration(scopeKey) {
    if (!scopeKey) return getScopeGeneration('');
    scopeGenerations.set(scopeKey, (scopeGenerations.get(scopeKey) || 0) + 1);
    return getScopeGeneration(scopeKey);
  }

  function bumpGlobalGeneration() {
    globalGeneration += 1;
    return { global: globalGeneration, scope: 0 };
  }

  function isGenerationStale(scopeKey, expectedGen) {
    if (!expectedGen || typeof expectedGen !== 'object') return false;
    if (expectedGen.global !== globalGeneration) return true;
    if (scopeKey && expectedGen.scope !== (scopeGenerations.get(scopeKey) || 0)) return true;
    return false;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function enqueue(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.then(() => {}, () => {});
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
    await driver.setItem(key, structured ? value : JSON.stringify(value));
  }

  async function removeLocalKey(key) {
    const { driver } = await getLocalDriver();
    if (typeof driver.removeItem === 'function') {
      await driver.removeItem(key);
    }
  }

  async function readPluginJson(key, fallback) {
    const { driver } = getPluginDriver();
    const raw = await driver.getItem(key);
    return safeJsonParse(raw, fallback);
  }

  async function writePluginJson(key, value) {
    const { driver, structured } = getPluginDriver();
    await driver.setItem(key, structured ? value : JSON.stringify(value));
  }

  function scopeStorageKey(scopeKey) {
    return `${STORAGE_KEYS.localScopePrefix}${hashText(scopeKey)}`;
  }

  return {
    getScopeGeneration,
    captureGenerationSnapshot,
    resolveGenerationFromSnapshot,
    bumpScopeGeneration,
    bumpGlobalGeneration,
    isGenerationStale,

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
      return normalizeSettings(raw);
    },

    async saveSettings(next) {
      const normalized = normalizeSettings(next);
      // Update live logging flag synchronously so queued or in-flight log writes immediately
      // honor debugLogging=false even before the serialized write finishes (M8-R2).
      liveDebugLogging = normalized.debugLogging;
      return enqueue(async () => {
        await writePluginJson(STORAGE_KEYS.settings, normalized);
        return normalized;
      });
    },

    // --- Per-chat Scope State (Baseline Snapshot + Append Ledger) in device-local LRU ---
    async getScopeState(scopeKey) {
      if (!scopeKey) return null;
      // Wait for any pending serialized write/delete/clearAllScopes barrier before reading so a
      // request arriving during a slow removeItem() can never read and resurrect old state (H6-R2).
      await writeChain;
      const data = await readLocalJson(scopeStorageKey(scopeKey), null);
      if (!data || typeof data !== 'object' || data.scopeKey !== scopeKey) return null;
      return data;
    },

    async saveScopeState(scopeKey, state, expectedGen = null) {
      if (!scopeKey || !state) return null;
      return enqueue(async () => {
        // Re-check generation INSIDE the serialized write closure so an in-flight request
        // superseded by manual reset or clearAllScopes can NEVER resurrect deleted state (H6).
        if (isGenerationStale(scopeKey, expectedGen)) {
          return null;
        }
        const nowIso = new Date().toISOString();
        const payload = { ...state, scopeKey, updatedAt: nowIso };
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        const scopes =
          index && typeof index.scopes === 'object' && !Array.isArray(index.scopes)
            ? { ...index.scopes }
            : {};

        scopes[scopeKey] = {
          updatedAt: nowIso,
          turnCount: Array.isArray(payload.ledger?.turns) ? payload.ledger.turns.length : 0,
        };

        // Enforce LRU cap (MAX_SCOPES)
        const sortedKeys = Object.entries(scopes)
          .sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')))
          .map(([k]) => k);
        const evicted = sortedKeys.slice(MAX_SCOPES);
        for (const oldKey of evicted) {
          delete scopes[oldKey];
          await removeLocalKey(scopeStorageKey(oldKey));
        }

        await writeLocalJson(scopeStorageKey(scopeKey), payload);
        await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes });
        return payload;
      });
    },

    async deleteScopeState(scopeKey) {
      if (!scopeKey) return;
      bumpScopeGeneration(scopeKey);
      return enqueue(async () => {
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        if (index && index.scopes && Object.prototype.hasOwnProperty.call(index.scopes, scopeKey)) {
          delete index.scopes[scopeKey];
          await writeLocalJson(STORAGE_KEYS.localScopeIndex, index);
        }
        await removeLocalKey(scopeStorageKey(scopeKey));
      });
    },

    async clearAllScopes() {
      bumpGlobalGeneration();
      return enqueue(async () => {
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        const keys = index && index.scopes ? Object.keys(index.scopes) : [];
        for (const k of keys) {
          await removeLocalKey(scopeStorageKey(k));
        }
        await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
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
      if (liveDebugLogging === false) {
        return null;
      }
      return enqueue(async () => {
        // Re-check live logging consent inside the serialized write queue so pending requests or
        // connection tests can never recreate logs after debugLogging is disabled & cleared (M8-R2).
        if (liveDebugLogging === false) {
          return null;
        }
        const currentSettings = normalizeSettings(await readPluginJson(STORAGE_KEYS.settings, null));
        if (!currentSettings.debugLogging) {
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
        await writePluginJson(STORAGE_KEYS.logs, updated);
        return entry;
      });
    },

    async clearLogs() {
      return enqueue(async () => {
        await writePluginJson(STORAGE_KEYS.logs, []);
      });
    },
  };
}
