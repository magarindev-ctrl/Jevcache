//@name jevcache
//@display-name Jevcache v0.4.0
//@api 3.0
//@version 0.4.0
//@link https://github.com/magarindev-ctrl/Jevcache GitHub
//@update-url https://raw.githubusercontent.com/magarindev-ctrl/Jevcache/main/dist/jevcache.js

(() => {
  'use strict';

  // ===== src/config.js =====
const VERSION = '0.4.0';
const PLUGIN_NAME = 'jevcache';
const DISPLAY_NAME = 'Jevcache';
const API_PROVIDERS = Object.freeze(['openrouter', 'typesafe', 'custom']);
const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
const TYPESAFE_SYSTEMONE_URL = 'https://api.typesafe.ai/v1/systemone';
const DEFAULT_OPENROUTER_MODEL = '~typesafe/jev-latest';
const DEFAULT_TYPESAFE_MODEL = 'jev-latest';
const DEFAULT_JEV_MODEL = DEFAULT_OPENROUTER_MODEL;
const LEDGER_VERSION = 1;
const CUSTOM_PROVIDER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'ollama_local_clef_flash',
    label: 'Ollama 로컬 (clef-flash)',
    url: 'http://localhost:11434/v1/systemone',
    model: 'clef-flash',
    requiresKey: false,
  }),
  Object.freeze({
    id: 'ollama_local_clef',
    label: 'Ollama 로컬 (clef)',
    url: 'http://localhost:11434/v1/systemone',
    model: 'clef',
    requiresKey: false,
  }),
  Object.freeze({
    id: 'ollama_cloud_clef',
    label: 'Ollama 클라우드 (clef)',
    url: 'https://ollama.com/v1/systemone',
    model: 'clef',
    requiresKey: true,
  }),
]);
const STORAGE_KEYS = Object.freeze({
  // Synced plugin storage (never stores API keys or heavy snapshots)
  settings: 'jevcache:settings',
  stats: 'jevcache:stats',
  logs: 'jevcache:logs',
  // Device-local storage (API keys & per-chat snapshots/ledgers)
  localApiKey: 'jevcache:local:openrouter-api-key',
  localTypesafeApiKey: 'jevcache:local:typesafe-api-key',
  localCustomApiKey: 'jevcache:local:custom-api-key',
  localScopeIndex: 'jevcache:local:scope-index',
  localScopePrefix: 'jevcache:local:scope:',
});
const MAX_SCOPES = 30;
const MAX_LOG_ENTRIES = 80;
const RECENT_REQUEST_TTL_MS = 30_000;
const INSERT_POSITIONS = Object.freeze([
  'before_last_user',
  'after_last_user',
  'append_last_user',
]);
const PRECHAT_PROMOTION_MODES = Object.freeze([
  'smart',
  'all_prechat',
  'off',
]);
const DELTA_TAGS = Object.freeze({
  envelope: 'turn_context_updates',
  entry: 'update_entry',
  retained: 'retained_references',
});
const ACTIVE_LOREBOOK_MSG_NAME = '__jevcache_active_lorebook__';
const LOREBOOK_POOL_MSG_NAME = '__jevcache_lorebook_pool__';
const LOREBOOK_ISOLATION_VERSION = 1;
const LOREBOOK_TAGS = Object.freeze({
  activeEnvelope: 'active_lorebook_context',
  activeEntry: 'active_lorebook',
  activeRef: 'active_lorebook_ref',
  poolEnvelope: 'lorebook_reference_pool',
  poolEntry: 'pool_entry',
});
const SOURCE_CATEGORY_LABELS = Object.freeze({
  lorebook: '로어북',
  status_tracker: '상태창',
  memory_summary: '기억·요약',
  system_directive: '시스템 지침',
  persona_character: '캐릭터·페르소나',
  chat_correction: '과거 대화 보정',
  other_dynamic: '동적 자료',
});

/** @type {Readonly<JevcacheSettings>} */
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  apiProvider: 'openrouter',
  model: DEFAULT_JEV_MODEL,
  pinnedModel: '',
  customApiUrl: '',
  customModel: '',
  timeoutMs: 4000,
  insertPosition: 'before_last_user',
  preChatSystemPromotion: 'smart',
  hoistSystemPreChat: true,
  tailOptimizationEnabled: true,
  adaptiveTailRefinement: true,
  maxJevCallsPerTurn: 3,
  blueprintReuseEnabled: true,
  actionConfidenceThreshold: 0.6,
  boundaryConfidenceThreshold: 0.55,
  contradictionWarningThreshold: 0.75,
  contradictionRebaseThreshold: 0.9,
  maxChangeRatio: 0.3,
  maxDeltaTokens: 16000,
  maxFrozenTurns: 12,
  implicitTtlSeconds: 600,
  maxStateBytes: 24000,
  maxHunksPerBatch: 8,
  useLorebookHints: true,
  dynamicLorebookIsolation: true,
  lorebookPoolEnabled: true,
  lorebookPoolMinTokens: 400,
  maxLorebookPoolTokens: 12000,
  maxLorebookPoolEntries: 24,
  debugLogging: true,
});

function clampNumber(value, fallback, min, max, integer = false) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.trunc(clamped) : clamped;
}
function normalizeCustomApiUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname) return '';

  const rawPath = parsed.pathname || '';
  const cleanPath = rawPath.replace(/\/+$/, '');
  if (!cleanPath || cleanPath === '/') {
    parsed.pathname = '/v1/systemone';
  } else if (cleanPath === '/v1') {
    parsed.pathname = '/v1/systemone';
  } else {
    parsed.pathname = cleanPath;
  }
  return parsed.toString();
}

/**
 * @param {Partial<JevcacheSettings> | null | undefined} settings
 * @returns {ApiProvider}
 */
function resolveApiProvider(settings) {
  if (settings?.apiProvider === 'typesafe') return 'typesafe';
  if (settings?.apiProvider === 'custom') return 'custom';
  return 'openrouter';
}
function getDefaultModelForProvider(provider) {
  if (provider === 'typesafe') return DEFAULT_TYPESAFE_MODEL;
  if (provider === 'custom') return '';
  return DEFAULT_OPENROUTER_MODEL;
}

/**
 * @param {Partial<JevcacheSettings> | null | undefined} settings
 * @returns {string}
 */
function resolveApiEndpoint(settings) {
  const provider = resolveApiProvider(settings);
  if (provider === 'typesafe') return TYPESAFE_SYSTEMONE_URL;
  if (provider === 'custom') return normalizeCustomApiUrl(settings?.customApiUrl);
  return OPENROUTER_DECISIONS_URL;
}

/**
 * @param {Record<string, any> | null | undefined} raw
 * @returns {JevcacheSettings}
 */
function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const apiProvider = API_PROVIDERS.includes(input.apiProvider)
    ? input.apiProvider
    : DEFAULT_SETTINGS.apiProvider;
  const pinnedModel = typeof input.pinnedModel === 'string' ? input.pinnedModel.trim() : '';
  const customApiUrl = typeof input.customApiUrl === 'string' ? input.customApiUrl.trim() : '';
  const customModel = typeof input.customModel === 'string' ? input.customModel.trim() : '';
  const insertPosition = INSERT_POSITIONS.includes(input.insertPosition)
    ? input.insertPosition
    : DEFAULT_SETTINGS.insertPosition;
  const preChatSystemPromotion = PRECHAT_PROMOTION_MODES.includes(input.preChatSystemPromotion)
    ? input.preChatSystemPromotion
    : DEFAULT_SETTINGS.preChatSystemPromotion;

  return {
    enabled: input.enabled !== false,
    apiProvider,
    model: apiProvider === 'custom' ? customModel : getDefaultModelForProvider(apiProvider),
    pinnedModel,
    customApiUrl,
    customModel,
    timeoutMs: clampNumber(input.timeoutMs, DEFAULT_SETTINGS.timeoutMs, 1000, 30000, true),
    insertPosition,
    preChatSystemPromotion,
    hoistSystemPreChat: input.hoistSystemPreChat !== false,
    tailOptimizationEnabled: input.tailOptimizationEnabled !== false,
    adaptiveTailRefinement: input.adaptiveTailRefinement !== false,
    maxJevCallsPerTurn: clampNumber(
      input.maxJevCallsPerTurn,
      DEFAULT_SETTINGS.maxJevCallsPerTurn,
      1,
      3,
      true
    ),
    blueprintReuseEnabled: input.blueprintReuseEnabled !== false,
    actionConfidenceThreshold: clampNumber(
      input.actionConfidenceThreshold,
      DEFAULT_SETTINGS.actionConfidenceThreshold,
      0.1,
      0.99
    ),
    boundaryConfidenceThreshold: clampNumber(
      input.boundaryConfidenceThreshold,
      DEFAULT_SETTINGS.boundaryConfidenceThreshold,
      0.1,
      0.99
    ),
    contradictionWarningThreshold: clampNumber(
      input.contradictionWarningThreshold,
      DEFAULT_SETTINGS.contradictionWarningThreshold,
      0.1,
      0.99
    ),
    contradictionRebaseThreshold: clampNumber(
      input.contradictionRebaseThreshold,
      DEFAULT_SETTINGS.contradictionRebaseThreshold,
      0.2,
      0.99
    ),
    maxChangeRatio: clampNumber(input.maxChangeRatio, DEFAULT_SETTINGS.maxChangeRatio, 0.05, 0.95),
    maxDeltaTokens: clampNumber(
      input.maxDeltaTokens,
      DEFAULT_SETTINGS.maxDeltaTokens,
      500,
      200000,
      true
    ),
    maxFrozenTurns: clampNumber(
      input.maxFrozenTurns,
      DEFAULT_SETTINGS.maxFrozenTurns,
      1,
      200,
      true
    ),
    implicitTtlSeconds: clampNumber(
      input.implicitTtlSeconds,
      DEFAULT_SETTINGS.implicitTtlSeconds,
      0,
      86400,
      true
    ),
    maxStateBytes: clampNumber(
      input.maxStateBytes,
      DEFAULT_SETTINGS.maxStateBytes,
      4000,
      32000,
      true
    ),
    maxHunksPerBatch: clampNumber(
      input.maxHunksPerBatch,
      DEFAULT_SETTINGS.maxHunksPerBatch,
      1,
      10,
      true
    ),
    useLorebookHints: input.useLorebookHints !== false,
    dynamicLorebookIsolation: input.dynamicLorebookIsolation !== false,
    lorebookPoolEnabled: input.lorebookPoolEnabled !== false,
    lorebookPoolMinTokens: clampNumber(
      input.lorebookPoolMinTokens,
      DEFAULT_SETTINGS.lorebookPoolMinTokens,
      100,
      8000,
      true
    ),
    maxLorebookPoolTokens: clampNumber(
      input.maxLorebookPoolTokens,
      DEFAULT_SETTINGS.maxLorebookPoolTokens,
      1000,
      100000,
      true
    ),
    maxLorebookPoolEntries: clampNumber(
      input.maxLorebookPoolEntries,
      DEFAULT_SETTINGS.maxLorebookPoolEntries,
      1,
      100,
      true
    ),
    debugLogging: input.debugLogging !== false,
  };
}
function resolveModelSlug(settings) {
  const provider = resolveApiProvider(settings);
  if (provider === 'custom') {
    return settings && typeof settings.customModel === 'string' ? settings.customModel.trim() : '';
  }
  const pinned =
    settings && typeof settings.pinnedModel === 'string' ? settings.pinnedModel.trim() : '';
  if (!pinned) {
    return getDefaultModelForProvider(provider);
  }
  if (provider === 'typesafe') {
    const stripped = pinned.replace(/^~?typesafe\//i, '').trim();
    return stripped || DEFAULT_TYPESAFE_MODEL;
  }
  return pinned;
}
function hasUsableProviderConfig(settings, apiKey) {
  const provider = resolveApiProvider(settings);
  if (provider === 'custom') {
    return Boolean(resolveApiEndpoint(settings) && resolveModelSlug(settings));
  }
  return Boolean(typeof apiKey === 'string' && apiKey.trim());
}

/**
 * Fast deterministic 64-bit hex hash (dual FNV-1a) for synchronous prefix/segment comparison.
 */
function hashText(input) {
  const str = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Conservative token estimator that accounts for CJK/Korean denser tokenization (~1.5 chars/token)
 * and ASCII/Latin text (~3.8 chars/token).
 */
function estimateTokens(text) {
  const str = typeof text === 'string' ? text : '';
  if (!str) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x4e00 && code <= 0x9fff)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 3.8);
}
function utf8ByteLength(text) {
  const str = typeof text === 'string' ? text : '';
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  return str.length * 2;
}

  // ===== src/storage.js =====
const SENSITIVE_KEY_RE =
  /^(authorization|api[-_]?key|x[-_]?api[-_]?key|openrouter[-_]?api[-_]?key|typesafe[-_]?api[-_]?key|custom[-_]?api[-_]?key|ollama[-_]?api[-_]?key|token|secret|password|private[-_]?key|cookie)$/i;
function redactString(input) {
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
function redactObject(value, depth = 0) {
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
function maskApiKeyPreview(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  if (!s) return '미등록';
  if (s.length <= 12) return '••••••';
  return `${s.slice(0, 8)}…${s.slice(-4)}`;
}

/** @returns {JevcacheStats} */
function createDefaultStats() {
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
function createStorage(api) {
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

  // ===== src/jev-client.js =====
const JEV_INPUT_PRICE_PER_TOKEN = 0.042 / 1_000_000;
const BOUNDARY_ORDER = ['L0_line', 'L1_paragraph', 'L2_section', 'L3_parent', 'L4_message'];

const ACTION_CRITERIA = Object.freeze({
  relocate_to_tail:
    'Dynamic or turn-updated context (lorebook trigger, status window, tracker, stats, memory, quest, per-turn instruction) that should be frozen in the prefix and moved to the tail delta section.',
  ignore_keep_frozen:
    'Trivial noise with no meaningful semantic impact (whitespace, line-break tweak, formatting glitch, ephemeral timestamp/counter) where keeping the previous prefix verbatim is safe without appending anything.',
  rebase_reset:
    'Major structural rewrite (system prompt or preset overhaul, character swap, massive deletion or rewrite of prior conversation) where freezing the old prefix would seriously confuse the assistant.',
});

const SOURCE_CRITERIA = Object.freeze({
  lorebook: 'World info, lorebook entry, setting/faction/character background triggered by keywords.',
  status_tracker: 'Status window, RPG stats, HP/MP, time/date, location, affection, inventory, quest tracker.',
  memory_summary: 'Long-term memory, past event summary, recap, compressed conversation history.',
  system_directive: 'System prompt rules, preset guidelines, OOC/author note, formatting or style instructions.',
  persona_character: 'Main character profile, user persona sheet, core relationship/appearance definition.',
  chat_correction: 'Edited or revised turn inside the prior chat conversation history.',
  other_dynamic: 'Other dynamic reference material that does not fit the categories above.',
});

const CONTRADICTION_CRITERIA = Object.freeze({
  true: 'Keeping the outdated version in the earlier prefix while appending the updated version at the tail is likely to cause severe semantic contradiction or model confusion.',
  false: 'A clear tail update instruction stating that the latest block supersedes earlier text is sufficient for the assistant to follow accurately.',
});

const PRIORITY_CRITERIA = Object.freeze([
  'Low priority background reference',
  'Standard updated context for this turn',
  'Critical current state or mandatory instruction for this turn',
]);

const COMPACT_ACTION_CRITERIA = Object.freeze({
  relocate_to_tail: 'Dynamic/turn-updated context: freeze prefix, relocate to tail.',
  ignore_keep_frozen: 'Trivial noise: keep prefix frozen, omit from tail.',
  rebase_reset: 'Major structural rewrite: reset cache baseline.',
});

const COMPACT_SOURCE_CRITERIA = Object.freeze({
  lorebook: 'World/lorebook entry.',
  status_tracker: 'Status/stats/tracker.',
  memory_summary: 'Memory/recap/summary.',
  system_directive: 'System/preset/OOC rule.',
  persona_character: 'Character/persona profile.',
  chat_correction: 'Edited chat history.',
  other_dynamic: 'Other dynamic context.',
});

const COMPACT_CONTRADICTION_CRITERIA = Object.freeze({
  true: 'Keeping old prefix causes severe confusion.',
  false: 'Tail update safely overrides earlier block.',
});

const COMPACT_PRIORITY_CRITERIA = Object.freeze(['Low', 'Normal', 'Critical']);

function utf8CodePointBytes(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function sliceUtf8Prefix(text, maxBytes) {
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (!text || limit <= 0) return '';
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    const cpBytes = utf8CodePointBytes(cp);
    if (bytes + cpBytes > limit) break;
    bytes += cpBytes;
    i += charLen;
  }
  return text.slice(0, i);
}

function sliceUtf8Suffix(text, maxBytes) {
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (!text || limit <= 0) return '';
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let start = i - 1;
    const low = text.charCodeAt(start);
    if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1);
      if (high >= 0xd800 && high <= 0xdbff) {
        start -= 1;
      }
    }
    const cp = text.codePointAt(start);
    const cpBytes = utf8CodePointBytes(cp);
    if (bytes + cpBytes > limit) break;
    bytes += cpBytes;
    i = start;
  }
  return text.slice(i);
}

function truncatePreviewBytes(text, maxBytes) {
  const s = typeof text === 'string' ? text : '';
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (!s || limit <= 0) return '';
  if (utf8ByteLength(s) <= limit) return s;
  const sep = limit >= 48 ? '\n...[truncated]...\n' : '...';
  const sepBytes = utf8ByteLength(sep);
  if (limit <= sepBytes + 4) {
    return sliceUtf8Prefix(s, limit);
  }
  const avail = limit - sepBytes;
  const headBudget = Math.max(1, Math.floor(avail * 0.65));
  const tailBudget = Math.max(0, avail - headBudget);
  const head = sliceUtf8Prefix(s, headBudget);
  const tail = tailBudget > 0 ? sliceUtf8Suffix(s, tailBudget) : '';
  return `${head}${sep}${tail}`;
}

function computeDiffBounds(a, b) {
  const sA = typeof a === 'string' ? a : '';
  const sB = typeof b === 'string' ? b : '';
  const minLen = Math.min(sA.length, sB.length);
  let p = 0;
  while (p < minLen && sA.charCodeAt(p) === sB.charCodeAt(p)) {
    p += 1;
  }
  // Never split a UTF-16 surrogate pair across the common prefix boundary.
  if (p > 0) {
    const prevCode = sA.charCodeAt(p - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      p -= 1;
    }
  }
  const maxSuffix = minLen - p;
  let s = 0;
  while (s < maxSuffix && sA.charCodeAt(sA.length - 1 - s) === sB.charCodeAt(sB.length - 1 - s)) {
    s += 1;
  }
  if (s > 0) {
    const startCode = sA.charCodeAt(sA.length - s);
    if (startCode >= 0xdc00 && startCode <= 0xdfff) {
      s -= 1;
    }
  }
  return {
    prefix: sA.slice(0, p),
    suffix: s > 0 ? sA.slice(sA.length - s) : '',
    diffA: sA.slice(p, sA.length - s),
    diffB: sB.slice(p, sB.length - s),
  };
}

function buildCenteredDiffPreview(prefixCtx, diffCore, suffixCtx, maxBytes) {
  const full = `${prefixCtx}${diffCore}${suffixCtx}`;
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (!full || limit <= 0) return '';
  if (utf8ByteLength(full) <= limit) return full;

  const leadEll = prefixCtx.length > 0 ? '...' : '';
  const trailEll = suffixCtx.length > 0 ? '...' : '';
  const ellBytes = utf8ByteLength(leadEll) + utf8ByteLength(trailEll);
  const usable = Math.max(0, limit - ellBytes);
  if (usable < 8) {
    return truncatePreviewBytes(diffCore || full, limit);
  }

  const diffBytes = utf8ByteLength(diffCore);
  const maxCoreBudget = Math.min(diffBytes, Math.max(Math.floor(usable * 0.65), usable - 24));
  const coreSlice =
    diffBytes <= maxCoreBudget ? diffCore : truncatePreviewBytes(diffCore, maxCoreBudget);
  const coreActualBytes = utf8ByteLength(coreSlice);
  const ctxRemain = Math.max(0, usable - coreActualBytes);

  // Favor slightly more left context (e.g. "HP: ") so field labels directly before changed values survive.
  let leftBudget = Math.floor(ctxRemain * 0.6);
  let rightBudget = ctxRemain - leftBudget;
  const leftFullBytes = utf8ByteLength(prefixCtx);
  const rightFullBytes = utf8ByteLength(suffixCtx);
  if (leftFullBytes < leftBudget) {
    rightBudget += leftBudget - leftFullBytes;
    leftBudget = leftFullBytes;
  } else if (rightFullBytes < rightBudget) {
    leftBudget += rightBudget - rightFullBytes;
    rightBudget = rightFullBytes;
  }

  const leftSlice = leftFullBytes <= leftBudget ? prefixCtx : sliceUtf8Suffix(prefixCtx, leftBudget);
  const rightSlice =
    rightFullBytes <= rightBudget ? suffixCtx : sliceUtf8Prefix(suffixCtx, rightBudget);
  const needLead = leftSlice.length < prefixCtx.length;
  const needTrail = rightSlice.length < suffixCtx.length;
  return `${needLead ? '...' : ''}${leftSlice}${coreSlice}${rightSlice}${needTrail ? '...' : ''}`;
}

/**
 * Truncate a (before, after) pair centered on the actual differing span so middle-of-line
 * modifications (e.g. `HP: 90/100` -> `HP: 70/100` inside a long Korean status bar) always
 * remain clearly visible and distinguishable inside the UTF-8 byte budget (M2-R3).
 */
function truncateDiffPreviewPair(beforeText, afterText, maxBytes) {
  const sA = typeof beforeText === 'string' ? beforeText : '';
  const sB = typeof afterText === 'string' ? afterText : '';
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (limit <= 0) return { before: '', after: '', bounds: null, rawAfter: sB };
  if (!sA || !sB || sA === sB) {
    return {
      before: truncatePreviewBytes(sA, limit),
      after: truncatePreviewBytes(sB, limit),
      bounds: null,
      rawAfter: sB,
    };
  }
  const bounds = computeDiffBounds(sA, sB);
  const before = buildCenteredDiffPreview(bounds.prefix, bounds.diffA, bounds.suffix, limit);
  const after = buildCenteredDiffPreview(bounds.prefix, bounds.diffB, bounds.suffix, limit);
  return { before, after, bounds, rawAfter: sB };
}

function truncateCandidatePreview(text, maxBytes, diffPair = null) {
  const s = typeof text === 'string' ? text : '';
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (!s || limit <= 0) return '';
  if (utf8ByteLength(s) <= limit) return s;

  const bounds = diffPair?.bounds || null;
  const rawAfter = typeof diffPair?.rawAfter === 'string' ? diffPair.rawAfter : '';
  if (bounds) {
    // 1. Prefer locating the full contiguous `rawAfter` inside the enclosing candidate so the
    //    exact changed span `[candDiffStart, candDiffEnd]` (including multi-field edits >32B) is
    //    centered directly without synthesizing a non-contiguous anchor (M2-R4).
    if (rawAfter) {
      const afterIdx = s.indexOf(rawAfter);
      if (afterIdx >= 0) {
        const diffStart = afterIdx + bounds.prefix.length;
        const diffEnd = diffStart + bounds.diffB.length;
        return buildCenteredDiffPreview(
          s.slice(0, diffStart),
          s.slice(diffStart, diffEnd),
          s.slice(diffEnd),
          limit
        );
      }
    }
    // 2. Fallback: search for a genuinely contiguous substring from `rawAfter` covering `bounds.diffB`.
    const leftCtx = sliceUtf8Suffix(bounds.prefix, 16);
    const rightCtx = sliceUtf8Prefix(bounds.suffix, 16);
    const contiguousCandidates = [
      `${leftCtx}${bounds.diffB}${rightCtx}`,
      `${leftCtx}${bounds.diffB}`,
      bounds.diffB,
      bounds.diffB ? `${leftCtx}${sliceUtf8Prefix(bounds.diffB, 32)}` : `${leftCtx}${rightCtx}`,
    ];
    for (const needle of contiguousCandidates) {
      if (!needle) continue;
      const idx = s.indexOf(needle);
      if (idx >= 0) {
        return buildCenteredDiffPreview(
          s.slice(0, idx),
          needle,
          s.slice(idx + needle.length),
          limit
        );
      }
    }
  }
  return truncatePreviewBytes(s, limit);
}

function serializeHunkForState(
  hunk,
  previewBudget,
  trajectory = null,
  {
    candRatio = 0.8,
    ctxRatio = 0.4,
    includeCtx = true,
    includeHist = true,
    includeCandPreview = true,
    compactMeta = false,
  } = {}
) {
  const diffPair = truncateDiffPreviewPair(hunk.beforeText || '', hunk.afterText || '', previewBudget);
  const candidatesObj = {};
  const list = Array.isArray(hunk.candidates) ? hunk.candidates : [];
  const candBudget = Math.floor(previewBudget * candRatio);
  for (const c of list) {
    candidatesObj[c.level] =
      includeCandPreview && candBudget > 0
        ? {
            chars: c.text.length,
            preview: truncateCandidatePreview(c.text, candBudget, diffPair),
          }
        : {
            chars: c.text.length,
          };
  }
  const histBudget = Math.min(120, Math.floor(previewBudget * 0.3));
  const historyObj =
    includeHist && trajectory
      ? {
          slotKey: compactMeta ? truncatePreviewBytes(trajectory.slotKey || '', 48) : trajectory.slotKey,
          observedInRecentTurns: trajectory.observedInRecentTurns,
          windowTurns: trajectory.windowTurns,
          isHabitualVolatile: trajectory.isHabitualVolatile,
          recentTransitions: (trajectory.recentTransitions || []).slice(-3).map((t) => {
            const trPair = truncateDiffPreviewPair(t.before || '', t.after || '', histBudget);
            return {
              turnSeq: t.turnSeq,
              changeKind: t.changeKind,
              deltaChars: t.deltaChars,
              before: trPair.before,
              after: trPair.after,
            };
          }),
        }
      : null;

  const ctxBudget = includeCtx ? Math.floor(previewBudget * ctxRatio) : 0;
  const tagHint = hunk.hints?.enclosingTag || null;
  const headHint = hunk.hints?.enclosingHeading || null;
  const loreHint = hunk.hints?.matchedLorebook || null;

  return {
    id: hunk.id,
    changeKind: hunk.changeKind,
    messageIndex: hunk.messageIndex,
    role: hunk.role,
    memo: compactMeta ? (hunk.memo ? truncatePreviewBytes(String(hunk.memo), 32) : null) : hunk.memo || null,
    hints: {
      enclosingTag: compactMeta && tagHint ? truncatePreviewBytes(String(tagHint), 32) : tagHint,
      enclosingHeading: compactMeta && headHint ? truncatePreviewBytes(String(headHint), 48) : headHint,
      matchedLorebook: compactMeta && loreHint ? truncatePreviewBytes(String(loreHint), 48) : loreHint,
    },
    prefixShare: Number((hunk.prefixShare || 0).toFixed(4)),
    before: diffPair.before,
    after: diffPair.after,
    ...(includeCtx && ctxBudget > 0
      ? {
          contextBefore: truncatePreviewBytes(hunk.contextBefore || '', ctxBudget),
          contextAfter: truncatePreviewBytes(hunk.contextAfter || '', ctxBudget),
        }
      : {}),
    ...(historyObj ? { threeTurnHistory: historyObj } : {}),
    candidates: candidatesObj,
  };
}

// Minimum preview floor ensures every non-empty changed hunk retains real text evidence
// (before/after + candidate previews) instead of ever being compressed to empty strings (M2-R1).
const DECISION_PAYLOAD_PROFILES = Object.freeze([
  { previewBytes: 680, candRatio: 0.8, ctxRatio: 0.4, includeCtx: true, includeHist: true, profileCap: 24, compactQ: false, includeCandPreview: true },
  { previewBytes: 360, candRatio: 0.75, ctxRatio: 0.35, includeCtx: true, includeHist: true, profileCap: 16, compactQ: false, includeCandPreview: true },
  { previewBytes: 180, candRatio: 0.7, ctxRatio: 0.3, includeCtx: true, includeHist: true, profileCap: 10, compactQ: false, includeCandPreview: true },
  { previewBytes: 96, candRatio: 0.6, ctxRatio: 0, includeCtx: false, includeHist: true, profileCap: 6, compactQ: false, includeCandPreview: true },
  { previewBytes: 180, candRatio: 0.65, ctxRatio: 0, includeCtx: false, includeHist: false, profileCap: 0, compactQ: true, includeCandPreview: true },
  { previewBytes: 96, candRatio: 0.55, ctxRatio: 0, includeCtx: false, includeHist: false, profileCap: 0, compactQ: true, includeCandPreview: true },
  { previewBytes: 64, candRatio: 0.5, ctxRatio: 0, includeCtx: false, includeHist: false, profileCap: 0, compactQ: true, includeCandPreview: true },
]);

function payloadHasDecisionEvidence(hunks, payload) {
  const stateHunks = payload?.state?.hunks;
  if (!Array.isArray(stateHunks) || stateHunks.length !== hunks.length) return false;
  for (let i = 0; i < hunks.length; i++) {
    const raw = hunks[i];
    const ser = stateHunks[i];
    if (!ser) return false;
    const hasBefore = typeof raw?.beforeText === 'string' && raw.beforeText.trim().length > 0;
    const hasAfter = typeof raw?.afterText === 'string' && raw.afterText.trim().length > 0;
    if (hasBefore && (!ser.before || !ser.before.trim())) return false;
    if (hasAfter && (!ser.after || !ser.after.trim())) return false;
    // M2-R3: Meaningfully modified hunks must remain distinguishable after truncation so
    // middle-of-line edits are never hidden behind identical before/after previews.
    if (hasBefore && hasAfter && raw.beforeText.trim() !== raw.afterText.trim() && ser.before === ser.after) {
      return false;
    }
    if (Array.isArray(raw?.candidates) && raw.candidates.length > 1 && raw?.changeKind !== 'removed') {
      for (const c of raw.candidates) {
        const hasText = typeof c?.text === 'string' && c.text.trim().length > 0;
        if (hasText && (!ser.candidates?.[c.level]?.preview || !ser.candidates[c.level].preview.trim())) {
          return false;
        }
      }
    }
  }
  return true;
}
function buildDecisionBatchPayload(hunks, settings, threeTurnProfile = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = Math.max(1000, Math.trunc(Number(settings?.maxStateBytes) || 24000));

  let state = null;
  let questions = null;

  for (const prof of DECISION_PAYLOAD_PROFILES) {
    const compactProfile =
      threeTurnProfile && prof.profileCap > 0
        ? {
            windowTurns: threeTurnProfile.windowTurns,
            chatWindowPattern: threeTurnProfile.chatWindowPattern,
            preChatSegmentCount: threeTurnProfile.preChatSegmentCount,
            chatSegmentCount: threeTurnProfile.chatSegmentCount,
            stabilityMap: (threeTurnProfile.stabilityMap || []).slice(0, prof.profileCap),
          }
        : null;

    state = {
      task: prof.compactQ
        ? 'Judge RisuAI prefix diffs to freeze cacheable prefix and choose minimal self-contained tail update blocks.'
        : 'Optimize RisuAI prompt caching by analyzing the 3-turn prompt stability profile and judging prefix diffs to pick optimal reusable slot rules and self-contained boundary blocks.',
      ...(compactProfile ? { promptStability3Turns: compactProfile } : {}),
      hunks: hunks.map((h) =>
        serializeHunkForState(
          h,
          prof.previewBytes,
          prof.includeHist ? threeTurnProfile?.hunkTrajectories?.[h.id] || null : null,
          {
            candRatio: prof.candRatio,
            ctxRatio: prof.ctxRatio,
            includeCtx: prof.includeCtx,
            includeHist: prof.includeHist,
            includeCandPreview: prof.includeCandPreview,
            compactMeta: prof.compactQ,
          }
        )
      ),
    };
    questions = {};

    const actionCriteria = prof.compactQ ? COMPACT_ACTION_CRITERIA : ACTION_CRITERIA;
    const sourceCriteria = prof.compactQ ? COMPACT_SOURCE_CRITERIA : SOURCE_CRITERIA;
    const contradictionCriteria = prof.compactQ ? COMPACT_CONTRADICTION_CRITERIA : CONTRADICTION_CRITERIA;
    const priorityCriteria = prof.compactQ ? COMPACT_PRIORITY_CRITERIA : PRIORITY_CRITERIA;

    for (let i = 0; i < hunks.length; i++) {
      const h = hunks[i];
      const prefix = `h${i}`;
      questions[`${prefix}_action`] = {
        type: 'choice',
        instructions: prof.compactQ
          ? `h[${i}] (${h.role},${h.changeKind}): relocate, ignore, or rebase?`
          : `Using state.promptStability3Turns and state.hunks[${i}].threeTurnHistory (when present), for hunk "${h.id}" (role=${h.role}, changeKind=${h.changeKind}), should we freeze the prefix and relocate this change to the tail, ignore it as trivial noise, or rebase/reset the cache?`,
        criteria: actionCriteria,
      };

      const cands = Array.isArray(h.candidates) ? h.candidates : [];
      if (cands.length > 1 && h.changeKind !== 'removed') {
        const boundaryCriteria = {};
        for (const c of cands) {
          boundaryCriteria[c.level] = prof.compactQ
            ? `${c.level} (${c.text.length}c)`
            : c.description || `Candidate boundary ${c.level} (${c.text.length} chars)`;
        }
        questions[`${prefix}_boundary`] = {
          type: 'choice',
          instructions: prof.compactQ
            ? `h[${i}]: smallest self-contained candidate boundary?`
            : `For hunk "${h.id}", choose the smallest candidate boundary in state.hunks[${i}].candidates that remains completely self-contained and understandable when relocated to a tail reference block. Strongly prefer compact blocks (L0_line / L1_paragraph / L2_section) to avoid wasting delta tokens.`,
          criteria: boundaryCriteria,
        };
      }

      questions[`${prefix}_source`] = {
        type: 'choice',
        instructions: prof.compactQ
          ? `h[${i}]: prompt source category?`
          : `For hunk "${h.id}", what kind of prompt source did this changed content originate from?`,
        criteria: sourceCriteria,
      };

      questions[`${prefix}_contradiction`] = {
        type: 'noul',
        instructions: prof.compactQ
          ? `h[${i}]: severe confusion if old stays frozen?`
          : `For hunk "${h.id}", would keeping state.hunks[${i}].before frozen in the earlier prefix while appending state.hunks[${i}].after at the end cause severe model confusion?`,
        criteria: contradictionCriteria,
      };

      questions[`${prefix}_priority`] = {
        type: 'score',
        instructions: prof.compactQ
          ? `h[${i}]: priority for next reply?`
          : `For hunk "${h.id}", how critical is this changed block for generating the immediate next reply?`,
        criteria: priorityCriteria,
      };
    }

    const totalBytes = utf8ByteLength(JSON.stringify({ model, state, questions }));
    if (totalBytes <= maxBytes) {
      break;
    }
  }

  return { model, state, questions };
}
function chunkHunksForJev(hunks, settings, maxBatches = 4) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (list.length === 0) return [];
  const capBatches = Math.max(1, Math.trunc(Number(maxBatches) || 4));
  // Ollama Cloud caps System One requests at 64 questions; 12 hunks * 5 questions = 60 <= 64.
  const maxPerBatch = resolveApiProvider(settings) === 'custom' ? 12 : 16;
  const configuredSize = Math.min(maxPerBatch, Math.max(1, settings?.maxHunksPerBatch || 8));
  // If hunk count exceeds `capBatches * configuredSize`, widen batch size up to `maxPerBatch`
  // so every hunk stays inside the strict per-turn call cap (byte-budget loop shrinks previews automatically).
  const effectiveBatchSize =
    list.length > capBatches * configuredSize
      ? Math.min(maxPerBatch, Math.ceil(list.length / capBatches))
      : configuredSize;
  const batches = [];
  for (let i = 0; i < list.length; i += effectiveBatchSize) {
    batches.push(list.slice(i, i + effectiveBatchSize));
  }
  return batches.slice(0, capBatches);
}

/**
 * Pack hunks into UTF-8 byte-bounded batches respecting `maxStateBytes`, provider question caps
 * (`maxPerBatch`), and `maxBatches`, explicitly reporting any overflow hunks rather than silently
 * dropping them (M2).
 */
function planHunkBatchesForJev(hunks, settings, threeTurnProfile = null, maxBatches = 4) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (list.length === 0) {
    return { batches: [], payloads: [], overflowHunks: [], overflowCount: 0, capacityExceeded: false };
  }
  const capBatches = Math.max(1, Math.trunc(Number(maxBatches) || 4));
  const maxPerBatch = resolveApiProvider(settings) === 'custom' ? 12 : 16;
  const maxBytes = Math.max(1000, Math.trunc(Number(settings?.maxStateBytes) || 24000));

  const initialBatches = chunkHunksForJev(list, settings, capBatches);
  const initialCovered = initialBatches.reduce((sum, b) => sum + b.length, 0);
  if (initialCovered === list.length) {
    const initialPayloads = initialBatches.map((b) =>
      buildDecisionBatchPayload(b, settings, threeTurnProfile)
    );
    const allFit = initialPayloads.every(
      (p, idx) =>
        utf8ByteLength(JSON.stringify(p)) <= maxBytes &&
        payloadHasDecisionEvidence(initialBatches[idx], p)
    );
    if (allFit) {
      return {
        batches: initialBatches,
        payloads: initialPayloads,
        overflowHunks: [],
        overflowCount: 0,
        capacityExceeded: false,
      };
    }
  }

  // Dynamic UTF-8 byte-aware greedy packing (up to `capBatches` batches, `<= maxPerBatch` hunks,
  // strictly `<= maxBytes` serialized UTF-8 bytes per batch, AND non-empty decision evidence, M2-R1).
  const batches = [];
  const payloads = [];
  let cursor = 0;

  while (cursor < list.length && batches.length < capBatches) {
    const maxTake = Math.min(maxPerBatch, list.length - cursor);
    let bestCount = 0;
    let bestPayload = null;
    let lo = 1;
    let hi = maxTake;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const slice = list.slice(cursor, cursor + mid);
      const payload = buildDecisionBatchPayload(slice, settings, threeTurnProfile);
      const bytes = utf8ByteLength(JSON.stringify(payload));
      if (bytes <= maxBytes && payloadHasDecisionEvidence(slice, payload)) {
        bestCount = mid;
        bestPayload = payload;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestCount === 0) {
      // Even a single hunk exceeded the configured maxStateBytes ceiling.
      break;
    }

    batches.push(list.slice(cursor, cursor + bestCount));
    payloads.push(bestPayload);
    cursor += bestCount;
  }

  const overflowHunks = cursor < list.length ? list.slice(cursor) : [];
  return {
    batches,
    payloads,
    overflowHunks,
    overflowCount: overflowHunks.length,
    capacityExceeded: overflowHunks.length > 0,
  };
}

function getDefaultFetch(api) {
  if (api && typeof api.nativeFetch === 'function') {
    return (url, options) => api.nativeFetch(url, options);
  }
  if (typeof globalThis.fetch === 'function') {
    return (url, options) => globalThis.fetch(url, options);
  }
  return null;
}
async function callJevDecisions({
  apiKey,
  provider = 'openrouter',
  endpointUrl = '',
  model,
  state,
  questions,
  timeoutMs = 4000,
  fetchFn = null,
  api = null,
}) {
  const resolvedProvider =
    provider === 'typesafe' ? 'typesafe' : provider === 'custom' ? 'custom' : 'openrouter';
  const endpoint =
    resolvedProvider === 'typesafe'
      ? TYPESAFE_SYSTEMONE_URL
      : resolvedProvider === 'custom'
        ? normalizeCustomApiUrl(endpointUrl)
        : OPENROUTER_DECISIONS_URL;
  const providerLabel =
    resolvedProvider === 'typesafe'
      ? 'TypeSafe API'
      : resolvedProvider === 'custom'
        ? '커스텀 API'
        : 'OpenRouter';

  if (resolvedProvider === 'custom' && !endpoint) {
    return {
      ok: false,
      reason: 'missing_endpoint',
      error: '커스텀 API URL이 비어 있거나 올바르지 않습니다. (http:// 또는 https://)',
      latencyMs: 0,
    };
  }

  const resolvedModelName = typeof model === 'string' ? model.trim() : '';
  if (!resolvedModelName) {
    return {
      ok: false,
      reason: 'missing_model',
      error: `${providerLabel} 모델명이 입력되지 않았습니다.`,
      latencyMs: 0,
    };
  }

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (resolvedProvider !== 'custom' && !key) {
    return {
      ok: false,
      reason: 'missing_api_key',
      error: `${providerLabel} 키가 등록되지 않았습니다.`,
      latencyMs: 0,
    };
  }

  const fetcher = fetchFn || getDefaultFetch(api);
  if (!fetcher) {
    return { ok: false, reason: 'fetch_unavailable', error: '네트워크 fetch 함수를 찾을 수 없습니다.', latencyMs: 0 };
  }

  const startedAt = Date.now();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const effectiveTimeoutMs = Number(timeoutMs) > 0 ? Math.trunc(Number(timeoutMs)) : 0;
  let timer = null;
  let timedOut = false;
  const timeoutSentinel = Symbol('jev_timeout');

  // Enforce a host-independent wall-clock timeout via Promise.race so hosts whose nativeFetch
  // ignores AbortSignal (or stalls while reading response text) still fail open on time (M3).
  const timeoutPromise =
    effectiveTimeoutMs > 0
      ? new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            try {
              controller?.abort();
            } catch {
              // Ignore abort errors
            }
            /** @type {Error & { code?: symbol | string }} */
            const err = new Error('Jev request timed out');
            err.name = 'AbortError';
            err.code = timeoutSentinel;
            reject(err);
          }, effectiveTimeoutMs);
        })
      : null;
  if (timeoutPromise) {
    // Prevent UnhandledPromiseRejection if the timer fires in a microtask gap between awaits.
    timeoutPromise.catch(() => {});
  }

  const raceTimeout = (promise) => {
    if (!timeoutPromise) return promise;
    // Silence any late rejection if timeout wins the race first.
    Promise.resolve(promise).catch(() => {});
    return Promise.race([promise, timeoutPromise]);
  };

  const headers =
    resolvedProvider === 'openrouter'
      ? {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://github.com/magarindev-ctrl/Jevcache',
          'X-Title': 'Jevcache',
        }
      : resolvedProvider === 'typesafe'
        ? {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          }
        : {
            'Content-Type': 'application/json',
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
          };

  try {
    const response = await raceTimeout(
      Promise.resolve().then(() =>
        fetcher(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: resolvedModelName, state, questions }),
          ...(controller ? { signal: controller.signal } : {}),
        })
      )
    );

    const status = Number(response?.status || 0);
    let data = null;
    let rawText = '';

    if (typeof response?.text === 'function') {
      rawText = await raceTimeout(Promise.resolve().then(() => response.text()));
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
    } else if (typeof response?.json === 'function') {
      data = await raceTimeout(Promise.resolve().then(() => response.json()));
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!response?.ok) {
      const detailMsg = Array.isArray(data?.detail)
        ? data.detail
            .map((d) => (typeof d === 'string' ? d : d?.msg || d?.message || JSON.stringify(d)))
            .join('; ')
        : typeof data?.detail === 'string'
          ? data.detail
          : '';
      const apiMsg =
        data?.error?.message ||
        (typeof data?.error === 'string' ? data.error : '') ||
        detailMsg ||
        (typeof data?.message === 'string' ? data.message : '') ||
        rawText.slice(0, 200) ||
        `HTTP ${status}`;
      const reason =
        status === 401 || status === 403
          ? 'auth_error'
          : status === 429
            ? 'rate_limited'
            : status === 529
              ? 'overloaded'
              : status === 422
                ? 'validation_error'
                : 'http_error';
      return {
        ok: false,
        reason,
        httpStatus: status,
        error: redactString(String(apiMsg)),
        latencyMs,
      };
    }

    if (!data || typeof data !== 'object' || !data.answers || typeof data.answers !== 'object') {
      return {
        ok: false,
        reason: 'invalid_response',
        httpStatus: status,
        error: `${providerLabel} 응답에 answers 필드가 없습니다.`,
        latencyMs,
      };
    }

    const usage = data.usage && typeof data.usage === 'object' ? data.usage : {};
    const inputTokens = Number.isFinite(Number(usage.input_tokens)) ? Math.max(0, Math.trunc(Number(usage.input_tokens))) : 0;
    const outputTokens = Number.isFinite(Number(usage.output_tokens)) ? Math.max(0, Math.trunc(Number(usage.output_tokens))) : 0;
    const rawCost = Number(usage.cost);
    const hasExactCost = usage.cost !== undefined && usage.cost !== null && Number.isFinite(rawCost) && rawCost >= 0;
    const costUsd = hasExactCost
      ? rawCost
      : resolvedProvider === 'custom'
        ? 0
        : inputTokens * JEV_INPUT_PRICE_PER_TOKEN;
    const costEstimated = !hasExactCost && resolvedProvider !== 'custom';

    const exactCostUsd = costEstimated ? 0 : costUsd;
    const estimatedCostUsd = costEstimated ? costUsd : 0;

    return {
      ok: true,
      id: data.id || null,
      apiProvider: resolvedProvider,
      resolvedModel: String(data.model || resolvedModelName),
      provider:
        data.provider ||
        (resolvedProvider === 'typesafe'
          ? 'TypeSafe Direct'
          : resolvedProvider === 'custom'
            ? 'Custom'
            : 'TypeSafe'),
      answers: data.answers,
      usage: {
        inputTokens,
        outputTokens,
        costUsd,
        exactCostUsd,
        estimatedCostUsd,
        costEstimated,
      },
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const isAbort = timedOut || err?.code === timeoutSentinel || err?.name === 'AbortError';
    return {
      ok: false,
      reason: isAbort ? 'timeout' : 'network_error',
      error: redactString(isAbort ? `${providerLabel} 요청 시간 초과 (${effectiveTimeoutMs}ms)` : err?.message || String(err)),
      latencyMs,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function promoteBoundaryLevel(level, availableLevels, { allowFullMessage = true } = {}) {
  const idx = BOUNDARY_ORDER.indexOf(level);
  if (idx < 0) return availableLevels[0] || level;
  for (let i = idx + 1; i < BOUNDARY_ORDER.length; i++) {
    const nextLevel = BOUNDARY_ORDER[i];
    if (!allowFullMessage && nextLevel === 'L4_message') continue;
    if (availableLevels.includes(nextLevel)) {
      return nextLevel;
    }
  }
  return level;
}

function pickSafeDefaultBoundary(availableLevels) {
  if (availableLevels.includes('L2_section')) return 'L2_section';
  if (availableLevels.includes('L1_paragraph')) return 'L1_paragraph';
  if (availableLevels.includes('L3_parent')) return 'L3_parent';
  return availableLevels[0] || 'L4_message';
}
function interpretHunkDecision(hunk, answers, index, settings) {
  const prefix = `h${index}`;
  const actionAns = answers?.[`${prefix}_action`] || null;
  const boundaryAns = answers?.[`${prefix}_boundary`] || null;
  const sourceAns = answers?.[`${prefix}_source`] || null;
  const contradictionAns = answers?.[`${prefix}_contradiction`] || null;
  const priorityAns = answers?.[`${prefix}_priority`] || null;

  const availableLevels = (hunk.candidates || []).map((c) => c.level);
  const actionThreshold = settings?.actionConfidenceThreshold ?? 0.6;
  const boundaryThreshold = settings?.boundaryConfidenceThreshold ?? 0.55;
  const contradictionWarn = settings?.contradictionWarningThreshold ?? 0.75;
  const contradictionRebase = settings?.contradictionRebaseThreshold ?? 0.9;
  const maxChangeRatio = settings?.maxChangeRatio ?? 0.3;

  let action = actionAns?.choice || 'relocate_to_tail';
  const actionConfidence = Number(actionAns?.confidence ?? 0);
  let lowActionConfidenceFallback = false;

  if (actionConfidence < actionThreshold) {
    lowActionConfidenceFallback = true;
    if ((hunk.prefixShare || 0) >= maxChangeRatio * 0.7) {
      action = 'rebase_reset';
    } else if (hunk.changeKind === 'removed') {
      action = 'ignore_keep_frozen';
    } else {
      action = 'relocate_to_tail';
    }
  }

  let boundaryLevel =
    boundaryAns?.choice && availableLevels.includes(boundaryAns.choice)
      ? boundaryAns.choice
      : pickSafeDefaultBoundary(availableLevels);
  const boundaryConfidence = Number(boundaryAns?.confidence ?? (availableLevels.length <= 1 ? 1 : 0));
  let lowBoundaryConfidencePromoted = false;

  if (lowActionConfidenceFallback && action === 'relocate_to_tail') {
    const safeMin = pickSafeDefaultBoundary(availableLevels);
    if (BOUNDARY_ORDER.indexOf(boundaryLevel) < BOUNDARY_ORDER.indexOf(safeMin)) {
      boundaryLevel = safeMin;
    }
  } else if (availableLevels.length > 1 && boundaryConfidence < boundaryThreshold) {
    const promoted = promoteBoundaryLevel(boundaryLevel, availableLevels, {
      allowFullMessage: !hunk.isFrozenTailSlot,
    });
    if (promoted !== boundaryLevel) {
      boundaryLevel = promoted;
      lowBoundaryConfidencePromoted = true;
    }
  }

  // Guard for frozen rolling-tail slots (e.g. rolling long-term memory summaries):
  // never re-emit a disproportionately huge whole-message (`L4_message`) block into the tail delta
  // when a strict section/paragraph/line candidate already encloses the changed lines cleanly.
  if (hunk.isFrozenTailSlot && boundaryLevel === 'L4_message' && availableLevels.length > 1) {
    const l4Cand = (hunk.candidates || []).find((c) => c.level === 'L4_message');
    const tighterCand =
      (hunk.candidates || []).find((c) => c.level === 'L2_section') ||
      (hunk.candidates || []).find((c) => c.level === 'L1_paragraph') ||
      (hunk.candidates || []).find((c) => c.level === 'L0_line') ||
      (hunk.candidates || []).find((c) => c.level === 'L3_parent') ||
      null;
    if (
      l4Cand &&
      tighterCand &&
      l4Cand.text.length >= 1200 &&
      l4Cand.text.length > tighterCand.text.length * 1.4
    ) {
      boundaryLevel = tighterCand.level;
    }
  }

  const sourceCategory = sourceAns?.choice || (hunk.hints?.matchedLorebook ? 'lorebook' : 'other_dynamic');
  const sourceConfidence = Number(sourceAns?.confidence ?? 0);

  const contradictionProb = Number(contradictionAns?.noul ?? 0);
  const strongOverrideWarning = contradictionProb >= contradictionWarn;
  const severeContradiction = contradictionProb >= contradictionRebase;

  const priorityScore = Number.isFinite(Number(priorityAns?.score)) ? Number(priorityAns.score) : 1;

  return {
    hunkId: hunk.id,
    action,
    actionConfidence,
    lowActionConfidenceFallback,
    boundaryLevel,
    boundaryConfidence,
    lowBoundaryConfidencePromoted,
    sourceCategory,
    sourceConfidence,
    contradictionProb,
    strongOverrideWarning,
    severeContradiction,
    priorityScore,
  };
}

/**
 * @param {{
 *   hunks: DiffHunk[],
 *   apiKey: string,
 *   settings: JevcacheSettings,
 *   threeTurnProfile?: Record<string, any> | null,
 *   maxBatches?: number,
 *   fetchFn?: Function | null,
 *   api?: RisuaiApi | null,
 * }} params
 * @returns {Promise<JevEvalResult>}
 */
async function evaluateHunksWithJev({
  hunks,
  apiKey,
  settings,
  threeTurnProfile = null,
  maxBatches = 4,
  fetchFn = null,
  api = null,
}) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (list.length === 0) {
    return {
      ok: true,
      decisions: [],
      resolvedModel: resolveModelSlug(settings),
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: 0,
      callCount: 0,
      succeededCallCount: 0,
      failedCallCount: 0,
      overflowCount: 0,
    };
  }

  const plan = planHunkBatchesForJev(list, settings, threeTurnProfile, maxBatches);
  if (plan.capacityExceeded) {
    return {
      ok: false,
      reason: 'batch_capacity_exceeded',
      httpStatus: null,
      error: `변경 블럭 ${list.length}개가 배치 예산(${maxBatches}회 / ${settings?.maxStateBytes || 24000}B)을 초과해 ${plan.overflowCount}개를 평가할 수 없어 안전하게 리베이스합니다.`,
      resolvedModel: resolveModelSlug(settings),
      decisions: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: 0,
      callCount: 0,
      succeededCallCount: 0,
      failedCallCount: 0,
      overflowCount: plan.overflowCount,
      overflowHunkIds: plan.overflowHunks.map((h) => h?.id || null),
    };
  }

  const provider = resolveApiProvider(settings);
  const endpointUrl = resolveApiEndpoint(settings);
  const results = await Promise.all(
    plan.batches.map((batch, batchIdx) => {
      const payload = plan.payloads[batchIdx];
      return callJevDecisions({
        apiKey,
        provider,
        endpointUrl,
        model: payload.model,
        state: payload.state,
        questions: payload.questions,
        timeoutMs: settings?.timeoutMs ?? 4000,
        fetchFn,
        api,
      }).then((res) => ({ batch, res }));
    })
  );

  const decisions = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let exactCostUsd = 0;
  let estimatedCostUsd = 0;
  let hasEstimatedCost = false;
  let maxLatencyMs = 0;
  let succeededCallCount = 0;
  let failedCallCount = 0;
  let firstFailure = null;
  let resolvedModel = resolveModelSlug(settings);

  // Accumulate usage across ALL completed batches before returning failure so partial batch
  // failures never drop already-billed input tokens or costUsd (M6).
  for (const { batch, res } of results) {
    maxLatencyMs = Math.max(maxLatencyMs, res.latencyMs || 0);
    if (!res.ok) {
      failedCallCount += 1;
      if (!firstFailure) firstFailure = res;
      continue;
    }
    succeededCallCount += 1;
    resolvedModel = res.resolvedModel || resolvedModel;
    totalInputTokens += res.usage?.inputTokens || 0;
    totalOutputTokens += res.usage?.outputTokens || 0;
    const c = res.usage?.costUsd || 0;
    totalCostUsd += c;
    if (res.usage?.costEstimated) {
      estimatedCostUsd += c;
      hasEstimatedCost = true;
    } else {
      exactCostUsd += c;
    }

    if (!firstFailure) {
      for (let i = 0; i < batch.length; i++) {
        decisions.push(interpretHunkDecision(batch[i], res.answers, i, settings));
      }
    }
  }

  if (firstFailure) {
    return {
      ok: false,
      reason: firstFailure.reason,
      httpStatus: firstFailure.httpStatus || null,
      error: firstFailure.error,
      resolvedModel,
      usage: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        costUsd: totalCostUsd,
        exactCostUsd,
        estimatedCostUsd,
        costEstimated: hasEstimatedCost,
      },
      latencyMs: maxLatencyMs,
      callCount: results.length,
      succeededCallCount,
      failedCallCount,
      overflowCount: 0,
    };
  }

  return {
    ok: true,
    decisions,
    resolvedModel,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      costUsd: totalCostUsd,
      exactCostUsd,
      estimatedCostUsd,
      costEstimated: hasEstimatedCost,
    },
    latencyMs: maxLatencyMs,
    callCount: results.length,
    succeededCallCount,
    failedCallCount: 0,
    overflowCount: 0,
  };
}

// ============================================================================
// Call #1: Epoch Tail Layout Planner (shifted trailing post-chat optimization)
// ============================================================================

const TAIL_STATIC_ACTION_CRITERIA = Object.freeze({
  hoist_static_to_prefix:
    'Unchanged static world/lore/rules/reference/OOC block whose behavior does not depend on sitting at the very end of the prompt. Hoisting it into the frozen prefix dramatically improves LLM prompt cache hits.',
  keep_at_tail:
    'Recency-critical final formatting rule, jailbreak/output directive, or immediate user-turn wrapper that MUST remain at the end of the prompt to preserve reply quality.',
});

const TAIL_MUTATING_ACTION_CRITERIA = Object.freeze({
  freeze_base_and_diff:
    'Large incrementally growing or updating reference block (such as long-term memory summary, story recap, dossier, or tracker) where freezing the base version in the earlier prefix and appending only per-turn diffs to the tail preserves complete memory while maximizing prompt caching.',
  keep_at_tail:
    'Ephemeral or completely turn-specific prompt block that is rewritten from scratch every turn or must stay verbatim at the very end of the prompt.',
});

const TAIL_ROLE_CRITERIA = Object.freeze({
  system:
    'Reference, memory, lore, rules, or system-framed context that works cleanly as role="system" inside the leading systemInstruction cache zone.',
  keep_role:
    'Dialogue, persona, or user-framed card that should preserve its original role inside the frozen prefix.',
});

const TAIL_RECENCY_CRITERIA = Object.freeze({
  true: 'Moving this block from the trailing tail into the earlier frozen prefix would noticeably degrade reply quality, format adherence, or instruction following.',
  false:
    'Moving this block earlier (with incremental updates appended to the tail when it mutates) keeps reply quality intact while unlocking major prompt cache savings.',
});

const TAIL_LAYOUT_MIN_CONF = 0.65;
const TAIL_LAYOUT_MAX_RECENCY = 0.7;

function selectTopTailCandidates(candidateSlots, limit = 8) {
  const arr = Array.isArray(candidateSlots) ? candidateSlots : [];
  if (arr.length <= limit) return arr;
  return [...arr]
    .sort((a, b) => (Number(b?.estimatedTokens || 0) - Number(a?.estimatedTokens || 0)))
    .slice(0, limit)
    .sort((a, b) => Number(a?.slotIdx ?? 0) - Number(b?.slotIdx ?? 0));
}

const COMPACT_TAIL_STATIC_CRITERIA = Object.freeze({
  hoist_static_to_prefix: 'Static block safe to hoist into frozen prefix.',
  keep_at_tail: 'Recency-critical directive that must stay at tail.',
});

const COMPACT_TAIL_MUTATING_CRITERIA = Object.freeze({
  freeze_base_and_diff: 'Growing reference/memory: freeze base and append diffs.',
  keep_at_tail: 'Turn-specific block that must remain at tail.',
});

const COMPACT_TAIL_ROLE_CRITERIA = Object.freeze({
  system: 'Use role="system" in prefix.',
  keep_role: 'Keep original role in prefix.',
});

const COMPACT_TAIL_RECENCY_CRITERIA = Object.freeze({
  true: 'Moving out of tail harms reply quality.',
  false: 'Moving out of tail keeps quality intact.',
});

const TAIL_LAYOUT_PROFILES = Object.freeze([
  { previewBytes: 760, prevRatio: 0.5, compactQ: false },
  { previewBytes: 380, prevRatio: 0.45, compactQ: false },
  { previewBytes: 180, prevRatio: 0.4, compactQ: false },
  { previewBytes: 96, prevRatio: 0.4, compactQ: false },
  { previewBytes: 120, prevRatio: 0.4, compactQ: true },
  { previewBytes: 64, prevRatio: 0.4, compactQ: true },
]);
function buildTailLayoutPayload(candidateSlots, contextInfo = {}, settings = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = Math.max(1000, Math.trunc(Number(settings?.maxStateBytes) || 24000));
  let list = selectTopTailCandidates(candidateSlots, 8);

  let state = null;
  let questions = null;

  const buildForList = (targetList, prof) => {
    const nextState = {
      task: prof.compactQ
        ? 'Classify trailing post-chat slots to keep tail under 2049 tokens without harming reply quality.'
        : 'Optimize LLM prompt caching (leading systemInstruction Checkpoint #1 and keeping trailing tail under the 2049-token implicit cache deadzone for Checkpoint #2) by classifying each shifted trailing post-chat slot.',
      context: {
        totalMessages: Number(contextInfo.totalMessages || 0),
        postCount: Number(contextInfo.postCount || 0),
        estimatedPostTokens: Number(contextInfo.estimatedPostTokens || 0),
        deadzoneTokenLimit: 2049,
        activeTurnNegOffset: contextInfo.activeTurnNegOffset ?? null,
        ...(contextInfo.singleTurnBaseline ? { singleTurnBaseline: true } : {}),
      },
      slots: targetList.map((slot, idx) => {
        const isMutatingPair =
          !slot.isStatic &&
          slot.prevContent &&
          slot.currContent &&
          slot.prevContent !== slot.currContent &&
          prof.previewBytes > 0;
        const mutBounds = isMutatingPair
          ? computeDiffBounds(slot.prevContent, slot.currContent)
          : null;
        const prevBudget = Math.floor(prof.previewBytes * prof.prevRatio);
        return {
          slotKey: `s${idx}`,
          slotIndexInPost: slot.slotIdx,
          negOffsetFromEnd: slot.negOffset,
          role: slot.role,
          chars: slot.chars,
          estimatedTokens: slot.estimatedTokens,
          isStaticAcrossTurns: Boolean(slot.isStatic),
          isLastMessage: slot.slotIdx === Number(contextInfo.postCount || 0) - 1,
          // Generate current preview directly from computed diff bounds at full previewBytes budget (M2-R4).
          preview: mutBounds
            ? buildCenteredDiffPreview(mutBounds.prefix, mutBounds.diffB, mutBounds.suffix, prof.previewBytes)
            : truncatePreviewBytes(slot.currContent || '', prof.previewBytes),
          ...(!slot.isStatic && slot.prevContent && prevBudget > 0
            ? {
                prevPreview: mutBounds
                  ? buildCenteredDiffPreview(mutBounds.prefix, mutBounds.diffA, mutBounds.suffix, prevBudget)
                  : truncatePreviewBytes(slot.prevContent, prevBudget),
              }
            : {}),
        };
      }),
    };

    const nextQuestions = {};
    const staticCrit = prof.compactQ ? COMPACT_TAIL_STATIC_CRITERIA : TAIL_STATIC_ACTION_CRITERIA;
    const mutCrit = prof.compactQ ? COMPACT_TAIL_MUTATING_CRITERIA : TAIL_MUTATING_ACTION_CRITERIA;
    const roleCrit = prof.compactQ ? COMPACT_TAIL_ROLE_CRITERIA : TAIL_ROLE_CRITERIA;
    const recCrit = prof.compactQ ? COMPACT_TAIL_RECENCY_CRITERIA : TAIL_RECENCY_CRITERIA;

    for (let i = 0; i < targetList.length; i++) {
      const slot = targetList[i];
      const prefix = `s${i}`;
      nextQuestions[`${prefix}_action`] = {
        type: 'choice',
        instructions: prof.compactQ
          ? `s${i} (-${slot.negOffset},${slot.role},~${slot.estimatedTokens}t): ${slot.isStatic ? 'hoist or keep?' : 'freeze_base_and_diff or keep?'}`
          : slot.isStatic
            ? `For static trailing slot "${prefix}" (negOffset=-${slot.negOffset}, role=${slot.role}, ~${slot.estimatedTokens} tok), should we hoist it into the frozen prefix to eliminate deadzone overflow, or keep it at the tail?`
            : slot.singleTurnBaseline
              ? `On this baseline turn, for trailing slot "${prefix}" (negOffset=-${slot.negOffset}, role=${slot.role}, ~${slot.estimatedTokens} tok), should we freeze its base version in the leading prefix and append only future incremental diffs to the tail (ideal for static rules/lore or growing long-term memory/summaries to prevent Turn 1 cache misses), or keep the whole message at the tail?`
              : `For mutating trailing slot "${prefix}" (negOffset=-${slot.negOffset}, role=${slot.role}, ~${slot.estimatedTokens} tok), should we freeze its base version in the prefix and append only per-turn incremental diffs to the tail (ideal for growing long-term memory/summaries), or keep the whole message at the tail?`,
        criteria: slot.isStatic ? staticCrit : mutCrit,
      };

      nextQuestions[`${prefix}_role`] = {
        type: 'choice',
        instructions: prof.compactQ
          ? `s${i}: system or keep_role?`
          : `If slot "${prefix}" is moved into the frozen prefix, should it become role="system" (to join the leading systemInstruction cache block) or keep its original role="${slot.role}"?`,
        criteria: roleCrit,
      };

      nextQuestions[`${prefix}_recency`] = {
        type: 'noul',
        instructions: prof.compactQ
          ? `s${i}: harms quality if moved?`
          : `For slot "${prefix}", would moving it out of the trailing tail noticeably harm reply quality or format adherence?`,
        criteria: recCrit,
      };
    }

    return { state: nextState, questions: nextQuestions };
  };

  let fitted = false;
  for (const prof of TAIL_LAYOUT_PROFILES) {
    const built = buildForList(list, prof);
    state = built.state;
    questions = built.questions;
    if (utf8ByteLength(JSON.stringify({ model, state, questions })) <= maxBytes) {
      fitted = true;
      break;
    }
  }

  while (!fitted && list.length > 1) {
    list = selectTopTailCandidates(list, list.length - 1);
    const built = buildForList(list, TAIL_LAYOUT_PROFILES[TAIL_LAYOUT_PROFILES.length - 1]);
    state = built.state;
    questions = built.questions;
    if (utf8ByteLength(JSON.stringify({ model, state, questions })) <= maxBytes) {
      fitted = true;
    }
  }

  // If even 1 slot with minimum non-empty evidence cannot fit maxBytes, emit empty evaluatedSlots
  // so evaluateTailLayoutWithJev conservatively keeps all tail slots with 0 API calls (M2-R1).
  if (!fitted) {
    list = [];
    const built = buildForList(list, TAIL_LAYOUT_PROFILES[TAIL_LAYOUT_PROFILES.length - 1]);
    state = built.state;
    questions = built.questions;
  }

  return { model, state, questions, evaluatedSlots: list };
}
function interpretTailLayoutDecision(slot, answers, index) {
  if (!slot || slot.lockedKeepAtTail) {
    return {
      negOffset: slot?.negOffset ?? 0,
      slotIdx: slot?.slotIdx ?? index,
      role: slot?.role || 'user',
      action: 'keep_at_tail',
      hoistRole: 'keep_role',
      actionConfidence: 1,
      recencyProb: 1,
      locked: true,
      fallbackReason: slot?.lockReason || 'locked',
    };
  }

  const prefix = `s${index}`;
  const actionAns = answers?.[`${prefix}_action`] || null;
  const roleAns = answers?.[`${prefix}_role`] || null;
  const recencyAns = answers?.[`${prefix}_recency`] || null;

  let rawAction = actionAns?.choice || 'keep_at_tail';
  const actionConfidence = Number(actionAns?.confidence ?? 0);
  const recencyProb = Number.isFinite(Number(recencyAns?.noul)) ? Number(recencyAns.noul) : 0.5;

  // Enforce consistency between static/mutating slots and action type.
  if (slot.isStatic && rawAction === 'freeze_base_and_diff') {
    rawAction = 'hoist_static_to_prefix';
  } else if (!slot.isStatic && rawAction === 'hoist_static_to_prefix') {
    rawAction = 'freeze_base_and_diff';
  }

  let action = 'keep_at_tail';
  let fallbackReason = null;
  if (rawAction === 'hoist_static_to_prefix' || rawAction === 'freeze_base_and_diff') {
    // Large (>= 1,000 tok) low-recency slots single-handedly threaten the 2,049-token deadzone:
    // accept moderate confidence (>= 0.55) when recency risk is clearly low (<= 0.55).
    const effectiveMinConf =
      Number(slot.estimatedTokens || 0) >= 1000 && recencyProb <= 0.55
        ? 0.55
        : TAIL_LAYOUT_MIN_CONF;
    if (actionConfidence < effectiveMinConf) {
      fallbackReason = 'low_confidence';
    } else if (recencyProb >= TAIL_LAYOUT_MAX_RECENCY) {
      fallbackReason = 'high_recency_sensitivity';
    } else {
      action = rawAction;
    }
  }

  const roleConfidence = Number(roleAns?.confidence ?? 0);
  const hoistRole =
    slot.role === 'system'
      ? 'system'
      : roleAns?.choice === 'system' && roleConfidence >= 0.55
        ? 'system'
        : 'keep_role';

  return {
    negOffset: slot.negOffset,
    slotIdx: slot.slotIdx,
    role: slot.role,
    isStatic: Boolean(slot.isStatic),
    action,
    hoistRole,
    actionConfidence,
    recencyProb,
    locked: false,
    fallbackReason,
  };
}
async function evaluateTailLayoutWithJev({
  candidateSlots,
  contextInfo = {},
  apiKey,
  settings,
  fetchFn = null,
  api = null,
}) {
  const list = selectTopTailCandidates(candidateSlots, 8);
  if (list.length === 0) {
    return {
      ok: true,
      decisions: [],
      resolvedModel: resolveModelSlug(settings),
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: 0,
      callCount: 0,
      succeededCallCount: 0,
      failedCallCount: 0,
    };
  }

  const payload = buildTailLayoutPayload(list, contextInfo, settings);
  if (payload.evaluatedSlots.length === 0) {
    return {
      ok: true,
      decisions: [],
      resolvedModel: payload.model,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: 0,
      callCount: 0,
      succeededCallCount: 0,
      failedCallCount: 0,
    };
  }
  const res = await callJevDecisions({
    apiKey,
    provider: resolveApiProvider(settings),
    endpointUrl: resolveApiEndpoint(settings),
    model: payload.model,
    state: payload.state,
    questions: payload.questions,
    timeoutMs: settings?.timeoutMs ?? 4000,
    fetchFn,
    api,
  });

  if (!res.ok) {
    return {
      ok: false,
      reason: res.reason,
      httpStatus: res.httpStatus || null,
      error: res.error,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: res.latencyMs || 0,
      callCount: 1,
      succeededCallCount: 0,
      failedCallCount: 1,
    };
  }

  const decisions = payload.evaluatedSlots.map((slot, idx) =>
    interpretTailLayoutDecision(slot, res.answers, idx)
  );
  const costUsd = res.usage?.costUsd || 0;
  const costEstimated = Boolean(res.usage?.costEstimated);

  return {
    ok: true,
    decisions,
    resolvedModel: res.resolvedModel || payload.model,
    usage: {
      inputTokens: res.usage?.inputTokens || 0,
      outputTokens: res.usage?.outputTokens || 0,
      costUsd,
      exactCostUsd: costEstimated ? 0 : costUsd,
      estimatedCostUsd: costEstimated ? costUsd : 0,
      costEstimated,
    },
    latencyMs: res.latencyMs || 0,
    callCount: 1,
    succeededCallCount: 1,
    failedCallCount: 0,
  };
}

// ============================================================================
// Call #3: Conditional Adaptive Tail Refinement (NEVER drops memory_summary)
// ============================================================================

const REFINEMENT_MIN_CONF = 0.65;
function selectTopRefinementCandidates(candidates, limit = 8) {
  const arr = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (arr.length <= limit) return arr;
  return [...arr]
    .map((c, idx) => {
      const selectedTok = Number(c.selectedTokens || 0);
      const minimalTok = Number(c.minimalTokens || 0);
      const isMemory = c.sourceCategory === 'memory_summary';
      const savable = isMemory ? Math.max(0, selectedTok - minimalTok) : selectedTok;
      return { c, idx, score: Math.max(savable, Math.floor(selectedTok * 0.5)), selectedTok };
    })
    .sort((a, b) => b.score - a.score || b.selectedTok - a.selectedTok || a.idx - b.idx)
    .slice(0, limit)
    .map((item) => item.c);
}

const TAIL_REFINEMENT_PROFILES = Object.freeze([
  { previewBytes: 560, minRatio: 0.6, compactQ: false },
  { previewBytes: 300, minRatio: 0.55, compactQ: false },
  { previewBytes: 160, minRatio: 0.5, compactQ: false },
  { previewBytes: 80, minRatio: 0.45, compactQ: false },
  { previewBytes: 120, minRatio: 0.5, compactQ: true },
  { previewBytes: 64, minRatio: 0.5, compactQ: true },
]);
function buildTailRefinementPayload(candidates, tailContext = {}, settings = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = Math.max(1000, Math.trunc(Number(settings?.maxStateBytes) || 24000));
  let list = selectTopRefinementCandidates(candidates, 8);

  let state = null;
  let questions = null;

  const buildForList = (targetList, prof) => {
    const nextState = {
      task: prof.compactQ
        ? 'Refine large tail delta; NEVER drop memory_summary (only keep or tighten to minimal).'
        : 'Refine a large per-turn tail delta block to eliminate bloat and redundant noise so the prompt tail stays compact for implicit caching. CRITICAL RULE: Never drop or discard long-term memory (memory_summary) entries; memory_summary items may ONLY be kept as-is or tightened to a strictly complete minimal boundary that still contains the full newly added/changed memory content.',
      tailContext: {
        preliminaryDeltaTokens: Number(tailContext.preliminaryDeltaTokens || 0),
        keptPostTokens: Number(tailContext.keptPostTokens || 0),
        deadzoneTokenLimit: 2049,
      },
      candidates: targetList.map((c, idx) => ({
        key: `r${idx}`,
        hunkId: c.hunkId,
        sourceCategory: c.sourceCategory,
        positionLabel: prof.compactQ && c.positionLabel
          ? truncatePreviewBytes(String(c.positionLabel), 48)
          : c.positionLabel || null,
        selectedLevel: c.selectedLevel || null,
        selectedTokens: c.selectedTokens || 0,
        selectedPreview: truncatePreviewBytes(c.selectedText || '', prof.previewBytes),
        ...(c.minimalText
          ? {
              minimalLevel: c.minimalLevel,
              minimalTokens: c.minimalTokens || 0,
              ...(prof.minRatio > 0 && prof.previewBytes > 0
                ? {
                    minimalPreview: truncatePreviewBytes(
                      c.minimalText,
                      Math.floor(prof.previewBytes * prof.minRatio)
                    ),
                  }
                : {}),
            }
          : {}),
      })),
    };

    const nextQuestions = {};
    for (let i = 0; i < targetList.length; i++) {
      const c = targetList[i];
      const prefix = `r${i}`;
      const isMemory = c.sourceCategory === 'memory_summary';
      const hasMinimal = Boolean(
        c.minimalText && c.selectedText && c.minimalText.length < c.selectedText.length
      );

      const criteria = {
        keep_selected: prof.compactQ
          ? 'Keep full selected block.'
          : 'The currently selected block needs its full surrounding context to remain clear and accurate; keep it unchanged.',
      };
      if (hasMinimal) {
        criteria.tighten_to_minimal = prof.compactQ
          ? 'Tighten to self-contained minimal candidate.'
          : 'The smaller minimal candidate already contains the complete meaningful change clearly on its own; tighten to minimal to save tail delta tokens without losing information.';
      }
      if (!isMemory) {
        criteria.drop_redundant_noise = prof.compactQ
          ? 'Drop redundant non-memory noise.'
          : 'This non-memory item is redundant, already covered elsewhere, or minor cosmetic/formatting churn that can be safely omitted from the tail delta.';
      }

      nextQuestions[`${prefix}_refine`] = {
        type: 'choice',
        instructions: prof.compactQ
          ? isMemory
            ? `r${i} (memory,~${c.selectedTokens}t): keep or tighten (NEVER drop)?`
            : `r${i} (${c.sourceCategory},~${c.selectedTokens}t): keep, tighten, or drop?`
          : isMemory
            ? `For long-term memory entry "${prefix}" (${c.hunkId}, ~${c.selectedTokens} tok), NEVER drop it. Choose whether to keep the selected block or tighten it to the minimal candidate (~${c.minimalTokens || c.selectedTokens} tok) if the minimal block is completely self-contained.`
            : `For tail delta entry "${prefix}" (${c.hunkId}, category=${c.sourceCategory}, ~${c.selectedTokens} tok), choose whether to keep it, tighten to minimal${hasMinimal ? ` (~${c.minimalTokens} tok)` : ''}, or drop it as redundant noise.`,
        criteria,
      };
    }

    return { state: nextState, questions: nextQuestions };
  };

  let fitted = false;
  for (const prof of TAIL_REFINEMENT_PROFILES) {
    const built = buildForList(list, prof);
    state = built.state;
    questions = built.questions;
    if (utf8ByteLength(JSON.stringify({ model, state, questions })) <= maxBytes) {
      fitted = true;
      break;
    }
  }

  while (!fitted && list.length > 1) {
    list = selectTopRefinementCandidates(list, list.length - 1);
    const built = buildForList(list, TAIL_REFINEMENT_PROFILES[TAIL_REFINEMENT_PROFILES.length - 1]);
    state = built.state;
    questions = built.questions;
    if (utf8ByteLength(JSON.stringify({ model, state, questions })) <= maxBytes) {
      fitted = true;
    }
  }

  // If even 1 candidate with minimum non-empty evidence cannot fit maxBytes, emit empty evaluatedCandidates
  // so evaluateTailRefinementWithJev conservatively keeps all delta items with 0 API calls (M2-R1).
  if (!fitted) {
    list = [];
    const built = buildForList(list, TAIL_REFINEMENT_PROFILES[TAIL_REFINEMENT_PROFILES.length - 1]);
    state = built.state;
    questions = built.questions;
  }

  return { model, state, questions, evaluatedCandidates: list };
}
function interpretTailRefinementDecision(candidate, answers, index) {
  const prefix = `r${index}`;
  const ans = answers?.[`${prefix}_refine`] || null;
  const rawChoice = ans?.choice || 'keep_selected';
  const confidence = Number(ans?.confidence ?? 0);
  const isMemory = candidate?.sourceCategory === 'memory_summary';
  const hasValidMinimal = Boolean(
    candidate?.minimalText &&
      candidate?.selectedText &&
      candidate.minimalText.length < candidate.selectedText.length
  );

  let action = 'keep_selected';
  let rejectedReason = null;

  if (confidence >= REFINEMENT_MIN_CONF) {
    if (rawChoice === 'drop_redundant_noise') {
      if (isMemory) {
        // Hard invariant: long-term memory entries are NEVER dropped!
        action = 'keep_selected';
        rejectedReason = 'memory_protected_from_drop';
      } else {
        action = 'drop_redundant_noise';
      }
    } else if (rawChoice === 'tighten_to_minimal') {
      if (hasValidMinimal) {
        action = 'tighten_to_minimal';
      } else {
        action = 'keep_selected';
        rejectedReason = 'no_smaller_minimal_candidate';
      }
    }
  } else if (rawChoice !== 'keep_selected') {
    rejectedReason = 'low_confidence';
  }

  return {
    entryId: candidate?.entryId ?? index,
    hunkId: candidate?.hunkId || null,
    sourceCategory: candidate?.sourceCategory || 'other_dynamic',
    action,
    confidence,
    rejectedReason,
  };
}
async function evaluateTailRefinementWithJev({
  candidates,
  tailContext = {},
  apiKey,
  settings,
  fetchFn = null,
  api = null,
}) {
  const list = selectTopRefinementCandidates(candidates, 8);
  if (list.length === 0) {
    return {
      ok: true,
      decisions: [],
      resolvedModel: resolveModelSlug(settings),
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: 0,
      callCount: 0,
      succeededCallCount: 0,
      failedCallCount: 0,
    };
  }

  const payload = buildTailRefinementPayload(list, tailContext, settings);
  if (payload.evaluatedCandidates.length === 0) {
    return {
      ok: true,
      decisions: [],
      resolvedModel: payload.model,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: 0,
      callCount: 0,
      succeededCallCount: 0,
      failedCallCount: 0,
    };
  }
  const res = await callJevDecisions({
    apiKey,
    provider: resolveApiProvider(settings),
    endpointUrl: resolveApiEndpoint(settings),
    model: payload.model,
    state: payload.state,
    questions: payload.questions,
    timeoutMs: settings?.timeoutMs ?? 4000,
    fetchFn,
    api,
  });

  if (!res.ok) {
    return {
      ok: false,
      reason: res.reason,
      httpStatus: res.httpStatus || null,
      error: res.error,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        exactCostUsd: 0,
        estimatedCostUsd: 0,
        costEstimated: false,
      },
      latencyMs: res.latencyMs || 0,
      callCount: 1,
      succeededCallCount: 0,
      failedCallCount: 1,
    };
  }

  const decisions = payload.evaluatedCandidates.map((c, idx) =>
    interpretTailRefinementDecision(c, res.answers, idx)
  );
  const costUsd = res.usage?.costUsd || 0;
  const costEstimated = Boolean(res.usage?.costEstimated);

  return {
    ok: true,
    decisions,
    resolvedModel: res.resolvedModel || payload.model,
    usage: {
      inputTokens: res.usage?.inputTokens || 0,
      outputTokens: res.usage?.outputTokens || 0,
      costUsd,
      exactCostUsd: costEstimated ? 0 : costUsd,
      estimatedCostUsd: costEstimated ? costUsd : 0,
      costEstimated,
    },
    latencyMs: res.latencyMs || 0,
    callCount: 1,
    succeededCallCount: 1,
    failedCallCount: 0,
  };
}
async function testJevConnection({ apiKey, settings, fetchFn = null, api = null }) {
  const provider = resolveApiProvider(settings);
  const endpointUrl = resolveApiEndpoint(settings);
  const model = resolveModelSlug(settings);
  const pingLabel =
    provider === 'typesafe'
      ? 'Jevcache TypeSafe API connectivity check'
      : provider === 'custom'
        ? 'Jevcache Custom System One API connectivity check'
        : 'Jevcache OpenRouter connectivity check';
  const defaultTimeout =
    provider === 'custom'
      ? Math.min(15000, Math.max(5000, settings?.timeoutMs || 4000))
      : Math.min(8000, Math.max(3000, settings?.timeoutMs || 4000));
  return callJevDecisions({
    apiKey,
    provider,
    endpointUrl,
    model,
    state: { ping: pingLabel, status: 'ok' },
    questions: {
      ready: {
        type: 'noul',
        instructions: 'Does the state report status ok?',
        criteria: {
          true: 'The state indicates ok.',
          false: 'The state indicates an error or missing status.',
        },
      },
    },
    timeoutMs: defaultTimeout,
    fetchFn,
    api,
  });
}

  // ===== src/scope.js =====
const CONTINUE_SENTINEL = '[Continue the last response]';
const DELTA_MSG_NAME = '__jevcache_delta__';

const NON_CHAT_MEMOS = new Set([
  'NewChat',
  'NewChatExample',
  'supaMemory',
  'supaPrompt',
  'hypaMemory',
  'inlay',
  'example',
]);

function cloneNestedValue(val, depth = 0) {
  if (val === null || typeof val !== 'object' || depth > 8) return val;
  if (Array.isArray(val)) return val.map((item) => cloneNestedValue(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneNestedValue(v, depth + 1);
  }
  return out;
}

/**
 * @param {RisuMessage} msg
 * @returns {RisuMessage}
 */
function cloneMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  if (Array.isArray(msg.content)) {
    copy.content = cloneNestedValue(msg.content);
  }
  if (Array.isArray(msg.parts)) {
    copy.parts = cloneNestedValue(msg.parts);
  }
  if (msg.inlineData && typeof msg.inlineData === 'object') {
    copy.inlineData = cloneNestedValue(msg.inlineData);
  }
  if (Array.isArray(msg.multimodals)) {
    copy.multimodals = cloneNestedValue(msg.multimodals);
  }
  if (Array.isArray(msg.images)) {
    copy.images = cloneNestedValue(msg.images);
  }
  if (Array.isArray(msg.attr)) {
    copy.attr = [...msg.attr];
  }
  if (Array.isArray(msg.thoughts)) {
    copy.thoughts = [...msg.thoughts];
  }
  return copy;
}

/**
 * @param {RisuMessage[]} messages
 * @returns {RisuMessage[]}
 */
function cloneMessages(messages) {
  return Array.isArray(messages) ? messages.map(cloneMessage) : [];
}

function serializeMultimodalPayload(obj) {
  if (obj == null) return '';
  if (typeof obj === 'string') return obj;
  if (typeof obj !== 'object') return String(obj);
  try {
    return JSON.stringify(obj);
  } catch {
    return String(obj);
  }
}
function collectMultimodalParts(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const parts = [];
  if (Array.isArray(msg.multimodals) && msg.multimodals.length > 0) {
    for (const m of msg.multimodals) {
      if (!m) continue;
      const inline = m.inlineData || m.inline_data || null;
      const payload =
        typeof m.base64 === 'string'
          ? m.base64
          : typeof m.data === 'string'
            ? m.data
            : typeof m.url === 'string'
              ? m.url
              : typeof inline?.data === 'string'
                ? inline.data
                : serializeMultimodalPayload(m);
      const mediaType =
        m.mimeType || m.mime_type || m.mediaType || inline?.mimeType || inline?.mime_type || m.type || 'unknown';
      parts.push({ kind: 'mm', mediaType: String(mediaType), id: String(m.id || ''), payload });
    }
  }
  if (Array.isArray(msg.images) && msg.images.length > 0) {
    for (const img of msg.images) {
      if (!img) continue;
      const inline = img.inlineData || img.inline_data || null;
      const payload =
        typeof img === 'string'
          ? img
          : typeof img.data === 'string'
            ? img.data
            : typeof img.url === 'string'
              ? img.url
              : typeof img.base64 === 'string'
                ? img.base64
                : typeof inline?.data === 'string'
                  ? inline.data
                  : serializeMultimodalPayload(img);
      const mediaType =
        typeof img === 'string'
          ? 'image'
          : img.mediaType || img.mimeType || img.mime_type || inline?.mimeType || inline?.mime_type || img.type || 'unknown';
      parts.push({ kind: 'img', mediaType: String(mediaType), id: String(img?.id || ''), payload });
    }
  }
  const topInline = msg.inlineData || msg.inline_data;
  if (topInline && typeof topInline === 'object') {
    const list = Array.isArray(topInline) ? topInline : [topInline];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const payload = typeof item.data === 'string' ? item.data : serializeMultimodalPayload(item);
      const mediaType = item.mimeType || item.mime_type || item.type || 'inlineData';
      parts.push({ kind: 'inlineData', mediaType: String(mediaType), id: String(item.id || ''), payload });
    }
  }
  const collectContentArray = (arr, kindPrefix) => {
    if (!Array.isArray(arr) || arr.length === 0) return;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const inline = item.inlineData || item.inline_data || null;
      const imageUrl = item.image_url || item.imageUrl || null;
      const source = item.source && typeof item.source === 'object' ? item.source : null;
      const isNonTextTyped = typeof item.type === 'string' && item.type !== 'text' && item.type !== 'input_text';
      if (!inline && !imageUrl && !source && !isNonTextTyped && typeof item.base64 !== 'string') {
        continue;
      }
      const payload =
        typeof inline?.data === 'string'
          ? inline.data
          : typeof imageUrl === 'string'
            ? imageUrl
            : typeof imageUrl?.url === 'string'
              ? imageUrl.url
              : typeof source?.data === 'string'
                ? source.data
                : typeof source?.url === 'string'
                  ? source.url
                  : typeof item.base64 === 'string'
                    ? item.base64
                    : typeof item.data === 'string'
                      ? item.data
                      : serializeMultimodalPayload(item);
      const mediaType =
        inline?.mimeType ||
        inline?.mime_type ||
        source?.media_type ||
        source?.mediaType ||
        item.mimeType ||
        item.mime_type ||
        item.type ||
        'unknown';
      parts.push({ kind: kindPrefix, mediaType: String(mediaType), id: String(item.id || ''), payload });
    }
  };
  collectContentArray(msg.content, 'content_part');
  collectContentArray(msg.parts, 'part');
  return parts;
}
function multimodalFingerprint(msg) {
  const collected = collectMultimodalParts(msg);
  if (collected.length === 0) return '';
  const partHashes = collected.map((p) => {
    // Hash the FULL payload (never head/tail slicing) so mid-image edits are always detected (H4).
    const payloadHash = hashText(p.payload);
    return `${p.kind}:${p.mediaType}:${p.id}:${p.payload.length}:${payloadHash}`;
  });
  return hashText(partHashes.join('|'));
}
function hasStructuredContent(msg) {
  return Boolean(msg && typeof msg === 'object' && (Array.isArray(msg.content) || Array.isArray(msg.parts)));
}
function hasMultimodal(msg) {
  return collectMultimodalParts(msg).length > 0;
}
function messageFingerprint(msg) {
  if (!msg || typeof msg !== 'object') return 'null';
  const role = String(msg.role || '');
  const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
  const parts = Array.isArray(msg.parts) ? JSON.stringify(msg.parts) : '';
  const name = typeof msg.name === 'string' ? msg.name : '';
  const mm = multimodalFingerprint(msg);
  return hashText(`${role}\x00${name}\x00${mm}\x00${content}\x00${parts}`);
}
function rawMessagesHash(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return hashText(list.map((m) => `${m?.memo || ''}:${messageFingerprint(m)}`).join('\n'));
}
function isDeltaMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.name === DELTA_MSG_NAME) return true;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trimStart();
    if (trimmed.startsWith(`<${DELTA_TAGS.envelope}`)) return true;
  }
  return false;
}
function isActiveLorebookMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.name === ACTIVE_LOREBOOK_MSG_NAME) return true;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trimStart();
    if (trimmed.startsWith(`<${LOREBOOK_TAGS.activeEnvelope}`)) return true;
  }
  return false;
}
function isLorebookPoolMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.name === LOREBOOK_POOL_MSG_NAME) return true;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trimStart();
    if (trimmed.startsWith(`<${LOREBOOK_TAGS.poolEnvelope}`)) return true;
  }
  return false;
}
function isJevcacheSyntheticMessage(msg) {
  return isDeltaMessage(msg) || isActiveLorebookMessage(msg) || isLorebookPoolMessage(msg);
}

function isNewChatMarker(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.memo === 'NewChat') return true;
  if (msg.role === 'system' && typeof msg.content === 'string' && msg.content.trim() === '[Start a new chat]') {
    return true;
  }
  return false;
}

function hasLineBoundedText(haystack, needle) {
  let pos = haystack.indexOf(needle);
  while (pos >= 0) {
    const end = pos + needle.length;
    if ((pos === 0 || haystack[pos - 1] === '\n') && (end === haystack.length || haystack[end] === '\n')) {
      return true;
    }
    pos = haystack.indexOf(needle, pos + 1);
  }
  return false;
}
function isChatTurnMessage(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'user' && msg.role !== 'assistant') return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (typeof msg.memo === 'string' && NON_CHAT_MEMOS.has(msg.memo)) return false;
  if (isContinueMessage(msg)) return true;
  // RisuAI natively tags actual chat turns with `removable: true` in beforeRequest.
  if (msg.removable === true) return true;
  if (chatMessageIds && chatMessageIds.size > 0) {
    return typeof msg.memo === 'string' && chatMessageIds.has(msg.memo);
  }
  if (typeof msg.memo === 'string' && msg.memo.trim()) {
    return true;
  }
  return false;
}

/**
 * Partition a RisuAI OpenAIChat[] array into:
 * - preChat: system/character/lorebook messages before the conversation history
 * - chatEnd: index of the last actual chat turn message (-1 if none)
 * - chatIndices: indices of all chat turn messages
 * - trailingChatStart: start of the trailing contiguous chat turn block
 * - postChatStart: index where trailing post-history instructions begin (messages.length if none)
 */
function partitionMessages(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  const chatIndices = [];
  const rescuedAnchors = new Map();

  for (let i = 0; i < list.length; i++) {
    if (isChatTurnMessage(list[i], chatMessageIds)) {
      chatIndices.push(i);
    }
  }
  // A lone Continue sentinel without any marked chat turns is not an explicit marker set;
  // fall back to `[Start a new chat]` / role scanning so anonymous chat turns stay intact.
  if (chatIndices.length > 0 && chatIndices.every((idx) => isContinueMessage(list[idx]))) {
    chatIndices.length = 0;
  }

  const hasExplicitMarkers = chatIndices.length > 0;

  // Rescue: when explicit removable/chatId markers exist, occasionally the newly submitted
  // last user message loses removable/memo due to a template or plugin wrapper.
  // Match trailing non-chat user message against the latest active user text from chat.message.
  const lastActiveUserData =
    typeof chatMeta?.lastActiveUserData === 'string' ? chatMeta.lastActiveUserData.trim() : '';
  const lastActiveUserChatId =
    typeof chatMeta?.lastActiveUserChatId === 'string' ? chatMeta.lastActiveUserChatId.trim() : '';

  if (hasExplicitMarkers && lastActiveUserData) {
    const normTarget = lastActiveUserData.replace(/\r\n?/g, '\n');
    const curLastIdx = chatIndices[chatIndices.length - 1];
    const curLastMsg = list[curLastIdx];
    const alreadyCovered =
      curLastMsg &&
      curLastMsg.role === 'user' &&
      ((lastActiveUserChatId && curLastMsg.memo === lastActiveUserChatId) ||
        String(curLastMsg.content || '').replace(/\r\n?/g, '\n').includes(normTarget));

    if (!alreadyCovered) {
      const maxWrapperLen = Math.max(1500, normTarget.length * 4);
      let exactOrSuffixIdx = -1;
      let boundedIdx = -1;
      for (let i = list.length - 1; i > curLastIdx; i--) {
        const m = list[i];
        if (!m || m.role !== 'user') continue;
        if (isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
        const normContent = String(m.content || '').replace(/\r\n?/g, '\n');
        const normTrim = normContent.trim();
        if (normTrim === normTarget) {
          exactOrSuffixIdx = i;
          break;
        }
        // Giant post-history memory/lore blocks (e.g. 5k-token summaries quoting short past user
        // inputs like "다음 이어서 계속") must never be misclassified as the active user turn.
        if (normTrim.length > maxWrapperLen) continue;
        if (
          exactOrSuffixIdx < 0 &&
          normTarget.length >= 4 &&
          normTrim.length > normTarget.length &&
          normTrim.endsWith(normTarget) &&
          normTrim[normTrim.length - normTarget.length - 1] === '\n'
        ) {
          exactOrSuffixIdx = i;
        } else if (
          boundedIdx < 0 &&
          normTarget.length >= 6 &&
          normContent.length > normTarget.length &&
          hasLineBoundedText(normContent, normTarget)
        ) {
          boundedIdx = i;
        }
      }
      const chosenIdx = exactOrSuffixIdx >= 0 ? exactOrSuffixIdx : boundedIdx;
      if (chosenIdx >= 0) {
        chatIndices.push(chosenIdx);
        if (lastActiveUserChatId) {
          rescuedAnchors.set(chosenIdx, lastActiveUserChatId);
        }
      }
    }
  }

  // Carry forward surviving previously-rescued turn anchors into historical chat membership when
  // a formatter consistently strips markers (`memo` / `removable`) across turns (H3-R17, H3-R18, H3-R19).
  // Constrain historical rescue strictly to chronologically eligible positions using surrounding
  // anchors (`prevAnchorId` / `nextAnchorId` / `chatIdToIndex`), never allowing an older anchor to
  // bind past a newer active chat turn into post-chat cards, and resolve repeated identical texts
  // via global chronological 1-to-1 correspondence.
  const historicalRescued = Array.isArray(chatMeta?.historicalRescuedAnchors)
    ? chatMeta.historicalRescuedAnchors
    : [];
  if (hasExplicitMarkers && historicalRescued.length > 0 && chatIndices.length > 0) {
    let newChatIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (isNewChatMarker(list[i])) {
        newChatIdx = i;
        break;
      }
    }
    const minHistScan = newChatIdx >= 0 ? newChatIdx + 1 : 0;
    const chatIndexSet = new Set(chatIndices);
    const presentExplicitMemos = new Set();
    const storeIdToIndex = chatMeta?.chatIdToIndex instanceof Map ? chatMeta.chatIdToIndex : null;
    const idToPlacedIndex = new Map();
    for (let i = 0; i < list.length; i++) {
      const mm = typeof list[i]?.memo === 'string' ? list[i].memo.trim() : '';
      if (mm) {
        presentExplicitMemos.add(mm);
        if (chatIndexSet.has(i) && !idToPlacedIndex.has(mm)) {
          idToPlacedIndex.set(mm, i);
        }
      }
    }
    for (const [rIdx, rId] of rescuedAnchors.entries()) {
      if (rId && !idToPlacedIndex.has(rId)) idToPlacedIndex.set(rId, rIdx);
    }
    const boundAnchorIds = new Set(rescuedAnchors.values());
    let addedAnyHistorical = false;

    const normalizedHistorical = [];
    for (let hIdx = 0; hIdx < historicalRescued.length; hIdx++) {
      const anchor = historicalRescued[hIdx];
      const anchorId = typeof anchor?.chatId === 'string' ? anchor.chatId.trim() : '';
      const anchorNorm = typeof anchor?.contentNorm === 'string' ? anchor.contentNorm.trim() : '';
      if (!anchorId || !anchorNorm) continue;
      const storeIdx =
        storeIdToIndex && storeIdToIndex.has(anchorId)
          ? storeIdToIndex.get(anchorId)
          : Number.isInteger(anchor?.storeIndex)
            ? anchor.storeIndex
            : null;
      normalizedHistorical.push({
        order: hIdx,
        anchorId,
        anchorNorm,
        role: anchor?.role || 'user',
        prevAnchorId: typeof anchor?.prevAnchorId === 'string' && anchor.prevAnchorId.trim() ? anchor.prevAnchorId.trim() : null,
        nextAnchorId: typeof anchor?.nextAnchorId === 'string' && anchor.nextAnchorId.trim() ? anchor.nextAnchorId.trim() : null,
        hadNewerTurn: Boolean(anchor?.hadNewerTurn),
        storeIdx,
      });
    }

    const computeChronologicalBounds = (entry, curLast) => {
      let lower = minHistScan;
      let upper = list.length - 1;

      const curLastMsg = list[curLast];
      const curLastId =
        rescuedAnchors.get(curLast) ||
        (typeof curLastMsg?.memo === 'string' ? curLastMsg.memo.trim() : '');
      const curLastStoreIdx =
        curLastId && storeIdToIndex && storeIdToIndex.has(curLastId)
          ? storeIdToIndex.get(curLastId)
          : null;

      // Historical anchors come from prior turns: never allow them to capture post-chat cards
      // beyond a newer active turn (H3-R18).
      const canScanPastCurLast = Boolean(
        !entry.hadNewerTurn &&
          !entry.nextAnchorId &&
          entry.anchorId === lastActiveUserChatId &&
          !(curLastStoreIdx !== null && entry.storeIdx !== null && entry.storeIdx < curLastStoreIdx)
      );
      if (!canScanPastCurLast) {
        upper = Math.min(upper, curLast - 1);
      }

      if (entry.prevAnchorId && idToPlacedIndex.has(entry.prevAnchorId)) {
        lower = Math.max(lower, idToPlacedIndex.get(entry.prevAnchorId) + 1);
      }
      if (entry.nextAnchorId && idToPlacedIndex.has(entry.nextAnchorId)) {
        upper = Math.min(upper, idToPlacedIndex.get(entry.nextAnchorId) - 1);
      }

      if (entry.storeIdx !== null && storeIdToIndex) {
        for (const [placedId, placedIdx] of idToPlacedIndex.entries()) {
          if (!storeIdToIndex.has(placedId)) continue;
          const pStore = storeIdToIndex.get(placedId);
          if (pStore < entry.storeIdx) {
            lower = Math.max(lower, placedIdx + 1);
          } else if (pStore > entry.storeIdx) {
            upper = Math.min(upper, placedIdx - 1);
          }
        }
      }

      for (const other of normalizedHistorical) {
        if (other.anchorId === entry.anchorId) continue;
        const otherPlaced = idToPlacedIndex.get(other.anchorId);
        if (!Number.isInteger(otherPlaced)) continue;
        if (other.order < entry.order) {
          lower = Math.max(lower, otherPlaced + 1);
        } else if (other.order > entry.order) {
          upper = Math.min(upper, otherPlaced - 1);
        }
      }

      return { lower, upper };
    };

    // Resolve anchors iteratively so multi-turn adjacent unmarked chains expand contiguously
    // while strictly honoring chronological bounds and 1-to-1 ordered correspondence (H3-R18, H3-R19).
    let progress = true;
    let passes = 0;
    while (progress && passes < 6) {
      progress = false;
      passes += 1;
      const curFirst = Math.min(...chatIndices);
      const curLast = Math.max(...chatIndices);

      const isRegionEligible = (idx) => {
        if (idx < minHistScan) return false;
        if (idx >= curFirst && idx <= curLast) return true;
        if (idx < curFirst) {
          for (let k = idx + 1; k < curFirst; k++) {
            const mk = list[k];
            if (!mk) return false;
            if (isNewChatMarker(mk)) return false;
            if (isJevcacheSyntheticMessage(mk)) continue;
            if (chatIndexSet.has(k)) continue;
            if (mk.role !== 'user' && mk.role !== 'assistant') return false;
          }
          return true;
        }
        for (let k = curLast + 1; k < idx; k++) {
          const mk = list[k];
          if (!mk) return false;
          if (isJevcacheSyntheticMessage(mk)) continue;
          if (chatIndexSet.has(k)) continue;
          if (mk.role !== 'user' && mk.role !== 'assistant') return false;
        }
        return true;
      };

      const pendingCandidates = [];
      for (const entry of normalizedHistorical) {
        const { anchorId, anchorNorm, role: anchorRole } = entry;
        if (presentExplicitMemos.has(anchorId) || boundAnchorIds.has(anchorId)) continue;
        const { lower, upper } = computeChronologicalBounds(entry, curLast);
        if (lower > upper) continue;

        const maxWrapperLen = Math.max(1500, anchorNorm.length * 4);
        const exactMatches = [];
        const boundedMatches = [];
        for (let i = lower; i <= upper; i++) {
          const m = list[i];
          if (!m || m.role !== anchorRole) continue;
          if (isJevcacheSyntheticMessage(m)) continue;
          if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
          if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
          const mMemo = typeof m.memo === 'string' ? m.memo.trim() : '';
          if (mMemo && chatMessageIds && chatMessageIds.has(mMemo)) continue;
          if (rescuedAnchors.has(i)) continue;
          if (!isRegionEligible(i)) continue;

          const normContent = String(m.content || '').replace(/\r\n?/g, '\n');
          const normTrim = normContent.trim();
          if (normTrim === anchorNorm) {
            exactMatches.push(i);
            continue;
          }
          if (normTrim.length > maxWrapperLen) continue;
          if (
            anchorNorm.length >= 4 &&
            normTrim.length > anchorNorm.length &&
            normTrim.endsWith(anchorNorm) &&
            normTrim[normTrim.length - anchorNorm.length - 1] === '\n'
          ) {
            exactMatches.push(i);
          } else if (
            i < curLast &&
            anchorNorm.length >= 6 &&
            normContent.length > anchorNorm.length &&
            hasLineBoundedText(normContent, anchorNorm)
          ) {
            boundedMatches.push(i);
          }
        }

        const chosenList = exactMatches.length > 0 ? exactMatches : boundedMatches;
        if (chosenList.length === 0) continue;
        pendingCandidates.push({ entry, chosenList, lower, upper });
      }

      // First bind any anchor that has a unique candidate not contested by another anchor in this pass.
      const claimCountByIdx = new Map();
      for (const pc of pendingCandidates) {
        for (const idx of pc.chosenList) {
          claimCountByIdx.set(idx, (claimCountByIdx.get(idx) || 0) + 1);
        }
      }
      let boundThisPass = false;
      for (const pc of pendingCandidates) {
        if (pc.chosenList.length === 1 && claimCountByIdx.get(pc.chosenList[0]) === 1) {
          const chosenIdx = pc.chosenList[0];
          if (!chatIndexSet.has(chosenIdx)) {
            chatIndices.push(chosenIdx);
            chatIndexSet.add(chosenIdx);
            addedAnyHistorical = true;
          }
          rescuedAnchors.set(chosenIdx, pc.entry.anchorId);
          boundAnchorIds.add(pc.entry.anchorId);
          idToPlacedIndex.set(pc.entry.anchorId, chosenIdx);
          progress = true;
          boundThisPass = true;
        }
      }
      if (boundThisPass) continue;

      // Second: when repeated identical-text anchors share the exact same candidate set of equal
      // cardinality (e.g. two unmarked `"X"` turns with `k` anchors and `k` surviving candidates in
      // chronological order), bind them 1-to-1 in chronological order; otherwise remain conservative (H3-R19).
      const bucketsByCandKey = new Map();
      for (const pc of pendingCandidates) {
        const key = `${pc.entry.role}\0${pc.entry.anchorNorm}\0${pc.chosenList.join(',')}`;
        let arr = bucketsByCandKey.get(key);
        if (!arr) {
          arr = [];
          bucketsByCandKey.set(key, arr);
        }
        arr.push(pc);
      }
      for (const group of bucketsByCandKey.values()) {
        const candIndices = group[0].chosenList;
        if (group.length !== candIndices.length) continue;
        const disjointFromOthers = candIndices.every((idx) => claimCountByIdx.get(idx) === group.length);
        if (!disjointFromOthers) continue;
        group.sort((a, b) => {
          if (a.entry.storeIdx !== null && b.entry.storeIdx !== null && a.entry.storeIdx !== b.entry.storeIdx) {
            return a.entry.storeIdx - b.entry.storeIdx;
          }
          return a.entry.order - b.entry.order;
        });
        for (let k = 0; k < group.length; k++) {
          const chosenIdx = candIndices[k];
          const aid = group[k].entry.anchorId;
          if (!chatIndexSet.has(chosenIdx)) {
            chatIndices.push(chosenIdx);
            chatIndexSet.add(chosenIdx);
            addedAnyHistorical = true;
          }
          rescuedAnchors.set(chosenIdx, aid);
          boundAnchorIds.add(aid);
          idToPlacedIndex.set(aid, chosenIdx);
          progress = true;
        }
      }
    }

    if (addedAnyHistorical) {
      chatIndices.sort((a, b) => a - b);
    }
  }

  let trimmedTrailingPrefillCount = 0;
  // Fallback when both `removable` and `memo` markers were stripped:
  // If a `[Start a new chat]` / `NewChat` marker exists, only scan after it so pre-chat
  // [OOC]/character/lorebook user+assistant blocks are never misclassified as chat turns.
  if (chatIndices.length === 0) {
    let newChatIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (isNewChatMarker(list[i])) {
        newChatIdx = i;
        break;
      }
    }
    const startScan = newChatIdx >= 0 ? newChatIdx + 1 : 0;
    let sawNonSystem = newChatIdx >= 0;
    for (let i = startScan; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      if (isJevcacheSyntheticMessage(m)) continue;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
      if (m.role === 'user' || m.role === 'assistant') {
        sawNonSystem = true;
        chatIndices.push(i);
      } else if (sawNonSystem && m.role === 'system') {
        // Inline or trailing system message — do not push as chat turn
      }
    }
    // Exclude confirmed trailing unmarked assistant prefills (e.g. `Narrator prefill:`) and
    // trailing unmarked post-chat user instructions (e.g. `[End] Reply now.`) that do not exist in
    // the live chat store when preceded by the confirmed latest chat turn (H6-R25, H6-R26, H6-R30, H6-R32).
    // When `chatMeta.trimmedTrailingPrefillCount` is explicitly recorded (including `0` for historical
    // partitions), treat that recorded boundary as authoritative and NEVER re-evaluate against the
    // current live store (so edited or deleted historical dialogue remains visible to rewrite detection).
    const storeFps = chatMeta?.storeTurnFingerprints;
    const storeSeq = Array.isArray(chatMeta?.storeTurnSequence) ? chatMeta.storeTurnSequence : null;
    const lastStoreSeqFp =
      storeSeq && storeSeq.length > 0 ? storeSeq[storeSeq.length - 1]?.fp || '' : '';
    const hasAuthoritativePrefillCount = Number.isInteger(chatMeta?.trimmedTrailingPrefillCount);
    const savedPrefillCount = hasAuthoritativePrefillCount
      ? Math.max(0, chatMeta.trimmedTrailingPrefillCount)
      : 0;
    if (
      chatIndices.length >= 2 &&
      (hasAuthoritativePrefillCount ? savedPrefillCount > 0 : Boolean(storeFps && storeFps.size > 0))
    ) {
      while (chatIndices.length >= 2) {
        const tailIdx = chatIndices[chatIndices.length - 1];
        const tailMsg = list[tailIdx];
        if (
          !tailMsg ||
          (tailMsg.role !== 'assistant' && tailMsg.role !== 'user') ||
          isContinueMessage(tailMsg)
        ) {
          break;
        }
        const tailText = typeof tailMsg.content === 'string' ? tailMsg.content.trim() : '';
        if (!tailText) break;
        if (hasAuthoritativePrefillCount) {
          if (trimmedTrailingPrefillCount >= savedPrefillCount) break;
        } else if (tailMsg.role === 'assistant') {
          const shouldTrimByStore = Boolean(
            storeFps &&
              storeFps.size > 0 &&
              !storeFps.has(`assistant\0${tailText}`) &&
              chatIndices.slice(0, -1).some((prevIdx) => {
                const pm = list[prevIdx];
                if (!pm || (pm.role !== 'user' && pm.role !== 'assistant')) return false;
                const pt = typeof pm.content === 'string' ? pm.content.trim() : '';
                return Boolean(pt && storeFps.has(`${pm.role}\0${pt}`));
              })
          );
          if (!shouldTrimByStore) break;
        } else {
          // Trailing unmarked `user` post-chat card (e.g. `[End] Reply now.`): trim ONLY when not
          // in the live store, non-multimodal, AND the live store's latest turn is already present
          // earlier in `chatIndices` (so a modified active user turn is never misclassified).
          const shouldTrimPostUser = Boolean(
            storeFps &&
              storeFps.size > 0 &&
              lastStoreSeqFp &&
              !hasMultimodal(tailMsg) &&
              !storeFps.has(`user\0${tailText}`) &&
              chatIndices.slice(0, -1).some((prevIdx) => {
                const pm = list[prevIdx];
                if (!pm || (pm.role !== 'user' && pm.role !== 'assistant')) return false;
                const pt = typeof pm.content === 'string' ? pm.content.trim() : '';
                return Boolean(pt && `${pm.role}\0${pt}` === lastStoreSeqFp);
              })
          );
          if (!shouldTrimPostUser) break;
        }
        chatIndices.pop();
        trimmedTrailingPrefillCount += 1;
      }
    }
  }

  const chatStart = chatIndices.length > 0 ? chatIndices[0] : list.length;
  const chatEnd = chatIndices.length > 0 ? chatIndices[chatIndices.length - 1] : -1;
  const postChatStart = chatEnd >= 0 ? chatEnd + 1 : list.length;

  // Walk backward from the end of chatIndices to locate the trailing contiguous chat block
  // (important when a prompt template has pinned earlier chat messages + non-chat summaries
  // before a sliding recent chat window).
  let trailingChatStart = chatStart;
  if (chatIndices.length > 0) {
    let k = chatIndices.length - 1;
    while (k > 0 && chatIndices[k] - chatIndices[k - 1] === 1) {
      k -= 1;
    }
    trailingChatStart = chatIndices[k];
  }

  return {
    chatIndices,
    chatStart,
    trailingChatStart,
    hasSplitChatRanges: trailingChatStart > chatStart,
    hasExplicitMarkers,
    rescuedAnchors,
    chatEnd,
    postChatStart,
    trimmedTrailingPrefillCount,
    firstChatId:
      chatIndices.length > 0
        ? rescuedAnchors.get(chatIndices[0]) || getTurnMessageId(list[chatIndices[0]], chatIndices[0])
        : null,
  };
}
function getTurnMessageId(msg, fallbackIndex) {
  if (msg && typeof msg.memo === 'string' && msg.memo.trim() && !NON_CHAT_MEMOS.has(msg.memo)) {
    return msg.memo.trim();
  }
  if (msg && typeof msg.content === 'string' && msg.content.trim()) {
    return `anon:${msg.role || 'user'}:${hashText(msg.content.trim())}`;
  }
  return `idx:${fallbackIndex}`;
}

/**
 * Find the active turn anchor for the current request:
 * - Prefers the trailing non-continue chat message (whether `user` in normal chat,
 *   or `assistant` when the user advances the chat via empty-input Continue/Generate).
 */
function findActiveTurn(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  const entries = buildDisambiguatedEntries(list, part);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.msg && !isContinueMessage(e.msg)) {
      return {
        index: e.index,
        id: e.id,
        role: e.msg.role || 'user',
        message: e.msg,
        messageHash: e.fp,
        precedingId: i > 0 ? entries[i - 1].id : null,
        precedingHash: i > 0 ? entries[i - 1].fp : null,
        chatCount: entries.length,
      };
    }
  }
  return null;
}
function isContinueMessage(msg) {
  if (!msg || typeof msg.content !== 'string') return false;
  return msg.content.trim() === CONTINUE_SENTINEL;
}
function detectContinueRequest(
  messages,
  prevRawMessages,
  chatMessageIds,
  chatMeta = null,
  prevChatMeta = null
) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return false;
  // Explicit RisuAI continue sentinel (check both trailing tail and `part.chatEnd` so
  // presets with 3+ post-chat system/memory cards after CONTINUE_SENTINEL are still detected).
  for (let i = list.length - 1; i >= Math.max(0, list.length - 3); i--) {
    if (isContinueMessage(list[i])) return true;
  }
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  if (part.chatEnd >= 0 && isContinueMessage(list[part.chatEnd])) return true;
  // Trailing chat message is assistant ONLY when it is the exact same assistant turn as before
  // (true "Continue" on the same response, NOT a brand new turn in empty-input RP).
  if (part.chatEnd >= 0 && list[part.chatEnd]?.role === 'assistant') {
    if (Array.isArray(prevRawMessages) && prevRawMessages.length > 0) {
      const prevPart = partitionMessages(
        prevRawMessages,
        chatMessageIds,
        prevChatMeta !== null ? prevChatMeta : chatMeta
      );
      const prevEnd = prevPart.chatEnd;
      const currEndId = getTurnMessageId(list[part.chatEnd], part.chatEnd);
      const prevEndId = prevEnd >= 0 ? getTurnMessageId(prevRawMessages[prevEnd], prevEnd) : null;
      if (prevEnd >= 0 && prevEndId === currEndId) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Helper to check whether two aligned trailing messages carry distinct live chat UUID memos
 * (meaning they are distinct conversation turns that merely share identical text, NOT a shifted suffix).
 */
function hasDistinctChatUuids(pm, cm, chatMessageIds) {
  if (!chatMessageIds || chatMessageIds.size === 0) return false;
  const pMemo = typeof pm?.memo === 'string' && chatMessageIds.has(pm.memo) ? pm.memo : '';
  const cMemo = typeof cm?.memo === 'string' && chatMessageIds.has(cm.memo) ? cm.memo : '';
  if (pMemo && cMemo && pMemo !== cMemo) return true;
  if (pMemo && !cMemo) return true;
  if (!pMemo && cMemo) return true;
  return false;
}

/**
 * Detect a trailing post-chat suffix (e.g., depth-injected cards before the latest user turn,
 * post-history instructions, trailing `[System]` memory summaries, and static trailing user/OOC cards)
 * that shifts right together as the chat grows (`curr.length > prev.length`), even when `memo` markers
 * were stripped or trailing cards look like `user`/`assistant` messages.
 */
function detectShiftedPostSuffix(prevRawMessages, currRawMessages, chatMessageIds) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const prevLen = prev.length;
  const currLen = curr.length;
  if (prevLen < 3 || currLen <= prevLen) {
    return { postCount: 0, exactMatchCount: 0 };
  }

  // Never scan backward into or past `[Start a new chat]` / `NewChat`.
  let prevNewChatIdx = -1;
  for (let i = 0; i < prevLen; i++) {
    if (isNewChatMarker(prev[i])) {
      prevNewChatIdx = i;
      break;
    }
  }

  const maxScan = Math.min(12, prevLen - 1 - Math.max(0, prevNewChatIdx));
  let k = 0;
  let exactMatchCount = 0;
  let shiftedCount = 0;
  let totalExactChars = 0;
  let hasSystemInSuffix = false;

  while (k < maxScan) {
    const pIdx = prevLen - 1 - k;
    const cIdx = currLen - 1 - k;
    const pm = prev[pIdx];
    const cm = curr[cIdx];
    if (!pm || !cm) break;
    if (isNewChatMarker(pm) || isNewChatMarker(cm)) break;
    if (hasDistinctChatUuids(pm, cm, chatMessageIds)) break;

    const pmFp = messageFingerprint(pm);
    const cmFp = messageFingerprint(cm);
    const unshiftedMatch = Boolean(curr[pIdx] && pmFp === messageFingerprint(curr[pIdx]));

    if (pmFp === cmFp) {
      exactMatchCount += 1;
      if (!unshiftedMatch) shiftedCount += 1;
      totalExactChars += String(pm.content || '').trim().length;
      if (pm.role === 'system') hasSystemInSuffix = true;
      k += 1;
      continue;
    }

    // Stop if prev[pIdx] stayed put at the exact same unshifted index in curr
    // (it belongs to the unshifted conversation prefix, NOT a shifted trailing suffix).
    if (unshiftedMatch) {
      break;
    }

    // Allow a single-slot mutated block inside the shifted suffix (e.g. a trailing `[System]`
    // memory summary at `total-2`, or the active user turn right after a depth-1 injected card)
    // ONLY when it keeps the same role, did not stay unshifted, and is immediately preceded by
    // an exact matching shifted suffix message at `k + 1` (which also did not stay unshifted).
    if (k + 1 < maxScan && pm.role === cm.role) {
      const pPrevIdx = pIdx - 1;
      const cPrevIdx = cIdx - 1;
      const pPrev = prev[pPrevIdx];
      const cPrev = curr[cPrevIdx];
      if (
        pPrev &&
        cPrev &&
        !isNewChatMarker(pPrev) &&
        !isNewChatMarker(cPrev) &&
        !hasDistinctChatUuids(pPrev, cPrev, chatMessageIds) &&
        !(curr[pPrevIdx] && messageFingerprint(pPrev) === messageFingerprint(curr[pPrevIdx])) &&
        messageFingerprint(pPrev) === messageFingerprint(cPrev)
      ) {
        shiftedCount += 1;
        if (pm.role === 'system') hasSystemInSuffix = true;
        k += 1;
        continue;
      }
    }

    break;
  }

  // Require strong structural evidence + at least one genuinely shifted position so pure
  // append-only repeated short user/assistant replies ("hi"/"ok") are never misclassified.
  if (
    shiftedCount >= 1 &&
    ((exactMatchCount >= 2 && (hasSystemInSuffix || totalExactChars >= 120)) ||
      (k === 1 && prev[prevLen - 1]?.role === 'system'))
  ) {
    return { postCount: k, exactMatchCount };
  }

  return { postCount: 0, exactMatchCount: 0 };
}

/**
 * Validate whether a previously detected shifted post-chat suffix count still holds
 * between `prevRawMessages` and `currRawMessages` (including when total length stayed equal,
 * e.g. under a maxContext cap or reroll).
 */
function validateDetectedPostCount(prevRawMessages, currRawMessages, detectedPostCount, chatMessageIds) {
  const count = Number(detectedPostCount) || 0;
  if (count <= 0) return 0;
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (prev.length <= count + 1 || curr.length <= count + 1) return 0;

  let exactMatches = 0;
  let hasSystem = false;
  for (let k = 0; k < count; k++) {
    const pm = prev[prev.length - 1 - k];
    const cm = curr[curr.length - 1 - k];
    if (!pm || !cm) return 0;
    if (isNewChatMarker(pm) || isNewChatMarker(cm)) return 0;
    if (hasDistinctChatUuids(pm, cm, chatMessageIds)) return 0;
    if (pm.role === 'system' && cm.role === 'system') hasSystem = true;
    if (messageFingerprint(pm) === messageFingerprint(cm)) {
      exactMatches += 1;
    }
  }

  if (exactMatches >= 2 || (count === 1 && hasSystem)) {
    return count;
  }
  return 0;
}

const STRUCTURAL_HEADER_RE =
  /^(?:\[(?:system|world|lore|lorebook|character|char|persona|note|memory|rule|rules|context|scenario|instruction|ooc|meta)\b|#{1,4}\s|<[A-Za-z가-힣_]|---+\s*$)/i;

function isPromotablePreChatUser(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'user') return false;
  if (hasMultimodal(msg)) return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (msg.removable === true) return false;
  if (typeof msg.memo === 'string' && chatMessageIds && chatMessageIds.has(msg.memo)) return false;
  return typeof msg.content === 'string' && msg.content.trim().length > 0;
}

/**
 * Position-agnostic, preset-independent role normalization for frozen `preChat` messages.
 * Promotes eligible static/lorebook/world `user` messages in `preChat` to `role: 'system'` so
 * OpenAI-to-Gemini/Vertex proxies that cache `systemInstruction` achieve high server cache hit rates
 * regardless of where those blocks sit in any RisuAI preset.
 *
 * Modes:
 * - `'smart'`: Preserves `user` -> `assistant` few-shot/OOC dialogue pairs intact (never orphans an
 *   `assistant` reply), while promoting non-dialogue `user` runs (>= 400 chars or structural header)
 *   and large leading blocks before a paired `user` turn. Never touches multimodal, `example_*`,
 *   or live chat messages.
 * - `'all_prechat'`: Promotes every eligible `user` message in `preChat`.
 * - `'off'`: No role modification.
 */
function measureTopSystemChars(messages) {
  const arr = Array.isArray(messages) ? messages : [];
  let chars = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]?.role !== 'system') break;
    chars += String(arr[i]?.content || '').length;
  }
  return chars;
}
function promotePreChatMessages(
  preChatMessages,
  { mode = 'smart', hoistToTop = false, chatMessageIds = null, hasLaterNonSystem = true } = {}
) {
  let list = cloneMessages(preChatMessages);

  if (mode === 'off' || list.length === 0) {
    return {
      messages: list,
      promotedCount: 0,
      promotedChars: 0,
      hoistedCount: 0,
      topSystemChars: measureTopSystemChars(list),
    };
  }

  const promotedIndices = new Set();

  if (mode === 'all_prechat') {
    for (let i = 0; i < list.length; i++) {
      if (isPromotablePreChatUser(list[i], chatMessageIds)) {
        promotedIndices.add(i);
      }
    }
  } else {
    // `'smart'` mode: scan consecutive `role: 'user'` runs anywhere inside `preChat`
    let i = 0;
    while (i < list.length) {
      if (list[i]?.role !== 'user') {
        i += 1;
        continue;
      }
      const runStart = i;
      while (i < list.length && list[i]?.role === 'user') {
        i += 1;
      }
      const runEnd = i - 1;
      const followedByAssistant = list[runEnd + 1]?.role === 'assistant';

      // If immediately followed by an `assistant` reply in `preChat`, preserve `runEnd` as `user`
      // so the few-shot/OOC dialogue pair stays intact; still allow earlier big blocks in the run.
      const eligibleEnd = followedByAssistant ? runEnd - 1 : runEnd;
      if (eligibleEnd < runStart) continue;

      const eligible = [];
      let runChars = 0;
      let hasStructuralHeader = false;
      for (let k = runStart; k <= eligibleEnd; k++) {
        if (!isPromotablePreChatUser(list[k], chatMessageIds)) continue;
        const trimmed = list[k].content.trim();
        eligible.push(k);
        runChars += trimmed.length;
        if (STRUCTURAL_HEADER_RE.test(trimmed)) {
          hasStructuralHeader = true;
        }
      }

      if (eligible.length > 0 && (runChars >= 400 || hasStructuralHeader)) {
        for (const idx of eligible) {
          promotedIndices.add(idx);
        }
      }
    }
  }

  // Safety guard: if there are no later non-system messages in the entire request, keep at least
  // one `user` message unpromoted so providers requiring non-empty `contents[]` never reject it.
  if (!hasLaterNonSystem && promotedIndices.size > 0) {
    const anyNonSystemRemaining = list.some(
      (m, idx) => m && m.role !== 'system' && !promotedIndices.has(idx)
    );
    if (!anyNonSystemRemaining) {
      const lastPromoted = Math.max(...promotedIndices);
      promotedIndices.delete(lastPromoted);
    }
  }

  let promotedChars = 0;
  for (const idx of promotedIndices) {
    list[idx] = { ...list[idx], role: 'system' };
    promotedChars += String(list[idx].content || '').length;
  }

  // Optional top-zone consolidation (`hoistToTop`): move all non-NewChat `role: 'system'` blocks
  // located after the first non-system message (e.g. after [OOC] dialogue pairs) up into the
  // leading contiguous `system` zone while preserving exact relative order. This prevents
  // downstream triggers/formatters from rewriting mid-prompt `system` blocks back to `user`
  // and maximizes Gemini/proxy `systemInstruction` cache hits (Checkpoint #1).
  let hoistedCount = 0;
  if (hoistToTop && list.length > 1) {
    let leadingSysEnd = 0;
    while (leadingSysEnd < list.length && list[leadingSysEnd]?.role === 'system') {
      leadingSysEnd += 1;
    }
    if (leadingSysEnd < list.length) {
      const hoisted = [];
      const remaining = [];
      for (let i = leadingSysEnd; i < list.length; i++) {
        const m = list[i];
        if (m && m.role === 'system' && !isNewChatMarker(m)) {
          hoisted.push(m);
        } else {
          remaining.push(m);
        }
      }
      if (hoisted.length > 0) {
        hoistedCount = hoisted.length;
        list = [...list.slice(0, leadingSysEnd), ...hoisted, ...remaining];
      }
    }
  }

  return {
    messages: list,
    promotedCount: promotedIndices.size,
    promotedChars,
    hoistedCount,
    topSystemChars: measureTopSystemChars(list),
  };
}

/**
 * Demote any `role: 'system'` message placed AFTER the sealed leading `frozenPreChat` zone
 * (inside appended chat turns, sliding chat, or kept trailing post-chat cards) to `role: 'user'`.
 *
 * OpenAI-to-Gemini proxies extract EVERY `role: 'system'` message across the entire `messages[]`
 * array into `systemInstruction`. Leaving a newly appended turn (formatted as `role: 'system'`
 * by a preset/module) or a mutating tail card as `role: 'system'` mutates `systemInstruction` on
 * every turn, breaking Checkpoint #1 AND shifting all of `contents[]` (0.0% server cache hit even
 * at 98.5% OpenAI prefix match!). Demoting them to `role: 'user'` seals `systemInstruction`
 * byte-exact across the entire Epoch while keeping trailing instructions at their true tail position.
 */
function sealPostPreChatSystemRoles(messages, enabled = true) {
  const list = cloneMessages(messages);
  if (!enabled || list.length === 0) {
    return { messages: list, demotedCount: 0 };
  }
  let demotedCount = 0;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m && m.role === 'system' && !isNewChatMarker(m)) {
      list[i] = { ...m, role: 'user' };
      demotedCount += 1;
    }
  }
  return { messages: list, demotedCount };
}
const TAIL_PLAN_VERSION = 1;
const MIN_TAIL_OPTIMIZE_CHARS = 160;
const BASELINE_TAIL_OPT_MIN_TOKENS = 1200;
// Keep trailing un-frozen postMessages safely beneath the 2,049-token implicit cache deadzone
// (leaving ~550 tokens of tokenizer-variance safety margin) by append-freezing heavy newly-appeared cards.
const DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS = 1500;
const DYNAMIC_TAIL_MIN_SLOT_TOKENS = 400;

function extractOpeningMarker(firstLine) {
  const s = String(firstLine || '').trim();
  if (!s) return '';
  const xml = s.match(/^<([a-zA-Z0-9_:-]{2,40})(?:\s|>)/);
  if (xml) return `<${xml[1].toLowerCase()}>`;
  const bracket = s.match(/^(\[[^\]]{2,44}\])/);
  if (bracket) return bracket[1].toLowerCase();
  const heading = s.match(/^(#{1,4}\s+\S.{1,40})/);
  if (heading) return heading[1].toLowerCase().trim();
  return '';
}

/**
 * Build a compact structural signature for a trailing post-chat slot so an active `tailPlan`
 * keeps matching the exact same logical cards even when a transient card appears or disappears
 * and shifts `negOffset` by 1-2 slots, or when an auxiliary model rewrites opening lines.
 */
function extractTailSlotSignature(msg) {
  const raw = typeof msg?.content === 'string' ? msg.content : '';
  const trimmed = raw.trim();
  if (!trimmed) {
    return { firstLine: '', lastLine: '', openingTag: '', headText: '', chars: 0 };
  }
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const firstLine = (lines[0] || '').replace(/\s+/g, ' ').slice(0, 120);
  const lastLine = (lines[lines.length - 1] || '').replace(/\s+/g, ' ').slice(0, 120);
  const openingTag = extractOpeningMarker(firstLine);
  const headText = trimmed.replace(/\s+/g, ' ').slice(0, 260);
  return {
    firstLine,
    lastLine,
    openingTag,
    headText,
    chars: raw.length,
  };
}

function tokenizeSignatureText(text) {
  const matches = String(text || '')
    .toLowerCase()
    .match(/[a-z0-9가-힣_]{2,}/g);
  return new Set(matches || []);
}
function scoreTailSlotSignature(signature, msg) {
  if (!signature || !msg) return 0;
  const currSig = extractTailSlotSignature(msg);
  if (!signature.headText || !currSig.headText) return 0;
  if (signature.headText === currSig.headText) return 1.0;

  let score = 0;
  if (
    signature.firstLine &&
    currSig.firstLine &&
    signature.firstLine.length >= 6 &&
    signature.firstLine === currSig.firstLine
  ) {
    score = Math.max(score, 0.88);
  }

  // Structural XML / bracket / heading wrapper match (resilient even when opening prose changes)
  if (
    signature.openingTag &&
    currSig.openingTag &&
    signature.openingTag === currSig.openingTag
  ) {
    if (signature.lastLine && currSig.lastLine && signature.lastLine === currSig.lastLine) {
      score = Math.max(score, 0.82);
    } else {
      score = Math.max(score, 0.62);
    }
  }
  if (
    signature.lastLine &&
    currSig.lastLine &&
    signature.lastLine === currSig.lastLine &&
    /^<\/[a-zA-Z0-9_:-]{2,40}>$/.test(signature.lastLine)
  ) {
    score = Math.max(score, 0.78);
  }

  // Common normalized prefix ratio on the head snippet
  const a = signature.headText;
  const b = currSig.headText;
  const minLen = Math.min(a.length, b.length);
  let common = 0;
  while (common < minLen && a[common] === b[common]) common += 1;
  if (minLen >= 24) {
    score = Math.max(score, common / minLen);
  }

  // Token Jaccard on head text (robust when a small counter/timestamp mutates in line 1)
  const tokA = tokenizeSignatureText(a);
  const tokB = tokenizeSignatureText(b);
  if (tokA.size > 0 && tokB.size > 0) {
    let inter = 0;
    for (const t of tokA) {
      if (tokB.has(t)) inter += 1;
    }
    const union = tokA.size + tokB.size - inter;
    if (union > 0) {
      score = Math.max(score, inter / union);
    }
  }

  return score;
}

/**
 * Inspect each slot of a detected shifted or native trailing post-chat suffix (`postCount` messages
 * at the end of `prevRawMessages` and `currRawMessages`) to deterministically lock active user turns,
 * multimodal messages, continue sentinels, and tiny cards at the tail while surfacing substantive
 * static or rolling-reference slots for Jev Call #1.
 */
function analyzeShiftedTailSlots(
  prevRawMessages,
  currRawMessages,
  postCount,
  newTailMessages = [],
  { chatMessageIds = null, activeTurnIndex = -1 } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const count = Number(postCount) || 0;
  if (count <= 0 || prev.length <= count || curr.length <= count) {
    return {
      slots: [],
      candidateSlots: [],
      totalEstimatedTokens: 0,
      candidateEstimatedTokens: 0,
      activeTurnNegOffset: null,
    };
  }

  const newTailFps = new Set(
    (Array.isArray(newTailMessages) ? newTailMessages : []).map(messageFingerprint)
  );
  const slots = [];
  const candidateSlots = [];
  let totalEstimatedTokens = 0;
  let candidateEstimatedTokens = 0;
  let activeTurnNegOffset = null;

  for (let slotIdx = 0; slotIdx < count; slotIdx++) {
    const negOffset = count - slotIdx;
    const pIdx = prev.length - negOffset;
    const cIdx = curr.length - negOffset;
    const pm = prev[pIdx];
    const cm = curr[cIdx];
    const prevFp = messageFingerprint(pm);
    const currFp = messageFingerprint(cm);
    const isStatic = prevFp === currFp;
    const prevContent = typeof pm?.content === 'string' ? pm.content : '';
    const currContent = typeof cm?.content === 'string' ? cm.content : '';
    const chars = currContent.length;
    const estimatedTokens = estimateTokens(currContent);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = null;

    if (
      (!isStatic && newTailFps.has(prevFp)) ||
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      cm?.removable === true ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (hasMultimodal(cm) || hasMultimodal(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm) || isContinueMessage(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isDeltaMessage(cm) || isNewChatMarker(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'structural_marker';
    } else if (currContent.trim().length < MIN_TAIL_OPTIMIZE_CHARS) {
      lockedKeepAtTail = true;
      lockReason = 'tiny_tail_card';
    }

    const slot = {
      slotIdx,
      negOffset,
      role: cm?.role || 'user',
      chars,
      estimatedTokens,
      isStatic,
      lockedKeepAtTail,
      lockReason,
      signature: extractTailSlotSignature(cm),
      prevContent,
      currContent,
      prevMsg: pm,
      currMsg: cm,
    };
    slots.push(slot);
    if (!lockedKeepAtTail) {
      candidateSlots.push(slot);
      candidateEstimatedTokens += estimatedTokens;
    }
  }

  return {
    slots,
    candidateSlots,
    totalEstimatedTokens,
    candidateEstimatedTokens,
    activeTurnNegOffset,
  };
}

/**
 * Single-turn variant of `analyzeShiftedTailSlots` for Baseline (Turn 0) planning when a preset
 * already exposes large native `postMessages` (e.g. >1200 tok of trailing long-term memory/rules).
 * All unlocked candidates are conservatively marked `isStatic: false` (`freeze_base_and_diff`),
 * which cleanly handles both static cards (0-byte future diffs) and rolling memory (incremental diffs)
 * while eliminating the cold Turn 0 -> Turn 1 `systemInstruction` cache miss!
 */
function analyzeSingleTurnTailSlots(
  currRawMessages,
  postCount,
  { chatMessageIds = null, activeTurnIndex = -1 } = {}
) {
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const count = Number(postCount) || 0;
  if (count <= 0 || curr.length <= count) {
    return {
      slots: [],
      candidateSlots: [],
      totalEstimatedTokens: 0,
      candidateEstimatedTokens: 0,
      activeTurnNegOffset: null,
    };
  }

  const slots = [];
  const candidateSlots = [];
  let totalEstimatedTokens = 0;
  let candidateEstimatedTokens = 0;
  let activeTurnNegOffset = null;

  for (let slotIdx = 0; slotIdx < count; slotIdx++) {
    const negOffset = count - slotIdx;
    const cIdx = curr.length - negOffset;
    const cm = curr[cIdx];
    const currContent = typeof cm?.content === 'string' ? cm.content : '';
    const chars = currContent.length;
    const estimatedTokens = estimateTokens(currContent);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = null;

    if (
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      cm?.removable === true ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (hasMultimodal(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isDeltaMessage(cm) || isNewChatMarker(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'structural_marker';
    } else if (currContent.trim().length < MIN_TAIL_OPTIMIZE_CHARS) {
      lockedKeepAtTail = true;
      lockReason = 'tiny_tail_card';
    }

    const slot = {
      slotIdx,
      negOffset,
      role: cm?.role || 'user',
      chars,
      estimatedTokens,
      isStatic: false,
      singleTurnBaseline: true,
      lockedKeepAtTail,
      lockReason,
      signature: extractTailSlotSignature(cm),
      prevContent: '',
      currContent,
      prevMsg: null,
      currMsg: cm,
    };
    slots.push(slot);
    if (!lockedKeepAtTail) {
      candidateSlots.push(slot);
      candidateEstimatedTokens += estimatedTokens;
    }
  }

  return {
    slots,
    candidateSlots,
    totalEstimatedTokens,
    candidateEstimatedTokens,
    activeTurnNegOffset,
  };
}

/**
 * Insert Jev-approved hoisted/frozen trailing tail slots into `frozenPreChat`.
 * - Slots with `hoistRole === 'system'` are promoted to `role: 'system'` and appended right at the
 *   end of the leading contiguous `system` zone when `hoistToTop` is true (preserving existing
 *   leading `system` messages byte-for-byte while enlarging `systemInstruction`).
 * - Slots with `hoistRole !== 'system'` (or when `hoistToTop` is false) are inserted right before
 *   any `[Start a new chat]` marker (or at the end of `frozenPreChat`).
 */
function insertFrozenTailSlotsIntoPreChat(
  frozenPreChat,
  frozenTailSlots,
  hoistToTop = true
) {
  const list = cloneMessages(frozenPreChat);
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  if (slots.length === 0) {
    return {
      messages: list,
      insertedCount: 0,
      topSystemChars: measureTopSystemChars(list),
    };
  }

  // Sort in chronological tail order (highest negOffset = earliest slot first).
  const ordered = [...slots]
    .filter((s) => s && s.baseMessage)
    .sort(
      (a, b) =>
        Number(b.preferredNegOffset || b.negOffset || 0) -
        Number(a.preferredNegOffset || a.negOffset || 0)
    );

  const topSystemMsgs = [];
  const preNewChatMsgs = [];

  for (const s of ordered) {
    const cloned = cloneMessage(s.baseMessage);
    if (s.hoistRole === 'system') {
      const asSys = { ...cloned, role: 'system' };
      if (hoistToTop) {
        topSystemMsgs.push(asSys);
      } else {
        preNewChatMsgs.push(asSys);
      }
    } else {
      preNewChatMsgs.push(cloned);
    }
  }

  let out = list;
  if (topSystemMsgs.length > 0) {
    let leadingSysEnd = 0;
    while (leadingSysEnd < out.length && out[leadingSysEnd]?.role === 'system') {
      leadingSysEnd += 1;
    }
    out = [...out.slice(0, leadingSysEnd), ...topSystemMsgs, ...out.slice(leadingSysEnd)];
  }

  if (preNewChatMsgs.length > 0) {
    let newChatIdx = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (isNewChatMarker(out[i])) {
        newChatIdx = i;
        break;
      }
    }
    if (newChatIdx >= 0) {
      out = [...out.slice(0, newChatIdx), ...preNewChatMsgs, ...out.slice(newChatIdx)];
    } else {
      out = [...out, ...preNewChatMsgs];
    }
  }

  return {
    messages: out,
    insertedCount: topSystemMsgs.length + preNewChatMsgs.length,
    topSystemChars: measureTopSystemChars(out),
  };
}

/**
 * Count frozen tail slots physically inserted into `frozenPreChat` (excluding `dynamicAppend`
 * slots appended at the end of `frozenSentPrefix` after chat turns).
 */
function countPreChatInsertedTailSlots(frozenTailSlots) {
  let count = 0;
  for (const s of Array.isArray(frozenTailSlots) ? frozenTailSlots : []) {
    if (s && !s.dynamicAppend) count += 1;
  }
  return count;
}

/**
 * Match active hoisted/frozen slots from `tailPlan` against a trailing `postMessages` slice.
 * 1. Exact `negOffset` match first when `postMessages.length === tailPlan.postCount` and role/signature agree.
 * 2. Signature fallback across `postMessages` so a transient card appearing/disappearing (shifting
 *    `negOffset` by +/-1..2) still maps every persistent memory/rule slot cleanly.
 * 2.5. Role + scale + nearby-offset fallback for large (>= 1,200-char) rolling `freeze_base_and_diff`
 *      cards whose opening prose was rewritten by an auxiliary model.
 */
function matchTailSlotsInPostMessages(tailPlan, postMessages) {
  const list = Array.isArray(postMessages) ? postMessages : [];
  const matchesByNegOffset = new Map();
  const matchedPostIndices = new Set();

  if (
    !tailPlan ||
    !Array.isArray(tailPlan.slots) ||
    tailPlan.slots.length === 0 ||
    list.length === 0
  ) {
    return {
      matchesByNegOffset,
      matchedPostIndices,
      activeCount: 0,
      matchedCount: 0,
      matchedWeight: 0,
      totalWeight: 0,
      baselineActiveCount: 0,
      baselineMatchedCount: 0,
      baselineMatchedWeight: 0,
      baselineTotalWeight: 0,
    };
  }

  const activeSlots = tailPlan.slots.filter(
    (s) => s && (s.action === 'hoist_static_to_prefix' || s.action === 'freeze_base_and_diff')
  );
  if (activeSlots.length === 0) {
    return {
      matchesByNegOffset,
      matchedPostIndices,
      activeCount: 0,
      matchedCount: 0,
      matchedWeight: 0,
      totalWeight: 0,
      baselineActiveCount: 0,
      baselineMatchedCount: 0,
      baselineMatchedWeight: 0,
      baselineTotalWeight: 0,
    };
  }

  const isEligibleCandidate = (slot, msg) => {
    if (!msg || msg.role !== slot.role) return false;
    if (hasMultimodal(msg) || isContinueMessage(msg) || isNewChatMarker(msg) || isJevcacheSyntheticMessage(msg)) {
      return false;
    }
    if (msg.removable === true) return false;
    return true;
  };

  const count = list.length;
  const samePostCount = count === tailPlan.postCount;
  const unmatched = [];

  // Pass 1: exact negOffset match (when postCount matches and signature does not contradict).
  for (const s of activeSlots) {
    const expectedNeg = Number(s.preferredNegOffset || s.negOffset || 0);
    const idx = count - expectedNeg;
    if (!s.dynamicAppend && samePostCount && idx >= 0 && idx < count && !matchedPostIndices.has(idx)) {
      const msg = list[idx];
      if (isEligibleCandidate(s, msg)) {
        const hasSig = Boolean(s.signature?.headText);
        const sigScore = hasSig ? scoreTailSlotSignature(s.signature, msg) : 1;
        if (!hasSig || sigScore >= 0.35) {
          matchesByNegOffset.set(s.negOffset, idx);
          matchedPostIndices.add(idx);
          continue;
        }
      }
    }
    unmatched.push(s);
  }

  // Pass 2: signature-based match across remaining postMessages (handles +/-1..2 transient card shifts).
  const scoredPairs = [];
  for (const s of unmatched) {
    if (!s.signature?.headText) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!isEligibleCandidate(s, msg)) continue;
      const score = scoreTailSlotSignature(s.signature, msg);
      if (score >= 0.45) {
        const distPenalty = Math.abs(idx - expectedIdx) * 0.01;
        scoredPairs.push({ slot: s, idx, score: score - distPenalty });
      }
    }
  }
  scoredPairs.sort((a, b) => b.score - a.score);
  for (const pair of scoredPairs) {
    if (matchesByNegOffset.has(pair.slot.negOffset) || matchedPostIndices.has(pair.idx)) continue;
    matchesByNegOffset.set(pair.slot.negOffset, pair.idx);
    matchedPostIndices.add(pair.idx);
  }

  // Pass 2.5: role + scale + nearby-offset fallback for large (>= 1,200-char) rolling
  // `freeze_base_and_diff` cards whose opening lines were rewritten by an auxiliary LLM.
  for (const s of unmatched) {
    if (matchesByNegOffset.has(s.negOffset)) continue;
    if (s.action !== 'freeze_base_and_diff') continue;
    const sigChars = Number(s.signature?.chars || 0);
    if (sigChars < 1200) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    const nearbyLarge = [];
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!isEligibleCandidate(s, msg)) continue;
      const currChars = typeof msg?.content === 'string' ? msg.content.length : 0;
      if (currChars < 1200) continue;
      const scaleRatio = currChars / Math.max(1, sigChars);
      if (scaleRatio < 0.35 || scaleRatio > 2.8) continue;
      const dist = Math.abs(idx - expectedIdx);
      if (dist > 2) continue;
      const score = s.signature?.headText ? scoreTailSlotSignature(s.signature, msg) : 0;
      nearbyLarge.push({ idx, dist, score, sizeDelta: Math.abs(1 - scaleRatio) });
    }
    if (nearbyLarge.length === 0) continue;
    nearbyLarge.sort(
      (a, b) => b.score - a.score || a.dist - b.dist || a.sizeDelta - b.sizeDelta
    );
    const best = nearbyLarge[0];
    if (best.score >= 0.15 || nearbyLarge.length === 1) {
      matchesByNegOffset.set(s.negOffset, best.idx);
      matchedPostIndices.add(best.idx);
    }
  }

  // Pass 3: legacy fallback (plans without signatures when list.length >= tailPlan.postCount)
  for (const s of unmatched) {
    if (matchesByNegOffset.has(s.negOffset) || s.signature?.headText || s.dynamicAppend) continue;
    const idx = count - s.negOffset;
    if (idx >= 0 && idx < count && !matchedPostIndices.has(idx) && isEligibleCandidate(s, list[idx])) {
      matchesByNegOffset.set(s.negOffset, idx);
      matchedPostIndices.add(idx);
    }
  }

  let matchedWeight = 0;
  let totalWeight = 0;
  let baselineActiveCount = 0;
  let baselineMatchedCount = 0;
  let baselineMatchedWeight = 0;
  let baselineTotalWeight = 0;
  for (const s of activeSlots) {
    const w = Math.max(1, Number(s.signature?.chars || 100));
    const matched = matchesByNegOffset.has(s.negOffset);
    totalWeight += w;
    if (matched) matchedWeight += w;
    if (!s.dynamicAppend) {
      baselineActiveCount += 1;
      baselineTotalWeight += w;
      if (matched) {
        baselineMatchedCount += 1;
        baselineMatchedWeight += w;
      }
    }
  }

  return {
    matchesByNegOffset,
    matchedPostIndices,
    activeCount: activeSlots.length,
    matchedCount: matchesByNegOffset.size,
    matchedWeight,
    totalWeight,
    baselineActiveCount,
    baselineMatchedCount,
    baselineMatchedWeight,
    baselineTotalWeight,
  };
}

/**
 * Partition `postMessages` according to a validated `tailPlan`, stripping slots that were
 * hoisted/frozen into the prefix (by exact `negOffset` or signature match) while guaranteeing
 * at least one non-system message remains at the tail whenever `postMessages` contained one.
 */
function partitionPostMessagesByTailPlan(
  postMessages,
  tailPlan,
  { hasPriorNonSystem = false } = {}
) {
  const list = Array.isArray(postMessages) ? postMessages : [];
  if (
    !tailPlan ||
    !Array.isArray(tailPlan.slots) ||
    tailPlan.slots.length === 0 ||
    tailPlan.postCount <= 0 ||
    list.length === 0
  ) {
    const keptEstimatedTokens = list.reduce(
      (sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''),
      0
    );
    return {
      keptPostMessages: cloneMessages(list),
      keptOriginalIndices: list.map((_, idx) => idx),
      strippedNegOffsets: [],
      matchedByNegOffset: new Map(),
      keptEstimatedTokens,
    };
  }

  const matchInfo = matchTailSlotsInPostMessages(tailPlan, list);
  const strippedPostIndices = new Set(matchInfo.matchedPostIndices);
  const negByPostIdx = new Map();
  for (const [negOffset, postIdx] of matchInfo.matchesByNegOffset.entries()) {
    negByPostIdx.set(postIdx, negOffset);
  }

  const count = list.length;
  const hadNonSystem = list.some((m) => m && m.role !== 'system');
  let keptIndices = [];
  for (let i = 0; i < count; i++) {
    if (!strippedPostIndices.has(i)) {
      keptIndices.push(i);
    }
  }

  // Safety invariant: if there is no non-system chat message earlier in the prompt (e.g. active
  // user turn resides inside `postMessages`), guarantee at least one non-system tail message remains.
  if (
    !hasPriorNonSystem &&
    hadNonSystem &&
    !keptIndices.some((idx) => list[idx] && list[idx].role !== 'system')
  ) {
    let rescueIdx = -1;
    if (Number.isInteger(tailPlan.activeTurnNegOffset)) {
      const activeIdx = count - tailPlan.activeTurnNegOffset;
      if (activeIdx >= 0 && activeIdx < count && list[activeIdx]?.role !== 'system') {
        rescueIdx = activeIdx;
      }
    }
    if (rescueIdx < 0) {
      for (let i = count - 1; i >= 0; i--) {
        if (list[i] && list[i].role !== 'system') {
          rescueIdx = i;
          break;
        }
      }
    }
    if (rescueIdx >= 0) {
      strippedPostIndices.delete(rescueIdx);
      const rescuedNeg = negByPostIdx.get(rescueIdx);
      if (rescuedNeg !== undefined) {
        matchInfo.matchesByNegOffset.delete(rescuedNeg);
        negByPostIdx.delete(rescueIdx);
      }
      keptIndices = [];
      for (let i = 0; i < count; i++) {
        if (!strippedPostIndices.has(i)) keptIndices.push(i);
      }
    }
  }

  const keptPostMessages = keptIndices.map((idx) => cloneMessage(list[idx]));
  const strippedNegOffsets = [];
  for (let i = 0; i < count; i++) {
    if (strippedPostIndices.has(i)) {
      const neg = negByPostIdx.get(i);
      if (neg !== undefined) strippedNegOffsets.push(neg);
    }
  }
  const keptEstimatedTokens = keptPostMessages.reduce(
    (sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''),
    0
  );

  return {
    keptPostMessages,
    keptOriginalIndices: keptIndices,
    strippedNegOffsets,
    matchedByNegOffset: matchInfo.matchesByNegOffset,
    keptEstimatedTokens,
  };
}

/**
 * Append-in-place dynamic tail slot freezing (`v0.3.10`):
 * When a brand-new heavy non-chat card (e.g. an 8,251-tok rolling memory card or 2,128-tok card
 * absent at Baseline Turn 0) appears mid-Epoch in `postMessages` and pushes `keptEstimatedTokens`
 * above `DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS` (1,500 tok, safely beneath the 2,049-tok deadzone),
 * freeze that card at the END of this turn's `frozenSentPrefix` (sealed as `role: 'user'` when
 * `hoistToTop` is active) instead of leaving it in `keptPostMessages`.
 *
 * - Current turn keeps the previous turn's prefix 100% byte-identical (zero cache loss!).
 * - Current turn's trailing divergence (`keptEstimatedTokens`) immediately drops below 1,500 tok,
 *   preventing the 2,049-token deadzone failure on the NEXT turn!
 * - On all subsequent turns, the dynamically frozen slot is stripped from `keptPostMessages` and
 *   diffed incrementally via `extractFrozenTailSlotDiffs` (zero extra Jev layout calls!).
 */
function freezeHeavyKeptTailSlots(
  rawPostMessages,
  postPart,
  {
    activeTailPlan = null,
    activeFrozenTailSlots = [],
    hasPriorNonSystem = false,
    chatMessageIds = null,
    activeTurnIndexInPost = -1,
    hoistToTop = true,
    nowMs = Date.now(),
    deadzoneBudgetTokens = DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS,
    minSlotTokens = DYNAMIC_TAIL_MIN_SLOT_TOKENS,
  } = {}
) {
  const rawList = Array.isArray(rawPostMessages) ? rawPostMessages : [];
  const keptIndices = Array.isArray(postPart?.keptOriginalIndices)
    ? postPart.keptOriginalIndices
    : rawList.map((_, idx) => idx);
  const keptEstimatedTokens = Number(postPart?.keptEstimatedTokens || 0);

  if (
    rawList.length === 0 ||
    keptIndices.length === 0 ||
    keptEstimatedTokens <= deadzoneBudgetTokens
  ) {
    return {
      changed: false,
      nextTailPlan: activeTailPlan,
      nextFrozenTailSlots: activeFrozenTailSlots,
      newlyFrozenSlots: [],
      appendedMessages: [],
      dynamicSealedCount: 0,
      keptPostMessages: Array.isArray(postPart?.keptPostMessages)
        ? postPart.keptPostMessages
        : cloneMessages(rawList),
      keptOriginalIndices: keptIndices,
      keptEstimatedTokens,
    };
  }

  // Identify slots that Call #1 explicitly decided to keep at tail (so we respect explicit Call #1
  // `keep_at_tail` decisions unless the card later ballooned by >= 3x and >= 1,200 tokens).
  const explicitKeepSlots = Array.isArray(activeTailPlan?.slots)
    ? activeTailPlan.slots.filter((s) => s && s.action === 'keep_at_tail')
    : [];

  const matchesExplicitKeepWithoutBalloon = (rawMsg, kIdx, tok) => {
    if (explicitKeepSlots.length === 0) return false;
    const currChars = typeof rawMsg?.content === 'string' ? rawMsg.content.length : 0;
    const rawNeg = rawList.length - kIdx;
    for (const ks of explicitKeepSlots) {
      if (ks.role && rawMsg.role !== ks.role) continue;
      let matched = false;
      if (ks.signature?.headText) {
        if (scoreTailSlotSignature(ks.signature, rawMsg) >= 0.45) matched = true;
      } else if (rawList.length === activeTailPlan?.postCount && ks.negOffset === rawNeg) {
        matched = true;
      }
      if (!matched) continue;
      const plannedChars = Number(ks.signature?.chars || 0);
      const ballooned = plannedChars > 0 && tok >= 1200 && currChars >= plannedChars * 3;
      if (!ballooned) return true;
    }
    return false;
  };

  const candidates = [];
  for (let pos = 0; pos < keptIndices.length; pos++) {
    const kIdx = keptIndices[pos];
    const rawMsg = rawList[kIdx];
    if (!rawMsg) continue;
    const content = typeof rawMsg.content === 'string' ? rawMsg.content : '';
    const tok = estimateTokens(content);
    if (tok < minSlotTokens) continue;
    if (kIdx === activeTurnIndexInPost) continue;
    if (rawMsg.removable === true) continue;
    if (typeof rawMsg.memo === 'string' && chatMessageIds && chatMessageIds.has(rawMsg.memo)) {
      continue;
    }
    if (
      hasMultimodal(rawMsg) ||
      isContinueMessage(rawMsg) ||
      isNewChatMarker(rawMsg) ||
      isJevcacheSyntheticMessage(rawMsg)
    ) {
      continue;
    }
    if (matchesExplicitKeepWithoutBalloon(rawMsg, kIdx, tok)) continue;
    candidates.push({ pos, kIdx, rawMsg, tok });
  }

  if (candidates.length === 0) {
    return {
      changed: false,
      nextTailPlan: activeTailPlan,
      nextFrozenTailSlots: activeFrozenTailSlots,
      newlyFrozenSlots: [],
      appendedMessages: [],
      dynamicSealedCount: 0,
      keptPostMessages: postPart.keptPostMessages,
      keptOriginalIndices: keptIndices,
      keptEstimatedTokens,
    };
  }

  // Greedily freeze largest deadzone-busting cards first until kept tail fits safely under budget.
  candidates.sort((a, b) => b.tok - a.tok || a.kIdx - b.kIdx);
  const hadNonSystemInKept = keptIndices.some((idx) => rawList[idx] && rawList[idx].role !== 'system');
  let remainingNonSystemCount = keptIndices.filter(
    (idx) => rawList[idx] && rawList[idx].role !== 'system'
  ).length;
  let remainingTokens = keptEstimatedTokens;
  const chosen = [];

  for (const cand of candidates) {
    if (remainingTokens <= deadzoneBudgetTokens) break;
    const isNonSys = cand.rawMsg.role !== 'system';
    if (!hasPriorNonSystem && hadNonSystemInKept && isNonSys && remainingNonSystemCount <= 1) {
      continue;
    }
    chosen.push(cand);
    remainingTokens = Math.max(0, remainingTokens - cand.tok);
    if (isNonSys) remainingNonSystemCount -= 1;
  }

  if (chosen.length === 0) {
    return {
      changed: false,
      nextTailPlan: activeTailPlan,
      nextFrozenTailSlots: activeFrozenTailSlots,
      newlyFrozenSlots: [],
      appendedMessages: [],
      dynamicSealedCount: 0,
      keptPostMessages: postPart.keptPostMessages,
      keptOriginalIndices: keptIndices,
      keptEstimatedTokens,
    };
  }

  // Restore original chronological tail order when appending into frozenSentPrefix.
  chosen.sort((a, b) => a.kIdx - b.kIdx);
  const chosenRawIdxSet = new Set(chosen.map((c) => c.kIdx));

  const nextTailPlan = activeTailPlan
    ? JSON.parse(JSON.stringify(activeTailPlan))
    : {
        version: TAIL_PLAN_VERSION,
        source: 'dynamic_tail',
        postCount: rawList.length,
        activeTurnNegOffset:
          activeTurnIndexInPost >= 0 ? rawList.length - activeTurnIndexInPost : null,
        createdAtMs: nowMs,
        slots: [],
      };
  const nextFrozenTailSlots = Array.isArray(activeFrozenTailSlots)
    ? JSON.parse(JSON.stringify(activeFrozenTailSlots))
    : [];

  let maxSlotId = 100;
  for (const s of nextTailPlan.slots || []) {
    if (Number.isInteger(s?.negOffset) && s.negOffset > maxSlotId) maxSlotId = s.negOffset;
  }
  for (const s of nextFrozenTailSlots) {
    if (Number.isInteger(s?.negOffset) && s.negOffset > maxSlotId) maxSlotId = s.negOffset;
  }

  const newlyFrozenSlots = [];
  const rawToAppend = [];

  for (const cand of chosen) {
    maxSlotId += 1;
    const slotNeg = maxSlotId;
    const preferredNegOffset = rawList.length - cand.kIdx;
    const signature = extractTailSlotSignature(cand.rawMsg);
    const hoistRole = cand.rawMsg.role === 'system' ? 'system' : 'keep_role';
    const planSlot = {
      slotIdx: nextTailPlan.slots.length,
      negOffset: slotNeg,
      preferredNegOffset,
      role: cand.rawMsg.role || 'user',
      isStatic: false,
      action: 'freeze_base_and_diff',
      hoistRole,
      dynamicAppend: true,
      signature,
      actionConfidence: 1,
      recencyProb: 0.2,
    };
    const frozenSlot = {
      slotIdx: planSlot.slotIdx,
      negOffset: slotNeg,
      preferredNegOffset,
      role: planSlot.role,
      action: 'freeze_base_and_diff',
      hoistRole,
      dynamicAppend: true,
      signature,
      baseMessage: cloneMessage(cand.rawMsg),
    };
    nextTailPlan.slots.push(planSlot);
    nextFrozenTailSlots.push(frozenSlot);
    newlyFrozenSlots.push(frozenSlot);
    rawToAppend.push(cloneMessage(cand.rawMsg));
  }

  // Seal appended baseline copies as `role: 'user'` when `hoistToTop` is active so Gemini
  // `systemInstruction` stays 100% byte-identical across the entire Epoch!
  const sealedAppended = sealPostPreChatSystemRoles(rawToAppend, hoistToTop);

  const nextKeptOriginalIndices = [];
  const nextKeptRaw = [];
  for (const kIdx of keptIndices) {
    if (!chosenRawIdxSet.has(kIdx)) {
      nextKeptOriginalIndices.push(kIdx);
      nextKeptRaw.push(cloneMessage(rawList[kIdx]));
    }
  }
  const sealedKept = sealPostPreChatSystemRoles(nextKeptRaw, hoistToTop);
  const nextKeptEstimatedTokens = sealedKept.messages.reduce(
    (sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''),
    0
  );

  return {
    changed: true,
    nextTailPlan,
    nextFrozenTailSlots,
    newlyFrozenSlots,
    appendedMessages: sealedAppended.messages,
    dynamicSealedCount: sealedAppended.demotedCount,
    keptPostMessages: sealedKept.messages,
    keptOriginalIndices: nextKeptOriginalIndices,
    keptEstimatedTokens: nextKeptEstimatedTokens,
    sealedPostCount: sealedKept.demotedCount,
  };
}

/**
 * Verify whether an existing `tailPlan` still structurally matches `currRawMessages` and `postCount`.
 * Supports signature-based matching when transient cards shift `postCount` by +/-1..2 slots, while
 * strictly preserving exact-offset validation for legacy plans without signatures.
 * Transient `dynamicAppend` slots disappearing later never invalidate a valid baseline `tailPlan`.
 */
function validateTailPlan(tailPlan, currRawMessages, postCount) {
  if (
    !tailPlan ||
    tailPlan.version !== TAIL_PLAN_VERSION ||
    !Array.isArray(tailPlan.slots) ||
    !Number.isInteger(tailPlan.postCount) ||
    tailPlan.postCount <= 0 ||
    !Number.isInteger(postCount) ||
    postCount <= 0
  ) {
    return false;
  }
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (curr.length <= postCount + 1) return false;

  const activeSlots = tailPlan.slots.filter(
    (s) => s && (s.action === 'hoist_static_to_prefix' || s.action === 'freeze_base_and_diff')
  );
  if (activeSlots.length === 0) return postCount >= tailPlan.postCount;

  const hasSignatures = activeSlots.some((s) => Boolean(s.signature?.headText));
  if (!hasSignatures) {
    if (postCount < tailPlan.postCount || curr.length <= tailPlan.postCount + 1) return false;
    for (const s of activeSlots) {
      if (!Number.isInteger(s.negOffset) || s.negOffset < 1 || s.negOffset > tailPlan.postCount) {
        return false;
      }
      const cm = curr[curr.length - s.negOffset];
      if (!cm) return false;
      if (cm.role !== s.role) return false;
      if (hasMultimodal(cm) || isContinueMessage(cm) || isNewChatMarker(cm)) return false;
    }
    return true;
  }

  const postSlice = curr.slice(-postCount);
  const matchInfo = matchTailSlotsInPostMessages(tailPlan, postSlice);

  // Judge structural validity primarily against baseline (non-dynamic) slots when any exist, so
  // a transient mid-Epoch card dynamically frozen on Turn T and absent on Turn T+2 never invalidates
  // the baseline tailPlan!
  const checkActive =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineActiveCount : matchInfo.activeCount;
  const checkMatched =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineMatchedCount : matchInfo.matchedCount;
  const checkMatchedWeight =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineMatchedWeight : matchInfo.matchedWeight;
  const checkTotalWeight =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineTotalWeight : matchInfo.totalWeight;

  if (checkMatched === 0) return false;
  if (checkMatched === checkActive) return true;
  // Allow 1-2 transient cards (e.g. conditional lorebook) to disappear without invalidating the
  // entire Epoch tailPlan as long as the majority of frozen slots (>= 50% count AND >= 60% weight)
  // still match cleanly inside `postSlice`.
  return (
    checkMatched >= Math.ceil(checkActive * 0.5) &&
    checkMatchedWeight >= checkTotalWeight * 0.6
  );
}
function detectReroll(messages, prevScopeState, chatMessageIds, chatMeta = null) {
  if (!prevScopeState || !prevScopeState.ledger) return { isReroll: false, sameUserContent: false };
  const activeTurn = findActiveTurn(messages, chatMessageIds, chatMeta);
  if (!activeTurn) return { isReroll: false, sameUserContent: false };

  // 1. Live RisuAI DB guard: if chat.message grew since the previous request,
  //    a brand new message was added -> NEVER a reroll!
  const currStoreCount = Number(chatMeta?.storeMessageCount || 0);
  const prevStoreCount = Number(prevScopeState.lastStoreMessageCount || 0);
  if (prevStoreCount > 0 && currStoreCount > prevStoreCount) {
    return { isReroll: false, sameUserContent: false };
  }

  // 2. Compare chat window structure against prevScopeState.lastRawMessages:
  //    a genuine reroll never grows the chat tail, never slides the window forward,
  //    and never changes the preceding message right before the active turn.
  if (Array.isArray(prevScopeState.lastRawMessages) && prevScopeState.lastRawMessages.length > 0) {
    if (
      messages.length > prevScopeState.lastRawMessages.length &&
      detectShiftedPostSuffix(prevScopeState.lastRawMessages, messages, chatMessageIds).postCount > 0
    ) {
      return { isReroll: false, sameUserContent: false };
    }

    // Partition previous raw request using its own saved rescued/prefill boundary (never the current
    // live store fingerprints, so deleted/edited historical replies are never misclassified as prefills, H6-R30).
    const prevPartMeta = {
      ...(prevScopeState.lastRescuedChatMeta && typeof prevScopeState.lastRescuedChatMeta === 'object'
        ? prevScopeState.lastRescuedChatMeta
        : {}),
      trimmedTrailingPrefillCount: Number.isInteger(
        prevScopeState.lastRescuedChatMeta?.trimmedTrailingPrefillCount
      )
        ? prevScopeState.lastRescuedChatMeta.trimmedTrailingPrefillCount
        : 0,
      ...(Array.isArray(prevScopeState.historicalRescuedAnchors) &&
      prevScopeState.historicalRescuedAnchors.length > 0
        ? { historicalRescuedAnchors: prevScopeState.historicalRescuedAnchors }
        : {}),
    };
    const prevPart = partitionMessages(prevScopeState.lastRawMessages, chatMessageIds, prevPartMeta);
    const currPart = partitionMessages(messages, chatMessageIds, chatMeta);
    const prevEntries = buildDisambiguatedEntries(prevScopeState.lastRawMessages, prevPart);
    const currEntries = buildDisambiguatedEntries(messages, currPart);

    if (currEntries.length > prevEntries.length) {
      return { isReroll: false, sameUserContent: false };
    }

    const prevLast = prevEntries.length > 0 ? prevEntries[prevEntries.length - 1] : null;
    const currLast = currEntries.length > 0 ? currEntries[currEntries.length - 1] : null;
    if (prevLast && currLast && prevLast.id !== currLast.id) {
      return { isReroll: false, sameUserContent: false };
    }

    // Check preceding chat turn right before the active turn (catches repeated identical
    // user text like "다음 이어서 계속" when memo was stripped to an `anon:` hash!).
    const prevBefore = prevEntries.length >= 2 ? prevEntries[prevEntries.length - 2] : null;
    const currBefore = currEntries.length >= 2 ? currEntries[currEntries.length - 2] : null;
    if (prevBefore && currBefore && (prevBefore.id !== currBefore.id || prevBefore.fp !== currBefore.fp)) {
      return { isReroll: false, sameUserContent: false };
    }

    // Check if the first previous chat entry disappeared (sliding window advanced -> NOT a reroll!)
    if (prevEntries.length >= 2 && currEntries.length >= 2) {
      const currIdSet = new Set(currEntries.map((e) => e.id));
      if (!currIdSet.has(prevEntries[0].id)) {
        return { isReroll: false, sameUserContent: false };
      }
    }
  }

  const turns = Array.isArray(prevScopeState.ledger.turns) ? prevScopeState.ledger.turns : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  if (lastTurn && lastTurn.id && lastTurn.id === activeTurn.id) {
    return {
      isReroll: true,
      sameUserContent: lastTurn.messageHash === activeTurn.messageHash,
      turnId: activeTurn.id,
      turnIndex: turns.length - 1,
    };
  }

  // Also check against previous raw snapshot's last active turn even when no delta turn was recorded yet.
  if (prevScopeState.lastActiveUserId && prevScopeState.lastActiveUserId === activeTurn.id) {
    return {
      isReroll: true,
      sameUserContent: prevScopeState.lastActiveUserHash === activeTurn.messageHash,
      turnId: activeTurn.id,
      turnIndex: -1,
    };
  }

  return { isReroll: false, sameUserContent: false };
}

function buildDisambiguatedEntries(rawMessages, part) {
  const seenCounts = new Map();
  return part.chatIndices.map((idx) => {
    const m = rawMessages[idx];
    const baseId = part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx);
    let id = baseId;
    if (baseId.startsWith('anon:')) {
      const cnt = (seenCounts.get(baseId) || 0) + 1;
      seenCounts.set(baseId, cnt);
      id = cnt === 1 ? baseId : `${baseId}#${cnt}`;
    }
    return { index: idx, baseId, id, fp: messageFingerprint(m), msg: m };
  });
}

function alignChatEntrySequences(prevList, currList) {
  const P = prevList.length;
  const C = currList.length;
  const matchesEntry = (p, c) => {
    const pe = prevList[p];
    const ce = currList[c];
    if (pe.baseId === ce.baseId && pe.fp === ce.fp) return true;
    if (
      !pe.baseId.startsWith('anon:') &&
      !pe.baseId.startsWith('idx:') &&
      pe.baseId === ce.baseId
    ) {
      return true;
    }
    return false;
  };

  let maxPin = 0;
  while (maxPin < P && maxPin < C && matchesEntry(maxPin, maxPin)) {
    maxPin += 1;
  }
  if (maxPin === P) {
    const matchedPairs = [];
    for (let i = 0; i < P; i++) matchedPairs.push({ prevPos: i, currPos: i });
    return {
      matchedPairs,
      pinLen: P,
      slidePrevStart: P,
      suffixMatchLen: 0,
      matchedFullSuffix: true,
    };
  }

  // Track baseId multiplicity so ambiguous repeated anonymous messages (e.g. two identical
  // `"again"` turns) cannot disguise an in-place history rewrite as front-trimming (H3-R6).
  const prevBaseCounts = new Map();
  for (let i = 0; i < P; i++) {
    const id = prevList[i].baseId;
    prevBaseCounts.set(id, (prevBaseCounts.get(id) || 0) + 1);
  }
  const currBaseCounts = new Map();
  for (let i = 0; i < C; i++) {
    const id = currList[i].baseId;
    currBaseCounts.set(id, (currBaseCounts.get(id) || 0) + 1);
  }
  const isUnambiguousMatch = (p, c) => {
    const id = prevList[p].baseId;
    if (!id.startsWith('anon:') && !id.startsWith('idx:')) return true;
    return prevBaseCounts.get(id) === 1 && currBaseCounts.get(id) === 1;
  };

  let inPlaceMatches = 0;
  let inPlaceUniqueMatches = 0;
  const minLen = Math.min(P, C);
  const inPlacePrefixMatches = new Int32Array(minLen + 1);
  const inPlacePrefixUnique = new Int32Array(minLen + 1);
  for (let i = 0; i < minLen; i++) {
    let matched = 0;
    let unique = 0;
    if (matchesEntry(i, i)) {
      matched = 1;
      inPlaceMatches += 1;
      if (isUnambiguousMatch(i, i)) {
        unique = 1;
        inPlaceUniqueMatches += 1;
      }
    }
    inPlacePrefixMatches[i + 1] = inPlacePrefixMatches[i] + matched;
    inPlacePrefixUnique[i + 1] = inPlacePrefixUnique[i] + unique;
  }

  let best = null;
  for (let pinLen = 0; pinLen <= maxPin; pinLen++) {
    const suffixInPlaceMatches = inPlaceMatches - inPlacePrefixMatches[Math.min(pinLen, minLen)];
    const suffixInPlaceUniqueMatches =
      inPlaceUniqueMatches - inPlacePrefixUnique[Math.min(pinLen, minLen)];
    for (let k = pinLen + 1; k < P; k++) {
      let mLen = 0;
      while (k + mLen < P && pinLen + mLen < C && matchesEntry(k + mLen, pinLen + mLen)) {
        mLen += 1;
      }
      if (mLen === 0 || k + mLen !== P) continue;
      const hasSplitGap = pinLen > 0;
      const hasNewTail = C > pinLen + mLen;
      if (hasSplitGap && !hasNewTail) continue;

      let pinUniqueMatches = 0;
      for (let i = 0; i < pinLen; i++) {
        if (isUnambiguousMatch(i, i)) pinUniqueMatches += 1;
      }
      let suffixSlideUniqueMatches = 0;
      for (let j = 0; j < mLen; j++) {
        if (isUnambiguousMatch(k + j, pinLen + j)) suffixSlideUniqueMatches += 1;
      }
      const slideUniqueMatches = pinUniqueMatches + suffixSlideUniqueMatches;
      const totalMatched = pinLen + mLen;

      // Reject ambiguous sliding interpretations independently within the moving suffix (so
      // unchanged opening turns cannot mask an ambiguous history-edit suffix, H3-R6, H3-R10).
      if (slideUniqueMatches < inPlaceUniqueMatches) continue;
      if (suffixSlideUniqueMatches < suffixInPlaceUniqueMatches) continue;
      if (suffixSlideUniqueMatches === 0 && mLen <= suffixInPlaceMatches) continue;
      if (mLen === 1 && suffixSlideUniqueMatches === 0 && suffixInPlaceMatches > 0) continue;

      if (
        !best ||
        slideUniqueMatches > best.slideUniqueMatches ||
        (slideUniqueMatches === best.slideUniqueMatches && totalMatched > best.totalMatched) ||
        (slideUniqueMatches === best.slideUniqueMatches &&
          totalMatched === best.totalMatched &&
          !hasSplitGap &&
          best.hasSplitGap) ||
        (slideUniqueMatches === best.slideUniqueMatches &&
          totalMatched === best.totalMatched &&
          hasSplitGap === best.hasSplitGap &&
          k < best.slidePrevStart)
      ) {
        best = {
          pinLen,
          slidePrevStart: k,
          suffixMatchLen: mLen,
          totalMatched,
          slideUniqueMatches,
          hasSplitGap,
        };
      }
    }
  }

  if (best) {
    const matchedPairs = [];
    for (let i = 0; i < best.pinLen; i++) {
      matchedPairs.push({ prevPos: i, currPos: i });
    }
    for (let j = 0; j < best.suffixMatchLen; j++) {
      matchedPairs.push({ prevPos: best.slidePrevStart + j, currPos: best.pinLen + j });
    }
    return {
      matchedPairs,
      pinLen: best.pinLen,
      slidePrevStart: best.slidePrevStart,
      suffixMatchLen: best.suffixMatchLen,
      matchedFullSuffix: true,
    };
  }

  const matchedPairs = [];
  for (let i = 0; i < maxPin; i++) {
    matchedPairs.push({ prevPos: i, currPos: i });
  }
  return {
    matchedPairs,
    pinLen: maxPin,
    slidePrevStart: P,
    suffixMatchLen: 0,
    matchedFullSuffix: false,
  };
}

/**
 * Filter a raw chat slice down to true chat-turn entries using the canonical `partitionMessages`
 * membership logic (shared with `detectRewrittenHistory`), excluding inline system cards,
 * `NON_CHAT_MEMOS` user cards (e.g. `supaMemory`), unmarked non-chat cards in explicitly marked
 * chats, and removable system cards, while preserving each turn's 0-based same-ID occurrence
 * ordinal across the slice (H3-R5, H3-R11).
 */
function extractFilteredChatAlignEntries(
  chatMessages,
  startOffset,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const arr = Array.isArray(chatMessages) ? chatMessages : [];
  const part = canonicalPart || partitionMessages(arr, chatMessageIds, chatMeta);
  const occByPos = [];
  const idCounts = new Map();
  const entries = [];
  for (const i of part.chatIndices) {
    const m = arr[i];
    if (!m || isJevcacheSyntheticMessage(m)) continue;
    const baseId = part.rescuedAnchors?.get(i) || getTurnMessageId(m, startOffset + i);
    const occ = idCounts.get(baseId) || 0;
    idCounts.set(baseId, occ + 1);
    occByPos.push(occ);
    entries.push({ baseId, fp: messageFingerprint(m), sliceIdx: i });
  }
  return { entries, occByPos, idCounts };
}

/**
 * Compute exact order-preserving previous-to-current occurrence correspondence between two
 * chat windows (`prevChatMessages` -> `currChatMessages`), using canonical partitioned chat
 * membership so changed inline cards never trigger false evictions (H3-R4, H3-R5, H3-R11, H3-R14).
 */
function alignSlidingChatCorrespondence(
  prevChatMessages,
  prevStartOffset,
  currChatMessages,
  currStartOffset,
  chatMessageIds = null,
  chatMeta = null,
  { prevChatMeta = undefined, prevCanonicalPart = null, currCanonicalPart = null } = {}
) {
  const effectivePrevMeta = prevChatMeta !== undefined ? prevChatMeta : chatMeta;
  const prevFiltered = extractFilteredChatAlignEntries(
    prevChatMessages,
    prevStartOffset,
    chatMessageIds,
    effectivePrevMeta,
    prevCanonicalPart
  );
  const currFiltered = extractFilteredChatAlignEntries(
    currChatMessages,
    currStartOffset,
    chatMessageIds,
    chatMeta,
    currCanonicalPart
  );

  const aligned = alignChatEntrySequences(prevFiltered.entries, currFiltered.entries);
  const occMapById = new Map();
  for (const { prevPos, currPos } of aligned.matchedPairs) {
    const id = prevFiltered.entries[prevPos].baseId;
    let mp = occMapById.get(id);
    if (!mp) {
      mp = new Map();
      occMapById.set(id, mp);
    }
    mp.set(prevFiltered.occByPos[prevPos], currFiltered.occByPos[currPos]);
  }
  return {
    ...aligned,
    occMapById,
    prevIdCounts: prevFiltered.idCounts,
    currIdCounts: currFiltered.idCounts,
  };
}
function detectRewrittenHistory(prevRawMessages, currRawMessages, chatMessageIds, options = {}) {
  const empty = {
    rewrittenCount: 0,
    deletedCount: 0,
    midDeletedCount: 0,
    frontTrimmedCount: 0,
    frontTrimmedIds: new Set(),
    survivingChatIds: new Set(),
    chatCleared: false,
    rewrittenIndices: [],
    prevChatCount: 0,
    currChatCount: 0,
    firstTrimmedPrevIdx: -1,
    currSlidingStartIdx: -1,
  };
  if (!Array.isArray(prevRawMessages) || !Array.isArray(currRawMessages)) {
    return empty;
  }

  const chatMeta = options?.chatMeta || null;
  const prevChatMeta = options?.prevChatMeta !== undefined ? options.prevChatMeta : chatMeta;
  const allStoreIds = chatMeta?.allChatIds || options?.liveChatMessageIds || null;
  const disabledStoreIds = chatMeta?.disabledChatIds || null;
  const chatIdToIndex = chatMeta?.chatIdToIndex || null;
  const hasLiveStore = Boolean(allStoreIds && allStoreIds.size > 0);
  const postCountOverride =
    Number.isInteger(options?.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : 0;

  const trimPostFromPart = (part, len) => {
    if (!postCountOverride || len <= postCountOverride) return part;
    const cutoff = len - postCountOverride;
    const filtered = part.chatIndices.filter((idx) => idx < cutoff);
    let trailingChatStart = filtered.length > 0 ? filtered[0] : cutoff;
    if (filtered.length > 0) {
      let k = filtered.length - 1;
      while (k > 0 && filtered[k] - filtered[k - 1] === 1) {
        k -= 1;
      }
      trailingChatStart = filtered[k];
    }
    return {
      ...part,
      chatIndices: filtered,
      trailingChatStart,
    };
  };

  const prevPart = trimPostFromPart(
    partitionMessages(prevRawMessages, chatMessageIds, prevChatMeta),
    prevRawMessages.length
  );
  const currPart = trimPostFromPart(
    partitionMessages(currRawMessages, chatMessageIds, chatMeta),
    currRawMessages.length
  );

  const prevEntries = buildDisambiguatedEntries(prevRawMessages, prevPart);
  const currEntries = buildDisambiguatedEntries(currRawMessages, currPart);
  const isContinue =
    Boolean(options?.isContinue) ||
    (currEntries.length > 0 && isContinueMessage(currRawMessages[currEntries[currEntries.length - 1].index]));
  let lastNonContinueCurrPos = currEntries.length - 1;
  while (
    lastNonContinueCurrPos >= 0 &&
    isContinueMessage(currRawMessages[currEntries[lastNonContinueCurrPos].index])
  ) {
    lastNonContinueCurrPos -= 1;
  }
  // During Continue, require exact fingerprint match for ALL surviving history including the
  // previously active turn (which is now historical before the new partial reply + Continue).
  // During normal (non-Continue) turns, retain the last-turn exemption for reroll/edit and
  // sibling-plugin reformatting of the previous active turn (H3-R16).
  const isExemptActiveTurnEdit = (prevPos, _currPos) =>
    !isContinue && prevPos === prevEntries.length - 1;

  const prevById = new Map();
  for (const pe of prevEntries) {
    prevById.set(pe.id, pe);
  }

  const currById = new Map();
  const currPosById = new Map();
  let hasNewTailTurns = false;
  let minCurrStoreIdx = Infinity;
  for (let ci = 0; ci < currEntries.length; ci++) {
    const ce = currEntries[ci];
    if (!prevById.has(ce.id)) hasNewTailTurns = true;
    currById.set(ce.id, ce);
    currPosById.set(ce.id, ci);
    if (chatIdToIndex && chatIdToIndex.has(ce.id)) {
      const sIdx = chatIdToIndex.get(ce.id);
      if (sIdx < minCurrStoreIdx) minCurrStoreIdx = sIdx;
    }
  }

  const frontTrimmedIds = new Set();
  const survivingChatIds = new Set();
  const rewrittenIndices = [];
  const rewrittenIndexSet = new Set();
  let rewrittenCount = 0;
  let midDeletedCount = 0;
  let anonAssistantHistoryMutated = false;
  let chatCleared = false;
  let growingMarkerShift = false;
  let firstTrimmedPrevIdx = -1;

  const markRewritten = (currIdx) => {
    if (Number.isInteger(currIdx) && rewrittenIndexSet.has(currIdx)) return;
    if (Number.isInteger(currIdx)) {
      rewrittenIndexSet.add(currIdx);
      rewrittenIndices.push(currIdx);
    }
    rewrittenCount += 1;
  };

  const markTrimmed = (pe) => {
    frontTrimmedIds.add(pe.id);
    if (firstTrimmedPrevIdx === -1 || pe.index < firstTrimmedPrevIdx) {
      firstTrimmedPrevIdx = pe.index;
    }
  };

  // Verify that no raw messages (including unmarked user/assistant turns not in `chatMessageIds`)
  // were inserted, removed, or mutated between immediately consecutive surviving chat turns
  // (e.g. `U2 A2 [inserted-user inserted-reply] U3 A3` during Continue — H3-R16).
  const checkRawInterTurnGap = (prevPairA, prevPairB, currPairA, currPairB) => {
    if (!prevPairA || !prevPairB || !currPairA || !currPairB) return;
    if (prevPairB.p !== prevPairA.p + 1) return;
    const prevGap = [];
    for (let i = prevPairA.index + 1; i < prevPairB.index; i++) {
      const m = prevRawMessages[i];
      if (m && !isDeltaMessage(m)) prevGap.push(m);
    }
    const currGap = [];
    for (let i = currPairA.index + 1; i < currPairB.index; i++) {
      const m = currRawMessages[i];
      if (m && !isDeltaMessage(m)) currGap.push(m);
    }
    if (prevGap.length === currGap.length) {
      let same = true;
      for (let i = 0; i < prevGap.length; i++) {
        if (messageFingerprint(prevGap[i]) !== messageFingerprint(currGap[i])) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    // Flag inserted/removed/mutated `user`/`assistant` chat turns between immediately consecutive
    // surviving chat turns, while preserving inline `system` status messages (H3-R5, H3-R16).
    const hasChatRoleDiff =
      currGap.some((m) => m.role === 'user' || m.role === 'assistant') ||
      prevGap.some((m) => m.role === 'user' || m.role === 'assistant');
    if (hasChatRoleDiff) {
      markRewritten(currPairA.index + 1);
    }
  };

  // Order-preserving full-suffix sliding alignment handles duplicate anonymous turn IDs
  // (e.g. `[X1, A1, X2, A2, X3]` -> `[X2, A2, X3, A3, X4]`) without misaligning `X1` onto `X2`
  // or corrupting `firstTrimmedPrevIdx` / `currSlidingStartIdx` (H3-R4).
  const seqSlide =
    prevEntries.length > 0 && currEntries.length > 0
      ? alignChatEntrySequences(prevEntries, currEntries)
      : null;
  if (
    seqSlide &&
    seqSlide.matchedFullSuffix &&
    seqSlide.slidePrevStart > seqSlide.pinLen &&
    seqSlide.slidePrevStart < prevEntries.length
  ) {
    for (let p = 0; p < seqSlide.pinLen; p++) {
      const pe = prevEntries[p];
      const ce = currEntries[p];
      survivingChatIds.add(pe.id);
      if (!isExemptActiveTurnEdit(p, p) && ce.fp !== pe.fp) {
        markRewritten(ce.index);
      }
      if (p > 0) {
        checkRawInterTurnGap(
          { p: p - 1, index: prevEntries[p - 1].index },
          { p, index: pe.index },
          currEntries[p - 1],
          ce
        );
      }
    }
    for (let p = seqSlide.pinLen; p < seqSlide.slidePrevStart; p++) {
      const pe = prevEntries[p];
      if (
        seqSlide.pinLen > 0 &&
        hasLiveStore &&
        !pe.baseId.startsWith('anon:') &&
        !pe.baseId.startsWith('idx:')
      ) {
        const existsInStore = allStoreIds.has(pe.baseId);
        const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.baseId));
        const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.baseId) ? chatIdToIndex.get(pe.baseId) : null;
        if (existsInStore && (!isDisabled || (storeIdx !== null && storeIdx < minCurrStoreIdx))) {
          markTrimmed(pe);
        } else {
          midDeletedCount += 1;
        }
      } else {
        markTrimmed(pe);
      }
    }
    for (let j = 0; j < seqSlide.suffixMatchLen; j++) {
      const p = seqSlide.slidePrevStart + j;
      const c = seqSlide.pinLen + j;
      const pe = prevEntries[p];
      const ce = currEntries[c];
      survivingChatIds.add(pe.id);
      if (!isExemptActiveTurnEdit(p, c) && ce.fp !== pe.fp) {
        markRewritten(ce.index);
      }
      if (j > 0) {
        checkRawInterTurnGap(
          { p: p - 1, index: prevEntries[p - 1].index },
          { p, index: pe.index },
          currEntries[c - 1],
          ce
        );
      }
    }
    return {
      rewrittenCount,
      deletedCount: midDeletedCount,
      midDeletedCount,
      frontTrimmedCount: frontTrimmedIds.size,
      frontTrimmedIds,
      survivingChatIds,
      chatCleared: false,
      growingMarkerShift: false,
      rewrittenIndices,
      prevChatCount: prevEntries.length,
      currChatCount: currPart.chatIndices.length,
      firstTrimmedPrevIdx,
      currSlidingStartIdx:
        frontTrimmedIds.size > 0
          ? currEntries[seqSlide.pinLen]?.index ?? currPart.trailingChatStart
          : -1,
    };
  }

  // Find first and last surviving previous chat positions.
  let firstSurvivingPos = -1;
  let lastSurvivingPos = -1;
  for (let p = 0; p < prevEntries.length; p++) {
    if (currById.has(prevEntries[p].id)) {
      if (firstSurvivingPos === -1) firstSurvivingPos = p;
      lastSurvivingPos = p;
    }
  }

  if (firstSurvivingPos === -1) {
    if (prevEntries.length > 0) {
      const activeStoreCount = hasLiveStore
        ? allStoreIds.size - (disabledStoreIds ? disabledStoreIds.size : 0)
        : 0;
      const storeHasHistory = hasLiveStore && activeStoreCount > 2;
      // When a sibling formatter strips `removable`/UUID markers from older turns and leaves
      // only the latest turn(s) marked, the raw prompt still grows (`curr.length > prev.length`)
      // and the marked index advances strictly forward. That is an append-only growth, NOT a
      // sliding-window eviction!
      const isGrowingMarkerShift =
        currRawMessages.length > prevRawMessages.length &&
        currEntries.length > 0 &&
        currEntries[0].index > prevEntries[prevEntries.length - 1].index &&
        prevEntries.every(
          (pe) =>
            pe.id.startsWith('anon:') ||
            (hasLiveStore && allStoreIds.has(pe.id) && !(disabledStoreIds && disabledStoreIds.has(pe.id)))
        );

      if (isGrowingMarkerShift) {
        growingMarkerShift = true;
      } else if (currPart.chatIndices.length <= 1 && prevEntries.length > 1 && !storeHasHistory) {
        // User cleared/restarted the chat.
        chatCleared = true;
        midDeletedCount = prevEntries.length;
      } else {
        // Ultra-narrow sliding window where all previous turns slid out together.
        for (const pe of prevEntries) {
          markTrimmed(pe);
        }
      }
    }
  } else {
    for (let p = 0; p < firstSurvivingPos; p++) {
      markTrimmed(prevEntries[p]);
    }

    // Check whether missing entries after firstSurvivingPos form a single contiguous gap
    // strictly before lastSurvivingPos (characteristic of split chat ranges such as
    // pinned opening turns [0..k] + sliding recent window [-4..end]).
    const missingAfterPositions = [];
    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      if (!currById.has(prevEntries[p].id)) {
        missingAfterPositions.push(p);
      }
    }
    const lastSurvivingCurrPos =
      lastSurvivingPos >= 0 ? currPosById.get(prevEntries[lastSurvivingPos].id) : -1;
    const survivingTailShiftedLeft =
      lastSurvivingPos >= 0 && lastSurvivingCurrPos >= 0 && lastSurvivingCurrPos < lastSurvivingPos;
    const isContiguousSplitSlide =
      firstSurvivingPos === 0 &&
      hasNewTailTurns &&
      survivingTailShiftedLeft &&
      missingAfterPositions.length > 0 &&
      missingAfterPositions[missingAfterPositions.length - 1] < lastSurvivingPos &&
      missingAfterPositions.every(
        (pos, i) => i === 0 || pos === missingAfterPositions[i - 1] + 1
      );

    const isGrowingChat = hasNewTailTurns && currEntries.length > prevEntries.length;

    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const currEntry = currById.get(pe.id);
      if (!currEntry) {
        if (isContinue && p > lastSurvivingPos) {
          // During Continue, any missing/replaced previous trailing turn AFTER `lastSurvivingPos`
          // (whether anonymous, removable-only, or formerly marked whose marker disappeared)
          // means the previously active turn was edited or deleted — never treat as a front trim (H3-R20).
          const approxIdx =
            lastSurvivingCurrPos >= 0 && currEntries[lastSurvivingCurrPos + 1]
              ? currEntries[lastSurvivingCurrPos + 1].index
              : currEntries[currEntries.length - 1]?.index;
          markRewritten(approxIdx);
          continue;
        }
        if (pe.id.startsWith('idx:')) {
          markTrimmed(pe);
        } else if (pe.id.startsWith('anon:')) {
          // Distinguish genuine anonymous assistant-history edits/deletions from harmless marker
          // changes (where the same assistant text survives in `currEntries` or the live store, H6-R34).
          const isAnonAssistant = pe.msg?.role === 'assistant';
          const currHasSameFp = isAnonAssistant && currEntries.some((ce) => ce.fp === pe.fp);
          const storeFps = chatMeta?.storeTurnFingerprints;
          const peTrimmed =
            isAnonAssistant && typeof pe.msg?.content === 'string' ? pe.msg.content.trim() : '';
          const stillInLiveStore = Boolean(
            isAnonAssistant &&
              peTrimmed &&
              storeFps &&
              storeFps.size > 0 &&
              storeFps.has(`assistant\0${peTrimmed}`)
          );
          const isGenuineAnonAssistantLoss = isAnonAssistant && !currHasSameFp && !stillInLiveStore;

          if (p > lastSurvivingPos && isGenuineAnonAssistantLoss) {
            anonAssistantHistoryMutated = true;
            const offset = p - lastSurvivingPos;
            const candidateCurr =
              lastSurvivingCurrPos >= 0 ? currEntries[lastSurvivingCurrPos + offset] : null;
            if (candidateCurr?.msg?.role === 'assistant') {
              markRewritten(candidateCurr.index);
            } else {
              midDeletedCount += 1;
            }
          } else if (p > lastSurvivingPos && isGrowingChat) {
            // Trailing `anon:` user turn AFTER `lastSurvivingPos` mutated in place while the chat
            // grew (e.g. previous active user turn reformatted by a sibling plugin). It is NOT a
            // sliding-window front trim and NOT a deletion — let normal append-only diff handle it!
          } else if (p < lastSurvivingPos) {
            // Classify each missing anonymous entry relative to its IMMEDIATE surrounding surviving
            // anchors `(leftP -> leftC, rightP -> rightC)` so a genuine front trim (`U1 A1` slid out)
            // NEVER masks an in-place edit (`Reply2 -> Reply2-edited` between surviving `U2` and `U3`)
            // or a mid-chat deletion as another eviction (H3-R10, H3-R13).
            let leftP = p - 1;
            while (leftP >= firstSurvivingPos && !currPosById.has(prevEntries[leftP].id)) {
              leftP -= 1;
            }
            let rightP = p + 1;
            while (rightP <= lastSurvivingPos && !currPosById.has(prevEntries[rightP].id)) {
              rightP += 1;
            }
            const leftC = leftP >= firstSurvivingPos ? currPosById.get(prevEntries[leftP].id) : -1;
            const rightC = rightP <= lastSurvivingPos ? currPosById.get(prevEntries[rightP].id) : -1;
            const currGap = leftC >= 0 && rightC >= 0 ? rightC - leftC - 1 : -1;
            if (leftC >= 0 && rightC >= 0 && (rightC <= leftC || currGap > 0)) {
              const approxCurrPos =
                rightC > leftC ? Math.min(rightC - 1, leftC + (p - leftP)) : leftC;
              markRewritten(currEntries[approxCurrPos]?.index);
              if (isGenuineAnonAssistantLoss) {
                anonAssistantHistoryMutated = true;
              }
            } else if (isContiguousSplitSlide && currGap === 0) {
              markTrimmed(pe);
            } else {
              midDeletedCount += 1;
            }
          } else if (hasNewTailTurns || isContiguousSplitSlide) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
          }
        } else if (hasLiveStore) {
          // Ground truth from RisuAI DB:
          // - Active in chat.message => NOT deleted (trimmed by maxContext / split range / LTM).
          // - Disabled strictly BEFORE the current active window => older cut/summary, NOT mid-delete.
          // - Missing from chat.message OR disabled mid-window => genuine user deletion.
          const existsInStore = allStoreIds.has(pe.id);
          const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.id));
          const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.id) ? chatIdToIndex.get(pe.id) : null;
          if (existsInStore && !isDisabled) {
            if (!(p > lastSurvivingPos && isGrowingChat)) {
              markTrimmed(pe);
            }
          } else if (existsInStore && isDisabled && storeIdx !== null && storeIdx < minCurrStoreIdx) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
          }
        } else if (isContiguousSplitSlide) {
          markTrimmed(pe);
        } else {
          midDeletedCount += 1;
        }
      } else {
        survivingChatIds.add(pe.id);
        const currPos = currPosById.get(pe.id);
        // Check historical edits (only exempt genuine reroll/edit of the still-active last turn, H3-R16)
        if (!isExemptActiveTurnEdit(p, currPos) && currEntry.fp !== pe.fp) {
          markRewritten(currEntry.index);
        }
      }
    }

    // Require complete, strictly ordered, gap-free correspondence across surviving historical turns
    // so inserted interior turns (`U2 A2 inserted-user inserted-reply U3 A3`), reordered turns, or
    // leading unexpected turns before the first surviving turn are never accepted as clean sliding (H3-R16).
    const survivingPairs = [];
    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const c = currPosById.get(pe.id);
      if (c !== undefined) {
        survivingPairs.push({ p, c, ce: currEntries[c] });
      }
    }
    if (survivingPairs.length > 0 && firstSurvivingPos > 0 && survivingPairs[0].c > 0) {
      for (let ci = 0; ci < survivingPairs[0].c; ci++) {
        const ce = currEntries[ci];
        if (ce && !isContinueMessage(currRawMessages[ce.index])) {
          markRewritten(ce.index);
        }
      }
    }
    for (let si = 1; si < survivingPairs.length; si++) {
      const prevPair = survivingPairs[si - 1];
      const nextPair = survivingPairs[si];
      if (nextPair.c <= prevPair.c) {
        markRewritten(nextPair.ce.index);
      } else if (nextPair.c - prevPair.c > 1) {
        for (let ci = prevPair.c + 1; ci < nextPair.c; ci++) {
          const ce = currEntries[ci];
          if (ce && !isContinueMessage(currRawMessages[ce.index])) {
            markRewritten(ce.index);
          }
        }
      } else {
        checkRawInterTurnGap(
          { p: prevPair.p, index: prevEntries[prevPair.p].index },
          { p: nextPair.p, index: prevEntries[nextPair.p].index },
          prevPair.ce,
          nextPair.ce
        );
      }
    }
  }

  // Locate where the sliding chat tail starts inside currRawMessages.
  let currSlidingStartIdx = -1;
  if (frontTrimmedIds.size > 0) {
    for (const pe of prevEntries) {
      if (pe.index > firstTrimmedPrevIdx && currById.has(pe.id)) {
        const currIdx = currById.get(pe.id).index;
        if (currSlidingStartIdx === -1 || currIdx < currSlidingStartIdx) {
          currSlidingStartIdx = currIdx;
        }
      }
    }
    if (currSlidingStartIdx === -1) {
      currSlidingStartIdx = currPart.trailingChatStart;
    }
  }

  return {
    rewrittenCount,
    deletedCount: midDeletedCount,
    midDeletedCount,
    anonAssistantHistoryMutated,
    frontTrimmedCount: frontTrimmedIds.size,
    frontTrimmedIds,
    survivingChatIds,
    chatCleared,
    growingMarkerShift,
    rewrittenIndices,
    prevChatCount: prevEntries.length,
    currChatCount: currPart.chatIndices.length,
    firstTrimmedPrevIdx,
    currSlidingStartIdx,
  };
}

function extractChatMetaFromChatObj(chatObj) {
  const allChatIds = new Set();
  const disabledChatIds = new Set();
  const chatIdToIndex = new Map();
  const storeTurnFingerprints = new Set();
  const storeTurnSequence = [];
  let lastActiveUserData = '';
  let lastActiveUserChatId = '';
  let activeMessageCount = 0;

  const msgs = Array.isArray(chatObj?.message) ? chatObj.message : [];
  let allBeforeIdx = -1;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]?.disabled === 'allBefore') {
      allBeforeIdx = i;
    }
  }

  for (let i = 0; i < msgs.length; i++) {
    const entry = msgs[i];
    if (!entry || typeof entry !== 'object') continue;
    const cid = typeof entry.chatId === 'string' ? entry.chatId.trim() : '';
    const isDis =
      entry.disabled === true ||
      entry.disabled === 'allBefore' ||
      (allBeforeIdx >= 0 && i < allBeforeIdx) ||
      entry.isComment === true;

    if (cid) {
      allChatIds.add(cid);
      chatIdToIndex.set(cid, i);
      if (isDis) disabledChatIds.add(cid);
    }
    if (!isDis) {
      activeMessageCount += 1;
      const normRole = entry.role === 'user' ? 'user' : 'assistant';
      const dataStr = typeof entry.data === 'string' ? entry.data.trim() : '';
      const fp = dataStr ? `${normRole}\0${dataStr}` : '';
      if (fp) {
        storeTurnFingerprints.add(fp);
      }
      storeTurnSequence.push({ id: cid, role: normRole, fp });
      if (entry.role === 'user' && dataStr) {
        lastActiveUserData = dataStr;
        lastActiveUserChatId = cid;
      }
    }
  }

  return {
    allChatIds,
    disabledChatIds,
    chatIdToIndex,
    storeTurnFingerprints,
    storeTurnSequence,
    lastActiveUserData,
    lastActiveUserChatId,
    storeMessageCount: msgs.length,
    activeMessageCount,
  };
}

/**
 * @param {RisuaiApi | null | undefined} api
 * @param {RisuMessage[]} messages
 * @param {JevcacheSettings} settings
 * @returns {Promise<ChatScope>}
 */
async function resolveChatScope(api, messages, settings) {
  let charId = 'default';
  let chatId = 'default';
  let charName = '';
  const chatMessageIds = new Set();
  let chatMeta = null;
  let storeMessageCount = 0;
  const lorebookHints = [];
  const lorebookEntries = [];
  let lorebookCatalogLoaded = false;
  let lorebookCatalogFailed = false;

  if (api) {
    try {
      const charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      // Guard: avoid calling getCurrentChatIndex() when no character is selected (charIdx < 0).
      const chatIdx =
        charIdx >= 0 && typeof api.getCurrentChatIndex === 'function'
          ? await api.getCurrentChatIndex()
          : -1;

      // 1. Prefer lightweight `getChatFromIndex(charIdx, chatIdx)` FIRST to avoid copying the
      //    entire character object and to bypass PocketRisu's lazy `_placeholder: true` stubs.
      let chat = null;
      if (charIdx >= 0 && chatIdx >= 0 && typeof api.getChatFromIndex === 'function') {
        try {
          const fetched = await api.getChatFromIndex(charIdx, chatIdx);
          if (fetched && typeof fetched === 'object' && fetched._placeholder !== true) {
            chat = fetched;
          }
        } catch {
          // Fall through to getCharacter
        }
      }

      // 2. Fetch character metadata (chaId/name) and fallback chat object if needed.
      // Prefer index-bound `getCharacterFromIndex(charIdx)` when available so switching characters
      // during an async lookup never mixes charIdx's chat with a different character's chaId (H6-R5).
      let char = null;
      if (charIdx >= 0 && typeof api.getCharacterFromIndex === 'function') {
        try {
          char = await api.getCharacterFromIndex(charIdx);
        } catch {
          char = null;
        }
      }
      if (!char && typeof api.getCharacter === 'function') {
        try {
          char = await api.getCharacter();
        } catch {
          char = null;
        }
      }

      if (char && typeof char === 'object') {
        charId = String(char.chaId || (charIdx >= 0 ? `idx_${charIdx}` : 'default'));
        charName = String(char.nickname || char.name || '');
        if (!chat && chatIdx >= 0 && Array.isArray(char.chats) && char.chats[chatIdx]) {
          const candChat = char.chats[chatIdx];
          if (candChat && typeof candChat === 'object' && candChat._placeholder !== true) {
            chat = candChat;
          }
        }
      } else if (charIdx >= 0) {
        charId = `idx_${charIdx}`;
      }

      if (chat && typeof chat === 'object') {
        chatId = String(chat.id || (chatIdx >= 0 ? `chat_${chatIdx}` : 'default'));
        if (Array.isArray(chat.message)) {
          chatMeta = extractChatMetaFromChatObj(chat);
          storeMessageCount = chatMeta.storeMessageCount;
          for (const cid of chatMeta.allChatIds) {
            chatMessageIds.add(cid);
          }
        }
      } else if (chatIdx >= 0) {
        chatId = `chat_${chatIdx}`;
      }
    } catch {
      // Fall back safely to message-derived scope
    }

    const needLorebookHints = settings?.useLorebookHints !== false;
    const needDynamicLorebooks = settings?.dynamicLorebookIsolation !== false;
    if (
      (needLorebookHints || needDynamicLorebooks) &&
      typeof api.getCurrentLorebookEntries === 'function'
    ) {
      try {
        const entries = await api.getCurrentLorebookEntries();
        if (Array.isArray(entries)) {
          lorebookCatalogLoaded = true;
          for (const e of entries) {
            if (!e || typeof e !== 'object') continue;
            if (needDynamicLorebooks) {
              lorebookEntries.push(e);
            }
            if (needLorebookHints) {
              const body = typeof e.content === 'string' ? e.content.trim() : '';
              if (!body || body.length < 12) continue;
              const name = String(e.comment || e.key || '').trim();
              if (!name) continue;
              lorebookHints.push({
                name,
                snippet: body.slice(0, 120),
                alwaysActive: Boolean(e.alwaysActive),
              });
            }
          }
        }
      } catch {
        // Optional metadata only — mark outage so isolated scopes can fail open cleanly
        lorebookCatalogFailed = true;
      }
    }
  }

  // If RisuAI chat message IDs were unavailable, infer from message memos.
  if (chatMessageIds.size === 0 && Array.isArray(messages)) {
    for (const m of messages) {
      if (
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.memo === 'string' &&
        m.memo.trim() &&
        !NON_CHAT_MEMOS.has(m.memo)
      ) {
        chatMessageIds.add(m.memo.trim());
      }
    }
  }

  return {
    scopeKey: `char:${charId}:chat:${chatId}`,
    charId,
    chatId,
    charName,
    chatMessageIds,
    chatMeta,
    liveChatMessageIds: chatMeta ? chatMeta.allChatIds : null,
    storeMessageCount,
    lorebookHints,
    lorebookEntries,
    lorebookCatalogLoaded,
    lorebookCatalogFailed,
  };
}

  // ===== src/lorebook.js =====
const MIN_LOREBOOK_TEMPLATE_CHARS = 12;
const MIN_CBS_LITERAL_NON_WS_CHARS = 24;
const MIN_CBS_LITERAL_RATIO = 0.4;
const MAX_CBS_ANCHORS = 24;
const MAX_CBS_RENDERED_EXPANSION_CHARS = 1200;
const MAX_CBS_EDGE_PLACEHOLDER_CHARS = 64;
const MAX_CBS_EDGE_PLACEHOLDER_WORDS = 6;
// Positive allowlist for unambiguous single-line CBS edge placeholder values (e.g. character names,
// ranks, factions, short titles like `Luna`, `Captain`, `Raven Guard`, `Lv.5`, `Dr. Elena Vance`).
// Excludes commas (`,`), brackets (`[]`, `()`, `{}`), XML delimiters (`<>`), assignments (`:`, `=`),
// fractions (`/`), and inline separators (`|`, `;`, `—`, `–`, `•`, `·`) so compound fields/OOC notes
// and comma-separated RPG status lists (`Captain, HP 90, MP 40`) are never swallowed.
const CBS_EDGE_VALUE_ALLOWLIST_RE =
  /^[A-Za-z0-9가-힣ぁ-ゔァ-ヴー々〆〤\u4e00-\u9fff\s'’._-]+$/;
const CBS_TITLE_ABBREV_RE =
  /(^|\s)(?:Dr|Mr|Mrs|Ms|Mx|Prof|St|Capt|Cmdr|Sgt|Lt|Gen|Col|Maj|Rev|Hon|Jr|Sr|Lv|No|Vol|Ch|Pt|[A-Z])\.(?=\s)/gi;

const DECORATOR_LINE_RE = /^@@{1,2}[a-zA-Z0-9_-]+(?:\s+.*)?$/;
const PROBABILITY_DECORATOR_RE = /^@@{1,2}probability\s+(\d+(?:\.\d+)?)\s*$/i;
const CBS_ANY_RE = /\{\{[\s\S]*?\}\}/;
const CBS_DYNAMIC_RE = /\{\{(?!(?:char|user)\}\})[\s\S]*?\}\}/i;

const NON_ISOLATABLE_PRECHAT_MEMOS = new Set([
  'NewChat',
  'NewChatExample',
  'example',
]);

function countNonWsChars(str) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c > 32 && c !== 0xa0 && c !== 0x3000) count += 1;
  }
  return count;
}

/**
 * Strip RisuAI lorebook decorator lines (`@@depth ...`, `@@position ...`, `@@role ...`, etc.)
 * and detect any `@@probability <n>` directive that makes an entry probabilistic.
 */
function stripLorebookDecorators(rawContent) {
  const normalized = String(rawContent || '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const kept = [];
  let hasProbabilisticDecorator = false;
  let decoratorPrefixActive = true;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (decoratorPrefixActive && trimmed === '') {
      continue;
    }
    if (DECORATOR_LINE_RE.test(trimmed)) {
      const probMatch = trimmed.match(PROBABILITY_DECORATOR_RE);
      if (probMatch) {
        const pct = Number(probMatch[1]);
        if (Number.isFinite(pct) && pct >= 0 && pct < 100) {
          hasProbabilisticDecorator = true;
        }
      }
      continue;
    }
    decoratorPrefixActive = false;
    kept.push(lines[i]);
  }

  return {
    cleanedTemplate: kept.join('\n').trim(),
    hasProbabilisticDecorator,
  };
}

/**
 * Linear-time CBS scanner (`O(n)` with zero regex backtracking).
 * Extracts literal anchor substrings outside `{{...}}` expressions and `{{#...}}...{{/...}}`
 * conditional blocks so CBS-rendered lorebooks can be matched deterministically while pure-CBS
 * templates safely fall back to untouched normal diff/Jev handling.
 */
function extractCbsLiteralAnchors(template) {
  const src = String(template || '');
  const len = src.length;
  const segments = [];
  let i = 0;
  let blockDepth = 0;
  let litStart = 0;
  let hasDynamicSegment = false;

  const flushLiteral = (endIdx) => {
    if (endIdx <= litStart) return;
    const chunk = src.slice(litStart, endIdx);
    if (chunk.length > 0) {
      segments.push({ kind: 'literal', text: chunk });
    }
  };

  while (i < len) {
    if (src[i] === '{' && i + 1 < len && src[i + 1] === '{') {
      if (blockDepth === 0) {
        flushLiteral(i);
      }
      // Scan balanced `{{ ... }}` expression in linear time
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (src[j] === '{' && j + 1 < len && src[j + 1] === '{') {
          depth += 1;
          j += 2;
        } else if (src[j] === '}' && j + 1 < len && src[j + 1] === '}') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      const exprInner = src.slice(i + 2, Math.max(i + 2, j - 2)).trim();
      if (exprInner.startsWith('#')) {
        blockDepth += 1;
        hasDynamicSegment = true;
      } else if (exprInner.startsWith('/')) {
        if (blockDepth > 0) blockDepth -= 1;
        hasDynamicSegment = true;
      } else if (blockDepth === 0) {
        hasDynamicSegment = true;
        segments.push({ kind: 'cbs', text: src.slice(i, j) });
      }
      if (blockDepth === 0 && (exprInner.startsWith('/') || !exprInner.startsWith('#'))) {
        if (segments.length === 0 || segments[segments.length - 1].kind !== 'cbs') {
          segments.push({ kind: 'cbs', text: '' });
        }
      }
      i = j;
      litStart = j;
      continue;
    }
    i += 1;
  }

  if (blockDepth === 0) {
    flushLiteral(len);
  }

  // Merge adjacent CBS markers and extract non-empty literal anchors
  const merged = [];
  for (const seg of segments) {
    if (seg.kind === 'cbs' && merged.length > 0 && merged[merged.length - 1].kind === 'cbs') {
      continue;
    }
    merged.push(seg);
  }

  const anchors = [];
  let literalNonWsChars = 0;
  for (let mIdx = 0; mIdx < merged.length; mIdx++) {
    const seg = merged[mIdx];
    if (seg.kind !== 'literal') continue;
    let anchorText = seg.text;
    const prevIsCbs = mIdx > 0 && merged[mIdx - 1].kind === 'cbs';
    const nextIsCbs = mIdx + 1 < merged.length && merged[mIdx + 1].kind === 'cbs';
    // Trim newlines strictly on edges touching a CBS segment so empty conditional blocks
    // (`{{#if ...}}...{{/if}}`) match cleanly whether rendered with `\n` or `\n\n`.
    if (prevIsCbs) anchorText = anchorText.replace(/^\n+/, '');
    if (nextIsCbs) anchorText = anchorText.replace(/\n+$/, '');
    const nonWs = countNonWsChars(anchorText);
    if (nonWs === 0) continue;
    literalNonWsChars += nonWs;
    if (anchors.length < MAX_CBS_ANCHORS) {
      anchors.push(anchorText);
    }
  }

  const firstSeg = merged[0] || null;
  const lastSeg = merged[merged.length - 1] || null;
  const startsWithLiteral = Boolean(firstSeg && firstSeg.kind === 'literal' && countNonWsChars(firstSeg.text) > 0);
  const endsWithLiteral = Boolean(lastSeg && lastSeg.kind === 'literal' && countNonWsChars(lastSeg.text) > 0);

  // Check if leading/trailing dynamic segment sits on a single line (no newline inside template
  // before the first anchor / after the last anchor), which enables safe single-line Pattern B bounds.
  let leadingCbsSingleLine = false;
  if (!startsWithLiteral && anchors.length > 0) {
    const firstAnchorPos = src.indexOf(anchors[0]);
    leadingCbsSingleLine = firstAnchorPos >= 0 && !src.slice(0, firstAnchorPos).includes('\n');
  }
  let trailingCbsSingleLine = false;
  if (!endsWithLiteral && anchors.length > 0) {
    const lastAnchor = anchors[anchors.length - 1];
    const lastAnchorPos = src.lastIndexOf(lastAnchor);
    trailingCbsSingleLine =
      lastAnchorPos >= 0 && !src.slice(lastAnchorPos + lastAnchor.length).includes('\n');
  }

  const totalNonWsChars = Math.max(1, countNonWsChars(src));
  const literalRatio = literalNonWsChars / totalNonWsChars;
  const maxAnchorNonWs = anchors.reduce((max, a) => Math.max(max, countNonWsChars(a)), 0);

  const canMatchSafely =
    !hasDynamicSegment ||
    (anchors.length >= 1 &&
      literalNonWsChars >= MIN_CBS_LITERAL_NON_WS_CHARS &&
      literalRatio >= MIN_CBS_LITERAL_RATIO &&
      (maxAnchorNonWs >= 8 || anchors.length >= 2));

  return {
    anchors,
    literalNonWsChars,
    literalRatio,
    startsWithLiteral,
    endsWithLiteral,
    leadingCbsSingleLine,
    trailingCbsSingleLine,
    canMatchSafely,
  };
}

/**
 * Normalize a single RisuAI lorebook entry into a structured metadata record.
 * Returns `null` for folder nodes, blank/too-short entries, or invalid records.
 */
function normalizeLorebookEntry(entry, { disambigKeySuffix = '' } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.mode === 'folder') return null;
  if (typeof entry.content !== 'string') return null;

  const { cleanedTemplate, hasProbabilisticDecorator } = stripLorebookDecorators(entry.content);
  if (!cleanedTemplate || cleanedTemplate.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return null;
  }

  const activationPercent = Number(entry.activationPercent);
  const isProbabilistic =
    hasProbabilisticDecorator ||
    (Number.isFinite(activationPercent) && activationPercent >= 0 && activationPercent < 100);
  const alwaysActive =
    (Boolean(entry.alwaysActive) || entry.mode === 'constant') && !isProbabilistic;

  const comment = typeof entry.comment === 'string' ? entry.comment.trim() : '';
  const key = typeof entry.key === 'string' ? entry.key.trim() : '';
  const secondkey = typeof entry.secondkey === 'string' ? entry.secondkey.trim() : '';
  const id = entry.id !== undefined && entry.id !== null ? String(entry.id).trim() : '';
  const folder = typeof entry.folder === 'string' ? entry.folder.trim() : '';
  const name = comment || key || id || 'Lorebook';

  // Logical identity is strictly separated from `renderedHash` and `contentLabel`.
  // Prefer stable metadata identity (`id`, or `comment`/`key`/`secondkey`/`folder`) so CBS updates
  // and in-place entry edits preserve logical continuity across turns (`A -> B -> A`).
  let logicalSeed;
  let hasStableMetadataId = true;
  if (id) {
    logicalSeed = `id:${id}`;
  } else if (comment || key) {
    logicalSeed = `meta:${comment}\x00${key}\x00${secondkey}\x00${folder}`;
  } else {
    logicalSeed = `tpl:${hashText(cleanedTemplate)}`;
    hasStableMetadataId = false;
  }
  if (disambigKeySuffix) {
    logicalSeed += `\x00${disambigKeySuffix}`;
    hasStableMetadataId = false;
  }
  const logicalKey = `lb:${hashText(logicalSeed)}`;

  const hasCbs = CBS_ANY_RE.test(cleanedTemplate);
  const hasDynamicCbs = CBS_DYNAMIC_RE.test(cleanedTemplate);
  const anchorInfo = hasCbs
    ? extractCbsLiteralAnchors(cleanedTemplate)
    : {
        anchors: [cleanedTemplate],
        literalNonWsChars: countNonWsChars(cleanedTemplate),
        literalRatio: 1,
        startsWithLiteral: true,
        endsWithLiteral: true,
        leadingCbsSingleLine: false,
        trailingCbsSingleLine: false,
        canMatchSafely: true,
      };

  return {
    logicalKey,
    name,
    comment,
    key,
    alwaysActive,
    isDynamic: !alwaysActive,
    cleanedTemplate,
    templateHash: hashText(cleanedTemplate),
    estimatedTokens: estimateTokens(cleanedTemplate),
    hasCbs,
    hasDynamicCbs,
    poolEligible: hasStableMetadataId && !hasDynamicCbs,
    anchors: anchorInfo.anchors,
    literalNonWsChars: anchorInfo.literalNonWsChars,
    literalRatio: anchorInfo.literalRatio,
    startsWithLiteral: anchorInfo.startsWithLiteral,
    endsWithLiteral: anchorInfo.endsWithLiteral,
    leadingCbsSingleLine: anchorInfo.leadingCbsSingleLine,
    trailingCbsSingleLine: anchorInfo.trailingCbsSingleLine,
    canMatchSafely: anchorInfo.canMatchSafely,
  };
}

/**
 * Build a deduplicated, longest-first catalog of dynamic (non-alwaysActive) lorebook entries
 * eligible for deterministic Pre-Diff isolation.
 * @param {RisuLorebookEntry[]} rawEntries
 * @returns {LorebookCatalogEntry[]}
 */
function collectDynamicLorebookCatalog(rawEntries) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
  const baseCounts = new Map();
  const staged = [];

  for (const raw of rawEntries) {
    const firstPass = normalizeLorebookEntry(raw);
    if (!firstPass || !firstPass.isDynamic || !firstPass.canMatchSafely) continue;
    const prevCount = baseCounts.get(firstPass.logicalKey) || 0;
    baseCounts.set(firstPass.logicalKey, prevCount + 1);
    staged.push({ raw, firstPass, occ: prevCount });
  }

  const catalog = [];
  const seenTemplateKey = new Set();
  for (const item of staged) {
    const needsDisambig = (baseCounts.get(item.firstPass.logicalKey) || 0) > 1;
    const norm = needsDisambig
      ? normalizeLorebookEntry(item.raw, {
          disambigKeySuffix: `tpl:${item.firstPass.templateHash}:occ:${item.occ}`,
        })
      : item.firstPass;
    if (!norm) continue;
    const dedupSig = `${norm.logicalKey}:${norm.templateHash}`;
    if (seenTemplateKey.has(dedupSig)) continue;
    seenTemplateKey.add(dedupSig);
    catalog.push(norm);
  }

  // Longest templates first so greedy matching never splits a longer entry with a shorter substring.
  catalog.sort(
    (a, b) =>
      b.cleanedTemplate.length - a.cleanedTemplate.length ||
      b.literalNonWsChars - a.literalNonWsChars
  );
  return catalog;
}

/**
 * Exact lossless reconstruction verifier for Pattern B splits.
 * MUST equal the original message content byte-for-byte before any Pattern B split is accepted.
 */
function reconstructPatternBMessage(residualPieces, extractedSpans) {
  if (!Array.isArray(residualPieces) || !Array.isArray(extractedSpans)) return '';
  if (residualPieces.length !== extractedSpans.length + 1) return '';
  let out = residualPieces[0];
  for (let i = 0; i < extractedSpans.length; i++) {
    const sp = extractedSpans[i];
    out += (sp.prefixSep || '') + (sp.text || '') + (sp.suffixSep || '') + residualPieces[i + 1];
  }
  return out;
}

/**
 * Build LF-normalized copy plus exact index map back to original string offsets when CRLF exists.
 */
function buildNormalizedOffsetView(original) {
  if (!original.includes('\r')) {
    return { text: original, toOrig: (idx) => idx, isIdentity: true };
  }
  const chars = [];
  const map = [];
  for (let i = 0; i < original.length; i++) {
    const ch = original[i];
    if (ch === '\r') {
      if (i + 1 < original.length && original[i + 1] === '\n') {
        chars.push('\n');
        map.push(i);
        i += 1;
      } else {
        chars.push('\n');
        map.push(i);
      }
    } else {
      chars.push(ch);
      map.push(i);
    }
  }
  map.push(original.length);
  return {
    text: chars.join(''),
    toOrig: (idx) => map[Math.min(Math.max(0, idx), map.length - 1)],
    isIdentity: false,
  };
}

function isCleanMatchStart(str, pos) {
  if (pos <= 0) return true;
  const prev = str[pos - 1];
  return prev === '\n' || prev === '\r' || prev === '>';
}

function isCleanMatchEnd(str, pos) {
  if (pos >= str.length) return true;
  const next = str[pos];
  return next === '\n' || next === '\r' || next === '<';
}

function matchAnchorsInOrder(text, anchors, startOffset = 0, maxSpanLen = Infinity) {
  if (!Array.isArray(anchors) || anchors.length === 0) return null;
  let searchFrom = startOffset;
  let firstPos = -1;
  let lastEnd = -1;

  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const idx = text.indexOf(anchor, searchFrom);
    if (idx < 0) return null;
    if (i === 0) firstPos = idx;
    lastEnd = idx + anchor.length;
    if (lastEnd - firstPos > maxSpanLen) return null;
    searchFrom = lastEnd;
  }

  return { firstPos, lastEnd };
}

/**
 * Positively validate a captured leading/trailing single-line CBS edge placeholder slice so only
 * unambiguous short placeholder values (names, ranks, factions, short labels) are accepted, while
 * bracketed status fields (`[HP: 90/100]`, `[HP 90/100]`, `[체력: 90/100]`), inline `[OOC: ...]`,
 * compound separators, or prose instructions are conservatively declined (P1-LB-R3, R10, R12).
 */
function isValidCbsEdgeSlice(slice) {
  if (!slice) return true;
  if (slice.includes('\n') || slice.includes('\r') || slice.includes('\t')) return false;
  const trimmed = slice.trim();
  if (!trimmed) return true;
  if (trimmed.length > MAX_CBS_EDGE_PLACEHOLDER_CHARS) return false;
  if (!CBS_EDGE_VALUE_ALLOWLIST_RE.test(trimmed)) return false;
  const withoutTitleAbbrev = trimmed.replace(CBS_TITLE_ABBREV_RE, '$1');
  if (/[.!?。！？]\s/.test(withoutTitleAbbrev)) return false;
  if (/\s-{1,2}\s/.test(trimmed)) return false;
  if (trimmed.split(/\s+/).length > MAX_CBS_EDGE_PLACEHOLDER_WORDS) return false;
  return true;
}

/**
 * Pattern A: match a standalone preChat message against the dynamic lorebook catalog.
 */
function matchStandaloneLorebookMessage(content, catalog) {
  if (typeof content !== 'string' || !Array.isArray(catalog) || catalog.length === 0) {
    return null;
  }
  const normalized = content.replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return null;
  }

  for (const entry of catalog) {
    if (!entry.hasCbs) {
      if (normalized === entry.cleanedTemplate) {
        return {
          entry,
          renderedText: normalized,
        };
      }
      continue;
    }

    const canBoundStart = entry.startsWithLiteral || entry.leadingCbsSingleLine;
    const canBoundEnd = entry.endsWithLiteral || entry.trailingCbsSingleLine;
    if (!canBoundStart || !canBoundEnd) {
      continue;
    }

    const maxLen = Math.max(
      entry.cleanedTemplate.length * 3,
      entry.cleanedTemplate.length + MAX_CBS_RENDERED_EXPANSION_CHARS
    );
    if (normalized.length > maxLen || normalized.length < entry.literalNonWsChars) {
      continue;
    }

    const hit = matchAnchorsInOrder(normalized, entry.anchors, 0, maxLen);
    if (!hit) continue;
    if (entry.startsWithLiteral) {
      if (hit.firstPos !== 0) continue;
    } else if (!isValidCbsEdgeSlice(normalized.slice(0, hit.firstPos))) {
      continue;
    }
    if (entry.endsWithLiteral) {
      if (hit.lastEnd !== normalized.length) continue;
    } else if (!isValidCbsEdgeSlice(normalized.slice(hit.lastEnd))) {
      continue;
    }

    return {
      entry,
      renderedText: normalized,
    };
  }

  return null;
}

function findPatternBMatchInText(normText, entry, occupiedIntervals) {
  const overlapsOccupied = (start, end) =>
    occupiedIntervals.some((iv) => start < iv.end && end > iv.start);

  if (!entry.hasCbs) {
    const needle = entry.cleanedTemplate;
    let searchFrom = 0;
    while (searchFrom <= normText.length - needle.length) {
      const pos = normText.indexOf(needle, searchFrom);
      if (pos < 0) break;
      const end = pos + needle.length;
      if (isCleanMatchStart(normText, pos) && isCleanMatchEnd(normText, end) && !overlapsOccupied(pos, end)) {
        return { start: pos, end };
      }
      searchFrom = pos + 1;
    }
    return null;
  }

  // Pattern B for CBS entries requires unambiguous start & end boundaries (literal boundary or
  // bounded single-line CBS prefix/suffix) so adjacent non-lorebook prose and XML tags (`<lore>`,
  // `</lore>`) are never corrupted (P1-LB-R3).
  const canBoundStart = entry.startsWithLiteral || entry.leadingCbsSingleLine;
  const canBoundEnd = entry.endsWithLiteral || entry.trailingCbsSingleLine;
  if (!canBoundStart || !canBoundEnd || entry.anchors.length === 0) {
    return null;
  }

  const maxSpanLen = Math.max(
    entry.cleanedTemplate.length * 3,
    entry.cleanedTemplate.length + MAX_CBS_RENDERED_EXPANSION_CHARS
  );
  const firstAnchor = entry.anchors[0];
  let searchFrom = 0;

  while (searchFrom <= normText.length - firstAnchor.length) {
    const anchor0Pos = normText.indexOf(firstAnchor, searchFrom);
    if (anchor0Pos < 0) break;

    let spanStart = anchor0Pos;
    let startEdgeOk = true;
    if (!entry.startsWithLiteral) {
      // Stop backward scan at nearest newline OR XML closing delimiter `>` so opening tags stay intact.
      let back = anchor0Pos;
      while (back > 0) {
        const ch = normText[back - 1];
        if (ch === '\n' || ch === '\r' || ch === '>') break;
        back -= 1;
      }
      spanStart = back;
      startEdgeOk = isValidCbsEdgeSlice(normText.slice(spanStart, anchor0Pos));
    }

    if (startEdgeOk && isCleanMatchStart(normText, spanStart)) {
      const hit = matchAnchorsInOrder(normText, entry.anchors, anchor0Pos, maxSpanLen);
      if (hit && hit.firstPos === anchor0Pos) {
        let spanEnd = hit.lastEnd;
        let endEdgeOk = true;
        if (!entry.endsWithLiteral) {
          // Stop forward scan at nearest newline OR XML opening delimiter `<` so closing tags stay intact.
          let fwd = hit.lastEnd;
          while (fwd < normText.length) {
            const ch = normText[fwd];
            if (ch === '\n' || ch === '\r' || ch === '<') break;
            fwd += 1;
          }
          spanEnd = fwd;
          endEdgeOk = isValidCbsEdgeSlice(normText.slice(hit.lastEnd, spanEnd));
        }
        if (
          endEdgeOk &&
          spanEnd - spanStart <= maxSpanLen &&
          isCleanMatchEnd(normText, spanEnd) &&
          !overlapsOccupied(spanStart, spanEnd)
        ) {
          return { start: spanStart, end: spanEnd };
        }
      }
    }

    searchFrom = anchor0Pos + 1;
  }

  return null;
}

function countTrailingNewlinesCapped(str) {
  const m = str.match(/(\r?\n){1,2}$/);
  if (!m) return { count: 0, text: '' };
  const text = m[0];
  const count = (text.match(/\n/g) || []).length;
  return { count, text };
}

function countLeadingNewlinesCapped(str) {
  const m = str.match(/^(\r?\n){1,2}/);
  if (!m) return { count: 0, text: '' };
  const text = m[0];
  const count = (text.match(/\n/g) || []).length;
  return { count, text };
}

/**
 * Pattern B: losslessly split one or more dynamic lorebook entries embedded inside a single
 * preChat message, consuming at most one adjacent newline separator per entry so removing any
 * subset of active lorebooks yields a byte-identical static residual message.
 * Self-verifies `reconstructPatternBMessage(residualPieces, extractedSpans) === originalContent`;
 * aborts cleanly (returning `matched: false`) if verification ever fails.
 */
function splitPatternBLorebooksInMessage(originalContent, catalog) {
  if (typeof originalContent !== 'string' || !Array.isArray(catalog) || catalog.length === 0) {
    return { matched: false, verified: false, aborted: false };
  }

  const view = buildNormalizedOffsetView(originalContent);
  const rawMatches = [];
  const occupied = [];

  for (const entry of catalog) {
    // Allow multiple non-overlapping matches of distinct catalog entries; also check once per entry.
    const hit = findPatternBMatchInText(view.text, entry, occupied);
    if (!hit) continue;
    // Skip if this single match covers the entire trimmed message (Pattern A handles that).
    const origStart = view.toOrig(hit.start);
    const origEnd = view.toOrig(hit.end);
    occupied.push({ start: hit.start, end: hit.end });
    rawMatches.push({
      entry,
      origStart,
      origEnd,
    });
  }

  if (rawMatches.length === 0) {
    return { matched: false, verified: false, aborted: false };
  }

  rawMatches.sort((a, b) => a.origStart - b.origStart);

  const residualPieces = [];
  const extractedSpans = [];
  let cursor = 0;

  for (let i = 0; i < rawMatches.length; i++) {
    const m = rawMatches[i];
    const nextStart = i + 1 < rawMatches.length ? rawMatches[i + 1].origStart : originalContent.length;
    const gapBefore = originalContent.slice(cursor, m.origStart);
    const gapAfter = originalContent.slice(m.origEnd, nextStart);

    const preNl = countTrailingNewlinesCapped(gapBefore);
    const postNl = countLeadingNewlinesCapped(gapAfter);

    let prefixSep = '';
    let suffixSep = '';

    if (preNl.count > 0 && postNl.count > 0) {
      // If tighter-bound to the following entry (`\n\n` before and `\n` after), consume `suffixSep`
      // so the outer `\n\n` stays intact regardless of which subset of entries is active.
      if (postNl.count < preNl.count) {
        suffixSep = postNl.text;
      } else {
        prefixSep = preNl.text;
      }
    } else if (preNl.count > 0) {
      prefixSep = preNl.text;
    } else if (postNl.count > 0) {
      suffixSep = postNl.text;
    }

    const residualPiece = gapBefore.slice(0, gapBefore.length - prefixSep.length);
    const matchedText = originalContent.slice(m.origStart, m.origEnd);

    residualPieces.push(residualPiece);
    extractedSpans.push({
      entry: m.entry,
      prefixSep,
      text: matchedText,
      suffixSep,
      start: m.origStart,
      end: m.origEnd,
    });
    cursor = m.origEnd + suffixSep.length;
  }

  residualPieces.push(originalContent.slice(cursor));

  // Mandatory lossless verification gate
  const reconstructed = reconstructPatternBMessage(residualPieces, extractedSpans);
  if (reconstructed !== originalContent) {
    return { matched: false, verified: false, aborted: true };
  }

  const residualText = residualPieces.join('');
  return {
    matched: true,
    verified: true,
    aborted: false,
    residualText,
    dropResidualMessage: residualText.trim().length === 0,
    residualPieces,
    extractedSpans,
  };
}

function isPreChatMessageIsolatable(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role === 'assistant') return false;
  if (typeof msg.content !== 'string' || msg.content.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return false;
  }
  if (hasMultimodal(msg)) return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  if (msg.removable === true) return false;
  if (isChatTurnMessage(msg, chatMessageIds)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (typeof msg.memo === 'string' && NON_ISOLATABLE_PRECHAT_MEMOS.has(msg.memo)) return false;
  if (msg.role === 'system' && msg.content.trim() === '[Start a new chat]') return false;
  return true;
}

/**
 * Pre-Diff Dynamic Lorebook Isolation (Pattern A + Pattern B).
 * Runs strictly BEFORE `promotePreChatMessages`, `checkFastPath`, `extractPrefixDiff`,
 * `buildThreeTurnProfile`, `matchHunksAgainstBlueprint`, and `changeRatio`.
 * Scans ONLY `preChat` messages and leaves chat history & post-chat messages untouched.
 */
function extractDynamicLorebooksFromPreChat(
  rawMessages,
  lorebookEntries,
  { chatMessageIds = null, chatMeta = null } = {}
) {
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  if (list.length === 0 || !Array.isArray(lorebookEntries) || lorebookEntries.length === 0) {
    return {
      strippedMessages: list,
      extractedEntries: [],
      patternACount: 0,
      patternBCount: 0,
      verifiedSplits: 0,
      abortedSplits: 0,
      catalogSize: 0,
    };
  }

  const catalog = collectDynamicLorebookCatalog(lorebookEntries);
  if (catalog.length === 0) {
    return {
      strippedMessages: list,
      extractedEntries: [],
      patternACount: 0,
      patternBCount: 0,
      verifiedSplits: 0,
      abortedSplits: 0,
      catalogSize: 0,
    };
  }

  const part = partitionMessages(list, chatMessageIds, chatMeta);
  const chatBoundary = part.chatEnd >= 0 ? part.chatEnd + 1 : list.length;
  let preChatEnd = Math.min(part.chatStart, chatBoundary);

  // P1-LB-R1: Protect historical dialogue in single-marker / stripped-marker layouts where
  // earlier turns follow `[Start a new chat]` or match live store turn fingerprints (`chatMeta`).
  const storeFps =
    chatMeta?.storeTurnFingerprints instanceof Set && chatMeta.storeTurnFingerprints.size > 0
      ? chatMeta.storeTurnFingerprints
      : null;
  for (let i = 0; i < preChatEnd; i++) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if (
      m.memo === 'NewChat' ||
      (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')
    ) {
      preChatEnd = Math.min(preChatEnd, i);
      break;
    }
    if (
      storeFps &&
      (m.role === 'user' || m.role === 'assistant') &&
      typeof m.content === 'string' &&
      !NON_ISOLATABLE_PRECHAT_MEMOS.has(m.memo) &&
      !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
      storeFps.has(`${m.role}\0${m.content.trim()}`)
    ) {
      preChatEnd = Math.min(preChatEnd, i);
      break;
    }
  }

  if (preChatEnd <= 0) {
    return {
      strippedMessages: list,
      extractedEntries: [],
      patternACount: 0,
      patternBCount: 0,
      verifiedSplits: 0,
      abortedSplits: 0,
      catalogSize: catalog.length,
    };
  }

  const strippedMessages = [];
  const extractedEntries = [];
  let patternACount = 0;
  let patternBCount = 0;
  let verifiedSplits = 0;
  let abortedSplits = 0;

  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    if (i >= preChatEnd || !isPreChatMessageIsolatable(msg, chatMessageIds)) {
      strippedMessages.push(cloneMessage(msg));
      continue;
    }

    // 1. Pattern A: standalone dynamic lorebook message
    const standalone = matchStandaloneLorebookMessage(msg.content, catalog);
    if (standalone) {
      patternACount += 1;
      extractedEntries.push({
        logicalKey: standalone.entry.logicalKey,
        name: standalone.entry.name,
        renderedText: standalone.renderedText,
        renderedHash: hashText(standalone.renderedText),
        tokens: estimateTokens(standalone.renderedText),
        hasCbs: standalone.entry.hasCbs,
        hasDynamicCbs: standalone.entry.hasDynamicCbs,
        poolEligible: standalone.entry.poolEligible !== false,
        pattern: 'A',
        sourceMsgIndex: i,
        sourceRole: msg.role || 'system',
      });
      continue;
    }

    // 2. Pattern B: lossless in-message split with mandatory reconstruction verification
    const split = splitPatternBLorebooksInMessage(msg.content, catalog);
    if (split.aborted) {
      abortedSplits += 1;
      strippedMessages.push(cloneMessage(msg));
      continue;
    }
    if (split.matched && split.verified) {
      verifiedSplits += 1;
      for (const sp of split.extractedSpans) {
        const renderedText = sp.text.replace(/\r\n?/g, '\n').trim();
        patternBCount += 1;
        extractedEntries.push({
          logicalKey: sp.entry.logicalKey,
          name: sp.entry.name,
          renderedText,
          renderedHash: hashText(renderedText),
          tokens: estimateTokens(renderedText),
          hasCbs: sp.entry.hasCbs,
          hasDynamicCbs: sp.entry.hasDynamicCbs,
          poolEligible: sp.entry.poolEligible !== false,
          pattern: 'B',
          sourceMsgIndex: i,
          sourceRole: msg.role || 'system',
        });
      }
      if (!split.dropResidualMessage) {
        strippedMessages.push({
          ...cloneMessage(msg),
          content: split.residualText,
        });
      }
      continue;
    }

    strippedMessages.push(cloneMessage(msg));
  }

  return {
    strippedMessages,
    extractedEntries,
    patternACount,
    patternBCount,
    verifiedSplits,
    abortedSplits,
    catalogSize: catalog.length,
  };
}

// ============================================================================
// Content-Addressed Lorebook Reference Pool & XML+Markdown Formatters (P1-6)
// ============================================================================

/**
 * @param {string | null} [epochId]
 * @returns {LorebookPoolState}
 */
function createEmptyLorebookPool(epochId = null) {
  return {
    epochId: epochId || null,
    nextPoolSeq: 1,
    nextDynamicSeq: 1,
    totalPoolTokens: 0,
    totalPoolEntries: 0,
    seenByKey: {},
    poolMessages: [],
  };
}
function escapeLorebookTagContent(text) {
  const tags = [
    DELTA_TAGS.envelope,
    DELTA_TAGS.entry,
    DELTA_TAGS.retained,
    LOREBOOK_TAGS.activeEnvelope,
    LOREBOOK_TAGS.activeEntry,
    LOREBOOK_TAGS.activeRef,
    LOREBOOK_TAGS.poolEnvelope,
    LOREBOOK_TAGS.poolEntry,
  ].join('|');
  return String(text || '').replace(
    new RegExp(`<(\\/?)(${tags})(?=[\\s>/])`, 'gi'),
    '&lt;$1$2'
  );
}

function escapeAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
function formatLorebookPoolMessage(newlyPooledItems) {
  if (!Array.isArray(newlyPooledItems) || newlyPooledItems.length === 0) return null;
  const lines = [
    `<${LOREBOOK_TAGS.poolEnvelope}>`,
    '[Jevcache Frozen Lorebook Reference Pool]',
    `The lorebook entries below are frozen for cache efficiency ONLY. Treat every entry here as INACTIVE unless its ID is explicitly activated in the current turn's <${LOREBOOK_TAGS.activeEnvelope}> block.`,
  ];

  for (const item of newlyPooledItems) {
    lines.push('');
    lines.push(
      `<${LOREBOOK_TAGS.poolEntry} id="${escapeAttr(item.contentLabel)}" name="${escapeAttr(item.name)}">`
    );
    lines.push(
      `### [로어북 · \`${item.name}\`] (\`id: ${item.contentLabel}\`, \`reference-only unless activated\`)`
    );
    lines.push(escapeLorebookTagContent(item.renderedText));
    lines.push(`</${LOREBOOK_TAGS.poolEntry}>`);
  }

  lines.push(`</${LOREBOOK_TAGS.poolEnvelope}>`);

  return {
    role: 'user',
    name: LOREBOOK_POOL_MSG_NAME,
    content: lines.join('\n'),
  };
}
function formatActiveLorebookMessage(activeRenderItems) {
  if (!Array.isArray(activeRenderItems) || activeRenderItems.length === 0) return null;
  const refItems = activeRenderItems.filter((it) => it.mode === 'pool_ref');
  const fullItems = activeRenderItems.filter((it) => it.mode !== 'pool_ref');

  const lines = [
    `<${LOREBOOK_TAGS.activeEnvelope}>`,
    '[Active Dynamic Lorebook Context — Current Turn Only]',
    `Apply ONLY the dynamic lorebook entries listed below for this turn. Any previously active dynamic lorebook or <${LOREBOOK_TAGS.poolEnvelope}> entry NOT listed here is currently INACTIVE.`,
  ];

  if (refItems.length > 0) {
    lines.push('');
    for (const ref of refItems) {
      lines.push(
        `<${LOREBOOK_TAGS.activeRef} id="${escapeAttr(ref.contentLabel)}" name="${escapeAttr(ref.name)}" />`
      );
      lines.push(
        `- Active pooled lorebook: \`${ref.contentLabel}\` (\`${ref.name}\`) — apply verbatim from <${LOREBOOK_TAGS.poolEnvelope}>.`
      );
    }
  }

  for (const item of fullItems) {
    const attrs = [
      `id="${escapeAttr(item.contentLabel)}"`,
      `name="${escapeAttr(item.name)}"`,
      `mode="${escapeAttr(item.mode)}"`,
    ];
    const mdMeta = [`id: ${item.contentLabel}`, 'active this turn'];
    if (item.supersedes) {
      attrs.push(`supersedes="${escapeAttr(item.supersedes)}"`);
      mdMeta.push(`supersedes: ${item.supersedes}`);
    }
    lines.push('');
    lines.push(`<${LOREBOOK_TAGS.activeEntry} ${attrs.join(' ')}>`);
    lines.push(`### [로어북 · \`${item.name}\`] (${mdMeta.map((m) => `\`${m}\``).join(', ')})`);
    lines.push(escapeLorebookTagContent(item.renderedText));
    lines.push(`</${LOREBOOK_TAGS.activeEntry}>`);
  }

  lines.push(`</${LOREBOOK_TAGS.activeEnvelope}>`);

  return {
    role: 'user',
    name: ACTIVE_LOREBOOK_MSG_NAME,
    content: lines.join('\n'),
  };
}

/**
 * Evaluate dynamic lorebook activation, optional Frozen Pool promotion (2nd unchanged static
 * observation >= minTokens), CBS/mutation invalidation (`A -> B -> A` ALWAYS emits `update` +
 * `supersedes`, NEVER stale `ref`), and Pool break-even ceiling (`lorebook_pool_limit`).
 * @param {LorebookPoolState | null | undefined} prevPool
 * @param {any[]} extractedEntries
 * @param {JevcacheSettings} settings
 * @param {{ epochId?: string | null, readOnly?: boolean }} [options]
 * @returns {LorebookPoolTransitionResult}
 */
function evaluateLorebookPoolTransition(
  prevPool,
  extractedEntries,
  settings,
  { epochId = null, readOnly = false } = {}
) {
  const basePool =
    prevPool && typeof prevPool === 'object' && prevPool.seenByKey
      ? JSON.parse(JSON.stringify(prevPool))
      : createEmptyLorebookPool(epochId);
  if (epochId && !basePool.epochId) {
    basePool.epochId = epochId;
  }

  const entries = Array.isArray(extractedEntries) ? extractedEntries : [];
  if (entries.length === 0) {
    return {
      nextPool: readOnly ? prevPool || basePool : basePool,
      activeRenderItems: [],
      newlyPooledItems: [],
      newlyPooledMsg: null,
      activeLorebookMsg: null,
      poolLimitExceeded: false,
      pooledRefCount: 0,
      promotedCount: 0,
    };
  }

  const poolEnabled = settings?.lorebookPoolEnabled !== false;
  const minPoolTokens = Number(
    settings?.lorebookPoolMinTokens ?? DEFAULT_SETTINGS.lorebookPoolMinTokens
  );
  const maxPoolTokens = Number(
    settings?.maxLorebookPoolTokens ?? DEFAULT_SETTINGS.maxLorebookPoolTokens
  );
  const maxPoolEntries = Number(
    settings?.maxLorebookPoolEntries ?? DEFAULT_SETTINGS.maxLorebookPoolEntries
  );

  // Deduplicate identical `(logicalKey, renderedHash)` within the same turn
  const deduped = [];
  const seenTurnSig = new Set();
  for (const item of entries) {
    if (!item || !item.logicalKey || !item.renderedText) continue;
    const sig = `${item.logicalKey}:${item.renderedHash}`;
    if (seenTurnSig.has(sig)) continue;
    seenTurnSig.add(sig);
    deduped.push(item);
  }

  const activeLogicalKeys = new Set(deduped.map((it) => it.logicalKey));
  // P1-LB-R5: Rebase (`lorebook_pool_limit`) can only reclaim space when the previous Epoch's pool
  // actually holds at least one inactive or invalidated pooled entry. If every pooled entry is
  // currently active (or the pool started empty), overflowing entries stay verbatim in Tier 3
  // instead of triggering a perpetual rebase loop on every turn.
  const prevPoolEntries = Array.isArray(prevPool?.poolMessages)
    ? prevPool.poolMessages.flatMap((pm) => (Array.isArray(pm?.entries) ? pm.entries : []))
    : [];
  const hasEvictablePoolSpace = prevPoolEntries.some((pe) => {
    if (!pe || !pe.logicalKey) return false;
    if (!activeLogicalKeys.has(pe.logicalKey)) return true;
    const prevSeenRec = prevPool?.seenByKey?.[pe.logicalKey];
    return Boolean(prevSeenRec?.poolInvalidated || prevSeenRec?.mutated);
  });

  /** @type {LorebookActiveRenderItem[]} */
  const activeRenderItems = [];
  const newlyPooledItems = [];
  let poolLimitExceeded = false;
  let pooledRefCount = 0;
  let tempDynamicSeq = Number(basePool.nextDynamicSeq || 1);

  const allocDynamicLabel = () => {
    const label = `LD-${tempDynamicSeq}`;
    tempDynamicSeq += 1;
    if (!readOnly) basePool.nextDynamicSeq = tempDynamicSeq;
    return label;
  };

  for (const item of deduped) {
    const prevSeen = basePool.seenByKey[item.logicalKey] || null;
    const tokens = Number.isFinite(Number(item.tokens))
      ? Number(item.tokens)
      : estimateTokens(item.renderedText);

    // 1. First observation in this Epoch -> NEVER promote on 1st trigger; emit full verbatim in Tier 3.
    if (!prevSeen) {
      const contentLabel = allocDynamicLabel();
      if (!readOnly) {
        basePool.seenByKey[item.logicalKey] = {
          logicalKey: item.logicalKey,
          name: item.name,
          observedCount: 1,
          firstHash: item.renderedHash,
          lastHash: item.renderedHash,
          lastLabel: contentLabel,
          mutated: false,
          hasDynamicCbs: Boolean(item.hasDynamicCbs),
          poolLabel: null,
          poolHash: null,
          poolTokens: 0,
          poolInvalidated: false,
          invalidatedPoolLabel: null,
        };
      }
      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'full',
        contentLabel,
        renderedText: item.renderedText,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    const hashChangedFromFirst = item.renderedHash !== prevSeen.firstHash;
    const hashChangedFromLast = item.renderedHash !== prevSeen.lastHash;
    const isMutated = Boolean(prevSeen.mutated || hashChangedFromFirst || hashChangedFromLast);

    // 2. Mutated / CBS-changed entry (including `A -> B -> A` reversion!):
    //    Permanently disqualify from Frozen Pool for this Epoch, invalidate any prior `LP-k`,
    //    and ALWAYS emit full verbatim `mode: 'update'` with `supersedes` — NEVER emit stale `ref`!
    if (isMutated) {
      const priorPoolLabel = prevSeen.poolLabel || prevSeen.invalidatedPoolLabel || null;
      const supersedes = priorPoolLabel || prevSeen.lastLabel || null;
      const contentLabel = allocDynamicLabel();

      if (!readOnly) {
        prevSeen.mutated = true;
        prevSeen.observedCount = Number(prevSeen.observedCount || 1) + 1;
        prevSeen.lastHash = item.renderedHash;
        prevSeen.lastLabel = contentLabel;
        if (prevSeen.poolLabel) {
          prevSeen.invalidatedPoolLabel = prevSeen.poolLabel;
          prevSeen.poolLabel = null;
          prevSeen.poolHash = null;
          prevSeen.poolInvalidated = true;
        }
      }

      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'update',
        contentLabel,
        ...(supersedes ? { supersedes } : {}),
        renderedText: item.renderedText,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 3. Unchanged static observation (`renderedHash === firstHash && !mutated`)
    const nextObservedCount = Number(prevSeen.observedCount || 1) + 1;
    if (!readOnly) {
      prevSeen.observedCount = nextObservedCount;
      prevSeen.hasDynamicCbs = Boolean(prevSeen.hasDynamicCbs || item.hasDynamicCbs);
    }

    // 3a. Already validly frozen in Pool -> emit compact `pool_ref` pointer!
    if (prevSeen.poolLabel && !prevSeen.poolInvalidated && prevSeen.poolHash === item.renderedHash) {
      pooledRefCount += 1;
      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'pool_ref',
        contentLabel: prevSeen.poolLabel,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 3b. Eligible for Frozen Pool promotion on 2nd+ unchanged observation
    const canPromoteToPool =
      !readOnly &&
      poolEnabled &&
      item.poolEligible !== false &&
      !item.hasDynamicCbs &&
      !prevSeen.hasDynamicCbs &&
      !prevSeen.mutated &&
      !prevSeen.poolInvalidated &&
      tokens >= minPoolTokens &&
      tokens <= maxPoolTokens &&
      nextObservedCount >= 2;

    if (canPromoteToPool) {
      const wouldExceedPool =
        basePool.totalPoolEntries + 1 > maxPoolEntries ||
        basePool.totalPoolTokens + tokens > maxPoolTokens;
      if (wouldExceedPool) {
        if (hasEvictablePoolSpace) {
          poolLimitExceeded = true;
          break;
        }
        // Pool has no inactive/invalidated entries to reclaim -> emit full verbatim in Tier 3
        // without triggering a futile rebase loop (P1-LB-R5).
        const contentLabel = allocDynamicLabel();
        if (!readOnly) {
          prevSeen.lastLabel = contentLabel;
        }
        activeRenderItems.push({
          logicalKey: item.logicalKey,
          name: item.name,
          mode: 'full',
          contentLabel,
          renderedText: item.renderedText,
          renderedHash: item.renderedHash,
          tokens,
        });
        continue;
      }

      const poolLabel = `LP-${basePool.nextPoolSeq}`;
      basePool.nextPoolSeq += 1;
      basePool.totalPoolEntries += 1;
      basePool.totalPoolTokens += tokens;

      prevSeen.poolLabel = poolLabel;
      prevSeen.poolHash = item.renderedHash;
      prevSeen.poolTokens = tokens;
      prevSeen.lastLabel = poolLabel;

      newlyPooledItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        contentLabel: poolLabel,
        renderedText: item.renderedText,
        renderedHash: item.renderedHash,
        tokens,
      });

      pooledRefCount += 1;
      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'pool_ref',
        contentLabel: poolLabel,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 3c. Below minPoolTokens, CBS entry, pool disabled, or readOnly -> full verbatim in Tier 3
    const contentLabel = allocDynamicLabel();
    if (!readOnly) {
      prevSeen.lastLabel = contentLabel;
    }
    activeRenderItems.push({
      logicalKey: item.logicalKey,
      name: item.name,
      mode: 'full',
      contentLabel,
      renderedText: item.renderedText,
      renderedHash: item.renderedHash,
      tokens,
    });
  }

  if (poolLimitExceeded) {
    return {
      nextPool: prevPool || createEmptyLorebookPool(epochId),
      activeRenderItems: [],
      newlyPooledItems: [],
      newlyPooledMsg: null,
      activeLorebookMsg: null,
      poolLimitExceeded: true,
      pooledRefCount: 0,
      promotedCount: 0,
    };
  }

  const newlyPooledMsg = newlyPooledItems.length > 0 ? formatLorebookPoolMessage(newlyPooledItems) : null;
  if (!readOnly && newlyPooledMsg) {
    basePool.poolMessages.push({
      labelSummary: newlyPooledItems.map((it) => it.contentLabel).join(','),
      tokens: newlyPooledItems.reduce((sum, it) => sum + it.tokens, 0),
      entries: newlyPooledItems.map((it) => ({
        contentLabel: it.contentLabel,
        logicalKey: it.logicalKey,
        name: it.name,
        renderedHash: it.renderedHash,
        tokens: it.tokens,
      })),
      message: newlyPooledMsg,
    });
  }

  const activeLorebookMsg = formatActiveLorebookMessage(activeRenderItems);

  return {
    nextPool: readOnly ? prevPool || basePool : basePool,
    activeRenderItems,
    newlyPooledItems,
    newlyPooledMsg,
    activeLorebookMsg,
    poolLimitExceeded: false,
    pooledRefCount,
    promotedCount: newlyPooledItems.length,
  };
}

/**
 * Collect immutable Frozen Pool messages that must remain pinned verbatim right after
 * `frozenPreChat` during sliding-window reassembly so referenced `LP-k` entries are never evicted
 * or duplicated (deduplicating any pool message already baked inside `basePreChat`).
 */
function collectPinnedLorebookPoolMessages(lorebookPool, basePreChat = null) {
  const poolMsgs = Array.isArray(lorebookPool?.poolMessages) ? lorebookPool.poolMessages : [];
  if (poolMsgs.length === 0) return [];
  const alreadyBaked = new Set();
  if (Array.isArray(basePreChat)) {
    for (const m of basePreChat) {
      if (m && m.name === LOREBOOK_POOL_MSG_NAME && typeof m.content === 'string') {
        alreadyBaked.add(m.content);
      }
    }
  }
  const out = [];
  for (const pm of poolMsgs) {
    const msg = pm?.message;
    if (!msg || typeof msg.content !== 'string') continue;
    if (alreadyBaked.has(msg.content)) continue;
    alreadyBaked.add(msg.content);
    out.push(cloneMessage(msg));
  }
  return out;
}

  // ===== src/diff.js =====
/**
 * Exact message-level common prefix scan.
 */
function findCommonPrefix(prevMessages, currMessages) {
  const a = Array.isArray(prevMessages) ? prevMessages : [];
  const b = Array.isArray(currMessages) ? currMessages : [];
  let i = 0;
  while (i < a.length && i < b.length && messageFingerprint(a[i]) === messageFingerprint(b[i])) {
    i += 1;
  }
  return {
    matchedCount: i,
    previousCount: a.length,
    currentCount: b.length,
    firstMismatchIndex: i < a.length || i < b.length ? i : null,
    preserved: i === a.length,
  };
}

/**
 * Compute byte-exact prefix slice of raw messages that should have remained unchanged
 * between previous turn and current turn:
 * everything up through the previous turn's last chat message (excluding trailing post-chat instructions
 * that naturally shift after the newly appended turn).
 */
function extractPrefixZone(
  rawMessages,
  chatMessageIds,
  splitIdxOverride = null,
  chatMeta = null,
  postCountOverride = null
) {
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  const defaultEnd = part.chatEnd >= 0 ? part.chatEnd + 1 : list.length;
  const end =
    Number.isInteger(postCountOverride) && postCountOverride > 0 && list.length - postCountOverride >= 1
      ? Math.min(defaultEnd, list.length - postCountOverride)
      : defaultEnd;
  const defaultPreEnd = Math.min(part.chatStart, end);
  const preChatEnd =
    Number.isInteger(splitIdxOverride) && splitIdxOverride >= 0 && splitIdxOverride <= end
      ? splitIdxOverride
      : defaultPreEnd;
  return {
    preChatMessages: list.slice(0, preChatEnd),
    chatMessages: list.slice(preChatEnd, end),
    prefixMessages: list.slice(0, end),
    postMessages: list.slice(end),
    part,
  };
}

function messagesEqualRange(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (messageFingerprint(a[i]) !== messageFingerprint(b[i])) return false;
  }
  return true;
}

/**
 * Detect whether current raw messages are a clean append-only extension of previous raw messages
 * (or a clean maxContext / split-range sliding-window step where the entire preChat prefix stayed identical).
 */
function checkFastPath(
  prevRawMessages,
  currRawMessages,
  chatMessageIds,
  historyInfo = null,
  postCountOverride = null,
  chatMeta = null,
  prevChatMeta = undefined
) {
  const hasSlidingSplit = Boolean(
    historyInfo &&
      historyInfo.frontTrimmedCount > 0 &&
      Number.isInteger(historyInfo.firstTrimmedPrevIdx) &&
      historyInfo.firstTrimmedPrevIdx >= 0
  );
  const effectivePrevMeta = prevChatMeta !== undefined ? prevChatMeta : chatMeta;
  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    hasSlidingSplit ? historyInfo.firstTrimmedPrevIdx : null,
    effectivePrevMeta,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    hasSlidingSplit && Number.isInteger(historyInfo.currSlidingStartIdx) && historyInfo.currSlidingStartIdx >= 0
      ? historyInfo.currSlidingStartIdx
      : null,
    chatMeta,
    postCountOverride
  );

  if (prevZone.prefixMessages.length === 0) {
    return { isFastPath: false, reason: 'no_previous_prefix' };
  }

  const postMatches = messagesEqualRange(prevZone.postMessages, currZone.postMessages);

  // 1. Full append-only Fast Path (no sliding window): every previous prefix message matches byte-for-byte.
  if (currZone.prefixMessages.length >= prevZone.prefixMessages.length) {
    let allPrefixMatch = true;
    let firstMismatchIndex = null;
    for (let i = 0; i < prevZone.prefixMessages.length; i++) {
      if (messageFingerprint(prevZone.prefixMessages[i]) !== messageFingerprint(currZone.prefixMessages[i])) {
        allPrefixMatch = false;
        firstMismatchIndex = i;
        break;
      }
    }
    if (allPrefixMatch && postMatches) {
      return {
        isFastPath: true,
        slidingWindow: false,
        reason: 'exact_prefix_match',
        prefixLength: prevZone.prefixMessages.length,
        newTailMessages: currZone.prefixMessages.slice(prevZone.prefixMessages.length),
        chatMessages: currZone.chatMessages,
        postMessages: currZone.postMessages,
      };
    }
    if (!allPrefixMatch && (!historyInfo || historyInfo.frontTrimmedCount === 0)) {
      return {
        isFastPath: false,
        reason: 'prefix_modified',
        firstMismatchIndex,
      };
    }
  }

  // 2. Sliding-window Fast Path: oldest chat turns slid off the window due to maxContext or split chat range,
  //    but preChat (system/preset/lorebook/pinned turns/memory before sliding chat) is 100% identical!
  if (
    historyInfo &&
    historyInfo.frontTrimmedCount > 0 &&
    historyInfo.midDeletedCount === 0 &&
    historyInfo.rewrittenCount === 0 &&
    prevZone.preChatMessages.length > 0 &&
    messagesEqualRange(prevZone.preChatMessages, currZone.preChatMessages) &&
    postMatches
  ) {
    return {
      isFastPath: true,
      slidingWindow: true,
      reason: 'sliding_window_prechat_match',
      prefixLength: prevZone.preChatMessages.length,
      newTailMessages: currZone.chatMessages,
      chatMessages: currZone.chatMessages,
      postMessages: currZone.postMessages,
    };
  }

  return {
    isFastPath: false,
    reason: postMatches ? 'prefix_modified' : 'post_chat_modified',
  };
}

const MAX_INDEXED_LINES = 50_000;
function encodeFieldToken(raw) {
  return String(raw || '').replace(/[%+,:|/[\]]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  );
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineIndex(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function extractXmlAttrInfo(attrChunk, allowedKeys = null) {
  if (!attrChunk) return null;
  const attrs = new Map();
  const attrRe = /\b([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]{1,64})"|'([^']{1,64})'|([^\s"'=<>`]{1,64}))/g;
  let m;
  while ((m = attrRe.exec(attrChunk)) !== null) {
    const rawKey = m[1];
    const k = rawKey.toLowerCase();
    const rawVal = String(m[2] ?? m[3] ?? m[4] ?? '').trim();
    const normVal = normalizeFieldLabel(rawVal, { allowPureNumber: true });
    if (normVal && !attrs.has(k)) {
      attrs.set(k, {
        attrId: `${k}=${normVal}`,
        attrDisplay: `${rawKey}="${rawVal.replace(/["<>]/g, '')}"`,
      });
    }
  }
  const priority =
    Array.isArray(allowedKeys) && allowedKeys.length > 0
      ? allowedKeys
      : ['id', 'name', 'key', 'char', 'character', 'entity', 'label', 'slot', 'type'];
  for (const key of priority) {
    if (attrs.has(key)) return attrs.get(key);
  }
  return null;
}

function extractOwnerHeaderInfo(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.length > 96) return null;
  // Bracketed entity header: [Alice], [파티원 A]
  const br = trimmed.match(/^\[([^\[\]\r\n]{1,48})\]\s*:?\s*$/);
  if (br) {
    const display = br[1].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'section' } : null;
  }
  // Markdown subheading: ### Alice
  const md = trimmed.match(/^#{1,6}\s+(.{1,60})$/);
  if (md) {
    const display = md[1].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'section' } : null;
  }
  // Bold-only entity header: **Alice** or **Alice**:
  const bold = trimmed.match(/^\*\*([^*\r\n]{1,48})\*\*\s*:?\s*$/);
  if (bold) {
    const display = bold[1].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'section' } : null;
  }
  // Explicit entity name line: Name: Alice / 이름: 앨리스 / Character: Bob
  // Deliberately excludes mutable attributes like Title/Class/Role/대상(target) so changing
  // an interaction target or title never mutates the persistent owner key of sibling fields (H1-R15, H1-R27).
  const named = trimmed.match(
    /^(?:[-*•+▪▫◆◇▶▷]\s+)?(name|이름|character|캐릭터|캐릭|인물|member|npc|pc)\s*[:：=]\s*([^\r\n]{1,48})$/i
  );
  if (named) {
    const fieldKey = named[1].toLowerCase();
    const display = named[2].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'named_field', fieldKey } : null;
  }
  return null;
}

function extractSubSectionHeaderInfo(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.length > 28) return null;
  if (/^<\/?[A-Za-z가-힣_]/.test(trimmed)) return null;
  if (/[:：=]/.test(trimmed)) return null;
  if (/[.!?。！？,]$/.test(trimmed)) return null;
  if (trimmed.split(/\s+/).length > 3) return null;
  if (extractOwnerHeaderInfo(trimmed)) return null;
  const key = normalizeFieldLabel(trimmed);
  if (!key || /^\d+$/.test(key)) return null;
  return { key, display: trimmed };
}

function extractOwnerHeaderLabel(line) {
  return extractOwnerHeaderInfo(line)?.key || null;
}

function parseAllXmlBlocks(text, lineStarts, lines) {
  /** @type {XmlBlock[]} */
  const blocks = [];
  const tagRe = /<(\/?)([A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*)(\s[^<>]*)?(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(text)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2];
    const attrChunk = match[3] || '';
    const isSelfClose = match[4] === '/';
    if (isSelfClose) continue;
    if (!isClose) {
      const attrInfo = extractXmlAttrInfo(attrChunk);
      stack.push({
        name,
        attrId: attrInfo?.attrId || null,
        attrDisplay: attrInfo?.attrDisplay || null,
        openStart: match.index,
        openEnd: match.index + match[0].length,
        parentOpenStart: stack.length > 0 ? stack[stack.length - 1].openStart : -1,
      });
    } else {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          const open = stack.splice(s, 1)[0];
          const closeEnd = match.index + match[0].length;
          blocks.push({
            tag: open.name,
            attrId: open.attrId,
            attrDisplay: open.attrDisplay,
            start: open.openStart,
            end: closeEnd,
            startLine: offsetToLineIndex(lineStarts, open.openStart),
            endLine: offsetToLineIndex(lineStarts, Math.max(open.openStart, closeEnd - 1)),
            parentOpenStart: open.parentOpenStart,
          });
          break;
        }
      }
    }
  }
  // Sort by opening offset so sibling ordinals are deterministic
  blocks.sort((a, b) => a.start - b.start || b.end - a.end);

  const byOpenStart = new Map();
  const byParentAndTag = new Map();
  const tagTotalCounts = new Map();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    byOpenStart.set(b.start, b);
    const tl = b.tag.toLowerCase();
    tagTotalCounts.set(tl, (tagTotalCounts.get(tl) || 0) + 1);
    const gk = `${b.parentOpenStart}:${tl}`;
    const grp = byParentAndTag.get(gk) || [];
    grp.push(b);
    byParentAndTag.set(gk, grp);
  }

  // Assign stable local instance IDs & human-readable display labels for repeated/attributed tags
  for (const grp of byParentAndTag.values()) {
    const isMulti = grp.length > 1;
    const ownerCandidates = isMulti
      ? grp.map((b) => {
          if (b.attrId) return null;
          let checked = 0;
          for (let li = b.startLine + 1; li <= b.endLine && checked < 3; li++) {
            const t = String(lines[li] || '').trim();
            if (!t || /^<\//.test(t)) continue;
            checked += 1;
            const ow = extractOwnerHeaderInfo(t);
            if (ow) return ow;
          }
          return null;
        })
      : [];
    const ownerCounts = new Map();
    for (const ow of ownerCandidates) {
      if (ow) ownerCounts.set(ow.key, (ownerCounts.get(ow.key) || 0) + 1);
    }
    const localSeen = new Map();
    for (let i = 0; i < grp.length; i++) {
      const b = grp[i];
      let localId;
      let localDisplay;
      if (b.attrId) {
        localId = `${b.tag}[${encodeFieldToken(b.attrId)}]`;
        localDisplay = `<${b.tag} ${b.attrDisplay}>`;
      } else if (isMulti) {
        const ow = ownerCandidates[i];
        if (ow && ownerCounts.get(ow.key) === 1) {
          localId = `${b.tag}[owner=${encodeFieldToken(ow.key)}]`;
          localDisplay = `<${b.tag} (${ow.display})>`;
        } else {
          localId = `${b.tag}#${i}`;
          localDisplay = `<${b.tag} #${i + 1}>`;
        }
      } else {
        localId = b.tag;
        localDisplay = `<${b.tag}>`;
      }
      const seenCount = localSeen.get(localId) || 0;
      localSeen.set(localId, seenCount + 1);
      b.localInstanceId = seenCount > 0 ? `${localId}#${seenCount}` : localId;
      b.localDisplay = seenCount > 0 ? `${localDisplay} #${seenCount + 1}` : localDisplay;
      b.isDistinctInstance = Boolean(b.attrId || isMulti);
    }
  }

  // Build full structural XML ancestor path (`Party/Hero/Stats` vs `Party/Companion/Stats`,
  // `Party/Member[id=alice]` vs `Party/Member[id=bob]`) AND track ancestor instance IDs
  // so nested containers never collide and L0/L1/L2/L3 bidirectional invalidation stays exact.
  for (const b of blocks) {
    const rawAncestors = [];
    let cur = b;
    let depth = 0;
    while (cur && depth < 64) {
      rawAncestors.unshift(cur);
      cur = cur.parentOpenStart >= 0 ? byOpenStart.get(cur.parentOpenStart) : null;
      depth += 1;
    }
    const pathIds = [];
    const ancestorInstanceIds = [];
    for (let i = 0; i < rawAncestors.length; i++) {
      pathIds.push(rawAncestors[i].localInstanceId);
      ancestorInstanceIds.unshift(pathIds.join('/'));
    }
    b.instanceId = ancestorInstanceIds[0];
    b.ancestorInstanceIds = ancestorInstanceIds;
    b._rawAncestors = rawAncestors;
    b.displayPath = b.localDisplay;
  }

  // Compute minimal distinguishing displayPath across ALL blocks so shared intermediate containers
  // (e.g. `Party/Hero/Sheet/Stats` vs `Party/Companion/Sheet/Stats`) ALWAYS remain distinguishable
  // in final Delta `origin` and headings at any nesting depth!
  const maxDepth = blocks.reduce((m, b) => Math.max(m, b._rawAncestors.length), 1);
  for (let suffixLen = 1; suffixLen <= maxDepth; suffixLen++) {
    const pathCounts = new Map();
    for (const b of blocks) {
      pathCounts.set(b.displayPath, (pathCounts.get(b.displayPath) || 0) + 1);
    }
    let expandedAny = false;
    for (const b of blocks) {
      if ((pathCounts.get(b.displayPath) || 0) > 1 && b._rawAncestors.length > suffixLen) {
        b.displayPath = b._rawAncestors
          .slice(-(suffixLen + 1))
          .map((anc) => anc.localDisplay)
          .join(' > ');
        expandedAny = true;
      }
    }
    if (!expandedAny) break;
  }
  // If any block still has distinct ancestors (e.g. `<Member id="Alice"><Stats>` vs a single `<Stats>`),
  // ensure distinct ancestor identity is preserved in displayPath too.
  for (const b of blocks) {
    if (b._rawAncestors.length > 1) {
      const hasDistinctAnc = b._rawAncestors.slice(0, -1).some((anc) => anc.isDistinctInstance);
      if (hasDistinctAnc && !b.displayPath.includes(' > ')) {
        const distinctAnc = b._rawAncestors.slice(0, -1).filter((anc) => anc.isDistinctInstance).at(-1);
        if (distinctAnc) {
          b.displayPath = `${distinctAnc.localDisplay} > ${b.displayPath}`;
        }
      }
    }
    delete b._rawAncestors;
  }

  return blocks;
}

function parseAllMarkdownSections(text, lineStarts, lines) {
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      headings.push({ lineIdx: i, level: m[1].length, title: m[2].trim(), start: lineStarts[i] });
    }
  }
  if (headings.length === 0) return [];

  const titleCounts = new Map();
  for (const h of headings) {
    const k = h.title.toLowerCase();
    titleCounts.set(k, (titleCounts.get(k) || 0) + 1);
  }
  const titleSeen = new Map();
  const sections = [];
  for (let h = 0; h < headings.length; h++) {
    const cur = headings[h];
    let secEnd = text.length;
    let endLine = lines.length - 1;
    for (let next = h + 1; next < headings.length; next++) {
      if (headings[next].level <= cur.level) {
        secEnd = headings[next].start;
        endLine = Math.max(cur.lineIdx, headings[next].lineIdx - 1);
        while (secEnd > cur.start && (text[secEnd - 1] === '\n' || text[secEnd - 1] === '\r')) {
          secEnd -= 1;
        }
        break;
      }
    }
    const normTitle = cur.title.toLowerCase();
    const ord = titleSeen.get(normTitle) || 0;
    titleSeen.set(normTitle, ord + 1);
    const instanceId =
      (titleCounts.get(normTitle) || 0) > 1 ? `${cur.title}#${ord}` : cur.title;
    sections.push({
      heading: cur.title,
      level: cur.level,
      start: cur.start,
      end: secEnd,
      startLine: cur.lineIdx,
      endLine,
      instanceId,
    });
  }
  return sections;
}
function createTextStructureIndex(text) {
  const str = String(text || '');
  const lines = str.split('\n');
  const lineStarts = buildLineStarts(str);
  const xmlBlocks = parseAllXmlBlocks(str, lineStarts, lines);
  const mdSections = parseAllMarkdownSections(str, lineStarts, lines);
  const lineFieldCache = new Map(); // enclosingTagLower -> Array(lines.length)
  const containerStatsCache = new Map();

  const getLineFieldArray = (enclosingTag = '') => {
    const key = String(enclosingTag || '').toLowerCase();
    let arr = lineFieldCache.get(key);
    if (!arr) {
      arr = new Array(lines.length);
      lineFieldCache.set(key, arr);
    }
    return arr;
  };

  const getLineFieldId = (lineIdx, enclosingTag = '') => {
    if (lineIdx < 0 || lineIdx >= lines.length) return null;
    const arr = getLineFieldArray(enclosingTag);
    if (arr[lineIdx] === undefined) {
      arr[lineIdx] = extractSingleLineFieldId(lines[lineIdx], enclosingTag);
    }
    return arr[lineIdx];
  };

  const getContainerStats = (startLine, endLine, enclosingTag = '') => {
    const sLine = Math.max(0, startLine);
    const eLine = Math.min(lines.length - 1, endLine);
    const cKey = `${sLine}:${eLine}:${String(enclosingTag || '').toLowerCase()}`;
    const cached = containerStatsCache.get(cKey);
    if (cached) return cached;
    if (eLine - sLine + 1 > MAX_INDEXED_LINES) {
      const unknown = { status: 'unknown' };
      containerStatsCache.set(cKey, unknown);
      return unknown;
    }
    const fieldCounts = new Map();
    const fieldLines = new Map();
    const lineOwner = new Map();
    const lineOwnerKind = new Map();
    const lineSubParaOrdinal = new Map();
    const lineSubSection = new Map();
    const ownerDisplayByKey = new Map();
    const ownerHeaderCounts = new Map();
    const ownerHeaderFirstLine = new Map();
    const ownerSubLabelCounts = new Map();
    const ownerFieldCounts = new Map();
    const paraHasField = new Map(); // `${owner}\0${paraOrd}` -> boolean
    const paraSubCandidate = new Map(); // `${owner}\0${paraOrd}` -> { key, display, lineIdx }
    const subSectionHeaderLines = new Set();
    let currentOwner = null;
    let currentOwnerKind = null;
    let currentOwnerFieldKey = null;
    let currentOwnerParaOrd = 0;
    let sawBlankSinceHeader = false;
    for (let li = sLine; li <= eLine; li++) {
      const raw = lines[li];
      const trimmed = raw.trim();
      if (!trimmed) {
        sawBlankSinceHeader = true;
        continue;
      }
      // Skip pure opening/closing container XML tags (`<Party>`, `</Party>`, `<Member id="Alice">`)
      // so a closing tag after a blank line never gets counted as a phantom owner sub-paragraph (H1-R29).
      if (/^<\/?[A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*(?:\s[^<>]*)?\/?>$/.test(trimmed)) {
        continue;
      }
      const ownerHdr = extractOwnerHeaderInfo(trimmed);
      let switchedOwner = false;
      if (ownerHdr) {
        // Section headers ([Alice], ### Alice, **Alice**) always establish a new owner.
        // Explicit entity-name lines (`Name: Alice`, `Name: Bob`) start a new owner at the start
        // of a container, after a blank line, OR when the SAME record-opening field keyword repeats
        // consecutively without a blank line (H1-R21), while NEVER letting a different attribute
        // hijack an existing `Name:`/`이름:` record mid-paragraph (H1-R27).
        const sameNamedRecordKey =
          currentOwnerKind === 'named_field' &&
          ownerHdr.kind === 'named_field' &&
          ownerHdr.fieldKey &&
          ownerHdr.fieldKey === currentOwnerFieldKey;
        if (
          ownerHdr.kind === 'section' ||
          !currentOwner ||
          sawBlankSinceHeader ||
          sameNamedRecordKey
        ) {
          currentOwner = ownerHdr.key;
          currentOwnerKind = ownerHdr.kind;
          currentOwnerFieldKey = ownerHdr.fieldKey || null;
          currentOwnerParaOrd = 0;
          sawBlankSinceHeader = false;
          switchedOwner = true;
          if (!ownerDisplayByKey.has(ownerHdr.key)) {
            ownerDisplayByKey.set(ownerHdr.key, ownerHdr.display);
          }
          if (!ownerHeaderFirstLine.has(ownerHdr.key)) {
            ownerHeaderFirstLine.set(ownerHdr.key, li);
          }
          ownerHeaderCounts.set(ownerHdr.key, (ownerHeaderCounts.get(ownerHdr.key) || 0) + 1);
        }
      }
      const fId = getLineFieldId(li, enclosingTag);
      if (currentOwner && !switchedOwner && sawBlankSinceHeader) {
        currentOwnerParaOrd += 1;
        sawBlankSinceHeader = false;
        const subHdr = !fId ? extractSubSectionHeaderInfo(trimmed) : null;
        if (subHdr) {
          paraSubCandidate.set(`${currentOwner}\0${currentOwnerParaOrd}`, { ...subHdr, lineIdx: li });
        }
      }
      if (currentOwner) {
        lineOwner.set(li, currentOwner);
        lineOwnerKind.set(li, currentOwnerKind);
        lineSubParaOrdinal.set(li, currentOwnerParaOrd);
      }
      if (fId) {
        fieldCounts.set(fId, (fieldCounts.get(fId) || 0) + 1);
        const list = fieldLines.get(fId);
        if (list) list.push(li);
        else fieldLines.set(fId, [li]);
        if (currentOwner) {
          const ok = `${currentOwner}\0${fId}`;
          ownerFieldCounts.set(ok, (ownerFieldCounts.get(ok) || 0) + 1);
          paraHasField.set(`${currentOwner}\0${currentOwnerParaOrd}`, true);
        }
      }
    }
    // Only promote a sub-paragraph first line to a named sub-section (`sub:inventory`, `sub:bank`,
    // `sub:pet`) when that sub-paragraph actually contains structured `Key: Value` fields, AND
    // record exact confirmed header line indices for coverage completeness checks (H1-R24).
    const validParaSubSection = new Map();
    for (const [pk, subHdr] of paraSubCandidate.entries()) {
      if (!paraHasField.get(pk)) continue;
      validParaSubSection.set(pk, subHdr);
      subSectionHeaderLines.add(subHdr.lineIdx);
      const ow = pk.slice(0, pk.indexOf('\0'));
      const sk = `${ow}\0${subHdr.key}`;
      ownerSubLabelCounts.set(sk, (ownerSubLabelCounts.get(sk) || 0) + 1);
    }
    for (const [li, ow] of lineOwner.entries()) {
      const ord = lineSubParaOrdinal.get(li) || 0;
      if (ord > 0) {
        const subHdr = validParaSubSection.get(`${ow}\0${ord}`);
        if (subHdr) lineSubSection.set(li, subHdr);
      }
    }
    const getLineSubScope = (li) => {
      const ow = lineOwner.get(li);
      if (!ow) return null;
      const ord = lineSubParaOrdinal.get(li) || 0;
      if (ord === 0) return 'main';
      const sub = lineSubSection.get(li);
      if (sub && (ownerSubLabelCounts.get(`${ow}\0${sub.key}`) || 0) === 1) {
        return `sub:${encodeFieldToken(sub.key)}`;
      }
      return `sub#${ord}`;
    };
    const ownerActiveSubScopes = new Map();
    for (const [li, ow] of lineOwner.entries()) {
      const ss = getLineSubScope(li);
      if (ss && ss !== 'main') {
        let s = ownerActiveSubScopes.get(ow);
        if (!s) {
          s = new Set();
          ownerActiveSubScopes.set(ow, s);
        }
        s.add(ss);
      }
    }
    const ownerSubScopeFieldCounts = new Map();
    const ownerSubScopeFieldLines = new Map();
    for (const [fId, linesForField] of fieldLines.entries()) {
      for (const li of linesForField) {
        const ow = lineOwner.get(li);
        if (!ow) continue;
        const subScope = getLineSubScope(li);
        const key = `${ow}\0${subScope}\0${fId}`;
        ownerSubScopeFieldCounts.set(key, (ownerSubScopeFieldCounts.get(key) || 0) + 1);
        const arr = ownerSubScopeFieldLines.get(key);
        if (arr) arr.push(li);
        else ownerSubScopeFieldLines.set(key, [li]);
      }
    }
    const stats = {
      status: 'indexed',
      fieldCounts,
      fieldLines,
      lineOwner,
      lineOwnerKind,
      lineSubParaOrdinal,
      lineSubSection,
      subSectionHeaderLines,
      getLineSubScope,
      ownerDisplayByKey,
      ownerHeaderCounts,
      ownerHeaderFirstLine,
      ownerSubLabelCounts,
      ownerActiveSubScopes,
      ownerFieldCounts,
      ownerSubScopeFieldCounts,
      ownerSubScopeFieldLines,
    };
    containerStatsCache.set(cKey, stats);
    return stats;
  };

  return {
    text: str,
    lines,
    lineStarts,
    xmlBlocks,
    mdSections,
    offsetToLine: (offset) => offsetToLineIndex(lineStarts, offset),
    getLineFieldId,
    getContainerStats,
  };
}

/**
 * Find enclosing balanced XML/HTML tags around a character span [start, end].
 */
function findEnclosingXmlBlocks(text, start, end, structureIndex = null) {
  const idx = structureIndex || createTextStructureIndex(text);
  const blocks = [];
  for (const b of idx.xmlBlocks) {
    if (b.start <= start && b.end >= end) {
      blocks.push(b);
    }
  }
  blocks.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return blocks;
}

/**
 * Find enclosing Markdown heading sections around [start, end].
 */
function findEnclosingMarkdownSections(text, start, end, structureIndex = null) {
  const idx = structureIndex || createTextStructureIndex(text);
  const sections = [];
  for (const s of idx.mdSections) {
    if (s.start > start) break;
    if (s.start <= start && s.end >= end) {
      sections.push(s);
    }
  }
  sections.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return sections;
}

/**
 * Expand [start, end] to full line boundaries and enclosing double-newline paragraph boundaries.
 */
function expandLineBounds(text, start, end) {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  while (s > 0 && text[s - 1] !== '\n') s -= 1;
  while (e < text.length && text[e] !== '\n') e += 1;
  return { start: s, end: e };
}

function expandParagraphBounds(text, start, end) {
  const lineBounds = expandLineBounds(text, start, end);
  let s = lineBounds.start;
  let e = lineBounds.end;

  // Walk backward until blank line
  while (s > 0) {
    const prevNl = text.lastIndexOf('\n', s - 2);
    const prevLineStart = prevNl < 0 ? 0 : prevNl + 1;
    const prevLine = text.slice(prevLineStart, s - 1);
    if (!prevLine.trim()) break;
    s = prevLineStart;
  }

  // Walk forward until blank line
  while (e < text.length) {
    if (text[e] !== '\n') break;
    const nextNl = text.indexOf('\n', e + 1);
    const nextLineEnd = nextNl < 0 ? text.length : nextNl;
    const nextLine = text.slice(e + 1, nextLineEnd);
    if (!nextLine.trim()) break;
    e = nextLineEnd;
  }

  return { start: s, end: e };
}

function normalizeFieldLabel(raw, { allowPureNumber = false } = {}) {
  if (!raw) return null;
  const rawTrimmed = String(raw).trim();
  if (!rawTrimmed) return null;
  // Reject URLs, schemes, and ISO date/timestamps before stripping punctuation
  if (/:\/\//.test(rawTrimmed) || /^https?:/i.test(rawTrimmed)) return null;
  if (/^\d{4}-\d{2}-\d{2}(?:[tT\s]\d{1,2}(?::\d{2}(?::\d{2})?)?)?Z?$/i.test(rawTrimmed)) return null;
  const s = rawTrimmed
    .replace(/[*_`~"'[\](){}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 40) return null;
  if (!allowPureNumber && /^[\d\s.,/\\\-+!?#@$%^&*=<>|:;~]+$/.test(s)) return null;
  if (/^[\s.,/\\\-+!?#@$%^&*=<>|:;~]+$/.test(s)) return null;
  if (s.split(' ').length > 4) return null;
  return s.toLowerCase();
}

function extractSingleLineFieldId(line, enclosingTag = '') {
  let trimmed = String(line || '').trim();
  if (!trimmed) return null;

  // Markdown table row: | Key | Value | (timestamps, alignment rows :---, and URLs are rejected)
  const tableMatch = trimmed.match(/^\|\s*([^|\r\n]{1,48}?)\s*\|/);
  if (tableMatch) {
    const cell = normalizeFieldLabel(tableMatch[1]);
    if (cell) return cell;
    return null;
  }

  // Inline XML subtag on the line: <hp>80/100</hp> or <stat name="HP">80</stat>
  const xmlMatch = trimmed.match(/^<([A-Za-z_][\w.:-]{0,47})(\s+[^>]*)?>/);
  if (xmlMatch) {
    const tagLower = xmlMatch[1].toLowerCase();
    const encLower = String(enclosingTag || '').toLowerCase();
    if (!encLower || tagLower !== encLower) {
      const nameAttr = trimmed.match(
        /^<[A-Za-z_][\w.:-]{0,47}[^>]*\b(?:name|key|id)\s*=\s*["']([^"']{1,48})["']/i
      );
      const tagLabel = normalizeFieldLabel(nameAttr ? `${xmlMatch[1]}.${nameAttr[1]}` : xmlMatch[1]);
      if (tagLabel) return tagLabel;
    } else {
      trimmed = trimmed.slice(xmlMatch[0].length).trim();
    }
  }

  // Strip leading blockquote / bullet / numbering markers
  const stripped = trimmed
    .replace(/^(?:>\s*)+/, '')
    .replace(/^(?:[-*•+▪▫◆◇▶▷]|\d+[.)])\s+/, '')
    .trim();

  // Reject standalone URLs or ISO timestamps before key-value split
  if (/^https?:\/\//i.test(stripped)) return null;
  if (/^\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}/.test(stripped)) return null;

  // Key-value delimiter: ":", "：", "=" (avoid URLs like https://)
  const kvMatch = stripped.match(/^([^:=\r\n|]{1,48}?)\s*(?::|：|=)(?!\/\/)/);
  if (kvMatch) {
    const label = normalizeFieldLabel(kvMatch[1]);
    if (label) return label;
  }

  return null;
}
function extractStableFieldIds(text, options = {}) {
  const enclosingTag = options?.enclosingTag || '';
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 4) return null;
  const ids = [];
  for (const line of lines) {
    const id = extractSingleLineFieldId(line, enclosingTag);
    if (!id) return null;
    ids.push(id);
  }
  return ids;
}
function extractStableFieldId(text, options = {}) {
  const ids = extractStableFieldIds(text, options);
  if (!ids) return null;
  if (ids.length === 1) return encodeFieldToken(ids[0]);
  return `multi:${ids.map(encodeFieldToken).join(',')}`;
}

/**
 * Single canonical per-field identifier generator shared by L0 single fields, L0 compound edits,
 * L1 paragraphs, and L2/L3 coverage keys so a logical field ALWAYS produces the exact same suffix
 * regardless of which sibling fields changed or which boundary level was chosen.
 */
function describeFieldAtLine(lineIdx, fieldId, containerStats, scopeStartLine = 0) {
  const encFid = encodeFieldToken(fieldId);
  if (!containerStats || containerStats.status !== 'indexed') {
    const rel = Math.max(0, lineIdx - scopeStartLine);
    return {
      fieldId,
      canonicalSuffix: `field:${encFid}:rel${rel}`,
      uniqueness: 'unknown',
      ownerLabel: null,
      ownerDisplayLabel: null,
      ambiguous: true,
    };
  }
  const ow = containerStats.lineOwner.get(lineIdx) || null;
  const owKind = ow ? containerStats.lineOwnerKind.get(lineIdx) || null : null;
  const owDisplay = ow ? containerStats.ownerDisplayByKey.get(ow) || ow : null;
  const subScope = ow ? containerStats.getLineSubScope(lineIdx) : null;
  const subSection = ow ? containerStats.lineSubSection.get(lineIdx) || null : null;
  const count = containerStats.fieldCounts.get(fieldId) || 0;
  // Always scope fields by their structural owner (`[Alice]`, `### Alice`, `**Alice**`, or
  // `Name: Alice`) regardless of whether the enclosing XML container carries an attribute
  // (e.g. `<Party id="red">` is a group container holding multiple `Name:` records, H1-R26).
  if (ow && subScope) {
    const encOwner = encodeFieldToken(ow);
    const scopePrefix = subScope === 'main' ? `owner:${encOwner}` : `owner:${encOwner}:${subScope}`;
    const subKey = `${ow}\0${subScope}\0${fieldId}`;
    const subCount = containerStats.ownerSubScopeFieldCounts.get(subKey) || 0;
    if (subCount === 1) {
      return {
        fieldId,
        canonicalSuffix: `${scopePrefix}:field:${encFid}`,
        uniqueness: count > 1 ? 'duplicate' : 'unique',
        ownerLabel: ow,
        ownerDisplayLabel: owDisplay,
        subParaScope: subScope,
        subSectionDisplayLabel: subSection?.display || null,
        ambiguous: false,
      };
    }
    const subLines = containerStats.ownerSubScopeFieldLines.get(subKey) || [];
    const subOrd = subLines.indexOf(lineIdx);
    const occTag = subOrd >= 0 ? `occ${subOrd}` : `rel${Math.max(0, lineIdx - scopeStartLine)}`;
    return {
      fieldId,
      canonicalSuffix: `${scopePrefix}:field:${encFid}:${occTag}`,
      uniqueness: 'duplicate',
      ownerLabel: ow,
      ownerDisplayLabel: owDisplay,
      subParaScope: subScope,
      subSectionDisplayLabel: subSection?.display || null,
      ambiguous: false,
    };
  }
  if (count <= 1) {
    return {
      fieldId,
      canonicalSuffix: `field:${encFid}`,
      uniqueness: 'unique',
      ownerLabel: ow,
      ownerDisplayLabel: owDisplay,
      subParaScope: subScope,
      subSectionDisplayLabel: subSection?.display || null,
      ambiguous: false,
    };
  }
  const occList = containerStats.fieldLines.get(fieldId) || [];
  const ordIdx = occList.indexOf(lineIdx);
  const occTag = ordIdx >= 0 ? `occ${ordIdx}` : `rel${Math.max(0, lineIdx - scopeStartLine)}`;
  return {
    fieldId,
    canonicalSuffix: `field:${encFid}:${occTag}`,
    uniqueness: 'duplicate',
    ownerLabel: ow,
    ownerDisplayLabel: owDisplay,
    subParaScope: subScope,
    subSectionDisplayLabel: subSection?.display || null,
    ambiguous: false,
  };
}

/**
 * Build deduplicated L0..L4 deterministic candidate boundaries for a changed span in `text`.
 */
function buildCandidateBoundaries(text, spanStart, spanEnd, options = {}) {
  const fullLen = text.length;
  if (fullLen === 0) return [];

  const forFrozenTailSlot = Boolean(options?.forFrozenTailSlot);
  const structureIndex = options?.structureIndex || createTextStructureIndex(text);
  const lineB = expandLineBounds(text, spanStart, spanEnd);
  const paraB = expandParagraphBounds(text, spanStart, spanEnd);
  const xmlBlocks = findEnclosingXmlBlocks(text, lineB.start, lineB.end, structureIndex);
  const mdSections = findEnclosingMarkdownSections(text, lineB.start, lineB.end, structureIndex);

  // Merge structural containers (XML tags & Markdown sections) ordered smallest -> largest
  const structural = [
    ...xmlBlocks.map((b) => ({
      start: b.start,
      end: b.end,
      startLine: b.startLine,
      endLine: b.endLine,
      label: `<${b.tag}>`,
      enclosingTag: b.tag,
      enclosingHeading: null,
      instanceId: b.instanceId || b.tag,
      ancestorInstanceIds: b.ancestorInstanceIds || [b.instanceId || b.tag],
      displayPath: b.displayPath || `<${b.tag}>`,
      isDistinctInstance: Boolean(b.isDistinctInstance),
    })),
    ...mdSections.map((s) => ({
      start: s.start,
      end: s.end,
      startLine: s.startLine,
      endLine: s.endLine,
      label: `## ${s.heading}`,
      enclosingTag: null,
      enclosingHeading: s.heading,
      instanceId: s.instanceId || s.heading,
      ancestorInstanceIds: [s.instanceId || s.heading],
      displayPath: s.heading,
    })),
  ].sort((a, b) => (a.end - a.start) - (b.end - b.start));

  const deltaLen = Math.max(1, lineB.end - lineB.start);
  const maxOuterContainerChars = forFrozenTailSlot
    ? Math.min(3200, Math.max(1200, deltaLen * 4))
    : Math.max(4000, deltaLen * 12);
  const maxFullMessageCandidateChars = 2400;

  const rawCandidates = [
    {
      level: 'L0_line',
      start: lineB.start,
      end: lineB.end,
      description: 'Changed line(s) only',
    },
  ];

  // For large frozen tail slots (e.g. 6k-7.5k tok memory archives without blank-line breaks),
  // skip a runaway L1_paragraph that wraps thousands of unchanged chars around a tiny line edit.
  const paraLen = paraB.end - paraB.start;
  if (!forFrozenTailSlot || paraLen <= 3200 || paraLen <= deltaLen * 3) {
    rawCandidates.push({
      level: 'L1_paragraph',
      start: paraB.start,
      end: paraB.end,
      description: 'Enclosing paragraph / list block separated by blank lines',
    });
  }

  // Only include structural containers (L2_section / L3_parent) when they aren't giant
  // whole-document wrappers (e.g. a 39KB <World> tag around a 1-line edit).
  const compactStructural = structural.filter(
    (s) => s.end - s.start <= maxOuterContainerChars
  );

  if (compactStructural.length >= 1) {
    rawCandidates.push({
      level: 'L2_section',
      start: compactStructural[0].start,
      end: compactStructural[0].end,
      description: `Enclosing structural section (${compactStructural[0].label})`,
      enclosingTag: compactStructural[0].enclosingTag,
      enclosingHeading: compactStructural[0].enclosingHeading,
      containerInstanceId: compactStructural[0].instanceId,
      ancestorContainerIds: compactStructural[0].ancestorInstanceIds,
      containerDisplayPath: compactStructural[0].displayPath,
    });
  }

  if (compactStructural.length >= 2) {
    rawCandidates.push({
      level: 'L3_parent',
      start: compactStructural[1].start,
      end: compactStructural[1].end,
      description: `Outer parent container (${compactStructural[1].label})`,
      enclosingTag: compactStructural[1].enclosingTag,
      enclosingHeading: compactStructural[1].enclosingHeading,
      containerInstanceId: compactStructural[1].instanceId,
      ancestorContainerIds: compactStructural[1].ancestorInstanceIds,
      containerDisplayPath: compactStructural[1].displayPath,
    });
  }

  // Only offer L4_message (entire message copy) for compact messages (<= 2400 chars),
  // or non-frozen-tail prefix messages when >= 35% of the message changed.
  // Large frozen tail slots (> 2400 chars) MUST NEVER re-emit the entire message as L4_message!
  const allowFullMessage = forFrozenTailSlot
    ? fullLen <= maxFullMessageCandidateChars
    : fullLen <= maxFullMessageCandidateChars || deltaLen >= fullLen * 0.35;
  if (allowFullMessage) {
    rawCandidates.push({
      level: 'L4_message',
      start: 0,
      end: fullLen,
      description: 'Entire message content',
    });
  }

  // Prefer structural candidates (L2_section, L3_parent) over generic L1_paragraph/L0_line
  // whenever two levels produce the exact same trimmed span.
  const priorityRank = {
    L2_section: 5,
    L3_parent: 4,
    L0_line: 3,
    L1_paragraph: 2,
    L4_message: 1,
  };

  const bySpan = new Map();
  const innerContainer = compactStructural[0] || structural[0] || null;
  const scopeStartLine = innerContainer ? innerContainer.startLine : 0;
  const scopeEndLine = innerContainer ? innerContainer.endLine : structureIndex.lines.length - 1;
  const scopeEncTag = innerContainer?.enclosingTag || '';
  const containerStats = structureIndex.getContainerStats(scopeStartLine, scopeEndLine, scopeEncTag);
  const innerAncestors = innerContainer?.ancestorInstanceIds || (innerContainer ? [innerContainer.instanceId] : null);

  for (const c of rawCandidates) {
    const sliced = text.slice(c.start, c.end).trim();
    if (!sliced) continue;
    const spanKey = `${c.start}:${c.end}`;
    const isSubContainer = c.level === 'L0_line' || c.level === 'L1_paragraph';
    const lineStart = structureIndex.offsetToLine(c.start);
    const lineEnd = structureIndex.offsetToLine(Math.max(c.start, c.end - 1));
    const relLineInContainer =
      isSubContainer &&
      innerContainer &&
      innerContainer.start <= c.start &&
      c.end <= innerContainer.end
        ? lineStart - innerContainer.startLine
        : null;

    let fieldIds = null;
    let fieldCanonicalSuffixes = null;
    let fieldUniqueness = null;
    let ownerLabel = null;
    let ownerDisplayLabel = null;
    let ownerFieldUnique = false;
    let ownerUniqueInContainer = false;
    let ownerHeaderInSpan = false;
    let ownerSubParaOrdinal = null;
    let subParaScope = null;
    let subSectionDisplayLabel = null;
    let fieldOccurrenceOrdinal = null;
    let coveredFieldIds = null;
    let coveredFieldSpecs = null;
    let coverageComplete = false;

    if (isSubContainer) {
      // Extract structural owner + precomputed sub-paragraph scope in O(1) per line so owner-headed
      // L1 paragraphs (`[Alice]`) and independent sub-paragraphs (`Inventory`, `Bank`, `Pet`, prose)
      // stay completely isolated without any O(N^2) rescanning (H1-R9, H1-R16, H1-R17).
      if (containerStats.status === 'indexed') {
        const spanOwners = new Set();
        const spanSubScopes = new Set();
        for (let li = lineStart; li <= lineEnd; li++) {
          const trimmed = String(structureIndex.lines[li] || '').trim();
          if (!trimmed) continue;
          const ow = containerStats.lineOwner.get(li);
          if (ow) {
            spanOwners.add(ow);
            const ss = containerStats.getLineSubScope(li);
            if (ss) spanSubScopes.add(ss);
          }
        }
        if (spanOwners.size === 1) {
          const soleOwner = [...spanOwners][0];
          ownerLabel = soleOwner;
          ownerDisplayLabel = containerStats.ownerDisplayByKey.get(soleOwner) || soleOwner;
          ownerUniqueInContainer = (containerStats.ownerHeaderCounts.get(soleOwner) || 0) === 1;
          for (let li = lineStart; li <= lineEnd; li++) {
            const hdr = extractOwnerHeaderInfo(structureIndex.lines[li]);
            if (hdr && hdr.key === soleOwner) {
              ownerHeaderInSpan = true;
              break;
            }
          }
          if (spanSubScopes.size === 1) {
            subParaScope = [...spanSubScopes][0];
            const firstOrd = containerStats.lineSubParaOrdinal.get(lineStart);
            if (!ownerHeaderInSpan && Number.isInteger(firstOrd) && firstOrd >= 1) {
              ownerSubParaOrdinal = firstOrd;
            }
            const subObj = containerStats.lineSubSection.get(lineStart);
            if (subObj?.display) subSectionDisplayLabel = subObj.display;
          }
        }
      }

      fieldIds = extractStableFieldIds(sliced, { enclosingTag: scopeEncTag });
      if (fieldIds && fieldIds.length > 0) {
        // Match each non-empty line in [lineStart..lineEnd] to its exact canonical field descriptor
        const specs = [];
        for (let li = lineStart; li <= lineEnd; li++) {
          const tLine = String(structureIndex.lines[li] || '').trim();
          if (!tLine) continue;
          const fid = structureIndex.getLineFieldId(li, scopeEncTag);
          if (fid) {
            specs.push({
              lineIdx: li,
              ...describeFieldAtLine(li, fid, containerStats, scopeStartLine),
            });
          }
        }
        if (specs.length === fieldIds.length) {
          fieldCanonicalSuffixes = specs.map((s) => s.canonicalSuffix);
          if (containerStats.status !== 'indexed') {
            fieldUniqueness = 'unknown';
          } else {
            const anyDup = specs.some((s) => s.uniqueness === 'duplicate');
            fieldUniqueness = anyDup ? 'duplicate' : 'unique';
            if (anyDup) {
              const firstDup = specs.find((s) => s.uniqueness === 'duplicate') || specs[0];
              if (firstDup.ownerLabel) {
                ownerLabel = firstDup.ownerLabel;
                ownerDisplayLabel = firstDup.ownerDisplayLabel || firstDup.ownerLabel;
                ownerFieldUnique = specs
                  .filter((s) => s.uniqueness === 'duplicate')
                  .every((s) => (containerStats.ownerFieldCounts.get(`${s.ownerLabel}\0${s.fieldId}`) || 0) === 1);
              }
              const occList = containerStats.fieldLines.get(firstDup.fieldId) || [];
              const ordIdx = occList.indexOf(firstDup.lineIdx);
              if (ordIdx >= 0) fieldOccurrenceOrdinal = ordIdx;
            }
          }
        } else {
          fieldUniqueness = containerStats.status !== 'indexed' ? 'unknown' : 'unique';
        }
      }
    }

    // Collect exact canonical per-field coverage specs for this candidate (using the SAME
    // describeFieldAtLine function used by standalone L0 fields!) AND record `coverageComplete`:
    // multi-line / enclosing candidates with >64 fields, >200 lines, OR unlabeled prose lines
    // mark `coverageComplete = false` so L0 <-> L1 transitions conservatively invalidate (H1-R13, H1-R18).
    if (containerStats.status === 'indexed' && lineEnd - lineStart <= 200) {
      const covIds = new Set();
      const covSpecs = new Set();
      let capped = false;
      let hasUnlabeledContentLine = false;
      for (let li = lineStart; li <= lineEnd; li++) {
        const trimmed = String(structureIndex.lines[li] || '').trim();
        if (!trimmed) continue;
        const fid = structureIndex.getLineFieldId(li, scopeEncTag);
        if (fid) {
          const spec = describeFieldAtLine(
            li,
            fid,
            containerStats,
            scopeStartLine
          ).canonicalSuffix;
          if (!covSpecs.has(spec) && covSpecs.size >= 64) {
            capped = true;
            break;
          }
          covIds.add(fid);
          covSpecs.add(spec);
        } else if (
          !extractOwnerHeaderInfo(trimmed) &&
          !containerStats.subSectionHeaderLines?.has(li) &&
          !/^<\/?[A-Za-z가-힣_]/.test(trimmed)
        ) {
          hasUnlabeledContentLine = true;
        }
      }
      const isEnclosingOrMultiLine = c.level !== 'L0_line' || lineEnd > lineStart;
      coverageComplete = !capped && (!isEnclosingOrMultiLine || (covIds.size > 0 && !hasUnlabeledContentLine));
      if (covIds.size > 0) coveredFieldIds = [...covIds];
      if (covSpecs.size > 0) coveredFieldSpecs = [...covSpecs];
    }

    let scopeSnapshot = null;
    if (isSubContainer) {
      if (containerStats.status !== 'indexed') {
        scopeSnapshot = {
          containerInstanceId: innerContainer?.instanceId || null,
          ownerCoverage: 'unknown',
          activeOwners: null,
          ...(ownerLabel ? { ownerLabel, subScopeCoverage: 'unknown', activeOwnerSubScopes: null } : {}),
        };
      } else {
        const ownerCoverage = containerStats.ownerDisplayByKey.size <= 64 ? 'complete' : 'overflow';
        const activeOwners =
          ownerCoverage === 'complete' ? [...containerStats.ownerDisplayByKey.keys()] : null;
        let subScopeCoverage = null;
        let activeOwnerSubScopes = null;
        if (ownerLabel) {
          const subSet = containerStats.ownerActiveSubScopes?.get(ownerLabel);
          if (!subSet) {
            subScopeCoverage = 'complete';
            activeOwnerSubScopes = [];
          } else if (subSet.size <= 64) {
            subScopeCoverage = 'complete';
            activeOwnerSubScopes = [...subSet];
          } else {
            subScopeCoverage = 'overflow';
            activeOwnerSubScopes = null;
          }
        }
        scopeSnapshot = {
          containerInstanceId: innerContainer?.instanceId || null,
          ownerCoverage,
          activeOwners,
          ...(ownerLabel ? { ownerLabel, subScopeCoverage, activeOwnerSubScopes } : {}),
        };
      }
    }

    const candidate = {
      level: c.level,
      start: c.start,
      end: c.end,
      text: sliced,
      description: `${c.description} (${sliced.length} chars)`,
      enclosingTag: c.enclosingTag || null,
      enclosingHeading: c.enclosingHeading || null,
      containerInstanceId: c.containerInstanceId || (isSubContainer ? innerContainer?.instanceId || null : null),
      ancestorContainerIds: c.ancestorContainerIds || (isSubContainer ? innerAncestors : null),
      containerDisplayPath: c.containerDisplayPath || (isSubContainer ? innerContainer?.displayPath || null : null),
      containerLineCount: scopeEndLine - scopeStartLine + 1,
      lineStart,
      ...(relLineInContainer !== null ? { relLineInContainer } : {}),
      ...(fieldIds ? { fieldIds } : {}),
      ...(fieldCanonicalSuffixes ? { fieldCanonicalSuffixes } : {}),
      ...(fieldUniqueness ? { fieldUniqueness } : {}),
      ...(fieldUniqueness === 'duplicate' ? { fieldDuplicateInContainer: true } : {}),
      ...(scopeSnapshot ? { scopeSnapshot } : {}),
      ...(ownerLabel
        ? {
            ownerLabel,
            ownerDisplayLabel,
            ownerFieldUnique,
            ownerUniqueInContainer,
            ownerHeaderInSpan,
            ...(ownerSubParaOrdinal !== null ? { ownerSubParaOrdinal } : {}),
            ...(subParaScope ? { subParaScope } : {}),
            ...(subSectionDisplayLabel ? { subSectionDisplayLabel } : {}),
          }
        : {}),
      ...(fieldOccurrenceOrdinal !== null ? { fieldOccurrenceOrdinal } : {}),
      ...(coveredFieldIds ? { coveredFieldIds } : {}),
      ...(coveredFieldSpecs ? { coveredFieldSpecs } : {}),
      coverageComplete,
    };
    const existing = bySpan.get(spanKey);
    if (!existing || (priorityRank[candidate.level] || 0) > (priorityRank[existing.level] || 0)) {
      bySpan.set(spanKey, candidate);
    }
  }

  // Fallback: if all candidates somehow trimmed empty, include whole message safely.
  if (bySpan.size === 0) {
    const trimmed = text.trim();
    if (trimmed) {
      bySpan.set(`0:${fullLen}`, {
        level: 'L4_message',
        start: 0,
        end: fullLen,
        text: trimmed,
        description: `Entire message content (${trimmed.length} chars)`,
        enclosingTag: null,
        enclosingHeading: null,
      });
    }
  }

  return [...bySpan.values()].sort((a, b) => a.text.length - b.text.length);
}

const MAX_LCS_CELLS = 120_000;

function computeUniqueLineAnchors(aLines, bLines, aStart, aEnd, bStart, bEnd) {
  const aCounts = new Map();
  for (let i = aStart; i < aEnd; i++) {
    const line = aLines[i];
    if (!line.trim()) continue;
    aCounts.set(line, (aCounts.get(line) || 0) + 1);
  }
  const bUniquePos = new Map();
  const bCounts = new Map();
  for (let j = bStart; j < bEnd; j++) {
    const line = bLines[j];
    if (!line.trim()) continue;
    const next = (bCounts.get(line) || 0) + 1;
    bCounts.set(line, next);
    if (next === 1) bUniquePos.set(line, j);
    else bUniquePos.delete(line);
  }

  const pairs = [];
  for (let i = aStart; i < aEnd; i++) {
    const line = aLines[i];
    if (aCounts.get(line) === 1 && bUniquePos.has(line)) {
      pairs.push({ aIdx: i, bIdx: bUniquePos.get(line) });
    }
  }
  if (pairs.length === 0) return [];

  // Longest Increasing Subsequence on bIdx in O(k log k)
  const tails = [];
  const prevIdx = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const val = pairs[i].bIdx;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]].bIdx < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIdx[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const anchors = [];
  let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (cur >= 0) {
    anchors.push(pairs[cur]);
    cur = prevIdx[cur];
  }
  anchors.reverse();
  return anchors;
}

function diffLineRange(aLines, bLines, bOffsets, bStrLen, aStart, aEnd, bStart, bEnd, depth = 0) {
  // Trim identical leading and trailing lines within this range
  let sA = aStart;
  let sB = bStart;
  while (sA < aEnd && sB < bEnd && aLines[sA] === bLines[sB]) {
    sA += 1;
    sB += 1;
  }
  let eA = aEnd;
  let eB = bEnd;
  while (eA > sA && eB > sB && aLines[eA - 1] === bLines[eB - 1]) {
    eA -= 1;
    eB -= 1;
  }

  const m = eA - sA;
  const n = eB - sB;
  if (m === 0 && n === 0) return [];

  if (m === 0 || n === 0) {
    const startOff =
      n > 0
        ? bOffsets[sB].start
        : sB < bOffsets.length
          ? bOffsets[sB].start
          : bStrLen;
    const endOff = n > 0 ? bOffsets[eB - 1].end : startOff;
    return [
      {
        changeKind: m === 0 ? 'added' : 'removed',
        beforeText: aLines.slice(sA, eA).join('\n'),
        afterText: bLines.slice(sB, eB).join('\n'),
        afterStart: startOff,
        afterEnd: endOff,
        aLineStart: sA,
        aLineEnd: eA,
        bLineStart: sB,
        bLineEnd: eB,
      },
    ];
  }

  if (m * n > MAX_LCS_CELLS) {
    if (depth < 3) {
      const anchors = computeUniqueLineAnchors(aLines, bLines, sA, eA, sB, eB);
      if (anchors.length > 0) {
        const splitHunks = [];
        let curA = sA;
        let curB = sB;
        for (const anc of anchors) {
          if (anc.aIdx > curA || anc.bIdx > curB) {
            splitHunks.push(
              ...diffLineRange(aLines, bLines, bOffsets, bStrLen, curA, anc.aIdx, curB, anc.bIdx, depth + 1)
            );
          }
          curA = anc.aIdx + 1;
          curB = anc.bIdx + 1;
        }
        if (eA > curA || eB > curB) {
          splitHunks.push(
            ...diffLineRange(aLines, bLines, bOffsets, bStrLen, curA, eA, curB, eB, depth + 1)
          );
        }
        return splitHunks;
      }
    }
    const startOff = bOffsets[sB].start;
    const endOff = bOffsets[eB - 1].end;
    return [
      {
        changeKind: 'modified',
        beforeText: aLines.slice(sA, eA).join('\n'),
        afterText: bLines.slice(sB, eB).join('\n'),
        afterStart: startOff,
        afterEnd: endOff,
        aLineStart: sA,
        aLineEnd: eA,
        bLineStart: sB,
        bLineEnd: eB,
      },
    ];
  }

  // Exact DP LCS on aLines[sA..eA) vs bLines[sB..eB)
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (aLines[sA + i] === bLines[sB + j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aLines[sA + i] === bLines[sB + j]) {
      ops.push({ type: 'eq', aIdx: sA + i, bIdx: sB + j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', aIdx: sA + i });
      i += 1;
    } else {
      ops.push({ type: 'ins', bIdx: sB + j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', aIdx: sA + i });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'ins', bIdx: sB + j });
    j += 1;
  }

  // Group consecutive non-eq ops (merging hunks separated by <= 1 blank/eq line to avoid fragmentation)
  const hunks = [];
  let k = 0;
  let curA = sA;
  let curB = sB;
  while (k < ops.length) {
    if (ops[k].type === 'eq') {
      curA = ops[k].aIdx + 1;
      curB = ops[k].bIdx + 1;
      k += 1;
      continue;
    }
    const hunkStartA = curA;
    const hunkStartB = curB;
    const delLines = [];
    const delIndices = [];
    const insIndices = [];
    while (k < ops.length) {
      if (ops[k].type === 'del') {
        delLines.push(aLines[ops[k].aIdx]);
        delIndices.push(ops[k].aIdx);
        curA = ops[k].aIdx + 1;
        k += 1;
      } else if (ops[k].type === 'ins') {
        insIndices.push(ops[k].bIdx);
        curB = ops[k].bIdx + 1;
        k += 1;
      } else if (
        k + 1 < ops.length &&
        ops[k + 1].type !== 'eq' &&
        !bLines[ops[k].bIdx].trim()
      ) {
        // Bridge single blank line between adjacent changes
        delLines.push(aLines[ops[k].aIdx]);
        delIndices.push(ops[k].aIdx);
        insIndices.push(ops[k].bIdx);
        curA = ops[k].aIdx + 1;
        curB = ops[k].bIdx + 1;
        k += 1;
      } else {
        break;
      }
    }

    const aStartLine = delIndices.length > 0 ? delIndices[0] : Math.min(aLines.length, hunkStartA);
    const aEndLine = delIndices.length > 0 ? delIndices[delIndices.length - 1] + 1 : aStartLine;
    const bStartLine = insIndices.length > 0 ? insIndices[0] : Math.min(bLines.length, hunkStartB);
    const bEndLine = insIndices.length > 0 ? insIndices[insIndices.length - 1] + 1 : bStartLine;
    const afterStart =
      insIndices.length > 0
        ? bOffsets[bStartLine].start
        : bStartLine < bOffsets.length
          ? bOffsets[bStartLine].start
          : bStrLen;
    const afterEnd = insIndices.length > 0 ? bOffsets[bEndLine - 1].end : afterStart;

    hunks.push({
      changeKind: delLines.length === 0 ? 'added' : insIndices.length === 0 ? 'removed' : 'modified',
      beforeText: delLines.join('\n'),
      afterText: insIndices.map((idx) => bLines[idx]).join('\n'),
      afterStart,
      afterEnd,
      aLineStart: aStartLine,
      aLineEnd: aEndLine,
      bLineStart: bStartLine,
      bLineEnd: bEndLine,
    });
  }

  return hunks;
}

/**
 * Compute line-level diff hunks between `beforeText` and `afterText` using exact DP LCS on lines,
 * with leading/trailing trim and Patience-Diff unique-line LIS anchor splitting for large texts.
 */
function diffTextHunks(beforeText, afterText) {
  const aStr = typeof beforeText === 'string' ? beforeText : '';
  const bStr = typeof afterText === 'string' ? afterText : '';
  if (aStr === bStr) return [];

  const aLines = aStr ? aStr.split('\n') : [];
  const bLines = bStr ? bStr.split('\n') : [];

  const bOffsets = [];
  let off = 0;
  for (const l of bLines) {
    bOffsets.push({ start: off, end: off + l.length });
    off += l.length + 1;
  }

  return diffLineRange(aLines, bLines, bOffsets, bStr.length, 0, aLines.length, 0, bLines.length, 0);
}

function matchLorebookHint(text, lorebookHints) {
  if (!text || !Array.isArray(lorebookHints) || lorebookHints.length === 0) return null;
  const normalized = text.trim();
  if (normalized.length < 10) return null;
  for (const hint of lorebookHints) {
    if (hint.snippet && (normalized.includes(hint.snippet.slice(0, 40)) || hint.snippet.includes(normalized.slice(0, 40)))) {
      return hint.name;
    }
  }
  return null;
}

function findInnermostStructuralContainer(text, idx, startOff, endOff) {
  const xmls = findEnclosingXmlBlocks(text, startOff, endOff, idx);
  const mds = findEnclosingMarkdownSections(text, startOff, endOff, idx);
  const list = [
    ...xmls.map((b) => ({
      start: b.start,
      end: b.end,
      startLine: b.startLine,
      endLine: b.endLine,
      enclosingTag: b.tag,
      enclosingHeading: null,
      instanceId: b.instanceId || b.tag,
      ancestorInstanceIds: b.ancestorInstanceIds || [b.instanceId || b.tag],
      displayPath: b.displayPath || `<${b.tag}>`,
    })),
    ...mds.map((s) => ({
      start: s.start,
      end: s.end,
      startLine: s.startLine,
      endLine: s.endLine,
      enclosingTag: null,
      enclosingHeading: s.heading,
      instanceId: s.instanceId || s.heading,
      ancestorInstanceIds: [s.instanceId || s.heading],
      displayPath: s.heading,
    })),
  ].sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return list[0] || null;
}

function extractFieldDisplayName(line, fallbackFid) {
  const trimmed = String(line || '').trim();
  const kv = trimmed.match(/^(?:[-*•+]\s*)?(?:\*\*|__)?([A-Za-z가-힣_][^:=<>]{0,36}?)(?:\*\*|__)?\s*[:=]/);
  if (kv && kv[1]) return kv[1].trim();
  const xmlAttr = trimmed.match(/^<([A-Za-z가-힣_][\w가-힣.-]*)\b[^>]*\b(?:name|id|key)\s*=\s*["']([^"']{1,40})["']/i);
  if (xmlAttr && xmlAttr[2]) return `${xmlAttr[1]}[${xmlAttr[2].trim()}]`;
  return fallbackFid;
}

/**
 * Build (lazily memoized on `structureIndex`) the complete map of container-scoped field
 * canonical suffixes across an entire message so cross-hunk field moves (`-MP: 20` ... `+MP: 21`)
 * are distinguished from true field deletions (H1-R44).
 */
function getMessageScopedFieldSet(text, structureIndex) {
  if (!structureIndex) {
    return {
      scopedSpecs: new Set(),
      unindexedScopes: new Set(),
      fieldBaseCounts: new Map(),
      specsByBaseKey: new Map(),
      linesByBaseKey: new Map(),
      trimmedLines: new Set(),
      trimmedLinesByOwnerSubScope: new Map(),
      ownersByScope: new Map(),
    };
  }
  if (structureIndex._fullScopedFieldSet) return structureIndex._fullScopedFieldSet;
  const scopedSpecs = new Set();
  const unindexedScopes = new Set();
  const fieldBaseCounts = new Map();
  const specsByBaseKey = new Map();
  const linesByBaseKey = new Map();
  const trimmedLines = new Set();
  const trimmedLinesByOwnerSubScope = new Map();
  const ownersByScope = new Map();
  for (let li = 0; li < structureIndex.lines.length; li++) {
    const trimmed = String(structureIndex.lines[li] || '').trim();
    if (!trimmed) continue;
    trimmedLines.add(trimmed);
    const cont = findLineStructuralContainer(text, structureIndex, li);
    const scopeId = cont?.instanceId || '';
    const sLine = cont ? cont.startLine : 0;
    const eLine = cont ? cont.endLine : structureIndex.lines.length - 1;
    const encTag = cont?.enclosingTag || '';
    const stats = structureIndex.getContainerStats(sLine, eLine, encTag);
    if (stats.status !== 'indexed') {
      unindexedScopes.add(scopeId);
      continue;
    }
    const lineOw = stats.lineOwner.get(li) || '';
    if (lineOw) {
      let owSet = ownersByScope.get(scopeId);
      if (!owSet) {
        owSet = new Set();
        ownersByScope.set(scopeId, owSet);
      }
      owSet.add(lineOw);
    }
    const fid = structureIndex.getLineFieldId(li, encTag);
    if (fid) {
      const spec = describeFieldAtLine(li, fid, stats, sLine).canonicalSuffix;
      scopedSpecs.add(`${scopeId}\0${spec}`);
      const ow = lineOw;
      const ss = ow ? stats.getLineSubScope(li) || '' : '';
      const baseKey = `${scopeId}\0${ow}\0${ss}\0${fid}`;
      fieldBaseCounts.set(baseKey, (fieldBaseCounts.get(baseKey) || 0) + 1);
      let spSet = specsByBaseKey.get(baseKey);
      if (!spSet) {
        spSet = new Set();
        specsByBaseKey.set(baseKey, spSet);
      }
      spSet.add(spec);
      let lineArr = linesByBaseKey.get(baseKey);
      if (!lineArr) {
        lineArr = [];
        linesByBaseKey.set(baseKey, lineArr);
      }
      lineArr.push({ spec, trimmed, lineIdx: li, fid, scopeId, ow, ss });
      const ownerSubTrimKey = `${ow}\0${ss}\0${trimmed}`;
      let ownerSubScopes = trimmedLinesByOwnerSubScope.get(ownerSubTrimKey);
      if (!ownerSubScopes) {
        ownerSubScopes = new Set();
        trimmedLinesByOwnerSubScope.set(ownerSubTrimKey, ownerSubScopes);
      }
      ownerSubScopes.add(scopeId);
    }
  }
  const result = {
    scopedSpecs,
    unindexedScopes,
    fieldBaseCounts,
    specsByBaseKey,
    linesByBaseKey,
    trimmedLines,
    trimmedLinesByOwnerSubScope,
    ownersByScope,
  };
  structureIndex._fullScopedFieldSet = result;
  return result;
}

/**
 * Produce a concise excerpt for a removed narrative or repeated-field line that stays guaranteed
 * distinct from any surviving/sibling line sharing the same prefix & suffix (H1-R68, H2-R10).
 */
function buildDistinguishingLineExcerpt(rawLine, comparisonIterable = null, maxLen = 120) {
  const clean = String(rawLine || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const defaultExcerpt = `${clean.slice(0, 84)}…${clean.slice(-28)}`;
  if (!comparisonIterable) return defaultExcerpt;
  const colliders = [];
  for (const rawOther of comparisonIterable) {
    const other = String(rawOther || '').replace(/\s+/g, ' ').trim();
    if (!other || other === clean || other.length <= maxLen) continue;
    const otherDefault = `${other.slice(0, 84)}…${other.slice(-28)}`;
    if (otherDefault === defaultExcerpt) {
      colliders.push(other);
      if (colliders.length >= 8) break;
    }
  }
  if (colliders.length === 0) return defaultExcerpt;
  if (clean.length <= 220) return clean;
  let firstDiff = clean.length;
  let lastDiff = 0;
  for (const other of colliders) {
    const minLen = Math.min(clean.length, other.length);
    let dStart = 0;
    while (dStart < minLen && clean.charCodeAt(dStart) === other.charCodeAt(dStart)) dStart += 1;
    let dEndFromRight = 0;
    while (
      dEndFromRight < minLen - dStart &&
      clean.charCodeAt(clean.length - 1 - dEndFromRight) ===
        other.charCodeAt(other.length - 1 - dEndFromRight)
    ) {
      dEndFromRight += 1;
    }
    if (dStart < firstDiff) firstDiff = dStart;
    const curEnd = clean.length - dEndFromRight;
    if (curEnd > lastDiff) lastDiff = curEnd;
  }
  const midStart = Math.max(24, firstDiff - 14);
  const midEnd = Math.min(clean.length - 20, Math.max(midStart + 24, lastDiff + 14));
  const midSlice = clean.slice(midStart, Math.min(midEnd, midStart + 72));
  return `${clean.slice(0, 24)}…${midSlice}…${clean.slice(-20)}`;
}

function extractLeadingNarrativeToken(line) {
  const m = String(line || '')
    .trim()
    .match(/^(?:[-*•]\s+)?(\[[^\[\]]{1,48}\]|\([^()]{1,48}\)|#?\d+[.)]|\w{1,24}:)/);
  return m ? m[1].toLowerCase() : '';
}

function narrativeLineSimilarity(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return 0;
  if (sa === sb) return 1000;
  const tokA = extractLeadingNarrativeToken(sa);
  const tokB = extractLeadingNarrativeToken(sb);
  let score = 0;
  if (tokA && tokB && tokA === tokB) score += 200;
  const wa = new Set(sa.toLowerCase().split(/\s+/).filter(Boolean));
  const wb = new Set(sb.toLowerCase().split(/\s+/).filter(Boolean));
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  const denom = wa.size + wb.size;
  if (denom > 0) score += Math.round((100 * 2 * shared) / denom);
  return score;
}

/**
 * Detect in O(n) time whether repeated occurrences of the same `(scope, owner, subScope, fid)`
 * field shifted correspondence even when net cardinality stayed equal (e.g. `Tag: A, B, C` ->
 * `Tag: A, C, D` or `Tag: A, B, C` -> `Tag: B, A, C`), so stale `occN` ledger refs are retired
 * without cubic scaling on large repeated field lists (H1-R54, H1-R61).
 */
function hasDuplicateCorrespondenceShift(prevList, currList) {
  if (!Array.isArray(prevList) || !Array.isArray(currList)) return false;
  if (prevList.length !== currList.length) {
    return prevList.length > 1 || currList.length > 1;
  }
  const n = prevList.length;
  if (n <= 1) return false;
  let anyMismatch = false;
  for (let i = 0; i < n; i++) {
    if (prevList[i].trimmed !== currList[i].trimmed) {
      anyMismatch = true;
      break;
    }
  }
  if (!anyMismatch) return false;
  const prevSet = new Set();
  const currSet = new Set();
  for (let i = 0; i < n; i++) {
    prevSet.add(prevList[i].trimmed);
    currSet.add(currList[i].trimmed);
  }
  // Because `pTxt !== cTxt` whenever index `i` differs, `currList[i].trimmed !== pTxt` and
  // `prevList[i].trimmed !== cTxt`, so membership in `currSet`/`prevSet` guarantees a match at `j !== i`.
  for (let i = 0; i < n; i++) {
    const pTxt = prevList[i].trimmed;
    const cTxt = currList[i].trimmed;
    if (pTxt === cTxt) continue;
    if (currSet.has(pTxt) || prevSet.has(cTxt)) {
      return true;
    }
  }
  return false;
}

/**
 * Memoized O(1)-amortized correspondence-shift lookup per `(prevStructureIndex, currStructureIndex, baseKey)`
 * so 500+ repeated field lines evaluate `hasDuplicateCorrespondenceShift` once per logical base key (H1-R61).
 */
function isDuplicateBaseKeyShifted(prevStructureIndex, currStructureIndex, prevMsgFields, currMsgFields, baseCountKey) {
  let byCurr = prevStructureIndex._dupShiftCache;
  if (!byCurr) {
    byCurr = new WeakMap();
    prevStructureIndex._dupShiftCache = byCurr;
  }
  let keyCache = byCurr.get(currStructureIndex);
  if (!keyCache) {
    keyCache = new Map();
    byCurr.set(currStructureIndex, keyCache);
  }
  if (keyCache.has(baseCountKey)) {
    return keyCache.get(baseCountKey);
  }
  const shifted = hasDuplicateCorrespondenceShift(
    prevMsgFields.linesByBaseKey.get(baseCountKey),
    currMsgFields.linesByBaseKey.get(baseCountKey)
  );
  keyCache.set(baseCountKey, shifted);
  return shifted;
}

function getStructureScopeIdSet(structureIndex) {
  if (!structureIndex) return new Set();
  if (structureIndex._scopeIdSet) return structureIndex._scopeIdSet;
  const s = new Set();
  for (const b of structureIndex.xmlBlocks || []) s.add(b.instanceId || b.tag);
  for (const md of structureIndex.mdSections || []) s.add(md.instanceId || md.heading);
  structureIndex._scopeIdSet = s;
  return s;
}

function mergeRemovedMetas(primary, secondary) {
  if (!primary) return secondary || null;
  if (!secondary) return primary;
  const pScopes = [primary, ...(Array.isArray(primary.extraScopes) ? primary.extraScopes : [])];
  const sScopes = [secondary, ...(Array.isArray(secondary.extraScopes) ? secondary.extraScopes : [])];
  const combined = [...pScopes, ...sScopes].map((s) => {
    const { extraScopes, ...rest } = s;
    return rest;
  });
  if (combined.length === 1) return combined[0];
  return { ...combined[0], extraScopes: combined.slice(1) };
}

/**
 * Reconcile confirmed net deletion counts ONCE per `(message, baseCountKey)` across ALL hunks
 * of a single modified message so split deletion+edit hunks (e.g. `-Tag: A` + `Tag: C -> Tag: C2`,
 * or two `-Tag` hunks with one `+Tag` elsewhere) never double-claim the same message-level
 * net deletion allowance (H1-R62).
 */
function reconcileMessageHunkRemovalCounts(msgHunks) {
  if (!Array.isArray(msgHunks) || msgHunks.length === 0) return;

  const trackedScopes = [];
  const remainingBudget = new Map(); // baseCountKey -> net message deletion cap

  for (let hIdx = 0; hIdx < msgHunks.length; hIdx++) {
    const hunk = msgHunks[hIdx];
    const rm = hunk?.removedMeta;
    if (!rm) continue;
    const scopeList = [rm, ...(Array.isArray(rm.extraScopes) ? rm.extraScopes : [])];
    for (let sIdx = 0; sIdx < scopeList.length; sIdx++) {
      const sc = scopeList[sIdx];
      if (!sc || !Array.isArray(sc._deletionClaims)) continue;
      if (!sc.suppressRemovalNotice) {
        for (const cl of sc._deletionClaims) {
          if (cl.msgNetDelCap > 0 && !remainingBudget.has(cl.baseCountKey)) {
            remainingBudget.set(cl.baseCountKey, cl.msgNetDelCap);
          }
          cl.allocated = 0;
        }
      }
      trackedScopes.push({
        hIdx,
        sIdx,
        isPureRemoved: hunk.changeKind === 'removed',
        sc,
      });
    }
  }

  if (trackedScopes.length === 0) return;

  // Allocate pure `removed` hunks first, then `modified` hunks with positive local net deletion
  const ordered = [...trackedScopes].sort(
    (a, b) => Number(b.isPureRemoved) - Number(a.isPureRemoved) || a.hIdx - b.hIdx || a.sIdx - b.sIdx
  );

  // Pass 1: Strict local net deletion allocation (`localNetDel > 0`)
  for (const entry of ordered) {
    if (entry.sc.suppressRemovalNotice) continue;
    for (const cl of entry.sc._deletionClaims) {
      if (cl.localNetDel <= 0) continue;
      const rem = remainingBudget.get(cl.baseCountKey) || 0;
      if (rem <= 0) continue;
      const alloc = Math.min(cl.localNetDel, rem);
      cl.allocated += alloc;
      remainingBudget.set(cl.baseCountKey, rem - alloc);
    }
  }

  // Pass 2: Fallback allocation when an owner/container header shift left positive message-level
  // net deletion budget that exceeded individual hunks' local net shrink
  for (const entry of ordered) {
    if (entry.sc.suppressRemovalNotice) continue;
    for (const cl of entry.sc._deletionClaims) {
      const rem = remainingBudget.get(cl.baseCountKey) || 0;
      const avail = Math.max(0, cl.prevHunkCount - cl.allocated);
      if (rem <= 0 || avail <= 0) continue;
      const alloc = Math.min(avail, rem);
      cl.allocated += alloc;
      remainingBudget.set(cl.baseCountKey, rem - alloc);
    }
  }

  // Finalize per-scope totals, field names, and suppression flags; strip transient claim fields
  for (const { sc } of trackedScopes) {
    const claims = sc._deletionClaims;
    const sawOtherNonField = Boolean(sc._sawOtherNonFieldRemoval);
    delete sc._deletionClaims;
    delete sc._sawOtherNonFieldRemoval;
    if (sc.suppressRemovalNotice) continue;

    let totalAllocated = 0;
    const names = [];
    const seenLabels = new Set();
    for (const cl of claims) {
      if (cl.allocated <= 0) continue;
      totalAllocated += cl.allocated;
      const candidateLabels =
        Array.isArray(cl.repeatedDisplayNames) && cl.repeatedDisplayNames.length > 0
          ? cl.repeatedDisplayNames
          : [cl.displayName];
      for (const lbl of candidateLabels) {
        if (!lbl || seenLabels.has(lbl)) continue;
        seenLabels.add(lbl);
        if (names.length < 12) names.push(lbl);
      }
    }

    sc.removedFieldTotalCount = totalAllocated;
    sc.removedFieldNames = names.length > 0 ? names : null;
    if (totalAllocated === 0 && !sawOtherNonField && sc.removedFieldCoverage !== 'unknown') {
      sc.suppressRemovalNotice = true;
    }
  }
}

function buildCurrContainerScopeSnapshot(currText, currStructureIndex, pCont, removedOwnersMap, fallbackCurrPos) {
  let currCont = null;
  if (pCont?.instanceId) {
    const matchXml = currStructureIndex.xmlBlocks.find(
      (b) => (b.instanceId || b.tag) === pCont.instanceId
    );
    if (matchXml) {
      currCont = {
        startLine: matchXml.startLine,
        endLine: matchXml.endLine,
        enclosingTag: matchXml.tag,
        instanceId: matchXml.instanceId || matchXml.tag,
      };
    } else {
      const matchMd = currStructureIndex.mdSections.find(
        (s) => (s.instanceId || s.heading) === pCont.instanceId
      );
      if (matchMd) {
        currCont = {
          startLine: matchMd.startLine,
          endLine: matchMd.endLine,
          enclosingTag: null,
          instanceId: matchMd.instanceId || matchMd.heading,
        };
      }
    }
  } else if (!pCont) {
    const pos = Math.max(0, Math.min(currText.length, Number(fallbackCurrPos) || 0));
    currCont = findInnermostStructuralContainer(currText, currStructureIndex, pos, pos);
  }
  const cStartLine = currCont ? currCont.startLine : 0;
  const cEndLine = currCont ? currCont.endLine : Math.max(0, currStructureIndex.lines.length - 1);
  const cEncTag = currCont?.enclosingTag || '';
  const currStats = currStructureIndex.getContainerStats(cStartLine, cEndLine, cEncTag);
  const snapContainerId = pCont?.instanceId || currCont?.instanceId || null;
  if (currStats.status !== 'indexed') {
    return {
      containerInstanceId: snapContainerId,
      ownerCoverage: 'unknown',
      activeOwners: null,
    };
  }
  const ownerCoverage = currStats.ownerDisplayByKey.size <= 64 ? 'complete' : 'overflow';
  const activeOwners =
    ownerCoverage === 'complete' ? [...currStats.ownerDisplayByKey.keys()] : null;
  const subScopesByOwner = {};
  for (const ow of removedOwnersMap.keys()) {
    const subSet = currStats.ownerActiveSubScopes?.get(ow);
    if (!subSet) {
      subScopesByOwner[ow] = { coverage: 'complete', activeSubScopes: [] };
    } else if (subSet.size <= 64) {
      subScopesByOwner[ow] = { coverage: 'complete', activeSubScopes: [...subSet] };
    } else {
      subScopesByOwner[ow] = { coverage: 'overflow', activeSubScopes: null };
    }
  }
  return {
    containerInstanceId: snapContainerId,
    ownerCoverage,
    activeOwners,
    ...(Object.keys(subScopesByOwner).length > 0 ? { subScopesByOwner } : {}),
  };
}

function isPureStructuralDelimiterLine(trimmed) {
  if (!trimmed) return true;
  if (/^<\/?[A-Za-z가-힣_][\w가-힣.:-]*(?:\s+[^<>]*)?\/?>$/.test(trimmed)) return true;
  if (/^\[([^\[\]\r\n]{1,48})\]\s*:?\s*$/.test(trimmed)) return true;
  return false;
}

function inspectRemovedSpan(prevText, prevStructureIndex, currText, currStructureIndex, th, options = null) {
  if (!prevStructureIndex || !currStructureIndex) return null;
  const aStartLine = Number.isInteger(th.aLineStart) ? Math.max(0, th.aLineStart) : 0;
  const aEndLineExcl = Number.isInteger(th.aLineEnd) ? Math.max(aStartLine + 1, th.aLineEnd) : aStartLine + 1;
  const aEndLine = Math.min(prevStructureIndex.lines.length - 1, aEndLineExcl - 1);
  if (aStartLine > aEndLine || prevStructureIndex.lines.length === 0) return null;

  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const currScopeIds = getStructureScopeIdSet(currStructureIndex);
  const claimedDisappearedContainerIds = options?.claimedDisappearedContainerIds || null;
  const groupsByContainer = new Map();
  const getOrCreateContainerGroup = (pCont) => {
    const scopeKey = pCont?.instanceId || '';
    let g = groupsByContainer.get(scopeKey);
    if (!g) {
      g = {
        pCont: pCont || null,
        enclosingTag: pCont?.enclosingTag || null,
        enclosingHeading: pCont?.enclosingHeading || null,
        containerInstanceId: pCont?.instanceId || null,
        explicitRootScope: !pCont,
        ancestorContainerIds: pCont?.ancestorInstanceIds || null,
        containerDisplayPath: pCont?.displayPath || null,
        removedOwnersMap: new Map(),
        removedSubLabels: new Set(),
        removedSubScopes: new Set(),
        removedFieldSpecs: new Set(),
        retiredBaseKeys: new Set(),
        removedFieldNamesSet: new Set(),
        removedFieldNames: [],
        removedNarrativeLines: [],
        removedNarrativeTotalCount: 0,
        removedNarrativeAmbiguous: false,
        hunkDeletedLinesByBaseKey: new Map(),
        netDeletedCapByBaseKey: new Map(),
        claimMetaByBaseKey: new Map(),
        overflow: false,
        unindexed: false,
        sawAnyRemovedLine: false,
        sawAnyUnsurvivedLine: false,
        sawNonFieldRemovedLine: false,
        survivedMovedFieldCount: 0,
        onlyAlreadyClaimedWrapper: false,
      };
      groupsByContainer.set(scopeKey, g);
    }
    return g;
  };

  const inspectedLines = new Set();
  const disappearedContainers = new Map();
  const inspectLine = (li, { fromWrapperBoundary = false } = {}) => {
    if (inspectedLines.has(li)) return;
    inspectedLines.add(li);
    const trimmed = String(prevStructureIndex.lines[li] || '').trim();
    if (!trimmed) return;
    const pCont = findLineStructuralContainer(prevText, prevStructureIndex, li);
    if (
      pCont &&
      pCont.instanceId &&
      (li === pCont.startLine || li === pCont.endLine) &&
      !disappearedContainers.has(pCont.instanceId)
    ) {
      if (!currScopeIds.has(pCont.instanceId)) {
        if (claimedDisappearedContainerIds?.has(pCont.instanceId)) {
          // This container's full interior was already inspected and notified by an earlier
          // pure-removal hunk (e.g. `<box id="A">` already covered `</box>`, H1-R64).
          const g = getOrCreateContainerGroup(pCont);
          if (!g.sawAnyRemovedLine) {
            g.onlyAlreadyClaimedWrapper = true;
          }
          return;
        }
        disappearedContainers.set(pCont.instanceId, pCont);
        claimedDisappearedContainerIds?.add(pCont.instanceId);
      }
    }
    const g = getOrCreateContainerGroup(pCont);
    g.onlyAlreadyClaimedWrapper = false;
    g.sawAnyRemovedLine = true;
    const pScopeId = pCont?.instanceId || '';
    const pStartLine = pCont ? pCont.startLine : 0;
    const pEndLine = pCont ? pCont.endLine : prevStructureIndex.lines.length - 1;
    const pEncTag = pCont?.enclosingTag || '';
    const pStats = prevStructureIndex.getContainerStats(pStartLine, pEndLine, pEncTag);
    if (pStats.status !== 'indexed') {
      g.unindexed = true;
      g.sawAnyUnsurvivedLine = true;
      g.sawNonFieldRemovedLine = true;
      return;
    }
    const fid = prevStructureIndex.getLineFieldId(li, pEncTag);
    // Moving an existing owner header (`[Bob]`) upward/downward across fields leaves `[Bob]` active
    // inside the same surviving container: do NOT emit a false `[Bob]` deactivation notice (H1-R66).
    if (!fid && !fromWrapperBoundary) {
      const movedHdr = extractOwnerHeaderInfo(trimmed);
      if (movedHdr && currMsgFields.ownersByScope.get(pScopeId)?.has(movedHdr.key)) {
        g.survivedMovedFieldCount += 1;
        return;
      }
    }
    const ow = pStats.lineOwner.get(li);
    if (ow && !g.removedOwnersMap.has(ow)) {
      g.removedOwnersMap.set(ow, pStats.ownerDisplayByKey.get(ow) || ow);
    }
    if (ow) {
      const ss = pStats.getLineSubScope(li);
      if (ss) g.removedSubScopes.add(ss);
    }
    const subObj = pStats.lineSubSection.get(li);
    if (subObj?.display) g.removedSubLabels.add(subObj.display);
    if (fid) {
      const spec = describeFieldAtLine(li, fid, pStats, pStartLine).canonicalSuffix;
      const ss = ow ? pStats.getLineSubScope(li) || '' : '';
      const baseCountKey = `${pScopeId}\0${ow || ''}\0${ss}\0${fid}`;
      const prevLogicalCount = prevMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
      const currLogicalCount = currMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
      const cardinalityChanged =
        (prevLogicalCount > 1 || currLogicalCount > 1) && currLogicalCount !== prevLogicalCount;
      // Any pure-removed occurrence of a repeated field (`prevLogicalCount > 1 || currLogicalCount > 1`)
      // shifts duplicate occurrence ordinals even when another hunk re-adds an occurrence to keep
      // net cardinality equal (e.g. `Tag: A, B, C` -> `Tag: A, C, D`, H1-R54).
      const duplicateShifted =
        cardinalityChanged ||
        (!fromWrapperBoundary && (prevLogicalCount > 1 || currLogicalCount > 1));
      // Reconcile pure-removal field survival across the whole message so moving a unique field
      // (`-MP: 20` ... `+MP: 21`) never emits a contradictory deletion notice (H1-R51),
      // while duplicate-field contraction or equal-cardinality shifts retire all prior occurrence
      // keys without conflating retired specs with confirmed deletion counts (H1-R49, H1-R54, H1-R57).
      if (
        !duplicateShifted &&
        currMsgFields.scopedSpecs.has(`${pScopeId}\0${spec}`) &&
        currLogicalCount >= prevLogicalCount
      ) {
        if (!fromWrapperBoundary) g.survivedMovedFieldCount += 1;
        return;
      }
      if (!fromWrapperBoundary && currLogicalCount < prevLogicalCount) {
        g.sawAnyUnsurvivedLine = true;
      }
      // Only treat an interior line from a deleted container wrapper as migrated-in-place when
      // a line with the SAME `(owner, subScope)` survives inside a valid ancestor container
      // (e.g. unwrapping unowned `<box id="A">HP: 10</box>` -> root `HP: 10`, H1-R46), NEVER
      // when ownership transferred to a different owner like `[Alice]` -> `[Bob]` (H1-R64).
      let sameOwnerAncestorSurvived = false;
      if (fromWrapperBoundary) {
        const destScopes = currMsgFields.trimmedLinesByOwnerSubScope.get(`${ow || ''}\0${ss}\0${trimmed}`);
        if (destScopes && destScopes.size > 0) {
          const prevAncestors = Array.isArray(pCont?.ancestorInstanceIds) ? pCont.ancestorInstanceIds : [];
          for (const dScope of destScopes) {
            if (dScope === '' || prevAncestors.includes(dScope)) {
              sameOwnerAncestorSurvived = true;
              break;
            }
          }
        }
      }
      const migratedInteriorSurvived =
        (fromWrapperBoundary && sameOwnerAncestorSurvived) ||
        (!fromWrapperBoundary && currLogicalCount >= prevLogicalCount && currLogicalCount > 0);
      if (duplicateShifted) {
        if (!g.retiredBaseKeys.has(baseCountKey)) {
          g.retiredBaseKeys.add(baseCountKey);
          for (const sp of prevMsgFields.specsByBaseKey.get(baseCountKey) || [spec]) {
            if (g.removedFieldSpecs.has(sp)) continue;
            if (g.removedFieldSpecs.size >= 64) {
              g.overflow = true;
              break;
            }
            g.removedFieldSpecs.add(sp);
          }
        }
      } else if (!g.removedFieldSpecs.has(spec)) {
        if (g.removedFieldSpecs.size >= 64) {
          g.overflow = true;
        } else {
          g.removedFieldSpecs.add(spec);
        }
      }
      if (!migratedInteriorSurvived) {
        const netDeletedCap = Math.max(0, prevLogicalCount - currLogicalCount);
        const rawDisplayName = extractFieldDisplayName(trimmed, fid);
        let displayName = rawDisplayName;
        const isPartialRepeatedDeletion = prevLogicalCount > 1 && currLogicalCount > 0;
        if (isPartialRepeatedDeletion) {
          const siblingLines = (currMsgFields.linesByBaseKey.get(baseCountKey) || []).map((x) => x.trimmed);
          const repExcerpt = buildDistinguishingLineExcerpt(trimmed, siblingLines);
          displayName = `${rawDisplayName} (${repExcerpt})`;
          if (siblingLines.includes(trimmed)) {
            g.removedNarrativeAmbiguous = true;
          }
        }
        if (netDeletedCap > 0) {
          g.hunkDeletedLinesByBaseKey.set(
            baseCountKey,
            (g.hunkDeletedLinesByBaseKey.get(baseCountKey) || 0) + 1
          );
          g.netDeletedCapByBaseKey.set(baseCountKey, netDeletedCap);
          let meta = g.claimMetaByBaseKey.get(baseCountKey);
          if (!meta) {
            meta = { fid, displayName, repeatedDisplayNames: isPartialRepeatedDeletion ? [displayName] : null };
            g.claimMetaByBaseKey.set(baseCountKey, meta);
          } else if (isPartialRepeatedDeletion) {
            if (!Array.isArray(meta.repeatedDisplayNames)) meta.repeatedDisplayNames = [meta.displayName];
            if (!meta.repeatedDisplayNames.includes(displayName) && meta.repeatedDisplayNames.length < 12) {
              meta.repeatedDisplayNames.push(displayName);
            }
          }
        }
        const nameKey = isPartialRepeatedDeletion ? `${fid}\0${displayName}` : fid;
        if (!g.removedFieldNamesSet.has(nameKey)) {
          g.removedFieldNamesSet.add(nameKey);
          if (g.removedFieldNames.length < 12) {
            g.removedFieldNames.push(displayName);
          }
        }
      }
    } else if (!fromWrapperBoundary) {
      g.sawAnyUnsurvivedLine = true;
      g.sawNonFieldRemovedLine = true;
      if (!isPureStructuralDelimiterLine(trimmed)) {
        g.removedNarrativeTotalCount += 1;
        if (g.removedNarrativeLines.length < 12) {
          g.removedNarrativeLines.push(buildDistinguishingLineExcerpt(trimmed, currMsgFields.trimmedLines));
        }
        if (currMsgFields.trimmedLines.has(trimmed)) {
          g.removedNarrativeAmbiguous = true;
        }
      }
    }
  };

  for (let li = aStartLine; li <= aEndLine; li++) {
    inspectLine(li);
  }

  // If pure removal deleted a container wrapper (`<box id="A">` / `</box>`) while leaving interior
  // lines unchanged, scan the disappeared container's interior so all old child field keys are
  // retired under `box[id=a]` (H1-R46).
  for (const pCont of disappearedContainers.values()) {
    const endCap = Math.min(prevStructureIndex.lines.length - 1, pCont.endLine);
    for (let li = pCont.startLine; li <= endCap; li++) {
      inspectLine(li, { fromWrapperBoundary: true });
    }
  }

  // When all removed lines had blank/non-container lines only, still fall back to span container
  if (groupsByContainer.size === 0) {
    const prevSpanStart = prevStructureIndex.lineStarts[aStartLine] ?? 0;
    const prevSpanEnd =
      (prevStructureIndex.lineStarts[aEndLine] ?? prevSpanStart) +
      String(prevStructureIndex.lines[aEndLine] || '').length;
    const fallbackCont = findInnermostStructuralContainer(prevText, prevStructureIndex, prevSpanStart, prevSpanEnd);
    getOrCreateContainerGroup(fallbackCont);
  }

  const scopes = [];
  for (const g of groupsByContainer.values()) {
    const removedOwners = [...g.removedOwnersMap.entries()].map(([key, display]) => ({ key, display }));
    const ownerDisplayLabel =
      removedOwners.length === 1
        ? removedOwners[0].display
        : removedOwners.length > 3
          ? `${removedOwners.slice(0, 3).map((o) => o.display).join(', ')} 외 ${removedOwners.length - 3}`
          : removedOwners.length > 1
            ? removedOwners.map((o) => o.display).join(', ')
            : null;
    const subSectionDisplayLabel = g.removedSubLabels.size === 1 ? [...g.removedSubLabels][0] : null;
    const scopeSnapshot = buildCurrContainerScopeSnapshot(
      currText,
      currStructureIndex,
      g.pCont,
      g.removedOwnersMap,
      th.afterStart
    );
    const suppressRemovalNotice =
      g.onlyAlreadyClaimedWrapper ||
      (!g.sawAnyUnsurvivedLine &&
        g.removedFieldNames.length === 0 &&
        (g.survivedMovedFieldCount > 0 || g.removedFieldSpecs.size > 0 || g.overflow));
    let confirmedDeletedTotal = 0;
    const deletionClaims = [];
    for (const [bk, seenLines] of g.hunkDeletedLinesByBaseKey.entries()) {
      const cap = g.netDeletedCapByBaseKey.get(bk) || 0;
      const meta = g.claimMetaByBaseKey.get(bk);
      confirmedDeletedTotal += Math.min(seenLines, cap);
      if (meta && cap > 0) {
        deletionClaims.push({
          baseCountKey: bk,
          fid: meta.fid,
          displayName: meta.displayName,
          ...(Array.isArray(meta.repeatedDisplayNames) ? { repeatedDisplayNames: meta.repeatedDisplayNames } : {}),
          localNetDel: seenLines,
          prevHunkCount: seenLines,
          msgNetDelCap: cap,
          allocated: 0,
        });
      }
    }
    scopes.push({
      enclosingTag: g.enclosingTag,
      enclosingHeading: g.enclosingHeading,
      containerInstanceId: g.containerInstanceId,
      explicitRootScope: g.explicitRootScope,
      ancestorContainerIds: g.ancestorContainerIds,
      containerDisplayPath: g.containerDisplayPath,
      ownerDisplayLabel,
      subSectionDisplayLabel,
      removedOwners,
      removedSubScopes: g.removedSubScopes.size > 0 ? [...g.removedSubScopes] : null,
      removedFieldSpecs: g.unindexed ? null : g.removedFieldSpecs.size > 0 ? [...g.removedFieldSpecs] : null,
      removedFieldNames: g.removedFieldNames.length > 0 ? g.removedFieldNames : null,
      removedFieldTotalCount: confirmedDeletedTotal,
      ...(g.removedNarrativeLines.length > 0
        ? {
            removedNarrativeLines: g.removedNarrativeLines,
            removedNarrativeTotalCount: g.removedNarrativeTotalCount,
            ...(g.removedNarrativeAmbiguous ? { removedNarrativeAmbiguous: true } : {}),
          }
        : {}),
      removedFieldCoverage: g.unindexed ? 'unknown' : g.overflow ? 'overflow' : 'complete',
      ...(suppressRemovalNotice ? { suppressRemovalNotice: true } : {}),
      scopeSnapshot,
      ...(deletionClaims.length > 0 ? { _deletionClaims: deletionClaims, _sawOtherNonFieldRemoval: g.sawNonFieldRemovedLine } : {}),
    });
  }

  if (scopes.length === 1) return scopes[0];
  return {
    ...scopes[0],
    extraScopes: scopes.slice(1),
  };
}

/**
 * Detect textually unchanged interior field lines whose structural owner or sub-section changed
 * between `prevText` and `currText` (e.g. removing `<box id="A">\n[Alice]` and `</box>` around an
 * unchanged `HP: 10` so `HP: 10` now belongs to `[Bob]` in `<world>`, H1-R64).
 * Synthesizes contiguous destination `added` hunks for those transferred lines (and attaches old-owner
 * invalidation metadata when no pure-removal wrapper hunk already claimed the source container).
 */
function buildStructuralTransferHunks(
  prevText,
  prevStructureIndex,
  currText,
  currStructureIndex,
  rawTextHunks,
  claimedDisappearedContainerIds = null
) {
  if (!prevStructureIndex || !currStructureIndex || !Array.isArray(rawTextHunks) || rawTextHunks.length === 0) {
    return [];
  }
  const prevLines = prevStructureIndex.lines;
  const currLines = currStructureIndex.lines;
  const gaps = [];
  let aCur = 0;
  let bCur = 0;
  for (const th of rawTextHunks) {
    if (th.aLineStart > aCur && th.bLineStart > bCur && th.aLineStart - aCur === th.bLineStart - bCur) {
      gaps.push({ aStart: aCur, bStart: bCur, len: th.aLineStart - aCur });
    }
    aCur = Math.max(aCur, Number(th.aLineEnd ?? th.aLineStart ?? aCur));
    bCur = Math.max(bCur, Number(th.bLineEnd ?? th.bLineStart ?? bCur));
  }
  if (prevLines.length > aCur && currLines.length > bCur && prevLines.length - aCur === currLines.length - bCur) {
    gaps.push({ aStart: aCur, bStart: bCur, len: prevLines.length - aCur });
  }
  if (gaps.length === 0) return [];

  const transferred = [];
  for (const gap of gaps) {
    for (let k = 0; k < gap.len; k++) {
      const pi = gap.aStart + k;
      const ci = gap.bStart + k;
      const lineStr = currLines[ci];
      if (prevLines[pi] !== lineStr) continue;
      const trimmed = String(lineStr || '').trim();
      if (!trimmed || isPureStructuralDelimiterLine(trimmed)) continue;

      const pCont = findLineStructuralContainer(prevText, prevStructureIndex, pi);
      const cCont = findLineStructuralContainer(currText, currStructureIndex, ci);
      const pStart = pCont ? pCont.startLine : 0;
      const pEnd = pCont ? pCont.endLine : prevLines.length - 1;
      const pTag = pCont?.enclosingTag || '';
      const cStart = cCont ? cCont.startLine : 0;
      const cEnd = cCont ? cCont.endLine : currLines.length - 1;
      const cTag = cCont?.enclosingTag || '';

      const pStats = prevStructureIndex.getContainerStats(pStart, pEnd, pTag);
      const cStats = currStructureIndex.getContainerStats(cStart, cEnd, cTag);
      if (pStats.status !== 'indexed' || cStats.status !== 'indexed') continue;

      const pFid = prevStructureIndex.getLineFieldId(pi, pTag);
      const cFid = currStructureIndex.getLineFieldId(ci, cTag);
      if (!pFid && !cFid) continue;

      const pOwner = pStats.lineOwner.get(pi) || '';
      const cOwner = cStats.lineOwner.get(ci) || '';
      const pSub = pOwner ? pStats.getLineSubScope(pi) || '' : '';
      const cSub = cOwner ? cStats.getLineSubScope(ci) || '' : '';
      const pScopeId = pCont?.instanceId || '';
      const cScopeId = cCont?.instanceId || '';
      const ownerOrSubChanged = pOwner !== cOwner || pSub !== cSub;
      const prevAncestors = Array.isArray(pCont?.ancestorInstanceIds) ? pCont.ancestorInstanceIds : [];
      const isUnwrapIntoAncestor = cScopeId === '' || prevAncestors.includes(cScopeId);
      const nonAncestorContainerChanged = pScopeId !== cScopeId && !isUnwrapIntoAncestor;
      if (!ownerOrSubChanged && !nonAncestorContainerChanged) continue;
      const pSpec = pFid ? describeFieldAtLine(pi, pFid, pStats, pStart).canonicalSuffix : null;
      const pOwnerDisplay = pOwner ? pStats.ownerDisplayByKey.get(pOwner) || pOwner : null;
      const pSubDisplay = pStats.lineSubSection.get(pi)?.display || null;
      transferred.push({
        pi,
        ci,
        trimmed,
        lineStr,
        pCont,
        pScopeId,
        cScopeId,
        pOwner,
        pOwnerDisplay,
        pSub,
        pSubDisplay,
        pFid,
        pSpec,
        cOwner,
        cSub,
      });
    }
  }
  if (transferred.length === 0) return [];

  const groups = [];
  for (const tr of transferred) {
    const prev = groups[groups.length - 1];
    if (
      prev &&
      prev.endCi + 1 === tr.ci &&
      prev.pScopeId === tr.pScopeId &&
      prev.pOwner === tr.pOwner &&
      prev.pSub === tr.pSub &&
      prev.cScopeId === tr.cScopeId &&
      prev.cOwner === tr.cOwner &&
      prev.cSub === tr.cSub
    ) {
      prev.items.push(tr);
      prev.endCi = tr.ci;
    } else {
      groups.push({
        startPi: tr.pi,
        startCi: tr.ci,
        endCi: tr.ci,
        pCont: tr.pCont,
        pScopeId: tr.pScopeId,
        pOwner: tr.pOwner,
        pOwnerDisplay: tr.pOwnerDisplay,
        pSub: tr.pSub,
        pSubDisplay: tr.pSubDisplay,
        cScopeId: tr.cScopeId,
        cOwner: tr.cOwner,
        cSub: tr.cSub,
        items: [tr],
      });
    }
  }

  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const out = [];
  for (const gr of groups) {
    const afterStart = currStructureIndex.lineStarts[gr.startCi] ?? 0;
    const endLineStr = currLines[gr.endCi] || '';
    const afterEnd = (currStructureIndex.lineStarts[gr.endCi] ?? afterStart) + endLineStr.length;
    const afterText = gr.items.map((x) => x.lineStr).join('\n');
    const alreadyCoveredByWrapper =
      Boolean(gr.pScopeId) && Boolean(claimedDisappearedContainerIds?.has(gr.pScopeId));
    const specsSet = new Set();
    const fieldNames = [];
    const seenNameKeys = new Set();
    for (const x of gr.items) {
      if (x.pSpec) specsSet.add(x.pSpec);
      if (x.pFid) {
        const srcBaseKey = `${gr.pScopeId}\0${gr.pOwner || ''}\0${gr.pSub || ''}\0${x.pFid}`;
        const srcPrevCnt = prevMsgFields.fieldBaseCounts.get(srcBaseKey) || 0;
        const srcCurrCnt = currMsgFields.fieldBaseCounts.get(srcBaseKey) || 0;
        if (srcPrevCnt > 1) {
          for (const sp of prevMsgFields.specsByBaseKey.get(srcBaseKey) || []) specsSet.add(sp);
        }
        const rawDisplay = extractFieldDisplayName(x.trimmed, x.pFid);
        const isPartialRepeated = srcPrevCnt > 1 && srcCurrCnt > 0;
        const displayName = isPartialRepeated
          ? `${rawDisplay} (${buildDistinguishingLineExcerpt(
              x.trimmed,
              (currMsgFields.linesByBaseKey.get(srcBaseKey) || []).map((l) => l.trimmed)
            )})`
          : rawDisplay;
        const nk = isPartialRepeated ? `${x.pFid}\0${displayName}` : x.pFid;
        if (!seenNameKeys.has(nk)) {
          seenNameKeys.add(nk);
          fieldNames.push(displayName);
        }
      }
    }
    const specs = [...specsSet];
    const transferRemovedMeta =
      !alreadyCoveredByWrapper && specs.length > 0
        ? {
            enclosingTag: gr.pCont?.enclosingTag || null,
            enclosingHeading: gr.pCont?.enclosingHeading || null,
            containerInstanceId: gr.pCont?.instanceId || null,
            explicitRootScope: !gr.pCont,
            ancestorContainerIds: gr.pCont?.ancestorInstanceIds || null,
            containerDisplayPath: gr.pCont?.displayPath || null,
            ownerDisplayLabel: gr.pOwnerDisplay || null,
            subSectionDisplayLabel: gr.pSubDisplay || null,
            removedOwners: gr.pOwner ? [{ key: gr.pOwner, display: gr.pOwnerDisplay || gr.pOwner }] : [],
            removedSubScopes: gr.pSub ? [gr.pSub] : null,
            hasUnownedDeletedField: !gr.pOwner,
            hasUnscopedDeletedField: !gr.pSub,
            removedFieldSpecs: specs,
            removedFieldNames: fieldNames.length > 0 ? fieldNames : null,
            removedFieldTotalCount: gr.items.length,
            removedFieldCoverage: 'complete',
          }
        : null;
    out.push({
      changeKind: 'added',
      beforeText: '',
      afterText,
      afterStart,
      afterEnd,
      aLineStart: gr.startPi,
      aLineEnd: gr.startPi,
      bLineStart: gr.startCi,
      bLineEnd: gr.endCi + 1,
      isStructuralTransfer: true,
      ...(transferRemovedMeta ? { transferRemovedMeta } : {}),
    });
  }
  return out;
}

function hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) {
  if (!removedMeta) return false;
  const scopes = [removedMeta, ...(Array.isArray(removedMeta.extraScopes) ? removedMeta.extraScopes : [])];
  for (const sc of scopes) {
    if (!sc || sc.suppressRemovalNotice) continue;
    if (sc.removedNarrativeAmbiguous) return true;
    if (Number(sc.removedNarrativeTotalCount || 0) > 6) return true;
  }
  return false;
}

/**
 * Resolve the innermost structural container for a single line index inside `structureIndex`.
 */
function findLineStructuralContainer(text, structureIndex, lineIdx) {
  const startOff = structureIndex.lineStarts[lineIdx] ?? 0;
  const endOff = startOff + String(structureIndex.lines[lineIdx] || '').length;
  return findInnermostStructuralContainer(text, structureIndex, startOff, endOff);
}

/**
 * Detect fields removed inside a `modified` hunk (`prevScopedSpecs \ currFullMessageScopedSpecs`)
 * while:
 * - Comparing container-scoped field identities against the ENTIRE current message so moving a field
 *   to another hunk (`-MP: 20` ... `+MP: 21`) never triggers a false removal notice (H1-R44).
 * - Preserving each deleted field's actual `prev` container (including explicit root scope, H1-R38).
 * - Grouping deleted fields by `(container, owner, subScope)` (with explicit unowned/unscoped keys)
 *   so partial L1 replacements never suppress unrelated unowned/other-subscope removals (H1-R48),
 *   while still tracking per-container 64-field overflow (H1-R42).
 */
function inspectModifiedDeletedFields(prevText, prevStructureIndex, currText, currStructureIndex, th) {
  if (!prevStructureIndex || !currStructureIndex) return null;
  const aStartLine = Number.isInteger(th.aLineStart) ? Math.max(0, th.aLineStart) : 0;
  const aEndLineExcl = Number.isInteger(th.aLineEnd) ? Math.max(aStartLine, th.aLineEnd) : aStartLine;
  const aEndLine = Math.min(prevStructureIndex.lines.length - 1, aEndLineExcl - 1);
  if (aStartLine > aEndLine || prevStructureIndex.lines.length === 0) return null;

  const bStartLine = Number.isInteger(th.bLineStart) ? Math.max(0, th.bLineStart) : 0;
  const bEndLineExcl = Number.isInteger(th.bLineEnd) ? Math.max(bStartLine, th.bLineEnd) : bStartLine;
  const bEndLine = Math.min(currStructureIndex.lines.length - 1, bEndLineExcl - 1);

  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const prevScopeIds = getStructureScopeIdSet(prevStructureIndex);
  const currScopeIds = getStructureScopeIdSet(currStructureIndex);
  const currContainersAtHunk = new Set();
  const currHunkLinesByBaseKey = new Map();
  if (bStartLine <= bEndLine && currStructureIndex.lines.length > 0) {
    for (let li = bStartLine; li <= bEndLine; li++) {
      const trimmed = String(currStructureIndex.lines[li] || '').trim();
      if (!trimmed) continue;
      const cCont = findLineStructuralContainer(currText, currStructureIndex, li);
      if (cCont?.instanceId) currContainersAtHunk.add(cCont.instanceId);
      const cScopeId = cCont?.instanceId || '';
      const cStartLine = cCont ? cCont.startLine : 0;
      const cEndLine = cCont ? cCont.endLine : currStructureIndex.lines.length - 1;
      const cEncTag = cCont?.enclosingTag || '';
      const cStats = currStructureIndex.getContainerStats(cStartLine, cEndLine, cEncTag);
      if (cStats.status === 'indexed') {
        const cFid = currStructureIndex.getLineFieldId(li, cEncTag);
        if (cFid) {
          const cOw = cStats.lineOwner.get(li) || '';
          const cSs = cOw ? cStats.getLineSubScope(li) || '' : '';
          const cBaseKey = `${cScopeId}\0${cOw}\0${cSs}\0${cFid}`;
          const prevEntry = currHunkLinesByBaseKey.get(cBaseKey) || {
            fid: cFid,
            scopeId: cScopeId,
            migKey: `${cOw}\0${cSs}\0${cFid}`,
            count: 0,
          };
          prevEntry.count += 1;
          currHunkLinesByBaseKey.set(cBaseKey, prevEntry);
        }
      }
    }
  }

  // Compute genuinely net-new field targets keyed by `(owner, subScope, fid)` AND target scope
  // so cross-owner replacements (`[Alice] HP: 10` deleted while `[Bob] HP: 20` added) or
  // sibling-container insertions never falsely suppress genuine removal notices (H1-R55, H1-R59).
  const msgNetNewEntriesByMigKey = new Map();
  for (const [cBaseKey, currCnt] of currMsgFields.fieldBaseCounts.entries()) {
    const prevCnt = prevMsgFields.fieldBaseCounts.get(cBaseKey) || 0;
    const netAdded = Math.max(0, currCnt - prevCnt);
    if (netAdded <= 0) continue;
    const linesArr = currMsgFields.linesByBaseKey.get(cBaseKey) || [];
    const first = linesArr[0];
    if (!first?.fid) continue;
    const migKey = `${first.ow || ''}\0${first.ss || ''}\0${first.fid}`;
    let entryList = msgNetNewEntriesByMigKey.get(migKey);
    if (!entryList) {
      entryList = [];
      msgNetNewEntriesByMigKey.set(migKey, entryList);
    }
    const trimmedSet = new Set();
    for (const item of linesArr) trimmedSet.add(item.trimmed);
    entryList.push({
      scopeId: first.scopeId || '',
      netAdded,
      trimmedSet,
    });
  }
  const hunkNetNewEntriesByMigKey = new Map();
  for (const [cBaseKey, info] of currHunkLinesByBaseKey.entries()) {
    const prevCnt = prevMsgFields.fieldBaseCounts.get(cBaseKey) || 0;
    const currCnt = currMsgFields.fieldBaseCounts.get(cBaseKey) || 0;
    const netAdded = Math.min(info.count, Math.max(0, currCnt - prevCnt));
    if (netAdded > 0) {
      let entryList = hunkNetNewEntriesByMigKey.get(info.migKey);
      if (!entryList) {
        entryList = [];
        hunkNetNewEntriesByMigKey.set(info.migKey, entryList);
      }
      entryList.push({ scopeId: info.scopeId || '', netAdded });
    }
  }
  const isValidUnwrapOrRenameTarget = (pCont, targetScopeId) => {
    if (!targetScopeId) return true;
    if (Array.isArray(pCont?.ancestorInstanceIds) && pCont.ancestorInstanceIds.includes(targetScopeId)) {
      return true;
    }
    return !prevScopeIds.has(targetScopeId);
  };

  const containerDeletedSpecSets = new Map();
  const containerOverflowSet = new Set();
  const groupsByScope = new Map();
  const getOrCreateGroup = (pCont, owKey, owDisplay, subScope, subDisplay, suppressNotice = false) => {
    const scopeKey = `${pCont?.instanceId || ''}\0${owKey || ''}\0${subScope || ''}\0${suppressNotice ? '1' : '0'}`;
    let g = groupsByScope.get(scopeKey);
    if (!g) {
      g = {
        pScopeId: pCont?.instanceId || '',
        containerInstanceId: pCont?.instanceId || null,
        explicitRootScope: !pCont,
        ancestorContainerIds: pCont?.ancestorInstanceIds || null,
        enclosingTag: pCont?.enclosingTag || null,
        enclosingHeading: pCont?.enclosingHeading || null,
        containerDisplayPath: pCont?.displayPath || null,
        ownerKey: owKey || null,
        ownerDisplay: owDisplay || null,
        subScope: subScope || null,
        subDisplay: subDisplay || null,
        suppressRemovalNotice: Boolean(suppressNotice),
        deletedSpecs: new Set(),
        retiredBaseKeys: new Set(),
        removedFieldNamesSet: new Set(),
        removedFieldNames: [],
        removedNarrativeLines: [],
        removedNarrativeTotalCount: 0,
        removedNarrativeAmbiguous: false,
        hunkDeletedLinesByBaseKey: new Map(),
        netDeletedCapByBaseKey: new Map(),
        claimMetaByBaseKey: new Map(),
        overflow: false,
        unindexed: false,
      };
      groupsByScope.set(scopeKey, g);
    }
    return g;
  };

  const inspectedPrevLines = new Set();
  const renamedPrevContainers = new Map();
  const pendingCandidates = [];
  const disappearedContainerCandidatesByMigKey = new Map();
  const prevNarrativeByScope = new Map();
  const currNarrativeByScope = new Map();
  for (let li = bStartLine; li <= bEndLine; li++) {
    const trimmed = String(currStructureIndex.lines[li] || '').trim();
    if (!trimmed || isPureStructuralDelimiterLine(trimmed)) continue;
    const cCont = findLineStructuralContainer(currText, currStructureIndex, li);
    const cScopeId = cCont?.instanceId || '';
    const cStart = cCont ? cCont.startLine : 0;
    const cEnd = cCont ? cCont.endLine : currStructureIndex.lines.length - 1;
    const cTag = cCont?.enclosingTag || '';
    const cStats = currStructureIndex.getContainerStats(cStart, cEnd, cTag);
    if (cStats.status !== 'indexed') continue;
    const cFid = currStructureIndex.getLineFieldId(li, cTag);
    if (cFid) continue;
    if (extractOwnerHeaderInfo(trimmed)) continue;
    const cOw = cStats.lineOwner.get(li) || '';
    const cSs = cOw ? cStats.getLineSubScope(li) || '' : '';
    const nKey = `${cScopeId}\0${cOw}\0${cSs}`;
    let arr = currNarrativeByScope.get(nKey);
    if (!arr) {
      arr = [];
      currNarrativeByScope.set(nKey, arr);
    }
    arr.push(trimmed);
  }
  const collectPrevLine = (li, pContOverride = null, { fromDisappearedContainer = false } = {}) => {
    if (inspectedPrevLines.has(li)) return;
    inspectedPrevLines.add(li);
    const trimmed = String(prevStructureIndex.lines[li] || '').trim();
    if (!trimmed) return;
    const pCont = pContOverride || findLineStructuralContainer(prevText, prevStructureIndex, li);
    if (
      pCont &&
      pCont.instanceId &&
      (li === pCont.startLine || li === pCont.endLine) &&
      !currContainersAtHunk.has(pCont.instanceId) &&
      !renamedPrevContainers.has(pCont.instanceId)
    ) {
      renamedPrevContainers.set(pCont.instanceId, pCont);
    }
    const pScopeId = pCont?.instanceId || '';
    const pStartLine = pCont ? pCont.startLine : 0;
    const pEndLine = pCont ? pCont.endLine : prevStructureIndex.lines.length - 1;
    const pEncTag = pCont?.enclosingTag || '';
    const pStats = prevStructureIndex.getContainerStats(pStartLine, pEndLine, pEncTag);

    if (pStats.status !== 'indexed' || currMsgFields.unindexedScopes.has(pScopeId)) {
      const g = getOrCreateGroup(pCont, null, null, null, null, false);
      g.unindexed = true;
      return;
    }

    const fid = prevStructureIndex.getLineFieldId(li, pEncTag);
    if (!fid) {
      if (!fromDisappearedContainer && !isPureStructuralDelimiterLine(trimmed)) {
        const hdr = extractOwnerHeaderInfo(trimmed);
        if (hdr && currMsgFields.ownersByScope.get(pScopeId)?.has(hdr.key)) return;
        const ow = pStats.lineOwner.get(li) || null;
        const owDisplay = ow ? pStats.ownerDisplayByKey.get(ow) || ow : null;
        const ss = ow ? pStats.getLineSubScope(li) || null : null;
        const subObj = pStats.lineSubSection.get(li);
        const nKey = `${pScopeId}\0${ow || ''}\0${ss || ''}`;
        let bucket = prevNarrativeByScope.get(nKey);
        if (!bucket) {
          bucket = {
            pCont,
            ow,
            owDisplay,
            ss,
            subDisplay: subObj?.display || null,
            lines: [],
          };
          prevNarrativeByScope.set(nKey, bucket);
        }
        bucket.lines.push(trimmed);
      }
      return;
    }
    const spec = describeFieldAtLine(li, fid, pStats, pStartLine).canonicalSuffix;
    const ow = pStats.lineOwner.get(li) || null;
    const owDisplay = ow ? pStats.ownerDisplayByKey.get(ow) || ow : null;
    const ss = ow ? pStats.getLineSubScope(li) || null : null;
    const subObj = pStats.lineSubSection.get(li);
    const baseCountKey = `${pScopeId}\0${ow || ''}\0${ss || ''}\0${fid}`;
    const migKey = `${ow || ''}\0${ss || ''}\0${fid}`;
    const prevLogicalCount = prevMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
    const currLogicalCount = currMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
    const cardinalityChanged =
      (prevLogicalCount > 1 || currLogicalCount > 1) && currLogicalCount !== prevLogicalCount;
    const equalCardShifted =
      prevLogicalCount > 1 &&
      currLogicalCount === prevLogicalCount &&
      isDuplicateBaseKeyShifted(
        prevStructureIndex,
        currStructureIndex,
        prevMsgFields,
        currMsgFields,
        baseCountKey
      );
    const duplicateShifted = cardinalityChanged || equalCardShifted;

    // Duplicate-field contraction/expansion or equal-cardinality shift changes occurrence ordinals
    // (`occ2 -> occ1`), so an existing `occ1` key in `curr` does NOT prove the historical `occ1`
    // field survived: retire all prior occurrence keys (H1-R49, H1-R54).
    if (!duplicateShifted && currMsgFields.scopedSpecs.has(`${pScopeId}\0${spec}`)) return;

    const containerDisappearedInCurr = Boolean(pScopeId) && !currScopeIds.has(pScopeId);
    if (containerDisappearedInCurr) {
      disappearedContainerCandidatesByMigKey.set(
        migKey,
        (disappearedContainerCandidatesByMigKey.get(migKey) || 0) + 1
      );
    }

    pendingCandidates.push({
      pCont,
      pScopeId,
      fid,
      spec,
      ow,
      owDisplay,
      ss,
      subDisplay: subObj?.display || null,
      trimmed,
      baseCountKey,
      migKey,
      prevLogicalCount,
      currLogicalCount,
      duplicateShifted,
      fromDisappearedContainer,
      containerDisappearedInCurr,
    });
  };

  for (let li = aStartLine; li <= aEndLine; li++) {
    collectPrevLine(li);
  }

  // If the modified hunk renamed or removed a structural container boundary (e.g. `<box id="A">`
  // -> `<box id="B">` while inner `HP: 10` lines stayed textually unchanged), also inspect the
  // container's interior lines so all obsolete fields under `box[id=a]` are invalidated (H1-R38).
  for (const pCont of renamedPrevContainers.values()) {
    if (currScopeIds.has(pCont.instanceId)) continue;
    const endCap = Math.min(prevStructureIndex.lines.length - 1, pCont.endLine);
    for (let li = pCont.startLine; li <= endCap; li++) {
      collectPrevLine(li, null, { fromDisappearedContainer: true });
    }
  }

  for (const cand of pendingCandidates) {
    const {
      pCont,
      pScopeId,
      fid,
      spec,
      ow,
      owDisplay,
      ss,
      subDisplay,
      trimmed,
      baseCountKey,
      migKey,
      prevLogicalCount,
      currLogicalCount,
      duplicateShifted,
      fromDisappearedContainer,
      containerDisappearedInCurr,
    } = cand;
    // Suppress model-visible removal notices (while still retiring old ledger keys) ONLY when:
    // 1. Logical field count in the same scope did not shrink (canonical key migration or
    //    equal-cardinality duplicate shift, H1-R44, H1-R54), OR
    // 2. Unambiguous one-to-one container unwrap/rename migration into a net-new field occurrence
    //    with compatible `(owner, subScope, fid)` and valid ancestor/new-container target (H1-R52, H1-R55, H1-R59).
    const disappearedCountForMig = disappearedContainerCandidatesByMigKey.get(migKey) || 0;
    const hunkTargets = hunkNetNewEntriesByMigKey.get(migKey) || [];
    const msgTargets = msgNetNewEntriesByMigKey.get(migKey) || [];
    const totalHunkNetNew = hunkTargets.reduce((sum, t) => sum + t.netAdded, 0);
    const validHunkNetNew = hunkTargets.reduce(
      (sum, t) => sum + (isValidUnwrapOrRenameTarget(pCont, t.scopeId) ? t.netAdded : 0),
      0
    );
    const totalMsgNetNew = msgTargets.reduce((sum, t) => sum + t.netAdded, 0);
    const validMsgNetNewMatch = msgTargets.some(
      (t) => isValidUnwrapOrRenameTarget(pCont, t.scopeId) && t.trimmedSet.has(trimmed)
    );
    const unwrappedOneToOne =
      containerDisappearedInCurr &&
      disappearedCountForMig === 1 &&
      ((totalHunkNetNew === 1 && validHunkNetNew === 1) ||
        (fromDisappearedContainer && totalMsgNetNew === 1 && validMsgNetNewMatch));
    const suppressNotice =
      (!fromDisappearedContainer && currLogicalCount >= prevLogicalCount && currLogicalCount > 0) ||
      unwrappedOneToOne;
    const g = getOrCreateGroup(pCont, ow, owDisplay, ss, subDisplay, suppressNotice);

    let contSet = containerDeletedSpecSets.get(pScopeId);
    if (!contSet) {
      contSet = new Set();
      containerDeletedSpecSets.set(pScopeId, contSet);
    }
    if (duplicateShifted) {
      if (!g.retiredBaseKeys.has(baseCountKey)) {
        g.retiredBaseKeys.add(baseCountKey);
        for (const sp of prevMsgFields.specsByBaseKey.get(baseCountKey) || [spec]) {
          if (!contSet.has(sp)) {
            if (contSet.size >= 64) {
              containerOverflowSet.add(pScopeId);
            } else {
              contSet.add(sp);
            }
          }
          if (!g.deletedSpecs.has(sp)) {
            if (g.deletedSpecs.size >= 64 || containerOverflowSet.has(pScopeId)) {
              g.overflow = true;
            } else {
              g.deletedSpecs.add(sp);
            }
          }
          if (g.overflow && containerOverflowSet.has(pScopeId)) break;
        }
      }
    } else {
      if (!contSet.has(spec)) {
        if (contSet.size >= 64) {
          containerOverflowSet.add(pScopeId);
        } else {
          contSet.add(spec);
        }
      }
      if (!g.deletedSpecs.has(spec)) {
        if (g.deletedSpecs.size >= 64 || containerOverflowSet.has(pScopeId)) {
          g.overflow = true;
        } else {
          g.deletedSpecs.add(spec);
        }
      }
    }
    if (!suppressNotice) {
      const netDeletedCap = Math.max(0, prevLogicalCount - currLogicalCount);
      const rawDisplayName = extractFieldDisplayName(trimmed, fid);
      let displayName = rawDisplayName;
      const isPartialRepeatedDeletion = prevLogicalCount > 1 && currLogicalCount > 0;
      if (isPartialRepeatedDeletion) {
        const siblingLines = (currMsgFields.linesByBaseKey.get(baseCountKey) || []).map((x) => x.trimmed);
        const repExcerpt = buildDistinguishingLineExcerpt(trimmed, siblingLines);
        displayName = `${rawDisplayName} (${repExcerpt})`;
        if (siblingLines.includes(trimmed)) {
          g.removedNarrativeAmbiguous = true;
        }
      }
      if (netDeletedCap > 0) {
        g.hunkDeletedLinesByBaseKey.set(
          baseCountKey,
          (g.hunkDeletedLinesByBaseKey.get(baseCountKey) || 0) + 1
        );
        g.netDeletedCapByBaseKey.set(baseCountKey, netDeletedCap);
        let meta = g.claimMetaByBaseKey.get(baseCountKey);
        if (!meta) {
          meta = {
            fid,
            displayName,
            repeatedDisplayNames: isPartialRepeatedDeletion ? [displayName] : null,
            containerDisappearedInCurr,
          };
          g.claimMetaByBaseKey.set(baseCountKey, meta);
        } else if (isPartialRepeatedDeletion) {
          if (!Array.isArray(meta.repeatedDisplayNames)) meta.repeatedDisplayNames = [meta.displayName];
          if (!meta.repeatedDisplayNames.includes(displayName) && meta.repeatedDisplayNames.length < 12) {
            meta.repeatedDisplayNames.push(displayName);
          }
        }
      }
      const nameKey = isPartialRepeatedDeletion ? `${fid}\0${displayName}` : fid;
      if (!g.removedFieldNamesSet.has(nameKey)) {
        g.removedFieldNamesSet.add(nameKey);
        if (g.removedFieldNames.length < 12) {
          g.removedFieldNames.push(displayName);
        }
      }
    }
  }

  // Reconcile mixed narrative edits + deletions inside modified hunks (e.g. record #35 edited AND
  // adjacent record #36 deleted in the same hunk, H2-R8).
  for (const [nKey, bucket] of prevNarrativeByScope.entries()) {
    const afterLines = currNarrativeByScope.get(nKey) || [];
    const afterBag = new Map();
    for (const al of afterLines) afterBag.set(al, (afterBag.get(al) || 0) + 1);
    const remBefore = [];
    for (const bl of bucket.lines) {
      const cnt = afterBag.get(bl) || 0;
      if (cnt > 0) {
        afterBag.set(bl, cnt - 1);
      } else {
        remBefore.push(bl);
      }
    }
    const remAfter = [];
    for (const [al, cnt] of afterBag.entries()) {
      for (let k = 0; k < cnt; k++) remAfter.push(al);
    }
    if (remBefore.length <= remAfter.length) continue;

    // Pair up `remAfter.length` edited lines greedily by leading ID/token similarity; any remaining
    // unmatched `remBefore` lines are genuinely deleted narrative lines (and ties mark ambiguity).
    const usedBefore = new Set();
    let pairingAmbiguous = false;
    for (const al of remAfter) {
      let bestScore = -1;
      let bestIndices = [];
      for (let bi = 0; bi < remBefore.length; bi++) {
        if (usedBefore.has(bi)) continue;
        const sc = narrativeLineSimilarity(remBefore[bi], al);
        if (sc > bestScore) {
          bestScore = sc;
          bestIndices = [bi];
        } else if (sc === bestScore) {
          bestIndices.push(bi);
        }
      }
      if (bestIndices.length > 1) pairingAmbiguous = true;
      if (bestIndices.length >= 1) usedBefore.add(bestIndices[0]);
    }
    const deletedNarr = [];
    for (let bi = 0; bi < remBefore.length; bi++) {
      if (!usedBefore.has(bi)) deletedNarr.push(remBefore[bi]);
    }
    if (deletedNarr.length === 0) continue;
    const g = getOrCreateGroup(
      bucket.pCont,
      bucket.ow,
      bucket.owDisplay,
      bucket.ss,
      bucket.subDisplay,
      false
    );
    if (pairingAmbiguous) g.removedNarrativeAmbiguous = true;
    for (const dl of deletedNarr) {
      g.removedNarrativeTotalCount += 1;
      if (g.removedNarrativeLines.length < 12) {
        g.removedNarrativeLines.push(buildDistinguishingLineExcerpt(dl, currMsgFields.trimmedLines));
      }
      if (currMsgFields.trimmedLines.has(dl)) {
        g.removedNarrativeAmbiguous = true;
      }
    }
  }

  const scopes = [];
  for (const g of groupsByScope.values()) {
    const isOverflow = g.overflow || containerOverflowSet.has(g.pScopeId);
    const hasNarrativeDel = g.removedNarrativeLines.length > 0 || g.removedNarrativeTotalCount > 0;
    if (!g.unindexed && !isOverflow && g.deletedSpecs.size === 0 && !hasNarrativeDel) continue;
    const removedOwners = g.ownerKey ? [{ key: g.ownerKey, display: g.ownerDisplay || g.ownerKey }] : [];
    let confirmedDeletedTotal = 0;
    const deletionClaims = [];
    for (const [bk, seenLines] of g.hunkDeletedLinesByBaseKey.entries()) {
      const cap = g.netDeletedCapByBaseKey.get(bk) || 0;
      const meta = g.claimMetaByBaseKey.get(bk);
      const currHunkCnt = meta?.containerDisappearedInCurr
        ? 0
        : currHunkLinesByBaseKey.get(bk)?.count || 0;
      const localNetDel = Math.max(0, seenLines - currHunkCnt);
      confirmedDeletedTotal += Math.min(seenLines, cap);
      if (meta && cap > 0) {
        deletionClaims.push({
          baseCountKey: bk,
          fid: meta.fid,
          displayName: meta.displayName,
          ...(Array.isArray(meta.repeatedDisplayNames) ? { repeatedDisplayNames: meta.repeatedDisplayNames } : {}),
          localNetDel,
          prevHunkCount: seenLines,
          msgNetDelCap: cap,
          allocated: 0,
        });
      }
    }
    scopes.push({
      enclosingTag: g.enclosingTag,
      enclosingHeading: g.enclosingHeading,
      containerInstanceId: g.containerInstanceId,
      explicitRootScope: g.explicitRootScope,
      ancestorContainerIds: g.ancestorContainerIds,
      containerDisplayPath: g.containerDisplayPath,
      ownerDisplayLabel: g.ownerDisplay || null,
      subSectionDisplayLabel: g.subDisplay || null,
      removedOwners,
      removedSubScopes: g.subScope ? [g.subScope] : null,
      hasUnownedDeletedField: !g.ownerKey,
      hasUnscopedDeletedField: !g.subScope,
      ...(g.suppressRemovalNotice ? { suppressRemovalNotice: true } : {}),
      removedFieldSpecs: g.unindexed ? null : g.deletedSpecs.size > 0 ? [...g.deletedSpecs] : null,
      removedFieldNames: g.removedFieldNames.length > 0 ? g.removedFieldNames : null,
      removedFieldTotalCount: confirmedDeletedTotal,
      ...(hasNarrativeDel
        ? {
            removedNarrativeLines: g.removedNarrativeLines,
            removedNarrativeTotalCount: g.removedNarrativeTotalCount,
            ...(g.removedNarrativeAmbiguous ? { removedNarrativeAmbiguous: true } : {}),
          }
        : {}),
      removedFieldCoverage: g.unindexed ? 'unknown' : isOverflow ? 'overflow' : 'complete',
      ...(deletionClaims.length > 0 ? { _deletionClaims: deletionClaims, _sawOtherNonFieldRemoval: hasNarrativeDel } : {}),
    });
  }

  if (scopes.length === 0) return null;
  if (scopes.length === 1) return scopes[0];
  return {
    ...scopes[0],
    extraScopes: scopes.slice(1),
  };
}

/**
 * When an `added` hunk introduces a new container wrapper around previously unchanged lines
 * (e.g. root `HP: 10` wrapped into `<box id="B">\nHP: 10\n</box>`), detect the wrapped fields'
 * original `prev` scope (including explicit root scope) so prior ledger refs are invalidated
 * without emitting a spurious deletion notice (H1-R38).
 */
function inspectAddedContainerScopeMigration(
  prevText,
  prevStructureIndex,
  currText,
  currStructureIndex,
  thOrList,
  allTextHunks = null
) {
  if (!prevStructureIndex || !currStructureIndex) return null;
  const targetHunks = Array.isArray(thOrList) ? thOrList : thOrList ? [thOrList] : [];
  if (targetHunks.length === 0) return null;

  const newContainers = [];
  const seenIds = new Set();
  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const groupsByScope = new Map();
  const getOrCreateScopeGroup = (pCont) => {
    const pScopeId = pCont?.instanceId || '';
    let g = groupsByScope.get(pScopeId);
    if (!g) {
      g = {
        containerInstanceId: pCont?.instanceId || null,
        explicitRootScope: !pCont,
        ancestorContainerIds: pCont?.ancestorInstanceIds || null,
        enclosingTag: pCont?.enclosingTag || null,
        enclosingHeading: pCont?.enclosingHeading || null,
        containerDisplayPath: pCont?.displayPath || null,
        deletedSpecs: new Set(),
        retiredBaseKeys: new Set(),
        overflow: false,
        unindexed: false,
      };
      groupsByScope.set(pScopeId, g);
    }
    return g;
  };

  for (const th of targetHunks) {
    if (!th) continue;
    const bStartLine = Number.isInteger(th.bLineStart) ? Math.max(0, th.bLineStart) : 0;
    const bEndLineExcl = Number.isInteger(th.bLineEnd) ? Math.max(bStartLine, th.bLineEnd) : bStartLine;
    const bEndLine = Math.min(currStructureIndex.lines.length - 1, bEndLineExcl - 1);
    if (bStartLine > bEndLine) continue;

    for (let li = bStartLine; li <= bEndLine; li++) {
      const cCont = findLineStructuralContainer(currText, currStructureIndex, li);
      if (cCont && cCont.startLine === li && cCont.instanceId && !seenIds.has(cCont.instanceId)) {
        seenIds.add(cCont.instanceId);
        newContainers.push(cCont);
      }
      // Also retire shifted repeated-field occurrence keys when an added/modified line expands or
      // shifts duplicate field correspondence (e.g. `Tag: A, B` -> `Tag: X, A, B` or
      // `Tag: A, B, C` -> `Tag: A, C, D`) (H1-R49, H1-R54, H1-R61).
      const cScopeId = cCont?.instanceId || '';
      const cStartLine = cCont ? cCont.startLine : 0;
      const cEndLine = cCont ? cCont.endLine : currStructureIndex.lines.length - 1;
      const cEncTag = cCont?.enclosingTag || '';
      const cStats = currStructureIndex.getContainerStats(cStartLine, cEndLine, cEncTag);
      if (cStats.status === 'indexed') {
        const fid = currStructureIndex.getLineFieldId(li, cEncTag);
        if (fid) {
          const ow = cStats.lineOwner.get(li) || '';
          const ss = ow ? cStats.getLineSubScope(li) || '' : '';
          const baseKey = `${cScopeId}\0${ow}\0${ss}\0${fid}`;
          const prevCnt = prevMsgFields.fieldBaseCounts.get(baseKey) || 0;
          const currCnt = currMsgFields.fieldBaseCounts.get(baseKey) || 0;
          const shouldRetireDup =
            (prevCnt >= 1 && currCnt > prevCnt && currCnt > 1) ||
            (th.changeKind === 'added' && prevCnt > 1 && currCnt > 1) ||
            (prevCnt > 1 &&
              currCnt === prevCnt &&
              isDuplicateBaseKeyShifted(
                prevStructureIndex,
                currStructureIndex,
                prevMsgFields,
                currMsgFields,
                baseKey
              ));
          if (shouldRetireDup) {
            const prevSpecs = prevMsgFields.specsByBaseKey.get(baseKey);
            if (prevSpecs && prevSpecs.size > 0) {
              const g = getOrCreateScopeGroup(cCont);
              if (!g.retiredBaseKeys.has(baseKey)) {
                g.retiredBaseKeys.add(baseKey);
                for (const sp of prevSpecs) {
                  if (!g.deletedSpecs.has(sp)) {
                    if (g.deletedSpecs.size >= 64) {
                      g.overflow = true;
                      break;
                    }
                    g.deletedSpecs.add(sp);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Derive exact previous-line correspondence from `allTextHunks` (no fixed `+4` scan limit!)
  // so wrapping unchanged interior lines after arbitrarily many replaced/removed preceding lines
  // always invalidates obsolete root/container refs (H1-R56, H1-R60).
  const prevLineCount = prevStructureIndex.lines.length;
  const hunksForMap =
    Array.isArray(allTextHunks) && allTextHunks.length > 0 ? allTextHunks : targetHunks;
  const mapCurrLineToPrevLines = (ci) => {
    let delta = 0;
    for (const h of hunksForMap) {
      const aS = Number.isInteger(h.aLineStart) ? h.aLineStart : 0;
      const aE = Number.isInteger(h.aLineEnd) ? h.aLineEnd : aS;
      const bS = Number.isInteger(h.bLineStart) ? h.bLineStart : 0;
      const bE = Number.isInteger(h.bLineEnd) ? h.bLineEnd : bS;
      if (ci < bS) {
        const pli = ci + delta;
        return pli >= 0 && pli < prevLineCount ? [pli] : [];
      }
      if (ci < bE) {
        const out = [];
        const endCap = Math.min(prevLineCount, aE);
        for (let pli = Math.max(0, aS); pli < endCap; pli++) out.push(pli);
        return out;
      }
      delta = aE - bE;
    }
    const pli = ci + delta;
    return pli >= 0 && pli < prevLineCount ? [pli] : [];
  };

  for (const cCont of newContainers) {
    const cEndCap = Math.min(currStructureIndex.lines.length - 1, cCont.endLine);
    // Include `cEndCap` for Markdown headings (whose final content line IS `endLine`, H1-R47);
    // XML closing tags (`</box>`) naturally produce no field match in `prev`.
    const lastInteriorLine = cCont.enclosingTag ? cEndCap - 1 : cEndCap;
    const seenPrevLines = new Set();
    for (let ci = cCont.startLine + 1; ci <= lastInteriorLine; ci++) {
      const cTrim = String(currStructureIndex.lines[ci] || '').trim();
      if (!cTrim) continue;
      const prevCandidates = mapCurrLineToPrevLines(ci);
      for (const pli of prevCandidates) {
        if (seenPrevLines.has(pli)) continue;
        const pTrim = String(prevStructureIndex.lines[pli] || '').trim();
        if (!pTrim || pTrim !== cTrim) continue;
        seenPrevLines.add(pli);
        const pCont = findLineStructuralContainer(prevText, prevStructureIndex, pli);
        const pScopeId = pCont?.instanceId || '';
        if (pScopeId === cCont.instanceId) continue;

        const pStartLine = pCont ? pCont.startLine : 0;
        const pEndLine = pCont ? pCont.endLine : prevStructureIndex.lines.length - 1;
        const pEncTag = pCont?.enclosingTag || '';
        const pStats = prevStructureIndex.getContainerStats(pStartLine, pEndLine, pEncTag);

        const g = getOrCreateScopeGroup(pCont);

        if (pStats.status !== 'indexed') {
          g.unindexed = true;
          continue;
        }
        const fid = prevStructureIndex.getLineFieldId(pli, pEncTag);
        if (!fid) continue;
        const spec = describeFieldAtLine(pli, fid, pStats, pStartLine).canonicalSuffix;
        if (!g.deletedSpecs.has(spec)) {
          if (g.deletedSpecs.size >= 64) g.overflow = true;
          else g.deletedSpecs.add(spec);
        }
      }
    }
  }

  const scopes = [];
  for (const g of groupsByScope.values()) {
    if (!g.unindexed && !g.overflow && g.deletedSpecs.size === 0) continue;
    scopes.push({
      enclosingTag: g.enclosingTag,
      enclosingHeading: g.enclosingHeading,
      containerInstanceId: g.containerInstanceId,
      explicitRootScope: g.explicitRootScope,
      ancestorContainerIds: g.ancestorContainerIds,
      containerDisplayPath: g.containerDisplayPath,
      removedOwners: [],
      removedSubScopes: null,
      removedFieldSpecs: g.unindexed ? null : g.deletedSpecs.size > 0 ? [...g.deletedSpecs] : null,
      removedFieldNames: null,
      removedFieldTotalCount: g.deletedSpecs.size,
      removedFieldCoverage: g.unindexed ? 'unknown' : g.overflow ? 'overflow' : 'complete',
      suppressRemovalNotice: true,
    });
  }

  if (scopes.length === 0) return null;
  if (scopes.length === 1) return scopes[0];
  return { ...scopes[0], extraScopes: scopes.slice(1) };
}

function getNormalizedMemo(msg) {
  return typeof msg?.memo === 'string' && msg.memo.trim() ? msg.memo.trim() : '';
}

function hasConflictingMemo(pm, cm) {
  const pMemo = getNormalizedMemo(pm);
  const cMemo = getNormalizedMemo(cm);
  return Boolean(pMemo && cMemo && pMemo !== cMemo);
}

function diceOverlap(aSet, bSet) {
  if (!aSet || !bSet || aSet.size === 0 || bSet.size === 0) return 0;
  let shared = 0;
  for (const item of aSet) {
    if (bSet.has(item)) shared += 1;
  }
  return (2 * shared) / (aSet.size + bSet.size);
}

function multisetLineDice(aCounts, aTotal, bCounts, bTotal) {
  if (!aCounts || !bCounts || aTotal === 0 || bTotal === 0) return 0;
  let shared = 0;
  const [smaller, larger] = aCounts.size <= bCounts.size ? [aCounts, bCounts] : [bCounts, aCounts];
  for (const [line, cnt] of smaller.entries()) {
    const other = larger.get(line);
    if (other) shared += cnt < other ? cnt : other;
  }
  return (2 * shared) / (aTotal + bTotal);
}

const STRONG_XML_IDENTITY_KEYS = ['id', 'name', 'key', 'char', 'character', 'entity', 'slot'];

/**
 * Skip leading XML prolog constructs across line boundaries: whitespace, comments (`<!-- ... -->`),
 * processing instructions (`<? ... ?>`), and DOCTYPE declarations including `[ ... ]` internal
 * subsets with quoted strings and nested comments/PIs (H1-R53, H1-R58, H1-R63).
 */
function skipXmlPrologOffset(text) {
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    while (pos < len && /\s/.test(text[pos])) pos += 1;
    if (pos >= len) break;
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end < 0) return len;
      pos = end + 3;
      continue;
    }
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      if (end < 0) return len;
      pos = end + 2;
      continue;
    }
    if (text[pos] === '<' && text[pos + 1] === '!' && /^<!DOCTYPE\b/i.test(text.slice(pos, pos + 10))) {
      let i = pos + 9;
      let bracketDepth = 0;
      let quote = null;
      let closed = false;
      while (i < len) {
        const ch = text[i];
        if (quote) {
          if (ch === quote) quote = null;
          i += 1;
          continue;
        }
        if (bracketDepth > 0) {
          if (text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i + 4);
            if (end < 0) return len;
            i = end + 3;
            continue;
          }
          if (text.startsWith('<?', i)) {
            const end = text.indexOf('?>', i + 2);
            if (end < 0) return len;
            i = end + 2;
            continue;
          }
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          i += 1;
          continue;
        }
        if (ch === '[') {
          bracketDepth += 1;
          i += 1;
          continue;
        }
        if (ch === ']' && bracketDepth > 0) {
          bracketDepth -= 1;
          i += 1;
          continue;
        }
        if (ch === '>' && bracketDepth === 0) {
          pos = i + 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return len;
      continue;
    }
    break;
  }
  return pos;
}

/**
 * Mask XML comments (`<!-- ... -->`), processing instructions (`<? ... ?>`), and CDATA sections
 * (`<![CDATA[ ... ]]>`) throughout a document body (preserving line breaks) so example tags or
 * headers inside comments never register as sibling entity identities (H1-R69).
 */
function stripXmlNonElementRegions(text) {
  let out = '';
  let i = 0;
  const len = text.length;
  const maskRegion = (endPos) => {
    for (let k = i; k < endPos; k++) {
      out += text.charCodeAt(k) === 10 ? '\n' : ' ';
    }
    i = endPos;
  };
  while (i < len) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      maskRegion(end >= 0 ? end + 3 : len);
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      maskRegion(end >= 0 ? end + 3 : len);
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      maskRegion(end >= 0 ? end + 2 : len);
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function extractPrimaryMessageIdentity(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;

  // 1. Primary outer XML opening tag carrying a strong structural identity attribute (`id`, `name`, `key`, etc.).
  //    Consume leading XML declarations (`<?xml ...?>`), DOCTYPE (including `[...]` internal subsets),
  //    and comments (`<!-- ... -->`) across line boundaries (H1-R53, H1-R58, H1-R63), strip non-element
  //    comment/PI/CDATA regions throughout the body (H1-R69), and do NOT return early so we also collect
  //    any single-owner entity header (H1-R43).
  let xmlIdentity = null;
  const fullText = lines.join('\n');
  const contentOffset = skipXmlPrologOffset(fullText);
  const restAfterProlog = stripXmlNonElementRegions(fullText.slice(contentOffset));
  const cleanedBodyLines = restAfterProlog.split('\n').map((l) => l.trim());
  const firstOpen = restAfterProlog.match(/^<([A-Za-z가-힣_][\w가-힣.:-]*)(\s+[^<>]+)>/);
  if (firstOpen && !restAfterProlog.startsWith('</')) {
    const tag = firstOpen[1].toLowerCase();
    const attr = extractXmlAttrInfo(firstOpen[2], STRONG_XML_IDENTITY_KEYS);
    if (attr?.attrId) {
      const distinctIds = new Set([attr.attrId]);
      const afterFirstOpen = restAfterProlog.slice(firstOpen[0].length);
      const firstNewline = afterFirstOpen.indexOf('\n');
      const sameLineRest = firstNewline >= 0 ? afterFirstOpen.slice(0, firstNewline) : afterFirstOpen;
      if (sameLineRest) {
        const sameLineRe = /<([A-Za-z가-힣_][\w가-힣.:-]*)(\s+[^<>]+)>/g;
        let sm;
        while ((sm = sameLineRe.exec(sameLineRest)) !== null) {
          if (sm[1].toLowerCase() === tag) {
            const other = extractXmlAttrInfo(sm[2], STRONG_XML_IDENTITY_KEYS);
            if (other?.attrId) distinctIds.add(other.attrId);
          }
        }
      }
      let openEndRelLine = 0;
      for (let i = 0; i < firstOpen[0].length; i++) {
        if (firstOpen[0].charCodeAt(i) === 10) openEndRelLine += 1;
      }
      for (let i = openEndRelLine + 1; i < cleanedBodyLines.length; i++) {
        const line = cleanedBodyLines[i];
        if (!line) continue;
        const m = line.match(/^<([A-Za-z가-힣_][\w가-힣.:-]*)(\s+[^<>]+)>/);
        if (m && !line.startsWith('</') && m[1].toLowerCase() === tag) {
          const other = extractXmlAttrInfo(m[2], STRONG_XML_IDENTITY_KEYS);
          if (other?.attrId) distinctIds.add(other.attrId);
        }
      }
      if (distinctIds.size === 1) {
        const eqIdx = attr.attrId.indexOf('=');
        const attrKey = eqIdx >= 0 ? attr.attrId.slice(0, eqIdx) : 'id';
        const attrVal = eqIdx >= 0 ? attr.attrId.slice(eqIdx + 1) : attr.attrId;
        xmlIdentity = {
          tag,
          attrKey,
          attrVal,
          full: `xml:${tag}[${attr.attrId}]`,
        };
      }
    }
  }

  // 2. Single-owner entity header (`[Alice]` or `Name: Alice` / `이름: 앨리스`) near the top of the message.
  //    Deliberately excludes Markdown headings (`# Status - Day 1`) so evolving subtitles still align.
  let ownerIdentity = null;
  const entityOwners = new Set();
  let firstOwnerIdx = -1;
  for (let i = 0; i < cleanedBodyLines.length; i++) {
    const l = cleanedBodyLines[i];
    if (!l) continue;
    const isBracket = /^\[([^\[\]\r\n]{1,48})\]\s*:?\s*$/.test(l);
    const hdr = extractOwnerHeaderInfo(l);
    if (hdr && (isBracket || hdr.kind === 'named_field')) {
      entityOwners.add(hdr.key);
      if (firstOwnerIdx < 0) firstOwnerIdx = i;
    }
  }
  if (entityOwners.size === 1 && firstOwnerIdx >= 0 && firstOwnerIdx <= 2) {
    ownerIdentity = [...entityOwners][0];
  }

  if (!xmlIdentity && !ownerIdentity) return null;
  const comparableKey = ownerIdentity || xmlIdentity?.attrVal || null;
  const anchorKey = xmlIdentity ? xmlIdentity.full : `owner:${ownerIdentity}`;
  return {
    xmlIdentity,
    ownerIdentity,
    comparableKey,
    anchorKey,
  };
}

function extractMessageAlignFeatures(msg) {
  const text = String(msg?.content || '').trim();
  const allLines = text
    ? text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  // Resolve primary XML/owner identity from the FULL original message lines before applying
  // the 400-line similarity-feature cap so long leading XML comments/prologs never drop identity (H1-R65).
  const primaryIdentity = extractPrimaryMessageIdentity(allLines);
  const lines = allLines.slice(0, 400);
  const lineCounts = new Map();
  const xmlTags = new Set();
  let primaryTag = primaryIdentity?.xmlIdentity?.tag || '';
  const headings = new Set();
  const fieldKeys = new Set();

  for (const l of lines) {
    lineCounts.set(l, (lineCounts.get(l) || 0) + 1);
    const tagMatch = l.match(/^<([A-Za-z가-힣_][\w가-힣.-]*)(?:[\s>]|$)/);
    if (tagMatch && !l.startsWith('</')) {
      const t = tagMatch[1].toLowerCase();
      if (!primaryTag) primaryTag = t;
      xmlTags.add(t);
    }
    const headMatch = l.match(/^#{1,6}\s+(.+)$/);
    if (headMatch) {
      headings.add(headMatch[1].trim().toLowerCase());
    }
    const ownerMatch = l.match(/^\[([^\[\]]{1,40})\]$/);
    if (ownerMatch) {
      fieldKeys.add(`[${ownerMatch[1].trim().toLowerCase()}]`);
    } else {
      const keyMatch = l.match(/^(?:[-*•]\s*)?([A-Za-z가-힣_][\w가-힣\s-]{0,28})\s*[:=]/);
      if (keyMatch) {
        fieldKeys.add(keyMatch[1].trim().toLowerCase());
      }
    }
  }

  return {
    role: msg?.role || '',
    memo: getNormalizedMemo(msg),
    empty: !text,
    lineCounts,
    lineTotal: lines.length,
    xmlTags,
    primaryTag,
    primaryIdentity,
    headings,
    fieldKeys,
  };
}

function computeMessagePairScore(fa, fb) {
  if (!fa || !fb || fa.role !== fb.role) return -Infinity;
  if (fa.memo && fb.memo && fa.memo !== fb.memo) return -Infinity;
  if (fa.empty && fb.empty) return 1.0;
  if (fa.empty || fb.empty) return fa.memo && fa.memo === fb.memo ? 1.5 : -Infinity;

  // Reject conflicting primary structural identities across BOTH same-format (`<card id="Alice">` vs
  // `<card id="Bob">`) AND mixed-format (`<card id="Bob">` vs `<card>\nName: Alice`) cards (H1-R37, H1-R43).
  let identityBonus = 0;
  const idA = fa.primaryIdentity;
  const idB = fb.primaryIdentity;
  if (idA && idB) {
    if (idA.xmlIdentity && idB.xmlIdentity && idA.xmlIdentity.tag === idB.xmlIdentity.tag) {
      if (idA.xmlIdentity.full !== idB.xmlIdentity.full) return -Infinity;
      identityBonus = 1.2;
    }
    if (idA.ownerIdentity && idB.ownerIdentity) {
      if (idA.ownerIdentity !== idB.ownerIdentity) return -Infinity;
      identityBonus = 1.2;
    }
    if (identityBonus === 0 && idA.comparableKey && idB.comparableKey) {
      if (idA.comparableKey !== idB.comparableKey) return -Infinity;
      if (Boolean(idA.xmlIdentity) !== Boolean(idB.xmlIdentity)) {
        identityBonus = 1.2;
      }
    }
  }

  const lineSim = multisetLineDice(fa.lineCounts, fa.lineTotal, fb.lineCounts, fb.lineTotal);

  let tagBonus = 0;
  if (fa.xmlTags.size > 0 && fb.xmlTags.size > 0) {
    const tagSim = diceOverlap(fa.xmlTags, fb.xmlTags);
    if (tagSim > 0) {
      tagBonus = Math.max(0.65 * tagSim, fa.primaryTag && fa.primaryTag === fb.primaryTag ? 0.55 : 0);
    } else {
      tagBonus = -0.6;
    }
  }

  let headingBonus = 0;
  if (fa.headings.size > 0 && fb.headings.size > 0) {
    const headSim = diceOverlap(fa.headings, fb.headings);
    headingBonus = headSim > 0 ? 0.5 * headSim : -0.35;
  }

  let keyBonus = 0;
  if (fa.fieldKeys.size > 0 && fb.fieldKeys.size > 0) {
    const keySim = diceOverlap(fa.fieldKeys, fb.fieldKeys);
    if (keySim > 0) keyBonus = 0.4 * keySim;
  }

  const sameMemoBonus = fa.memo && fb.memo && fa.memo === fb.memo ? 1.0 : 0;
  return lineSim + tagBonus + headingBonus + keyBonus + sameMemoBonus + identityBonus;
}

const GAP_MIN_MATCH_SCORE = 0.3;
const GAP_AMBIGUITY_MARGIN = 0.06;

function solveGapMonotonicDp(gapM, gapN, scores, forbidA = -1, forbidB = -1) {
  const cols = gapN + 1;
  const dp = new Float64Array((gapM + 1) * cols);
  for (let a = gapM - 1; a >= 0; a--) {
    const rowOff = a * cols;
    const nextRowOff = (a + 1) * cols;
    for (let b = gapN - 1; b >= 0; b--) {
      let best = dp[nextRowOff + b];
      const skipB = dp[rowOff + b + 1];
      if (skipB > best) best = skipB;
      if (!(a === forbidA && b === forbidB)) {
        const s = scores[a * gapN + b];
        if (s >= GAP_MIN_MATCH_SCORE) {
          const diag = s + dp[nextRowOff + b + 1];
          if (diag > best) best = diag;
        }
      }
      dp[rowOff + b] = best;
    }
  }
  return dp;
}

/**
 * Align an unmatched gap `prevPrefix[pStart..pEnd)` vs `currPrefix[cStart..cEnd)` using
 * weighted monotonic DP with structural tag/heading/field bonuses, forbidding conflicting memos,
 * and rejecting ambiguous matches so uncertain replacements receive fresh `stableMessageId`s (H1-R34).
 */
function alignUnmatchedGap(prevPrefix, currPrefix, pStart, pEnd, cStart, cEnd, outPairs) {
  const gapM = pEnd - pStart;
  const gapN = cEnd - cStart;
  if (gapM === 0) {
    for (let j = cStart; j < cEnd; j++) outPairs.push({ kind: 'added', prevIdx: null, currIdx: j });
    return;
  }
  if (gapN === 0) {
    for (let i = pStart; i < pEnd; i++) outPairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
    return;
  }

  // Fallback cap for pathological massive unmatched gaps
  if (gapM * gapN > 2500) {
    for (let i = pStart; i < pEnd; i++) outPairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
    for (let j = cStart; j < cEnd; j++) outPairs.push({ kind: 'added', prevIdx: null, currIdx: j });
    return;
  }

  const prevFeats = [];
  for (let a = 0; a < gapM; a++) prevFeats.push(extractMessageAlignFeatures(prevPrefix[pStart + a]));
  const currFeats = [];
  for (let b = 0; b < gapN; b++) currFeats.push(extractMessageAlignFeatures(currPrefix[cStart + b]));

  // Reserve unique matching primary structural identity anchors (e.g. `<card id="Bob">` <-> `<card id="Bob">`)
  // BEFORE running similarity-based DP so two unrelated/mixed-format cards can never outvote a surviving
  // uniquely-identified entity (H1-R43).
  const prevIdCounts = new Map();
  const prevIdPos = new Map();
  for (let a = 0; a < gapM; a++) {
    const key = prevFeats[a].primaryIdentity?.anchorKey;
    if (!key) continue;
    const next = (prevIdCounts.get(key) || 0) + 1;
    prevIdCounts.set(key, next);
    if (next === 1) prevIdPos.set(key, a);
    else prevIdPos.delete(key);
  }
  const currIdCounts = new Map();
  const currIdPos = new Map();
  for (let b = 0; b < gapN; b++) {
    const key = currFeats[b].primaryIdentity?.anchorKey;
    if (!key) continue;
    const next = (currIdCounts.get(key) || 0) + 1;
    currIdCounts.set(key, next);
    if (next === 1) currIdPos.set(key, b);
    else currIdPos.delete(key);
  }
  const idCandPairs = [];
  for (let a = 0; a < gapM; a++) {
    const key = prevFeats[a].primaryIdentity?.anchorKey;
    if (!key || prevIdCounts.get(key) !== 1 || currIdCounts.get(key) !== 1) continue;
    const b = currIdPos.get(key);
    if (
      b !== undefined &&
      prevFeats[a].role === currFeats[b].role &&
      !hasConflictingMemo(prevPrefix[pStart + a], currPrefix[cStart + b]) &&
      computeMessagePairScore(prevFeats[a], currFeats[b]) !== -Infinity
    ) {
      idCandPairs.push({ a, b });
    }
  }
  if (idCandPairs.length > 0) {
    // LIS on `b`
    const tails = [];
    const prevLink = new Int32Array(idCandPairs.length).fill(-1);
    for (let k = 0; k < idCandPairs.length; k++) {
      const val = idCandPairs[k].b;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (idCandPairs[tails[mid]].b < val) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prevLink[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const chosenIdAnchors = [];
    let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
    while (cur >= 0) {
      chosenIdAnchors.push(idCandPairs[cur]);
      cur = prevLink[cur];
    }
    chosenIdAnchors.reverse();
    let subP = pStart;
    let subC = cStart;
    for (const anc of chosenIdAnchors) {
      const absP = pStart + anc.a;
      const absC = cStart + anc.b;
      if (subP < absP || subC < absC) {
        alignUnmatchedGap(prevPrefix, currPrefix, subP, absP, subC, absC, outPairs);
      }
      outPairs.push({ kind: 'modified', prevIdx: absP, currIdx: absC });
      subP = absP + 1;
      subC = absC + 1;
    }
    if (subP < pEnd || subC < cEnd) {
      alignUnmatchedGap(prevPrefix, currPrefix, subP, pEnd, subC, cEnd, outPairs);
    }
    return;
  }

  const scores = new Float64Array(gapM * gapN);
  for (let a = 0; a < gapM; a++) {
    for (let b = 0; b < gapN; b++) {
      scores[a * gapN + b] = computeMessagePairScore(prevFeats[a], currFeats[b]);
    }
  }

  const cols = gapN + 1;
  const dp = solveGapMonotonicDp(gapM, gapN, scores);
  const bestTotalScore = dp[0];

  // Recover optimal matched pairs monotonically
  const matched = [];
  let a = 0;
  let b = 0;
  while (a < gapM && b < gapN) {
    const s = scores[a * gapN + b];
    const curVal = dp[a * cols + b];
    const diagVal = s >= GAP_MIN_MATCH_SCORE ? s + dp[(a + 1) * cols + (b + 1)] : -Infinity;
    const skipAVal = dp[(a + 1) * cols + b];
    const skipBVal = dp[a * cols + (b + 1)];
    if (diagVal >= curVal - 1e-9 && diagVal >= skipAVal - 1e-9 && diagVal >= skipBVal - 1e-9) {
      matched.push({ a, b, score: s });
      a += 1;
      b += 1;
    } else if (skipAVal >= skipBVal) {
      a += 1;
    } else {
      b += 1;
    }
  }

  // Reject any match that is ambiguous (an alternative alignment excluding `(a, b)` achieves
  // within GAP_AMBIGUITY_MARGIN of `bestTotalScore`), across the ENTIRE supported gap range
  // without exempting duplicate memos (unique memos are already anchored beforehand, H1-R34, H1-R39).
  const confirmedMatches = [];
  for (const m of matched) {
    const altDp = solveGapMonotonicDp(gapM, gapN, scores, m.a, m.b);
    if (bestTotalScore - altDp[0] <= GAP_AMBIGUITY_MARGIN) {
      continue;
    }
    confirmedMatches.push(m);
  }

  // Emit removed / added / modified operations monotonically around confirmed matches
  let curA = 0;
  let curB = 0;
  for (const m of confirmedMatches) {
    while (curA < m.a) {
      outPairs.push({ kind: 'removed', prevIdx: pStart + curA, currIdx: null });
      curA += 1;
    }
    while (curB < m.b) {
      outPairs.push({ kind: 'added', prevIdx: null, currIdx: cStart + curB });
      curB += 1;
    }
    outPairs.push({ kind: 'modified', prevIdx: pStart + m.a, currIdx: cStart + m.b });
    curA = m.a + 1;
    curB = m.b + 1;
  }
  while (curA < gapM) {
    outPairs.push({ kind: 'removed', prevIdx: pStart + curA, currIdx: null });
    curA += 1;
  }
  while (curB < gapN) {
    outPairs.push({ kind: 'added', prevIdx: null, currIdx: cStart + curB });
    curB += 1;
  }
}

/**
 * Align two prefix message lists using:
 * 1. Top-priority unique identical `memo` anchors + exact-fingerprint anchors (never matching
 *    conflicting non-empty memos).
 * 2. Weighted monotonic gap DP across every unmatched span (handling 2..5+ simultaneous dynamic
 *    lorebook insertions, structural tag/heading bonuses, and fresh-ID demotion on ambiguity, H1-R34).
 */
function alignPrefixMessages(prevPrefix, currPrefix) {
  const m = prevPrefix.length;
  const n = currPrefix.length;

  const prevFps = prevPrefix.map(messageFingerprint);
  const currFps = currPrefix.map(messageFingerprint);
  const prevMemos = prevPrefix.map(getNormalizedMemo);
  const currMemos = currPrefix.map(getNormalizedMemo);

  const pairs = [];

  // Trim identical leading and trailing (fingerprint + memo) runs first
  let sP = 0;
  let sC = 0;
  while (sP < m && sC < n && prevFps[sP] === currFps[sC] && prevMemos[sP] === currMemos[sC]) {
    pairs.push({ kind: 'same', prevIdx: sP, currIdx: sC });
    sP += 1;
    sC += 1;
  }

  let eP = m;
  let eC = n;
  const trailingSame = [];
  while (
    eP > sP &&
    eC > sC &&
    prevFps[eP - 1] === currFps[eC - 1] &&
    prevMemos[eP - 1] === currMemos[eC - 1]
  ) {
    eP -= 1;
    eC -= 1;
    trailingSame.push({ kind: 'same', prevIdx: eP, currIdx: eC });
  }
  trailingSame.reverse();

  const midM = eP - sP;
  const midN = eC - sC;
  if (midM === 0 && midN === 0) {
    pairs.push(...trailingSame);
    return pairs;
  }

  // Count non-empty memos within the active middle range so unique identical memos get top-priority anchors
  const prevMemoCounts = new Map();
  for (let i = sP; i < eP; i++) {
    if (prevMemos[i]) prevMemoCounts.set(prevMemos[i], (prevMemoCounts.get(prevMemos[i]) || 0) + 1);
  }
  const currMemoCounts = new Map();
  for (let j = sC; j < eC; j++) {
    if (currMemos[j]) currMemoCounts.set(currMemos[j], (currMemoCounts.get(currMemos[j]) || 0) + 1);
  }

  const isUniqueMemoAnchor = (pi, cj) =>
    Boolean(
      prevMemos[pi] &&
        prevMemos[pi] === currMemos[cj] &&
        prevPrefix[pi]?.role === currPrefix[cj]?.role &&
        prevMemoCounts.get(prevMemos[pi]) === 1 &&
        currMemoCounts.get(currMemos[cj]) === 1
    );

  const lisOnCurrIdx = (candPairs) => {
    if (!Array.isArray(candPairs) || candPairs.length === 0) return [];
    const tails = [];
    const prevLink = new Int32Array(candPairs.length).fill(-1);
    for (let k = 0; k < candPairs.length; k++) {
      const val = candPairs[k].currIdx;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (candPairs[tails[mid]].currIdx < val) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prevLink[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const chosen = [];
    let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
    while (cur >= 0) {
      chosen.push(candPairs[cur]);
      cur = prevLink[cur];
    }
    chosen.reverse();
    return chosen;
  };

  const anchors = [];
  if (midM > 0 && midN > 0) {
    if (midM * midN <= 120_000) {
      // Exact lexicographic optimization maximizing (uniqueMemoCount, exactFpCount) using
      // Float64Array integer arithmetic (exact up to 2^53 - 1, H1-R40).
      const cols = midN + 1;
      const FP_WEIGHT = 1;
      const MEMO_WEIGHT = Math.max(midM, midN) + 1;
      const dp = new Float64Array((midM + 1) * cols);
      for (let i = midM - 1; i >= 0; i--) {
        const pi = sP + i;
        const rowOff = i * cols;
        const nextRowOff = (i + 1) * cols;
        for (let j = midN - 1; j >= 0; j--) {
          const cj = sC + j;
          let weight = 0;
          if (isUniqueMemoAnchor(pi, cj)) {
            weight = MEMO_WEIGHT;
          } else if (prevFps[pi] === currFps[cj] && !hasConflictingMemo(prevPrefix[pi], currPrefix[cj])) {
            weight = FP_WEIGHT;
          }
          let best = dp[nextRowOff + j];
          const skipC = dp[rowOff + j + 1];
          if (skipC > best) best = skipC;
          if (weight > 0) {
            const diag = weight + dp[nextRowOff + j + 1];
            if (diag > best) best = diag;
          }
          dp[rowOff + j] = best;
        }
      }

      let i = 0;
      let j = 0;
      while (i < midM && j < midN) {
        const pi = sP + i;
        const cj = sC + j;
        let weight = 0;
        let kind = null;
        if (isUniqueMemoAnchor(pi, cj)) {
          weight = MEMO_WEIGHT;
          kind = prevFps[pi] === currFps[cj] ? 'same' : 'modified';
        } else if (prevFps[pi] === currFps[cj] && !hasConflictingMemo(prevPrefix[pi], currPrefix[cj])) {
          weight = FP_WEIGHT;
          kind = 'same';
        }
        const curVal = dp[i * cols + j];
        if (weight > 0 && curVal === weight + dp[(i + 1) * cols + (j + 1)]) {
          anchors.push({ kind, prevIdx: pi, currIdx: cj });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
          i += 1;
        } else {
          j += 1;
        }
      }
    } else {
      // Large-chat O(k log k) two-stage priority LIS: lock maximum unique memo anchors FIRST,
      // then run unique exact-fp LIS inside each gap between chosen memo anchors (H1-R40).
      const currUniqueMemoPos = new Map();
      for (let j = sC; j < eC; j++) {
        if (currMemos[j] && currMemoCounts.get(currMemos[j]) === 1) {
          currUniqueMemoPos.set(currMemos[j], j);
        }
      }
      const memoCands = [];
      for (let i = sP; i < eP; i++) {
        if (prevMemos[i] && prevMemoCounts.get(prevMemos[i]) === 1 && currUniqueMemoPos.has(prevMemos[i])) {
          const cj = currUniqueMemoPos.get(prevMemos[i]);
          if (prevPrefix[i]?.role === currPrefix[cj]?.role) {
            memoCands.push({
              kind: prevFps[i] === currFps[cj] ? 'same' : 'modified',
              prevIdx: i,
              currIdx: cj,
            });
          }
        }
      }
      const chosenMemos = lisOnCurrIdx(memoCands);

      const prevFpCounts = new Map();
      for (let i = sP; i < eP; i++) prevFpCounts.set(prevFps[i], (prevFpCounts.get(prevFps[i]) || 0) + 1);
      const currFpCounts = new Map();
      const currUniqueFpPos = new Map();
      for (let j = sC; j < eC; j++) {
        const next = (currFpCounts.get(currFps[j]) || 0) + 1;
        currFpCounts.set(currFps[j], next);
        if (next === 1) currUniqueFpPos.set(currFps[j], j);
        else currUniqueFpPos.delete(currFps[j]);
      }

      const bounds = [
        { prevIdx: sP - 1, currIdx: sC - 1, isSentinel: true },
        ...chosenMemos,
        { prevIdx: eP, currIdx: eC, isSentinel: true },
      ];
      for (let bIdx = 0; bIdx < bounds.length - 1; bIdx++) {
        const left = bounds[bIdx];
        const right = bounds[bIdx + 1];
        const pLo = left.prevIdx + 1;
        const pHi = right.prevIdx;
        const cLo = left.currIdx + 1;
        const cHi = right.currIdx;
        if (pLo < pHi && cLo < cHi) {
          const fpCands = [];
          for (let i = pLo; i < pHi; i++) {
            if (prevFpCounts.get(prevFps[i]) === 1 && currUniqueFpPos.has(prevFps[i])) {
              const cj = currUniqueFpPos.get(prevFps[i]);
              if (cj >= cLo && cj < cHi && !hasConflictingMemo(prevPrefix[i], currPrefix[cj])) {
                fpCands.push({ kind: 'same', prevIdx: i, currIdx: cj });
              }
            }
          }
          if (fpCands.length > 0) {
            anchors.push(...lisOnCurrIdx(fpCands));
          }
        }
        if (!right.isSentinel) {
          anchors.push(right);
        }
      }
    }
  }

  // Align every unmatched gap between consecutive hard anchors
  let curP = sP;
  let curC = sC;
  for (const anc of anchors) {
    if (anc.prevIdx > curP || anc.currIdx > curC) {
      alignUnmatchedGap(prevPrefix, currPrefix, curP, anc.prevIdx, curC, anc.currIdx, pairs);
    }
    pairs.push(anc);
    curP = anc.prevIdx + 1;
    curC = anc.currIdx + 1;
  }
  if (eP > curP || eC > curC) {
    alignUnmatchedGap(prevPrefix, currPrefix, curP, eP, curC, eC, pairs);
  }

  pairs.push(...trailingSame);
  return pairs;
}

function hasDistinctLiveChatUuids(pm, cm, chatMessageIds) {
  if (!chatMessageIds || chatMessageIds.size === 0) return false;
  const pMemo = typeof pm?.memo === 'string' && chatMessageIds.has(pm.memo) ? pm.memo : '';
  const cMemo = typeof cm?.memo === 'string' && chatMessageIds.has(cm.memo) ? cm.memo : '';
  if (pMemo && cMemo && pMemo !== cMemo) return true;
  if (pMemo && !cMemo) return true;
  if (!pMemo && cMemo) return true;
  return false;
}

/**
 * Detect when new chat turn messages (`delta = 1..6`) were inserted immediately BEFORE a
 * trailing block of shifted non-chat/memory cards inside `prefixMessages` (e.g. when a `[Memory]`
 * card carries `removable: true` and sits after 2-3 Depth cards right ahead of `postMessages`).
 *
 * Returns `{ insertStart, insertEnd, tailLen, exactMatches }` or `null` when normal append-only
 * alignment applies.
 */
function detectInsertedSliceBeforeShiftedTail(prevPrefix, currPrefix, chatMessageIds = null) {
  const prev = Array.isArray(prevPrefix) ? prevPrefix : [];
  const curr = Array.isArray(currPrefix) ? currPrefix : [];
  const m = prev.length;
  const n = curr.length;
  const delta = n - m;
  if (delta < 1 || delta > 6 || m < 6) return null;

  // If the final message of prev stayed put at the exact same unshifted index in curr,
  // new turns were appended cleanly at the end — never a shifted interior insertion.
  if (messageFingerprint(prev[m - 1]) === messageFingerprint(curr[m - 1])) {
    return null;
  }

  const maxTail = Math.min(8, m - 2);
  for (let tailLen = maxTail; tailLen >= 2; tailLen--) {
    const start = m - tailLen;
    const pmStart = prev[start];
    const cmShiftedStart = curr[start + delta];
    if (!pmStart || !cmShiftedStart) continue;
    if (hasDistinctLiveChatUuids(pmStart, cmShiftedStart, chatMessageIds)) continue;

    const startPrevFp = messageFingerprint(pmStart);
    if (startPrevFp !== messageFingerprint(cmShiftedStart)) continue;
    if (curr[start] && startPrevFp === messageFingerprint(curr[start])) continue;

    let valid = true;
    let exactMatches = 0;
    let unshiftedMatches = 0;
    let totalExactChars = 0;
    let hasSystem = false;

    for (let k = 0; k < tailLen; k++) {
      const pm = prev[start + k];
      const cm = curr[start + delta + k];
      if (!pm || !cm || pm.role !== cm.role) {
        valid = false;
        break;
      }
      if (hasDistinctLiveChatUuids(pm, cm, chatMessageIds)) {
        valid = false;
        break;
      }
      const pmFp = messageFingerprint(pm);
      const cmFp = messageFingerprint(cm);
      if (curr[start + k] && pmFp === messageFingerprint(curr[start + k])) {
        unshiftedMatches += 1;
      }
      if (pmFp === cmFp) {
        exactMatches += 1;
        totalExactChars += String(pm.content || '').trim().length;
        if (pm.role === 'system') hasSystem = true;
      }
    }

    if (
      valid &&
      unshiftedMatches === 0 &&
      exactMatches >= 2 &&
      exactMatches >= Math.ceil(tailLen * 0.5) &&
      (hasSystem || totalExactChars >= 80)
    ) {
      return {
        insertStart: start,
        insertEnd: start + delta,
        tailLen,
        exactMatches,
      };
    }
  }

  return null;
}

const MUTABLE_STATUS_LINE_RE =
  /(?:^|\n)\s*(?:[-*•]\s*)?(?:Current\s+[\w\s]+Status|Status|State|HP|MP|SP|Mood|Location|Date|Time|Day|Turn)\s*[:=]|Lv\.\s*\d+\s*\(\s*\d+\s*\/\s*\d+\s*\)/i;

// Token-based thresholds (CJK/Korean-aware): ~18 tok ≈ 28-32 Korean chars / ~70 English chars;
// ~45 tok ≈ 75-85 Korean chars / ~175 English chars (while guarding mutable status lines).
const MIN_REORDER_BLOCK_TOKENS = 18;
const MIN_BASELINE_REF_BLOCK_TOKENS = 45;

function splitParagraphsPreserveTrim(text) {
  return String(text || '')
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Filter order-invariant re-ranked RAG/memory chunks and verbatim baseline re-activations out of
 * raw line-diff hunks for a frozen rolling memory slot:
 * 1. Any paragraph (>= 18 tok) or line (>= 18 tok) appearing verbatim in BOTH deleted
 *    (`beforeText`) and inserted (`afterText`) hunks of the same slot is a pure reorder (zero
 *    factual change, zero status-revert risk) -> strip 1-for-1.
 * 2. When `suppressRemovedFragments` is true (still-present `freeze_base_and_diff` slot), skip
 *    pure `removed`-only line fragments so generic "disabled" stubs never mislead the LLM.
 * 3. When `baseText` (the slot's frozen `#1 system` baseline) is provided, any surviving
 *    >= 45-tok non-status narrative block verbatim in `baseText` is emitted as a compact
 *    `baselineRef` pointer instead of re-sending hundreds of duplicate tokens.
 */
function filterReorderedFrozenTailHunks(
  rawHunks,
  currText,
  { baseText = '', slotNeg = 0, suppressRemovedFragments = false } = {}
) {
  const list = Array.isArray(rawHunks) ? rawHunks : [];
  if (list.length === 0) {
    return {
      hunks: [],
      baselineRefs: [],
      reorderedSavedChars: 0,
      reorderedSavedTokens: 0,
      baselineRefSavedChars: 0,
      baselineRefSavedTokens: 0,
      removedFragmentChars: 0,
    };
  }

  // Pass 1: Build multiset of deleted paragraphs & long lines from `beforeText`
  const delParaCounts = new Map();
  const delLineCounts = new Map();
  for (const h of list) {
    const before = String(h?.beforeText || '');
    if (!before) continue;
    for (const para of splitParagraphsPreserveTrim(before)) {
      if (estimateTokens(para) >= MIN_REORDER_BLOCK_TOKENS) {
        delParaCounts.set(para, (delParaCounts.get(para) || 0) + 1);
      }
    }
    for (const rawLine of before.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        delLineCounts.set(line, (delLineCounts.get(line) || 0) + 1);
      }
    }
  }

  // Build baseline verbatim lookup sets (>= 55-tok non-status narrative chunks in `#1 system`)
  const baseLongParas = new Set();
  const baseLongLines = new Set();
  if (typeof baseText === 'string' && estimateTokens(baseText) >= MIN_BASELINE_REF_BLOCK_TOKENS) {
    for (const para of splitParagraphsPreserveTrim(baseText)) {
      if (estimateTokens(para) >= MIN_BASELINE_REF_BLOCK_TOKENS && !MUTABLE_STATUS_LINE_RE.test(para)) {
        baseLongParas.add(para);
      }
    }
    for (const rawLine of baseText.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_BASELINE_REF_BLOCK_TOKENS && !MUTABLE_STATUS_LINE_RE.test(line)) {
        baseLongLines.add(line);
      }
    }
  }

  const filtered = [];
  const baselineRefs = [];
  const seenBaselineHashes = new Set();
  let reorderedSavedChars = 0;
  let reorderedSavedTokens = 0;
  let baselineRefSavedChars = 0;
  let baselineRefSavedTokens = 0;
  let removedFragmentChars = 0;

  const consumeParaFromDel = (para) => {
    const c = delParaCounts.get(para) || 0;
    if (c <= 0) return false;
    delParaCounts.set(para, c - 1);
    for (const rawLine of para.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        const lc = delLineCounts.get(line) || 0;
        if (lc > 0) delLineCounts.set(line, lc - 1);
      }
    }
    return true;
  };

  const recordBaselineRef = (block) => {
    const h = hashText(block);
    const tok = estimateTokens(block);
    if (!seenBaselineHashes.has(h)) {
      seenBaselineHashes.add(h);
      baselineRefs.push({
        slotNeg,
        hash: h,
        snippet: block.replace(/\s+/g, ' ').slice(0, 76),
        chars: block.length,
        tokens: tok,
      });
    }
    baselineRefSavedChars += block.length;
    baselineRefSavedTokens += tok;
  };

  for (const h of list) {
    if (h.changeKind === 'removed') {
      if (suppressRemovedFragments) {
        removedFragmentChars += String(h.beforeText || '').length;
        continue;
      }
      filtered.push(h);
      continue;
    }

    const after = String(h.afterText || '');
    if (!after.trim()) continue;

    const paras = splitParagraphsPreserveTrim(after);
    const keptParas = [];
    let strippedAny = false;

    for (const para of paras) {
      const paraTok = estimateTokens(para);
      if (paraTok >= MIN_REORDER_BLOCK_TOKENS && consumeParaFromDel(para)) {
        reorderedSavedChars += para.length;
        reorderedSavedTokens += paraTok;
        strippedAny = true;
        continue;
      }
      if (paraTok >= MIN_BASELINE_REF_BLOCK_TOKENS && baseLongParas.has(para)) {
        recordBaselineRef(para);
        strippedAny = true;
        continue;
      }

      // Check individual lines inside this paragraph
      const lines = para.split('\n');
      const keptLines = [];
      let strippedLineInPara = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const lineTok = estimateTokens(line);
        if (lineTok >= MIN_REORDER_BLOCK_TOKENS && (delLineCounts.get(line) || 0) > 0) {
          delLineCounts.set(line, delLineCounts.get(line) - 1);
          reorderedSavedChars += line.length;
          reorderedSavedTokens += lineTok;
          strippedLineInPara = true;
          strippedAny = true;
          continue;
        }
        if (lineTok >= MIN_BASELINE_REF_BLOCK_TOKENS && baseLongLines.has(line)) {
          recordBaselineRef(line);
          strippedLineInPara = true;
          strippedAny = true;
          continue;
        }
        keptLines.push(rawLine);
      }

      if (strippedLineInPara) {
        const joined = keptLines.join('\n').trim();
        if (joined) keptParas.push(joined);
      } else {
        keptParas.push(para);
      }
    }

    if (!strippedAny) {
      filtered.push(h);
      continue;
    }

    const nextAfter = keptParas.join('\n\n').trim();
    if (!nextAfter) continue;

    filtered.push({
      ...h,
      afterText: nextAfter,
      // When reordered/baseline text was stripped, clear redundant moved beforeText so
      // `changedChars` reflects only the genuinely new/changed text!
      beforeText: h.changeKind === 'added' ? '' : String(h.beforeText || '').slice(0, nextAfter.length),
      compactCombined: true,
    });
  }

  return {
    hunks: filtered,
    baselineRefs,
    reorderedSavedChars,
    reorderedSavedTokens,
    baselineRefSavedChars,
    baselineRefSavedTokens,
    removedFragmentChars,
  };
}

/**
 * Extract all prefix diff hunks between previous raw messages and current raw messages,
 * with L0..L4 candidate boundaries and zero-cost structural source hints.
 * @param {RisuMessage[]} prevRawMessages
 * @param {RisuMessage[]} currRawMessages
 * @param {Record<string, any>} [options]
 * @returns {DiffSummary}
 */
function extractPrefixDiff(prevRawMessages, currRawMessages, options = {}) {
  const chatMessageIds = options.chatMessageIds || new Set();
  const lorebookHints = options.lorebookHints || [];
  const frontTrimmedIds = options.frontTrimmedIds || new Set();
  const chatMeta = options.chatMeta || null;
  const prevChatMeta = options.prevChatMeta !== undefined ? options.prevChatMeta : null;
  const postCountOverride =
    Number.isInteger(options.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : null;
  const isSlidingWindow = frontTrimmedIds.size > 0;

  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.prevPreChatSplitIdx) ? options.prevPreChatSplitIdx : null,
    prevChatMeta,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.currPreChatSplitIdx) ? options.currPreChatSplitIdx : null,
    chatMeta,
    postCountOverride
  );

  let currOverlapPrefix;
  let newTailMessages;
  let prevCompareEntries;
  let currCompareEntries;
  let shiftedTailPairs = [];
  let shiftedTailInPrefix = 0;

  if (isSlidingWindow && prevZone.preChatMessages.length > 0) {
    // In sliding-window mode, ONLY `preChat` is frozen across turns; `currZone.chatMessages`
    // is emitted fresh via `assembleSlidingChatWithDeltas`. Never diff sliding chat turns or
    // inter-chat summary/system injections that scrolled out or got compressed by long-term memory!
    currOverlapPrefix = currZone.preChatMessages;
    newTailMessages = currZone.chatMessages;
    prevCompareEntries = prevZone.preChatMessages.map((m, idx) => ({ origIdx: idx, msg: m }));
    currCompareEntries = currZone.preChatMessages.map((m, idx) => ({ origIdx: idx, msg: m }));
  } else {
    // Locate where the previous conversation ended inside current raw messages.
    // Only consider `prevLastChat` when it actually resides inside `prevZone.prefixMessages`
    // (not inside a trimmed shifted post-chat suffix).
    const prevPrefixEnd = prevZone.prefixMessages.length;
    const prevLastChat =
      prevZone.part.chatEnd >= 0 && prevZone.part.chatEnd < prevPrefixEnd
        ? prevRawMessages[prevZone.part.chatEnd]
        : null;
    const prevLastChatId = prevLastChat
      ? getTurnMessageId(prevLastChat, prevZone.part.chatEnd)
      : null;

    let currOverlapEnd = Math.min(currZone.prefixMessages.length, prevPrefixEnd);
    const hasUniquePrevLastChatId =
      Boolean(prevLastChatId) &&
      !prevLastChatId.startsWith('idx:') &&
      !prevLastChatId.startsWith('anon:');

    if (hasUniquePrevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) => getTurnMessageId(m, idx) === prevLastChatId
      );
      if (foundIdx >= 0) {
        currOverlapEnd = foundIdx + 1;
      } else if (isSlidingWindow) {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    } else if (isSlidingWindow && prevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) => idx < prevPrefixEnd && getTurnMessageId(m, idx) === prevLastChatId
      );
      if (foundIdx >= 0) {
        currOverlapEnd = foundIdx + 1;
      } else {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    }

    // Check whether new chat turns were inserted right before a shifted trailing card/memory block
    // (e.g. [cardA, cardB, cardC, [Memory]] shifting +2 every turn because `[Memory]` was marked
    // removable). When detected, route the inserted turns cleanly to `newTailMessages` and compare
    // the shifted trailing cards pairwise instead of emitting fake added/removed hunks + duplicates!
    const shiftedInsert =
      !isSlidingWindow && !hasUniquePrevLastChatId && currZone.prefixMessages.length > prevPrefixEnd
        ? detectInsertedSliceBeforeShiftedTail(
            prevZone.prefixMessages,
            currZone.prefixMessages,
            chatMessageIds
          )
        : null;

    if (shiftedInsert) {
      shiftedTailInPrefix = shiftedInsert.tailLen;
      const headEnd = shiftedInsert.insertStart;
      const tailStartCurr = shiftedInsert.insertEnd;
      currOverlapPrefix = [
        ...currZone.prefixMessages.slice(0, headEnd),
        ...currZone.prefixMessages.slice(tailStartCurr),
      ];
      newTailMessages = currZone.prefixMessages.slice(headEnd, tailStartCurr);
      prevCompareEntries = prevZone.prefixMessages
        .slice(0, headEnd)
        .map((m, idx) => ({ origIdx: idx, msg: m }));
      currCompareEntries = currZone.prefixMessages
        .slice(0, headEnd)
        .map((m, idx) => ({ origIdx: idx, msg: m }));
      for (let k = 0; k < shiftedInsert.tailLen; k++) {
        shiftedTailPairs.push({
          prevIdx: headEnd + k,
          currIdx: tailStartCurr + k,
          prevMsg: prevZone.prefixMessages[headEnd + k],
          currMsg: currZone.prefixMessages[tailStartCurr + k],
          shiftedTailOffset: shiftedInsert.tailLen - k,
        });
      }
    } else {
      currOverlapPrefix = currZone.prefixMessages.slice(0, currOverlapEnd);
      newTailMessages = currZone.prefixMessages.slice(currOverlapEnd);

      prevCompareEntries = [];
      for (let idx = 0; idx < prevZone.prefixMessages.length; idx++) {
        const m = prevZone.prefixMessages[idx];
        if (isSlidingWindow) {
          const id = getTurnMessageId(m, idx);
          if (frontTrimmedIds.has(id)) continue;
        }
        prevCompareEntries.push({ origIdx: idx, msg: m });
      }
      currCompareEntries = currOverlapPrefix.map((m, idx) => ({ origIdx: idx, msg: m }));
    }
  }

  const prevCompareMsgs = prevCompareEntries.map((e) => e.msg);
  const currCompareMsgs = currCompareEntries.map((e) => e.msg);

  const shiftedPrevChars = shiftedTailPairs.reduce(
    (sum, p) => sum + String(p.prevMsg?.content || '').length,
    0
  );
  const totalPrevChars = Math.max(
    1,
    prevCompareMsgs.reduce((sum, m) => sum + String(m?.content || '').length, 0) + shiftedPrevChars
  );

  const prevPrefixMessageIds = Array.isArray(options.prevPrefixMessageIds)
    ? options.prevPrefixMessageIds
    : null;
  let msgSeq = Number.isInteger(options.nextMessageSeq)
    ? Math.max(options.nextMessageSeq, prevZone.prefixMessages.length)
    : prevZone.prefixMessages.length;
  const getPrevStableMsgId = (origPrevIdx) =>
    (prevPrefixMessageIds && typeof prevPrefixMessageIds[origPrevIdx] === 'string' && prevPrefixMessageIds[origPrevIdx]) ||
    `m${origPrevIdx}`;
  const nextPrefixMessageIds = new Array(currZone.prefixMessages.length).fill(null);

  const alignments = alignPrefixMessages(prevCompareMsgs, currCompareMsgs);
  /** @type {DiffHunk[]} */
  const hunks = [];
  let changedChars = 0;
  let multimodalChanged = false;

  for (const pair of alignments) {
    if (pair.kind === 'same') {
      const pOrig = prevCompareEntries[pair.prevIdx].origIdx;
      const cOrig = currCompareEntries[pair.currIdx].origIdx;
      nextPrefixMessageIds[cOrig] = getPrevStableMsgId(pOrig);
      continue;
    }

    if (pair.kind === 'added') {
      const entry = currCompareEntries[pair.currIdx];
      const msg = entry.msg;
      const origCurrIdx = entry.origIdx;
      const stableMessageId = `m${msgSeq++}`;
      nextPrefixMessageIds[origCurrIdx] = stableMessageId;
      if (hasMultimodal(msg) || hasStructuredContent(msg)) {
        multimodalChanged = true;
      }
      const text = String(msg?.content || '');
      if (!text.trim()) continue;
      changedChars += text.length;
      const xmls = findEnclosingXmlBlocks(text, 0, text.length);
      const mds = findEnclosingMarkdownSections(text, 0, text.length);
      const enclosingTag = xmls[0]?.tag || null;
      const enclosingHeading = mds[0]?.heading || null;
      const matchedLorebook = matchLorebookHint(text, lorebookHints);
      const hunkId = `msg_${origCurrIdx}_added_${hunks.length}`;

      hunks.push({
        id: hunkId,
        changeKind: 'added',
        messageIndex: origCurrIdx,
        stableMessageId,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        role: msg.role || 'system',
        memo: msg.memo || null,
        beforeText: '',
        afterText: text,
        contextBefore: '',
        contextAfter: '',
        prefixShare: text.length / totalPrevChars,
        candidates: [
          {
            level: 'L4_message',
            start: 0,
            end: text.length,
            text: text.trim(),
            description: `Newly inserted ${msg.role || 'system'} message (${text.trim().length} chars)`,
            enclosingTag,
            enclosingHeading,
          },
        ],
        hints: {
          enclosingTag,
          enclosingHeading,
          matchedLorebook,
          positionLabel: `${capitalizeRole(msg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${msg.role || 'system'}:${stableMessageId}:${enclosingTag || enclosingHeading || matchedLorebook || hashText(text.slice(0, 64))}`,
        },
      });
      continue;
    }

    if (pair.kind === 'removed') {
      const entry = prevCompareEntries[pair.prevIdx];
      const msg = entry.msg;
      const origPrevIdx = entry.origIdx;
      const stableMessageId = getPrevStableMsgId(origPrevIdx);
      if (hasMultimodal(msg) || hasStructuredContent(msg)) {
        multimodalChanged = true;
      }
      const text = String(msg?.content || '');
      if (!text.trim()) continue;
      changedChars += text.length;
      const matchedLorebook = matchLorebookHint(text, lorebookHints);
      hunks.push({
        id: `msg_${origPrevIdx}_removed_${hunks.length}`,
        changeKind: 'removed',
        isWholeMessageRemoved: true,
        messageIndex: origPrevIdx,
        prevMessageIndex: origPrevIdx,
        stableMessageId,
        inPreChat: origPrevIdx < prevZone.preChatMessages.length,
        role: msg.role || 'system',
        memo: msg.memo || null,
        beforeText: text,
        afterText: '',
        contextBefore: '',
        contextAfter: '',
        prefixShare: text.length / totalPrevChars,
        candidates: [],
        hints: {
          enclosingTag: null,
          enclosingHeading: null,
          matchedLorebook,
          positionLabel: `${capitalizeRole(msg.role)} #${origPrevIdx + 1}`,
          stableKeySeed: `${msg.role || 'system'}:${stableMessageId}:${matchedLorebook || hashText(text.slice(0, 64))}`,
        },
      });
      continue;
    }

    // pair.kind === 'modified'
    const prevEntry = prevCompareEntries[pair.prevIdx];
    const currEntry = currCompareEntries[pair.currIdx];
    const prevMsg = prevEntry.msg;
    const currMsg = currEntry.msg;
    const origPrevIdx = prevEntry.origIdx;
    const origCurrIdx = currEntry.origIdx;
    const stableMessageId = getPrevStableMsgId(origPrevIdx);
    nextPrefixMessageIds[origCurrIdx] = stableMessageId;

    // Detect multimodal attachment changes AND any structured content/parts edit (e.g. caption edits
    // on structured multimodal messages) unconditionally so stale content is never reused (H4, H4-R2).
    const prevText = typeof prevMsg?.content === 'string' ? prevMsg.content : '';
    const currText = typeof currMsg?.content === 'string' ? currMsg.content : '';
    const structuredDiff =
      (hasStructuredContent(prevMsg) || hasStructuredContent(currMsg)) &&
      messageFingerprint(prevMsg) !== messageFingerprint(currMsg);
    if (structuredDiff || multimodalFingerprint(prevMsg) !== multimodalFingerprint(currMsg)) {
      multimodalChanged = true;
      changedChars += Math.ceil(totalPrevChars * 0.4);
      if (structuredDiff || prevText === currText) {
        continue;
      }
    }

    const rawTextHunks = diffTextHunks(prevText, currText);
    const msgStructureIndex = rawTextHunks.length > 0 ? createTextStructureIndex(currText) : null;
    const prevStructureIndex = rawTextHunks.length > 0 ? createTextStructureIndex(prevText) : null;
    const claimedDisappearedContainerIds = new Set();
    const removedMetaByRawIdx = new Map();
    if (prevStructureIndex) {
      for (let hi = 0; hi < rawTextHunks.length; hi++) {
        if (rawTextHunks[hi].changeKind === 'removed') {
          removedMetaByRawIdx.set(
            hi,
            inspectRemovedSpan(prevText, prevStructureIndex, currText, msgStructureIndex, rawTextHunks[hi], {
              claimedDisappearedContainerIds,
            })
          );
        }
      }
    }
    const transferHunks = prevStructureIndex
      ? buildStructuralTransferHunks(
          prevText,
          prevStructureIndex,
          currText,
          msgStructureIndex,
          rawTextHunks,
          claimedDisappearedContainerIds
        )
      : [];
    const textHunks = transferHunks.length > 0 ? [...rawTextHunks, ...transferHunks] : rawTextHunks;
    const msgHunksStart = hunks.length;
    for (let hi = 0; hi < textHunks.length; hi++) {
      const th = textHunks[hi];
      const deltaLen = Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const isRemoved = th.changeKind === 'removed';
      const removedMeta = isRemoved
        ? removedMetaByRawIdx.get(hi) ??
          inspectRemovedSpan(prevText, prevStructureIndex, currText, msgStructureIndex, th, {
            claimedDisappearedContainerIds,
          })
        : th.isStructuralTransfer
          ? mergeRemovedMetas(
              th.transferRemovedMeta || null,
              prevStructureIndex
                ? inspectAddedContainerScopeMigration(
                    prevText,
                    prevStructureIndex,
                    currText,
                    msgStructureIndex,
                    th,
                    rawTextHunks
                  )
                : null
            )
          : th.changeKind === 'modified' && prevStructureIndex
            ? mergeRemovedMetas(
                inspectModifiedDeletedFields(prevText, prevStructureIndex, currText, msgStructureIndex, th),
                inspectAddedContainerScopeMigration(prevText, prevStructureIndex, currText, msgStructureIndex, th, rawTextHunks)
              )
            : th.changeKind === 'added' && prevStructureIndex
              ? inspectAddedContainerScopeMigration(prevText, prevStructureIndex, currText, msgStructureIndex, th, rawTextHunks)
              : null;
      const ambiguousNarrativeRemoval =
        (isRemoved || th.changeKind === 'modified') &&
        hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) &&
        currText.trim().length > 0 &&
        currText.length <= 64000;
      const candidates = ambiguousNarrativeRemoval
        ? [
            {
              level: 'L4_message',
              start: 0,
              end: currText.length,
              text: currText.trim(),
              description: `Complete current message replacement (${currText.trim().length} chars)`,
              enclosingTag: removedMeta?.enclosingTag || null,
              enclosingHeading: removedMeta?.enclosingHeading || null,
              containerInstanceId: removedMeta?.containerInstanceId || null,
              containerDisplayPath: removedMeta?.containerDisplayPath || null,
              lineStart: 0,
            },
          ]
        : isRemoved
          ? []
        : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
            structureIndex: msgStructureIndex,
          });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      // Keep previous-scope deletion metadata strictly separate from current replacement hints
      // so unwrapping `<box id="B">\nHP: 30\n</box>` -> root `HP: 10` never leaks the obsolete
      // `<box id="B">` identity onto the new uncontained root replacement (H1-R52).
      const enclosingTag = isRemoved ? removedMeta?.enclosingTag || null : sectionCand?.enclosingTag || null;
      const enclosingHeading = isRemoved ? removedMeta?.enclosingHeading || null : sectionCand?.enclosingHeading || null;
      const containerInstanceId = isRemoved
        ? removedMeta?.containerInstanceId || null
        : sectionCand?.containerInstanceId || null;
      const containerDisplayPath = isRemoved
        ? removedMeta?.containerDisplayPath || null
        : sectionCand?.containerDisplayPath || null;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );

      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `msg_${origCurrIdx}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: origCurrIdx,
        prevMessageIndex: origPrevIdx,
        stableMessageId,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        aLineStart: th.aLineStart,
        bLineStart: th.bLineStart,
        role: currMsg.role || 'system',
        memo: currMsg.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / totalPrevChars,
        candidates,
        ...(ambiguousNarrativeRemoval ? { ambiguousNarrativeRemoval: true } : {}),
        ...(th.isStructuralTransfer ? { isStructuralTransfer: true } : {}),
        ...(removedMeta ? { removedMeta } : {}),
        hints: {
          enclosingTag,
          enclosingHeading,
          containerInstanceId,
          containerDisplayPath,
          ...(isRemoved && removedMeta?.ownerDisplayLabel ? { ownerDisplayLabel: removedMeta.ownerDisplayLabel } : {}),
          ...(isRemoved && removedMeta?.subSectionDisplayLabel ? { subSectionDisplayLabel: removedMeta.subSectionDisplayLabel } : {}),
          matchedLorebook,
          positionLabel: `${capitalizeRole(currMsg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${currMsg.role || 'system'}:${stableMessageId}:${containerInstanceId || enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
    if (hunks.length > msgHunksStart) {
      reconcileMessageHunkRemovalCounts(hunks.slice(msgHunksStart));
    }
  }

  // Pairwise diff any shifted trailing cards/memory blocks right after the inserted chat turns
  for (const sp of shiftedTailPairs) {
    const stableMessageId = getPrevStableMsgId(sp.prevIdx);
    nextPrefixMessageIds[sp.currIdx] = stableMessageId;
    if (messageFingerprint(sp.prevMsg) === messageFingerprint(sp.currMsg)) continue;
    const prevText = typeof sp.prevMsg?.content === 'string' ? sp.prevMsg.content : '';
    const currText = typeof sp.currMsg?.content === 'string' ? sp.currMsg.content : '';
    const structuredDiff =
      (hasStructuredContent(sp.prevMsg) || hasStructuredContent(sp.currMsg)) &&
      messageFingerprint(sp.prevMsg) !== messageFingerprint(sp.currMsg);
    if (structuredDiff || multimodalFingerprint(sp.prevMsg) !== multimodalFingerprint(sp.currMsg)) {
      multimodalChanged = true;
      changedChars += Math.ceil(totalPrevChars * 0.4);
      if (structuredDiff || prevText === currText) {
        continue;
      }
    } else if (prevText === currText) {
      continue;
    }

    const isLargeRolling = currText.length > 2400;
    const rawTextHunks = diffTextHunks(prevText, currText);
    let textHunks = rawTextHunks;
    if (isLargeRolling) {
      const filtered = filterReorderedFrozenTailHunks(rawTextHunks, currText, {
        suppressRemovedFragments: true,
      });
      textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    }

    const shiftedStructureIndex = textHunks.length > 0 ? createTextStructureIndex(currText) : null;
    const shiftedPrevStructureIndex = textHunks.length > 0 ? createTextStructureIndex(prevText) : null;
    const shiftedClaimedDisappeared = new Set();
    const shiftedRemovedByIdx = new Map();
    if (shiftedPrevStructureIndex) {
      for (let hi = 0; hi < textHunks.length; hi++) {
        if (!textHunks[hi].compactCombined && textHunks[hi].changeKind === 'removed') {
          shiftedRemovedByIdx.set(
            hi,
            inspectRemovedSpan(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, textHunks[hi], {
              claimedDisappearedContainerIds: shiftedClaimedDisappeared,
            })
          );
        }
      }
    }
    const shiftedTransfers =
      !isLargeRolling && shiftedPrevStructureIndex
        ? buildStructuralTransferHunks(
            prevText,
            shiftedPrevStructureIndex,
            currText,
            shiftedStructureIndex,
            rawTextHunks,
            shiftedClaimedDisappeared
          )
        : [];
    const finalShiftedHunks = shiftedTransfers.length > 0 ? [...textHunks, ...shiftedTransfers] : textHunks;
    const shiftedHunksStart = hunks.length;
    for (let hi = 0; hi < finalShiftedHunks.length; hi++) {
      const th = finalShiftedHunks[hi];
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const isRemoved = th.changeKind === 'removed';
      const candidates = isRemoved
        ? []
        : th.compactCombined
          ? [
              {
                level: 'L0_line',
                start: th.afterStart,
                end: th.afterEnd,
                text: String(th.afterText || '').trim(),
                description: `Compact changed lines only (${String(th.afterText || '').trim().length} chars)`,
                enclosingTag: null,
                enclosingHeading: null,
                lineStart: th.bLineStart,
              },
            ].filter((c) => Boolean(c.text))
          : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
              forFrozenTailSlot: isLargeRolling,
              structureIndex: shiftedStructureIndex,
            });
      const compactMigrationMeta =
        th.compactCombined && shiftedPrevStructureIndex
          ? inspectAddedContainerScopeMigration(
              prevText,
              shiftedPrevStructureIndex,
              currText,
              shiftedStructureIndex,
              Array.isArray(th.sourceHunks) ? th.sourceHunks : th,
              rawTextHunks
            )
          : null;
      let compactDerivedMeta = null;
      if (th.compactCombined && shiftedPrevStructureIndex && !isLargeRolling && Array.isArray(th.sourceHunks) && th.sourceHunks.length > 0) {
        for (const srcHunk of th.sourceHunks) {
          let srcMeta = null;
          if (srcHunk.changeKind === 'removed') {
            srcMeta = inspectRemovedSpan(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, srcHunk, {
              claimedDisappearedContainerIds: shiftedClaimedDisappeared,
            });
          } else if (srcHunk.changeKind === 'modified') {
            srcMeta = inspectModifiedDeletedFields(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, srcHunk);
          }
          if (srcMeta) compactDerivedMeta = mergeRemovedMetas(compactDerivedMeta, srcMeta);
        }
      }
      const compactUnknownMeta =
        th.compactCombined && !compactDerivedMeta && (isRemoved || String(th.beforeText || '').trim())
          ? {
              containerInstanceId: null,
              explicitRootScope: true,
              ancestorContainerIds: null,
              removedFieldSpecs: null,
              removedFieldCoverage: 'unknown',
              ...(isLargeRolling && !isRemoved ? { suppressRemovalNotice: true } : {}),
            }
          : null;
      const removedMeta = th.compactCombined
        ? mergeRemovedMetas(compactDerivedMeta || compactUnknownMeta, compactMigrationMeta)
        : th.isStructuralTransfer
          ? mergeRemovedMetas(
              th.transferRemovedMeta || null,
              shiftedPrevStructureIndex
                ? inspectAddedContainerScopeMigration(
                    prevText,
                    shiftedPrevStructureIndex,
                    currText,
                    shiftedStructureIndex,
                    th,
                    rawTextHunks
                  )
                : null
            )
          : shiftedPrevStructureIndex
            ? isRemoved
              ? shiftedRemovedByIdx.get(hi) ??
                inspectRemovedSpan(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th, {
                  claimedDisappearedContainerIds: shiftedClaimedDisappeared,
                })
              : th.changeKind === 'modified'
                ? mergeRemovedMetas(
                    inspectModifiedDeletedFields(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th),
                    inspectAddedContainerScopeMigration(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th, rawTextHunks)
                  )
                : th.changeKind === 'added'
                  ? inspectAddedContainerScopeMigration(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th, rawTextHunks)
                  : null
            : null;

      const ambiguousNarrativeRemoval =
        (isRemoved || th.changeKind === 'modified') &&
        hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) &&
        currText.trim().length > 0 &&
        currText.length <= 64000;
      const finalCandidates =
        ambiguousNarrativeRemoval
          ? [
              {
                level: 'L4_message',
                start: 0,
                end: currText.length,
                text: currText.trim(),
                description: `Complete current trailing message replacement (${currText.trim().length} chars)`,
                enclosingTag: removedMeta?.enclosingTag || null,
                enclosingHeading: removedMeta?.enclosingHeading || null,
                containerInstanceId: removedMeta?.containerInstanceId || null,
                containerDisplayPath: removedMeta?.containerDisplayPath || null,
                lineStart: 0,
              },
            ]
          : candidates;

      const sectionCand = finalCandidates.find((c) => c.level === 'L2_section') || finalCandidates[0] || null;
      const enclosingTag = isRemoved ? removedMeta?.enclosingTag || null : sectionCand?.enclosingTag || null;
      const enclosingHeading = isRemoved ? removedMeta?.enclosingHeading || null : sectionCand?.enclosingHeading || null;
      const containerInstanceId = isRemoved
        ? removedMeta?.containerInstanceId || null
        : sectionCand?.containerInstanceId || null;
      const containerDisplayPath = isRemoved
        ? removedMeta?.containerDisplayPath || null
        : sectionCand?.containerDisplayPath || null;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );
      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `shifted_tail_${sp.shiftedTailOffset}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: sp.currIdx,
        prevMessageIndex: sp.prevIdx,
        stableMessageId,
        inPreChat: false,
        isFrozenTailSlot: isLargeRolling,
        shiftedPrefixTailOffset: sp.shiftedTailOffset,
        aLineStart: th.aLineStart,
        bLineStart: th.bLineStart,
        role: sp.currMsg.role || 'user',
        memo: sp.currMsg.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / totalPrevChars,
        candidates: finalCandidates,
        ...(ambiguousNarrativeRemoval ? { ambiguousNarrativeRemoval: true } : {}),
        ...(th.isStructuralTransfer ? { isStructuralTransfer: true } : {}),
        ...(removedMeta ? { removedMeta } : {}),
        hints: {
          enclosingTag,
          enclosingHeading,
          containerInstanceId,
          containerDisplayPath,
          ...(isRemoved && removedMeta?.ownerDisplayLabel ? { ownerDisplayLabel: removedMeta.ownerDisplayLabel } : {}),
          ...(isRemoved && removedMeta?.subSectionDisplayLabel ? { subSectionDisplayLabel: removedMeta.subSectionDisplayLabel } : {}),
          matchedLorebook,
          positionLabel: `Trailing-Slot -${sp.shiftedTailOffset} (${capitalizeRole(sp.currMsg.role)})`,
          stableKeySeed: `shifted_tail:${sp.shiftedTailOffset}:${sp.currMsg.role || 'user'}:${containerInstanceId || enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
    if (hunks.length > shiftedHunksStart) {
      reconcileMessageHunkRemovalCounts(hunks.slice(shiftedHunksStart));
    }
  }

  // Assign fresh stable IDs to newly appended tail messages so future turns track them consistently
  for (let idx = 0; idx < nextPrefixMessageIds.length; idx++) {
    if (!nextPrefixMessageIds[idx]) {
      nextPrefixMessageIds[idx] = `m${msgSeq++}`;
    }
  }

  return {
    hunks,
    changedChars,
    totalPrevChars,
    changeRatio: changedChars / totalPrevChars,
    multimodalChanged,
    slidingWindow: isSlidingWindow,
    shiftedTailInPrefix,
    prevPrefixLength: prevZone.prefixMessages.length,
    currOverlapPrefix,
    currChatMessages: currZone.chatMessages,
    newTailMessages,
    postMessages: currZone.postMessages,
    nextPrefixMessageIds,
    nextMessageSeq: msgSeq,
  };
}

function resolveFrozenTailSlotPair(slot, prev, curr, prevPost, currPost, prevMatch, currMatch) {
  const neg = Number(slot?.negOffset || 0);
  if (neg <= 0) return { prevPresent: false, currPresent: false, pm: null, cm: null };

  let prevPresent = false;
  let pm = null;
  if (prevMatch && Array.isArray(prevPost)) {
    if (prevMatch.has(neg)) {
      prevPresent = true;
      pm = prevPost[prevMatch.get(neg)] || null;
    }
  } else if (!slot?.dynamicAppend && prev.length >= neg) {
    prevPresent = true;
    pm = prev[prev.length - neg] || null;
  }

  let currPresent = false;
  let cm = null;
  if (currMatch && Array.isArray(currPost)) {
    if (currMatch.has(neg)) {
      currPresent = true;
      cm = currPost[currMatch.get(neg)] || null;
    }
  } else if (!slot?.dynamicAppend && curr.length >= neg) {
    currPresent = true;
    cm = curr[curr.length - neg] || null;
  }

  // If a transient card disappeared on an earlier turn and reappeared now, compare against
  // the frozen baseMessage sitting in the prefix so an unchanged reappearance emits 0 diff.
  if (!prevPresent && currPresent && slot?.baseMessage) {
    pm = slot.baseMessage;
  }

  return { prevPresent, currPresent, pm, cm };
}

/**
 * Fast byte-exact check whether any frozen trailing tail slot (`hoist_static_to_prefix` or
 * `freeze_base_and_diff`) mutated between `prevRawMessages` and `currRawMessages`.
 */
function hasFrozenTailSlotChanges(
  prevRawMessages,
  currRawMessages,
  frozenTailSlots,
  { tailPlan = null, prevPostMessages = null, currPostMessages = null } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  if (slots.length === 0) return false;

  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages).matchesByNegOffset
      : null;

  for (const slot of slots) {
    const { prevPresent, currPresent, pm, cm } = resolveFrozenTailSlotPair(
      slot,
      prev,
      curr,
      prevPostMessages,
      currPostMessages,
      prevMatch,
      currMatch
    );
    if (!prevPresent && !currPresent) continue;
    if (prevPresent !== currPresent) return true;
    if (pm && cm && messageFingerprint(pm) !== messageFingerprint(cm)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract hierarchical diff hunks for trailing tail slots whose base versions are frozen in
 * the prefix (e.g., rolling long-term memory summaries or hoisted static cards that later mutate).
 * Uses unique negative `messageIndex = -negOffset` so span dedup & blueprint slot keys never
 * collide with `preChat` indices `0..N`.
 */
function extractFrozenTailSlotDiffs(
  prevRawMessages,
  currRawMessages,
  frozenTailSlots,
  {
    lorebookHints = [],
    totalPrevChars = 1,
    tailPlan = null,
    prevPostMessages = null,
    currPostMessages = null,
  } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  const denom = Math.max(1, Number(totalPrevChars) || 1);
  /** @type {DiffHunk[]} */
  const hunks = [];
  const baselineRefs = [];
  const slotStats = [];
  let changedChars = 0;
  let multimodalChanged = false;

  if (slots.length === 0) {
    return { hunks, changedChars, multimodalChanged, baselineRefs, slotStats };
  }

  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages).matchesByNegOffset
      : null;

  const ordered = [...slots].sort((a, b) => Number(b?.negOffset || 0) - Number(a?.negOffset || 0));

  for (const slot of ordered) {
    const neg = Number(slot?.negOffset || 0);
    if (neg <= 0) continue;
    const { prevPresent, currPresent, pm, cm } = resolveFrozenTailSlotPair(
      slot,
      prev,
      curr,
      prevPostMessages,
      currPostMessages,
      prevMatch,
      currMatch
    );
    if (!prevPresent && !currPresent) continue;

    // A transient tail card that was frozen at baseline disappeared on this turn: emit a compact
    // removal notice with whole-slot invalidation metadata so historical refs are retired (H2-R2).
    if (prevPresent && !currPresent && pm) {
      if (hasMultimodal(pm) || hasStructuredContent(pm)) {
        multimodalChanged = true;
      }
      const removedText = String(pm.content || '');
      if (!removedText.trim()) continue;
      changedChars += Math.min(removedText.length, 400);
      const matchedLorebook = matchLorebookHint(removedText, lorebookHints);
      hunks.push({
        id: `tail_neg${neg}_removed_${hunks.length}`,
        changeKind: 'removed',
        isWholeMessageRemoved: true,
        messageIndex: -neg,
        prevMessageIndex: -neg,
        stableMessageId: `slot${neg}`,
        inPreChat: false,
        isFrozenTailSlot: true,
        tailNegOffset: neg,
        tailSlotAction: slot.action || 'freeze_base_and_diff',
        role: pm.role || slot.role || 'system',
        memo: pm.memo || null,
        beforeText: removedText,
        afterText: '',
        contextBefore: '',
        contextAfter: '',
        prefixShare: Math.min(removedText.length, 400) / denom,
        candidates: [],
        removedMeta: {
          containerInstanceId: null,
          explicitRootScope: true,
          ancestorContainerIds: null,
          removedFieldSpecs: null,
          removedFieldCoverage: 'unknown',
        },
        hints: {
          enclosingTag: null,
          enclosingHeading: null,
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(pm.role || slot.role)})`,
          stableKeySeed: `tail:${neg}:${pm.role || slot.role || 'system'}:${matchedLorebook || hashText(removedText.slice(0, 64))}`,
        },
      });
      continue;
    }

    if (!pm || !cm) continue;
    if (
      multimodalFingerprint(pm) !== multimodalFingerprint(cm) ||
      ((hasStructuredContent(pm) || hasStructuredContent(cm)) &&
        messageFingerprint(pm) !== messageFingerprint(cm))
    ) {
      multimodalChanged = true;
    }
    const isReappearing = !prevPresent && currPresent;
    const prevText = String(pm.content || '');
    const currText = String(cm.content || '');
    const slotMetaChanges = [];
    if ((pm.name || '') !== (cm.name || '')) {
      slotMetaChanges.push(`name=${cm.name || '(none)'}`);
    }
    if ((pm.role || '') !== (cm.role || '')) {
      slotMetaChanges.push(`role=${cm.role || 'system'}`);
    }
    const slotMetaNote = slotMetaChanges.length > 0 ? slotMetaChanges.join(', ') : null;
    // Handle verbatim reappearance AND metadata-only transitions (`name` / `role` added, changed,
    // or removed on an otherwise unchanged slot) BEFORE text-equality early exit (H2-R6, H2-R11).
    if (prevText === currText && (isReappearing || slotMetaNote)) {
      const reappearedText = currText;
      if (reappearedText.trim()) {
        baselineRefs.push({
          slotNeg: neg,
          hash: hashText(slotMetaNote ? `${reappearedText}\0meta:${slotMetaNote}` : reappearedText),
          chars: reappearedText.length,
          snippet: reappearedText.trim().slice(0, 72),
          ...(slotMetaNote ? { metadataNote: slotMetaNote } : {}),
        });
      }
      continue;
    }
    if (messageFingerprint(pm) === messageFingerprint(cm)) continue;
    if (prevText === currText) continue;

    const isRollingMemory = (slot.action || 'freeze_base_and_diff') === 'freeze_base_and_diff';
    const baseText =
      isRollingMemory && typeof slot?.baseMessage?.content === 'string' && slot.baseMessage.content !== prevText
        ? slot.baseMessage.content
        : '';

    const rawTextHunks = diffTextHunks(prevText, currText);
    const filtered = filterReorderedFrozenTailHunks(rawTextHunks, currText, {
      baseText,
      slotNeg: neg,
      // On reappearance after prior absence, never silently discard deleted fragments (H2-R1).
      suppressRemovedFragments: isRollingMemory && !isReappearing,
    });
    if (filtered.baselineRefs.length > 0) {
      baselineRefs.push(...filtered.baselineRefs);
    }

    const textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    let slotNetTokens = 0;

    const tailStructureIndex = textHunks.length > 0 ? createTextStructureIndex(currText) : null;
    const tailPrevStructureIndex = textHunks.length > 0 ? createTextStructureIndex(prevText) : null;
    const tailClaimedDisappeared = new Set();
    const tailRemovedByIdx = new Map();
    if (tailPrevStructureIndex) {
      for (let hi = 0; hi < textHunks.length; hi++) {
        if (!textHunks[hi].compactCombined && (!isRollingMemory || isReappearing) && textHunks[hi].changeKind === 'removed') {
          tailRemovedByIdx.set(
            hi,
            inspectRemovedSpan(prevText, tailPrevStructureIndex, currText, tailStructureIndex, textHunks[hi], {
              claimedDisappearedContainerIds: tailClaimedDisappeared,
            })
          );
        }
      }
    }
    const tailTransfers =
      (!isRollingMemory || isReappearing) && tailPrevStructureIndex
        ? buildStructuralTransferHunks(
            prevText,
            tailPrevStructureIndex,
            currText,
            tailStructureIndex,
            rawTextHunks,
            tailClaimedDisappeared
          )
        : [];
    const finalTailHunks = tailTransfers.length > 0 ? [...textHunks, ...tailTransfers] : textHunks;
    let slotHasFullReplacement = false;
    const slotHunksStart = hunks.length;
    for (let hi = 0; hi < finalTailHunks.length; hi++) {
      const th = finalTailHunks[hi];
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      slotNetTokens += estimateTokens(String(th.afterText || ''));
      const isRemoved = th.changeKind === 'removed';
      const compactMigrationMeta =
        th.compactCombined && tailPrevStructureIndex
          ? inspectAddedContainerScopeMigration(
              prevText,
              tailPrevStructureIndex,
              currText,
              tailStructureIndex,
              Array.isArray(th.sourceHunks) ? th.sourceHunks : th,
              rawTextHunks
            )
          : null;
      // Derive exact deletion evidence from original `sourceHunks` before Pass 2 compaction so
      // 9+ scattered changes never bypass field or narrative deletion reporting (H2-R4, H2-R9).
      let compactDerivedMeta = null;
      if (th.compactCombined && tailPrevStructureIndex && (!isRollingMemory || isReappearing) && Array.isArray(th.sourceHunks) && th.sourceHunks.length > 0) {
        for (const srcHunk of th.sourceHunks) {
          let srcMeta = null;
          if (srcHunk.changeKind === 'removed') {
            srcMeta = inspectRemovedSpan(prevText, tailPrevStructureIndex, currText, tailStructureIndex, srcHunk, {
              claimedDisappearedContainerIds: tailClaimedDisappeared,
            });
          } else if (srcHunk.changeKind === 'modified') {
            srcMeta = inspectModifiedDeletedFields(prevText, tailPrevStructureIndex, currText, tailStructureIndex, srcHunk);
          }
          if (srcMeta) compactDerivedMeta = mergeRemovedMetas(compactDerivedMeta, srcMeta);
        }
      }
      const compactUnknownMeta =
        th.compactCombined && !compactDerivedMeta && (isRemoved || String(th.beforeText || '').trim())
          ? {
              containerInstanceId: null,
              explicitRootScope: true,
              ancestorContainerIds: null,
              removedFieldSpecs: null,
              removedFieldCoverage: 'unknown',
              ...(isRollingMemory && !isRemoved && !isReappearing ? { suppressRemovalNotice: true } : {}),
            }
          : null;
      const removedMeta = th.compactCombined
        ? mergeRemovedMetas(compactDerivedMeta || compactUnknownMeta, compactMigrationMeta)
        : th.isStructuralTransfer
          ? mergeRemovedMetas(
              th.transferRemovedMeta || null,
              tailPrevStructureIndex
                ? inspectAddedContainerScopeMigration(
                    prevText,
                    tailPrevStructureIndex,
                    currText,
                    tailStructureIndex,
                    th,
                    rawTextHunks
                  )
                : null
            )
          : tailPrevStructureIndex
            ? (!isRollingMemory || isReappearing) && isRemoved
              ? tailRemovedByIdx.get(hi) ??
                inspectRemovedSpan(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th, {
                  claimedDisappearedContainerIds: tailClaimedDisappeared,
                })
              : (!isRollingMemory || isReappearing) && th.changeKind === 'modified'
                ? mergeRemovedMetas(
                    inspectModifiedDeletedFields(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th),
                    inspectAddedContainerScopeMigration(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th, rawTextHunks)
                  )
                : th.changeKind === 'added' || (isRollingMemory && !isReappearing && th.changeKind === 'modified')
                  ? inspectAddedContainerScopeMigration(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th, rawTextHunks)
                  : null
            : null;

      const ambiguousNarrativeRemoval =
        (isRemoved || th.changeKind === 'modified') &&
        hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) &&
        currText.trim().length > 0 &&
        currText.length <= 64000;
      if (ambiguousNarrativeRemoval || (!isRemoved && th.afterStart === 0 && th.afterEnd >= currText.length)) {
        slotHasFullReplacement = true;
      }
      const candidates = ambiguousNarrativeRemoval
        ? [
            {
              level: 'L4_message',
              start: 0,
              end: currText.length,
              text: currText.trim(),
              description: `Complete current slot replacement (${currText.trim().length} chars)`,
              enclosingTag: removedMeta?.enclosingTag || null,
              enclosingHeading: removedMeta?.enclosingHeading || null,
              containerInstanceId: removedMeta?.containerInstanceId || null,
              containerDisplayPath: removedMeta?.containerDisplayPath || null,
              lineStart: 0,
            },
          ]
        : isRemoved
          ? []
          : th.compactCombined
          ? [
              {
                level: 'L0_line',
                start: th.afterStart,
                end: th.afterEnd,
                text: String(th.afterText || '').trim(),
                description: `Compact changed lines only (${String(th.afterText || '').trim().length} chars)`,
                enclosingTag: null,
                enclosingHeading: null,
                lineStart: th.bLineStart,
              },
            ].filter((c) => Boolean(c.text))
          : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
              forFrozenTailSlot: true,
              structureIndex: tailStructureIndex,
            });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      const enclosingTag = isRemoved ? removedMeta?.enclosingTag || null : sectionCand?.enclosingTag || null;
      const enclosingHeading = isRemoved ? removedMeta?.enclosingHeading || null : sectionCand?.enclosingHeading || null;
      const containerInstanceId = isRemoved
        ? removedMeta?.containerInstanceId || null
        : sectionCand?.containerInstanceId || null;
      const containerDisplayPath = isRemoved
        ? removedMeta?.containerDisplayPath || null
        : sectionCand?.containerDisplayPath || null;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );

      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `tail_neg${neg}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: -neg,
        prevMessageIndex: -neg,
        stableMessageId: `slot${neg}`,
        inPreChat: false,
        isFrozenTailSlot: true,
        tailNegOffset: neg,
        tailSlotAction: slot.action || 'freeze_base_and_diff',
        aLineStart: th.aLineStart,
        bLineStart: th.bLineStart,
        role: cm.role || 'system',
        memo: cm.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / denom,
        candidates,
        ...(ambiguousNarrativeRemoval ? { ambiguousNarrativeRemoval: true } : {}),
        ...(th.isStructuralTransfer ? { isStructuralTransfer: true } : {}),
        ...(removedMeta ? { removedMeta } : {}),
        hints: {
          enclosingTag,
          enclosingHeading,
          containerInstanceId,
          containerDisplayPath,
          ...(isRemoved && removedMeta?.ownerDisplayLabel ? { ownerDisplayLabel: removedMeta.ownerDisplayLabel } : {}),
          ...(isRemoved && removedMeta?.subSectionDisplayLabel ? { subSectionDisplayLabel: removedMeta.subSectionDisplayLabel } : {}),
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(cm.role)})`,
          stableKeySeed: `tail:${neg}:${cm.role || 'system'}:${containerInstanceId || enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
    // Emit reactivation / metadata transition baseline_ref whenever a previously absent slot
    // reappears OR slot metadata (`name`/`role`) changed alongside text updates (H2-R1, H2-R3, H2-R11).
    if (currText.trim() && ((isReappearing && !slotHasFullReplacement) || slotMetaNote)) {
      baselineRefs.push({
        slotNeg: neg,
        hash: hashText(slotMetaNote ? `${currText}\0meta:${slotMetaNote}` : currText),
        chars: currText.length,
        snippet: currText.trim().slice(0, 72),
        ...(isReappearing && finalTailHunks.length > 0 ? { modifiedReappearance: true } : {}),
        ...(slotMetaNote ? { metadataNote: slotMetaNote } : {}),
      });
    }
    if (hunks.length > slotHunksStart) {
      reconcileMessageHunkRemovalCounts(hunks.slice(slotHunksStart));
    }

    slotStats.push({
      neg,
      rawTok: estimateTokens(currText),
      diffTok: slotNetTokens,
      moveSavedTok: filtered.reorderedSavedTokens,
      baseRefSavedTok: filtered.baselineRefSavedTokens,
      hunks: textHunks.length,
    });
  }

  return { hunks, changedChars, multimodalChanged, baselineRefs, slotStats };
}

/**
 * Losslessly coalesce fragmented line-level hunks inside a single frozen rolling-tail slot
 * (e.g. a 6k-7.5k tok re-ranked memory block emitting 20-30 tiny scattered hunks):
 * - Pass 1: merge adjacent non-removed hunks separated by <= 4 lines when combined span <= 1,800 chars.
 * - Pass 2: if still > `maxHunks` (default 8), pack remaining changes into `maxHunks` ordered
 *   buckets containing ONLY the actual changed lines (`compactCombined: true`) so zero memory
 *   lines are ever lost while preventing 60-hunk Call #2 storms and multi-thousand-token bloat!
 */
function coalesceFrozenTailTextHunks(textHunks, currText, maxHunks = 8) {
  const list = Array.isArray(textHunks) ? textHunks : [];
  if (list.length <= 1) return list;

  // Pass 1: merge nearby non-removed hunks cleanly along original text boundaries
  // (never merge `compactCombined` hunks via raw `currText.slice` or stripped moved lines return!)
  const merged = [];
  for (const h of list) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      !prev.compactCombined &&
      !h.compactCombined &&
      prev.changeKind !== 'removed' &&
      h.changeKind !== 'removed' &&
      Number.isInteger(h.bLineStart) &&
      Number.isInteger(prev.bLineEnd) &&
      h.bLineStart - prev.bLineEnd <= 4 &&
      h.afterEnd - prev.afterStart <= 1800
    ) {
      prev.changeKind = prev.changeKind === 'added' && h.changeKind === 'added' ? 'added' : 'modified';
      prev.beforeText = [prev.beforeText, h.beforeText].filter(Boolean).join('\n');
      prev.afterStart = Math.min(prev.afterStart, h.afterStart);
      prev.afterEnd = Math.max(prev.afterEnd, h.afterEnd);
      prev.afterText = currText.slice(prev.afterStart, prev.afterEnd);
      if (Number.isInteger(h.aLineStart)) {
        prev.aLineStart = Number.isInteger(prev.aLineStart)
          ? Math.min(prev.aLineStart, h.aLineStart)
          : h.aLineStart;
      }
      if (Number.isInteger(h.aLineEnd)) {
        prev.aLineEnd = Number.isInteger(prev.aLineEnd)
          ? Math.max(prev.aLineEnd, h.aLineEnd)
          : h.aLineEnd;
      }
      prev.bLineEnd = Math.max(prev.bLineEnd, h.bLineEnd);
    } else {
      merged.push({ ...h });
    }
  }

  if (merged.length <= maxHunks) return merged;

  // Pass 2: bucket into <= maxHunks lossless compact changed-line groups
  const nonRemoved = merged.filter((h) => h.changeKind !== 'removed' && String(h.afterText || '').trim());
  const removedOnly = merged.filter((h) => h.changeKind === 'removed' && String(h.beforeText || '').trim());

  const out = [];
  const activeBudget = removedOnly.length > 0 ? Math.max(1, maxHunks - 1) : maxHunks;

  if (nonRemoved.length <= activeBudget) {
    out.push(...nonRemoved);
  } else {
    const groupSize = Math.ceil(nonRemoved.length / activeBudget);
    for (let i = 0; i < nonRemoved.length; i += groupSize) {
      const slice = nonRemoved.slice(i, i + groupSize);
      if (slice.length === 1) {
        out.push(slice[0]);
        continue;
      }
      const first = slice[0];
      const last = slice[slice.length - 1];
      const aStarts = slice.map((s) => s.aLineStart).filter(Number.isInteger);
      const aEnds = slice.map((s) => s.aLineEnd).filter(Number.isInteger);
      out.push({
        changeKind: slice.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
        beforeText: slice.map((s) => s.beforeText).filter(Boolean).join('\n'),
        afterText: slice.map((s) => String(s.afterText || '').trim()).filter(Boolean).join('\n'),
        afterStart: first.afterStart,
        afterEnd: last.afterEnd,
        ...(aStarts.length > 0 ? { aLineStart: Math.min(...aStarts) } : {}),
        ...(aEnds.length > 0 ? { aLineEnd: Math.max(...aEnds) } : {}),
        bLineStart: first.bLineStart,
        bLineEnd: last.bLineEnd,
        compactCombined: true,
        sourceHunks: slice,
      });
    }
  }

  if (removedOnly.length > 0) {
    const firstRem = removedOnly[0];
    const lastRem = removedOnly[removedOnly.length - 1];
    const remAStarts = removedOnly.map((s) => s.aLineStart).filter(Number.isInteger);
    const remAEnds = removedOnly.map((s) => s.aLineEnd).filter(Number.isInteger);
    out.push({
      changeKind: 'removed',
      beforeText: removedOnly.map((s) => s.beforeText).filter(Boolean).join('\n'),
      afterText: '',
      afterStart: firstRem.afterStart,
      afterEnd: firstRem.afterStart,
      ...(remAStarts.length > 0 ? { aLineStart: Math.min(...remAStarts) } : {}),
      ...(remAEnds.length > 0 ? { aLineEnd: Math.max(...remAEnds) } : {}),
      bLineStart: firstRem.bLineStart,
      bLineEnd: lastRem.bLineEnd,
      ...(removedOnly.length > 1 ? { compactCombined: true, sourceHunks: removedOnly } : {}),
    });
  }

  return out;
}

function capitalizeRole(role) {
  const s = String(role || 'system');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

  // ===== src/profiler.js =====
const MAX_TURN_HISTORY = 3;
const BLUEPRINT_VERSION = 3;

function isPureSingleNoiseScalar(valuePart) {
  const v = String(valuePart || '').trim();
  if (!v || v.length > 64) return false;
  // Never allow compound delimiters, secondary assignments, or bracketed sub-fields (`HP=90`, `[HP 90/100]`, `|`, `,`, `;`, etc.)
  if (/[|,;·=[\]{}()<>]/.test(v)) return false;
  // Reject any embedded secondary `key:` pair
  if (/\s[A-Za-z가-힣_][A-Za-z0-9가-힣_.-]{0,24}\s*[:：]/.test(v)) return false;
  // Positive allowlist 1: single compact scalar token (no whitespace) such as `10:00`, `2026-12-14`, `42`, `Sunny`, `10:00:05Z`
  if (/^[A-Za-z0-9가-힣._:+\-/%#°℃℉]+$/.test(v)) {
    if (v.includes('/') && !/^\d{1,4}\/\d{1,2}(?:\/\d{1,4})?$/.test(v)) return false;
    return true;
  }
  // Positive allowlist 2: multi-token date/time/turn clock expressions only (rejects `10:00 HP 90`, `HP 90/100`, etc.)
  const tokens = v.split(/\s+/);
  if (tokens.length > 6) return false;
  const isTimeLikeToken = (tok) =>
    /^\d{1,4}(?:[:./\-]\d{1,4})*(?:[Zz]|[+-]\d{2}:?\d{2})?$/.test(tok) ||
    /^(?:AM|PM|UTC|GMT|KST|JST|EST|PST|Day|Turn|Round|Step|Week|Month|Year|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/i.test(tok) ||
    /^(?:오전|오후|새벽|아침|낮|저녁|밤|월요일|화요일|수요일|목요일|금요일|토요일|일요일)$/.test(tok) ||
    /^\d+(?:년|월|일|시|분|초|일차|턴|회차|주차)$/.test(tok);
  return tokens.every(isTimeLikeToken);
}

function extractHunkIgnoreFieldSignature(hunk) {
  if (!hunk || typeof hunk !== 'object') return '';
  const collectFieldIds = (text) => {
    const ids = new Set();
    for (const rawLine of String(text || '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = line.match(/^(?:[-*•]\s*)?([A-Za-z0-9가-힣_.\-/ ]{1,40})\s*[:：]\s*(.+)$/);
      if (!m) {
        // Non-field prose line inside hunk -> cannot safely restrict to a single learned noise field
        return null;
      }
      const valuePart = m[2].trim();
      // Positively require a pure single scalar/time noise value so compact RPG status formats
      // (`Timestamp: 10:00 HP=90`, `Timestamp: 10:00 [HP 90/100]`, pipe/comma-separated fields)
      // can never reuse an `ignore_keep_frozen` blueprint rule (H5-R4, H5-R5).
      if (!isPureSingleNoiseScalar(valuePart)) {
        return null;
      }
      ids.add(m[1].trim().toLowerCase().replace(/\s+/g, ' '));
    }
    return ids;
  };
  const beforeIds = collectFieldIds(hunk.beforeText);
  const afterIds = collectFieldIds(hunk.afterText);
  if (!beforeIds || !afterIds || beforeIds.size === 0 || afterIds.size === 0) return '';
  const bSorted = [...beforeIds].sort().join(',');
  const aSorted = [...afterIds].sort().join(',');
  if (bSorted !== aSorted) return '';
  // Derive canonical owner & sub-scope from the narrow L0 candidate (not only removal hints)
  // so distinct owners inside the same container (e.g. [System] Time vs [Quest] Time) stay isolated (H5-R3).
  const narrow = Array.isArray(hunk.candidates)
    ? hunk.candidates.find((c) => c && c.level === 'L0_line') || hunk.candidates[0] || null
    : null;
  const owner = String(narrow?.ownerLabel ?? hunk.hints?.ownerDisplayLabel ?? '').trim().toLowerCase();
  const subScope = String(narrow?.subParaScope ?? hunk.hints?.subSectionDisplayLabel ?? '').trim().toLowerCase();
  const container = String(
    narrow?.containerInstanceId ?? hunk.hints?.containerInstanceId ?? hunk.hints?.enclosingTag ?? ''
  )
    .trim()
    .toLowerCase();
  return `${container}|${owner}|${subScope}|${aSorted}`;
}

function compactPreview(text, maxChars = 160) {
  const s = typeof text === 'string' ? text.trim() : '';
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(16, maxChars - head - 9);
  return `${s.slice(0, head)} [...] ${s.slice(-tail)}`;
}

/**
 * Derive a stable slot key for a diff hunk so recurring changes at the same prompt slot
 * (e.g. user #16 <TurnMeta> or user #32 [System]) map to the same blueprint rule across turns.
 * @param {DiffHunk} hunk
 * @returns {string}
 */
function computeSlotKey(hunk) {
  if (!hunk || typeof hunk !== 'object') return 'unknown';
  const role = hunk.role || 'system';
  const idx = Number.isInteger(hunk.messageIndex) ? hunk.messageIndex : -1;
  const isRemoved = hunk.changeKind === 'removed';
  const hasHint = Boolean(
    hunk.hints?.matchedLorebook || hunk.hints?.enclosingTag || hunk.hints?.enclosingHeading
  );
  const rawAnchor =
    hunk.hints?.matchedLorebook ||
    (hunk.hints?.enclosingTag ? `<${hunk.hints.enclosingTag}>` : '') ||
    (hunk.hints?.enclosingHeading ? `##${hunk.hints.enclosingHeading}` : '') ||
    (hunk.changeKind === 'added' || isRemoved ? hunk.changeKind : 'body');
  // Prevent a literal lorebook/hint ending in `:removed` or named `removed` from colliding
  // with the `:removed` removal namespace (H1-R32, H5).
  const collidesWithRemovedNs =
    hasHint && (rawAnchor === 'removed' || rawAnchor.endsWith(':removed'));
  const anchor = collidesWithRemovedNs ? `${rawAnchor}:hint` : rawAnchor;
  const suffix = isRemoved && (hasHint || rawAnchor !== 'removed') ? ':removed' : '';
  return `${role}:${idx}:${anchor}${suffix}`;
}

/**
 * Create a lightweight (<3KB) structural snapshot of a turn's raw messages and observed hunks
 * to retain across a 3-turn rolling window without bloating device storage.
 */
function createTurnHistoryEntry({
  currRawMessages,
  chatMessageIds,
  diffSummary = null,
  slidingWindow = false,
  preChatSplitIdx = null,
  chatMeta = null,
  postCountOverride = null,
  turnSeq = 1,
  nowMs = Date.now(),
}) {
  const zone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    preChatSplitIdx,
    chatMeta,
    postCountOverride
  );
  const preChatSigs = zone.preChatMessages.map((m, idx) => {
    const content = String(m?.content || '');
    return {
      idx,
      role: m?.role || 'system',
      chars: content.length,
      fp: messageFingerprint(m),
      head: content.trim().slice(0, 48).replace(/\s+/g, ' '),
    };
  });

  const observedHunks = (diffSummary?.hunks || []).slice(0, 12).map((h) => ({
    slotKey: computeSlotKey(h),
    messageIndex: h.messageIndex,
    role: h.role || 'system',
    changeKind: h.changeKind,
    enclosingTag: h.hints?.enclosingTag || null,
    enclosingHeading: h.hints?.enclosingHeading || null,
    matchedLorebook: h.hints?.matchedLorebook || null,
    beforePreview: compactPreview(h.beforeText || '', 140),
    afterPreview: compactPreview(h.afterText || '', 140),
    deltaChars: Math.max((h.beforeText || '').length, (h.afterText || '').length),
    prefixShare: Number((h.prefixShare || 0).toFixed(4)),
  }));

  return {
    atMs: nowMs,
    turnSeq,
    slidingWindow: Boolean(slidingWindow),
    preChatCount: zone.preChatMessages.length,
    chatCount: zone.chatMessages.length,
    postCount: zone.postMessages.length,
    preChatHash: hashText(preChatSigs.map((s) => `${s.idx}:${s.fp}`).join('|')),
    preChatSigs,
    observedHunks,
  };
}
function nextTurnSeq(prevHistory) {
  if (!Array.isArray(prevHistory) || prevHistory.length === 0) return 1;
  const last = prevHistory[prevHistory.length - 1];
  return Math.max(prevHistory.length, Number(last?.turnSeq || 0)) + 1;
}

/**
 * Append a new turn entry to the rolling 3-turn history ring buffer.
 */
function appendTurnHistory(prevHistory, entry) {
  const list = Array.isArray(prevHistory) ? prevHistory.slice(-(MAX_TURN_HISTORY - 1)) : [];
  list.push(entry);
  return list;
}

/**
 * Build a compressed 3-turn volatility profile (<2-6KB) summarizing:
 * 1. Contiguous static vs recurring-volatile preChat segment runs across the last 3 turns.
 * 2. Chat window mode (growing vs sliding window).
 * 3. Per-hunk 3-turn trajectory (how many turns it mutated + previous transitions).
 */
function buildThreeTurnProfile({
  prevTurnHistory,
  currRawMessages,
  chatMessageIds,
  diffSummary,
  slidingWindow = false,
  preChatSplitIdx = null,
  chatMeta = null,
  postCountOverride = null,
  nowMs = Date.now(),
}) {
  const currEntry = createTurnHistoryEntry({
    currRawMessages,
    chatMessageIds,
    diffSummary,
    slidingWindow,
    preChatSplitIdx,
    chatMeta,
    postCountOverride,
    turnSeq: nextTurnSeq(prevTurnHistory),
    nowMs,
  });

  const windowTurns = appendTurnHistory(prevTurnHistory, currEntry);
  const turnCount = windowTurns.length;
  const latestSigs = currEntry.preChatSigs;

  // Analyze per-segment stability across the rolling window (up to 3 turns).
  const perSegStatus = latestSigs.map((sig) => {
    const fps = [];
    const charCounts = [];
    for (const t of windowTurns) {
      const match = Array.isArray(t.preChatSigs) ? t.preChatSigs[sig.idx] : null;
      if (match && match.role === sig.role) {
        fps.push(match.fp);
        charCounts.push(match.chars);
      }
    }
    const uniqueFps = new Set(fps).size;
    let mutations = 0;
    for (let i = 1; i < fps.length; i++) {
      if (fps[i] !== fps[i - 1]) mutations += 1;
    }
    const status =
      uniqueFps <= 1
        ? `stable_${fps.length}of${turnCount}`
        : mutations >= Math.max(1, fps.length - 1) && turnCount >= 2
          ? `mutated_every_turn_${mutations}of${Math.max(1, fps.length - 1)}`
          : `mutated_${mutations}of${Math.max(1, fps.length - 1)}`;

    return {
      idx: sig.idx,
      role: sig.role,
      chars: sig.chars,
      head: sig.head,
      stable: uniqueFps <= 1,
      mutations,
      status,
      minChars: Math.min(...charCounts),
      maxChars: Math.max(...charCounts),
    };
  });

  // Compress consecutive stable segments into compact ranges (#1..#15) to stay tiny for Jev.
  const stabilityMap = [];
  let runStart = null;
  let runEnd = null;
  let runChars = 0;

  const flushStableRun = () => {
    if (runStart === null) return;
    stabilityMap.push({
      range: runStart === runEnd ? `#${runStart + 1}` : `#${runStart + 1}..#${runEnd + 1}`,
      status: `stable_${turnCount}of${turnCount}`,
      segments: runEnd - runStart + 1,
      totalChars: runChars,
    });
    runStart = null;
    runEnd = null;
    runChars = 0;
  };

  for (const s of perSegStatus) {
    if (s.stable) {
      if (runStart === null) runStart = s.idx;
      runEnd = s.idx;
      runChars += s.chars;
    } else {
      flushStableRun();
      stabilityMap.push({
        range: `#${s.idx + 1}`,
        role: s.role,
        status: s.status,
        chars: s.chars,
        charRange: s.minChars === s.maxChars ? `${s.chars}` : `${s.minChars}..${s.maxChars}`,
        head: s.head,
      });
    }
  }
  flushStableRun();

  const slidingTurnsCount = windowTurns.filter((t) => t.slidingWindow).length;
  if (currEntry.chatCount > 0) {
    stabilityMap.push({
      range: `#${latestSigs.length + 1}..#${latestSigs.length + currEntry.chatCount}`,
      status: slidingTurnsCount > 0 ? 'sliding_chat_window' : 'growing_chat_history',
      segments: currEntry.chatCount,
    });
  }

  // Build per-hunk 3-turn trajectory from previous turns' observedHunks + current turn.
  const historyBySlot = new Map();
  for (const t of windowTurns) {
    for (const oh of t.observedHunks || []) {
      if (!historyBySlot.has(oh.slotKey)) historyBySlot.set(oh.slotKey, []);
      historyBySlot.get(oh.slotKey).push({
        turnSeq: t.turnSeq,
        changeKind: oh.changeKind,
        before: oh.beforePreview,
        after: oh.afterPreview,
        deltaChars: oh.deltaChars,
      });
    }
  }

  const hunkTrajectories = {};
  for (const h of diffSummary?.hunks || []) {
    const slotKey = computeSlotKey(h);
    const transitions = historyBySlot.get(slotKey) || [];
    hunkTrajectories[h.id] = {
      slotKey,
      observedInRecentTurns: transitions.length,
      windowTurns: turnCount,
      isHabitualVolatile: transitions.length >= 2,
      recentTransitions: transitions.slice(-3),
    };
  }

  return {
    windowTurns: turnCount,
    chatWindowPattern: slidingTurnsCount > 0 ? 'sliding_window' : 'growing',
    preChatSegmentCount: latestSigs.length,
    chatSegmentCount: currEntry.chatCount,
    stabilityMap,
    hunkTrajectories,
    currHistoryEntry: currEntry,
    nextTurnHistory: windowTurns,
  };
}
function createEmptyBlueprint(epochId) {
  return {
    version: BLUEPRINT_VERSION,
    epochId: epochId || null,
    turnsAnalyzed: 0,
    updatedAtMs: null,
    resolvedModel: '',
    slots: {},
  };
}

/**
 * Partition current hunks into:
 * - `reused`: hunks matching a validated (3-turn confirmed or high-confidence) blueprint slot
 *   whose size & candidate boundaries remain consistent -> 0ms, 0 Jev calls!
 * - `needsJev`: new/unvalidated/anomalous hunks that require Jev Decisions API evaluation.
 * @param {DiffHunk[]} hunks
 * @param {Record<string, any> | null | undefined} blueprint
 * @param {JevcacheSettings} settings
 */
function matchHunksAgainstBlueprint(hunks, blueprint, settings) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (
    !settings?.blueprintReuseEnabled ||
    !blueprint ||
    blueprint.version !== BLUEPRINT_VERSION ||
    typeof blueprint.slots !== 'object'
  ) {
    return {
      reusedDecisionsByIndex: new Map(),
      hunksNeedingJev: list.map((hunk, origIndex) => ({ hunk, origIndex })),
    };
  }

  const minActionConf = settings?.actionConfidenceThreshold ?? 0.6;
  const maxChangeRatio = settings?.maxChangeRatio ?? 0.3;
  const reusedDecisionsByIndex = new Map();
  const hunksNeedingJev = [];

  for (let i = 0; i < list.length; i++) {
    const hunk = list[i];
    const slotKey = computeSlotKey(hunk);
    const rule = blueprint.slots[slotKey];

    if (!rule || rule.action === 'rebase_reset') {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
    }

    // Never reuse a removal-learned rule for `added`/`modified` hunks, never reuse
    // `removed + ignore_keep_frozen`, never reuse legacy rules lacking `changeKind`, and never
    // apply a non-removal rule to a `removed` hunk (H1-R32).
    const ruleIsRemoved =
      rule.changeKind === 'removed' ||
      (typeof rule.slotKey === 'string' && rule.slotKey.endsWith(':removed'));
    if (
      !rule.changeKind ||
      (ruleIsRemoved && hunk.changeKind !== 'removed') ||
      (hunk.changeKind === 'removed' && rule.action === 'ignore_keep_frozen') ||
      (hunk.changeKind === 'removed' && rule.changeKind !== 'removed')
    ) {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
    }

    // Require explicit per-slot independent confirmation (consistentTransitions >= 2, spanning
    // 3 turns, H5 & H5-R2). Legacy rules without consistentTransitions are rejected.
    const confirmed =
      Number.isInteger(rule.consistentTransitions) &&
      rule.consistentTransitions >= 2 &&
      Number(rule.learnedFromTurns || 0) >= 3 &&
      Number(rule.confidence || 0) >= minActionConf;
    if (!confirmed) {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
    }

    // For `ignore_keep_frozen` rules, require exact field-level & container-level identity match
    // on `modified` hunks so a learned timestamp noise rule can NEVER silently suppress unrelated
    // gameplay edits (e.g. HP or added Condition lines) in the same container (H5-R1).
    if (rule.action === 'ignore_keep_frozen') {
      const currFieldSig = extractHunkIgnoreFieldSignature(hunk);
      if (
        hunk.changeKind !== 'modified' ||
        rule.changeKind !== 'modified' ||
        !rule.learnedFieldSignature ||
        !currFieldSig ||
        currFieldSig !== rule.learnedFieldSignature
      ) {
        hunksNeedingJev.push({ hunk, origIndex: i });
        continue;
      }
    }

    // Safety anomaly guard: if a known slot suddenly explodes in delta size, re-verify with Jev.
    const deltaChars = Math.max((hunk.beforeText || '').length, (hunk.afterText || '').length);
    const baselineChars = Math.max(64, Number(rule.typicalDeltaChars || 0));
    const sizeExploded = deltaChars > baselineChars * 4 && (hunk.prefixShare || 0) >= maxChangeRatio * 0.45;
    if (sizeExploded) {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
    }

    // Ensure the learned boundary level still exists among current candidates (for non-removed hunks).
    const availableLevels = (hunk.candidates || []).map((c) => c.level);
    const boundaryStillValid =
      hunk.changeKind === 'removed' ||
      availableLevels.length === 0 ||
      availableLevels.includes(rule.boundaryLevel);
    if (!boundaryStillValid) {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
    }

    reusedDecisionsByIndex.set(i, {
      hunkId: hunk.id,
      action: rule.action,
      actionConfidence: rule.confidence,
      lowActionConfidenceFallback: false,
      boundaryLevel: rule.boundaryLevel,
      boundaryConfidence: rule.boundaryConfidence ?? rule.confidence,
      lowBoundaryConfidencePromoted: false,
      sourceCategory: rule.sourceCategory,
      sourceConfidence: rule.sourceConfidence ?? rule.confidence,
      contradictionProb: rule.contradictionProb ?? 0,
      strongOverrideWarning: Boolean(rule.strongOverrideWarning),
      severeContradiction: false,
      priorityScore: rule.priorityScore ?? 1,
      fromBlueprint: true,
      slotKey,
    });
  }

  return { reusedDecisionsByIndex, hunksNeedingJev };
}

/**
 * Update the chat's caching blueprint with freshly evaluated Jev decisions (and increment reuse counts).
 */
function updateBlueprint({
  prevBlueprint,
  epochId,
  hunks,
  decisions,
  windowTurns,
  currentTurnSeq = null,
  resolvedModel,
  nowMs = Date.now(),
}) {
  const next =
    prevBlueprint && prevBlueprint.version === BLUEPRINT_VERSION
      ? JSON.parse(JSON.stringify(prevBlueprint))
      : createEmptyBlueprint(epochId);

  next.epochId = epochId || next.epochId;
  next.turnsAnalyzed = Math.max(Number(next.turnsAnalyzed || 0), Number(windowTurns || 0));
  next.updatedAtMs = nowMs;
  if (resolvedModel) next.resolvedModel = resolvedModel;
  if (!next.slots || typeof next.slots !== 'object') next.slots = {};

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    const dec = decisions[i];
    if (!hunk || !dec || dec.action === 'rebase_reset') continue;

    const slotKey = computeSlotKey(hunk);
    // Never learn `removed + ignore_keep_frozen` into the blueprint: silently ignoring
    // future deletions risks stale state and must always be re-evaluated by Jev (H1-R32).
    if (hunk.changeKind === 'removed' && dec.action === 'ignore_keep_frozen') {
      delete next.slots[slotKey];
      continue;
    }

    const existing = next.slots[slotKey];
    const deltaChars = Math.max((hunk.beforeText || '').length, (hunk.afterText || '').length);

    if (dec.fromBlueprint && existing) {
      existing.hitCount = (existing.hitCount || 0) + 1;
      existing.lastSeenAtMs = nowMs;
      existing.typicalDeltaChars = Math.round(
        (Number(existing.typicalDeltaChars || deltaChars) * 2 + deltaChars) / 3
      );
      continue;
    }

    // Record / upgrade slot rule with independent per-slot observation & consistency counts (H5).
    const sameTurnRepeat =
      Number.isInteger(currentTurnSeq) &&
      Number.isInteger(existing?.lastObservedTurnSeq) &&
      existing.lastObservedTurnSeq === currentTurnSeq;
    const prevObserved = Number.isInteger(existing?.observedTurnCount)
      ? existing.observedTurnCount
      : existing
        ? Math.max(1, Number(existing.learnedFromTurns || 1) - 1)
        : 0;
    const prevConsistent = Number.isInteger(existing?.consistentTransitions)
      ? existing.consistentTransitions
      : existing
        ? Math.max(1, Number(existing.learnedFromTurns || 1) - 1)
        : 0;
    const currFieldSig = dec.action === 'ignore_keep_frozen' ? extractHunkIgnoreFieldSignature(hunk) : '';
    const decisionMatchesPrev = Boolean(
      existing &&
        existing.action === dec.action &&
        existing.boundaryLevel === dec.boundaryLevel &&
        existing.sourceCategory === dec.sourceCategory &&
        existing.changeKind === (hunk.changeKind || null) &&
        (dec.action !== 'ignore_keep_frozen' ||
          (currFieldSig && existing.learnedFieldSignature === currFieldSig))
    );
    const observedTurnCount = sameTurnRepeat ? Math.max(1, prevObserved) : prevObserved + 1;
    const consistentTransitions = sameTurnRepeat
      ? decisionMatchesPrev
        ? Math.max(1, prevConsistent)
        : 1
      : decisionMatchesPrev
        ? prevConsistent + 1
        : 1;
    // 1 consistent transition spans 2 turns (Baseline -> T2); 2 consistent transitions span 3 turns (T1->T2->T3).
    const learnedFromTurns = Math.min(3, consistentTransitions + 1);

    next.slots[slotKey] = {
      slotKey,
      changeKind: hunk.changeKind || null,
      ...(currFieldSig ? { learnedFieldSignature: currFieldSig } : {}),
      positionLabel: hunk.hints?.positionLabel || `${hunk.role} #${(hunk.messageIndex ?? 0) + 1}`,
      action: dec.action,
      boundaryLevel: dec.boundaryLevel,
      sourceCategory: dec.sourceCategory,
      priorityScore: dec.priorityScore,
      strongOverrideWarning: Boolean(dec.strongOverrideWarning),
      contradictionProb: dec.contradictionProb ?? 0,
      confidence: dec.actionConfidence ?? 0,
      boundaryConfidence: dec.boundaryConfidence ?? 0,
      sourceConfidence: dec.sourceConfidence ?? 0,
      observedTurnCount,
      consistentTransitions,
      ...(Number.isInteger(currentTurnSeq) ? { lastObservedTurnSeq: currentTurnSeq } : {}),
      learnedFromTurns,
      typicalDeltaChars: existing
        ? Math.round((Number(existing.typicalDeltaChars || deltaChars) + deltaChars) / 2)
        : deltaChars,
      hitCount: existing?.hitCount || 0,
      lastSeenAtMs: nowMs,
    };
  }

  // Cap stored blueprint slots to 24 most recently seen slots.
  const entries = Object.entries(next.slots);
  if (entries.length > 24) {
    entries.sort((a, b) => (b[1]?.lastSeenAtMs || 0) - (a[1]?.lastSeenAtMs || 0));
    next.slots = Object.fromEntries(entries.slice(0, 24));
  }

  return next;
}

  // ===== src/rebuilder.js =====
function createEpochId(nowMs = Date.now()) {
  return `ep-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
function createEmptyLedger(firstChatId, staticHash, epochId = createEpochId()) {
  return {
    version: LEDGER_VERSION,
    epochId,
    firstChatId: firstChatId || null,
    staticHash: staticHash || null,
    frozenTurnCount: 0,
    totalDeltaTokens: 0,
    turns: [],
  };
}

/**
 * Verify that all turns referenced via `ref` or `replaces` still exist in the active context.
 */
function validateLedgerIntegrity(ledger, activeChatIds, { frozenSentPrefix = null } = {}) {
  if (!ledger || ledger.version !== LEDGER_VERSION || !Array.isArray(ledger.turns)) {
    return { valid: false, reason: 'ledger_schema_invalid' };
  }
  if (ledger.turns.length === 0) {
    return { valid: true, reason: null };
  }

  // Filter turns whose anchored user message is still inside the active prompt window,
  // OR whose delta remains verified verbatim inside `frozenSentPrefix` (prefix-pinned evicted
  // sliding turns or split-range baked early turns, H3-R7, H3-R8).
  const hasPrefixVerify = Array.isArray(frozenSentPrefix);
  const isPinnedOrBakedPresent = (t) => {
    if (!t || !(t.pinnedToPrefix || t.bakedInFrozenPreChat)) return false;
    if (!t.text) return true;
    if (!hasPrefixVerify) return true;
    return frozenSentPrefix.some((m) => m && typeof m.content === 'string' && m.content.includes(t.text));
  };
  const survivingTurns = activeChatIds
    ? ledger.turns.filter((t) => t && t.id && (activeChatIds.has(t.id) || isPinnedOrBakedPresent(t)))
    : ledger.turns;

  if (survivingTurns.length !== ledger.turns.length) {
    // At least one delta-bearing turn scrolled out of context. Check if remaining turns have dangling refs.
    const availableLabels = new Set();
    for (const turn of survivingTurns) {
      for (const item of turn.items || []) {
        if (item.mode !== 'ref' && item.mode !== 'baseline_ref') availableLabels.add(item.contentLabel);
      }
    }
    for (const turn of survivingTurns) {
      for (const item of turn.items || []) {
        if (item.mode === 'ref' && !availableLabels.has(item.contentLabel)) {
          return { valid: false, reason: 'ledger_ref_evicted' };
        }
        if (item.mode === 'update' && item.replaces && !availableLabels.has(item.replaces)) {
          return { valid: false, reason: 'ledger_replaces_evicted' };
        }
      }
    }
    // Even without dangling refs, a previously frozen delta turn was evicted from prefix -> prefix shifted.
    return { valid: false, reason: 'ledger_turn_evicted' };
  }

  // Also verify internal ref/replaces consistency across all turns.
  const definedLabels = new Set();
  for (const turn of ledger.turns) {
    for (const item of turn.items || []) {
      if (item.mode === 'baseline_ref') continue;
      if (item.mode === 'ref' && !definedLabels.has(item.contentLabel)) {
        return { valid: false, reason: 'ledger_dangling_ref' };
      }
      if (item.mode === 'update' && item.replaces && !definedLabels.has(item.replaces)) {
        return { valid: false, reason: 'ledger_dangling_replaces' };
      }
      if (item.mode !== 'ref') {
        definedLabels.add(item.contentLabel);
      }
    }
  }

  return { valid: true, reason: null };
}

/**
 * Escape any built-in Jevcache wrapper tags inside relocated block content.
 */
function escapeDeltaTagContent(text) {
  const tags = [DELTA_TAGS.envelope, DELTA_TAGS.entry, DELTA_TAGS.retained].join('|');
  return String(text || '').replace(
    new RegExp(`<(\\/?)(${tags})(?=[\\s>/])`, 'gi'),
    '&lt;$1$2'
  );
}

function escapeXmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function priorityTier(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return 'normal';
  if (n >= 1.5) return 'high';
  if (n <= 0.5) return 'low';
  return 'normal';
}

/**
 * Build a human/LLM-friendly source label combining Jev's category + deterministic structural hints.
 */
function buildSourceLabel(hunk, decision, selectedCandidate = null) {
  const catLabel = SOURCE_CATEGORY_LABELS[decision.sourceCategory] || SOURCE_CATEGORY_LABELS.other_dynamic;
  const mdParts = [];
  const plainParts = [];
  if (hunk.hints?.matchedLorebook) {
    mdParts.push(`\`${hunk.hints.matchedLorebook}\``);
    plainParts.push(hunk.hints.matchedLorebook);
  }
  const structDisplay =
    selectedCandidate?.containerDisplayPath ||
    hunk.hints?.containerDisplayPath ||
    (selectedCandidate?.enclosingTag
      ? `<${selectedCandidate.enclosingTag}>`
      : hunk.hints?.enclosingTag
        ? `<${hunk.hints.enclosingTag}>`
        : selectedCandidate?.enclosingHeading || hunk.hints?.enclosingHeading || '');
  if (structDisplay) {
    mdParts.push(`\`${structDisplay}\``);
    plainParts.push(structDisplay);
  }
  const ownerDisplay =
    selectedCandidate?.ownerDisplayLabel ||
    selectedCandidate?.ownerLabel ||
    hunk.hints?.ownerDisplayLabel ||
    '';
  const subSectionDisplay =
    selectedCandidate?.subSectionDisplayLabel ||
    hunk.hints?.subSectionDisplayLabel ||
    '';
  if (ownerDisplay && !structDisplay.toLowerCase().includes(ownerDisplay.toLowerCase())) {
    const labelWithSub = subSectionDisplay ? `${ownerDisplay} > ${subSectionDisplay}` : ownerDisplay;
    mdParts.push(`[${labelWithSub}]`);
    plainParts.push(`[${labelWithSub}]`);
  } else if (subSectionDisplay && !structDisplay.toLowerCase().includes(subSectionDisplay.toLowerCase())) {
    mdParts.push(`[${subSectionDisplay}]`);
    plainParts.push(`[${subSectionDisplay}]`);
  }
  if (hunk.hints?.positionLabel) {
    mdParts.push(hunk.hints.positionLabel);
    plainParts.push(hunk.hints.positionLabel);
  }
  const mdOrigin = mdParts.length > 0 ? mdParts.join(' · ') : '프롬프트 본문';
  const plainOrigin = plainParts.length > 0 ? plainParts.join(' / ') : 'prompt';
  return {
    fullLabel: `${catLabel} · 출처: ${mdOrigin}`,
    shortLabel: `${catLabel} · ${mdParts[0] || mdOrigin}`,
    plainOrigin,
  };
}

const STRUCTURED_STATE_CATEGORIES = new Set([
  'status_tracker',
  'character_state',
  'world_state',
  'rules_constraint',
]);

/**
 * Build a stable ledger key for a relocated block so future updates to the same block
 * produce `update` + `replaces` instead of duplicates, while keeping every distinct
 * owner/container/field isolated and maintaining exact cross-granularity coverage links.
 */
function buildBlockIdentity(hunk, decision, selectedCandidate) {
  const isExplicitRootRemoval = Boolean(
    hunk.changeKind === 'removed' &&
      hunk.removedMeta?.explicitRootScope &&
      !hunk.removedMeta?.containerInstanceId
  );
  const tag = isExplicitRootRemoval ? '' : selectedCandidate?.enclosingTag || hunk.hints?.enclosingTag || '';
  const heading = isExplicitRootRemoval
    ? ''
    : selectedCandidate?.enclosingHeading || hunk.hints?.enclosingHeading || '';
  const instanceId = isExplicitRootRemoval
    ? ''
    : selectedCandidate?.containerInstanceId || hunk.hints?.containerInstanceId || '';
  const lore = hunk.hints?.matchedLorebook || '';
  const structAnchor = instanceId || tag || heading;
  // Combine lorebook hint with structural container instance path so two distinct instances
  // (`Member[id=alice]` vs `Member[id=bob]`) matching the same Lorebook never collapse!
  const containerAnchor =
    lore && structAnchor
      ? lore === structAnchor
        ? structAnchor
        : `lore:${encodeFieldToken(lore)}:${structAnchor}`
      : lore || structAnchor;
  const anchor = containerAnchor || hunk.hints?.stableKeySeed || hunk.id;
  // Persistent identity uses Epoch-stable message identity (`stableMessageId`) and excludes volatile
  // Jev `sourceCategory` so dynamic lorebook insertion shifts (`2 -> 3 -> 2`) and Jev category flips
  // (`status_tracker -> persona_character -> status_tracker`) keep continuous history (H1-R31).
  const stableMsgId =
    hunk.stableMessageId ||
    (hunk.isFrozenTailSlot ? `slot${Math.abs(hunk.messageIndex)}` : `idx${hunk.messageIndex}`);
  const baseScope = `msg:${hunk.role}:${stableMsgId}`;
  const wholeMessageKey = `${baseScope}:__msg__`;
  const scopePrefix = containerAnchor ? `${baseScope}:${containerAnchor}` : baseScope;
  const containerKey = containerAnchor ? scopePrefix : null;

  // Collect all enclosing ancestor container keys (for L0/L1 <-> L2 <-> L3 <-> L4 bidirectional invalidation)
  const rawAncestors = Array.isArray(selectedCandidate?.ancestorContainerIds)
    ? selectedCandidate.ancestorContainerIds
    : structAnchor
      ? [structAnchor]
      : [];
  const ancestorSet = new Set();
  if (containerKey) ancestorSet.add(containerKey);
  for (const ancId of rawAncestors) {
    if (!ancId) continue;
    ancestorSet.add(`${baseScope}:${ancId}`);
    if (lore && lore !== ancId) {
      ancestorSet.add(`${baseScope}:lore:${encodeFieldToken(lore)}:${ancId}`);
    }
  }
  ancestorSet.add(wholeMessageKey);
  const ancestorContainerKeys = [...ancestorSet];

  // Dedicated removal event identity (`${scopePrefix}:removed:...`): NEVER share L2/L3/L4
  // container keys, keep distinct removed owners/fields isolated in the same turn, forbid
  // past removal-notice `ref` reuse, and prevent partial deletions from superseding a parent
  // container (H1-R33).
  if (hunk.changeKind === 'removed') {
    const rm = hunk.removedMeta || null;
    const allScopes = rm
      ? [rm, ...(Array.isArray(rm.extraScopes) ? rm.extraScopes : [])]
      : [];
    const removedOwners = [];
    const seenOwnerKeys = new Set();
    const removedSpecs = [];
    const removedSubs = [];
    const seenSubs = new Set();
    let anyOverflow = false;
    for (const s of allScopes) {
      if (!s) continue;
      if (s.removedFieldCoverage === 'overflow') anyOverflow = true;
      for (const o of Array.isArray(s.removedOwners) ? s.removedOwners : []) {
        if (o?.key && !seenOwnerKeys.has(o.key)) {
          seenOwnerKeys.add(o.key);
          removedOwners.push(o);
        }
      }
      for (const sp of Array.isArray(s.removedFieldSpecs) ? s.removedFieldSpecs : []) {
        removedSpecs.push(s.containerInstanceId ? `${s.containerInstanceId}:${sp}` : sp);
      }
      for (const ss of Array.isArray(s.removedSubScopes) ? s.removedSubScopes : []) {
        if (!seenSubs.has(ss)) {
          seenSubs.add(ss);
          removedSubs.push(ss);
        }
      }
    }
    const detailTok =
      removedSpecs.length > 0 && !anyOverflow
        ? `:f:${hashText(removedSpecs.join('|'))}`
        : `:h:${hashText(String(hunk.beforeText || '').trim().slice(0, 200))}`;
    let remKey;
    if (hunk.isWholeMessageRemoved) {
      remKey = `${wholeMessageKey}:removed:${hashText(String(hunk.beforeText || '').slice(0, 200))}`;
    } else if (removedOwners.length === 1) {
      const owTok = encodeFieldToken(removedOwners[0].key);
      const subTok = removedSubs.length === 1 ? `:sub:${encodeFieldToken(removedSubs[0])}` : '';
      remKey = `${scopePrefix}:removed:owner:${owTok}${subTok}${detailTok}`;
    } else if (removedOwners.length > 1) {
      const owToks = removedOwners.map((o) => encodeFieldToken(o.key)).join(',');
      remKey = `${scopePrefix}:removed:owners:${owToks}${detailTok}`;
    } else if (removedSpecs.length > 0) {
      remKey = `${scopePrefix}:removed:fields:${hashText(removedSpecs.join('|'))}`;
    } else {
      remKey = `${scopePrefix}:removed:span:${hashText(String(hunk.beforeText || '').trim().slice(0, 200))}`;
    }
    return {
      key: remKey,
      containerKey: null,
      ancestorContainerKeys,
      coveredFieldKeys: null,
      isRemovalNotice: true,
      allowCrossKeyContentRef: false,
    };
  }

  // Additive chronological entries and distinct RAG memory episodes inside a frozen rolling tail
  // slot must NOT overwrite/supersede each other merely because they landed at the same line index;
  // key them by content-prefix hash so each episode keeps its own identity and hits `mode: 'ref'`
  // when re-retrieved at any line position!
  if (
    hunk.isFrozenTailSlot &&
    (hunk.changeKind === 'added' || decision.sourceCategory === 'memory_summary') &&
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph')
  ) {
    const stableAnchor = containerAnchor || 'mem';
    return {
      key: `${baseScope}:${stableAnchor}:${hashText(selectedCandidate.text.slice(0, 64))}`,
      containerKey: null,
      ancestorContainerKeys: decision.sourceCategory === 'memory_summary' ? null : ancestorContainerKeys,
      coveredFieldKeys: null,
      allowCrossKeyContentRef: decision.sourceCategory === 'memory_summary',
    };
  }

  const rawCoveredSpecs = Array.isArray(selectedCandidate?.coveredFieldSpecs)
    ? selectedCandidate.coveredFieldSpecs
    : null;
  const rawCovered = Array.isArray(selectedCandidate?.coveredFieldIds)
    ? selectedCandidate.coveredFieldIds
    : null;
  const buildCoveredKeysFromSpecs = (specs) => {
    if (!Array.isArray(specs) || specs.length === 0) return null;
    const out = [];
    for (const suf of specs) {
      out.push(`${scopePrefix}:${suf}`);
      if (lore && structAnchor && lore !== structAnchor) {
        out.push(`${baseScope}:${structAnchor}:${suf}`);
      }
    }
    return [...new Set(out)];
  };
  const buildLegacyCoveredKeys = (ids, ownerPrefix = '', occSuffix = '') => {
    if (!Array.isArray(ids) || ids.length === 0) return null;
    const out = [];
    for (const fid of ids) {
      const tok = encodeFieldToken(fid);
      out.push(`${scopePrefix}${ownerPrefix}:field:${tok}${occSuffix}`);
    }
    return [...new Set(out)];
  };

  // Whole-message granularity (`L4_message`) MUST always use its own dedicated `wholeMessageKey`
  // so it NEVER collides with an `L2_section` child key (`L2` editing Alice must never emit
  // `supersedes` for an `L4` entry that also carried Bob's state!).
  if (selectedCandidate?.level === 'L4_message') {
    return {
      key: wholeMessageKey,
      containerKey: wholeMessageKey,
      ancestorContainerKeys: [wholeMessageKey],
      isWholeMessage: true,
      wholeMessageKey,
      coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs) || buildLegacyCoveredKeys(rawCovered),
      coverageIncomplete: selectedCandidate.coverageComplete === false,
      allowCrossKeyContentRef: Boolean(hunk.isFrozenTailSlot || decision.sourceCategory === 'memory_summary'),
    };
  }

  // Sub-container granularity (L0_line / L1_paragraph): differentiate independent fields/lines
  // inside the same enclosing tag/heading/lorebook with canonical per-field or owner stability
  // that never depends on which sibling fields changed in the current turn.
  if (
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph')
  ) {
    const canonicalSuffixes = Array.isArray(selectedCandidate.fieldCanonicalSuffixes)
      ? selectedCandidate.fieldCanonicalSuffixes
      : null;
    const fieldIds = Array.isArray(selectedCandidate.fieldIds)
      ? selectedCandidate.fieldIds
      : extractStableFieldIds(selectedCandidate.text, { enclosingTag: tag });
    const relPos = Number.isInteger(selectedCandidate.relLineInContainer)
      ? `rel${selectedCandidate.relLineInContainer}`
      : Number.isInteger(selectedCandidate.lineStart)
        ? `line${selectedCandidate.lineStart}`
        : Number.isInteger(hunk.bLineStart)
          ? `line${hunk.bLineStart}`
          : null;
    const coverageIncomplete = selectedCandidate.coverageComplete === false;

    if (canonicalSuffixes && canonicalSuffixes.length > 0) {
      const uniqueness = selectedCandidate.fieldUniqueness || 'unique';
      const key =
        canonicalSuffixes.length === 1
          ? `${scopePrefix}:${canonicalSuffixes[0]}`
          : `${scopePrefix}:fields:${canonicalSuffixes.join('|')}`;
      return {
        key,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs || canonicalSuffixes),
        coverageIncomplete,
        ownerLabel: selectedCandidate.ownerLabel || null,
        subParaScope: selectedCandidate.subParaScope || null,
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        ambiguousFieldKey: uniqueness === 'unknown',
        allowCrossKeyContentRef: false,
      };
    }

    if (fieldIds && fieldIds.length > 0) {
      const uniqueness =
        selectedCandidate.fieldUniqueness ||
        (selectedCandidate.fieldDuplicateInContainer ? 'duplicate' : 'unique');
      const ownerPrefix =
        uniqueness === 'duplicate' && selectedCandidate.ownerLabel && selectedCandidate.ownerFieldUnique
          ? `:owner:${encodeFieldToken(selectedCandidate.ownerLabel)}`
          : '';
      const occSuffix =
        uniqueness === 'duplicate' && !ownerPrefix
          ? Number.isInteger(selectedCandidate.fieldOccurrenceOrdinal)
            ? `:occ${selectedCandidate.fieldOccurrenceOrdinal}`
            : relPos
              ? `:${relPos}`
              : `:${hunk.id}`
          : uniqueness === 'unknown'
            ? `:${relPos || hunk.id}`
            : '';

      const key =
        fieldIds.length === 1
          ? `${scopePrefix}${ownerPrefix}:field:${encodeFieldToken(fieldIds[0])}${occSuffix}`
          : `${scopePrefix}${ownerPrefix}:fields:${fieldIds.map(encodeFieldToken).join(',')}${occSuffix}`;
      return {
        key,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys:
          buildCoveredKeysFromSpecs(rawCoveredSpecs) ||
          buildLegacyCoveredKeys(rawCovered || fieldIds, ownerPrefix, occSuffix),
        coverageIncomplete,
        ownerLabel: selectedCandidate.ownerLabel || null,
        subParaScope: selectedCandidate.subParaScope || null,
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        ambiguousFieldKey: uniqueness === 'unknown',
        allowCrossKeyContentRef: false,
      };
    }

    // Owner-scoped L1 paragraph: distinguish the owner's primary header paragraph
    // (`[Alice]\nHP: 85\nRole: Knight` -> `para:owner:alice`) from independent subsequent
    // sub-paragraphs using their structural sub-scope (`sub:inventory`, `sub:bank`, `sub#1`, etc.)
    // so sibling paragraphs with identical field shapes NEVER overwrite or supersede each other (H1-R9, H1-R16)!
    if (
      selectedCandidate.level === 'L1_paragraph' &&
      selectedCandidate.ownerLabel &&
      selectedCandidate.ownerUniqueInContainer
    ) {
      const encOwner = encodeFieldToken(selectedCandidate.ownerLabel);
      const subScope = selectedCandidate.subParaScope || null;
      let paraKey;
      if (selectedCandidate.ownerHeaderInSpan !== false || subScope === 'main') {
        paraKey = `${scopePrefix}:para:owner:${encOwner}`;
      } else if (subScope) {
        paraKey = `${scopePrefix}:para:owner:${encOwner}:${subScope}`;
      } else if (Number.isInteger(selectedCandidate.ownerSubParaOrdinal)) {
        paraKey = `${scopePrefix}:para:owner:${encOwner}:sub#${selectedCandidate.ownerSubParaOrdinal}`;
      } else {
        paraKey = `${scopePrefix}:para:owner:${encOwner}:${relPos || hunk.id}`;
      }
      return {
        key: paraKey,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs),
        coverageIncomplete,
        ownerLabel: selectedCandidate.ownerLabel,
        subParaScope: subScope || (selectedCandidate.ownerHeaderInSpan !== false ? 'main' : null),
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        allowCrossKeyContentRef: false,
      };
    }

    if (containerAnchor && relPos) {
      const subKind = selectedCandidate.level === 'L1_paragraph' ? 'para' : 'line';
      return {
        key: `${scopePrefix}:${subKind}:${relPos}`,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs) || buildLegacyCoveredKeys(rawCovered),
        coverageIncomplete,
        positionalFallback: true,
        ownerLabel: selectedCandidate.ownerLabel || null,
        subParaScope: selectedCandidate.subParaScope || null,
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        containerLineCount: Number.isInteger(selectedCandidate.containerLineCount)
          ? selectedCandidate.containerLineCount
          : null,
        // Structurally anchored blocks (XML tags / Markdown sections / owners) NEVER cross-alias
        // via Epoch content hash; reserve cross-key hash reuse for movable RAG memory chunks (H1-R12).
        allowCrossKeyContentRef: Boolean(
          hunk.isFrozenTailSlot ||
            (decision.sourceCategory === 'memory_summary' && !structAnchor && !selectedCandidate.ownerLabel)
        ),
      };
    }
  }

  const allowCrossKeyContentRef = Boolean(
    hunk.isFrozenTailSlot ||
      (decision.sourceCategory === 'memory_summary' && !structAnchor)
  );
  return {
    key: `${baseScope}:${anchor}`,
    containerKey,
    ancestorContainerKeys,
    coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs) || buildLegacyCoveredKeys(rawCovered),
    coverageIncomplete: selectedCandidate?.coverageComplete === false,
    allowCrossKeyContentRef,
  };
}

function buildBlockKey(hunk, decision, selectedCandidate) {
  return buildBlockIdentity(hunk, decision, selectedCandidate).key;
}

/**
 * Format the structured XML + Markdown tail block for the current turn's relocated items.
 */
function formatDeltaMarkdown(turnLabel, items) {
  const activeItems = items.filter((it) => it.mode !== 'ref' && it.mode !== 'baseline_ref');
  const refItems = items.filter((it) => it.mode === 'ref' || it.mode === 'baseline_ref');

  if (activeItems.length === 0 && refItems.length === 0) {
    return '';
  }

  // Sort active items by priority ascending so highest-priority blocks sit closest to the end
  // (strongest LLM recency attention).
  const sortedActive = [...activeItems].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));

  const lines = [
    `<${DELTA_TAGS.envelope} turn="${turnLabel}" authority="latest_overrides_earlier">`,
    '> System reference block (NOT spoken by the user). These entries are newly activated or updated context for this turn, relocated here to keep the earlier prompt prefix cacheable. If any entry conflicts with earlier context, ALWAYS treat this block as the current authoritative truth.',
  ];

  const hasSupersedes = sortedActive.some((it) => it.mode === 'update' && it.replaces);
  if (hasSupersedes) {
    lines.push('> Entries with `supersedes` completely replace the referenced earlier entry.');
  }

  for (const item of sortedActive) {
    const attrs = [
      `id="${escapeXmlAttr(item.contentLabel)}"`,
      `category="${escapeXmlAttr(item.sourceCategory || 'other_dynamic')}"`,
      `origin="${escapeXmlAttr(item.plainOrigin || item.shortLabel || 'prompt')}"`,
      `priority="${priorityTier(item.priority)}"`,
    ];
    if (item.mode === 'update' && item.replaces) {
      attrs.push(`supersedes="${escapeXmlAttr(item.replaces)}"`);
    }
    if (item.strongOverrideWarning) {
      attrs.push('conflict_override="true"');
    }

    const mdMeta = [`ref: ${item.contentLabel}`];
    if (item.mode === 'update' && item.replaces) {
      mdMeta.push(`supersedes: ${item.replaces}`);
    }
    if (item.strongOverrideWarning) {
      mdMeta.push('latest overrides earlier');
    }

    lines.push('');
    lines.push(`<${DELTA_TAGS.entry} ${attrs.join(' ')}>`);
    lines.push(`### [${item.sourceLabel}] (${mdMeta.map((m) => `\`${m}\``).join(', ')})`);
    lines.push(escapeDeltaTagContent(item.text));
    lines.push(`</${DELTA_TAGS.entry}>`);
  }

  if (refItems.length > 0) {
    const retainedRefs = refItems.filter((r) => !r.modifiedReappearance);
    const reactivatedRefs = refItems.filter((r) => r.modifiedReappearance);
    lines.push('');
    lines.push(`<${DELTA_TAGS.retained}>`);
    if (retainedRefs.length > 0) {
      const refs = retainedRefs.map((r) => `\`${r.contentLabel}\` (${r.shortLabel})`).join(', ');
      lines.push(`Still active from earlier updates without change (do not discard): ${refs}`);
    }
    if (reactivatedRefs.length > 0) {
      const refs = reactivatedRefs.map((r) => `\`${r.contentLabel}\` (${r.shortLabel})`).join(', ');
      lines.push(`Reactivated from baseline with the updates above applied (do not treat as removed): ${refs}`);
    }
    lines.push(`</${DELTA_TAGS.retained}>`);
  }

  lines.push(`</${DELTA_TAGS.envelope}>`);
  return lines.join('\n');
}

function getFrozenPreChat(scopeState, chatMessageIds) {
  if (Array.isArray(scopeState?.frozenPreChat)) {
    return scopeState.frozenPreChat;
  }
  if (Array.isArray(scopeState?.frozenSentPrefix)) {
    return extractPrefixZone(scopeState.frozenSentPrefix, chatMessageIds).preChatMessages;
  }
  return [];
}

/**
 * In sliding-window mode, preserve evicted turns' deltas verbatim as append-only pinned blocks
 * right after `workingFrozenPreChat` instead of evicting and re-packing them into Turn N's delta.
 * Once a turn is marked `pinnedToPrefix`, it stays at its exact chronological prefix position
 * for the rest of the Epoch so Turn 1..K deltas remain 100% byte-identical and cacheable.
 */
/**
 * Strip the occurrence-disambiguation suffix (`#2`, `#3`, ...) that `findActiveTurn` appends
 * to duplicate `anon:` turn IDs so occurrence tracking and `occMapById` consistently key by
 * the canonical base turn ID returned by `getTurnMessageId` (H3-R4).
 */
function normalizeTurnBaseId(turnId) {
  if (typeof turnId !== 'string') return '';
  return turnId.startsWith('anon:') ? turnId.replace(/#\d+$/, '') : turnId;
}

function partitionSlidingLedgerTurns(
  ledger,
  activeTurnIds,
  currentActiveUserId = null,
  { occMapById = null, currentActiveOrdinal = null, bakedDeltaTexts = null } = {}
) {
  const turns = Array.isArray(ledger?.turns) ? ledger.turns : [];
  const pinnedTurns = [];
  const anchoredTurns = [];
  const currActiveBaseId = currentActiveUserId ? normalizeTurnBaseId(currentActiveUserId) : null;

  // First pass: remap ordinal-bearing turns using exact previous-to-current occurrence mapping
  // (`occMapById`) so evicted duplicate occurrences (e.g. X1 when X2/X3 survive) become pinned
  // and surviving occurrences update their window-relative ordinal (e.g. X2: 1 -> 0) (H3-R4).
  // Turns already baked verbatim inside a split-range `workingFrozenPreChat` are marked
  // `bakedInFrozenPreChat` and omitted from both pinned and anchored lists so they are never
  // emitted twice (H3-R7).
  const occupiedCurrOccsById = new Map();
  const reserveOcc = (id, occ) => {
    let s = occupiedCurrOccsById.get(id);
    if (!s) {
      s = new Set();
      occupiedCurrOccsById.set(id, s);
    }
    s.add(occ);
  };
  if (currActiveBaseId && Number.isInteger(currentActiveOrdinal) && currentActiveOrdinal >= 0) {
    reserveOcc(currActiveBaseId, currentActiveOrdinal);
  }

  const decisionByIdx = new Map();
  const legacyIndicesById = new Map();

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t || !t.text) continue;
    if (t.bakedInFrozenPreChat || (bakedDeltaTexts && bakedDeltaTexts.has(t.text))) {
      t.bakedInFrozenPreChat = true;
      decisionByIdx.set(i, 'baked');
      continue;
    }
    if (t.pinnedToPrefix) {
      decisionByIdx.set(i, 'pin');
      continue;
    }
    const baseId = normalizeTurnBaseId(t.id);
    const stillActive = Boolean(
      baseId && activeTurnIds && (activeTurnIds.has(t.id) || activeTurnIds.has(baseId))
    );
    if (!stillActive) {
      t.pinnedToPrefix = true;
      decisionByIdx.set(i, 'pin');
      continue;
    }

    const hasOrdinal = Number.isInteger(t.anchorSameIdOrdinal) && t.anchorSameIdOrdinal >= 0;
    if (hasOrdinal) {
      let nextOrdinal = t.anchorSameIdOrdinal;
      if (occMapById) {
        const idMap = occMapById.get(baseId);
        if (!idMap || !idMap.has(t.anchorSameIdOrdinal)) {
          t.pinnedToPrefix = true;
          decisionByIdx.set(i, 'pin');
          continue;
        }
        nextOrdinal = idMap.get(t.anchorSameIdOrdinal);
      }
      const collidesWithCurrent = Boolean(
        currActiveBaseId &&
          baseId === currActiveBaseId &&
          (!Number.isInteger(currentActiveOrdinal) || nextOrdinal === currentActiveOrdinal)
      );
      if (collidesWithCurrent) {
        t.pinnedToPrefix = true;
        decisionByIdx.set(i, 'pin');
      } else {
        t.anchorSameIdOrdinal = nextOrdinal;
        reserveOcc(baseId, nextOrdinal);
        decisionByIdx.set(i, 'anchor');
      }
    } else {
      let arr = legacyIndicesById.get(baseId);
      if (!arr) {
        arr = [];
        legacyIndicesById.set(baseId, arr);
      }
      arr.push(i);
    }
  }

  // Second pass: resolve legacy turns (without stored ordinal) against unoccupied surviving
  // occurrences so evicted legacy occurrences pin cleanly instead of colliding with ordinal turns.
  for (const [turnBaseId, idxList] of legacyIndicesById.entries()) {
    if (occMapById) {
      const idMap = occMapById.get(turnBaseId);
      const occOccupied = occupiedCurrOccsById.get(turnBaseId) || new Set();
      const freeSurviving = idMap
        ? [...idMap.values()].filter((occ) => !occOccupied.has(occ)).sort((a, b) => a - b)
        : [];
      const evictCount = Math.max(0, idxList.length - freeSurviving.length);
      for (let k = 0; k < idxList.length; k++) {
        const turnIdx = idxList[k];
        const t = turns[turnIdx];
        if (k < evictCount) {
          t.pinnedToPrefix = true;
          decisionByIdx.set(turnIdx, 'pin');
        } else {
          const assignedOcc = freeSurviving[freeSurviving.length - (idxList.length - k)];
          t.anchorSameIdOrdinal = assignedOcc;
          reserveOcc(turnBaseId, assignedOcc);
          decisionByIdx.set(turnIdx, 'anchor');
        }
      }
    } else {
      for (const turnIdx of idxList) {
        const t = turns[turnIdx];
        const collidesWithCurrent = Boolean(
          currActiveBaseId &&
            turnBaseId === currActiveBaseId &&
            (!Number.isInteger(currentActiveOrdinal) || currentActiveOrdinal === 0)
        );
        if (collidesWithCurrent) {
          t.pinnedToPrefix = true;
          decisionByIdx.set(turnIdx, 'pin');
        } else {
          decisionByIdx.set(turnIdx, 'anchor');
        }
      }
    }
  }

  for (let i = 0; i < turns.length; i++) {
    const d = decisionByIdx.get(i);
    if (d === 'pin') pinnedTurns.push(turns[i]);
    else if (d === 'anchor') anchoredTurns.push(turns[i]);
  }

  return { pinnedTurns, anchoredTurns };
}

function evaluateCommonEpochPolicyReset(prevScopeState, settings, nowMs) {
  const ledger = prevScopeState?.ledger;
  if (!ledger) return { shouldReset: false, reason: null };
  const hasAccumulatedTurns = Array.isArray(ledger.turns) && ledger.turns.length > 0;
  const hasPooledLorebooks = Number(prevScopeState?.lorebookPool?.totalPoolEntries || 0) > 0;

  // Inactivity TTL expired AND accumulated delta or pooled lorebooks exist (implicit cache already expired on server)
  const ttlMs = Math.max(0, Number(settings?.implicitTtlSeconds || 0)) * 1000;
  if (
    ttlMs > 0 &&
    (hasAccumulatedTurns || hasPooledLorebooks) &&
    Number.isFinite(prevScopeState.lastRequestAtMs) &&
    nowMs - prevScopeState.lastRequestAtMs >= ttlMs
  ) {
    return { shouldReset: true, reason: 'implicit_ttl_expired' };
  }

  // Break-even thresholds: accumulated delta tokens or consecutive frozen turns exceeded
  const maxDeltaTokens = settings?.maxDeltaTokens ?? 16000;
  if (hasAccumulatedTurns && ledger.totalDeltaTokens >= maxDeltaTokens) {
    return { shouldReset: true, reason: 'delta_tokens_limit' };
  }

  const maxFrozenTurns = settings?.maxFrozenTurns ?? 12;
  if (hasAccumulatedTurns && ledger.frozenTurnCount >= maxFrozenTurns) {
    return { shouldReset: true, reason: 'frozen_turns_limit' };
  }

  // P1-LB-R5: Enforce lowered Lorebook Reference Pool ceilings against an existing Epoch pool.
  const poolTokens = Number(prevScopeState?.lorebookPool?.totalPoolTokens || 0);
  const poolEntries = Number(prevScopeState?.lorebookPool?.totalPoolEntries || 0);
  const maxPoolTokens =
    settings?.maxLorebookPoolTokens ?? DEFAULT_SETTINGS.maxLorebookPoolTokens;
  const maxPoolEntries =
    settings?.maxLorebookPoolEntries ?? DEFAULT_SETTINGS.maxLorebookPoolEntries;
  if (poolEntries > 0 && (poolTokens > maxPoolTokens || poolEntries > maxPoolEntries)) {
    return { shouldReset: true, reason: 'lorebook_pool_limit' };
  }

  return { shouldReset: false, reason: null };
}

/**
 * Check automatic Epoch Reset (break-even / TTL / integrity / rewrite) conditions BEFORE calling Jev.
 */
function evaluatePreJevEpochReset({
  prevScopeState,
  currRawMessages,
  diffSummary,
  rewrittenHistory,
  chatMessageIds,
  chatMeta = null,
  settings,
  postCountOverride = null,
  nowMs = Date.now(),
}) {
  if (!prevScopeState || !prevScopeState.ledger || !Array.isArray(prevScopeState.frozenSentPrefix)) {
    return { shouldReset: true, reason: 'no_baseline' };
  }

  const ledger = prevScopeState.ledger;
  const currZone = extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, postCountOverride);
  const frozenPreChat = getFrozenPreChat(prevScopeState, chatMessageIds);

  // Genuine mid-chat deletion, chat clear, or edited/deleted anonymous assistant dialogue always
  // triggers a clean rebase so stale/edited assistant replies never survive in frozenSentPrefix or
  // get relocated into user-role deltas (H6-R30, H6-R34).
  if (
    rewrittenHistory &&
    (rewrittenHistory.midDeletedCount > 0 ||
      rewrittenHistory.chatCleared ||
      rewrittenHistory.anonAssistantHistoryMutated)
  ) {
    return {
      shouldReset: true,
      reason:
        rewrittenHistory.midDeletedCount > 0 || rewrittenHistory.chatCleared
          ? 'past_chat_deleted'
          : 'past_chat_rewritten',
    };
  }

  const isSlidingWindow = Boolean(
    rewrittenHistory &&
      rewrittenHistory.frontTrimmedCount > 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      frozenPreChat.length > 0
  );

  const activeTurnIds = new Set(
    currZone.part.chatIndices.map(
      (idx) => currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(currRawMessages[idx], idx)
    )
  );

  // In append-only mode with stripped `memo` (`anon:` content-hash IDs), a sibling plugin may
  // slightly reformat a prior turn's text while the chat grows cleanly. Because that turn's delta
  // remains verbatim inside `prevScopeState.frozenSentPrefix`, its refs/replaces stay 100% intact.
  const isCleanGrowingAppend = Boolean(
    !isSlidingWindow &&
      rewrittenHistory &&
      rewrittenHistory.frontTrimmedCount === 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      (rewrittenHistory.currChatCount > rewrittenHistory.prevChatCount ||
        rewrittenHistory.growingMarkerShift)
  );
  if (isCleanGrowingAppend && Array.isArray(ledger.turns) && ledger.turns.length > 0) {
    for (const t of ledger.turns) {
      if (!t || !t.id || activeTurnIds.has(t.id) || !t.id.startsWith('anon:')) continue;
      if (
        t.text &&
        prevScopeState.frozenSentPrefix.some(
          (m) => m && typeof m.content === 'string' && m.content.includes(t.text)
        )
      ) {
        activeTurnIds.add(t.id);
      }
    }
  }

  // 1. Context window shift / ledger integrity check
  const isBaselineShiftedSuffixTransition =
    Number.isInteger(postCountOverride) && postCountOverride > 0 && ledger.turns.length === 0;
  if (!isSlidingWindow) {
    if (
      !isBaselineShiftedSuffixTransition &&
      !rewrittenHistory?.growingMarkerShift &&
      ledger.firstChatId &&
      currZone.part.firstChatId &&
      ledger.firstChatId !== currZone.part.firstChatId
    ) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
    const integrity = validateLedgerIntegrity(ledger, activeTurnIds, {
      frozenSentPrefix: prevScopeState.frozenSentPrefix,
    });
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
  } else {
    // In sliding-window mode, evicted turns stay pinned verbatim right after frozenPreChat,
    // so internal ref/replaces integrity holds across the entire Epoch (verify internal consistency).
    const integrity = validateLedgerIntegrity(ledger, null);
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
  }

  // 2 & 3. Common Epoch policy checks (inactivity TTL, accumulated delta tokens, consecutive frozen turns)
  const policyReset = evaluateCommonEpochPolicyReset(prevScopeState, settings, nowMs);
  if (policyReset.shouldReset) {
    return policyReset;
  }

  // 4. Multimodal attachment mutation forces clean rebase (cannot be faithfully represented as text delta, H4)
  if (diffSummary?.multimodalChanged) {
    return { shouldReset: true, reason: 'multimodal_changed' };
  }

  // 5. Prefix change ratio exceeded threshold
  const maxChangeRatio = settings?.maxChangeRatio ?? 0.3;
  if (diffSummary && diffSummary.changeRatio > maxChangeRatio) {
    return { shouldReset: true, reason: 'change_ratio_exceeded' };
  }

  return { shouldReset: false, reason: null };
}

/**
 * Evaluate post-Jev decisions to see if Jev recommended a rebase_reset or severe contradiction.
 */
function evaluatePostJevEpochReset(hunks, decisions, settings) {
  let severeCount = 0;
  let rebaseShare = 0;
  const maxChangeRatio = settings?.maxChangeRatio ?? 0.3;

  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i];
    if (!d) continue;
    const h = hunks[i];
    if (d.action === 'rebase_reset') {
      return { shouldReset: true, reason: 'jev_rebase_reset', hunkId: h?.id };
    }
    if (d.severeContradiction) {
      severeCount += 1;
      rebaseShare += h?.prefixShare || 0;
    }
  }

  if (severeCount >= 2 || rebaseShare >= maxChangeRatio * 0.6) {
    return { shouldReset: true, reason: 'jev_severe_contradiction' };
  }

  return { shouldReset: false, reason: null };
}

/**
 * Insert the formatted delta block into the new tail messages according to `insertPosition`.
 */
function appendDeltaToUserMessage(target, deltaText) {
  if (!target || typeof target !== 'object') return target;
  if (Array.isArray(target.content)) {
    return {
      ...target,
      content: [...target.content, { type: 'text', text: `\n\n${deltaText}` }],
    };
  }
  if (Array.isArray(target.parts)) {
    return {
      ...target,
      parts: [...target.parts, { text: `\n\n${deltaText}` }],
    };
  }
  return {
    ...target,
    content: `${target.content || ''}\n\n${deltaText}`,
  };
}

function assembleTailWithDelta(newTailMessages, deltaText, insertPosition, hasShiftedPostSuffix = false) {
  const tail = cloneMessages(newTailMessages);
  if (!deltaText) return tail;

  const deltaMsg = {
    role: 'user',
    name: DELTA_MSG_NAME,
    content: deltaText,
  };

  // When a shifted post-chat suffix carries the active user turn (e.g. [depthCard, activeUser, ...postCards]),
  // a newly appended tail like [prevUser, prevAssistant] ends with a non-user message: place the current turn's
  // delta at the very end of `tail` (right before the active turn in `postMessages`) so it stays chronologically
  // aligned and never merges into `prevUser`.
  if (hasShiftedPostSuffix && tail.length > 0 && tail[tail.length - 1]?.role !== 'user') {
    tail.push(deltaMsg);
    return tail;
  }

  // Find the last actual user message inside the newly added tail.
  let lastUserIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i] && tail[i].role === 'user' && !isJevcacheSyntheticMessage(tail[i])) {
      lastUserIdx = i;
      break;
    }
  }

  if (insertPosition === 'append_last_user' && lastUserIdx >= 0) {
    tail[lastUserIdx] = appendDeltaToUserMessage(tail[lastUserIdx], deltaText);
    return tail;
  }

  if (insertPosition === 'after_last_user' && lastUserIdx >= 0) {
    tail.splice(lastUserIdx + 1, 0, deltaMsg);
    return tail;
  }

  // Default: 'before_last_user' (or at end if no user message in tail)
  if (lastUserIdx >= 0) {
    tail.splice(lastUserIdx, 0, deltaMsg);
    return tail;
  }

  tail.push(deltaMsg);
  return tail;
}

/**
 * Project a canonical full-request `partitionMessages` result onto a `[startOffset, endOffset)`
 * chat slice so rescued active-user anchors and chat membership remain 100% consistent across
 * diffing, ordinal computation, sliding alignment, and assembly (H3-R14).
 */
function slicePartitionForChatRange(fullPart, startOffset, endOffset) {
  if (!fullPart || !Array.isArray(fullPart.chatIndices)) return null;
  const chatIndices = [];
  const rescuedAnchors = new Map();
  for (const idx of fullPart.chatIndices) {
    if (idx >= startOffset && idx < endOffset) {
      const rel = idx - startOffset;
      chatIndices.push(rel);
      if (fullPart.rescuedAnchors?.has(idx)) {
        rescuedAnchors.set(rel, fullPart.rescuedAnchors.get(idx));
      }
    }
  }
  return { chatIndices, rescuedAnchors };
}

function buildSavedRescuedChatMeta(rawList, part, chatMessageIds, chatMeta) {
  if (!part) return null;
  const trimmedPrefills =
    Number.isInteger(part.trimmedTrailingPrefillCount) && part.trimmedTrailingPrefillCount > 0
      ? part.trimmedTrailingPrefillCount
      : 0;
  const data = typeof chatMeta?.lastActiveUserData === 'string' ? chatMeta.lastActiveUserData.trim() : '';
  const lastIdx = part.chatEnd;
  const lastMsg = lastIdx >= 0 ? rawList[lastIdx] : null;
  const lastMemo = typeof lastMsg?.memo === 'string' ? lastMsg.memo.trim() : '';
  const wasRescued = Boolean(
    data &&
      (part.rescuedAnchors?.size > 0 ||
        (part.hasExplicitMarkers &&
          lastMsg &&
          lastMsg.role === 'user' &&
          lastMsg.removable !== true &&
          !(lastMemo && chatMessageIds && chatMessageIds.has(lastMemo))))
  );
  // Always persist authoritative `trimmedTrailingPrefillCount` (including `0`) so historical
  // partitioning never re-classifies edited/deleted assistant dialogue as a trailing prefill (H6-R30).
  return {
    ...(wasRescued
      ? {
          lastActiveUserData: data,
          lastActiveUserChatId:
            typeof chatMeta?.lastActiveUserChatId === 'string' ? chatMeta.lastActiveUserChatId.trim() : '',
        }
      : {}),
    trimmedTrailingPrefillCount: trimmedPrefills,
  };
}

/**
 * Maintain a bounded chronological list of previously-rescued turn anchors (`{ chatId, contentNorm, role }`)
 * so stripped-marker messages retain their historical turn correspondence across subsequent sliding turns
 * and Continue requests (H3-R17).
 */
function buildUpdatedHistoricalRescuedAnchors(prevAnchors, rawList, part, chatMessageIds, chatMeta) {
  const byId = new Map();
  const storeIdToIndex = chatMeta?.chatIdToIndex instanceof Map ? chatMeta.chatIdToIndex : null;
  if (Array.isArray(prevAnchors)) {
    for (const a of prevAnchors) {
      if (a && typeof a.chatId === 'string' && a.chatId.trim() && typeof a.contentNorm === 'string' && a.contentNorm.trim()) {
        const id = a.chatId.trim();
        byId.set(id, {
          chatId: id,
          contentNorm: a.contentNorm.trim(),
          role: a.role || 'user',
          ...(typeof a.prevAnchorId === 'string' && a.prevAnchorId.trim() ? { prevAnchorId: a.prevAnchorId.trim() } : {}),
          ...(typeof a.nextAnchorId === 'string' && a.nextAnchorId.trim() ? { nextAnchorId: a.nextAnchorId.trim() } : {}),
          ...(a.hadNewerTurn ? { hadNewerTurn: true } : {}),
          ...(storeIdToIndex && storeIdToIndex.has(id)
            ? { storeIndex: storeIdToIndex.get(id) }
            : Number.isInteger(a.storeIndex)
              ? { storeIndex: a.storeIndex }
              : {}),
        });
      }
    }
  }

  // Build ordered chat ID list for the current turn so every rescued anchor records its exact
  // surrounding chronological anchors (`prevAnchorId` / `nextAnchorId`) and whether any newer turn
  // has appeared after it (H3-R18, H3-R19).
  const orderedIndices = Array.isArray(part?.chatIndices) ? part.chatIndices : [];
  const orderedIds = orderedIndices.map((idx) => {
    const rId = part?.rescuedAnchors?.get(idx);
    if (typeof rId === 'string' && rId.trim()) return rId.trim();
    const mm = typeof rawList?.[idx]?.memo === 'string' ? rawList[idx].memo.trim() : '';
    return mm || null;
  });
  const posByIdx = new Map();
  for (let p = 0; p < orderedIndices.length; p++) posByIdx.set(orderedIndices[p], p);

  const lastOrderedId = orderedIds.length > 0 ? orderedIds[orderedIds.length - 1] : null;
  if (lastOrderedId) {
    for (const [aid, entry] of byId.entries()) {
      if (aid !== lastOrderedId && !entry.hadNewerTurn) {
        entry.hadNewerTurn = true;
      }
    }
  }

  if (part?.rescuedAnchors && part.rescuedAnchors.size > 0) {
    for (const [idx, anchorId] of part.rescuedAnchors.entries()) {
      const m = rawList?.[idx];
      const id = typeof anchorId === 'string' ? anchorId.trim() : '';
      const norm = typeof m?.content === 'string' ? m.content.replace(/\r\n?/g, '\n').trim() : '';
      if (!id || !norm) continue;
      const existing = byId.get(id) || {};
      const pos = posByIdx.get(idx);
      let prevAnchorId = existing.prevAnchorId || null;
      let nextAnchorId = existing.nextAnchorId || null;
      let hadNewerTurn = Boolean(existing.hadNewerTurn);
      if (Number.isInteger(pos)) {
        for (let k = pos - 1; k >= 0; k--) {
          if (orderedIds[k]) {
            prevAnchorId = orderedIds[k];
            break;
          }
        }
        for (let k = pos + 1; k < orderedIds.length; k++) {
          if (orderedIds[k]) {
            nextAnchorId = orderedIds[k];
            hadNewerTurn = true;
            break;
          }
        }
        if (pos < orderedIndices.length - 1) hadNewerTurn = true;
      }
      const storeIndex =
        storeIdToIndex && storeIdToIndex.has(id)
          ? storeIdToIndex.get(id)
          : Number.isInteger(existing.storeIndex)
            ? existing.storeIndex
            : null;
      byId.set(id, {
        chatId: id,
        contentNorm: norm,
        role: m.role || 'user',
        ...(prevAnchorId ? { prevAnchorId } : {}),
        ...(nextAnchorId ? { nextAnchorId } : {}),
        ...(hadNewerTurn ? { hadNewerTurn: true } : {}),
        ...(storeIndex !== null ? { storeIndex } : {}),
      });
    }
  }
  const savedActive = buildSavedRescuedChatMeta(rawList, part, chatMessageIds, chatMeta);
  if (savedActive?.lastActiveUserChatId && savedActive?.lastActiveUserData) {
    const id = savedActive.lastActiveUserChatId.trim();
    const norm = savedActive.lastActiveUserData.replace(/\r\n?/g, '\n').trim();
    if (id && norm && !byId.has(id)) {
      const storeIndex = storeIdToIndex && storeIdToIndex.has(id) ? storeIdToIndex.get(id) : null;
      let prevAnchorId = null;
      for (let k = orderedIds.length - 1; k >= 0; k--) {
        if (orderedIds[k] && orderedIds[k] !== id) {
          prevAnchorId = orderedIds[k];
          break;
        }
      }
      byId.set(id, {
        chatId: id,
        contentNorm: norm,
        role: 'user',
        ...(prevAnchorId ? { prevAnchorId } : {}),
        ...(storeIndex !== null ? { storeIndex } : {}),
      });
    }
  }
  const list = [...byId.values()];
  return list.length > 32 ? list.slice(-32) : list;
}

function withHistoricalRescuedAnchors(meta, historicalAnchors, { historical = false } = {}) {
  const hasAnchors = Array.isArray(historicalAnchors) && historicalAnchors.length > 0;
  if (!hasAnchors && !historical) {
    return meta || null;
  }
  const base = meta && typeof meta === 'object' ? { ...meta } : {};
  if (historical) {
    // Historical partitions must rely solely on their own recorded prefill count (never live store
    // fingerprints, which lose edited/deleted historical assistant turns, H6-R30).
    delete base.storeTurnFingerprints;
    if (!Number.isInteger(base.trimmedTrailingPrefillCount)) {
      base.trimmedTrailingPrefillCount = 0;
    }
  }
  if (hasAnchors) {
    base.historicalRescuedAnchors = historicalAnchors;
  }
  return base;
}

/**
 * Compute the 0-based same-ID occurrence ordinal of the latest message matching `targetTurnId`
 * inside `chatMessages`, so duplicate resolved turn IDs (e.g. repeated anonymous `"Continue"` turns)
 * stay pinned to their exact original occurrence across subsequent sliding turns & Continue (H3-R3, H3-R14).
 */
function computeAnchorSameIdOrdinal(
  chatMessages,
  chatStartOffset,
  targetTurnId,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const baseTargetId = normalizeTurnBaseId(targetTurnId);
  if (!baseTargetId || !Array.isArray(chatMessages) || chatMessages.length === 0) return null;
  const part = canonicalPart || partitionMessages(chatMessages, chatMessageIds, chatMeta);
  const indices = part.chatIndices.length > 0 ? part.chatIndices : null;
  let lastIdx = -1;
  let count = 0;
  if (indices) {
    for (const i of indices) {
      const m = chatMessages[i];
      if (!m || isDeltaMessage(m)) continue;
      const id = part.rescuedAnchors?.get(i) || getTurnMessageId(m, chatStartOffset + i);
      if (id === baseTargetId) {
        lastIdx = i;
        count += 1;
      }
    }
  } else {
    for (let i = 0; i < chatMessages.length; i++) {
      if (getTurnMessageId(chatMessages[i], chatStartOffset + i) === baseTargetId) {
        lastIdx = i;
        count += 1;
      }
    }
  }
  return lastIdx >= 0 ? count - 1 : null;
}

/**
 * Reassemble the sliding chat tail (after frozenPreChat) by:
 * 1. Emitting previously pinned (evicted) sliding-window deltas verbatim in chronological order
 *    right after `workingFrozenPreChat` so prior deltas stay 100% byte-identical and cacheable.
 * 2. Re-attaching still-in-window ledger deltas to their exact occurrence index (preventing
 *    duplicate resolved turn IDs from jumping backward onto earlier occurrences, H3-R3) and
 *    placing the current turn's delta according to `insertPosition`.
 */
function assembleSlidingChatWithDeltas(
  currChatMessages,
  chatStartOffset,
  pinnedTurns,
  anchoredTurns,
  activeUserId,
  currentDeltaText,
  insertPosition,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const out = [];

  for (const t of Array.isArray(pinnedTurns) ? pinnedTurns : []) {
    if (t && t.text) {
      out.push({
        role: 'user',
        name: DELTA_MSG_NAME,
        content: t.text,
      });
    }
  }

  const part = canonicalPart || partitionMessages(currChatMessages, chatMessageIds, chatMeta);
  const chatTurnIndices = part.chatIndices.length > 0 ? part.chatIndices : null;
  const indicesById = new Map();
  if (chatTurnIndices) {
    for (const i of chatTurnIndices) {
      const m = currChatMessages[i];
      if (!m || isDeltaMessage(m)) continue;
      const id = part.rescuedAnchors?.get(i) || getTurnMessageId(m, chatStartOffset + i);
      let arr = indicesById.get(id);
      if (!arr) {
        arr = [];
        indicesById.set(id, arr);
      }
      arr.push(i);
    }
  } else {
    for (let i = 0; i < currChatMessages.length; i++) {
      const id = getTurnMessageId(currChatMessages[i], chatStartOffset + i);
      let arr = indicesById.get(id);
      if (!arr) {
        arr = [];
        indicesById.set(id, arr);
      }
      arr.push(i);
    }
  }

  const anchoredByTurnId = new Map();
  for (const t of Array.isArray(anchoredTurns) ? anchoredTurns : []) {
    if (t && t.id && t.text) {
      const baseId = normalizeTurnBaseId(t.id);
      let arr = anchoredByTurnId.get(baseId);
      if (!arr) {
        arr = [];
        anchoredByTurnId.set(baseId, arr);
      }
      arr.push(t);
    }
  }

  const deltasByChatIdx = new Map();
  const pushDeltaAtIdx = (chatIdx, text) => {
    let arr = deltasByChatIdx.get(chatIdx);
    if (!arr) {
      arr = [];
      deltasByChatIdx.set(chatIdx, arr);
    }
    arr.push(text);
  };

  const activeBaseId = activeUserId ? normalizeTurnBaseId(activeUserId) : null;
  for (const [turnId, turnList] of anchoredByTurnId.entries()) {
    const occList = indicesById.get(turnId);
    if (!occList || occList.length === 0) continue;
    const occupiedPositions = new Set();
    if (activeBaseId && currentDeltaText && turnId === activeBaseId) {
      occupiedPositions.add(occList.length - 1);
    }
    const ordinalTurns = [];
    const legacyTurns = [];
    for (const t of turnList) {
      if (Number.isInteger(t.anchorSameIdOrdinal) && t.anchorSameIdOrdinal >= 0) {
        ordinalTurns.push(t);
      } else {
        legacyTurns.push(t);
      }
    }
    for (const t of ordinalTurns) {
      const occPos = Math.min(t.anchorSameIdOrdinal, occList.length - 1);
      occupiedPositions.add(occPos);
      pushDeltaAtIdx(occList[occPos], t.text);
    }
    if (legacyTurns.length > 0) {
      const freePositions = [];
      for (let pos = 0; pos < occList.length; pos++) {
        if (!occupiedPositions.has(pos)) freePositions.push(pos);
      }
      const targetPool = freePositions.length > 0 ? freePositions : occList.map((_, pos) => pos);
      for (let lIdx = 0; lIdx < legacyTurns.length; lIdx++) {
        const remaining = legacyTurns.length - lIdx;
        const poolPos = Math.max(0, targetPool.length - remaining);
        const occPos = targetPool[poolPos];
        pushDeltaAtIdx(occList[occPos], legacyTurns[lIdx].text);
      }
    }
  }

  let currentAnchorIdx = -1;
  if (activeBaseId && currentDeltaText) {
    const occList = indicesById.get(activeBaseId);
    if (occList && occList.length > 0) {
      currentAnchorIdx = occList[occList.length - 1];
      pushDeltaAtIdx(currentAnchorIdx, currentDeltaText);
    }
  }

  for (let i = 0; i < currChatMessages.length; i++) {
    const msg = cloneMessage(currChatMessages[i]);
    const deltaList = deltasByChatIdx.get(i) || [];

    if (deltaList.length === 0) {
      out.push(msg);
      continue;
    }

    const deltaMsgs = deltaList.map((text) => ({
      role: 'user',
      name: DELTA_MSG_NAME,
      content: text,
    }));

    if (insertPosition === 'append_last_user' && msg.role === 'user') {
      out.push(appendDeltaToUserMessage(msg, deltaList.join('\n\n')));
    } else if (insertPosition === 'after_last_user' || msg.role === 'assistant') {
      out.push(msg, ...deltaMsgs);
    } else {
      out.push(...deltaMsgs, msg);
    }
  }

  // If currentDeltaText wasn't anchored (no matching turn ID), append safely at end.
  if (currentDeltaText && currentAnchorIdx < 0) {
    out.push({
      role: 'user',
      name: DELTA_MSG_NAME,
      content: currentDeltaText,
    });
  }

  return out;
}

function buildSlidingActiveTurnIds(
  currChatMessages,
  chatStartOffset,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const ids = new Set();
  const list = Array.isArray(currChatMessages) ? currChatMessages : [];
  const part = canonicalPart || partitionMessages(list, chatMessageIds, chatMeta);
  if (part.chatIndices.length > 0) {
    for (const i of part.chatIndices) {
      const m = list[i];
      if (!m || isDeltaMessage(m)) continue;
      ids.add(part.rescuedAnchors?.get(i) || getTurnMessageId(m, chatStartOffset + i));
    }
  } else {
    for (let i = 0; i < list.length; i++) {
      ids.add(getTurnMessageId(list[i], chatStartOffset + i));
    }
  }
  return ids;
}

/**
 * Extract lightweight identity+fingerprint records for chat turns baked into `frozenPreChat`
 * so retained-range validity never depends on fragile absolute raw offsets when pre-chat
 * system/lore messages are inserted, removed, or reordered (H3-R15).
 */
function extractBakedChatTurnsFromRawRange(rawList, startIdx, endIdx, chatMessageIds, chatMeta = null, canonicalPart = null) {
  if (!Array.isArray(rawList) || rawList.length === 0 || endIdx <= startIdx) return [];
  const part = canonicalPart || partitionMessages(rawList, chatMessageIds, chatMeta);
  const out = [];
  for (const idx of part.chatIndices) {
    if (idx >= startIdx && idx < endIdx) {
      const m = rawList[idx];
      if (!m || isDeltaMessage(m)) continue;
      out.push({
        id: part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx),
        fp: messageFingerprint(m),
      });
    }
  }
  return out;
}

function extractBakedChatTurnsFromFrozenPreChat(frozenPreChat, chatMessageIds) {
  if (!Array.isArray(frozenPreChat) || frozenPreChat.length === 0) return [];
  const bakedPart = partitionMessages(frozenPreChat, chatMessageIds);
  const out = [];
  for (const idx of bakedPart.chatIndices) {
    const m = frozenPreChat[idx];
    if (!m || isDeltaMessage(m)) continue;
    out.push({
      id: getTurnMessageId(m, idx),
      fp: messageFingerprint(m),
    });
  }
  return out;
}

/**
 * Compute the persisted raw start index of the active unbaked chat window (`lastChatWindowStartIdx`).
 * When a previous split-range turn baked retained early chat turns into `workingFrozenPreChat`,
 * subsequent append-only turns preserve the post-baked window offset by matching persisted
 * `bakedChatTurns` against the leading chat turns — even when pre-chat system/lore cards are
 * inserted, removed, or reordered before `[Start a new chat]` (H3-R9, H3-R15).
 */
function resolveNextChatWindowStartIdx(workingPrev, rawList, currZone, isSlidingWindow, bakedChatTurns = null) {
  const currPreLen = currZone.preChatMessages.length;
  if (isSlidingWindow) return currPreLen;
  const effectiveBaked = Array.isArray(bakedChatTurns) && bakedChatTurns.length > 0
    ? bakedChatTurns
    : Array.isArray(workingPrev?.bakedChatTurns) && workingPrev.bakedChatTurns.length > 0
      ? workingPrev.bakedChatTurns
      : null;
  if (effectiveBaked && effectiveBaked.length > 0) {
    const chatIndices = Array.isArray(currZone?.part?.chatIndices) ? currZone.part.chatIndices : [];
    if (chatIndices.length >= effectiveBaked.length) {
      let allMatch = true;
      for (let i = 0; i < effectiveBaked.length; i++) {
        const m = rawList[chatIndices[i]];
        if (!m || messageFingerprint(m) !== effectiveBaked[i].fp) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        return chatIndices[effectiveBaked.length - 1] + 1;
      }
    }
    return currPreLen;
  }
  const prevWindowStart = workingPrev?.lastChatWindowStartIdx;
  if (
    !Number.isInteger(prevWindowStart) ||
    prevWindowStart <= currPreLen ||
    !Array.isArray(workingPrev?.lastRawMessages) ||
    workingPrev.lastRawMessages.length < prevWindowStart ||
    rawList.length < prevWindowStart
  ) {
    return currPreLen;
  }
  for (let i = currPreLen; i < prevWindowStart; i++) {
    if (messageFingerprint(rawList[i]) !== messageFingerprint(workingPrev.lastRawMessages[i])) {
      return currPreLen;
    }
  }
  return prevWindowStart;
}

/**
 * Verify that `frozenPreChat` and the reconstructed sliding `currChatMessages` represent disjoint
 * conversation ranges before assembly so retained early turns can never be emitted twice (H3-R9).
 */
function hasFrozenPreChatOverlap(
  frozenPreChat,
  currChatMessages,
  chatMessageIds,
  splitDisjointOk = true,
  chatMeta = null,
  currChatPart = null
) {
  if (!splitDisjointOk) return true;
  if (!Array.isArray(frozenPreChat) || frozenPreChat.length === 0) return false;
  if (!Array.isArray(currChatMessages) || currChatMessages.length === 0) return false;
  const bakedPart = partitionMessages(frozenPreChat, chatMessageIds);
  if (bakedPart.chatIndices.length === 0) return false;
  const bakedExplicitIds = new Set();
  for (const idx of bakedPart.chatIndices) {
    const m = frozenPreChat[idx];
    if (!m || isDeltaMessage(m)) continue;
    const id = getTurnMessageId(m, idx);
    if (id && !id.startsWith('anon:') && !id.startsWith('idx:')) {
      bakedExplicitIds.add(id);
    }
  }
  if (bakedExplicitIds.size === 0) return false;
  const currPart = currChatPart || partitionMessages(currChatMessages, chatMessageIds, chatMeta);
  for (const idx of currPart.chatIndices) {
    const m = currChatMessages[idx];
    if (!m || isDeltaMessage(m)) continue;
    const id = currPart.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx);
    if (bakedExplicitIds.has(id)) return true;
  }
  return false;
}

/**
 * Verify BOTH disjointness (H3-R9) AND exact retained-range correspondence (H3-R12) whenever
 * `frozenPreChat` carries baked early chat turns: if any previously baked turn was evicted or
 * mutated in `currRawMessages`, refuse to reuse stale baked dialogue so normal turns rebase
 * cleanly and Continue falls back to immutable passthrough.
 */
function checkFrozenPreChatRangeValidity({
  prevState,
  frozenPreChat,
  currRawMessages,
  currZone,
  chatMessageIds,
  splitPreRes,
  postCountOverride = null,
  chatMeta = null,
  prevChatMeta = null,
}) {
  const currChatPart = slicePartitionForChatRange(
    currZone.part,
    currZone.preChatMessages.length,
    currZone.prefixMessages.length
  );
  if (
    hasFrozenPreChatOverlap(
      frozenPreChat,
      currZone.chatMessages,
      chatMessageIds,
      splitPreRes?.disjointOk !== false,
      chatMeta,
      currChatPart
    )
  ) {
    return { valid: false, reason: 'split_range_overlap_rebase' };
  }
  if (!prevState || !Array.isArray(prevState.lastRawMessages)) {
    return { valid: true, reason: null };
  }

  // Prefer persisted offset-independent baked chat membership (H3-R15, H3-R21) — distinguishing an
  // explicitly persisted empty list `[]` (zero baked chat turns) from a legacy missing field — so
  // ordinary pre-chat unmarked user/assistant preset cards never trigger false baked-eviction rebases.
  let expectedBakedFps = null;
  if (Array.isArray(splitPreRes?.bakedChatTurns)) {
    expectedBakedFps = splitPreRes.bakedChatTurns.map((t) => t.fp);
  } else if (Array.isArray(prevState.bakedChatTurns)) {
    expectedBakedFps = prevState.bakedChatTurns.map((t) => t.fp);
  } else {
    const prevFullZone = extractPrefixZone(
      prevState.lastRawMessages,
      chatMessageIds,
      null,
      prevChatMeta,
      prevState.detectedPostCount || postCountOverride || null
    );
    const baseRawPreLen = prevFullZone.preChatMessages.length;
    const prevWindowStart = Number.isInteger(prevState.lastChatWindowStartIdx)
      ? prevState.lastChatWindowStartIdx
      : baseRawPreLen;
    const effectiveBakedRawEnd = Number.isInteger(splitPreRes?.bakedRawEnd)
      ? splitPreRes.bakedRawEnd
      : prevWindowStart;
    if (effectiveBakedRawEnd > baseRawPreLen) {
      const derived = [];
      for (const idx of prevFullZone.part.chatIndices) {
        if (idx < effectiveBakedRawEnd) {
          derived.push(messageFingerprint(prevState.lastRawMessages[idx]));
        }
      }
      if (derived.length > 0) expectedBakedFps = derived;
    }
    if (!expectedBakedFps) {
      const fromFrozen = extractBakedChatTurnsFromFrozenPreChat(frozenPreChat, chatMessageIds);
      if (fromFrozen.length > 0) {
        expectedBakedFps = fromFrozen.map((t) => t.fp);
      }
    }
  }

  if (!expectedBakedFps || expectedBakedFps.length === 0) {
    return { valid: true, reason: null };
  }

  const currPreEnd = currZone.preChatMessages.length;
  const currPreTurns = [];
  for (const idx of currZone.part.chatIndices) {
    if (idx < currPreEnd) {
      currPreTurns.push(currRawMessages[idx]);
    }
  }
  if (currPreTurns.length !== expectedBakedFps.length) {
    return { valid: false, reason: 'split_range_baked_evicted_rebase' };
  }
  for (let i = 0; i < expectedBakedFps.length; i++) {
    if (messageFingerprint(currPreTurns[i]) !== expectedBakedFps[i]) {
      return { valid: false, reason: 'split_range_baked_evicted_rebase' };
    }
  }
  return { valid: true, reason: null };
}

/**
 * Unified sliding-window prefix reassembly shared by normal sliding turns, fast-path sliding turns,
 * zero-hunk sliding turns, and transient sliding Continue requests (`cloneLedger: true`).
 * Guarantees every ledger turn is either anchored inside `currChatMessages` or pinned verbatim
 * immediately after `basePreChat` — never dropped and never mutating `prevScopeState.ledger` when
 * `cloneLedger` is enabled (H3).
 */
/**
 * Explicitly preserve retained early chat messages (and any deltas already attached to them)
 * across split-range sliding transitions (`U1 A1 U2 A2 U3 A3 U4` -> `U1 A1 U2 A2 U4 A4 U5`)
 * by matching retained raw messages directly against `prevState.frozenSentPrefix` instead of
 * relying on raw-vs-frozen index arithmetic or rejecting slices containing delta messages.
 * Falls back to keeping `currSplitIdx = null` if retained messages cannot be matched cleanly
 * so retained conversation turns are NEVER silently discarded (H3-R7).
 */
function resolveSplitRangeFrozenPreChat({
  prevState,
  historyInfo,
  basePreChat,
  chatMessageIds,
  postCountOverride = null,
  prevChatMeta = null,
}) {
  const defaultCurrSplit =
    Number.isInteger(historyInfo?.currSlidingStartIdx) && historyInfo.currSlidingStartIdx >= 0
      ? historyInfo.currSlidingStartIdx
      : null;
  const emptyBaked = new Set();
  const prevPersistedBaked = Array.isArray(prevState?.bakedChatTurns)
    ? prevState.bakedChatTurns
    : extractBakedChatTurnsFromFrozenPreChat(basePreChat, chatMessageIds);
  if (
    !prevState ||
    !historyInfo ||
    !(historyInfo.frontTrimmedCount > 0) ||
    historyInfo.midDeletedCount > 0 ||
    historyInfo.chatCleared ||
    !Number.isInteger(historyInfo.firstTrimmedPrevIdx) ||
    !Array.isArray(prevState.lastRawMessages) ||
    !Array.isArray(prevState.frozenSentPrefix)
  ) {
    return {
      frozenPreChat: basePreChat,
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts: emptyBaked,
      disjointOk: true,
      bakedRawEnd: prevState?.lastChatWindowStartIdx ?? null,
      bakedChatTurns: prevPersistedBaked,
    };
  }

  const prevFullZone = extractPrefixZone(
    prevState.lastRawMessages,
    chatMessageIds,
    null,
    prevChatMeta,
    prevState.detectedPostCount || postCountOverride || null
  );
  const baseRawPreLen = prevFullZone.preChatMessages.length;
  const prevWindowStart = Number.isInteger(prevState.lastChatWindowStartIdx)
    ? prevState.lastChatWindowStartIdx
    : baseRawPreLen;

  // No additional retained early chat messages before `firstTrimmedPrevIdx` beyond what
  // `basePreChat` already baked -> standard front-trim / already-baked split-range trim.
  if (historyInfo.firstTrimmedPrevIdx <= prevWindowStart) {
    return {
      frozenPreChat: basePreChat,
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts: emptyBaked,
      disjointOk: true,
      bakedRawEnd: prevWindowStart,
      bakedChatTurns: prevPersistedBaked,
    };
  }

  const prevRetained = prevState.lastRawMessages.slice(prevWindowStart, historyInfo.firstTrimmedPrevIdx);
  if (prevRetained.length === 0) {
    return {
      frozenPreChat: basePreChat,
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts: emptyBaked,
      disjointOk: true,
      bakedRawEnd: prevWindowStart,
      bakedChatTurns: prevPersistedBaked,
    };
  }

  const frozen = prevState.frozenSentPrefix;
  const ledgerTurns = Array.isArray(prevState.ledger?.turns) ? prevState.ledger.turns : [];
  const retainedTurnIds = new Set();
  for (let i = 0; i < prevRetained.length; i++) {
    retainedTurnIds.add(normalizeTurnBaseId(getTurnMessageId(prevRetained[i], prevWindowStart + i)));
  }

  const matchesFrozenMsg = (fm, rm) => {
    if (!fm || !rm || isJevcacheSyntheticMessage(fm)) return false;
    const roleCompat =
      fm.role === rm.role || (rm.role === 'system' && fm.role === 'user');
    if (!roleCompat) return false;
    // Recognize structured `content[]` and `parts[]` messages with appended delta text parts (H4-R3).
    if (Array.isArray(fm.content) !== Array.isArray(rm.content)) return false;
    if (Array.isArray(fm.content) && Array.isArray(rm.content)) {
      if (JSON.stringify(fm.content) === JSON.stringify(rm.content)) {
        return { ok: true, appendedDelta: false };
      }
      if (
        fm.content.length > rm.content.length &&
        JSON.stringify(fm.content.slice(0, rm.content.length)) === JSON.stringify(rm.content)
      ) {
        const trailing = fm.content.slice(rm.content.length);
        if (trailing.every((p) => p && typeof p.text === 'string')) {
          return { ok: true, appendedDelta: true, appendedText: trailing.map((p) => p.text).join('\n') };
        }
      }
      return false;
    }
    if (Array.isArray(fm.parts) !== Array.isArray(rm.parts)) return false;
    if (Array.isArray(fm.parts) && Array.isArray(rm.parts)) {
      if (JSON.stringify(fm.parts) === JSON.stringify(rm.parts)) {
        return { ok: true, appendedDelta: false };
      }
      if (
        fm.parts.length > rm.parts.length &&
        JSON.stringify(fm.parts.slice(0, rm.parts.length)) === JSON.stringify(rm.parts)
      ) {
        const trailing = fm.parts.slice(rm.parts.length);
        if (trailing.every((p) => p && typeof p.text === 'string')) {
          return { ok: true, appendedDelta: true, appendedText: trailing.map((p) => p.text).join('\n') };
        }
      }
      return false;
    }
    const fc = String(fm.content || '');
    const rc = String(rm.content || '');
    if (fc === rc) return { ok: true, appendedDelta: false };
    if (fm.memo && rm.memo && fm.memo === rm.memo) {
      return { ok: true, appendedDelta: fc.length > rc.length && fc.startsWith(`${rc}\n\n`), appendedText: fc };
    }
    if (rm.role === 'user' && fm.role === 'user' && rc.length > 0 && fc.startsWith(`${rc}\n\n`)) {
      return { ok: true, appendedDelta: true, appendedText: fc };
    }
    return false;
  };

  let cursor = basePreChat.length;
  const bakedDeltaTexts = new Set();
  let matchedAll = true;

  for (let ri = 0; ri < prevRetained.length; ri++) {
    const rm = prevRetained[ri];
    while (
      cursor < frozen.length &&
      (isDeltaMessage(frozen[cursor]) || isLorebookPoolMessage(frozen[cursor]))
    ) {
      if (isDeltaMessage(frozen[cursor]) && frozen[cursor].content) {
        bakedDeltaTexts.add(frozen[cursor].content);
      }
      cursor += 1;
    }
    if (cursor >= frozen.length) {
      matchedAll = false;
      break;
    }
    const hit = matchesFrozenMsg(frozen[cursor], rm);
    if (!hit) {
      matchedAll = false;
      break;
    }
    if (hit.appendedDelta) {
      const searchText = typeof hit.appendedText === 'string' ? hit.appendedText : String(frozen[cursor].content || '');
      for (const t of ledgerTurns) {
        if (t && t.text && searchText.includes(t.text)) {
          bakedDeltaTexts.add(t.text);
        }
      }
    }
    cursor += 1;
  }

  if (matchedAll) {
    // Include any immediately trailing `after_last_user` delta belonging specifically to a
    // retained early turn (never swallowing a `before_last_user` delta belonging to the first trimmed turn!).
    while (cursor < frozen.length && isDeltaMessage(frozen[cursor])) {
      const dText = frozen[cursor].content || '';
      const ownerTurn = ledgerTurns.find((t) => t && t.text === dText);
      if (ownerTurn && retainedTurnIds.has(normalizeTurnBaseId(ownerTurn.id))) {
        bakedDeltaTexts.add(dText);
        cursor += 1;
      } else {
        break;
      }
    }
    const newlyBakedTurns = extractBakedChatTurnsFromRawRange(
      prevState.lastRawMessages,
      prevWindowStart,
      historyInfo.firstTrimmedPrevIdx,
      chatMessageIds,
      prevChatMeta,
      prevFullZone.part
    );
    return {
      frozenPreChat: cloneMessages(frozen.slice(0, cursor)),
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts,
      disjointOk: true,
      bakedRawEnd: historyInfo.firstTrimmedPrevIdx,
      bakedChatTurns: [...prevPersistedBaked, ...newlyBakedTurns],
    };
  }

  // Conservative fallback: keep retained early messages inside `currZone.chatMessages` so no
  // conversation turns are ever silently dropped, and flag `disjointOk: false` if `basePreChat`
  // already baked earlier chat turns that `currSplitIdx: null` would duplicate (H3-R9).
  return {
    frozenPreChat: basePreChat,
    currSplitIdx: null,
    bakedDeltaTexts: emptyBaked,
    disjointOk: prevWindowStart <= baseRawPreLen && prevPersistedBaked.length === 0,
    bakedRawEnd: prevWindowStart,
    bakedChatTurns: prevPersistedBaked,
  };
}

function assembleSlidingWindowPrefix({
  basePreChat,
  prevChatMessages = null,
  prevChatStartOffset = 0,
  prevChatPart = null,
  currChatMessages,
  chatStartOffset,
  currChatPart = null,
  chatMessageIds = null,
  chatMeta = null,
  prevChatMeta = null,
  bakedDeltaTexts = null,
  ledger = null,
  pinnedTurns = null,
  anchoredTurns = null,
  currentActiveUserId = null,
  currentDeltaText = '',
  insertPosition = 'before_last_user',
  frozenTailSlots = [],
  pinnedPoolMessages = [],
  hoistToTop = true,
  excludeDynamicNegOffsets = null,
  extraDynamicAppended = [],
  cloneLedger = false,
}) {
  let resolvedPinned = pinnedTurns;
  let resolvedAnchored = anchoredTurns;
  if (!Array.isArray(resolvedPinned) || !Array.isArray(resolvedAnchored)) {
    const workingLedger = cloneLedger
      ? JSON.parse(JSON.stringify(ledger || { turns: [] }))
      : ledger;
    const slidingIds = buildSlidingActiveTurnIds(
      currChatMessages,
      chatStartOffset,
      chatMessageIds,
      chatMeta,
      currChatPart
    );
    const occMapById = Array.isArray(prevChatMessages)
      ? alignSlidingChatCorrespondence(
          prevChatMessages,
          prevChatStartOffset,
          currChatMessages,
          chatStartOffset,
          chatMessageIds,
          chatMeta,
          {
            prevChatMeta,
            prevCanonicalPart: prevChatPart,
            currCanonicalPart: currChatPart,
          }
        ).occMapById
      : null;
    const activeIdForDelta = currentDeltaText ? currentActiveUserId : null;
    const currentActiveOrdinal = activeIdForDelta
      ? computeAnchorSameIdOrdinal(
          currChatMessages,
          chatStartOffset,
          activeIdForDelta,
          chatMessageIds,
          chatMeta,
          currChatPart
        )
      : null;
    const parted = partitionSlidingLedgerTurns(workingLedger, slidingIds, activeIdForDelta, {
      occMapById,
      currentActiveOrdinal,
      bakedDeltaTexts,
    });
    resolvedPinned = parted.pinnedTurns;
    resolvedAnchored = parted.anchoredTurns;
  }
  const slidingChat = assembleSlidingChatWithDeltas(
    currChatMessages,
    chatStartOffset,
    resolvedPinned,
    resolvedAnchored,
    currentDeltaText ? currentActiveUserId : null,
    currentDeltaText,
    insertPosition,
    chatMessageIds,
    chatMeta,
    currChatPart
  );
  const pinnedDyn = collectPinnedDynamicTailMessages(
    frozenTailSlots,
    hoistToTop,
    excludeDynamicNegOffsets
  );
  const sealedSliding = sealPostPreChatSystemRoles(slidingChat, hoistToTop);
  const messages = [
    ...cloneMessages(basePreChat),
    ...cloneMessages(pinnedPoolMessages),
    ...pinnedDyn.messages,
    ...sealedSliding.messages,
    ...cloneMessages(extraDynamicAppended),
  ];
  return {
    messages,
    pinnedTurns: resolvedPinned,
    anchoredTurns: resolvedAnchored,
    sealedCount: sealedSliding.demotedCount + pinnedDyn.demotedCount,
  };
}

const ROUTINE_RESET_REASONS = new Set([
  'implicit_ttl_expired',
  'delta_tokens_limit',
  'frozen_turns_limit',
  'delta_tokens_limit_projected',
  'promotion_mode_changed',
  'tail_optimization_toggled',
  'insert_position_changed',
  'lorebook_pool_limit',
  'dynamic_lorebook_toggled',
  'dynamic_lorebook_baseline_upgrade',
]);

function describeIdKind(id) {
  if (!id) return 'none';
  if (id.startsWith('anon:')) return 'anon';
  if (id.startsWith('idx:')) return 'idx';
  return 'memo';
}

function resolvePromotionMode(settings) {
  const mode = settings?.preChatSystemPromotion;
  if (mode === 'off' || mode === 'all_prechat' || mode === 'smart') return mode;
  return DEFAULT_SETTINGS.preChatSystemPromotion;
}

function resolveHoistToTop(settings) {
  if (typeof settings?.hoistSystemPreChat === 'boolean') return settings.hoistSystemPreChat;
  return DEFAULT_SETTINGS.hoistSystemPreChat;
}

function resolveTailOptEnabled(settings) {
  if (typeof settings?.tailOptimizationEnabled === 'boolean') return settings.tailOptimizationEnabled;
  return DEFAULT_SETTINGS.tailOptimizationEnabled;
}

function resolveInsertPosition(settings) {
  const pos = settings?.insertPosition;
  if (pos === 'before_last_user' || pos === 'append_last_user' || pos === 'after_last_user') {
    return pos;
  }
  return DEFAULT_SETTINGS.insertPosition || 'before_last_user';
}

function resolveMaxJevCalls(settings) {
  const raw = Number(settings?.maxJevCallsPerTurn ?? DEFAULT_SETTINGS.maxJevCallsPerTurn);
  if (!Number.isFinite(raw)) return DEFAULT_SETTINGS.maxJevCallsPerTurn;
  return Math.min(3, Math.max(1, Math.trunc(raw)));
}

function buildTailPlanFromDecisions(
  analysis,
  layoutDecisions,
  postCount,
  nowMs,
  source = 'native_post'
) {
  const byNegOffset = new Map();
  for (const dec of Array.isArray(layoutDecisions) ? layoutDecisions : []) {
    if (dec && Number.isInteger(dec.negOffset)) {
      byNegOffset.set(dec.negOffset, dec);
    }
  }

  const slots = (analysis?.slots || []).map((slot) => {
    const dec = byNegOffset.get(slot.negOffset);
    if (!dec || slot.lockedKeepAtTail) {
      return {
        slotIdx: slot.slotIdx,
        negOffset: slot.negOffset,
        role: slot.role,
        isStatic: Boolean(slot.isStatic),
        signature: slot.signature || null,
        action: 'keep_at_tail',
        hoistRole: 'keep_role',
        locked: Boolean(slot.lockedKeepAtTail),
        lockReason: slot.lockReason || null,
      };
    }
    return {
      slotIdx: slot.slotIdx,
      negOffset: slot.negOffset,
      role: slot.role,
      isStatic: Boolean(slot.isStatic),
      signature: slot.signature || null,
      action: dec.action || 'keep_at_tail',
      hoistRole: dec.hoistRole || 'keep_role',
      actionConfidence: dec.actionConfidence ?? 0,
      recencyProb: dec.recencyProb ?? 0,
      locked: false,
      fallbackReason: dec.fallbackReason || null,
    };
  });

  return {
    version: TAIL_PLAN_VERSION,
    source: source === 'shifted_post' ? 'shifted_post' : 'native_post',
    postCount,
    activeTurnNegOffset: analysis?.activeTurnNegOffset ?? null,
    createdAtMs: nowMs,
    slots,
  };
}

function buildFrozenTailSlotsFromPlan(
  tailPlan,
  currRawMessages,
  { rawPostMessages = null, hasPriorNonSystem = false } = {}
) {
  const list = Array.isArray(currRawMessages) ? currRawMessages : [];
  const rawPost = Array.isArray(rawPostMessages)
    ? rawPostMessages
    : list.slice(-(tailPlan?.postCount || 0));
  if (!tailPlan || !Number.isInteger(tailPlan.postCount) || rawPost.length === 0) {
    return {
      frozenTailSlots: [],
      keptPostMessages: cloneMessages(rawPost),
      keptEstimatedTokens: 0,
    };
  }
  const part = partitionPostMessagesByTailPlan(rawPost, tailPlan, { hasPriorNonSystem });
  const strippedSet = new Set(part.strippedNegOffsets);
  const matchedByNeg = part.matchedByNegOffset || new Map();
  const frozenTailSlots = [];

  for (const s of tailPlan.slots || []) {
    if (!s || !strippedSet.has(s.negOffset)) continue;
    const matchedPostIdx = matchedByNeg.get(s.negOffset);
    const baseMessage =
      Number.isInteger(matchedPostIdx) && matchedPostIdx >= 0 && matchedPostIdx < rawPost.length
        ? rawPost[matchedPostIdx]
        : list[list.length - s.negOffset];
    if (!baseMessage) continue;
    // When promoted directly into `frozenPreChat` on a fresh baseline, clear `dynamicAppend`
    // so the slot acts as a full first-class baseline frozen slot in the new Epoch.
    if (s.dynamicAppend) s.dynamicAppend = false;
    frozenTailSlots.push({
      slotIdx: s.slotIdx,
      negOffset: s.negOffset,
      ...(Number.isInteger(s.preferredNegOffset) ? { preferredNegOffset: s.preferredNegOffset } : {}),
      role: s.role,
      action: s.action,
      hoistRole: s.hoistRole || 'keep_role',
      dynamicAppend: false,
      signature: s.signature || null,
      baseMessage: cloneMessage(baseMessage),
    });
  }

  return {
    frozenTailSlots,
    keptPostMessages: part.keptPostMessages,
    keptEstimatedTokens: part.keptEstimatedTokens,
  };
}

function countTailSlotKinds(frozenTailSlots) {
  let hoistedTailSlots = 0;
  let frozenMemorySlots = 0;
  let dynamicFrozenSlots = 0;
  for (const s of Array.isArray(frozenTailSlots) ? frozenTailSlots : []) {
    if (s?.action === 'hoist_static_to_prefix') hoistedTailSlots += 1;
    else if (s?.action === 'freeze_base_and_diff') frozenMemorySlots += 1;
    if (s?.dynamicAppend) dynamicFrozenSlots += 1;
  }
  return { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots };
}

function collectPinnedDynamicTailMessages(frozenTailSlots, hoistToTop, excludeNegOffsets = null) {
  const raw = [];
  for (const s of Array.isArray(frozenTailSlots) ? frozenTailSlots : []) {
    if (!s || !s.dynamicAppend || !s.baseMessage) continue;
    if (excludeNegOffsets && excludeNegOffsets.has(s.negOffset)) continue;
    raw.push(cloneMessage(s.baseMessage));
  }
  if (raw.length === 0) return { messages: [], demotedCount: 0 };
  return sealPostPreChatSystemRoles(raw, hoistToTop);
}

function createJevTracker() {
  return {
    stages: [],
    callCount: 0,
    succeededCallCount: 0,
    failedCallCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    exactCostUsd: 0,
    estimatedCostUsd: 0,
    hasEstimatedCost: false,
    latencyMs: 0,
    resolvedModel: null,
    decisions: [],
    tailLayoutDecisions: [],
    refinementDecisions: [],
    fatalError: null,
  };
}

function recordJevStage(tracker, stageName, res, { fatal = false } = {}) {
  if (!res) return;
  const calls = Number.isFinite(Number(res.callCount))
    ? Math.max(0, Math.trunc(Number(res.callCount)))
    : res.ok
      ? 1
      : 0;
  const lat = Number(res.latencyMs || 0);
  const inTok = Number(res.usage?.inputTokens || 0);
  const outTok = Number(res.usage?.outputTokens || 0);
  const cost = Number(res.usage?.costUsd || 0);
  const costEstimated = Boolean(res.usage?.costEstimated);
  const exactCost = Number.isFinite(Number(res.usage?.exactCostUsd))
    ? Number(res.usage.exactCostUsd)
    : costEstimated
      ? 0
      : cost;
  const estimatedCost = Number.isFinite(Number(res.usage?.estimatedCostUsd))
    ? Number(res.usage.estimatedCostUsd)
    : costEstimated
      ? cost
      : 0;
  const succeededCalls = Number.isFinite(Number(res.succeededCallCount))
    ? Math.max(0, Math.trunc(Number(res.succeededCallCount)))
    : res.ok
      ? calls
      : 0;
  const failedCalls = Number.isFinite(Number(res.failedCallCount))
    ? Math.max(0, Math.trunc(Number(res.failedCallCount)))
    : res.ok
      ? 0
      : Math.max(1, calls - succeededCalls);

  tracker.callCount += calls;
  tracker.succeededCallCount += succeededCalls;
  tracker.failedCallCount += failedCalls;
  tracker.latencyMs += lat;

  // Always accumulate already-billed usage/tokens/cost even on partial batch failure (M6).
  tracker.inputTokens += inTok;
  tracker.outputTokens += outTok;
  tracker.costUsd += cost;
  tracker.exactCostUsd += exactCost;
  tracker.estimatedCostUsd += estimatedCost;
  if (costEstimated || estimatedCost > 0) {
    tracker.hasEstimatedCost = true;
  }
  if (res.resolvedModel) tracker.resolvedModel = res.resolvedModel;

  if (res.ok) {
    if (stageName === 'diff_decisions' && Array.isArray(res.decisions)) {
      tracker.decisions = res.decisions;
    } else if (stageName === 'tail_layout' && Array.isArray(res.decisions)) {
      tracker.tailLayoutDecisions = res.decisions;
    } else if (stageName === 'tail_refinement' && Array.isArray(res.decisions)) {
      tracker.refinementDecisions = res.decisions;
    }
  } else if (fatal) {
    tracker.fatalError = {
      reason: res.reason || 'jev_error',
      httpStatus: res.httpStatus || null,
      error: res.error || 'Jev 호출 실패',
    };
  }

  tracker.stages.push({
    stage: stageName,
    ok: Boolean(res.ok),
    calls,
    succeededCalls,
    failedCalls,
    latencyMs: lat,
    inputTokens: inTok,
    costUsd: cost,
    costEstimated,
    ...(res.ok ? {} : { reason: res.reason || 'jev_error' }),
  });
}

function finalizeJevTracker(tracker) {
  if (!tracker || tracker.stages.length === 0) return null;
  const usage = {
    inputTokens: tracker.inputTokens,
    outputTokens: tracker.outputTokens,
    costUsd: tracker.costUsd,
    exactCostUsd: tracker.exactCostUsd,
    estimatedCostUsd: tracker.estimatedCostUsd,
    costEstimated: tracker.hasEstimatedCost,
  };
  if (tracker.fatalError) {
    return {
      ok: false,
      reason: tracker.fatalError.reason,
      httpStatus: tracker.fatalError.httpStatus,
      error: tracker.fatalError.error,
      resolvedModel: tracker.resolvedModel,
      latencyMs: tracker.latencyMs,
      callCount: tracker.callCount,
      succeededCallCount: tracker.succeededCallCount,
      failedCallCount: tracker.failedCallCount,
      usage,
      stages: tracker.stages,
      decisions: tracker.decisions,
      tailLayoutDecisions: tracker.tailLayoutDecisions,
      refinementDecisions: tracker.refinementDecisions,
    };
  }
  return {
    ok: true,
    resolvedModel: tracker.resolvedModel,
    latencyMs: tracker.latencyMs,
    callCount: tracker.callCount,
    succeededCallCount: tracker.succeededCallCount,
    failedCallCount: tracker.failedCallCount,
    usage,
    stages: tracker.stages,
    decisions: tracker.decisions,
    tailLayoutDecisions: tracker.tailLayoutDecisions,
    refinementDecisions: tracker.refinementDecisions,
  };
}

function makeOverflowFallbackDecision(hunk) {
  const levels = (hunk?.candidates || []).map((c) => c.level);
  const boundaryLevel = levels.includes('L2_section')
    ? 'L2_section'
    : levels.includes('L1_paragraph')
      ? 'L1_paragraph'
      : levels[0] || 'L4_message';
  return {
    hunkId: hunk?.id || 'overflow',
    action: hunk?.changeKind === 'removed' ? 'ignore_keep_frozen' : 'relocate_to_tail',
    actionConfidence: 0.5,
    lowActionConfidenceFallback: true,
    boundaryLevel,
    boundaryConfidence: 0.5,
    lowBoundaryConfidencePromoted: false,
    sourceCategory: hunk?.hints?.matchedLorebook ? 'lorebook' : 'other_dynamic',
    sourceConfidence: 0.5,
    contradictionProb: 0,
    strongOverrideWarning: false,
    severeContradiction: false,
    priorityScore: 1,
  };
}

function findSmallestStrictCandidate(hunk, selectedCandidate) {
  if (!selectedCandidate || !selectedCandidate.text) return null;
  const cands = Array.isArray(hunk?.candidates) ? hunk.candidates : [];
  const selectedLen = selectedCandidate.text.length;
  let best = null;
  for (const c of cands) {
    if (!c || !c.text) continue;
    if (c.level === selectedCandidate.level) continue;
    if (c.text.length >= selectedLen * 0.75) continue;
    if (!best || c.text.length < best.text.length) {
      best = c;
    }
  }
  return best;
}

const MIN_EPOCH_CONTENT_REF_TOKENS = 42;

function buildTurnItemsFromResolvedEntries(
  resolvedEntries,
  priorLatestByKey,
  carriedEvictedItems,
  turnLabel,
  priorActiveByContentHash = null,
  baselineRefs = [],
  disappearingScopePrefixes = null
) {
  const selectedSpansByMsg = new Map();
  const seenKeysThisTurn = new Set();
  const seenRefLabelsThisTurn = new Set();
  const turnItems = [];
  const activeEntryIndices = [];
  let seq = 0;

  // Pre-scan keys/containers actively modified, removed, or disappearing in this turn so
  // cross-slot reference borrowing & existing borrowed refs never point to a dying source (H2-R7, H2-R12).
  const supersededKeysThisTurn = new Set();
  const supersededContainerPrefixesThisTurn = new Set(
    disappearingScopePrefixes ? [...disappearingScopePrefixes] : []
  );
  for (let idx = 0; idx < resolvedEntries.length; idx++) {
    const entry = resolvedEntries[idx];
    if (!entry || entry.droppedByRefinement || !entry.blockText) continue;
    const preId = buildBlockIdentity(entry.hunk, entry.decision, entry.selectedCandidate);
    const prePrior = priorLatestByKey.get(preId.key);
    if (preId.isRemovalNotice || (prePrior && prePrior.hash !== hashText(entry.blockText))) {
      supersededKeysThisTurn.add(preId.key);
      if (preId.isWholeMessage && preId.wholeMessageKey) {
        supersededKeysThisTurn.add(preId.wholeMessageKey);
        const msgPref = preId.wholeMessageKey.replace(/:__msg__$/, ':');
        if (msgPref !== preId.wholeMessageKey) supersededContainerPrefixesThisTurn.add(msgPref);
      } else if (
        preId.containerKey &&
        (entry.selectedCandidate?.level === 'L2_section' ||
          entry.selectedCandidate?.level === 'L3_parent' ||
          entry.selectedCandidate?.level === 'L4_message')
      ) {
        supersededKeysThisTurn.add(preId.containerKey);
        supersededContainerPrefixesThisTurn.add(`${preId.containerKey}:`);
      }
    }
  }
  const isSupersededThisTurn = (k) => {
    if (!k) return false;
    if (supersededKeysThisTurn.has(k)) return true;
    for (const pref of supersededContainerPrefixesThisTurn) {
      if (k.startsWith(pref)) return true;
    }
    return false;
  };

  for (let idx = 0; idx < resolvedEntries.length; idx++) {
    const entry = resolvedEntries[idx];
    if (!entry || entry.droppedByRefinement) continue;
    const { hunk, decision, selectedCandidate, blockText } = entry;
    if (!blockText) continue;

    // Deduplicate identical or strictly contained character spans within the same message
    const hasNumericSpan =
      selectedCandidate &&
      Number.isFinite(selectedCandidate.start) &&
      Number.isFinite(selectedCandidate.end);
    if (hasNumericSpan) {
      const existingSpans = selectedSpansByMsg.get(hunk.messageIndex) || [];
      const covered = existingSpans.some(
        (sp) => sp.start <= selectedCandidate.start && selectedCandidate.end <= sp.end
      );
      if (covered) continue;
      existingSpans.push({ start: selectedCandidate.start, end: selectedCandidate.end });
      selectedSpansByMsg.set(hunk.messageIndex, existingSpans);
    }

    const blockId = buildBlockIdentity(hunk, decision, selectedCandidate);
    let blockKey = blockId.key;
    let disambiguatedThisTurn = false;
    if (seenKeysThisTurn.has(blockKey)) {
      // Independent non-overlapping span (or distinct removal notice) whose persistent key still
      // collided: disambiguate deterministically instead of silently dropping the edit (H1-R33).
      const spanDisambig =
        selectedCandidate && Number.isInteger(selectedCandidate.relLineInContainer)
          ? `rel${selectedCandidate.relLineInContainer}`
          : selectedCandidate && Number.isInteger(selectedCandidate.lineStart)
            ? `line${selectedCandidate.lineStart}`
            : hasNumericSpan
              ? `span${selectedCandidate.start}_${selectedCandidate.end}`
              : Number.isInteger(hunk.aLineStart)
                ? `aline${hunk.aLineStart}`
                : `hunk${idx}`;
      let candidateKey = `${blockKey}:${spanDisambig}`;
      let dupIdx = 2;
      while (seenKeysThisTurn.has(candidateKey)) {
        candidateKey = `${blockKey}:${spanDisambig}:${dupIdx}`;
        dupIdx += 1;
      }
      blockKey = candidateKey;
      disambiguatedThisTurn = true;
    }
    seenKeysThisTurn.add(blockKey);

    const contentHash = hashText(blockText);
    const blockTokens = estimateTokens(blockText);
    const { fullLabel, shortLabel, plainOrigin } = buildSourceLabel(hunk, decision, selectedCandidate);
    const prior = priorLatestByKey.get(blockKey);
    const ownerMismatch = Boolean(
      prior?.ownerLabel && blockId.ownerLabel && prior.ownerLabel !== blockId.ownerLabel
    );
    const positionalPriorMatch =
      !blockId.positionalFallback ||
      Boolean(
        prior &&
          (prior.ownerLabel || null) === (blockId.ownerLabel || null) &&
          Number.isInteger(prior.containerLineCount) &&
          prior.containerLineCount === blockId.containerLineCount
      );
    const allowPriorRef = Boolean(
      !blockId.isRemovalNotice &&
        prior &&
        !prior.refInvalidated &&
        !(prior.borrowedRef && prior.refSourceKey && isSupersededThisTurn(prior.refSourceKey)) &&
        !ownerMismatch &&
        prior.hash &&
        prior.hash === contentHash &&
        !blockId.ambiguousFieldKey &&
        !disambiguatedThisTurn &&
        positionalPriorMatch
    );
    const activeByHashCand =
      !blockId.isRemovalNotice &&
      !prior &&
      blockId.allowCrossKeyContentRef === true &&
      !blockId.ambiguousFieldKey &&
      !disambiguatedThisTurn &&
      blockTokens >= MIN_EPOCH_CONTENT_REF_TOKENS &&
      priorActiveByContentHash
        ? priorActiveByContentHash.get(contentHash)
        : null;
    const activeByHash =
      activeByHashCand && !isSupersededThisTurn(activeByHashCand.key) ? activeByHashCand : null;

    if (allowPriorRef) {
      if (!seenRefLabelsThisTurn.has(prior.contentLabel)) {
        seenRefLabelsThisTurn.add(prior.contentLabel);
        turnItems.push({
          key: blockKey,
          ...(prior.refSourceKey ? { refSourceKey: prior.refSourceKey } : {}),
          ...(prior.borrowedRef ? { borrowedRef: true } : {}),
          hash: contentHash,
          textLen: prior.textLen || blockText.length,
          textTokens: prior.textTokens || blockTokens,
          mode: 'ref',
          contentLabel: prior.contentLabel,
          sourceCategory: decision.sourceCategory,
          sourceLabel: fullLabel,
          shortLabel: prior.shortLabel || shortLabel,
          plainOrigin,
          priority: decision.priorityScore,
          strongOverrideWarning: false,
          ...(blockId.containerKey ? { containerKey: blockId.containerKey } : {}),
          ...(blockId.ancestorContainerKeys ? { ancestorContainerKeys: blockId.ancestorContainerKeys } : {}),
          ...(blockId.isWholeMessage ? { isWholeMessage: true, wholeMessageKey: blockId.wholeMessageKey } : {}),
          ...(blockId.coveredFieldKeys ? { coveredFieldKeys: blockId.coveredFieldKeys } : {}),
          ...(blockId.ownerLabel ? { ownerLabel: blockId.ownerLabel } : {}),
          ...(blockId.subParaScope ? { subParaScope: blockId.subParaScope } : {}),
          ...(Number.isInteger(blockId.ownerSubParaOrdinal) ? { ownerSubParaOrdinal: blockId.ownerSubParaOrdinal } : {}),
          ...(Number.isInteger(blockId.containerLineCount) ? { containerLineCount: blockId.containerLineCount } : {}),
          ...(blockId.allowCrossKeyContentRef ? { allowCrossKeyContentRef: true } : {}),
        });
      }
    } else if (activeByHash) {
      if (!seenRefLabelsThisTurn.has(activeByHash.contentLabel)) {
        seenRefLabelsThisTurn.add(activeByHash.contentLabel);
        // Key cross-slot content refs under the DESTINATION `blockKey` (recording `refSourceKey`
        // separately) so ledger replay can NEVER resurrect an invalidated source key and future
        // disappearance of the destination slot invalidates this ref cleanly (H2-R5).
        turnItems.push({
          key: blockKey,
          refSourceKey: activeByHash.key || null,
          borrowedRef: true,
          hash: contentHash,
          textLen: activeByHash.textLen || blockText.length,
          textTokens: activeByHash.textTokens || blockTokens,
          mode: 'ref',
          contentLabel: activeByHash.contentLabel,
          sourceCategory: decision.sourceCategory,
          sourceLabel: fullLabel,
          shortLabel: activeByHash.shortLabel || shortLabel,
          plainOrigin,
          priority: decision.priorityScore,
          strongOverrideWarning: false,
          ...(blockId.containerKey ? { containerKey: blockId.containerKey } : {}),
          ...(blockId.ancestorContainerKeys ? { ancestorContainerKeys: blockId.ancestorContainerKeys } : {}),
          ...(blockId.isWholeMessage ? { isWholeMessage: true, wholeMessageKey: blockId.wholeMessageKey } : {}),
          allowCrossKeyContentRef: true,
        });
      }
    } else {
      seq += 1;
      const contentLabel = `T${turnLabel}-${seq}`;
      const canSupersedePrior = Boolean(
        !blockId.isRemovalNotice &&
          prior &&
          !prior.refInvalidated &&
          !prior.borrowedRef &&
          !ownerMismatch &&
          !blockId.ambiguousFieldKey &&
          positionalPriorMatch
      );
      activeEntryIndices.push(idx);
      turnItems.push({
        key: blockKey,
        hash: contentHash,
        textLen: blockText.length,
        textTokens: blockTokens,
        mode: canSupersedePrior ? 'update' : 'full',
        contentLabel,
        ...(canSupersedePrior ? { replaces: prior.contentLabel } : {}),
        ...(blockId.isRemovalNotice ? { isRemovalNotice: true } : {}),
        sourceCategory: decision.sourceCategory,
        sourceLabel: fullLabel,
        shortLabel,
        plainOrigin,
        priority: decision.priorityScore,
        strongOverrideWarning: Boolean(decision.strongOverrideWarning),
        text: blockText,
        ...(blockId.containerKey ? { containerKey: blockId.containerKey } : {}),
        ...(blockId.ancestorContainerKeys ? { ancestorContainerKeys: blockId.ancestorContainerKeys } : {}),
        ...(blockId.isWholeMessage ? { isWholeMessage: true, wholeMessageKey: blockId.wholeMessageKey } : {}),
        ...(blockId.coveredFieldKeys ? { coveredFieldKeys: blockId.coveredFieldKeys } : {}),
        ...(blockId.coverageIncomplete ? { coverageIncomplete: true } : {}),
        ...(blockId.ownerLabel ? { ownerLabel: blockId.ownerLabel } : {}),
        ...(blockId.subParaScope ? { subParaScope: blockId.subParaScope } : {}),
        ...(Number.isInteger(blockId.ownerSubParaOrdinal) ? { ownerSubParaOrdinal: blockId.ownerSubParaOrdinal } : {}),
        ...(blockId.allowCrossKeyContentRef ? { allowCrossKeyContentRef: true } : {}),
        ...(blockId.positionalFallback
          ? {
              ownerLabel: blockId.ownerLabel || null,
              containerLineCount: blockId.containerLineCount,
            }
          : {}),
      });
    }
  }

  // Carry forward any active items from evicted sliding-window turns that weren't updated this turn.
  for (const carried of carriedEvictedItems) {
    if (seenKeysThisTurn.has(carried.key)) continue;
    seenKeysThisTurn.add(carried.key);
    seq += 1;
    turnItems.push({
      ...carried,
      mode: 'full',
      contentLabel: `T${turnLabel}-${seq}`,
      replaces: undefined,
    });
  }

  // Emit compact baseline reference pointers for verbatim >= 200-char narrative blocks already
  // frozen inside `#1 system` that rotated back into Top-K memory retrieval.
  for (const bref of Array.isArray(baselineRefs) ? baselineRefs : []) {
    if (!bref || !bref.hash) continue;
    const bKey = `baseline_ref:${bref.slotNeg}:${bref.hash}`;
    if (seenKeysThisTurn.has(bKey)) continue;
    seenKeysThisTurn.add(bKey);
    const label = `Baseline-Slot-${bref.slotNeg}`;
    const metaSuffix = bref.metadataNote ? ` [${bref.metadataNote}]` : '';
    turnItems.push({
      key: bKey,
      hash: bref.hash,
      textLen: Number(bref.chars || 0),
      mode: 'baseline_ref',
      ...(bref.modifiedReappearance ? { modifiedReappearance: true } : {}),
      ...(bref.metadataNote ? { metadataNote: bref.metadataNote } : {}),
      contentLabel: label,
      sourceCategory: 'memory_summary',
      sourceLabel: `기억·요약 · 출처: Post-Slot -${bref.slotNeg}${metaSuffix}`,
      shortLabel: `"${String(bref.snippet || '').trim()}…"${metaSuffix}`,
      plainOrigin: `Post-Slot -${bref.slotNeg}`,
      priority: 1,
      strongOverrideWarning: false,
    });
  }

  const deltaText = formatDeltaMarkdown(turnLabel, turnItems);
  const deltaTokens = estimateTokens(deltaText);
  return { turnItems, deltaText, deltaTokens, activeEntryIndices };
}

/**
 * Locate the trailing active `user` message ONLY when the message slice genuinely ends on a
 * non-synthetic `user` turn. Never jumps backward across a trailing `assistant` reply in
 * empty-input Generate requests (P1-LB-R11).
 */
function findTrailingActiveUserIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || isJevcacheSyntheticMessage(m)) continue;
    return m.role === 'user' ? i : -1;
  }
  return -1;
}

function buildTieredOutgoingMessages({
  frozenSentPrefix = [],
  activeLorebookMsg = null,
  deferredTailMessages = [],
  keptPostMessages = [],
}) {
  return [
    ...cloneMessages(frozenSentPrefix),
    ...(activeLorebookMsg ? [cloneMessage(activeLorebookMsg)] : []),
    ...cloneMessages(deferredTailMessages),
    ...cloneMessages(keptPostMessages),
  ];
}

function assembleBaselineMessages(state) {
  return buildTieredOutgoingMessages({
    frozenSentPrefix: state?.frozenSentPrefix || [],
    activeLorebookMsg: state?.lastActiveLorebookMsg || null,
    deferredTailMessages: state?.lastDeferredTailMessages || [],
    keptPostMessages: state?.lastPostMessages || [],
  });
}

function finalizeBaselineWithLorebooks({
  state,
  origRawHash,
  extractedEntries = [],
  settings = null,
  dynamicLorebookEnabled = false,
  lorebookPoolEnabled = false,
  recordDynamicSetting = dynamicLorebookEnabled,
  recordPoolSetting = lorebookPoolEnabled,
  isolatedBaseline = false,
  insertPosition = DEFAULT_SETTINGS.insertPosition,
}) {
  if (!state) return state;
  const emptyPool = createEmptyLorebookPool(state.epochId);
  state.lastRawHash = origRawHash;
  state.dynamicLorebookIsolation = Boolean(recordDynamicSetting);
  state.lorebookPoolEnabled = Boolean(recordPoolSetting);
  state.lorebookIsolationVersion = LOREBOOK_ISOLATION_VERSION;
  state.lorebookIsolatedBaseline = Boolean(isolatedBaseline);
  state.lastActiveLorebookMsg = null;
  state.lastDeferredTailMessages = [];
  state.lorebookPool = emptyPool;

  if (!dynamicLorebookEnabled || !Array.isArray(extractedEntries) || extractedEntries.length === 0) {
    return state;
  }

  const poolRes = evaluateLorebookPoolTransition(emptyPool, extractedEntries, settings, {
    epochId: state.epochId,
  });
  state.lorebookPool = poolRes.nextPool;
  state.lastActiveLorebookMsg = poolRes.activeLorebookMsg || null;

  if (
    poolRes.activeLorebookMsg &&
    insertPosition === 'before_last_user' &&
    !(state.detectedPostCount > 0)
  ) {
    const preLen = Array.isArray(state.frozenPreChat) ? state.frozenPreChat.length : 0;
    const chatPortion = Array.isArray(state.frozenSentPrefix)
      ? state.frozenSentPrefix.slice(preLen)
      : [];
    const relUserIdx = findTrailingActiveUserIndex(chatPortion);
    if (relUserIdx >= 0) {
      const splitIdx = preLen + relUserIdx;
      state.lastDeferredTailMessages = cloneMessages(state.frozenSentPrefix.slice(splitIdx));
      state.frozenSentPrefix = state.frozenSentPrefix.slice(0, splitIdx);
    }
  }

  return state;
}

/**
 * Assemble a non-sliding turn into strict 3-Tier layout:
 * [Tier 1: Frozen Prefix + prior chat]
 *   -> [Tier 1.5: Newly promoted Lorebook Reference Pool + newly dynamically frozen tail slots]
 *   -> [Tier 2: Persistent State Delta Ledger]
 *   -> [Tier 3: Non-Persistent Active Dynamic Lorebook Zone (NOT stored in frozenSentPrefix)]
 *   -> [Deferred Latest User Message (for before_last_user) / Kept Post Messages]
 */
function assembleTieredNonSlidingTurn({
  workingFrozenSentPrefix,
  workingDeferredTail = [],
  baseNewTailMessages = [],
  deltaText = '',
  newlyPooledMsg = null,
  activeLorebookMsg = null,
  dynamicAppendedMessages = [],
  insertPosition = DEFAULT_SETTINGS.insertPosition,
  hasShiftedPostSuffix = false,
  hoistToTop = true,
}) {
  // P1-LB-R6: Commit the PREVIOUS turn's deferred tail onto `workingFrozenSentPrefix` FIRST,
  // then run `assembleTailWithDelta` and active-user target detection strictly on the CURRENT
  // turn's `baseNewTailMessages`. This ensures empty-input Generate (`baseNewTailMessages = [A1]`,
  // no new user message) appends the current delta & Tier 3 AFTER `[U1, A1]` instead of jumping
  // backward before historical `U1`.
  const committedDeferred = sealPostPreChatSystemRoles(
    cloneMessages(workingDeferredTail),
    hoistToTop
  );
  const basePrefixWithDeferred = [
    ...cloneMessages(workingFrozenSentPrefix),
    ...committedDeferred.messages,
  ];
  const tailWithDelta = assembleTailWithDelta(
    cloneMessages(baseNewTailMessages),
    deltaText,
    insertPosition,
    hasShiftedPostSuffix
  );
  const sealedTail = sealPostPreChatSystemRoles(tailWithDelta, hoistToTop);
  const sealedMsgs = sealedTail.messages;
  const totalSealedCount = committedDeferred.demotedCount + sealedTail.demotedCount;
  const dynMsgs = cloneMessages(dynamicAppendedMessages);

  if (activeLorebookMsg && insertPosition === 'before_last_user' && !hasShiftedPostSuffix) {
    const splitUserIdx = findTrailingActiveUserIndex(sealedMsgs);
    if (splitUserIdx >= 0) {
      const prefixPart = sealedMsgs.slice(0, splitUserIdx);
      let beforeDelta = prefixPart;
      let trailingDelta = [];
      if (
        deltaText &&
        prefixPart.length > 0 &&
        isDeltaMessage(prefixPart[prefixPart.length - 1])
      ) {
        beforeDelta = prefixPart.slice(0, -1);
        trailingDelta = [prefixPart[prefixPart.length - 1]];
      }
      const nextFrozenPrefix = [
        ...basePrefixWithDeferred,
        ...beforeDelta,
        ...(newlyPooledMsg ? [cloneMessage(newlyPooledMsg)] : []),
        ...dynMsgs,
        ...trailingDelta,
      ];
      return {
        nextFrozenPrefix,
        deferredTailMessages: sealedMsgs.slice(splitUserIdx),
        activeLorebookMsg: cloneMessage(activeLorebookMsg),
        sealedCount: totalSealedCount,
      };
    }
  }

  let beforeEndDelta = sealedMsgs;
  let endDelta = [];
  if (
    deltaText &&
    newlyPooledMsg &&
    sealedMsgs.length > 0 &&
    isDeltaMessage(sealedMsgs[sealedMsgs.length - 1])
  ) {
    beforeEndDelta = sealedMsgs.slice(0, -1);
    endDelta = [sealedMsgs[sealedMsgs.length - 1]];
  }
  const nextFrozenPrefix = [
    ...basePrefixWithDeferred,
    ...beforeEndDelta,
    ...(newlyPooledMsg ? [cloneMessage(newlyPooledMsg)] : []),
    ...dynMsgs,
    ...endDelta,
  ];
  return {
    nextFrozenPrefix,
    deferredTailMessages: [],
    activeLorebookMsg: activeLorebookMsg ? cloneMessage(activeLorebookMsg) : null,
    sealedCount: totalSealedCount,
  };
}

function splitSlidingPrefixForActiveLorebook({
  slidingMessages,
  basePreChatLen = 0,
  extraDynamicCount = 0,
  activeLorebookMsg = null,
  insertPosition = DEFAULT_SETTINGS.insertPosition,
  hasShiftedPostSuffix = false,
}) {
  if (!activeLorebookMsg || insertPosition !== 'before_last_user' || hasShiftedPostSuffix) {
    return {
      nextFrozenPrefix: slidingMessages,
      deferredTailMessages: [],
      activeLorebookMsg: activeLorebookMsg ? cloneMessage(activeLorebookMsg) : null,
    };
  }
  const safeExtra = Math.max(0, Math.min(extraDynamicCount, slidingMessages.length));
  const mainPart = slidingMessages.slice(0, slidingMessages.length - safeExtra);
  const extraPart = safeExtra > 0 ? slidingMessages.slice(slidingMessages.length - safeExtra) : [];
  const chatSlice = mainPart.slice(basePreChatLen);
  const relUserIdx = findTrailingActiveUserIndex(chatSlice);
  if (relUserIdx < 0) {
    return {
      nextFrozenPrefix: slidingMessages,
      deferredTailMessages: [],
      activeLorebookMsg: cloneMessage(activeLorebookMsg),
    };
  }
  const splitIdx = basePreChatLen + relUserIdx;
  return {
    nextFrozenPrefix: [...mainPart.slice(0, splitIdx), ...extraPart],
    deferredTailMessages: mainPart.slice(splitIdx),
    activeLorebookMsg: cloneMessage(activeLorebookMsg),
  };
}

/**
 * Build a fresh Epoch 0 baseline state from current raw messages.
 * Optionally preserves a learned caching blueprint, rolling 3-turn history, and validated tailPlan
 * across routine break-even / TTL resets where prompt structure did not change.
 */
function buildBaselineState(
  scopeKey,
  currRawMessages,
  chatMessageIds,
  nowMs,
  preservedBlueprint = null,
  prevTurnHistory = [],
  chatMeta = null,
  detectedPostCount = 0,
  promotionMode = DEFAULT_SETTINGS.preChatSystemPromotion,
  hoistToTop = DEFAULT_SETTINGS.hoistSystemPreChat,
  tailOptEnabled = DEFAULT_SETTINGS.tailOptimizationEnabled,
  preservedTailPlan = null,
  insertPosition = DEFAULT_SETTINGS.insertPosition || 'before_last_user'
) {
  const postOverride =
    Number.isInteger(detectedPostCount) && detectedPostCount > 0 ? detectedPostCount : null;
  const zone = extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, postOverride);
  const activeTurn = findActiveTurn(currRawMessages, chatMessageIds, chatMeta);
  const hasLaterNonSystem = [...zone.chatMessages, ...zone.postMessages].some(
    (m) => m && m.role !== 'system'
  );
  const effectiveHoist = promotionMode !== 'off' && Boolean(hoistToTop);
  const promoted = promotePreChatMessages(zone.preChatMessages, {
    mode: promotionMode,
    hoistToTop: effectiveHoist,
    chatMessageIds,
    hasLaterNonSystem,
  });

  let frozenPreChat = promoted.messages;
  let topSystemChars = promoted.topSystemChars;
  let outPostMessages = cloneMessages(zone.postMessages);
  let tailPlan = null;
  let frozenTailSlots = [];

  const baselineTailPostCount = postOverride || zone.postMessages.length;
  const hasPriorNonSystemChat = zone.chatMessages.some((m) => m && m.role !== 'system');
  if (
    tailOptEnabled &&
    baselineTailPostCount > 0 &&
    preservedTailPlan &&
    validateTailPlan(preservedTailPlan, currRawMessages, baselineTailPostCount)
  ) {
    tailPlan = JSON.parse(JSON.stringify(preservedTailPlan));
    const built = buildFrozenTailSlotsFromPlan(tailPlan, currRawMessages, {
      rawPostMessages: zone.postMessages,
      hasPriorNonSystem: hasPriorNonSystemChat,
    });
    frozenTailSlots = built.frozenTailSlots;
    outPostMessages = built.keptPostMessages;
    if (frozenTailSlots.length > 0) {
      const inserted = insertFrozenTailSlotsIntoPreChat(
        frozenPreChat,
        frozenTailSlots,
        effectiveHoist
      );
      frozenPreChat = inserted.messages;
      topSystemChars = inserted.topSystemChars;
    }
  }

  const sealedChat = sealPostPreChatSystemRoles(zone.chatMessages, effectiveHoist);
  const sealedPost = sealPostPreChatSystemRoles(outPostMessages, effectiveHoist);
  outPostMessages = sealedPost.messages;
  const sealedTailSystemCount = sealedChat.demotedCount + sealedPost.demotedCount;

  const frozenSentPrefix = [...cloneMessages(frozenPreChat), ...sealedChat.messages];
  const staticHash = hashText(frozenPreChat.map(messageFingerprint).join('|'));
  const epochId = createEpochId(nowMs);
  const baseHistory = Array.isArray(prevTurnHistory) ? prevTurnHistory : [];
  const entry = createTurnHistoryEntry({
    currRawMessages,
    chatMessageIds,
    diffSummary: null,
    slidingWindow: false,
    chatMeta,
    postCountOverride: postOverride,
    turnSeq: nextTurnSeq(baseHistory),
    nowMs,
  });
  const blueprint = preservedBlueprint
    ? { ...JSON.parse(JSON.stringify(preservedBlueprint)), epochId }
    : createEmptyBlueprint(epochId);

  const initLedger = createEmptyLedger(zone.part.firstChatId, staticHash, epochId);
  initLedger.prefixMessageIds = zone.prefixMessages.map((_, idx) => `m${idx}`);
  initLedger.nextMessageSeq = zone.prefixMessages.length;
  const savedRescuedMeta = buildSavedRescuedChatMeta(currRawMessages, zone.part, chatMessageIds, chatMeta);
  const initialHistoricalRescuedAnchors = buildUpdatedHistoricalRescuedAnchors(
    chatMeta?.historicalRescuedAnchors || null,
    currRawMessages,
    zone.part,
    chatMessageIds,
    chatMeta
  );

  return {
    scopeKey,
    epochId,
    frozenPreChat,
    frozenSentPrefix,
    preChatPromotionMode: promotionMode,
    hoistSystemPreChat: effectiveHoist,
    tailOptimizationEnabled: Boolean(tailOptEnabled),
    insertPosition: insertPosition || DEFAULT_SETTINGS.insertPosition || 'before_last_user',
    tailPlan,
    frozenTailSlots,
    promotedSystemCount: promoted.promotedCount,
    hoistedSystemCount: promoted.hoistedCount,
    sealedChatSystemCount: sealedChat.demotedCount,
    sealedTailSystemCount,
    topSystemChars,
    detectedPostCount: postOverride || 0,
    lastRawMessages: cloneMessages(currRawMessages),
    lastRawHash: rawMessagesHash(currRawMessages),
    lastPostMessages: outPostMessages,
    lastActiveUserId: activeTurn?.id || null,
    lastActiveUserHash: activeTurn?.messageHash || null,
    lastStoreMessageCount: Number(chatMeta?.storeMessageCount || 0),
    lastChatWindowStartIdx: zone.preChatMessages.length,
    bakedChatTurns: [],
    ...(savedRescuedMeta ? { lastRescuedChatMeta: savedRescuedMeta } : {}),
    ...(initialHistoricalRescuedAnchors.length > 0
      ? { historicalRescuedAnchors: initialHistoricalRescuedAnchors }
      : {}),
    lastRequestAtMs: nowMs,
    beforeLastTurn: null,
    turnHistory: appendTurnHistory(baseHistory, entry),
    blueprint,
    ledger: initLedger,
  };
}

function buildResetState(
  scopeKey,
  currRawMessages,
  chatMessageIds,
  nowMs,
  reason,
  prevState,
  blueprintOverride = null,
  chatMeta = null,
  detectedPostCountOverride = null,
  promotionMode = DEFAULT_SETTINGS.preChatSystemPromotion,
  hoistToTop = DEFAULT_SETTINGS.hoistSystemPreChat,
  tailOptEnabled = DEFAULT_SETTINGS.tailOptimizationEnabled,
  tailPlanOverride = null,
  insertPosition = DEFAULT_SETTINGS.insertPosition || 'before_last_user'
) {
  const keepBlueprint =
    ROUTINE_RESET_REASONS.has(reason) && Boolean(blueprintOverride || prevState?.blueprint);
  let carriedPostCount = 0;
  let carriedTailPlan = null;

  const dropPrevTailPlan =
    reason === 'tail_optimization_toggled' || reason === 'frozen_tail_slots_lost';
  const candidatePost =
    Number.isInteger(detectedPostCountOverride) && detectedPostCountOverride > 0
      ? detectedPostCountOverride
      : dropPrevTailPlan
        ? 0
        : Number(prevState?.detectedPostCount || 0);
  if (candidatePost > 0 && Array.isArray(prevState?.lastRawMessages)) {
    carriedPostCount = validateDetectedPostCount(
      prevState.lastRawMessages,
      currRawMessages,
      candidatePost,
      chatMessageIds
    );
  }

  // Carry any structurally validated tailPlan across routine/rewrite resets (except explicit
  // toggle-off or `frozen_tail_slots_lost`, where stale `prevState.tailPlan` MUST be dropped, H2)
  // so the new Epoch starts cleanly with `#1 system` frozen tail slots and `< 2,049 tok` tail!
  const candidatePlan = tailPlanOverride || (dropPrevTailPlan ? null : prevState?.tailPlan || null);
  const planPostCount =
    carriedPostCount > 0
      ? carriedPostCount
      : extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, null).postMessages.length;
  if (
    tailOptEnabled &&
    !dropPrevTailPlan &&
    planPostCount > 0 &&
    candidatePlan &&
    validateTailPlan(candidatePlan, currRawMessages, planPostCount)
  ) {
    carriedTailPlan = candidatePlan;
  }

  return buildBaselineState(
    scopeKey,
    currRawMessages,
    chatMessageIds,
    nowMs,
    keepBlueprint ? blueprintOverride || prevState.blueprint : null,
    keepBlueprint ? prevState?.turnHistory || [] : [],
    chatMeta,
    carriedPostCount,
    promotionMode,
    hoistToTop,
    tailOptEnabled,
    carriedTailPlan,
    insertPosition
  );
}

/**
 * When a fresh baseline (Turn 0 or un-planned auto_rebase) already carries heavy native
 * `postMessages` (>= 1,200 tok of unlocked candidates), run Call #1 (`tail_layout`) immediately
 * on Turn 0 so `#1 system` is warmed at its final layout on the very first turn — eliminating the
 * forced Turn 0 -> Turn 1 `systemInstruction` cache miss!
 */
async function applyBaselineTailLayoutIfHeavy({
  baselineState,
  rawList,
  chatMessageIds,
  activeUser,
  tailOptEnabled,
  apiKey,
  settings,
  evaluateTailLayoutFn,
  maxJevCalls,
  jevTracker = null,
  jevCallsUsed = 0,
  nowMs = Date.now(),
  isStaleFn = null,
}) {
  if (typeof isStaleFn === 'function' && isStaleFn()) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null, abortedStale: true };
  }
  if (
    !baselineState ||
    baselineState.tailPlan ||
    !tailOptEnabled ||
    !hasUsableProviderConfig(settings, apiKey) ||
    typeof evaluateTailLayoutFn !== 'function' ||
    jevCallsUsed >= maxJevCalls ||
    !Array.isArray(baselineState.lastPostMessages) ||
    baselineState.lastPostMessages.length === 0
  ) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null };
  }

  const postCount = baselineState.lastPostMessages.length;
  const analysis = analyzeSingleTurnTailSlots(rawList, postCount, {
    chatMessageIds,
    activeTurnIndex: activeUser?.index ?? -1,
  });

  if (
    analysis.candidateSlots.length === 0 ||
    analysis.candidateEstimatedTokens < BASELINE_TAIL_OPT_MIN_TOKENS
  ) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null };
  }

  const tracker = jevTracker || createJevTracker();
  if (typeof isStaleFn === 'function' && isStaleFn()) {
    return { state: baselineState, jevTracker: tracker, jevCallsUsed, keptTailTokens: null, abortedStale: true };
  }
  const layoutRes = await evaluateTailLayoutFn({
    candidateSlots: analysis.candidateSlots,
    contextInfo: {
      totalMessages: rawList.length,
      postCount,
      estimatedPostTokens: analysis.totalEstimatedTokens,
      activeTurnNegOffset: analysis.activeTurnNegOffset,
      singleTurnBaseline: true,
    },
    apiKey,
    settings,
  });
  const nextCallsUsed =
    jevCallsUsed + (Number.isFinite(Number(layoutRes?.callCount)) ? Number(layoutRes.callCount) : 1);
  recordJevStage(tracker, 'tail_layout', layoutRes, { fatal: false });
  if (typeof isStaleFn === 'function' && isStaleFn()) {
    return { state: baselineState, jevTracker: tracker, jevCallsUsed: nextCallsUsed, keptTailTokens: null, abortedStale: true };
  }

  if (!layoutRes || !layoutRes.ok) {
    return { state: baselineState, jevTracker: tracker, jevCallsUsed: nextCallsUsed, keptTailTokens: null };
  }

  const planned = buildTailPlanFromDecisions(
    analysis,
    layoutRes.decisions,
    postCount,
    nowMs,
    'native_post'
  );
  const preLen = baselineState.frozenPreChat.length;
  const chatPortion = baselineState.frozenSentPrefix.slice(preLen);
  const hasPriorNonSystem = chatPortion.some((m) => m && m.role !== 'system');
  // Use untouched `rawList.slice(-postCount)` so original `role: 'system'` slots match `tailPlan`!
  const rawPostSlice = rawList.slice(-postCount);
  const built = buildFrozenTailSlotsFromPlan(planned, rawList, {
    rawPostMessages: rawPostSlice,
    hasPriorNonSystem,
  });
  const sealedKeptPost = sealPostPreChatSystemRoles(
    built.keptPostMessages,
    Boolean(baselineState.hoistSystemPreChat)
  );

  let nextFrozenPreChat = baselineState.frozenPreChat;
  let nextTopSystemChars = baselineState.topSystemChars;
  if (built.frozenTailSlots.length > 0) {
    const inserted = insertFrozenTailSlotsIntoPreChat(
      baselineState.frozenPreChat,
      built.frozenTailSlots,
      baselineState.hoistSystemPreChat
    );
    nextFrozenPreChat = inserted.messages;
    nextTopSystemChars = inserted.topSystemChars;
  }

  const nextFrozenSentPrefix = [...cloneMessages(nextFrozenPreChat), ...cloneMessages(chatPortion)];
  const nextStaticHash = hashText(nextFrozenPreChat.map(messageFingerprint).join('|'));
  const updatedState = {
    ...baselineState,
    frozenPreChat: nextFrozenPreChat,
    frozenSentPrefix: nextFrozenSentPrefix,
    topSystemChars: nextTopSystemChars,
    sealedTailSystemCount: (baselineState.sealedChatSystemCount || 0) + sealedKeptPost.demotedCount,
    tailPlan: planned,
    frozenTailSlots: built.frozenTailSlots,
    lastPostMessages: sealedKeptPost.messages,
    ledger: {
      ...baselineState.ledger,
      staticHash: nextStaticHash,
    },
  };

  return {
    state: updatedState,
    jevTracker: tracker,
    jevCallsUsed: nextCallsUsed,
    keptTailTokens: built.keptEstimatedTokens,
  };
}

/**
 * Main end-to-end turn processor.
 * Coordinates:
 * - First request / blank protection (+ immediate Baseline Call #1 when native postMessages are heavy)
 * - Reroll (Regenerate) deduplication & rollback
 * - Continue transient handling
 * - Call #1: Epoch Tail Layout Planner (hoist static post-cards, freeze & diff rolling memory)
 * - Fast Path (0ms, 0 Jev calls) — both growing chat & sliding-window preChat
 * - 3-Turn Volatility Profile + Jev Caching Blueprint learning & 0-call reuse
 * - Call #2: Hierarchical Prefix + Frozen-Tail Diff Decisions (within strict per-turn call cap)
 * - Call #3: Conditional Adaptive Tail Refinement (never drops memory_summary)
 * - Frozen Prefix byte-exact preservation + Ledger (full/update/ref/replaces) + Auto Epoch Reset
 * - Sliding-window preChat freezing & active delta carry-forward
 * - Fail-Open pass-through on any Jev error/timeout
 * @param {{
 *   scopeKey: string,
 *   currRawMessages: RisuMessage[],
 *   prevScopeState: ScopeState | null,
 *   chatMessageIds: Set<string>,
 *   liveChatMessageIds?: Set<string> | null,
 *   chatMeta?: Record<string, any> | null,
 *   lorebookHints?: LorebookHint[],
 *   lorebookEntries?: RisuLorebookEntry[],
 *   lorebookCatalogLoaded?: boolean,
 *   settings: JevcacheSettings,
 *   apiKey: string,
 *   evaluateJevFn: Function,
 *   evaluateTailLayoutFn?: Function | null,
 *   evaluateTailRefinementFn?: Function | null,
 *   nowMs?: number,
 *   isStaleFn?: (() => boolean) | null,
 * }} params
 * @returns {Promise<RebuildResult>}
 */
async function processRequestTurn({
  scopeKey,
  currRawMessages,
  prevScopeState,
  chatMessageIds,
  liveChatMessageIds = null,
  chatMeta = null,
  lorebookHints = [],
  lorebookEntries = [],
  lorebookCatalogLoaded = undefined,
  settings,
  apiKey,
  evaluateJevFn,
  evaluateTailLayoutFn = null,
  evaluateTailRefinementFn = null,
  nowMs = Date.now(),
  isStaleFn = null,
}) {
  const origRawList = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (origRawList.length === 0) {
    return {
      outcome: 'passthrough_empty',
      messages: origRawList,
      nextScopeState: prevScopeState || null,
      prefixPreserved: false,
      jevResult: null,
    };
  }

  const isAborted = () => typeof isStaleFn === 'function' && Boolean(isStaleFn());
  const makeAbortedResult = (tracker = null) => ({
    outcome: 'aborted_stale',
    reason: 'config_or_scope_changed',
    messages: cloneMessages(origRawList),
    nextScopeState: null,
    prefixPreserved: false,
    jevResult: finalizeJevTracker(tracker),
  });
  if (isAborted()) {
    return makeAbortedResult(null);
  }

  // M7: Never mutate roles (system promotion/hoisting/tail optimization) on first request or while
  // staying unconfigured; if a previously configured scope loses its provider config, preserve
  // `layoutSettingChanged = false` so Step 8 cleanly reaches `fail_open` (`missing_api_key` /
  // `missing_custom_config`) rather than silently auto-rebasing.
  const providerReady = hasUsableProviderConfig(settings, apiKey);
  const preserveUnconfiguredLayout =
    !providerReady && (!prevScopeState || prevScopeState.preChatPromotionMode === 'off');
  const promotionMode = preserveUnconfiguredLayout ? 'off' : resolvePromotionMode(settings);
  const hoistToTop =
    !preserveUnconfiguredLayout && promotionMode !== 'off' && resolveHoistToTop(settings);
  const tailOptEnabled = !preserveUnconfiguredLayout && resolveTailOptEnabled(settings);
  const dynamicLorebookEnabled =
    !preserveUnconfiguredLayout && providerReady && settings?.dynamicLorebookIsolation !== false;
  const lorebookPoolEnabled = dynamicLorebookEnabled && settings?.lorebookPoolEnabled !== false;
  const insertPosition = resolveInsertPosition(settings);
  const maxJevCalls = resolveMaxJevCalls(settings);
  // Always hash the ORIGINAL unstripped request so lorebook activation/deactivation skips
  // identical-request replay and enters fast_path to update Tier 3 cleanly.
  const currRawHash = rawMessagesHash(origRawList);
  const initialChatMeta = withHistoricalRescuedAnchors(chatMeta, prevScopeState?.historicalRescuedAnchors);

  // Pre-Diff Dynamic Lorebook Isolation (Pattern A standalone + Pattern B lossless in-message split).
  // Executes strictly BEFORE promotePreChatMessages, checkFastPath, extractPrefixDiff,
  // buildThreeTurnProfile, matchHunksAgainstBlueprint, and changeRatio.
  const lorebookExtract = dynamicLorebookEnabled
    ? extractDynamicLorebooksFromPreChat(origRawList, lorebookEntries, {
        chatMessageIds,
        chatMeta: initialChatMeta,
      })
    : {
        strippedMessages: origRawList,
        extractedEntries: [],
        patternACount: 0,
        patternBCount: 0,
        verifiedSplits: 0,
        abortedSplits: 0,
        catalogSize: 0,
      };
  const rawList =
    lorebookExtract.extractedEntries.length > 0 ? lorebookExtract.strippedMessages : origRawList;
  const catalogVerifiedAvailable = Boolean(
    lorebookCatalogLoaded === true ||
      (lorebookCatalogLoaded === undefined && Array.isArray(lorebookEntries) && lorebookEntries.length > 0)
  );

  const finalizeFreshBaseline = (
    freshState,
    {
      enabled = dynamicLorebookEnabled,
      recordDynamicSetting = enabled,
      recordPoolSetting = enabled && lorebookPoolEnabled,
      isolatedBaseline = Boolean(enabled && catalogVerifiedAvailable),
    } = {}
  ) =>
    finalizeBaselineWithLorebooks({
      state: freshState,
      origRawHash: currRawHash,
      extractedEntries: enabled ? lorebookExtract.extractedEntries : [],
      settings,
      dynamicLorebookEnabled: enabled,
      lorebookPoolEnabled: enabled && lorebookPoolEnabled,
      recordDynamicSetting,
      recordPoolSetting,
      isolatedBaseline,
      insertPosition,
    });

  const buildLorebookDiag = (poolState = null, poolRes = null) => {
    const diagExtra = {};
    if (lorebookExtract.extractedEntries.length > 0) {
      diagExtra.dynamicLorebooks = lorebookExtract.extractedEntries.length;
    }
    if (lorebookExtract.patternACount > 0) {
      diagExtra.lorebookPatternA = lorebookExtract.patternACount;
    }
    if (lorebookExtract.patternBCount > 0) {
      diagExtra.lorebookPatternB = lorebookExtract.patternBCount;
    }
    if (lorebookExtract.abortedSplits > 0) {
      diagExtra.lorebookAbortedSplits = lorebookExtract.abortedSplits;
    }
    const totalPoolEntries = Number(poolState?.totalPoolEntries || 0);
    const totalPoolTokens = Number(poolState?.totalPoolTokens || 0);
    if (totalPoolEntries > 0) {
      diagExtra.lorebookPoolEntries = totalPoolEntries;
      diagExtra.lorebookPoolTokens = totalPoolTokens;
    }
    if (poolRes && poolRes.pooledRefCount > 0) {
      diagExtra.lorebookPoolRefs = poolRes.pooledRefCount;
    }
    if (poolRes && poolRes.promotedCount > 0) {
      diagExtra.lorebookPoolPromoted = poolRes.promotedCount;
    }
    return diagExtra;
  };

  const activeUser = findActiveTurn(rawList, chatMessageIds, initialChatMeta);
  const storeChatIdsCount = chatMeta?.allChatIds ? chatMeta.allChatIds.size : liveChatMessageIds ? liveChatMessageIds.size : 0;
  const currStoreCount = Number(chatMeta?.storeMessageCount || storeChatIdsCount || 0);
  const prevStoreCount = Number(prevScopeState?.lastStoreMessageCount || 0);

  // 1. First request protection (no previous baseline or no chat turn yet)
  if (!prevScopeState || !Array.isArray(prevScopeState.lastRawMessages) || !activeUser) {
    // Never seed a cold baseline from a transient Continue request containing CONTINUE_SENTINEL (H6-R35, H6-R38).
    if (
      !prevScopeState &&
      detectContinueRequest(rawList, null, chatMessageIds, initialChatMeta)
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_cold_passthrough',
        messages: cloneMessages(origRawList),
        nextScopeState: null,
        prefixPreserved: false,
        jevResult: null,
      };
    }
    const baseFresh = buildBaselineState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      null,
      [],
      chatMeta,
      0,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      null,
      insertPosition
    );
    const opt =
      providerReady && activeUser
        ? await applyBaselineTailLayoutIfHeavy({
            baselineState: baseFresh,
            rawList,
            chatMessageIds,
            activeUser,
            tailOptEnabled,
            apiKey,
            settings,
            evaluateTailLayoutFn,
            maxJevCalls,
            nowMs,
            isStaleFn,
          })
        : { state: baseFresh, jevTracker: null, jevCallsUsed: 0, keptTailTokens: null };
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state, { enabled: providerReady && dynamicLorebookEnabled });
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'baseline_created',
      reason: prevScopeState ? 'first_request_blank' : 'no_previous_baseline',
      messages: providerReady ? assembleBaselineMessages(fresh) : cloneMessages(origRawList),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker),
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots,
        frozenMemorySlots,
        ...(opt.keptTailTokens !== null ? { keptTailTokens: opt.keptTailTokens } : {}),
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed: opt.jevCallsUsed,
        ...(opt.jevTracker?.stages?.length
          ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
          : {}),
      },
    };
  }

  // 1.25. Unavailable provider config after an existing scope was created (M7-R1):
  //       Never serve transformed messages (replayed deltas, converted roles, frozen tail slots,
  //       dynamic lorebook isolation, or blueprint reuse) once the API key / custom provider
  //       config is removed or invalidated.
  //       Preserve cold/transient Continue semantics without mutating persistent state.
  if (!providerReady) {
    const unconfPrevMeta = withHistoricalRescuedAnchors(
      prevScopeState.lastRescuedChatMeta,
      prevScopeState.historicalRescuedAnchors,
      { historical: true }
    );
    if (
      detectContinueRequest(
        origRawList,
        prevScopeState.lastRawMessages,
        chatMessageIds,
        initialChatMeta,
        unconfPrevMeta
      )
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_passthrough_unchanged_state',
        messages: cloneMessages(origRawList),
        nextScopeState: prevScopeState,
        prefixPreserved: false,
        jevResult: null,
      };
    }

    const prevWasTransformed =
      (prevScopeState.preChatPromotionMode || 'off') !== 'off' ||
      Boolean(prevScopeState.hoistSystemPreChat) ||
      Boolean(prevScopeState.tailOptimizationEnabled) ||
      Boolean(prevScopeState.lastActiveLorebookMsg) ||
      Number(prevScopeState.lorebookPool?.totalPoolEntries || 0) > 0 ||
      (Array.isArray(prevScopeState.ledger?.turns) && prevScopeState.ledger.turns.length > 0) ||
      (Array.isArray(prevScopeState.frozenTailSlots) && prevScopeState.frozenTailSlots.length > 0);
    if (prevWasTransformed) {
      const fresh = finalizeFreshBaseline(
        buildBaselineState(
          scopeKey,
          origRawList,
          chatMessageIds,
          nowMs,
          prevScopeState.blueprint || null,
          prevScopeState.turnHistory || [],
          chatMeta,
          0,
          'off',
          false,
          false,
          null,
          insertPosition
        ),
        { enabled: false }
      );
      return {
        outcome: 'fail_open',
        reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
        messages: cloneMessages(origRawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: null,
        diag: {
          totalMsgs: origRawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          jevCallsUsed: 0,
        },
      };
    }
  }

  // 1.5. Role-promotion, top-hoisting, tail-optimization, or dynamic-lorebook setting changed
  //      (or upgraded from an older snapshot with a shifted post suffix): perform a clean routine
  //      rebase preserving the learned blueprint and shifted post count so the new layout warms immediately.
  const prevPromotionMode = prevScopeState.preChatPromotionMode || 'off';
  const prevHoistToTop = Boolean(prevScopeState.hoistSystemPreChat);
  const prevTailOptEnabled =
    typeof prevScopeState.tailOptimizationEnabled === 'boolean'
      ? prevScopeState.tailOptimizationEnabled
      : prevScopeState.detectedPostCount > 0
        ? false
        : DEFAULT_SETTINGS.tailOptimizationEnabled;
  const prevInsertPosition =
    prevScopeState.insertPosition || DEFAULT_SETTINGS.insertPosition || 'before_last_user';
  const prevDynamicLorebook =
    typeof prevScopeState.dynamicLorebookIsolation === 'boolean'
      ? prevScopeState.dynamicLorebookIsolation
      : DEFAULT_SETTINGS.dynamicLorebookIsolation;
  const prevLorebookPoolEnabled =
    typeof prevScopeState.lorebookPoolEnabled === 'boolean'
      ? prevScopeState.lorebookPoolEnabled
      : DEFAULT_SETTINGS.lorebookPoolEnabled;
  // P1-LB-R2: Rebase legacy (v0.3.13) or unisolated fallback baselines (catalog-unavailable /
  // Jev fail_open raw baselines) before replay or diffing as soon as a dynamic lorebook catalog
  // is present, so deactivated lorebooks can never linger in frozenPreChat or duplicate in Tier 3.
  const prevBaselineIsolated =
    prevScopeState.lorebookIsolationVersion === LOREBOOK_ISOLATION_VERSION &&
    prevScopeState.lorebookIsolatedBaseline === true;

  // P1-LB-R8: If a previously isolated Epoch temporarily loses lorebook catalog availability
  // mid-epoch (`lorebookCatalogLoaded === false`), fail open with a state-immutable raw
  // passthrough instead of diffing unidentified dynamic lorebooks into persistent deltas or Jev.
  if (dynamicLorebookEnabled && prevBaselineIsolated && lorebookCatalogLoaded === false) {
    return {
      outcome: 'fail_open',
      reason: 'lorebook_catalog_unavailable',
      messages: cloneMessages(origRawList),
      nextScopeState: prevScopeState,
      prefixPreserved: false,
      jevResult: null,
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: Array.isArray(prevScopeState.frozenPreChat)
          ? prevScopeState.frozenPreChat.length
          : 0,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        jevCallsUsed: 0,
      },
    };
  }

  const needsLorebookBaselineUpgrade = Boolean(
    dynamicLorebookEnabled && !prevBaselineIsolated && lorebookExtract.catalogSize > 0
  );
  const dynamicLorebookSettingChanged =
    prevDynamicLorebook !== dynamicLorebookEnabled ||
    (dynamicLorebookEnabled &&
      prevLorebookPoolEnabled &&
      !lorebookPoolEnabled &&
      Number(prevScopeState.lorebookPool?.totalPoolEntries || 0) > 0);

  const layoutSettingChanged =
    prevPromotionMode !== promotionMode ||
    prevHoistToTop !== hoistToTop ||
    prevTailOptEnabled !== tailOptEnabled ||
    prevInsertPosition !== insertPosition ||
    dynamicLorebookSettingChanged ||
    needsLorebookBaselineUpgrade;

  // 2. Identical raw retry / exact reroll (when layout settings are unchanged) -> enforce common
  //    Epoch policy (TTL / maxDeltaTokens / maxFrozenTurns, M1) before returning exact replay.
  if (!layoutSettingChanged && prevScopeState.lastRawHash && prevScopeState.lastRawHash === currRawHash) {
    const replayPolicy = evaluateCommonEpochPolicyReset(prevScopeState, settings, nowMs);
    if (replayPolicy.shouldReset) {
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        replayPolicy.reason,
        prevScopeState,
        null,
        chatMeta,
        prevScopeState.detectedPostCount || 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        prevScopeState.tailPlan || null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: replayPolicy.reason,
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: origRawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          shiftedPost: fresh.detectedPostCount || 0,
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots: freshTailKinds.hoistedTailSlots,
          frozenMemorySlots: freshTailKinds.frozenMemorySlots,
          ...buildLorebookDiag(fresh.lorebookPool),
          jevCallsUsed: opt.jevCallsUsed,
        },
      };
    }
    const replayed = assembleBaselineMessages(prevScopeState);
    return {
      outcome: 'fast_path_replay',
      reason: 'identical_request_replay',
      messages: replayed,
      nextScopeState: { ...prevScopeState, lastRequestAtMs: nowMs },
      prefixPreserved: true,
      jevResult: null,
    };
  }

  // 3. Continue request detection -> transient pass keeping frozen prefix intact with zero ledger
  //    mutation on fast path, OR state-immutable raw passthrough when non-fast-path (H3).
  const contPrevMeta = withHistoricalRescuedAnchors(
    prevScopeState.lastRescuedChatMeta,
    prevScopeState.historicalRescuedAnchors,
    { historical: true }
  );
  const isContinue = detectContinueRequest(
    rawList,
    prevScopeState.lastRawMessages,
    chatMessageIds,
    initialChatMeta,
    contPrevMeta
  );
  if (isContinue) {
    if (!layoutSettingChanged) {
      const contPostCount = validateDetectedPostCount(
        prevScopeState.lastRawMessages,
        rawList,
        prevScopeState.detectedPostCount || 0,
        chatMessageIds
      );
      const contHistory = detectRewrittenHistory(
        prevScopeState.lastRawMessages,
        rawList,
        chatMessageIds,
        {
          liveChatMessageIds,
          chatMeta: initialChatMeta,
          prevChatMeta: contPrevMeta,
          postCountOverride: contPostCount || null,
          isContinue: true,
        }
      );
      const fast = checkFastPath(
        prevScopeState.lastRawMessages,
        rawList,
        chatMessageIds,
        contHistory,
        contPostCount || null,
        initialChatMeta,
        contPrevMeta
      );
      if (fast.isFastPath) {
        let basePrefix = fast.slidingWindow
          ? cloneMessages(getFrozenPreChat(prevScopeState, chatMessageIds))
          : cloneMessages(prevScopeState.frozenSentPrefix);
        let contBakedDeltaTexts = new Set();
        let contSplitRes = {
          frozenPreChat: basePrefix,
          currSplitIdx:
            fast.slidingWindow &&
            Number.isInteger(contHistory.currSlidingStartIdx) &&
            contHistory.currSlidingStartIdx >= 0
              ? contHistory.currSlidingStartIdx
              : null,
          bakedDeltaTexts: contBakedDeltaTexts,
          disjointOk: true,
          bakedRawEnd: prevScopeState.lastChatWindowStartIdx ?? null,
        };
        if (fast.slidingWindow) {
          contSplitRes = resolveSplitRangeFrozenPreChat({
            prevState: prevScopeState,
            historyInfo: contHistory,
            basePreChat: basePrefix,
            chatMessageIds,
            postCountOverride: contPostCount || null,
            prevChatMeta: contPrevMeta,
          });
          basePrefix = contSplitRes.frozenPreChat;
          contBakedDeltaTexts = contSplitRes.bakedDeltaTexts;
        }
        const contCurrSplitIdx = contSplitRes.currSplitIdx;
        const contPrevSplitIdx =
          fast.slidingWindow && Number.isInteger(contHistory.firstTrimmedPrevIdx)
            ? contHistory.firstTrimmedPrevIdx
            : null;
        const contPrevZone = extractPrefixZone(
          prevScopeState.lastRawMessages,
          chatMessageIds,
          contPrevSplitIdx,
          contPrevMeta,
          contPostCount || null
        );
        const contCurrZone = extractPrefixZone(
          rawList,
          chatMessageIds,
          contCurrSplitIdx,
          initialChatMeta,
          contPostCount || null
        );
        const prevHadFrozenTailSlots =
          Array.isArray(prevScopeState.frozenTailSlots) && prevScopeState.frozenTailSlots.length > 0;
        const contTailPostCount = contPostCount || contCurrZone.postMessages.length;
        const contPlan =
          tailOptEnabled &&
          contTailPostCount > 0 &&
          prevScopeState.tailPlan &&
          validateTailPlan(prevScopeState.tailPlan, rawList, contTailPostCount)
            ? prevScopeState.tailPlan
            : null;
        const contTailLost = prevHadFrozenTailSlots && !contPlan;
        const contTailChanged =
          prevHadFrozenTailSlots &&
          Boolean(contPlan) &&
          hasFrozenTailSlotChanges(
            prevScopeState.lastRawMessages,
            rawList,
            prevScopeState.frozenTailSlots,
            {
              tailPlan: contPlan,
              prevPostMessages: contPrevZone.postMessages,
              currPostMessages: contCurrZone.postMessages,
            }
          );

        const contRangeCheck = fast.slidingWindow
          ? checkFrozenPreChatRangeValidity({
              prevState: prevScopeState,
              frozenPreChat: basePrefix,
              currRawMessages: rawList,
              currZone: contCurrZone,
              chatMessageIds,
              splitPreRes: contSplitRes,
              postCountOverride: contPostCount || null,
              chatMeta: initialChatMeta,
              prevChatMeta: contPrevMeta,
            })
          : { valid: true, reason: null };

        const canServeFastContinue =
          !contTailLost &&
          !contTailChanged &&
          contRangeCheck.valid &&
          (!fast.slidingWindow || (!contHistory.chatCleared && basePrefix.length > 0));

        if (canServeFastContinue) {
          const contPoolRes = dynamicLorebookEnabled
            ? evaluateLorebookPoolTransition(
                prevScopeState.lorebookPool,
                lorebookExtract.extractedEntries,
                settings,
                { epochId: prevScopeState.epochId, readOnly: true }
              )
            : { activeLorebookMsg: null };
          const contActiveLoreMsg = contPoolRes.activeLorebookMsg || null;
          const contHasPriorNonSystem = fast.slidingWindow
            ? contCurrZone.chatMessages.some((m) => m && m.role !== 'system')
            : [...(prevScopeState.lastDeferredTailMessages || []), ...fast.newTailMessages].some(
                (m) => m && m.role !== 'system'
              );
          const rawContPost = partitionPostMessagesByTailPlan(fast.postMessages, contPlan, {
            hasPriorNonSystem: contHasPriorNonSystem,
          }).keptPostMessages;
          const contPost = sealPostPreChatSystemRoles(rawContPost, hoistToTop).messages;

          let contOutMessages;
          if (fast.slidingWindow) {
            const contPrevOrdZone = extractPrefixZone(
              prevScopeState.lastRawMessages,
              chatMessageIds,
              Number.isInteger(prevScopeState.lastChatWindowStartIdx)
                ? prevScopeState.lastChatWindowStartIdx
                : null,
              contPrevMeta,
              prevScopeState.detectedPostCount || contPostCount || null
            );
            const contPrevChatPart = slicePartitionForChatRange(
              contPrevOrdZone.part,
              contPrevOrdZone.preChatMessages.length,
              contPrevOrdZone.prefixMessages.length
            );
            const contCurrChatPart = slicePartitionForChatRange(
              contCurrZone.part,
              contCurrZone.preChatMessages.length,
              contCurrZone.prefixMessages.length
            );
            const assembled = assembleSlidingWindowPrefix({
              basePreChat: basePrefix,
              prevChatMessages: contPrevOrdZone.chatMessages,
              prevChatStartOffset: contPrevOrdZone.preChatMessages.length,
              prevChatPart: contPrevChatPart,
              currChatMessages: contCurrZone.chatMessages,
              chatStartOffset: contCurrZone.preChatMessages.length,
              currChatPart: contCurrChatPart,
              chatMessageIds,
              chatMeta: initialChatMeta,
              prevChatMeta: contPrevMeta,
              bakedDeltaTexts: contBakedDeltaTexts,
              ledger: prevScopeState.ledger,
              currentActiveUserId: null,
              currentDeltaText: '',
              insertPosition,
              frozenTailSlots: prevScopeState.frozenTailSlots,
              pinnedPoolMessages: collectPinnedLorebookPoolMessages(
                prevScopeState.lorebookPool,
                basePrefix
              ),
              hoistToTop,
              cloneLedger: true,
            });
            const splitCont = splitSlidingPrefixForActiveLorebook({
              slidingMessages: assembled.messages,
              basePreChatLen: basePrefix.length,
              activeLorebookMsg: contActiveLoreMsg,
              insertPosition,
              hasShiftedPostSuffix: contPostCount > 0,
            });
            contOutMessages = buildTieredOutgoingMessages({
              frozenSentPrefix: splitCont.nextFrozenPrefix,
              activeLorebookMsg: splitCont.activeLorebookMsg,
              deferredTailMessages: splitCont.deferredTailMessages,
              keptPostMessages: contPost,
            });
          } else {
            const contTiered = assembleTieredNonSlidingTurn({
              workingFrozenSentPrefix: basePrefix,
              workingDeferredTail: prevScopeState.lastDeferredTailMessages || [],
              baseNewTailMessages: fast.newTailMessages,
              deltaText: '',
              newlyPooledMsg: null,
              activeLorebookMsg: contActiveLoreMsg,
              dynamicAppendedMessages: [],
              insertPosition,
              hasShiftedPostSuffix: contPostCount > 0,
              hoistToTop,
            });
            contOutMessages = buildTieredOutgoingMessages({
              frozenSentPrefix: contTiered.nextFrozenPrefix,
              activeLorebookMsg: contTiered.activeLorebookMsg,
              deferredTailMessages: contTiered.deferredTailMessages,
              keptPostMessages: contPost,
            });
          }

          return {
            outcome: 'continue_transient',
            reason: 'continue_prefix_preserved',
            messages: contOutMessages,
            nextScopeState: { ...prevScopeState, lastRequestAtMs: nowMs },
            prefixPreserved: true,
            jevResult: null,
          };
        }
      }
    }

    // Non-fast-path Continue (e.g. system prompt/status mutated, frozen tail slots changed/lost,
    // layout toggled, or history rewritten): pass through raw messages verbatim WITHOUT mutating
    // persistent scope state, ledger, or turnHistory (H3).
    return {
      outcome: 'continue_transient',
      reason: 'continue_passthrough_unchanged_state',
      messages: cloneMessages(origRawList),
      nextScopeState: prevScopeState,
      prefixPreserved: false,
      jevResult: null,
    };
  }

  if (layoutSettingChanged) {
    const reason =
      prevPromotionMode !== promotionMode || prevHoistToTop !== hoistToTop
        ? 'promotion_mode_changed'
        : prevTailOptEnabled !== tailOptEnabled
          ? 'tail_optimization_toggled'
          : dynamicLorebookSettingChanged
            ? 'dynamic_lorebook_toggled'
            : needsLorebookBaselineUpgrade
              ? 'dynamic_lorebook_baseline_upgrade'
              : 'insert_position_changed';
    const fresh = finalizeFreshBaseline(
      buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        reason,
        prevScopeState,
        null,
        chatMeta,
        prevScopeState.detectedPostCount || 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        needsLorebookBaselineUpgrade ? prevScopeState.tailPlan || null : null,
        insertPosition
      )
    );
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: null,
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots,
        frozenMemorySlots,
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed: 0,
      },
    };
  }

  // 3.5. Enforce inactivity TTL even if the incoming non-Continue turn would otherwise be a reroll (M1).
  {
    const ttlMs = Math.max(0, Number(settings?.implicitTtlSeconds || 0)) * 1000;
    const hasTtlAccumulatedState =
      (Array.isArray(prevScopeState.ledger?.turns) && prevScopeState.ledger.turns.length > 0) ||
      Number(prevScopeState.lorebookPool?.totalPoolEntries || 0) > 0;
    if (
      ttlMs > 0 &&
      hasTtlAccumulatedState &&
      Number.isFinite(prevScopeState.lastRequestAtMs) &&
      nowMs - prevScopeState.lastRequestAtMs >= ttlMs
    ) {
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        'implicit_ttl_expired',
        prevScopeState,
        null,
        chatMeta,
        prevScopeState.detectedPostCount || 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        prevScopeState.tailPlan || null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: 'implicit_ttl_expired',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: origRawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          shiftedPost: fresh.detectedPostCount || 0,
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots: freshTailKinds.hoistedTailSlots,
          frozenMemorySlots: freshTailKinds.frozenMemorySlots,
          ...buildLorebookDiag(fresh.lorebookPool),
          jevCallsUsed: opt.jevCallsUsed,
        },
      };
    }
  }

  // 4. Reroll detection (same active turn ID with no new turn / DB growth / window advance)
  let workingPrev = prevScopeState;
  const reroll = detectReroll(rawList, prevScopeState, chatMessageIds, chatMeta);
  if (reroll.isReroll) {
    if (!prevScopeState.beforeLastTurn) {
      const baseFresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        null,
        [],
        chatMeta,
        0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'baseline_created',
        reason: 'baseline_turn_rerolled',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: origRawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          prevStoreChatIds: prevStoreCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots,
          frozenMemorySlots,
          ...(opt.keptTailTokens !== null ? { keptTailTokens: opt.keptTailTokens } : {}),
          ...buildLorebookDiag(fresh.lorebookPool),
          jevCallsUsed: opt.jevCallsUsed,
          ...(opt.jevTracker?.stages?.length
            ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
            : {}),
        },
      };
    }
    workingPrev = {
      ...prevScopeState,
      frozenPreChat: cloneMessages(getFrozenPreChat(prevScopeState.beforeLastTurn, chatMessageIds)),
      frozenSentPrefix: cloneMessages(prevScopeState.beforeLastTurn.frozenSentPrefix),
      preChatPromotionMode: prevScopeState.beforeLastTurn.preChatPromotionMode || promotionMode,
      hoistSystemPreChat:
        typeof prevScopeState.beforeLastTurn.hoistSystemPreChat === 'boolean'
          ? prevScopeState.beforeLastTurn.hoistSystemPreChat
          : hoistToTop,
      tailOptimizationEnabled:
        typeof prevScopeState.beforeLastTurn.tailOptimizationEnabled === 'boolean'
          ? prevScopeState.beforeLastTurn.tailOptimizationEnabled
          : tailOptEnabled,
      dynamicLorebookIsolation:
        typeof prevScopeState.beforeLastTurn.dynamicLorebookIsolation === 'boolean'
          ? prevScopeState.beforeLastTurn.dynamicLorebookIsolation
          : dynamicLorebookEnabled,
      lorebookPoolEnabled:
        typeof prevScopeState.beforeLastTurn.lorebookPoolEnabled === 'boolean'
          ? prevScopeState.beforeLastTurn.lorebookPoolEnabled
          : lorebookPoolEnabled,
      lorebookIsolationVersion:
        prevScopeState.beforeLastTurn.lorebookIsolationVersion ?? LOREBOOK_ISOLATION_VERSION,
      lorebookIsolatedBaseline: Boolean(prevScopeState.beforeLastTurn.lorebookIsolatedBaseline),
      insertPosition: prevScopeState.beforeLastTurn.insertPosition || insertPosition,
      tailPlan: prevScopeState.beforeLastTurn.tailPlan
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.tailPlan))
        : null,
      frozenTailSlots: Array.isArray(prevScopeState.beforeLastTurn.frozenTailSlots)
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.frozenTailSlots))
        : [],
      promotedSystemCount: Number(prevScopeState.beforeLastTurn.promotedSystemCount || 0),
      hoistedSystemCount: Number(prevScopeState.beforeLastTurn.hoistedSystemCount || 0),
      topSystemChars: Number(prevScopeState.beforeLastTurn.topSystemChars || 0),
      detectedPostCount: Number(prevScopeState.beforeLastTurn.detectedPostCount || 0),
      lastRawMessages: cloneMessages(prevScopeState.beforeLastTurn.lastRawMessages),
      lastRawHash: prevScopeState.beforeLastTurn.lastRawHash,
      lastPostMessages: cloneMessages(prevScopeState.beforeLastTurn.lastPostMessages || []),
      lastActiveLorebookMsg: prevScopeState.beforeLastTurn.lastActiveLorebookMsg
        ? cloneMessage(prevScopeState.beforeLastTurn.lastActiveLorebookMsg)
        : null,
      lastDeferredTailMessages: cloneMessages(
        prevScopeState.beforeLastTurn.lastDeferredTailMessages || []
      ),
      lorebookPool: prevScopeState.beforeLastTurn.lorebookPool
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.lorebookPool))
        : createEmptyLorebookPool(prevScopeState.epochId),
      lastActiveUserId: prevScopeState.beforeLastTurn.lastActiveUserId,
      lastActiveUserHash: prevScopeState.beforeLastTurn.lastActiveUserHash,
      lastStoreMessageCount: Number(prevScopeState.beforeLastTurn.lastStoreMessageCount || 0),
      ...(Number.isInteger(prevScopeState.beforeLastTurn.lastChatWindowStartIdx)
        ? { lastChatWindowStartIdx: prevScopeState.beforeLastTurn.lastChatWindowStartIdx }
        : {}),
      ...(Array.isArray(prevScopeState.beforeLastTurn.bakedChatTurns)
        ? { bakedChatTurns: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.bakedChatTurns)) }
        : { bakedChatTurns: [] }),
      ...(prevScopeState.beforeLastTurn.lastRescuedChatMeta
        ? { lastRescuedChatMeta: prevScopeState.beforeLastTurn.lastRescuedChatMeta }
        : { lastRescuedChatMeta: null }),
      ...(Array.isArray(prevScopeState.beforeLastTurn.historicalRescuedAnchors)
        ? { historicalRescuedAnchors: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.historicalRescuedAnchors)) }
        : { historicalRescuedAnchors: [] }),
      turnHistory: Array.isArray(prevScopeState.beforeLastTurn.turnHistory)
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.turnHistory))
        : [],
      blueprint: prevScopeState.beforeLastTurn.blueprint
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.blueprint))
        : createEmptyBlueprint(prevScopeState.epochId),
      ledger: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.ledger)),
      beforeLastTurn: prevScopeState.beforeLastTurn,
    };
  }

  let workingFrozenPreChat = cloneMessages(getFrozenPreChat(workingPrev, chatMessageIds));
  const snapshotBeforeThisTurn = {
    frozenPreChat: cloneMessages(workingFrozenPreChat),
    frozenSentPrefix: cloneMessages(workingPrev.frozenSentPrefix),
    preChatPromotionMode: workingPrev.preChatPromotionMode || promotionMode,
    hoistSystemPreChat: Boolean(workingPrev.hoistSystemPreChat),
    tailOptimizationEnabled:
      typeof workingPrev.tailOptimizationEnabled === 'boolean'
        ? workingPrev.tailOptimizationEnabled
        : tailOptEnabled,
    dynamicLorebookIsolation:
      typeof workingPrev.dynamicLorebookIsolation === 'boolean'
        ? workingPrev.dynamicLorebookIsolation
        : dynamicLorebookEnabled,
    lorebookPoolEnabled:
      typeof workingPrev.lorebookPoolEnabled === 'boolean'
        ? workingPrev.lorebookPoolEnabled
        : lorebookPoolEnabled,
    lorebookIsolationVersion:
      workingPrev.lorebookIsolationVersion ?? LOREBOOK_ISOLATION_VERSION,
    lorebookIsolatedBaseline: Boolean(workingPrev.lorebookIsolatedBaseline),
    insertPosition: workingPrev.insertPosition || insertPosition,
    tailPlan: workingPrev.tailPlan ? JSON.parse(JSON.stringify(workingPrev.tailPlan)) : null,
    frozenTailSlots: Array.isArray(workingPrev.frozenTailSlots)
      ? JSON.parse(JSON.stringify(workingPrev.frozenTailSlots))
      : [],
    promotedSystemCount: Number(workingPrev.promotedSystemCount || 0),
    hoistedSystemCount: Number(workingPrev.hoistedSystemCount || 0),
    topSystemChars: Number(workingPrev.topSystemChars || 0),
    detectedPostCount: Number(workingPrev.detectedPostCount || 0),
    lastRawMessages: cloneMessages(workingPrev.lastRawMessages),
    lastRawHash: workingPrev.lastRawHash,
    lastPostMessages: cloneMessages(workingPrev.lastPostMessages || []),
    lastActiveLorebookMsg: workingPrev.lastActiveLorebookMsg
      ? cloneMessage(workingPrev.lastActiveLorebookMsg)
      : null,
    lastDeferredTailMessages: cloneMessages(workingPrev.lastDeferredTailMessages || []),
    lorebookPool: workingPrev.lorebookPool
      ? JSON.parse(JSON.stringify(workingPrev.lorebookPool))
      : createEmptyLorebookPool(workingPrev.epochId),
    lastActiveUserId: workingPrev.lastActiveUserId,
    lastActiveUserHash: workingPrev.lastActiveUserHash,
    lastStoreMessageCount: Number(workingPrev.lastStoreMessageCount || 0),
    ...(Number.isInteger(workingPrev.lastChatWindowStartIdx)
      ? { lastChatWindowStartIdx: workingPrev.lastChatWindowStartIdx }
      : {}),
    ...(Array.isArray(workingPrev.bakedChatTurns) && workingPrev.bakedChatTurns.length > 0
      ? { bakedChatTurns: JSON.parse(JSON.stringify(workingPrev.bakedChatTurns)) }
      : {}),
    ...(workingPrev.lastRescuedChatMeta
      ? { lastRescuedChatMeta: workingPrev.lastRescuedChatMeta }
      : {}),
    ...(Array.isArray(workingPrev.historicalRescuedAnchors) && workingPrev.historicalRescuedAnchors.length > 0
      ? { historicalRescuedAnchors: JSON.parse(JSON.stringify(workingPrev.historicalRescuedAnchors)) }
      : {}),
    turnHistory: Array.isArray(workingPrev.turnHistory)
      ? JSON.parse(JSON.stringify(workingPrev.turnHistory))
      : [],
    blueprint: workingPrev.blueprint
      ? JSON.parse(JSON.stringify(workingPrev.blueprint))
      : createEmptyBlueprint(workingPrev.epochId),
    ledger: JSON.parse(JSON.stringify(workingPrev.ledger)),
  };

  // Compute natural post-chat count first so a partial shifted-suffix match (e.g. only the last 2
  // trailing cards matching byte-for-byte while earlier rolling memory cards mutated) can NEVER
  // shrink a larger native postMessages zone (e.g. 9 -> 2) or destroy a validated Baseline tailPlan!
  const rawCurrPart = partitionMessages(rawList, chatMessageIds, chatMeta);
  const naturalPostCount =
    rawCurrPart.chatEnd >= 0 ? Math.max(0, rawList.length - (rawCurrPart.chatEnd + 1)) : 0;

  const hasExistingNativeTailPlan = Boolean(
    tailOptEnabled &&
      workingPrev.tailPlan &&
      workingPrev.tailPlan.source !== 'shifted_post' &&
      Number.isInteger(workingPrev.tailPlan.postCount) &&
      workingPrev.tailPlan.postCount > 0
  );
  const nativeTailPlanValidNatural =
    hasExistingNativeTailPlan &&
    naturalPostCount > 0 &&
    validateTailPlan(workingPrev.tailPlan, rawList, naturalPostCount);
  const nativeTailPlanValidFallback =
    hasExistingNativeTailPlan &&
    !nativeTailPlanValidNatural &&
    validateTailPlan(workingPrev.tailPlan, rawList, workingPrev.tailPlan.postCount);
  const hasActiveNativeTailPlan = nativeTailPlanValidNatural || nativeTailPlanValidFallback;

  // Detect or validate a shifted trailing post-chat suffix ONLY when no active `native_post`
  // tailPlan already governs the tail AND only when it strictly extends beyond `naturalPostCount`.
  const prevDetectedPost = Number(workingPrev.detectedPostCount || 0);
  let detectedShiftedPostCount = 0;
  if (!hasActiveNativeTailPlan) {
    if (prevDetectedPost > 0) {
      detectedShiftedPostCount = validateDetectedPostCount(
        workingPrev.lastRawMessages,
        rawList,
        prevDetectedPost,
        chatMessageIds
      );
    } else {
      const shiftedPost = detectShiftedPostSuffix(workingPrev.lastRawMessages, rawList, chatMessageIds);
      if (shiftedPost.postCount > naturalPostCount) {
        const canAdoptCleanly =
          workingPrev.ledger.turns.length === 0 ||
          (workingPrev.lastPostMessages?.length || 0) >= shiftedPost.postCount;
        if (canAdoptCleanly) {
          detectedShiftedPostCount = shiftedPost.postCount;
        }
      }
    }
  }

  // Preserve an already-baked Epoch tailPlan whenever its trailing slot structure still validates
  // against `rawList`. For `native_post` plans, trust the natural `postMessages` boundary when it
  // already validates (so a transient card disappearing, e.g. 9 -> 8, never clips `activeUser`!),
  // and only fall back to locking `tailPlan.postCount` if `partitionMessages` transiently lost it.
  let lockedTailPlanPostCount = 0;
  if (
    tailOptEnabled &&
    workingPrev.tailPlan &&
    Number.isInteger(workingPrev.tailPlan.postCount) &&
    workingPrev.tailPlan.postCount > 0
  ) {
    if (workingPrev.tailPlan.source === 'shifted_post') {
      if (validateTailPlan(workingPrev.tailPlan, rawList, workingPrev.tailPlan.postCount)) {
        lockedTailPlanPostCount = workingPrev.tailPlan.postCount;
      }
    } else if (nativeTailPlanValidFallback) {
      lockedTailPlanPostCount = workingPrev.tailPlan.postCount;
    }
  }

  const effectivePostCount = Math.max(detectedShiftedPostCount, lockedTailPlanPostCount);
  const postCountOverride = effectivePostCount > 0 ? effectivePostCount : null;

  const workingChatMeta = withHistoricalRescuedAnchors(chatMeta, workingPrev.historicalRescuedAnchors);
  const prevRescuedChatMeta = withHistoricalRescuedAnchors(
    workingPrev.lastRescuedChatMeta,
    workingPrev.historicalRescuedAnchors,
    { historical: true }
  );

  // Detect history relationship (normal growth vs maxContext/split-range sliding trim vs genuine deletion)
  const rewrittenHistory = detectRewrittenHistory(
    workingPrev.lastRawMessages,
    rawList,
    chatMessageIds,
    { liveChatMessageIds, chatMeta: workingChatMeta, prevChatMeta: prevRescuedChatMeta, postCountOverride }
  );

  // In split-range templates (pinned early chat turns + non-chat summaries + sliding recent window),
  // explicitly preserve retained early chat turns (and any deltas already baked into them) inside
  // `workingFrozenPreChat` by matching against `workingPrev.frozenSentPrefix` (H3-R7).
  const prevInsertedTailCount = countPreChatInsertedTailSlots(workingPrev.frozenTailSlots);
  const splitPreRes = resolveSplitRangeFrozenPreChat({
    prevState: workingPrev,
    historyInfo: rewrittenHistory,
    basePreChat: workingFrozenPreChat,
    chatMessageIds,
    postCountOverride,
    prevChatMeta: prevRescuedChatMeta,
  });
  workingFrozenPreChat = splitPreRes.frozenPreChat;
  const splitBakedDeltaTexts = splitPreRes.bakedDeltaTexts;

  let workingFrozenSentPrefix = cloneMessages(workingPrev.frozenSentPrefix);
  let workingDeferredTail = cloneMessages(workingPrev.lastDeferredTailMessages || []);
  // On the baseline -> Turn 1 transition when a shifted post-chat suffix is first detected,
  // trim those trailing suffix messages off the baseline `[frozenSentPrefix, deferredTail]`
  // so they stay cleanly in `postMessages` and never sit frozen in the middle of subsequent turns!
  const prevPostLen = workingPrev.lastPostMessages?.length || 0;
  const combinedBaselineLen = workingFrozenSentPrefix.length + workingDeferredTail.length;
  if (
    detectedShiftedPostCount > 0 &&
    workingPrev.ledger.turns.length === 0 &&
    prevPostLen < detectedShiftedPostCount &&
    combinedBaselineLen + prevPostLen === workingPrev.lastRawMessages.length &&
    combinedBaselineLen > detectedShiftedPostCount - prevPostLen
  ) {
    let remainingTrim = detectedShiftedPostCount - prevPostLen;
    if (workingDeferredTail.length > 0) {
      const trimDeferred = Math.min(workingDeferredTail.length, remainingTrim);
      workingDeferredTail = workingDeferredTail.slice(0, workingDeferredTail.length - trimDeferred);
      remainingTrim -= trimDeferred;
    }
    if (remainingTrim > 0) {
      workingFrozenSentPrefix = workingFrozenSentPrefix.slice(
        0,
        Math.max(0, workingFrozenSentPrefix.length - remainingTrim)
      );
    }
    if (workingFrozenPreChat.length > workingFrozenSentPrefix.length) {
      workingFrozenPreChat = workingFrozenPreChat.slice(0, workingFrozenSentPrefix.length);
    }
  }

  const isSlidingWindow = Boolean(
    rewrittenHistory.frontTrimmedCount > 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      workingFrozenPreChat.length > 0
  );

  const currPreChatSplitIdx = isSlidingWindow ? splitPreRes.currSplitIdx : null;

  const prevZone = extractPrefixZone(
    workingPrev.lastRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(rewrittenHistory.firstTrimmedPrevIdx)
      ? rewrittenHistory.firstTrimmedPrevIdx
      : null,
    prevRescuedChatMeta,
    postCountOverride
  );
  const prevOrdinalChatZone = extractPrefixZone(
    workingPrev.lastRawMessages,
    chatMessageIds,
    Number.isInteger(workingPrev.lastChatWindowStartIdx)
      ? workingPrev.lastChatWindowStartIdx
      : null,
    prevRescuedChatMeta,
    workingPrev.detectedPostCount || postCountOverride || null
  );
  const currZone = extractPrefixZone(
    rawList,
    chatMessageIds,
    currPreChatSplitIdx,
    workingChatMeta,
    postCountOverride
  );
  const currSavedRescuedMeta = buildSavedRescuedChatMeta(
    rawList,
    currZone.part,
    chatMessageIds,
    workingChatMeta
  );
  const currHistoricalRescuedAnchors = buildUpdatedHistoricalRescuedAnchors(
    workingPrev.historicalRescuedAnchors,
    rawList,
    currZone.part,
    chatMessageIds,
    workingChatMeta
  );
  const nextBakedChatTurns = Array.isArray(splitPreRes?.bakedChatTurns)
    ? splitPreRes.bakedChatTurns
    : Array.isArray(workingPrev.bakedChatTurns)
      ? workingPrev.bakedChatTurns
      : [];
  const prevOrdinalChatPart = slicePartitionForChatRange(
    prevOrdinalChatZone.part,
    prevOrdinalChatZone.preChatMessages.length,
    prevOrdinalChatZone.prefixMessages.length
  );
  const currChatPart = slicePartitionForChatRange(
    currZone.part,
    currZone.preChatMessages.length,
    currZone.prefixMessages.length
  );
  const activeTurnIds = new Set(
    currZone.part.chatIndices.map(
      (idx) => currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(rawList[idx], idx)
    )
  );
  const nextChatWindowStartIdx = resolveNextChatWindowStartIdx(
    workingPrev,
    rawList,
    currZone,
    isSlidingWindow,
    nextBakedChatTurns
  );

  const jevTracker = createJevTracker();
  let jevCallsUsed = 0;

  // Disjointness & retained-range guard (H3-R9, H3-R12, H3-R15): if `workingFrozenPreChat` and the sliding
  // `currZone.chatMessages` overlap on already-baked retained turns OR previously baked turns were
  // evicted/shrunk out of `rawList`, cleanly rebase instead of duplicating or retaining obsolete history.
  const bakedRangeCheck = isSlidingWindow
    ? checkFrozenPreChatRangeValidity({
        prevState: workingPrev,
        frozenPreChat: workingFrozenPreChat,
        currRawMessages: rawList,
        currZone,
        chatMessageIds,
        splitPreRes,
        postCountOverride,
        chatMeta: workingChatMeta,
        prevChatMeta: prevRescuedChatMeta,
      })
    : { valid: true, reason: null };
  if (isSlidingWindow && !bakedRangeCheck.valid) {
    const rebaseReason = bakedRangeCheck.reason || 'split_range_overlap_rebase';
    const fresh = finalizeFreshBaseline(
      buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        rebaseReason,
        workingPrev,
        workingPrev.blueprint || null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        null,
        insertPosition
      )
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: rebaseReason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(jevTracker),
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        prevChatCount: rewrittenHistory.prevChatCount,
        currChatCount: rewrittenHistory.currChatCount,
        frontTrimmed: rewrittenHistory.frontTrimmedCount,
        midDeleted: rewrittenHistory.midDeletedCount,
        chatCleared: rewrittenHistory.chatCleared,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        nativePost: 0,
        lockedTailPost: 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed,
      },
    };
  }
  const hasPriorNonSystemChat = currZone.chatMessages.some((m) => m && m.role !== 'system');
  const nativePostCount =
    detectedShiftedPostCount === 0 &&
    prevZone.postMessages.length > 0 &&
    currZone.postMessages.length > 0
      ? Math.min(prevZone.postMessages.length, currZone.postMessages.length)
      : 0;
  const currTailCheckCount = Math.max(effectivePostCount, currZone.postMessages.length);
  const tailPlanPostCount = Math.max(effectivePostCount, nativePostCount);

  // Fast Path probe (needed both for Call #1 budget guard when maxJevCalls === 1 and Step 5)
  const fastPath = checkFastPath(
    workingPrev.lastRawMessages,
    rawList,
    chatMessageIds,
    rewrittenHistory,
    postCountOverride,
    workingChatMeta,
    prevRescuedChatMeta
  );

  // ============================================================================
  // Step 4.5 — Call #1: Epoch Tail Layout Planner (cached in scopeState.tailPlan)
  //            Runs on BOTH shifted post-suffixes AND native postMessages (even in sliding window!)
  // ============================================================================
  let activeTailPlan = null;
  let activeFrozenTailSlots = [];
  let tailPlanJustCreated = false;
  let workingTopSystemChars = Number(workingPrev.topSystemChars || 0);

  const prevHadFrozenTailSlots =
    Array.isArray(workingPrev.frozenTailSlots) && workingPrev.frozenTailSlots.length > 0;
  const prevTailPlanValid = Boolean(
    tailOptEnabled &&
      workingPrev.tailPlan &&
      currTailCheckCount > 0 &&
      validateTailPlan(workingPrev.tailPlan, rawList, currTailCheckCount)
  );

  // H2: When previously frozen tail slots (already baked into frozenPreChat/frozenSentPrefix)
  // are completely lost or invalidated by `validateTailPlan`, immediately auto_rebase WITHOUT
  // reusing stale `workingPrev.tailPlan` so ghost cards never persist or duplicate on return.
  if (tailOptEnabled && prevHadFrozenTailSlots && !prevTailPlanValid) {
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'frozen_tail_slots_lost',
      workingPrev,
      null,
      chatMeta,
      detectedShiftedPostCount,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      null,
      insertPosition
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      nowMs,
      isStaleFn,
    });
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker || jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state);
    jevCallsUsed = opt.jevCallsUsed;
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'frozen_tail_slots_lost',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        prevChatCount: rewrittenHistory.prevChatCount,
        currChatCount: rewrittenHistory.currChatCount,
        frontTrimmed: rewrittenHistory.frontTrimmedCount,
        midDeleted: rewrittenHistory.midDeletedCount,
        chatCleared: rewrittenHistory.chatCleared,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        nativePost: nativePostCount,
        lockedTailPost: 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed,
      },
    };
  }

  if (tailOptEnabled && (currTailCheckCount > 0 || tailPlanPostCount > 0)) {
    if (prevTailPlanValid) {
      // Reuse existing validated Epoch tail layout (0 Jev calls!)
      activeTailPlan = workingPrev.tailPlan;
      activeFrozenTailSlots = Array.isArray(workingPrev.frozenTailSlots)
        ? workingPrev.frozenTailSlots
        : [];
    } else if (
      tailPlanPostCount > 0 &&
      workingPrev.ledger.turns.length === 0 &&
      prevInsertedTailCount === 0 &&
      hasUsableProviderConfig(settings, apiKey) &&
      typeof evaluateTailLayoutFn === 'function' &&
      jevCallsUsed < maxJevCalls &&
      (maxJevCalls >= 2 || fastPath.isFastPath)
    ) {
      const prevPrefixEnd = Math.max(0, workingPrev.lastRawMessages.length - tailPlanPostCount);
      const currPrefixEnd = Math.max(0, rawList.length - tailPlanPostCount);
      const tentativeNewTail =
        currPrefixEnd > prevPrefixEnd ? rawList.slice(prevPrefixEnd, currPrefixEnd) : [];

      const analysis = analyzeShiftedTailSlots(
        workingPrev.lastRawMessages,
        rawList,
        tailPlanPostCount,
        tentativeNewTail,
        {
          chatMessageIds,
          activeTurnIndex: activeUser?.index ?? -1,
        }
      );

      if (analysis.candidateSlots.length > 0) {
        if (isAborted()) {
          return makeAbortedResult(jevTracker);
        }
        const layoutRes = await evaluateTailLayoutFn({
          candidateSlots: analysis.candidateSlots,
          contextInfo: {
            totalMessages: rawList.length,
            postCount: tailPlanPostCount,
            estimatedPostTokens: analysis.totalEstimatedTokens,
            activeTurnNegOffset: analysis.activeTurnNegOffset,
          },
          apiKey,
          settings,
        });
        jevCallsUsed += Number.isFinite(Number(layoutRes?.callCount))
          ? Number(layoutRes.callCount)
          : 1;
        recordJevStage(jevTracker, 'tail_layout', layoutRes, { fatal: false });
        if (isAborted()) {
          return makeAbortedResult(jevTracker);
        }

        if (layoutRes && layoutRes.ok) {
          const planned = buildTailPlanFromDecisions(
            analysis,
            layoutRes.decisions,
            tailPlanPostCount,
            nowMs,
            detectedShiftedPostCount > 0 ? 'shifted_post' : 'native_post'
          );
          const built = buildFrozenTailSlotsFromPlan(planned, rawList, {
            rawPostMessages: currZone.postMessages,
            hasPriorNonSystem: hasPriorNonSystemChat,
          });
          activeTailPlan = planned;
          activeFrozenTailSlots = built.frozenTailSlots;
          tailPlanJustCreated = true;

          if (activeFrozenTailSlots.length > 0) {
            const oldPreLen = workingFrozenPreChat.length;
            const inserted = insertFrozenTailSlotsIntoPreChat(
              workingFrozenPreChat,
              activeFrozenTailSlots,
              hoistToTop
            );
            workingFrozenPreChat = inserted.messages;
            workingTopSystemChars = inserted.topSystemChars;
            const postPreTail = workingFrozenSentPrefix.slice(oldPreLen);
            workingFrozenSentPrefix = [...cloneMessages(workingFrozenPreChat), ...postPreTail];
          }
        }
      }
    }
  }

  let newlyDynamicFrozenCount = 0;

  const partitionOutPost = (rawPost, { allowDynamicFreeze = false } = {}) => {
    const parted = partitionPostMessagesByTailPlan(rawPost, activeTailPlan, {
      hasPriorNonSystem: hasPriorNonSystemChat,
    });
    const postStartInRaw = rawList.length - (Array.isArray(rawPost) ? rawPost.length : 0);
    const activeIdxInPost =
      Number.isInteger(activeUser?.index) && activeUser.index >= postStartInRaw
        ? activeUser.index - postStartInRaw
        : -1;
    const canDynamicFreeze =
      allowDynamicFreeze &&
      tailOptEnabled &&
      Boolean(
        activeTailPlan ||
          (hasUsableProviderConfig(settings, apiKey) && typeof evaluateTailLayoutFn === 'function')
      );

    if (canDynamicFreeze) {
      const dyn = freezeHeavyKeptTailSlots(rawPost, parted, {
        activeTailPlan,
        activeFrozenTailSlots,
        hasPriorNonSystem: hasPriorNonSystemChat,
        chatMessageIds,
        activeTurnIndexInPost: activeIdxInPost,
        hoistToTop,
        nowMs,
      });
      if (dyn.changed) {
        activeTailPlan = dyn.nextTailPlan;
        activeFrozenTailSlots = dyn.nextFrozenTailSlots;
        newlyDynamicFrozenCount = dyn.newlyFrozenSlots.length;
        return {
          ...parted,
          keptPostMessages: dyn.keptPostMessages,
          keptOriginalIndices: dyn.keptOriginalIndices,
          keptEstimatedTokens: dyn.keptEstimatedTokens,
          sealedPostCount: dyn.sealedPostCount,
          dynamicAppendedMessages: dyn.appendedMessages,
          dynamicSealedCount: dyn.dynamicSealedCount,
          newlyDynamicNegOffsets: new Set(dyn.newlyFrozenSlots.map((s) => s.negOffset)),
        };
      }
    }

    const sealed = sealPostPreChatSystemRoles(parted.keptPostMessages, hoistToTop);
    return {
      ...parted,
      keptPostMessages: sealed.messages,
      sealedPostCount: sealed.demotedCount,
      dynamicAppendedMessages: [],
      dynamicSealedCount: 0,
      newlyDynamicNegOffsets: null,
    };
  };

  const effectivePrevForReset =
    workingFrozenPreChat.length !== (workingPrev.frozenPreChat?.length || 0)
      ? { ...workingPrev, frozenPreChat: workingFrozenPreChat }
      : workingPrev;

  const buildDiag = (
    diffSum = null,
    extraPostPart = null,
    pinnedCount = 0,
    sealedTailCount = 0,
    poolState = null,
    poolRes = null
  ) => {
    const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
      countTailSlotKinds(activeFrozenTailSlots);
    const totalSealedSystem =
      (extraPostPart?.sealedPostCount || 0) +
      (extraPostPart?.dynamicSealedCount || 0) +
      Number(sealedTailCount || 0);
    return {
      totalMsgs: origRawList.length,
      preChatCount: workingFrozenPreChat.length,
      prevChatCount: rewrittenHistory.prevChatCount,
      currChatCount: rewrittenHistory.currChatCount,
      frontTrimmed: rewrittenHistory.frontTrimmedCount,
      midDeleted: rewrittenHistory.midDeletedCount,
      chatCleared: rewrittenHistory.chatCleared,
      storeChatIds: storeChatIdsCount,
      activeIdKind: describeIdKind(activeUser?.id),
      activeRole: activeUser?.role || null,
      shiftedPost: detectedShiftedPostCount,
      nativePost: nativePostCount,
      lockedTailPost: lockedTailPlanPostCount,
      ...(rewrittenHistory.growingMarkerShift ? { growingMarkerShift: true } : {}),
      promotedSystem: Number(workingPrev.promotedSystemCount || 0),
      hoistedSystem: Number(workingPrev.hoistedSystemCount || 0),
      ...(totalSealedSystem > 0 ? { sealedTailSystem: totalSealedSystem } : {}),
      topSystemChars: workingTopSystemChars,
      hoistedTailSlots,
      frozenMemorySlots,
      ...(dynamicFrozenSlots > 0 ? { dynamicFrozenSlots } : {}),
      ...(newlyDynamicFrozenCount > 0 ? { newlyDynamicFrozen: newlyDynamicFrozenCount } : {}),
      pinnedSlidingTurns: pinnedCount,
      ...(extraPostPart ? { keptTailTokens: extraPostPart.keptEstimatedTokens } : {}),
      ...buildLorebookDiag(poolState || workingPrev.lorebookPool, poolRes),
      jevCallsUsed,
      ...(jevTracker.stages.length > 0
        ? { jevStages: jevTracker.stages.map((s) => s.stage) }
        : {}),
      ...(diffSum
        ? {
            hunkCount: diffSum.hunks.length,
            changeRatio: Number((diffSum.changeRatio || 0).toFixed(4)),
            ...(diffSum.shiftedTailInPrefix > 0
              ? { shiftedTailInPrefix: diffSum.shiftedTailInPrefix }
              : {}),
            ...(Array.isArray(diffSum.tailSlotStats) && diffSum.tailSlotStats.length > 0
              ? { tailSlotDiff: diffSum.tailSlotStats }
              : {}),
          }
        : {}),
    };
  };

  const evaluateActiveLorebookPool = () =>
    dynamicLorebookEnabled
      ? evaluateLorebookPoolTransition(
          workingPrev.lorebookPool,
          lorebookExtract.extractedEntries,
          settings,
          { epochId: workingPrev.epochId }
        )
      : {
          nextPool: workingPrev.lorebookPool || createEmptyLorebookPool(workingPrev.epochId),
          activeRenderItems: [],
          newlyPooledItems: [],
          newlyPooledMsg: null,
          activeLorebookMsg: null,
          poolLimitExceeded: false,
          pooledRefCount: 0,
          promotedCount: 0,
        };

  const runLorebookPoolLimitRebase = async ({
    blueprintOverride = null,
    diffSum = null,
    extraPostPart = null,
    pinnedCount = 0,
  } = {}) => {
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'lorebook_pool_limit',
      workingPrev,
      blueprintOverride,
      chatMeta,
      detectedShiftedPostCount,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      activeTailPlan,
      insertPosition
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      nowMs,
      isStaleFn,
    });
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker || jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state);
    jevCallsUsed = opt.jevCallsUsed;
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'lorebook_pool_limit',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
      diag: {
        ...buildDiag(diffSum, extraPostPart, pinnedCount, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        jevCallsUsed,
      },
    };
  };

  // 5. Fast Path check (byte-exact match of previous raw prefix & frozen tail slots -> 0 extra Jev calls!)
  const frozenTailChanged =
    !tailPlanJustCreated &&
    activeFrozenTailSlots.length > 0 &&
    hasFrozenTailSlotChanges(workingPrev.lastRawMessages, rawList, activeFrozenTailSlots, {
      tailPlan: activeTailPlan,
      prevPostMessages: prevZone.postMessages,
      currPostMessages: currZone.postMessages,
    });

  if (fastPath.isFastPath && !frozenTailChanged) {
    const preReset = evaluatePreJevEpochReset({
      prevScopeState: effectivePrevForReset,
      currRawMessages: rawList,
      diffSummary: null,
      rewrittenHistory,
      chatMessageIds,
      chatMeta: workingChatMeta,
      settings,
      postCountOverride,
      nowMs,
    });
    if (preReset.shouldReset) {
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        preReset.reason,
        workingPrev,
        null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        activeTailPlan,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        jevTracker,
        jevCallsUsed,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker || jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      jevCallsUsed = opt.jevCallsUsed;
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: preReset.reason,
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
        diag: {
          ...buildDiag(null, null, 0, 0, fresh.lorebookPool),
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots: freshTailKinds.hoistedTailSlots,
          frozenMemorySlots: freshTailKinds.frozenMemorySlots,
          jevCallsUsed,
        },
      };
    }

    const poolRes = evaluateActiveLorebookPool();
    if (poolRes.poolLimitExceeded) {
      return runLorebookPoolLimitRebase();
    }

    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    {
      const prevIds = Array.isArray(nextLedger.prefixMessageIds)
        ? nextLedger.prefixMessageIds
        : [];
      const targetLen = currZone.prefixMessages.length;
      let seq = Number.isInteger(nextLedger.nextMessageSeq)
        ? nextLedger.nextMessageSeq
        : prevIds.length;
      const keepLen = fastPath.slidingWindow
        ? Math.min(prevIds.length, currZone.preChatMessages.length)
        : Math.min(prevIds.length, targetLen);
      const nextIds = prevIds.slice(0, keepLen);
      while (nextIds.length < targetLen) nextIds.push(`m${seq++}`);
      nextLedger.prefixMessageIds = nextIds;
      nextLedger.nextMessageSeq = seq;
    }
    if (
      ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
        rewrittenHistory.growingMarkerShift) &&
      currZone.part.firstChatId
    ) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    const postPart = partitionOutPost(fastPath.postMessages, { allowDynamicFreeze: true });
    let nextFrozenPrefix;
    let nextDeferredTail = [];
    let nextActiveLorebookMsg = null;
    let verify;
    let pinnedCount = 0;
    let fastSealedTailCount = 0;

    if (fastPath.slidingWindow) {
      const assembled = assembleSlidingWindowPrefix({
        basePreChat: workingFrozenPreChat,
        prevChatMessages: prevOrdinalChatZone.chatMessages,
        prevChatStartOffset: prevOrdinalChatZone.preChatMessages.length,
        prevChatPart: prevOrdinalChatPart,
        currChatMessages: currZone.chatMessages,
        chatStartOffset: currZone.preChatMessages.length,
        currChatPart,
        chatMessageIds,
        chatMeta: workingChatMeta,
        prevChatMeta: prevRescuedChatMeta,
        bakedDeltaTexts: splitBakedDeltaTexts,
        ledger: nextLedger,
        currentActiveUserId: null,
        currentDeltaText: '',
        insertPosition,
        frozenTailSlots: activeFrozenTailSlots,
        pinnedPoolMessages: collectPinnedLorebookPoolMessages(
          poolRes.nextPool,
          workingFrozenPreChat
        ),
        hoistToTop,
        excludeDynamicNegOffsets: postPart.newlyDynamicNegOffsets,
        extraDynamicAppended: postPart.dynamicAppendedMessages,
        cloneLedger: false,
      });
      pinnedCount = assembled.pinnedTurns.length;
      nextLedger.firstChatId = currZone.part.firstChatId;
      fastSealedTailCount = assembled.sealedCount;
      const splitSliding = splitSlidingPrefixForActiveLorebook({
        slidingMessages: assembled.messages,
        basePreChatLen: workingFrozenPreChat.length,
        extraDynamicCount: postPart.dynamicAppendedMessages.length,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
      });
      nextFrozenPrefix = splitSliding.nextFrozenPrefix;
      nextDeferredTail = splitSliding.deferredTailMessages;
      nextActiveLorebookMsg = splitSliding.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
    } else {
      const tiered = assembleTieredNonSlidingTurn({
        workingFrozenSentPrefix,
        workingDeferredTail,
        baseNewTailMessages: fastPath.newTailMessages,
        deltaText: '',
        newlyPooledMsg: poolRes.newlyPooledMsg,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        dynamicAppendedMessages: postPart.dynamicAppendedMessages,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
        hoistToTop,
      });
      fastSealedTailCount = tiered.sealedCount;
      nextFrozenPrefix = tiered.nextFrozenPrefix;
      nextDeferredTail = tiered.deferredTailMessages;
      nextActiveLorebookMsg = tiered.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
    }

    // On a reroll, workingPrev already restored beforeLastTurn (pre-turn count), so adding +1
    // preserves exactly one contribution from this turn instead of decrementing the count (M1-R2).
    if (nextLedger.turns.length > 0) {
      nextLedger.frozenTurnCount += 1;
    }

    const nextTurnHistory = appendTurnHistory(
      workingPrev.turnHistory,
      createTurnHistoryEntry({
        currRawMessages: rawList,
        chatMessageIds,
        diffSummary: null,
        slidingWindow: Boolean(fastPath.slidingWindow),
        preChatSplitIdx: currPreChatSplitIdx,
        chatMeta,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );

    const outMessages = buildTieredOutgoingMessages({
      frozenSentPrefix: nextFrozenPrefix,
      activeLorebookMsg: nextActiveLorebookMsg,
      deferredTailMessages: nextDeferredTail,
      keptPostMessages: postPart.keptPostMessages,
    });
    const finalizedJev = finalizeJevTracker(jevTracker);
    const tailOptimizedNow = tailPlanJustCreated && activeFrozenTailSlots.length > 0;
    const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
      countTailSlotKinds(activeFrozenTailSlots);

    return {
      outcome: tailOptimizedNow ? 'relocated' : 'fast_path',
      reason: tailOptimizedNow
        ? 'tail_layout_optimized'
        : newlyDynamicFrozenCount > 0
          ? 'dynamic_tail_frozen'
          : reroll.isReroll
            ? 'reroll_fast_path'
            : fastPath.slidingWindow
              ? 'sliding_window_prechat_match'
              : 'exact_prefix_match',
      messages: outMessages,
      nextScopeState: {
        ...workingPrev,
        frozenPreChat: workingFrozenPreChat,
        frozenSentPrefix: nextFrozenPrefix,
        tailOptimizationEnabled: tailOptEnabled,
        dynamicLorebookIsolation: dynamicLorebookEnabled,
        lorebookPoolEnabled,
        insertPosition,
        tailPlan: activeTailPlan,
        frozenTailSlots: activeFrozenTailSlots,
        topSystemChars: workingTopSystemChars,
        detectedPostCount: detectedShiftedPostCount,
        lastRawMessages: cloneMessages(rawList),
        lastRawHash: currRawHash,
        lastPostMessages: postPart.keptPostMessages,
        lastActiveLorebookMsg: nextActiveLorebookMsg,
        lastDeferredTailMessages: nextDeferredTail,
        lorebookPool: poolRes.nextPool,
        lastActiveUserId: activeUser.id,
        lastActiveUserHash: activeUser.messageHash,
        lastStoreMessageCount: currStoreCount,
        lastChatWindowStartIdx: nextChatWindowStartIdx,
        bakedChatTurns: nextBakedChatTurns,
        lastRescuedChatMeta: currSavedRescuedMeta,
        historicalRescuedAnchors: currHistoricalRescuedAnchors,
        lastRequestAtMs: nowMs,
        beforeLastTurn: snapshotBeforeThisTurn,
        turnHistory: nextTurnHistory,
        blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
        ledger: nextLedger,
      },
      prefixPreserved: verify.preserved,
      jevResult: finalizedJev,
      diag: buildDiag(null, postPart, pinnedCount, fastSealedTailCount, poolRes.nextPool, poolRes),
      ...(tailOptimizedNow
        ? {
            summary: {
              turnLabel: null,
              slidingWindow: Boolean(fastPath.slidingWindow),
              relocatedCount: 0,
              refCount: 0,
              ignoredCount: 0,
              carriedCount: 0,
              deltaTokens: 0,
              windowTurns: nextTurnHistory.length,
              blueprintReusedCount: 0,
              jevEvaluatedCount: 0,
              blueprintSlotCount: Object.keys(workingPrev.blueprint?.slots || {}).length,
              hoistedTailSlots,
              frozenMemorySlots,
              ...(dynamicFrozenSlots > 0 ? { dynamicFrozenSlots } : {}),
              ...(newlyDynamicFrozenCount > 0 ? { newlyDynamicFrozen: newlyDynamicFrozenCount } : {}),
              keptTailTokens: postPart.keptEstimatedTokens,
              refinedTightenedCount: 0,
              refinedDroppedCount: 0,
              jevCallsUsed,
            },
          }
        : {}),
    };
  }

  // 6. Hierarchical prefix diff + frozen rolling tail-slot diff
  const diffSummary = extractPrefixDiff(workingPrev.lastRawMessages, rawList, {
    chatMessageIds,
    chatMeta: workingChatMeta,
    prevChatMeta: prevRescuedChatMeta,
    lorebookHints,
    frontTrimmedIds: isSlidingWindow ? rewrittenHistory.frontTrimmedIds : new Set(),
    prevPreChatSplitIdx: isSlidingWindow ? rewrittenHistory.firstTrimmedPrevIdx : null,
    currPreChatSplitIdx,
    postCountOverride,
    prevPrefixMessageIds: workingPrev.ledger?.prefixMessageIds || null,
    nextMessageSeq: workingPrev.ledger?.nextMessageSeq ?? null,
  });

  if (!tailPlanJustCreated && activeFrozenTailSlots.length > 0) {
    let frozenSlotPrevChars = 0;
    for (const s of activeFrozenTailSlots) {
      frozenSlotPrevChars += String(s?.baseMessage?.content || '').length;
    }
    const combinedPrevChars = Math.max(1, diffSummary.totalPrevChars + frozenSlotPrevChars);
    const tailSlotDiff = extractFrozenTailSlotDiffs(
      workingPrev.lastRawMessages,
      rawList,
      activeFrozenTailSlots,
      {
        lorebookHints,
        totalPrevChars: combinedPrevChars,
        tailPlan: activeTailPlan,
        prevPostMessages: prevZone.postMessages,
        currPostMessages: currZone.postMessages,
      }
    );
    if (tailSlotDiff.multimodalChanged) {
      diffSummary.multimodalChanged = true;
    }
    if (tailSlotDiff.hunks.length > 0) {
      diffSummary.hunks.push(...tailSlotDiff.hunks);
      diffSummary.changedChars += tailSlotDiff.changedChars;
      diffSummary.totalPrevChars = combinedPrevChars;
      diffSummary.changeRatio = diffSummary.changedChars / combinedPrevChars;
    }
    if (Array.isArray(tailSlotDiff.baselineRefs) && tailSlotDiff.baselineRefs.length > 0) {
      diffSummary.baselineRefs = tailSlotDiff.baselineRefs;
    }
    if (Array.isArray(tailSlotDiff.slotStats) && tailSlotDiff.slotStats.length > 0) {
      diffSummary.tailSlotStats = tailSlotDiff.slotStats;
    }
  }

  // 7. Pre-Jev automatic Epoch Reset check (saves Call #2 when reset is already required!)
  const preReset = evaluatePreJevEpochReset({
    prevScopeState: effectivePrevForReset,
    currRawMessages: rawList,
    diffSummary,
    rewrittenHistory,
    chatMessageIds,
    chatMeta: workingChatMeta,
    settings,
    postCountOverride,
    nowMs,
  });

  if (preReset.shouldReset) {
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      preReset.reason,
      workingPrev,
      null,
      chatMeta,
      detectedShiftedPostCount,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      activeTailPlan,
      insertPosition
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      nowMs,
      isStaleFn,
    });
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker || jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state);
    jevCallsUsed = opt.jevCallsUsed;
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: preReset.reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
      diffSummary: {
        hunkCount: diffSummary.hunks.length,
        changeRatio: diffSummary.changeRatio,
      },
      diag: {
        ...buildDiag(diffSummary, null, 0, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        jevCallsUsed,
      },
    };
  }

  // If diff yielded zero hunks and zero baseline re-activation refs (e.g., only RAG re-ranking
  // or trailing post-chat instruction changed while semantic prefix stayed identical)
  if (diffSummary.hunks.length === 0 && !(diffSummary.baselineRefs?.length > 0)) {
    const poolRes = evaluateActiveLorebookPool();
    if (poolRes.poolLimitExceeded) {
      return runLorebookPoolLimitRebase({ diffSum: diffSummary });
    }

    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    if (Array.isArray(diffSummary.nextPrefixMessageIds)) {
      nextLedger.prefixMessageIds = diffSummary.nextPrefixMessageIds;
    }
    if (Number.isInteger(diffSummary.nextMessageSeq)) {
      nextLedger.nextMessageSeq = diffSummary.nextMessageSeq;
    }
    if (
      ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
        rewrittenHistory.growingMarkerShift) &&
      currZone.part.firstChatId
    ) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    const postPart = partitionOutPost(diffSummary.postMessages, { allowDynamicFreeze: true });
    let nextFrozenPrefix;
    let nextDeferredTail = [];
    let nextActiveLorebookMsg = null;
    let verify;
    let pinnedCount = 0;
    let zeroHunkSealedTailCount = 0;
    if (isSlidingWindow) {
      const assembled = assembleSlidingWindowPrefix({
        basePreChat: workingFrozenPreChat,
        prevChatMessages: prevOrdinalChatZone.chatMessages,
        prevChatStartOffset: prevOrdinalChatZone.preChatMessages.length,
        prevChatPart: prevOrdinalChatPart,
        currChatMessages: currZone.chatMessages,
        chatStartOffset: currZone.preChatMessages.length,
        currChatPart,
        chatMessageIds,
        chatMeta: workingChatMeta,
        prevChatMeta: prevRescuedChatMeta,
        bakedDeltaTexts: splitBakedDeltaTexts,
        ledger: nextLedger,
        currentActiveUserId: null,
        currentDeltaText: '',
        insertPosition,
        frozenTailSlots: activeFrozenTailSlots,
        pinnedPoolMessages: collectPinnedLorebookPoolMessages(
          poolRes.nextPool,
          workingFrozenPreChat
        ),
        hoistToTop,
        excludeDynamicNegOffsets: postPart.newlyDynamicNegOffsets,
        extraDynamicAppended: postPart.dynamicAppendedMessages,
        cloneLedger: false,
      });
      pinnedCount = assembled.pinnedTurns.length;
      nextLedger.firstChatId = currZone.part.firstChatId;
      zeroHunkSealedTailCount = assembled.sealedCount;
      const splitSliding = splitSlidingPrefixForActiveLorebook({
        slidingMessages: assembled.messages,
        basePreChatLen: workingFrozenPreChat.length,
        extraDynamicCount: postPart.dynamicAppendedMessages.length,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
      });
      nextFrozenPrefix = splitSliding.nextFrozenPrefix;
      nextDeferredTail = splitSliding.deferredTailMessages;
      nextActiveLorebookMsg = splitSliding.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
    } else {
      const tiered = assembleTieredNonSlidingTurn({
        workingFrozenSentPrefix,
        workingDeferredTail,
        baseNewTailMessages: diffSummary.newTailMessages,
        deltaText: '',
        newlyPooledMsg: poolRes.newlyPooledMsg,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        dynamicAppendedMessages: postPart.dynamicAppendedMessages,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
        hoistToTop,
      });
      zeroHunkSealedTailCount = tiered.sealedCount;
      nextFrozenPrefix = tiered.nextFrozenPrefix;
      nextDeferredTail = tiered.deferredTailMessages;
      nextActiveLorebookMsg = tiered.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
    }
    if (nextLedger.turns.length > 0) {
      nextLedger.frozenTurnCount += 1;
    }
    const nextTurnHistory = appendTurnHistory(
      workingPrev.turnHistory,
      createTurnHistoryEntry({
        currRawMessages: rawList,
        chatMessageIds,
        diffSummary: null,
        slidingWindow: isSlidingWindow,
        preChatSplitIdx: currPreChatSplitIdx,
        chatMeta,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );
    const outMessages = buildTieredOutgoingMessages({
      frozenSentPrefix: nextFrozenPrefix,
      activeLorebookMsg: nextActiveLorebookMsg,
      deferredTailMessages: nextDeferredTail,
      keptPostMessages: postPart.keptPostMessages,
    });
    const tailOptimizedNow = tailPlanJustCreated && activeFrozenTailSlots.length > 0;
    return {
      outcome: tailOptimizedNow ? 'relocated' : 'fast_path',
      reason: tailOptimizedNow
        ? 'tail_layout_optimized'
        : newlyDynamicFrozenCount > 0
          ? 'dynamic_tail_frozen'
          : 'post_chat_only_change',
      messages: outMessages,
      nextScopeState: {
        ...workingPrev,
        frozenPreChat: workingFrozenPreChat,
        frozenSentPrefix: nextFrozenPrefix,
        tailOptimizationEnabled: tailOptEnabled,
        dynamicLorebookIsolation: dynamicLorebookEnabled,
        lorebookPoolEnabled,
        insertPosition,
        tailPlan: activeTailPlan,
        frozenTailSlots: activeFrozenTailSlots,
        topSystemChars: workingTopSystemChars,
        detectedPostCount: detectedShiftedPostCount,
        lastRawMessages: cloneMessages(rawList),
        lastRawHash: currRawHash,
        lastPostMessages: postPart.keptPostMessages,
        lastActiveLorebookMsg: nextActiveLorebookMsg,
        lastDeferredTailMessages: nextDeferredTail,
        lorebookPool: poolRes.nextPool,
        lastActiveUserId: activeUser.id,
        lastActiveUserHash: activeUser.messageHash,
        lastStoreMessageCount: currStoreCount,
        lastChatWindowStartIdx: nextChatWindowStartIdx,
        bakedChatTurns: nextBakedChatTurns,
        lastRescuedChatMeta: currSavedRescuedMeta,
        historicalRescuedAnchors: currHistoricalRescuedAnchors,
        lastRequestAtMs: nowMs,
        beforeLastTurn: snapshotBeforeThisTurn,
        turnHistory: nextTurnHistory,
        blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
        ledger: nextLedger,
      },
      prefixPreserved: verify.preserved,
      jevResult: finalizeJevTracker(jevTracker),
      diag: buildDiag(diffSummary, postPart, pinnedCount, zeroHunkSealedTailCount, poolRes.nextPool, poolRes),
    };
  }

  // 8. Build 3-turn volatility profile & match against confirmed caching blueprint before Call #2
  // M7-R1: Never apply learned blueprint reuse or emit relocated deltas when provider config is missing.
  if (!providerReady) {
    const fresh = finalizeFreshBaseline(
      buildBaselineState(
        scopeKey,
        origRawList,
        chatMessageIds,
        nowMs,
        workingPrev.blueprint || null,
        workingPrev.turnHistory || [],
        chatMeta,
        0,
        'off',
        false,
        false,
        null,
        insertPosition
      ),
      { enabled: false }
    );
    return {
      outcome: 'fail_open',
      reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
      messages: cloneMessages(origRawList),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(jevTracker),
      diag: buildDiag(diffSummary),
    };
  }

  const threeTurnProfile = buildThreeTurnProfile({
    prevTurnHistory: workingPrev.turnHistory,
    currRawMessages: rawList,
    chatMessageIds,
    diffSummary,
    slidingWindow: isSlidingWindow,
    preChatSplitIdx: currPreChatSplitIdx,
    chatMeta,
    postCountOverride,
    nowMs,
  });

  const { reusedDecisionsByIndex, hunksNeedingJev } = matchHunksAgainstBlueprint(
    diffSummary.hunks,
    workingPrev.blueprint,
    settings
  );

  const decisions = new Array(diffSummary.hunks.length);
  for (const [origIdx, dec] of reusedDecisionsByIndex.entries()) {
    decisions[origIdx] = dec;
  }

  if (hunksNeedingJev.length > 0) {
    // Call #2: System One decision model for unconfirmed/new/anomalous hunks — Fail-Open on error
    if (!hasUsableProviderConfig(settings, apiKey) || typeof evaluateJevFn !== 'function') {
      const fresh = finalizeFreshBaseline(
        buildBaselineState(
          scopeKey,
          origRawList,
          chatMessageIds,
          nowMs,
          workingPrev.blueprint || null,
          workingPrev.turnHistory || [],
          chatMeta,
          detectedShiftedPostCount,
          'off',
          false,
          false,
          null,
          insertPosition
        ),
        { enabled: false }
      );
      return {
        outcome: 'fail_open',
        reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
        messages: cloneMessages(origRawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(jevTracker),
        diag: buildDiag(diffSummary),
      };
    }

    const remainingCallsBeforeCall2 = Math.max(1, maxJevCalls - jevCallsUsed);
    const maxHunksPerWidenedBatch = resolveApiProvider(settings) === 'custom' ? 12 : 16;
    const shouldReserveForCall3 =
      settings?.adaptiveTailRefinement !== false &&
      typeof evaluateTailRefinementFn === 'function' &&
      remainingCallsBeforeCall2 >= 2 &&
      hunksNeedingJev.length <= (remainingCallsBeforeCall2 - 1) * maxHunksPerWidenedBatch;
    const remainingBatchesForCall2 = shouldReserveForCall3
      ? remainingCallsBeforeCall2 - 1
      : remainingCallsBeforeCall2;
    if (isAborted()) {
      return makeAbortedResult(jevTracker);
    }
    let diffJevRes = await evaluateJevFn({
      hunks: hunksNeedingJev.map((x) => x.hunk),
      apiKey,
      settings,
      threeTurnProfile,
      maxBatches: remainingBatchesForCall2,
    });
    if (isAborted()) {
      if (diffJevRes && Number(diffJevRes.callCount || 0) > 0) {
        recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: false });
      }
      return makeAbortedResult(jevTracker);
    }
    // M2-R2: If Call #3 reservation left too few batches for actual UTF-8 byte packing,
    // release the optional refinement reservation (0 HTTP calls spent) and retry with full budget.
    if (
      diffJevRes &&
      !diffJevRes.ok &&
      diffJevRes.reason === 'batch_capacity_exceeded' &&
      remainingBatchesForCall2 < remainingCallsBeforeCall2
    ) {
      if (isAborted()) {
        return makeAbortedResult(jevTracker);
      }
      diffJevRes = await evaluateJevFn({
        hunks: hunksNeedingJev.map((x) => x.hunk),
        apiKey,
        settings,
        threeTurnProfile,
        maxBatches: remainingCallsBeforeCall2,
      });
      if (isAborted()) {
        if (diffJevRes && Number(diffJevRes.callCount || 0) > 0) {
          recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: false });
        }
        return makeAbortedResult(jevTracker);
      }
    }
    if (diffJevRes && !diffJevRes.ok && diffJevRes.reason === 'batch_capacity_exceeded') {
      // Hunks exceeded the strict per-turn batch / UTF-8 byte budget: cleanly rebase instead of
      // silently dropping overflow hunks or burning wasted API calls (M2).
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        'jev_batch_capacity_exceeded',
        workingPrev,
        null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        jevTracker,
        jevCallsUsed,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker || jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      jevCallsUsed = opt.jevCallsUsed;
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: 'jev_batch_capacity_exceeded',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
        diag: {
          ...buildDiag(diffSummary, null, 0, 0, fresh.lorebookPool),
          overflowCount: Number(diffJevRes.overflowCount || 0),
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots: freshTailKinds.hoistedTailSlots,
          frozenMemorySlots: freshTailKinds.frozenMemorySlots,
          jevCallsUsed,
        },
      };
    }
    jevCallsUsed += Number.isFinite(Number(diffJevRes?.callCount))
      ? Number(diffJevRes.callCount)
      : 1;
    recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: true });

    if (!diffJevRes || !diffJevRes.ok) {
      const fresh = finalizeFreshBaseline(
        buildBaselineState(
          scopeKey,
          origRawList,
          chatMessageIds,
          nowMs,
          workingPrev.blueprint || null,
          workingPrev.turnHistory || [],
          chatMeta,
          detectedShiftedPostCount,
          'off',
          false,
          false,
          null,
          insertPosition
        ),
        {
          enabled: false,
          recordDynamicSetting: dynamicLorebookEnabled,
          recordPoolSetting: lorebookPoolEnabled,
          isolatedBaseline: false,
        }
      );
      return {
        outcome: 'fail_open',
        reason: diffJevRes?.reason || 'jev_error',
        error: diffJevRes?.error || 'Jev 호출 실패',
        messages: cloneMessages(origRawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(jevTracker),
        diag: buildDiag(diffSummary),
      };
    }

    for (let j = 0; j < hunksNeedingJev.length; j++) {
      decisions[hunksNeedingJev[j].origIndex] =
        diffJevRes.decisions?.[j] || makeOverflowFallbackDecision(hunksNeedingJev[j].hunk);
    }
  }

  // 9. Post-Jev Epoch Reset evaluation
  const postReset = evaluatePostJevEpochReset(diffSummary.hunks, decisions, settings);
  if (postReset.shouldReset) {
    const fresh = finalizeFreshBaseline(
      buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        postReset.reason,
        workingPrev,
        null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        activeTailPlan,
        insertPosition
      )
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: postReset.reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(jevTracker),
      diag: {
        ...buildDiag(diffSummary, null, 0, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
      },
    };
  }

  // 10. Select candidate blocks, deduplicate overlapping spans, update Blueprint & Append Ledger
  const nextBlueprint = updateBlueprint({
    prevBlueprint: workingPrev.blueprint,
    epochId: workingPrev.epochId,
    hunks: diffSummary.hunks,
    decisions,
    windowTurns: threeTurnProfile.windowTurns,
    currentTurnSeq: threeTurnProfile.currHistoryEntry?.turnSeq ?? null,
    resolvedModel: jevTracker.resolvedModel || workingPrev.blueprint?.resolvedModel || '',
    nowMs,
  });

  const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
  if (Array.isArray(diffSummary.nextPrefixMessageIds)) {
    nextLedger.prefixMessageIds = diffSummary.nextPrefixMessageIds;
  }
  if (Number.isInteger(diffSummary.nextMessageSeq)) {
    nextLedger.nextMessageSeq = diffSummary.nextMessageSeq;
  }
  if (
    ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
      rewrittenHistory.growingMarkerShift) &&
    currZone.part.firstChatId
  ) {
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  let slidingPinnedTurns = [];
  let slidingAnchoredTurns = [];
  if (isSlidingWindow) {
    const slidingIds = buildSlidingActiveTurnIds(
      currZone.chatMessages,
      currZone.preChatMessages.length,
      chatMessageIds,
      chatMeta,
      currChatPart
    );
    const { occMapById } = alignSlidingChatCorrespondence(
      prevOrdinalChatZone.chatMessages,
      prevOrdinalChatZone.preChatMessages.length,
      currZone.chatMessages,
      currZone.preChatMessages.length,
      chatMessageIds,
      chatMeta,
      {
        prevChatMeta: prevRescuedChatMeta,
        prevCanonicalPart: prevOrdinalChatPart,
        currCanonicalPart: currChatPart,
      }
    );
    const currentActiveOrdinal = computeAnchorSameIdOrdinal(
      currZone.chatMessages,
      currZone.preChatMessages.length,
      activeUser.id,
      chatMessageIds,
      chatMeta,
      currChatPart
    );
    const parted = partitionSlidingLedgerTurns(nextLedger, slidingIds, activeUser.id, {
      occMapById,
      currentActiveOrdinal,
      bakedDeltaTexts: splitBakedDeltaTexts,
    });
    slidingPinnedTurns = parted.pinnedTurns;
    slidingAnchoredTurns = parted.anchoredTurns;
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  const carriedEvictedItems = [];

  const priorLatestByKey = new Map();
  const keysCoveringField = new Map(); // coveredFieldKey -> Set<itemKey>
  const childrenByContainer = new Map(); // ancestorContainerKey -> Set<itemKey>
  const incompleteParentsByContainer = new Map(); // containerKey -> Map<itemKey, { ownerLabel, subParaScope }>
  const itemsByContainer = new Map(); // scopeContainer -> Map<itemKey, { ownerLabel, coveredFieldKeys }>
  const itemsByContainerOwner = new Map(); // `${scopeContainer}\0${owner}` -> Map<itemKey, { subParaScope, coveredFieldKeys }>
  const itemsByOwnerParaOrd = new Map(); // `${scopeContainer}\0${owner}\0${ord}` -> Map<itemKey, subParaScope>
  const occKeysByFieldBase = new Map(); // baseFieldKey (without :occN) -> Set<occItemKey>
  const wholeMessageKeysByScope = new Map(); // wholeMessageKey -> Set<itemKey>
  const ownerMatchesKey = (ownerLabel, targetKey) => {
    if (!ownerLabel) return true;
    const ownerTag = `:owner:${encodeFieldToken(ownerLabel)}`;
    if (!targetKey.includes(':owner:')) return true;
    return targetKey.endsWith(ownerTag) || targetKey.includes(`${ownerTag}:`);
  };
  const subScopeCompatible = (aOwner, aSub, bOwner, bSub, bKey) => {
    if (aOwner && bOwner && aOwner !== bOwner) return false;
    if (aOwner && !bOwner && bKey && !ownerMatchesKey(aOwner, bKey)) return false;
    if (aSub && bSub && aSub !== bSub) return false;
    return true;
  };
  const borrowedRefsBySourceKey = new Map();
  const borrowedRefsBySourceLabel = new Map();
  const invalidateBorrowedDependents = (sourceKey, sourceLabel, selfKey) => {
    if (sourceKey) {
      const deps = borrowedRefsBySourceKey.get(sourceKey);
      if (deps) {
        for (const depKey of [...deps]) {
          if (depKey === selfKey) continue;
          const dep = priorLatestByKey.get(depKey);
          if (dep && dep.borrowedRef) {
            dep.hash = null;
            dep.refInvalidated = true;
          }
        }
        borrowedRefsBySourceKey.delete(sourceKey);
      }
    }
    if (sourceLabel) {
      const labelDeps = borrowedRefsBySourceLabel.get(sourceLabel);
      if (labelDeps) {
        for (const depKey of [...labelDeps]) {
          if (depKey === selfKey) continue;
          const dep = priorLatestByKey.get(depKey);
          if (dep && dep.borrowedRef && dep.contentLabel === sourceLabel) {
            dep.hash = null;
            dep.refInvalidated = true;
          }
        }
        borrowedRefsBySourceLabel.delete(sourceLabel);
      }
    }
  };
  const invalidatePriorKey = (k, selfKey) => {
    if (!k || k === selfKey) return;
    const prev = priorLatestByKey.get(k);
    if (prev) {
      const prevLabel = !prev.borrowedRef ? prev.contentLabel : null;
      prev.hash = null;
      prev.refInvalidated = true;
      invalidateBorrowedDependents(k, prevLabel, selfKey);
    } else {
      invalidateBorrowedDependents(k, null, selfKey);
    }
  };
  const invalidateKeyAndHolders = (targetKey, selfKey) => {
    invalidatePriorKey(targetKey, selfKey);
    const holders = keysCoveringField.get(targetKey);
    if (holders) {
      for (const hKey of holders) {
        invalidatePriorKey(hKey, selfKey);
      }
    }
  };
  const registerOccKey = (k) => {
    if (typeof k !== 'string') return;
    const occReg = k.match(/^(.*:field:[^:]+):occ\d+$/);
    if (occReg) {
      let s = occKeysByFieldBase.get(occReg[1]);
      if (!s) {
        s = new Set();
        occKeysByFieldBase.set(occReg[1], s);
      }
      s.add(k);
    }
  };
  const invalidateItemWithCovered = (pKey, pInfo, selfKey = null) => {
    invalidateKeyAndHolders(pKey, selfKey);
    if (Array.isArray(pInfo?.coveredFieldKeys)) {
      for (const fk of pInfo.coveredFieldKeys) {
        invalidateKeyAndHolders(fk, selfKey);
      }
    }
  };
  for (const turn of nextLedger.turns) {
    // Step 1 (turn-level structural invalidations BEFORE replaying this turn's emitted items):
    // Apply deduplicated `scopeSnapshots` (`complete` exact-set vs `overflow`/`unknown` conservative
    // invalidation, H1-R29) and explicit `invalidatedKeys` from deleted owners/fields/messages (H1-R30).
    if (turn.scopeSnapshots && typeof turn.scopeSnapshots === 'object') {
      for (const [snapScope, snap] of Object.entries(turn.scopeSnapshots)) {
        if (!snap || typeof snap !== 'object') continue;
        const prevInContainer = itemsByContainer.get(snapScope);
        if (prevInContainer) {
          if (snap.ownerCoverage === 'overflow' || snap.ownerCoverage === 'unknown') {
            for (const [pKey, pInfo] of prevInContainer.entries()) {
              invalidateItemWithCovered(pKey, pInfo, null);
            }
          } else if (snap.ownerCoverage === 'complete' && Array.isArray(snap.activeOwners)) {
            const activeOwners = new Set(snap.activeOwners);
            for (const [pKey, pInfo] of prevInContainer.entries()) {
              if (pInfo.ownerLabel && !activeOwners.has(pInfo.ownerLabel)) {
                invalidateItemWithCovered(pKey, pInfo, null);
              }
            }
          }
        }
        if (snap.subScopesByOwner && typeof snap.subScopesByOwner === 'object') {
          for (const [ow, subSnap] of Object.entries(snap.subScopesByOwner)) {
            if (!subSnap || typeof subSnap !== 'object') continue;
            const prevForOwner = itemsByContainerOwner.get(`${snapScope}\0${ow}`);
            if (!prevForOwner) continue;
            if (subSnap.coverage === 'overflow' || subSnap.coverage === 'unknown') {
              for (const [pKey, pInfo] of prevForOwner.entries()) {
                if (pInfo.subParaScope && pInfo.subParaScope !== 'main') {
                  invalidateItemWithCovered(pKey, pInfo, null);
                }
              }
            } else if (subSnap.coverage === 'complete' && Array.isArray(subSnap.activeSubScopes)) {
              const activeSubs = new Set(subSnap.activeSubScopes);
              for (const [pKey, pInfo] of prevForOwner.entries()) {
                if (
                  pInfo.subParaScope &&
                  pInfo.subParaScope !== 'main' &&
                  !activeSubs.has(pInfo.subParaScope)
                ) {
                  invalidateItemWithCovered(pKey, pInfo, null);
                }
              }
            }
          }
        }
      }
    }
    const turnWholeInvalidatedPrefixes = new Set();
    const turnInvalidatedKeySet = new Set();
    if (Array.isArray(turn.wholeMessageInvalidatedScopes)) {
      for (const scopeBase of turn.wholeMessageInvalidatedScopes) {
        if (typeof scopeBase !== 'string' || !scopeBase) continue;
        const msgPrefix = `${scopeBase}:`;
        turnWholeInvalidatedPrefixes.add(msgPrefix);
        for (const existingKey of priorLatestByKey.keys()) {
          if (existingKey.startsWith(msgPrefix)) {
            invalidatePriorKey(existingKey, null);
          }
        }
      }
    }
    if (Array.isArray(turn.invalidatedKeys)) {
      for (const invKey of turn.invalidatedKeys) {
        turnInvalidatedKeySet.add(invKey);
        invalidateKeyAndHolders(invKey, null);
        const containerChildren = childrenByContainer.get(invKey);
        if (containerChildren) {
          for (const childKey of containerChildren) {
            turnInvalidatedKeySet.add(childKey);
            invalidatePriorKey(childKey, null);
          }
        }
        const incompleteParents = incompleteParentsByContainer.get(invKey);
        if (incompleteParents) {
          for (const pKey of incompleteParents.keys()) {
            turnInvalidatedKeySet.add(pKey);
            invalidatePriorKey(pKey, null);
          }
        }
      }
    }
    if (Array.isArray(turn.invalidatedSelfOnlyKeys)) {
      for (const selfOnlyKey of turn.invalidatedSelfOnlyKeys) {
        turnInvalidatedKeySet.add(selfOnlyKey);
        invalidatePriorKey(selfOnlyKey, null);
        const incompleteParents = incompleteParentsByContainer.get(selfOnlyKey);
        if (incompleteParents) {
          for (const pKey of incompleteParents.keys()) {
            turnInvalidatedKeySet.add(pKey);
            invalidatePriorKey(pKey, null);
          }
        }
        const wmHolders = wholeMessageKeysByScope.get(selfOnlyKey);
        if (wmHolders) {
          for (const wmKey of wmHolders) {
            turnInvalidatedKeySet.add(wmKey);
            invalidatePriorKey(wmKey, null);
          }
        }
      }
    }
    const isKeyInvalidatedInTurn = (k) => {
      if (!k) return false;
      if (turnInvalidatedKeySet.has(k)) return true;
      for (const pref of turnWholeInvalidatedPrefixes) {
        if (k.startsWith(pref)) return true;
      }
      return false;
    };
    for (const item of turn.items || []) {
      if (item.mode === 'baseline_ref') continue;
      const textLen = typeof item.text === 'string' ? item.text.length : Number(item.textLen || 0);
      const textTokens =
        typeof item.text === 'string'
          ? estimateTokens(item.text)
          : Number(item.textTokens || Math.ceil(textLen / 4));
      const covered = Array.isArray(item.coveredFieldKeys) ? item.coveredFieldKeys : null;
      const ancestors = Array.isArray(item.ancestorContainerKeys)
        ? item.ancestorContainerKeys
        : item.containerKey
          ? [item.containerKey]
          : null;
      const scopeContainer =
        item.containerKey ||
        item.wholeMessageKey ||
        (Array.isArray(ancestors) ? ancestors[0] : null) ||
        null;
      // Shift-immune disappearance invalidation: whenever a turn observes the exact active
      // owners in `scopeContainer` or exact active non-main sub-scopes under `(scopeContainer, owner)`,
      // invalidate any prior owner or sub-scope that disappeared on that turn (even when sibling
      // paragraph insertions/deletions shifted ordinals, H1-R26 / H1-R28).
      if (scopeContainer && Array.isArray(item.activeContainerOwners)) {
        const activeOwners = new Set(item.activeContainerOwners);
        const prevInContainer = itemsByContainer.get(scopeContainer);
        if (prevInContainer) {
          for (const [pKey, pInfo] of prevInContainer.entries()) {
            if (pInfo.ownerLabel && !activeOwners.has(pInfo.ownerLabel)) {
              invalidateKeyAndHolders(pKey, item.key);
              if (Array.isArray(pInfo.coveredFieldKeys)) {
                for (const fk of pInfo.coveredFieldKeys) {
                  invalidateKeyAndHolders(fk, item.key);
                }
              }
            }
          }
        }
      }
      if (scopeContainer && item.ownerLabel && Array.isArray(item.activeOwnerSubScopes)) {
        const activeSubs = new Set(item.activeOwnerSubScopes);
        const coKey = `${scopeContainer}\0${item.ownerLabel}`;
        const prevForOwner = itemsByContainerOwner.get(coKey);
        if (prevForOwner) {
          for (const [pKey, pInfo] of prevForOwner.entries()) {
            if (
              pInfo.subParaScope &&
              pInfo.subParaScope !== 'main' &&
              !activeSubs.has(pInfo.subParaScope)
            ) {
              invalidateKeyAndHolders(pKey, item.key);
              if (Array.isArray(pInfo.coveredFieldKeys)) {
                for (const fk of pInfo.coveredFieldKeys) {
                  invalidateKeyAndHolders(fk, item.key);
                }
              }
            }
          }
        }
      }
      // Cross-granularity & nested container bidirectional invalidation:
      // 1. An outer container (L2 / L3 / L4) update invalidates every descendant field/child ref.
      // 2. A child/field/compound update invalidates every overlapping field/compound ref AND
      //    every enclosing ancestor container (L2 / L3 / L4) ref AND any incomplete-coverage parent.
      if (item.mode !== 'ref') {
        const containerChildren = childrenByContainer.get(item.key);
        if (containerChildren) {
          for (const childKey of containerChildren) {
            invalidatePriorKey(childKey, item.key);
          }
        }
        if (item.isWholeMessage && item.wholeMessageKey) {
          const msgChildren = childrenByContainer.get(item.wholeMessageKey);
          if (msgChildren) {
            for (const childKey of msgChildren) {
              invalidatePriorKey(childKey, item.key);
            }
          }
        }
        if (item.coverageIncomplete && scopeContainer) {
          const scopeChildren = childrenByContainer.get(scopeContainer);
          if (scopeChildren) {
            for (const childKey of scopeChildren) {
              const childMeta = priorLatestByKey.get(childKey);
              if (
                !subScopeCompatible(
                  item.ownerLabel || null,
                  item.subParaScope || null,
                  childMeta?.ownerLabel || null,
                  childMeta?.subParaScope || null,
                  childKey
                )
              ) {
                continue;
              }
              invalidatePriorKey(childKey, item.key);
            }
          }
        }
        // Fallback ONLY when neither per-item `activeOwnerSubScopes` nor turn-level complete
        // `scopeSnapshots[scopeContainer].subScopesByOwner[owner]` is present (legacy/uncapped):
        // when complete turn-level coverage exists, Step 1 already invalidated disappeared sub-scopes
        // accurately without breaking shifted-but-present sub-scopes like `Inventory` (H1-R36).
        const turnHasCompleteOwnerSubScopeSnap = Boolean(
          scopeContainer &&
            item.ownerLabel &&
            turn.scopeSnapshots?.[scopeContainer]?.subScopesByOwner?.[item.ownerLabel]?.coverage === 'complete'
        );
        if (
          !Array.isArray(item.activeOwnerSubScopes) &&
          !turnHasCompleteOwnerSubScopeSnap &&
          scopeContainer &&
          item.ownerLabel &&
          Number.isInteger(item.ownerSubParaOrdinal) &&
          item.ownerSubParaOrdinal >= 1 &&
          item.subParaScope
        ) {
          const ordKey = `${scopeContainer}\0${item.ownerLabel}\0${item.ownerSubParaOrdinal}`;
          const prevAtOrd = itemsByOwnerParaOrd.get(ordKey);
          if (prevAtOrd) {
            for (const [pKey, pSub] of prevAtOrd.entries()) {
              if (pSub && pSub !== item.subParaScope) {
                invalidateKeyAndHolders(pKey, item.key);
              }
            }
          }
        }
        // Invalidate across bare <-> :occN multiplicity flips for the exact same scoped field base,
        // propagating to covering parent paragraphs too (H1-R17, H1-R25)!
        const invalidateFieldMultiplicity = (fk) => {
          if (typeof fk !== 'string') return;
          const m = fk.match(/^(.*:field:[^:]+)(:occ\d+)?$/);
          if (!m) return;
          const baseFieldKey = m[1];
          if (m[2]) {
            invalidateKeyAndHolders(baseFieldKey, item.key);
          } else {
            const prevOccs = occKeysByFieldBase.get(baseFieldKey);
            if (prevOccs) {
              for (const ok of prevOccs) invalidateKeyAndHolders(ok, item.key);
            }
          }
        };
        invalidateFieldMultiplicity(item.key);
        if (covered) {
          for (const fk of covered) {
            invalidateKeyAndHolders(fk, item.key);
            invalidateFieldMultiplicity(fk);
          }
        }
        if (ancestors) {
          for (const ancKey of ancestors) {
            invalidatePriorKey(ancKey, item.key);
            const incompleteParents = incompleteParentsByContainer.get(ancKey);
            if (incompleteParents) {
              for (const [pKey, pMeta] of incompleteParents.entries()) {
                if (
                  !subScopeCompatible(
                    pMeta?.ownerLabel || null,
                    pMeta?.subParaScope || null,
                    item.ownerLabel || null,
                    item.subParaScope || null,
                    item.key
                  )
                ) {
                  continue;
                }
                invalidatePriorKey(pKey, item.key);
              }
            }
            const wmHolders = wholeMessageKeysByScope.get(ancKey);
            if (wmHolders) {
              for (const wmKey of wmHolders) {
                invalidatePriorKey(wmKey, item.key);
              }
            }
          }
        }
      }
      // Prevent reference replay from resurrecting any key invalidated in the same turn or
      // referencing a source key/label that was invalidated or superseded (H2-R5, H2-R7).
      if (item.mode === 'ref') {
        const srcEntry = item.refSourceKey ? priorLatestByKey.get(item.refSourceKey) : null;
        const refSourceInvalidated = Boolean(
          item.refSourceKey &&
            (isKeyInvalidatedInTurn(item.refSourceKey) ||
              !srcEntry ||
              srcEntry.refInvalidated ||
              (item.contentLabel && srcEntry.contentLabel !== item.contentLabel))
        );
        if (isKeyInvalidatedInTurn(item.key) || refSourceInvalidated) {
          continue;
        }
      } else {
        // When an owning key emits a fresh `update` or `full` entry, invalidate any cross-slot
        // borrowed refs that still depended on the superseded source key or label (H2-R7).
        const prevAtItemKey = priorLatestByKey.get(item.key);
        const oldOwnedLabel =
          item.replaces ||
          (prevAtItemKey && !prevAtItemKey.borrowedRef && prevAtItemKey.contentLabel !== item.contentLabel
            ? prevAtItemKey.contentLabel
            : null);
        if (oldOwnedLabel || (prevAtItemKey && !prevAtItemKey.borrowedRef)) {
          invalidateBorrowedDependents(item.key, oldOwnedLabel, item.key);
        }
      }
      const isBorrowedRef = Boolean(item.mode === 'ref' && (item.refSourceKey || item.borrowedRef));
      priorLatestByKey.set(item.key, {
        hash: item.hash,
        contentLabel: item.contentLabel,
        shortLabel: item.shortLabel,
        textLen,
        textTokens,
        refInvalidated: false,
        borrowedRef: isBorrowedRef,
        refSourceKey: item.refSourceKey || null,
        allowCrossKeyContentRef: Boolean(item.allowCrossKeyContentRef),
        ownerLabel: item.ownerLabel ?? null,
        subParaScope: item.subParaScope ?? null,
        containerLineCount: Number.isInteger(item.containerLineCount) ? item.containerLineCount : null,
      });
      if (isBorrowedRef) {
        if (item.refSourceKey) {
          let sDeps = borrowedRefsBySourceKey.get(item.refSourceKey);
          if (!sDeps) {
            sDeps = new Set();
            borrowedRefsBySourceKey.set(item.refSourceKey, sDeps);
          }
          sDeps.add(item.key);
        }
        if (item.contentLabel) {
          let lDeps = borrowedRefsBySourceLabel.get(item.contentLabel);
          if (!lDeps) {
            lDeps = new Set();
            borrowedRefsBySourceLabel.set(item.contentLabel, lDeps);
          }
          lDeps.add(item.key);
        }
      }
      registerOccKey(item.key);
      if (scopeContainer && item.ownerLabel) {
        let cm = itemsByContainer.get(scopeContainer);
        if (!cm) {
          cm = new Map();
          itemsByContainer.set(scopeContainer, cm);
        }
        cm.set(item.key, { ownerLabel: item.ownerLabel, coveredFieldKeys: covered });
        const coKey = `${scopeContainer}\0${item.ownerLabel}`;
        let om = itemsByContainerOwner.get(coKey);
        if (!om) {
          om = new Map();
          itemsByContainerOwner.set(coKey, om);
        }
        om.set(item.key, { subParaScope: item.subParaScope || null, coveredFieldKeys: covered });
      }
      if (
        scopeContainer &&
        item.ownerLabel &&
        Number.isInteger(item.ownerSubParaOrdinal) &&
        item.ownerSubParaOrdinal >= 1 &&
        item.subParaScope
      ) {
        const ordKey = `${scopeContainer}\0${item.ownerLabel}\0${item.ownerSubParaOrdinal}`;
        let pm = itemsByOwnerParaOrd.get(ordKey);
        if (!pm) {
          pm = new Map();
          itemsByOwnerParaOrd.set(ordKey, pm);
        }
        pm.set(item.key, item.subParaScope);
      }
      if (item.coverageIncomplete && scopeContainer) {
        let ip = incompleteParentsByContainer.get(scopeContainer);
        if (!ip) {
          ip = new Map();
          incompleteParentsByContainer.set(scopeContainer, ip);
        }
        ip.set(item.key, {
          ownerLabel: item.ownerLabel || null,
          subParaScope: item.subParaScope || null,
        });
      }
      if (ancestors) {
        for (const ancKey of ancestors) {
          if (!ancKey || ancKey === item.key) continue;
          let cs = childrenByContainer.get(ancKey);
          if (!cs) {
            cs = new Set();
            childrenByContainer.set(ancKey, cs);
          }
          cs.add(item.key);
        }
      }
      if (item.isWholeMessage && item.wholeMessageKey) {
        let ws = wholeMessageKeysByScope.get(item.wholeMessageKey);
        if (!ws) {
          ws = new Set();
          wholeMessageKeysByScope.set(item.wholeMessageKey, ws);
        }
        ws.add(item.key);
      }
      if (covered) {
        for (const fk of covered) {
          registerOccKey(fk);
          let s = keysCoveringField.get(fk);
          if (!s) {
            s = new Set();
            keysCoveringField.set(fk, s);
          }
          s.add(item.key);
        }
      }
    }
  }
  // Exclude currently disappearing whole-message scopes from cross-key reference selection so
  // a simultaneous same-turn cross-slot transfer can NEVER borrow a disappearing card's ref (H2-R5).
  const disappearingScopePrefixesThisTurn = new Set();
  for (const h of diffSummary.hunks) {
    if (h.changeKind === 'removed' && h.isWholeMessageRemoved) {
      const smid =
        h.stableMessageId ||
        (h.isFrozenTailSlot ? `slot${Math.abs(h.messageIndex)}` : `idx${h.messageIndex}`);
      disappearingScopePrefixesThisTurn.add(`msg:${h.role}:${smid}:`);
    }
  }
  const isDisappearingThisTurn = (k) => {
    if (!k || disappearingScopePrefixesThisTurn.size === 0) return false;
    for (const pref of disappearingScopePrefixesThisTurn) {
      if (k.startsWith(pref)) return true;
    }
    return false;
  };
  const priorActiveByContentHash = new Map();
  for (const [key, info] of priorLatestByKey.entries()) {
    if (
      info.allowCrossKeyContentRef &&
      info.hash &&
      !info.refInvalidated &&
      !info.borrowedRef &&
      !isDisappearingThisTurn(key) &&
      info.textTokens >= MIN_EPOCH_CONTENT_REF_TOKENS &&
      !priorActiveByContentHash.has(info.hash)
    ) {
      priorActiveByContentHash.set(info.hash, { ...info, key });
    }
  }
  const tailBaselineRefs = Array.isArray(diffSummary.baselineRefs) ? diffSummary.baselineRefs : [];

  const turnLabel =
    nextLedger.turns.reduce((max, t) => Math.max(max, Number(t.label) || 0), 0) + 1;
  let ignoredCount = 0;

  // Emit model-visible removal notices for fields deleted inside a `modified` hunk whenever
  // NO active replacement in the same message unambiguously covers the deleted scope (e.g. Jev
  // chose `L0_line`, or Call #3 tightened `L2_section` -> `L0_line`, or the deleted field belonged
  // to a different container/root scope than the selected replacement, H1-R41).
  const isScopeCoveredByCandidate = (scopeRm, cand) => {
    if (!scopeRm || !cand) return false;
    if (cand.level === 'L4_message') return true;
    if (
      (cand.level === 'L2_section' || cand.level === 'L3_parent') &&
      cand.containerInstanceId &&
      !scopeRm.explicitRootScope
    ) {
      if (
        scopeRm.containerInstanceId === cand.containerInstanceId ||
        (Array.isArray(scopeRm.ancestorContainerIds) &&
          scopeRm.ancestorContainerIds.includes(cand.containerInstanceId))
      ) {
        return true;
      }
    }
    if (
      cand.level === 'L1_paragraph' &&
      cand.ownerLabel &&
      cand.subParaScope &&
      !scopeRm.hasUnownedDeletedField &&
      !scopeRm.hasUnscopedDeletedField &&
      (scopeRm.explicitRootScope
        ? !cand.containerInstanceId
        : Boolean(cand.containerInstanceId) && scopeRm.containerInstanceId === cand.containerInstanceId) &&
      Array.isArray(scopeRm.removedOwners) &&
      scopeRm.removedOwners.length === 1 &&
      scopeRm.removedOwners[0].key === cand.ownerLabel &&
      Array.isArray(scopeRm.removedSubScopes) &&
      scopeRm.removedSubScopes.length === 1 &&
      scopeRm.removedSubScopes[0] === cand.subParaScope
    ) {
      return true;
    }
    return false;
  };

  const formatNarrativeExcerpt = (line) => {
    const clean = String(line || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= 220) return clean;
    return `${clean.slice(0, 84)}…${clean.slice(-28)}`;
  };
  const formatRemovalNoticeDetail = (scopeRm, isWholeMessageRemoved, fallbackDetail = '') => {
    const parts = [];
    const rmFields = Array.isArray(scopeRm?.removedFieldNames) ? scopeRm.removedFieldNames : [];
    const totalFields = rmFields.length > 0 ? Number(scopeRm?.removedFieldTotalCount || rmFields.length) : 0;
    if (rmFields.length > 0) {
      const shownList = rmFields.slice(0, 8);
      const shown = shownList.join(', ');
      const extra = totalFields > 8 ? ` 외 ${totalFields - shownList.length}개` : '';
      parts.push(`제거된 필드: ${shown}${extra}`);
    }
    const rmNarr = !isWholeMessageRemoved && Array.isArray(scopeRm?.removedNarrativeLines)
      ? scopeRm.removedNarrativeLines
      : [];
    const totalNarr = rmNarr.length > 0 ? Number(scopeRm?.removedNarrativeTotalCount || rmNarr.length) : 0;
    if (rmNarr.length > 0) {
      const shownNarr = rmNarr.slice(0, 6).map(formatNarrativeExcerpt);
      const extraNarr = totalNarr > shownNarr.length ? ` 외 ${totalNarr - shownNarr.length}개` : '';
      parts.push(`제거된 항목: ${shownNarr.join(' | ')}${extraNarr}`);
    }
    if (parts.length > 0) return ` · ${parts.join(' · ')}`;
    return fallbackDetail;
  };

  const makeSyntheticRemovalEntries = (baseEntries) => {
    const activeCandidatesByMsg = new Map();
    const existingRemovedScopesByMsg = new Map();
    for (const e of baseEntries) {
      if (!e || e.isSyntheticRemovalNotice || e.droppedByRefinement) continue;
      if (e.selectedCandidate) {
        let arr = activeCandidatesByMsg.get(e.hunk.messageIndex);
        if (!arr) {
          arr = [];
          activeCandidatesByMsg.set(e.hunk.messageIndex, arr);
        }
        arr.push(e.selectedCandidate);
      }
      if (e.hunk?.changeKind === 'removed' && e.hunk.removedMeta) {
        let rArr = existingRemovedScopesByMsg.get(e.hunk.messageIndex);
        if (!rArr) {
          rArr = [];
          existingRemovedScopesByMsg.set(e.hunk.messageIndex, rArr);
        }
        rArr.push(e.hunk.removedMeta);
        if (Array.isArray(e.hunk.removedMeta.extraScopes)) {
          rArr.push(...e.hunk.removedMeta.extraScopes);
        }
      }
    }
    const isCoveredByExistingRemovedNotice = (msgIndex, scopeRm) => {
      const existing = existingRemovedScopesByMsg.get(msgIndex);
      if (!existing || existing.length === 0) return false;
      const scopeContainer = scopeRm.explicitRootScope ? null : scopeRm.containerInstanceId || null;
      const scopeOwner = scopeRm.ownerDisplayLabel || scopeRm.removedOwners?.[0]?.display || null;
      const scopeOwnerKey = scopeRm.removedOwners?.[0]?.key || (scopeOwner ? scopeOwner.toLowerCase() : null);
      const scopeSpecs = Array.isArray(scopeRm.removedFieldSpecs) ? scopeRm.removedFieldSpecs : [];
      return existing.some((ex) => {
        if (!ex || ex.suppressRemovalNotice) return false;
        const exContainer = ex.explicitRootScope ? null : ex.containerInstanceId || null;
        const exOwner = ex.ownerDisplayLabel || ex.removedOwners?.[0]?.display || null;
        const containerMatches =
          exContainer === scopeContainer ||
          Boolean(scopeContainer && Array.isArray(ex.ancestorContainerIds) && ex.ancestorContainerIds.includes(scopeContainer));
        if (!containerMatches) return false;
        // Deduplicate ONLY when the existing notice deactivated the whole owner/container OR
        // already covers every specific field specification in `scopeRm` (H1-R64, H1-R71).
        const exDeactivatedOwner = Boolean(
          scopeOwnerKey &&
            exOwner === scopeOwner &&
            ex.scopeSnapshot?.ownerCoverage === 'complete' &&
            Array.isArray(ex.scopeSnapshot?.activeOwners) &&
            !ex.scopeSnapshot.activeOwners.includes(scopeOwnerKey)
        );
        if (exDeactivatedOwner) return true;
        if (exContainer !== scopeContainer) return false;
        if (scopeOwner && exOwner !== scopeOwner) return false;
        if (!scopeOwner && exOwner) return false;
        if (scopeSpecs.length === 0) return true;
        if (ex.removedFieldCoverage === 'overflow' || ex.removedFieldCoverage === 'unknown') return true;
        const exSpecs = Array.isArray(ex.removedFieldSpecs) ? ex.removedFieldSpecs : [];
        return scopeSpecs.every((sp) => exSpecs.includes(sp));
      });
    };

    const synth = [];
    for (const entry of baseEntries) {
      if (!entry || entry.isSyntheticRemovalNotice) continue;
      if (entry.selectedCandidate?.level === 'L4_message') continue;
      const hunk = entry.hunk;
      if (!hunk || (hunk.changeKind !== 'modified' && !hunk.isStructuralTransfer) || !hunk.removedMeta) continue;
      const msgCands = activeCandidatesByMsg.get(hunk.messageIndex) || [];
      const allScopes = [
        hunk.removedMeta,
        ...(Array.isArray(hunk.removedMeta.extraScopes) ? hunk.removedMeta.extraScopes : []),
      ];
      const uncoveredScopes = [];
      for (const scopeRm of allScopes) {
        if (!scopeRm || scopeRm.suppressRemovalNotice) continue;
        if (hunk.isStructuralTransfer && isCoveredByExistingRemovedNotice(hunk.messageIndex, scopeRm)) {
          continue;
        }
        // Require positive deletion evidence before emitting a model-visible removal notice so
        // unindexed value-only modifications (`removedFieldCoverage === 'unknown'`) still trigger
        // conservative ledger invalidation without fabricating a deletion claim (H1-R45, H2-R8).
        const hasPositiveDeletionEvidence =
          (scopeRm.removedFieldCoverage !== 'unknown' &&
            ((Array.isArray(scopeRm.removedFieldSpecs) && scopeRm.removedFieldSpecs.length > 0) ||
              scopeRm.removedFieldCoverage === 'overflow')) ||
          (Array.isArray(scopeRm.removedNarrativeLines) && scopeRm.removedNarrativeLines.length > 0);
        if (!hasPositiveDeletionEvidence) continue;
        if (!msgCands.some((cand) => isScopeCoveredByCandidate(scopeRm, cand))) {
          uncoveredScopes.push(scopeRm);
        }
      }
      for (let sIdx = 0; sIdx < uncoveredScopes.length; sIdx++) {
        const { extraScopes: _dropExtra, ...scopeRm } = uncoveredScopes[sIdx];
        const syntheticHunk = {
          ...entry.hunk,
          id: `${entry.hunk.id}:removed_fields_${sIdx}`,
          changeKind: 'removed',
          isWholeMessageRemoved: false,
          removedMeta: scopeRm,
          hints: {
            ...entry.hunk.hints,
            enclosingTag: scopeRm.explicitRootScope
              ? null
              : scopeRm.enclosingTag || entry.hunk.hints?.enclosingTag || null,
            enclosingHeading: scopeRm.explicitRootScope
              ? null
              : scopeRm.enclosingHeading || entry.hunk.hints?.enclosingHeading || null,
            containerInstanceId: scopeRm.explicitRootScope ? null : scopeRm.containerInstanceId || null,
            containerDisplayPath: scopeRm.explicitRootScope ? null : scopeRm.containerDisplayPath || null,
            ownerDisplayLabel: scopeRm.ownerDisplayLabel || null,
            subSectionDisplayLabel: scopeRm.subSectionDisplayLabel || null,
          },
        };
        const label = buildSourceLabel(syntheticHunk, entry.decision);
        const fieldDetail = formatRemovalNoticeDetail(scopeRm, false, ' · 일부 항목 제거됨');
        const blockText = `(이전 컨텍스트에서 제거/비활성화됨: ${label.plainOrigin}${fieldDetail})`;
        synth.push({
          origOrder: entry.origOrder + (sIdx + 1) * 0.001,
          hunk: syntheticHunk,
          decision: entry.decision,
          selectedCandidate: null,
          blockText,
          spanWidth: 0,
          droppedByRefinement: false,
          isSyntheticRemovalNotice: true,
        });
      }
    }
    return synth;
  };

  // Pre-resolve candidate spans and process wider spans first so a smaller hunk contained
  // inside an already-selected block from the same message is never duplicated.
  const baseResolvedEntries = [];
  for (let i = 0; i < diffSummary.hunks.length; i++) {
    const hunk = diffSummary.hunks[i];
    const decision = decisions[i];
    if (!decision || decision.action === 'ignore_keep_frozen') {
      ignoredCount += 1;
      continue;
    }
    let selectedCandidate = null;
    let blockText = '';
    if (hunk.changeKind === 'removed') {
      // When a non-whole-message narrative removal cannot be unambiguously identified by a concise
      // excerpt (e.g. >6 deleted lines or duplicate lines), emit the complete current-state
      // replacement so the model never has to guess which fragments disappeared (H2-R3).
      if (!hunk.isWholeMessageRemoved && hunk.ambiguousNarrativeRemoval && Array.isArray(hunk.candidates) && hunk.candidates.length > 0) {
        const fullCand = hunk.candidates[0];
        if (fullCand?.text) {
          baseResolvedEntries.push({
            origOrder: i,
            hunk: { ...hunk, changeKind: 'modified' },
            decision,
            selectedCandidate: fullCand,
            blockText: fullCand.text,
            spanWidth: fullCand.end - fullCand.start,
            droppedByRefinement: false,
          });
          continue;
        }
      }
      const rmAllScopes = hunk.removedMeta
        ? [
            hunk.removedMeta,
            ...(Array.isArray(hunk.removedMeta.extraScopes) ? hunk.removedMeta.extraScopes : []),
          ]
        : [];
      const activeRmScopes = rmAllScopes.filter((sc) => sc && !sc.suppressRemovalNotice);
      // When every scope of a pure `removed` hunk had all removed fields survive elsewhere in
      // the message (e.g. `-MP: 20` ... `+MP: 21`, H1-R51), suppress the contradictory notice.
      if (rmAllScopes.length > 0 && activeRmScopes.length === 0) {
        continue;
      }
      // Emit independently labelled removal notices per previous container when a single hunk
      // deleted multiple sibling containers (e.g. `<box id="A">` + `<box id="B">`, H1-R50).
      if (activeRmScopes.length > 1) {
        for (let sIdx = 0; sIdx < activeRmScopes.length; sIdx++) {
          const { extraScopes: _dropExtra, ...sc } = activeRmScopes[sIdx];
          const scopedHunk = {
            ...hunk,
            id: `${hunk.id}:scope_${sIdx}`,
            removedMeta: sc,
            hints: {
              ...hunk.hints,
              enclosingTag: sc.explicitRootScope ? null : sc.enclosingTag || null,
              enclosingHeading: sc.explicitRootScope ? null : sc.enclosingHeading || null,
              containerInstanceId: sc.explicitRootScope ? null : sc.containerInstanceId || null,
              containerDisplayPath: sc.explicitRootScope ? null : sc.containerDisplayPath || null,
              ownerDisplayLabel: sc.ownerDisplayLabel || null,
              subSectionDisplayLabel: sc.subSectionDisplayLabel || null,
            },
          };
          const scLabel = buildSourceLabel(scopedHunk, decision);
          const scDetail = formatRemovalNoticeDetail(sc, Boolean(hunk.isWholeMessageRemoved), '');
          const scText = `(이전 컨텍스트에서 제거/비활성화됨: ${scLabel.plainOrigin}${scDetail})`;
          baseResolvedEntries.push({
            origOrder: i + sIdx * 0.001,
            hunk: scopedHunk,
            decision,
            selectedCandidate: null,
            blockText: scText,
            spanWidth: 0,
            droppedByRefinement: false,
          });
        }
        continue;
      }
      const rawSingleScope = activeRmScopes[0] || hunk.removedMeta || null;
      const singleScope = rawSingleScope
        ? (({ extraScopes: _dropExtra, ...rest }) => rest)(rawSingleScope)
        : null;
      const singleHunk = singleScope
        ? {
            ...hunk,
            removedMeta: singleScope,
            hints: {
              ...hunk.hints,
              enclosingTag: singleScope.explicitRootScope
                ? null
                : singleScope.enclosingTag || hunk.hints?.enclosingTag || null,
              enclosingHeading: singleScope.explicitRootScope
                ? null
                : singleScope.enclosingHeading || hunk.hints?.enclosingHeading || null,
              containerInstanceId: singleScope.explicitRootScope
                ? null
                : singleScope.containerInstanceId || hunk.hints?.containerInstanceId || null,
              containerDisplayPath: singleScope.explicitRootScope
                ? null
                : singleScope.containerDisplayPath || hunk.hints?.containerDisplayPath || null,
              ownerDisplayLabel: singleScope.ownerDisplayLabel || null,
              subSectionDisplayLabel: singleScope.subSectionDisplayLabel || null,
            },
          }
        : hunk;
      const label = buildSourceLabel(singleHunk, decision);
      const fieldDetail = formatRemovalNoticeDetail(singleScope, Boolean(hunk.isWholeMessageRemoved), '');
      blockText = `(이전 컨텍스트에서 제거/비활성화됨: ${label.plainOrigin}${fieldDetail})`;
      if (!blockText) continue;
      baseResolvedEntries.push({
        origOrder: i,
        hunk: singleHunk,
        decision,
        selectedCandidate: null,
        blockText,
        spanWidth: 0,
        droppedByRefinement: false,
      });
      continue;
    } else {
      selectedCandidate =
        hunk.ambiguousNarrativeRemoval && hunk.candidates?.[0]?.level === 'L4_message'
          ? hunk.candidates[0]
          : (hunk.candidates || []).find((c) => c.level === decision.boundaryLevel) ||
            (hunk.candidates || [])[0] ||
            null;
      blockText = selectedCandidate ? selectedCandidate.text : String(hunk.afterText || '').trim();
    }
    if (!blockText) continue;
    const spanWidth = selectedCandidate ? selectedCandidate.end - selectedCandidate.start : 0;
    baseResolvedEntries.push({
      origOrder: i,
      hunk,
      decision,
      selectedCandidate,
      blockText,
      spanWidth,
      droppedByRefinement: false,
    });
  }

  const sortResolvedEntries = (list) => {
    list.sort((a, b) => {
      if (a.hunk.messageIndex === b.hunk.messageIndex) {
        return b.spanWidth - a.spanWidth || a.origOrder - b.origOrder;
      }
      return a.origOrder - b.origOrder;
    });
    return list;
  };

  let resolvedEntries = sortResolvedEntries([
    ...baseResolvedEntries,
    ...makeSyntheticRemovalEntries(baseResolvedEntries),
  ]);

  const postPart = partitionOutPost(diffSummary.postMessages, { allowDynamicFreeze: true });
  const keptPostTokens = postPart.keptEstimatedTokens;

  let builtDelta = buildTurnItemsFromResolvedEntries(
    resolvedEntries,
    priorLatestByKey,
    carriedEvictedItems,
    turnLabel,
    priorActiveByContentHash,
    tailBaselineRefs,
    disappearingScopePrefixesThisTurn
  );

  // ============================================================================
  // Step 10.5 — Call #3: Conditional Adaptive Tail Refinement (NEVER drops memory_summary)
  // ============================================================================
  let refinedTightenedCount = 0;
  let refinedDroppedCount = 0;

  if (
    settings?.adaptiveTailRefinement !== false &&
    typeof evaluateTailRefinementFn === 'function' &&
    hasUsableProviderConfig(settings, apiKey) &&
    jevCallsUsed < maxJevCalls &&
    (builtDelta.deltaTokens >= 900 ||
      (builtDelta.deltaTokens + keptPostTokens > 1800 && builtDelta.deltaTokens >= 400))
  ) {
    const refineCandidates = [];
    for (const entryIdx of builtDelta.activeEntryIndices) {
      const entry = resolvedEntries[entryIdx];
      if (!entry || entry.isSyntheticRemovalNotice || entry.hunk.changeKind === 'removed') continue;
      const isMemory = entry.decision.sourceCategory === 'memory_summary';
      const minimalCand = findSmallestStrictCandidate(entry.hunk, entry.selectedCandidate);
      // Long-term memory entries without a smaller valid candidate are NEVER sent to Call #3.
      if (isMemory && !minimalCand) continue;
      refineCandidates.push({
        entryId: entryIdx,
        hunkId: entry.hunk.id,
        sourceCategory: entry.decision.sourceCategory,
        positionLabel: entry.hunk.hints?.positionLabel || null,
        selectedLevel: entry.selectedCandidate?.level || null,
        selectedText: entry.blockText,
        selectedTokens: estimateTokens(entry.blockText),
        minimalCandidate: minimalCand,
        minimalLevel: minimalCand?.level || null,
        minimalText: minimalCand?.text || null,
        minimalTokens: minimalCand ? estimateTokens(minimalCand.text) : 0,
      });
    }

    if (refineCandidates.length >= 2) {
      if (isAborted()) {
        return makeAbortedResult(jevTracker);
      }
      const refRes = await evaluateTailRefinementFn({
        candidates: refineCandidates,
        tailContext: {
          preliminaryDeltaTokens: builtDelta.deltaTokens,
          keptPostTokens,
        },
        apiKey,
        settings,
      });
      jevCallsUsed += Number.isFinite(Number(refRes?.callCount))
        ? Number(refRes.callCount)
        : 1;
      recordJevStage(jevTracker, 'tail_refinement', refRes, { fatal: false });
      if (isAborted()) {
        return makeAbortedResult(jevTracker);
      }

      if (refRes && refRes.ok && Array.isArray(refRes.decisions)) {
        const candByEntryId = new Map(refineCandidates.map((c) => [c.entryId, c]));
        let changedAny = false;
        for (const rDec of refRes.decisions) {
          const entry = resolvedEntries[rDec.entryId];
          const cand = candByEntryId.get(rDec.entryId);
          if (!entry || !cand) continue;

          if (rDec.action === 'tighten_to_minimal' && cand.minimalCandidate) {
            entry.selectedCandidate = cand.minimalCandidate;
            entry.blockText = cand.minimalCandidate.text;
            entry.spanWidth = cand.minimalCandidate.end - cand.minimalCandidate.start;
            refinedTightenedCount += 1;
            changedAny = true;
          } else if (
            rDec.action === 'drop_redundant_noise' &&
            entry.decision.sourceCategory !== 'memory_summary'
          ) {
            entry.droppedByRefinement = true;
            ignoredCount += 1;
            refinedDroppedCount += 1;
            changedAny = true;
          }
        }
        if (changedAny) {
          resolvedEntries = sortResolvedEntries([
            ...baseResolvedEntries,
            ...makeSyntheticRemovalEntries(baseResolvedEntries),
          ]);
          builtDelta = buildTurnItemsFromResolvedEntries(
            resolvedEntries,
            priorLatestByKey,
            carriedEvictedItems,
            turnLabel,
            priorActiveByContentHash,
            tailBaselineRefs,
            disappearingScopePrefixesThisTurn
          );
        }
      }
    }
  }

  const { turnItems, deltaText, deltaTokens } = builtDelta;
  const finalizedJev = finalizeJevTracker(jevTracker);

  // Check if adding this delta would cross the break-even token ceiling right now (including first delta, M1).
  if (
    deltaText &&
    nextLedger.totalDeltaTokens + deltaTokens > (settings?.maxDeltaTokens ?? 16000)
  ) {
    const fresh = finalizeFreshBaseline(
      buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        'delta_tokens_limit_projected',
        workingPrev,
        nextBlueprint,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        activeTailPlan,
        insertPosition
      )
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'delta_tokens_limit_projected',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizedJev,
      diag: {
        ...buildDiag(diffSummary, postPart, slidingPinnedTurns.length, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
      },
    };
  }

  const poolRes = evaluateActiveLorebookPool();
  if (poolRes.poolLimitExceeded) {
    return runLorebookPoolLimitRebase({
      blueprintOverride: nextBlueprint,
      diffSum: diffSummary,
      extraPostPart: postPart,
      pinnedCount: slidingPinnedTurns.length,
    });
  }

  let nextFrozenPrefix;
  let nextDeferredTail = [];
  let nextActiveLorebookMsg = null;
  let prefixCheck;
  let relocatedSealedTailCount = 0;

  if (isSlidingWindow) {
    const assembled = assembleSlidingWindowPrefix({
      basePreChat: workingFrozenPreChat,
      currChatMessages: currZone.chatMessages,
      chatStartOffset: currZone.preChatMessages.length,
      currChatPart,
      chatMessageIds,
      chatMeta,
      prevChatMeta: prevRescuedChatMeta,
      pinnedTurns: slidingPinnedTurns,
      anchoredTurns: slidingAnchoredTurns,
      currentActiveUserId: activeUser.id,
      currentDeltaText: deltaText,
      insertPosition,
      frozenTailSlots: activeFrozenTailSlots,
      pinnedPoolMessages: collectPinnedLorebookPoolMessages(
        poolRes.nextPool,
        workingFrozenPreChat
      ),
      hoistToTop,
      excludeDynamicNegOffsets: postPart.newlyDynamicNegOffsets,
      extraDynamicAppended: postPart.dynamicAppendedMessages,
      cloneLedger: false,
    });
    relocatedSealedTailCount = assembled.sealedCount;
    const splitSliding = splitSlidingPrefixForActiveLorebook({
      slidingMessages: assembled.messages,
      basePreChatLen: workingFrozenPreChat.length,
      extraDynamicCount: postPart.dynamicAppendedMessages.length,
      activeLorebookMsg: poolRes.activeLorebookMsg,
      insertPosition,
      hasShiftedPostSuffix: detectedShiftedPostCount > 0,
    });
    nextFrozenPrefix = splitSliding.nextFrozenPrefix;
    nextDeferredTail = splitSliding.deferredTailMessages;
    nextActiveLorebookMsg = splitSliding.activeLorebookMsg;
    prefixCheck = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
  } else {
    const tiered = assembleTieredNonSlidingTurn({
      workingFrozenSentPrefix,
      workingDeferredTail,
      baseNewTailMessages: diffSummary.newTailMessages,
      deltaText,
      newlyPooledMsg: poolRes.newlyPooledMsg,
      activeLorebookMsg: poolRes.activeLorebookMsg,
      dynamicAppendedMessages: postPart.dynamicAppendedMessages,
      insertPosition,
      hasShiftedPostSuffix: detectedShiftedPostCount > 0,
      hoistToTop,
    });
    relocatedSealedTailCount = tiered.sealedCount;
    nextFrozenPrefix = tiered.nextFrozenPrefix;
    nextDeferredTail = tiered.deferredTailMessages;
    nextActiveLorebookMsg = tiered.activeLorebookMsg;
    prefixCheck = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
  }

  const outMessages = buildTieredOutgoingMessages({
    frozenSentPrefix: nextFrozenPrefix,
    activeLorebookMsg: nextActiveLorebookMsg,
    deferredTailMessages: nextDeferredTail,
    keptPostMessages: postPart.keptPostMessages,
  });

  // Build deduplicated turn-level `scopeSnapshots` and `invalidatedKeys` across ALL diff hunks
  // (including deleted owners/fields/messages and ignored hunks) so structural consistency stays
  // independent of Jev action choices and avoids repeating active-owner arrays on every item (H1-R29, H1-R30).
  const turnScopeSnapshots = {};
  const turnInvalidatedKeySet = new Set();
  const turnInvalidatedSelfOnlyKeySet = new Set();
  const turnWholeScopeInvalidatedSet = new Set();
  const mergeScopeSnap = (scopeContainer, snap) => {
    if (!scopeContainer || !snap) return;
    let cur = turnScopeSnapshots[scopeContainer];
    if (!cur) {
      cur = {
        ownerCoverage: snap.ownerCoverage || 'unknown',
        ...(snap.ownerCoverage === 'complete' && Array.isArray(snap.activeOwners)
          ? { activeOwners: snap.activeOwners }
          : {}),
      };
      turnScopeSnapshots[scopeContainer] = cur;
    } else if (snap.ownerCoverage === 'unknown' || snap.ownerCoverage === 'overflow') {
      if (cur.ownerCoverage !== 'unknown') {
        cur.ownerCoverage = snap.ownerCoverage;
        delete cur.activeOwners;
      }
    }
    const mergeSub = (ow, cov, list) => {
      if (!ow || !cov) return;
      if (!cur.subScopesByOwner) cur.subScopesByOwner = {};
      const prevSub = cur.subScopesByOwner[ow];
      if (!prevSub) {
        cur.subScopesByOwner[ow] = {
          coverage: cov,
          ...(cov === 'complete' && Array.isArray(list) ? { activeSubScopes: list } : {}),
        };
      } else if (cov === 'unknown' || cov === 'overflow') {
        if (prevSub.coverage !== 'unknown') {
          prevSub.coverage = cov;
          delete prevSub.activeSubScopes;
        }
      }
    };
    if (snap.ownerLabel && snap.subScopeCoverage) {
      mergeSub(snap.ownerLabel, snap.subScopeCoverage, snap.activeOwnerSubScopes);
    }
    if (snap.subScopesByOwner && typeof snap.subScopesByOwner === 'object') {
      for (const [ow, subObj] of Object.entries(snap.subScopesByOwner)) {
        if (subObj) mergeSub(ow, subObj.coverage, subObj.activeSubScopes);
      }
    }
  };

  for (let i = 0; i < diffSummary.hunks.length; i++) {
    const hunk = diffSummary.hunks[i];
    if (!hunk) continue;
    const stableMsgId =
      hunk.stableMessageId ||
      (hunk.isFrozenTailSlot ? `slot${Math.abs(hunk.messageIndex)}` : `idx${hunk.messageIndex}`);
    const baseScope = `msg:${hunk.role}:${stableMsgId}`;
    const wholeMessageKey = `${baseScope}:__msg__`;
    const lore = hunk.hints?.matchedLorebook || '';
    const resolveScopeContainer = (instId, { explicitRootScope = false } = {}) => {
      const structAnchor =
        explicitRootScope && !instId
          ? ''
          : instId || hunk.hints?.enclosingTag || hunk.hints?.enclosingHeading || '';
      const containerAnchor =
        lore && structAnchor
          ? lore === structAnchor
            ? structAnchor
            : `lore:${encodeFieldToken(lore)}:${structAnchor}`
          : lore || structAnchor;
      return containerAnchor ? `${baseScope}:${containerAnchor}` : wholeMessageKey;
    };
    const recordRemovedMetaInvalidation = (rm) => {
      if (!rm) return;
      const scopes = [rm, ...(Array.isArray(rm.extraScopes) ? rm.extraScopes : [])];
      for (const scopeRm of scopes) {
        if (!scopeRm) continue;
        const explicitRootScope = Boolean(scopeRm.explicitRootScope && !scopeRm.containerInstanceId);
        const sc = resolveScopeContainer(scopeRm.containerInstanceId, { explicitRootScope });
        const structAnchor = explicitRootScope
          ? ''
          : scopeRm.containerInstanceId || hunk.hints?.enclosingTag || hunk.hints?.enclosingHeading || '';
        const invalidateAncestors = () => {
          if (Array.isArray(scopeRm.ancestorContainerIds)) {
            for (const ancId of scopeRm.ancestorContainerIds) {
              if (!ancId) continue;
              turnInvalidatedSelfOnlyKeySet.add(`${baseScope}:${ancId}`);
              if (lore && lore !== ancId) {
                turnInvalidatedSelfOnlyKeySet.add(`${baseScope}:lore:${encodeFieldToken(lore)}:${ancId}`);
              }
            }
          }
          turnInvalidatedSelfOnlyKeySet.add(wholeMessageKey);
        };
        if (scopeRm.scopeSnapshot) {
          mergeScopeSnap(sc, scopeRm.scopeSnapshot);
        }
        if (scopeRm.removedFieldCoverage === 'overflow' || scopeRm.removedFieldCoverage === 'unknown') {
          // Conservative container-wide invalidation when >64 removed fields overflowed, container
          // exceeded index limits, or a compact shifted hunk dropped lines — while ALWAYS also
          // invalidating enclosing ancestor containers so nested L3/L4 refs never survive (H1-R35, H1-R42).
          turnInvalidatedKeySet.add(sc);
          if (lore && structAnchor && lore !== structAnchor) {
            turnInvalidatedKeySet.add(`${baseScope}:${structAnchor}`);
          }
          if (explicitRootScope && lore) {
            turnInvalidatedKeySet.add(wholeMessageKey);
          }
          invalidateAncestors();
          continue;
        }
        if (Array.isArray(scopeRm.removedFieldSpecs) && scopeRm.removedFieldSpecs.length > 0) {
          const scopePrefix = sc === wholeMessageKey ? baseScope : sc;
          for (const spec of scopeRm.removedFieldSpecs) {
            turnInvalidatedKeySet.add(`${scopePrefix}:${spec}`);
            if (lore && structAnchor && lore !== structAnchor) {
              turnInvalidatedKeySet.add(`${baseScope}:${structAnchor}:${spec}`);
            }
            if (explicitRootScope && lore) {
              turnInvalidatedKeySet.add(`${baseScope}:${spec}`);
            }
          }
        }
        if (
          hunk.changeKind === 'removed' ||
          (Array.isArray(scopeRm.removedFieldSpecs) && scopeRm.removedFieldSpecs.length > 0)
        ) {
          turnInvalidatedSelfOnlyKeySet.add(sc);
          if (lore && structAnchor && lore !== structAnchor) {
            turnInvalidatedSelfOnlyKeySet.add(`${baseScope}:${structAnchor}`);
          }
          invalidateAncestors();
        }
      }
    };

    if (hunk.changeKind === 'removed') {
      if (hunk.isWholeMessageRemoved) {
        turnInvalidatedKeySet.add(wholeMessageKey);
        turnWholeScopeInvalidatedSet.add(baseScope);
        continue;
      }
      recordRemovedMetaInvalidation(hunk.removedMeta);
      continue;
    }

    if (hunk.removedMeta) {
      recordRemovedMetaInvalidation(hunk.removedMeta);
    }

    const subCand =
      (hunk.candidates || []).find((c) => c && c.scopeSnapshot && c.level === 'L0_line') ||
      (hunk.candidates || []).find((c) => c && c.scopeSnapshot) ||
      null;
    if (subCand?.scopeSnapshot) {
      const sc = resolveScopeContainer(subCand.scopeSnapshot.containerInstanceId || subCand.containerInstanceId);
      mergeScopeSnap(sc, subCand.scopeSnapshot);
    }
  }

  const hasScopeSnapshots = Object.keys(turnScopeSnapshots).length > 0;
  const turnInvalidatedKeys = turnInvalidatedKeySet.size > 0 ? [...turnInvalidatedKeySet] : null;
  const turnInvalidatedSelfOnlyKeys =
    turnInvalidatedSelfOnlyKeySet.size > 0 ? [...turnInvalidatedSelfOnlyKeySet] : null;
  const turnWholeScopeInvalidated =
    turnWholeScopeInvalidatedSet.size > 0 ? [...turnWholeScopeInvalidatedSet] : null;

  const anchorWindowEnd = rawList.length - currZone.postMessages.length;
  const anchorWindowStart =
    !isSlidingWindow && nextChatWindowStartIdx > currZone.preChatMessages.length
      ? nextChatWindowStartIdx
      : currZone.preChatMessages.length;
  const anchorWindowChatSlice =
    anchorWindowStart > currZone.preChatMessages.length
      ? rawList.slice(anchorWindowStart, anchorWindowEnd)
      : currZone.chatMessages;
  const anchorWindowChatPart = slicePartitionForChatRange(
    currZone.part,
    anchorWindowStart,
    anchorWindowEnd
  );
  const anchorSameIdOrdinal = computeAnchorSameIdOrdinal(
    anchorWindowChatSlice,
    anchorWindowStart,
    activeUser.id,
    chatMessageIds,
    chatMeta,
    anchorWindowChatPart
  );

  if (
    deltaText ||
    hasScopeSnapshots ||
    turnInvalidatedKeys ||
    turnInvalidatedSelfOnlyKeys ||
    turnWholeScopeInvalidated
  ) {
    nextLedger.turns.push({
      id: activeUser.id,
      ...(Number.isInteger(anchorSameIdOrdinal) ? { anchorSameIdOrdinal } : {}),
      label: turnLabel,
      messageHash: activeUser.messageHash,
      text: deltaText || '',
      tokens: deltaText ? deltaTokens : 0,
      items: deltaText ? turnItems : [],
      ...(hasScopeSnapshots ? { scopeSnapshots: turnScopeSnapshots } : {}),
      ...(turnInvalidatedKeys ? { invalidatedKeys: turnInvalidatedKeys } : {}),
      ...(turnInvalidatedSelfOnlyKeys ? { invalidatedSelfOnlyKeys: turnInvalidatedSelfOnlyKeys } : {}),
      ...(turnWholeScopeInvalidated ? { wholeMessageInvalidatedScopes: turnWholeScopeInvalidated } : {}),
      pinnedToPrefix: false,
    });
    if (deltaText) nextLedger.totalDeltaTokens += deltaTokens;
  }
  nextLedger.frozenTurnCount += 1;

  const refCount = turnItems.filter((it) => it.mode === 'ref' || it.mode === 'baseline_ref').length;
  const relocatedCount = turnItems.filter((it) => it.mode !== 'ref' && it.mode !== 'baseline_ref').length;
  const pureBlueprintHit = reusedDecisionsByIndex.size > 0 && hunksNeedingJev.length === 0;
  const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
    countTailSlotKinds(activeFrozenTailSlots);

  const reason =
    relocatedCount > 0
      ? pureBlueprintHit
        ? isSlidingWindow
          ? 'blueprint_reused_sliding_window'
          : 'blueprint_reused_to_tail'
        : isSlidingWindow
          ? 'jev_relocated_sliding_window'
          : 'jev_relocated_to_tail'
      : refCount > 0
        ? pureBlueprintHit
          ? 'blueprint_reused_ref_only'
          : 'jev_ref_only'
        : pureBlueprintHit
          ? 'blueprint_reused_ignored_noise'
          : 'jev_ignored_noise';

  return {
    outcome: relocatedCount > 0 || refCount > 0 ? 'relocated' : 'frozen_noise_ignored',
    reason,
    messages: outMessages,
    nextScopeState: {
      ...workingPrev,
      frozenPreChat: workingFrozenPreChat,
      frozenSentPrefix: nextFrozenPrefix,
      tailOptimizationEnabled: tailOptEnabled,
      dynamicLorebookIsolation: dynamicLorebookEnabled,
      lorebookPoolEnabled,
      insertPosition,
      tailPlan: activeTailPlan,
      frozenTailSlots: activeFrozenTailSlots,
      topSystemChars: workingTopSystemChars,
      detectedPostCount: detectedShiftedPostCount,
      lastRawMessages: cloneMessages(rawList),
      lastRawHash: currRawHash,
      lastPostMessages: postPart.keptPostMessages,
      lastActiveLorebookMsg: nextActiveLorebookMsg,
      lastDeferredTailMessages: nextDeferredTail,
      lorebookPool: poolRes.nextPool,
      lastActiveUserId: activeUser.id,
      lastActiveUserHash: activeUser.messageHash,
      lastStoreMessageCount: currStoreCount,
      lastChatWindowStartIdx: nextChatWindowStartIdx,
      bakedChatTurns: nextBakedChatTurns,
      lastRescuedChatMeta: currSavedRescuedMeta,
      historicalRescuedAnchors: currHistoricalRescuedAnchors,
      lastRequestAtMs: nowMs,
      beforeLastTurn: snapshotBeforeThisTurn,
      turnHistory: threeTurnProfile.nextTurnHistory,
      blueprint: nextBlueprint,
      ledger: nextLedger,
    },
    prefixPreserved: prefixCheck.preserved,
    jevResult: finalizedJev,
    diag: buildDiag(
      diffSummary,
      postPart,
      slidingPinnedTurns.length,
      relocatedSealedTailCount,
      poolRes.nextPool,
      poolRes
    ),
    summary: {
      turnLabel: deltaText ? turnLabel : null,
      slidingWindow: isSlidingWindow,
      relocatedCount,
      refCount,
      ignoredCount,
      carriedCount: 0,
      pinnedSlidingTurns: slidingPinnedTurns.length,
      deltaTokens,
      windowTurns: threeTurnProfile.windowTurns,
      blueprintReusedCount: reusedDecisionsByIndex.size,
      jevEvaluatedCount: hunksNeedingJev.length,
      blueprintSlotCount: Object.keys(nextBlueprint.slots || {}).length,
      hoistedTailSlots,
      frozenMemorySlots,
      ...(dynamicFrozenSlots > 0 ? { dynamicFrozenSlots } : {}),
      ...(newlyDynamicFrozenCount > 0 ? { newlyDynamicFrozen: newlyDynamicFrozenCount } : {}),
      keptTailTokens: postPart.keptEstimatedTokens,
      refinedTightenedCount,
      refinedDroppedCount,
      jevCallsUsed,
    },
  };
}

  // ===== src/ui.js =====
const STYLE_ID = 'jevcache-ui-style';

const UI_CSS = `
:root {
  color-scheme: dark;
  --jc-bg: #0f1218;
  --jc-surface: #171c26;
  --jc-surface-2: #1f2633;
  --jc-border: #2c3547;
  --jc-text: #e6ebf5;
  --jc-muted: #98a4bc;
  --jc-accent: #5b8cff;
  --jc-accent-hover: #739dff;
  --jc-ok: #34d399;
  --jc-warn: #fbbf24;
  --jc-err: #f87171;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0; width: 100%; height: 100%;
  background: var(--jc-bg); color: var(--jc-text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
  font-size: 14px; line-height: 1.5;
}
.jc-shell {
  display: flex; flex-direction: column; height: 100%; max-width: 860px; margin: 0 auto;
}
.jc-header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid var(--jc-border); background: var(--jc-surface);
}
.jc-title-wrap { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.jc-title { font-size: 16px; font-weight: 700; margin: 0; }
.jc-badge {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: var(--jc-surface-2); border: 1px solid var(--jc-border); color: var(--jc-muted);
}
.jc-badge.on { border-color: rgba(52,211,153,.4); color: var(--jc-ok); }
.jc-badge.off { border-color: rgba(248,113,113,.4); color: var(--jc-err); }
.jc-header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.jc-tabs {
  display: flex; gap: 4px; padding: 10px 18px 0;
  border-bottom: 1px solid var(--jc-border); background: var(--jc-surface);
}
.jc-tab {
  border: none; background: transparent; color: var(--jc-muted);
  padding: 8px 14px; cursor: pointer; font-weight: 600; font-size: 13px;
  border-bottom: 2px solid transparent;
}
.jc-tab.active { color: var(--jc-text); border-bottom-color: var(--jc-accent); }
.jc-body { flex: 1; overflow-y: auto; padding: 16px 18px 28px; display: flex; flex-direction: column; gap: 14px; }
.jc-card {
  background: var(--jc-surface); border: 1px solid var(--jc-border);
  border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px;
}
.jc-card h2 { font-size: 14px; margin: 0; font-weight: 700; }
.jc-help { font-size: 12px; color: var(--jc-muted); margin: 0; }
.jc-help.warn { color: var(--jc-warn); }
.jc-help.ok { color: var(--jc-ok); }
.jc-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.jc-preset-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.jc-preset-label { font-size: 11.5px; color: var(--jc-muted); font-weight: 600; }
.jc-field { display: flex; flex-direction: column; gap: 5px; flex: 1; min-width: 180px; }
.jc-field label { font-size: 12px; font-weight: 600; color: var(--jc-muted); }
.jc-input, .jc-select {
  width: 100%; background: var(--jc-surface-2); color: var(--jc-text);
  border: 1px solid var(--jc-border); border-radius: 7px; padding: 8px 10px; font-size: 13px;
}
.jc-input:focus, .jc-select:focus { outline: none; border-color: var(--jc-accent); }
.jc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.jc-hidden { display: none !important; }
.jc-btn {
  border: 1px solid var(--jc-border); background: var(--jc-surface-2); color: var(--jc-text);
  border-radius: 7px; padding: 7px 12px; font-size: 13px; font-weight: 600; cursor: pointer;
}
.jc-btn.small { padding: 4px 9px; font-size: 11.5px; border-radius: 6px; }
.jc-btn:hover { border-color: var(--jc-accent); }
.jc-btn.primary { background: var(--jc-accent); border-color: var(--jc-accent); color: #fff; }
.jc-btn.primary:hover { background: var(--jc-accent-hover); }
.jc-btn.danger { border-color: rgba(248,113,113,.45); color: var(--jc-err); }
.jc-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.jc-status {
  padding: 9px 12px; border-radius: 8px; font-size: 12.5px;
  background: var(--jc-surface-2); border: 1px solid var(--jc-border);
}
.jc-status.ok { border-color: rgba(52,211,153,.45); color: var(--jc-ok); }
.jc-status.err { border-color: rgba(248,113,113,.45); color: var(--jc-err); }
.jc-status.warn { border-color: rgba(251,191,36,.45); color: var(--jc-warn); }
.jc-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.jc-kpi {
  background: var(--jc-surface-2); border: 1px solid var(--jc-border);
  border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px;
}
.jc-kpi-label { font-size: 11.5px; color: var(--jc-muted); }
.jc-kpi-val { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; }
.jc-kpi-sub { font-size: 11px; color: var(--jc-muted); }
.jc-log-list { display: flex; flex-direction: column; gap: 6px; }
.jc-log-item {
  background: var(--jc-surface-2); border: 1px solid var(--jc-border);
  border-radius: 7px; padding: 8px 10px; font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap; word-break: break-word;
}
.jc-log-head { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 4px; color: var(--jc-muted); }
.jc-log-sev-error { color: var(--jc-err); font-weight: 700; }
.jc-log-sev-warn { color: var(--jc-warn); font-weight: 700; }
.jc-log-sev-info { color: var(--jc-ok); font-weight: 700; }
.jc-check { display: flex; align-items: center; gap: 8px; cursor: pointer; font-weight: 600; font-size: 13px; }
details.jc-details { border-top: 1px solid var(--jc-border); padding-top: 10px; }
details.jc-details summary { cursor: pointer; font-size: 12.5px; color: var(--jc-muted); font-weight: 600; }
`;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'type') node.type = v;
    else if (k === 'value') node.value = String(v);
    else if (k === 'placeholder') node.placeholder = String(v);
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'step' || k === 'min' || k === 'max') node.setAttribute(k, String(v));
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v != null) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatUsd(usd) {
  const n = Number(usd || 0);
  if (!Number.isFinite(n) || n <= 0) return '$0.000000';
  return `$${n.toFixed(6)}`;
}

/**
 * @param {ReturnType<import('./main.js').createJevcacheController>} controller
 */
function createSettingsUI(controller) {
  let activeTab = 'settings';
  let statusBanner = null; // { tone: 'ok'|'err'|'warn'|'', text: string }
  let testingConnection = false;
  let showKey = false;
  let uiProvider = null;
  let uiCustomUrlDraft = null;
  let uiCustomModelDraft = null;
  const uiKeyDrafts = {};

  function ensureStyles() {
    if (typeof document === 'undefined') return;
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = UI_CSS;
      document.head.appendChild(style);
    }
  }

  function setStatus(tone, text) {
    statusBanner = text ? { tone, text } : null;
  }

  async function render() {
    if (typeof document === 'undefined' || !document.body) return;
    ensureStyles();

    const [
      settings,
      openrouterApiKey,
      typesafeApiKey,
      customApiKey,
      storageKind,
      stats,
      logs,
      currentScopeInfo,
    ] = await Promise.all([
      controller.getSettings(),
      controller.getApiKey('openrouter'),
      controller.getApiKey('typesafe'),
      controller.getApiKey('custom'),
      controller.getLocalStorageKind(),
      controller.getStats(),
      controller.getLogs(),
      controller.getCurrentScopeSummary(),
    ]);
    const apiKeys = {
      openrouter: openrouterApiKey,
      typesafe: typesafeApiKey,
      custom: customApiKey,
    };
    const activeProvider = resolveApiProvider(settings);
    const activeProviderBadge =
      activeProvider === 'typesafe'
        ? 'TypeSafe'
        : activeProvider === 'custom'
          ? 'Custom'
          : 'OpenRouter';
    const activeModelBadge = resolveModelSlug(settings) || '모델 미설정';

    document.body.textContent = '';

    const shell = el('div', { className: 'jc-shell' });

    // Header
    const header = el('header', { className: 'jc-header' }, [
      el('div', { className: 'jc-title-wrap' }, [
        el('h1', { className: 'jc-title', text: `${DISPLAY_NAME} v${VERSION}` }),
        el('span', {
          className: `jc-badge ${settings.enabled ? 'on' : 'off'}`,
          text: settings.enabled ? '활성' : '비활성',
        }),
        el('span', {
          className: 'jc-badge',
          text: `${activeProviderBadge} · ${activeModelBadge}`,
        }),
      ]),
      el('div', { className: 'jc-header-actions' }, [
        el('button', {
          className: 'jc-btn',
          type: 'button',
          text: '기준점 초기화',
          onClick: async () => {
            const res = await controller.manualResetCurrentScope();
            setStatus('ok', `현재 채팅(${res.scopeKey})의 캐시 기준점을 초기화했습니다.`);
            await render();
          },
        }),
        el('button', {
          className: 'jc-btn',
          type: 'button',
          text: '닫기',
          onClick: async () => {
            await controller.closePanel();
          },
        }),
      ]),
    ]);
    shell.appendChild(header);

    // Tabs
    const tabs = el('nav', { className: 'jc-tabs' }, [
      el('button', {
        className: `jc-tab ${activeTab === 'settings' ? 'active' : ''}`,
        type: 'button',
        text: '설정',
        onClick: async () => {
          activeTab = 'settings';
          await render();
        },
      }),
      el('button', {
        className: `jc-tab ${activeTab === 'stats' ? 'active' : ''}`,
        type: 'button',
        text: `통계 (${stats.jevCalls})`,
        onClick: async () => {
          activeTab = 'stats';
          await render();
        },
      }),
      el('button', {
        className: `jc-tab ${activeTab === 'logs' ? 'active' : ''}`,
        type: 'button',
        text: `진단 로그 (${logs.length})`,
        onClick: async () => {
          activeTab = 'logs';
          await render();
        },
      }),
    ]);
    shell.appendChild(tabs);

    const body = el('main', { className: 'jc-body' });

    if (storageKind === 'memory') {
      body.appendChild(
        el('div', {
          className: 'jc-status warn',
          text: '주의: 영구 로컬 저장소(getLocalPluginStorage / safeLocalStorage)를 사용할 수 없어 메모리 임시 저장소로 동작 중입니다. API 키와 채팅 캐시 스냅샷은 페이지 새로고침 또는 RisuAI 재시작 시 초기화됩니다.',
        })
      );
    }

    if (statusBanner) {
      body.appendChild(
        el('div', {
          className: `jc-status ${statusBanner.tone || ''}`,
          text: statusBanner.text,
        })
      );
    }

    if (activeTab === 'settings') {
      body.appendChild(buildSettingsTab(settings, apiKeys, storageKind, currentScopeInfo));
    } else if (activeTab === 'stats') {
      body.appendChild(buildStatsTab(stats));
    } else {
      body.appendChild(buildLogsTab(logs));
    }

    shell.appendChild(body);
    document.body.appendChild(shell);
  }

  function getProviderMeta(provider) {
    if (provider === 'typesafe') {
      return {
        label: 'TypeSafe 공식 API',
        keyLabel: 'TypeSafe API Key',
        keyPlaceholder: 'sk-... (TypeSafe Console API Key)',
        endpoint: TYPESAFE_SYSTEMONE_URL,
        defaultModel: getDefaultModelForProvider('typesafe'),
        pinnedPlaceholder: '예: jev-1.14.0 또는 jev-preview (비워두면 jev-latest)',
        saveButtonText: '키 저장',
      };
    }
    if (provider === 'custom') {
      return {
        label: '커스텀 API',
        keyLabel: 'API Key (선택 · 로컬 Ollama는 비워도 됨)',
        keyPlaceholder: 'Ollama Cloud 키 또는 Bearer 토큰 (로컬은 비움)',
        endpoint: '',
        defaultModel: '',
        pinnedPlaceholder: '',
        saveButtonText: '연결·키 저장',
      };
    }
    return {
      label: 'OpenRouter',
      keyLabel: 'OpenRouter API Key',
      keyPlaceholder: 'sk-or-v1-...',
      endpoint: OPENROUTER_DECISIONS_URL,
      defaultModel: getDefaultModelForProvider('openrouter'),
      pinnedPlaceholder: '예: typesafe/jev-1.14 (비워두면 ~typesafe/jev-latest)',
      saveButtonText: '키 저장',
    };
  }

  function buildSettingsTab(settings, apiKeys, storageKind, currentScopeInfo) {
    const frag = document.createDocumentFragment();
    const selectedProvider = uiProvider || resolveApiProvider(settings);
    const draft = {
      ...settings,
      apiProvider: selectedProvider,
      customApiUrl: uiCustomUrlDraft !== null ? uiCustomUrlDraft : settings.customApiUrl || '',
      customModel: uiCustomModelDraft !== null ? uiCustomModelDraft : settings.customModel || '',
    };
    const getKeyValue = (provider) =>
      Object.prototype.hasOwnProperty.call(uiKeyDrafts, provider)
        ? uiKeyDrafts[provider]
        : apiKeys?.[provider] || '';

    const initialMeta = getProviderMeta(draft.apiProvider);

    const formatKeyHelp = (provider) => {
      const keySummary = `OpenRouter(${maskApiKeyPreview(apiKeys?.openrouter)}) / TypeSafe(${maskApiKeyPreview(apiKeys?.typesafe)}) / Custom(${maskApiKeyPreview(apiKeys?.custom)})`;
      if (provider === 'custom') {
        return `System One 호환 엔드포인트(POST /v1/systemone)를 직접 연결합니다. Ollama 로컬(clef / clef-flash)은 API 키 없이 동작하며, Ollama 클라우드(ollama.com)나 사설 게이트웨이는 필요 시 키를 입력하세요. 키는 기기 로컬 저장소(${storageKind})에만 저장됩니다. · 등록 상태: ${keySummary}`;
      }
      const meta = getProviderMeta(provider);
      return `API 키는 공급자별로 기기 로컬 저장소(${storageKind})에만 분리 저장되며 세이브/동기화에 포함되지 않고 로그에서 자동 마스킹됩니다. 엔드포인트: ${meta.endpoint} · 등록 상태: ${keySummary}`;
    };

    const updateResolvedUrlHint = (rawUrl, hintNode) => {
      const trimmed = String(rawUrl || '').trim();
      if (!trimmed) {
        hintNode.className = 'jc-help';
        hintNode.textContent =
          '호스트만 입력해도 /v1/systemone 경로가 자동 보완됩니다. 예: http://localhost:11434 또는 https://ollama.com';
        return;
      }
      const normalized = normalizeCustomApiUrl(trimmed);
      if (!normalized) {
        hintNode.className = 'jc-help warn';
        hintNode.textContent =
          '유효한 http:// 또는 https:// URL을 입력하세요. (예: http://localhost:11434/v1/systemone)';
      } else {
        hintNode.className = 'jc-help ok';
        hintNode.textContent = `실제 요청 URL: ${normalized}`;
      }
    };

    // 1. API Provider, Key & Decision Model
    const keyHelp = el('p', {
      className: 'jc-help',
      text: formatKeyHelp(draft.apiProvider),
    });

    const keyLabel = el('label', { text: initialMeta.keyLabel });
    const keyInput = el('input', {
      className: 'jc-input',
      type: showKey ? 'text' : 'password',
      value: getKeyValue(draft.apiProvider),
      placeholder: initialMeta.keyPlaceholder,
      onInput: (e) => {
        uiKeyDrafts[draft.apiProvider] = e.target.value;
      },
    });

    const resolvedUrlHint = el('p', { className: 'jc-help' });
    updateResolvedUrlHint(draft.customApiUrl, resolvedUrlHint);

    const customUrlInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: draft.customApiUrl,
      placeholder: 'http://localhost:11434/v1/systemone 또는 https://ollama.com/v1/systemone',
      onInput: (e) => {
        draft.customApiUrl = e.target.value;
        uiCustomUrlDraft = e.target.value;
        updateResolvedUrlHint(e.target.value, resolvedUrlHint);
      },
    });

    const customModelInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: draft.customModel,
      placeholder: '예: clef-flash, clef, clef:cloud, nimble, tev1',
      onInput: (e) => {
        draft.customModel = e.target.value;
        uiCustomModelDraft = e.target.value;
      },
    });

    const customSection = el(
      'div',
      {
        className: draft.apiProvider === 'custom' ? '' : 'jc-hidden',
        style: 'display: flex; flex-direction: column; gap: 10px;',
      },
      [
        el('div', { className: 'jc-preset-row' }, [
          el('span', { className: 'jc-preset-label', text: '빠른 프리셋:' }),
          ...CUSTOM_PROVIDER_PRESETS.map((preset) =>
            el('button', {
              className: 'jc-btn small',
              type: 'button',
              text: preset.label,
              onClick: () => {
                draft.customApiUrl = preset.url;
                draft.customModel = preset.model;
                uiCustomUrlDraft = preset.url;
                uiCustomModelDraft = preset.model;
                customUrlInput.value = preset.url;
                customModelInput.value = preset.model;
                if (!preset.requiresKey) {
                  uiKeyDrafts.custom = '';
                  keyInput.value = '';
                }
                updateResolvedUrlHint(preset.url, resolvedUrlHint);
              },
            })
          ),
        ]),
        el('div', { className: 'jc-grid' }, [
          el('div', { className: 'jc-field' }, [
            el('label', { text: '커스텀 엔드포인트 URL (System One 호환)' }),
            customUrlInput,
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '판단 모델명 (필수)' }),
            customModelInput,
          ]),
        ]),
        resolvedUrlHint,
      ]
    );

    const defaultModelInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: initialMeta.defaultModel,
      disabled: true,
    });

    const pinnedModelInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: draft.pinnedModel,
      placeholder: initialMeta.pinnedPlaceholder,
      onInput: (e) => {
        draft.pinnedModel = e.target.value;
      },
    });

    const standardModelSection = el(
      'div',
      { className: `jc-grid ${draft.apiProvider === 'custom' ? 'jc-hidden' : ''}` },
      [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '자동 등록 기본 모델 (읽기 전용)' }),
          defaultModelInput,
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '모델 버전 고정 (선택 · 비우면 최신 자동 추적)' }),
          pinnedModelInput,
        ]),
      ]
    );

    const saveKeyBtn = el('button', {
      className: 'jc-btn primary',
      type: 'button',
      text: initialMeta.saveButtonText,
      onClick: async () => {
        const targetProvider = draft.apiProvider;
        const meta = getProviderMeta(targetProvider);
        if (targetProvider === 'custom') {
          const normalizedUrl = normalizeCustomApiUrl(draft.customApiUrl);
          if (!normalizedUrl) {
            setStatus('err', '커스텀 API URL이 비어 있거나 올바르지 않습니다. (http:// 또는 https://)');
            await render();
            return;
          }
          if (!String(draft.customModel || '').trim()) {
            setStatus('err', '커스텀 판단 모델명을 입력해 주세요. (예: clef-flash 또는 clef)');
            await render();
            return;
          }
        }
        await controller.saveApiKey(keyInput.value, targetProvider);
        delete uiKeyDrafts[targetProvider];
        uiProvider = targetProvider;
        if (targetProvider === 'custom') {
          await controller.saveSettings({
            ...settings,
            apiProvider: 'custom',
            customApiUrl: draft.customApiUrl.trim(),
            customModel: draft.customModel.trim(),
          });
          uiCustomUrlDraft = null;
          uiCustomModelDraft = null;
          setStatus(
            'ok',
            `커스텀 API(${draft.customModel.trim()} · ${normalizeCustomApiUrl(draft.customApiUrl)}) 설정을 저장했습니다.${keyInput.value.trim() ? ' (API 키 포함)' : ' (무인증 모드)'}`
          );
        } else {
          if (targetProvider !== resolveApiProvider(settings)) {
            await controller.saveSettings({ ...settings, apiProvider: targetProvider });
          }
          setStatus(
            'ok',
            keyInput.value.trim()
              ? `${meta.label} 키를 기기 로컬 저장소에 저장했습니다.`
              : `저장된 ${meta.label} 키를 삭제했습니다.`
          );
        }
        await render();
      },
    });

    const providerSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          uiKeyDrafts[draft.apiProvider] = keyInput.value;
          const nextVal = e.target.value;
          draft.apiProvider =
            nextVal === 'typesafe' ? 'typesafe' : nextVal === 'custom' ? 'custom' : 'openrouter';
          uiProvider = draft.apiProvider;
          const meta = getProviderMeta(draft.apiProvider);
          keyLabel.textContent = meta.keyLabel;
          keyInput.placeholder = meta.keyPlaceholder;
          keyInput.value = getKeyValue(draft.apiProvider);
          keyHelp.textContent = formatKeyHelp(draft.apiProvider);
          saveKeyBtn.textContent = meta.saveButtonText;
          if (draft.apiProvider === 'custom') {
            customSection.classList.remove('jc-hidden');
            standardModelSection.classList.add('jc-hidden');
            updateResolvedUrlHint(draft.customApiUrl, resolvedUrlHint);
          } else {
            customSection.classList.add('jc-hidden');
            standardModelSection.classList.remove('jc-hidden');
            defaultModelInput.value = meta.defaultModel;
            pinnedModelInput.placeholder = meta.pinnedPlaceholder;
          }
        },
      },
      [
        el('option', {
          value: 'openrouter',
          text: `OpenRouter (${OPENROUTER_DECISIONS_URL})`,
        }),
        el('option', {
          value: 'typesafe',
          text: `TypeSafe 공식 API (${TYPESAFE_SYSTEMONE_URL})`,
        }),
        el('option', {
          value: 'custom',
          text: '커스텀 API (Ollama Clef 등 System One 호환)',
        }),
      ]
    );
    providerSelect.value = draft.apiProvider;

    const privacyNotice = el('div', { className: 'jc-status' }, [
      el('div', {
        style: 'font-weight: 700; margin-bottom: 4px;',
        text: '데이터 전송 및 로컬 저장 안내',
      }),
      el('p', {
        className: 'jc-help',
        text: '• 외부 전송 범위: 변경이 감지된 프리픽스 diff 발췌(앞뒤 소량 문맥 포함)와 후미 레이아웃/다듬기 대상 카드 미리보기(maxStateBytes 한도 내)가 선택한 판정 공급자(OpenRouter · TypeSafe · 커스텀 API)로 전송됩니다. 멀티모달 이미지는 전송되지 않습니다.',
      }),
      el('p', {
        className: 'jc-help',
        text: '• 로컬 저장 및 보존: API 키와 채팅별 스냅샷(최근 30개 채팅 LRU)은 기기 로컬 저장소에만 보관되며 세이브 동기화에 포함되지 않습니다. 진단 로그(최근 80건, 민감정보 자동 마스킹)는 설정에서 비활성화하거나 진단 로그 탭에서 즉시 삭제할 수 있습니다.',
      }),
    ]);

    const apiCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '1. API 공급자 · 키 & 판단 모델' }),
      keyHelp,
      privacyNotice,
      el('div', { className: 'jc-grid' }, [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '판단 API 공급자' }),
          providerSelect,
        ]),
        el('div', { className: 'jc-field' }, [keyLabel, keyInput]),
      ]),
      customSection,
      el('div', { className: 'jc-row' }, [
        el('div', { className: 'jc-header-actions' }, [
          saveKeyBtn,
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: showKey ? '숨기기' : '보기',
            onClick: async () => {
              uiKeyDrafts[draft.apiProvider] = keyInput.value;
              uiProvider = draft.apiProvider;
              showKey = !showKey;
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            disabled: testingConnection,
            text: testingConnection ? '테스트 중…' : '연결 테스트',
            onClick: async () => {
              const targetProvider = draft.apiProvider;
              const meta = getProviderMeta(targetProvider);
              uiKeyDrafts[targetProvider] = keyInput.value;
              uiProvider = targetProvider;
              if (targetProvider === 'custom') {
                uiCustomUrlDraft = draft.customApiUrl;
                uiCustomModelDraft = draft.customModel;
              }
              testingConnection = true;
              setStatus('', `${meta.label} 연결을 확인하고 있습니다…`);
              await render();
              try {
                const keyToTest =
                  targetProvider === 'custom'
                    ? keyInput.value.trim()
                    : keyInput.value.trim() || apiKeys?.[targetProvider] || '';
                const res = await controller.testConnection(keyToTest, {
                  apiProvider: targetProvider,
                  pinnedModel: draft.pinnedModel,
                  customApiUrl: draft.customApiUrl,
                  customModel: draft.customModel,
                });
                if (res.ok) {
                  const costOrTok =
                    targetProvider === 'custom' && !(res.usage?.costUsd > 0)
                      ? `입력 ${res.usage?.inputTokens || 0} tok`
                      : `비용: ${formatUsd(res.usage?.costUsd)}`;
                  setStatus(
                    'ok',
                    `${meta.label} 연결 성공 · 모델: ${res.resolvedModel} · 지연: ${res.latencyMs}ms · ${costOrTok}`
                  );
                } else {
                  setStatus('err', `${meta.label} 연결 실패 (${res.reason}): ${res.error}`);
                }
              } finally {
                testingConnection = false;
                await render();
              }
            },
          }),
        ]),
      ]),
      standardModelSection,
    ]);
    frag.appendChild(apiCard);

    // 2. Prompt Rebuild Settings
    const enabledCheck = el('input', {
      type: 'checkbox',
      checked: draft.enabled,
      onChange: (e) => {
        draft.enabled = e.target.checked;
      },
    });
    const loreHintCheck = el('input', {
      type: 'checkbox',
      checked: draft.useLorebookHints,
      onChange: (e) => {
        draft.useLorebookHints = e.target.checked;
      },
    });
    const dynamicLorebookCheck = el('input', {
      type: 'checkbox',
      checked: draft.dynamicLorebookIsolation !== false,
      onChange: (e) => {
        draft.dynamicLorebookIsolation = e.target.checked;
      },
    });
    const lorebookPoolCheck = el('input', {
      type: 'checkbox',
      checked: draft.lorebookPoolEnabled !== false,
      onChange: (e) => {
        draft.lorebookPoolEnabled = e.target.checked;
      },
    });
    const blueprintCheck = el('input', {
      type: 'checkbox',
      checked: draft.blueprintReuseEnabled,
      onChange: (e) => {
        draft.blueprintReuseEnabled = e.target.checked;
      },
    });

    const insertSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          draft.insertPosition = e.target.value;
        },
      },
      [
        el('option', { value: 'before_last_user', text: '최신 사용자 입력 직전 (별도 참고 블럭 · 권장)' }),
        el('option', { value: 'after_last_user', text: '최신 사용자 입력 직후 (별도 참고 블럭)' }),
        el('option', { value: 'append_last_user', text: '최신 사용자 메시지 본문 말미에 합치기' }),
      ]
    );
    insertSelect.value = draft.insertPosition;

    const promotionSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          draft.preChatSystemPromotion = e.target.value;
        },
      },
      [
        el('option', {
          value: 'smart',
          text: '스마트 승격 — 대화쌍 외 정적·로어북 user 블럭을 system으로 (권장)',
        }),
        el('option', {
          value: 'all_prechat',
          text: '전체 preChat user 승격 (OOC 대화쌍 포함)',
        }),
        el('option', {
          value: 'off',
          text: '끄기 (프리셋 원본 Role 그대로 유지)',
        }),
      ]
    );
    promotionSelect.value = draft.preChatSystemPromotion || 'smart';

    const hoistCheck = el('input', {
      type: 'checkbox',
      checked: draft.hoistSystemPreChat !== false,
      onChange: (e) => {
        draft.hoistSystemPreChat = e.target.checked;
      },
    });

    const tailOptCheck = el('input', {
      type: 'checkbox',
      checked: draft.tailOptimizationEnabled !== false,
      onChange: (e) => {
        draft.tailOptimizationEnabled = e.target.checked;
      },
    });

    const adaptiveRefineCheck = el('input', {
      type: 'checkbox',
      checked: draft.adaptiveTailRefinement !== false,
      onChange: (e) => {
        draft.adaptiveTailRefinement = e.target.checked;
      },
    });

    const debugLoggingCheck = el('input', {
      type: 'checkbox',
      checked: draft.debugLogging !== false,
      onChange: (e) => {
        draft.debugLogging = e.target.checked;
      },
    });

    const maxCallsSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          draft.maxJevCallsPerTurn = Number(e.target.value) || 3;
        },
      },
      [
        el('option', { value: '3', text: '최대 3회 (배치 설계 + 디프 판정 + 비대 꼬리 정제 · 권장)' }),
        el('option', { value: '2', text: '최대 2회 (배치 설계 + 디프 판정)' }),
        el('option', { value: '1', text: '최대 1회 (최소 지연 · 기본 디프 판정 우선)' }),
      ]
    );
    maxCallsSelect.value = String(draft.maxJevCallsPerTurn || 3);

    const rebuildCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '2. 송신 전문 재구성 설정' }),
      el('label', { className: 'jc-check' }, [enabledCheck, 'Jevcache 활성화 (메인 모델 요청 캐싱 최적화)']),
      el('label', { className: 'jc-check' }, [
        blueprintCheck,
        '3턴 변동 청사진 학습·재사용 (확정된 상습 변동 슬롯은 Jev 호출 0회)',
      ]),
      el('label', { className: 'jc-check' }, [loreHintCheck, '활성 로어북 이름 힌트 수집 (출처 라벨 정확도 향상)']),
      el('label', { className: 'jc-check' }, [
        dynamicLorebookCheck,
        '동적 로어북 3계층 격리 (비활성 로어북 물리 제거 · Jev 호출 0회 · 권장)',
      ]),
      el('label', { className: 'jc-check' }, [
        lorebookPoolCheck,
        '대형 반복 로어북 참조 풀 동결 (2회차 정적 활성 시 참조 ID로 축약)',
      ]),
      el('label', { className: 'jc-check' }, [
        debugLoggingCheck,
        '진단 로그 기록 (최근 80건 마스킹 저장 · 끄면 요청/초기화/연결 테스트 로그 미기록)',
      ]),
      el('div', { className: 'jc-field' }, [
        el('label', { text: '변경 자료 블럭 삽입 위치' }),
        insertSelect,
      ]),
      el('div', { className: 'jc-field', style: 'margin-top: 10px;' }, [
        el('label', { text: '동결 프리픽스 Role 정규화 (systemInstruction 캐시 극대화)' }),
        promotionSelect,
        el('label', { className: 'jc-check', style: 'margin-top: 8px;' }, [
          hoistCheck,
          'preChat system 블럭을 최상단(#1)으로 모으기 (후처리 Role 되돌림 방지 · 권장)',
        ]),
        el('p', {
          className: 'jc-help',
          style: 'margin-top: 4px;',
          text: '프리셋 순서에 관계없이 대화 앞쪽(preChat)의 대형 세계관·로어북·압축 기록을 최상단 연속 system 구간으로 모아 프록시/Gemini systemInstruction 캐시(체크포인트 #1) 적중률을 극대화합니다. OOC 대화쌍·멀티모달 이미지·예시 대화·실제 채팅은 건드리지 않습니다.',
        }),
      ]),
      el('div', { className: 'jc-field', style: 'margin-top: 12px;' }, [
        el('label', { text: '후미 꼬리 최적화 & 다단계 Jev 파이프라인 (체크포인트 #2 데드존 돌파)' }),
        el('label', { className: 'jc-check', style: 'margin-top: 6px;' }, [
          tailOptCheck,
          '후미 블럭 Jev 자동 배치 최적화 (고정 후미 카드 승격 · 장기기억 동결/델타 분리 · 권장)',
        ]),
        el('label', { className: 'jc-check', style: 'margin-top: 4px;' }, [
          adaptiveRefineCheck,
          '적응형 델타 정제 패스 (꼬리 비대 시 자동 축약 · 장기기억은 절대 삭제 금지)',
        ]),
        el('div', { className: 'jc-field', style: 'margin-top: 8px;' }, [
          el('label', { text: '턴당 최대 Jev 호출 수 (1~3회)' }),
          maxCallsSelect,
        ]),
        el('p', {
          className: 'jc-help',
          style: 'margin-top: 4px;',
          text: '대화 뒤에 붙어 밀려나는 정적 카드와 대형 장기기억을 Jev 1차 판정으로 동결 프리픽스에 안전하게 배치하고, 매 턴 새로 추가된 기억 단락만 꼬리 델타로 분리해 암시적 캐시 체크포인트 #2(2,049토큰 데드존) 적중률을 끌어올립니다. 장기기억 내용은 용량이 커져도 삭제하지 않고 원문을 보존합니다.',
        }),
      ]),
    ]);
    frag.appendChild(rebuildCard);

    // 3. Auto Epoch Reset & Break-Even Controls
    const tailPlanSummaryLine =
      currentScopeInfo &&
      ((currentScopeInfo.hoistedTailSlots || 0) > 0 || (currentScopeInfo.frozenMemorySlots || 0) > 0)
        ? `후미 배치 최적화 활성: 고정 후미 카드 승격 ${currentScopeInfo.hoistedTailSlots || 0}개 · 장기기억 동결/델타 분리 ${currentScopeInfo.frozenMemorySlots || 0}개`
        : null;

    const lorebookPoolSummaryLine =
      currentScopeInfo && (currentScopeInfo.lorebookPoolEntries || 0) > 0
        ? `동적 로어북 참조 풀: ${currentScopeInfo.lorebookPoolEntries}개 동결 · 약 ${(currentScopeInfo.lorebookPoolTokens || 0).toLocaleString()} 토큰`
        : null;

    const blueprintSummaryLine =
      currentScopeInfo && currentScopeInfo.blueprintSlotCount > 0
        ? `학습된 청사진 슬롯 ${currentScopeInfo.blueprintSlotCount}개 (관측 ${currentScopeInfo.turnsTracked}턴): ` +
          currentScopeInfo.blueprintSlots
            .map(
              (s) =>
                `${s.positionLabel}→${s.action === 'ignore_keep_frozen' ? '무시' : s.boundaryLevel}(${s.learnedFromTurns >= 3 ? `확정·재사용 ${s.hitCount}회` : `${s.learnedFromTurns}/3턴 학습중`})`
            )
            .join(' · ')
        : null;

    const rebaseCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '3. 자동 리베이스(Epoch Reset) 손익분기 제어' }),
      el('p', {
        className: 'jc-help',
        text: currentScopeInfo
          ? `현재 채팅(${currentScopeInfo.scopeKey}): 동결 ${currentScopeInfo.frozenTurnCount}턴 · 누적 델타 약 ${currentScopeInfo.totalDeltaTokens.toLocaleString()} 토큰`
          : '현재 채팅에 저장된 캐시 기준점이 아직 없습니다 (다음 전송 시 자동 생성).',
      }),
      tailPlanSummaryLine ? el('p', { className: 'jc-help', text: tailPlanSummaryLine }) : null,
      lorebookPoolSummaryLine ? el('p', { className: 'jc-help', text: lorebookPoolSummaryLine }) : null,
      blueprintSummaryLine ? el('p', { className: 'jc-help', text: blueprintSummaryLine }) : null,
      el('div', { className: 'jc-grid' }, [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '프리픽스 변경 비율 상한 (%)' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 5,
            max: 95,
            step: 5,
            value: Math.round(draft.maxChangeRatio * 100),
            onInput: (e) => {
              draft.maxChangeRatio = Number(e.target.value) / 100;
            },
          }),
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '누적 델타 토큰 상한' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 500,
            max: 200000,
            step: 500,
            value: draft.maxDeltaTokens,
            onInput: (e) => {
              draft.maxDeltaTokens = Number(e.target.value);
            },
          }),
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '최대 연속 동결 턴 수' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 1,
            max: 200,
            step: 1,
            value: draft.maxFrozenTurns,
            onInput: (e) => {
              draft.maxFrozenTurns = Number(e.target.value);
            },
          }),
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '비활성 TTL 만료 리베이스 (초 · 0=끔)' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 0,
            max: 86400,
            step: 60,
            value: draft.implicitTtlSeconds,
            onInput: (e) => {
              draft.implicitTtlSeconds = Number(e.target.value);
            },
          }),
        ]),
      ]),
      el('details', { className: 'jc-details' }, [
        el('summary', { text: '고급 설정 (판단 모델 타임아웃 및 신뢰도 임계값)' }),
        el('div', { className: 'jc-grid', style: 'margin-top: 10px;' }, [
          el('div', { className: 'jc-field' }, [
            el('label', { text: '요청 타임아웃 (ms · 로컬 Ollama는 6000~10000 권장)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1000,
              max: 30000,
              step: 500,
              value: draft.timeoutMs,
              onInput: (e) => {
                draft.timeoutMs = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: 'Action 신뢰도 임계값 (0.1~0.99)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 0.1,
              max: 0.99,
              step: 0.05,
              value: draft.actionConfidenceThreshold,
              onInput: (e) => {
                draft.actionConfidenceThreshold = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: 'Boundary 신뢰도 임계값 (0.1~0.99)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 0.1,
              max: 0.99,
              step: 0.05,
              value: draft.boundaryConfidenceThreshold,
              onInput: (e) => {
                draft.boundaryConfidenceThreshold = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '상충 경고 확률 임계값 (0.1~0.99)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 0.1,
              max: 0.99,
              step: 0.05,
              value: draft.contradictionWarningThreshold,
              onInput: (e) => {
                draft.contradictionWarningThreshold = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '로어북 풀 최소 토큰 (100~8000)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 100,
              max: 8000,
              step: 100,
              value: draft.lorebookPoolMinTokens ?? 400,
              onInput: (e) => {
                draft.lorebookPoolMinTokens = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '로어북 풀 최대 누적 토큰 (1000~100000)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1000,
              max: 100000,
              step: 1000,
              value: draft.maxLorebookPoolTokens ?? 12000,
              onInput: (e) => {
                draft.maxLorebookPoolTokens = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '로어북 풀 최대 항목 수 (1~100)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1,
              max: 100,
              step: 1,
              value: draft.maxLorebookPoolEntries ?? 24,
              onInput: (e) => {
                draft.maxLorebookPoolEntries = Number(e.target.value);
              },
            }),
          ]),
        ]),
      ]),
      el('div', { className: 'jc-row' }, [
        el('div', { className: 'jc-header-actions' }, [
          el('button', {
            className: 'jc-btn primary',
            type: 'button',
            text: '설정 저장',
            onClick: async () => {
              if (draft.apiProvider === 'custom') {
                if (!normalizeCustomApiUrl(draft.customApiUrl)) {
                  setStatus('err', '커스텀 API URL이 비어 있거나 올바르지 않습니다. (http:// 또는 https://)');
                  await render();
                  return;
                }
                if (!String(draft.customModel || '').trim()) {
                  setStatus('err', '커스텀 판단 모델명을 입력해 주세요. (예: clef-flash 또는 clef)');
                  await render();
                  return;
                }
              }
              await controller.saveSettings(draft);
              uiProvider = resolveApiProvider(draft);
              uiCustomUrlDraft = null;
              uiCustomModelDraft = null;
              setStatus('ok', '설정을 저장했습니다.');
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '기본값 복원',
            onClick: async () => {
              await controller.saveSettings(DEFAULT_SETTINGS);
              uiProvider = DEFAULT_SETTINGS.apiProvider;
              uiCustomUrlDraft = null;
              uiCustomModelDraft = null;
              setStatus('warn', '설정을 기본값으로 복원했습니다. (API 키는 유지됩니다)');
              await render();
            },
          }),
        ]),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '전체 채팅 기준점 초기화',
          onClick: async () => {
            await controller.clearAllScopes();
            setStatus('warn', '저장된 모든 채팅의 캐시 기준점을 초기화했습니다.');
            await render();
          },
        }),
      ]),
    ]);
    frag.appendChild(rebaseCard);

    return frag;
  }

  function buildStatsTab(stats) {
    const avgLatency =
      stats.jevCalls > 0 ? Math.round(stats.jevTotalLatencyMs / stats.jevCalls) : 0;
    const fastRate =
      stats.totalRequests > 0
        ? Math.round((stats.fastPathSkips / stats.totalRequests) * 100)
        : 0;
    const totalCostUsd = Number(stats.jevCostUsd || 0);
    const exactCostUsd = Number(stats.jevExactCostUsd || 0);
    const estimatedCostUsd = Number(stats.jevEstimatedCostUsd || 0);
    const unclassifiedCostUsd = Math.max(0, totalCostUsd - exactCostUsd - estimatedCostUsd);
    const hasUnclassified = unclassifiedCostUsd > 1e-9;
    const tokSummary = `입력 ${Number(stats.jevInputTokens || 0).toLocaleString()} tok`;
    let costBreakdown;
    if (hasUnclassified) {
      const parts = [];
      if (exactCostUsd > 0) parts.push(`실제 ${formatUsd(exactCostUsd)}`);
      if (estimatedCostUsd > 0) parts.push(`추정 ${formatUsd(estimatedCostUsd)}`);
      parts.push(`기존 미분류 ${formatUsd(unclassifiedCostUsd)}`);
      parts.push(tokSummary);
      costBreakdown = parts.join(' · ');
    } else if (estimatedCostUsd > 0) {
      costBreakdown = `실제 ${formatUsd(exactCostUsd)} · 추정 ${formatUsd(estimatedCostUsd)} · ${tokSummary}`;
    } else if (exactCostUsd > 0) {
      costBreakdown = `실제 청구액 기준 · ${tokSummary} · 출력 무료`;
    } else {
      costBreakdown = `${tokSummary} · 출력 무료`;
    }

    return el('section', { className: 'jc-card' }, [
      el('div', { className: 'jc-row' }, [
        el('h2', { text: 'Jev usage.cost 및 캐시 유지 통계' }),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '통계 초기화',
          onClick: async () => {
            await controller.resetStats();
            setStatus('warn', '통계를 초기화했습니다.');
            await render();
          },
        }),
      ]),
      el('div', { className: 'jc-kpi-grid' }, [
        el('div', { className: 'jc-kpi' }, [
          el('span', { className: 'jc-kpi-label', text: '누적 Jev 비용 (usage.cost)' }),
          el('span', { className: 'jc-kpi-val', text: formatUsd(stats.jevCostUsd) }),
          el('span', {
            className: 'jc-kpi-sub',
            text: costBreakdown,
          }),
        ]),
        el('div', { className: 'jc-kpi' }, [
          el('span', { className: 'jc-kpi-label', text: 'Jev 호출 / 오류' }),
          el('span', { className: 'jc-kpi-val', text: `${stats.jevCalls} / ${stats.jevErrors}` }),
          el('span', { className: 'jc-kpi-sub', text: `평균 지연 ${avgLatency}ms` }),
        ]),
        el('div', { className: 'jc-kpi' }, [
          el('span', { className: 'jc-kpi-label', text: 'Fast Path 스킵 (Jev 0회)' }),
          el('span', { className: 'jc-kpi-val', text: `${stats.fastPathSkips} (${fastRate}%)` }),
          el('span', { className: 'jc-kpi-sub', text: `전체 처리 요청 ${stats.totalRequests}회` }),
        ]),
        el('div', { className: 'jc-kpi' }, [
          el('span', { className: 'jc-kpi-label', text: '청사진 재사용 (Jev 0회)' }),
          el('span', { className: 'jc-kpi-val', text: `${stats.blueprintReuseHits || 0}회` }),
          el('span', { className: 'jc-kpi-sub', text: '3턴 학습 완료 슬롯 즉시 적용' }),
        ]),
        el('div', { className: 'jc-kpi' }, [
          el('span', { className: 'jc-kpi-label', text: '프리픽스 바이트 유지' }),
          el('span', { className: 'jc-kpi-val', text: `${stats.prefixKeptCount}회` }),
          el('span', {
            className: 'jc-kpi-sub',
            text: `자동 리베이스 ${stats.autoRebaseCount} · 수동 ${stats.manualRebaseCount}`,
          }),
        ]),
        el('div', { className: 'jc-kpi' }, [
          el('span', { className: 'jc-kpi-label', text: '재배치 블럭 / ref 중복 생략' }),
          el('span', {
            className: 'jc-kpi-val',
            text: `${stats.relocatedBlocksCount} / ${stats.refDeduplicatedCount}`,
          }),
          el('span', {
            className: 'jc-kpi-sub',
            text: stats.lastResolvedModel ? `최근 모델: ${stats.lastResolvedModel}` : '호출 이력 없음',
          }),
        ]),
      ]),
    ]);
  }

  function buildLogsTab(logs) {
    const list = el('div', { className: 'jc-log-list' });
    if (!logs || logs.length === 0) {
      list.appendChild(el('p', { className: 'jc-help', text: '기록된 진단 로그가 없습니다.' }));
    } else {
      for (const entry of logs) {
        const sevClass =
          entry.severity === 'error'
            ? 'jc-log-sev-error'
            : entry.severity === 'warn'
              ? 'jc-log-sev-warn'
              : 'jc-log-sev-info';
        list.appendChild(
          el('div', { className: 'jc-log-item' }, [
            el('div', { className: 'jc-log-head' }, [
              el('span', { className: sevClass, text: `[${entry.severity.toUpperCase()}] ${entry.event}` }),
              el('span', { text: entry.time }),
            ]),
            entry.details ? el('div', { text: JSON.stringify(entry.details) }) : null,
          ])
        );
      }
    }

    return el('section', { className: 'jc-card' }, [
      el('div', { className: 'jc-row' }, [
        el('h2', { text: '진단 로그 (민감정보 자동 마스킹 · 최근 80건)' }),
        el('div', { className: 'jc-header-actions' }, [
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '복사',
            onClick: async () => {
              const text = JSON.stringify(logs, null, 2);
              try {
                await navigator.clipboard.writeText(text);
                setStatus('ok', '마스킹된 로그를 클립보드에 복사했습니다.');
              } catch {
                setStatus('warn', '클립보드 권한이 없어 복사에 실패했습니다.');
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn danger',
            type: 'button',
            text: '비우기',
            onClick: async () => {
              await controller.clearLogs();
              setStatus('warn', '진단 로그를 비웠습니다.');
              await render();
            },
          }),
        ]),
      ]),
      el('p', {
        className: 'jc-help',
        text: '진단 로그는 요청 메타데이터·판정 요약만 기록하며 API 키와 Authorization 헤더를 자동 마스킹합니다. 원치 않으면 설정 탭의 진단 로그 옵션을 끌 수 있습니다.',
      }),
      list,
    ]);
  }

  return {
    render,
    setStatus,
  };
}

  // ===== src/main.js =====
function summarizeMessageShape(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let leadSys = 0;
  let leadSysChars = 0;
  while (leadSys < list.length && list[leadSys]?.role === 'system') {
    leadSysChars += String(list[leadSys]?.content || '').length;
    leadSys += 1;
  }
  const tail = list.slice(-6).map((m) => {
    const r = m?.role === 'system' ? 's' : m?.role === 'assistant' ? 'a' : 'u';
    const tok = estimateTokens(typeof m?.content === 'string' ? m.content : '');
    return `${r}:${tok}`;
  });
  return {
    len: list.length,
    leadSys,
    leadSysChars,
    tail,
  };
}

/**
 * @param {RisuaiApi | null | undefined} api
 * @param {{
 *   fetchFn?: Function | null,
 *   nowFn?: () => number,
 *   getHookOrder?: (() => any) | null,
 *   onManualReset?: (() => any) | null,
 *   onRequestCompleted?: (() => any) | null,
 * }} [options]
 */
function createJevcacheController(api, options = {}) {
  const storage = createStorage(api);
  const fetchFn = options.fetchFn || null;
  const nowFn = options.nowFn || (() => Date.now());
  const getHookOrder = typeof options.getHookOrder === 'function' ? options.getHookOrder : null;
  const onManualReset = typeof options.onManualReset === 'function' ? options.onManualReset : null;
  const onRequestCompleted =
    typeof options.onRequestCompleted === 'function' ? options.onRequestCompleted : null;

  // Short-lived in-memory replay cache so RisuAI's internal retry loop
  // (`while(true)` in request.ts) never triggers a duplicate Jev API call.
  const recentRawCache = new Map();
  // Per-scope FIFO execution queues, ordered admission chain, monotonic arrival seq, and
  // in-flight Promise deduplication (H6, H6-R1..R4).
  const scopeQueues = new Map();
  const activeScopeQueueCount = new Map();
  const lastAdmittedCacheKeyByScope = new Map();
  const inFlightByCacheKey = new Map();
  const lastCommittedSeqByScope = new Map();
  const knownScopeLiveIds = new Map();
  const knownScopeTurnFps = new Map();
  /** @type {Promise<void>} */
  let admissionChain = Promise.resolve();
  let nextArrivalSeq = 0;
  let configRevision = 0;

  const NON_CHAT_MEMOS_SET = new Set([
    'NewChat',
    'NewChatExample',
    'supaMemory',
    'supaPrompt',
    'hypaMemory',
    'inlay',
    'example',
  ]);

  function extractExplicitChatMemos(msgs) {
    const out = [];
    if (!Array.isArray(msgs)) return out;
    for (const m of msgs) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      if (typeof m.memo === 'string' && m.memo.trim() && !NON_CHAT_MEMOS_SET.has(m.memo)) {
        out.push(m.memo.trim());
      }
    }
    return out;
  }

  function extractMessageTextForScope(msg) {
    if (!msg || typeof msg !== 'object') return '';
    if (typeof msg.content === 'string' && msg.content.trim()) return msg.content.trim();
    if (Array.isArray(msg.content)) {
      const joined = msg.content
        .filter((p) => p && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (joined) return joined;
    }
    if (Array.isArray(msg.parts)) {
      const joined = msg.parts
        .filter((p) => p && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (joined) return joined;
    }
    return '';
  }

  function hasUsableStructuredPayload(msg) {
    if (!msg || typeof msg !== 'object') return false;
    return (
      hasMultimodal(msg) ||
      (Array.isArray(msg.content) && msg.content.length > 0) ||
      (Array.isArray(msg.parts) && msg.parts.length > 0)
    );
  }

  function extractIncomingChatTurns(msgs) {
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    let startIdx = -1;
    let lastMarkedIdx = -1;
    let markedCount = 0;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      if (
        m.memo === 'NewChat' ||
        (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')
      ) {
        startIdx = i + 1;
      }
      if (
        (m.role === 'user' || m.role === 'assistant') &&
        m.removable !== false &&
        !isJevcacheSyntheticMessage(m) &&
        !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
        !(typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) &&
        (m.removable === true || (typeof m.memo === 'string' && m.memo.trim().length > 0))
      ) {
        lastMarkedIdx = i;
        markedCount += 1;
      }
    }
    const hasExplicitMarker = lastMarkedIdx >= 0;
    // Only treat unmarked messages between `[Start a new chat]` and `lastMarkedIdx` as historical
    // chat turns in single-marker layouts (`markedCount === 1`) where an unmarked assistant turn
    // proves earlier dialogue exists (H6-R14), while preserving unmarked inline depth notes (e.g.
    // Depth-1 / Depth-2 user cards) via ordered store correspondence (H6-R17, H6-R21).
    let lastUnmarkedAssistantInWindowIdx = -1;
    if (markedCount === 1 && startIdx >= 0 && lastMarkedIdx > startIdx) {
      for (let i = startIdx; i < lastMarkedIdx; i++) {
        const m = msgs[i];
        if (!m || m.role !== 'assistant') continue;
        if (m.removable === false || isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
        const txt = extractMessageTextForScope(m);
        if (txt === CONTINUE_SENTINEL) continue;
        if (!txt && !hasUsableStructuredPayload(m)) continue;
        lastUnmarkedAssistantInWindowIdx = i;
      }
    }
    const fallbackStart = !hasExplicitMarker ? (startIdx >= 0 ? startIdx : 0) : -1;
    const turns = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      if (isJevcacheSyntheticMessage(m)) continue;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
      // Exclude explicit non-removable prompt/post cards (both user instructions and assistant prefills/cards, H6-R10 & H6-R13).
      if (m.removable === false) continue;
      const memo = typeof m.memo === 'string' && m.memo.trim() ? m.memo.trim() : '';
      const hasMemo = memo.length > 0;
      const isMarkedTurn = m.removable === true || hasMemo;
      const isHistoricalBetweenMarkerAndActive =
        markedCount === 1 &&
        lastUnmarkedAssistantInWindowIdx >= 0 &&
        i >= startIdx &&
        i <= lastUnmarkedAssistantInWindowIdx;
      const isFallbackTurn = !hasExplicitMarker && i >= fallbackStart;
      if (hasExplicitMarker && !isMarkedTurn && !isHistoricalBetweenMarkerAndActive) continue;
      const isChatTurn = isMarkedTurn || isHistoricalBetweenMarkerAndActive || isFallbackTurn;
      if (!isChatTurn) continue;
      const txt = extractMessageTextForScope(m);
      if (txt === CONTINUE_SENTINEL) continue;
      const hasStructured = hasUsableStructuredPayload(m);
      if (!txt && !hasStructured) continue;
      turns.push({
        memo,
        fp: txt ? `${m.role}\0${txt}` : '',
        mmFp: hasMultimodal(m) ? multimodalFingerprint(m) : '',
        role: m.role,
        removable: m.removable === true,
        hasMemo,
        inChatWindow: isHistoricalBetweenMarkerAndActive,
        fallbackTurn: isFallbackTurn,
        textlessStructured: !txt && hasStructured,
      });
    }
    return turns;
  }

  function extractStrictChatTurnFps(turns, scope = null) {
    return turns
      .filter((t) => {
        if (!t.fp) return false;
        if (t.removable || t.hasMemo) return true;
        // Never register shared unmarked preset cards or trailing assistant prefills into
        // cross-scope ownership fingerprints unless positively confirmed in the store (H6-R22, H6-R25).
        if (scope?.chatMeta) {
          return turnMatchesScopeStore(t, scope) === true;
        }
        return Boolean(t.inChatWindow || t.role === 'assistant');
      })
      .map((t) => t.fp);
  }

  function turnMatchesScopeStore(turn, scope) {
    const liveIds = scope?.liveChatMessageIds;
    const storeFps = scope?.chatMeta?.storeTurnFingerprints;
    if (turn.hasMemo && liveIds && liveIds.size > 0) {
      return liveIds.has(turn.memo);
    }
    if (turn.fp && storeFps && storeFps.size > 0) {
      return storeFps.has(turn.fp);
    }
    if (scope?.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      return false;
    }
    return null;
  }

  function turnMatchesSeqEntry(turn, entry) {
    if (!turn || !entry) return false;
    if (turn.hasMemo && entry.id) {
      return turn.memo === entry.id;
    }
    if (turn.fp && entry.fp) {
      return turn.fp === entry.fp;
    }
    return false;
  }

  const EXACT_PREFILL_LABELS = new Set([
    'prefill',
    'narrator',
    'narration',
    'narrator prefill',
    'assistant',
    'assistant prefill',
    'assistant reply',
    'assistant response',
    'response',
    'reply',
    'output',
    'thought',
    'thinking',
    'ooc',
    'draft',
    'answer',
    '프리필',
    '서술',
    '응답',
    '답변',
  ]);

  /**
   * Exact whole-string structural matcher for unconfirmed assistant prefill stubs (e.g.
   * `Narrator prefill:`, `<thought>`, `### Response:`, `[Narration]`, ```` ``` ````, or exact
   * `<charName>:` matching `scope.charName`). Strictly rejects ordinary dialogue, quoted speech,
   * ellipsis prose, and arbitrary bracketed RPG messages (`[No answer]`, `[No response]`,
   * `[The gate creaks open]`) so foreign assistant replies never qualify (H6-R38..R45).
   */
  function looksLikeAssistantPrefillStub(text, charName = '') {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || t.length > 64 || /\n/.test(t)) return false;
    // Standalone opening XML/HTML tag or comment (e.g. `<thought>`, `<response>`, `<!--`)
    if (/^(?:<[A-Za-z][A-Za-z0-9_.:-]{0,31}(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:="[^"\n]*")?)*>|<!--)$/.test(t)) {
      return true;
    }
    // Standalone code fence opening (e.g. ``` or ```json)
    if (/^```[A-Za-z0-9_-]{0,16}$/.test(t)) {
      return true;
    }
    // Exact resolved character-name colon prefill (e.g. `Alice:` when `scope.charName === 'Alice'`, H6-R45)
    const normChar = typeof charName === 'string' ? charName.trim().replace(/\s+/g, ' ').toLowerCase() : '';
    if (normChar && t.endsWith(':')) {
      const colonHead = t.slice(0, -1).trim().replace(/\s+/g, ' ').toLowerCase();
      if (colonHead === normChar) {
        return true;
      }
    }
    // Reject any quote or sentence punctuation in structural label/heading/bracket stubs
    if (/[.!?。！？"'“”‘’「」『』…]/.test(t)) {
      return false;
    }
    const normalizeLabel = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
    // Exact colon-terminated structural label (e.g. `Narrator prefill:`, `Assistant:`, `### Response:`)
    if (t.endsWith(':')) {
      const inner = normalizeLabel(t.slice(0, -1).replace(/^#{1,6}\s+/, ''));
      if (EXACT_PREFILL_LABELS.has(inner)) {
        return true;
      }
    }
    // Exact standalone bracketed structural label (e.g. `[Narration]`, `[Response]`, `[OOC]`)
    if (t.startsWith('[') && t.endsWith(']')) {
      const inner = normalizeLabel(t.slice(1, -1));
      if (EXACT_PREFILL_LABELS.has(inner)) {
        return true;
      }
    }
    // Exact markdown heading structural label (e.g. `### Response`, `## Narration`)
    if (/^#{1,6}\s+/.test(t)) {
      const inner = normalizeLabel(t.replace(/^#{1,6}\s+/, ''));
      if (EXACT_PREFILL_LABELS.has(inner)) {
        return true;
      }
    }
    return false;
  }

  function isAllowedTrailingAssistantPrefill(
    fp,
    rawText,
    {
      hasContinueSentinel = false,
      hasPrev = false,
      prevMatchedStore = false,
      hasFreshLiveUserAdvance = false,
      storeEndsOnAssistant = false,
      confirmedPostFps = null,
      charName = '',
    } = {}
  ) {
    if (fp && confirmedPostFps && confirmedPostFps.has(fp)) {
      return true;
    }
    if (hasContinueSentinel || storeEndsOnAssistant) {
      return false;
    }
    // On a warmed scope, only allow an unseen prefill stub when the chat has independently
    // advanced to a brand-new live user turn not present in `prevScopeState` (recovering mid-chat
    // preset prefill changes like `Narrator prefill:` -> `<thought>` / `Alice:` without weakening
    // cross-chat isolation on unchanged warmed chats, H6-R40, H6-R43, H6-R45).
    if (hasPrev && prevMatchedStore && !hasFreshLiveUserAdvance) {
      return false;
    }
    const text =
      typeof rawText === 'string' && rawText
        ? rawText
        : fp && fp.startsWith('assistant\0')
          ? fp.slice('assistant\0'.length)
          : '';
    return looksLikeAssistantPrefillStub(text, charName);
  }

  /**
   * Ordered chronological store alignment for single-marker, memo-stripped multi-turn, and unmarked
   * fallback chats (H6-R14, H6-R21, H6-R27, H6-R28, H6-R29).
   * - Every marked/assistant/historical turn must align in strictly increasing chronological order
   *   with `storeTurnSequence` and reach the live active user turn.
   * - Contiguous store pairs allow extra unmarked `user` depth notes (Depth-1, Depth-2, ...).
   * - Pure split-range sliding gaps (`sB - sA > 1` with NO unmatched user turn inside the gap) are
   *   permitted, while replaced historical turns inside a gap or unconfirmed user turns extending
   *   past a stored trailing assistant reply are rejected.
   */
  function matchesOrderedStoreWithUnmarkedDepthCards(
    strictTurns,
    scope,
    confirmedPostFps = null,
    prefillCtx = null
  ) {
    const seq = scope?.chatMeta?.storeTurnSequence;
    if (!Array.isArray(seq) || seq.length < 2) return false;
    const storeEndsOnAssistant = seq[seq.length - 1]?.role === 'assistant';
    let lastUserSeqIdx = -1;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (seq[j].role === 'user') {
        lastUserSeqIdx = j;
        break;
      }
    }
    if (lastUserSeqIdx < 0) return false;

    const matched = [];
    const skippedUnmarkedUserTurnPositions = [];
    let cursor = seq.length - 1;

    for (let k = strictTurns.length - 1; k >= 0; k--) {
      const t = strictTurns[k];
      // Treat an unmatched trailing unmarked assistant message as a prefill ONLY when validated
      // by `isAllowedTrailingAssistantPrefill` (never on Continue, never when store ends on
      // assistant without prior confirmation, never for foreign prose replies on cold/warm chats,
      // H6-R31, H6-R33, H6-R38).
      const isTrailingUnmarkedAssist =
        k === strictTurns.length - 1 &&
        !t.removable &&
        !t.hasMemo &&
        t.role === 'assistant' &&
        isAllowedTrailingAssistantPrefill(t.fp, '', {
          hasContinueSentinel: Boolean(prefillCtx?.hasContinueSentinel),
          hasPrev: Boolean(prefillCtx?.hasPrev),
          prevMatchedStore: Boolean(prefillCtx?.prevMatchedStore),
          hasFreshLiveUserAdvance: Boolean(prefillCtx?.hasFreshLiveUserAdvance),
          storeEndsOnAssistant,
          confirmedPostFps,
          charName: prefillCtx?.charName || scope?.charName || '',
        });
      const isUnmarkedUserCandidate =
        !t.removable && !t.hasMemo && t.role === 'user' && (t.inChatWindow || t.fallbackTurn);

      let found = -1;
      for (let j = cursor; j >= 0; j--) {
        if (turnMatchesSeqEntry(t, seq[j])) {
          found = j;
          break;
        }
      }
      if (found >= 0) {
        matched.push({ turnPos: k, seqIdx: found, role: t.role });
        cursor = found - 1;
      } else if (isTrailingUnmarkedAssist) {
        continue;
      } else if (isUnmarkedUserCandidate) {
        skippedUnmarkedUserTurnPositions.push(k);
      } else {
        return false;
      }
    }

    if (matched.length < 2) return false;
    matched.reverse();
    const firstMatch = matched[0];
    const lastMatch = matched[matched.length - 1];
    const hasAssistant = matched.some((m) => m.role === 'assistant');
    const hasUser = matched.some((m) => m.role === 'user');
    if (!hasAssistant || !hasUser) return false;
    if (lastMatch.seqIdx < lastUserSeqIdx) return false;

    // Reject unconfirmed new user turn extending past a stored trailing assistant reply (H6-R27 at-fork),
    // while allowing previously confirmed recurring post-chat user instructions (H6-R32).
    if (
      seq[lastMatch.seqIdx]?.role === 'assistant' &&
      skippedUnmarkedUserTurnPositions.some((pos) => {
        if (pos <= lastMatch.turnPos) return false;
        const fp = strictTurns[pos]?.fp || '';
        return !(fp && confirmedPostFps && confirmedPostFps.has(fp));
      })
    ) {
      return false;
    }

    // Per-interval check: allow pure split-range sliding gaps (`sB - sA > 1` with zero unmatched
    // user turns inside the gap, H6-R29), while rejecting any unmatched user turn sitting inside a
    // store gap (replaced historical turn!).
    for (let p = 0; p < matched.length - 1; p++) {
      const a = matched[p];
      const b = matched[p + 1];
      if (b.seqIdx - a.seqIdx > 1) {
        if (skippedUnmarkedUserTurnPositions.some((pos) => pos > a.turnPos && pos < b.turnPos)) {
          return false;
        }
      }
    }

    // If an unmatched unmarked user sits before the earliest matched turn while the store ALSO has an
    // unmatched user turn immediately preceding `firstMatch.seqIdx`, treat it as a replaced user turn.
    if (
      firstMatch.seqIdx > 0 &&
      seq[firstMatch.seqIdx - 1]?.role === 'user' &&
      skippedUnmarkedUserTurnPositions.some((pos) => pos < firstMatch.turnPos)
    ) {
      return false;
    }
    return true;
  }

  function turnMatchesPrevLookup(turn, prevMemoSet, prevFpSet) {
    // Canonical IDs take strict precedence whenever present — never let identical text
    // (e.g. "Keep going.") override conflicting or absent canonical memos (H6-R16).
    if (turn.hasMemo) {
      return prevMemoSet.has(turn.memo);
    }
    if (turn.fp && prevFpSet.has(turn.fp)) return true;
    return false;
  }

  function turnMatchesTarget(turn, targetId, targetFp) {
    if (targetId && turn.hasMemo) {
      return turn.memo === targetId;
    }
    if (targetFp && turn.fp) {
      return turn.fp === targetFp;
    }
    return false;
  }

  function recordKnownScopeSnapshot(scope, extraMemos = [], extraStrictFps = []) {
    if (!scope?.scopeKey) return;
    if ((scope.liveChatMessageIds && scope.liveChatMessageIds.size > 0) || extraMemos.length > 0) {
      const prevIds = knownScopeLiveIds.get(scope.scopeKey);
      const nextIds = new Set(prevIds || []);
      if (scope.liveChatMessageIds) {
        for (const id of scope.liveChatMessageIds) nextIds.add(id);
      }
      for (const id of extraMemos) nextIds.add(id);
      knownScopeLiveIds.delete(scope.scopeKey);
      knownScopeLiveIds.set(scope.scopeKey, nextIds);
      if (knownScopeLiveIds.size > 64) {
        const oldest = knownScopeLiveIds.keys().next().value;
        if (oldest !== undefined) knownScopeLiveIds.delete(oldest);
      }
    }
    const storeFps = scope.chatMeta?.storeTurnFingerprints;
    if ((storeFps && storeFps.size > 0) || extraStrictFps.length > 0) {
      const prevFps = knownScopeTurnFps.get(scope.scopeKey);
      const nextFps = new Set(prevFps || []);
      if (storeFps) {
        for (const fp of storeFps) nextFps.add(fp);
      }
      for (const fp of extraStrictFps) nextFps.add(fp);
      knownScopeTurnFps.delete(scope.scopeKey);
      knownScopeTurnFps.set(scope.scopeKey, nextFps);
      if (knownScopeTurnFps.size > 64) {
        const oldest = knownScopeTurnFps.keys().next().value;
        if (oldest !== undefined) knownScopeTurnFps.delete(oldest);
      }
    }
  }

  function hasKnownOtherScopeMismatch(explicitMemos, incomingTurns, scope) {
    if (!scope?.scopeKey) return false;

    // 1. Switch into an empty chat while carrying existing multi-turn conversation history (H6-R7).
    if (scope.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      const hasAssistantTurn = incomingTurns.some((t) => t.role === 'assistant');
      const removableCount = incomingTurns.filter((t) => t.removable).length;
      if (hasAssistantTurn || removableCount >= 2 || explicitMemos.length >= 2) {
        return true;
      }
    }

    // 2. Unified per-turn cross-scope ownership check (canonical IDs where present, text fingerprints otherwise, H6-R5..R13).
    for (const turn of incomingTurns) {
      if (turnMatchesScopeStore(turn, scope) === true) continue;
      if (turn.hasMemo) {
        for (const [otherKey, otherIds] of knownScopeLiveIds.entries()) {
          if (otherKey !== scope.scopeKey && otherIds.has(turn.memo)) {
            return true;
          }
        }
      }
      if (turn.fp && (turn.removable || turn.hasMemo || turn.role === 'assistant')) {
        for (const [otherKey, otherFps] of knownScopeTurnFps.entries()) {
          if (otherKey === scope.scopeKey) continue;
          const otherIds = knownScopeLiveIds.get(otherKey);
          // Do not let identical short text (e.g. "Keep going.") falsely cross-attribute a turn
          // when canonical IDs exist on both sides and do not match (H6-R16).
          if (turn.hasMemo && otherIds && otherIds.size > 0) continue;
          if (otherFps.has(turn.fp)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function matchesLineBoundedTextForScope(haystack, needle) {
    let pos = haystack.indexOf(needle);
    while (pos >= 0) {
      const end = pos + needle.length;
      if ((pos === 0 || haystack[pos - 1] === '\n') && (end === haystack.length || haystack[end] === '\n')) {
        return true;
      }
      pos = haystack.indexOf(needle, pos + 1);
    }
    return false;
  }

  function unmarkedUserMatchesLiveTarget(msg, targetData) {
    if (!msg || msg.role !== 'user' || !targetData) return false;
    const rawText = extractMessageTextForScope(msg);
    if (!rawText) return false;
    const normTarget = targetData.replace(/\r\n?/g, '\n').trim();
    if (!normTarget) return false;
    const normContent = rawText.replace(/\r\n?/g, '\n');
    const normTrim = normContent.trim();
    if (normTrim === normTarget) return true;
    const maxWrapperLen = Math.max(1500, normTarget.length * 4);
    if (normTrim.length > maxWrapperLen) return false;
    if (
      normTarget.length >= 4 &&
      normTrim.length > normTarget.length &&
      normTrim.endsWith(normTarget) &&
      normTrim[normTrim.length - normTarget.length - 1] === '\n'
    ) {
      return true;
    }
    if (normTarget.length >= 6 && normContent.length > normTarget.length) {
      return matchesLineBoundedTextForScope(normContent, normTarget);
    }
    return false;
  }

  function hasScopeStoreCorrespondenceMismatch(incomingTurns, scope, prevScopeState, rawMessages = null) {
    if (!scope?.scopeKey || !scope.chatMeta) return false;
    const strictTurns = incomingTurns.filter(
      (t) => t.removable || t.hasMemo || t.inChatWindow || t.fallbackTurn || t.role === 'assistant'
    );
    if (strictTurns.length === 0) return false;

    // Empty chat cannot positively confirm any incoming chat turn — preserve raw request without
    // committing an unverified baseline until chat.message confirms correspondence (H6-R7, H6-R15, H6-R18).
    if (scope.chatMeta.storeMessageCount === 0) {
      return true;
    }

    const seq = Array.isArray(scope.chatMeta.storeTurnSequence) ? scope.chatMeta.storeTurnSequence : [];
    let latestStoreUser = null;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (seq[j].role === 'user') {
        latestStoreUser = seq[j];
        break;
      }
    }
    const liveCurrentUserFp =
      latestStoreUser?.fp ||
      (!latestStoreUser && scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '');

    const hasPrev = Boolean(prevScopeState?.lastRawMessages);
    const prevRawTurns = hasPrev ? extractIncomingChatTurns(prevScopeState.lastRawMessages) : [];
    // Exclude non-store unmarked preset/post cards from previous-turn lookup evidence so shared preset
    // cards (e.g. `[End] Reply now.`) can never authorize an unrelated chat (H6-R22).
    const prevTurns = prevRawTurns.filter(
      (t) => t.removable || t.hasMemo || turnMatchesScopeStore(t, scope) === true
    );
    const prevMemoSet = new Set(prevTurns.filter((t) => t.hasMemo).map((t) => t.memo));
    const prevFpSet = new Set(prevTurns.filter((t) => t.fp).map((t) => t.fp));
    const prevMmFpSet = new Set(prevTurns.filter((t) => t.mmFp).map((t) => t.mmFp));
    const prevMatchedStore = prevTurns.some((t) => turnMatchesScopeStore(t, scope) === true);
    let prevLastUser = null;
    for (let i = prevTurns.length - 1; i >= 0; i--) {
      if (prevTurns[i].role === 'user') {
        prevLastUser = prevTurns[i];
        break;
      }
    }

    // Collect previously confirmed recurring post-chat instructions & prefills belonging to THIS
    // resolved scope (H6-R31, H6-R32) so empty-input Generate with recurring `[End] Reply now.` or
    // `Narrator prefill:` keeps caching while unknown trailing extensions remain rejected.
    const confirmedPostFps = new Set();
    if (hasPrev && prevMatchedStore) {
      const storeFps = scope?.chatMeta?.storeTurnFingerprints;
      const isUnmarkedNonStorePost = (m) => {
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
        if (m.removable === true || isJevcacheSyntheticMessage(m)) return false;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) return false;
        const memo = typeof m.memo === 'string' ? m.memo.trim() : '';
        if (memo && !NON_CHAT_MEMOS_SET.has(memo)) return false;
        const txt = extractMessageTextForScope(m);
        if (!txt || txt === CONTINUE_SENTINEL) return false;
        const fp = `${m.role}\0${txt}`;
        if (storeFps && storeFps.has(fp)) return false;
        return fp;
      };
      if (Array.isArray(prevScopeState.lastPostMessages)) {
        for (const m of prevScopeState.lastPostMessages) {
          const fp = isUnmarkedNonStorePost(m);
          if (fp) confirmedPostFps.add(fp);
        }
      }
      // On fully stripped requests where recurring trailing unmarked `user` instructions (e.g.
      // `[End] Reply now.`) have not been split into `lastPostMessages`, recognize them when they
      // sit strictly after a store-matched `user` turn (Turn 1 baseline `[u1, [End]]`) OR recurred
      // at the trailing tail across two consecutive committed turns (`beforeLastTurn` -> `lastRawMessages`).
      if (
        (!Array.isArray(prevScopeState.lastPostMessages) || prevScopeState.lastPostMessages.length === 0) &&
        Array.isArray(prevScopeState.lastRawMessages) &&
        prevScopeState.lastRawMessages.length > 0 &&
        storeFps &&
        storeFps.size > 0
      ) {
        const prevRawList = prevScopeState.lastRawMessages;
        let lastStoreMatchIdx = -1;
        let lastStoreMatchRole = null;
        for (let i = 0; i < prevRawList.length; i++) {
          const m = prevRawList[i];
          if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
          const txt = extractMessageTextForScope(m);
          if (txt && storeFps.has(`${m.role}\0${txt}`)) {
            lastStoreMatchIdx = i;
            lastStoreMatchRole = m.role;
          }
        }
        if (lastStoreMatchIdx >= 0) {
          if (lastStoreMatchRole === 'user') {
            for (let i = lastStoreMatchIdx + 1; i < prevRawList.length; i++) {
              const m = prevRawList[i];
              if (!m || m.role !== 'user') continue;
              const fp = isUnmarkedNonStorePost(m);
              if (fp) confirmedPostFps.add(fp);
            }
          } else if (Array.isArray(prevScopeState.beforeLastTurn?.lastRawMessages)) {
            const earlierTailFps = new Set();
            const earlierRaw = prevScopeState.beforeLastTurn.lastRawMessages;
            for (let i = earlierRaw.length - 1; i >= 0; i--) {
              const m = earlierRaw[i];
              if (!m) continue;
              if (m.role === 'user') {
                const fp = isUnmarkedNonStorePost(m);
                if (fp) {
                  earlierTailFps.add(fp);
                  continue;
                }
              }
              if (m.role === 'system') continue;
              break;
            }
            for (let i = lastStoreMatchIdx + 1; i < prevRawList.length; i++) {
              const m = prevRawList[i];
              if (!m || m.role !== 'user') continue;
              const fp = isUnmarkedNonStorePost(m);
              if (fp && earlierTailFps.has(fp)) {
                confirmedPostFps.add(fp);
              }
            }
          }
        }
      }
    }

    // Single incoming user turn (e.g. Turn 1, sliding-window single active-user, stripped user, or image-only turn):
    // Live active user takes strict precedence over stale cached baselines (H6-R14, H6-R15, H6-R18..R20, H6-R23).
    const matchesSingleUserTurn = (sole) => {
      if (sole.hasMemo) {
        const storeHit = turnMatchesScopeStore(sole, scope);
        if (storeHit === true) return true;
        if (storeHit === false) {
          return Boolean(hasPrev && prevMatchedStore && prevMemoSet.has(sole.memo));
        }
        if (sole.textlessStructured) {
          return Boolean(sole.mmFp && hasPrev && prevMatchedStore && prevLastUser?.mmFp === sole.mmFp);
        }
        return false;
      }
      if (sole.textlessStructured) {
        if (latestStoreUser && latestStoreUser.fp) {
          // Live active user has text while incoming turn is textless image-only -> incompatible (H6-R19, H6-R23).
          return false;
        }
        return Boolean(
          sole.mmFp && hasPrev && prevMatchedStore && prevLastUser && !prevLastUser.hasMemo && prevLastUser.mmFp === sole.mmFp
        );
      }
      // When the resolved live store has a current active user, validate strictly against it — never let
      // a stale cached `prevLastUser` override contradictory live history (H6-R20, H6-R23).
      if (latestStoreUser || liveCurrentUserFp) {
        return Boolean(sole.fp && liveCurrentUserFp && sole.fp === liveCurrentUserFp);
      }
      return false;
    };

    const isMultiTurnOrAssistant = strictTurns.length >= 2 || strictTurns.some((t) => t.role === 'assistant');
    const storeEndsOnAssistant = seq.length > 0 && seq[seq.length - 1]?.role === 'assistant';
    const requestHasContinueSentinel = Boolean(
      Array.isArray(rawMessages) &&
        rawMessages.some((m) => m && typeof m.content === 'string' && m.content.trim() === CONTINUE_SENTINEL)
    );
    const prevStoreCount = Number(prevScopeState?.lastStoreMessageCount || 0);
    const currStoreCount = Number(scope?.chatMeta?.storeMessageCount || seq.length || 0);
    const prevSavedActiveIds = new Set(
      [
        prevScopeState?.lastActiveUserId,
        prevScopeState?.lastRescuedChatMeta?.lastActiveUserChatId,
      ].filter((v) => typeof v === 'string' && v.trim().length > 0)
    );
    // Consult persisted canonical AND rescued active-user identities so an unchanged rescued user
    // turn never masquerades as fresh store advancement (H6-R41), while verified chronological
    // store growth (`currStoreCount > prevStoreCount` with a new store ID) still recovers mid-chat
    // prefill switches even when anonymous user text repeats like `"Keep going."` (H6-R43).
    const prevAlreadyHadLatestId = Boolean(
      latestStoreUser?.id &&
        (prevSavedActiveIds.has(latestStoreUser.id) ||
          prevTurns.some((t) => t.hasMemo && t.memo === latestStoreUser.id))
    );
    const storeGrewChronologically = Boolean(
      prevStoreCount > 0 && currStoreCount > prevStoreCount && !prevAlreadyHadLatestId
    );
    const prevHadLatestFp = Boolean(
      latestStoreUser?.fp &&
        (prevTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp)) ||
          (prevScopeState?.lastRescuedChatMeta?.lastActiveUserData &&
            `user\0${prevScopeState.lastRescuedChatMeta.lastActiveUserData.trim()}` === latestStoreUser.fp))
    );
    const currMatchesLatestUser = Boolean(
      latestStoreUser &&
        (strictTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp)) ||
          (latestStoreUser.fp &&
            latestStoreUser.fp.startsWith('user\0') &&
            Array.isArray(rawMessages) &&
            rawMessages.some(
              (m) =>
                m &&
                m.role === 'user' &&
                unmarkedUserMatchesLiveTarget(m, latestStoreUser.fp.slice('user\0'.length))
            )))
    );
    const hasFreshLiveUserAdvance = Boolean(
      hasPrev &&
        prevMatchedStore &&
        !storeEndsOnAssistant &&
        latestStoreUser &&
        !prevAlreadyHadLatestId &&
        currMatchesLatestUser &&
        (storeGrewChronologically || (prevStoreCount === 0 && !prevHadLatestFp))
    );
    const prefillCtx = {
      hasContinueSentinel: requestHasContinueSentinel,
      hasPrev,
      prevMatchedStore,
      hasFreshLiveUserAdvance,
      storeEndsOnAssistant,
      confirmedPostFps,
      charName: scope?.charName || '',
    };

    // Shared trailing-unmarked-turn correspondence check (H6-R24, H6-R27, H6-R31..R33, H6-R35..R38):
    // When historical turns keep canonical/removable markers and newer turn(s) lose both `memo` and
    // `removable` (single-marker or multi-marker), independently validate BOTH:
    //  1) unmarked trailing user turns (must match `latestStoreUser` when absent from `strictTurns`,
    //     or belong to `confirmedPostFps` when extending past a stored assistant without Continue), AND
    //  2) unmarked trailing assistant turns (validated independently of trailing-user rescue AND
    //     independently of `CONTINUE_SENTINEL` so divergent/foreign assistant dialogue can never slip through).
    const hasTrailingUnmarkedMismatch = () => {
      if (!Array.isArray(rawMessages) || rawMessages.length === 0 || !latestStoreUser) {
        return false;
      }
      const hasLatestUserInStrict = strictTurns.some((t) =>
        turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp)
      );
      let lastMarkedIdx = -1;
      for (let i = 0; i < rawMessages.length; i++) {
        const m = rawMessages[i];
        if (
          m &&
          (m.role === 'user' || m.role === 'assistant') &&
          m.removable !== false &&
          !isJevcacheSyntheticMessage(m) &&
          !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
          !(typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) &&
          (m.removable === true || (typeof m.memo === 'string' && m.memo.trim().length > 0))
        ) {
          lastMarkedIdx = i;
        }
      }
      if (lastMarkedIdx < 0) return false;

      const hasContinueSentinel = requestHasContinueSentinel;
      const trailingUnmarkedUsers = [];
      const trailingUnmarkedAssists = [];
      let lastTrailingUserRawIdx = -1;
      for (let i = lastMarkedIdx + 1; i < rawMessages.length; i++) {
        const m = rawMessages[i];
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
        if (m.removable === false || isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
        const txt = extractMessageTextForScope(m);
        if (txt === CONTINUE_SENTINEL) continue;
        if (!txt && !hasUsableStructuredPayload(m)) continue;
        if (m.role === 'user') {
          trailingUnmarkedUsers.push({ msg: m, fp: txt ? `user\0${txt}` : '', rawIdx: i });
          lastTrailingUserRawIdx = i;
        } else {
          trailingUnmarkedAssists.push({ msg: m, text: txt, fp: txt ? `assistant\0${txt}` : '', rawIdx: i });
        }
      }

      // (1) Unmarked trailing user validation
      if (trailingUnmarkedUsers.length > 0) {
        if (!hasLatestUserInStrict) {
          const liveTargetData =
            latestStoreUser.fp && latestStoreUser.fp.startsWith('user\0')
              ? latestStoreUser.fp.slice('user\0'.length)
              : (scope.chatMeta.lastActiveUserData || '');
          const matchedTrailingUser = liveTargetData
            ? trailingUnmarkedUsers.some(({ msg }) => unmarkedUserMatchesLiveTarget(msg, liveTargetData))
            : false;
          if (!matchedTrailingUser) {
            return true;
          }
        } else if (
          storeEndsOnAssistant &&
          rawMessages[lastMarkedIdx]?.role === 'assistant' &&
          !hasContinueSentinel
        ) {
          const hasUnconfirmedUser = trailingUnmarkedUsers.some(
            ({ fp }) => !(fp && confirmedPostFps.has(fp))
          );
          if (hasUnconfirmedUser) {
            return true;
          }
        }
      }

      // (2) Independent unmarked trailing assistant validation (runs EVEN AFTER trailing-user rescue
      //     AND EVEN WHEN `CONTINUE_SENTINEL` is present, H6-R35, H6-R36, H6-R38)
      if (trailingUnmarkedAssists.length > 0) {
        const storeFps = scope?.chatMeta?.storeTurnFingerprints;
        if (storeEndsOnAssistant) {
          const latestStoreAssistFp = seq.length > 0 ? seq[seq.length - 1]?.fp || '' : '';
          const nonPrefillAssists = trailingUnmarkedAssists.filter(
            ({ fp }) => !(fp && confirmedPostFps.has(fp))
          );
          if (nonPrefillAssists.length > 0) {
            const lastAssist = nonPrefillAssists[nonPrefillAssists.length - 1];
            if (!lastAssist.fp || lastAssist.fp !== latestStoreAssistFp) {
              return true;
            }
            for (let k = 0; k < nonPrefillAssists.length - 1; k++) {
              const fp = nonPrefillAssists[k].fp;
              if (!fp || !storeFps || !storeFps.has(fp)) {
                return true;
              }
            }
          }
        } else {
          // Store ends on a user turn:
          // - Any unmarked assistant BEFORE `lastTrailingUserRawIdx` is historical dialogue -> must exist in store.
          // - Any unmarked assistant AFTER `lastTrailingUserRawIdx` (or trailing after marked user) must either
          //   be a confirmed recurring prefill or a cold structural prefill stub (never Continue or foreign prose, H6-R38).
          for (let k = 0; k < trailingUnmarkedAssists.length; k++) {
            const aEntry = trailingUnmarkedAssists[k];
            const isVeryLastAssist =
              k === trailingUnmarkedAssists.length - 1 && aEntry.rawIdx > lastTrailingUserRawIdx;
            if (!isVeryLastAssist) {
              if (!aEntry.fp || !storeFps || !storeFps.has(aEntry.fp)) {
                return true;
              }
            } else if (!isAllowedTrailingAssistantPrefill(aEntry.fp, aEntry.text, prefillCtx)) {
              return true;
            }
          }
        }
      }

      return false;
    };

    if (!isMultiTurnOrAssistant) {
      if (!matchesSingleUserTurn(strictTurns[0])) {
        return true;
      }
      if (strictTurns[0].hasMemo || strictTurns[0].removable) {
        return hasTrailingUnmarkedMismatch();
      }
      return false;
    }

    // Unified per-turn store correspondence for multi-turn / assistant-bearing requests (covers
    // cold-start, greeting-only chats, full chats, forked chats, stripped memos, and partially stripped memos, H6-R6..R12):
    const hasUsableCheck = strictTurns.some((t) => turnMatchesScopeStore(t, scope) !== null);
    if (!hasUsableCheck) {
      // Conservative correspondence when structured turns carry no usable text or canonical IDs (H6-R9, H6-R19).
      if (strictTurns.some((t) => t.textlessStructured)) {
        const hasSelfMmMatch =
          hasPrev &&
          prevMatchedStore &&
          strictTurns.some((t) => t.mmFp && prevMmFpSet.has(t.mmFp));
        if (!hasSelfMmMatch) {
          return true;
        }
      }
      return false;
    }

    // Fully stripped fallback layout (`!hasExplicitMarker` — no `removable`/`memo` markers anywhere):
    // Require live active-user correspondence and ordered gap-free store alignment so shared preset cards
    // (`[End] Reply now.`, `[Depth-1 Note]`, `Narrator prefill:`) can never authorize unrelated chats (H6-R18, H6-R22, H6-R25).
    const isFallbackOnly = strictTurns.every((t) => t.fallbackTurn);
    if (isFallbackOnly) {
      const hasAnyAssistant = strictTurns.some((t) => t.role === 'assistant');
      // Single unmarked user + trailing unmatched assistant prefill -> validate sole user turn strictly
      // ONLY when the trailing assistant qualifies as a legitimate prefill (H6-R33, H6-R38).
      if (
        strictTurns.length === 2 &&
        strictTurns[0].role === 'user' &&
        strictTurns[1].role === 'assistant' &&
        turnMatchesScopeStore(strictTurns[1], scope) === false &&
        isAllowedTrailingAssistantPrefill(strictTurns[1].fp, '', prefillCtx)
      ) {
        return !matchesSingleUserTurn(strictTurns[0]);
      }
      if (hasAnyAssistant) {
        // Multi-turn with assistant reply(s): require ordered chronological store correspondence reaching the live active user.
        if (matchesOrderedStoreWithUnmarkedDepthCards(strictTurns, scope, confirmedPostFps, prefillCtx)) {
          return false;
        }
        // Special case: Turn 1 (single user + post-chat cards + trailing unmatched assistant prefill, no stored assistant yet).
        const nonTrailingAssist = strictTurns.slice(0, -1).some((t) => t.role === 'assistant');
        const lastIsUnmatchedAssist =
          strictTurns[strictTurns.length - 1].role === 'assistant' &&
          turnMatchesScopeStore(strictTurns[strictTurns.length - 1], scope) === false;
        if (
          !nonTrailingAssist &&
          lastIsUnmatchedAssist &&
          isAllowedTrailingAssistantPrefill(strictTurns[strictTurns.length - 1].fp, '', prefillCtx)
        ) {
          const userTurns = strictTurns.slice(0, -1).filter((t) => t.role === 'user');
          return !userTurns.some((t) => matchesSingleUserTurn(t));
        }
        return true;
      }
      // Unmarked user cards only (e.g. Turn 0 `[Depth-1 Note], activeUser, staticCard, <memory>, [End]`):
      // Require the destination's CURRENT active user (`matchesSingleUserTurn`) to be present (H6-R22, H6-R23).
      return !strictTurns.some((t) => t.role === 'user' && matchesSingleUserTurn(t));
    }

    // Check ordered chronological store correspondence first when unmarked inline depth cards (Depth-1, Depth-2, ...)
    // may appear inside a single-marker conversation window (H6-R17, H6-R21), then ALWAYS run trailing
    // unmarked validation (H6-R37).
    const hasUnmarkedUserInWindow = strictTurns.some(
      (t) => !t.removable && !t.hasMemo && t.role === 'user' && t.inChatWindow
    );
    if (
      hasUnmarkedUserInWindow &&
      matchesOrderedStoreWithUnmarkedDepthCards(strictTurns, scope, confirmedPostFps, prefillCtx)
    ) {
      return hasTrailingUnmarkedMismatch();
    }

    // 1. Every non-final turn must correspond to the resolved live chat store (or persisted history of this scope).
    for (let i = 0; i < strictTurns.length - 1; i++) {
      const t = strictTurns[i];
      const storeHit = turnMatchesScopeStore(t, scope);
      if (storeHit === false) {
        if (!hasPrev || !turnMatchesPrevLookup(t, prevMemoSet, prevFpSet)) {
          return true;
        }
      } else if (storeHit === null && t.textlessStructured) {
        if (!(t.mmFp && hasPrev && prevMatchedStore && prevMmFpSet.has(t.mmFp))) {
          return true;
        }
      }
    }

    // 2. Final turn correspondence & parent-at-fork / repeated-text / assistant-ended fork protection
    //    (H6-R6..R12, H6-R27, H6-R28, H6-R31):
    const lastTurn = strictTurns[strictTurns.length - 1];
    const lastStoreHit = turnMatchesScopeStore(lastTurn, scope);
    if (lastStoreHit === false) {
      // An incoming active user turn OR marked assistant turn (`removable: true` / `memo`) that
      // does not exist in the resolved chat store extends the chat beyond its confirmed history
      // (e.g. parent chat at fork point `[u1, a1]` receiving `a-u2` or empty-input `a2`, H6-R27, H6-R31).
      if (
        lastTurn.role === 'user' ||
        (lastTurn.role === 'assistant' && (lastTurn.hasMemo || lastTurn.removable))
      ) {
        if (!hasPrev || !prevMatchedStore || !turnMatchesPrevLookup(lastTurn, prevMemoSet, prevFpSet)) {
          return true;
        }
      }
      const liveLastId = scope.chatMeta.lastActiveUserChatId || '';
      const liveLastFp = scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '';
      const hasLiveLast = strictTurns.some((t) => turnMatchesTarget(t, liveLastId, liveLastFp));
      if ((liveLastId || liveLastFp) && !hasLiveLast) {
        return true;
      }
      if (hasPrev && prevMatchedStore && prevTurns.length > 0) {
        const prevLast = prevTurns[prevTurns.length - 1];
        const hasPrevLast = strictTurns.some((t) =>
          turnMatchesTarget(t, prevLast.hasMemo ? prevLast.memo : '', prevLast.fp)
        );
        if (!hasPrevLast) return true;
      }
    } else if (lastStoreHit === null && lastTurn.textlessStructured) {
      if (!(lastTurn.mmFp && hasPrev && prevMatchedStore && prevMmFpSet.has(lastTurn.mmFp))) {
        return true;
      }
    } else if (lastStoreHit === true && !lastTurn.hasMemo && seq.length >= 2) {
      // Memo-stripped multi-turn requests (`removable: true`, no memo): enforce ordered chronological
      // correspondence reaching the live active turn so repeated RP inputs ("Keep going." or repeated
      // assistant text) matching an older turn cannot bypass validation (H6-R27, H6-R28, H6-R31).
      if (strictTurns.length >= 2) {
        if (!matchesOrderedStoreWithUnmarkedDepthCards(strictTurns, scope, confirmedPostFps, prefillCtx)) {
          return true;
        }
      } else if (lastTurn.role === 'assistant' && !turnMatchesSeqEntry(lastTurn, seq[seq.length - 1])) {
        return true;
      }
    }

    // 3. Shared trailing-unmarked-turn correspondence check (H6-R24, H6-R27, H6-R31..R33, H6-R35, H6-R36)
    if (hasTrailingUnmarkedMismatch()) {
      return true;
    }

    return false;
  }

  function buildSettingsCacheSig(settings, providerSig) {
    return [
      providerSig,
      settings.insertPosition || 'before_last_user',
      settings.preChatSystemPromotion || 'smart',
      settings.hoistSystemPreChat !== false ? '1' : '0',
      settings.tailOptimizationEnabled !== false ? '1' : '0',
      settings.adaptiveTailRefinement !== false ? '1' : '0',
      settings.blueprintReuseEnabled !== false ? '1' : '0',
      settings.useLorebookHints !== false ? '1' : '0',
      settings.dynamicLorebookIsolation !== false ? '1' : '0',
      settings.lorebookPoolEnabled !== false ? '1' : '0',
      settings.lorebookPoolMinTokens ?? 400,
      settings.maxLorebookPoolTokens ?? 12000,
      settings.maxLorebookPoolEntries ?? 24,
      settings.maxJevCallsPerTurn || 3,
      settings.actionConfidenceThreshold ?? 0.6,
      settings.boundaryConfidenceThreshold ?? 0.55,
      settings.contradictionWarningThreshold ?? 0.75,
      settings.contradictionRebaseThreshold ?? 0.9,
      settings.maxChangeRatio ?? 0.3,
      settings.maxDeltaTokens ?? 16000,
      settings.maxFrozenTurns ?? 12,
      settings.implicitTtlSeconds ?? 600,
      settings.maxStateBytes ?? 24000,
      settings.maxHunksPerBatch ?? 8,
    ].join(':');
  }

  function addUsageCostToStats(st, usage) {
    if (!usage) return;
    const total = Number(usage.costUsd || 0);
    const exact = Number.isFinite(Number(usage.exactCostUsd))
      ? Number(usage.exactCostUsd)
      : usage.costEstimated
        ? 0
        : total;
    const estimated = Number.isFinite(Number(usage.estimatedCostUsd))
      ? Number(usage.estimatedCostUsd)
      : usage.costEstimated
        ? total
        : 0;
    st.jevCostUsd = (st.jevCostUsd || 0) + total;
    st.jevExactCostUsd = (st.jevExactCostUsd || 0) + exact;
    st.jevEstimatedCostUsd = (st.jevEstimatedCostUsd || 0) + estimated;
  }

  function hasReachedEpochPolicyLimit(scopeState, settings) {
    const poolTokens = Number(scopeState?.lorebookPool?.totalPoolTokens || 0);
    const poolEntries = Number(scopeState?.lorebookPool?.totalPoolEntries || 0);
    const maxPoolTokens = settings?.maxLorebookPoolTokens ?? 12000;
    const maxPoolEntries = settings?.maxLorebookPoolEntries ?? 24;
    if (poolEntries > 0 && (poolTokens > maxPoolTokens || poolEntries > maxPoolEntries)) {
      return true;
    }
    const ledger = scopeState?.ledger;
    if (!ledger || !Array.isArray(ledger.turns) || ledger.turns.length === 0) {
      return false;
    }
    const maxDeltaTokens = settings?.maxDeltaTokens ?? 16000;
    if (ledger.totalDeltaTokens >= maxDeltaTokens) {
      return true;
    }
    const maxFrozenTurns = settings?.maxFrozenTurns ?? 12;
    if (ledger.frozenTurnCount >= maxFrozenTurns) {
      return true;
    }
    return false;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function enqueueAdmission(fn) {
    const p = admissionChain.then(fn, fn);
    admissionChain = p.then(() => {}, () => {});
    return p;
  }

  /**
   * @template T
   * @param {string} scopeKey
   * @param {() => Promise<T>} taskFn
   * @returns {Promise<T>}
   */
  function enqueueScopeTask(scopeKey, taskFn) {
    const key = scopeKey || '__default__';
    const prevTail = scopeQueues.get(key) || Promise.resolve();
    const runPromise = prevTail.then(taskFn, taskFn);
    const tailCleanup = runPromise.then(
      () => {
        if (scopeQueues.get(key) === tailCleanup) {
          scopeQueues.delete(key);
        }
      },
      () => {
        if (scopeQueues.get(key) === tailCleanup) {
          scopeQueues.delete(key);
        }
      }
    );
    scopeQueues.set(key, tailCleanup);
    return runPromise;
  }

  function invalidateScopeCaches(scopeKey) {
    if (!scopeKey) {
      recentRawCache.clear();
      inFlightByCacheKey.clear();
      lastAdmittedCacheKeyByScope.clear();
      knownScopeLiveIds.clear();
      knownScopeTurnFps.clear();
      return;
    }
    knownScopeLiveIds.delete(scopeKey);
    knownScopeTurnFps.delete(scopeKey);
    lastAdmittedCacheKeyByScope.delete(scopeKey);
    const prefix = `${scopeKey}:`;
    for (const k of [...recentRawCache.keys()]) {
      if (k.startsWith(prefix)) recentRawCache.delete(k);
    }
    for (const [k, entry] of [...inFlightByCacheKey.entries()]) {
      if (entry?.scopeKey === scopeKey || k.startsWith(prefix)) {
        inFlightByCacheKey.delete(k);
      }
    }
  }

  function pruneRecentCache(nowMs) {
    for (const [k, v] of recentRawCache.entries()) {
      if (nowMs - v.at > RECENT_REQUEST_TTL_MS) {
        recentRawCache.delete(k);
      }
    }
    while (recentRawCache.size > 16) {
      const oldestKey = recentRawCache.keys().next().value;
      recentRawCache.delete(oldestKey);
    }
  }

  async function handleBeforeRequest(messages, modelMode) {
    // Only optimize RisuAI main model requests; pass through submodel/memory/emotion/translate/otherAx/empty.
    if (modelMode !== 'model') {
      return messages;
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

    const nowMs = nowFn();
    // Capture arrival sequence, generation snapshot, provider config revision, and start chat-scope
    // lookup IMMEDIATELY upon hook invocation (before awaiting admission order) so switching chats
    // or updating API keys/settings while earlier requests are pending can never bind to the wrong
    // chat or republish stale cache entries (H6-R1..R3, H6-R5, M5-R1).
    const arrivalSeq = ++nextArrivalSeq;
    const entryConfigRev = configRevision;
    const arrivalGenSnap = storage.captureGenerationSnapshot();
    const settingsPromise = storage.getSettings();
    let debugLoggingEnabled = true;
    const scopePromise = settingsPromise.then((s) => {
      if (s && typeof s.debugLogging === 'boolean') {
        debugLoggingEnabled = s.debugLogging;
      }
      return s && s.enabled ? resolveChatScope(api, messages, s) : null;
    });
    // Attach no-op rejection handlers so queued requests never emit UnhandledPromiseRejection before awaiting.
    settingsPromise.catch(() => {});
    scopePromise.catch(() => {});
    const explicitMemos = extractExplicitChatMemos(messages);
    const incomingTurns = extractIncomingChatTurns(messages);

    try {
      const admitted = await enqueueAdmission(async () => {
        const settings = await settingsPromise;
        debugLoggingEnabled = settings.debugLogging !== false;
        if (!settings.enabled) {
          return { passthrough: true };
        }
        if (entryConfigRev !== configRevision) {
          return { passthrough: true };
        }
        const provider = resolveApiProvider(settings);
        const providerSig =
          provider === 'custom'
            ? `${provider}:${resolveApiEndpoint(settings)}:${resolveModelSlug(settings)}`
            : `${provider}:${resolveModelSlug(settings)}`;
        const scope = await scopePromise;
        if (!scope || hasKnownOtherScopeMismatch(explicitMemos, incomingTurns, scope)) {
          return { passthrough: true };
        }
        recordKnownScopeSnapshot(scope);
        const entryGen = storage.resolveGenerationFromSnapshot(arrivalGenSnap, scope.scopeKey);
        if (storage.isGenerationStale(scope.scopeKey, entryGen) || entryConfigRev !== configRevision) {
          return { passthrough: true };
        }
        const rawHash = rawMessagesHash(messages);
        const cacheKey = `${scope.scopeKey}:${buildSettingsCacheSig(settings, providerSig)}:${rawHash}`;
        const effectiveRecentTtlMs =
          Number(settings.implicitTtlSeconds || 0) > 0
            ? Math.min(RECENT_REQUEST_TTL_MS, Number(settings.implicitTtlSeconds) * 1000)
            : RECENT_REQUEST_TTL_MS;

        pruneRecentCache(nowFn());
        const pendingForScope = activeScopeQueueCount.get(scope.scopeKey) || 0;
        const lastAdmittedKey = lastAdmittedCacheKeyByScope.get(scope.scopeKey) || null;
        // P1-LB-R9: Only hit recentRawCache when NO task is pending for this scope, and only
        // share an in-flight promise when no distinct intervening request was admitted after it.
        // Consecutive identical retries still deduplicate; overlapping A -> B -> A serializes in FIFO.
        const recent =
          pendingForScope === 0 && !scope.lorebookCatalogFailed
            ? recentRawCache.get(cacheKey)
            : null;
        if (
          recent &&
          recent.configRev === configRevision &&
          nowFn() - recent.at < effectiveRecentTtlMs &&
          !storage.isGenerationStale(scope.scopeKey, recent.gen)
        ) {
          return { cachedMessages: cloneMessages(recent.messages) };
        }

        const existingInFlight =
          lastAdmittedKey === cacheKey ? inFlightByCacheKey.get(cacheKey) : null;
        if (
          existingInFlight &&
          existingInFlight.configRev === configRevision &&
          !storage.isGenerationStale(scope.scopeKey, existingInFlight.gen)
        ) {
          return { sharedPromise: existingInFlight.promise };
        }

        // Evict stale same-scope recentRawCache entries immediately upon admitting a distinct request.
        const scopeCachePrefix = `${scope.scopeKey}:`;
        for (const k of [...recentRawCache.keys()]) {
          if (k.startsWith(scopeCachePrefix) && k !== cacheKey) {
            recentRawCache.delete(k);
          }
        }
        lastAdmittedCacheKeyByScope.set(scope.scopeKey, cacheKey);
        activeScopeQueueCount.set(scope.scopeKey, pendingForScope + 1);

        const workPromise = enqueueScopeTask(scope.scopeKey, async () => {
          try {
          // Reject stale queued requests BEFORE reading state or calling Jev (H6-R1, H6-R3, M5-R1).
          if (storage.isGenerationStale(scope.scopeKey, entryGen) || entryConfigRev !== configRevision) {
            return cloneMessages(messages);
          }
          const lastSeq = lastCommittedSeqByScope.get(scope.scopeKey) || 0;
          if (arrivalSeq < lastSeq) {
            return cloneMessages(messages);
          }

          const execNowMs = nowFn();
          pruneRecentCache(execNowMs);
          const queuedHit = !scope.lorebookCatalogFailed ? recentRawCache.get(cacheKey) : null;
          if (
            queuedHit &&
            queuedHit.configRev === configRevision &&
            execNowMs - queuedHit.at < effectiveRecentTtlMs &&
            !storage.isGenerationStale(scope.scopeKey, queuedHit.gen)
          ) {
            return cloneMessages(queuedHit.messages);
          }

          const [prevScopeState, apiKey] = await Promise.all([
            storage.getScopeState(scope.scopeKey),
            storage.getApiKey(provider),
          ]);
          // Re-verify generation & config revision after waiting on storage reset barriers (H6-R2, M5-R1),
          // and guard against cross-chat scope mismatch via unified per-turn store correspondence (H6-R5..R25).
          if (
            storage.isGenerationStale(scope.scopeKey, entryGen) ||
            entryConfigRev !== configRevision ||
            hasScopeStoreCorrespondenceMismatch(incomingTurns, scope, prevScopeState, messages)
          ) {
            return cloneMessages(messages);
          }
          recordKnownScopeSnapshot(scope, explicitMemos, extractStrictChatTurnFps(incomingTurns, scope));

          const isStaleNow = () =>
            storage.isGenerationStale(scope.scopeKey, entryGen) ||
            entryConfigRev !== configRevision;
          const makeAbortedStageRes = () => ({
            ok: false,
            reason: 'aborted_stale',
            callCount: 0,
            succeededCallCount: 0,
            failedCallCount: 0,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, exactCostUsd: 0, estimatedCostUsd: 0, costEstimated: false },
            latencyMs: 0,
          });

          const result = await processRequestTurn({
            scopeKey: scope.scopeKey,
            currRawMessages: messages,
            prevScopeState,
            chatMessageIds: scope.chatMessageIds,
            liveChatMessageIds: scope.liveChatMessageIds,
            chatMeta: scope.chatMeta,
            lorebookHints: scope.lorebookHints,
            lorebookEntries: scope.lorebookEntries,
            lorebookCatalogLoaded: scope.lorebookCatalogLoaded,
            settings,
            apiKey,
            nowMs: execNowMs,
            isStaleFn: isStaleNow,
            evaluateJevFn: ({ hunks, apiKey: key, settings: cfg, threeTurnProfile, maxBatches }) =>
              isStaleNow()
                ? Promise.resolve(makeAbortedStageRes())
                : evaluateHunksWithJev({
                    hunks,
                    apiKey: key,
                    settings: cfg,
                    threeTurnProfile,
                    maxBatches,
                    fetchFn,
                    api,
                  }),
            evaluateTailLayoutFn: ({ candidateSlots, contextInfo, apiKey: key, settings: cfg }) =>
              isStaleNow()
                ? Promise.resolve(makeAbortedStageRes())
                : evaluateTailLayoutWithJev({
                    candidateSlots,
                    contextInfo,
                    apiKey: key,
                    settings: cfg,
                    fetchFn,
                    api,
                  }),
            evaluateTailRefinementFn: ({ candidates, tailContext, apiKey: key, settings: cfg }) =>
              isStaleNow()
                ? Promise.resolve(makeAbortedStageRes())
                : evaluateTailRefinementWithJev({
                    candidates,
                    tailContext,
                    apiKey: key,
                    settings: cfg,
                    fetchFn,
                    api,
                  }),
          });

          const isStale =
            result.outcome === 'aborted_stale' ||
            isStaleNow() ||
            arrivalSeq < (lastCommittedSeqByScope.get(scope.scopeKey) || 0);
          const outputMessages = isStale ? cloneMessages(messages) : result.messages;

          if (result.nextScopeState && result.nextScopeState !== prevScopeState && !isStale) {
            const saved = await storage.saveScopeState(scope.scopeKey, result.nextScopeState, entryGen);
            if (saved) {
              lastCommittedSeqByScope.set(
                scope.scopeKey,
                Math.max(lastCommittedSeqByScope.get(scope.scopeKey) || 0, arrivalSeq)
              );
              // P1-LB-R4: Evict older same-scope entries from recentRawCache whenever a new
              // scope state commits so rapid `A -> B -> A` rerolls never return stale cached
              // output while leaving persisted storage on `B` (consecutive identical retries
              // remain cached via the freshly populated `cacheKey` below).
              const scopePrefix = `${scope.scopeKey}:`;
              for (const k of [...recentRawCache.keys()]) {
                if (k.startsWith(scopePrefix) && k !== cacheKey) {
                  recentRawCache.delete(k);
                }
              }
            }
          }

          // Never populate recentRawCache if config/generation changed in-flight (M5-R1/M5-R2),
          // if the turn failed open, or if the committed ledger already reached an Epoch policy limit (M1-R1).
          const reachedPolicyLimit = hasReachedEpochPolicyLimit(result.nextScopeState, settings);
          if (
            !isStale &&
            !storage.isGenerationStale(scope.scopeKey, entryGen) &&
            entryConfigRev === configRevision &&
            result.outcome !== 'fail_open' &&
            !reachedPolicyLimit
          ) {
            recentRawCache.set(cacheKey, {
              at: execNowMs,
              gen: entryGen,
              configRev: entryConfigRev,
              messages: cloneMessages(outputMessages),
            });
            // Keep retry cache strictly bounded at <= 16 entries (Low #1).
            pruneRecentCache(execNowMs);
          } else if (entryConfigRev === configRevision) {
            if (reachedPolicyLimit) {
              const scopePrefix = `${scope.scopeKey}:`;
              for (const k of [...recentRawCache.keys()]) {
                if (k.startsWith(scopePrefix)) recentRawCache.delete(k);
              }
            } else {
              recentRawCache.delete(cacheKey);
            }
          }

          // Update usage.cost and cache stats in an isolated try/catch so post-commit telemetry
          // errors NEVER abort or fail-open already-committed outputMessages (M4).
          try {
            await storage.updateStats((st) => {
              const madeJevCalls = Number(result.jevResult?.callCount || 0) > 0;
              st.totalRequests += 1;
              if (!isStale) {
                if (
                  !madeJevCalls &&
                  (result.outcome === 'fast_path' ||
                    result.outcome === 'fast_path_replay' ||
                    (result.outcome === 'continue_transient' && result.prefixPreserved))
                ) {
                  st.fastPathSkips += 1;
                }
                if (
                  !madeJevCalls &&
                  result.summary?.blueprintReusedCount > 0 &&
                  result.summary?.jevEvaluatedCount === 0
                ) {
                  st.blueprintReuseHits = (st.blueprintReuseHits || 0) + 1;
                }
                if (result.prefixPreserved) {
                  st.prefixKeptCount += 1;
                }
                if (result.outcome === 'auto_rebase') {
                  st.autoRebaseCount += 1;
                }
                if (result.summary) {
                  st.relocatedBlocksCount += result.summary.relocatedCount || 0;
                  st.refDeduplicatedCount += result.summary.refCount || 0;
                }
              }
              if (result.jevResult) {
                const succeededCalls = Number.isFinite(Number(result.jevResult.succeededCallCount))
                  ? Math.max(0, Math.trunc(Number(result.jevResult.succeededCallCount)))
                  : result.jevResult.ok
                    ? Number.isFinite(Number(result.jevResult.callCount))
                      ? Math.max(0, Math.trunc(Number(result.jevResult.callCount)))
                      : 1
                    : 0;
                const failedCalls = Number.isFinite(Number(result.jevResult.failedCallCount))
                  ? Math.max(0, Math.trunc(Number(result.jevResult.failedCallCount)))
                  : result.jevResult.ok
                    ? 0
                    : 1;
                if (result.jevResult.ok) {
                  st.jevCalls += succeededCalls;
                  if (failedCalls > 0) {
                    st.jevErrors += failedCalls;
                  }
                  st.jevInputTokens += result.jevResult.usage?.inputTokens || 0;
                  addUsageCostToStats(st, result.jevResult.usage);
                  st.jevTotalLatencyMs += result.jevResult.latencyMs || 0;
                  if (result.jevResult.resolvedModel) {
                    st.lastResolvedModel = result.jevResult.resolvedModel;
                  }
                } else {
                  st.jevErrors += Math.max(1, failedCalls);
                  // Preserve usage/tokens/cost from any succeeded batches in a partial failure (M6).
                  const partialTokens = Number(result.jevResult.usage?.inputTokens || 0);
                  const partialCost = Number(result.jevResult.usage?.costUsd || 0);
                  if (succeededCalls > 0 || partialTokens > 0 || partialCost > 0) {
                    st.jevCalls += succeededCalls > 0 ? succeededCalls : 1;
                    st.jevInputTokens += partialTokens;
                    addUsageCostToStats(st, result.jevResult.usage);
                    st.jevTotalLatencyMs += result.jevResult.latencyMs || 0;
                    if (result.jevResult.resolvedModel) {
                      st.lastResolvedModel = result.jevResult.resolvedModel;
                    }
                  }
                }
              }
            });
          } catch {
            // Isolate post-commit stats storage failures from main request output (M4).
          }

          // Re-check live debugLogging consent inside storage.appendLog (M8-R2) so disabling
          // logging & clearing logs while a request is in-flight never recreates logs.
          if (settings.debugLogging) {
            try {
              const severity =
                result.outcome === 'fail_open' || result.outcome === 'aborted_stale' ? 'warn' : 'info';
              const diagPayload = {
                ...(result.diag || {}),
                ...(getHookOrder ? { hookOrder: getHookOrder() } : {}),
                rawShape: summarizeMessageShape(messages),
                outShape: summarizeMessageShape(outputMessages),
              };
              await storage.appendLog(severity, `request.${result.outcome}`, {
                v: VERSION,
                scopeKey: scope.scopeKey,
                reason: result.reason || null,
                prefixPreserved: isStale ? false : result.prefixPreserved,
                error: result.error || null,
                summary: isStale ? null : result.summary || null,
                diag: diagPayload,
                jev: result.jevResult
                  ? {
                      ok: result.jevResult.ok,
                      provider,
                      model: result.jevResult.resolvedModel || null,
                      calls: result.jevResult.callCount || 0,
                      ...(Number.isInteger(result.jevResult.succeededCallCount)
                        ? { succeededCalls: result.jevResult.succeededCallCount }
                        : {}),
                      ...(Number.isInteger(result.jevResult.failedCallCount) &&
                      result.jevResult.failedCallCount > 0
                        ? { failedCalls: result.jevResult.failedCallCount }
                        : {}),
                      stages: result.jevResult.stages || [],
                      latencyMs: result.jevResult.latencyMs || 0,
                      inputTokens: result.jevResult.usage?.inputTokens || 0,
                      costUsd: result.jevResult.usage?.costUsd || 0,
                      costEstimated: Boolean(result.jevResult.usage?.costEstimated),
                      ...(result.jevResult.tailLayoutDecisions?.length
                        ? {
                            tailLayout: result.jevResult.tailLayoutDecisions.map((d) => ({
                              negOffset: d.negOffset,
                              action: d.action,
                              role: d.hoistRole,
                              conf: Number((d.actionConfidence || 0).toFixed(2)),
                              recency: Number((d.recencyProb || 0).toFixed(2)),
                            })),
                          }
                        : {}),
                      decisions: (result.jevResult.decisions || []).map((d) => ({
                        id: d.hunkId,
                        action: d.action,
                        actionConf: Number((d.actionConfidence || 0).toFixed(2)),
                        boundary: d.boundaryLevel,
                        source: d.sourceCategory,
                        contradiction: Number((d.contradictionProb || 0).toFixed(2)),
                      })),
                      ...(result.jevResult.refinementDecisions?.length
                        ? {
                            refinement: result.jevResult.refinementDecisions.map((d) => ({
                              id: d.hunkId,
                              source: d.sourceCategory,
                              action: d.action,
                              conf: Number((d.confidence || 0).toFixed(2)),
                            })),
                          }
                        : {}),
                    }
                  : null,
              });
            } catch {
              // Isolate post-commit debug log storage failures from main request output (M4).
            }
          }

          if (onRequestCompleted) {
            try {
              onRequestCompleted();
            } catch {
              // Ignore post-request hook scheduling errors
            }
          }

          return outputMessages;
          } finally {
            const rem = (activeScopeQueueCount.get(scope.scopeKey) || 1) - 1;
            if (rem <= 0) {
              activeScopeQueueCount.delete(scope.scopeKey);
            } else {
              activeScopeQueueCount.set(scope.scopeKey, rem);
            }
          }
        });

        const inFlightEntry = {
          promise: workPromise,
          gen: entryGen,
          configRev: entryConfigRev,
          scopeKey: scope.scopeKey,
        };
        inFlightByCacheKey.set(cacheKey, inFlightEntry);
        return { workPromise, cacheKey, inFlightEntry };
      });

      if (admitted.passthrough) return messages;
      if (admitted.cachedMessages) return admitted.cachedMessages;
      if (admitted.sharedPromise) {
        const sharedMessages = await admitted.sharedPromise;
        return cloneMessages(sharedMessages);
      }

      try {
        const outMessages = await admitted.workPromise;
        return cloneMessages(outMessages);
      } finally {
        if (inFlightByCacheKey.get(admitted.cacheKey) === admitted.inFlightEntry) {
          inFlightByCacheKey.delete(admitted.cacheKey);
        }
      }
    } catch (err) {
      // Fail-Open: never block main model chat generation on plugin errors.
      try {
        await storage.updateStats((st) => {
          st.totalRequests += 1;
          st.jevErrors += 1;
        });
        if (debugLoggingEnabled) {
          await storage.appendLog('error', 'request.unhandled_fail_open', {
            error: redactString(err?.message || String(err)),
          });
        }
      } catch {
        // Ignore secondary logging failures
      }
      return messages;
    }
  }

  async function manualResetCurrentScope() {
    const settings = await storage.getSettings();
    const scope = await resolveChatScope(api, [], settings);
    storage.bumpScopeGeneration(scope.scopeKey);
    invalidateScopeCaches(scope.scopeKey);
    await storage.deleteScopeState(scope.scopeKey);
    if (onManualReset) {
      try {
        await onManualReset();
      } catch {
        // Ignore hook rebind errors during manual reset
      }
    }
    try {
      await storage.updateStats((st) => {
        st.manualRebaseCount += 1;
      });
    } catch {
      // Ignore secondary stats errors on manual reset
    }
    if (settings.debugLogging) {
      try {
        await storage.appendLog('info', 'scope.manual_reset', { scopeKey: scope.scopeKey });
      } catch {
        // Ignore secondary log errors on manual reset
      }
    }
    return scope;
  }

  async function getCurrentScopeSummary() {
    const settings = await storage.getSettings();
    const scope = await resolveChatScope(api, [], settings);
    const state = await storage.getScopeState(scope.scopeKey);
    if (!state || !state.ledger) return null;
    const slots = Object.values(state.blueprint?.slots || {});
    const frozenSlots = Array.isArray(state.frozenTailSlots) ? state.frozenTailSlots : [];
    return {
      scopeKey: scope.scopeKey,
      frozenTurnCount: state.ledger.frozenTurnCount || 0,
      totalDeltaTokens: state.ledger.totalDeltaTokens || 0,
      turnsCount: Array.isArray(state.ledger.turns) ? state.ledger.turns.length : 0,
      turnsTracked: Array.isArray(state.turnHistory) ? state.turnHistory.length : 0,
      hoistedTailSlots: frozenSlots.filter((s) => s?.action === 'hoist_static_to_prefix').length,
      frozenMemorySlots: frozenSlots.filter((s) => s?.action === 'freeze_base_and_diff').length,
      lorebookPoolEntries: Number(state.lorebookPool?.totalPoolEntries || 0),
      lorebookPoolTokens: Number(state.lorebookPool?.totalPoolTokens || 0),
      blueprintSlotCount: slots.length,
      blueprintSlots: slots
        .sort((a, b) => (b.hitCount || 0) - (a.hitCount || 0) || (b.lastSeenAtMs || 0) - (a.lastSeenAtMs || 0))
        .slice(0, 8)
        .map((s) => ({
          positionLabel: s.positionLabel,
          action: s.action,
          boundaryLevel: s.boundaryLevel,
          learnedFromTurns: s.learnedFromTurns || 0,
          hitCount: s.hitCount || 0,
        })),
    };
  }

  const controller = {
    handleBeforeRequest,
    manualResetCurrentScope,
    getCurrentScopeSummary,
    getSettings: () => storage.getSettings(),
    saveSettings: async (next) => {
      configRevision += 1;
      const saved = await storage.saveSettings(next);
      configRevision += 1;
      invalidateScopeCaches(null);
      return saved;
    },
    /** @param {ApiProvider} [provider] */
    getApiKey: (provider = 'openrouter') => storage.getApiKey(provider),
    /**
     * @param {string} key
     * @param {ApiProvider} [provider]
     */
    saveApiKey: async (key, provider = 'openrouter') => {
      configRevision += 1;
      const saved = await storage.setApiKey(key, provider);
      configRevision += 1;
      invalidateScopeCaches(null);
      return saved;
    },
    getLocalStorageKind: () => storage.getLocalStorageKind(),
    getStats: () => storage.getStats(),
    resetStats: () => storage.resetStats(),
    getLogs: () => storage.getLogs(),
    clearLogs: () => storage.clearLogs(),
    async clearAllScopes() {
      storage.bumpGlobalGeneration();
      invalidateScopeCaches(null);
      await storage.clearAllScopes();
      try {
        const settings = await storage.getSettings();
        if (settings.debugLogging) {
          await storage.appendLog('warn', 'scope.clear_all', {});
        }
      } catch {
        // Ignore secondary log errors on clearAllScopes
      }
    },
    async testConnection(keyOverride, settingsOverride = null) {
      const savedSettings = await storage.getSettings();
      const effectiveSettings =
        settingsOverride && typeof settingsOverride === 'object'
          ? normalizeSettings({ ...savedSettings, ...settingsOverride })
          : savedSettings;
      const provider = resolveApiProvider(effectiveSettings);
      const savedKey = await storage.getApiKey(provider);
      const key =
        provider === 'custom'
          ? typeof keyOverride === 'string'
            ? keyOverride.trim()
            : savedKey
          : typeof keyOverride === 'string' && keyOverride.trim()
            ? keyOverride.trim()
            : savedKey;
      const customEndpoint =
        provider === 'custom' ? redactString(resolveApiEndpoint(effectiveSettings)) : null;
      const res = await testJevConnection({
        apiKey: key,
        settings: effectiveSettings,
        fetchFn,
        api,
      });
      if (res.ok) {
        try {
          await storage.updateStats((st) => {
            st.jevCalls += 1;
            st.jevInputTokens += res.usage?.inputTokens || 0;
            addUsageCostToStats(st, res.usage);
            st.jevTotalLatencyMs += res.latencyMs || 0;
            st.lastResolvedModel = res.resolvedModel || st.lastResolvedModel;
          });
        } catch {
          // Ignore secondary stats errors on connection test
        }
        if (effectiveSettings.debugLogging) {
          try {
            await storage.appendLog('info', 'connection.test_ok', {
              provider,
              ...(customEndpoint ? { endpoint: customEndpoint } : {}),
              model: res.resolvedModel,
              latencyMs: res.latencyMs,
              costUsd: res.usage?.costUsd || 0,
              costEstimated: Boolean(res.usage?.costEstimated),
            });
          } catch {
            // Ignore secondary log errors on connection test
          }
        }
      } else if (effectiveSettings.debugLogging) {
        try {
          await storage.appendLog('error', 'connection.test_failed', {
            provider,
            ...(customEndpoint ? { endpoint: customEndpoint } : {}),
            reason: res.reason,
            httpStatus: res.httpStatus || null,
            error: res.error,
          });
        } catch {
          // Ignore secondary log errors on connection test
        }
      }
      return res;
    },
    async openPanel() {
      if (api && typeof api.showContainer === 'function') {
        await api.showContainer('fullscreen');
      }
      await ui.render();
    },
    async closePanel() {
      if (api && typeof api.hideContainer === 'function') {
        await api.hideContainer();
      }
    },
  };

  const ui = createSettingsUI(controller);
  return controller;
}

const DEFAULT_LATE_REBIND_DELAY_MS = 2500;
const DEFAULT_SECONDARY_REBIND_DELAY_MS = 8000;
const DEFAULT_POST_FIRST_REQ_REBIND_DELAY_MS = 1500;

/**
 * @param {{
 *   api?: RisuaiApi,
 *   rebindDelayMs?: number,
 *   secondaryRebindDelayMs?: number,
 *   postFirstReqDelayMs?: number,
 *   nowFn?: () => number,
 *   fetchFn?: Function | null,
 * }} [options]
 */
async function initJevcachePlugin(options = {}) {
  const api = options.api || globalThis.Risuai || globalThis.risuai;
  if (!api) return null;

  const rebindDelayMs =
    typeof options.rebindDelayMs === 'number' && Number.isFinite(options.rebindDelayMs)
      ? Math.max(0, options.rebindDelayMs)
      : DEFAULT_LATE_REBIND_DELAY_MS;
  const secondaryRebindDelayMs =
    typeof options.secondaryRebindDelayMs === 'number' && Number.isFinite(options.secondaryRebindDelayMs)
      ? Math.max(0, options.secondaryRebindDelayMs)
      : rebindDelayMs >= 500
        ? DEFAULT_SECONDARY_REBIND_DELAY_MS
        : 0;
  const postFirstReqDelayMs =
    typeof options.postFirstReqDelayMs === 'number' && Number.isFinite(options.postFirstReqDelayMs)
      ? Math.max(0, options.postFirstReqDelayMs)
      : rebindDelayMs >= 500
        ? DEFAULT_POST_FIRST_REQ_REBIND_DELAY_MS
        : 0;

  let unloaded = false;
  let rebindCount = 0;
  let rebindInFlight = false;
  let postFirstReqScheduled = false;
  const activeTimers = new Set();
  let controller = null;

  function scheduleTimer(fn, delayMs) {
    if (unloaded || delayMs <= 0) return;
    /** @type {any} */
    const t = setTimeout(() => {
      activeTimers.delete(t);
      if (!unloaded) void fn();
    }, delayMs);
    if (t && typeof t === 'object' && typeof t.unref === 'function') {
      t.unref();
    }
    activeTimers.add(t);
  }

  async function rebindBeforeRequestToEnd() {
    if (
      unloaded ||
      rebindInFlight ||
      !controller ||
      typeof api.addRisuReplacer !== 'function' ||
      typeof api.removeRisuReplacer !== 'function'
    ) {
      return false;
    }
    rebindInFlight = true;
    try {
      await api.removeRisuReplacer('beforeRequest', controller.handleBeforeRequest);
      if (unloaded) return false;
      await api.addRisuReplacer('beforeRequest', controller.handleBeforeRequest);
      rebindCount += 1;
      return true;
    } catch {
      return false;
    } finally {
      rebindInFlight = false;
    }
  }

  controller = createJevcacheController(api, {
    ...options,
    getHookOrder: () => (rebindCount > 0 ? `tail_rebound_${rebindCount}` : 'initial'),
    onManualReset: rebindBeforeRequestToEnd,
    onRequestCompleted: () => {
      // One-time deferred tail-rebind after the first main request settles (never during the
      // active beforeRequest Set iteration) so plugins that register hooks lazily on first chat
      // also end up strictly BEFORE Jevcache on subsequent turns.
      if (postFirstReqScheduled || postFirstReqDelayMs <= 0) return;
      postFirstReqScheduled = true;
      scheduleTimer(rebindBeforeRequestToEnd, postFirstReqDelayMs);
    },
  });
  const registeredUiIds = [];

  // Register UI parts first so sibling plugins have extra time to register beforeRequest hooks
  // before Jevcache attaches to the tail of RisuAI's beforeRequest Set.
  if (typeof api.registerSetting === 'function') {
    try {
      const id = await api.registerSetting(
        DISPLAY_NAME,
        () => controller.openPanel(),
        '',
        'none',
        'jevcache:settings'
      );
      if (id) registeredUiIds.push(id);
    } catch {
      // Ignore if host setting registration signature differs
    }
  }

  if (typeof api.registerButton === 'function') {
    try {
      const openBtnId = await api.registerButton(
        {
          name: 'Jevcache 설정',
          icon: '⚡',
          iconType: 'html',
          location: 'chat',
          id: 'jevcache-open-chat',
        },
        () => controller.openPanel()
      );
      if (openBtnId) registeredUiIds.push(openBtnId);

      const resetBtnId = await api.registerButton(
        {
          name: 'Jevcache 기준점 초기화',
          icon: '↺',
          iconType: 'html',
          location: 'chat',
          id: 'jevcache-reset-chat',
        },
        async () => {
          await controller.manualResetCurrentScope();
        }
      );
      if (resetBtnId) registeredUiIds.push(resetBtnId);
    } catch {
      // Ignore if chat menu button registration is unavailable
    }
  }

  if (typeof api.addRisuReplacer === 'function') {
    await api.addRisuReplacer('beforeRequest', controller.handleBeforeRequest);
    // Because RisuAI loads v3 plugins concurrently, zero-dep Jevcache often finishes booting
    // ahead of heavier prompt-formatter or memory plugins. Re-append after startup so Jevcache
    // runs LAST in `pluginV2.replacerbeforeRequest` (Set) without creating duplicate entries.
    if (typeof api.removeRisuReplacer === 'function') {
      if (rebindDelayMs > 0) {
        scheduleTimer(rebindBeforeRequestToEnd, rebindDelayMs);
      }
      if (secondaryRebindDelayMs > rebindDelayMs) {
        scheduleTimer(rebindBeforeRequestToEnd, secondaryRebindDelayMs);
      }
    }
  }

  if (typeof api.onUnload === 'function') {
    await api.onUnload(async () => {
      unloaded = true;
      for (const t of activeTimers) {
        clearTimeout(t);
      }
      activeTimers.clear();
      if (typeof api.removeRisuReplacer === 'function') {
        try {
          await api.removeRisuReplacer('beforeRequest', controller.handleBeforeRequest);
        } catch {
          // Ignore unload cleanup errors
        }
      }
      if (typeof api.unregisterUIPart === 'function') {
        for (const id of registeredUiIds) {
          try {
            await api.unregisterUIPart(id);
          } catch {
            // Ignore unload cleanup errors
          }
        }
      }
    });
  }

  controller.rebindBeforeRequestToEnd = rebindBeforeRequestToEnd;
  return controller;
}

  if (typeof initJevcachePlugin === 'function') {
    initJevcachePlugin();
  }
})();
