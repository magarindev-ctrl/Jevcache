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
  const diagnosticStatus = {
    pluginWriteFailureCount: 0,
    lastPluginWriteFailedKey: null,
    lastPluginWriteFailedAt: null,
    localWriteFailureCount: 0,
    lastLocalWriteFailedKey: null,
    lastLocalWriteFailedAt: null,
    lastSettingsWriteFailed: false,
    lastApiKeyWriteFailed: false,
    lastScopeWriteFailed: false,
    lastScopeDeleteFailed: false,
    lastStatsWriteFailed: false,
    lastLogsWriteFailed: false,
  };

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

  function recordLocalWriteFailure(key) {
    diagnosticStatus.localWriteFailureCount += 1;
    diagnosticStatus.lastLocalWriteFailedKey = String(key || '');
    diagnosticStatus.lastLocalWriteFailedAt = new Date().toISOString();
  }

  function recordPluginWriteFailure(key) {
    diagnosticStatus.pluginWriteFailureCount += 1;
    diagnosticStatus.lastPluginWriteFailedKey = String(key || '');
    diagnosticStatus.lastPluginWriteFailedAt = new Date().toISOString();
  }

  async function writeLocalJson(key, value) {
    const { driver, structured } = await getLocalDriver();
    try {
      const res = await driver.setItem(key, structured ? value : JSON.stringify(value));
      if (res === false) {
        recordLocalWriteFailure(key);
        return false;
      }
      return true;
    } catch (err) {
      recordLocalWriteFailure(key);
      throw err;
    }
  }

  async function removeLocalKey(key) {
    const { driver } = await getLocalDriver();
    if (typeof driver.removeItem === 'function') {
      try {
        const res = await driver.removeItem(key);
        if (res === false) {
          recordLocalWriteFailure(key);
          return false;
        }
        return true;
      } catch (err) {
        recordLocalWriteFailure(key);
        throw err;
      }
    }
    return true;
  }

  async function readPluginJson(key, fallback) {
    const { driver } = getPluginDriver();
    const raw = await driver.getItem(key);
    return safeJsonParse(raw, fallback);
  }

  async function writePluginJson(key, value) {
    const { driver, structured } = getPluginDriver();
    try {
      const res = await driver.setItem(key, structured ? value : JSON.stringify(value));
      if (res === false) {
        recordPluginWriteFailure(key);
        return false;
      }
      return true;
    } catch (err) {
      recordPluginWriteFailure(key);
      throw err;
    }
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

    getDiagnosticStatus() {
      return { ...diagnosticStatus };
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
          try {
            const ok = await removeLocalKey(storageKey);
            diagnosticStatus.lastApiKeyWriteFailed = !ok;
            return '';
          } catch (err) {
            diagnosticStatus.lastApiKeyWriteFailed = true;
            throw err;
          }
        }
        const { driver, structured } = await getLocalDriver();
        try {
          const res = await driver.setItem(storageKey, structured ? { key: trimmed } : trimmed);
          if (res === false) {
            recordLocalWriteFailure(storageKey);
            diagnosticStatus.lastApiKeyWriteFailed = true;
            return '';
          }
          diagnosticStatus.lastApiKeyWriteFailed = false;
          return trimmed;
        } catch (err) {
          recordLocalWriteFailure(storageKey);
          diagnosticStatus.lastApiKeyWriteFailed = true;
          throw err;
        }
      });
    },

    // --- Settings (synced pluginStorage, guaranteed API-key-free) ---
    async getSettings() {
      const raw = await readPluginJson(STORAGE_KEYS.settings, null);
      const normalized = normalizeSettings(raw);
      // Preserve in-memory logging opt-out if settings persistence previously failed (ST-1).
      if (liveDebugLogging === false && diagnosticStatus.lastSettingsWriteFailed) {
        return { ...normalized, debugLogging: false };
      }
      return normalized;
    },

    async saveSettings(next) {
      const normalized = normalizeSettings(next);
      // Update live logging flag synchronously so queued or in-flight log writes immediately
      // honor debugLogging=false even before the serialized write finishes (M8-R2).
      liveDebugLogging = normalized.debugLogging;
      return enqueue(async () => {
        try {
          const ok = await writePluginJson(STORAGE_KEYS.settings, normalized);
          diagnosticStatus.lastSettingsWriteFailed = !ok;
          return normalized;
        } catch (err) {
          diagnosticStatus.lastSettingsWriteFailed = true;
          throw err;
        }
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

        // Compute LRU eviction list BEFORE committing, but defer irreversible payload removal
        // until BOTH replacement payload and index writes succeed (R2-ST-2).
        const sortedKeys = Object.entries(scopes)
          .sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')))
          .map(([k]) => k);
        const evicted = sortedKeys.slice(MAX_SCOPES);
        const evictedMeta = new Map();
        for (const oldKey of evicted) {
          evictedMeta.set(oldKey, scopes[oldKey]);
          delete scopes[oldKey];
        }

        const existedInIndex = Boolean(
          index &&
            typeof index.scopes === 'object' &&
            !Array.isArray(index.scopes) &&
            Object.prototype.hasOwnProperty.call(index.scopes, scopeKey)
        );
        const payloadKey = scopeStorageKey(scopeKey);
        const prevPayload = existedInIndex ? await readLocalJson(payloadKey, null) : null;
        let payloadOk = false;
        try {
          payloadOk = await writeLocalJson(payloadKey, payload);
        } catch (err) {
          diagnosticStatus.lastScopeWriteFailed = true;
          throw err;
        }
        if (!payloadOk) {
          diagnosticStatus.lastScopeWriteFailed = true;
          return null;
        }
        let indexOk = false;
        try {
          indexOk = await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes });
        } catch (err) {
          diagnosticStatus.lastScopeWriteFailed = true;
          try {
            if (!existedInIndex) {
              await removeLocalKey(payloadKey);
            } else if (prevPayload) {
              await writeLocalJson(payloadKey, prevPayload);
            }
          } catch {
            // Best-effort rollback on index write error (ST-1)
          }
          throw err;
        }
        if (!indexOk) {
          diagnosticStatus.lastScopeWriteFailed = true;
          try {
            if (!existedInIndex) {
              await removeLocalKey(payloadKey);
            } else if (prevPayload) {
              await writeLocalJson(payloadKey, prevPayload);
            }
          } catch {
            // Best-effort rollback of unindexed scope payload (ST-1)
          }
          return null;
        }

        // Now that the new scope payload AND updated index are durably committed, evict LRU
        // overflow payloads. Keep any entry that failed to delete tracked in the index so it never
        // becomes an undiscoverable orphan (R2-ST-1, R2-ST-2).
        const failedEvictions = [];
        for (const oldKey of evicted) {
          try {
            const removed = await removeLocalKey(scopeStorageKey(oldKey));
            if (!removed) failedEvictions.push(oldKey);
          } catch {
            failedEvictions.push(oldKey);
          }
        }
        if (failedEvictions.length > 0) {
          for (const fk of failedEvictions) {
            scopes[fk] = evictedMeta.get(fk);
          }
          try {
            await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes });
          } catch {
            // Best-effort index restoration for undeleted evicted keys
          }
        }
        diagnosticStatus.lastScopeWriteFailed = false;
        return payload;
      });
    },

    async deleteScopeState(scopeKey) {
      if (!scopeKey) return true;
      bumpScopeGeneration(scopeKey);
      return enqueue(async () => {
        // Delete payload FIRST; retain entry in index if payload deletion fails so subsequent
        // `clearAllScopes()` can still discover and purge it (R2-ST-1).
        let removedOk = false;
        try {
          removedOk = await removeLocalKey(scopeStorageKey(scopeKey));
        } catch (err) {
          diagnosticStatus.lastScopeDeleteFailed = true;
          throw err;
        }
        if (!removedOk) {
          diagnosticStatus.lastScopeDeleteFailed = true;
          return false;
        }
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        if (index && index.scopes && Object.prototype.hasOwnProperty.call(index.scopes, scopeKey)) {
          delete index.scopes[scopeKey];
          try {
            const idxOk = await writeLocalJson(STORAGE_KEYS.localScopeIndex, index);
            if (!idxOk) {
              diagnosticStatus.lastScopeDeleteFailed = true;
              return false;
            }
          } catch (err) {
            diagnosticStatus.lastScopeDeleteFailed = true;
            throw err;
          }
        }
        diagnosticStatus.lastScopeDeleteFailed = false;
        return true;
      });
    },

    async clearAllScopes() {
      bumpGlobalGeneration();
      return enqueue(async () => {
        const index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        const origScopes =
          index && typeof index.scopes === 'object' && !Array.isArray(index.scopes)
            ? index.scopes
            : {};
        const keys = Object.keys(origScopes);
        const remainingScopes = {};
        let anyDeleteFailed = false;
        for (const k of keys) {
          let removedOk = false;
          try {
            removedOk = await removeLocalKey(scopeStorageKey(k));
          } catch {
            removedOk = false;
          }
          if (!removedOk) {
            anyDeleteFailed = true;
            remainingScopes[k] = origScopes[k];
          }
        }
        let idxOk = false;
        try {
          idxOk = await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: remainingScopes });
        } catch (err) {
          diagnosticStatus.lastScopeDeleteFailed = true;
          throw err;
        }
        const ok = !anyDeleteFailed && idxOk;
        diagnosticStatus.lastScopeDeleteFailed = !ok;
        return ok;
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
        try {
          const ok = await writePluginJson(STORAGE_KEYS.stats, next);
          diagnosticStatus.lastStatsWriteFailed = !ok;
        } catch (err) {
          diagnosticStatus.lastStatsWriteFailed = true;
          throw err;
        }
        return next;
      });
    },

    async resetStats() {
      return enqueue(async () => {
        const fresh = createDefaultStats();
        try {
          const ok = await writePluginJson(STORAGE_KEYS.stats, fresh);
          diagnosticStatus.lastStatsWriteFailed = !ok;
        } catch (err) {
          diagnosticStatus.lastStatsWriteFailed = true;
          throw err;
        }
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
        // Re-check live consent immediately before committing after async reads (LOG-1).
        if (liveDebugLogging === false) {
          return null;
        }
        const entry = {
          time: new Date().toISOString(),
          severity: String(severity || 'info'),
          event: String(event || 'unknown'),
          details: details != null ? redactObject(details) : null,
        };
        const updated = [entry, ...logs].slice(0, MAX_LOG_ENTRIES);
        const ok = await writePluginJson(STORAGE_KEYS.logs, updated);
        return ok ? entry : null;
      });
    },

    async clearLogs() {
      return enqueue(async () => {
        try {
          const ok = await writePluginJson(STORAGE_KEYS.logs, []);
          diagnosticStatus.lastLogsWriteFailed = !ok;
          return ok;
        } catch (err) {
          diagnosticStatus.lastLogsWriteFailed = true;
          throw err;
        }
      });
    },
  };
}
