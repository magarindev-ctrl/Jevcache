//@name jevcache
//@display-name Jevcache v0.7.19
//@api 3.0
//@version 0.7.19
//@link https://github.com/magarindev-ctrl/Jevcache GitHub
//@update-url https://raw.githubusercontent.com/magarindev-ctrl/Jevcache/main/dist/jevcache.js

(() => {
  'use strict';

  // ===== src/config.js =====
const VERSION = '0.7.19';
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
  localBadges: 'jevcache:local:response-badges',
  localWireSnapshots: 'jevcache:local:wire-snapshots',
  localAuthCooldown: 'jevcache:local:auth-cooldown',
});
const MAX_SCOPES = 30;
const MAX_LOG_ENTRIES = 80;
const LOG_UPLOAD_URL = 'https://jevcache-log-worker.magarin1518.workers.dev/v1/logs';
const LOG_UPLOAD_TIMEOUT_MS = 10_000;
const AUTO_UPLOAD_PREFIX_THRESHOLD = 80;
const AUTO_UPLOAD_CACHE_HIT_THRESHOLD = 60;
const AUTO_UPLOAD_COOLDOWN_MS = 60_000;
const AUTH_ERROR_COOLDOWN_MS = 5 * 60_000;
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
const LOREBOOK_ISOLATION_VERSION = 4;
const HISTORY_CUTOFF_KEEP_RATIO = 0.2;
const HISTORY_CUTOFF_MIN_KEEP_MESSAGES = 8;
const HISTORY_CUTOFF_MIN_KEEP_MIN = 6;
const HISTORY_CUTOFF_MIN_KEEP_MAX = 100;
// Keep trailing un-frozen postMessages safely beneath the 2,049-token implicit cache deadzone
// (leaving ~550 tokens of tokenizer-variance safety margin).
const DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS = 1500;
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
const DEFAULT_SETTINGS = Object.freeze({
  settingsVersion: 3,
  enabled: true,
  historyCutoffEnabled: true,
  historyCutoffMinKeepMessages: HISTORY_CUTOFF_MIN_KEEP_MESSAGES,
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
  implicitTtlSeconds: 3600,
  maxStateBytes: 24000,
  maxHunksPerBatch: 8,
  useLorebookHints: true,
  dynamicLorebookIsolation: true,
  lorebookPoolEnabled: true,
  lorebookPoolMinTokens: 100,
  maxLorebookPoolTokens: 50000,
  maxLorebookPoolEntries: 200,
  serverCacheTelemetry: true,
  showResponseBadge: true,
  debugLogging: true,
  autoUploadLogs: false,
});

// Recommended tuning preset for large-context sessions (300K input / 60K output).
const RECOMMENDED_300K_SETTINGS = Object.freeze({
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
  maxDeltaTokens: 28000,
  maxFrozenTurns: 24,
  implicitTtlSeconds: 3600,
  maxStateBytes: 24000,
  maxHunksPerBatch: 8,
  useLorebookHints: true,
  dynamicLorebookIsolation: true,
  lorebookPoolEnabled: true,
  lorebookPoolMinTokens: 100,
  maxLorebookPoolTokens: 64000,
  maxLorebookPoolEntries: 256,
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
function resolveApiEndpoint(settings) {
  const provider = resolveApiProvider(settings);
  if (provider === 'typesafe') return TYPESAFE_SYSTEMONE_URL;
  if (provider === 'custom') return normalizeCustomApiUrl(settings?.customApiUrl);
  return OPENROUTER_DECISIONS_URL;
}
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

  const version = Number(input.settingsVersion) || 1;
  const legacyTtlMigrated =
    version < 2 && Number(input.implicitTtlSeconds) === 600
      ? DEFAULT_SETTINGS.implicitTtlSeconds
      : input.implicitTtlSeconds;
  let pool = input;
  if (version < 3 && Number(input.lorebookPoolMinTokens) === 400) {
    const tokens = Number(input.maxLorebookPoolTokens);
    const entries = Number(input.maxLorebookPoolEntries);
    if (tokens === 12000 && entries === 24) pool = DEFAULT_SETTINGS;
    if (tokens === 24000 && entries === 36) pool = RECOMMENDED_300K_SETTINGS;
  }

  return {
    settingsVersion: DEFAULT_SETTINGS.settingsVersion,
    enabled: input.enabled !== false,
    historyCutoffEnabled: input.historyCutoffEnabled !== false,
    historyCutoffMinKeepMessages: clampNumber(
      input.historyCutoffMinKeepMessages === '' || input.historyCutoffMinKeepMessages == null
        ? undefined
        : input.historyCutoffMinKeepMessages,
      DEFAULT_SETTINGS.historyCutoffMinKeepMessages,
      HISTORY_CUTOFF_MIN_KEEP_MIN,
      HISTORY_CUTOFF_MIN_KEEP_MAX,
      true
    ),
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
      legacyTtlMigrated,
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
      pool.lorebookPoolMinTokens,
      DEFAULT_SETTINGS.lorebookPoolMinTokens,
      100,
      8000,
      true
    ),
    maxLorebookPoolTokens: clampNumber(
      pool.maxLorebookPoolTokens,
      DEFAULT_SETTINGS.maxLorebookPoolTokens,
      1000,
      100000,
      true
    ),
    maxLorebookPoolEntries: clampNumber(
      pool.maxLorebookPoolEntries,
      DEFAULT_SETTINGS.maxLorebookPoolEntries,
      1,
      256,
      true
    ),
    serverCacheTelemetry: input.serverCacheTelemetry !== false,
    showResponseBadge: input.showResponseBadge !== false,
    debugLogging: input.debugLogging !== false,
    autoUploadLogs: input.autoUploadLogs === true,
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
function computeAuthCredHash(settings, apiKey) {
  const provider = resolveApiProvider(settings);
  const endpoint = resolveApiEndpoint(settings);
  const model = resolveModelSlug(settings);
  return hashText([provider, endpoint, model, String(apiKey || '').trim()]);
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
  let n = 0;
  for (const c of str) {
    const cp = c.codePointAt(0);
    n += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
  }
  return n;
}

  // ===== src/storage.js =====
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
function createStorage(api) {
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
    scopeDiagByKey.delete(scopeKey);
    scopeDiagByKey.set(scopeKey, { ...(prev || {}), ...patch });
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
        let index;
        try {
          index = await readLocalJson(STORAGE_KEYS.localScopeIndex, { scopes: {} });
        } catch (idxReadErr) {
          recordScopeDiag(scopeKey, { save: 'error' });
          throw idxReadErr;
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
            recordScopeDiag(scopeKey, { save: 'error' });
            throw err;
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
          await removeLocalKey(scopeStorageKey(oldKey));
        }
        try {
          const idxWrote = await writeLocalJson(STORAGE_KEYS.localScopeIndex, { scopes });
          if (!idxWrote) return failSkipWithFallback('write_false');
        } catch (idxErr) {
          if (isQuotaError(idxErr)) return failSkipWithFallback('quota');
          recordScopeDiag(scopeKey, { save: 'error' });
          throw idxErr;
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

  // ===== src/jev-client.js =====
const JEV_INPUT_PRICE_PER_TOKEN = 0.042 / 1_000_000;
const BOUNDARY_ORDER = ['L0_line', 'L1_paragraph', 'L2_section', 'L3_parent', 'L4_message'];

const ACTION_CRITERIA = Object.freeze({
  relocate_to_tail: 'Freeze prefix, append update',
  ignore_keep_frozen: 'Harmless noise only',
  rebase_reset: 'Unsafe to reuse prefix',
});

const SOURCE_CRITERIA = Object.freeze({
  lorebook: 'Triggered lore',
  status_tracker: 'Stats, inventory, location',
  memory_summary: 'History or recap',
  system_directive: 'Rules or instructions',
  persona_character: 'Persona or profile',
  chat_correction: 'Edited chat turn',
  other_dynamic: 'Other context',
});

const CONTRADICTION_CRITERIA = Object.freeze({
  true: 'Severe conflict',
  false: 'Tail update suffices',
});

function sanitizeSurrogates(text) {
  const s = typeof text === 'string' ? text : '';
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  return s.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD'
  );
}

function classifyApiErrorCode(apiMsg) {
  const msg = String(apiMsg || '').toLowerCase();
  if (/(?:too many|max(?:imum)?|limit).{0,24}question|question.{0,24}(?:limit|exceed|too many)/i.test(msg)) {
    return 'too_many_questions';
  }
  if (/context.{0,16}(?:length|window|limit)|too many tokens|maximum context|token.{0,16}limit/i.test(msg)) {
    return 'context_length';
  }
  if (/payload.{0,16}(?:too large|size)|request.{0,16}too large|body.{0,16}too large/i.test(msg)) {
    return 'payload_too_large';
  }
  if (/invalid json|malformed json|json.{0,12}(?:parse|syntax)|unexpected token|surrogate|utf-?8/i.test(msg)) {
    return 'invalid_json';
  }
  if (/question|criteria|choice|noul/i.test(msg)) {
    return 'invalid_question';
  }
  if (/schema|validation|invalid.{0,16}(?:field|param|type|request)|required/i.test(msg)) {
    return 'invalid_schema';
  }
  return 'bad_request';
}

function truncatePreview(text, maxChars) {
  const s = sanitizeSurrogates(text);
  if (s.length <= maxChars) return s;
  let head = Math.max(40, Math.floor(maxChars * 0.65));
  if (head > 0 && head <= s.length) {
    const lastHeadCode = s.charCodeAt(head - 1);
    if (lastHeadCode >= 0xd800 && lastHeadCode <= 0xdbff) head -= 1;
  }
  const tailLen = Math.max(20, maxChars - head - 18);
  let tailStart = Math.max(head, s.length - tailLen);
  if (tailStart > 0 && tailStart < s.length) {
    const firstTailCode = s.charCodeAt(tailStart);
    if (firstTailCode >= 0xdc00 && firstTailCode <= 0xdfff) tailStart += 1;
  }
  return `${s.slice(0, head)}\n...[truncated]...\n${s.slice(tailStart)}`;
}

function serializeHunkForState(hunk, previewBudget, trajectory = null) {
  const candidatesObj = {};
  const list = Array.isArray(hunk.candidates) ? hunk.candidates : [];
  const candBudget = Math.max(160, Math.floor(previewBudget * 0.8));
  for (const c of list) {
    candidatesObj[c.level] = {
      chars: c.text.length,
      preview: truncatePreview(c.text, candBudget),
    };
  }
  const historyObj = trajectory
    ? {
        slotKey: trajectory.slotKey,
        observedInRecentTurns: trajectory.observedInRecentTurns,
        windowTurns: trajectory.windowTurns,
        isHabitualVolatile: trajectory.isHabitualVolatile,
        recentTransitions: (trajectory.recentTransitions || []).slice(-3).map((t) => ({
          turnSeq: t.turnSeq,
          changeKind: t.changeKind,
          deltaChars: t.deltaChars,
          before: truncatePreview(t.before || '', Math.min(120, Math.floor(previewBudget * 0.3))),
          after: truncatePreview(t.after || '', Math.min(120, Math.floor(previewBudget * 0.3))),
        })),
      }
    : null;

  return {
    id: hunk.id,
    changeKind: hunk.changeKind,
    messageIndex: hunk.messageIndex,
    role: hunk.role,
    memo: hunk.memo || null,
    hints: {
      enclosingTag: hunk.hints?.enclosingTag || null,
      enclosingHeading: hunk.hints?.enclosingHeading || null,
      matchedLorebook: hunk.hints?.matchedLorebook || null,
    },
    prefixShare: Number((hunk.prefixShare || 0).toFixed(4)),
    before: truncatePreview(hunk.beforeText || '', previewBudget),
    after: truncatePreview(hunk.afterText || '', previewBudget),
    contextBefore: truncatePreview(hunk.contextBefore || '', Math.floor(previewBudget * 0.4)),
    contextAfter: truncatePreview(hunk.contextAfter || '', Math.floor(previewBudget * 0.4)),
    ...(historyObj ? { threeTurnHistory: historyObj } : {}),
    candidates: candidatesObj,
  };
}
function buildDecisionBatchPayload(hunks, settings, threeTurnProfile = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = settings?.maxStateBytes || 28000;

  let previewBudget = 680;
  let state = null;
  let questions = null;

  const compactProfile = threeTurnProfile
    ? {
        windowTurns: threeTurnProfile.windowTurns,
        chatWindowPattern: threeTurnProfile.chatWindowPattern,
        preChatSegmentCount: threeTurnProfile.preChatSegmentCount,
        chatSegmentCount: threeTurnProfile.chatSegmentCount,
        stabilityMap: (threeTurnProfile.stabilityMap || []).slice(0, 24),
      }
    : null;

  for (let attempt = 0; attempt < 4; attempt++) {
    state = {
      task: 'Optimize RisuAI prompt caching. For hN use state.hunks[N], promptStability3Turns and threeTurnHistory when available. Relocate meaningful updates, ignore only trivial noise and reset for major rewrites. Choose the smallest self-contained tail candidate (prefer L0-L2). Identify the source and assess conflict if the frozen prefix retains "before" and the tail explicitly supersedes it with "after".',
      ...(compactProfile ? { promptStability3Turns: compactProfile } : {}),
      hunks: hunks.map((h) =>
        serializeHunkForState(
          h,
          previewBudget,
          threeTurnProfile?.hunkTrajectories?.[h.id] || null
        )
      ),
    };
    questions = {};

    for (let i = 0; i < hunks.length; i++) {
      const h = hunks[i];
      const prefix = `h${i}`;
      questions[`${prefix}_action`] = {
        type: 'choice',
        instructions: `Cache action for ${prefix}?`,
        criteria: ACTION_CRITERIA,
      };

      const cands = Array.isArray(h.candidates) ? h.candidates : [];
      if (cands.length > 1 && h.changeKind !== 'removed') {
        const boundaryCriteria = {};
        for (const c of cands) {
          boundaryCriteria[c.level] = `${c.text.length} chars`;
        }
        if (Object.keys(boundaryCriteria).length > 1) {
          questions[`${prefix}_boundary`] = {
            type: 'choice',
            instructions: `Smallest complete block for ${prefix}?`,
            criteria: boundaryCriteria,
          };
        }
      }

      questions[`${prefix}_source`] = {
        type: 'choice',
        instructions: `Source of ${prefix}?`,
        criteria: SOURCE_CRITERIA,
      };

      questions[`${prefix}_contradiction`] = {
        type: 'noul',
        instructions: `Conflict after updating ${prefix}?`,
        criteria: CONTRADICTION_CRITERIA,
      };
    }

    const totalBytes = utf8ByteLength(JSON.stringify({ model, state, questions }));
    if (totalBytes <= maxBytes) return { model, state, questions };
    previewBudget = Math.max(120, Math.floor(previewBudget * 0.55));
  }

  const payload = { model, state, questions };
  const fits = () => utf8ByteLength(JSON.stringify(payload)) <= maxBytes;

  // Keep the decision schema and changed text before spending bytes on context.
  delete state.promptStability3Turns;
  for (const h of state.hunks) {
    delete h.threeTurnHistory;
    delete h.contextBefore;
    delete h.contextAfter;
    delete h.hints;
  }
  if (!fits()) {
    for (const h of state.hunks) {
      for (const c of Object.values(h.candidates)) delete c.preview;
    }
  }
  while (!fits()) {
    if (state.hunks.length <= 1) return null;
    state.hunks.pop();
    const prefix = `h${state.hunks.length}_`;
    for (const key of Object.keys(questions)) if (key.startsWith(prefix)) delete questions[key];
  }
  return payload;
}
function chunkHunksForJev(hunks, settings, maxBatches = 4) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (list.length === 0) return [];
  const capBatches = Math.max(1, Math.trunc(Number(maxBatches) || 4));
  // OpenRouter /api/alpha/decisions empirically fails HTTP 400 on 16-hunk batches while
  // <=12 hunks (<=48 questions) succeeds reliably; Ollama Cloud caps requests at 64 questions.
  const maxPerBatch = 12;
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
  let timer = null;
  let timedOut = false;
  let batchBytes;

  const deadline =
    timeoutMs > 0
      ? new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            try {
              controller?.abort();
            } catch {
              // Ignore abort errors
            }
            reject(new Error('timeout'));
          }, timeoutMs);
        })
      : null;
  const bounded = (p) => (deadline ? Promise.race([p, deadline]) : p);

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

  const questionCount =
    questions && typeof questions === 'object' ? Object.keys(questions).length : 0;

  try {
    const body = JSON.stringify({ model: resolvedModelName, state, questions });
    batchBytes = utf8ByteLength(body);
    const response = await bounded(
      fetcher(endpoint, {
        method: 'POST',
        headers,
        body,
        ...(controller ? { signal: controller.signal } : {}),
      })
    );

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const status = Number(response?.status || 0);
    let data = null;
    let rawText = '';

    if (typeof response?.text === 'function') {
      rawText = await bounded(response.text());
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
    } else if (typeof response?.json === 'function') {
      data = await bounded(response.json());
    }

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
        batchBytes,
        questionCount,
        ...(status === 400 || status === 422 ? { errorCode: classifyApiErrorCode(apiMsg) } : {}),
        error: redactString(String(apiMsg)),
        latencyMs,
      };
    }

    if (!data || typeof data !== 'object' || !data.answers || typeof data.answers !== 'object') {
      return {
        ok: false,
        reason: 'invalid_response',
        httpStatus: status,
        batchBytes,
        questionCount,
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

    return {
      ok: true,
      batchBytes,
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
        costEstimated,
      },
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const isAbort = timedOut || err?.name === 'AbortError';
    return {
      ok: false,
      batchBytes,
      questionCount,
      reason: isAbort ? 'timeout' : 'network_error',
      error: redactString(isAbort ? `${providerLabel} 요청 시간 초과 (${timeoutMs}ms)` : err?.message || String(err)),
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

  const rawSourceChoice = typeof sourceAns?.choice === 'string' ? sourceAns.choice : '';
  const sourceCategory = Object.prototype.hasOwnProperty.call(SOURCE_CRITERIA, rawSourceChoice)
    ? rawSourceChoice
    : hunk.hints?.matchedLorebook
      ? 'lorebook'
      : 'other_dynamic';
  const sourceConfidence = Number(sourceAns?.confidence ?? 0);

  const contradictionProb = Number(contradictionAns?.noul ?? 0);
  const strongOverrideWarning = contradictionProb >= contradictionWarn;
  const severeContradiction = contradictionProb >= contradictionRebase;

  const priorityScore =
    priorityAns?.score != null && Number.isFinite(Number(priorityAns.score))
      ? Number(priorityAns.score)
      : strongOverrideWarning ||
          sourceCategory === 'status_tracker' ||
          sourceCategory === 'system_directive'
        ? 2
        : 1;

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
async function evaluateHunksWithJev({
  hunks,
  apiKey,
  settings,
  threeTurnProfile = null,
  maxBatches = 4,
  maxCalls = null,
  fetchFn = null,
  api = null,
}) {
  const requestedBatches = Math.max(1, Math.trunc(Number(maxBatches) || 4));
  const settingsMaxCalls = Math.trunc(Number(settings?.maxJevCallsPerTurn) || 0);
  const callBudget =
    maxCalls !== null && Number.isFinite(Number(maxCalls)) && Number(maxCalls) >= 1
      ? Math.trunc(Number(maxCalls))
      : settingsMaxCalls >= 1
        ? settingsMaxCalls
        : requestedBatches;
  const limit = Math.min(requestedBatches, callBudget);
  const batches = chunkHunksForJev(hunks, settings, limit);
  if (batches.length === 0) {
    return {
      ok: true,
      decisions: [],
      resolvedModel: resolveModelSlug(settings),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      latencyMs: 0,
      callCount: 0,
    };
  }

  const provider = resolveApiProvider(settings);
  const endpointUrl = resolveApiEndpoint(settings);
  // Only consume hunks actually sent. The rebuilder handles any unsent suffix.
  const planned = [];
  let cursor = 0;
  while (cursor < hunks.length && planned.length < limit) {
    const batch = hunks.slice(cursor, cursor + batches[0].length);
    const payload = buildDecisionBatchPayload(batch, settings, threeTurnProfile);
    if (!payload) return { ok: false, reason: 'payload_too_large', callCount: 0 };
    batch.length = payload.state.hunks.length;
    cursor += batch.length;
    planned.push({ batch, payload });
  }
  const runBatch = ({ batch, payload }) =>
    callJevDecisions({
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

  const evalStartedAt = Date.now();
  const initialResults = await Promise.all(planned.map(runBatch));

  // Synchronously reserve split-retry calls before Wave 2 so concurrent splits cannot exceed callBudget.
  let remainingSplitCalls = Math.max(0, callBudget - planned.length);
  const splitPlan = initialResults.map(({ batch, res }) => {
    const canSplit =
      !res.ok &&
      (res.httpStatus === 400 || res.httpStatus === 422) &&
      batch.length > 1 &&
      remainingSplitCalls >= 2;
    if (canSplit) remainingSplitCalls -= 2;
    return { batch, res, canSplit };
  });

  const expandedGroups = await Promise.all(
    splitPlan.map(async ({ batch, res, canSplit }) => {
      if (!canSplit) {
        return { initialRes: res, items: [{ batch, res }], retriedSplit: false };
      }

      const mid = Math.ceil(batch.length / 2);
      const halves = [batch.slice(0, mid), batch.slice(mid)];
      const splitResults = await Promise.all(
        halves.map(async (half) => {
          const payload = buildDecisionBatchPayload(half, settings, threeTurnProfile);
          if (!payload || payload.state.hunks.length < half.length) {
            return {
              batch: half,
              res: { ok: false, reason: 'payload_too_large', callCount: 0, latencyMs: 0 },
            };
          }
          return runBatch({ batch: half, payload });
        })
      );
      return { initialRes: res, items: splitResults, retriedSplit: true };
    })
  );

  const decisions = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let maxLatencyMs = 0;
  let totalCalls = 0;
  let splitRetried = 0;
  let maxBatchBytes = 0;
  let resolvedModel = null;
  let firstFailure = null;

  for (const { initialRes, items, retriedSplit } of expandedGroups) {
    if (retriedSplit) {
      totalCalls += 1;
      splitRetried += 1;
      const splitMaxLat = Math.max(0, ...items.map(({ res }) => res.latencyMs || 0));
      maxLatencyMs = Math.max(maxLatencyMs, (initialRes.latencyMs || 0) + splitMaxLat);
    }
    for (const { batch, res } of items) {
      totalCalls += res.callCount ?? 1;
      if (!retriedSplit) maxLatencyMs = Math.max(maxLatencyMs, res.latencyMs || 0);
      maxBatchBytes = Math.max(maxBatchBytes, res.batchBytes || 0);
      if (!res.ok) {
        firstFailure ??= { batch, res };
        continue;
      }
      resolvedModel = res.resolvedModel || resolvedModel;
      totalInputTokens += res.usage?.inputTokens || 0;
      totalOutputTokens += res.usage?.outputTokens || 0;
      totalCostUsd += res.usage?.costUsd || 0;

      if (firstFailure) continue;
      for (let i = 0; i < batch.length; i++) {
        decisions.push(interpretHunkDecision(batch[i], res.answers, i, settings));
      }
    }
  }

  const wallElapsedMs = Math.max(0, Date.now() - evalStartedAt);
  const latencyMs = Math.max(wallElapsedMs, maxLatencyMs);
  const usage = {
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    costUsd: totalCostUsd,
  };
  if (firstFailure) {
    const failRes = firstFailure.res;
    return {
      ok: false,
      reason: failRes.reason,
      httpStatus: failRes.httpStatus || null,
      batchBytes: failRes.batchBytes,
      batchHunks: firstFailure.batch.length,
      ...(Number.isSafeInteger(failRes.questionCount) && failRes.questionCount > 0
        ? { batchQuestions: failRes.questionCount }
        : {}),
      ...(failRes.errorCode ? { errorCode: failRes.errorCode } : {}),
      error: failRes.error,
      ...(totalInputTokens || totalOutputTokens || totalCostUsd ? { resolvedModel, usage } : {}),
      latencyMs,
      callCount: totalCalls,
      ...(splitRetried > 0 ? { splitRetried } : {}),
    };
  }

  return {
    ok: true,
    decisions,
    resolvedModel,
    usage,
    latencyMs,
    batchBytes: maxBatchBytes,
    callCount: totalCalls,
    ...(splitRetried > 0 ? { splitRetried } : {}),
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

const TAIL_UPDATE_MODE_CRITERIA = Object.freeze({
  append_only: 'Chronological growing log or memory summary',
  replace_state: 'Current mutable state (HP, inventory, location, stats) where deletions matter',
  retrieval_set: 'Re-ranked retrieved memories or dynamic RAG snippets',
  static_reference: 'Stable reference, lore, or rules',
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
function buildTailLayoutPayload(candidateSlots, contextInfo = {}, settings = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = settings?.maxStateBytes || 24000;
  const list = selectTopTailCandidates(candidateSlots, 8);

  let previewBudget = 760;
  let state = null;
  let questions = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    state = {
      task: 'Optimize LLM prompt caching (leading systemInstruction Checkpoint #1 and keeping trailing tail under the 2049-token implicit cache deadzone for Checkpoint #2) by classifying each shifted trailing post-chat slot.',
      context: {
        totalMessages: Number(contextInfo.totalMessages || 0),
        postCount: Number(contextInfo.postCount || 0),
        estimatedPostTokens: Number(contextInfo.estimatedPostTokens || 0),
        deadzoneTokenLimit: 2049,
        activeTurnNegOffset: contextInfo.activeTurnNegOffset ?? null,
        ...(contextInfo.singleTurnBaseline ? { singleTurnBaseline: true } : {}),
      },
      slots: list.map((slot, idx) => ({
        slotKey: `s${idx}`,
        slotIndexInPost: slot.slotIdx,
        negOffsetFromEnd: slot.negOffset,
        role: slot.role,
        chars: slot.chars,
        estimatedTokens: slot.estimatedTokens,
        isStaticAcrossTurns: Boolean(slot.isStatic),
        isLastMessage: slot.slotIdx === Number(contextInfo.postCount || 0) - 1,
        preview: truncatePreview(slot.currContent || '', previewBudget),
        ...(!slot.isStatic && slot.prevContent
          ? {
              prevPreview: truncatePreview(
                slot.prevContent,
                Math.max(120, Math.floor(previewBudget * 0.5))
              ),
            }
          : {}),
      })),
    };

    questions = {};
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      const prefix = `s${i}`;
      questions[`${prefix}_action`] = {
        type: 'choice',
        instructions: slot.isStatic
          ? `For static trailing slot "${prefix}" (negOffset=-${slot.negOffset}, role=${slot.role}, ~${slot.estimatedTokens} tok), should we hoist it into the frozen prefix to eliminate deadzone overflow, or keep it at the tail?`
          : slot.singleTurnBaseline
            ? `On this baseline turn, for trailing slot "${prefix}" (negOffset=-${slot.negOffset}, role=${slot.role}, ~${slot.estimatedTokens} tok), should we freeze its base version in the leading prefix and append only future incremental diffs to the tail (ideal for static rules/lore or growing long-term memory/summaries to prevent Turn 1 cache misses), or keep the whole message at the tail?`
            : `For mutating trailing slot "${prefix}" (negOffset=-${slot.negOffset}, role=${slot.role}, ~${slot.estimatedTokens} tok), should we freeze its base version in the prefix and append only per-turn incremental diffs to the tail (ideal for growing long-term memory/summaries), or keep the whole message at the tail?`,
        criteria: slot.isStatic ? TAIL_STATIC_ACTION_CRITERIA : TAIL_MUTATING_ACTION_CRITERIA,
      };

      if (slot.role !== 'system' && !slot.reviewAssistant) {
        questions[`${prefix}_role`] = {
          type: 'choice',
          instructions: `If slot "${prefix}" is moved into the frozen prefix, should it become role="system" (to join the leading systemInstruction cache block) or keep its original role="${slot.role}"?`,
          criteria: TAIL_ROLE_CRITERIA,
        };
      }

      if (!slot.isStatic) {
        questions[`${prefix}_update_mode`] = {
          type: 'choice',
          instructions: `How does slot ${prefix} change across turns?`,
          criteria: TAIL_UPDATE_MODE_CRITERIA,
        };
      }

      questions[`${prefix}_recency`] = {
        type: 'noul',
        instructions: `For slot "${prefix}", would moving it out of the trailing tail noticeably harm reply quality or format adherence?`,
        criteria: TAIL_RECENCY_CRITERIA,
      };
    }

    const totalBytes = utf8ByteLength(JSON.stringify({ model, state, questions }));
    if (totalBytes <= maxBytes || previewBudget <= 120) {
      break;
    }
    previewBudget = Math.max(120, Math.floor(previewBudget * 0.55));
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
      updateMode: null,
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
  } else if (
    slot.singleTurnBaseline &&
    actionAns?.choice === 'keep_at_tail' &&
    Number.isFinite(actionAns.confidence) &&
    Number.isFinite(recencyAns?.noul) &&
    Number(slot.estimatedTokens || 0) >= 2000 &&
    recencyProb <= 0.45 &&
    actionConfidence < 0.85
  ) {
    action = 'freeze_base_and_diff';
    fallbackReason = 'deadzone_low_recency_override';
  }

  const roleConfidence = Number(roleAns?.confidence ?? 0);
  const hoistRole =
    slot.role === 'system'
      ? 'system'
      : !slot.reviewAssistant && roleAns?.choice === 'system' && roleConfidence >= 0.55
        ? 'system'
        : 'keep_role';

  const mode = answers?.[`${prefix}_update_mode`]?.choice;
  return {
    negOffset: slot.negOffset,
    slotIdx: slot.slotIdx,
    role: slot.role,
    isStatic: Boolean(slot.isStatic),
    action,
    hoistRole,
    updateMode: !slot.isStatic && Object.hasOwn(TAIL_UPDATE_MODE_CRITERIA, mode) ? mode : null,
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
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      latencyMs: 0,
      callCount: 0,
    };
  }

  const payload = buildTailLayoutPayload(list, contextInfo, settings);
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
      latencyMs: res.latencyMs || 0,
      batchBytes: res.batchBytes,
      ...(Number.isSafeInteger(res.questionCount) && res.questionCount > 0
        ? { batchQuestions: res.questionCount }
        : {}),
      callCount: 1,
    };
  }

  const decisions = payload.evaluatedSlots.map((slot, idx) =>
    interpretTailLayoutDecision(slot, res.answers, idx)
  );
  const complete =
    Boolean(contextInfo.singleTurnBaseline) &&
    decisions.every((_, i) => {
      const a = res.answers?.[`s${i}_action`];
      const probabilities = [a?.confidence, res.answers?.[`s${i}_recency`]?.noul];
      const roleKey = `s${i}_role`;
      if (payload.questions[roleKey]) {
        const r = res.answers?.[roleKey];
        if (!['keep_role', 'system'].includes(r?.choice)) return false;
        probabilities.push(r.confidence);
      }
      return (
        ['keep_at_tail', 'freeze_base_and_diff'].includes(a?.choice) &&
        probabilities.every((x) => Number.isFinite(x) && x >= 0 && x <= 1)
      );
    });
  let kept = Number(contextInfo.estimatedPostTokens || 0);
  const budget = contextInfo.postBudgetTokens ?? DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS;
  if (complete) {
    const candidates = [];
    for (const [i, d] of decisions.entries()) {
      const tokens = Number(payload.evaluatedSlots[i]?.estimatedTokens || 0);
      if (d.action !== 'keep_at_tail') {
        kept -= tokens;
      } else if (
        !d.locked &&
        d.role !== 'assistant' &&
        d.hoistRole === 'system' &&
        d.recencyProb <= 0.35 &&
        d.actionConfidence < TAIL_LAYOUT_MIN_CONF
      ) {
        if (d.role === 'system') d.budgetEligible = true;
        candidates.push({ d, tokens });
      }
    }
    candidates.sort((a, b) => b.tokens - a.tokens || a.d.recencyProb - b.d.recencyProb);
    for (const { d, tokens } of candidates) {
      if (kept <= budget) break;
      d.action = 'freeze_base_and_diff';
      d.fallbackReason = 'tail_budget_override';
      kept -= tokens;
    }
  }

  return {
    ok: true,
    decisions,
    resolvedModel: res.resolvedModel || payload.model,
    usage: {
      inputTokens: res.usage?.inputTokens || 0,
      outputTokens: res.usage?.outputTokens || 0,
      costUsd: res.usage?.costUsd || 0,
    },
    latencyMs: res.latencyMs || 0,
    batchBytes: res.batchBytes,
    callCount: 1,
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
function buildTailRefinementPayload(candidates, tailContext = {}, settings = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = settings?.maxStateBytes || 24000;
  const list = selectTopRefinementCandidates(candidates, 8);

  let previewBudget = 560;
  let state = null;
  let questions = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    state = {
      task: 'Refine a large per-turn tail delta block to eliminate bloat and redundant noise so the prompt tail stays compact for implicit caching. CRITICAL RULE: Never drop or discard long-term memory (memory_summary) entries; memory_summary items may ONLY be kept as-is or tightened to a strictly complete minimal boundary that still contains the full newly added/changed memory content.',
      tailContext: {
        preliminaryDeltaTokens: Number(tailContext.preliminaryDeltaTokens || 0),
        keptPostTokens: Number(tailContext.keptPostTokens || 0),
        deadzoneTokenLimit: 2049,
      },
      candidates: list.map((c, idx) => ({
        key: `r${idx}`,
        hunkId: c.hunkId,
        sourceCategory: c.sourceCategory,
        positionLabel: c.positionLabel || null,
        selectedLevel: c.selectedLevel || null,
        selectedTokens: c.selectedTokens || 0,
        selectedPreview: truncatePreview(c.selectedText || '', previewBudget),
        ...(c.minimalText
          ? {
              minimalLevel: c.minimalLevel,
              minimalTokens: c.minimalTokens || 0,
              minimalPreview: truncatePreview(
                c.minimalText,
                Math.max(120, Math.floor(previewBudget * 0.6))
              ),
            }
          : {}),
      })),
    };

    questions = {};
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const prefix = `r${i}`;
      const isMemory = c.sourceCategory === 'memory_summary';
      const hasMinimal = Boolean(
        c.minimalText && c.selectedText && c.minimalText.length < c.selectedText.length
      );

      const criteria = {
        keep_selected:
          'The currently selected block needs its full surrounding context to remain clear and accurate; keep it unchanged.',
      };
      if (hasMinimal) {
        criteria.tighten_to_minimal =
          'The smaller minimal candidate already contains the complete meaningful change clearly on its own; tighten to minimal to save tail delta tokens without losing information.';
      }
      if (!isMemory) {
        criteria.drop_redundant_noise =
          'This non-memory item is redundant, already covered elsewhere, or minor cosmetic/formatting churn that can be safely omitted from the tail delta.';
      }

      questions[`${prefix}_refine`] = {
        type: 'choice',
        instructions: isMemory
          ? `For long-term memory entry "${prefix}" (${c.hunkId}, ~${c.selectedTokens} tok), NEVER drop it. Choose whether to keep the selected block or tighten it to the minimal candidate (~${c.minimalTokens || c.selectedTokens} tok) if the minimal block is completely self-contained.`
          : `For tail delta entry "${prefix}" (${c.hunkId}, category=${c.sourceCategory}, ~${c.selectedTokens} tok), choose whether to keep it, tighten to minimal${hasMinimal ? ` (~${c.minimalTokens} tok)` : ''}, or drop it as redundant noise.`,
        criteria,
      };
    }

    const totalBytes = utf8ByteLength(JSON.stringify({ model, state, questions }));
    if (totalBytes <= maxBytes || previewBudget <= 120) {
      break;
    }
    previewBudget = Math.max(120, Math.floor(previewBudget * 0.55));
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
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      latencyMs: 0,
      callCount: 0,
    };
  }

  const payload = buildTailRefinementPayload(list, tailContext, settings);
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
      latencyMs: res.latencyMs || 0,
      batchBytes: res.batchBytes,
      ...(Number.isSafeInteger(res.questionCount) && res.questionCount > 0
        ? { batchQuestions: res.questionCount }
        : {}),
      callCount: 1,
    };
  }

  const decisions = payload.evaluatedCandidates.map((c, idx) =>
    interpretTailRefinementDecision(c, res.answers, idx)
  );

  return {
    ok: true,
    decisions,
    resolvedModel: res.resolvedModel || payload.model,
    usage: {
      inputTokens: res.usage?.inputTokens || 0,
      outputTokens: res.usage?.outputTokens || 0,
      costUsd: res.usage?.costUsd || 0,
    },
    latencyMs: res.latencyMs || 0,
    batchBytes: res.batchBytes,
    callCount: 1,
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
function cloneMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  for (const k of [
    'multimodals',
    'images',
    'content',
    'parts',
    'inlineData',
    'inline_data',
    'cache_control',
  ]) {
    if (msg[k] && typeof msg[k] === 'object') {
      copy[k] = JSON.parse(JSON.stringify(msg[k]));
    }
  }
  if (Array.isArray(msg.attr)) {
    copy.attr = [...msg.attr];
  }
  if (Array.isArray(msg.thoughts)) {
    copy.thoughts = [...msg.thoughts];
  }
  return copy;
}
function cloneMessages(messages) {
  return Array.isArray(messages) ? messages.map(cloneMessage) : [];
}

const ASSISTANT_ARCHIVE_HEADER_RE =
  /^(?:<(?:memory|memories|world|lore|lorebook|archive|summary|recap|rules|world_rules|setting|settings|context|reference|knowledge)\b|#{1,4}\s+(?:post\s+)?(?:(?:world|lore|lorebook|memory|memories|rules|setting|settings|archive|summary|reference)\b|(?:세계관|로어북|장기기억|기억|요약|규칙|설정)(?![가-힣A-Za-z0-9_]))|\[(?:(?:memory|world|lore|lorebook|rules|archive|summary)\b|(?:장기기억|세계관|로어북|기억|요약|규칙|설정)(?![가-힣A-Za-z0-9_])))/i;

function mediaParts(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const parts = [];
  for (const k of ['multimodals', 'images', 'inlineData', 'inline_data']) {
    const v = msg[k];
    if (Array.isArray(v) ? v.length > 0 : Boolean(v)) parts.push([k, v]);
  }
  for (const k of ['content', 'parts']) {
    if (!Array.isArray(msg[k])) continue;
    msg[k].forEach((p, i) => {
      if (
        p &&
        typeof p === 'object' &&
        (p.inlineData ||
          p.inline_data ||
          p.image_url ||
          p.imageUrl ||
          p.source ||
          p.base64 ||
          (p.type && !['text', 'input_text', 'output_text'].includes(p.type)))
      ) {
        parts.push([k, i, p]);
      }
    });
  }
  return parts;
}
function multimodalFingerprint(msg) {
  const parts = mediaParts(msg);
  return parts.length > 0 ? hashText(parts) : '';
}
function hasMultimodal(msg) {
  return mediaParts(msg).length > 0;
}
function cacheStamp(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const parts = Array.isArray(msg.content)
    ? msg.content.flatMap((p, i) =>
        p && typeof p === 'object' && p.cache_control ? [[i, p.cache_control]] : []
      )
    : [];
  return msg.cachePoint != null || msg.cache_control || parts.length > 0
    ? hashText([msg.cachePoint ?? null, msg.cache_control ?? null, parts])
    : '';
}
function getTailSlotLockReason(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (
    msg.cachePoint === true ||
    (msg.cache_control && typeof msg.cache_control === 'object') ||
    (Array.isArray(msg.content) && msg.content.some((p) => p && typeof p === 'object' && p.cache_control))
  ) {
    return 'cache_breakpoint';
  }
  if (msg.role !== 'assistant') return null;
  const s = typeof msg.content === 'string' ? msg.content.trim() : '';
  return s.length >= 800 && ASSISTANT_ARCHIVE_HEADER_RE.test(s) ? null : 'assistant_tail_card';
}

function stripContentPartCacheControl(content) {
  if (!Array.isArray(content)) return content;
  let mutated = false;
  const cleaned = content.map((part) => {
    if (part && typeof part === 'object' && Object.prototype.hasOwnProperty.call(part, 'cache_control')) {
      mutated = true;
      const { cache_control: _ignored, ...rest } = part;
      return rest;
    }
    return part;
  });
  return mutated ? cleaned : content;
}
function messageFingerprint(msg) {
  if (!msg || typeof msg !== 'object') return 'null';
  const role = String(msg.role || '');
  const semanticContent = Array.isArray(msg.content)
    ? stripContentPartCacheControl(msg.content)
    : msg.content;
  const content =
    typeof semanticContent === 'string' ? semanticContent : JSON.stringify(semanticContent ?? '');
  const parts = Array.isArray(msg.parts) ? JSON.stringify(msg.parts) : '';
  const name = typeof msg.name === 'string' ? msg.name : '';
  const mm = multimodalFingerprint(msg);
  return hashText(`${role}\x00${name}\x00${mm}\x00${content}\x00${parts}`);
}
function rawMessagesHash(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return hashText(
    list
      .map((m) => `${m?.memo || ''}:${m?.removable === true ? '1' : ''}:${cacheStamp(m)}:${messageFingerprint(m)}`)
      .join('\n')
  );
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
function isSystemizedChatTurn(msg, chatMessageIds = null) {
  if (!msg || typeof msg !== 'object' || msg.role !== 'system') return false;
  if (isNewChatMarker(msg) || isJevcacheSyntheticMessage(msg)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (typeof msg.memo === 'string' && (NON_CHAT_MEMOS.has(msg.memo) || msg.memo === 'lorebook')) {
    return false;
  }
  if (msg.removable === true) return true;
  if (chatMessageIds && chatMessageIds.size > 0 && typeof msg.memo === 'string') {
    return chatMessageIds.has(msg.memo.trim());
  }
  return false;
}

function systemStart(list, ids, marker) {
  if (marker >= 0) return marker + 1;
  const turn = (m) => isSystemizedChatTurn(m, ids);
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (isChatTurnMessage(m, ids)) return i + 1;
    if (!turn(m)) continue;
    const next = list[i + 1];
    if (
      (typeof m.memo === 'string' && ids?.has(m.memo.trim())) ||
      !next ||
      turn(next) ||
      isChatTurnMessage(next, ids) ||
      (next.role === 'assistant' &&
        !next.memo &&
        next.removable !== true &&
        list[i + 2] &&
        (turn(list[i + 2]) || isChatTurnMessage(list[i + 2], ids)))
    ) {
      return i;
    }
  }
  return list.length;
}

function cutsSystemTurn(list, count, chatMessageIds = null, exceptIdx = -1) {
  const start = systemStart(list, chatMessageIds, list.findIndex(isNewChatMarker));
  const from = Math.max(start, list.length - count);
  for (let i = from; i < list.length; i++) {
    if (i === exceptIdx) continue;
    if (isSystemizedChatTurn(list[i], chatMessageIds)) return true;
  }
  return false;
}
function cutsVerifiedChatTurn(messages, part, postCount, ctx) {
  if (!part || part.chatEnd < 0 || !Number.isInteger(postCount) || postCount <= 0) return false;
  const cutStart = messages.length - postCount;
  if (cutStart > part.chatEnd) return false;
  // Ignore inferred activeNeg. Markerless fallback alone cannot verify a turn.
  return part.chatIndices.some((idx) =>
    idx >= cutStart &&
    (part.rescuedAnchors?.has(idx) || isProtectedTailTurn(messages[idx], null, ctx))
  );
}

const REMOVABLE_MEMORY_HEADER_RE = /^\s*(?:\[Memory\]|<memories?>|<memory_summary>)/i;
function isRemovableMemoryCard(msg, chatMeta = null) {
  if (!msg || msg.role !== 'user' || msg.removable !== true || typeof msg.content !== 'string') {
    return false;
  }
  const hasNonChatMemo = typeof msg.memo === 'string' && NON_CHAT_MEMOS.has(msg.memo);
  if (msg.memo && !hasNonChatMemo) return false;
  if (!hasNonChatMemo && !REMOVABLE_MEMORY_HEADER_RE.test(msg.content)) return false;
  const last = typeof chatMeta?.lastActiveUserData === 'string' ? chatMeta.lastActiveUserData : '';
  return (
    !last ||
    msg.content.trim().replace(/\r\n?/g, '\n') !== last.trim().replace(/\r\n?/g, '\n')
  );
}

function isProtectedTailTurn(msg, neg, ctx = null) {
  if (!msg) return false;
  if (ctx && Number.isInteger(ctx.activeNeg) && neg === ctx.activeNeg) return true;
  if (typeof msg.memo === 'string' && ctx?.chatMessageIds && ctx.chatMessageIds.has(msg.memo)) {
    return true;
  }
  return msg.removable === true && !isRemovableMemoryCard(msg, ctx?.chatMeta);
}
function partitionMessages(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  let chatIndices = [];
  const rescuedAnchors = new Map();
  const newChatIdx = list.findIndex(isNewChatMarker);
  const start = systemStart(list, chatMessageIds, newChatIdx);
  let systemHistory = false;

  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const sysTurn = i >= start && isSystemizedChatTurn(m, chatMessageIds);
    if (sysTurn) systemHistory = true;
    if (sysTurn || isChatTurnMessage(m, chatMessageIds)) {
      chatIndices.push(i);
    }
  }

  // Keep removable `[Memory]` cards out of `chatIndices` whenever real chat turns already exist
  // (while preserving single-marker templates where `[Memory]` is the only marked message).
  const realTurns = chatIndices.filter((i) => !isRemovableMemoryCard(list[i], chatMeta));
  if (realTurns.length > 0) {
    chatIndices = realTurns;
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
      (curLastMsg.role === 'user' || systemHistory) &&
      ((lastActiveUserChatId && curLastMsg.memo === lastActiveUserChatId) ||
        String(curLastMsg.content || '').replace(/\r\n?/g, '\n').includes(normTarget));

    if (!alreadyCovered) {
      const maxWrapperLen = Math.max(1500, normTarget.length * 4);
      let exactOrSuffixIdx = -1;
      let boundedIdx = -1;
      for (let i = list.length - 1; i > curLastIdx; i--) {
        const m = list[i];
        if (isRemovableMemoryCard(m, chatMeta)) continue;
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
        const usesMemo = chatIndices.some(
          (j) => j !== chosenIdx && chatMessageIds?.has(list[j]?.memo)
        );
        rescuedAnchors.set(
          chosenIdx,
          usesMemo && lastActiveUserChatId && chatMessageIds?.has(lastActiveUserChatId)
            ? lastActiveUserChatId
            : getTurnMessageId(list[chosenIdx], chosenIdx)
        );
      }
    }
  }

  // Fallback when both `removable` and `memo` markers were stripped:
  // If a `[Start a new chat]` / `NewChat` marker exists, only scan after it so pre-chat
  // [OOC]/character/lorebook user+assistant blocks are never misclassified as chat turns.
  if (chatIndices.length === 0) {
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

  let cardIdx = chatEnd - 1;
  const prior = chatIndices.at(-2) ?? chatEnd - 2;
  while (cardIdx > prior && list[cardIdx]?.role === 'system') cardIdx -= 1;
  const card = cardIdx > prior ? list[cardIdx] : null;
  const depthOne = Boolean(
    card &&
      (chatIndices.length > 1 || list[cardIdx - 1]?.role !== 'user') &&
      card.role === 'assistant' &&
      !card.memo &&
      card.removable !== true &&
      getTailSlotLockReason(card) === 'assistant_tail_card'
  );
  const fixedPostCount = systemHistory ? (depthOne ? list.length - cardIdx : 0) : null;

  return {
    chatIndices,
    chatStart,
    trailingChatStart,
    hasSplitChatRanges: trailingChatStart > chatStart,
    hasExplicitMarkers,
    rescuedAnchors,
    chatEnd,
    postChatStart,
    fixedPostCount,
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
function findActiveUserTurn(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  for (let i = part.chatIndices.length - 1; i >= 0; i--) {
    const idx = part.chatIndices[i];
    const m = list[idx];
    if (m && m.role === 'user' && !isContinueMessage(m)) {
      return {
        index: idx,
        id: part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx),
        role: 'user',
        message: m,
        messageHash: messageFingerprint(m),
      };
    }
  }
  return null;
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
function detectContinueRequest(messages, prevRawMessages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return false;
  // Explicit RisuAI continue sentinel
  for (let i = list.length - 1; i >= Math.max(0, list.length - 3); i--) {
    if (isContinueMessage(list[i])) return true;
  }
  // Trailing chat message is assistant ONLY when it is the exact same assistant turn as before
  // (true "Continue" on the same response, NOT a brand new turn in empty-input RP).
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  if (part.chatEnd >= 0 && list[part.chatEnd]?.role === 'assistant') {
    if (Array.isArray(prevRawMessages) && prevRawMessages.length > 0) {
      const prevPart = partitionMessages(prevRawMessages, chatMessageIds, chatMeta);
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

  // A newly surfaced `[Start a new chat]` marker (optionally accompanied by pre-chat memory/RAG
  // cards) shifts the retained DB-backed chat right by `growth`. Never mistake that shifted
  // conversation for a trailing post-chat suffix.
  const growth = currLen - prevLen;
  if (prevNewChatIdx < 0 && growth >= 1 && chatMessageIds?.size > 0) {
    const currNewChatIdx = curr.findIndex(isNewChatMarker);
    if (currNewChatIdx >= 0 && currNewChatIdx < currLen - 1) {
      const prevStart = currNewChatIdx + 1 - growth;
      let matchedDbTurns = 0;
      let allDbAligned = true;
      for (let pIdx = Math.max(0, prevStart); pIdx < prevLen; pIdx++) {
        const pm = prev[pIdx];
        const cm = curr[pIdx + growth];
        const pmIsDb = Boolean(typeof pm?.memo === 'string' && chatMessageIds.has(pm.memo));
        const cmIsDb = Boolean(typeof cm?.memo === 'string' && chatMessageIds.has(cm.memo));
        if (pmIsDb || cmIsDb) {
          if (!pmIsDb || !cmIsDb || pm.memo !== cm.memo) {
            allDbAligned = false;
            break;
          }
          matchedDbTurns += 1;
        }
      }
      if (allDbAligned && matchedDbTurns >= 2) {
        return { postCount: 0, exactMatchCount: 0 };
      }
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
    if (cutsSystemTurn(prev, k, chatMessageIds) || cutsSystemTurn(curr, k, chatMessageIds)) {
      return { postCount: 0, exactMatchCount: 0 };
    }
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
  if (cutsSystemTurn(prev, count, chatMessageIds) || cutsSystemTurn(curr, count, chatMessageIds)) return 0;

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
function tailChurnKey(role, signature) {
  const line = signature?.firstLine;
  if (line && line.length >= 6) return hashText(`${role || 'user'}\0${line}`);
  if (signature?.openingTag) return hashText(`${role || 'user'}\0tag\0${signature.openingTag}`);
  return null;
}
function tailChurnIndices(rawPost) {
  const byKey = new Map();
  rawPost.forEach((msg, i) => {
    const key = tailChurnKey(msg?.role, extractTailSlotSignature(msg));
    if (key) byKey.set(key, byKey.has(key) ? -1 : i);
  });
  return byKey;
}
function resolveChurnKeeps(rawPost, tailChurn, { includePending = false } = {}) {
  const indices = new Set();
  let tokens = 0;
  const keep = (v) => v === 'keep' || (includePending && v === 2);
  if (tailChurn && Object.values(tailChurn).some(keep)) {
    for (const [key, i] of tailChurnIndices(rawPost)) {
      if (i < 0 || !keep(tailChurn[key])) continue;
      indices.add(i);
      tokens += messageContentTokens(rawPost[i]);
    }
  }
  return { indices, tokens };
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
  { chatMessageIds = null, chatMeta = null, activeTurnIndex = -1 } = {}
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
    const estimatedTokens = messageContentTokens(cm);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = getTailSlotLockReason(cm) || getTailSlotLockReason(pm);

    if (
      (!isStatic && newTailFps.has(prevFp)) ||
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      (cm?.removable === true && !isRemovableMemoryCard(cm, chatMeta)) ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (lockReason) {
      lockedKeepAtTail = true;
    } else if (hasMultimodal(cm) || hasMultimodal(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm) || isContinueMessage(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isJevcacheSyntheticMessage(cm) || isNewChatMarker(cm)) {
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

function isInteriorAssistant(list, start, i, meta) {
  const m = list[i];
  const stored = meta?.storeTurnFingerprints;
  if (
    i >= start + 2 &&
    i + 3 < list.length &&
    !m.memo &&
    !m.removable &&
    typeof m.content === 'string' &&
    stored?.size > 0 &&
    !stored.has(`assistant\0${m.content.trim()}`) &&
    list.slice(i + 1).some((x) => x?.role === 'assistant')
  ) return true;

  // A system-led post may also contain two large assistant cards before a user footer.
  const last = list.at(-1);
  if (
    !stored?.size ||
    list[start]?.role !== 'system' ||
    i <= start ||
    i >= list.length - 1 ||
    last?.role !== 'user' ||
    last.memo ||
    last.removable ||
    isContinueMessage(last) ||
    isNewChatMarker(last) ||
    isJevcacheSyntheticMessage(last) ||
    hasMultimodal(last)
  ) return false;

  const isLargeCard = (x) =>
    x?.role === 'assistant' &&
    !x.memo &&
    !x.removable &&
    typeof x.content === 'string' &&
    getTailSlotLockReason(x) === 'assistant_tail_card' &&
    !hasMultimodal(x) &&
    !isContinueMessage(x) &&
    !isNewChatMarker(x) &&
    !isJevcacheSyntheticMessage(x) &&
    !stored.has('assistant\0' + x.content.trim()) &&
    messageContentTokens(x) >= BASELINE_TAIL_OPT_MIN_TOKENS;

  if (!isLargeCard(m)) return false;
  for (let j = start + 1; j < list.length - 1; j++) {
    if (j !== i && isLargeCard(list[j])) return true;
  }
  return false;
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
  { chatMessageIds = null, chatMeta = null, activeTurnIndex = -1, chatCount = 0 } = {}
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
    const estimatedTokens = messageContentTokens(cm);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = getTailSlotLockReason(cm);
    const reviewAssistant =
      lockReason === 'assistant_tail_card' &&
      chatCount > 0 &&
      activeTurnIndex === curr.length - count - 1 &&
      estimatedTokens >= BASELINE_TAIL_OPT_MIN_TOKENS &&
      isInteriorAssistant(curr, curr.length - count, cIdx, chatMeta);
    if (reviewAssistant) lockReason = null;

    if (
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      (cm?.removable === true && !isRemovableMemoryCard(cm, chatMeta)) ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (lockReason) {
      lockedKeepAtTail = true;
    } else if (hasMultimodal(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isJevcacheSyntheticMessage(cm) || isNewChatMarker(cm)) {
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
      reviewAssistant,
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
    while (
      leadingSysEnd < out.length &&
      out[leadingSysEnd]?.role === 'system' &&
      (preNewChatMsgs.length === 0 || !isNewChatMarker(out[leadingSysEnd]))
    ) {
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
function matchTailSlotsInPostMessages(tailPlan, postMessages, ctx = null) {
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

  // Previous-post diff matching can pass a reduced context.
  let excluded = ctx?.churnKeepIndices;
  if (!excluded && tailPlan.slots.some((s) => s?.churnKeep)) {
    const kept = {};
    for (const s of tailPlan.slots) {
      if (s?.churnKeep) kept[tailChurnKey(s.role, s.signature)] = 'keep';
    }
    excluded = resolveChurnKeeps(list, kept).indices;
  }
  const isEligibleCandidate = (slot, idx) => {
    if (excluded?.has(idx)) return false;
    const msg = list[idx];
    if (!msg || msg.role !== slot.role) return false;
    const lock = getTailSlotLockReason(msg);
    if (slot.reviewAssistant) {
      if (
        lock === 'cache_breakpoint' ||
        idx !== slot.slotIdx ||
        (ctx?.activeNeg != null && ctx.activeNeg <= list.length) ||
        !isInteriorAssistant(list, 0, idx, ctx?.chatMeta) ||
        messageContentTokens(msg) < BASELINE_TAIL_OPT_MIN_TOKENS
      ) {
        return false;
      }
    } else if (lock) {
      return false;
    }
    if (hasMultimodal(msg) || isContinueMessage(msg) || isNewChatMarker(msg) || isJevcacheSyntheticMessage(msg)) {
      return false;
    }
    return !isProtectedTailTurn(msg, list.length - idx, ctx);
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
      if (isEligibleCandidate(s, idx)) {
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
      if (!isEligibleCandidate(s, idx)) continue;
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
    if (s.reviewAssistant || s.action !== 'freeze_base_and_diff') continue;
    const sigChars = Number(s.signature?.chars || 0);
    if (sigChars < 1200) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    const nearbyLarge = [];
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!isEligibleCandidate(s, idx)) continue;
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
    if (idx >= 0 && idx < count && !matchedPostIndices.has(idx) && isEligibleCandidate(s, idx)) {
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
  { hasPriorNonSystem = false, ctx = null } = {}
) {
  const list = Array.isArray(postMessages) ? postMessages : [];
  if (
    !tailPlan ||
    !Array.isArray(tailPlan.slots) ||
    tailPlan.slots.length === 0 ||
    tailPlan.postCount <= 0 ||
    list.length === 0
  ) {
    const keptEstimatedTokens = historyTokens(list);
    return {
      keptPostMessages: cloneMessages(list),
      keptOriginalIndices: list.map((_, idx) => idx),
      strippedNegOffsets: [],
      matchedByNegOffset: new Map(),
      keptEstimatedTokens,
    };
  }

  const matchInfo = matchTailSlotsInPostMessages(tailPlan, list, ctx);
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
  const keptEstimatedTokens = historyTokens(keptPostMessages);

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
    churnKeepIndices = null,
    churnKeepTokens = 0,
    hasPriorNonSystem = false,
    chatMessageIds = null,
    chatMeta = null,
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

  const explicitKeepSlots = Array.isArray(activeTailPlan?.slots)
    ? activeTailPlan.slots.filter((s) => s && !s.churnKeep && s.action === 'keep_at_tail')
    : [];

  const matchesExplicitKeepWithoutBalloon = (rawMsg, kIdx, tok, approved) => {
    if (explicitKeepSlots.length === 0) return false;
    const currChars = typeof rawMsg?.content === 'string' ? rawMsg.content.length : 0;
    const rawNeg = rawList.length - kIdx;
    for (const ks of explicitKeepSlots) {
      if (ks === approved) continue;
      if (ks.lockReason === 'active_turn_slot' && isRemovableMemoryCard(rawMsg, chatMeta)) continue;
      if (ks.role && rawMsg.role !== ks.role) continue;
      if (
        rawMsg.role === 'system' &&
        ks.locked === false &&
        (ks.unevaluated ?? (ks.lockReason === null && ks.actionConfidence === undefined))
      ) {
        continue;
      }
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
    if (churnKeepIndices?.has(kIdx)) continue;
    const rawMsg = rawList[kIdx];
    if (!rawMsg) continue;
    const content = typeof rawMsg.content === 'string' ? rawMsg.content : '';
    const tok = estimateTokens(content);
    const approved =
      rawMsg.role === 'system' &&
      explicitKeepSlots.find(
        (s) =>
          s.budgetHash &&
          s.signature?.chars > 0 &&
          content.length >= s.signature.chars &&
          (s.slotIdx === kIdx || s.negOffset === rawList.length - kIdx) &&
          hashText(content.slice(0, s.signature.chars)) === s.budgetHash
      );
    if (tok < minSlotTokens && !approved) continue;
    if (kIdx === activeTurnIndexInPost) continue;
    if (getTailSlotLockReason(rawMsg)) continue;
    if (rawMsg.removable === true && !isRemovableMemoryCard(rawMsg, chatMeta)) continue;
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
    if (matchesExplicitKeepWithoutBalloon(rawMsg, kIdx, tok, approved)) continue;
    candidates.push({ pos, kIdx, rawMsg, tok, updateMode: approved?.updateMode ?? null });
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
  let remainingTokens = Math.max(0, keptEstimatedTokens - churnKeepTokens);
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
      updateMode: cand.updateMode,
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
      updateMode: planSlot.updateMode,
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
  const nextKeptEstimatedTokens = historyTokens(sealedKept.messages);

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
function validateTailPlan(tailPlan, currRawMessages, postCount, ctx = null, diagOut = null) {
  const fail = (reason) => {
    if (diagOut) diagOut.reason = reason;
    return false;
  };
  if (
    !tailPlan ||
    tailPlan.version !== TAIL_PLAN_VERSION ||
    !Array.isArray(tailPlan.slots) ||
    !Number.isInteger(tailPlan.postCount) ||
    tailPlan.postCount <= 0 ||
    !Number.isInteger(postCount) ||
    postCount <= 0
  ) {
    return fail('invalid_args');
  }
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (curr.length <= postCount + 1) return fail('too_short');
  const currPart = partitionMessages(curr, ctx?.chatMessageIds || null, ctx?.chatMeta || null);
  const exceptIdx =
    currPart.fixedPostCount > 0 && currPart.fixedPostCount === postCount ? currPart.chatEnd : -1;
  if (cutsSystemTurn(curr, postCount, ctx?.chatMessageIds || null, exceptIdx)) {
    return fail('cuts_system_turn');
  }

  const activeSlots = tailPlan.slots.filter(
    (s) => s && (s.action === 'hoist_static_to_prefix' || s.action === 'freeze_base_and_diff')
  );
  if (activeSlots.length === 0) return postCount >= tailPlan.postCount || fail('post_shrunk');

  const hasSignatures = activeSlots.some((s) => Boolean(s.signature?.headText));
  if (!hasSignatures) {
    if (postCount < tailPlan.postCount || curr.length <= tailPlan.postCount + 1) {
      return fail('post_shrunk');
    }
    for (const s of activeSlots) {
      if (!Number.isInteger(s.negOffset) || s.negOffset < 1 || s.negOffset > tailPlan.postCount) {
        return fail('legacy_slot_mismatch');
      }
      const cm = curr[curr.length - s.negOffset];
      if (!cm || isProtectedTailTurn(cm, s.negOffset, ctx)) return fail('legacy_slot_mismatch');
      if (cm.role !== s.role) return fail('role_changed');
      if (getTailSlotLockReason(cm) || hasMultimodal(cm) || isContinueMessage(cm) || isNewChatMarker(cm)) {
        return fail('legacy_slot_mismatch');
      }
    }
    return true;
  }

  const postSlice = curr.slice(-postCount);
  const matchInfo = matchTailSlotsInPostMessages(tailPlan, postSlice, ctx);

  // If a previously frozen slot is still present in `postSlice` but newly carries a cache
  // breakpoint (`cachePoint`/`cache_control`), invalidate the plan so it rebases cleanly
  // instead of duplicating the frozen `#1 system` copy alongside the live tail copy.
  for (const s of activeSlots) {
    if (matchInfo.matchesByNegOffset.has(s.negOffset)) continue;
    if (s.reviewAssistant) return fail('review_assistant_missing');
    const lockedStillPresent = postSlice.some(
      (m, idx) =>
        !matchInfo.matchedPostIndices.has(idx) &&
        m?.role === s.role &&
        getTailSlotLockReason(m) === 'cache_breakpoint' &&
        (!s.signature?.headText || scoreTailSlotSignature(s.signature, m) >= 0.45)
    );
    if (lockedStillPresent) return fail('cache_breakpoint_added');
    const roleChangedStillPresent = postSlice.some(
      (m, idx) =>
        !matchInfo.matchedPostIndices.has(idx) &&
        m?.role !== s.role &&
        Boolean(s.signature?.headText) &&
        scoreTailSlotSignature(s.signature, m) >= 0.65
    );
    if (roleChangedStillPresent) return fail('role_changed');
  }

  if (
    !matchInfo.baselineActiveCount &&
    ctx?.activeNeg === postCount + 1 &&
    tailPlan.source !== 'shifted_post'
  ) {
    return true;
  }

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

  if (checkMatched === 0) return fail('coverage_low');
  if (checkMatched === checkActive) return true;
  // Allow 1-2 transient cards (e.g. conditional lorebook) to disappear without invalidating the
  // entire Epoch tailPlan as long as the majority of frozen slots (>= 50% count AND >= 60% weight)
  // still match cleanly inside `postSlice`.
  return (
    (checkMatched >= Math.ceil(checkActive * 0.5) &&
      checkMatchedWeight >= checkTotalWeight * 0.6) ||
    fail('coverage_low')
  );
}
function getSlidingAnchor(state) {
  const turns = state?.ledger?.turns;
  const active = state?.lastActiveUserId;
  if (state?.historyCutoff?.chapters) return active;
  return active && turns?.at(-1)?.id === active && turns.some((t) => t?.pinnedToPrefix)
    ? active
    : null;
}

// An edit changes an anonymous ID. Require an unchanged history before the active turn.
function isAnonymousActiveReplacement(prev, curr, prevCount, currCount, slidingAnchor) {
  if (prev.length < 2 || prev.length !== curr.length) return false;
  if (prevCount > 0 && currCount > 0 && prevCount !== currCount) return false;
  const a = prev.at(-1);
  const b = curr.at(-1);
  return a.id !== slidingAnchor && a.id !== b.id &&
    a.id.startsWith('anon:') && b.id.startsWith('anon:') &&
    a.index === b.index && a.msg.role === b.msg.role &&
    !isContinueMessage(a.msg) && !isContinueMessage(b.msg) &&
    prev.slice(0, -1).every(({ id, fp }, i) => id === curr[i].id && fp === curr[i].fp);
}

function isMinorInPlaceAnonOpeningMutation(prev, curr, prevCount, currCount, slidingAnchor) {
  if (!Array.isArray(prev) || !Array.isArray(curr) || prev.length < 3 || curr.length <= prev.length) {
    return false;
  }
  if (prevCount > 0 && currCount > 0 && currCount <= prevCount) return false;
  const a = prev[0];
  const b = curr[0];
  if (
    !a ||
    !b ||
    a.id === slidingAnchor ||
    a.id === b.id ||
    !a.id.startsWith('anon:') ||
    !b.id.startsWith('anon:') ||
    a.index !== b.index ||
    a.msg?.role !== b.msg?.role ||
    (a.msg.role !== 'assistant' && a.msg.role !== 'user') ||
    a.msg?.memo !== b.msg?.memo ||
    !prev[1]?.id ||
    !curr[1]?.id ||
    prev[1].id !== curr[1].id ||
    hasMultimodal(a.msg) ||
    hasMultimodal(b.msg) ||
    cacheStamp(a.msg) ||
    cacheStamp(b.msg) ||
    isContinueMessage(a.msg) ||
    isContinueMessage(b.msg) ||
    typeof a.msg.content !== 'string' ||
    typeof b.msg.content !== 'string'
  ) {
    return false;
  }
  const sa = a.msg.content;
  const sb = b.msg.content;
  const maxLen = Math.max(sa.length, sb.length);
  if (maxLen <= 0) return false;
  const minLen = Math.min(sa.length, sb.length);
  let lcp = 0;
  while (lcp < minLen && sa[lcp] === sb[lcp]) lcp += 1;
  let lcs = 0;
  while (lcs < minLen - lcp && sa[sa.length - 1 - lcs] === sb[sb.length - 1 - lcs]) lcs += 1;
  if ((lcp + lcs) / maxLen < 0.75) return false;
  if (prev.at(-1).id.startsWith('anon:')) {
    const growth = curr.length - prev.length;
    if (
      (growth !== 1 && growth !== 2) ||
      !prev.slice(1).every((pe, k) => pe.id === curr[k + 1]?.id && pe.fp === curr[k + 1]?.fp)
    ) {
      return false;
    }
  }
  return true;
}

function inspectDeletedPriorLiveChat(
  prevState,
  prevById,
  currById,
  allStoreIds,
  disabledStoreIds,
  chatIdToIndex,
  minCurrStoreIdx
) {
  let hasAnyDeleted = false;
  let missingFromPrevCount = 0;
  if (!prevState || !allStoreIds || allStoreIds.size === 0) {
    return { hasAnyDeleted, missingFromPrevCount };
  }
  const priorIds = new Set([
    ...Object.keys(prevState.lastUserDbHashes || {}),
    ...Object.keys(prevState.chapterSourceHashes || {}),
    ...(Array.isArray(prevState.lastVisibleChatIds) ? prevState.lastVisibleChatIds : []),
  ]);
  for (const id of priorIds) {
    if (!id || currById.has(id)) continue;
    let deleted = false;
    if (!allStoreIds.has(id)) {
      deleted = true;
    } else if (disabledStoreIds && disabledStoreIds.has(id)) {
      const storeIdx = chatIdToIndex && chatIdToIndex.has(id) ? chatIdToIndex.get(id) : null;
      if (storeIdx === null || storeIdx >= minCurrStoreIdx) deleted = true;
    }
    if (!deleted) continue;
    hasAnyDeleted = true;
    if (!prevById.has(id)) missingFromPrevCount += 1;
  }
  return { hasAnyDeleted, missingFromPrevCount };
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

  const turns = Array.isArray(prevScopeState.ledger.turns) ? prevScopeState.ledger.turns : [];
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

    const prevPart = partitionMessages(prevScopeState.lastRawMessages, chatMessageIds, chatMeta);
    const currPart = partitionMessages(messages, chatMessageIds, chatMeta);
    const prevEntries = buildDisambiguatedEntries(prevScopeState.lastRawMessages, prevPart);
    const currEntries = buildDisambiguatedEntries(messages, currPart);

    if (currEntries.length > prevEntries.length) {
      return { isReroll: false, sameUserContent: false };
    }

    const prevLast = prevEntries.length > 0 ? prevEntries[prevEntries.length - 1] : null;
    const currLast = currEntries.length > 0 ? currEntries[currEntries.length - 1] : null;
    if (prevLast && currLast && prevLast.id !== currLast.id) {
      if (isAnonymousActiveReplacement(
        prevEntries, currEntries, prevStoreCount, currStoreCount, getSlidingAnchor(prevScopeState)
      )) {
        return {
          isReroll: true,
          sameUserContent: false,
          turnId: activeTurn.id,
          turnIndex: turns.at(-1)?.id === prevLast.id ? turns.length - 1 : -1,
        };
      }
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
    return { index: idx, id, fp: messageFingerprint(m), msg: m };
  });
}

// Only retain an omitted prompt while its original rendered text is still verifiable.
function frozenUserMatches(state, id, contentHash, turn) {
  const user = state.frozenSentPrefix?.find((m) => m.memo === id);
  if (
    !user ||
    user.role !== 'user' ||
    typeof user.content !== 'string' ||
    hasMultimodal(user) ||
    cacheStamp(user)
  ) {
    return false;
  }
  if (!turn) return hashText(user.content) === contentHash;
  if (!turn.text) return false;
  const suffix = '\n\n' + turn.text;
  if (user.content.endsWith(suffix)) {
    return hashText(user.content.slice(0, -suffix.length)) === contentHash;
  }
  return (
    hashText(user.content) === contentHash &&
    state.frozenSentPrefix.some((m) => m.name === DELTA_MSG_NAME && m.content === turn.text)
  );
}
function collectVisibleUserDbHashes(messages, meta) {
  if (!Array.isArray(messages) || !meta?.chatIdToHash?.size) return null;
  const out = {};
  let count = 0;
  for (const m of messages) {
    if (!m || m.role !== 'user' || typeof m.memo !== 'string') continue;
    const id = m.memo.trim();
    if (!id || !meta.chatIdToHash.has(id)) continue;
    out[id] = meta.chatIdToHash.get(id);
    count += 1;
  }
  return count > 0 ? out : null;
}
function collectVisibleChatDbIds(messages, meta) {
  if (!Array.isArray(messages) || !meta?.allChatIds?.size) return null;
  const seen = new Set();
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.memo !== 'string') continue;
    const id = m.memo.trim();
    if (!id || !meta.allChatIds.has(id)) continue;
    seen.add(id);
  }
  return seen.size > 0 ? [...seen] : null;
}
function inspectPreservedHiddenUsers(state, meta, messages) {
  const users = state?.preservedHiddenUsers;
  if (!users?.length) return null;
  if (!meta?.allChatIds || !meta.disabledChatIds) return 'hidden_user_state_changed';
  if (users.some(({ id }) => !meta.allChatIds.has(id) || meta.disabledChatIds.has(id))) {
    return 'past_chat_deleted';
  }
  return users.some(
    ({ id, sourceHash }) =>
      meta.chatIdToHash?.get(id) !== sourceHash || messages.some((m) => m.memo === id)
  )
    ? 'hidden_user_state_changed'
    : null;
}
function hasStalePreservedHiddenUsers(state, meta, messages) {
  return inspectPreservedHiddenUsers(state, meta, messages) !== null;
}

function matchesStrippedUserInGap(rawMsg, msg, dbHash, meta) {
  if (!rawMsg || typeof rawMsg.content !== 'string') return false;
  if (rawMsg.role !== 'user' && rawMsg.role !== 'system') return false;
  if (isJevcacheSyntheticMessage(rawMsg) || isRemovableMemoryCard(rawMsg, meta)) return false;
  if (typeof rawMsg.name === 'string' && rawMsg.name.startsWith('example_')) return false;
  if (typeof rawMsg.memo === 'string' && NON_CHAT_MEMOS.has(rawMsg.memo)) return false;

  const normMsg = msg.content.replace(/\r\n?/g, '\n');
  const normTarget = normMsg.trim();
  const normRaw = rawMsg.content.replace(/\r\n?/g, '\n');
  const normRawTrim = normRaw.trim();
  if (!normTarget || !normRawTrim) return false;
  if (ASSISTANT_ARCHIVE_HEADER_RE.test(normRawTrim)) return false;

  const matchesPayload = (candidate) => {
    if (typeof candidate !== 'string' || !candidate) return false;
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    return (
      candidate === normMsg ||
      trimmed === normTarget ||
      hashText(candidate) === dbHash ||
      hashText(trimmed) === dbHash ||
      (trimmed.includes('\n') && hashText(trimmed.replace(/\n/g, '\r\n')) === dbHash)
    );
  };

  if (
    rawMsg.content === msg.content ||
    hashText(rawMsg.content) === dbHash ||
    matchesPayload(normRaw)
  ) {
    return true;
  }

  const maxWrapperLen =
    rawMsg.role === 'system'
      ? Math.min(2000, normTarget.length + 120)
      : Math.min(2000, Math.max(normTarget.length + 240, normTarget.length * 4));
  if (normRawTrim.length > maxWrapperLen) return false;

  // Single-line speaker prefix (e.g. "User: <text>", "Player: <text>", "<Name>: <text>")
  const speakerMatch = normRawTrim.match(/^[^\n:：]{1,40}[:：][ \t]*([\s\S]+)$/);
  if (speakerMatch && matchesPayload(speakerMatch[1])) {
    return true;
  }

  // Tight single-tag wrapper (e.g. "<user><text></user>" or "<player_input><text></player_input>")
  const tagMatch = normRawTrim.match(/^<([a-zA-Z][\w-]{0,30})(?:\s[^>\n]{0,60})?>([\s\S]+)<\/\1>$/);
  if (tagMatch && matchesPayload(tagMatch[2])) {
    return true;
  }

  // Explicit paired bracket wrapper (e.g. "[Player input]\n<text>\n[/Player input]")
  const bracketPairMatch = normRawTrim.match(/^\[([^\n\[\]]{1,40})\][ \t]*\n([\s\S]+?)\n\[\/\1\]$/);
  if (bracketPairMatch && matchesPayload(bracketPairMatch[2])) {
    return true;
  }

  // Explicit single-line bracket header wrapper (e.g. "[Player input]\n<text>")
  const bracketHeadMatch = normRawTrim.match(/^\[[^\n\[\]]{1,40}\][ \t]*\n([\s\S]+)$/);
  if (bracketHeadMatch && matchesPayload(bracketHeadMatch[1])) {
    return true;
  }

  // Bounded suffix after newline (e.g. "header\n<text>")
  if (
    normTarget.length >= 4 &&
    normRawTrim.length > normTarget.length &&
    normRawTrim.endsWith(normTarget) &&
    normRawTrim[normRawTrim.length - normTarget.length - 1] === '\n'
  ) {
    return true;
  }

  // Bounded line-delimited wrapper (e.g. multi-line header/footer around <text>)
  if (
    normTarget.length >= 6 &&
    normRaw.length > normTarget.length &&
    hasLineBoundedText(normRaw, normTarget)
  ) {
    return true;
  }

  return false;
}

// One older user disappears while the DB appends exactly one reply and one prompt.
function hiddenLiveUser(prev, curr, pos, options, currRawMessages) {
  const { chatMeta: meta, prevState: state, prevStoreMessageCount: count } = options;
  if (
    !state ||
    !meta?.allChatIds ||
    !meta.disabledChatIds ||
    !meta.chatIdToHash ||
    !count ||
    meta.storeMessageCount !== count + 2 ||
    curr.length !== prev.length + 1 ||
    options.slidingAnchor ||
    state.historyCutoff?.chapters ||
    state.ledger?.turns?.some((t) => t.pinnedToPrefix)
  ) {
    return null;
  }

  const { id, msg } = prev[pos];
  const active = prev.at(-1);
  const live = (e) =>
    e.msg.memo === e.id && meta.allChatIds.has(e.id) && !meta.disabledChatIds.has(e.id);
  if (
    !live(prev[pos]) ||
    msg.role !== 'user' ||
    typeof msg.content !== 'string' ||
    !msg.content.trim() ||
    msg.content.length > 1500 ||
    hasMultimodal(msg) ||
    cacheStamp(msg) ||
    !live(active) ||
    active.msg.role !== 'user' ||
    !live(curr.at(-3)) ||
    !live(curr.at(-2)) ||
    curr.at(-2).msg.role !== 'assistant' ||
    !live(curr.at(-1)) ||
    curr.at(-1).msg.role !== 'user' ||
    new Set(prev.map((e) => e.id)).size !== prev.length ||
    new Set(curr.map((e) => e.id)).size !== curr.length ||
    !prev.every((e, i) => i === pos || e.id === curr[i - Number(i > pos)].id)
  ) {
    return null;
  }

  const contentHash = hashText(msg.content);
  const dbHash = meta.chatIdToHash.get(id);
  const expectedDbHash = state.lastUserDbHashes ? state.lastUserDbHashes[id] : contentHash;
  const tokens = estimateTokens(msg.content);
  const kept = state.preservedHiddenUsers || [];
  if (
    typeof dbHash !== 'string' ||
    !dbHash ||
    dbHash !== expectedDbHash ||
    tokens > 600 ||
    kept.length >= 24 ||
    kept.reduce((sum, u) => sum + u.tokens, tokens) > 4000 ||
    !frozenUserMatches(
      state,
      id,
      contentHash,
      state.ledger?.turns?.find((t) => t.id === id)
    )
  ) {
    return null;
  }
  if (pos === prev.length - 1 && meta.chatIdToIndex instanceof Map) {
    const prevSurvIdx = meta.chatIdToIndex.get(curr.at(-3).id);
    const hiddenIdx = meta.chatIdToIndex.get(id);
    const replyIdx = meta.chatIdToIndex.get(curr.at(-2).id);
    const nextUserIdx = meta.chatIdToIndex.get(curr.at(-1).id);
    if (
      !Number.isInteger(prevSurvIdx) ||
      !Number.isInteger(hiddenIdx) ||
      !Number.isInteger(replyIdx) ||
      !Number.isInteger(nextUserIdx) ||
      !(prevSurvIdx < hiddenIdx && hiddenIdx < replyIdx && replyIdx < nextUserIdx)
    ) {
      return null;
    }
  }
  if (Array.isArray(currRawMessages)) {
    const gapStart = pos > 0 ? curr[pos - 1].index + 1 : 0;
    const gapEnd = curr[pos].index;
    for (let i = gapStart; i < gapEnd; i++) {
      if (matchesStrippedUserInGap(currRawMessages[i], msg, dbHash, meta)) {
        return null;
      }
    }
  }
  return { id, sourceHash: dbHash, contentHash, tokens };
}
function detectRewrittenHistory(prevRawMessages, currRawMessages, chatMessageIds, options = {}) {
  const empty = {
    rewrittenCount: 0,
    deletedCount: 0,
    midDeletedCount: 0,
    frontTrimmedCount: 0,
    frontTrimmedIds: new Set(),
    hiddenLiveChatIds: new Set(),
    survivingChatIds: new Set(),
    chatCleared: false,
    anonOpeningMutated: false,
    untrackedTailOmission: false,
    rewrittenIndices: [],
    prevChatCount: 0,
    currChatCount: 0,
    firstTrimmedPrevIdx: -1,
    currSlidingStartIdx: -1,
    deleteDiag: null,
  };
  if (!Array.isArray(prevRawMessages) || !Array.isArray(currRawMessages)) {
    return empty;
  }

  const chatMeta = options?.chatMeta || null;
  const allStoreIds = chatMeta?.allChatIds || options?.liveChatMessageIds || null;
  const disabledStoreIds = chatMeta?.disabledChatIds || null;
  const chatIdToIndex = chatMeta?.chatIdToIndex || null;
  const hasLiveStore = Boolean(allStoreIds && allStoreIds.size > 0);
  const postCountOverride =
    Number.isInteger(options?.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : 0;

  const trimPostFromPart = (part, len) => {
    if (part.fixedPostCount != null) return part;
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
    partitionMessages(prevRawMessages, chatMessageIds, chatMeta),
    prevRawMessages.length
  );
  const currPart = trimPostFromPart(
    partitionMessages(currRawMessages, chatMessageIds, chatMeta),
    currRawMessages.length
  );

  const prevEntries = buildDisambiguatedEntries(prevRawMessages, prevPart);
  const currEntries = buildDisambiguatedEntries(currRawMessages, currPart);

  const prevById = new Map();
  for (const pe of prevEntries) {
    prevById.set(pe.id, pe);
  }

  const currById = new Map();
  let hasNewTailTurns = false;
  let minCurrStoreIdx = Infinity;
  for (const ce of currEntries) {
    if (!prevById.has(ce.id)) hasNewTailTurns = true;
    currById.set(ce.id, ce);
    if (chatIdToIndex && chatIdToIndex.has(ce.id)) {
      const sIdx = chatIdToIndex.get(ce.id);
      if (sIdx < minCurrStoreIdx) minCurrStoreIdx = sIdx;
    }
  }

  let effectiveMinCurrStoreIdx = minCurrStoreIdx;
  if (hasLiveStore && chatIdToIndex && currPart.chatStart > 0) {
    const currPreFps = new Set();
    const currPreChatHashes = new Set();
    for (let i = 0; i < currPart.chatStart; i++) {
      const m = currRawMessages[i];
      if (!m) continue;
      currPreFps.add(messageFingerprint(m));
      if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') {
        currPreChatHashes.add(hashText(m.content));
        currPreChatHashes.add(hashText(m.content.trim()));
      }
    }
    for (const pe of prevEntries) {
      if (
        !pe.id.startsWith('anon:') &&
        !pe.id.startsWith('idx:') &&
        allStoreIds.has(pe.id) &&
        !(disabledStoreIds && disabledStoreIds.has(pe.id)) &&
        chatIdToIndex.has(pe.id) &&
        currPreFps.has(pe.fp)
      ) {
        const sIdx = chatIdToIndex.get(pe.id);
        if (sIdx < effectiveMinCurrStoreIdx) effectiveMinCurrStoreIdx = sIdx;
      }
    }
    if (chatMeta?.chatIdToHash instanceof Map) {
      for (const [cid, h] of chatMeta.chatIdToHash.entries()) {
        if (disabledStoreIds && disabledStoreIds.has(cid)) continue;
        if (!chatIdToIndex.has(cid) || !currPreChatHashes.has(h)) continue;
        const sIdx = chatIdToIndex.get(cid);
        if (sIdx < effectiveMinCurrStoreIdx) effectiveMinCurrStoreIdx = sIdx;
      }
    }
    const prevKnownFps = options?.prevState?.knownTurnFingerprints;
    if (prevKnownFps && typeof prevKnownFps === 'object') {
      for (const [cid, fp] of Object.entries(prevKnownFps)) {
        if (!allStoreIds.has(cid) || (disabledStoreIds && disabledStoreIds.has(cid))) continue;
        if (!chatIdToIndex.has(cid) || !currPreFps.has(fp)) continue;
        const sIdx = chatIdToIndex.get(cid);
        if (sIdx < effectiveMinCurrStoreIdx) effectiveMinCurrStoreIdx = sIdx;
      }
    }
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

  let hiddenUser = null;
  let untrackedTailOmission = false;
  const frontTrimmedIds = new Set();
  const survivingChatIds = new Set();
  const rewrittenIndices = [];
  let rewrittenCount = 0;
  let midDeletedCount = 0;
  let chatCleared = false;
  let growingMarkerShift = false;
  let anonOpeningMutated = false;
  let firstTrimmedPrevIdx = -1;
  const midDeleteSamples = [];

  const recordMidDelete = (branch, pe, pos, storeStatus) => {
    if (midDeleteSamples.length >= 4) return;
    const idKind = !pe
      ? 'memo'
      : pe.id.startsWith('anon:')
        ? 'anon'
        : pe.id.startsWith('idx:')
          ? 'idx'
          : 'memo';
    const role = pe?.msg?.role || null;
    const posFromEnd = pos >= 0 ? prevEntries.length - 1 - pos : -1;
    const prevSurvived = pos > 0 ? currById.has(prevEntries[pos - 1].id) : null;
    const nextSurvived =
      pos >= 0 && pos + 1 < prevEntries.length ? currById.has(prevEntries[pos + 1].id) : null;
    const samePosCand =
      pos >= 0 && pos < currEntries.length && prevEntries.length === currEntries.length
        ? currEntries[pos]
        : pos === prevEntries.length - 1
          ? currEntries.at(-1)
          : null;
    const replacedAtPos = Boolean(
      pe && samePosCand && !prevById.has(samePosCand.id) && samePosCand.msg?.role === role
    );
    midDeleteSamples.push({
      branch,
      idKind,
      role,
      pos,
      posFromEnd,
      storeStatus,
      prevSurvived,
      nextSurvived,
      replacedAtPos,
    });
  };

  const markTrimmed = (pe) => {
    frontTrimmedIds.add(pe.id);
    if (firstTrimmedPrevIdx === -1 || pe.index < firstTrimmedPrevIdx) {
      firstTrimmedPrevIdx = pe.index;
    }
  };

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
        for (let p = 0; p < prevEntries.length; p++) {
          const pe = prevEntries[p];
          if (hasLiveStore && !pe.id.startsWith('anon:') && !pe.id.startsWith('idx:')) {
            const existsInStore = allStoreIds.has(pe.id);
            const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.id));
            const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.id) ? chatIdToIndex.get(pe.id) : null;
            if (!existsInStore || (isDisabled && !(storeIdx !== null && storeIdx < effectiveMinCurrStoreIdx))) {
              midDeletedCount += 1;
              recordMidDelete('all_missing', pe, p, !existsInStore ? 'missing' : 'disabled');
              continue;
            }
          }
          markTrimmed(pe);
        }
      }
    }
  } else {
    const inPlaceAnonOpeningCandidate =
      firstSurvivingPos === 1 &&
      hasNewTailTurns &&
      (!prevEntries.at(-1)?.id?.startsWith('anon:') ||
        (prevPart.hasExplicitMarkers && currPart.hasExplicitMarkers)) &&
      isMinorInPlaceAnonOpeningMutation(
        prevEntries,
        currEntries,
        options?.prevStoreMessageCount,
        chatMeta?.storeMessageCount,
        options?.slidingAnchor
      );
    const priorLiveDel = inPlaceAnonOpeningCandidate
      ? inspectDeletedPriorLiveChat(
          options?.prevState,
          prevById,
          currById,
          allStoreIds,
          disabledStoreIds,
          chatIdToIndex,
          effectiveMinCurrStoreIdx
        )
      : { hasAnyDeleted: false, missingFromPrevCount: 0 };
    if (inPlaceAnonOpeningCandidate && priorLiveDel.hasAnyDeleted) {
      midDeletedCount += priorLiveDel.missingFromPrevCount;
      if (priorLiveDel.missingFromPrevCount > 0) {
        recordMidDelete('prior_live', null, -1, 'missing_or_disabled');
      }
    } else if (inPlaceAnonOpeningCandidate) {
      anonOpeningMutated = true;
      rewrittenCount += 1;
      rewrittenIndices.push(currEntries[0].index);
    } else {
      for (let p = 0; p < firstSurvivingPos; p++) {
        const pe = prevEntries[p];
        if (hasLiveStore && !pe.id.startsWith('anon:') && !pe.id.startsWith('idx:')) {
          const existsInStore = allStoreIds.has(pe.id);
          const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.id));
          const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.id) ? chatIdToIndex.get(pe.id) : null;
          const deletedMidUnmarked =
            !existsInStore &&
            effectiveMinCurrStoreIdx < minCurrStoreIdx &&
            Boolean(
              options?.prevState?.knownTurnFingerprints?.[pe.id] ||
                options?.prevState?.lastUserDbHashes?.[pe.id] ||
                options?.prevState?.lastVisibleChatIds?.includes(pe.id)
            );
          if (
            deletedMidUnmarked ||
            (existsInStore && isDisabled && !(storeIdx !== null && storeIdx < effectiveMinCurrStoreIdx))
          ) {
            midDeletedCount += 1;
            recordMidDelete('before_first', pe, p, !existsInStore ? 'missing' : 'disabled');
            continue;
          }
        }
        markTrimmed(pe);
      }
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
    const isContiguousSplitSlide =
      hasNewTailTurns &&
      missingAfterPositions.length > 0 &&
      missingAfterPositions[missingAfterPositions.length - 1] < lastSurvivingPos &&
      missingAfterPositions.every(
        (pos, i) => i === 0 || pos === missingAfterPositions[i - 1] + 1
      );

    if (
      firstSurvivingPos === 0 &&
      (lastSurvivingPos === prevEntries.length - 1 ||
        (prevEntries.length >= 2 && lastSurvivingPos === prevEntries.length - 2)) &&
      missingAfterPositions.length === 1
    ) {
      hiddenUser = hiddenLiveUser(
        prevEntries,
        currEntries,
        missingAfterPositions[0],
        options,
        currRawMessages
      );
    }

    const isGrowingChat = hasNewTailTurns && currEntries.length > prevEntries.length;
    const activeReplacement = lastSurvivingPos === prevEntries.length - 2 &&
      isAnonymousActiveReplacement(
        prevEntries, currEntries, options?.prevStoreMessageCount, chatMeta?.storeMessageCount,
        options?.slidingAnchor
      );

    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const currEntry = currById.get(pe.id);
      if (!currEntry) {
        if (pe.id === hiddenUser?.id) continue;
        if (pe.id.startsWith('idx:')) {
          markTrimmed(pe);
        } else if (pe.id.startsWith('anon:')) {
          if (p > lastSurvivingPos && (isGrowingChat || activeReplacement)) continue;
          if (hasNewTailTurns || isContiguousSplitSlide) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
            recordMidDelete('anon', pe, p, 'no_store');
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
            if (!(p > lastSurvivingPos && isGrowingChat) || pe.id === options?.slidingAnchor) {
              markTrimmed(pe);
            } else {
              untrackedTailOmission = true;
            }
          } else if (existsInStore && isDisabled && storeIdx !== null && storeIdx < effectiveMinCurrStoreIdx) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
            recordMidDelete(
              'live_store',
              pe,
              p,
              !existsInStore ? 'missing' : isDisabled ? 'disabled' : 'active'
            );
          }
        } else if (isContiguousSplitSlide) {
          markTrimmed(pe);
        } else {
          midDeletedCount += 1;
          recordMidDelete('no_store', pe, p, 'no_store');
        }
      } else {
        survivingChatIds.add(pe.id);
        // Check historical edits (ignore the very last turn if it's being rerolled/edited)
        if (p < prevEntries.length - 1 && currEntry.fp !== pe.fp) {
          rewrittenCount += 1;
          rewrittenIndices.push(currEntry.index);
        }
      }
    }
  }

  // Locate where the sliding chat tail starts inside currRawMessages.
  let currSlidingStartIdx = -1;
  if (frontTrimmedIds.size > 0) {
    if (
      options?.slidingAnchor &&
      frontTrimmedIds.size === 1 &&
      frontTrimmedIds.has(options.slidingAnchor)
    ) {
      const prevPreLen = Number.isInteger(options.slidingPreChatCount)
        ? options.slidingPreChatCount
        : -1;
      const frozenPreIds = options.slidingFrozenPreIds;
      const isInPrevPre = (pe) =>
        (prevPreLen >= 0 && pe.index < prevPreLen) || Boolean(frozenPreIds?.has(pe.id));
      let lastPreSurvCurrIdx = -1;
      for (const pe of prevEntries) {
        const ce = currById.get(pe.id);
        if (!ce) continue;
        if (isInPrevPre(pe)) {
          if (ce.index > lastPreSurvCurrIdx) lastPreSurvCurrIdx = ce.index;
        } else if (currSlidingStartIdx === -1) {
          firstTrimmedPrevIdx = pe.index;
          currSlidingStartIdx = ce.index;
        }
      }
      if (currSlidingStartIdx === -1) {
        const nextAfterPre = currEntries.find((ce) => ce.index > lastPreSurvCurrIdx);
        currSlidingStartIdx = nextAfterPre ? nextAfterPre.index : currPart.trailingChatStart;
      }
    } else {
      for (const pe of prevEntries) {
        if (pe.index > firstTrimmedPrevIdx && currById.has(pe.id)) {
          const currIdx = currById.get(pe.id).index;
          if (currSlidingStartIdx === -1 || currIdx < currSlidingStartIdx) {
            currSlidingStartIdx = currIdx;
          }
        }
      }
      if (
        currSlidingStartIdx > 0 &&
        firstSurvivingPos > 0 &&
        currPart.hasExplicitMarkers &&
        prevPart.hasExplicitMarkers
      ) {
        const trimmedAnonRoles = new Set(
          prevEntries
            .slice(0, firstSurvivingPos)
            .filter(
              (pe) =>
                pe.id.startsWith('anon:') &&
                (pe.msg?.role === 'assistant' || pe.msg?.role === 'user')
            )
            .map((pe) => pe.msg.role)
        );
        if (trimmedAnonRoles.size > 0) {
          for (const ce of currEntries) {
            if (ce.index >= currSlidingStartIdx) break;
            if (
              ce.id.startsWith('anon:') &&
              !prevById.has(ce.id) &&
              !options?.slidingFrozenPreIds?.has(ce.id) &&
              trimmedAnonRoles.has(ce.msg?.role)
            ) {
              currSlidingStartIdx = ce.index;
              break;
            }
          }
        }
      }
      if (currSlidingStartIdx === -1) {
        if (
          firstSurvivingPos >= 0 &&
          options?.slidingFrozenPreIds?.has(prevEntries[lastSurvivingPos].id)
        ) {
          const lastSurvCurrIdx = currById.get(prevEntries[lastSurvivingPos].id).index;
          const nextAfterSurv = currEntries.find((ce) => ce.index > lastSurvCurrIdx);
          currSlidingStartIdx = nextAfterSurv ? nextAfterSurv.index : currPart.trailingChatStart;
        } else {
          const first = currPart.chatIndices[0];
          const marked = prevPart.hasExplicitMarkers && currPart.hasExplicitMarkers;
          currSlidingStartIdx =
            firstSurvivingPos === -1 && first != null && (marked || first === firstTrimmedPrevIdx)
              ? first
              : currPart.trailingChatStart;
        }
      }
    }
  }

  const storeDelta =
    Number.isInteger(options?.prevStoreMessageCount) &&
    options.prevStoreMessageCount > 0 &&
    Number.isInteger(chatMeta?.storeMessageCount) &&
    chatMeta.storeMessageCount >= 0
      ? chatMeta.storeMessageCount - options.prevStoreMessageCount
      : null;

  return {
    rewrittenCount,
    deletedCount: midDeletedCount,
    midDeletedCount,
    frontTrimmedCount: frontTrimmedIds.size,
    frontTrimmedIds,
    hiddenLiveChatIds: new Set(hiddenUser ? [hiddenUser.id] : []),
    hiddenUser,
    survivingChatIds,
    chatCleared,
    growingMarkerShift,
    anonOpeningMutated,
    untrackedTailOmission,
    rewrittenIndices,
    prevChatCount: prevEntries.length,
    currChatCount: currPart.chatIndices.length,
    firstTrimmedPrevIdx,
    currSlidingStartIdx,
    deleteDiag:
      midDeletedCount > 0 || chatCleared
        ? {
            source: chatCleared ? 'chat_cleared' : 'rewritten_history',
            firstSurvivingPos,
            lastSurvivingPos,
            storeDelta,
            ...(midDeleteSamples.length > 0 ? { entries: midDeleteSamples } : {}),
          }
        : null,
  };
}

function messageContentTokens(msg) {
  const c = msg?.content;
  if (typeof c === 'string') return estimateTokens(c);
  if (Array.isArray(c)) {
    let n = 0;
    for (const part of c) {
      if (typeof part === 'string') n += estimateTokens(part);
      else if (part && typeof part.text === 'string') n += estimateTokens(part.text);
    }
    return n;
  }
  return 0;
}
function historyTokens(list) {
  let n = 0;
  for (const m of list || []) n += messageContentTokens(m);
  return n;
}

function historyRun(list, p, post) {
  const end = list.length - (p.fixedPostCount ?? post);
  const indices = p.chatIndices.filter((i) => i < end && !isContinueMessage(list[i]));
  const last = indices.at(-1);

  // Protect the active input, including systemized chat.
  if (
    last === p.chatEnd &&
    list[last]?.role !== 'assistant' &&
    !/^assistant:/i.test(String(list[last]?.content || '').trimStart())
  ) {
    indices.pop();
  }

  return indices;
}

function detectPinnedOpeningCount(list, run, meta) {
  const maxOpening = Math.min(8, run.length - 1);
  if (maxOpening <= 0) return 0;
  const idToIdx = meta?.chatIdToIndex;
  let pinned = 0;

  for (let k = 1; k <= maxOpening; k += 1) {
    const prevIdx = run[k - 1];
    const currIdx = run[k];
    if (idToIdx instanceof Map) {
      const sPrev = idToIdx.get(list[prevIdx]?.memo);
      const sCurr = idToIdx.get(list[currIdx]?.memo);
      if (Number.isInteger(sPrev) && Number.isInteger(sCurr) && sCurr - sPrev >= 4) {
        pinned = k;
        continue;
      }
    }
    if (currIdx > prevIdx + 1) {
      for (let g = prevIdx + 1; g < currIdx; g += 1) {
        const gm = list[g];
        if (
          gm &&
          (gm.memo === 'supaMemory' ||
            gm.memo === 'hypaMemory' ||
            (typeof gm.content === 'string' && REMOVABLE_MEMORY_HEADER_RE.test(gm.content)))
        ) {
          pinned = k;
          break;
        }
      }
    }
  }
  return pinned;
}

const CHAPTER_ORDINAL_TAG_RE = /^(\s*<)(0|-?[1-9]\d*)(?=[\s>])[^>]*>/;
const CHAPTER_CLOSE_RE = /<\/(\s*[+-]?\d+\s*)>\s*$/;

function parseChapterTag(text) {
  const open = typeof text === 'string' && CHAPTER_ORDINAL_TAG_RE.exec(text);
  if (!open || !Number.isSafeInteger(Number(open[2]))) return null;
  const close = CHAPTER_CLOSE_RE.exec(text);
  return { n: Number(open[2]), open, close };
}

function chapterMode(tags, step) {
  const sign = Math.sign(step);
  const first = tags[0].n;
  const last = tags.at(-1).n;
  if (first === sign) return 'one';
  if (first === 0) return 'zero';
  if (first === step) return 'step';
  if (last === -sign) return 'neg1';
  if (last === 0) return 'neg0';
  return last === -step ? 'negStep' : null;
}

function chapterDiffOffset(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  return i;
}
function hasStaleCarriedChapters(prev, meta) {
  const memos = prev?.carriedChapterMemos;
  if (!Array.isArray(memos) || !memos.length) return false;
  return memos.some((memo) =>
    !meta?.allChatIds?.has(memo) ||
    meta.disabledChatIds?.has(memo) ||
    !(meta.chatIdToHash instanceof Map) ||
    !prev.chapterSourceHashes?.[memo] ||
    meta.chatIdToHash.get(memo) !== prev.chapterSourceHashes[memo]
  );
}

const looksNumbered = (m) =>
  typeof m?.content === 'string' && /^\s*<\s*[+-]?\d[^>]*>|<\/\s*[+-]?\d+\s*>\s*$/.test(m.content);

function projectNumberedChapters(clean, run, prior, ids, meta, post, options) {
  const { old, found, pinned, reject, debug, prevSourceHashes, prevCarried, mixed } = options;
  if (old && prevSourceHashes && meta?.allChatIds instanceof Set) {
    for (let i = 0; i < prior.length; i += 1) {
      const memo = prior[i]?.memo;
      if (!memo || !prevSourceHashes[memo]) continue;
      if (!meta.allChatIds.has(memo)) return reject('missing', i + 1);
      if (meta.disabledChatIds?.has(memo)) return reject('disabled', i + 1);
    }
  }
  const prev = historyRun(prior, partitionMessages(prior, ids, meta), post).map((i) => prior[i]);
  const curr = run.map((i) => clean[i]);
  if (prev.length < 2) return reject('short_prev');
  if (curr.length < 2) return reject('alignment');

  const lastPrevMemo = prev.at(-1).memo;
  const end = lastPrevMemo ? curr.findIndex((m) => m.memo === lastPrevMemo) : -1;
  const shift = prev.length - end - 1;
  let opening = mixed && old ? old.pinned : 0;
  if (mixed && !old && shift > 0) {
    while (
      opening <= end &&
      prev[opening].memo &&
      prev[opening].memo === curr[opening].memo &&
      !looksNumbered(prev[opening]) &&
      !looksNumbered(curr[opening])
    ) {
      opening += 1;
    }
  }
  const start = found >= 0 ? found : opening;
  if (options.stats) {
    const count = (role, tagged) =>
      [prev, curr].map((list) =>
        list.filter((m) => m.role === role && Boolean(parseChapterTag(m.content)) === tagged).length
      );
    Object.assign(options.stats, {
      pinned: opening,
      taggedUsers: count('user', true),
      plainUsers: count('user', false),
      taggedAssistants: count('assistant', true),
    });
  }
  if (start < opening || opening > prev.length || opening > curr.length) return reject('pinned');
  for (let i = 0; i < opening; i += 1) {
    const p = prev[i];
    const m = curr[i];
    if (
      !m.memo ||
      p.memo !== m.memo ||
      p.role !== m.role ||
      looksNumbered(p) ||
      looksNumbered(m) ||
      messageFingerprint(p) !== messageFingerprint(m) ||
      cacheStamp(p) !== cacheStamp(m) ||
      !prevSourceHashes?.[m.memo] ||
      prevSourceHashes[m.memo] !== meta.chatIdToHash.get(m.memo)
    ) {
      return reject('pinned', i + 1);
    }
  }
  let relaxed = opening > 0 && mixed !== 'plain';
  const before = [];
  const after = [];
  const byMessage = new Map();

  const fail = (stop, tags, i, extra) => {
    if (mixed) return reject(stop, i + 1, { side: tags === before ? 'prev' : 'curr' });
    if (!debug) return reject(stop, stop === 'alignment' ? undefined : i + 1);
    const tag = tags[i] ?? tags.at(-1);
    return reject(stop, i + 1, {
      side: tags === before ? 'prev' : 'curr',
      n0: tags[0]?.n,
      n1: tags[1]?.n,
      n: tag?.n,
      step: tags[1] && tags[0] ? tags[1].n - tags[0].n : undefined,
      ...extra,
    });
  };

  const prevIds = new Set();
  for (const [list, tags, seen] of [[prev, before, prevIds], [curr, after, new Set()]]) {
    for (let i = 0; i < list.length; i += 1) {
      const { role, memo } = list[i];
      // A dropped greeting may have no DB row. Never use it as overlap evidence.
      if (
        !meta?.allChatIds?.has(memo) &&
        !prevSourceHashes?.[memo] &&
        ((mixed && !old && list === prev && i >= opening && i < opening + shift) ||
          (old &&
            found >= 0 &&
            list === curr &&
            i >= (mixed ? opening : pinned) &&
            i < start &&
            (role === 'assistant' || (mixed && role === 'user')) &&
            (mixed === 'plain' || !looksNumbered(list[i]))))
      ) {
        continue;
      }
      if (role !== 'assistant' && !(mixed && role === 'user')) return reject('role', i + 1);
      if (!meta?.allChatIds?.has(memo)) return reject('missing', i + 1);
      if (meta.disabledChatIds?.has(memo)) return reject('disabled', i + 1);
      if (seen.has(memo)) return reject('duplicate', i + 1);
      seen.add(memo);
      const tag = parseChapterTag(list[i].content);
      if (mixed) {
        const side = list === prev ? 'prev' : 'curr';
        if (typeof list[i].content !== 'string') return reject('metadata', i + 1);
        if (i < opening) continue;
        if (mixed === 'all' && role === 'user' && !tag && !looksNumbered(list[i])) {
          relaxed = true;
          continue;
        }
        if (mixed === 'plain' || (mixed === 'assistant' && role === 'user')) {
          if (looksNumbered(list[i])) return reject('open', i + 1, { side, role });
          continue;
        }
        if (!tag) return reject('open', i + 1, { side, role });
      }
      if (!tag) return reject('open', i + 1);
      byMessage.set(list[i], tag);
      const k = tags.push(tag) - 1;
      const { n, open, close } = tag;
      if (close && close[1] !== open[2]) {
        const off = close.index + 2 + chapterDiffOffset(open[2], close[1]);
        return reject('close', i + 1, { off, tailDiff: true });
      }
      if (k > 0) {
        const step = tags[1].n - tags[0].n;
        if (!Number.isSafeInteger(step) || step === 0 || n - tags[k - 1].n !== step) {
          return fail('sequence', tags, k);
        }
      }
    }
  }

  const plain = mixed === 'plain';
  if (!plain && (before.length < 2 || after.length < 2)) return reject('short_prev');
  const prevStep = !plain && before[1].n - before[0].n;
  const step = !plain && after[1].n - after[0].n;
  if (!plain && old && prevStep !== (old.step ?? 1)) {
    const expectedStep = old.step ?? 1;
    return fail('mode', before, 0, Number.isSafeInteger(expectedStep) ? { expectedStep } : {});
  }
  if (prevStep !== step) return fail('mode', after, 0, { expectedStep: prevStep });

  // Retained tags are already projected and may have crossed zero.
  const expected = !plain && (old ? (old.ord ?? 'one') : chapterMode(before, step));
  const ord = !plain && chapterMode(after, step);
  if (!plain && !expected) return fail('mode', before, 0);
  if (!plain && (!ord || ord !== expected)) return fail('mode', after, 0, { prev0: before[0].n });

  if (end - start < 1) return fail('alignment', after, 0, { end, start, shift });
  if (found < 0 ? shift <= 0 || end + 1 >= curr.length : start + shift !== pinned) {
    return fail('alignment', after, 0, { end, start, shift });
  }
  const last = !plain && curr.slice(start, end + 1).findLast((m) => byMessage.has(m));
  const offset = last ? before.at(-1).n - byMessage.get(last).n : 0;
  if (!plain && (!last || !Number.isSafeInteger(offset) || offset % step || offset / step < (mixed ? 0 : 1))) {
    const lastTagIdx = last ? after.indexOf(byMessage.get(last)) : -1;
    return fail('alignment', after, lastTagIdx >= 0 ? lastTagIdx : Math.max(0, after.length - 1), { end, start, shift, offset });
  }

  const priorCarried = new Set(Array.isArray(prevCarried) ? prevCarried : []);
  const live = [];
  const carried = [];
  let exactMatchCount = 0;
  let exactAssistants = 0;
  let newCarryCount = 0;
  const messages = clean.slice();
  for (let j = start; j < curr.length; j += 1) {
    const m = curr[j];
    if (j > end && prevIds.has(m.memo)) return reject('memo', j + 1);
    const p = prev[j + shift];
    if (j <= end && (p.memo !== m.memo || (mixed && p.role !== m.role))) return reject('memo', j + 1);
    let content = m.content;
    const tag = byMessage.get(m);
    if (mixed && j <= end && byMessage.has(p) !== byMessage.has(m)) return reject('tag_state', j + 1);
    if (tag) {
      const { n, open, close } = tag;
      if (!Number.isSafeInteger(n + offset)) {
        const tagIdx = after.indexOf(tag);
        return fail('alignment', after, tagIdx >= 0 ? tagIdx : Math.max(0, after.length - 1), { end, start, shift, offset });
      }
      const next = String(n + offset);
      const at = open[1].length;
      const len = open[2].length;
      if (close) content = content.slice(0, close.index + 2) + next + content.slice(close.index + 2 + len);
      content = content.slice(0, at) + next + content.slice(at + len);
    }
    let projected = { ...m, content };
    messages[run[j]] = projected;
    if (j > end) continue;
    if (mixed) {
      const hash = meta.chatIdToHash.get(m.memo);
      const priorHash = prevSourceHashes?.[m.memo];
      if (!hash || !priorHash || hash !== priorHash) {
        return reject('source', j + 1, { sourceHashMatch: hash && priorHash ? false : null });
      }
    }
    if (p.content === content) {
      exactMatchCount += 1;
      if (m.role === 'assistant') exactAssistants += 1;
    } else {
      const prevHash = prevSourceHashes?.[m.memo];
      const currHash = meta?.chatIdToHash instanceof Map ? meta.chatIdToHash.get(m.memo) : null;
      const sourceUnchanged = Boolean(prevHash && currHash && prevHash === currHash);
      const isPriorCarried = priorCarried.has(m.memo);
      const isRecentAging = mixed
        ? end + 1 < curr.length && j >= end - 7 && newCarryCount < 4
        : !isPriorCarried &&
          j >= Math.max(start, end - 3) &&
          newCarryCount < 2 &&
          (end - start < 2 || exactMatchCount > 0);
      if (sourceUnchanged && (isPriorCarried || isRecentAging)) {
        live.push([run[j], projected]);
        carried.push(m.memo);
        if (!isPriorCarried) newCarryCount += 1;
        messages[run[j]] = projected = { ...m, content: p.content };
      } else {
        if (mixed) {
          return reject(
            end + 1 >= curr.length ? 'reroll' : j < end - 7 ? 'outside_tail' : 'carry_limit',
            j + 1
          );
        }
        const tag = before[j + shift];
        const off = chapterDiffOffset(p.content, content);
        const tailDiff = off >= (tag.close?.index ?? p.content.trimEnd().length);
        const stop = off < tag.open[0].length ? 'attributes' : 'body';
        const extra = { off, prevLen: p.content.length, currLen: content.length, tailDiff };
        // Preserve the legacy diagnostic shape when neither side has DB hash metadata.
        if (debug && stop === 'body' && (prevSourceHashes || meta?.chatIdToHash instanceof Map)) {
          const a = p.content.length - off;
          const b = content.length - off;
          let s = 0;
          while (
            s < Math.min(a, b) &&
            p.content[p.content.length - 1 - s] === content[content.length - 1 - s]
          ) s += 1;
          Object.assign(extra, {
            commonSuffixLen: s,
            deletedLen: a - s,
            insertedLen: b - s,
            diffType: a === s ? 'insert' : b === s ? 'delete' : 'replace',
            sourceHashMatch: prevHash && currHash ? prevHash === currHash : null,
          });
        }
        return reject(stop, j + 1, extra);
      }
    }
    if (p.name !== m.name) return reject('name', j + 1);
    if (messageFingerprint(p) !== messageFingerprint(projected)) return reject('metadata', j + 1);
  }
  if (mixed && (exactMatchCount < 4 || exactAssistants < (relaxed ? 2 : 1))) return reject('insufficient_exact');
  return { messages, ord, step, live, carried, end, offset, exactMatchCount, newCarryCount, opening };
}
function projectHistory(
  clean,
  raw,
  prev,
  ids,
  meta,
  budget,
  enabled,
  hash,
  debug = false,
  minKeepMessages = HISTORY_CUTOFF_MIN_KEEP_MESSAGES
) {
  const old = prev?.historyCutoff ?? null;
  const prior = prev?.lastRawMessages || [];
  const rawSize = enabled && budget ? historyTokens(raw) : 0;
  const reactive =
    Boolean(budget) &&
    (rawSize > budget * 1.15 ||
      (prev?.historyBudgetKey === budget && prev.historyBudgetReactiveOnly === true));

  const state = {
    historyBudgetKey: budget ?? prev?.historyBudgetKey ?? null,
    historyBudgetReactiveOnly: budget ? reactive : Boolean(prev?.historyBudgetReactiveOnly),
  };

  const strip = (list, dropIndices) => {
    if (!dropIndices || dropIndices.length === 0) return list;
    const offset = list.length - clean.length;
    const drop = new Set();
    for (const idx of dropIndices) {
      const shifted = idx + offset;
      if (shifted >= 0 && shifted < list.length) drop.add(shifted);
    }
    return drop.size > 0 ? list.filter((_, i) => !drop.has(i)) : list;
  };

  const prevSourceHashes = prev?.chapterSourceHashes || null;
  const currChapterHashes = meta?.chatIdToHash instanceof Map ? {} : null;
  let numbered = null;
  let live = [];
  let carried = [];
  let newCarryCount = 0;
  const select = (anchor) => {
    if (!(anchor?.chapters || anchor?.mixed) || !numbered) return clean;
    // A fresh cutoff uses live projected text after verifying the overlap.
    if (anchor !== old) {
      for (const [idx, message] of live) numbered[idx] = message;
    }
    return numbered;
  };
  let nextShortSlides = 0;
  let proj;
  const done = (anchor = null, dropIndices = [], cutoffDiag = null) => {
    const shortSlides = anchor && anchor === old ? (prev?.shortSlides || 0) : nextShortSlides;
    let transition = null;
    if (proj?.recoveredOverlap && anchor) transition = 'recovered';
    else if (!old && anchor) transition = 'activated';
    else if (old && anchor === old) transition = 'retained';
    else if (old && anchor && anchor !== old) transition = 'advanced';
    else if (old && !anchor) transition = 'cleared';
    const nextCutoffDiag =
      debug && transition && cutoffDiag ? { ...cutoffDiag, transition } : cutoffDiag;
    const nextCarried = anchor && anchor === old
      ? (hash === prev?.lastRawHash ? prev.carriedChapterMemos : carried) || []
      : [];
    if (currChapterHashes && prevSourceHashes) {
      for (const memo of nextCarried) {
        if (prevSourceHashes[memo]) currChapterHashes[memo] = prevSourceHashes[memo];
      }
    }
    return {
      clean: strip(select(anchor), dropIndices),
      original: raw,
      state: {
        ...state,
        historyCutoff: anchor,
        ...(shortSlides || prev?.shortSlides ? { shortSlides } : {}),
        ...(currChapterHashes && Object.keys(currChapterHashes).length > 0
          ? { chapterSourceHashes: currChapterHashes } : {}),
        ...(anchor?.mixed || nextCarried.length || prev?.carriedChapterMemos?.length || carried.length
          ? { carriedChapterMemos: nextCarried } : {}),
      },
      changed: anchor !== old,
      removedCount: dropIndices.length,
      sourceTokens: rawSize
        ? rawSize - dropIndices.reduce((n, idx) => n + messageContentTokens(clean[idx]), 0)
        : 0,
      ...(nextCutoffDiag ? { cutoffDiag: nextCutoffDiag } : {}),
    };
  };

  if (!enabled) return done(null, [], { stop: 'disabled', shape: 0, run: 0, shift: -1, rewritten: null });

  const post = validateDetectedPostCount(prior, clean, prev?.detectedPostCount, ids);
  const part = partitionMessages(clean, ids, meta);
  const run = historyRun(clean, part, post);
  if (currChapterHashes) {
    for (const idx of run) {
      const m = clean[idx];
      if ((m?.role === 'assistant' || m?.role === 'user') && m.memo && meta.chatIdToHash.has(m.memo)) {
        currChapterHashes[m.memo] = meta.chatIdToHash.get(m.memo);
      }
    }
  }
  const active = clean[part.chatEnd];
  const rescuedActiveId = part.rescuedAnchors.get(part.chatEnd);
  const activeId = rescuedActiveId ?? active?.memo;
  const activeInStore = Boolean(meta?.allChatIds?.has(activeId));
  const hasNonAssistant = run.some((i) => clean[i].role !== 'assistant');
  const hasMissingHistMemo = run.some((i) => !meta?.allChatIds?.has(clean[i].memo));
  const invalidChatOrRole = part.chatStart <= 0 || active?.role !== 'user';
  const shape =
    (rescuedActiveId ? 1 : 0) |
    (!activeInStore ? 2 : 0) |
    (hasNonAssistant ? 4 : 0) |
    (hasMissingHistMemo ? 8 : 0) |
    (invalidChatOrRole ? 16 : 0);
  let ord;
  let step;
  const diag = (stop, shift = -1, rewritten = null) => ({
    stop,
    shape,
    run: run.length,
    shift,
    rewritten,
    ...(proj && { proj }),
  });
  let fp = null;
  let keys = null;
  let unique = null;
  const initKeys = () => {
    if (keys) return;
    fp = run.map((i) => messageFingerprint(clean[i]));
    keys = run.map((i, j) =>
      ids?.has(clean[i].memo) ? `id:${clean[i].memo}` : `${fp[j]}/${fp[j + 1]}`
    );
    unique = (key) =>
      keys.indexOf(key) === keys.lastIndexOf(key) ? keys.indexOf(key) : -1;
  };
  let found = -1;
  let pinned = 0;
  let from = 0;
  if (old) {
    initKeys();
    found = unique(old.key);
    pinned = found >= 0 ? Math.min(found, old.pinned) : 0;
    from = found >= 0 ? found : 0;
  }
  const isDroppedGreetingAt = (msg, pos) =>
    Boolean(
      old &&
        found >= 0 &&
        pos >= pinned &&
        pos < found &&
        !meta?.allChatIds?.has(msg?.memo) &&
        !prevSourceHashes?.[msg?.memo] &&
        (msg?.role === 'assistant' || (old.mixed && msg?.role === 'user')) &&
        (old.mixed === 'plain' || !looksNumbered(msg))
    );
  const hasMissingKeptHistMemo =
    old && found >= 0
      ? run.some(
          (idx, pos) =>
            !meta?.allChatIds?.has(clean[idx].memo) &&
            !isDroppedGreetingAt(clean[idx], pos)
        )
      : hasMissingHistMemo;
  const chapters = !invalidChatOrRole && activeInStore && !hasNonAssistant && !hasMissingKeptHistMemo;
  const rawMinKeep =
    minKeepMessages === '' || minKeepMessages == null ? NaN : Number(minKeepMessages);
  const baseMinKeep = Number.isFinite(rawMinKeep)
    ? Math.min(HISTORY_CUTOFF_MIN_KEEP_MAX, Math.max(HISTORY_CUTOFF_MIN_KEEP_MIN, Math.trunc(rawMinKeep)))
    : HISTORY_CUTOFF_MIN_KEEP_MESSAGES;
  const minKeep = chapters ? Math.max(2, Math.floor(baseMinKeep / 2)) : baseMinKeep;
  const minRun = minKeep + 4;
  const shortBudget = budget || prev?.historyBudgetKey || null;
  const shortRawSize = enabled && shortBudget ? (budget ? rawSize : historyTokens(raw)) : 0;
  let nearShortBudget = Boolean(shortBudget) && shortRawSize >= shortBudget * 0.90;
  if (
    !nearShortBudget &&
    shortBudget &&
    !chapters &&
    baseMinKeep === HISTORY_CUTOFF_MIN_KEEP_MESSAGES &&
    shape === 4 &&
    run.length >= 8 &&
    run.length < minRun &&
    shortRawSize >= shortBudget * 0.70
  ) {
    const rSizes = run.map((i) => messageContentTokens(clean[i]));
    const rTotal = rSizes.reduce((n, x) => n + x, 0);
    let maxPair = 0;
    for (let i = 0; i < rSizes.length; i += 2) {
      const pairTok = rSizes[i] + (rSizes[i + 1] || 0);
      if (pairTok > maxPair) maxPair = pairTok;
    }
    if (rTotal >= 8000 && shortRawSize * 1.15 + maxPair >= shortBudget * 0.90) {
      nearShortBudget = true;
    }
  }
  const shortProbe =
    !chapters &&
    baseMinKeep === HISTORY_CUTOFF_MIN_KEEP_MESSAGES &&
    shape === 4 &&
    run.length >= 8 &&
    run.length < minRun &&
    prior.length > 0 &&
    nearShortBudget &&
    Number.isInteger(meta?.storeMessageCount) &&
    Number.isInteger(prev?.lastStoreMessageCount) &&
    meta.storeMessageCount - prev.lastStoreMessageCount === 2;
  if (!old && run.length < minRun && !shortProbe && hash !== prev?.lastRawHash) {
    return done(null, [], diag('short_run'));
  }

  initKeys();
  const canMix =
    (shape === 4 || (old?.mixed && found >= 0 && (shape & ~8) === 4 && !hasMissingKeptHistMemo)) &&
    meta?.chatIdToHash instanceof Map &&
    !prev?.preservedHiddenUsers?.length &&
    (!old || old.mixed) &&
    run.some((i, pos) => !isDroppedGreetingAt(clean[i], pos) && clean[i].role === 'user') &&
    run.some((i, pos) => !isDroppedGreetingAt(clean[i], pos) && clean[i].role === 'assistant');
  let mixed;
  let mixedEnd;
  const keep = (cutoffDiag = null) =>
    found >= 0
      ? done(old, run.slice(pinned, from),
          proj?.diffType || mixed || cutoffDiag?.stop === 'low_saving' ? cutoffDiag : null)
      : done(null, [], cutoffDiag);

  const project = () => {
    const stats = debug && canMix ? {} : null;
    const reject = (stop, ch, extra) => {
      proj = { stop, ...(ch != null && { ch }), ...(mixed && { mode: mixed }),
        ...stats, ...(!mixed || debug ? extra : {}) };
      return null;
    };
    if (canMix) {
      const tagged = run.filter((i, pos) => !isDroppedGreetingAt(clean[i], pos) && looksNumbered(clean[i]));
      mixed = !tagged.length ? 'plain' : tagged.some((i) => clean[i].role === 'user') ? 'all' : 'assistant';
      if (old && old.mixed !== mixed) return reject('mode');
      if (meta.disabledChatIds?.has(activeId) || run.some((i) => clean[i].memo === activeId)) return reject('active');
    }
    const result = projectNumberedChapters(clean, run, prior, ids, meta, post, {
      old, found, pinned, reject, debug, prevSourceHashes, mixed, stats,
      prevCarried: prev?.carriedChapterMemos || null,
    });
    if (!result) return;
    ({ messages: numbered, ord, step, live, carried, newCarryCount } = result);
    if (mixed) {
      mixedEnd = result.end;
      pinned = result.opening;
      if (debug) proj = { ...stats, mode: mixed, stop: 'ok', offset: result.offset,
        exact: result.exactMatchCount, newCarry: result.newCarryCount, priorCarry: carried.length - result.newCarryCount };
    }
  };
  if (prior.length && ((chapters && (!old || old.chapters)) || (old?.mixed && found >= 0 && canMix))) {
    project();
  }

  if (detectContinueRequest(clean, prior, ids, meta)) {
    if (old?.mixed && hasStaleCarriedChapters(prev, meta)) {
      return { ...done(null, [], diag('stale_carry')), transient: true };
    }
    const original = found >= 0 ? strip(raw, run.slice(pinned, from)) : raw;
    return { ...keep(diag('continue')), original, changed: false, transient: true };
  }

  if (hash === prev?.lastRawHash) {
    if (hasStaleCarriedChapters(prev, meta)) return done(null, [], diag('stale_carry'));
    if (old?.mixed && found >= 0 && !numbered) return done(null, [], diag('projection_failed'));
    nextShortSlides = prev?.shortSlides || 0;
    return keep(diag('identical'));
  }
  if (old?.chapters && !chapters) return done(null, [], diag('shape_changed'));
  if (old?.chapters && found >= 0 && !numbered && (proj?.stop === 'missing' || proj?.stop === 'disabled')) {
    return done(null, [], diag('projection_failed'));
  }
  if (old?.mixed && (hasStaleCarriedChapters(prev, meta) || (found >= 0 && !numbered))) {
    return done(null, [], diag('projection_failed'));
  }
  if (mixedEnd === run.length - 1) return keep(diag('reroll'));
  if (run.length - from < minRun && (found >= 0 || !shortProbe)) return keep(diag('short_run'));

  let slide = false;
  let smallSlide = false;
  let slideStop = null;
  let slideShift = -1;
  let slideRewritten = null;
  if (found < 0 && prior.length) {
    const h = detectRewrittenHistory(prior, numbered || clean, ids, {
      chatMeta: meta,
      prevState: prev,
      prevStoreMessageCount: prev?.lastStoreMessageCount,
      slidingAnchor: getSlidingAnchor(prev),
      postCountOverride: post,
    });
    slideRewritten = h.rewrittenCount;
    if (h.chatCleared || h.midDeletedCount) return done(null, [], diag('history_deleted', -1, slideRewritten));

    if ((old || h.frontTrimmedCount) && !h.growingMarkerShift) {
      if (canMix && h.frontTrimmedCount && !detectReroll(clean, prev, ids, meta).isReroll) project();
      if ((old?.mixed || mixed) && !numbered) return done(null, [], diag('projection_failed', -1, slideRewritten));
      const before = historyRun(prior, partitionMessages(prior, ids, meta), post).map((i) =>
        messageFingerprint(prior[i])
      );
      const slideFp = numbered ? run.map((i) => messageFingerprint(numbered[i])) : fp;
      const j = mixed ? mixedEnd - 1 : slideFp.findIndex(
        (f, i) => f === before.at(-2) && slideFp[i + 1] === before.at(-1)
      );
      const shift = before.length - j - 2;

      if (j < 0) {
        slideStop = 'no_adjacent_pair';
      } else if (!(shift > 0 && j + 2 < slideFp.length)) {
        slideStop = 'invalid_shift';
        slideShift = shift;
      } else {
        slideShift = shift;
        // Preserve adjacent pinned opening messages before the sliding suffix.
        let k = mixed ? pinned : 0;
        while (!mixed && k < j && before[k] === slideFp[k] && before[k + shift] !== slideFp[k]) k += 1;
        slide = before.slice(k + shift).every((f, i) => f === slideFp[k + i]);
        if (slide) from = pinned = k;
        else slideStop = 'overlap_changed';
        if (
          slideStop === 'overlap_changed' &&
          old &&
          !old.mixed &&
          !old.chapters &&
          found < 0 &&
          h.frontTrimmedCount > 0 &&
          !detectReroll(clean, prev, ids, meta).isReroll &&
          shape === 4 &&
          meta?.chatIdToHash instanceof Map &&
          !prev?.preservedHiddenUsers?.length &&
          run.some((i) => clean[i].role === 'user') &&
          run.some((i) => clean[i].role === 'assistant') &&
          !run.some((i) => looksNumbered(clean[i])) &&
          !meta.disabledChatIds?.has(activeId) &&
          !run.some((i) => clean[i].memo === activeId)
        ) {
          const recResult = projectNumberedChapters(clean, run, prior, ids, meta, post, {
            old,
            found,
            pinned: old.pinned || 0,
            reject: (stop, ch, extra) => {
              proj = { stop, ...(ch != null && { ch }), mode: 'plain', ...(debug ? extra : {}) };
              return null;
            },
            debug,
            prevSourceHashes,
            mixed: 'plain',
            stats: null,
            prevCarried: prev?.carriedChapterMemos || null,
          });
          if (recResult) {
            const candFp = run.map((i) => messageFingerprint(recResult.messages[i]));
            const candJ = recResult.end - 1;
            const candShift = before.length - candJ - 2;
            const candK = recResult.opening;
            if (
              candJ >= 0 &&
              candShift > 0 &&
              candJ + 2 < candFp.length &&
              before.slice(candK + candShift).every((f, i) => f === candFp[candK + i])
            ) {
              numbered = recResult.messages;
              live = recResult.live;
              carried = recResult.carried;
              newCarryCount = recResult.newCarryCount;
              mixed = 'plain';
              mixedEnd = recResult.end;
              from = pinned = candK;
              slideShift = candShift;
              slide = true;
              slideStop = null;
              if (debug) {
                proj = {
                  mode: 'plain',
                  stop: 'ok',
                  offset: recResult.offset,
                  exact: recResult.exactMatchCount,
                  newCarry: recResult.newCarryCount,
                  priorCarry: carried.length - recResult.newCarryCount,
                  recoveredOverlap: true,
                };
              }
            }
          }
        }
        smallSlide = shortProbe && slide && Boolean(mixed) && Boolean(numbered) &&
          pinned === 0 && h.frontTrimmedCount === 2 && slideShift === 2 && before.length === run.length;
      }
    } else if (h.growingMarkerShift) {
      slideStop = 'growing_marker';
    }
  }

  if (smallSlide) nextShortSlides = Math.min(3, (prev?.shortSlides || 0) + 1);
  const shortConfirmed = smallSlide && nextShortSlides >= 3;
  if (shortProbe && !shortConfirmed) return keep(diag('short_run', slideShift, slideRewritten));

  if (old && found < 0 && !slide) return done(null, [], diag(slideStop || 'overlap_changed', slideShift, slideRewritten));
  if (chapters && !slide) return keep(diag(slideStop || 'no_slide', slideShift, slideRewritten));

  let projected = 0;
  if (!slide) {
    const view = keep(diag(slideStop || (reactive ? 'reactive_only' : 'budget_not_reached'), slideShift, slideRewritten));
    projected = view.sourceTokens + (prev?.historyTokenDelta || 0);
    if (!budget || reactive || projected < budget * 0.95) return view;
    if (prev && detectReroll(view.clean, prev, ids, meta).isReroll) {
      return keep(diag('reroll', slideShift, slideRewritten));
    }
    if (found < 0) {
      const opening = detectPinnedOpeningCount(clean, run, meta);
      if (opening > 0) from = pinned = opening;
    }
  }

  const sizes = run.map((i) => messageContentTokens(clean[i]));
  const total = sizes.slice(from).reduce((n, x) => n + x, 0);
  const mixedCarryFloor =
    mixed && (newCarryCount > 2 || (old?.carryKeep && carried.length > 2))
      ? HISTORY_CUTOFF_MIN_KEEP_MESSAGES
      : 0;
  const cutMinKeep = shortConfirmed ? 4 : Math.max(minKeep, mixedCarryFloor);
  const cutMinRun = shortConfirmed ? 8 : cutMinKeep + 4;
  const cutMinTotal = shortConfirmed ? 4000 : 8000;
  if (run.length - from < cutMinRun || total < cutMinTotal) {
    return keep(diag(run.length - from < cutMinRun ? 'short_run' : 'small_history', slideShift, slideRewritten));
  }

  let cut = run.length;
  let retained = 0;
  while (
    cut > from &&
    (run.length - cut < cutMinKeep || retained < total * HISTORY_CUTOFF_KEEP_RATIO)
  ) {
    retained += sizes[--cut];
  }

  while (cut - from >= 4) {
    const m = clean[run[cut]];
    const trimmed = typeof m?.content === 'string' ? m.content.trimStart() : '';
    const boundary =
      chapters ||
      m.role === 'user' ||
      (m.role === 'system' &&
        (/^user:/i.test(trimmed) ||
          (!/^assistant:/i.test(trimmed) && (run.length - cut) % 2 === 0)));

    if (boundary && unique(keys[cut]) === cut) {
      const dropTokens = sizes.slice(from, cut).reduce((n, t) => n + t, 0);
      const retainedTokens = sizes.slice(cut).reduce((n, t) => n + t, 0);
      if (!slide && projected <= budget) {
        if (dropTokens < budget * 0.10) {
          const chats = new Set(part.chatIndices);
          const dominantCard = clean.some(
            (m, i) =>
              i > part.chatStart &&
              i < part.chatEnd &&
              !chats.has(i) &&
              m?.role === 'user' &&
              messageContentTokens(m) >= budget * 0.50
          );
          if (dominantCard) {
            return keep({
              ...diag('low_saving', slideShift, slideRewritten),
              ...(debug && {
                from,
                cut,
                rawSize,
                projected,
                retainedTokens,
                dropTokens,
                slide: false,
              }),
            });
          }
        }
      }
      const anchor = {
        key: keys[cut],
        pinned,
        ...(chapters && { chapters }),
        ...(mixed && { mixed }),
        ...(mixedCarryFloor > minKeep && { carryKeep: mixedCarryFloor }),
      };
      if (ord && ord !== 'one') anchor.ord = ord;
      if (step && step !== 1) anchor.step = step;
      return done(
        anchor,
        run.slice(pinned, cut),
        debug
          ? {
              ...diag('activated', slideShift, slideRewritten),
              from,
              cut,
              minKeep: cutMinKeep,
              cfgMinKeep: baseMinKeep,
              rawSize,
              projected: slide ? null : projected,
              retainedTokens,
              dropTokens,
              slide,
            }
          : null
      );
    }
    cut -= 1;
  }

  return keep(diag('no_unique_boundary', slideShift, slideRewritten));
}

function extractChatMetaFromChatObj(chatObj) {
  const allChatIds = new Set();
  const disabledChatIds = new Set();
  const storeTurnFingerprints = new Set();
  const chatIdToIndex = new Map();
  const chatIdToHash = new Map();
  const recentTexts = [];
  let lastActiveUserData = '';
  let lastActiveUserChatId = '';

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
      else if (typeof entry.data === 'string') chatIdToHash.set(cid, hashText(entry.data));
    }
    if (!isDis && typeof entry.data === 'string' && entry.data.trim()) {
      const trimmedData = entry.data.trim();
      const role = entry.role === 'char' ? 'assistant' : entry.role;
      if (role === 'user' || role === 'assistant') {
        storeTurnFingerprints.add(`${role}\0${trimmedData}`);
      }
      recentTexts.push(trimmedData);
      if (recentTexts.length > 2) recentTexts.shift();
      if (entry.role === 'user') {
        lastActiveUserData = trimmedData;
        lastActiveUserChatId = cid;
      }
    }
  }

  return {
    allChatIds,
    disabledChatIds,
    storeTurnFingerprints,
    chatIdToIndex,
    chatIdToHash,
    recentTexts,
    lastActiveUserData,
    lastActiveUserChatId,
    storeMessageCount: msgs.length,
  };
}
async function resolveScopeIdentity(api, { includeSources = false } = {}) {
  let charId = 'default';
  let chatId = 'default';
  let charName = '';
  let chat = null;
  let charGlobalLoreRef = null;
  let chatLocalLoreRef = null;
  let charIdx = -1;
  let chatIdx = -1;

  if (api) {
    try {
      charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      // Guard: avoid calling getCurrentChatIndex() when no character is selected (charIdx < 0).
      chatIdx =
        charIdx >= 0 && typeof api.getCurrentChatIndex === 'function'
          ? await api.getCurrentChatIndex()
          : -1;

      // 1. Prefer lightweight `getChatFromIndex(charIdx, chatIdx)` FIRST to avoid copying the
      //    entire character object and to bypass PocketRisu's lazy `_placeholder: true` stubs.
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
      let char = null;
      if (typeof api.getCharacter === 'function') {
        try {
          char = await api.getCharacter();
        } catch {
          char = null;
        }
      }
      if (!char && charIdx >= 0 && typeof api.getCharacterFromIndex === 'function') {
        try {
          char = await api.getCharacterFromIndex(charIdx);
        } catch {
          char = null;
        }
      }

      if (char && typeof char === 'object') {
        charId = String(char.chaId || (charIdx >= 0 ? `idx_${charIdx}` : 'default'));
        charName = String(char.nickname || char.name || '');
        if (Array.isArray(char.globalLore) && char.globalLore.length > 0) {
          charGlobalLoreRef = char.globalLore;
        }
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
        if (Array.isArray(chat.localLore) && chat.localLore.length > 0) {
          chatLocalLoreRef = chat.localLore;
        }
      } else if (chatIdx >= 0) {
        chatId = `chat_${chatIdx}`;
      }
    } catch {
      // Keep the same default IDs when the host has no active chat.
    }
  }

  const identity = {
    scopeKey: `char:${charId}:chat:${chatId}`,
    charId,
    chatId,
    charName,
    charIdx,
    chatIdx,
  };
  return includeSources ? { ...identity, chat, charGlobalLoreRef, chatLocalLoreRef } : identity;
}
async function resolveChatScope(api, messages, settings) {
  const { chat, charGlobalLoreRef, chatLocalLoreRef, ...identity } =
    await resolveScopeIdentity(api, { includeSources: true });
  const chatMessageIds = new Set();
  let chatMeta = null;
  let storeMessageCount = 0;
  const lorebookHints = [];
  const lorebookEntries = [];
  let lorebookCatalogLoaded = false;
  let lorebookCatalogFailed = false;

  if (api) {
    if (Array.isArray(chat?.message)) {
      chatMeta = extractChatMetaFromChatObj(chat);
      storeMessageCount = chatMeta.storeMessageCount;
      for (const cid of chatMeta.allChatIds) chatMessageIds.add(cid);
    }

    const needLorebookHints = settings?.useLorebookHints !== false;
    const needDynamicLorebooks = settings?.dynamicLorebookIsolation !== false;
    if (needLorebookHints || needDynamicLorebooks) {
      let primary = null;
      if (typeof api.getCurrentLorebookEntries === 'function') {
        try {
          primary = await api.getCurrentLorebookEntries();
        } catch {
          lorebookCatalogFailed = true;
        }
      }
      // An explicit API outage must not leave us with a partial catalog.
      const seenEntrySig = new Set();
      const sources = lorebookCatalogFailed ? [] : [primary, charGlobalLoreRef, chatLocalLoreRef];
      for (const source of sources) {
        if (!Array.isArray(source)) continue;
        lorebookCatalogLoaded = true;
        for (const e of source) {
          if (typeof e?.content !== 'string') continue;
          const sig = JSON.stringify([
            ...[e.id, e.comment, e.key, e.secondkey, e.folder].map((v) => String(v ?? '').trim()),
            e.mode ?? '',
            Boolean(e.alwaysActive),
            Boolean(e.selective),
            Number(e.activationPercent),
            e.content.replace(/\r\n?/g, '\n').trim(),
          ]);
          if (seenEntrySig.has(sig)) continue;
          seenEntrySig.add(sig);
          if (needDynamicLorebooks) lorebookEntries.push(e);
          if (!needLorebookHints) continue;
          const body = e.content.trim();
          const name = String(e.comment || e.key || '').trim();
          if (!name || body.length < 12) continue;
          lorebookHints.push({ name, snippet: body.slice(0, 120), alwaysActive: Boolean(e.alwaysActive) });
        }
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
    ...identity,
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
const CONDITIONAL_ACTIVATION_DECORATOR_RE =
  /^@@{1,2}(?:activate_only_after|activate_only_every|dont_activate)(?:\s|$)/i;
const CBS_ANY_RE = /\{\{[\s\S]*?\}\}|<(?:user|char)>/i;
const CBS_DYNAMIC_RE = /\{\{(?!\s*(?:char|user|br|newline|space|trim)\s*\}\})[\s\S]*?\}\}/i;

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

const SILENT_LOREBOOK_CBS_PREFIXES = [
  '//',
  'comment::',
  'hidden_key::',
  'setvar::',
  'settempvar::',
  'addvar::',
  'setdefaultvar::',
  'setglobalvar::',
  'setvar_::',
];

function isSilentLorebookCbs(inner) {
  const lower = String(inner || '').trim().toLowerCase();
  if (!lower) return true;
  for (const p of SILENT_LOREBOOK_CBS_PREFIXES) {
    if (lower.startsWith(p)) return true;
  }
  return false;
}

/**
 * Strip zero-output silent CBS macros (`{{// ...}}`, `{{setvar::...}}`, etc.) in linear O(n)
 * time without regex backtracking so lorebooks with leading/trailing comment or variable lines
 * keep clean literal start/end anchors for Pre-Diff isolation.
 */
function stripSilentCbsMacros(src) {
  if (!src || !src.includes('{{')) return src;
  const len = src.length;
  const parts = [];
  let litStart = 0;
  let i = 0;
  while (i < len) {
    if (src[i] === '{' && i + 1 < len && src[i + 1] === '{') {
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
      if (depth === 0) {
        const inner = src.slice(i + 2, j - 2).trim();
        if (isSilentLorebookCbs(inner)) {
          if (i > litStart) parts.push(src.slice(litStart, i));
          i = j;
          litStart = j;
          continue;
        }
        i = j;
        continue;
      }
    }
    i += 1;
  }
  if (parts.length === 0) return src;
  if (litStart < len) parts.push(src.slice(litStart));
  return parts.join('');
}

/**
 * Strip RisuAI lorebook decorator lines (`@@depth ...`, `@@position ...`, `@@role ...`, etc.)
 * and zero-output silent CBS macros (`{{// ...}}`, `{{setvar::...}}`), and detect any
 * `@@probability <n>` directive that makes an entry probabilistic.
 */
function stripLorebookDecorators(rawContent) {
  const normalized = stripSilentCbsMacros(String(rawContent || '').replace(/\r\n?/g, '\n'));
  const lines = normalized.split('\n');
  const kept = [];
  let hasProbabilisticDecorator = false;
  let hasConditionalActivationDecorator = false;
  let decoratorPrefixActive = true;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (decoratorPrefixActive && trimmed === '') {
      continue;
    }
    if (DECORATOR_LINE_RE.test(trimmed)) {
      if (CONDITIONAL_ACTIVATION_DECORATOR_RE.test(trimmed)) {
        hasConditionalActivationDecorator = true;
      }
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
    hasConditionalActivationDecorator,
  };
}

/**
 * Linear-time CBS scanner (`O(n)` with zero regex backtracking).
 * Extracts literal anchor substrings outside `{{...}}` expressions and `{{#...}}...{{/...}}`
 * conditional blocks so CBS-rendered lorebooks can be matched deterministically while pure-CBS
 * templates safely fall back to untouched normal diff/Jev handling.
 */
function extractCbsLiteralAnchors(template) {
  const src = String(template || '').replace(/<(user|char)>/gi, '{{$1}}');
  const len = src.length;
  const segments = [];
  const blocks = [];
  let openBlock = null;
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
        if (blockDepth === 0 && /^#(?:if(?:_pure)?|when)\b/i.test(exprInner)) {
          openBlock = { start: i, branchStarts: [j], branchEnds: [], hasElse: false };
        }
        blockDepth += 1;
        hasDynamicSegment = true;
      } else if (exprInner.startsWith('/')) {
        if (blockDepth > 0) blockDepth -= 1;
        if (blockDepth === 0 && openBlock) {
          openBlock.branchEnds.push(i);
          openBlock.end = j;
          blocks.push(openBlock);
          openBlock = null;
        }
        hasDynamicSegment = true;
      } else if (blockDepth === 1 && openBlock && /^:else(?:if)?\b/i.test(exprInner)) {
        openBlock.branchEnds.push(i);
        openBlock.branchStarts.push(j);
        if (/^:else\s*$/i.test(exprInner)) {
          openBlock.hasElse = true;
        }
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
    // Trim newlines (and horizontal spaces adjacent to them) strictly on edges touching a CBS segment
    // so empty conditional blocks (`{{#if ...}}...{{/if}}`) match cleanly across whitespace tweaks.
    if (prevIsCbs) anchorText = anchorText.replace(/^(?:[ \t]*\n)+[ \t]*/, '');
    if (nextIsCbs) anchorText = anchorText.replace(/[ \t]*\n[\n \t]*$/, '');
    const nonWs = countNonWsChars(anchorText);
    if (nonWs === 0) continue;
    literalNonWsChars += nonWs;
    anchors.push(anchorText);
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
    src,
    blocks,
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

  const { cleanedTemplate, hasProbabilisticDecorator, hasConditionalActivationDecorator } =
    stripLorebookDecorators(entry.content);
  if (!cleanedTemplate || cleanedTemplate.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return null;
  }

  const activationPercent = Number(entry.activationPercent);
  const isProbabilistic =
    hasProbabilisticDecorator ||
    (Number.isFinite(activationPercent) && activationPercent >= 0 && activationPercent < 100);
  const alwaysActive =
    (Boolean(entry.alwaysActive) || entry.mode === 'constant') &&
    !isProbabilistic &&
    !hasConditionalActivationDecorator;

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

  // Pattern A only: expand edge (or single-wrapper) conditional CBS blocks (`{{#if}}` / `{{#when}}`
  // with optional `{{:else}}` branches) into concrete branch/omission forms so standalone character
  // lorebooks match without ever allowing arbitrary unverified multiline edges.
  let standaloneForms = null;
  if (hasCbs && Array.isArray(anchorInfo.blocks) && anchorInfo.blocks.length > 0) {
    const { src, blocks } = anchorInfo;
    const targetBlocks = blocks.filter((b) => b.start === 0 || b.end === src.length);
    if (targetBlocks.length === 0 && !anchorInfo.canMatchSafely && blocks.length === 1) {
      targetBlocks.push(blocks[0]);
    }
    if (targetBlocks.length > 0) {
      let forms = [src];
      for (const b of targetBlocks.slice().reverse()) {
        const variants = [];
        for (let k = 0; k < b.branchStarts.length && variants.length < 4; k++) {
          variants.push(src.slice(b.branchStarts[k], b.branchEnds[k]));
        }
        if (!b.hasElse) variants.push('');
        forms = forms
          .flatMap((t) => variants.map((v) => t.slice(0, b.start) + v + t.slice(b.end)))
          .slice(0, 8);
      }
      const valid = forms
        .map((t) => t.trim())
        .filter((t) => t.length >= MIN_LOREBOOK_TEMPLATE_CHARS)
        .map((t) => extractCbsLiteralAnchors(t))
        .filter((a) => a.canMatchSafely);
      if (valid.length > 0) {
        standaloneForms = valid;
      }
    }
  }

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
    poolEligible: hasStableMetadataId,
    anchors: anchorInfo.anchors,
    standaloneForms,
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
function collectDynamicLorebookCatalog(rawEntries, diag = null) {
  if (diag) {
    diag.lbAlwaysActive = 0;
    diag.lbCbsUnsafe = 0;
  }
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
  const baseCounts = new Map();
  const staged = [];
  const seenTemplateKey = new Set();

  for (const raw of rawEntries) {
    const firstPass = normalizeLorebookEntry(raw);
    if (!firstPass) continue;
    if (!firstPass.isDynamic) {
      if (diag) diag.lbAlwaysActive += 1;
      continue;
    }
    if (!firstPass.canMatchSafely && !firstPass.standaloneForms?.length) {
      if (diag) diag.lbCbsUnsafe += 1;
      continue;
    }
    const dedupSig = `${firstPass.logicalKey}:${firstPass.templateHash}`;
    if (seenTemplateKey.has(dedupSig)) continue;
    seenTemplateKey.add(dedupSig);
    const prevCount = baseCounts.get(firstPass.logicalKey) || 0;
    baseCounts.set(firstPass.logicalKey, prevCount + 1);
    staged.push({ raw, firstPass, occ: prevCount });
  }

  const catalog = [];
  for (const item of staged) {
    const needsDisambig = (baseCounts.get(item.firstPass.logicalKey) || 0) > 1;
    const norm = needsDisambig
      ? normalizeLorebookEntry(item.raw, {
          disambigKeySuffix: `tpl:${item.firstPass.templateHash}:occ:${item.occ}`,
        })
      : item.firstPass;
    if (!norm) continue;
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

function normalizeLinesTrimForLorebook(text) {
  return String(text || '')
    .replace(/[^\S\n]*\n\s*/g, '\n')
    .trim();
}

function matchesStandaloneForm(text, form, anchors = form.anchors) {
  if (!form.startsWithLiteral && !form.leadingCbsSingleLine) return false;
  if (!form.endsWithLiteral && !form.trailingCbsSingleLine) return false;
  const hit = matchAnchorsInOrder(text, anchors);
  if (!hit) return false;
  const lead = text.slice(0, hit.firstPos);
  const tail = text.slice(hit.lastEnd);
  return (
    (!lead || (!form.startsWithLiteral && isValidCbsEdgeSlice(lead))) &&
    (!tail || (!form.endsWithLiteral && isValidCbsEdgeSlice(tail)))
  );
}

function classifyDiagChar(ch) {
  if (ch === undefined || ch === '') return 'eof';
  if (ch === '\n' || ch === '\r') return 'nl';
  if (ch === ' ' || ch === '\t') return 'space';
  if (ch === ':') return 'colon';
  if (ch === '<' || ch === '>') return ch === '<' ? 'lt' : 'gt';
  if (ch === '{' || ch === '}') return 'brace';
  if (ch === '[' || ch === ']') return 'bracket';
  const code = ch.charCodeAt(0);
  if (code > 127) return 'non_ascii';
  if (/[A-Za-z0-9]/.test(ch)) return 'alnum';
  return 'punct';
}

function countMatchedAnchorsInOrder(text, anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) return 0;
  let searchFrom = 0;
  let matched = 0;
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const idx = text.indexOf(anchor, searchFrom);
    if (idx < 0) break;
    matched += 1;
    searchFrom = idx + anchor.length;
  }
  return matched;
}

function commonEdgeChars(a, b) {
  const minLen = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < minLen && a.charCodeAt(pre) === b.charCodeAt(pre)) pre += 1;
  let suf = 0;
  while (
    suf < minLen - pre &&
    a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)
  ) {
    suf += 1;
  }
  return pre + suf;
}

/**
 * Conservative Pattern A matcher for standalone plain-text lorebooks that had a small in-place
 * edit or tag injection (e.g. RisuAI `editprocess` regex or sibling plugin `[...]` insertion)
 * while keeping the exact opening/closing boundaries and >= 85% ordered content intact.
 */
function matchesEditedPlainStandaloneLorebook(msg, needle) {
  if (needle.length < 200) return false;
  if (msg.length < needle.length * 0.75 || msg.length > needle.length * 1.35) return false;

  const tplLines = needle.split('\n');
  const msgLines = msg.split('\n');
  if (tplLines.length === 1 && msgLines.length === 1) {
    if (needle.length < 400) return false;
    if (!msg.startsWith(needle.slice(0, 24)) || !msg.endsWith(needle.slice(-24))) return false;
    return commonEdgeChars(needle, msg) / Math.max(needle.length, msg.length) >= 0.85;
  }

  if (
    msgLines[0] !== tplLines[0] &&
    !(needle.length >= 400 && msg.startsWith(needle.slice(0, 24)))
  ) {
    return false;
  }
  const lastLineSame = msgLines[msgLines.length - 1] === tplLines[tplLines.length - 1];
  if (!lastLineSame && !(needle.length >= 400 && msg.endsWith(needle.slice(-24)))) return false;

  let ti = 0;
  let mi = 0;
  let matchedChars = 0;
  const maxLookahead = 8;

  while (ti < tplLines.length && mi < msgLines.length) {
    if (tplLines[ti] === msgLines[mi]) {
      matchedChars += tplLines[ti].length;
      ti += 1;
      mi += 1;
      continue;
    }
    let bestDt = -1;
    let bestDm = -1;
    let bestCost = Infinity;
    const dtMax = Math.min(maxLookahead, tplLines.length - 1 - ti);
    const dmMax = Math.min(maxLookahead, msgLines.length - 1 - mi);
    for (let dt = 0; dt <= dtMax; dt++) {
      for (let dm = 0; dm <= dmMax; dm++) {
        if (dt === 0 && dm === 0) continue;
        if (dt + dm >= bestCost) continue;
        if (tplLines[ti + dt] === msgLines[mi + dm]) {
          bestDt = dt;
          bestDm = dm;
          bestCost = dt + dm;
        }
      }
    }
    if (bestDt === 1 && bestDm === 1) {
      matchedChars += commonEdgeChars(tplLines[ti], msgLines[mi]);
      ti += 1;
      mi += 1;
    } else if (bestCost < Infinity) {
      ti += bestDt;
      mi += bestDm;
    } else {
      matchedChars += commonEdgeChars(tplLines[ti], msgLines[mi]);
      ti += 1;
      mi += 1;
    }
  }

  const tplChars = Math.max(1, needle.length - (tplLines.length - 1));
  const msgChars = Math.max(1, msg.length - (msgLines.length - 1));
  return matchedChars / tplChars >= 0.85 && matchedChars / msgChars >= 0.85;
}

/**
 * Pattern A: match a standalone preChat message against the dynamic lorebook catalog.
 */
function matchStandaloneLorebookMessage(content, catalog, scanDiag = null) {
  if (typeof content !== 'string' || !Array.isArray(catalog) || catalog.length === 0) {
    return null;
  }
  const normalized = content.replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return null;
  }
  const normalizedLinesTrim = normalizeLinesTrimForLorebook(normalized);

  for (const entry of catalog) {
    if (!entry.hasCbs) {
      const needle = normalizeLinesTrimForLorebook(entry.cleanedTemplate);
      if (
        normalized === entry.cleanedTemplate ||
        normalizedLinesTrim === needle ||
        matchesEditedPlainStandaloneLorebook(normalizedLinesTrim, needle)
      ) {
        return {
          entry,
          renderedText: normalized,
        };
      }
      if (scanDiag && needle.length > scanDiag.lbMaxPrefixMatch) {
        let lo = scanDiag.lbMaxPrefixMatch;
        let hi = Math.min(needle.length, normalizedLinesTrim.length);
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (normalizedLinesTrim.includes(needle.slice(0, mid))) lo = mid;
          else hi = mid - 1;
        }
        if (lo > scanDiag.lbMaxPrefixMatch) {
          const matchPos = normalizedLinesTrim.indexOf(needle.slice(0, lo));
          scanDiag.lbMaxPrefixMatch = lo;
          scanDiag.lbBestEntryLen = needle.length;
          scanDiag.lbBestMsgLen = normalizedLinesTrim.length;
          scanDiag.lbBestMatchPos = matchPos;
          scanDiag.lbBestDiffKind = lo >= needle.length ? 'exact_in_msg' : 'mid_diff';
          scanDiag.lbBestPrevChar =
            matchPos > 0 ? classifyDiagChar(normalizedLinesTrim[matchPos - 1]) : 'start';
          scanDiag.lbBestEntryChar = classifyDiagChar(needle[lo]);
          scanDiag.lbBestMsgChar =
            matchPos >= 0 ? classifyDiagChar(normalizedLinesTrim[matchPos + lo]) : 'eof';
        }
      }
      continue;
    }

    const maxLen = Math.max(
      entry.cleanedTemplate.length * 3,
      entry.cleanedTemplate.length + MAX_CBS_RENDERED_EXPANSION_CHARS
    );
    if (normalized.length > maxLen) {
      continue;
    }

    const forms = entry.standaloneForms?.length ? entry.standaloneForms : [entry];
    for (const form of forms) {
      if (normalized.length < form.literalNonWsChars) {
        continue;
      }
      const trimmedAnchors = form.anchors.map(normalizeLinesTrimForLorebook);
      if (
        matchesStandaloneForm(normalized, form) ||
        matchesStandaloneForm(normalizedLinesTrim, form, trimmedAnchors)
      ) {
        return {
          entry,
          renderedText: normalized,
        };
      }
      if (scanDiag && trimmedAnchors.length > 0) {
        const matched = countMatchedAnchorsInOrder(normalizedLinesTrim, trimmedAnchors);
        if (
          matched > scanDiag.lbCbsMatchedAnchors ||
          (matched > 0 &&
            matched === scanDiag.lbCbsMatchedAnchors &&
            trimmedAnchors.length > scanDiag.lbCbsTotalAnchors)
        ) {
          scanDiag.lbCbsMatchedAnchors = matched;
          scanDiag.lbCbsTotalAnchors = trimmedAnchors.length;
          scanDiag.lbCbsBestTplLen = entry.cleanedTemplate.length;
          scanDiag.lbCbsBestMsgLen = normalizedLinesTrim.length;
        }
      }
    }
  }

  return null;
}

function findPatternBMatchInText(normText, entry, occupiedIntervals) {
  const overlapsOccupied = (start, end) =>
    occupiedIntervals.some((iv) => start < iv.end && end > iv.start);

  if (!entry.hasCbs) {
    const lines = normalizeLinesTrimForLorebook(entry.cleanedTemplate).split('\n');
    if (!lines[0]) return null;
    const gap = /[^\S\n]*\n\s*/y;
    for (let pos = normText.indexOf(lines[0]); pos >= 0; pos = normText.indexOf(lines[0], pos + 1)) {
      let start = pos;
      while (start > 0 && (normText[start - 1] === ' ' || normText[start - 1] === '\t')) {
        start -= 1;
      }
      if (!isCleanMatchStart(normText, start)) continue;
      let end = pos + lines[0].length;
      let i = 1;
      for (; i < lines.length; i++) {
        gap.lastIndex = end;
        if (!gap.test(normText) || !normText.startsWith(lines[i], gap.lastIndex)) break;
        end = gap.lastIndex + lines[i].length;
      }
      if (i !== lines.length) continue;
      while (end < normText.length && (normText[end] === ' ' || normText[end] === '\t')) {
        end += 1;
      }
      if (isCleanMatchEnd(normText, end) && !overlapsOccupied(start, end)) {
        return { start, end };
      }
    }
    return null;
  }

  // Pattern B for CBS entries requires unambiguous start & end boundaries (literal boundary or
  // bounded single-line CBS prefix/suffix) so adjacent non-lorebook prose and XML tags (`<lore>`,
  // `</lore>`) are never corrupted (P1-LB-R3).
  if (!entry.canMatchSafely) {
    return null;
  }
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
  if (cacheStamp(msg)) return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  // Allow `role: 'system'` lorebook cards strictly inside preChat (already bounded before
  // `chatStart` / `[Start a new chat]`) even when RisuAI tags them `removable: true` for context
  // trimming, while keeping all `user`/`assistant` removable messages strictly protected.
  if (msg.removable === true && msg.role !== 'system') return false;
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
  { chatMessageIds = null, chatMeta = null, diag = null, scanDiag = null } = {}
) {
  if (scanDiag) {
    scanDiag.lbPreChatEnd = 0;
    scanDiag.lbScanned = 0;
    scanDiag.lbSkipped = 0;
    scanDiag.lbDynPlain = 0;
    scanDiag.lbDynCbs = 0;
    scanDiag.lbMaxPrefixMatch = 0;
    scanDiag.lbBestEntryLen = 0;
    scanDiag.lbBestMsgLen = 0;
    scanDiag.lbBestMatchPos = -1;
    scanDiag.lbBestDiffKind = 'none';
    scanDiag.lbCbsMatchedAnchors = 0;
    scanDiag.lbCbsTotalAnchors = 0;
  }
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

  const catalog = collectDynamicLorebookCatalog(lorebookEntries, diag);
  if (scanDiag) {
    scanDiag.lbDynCbs = catalog.filter((e) => e.hasCbs).length;
    scanDiag.lbDynPlain = catalog.length - scanDiag.lbDynCbs;
  }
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
  let preChatEnd = part.chatStart;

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

  if (scanDiag) scanDiag.lbPreChatEnd = preChatEnd;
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
      if (scanDiag && i < preChatEnd) scanDiag.lbSkipped += 1;
      strippedMessages.push(cloneMessage(msg));
      continue;
    }
    if (scanDiag) scanDiag.lbScanned += 1;

    // 1. Pattern A: standalone dynamic lorebook message
    const standalone = matchStandaloneLorebookMessage(msg.content, catalog, scanDiag);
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
    `Apply ONLY these entries for this turn (any other <${LOREBOOK_TAGS.poolEnvelope}> entry is INACTIVE):`,
  ];

  for (const ref of refItems) {
    lines.push(`<${LOREBOOK_TAGS.activeRef} id="${escapeAttr(ref.contentLabel)}" />`);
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
 * Evaluate dynamic lorebook activation, optional Frozen Pool promotion (2nd unchanged
 * observation >= minTokens), CBS/mutation invalidation (`A -> B -> A` ALWAYS emits `update` +
 * `supersedes`, NEVER stale `ref`), and Pool break-even ceiling (`lorebook_pool_limit`).
 * @param {LorebookPoolState | null | undefined} prevPool
 * @param {any[]} extractedEntries
 * @param {JevcacheSettings} settings
 * @param {{ epochId?: string | null, readOnly?: boolean }} [options]
 * @returns {LorebookPoolTransitionResult}
 */
function collectVerifiedPoolHashes(prevPool) {
  const map = new Map();
  const seen = prevPool?.seenByKey;
  if (!seen || typeof seen !== 'object') return map;
  for (const rec of Object.values(seen)) {
    if (
      rec &&
      typeof rec.logicalKey === 'string' &&
      rec.poolLabel &&
      !rec.poolInvalidated &&
      !rec.mutated &&
      typeof rec.poolHash === 'string' &&
      rec.poolHash
    ) {
      map.set(rec.logicalKey, rec.poolHash);
    }
  }
  return map;
}
function evaluateLorebookPoolTransition(
  prevPool,
  extractedEntries,
  settings,
  { epochId = null, readOnly = false, warmPoolHashes = null, diag = null } = {}
) {
  const basePool =
    prevPool && typeof prevPool === 'object' && prevPool.seenByKey
      ? JSON.parse(JSON.stringify(prevPool))
      : createEmptyLorebookPool(epochId);
  if (epochId && !basePool.epochId) {
    basePool.epochId = epochId;
  }

  const poolEnabled = settings?.lorebookPoolEnabled !== false;
  const minPoolTokens = Number(
    settings?.lorebookPoolMinTokens ?? DEFAULT_SETTINGS.lorebookPoolMinTokens
  );
  if (diag) {
    Object.assign(diag, {
      enabled: poolEnabled,
      minTok: minPoolTokens,
      belowMin: 0,
      unstableId: 0,
      firstSeen: 0,
      mutated: 0,
      poolLimit: 0,
    });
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

  const maxPoolTokens = Number(
    settings?.maxLorebookPoolTokens ?? DEFAULT_SETTINGS.maxLorebookPoolTokens
  );
  const maxPoolEntries = Number(
    settings?.maxLorebookPoolEntries ?? DEFAULT_SETTINGS.maxLorebookPoolEntries
  );

  // Deduplicate identical `(logicalKey, renderedHash)` within the same turn
  const deduped = [];
  const seenTurnSig = new Set();
  const activeLogicalKeys = new Set();
  const candidates = [];
  const isMutated = (rec, hash) => rec.mutated || hash !== rec.firstHash || hash !== rec.lastHash;
  for (const item of entries) {
    if (!item || !item.logicalKey || !item.renderedText) continue;
    const sig = `${item.logicalKey}:${item.renderedHash}`;
    if (seenTurnSig.has(sig)) continue;
    seenTurnSig.add(sig);
    const tokens = Number.isFinite(Number(item.tokens))
      ? Number(item.tokens)
      : estimateTokens(item.renderedText);
    const i = deduped.length;
    deduped.push({ item, tokens });

    // Only the first rendering of a key can promote. Later distinct hashes are mutations.
    if (activeLogicalKeys.has(item.logicalKey)) continue;
    activeLogicalKeys.add(item.logicalKey);
    if (readOnly || !poolEnabled) continue;
    const rec = basePool.seenByKey[item.logicalKey];
    if (item.poolEligible === false || tokens < minPoolTokens || tokens > maxPoolTokens) {
      if (diag && (!rec?.poolLabel || isMutated(rec, item.renderedHash))) {
        if (item.poolEligible === false) diag.unstableId++;
        else if (tokens < minPoolTokens) diag.belowMin++;
        else diag.poolLimit++;
      }
      continue;
    }
    const eligible = rec
      ? !rec.poolLabel && !rec.poolInvalidated && !isMutated(rec, item.renderedHash)
      : warmPoolHashes instanceof Map && warmPoolHashes.get(item.logicalKey) === item.renderedHash;
    if (eligible) candidates.push({ i, tokens });
    else if (diag && !rec) diag.firstSeen++;
    else if (diag && (rec.poolInvalidated || isMutated(rec, item.renderedHash))) diag.mutated++;
  }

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

  // Reserve capacity largest-first, but assign labels and render in appearance order.
  const selected = new Set();
  let usedEntries = basePool.totalPoolEntries;
  let usedTokens = basePool.totalPoolTokens;
  candidates.sort((a, b) => b.tokens - a.tokens || a.i - b.i);
  for (const { i, tokens } of candidates) {
    if (usedEntries < maxPoolEntries && usedTokens + tokens <= maxPoolTokens) {
      selected.add(i);
      usedEntries += 1;
      usedTokens += tokens;
    } else {
      if (diag) diag.poolLimit++;
      if (hasEvictablePoolSpace) {
        poolLimitExceeded = true;
        break;
      }
    }
  }

  for (let i = 0; i < deduped.length && !poolLimitExceeded; i++) {
    const { item, tokens } = deduped[i];
    const prevSeen = basePool.seenByKey[item.logicalKey] || null;

    // 1. First observation in this Epoch -> emit verbatim in Tier 3 unless this exact hash was
    //    already validly pooled in the prior Epoch and carried across a routine rebase.
    if (!prevSeen) {
      if (selected.has(i)) {
        const poolLabel = `LP-${basePool.nextPoolSeq}`;
        basePool.nextPoolSeq += 1;
        basePool.totalPoolEntries += 1;
        basePool.totalPoolTokens += tokens;
        basePool.seenByKey[item.logicalKey] = {
          logicalKey: item.logicalKey,
          name: item.name,
          observedCount: 2,
          firstHash: item.renderedHash,
          lastHash: item.renderedHash,
          lastLabel: poolLabel,
          mutated: false,
          hasDynamicCbs: Boolean(item.hasDynamicCbs),
          poolLabel,
          poolHash: item.renderedHash,
          poolTokens: tokens,
          poolInvalidated: false,
          invalidatedPoolLabel: null,
        };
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

    // 2. Mutated / CBS-changed entry (including `A -> B -> A` reversion!):
    //    Permanently disqualify from Frozen Pool for this Epoch, invalidate any prior `LP-k`,
    //    and ALWAYS emit full verbatim `mode: 'update'` with `supersedes` — NEVER emit stale `ref`!
    if (isMutated(prevSeen, item.renderedHash)) {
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

    // 3. Unchanged rendered content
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
    if (selected.has(i)) {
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

    // 3c. Ineligible or no room left -> full verbatim in Tier 3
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
  const effectivePostOverride =
    part.fixedPostCount > 0 ? part.fixedPostCount : postCountOverride;
  const end =
    Number.isInteger(effectivePostOverride) &&
    effectivePostOverride > 0 &&
    list.length - effectivePostOverride >= 1
      ? Math.min(defaultEnd, list.length - effectivePostOverride)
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
  chatMeta = null
) {
  if (historyInfo?.hiddenLiveChatIds?.size) return { isFastPath: false, reason: 'prefix_modified' };
  const hasSlidingSplit = Boolean(
    historyInfo &&
      historyInfo.frontTrimmedCount > 0 &&
      Number.isInteger(historyInfo.firstTrimmedPrevIdx) &&
      historyInfo.firstTrimmedPrevIdx >= 0
  );
  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    hasSlidingSplit ? historyInfo.firstTrimmedPrevIdx : null,
    null,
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

/**
 * Find enclosing balanced XML/HTML tags around a character span [start, end].
 */
function findEnclosingXmlBlocks(text, start, end) {
  const allBlocks = [];
  const tagRe = /<(\/?)([A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*)(?:\s[^<>]*)?(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(text)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2];
    const isSelfClose = match[3] === '/';
    if (isSelfClose) continue;
    if (!isClose) {
      stack.push({ name, openStart: match.index, openEnd: match.index + match[0].length });
    } else {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          const open = stack.splice(s, 1)[0];
          const closeEnd = match.index + match[0].length;
          allBlocks.push({
            tag: open.name,
            tagLower: open.name.toLowerCase(),
            start: open.openStart,
            end: closeEnd,
          });
          break;
        }
      }
    }
  }
  const blocks = [];
  for (const b of allBlocks) {
    if (b.start <= start && b.end >= end) {
      const sectionIndex = allBlocks.filter((x) => x.tagLower === b.tagLower && x.start < b.start).length;
      blocks.push({
        tag: b.tag,
        start: b.start,
        end: b.end,
        sectionIndex,
      });
    }
  }
  // Sort innermost to outermost
  blocks.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return blocks;
}

/**
 * Find enclosing Markdown heading sections around [start, end].
 */
function findEnclosingMarkdownSections(text, start, end) {
  const lines = [];
  let offset = 0;
  for (const rawLine of text.split('\n')) {
    lines.push({ text: rawLine, start: offset, end: offset + rawLine.length });
    offset += rawLine.length + 1;
  }

  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].text.match(/^(#{1,4})\s+(.+?)\r?$/);
    if (m) {
      headings.push({ lineIdx: i, level: m[1].length, title: m[2].trim(), start: lines[i].start });
    }
  }
  if (headings.length === 0) return [];

  const sections = [];
  for (let h = 0; h < headings.length; h++) {
    const cur = headings[h];
    if (cur.start > start) break;
    let secEnd = text.length;
    for (let next = h + 1; next < headings.length; next++) {
      if (headings[next].level <= cur.level) {
        secEnd = headings[next].start;
        // Trim trailing newlines before next heading
        while (secEnd > cur.start && (text[secEnd - 1] === '\n' || text[secEnd - 1] === '\r')) {
          secEnd -= 1;
        }
        break;
      }
    }
    let effectiveEnd = end;
    while (effectiveEnd > start && (text[effectiveEnd - 1] === '\r' || text[effectiveEnd - 1] === '\n')) {
      effectiveEnd -= 1;
    }
    if (cur.start <= start && secEnd >= effectiveEnd) {
      const sectionIndex = headings
        .slice(0, h)
        .filter((prevH) => prevH.title.toLowerCase() === cur.title.toLowerCase()).length;
      sections.push({
        heading: cur.title,
        level: cur.level,
        start: cur.start,
        end: secEnd,
        sectionIndex,
      });
    }
  }
  // Sort innermost (deepest heading level / smallest span) first
  sections.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return sections;
}

function buildSectionIndex(text) {
  const src = typeof text === 'string' ? text : '';
  const xmlBlocks = [];
  const tagRe = /<(\/?)([A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*)(?:\s[^<>]*)?(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(src)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2];
    const isSelfClose = match[3] === '/';
    if (isSelfClose) continue;
    if (!isClose) {
      stack.push({ name, openStart: match.index });
    } else {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          const open = stack.splice(s, 1)[0];
          const closeEnd = match.index + match[0].length;
          const tagLower = open.name.toLowerCase();
          xmlBlocks.push({
            tag: open.name,
            tagLower,
            start: open.openStart,
            end: closeEnd,
            sectionIndex: 0,
          });
          break;
        }
      }
    }
  }
  xmlBlocks.sort((a, b) => a.start - b.start || b.end - a.end);
  const xmlTagCounts = new Map();
  for (const b of xmlBlocks) {
    const idx = xmlTagCounts.get(b.tagLower) || 0;
    b.sectionIndex = idx;
    xmlTagCounts.set(b.tagLower, idx + 1);
  }

  const lines = [];
  let offset = 0;
  for (const rawLine of src.split('\n')) {
    lines.push({ text: rawLine, start: offset, end: offset + rawLine.length });
    offset += rawLine.length + 1;
  }

  const mdHeadings = [];
  const bracketHeadings = [];
  for (let i = 0; i < lines.length; i++) {
    const md = lines[i].text.match(/^(#{1,4})\s+(.+?)\r?$/);
    if (md) {
      mdHeadings.push({ lineIdx: i, level: md[1].length, title: md[2].trim(), start: lines[i].start });
      continue;
    }
    const br = lines[i].text.match(/^\[([^\[\]\r\n]{1,60})\]\r?$/);
    if (br) {
      bracketHeadings.push({ lineIdx: i, title: br[1].trim(), start: lines[i].start });
    }
  }

  const trimTrailingNewlines = (pos, floor) => {
    let end = pos;
    while (end > floor && (src[end - 1] === '\n' || src[end - 1] === '\r')) end -= 1;
    return end;
  };

  const mdEndPos = new Array(mdHeadings.length).fill(src.length);
  const mdLevelStack = [];
  for (let h = 0; h < mdHeadings.length; h++) {
    const cur = mdHeadings[h];
    while (
      mdLevelStack.length > 0 &&
      mdHeadings[mdLevelStack[mdLevelStack.length - 1]].level >= cur.level
    ) {
      const prevIdx = mdLevelStack.pop();
      mdEndPos[prevIdx] = trimTrailingNewlines(cur.start, mdHeadings[prevIdx].start);
    }
    mdLevelStack.push(h);
  }
  const mdTitleCounts = new Map();
  const mdSections = mdHeadings.map((cur, h) => {
    const titleLower = cur.title.toLowerCase();
    const sectionIndex = mdTitleCounts.get(titleLower) || 0;
    mdTitleCounts.set(titleLower, sectionIndex + 1);
    return {
      heading: cur.title,
      headingLower: titleLower,
      level: cur.level,
      start: cur.start,
      end: mdEndPos[h],
      sectionIndex,
    };
  });

  const mdStarts = mdHeadings.map((h) => h.start);
  let mdCursor = 0;
  const brTitleCounts = new Map();
  const bracketSections = bracketHeadings.map((cur, b) => {
    let secEnd = src.length;
    if (b + 1 < bracketHeadings.length) secEnd = Math.min(secEnd, bracketHeadings[b + 1].start);
    while (mdCursor < mdStarts.length && mdStarts[mdCursor] <= cur.start) {
      mdCursor += 1;
    }
    if (mdCursor < mdStarts.length) {
      secEnd = Math.min(secEnd, mdStarts[mdCursor]);
    }
    secEnd = trimTrailingNewlines(secEnd, cur.start);
    const titleLower = cur.title.toLowerCase();
    const sectionIndex = brTitleCounts.get(titleLower) || 0;
    brTitleCounts.set(titleLower, sectionIndex + 1);
    return {
      heading: cur.title,
      headingLower: titleLower,
      start: cur.start,
      end: secEnd,
      sectionIndex,
    };
  });

  return { src, xmlBlocks, mdSections, bracketSections };
}

function lookupEnclosing(index, start, end) {
  if (!index) return { xml: [], md: [], bracket: [], s: 0, effectiveEnd: 0 };
  const s = Math.max(0, Number.isInteger(start) ? start : 0);
  const rawEnd = Math.max(s, Number.isInteger(end) ? end : s);
  let effectiveEnd = rawEnd;
  while (
    effectiveEnd > s &&
    (index.src[effectiveEnd - 1] === '\r' || index.src[effectiveEnd - 1] === '\n')
  ) {
    effectiveEnd -= 1;
  }
  const bySpanAsc = (a, b) => (a.end - a.start) - (b.end - b.start);
  const xml = index.xmlBlocks.filter((b) => b.start <= s && b.end >= effectiveEnd).sort(bySpanAsc);
  const md = index.mdSections.filter((b) => b.start <= s && b.end >= effectiveEnd).sort(bySpanAsc);
  const bracket = index.bracketSections
    .filter((b) => b.start <= s && b.end >= effectiveEnd)
    .sort(bySpanAsc);
  return { xml, md, bracket, s, effectiveEnd };
}

function lookupSectionKey(index, start, end, options = {}) {
  const { xml, md, bracket, s, effectiveEnd } = lookupEnclosing(index, start, end);
  const xmlList = options?.includeSelfXml
    ? xml
    : xml.filter((b) => b.start < s || b.end > effectiveEnd);
  const parts = [];
  if (xmlList.length > 0) {
    parts.push(`xml:${xmlList.map((x) => `${x.tagLower}#${x.sectionIndex}`).join('/')}`);
  }
  if (md.length > 0) parts.push(`md:${md.map((x) => `h${x.level}:${x.headingLower}#${x.sectionIndex}`).join('/')}`);
  if (bracket.length > 0) parts.push(`br:${bracket.map((x) => `${x.headingLower}#${x.sectionIndex}`).join('/')}`);
  return parts.join('|');
}

function lookupSectionHints(index, start, end, options = {}) {
  const { xml, md, bracket, s, effectiveEnd } = lookupEnclosing(index, start, end);
  const strictXml = xml.filter((b) => b.start < s || b.end > effectiveEnd);
  const xmlHit = options?.includeSelfXml ? xml[0] || null : strictXml[0] || xml[0] || null;
  const mdHit = md[0] || null;
  const brHit = bracket[0] || null;
  const candidates = [];
  if (xmlHit) {
    candidates.push({
      span: xmlHit.end - xmlHit.start,
      rank: 0,
      enclosingTag: xmlHit.tag,
      enclosingHeading: null,
      sectionIndex: xmlHit.sectionIndex,
    });
  }
  if (mdHit) {
    candidates.push({
      span: mdHit.end - mdHit.start,
      rank: 1,
      enclosingTag: null,
      enclosingHeading: mdHit.heading,
      sectionIndex: mdHit.sectionIndex,
    });
  }
  if (brHit) {
    candidates.push({
      span: brHit.end - brHit.start,
      rank: 2,
      enclosingTag: null,
      enclosingHeading: brHit.heading,
      sectionIndex: brHit.sectionIndex,
    });
  }
  if (candidates.length === 0) {
    return { enclosingTag: null, enclosingHeading: null, sectionIndex: 0, span: Infinity };
  }
  candidates.sort((a, b) => a.span - b.span || a.rank - b.rank);
  const winner = candidates[0];
  return {
    enclosingTag: winner.enclosingTag,
    enclosingHeading: winner.enclosingHeading,
    sectionIndex: winner.sectionIndex,
    span: winner.span,
  };
}

function collectAncestorOrigins(index, start, end, ownOrigin, ownSpan) {
  if (!index) return [];
  const { xml, md, bracket } = lookupEnclosing(index, start, end);
  const out = [];
  const seen = new Set(ownOrigin ? [ownOrigin] : []);
  const add = (origin, span) => {
    if (!origin || seen.has(origin)) return;
    if (Number.isFinite(ownSpan) && span <= ownSpan) return;
    seen.add(origin);
    out.push(origin);
  };
  for (const x of xml) add(`<${x.tag}>`, x.end - x.start);
  for (const m of md) add(m.heading, m.end - m.start);
  for (const b of bracket) add(b.heading, b.end - b.start);
  return out;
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

/**
 * Build deduplicated L0..L4 deterministic candidate boundaries for a changed span in `text`.
 */
function buildCandidateBoundaries(text, spanStart, spanEnd, options = {}) {
  const fullLen = text.length;
  if (fullLen === 0) return [];

  const forFrozenTailSlot = Boolean(options?.forFrozenTailSlot);
  const lineB = expandLineBounds(text, spanStart, spanEnd);
  const paraB = expandParagraphBounds(text, spanStart, spanEnd);
  const xmlBlocks = findEnclosingXmlBlocks(text, lineB.start, lineB.end);
  const mdSections = findEnclosingMarkdownSections(text, lineB.start, lineB.end);

  // Merge structural containers (XML tags & Markdown sections) ordered smallest -> largest
  const structural = [
    ...xmlBlocks.map((b) => ({
      start: b.start,
      end: b.end,
      label: `<${b.tag}>`,
      enclosingTag: b.tag,
      enclosingHeading: null,
      sectionIndex: b.sectionIndex,
    })),
    ...mdSections.map((s) => ({
      start: s.start,
      end: s.end,
      label: `## ${s.heading}`,
      enclosingTag: null,
      enclosingHeading: s.heading,
      sectionIndex: s.sectionIndex,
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

  // A small edit in a document without blank lines can span the entire document at L1.
  const paraLen = paraB.end - paraB.start;
  const allowParagraph = forFrozenTailSlot
    ? paraLen <= 3200 || paraLen <= deltaLen * 3
    : fullLen <= maxFullMessageCandidateChars || paraLen <= 4000 || paraLen <= deltaLen * 4;
  if (allowParagraph) {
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
      sectionIndex: compactStructural[0].sectionIndex,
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
      sectionIndex: compactStructural[1].sectionIndex,
    });
  }

  const allowFullMessage = fullLen <= maxFullMessageCandidateChars;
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
  for (const c of rawCandidates) {
    const sliced = text.slice(c.start, c.end).trim();
    if (!sliced) continue;
    const spanKey = `${c.start}:${c.end}`;
    const candidate = {
      level: c.level,
      start: c.start,
      end: c.end,
      text: sliced,
      description: `${c.description} (${sliced.length} chars)`,
      enclosingTag: c.enclosingTag || null,
      enclosingHeading: c.enclosingHeading || null,
      sectionIndex: Number.isInteger(c.sectionIndex) ? c.sectionIndex : null,
    };
    const existing = bySpan.get(spanKey);
    if (!existing || (priorityRank[candidate.level] || 0) > (priorityRank[existing.level] || 0)) {
      bySpan.set(spanKey, candidate);
    }
  }

  if (allowFullMessage && bySpan.size === 0) {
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

function diffLineRange(
  aLines,
  bLines,
  aOffsets,
  aStrLen,
  bOffsets,
  bStrLen,
  aStart,
  aEnd,
  bStart,
  bEnd,
  depth = 0
) {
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
    const beforeStart =
      m > 0
        ? aOffsets[sA].start
        : sA < aOffsets.length
          ? aOffsets[sA].start
          : aStrLen;
    const beforeEnd = m > 0 ? aOffsets[eA - 1].end : beforeStart;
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
        beforeStart,
        beforeEnd,
        afterStart: startOff,
        afterEnd: endOff,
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
              ...diffLineRange(
                aLines,
                bLines,
                aOffsets,
                aStrLen,
                bOffsets,
                bStrLen,
                curA,
                anc.aIdx,
                curB,
                anc.bIdx,
                depth + 1
              )
            );
          }
          curA = anc.aIdx + 1;
          curB = anc.bIdx + 1;
        }
        if (eA > curA || eB > curB) {
          splitHunks.push(
            ...diffLineRange(
              aLines,
              bLines,
              aOffsets,
              aStrLen,
              bOffsets,
              bStrLen,
              curA,
              eA,
              curB,
              eB,
              depth + 1
            )
          );
        }
        return splitHunks;
      }
    }
    const beforeStart = aOffsets[sA].start;
    const beforeEnd = aOffsets[eA - 1].end;
    const startOff = bOffsets[sB].start;
    const endOff = bOffsets[eB - 1].end;
    return [
      {
        changeKind: 'modified',
        beforeText: aLines.slice(sA, eA).join('\n'),
        afterText: bLines.slice(sB, eB).join('\n'),
        beforeStart,
        beforeEnd,
        afterStart: startOff,
        afterEnd: endOff,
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
  let aCursor = sA;
  let bCursor = sB;
  while (k < ops.length) {
    if (ops[k].type === 'eq') {
      aCursor = ops[k].aIdx + 1;
      bCursor = ops[k].bIdx + 1;
      k += 1;
      continue;
    }
    const hunkStartACursor = aCursor;
    const hunkStartBCursor = bCursor;
    const delIndices = [];
    const insIndices = [];
    while (k < ops.length) {
      if (ops[k].type === 'del') {
        delIndices.push(ops[k].aIdx);
        aCursor = ops[k].aIdx + 1;
        k += 1;
      } else if (ops[k].type === 'ins') {
        insIndices.push(ops[k].bIdx);
        bCursor = ops[k].bIdx + 1;
        k += 1;
      } else if (
        k + 1 < ops.length &&
        ops[k + 1].type !== 'eq' &&
        !bLines[ops[k].bIdx].trim()
      ) {
        // Bridge single blank line between adjacent changes
        delIndices.push(ops[k].aIdx);
        insIndices.push(ops[k].bIdx);
        aCursor = ops[k].aIdx + 1;
        bCursor = ops[k].bIdx + 1;
        k += 1;
      } else {
        break;
      }
    }

    const aStartLine = delIndices.length > 0 ? delIndices[0] : Math.min(aLines.length, hunkStartACursor);
    const aEndLine = delIndices.length > 0 ? delIndices[delIndices.length - 1] + 1 : aStartLine;
    const beforeStart =
      delIndices.length > 0
        ? aOffsets[aStartLine].start
        : aStartLine < aOffsets.length
          ? aOffsets[aStartLine].start
          : aStrLen;
    const beforeEnd = delIndices.length > 0 ? aOffsets[aEndLine - 1].end : beforeStart;

    const bStartLine = insIndices.length > 0 ? insIndices[0] : Math.min(bLines.length, hunkStartBCursor);
    const bEndLine = insIndices.length > 0 ? insIndices[insIndices.length - 1] + 1 : bStartLine;
    const afterStart =
      insIndices.length > 0
        ? bOffsets[bStartLine].start
        : bStartLine < bOffsets.length
          ? bOffsets[bStartLine].start
          : bStrLen;
    const afterEnd = insIndices.length > 0 ? bOffsets[bEndLine - 1].end : afterStart;

    hunks.push({
      changeKind: delIndices.length === 0 ? 'added' : insIndices.length === 0 ? 'removed' : 'modified',
      beforeText: delIndices.map((idx) => aLines[idx]).join('\n'),
      afterText: insIndices.map((idx) => bLines[idx]).join('\n'),
      beforeStart,
      beforeEnd,
      afterStart,
      afterEnd,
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

  const aOffsets = [];
  let aOff = 0;
  for (const l of aLines) {
    aOffsets.push({ start: aOff, end: aOff + l.length });
    aOff += l.length + 1;
  }

  const bOffsets = [];
  let off = 0;
  for (const l of bLines) {
    bOffsets.push({ start: off, end: off + l.length });
    off += l.length + 1;
  }

  const hunks = diffLineRange(
    aLines,
    bLines,
    aOffsets,
    aStr.length,
    bOffsets,
    bStr.length,
    0,
    aLines.length,
    0,
    bLines.length,
    0
  );
  return hunks.flatMap((h) => {
    if (h.afterText.trim()) return [h];
    if (!h.beforeText.trim()) return [];
    return [{
      ...h, changeKind: 'removed', afterText: '', afterEnd: h.afterStart, bLineEnd: h.bLineStart,
    }];
  });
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

/**
 * Align two prefix message lists using message fingerprints & memos so inserted/removed
 * system or lorebook messages don't cascade into false mismatches on every subsequent message.
 */
function alignPrefixMessages(prevPrefix, currPrefix, anchorLastChat = false) {
  // Keep the old user aligned by memo even if its text and an adjacent card both changed.
  const m = prevPrefix.length - Number(anchorLastChat);
  const n = currPrefix.length - Number(anchorLastChat);

  // Build exact key for LCS alignment: exact fingerprint, or chat memo ID when both share a chat memo.
  const prevFps = prevPrefix.map(messageFingerprint);
  const currFps = currPrefix.map(messageFingerprint);
  const prevMemoCounts = new Map();
  const currMemoCounts = new Map();
  for (let idx = 0; idx < prevPrefix.length; idx++) {
    const memo = prevPrefix[idx]?.memo;
    if (memo) prevMemoCounts.set(memo, (prevMemoCounts.get(memo) || 0) + 1);
  }
  for (let idx = 0; idx < currPrefix.length; idx++) {
    const memo = currPrefix[idx]?.memo;
    if (memo) currMemoCounts.set(memo, (currMemoCounts.get(memo) || 0) + 1);
  }

  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (prevFps[i] === currFps[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (prevFps[i] === currFps[j]) {
      pairs.push({ kind: 'same', prevIdx: i, currIdx: j });
      i += 1;
      j += 1;
    } else if (
      prevPrefix[i]?.role === currPrefix[j]?.role &&
      ((prevPrefix[i]?.memo &&
        prevPrefix[i].memo === currPrefix[j]?.memo &&
        prevPrefix[i].memo !== 'lorebook' &&
        !NON_CHAT_MEMOS.has(prevPrefix[i].memo) &&
        prevMemoCounts.get(prevPrefix[i].memo) === 1 &&
        currMemoCounts.get(currPrefix[j].memo) === 1) ||
        dp[i + 1][j + 1] >= Math.max(dp[i + 1][j], dp[i][j + 1]))
    ) {
      pairs.push({ kind: 'modified', prevIdx: i, currIdx: j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
      i += 1;
    } else {
      pairs.push({ kind: 'added', prevIdx: null, currIdx: j });
      j += 1;
    }
  }
  while (i < m) {
    pairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
    i += 1;
  }
  while (j < n) {
    pairs.push({ kind: 'added', prevIdx: null, currIdx: j });
    j += 1;
  }
  if (anchorLastChat) {
    pairs.push({ kind: prevFps[m] === currFps[n] ? 'same' : 'modified', prevIdx: m, currIdx: n });
  }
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

const MIN_ROLLING_CARD_CHARS = 2400;
const MOVING_CARD_MIN_LINES = 6;
const MOVING_CARD_MIN_LEN_RATIO = 0.75;
const MOVING_CARD_MIN_LINE_OVERLAP_PCT = 75;
const MOVING_CARD_MIN_ORDERED_CHAR_SURVIVAL = 0.75;
const MOVING_CARD_MAX_CHANGED_CHAR_RATIO = 0.25;

function splitTrimmedNonEmptyLines(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function lineOverlapPctFromLines(linesA, linesB) {
  const denom = Math.min(linesA.length, linesB.length);
  if (denom <= 0) return 0;
  const counts = new Map();
  for (const line of linesA) counts.set(line, (counts.get(line) || 0) + 1);
  let shared = 0;
  for (const line of linesB) {
    const left = counts.get(line) || 0;
    if (left > 0) {
      shared += 1;
      counts.set(line, left - 1);
    }
  }
  return Math.floor((shared * 100) / denom);
}

function lineOverlapPct(a, b) {
  return lineOverlapPctFromLines(splitTrimmedNonEmptyLines(a), splitTrimmedNonEmptyLines(b));
}

function evaluateMovingCardContinuity(prevText, currText) {
  if (typeof prevText !== 'string' || typeof currText !== 'string') return null;
  const minLen = Math.min(prevText.length, currText.length);
  const maxLen = Math.max(prevText.length, currText.length);
  if (maxLen <= 0 || minLen < maxLen * MOVING_CARD_MIN_LEN_RATIO) return null;

  const linesA = splitTrimmedNonEmptyLines(prevText);
  const linesB = splitTrimmedNonEmptyLines(currText);
  const minLines = Math.min(linesA.length, linesB.length);
  const maxLines = Math.max(linesA.length, linesB.length);
  if (minLines < MOVING_CARD_MIN_LINES || minLines < maxLines * MOVING_CARD_MIN_LEN_RATIO) {
    return null;
  }

  if (lineOverlapPctFromLines(linesA, linesB) < MOVING_CARD_MIN_LINE_OVERLAP_PCT) return null;

  const rawTextHunks = diffTextHunks(prevText, currText);
  let removedChars = 0;
  let addedChars = 0;
  let maxSideChangedChars = 0;
  for (const h of rawTextHunks) {
    const bLen = String(h.beforeText || '').length;
    const aLen = String(h.afterText || '').length;
    removedChars += bLen;
    addedChars += aLen;
    maxSideChangedChars += Math.max(bLen, aLen);
  }
  const prevSurvived = Math.max(0, prevText.length - removedChars);
  const currSurvived = Math.max(0, currText.length - addedChars);
  if (
    prevSurvived < prevText.length * MOVING_CARD_MIN_ORDERED_CHAR_SURVIVAL ||
    currSurvived < currText.length * MOVING_CARD_MIN_ORDERED_CHAR_SURVIVAL ||
    maxSideChangedChars > maxLen * MOVING_CARD_MAX_CHANGED_CHAR_RATIO
  ) {
    return null;
  }

  return { rawTextHunks };
}

// Cards immediately before the active turn can move as new chat arrives.
// Match in order within the two gaps between partitioned chat turns.
function matchMovingCards(prev, curr, foundIdx, chatMessageIds, omitted = 0, missDiag = null, opts = {}) {
  const { prevLastHidden = false, hasPreservedHidden = false, chatIdToIndex = null } = opts;
  const a = prev.part.chatIndices;
  const b = curr.part.chatIndices;
  const hasOmittedTurnBetween = (zone, idxA, idxB) => {
    if (!(chatIdToIndex instanceof Map) || idxA == null || idxB == null) return false;
    const idA = zone.part.rescuedAnchors?.get(idxA) || zone.prefixMessages[idxA]?.memo;
    const idB = zone.part.rescuedAnchors?.get(idxB) || zone.prefixMessages[idxB]?.memo;
    if (typeof idA !== 'string' || typeof idB !== 'string') return false;
    const posA = chatIdToIndex.get(idA);
    const posB = chatIdToIndex.get(idB);
    return Number.isInteger(posA) && Number.isInteger(posB) && posB > posA + 1;
  };
  const gap1Delta = prevLastHidden ? null : -(omitted || 0);
  const pairs = matchCardGap(
    prev, curr, foundIdx, chatMessageIds, gap1Delta,
    (a.at(-2) ?? -1) + 1, prev.part.chatEnd,
    Math.max(foundIdx, b.at(-2) ?? -1) + 1, curr.part.chatEnd,
    missDiag
  );
  const betweenTurns = (zone, indices, allowAdjacentAssistants = false) => {
    const prevRole = zone.prefixMessages[indices.at(-3)]?.role;
    const replyRole = zone.prefixMessages[indices.at(-2)]?.role;
    return (
      (prevRole === 'user' || (allowAdjacentAssistants && prevRole === 'assistant')) &&
      replyRole === 'assistant'
    );
  };
  const allowPrevAdj = Boolean(
    hasPreservedHidden || hasOmittedTurnBetween(prev, a.at(-3), a.at(-2))
  );
  const allowCurrAdj = Boolean(prevLastHidden && b.at(-3) === foundIdx);
  const gap2Delta = prevLastHidden ? foundIdx - a.at(-2) : -(omitted || 0);
  if (
    b.at(-3) >= foundIdx &&
    betweenTurns(prev, a, allowPrevAdj) &&
    betweenTurns(curr, b, allowCurrAdj)
  ) {
    pairs.push(...matchCardGap(
      prev, curr, foundIdx, chatMessageIds, gap2Delta,
      a.at(-3) + 1, a.at(-2), b.at(-3) + 1, b.at(-2),
      missDiag
    ));
  }
  return pairs;
}

function matchCardGap(prev, curr, foundIdx, chatMessageIds, stationaryDelta, prevStart, prevEnd, currStart, end, missDiag = null) {
  // Only treat an index inside the retained overlap (< foundIdx) as stationary.
  const stationary = (i) => {
    if (!Number.isInteger(stationaryDelta)) return null;
    const j = i + stationaryDelta;
    return j >= 0 && j < foundIdx ? curr.prefixMessages[j] : null;
  };
  const lcpLen = (a, b) => {
    const minLen = Math.min(a.length, b.length);
    let i = 0;
    while (i < minLen && a[i] === b[i]) i += 1;
    return i;
  };
  const bumpMaxLcp = (a, b) => {
    const minLen = Math.min(a.length, b.length);
    if (minLen <= 0) return;
    const pct = Math.floor((lcpLen(a, b) * 100) / minLen);
    missDiag.maxLcpPct = missDiag.maxLcpPct === null ? pct : Math.max(missDiag.maxLcpPct, pct);
  };
  const bumpMaxLineOverlap = (a, b) => {
    const pct = lineOverlapPct(a, b);
    missDiag.maxLineOverlapPct =
      missDiag.maxLineOverlapPct === null ? pct : Math.max(missDiag.maxLineOverlapPct, pct);
  };
  const pairs = [];
  const recordMissDiag = (beforeMap, afterMap, skippedStationary, skippedHalfPrefix) => {
    const matchedPrev = new Set(pairs.map((p) => p.prevIdx));
    const matchedCurr = new Set(pairs.map((p) => p.currIdx));
    const pStart = Math.max(prevStart, prev.part.chatStart ?? 0);
    const cStart = Math.max(currStart, curr.part.chatStart ?? 0);
    const eligiblePrev = new Set();
    const eligibleCurr = new Set();
    const collect = (zone, start, limit, matched, eligible, isCurr) => {
      for (let i = start; i < limit; i++) {
        const m = zone.prefixMessages[i];
        if (
          matched.has(i) ||
          typeof m?.content !== 'string' ||
          m.content.length < MIN_ROLLING_CARD_CHARS ||
          chatMessageIds.has(m.memo) ||
          hasMultimodal(m)
        ) continue;
        if (isCurr) {
          missDiag.currLarge += 1;
          missDiag.currLargeTok += estimateTokens(m.content);
        } else {
          missDiag.prevLarge += 1;
        }
        if (m.removable === true && !isRemovableMemoryCard(m)) {
          missDiag.removableBlocked += 1;
          continue;
        }
        eligible.add(i);
      }
    };
    collect(prev, pStart, prevEnd, matchedPrev, eligiblePrev, false);
    collect(curr, cStart, end, matchedCurr, eligibleCurr, true);

    const handledPrev = new Set();
    const handledCurr = new Set();
    // Count colliding head260 keys affecting at least one eligible (i >= start) card; reuse existingMap when present so < start collisions match the loop.
    const markAmbiguous = (zone, eligible, handled, existingMap) => {
      const byHead = new Map();
      for (const i of eligible) {
        const m = zone.prefixMessages[i];
        const key = JSON.stringify([m.role, m.name, m.memo, cacheStamp(m), m.content.slice(0, 260)]);
        let list = byHead.get(key);
        if (!list) {
          list = [];
          byHead.set(key, list);
        }
        list.push(i);
      }
      for (const [key, indices] of byHead) {
        if (existingMap ? existingMap.get(key) === null : indices.length >= 2) {
          missDiag.ambiguousHead += 1;
          for (const i of indices) handled.add(i);
        }
      }
    };
    markAmbiguous(prev, eligiblePrev, handledPrev, beforeMap);
    markAmbiguous(curr, eligibleCurr, handledCurr, afterMap);

    if (skippedStationary) {
      for (const prevIdx of skippedStationary) {
        if (eligiblePrev.has(prevIdx)) {
          missDiag.stationaryCopy += 1;
          handledPrev.add(prevIdx);
        }
      }
    }
    if (skippedHalfPrefix) {
      for (const [prevIdx, currIdx] of skippedHalfPrefix) {
        if (eligiblePrev.has(prevIdx) && eligibleCurr.has(currIdx)) {
          missDiag.halfPrefixFail += 1;
          handledPrev.add(prevIdx);
          handledCurr.add(currIdx);
          bumpMaxLcp(prev.prefixMessages[prevIdx].content, curr.prefixMessages[currIdx].content);
          bumpMaxLineOverlap(prev.prefixMessages[prevIdx].content, curr.prefixMessages[currIdx].content);
        }
      }
    }

    const byUniqueIdentity = (zone, eligible, handled) => {
      const byId = new Map();
      for (const i of eligible) {
        if (handled.has(i)) continue;
        const m = zone.prefixMessages[i];
        const idKey = JSON.stringify([m.role, m.name, m.memo, cacheStamp(m)]);
        byId.set(idKey, byId.has(idKey) ? null : i);
      }
      return byId;
    };
    const prevById = byUniqueIdentity(prev, eligiblePrev, handledPrev);
    const currById = byUniqueIdentity(curr, eligibleCurr, handledCurr);
    for (const [idKey, prevIdx] of prevById) {
      const currIdx = currById.get(idKey);
      if (prevIdx == null || currIdx == null) continue;
      const prevContent = prev.prefixMessages[prevIdx].content;
      const currContent = curr.prefixMessages[currIdx].content;
      if (prevContent.slice(0, 260) === currContent.slice(0, 260)) continue;
      missDiag.headMismatch += 1;
      bumpMaxLcp(prevContent, currContent);
    }
  };
  const skippedStationary = missDiag ? new Set() : null;
  let next = currStart;
  for (let prevIdx = prevStart; prevIdx < prevEnd && next < end; prevIdx++) {
    const prevMsg = prev.prefixMessages[prevIdx];
    const fp = messageFingerprint(prevMsg);
    const stamp = cacheStamp(prevMsg);
    const matches = (m) =>
      m &&
      !hasDistinctLiveChatUuids(prevMsg, m, chatMessageIds) &&
      messageFingerprint(m) === fp &&
      cacheStamp(m) === stamp;
    if (matches(stationary(prevIdx))) {
      if (missDiag) skippedStationary.add(prevIdx);
      continue;
    }
    for (let currIdx = next; currIdx < end; currIdx++) {
      const currMsg = curr.prefixMessages[currIdx];
      if (!matches(currMsg)) continue;
      pairs.push({ prevIdx, currIdx, prevMsg, currMsg, shiftedTailOffset: curr.part.chatEnd - currIdx });
      next = currIdx + 1;
      break;
    }
  }

  // Exact matches take priority. Only pair edited cards with a unique prefix in both gaps.
  if (pairs.length === prevEnd - prevStart || pairs.length === end - currStart) {
    if (missDiag) recordMissDiag(null, null, skippedStationary, null);
    return pairs;
  }
  const unmatched = (zone, start, limit, used) => {
    const byPrefix = new Map();
    for (let i = start; i < limit; i++) {
      const m = zone.prefixMessages[i];
      if (
        used.has(i) ||
        typeof m?.content !== 'string' ||
        m.content.length < MIN_ROLLING_CARD_CHARS ||
        chatMessageIds.has(m.memo) ||
        (m.removable === true && !isRemovableMemoryCard(m)) ||
        hasMultimodal(m)
      ) continue;
      const key = JSON.stringify([m.role, m.name, m.memo, cacheStamp(m), m.content.slice(0, 260)]);
      byPrefix.set(key, byPrefix.has(key) ? null : i);
    }
    return byPrefix;
  };
  const before = unmatched(prev, prevStart, prevEnd, new Set(pairs.map((p) => p.prevIdx)));
  const after = unmatched(curr, currStart, end, new Set(pairs.map((p) => p.currIdx)));
  const skippedHalfPrefix = missDiag ? [] : null;
  for (const [key, prevIdx] of before) {
    const currIdx = after.get(key);
    if (prevIdx == null || currIdx == null) continue;
    const prevMsg = prev.prefixMessages[prevIdx];
    const currMsg = curr.prefixMessages[currIdx];
    if (prevMsg.content === currMsg.content) {
      if (missDiag && stationary(prevIdx)?.content === prevMsg.content) {
        skippedStationary.add(prevIdx);
      }
      continue;
    }
    if (stationary(prevIdx)?.content === prevMsg.content) {
      if (missDiag) skippedStationary.add(prevIdx);
      continue;
    }
    // A shared template header alone is insufficient unless ordered content continuity is strong.
    const half = Math.floor(Math.min(prevMsg.content.length, currMsg.content.length) / 2);
    let precomputedRawHunks = null;
    let viaContinuityFallback = false;
    if (!currMsg.content.startsWith(prevMsg.content.slice(0, half))) {
      const continuity = evaluateMovingCardContinuity(prevMsg.content, currMsg.content);
      if (!continuity) {
        if (missDiag) skippedHalfPrefix.push([prevIdx, currIdx]);
        continue;
      }
      precomputedRawHunks = continuity.rawTextHunks;
      viaContinuityFallback = true;
    }
    pairs.push({
      prevIdx,
      currIdx,
      prevMsg,
      currMsg,
      shiftedTailOffset: curr.part.chatEnd - currIdx,
      ...(precomputedRawHunks ? { precomputedRawHunks, viaContinuityFallback } : {}),
    });
  }
  if (missDiag) recordMissDiag(before, after, skippedStationary, skippedHalfPrefix);
  return pairs;
}

function detectPreChatCardsMovedToChat({
  alignments,
  prevCompareEntries,
  currCompareEntries,
  newTailEntries,
  prevZone,
  currZone,
  chatMessageIds,
}) {
  if (
    currZone.part.chatIndices.length <= prevZone.part.chatIndices.length ||
    prevZone.preChatMessages.length === 0 ||
    prevZone.part.chatIndices.length === 0 ||
    newTailEntries.length === 0
  ) {
    return null;
  }

  const prevChatIdxSet = new Set(prevZone.part.chatIndices);
  const currChatIdxSet = new Set(currZone.part.chatIndices);
  const isMovableCard = (msg, origIdx, part, chatIdxSet) =>
    Boolean(
      msg &&
        typeof msg.content === 'string' &&
        msg.content.trim().length > 0 &&
        !chatIdxSet.has(origIdx) &&
        !part.rescuedAnchors?.has(origIdx) &&
        !(typeof msg.memo === 'string' && chatMessageIds?.has(msg.memo)) &&
        !hasMultimodal(msg) &&
        !cacheStamp(msg) &&
        !isJevcacheSyntheticMessage(msg) &&
        !isContinueMessage(msg)
    );
  const cardKey = (msg) =>
    `${msg.role || ''}\0${msg.name || ''}\0${msg.memo || ''}\0${messageFingerprint(msg)}`;

  const removedPreCards = [];
  for (const pair of alignments) {
    if (pair.kind !== 'removed' && pair.kind !== 'modified') continue;
    const entry = prevCompareEntries[pair.prevIdx];
    if (!entry || entry.origIdx >= prevZone.preChatMessages.length) continue;
    if (isMovableCard(entry.msg, entry.origIdx, prevZone.part, prevChatIdxSet)) {
      removedPreCards.push(entry);
    }
  }
  if (removedPreCards.length === 0) return null;

  const tailNonChatCards = newTailEntries.filter((entry) =>
    isMovableCard(entry.msg, entry.origIdx, currZone.part, currChatIdxSet)
  );
  if (tailNonChatCards.length === 0) return null;

  const currOverlapKeys = new Set(currCompareEntries.map((e) => cardKey(e.msg)));
  const removedByKey = new Map();
  for (const entry of removedPreCards) {
    const k = cardKey(entry.msg);
    let list = removedByKey.get(k);
    if (!list) {
      list = [];
      removedByKey.set(k, list);
    }
    list.push(entry);
  }
  const tailByKey = new Map();
  for (const entry of tailNonChatCards) {
    const k = cardKey(entry.msg);
    let list = tailByKey.get(k);
    if (!list) {
      list = [];
      tailByKey.set(k, list);
    }
    list.push(entry);
  }

  let matchedCount = 0;
  let matchedTokens = 0;
  for (const [k, remList] of removedByKey.entries()) {
    if (currOverlapKeys.has(k)) continue;
    const tailList = tailByKey.get(k);
    if (!tailList || tailList.length !== remList.length) continue;
    let exact = true;
    for (let i = 0; i < remList.length; i++) {
      if (
        remList[i].msg.content !== tailList[i].msg.content ||
        remList[i].msg.role !== tailList[i].msg.role
      ) {
        exact = false;
        break;
      }
    }
    if (!exact) continue;
    matchedCount += remList.length;
    matchedTokens += remList.reduce((sum, e) => sum + estimateTokens(e.msg.content), 0);
  }

  if ((matchedCount >= 2 && matchedTokens >= 150) || (matchedCount >= 1 && matchedTokens >= 400)) {
    return { count: matchedCount, tokens: matchedTokens };
  }
  return null;
}

function pairMovedInteriorCards(alignments, prev, curr, prevPart, currPart, chatMessageIds) {
  const prevChats = new Set(prevPart.chatIndices);
  const currChats = new Set(currPart.chatIndices);
  const unmatched = new Map();
  let gap = 0;
  for (const pair of alignments) {
    if (pair.kind === 'removed') unmatched.set(prev[pair.prevIdx], { pair, gap });
    else if (pair.kind === 'added') unmatched.set(curr[pair.currIdx], { pair, gap });
    else if (prevChats.has(prev[pair.prevIdx].origIdx) && currChats.has(curr[pair.currIdx].origIdx)) {
      gap += 1;
    }
  }

  // Aligned copies can veto an ambiguous key, but only unmatched entries can move.
  const cards = (entries, part, chats) => new Set(entries.filter(({ origIdx: i, msg: m }) =>
    i > part.chatStart && i < part.chatEnd && !chats.has(i) && !part.rescuedAnchors.has(i) &&
    m && !chatMessageIds.has(m.memo) && !hasMultimodal(m) && !cacheStamp(m) &&
    !isJevcacheSyntheticMessage(m) && !isContinueMessage(m) &&
    (m.removable !== true || isRemovableMemoryCard(m))
  ));
  const before = cards(prev, prevPart, prevChats);
  const after = cards(curr, currPart, currChats);
  const unique = (entries, edited) => {
    const byKey = new Map();
    for (const entry of entries) {
      const m = entry.msg;
      if (edited && (typeof m.content !== 'string' || m.content.length < MIN_ROLLING_CARD_CHARS)) continue;
      const key = edited ? m.content.slice(0, 260) : messageFingerprint(m);
      byKey.set(key, byKey.has(key) ? null : entry);
    }
    return byKey;
  };

  const match = (edited) => {
    const targets = unique(after, edited);
    let count = 0;
    for (const [key, a] of unique(before, edited)) {
      const b = targets.get(key);
      const removed = unmatched.get(a);
      const added = unmatched.get(b);
      if (!removed || !added || removed.gap === added.gap) continue;
      const distance = Math.abs((b.origIdx - currPart.chatStart) - (a.origIdx - prevPart.chatStart));
      if (distance < 1 || distance > 8) continue;
      const p = a.msg;
      const c = b.msg;
      if (p.role !== c.role || p.name !== c.name || p.memo !== c.memo) continue;
      if (edited) {
        const half = Math.ceil(Math.min(p.content.length, c.content.length) / 2);
        if (p.content === c.content || !c.content.startsWith(p.content.slice(0, half))) continue;
      }
      added.pair.kind = edited ? 'modified' : 'same';
      added.pair.prevIdx = removed.pair.prevIdx;
      alignments.splice(alignments.indexOf(removed.pair), 1);
      before.delete(a);
      after.delete(b);
      count += 1;
    }
    return count;
  };
  const interiorMovedExact = match(false);
  const interiorMovedEdited = match(true);
  return { interiorMovedExact, interiorMovedEdited };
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
  {
    baseText = '',
    slotNeg = 0,
    suppressRemovedFragments = false,
    prevText = '',
    preserveCrossSectionMoves = false,
    prevSecIndex = null,
    currSecIndex = null,
  } = {}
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

  const sectionAware = Boolean(
    preserveCrossSectionMoves && typeof prevText === 'string' && prevText.length > 0
  );
  const resolvedPrevSecIndex = sectionAware ? prevSecIndex || buildSectionIndex(prevText) : null;
  const resolvedCurrSecIndex = sectionAware ? currSecIndex || buildSectionIndex(currText) : null;
  const resolveBlockSecKey = (doc, secIndex, hStart, hEnd, block) => {
    if (!sectionAware || !secIndex || !block) return '';
    const text = String(doc || '');
    const start = Math.max(0, Number.isInteger(hStart) ? hStart : 0);
    const end = Math.max(start, Number.isInteger(hEnd) ? hEnd : text.length);
    const localIdx = text.slice(start, end).indexOf(block);
    if (localIdx >= 0) {
      return lookupSectionKey(secIndex, start + localIdx, start + localIdx + block.length);
    }
    const fallbackIdx = text.indexOf(block);
    if (fallbackIdx >= 0 && text.indexOf(block, fallbackIdx + 1) < 0) {
      return lookupSectionKey(secIndex, fallbackIdx, fallbackIdx + block.length);
    }
    return lookupSectionKey(secIndex, start, end);
  };
  const scopedKey = (secKey, text) => (secKey ? `${secKey}\0${text}` : text);

  // Pass 1: Build multiset of deleted paragraphs & long lines from `beforeText`
  const delParaCounts = new Map();
  const delLineCounts = new Map();
  for (const h of list) {
    const before = String(h?.beforeText || '');
    if (!before) continue;
    for (const para of splitParagraphsPreserveTrim(before)) {
      if (estimateTokens(para) >= MIN_REORDER_BLOCK_TOKENS) {
        const key = scopedKey(
          resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, para),
          para
        );
        delParaCounts.set(key, (delParaCounts.get(key) || 0) + 1);
      }
    }
    for (const rawLine of before.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        const key = scopedKey(
          resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, line),
          line
        );
        delLineCounts.set(key, (delLineCounts.get(key) || 0) + 1);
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
  const consumedParaCounts = new Map();
  const consumedLineCounts = new Map();
  let reorderedSavedChars = 0;
  let reorderedSavedTokens = 0;
  let baselineRefSavedChars = 0;
  let baselineRefSavedTokens = 0;
  let removedFragmentChars = 0;

  const consumeParaFromDel = (secKey, para) => {
    const key = scopedKey(secKey, para);
    const c = delParaCounts.get(key) || 0;
    if (c <= 0) return false;
    delParaCounts.set(key, c - 1);
    consumedParaCounts.set(key, (consumedParaCounts.get(key) || 0) + 1);
    for (const rawLine of para.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        const lineKey = scopedKey(secKey, line);
        const lc = delLineCounts.get(lineKey) || 0;
        if (lc > 0) delLineCounts.set(lineKey, lc - 1);
      }
    }
    return true;
  };

  const stripConsumedBeforeText = (h) => {
    const beforeStr = String(h?.beforeText || '');
    if (!beforeStr) return { text: '', stripped: false };
    const paras = splitParagraphsPreserveTrim(beforeStr);
    const keptParas = [];
    let stripped = false;
    for (const para of paras) {
      const paraTok = estimateTokens(para);
      const paraKey = scopedKey(
        resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, para),
        para
      );
      if (paraTok >= MIN_REORDER_BLOCK_TOKENS && (consumedParaCounts.get(paraKey) || 0) > 0) {
        consumedParaCounts.set(paraKey, consumedParaCounts.get(paraKey) - 1);
        stripped = true;
        continue;
      }
      const lines = para.split('\n');
      const keptLines = [];
      let strippedLineInPara = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const lineTok = estimateTokens(line);
        const lineKey = scopedKey(
          resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, line),
          line
        );
        if (lineTok >= MIN_REORDER_BLOCK_TOKENS && (consumedLineCounts.get(lineKey) || 0) > 0) {
          consumedLineCounts.set(lineKey, consumedLineCounts.get(lineKey) - 1);
          strippedLineInPara = true;
          stripped = true;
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
    if (!stripped) return { text: beforeStr, stripped: false };
    return { text: keptParas.join('\n\n').trim(), stripped: true };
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

  // Pass 2a: Reserve whole-paragraph matches across all `afterText` hunks first so
  // line-level matching in Pass 2b cannot decrement `delLineCounts` and leave the
  // enclosing paragraph in `delParaCounts` for a second cancellation.
  const stagedInputs = list.map((h) => {
    if (h.changeKind === 'removed') {
      return { h, after: '', paras: null, matched: null, strippedAny: false };
    }
    const after = String(h.afterText || '');
    if (!after.trim()) {
      return { h, after: '', paras: null, matched: null, strippedAny: false };
    }
    const paras = splitParagraphsPreserveTrim(after);
    const matched = new Array(paras.length).fill(false);
    let strippedAny = false;
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      const para = paras[pIdx];
      const paraTok = estimateTokens(para);
      const secKey = resolveBlockSecKey(currText, resolvedCurrSecIndex, h.afterStart, h.afterEnd, para);
      if (paraTok >= MIN_REORDER_BLOCK_TOKENS && consumeParaFromDel(secKey, para)) {
        reorderedSavedChars += para.length;
        reorderedSavedTokens += paraTok;
        matched[pIdx] = true;
        strippedAny = true;
        continue;
      }
      if (paraTok >= MIN_BASELINE_REF_BLOCK_TOKENS && baseLongParas.has(para)) {
        recordBaselineRef(para);
        matched[pIdx] = true;
        strippedAny = true;
      }
    }
    return { h, after, paras, matched, strippedAny };
  });

  // Pass 2b: Match remaining unmatched paragraphs at individual-line granularity,
  // preserving original paragraph order when reconstructing `nextAfter`.
  const staged = [];
  for (const entry of stagedInputs) {
    const { h, after, paras, matched } = entry;
    let strippedAny = entry.strippedAny;
    if (!paras) {
      staged.push({ h, nextAfter: '', strippedAfter: false });
      continue;
    }

    const keptParas = [];
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      if (matched[pIdx]) continue;
      const para = paras[pIdx];
      const lines = para.split('\n');
      const keptLines = [];
      let strippedLineInPara = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const lineTok = estimateTokens(line);
        const lineKey = scopedKey(
          resolveBlockSecKey(currText, resolvedCurrSecIndex, h.afterStart, h.afterEnd, line),
          line
        );
        if (lineTok >= MIN_REORDER_BLOCK_TOKENS && (delLineCounts.get(lineKey) || 0) > 0) {
          delLineCounts.set(lineKey, delLineCounts.get(lineKey) - 1);
          consumedLineCounts.set(lineKey, (consumedLineCounts.get(lineKey) || 0) + 1);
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

    staged.push({
      h,
      nextAfter: strippedAny ? keptParas.join('\n\n').trim() : after,
      strippedAfter: strippedAny,
    });
  }

  // Pass 3: Bilaterally strip matched reorder blocks from `beforeText` while preserving
  // genuine deletions (never truncating `beforeText` to `nextAfter.length`).
  for (const { h, nextAfter, strippedAfter } of staged) {
    if (h.changeKind === 'removed') {
      const { text: nextBefore } = stripConsumedBeforeText(h);
      if (!nextBefore) continue;
      if (suppressRemovedFragments) {
        removedFragmentChars += nextBefore.length;
        continue;
      }
      filtered.push({ ...h, beforeText: nextBefore });
      continue;
    }

    const beforeRes =
      h.changeKind === 'added'
        ? { text: '', stripped: false }
        : stripConsumedBeforeText(h);
    const nextBefore = beforeRes.text;

    if (!nextAfter) {
      if (!nextBefore) continue;
      if (suppressRemovedFragments) {
        removedFragmentChars += nextBefore.length;
        continue;
      }
      filtered.push({
        ...h,
        changeKind: 'removed',
        beforeText: nextBefore,
        afterText: '',
        afterEnd: h.afterStart,
        bLineEnd: h.bLineStart,
      });
      continue;
    }

    if (!strippedAfter && !beforeRes.stripped) {
      filtered.push(h);
      continue;
    }

    filtered.push({
      ...h,
      changeKind: !nextBefore ? 'added' : h.changeKind,
      afterText: nextAfter,
      beforeText: nextBefore,
      compactCombined: strippedAfter,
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
function resolveGrowingMarkerShiftBoundary(
  prevRawMessages,
  currRawMessages,
  prevZone,
  currZone,
  prevHistoryStartIdx = null,
  chatMeta = null
) {
  const prevPrefixEnd = prevZone?.prefixMessages?.length || 0;
  const prevLastIdx = prevZone?.part?.chatEnd ?? -1;
  if (prevLastIdx < 0 || prevLastIdx !== prevPrefixEnd - 1) return null;

  const currChatStart = currZone?.part?.chatStart ?? -1;
  if (currChatStart <= 0 || currChatStart > (currZone?.prefixMessages?.length || 0)) return null;

  let histStart =
    Number.isInteger(prevHistoryStartIdx) &&
    prevHistoryStartIdx >= 0 &&
    prevHistoryStartIdx <= prevLastIdx
      ? prevHistoryStartIdx
      : (prevZone?.part?.chatStart ?? -1);
  if (histStart < 0 || histStart > prevLastIdx) return null;
  if (prevHistoryStartIdx == null) {
    const storeTurnFps =
      chatMeta?.storeTurnFingerprints instanceof Set && chatMeta.storeTurnFingerprints.size > 0
        ? chatMeta.storeTurnFingerprints
        : null;
    const storeContentHashes =
      !storeTurnFps && chatMeta?.chatIdToHash instanceof Map && chatMeta.chatIdToHash.size > 0
        ? new Set(chatMeta.chatIdToHash.values())
        : null;
    const isHistoricalDialogueMsg = (m) => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
      if (isJevcacheSyntheticMessage(m) || isRemovableMemoryCard(m)) return false;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) return false;
      const memo = typeof m.memo === 'string' ? m.memo.trim() : '';
      if (memo && (NON_CHAT_MEMOS.has(memo) || memo === 'lorebook')) return false;
      if (storeTurnFps) {
        return storeTurnFps.has(`${m.role}\0${String(m.content || '').trim()}`);
      }
      if (storeContentHashes) {
        const raw = typeof m.content === 'string' ? m.content : '';
        return storeContentHashes.has(hashText(raw)) || storeContentHashes.has(hashText(raw.trim()));
      }
      return true;
    };
    while (histStart > 0 && isHistoricalDialogueMsg(prevRawMessages[histStart - 1])) {
      histStart -= 1;
    }
  }

  if (currChatStart > prevLastIdx) {
    let exactZeroShift = true;
    for (let i = 0; i <= prevLastIdx; i++) {
      if (messageFingerprint(prevRawMessages[i]) !== messageFingerprint(currRawMessages[i])) {
        exactZeroShift = false;
        break;
      }
    }
    if (exactZeroShift) {
      return {
        matchedLastIdx: prevLastIdx,
        shift: 0,
        prevHistoryStart: histStart,
        currHistoryStart: histStart,
      };
    }
  }

  const prevSeqFps = [];
  for (let i = histStart; i <= prevLastIdx; i++) {
    prevSeqFps.push(messageFingerprint(prevRawMessages[i]));
  }
  const seqLen = prevSeqFps.length;
  if (seqLen <= 0 || seqLen > currChatStart) return null;

  const matches = [];
  for (let c = seqLen - 1; c < currChatStart; c++) {
    let ok = true;
    for (let k = 0; k < seqLen; k++) {
      if (messageFingerprint(currRawMessages[c - seqLen + 1 + k]) !== prevSeqFps[k]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(c);
  }
  if (matches.length !== 1) return null;

  const matchedLastIdx = matches[0];
  if (seqLen === 1 && prevLastIdx > 0) {
    const prevBeforeFp = messageFingerprint(prevRawMessages[prevLastIdx - 1]);
    const precedesMatch =
      matchedLastIdx > 0 && messageFingerprint(currRawMessages[matchedLastIdx - 1]) === prevBeforeFp;
    if (!precedesMatch) {
      for (let j = matchedLastIdx + 1; j < currChatStart; j++) {
        if (messageFingerprint(currRawMessages[j]) === prevBeforeFp) return null;
      }
    }
  }
  const shift = matchedLastIdx - prevLastIdx;
  return {
    matchedLastIdx,
    shift,
    prevHistoryStart: histStart,
    currHistoryStart: histStart + shift,
  };
}

/**
 * Extract all prefix diff hunks between previous raw messages and current raw messages,
 * with L0..L4 candidate boundaries and zero-cost structural source hints.
 */
function extractPrefixDiff(prevRawMessages, currRawMessages, options = {}) {
  const chatMessageIds = options.chatMessageIds || new Set();
  const lorebookHints = options.lorebookHints || [];
  const frontTrimmedIds = options.frontTrimmedIds || new Set();
  const postCountOverride =
    Number.isInteger(options.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : null;
  const isSlidingWindow = frontTrimmedIds.size > 0;

  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.prevPreChatSplitIdx) ? options.prevPreChatSplitIdx : null,
    null,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.currPreChatSplitIdx) ? options.currPreChatSplitIdx : null,
    options.chatMeta,
    postCountOverride
  );

  let currOverlapPrefix;
  let newTailMessages;
  let newTailEntries = [];
  let prevCompareEntries;
  let currCompareEntries;
  let shiftedTailPairs = [];
  let shiftedTailInPrefix = 0;
  let anchorLastChat = false;
  let anchoredPrevLastChat = false;
  let hasShiftedInsert = false;
  let canPairInterior = false;
  const missDiag = options.debugLogging === true
    ? {
        prevLarge: 0,
        currLarge: 0,
        currLargeTok: 0,
        removableBlocked: 0,
        ambiguousHead: 0,
        stationaryCopy: 0,
        halfPrefixFail: 0,
        headMismatch: 0,
        maxLcpPct: null,
        maxLineOverlapPct: null,
      }
    : null;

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
    const growingShiftPrevLastIdx =
      !isSlidingWindow &&
      Number.isInteger(options.growingShiftPrevLastIdx) &&
      options.growingShiftPrevLastIdx >= 0 &&
      options.growingShiftPrevLastIdx < currZone.prefixMessages.length
        ? options.growingShiftPrevLastIdx
        : -1;
    const hasUniquePrevLastChatId =
      Boolean(prevLastChatId) &&
      !prevLastChatId.startsWith('idx:') &&
      !prevLastChatId.startsWith('anon:');

    // Anonymous text can repeat. Anchor by ordinal only after verifying the entire chat prefix.
    const prevChats = prevZone.part.chatIndices;
    const currChats = currZone.part.chatIndices;
    const growth = currChats.length - prevChats.length;
    const hidden = !isSlidingWindow && hasUniquePrevLastChatId ? options.hiddenLiveChatIds : null;
    const prevLastHidden = Boolean(hidden?.has(prevLastChatId));
    const prevAnchorChatIdx =
      prevLastHidden && prevChats.length >= 2
        ? prevChats[prevChats.length - 2]
        : prevZone.part.chatEnd;
    const prevAnchorChat =
      prevAnchorChatIdx >= 0 ? prevZone.prefixMessages[prevAnchorChatIdx] : null;
    const prevAnchorChatId = prevLastHidden
      ? prevAnchorChat
        ? prevZone.part.rescuedAnchors?.get(prevAnchorChatIdx) ||
          getTurnMessageId(prevAnchorChat, prevAnchorChatIdx)
        : null
      : prevLastChatId;
    const hasUniquePrevAnchorId =
      Boolean(prevAnchorChatId) &&
      !prevAnchorChatId.startsWith('idx:') &&
      !prevAnchorChatId.startsWith('anon:');
    const anonAppend = !isSlidingWindow && prevLastChatId?.startsWith('anon:') &&
      prevZone.part.hasExplicitMarkers && currZone.part.hasExplicitMarkers &&
      currZone.part.chatEnd < currZone.prefixMessages.length &&
      (growth === 1 || growth === 2) && prevChats.every((idx, i) => {
        const a = prevRawMessages[idx];
        const b = currRawMessages[currChats[i]];
        if (hasDistinctLiveChatUuids(a, b, chatMessageIds)) return false;
        if (
          i === 0 &&
          options.anonOpeningMutated &&
          idx === currChats[0] &&
          a?.role === b?.role &&
          a?.memo === b?.memo
        ) {
          return true;
        }
        return messageFingerprint(a) === messageFingerprint(b);
      });

    if (hasUniquePrevAnchorId || anonAppend) {
      const foundIdx = anonAppend
        ? currChats[prevChats.length - 1]
        : currZone.prefixMessages.findIndex(
            (m, idx) =>
              (currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx)) ===
              prevAnchorChatId
          );
      if (foundIdx >= 0) {
        anchoredPrevLastChat = true;
        currOverlapEnd = foundIdx + 1;
        if (
          !isSlidingWindow &&
          currZone.part.chatEnd > foundIdx &&
          currZone.part.chatEnd < currZone.prefixMessages.length
        ) {
          shiftedTailPairs = matchMovingCards(
            prevZone,
            currZone,
            foundIdx,
            chatMessageIds,
            hidden?.size || 0,
            missDiag,
            {
              prevLastHidden,
              hasPreservedHidden: Boolean(options.hasPreservedHiddenUsers),
              chatIdToIndex: options.chatMeta?.chatIdToIndex || null,
            }
          );
          shiftedTailInPrefix = shiftedTailPairs.length;
          anchorLastChat =
            shiftedTailInPrefix > 0 && !prevLastHidden && prevZone.part.chatEnd === prevPrefixEnd - 1;
          canPairInterior = prevZone.part.hasExplicitMarkers && currZone.part.hasExplicitMarkers;
        }
      } else if (isSlidingWindow) {
        currOverlapEnd = currZone.preChatMessages.length;
      } else if (growingShiftPrevLastIdx >= 0) {
        currOverlapEnd = growingShiftPrevLastIdx + 1;
      }
    } else if (isSlidingWindow && prevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) => idx < prevPrefixEnd && getTurnMessageId(m, idx) === prevLastChatId
      );
      if (foundIdx >= 0) {
        anchoredPrevLastChat = true;
        currOverlapEnd = foundIdx + 1;
      } else {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    } else if (growingShiftPrevLastIdx >= 0) {
      currOverlapEnd = growingShiftPrevLastIdx + 1;
    }

    // Check whether new chat turns were inserted right before a shifted trailing card/memory block
    // (e.g. [cardA, cardB, cardC, [Memory]] shifting +2 every turn because `[Memory]` was marked
    // removable). When detected, route the inserted turns cleanly to `newTailMessages` and compare
    // the shifted trailing cards pairwise instead of emitting fake added/removed hunks + duplicates!
    const shiftedInsert =
      !isSlidingWindow && !hasUniquePrevAnchorId && !anonAppend &&
      growingShiftPrevLastIdx < 0 &&
      currZone.prefixMessages.length > prevPrefixEnd
        ? detectInsertedSliceBeforeShiftedTail(
            prevZone.prefixMessages,
            currZone.prefixMessages,
            chatMessageIds
          )
        : null;

    if (shiftedInsert) {
      hasShiftedInsert = true;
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
      newTailEntries = newTailMessages.map((msg, i) => ({ origIdx: currOverlapEnd + i, msg }));

      prevCompareEntries = [];
      for (let idx = 0; idx < prevZone.prefixMessages.length; idx++) {
        const m = prevZone.prefixMessages[idx];
        if (hidden?.has(m.memo)) continue;
        if (isSlidingWindow) {
          const id = getTurnMessageId(m, idx);
          if (frontTrimmedIds.has(id)) continue;
        }
        prevCompareEntries.push({ origIdx: idx, msg: m });
      }
      currCompareEntries = currOverlapPrefix.map((m, idx) => ({ origIdx: idx, msg: m }));
      if (shiftedTailInPrefix > 0) {
        const movedPrev = new Set(shiftedTailPairs.map((p) => p.prevIdx));
        const movedCurr = new Set(shiftedTailPairs.map((p) => p.currIdx));
        prevCompareEntries = prevCompareEntries.filter((e) => !movedPrev.has(e.origIdx));
        newTailEntries = newTailEntries.filter((e) => !movedCurr.has(e.origIdx));
        newTailMessages = newTailEntries.map((e) => e.msg);
      }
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

  const alignments = alignPrefixMessages(prevCompareMsgs, currCompareMsgs, anchorLastChat);
  const { interiorMovedExact, interiorMovedEdited } = canPairInterior
    ? pairMovedInteriorCards(
        alignments, prevCompareEntries, currCompareEntries, prevZone.part, currZone.part, chatMessageIds
      )
    : { interiorMovedExact: 0, interiorMovedEdited: 0 };
  const preChatMovedToChat =
    !isSlidingWindow && anchoredPrevLastChat && !hasShiftedInsert
      ? detectPreChatCardsMovedToChat({
          alignments,
          prevCompareEntries,
          currCompareEntries,
          newTailEntries,
          prevZone,
          currZone,
          chatMessageIds,
        })
      : null;
  const hunks = [];
  let changedChars = 0;
  let multimodalPenaltyCount = 0;

  for (const pair of alignments) {
    if (pair.kind === 'same') continue;

    if (pair.kind === 'added') {
      const entry = currCompareEntries[pair.currIdx];
      const msg = entry.msg;
      const origCurrIdx = entry.origIdx;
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
          stableKeySeed: `${msg.role || 'system'}:${origCurrIdx}:${enclosingTag || enclosingHeading || matchedLorebook || hashText(text.slice(0, 64))}`,
        },
      });
      continue;
    }

    if (pair.kind === 'removed') {
      const entry = prevCompareEntries[pair.prevIdx];
      const msg = entry.msg;
      const origPrevIdx = entry.origIdx;
      const text = String(msg?.content || '');
      if (!text.trim()) continue;
      changedChars += text.length;
      const matchedLorebook = matchLorebookHint(text, lorebookHints);
      const trimmed = text.trim();
      const removedTag = findEnclosingXmlBlocks(trimmed, 0, trimmed.length)[0]?.tag || null;
      const removedHeading =
        findEnclosingMarkdownSections(trimmed, 0, trimmed.length)[0]?.heading || null;
      hunks.push({
        id: `msg_${origPrevIdx}_removed_${hunks.length}`,
        changeKind: 'removed',
        messageIndex: origPrevIdx,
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
          ...(removedTag ? { removedTag } : {}),
          ...(removedHeading ? { removedHeading } : {}),
          matchedLorebook,
          positionLabel: `${capitalizeRole(msg.role)} #${origPrevIdx + 1}`,
          stableKeySeed: `${msg.role || 'system'}:${origPrevIdx}:${matchedLorebook || hashText(text.slice(0, 64))}`,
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

    // Account for multimodal attachment changes even when text also changed.
    const prevText = String(prevMsg?.content || '');
    const currText = String(currMsg?.content || '');
    if (multimodalFingerprint(prevMsg) !== multimodalFingerprint(currMsg)) {
      changedChars += Math.ceil(totalPrevChars * 0.4);
      multimodalPenaltyCount += 1;
      if (prevText === currText) continue;
    }

    const rawTextHunks = diffTextHunks(prevText, currText);
    let ordCurrSecIndex = null;
    let ordPrevSecIndex = null;
    let textHunks = rawTextHunks;
    if (currText.length >= MIN_ROLLING_CARD_CHARS && rawTextHunks.length > 12) {
      ordCurrSecIndex = buildSectionIndex(currText);
      if (rawTextHunks.some((h) => h.changeKind === 'removed')) {
        ordPrevSecIndex = buildSectionIndex(prevText);
      }
      textHunks = coalesceOrdinaryTextHunks(
        rawTextHunks,
        currText,
        prevText,
        ordCurrSecIndex,
        ordPrevSecIndex,
        12
      );
    }
    for (const th of textHunks) {
      const deltaLen = Number.isFinite(th._rawDeltaLen)
        ? th._rawDeltaLen
        : th.compactCombined
          ? Math.max(1, String(th.beforeText || '').length, String(th.afterText || '').length)
          : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const candidates =
        th.changeKind === 'removed'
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
                  compactCombined: true,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd);

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      let enclosingTag = sectionCand?.enclosingTag || null;
      let enclosingHeading = sectionCand?.enclosingHeading || null;
      let sectionIndex = Number.isInteger(sectionCand?.sectionIndex) ? sectionCand.sectionIndex : 0;
      let ancestorOrigins = [];
      if (th.compactCombined || (th.changeKind !== 'removed' && ordCurrSecIndex)) {
        const hintIndex = th.changeKind === 'removed' ? ordPrevSecIndex : ordCurrSecIndex;
        const hintStart =
          th._hintStart ?? (th.changeKind === 'removed' ? th.beforeStart : th.afterStart);
        const hintEnd =
          th._hintEnd ?? (th.changeKind === 'removed' ? th.beforeEnd : th.afterEnd);
        const secHints = lookupSectionHints(hintIndex, hintStart, hintEnd, { includeSelfXml: true });
        const secHintsHasSection = Boolean(secHints.enclosingTag || secHints.enclosingHeading);
        const hasSectionFromCand = Boolean(enclosingTag || enclosingHeading);
        const candSpan =
          sectionCand && Number.isInteger(sectionCand.start) && Number.isInteger(sectionCand.end)
            ? sectionCand.end - sectionCand.start
            : Infinity;
        const appliedSecHints =
          th.compactCombined ||
          (secHintsHasSection && (!hasSectionFromCand || secHints.span < candSpan));
        if (appliedSecHints) {
          enclosingTag = secHints.enclosingTag;
          enclosingHeading = secHints.enclosingHeading;
          sectionIndex = secHints.sectionIndex;
        }
        if (th.changeKind !== 'removed' && hintIndex) {
          const ownOrigin = enclosingTag ? `<${enclosingTag}>` : enclosingHeading || '';
          const ownSpan = appliedSecHints ? secHints.span : candSpan;
          ancestorOrigins = collectAncestorOrigins(hintIndex, hintStart, hintEnd, ownOrigin, ownSpan);
        }
      }
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );

      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `msg_${origCurrIdx}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        ...(th.compactCombined ? { compactCombined: true } : {}),
        ...(th.groupMemberSig ? { groupMemberSig: th.groupMemberSig } : {}),
        messageIndex: origCurrIdx,
        prevMessageIndex: origPrevIdx,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        role: currMsg.role || 'system',
        memo: currMsg.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        bLineStart: th.bLineStart,
        bLineEnd: th.bLineEnd,
        ...(Array.isArray(th.memberLines) && th.memberLines.length > 0
          ? { memberLines: th.memberLines }
          : {}),
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / totalPrevChars,
        candidates,
        hints: {
          enclosingTag,
          enclosingHeading,
          sectionIndex,
          ...(ancestorOrigins.length > 0 ? { ancestorOrigins } : {}),
          matchedLorebook,
          positionLabel: `${capitalizeRole(currMsg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${currMsg.role || 'system'}:${origCurrIdx}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
  }

  // Pairwise diff any shifted trailing cards/memory blocks right after the inserted chat turns
  const continuityFallbackMatched =
    options.debugLogging === true
      ? shiftedTailPairs.filter((sp) => sp.viaContinuityFallback).length
      : 0;
  for (const sp of shiftedTailPairs) {
    if (messageFingerprint(sp.prevMsg) === messageFingerprint(sp.currMsg)) continue;
    const prevText = String(sp.prevMsg?.content || '');
    const currText = String(sp.currMsg?.content || '');
    if (multimodalFingerprint(sp.prevMsg) !== multimodalFingerprint(sp.currMsg)) {
      changedChars += Math.ceil(totalPrevChars * 0.4);
      multimodalPenaltyCount += 1;
    }
    if (prevText === currText) continue;

    const isLargeRolling = currText.length >= MIN_ROLLING_CARD_CHARS;
    const rawTextHunks = sp.precomputedRawHunks ?? diffTextHunks(prevText, currText);
    let textHunks = rawTextHunks;
    let prevSecIndex = null;
    let currSecIndex = null;
    if (isLargeRolling) {
      const preserveCrossSectionMoves = Boolean(sp.viaContinuityFallback);
      if (preserveCrossSectionMoves && rawTextHunks.length > 0 && prevText.length > 0) {
        prevSecIndex = buildSectionIndex(prevText);
        currSecIndex = buildSectionIndex(currText);
      }
      const filtered = filterReorderedFrozenTailHunks(rawTextHunks, currText, {
        suppressRemovedFragments: false,
        prevText,
        preserveCrossSectionMoves,
        prevSecIndex,
        currSecIndex,
      });
      textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    }

    for (const th of textHunks) {
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.beforeText || '').length, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const candidates =
        th.changeKind === 'removed'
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
                  compactCombined: true,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
                forFrozenTailSlot: isLargeRolling,
              });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      let enclosingTag = sectionCand?.enclosingTag || null;
      let enclosingHeading = sectionCand?.enclosingHeading || null;
      let sectionIndex = Number.isInteger(sectionCand?.sectionIndex) ? sectionCand.sectionIndex : 0;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );
      let removedCue = null;
      if (th.changeKind === 'removed') {
        prevSecIndex ??= buildSectionIndex(prevText);
        const remHints = lookupSectionHints(prevSecIndex, th.beforeStart, th.beforeEnd);
        enclosingTag = remHints.enclosingTag;
        enclosingHeading = remHints.enclosingHeading;
        sectionIndex = remHints.sectionIndex;
        if (!matchedLorebook && !enclosingTag && !enclosingHeading) {
          const firstLine = String(th.beforeText || '')
            .split('\n')
            .map((l) => l.trim())
            .find(Boolean);
          if (firstLine) {
            removedCue = firstLine.replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, 60).trim();
          }
        }
      } else {
        currSecIndex ??= buildSectionIndex(currText);
        const currHints = lookupSectionHints(currSecIndex, th.afterStart, th.afterEnd);
        const currHintsHasSection = Boolean(currHints.enclosingTag || currHints.enclosingHeading);
        const hasSectionFromCand = Boolean(enclosingTag || enclosingHeading);
        const candSpan =
          sectionCand && Number.isInteger(sectionCand.start) && Number.isInteger(sectionCand.end)
            ? sectionCand.end - sectionCand.start
            : Infinity;
        const isSelfXmlTag = Boolean(
          sectionCand?.enclosingTag &&
            currHints.enclosingTag !== sectionCand.enclosingTag &&
            candSpan <= Math.max(0, th.afterEnd - th.afterStart)
        );
        if (currHintsHasSection && (!hasSectionFromCand || currHints.span < candSpan || isSelfXmlTag)) {
          enclosingTag = currHints.enclosingTag;
          enclosingHeading = currHints.enclosingHeading;
          sectionIndex = currHints.sectionIndex;
        }
      }
      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `shifted_tail_${sp.shiftedTailOffset}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: sp.currIdx,
        prevMessageIndex: sp.prevIdx,
        inPreChat: false,
        isFrozenTailSlot: isLargeRolling,
        shiftedPrefixTailOffset: sp.shiftedTailOffset,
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
        candidates,
        hints: {
          enclosingTag,
          enclosingHeading,
          sectionIndex,
          matchedLorebook,
          ...(removedCue ? { removedCue } : {}),
          positionLabel: `Trailing-Slot -${sp.shiftedTailOffset} (${capitalizeRole(sp.currMsg.role)})`,
          stableKeySeed: `shifted_tail:${sp.shiftedTailOffset}:${sp.currMsg.role || 'user'}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
  }

  const movingCardMiss =
    missDiag && (missDiag.prevLarge > 0 || missDiag.currLarge > 0)
      ? {
          prevLarge: missDiag.prevLarge,
          currLarge: missDiag.currLarge,
          currLargeTok: missDiag.currLargeTok,
          ...(missDiag.removableBlocked > 0 ? { removableBlocked: missDiag.removableBlocked } : {}),
          ...(missDiag.ambiguousHead > 0 ? { ambiguousHead: missDiag.ambiguousHead } : {}),
          ...(missDiag.stationaryCopy > 0 ? { stationaryCopy: missDiag.stationaryCopy } : {}),
          ...(missDiag.halfPrefixFail > 0 ? { halfPrefixFail: missDiag.halfPrefixFail } : {}),
          ...(missDiag.headMismatch > 0 ? { headMismatch: missDiag.headMismatch } : {}),
          ...(missDiag.maxLcpPct !== null ? { maxLcpPct: missDiag.maxLcpPct } : {}),
          ...(missDiag.maxLineOverlapPct !== null ? { maxLineOverlapPct: missDiag.maxLineOverlapPct } : {}),
        }
      : null;

  return {
    hunks,
    changedChars,
    multimodalPenaltyCount,
    totalPrevChars,
    changeRatio: changedChars / totalPrevChars,
    slidingWindow: isSlidingWindow,
    shiftedTailInPrefix,
    continuityFallbackMatched,
    hasShiftedInsert,
    interiorMovedExact,
    interiorMovedEdited,
    preChatMovedToChat,
    movingCardMiss,
    prevPrefixLength: prevZone.prefixMessages.length,
    currOverlapPrefix,
    currChatMessages: currZone.chatMessages,
    newTailMessages,
    postMessages: currZone.postMessages,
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
  { tailPlan = null, prevPostMessages = null, currPostMessages = null, ctx = null } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  if (slots.length === 0) return false;

  const prevCtx = ctx ? { chatMessageIds: ctx.chatMessageIds, chatMeta: ctx.chatMeta } : undefined;
  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages, prevCtx).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages, ctx || undefined).matchesByNegOffset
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
    ctx = null,
  } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  const denom = Math.max(1, Number(totalPrevChars) || 1);
  const hunks = [];
  const baselineRefs = [];
  const slotStats = [];
  const matchedSlotContents = new Map();
  let changedChars = 0;

  if (slots.length === 0) {
    return { hunks, changedChars, baselineRefs, slotStats, matchedSlotContents };
  }

  const prevCtx = ctx ? { chatMessageIds: ctx.chatMessageIds, chatMeta: ctx.chatMeta } : undefined;
  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages, prevCtx).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages, ctx || undefined).matchesByNegOffset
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
    // removal notice without breaking `#1 system` or mis-comparing adjacent cards.
    if (prevPresent && !currPresent && pm) {
      const removedText = String(pm.content || '');
      if (!removedText.trim()) continue;
      changedChars += Math.min(removedText.length, 400);
      const matchedLorebook = matchLorebookHint(removedText, lorebookHints);
      hunks.push({
        id: `tail_neg${neg}_removed_${hunks.length}`,
        changeKind: 'removed',
        messageIndex: -neg,
        prevMessageIndex: -neg,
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
    if (messageFingerprint(pm) === messageFingerprint(cm)) {
      if (prevPresent) continue;
      const text = String(cm.content || '');
      baselineRefs.push({
        slotNeg: neg,
        hash: hashText(text),
        chars: text.length,
        snippet: text.replace(/\s+/g, ' ').slice(0, 76),
        tokens: estimateTokens(text),
      });
      continue;
    }

    const prevText = String(pm.content || '');
    const currText = String(cm.content || '');
    matchedSlotContents.set(neg, currText);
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
      suppressRemovedFragments: isRollingMemory && slot.updateMode !== 'replace_state',
    });
    if (filtered.baselineRefs.length > 0) {
      baselineRefs.push(...filtered.baselineRefs);
    }

    const textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    let slotNetTokens = 0;

    for (const th of textHunks) {
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.beforeText || '').length, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      slotNetTokens += estimateTokens(String(th.afterText || ''));
      const candidates =
        th.changeKind === 'removed'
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
                  compactCombined: true,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
                forFrozenTailSlot: true,
              });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      const enclosingTag = sectionCand?.enclosingTag || null;
      const enclosingHeading = sectionCand?.enclosingHeading || null;
      const sectionIndex = Number.isInteger(sectionCand?.sectionIndex) ? sectionCand.sectionIndex : 0;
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
        inPreChat: false,
        isFrozenTailSlot: true,
        tailNegOffset: neg,
        tailSlotAction: slot.action || 'freeze_base_and_diff',
        updateMode: slot.updateMode ?? null,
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
        hints: {
          enclosingTag,
          enclosingHeading,
          sectionIndex,
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(cm.role)})`,
          stableKeySeed: `tail:${neg}:${cm.role || 'system'}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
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

  return { hunks, changedChars, baselineRefs, slotStats, matchedSlotContents };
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
      out.push({
        changeKind: slice.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
        beforeText: slice.map((s) => s.beforeText).filter(Boolean).join('\n'),
        afterText: slice.map((s) => String(s.afterText || '').trim()).filter(Boolean).join('\n'),
        afterStart: first.afterStart,
        afterEnd: last.afterEnd,
        bLineStart: first.bLineStart,
        bLineEnd: last.bLineEnd,
        compactCombined: true,
      });
    }
  }

  if (removedOnly.length === 1) {
    out.push(removedOnly[0]);
  } else if (removedOnly.length > 1) {
    const firstRem = removedOnly[0];
    const lastRem = removedOnly[removedOnly.length - 1];
    out.push({
      changeKind: 'removed',
      beforeText: removedOnly.map((s) => s.beforeText).filter(Boolean).join('\n'),
      afterText: '',
      ...(Number.isInteger(firstRem.beforeStart) && Number.isInteger(lastRem.beforeEnd)
        ? { beforeStart: firstRem.beforeStart, beforeEnd: lastRem.beforeEnd }
        : {}),
      afterStart: firstRem.afterStart,
      afterEnd: firstRem.afterStart,
      bLineStart: firstRem.bLineStart,
      bLineEnd: lastRem.bLineEnd,
    });
  }

  return out;
}

/**
 * Coalesce scattered hunks inside a large ordinary modified message (e.g. giant `msg_0`
 * emitting 60+ hunks and saturating JEV's batching cap) without crossing section boundaries
 * or losing any changed line.
 */
function extractOrdFieldLabel(line) {
  const label = /^([^:\r\n：=]+)(?:[:：]|\s*=\s*)/u.exec(String(line || '').trim())?.[1]?.trim();
  return label && label.length <= 48 ? label : null;
}

function coalesceOrdinaryTextHunks(
  rawTextHunks,
  currText,
  prevText,
  currSecIndex,
  prevSecIndex,
  maxHunks = 12
) {
  const list = Array.isArray(rawTextHunks) ? rawTextHunks : [];
  if (list.length <= maxHunks) return list;

  const currLines = String(currText || '').split('\n');
  const lineStarts = new Array(currLines.length);
  let pos = 0;
  for (let i = 0; i < currLines.length; i++) {
    lineStarts[i] = pos;
    pos += currLines[i].length + 1;
  }
  const offsetToLineIdx = (charOffset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= charOffset) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  };
  const computeMemberMeta = (h) => {
    const afterStr = String(h?.afterText || '');
    if (!afterStr) return { ids: [], lines: [] };
    const { xml, md, bracket } = lookupEnclosing(currSecIndex, h.afterStart, h.afterEnd);
    const encCands = [];
    if (xml[0]) encCands.push(xml[0]);
    if (md[0]) encCands.push(md[0]);
    if (bracket[0]) encCands.push(bracket[0]);
    encCands.sort((a, b) => (a.end - a.start) - (b.end - b.start));
    const secStart = encCands[0] ? encCands[0].start : 0;
    const secLineStart = offsetToLineIdx(secStart);
    const baseLine = Number.isInteger(h.bLineStart) ? h.bLineStart : offsetToLineIdx(h.afterStart);
    const splitLines = afterStr.split('\n');
    const ids = [];
    const memberLines = [];
    for (let offset = 0; offset < splitLines.length; offset++) {
      const line = splitLines[offset];
      if (!line.trim()) continue;
      const li = baseLine + offset;
      memberLines.push(li);
      const label = extractOrdFieldLabel(line);
      if (label) {
        let occ = 0;
        for (let k = secLineStart; k < li && k < currLines.length; k++) {
          if (extractOrdFieldLabel(currLines[k]) === label) occ += 1;
        }
        ids.push(`f:${label}:${occ}`);
      } else {
        ids.push(`l:${li}`);
      }
    }
    return { ids, lines: memberLines };
  };

  const tagged = list.map((h) => {
    const isRemoved = h.changeKind === 'removed';
    const secKey = isRemoved
      ? lookupSectionKey(prevSecIndex, h.beforeStart, h.beforeEnd, { includeSelfXml: true })
      : lookupSectionKey(currSecIndex, h.afterStart, h.afterEnd, { includeSelfXml: true });
    const rawDeltaLen = Math.max(String(h.beforeText || '').length, String(h.afterText || '').length);
    const meta = isRemoved ? { ids: [], lines: [] } : computeMemberMeta(h);
    return {
      ...h,
      _secKey: secKey,
      _rawDeltaLen: rawDeltaLen,
      _memberIds: meta.ids,
      _memberLines: meta.lines,
      _mergedCount: 1,
    };
  });

  // Pass 1: merge nearby non-removed hunks inside the exact same section along raw boundaries.
  const merged = [];
  for (const h of tagged) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      !prev.compactCombined &&
      !h.compactCombined &&
      prev.changeKind !== 'removed' &&
      h.changeKind !== 'removed' &&
      prev._secKey === h._secKey &&
      Number.isInteger(h.bLineStart) &&
      Number.isInteger(prev.bLineEnd) &&
      h.bLineStart - prev.bLineEnd <= 4 &&
      h.afterEnd - prev.afterStart <= 1800
    ) {
      prev.changeKind = prev.changeKind === 'added' && h.changeKind === 'added' ? 'added' : 'modified';
      prev.beforeText = [prev.beforeText, h.beforeText].filter(Boolean).join('\n');
      if (Number.isInteger(prev.beforeStart) && Number.isInteger(h.beforeStart)) {
        prev.beforeStart = Math.min(prev.beforeStart, h.beforeStart);
      }
      if (Number.isInteger(prev.beforeEnd) && Number.isInteger(h.beforeEnd)) {
        prev.beforeEnd = Math.max(prev.beforeEnd, h.beforeEnd);
      }
      prev.afterStart = Math.min(prev.afterStart, h.afterStart);
      prev.afterEnd = Math.max(prev.afterEnd, h.afterEnd);
      prev.afterText = currText.slice(prev.afterStart, prev.afterEnd);
      prev.bLineEnd = Math.max(prev.bLineEnd, h.bLineEnd);
      prev._rawDeltaLen += h._rawDeltaLen;
      prev._memberIds.push(...h._memberIds);
      prev._memberLines.push(...h._memberLines);
      prev._mergedCount += h._mergedCount;
    } else {
      merged.push({ ...h, _memberIds: [...h._memberIds], _memberLines: [...h._memberLines] });
    }
  }

  const finalizeHunk = ({ _secKey, _memberIds, _memberLines, _mergedCount, ...rest }) => {
    const isContiguousMerged = rest.changeKind !== 'removed' && _mergedCount > 1;
    const outMemberLines =
      rest.changeKind === 'removed'
        ? []
        : isContiguousMerged && Number.isInteger(rest.bLineStart)
          ? String(rest.afterText || '')
              .split('\n')
              .map((line, offset) => ({ line, li: rest.bLineStart + offset }))
              .filter((x) => x.line.trim().length > 0)
              .map((x) => x.li)
          : _memberLines;
    return {
      ...rest,
      ...(isContiguousMerged && _memberIds.length > 0
        ? { groupMemberSig: hashText(`${_secKey || ''}\0${_memberIds.join('\0')}`) }
        : {}),
      ...(outMemberLines.length > 0 ? { memberLines: outMemberLines } : {}),
    };
  };
  if (merged.length <= maxHunks) return merged.map(finalizeHunk);

  // Pass 2: partition into contiguous same-(isRemoved, sectionKey) runs and bucket losslessly.
  const runs = [];
  for (const h of merged) {
    const isRemoved = h.changeKind === 'removed';
    const lastRun = runs[runs.length - 1];
    if (lastRun && lastRun.isRemoved === isRemoved && lastRun.secKey === h._secKey) {
      lastRun.items.push(h);
    } else {
      runs.push({ isRemoved, secKey: h._secKey, items: [h] });
    }
  }

  const quotas = runs.map(() => 1);
  if (runs.length < maxHunks) {
    let remaining = maxHunks - runs.length;
    while (remaining > 0) {
      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < runs.length; i++) {
        if (quotas[i] >= runs[i].items.length) continue;
        const score = runs[i].items.length / quotas[i];
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      quotas[bestIdx] += 1;
      remaining -= 1;
    }
  }

  const out = [];
  for (let r = 0; r < runs.length; r++) {
    const { isRemoved, secKey, items } = runs[r];
    const quota = quotas[r];
    let idx = 0;
    for (let q = 0; q < quota && idx < items.length; q++) {
      const size = Math.ceil((items.length - idx) / (quota - q));
      const slice = items.slice(idx, idx + size);
      idx += size;
      if (slice.length === 1) {
        out.push(finalizeHunk(slice[0]));
        continue;
      }
      const first = slice[0];
      const last = slice[slice.length - 1];
      const rawDeltaLen = slice.reduce((sum, s) => sum + (s._rawDeltaLen || 0), 0);
      if (isRemoved) {
        out.push({
          changeKind: 'removed',
          beforeText: slice.map((s) => String(s.beforeText || '').trim()).filter(Boolean).join('\n'),
          afterText: '',
          ...(Number.isInteger(first.beforeStart) && Number.isInteger(last.beforeEnd)
            ? { beforeStart: first.beforeStart, beforeEnd: last.beforeEnd }
            : {}),
          afterStart: first.afterStart,
          afterEnd: first.afterStart,
          bLineStart: first.bLineStart,
          bLineEnd: last.bLineEnd,
          _rawDeltaLen: rawDeltaLen,
          compactCombined: true,
          _hintStart: first.beforeStart,
          _hintEnd: first.beforeEnd,
        });
      } else {
        const memberIds = slice.flatMap((s) => s._memberIds || []);
        const memberLines = slice.flatMap((s) => {
          const splitLines = String(s.afterText || '').split('\n');
          if (s._mergedCount > 1 && Number.isInteger(s.bLineStart)) {
            return splitLines
              .map((line, offset) => ({ line, li: s.bLineStart + offset }))
              .filter((x) => x.line.trim().length > 0)
              .map((x) => x.li);
          }
          return s._memberLines || [];
        });
        out.push({
          changeKind: slice.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
          beforeText: slice.map((s) => s.beforeText).filter(Boolean).join('\n'),
          afterText: slice.map((s) => String(s.afterText || '').trim()).filter(Boolean).join('\n'),
          afterStart: first.afterStart,
          afterEnd: last.afterEnd,
          bLineStart: first.bLineStart,
          bLineEnd: last.bLineEnd,
          _rawDeltaLen: rawDeltaLen,
          compactCombined: true,
          ...(memberIds.length > 0
            ? { groupMemberSig: hashText(`${secKey || ''}\0${memberIds.join('\0')}`) }
            : {}),
          ...(memberLines.length > 0 ? { memberLines } : {}),
          _hintStart: first.afterStart,
          _hintEnd: first.afterEnd,
        });
      }
    }
  }

  return out;
}
function capitalizeRole(role) {
  const s = String(role || 'system');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

  // ===== src/profiler.js =====
const MAX_TURN_HISTORY = 3;
const BLUEPRINT_VERSION = 1;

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
 */
function computeSlotKey(hunk) {
  if (!hunk || typeof hunk !== 'object') return 'unknown';
  const role = hunk.role || 'system';
  const idx =
    Number.isInteger(hunk.shiftedPrefixTailOffset) && hunk.shiftedPrefixTailOffset > 0
      ? `shifted-${hunk.shiftedPrefixTailOffset}`
      : Number.isInteger(hunk.messageIndex)
        ? hunk.messageIndex
        : -1;
  const anchor =
    hunk.hints?.matchedLorebook ||
    (hunk.hints?.enclosingTag ? `<${hunk.hints.enclosingTag}>` : '') ||
    (hunk.hints?.enclosingHeading ? `##${hunk.hints.enclosingHeading}` : '') ||
    (hunk.changeKind === 'added' || hunk.changeKind === 'removed' ? hunk.changeKind : 'body');
  const suffix = hunk.changeKind === 'removed' && anchor !== 'removed' ? ':removed' : '';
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
  postCountOverride = null,
  turnSeq = 1,
  nowMs = Date.now(),
}) {
  const zone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    preChatSplitIdx,
    null,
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
  postCountOverride = null,
  nowMs = Date.now(),
}) {
  const currEntry = createTurnHistoryEntry({
    currRawMessages,
    chatMessageIds,
    diffSummary,
    slidingWindow,
    preChatSplitIdx,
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
    const observations = new Set(transitions.map((t) => t.turnSeq)).size;
    const bodyHistory =
      h.inPreChat &&
      slotKey === `${h.role || 'system'}:${h.messageIndex}:body` &&
      perSegStatus[h.messageIndex]?.mutations === 2;
    const slotHits = bodyHistory ? 3 : observations;
    hunkTrajectories[h.id] = {
      slotKey,
      observedInRecentTurns: slotHits,
      windowTurns: turnCount,
      isHabitualVolatile: slotHits >= 2,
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
 */
function matchHunksAgainstBlueprint(hunks, blueprint, settings) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (!settings?.blueprintReuseEnabled || !blueprint || typeof blueprint.slots !== 'object') {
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

    const hunkIsRemoved = hunk.changeKind === 'removed';
    if (
      !rule ||
      rule.action === 'rebase_reset' ||
      (rule.isRemoved !== undefined && Boolean(rule.isRemoved) !== hunkIsRemoved) ||
      (rule.isRemoved === undefined && rule.action === 'ignore_keep_frozen' && !hunkIsRemoved)
    ) {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
    }

    // Require 3-turn confirmation (learnedFromTurns >= 3) before skipping Jev,
    // so Jev genuinely sees and validates the 3-turn volatility pattern first!
    const confirmed = Number(rule.learnedFromTurns || 0) >= 3 && Number(rule.confidence || 0) >= minActionConf;
    if (!confirmed) {
      hunksNeedingJev.push({ hunk, origIndex: i });
      continue;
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
  hunkTrajectories = {},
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

    // Count each turn once, even when several hunks share the slot.
    const previous =
      prevBlueprint?.version === BLUEPRINT_VERSION
        ? prevBlueprint.slots?.[slotKey]?.learnedFromTurns
        : undefined;
    const priorTurns = Number(
      previous ?? (windowTurns === 2 && hunk.changeKind === 'modified' ? 1 : 0)
    );
    const observations = Number(hunkTrajectories?.[hunk.id]?.observedInRecentTurns || 0);

    // Record / upgrade slot rule with Jev's latest decision
    next.slots[slotKey] = {
      slotKey,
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
      isRemoved: hunk.changeKind === 'removed',
      learnedFromTurns:
        priorTurns >= 3 ? priorTurns : Math.min(3, Math.max(observations, priorTurns + 1)),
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
function validateLedgerIntegrity(ledger, activeChatIds) {
  if (!ledger || ledger.version !== LEDGER_VERSION || !Array.isArray(ledger.turns)) {
    return { valid: false, reason: 'ledger_schema_invalid' };
  }
  if (ledger.turns.length === 0) {
    return { valid: true, reason: null };
  }

  // Filter turns whose anchored user message is still inside the active prompt window.
  const survivingTurns = activeChatIds
    ? ledger.turns.filter((t) => t && t.id && activeChatIds.has(t.id))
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

function resolveRemovedLabelHunk(hunk, emittedPrefix, prevRawMessages) {
  const prevIdx = hunk.prevMessageIndex ?? hunk.messageIndex;
  const origPrevMsg = Array.isArray(prevRawMessages) ? prevRawMessages[prevIdx] : null;
  const list = Array.isArray(emittedPrefix) ? emittedPrefix : [];
  const exact = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || isJevcacheSyntheticMessage(m)) continue;
    if (
      typeof m.content === 'string' &&
      typeof origPrevMsg?.content === 'string' &&
      m.content === origPrevMsg.content
    ) {
      exact.push(i);
    }
  }
  let matchedIdx = -1;
  if (exact.length === 1) {
    matchedIdx = exact[0];
  } else if (exact.length > 1 && origPrevMsg?.memo) {
    const byMemo = exact.filter((i) => list[i]?.memo === origPrevMsg.memo);
    if (byMemo.length === 1) matchedIdx = byMemo[0];
  } else if (
    exact.length === 0 &&
    typeof hunk.beforeText === 'string' &&
    hunk.beforeText.trim().length >= 8
  ) {
    const needle = hunk.beforeText.trim();
    const partial = [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || isJevcacheSyntheticMessage(m)) continue;
      if (typeof m.content === 'string' && m.content.includes(needle)) {
        partial.push(i);
      }
    }
    if (partial.length === 1) matchedIdx = partial[0];
  }
  const emittedPos =
    matchedIdx >= 0 ? `${capitalizeRole(list[matchedIdx].role)} #${matchedIdx + 1}` : null;
  const enclosingTag = hunk.hints?.enclosingTag || hunk.hints?.removedTag || null;
  const enclosingHeading = hunk.hints?.enclosingHeading || hunk.hints?.removedHeading || null;
  let removedCue = null;
  if (
    !hunk.hints?.matchedLorebook &&
    !enclosingTag &&
    !enclosingHeading &&
    hunk.updateMode !== 'replace_state'
  ) {
    const firstLine = String(hunk.beforeText || '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine) {
      removedCue = firstLine.replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, 60).trim();
    }
  }
  return {
    ...hunk,
    hints: {
      ...(hunk.hints || {}),
      enclosingTag,
      enclosingHeading,
      positionLabel: emittedPos,
      ...(removedCue ? { removedCue } : {}),
    },
  };
}

/**
 * Build a human/LLM-friendly source label combining Jev's category + deterministic structural hints.
 */
function shouldUseSelectedSectionScope(hunk, selectedCandidate) {
  if (
    !selectedCandidate ||
    (selectedCandidate.level !== 'L2_section' && selectedCandidate.level !== 'L3_parent') ||
    !(selectedCandidate.enclosingTag || selectedCandidate.enclosingHeading)
  ) {
    return false;
  }
  const candStart = selectedCandidate.start;
  const candEnd = selectedCandidate.end;
  const hunkStart = hunk?.afterStart;
  const hunkEnd = hunk?.afterEnd;
  if (
    Number.isInteger(candStart) &&
    Number.isInteger(candEnd) &&
    Number.isInteger(hunkStart) &&
    Number.isInteger(hunkEnd) &&
    selectedCandidate.enclosingTag &&
    candStart >= hunkStart &&
    candEnd <= hunkEnd
  ) {
    return false;
  }
  return true;
}

function buildSourceLabel(hunk, decision, selectedCandidate = null) {
  const catLabel = SOURCE_CATEGORY_LABELS[decision.sourceCategory] || SOURCE_CATEGORY_LABELS.other_dynamic;
  const mdParts = [];
  const plainParts = [];
  const useCandScope = shouldUseSelectedSectionScope(hunk, selectedCandidate);
  const enclosingTag = useCandScope ? selectedCandidate.enclosingTag : hunk.hints?.enclosingTag;
  const enclosingHeading = useCandScope
    ? selectedCandidate.enclosingHeading
    : hunk.hints?.enclosingHeading;
  if (hunk.hints?.matchedLorebook) {
    mdParts.push(`\`${hunk.hints.matchedLorebook}\``);
    plainParts.push(hunk.hints.matchedLorebook);
  }
  if (enclosingTag) {
    mdParts.push(`\`<${enclosingTag}>\``);
    plainParts.push(`<${enclosingTag}>`);
  } else if (enclosingHeading) {
    mdParts.push(`\`${enclosingHeading}\``);
    plainParts.push(enclosingHeading);
  } else if (!hunk.hints?.matchedLorebook && hunk.hints?.removedCue) {
    mdParts.push(`"${hunk.hints.removedCue}"`);
    plainParts.push(`"${hunk.hints.removedCue}"`);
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
    removedLabel: `${catLabel} · ${mdOrigin}`,
    plainOrigin,
  };
}

function extractSectionOriginFromHunk(hunk, selectedCandidate = null) {
  if (shouldUseSelectedSectionScope(hunk, selectedCandidate)) {
    if (selectedCandidate.enclosingTag) return `<${selectedCandidate.enclosingTag}>`;
    if (selectedCandidate.enclosingHeading) return String(selectedCandidate.enclosingHeading);
  }
  if (hunk?.hints?.enclosingTag) return `<${hunk.hints.enclosingTag}>`;
  if (hunk?.hints?.enclosingHeading) return String(hunk.hints.enclosingHeading);
  if (selectedCandidate?.enclosingTag) return `<${selectedCandidate.enclosingTag}>`;
  if (selectedCandidate?.enclosingHeading) return String(selectedCandidate.enclosingHeading);
  return '';
}

function extractAncestorOrigins(hunk, sectionOrigin, selectedCandidate = null) {
  const out = [];
  const seen = new Set(sectionOrigin ? [sectionOrigin] : []);
  const add = (origin) => {
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  };
  for (const a of hunk?.hints?.ancestorOrigins || []) add(a);
  const selSpan =
    selectedCandidate &&
    Number.isInteger(selectedCandidate.start) &&
    Number.isInteger(selectedCandidate.end)
      ? selectedCandidate.end - selectedCandidate.start
      : -1;
  for (const c of hunk?.candidates || []) {
    if (c.level !== 'L2_section' && c.level !== 'L3_parent') continue;
    const cSpan =
      Number.isInteger(c.start) && Number.isInteger(c.end) ? c.end - c.start : -1;
    if (selSpan >= 0 && cSpan >= 0 && cSpan <= selSpan) continue;
    if (c.enclosingTag) add(`<${c.enclosingTag}>`);
    else if (c.enclosingHeading) add(String(c.enclosingHeading));
  }
  return out;
}

function deriveSectionOriginFromLedgerItem(item) {
  if (typeof item?.sectionOrigin === 'string') return item.sectionOrigin;
  const plain = String(item?.plainOrigin || '').trim();
  if (!plain || plain === 'prompt') return '';
  const parts = plain
    .split(' / ')
    .map((p) => p.trim())
    .filter(
      (p) =>
        p &&
        !/^(System|User|Assistant)\s+#\d+$/i.test(p) &&
        !/^(Trailing|Post)-Slot\s+-\d+/i.test(p)
    );
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function extractFieldLabel(text) {
  const label = /^([^:\r\n：]+)[:：]/u.exec(text)?.[1].trim();
  return label && label.length <= 48 ? label : null;
}

function extractConflictLabel(line) {
  const label = /^([^:\r\n：=]+)(?:[:：]|\s*=\s*)/u.exec(String(line || '').trim())?.[1]?.trim();
  return label && label.length <= 48 ? label : null;
}

function extractConflictLabelsInText(text) {
  const labels = new Set();
  for (const line of String(text || '').split('\n')) {
    const lbl = extractConflictLabel(line);
    if (lbl) labels.add(lbl);
  }
  return labels;
}

function extractMsgKeyFromBlockKey(key) {
  const parts = String(key || '').split(':');
  return parts.length >= 3 ? `${parts[1]}:${parts[2]}` : '';
}

function computeUnlabeledLines(hunk) {
  if (!hunk || hunk.changeKind === 'removed') return [];
  const afterLines = String(hunk.afterText || '')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  if (afterLines.length === 0) return [];
  const memberLines = Array.isArray(hunk.memberLines) ? hunk.memberLines : null;
  const lineIndices =
    memberLines && memberLines.length === afterLines.length
      ? memberLines
      : Number.isInteger(hunk.bLineStart)
        ? String(hunk.afterText || '')
            .split('\n')
            .map((line, offset) => ({ line, li: hunk.bLineStart + offset }))
            .filter((x) => x.line.trim().length > 0)
            .map((x) => x.li)
        : null;
  if (!lineIndices) return [];
  const out = new Set();
  for (let i = 0; i < afterLines.length; i++) {
    if (extractConflictLabel(afterLines[i]) === null && Number.isInteger(lineIndices[i])) {
      out.add(lineIndices[i]);
    }
  }
  return [...out].sort((a, b) => a - b);
}

const REMOVAL_KEY_RE = /:rem:[0-9a-f]{16}$/;
const MUTABLE_SUBKEY_RE = /:(?:field:[0-9a-f]{16}:\d+|at:\d+|group:[0-9a-f]{16})$/;
const ROLLING_CONTENT_KEY_RE =
  /^[^:]+:[^:]+:(?:shifted-\d+|-\d+):.+:[0-9a-f]{16}(?::full:[0-9a-f]{16})?$/;

function isRollingContentKey(key) {
  return (
    typeof key === 'string' &&
    !REMOVAL_KEY_RE.test(key) &&
    !MUTABLE_SUBKEY_RE.test(key) &&
    ROLLING_CONTENT_KEY_RE.test(key)
  );
}

function collectBlockKeyGroupMembers(hunk, keyCand, sec, members, localLabelOcc, seenMembers = null) {
  const keyRawLines = String(keyCand.text || '').split('\n');
  let lineOffset = keyCand.start;
  for (let rawIdx = 0; rawIdx < keyRawLines.length; rawIdx++) {
    const rawLine = keyRawLines[rawIdx];
    const trimmed = rawLine.trim();
    if (trimmed) {
      const lbl = extractConflictLabel(trimmed);
      let token;
      if (lbl && sec) {
        const preceding = sec.text.slice(0, Math.max(0, lineOffset - sec.start));
        const occ = preceding
          .split('\n')
          .filter((line) => extractConflictLabel(line) === lbl).length;
        token = `f:${lbl}:${occ}`;
      } else if (lbl) {
        const occ = localLabelOcc.get(lbl) || 0;
        localLabelOcc.set(lbl, occ + 1);
        const linePos = Number.isInteger(hunk.bLineStart) ? hunk.bLineStart + rawIdx : rawIdx;
        token = `f:${lbl}:${occ}@l${linePos}`;
      } else {
        const linePos = Number.isInteger(hunk.bLineStart) ? hunk.bLineStart + rawIdx : rawIdx;
        token = `l:${linePos}`;
      }
      if (!seenMembers || !seenMembers.has(token)) {
        if (seenMembers) seenMembers.add(token);
        members.push(token);
      }
    }
    lineOffset += rawLine.length + 1;
  }
}

/**
 * Build a stable ledger key for a relocated block so future updates to the same block
 * produce `update` + `replaces` instead of duplicates.
 */
function buildBlockKey(hunk, decision, selectedCandidate, coveredEntries = null) {
  const tag = selectedCandidate?.enclosingTag || hunk.hints?.enclosingTag || '';
  const heading = selectedCandidate?.enclosingHeading || hunk.hints?.enclosingHeading || '';
  const lore = hunk.hints?.matchedLorebook || '';
  const secIdx =
    selectedCandidate?.enclosingTag || selectedCandidate?.enclosingHeading
      ? Number.isInteger(selectedCandidate.sectionIndex)
        ? selectedCandidate.sectionIndex
        : 0
      : Number.isInteger(hunk.hints?.sectionIndex)
        ? hunk.hints.sectionIndex
        : 0;
  const anchorBase = lore || tag || heading || hunk.hints?.stableKeySeed || hunk.id;
  const anchor = secIdx > 0 && (lore || tag || heading) ? `${anchorBase}#${secIdx}` : anchorBase;
  const msgSlotKey =
    Number.isInteger(hunk.shiftedPrefixTailOffset) && hunk.shiftedPrefixTailOffset > 0
      ? `shifted-${hunk.shiftedPrefixTailOffset}`
      : hunk.messageIndex;
  if (
    hunk.changeKind === 'removed' &&
    ((Number.isInteger(hunk.shiftedPrefixTailOffset) && hunk.shiftedPrefixTailOffset > 0) ||
      Boolean(hunk.compactCombined))
  ) {
    const removedSig = hashText(String(hunk.beforeText || '').trim());
    return `${decision.sourceCategory}:${hunk.role}:${msgSlotKey}:${anchor}:rem:${removedSig}`;
  }
  // Additive chronological entries and distinct RAG memory episodes inside a frozen rolling tail
  // slot must NOT overwrite/supersede each other merely because they landed at the same line index;
  // key them by content hash so each episode keeps its own identity and hits `mode: 'ref'`
  // when re-retrieved at any line position!
  if (
    hunk.isFrozenTailSlot &&
    (hunk.changeKind === 'added' || decision.sourceCategory === 'memory_summary') &&
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph')
  ) {
    const stableAnchorBase = lore || tag || heading || 'mem';
    const stableAnchor = secIdx > 0 ? `${stableAnchorBase}#${secIdx}` : stableAnchorBase;
    const keyText =
      hunk.changeKind === 'added'
        ? selectedCandidate.text
        : selectedCandidate.text.slice(0, 64);
    return `${decision.sourceCategory}:${hunk.role}:${msgSlotKey}:${stableAnchor}:${hashText(keyText)}`;
  }
  const baseKey = `${decision.sourceCategory}:${hunk.role}:${msgSlotKey}:${anchor}`;
  if (
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph') &&
    hunk.groupMemberSig
  ) {
    return `${baseKey}:group:${hunk.groupMemberSig}`;
  }
  if (
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph')
  ) {
    if (
      decision.overflowFallback &&
      selectedCandidate.level === 'L1_paragraph' &&
      Array.isArray(coveredEntries) &&
      coveredEntries.length >= 2
    ) {
      const sec = Array.isArray(hunk.candidates)
        ? hunk.candidates.find(
            (c) =>
              c.level === 'L2_section' &&
              typeof c.text === 'string' &&
              selectedCandidate.start >= c.start &&
              selectedCandidate.start <= c.end
          )
        : null;
      const members = [];
      const localLabelOcc = new Map();
      const seenMembers = new Set();
      for (const ce of coveredEntries) {
        const ceKeyCand =
          (Array.isArray(ce.hunk?.candidates) &&
            ce.hunk.candidates.find(
              (c) =>
                c.level === 'L0_line' &&
                typeof c.text === 'string' &&
                c.start >= selectedCandidate.start &&
                c.end <= selectedCandidate.end
            )) ||
          ce.selectedCandidate;
        if (!ceKeyCand) continue;
        collectBlockKeyGroupMembers(ce.hunk, ceKeyCand, sec, members, localLabelOcc, seenMembers);
      }
      if (members.length >= 2) {
        return `${baseKey}:group:${hashText(members.join('\0'))}`;
      }
    }
    const l0Cand =
      decision.overflowFallback &&
      selectedCandidate.level === 'L1_paragraph' &&
      Array.isArray(hunk.candidates)
        ? hunk.candidates.find(
            (c) =>
              c.level === 'L0_line' &&
              typeof c.text === 'string' &&
              c.start >= selectedCandidate.start &&
              c.end <= selectedCandidate.end
          ) || null
        : null;
    const keyCand = l0Cand || selectedCandidate;
    const sec = Array.isArray(hunk.candidates)
      ? hunk.candidates.find(
          (c) =>
            c.level === 'L2_section' &&
            typeof c.text === 'string' &&
            keyCand.start >= c.start &&
            keyCand.start <= c.end
        )
      : null;
    const keyNonEmptyLines = String(keyCand.text || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const keyFieldLines = keyNonEmptyLines.filter((l) => extractConflictLabel(l) !== null);
    const isMultiLineOverflow = Boolean(
      decision.overflowFallback &&
        (selectedCandidate.level === 'L0_line' || Boolean(l0Cand)) &&
        keyNonEmptyLines.length >= 2
    );
    if (keyFieldLines.length >= 2 || isMultiLineOverflow) {
      const members = [];
      const localLabelOcc = new Map();
      collectBlockKeyGroupMembers(hunk, keyCand, sec, members, localLabelOcc);
      if (members.length >= 2) {
        return `${baseKey}:group:${hashText(members.join('\0'))}`;
      }
    }
    if (Boolean(lore || tag || heading)) {
      const label = extractFieldLabel(keyCand.text);
      if (label && sec) {
        // L2 sections start at '<' or '#', so trimming preserves the section's start offset.
        const preceding = sec.text.slice(0, keyCand.start - sec.start);
        const occ = preceding.split('\n').filter((line) => extractFieldLabel(line) === label).length;
        return `${baseKey}:field:${hashText(label)}:${occ}`;
      }
      return `${baseKey}:at:${keyCand.start}`;
    }
  }
  return baseKey;
}

/**
 * Format the structured XML + Markdown tail block for the current turn's relocated items.
 */
function formatDeltaMarkdown(turnLabel, items, options = {}) {
  const activeItems = items.filter((it) => it.mode !== 'ref' && it.mode !== 'baseline_ref');
  const refItems = items.filter((it) => it.mode === 'ref' || it.mode === 'baseline_ref');

  if (activeItems.length === 0 && refItems.length === 0) {
    return '';
  }

  const compact =
    options?.compact === true || (options?.compact !== false && activeItems.length >= 8);

  // Sort active items by priority ascending so highest-priority blocks sit closest to the end
  // (strongest LLM recency attention).
  const sortedActive = [...activeItems].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));

  const lines = [
    `<${DELTA_TAGS.envelope} turn="${turnLabel}" authority="latest_overrides_earlier">`,
    compact
      ? '> System reference (not user speech): relocated context updates; latest overrides earlier.'
      : '> System reference (not user speech): newly active or updated context relocated for caching. Treat this block as authoritative over earlier conflicts.',
  ];

  const hasSupersedes = sortedActive.some((it) => it.mode === 'update' && it.replaces);
  if (hasSupersedes) {
    lines.push('> Entries with `supersedes` replace the referenced earlier entry.');
  }

  for (const item of sortedActive) {
    const tier = priorityTier(item.priority);
    const attrs = [
      `id="${escapeXmlAttr(item.contentLabel)}"`,
      `category="${escapeXmlAttr(item.sourceCategory || 'other_dynamic')}"`,
      `origin="${escapeXmlAttr(item.plainOrigin || item.shortLabel || 'prompt')}"`,
    ];
    if (!compact || tier !== 'normal') {
      attrs.push(`priority="${tier}"`);
    }
    if (item.mode === 'update' && item.replaces) {
      attrs.push(`supersedes="${escapeXmlAttr(item.replaces)}"`);
    }
    if (item.strongOverrideWarning) {
      attrs.push('conflict_override="true"');
    }

    if (!compact) {
      lines.push('');
    }
    lines.push(`<${DELTA_TAGS.entry} ${attrs.join(' ')}>`);
    if (!compact) {
      lines.push(`### [${item.sourceLabel}]${item.strongOverrideWarning ? ' (override)' : ''}`);
    }
    lines.push(escapeDeltaTagContent(item.text));
    lines.push(`</${DELTA_TAGS.entry}>`);
  }

  if (refItems.length > 0) {
    const refs = refItems.map((r) => `\`${r.contentLabel}\` (${r.shortLabel})`).join(', ');
    lines.push('');
    lines.push(`<${DELTA_TAGS.retained}>`);
    lines.push(`Still active (unchanged): ${refs}`);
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

function buildInvalidatedChapterDiag(ledger, chatMeta, prevStoreCount, currStoreCount) {
  let missingCount = 0;
  let disabledCount = 0;
  for (const t of ledger?.turns || []) {
    if (!t?.chapterId) continue;
    if (!chatMeta?.allChatIds?.has(t.id)) missingCount += 1;
    else if (chatMeta?.disabledChatIds?.has(t.id)) disabledCount += 1;
  }
  const storeDelta =
    Number.isInteger(prevStoreCount) &&
    prevStoreCount > 0 &&
    Number.isInteger(currStoreCount) &&
    currStoreCount >= 0
      ? currStoreCount - prevStoreCount
      : null;
  return {
    source: 'invalidated_chapter_anchor',
    storeDelta,
    missingCount,
    disabledCount,
  };
}

function buildPreservedHiddenDeleteDiag(prevState, chatMeta) {
  let missingCount = 0;
  let disabledCount = 0;
  for (const u of prevState?.preservedHiddenUsers || []) {
    if (!chatMeta?.allChatIds?.has(u.id)) missingCount += 1;
    else if (chatMeta?.disabledChatIds?.has(u.id)) disabledCount += 1;
  }
  const storeDelta =
    Number.isInteger(prevState?.lastStoreMessageCount) &&
    prevState.lastStoreMessageCount > 0 &&
    Number.isInteger(chatMeta?.storeMessageCount) &&
    chatMeta.storeMessageCount >= 0
      ? chatMeta.storeMessageCount - prevState.lastStoreMessageCount
      : null;
  return {
    source: 'preserved_hidden_user',
    storeDelta,
    missingCount,
    disabledCount,
  };
}

function canRetirePreservedHiddenUsersOnSlide(prevScopeState, currRawMessages, currZone, chatMeta) {
  const hidden = prevScopeState?.preservedHiddenUsers;
  if (!Array.isArray(hidden) || hidden.length === 0) return false;
  if (inspectPreservedHiddenUsers(prevScopeState, chatMeta, currRawMessages) !== null) {
    return false;
  }
  const chatIdToIndex = chatMeta?.chatIdToIndex;
  const chatIndices = currZone?.part?.chatIndices;
  if (!(chatIdToIndex instanceof Map) || !Array.isArray(chatIndices) || chatIndices.length === 0) {
    return false;
  }
  let minCurrStoreIdx = Infinity;
  for (const idx of chatIndices) {
    const m = currRawMessages[idx];
    const memo = typeof m?.memo === 'string' ? m.memo.trim() : '';
    if (!memo || !chatIdToIndex.has(memo)) return false;
    const storeIdx = chatIdToIndex.get(memo);
    if (!Number.isInteger(storeIdx)) return false;
    if (storeIdx < minCurrStoreIdx) minCurrStoreIdx = storeIdx;
  }
  const hiddenIds = new Set();
  for (const u of hidden) {
    if (!u || typeof u.id !== 'string' || !chatIdToIndex.has(u.id)) return false;
    const uIdx = chatIdToIndex.get(u.id);
    if (!Number.isInteger(uIdx) || !(uIdx < minCurrStoreIdx)) return false;
    hiddenIds.add(u.id);
  }
  if (
    Array.isArray(prevScopeState.frozenPreChat) &&
    prevScopeState.frozenPreChat.some(
      (m) => m && typeof m.memo === 'string' && hiddenIds.has(m.memo.trim())
    )
  ) {
    return false;
  }
  return true;
}

function hasInvalidatedChapterAnchor(ledger, chatMeta) {
  return Boolean(
    ledger?.turns?.some(
      (t) =>
        t?.chapterId && (!chatMeta?.allChatIds?.has(t.id) || chatMeta?.disabledChatIds?.has(t.id))
    )
  );
}

/**
 * In sliding-window mode, preserve evicted turns' deltas verbatim as append-only pinned blocks
 * right after `workingFrozenPreChat` instead of evicting and re-packing them into Turn N's delta.
 * Once a turn is marked `pinnedToPrefix`, it stays at its exact chronological prefix position
 * for the rest of the Epoch so Turn 1..K deltas remain 100% byte-identical and cacheable.
 */
function partitionSlidingLedgerTurns(ledger, activeTurnIds, currentActiveUserId = null) {
  const turns = Array.isArray(ledger?.turns) ? ledger.turns : [];
  const pinnedTurns = [];
  const anchoredTurns = [];

  for (const t of turns) {
    if (!t || !t.text) continue;
    if (t.chapterId && !t.pinnedToPrefix && !activeTurnIds.has(t.id) && activeTurnIds.has(t.chapterId)) {
      anchoredTurns.push({ ...t, id: t.chapterId });
      continue;
    }
    const collidesWithCurrent = Boolean(currentActiveUserId && t.id === currentActiveUserId);
    const stillActive = Boolean(t.id && activeTurnIds && activeTurnIds.has(t.id));
    if (t.pinnedToPrefix || !stillActive || collidesWithCurrent) {
      t.pinnedToPrefix = true;
      pinnedTurns.push(t);
    } else {
      anchoredTurns.push(t);
    }
  }

  return { pinnedTurns, anchoredTurns };
}
function resolveEffectiveMaxDeltaTokens(settings, budgetCtx = null) {
  const base = settings?.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens;
  if (!Number.isFinite(base) || base < 16000) return base;
  const budget = Number(budgetCtx?.historyBudget);
  const projected = Number(budgetCtx?.projectedContextTokens);
  if (
    !Number.isFinite(budget) ||
    budget < 100000 ||
    budgetCtx?.reactiveOnly === true ||
    !Number.isFinite(projected) ||
    projected >= budget * 0.95
  ) {
    return base;
  }
  const bonusCap = Math.min(Math.round(base * 1.2), Math.floor(budget * 0.25));
  return Math.max(base, bonusCap);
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
  shiftedPostInvalidated = false,
  growingShiftBoundary = undefined,
  historyBudgetContext = null,
  unresolvedReconciledSplit = false,
  slidingPreChatMovedToChat = false,
  nowMs = Date.now(),
}) {
  if (!prevScopeState || !prevScopeState.ledger || !Array.isArray(prevScopeState.frozenSentPrefix)) {
    return { shouldReset: true, reason: 'no_baseline' };
  }

  const ledger = prevScopeState.ledger;
  const currZone = extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, postCountOverride);
  const frozenPreChat = getFrozenPreChat(prevScopeState, chatMessageIds);

  // Genuine mid-chat deletion or chat clear always triggers reset.
  if (rewrittenHistory && (rewrittenHistory.midDeletedCount > 0 || rewrittenHistory.chatCleared)) {
    return {
      shouldReset: true,
      reason: 'past_chat_deleted',
      ...(rewrittenHistory.deleteDiag ? { deleteDiag: rewrittenHistory.deleteDiag } : {}),
    };
  }
  if (unresolvedReconciledSplit) {
    return { shouldReset: true, reason: 'context_window_shifted' };
  }
  if (slidingPreChatMovedToChat) {
    return { shouldReset: true, reason: 'prechat_cards_moved_to_chat' };
  }

  const isSlidingWindow = Boolean(
    rewrittenHistory &&
      rewrittenHistory.frontTrimmedCount > 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      frozenPreChat.length > 0
  );

  const hidden = prevScopeState.preservedHiddenUsers;
  if (hidden?.length && rewrittenHistory?.frontTrimmedCount) {
    const hiddenReason = inspectPreservedHiddenUsers(prevScopeState, chatMeta, currRawMessages);
    if (hiddenReason === 'past_chat_deleted') {
      return {
        shouldReset: true,
        reason: 'past_chat_deleted',
        deleteDiag: buildPreservedHiddenDeleteDiag(prevScopeState, chatMeta),
      };
    }
    if (
      !isSlidingWindow ||
      hiddenReason !== null ||
      !canRetirePreservedHiddenUsersOnSlide(prevScopeState, currRawMessages, currZone, chatMeta)
    ) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
  }

  const activeTurnIds = new Set(
    currZone.part.chatIndices.map(
      (i) => currZone.part.rescuedAnchors.get(i) || getTurnMessageId(currRawMessages[i], i)
    )
  );

  // In append-only mode with stripped `memo` (`anon:` content-hash IDs), a sibling plugin may
  // slightly reformat a prior turn's text while the chat grows cleanly. Because that turn's delta
  // remains verbatim inside `prevScopeState.frozenSentPrefix`, its refs/replaces stay 100% intact.
function hasExactFrozenDelta(frozenSentPrefix, turn) {
  if (!turn?.text || !Array.isArray(frozenSentPrefix)) return false;
  const suffix = '\n\n' + turn.text;
  return frozenSentPrefix.some(
    (m) =>
      m &&
      ((m.name === DELTA_MSG_NAME && m.content === turn.text) ||
        (m.memo === turn.id && typeof m.content === 'string' && m.content.endsWith(suffix)))
  );
}

function extractFrozenUserBaseText(frozenSentPrefix, turn) {
  const user = Array.isArray(frozenSentPrefix)
    ? frozenSentPrefix.find((m) => m && m.memo === turn.id && typeof m.content === 'string')
    : null;
  if (!user) return null;
  const suffix = turn?.text ? '\n\n' + turn.text : '';
  return suffix && user.content.endsWith(suffix)
    ? user.content.slice(0, -suffix.length)
    : user.content;
}

  const shiftBoundary =
    growingShiftBoundary !== undefined
      ? growingShiftBoundary
      : !isSlidingWindow && rewrittenHistory?.growingMarkerShift
        ? resolveGrowingMarkerShiftBoundary(
            prevScopeState.lastRawMessages,
            currRawMessages,
            extractPrefixZone(
              prevScopeState.lastRawMessages,
              chatMessageIds,
              null,
              null,
              postCountOverride
            ),
            currZone,
            prevScopeState.growingShiftHistoryStart ?? null,
            chatMeta
          )
        : null;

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
      if (!t || !t.id || activeTurnIds.has(t.id)) continue;
      if (t.id.startsWith('anon:')) {
        if (
          t.text &&
          prevScopeState.frozenSentPrefix.some(
            (m) => m && typeof m.content === 'string' && m.content.includes(t.text)
          )
        ) {
          activeTurnIds.add(t.id);
        }
        continue;
      }
      if (!rewrittenHistory.growingMarkerShift || describeIdKind(t.id) !== 'memo') continue;
      if (!shiftBoundary) continue;
      if (!chatMeta?.allChatIds?.has(t.id) || chatMeta?.disabledChatIds?.has(t.id)) continue;
      if (!hasExactFrozenDelta(prevScopeState.frozenSentPrefix, t)) continue;
      if (chatMeta?.chatIdToHash instanceof Map) {
        const expectedDbHash = t.sourceDbHash ?? prevScopeState.lastUserDbHashes?.[t.id] ?? null;
        if (
          typeof expectedDbHash !== 'string' ||
          !expectedDbHash ||
          chatMeta.chatIdToHash.get(t.id) !== expectedDbHash
        ) {
          continue;
        }
      }
      const prevRawList = Array.isArray(prevScopeState.lastRawMessages)
        ? prevScopeState.lastRawMessages
        : [];
      let prevIdx = prevRawList.findIndex((m, idx) => getTurnMessageId(m, idx) === t.id);
      if (prevIdx < 0 && Number.isInteger(t.rawIndex)) prevIdx = t.rawIndex;
      if (prevIdx < 0) continue;
      const currIdx = prevIdx + shiftBoundary.shift;
      if (currIdx < shiftBoundary.currHistoryStart || currIdx > shiftBoundary.matchedLastIdx) {
        continue;
      }
      const currMsg = currRawMessages[currIdx];
      if (!currMsg) continue;
      if (typeof t.sourceFp === 'string' && t.sourceFp) {
        if (messageFingerprint(currMsg) !== t.sourceFp) continue;
      } else {
        const prevMsg = prevRawList[prevIdx];
        const baseText = extractFrozenUserBaseText(prevScopeState.frozenSentPrefix, t);
        if (
          !prevMsg ||
          messageFingerprint(currMsg) !== messageFingerprint(prevMsg) ||
          typeof baseText !== 'string' ||
          currMsg.content !== baseText
        ) {
          continue;
        }
      }
      activeTurnIds.add(t.id);
    }
  }

  // 1. Context window shift / ledger integrity check
  const isBaselineShiftedSuffixTransition =
    Number.isInteger(postCountOverride) && postCountOverride > 0 && ledger.turns.length === 0;
  if (!isSlidingWindow) {
    if (
      !isBaselineShiftedSuffixTransition &&
      !rewrittenHistory?.growingMarkerShift &&
      !rewrittenHistory?.anonOpeningMutated &&
      ledger.firstChatId &&
      currZone.part.firstChatId &&
      ledger.firstChatId !== currZone.part.firstChatId
    ) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
    for (const t of ledger.turns || []) {
      if (
        t?.pinnedToPrefix &&
        t.text &&
        Array.isArray(prevScopeState.frozenSentPrefix) &&
        prevScopeState.frozenSentPrefix.some(
          (m) => m?.name === DELTA_MSG_NAME && m.content === t.text
        )
      ) {
        activeTurnIds.add(t.id);
      }
    }
    if (hidden?.length) {
      const reason = inspectPreservedHiddenUsers(prevScopeState, chatMeta, currRawMessages);
      if (reason) {
        return {
          shouldReset: true,
          reason,
          ...(reason === 'past_chat_deleted'
            ? { deleteDiag: buildPreservedHiddenDeleteDiag(prevScopeState, chatMeta) }
            : {}),
        };
      }
      for (const t of ledger.turns) {
        const user = hidden.find((u) => u.id === t.id);
        if (user && frozenUserMatches(prevScopeState, t.id, user.contentHash ?? user.sourceHash, t)) {
          activeTurnIds.add(t.id);
        }
      }
    }
    const integrity = validateLedgerIntegrity(ledger, activeTurnIds);
    if (integrity.reason?.endsWith('_evicted')) {
      const missing = ledger.turns.filter((t) => !t?.id || !activeTurnIds.has(t.id));
      const memo = missing.filter((t) => describeIdKind(t?.id) === 'memo');
      const { allChatIds, disabledChatIds } = chatMeta || {};
      const ledgerEvict = {
        total: ledger.turns.length,
        missing: missing.length,
        memo: memo.length,
        anon: missing.filter((t) => describeIdKind(t?.id) === 'anon').length,
        idx: missing.filter((t) => describeIdKind(t?.id) === 'idx').length,
        pinned: missing.filter((t) => t?.pinnedToPrefix).length,
        rescuedNow: currZone.part.rescuedAnchors.size,
      };
      if (allChatIds) ledgerEvict.inStore = memo.filter((t) => allChatIds.has(t.id)).length;
      if (disabledChatIds) ledgerEvict.disabled = memo.filter((t) => disabledChatIds.has(t.id)).length;
      return { shouldReset: true, reason: integrity.reason, ledgerEvict };
    }
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
    if (rewrittenHistory?.untrackedTailOmission) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
    if (rewrittenHistory?.growingMarkerShift && !shiftBoundary && !diffSummary?.hasShiftedInsert) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
  } else {
    if (hasInvalidatedChapterAnchor(ledger, chatMeta)) {
      return {
        shouldReset: true,
        reason: 'past_chat_deleted',
        deleteDiag: buildInvalidatedChapterDiag(
          ledger,
          chatMeta,
          prevScopeState?.lastStoreMessageCount,
          chatMeta?.storeMessageCount
        ),
      };
    }
    // In sliding-window mode, evicted turns stay pinned verbatim right after frozenPreChat,
    // so internal ref/replaces integrity holds across the entire Epoch (verify internal consistency).
    const integrity = validateLedgerIntegrity(ledger, null);
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
  }

  // 2. Inactivity TTL expired AND accumulated delta exists (implicit cache already expired on server)
  const ttlMs = Math.max(0, Number(settings?.implicitTtlSeconds || 0)) * 1000;
  if (
    ttlMs > 0 &&
    ledger.turns.length > 0 &&
    Number.isFinite(prevScopeState.lastRequestAtMs) &&
    nowMs - prevScopeState.lastRequestAtMs >= ttlMs
  ) {
    return { shouldReset: true, reason: 'implicit_ttl_expired' };
  }

  // 3. Break-even thresholds: accumulated delta tokens or consecutive frozen turns exceeded
  const maxDeltaTokens = resolveEffectiveMaxDeltaTokens(settings, historyBudgetContext);
  if (ledger.totalDeltaTokens > maxDeltaTokens && ledger.turns.length > 0) {
    return { shouldReset: true, reason: 'delta_tokens_limit' };
  }

  const maxFrozenTurns = settings?.maxFrozenTurns ?? 12;
  if (ledger.frozenTurnCount >= maxFrozenTurns && ledger.turns.length > 0) {
    return { shouldReset: true, reason: 'frozen_turns_limit' };
  }

  // 3.5 Pre-chat depth cards moved into growing chat tail -> clean one-time baseline rebuild
  if (diffSummary?.preChatMovedToChat?.count > 0) {
    return { shouldReset: true, reason: 'prechat_cards_moved_to_chat' };
  }

  // 3.6 Previously adopted shifted post-chat suffix became invalid while frozen prefix omits it
  if (shiftedPostInvalidated) {
    return { shouldReset: true, reason: 'shifted_post_invalidated' };
  }

  // 4. Prefix change ratio exceeded threshold
  const maxChangeRatio = settings?.maxChangeRatio ?? 0.3;
  if (
    diffSummary &&
    (diffSummary.multimodalPenaltyCount > 0 || diffSummary.changeRatio > maxChangeRatio)
  ) {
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
      // Downgrade non-severe removed hunks (e.g. scrolled-out dynamic lorebooks or cards that
      // slipped past catalog matching) to `ignore_keep_frozen` so cache prefixes stay intact.
      if (
        h?.changeKind === 'removed' &&
        !d.severeContradiction &&
        (d.contradictionProb || 0) < (settings?.contradictionRebaseThreshold ?? 0.9) &&
        (h.prefixShare || 0) < maxChangeRatio
      ) {
        d.action = 'ignore_keep_frozen';
        continue;
      }
      return {
        shouldReset: true,
        reason: 'jev_rebase_reset',
        hunkId: h?.id,
        diag: {
          hunkId: h?.id ?? null,
          source:
            typeof d.sourceCategory === 'string' &&
            Object.prototype.hasOwnProperty.call(SOURCE_CATEGORY_LABELS, d.sourceCategory)
              ? d.sourceCategory
              : null,
          changeKind: h?.changeKind || null,
          actionConf: Number.isFinite(d.actionConfidence) ? Number(d.actionConfidence.toFixed(2)) : null,
          contradiction: Number.isFinite(d.contradictionProb) ? Number(d.contradictionProb.toFixed(2)) : null,
          prefixShare: Number.isFinite(h?.prefixShare) ? Number(h.prefixShare.toFixed(4)) : null,
        },
      };
    }
    if (d.severeContradiction) {
      severeCount += 1;
      rebaseShare += h?.prefixShare || 0;
    }
  }

  if (severeCount >= 2 || rebaseShare >= maxChangeRatio * 0.6) {
    return {
      shouldReset: true,
      reason: 'jev_severe_contradiction',
      diag: {
        severeCount,
        rebaseShare: Number(rebaseShare.toFixed(4)),
      },
    };
  }

  return { shouldReset: false, reason: null };
}

/**
 * Insert the formatted delta block into the new tail messages according to `insertPosition`.
 */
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

  // Find the last user message inside the newly added tail.
  let lastUserIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i] && tail[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  if (insertPosition === 'append_last_user' && lastUserIdx >= 0) {
    const target = tail[lastUserIdx];
    tail[lastUserIdx] = {
      ...target,
      content: `${target.content || ''}\n\n${deltaText}`,
    };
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
 * Reassemble the sliding chat tail (after frozenPreChat) by:
 * 1. Emitting previously pinned (evicted) sliding-window deltas verbatim in chronological order
 *    right after `workingFrozenPreChat` so prior deltas stay 100% byte-identical and cacheable.
 * 2. Re-attaching still-in-window ledger deltas and placing the current turn's delta according to `insertPosition`.
 */
function assembleSlidingChatWithDeltas(
  currChatMessages,
  chatStartOffset,
  pinnedTurns,
  anchoredTurns,
  activeUserId,
  currentDeltaText,
  insertPosition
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

  const deltasByTurnId = new Map();
  const addDelta = (id, text) => {
    if (!id || !text) return;
    const list = deltasByTurnId.get(id);
    if (list) list.push(text);
    else deltasByTurnId.set(id, [text]);
  };
  for (const t of Array.isArray(anchoredTurns) ? anchoredTurns : []) {
    if (t && t.id && t.text) addDelta(t.id, t.text);
  }
  if (activeUserId && currentDeltaText) {
    addDelta(activeUserId, currentDeltaText);
  }

  for (let i = 0; i < currChatMessages.length; i++) {
    const msg = cloneMessage(currChatMessages[i]);
    const id = getTurnMessageId(msg, chatStartOffset + i);
    const deltaTexts = deltasByTurnId.get(id);

    if (!deltaTexts) {
      out.push(msg);
      continue;
    }

    const deltaMsgs = deltaTexts.map((content) => ({
      role: 'user',
      name: DELTA_MSG_NAME,
      content,
    }));

    if (insertPosition === 'append_last_user' && msg.role === 'user') {
      out.push({ ...msg, content: `${msg.content || ''}\n\n${deltaTexts.join('\n\n')}` });
    } else if (insertPosition === 'after_last_user' || msg.role === 'assistant') {
      out.push(msg, ...deltaMsgs);
    } else {
      out.push(...deltaMsgs, msg);
    }
  }

  // If currentDeltaText wasn't anchored (no matching turn ID), append safely at end.
  if (currentDeltaText && (!activeUserId || !currChatMessages.some((m, i) => getTurnMessageId(m, chatStartOffset + i) === activeUserId))) {
    out.push({
      role: 'user',
      name: DELTA_MSG_NAME,
      content: currentDeltaText,
    });
  }

  return out;
}

const ROUTINE_RESET_REASONS = new Set([
  'implicit_ttl_expired',
  'delta_tokens_limit',
  'frozen_turns_limit',
  'delta_tokens_limit_projected',
  'promotion_mode_changed',
  'tail_optimization_toggled',
  'hook_order_stabilized',
  'dynamic_lorebook_baseline_upgrade',
  'dynamic_lorebook_toggled',
  'insert_position_changed',
  'lorebook_pool_limit',
  'prechat_cards_moved_to_chat',
  'shifted_post_invalidated',
  'history_cutoff',
]);

const SAFE_DIAG_MEMOS = new Set([
  'NewChat',
  'NewChatExample',
  'supaMemory',
  'supaPrompt',
  'hypaMemory',
  'hypaV2',
  'hypaV3',
  'inlay',
  'example',
  'lorebook',
  'memory',
  'main',
  'jb',
  'jailbreak',
  'authorNote',
  'globalNote',
  'description',
  'persona',
  'cot',
  'firstmsg',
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

function resolveMaxJevCalls(settings) {
  const raw = Number(settings?.maxJevCallsPerTurn ?? DEFAULT_SETTINGS.maxJevCallsPerTurn);
  if (!Number.isFinite(raw)) return DEFAULT_SETTINGS.maxJevCallsPerTurn;
  return Math.min(3, Math.max(1, Math.trunc(raw)));
}

const MIN_CHURN_TOKENS = 4000;
const MIN_EXTREME_CHURN_TOKENS = 1500;
const MIN_HEAVY_CHURN_TOKENS = 3500;
const MAX_TAIL_CHURN_KEYS = 32;

function isPendingTailChurn(value) {
  return value === 1 || value === 'h1' || value === 'h2';
}

function observeTailChurn(previous, slotStats, frozenSlots, rawPost, matchedByNegOffset) {
  // Single/pending hits expire on the next advancing turn unless confirmed again.
  const next = { ...previous };
  for (const key of Object.keys(next)) {
    if (isPendingTailChurn(next[key])) delete next[key];
  }
  let indices;
  for (const stat of slotStats) {
    if (stat.deltaTok == null || !(stat.rawTok > 0)) continue;
    const cost = Math.min(stat.diffTok, stat.deltaTok);
    const isStrong = cost >= MIN_CHURN_TOKENS && cost * 2 >= stat.rawTok;
    const isExtreme = cost >= MIN_EXTREME_CHURN_TOKENS && cost * 10 >= stat.rawTok * 7;
    const isHeavy = cost >= MIN_HEAVY_CHURN_TOKENS && cost * 5 >= stat.rawTok * 2;
    if (!isStrong && !isExtreme && !isHeavy) continue;
    const slot = frozenSlots.find((s) => s.negOffset === stat.neg);
    const key = tailChurnKey(slot?.role, slot?.signature);
    const i = matchedByNegOffset.get(stat.neg);
    if (!key || !Number.isInteger(i) || i < 0) continue;
    indices ??= tailChurnIndices(rawPost);
    if (indices.get(key) !== i) continue;
    const prevVal = previous?.[key];
    delete next[key];
    if (prevVal === 'keep') {
      next[key] = 'keep';
    } else if (prevVal === 2) {
      next[key] = 2;
    } else if (isStrong || isExtreme) {
      next[key] = isPendingTailChurn(prevVal) ? 2 : 1;
    } else {
      next[key] = prevVal === 1 || prevVal === 'h2' ? 2 : prevVal === 'h1' ? 'h2' : 'h1';
    }
  }
  const keys = Object.keys(next);
  if (keys.length > MAX_TAIL_CHURN_KEYS) {
    keys.sort((a, b) => Number(isPendingTailChurn(next[b])) - Number(isPendingTailChurn(next[a])));
    for (const key of keys.slice(0, -MAX_TAIL_CHURN_KEYS)) delete next[key];
  }
  return next;
}

function applyChurnKeeps(plan, rawPost, tailChurn) {
  const copy = plan ? JSON.parse(JSON.stringify(plan)) : null;
  const next = { ...tailChurn };
  const { indices } = resolveChurnKeeps(rawPost, next, { includePending: true });
  const matched = new Set();
  let demotedCount = 0;
  for (const i of indices) {
    const msg = rawPost[i];
    const key = tailChurnKey(msg.role, extractTailSlotSignature(msg));
    matched.add(key);
    if (next[key] === 2) {
      next[key] = 'keep';
      demotedCount++;
    }
  }
  for (const slot of copy?.slots ?? []) {
    if (!matched.has(tailChurnKey(slot.role, slot.signature))) continue;
    slot.action = 'keep_at_tail';
    slot.hoistRole = 'keep_role';
    slot.churnKeep = true;
    delete slot.budgetHash;
    delete slot.dynamicAppend;
    delete slot.unevaluated;
  }
  return { plan: copy, tailChurn: next, demotedCount };
}

function excludeChurnKeeps(analysis, rawPost, indices) {
  if (!indices.size) return;
  for (const slot of analysis.slots) {
    if (!indices.has(rawPost.length - slot.negOffset)) continue;
    slot.churnKeep = true;
    analysis.totalEstimatedTokens -= slot.estimatedTokens;
  }
  analysis.candidateSlots = analysis.candidateSlots.filter((s) => !s.churnKeep);
  analysis.candidateEstimatedTokens = analysis.candidateSlots.reduce((n, s) => n + s.estimatedTokens, 0);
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
    if (slot.churnKeep || !dec || slot.lockedKeepAtTail) {
      return {
        slotIdx: slot.slotIdx,
        negOffset: slot.negOffset,
        role: slot.role,
        isStatic: Boolean(slot.isStatic),
        signature: slot.signature || null,
        action: 'keep_at_tail',
        hoistRole: 'keep_role',
        locked: Boolean(slot.lockedKeepAtTail),
        ...(slot.churnKeep
          ? { churnKeep: true }
          : !dec && !slot.lockedKeepAtTail ? { unevaluated: true } : {}),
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
      updateMode: dec.updateMode ?? null,
      ...(slot.reviewAssistant ? { reviewAssistant: true } : {}),
      ...(dec.budgetEligible && dec.action === 'keep_at_tail'
        ? { budgetHash: hashText(slot.currContent) }
        : {}),
      hoistRole: slot.reviewAssistant ? 'keep_role' : dec.hoistRole || 'keep_role',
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

function hasNonSystem(list, seal = false) {
  return list.some((m) => m && (m.role !== 'system' || (seal && !isNewChatMarker(m))));
}

function buildFrozenTailSlotsFromPlan(
  tailPlan,
  currRawMessages,
  { rawPostMessages = null, hasPriorNonSystem = false, ctx = null, dynamicAppend = false } = {}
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
  const part = partitionPostMessagesByTailPlan(rawPost, tailPlan, { hasPriorNonSystem, ctx });
  const strippedSet = new Set(part.strippedNegOffsets);
  const matchedByNeg = part.matchedByNegOffset || new Map();
  const frozenTailSlots = [];

  tailPlan.slots = (tailPlan.slots || []).filter(
    (s) => s && (s.action === 'keep_at_tail' || strippedSet.has(s.negOffset))
  );
  for (const s of tailPlan.slots) {
    if (!strippedSet.has(s.negOffset)) continue;
    const matchedPostIdx = matchedByNeg.get(s.negOffset);
    const baseMessage =
      Number.isInteger(matchedPostIdx) && matchedPostIdx >= 0 && matchedPostIdx < rawPost.length
        ? rawPost[matchedPostIdx]
        : list[list.length - s.negOffset];
    if (!baseMessage) continue;
    // A carried plan is promoted only when building a fresh baseline.
    s.dynamicAppend = dynamicAppend;
    frozenTailSlots.push({
      slotIdx: s.slotIdx,
      negOffset: s.negOffset,
      ...(Number.isInteger(s.preferredNegOffset) ? { preferredNegOffset: s.preferredNegOffset } : {}),
      role: s.role,
      action: s.action,
      updateMode: s.updateMode ?? null,
      hoistRole: s.hoistRole || 'keep_role',
      dynamicAppend,
      signature: s.signature || null,
      baseMessage: cloneMessage(baseMessage),
    });
  }

  return { ...part, frozenTailSlots };
}

function summarizeKeptTailReasons(
  rawPost,
  keptOriginalIndices,
  { activeTailPlan = null, churnKeepIndices = null, activeTurnIndexInPost = -1, chatMessageIds = null, chatMeta = null } = {}
) {
  if (!Array.isArray(rawPost) || !Array.isArray(keptOriginalIndices) || keptOriginalIndices.length === 0) {
    return null;
  }
  const explicitKeepSlots = Array.isArray(activeTailPlan?.slots)
    ? activeTailPlan.slots.filter(
        (s) =>
          s &&
          !s.churnKeep &&
          !s.locked &&
          s.action === 'keep_at_tail' &&
          !(s.unevaluated ?? (s.lockReason === null && s.actionConfidence === undefined))
      )
    : [];
  const counts = {
    churnKeepTok: 0,
    explicitKeepTok: 0,
    assistantLockedTok: 0,
    activeOrChatTok: 0,
    unplannedTok: 0,
  };
  let any = false;
  for (const idx of keptOriginalIndices) {
    const m = rawPost[idx];
    if (!m) continue;
    const tok = historyTokens([m]);
    if (tok < DYNAMIC_TAIL_MIN_SLOT_TOKENS) continue;
    any = true;
    if (churnKeepIndices?.has(idx)) {
      counts.churnKeepTok += tok;
      continue;
    }
    if (
      idx === activeTurnIndexInPost ||
      (typeof m.memo === 'string' && chatMessageIds?.has(m.memo)) ||
      (m.removable === true && !isRemovableMemoryCard(m, chatMeta))
    ) {
      counts.activeOrChatTok += tok;
      continue;
    }
    const rawNeg = rawPost.length - idx;
    const isExplicitKeep = explicitKeepSlots.some((ks) => {
      if (ks.role && m.role !== ks.role) return false;
      if (ks.signature?.headText) {
        return scoreTailSlotSignature(ks.signature, m) >= 0.45;
      }
      return rawPost.length === activeTailPlan?.postCount && ks.negOffset === rawNeg;
    });
    if (isExplicitKeep) {
      counts.explicitKeepTok += tok;
      continue;
    }
    if (getTailSlotLockReason(m) === 'assistant_tail_card') {
      counts.assistantLockedTok += tok;
      continue;
    }
    counts.unplannedTok += tok;
  }
  return any ? counts : null;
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

// Extend the cloned prefix only while sent messages correspond to raw history.
// Sliding assembly emits pinned dynamic bases and deltas separately.
function extendSlidingPreChat(
  basePre,
  prevState,
  firstTrimmedPrevIdx,
  hoistToTop,
  prevInsertedTailCount = countPreChatInsertedTailSlots(prevState.frozenTailSlots),
  blockedRawFps = null
) {
  const prevSent = prevState.frozenSentPrefix;
  if (
    !Number.isInteger(firstTrimmedPrevIdx) ||
    !Array.isArray(prevSent) ||
    !Array.isArray(prevState.lastRawMessages)
  ) {
    return;
  }
  const frozenSplitIdx = firstTrimmedPrevIdx + prevInsertedTailCount;
  if (frozenSplitIdx <= basePre.length) return;
  const dynamic = collectPinnedDynamicTailMessages(prevState.frozenTailSlots, hoistToTop);
  const pinned = new Set(dynamic.messages.map(messageFingerprint));
  for (let k = basePre.length; k < frozenSplitIdx; k++) {
    const msg = prevSent[k];
    const raw = prevState.lastRawMessages[k - prevInsertedTailCount];
    if (!msg || !raw || isJevcacheSyntheticMessage(msg)) break;
    const fp = messageFingerprint(msg);
    if (pinned.has(fp) || blockedRawFps?.has(messageFingerprint(raw))) break;
    const [sealed] = sealPostPreChatSystemRoles([raw], hoistToTop).messages;
    if (fp !== messageFingerprint(sealed) || cacheStamp(msg) !== cacheStamp(sealed)) break;
    basePre.push(cloneMessage(msg));
  }
}

function collectCurrSlidingTailFingerprints(rawList, rawCurrPart, currSlidingStartIdx) {
  const fps = new Set();
  if (!Array.isArray(rawList) || !Number.isInteger(currSlidingStartIdx) || currSlidingStartIdx < 0) {
    return fps;
  }
  const end =
    Number.isInteger(rawCurrPart?.chatEnd) && rawCurrPart.chatEnd >= 0
      ? Math.min(rawList.length, rawCurrPart.chatEnd + 1)
      : rawList.length;
  if (currSlidingStartIdx >= end) return fps;
  for (let j = currSlidingStartIdx; j < end; j++) {
    const cm = rawList[j];
    if (!cm || isJevcacheSyntheticMessage(cm)) continue;
    fps.add(messageFingerprint(cm));
  }
  return fps;
}

function hasMovingCardContinuity(prevMsg, currMsg) {
  if (
    !prevMsg ||
    !currMsg ||
    prevMsg.role !== currMsg.role ||
    isJevcacheSyntheticMessage(prevMsg) ||
    isJevcacheSyntheticMessage(currMsg) ||
    cacheStamp(prevMsg) ||
    cacheStamp(currMsg) ||
    multimodalFingerprint(prevMsg) ||
    multimodalFingerprint(currMsg) ||
    typeof prevMsg.content !== 'string' ||
    typeof currMsg.content !== 'string'
  ) {
    return false;
  }
  const a = prevMsg.content.trim();
  const b = currMsg.content.trim();
  if (a.length < 40 || b.length < 40) return false;
  const minLen = Math.min(a.length, b.length);
  let lcp = 0;
  while (lcp < minLen && a[lcp] === b[lcp]) lcp += 1;
  if (lcp >= 32 && lcp * 2 >= minLen) return true;

  const aLines = a.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bLines = b.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (aLines.length < 2 || bLines.length < 2) return false;
  const counts = new Map();
  for (const line of aLines) counts.set(line, (counts.get(line) || 0) + 1);
  let commonLines = 0;
  let commonChars = 0;
  for (const line of bLines) {
    const n = counts.get(line) || 0;
    if (n > 0) {
      counts.set(line, n - 1);
      commonLines += 1;
      commonChars += line.length;
    }
  }
  return (
    commonLines >= 2 &&
    commonLines * 2 >= Math.max(aLines.length, bLines.length) &&
    commonChars * 2 >= minLen
  );
}

function resolveUnabsorbedSlidingSplit(
  basePre,
  prevState,
  rawList,
  rawCurrPart,
  history,
  hoistToTop,
  prevInsertedTailCount = countPreChatInsertedTailSlots(prevState.frozenTailSlots),
  chatMessageIds = null,
  chatMeta = null
) {
  const currTailRawFps = collectCurrSlidingTailFingerprints(
    rawList,
    rawCurrPart,
    history.currSlidingStartIdx
  );
  const reconciledFps = new Set(
    Array.isArray(prevState?.reconciledInteriorFps)
      ? prevState.reconciledInteriorFps.filter(Boolean)
      : []
  );
  const blockedRawFps = new Set(currTailRawFps);
  for (const fp of reconciledFps) blockedRawFps.add(fp);
  extendSlidingPreChat(
    basePre,
    prevState,
    history.firstTrimmedPrevIdx,
    hoistToTop,
    prevInsertedTailCount,
    blockedRawFps
  );
  const expectedFrozenSplitIdx =
    Number.isInteger(history.firstTrimmedPrevIdx) && history.firstTrimmedPrevIdx >= 0
      ? history.firstTrimmedPrevIdx + prevInsertedTailCount
      : -1;
  if (
    expectedFrozenSplitIdx <= basePre.length ||
    basePre.length < prevInsertedTailCount
  ) {
    return { effectiveHistory: history, unabsorbed: false, reconciled: true };
  }
  const absorbedPrevRawEnd = basePre.length - prevInsertedTailCount;
  const prevChatSet = new Set(
    partitionMessages(prevState.lastRawMessages, chatMessageIds, chatMeta).chatIndices
  );
  const lastTurnEntry =
    Array.isArray(prevState?.turnHistory) && prevState.turnHistory.length > 0
      ? prevState.turnHistory[prevState.turnHistory.length - 1]
      : null;
  const prevTurnPreChatCount = Number.isInteger(lastTurnEntry?.preChatCount)
    ? lastTurnEntry.preChatCount
    : 0;
  const prevPreChatLimit = Math.min(history.firstTrimmedPrevIdx, prevTurnPreChatCount);
  let prevUnabsorbedPreEnd = absorbedPrevRawEnd;
  while (prevUnabsorbedPreEnd < prevPreChatLimit) {
    const pm = prevState.lastRawMessages[prevUnabsorbedPreEnd];
    if (
      !pm ||
      isJevcacheSyntheticMessage(pm) ||
      prevChatSet.has(prevUnabsorbedPreEnd) ||
      reconciledFps.has(messageFingerprint(pm))
    ) {
      break;
    }
    const sig = Array.isArray(lastTurnEntry?.preChatSigs)
      ? lastTurnEntry.preChatSigs[prevUnabsorbedPreEnd]
      : null;
    if (sig && sig.fp !== messageFingerprint(pm)) break;
    prevUnabsorbedPreEnd += 1;
  }
  const hasUnabsorbedPreChat = prevUnabsorbedPreEnd > absorbedPrevRawEnd;
  let alignedUnabsorbedPreChat = false;
  if (
    hasUnabsorbedPreChat &&
    Number.isInteger(history.currSlidingStartIdx) &&
    history.currSlidingStartIdx >= prevUnabsorbedPreEnd
  ) {
    const currChatSet = new Set(rawCurrPart.chatIndices);
    alignedUnabsorbedPreChat = true;
    for (let i = absorbedPrevRawEnd; i < prevUnabsorbedPreEnd; i++) {
      const pm = prevState.lastRawMessages[i];
      const cm = rawList[i];
      if (
        !cm ||
        isJevcacheSyntheticMessage(cm) ||
        currChatSet.has(i) ||
        messageFingerprint(cm) !== messageFingerprint(pm)
      ) {
        alignedUnabsorbedPreChat = false;
        break;
      }
    }
  }
  const effectivePreEnd =
    hasUnabsorbedPreChat && alignedUnabsorbedPreChat
      ? prevUnabsorbedPreEnd
      : absorbedPrevRawEnd;
  const firstUnabsorbed = prevState.lastRawMessages[effectivePreEnd];
  const blockedByReconciled = Boolean(
    firstUnabsorbed && reconciledFps.has(messageFingerprint(firstUnabsorbed))
  );
  if (hasUnabsorbedPreChat && !alignedUnabsorbedPreChat) {
    return {
      effectiveHistory: history,
      unabsorbed: true,
      reconciled: false,
      blockedByReconciled,
      blockedByUnabsorbedPreChat: true,
    };
  }
  if (effectivePreEnd >= history.firstTrimmedPrevIdx) {
    return { effectiveHistory: history, unabsorbed: true, reconciled: true };
  }
  if (!Number.isInteger(history.currSlidingStartIdx) || history.currSlidingStartIdx <= 0) {
    return { effectiveHistory: history, unabsorbed: true, reconciled: false, blockedByReconciled };
  }
  if (reconciledFps.size > 0 && effectivePreEnd < history.firstTrimmedPrevIdx) {
    let allPrevReconciled = true;
    for (let i = effectivePreEnd; i < history.firstTrimmedPrevIdx; i++) {
      const pm = prevState.lastRawMessages[i];
      if (
        !pm ||
        isJevcacheSyntheticMessage(pm) ||
        prevChatSet.has(i) ||
        !reconciledFps.has(messageFingerprint(pm))
      ) {
        allPrevReconciled = false;
        break;
      }
    }
    if (allPrevReconciled) {
      if (effectivePreEnd === history.currSlidingStartIdx) {
        return {
          effectiveHistory: {
            ...history,
            firstTrimmedPrevIdx: effectivePreEnd,
          },
          unabsorbed: true,
          reconciled: true,
          reconciledFpsOut: [],
        };
      }
      if (
        effectivePreEnd < history.currSlidingStartIdx
      ) {
        const unaccountedPrev = [];
        for (let i = effectivePreEnd; i < history.firstTrimmedPrevIdx; i++) {
          const pm = prevState.lastRawMessages[i];
          if (!pm || currTailRawFps.has(messageFingerprint(pm))) continue;
          unaccountedPrev.push({ msg: pm, fp: messageFingerprint(pm), used: false });
        }
        const currLeadingCount = history.currSlidingStartIdx - effectivePreEnd;
        const currChatSet = new Set(rawCurrPart.chatIndices);
        const prevPreFps = new Set();
        for (let i = 0; i < Math.min(effectivePreEnd, prevState.lastRawMessages.length); i++) {
          const pm = prevState.lastRawMessages[i];
          if (pm && !isJevcacheSyntheticMessage(pm)) prevPreFps.add(messageFingerprint(pm));
        }
        const frozenPreFps = new Set();
        for (let i = 0; i < basePre.length; i++) {
          const fm = basePre[i];
          if (fm && !isJevcacheSyntheticMessage(fm)) frozenPreFps.add(messageFingerprint(fm));
        }
        let validEditedLeading = currLeadingCount <= unaccountedPrev.length;
        const reconciledFpsOut = [];
        for (let j = effectivePreEnd; validEditedLeading && j < history.currSlidingStartIdx; j++) {
          const cm = rawList[j];
          const fp = cm ? messageFingerprint(cm) : '';
          if (
            !cm ||
            isJevcacheSyntheticMessage(cm) ||
            currChatSet.has(j) ||
            prevPreFps.has(fp) ||
            frozenPreFps.has(fp)
          ) {
            validEditedLeading = false;
            break;
          }
          const exactIdx = unaccountedPrev.findIndex((u) => !u.used && u.fp === fp);
          if (exactIdx >= 0) {
            unaccountedPrev[exactIdx].used = true;
          } else {
            const contMatches = unaccountedPrev.filter(
              (u) => !u.used && hasMovingCardContinuity(u.msg, cm)
            );
            if (contMatches.length !== 1) {
              validEditedLeading = false;
              break;
            }
            contMatches[0].used = true;
          }
          reconciledFpsOut.push(fp);
        }
        if (validEditedLeading) {
          return {
            effectiveHistory: {
              ...history,
              firstTrimmedPrevIdx: effectivePreEnd,
              currSlidingStartIdx: effectivePreEnd,
            },
            unabsorbed: true,
            reconciled: true,
            reconciledFpsOut,
          };
        }
      }
      return { effectiveHistory: history, unabsorbed: true, reconciled: false, blockedByReconciled: true };
    }
  }
  const unabsorbedPrevIds = new Set();
  const unabsorbedPrevFps = new Set();
  for (let i = effectivePreEnd; i < history.firstTrimmedPrevIdx; i++) {
    const pm = prevState.lastRawMessages[i];
    if (!pm) continue;
    unabsorbedPrevIds.add(getTurnMessageId(pm, i));
    unabsorbedPrevFps.add(messageFingerprint(pm));
  }
  const scanStart = hasUnabsorbedPreChat
    ? effectivePreEnd
    : Math.max(0, Math.min(rawCurrPart.chatStart, effectivePreEnd));
  let pullBackCurrIdx = -1;
  for (let j = scanStart; j < history.currSlidingStartIdx; j++) {
    const cm = rawList[j];
    if (!cm) continue;
    if (
      unabsorbedPrevIds.has(getTurnMessageId(cm, j)) ||
      unabsorbedPrevFps.has(messageFingerprint(cm))
    ) {
      pullBackCurrIdx = j;
      break;
    }
  }
  if (pullBackCurrIdx >= 0 && pullBackCurrIdx < history.currSlidingStartIdx) {
    return {
      effectiveHistory: {
        ...history,
        firstTrimmedPrevIdx: effectivePreEnd,
        currSlidingStartIdx: pullBackCurrIdx,
      },
      unabsorbed: true,
      reconciled: true,
    };
  }
  if (currTailRawFps.size > 0 && effectivePreEnd < history.firstTrimmedPrevIdx) {
    let allMovedToTail = true;
    for (let i = effectivePreEnd; i < history.firstTrimmedPrevIdx; i++) {
      const pm = prevState.lastRawMessages[i];
      if (
        !pm ||
        isJevcacheSyntheticMessage(pm) ||
        prevChatSet.has(i) ||
        !currTailRawFps.has(messageFingerprint(pm))
      ) {
        allMovedToTail = false;
        break;
      }
    }
    if (allMovedToTail) {
      return {
        effectiveHistory: {
          ...history,
          firstTrimmedPrevIdx: effectivePreEnd,
        },
        unabsorbed: true,
        reconciled: true,
      };
    }
  }
  return { effectiveHistory: history, unabsorbed: true, reconciled: false, blockedByReconciled };
}

function reconcileInteriorNonChatSlidingSplit(
  basePre,
  prevState,
  rawList,
  rawCurrPart,
  history,
  chatMessageIds,
  chatMeta,
  postCountOverride
) {
  const origSplit = Number.isInteger(history?.currSlidingStartIdx)
    ? history.currSlidingStartIdx
    : -1;
  const prevList = prevState?.lastRawMessages;
  if (origSplit <= 0 || !Array.isArray(rawList) || !Array.isArray(prevList)) {
    return { effectiveHistory: history, pulledBack: 0, matchedInterior: 0 };
  }
  const prevPart = partitionMessages(prevList, chatMessageIds, chatMeta);
  const prevChatSet = new Set(prevPart.chatIndices);
  const currChatSet = new Set(rawCurrPart.chatIndices);
  const effectivePrevPost =
    prevPart.fixedPostCount > 0
      ? prevPart.fixedPostCount
      : Math.max(0, Number(postCountOverride) || 0);
  const prevDefaultEnd = prevPart.chatEnd >= 0 ? prevPart.chatEnd + 1 : prevList.length;
  const prevEnd =
    effectivePrevPost > 0 && prevList.length - effectivePrevPost >= 1
      ? Math.min(prevDefaultEnd, prevList.length - effectivePrevPost)
      : prevDefaultEnd;
  const prevStart =
    Number.isInteger(history.firstTrimmedPrevIdx) && history.firstTrimmedPrevIdx >= 0
      ? history.firstTrimmedPrevIdx
      : Math.max(0, prevPart.chatStart);
  const prevInteriorEntries = [];
  for (let i = Math.max(0, prevStart); i < prevEnd; i++) {
    const pm = prevList[i];
    if (!pm || isJevcacheSyntheticMessage(pm) || prevChatSet.has(i)) continue;
    prevInteriorEntries.push({ msg: pm, fp: messageFingerprint(pm), used: false });
  }
  if (prevInteriorEntries.length === 0) {
    return { effectiveHistory: history, pulledBack: 0, matchedInterior: 0, pulledBackFps: [] };
  }

  // Pre-consume previous interior cards already accounted for by exact copies in the current sliding tail.
  const currTailEnd =
    rawCurrPart.chatEnd >= 0 ? Math.min(rawList.length, rawCurrPart.chatEnd + 1) : rawList.length;
  for (let k = origSplit; k < currTailEnd; k++) {
    const cm = rawList[k];
    if (!cm || isJevcacheSyntheticMessage(cm) || currChatSet.has(k)) continue;
    const fp = messageFingerprint(cm);
    const exactEntry = prevInteriorEntries.find((entry) => !entry.used && entry.fp === fp);
    if (exactEntry) exactEntry.used = true;
  }

  const prevPreFps = new Set();
  const prevPreMsgs = [];
  for (let i = 0; i < Math.min(Math.max(0, prevStart), prevList.length); i++) {
    const pm = prevList[i];
    if (!pm || isJevcacheSyntheticMessage(pm)) continue;
    prevPreFps.add(messageFingerprint(pm));
    prevPreMsgs.push(pm);
  }
  const frozenPreFps = new Set();
  const frozenPreContentHashes = new Set();
  const frozenPreMsgs = [];
  const preArr = Array.isArray(basePre) ? basePre : [];
  for (let i = 0; i < preArr.length; i++) {
    const fm = preArr[i];
    if (!fm || isJevcacheSyntheticMessage(fm)) continue;
    frozenPreFps.add(messageFingerprint(fm));
    frozenPreMsgs.push(fm);
    if (typeof fm.content === 'string') {
      const trimmed = fm.content.trim();
      if (trimmed.length >= 20) frozenPreContentHashes.add(hashText(trimmed));
    }
  }

  // Pass 1: find stopIdx and reserve all exact matches before any continuity matching.
  const scanTop = Math.min(origSplit - 1, rawList.length - 1);
  let stopIdx = -1;
  const exactMatchedAt = new Set();
  for (let j = scanTop; j >= 0; j--) {
    const cm = rawList[j];
    if (!cm || isJevcacheSyntheticMessage(cm) || currChatSet.has(j)) {
      stopIdx = j;
      break;
    }
    const fp = messageFingerprint(cm);
    const trimmed = typeof cm.content === 'string' ? cm.content.trim() : '';
    if (
      prevPreFps.has(fp) ||
      frozenPreFps.has(fp) ||
      (trimmed.length >= 20 && frozenPreContentHashes.has(hashText(trimmed)))
    ) {
      stopIdx = j;
      break;
    }
    const exactEntry = prevInteriorEntries.find((entry) => !entry.used && entry.fp === fp);
    if (exactEntry) {
      exactEntry.used = true;
      exactMatchedAt.add(j);
    }
  }

  // Pass 2: walk backward and allow unique continuity matches only against remaining unused cards.
  let bestPullIdx = origSplit;
  let bestMatchedCount = 0;
  let bestMatchedChars = 0;
  let matchedCount = 0;
  let matchedChars = 0;
  for (let j = scanTop; j > stopIdx; j--) {
    const cm = rawList[j];
    const trimmed = typeof cm.content === 'string' ? cm.content.trim() : '';
    let isMatched = exactMatchedAt.has(j);
    if (
      !isMatched &&
      trimmed.length >= 40 &&
      !prevPreMsgs.some((pm) => hasMovingCardContinuity(pm, cm)) &&
      !frozenPreMsgs.some((fm) => hasMovingCardContinuity(fm, cm))
    ) {
      const contMatches = prevInteriorEntries.filter(
        (entry) =>
          !entry.used &&
          typeof entry.msg.content === 'string' &&
          entry.msg.content.trim().length >= 40 &&
          hasMovingCardContinuity(entry.msg, cm)
      );
      if (contMatches.length === 1) {
        contMatches[0].used = true;
        isMatched = true;
      }
    }
    if (isMatched) {
      matchedCount += 1;
      matchedChars += trimmed.length;
      const extLen = bestPullIdx - j;
      const extMatched = matchedCount - bestMatchedCount;
      const extChars = matchedChars - bestMatchedChars;
      const extQualifies =
        bestMatchedCount === 0
          ? matchedCount >= 2 || (matchedCount === 1 && matchedChars >= 40)
          : extMatched >= 2 || (extMatched === 1 && (extLen === 1 || extChars >= 40));
      if (extQualifies && extMatched * 2 >= extLen) {
        bestPullIdx = j;
        bestMatchedCount = matchedCount;
        bestMatchedChars = matchedChars;
      }
    }
  }

  if (bestMatchedCount === 0 || bestPullIdx < 0 || bestPullIdx >= origSplit) {
    return { effectiveHistory: history, pulledBack: 0, matchedInterior: 0, pulledBackFps: [] };
  }
  const pulledBackFps = [];
  for (let j = bestPullIdx; j < origSplit; j++) {
    const cm = rawList[j];
    if (!cm || isJevcacheSyntheticMessage(cm)) continue;
    pulledBackFps.push(messageFingerprint(cm));
  }
  return {
    effectiveHistory: {
      ...history,
      currSlidingStartIdx: bestPullIdx,
    },
    pulledBack: origSplit - bestPullIdx,
    matchedInterior: bestMatchedCount,
    pulledBackFps,
  };
}

function canTrimShiftedSuffixFromFrozenPrefix(prevState, shiftedPostCount, hoistToTop) {
  const prevPostLen = prevState?.lastPostMessages?.length || 0;
  if (prevPostLen >= shiftedPostCount) return true;
  if (
    !prevState ||
    prevState.ledger?.turns?.length !== 0 ||
    (prevState.frozenTailSlots?.length || 0) > 0 ||
    !Array.isArray(prevState.frozenSentPrefix) ||
    !Array.isArray(prevState.lastRawMessages)
  ) {
    return false;
  }
  const rawStart = prevState.lastRawMessages.length - shiftedPostCount;
  if (
    rawStart <= 0 ||
    prevState.frozenSentPrefix.length !== prevState.lastRawMessages.length - prevPostLen
  ) {
    return false;
  }
  const frozenSlice = prevState.frozenSentPrefix.slice(rawStart);
  const rawSlice = prevState.lastRawMessages.slice(
    rawStart,
    prevState.lastRawMessages.length - prevPostLen
  );
  const sealedRaw = sealPostPreChatSystemRoles(rawSlice, hoistToTop).messages;
  return (
    frozenSlice.length === sealedRaw.length &&
    frozenSlice.every(
      (fm, i) =>
        messageFingerprint(fm) === messageFingerprint(sealedRaw[i]) &&
        cacheStamp(fm) === cacheStamp(sealedRaw[i])
    )
  );
}

function createJevTracker() {
  return {
    stages: [],
    callCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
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
  const calls = Number(res.callCount || (res.ok ? 1 : 0));
  const lat = Number(res.latencyMs || 0);
  const inTok = Number(res.usage?.inputTokens || 0);
  const outTok = Number(res.usage?.outputTokens || 0);
  const cost = Number(res.usage?.costUsd || 0);

  tracker.callCount += calls;
  tracker.latencyMs += lat;
  tracker.inputTokens += inTok;
  tracker.outputTokens += outTok;
  tracker.costUsd += cost;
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
    latencyMs: lat,
    inputTokens: inTok,
    costUsd: cost,
    ...(Number.isInteger(res.httpStatus) && res.httpStatus >= 100 && res.httpStatus <= 599
      ? { httpStatus: res.httpStatus } : {}),
    ...(Number.isSafeInteger(res.batchBytes) && res.batchBytes > 0 ? { batchBytes: res.batchBytes } : {}),
    ...(Number.isSafeInteger(res.splitRetried) && res.splitRetried > 0
      ? { splitRetried: res.splitRetried } : {}),
    ...(!res.ok && Number.isSafeInteger(res.batchHunks) && res.batchHunks > 0
      ? { batchHunks: res.batchHunks } : {}),
    ...(!res.ok && Number.isSafeInteger(res.batchQuestions) && res.batchQuestions > 0
      ? { batchQuestions: res.batchQuestions } : {}),
    ...(!res.ok && typeof res.errorCode === 'string' && res.errorCode
      ? { errorCode: res.errorCode } : {}),
    ...(res.ok ? {} : { reason: res.reason || 'jev_error' }),
  });
}

function finalizeJevTracker(tracker) {
  if (!tracker || tracker.stages.length === 0) return null;
  if (tracker.fatalError) {
    return {
      ok: false,
      reason: tracker.fatalError.reason,
      httpStatus: tracker.fatalError.httpStatus,
      error: tracker.fatalError.error,
      resolvedModel: tracker.resolvedModel,
      latencyMs: tracker.latencyMs,
      callCount: tracker.callCount,
      usage: {
        inputTokens: tracker.inputTokens,
        outputTokens: tracker.outputTokens,
        costUsd: tracker.costUsd,
      },
      stages: tracker.stages,
      decisions: tracker.decisions,
      tailLayoutDecisions: tracker.tailLayoutDecisions,
      refinementDecisions: tracker.refinementDecisions,
    };
  }
  const failedStage =
    tracker.stages.find((s) => s?.ok === false && s.reason === 'auth_error') ||
    (!tracker.stages.some((s) => s?.ok === true)
      ? tracker.stages.find((s) => s?.ok === false)
      : null);
  if (failedStage) {
    return {
      ok: false,
      reason: failedStage.reason || 'jev_error',
      ...(Number.isInteger(failedStage.httpStatus) ? { httpStatus: failedStage.httpStatus } : {}),
      resolvedModel: tracker.resolvedModel,
      latencyMs: tracker.latencyMs,
      callCount: tracker.callCount,
      usage: {
        inputTokens: tracker.inputTokens,
        outputTokens: tracker.outputTokens,
        costUsd: tracker.costUsd,
      },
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
    usage: {
      inputTokens: tracker.inputTokens,
      outputTokens: tracker.outputTokens,
      costUsd: tracker.costUsd,
    },
    stages: tracker.stages,
    decisions: tracker.decisions,
    tailLayoutDecisions: tracker.tailLayoutDecisions,
    refinementDecisions: tracker.refinementDecisions,
  };
}

function hasAuthErrorStage(jev) {
  return Boolean(jev?.stages?.some((s) => s?.ok === false && s.reason === 'auth_error'));
}

function hasSucceededJevStage(jev) {
  return Boolean(jev?.stages?.some((s) => s?.ok === true));
}

function isStateAuthCooldownActive(prev, credHash, nowMs, authVerifiedAt = 0, authVerifiedForCred = false) {
  if (!prev || !credHash) return false;
  if (authVerifiedForCred) return false;
  if (prev.authFailCredHash !== credHash) return false;
  if (!Number.isFinite(prev.authFailCooldownUntil) || nowMs >= prev.authFailCooldownUntil) {
    return false;
  }
  if (
    Number.isFinite(authVerifiedAt) &&
    authVerifiedAt > 0 &&
    authVerifiedAt > (Number(prev.authFailAt) || 0)
  ) {
    return false;
  }
  return true;
}

function makeOverflowFallbackDecision(hunk) {
  const cands = (Array.isArray(hunk?.candidates) ? hunk.candidates : []).filter(
    (c) => c && typeof c.text === 'string' && c.text.trim().length > 0
  );
  const l0 = cands.find((c) => c.level === 'L0_line') || null;
  const l1 = cands.find((c) => c.level === 'L1_paragraph') || null;
  const l2 = cands.find((c) => c.level === 'L2_section') || null;
  const isWithin = (inner, outer) =>
    Number.isInteger(inner?.start) &&
    Number.isInteger(inner?.end) &&
    Number.isInteger(outer?.start) &&
    Number.isInteger(outer?.end) &&
    inner.start >= outer.start &&
    inner.end <= outer.end;
  const l1CrossesHeading = Boolean(
    l1 && l0 && /\n#{1,4}\s+/.test(l1.text) && !/\n#{1,4}\s+/.test(l0.text)
  );
  const l1WithinSection = Boolean(l1 && (!l2 || isWithin(l1, l2)) && !l1CrossesHeading);
  const sizeAnchor = l0 || (l2 && l1 && l2.text.length < l1.text.length ? l2 : null);
  let boundaryLevel;
  if (
    l1 &&
    l1WithinSection &&
    estimateTokens(l1.text) <= 250 &&
    (!sizeAnchor || l1.text.length <= sizeAnchor.text.length * 3)
  ) {
    boundaryLevel = 'L1_paragraph';
  } else if (l0) {
    boundaryLevel = 'L0_line';
  } else if (l2 && (!l1 || !l1WithinSection || l2.text.length <= l1.text.length)) {
    boundaryLevel = 'L2_section';
  } else if (l1) {
    boundaryLevel = 'L1_paragraph';
  } else if (l2) {
    boundaryLevel = 'L2_section';
  } else {
    boundaryLevel = cands[0]?.level || 'L4_message';
  }
  return {
    hunkId: hunk?.id || 'overflow',
    action: 'relocate_to_tail',
    actionConfidence: 0.5,
    lowActionConfidenceFallback: true,
    overflowFallback: true,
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

function collectKnownTurnFingerprints(rawMessages, chatMessageIds, chatMeta, prevKnown = null) {
  const next = prevKnown && typeof prevKnown === 'object' ? { ...prevKnown } : {};
  const liveIds =
    chatMeta?.allChatIds instanceof Set && chatMeta.allChatIds.size > 0
      ? chatMeta.allChatIds
      : chatMessageIds instanceof Set && chatMessageIds.size > 0
        ? chatMessageIds
        : null;
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const id = getTurnMessageId(m, i);
    if (id && !id.startsWith('idx:') && !id.startsWith('anon:') && (!liveIds || liveIds.has(id))) {
      next[id] = messageFingerprint(m);
    }
  }
  const keys = Object.keys(next);
  if (keys.length > 128) {
    for (let i = 0; i < keys.length - 128; i++) {
      delete next[keys[i]];
    }
  }
  return next;
}

function updateLedgerTurnRawPositions(ledger, prevRawMessages, currRawMessages, growingShiftBoundary) {
  if (!ledger || !Array.isArray(ledger.turns) || ledger.turns.length === 0) return;
  const currById = new Map();
  const currList = Array.isArray(currRawMessages) ? currRawMessages : [];
  for (let i = 0; i < currList.length; i++) {
    const id = getTurnMessageId(currList[i], i);
    if (id && !id.startsWith('idx:') && !id.startsWith('anon:') && !currById.has(id)) {
      currById.set(id, i);
    }
  }
  const prevById = new Map();
  const prevList = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  for (let i = 0; i < prevList.length; i++) {
    const id = getTurnMessageId(prevList[i], i);
    if (id && !id.startsWith('idx:') && !id.startsWith('anon:') && !prevById.has(id)) {
      prevById.set(id, i);
    }
  }
  for (const t of ledger.turns) {
    if (!t || !t.id) continue;
    if (currById.has(t.id)) {
      const idx = currById.get(t.id);
      t.rawIndex = idx;
      if (!t.sourceFp && currList[idx]) {
        t.sourceFp = messageFingerprint(currList[idx]);
      }
    } else if (growingShiftBoundary && describeIdKind(t.id) === 'memo') {
      const prevIdx = prevById.has(t.id)
        ? prevById.get(t.id)
        : Number.isInteger(t.rawIndex)
          ? t.rawIndex
          : -1;
      if (prevIdx >= 0) {
        t.rawIndex = prevIdx + growingShiftBoundary.shift;
      }
    }
  }
}

function firstNonTagLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (/^<[a-zA-Z][\w:-]*(?:\s[^>]*)?>$/.test(trimmed)) continue;
    if (/^<\/[a-zA-Z][\w:-]*>$/.test(trimmed)) continue;
    return trimmed;
  }
  return '';
}

function firstFieldLabel(line) {
  const lbl = extractConflictLabel(line);
  return lbl ? lbl.toLowerCase() : '';
}

function extractSectionAttributionHeader(origText, chosenText) {
  const lines = String(origText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let i = 0;
  if (i < lines.length && /^<[a-zA-Z][\w:-]*(?:\s[^>]*)?>$/.test(lines[i])) {
    i += 1;
  }
  const hdr = lines[i] || '';
  const nextLine = lines[i + 1] || '';
  if (!hdr || hdr.length < 2 || hdr.length > 120) return null;
  if (/^<\/[^>]+>$/.test(hdr)) return null;
  if (typeof chosenText === 'string' && chosenText.includes(hdr)) return null;

  if (/^#{1,6}\s+\S/.test(hdr)) return hdr;
  if (/^(?:\[[^\]\n]{1,80}\]|\*\*[^*\n]{1,80}\*\*)\s*$/.test(hdr)) return hdr;

  const kv = /^([^:\r\n：=]{1,48})(?:[:：]\s*|\s*=\s*)\S/u.exec(hdr);
  if (kv) {
    const keyPart = kv[1].trim();
    const chosenFirstKey = firstFieldLabel(firstNonTagLine(chosenText));
    if (chosenFirstKey && chosenFirstKey === keyPart.toLowerCase()) return null;
    if (nextLine) {
      const stripNum = (s) => s.replace(/\d+/g, '#').trim().toLowerCase();
      const hdrKeyNorm = stripNum(keyPart);
      const nextKv = /^([^:\r\n：=]{1,48})(?:[:：]\s*|\s*=\s*)\S/u.exec(nextLine);
      if (nextKv && stripNum(nextKv[1]) === hdrKeyNorm) return null;
    }
    return hdr;
  }
  return null;
}

function resolveEnclosingStructuralCandidates(entry, cand, origCand = null) {
  const tStart = Number.isInteger(cand?.start)
    ? cand.start
    : Number.isInteger(entry?.hunk?.afterStart)
      ? entry.hunk.afterStart
      : null;
  const tEnd = Number.isInteger(cand?.end)
    ? cand.end
    : Number.isInteger(entry?.hunk?.afterEnd)
      ? entry.hunk.afterEnd
      : null;
  const hasSpan = tStart !== null && tEnd !== null;
  const pool = [
    cand,
    origCand,
    ...(Array.isArray(entry?.hunk?.candidates) ? entry.hunk.candidates : []),
  ];
  let sectionCand = null;
  let bestSecWidth = Infinity;
  for (const c of pool) {
    if (
      !c ||
      c.level !== 'L2_section' ||
      typeof c.text !== 'string' ||
      !c.text.trim() ||
      !Number.isInteger(c.start) ||
      !Number.isInteger(c.end)
    ) {
      continue;
    }
    if (hasSpan && (c.start > tStart || c.end < tEnd)) continue;
    const width = c.end - c.start;
    if (width < bestSecWidth) {
      sectionCand = c;
      bestSecWidth = width;
    }
  }
  let parentCand = null;
  let bestParentWidth = Infinity;
  for (const c of pool) {
    if (
      !c ||
      c.level !== 'L3_parent' ||
      typeof c.text !== 'string' ||
      !c.text.trim() ||
      !Number.isInteger(c.start) ||
      !Number.isInteger(c.end)
    ) {
      continue;
    }
    if (hasSpan && (c.start > tStart || c.end < tEnd)) continue;
    const width = c.end - c.start;
    if (sectionCand) {
      if (
        c.start > sectionCand.start ||
        c.end < sectionCand.end ||
        width <= sectionCand.end - sectionCand.start
      ) {
        continue;
      }
    }
    if (width < bestParentWidth) {
      parentCand = c;
      bestParentWidth = width;
    }
  }
  return { sectionCand, parentCand };
}

function resolveEnclosingSectionCandidate(entry, cand, origCand = null) {
  return resolveEnclosingStructuralCandidates(entry, cand, origCand).sectionCand;
}

function resolveHunkMessageContent(entry, rawList, origCand = null, frozenTailSlotContents = null) {
  const msgIdx = entry?.hunk?.messageIndex;
  if (entry?.hunk?.isFrozenTailSlot) {
    const neg = Number.isInteger(entry.hunk.tailNegOffset)
      ? entry.hunk.tailNegOffset
      : Number.isInteger(msgIdx) && msgIdx < 0
        ? -msgIdx
        : null;
    if (
      neg !== null &&
      frozenTailSlotContents instanceof Map &&
      frozenTailSlotContents.has(neg)
    ) {
      return frozenTailSlotContents.get(neg);
    }
    if (
      Number.isInteger(msgIdx) &&
      msgIdx >= 0 &&
      Array.isArray(rawList) &&
      msgIdx < rawList.length &&
      typeof rawList[msgIdx]?.content === 'string'
    ) {
      return rawList[msgIdx].content;
    }
  } else if (
    Number.isInteger(msgIdx) &&
    msgIdx >= 0 &&
    Array.isArray(rawList) &&
    msgIdx < rawList.length &&
    typeof rawList[msgIdx]?.content === 'string'
  ) {
    return rawList[msgIdx].content;
  }
  if (origCand?.level === 'L4_message' && typeof origCand.text === 'string' && origCand.text) {
    return origCand.text;
  }
  const l4 = Array.isArray(entry?.hunk?.candidates)
    ? entry.hunk.candidates.find(
        (c) => c && c.level === 'L4_message' && typeof c.text === 'string' && c.text
      )
    : null;
  return l4 ? l4.text : '';
}

function collectChangedLineInfo(entry) {
  const lines = new Set();
  const fields = new Set();
  for (const rawLine of String(entry?.hunk?.afterText || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^<[a-zA-Z][\w:-]*(?:\s[^>]*)?>$/.test(trimmed)) continue;
    if (/^<\/[a-zA-Z][\w:-]*>$/.test(trimmed)) continue;
    lines.add(trimmed);
    const lbl = firstFieldLabel(trimmed);
    if (lbl) fields.add(lbl);
  }
  return { lines, fields };
}

function isDisqualifiedAttributionHeader(hdr, changedInfo) {
  const trimmed = String(hdr || '').trim();
  if (!trimmed) return true;
  if (!changedInfo) return false;
  if (changedInfo.lines.has(trimmed)) return true;
  const lbl = firstFieldLabel(trimmed);
  if (lbl && changedInfo.fields.has(lbl)) return true;
  return false;
}

function isSingleOwnerParentCandidate(parentCand, sectionCand, msgContent, changedFields) {
  if (!parentCand || !sectionCand) return false;
  const parentHdr = extractSectionAttributionHeader(parentCand.text, '');
  if (!parentHdr) return false;
  const outsideParent = getOutsideSectionText(msgContent, parentCand);
  if (outsideParent && hasTrimmedLine(outsideParent, parentHdr)) return false;

  let parentSiblings = '';
  if (
    msgContent &&
    Number.isInteger(parentCand.start) &&
    Number.isInteger(parentCand.end) &&
    Number.isInteger(sectionCand.start) &&
    Number.isInteger(sectionCand.end) &&
    parentCand.start >= 0 &&
    parentCand.end <= msgContent.length &&
    parentCand.start <= sectionCand.start &&
    sectionCand.end <= parentCand.end &&
    msgContent.slice(parentCand.start, parentCand.end).trim() === parentCand.text
  ) {
    parentSiblings = `${msgContent.slice(parentCand.start, sectionCand.start)}\n${msgContent.slice(sectionCand.end, parentCand.end)}`;
  } else {
    parentSiblings = getOutsideSectionText(parentCand.text, sectionCand);
  }
  if (!parentSiblings) return false;

  const secHdr = extractSectionAttributionHeader(sectionCand.text, '');
  if (secHdr && hasTrimmedLine(parentSiblings, secHdr)) return false;

  if (sectionCand.enclosingTag) {
    const tagName = sectionCand.enclosingTag.replace(/^[<\s]+|[>\s]+$/g, '').split(/\s+/)[0];
    if (tagName) {
      const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`<${escaped}(?:\\s[^>]*)?>`, 'i').test(parentSiblings)) return false;
    }
  }

  if (sectionCand.enclosingHeading) {
    const parentLines = String(parentCand.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const parentOwnFirstHeading =
      parentLines.find((l) => /^#{1,6}\s+\S/.test(l)) || '';
    const secFirstHeading = String(sectionCand.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^(#{1,6})\s+\S/.test(l));
    const secDepth = secFirstHeading ? /^(#{1,6})\s/.exec(secFirstHeading)[1].length : 6;
    const maxForbiddenDepth = parentCand.enclosingHeading ? secDepth - 1 : secDepth;
    for (const rawLine of parentSiblings.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      const hm = /^(#{1,6})\s+\S/.exec(trimmed);
      if (hm && hm[1].length <= maxForbiddenDepth && trimmed !== parentOwnFirstHeading) {
        return false;
      }
    }
  }

  if (changedFields && changedFields.size > 0) {
    for (const f of changedFields) {
      if (hasFieldLabelLine(parentSiblings, f)) return false;
    }
  }

  if (parentCand.enclosingTag && !parentCand.enclosingHeading && sectionCand.text) {
    const pos = parentCand.text.indexOf(sectionCand.text);
    if (pos > 0) {
      const beforeSec = parentCand.text.slice(0, pos);
      if (/<\/[a-zA-Z][\w:-]*>/.test(beforeSec)) return false;
    }
  }

  return true;
}

function resolveVerifiedAttributionHeader(
  entry,
  cand,
  origCand,
  rawList,
  frozenTailSlotContents = null
) {
  const { sectionCand, parentCand } = resolveEnclosingStructuralCandidates(entry, cand, origCand);
  const msgContent = resolveHunkMessageContent(entry, rawList, origCand, frozenTailSlotContents);
  const changedInfo = collectChangedLineInfo(entry);
  if (!sectionCand) {
    return {
      header: null,
      sourceCand: null,
      sectionCand: null,
      parentCand,
      outside: '',
      fromParent: false,
      changedInfo,
    };
  }
  const secHdr = extractSectionAttributionHeader(sectionCand.text, '');
  const outsideSec = getOutsideSectionText(msgContent, sectionCand);
  if (
    secHdr &&
    !isDisqualifiedAttributionHeader(secHdr, changedInfo) &&
    (!outsideSec || !hasTrimmedLine(outsideSec, secHdr))
  ) {
    return {
      header: secHdr,
      sourceCand: sectionCand,
      sectionCand,
      parentCand,
      outside: outsideSec,
      fromParent: false,
      changedInfo,
    };
  }
  if (
    parentCand &&
    isSingleOwnerParentCandidate(parentCand, sectionCand, msgContent, changedInfo.fields)
  ) {
    const parentHdr = extractSectionAttributionHeader(parentCand.text, '');
    if (parentHdr && !isDisqualifiedAttributionHeader(parentHdr, changedInfo)) {
      return {
        header: parentHdr,
        sourceCand: parentCand,
        sectionCand,
        parentCand,
        outside: getOutsideSectionText(msgContent, parentCand),
        fromParent: true,
        changedInfo,
      };
    }
  }
  return {
    header: null,
    sourceCand: null,
    sectionCand,
    parentCand,
    outside: outsideSec,
    fromParent: false,
    changedInfo,
  };
}

function getOutsideSectionText(msgContent, sectionCand) {
  if (!msgContent || !sectionCand) return '';
  if (
    Number.isInteger(sectionCand.start) &&
    Number.isInteger(sectionCand.end) &&
    sectionCand.start >= 0 &&
    sectionCand.end <= msgContent.length &&
    msgContent.slice(sectionCand.start, sectionCand.end).trim() === sectionCand.text
  ) {
    return `${msgContent.slice(0, sectionCand.start)}\n${msgContent.slice(sectionCand.end)}`;
  }
  if (sectionCand.text) {
    const pos = msgContent.indexOf(sectionCand.text);
    if (pos >= 0) {
      return `${msgContent.slice(0, pos)}\n${msgContent.slice(pos + sectionCand.text.length)}`;
    }
  }
  return '';
}

function hasTrimmedLine(text, target) {
  const needle = String(target || '').trim();
  if (!needle) return false;
  return String(text || '')
    .split(/\r?\n/)
    .some((l) => l.trim() === needle);
}

function hasFieldLabelLine(text, targetField) {
  const needle = String(targetField || '').toLowerCase();
  if (!needle) return false;
  return String(text || '')
    .split(/\r?\n/)
    .some((l) => firstFieldLabel(l) === needle);
}

function countFieldLabelLines(text, targetField) {
  const needle = String(targetField || '').toLowerCase();
  if (!needle) return 0;
  let count = 0;
  for (const l of String(text || '').split(/\r?\n/)) {
    if (firstFieldLabel(l) === needle) count += 1;
  }
  return count;
}

function collectTightenedChangedFields(entry, text) {
  const fields = new Set(collectChangedLineInfo(entry).fields);
  for (const l of String(text || '').split(/\r?\n/)) {
    const lbl = firstFieldLabel(l);
    if (lbl) fields.add(lbl);
  }
  return fields;
}

function isDistinctSectionPair(aEntry, aOrigCand, bEntry, bOrigCand) {
  const aSec =
    resolveEnclosingSectionCandidate(aEntry, aEntry?.selectedCandidate, aOrigCand) || aOrigCand;
  const bSec =
    resolveEnclosingSectionCandidate(bEntry, bEntry?.selectedCandidate, bOrigCand) || bOrigCand;
  const sa = aSec?.sectionIndex ?? aEntry?.hunk?.hints?.sectionIndex;
  const sb = bSec?.sectionIndex ?? bEntry?.hunk?.hints?.sectionIndex;
  if (Number.isInteger(sa) && Number.isInteger(sb) && sa !== sb) return true;
  if (
    aSec &&
    bSec &&
    Number.isInteger(aSec.start) &&
    Number.isInteger(aSec.end) &&
    Number.isInteger(bSec.start) &&
    Number.isInteger(bSec.end)
  ) {
    return aSec.end <= bSec.start || bSec.end <= aSec.start;
  }
  return false;
}

function isMultiSectionEntry(
  entry,
  activeIndices,
  resolvedEntries,
  rawList,
  origCand = null,
  frozenTailSlotContents = null
) {
  const sectionCand = resolveEnclosingSectionCandidate(entry, entry?.selectedCandidate, origCand);
  if (
    [
      sectionCand?.sectionIndex,
      entry?.hunk?.hints?.sectionIndex,
      entry?.selectedCandidate?.sectionIndex,
      origCand?.sectionIndex,
    ].some((s) => Number.isInteger(s) && s > 0)
  ) {
    return true;
  }
  const msgContent = resolveHunkMessageContent(entry, rawList, origCand, frozenTailSlotContents);
  if (msgContent) {
    const tag =
      sectionCand?.enclosingTag ||
      entry?.hunk?.hints?.enclosingTag ||
      entry?.selectedCandidate?.enclosingTag ||
      origCand?.enclosingTag ||
      '';
    if (tag) {
      const tagName = tag.replace(/^[<\s]+|[>\s]+$/g, '').split(/\s+/)[0];
      if (tagName) {
        const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matches = msgContent.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>`, 'gi'));
        if (matches && matches.length >= 2) return true;
      }
    }
    const heading =
      sectionCand?.enclosingHeading ||
      entry?.hunk?.hints?.enclosingHeading ||
      entry?.selectedCandidate?.enclosingHeading ||
      origCand?.enclosingHeading ||
      '';
    if (heading) {
      const hdMatches = msgContent.match(/^#{1,6}\s+\S/gm);
      if (hdMatches && hdMatches.length >= 2) return true;
    }
  }
  if (Array.isArray(activeIndices) && Array.isArray(resolvedEntries)) {
    const msgIdx = entry?.hunk?.messageIndex;
    const origin = extractSectionOriginFromHunk(entry.hunk, entry.selectedCandidate);
    for (const idx of activeIndices) {
      const other = resolvedEntries[idx];
      if (!other || other === entry || other.hunk?.messageIndex !== msgIdx) continue;
      const otherOrigin = extractSectionOriginFromHunk(other.hunk, other.selectedCandidate);
      if (
        origin &&
        otherOrigin === origin &&
        isDistinctSectionPair(entry, origCand, other, other.selectedCandidate)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isTightenedDeltaSafe(
  origDelta,
  candDelta,
  resolvedEntries,
  priorLatestByKey,
  saved = null,
  rawList = null,
  frozenTailSlotContents = null
) {
  const origCollisionSet = new Set(origDelta.keyCollisionIndices || []);
  for (const idx of candDelta.keyCollisionIndices || []) {
    if (!origCollisionSet.has(idx)) return false;
  }
  for (const idx of origDelta.emittedByEntryIdx.keys()) {
    if (!candDelta.emittedByEntryIdx.has(idx) && !candDelta.coveredByEntryIdx.has(idx)) {
      return false;
    }
  }
  for (const idx of origDelta.coveredByEntryIdx) {
    if (!candDelta.emittedByEntryIdx.has(idx) && !candDelta.coveredByEntryIdx.has(idx)) {
      return false;
    }
  }
  for (const [idx, candItem] of candDelta.emittedByEntryIdx.entries()) {
    if (candItem.mode !== 'update' || !candItem.replaces) continue;
    const origItem = origDelta.emittedByEntryIdx.get(idx);
    if (origItem && origItem.key === candItem.key && origItem.replaces === candItem.replaces) {
      continue;
    }
    const prior = priorLatestByKey.get(candItem.key);
    const priorText = typeof prior?.text === 'string' ? prior.text.trim() : '';
    const beforeText = String(resolvedEntries[idx]?.hunk?.beforeText || '').trim();
    if (!priorText || !beforeText) return false;
    if (!priorText.includes(beforeText) && !beforeText.includes(priorText)) return false;
  }
  if (saved && saved.size > 0) {
    const groups = new Map();
    for (const idx of candDelta.emittedByEntryIdx.keys()) {
      const entry = resolvedEntries[idx];
      if (!entry) continue;
      const origin =
        buildSourceLabel(
          entry.labelHunk ?? entry.hunk,
          entry.decision,
          entry.selectedCandidate
        ).plainOrigin || '';
      const groupKey = `${entry.hunk?.messageIndex ?? -1}\0${origin}`;
      let list = groups.get(groupKey);
      if (!list) {
        list = [];
        groups.set(groupKey, list);
      }
      const origRec = saved.get(entry) || null;
      list.push({
        entry,
        text: entry.blockText || '',
        tightened: Boolean(origRec),
        origCand: origRec?.selectedCandidate ?? entry.selectedCandidate,
        origText: origRec?.blockText ?? entry.blockText,
        chosenText: entry.selectedCandidate?.text ?? entry.blockText ?? '',
      });
    }
    for (const group of groups.values()) {
      if (!group.some((g) => g.tightened)) continue;
      for (const a of group) {
        if (!a.tightened) continue;
        const cand = a.entry.selectedCandidate;
        const multiSection = isMultiSectionEntry(
          a.entry,
          candDelta.activeEntryIndices,
          resolvedEntries,
          rawList,
          a.origCand,
          frozenTailSlotContents
        );
        const msgContent = resolveHunkMessageContent(
          a.entry,
          rawList,
          a.origCand,
          frozenTailSlotContents
        );
        const changedFields = collectTightenedChangedFields(a.entry, a.text);
        if (multiSection) {
          const attr = resolveVerifiedAttributionHeader(
            a.entry,
            cand,
            a.origCand,
            rawList,
            frozenTailSlotContents
          );
          if (
            attr.sectionCand?.text &&
            [...changedFields].some((f) => countFieldLabelLines(attr.sectionCand.text, f) >= 2)
          ) {
            return false;
          }
          const origSpannedMulti =
            a.origCand?.level === 'L4_message' || a.origCand?.level === 'L3_parent';
          const outsideForField = attr.sectionCand
            ? getOutsideSectionText(msgContent, attr.sectionCand)
            : '';
          const hasCrossSectionSameField = Boolean(
            outsideForField && [...changedFields].some((f) => hasFieldLabelLine(outsideForField, f))
          );
          const needsAttribution =
            cand?.level !== 'L2_section'
              ? origSpannedMulti || hasCrossSectionSameField
              : Boolean(origSpannedMulti && hasCrossSectionSameField);
          if (needsAttribution) {
            if (!attr.sectionCand || !attr.header || !a.text.includes(attr.header)) return false;
          }
        } else if (cand?.level !== a.origCand?.level) {
          const scopeText = msgContent || a.origCand?.text || '';
          const repeatedFields = [...changedFields].filter(
            (f) => scopeText && countFieldLabelLines(scopeText, f) >= 2
          );
          if (repeatedFields.length > 0) {
            const attr = resolveVerifiedAttributionHeader(
              a.entry,
              cand,
              a.origCand,
              rawList,
              frozenTailSlotContents
            );
            if (
              !attr.header ||
              !a.text.includes(attr.header) ||
              !attr.sectionCand?.text ||
              repeatedFields.some((f) => countFieldLabelLines(attr.sectionCand.text, f) >= 2)
            ) {
              return false;
            }
          }
        }
        if (group.length < 2) continue;
        const aLine = firstNonTagLine(a.text);
        const aField =
          firstFieldLabel(firstNonTagLine(a.entry.hunk?.afterText || '')) ||
          firstFieldLabel(aLine);
        if (!aField) continue;
        const aChosenLine = firstNonTagLine(a.chosenText);
        const aOrigHdr = resolveVerifiedAttributionHeader(
          a.entry,
          a.entry.selectedCandidate,
          a.origCand,
          rawList,
          frozenTailSlotContents
        ).header;
        for (const b of group) {
          if (a === b || !isDistinctSectionPair(a.entry, a.origCand, b.entry, b.origCand)) continue;
          const bLine = firstNonTagLine(b.text);
          const bField =
            firstFieldLabel(firstNonTagLine(b.entry.hunk?.afterText || '')) ||
            firstFieldLabel(bLine);
          if (bField && bField === aField) {
            const bOrigHdr = resolveVerifiedAttributionHeader(
              b.entry,
              b.entry.selectedCandidate,
              b.origCand,
              rawList,
              frozenTailSlotContents
            ).header;
            const aHasPreservedOrigHdr = Boolean(
              aOrigHdr &&
                a.text.includes(aOrigHdr) &&
                aOrigHdr !== bOrigHdr &&
                !b.text.includes(aOrigHdr)
            );
            const preservedDistinctHeader =
              aHasPreservedOrigHdr || (aLine !== bLine && aLine !== aChosenLine);
            if (!preservedDistinctHeader) return false;
          }
        }
      }
    }
  }
  return true;
}

const MIN_EPOCH_CONTENT_REF_TOKENS = 42;

function buildTurnItemsFromResolvedEntries(
  resolvedEntries,
  priorLatestByKey,
  carriedEvictedItems,
  turnLabel,
  priorActiveByContentHash = null,
  baselineRefs = [],
  priorConflictState = null
) {
  const selectedSpansByMsg = new Map();
  const seenKeysThisTurn = new Map();
  const seenRefLabelsThisTurn = new Set();
  const turnItems = [];
  const activeEntryIndices = [];
  const deltaTokByNeg = new Map();
  const emittedByEntryIdx = new Map();
  const coveredByEntryIdx = new Set();
  const keyCollisionIndices = [];
  let seq = 0;

  const hasNewerConflict = (
    priorInfo,
    blockText,
    sectionOrigin,
    blockKey,
    baseKey,
    unlabeledLines,
    ancestorOrigins
  ) => {
    if (!priorConflictState || !Number.isFinite(priorInfo?.order)) return false;
    if (REMOVAL_KEY_RE.test(blockKey) || isRollingContentKey(blockKey)) return false;
    if (baseKey && blockKey !== baseKey) {
      if ((priorConflictState.latestKeyOrder.get(baseKey) ?? -1) > priorInfo.order) {
        return true;
      }
    }
    const isNewerHit = (hit) =>
      Boolean(hit && hit.order > priorInfo.order && hit.contentLabel !== priorInfo.contentLabel);
    const msgKey = extractMsgKeyFromBlockKey(blockKey);
    for (const lbl of extractConflictLabelsInText(blockText)) {
      if (sectionOrigin) {
        if (
          isNewerHit(
            priorConflictState.latestFieldOrderByMsgSection.get(
              `${msgKey}\0${sectionOrigin}\0${lbl}`
            )
          ) ||
          isNewerHit(priorConflictState.latestFieldOrderByMsgSection.get(`${msgKey}\0\0${lbl}`)) ||
          isNewerHit(
            priorConflictState.latestFieldOrderByMsgDescendant?.get(
              `${msgKey}\0${sectionOrigin}\0${lbl}`
            )
          )
        ) {
          return true;
        }
        for (const anc of ancestorOrigins || []) {
          if (
            isNewerHit(
              priorConflictState.latestFieldOrderByMsgSection.get(`${msgKey}\0${anc}\0${lbl}`)
            )
          ) {
            return true;
          }
        }
      } else if (
        isNewerHit(priorConflictState.latestFieldOrderByMsgAny.get(`${msgKey}\0${lbl}`))
      ) {
        return true;
      }
    }
    for (const li of unlabeledLines) {
      if (
        isNewerHit(priorConflictState.latestUnlabeledLineOrderByMsg.get(`${msgKey}\0${li}`))
      ) {
        return true;
      }
    }
    return false;
  };

  const firstPosByMsg = new Map();
  const visitOrder = [];
  for (let i = 0; i < resolvedEntries.length; i++) {
    const entry = resolvedEntries[i];
    if (entry?.hunk && !firstPosByMsg.has(entry.hunk.messageIndex)) {
      firstPosByMsg.set(entry.hunk.messageIndex, i);
    }
    visitOrder.push(i);
  }
  visitOrder.sort((ia, ib) => {
    const a = resolvedEntries[ia];
    const b = resolvedEntries[ib];
    const aMsgPos = a?.hunk ? firstPosByMsg.get(a.hunk.messageIndex) ?? ia : ia;
    const bMsgPos = b?.hunk ? firstPosByMsg.get(b.hunk.messageIndex) ?? ib : ib;
    if (aMsgPos !== bMsgPos) return aMsgPos - bMsgPos;
    return (b?.spanWidth ?? 0) - (a?.spanWidth ?? 0) || (a?.origOrder ?? ia) - (b?.origOrder ?? ib);
  });

  for (const idx of visitOrder) {
    const entry = resolvedEntries[idx];
    if (!entry || entry.droppedByRefinement) continue;
    const { hunk, decision, selectedCandidate, blockText } = entry;
    if (!blockText) continue;

    // Deduplicate identical or strictly contained character spans within the same message.
    // Compact combined candidates never register covering spans, and are only considered
    // covered when an already-selected contiguous span demonstrably contains every line.
    if (selectedCandidate) {
      const existingSpans = selectedSpansByMsg.get(hunk.messageIndex) || [];
      let covered = false;
      if (!selectedCandidate.compactCombined) {
        covered = existingSpans.some(
          (sp) => sp.start <= selectedCandidate.start && selectedCandidate.end <= sp.end
        );
      } else {
        const compactLines = String(selectedCandidate.text || '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        if (compactLines.length > 0) {
          covered = existingSpans.some(
            (sp) =>
              sp.start <= selectedCandidate.start &&
              selectedCandidate.end <= sp.end &&
              typeof sp.text === 'string' &&
              compactLines.every((line) => sp.text.includes(line))
          );
        }
      }
      if (covered) {
        coveredByEntryIdx.add(idx);
        continue;
      }
    }

    const contentHash = hashText(blockText);
    let coveredEntries = null;
    if (
      decision.overflowFallback &&
      selectedCandidate?.level === 'L1_paragraph' &&
      !selectedCandidate.compactCombined
    ) {
      const matched = resolvedEntries.filter((other) => {
        if (!other || other.droppedByRefinement || !other.blockText) return false;
        if (other.hunk.messageIndex !== hunk.messageIndex || !other.selectedCandidate) return false;
        if (
          other.selectedCandidate.start < selectedCandidate.start ||
          other.selectedCandidate.end > selectedCandidate.end
        ) {
          return false;
        }
        if (other.selectedCandidate.compactCombined) {
          const compactLines = String(other.selectedCandidate.text || '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);
          return (
            compactLines.length > 0 &&
            typeof selectedCandidate.text === 'string' &&
            compactLines.every((line) => selectedCandidate.text.includes(line))
          );
        }
        return true;
      });
      if (matched.length >= 2) {
        const getL0Start = (e) => {
          const l0 = Array.isArray(e.hunk?.candidates)
            ? e.hunk.candidates.find(
                (c) =>
                  c.level === 'L0_line' &&
                  typeof c.text === 'string' &&
                  c.start >= selectedCandidate.start &&
                  c.end <= selectedCandidate.end
              )
            : null;
          return l0 ? l0.start : e.selectedCandidate.start;
        };
        matched.sort((a, b) => getL0Start(a) - getL0Start(b) || a.origOrder - b.origOrder);
        coveredEntries = matched;
      }
    }
    let blockKey = buildBlockKey(hunk, decision, selectedCandidate, coveredEntries);
    if (seenKeysThisTurn.has(blockKey)) {
      if (
        seenKeysThisTurn.get(blockKey) !== contentHash &&
        hunk.isFrozenTailSlot &&
        (hunk.changeKind === 'added' || decision.sourceCategory === 'memory_summary')
      ) {
        blockKey = `${blockKey}:full:${contentHash}`;
      }
      if (seenKeysThisTurn.has(blockKey)) {
        keyCollisionIndices.push(idx);
        continue;
      }
    }
    seenKeysThisTurn.set(blockKey, contentHash);
    if (selectedCandidate && !selectedCandidate.compactCombined) {
      const existingSpans = selectedSpansByMsg.get(hunk.messageIndex) || [];
      existingSpans.push({
        start: selectedCandidate.start,
        end: selectedCandidate.end,
        text: selectedCandidate.text,
      });
      selectedSpansByMsg.set(hunk.messageIndex, existingSpans);
    }

    const blockTokens = estimateTokens(blockText);
    const displayHunk = entry.labelHunk ?? hunk;
    const { fullLabel, shortLabel, plainOrigin } = buildSourceLabel(displayHunk, decision, selectedCandidate);
    const sectionOrigin = extractSectionOriginFromHunk(displayHunk, selectedCandidate);
    const prior = priorLatestByKey.get(blockKey);
    const activeByHash =
      !prior && blockTokens >= MIN_EPOCH_CONTENT_REF_TOKENS && priorActiveByContentHash
        ? priorActiveByContentHash.get(`${contentHash}\0${sectionOrigin}`)
        : null;
    const baseKey = blockKey.replace(MUTABLE_SUBKEY_RE, '');
    const isMutableTracked = !REMOVAL_KEY_RE.test(blockKey) && !isRollingContentKey(blockKey);
    const unlabeledLines = isMutableTracked ? computeUnlabeledLines(hunk) : [];
    const ancestorOrigins = isMutableTracked
      ? extractAncestorOrigins(displayHunk, sectionOrigin, selectedCandidate)
      : [];

    if (
      prior &&
      prior.hash === contentHash &&
      (prior.sectionOrigin || '') === sectionOrigin &&
      !hasNewerConflict(
        prior,
        blockText,
        sectionOrigin,
        blockKey,
        baseKey,
        unlabeledLines,
        ancestorOrigins
      )
    ) {
      emittedByEntryIdx.set(idx, {
        key: blockKey,
        mode: 'ref',
        contentLabel: prior.contentLabel,
        replaces: undefined,
      });
      if (!seenRefLabelsThisTurn.has(prior.contentLabel)) {
        seenRefLabelsThisTurn.add(prior.contentLabel);
        turnItems.push({
          key: blockKey,
          hash: contentHash,
          textLen: prior.textLen || blockText.length,
          textTokens: prior.textTokens || blockTokens,
          mode: 'ref',
          contentLabel: prior.contentLabel,
          sourceCategory: decision.sourceCategory,
          sourceLabel: fullLabel,
          shortLabel: prior.shortLabel || shortLabel,
          plainOrigin,
          sectionOrigin,
          priority: decision.priorityScore,
          strongOverrideWarning: false,
        });
      }
    } else if (
      activeByHash &&
      !hasNewerConflict(
        activeByHash,
        blockText,
        sectionOrigin,
        blockKey,
        baseKey,
        unlabeledLines,
        ancestorOrigins
      )
    ) {
      emittedByEntryIdx.set(idx, {
        key: activeByHash.key || blockKey,
        mode: 'ref',
        contentLabel: activeByHash.contentLabel,
        replaces: undefined,
      });
      if (!seenRefLabelsThisTurn.has(activeByHash.contentLabel)) {
        seenRefLabelsThisTurn.add(activeByHash.contentLabel);
        turnItems.push({
          key: activeByHash.key || blockKey,
          hash: contentHash,
          textLen: activeByHash.textLen || blockText.length,
          textTokens: activeByHash.textTokens || blockTokens,
          mode: 'ref',
          contentLabel: activeByHash.contentLabel,
          sourceCategory: decision.sourceCategory,
          sourceLabel: fullLabel,
          shortLabel: activeByHash.shortLabel || shortLabel,
          plainOrigin,
          sectionOrigin,
          priority: decision.priorityScore,
          strongOverrideWarning: false,
        });
      }
    } else {
      seq += 1;
      const contentLabel = `T${turnLabel}-${seq}`;
      activeEntryIndices.push(idx);
      emittedByEntryIdx.set(idx, {
        key: blockKey,
        mode: prior ? 'update' : 'full',
        contentLabel,
        replaces: prior ? prior.contentLabel : undefined,
      });
      const neg = hunk.tailNegOffset;
      if (hunk.isFrozenTailSlot && Number.isInteger(neg)) {
        deltaTokByNeg.set(neg, (deltaTokByNeg.get(neg) ?? 0) + blockTokens);
      }
      turnItems.push({
        key: blockKey,
        hash: contentHash,
        textLen: blockText.length,
        textTokens: blockTokens,
        mode: prior ? 'update' : 'full',
        contentLabel,
        ...(prior ? { replaces: prior.contentLabel } : {}),
        sourceCategory: decision.sourceCategory,
        sourceLabel: fullLabel,
        shortLabel,
        plainOrigin,
        sectionOrigin,
        priority: decision.priorityScore,
        strongOverrideWarning: Boolean(decision.strongOverrideWarning),
        ...(unlabeledLines.length > 0 ? { unlabeledLines } : {}),
        ...(ancestorOrigins.length > 0 ? { ancestorOrigins } : {}),
        text: blockText,
      });
    }
  }

  // Carry forward any active items from evicted sliding-window turns that weren't updated this turn.
  for (const carried of carriedEvictedItems) {
    if (seenKeysThisTurn.has(carried.key)) continue;
    seenKeysThisTurn.set(carried.key, carried.hash || '');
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
    seenKeysThisTurn.set(bKey, bref.hash);
    const label = `Baseline-Slot-${bref.slotNeg}`;
    turnItems.push({
      key: bKey,
      hash: bref.hash,
      textLen: Number(bref.chars || 0),
      mode: 'baseline_ref',
      contentLabel: label,
      sourceCategory: 'memory_summary',
      sourceLabel: `기억·요약 · 출처: Post-Slot -${bref.slotNeg}`,
      shortLabel: `"${String(bref.snippet || '').trim()}…"`,
      plainOrigin: `Post-Slot -${bref.slotNeg}`,
      priority: 1,
      strongOverrideWarning: false,
    });
  }

  const deltaText = formatDeltaMarkdown(turnLabel, turnItems);
  const deltaTokens = estimateTokens(deltaText);
  return {
    turnItems,
    deltaText,
    deltaTokens,
    activeEntryIndices,
    deltaTokByNeg,
    emittedByEntryIdx,
    coveredByEntryIdx,
    keyCollisionIndices,
  };
}
function assembleBaselineMessages(state) {
  return [
    ...cloneMessages(state?.frozenSentPrefix || []),
    ...(state?.lastActiveLorebookMsg ? [cloneMessage(state.lastActiveLorebookMsg)] : []),
    ...cloneMessages(state?.lastDeferredTailMessages || []),
    ...cloneMessages(state?.lastPostMessages || []),
  ];
}

function makeTailContext(
  raw,
  chatMessageIds,
  chatMeta,
  active = findActiveTurn(raw, chatMessageIds, chatMeta)
) {
  const activeTurnIndex = Number.isInteger(active?.index) ? active.index : -1;
  return {
    chatMessageIds,
    chatMeta,
    activeTurnIndex,
    chatCount: active?.chatCount || 0,
    activeNeg: activeTurnIndex >= 0 ? raw.length - activeTurnIndex : -1,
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
  tailChurn = null
) {
  detectedPostCount =
    partitionMessages(currRawMessages, chatMessageIds, chatMeta).fixedPostCount ?? detectedPostCount;
  const postOverride =
    Number.isInteger(detectedPostCount) && detectedPostCount > 0 ? detectedPostCount : null;
  const zone = extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, postOverride);
  const activeTurn = findActiveTurn(currRawMessages, chatMessageIds, chatMeta);
  const ctx = makeTailContext(currRawMessages, chatMessageIds, chatMeta, activeTurn);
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
  const applied = applyChurnKeeps(preservedTailPlan, zone.postMessages, tailChurn);
  if (applied.plan) ctx.churnKeepIndices = resolveChurnKeeps(zone.postMessages, applied.tailChurn).indices;
  let tailPlan = null;
  let frozenTailSlots = [];

  const baselineTailPostCount = postOverride || zone.postMessages.length;
  const hasPriorNonSystemChat =
    hasNonSystem(frozenPreChat) || hasNonSystem(zone.chatMessages, effectiveHoist);
  if (
    tailOptEnabled &&
    baselineTailPostCount > 0 &&
    applied.plan &&
    validateTailPlan(applied.plan, currRawMessages, baselineTailPostCount, ctx)
  ) {
    tailPlan = applied.plan;
    const built = buildFrozenTailSlotsFromPlan(tailPlan, currRawMessages, {
      rawPostMessages: zone.postMessages,
      hasPriorNonSystem: hasPriorNonSystemChat,
      ctx,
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
    postCountOverride: postOverride,
    turnSeq: nextTurnSeq(baseHistory),
    nowMs,
  });
  const blueprint = preservedBlueprint
    ? { ...JSON.parse(JSON.stringify(preservedBlueprint)), epochId }
    : createEmptyBlueprint(epochId);

  return {
    scopeKey,
    epochId,
    frozenPreChat,
    frozenSentPrefix,
    preChatPromotionMode: promotionMode,
    hoistSystemPreChat: effectiveHoist,
    tailOptimizationEnabled: Boolean(tailOptEnabled),
    tailPlan,
    ...(Object.keys(applied.tailChurn).length && { tailChurn: applied.tailChurn }),
    ...(applied.demotedCount && { churnDemotedSlots: applied.demotedCount }),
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
    lastRequestAtMs: nowMs,
    growingShiftHistoryStart: null,
    knownTurnFingerprints: collectKnownTurnFingerprints(currRawMessages, chatMessageIds, chatMeta, null),
    beforeLastTurn: null,
    turnHistory: appendTurnHistory(baseHistory, entry),
    blueprint,
    ledger: createEmptyLedger(zone.part.firstChatId, staticHash, epochId),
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
  tailPlanOverride = null
) {
  const keepBlueprint =
    ROUTINE_RESET_REASONS.has(reason) && Boolean(blueprintOverride || prevState?.blueprint);
  let carriedPostCount = 0;
  let carriedTailPlan = null;

  const candidatePost =
    Number.isInteger(detectedPostCountOverride) && detectedPostCountOverride > 0
      ? detectedPostCountOverride
      : Number(prevState?.detectedPostCount || 0);
  if (candidatePost > 0 && Array.isArray(prevState?.lastRawMessages)) {
    carriedPostCount = validateDetectedPostCount(
      prevState.lastRawMessages,
      currRawMessages,
      candidatePost,
      chatMessageIds
    );
  }

  // Carry any structurally validated tailPlan across ALL reset reasons (including
  // `change_ratio_exceeded` and `past_chat_deleted`, except explicit toggle-off) so the new
  // Epoch starts immediately with `#1 system` frozen tail slots and `< 2,049 tok` tail!
  const candidatePlan = tailPlanOverride || prevState?.tailPlan || null;
  const planPostCount =
    carriedPostCount > 0
      ? carriedPostCount
      : extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, null).postMessages.length;
  if (
    tailOptEnabled &&
    reason !== 'tail_optimization_toggled' &&
    planPostCount > 0 &&
    candidatePlan &&
    validateTailPlan(
      candidatePlan,
      currRawMessages,
      planPostCount,
      makeTailContext(currRawMessages, chatMessageIds, chatMeta)
    )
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
    tailOptEnabled && reason !== 'tail_optimization_toggled' ? prevState?.tailChurn : null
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
  chatMeta = null,
  activeUser,
  tailOptEnabled,
  apiKey,
  settings,
  evaluateTailLayoutFn,
  maxJevCalls,
  jevTracker = null,
  jevCallsUsed = 0,
  postBudgetFor = null,
  resetReason = null,
  authCooldownActive = false,
  nowMs = Date.now(),
}) {
  if (
    !baselineState ||
    baselineState.tailPlan ||
    !tailOptEnabled ||
    authCooldownActive ||
    hasAuthErrorStage(jevTracker) ||
    !hasUsableProviderConfig(settings, apiKey) ||
    typeof evaluateTailLayoutFn !== 'function' ||
    jevCallsUsed >= maxJevCalls ||
    !Array.isArray(baselineState.lastPostMessages) ||
    baselineState.lastPostMessages.length === 0
  ) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null };
  }

  const postCount = baselineState.lastPostMessages.length;
  const ctx = makeTailContext(rawList, chatMessageIds, chatMeta, activeUser);
  const analysis = analyzeSingleTurnTailSlots(rawList, postCount, ctx);
  const rawPost = rawList.slice(-postCount);
  ctx.churnKeepIndices = resolveChurnKeeps(rawPost, baselineState.tailChurn).indices;
  excludeChurnKeeps(analysis, rawPost, ctx.churnKeepIndices);
  if (!analysis.candidateSlots.length && ctx.churnKeepIndices.size) {
    const tailPlan = buildTailPlanFromDecisions(analysis, [], postCount, nowMs);
    return { state: { ...baselineState, tailPlan }, jevTracker, jevCallsUsed, keptTailTokens: historyTokens(rawPost) };
  }
  const postBudgetTokens =
    typeof postBudgetFor === 'function'
      ? postBudgetFor(baselineState, activeUser, resetReason)
      : DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS;

  if (
    analysis.candidateSlots.length === 0 ||
    (analysis.candidateEstimatedTokens < BASELINE_TAIL_OPT_MIN_TOKENS &&
      analysis.totalEstimatedTokens <= postBudgetTokens)
  ) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null };
  }

  const tracker = jevTracker || createJevTracker();
  const layoutRes = await evaluateTailLayoutFn({
    candidateSlots: analysis.candidateSlots,
    contextInfo: {
      totalMessages: rawList.length,
      postCount,
      estimatedPostTokens: analysis.totalEstimatedTokens,
      postBudgetTokens,
      activeTurnNegOffset: analysis.activeTurnNegOffset,
      singleTurnBaseline: true,
    },
    apiKey,
    settings,
  });
  const nextCallsUsed = jevCallsUsed + (layoutRes?.callCount || 1);
  recordJevStage(tracker, 'tail_layout', layoutRes, { fatal: false });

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
  const hasPriorNonSystem = hasNonSystem(baselineState.frozenSentPrefix);
  // Use untouched `rawList.slice(-postCount)` so original `role: 'system'` slots match `tailPlan`!
  const built = buildFrozenTailSlotsFromPlan(planned, rawList, {
    rawPostMessages: rawPost,
    hasPriorNonSystem,
    ctx,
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
 */
function changedSlots(a, b, stamp) {
  const key = (list) =>
    JSON.stringify(
      list.flatMap((m, i) => {
        const v = stamp(m);
        return v ? [[i, m.role, m.memo || '', v]] : [];
      })
    );
  return key(a) !== key(b);
}

function hasFrozenMultimodalChange(
  oldList,
  newList,
  prev,
  curr,
  prevState,
  ids,
  slidingTrimStart = -1
) {
  if (changedSlots(oldList.slice(0, prev.chatStart), newList.slice(0, curr.chatStart), multimodalFingerprint)) {
    return true;
  }
  const growth = newList.length - oldList.length;
  let shifted = 0;
  if (growth > 0 && curr.fixedPostCount == null) {
    const prevPost = Number(prevState?.detectedPostCount || 0);
    if (prevPost > 0) {
      shifted = validateDetectedPostCount(oldList, newList, prevPost, ids);
    } else if (!(prevState?.tailPlan?.source !== 'shifted_post' && prevState?.tailPlan?.postCount > 0)) {
      const detected = detectShiftedPostSuffix(oldList, newList, ids).postCount;
      const natural = curr.chatEnd >= 0 ? Math.max(0, newList.length - curr.postChatStart) : 0;
      const canAdopt =
        (prevState?.lastPostMessages?.length || 0) >= detected ||
        ((prevState?.ledger?.turns?.length || 0) === 0 &&
          prevState?.frozenSentPrefix?.length === oldList.length &&
          oldList.length > detected);
      if (detected > natural && canAdopt) shifted = detected;
    }
  }
  const postStart = (list, p) => Math.min(p.postChatStart, list.length - (p.fixedPostCount ?? shifted));
  const start = postStart(oldList, prev);
  const newStart = postStart(newList, curr);
  const moved =
    growth !== 0 &&
    start + growth === newStart &&
    (growth > 0 || slidingTrimStart >= 0);
  for (let i = Math.min(prev.chatStart, curr.chatStart); i < oldList.length; i++) {
    const isMovedPost =
      moved &&
      i >= start &&
      !(prev.hasExplicitMarkers && prev.chatIndices.includes(i)) &&
      i + growth >= 0 &&
      i + growth < newList.length;
    if (!isMovedPost && slidingTrimStart >= 0 && i >= slidingTrimStart && i < start) continue;
    const prevMm = multimodalFingerprint(oldList[i]);
    if (isMovedPost) {
      if (!prevMm && !multimodalFingerprint(newList[i + growth])) continue;
      if (messageFingerprint(oldList[i]) !== messageFingerprint(newList[i + growth])) return true;
    } else {
      if (!prevMm) continue;
      if (prevMm !== multimodalFingerprint(newList[i])) return true;
    }
  }
  return false;
}

function stripPartCacheControlInPlace(content) {
  if (!Array.isArray(content)) return false;
  let changed = false;
  for (const part of content) {
    if (part && typeof part === 'object' && Object.prototype.hasOwnProperty.call(part, 'cache_control')) {
      delete part.cache_control;
      changed = true;
    }
  }
  return changed;
}

function applyCacheMetaFromSource(target, source) {
  let changed = false;
  const srcHasPoint = Boolean(source && source.cachePoint !== undefined);
  if (srcHasPoint) {
    if (target.cachePoint !== source.cachePoint) {
      target.cachePoint = source.cachePoint;
      changed = true;
    }
  } else if (Object.prototype.hasOwnProperty.call(target, 'cachePoint')) {
    delete target.cachePoint;
    changed = true;
  }

  const srcHasCc = Boolean(source && source.cache_control && typeof source.cache_control === 'object');
  if (srcHasCc) {
    const nextCc = JSON.stringify(source.cache_control);
    if (JSON.stringify(target.cache_control ?? null) !== nextCc) {
      target.cache_control = JSON.parse(nextCc);
      changed = true;
    }
  } else if (Object.prototype.hasOwnProperty.call(target, 'cache_control')) {
    delete target.cache_control;
    changed = true;
  }

  if (Array.isArray(target.content)) {
    if (Array.isArray(source?.content) && source.content.length === target.content.length) {
      for (let k = 0; k < target.content.length; k++) {
        const tp = target.content[k];
        const sp = source.content[k];
        if (!tp || typeof tp !== 'object') continue;
        if (sp && typeof sp === 'object' && sp.cache_control && typeof sp.cache_control === 'object') {
          const nextPcc = JSON.stringify(sp.cache_control);
          if (JSON.stringify(tp.cache_control ?? null) !== nextPcc) {
            tp.cache_control = JSON.parse(nextPcc);
            changed = true;
          }
        } else if (Object.prototype.hasOwnProperty.call(tp, 'cache_control')) {
          delete tp.cache_control;
          changed = true;
        }
      }
    } else if (stripPartCacheControlInPlace(target.content)) {
      changed = true;
    }
  }
  return changed;
}

const CHAT_TAIL_LIMIT = 8;

function preservedHiddenIdSet(state) {
  const users = state?.preservedHiddenUsers;
  return users?.length ? new Set(users.map((u) => u.id)) : null;
}

function syncRetainedChatCacheBreakpoints(
  prefix,
  preLen,
  currRawMessages,
  part,
  tailSources,
  hiddenIds = null
) {
  if (!Array.isArray(prefix) || prefix.length <= preLen || !Array.isArray(currRawMessages)) {
    return false;
  }
  const byMemo = new Map();
  const byContent = new Map();
  const pushQ = (map, k, v) => {
    let q = map.get(k);
    if (!q) {
      q = [];
      map.set(k, q);
    }
    q.push(v);
  };
  const contentKey = (m) => {
    if (!m) return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return JSON.stringify(
        m.content.map((p) => {
          if (p && typeof p === 'object' && Object.prototype.hasOwnProperty.call(p, 'cache_control')) {
            const { cache_control: _ignored, ...rest } = p;
            return rest;
          }
          return p;
        })
      );
    }
    return JSON.stringify(m.content ?? '');
  };

  for (let i = part.chatStart; i < currRawMessages.length; i++) {
    const cm = currRawMessages[i];
    if (!cm || isJevcacheSyntheticMessage(cm)) continue;
    const memo = typeof cm.memo === 'string' ? cm.memo.trim() : '';
    if (memo) pushQ(byMemo, memo, cm);
    pushQ(byContent, contentKey(cm), cm);
  }

  const used = new Set();
  const takeUnused = (queue) => {
    while (queue && queue.length > 0) {
      const cand = queue.shift();
      if (!used.has(cand)) {
        used.add(cand);
        return cand;
      }
    }
    return null;
  };

  let changed = false;
  for (let i = Math.max(0, preLen); i < prefix.length; i++) {
    const pm = prefix[i];
    if (!pm || isJevcacheSyntheticMessage(pm)) continue;
    const memo = typeof pm.memo === 'string' ? pm.memo.trim() : '';
    if (memo && hiddenIds?.has(memo)) continue;
    const src = (memo ? takeUnused(byMemo.get(memo)) : null) || takeUnused(byContent.get(contentKey(pm)));
    if (tailSources && i >= prefix.length - CHAT_TAIL_LIMIT) {
      // An inline delta changes anonymous text. Keep this fallback local to diagnostics.
      let source = src;
      if (!source && typeof pm.content === 'string') {
        const at = pm.content.indexOf(`\n\n<${DELTA_TAGS.envelope} `);
        if (at >= 0) source = byContent.get(pm.content.slice(0, at))?.find((m) => !used.has(m));
      }
      tailSources.set(i, source);
    }
    if (applyCacheMetaFromSource(pm, src)) {
      changed = true;
    }
  }
  return changed;
}
async function processRequestTurn(args) {
  const {
    currRawMessages: raw,
    prevScopeState: prev,
    settings: cfg = DEFAULT_SETTINGS,
    chatMessageIds,
    chatMeta = null,
    lorebookEntries = [],
    scopeKey,
    nowMs = Date.now(),
  } = args || {};
  if (!Array.isArray(raw) || raw.length === 0) return processTurnCore(args);

  const ready = hasUsableProviderConfig(cfg, args.apiKey);
  const credHash = ready ? computeAuthCredHash(cfg, args.apiKey) : null;
  const authVerifiedForCred = Boolean(args.authVerifiedForCred);
  const stateCooldownActive = isStateAuthCooldownActive(
    prev,
    credHash,
    nowMs,
    args.authVerifiedAt,
    authVerifiedForCred
  );
  const effectiveAuthCooldown = Boolean(ready && (args.authCooldownActive || stateCooldownActive));
  const buildAuthFailMeta = (freshAuthError) => {
    if (!credHash) return {};
    if (freshAuthError) {
      return {
        authFailAt: nowMs,
        authFailCooldownUntil: nowMs + AUTH_ERROR_COOLDOWN_MS,
        authFailCredHash: credHash,
      };
    }
    if (stateCooldownActive) {
      return {
        authFailAt: prev.authFailAt,
        authFailCooldownUntil: prev.authFailCooldownUntil,
        authFailCredHash: prev.authFailCredHash,
      };
    }
    return {
      authFailAt: nowMs,
      authFailCooldownUntil:
        Number.isFinite(args.authCooldownUntilMs) && args.authCooldownUntilMs > nowMs
          ? args.authCooldownUntilMs
          : nowMs + AUTH_ERROR_COOLDOWN_MS,
      authFailCredHash: credHash,
    };
  };
  const enabled = cfg.dynamicLorebookIsolation !== false && ready;
  const loaded = args.lorebookCatalogLoaded ?? lorebookEntries.length > 0;
  const wasIsolated = prev?.lorebookIsolatedBaseline === true;
  const isolated = enabled && loaded && (lorebookEntries.length > 0 || wasIsolated);

  if (wasIsolated && !ready) {
    return {
      outcome: 'fail_open',
      reason: resolveApiProvider(cfg) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
      messages: cloneMessages(raw),
      nextScopeState: prev,
      prefixPreserved: false,
      jevResult: null,
    };
  }
  if (enabled && wasIsolated && !loaded) {
    return {
      outcome: 'fail_open',
      reason: 'lorebook_catalog_unavailable',
      messages: cloneMessages(raw),
      nextScopeState: prev,
      prefixPreserved: false,
      jevResult: null,
    };
  }
  const catalogDiag = {};
  const ext = extractDynamicLorebooksFromPreChat(raw, isolated ? lorebookEntries : [], {
    chatMessageIds,
    chatMeta,
    diag: catalogDiag,
    scanDiag: catalogDiag,
  });
  const originalHash = rawMessagesHash(raw);
  const view = projectHistory(
    ext.strippedMessages,
    raw,
    prev,
    chatMessageIds,
    chatMeta,
    args.hostContextBudget,
    ready && cfg.historyCutoffEnabled !== false,
    originalHash,
    Boolean(cfg.debugLogging),
    cfg.historyCutoffMinKeepMessages
  );
  const { clean } = view;
  const position = cfg.insertPosition || DEFAULT_SETTINGS.insertPosition;
  const pool = prev?.lorebookPool;
  const lbPool = cfg.debugLogging && isolated ? {} : null;
  let pending;
  function canDefer(target, stateObj) {
    return (
      position === 'before_last_user' &&
      !stateObj.detectedPostCount &&
      target &&
      (target.role === 'user' ||
        (target.role === 'system' &&
          !/^assistant:/i.test(String(target.content).trimStart()) &&
          historyTokens([target]) <= DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS))
    );
  }
  function postBudgetFor(stateObj, active, resetReason) {
    const msg = isolated && transition(stateObj, resetReason).activeLorebookMsg;
    const user = active?.message;
    const defer = msg && canDefer(user, stateObj) && typeof user.content === 'string';
    return Math.max(0, DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS - historyTokens([msg, defer && user]));
  }
  const checkPoolLimitExceeded = (stateObj) =>
    isolated &&
    Boolean(
      stateObj &&
        transition(
          {
            epochId: stateObj.epochId,
            beforeLastTurn: stateObj,
            detectedPostCount: stateObj.detectedPostCount,
          },
          null
        ).poolLimitExceeded
    );
  const lorebookExtraTokFor = (stateObj) => {
    if (!isolated || !stateObj) return 0;
    const tr = transition(
      {
        epochId: stateObj.epochId,
        beforeLastTurn: stateObj,
        detectedPostCount: stateObj.detectedPostCount,
      },
      null
    );
    return historyTokens([tr.activeLorebookMsg, tr.newlyPooledMsg].filter(Boolean));
  };
  const reset = async (reason, previous = null) => {
    const mode = resolvePromotionMode(cfg);
    const fresh = buildResetState(
      scopeKey,
      clean,
      chatMessageIds,
      nowMs,
      reason,
      previous?.nextScopeState ? { ...prev, tailChurn: previous.nextScopeState.tailChurn } : prev,
      null,
      chatMeta,
      null,
      mode,
      mode !== 'off' && resolveHoistToTop(cfg),
      resolveTailOptEnabled(cfg)
    );
    const priorDemotions = previous?.nextScopeState?.churnDemotedSlots;
    if (priorDemotions) fresh.churnDemotedSlots = (fresh.churnDemotedSlots || 0) + priorDemotions;
    const jev = previous?.jevResult;
    const tracker = jev
      ? {
          ...createJevTracker(),
          ...jev,
          stages: Array.isArray(jev.stages) ? [...jev.stages] : [],
          inputTokens: Number(jev.usage?.inputTokens || 0),
          outputTokens: Number(jev.usage?.outputTokens || 0),
          costUsd: Number(jev.usage?.costUsd || 0),
        }
      : null;
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: fresh,
      rawList: clean,
      chatMessageIds,
      chatMeta,
      activeUser: findActiveTurn(clean, chatMessageIds, chatMeta),
      tailOptEnabled: resolveTailOptEnabled(cfg),
      settings: cfg,
      apiKey: args.apiKey,
      evaluateTailLayoutFn: args.evaluateTailLayoutFn,
      maxJevCalls: resolveMaxJevCalls(cfg),
      jevTracker: tracker,
      jevCallsUsed: previous?.diag?.jevCallsUsed ?? jev?.callCount ?? 0,
      postBudgetFor,
      resetReason: reason,
      authCooldownActive: effectiveAuthCooldown,
      nowMs,
    });
    const tailKinds = countTailSlotKinds(opt.state.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason,
      nextScopeState: opt.state,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker),
      diag: {
        ...(previous?.diag?.tailSlotDiff && { tailSlotDiff: previous.diag.tailSlotDiff }),
        ...(reason === 'past_chat_deleted' && {
          deleteDiag: buildPreservedHiddenDeleteDiag(prev, chatMeta),
        }),
        promotedSystem: opt.state.promotedSystemCount || 0,
        hoistedSystem: opt.state.hoistedSystemCount || 0,
        ...(opt.state.sealedTailSystemCount > 0
          ? { sealedTailSystem: opt.state.sealedTailSystemCount }
          : {}),
        topSystemChars: opt.state.topSystemChars || 0,
        hoistedTailSlots: tailKinds.hoistedTailSlots,
        frozenMemorySlots: tailKinds.frozenMemorySlots,
        ...(opt.keptTailTokens != null ? { keptTailTokens: opt.keptTailTokens } : {}),
        jevCallsUsed: opt.jevCallsUsed,
        ...(opt.jevTracker?.stages?.length
          ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
          : {}),
      },
    };
  };

  let reason = null;
  if (
    prev &&
    isolated &&
    ext.catalogSize > 0 &&
    (!wasIsolated || prev.lorebookIsolationVersion !== LOREBOOK_ISOLATION_VERSION)
  ) {
    reason = 'dynamic_lorebook_baseline_upgrade';
  } else if (
    wasIsolated &&
    (!enabled ||
      prev.insertPosition !== position ||
      (cfg.lorebookPoolEnabled === false && pool?.totalPoolEntries))
  ) {
    reason = prev.insertPosition !== position ? 'insert_position_changed' : 'dynamic_lorebook_toggled';
  } else if (
    pool?.totalPoolTokens > cfg.maxLorebookPoolTokens ||
    pool?.totalPoolEntries > cfg.maxLorebookPoolEntries
  ) {
    reason = 'lorebook_pool_limit';
  }
  if (ready && prev && (view.changed || prev.historyCutoffPending)) reason ??= 'history_cutoff';

  const stale = inspectPreservedHiddenUsers(prev, chatMeta, raw);
  if (stale && ready) reason = stale;

  // Commit the previous deferred active user exactly once before the core appends new history.
  const committed = prev?.lastDeferredTailMessages?.length
    ? { ...prev, frozenSentPrefix: [...prev.frozenSentPrefix, ...prev.lastDeferredTailMessages] }
    : prev;
  const signature = hashText(
    ext.extractedEntries.map((e) => [
      e.logicalKey,
      e.renderedHash,
      e.poolEligible,
      e.hasDynamicCbs,
      e.name,
    ])
  );

  const shouldDeferResetDuringCooldown =
    effectiveAuthCooldown &&
    ((reason === 'dynamic_lorebook_baseline_upgrade' && !wasIsolated) ||
      (reason === 'history_cutoff' &&
        (prev?.historyCutoffPending === true ||
          (Number.isFinite(prev?.authFailAt) && prev?.preChatPromotionMode === 'off'))));
  if (shouldDeferResetDuringCooldown) {
    const authFailMeta = buildAuthFailMeta(false);
    const cutoffPreserve = view.state.historyCutoff
      ? { ...view.state, historyCutoffPending: true }
      : prev?.historyCutoff
        ? { historyCutoff: prev.historyCutoff, historyCutoffPending: true }
        : null;
    const nextScopeState = prev?.preservedHiddenUsers?.length
      ? { ...prev, ...authFailMeta }
      : {
          ...buildBaselineState(
            scopeKey,
            raw,
            chatMessageIds,
            nowMs,
            prev?.blueprint || null,
            prev?.turnHistory || [],
            chatMeta,
            0,
            'off',
            false,
            false
          ),
          ...(prev?.tailChurn && resolveTailOptEnabled(cfg) ? { tailChurn: prev.tailChurn } : {}),
          lorebookIsolatedBaseline: false,
          ...(cutoffPreserve || {}),
          ...((view.state.historyCutoff?.mixed || prev?.historyCutoff?.mixed) && {
            lastRawMessages: cloneMessages(clean),
          }),
          ...authFailMeta,
        };
    return {
      outcome: 'fail_open',
      reason: 'auth_error',
      error: 'Jev 인증 쿨다운 중',
      messages: cloneMessages(raw),
      nextScopeState,
      prefixPreserved: false,
      jevResult: null,
      diag: { authCooldown: true },
    };
  }

  const historyBudgetContext =
    args.hostContextBudget && view.sourceTokens > 0
      ? {
          historyBudget: args.hostContextBudget,
          reactiveOnly: Boolean(view.state.historyBudgetReactiveOnly),
          projectedContextTokens: view.sourceTokens + (prev?.historyTokenDelta || 0),
        }
      : null;
  let result = reason
    ? await reset(reason)
    : await processTurnCore({
        ...args,
        nowMs,
        currRawMessages: clean,
        prevScopeState: committed,
        originalHash,
        signature,
        isolated,
        extractedEntries: ext.extractedEntries,
        originalMessages: view.original,
        postBudgetFor,
        checkPoolLimitExceeded,
        lorebookExtraTokFor,
        historyBudgetContext,
        authCooldownActive: effectiveAuthCooldown,
      });

  if (result.outcome === 'pool_limit_early_exit') {
    result = await reset('lorebook_pool_limit');
  }

  if (
    result.outcome === 'auto_rebase' &&
    [
      'dynamic_lorebook_baseline_upgrade',
      'promotion_mode_changed',
      'tail_optimization_toggled',
      'history_cutoff',
    ].includes(result.reason) &&
    hasAuthErrorStage(result.jevResult) &&
    (!wasIsolated || prev?.historyCutoffPending === true || Number.isFinite(prev?.authFailAt))
  ) {
    const authStage = result.jevResult.stages.find((s) => s?.ok === false && s.reason === 'auth_error');
    const authErrMsg = authStage?.error || 'Jev 인증 실패';
    const rawFallbackState = {
      ...buildBaselineState(
        scopeKey,
        raw,
        chatMessageIds,
        nowMs,
        prev?.blueprint || null,
        prev?.turnHistory || [],
        chatMeta,
        0,
        'off',
        false,
        false
      ),
      ...(prev?.tailChurn && resolveTailOptEnabled(cfg) ? { tailChurn: prev.tailChurn } : {}),
      lorebookIsolatedBaseline: false,
    };
    result = {
      ...result,
      outcome: 'fail_open',
      reason: 'auth_error',
      error: authErrMsg,
      messages: cloneMessages(raw),
      nextScopeState: rawFallbackState,
      prefixPreserved: false,
      jevResult: {
        ...result.jevResult,
        ok: false,
        reason: 'auth_error',
        httpStatus: authStage?.httpStatus || null,
        error: authErrMsg,
      },
    };
  }

  const isAuthFail = result.outcome === 'fail_open' && result.reason === 'auth_error';
  const freshAuthFail = hasAuthErrorStage(result.jevResult);
  const authFailMeta = isAuthFail || freshAuthFail ? buildAuthFailMeta(freshAuthFail) : null;

  if (result.outcome === 'fail_open' && prev?.tailChurn && resolveTailOptEnabled(cfg)) {
    result.nextScopeState = { ...result.nextScopeState, tailChurn: prev.tailChurn };
  }
  if (prev?.preservedHiddenUsers?.length && result.outcome === 'fail_open') {
    return {
      ...result,
      messages: cloneMessages(raw),
      nextScopeState: isAuthFail ? { ...prev, ...authFailMeta } : prev,
    };
  }
  if (result.outcome === 'fail_open' && (isolated || view.state.historyCutoff)) {
    return {
      ...result,
      messages: cloneMessages(raw),
      nextScopeState: {
        ...buildBaselineState(
          scopeKey,
          raw,
          chatMessageIds,
          nowMs,
          null,
          [],
          chatMeta,
          0,
          'off',
          false,
          false
        ),
        ...(result.nextScopeState?.tailChurn && { tailChurn: result.nextScopeState.tailChurn }),
        lorebookIsolatedBaseline: false,
        // The raw fallback still contains the cut history. Rebuild before replaying it.
        ...(view.state.historyCutoff && { ...view.state, historyCutoffPending: true }),
        ...(view.state.historyCutoff?.mixed && { lastRawMessages: cloneMessages(clean) }),
        ...(isAuthFail ? authFailMeta : {}),
      },
    };
  }
  if (result.outcome === 'fast_path_replay') {
    return {
      ...result,
      messages: assembleBaselineMessages(prev),
      nextScopeState: { ...prev, ...view.state, lastRequestAtMs: nowMs },
    };
  }
  if (result.outcome === 'continue_transient') {
    return { ...result, nextScopeState: prev };
  }

  let state = result.nextScopeState;
  const cleanPart = partitionMessages(clean, chatMessageIds, chatMeta);
  const tailSources = cfg.debugLogging ? new Map() : null;
  const cutoffDiag = {
    ...(args.hostContextBudget ? { historyBudget: args.hostContextBudget } : {}),
    ...(view.state.historyBudgetReactiveOnly ? { historyBudgetReactiveOnly: true } : {}),
    ...(view.state.historyCutoff ? { historyCutoffActive: true } : {}),
    ...(cfg.debugLogging && view.state.historyCutoff
      ? { carriedChapters: view.state.carriedChapterMemos?.length ?? 0 }
      : {}),
    ...(view.removedCount > 0 ? { historyCutoffRemoved: view.removedCount } : {}),
    ...(cfg.debugLogging &&
    ((result.diag?.frontTrimmed > 0 && !view.state.historyCutoff && view.cutoffDiag) ||
      (result.reason === 'history_cutoff' && view.cutoffDiag) ||
      view.cutoffDiag?.proj?.diffType ||
      view.cutoffDiag?.proj?.mode ||
      view.cutoffDiag?.stop === 'activated' ||
      view.cutoffDiag?.stop === 'low_saving')
      ? { cutoffDiag: view.cutoffDiag }
      : {}),
  };
  const finish = () => {
    if (state.churnDemotedSlots) {
      if (!view.transient) cutoffDiag.churnDemotedSlots = state.churnDemotedSlots;
      delete state.churnDemotedSlots;
    }
    if (result.outcome === 'auto_rebase' && state.tailPlan && state.tailOptimizationEnabled) {
      const overhead =
        historyTokens([state.lastActiveLorebookMsg]) +
        historyTokens(state.lastDeferredTailMessages);
      const budget = Math.max(0, DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS - overhead);
      if (historyTokens(state.lastPostMessages) > budget) {
        const { chatMessages, postMessages } = extractPrefixZone(
          clean,
          chatMessageIds,
          null,
          chatMeta,
          state.detectedPostCount
        );
        const ctx = makeTailContext(clean, chatMessageIds, chatMeta);
        const keeps = resolveChurnKeeps(postMessages, state.tailChurn);
        ctx.churnKeepIndices = keeps.indices;
        const hasPriorNonSystem =
          hasNonSystem(state.frozenPreChat) || hasNonSystem(chatMessages, state.hoistSystemPreChat);
        const part = partitionPostMessagesByTailPlan(postMessages, state.tailPlan, {
          hasPriorNonSystem,
          ctx,
        });
        const dyn = freezeHeavyKeptTailSlots(postMessages, part, {
          activeTailPlan: state.tailPlan,
          churnKeepIndices: keeps.indices,
          churnKeepTokens: keeps.tokens,
          activeFrozenTailSlots: state.frozenTailSlots,
          chatMessageIds,
          chatMeta,
          hasPriorNonSystem,
          nowMs,
          activeTurnIndexInPost: postMessages.length - ctx.activeNeg,
          hoistToTop: state.hoistSystemPreChat,
          deadzoneBudgetTokens: budget,
        });
        if (dyn.changed) {
          state.tailPlan = dyn.nextTailPlan;
          state.frozenTailSlots = dyn.nextFrozenTailSlots;
          state.lastPostMessages = dyn.keptPostMessages;
          state.frozenSentPrefix.push(...dyn.appendedMessages);
        }
      }
      const tailKinds = countTailSlotKinds(state.frozenTailSlots);
      Object.assign(cutoffDiag, tailKinds, {
        keptTailTokens: historyTokens(state.lastPostMessages),
        preChatCount: state.frozenPreChat.length,
        ...(tailKinds.dynamicFrozenSlots > 0
          ? { newlyDynamicFrozen: tailKinds.dynamicFrozenSlots }
          : {}),
      });
    }
    const messages = assembleBaselineMessages(state);
    if (cfg.debugLogging) {
      if (result.outcome === 'auto_rebase' && result.diag?.projectedDeltaTok == null) {
        cutoffDiag.maxDeltaTokens = cfg.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens;
        const eff = resolveEffectiveMaxDeltaTokens(cfg, historyBudgetContext);
        if (eff !== cutoffDiag.maxDeltaTokens) {
          cutoffDiag.effectiveMaxDeltaTokens = eff;
        }
        cutoffDiag.prevDeltaTok = prev?.ledger?.totalDeltaTokens ?? 0;
      }
      const post = state.lastPostMessages || [];
      const old = prev ? assembleBaselineMessages(prev) : [];
      const n = prev ? findCommonPrefix(old, messages).matchedCount : 0;
      const safeMemo = (memo) => {
        if (typeof memo !== 'string' || !memo) return null;
        if (chatMessageIds?.has(memo)) return 'chat_id';
        return SAFE_DIAG_MEMOS.has(memo) ? memo : 'other';
      };
      const postLock = (m) => {
        const base = getTailSlotLockReason(m);
        if (base) return base;
        if (typeof m?.memo === 'string' && chatMessageIds?.has(m.memo)) return 'chat_id';
        if (m?.removable === true && !isRemovableMemoryCard(m, chatMeta)) return 'removable';
        return null;
      };
      const prefix = state.frozenSentPrefix;
      const start = Math.max(state.frozenPreChat.length, prefix.length - CHAT_TAIL_LIMIT);
      // Match by source occurrence, including repeated anonymous and rescued turns.
      const chats = new Set(cleanPart.chatIndices.map((i) => clean[i]));
      const active = clean[cleanPart.chatIndices.findLast((i) => !isContinueMessage(clean[i]))];
      Object.assign(cutoffDiag, {
        chatTailShape: prefix.slice(start).map((m, j) => {
          const i = start + j;
          const src = tailSources.get(i);
          let kind = 'non_chat';
          if (isJevcacheSyntheticMessage(m)) kind = 'synth';
          else if (src && src === active) kind = 'active';
          else if (
            chats.has(src) ||
            (!src &&
              ((typeof m?.memo === 'string' && chatMessageIds?.has(m.memo)) ||
                (m?.removable === true && !isRemovableMemoryCard(m, chatMeta))))
          ) {
            kind = 'chat';
          }
          return [i + 1, String(m?.role || '?')[0], historyTokens([m]), kind];
        }),
        postShape: post.map((m) => {
          const memo = safeMemo(m?.memo);
          return [
            String(m?.role || '?')[0],
            historyTokens([m]),
            postLock(m),
            ...(memo ? [memo] : []),
          ];
        }),
        postTok: historyTokens(post),
        activeTok: state.lastActiveLorebookMsg ? historyTokens([state.lastActiveLorebookMsg]) : 0,
        deferredTok: historyTokens(state.lastDeferredTailMessages),
        tailTok: historyTokens(messages.slice((state.frozenSentPrefix || []).length)),
        prevSuffixTok: prev ? historyTokens(old.slice(n)) : 0,
        pinDiff: prev
          ? old.slice(0, n).findIndex((m, i) => cacheStamp(m) !== cacheStamp(messages[i]))
          : -1,
      });
      const outTokens = historyTokens(messages);
      const rawTok =
        view.sourceTokens > 0
          ? view.sourceTokens
          : !view.removedCount
            ? historyTokens(view.original)
            : 0;
      const excessTok = rawTok > 0 ? outTokens - rawTok : 0;
      if (excessTok > 0) cutoffDiag.excessTok = excessTok;
      const budgetCap =
        Number.isFinite(args.hostContextBudget) && args.hostContextBudget > 0
          ? args.hostContextBudget
          : 0;
      if (budgetCap > 0 && outTokens > budgetCap) {
        cutoffDiag.assembledOverBudget = outTokens - budgetCap;
      }
    }
    if (!(view.transient && prev)) {
      if (freshAuthFail) {
        Object.assign(state, authFailMeta);
      } else if (hasSucceededJevStage(result.jevResult)) {
        delete state.authFailAt;
        delete state.authFailCooldownUntil;
        delete state.authFailCredHash;
      } else if (
        state.authFailCooldownUntil &&
        (authVerifiedForCred ||
          !credHash ||
          state.authFailCredHash !== credHash ||
          nowMs >= state.authFailCooldownUntil ||
          (Number.isFinite(args.authVerifiedAt) &&
            args.authVerifiedAt > (Number(state.authFailAt) || 0)))
      ) {
        delete state.authFailAt;
        delete state.authFailCooldownUntil;
        delete state.authFailCredHash;
      }
      for (const [i, id] of cleanPart.rescuedAnchors) {
        if (state.lastRawMessages?.[i]) {
          if (chatMessageIds?.has(id)) state.lastRawMessages[i].memo = id;
          else state.lastRawMessages[i].removable = true;
        }
      }
      Object.assign(state, view.state, {
        lastRawHash: originalHash,
        historyTokenDelta: view.sourceTokens
          ? historyTokens(messages) - view.sourceTokens
          : 0,
      });
    }
    return {
      ...result,
      messages,
      nextScopeState: view.transient && prev ? prev : state,
      ...(Object.keys(cutoffDiag).length > 0
        ? { diag: { ...(result.diag || {}), ...cutoffDiag } }
        : {}),
    };
  };

  if (!isolated) {
    if (result.outcome === 'fail_open') {
      if (isAuthFail && result.nextScopeState) {
        return { ...result, nextScopeState: { ...result.nextScopeState, ...authFailMeta } };
      }
      return result;
    }
    state.lorebookIsolatedBaseline = false;
    state.lastUserDbHashes = collectVisibleUserDbHashes(clean, chatMeta);
    state.lastVisibleChatIds = collectVisibleChatDbIds(clean, chatMeta);
    syncRetainedChatCacheBreakpoints(
      state.frozenSentPrefix,
      state.frozenPreChat.length,
      clean,
      cleanPart,
      tailSources,
      preservedHiddenIdSet(state)
    );
    return finish();
  }

  function transition({ epochId, beforeLastTurn, detectedPostCount }, resetReason) {
    if (pending?.nextPool.epochId === epochId) return pending;
    const old = beforeLastTurn?.lorebookPool;
    const warm =
      pool &&
      !old &&
      (ROUTINE_RESET_REASONS.has(resetReason) ||
        resetReason === 'context_window_shifted' ||
        resetReason === 'jev_rebase_reset' ||
        resetReason === 'baseline_turn_rerolled') &&
      resetReason !== 'lorebook_pool_limit' &&
      !(prev.detectedPostCount > 0 && !detectedPostCount);
    pending = evaluateLorebookPoolTransition(
      old ?? createEmptyLorebookPool(epochId),
      ext.extractedEntries,
      cfg,
      {
        epochId,
        warmPoolHashes: warm ? collectVerifiedPoolHashes(pool) : null,
        // Retain the rejection that triggered a pool-limit rebuild.
        diag: pending?.poolLimitExceeded ? null : lbPool,
      }
    );
    return pending;
  }
  let tr = transition(state, result.reason);
  if (tr.poolLimitExceeded) {
    result = await reset('lorebook_pool_limit', result);
    state = result.nextScopeState;
    tr = transition(state, result.reason);
  }

  const prefix = state.frozenSentPrefix;
  const preLen = state.frozenPreChat.length;
  const oldPool = state.beforeLastTurn?.lorebookPool;
  const pins = collectPinnedLorebookPoolMessages(oldPool, prefix);
  if (pins.length > 0) {
    prefix.splice(preLen, 0, ...pins);
    if (cfg.debugLogging) {
      cutoffDiag.poolRestoredCount = pins.length;
      cutoffDiag.poolRestoredTok = historyTokens(pins);
    }
  }

  const deferred = [];
  if (tr.activeLorebookMsg) {
    const target = findActiveTurn(clean, chatMessageIds, chatMeta)?.message;
    if (canDefer(target, state)) {
      const idx = prefix.findLastIndex(
        (m, i) =>
          i >= preLen &&
          !isJevcacheSyntheticMessage(m) &&
          m.memo === target.memo &&
          m.content === target.content
      );
      if (idx >= preLen) deferred.push(...prefix.splice(idx, 1));
    }
  }
  if (tr.newlyPooledMsg) {
    const index = isDeltaMessage(prefix.at(-1)) ? prefix.length - 1 : prefix.length;
    prefix.splice(index, 0, tr.newlyPooledMsg);
  }

  state.lastUserDbHashes = collectVisibleUserDbHashes(clean, chatMeta);
  state.lastVisibleChatIds = collectVisibleChatDbIds(clean, chatMeta);
  syncRetainedChatCacheBreakpoints(
    prefix,
    preLen,
    clean,
    cleanPart,
    tailSources,
    preservedHiddenIdSet(state)
  );

  Object.assign(state, {
    lastLorebookSignature: signature,
    insertPosition: position,
    lorebookIsolatedBaseline: true,
    lorebookIsolationVersion: LOREBOOK_ISOLATION_VERSION,
    lorebookPool: tr.nextPool,
    lastActiveLorebookMsg: tr.activeLorebookMsg,
    lastDeferredTailMessages: deferred,
  });

  const finished = finish();
  return {
    ...finished,
    diag: {
      ...(finished.diag || {}),
      ...catalogDiag,
      lbDynamicCatalog: ext.catalogSize,
      lorebookPatternA: ext.patternACount,
      lorebookPatternB: ext.patternBCount,
      lorebookPoolPromoted: tr.promotedCount,
      lorebookPoolRefs: tr.pooledRefCount,
      ...(lbPool && { lbPool }),
    },
  };
}

async function processTurnCore({
  originalHash = null,
  signature = null,
  isolated = false,
  extractedEntries = [],
  originalMessages = null,
  hookOrderShifted = false,
  postBudgetFor = null,
  checkPoolLimitExceeded = null,
  lorebookExtraTokFor = null,
  historyBudgetContext = null,
  scopeKey,
  currRawMessages,
  prevScopeState,
  chatMessageIds,
  liveChatMessageIds = null,
  chatMeta = null,
  lorebookHints = [],
  settings,
  apiKey,
  evaluateJevFn,
  evaluateTailLayoutFn = null,
  evaluateTailRefinementFn = null,
  authCooldownActive = false,
  nowMs = Date.now(),
}) {
  const rawList = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (rawList.length === 0) {
    return {
      outcome: 'passthrough_empty',
      messages: rawList,
      nextScopeState: prevScopeState || null,
      prefixPreserved: false,
      jevResult: null,
    };
  }

  const ready = hasUsableProviderConfig(settings, apiKey);
  const promotionMode = ready ? resolvePromotionMode(settings) : 'off';
  const hoistToTop = promotionMode !== 'off' && resolveHoistToTop(settings);
  const tailOptEnabled = ready && resolveTailOptEnabled(settings);
  const maxJevCalls = resolveMaxJevCalls(settings);
  const currRawHash = originalHash ?? rawMessagesHash(rawList);
  const activeUser = findActiveTurn(rawList, chatMessageIds, chatMeta);
  const ctx = makeTailContext(rawList, chatMessageIds, chatMeta, activeUser);
  const storeIds = chatMeta?.allChatIds ?? liveChatMessageIds;
  const storeChatIdsCount = storeIds?.size ?? 0;
  const currStoreCount = Number(chatMeta?.storeMessageCount || storeChatIdsCount || 0);
  const prevStoreCount = Number(prevScopeState?.lastStoreMessageCount || 0);

  if (!ready && prevScopeState) {
    return {
      outcome: 'fail_open',
      reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
      messages: cloneMessages(rawList),
      prefixPreserved: false,
      jevResult: null,
      nextScopeState: buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        null,
        [],
        chatMeta,
        0,
        'off',
        false,
        false
      ),
    };
  }

  // 1. First request protection (no previous baseline or no chat turn yet)
  if (!prevScopeState || !Array.isArray(prevScopeState.lastRawMessages) || !activeUser) {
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
      tailOptEnabled ? prevScopeState?.tailChurn : null
    );
    const opt = activeUser
      ? await applyBaselineTailLayoutIfHeavy({
          baselineState: baseFresh,
          rawList,
          chatMessageIds,
          chatMeta,
          activeUser,
          tailOptEnabled,
          apiKey,
          settings,
          evaluateTailLayoutFn,
          maxJevCalls,
          postBudgetFor,
          authCooldownActive,
          nowMs,
        })
      : { state: baseFresh, jevTracker: null, jevCallsUsed: 0, keptTailTokens: null };
    const fresh = opt.state;
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'baseline_created',
      reason: prevScopeState ? 'first_request_blank' : 'no_previous_baseline',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker),
      diag: {
        totalMsgs: rawList.length,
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
        jevCallsUsed: opt.jevCallsUsed,
        ...(opt.jevTracker?.stages?.length
          ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
          : {}),
      },
    };
  }

  // 1.5. Role-promotion, top-hoisting, or tail-optimization setting changed (or upgraded from an
  //      older snapshot with a shifted post suffix): perform a clean routine rebase preserving the
  //      learned blueprint and shifted post count so the new layout warms immediately.
  const prevPromotionMode = prevScopeState.preChatPromotionMode || 'off';
  const prevHoistToTop = Boolean(prevScopeState.hoistSystemPreChat);
  const prevTailOptEnabled =
    typeof prevScopeState.tailOptimizationEnabled === 'boolean'
      ? prevScopeState.tailOptimizationEnabled
      : prevScopeState.detectedPostCount > 0
        ? false
        : DEFAULT_SETTINGS.tailOptimizationEnabled;

  const rawCurrPart = partitionMessages(rawList, chatMessageIds, chatMeta);
  const fixed = rawCurrPart.fixedPostCount;
  const prevRawPart = partitionMessages(prevScopeState.lastRawMessages, chatMessageIds, chatMeta);
  const old = prevScopeState.lastRawMessages;
  const isContinue = detectContinueRequest(rawList, prevScopeState.lastRawMessages, chatMessageIds, chatMeta);
  const detectSlidingHistory = (st, postOverride) => {
    const pre = getFrozenPreChat(st, chatMessageIds);
    const anchor = getSlidingAnchor(st);
    const firstSynth = Array.isArray(st.frozenSentPrefix)
      ? st.frozenSentPrefix.findIndex(isJevcacheSyntheticMessage)
      : -1;
    const preDelta = Array.isArray(st.frozenSentPrefix)
      ? firstSynth >= 0
        ? st.frozenSentPrefix.slice(0, firstSynth)
        : st.frozenSentPrefix
      : pre;
    const frozenPreIds = new Set(
      preDelta
        .map((m, i) => (m && !isJevcacheSyntheticMessage(m) ? getTurnMessageId(m, i) : null))
        .filter(Boolean)
    );
    return detectRewrittenHistory(st.lastRawMessages, rawList, chatMessageIds, {
      liveChatMessageIds,
      chatMeta,
      postCountOverride: postOverride,
      prevState: st,
      prevStoreMessageCount: st.lastStoreMessageCount,
      slidingAnchor: anchor,
      ...(!st.historyCutoff?.chapters && {
        slidingFrozenPreIds: frozenPreIds,
        slidingPreChatCount: anchor ? st.turnHistory?.at(-1)?.preChatCount : null,
      }),
    });
  };
  let slidingTrimStart = -1;
  const mmCheckStart = Math.min(prevRawPart.chatStart, rawCurrPart.chatStart);
  if (
    getFrozenPreChat(prevScopeState, chatMessageIds).length > 0 &&
    old.slice(mmCheckStart).some((m) => multimodalFingerprint(m))
  ) {
    const mmPostOverride =
      fixed > 0
        ? fixed
        : validateDetectedPostCount(
            old,
            rawList,
            prevScopeState.detectedPostCount || 0,
            chatMessageIds
          ) || null;
    const mmHistory = detectSlidingHistory(prevScopeState, mmPostOverride);
    if (
      mmHistory.frontTrimmedCount > 0 &&
      mmHistory.midDeletedCount === 0 &&
      !mmHistory.chatCleared &&
      mmHistory.firstTrimmedPrevIdx >= 0
    ) {
      slidingTrimStart = mmHistory.firstTrimmedPrevIdx;
    }
  }
  const multimodalChanged = hasFrozenMultimodalChange(
    old,
    rawList,
    prevRawPart,
    rawCurrPart,
    prevScopeState,
    chatMessageIds,
    slidingTrimStart
  );
  let preChatCacheBreakpointChanged = changedSlots(
    old.slice(0, prevRawPart.chatStart),
    rawList.slice(0, rawCurrPart.chatStart),
    cacheStamp
  );
  let pinSyncFail;
  if (preChatCacheBreakpointChanged) {
    const syncPins = (st) => {
      const fail = (reason) => {
        if (st === prevScopeState) pinSyncFail ??= reason;
        return null;
      };
      if (!st || !Array.isArray(st.frozenPreChat) || !Array.isArray(st.frozenSentPrefix)) {
        return fail('invalid_state');
      }
      const pre = st.frozenPreChat.slice();
      const prefix = st.frozenSentPrefix.slice();
      const before = old.slice(0, prevRawPart.chatStart);
      const after = rawList.slice(0, rawCurrPart.chatStart);
      const pins = [...before, ...after].filter(cacheStamp);
      const synced = pins.every((pin) => {
        const key = messageFingerprint(pin);
        const matches = (m) => m && m.memo === pin.memo && messageFingerprint(m) === key;
        const src = after.find(matches);
        const idx = pre.findIndex((m) => m && matches({ ...m, role: pin.role }));
        if (!src) return fail('current_missing');
        if (idx < 0) return fail('frozen_missing');
        if (!before.some(matches)) return fail('previous_missing');
        pre[idx] = cloneMessage(pre[idx]);
        applyCacheMetaFromSource(pre[idx], src);
        prefix[idx] = cloneMessage(pre[idx]);
        return true;
      });
      return synced ? { ...st, frozenPreChat: pre, frozenSentPrefix: prefix } : null;
    };
    const synced = syncPins(prevScopeState);
    if (synced) {
      prevScopeState = {
        ...synced,
        beforeLastTurn: synced.beforeLastTurn
          ? syncPins(synced.beforeLastTurn) ?? synced.beforeLastTurn
          : synced.beforeLastTurn,
      };
      preChatCacheBreakpointChanged = false;
    }
  }
  const prevHasFixedDepth = Boolean(prevRawPart.fixedPostCount > 0);
  const currHasFixedDepth = Boolean(fixed > 0);
  const depthLayoutChanged = !isContinue && fixed != null && prevHasFixedDepth !== currHasFixedDepth;
  // A deleted memo-only user can disappear from prevRawPart when partitioned with live IDs.
  const prevId = prevScopeState.lastActiveUserId;
  const replacedActiveUser =
    !isContinue &&
    activeUser?.role === 'user' &&
    storeIds?.has(activeUser.id) &&
    describeIdKind(prevId) === 'memo' &&
    !storeIds.has(prevId) &&
    old?.some((m) => m?.role === 'user' && m.memo === prevId && m.removable !== true) &&
    !rawList.some((m) => m?.memo === prevId);
  const earlyReason = replacedActiveUser || hasInvalidatedChapterAnchor(prevScopeState.ledger, chatMeta)
    ? 'past_chat_deleted'
    : multimodalChanged
      ? 'multimodal_changed'
    : preChatCacheBreakpointChanged
      ? 'cache_breakpoint_changed'
      : depthLayoutChanged
        ? 'depth_layout_changed'
        : hookOrderShifted
          ? 'hook_order_stabilized'
          : prevPromotionMode !== promotionMode || prevHoistToTop !== hoistToTop
            ? 'promotion_mode_changed'
            : prevTailOptEnabled !== tailOptEnabled
              ? 'tail_optimization_toggled'
              : null;

  if (earlyReason) {
    const reason = earlyReason;
    if (
      authCooldownActive &&
      (reason === 'promotion_mode_changed' || reason === 'tail_optimization_toggled') &&
      Number.isFinite(prevScopeState.authFailAt)
    ) {
      return {
        outcome: 'fail_open',
        reason: 'auth_error',
        error: 'Jev 인증 쿨다운 중',
        messages: cloneMessages(rawList),
        nextScopeState: buildBaselineState(
          scopeKey,
          rawList,
          chatMessageIds,
          nowMs,
          prevScopeState.blueprint || null,
          prevScopeState.turnHistory || [],
          chatMeta,
          0,
          'off',
          false,
          false,
          null
        ),
        prefixPreserved: false,
        jevResult: null,
        diag: { authCooldown: true },
      };
    }
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      reason,
      prevScopeState,
      null,
      chatMeta,
      fixed ?? (prevScopeState.detectedPostCount || 0),
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      null
    );
    const opt = activeUser
      ? await applyBaselineTailLayoutIfHeavy({
          baselineState: baseFresh,
          rawList,
          chatMessageIds,
          chatMeta,
          activeUser,
          tailOptEnabled,
          apiKey,
          settings,
          evaluateTailLayoutFn,
          maxJevCalls,
          postBudgetFor,
          resetReason: reason,
          authCooldownActive,
          nowMs,
        })
      : { state: baseFresh, jevTracker: null, jevCallsUsed: 0, keptTailTokens: null };
    const fresh = opt.state;
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker),
      diag: {
        ...(reason === 'cache_breakpoint_changed' && pinSyncFail && { pinSyncFail }),
        ...(reason === 'past_chat_deleted' && {
          deleteDiag: replacedActiveUser
            ? {
                source: 'replaced_active_user',
                storeDelta:
                  Number.isInteger(prevScopeState?.lastStoreMessageCount) &&
                  prevScopeState.lastStoreMessageCount > 0 &&
                  Number.isInteger(chatMeta?.storeMessageCount) &&
                  chatMeta.storeMessageCount >= 0
                    ? chatMeta.storeMessageCount - prevScopeState.lastStoreMessageCount
                    : null,
                prevActiveIdKind: describeIdKind(prevId),
                activeIdKind: describeIdKind(activeUser?.id),
              }
            : buildInvalidatedChapterDiag(
                prevScopeState.ledger,
                chatMeta,
                prevScopeState?.lastStoreMessageCount,
                chatMeta?.storeMessageCount
              ),
        }),
        totalMsgs: rawList.length,
        preChatCount: fresh.frozenPreChat.length,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots,
        frozenMemorySlots,
        ...(opt.keptTailTokens !== null ? { keptTailTokens: opt.keptTailTokens } : {}),
        jevCallsUsed: opt.jevCallsUsed,
        ...(opt.jevTracker?.stages?.length
          ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
          : {}),
      },
    };
  }

  // 2. Identical raw retry / exact reroll -> return exact same transformed output, 0 Jev calls
  if (
    prevScopeState.lastRawHash &&
    prevScopeState.lastRawHash === currRawHash &&
    (!isolated || prevScopeState.lastLorebookSignature === signature)
  ) {
    const replayed = [
      ...cloneMessages(prevScopeState.frozenSentPrefix),
      ...cloneMessages(prevScopeState.lastPostMessages || []),
    ];
    return {
      outcome: 'fast_path_replay',
      reason: 'identical_request_replay',
      messages: replayed,
      nextScopeState: { ...prevScopeState, lastRequestAtMs: nowMs },
      prefixPreserved: true,
      jevResult: null,
    };
  }

  // 3. Continue request detection -> transient pass keeping frozen prefix intact, zero ledger mutation
  if (isContinue) {
    const contPostCount =
      (fixed > 0 ? fixed : null) ??
      validateDetectedPostCount(
        prevScopeState.lastRawMessages,
        rawList,
        prevScopeState.detectedPostCount || 0,
        chatMessageIds
      );
    const prevContDetectedPost = Number(prevScopeState.detectedPostCount || 0);
    const prevContNaturalPost = Math.max(
      0,
      prevScopeState.lastRawMessages.length - prevRawPart.postChatStart
    );
    if (
      fixed == null &&
      prevRawPart.fixedPostCount == null &&
      prevContDetectedPost > 0 &&
      prevContDetectedPost > Math.max(contPostCount || 0, prevContNaturalPost)
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_passthrough_unchanged_state',
        messages: cloneMessages(originalMessages || rawList),
        nextScopeState: prevScopeState,
        prefixPreserved: false,
        jevResult: null,
      };
    }
    const contHistory = detectRewrittenHistory(
      prevScopeState.lastRawMessages,
      rawList,
      chatMessageIds,
      {
        liveChatMessageIds,
        chatMeta,
        prevState: prevScopeState,
        prevStoreMessageCount: prevScopeState.lastStoreMessageCount,
        postCountOverride: contPostCount || null,
      }
    );
    let effectiveContHistory = contHistory;
    let contBasePre = null;
    if (
      contHistory.frontTrimmedCount > 0 &&
      contHistory.midDeletedCount === 0 &&
      !contHistory.chatCleared
    ) {
      const contInsertedTailCount = countPreChatInsertedTailSlots(prevScopeState.frozenTailSlots);
      contBasePre = cloneMessages(getFrozenPreChat(prevScopeState, chatMessageIds));
      const evictedAt = contBasePre.findIndex(
        (m) => typeof m?.memo === 'string' && contHistory.frontTrimmedIds.has(m.memo.trim())
      );
      if (evictedAt >= 0) contBasePre.length = evictedAt;
      const splitAdj = resolveUnabsorbedSlidingSplit(
        contBasePre,
        prevScopeState,
        rawList,
        rawCurrPart,
        contHistory,
        hoistToTop,
        contInsertedTailCount,
        chatMessageIds,
        chatMeta
      );
      if (splitAdj.unabsorbed && !splitAdj.reconciled) {
        return {
          outcome: 'continue_transient',
          reason: 'continue_passthrough_unchanged_state',
          messages: cloneMessages(originalMessages || rawList),
          nextScopeState: prevScopeState,
          prefixPreserved: false,
          jevResult: null,
        };
      }
      effectiveContHistory = reconcileInteriorNonChatSlidingSplit(
        contBasePre,
        prevScopeState,
        rawList,
        rawCurrPart,
        splitAdj.effectiveHistory,
        chatMessageIds,
        chatMeta,
        contPostCount || null
      ).effectiveHistory;
    }
    const fast = checkFastPath(
      prevScopeState.lastRawMessages,
      rawList,
      chatMessageIds,
      effectiveContHistory,
      contPostCount || null,
      chatMeta
    );
    const contNaturalPostCount =
      rawCurrPart.chatEnd >= 0 ? Math.max(0, rawList.length - (rawCurrPart.chatEnd + 1)) : 0;
    const contTrailingSentinel = isContinueMessage(rawList.at(-1));
    const useTrimmedSentinel =
      !contPostCount &&
      !Array.isArray(fast.postMessages) &&
      contNaturalPostCount === 0 &&
      contTrailingSentinel;
    const contTailPostCount =
      contPostCount ||
      (Array.isArray(fast.postMessages)
        ? fast.postMessages.length
        : contNaturalPostCount || (useTrimmedSentinel ? prevScopeState.tailPlan?.postCount || 0 : 0));
    const contValidateTarget = useTrimmedSentinel ? rawList.slice(0, -1) : rawList;
    const contValidateCtx =
      useTrimmedSentinel && ctx
        ? { ...ctx, activeNeg: ctx.activeNeg > 1 ? ctx.activeNeg - 1 : -1 }
        : ctx;
    if (
      tailOptEnabled &&
      prevScopeState.tailPlan &&
      prevScopeState.frozenTailSlots?.length > 0 &&
      contTailPostCount > 0 &&
      !validateTailPlan(prevScopeState.tailPlan, contValidateTarget, contTailPostCount, contValidateCtx)
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_passthrough_unchanged_state',
        messages: cloneMessages(originalMessages || rawList),
        nextScopeState: prevScopeState,
        prefixPreserved: false,
        jevResult: null,
      };
    }
    if (fast.isFastPath && !(fast.slidingWindow && prevScopeState.preservedHiddenUsers?.length)) {
      const basePrefix = fast.slidingWindow
        ? contBasePre || cloneMessages(getFrozenPreChat(prevScopeState, chatMessageIds))
        : cloneMessages(prevScopeState.frozenSentPrefix);
      const contPlan =
        tailOptEnabled &&
        contTailPostCount > 0 &&
        prevScopeState.tailPlan &&
        validateTailPlan(prevScopeState.tailPlan, rawList, contTailPostCount, ctx)
          ? prevScopeState.tailPlan
          : null;
      const contHasPriorNonSystem =
        hasNonSystem(basePrefix) ||
        hasNonSystem(fast.newTailMessages, hoistToTop) ||
        (fast.slidingWindow &&
          Boolean(prevScopeState.frozenTailSlots?.some(
            (s) => s.dynamicAppend && s.baseMessage && (s.baseMessage.role !== 'system' || hoistToTop)
          )));
      const rawContPost = partitionPostMessagesByTailPlan(fast.postMessages, contPlan, {
        hasPriorNonSystem: contHasPriorNonSystem,
        ctx,
      }).keptPostMessages;
      const contTailSealed = (() => {
        if (!fast.slidingWindow) {
          return sealPostPreChatSystemRoles(fast.newTailMessages, hoistToTop).messages;
        }
        const contSplit =
          Number.isInteger(effectiveContHistory?.currSlidingStartIdx) &&
          effectiveContHistory.currSlidingStartIdx >= 0
            ? effectiveContHistory.currSlidingStartIdx
            : null;
        const contZone = extractPrefixZone(
          rawList,
          chatMessageIds,
          contSplit,
          chatMeta,
          contPostCount || null
        );
        const contActiveTurnIds = new Set(
          contZone.part.chatIndices.map(
            (i) => contZone.part.rescuedAnchors.get(i) || getTurnMessageId(rawList[i], i)
          )
        );
        const contLedger = JSON.parse(JSON.stringify(prevScopeState.ledger || { turns: [] }));
        const { pinnedTurns, anchoredTurns } = partitionSlidingLedgerTurns(
          contLedger,
          contActiveTurnIds,
          null
        );
        const contSlidingChat = assembleSlidingChatWithDeltas(
          contZone.chatMessages,
          contZone.preChatMessages.length,
          pinnedTurns,
          anchoredTurns,
          null,
          '',
          settings?.insertPosition || 'before_last_user'
        );
        return sealPostPreChatSystemRoles(contSlidingChat, hoistToTop).messages;
      })();
      const contPost = sealPostPreChatSystemRoles(rawContPost, hoistToTop).messages;
      const pinnedContDyn = fast.slidingWindow
        ? collectPinnedDynamicTailMessages(prevScopeState.frozenTailSlots, hoistToTop).messages
        : [];
      const pinnedContDeltas = [];
      const contLore = isolated
        ? evaluateLorebookPoolTransition(prevScopeState.lorebookPool, extractedEntries, settings, {
            epochId: prevScopeState.epochId,
            readOnly: true,
          }).activeLorebookMsg
        : null;
      if (contLore) {
        const beforeUser =
          settings?.insertPosition !== 'after_last_user' &&
          settings?.insertPosition !== 'append_last_user' &&
          !contPostCount &&
          contTailSealed.at(-1)?.role === 'user';
        contTailSealed.splice(contTailSealed.length - Number(beforeUser), 0, contLore);
      }
      if (!fast.slidingWindow) {
        syncRetainedChatCacheBreakpoints(
          basePrefix,
          prevScopeState.frozenPreChat?.length || 0,
          rawList,
          rawCurrPart,
          null,
          preservedHiddenIdSet(prevScopeState)
        );
      }
      const out = [
        ...basePrefix,
        ...collectPinnedLorebookPoolMessages(prevScopeState.lorebookPool, basePrefix),
        ...pinnedContDyn,
        ...pinnedContDeltas,
        ...contTailSealed,
        ...contPost,
      ];
      return {
        outcome: 'continue_transient',
        reason: 'continue_prefix_preserved',
        messages: out,
        nextScopeState: { ...prevScopeState, lastRequestAtMs: nowMs },
        prefixPreserved: true,
        jevResult: null,
      };
    }
    if (
      contHistory.anonOpeningMutated ||
      isolated ||
      prevScopeState.preservedHiddenUsers?.length ||
      prevScopeState.historyCutoff?.mixed ||
      (useTrimmedSentinel &&
        tailOptEnabled &&
        prevScopeState.tailPlan &&
        prevScopeState.frozenTailSlots?.length > 0)
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_passthrough_unchanged_state',
        messages: cloneMessages(originalMessages || rawList),
        nextScopeState: prevScopeState,
        prefixPreserved: false,
        jevResult: null,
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
        null
      );
      if (prevScopeState.tailChurn) baseFresh.tailChurn = prevScopeState.tailChurn;
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        chatMeta,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        postBudgetFor,
        resetReason: 'baseline_turn_rerolled',
        authCooldownActive,
        nowMs,
      });
      const fresh = opt.state;
      const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'baseline_created',
        reason: 'baseline_turn_rerolled',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: rawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          prevStoreChatIds: prevStoreCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          ...(fresh.sealedTailSystemCount > 0
            ? { sealedTailSystem: fresh.sealedTailSystemCount }
            : {}),
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots,
          frozenMemorySlots,
          ...(opt.keptTailTokens !== null ? { keptTailTokens: opt.keptTailTokens } : {}),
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
      lastActiveUserId: prevScopeState.beforeLastTurn.lastActiveUserId,
      lastActiveUserHash: prevScopeState.beforeLastTurn.lastActiveUserHash,
      lastStoreMessageCount: Number(prevScopeState.beforeLastTurn.lastStoreMessageCount || 0),
      turnHistory: Array.isArray(prevScopeState.beforeLastTurn.turnHistory)
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.turnHistory))
        : [],
      blueprint: prevScopeState.beforeLastTurn.blueprint
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.blueprint))
        : createEmptyBlueprint(prevScopeState.epochId),
      lorebookPool: prevScopeState.beforeLastTurn.lorebookPool
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.lorebookPool))
        : null,
      preservedHiddenUsers: prevScopeState.beforeLastTurn.preservedHiddenUsers,
      lastUserDbHashes: prevScopeState.beforeLastTurn.lastUserDbHashes,
      lastVisibleChatIds: prevScopeState.beforeLastTurn.lastVisibleChatIds,
      growingShiftHistoryStart: prevScopeState.beforeLastTurn.growingShiftHistoryStart ?? null,
      knownTurnFingerprints: prevScopeState.beforeLastTurn.knownTurnFingerprints
        ? { ...prevScopeState.beforeLastTurn.knownTurnFingerprints }
        : null,
      reconciledInteriorFps:
        Array.isArray(prevScopeState.beforeLastTurn.reconciledInteriorFps) &&
        prevScopeState.beforeLastTurn.reconciledInteriorFps.length > 0
          ? [...prevScopeState.beforeLastTurn.reconciledInteriorFps]
          : undefined,
      ledger: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.ledger)),
      beforeLastTurn: prevScopeState.beforeLastTurn,
    };
    if (!workingPrev.reconciledInteriorFps) delete workingPrev.reconciledInteriorFps;
  }

  let workingFrozenPreChat = cloneMessages(getFrozenPreChat(workingPrev, chatMessageIds));
  const snapshotBeforeThisTurn = {
    preservedHiddenUsers: workingPrev.preservedHiddenUsers,
    lastUserDbHashes: workingPrev.lastUserDbHashes,
    lastVisibleChatIds: workingPrev.lastVisibleChatIds,
    growingShiftHistoryStart: workingPrev.growingShiftHistoryStart ?? null,
    knownTurnFingerprints: workingPrev.knownTurnFingerprints
      ? { ...workingPrev.knownTurnFingerprints }
      : null,
    ...(Array.isArray(workingPrev.reconciledInteriorFps) &&
    workingPrev.reconciledInteriorFps.length > 0
      ? { reconciledInteriorFps: [...workingPrev.reconciledInteriorFps] }
      : {}),
    lorebookPool: workingPrev.lorebookPool
      ? JSON.parse(JSON.stringify(workingPrev.lorebookPool))
      : null,
    frozenPreChat: cloneMessages(workingFrozenPreChat),
    frozenSentPrefix: cloneMessages(workingPrev.frozenSentPrefix),
    preChatPromotionMode: workingPrev.preChatPromotionMode || promotionMode,
    hoistSystemPreChat: Boolean(workingPrev.hoistSystemPreChat),
    tailOptimizationEnabled:
      typeof workingPrev.tailOptimizationEnabled === 'boolean'
        ? workingPrev.tailOptimizationEnabled
        : tailOptEnabled,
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
    lastActiveUserId: workingPrev.lastActiveUserId,
    lastActiveUserHash: workingPrev.lastActiveUserHash,
    lastStoreMessageCount: Number(workingPrev.lastStoreMessageCount || 0),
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
  const naturalPostCount =
    fixed || (rawCurrPart.chatEnd >= 0 ? Math.max(0, rawList.length - (rawCurrPart.chatEnd + 1)) : 0);

  const hasActiveSlots = workingPrev.tailPlan?.slots?.some(
    (s) => s?.action === 'freeze_base_and_diff' || s?.action === 'hoist_static_to_prefix'
  );
  const hasExistingNativeTailPlan = Boolean(
    tailOptEnabled &&
      hasActiveSlots &&
      workingPrev.tailPlan.source !== 'shifted_post' &&
      Number.isInteger(workingPrev.tailPlan.postCount) &&
      workingPrev.tailPlan.postCount > 0
  );
  const nativeTailPlanValidNatural =
    hasExistingNativeTailPlan &&
    naturalPostCount > 0 &&
    validateTailPlan(workingPrev.tailPlan, rawList, naturalPostCount, ctx);
  const nativeTailPlanValidFallback =
    hasExistingNativeTailPlan &&
    !nativeTailPlanValidNatural &&
    validateTailPlan(workingPrev.tailPlan, rawList, workingPrev.tailPlan.postCount, ctx);
  const hasActiveNativeTailPlan = nativeTailPlanValidNatural || nativeTailPlanValidFallback;

  // Detect or validate a shifted trailing post-chat suffix ONLY when no active `native_post`
  // tailPlan already governs the tail AND only when it strictly extends beyond `naturalPostCount`.
  const prevDetectedPost = Number(workingPrev.detectedPostCount || 0);
  let detectedShiftedPostCount = fixed ?? 0;
  if (fixed == null && !hasActiveNativeTailPlan) {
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
        if (canTrimShiftedSuffixFromFrozenPrefix(workingPrev, shiftedPost.postCount, hoistToTop)) {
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
    hasActiveSlots &&
    Number.isInteger(workingPrev.tailPlan.postCount) &&
    workingPrev.tailPlan.postCount > 0
  ) {
    if (workingPrev.tailPlan.source === 'shifted_post') {
      if (validateTailPlan(workingPrev.tailPlan, rawList, workingPrev.tailPlan.postCount, ctx)) {
        lockedTailPlanPostCount = workingPrev.tailPlan.postCount;
      }
    } else if (
      nativeTailPlanValidFallback &&
      !cutsVerifiedChatTurn(rawList, rawCurrPart, workingPrev.tailPlan.postCount, ctx)
    ) {
      lockedTailPlanPostCount = workingPrev.tailPlan.postCount;
    }
  }

  const effectivePostCount =
    fixed > 0 ? fixed : Math.max(detectedShiftedPostCount, lockedTailPlanPostCount);
  const postCountOverride = effectivePostCount > 0 ? effectivePostCount : null;
  const prevPartForBoundary =
    workingPrev === prevScopeState
      ? prevRawPart
      : partitionMessages(workingPrev.lastRawMessages, chatMessageIds, chatMeta);
  const prevNaturalPostCount = Math.max(
    0,
    workingPrev.lastRawMessages.length - prevPartForBoundary.postChatStart
  );
  const shiftedPostInvalidated = Boolean(
    fixed == null &&
      prevPartForBoundary.fixedPostCount == null &&
      prevDetectedPost > 0 &&
      prevDetectedPost > Math.max(effectivePostCount, prevNaturalPostCount)
  );

  // Detect history relationship (normal growth vs maxContext/split-range sliding trim vs genuine deletion)
  const rewrittenHistory = detectSlidingHistory(workingPrev, postCountOverride);
  const hadPreservedHiddenUsers = Boolean(workingPrev.preservedHiddenUsers?.length);

  if (rewrittenHistory.hiddenUser) {
    workingPrev = {
      ...workingPrev,
      preservedHiddenUsers: [...(workingPrev.preservedHiddenUsers || []), rewrittenHistory.hiddenUser],
    };
  }

  let effectiveHistory = rewrittenHistory;
  let slidingSplitMeta = null;
  let pulledBackInteriorFps = [];
  let unresolvedReconciledSplit = false;
  const prevInsertedTailCount = countPreChatInsertedTailSlots(workingPrev.frozenTailSlots);
  if (
    rewrittenHistory.frontTrimmedCount > 0 &&
    rewrittenHistory.midDeletedCount === 0 &&
    !rewrittenHistory.chatCleared
  ) {
    const evictedAt = workingFrozenPreChat.findIndex(
      (m) => typeof m?.memo === 'string' && rewrittenHistory.frontTrimmedIds.has(m.memo.trim())
    );
    if (evictedAt >= 0) workingFrozenPreChat.length = evictedAt;
    const origCurrSlidingStartIdx = rewrittenHistory.currSlidingStartIdx;
    const unabsorbedRes = resolveUnabsorbedSlidingSplit(
      workingFrozenPreChat,
      workingPrev,
      rawList,
      rawCurrPart,
      rewrittenHistory,
      hoistToTop,
      prevInsertedTailCount,
      chatMessageIds,
      chatMeta
    );
    unresolvedReconciledSplit = Boolean(
      (unabsorbedRes.blockedByReconciled || unabsorbedRes.blockedByUnabsorbedPreChat) &&
        !unabsorbedRes.reconciled
    );
    const interiorRes = reconcileInteriorNonChatSlidingSplit(
      workingFrozenPreChat,
      workingPrev,
      rawList,
      rawCurrPart,
      unabsorbedRes.effectiveHistory,
      chatMessageIds,
      chatMeta,
      postCountOverride
    );
    effectiveHistory = interiorRes.effectiveHistory;
    pulledBackInteriorFps = [
      ...(unabsorbedRes.reconciledFpsOut || []),
      ...(interiorRes.pulledBackFps || []),
    ];
    slidingSplitMeta = {
      origSplit: origCurrSlidingStartIdx,
      finalSplit: effectiveHistory.currSlidingStartIdx,
      pulledBack: interiorRes.pulledBack,
      matchedInterior: interiorRes.matchedInterior,
      unabsorbed: Boolean(unabsorbedRes.unabsorbed),
      reconciled: Boolean(unabsorbedRes.reconciled),
    };
  }

  let workingFrozenSentPrefix = cloneMessages(workingPrev.frozenSentPrefix);
  // On the baseline -> Turn 1 transition when a shifted post-chat suffix is first detected,
  // trim those trailing suffix messages off the baseline frozenSentPrefix so they stay cleanly
  // in `postMessages` and never sit frozen in the middle of subsequent turns!
  const prevPostLen = workingPrev.lastPostMessages?.length || 0;
  if (
    detectedShiftedPostCount > 0 &&
    prevPostLen < detectedShiftedPostCount &&
    canTrimShiftedSuffixFromFrozenPrefix(workingPrev, detectedShiftedPostCount, hoistToTop)
  ) {
    workingFrozenSentPrefix = workingFrozenSentPrefix.slice(
      0,
      workingPrev.lastRawMessages.length - detectedShiftedPostCount
    );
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

  const currPreChatSplitIdx =
    isSlidingWindow &&
    Number.isInteger(effectiveHistory.currSlidingStartIdx) &&
    effectiveHistory.currSlidingStartIdx >= 0
      ? effectiveHistory.currSlidingStartIdx
      : null;

  const prevZone = extractPrefixZone(
    workingPrev.lastRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(effectiveHistory.firstTrimmedPrevIdx)
      ? effectiveHistory.firstTrimmedPrevIdx
      : null,
    null,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    rawList,
    chatMessageIds,
    currPreChatSplitIdx,
    chatMeta,
    postCountOverride
  );
  const nextReconciledInteriorFps = (() => {
    const prevList = Array.isArray(workingPrev.reconciledInteriorFps)
      ? workingPrev.reconciledInteriorFps
      : [];
    if (prevList.length === 0 && pulledBackInteriorFps.length === 0) return [];
    const rawScanStart = Math.min(
      currZone.preChatMessages.length,
      Math.max(0, workingFrozenPreChat.length - prevInsertedTailCount)
    );
    const rawScanEnd = currZone.preChatMessages.length + currZone.chatMessages.length;
    const currNonFrozenFps = new Set();
    for (let i = rawScanStart; i < rawScanEnd; i++) {
      const m = rawList[i];
      if (!m || isJevcacheSyntheticMessage(m)) continue;
      currNonFrozenFps.add(messageFingerprint(m));
    }
    const kept = [];
    const seen = new Set();
    for (const fp of [...prevList, ...pulledBackInteriorFps]) {
      if (!fp || seen.has(fp) || !currNonFrozenFps.has(fp)) continue;
      seen.add(fp);
      kept.push(fp);
    }
    return kept.length > 64 ? kept.slice(-64) : kept;
  })();
  const reconciledLeadingEditedNonSliding = (() => {
    if (isSlidingWindow || unresolvedReconciledSplit) return false;
    const prevReconciled = Array.isArray(workingPrev.reconciledInteriorFps)
      ? workingPrev.reconciledInteriorFps.filter(Boolean)
      : [];
    if (prevReconciled.length === 0) return false;
    const prevRecSet = new Set(prevReconciled);
    const rawFrozenEnd = Math.max(0, workingFrozenPreChat.length - prevInsertedTailCount);
    const prevLeadReconciled = [];
    const prevRaw = workingPrev.lastRawMessages || [];
    for (let i = rawFrozenEnd; i < Math.min(prevZone.preChatMessages.length, prevRaw.length); i++) {
      const pm = prevRaw[i];
      if (!pm || isJevcacheSyntheticMessage(pm)) continue;
      const fp = messageFingerprint(pm);
      if (prevRecSet.has(fp)) prevLeadReconciled.push({ msg: pm, fp });
    }
    if (prevLeadReconciled.length === 0) return false;
    const currLeadFps = new Set();
    const currLeadMsgs = [];
    for (let i = rawFrozenEnd; i < currZone.preChatMessages.length; i++) {
      const cm = rawList[i];
      if (!cm || isJevcacheSyntheticMessage(cm)) continue;
      currLeadFps.add(messageFingerprint(cm));
      currLeadMsgs.push(cm);
    }
    const currChatMsgs = currZone.chatMessages.filter((m) => m && !isJevcacheSyntheticMessage(m));
    for (const prevCard of prevLeadReconciled) {
      if (currLeadFps.has(prevCard.fp)) continue;
      if (
        currLeadMsgs.length > 0 ||
        currChatMsgs.some(
          (cm) => messageFingerprint(cm) === prevCard.fp || hasMovingCardContinuity(prevCard.msg, cm)
        )
      ) {
        return true;
      }
    }
    return false;
  })();
  const slidingPreChatMovedToChat = (() => {
    if (!isSlidingWindow || unresolvedReconciledSplit) return false;
    const currPreFps = new Set();
    for (const m of currZone.preChatMessages) {
      if (!m || isJevcacheSyntheticMessage(m)) continue;
      currPreFps.add(messageFingerprint(m));
    }
    const currChatSet = new Set(rawCurrPart.chatIndices);
    const currChatOffset = currZone.preChatMessages.length;
    const currChatNonChatFps = new Set();
    const currChatNonChatMsgs = [];
    for (let idx = 0; idx < currZone.chatMessages.length; idx++) {
      const m = currZone.chatMessages[idx];
      const currRawIdx = currChatOffset + idx;
      if (
        !m ||
        isJevcacheSyntheticMessage(m) ||
        currChatSet.has(currRawIdx) ||
        currRawIdx <= currZone.part.chatStart
      ) {
        continue;
      }
      currChatNonChatFps.add(messageFingerprint(m));
      currChatNonChatMsgs.push({ msg: m, fp: messageFingerprint(m) });
    }
    if (currChatNonChatFps.size === 0) return false;
    const prevChatSet = new Set(prevZone.part.chatIndices);
    const prevChatNonChatFps = new Set();
    const prevChatNonChatMsgs = [];
    const prevChatOffset = prevZone.preChatMessages.length;
    for (let idx = 0; idx < prevZone.chatMessages.length; idx++) {
      const m = prevZone.chatMessages[idx];
      if (!m || isJevcacheSyntheticMessage(m) || prevChatSet.has(prevChatOffset + idx)) continue;
      prevChatNonChatFps.add(messageFingerprint(m));
      prevChatNonChatMsgs.push(m);
    }
    const prevPreLimit = Math.min(prevZone.preChatMessages.length, prevZone.part.chatStart);
    for (let i = 0; i < prevPreLimit; i++) {
      const pm = prevZone.preChatMessages[i];
      if (!pm || isJevcacheSyntheticMessage(pm) || prevChatSet.has(i)) continue;
      const fp = messageFingerprint(pm);
      if (currPreFps.has(fp)) continue;
      if (currChatNonChatFps.has(fp)) return true;
      if (currZone.preChatMessages.some((cp) => cp && !isJevcacheSyntheticMessage(cp) && hasMovingCardContinuity(pm, cp))) {
        continue;
      }
      const contMatches = currChatNonChatMsgs.filter(
        (cand) =>
          !prevChatNonChatFps.has(cand.fp) &&
          !prevChatNonChatMsgs.some((pc) => hasMovingCardContinuity(pc, cand.msg)) &&
          hasMovingCardContinuity(pm, cand.msg)
      );
      if (contMatches.length === 1) return true;
    }
    return false;
  })();
  const growingShiftBoundary =
    !isSlidingWindow && rewrittenHistory.growingMarkerShift
      ? resolveGrowingMarkerShiftBoundary(
          workingPrev.lastRawMessages,
          rawList,
          prevZone,
          currZone,
          workingPrev.growingShiftHistoryStart ?? null,
          chatMeta
        )
      : null;
  const activeTurnIds = new Set(
    currZone.part.chatIndices.map(
      (i) => currZone.part.rescuedAnchors.get(i) || getTurnMessageId(rawList[i], i)
    )
  );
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
    effectiveHistory,
    postCountOverride,
    chatMeta
  );

  // Compare against the previous emission after accounting for sliding or a newly identified suffix.
  const expectedPrefix = snapshotBeforeThisTurn.frozenSentPrefix.slice(
    0, isSlidingWindow ? workingFrozenPreChat.length : workingFrozenSentPrefix.length
  );
  if (checkPoolLimitExceeded?.(workingPrev)) {
    return {
      outcome: 'pool_limit_early_exit',
      reason: 'lorebook_pool_limit',
      messages: cloneMessages(originalMessages || rawList),
      nextScopeState: workingPrev,
      prefixPreserved: false,
      jevResult: null,
    };
  }
  const activeIdxInPost = ctx.activeNeg > 0 ? currZone.postMessages.length - ctx.activeNeg : -1;
  const effectivePostBudget =
    tailOptEnabled && currZone.postMessages.length && typeof postBudgetFor === 'function'
      ? postBudgetFor(
          {
            epochId: workingPrev.epochId,
            beforeLastTurn: snapshotBeforeThisTurn,
            detectedPostCount: detectedShiftedPostCount,
          },
          activeIdxInPost < 0 ? activeUser : null
        )
      : DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS;

  // ============================================================================
  // Step 4.5 — Call #1: Epoch Tail Layout Planner (cached in scopeState.tailPlan)
  //            Runs on BOTH shifted post-suffixes AND native postMessages (even in sliding window!)
  // ============================================================================
  const jevTracker = createJevTracker();
  let jevCallsUsed = 0;
  let authErrorRes = null;
  let activeTailPlan = null;
  let activeFrozenTailSlots = [];
  let plannedPost = null;
  const workingTopSystemChars = Number(workingPrev.topSystemChars || 0);

  const keeps = resolveChurnKeeps(currZone.postMessages, workingPrev.tailChurn);
  ctx.churnKeepIndices = keeps.indices;
  const tailInvalidDiag = {};
  if (tailOptEnabled && (currTailCheckCount || tailPlanPostCount || workingPrev.tailPlan || workingPrev.frozenTailSlots?.length)) {
    if (
      workingPrev.tailPlan &&
      (!hasActiveSlots || !currTailCheckCount ||
        validateTailPlan(workingPrev.tailPlan, rawList, currTailCheckCount, ctx, tailInvalidDiag))
    ) {
      // Reuse existing validated Epoch tail layout (0 Jev calls!)
      activeTailPlan = workingPrev.tailPlan;
      activeFrozenTailSlots = Array.isArray(workingPrev.frozenTailSlots)
        ? workingPrev.frozenTailSlots
        : [];
    } else if (workingPrev.tailPlan && workingPrev.frozenTailSlots?.length > 0) {
      // A previously baked tailPlan (preChat or dynamicAppend) is no longer valid (e.g. a frozen
      // slot gained a cache breakpoint or changed role): rebase cleanly instead of duplicating frozen + live cards.
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        'tail_plan_invalidated',
        workingPrev,
        null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        null
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        chatMeta,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        jevTracker,
        jevCallsUsed,
        postBudgetFor,
        authCooldownActive,
        nowMs,
      });
      const fresh = opt.state;
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: 'tail_plan_invalidated',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: rawList.length,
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
          ...(opt.keptTailTokens !== null ? { keptTailTokens: opt.keptTailTokens } : {}),
          ...(settings?.debugLogging && tailInvalidDiag.reason
            ? { tailInvalidReason: tailInvalidDiag.reason }
            : {}),
          jevCallsUsed: opt.jevCallsUsed,
          ...(opt.jevTracker?.stages?.length
            ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
            : {}),
        },
      };
    } else if (
      tailPlanPostCount > 0 &&
      workingPrev.ledger.turns.length === 0 &&
      !workingPrev.frozenTailSlots?.length &&
      hasUsableProviderConfig(settings, apiKey) &&
      typeof evaluateTailLayoutFn === 'function' &&
      jevCallsUsed < maxJevCalls &&
      (maxJevCalls >= 2 || fastPath.isFastPath) &&
      historyTokens(currZone.postMessages) > effectivePostBudget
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
        ctx
      );

      excludeChurnKeeps(analysis, currZone.postMessages, keeps.indices);
      if (analysis.candidateSlots.length > 0 && !authCooldownActive) {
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
        jevCallsUsed += layoutRes?.callCount || 1;
        recordJevStage(jevTracker, 'tail_layout', layoutRes, { fatal: false });
        if (layoutRes && !layoutRes.ok && layoutRes.reason === 'auth_error') {
          authErrorRes = layoutRes;
        }

        if (layoutRes && layoutRes.ok) {
          const planned = buildTailPlanFromDecisions(
            analysis,
            layoutRes.decisions,
            tailPlanPostCount,
            nowMs,
            detectedShiftedPostCount > 0 ? 'shifted_post' : 'native_post'
          );
          const hasPriorNonSystemChat =
            hasNonSystem(isSlidingWindow ? workingFrozenPreChat : workingFrozenSentPrefix) ||
            hasNonSystem(currZone.chatMessages, hoistToTop);
          plannedPost = buildFrozenTailSlotsFromPlan(planned, rawList, {
            dynamicAppend: true,
            rawPostMessages: currZone.postMessages,
            hasPriorNonSystem: hasPriorNonSystemChat,
            ctx,
          });
          activeTailPlan = planned;
          activeFrozenTailSlots = plannedPost.frozenTailSlots;
        }
      } else if (keeps.indices.size) {
        activeTailPlan = buildTailPlanFromDecisions(
          analysis, [], tailPlanPostCount, nowMs, detectedShiftedPostCount > 0 ? 'shifted_post' : 'native_post'
        );
      }
    }
  }

  let newlyDynamicFrozenCount = 0;
  const tailPlanJustCreated = plannedPost !== null;

  const partitionOutPost = (rawPost, { allowDynamicFreeze = false } = {}) => {
    const hasPriorNonSystem =
      hasNonSystem(isSlidingWindow ? workingFrozenPreChat : workingFrozenSentPrefix) ||
      hasNonSystem(currZone.chatMessages, hoistToTop) ||
      ((isSlidingWindow || tailPlanJustCreated) &&
        Boolean(activeFrozenTailSlots?.some(
          (s) => s.dynamicAppend && s.baseMessage && (s.baseMessage.role !== 'system' || hoistToTop)
        )));
    // Keep Call #1's exact partition so the budget pass sees only remaining cards.
    const parted = plannedPost ?? partitionPostMessagesByTailPlan(rawPost, activeTailPlan, {
      hasPriorNonSystem,
      ctx,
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

    let dyn;
    if (canDynamicFreeze) {
      dyn = freezeHeavyKeptTailSlots(rawPost, parted, {
        activeTailPlan,
        churnKeepIndices: keeps.indices,
        churnKeepTokens: keeps.tokens,
        activeFrozenTailSlots,
        hasPriorNonSystem,
        chatMessageIds,
        chatMeta,
        activeTurnIndexInPost: activeIdxInPost,
        hoistToTop,
        deadzoneBudgetTokens: effectivePostBudget,
        nowMs,
      });
      if (dyn.changed) {
        if (!activeTailPlan && detectedShiftedPostCount > 0) dyn.nextTailPlan.source = 'shifted_post';
        activeTailPlan = dyn.nextTailPlan;
        activeFrozenTailSlots = dyn.nextFrozenTailSlots;
        if (tailPlanJustCreated) {
          // Interleave planned and budget-selected bases in original post order.
          activeFrozenTailSlots.sort(
            (a, b) => (b.preferredNegOffset ?? b.negOffset) - (a.preferredNegOffset ?? a.negOffset)
          );
        }
      }
    }

    const added = tailPlanJustCreated ? activeFrozenTailSlots : dyn?.newlyFrozenSlots ?? [];
    newlyDynamicFrozenCount = added.length;
    const appended = tailPlanJustCreated
      ? collectPinnedDynamicTailMessages(added, hoistToTop)
      : { messages: dyn?.appendedMessages ?? [], demotedCount: dyn?.dynamicSealedCount ?? 0 };
    const sealed = dyn?.changed
      ? { messages: dyn.keptPostMessages, demotedCount: dyn.sealedPostCount }
      : sealPostPreChatSystemRoles(parted.keptPostMessages, hoistToTop);
    return {
      ...parted,
      keptPostMessages: sealed.messages,
      keptOriginalIndices: dyn?.keptOriginalIndices ?? parted.keptOriginalIndices,
      keptEstimatedTokens: dyn?.keptEstimatedTokens ?? parted.keptEstimatedTokens,
      sealedPostCount: sealed.demotedCount,
      dynamicAppendedMessages: appended.messages,
      dynamicSealedCount: appended.demotedCount,
      newlyDynamicNegOffsets: added.length ? new Set(added.map((s) => s.negOffset)) : null,
    };
  };

  const effectivePrevForReset =
    workingFrozenPreChat.length !== (workingPrev.frozenPreChat?.length || 0)
      ? { ...workingPrev, frozenPreChat: workingFrozenPreChat }
      : workingPrev;

  const advanceChurn = (postPart, stats = [], deltaTokByNeg) => {
    for (const stat of stats) stat.deltaTok = deltaTokByNeg?.get(stat.neg) ?? 0;
    if (!tailOptEnabled || reroll.isReroll || isContinue) return;
    if (!stats.length && !workingPrev.tailChurn) return;
    const next = observeTailChurn(
      workingPrev.tailChurn, stats, activeFrozenTailSlots, currZone.postMessages, postPart.matchedByNegOffset
    );
    workingPrev = { ...workingPrev };
    if (Object.keys(next).length) workingPrev.tailChurn = next;
    else delete workingPrev.tailChurn;
  };

  const buildDiag = (diffSum = null, extraPostPart = null, pinnedCount = null, sealedTailCount = 0) => {
    const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
      countTailSlotKinds(activeFrozenTailSlots);
    const totalSealedSystem =
      (extraPostPart?.sealedPostCount || 0) +
      (extraPostPart?.dynamicSealedCount || 0) +
      Number(sealedTailCount || 0);
    return {
      totalMsgs: rawList.length,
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
      ...(rewrittenHistory.anonOpeningMutated ? { anonOpeningMutated: true } : {}),
      promotedSystem: Number(workingPrev.promotedSystemCount || 0),
      hoistedSystem: Number(workingPrev.hoistedSystemCount || 0),
      ...(totalSealedSystem > 0 ? { sealedTailSystem: totalSealedSystem } : {}),
      topSystemChars: workingTopSystemChars,
      hoistedTailSlots,
      frozenMemorySlots,
      ...(dynamicFrozenSlots > 0 ? { dynamicFrozenSlots } : {}),
      ...(newlyDynamicFrozenCount > 0 ? { newlyDynamicFrozen: newlyDynamicFrozenCount } : {}),
      pinnedSlidingTurns:
        pinnedCount ?? (workingPrev.ledger?.turns || []).filter((t) => t?.pinnedToPrefix).length,
      ...(extraPostPart ? { keptTailTokens: extraPostPart.keptEstimatedTokens } : {}),
      ...(settings?.debugLogging && extraPostPart
        ? (() => {
            const rawPost = currZone.postMessages;
            const postStartInRaw = rawList.length - (Array.isArray(rawPost) ? rawPost.length : 0);
            const activeIdxInPost =
              Number.isInteger(activeUser?.index) && activeUser.index >= postStartInRaw
                ? activeUser.index - postStartInRaw
                : -1;
            const keptTailDiag = summarizeKeptTailReasons(
              rawPost,
              extraPostPart.keptOriginalIndices,
              {
                activeTailPlan,
                churnKeepIndices: keeps.indices,
                activeTurnIndexInPost: activeIdxInPost,
                chatMessageIds,
                chatMeta,
              }
            );
            return keptTailDiag ? { keptTailDiag } : {};
          })()
        : {}),
      jevCallsUsed,
      ...(jevTracker.stages.length > 0
        ? { jevStages: jevTracker.stages.map((s) => s.stage) }
        : {}),
      ...(settings?.debugLogging && isSlidingWindow && slidingSplitMeta
        ? { slidingSplitDiag: slidingSplitMeta }
        : {}),
      ...(diffSum
        ? {
            hunkCount: diffSum.hunks.length,
            ...(diffSum.multimodalPenaltyCount > 0
              ? { multimodalPenaltyCount: diffSum.multimodalPenaltyCount }
              : {}),
            changeRatio: Number((diffSum.changeRatio || 0).toFixed(4)),
            ...(diffSum.shiftedTailInPrefix > 0
              ? { shiftedTailInPrefix: diffSum.shiftedTailInPrefix }
              : {}),
            ...(settings?.debugLogging !== false && diffSum.continuityFallbackMatched > 0
              ? { continuityFallbackMatched: diffSum.continuityFallbackMatched }
              : {}),
            ...(diffSum.preChatMovedToChat
              ? { preChatMovedToChat: diffSum.preChatMovedToChat }
              : {}),
            ...(settings?.debugLogging !== false && diffSum.interiorMovedExact > 0
              ? { interiorMovedExact: diffSum.interiorMovedExact }
              : {}),
            ...(settings?.debugLogging !== false && diffSum.interiorMovedEdited > 0
              ? { interiorMovedEdited: diffSum.interiorMovedEdited }
              : {}),
            ...(settings?.debugLogging !== false && diffSum.movingCardMiss
              ? { movingCardMiss: diffSum.movingCardMiss }
              : {}),
            ...(Array.isArray(diffSum.tailSlotStats) && diffSum.tailSlotStats.length > 0
              ? { tailSlotDiff: diffSum.tailSlotStats }
              : {}),
          }
        : {}),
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
      ctx,
    });

  if (fastPath.isFastPath && !frozenTailChanged) {
    const preReset = evaluatePreJevEpochReset({
      prevScopeState: effectivePrevForReset,
      currRawMessages: rawList,
      diffSummary: null,
      rewrittenHistory,
      chatMessageIds,
      chatMeta,
      settings,
      postCountOverride,
      shiftedPostInvalidated,
      growingShiftBoundary,
      historyBudgetContext,
      unresolvedReconciledSplit: unresolvedReconciledSplit || reconciledLeadingEditedNonSliding,
      slidingPreChatMovedToChat,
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
        activeTailPlan
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        chatMeta,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        jevTracker,
        jevCallsUsed,
        postBudgetFor,
        resetReason: preReset.reason,
        authCooldownActive,
        nowMs,
      });
      const fresh = opt.state;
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
          ...buildDiag(),
          preChatCount: fresh.frozenPreChat.length,
          ...(preReset.ledgerEvict && { ledgerEvict: preReset.ledgerEvict }),
          ...(preReset.deleteDiag && { deleteDiag: preReset.deleteDiag }),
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

    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    updateLedgerTurnRawPositions(nextLedger, workingPrev.lastRawMessages, rawList, growingShiftBoundary);
    if (
      ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
        rewrittenHistory.growingMarkerShift ||
        rewrittenHistory.anonOpeningMutated) &&
      currZone.part.firstChatId
    ) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    const postPart = partitionOutPost(fastPath.postMessages, { allowDynamicFreeze: true });
    advanceChurn(postPart);
    let nextFrozenPrefix;
    let pinnedCount = 0;
    let fastSealedTailCount = 0;

    if (fastPath.slidingWindow) {
      const { pinnedTurns, anchoredTurns } = partitionSlidingLedgerTurns(
        nextLedger,
        activeTurnIds,
        activeUser.id
      );
      pinnedCount = pinnedTurns.length;
      nextLedger.firstChatId = currZone.part.firstChatId;

      const slidingChat = assembleSlidingChatWithDeltas(
        currZone.chatMessages,
        currZone.preChatMessages.length,
        pinnedTurns,
        anchoredTurns,
        activeUser.id,
        '',
        settings?.insertPosition || 'before_last_user'
      );
      const pinnedDyn = collectPinnedDynamicTailMessages(
        activeFrozenTailSlots,
        hoistToTop,
        postPart.newlyDynamicNegOffsets
      );
      const sealedSliding = sealPostPreChatSystemRoles(slidingChat, hoistToTop);
      fastSealedTailCount = sealedSliding.demotedCount + pinnedDyn.demotedCount;
      nextFrozenPrefix = [
        ...workingFrozenPreChat,
        ...pinnedDyn.messages,
        ...sealedSliding.messages,
        ...postPart.dynamicAppendedMessages,
      ];
    } else {
      const sealedNewTail = sealPostPreChatSystemRoles(fastPath.newTailMessages, hoistToTop);
      fastSealedTailCount = sealedNewTail.demotedCount;
      nextFrozenPrefix = [
        ...cloneMessages(workingFrozenSentPrefix),
        ...sealedNewTail.messages,
        ...postPart.dynamicAppendedMessages,
      ];
    }
    const verify = findCommonPrefix(expectedPrefix, nextFrozenPrefix);

    if (nextLedger.turns.length > 0 && !reroll.isReroll) {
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
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );

    const outMessages = [...nextFrozenPrefix, ...postPart.keptPostMessages];
    const finalizedJev = finalizeJevTracker(jevTracker);
    const tailOptimizedNow = tailPlanJustCreated && activeFrozenTailSlots.length > 0;
    const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
      countTailSlotKinds(activeFrozenTailSlots);

    const nextScopeState = {
      ...workingPrev,
      frozenPreChat: workingFrozenPreChat,
      frozenSentPrefix: nextFrozenPrefix,
      tailOptimizationEnabled: tailOptEnabled,
      tailPlan: activeTailPlan,
      frozenTailSlots: activeFrozenTailSlots,
      topSystemChars: workingTopSystemChars,
      detectedPostCount: detectedShiftedPostCount,
      lastRawMessages: cloneMessages(rawList),
      lastRawHash: currRawHash,
      lastPostMessages: postPart.keptPostMessages,
      lastActiveUserId: activeUser.id,
      lastActiveUserHash: activeUser.messageHash,
      lastStoreMessageCount: currStoreCount,
      lastRequestAtMs: nowMs,
      growingShiftHistoryStart: growingShiftBoundary ? growingShiftBoundary.currHistoryStart : null,
      knownTurnFingerprints: collectKnownTurnFingerprints(
        rawList,
        chatMessageIds,
        chatMeta,
        workingPrev.knownTurnFingerprints
      ),
      beforeLastTurn: snapshotBeforeThisTurn,
      reconciledInteriorFps:
        nextReconciledInteriorFps.length > 0 ? nextReconciledInteriorFps : undefined,
      turnHistory: nextTurnHistory,
      blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
      ledger: nextLedger,
    };
    if (!nextScopeState.reconciledInteriorFps) delete nextScopeState.reconciledInteriorFps;
    if (fastPath.slidingWindow && nextScopeState.preservedHiddenUsers) {
      delete nextScopeState.preservedHiddenUsers;
    }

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
      nextScopeState,
      prefixPreserved: verify.preserved,
      jevResult: finalizedJev,
      diag: buildDiag(null, postPart, pinnedCount, fastSealedTailCount),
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
    chatMeta,
    lorebookHints,
    hiddenLiveChatIds: effectiveHistory.hiddenLiveChatIds,
    hasPreservedHiddenUsers: hadPreservedHiddenUsers,
    frontTrimmedIds: isSlidingWindow ? effectiveHistory.frontTrimmedIds : new Set(),
    prevPreChatSplitIdx: isSlidingWindow ? effectiveHistory.firstTrimmedPrevIdx : null,
    currPreChatSplitIdx,
    anonOpeningMutated: Boolean(effectiveHistory.anonOpeningMutated),
    growingShiftPrevLastIdx: growingShiftBoundary ? growingShiftBoundary.matchedLastIdx : null,
    postCountOverride,
    debugLogging: settings?.debugLogging !== false,
  });

  let frozenTailSlotContents = null;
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
        ctx,
      }
    );
    frozenTailSlotContents = tailSlotDiff.matchedSlotContents || null;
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
      diffSummary.tailSlotStats = tailSlotDiff.slotStats.map((s) => ({ ...s, deltaTok: null }));
    }
  }

  if ((authErrorRes || authCooldownActive) && diffSummary.hunks.length > 0) {
    if (authErrorRes) {
      jevTracker.fatalError = {
        reason: 'auth_error',
        httpStatus: authErrorRes.httpStatus || null,
        error: authErrorRes.error || 'Jev 인증 실패',
      };
    }
    const fresh = buildBaselineState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      workingPrev.blueprint || null,
      workingPrev.turnHistory || [],
      chatMeta,
      detectedShiftedPostCount,
      'off',
      false,
      false,
      null
    );
    return {
      outcome: 'fail_open',
      reason: 'auth_error',
      error: authErrorRes?.error || 'Jev 인증 쿨다운 중',
      messages: cloneMessages(rawList),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(jevTracker),
      diag: {
        ...buildDiag(diffSummary),
        ...(authCooldownActive && !authErrorRes ? { authCooldown: true } : {}),
      },
    };
  }

  // 7. Pre-Jev automatic Epoch Reset check (saves Call #2 when reset is already required!)
  const preJevExtraIso =
    typeof lorebookExtraTokFor === 'function'
      ? lorebookExtraTokFor(workingPrev)
      : workingPrev.lastActiveLorebookMsg
        ? historyTokens([workingPrev.lastActiveLorebookMsg])
        : 0;
  const preJevAssembledEst = isSlidingWindow
    ? historyTokens(workingFrozenPreChat) +
      historyTokens(
        collectPinnedLorebookPoolMessages(workingPrev.lorebookPool, workingFrozenPreChat)
      ) +
      historyTokens(currZone.chatMessages) +
      (effectivePrevForReset.ledger?.totalDeltaTokens || 0) +
      historyTokens(workingPrev.lastPostMessages || []) +
      preJevExtraIso
    : historyTokens(workingFrozenSentPrefix) +
      historyTokens(diffSummary.newTailMessages || []) +
      historyTokens(workingPrev.lastPostMessages || []) +
      preJevExtraIso;
  const preJevBudgetContext = historyBudgetContext
    ? {
        ...historyBudgetContext,
        projectedContextTokens: Math.max(
          historyBudgetContext.projectedContextTokens,
          preJevAssembledEst
        ),
      }
    : null;
  const preReset = evaluatePreJevEpochReset({
    prevScopeState: effectivePrevForReset,
    currRawMessages: rawList,
    diffSummary,
    rewrittenHistory,
    chatMessageIds,
    chatMeta,
    settings,
    postCountOverride,
    shiftedPostInvalidated,
    growingShiftBoundary,
    historyBudgetContext: preJevBudgetContext,
    unresolvedReconciledSplit: unresolvedReconciledSplit || reconciledLeadingEditedNonSliding,
    slidingPreChatMovedToChat,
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
      activeTailPlan
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      chatMeta,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      postBudgetFor,
      resetReason: preReset.reason,
      authCooldownActive,
      nowMs,
    });
    const fresh = opt.state;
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
        multimodalPenaltyCount: diffSummary.multimodalPenaltyCount,
        changeRatio: diffSummary.changeRatio,
      },
      diag: {
        ...buildDiag(diffSummary),
        preChatCount: fresh.frozenPreChat.length,
        ...(preReset.ledgerEvict && { ledgerEvict: preReset.ledgerEvict }),
        ...(preReset.deleteDiag && { deleteDiag: preReset.deleteDiag }),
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

  // If diff yielded zero hunks and zero baseline re-activation refs (e.g., only RAG re-ranking
  // or trailing post-chat instruction changed while semantic prefix stayed identical)
  if (diffSummary.hunks.length === 0 && !(diffSummary.baselineRefs?.length > 0)) {
    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    updateLedgerTurnRawPositions(nextLedger, workingPrev.lastRawMessages, rawList, growingShiftBoundary);
    if (
      ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
        rewrittenHistory.growingMarkerShift ||
        rewrittenHistory.anonOpeningMutated) &&
      currZone.part.firstChatId
    ) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    const postPart = partitionOutPost(diffSummary.postMessages, { allowDynamicFreeze: true });
    advanceChurn(postPart, diffSummary.tailSlotStats);
    let nextFrozenPrefix;
    let pinnedCount = 0;
    let zeroHunkSealedTailCount = 0;
    if (isSlidingWindow) {
      const { pinnedTurns, anchoredTurns } = partitionSlidingLedgerTurns(
        nextLedger,
        activeTurnIds,
        activeUser.id
      );
      pinnedCount = pinnedTurns.length;
      nextLedger.firstChatId = currZone.part.firstChatId;
      const slidingChat = assembleSlidingChatWithDeltas(
        currZone.chatMessages,
        currZone.preChatMessages.length,
        pinnedTurns,
        anchoredTurns,
        activeUser.id,
        '',
        settings?.insertPosition || 'before_last_user'
      );
      const pinnedDyn = collectPinnedDynamicTailMessages(
        activeFrozenTailSlots,
        hoistToTop,
        postPart.newlyDynamicNegOffsets
      );
      const sealedSliding = sealPostPreChatSystemRoles(slidingChat, hoistToTop);
      zeroHunkSealedTailCount = sealedSliding.demotedCount + pinnedDyn.demotedCount;
      nextFrozenPrefix = [
        ...workingFrozenPreChat,
        ...pinnedDyn.messages,
        ...sealedSliding.messages,
        ...postPart.dynamicAppendedMessages,
      ];
    } else {
      const sealedNewTail = sealPostPreChatSystemRoles(diffSummary.newTailMessages, hoistToTop);
      zeroHunkSealedTailCount = sealedNewTail.demotedCount;
      nextFrozenPrefix = [
        ...cloneMessages(workingFrozenSentPrefix),
        ...sealedNewTail.messages,
        ...postPart.dynamicAppendedMessages,
      ];
    }
    const verify = findCommonPrefix(expectedPrefix, nextFrozenPrefix);
    const nextTurnHistory = appendTurnHistory(
      workingPrev.turnHistory,
      createTurnHistoryEntry({
        currRawMessages: rawList,
        chatMessageIds,
        diffSummary: null,
        slidingWindow: isSlidingWindow,
        preChatSplitIdx: currPreChatSplitIdx,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );
    const outMessages = [...nextFrozenPrefix, ...postPart.keptPostMessages];
    const tailOptimizedNow = tailPlanJustCreated && activeFrozenTailSlots.length > 0;
    const nextScopeState = {
      ...workingPrev,
      frozenPreChat: workingFrozenPreChat,
      frozenSentPrefix: nextFrozenPrefix,
      tailOptimizationEnabled: tailOptEnabled,
      tailPlan: activeTailPlan,
      frozenTailSlots: activeFrozenTailSlots,
      topSystemChars: workingTopSystemChars,
      detectedPostCount: detectedShiftedPostCount,
      lastRawMessages: cloneMessages(rawList),
      lastRawHash: currRawHash,
      lastPostMessages: postPart.keptPostMessages,
      lastActiveUserId: activeUser.id,
      lastActiveUserHash: activeUser.messageHash,
      lastStoreMessageCount: currStoreCount,
      lastRequestAtMs: nowMs,
      growingShiftHistoryStart: growingShiftBoundary ? growingShiftBoundary.currHistoryStart : null,
      knownTurnFingerprints: collectKnownTurnFingerprints(
        rawList,
        chatMessageIds,
        chatMeta,
        workingPrev.knownTurnFingerprints
      ),
      beforeLastTurn: snapshotBeforeThisTurn,
      reconciledInteriorFps:
        nextReconciledInteriorFps.length > 0 ? nextReconciledInteriorFps : undefined,
      turnHistory: nextTurnHistory,
      blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
      ledger: nextLedger,
    };
    if (!nextScopeState.reconciledInteriorFps) delete nextScopeState.reconciledInteriorFps;
    if (isSlidingWindow && nextScopeState.preservedHiddenUsers) {
      delete nextScopeState.preservedHiddenUsers;
    }
    return {
      outcome: tailOptimizedNow ? 'relocated' : 'fast_path',
      reason: tailOptimizedNow
        ? 'tail_layout_optimized'
        : newlyDynamicFrozenCount > 0
          ? 'dynamic_tail_frozen'
          : 'post_chat_only_change',
      messages: outMessages,
      nextScopeState,
      prefixPreserved: verify.preserved,
      jevResult: finalizeJevTracker(jevTracker),
      diag: buildDiag(diffSummary, postPart, pinnedCount, zeroHunkSealedTailCount),
    };
  }

  // 8. Build 3-turn volatility profile & match against confirmed caching blueprint before Call #2
  const threeTurnProfile = buildThreeTurnProfile({
    prevTurnHistory: workingPrev.turnHistory,
    currRawMessages: rawList,
    chatMessageIds,
    diffSummary,
    slidingWindow: isSlidingWindow,
    preChatSplitIdx: currPreChatSplitIdx,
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
      const fresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        workingPrev.blueprint || null,
        workingPrev.turnHistory || [],
        chatMeta,
        detectedShiftedPostCount,
        'off',
        false,
        false,
        null
      );
      return {
        outcome: 'fail_open',
        reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
        messages: cloneMessages(rawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(jevTracker),
        diag: buildDiag(diffSummary),
      };
    }

    const remainingCallsBeforeCall2 = Math.max(1, maxJevCalls - jevCallsUsed);
    const maxHunksPerWidenedBatch = 12;
    const shouldReserveForCall3 =
      settings?.adaptiveTailRefinement !== false &&
      typeof evaluateTailRefinementFn === 'function' &&
      remainingCallsBeforeCall2 >= 2 &&
      hunksNeedingJev.length <= (remainingCallsBeforeCall2 - 1) * maxHunksPerWidenedBatch;
    const remainingBatchesForCall2 = shouldReserveForCall3
      ? remainingCallsBeforeCall2 - 1
      : remainingCallsBeforeCall2;
    const diffJevRes = await evaluateJevFn({
      hunks: hunksNeedingJev.map((x) => x.hunk),
      apiKey,
      settings,
      threeTurnProfile,
      maxBatches: remainingBatchesForCall2,
      maxCalls: remainingCallsBeforeCall2,
    });
    jevCallsUsed += diffJevRes?.callCount ?? 1;
    recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: true });

    if (!diffJevRes || !diffJevRes.ok) {
      const fresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        workingPrev.blueprint || null,
        workingPrev.turnHistory || [],
        chatMeta,
        detectedShiftedPostCount,
        'off',
        false,
        false,
        null
      );
      return {
        outcome: 'fail_open',
        reason: diffJevRes?.reason || 'jev_error',
        error: diffJevRes?.error || 'Jev 호출 실패',
        messages: cloneMessages(rawList),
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
    const fresh = buildResetState(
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
      activeTailPlan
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
        ...buildDiag(diffSummary),
        preChatCount: fresh.frozenPreChat.length,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        ...(settings?.debugLogging && postReset.diag ? { jevRebaseDiag: postReset.diag } : {}),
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
    hunkTrajectories: threeTurnProfile?.hunkTrajectories || {},
    resolvedModel: jevTracker.resolvedModel || workingPrev.blueprint?.resolvedModel || '',
    nowMs,
  });

  const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
  if (
    ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
      rewrittenHistory.growingMarkerShift ||
      rewrittenHistory.anonOpeningMutated) &&
    currZone.part.firstChatId
  ) {
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  let slidingPinnedTurns = [];
  let slidingAnchoredTurns = [];
  if (isSlidingWindow) {
    const parted = partitionSlidingLedgerTurns(nextLedger, activeTurnIds, activeUser.id);
    slidingPinnedTurns = parted.pinnedTurns;
    slidingAnchoredTurns = parted.anchoredTurns;
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  const carriedEvictedItems = [];

  const priorLatestByKey = new Map();
  const textByLabel = new Map();
  const latestFieldOrderByMsgSection = new Map();
  const latestFieldOrderByMsgDescendant = new Map();
  const latestFieldOrderByMsgAny = new Map();
  const latestUnlabeledLineOrderByMsg = new Map();
  const latestKeyOrder = new Map();
  let ledgerItemOrder = 0;
  for (const turn of nextLedger.turns) {
    for (const item of turn.items || []) {
      if (item.mode === 'baseline_ref') continue;
      ledgerItemOrder += 1;
      if (typeof item.text === 'string' && item.contentLabel) {
        textByLabel.set(item.contentLabel, item.text);
      }
      const secOrigin = deriveSectionOriginFromLedgerItem(item);
      const textLen = typeof item.text === 'string' ? item.text.length : Number(item.textLen || 0);
      const textTokens =
        typeof item.text === 'string'
          ? estimateTokens(item.text)
          : Number(item.textTokens || Math.ceil(textLen / 4));
      const resolvedText =
        typeof item.text === 'string'
          ? item.text
          : (priorLatestByKey.get(item.key)?.text ?? textByLabel.get(item.contentLabel) ?? null);
      priorLatestByKey.set(item.key, {
        hash: item.hash,
        contentLabel: item.contentLabel,
        shortLabel: item.shortLabel,
        sectionOrigin: secOrigin,
        textLen,
        textTokens,
        text: resolvedText,
        order: ledgerItemOrder,
      });
      latestKeyOrder.set(item.key, ledgerItemOrder);
      if (
        (item.mode === 'full' || item.mode === 'update') &&
        !REMOVAL_KEY_RE.test(item.key) &&
        !isRollingContentKey(item.key)
      ) {
        const msgKey = extractMsgKeyFromBlockKey(item.key);
        if (typeof item.text === 'string') {
          for (const lbl of extractConflictLabelsInText(item.text)) {
            latestFieldOrderByMsgSection.set(`${msgKey}\0${secOrigin}\0${lbl}`, {
              order: ledgerItemOrder,
              contentLabel: item.contentLabel,
            });
            latestFieldOrderByMsgAny.set(`${msgKey}\0${lbl}`, {
              order: ledgerItemOrder,
              contentLabel: item.contentLabel,
            });
            if (Array.isArray(item.ancestorOrigins)) {
              for (const anc of item.ancestorOrigins) {
                latestFieldOrderByMsgDescendant.set(`${msgKey}\0${anc}\0${lbl}`, {
                  order: ledgerItemOrder,
                  contentLabel: item.contentLabel,
                });
              }
            }
          }
        }
        if (Array.isArray(item.unlabeledLines)) {
          for (const li of item.unlabeledLines) {
            latestUnlabeledLineOrderByMsg.set(`${msgKey}\0${li}`, {
              order: ledgerItemOrder,
              contentLabel: item.contentLabel,
            });
          }
        }
      }
    }
  }
  const priorConflictState = {
    latestFieldOrderByMsgSection,
    latestFieldOrderByMsgDescendant,
    latestFieldOrderByMsgAny,
    latestUnlabeledLineOrderByMsg,
    latestKeyOrder,
  };
  const priorActiveByContentHash = new Map();
  for (const [key, info] of priorLatestByKey.entries()) {
    const hashSecKey = `${info.hash}\0${info.sectionOrigin || ''}`;
    if (
      info.hash &&
      info.textTokens >= MIN_EPOCH_CONTENT_REF_TOKENS &&
      !priorActiveByContentHash.has(hashSecKey)
    ) {
      priorActiveByContentHash.set(hashSecKey, { ...info, key });
    }
  }
  const tailBaselineRefs = Array.isArray(diffSummary.baselineRefs) ? diffSummary.baselineRefs : [];

  const turnLabel =
    nextLedger.turns.reduce((max, t) => Math.max(max, Number(t.label) || 0), 0) + 1;
  let ignoredCount = 0;

  // Pre-resolve candidate spans and process wider spans first so a smaller hunk contained
  // inside an already-selected block from the same message is never duplicated.
  const removedLabelPrefix = isSlidingWindow ? workingFrozenPreChat : workingFrozenSentPrefix;
  const resolvedEntries = [];
  for (let i = 0; i < diffSummary.hunks.length; i++) {
    const hunk = diffSummary.hunks[i];
    const decision = decisions[i];
    if (!decision || decision.action === 'ignore_keep_frozen') {
      ignoredCount += 1;
      continue;
    }
    const labelHunk =
      hunk.changeKind === 'removed' && !hunk.isFrozenTailSlot
        ? resolveRemovedLabelHunk(hunk, removedLabelPrefix, workingPrev.lastRawMessages)
        : hunk;
    let selectedCandidate = null;
    let blockText = '';
    if (hunk.changeKind === 'removed') {
      const label = buildSourceLabel(labelHunk, decision);
      if (hunk.shiftedPrefixTailOffset != null) {
        blockText = `(이전 컨텍스트의 일부 항목 제거됨: ${label.removedLabel})`;
        const removedSnippet = String(hunk.beforeText || '').trim().slice(0, 400);
        if (removedSnippet) blockText += `\n${removedSnippet}`;
      } else if (hunk.compactCombined) {
        blockText = `(이전 컨텍스트의 일부 항목 제거됨: ${label.removedLabel})`;
        const removedLines = String(hunk.beforeText || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
        if (removedLines.length > 0) {
          blockText += `\n${removedLines.join('\n')}`;
        }
      } else {
        blockText = `(이전 컨텍스트에서 제거/비활성화됨: ${label.removedLabel})`;
        if (hunk.updateMode === 'replace_state') {
          const removedSnippet = String(hunk.beforeText || '').trim().slice(0, 400);
          if (removedSnippet) blockText += `\n${removedSnippet}`;
        }
      }
    } else {
      selectedCandidate =
        (hunk.candidates || []).find((c) => c.level === decision.boundaryLevel) ||
        (hunk.candidates || [])[0] ||
        null;
      blockText = selectedCandidate ? selectedCandidate.text : String(hunk.afterText || '').trim();
    }
    if (!blockText) continue;
    const spanWidth = selectedCandidate ? selectedCandidate.end - selectedCandidate.start : 0;
    resolvedEntries.push({
      origOrder: i,
      hunk,
      labelHunk,
      decision,
      selectedCandidate,
      blockText,
      spanWidth,
      droppedByRefinement: false,
    });
  }

  resolvedEntries.sort((a, b) => {
    if (a.hunk.messageIndex === b.hunk.messageIndex) {
      return b.spanWidth - a.spanWidth || a.origOrder - b.origOrder;
    }
    return a.origOrder - b.origOrder;
  });

  const postPart = partitionOutPost(diffSummary.postMessages, { allowDynamicFreeze: true });
  const keptPostTokens = postPart.keptEstimatedTokens;

  let builtDelta = buildTurnItemsFromResolvedEntries(
    resolvedEntries,
    priorLatestByKey,
    carriedEvictedItems,
    turnLabel,
    priorActiveByContentHash,
    tailBaselineRefs,
    priorConflictState
  );

  // ============================================================================
  // Step 10.5 — Call #3: Conditional Adaptive Tail Refinement (NEVER drops memory_summary)
  // ============================================================================
  let refinedTightenedCount = 0;
  let refinedDroppedCount = 0;
  const largeDelta = builtDelta.deltaTokens >= 1200 || builtDelta.deltaTokens + keptPostTokens > 1800;
  const maxDeltaTokens = settings?.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens;
  const extraIsolatedTok =
    typeof lorebookExtraTokFor === 'function'
      ? lorebookExtraTokFor(workingPrev)
      : workingPrev.lastActiveLorebookMsg
        ? historyTokens([workingPrev.lastActiveLorebookMsg])
        : 0;
  const assembledBaseTok = isSlidingWindow
    ? historyTokens(workingFrozenPreChat) +
      historyTokens(
        collectPinnedDynamicTailMessages(
          activeFrozenTailSlots,
          hoistToTop,
          postPart.newlyDynamicNegOffsets
        ).messages
      ) +
      historyTokens(
        collectPinnedLorebookPoolMessages(workingPrev.lorebookPool, workingFrozenPreChat)
      ) +
      historyTokens(currZone.chatMessages) +
      slidingPinnedTurns.reduce((s, t) => s + (t.tokens || 0) + 4, 0) +
      slidingAnchoredTurns.reduce((s, t) => s + (t.tokens || 0) + 4, 0) +
      historyTokens(postPart.dynamicAppendedMessages) +
      historyTokens(postPart.keptPostMessages) +
      extraIsolatedTok
    : historyTokens(workingFrozenSentPrefix) +
      historyTokens(diffSummary.newTailMessages) +
      historyTokens(postPart.dynamicAppendedMessages) +
      historyTokens(postPart.keptPostMessages) +
      extraIsolatedTok;
  const effectiveLimitFor = (extraDeltaTokens) => {
    if (!historyBudgetContext) return maxDeltaTokens;
    const deltaAdd = Number(extraDeltaTokens) || 0;
    const projected = Math.max(
      historyBudgetContext.projectedContextTokens + deltaAdd,
      assembledBaseTok + (deltaAdd > 0 ? deltaAdd + 4 : 0)
    );
    return resolveEffectiveMaxDeltaTokens(settings, {
      ...historyBudgetContext,
      projectedContextTokens: projected,
    });
  };
  const prevDeltaTok = nextLedger.totalDeltaTokens;
  const preRefineLimit = effectiveLimitFor(builtDelta.deltaTokens);
  const nearLimit = prevDeltaTok + builtDelta.deltaTokens >= preRefineLimit * 0.75;

  const isDialogue = ({ decision, hunk }) =>
    decision.sourceCategory === 'chat_correction' ||
    (hunk.changeKind === 'added' &&
      currZone.part.hasExplicitMarkers &&
      currZone.part.chatIndices.includes(hunk.messageIndex));

  if (
    settings?.adaptiveTailRefinement !== false &&
    typeof evaluateTailRefinementFn === 'function' &&
    hasUsableProviderConfig(settings, apiKey) &&
    !authErrorRes &&
    !authCooldownActive &&
    jevCallsUsed < maxJevCalls &&
    (largeDelta || nearLimit)
  ) {
    const refineCandidates = [];
    for (const entryIdx of builtDelta.activeEntryIndices) {
      const entry = resolvedEntries[entryIdx];
      if (!entry || isDialogue(entry)) continue;
      const isMemory = entry.decision.sourceCategory === 'memory_summary';
      const minimalCand = findSmallestStrictCandidate(entry.hunk, entry.selectedCandidate);
      // Long-term memory entries without a smaller valid candidate are NEVER sent to Call #3.
      if (isMemory && !minimalCand) continue;
      refineCandidates.push({
        entryId: entryIdx,
        hunkId: entry.hunk.id,
        sourceCategory: entry.decision.sourceCategory,
        positionLabel: (entry.labelHunk ?? entry.hunk).hints?.positionLabel || null,
        selectedLevel: entry.selectedCandidate?.level || null,
        selectedText: entry.blockText,
        selectedTokens: estimateTokens(entry.blockText),
        minimalCandidate: minimalCand,
        minimalLevel: minimalCand?.level || null,
        minimalText: minimalCand?.text || null,
        minimalTokens: minimalCand ? estimateTokens(minimalCand.text) : 0,
      });
    }

    const selected = selectTopRefinementCandidates(refineCandidates);
    const savableTokens = selected.reduce((sum, c) => {
      const savings = c.sourceCategory === 'memory_summary'
        ? Math.max(0, c.selectedTokens - c.minimalTokens)
        : c.selectedTokens;
      return sum + savings;
    }, 0);
    if (selected.length >= 2 && (nearLimit || (largeDelta && savableTokens >= 350))) {
      const refRes = await evaluateTailRefinementFn({
        candidates: selected,
        tailContext: {
          preliminaryDeltaTokens: builtDelta.deltaTokens,
          keptPostTokens,
        },
        apiKey,
        settings,
      });
      jevCallsUsed += refRes?.callCount || 1;
      recordJevStage(jevTracker, 'tail_refinement', refRes, { fatal: false });

      if (refRes && refRes.ok && Array.isArray(refRes.decisions)) {
        const candByEntryId = new Map(selected.map((c) => [c.entryId, c]));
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
            entry.decision.sourceCategory !== 'memory_summary' &&
            !isDialogue(entry)
          ) {
            entry.droppedByRefinement = true;
            ignoredCount += 1;
            refinedDroppedCount += 1;
            changedAny = true;
          }
        }
        if (changedAny) {
          builtDelta = buildTurnItemsFromResolvedEntries(
            resolvedEntries,
            priorLatestByKey,
            carriedEvictedItems,
            turnLabel,
            priorActiveByContentHash,
            tailBaselineRefs,
            priorConflictState
          );
        }
      }
    }
  }

  let budgetTightenedCount = 0;
  let oversizedMinTok = 0;
  let candLimit = effectiveLimitFor(builtDelta.deltaTokens);
  if (builtDelta.deltaText && prevDeltaTok + builtDelta.deltaTokens > candLimit) {
    const saved = new Map();
    const candidateTextFor = (entry, cand, origCand, origSelectedTok, multiSection) => {
      if (multiSection) {
        const attr = resolveVerifiedAttributionHeader(
          entry,
          cand,
          origCand,
          rawList,
          frozenTailSlotContents
        );
        if (attr.header && !cand.text.includes(attr.header)) {
          const needPrepend = cand?.level !== 'L2_section' || attr.fromParent;
          if (needPrepend) {
            const withHdr = `${attr.header}\n${cand.text}`;
            if (estimateTokens(withHdr) < origSelectedTok) return withHdr;
          }
        }
      }
      return cand.text;
    };
    let candidateDelta = builtDelta;
    let iter = 0;
    const maxIters = Math.max(1, resolvedEntries.length * 4);
    while (iter < maxIters && prevDeltaTok + candidateDelta.deltaTokens > candLimit) {
      iter += 1;
      const excess = prevDeltaTok + candidateDelta.deltaTokens - candLimit;
      const eligible = [];
      for (const entryIdx of candidateDelta.activeEntryIndices) {
        const entry = resolvedEntries[entryIdx];
        if (
          !entry ||
          entry.droppedByRefinement ||
          entry.decision?.sourceCategory !== 'memory_summary' ||
          entry.decision?.severeContradiction ||
          isDialogue(entry) ||
          !entry.selectedCandidate?.text
        ) {
          continue;
        }
        const currentTok = estimateTokens(entry.blockText);
        const origRec = saved.get(entry);
        const origSelectedTok = origRec ? origRec.selectedTok : currentTok;
        if (origSelectedTok < 1000) continue;
        const origCand = origRec ? origRec.selectedCandidate : entry.selectedCandidate;
        const multiSection = isMultiSectionEntry(
          entry,
          candidateDelta.activeEntryIndices,
          resolvedEntries,
          rawList,
          origCand,
          frozenTailSlotContents
        );
        const selectedLen = entry.selectedCandidate.text.length;
        const smallerCands = (Array.isArray(entry.hunk?.candidates) ? entry.hunk.candidates : [])
          .filter(
            (c) =>
              c &&
              c.text &&
              c.level !== entry.selectedCandidate.level &&
              c.text.length < selectedLen * 0.75
          )
          .sort((a, b) => b.text.length - a.text.length)
          .map((c) => {
            const text = candidateTextFor(
              entry,
              c,
              origCand,
              origSelectedTok,
              multiSection
            );
            return { cand: c, text, tok: estimateTokens(text) };
          })
          .filter((item) => item.tok < currentTok);
        if (smallerCands.length === 0) continue;
        const smallestTok = smallerCands[smallerCands.length - 1].tok;
        if (!saved.has(entry) && smallestTok > oversizedMinTok) {
          oversizedMinTok = smallestTok;
        }
        eligible.push({ entry, smallerCands, currentTok, smallestTok });
      }
      if (eligible.length === 0) break;
      eligible.sort(
        (a, b) => b.currentTok - b.smallestTok - (a.currentTok - a.smallestTok)
      );
      const { entry, smallerCands, currentTok } = eligible[0];
      let chosen = null;
      for (const item of smallerCands) {
        if (currentTok - item.tok >= excess) {
          chosen = item;
          break;
        }
      }
      if (!chosen) chosen = smallerCands[smallerCands.length - 1];
      if (!saved.has(entry)) {
        saved.set(entry, {
          selectedCandidate: entry.selectedCandidate,
          blockText: entry.blockText,
          spanWidth: entry.spanWidth,
          selectedTok: currentTok,
        });
      }
      entry.selectedCandidate = chosen.cand;
      entry.blockText = chosen.text;
      entry.spanWidth = chosen.cand.end - chosen.cand.start;
      candidateDelta = buildTurnItemsFromResolvedEntries(
        resolvedEntries,
        priorLatestByKey,
        carriedEvictedItems,
        turnLabel,
        priorActiveByContentHash,
        tailBaselineRefs,
        priorConflictState
      );
      candLimit = effectiveLimitFor(candidateDelta.deltaTokens);
    }
    if (
      saved.size > 0 &&
      prevDeltaTok + candidateDelta.deltaTokens <= candLimit &&
      isTightenedDeltaSafe(
        builtDelta,
        candidateDelta,
        resolvedEntries,
        priorLatestByKey,
        saved,
        rawList,
        frozenTailSlotContents
      )
    ) {
      builtDelta = candidateDelta;
      budgetTightenedCount = saved.size;
    } else if (saved.size > 0) {
      for (const [entry, orig] of saved.entries()) {
        entry.selectedCandidate = orig.selectedCandidate;
        entry.blockText = orig.blockText;
        entry.spanWidth = orig.spanWidth;
      }
    }
  }

  const { turnItems, deltaText, deltaTokens } = builtDelta;
  advanceChurn(postPart, diffSummary.tailSlotStats, builtDelta.deltaTokByNeg);
  const projectedDeltaTok = prevDeltaTok + deltaTokens;
  const effectiveMaxDeltaTokens = effectiveLimitFor(deltaTokens);
  const deltaDiag = {};
  if ((settings ?? DEFAULT_SETTINGS).debugLogging) {
    let maxBlockTok = 0;
    for (const item of turnItems) {
      if (item.mode === 'full' || item.mode === 'update') {
        maxBlockTok = Math.max(maxBlockTok, item.textTokens ?? 0);
      }
    }
    const overflowFallbackCount = decisions.filter((d) => d?.overflowFallback).length;
    let overflowFallbackTok = 0;
    for (const entryIdx of builtDelta.activeEntryIndices) {
      const entry = resolvedEntries[entryIdx];
      if (entry?.decision?.overflowFallback) {
        overflowFallbackTok += estimateTokens(entry.blockText);
      }
    }
    Object.assign(deltaDiag, {
      maxDeltaTokens,
      ...(effectiveMaxDeltaTokens !== maxDeltaTokens ? { effectiveMaxDeltaTokens } : {}),
      prevDeltaTok,
      projectedDeltaTok,
      maxBlockTok,
      ...(budgetTightenedCount > 0 ? { budgetTightenedCount } : {}),
      ...(overflowFallbackCount > 0 ? { overflowFallbackCount, overflowFallbackTok } : {}),
      ...(oversizedMinTok > 0 && projectedDeltaTok > effectiveMaxDeltaTokens
        ? { oversizedMinTok }
        : {}),
    });
  }
  const finalizedJev = finalizeJevTracker(jevTracker);

  // Check if adding this delta would cross the break-even token ceiling right now.
  if (deltaText && projectedDeltaTok > effectiveMaxDeltaTokens) {
    const fresh = buildResetState(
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
      activeTailPlan
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    const diag = buildDiag(diffSummary, postPart, slidingPinnedTurns.length);
    delete diag.newlyDynamicFrozen;
    return {
      outcome: 'auto_rebase',
      reason: 'delta_tokens_limit_projected',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizedJev,
      diag: {
        ...diag,
        ...deltaDiag,
        preChatCount: fresh.frozenPreChat.length,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        ...freshTailKinds,
        keptTailTokens: historyTokens(fresh.lastPostMessages),
      },
    };
  }

  let nextFrozenPrefix;
  let relocatedSealedTailCount = 0;

  if (isSlidingWindow) {
    const insertPos = settings?.insertPosition || 'before_last_user';
    const currentDeltaAnchorId =
      workingPrev.historyCutoff?.chapters &&
      insertPos === 'before_last_user' &&
      activeUser.role === 'user' &&
      activeUser.precedingId
        ? activeUser.precedingId
        : activeUser.id;
    const slidingChat = assembleSlidingChatWithDeltas(
      currZone.chatMessages,
      currZone.preChatMessages.length,
      slidingPinnedTurns,
      slidingAnchoredTurns,
      currentDeltaAnchorId,
      deltaText,
      insertPos
    );
    const pinnedDyn = collectPinnedDynamicTailMessages(
      activeFrozenTailSlots,
      hoistToTop,
      postPart.newlyDynamicNegOffsets
    );
    const sealedSliding = sealPostPreChatSystemRoles(slidingChat, hoistToTop);
    relocatedSealedTailCount = sealedSliding.demotedCount + pinnedDyn.demotedCount;
    nextFrozenPrefix = [
      ...workingFrozenPreChat,
      ...pinnedDyn.messages,
      ...sealedSliding.messages,
      ...postPart.dynamicAppendedMessages,
    ];
  } else {
    const tailWithDelta = assembleTailWithDelta(
      diffSummary.newTailMessages,
      deltaText,
      settings?.insertPosition || 'before_last_user',
      detectedShiftedPostCount > 0
    );
    const sealedTail = sealPostPreChatSystemRoles(tailWithDelta, hoistToTop);
    relocatedSealedTailCount = sealedTail.demotedCount;
    nextFrozenPrefix = [
      ...cloneMessages(workingFrozenSentPrefix),
      ...sealedTail.messages,
      ...postPart.dynamicAppendedMessages,
    ];
  }
  const prefixCheck = findCommonPrefix(expectedPrefix, nextFrozenPrefix);

  const outMessages = [...nextFrozenPrefix, ...postPart.keptPostMessages];

  updateLedgerTurnRawPositions(nextLedger, workingPrev.lastRawMessages, rawList, growingShiftBoundary);
  if (deltaText) {
    const sourceDbHash =
      chatMeta?.chatIdToHash instanceof Map && typeof activeUser.id === 'string'
        ? chatMeta.chatIdToHash.get(activeUser.id) || null
        : null;
    const sourceFp = rawList[activeUser.index] ? messageFingerprint(rawList[activeUser.index]) : null;
    nextLedger.turns.push({
      id: activeUser.id,
      ...(sourceDbHash ? { sourceDbHash } : {}),
      ...(Number.isInteger(activeUser.index) ? { rawIndex: activeUser.index } : {}),
      ...(sourceFp ? { sourceFp } : {}),
      ...(workingPrev.historyCutoff?.chapters &&
      activeUser.role === 'user' &&
      activeUser.precedingId
        ? { chapterId: activeUser.precedingId }
        : {}),
      label: turnLabel,
      messageHash: activeUser.messageHash,
      text: deltaText,
      tokens: deltaTokens,
      items: turnItems,
      pinnedToPrefix: false,
    });
    nextLedger.totalDeltaTokens += deltaTokens;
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

  const nextScopeState = {
    ...workingPrev,
    frozenPreChat: workingFrozenPreChat,
    frozenSentPrefix: nextFrozenPrefix,
    tailOptimizationEnabled: tailOptEnabled,
    tailPlan: activeTailPlan,
    frozenTailSlots: activeFrozenTailSlots,
    topSystemChars: workingTopSystemChars,
    detectedPostCount: detectedShiftedPostCount,
    lastRawMessages: cloneMessages(rawList),
    lastRawHash: currRawHash,
    lastPostMessages: postPart.keptPostMessages,
    lastActiveUserId: activeUser.id,
    lastActiveUserHash: activeUser.messageHash,
    lastStoreMessageCount: currStoreCount,
    lastRequestAtMs: nowMs,
    growingShiftHistoryStart: growingShiftBoundary ? growingShiftBoundary.currHistoryStart : null,
    knownTurnFingerprints: collectKnownTurnFingerprints(
      rawList,
      chatMessageIds,
      chatMeta,
      workingPrev.knownTurnFingerprints
    ),
    beforeLastTurn: snapshotBeforeThisTurn,
    reconciledInteriorFps:
      nextReconciledInteriorFps.length > 0 ? nextReconciledInteriorFps : undefined,
    turnHistory: threeTurnProfile.nextTurnHistory,
    blueprint: nextBlueprint,
    ledger: nextLedger,
  };
  if (!nextScopeState.reconciledInteriorFps) delete nextScopeState.reconciledInteriorFps;
  if (isSlidingWindow && nextScopeState.preservedHiddenUsers) {
    delete nextScopeState.preservedHiddenUsers;
  }

  return {
    outcome: relocatedCount > 0 || refCount > 0 ? 'relocated' : 'frozen_noise_ignored',
    reason,
    messages: outMessages,
    nextScopeState,
    prefixPreserved: prefixCheck.preserved,
    jevResult: finalizedJev,
    diag: {
      ...buildDiag(diffSummary, postPart, slidingPinnedTurns.length, relocatedSealedTailCount),
      ...deltaDiag,
    },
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
      jevEvaluatedCount: jevTracker.decisions.length,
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

  // ===== src/telemetry.js =====
const TELE_GEMINI_JOINERS = ['\n', '\n\n'];

const REBASE_HISTORY_SKIPS = new Set([
  'recent_replay',
  'fast_path_replay',
  'continue_transient',
  'reentrant_own_output_sealed',
  'auxiliary_plugin_request',
  'reroll_fast_path',
  'baseline_turn_rerolled',
]);

const MAX_SNAPSHOT_ROOMS = 4;
const MAX_PENDING_ATTEMPTS = 16;
const MAX_SEEN_RESPONSES = 120;
const MAX_BADGE_ENTRIES = 30;
const ATTEMPT_TTL_MS = 10 * 60_000;
const DEFERRED_SCAN_DELAYS_MS = [0, 300, 1200, 3000];
const MOBILE_VIEWPORT_MAX_PX = 768;
const MOBILE_BADGE_PEEK_MS = 5000;
const DOM_RECONCILE_DEBOUNCE_MS = 250;
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const BADGE_ACCENTS = {
  emerald: 'rgba(52,211,153,0.55)',
  amber: 'rgba(251,191,36,0.55)',
  rose: 'rgba(251,113,133,0.55)',
  slate: 'rgba(148,163,184,0.45)',
};
const BADGE_MODE_STYLES = {
  m0: 'padding:4px 10px;border-radius:999px;white-space:nowrap;cursor:pointer;',
  m1: 'padding:5px 10px;border-radius:10px;white-space:normal;word-break:break-word;cursor:pointer;',
  pc: 'padding:5px 10px;border-radius:10px;white-space:nowrap;overflow-x:auto;cursor:default;',
};
const LEADING_CHAPTER_TAG_RE = /^<(-?\d+)(\b[^>]*)>([\s\S]*)$/;
const PUBLIC_MODEL_SLUG_RE =
  /^(?:(?:google|openai|anthropic|deepseek|qwen|meta-llama|mistralai|x-ai|cohere|amazon|z-ai|minimax|moonshotai|nvidia|perplexity|typesafe|models|openrouter)\/)?(?:gemini|claude|gpt|o[134]|chatgpt|deepseek|qwen|llama|mistral|mixtral|codestral|grok|glm|kimi|moonshot|command|nova|jev)[a-z0-9._-]{0,56}(?::(?:free|beta|extended|thinking|nitro|online|exacto))?$/i;
const JEVCACHE_SYNTHETIC_NAMES = new Set([
  '__jevcache_delta__',
  '__jevcache_active_lorebook__',
  '__jevcache_lorebook_pool__',
]);
const PLACEHOLDER_RESPONSE_RE = /^(?:streamed\s+fetch|streaming)$/i;

function teleRound1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function teleSafeJsonParse(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  let cur = raw.trim();
  if (!cur) return null;
  for (let depth = 0; depth < 2; depth += 1) {
    try {
      const parsed = JSON.parse(cur);
      if (typeof parsed === 'string') {
        cur = parsed.trim();
        if (!cur) return null;
        continue;
      }
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function teleMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const p of msg.content) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object' && typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('\n');
  }
  if (Array.isArray(msg.parts)) {
    const parts = [];
    for (const p of msg.parts) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object' && typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('\n');
  }
  return '';
}

function teleLeadSystemCount(list) {
  let n = 0;
  while (n < list.length && list[n]?.role === 'system') n += 1;
  return n;
}

function teleMergedSegIndex(rawIndex, leadSys) {
  if (leadSys <= 1) return rawIndex + 1;
  if (rawIndex < leadSys) return 1;
  return rawIndex - leadSys + 2;
}

function teleCollapseLeadSystemSnap(snap, joiner = '\n\n') {
  const leadSys = teleLeadSystemCount(snap);
  if (leadSys <= 1) return snap;
  const mergedText = snap
    .slice(0, leadSys)
    .map((m) => m.text)
    .join(joiner);
  const mergedMsg = { role: 'system', content: mergedText };
  const mergedPin = snap
    .slice(0, leadSys)
    .map((m) => m.pin)
    .filter(Boolean)
    .join('|');
  return [
    {
      role: 'system',
      text: mergedText,
      fp: messageFingerprint(mergedMsg),
      pin: mergedPin,
      tok: historyTokens([mergedMsg]),
    },
    ...snap.slice(leadSys),
  ];
}

function teleCollapseRoles(base, joiner = '\n') {
  const out = [];
  for (let i = 0; i < base.length;) {
    const first = base[i];
    const { role } = first;
    let end = i + 1;
    if (first.canMergeText && (role === 'user' || role === 'assistant')) {
      while (base[end]?.canMergeText && base[end].role === role) end += 1;
    }
    if (end === i + 1) {
      out.push(first);
    } else {
      const run = base.slice(i, end);
      const text = run.map((m) => m.text).join(joiner);
      const msg = { role, content: text };
      out.push({
        role,
        text,
        fp: messageFingerprint(msg),
        pin: run.map((m) => m.pin).filter(Boolean).join('|'),
        tok: historyTokens([msg]),
      });
    }
    i = end;
  }
  return out;
}

// OpenAI-compatible hosts can join both the system header and adjacent text with LF.
function* teleOpenAIForms(snap, merged) {
  const roles = teleCollapseRoles(merged);
  if (roles.length < merged.length) yield roles;
  if (merged !== snap) {
    yield merged;
    const single = teleCollapseLeadSystemSnap(snap, '\n');
    yield single;
    if (roles.length < merged.length) yield teleCollapseRoles(single);
    const snapRoles = teleCollapseRoles(snap);
    if (snapRoles.length < snap.length) yield snapRoles;
  }
}

function teleSeqHash(snap) {
  return hashText(snap.map((m) => m.fp));
}

function telePinsMoved(prevPins, currPins) {
  if (prevPins.length !== currPins.length) return true;
  for (let i = 0; i < prevPins.length; i += 1) {
    if (prevPins[i][0] !== currPins[i][0] || prevPins[i][1] !== currPins[i][1]) {
      return true;
    }
  }
  return false;
}

function teleIsLeadingTagOnlyDiff(prevText, currText) {
  const a = LEADING_CHAPTER_TAG_RE.exec(prevText);
  const b = LEADING_CHAPTER_TAG_RE.exec(currText);
  if (!a || !b) return false;
  return a[1] !== b[1] && a[2] === b[2] && a[3] === b[3];
}

function teleFirstCharDiff(a, b) {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function teleSnapshotMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list.map((m) => {
    const fpMsg =
      m && typeof m === 'object' && JEVCACHE_SYNTHETIC_NAMES.has(m.name)
        ? { ...m, name: undefined }
        : m;
    const part = Array.isArray(fpMsg?.content) && fpMsg.content.length === 1 ? fpMsg.content[0] : null;
    const normFpMsg =
      part &&
      typeof part === 'object' &&
      (part.type === 'text' ||
        part.type === 'input_text' ||
        part.type === 'output_text' ||
        part.type === undefined) &&
      typeof part.text === 'string'
        ? { ...fpMsg, content: part.text }
        : fpMsg;
    const content = m?.content ?? m?.parts;
    const textOnly =
      typeof content === 'string' ||
      (Array.isArray(content) &&
        content.every((p) => typeof p === 'string' || typeof p?.text === 'string'));
    return {
      role: String(m?.role || 'user'),
      text: teleMessageText(m),
      canMergeText: textOnly && !fpMsg?.name && !hasMultimodal(m),
      fp: messageFingerprint(normFpMsg),
      pin: cacheStamp(m),
      tok: historyTokens([m]),
    };
  });
}

function teleSanitizeModel(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80 || !PUBLIC_MODEL_SLUG_RE.test(trimmed)) return null;
  return trimmed;
}

function teleNonNegInt(val) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function teleSnapLen(seg) {
  return typeof seg?.text === 'string' ? seg.text.length : Number.isFinite(seg?.len) ? seg.len : 0;
}

function teleSnapTokens(snap) {
  if (!Array.isArray(snap)) return 0;
  let total = 0;
  for (let i = 0; i < snap.length; i += 1) {
    total += snap[i]?.tok || 0;
  }
  return total;
}

function computeEmittedToWireFirstDiff(attSnap, wireSnap, wireFormat) {
  const emittedCmp = compareOutboundPrefix(attSnap, wireSnap);
  const hostConsolidatedLeadSys =
    teleLeadSystemCount(attSnap) > 1 && teleLeadSystemCount(wireSnap) === 1;
  const collapsedLead =
    emittedCmp.firstDiff && hostConsolidatedLeadSys
      ? teleCollapseLeadSystemSnap(attSnap)
      : null;
  let emittedToWireFirstDiff = collapsedLead
    ? compareOutboundPrefix(collapsedLead, wireSnap).firstDiff
    : emittedCmp.firstDiff;
  if (emittedToWireFirstDiff && (wireFormat === 'gemini' || wireFormat === 'openai' || wireFormat === 'anthropic')) {
    // Keep the longest matching wire prefix so sibling edits remain visible.
    const base = collapsedLead || teleCollapseLeadSystemSnap(attSnap);
    const forms = [];
    if (wireFormat === 'openai' || wireFormat === 'anthropic') {
      forms.push(...teleOpenAIForms(attSnap, base));
    }
    if (wireFormat === 'gemini' || wireFormat === 'anthropic') {
      forms.push(...TELE_GEMINI_JOINERS.map((joiner) => teleCollapseRoles(base, joiner)));
      if (wireFormat === 'anthropic' && base !== attSnap) {
        forms.push(...TELE_GEMINI_JOINERS.map((joiner) => teleCollapseRoles(attSnap, joiner)));
      }
    }
    for (const normalized of forms) {
      const { firstDiff } = compareOutboundPrefix(normalized, wireSnap);
      const best = emittedToWireFirstDiff;
      if (
        !firstDiff ||
        firstDiff.seg > best.seg ||
        (firstDiff.seg === best.seg && firstDiff.offset > best.offset)
      ) {
        emittedToWireFirstDiff = firstDiff;
      }
      if (!firstDiff) break;
    }
  }
  return emittedToWireFirstDiff;
}

/**
 * Compare two emitted (or wire) message arrays and compute Anzzang-equivalent
 * zero-PII prefix match statistics and exact first divergence point.
 */
function compareOutboundPrefix(previous, current) {
  const currSnap = Array.isArray(current) && current[0]?.fp !== undefined
    ? current
    : teleSnapshotMessages(current);
  const currLeadSys = teleLeadSystemCount(currSnap);
  const segCount = currSnap.length;
  const mergedSegCount = currLeadSys > 1 ? segCount - currLeadSys + 1 : segCount;
  let currTotalChars = 0;
  let estTokens = 0;
  const currPins = [];
  for (let i = 0; i < currSnap.length; i += 1) {
    currTotalChars += currSnap[i].text.length;
    estTokens += currSnap[i].tok;
    if (currSnap[i].pin) currPins.push([i, currSnap[i].pin]);
  }

  const pinStats = { pinCount: currPins.length };
  if (currPins.length) pinStats.pinSegs = currPins.map(([i]) => i + 1);

  if (!previous) {
    return {
      prefixCharPct: null,
      prefixTokPct: null,
      estTokens,
      segCount,
      mergedSegCount,
      firstDiff: null,
      ...pinStats,
      pinMoved: false,
      prevTailTok: 0,
    };
  }

  const prevSnap = Array.isArray(previous) && (previous.length === 0 || previous[0]?.fp !== undefined)
    ? previous
    : teleSnapshotMessages(previous);
  const prevPins = [];
  for (let i = 0; i < prevSnap.length; i += 1) {
    if (prevSnap[i].pin) prevPins.push([i, prevSnap[i].pin]);
  }
  const pinMoved = telePinsMoved(prevPins, currPins);

  const minLen = Math.min(prevSnap.length, currSnap.length);
  let matchedChars = 0;
  let matchedTok = 0;
  let diffIdx = -1;

  for (let i = 0; i < minLen; i += 1) {
    if (prevSnap[i].fp === currSnap[i].fp) {
      matchedChars += currSnap[i].text.length;
      matchedTok += currSnap[i].tok;
    } else {
      diffIdx = i;
      break;
    }
  }

  if (diffIdx < 0 && prevSnap.length === currSnap.length) {
    return {
      prefixCharPct: 100,
      prefixTokPct: 100,
      estTokens,
      segCount,
      mergedSegCount,
      firstDiff: null,
      ...pinStats,
      pinMoved,
      prevTailTok: 0,
    };
  }

  if (diffIdx < 0) {
    diffIdx = minLen;
  }

  let offset = 0;
  let diffKind = 'content_diff';
  let prevLen = 0;
  let currLen = 0;
  let role = 'user';
  let prevTailTok = 0;
  let compactIntraDiff = false;

  if (diffIdx >= prevSnap.length) {
    diffKind = 'inserted';
    currLen = currSnap[diffIdx]?.text.length || 0;
    role = currSnap[diffIdx]?.role || 'user';
  } else if (diffIdx >= currSnap.length) {
    diffKind = 'removed';
    prevLen = teleSnapLen(prevSnap[diffIdx]);
    role = prevSnap[diffIdx]?.role || 'user';
    for (let j = diffIdx; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
  } else {
    const pm = prevSnap[diffIdx];
    const cm = currSnap[diffIdx];
    prevLen = teleSnapLen(pm);
    currLen = cm.text.length;
    role = cm.role;

    if (pm.role !== cm.role) {
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else {
        diffKind = 'role_changed';
      }
      for (let j = diffIdx; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
    } else if (typeof pm.text === 'string') {
      offset = teleFirstCharDiff(pm.text, cm.text);
      matchedChars += offset;
      if (offset > 0) {
        matchedTok += estimateTokens(cm.text.slice(0, offset));
      }
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else if (pm.text === cm.text) {
        diffKind = 'metadata_diff';
      } else if (teleIsLeadingTagOnlyDiff(pm.text, cm.text)) {
        diffKind = 'leading_tag_only';
      } else {
        diffKind = 'content_diff';
      }
      prevTailTok = estimateTokens(pm.text.slice(offset));
      for (let j = diffIdx + 1; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
    } else {
      offset = 0;
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else {
        diffKind = 'content_diff';
        compactIntraDiff = true;
      }
      prevTailTok = pm.tok || 0;
      for (let j = diffIdx + 1; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok || 0;
    }
  }

  const prefixCharPct =
    currTotalChars > 0
      ? Math.min(100, Math.max(0, teleRound1((matchedChars * 100) / currTotalChars)))
      : 100;
  const prefixTokPct =
    estTokens > 0
      ? Math.min(100, Math.max(0, teleRound1((matchedTok * 100) / estTokens)))
      : 100;

  return {
    prefixCharPct,
    prefixTokPct,
    estTokens,
    segCount,
    mergedSegCount,
    firstDiff: {
      seg: diffIdx + 1,
      mergedSeg: teleMergedSegIndex(diffIdx, currLeadSys),
      role,
      offset,
      prevLen,
      currLen,
      diffKind,
      ...(compactIntraDiff ? { compact: true } : {}),
    },
    ...pinStats,
    pinMoved,
    prevTailTok,
  };
}

function teleDecodePayloads(response) {
  if (response == null) return [];
  if (typeof response === 'object') {
    return Array.isArray(response) ? response : [response];
  }
  if (typeof response !== 'string') return [];
  const trimmed = response.trim();
  if (!trimmed) return [];

  const direct = teleSafeJsonParse(trimmed);
  if (direct) {
    return Array.isArray(direct) ? direct : [direct];
  }

  // SSE stream parser: extract JSON payloads from `data:` lines (handles CRLF and multi-line events).
  const payloads = [];
  const blocks = trimmed.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimStart();
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    const obj = teleSafeJsonParse(joined);
    if (obj) payloads.push(obj);
  }
  if (payloads.length > 0) return payloads;

  // Fallback for single-newline-delimited SSE lines without blank line separators.
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trimStart();
    if (!line.startsWith('data:')) continue;
    const body = line.slice(5).trimStart();
    if (!body || body === '[DONE]') continue;
    const obj = teleSafeJsonParse(body);
    if (obj) payloads.push(obj);
  }
  return payloads;
}

/**
 * Parse server-reported prompt cache usage across OpenAI/OpenRouter, Gemini/Vertex,
 * and Anthropic (both JSON and SSE streaming responses).
 * Never turns absent cached-token fields into 0%.
 */
function parseServerUsage(response) {
  if (response == null) {
    return { pending: true, evidence: 'unavailable', reason: 'empty_response' };
  }
  if (typeof response === 'string') {
    const trimmed = response.trim();
    if (!trimmed) {
      return { pending: true, evidence: 'unavailable', reason: 'empty_response' };
    }
    if (PLACEHOLDER_RESPONSE_RE.test(trimmed)) {
      return { pending: true, evidence: 'unavailable', reason: 'stream_pending' };
    }
  }

  const payloads = teleDecodePayloads(response);
  if (payloads.length === 0) {
    return { pending: false, evidence: 'unavailable', reason: 'unrecognized_response' };
  }

  let format = null;
  let model = null;
  let responseId = null;

  // OpenAI / OpenRouter latest usage
  let oaiUsage = null;
  // Gemini / Vertex latest usageMetadata
  let gemUsage = null;
  // Anthropic merged message_start + message_delta usage
  let anthSeen = false;
  const anthUsage = {};

  for (const item of payloads) {
    if (!item || typeof item !== 'object') continue;
    const respObj = item.response && typeof item.response === 'object' ? item.response : null;
    const metaObj = item.metadata && typeof item.metadata === 'object' ? item.metadata : null;
    const src = respObj && (respObj.usageMetadata || respObj.usage) ? respObj : item;

    const itemModel = src.model ?? respObj?.model ?? item.model;
    if (typeof itemModel === 'string' && !model) model = teleSanitizeModel(itemModel);
    const itemModelVersion = src.modelVersion ?? respObj?.modelVersion ?? item.modelVersion;
    if (typeof itemModelVersion === 'string' && !model) model = teleSanitizeModel(itemModelVersion);
    const itemId = src.id ?? respObj?.id ?? item.id;
    if (typeof itemId === 'string' && !responseId) responseId = itemId;
    const itemResponseId = src.responseId ?? respObj?.responseId ?? item.responseId;
    if (typeof itemResponseId === 'string' && !responseId) responseId = itemResponseId;

    if (src.usageMetadata && typeof src.usageMetadata === 'object') {
      gemUsage = src.usageMetadata;
      format = 'gemini';
      if (typeof src.modelVersion === 'string') {
        model = teleSanitizeModel(src.modelVersion) || model;
      }
      continue;
    }

    if (
      item.type === 'message_start' &&
      item.message &&
      typeof item.message === 'object'
    ) {
      anthSeen = true;
      format = 'anthropic';
      if (typeof item.message.model === 'string') {
        model = teleSanitizeModel(item.message.model) || model;
      }
      if (typeof item.message.id === 'string') responseId = item.message.id;
      if (item.message.usage && typeof item.message.usage === 'object') {
        Object.assign(anthUsage, item.message.usage);
      }
      continue;
    }

    if (item.type === 'message_delta' && item.usage && typeof item.usage === 'object') {
      anthSeen = true;
      format = 'anthropic';
      Object.assign(anthUsage, item.usage);
      continue;
    }

    if (item.type === 'message' && item.usage && typeof item.usage === 'object') {
      anthSeen = true;
      format = 'anthropic';
      Object.assign(anthUsage, item.usage);
      continue;
    }

    const usageObj =
      src.usage && typeof src.usage === 'object'
        ? src.usage
        : metaObj?.usage && typeof metaObj.usage === 'object'
          ? metaObj.usage
          : null;
    if (usageObj) {
      if (
        usageObj.inputTokens !== undefined &&
        usageObj.prompt_tokens === undefined &&
        usageObj.input_tokens === undefined
      ) {
        anthSeen = true;
        format = 'anthropic';
        if (usageObj.inputTokens !== undefined) anthUsage.input_tokens = usageObj.inputTokens;
        if (usageObj.cacheReadInputTokens !== undefined) {
          anthUsage.cache_read_input_tokens = usageObj.cacheReadInputTokens;
        }
        if (usageObj.cacheWriteInputTokens !== undefined) {
          anthUsage.cache_creation_input_tokens = usageObj.cacheWriteInputTokens;
        }
        if (usageObj.outputTokens !== undefined) anthUsage.output_tokens = usageObj.outputTokens;
      } else if (
        usageObj.input_tokens !== undefined &&
        usageObj.prompt_tokens === undefined &&
        (usageObj.cache_read_input_tokens !== undefined ||
          usageObj.cache_creation_input_tokens !== undefined ||
          src.stop_reason !== undefined)
      ) {
        anthSeen = true;
        format = 'anthropic';
        Object.assign(anthUsage, usageObj);
      } else {
        oaiUsage = usageObj;
        format = 'openai';
      }
    }
  }

  let promptTokens = null;
  let cachedTokens = null;
  let cacheWriteTokens = null;
  let completionTokens = null;
  let reasoningTokens = null;
  let costUsd = null;

  if (format === 'gemini' && gemUsage) {
    promptTokens = teleNonNegInt(gemUsage.promptTokenCount);
    cachedTokens = teleNonNegInt(gemUsage.cachedContentTokenCount);
    completionTokens = teleNonNegInt(gemUsage.candidatesTokenCount);
    reasoningTokens = teleNonNegInt(gemUsage.thoughtsTokenCount);
  } else if (format === 'anthropic' && anthSeen) {
    const baseInput = teleNonNegInt(anthUsage.input_tokens);
    const cacheRead = teleNonNegInt(anthUsage.cache_read_input_tokens);
    const cacheWrite = teleNonNegInt(anthUsage.cache_creation_input_tokens);
    if (baseInput !== null) {
      promptTokens = baseInput + (cacheRead ?? 0) + (cacheWrite ?? 0);
    }
    cachedTokens = cacheRead;
    cacheWriteTokens = cacheWrite;
    completionTokens = teleNonNegInt(anthUsage.output_tokens);
  } else if (oaiUsage) {
    format = 'openai';
    const pDetails =
      oaiUsage.prompt_tokens_details && typeof oaiUsage.prompt_tokens_details === 'object'
        ? oaiUsage.prompt_tokens_details
        : oaiUsage.input_tokens_details && typeof oaiUsage.input_tokens_details === 'object'
          ? oaiUsage.input_tokens_details
          : null;
    const cDetails =
      oaiUsage.completion_tokens_details && typeof oaiUsage.completion_tokens_details === 'object'
        ? oaiUsage.completion_tokens_details
        : oaiUsage.output_tokens_details && typeof oaiUsage.output_tokens_details === 'object'
          ? oaiUsage.output_tokens_details
          : null;

    promptTokens =
      teleNonNegInt(oaiUsage.prompt_tokens) ?? teleNonNegInt(oaiUsage.input_tokens);
    cachedTokens =
      teleNonNegInt(pDetails?.cached_tokens) ??
      teleNonNegInt(oaiUsage.cached_tokens) ??
      teleNonNegInt(oaiUsage.cache_read_input_tokens);
    cacheWriteTokens =
      teleNonNegInt(pDetails?.cache_write_tokens) ??
      teleNonNegInt(oaiUsage.cache_write_tokens) ??
      teleNonNegInt(oaiUsage.cache_creation_input_tokens);
    completionTokens =
      teleNonNegInt(oaiUsage.completion_tokens) ?? teleNonNegInt(oaiUsage.output_tokens);
    reasoningTokens =
      teleNonNegInt(cDetails?.reasoning_tokens) ?? teleNonNegInt(oaiUsage.reasoning_tokens);
    if (typeof oaiUsage.cost === 'number' && Number.isFinite(oaiUsage.cost) && oaiUsage.cost >= 0) {
      costUsd = Number(oaiUsage.cost.toFixed(6));
    }
  } else {
    return { pending: false, evidence: 'unavailable', reason: 'usage_missing', format, model };
  }

  const measured =
    promptTokens !== null &&
    promptTokens > 0 &&
    cachedTokens !== null &&
    cachedTokens >= 0 &&
    cachedTokens <= promptTokens;
  const unmeasuredReason =
    promptTokens === 0
      ? 'zero_prompt_tokens'
      : promptTokens === null
        ? 'prompt_tokens_missing'
        : cachedTokens === null
          ? 'cached_tokens_missing'
          : 'invalid_cached_tokens';

  return {
    pending: false,
    format: format || 'openai',
    model,
    responseId,
    promptTokens,
    cachedTokens,
    cacheWriteTokens,
    completionTokens,
    reasoningTokens,
    costUsd,
    hitPct: measured ? Math.round((cachedTokens * 1000) / promptTokens) / 10 : null,
    evidence: measured ? 'reported' : 'unavailable',
    ...(measured ? {} : { reason: unmeasuredReason }),
  };
}

function teleNormalizeGeminiParts(parts) {
  if (!Array.isArray(parts)) return { content: '' };
  const textParts = [];
  const multimodals = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string') textParts.push(p.text);
    else if (p.inlineData || p.inline_data || p.fileData || p.file_data) {
      const data = p.inlineData?.data || p.inline_data?.data || p.fileData?.fileUri || p.file_data?.file_uri || '';
      multimodals.push({ type: 'media', data: hashText(String(data)) });
    }
  }
  return {
    content: textParts.join('\n'),
    ...(multimodals.length > 0 ? { multimodals } : {}),
  };
}

/**
 * Extract normalized messages from a raw provider HTTP request body (OpenAI, Anthropic, Gemini).
 * Rejects Jevcache's own System One decision payloads.
 */
function isOwnSystemOnePayload(obj) {
  return Boolean(obj && typeof obj === 'object' && obj.state && obj.questions && typeof obj.questions === 'object');
}

function isPureCachePointBlock(block) {
  return Boolean(
    block &&
      typeof block === 'object' &&
      typeof block.text !== 'string' &&
      block.cachePoint !== undefined &&
      Object.keys(block).every((k) => k === 'cachePoint')
  );
}

function extractWireMessagesInner(body, depth) {
  const obj = teleSafeJsonParse(body);
  if (!obj || typeof obj !== 'object') return null;
  if (isOwnSystemOnePayload(obj)) return null;

  const model = teleSanitizeModel(obj.model);

  if (
    depth < 1 &&
    obj.request &&
    typeof obj.request === 'object' &&
    !Array.isArray(obj.contents) &&
    !Array.isArray(obj.messages) &&
    !Array.isArray(obj.input)
  ) {
    const inner = extractWireMessagesInner(obj.request, depth + 1);
    if (inner) return { ...inner, model: inner.model || model };
  }

  if (Array.isArray(obj.contents)) {
    const messages = [];
    const sysInst = obj.systemInstruction || obj.system_instruction;
    if (sysInst) {
      if (typeof sysInst === 'string') {
        messages.push({ role: 'system', content: sysInst });
      } else if (Array.isArray(sysInst.parts)) {
        messages.push({ role: 'system', ...teleNormalizeGeminiParts(sysInst.parts) });
      }
    }
    for (const c of obj.contents) {
      if (!c || typeof c !== 'object') continue;
      const role = c.role === 'model' ? 'assistant' : String(c.role || 'user');
      messages.push({ role, ...teleNormalizeGeminiParts(c.parts) });
    }
    return { format: 'gemini', model, messages };
  }

  if (Array.isArray(obj.messages)) {
    const isAnthropic =
      obj.system !== undefined ||
      obj.anthropic_version !== undefined ||
      (Array.isArray(obj.messages) &&
        obj.messages.some(
          (m) =>
            Array.isArray(m?.content) &&
            m.content.some(
              (b) =>
                b &&
                typeof b === 'object' &&
                (b.type === 'tool_result' ||
                  b.type === 'tool_use' ||
                  isPureCachePointBlock(b) ||
                  (typeof b.text === 'string' && b.type === undefined))
            )
        )) ||
      (typeof model === 'string' &&
        /^claude/i.test(model) &&
        typeof obj.max_tokens === 'number' &&
        Array.isArray(obj.messages) &&
        obj.messages.some(
          (m) =>
            Array.isArray(m?.content) &&
            m.content.some(
              (b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string'
            )
        ));
    const messages = [];
    if (isAnthropic && obj.system !== undefined) {
      if (typeof obj.system === 'string') {
        messages.push({ role: 'system', content: obj.system });
      } else if (Array.isArray(obj.system)) {
        for (const blk of obj.system) {
          if (typeof blk === 'string') {
            messages.push({ role: 'system', content: blk });
          } else if (blk && typeof blk === 'object') {
            if (
              typeof blk.text !== 'string' &&
              !blk.cache_control &&
              blk.cachePoint !== undefined
            ) {
              if (messages.length > 0 && messages[messages.length - 1].cachePoint === undefined) {
                messages[messages.length - 1].cachePoint = blk.cachePoint;
              }
              continue;
            }
            messages.push({
              role: 'system',
              content: typeof blk.text === 'string' ? blk.text : '',
              ...(blk.cache_control ? { cache_control: blk.cache_control } : {}),
              ...(blk.cachePoint !== undefined ? { cachePoint: blk.cachePoint } : {}),
            });
          }
        }
      }
    }
    for (const m of obj.messages) {
      if (!m || typeof m !== 'object') continue;
      let content = m.content;
      let cachePoint = m.cachePoint;
      if (Array.isArray(m.content) && m.content.some(isPureCachePointBlock)) {
        const cleaned = [];
        for (const p of m.content) {
          if (isPureCachePointBlock(p)) {
            if (cachePoint === undefined) cachePoint = p.cachePoint ?? true;
          } else {
            cleaned.push(p);
          }
        }
        content = cleaned;
      }
      messages.push({
        role: m.role === 'developer' ? 'system' : String(m.role || 'user'),
        content,
        ...(m.cache_control ? { cache_control: m.cache_control } : {}),
        ...(cachePoint !== undefined ? { cachePoint } : {}),
        ...(Array.isArray(m.multimodals) ? { multimodals: m.multimodals } : {}),
      });
    }
    return { format: isAnthropic ? 'anthropic' : 'openai', model, messages };
  }

  if (
    Array.isArray(obj.input) &&
    obj.input.some(
      (item) => item && typeof item === 'object' && typeof item.role === 'string' && item.content != null
    )
  ) {
    const messages = [];
    if (typeof obj.instructions === 'string' && obj.instructions.length > 0) {
      messages.push({ role: 'system', content: obj.instructions });
    }
    for (const item of obj.input) {
      if (!item || typeof item !== 'object' || typeof item.role !== 'string' || item.content == null) {
        continue;
      }
      let content = item.content;
      let cachePoint = item.cachePoint;
      if (item.prompt_cache_breakpoint) cachePoint = true;
      if (
        Array.isArray(item.content) &&
        item.content.some(
          (p) => p && typeof p === 'object' && (p.prompt_cache_breakpoint || p.cachePoint !== undefined)
        )
      ) {
        content = item.content.map((p) => {
          if (!p || typeof p !== 'object') return p;
          if (!p.prompt_cache_breakpoint && p.cachePoint === undefined) return p;
          if (cachePoint === undefined) cachePoint = p.prompt_cache_breakpoint ? true : p.cachePoint;
          const { prompt_cache_breakpoint: _pcb, cachePoint: _cp, ...rest } = p;
          return rest;
        });
      }
      messages.push({
        role: item.role === 'developer' ? 'system' : String(item.role),
        content,
        ...(item.cache_control ? { cache_control: item.cache_control } : {}),
        ...(cachePoint !== undefined ? { cachePoint } : {}),
      });
    }
    return { format: 'openai', model, messages };
  }

  return null;
}
function extractWireMessages(body) {
  return extractWireMessagesInner(body, 0);
}

/**
 * Format the plain-text `[JC]` cache summary line using strictly formatted numeric values.
 */
function formatResponseBadgeLabel(badge) {
  if (!badge || typeof badge !== 'object') return '';
  const hitText =
    badge.evidence === 'reported' && Number.isFinite(badge.hitPct)
      ? `${badge.hitPct.toFixed(1).replace(/\.0$/, '')}%`
      : badge.permission === 'denied' || badge.permission === 'prompt'
        ? '권한필요'
        : '미측정';

  const prefixText =
    Number.isFinite(badge.prefixPct)
      ? `${badge.prefixPct.toFixed(1).replace(/\.0$/, '')}%`
      : '기준턴';

  const tokText =
    badge.evidence === 'reported' &&
    Number.isSafeInteger(badge.cachedTokens) &&
    Number.isSafeInteger(badge.promptTokens)
      ? `캐시토큰 ${badge.cachedTokens.toLocaleString('en-US')}t/총토큰 ${badge.promptTokens.toLocaleString('en-US')}t`
      : Number.isSafeInteger(badge.promptTokens) && badge.promptTokens > 0
        ? `캐시토큰 -/총토큰 ${badge.promptTokens.toLocaleString('en-US')}t`
        : Number.isSafeInteger(badge.estTokens) && badge.estTokens > 0
          ? `캐시토큰 -/총토큰 ~${badge.estTokens.toLocaleString('en-US')}t`
          : '캐시토큰 -/총토큰 -';

  return `[JC] 캐싱율 ${hitText} , 프리픽스 ${prefixText}, ${tokText}`;
}

function badgeTone(badge) {
  if (badge.prefixPct == null || badge.evidence !== 'reported' || !Number.isFinite(badge.hitPct)) {
    return 'slate';
  }
  if (badge.hitPct >= 70) return 'emerald';
  return badge.hitPct >= 30 ? 'amber' : 'rose';
}

function badgeStyle(badge, mode) {
  const accent = BADGE_ACCENTS[badgeTone(badge)];
  return (
    'display:block;width:fit-content;max-width:100%;margin:8px auto 0 0;' +
    'background-color:rgba(15,23,42,0.82);color:#e2e8f0;' +
    `border:1px solid ${accent};box-shadow:inset 0 1px 0 rgba(129,140,248,0.10);` +
    'font-size:11px;font-weight:500;line-height:1.45;' +
    'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'font-variant-numeric:tabular-nums;box-sizing:border-box;user-select:none;' +
    BADGE_MODE_STYLES[mode]
  );
}

async function renderBadge(pill, badge, mode, prevSig = null) {
  const text = mode === 'm0' ? '[JC]' : formatResponseBadgeLabel(badge);
  const tone = badgeTone(badge);
  const sig = `${mode}:${tone}:${text}`;
  if (prevSig === sig) return sig;

  const desiredStyle = badgeStyle(badge, mode);
  if (typeof pill.setStyleAttribute === 'function') {
    await pill.setStyleAttribute(desiredStyle);
  } else if (pill.style) {
    pill.style.cssText = desiredStyle;
  }
  if (typeof pill.setTextContent === 'function') await pill.setTextContent(text);
  else pill.textContent = text;
  if (typeof pill.setAttribute === 'function') await pill.setAttribute('x-jc-sig', sig);
  return sig;
}

function teleBuildAttemptAnchors(snap) {
  const anchors = new Set();
  for (let i = snap.length - 1; i >= 0 && anchors.size < 6; i -= 1) {
    if (snap[i].text.trim().length >= 24) {
      anchors.add(hashText(`${snap[i].role}:${snap[i].text.trim().slice(0, 120)}`));
    }
  }
  return anchors;
}

function teleAnchorOverlap(att, { wire, wireAnchors }) {
  const score = (anchors) => {
    let n = 0;
    for (const a of wireAnchors) if (anchors.has(a)) n++;
    return n;
  };
  let best = score(att.anchors);
  if (wire.format === 'openai' || wire.format === 'anthropic') {
    for (const anchors of att.openAIForms.values()) best = Math.max(best, score(anchors));
  }
  if (wire.format === 'gemini' || wire.format === 'anthropic') {
    for (const anchors of att.geminiAnchors) best = Math.max(best, score(anchors));
  }
  return best;
}

function teleSnapDiffScore(formSnap, wireSnap) {
  const counts = new Map();
  for (let i = 0; i < formSnap.length; i += 1) {
    const k = `${formSnap[i].role}\0${formSnap[i].text}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let matched = 0;
  for (let i = 0; i < wireSnap.length; i += 1) {
    const k = `${wireSnap[i].role}\0${wireSnap[i].text}`;
    const c = counts.get(k) || 0;
    if (c > 0) {
      matched += 1;
      counts.set(k, c - 1);
    }
  }
  return { symDiff: formSnap.length + wireSnap.length - 2 * matched, matched };
}

function teleFullPromptScore(att, wireSnap, wireFormat) {
  const forms = [att.snap];
  const merged = teleCollapseLeadSystemSnap(att.snap);
  if (merged !== att.snap) forms.push(merged);
  if (wireFormat === 'openai' || wireFormat === 'anthropic') {
    for (const f of teleOpenAIForms(att.snap, merged)) forms.push(f);
  }
  if (wireFormat === 'gemini' || wireFormat === 'anthropic') {
    for (const joiner of TELE_GEMINI_JOINERS) forms.push(teleCollapseRoles(merged, joiner));
    if (wireFormat === 'anthropic' && merged !== att.snap) {
      for (const joiner of TELE_GEMINI_JOINERS) forms.push(teleCollapseRoles(att.snap, joiner));
    }
  }
  let best = null;
  for (const form of forms) {
    const cur = teleSnapDiffScore(form, wireSnap);
    if (
      !best ||
      cur.matched > best.matched ||
      (cur.matched === best.matched && cur.symDiff < best.symDiff)
    ) {
      best = cur;
      if (best.symDiff === 0) break;
    }
  }
  return best || { symDiff: Infinity, matched: 0 };
}

function teleIsOwnSystemOneUrl(url, customUrl) {
  if (typeof url !== 'string' || !url) return false;
  const lower = url.toLowerCase();
  if (lower.startsWith(LOG_UPLOAD_URL.toLowerCase())) return true;
  if (lower.includes('/api/alpha/decisions') || lower.includes('/v1/systemone')) return true;
  if (customUrl && lower.startsWith(customUrl.toLowerCase())) return true;
  return false;
}
function createCacheTelemetry({
  api,
  storage,
  nowFn = () => Date.now(),
  scheduleFn = null,
  clearTimerFn = null,
  onCacheUsageLogged = null,
} = {}) {
  let masterEnabled = true;
  let telemetryEnabled = true;
  let showBadge = true;
  let customEndpoint = '';
  let disposed = false;
  let configEpoch = 0;
  let permissionState =
    api && typeof api.getFetchLogs === 'function' ? 'prompt' : 'unavailable';
  let domPermissionState =
    api && typeof api.getRootDocument === 'function' ? 'prompt' : 'unavailable';
  let rootDoc = null;
  let domObserver = null;
  let observerStart = null;
  let watchedList = null;
  let searching = false;
  let activeScope = null;
  let mobile = null;
  let writing = 0;
  let domReconciling = false;
  let domReconcilePending = false;
  let scanInFlight = null;
  let lastScanReason = null;
  let attemptSeq = 0;
  let roomSeq = 0;
  const sessionNonce = hashText(`${nowFn()}:${Math.random()}`);

  const roomIds = new Map();
  const previousOutbound = new Map();
  const previousWire = new Map();
  const rebaseHistory = new Map();
  const pendingAttempts = new Map();
  const latestAttemptByScope = new Map();
  const lastOutboundByScope = new Map();
  const lastCompletedByScope = new Map();
  const seenResponses = new Map();
  const timers = new Set();
  const timerByKey = new Map();
  const domBadgeState = new Map();
  const domPillRegistry = new Map();
  const domClickHandlers = new Map();
  const onDomMutation = () => {
    if ((writing && !watchedList) || !isBadgeActive() || !badges.some(isDomBadge)) return;
    schedule(
      () => {
        if (domReconciling) return onDomMutation();
        return reconcileDomBadges();
      },
      DOM_RECONCILE_DEBOUNCE_MS,
      'dom:reconcile'
    );
  };
  let resizeHandler = null;
  let badges = [];
  let badgesLoadPromise = null;
  const isDomBadge = (b) => typeof b?.chatId === 'string' && SAFE_CHAT_ID_RE.test(b.chatId);

  const isTelemetryActive = () => !disposed && masterEnabled && telemetryEnabled;
  const isBadgeActive = () => !disposed && masterEnabled && showBadge;

  const getRoomId = (scopeKey) => {
    const k = String(scopeKey || 'default');
    if (!roomIds.has(k)) {
      roomSeq += 1;
      roomIds.set(k, roomSeq);
    }
    return roomIds.get(k);
  };

  const setBounded = (map, key, value, max) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      map.delete(map.keys().next().value);
    }
  };

  const clearTimerForKey = (key) => {
    if (!key) return;
    const existing = timerByKey.get(key);
    if (existing != null) {
      timerByKey.delete(key);
      timers.delete(existing);
      if (clearTimerFn) clearTimerFn(existing);
      else clearTimeout(existing);
    }
  };

  const clearScanTimers = () => {
    for (const [key, handle] of timerByKey.entries()) {
      if (key.startsWith('peek:') || key === 'dom:reconcile') continue;
      timerByKey.delete(key);
      timers.delete(handle);
      if (clearTimerFn) clearTimerFn(handle);
      else clearTimeout(handle);
    }
  };

  const clearAllTimers = () => {
    for (const t of timers) {
      if (clearTimerFn) clearTimerFn(t);
      else clearTimeout(t);
    }
    timers.clear();
    timerByKey.clear();
  };

  const schedule = (fn, delayMs, key = null) => {
    if (disposed) return null;
    if (key) clearTimerForKey(key);
    let handle = null;
    const run = () => {
      if (handle != null) timers.delete(handle);
      if (key && timerByKey.get(key) === handle) timerByKey.delete(key);
      if (!disposed) return fn();
      return undefined;
    };
    if (scheduleFn) {
      handle = scheduleFn(run, delayMs);
    } else {
      handle = setTimeout(() => {
        void run();
      }, delayMs);
      if (handle && typeof handle === 'object' && typeof handle.unref === 'function') {
        handle.unref();
      }
    }
    if (handle != null) {
      timers.add(handle);
      if (key) timerByKey.set(key, handle);
    }
    return handle;
  };

  const ensureBadgesLoaded = () => {
    if (badgesLoadPromise) return badgesLoadPromise;
    badgesLoadPromise = (async () => {
      if (storage && typeof storage.getResponseBadges === 'function') {
        try {
          const stored = await storage.getResponseBadges();
          if (Array.isArray(stored) && stored.length > 0) {
            const existingIds = new Set(badges.map((b) => b.badgeId).filter(Boolean));
            const existingMsgKeys = new Set(badges.map((b) => b.msgKey).filter(Boolean));
            for (const raw of stored) {
              if (!isDomBadge(raw)) continue;
              if (
                (raw.badgeId && existingIds.has(raw.badgeId)) ||
                (raw.msgKey && existingMsgKeys.has(raw.msgKey))
              ) {
                continue;
              }
              const { attempt: _attempt, keys: _keys, ...normalized } = raw;
              badges.push(normalized);
              if (badges.length >= MAX_BADGE_ENTRIES) break;
            }
          }
        } catch {
          // Non-fatal
        }
      }
    })();
    return badgesLoadPromise;
  };
  void ensureBadgesLoaded();

  const persistBadges = () => {
    if (disposed || !storage || typeof storage.saveResponseBadges !== 'function') return;
    const epoch = configEpoch;
    void ensureBadgesLoaded()
      .then(() => {
        if (disposed || !masterEnabled || epoch !== configEpoch) return;
        const snapshot = badges.slice(0, MAX_BADGE_ENTRIES).map(({ attempt: _a, ...rest }) => rest);
        return storage.saveResponseBadges(snapshot);
      })
      .catch(() => {});
  };

  const getBadgeIdentity = (b) =>
    (typeof b?.msgKey === 'string' && b.msgKey.startsWith('m:') ? b.msgKey : null) ||
    (typeof b?.chatId === 'string' && SAFE_CHAT_ID_RE.test(b.chatId) ? b.chatId : null);

  async function unwrapSafeList(list) {
    if (!list) return [];
    if (Array.isArray(list)) return list;
    if (api && typeof api.unwarpSafeArray === 'function') {
      try {
        const arr = await api.unwarpSafeArray(list);
        if (Array.isArray(arr)) return arr;
      } catch {
        // Fall back to length/at
      }
    }
    if (typeof list.length === 'function' && typeof list.at === 'function') {
      try {
        const n = await list.length();
        const out = [];
        for (let i = 0; i < n; i += 1) {
          const item = await list.at(i);
          if (item) out.push(item);
        }
        return out;
      } catch {
        return [];
      }
    }
    return [];
  }

  function rememberScope(charIdx, chatIdx, key) {
    if (key && Number.isInteger(charIdx) && charIdx >= 0 && Number.isInteger(chatIdx) && chatIdx >= 0) {
      activeScope = { charIdx, chatIdx, hash: hashText(key) };
    }
  }

  async function resolveActiveScopeHash() {
    const scoped = badges.filter((b) => isDomBadge(b) && b.scopeHash);
    if (!api || !scoped.length) return null;
    try {
      const charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      if (charIdx < 0) return typeof api.getCurrentCharacterIndex === 'function' ? false : null;
      const chatIdx =
        typeof api.getCurrentChatIndex === 'function' ? await api.getCurrentChatIndex() : -1;
      // A slot can be reused. Only a visible candidate from another room
      // (including a shared message UUID) requires rechecking a warm slot.
      const hit = activeScope?.charIdx === charIdx && activeScope.chatIdx === chatIdx;
      if (!hit) activeScope = null;
      const candidates = hit ? scoped.filter((b) => b.scopeHash !== activeScope.hash) : scoped;
      if (!candidates.length) return activeScope.hash;
      if (watchedList?.querySelector) {
        const selector = candidates.map((b) => `.risu-chat[data-chat-id="${b.chatId}"]`).join(',');
        if (!(await watchedList.querySelector(selector))) return hit ? activeScope.hash : false;
      } else if (
        hit &&
        !candidates.some((a) =>
          scoped.some((b) => a.chatId === b.chatId && b.scopeHash === activeScope.hash)
        )
      ) {
        return activeScope.hash;
      }
      const ch =
        typeof api.getCharacterFromIndex === 'function'
          ? await api.getCharacterFromIndex(charIdx)
          : null;
      let chat = ch?.chats?.[chatIdx];
      if (!chat?.id && chatIdx >= 0 && typeof api.getChatFromIndex === 'function') {
        chat = await api.getChatFromIndex(charIdx, chatIdx);
      }
      const charId = ch?.chaId ? String(ch.chaId) : charIdx >= 0 ? `idx_${charIdx}` : null;
      const chatId = chat?.id ? String(chat.id) : chatIdx >= 0 ? `chat_${chatIdx}` : null;
      if (charId && chatId) {
        const key = `char:${charId}:chat:${chatId}`;
        if (ch?.chaId && chat?.id) rememberScope(charIdx, chatIdx, key);
        return hashText(key);
      }
    } catch {
      // Non-fatal
    }
    return null;
  }

  async function detectMobileViewport() {
    if (rootDoc && typeof rootDoc.querySelector === 'function') {
      try {
        const body = await rootDoc.querySelector('body');
        const rect =
          body && typeof body.getBoundingClientRect === 'function'
            ? await body.getBoundingClientRect()
            : null;
        if (rect && Number.isFinite(rect.width) && rect.width > 0) {
          return rect.width <= MOBILE_VIEWPORT_MAX_PX;
        }
      } catch {
        // Fallback below
      }
    }
    if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
      return window.innerWidth <= MOBILE_VIEWPORT_MAX_PX;
    }
    return false;
  }

  function scheduleDomReconcile(delayMs = DOM_RECONCILE_DEBOUNCE_MS) {
    if (disposed || !rootDoc || domPermissionState !== 'granted') return;
    if (delayMs <= 0) {
      clearTimerForKey('dom:reconcile');
      void reconcileDomBadges();
      return;
    }
    schedule(() => reconcileDomBadges(), delayMs, 'dom:reconcile');
  }

  function triggerMobilePeek(identityKey) {
    if (!identityKey || disposed) return;
    let st = domBadgeState.get(identityKey);
    if (!st) {
      st = { expanded: false, manual: false, peekTimer: null };
      setBounded(domBadgeState, identityKey, st, MAX_BADGE_ENTRIES);
    }
    if (st.manual) return;
    st.expanded = true;
    const peekKey = `peek:${identityKey}`;
    clearTimerForKey(peekKey);
    st.peekTimer = schedule(
      () => {
        st.peekTimer = null;
        if (!st.manual && !disposed) {
          st.expanded = false;
          return refreshPill(identityKey).catch(() => {});
        }
      },
      MOBILE_BADGE_PEEK_MS,
      peekKey
    );
  }

  async function writeDom(fn) {
    writing += 1;
    try {
      return await fn();
    } finally {
      writing -= 1;
    }
  }

  async function refreshPill(id, badge = badges.find((b) => getBadgeIdentity(b) === id)) {
    const tracked = domPillRegistry.get(id);
    if (!tracked || !badge || !isBadgeActive()) return;
    const mode = mobile ? (domBadgeState.get(id)?.expanded ? 'm1' : 'm0') : 'pc';
    if (tracked.badge === badge && tracked.sig.startsWith(`${mode}:`)) return;
    tracked.sig = await writeDom(() => renderBadge(tracked.pill, badge, mode, tracked.sig));
    tracked.badge = badge;
  }

  async function releaseTrackedPill(identityKey) {
    const tracked = domPillRegistry.get(identityKey);
    if (!tracked) return;
    domPillRegistry.delete(identityKey);
    try {
      if (tracked.listenerId != null && typeof tracked.pill?.removeEventListener === 'function') {
        await tracked.pill.removeEventListener('click', tracked.listenerId);
      }
    } catch {
      // Non-fatal
    }
    try {
      if (typeof tracked.pill?.remove === 'function') await writeDom(() => tracked.pill.remove());
    } catch {
      // Non-fatal
    }
  }

  const getClickHandler = (identityKey) => {
    let fn = domClickHandlers.get(identityKey);
    if (!fn) {
      fn = async () => {
        if (disposed || !isBadgeActive()) return;
        const pill = domPillRegistry.get(identityKey)?.pill;
        const latest = badges.find((x) => getBadgeIdentity(x) === identityKey);
        if (!pill || !latest) return;
        mobile = await detectMobileViewport();
        if (mobile) {
          let cur = domBadgeState.get(identityKey);
          if (!cur) {
            cur = { expanded: false, manual: false, peekTimer: null };
            setBounded(domBadgeState, identityKey, cur, MAX_BADGE_ENTRIES);
          }
          clearTimerForKey(`peek:${identityKey}`);
          cur.peekTimer = null;
          cur.manual = true;
          cur.expanded = !cur.expanded;
        }
        try {
          await refreshPill(identityKey, latest);
        } catch {
          scheduleDomReconcile(0);
        }
      };
      setBounded(domClickHandlers, identityKey, fn, MAX_BADGE_ENTRIES);
    }
    return fn;
  };

  function startDomObserver() {
    if (!isBadgeActive() || !rootDoc || domPermissionState !== 'granted' || !badges.some(isDomBadge)) {
      return;
    }
    observerStart ??= bindObserver().finally(() => {
      observerStart = null;
    });
    return observerStart;
  }

  async function bindObserver() {
    const doc = rootDoc;
    if (typeof api?.createMutationObserver === 'function') {
      try {
        if (watchedList && (await watchedList.matches?.(':root *'))) return;
        if (searching && !(await doc.querySelector('.default-chat-screen, .risu-chat'))) return;
        searching = false;
        const row = await doc.querySelector('.default-chat-screen .chat-message-container');
        const list =
          (await row?.getParent?.()) ||
          (await doc.querySelector('.default-chat-screen > .flex.flex-col-reverse'));
        if (watchedList && watchedList !== list) activeScope = null;
        const obs = domObserver || (await api.createMutationObserver(onDomMutation));
        if (domObserver) await obs.disconnect();
        domObserver = obs;
        if (disposed || !isBadgeActive() || doc !== rootDoc || !badges.some(isDomBadge)) return;
        watchedList = list;
        // Watch the list and its ancestors for replacements, never the composer subtree.
        let node = list || (await doc.querySelector('.default-chat-screen'));
        if (!node) {
          const app = await doc.querySelector('#app main');
          searching = !!app && !(await doc.querySelector('.risu-chat'));
          await obs.observe(
            app || (await doc.querySelector('body')) || doc,
            app ? { childList: true, subtree: true } : { childList: true }
          );
        }
        while (node) {
          await obs.observe(node, { childList: true });
          if (await node.matches?.('main, #app, body')) break;
          node = await node.getParent?.();
        }
      } catch {
        watchedList = null;
      }
    }
    if (!isBadgeActive() || !badges.some(isDomBadge)) return;
    if (!resizeHandler && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      resizeHandler = () => {
        mobile = null;
        if (!disposed && isBadgeActive()) scheduleDomReconcile(DOM_RECONCILE_DEBOUNCE_MS);
      };
      window.addEventListener('resize', resizeHandler);
    }
  }

  async function stopDomObserver() {
    if (observerStart) await observerStart;
    watchedList = null;
    searching = false;
    activeScope = null;
    mobile = null;
    clearTimerForKey('dom:reconcile');
    if (resizeHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', resizeHandler);
      resizeHandler = null;
    }
    if (domObserver) {
      const obs = domObserver;
      domObserver = null;
      try {
        await obs.disconnect?.();
      } catch {
        // Non-fatal
      }
    }
  }

  async function clearDomBadges(doc = rootDoc) {
    if (!domPillRegistry.size && !badges.some(isDomBadge)) return;
    for (const idKey of [...domPillRegistry.keys()]) {
      await releaseTrackedPill(idKey);
    }
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    try {
      const existing = await unwrapSafeList(await doc.querySelectorAll('[x-jc-badge]'));
      for (const el of existing) {
        try {
          if (el && typeof el.remove === 'function') await el.remove();
        } catch {
          // Ignore stale node removal errors
        }
      }
    } catch {
      // Non-fatal
    }
  }

  async function reconcileDomBadges() {
    if (disposed || !rootDoc || domPermissionState !== 'granted') return;
    if (domReconciling) {
      domReconcilePending = true;
      return;
    }
    domReconciling = true;
    const epoch = configEpoch;
    try {
      await ensureBadgesLoaded();
      if (disposed || !rootDoc) return;
      if (!isBadgeActive() || !badges.some(isDomBadge)) {
        if (domObserver || resizeHandler) await stopDomObserver();
        if (domPillRegistry.size) await clearDomBadges();
        return;
      }
      await startDomObserver();
      if (!isBadgeActive() || epoch !== configEpoch) return;
      if (searching) {
        for (const id of [...domPillRegistry.keys()]) await releaseTrackedPill(id);
        return;
      }

      const activeScopeHash = await resolveActiveScopeHash();
      // false means no scoped rows were found. null preserves legacy matching.
      if (!isBadgeActive() || epoch !== configEpoch) return;

      // Filter to active room (when resolvable) and keep at most one badge per chatId
      // so branched rooms sharing a message UUID never overwrite each other on every pass.
      const seenChatIds = new Set();
      const renderList = [];
      const activeIdentityKeys = new Set();
      for (const b of badges) {
        if (!isDomBadge(b)) continue;
        if (activeScopeHash !== null && b.scopeHash && b.scopeHash !== activeScopeHash) continue;
        if (seenChatIds.has(b.chatId)) continue;
        seenChatIds.add(b.chatId);
        const identityKey = getBadgeIdentity(b);
        if (!identityKey) continue;
        activeIdentityKeys.add(identityKey);
        renderList.push({ badge: b, identityKey });
      }

      // Release evicted or other-room tracked pills and their listeners cleanly.
      for (const idKey of [...domPillRegistry.keys()]) {
        if (!activeIdentityKeys.has(idKey)) {
          await releaseTrackedPill(idKey);
        }
      }

      if (!renderList.length) return;
      mobile ??= await detectMobileViewport();
      // SafeClassArray.length is one RPC. Never unwrap every matched node here.
      let intact = false;
      if (domPillRegistry.size && rootDoc.querySelectorAll) {
        try {
          const selector = [...domPillRegistry.values()]
            .map(({ chatId }) => `.risu-chat[data-chat-id="${chatId}"] [x-jc-badge="${chatId}"]`)
            .join(',');
          const found = await rootDoc.querySelectorAll(selector);
          intact =
            (Array.isArray(found) ? found.length : await found.length()) === domPillRegistry.size;
        } catch {
          /* Older hosts use per-row lookup. */
        }
      }
      const missing = renderList.filter(({ identityKey }) => !domPillRegistry.has(identityKey));
      let skipMissing = false;
      if (missing.length > 1 && watchedList?.querySelector) {
        const selector = missing.map(
          ({ badge }) => `.risu-chat[data-chat-id="${badge.chatId}"] .chattext`
        );
        try {
          skipMissing = !(await watchedList.querySelector(selector.join(',')));
        } catch {
          // Non-fatal
        }
      }

      for (const { badge: b, identityKey } of renderList) {
        if (disposed || !rootDoc || !isBadgeActive() || epoch !== configEpoch) break;

        const tracked = domPillRegistry.get(identityKey);
        if (!tracked && skipMissing) continue;
        if (tracked && intact) {
          await refreshPill(identityKey, b).catch(() => {});
          continue;
        }

        let chatText = null;
        try {
          chatText = await rootDoc.querySelector(`.risu-chat[data-chat-id="${b.chatId}"] .chattext`);
        } catch {
          continue;
        }
        // Skip when message is absent or currently in edit mode (.chattext unmounted).
        if (!chatText) {
          if (tracked) await releaseTrackedPill(identityKey);
          continue;
        }

        let hostParent = null;
        try {
          hostParent =
            typeof chatText.getParent === 'function' ? await chatText.getParent() : null;
        } catch {
          hostParent = null;
        }
        if (!hostParent) continue;

        const st = domBadgeState.get(identityKey);
        const mode = mobile ? (st?.expanded ? 'm1' : 'm0') : 'pc';

        let existing = null;
        try {
          existing =
            typeof hostParent.querySelector === 'function'
              ? await hostParent.querySelector(`[x-jc-badge="${b.chatId}"]`)
              : await rootDoc.querySelector(
                  `.risu-chat[data-chat-id="${b.chatId}"] [x-jc-badge="${b.chatId}"]`
                );
        } catch {
          existing = null;
        }

        if (existing && tracked) {
          await refreshPill(identityKey, b).catch(() => {});
          continue;
        }
        if (existing) {
          const existingId =
            typeof existing.getAttribute === 'function'
              ? await existing.getAttribute('x-jc-id').catch(() => null)
              : null;
          if (existingId && existingId !== identityKey) {
            await releaseTrackedPill(existingId);
            try {
              if (typeof existing.remove === 'function') await writeDom(() => existing.remove());
            } catch {
              // Ignore
            }
            existing = null;
          }
        }

        if (existing) {
          const prevSig =
            typeof existing.getAttribute === 'function'
              ? await existing.getAttribute('x-jc-sig').catch(() => null)
              : null;
          try {
            await writeDom(() => renderBadge(existing, b, mode, prevSig));
          } catch {
            // Non-fatal
          }
          continue;
        }

        // Release any previously detached listener/pill for this identity before mounting a fresh one.
        if (domPillRegistry.has(identityKey)) {
          await releaseTrackedPill(identityKey);
        }

        if (disposed || !rootDoc || !isBadgeActive() || epoch !== configEpoch) break;

        try {
          const pill = await rootDoc.createElement('span');
          if (!pill) continue;
          if (typeof pill.setAttribute === 'function') {
            await pill.setAttribute('x-jc-badge', b.chatId);
            await pill.setAttribute('x-jc-id', identityKey);
          }
          const sig = await renderBadge(pill, b, mode);

          let listenerId = null;
          if (typeof pill.addEventListener === 'function') {
            listenerId = await pill.addEventListener('click', getClickHandler(identityKey));
          }

          // Re-verify active state immediately before appending to prevent post-disable/dispose leaks.
          if (disposed || !rootDoc || !isBadgeActive() || epoch !== configEpoch) {
            if (listenerId != null && typeof pill.removeEventListener === 'function') {
              await pill.removeEventListener('click', listenerId).catch(() => {});
            }
            break;
          }

          if (typeof hostParent.appendChild === 'function') {
            await writeDom(() => hostParent.appendChild(pill));
            domPillRegistry.set(identityKey, { pill, listenerId, chatId: b.chatId, sig, badge: b });
            if (!isBadgeActive() || epoch !== configEpoch) await releaseTrackedPill(identityKey);
          }
        } catch {
          // Non-fatal
        }
      }
    } finally {
      domReconciling = false;
      if (domReconcilePending && !disposed) {
        domReconcilePending = false;
        scheduleDomReconcile(0);
      }
    }
  }

  async function requestDomPermission() {
    if (disposed || !api || typeof api.getRootDocument !== 'function') {
      domPermissionState = 'unavailable';
      return false;
    }
    if (domPermissionState === 'granted' && rootDoc) {
      await reconcileDomBadges();
      return true;
    }
    const epoch = configEpoch;
    try {
      if (typeof api.requestPluginPermission === 'function') {
        const granted = await api.requestPluginPermission('mainDom');
        if (disposed || epoch !== configEpoch) return false;
        if (granted === false) {
          domPermissionState = 'denied';
          return false;
        }
      }
      const doc = await api.getRootDocument();
      if (disposed || epoch !== configEpoch) return false;
      if (!doc) {
        domPermissionState = 'denied';
        return false;
      }
      rootDoc = doc;
      domPermissionState = 'granted';
      await reconcileDomBadges();
      return true;
    } catch {
      domPermissionState = 'denied';
      return false;
    }
  }

  const upsertBadge = (entry, { peekMobile = false } = {}) => {
    if (!isBadgeActive() || !isDomBadge(entry)) return;
    const idx = badges.findIndex((b) => {
      if (entry.msgKey && b.msgKey) return entry.msgKey === b.msgKey;
      return entry.badgeId && entry.badgeId === b.badgeId;
    });
    if (idx >= 0) {
      badges[idx] = { ...badges[idx], ...entry };
    } else {
      badges.unshift(entry);
      if (badges.length > MAX_BADGE_ENTRIES) badges.length = MAX_BADGE_ENTRIES;
    }
    persistBadges();
    if (peekMobile && (domPermissionState === 'prompt' || domPermissionState === 'granted')) {
      const identityKey = getBadgeIdentity(idx >= 0 ? badges[idx] : entry);
      if (!domBadgeState.has(identityKey)) mobile = null;
      triggerMobilePeek(identityKey);
    }
    scheduleDomReconcile(0);
  };

  const pruneAttempts = (nowMs) => {
    for (const [id, att] of pendingAttempts.entries()) {
      if (nowMs - att.startedAt > ATTEMPT_TTL_MS) {
        pendingAttempts.delete(id);
      }
    }
    while (pendingAttempts.size > MAX_PENDING_ATTEMPTS) {
      pendingAttempts.delete(pendingAttempts.keys().next().value);
    }
  };

  const entryKey = (entry, parsed) => {
    if (parsed?.responseId) return `rid:${parsed.responseId}`;
    const bodyHash = hashText(typeof entry?.body === 'string' ? entry.body : JSON.stringify(entry?.body || ''));
    const respHash = hashText(
      typeof entry?.response === 'string' ? entry.response : JSON.stringify(entry?.response || '')
    );
    const ts = Number.isFinite(entry?.timestamp) ? entry.timestamp : '';
    return `fp:${bodyHash}:${respHash}:${ts}`;
  };

  const withinAttemptTime = (att, ts) =>
    ts === null || (ts >= att.startedAt - 5_000 && ts <= att.startedAt + ATTEMPT_TTL_MS);

  const matchesExact = (att, format, wireSeqHash, wireMergedHash) =>
    att.seqHash === wireSeqHash ||
    att.mergedSeqHash === wireMergedHash ||
    ((format === 'openai' || format === 'anthropic') && att.openAIForms.has(wireSeqHash)) ||
    ((format === 'gemini' || format === 'anthropic') && att.geminiSeqHashes.has(wireSeqHash));

  const resolveCandidates = (wireEntries, preferredScopeKey, reservedPendingAttempts) => {
    const remainingAttempts = new Map(pendingAttempts);
    const assigned = new Map();
    const ambiguousEntries = new Set();
    let sawAmbiguous = false;

    // Pass 1: exact / collapsed-exact matches ALWAYS beat anchored fallbacks.
    const exactByAttempt = new Map();
    for (let i = 0; i < wireEntries.length; i += 1) {
      const cand = wireEntries[i];
      const matches = [...remainingAttempts.values()].filter(
        (att) =>
          withinAttemptTime(att, cand.ts) &&
          matchesExact(att, cand.wire.format, cand.wireSeqHash, cand.wireMergedHash)
      );
      let chosen = null;
      if (matches.length === 1) {
        chosen = matches[0];
      } else if (matches.length > 1) {
        if (preferredScopeKey) {
          const scoped = matches.filter((a) => a.scopeKey === preferredScopeKey);
          if (scoped.length >= 1) chosen = scoped[scoped.length - 1];
        }
        if (!chosen && new Set(matches.map((a) => a.scopeKey)).size === 1) {
          chosen = matches[matches.length - 1];
        }
        if (!chosen) {
          sawAmbiguous = true;
          ambiguousEntries.add(i);
          for (const m of matches) remainingAttempts.delete(m.attempt);
          continue;
        }
        // Keep retries visible to competing exact responses until Pass 1 finishes.
        for (const other of matches) {
          if (other !== chosen && other.scopeKey === chosen.scopeKey) {
            reservedPendingAttempts.add(other.attempt);
          }
        }
      }
      if (chosen) {
        if (!exactByAttempt.has(chosen.attempt)) exactByAttempt.set(chosen.attempt, []);
        exactByAttempt.get(chosen.attempt).push({ idx: i, att: chosen });
      }
    }

    for (const [attId, list] of exactByAttempt.entries()) {
      remainingAttempts.delete(attId);
      if (list.length === 1) {
        assigned.set(list[0].idx, list[0].att);
      } else {
        sawAmbiguous = true;
        for (const item of list) ambiguousEntries.add(item.idx);
      }
    }

    // Exclude streaming requests and older exact retries from this scan's fallback only.
    for (const attId of reservedPendingAttempts) remainingAttempts.delete(attId);

    // Pass 2: multi-anchor fallback strictly requires >= 2 independent matching anchors.
    const isPass2ScaleMismatch = (att, cand) => {
      if (cand.usage?.evidence !== 'reported') return false;
      const promptTokens = cand.usage.promptTokens;
      if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) return false;
      if (!Array.isArray(cand.wireSnap) || !Array.isArray(att?.snap)) return false;
      const attEstTokens = Number.isFinite(att.outbound?.estTokens)
        ? att.outbound.estTokens
        : teleSnapTokens(att.snap);
      const wireEstTokens = teleSnapTokens(cand.wireSnap);
      if (attEstTokens < 4000 || wireEstTokens < 4000) return false;
      if (promptTokens * 20 >= attEstTokens || promptTokens * 20 >= wireEstTokens) return false;
      return computeEmittedToWireFirstDiff(att.snap, cand.wireSnap, cand.wire.format) !== null;
    };

    const anchoredByAttempt = new Map();
    const scaleMismatchIndices = new Set();
    for (let i = 0; i < wireEntries.length; i += 1) {
      if (assigned.has(i) || ambiguousEntries.has(i)) continue;
      const cand = wireEntries[i];
      if (cand.wireAnchors.size < 2) continue;
      // Short auxiliary calls often copy both the system and the last user message.
      if (cand.wire.messages.length === 2 && ['openai', 'gemini', 'anthropic'].includes(cand.wire.format)) continue;

      const scored = [];
      for (const att of remainingAttempts.values()) {
        if (!withinAttemptTime(att, cand.ts)) continue;
        const overlap = teleAnchorOverlap(att, cand);
        if (overlap >= 2) {
          scored.push({ att, overlap });
        }
      }
      if (scored.length === 0) continue;

      let chosen = null;
      if (scored.length === 1) {
        chosen = scored[0];
      } else {
        scored.sort((a, b) => b.overlap - a.overlap);
        if (scored[0].overlap > scored[1].overlap) {
          chosen = scored[0];
        } else {
          const topOverlap = scored[0].overlap;
          let tied = scored.filter((s) => s.overlap === topOverlap);
          if (tied.some(({ att }) => isPass2ScaleMismatch(att, cand))) {
            scaleMismatchIndices.add(i);
            continue;
          }
          if (topOverlap >= 6 && Array.isArray(cand.wireSnap)) {
            const scoredTie = tied.map((s) => ({
              ...s,
              full: teleFullPromptScore(s.att, cand.wireSnap, cand.wire.format),
            }));
            scoredTie.sort(
              (a, b) => b.full.matched - a.full.matched || a.full.symDiff - b.full.symDiff
            );
            if (scoredTie[0].full.matched > scoredTie[1].full.matched) {
              chosen = scoredTie[0];
            }
          }
          if (!chosen && preferredScopeKey) {
            const scoped = tied.filter((s) => s.att.scopeKey === preferredScopeKey);
            if (scoped.length === 1) chosen = scoped[0];
            else if (scoped.length > 1) tied = scoped;
          }
          const first = tied[0].att;
          const sameRoom =
            first.scopeKey && tied.every(({ att }) => att.scopeKey === first.scopeKey);
          if (!chosen && cand.wire.format === 'gemini') {
            const samePrompt =
              tied.every(({ att }) => att.seqHash === first.seqHash) ||
              [...first.geminiSeqHashes].some((hash) =>
                tied.every(({ att }) => att.geminiSeqHashes.has(hash))
              );
            if (sameRoom && samePrompt) {
              chosen = tied.reduce((a, b) => (a.att.attempt > b.att.attempt ? a : b));
            }
          }
          if (!chosen) {
            // A later exact match for one retry cannot identify this other response.
            if (sameRoom && cand.key) {
              for (const { att } of tied) (att.tiedResponseKeys ??= new Set()).add(cand.key);
            }
            sawAmbiguous = true;
            ambiguousEntries.add(i);
            continue;
          }
        }
      }
      if (chosen && isPass2ScaleMismatch(chosen.att, cand)) {
        scaleMismatchIndices.add(i);
        continue;
      }
      // Finalized attempts still compete on rescans but cannot win a fallback match.
      if (chosen && !chosen.att.loggedUnavailable && !chosen.att.tiedResponseKeys?.has(cand.key)) {
        const id = chosen.att.attempt;
        if (!anchoredByAttempt.has(id)) anchoredByAttempt.set(id, []);
        anchoredByAttempt.get(id).push({ idx: i, att: chosen.att, overlap: chosen.overlap });
      }
    }

    for (const [attId, list] of anchoredByAttempt.entries()) {
      if (list.length === 1) {
        assigned.set(list[0].idx, list[0].att);
        remainingAttempts.delete(attId);
      } else {
        list.sort((a, b) => b.overlap - a.overlap);
        if (list[0].overlap > list[1].overlap) {
          assigned.set(list[0].idx, list[0].att);
          remainingAttempts.delete(attId);
        } else {
          const topOverlap = list[0].overlap;
          const topList = list.filter((x) => x.overlap === topOverlap);
          if (topOverlap >= 6 && topList.every((x) => Array.isArray(wireEntries[x.idx]?.wireSnap))) {
            const scoredTie = topList.map((x) => ({
              ...x,
              full: teleFullPromptScore(
                x.att,
                wireEntries[x.idx].wireSnap,
                wireEntries[x.idx].wire.format
              ),
            }));
            scoredTie.sort(
              (a, b) => b.full.matched - a.full.matched || a.full.symDiff - b.full.symDiff
            );
            if (scoredTie[0].full.matched > scoredTie[1].full.matched) {
              assigned.set(scoredTie[0].idx, scoredTie[0].att);
              remainingAttempts.delete(attId);
              continue;
            }
          }
          sawAmbiguous = true;
          for (const item of list) ambiguousEntries.add(item.idx);
        }
      }
    }

    let scaleMismatchCount = 0;
    for (const idx of scaleMismatchIndices) {
      if (!assigned.has(idx)) scaleMismatchCount += 1;
    }

    return { assigned, ambiguousEntries, sawAmbiguous, scaleMismatchCount };
  };

  async function snapshotWatermark(prefetchedLogs = null) {
    if (!api || typeof api.getFetchLogs !== 'function') return;
    try {
      const logs = Array.isArray(prefetchedLogs) ? prefetchedLogs : await api.getFetchLogs();
      if (!Array.isArray(logs)) return;
      for (const entry of logs) {
        if (!entry || typeof entry !== 'object') continue;
        if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) continue;
        const parsed = parseServerUsage(entry.response);
        if (parsed.pending) continue;
        setBounded(seenResponses, entryKey(entry, parsed), true, MAX_SEEN_RESPONSES);
      }
    } catch {
      // Non-fatal
    }
  }

  async function requestPermission() {
    if (disposed || !api || typeof api.getFetchLogs !== 'function') {
      permissionState = 'unavailable';
      return false;
    }
    if (permissionState === 'granted') {
      return true;
    }
    const epoch = configEpoch;
    try {
      if (typeof api.requestPluginPermission === 'function') {
        const granted = await api.requestPluginPermission('fetchLogs');
        if (disposed || epoch !== configEpoch) return false;
        if (!granted) {
          permissionState = 'denied';
          return false;
        }
      }
      const probe = await api.getFetchLogs();
      if (disposed || epoch !== configEpoch) return false;
      if (probe === null) {
        permissionState = 'denied';
        return false;
      }
      permissionState = 'granted';
      if (pendingAttempts.size === 0) {
        await snapshotWatermark(probe);
      }
      return true;
    } catch {
      permissionState = 'denied';
      return false;
    }
  }

  function trackRebase(scopeKey, outcome, requestReason, ttlSeconds, nowMs) {
    if (REBASE_HISTORY_SKIPS.has(outcome) || REBASE_HISTORY_SKIPS.has(requestReason)) return null;

    let prev = rebaseHistory.get(scopeKey);
    if (prev && ttlSeconds > 0 && nowMs - prev.at >= ttlSeconds * 1000) prev = null;

    if (outcome === 'auto_rebase' && requestReason !== 'implicit_ttl_expired') {
      setBounded(rebaseHistory, scopeKey, { gap: 0, at: nowMs }, MAX_SCOPES);
      if (!prev) return null;
      return prev.gap === 0 ? 'consecutive' : 'alternating';
    }

    // Only one successful, non-rebase turn can bridge two rebases.
    if (prev?.gap === 0 && ['fast_path', 'relocated', 'frozen_noise_ignored'].includes(outcome)) {
      setBounded(rebaseHistory, scopeKey, { gap: 1, at: nowMs }, MAX_SCOPES);
    } else {
      rebaseHistory.delete(scopeKey);
    }
    return null;
  }

  function sameAttemptSnap(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i].role !== b[i].role || a[i].fp !== b[i].fp || a[i].pin !== b[i].pin) return false;
    }
    return true;
  }

  function observeOutbound({
    scopeKey,
    charIdx,
    chatIdx,
    messages,
    outcome = 'unknown',
    requestReason = null,
    settings,
    prevScopeState = null,
    scopeStateUpdatedAt = null,
  }) {
    if (settings) configure(settings);
    if (isBadgeActive()) rememberScope(charIdx, chatIdx, scopeKey);
    const room = getRoomId(scopeKey);
    const uploadInfo = { outcome, requestReason, rebasePattern: null };
    if (!masterEnabled || disposed) {
      return { room, attempt: null, outbound: null, uploadInfo };
    }
    const nowMs = nowFn();
    uploadInfo.rebasePattern = trackRebase(
      scopeKey,
      outcome,
      requestReason,
      settings?.implicitTtlSeconds,
      nowMs
    );
    pruneAttempts(nowMs);
    const snap = teleSnapshotMessages(messages);
    const prev =
      previousOutbound.get(scopeKey) ??
      (prevScopeState?.frozenSentPrefix?.length ? assembleBaselineMessages(prevScopeState) : null);
    const outbound = compareOutboundPrefix(prev, snap);
    const isReentrantDivergent =
      outcome === 'reentrant_own_output_sealed' &&
      outbound?.prefixCharPct != null &&
      outbound.prefixCharPct < 50;
    if (outcome === 'recent_replay' || outcome === 'reentrant_own_output_sealed') {
      if (isTelemetryActive()) {
        const latestId = latestAttemptByScope.get(scopeKey);
        let reusablePending = null;
        if (isReentrantDivergent) {
          reusablePending =
            [...pendingAttempts.values()]
              .reverse()
              .find(
                (cand) =>
                  cand.reentrantDivergent === true &&
                  cand.scopeKey === scopeKey &&
                  cand.prevScopeAttempt === latestId &&
                  !cand.loggedUnavailable &&
                  !cand.chatId &&
                  sameAttemptSnap(cand.snap, snap)
              ) || null;
        } else {
          const latestPending = latestId != null ? pendingAttempts.get(latestId) : null;
          if (
            latestPending &&
            !latestPending.loggedUnavailable &&
            !latestPending.chatId &&
            sameAttemptSnap(latestPending.snap, snap)
          ) {
            reusablePending = latestPending;
          }
        }
        if (reusablePending) {
          reusablePending.startedAt = nowMs;
          return {
            room: reusablePending.room,
            attempt: reusablePending.attempt,
            outbound,
            uploadInfo,
          };
        }
      } else {
        const prevSnap = previousOutbound.get(scopeKey);
        const localOut = lastOutboundByScope.get(scopeKey);
        if (prevSnap && localOut && !localOut.keysBound && sameAttemptSnap(prevSnap, snap)) {
          const reusedAttempt = Number(localOut.badgeId.slice(localOut.badgeId.lastIndexOf(':') + 1));
          return {
            room,
            attempt: Number.isFinite(reusedAttempt) ? reusedAttempt : attemptSeq,
            outbound,
            uploadInfo,
          };
        }
      }
    }
    if (!isReentrantDivergent) {
      setBounded(previousOutbound, scopeKey, snap, MAX_SNAPSHOT_ROOMS);
    }

    attemptSeq += 1;
    const badgeId = `${sessionNonce}:${attemptSeq}`;
    if (!isReentrantDivergent) {
      setBounded(
        lastOutboundByScope,
        scopeKey,
        { badgeId, outbound, keysBound: false },
        MAX_SNAPSHOT_ROOMS
      );
    }

    if (isTelemetryActive()) {
      const mergedSnap = teleCollapseLeadSystemSnap(snap);
      const geminiForms = TELE_GEMINI_JOINERS.map((joiner) => teleCollapseRoles(mergedSnap, joiner));
      if (mergedSnap !== snap) {
        for (const joiner of TELE_GEMINI_JOINERS) {
          const form = teleCollapseRoles(snap, joiner);
          if (form.length < snap.length) geminiForms.push(form);
        }
      }
      const attempt = {
        attempt: attemptSeq,
        reentrantDivergent: isReentrantDivergent,
        prevScopeAttempt: latestAttemptByScope.get(scopeKey),
        prevScopeUpdatedAt:
          typeof prevScopeState?.updatedAt === 'string' ? prevScopeState.updatedAt : null,
        scopeStateUpdatedAt:
          typeof scopeStateUpdatedAt === 'string' ? scopeStateUpdatedAt : null,
        badgeId,
        room,
        scopeKey,
        startedAt: nowMs,
        uploadInfo,
        autoUploadLogs: settings?.autoUploadLogs === true && settings.debugLogging !== false,
        outbound,
        snap,
        seqHash: teleSeqHash(snap),
        mergedSeqHash: teleSeqHash(mergedSnap),
        geminiSeqHashes: new Set(geminiForms.map(teleSeqHash)),
        geminiAnchors: geminiForms.map(teleBuildAttemptAnchors),
        anchors: teleBuildAttemptAnchors(snap),
        openAIForms: new Map(),
        chatId: null,
        msgKey: null,
        loggedUnavailable: false,
      };
      for (const form of teleOpenAIForms(snap, mergedSnap)) {
        const hash = teleSeqHash(form);
        if (hash !== attempt.seqHash && !attempt.openAIForms.has(hash)) {
          attempt.openAIForms.set(hash, teleBuildAttemptAnchors(form));
        }
      }
      setBounded(pendingAttempts, attempt.attempt, attempt, MAX_PENDING_ATTEMPTS);
      if (!isReentrantDivergent) {
        latestAttemptByScope.set(scopeKey, attempt.attempt);
      }
    }
    return { room, attempt: attemptSeq, outbound, uploadInfo };
  }

  function notifyCacheUsage(att, entry) {
    if (!entry || !onCacheUsageLogged || !isTelemetryActive()) return;
    void Promise.resolve()
      .then(() =>
        onCacheUsageLogged({
          ...entry.details,
          ...att.uploadInfo,
          scopeKey: att.scopeKey,
          autoUploadLogs: att.autoUploadLogs,
          outboundPrefixCharPct: att.outbound?.prefixCharPct,
        })
      )
      .catch(() => {});
  }

  // Keep the first useful scan when a retry sees only previously rejected responses.
  function matchDiagRank(d) {
    if (d.timePass) return 4 + d.maxOverlap;
    if (d.wireShapes.length) return 3;
    if (d.unparsed.total || d.skippedPending) return 2;
    return d.total ? 1 : 0;
  }

  let inFlightFinalizers = null;

  function pickFallbackPendingAttempt() {
    let newest = null;
    for (const att of pendingAttempts.values()) {
      if (!att.loggedUnavailable) newest = att;
    }
    if (!newest) return [...pendingAttempts.values()].at(-1) || null;
    if (newest.reentrantDivergent && newest.prevScopeAttempt != null) {
      const parent = pendingAttempts.get(newest.prevScopeAttempt);
      if (
        parent &&
        !parent.loggedUnavailable &&
        !parent.reentrantDivergent &&
        parent.scopeKey === newest.scopeKey
      ) {
        return parent;
      }
    }
    return newest;
  }

  const isFetchBodyUnavailableDiag = (diag) =>
    Boolean(
      diag &&
        diag.parsedWire === 0 &&
        diag.unparsed?.empty > 0 &&
        diag.unparsed.empty === diag.unparsed.total
    );

  async function finalizeTargetUnavailable({
    targetAttemptId,
    preferredScopeKey,
    pendingMatchedAttempts,
    noMatchReason,
    sawAmbiguous,
    epoch,
  }) {
    if (pendingAttempts.size === 0) return;
    let target;
    if (targetAttemptId != null) {
      target = pendingAttempts.get(targetAttemptId);
      if (!target || target.loggedUnavailable) return;
    } else if (preferredScopeKey) {
      const targetId = latestAttemptByScope.get(preferredScopeKey);
      target = targetId ? pendingAttempts.get(targetId) : null;
      if (!target || target.loggedUnavailable) return;
    } else {
      target = pickFallbackPendingAttempt();
      if (!target || target.loggedUnavailable) return;
    }
    target.loggedUnavailable = true;
    const effectiveNoMatchReason =
      noMatchReason === 'fetch_body_unavailable' &&
      target.matchDiag &&
      !isFetchBodyUnavailableDiag(target.matchDiag)
        ? 'no_matching_fetch_log'
        : noMatchReason;
    const reason = pendingMatchedAttempts.has(target.attempt) ? 'stream_pending' : effectiveNoMatchReason;
    const matchDiagToLog =
      reason === 'stream_pending' && target.matchDiag?.pendingDiag
        ? (({ pendingDiag: _pd, ...rest }) => rest)(target.matchDiag)
        : target.matchDiag;
    if (isTelemetryActive() && epoch === configEpoch && storage) {
      const logged = await storage
        .appendLog('info', 'response.cache_usage', {
          v: VERSION,
          room: target.room,
          attempt: target.attempt,
          evidence: 'unavailable',
          matchDiag: matchDiagToLog,
          reason,
          hitPct: null,
          promptTokens: null,
          cachedTokens: null,
        })
        .catch(() => {});
      if (!sawAmbiguous && !target.reentrantDivergent && isTelemetryActive() && epoch === configEpoch) {
        await storage
          .updateStats((st) => {
            st.lastServerEvidence = 'unavailable';
            st.lastServerModel = null;
            st.lastServerHitPct = null;
            st.lastServerPromptTokens = null;
            st.lastServerCachedTokens = null;
            st.lastServerCostUsd = null;
          })
          .catch(() => {});
      }
      if (!target.reentrantDivergent && storage && typeof storage.deleteWireSnapshot === 'function') {
        await storage.deleteWireSnapshot(target.scopeKey).catch(() => {});
      }
      notifyCacheUsage(target, logged);
    }
  }

  async function runScan({
    preferredScopeKey = null,
    finalizeUnavailable = false,
    trigger = 'manual',
    targetAttemptId = null,
  } = {}) {
    if (!isTelemetryActive()) return { ok: false, reason: 'disabled', matched: 0 };
    if (permissionState !== 'granted') {
      return { ok: false, reason: permissionState, matched: 0 };
    }
    if (!api || typeof api.getFetchLogs !== 'function') {
      permissionState = 'unavailable';
      return { ok: false, reason: 'unavailable', matched: 0 };
    }
    const epoch = configEpoch;
    if (scanInFlight) {
      if (finalizeUnavailable && inFlightFinalizers) {
        inFlightFinalizers.push({ preferredScopeKey, targetAttemptId, epoch });
      }
      return scanInFlight;
    }

    inFlightFinalizers = finalizeUnavailable ? [{ preferredScopeKey, targetAttemptId, epoch }] : [];
    const finalizers = inFlightFinalizers;
    scanInFlight = (async () => {
      try {
        const rawLogs = await api.getFetchLogs();
        if (!isTelemetryActive() || epoch !== configEpoch) {
          return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: 0 };
        }
        if (rawLogs === null) {
          permissionState = 'denied';
          lastScanReason = 'denied';
          return { ok: false, reason: 'denied', matched: 0 };
        }

        const nowMs = nowFn();
        pruneAttempts(nowMs);

        const entries = Array.isArray(rawLogs) ? rawLogs : [];
        const scan = {
          total: entries.length,
          skippedOwn: 0,
          skippedHttp: 0,
          skippedSeen: 0,
          skippedPending: 0,
          parsedWire: 0,
          unparsed: { total: 0, input: 0, prompt_chat: 0, empty: 0, other: 0 },
          trigger,
        };
        let matchedCount = 0;
        let sawAmbiguous = false;

        // Collect all unseen completed wire candidates oldest-to-newest,
        // deduplicating identical response keys within this scan and reserving
        // attempts whose exact wire request is still streaming.
        const wireEntries = [];
        const pendingWireEntries = [];
        const scanKeys = new Set();
        const reservedPendingAttempts = new Set();
        for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
          const entry = entries[idx];
          if (!entry || typeof entry !== 'object') continue;
          if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) {
            scan.skippedOwn += 1;
            continue;
          }
          if (typeof entry.status === 'number' && entry.status >= 400) {
            scan.skippedHttp += 1;
            continue;
          }

          const obj = teleSafeJsonParse(entry.body);
          const wire = extractWireMessages(obj);
          if (!wire?.messages.length) {
            if (isOwnSystemOnePayload(obj)) {
              scan.skippedOwn += 1;
              scan.skippedOwnPayload = (scan.skippedOwnPayload || 0) + 1;
              continue;
            }
            const counts = scan.unparsed;
            counts.total += 1;
            if (obj && Object.hasOwn(obj, 'input')) {
              counts.input += 1;
              if (Array.isArray(obj.input) && obj.input.some((m) => typeof m?.role === 'string' && m.content != null))
                counts.input_msgs = (counts.input_msgs || 0) + 1;
            } else if (obj && Object.hasOwn(obj, 'prompt_chat')) counts.prompt_chat += 1;
            else if (entry.body == null || (typeof entry.body === 'string' && !entry.body.trim())) {
              counts.empty += 1;
              if (typeof entry.url === 'string' && entry.url.trim()) counts.emptyHasUrl = (counts.emptyHasUrl || 0) + 1;
              const hasResp =
                entry.response != null &&
                (typeof entry.response === 'object' || (typeof entry.response === 'string' && entry.response.trim().length > 0));
              if (hasResp) {
                counts.emptyWithResponse = (counts.emptyWithResponse || 0) + 1;
                const u = parseServerUsage(entry.response);
                if (u.evidence === 'reported') counts.emptyWithUsage = (counts.emptyWithUsage || 0) + 1;
                else if (u.pending) counts.emptyPending = (counts.emptyPending || 0) + 1;
              }
            } else counts.other += 1;
            continue;
          }
          scan.parsedWire += 1;

          const wireSnap = teleSnapshotMessages(wire.messages);
          const wireSeqHash = teleSeqHash(wireSnap);
          const wireMergedHash = teleSeqHash(teleCollapseLeadSystemSnap(wireSnap));
          const ts = Number.isFinite(entry?.timestamp) ? entry.timestamp : null;

          const usage = parseServerUsage(entry.response);
          if (usage.pending) {
            scan.skippedPending += 1;
            pendingWireEntries.push({
              wire, wireSnap, wireSeqHash, wireMergedHash, ts,
              wireAnchors: teleBuildAttemptAnchors(wireSnap),
            });
            for (const att of pendingAttempts.values()) {
              if (
                withinAttemptTime(att, ts) &&
                matchesExact(att, wire.format, wireSeqHash, wireMergedHash)
              ) {
                reservedPendingAttempts.add(att.attempt);
              }
            }
            continue;
          }

          const key = entryKey(entry, usage);
          if (seenResponses.has(key) || scanKeys.has(key)) {
            scan.skippedSeen += 1;
            continue;
          }
          scanKeys.add(key);

          wireEntries.push({
            entry,
            wire,
            usage,
            key,
            wireSnap,
            wireSeqHash,
            wireMergedHash,
            wireAnchors: teleBuildAttemptAnchors(wireSnap),
            ts,
          });
        }

        const pendingMatchedAttempts = new Set();
        let pendingResolution = null;
        if (pendingWireEntries.length) {
          pendingResolution = resolveCandidates(pendingWireEntries, preferredScopeKey, new Set());
          for (const att of pendingResolution.assigned.values()) pendingMatchedAttempts.add(att.attempt);
        }

        const resolution = resolveCandidates(wireEntries, preferredScopeKey, reservedPendingAttempts);
        if (resolution.scaleMismatchCount > 0) {
          scan.skippedScaleMismatch = (scan.skippedScaleMismatch || 0) + resolution.scaleMismatchCount;
        }
        if (resolution.sawAmbiguous) sawAmbiguous = true;

        const matchDiag = (att, { includePending = true } = {}) => {
          const diag = { ...scan, timePass: 0, attAnchors: att.anchors.size, maxOverlap: 0, wireShapes: [] };
          for (let i = wireEntries.length - 1; i >= 0; i -= 1) {
            const owner = resolution.assigned.get(i);
            if (owner && owner !== att) continue;
            const { wire, wireSnap, ts } = wireEntries[i];
            if (!owner && diag.wireShapes.length < 3) {
              diag.wireShapes.push([wire.format, wireSnap.length, teleLeadSystemCount(wireSnap)]);
            }
            if (!withinAttemptTime(att, ts)) continue;
            diag.timePass += 1;
            diag.maxOverlap = Math.max(diag.maxOverlap, teleAnchorOverlap(att, wireEntries[i]));
          }
          if (
            includePending &&
            pendingWireEntries.length > 0 &&
            pendingResolution &&
            !pendingMatchedAttempts.has(att.attempt)
          ) {
            let timePass = 0;
            let exact = 0;
            let maxOverlap = 0;
            let ambiguous = 0;
            let claimed = 0;
            const shapes = [];
            for (let i = pendingWireEntries.length - 1; i >= 0; i -= 1) {
              const cand = pendingWireEntries[i];
              const owner = pendingResolution.assigned.get(i);
              const fallbackBlocked =
                cand.wire.messages.length === 2 &&
                ['openai', 'gemini', 'anthropic'].includes(cand.wire.format);
              if (!owner && shapes.length < 3) {
                shapes.push([
                  cand.wire.format,
                  cand.wire.messages.length,
                  teleLeadSystemCount(cand.wire.messages),
                ]);
              }
              if (!withinAttemptTime(att, cand.ts)) continue;
              const isExact = matchesExact(att, cand.wire.format, cand.wireSeqHash, cand.wireMergedHash);
              const ov = teleAnchorOverlap(att, cand);
              if (owner && owner !== att) {
                if (isExact || (!fallbackBlocked && ov >= 2)) claimed += 1;
                continue;
              }
              timePass += 1;
              if (isExact) exact += 1;
              if (ov > maxOverlap) maxOverlap = ov;
              if (pendingResolution.ambiguousEntries.has(i) && (isExact || (!fallbackBlocked && ov >= 2))) {
                ambiguous += 1;
              }
            }
            diag.pendingDiag = {
              timePass,
              exact,
              maxOverlap,
              ...(ambiguous > 0 ? { ambiguous } : {}),
              ...(claimed > 0 ? { claimed } : {}),
              shapes,
            };
          }
          return diag;
        };
        const comparePendingDiag = (a, b) => {
          const ta = [
            a ? 1 : 0,
            a?.exact || 0,
            a?.ambiguous || 0,
            a?.claimed || 0,
            a?.maxOverlap || 0,
            a?.timePass || 0,
          ];
          const tb = [
            b ? 1 : 0,
            b?.exact || 0,
            b?.ambiguous || 0,
            b?.claimed || 0,
            b?.maxOverlap || 0,
            b?.timePass || 0,
          ];
          for (let i = 0; i < ta.length; i += 1) {
            if (ta[i] !== tb[i]) return ta[i] - tb[i];
          }
          return 0;
        };
        const assigned = new Set(resolution.assigned.values());
        for (const att of pendingAttempts.values()) {
          if (assigned.has(att) || att.loggedUnavailable) continue;
          const diag = matchDiag(att);
          const prevDiag = att.matchDiag;
          const rank = matchDiagRank(diag);
          const prevRank = prevDiag ? matchDiagRank(prevDiag) : -1;
          const emptyUsage = diag.unparsed?.emptyWithUsage || 0;
          const prevEmptyUsage = prevDiag?.unparsed?.emptyWithUsage || 0;
          const pendingCmp = comparePendingDiag(diag.pendingDiag, prevDiag?.pendingDiag);
          const scaleMismatch = diag.skippedScaleMismatch || 0;
          const prevScaleMismatch = prevDiag?.skippedScaleMismatch || 0;
          if (
            !prevDiag ||
            rank > prevRank ||
            (rank === prevRank &&
              (emptyUsage > prevEmptyUsage ||
                (emptyUsage === prevEmptyUsage &&
                  (pendingCmp > 0 ||
                    (pendingCmp === 0 && scaleMismatch > prevScaleMismatch)))))
          ) {
            att.matchDiag = diag;
          }
        }

        // Mark completed non-ambiguous unmatched entries as seen so auxiliary/stale logs
        // can never be stolen by a subsequent turn.
        for (let i = 0; i < wireEntries.length; i += 1) {
          if (!resolution.assigned.has(i) && !resolution.ambiguousEntries.has(i)) {
            setBounded(seenResponses, wireEntries[i].key, true, MAX_SEEN_RESPONSES);
          }
        }

        for (let i = 0; i < wireEntries.length; i += 1) {
          const att = resolution.assigned.get(i);
          if (!att) continue;
          if (!isTelemetryActive() || epoch !== configEpoch) {
            return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
          }

          const { wire, usage, key, wireSnap, ts } = wireEntries[i];
          const prev = previousWire.get(att.scopeKey);
          let prior = prev && prev.throughAttempt === att.prevScopeAttempt ? prev.snap : null;
          let priorEmittedDiffSeg =
            prev &&
            prev.throughAttempt === att.prevScopeAttempt &&
            Number.isInteger(prev.emittedDiffSeg) &&
            prev.emittedDiffSeg > 0
              ? prev.emittedDiffSeg
              : null;
          let priorBridgedZero = Boolean(
            prev && prev.throughAttempt === att.prevScopeAttempt && prev.bridgedZero
          );
          if (
            !prev &&
            att.prevScopeAttempt == null &&
            att.prevScopeUpdatedAt &&
            storage &&
            typeof storage.getWireSnapshot === 'function'
          ) {
            const persisted = await storage.getWireSnapshot(att.scopeKey).catch(() => null);
            if (!isTelemetryActive() || epoch !== configEpoch) {
              return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
            }
            if (
              persisted &&
              persisted.throughUpdatedAt === att.prevScopeUpdatedAt &&
              Array.isArray(persisted.snap)
            ) {
              prior = persisted.snap;
              priorEmittedDiffSeg =
                Number.isInteger(persisted.emittedDiffSeg) && persisted.emittedDiffSeg > 0
                  ? persisted.emittedDiffSeg
                  : null;
              priorBridgedZero = Boolean(persisted.bridgedZero);
            }
          }

          setBounded(seenResponses, key, true, MAX_SEEN_RESPONSES);
          pendingAttempts.delete(att.attempt);
          matchedCount += 1;

          const model = usage.model || wire.model || null;
          const wireAtMs = Number.isFinite(ts) ? ts : att.startedAt;
          const wireComp = compareOutboundPrefix(prior, wireSnap);
          const advances = !att.reentrantDivergent && (!prev || att.attempt > prev.throughAttempt);
          const nextWireSnap = usage.promptTokens === 0 ? prior : wireSnap;
          const prevMatched = Boolean(
            prev && prior && prev.throughAttempt === att.prevScopeAttempt && !att.reentrantDivergent
          );
          const prevModelSame =
            prevMatched && prev.model && model ? prev.model === model : null;
          const prevCacheRead =
            prevMatched && typeof prev.hitPct === 'number' ? prev.hitPct > 0 : null;
          const prevGapSec =
            prevMatched && Number.isFinite(prev.atMs) && Number.isFinite(wireAtMs)
              ? Math.max(0, Math.round((wireAtMs - prev.atMs) / 1000))
              : null;
          const emittedPrefixCharPct =
            wireComp.prefixCharPct != null &&
            att.outbound?.prefixCharPct != null &&
            att.outbound.prefixCharPct - wireComp.prefixCharPct >= 5
              ? att.outbound.prefixCharPct
              : null;
          const emittedToWireFirstDiff = computeEmittedToWireFirstDiff(att.snap, wireSnap, wire.format);
          const isZeroPrompt = usage.promptTokens === 0;
          const canBridge = isZeroPrompt && prevMatched;
          const nextEmittedDiffSeg = isZeroPrompt
            ? (prior ? priorEmittedDiffSeg : null)
            : (emittedToWireFirstDiff?.seg ?? null);
          const nextBridgedZero = isZeroPrompt ? Boolean(prior) : false;
          if (advances) {
            // A zero-token response bridges consecutive attempts, never a missing wire.
            setBounded(previousWire, att.scopeKey, {
              throughAttempt: att.attempt,
              snap: nextWireSnap,
              emittedDiffSeg: nextEmittedDiffSeg,
              bridgedZero: nextBridgedZero,
              model: isZeroPrompt ? (canBridge ? prev.model : null) : model,
              hitPct: isZeroPrompt
                ? (canBridge ? prev.hitPct : null)
                : usage.evidence === 'reported'
                  ? usage.hitPct
                  : null,
              atMs: isZeroPrompt ? (canBridge ? prev.atMs : null) : wireAtMs,
            }, MAX_SNAPSHOT_ROOMS);
          }

          const wireCompactLowerBound = Boolean(wireComp.firstDiff?.compact);
          const compactWireTrustedOut =
            wireCompactLowerBound &&
            !priorBridgedZero &&
            Number.isFinite(att.outbound?.prefixCharPct) &&
            (!emittedToWireFirstDiff || emittedToWireFirstDiff.seg > wireComp.firstDiff.seg) &&
            (!priorEmittedDiffSeg || priorEmittedDiffSeg > wireComp.firstDiff.seg) &&
            (wireComp.prefixCharPct == null || att.outbound.prefixCharPct > wireComp.prefixCharPct);
          const badgePrefixPct = compactWireTrustedOut
            ? att.outbound.prefixCharPct
            : (wireComp.prefixCharPct ?? att.outbound?.prefixCharPct ?? null);

          const hasBoundIdentity = isDomBadge(att);
          const completedBadge = {
            badgeId: att.badgeId,
            ...(att.chatId ? { chatId: att.chatId } : {}),
            ...(att.msgKey ? { msgKey: att.msgKey } : {}),
            ...(att.scopeKey ? { scopeHash: hashText(att.scopeKey) } : {}),
            evidence: usage.evidence,
            permission: permissionState,
            hitPct: usage.hitPct ?? null,
            prefixPct: badgePrefixPct,
            cachedTokens: usage.cachedTokens ?? null,
            promptTokens: usage.promptTokens ?? null,
            estTokens: att.outbound?.estTokens ?? null,
            keysBound: hasBoundIdentity,
          };
          // Publish completed badge synchronously right alongside pendingAttempts.delete()
          // so a scoped chat output listener firing during async storage writes never misses it.
          if (advances) setBounded(lastCompletedByScope, att.scopeKey, completedBadge, MAX_SNAPSHOT_ROOMS);
          if (hasBoundIdentity && isBadgeActive() && epoch === configEpoch) {
            // Refresh an active preview without reopening a pill closed by a tap or timeout.
            const state = domBadgeState.get(getBadgeIdentity(completedBadge));
            upsertBadge(completedBadge, { peekMobile: state?.expanded !== false });
          }

          const payload = {
            v: VERSION,
            room: att.room,
            attempt: att.attempt,
            format: usage.format || wire.format,
            model,
            evidence: usage.evidence,
            ...(usage.reason ? { reason: usage.reason } : {}),
            ...(usage.evidence === 'unavailable' ? { matchDiag: matchDiag(att, { includePending: false }) } : {}),
            promptTokens: usage.promptTokens ?? null,
            cachedTokens: usage.cachedTokens ?? null,
            cacheWriteTokens: usage.cacheWriteTokens ?? null,
            completionTokens: usage.completionTokens ?? null,
            reasoningTokens: usage.reasoningTokens ?? null,
            hitPct: usage.hitPct ?? null,
            costUsd: usage.costUsd ?? null,
            wireSegs: wireComp.segCount,
            wirePinCount: wireComp.pinCount,
            ...(wireComp.pinSegs ? { wirePinSegs: wireComp.pinSegs } : {}),
            wirePrefixCharPct: wireComp.prefixCharPct,
            ...(emittedPrefixCharPct !== null ? { emittedPrefixCharPct } : {}),
            ...(prevModelSame !== null ? { prevModelSame } : {}),
            ...(prevCacheRead !== null ? { prevCacheRead } : {}),
            ...(prevGapSec !== null ? { prevGapSec } : {}),
            wireFirstDiff: wireComp.firstDiff,
            emittedToWireFirstDiff,
          };

          if (isTelemetryActive() && epoch === configEpoch && storage) {
            const logged = await storage.appendLog('info', 'response.cache_usage', payload).catch(() => {});
            if (!isTelemetryActive() || epoch !== configEpoch) {
              return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
            }
            if (!att.reentrantDivergent) {
              await storage
                .updateStats((st) => {
                  st.lastServerEvidence = usage.evidence;
                  st.lastServerModel = model;
                  if (usage.evidence === 'reported') {
                    st.serverUsageCount = (st.serverUsageCount || 0) + 1;
                    st.serverPromptTokens = (st.serverPromptTokens || 0) + usage.promptTokens;
                    st.serverCachedTokens = (st.serverCachedTokens || 0) + usage.cachedTokens;
                    if (Number.isSafeInteger(usage.cacheWriteTokens)) {
                      st.serverCacheWriteTokens =
                        (st.serverCacheWriteTokens || 0) + usage.cacheWriteTokens;
                    }
                    st.lastServerHitPct = usage.hitPct;
                    st.lastServerPromptTokens = usage.promptTokens;
                    st.lastServerCachedTokens = usage.cachedTokens;
                    st.lastServerCostUsd = usage.costUsd ?? null;
                  } else {
                    st.lastServerHitPct = null;
                    st.lastServerPromptTokens = usage.promptTokens ?? null;
                    st.lastServerCachedTokens = null;
                    st.lastServerCostUsd = null;
                  }
                })
                .catch(() => {});
            }
            if (advances) {
              if (nextWireSnap && att.scopeStateUpdatedAt && typeof storage.saveWireSnapshot === 'function') {
                await storage
                  .saveWireSnapshot(att.scopeKey, {
                    throughUpdatedAt: att.scopeStateUpdatedAt,
                    savedAt: nowMs,
                    snap: nextWireSnap,
                    ...(nextEmittedDiffSeg != null ? { emittedDiffSeg: nextEmittedDiffSeg } : {}),
                    ...(nextBridgedZero ? { bridgedZero: true } : {}),
                  })
                  .catch(() => {});
              } else if (typeof storage.deleteWireSnapshot === 'function') {
                await storage.deleteWireSnapshot(att.scopeKey).catch(() => {});
              }
            }
            notifyCacheUsage(att, logged);
          }
        }

        const pending = pendingMatchedAttempts.size > 0;
        const fetchBodyUnavailable = isFetchBodyUnavailableDiag(scan);
        const noMatchReason = sawAmbiguous
          ? 'ambiguous'
          : entries.length === 0
            ? 'empty_logs'
            : fetchBodyUnavailable
              ? 'fetch_body_unavailable'
              : 'no_matching_fetch_log';
        lastScanReason = matchedCount > 0 ? 'ok' : pending ? 'stream_pending' : noMatchReason;

        while (finalizers.length > 0) {
          const req = finalizers.shift();
          if (!isTelemetryActive() || req.epoch !== configEpoch) continue;
          if (req.targetAttemptId == null && matchedCount > 0) continue;
          await finalizeTargetUnavailable({
            targetAttemptId: req.targetAttemptId,
            preferredScopeKey: req.preferredScopeKey,
            pendingMatchedAttempts,
            noMatchReason,
            sawAmbiguous,
            epoch: req.epoch,
          });
        }

        return { ok: true, reason: lastScanReason, matched: matchedCount, pending };
      } catch {
        lastScanReason = 'scan_error';
        return { ok: false, reason: 'scan_error', matched: 0 };
      } finally {
        scanInFlight = null;
        inFlightFinalizers = null;
      }
    })();

    return scanInFlight;
  }

  function extractScopeFromOutputEvent(event) {
    if (!event || typeof event !== 'object') return null;
    const charIdx = Number.isInteger(event.characterIndex) ? event.characterIndex : -1;
    const chatIdx = Number.isInteger(event.chatIndex) ? event.chatIndex : -1;
    const charId = event.char?.chaId
      ? String(event.char.chaId)
      : charIdx >= 0
        ? `idx_${charIdx}`
        : null;
    const chatId = event.chat?.id
      ? String(event.chat.id)
      : chatIdx >= 0
        ? `chat_${chatIdx}`
        : null;
    if (charId && chatId) return `char:${charId}:chat:${chatId}`;
    return null;
  }

  function extractOutputChatId(event) {
    const msgs = event?.chat?.message;
    const idx = event?.messageIndex;
    if (!Array.isArray(msgs) || !Number.isInteger(idx)) return null;
    const m = msgs[idx];
    if (!m || m.role === 'user' || typeof m.chatId !== 'string') return null;
    const id = m.chatId.trim();
    return SAFE_CHAT_ID_RE.test(id) ? id : null;
  }

  function signalOutput(event = null, initialDelayMs = 0, opts = null) {
    if (disposed || !masterEnabled) return;
    const preferredScopeKey = extractScopeFromOutputEvent(event);
    if (isBadgeActive()) rememberScope(event?.characterIndex, event?.chatIndex, preferredScopeKey);

    const targetId = preferredScopeKey
      ? latestAttemptByScope.get(preferredScopeKey)
      : pendingAttempts.size === 1
        ? pendingAttempts.keys().next().value
        : null;
    const target = targetId ? pendingAttempts.get(targetId) : null;
    const chatId = extractOutputChatId(event);
    if (preferredScopeKey && chatId && isBadgeActive()) {
      const msgKey = `m:${hashText(`${preferredScopeKey}:${chatId}`)}`;
      const identity = { chatId, msgKey, scopeHash: hashText(preferredScopeKey) };
      const completed = lastCompletedByScope.get(preferredScopeKey);
      const localOut = lastOutboundByScope.get(preferredScopeKey);
      if (!target && completed && !completed.keysBound) {
        completed.keysBound = true;
        upsertBadge({ ...completed, ...identity }, { peekMobile: true });
      } else if (target || (localOut && !localOut.keysBound && localOut.badgeId !== completed?.badgeId)) {
        const source = target || localOut;
        if (target) {
          target.chatId = chatId;
          target.msgKey = msgKey;
        } else {
          localOut.keysBound = true;
        }
        upsertBadge(
          {
            badgeId: source.badgeId,
            ...identity,
            evidence: 'unavailable',
            permission: permissionState,
            hitPct: null,
            prefixPct: source.outbound?.prefixCharPct ?? null,
            cachedTokens: null,
            promptTokens: null,
            estTokens: source.outbound?.estTokens ?? null,
          },
          { peekMobile: true }
        );
      }
    }

    // Unscoped afterRequest and script output still drive usage scans.
    if (
      !isTelemetryActive() ||
      permissionState !== 'granted' ||
      pendingAttempts.size === 0 ||
      (preferredScopeKey && !target)
    ) {
      return;
    }

    const timerKey = preferredScopeKey || (target ? target.scopeKey : 'global');
    clearTimerForKey(timerKey);
    const delays =
      initialDelayMs > 0
        ? [initialDelayMs, initialDelayMs + 900, initialDelayMs + 2400]
        : DEFERRED_SCAN_DELAYS_MS;

    const epoch = configEpoch;
    const watchedAttemptId =
      target?.attempt ??
      (!preferredScopeKey && pendingAttempts.size > 0
        ? pickFallbackPendingAttempt()?.attempt ?? null
        : null);
    const runStep = async (stepIdx) => {
      if (!isTelemetryActive() || epoch !== configEpoch) return;
      const isLast = stepIdx >= delays.length - 1;
      const res = await runScan({
        preferredScopeKey,
        finalizeUnavailable: isLast,
        targetAttemptId: watchedAttemptId,
        trigger: ['chat_output', 'after_request', 'script_output'].includes(opts?.trigger)
          ? opts.trigger
          : event
            ? 'chat_output'
            : initialDelayMs > 0
              ? 'script_output'
              : 'after_request',
      });
      const targetResolved =
        watchedAttemptId != null
          ? !pendingAttempts.has(watchedAttemptId)
          : res.matched > 0 || pendingAttempts.size === 0;
      if (
        !isTelemetryActive() ||
        epoch !== configEpoch ||
        targetResolved ||
        isLast ||
        permissionState !== 'granted'
      ) {
        return;
      }
      const nextDelay = Math.max(50, delays[stepIdx + 1] - delays[stepIdx]);
      schedule(() => runStep(stepIdx + 1), nextDelay, timerKey);
    };

    if (delays[0] === 0) {
      void runStep(0);
      return;
    }
    schedule(() => runStep(0), delays[0], timerKey);
  }

  function configure(settings) {
    if (!settings || typeof settings !== 'object') return;
    const prevActive = isTelemetryActive();
    const prevBadgeActive = isBadgeActive();
    masterEnabled = settings.enabled !== false;
    telemetryEnabled = settings.serverCacheTelemetry !== false;
    showBadge = settings.showResponseBadge !== false;
    customEndpoint = settings.apiProvider === 'custom' ? resolveApiEndpoint(settings) : '';
    const nextActive = isTelemetryActive();
    const nextBadgeActive = isBadgeActive();
    if (prevActive && !nextActive) {
      configEpoch += 1;
      if (!masterEnabled) clearAllTimers();
      else clearScanTimers();
      pendingAttempts.clear();
      latestAttemptByScope.clear();
      previousWire.clear();
      lastCompletedByScope.clear();
      void storage?.clearWireSnapshots?.().catch(() => {});
    } else if (!prevActive && nextActive && permissionState === 'granted' && pendingAttempts.size === 0) {
      void snapshotWatermark();
    }
    if (prevBadgeActive !== nextBadgeActive && domPermissionState === 'granted' && rootDoc) {
      if (!nextBadgeActive) {
        configEpoch += 1;
        for (const key of [...timerByKey.keys()]) {
          if (key.startsWith('peek:') || key === 'dom:reconcile') clearTimerForKey(key);
        }
        domBadgeState.clear();
        void stopDomObserver();
        void clearDomBadges();
      } else {
        scheduleDomReconcile(0);
      }
    }
  }

  function resetScope(scopeKey = null) {
    activeScope = null;
    if (scopeKey) {
      clearTimerForKey(scopeKey);
      previousOutbound.delete(scopeKey);
      previousWire.delete(scopeKey);
      rebaseHistory.delete(scopeKey);
      latestAttemptByScope.delete(scopeKey);
      lastOutboundByScope.delete(scopeKey);
      lastCompletedByScope.delete(scopeKey);
      for (const [id, att] of pendingAttempts.entries()) {
        if (att.scopeKey === scopeKey) pendingAttempts.delete(id);
      }
      void storage?.deleteWireSnapshot?.(scopeKey).catch(() => {});
    } else {
      previousOutbound.clear();
      previousWire.clear();
      rebaseHistory.clear();
      pendingAttempts.clear();
      latestAttemptByScope.clear();
      lastOutboundByScope.clear();
      lastCompletedByScope.clear();
      void storage?.clearWireSnapshots?.().catch(() => {});
    }
  }

  function getStatus() {
    return {
      enabled: isTelemetryActive(),
      showBadge: isBadgeActive(),
      permissionState,
      domPermissionState,
      lastScanReason,
      pendingAttempts: pendingAttempts.size,
      trackedRooms: previousOutbound.size,
      badgeCount: badges.length,
    };
  }

  async function waitForIdle() {
    if (scanInFlight) {
      await scanInFlight.catch(() => {});
    }
  }

  function dispose() {
    disposed = true;
    activeScope = null;
    configEpoch += 1;
    clearAllTimers();
    const docToClear = rootDoc;
    rootDoc = null;
    domBadgeState.clear();
    pendingAttempts.clear();
    previousOutbound.clear();
    previousWire.clear();
    rebaseHistory.clear();
    latestAttemptByScope.clear();
    lastOutboundByScope.clear();
    lastCompletedByScope.clear();
    return Promise.allSettled([stopDomObserver(), clearDomBadges(docToClear)]);
  }

  return {
    getRoomId,
    observeOutbound,
    signalOutput,
    requestPermission,
    requestDomPermission,
    reconcileDomBadges,
    scanNow: () => runScan({ finalizeUnavailable: false }),
    waitForIdle,
    getStatus,
    configure,
    resetScope,
    dispose,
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
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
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
.jc-modal-backdrop { position: fixed; inset: 0; background: rgba(7, 10, 16, 0.72); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 9999; }
.jc-modal { background: var(--jc-surface); border: 1px solid var(--jc-border); border-radius: 12px; max-width: 400px; width: 100%; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55); }
.jc-modal-title { margin: 0; font-size: 15px; font-weight: 700; color: var(--jc-text); }
.jc-modal-body { margin: 0; font-size: 13px; color: var(--jc-muted); line-height: 1.55; }
.jc-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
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

function mountBody(node) {
  if (typeof document.body.replaceChildren === 'function') {
    document.body.replaceChildren(node);
  } else {
    document.body.textContent = '';
    document.body.appendChild(node);
  }
}
function createSettingsUI(controller, { uiLoadTimeoutMs = 8000 } = {}) {
  let isOpen = false;
  let renderSeq = 0;
  let cancelLoad;
  let resetting = false;
  let resetButton;
  let activeModal = null;
  let confirming = false;
  let activeTab = 'settings';
  let statusBanner = null; // { tone: 'ok'|'err'|'warn'|'', text: string }
  let statusNode;
  let uploadingLogs = false;
  const uploadButtons = [];
  let testingConnection = false;
  let saveMutationEpoch = 0;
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
    if (statusNode) {
      statusNode.className = text ? `jc-status ${tone || ''}` : 'jc-hidden';
      statusNode.textContent = text || '';
    }
  }

  async function sendLogs() {
    const res = await controller.uploadLogs({ trigger: 'manual' });
    if (res.ok) setStatus('ok', `진단 로그 ${res.count}건을 송신했습니다.`);
    else setStatus('err', res.error);
  }

  function buildUploadButton(logs) {
    const button = el('button', { className: 'jc-btn', type: 'button', onClick: sendLogs });
    uploadButtons.push({ button, empty: logs.length === 0 });
    return button;
  }

  function setUploadingLogs(busy) {
    uploadingLogs = busy;
    for (const { button, empty } of uploadButtons) {
      button.disabled = busy || empty;
      button.textContent = busy ? '송신 중…' : '로그 송신';
    }
  }

  const isCurrent = (seq) => isOpen && seq === renderSeq;

  function nextRender() {
    cancelLoad?.();
    cancelLoad = null;
    return ++renderSeq;
  }

  function closeConfirmModal() {
    if (!activeModal) return;
    const { backdrop, onKeyDown } = activeModal;
    activeModal = null;
    if (
      onKeyDown &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('keydown', onKeyDown);
    }
    if (typeof backdrop.remove === 'function') {
      backdrop.remove();
    } else if (
      typeof document !== 'undefined' &&
      document.body &&
      Array.isArray(document.body.children)
    ) {
      const idx = document.body.children.indexOf(backdrop);
      if (idx >= 0) document.body.children.splice(idx, 1);
    }
  }

  function openConfirmModal({ title, message, confirmText, onConfirm }) {
    if (!isOpen || resetting || activeModal || confirming) return;
    if (typeof document === 'undefined' || !document.body) return;

    const cancelBtn = el('button', {
      className: 'jc-btn',
      type: 'button',
      text: '취소',
      onClick: () => closeConfirmModal(),
    });
    const confirmBtn = el('button', {
      className: 'jc-btn danger',
      type: 'button',
      text: confirmText,
      onClick: async () => {
        if (confirming) return;
        confirming = true;
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        closeConfirmModal();
        try {
          await onConfirm();
        } finally {
          confirming = false;
        }
      },
    });
    const backdrop = el(
      'div',
      {
        className: 'jc-modal-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (e) => {
          if (e && e.target === backdrop) closeConfirmModal();
        },
      },
      [
        el('div', { className: 'jc-modal' }, [
          el('h2', { className: 'jc-modal-title', text: title }),
          el('p', { className: 'jc-modal-body', text: message }),
          el('div', { className: 'jc-modal-actions' }, [cancelBtn, confirmBtn]),
        ]),
      ]
    );
    const onKeyDown = (e) => {
      if (e && e.key === 'Escape') closeConfirmModal();
    };
    activeModal = { backdrop, onKeyDown };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown);
    }
    document.body.appendChild(backdrop);
  }

  function cancelPending() {
    isOpen = false;
    closeConfirmModal();
    nextRender();
  }

  function closeButton() {
    return el('button', {
      className: 'jc-btn',
      type: 'button',
      text: '닫기',
      onClick: controller.closePanel,
    });
  }

  function mountNotice(message, retry) {
    statusNode = null;
    uploadButtons.length = 0;
    closeConfirmModal();
    mountBody(
      el('div', { className: 'jc-shell' }, [
        el('header', { className: 'jc-header' }, [
          el('h1', { className: 'jc-title', text: DISPLAY_NAME }),
          closeButton(),
        ]),
        el('main', { className: 'jc-body' }, [
          el('div', { className: 'jc-status', role: 'status', text: message }),
          retry
            ? el('button', {
                className: 'jc-btn',
                type: 'button',
                text: '다시 시도',
                onClick: () => render(),
              })
            : null,
        ]),
      ])
    );
  }

  function renderLoading() {
    mountNotice('불러오는 중…', false);
  }

  function renderError(message) {
    mountNotice(message, true);
  }

  function open() {
    if (typeof document === 'undefined' || !document.body) return null;
    const seq = nextRender();
    isOpen = true;
    ensureStyles();
    renderLoading();
    return seq;
  }

  async function render() {
    if (!isOpen) return;
    const seq = nextRender();
    const timeout = new Error('불러오기 시간이 초과되었습니다.');
    let timer;
    try {
      const deadline = new Promise((resolve, reject) => {
        cancelLoad = resolve;
        timer = setTimeout(() => reject(timeout), uiLoadTimeoutMs);
      });
      const data = await Promise.race([loadData(), deadline]);
      if (isCurrent(seq)) {
        closeConfirmModal();
        mountBody(buildShell(data));
      }
    } catch (err) {
      if (!isCurrent(seq)) return;
      try {
        renderError(err === timeout ? timeout.message : '패널을 불러오지 못했습니다.');
      } catch {
        await controller.closePanel();
      }
    } finally {
      clearTimeout(timer);
      if (isCurrent(seq)) cancelLoad = null;
    }
  }

  function loadData() {
    return Promise.all([
      controller.getSettings(),
      controller.getApiKey('openrouter'),
      controller.getApiKey('typesafe'),
      controller.getApiKey('custom'),
      controller.getLocalStorageKind(),
      controller.getStats(),
      controller.getLogs(),
      controller.getCurrentScopeSummary(),
    ]);
  }

  async function resetCurrent() {
    if (!isOpen || resetting) return;
    const seq = renderSeq;
    resetting = true;
    if (resetButton) resetButton.disabled = true;
    try {
      const res = await controller.manualResetCurrentScope();
      if (!isCurrent(seq)) return;
      setStatus('ok', `현재 채팅(${res.scopeKey})의 캐시 기준점을 초기화했습니다.`);
      await render();
    } catch {
      if (isCurrent(seq)) setStatus('err', '기준점을 초기화하지 못했습니다.');
    } finally {
      resetting = false;
      if (resetButton) resetButton.disabled = false;
    }
  }

  async function resetAllScopes() {
    if (!isOpen || resetting) return;
    const seq = renderSeq;
    resetting = true;
    if (resetButton) resetButton.disabled = true;
    try {
      await controller.clearAllScopes();
      if (!isCurrent(seq)) return;
      setStatus('warn', '저장된 모든 채팅의 캐시 기준점을 초기화했습니다.');
      await render();
    } catch {
      if (isCurrent(seq)) setStatus('err', '전체 기준점을 초기화하지 못했습니다.');
    } finally {
      resetting = false;
      if (resetButton) resetButton.disabled = false;
    }
  }

  function buildShell(data) {
    const [
      settings,
      openrouterApiKey,
      typesafeApiKey,
      customApiKey,
      storageKind,
      stats,
      logs,
      currentScopeInfo,
    ] = data;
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

    const shell = el('div', { className: 'jc-shell' });

    // Header
    uploadButtons.length = 0;
    resetButton = el('button', {
      className: 'jc-btn',
      type: 'button',
      text: '기준점 초기화',
      disabled: resetting,
      onClick: () =>
        openConfirmModal({
          title: '기준점 초기화 확인',
          message:
            '현재 채팅의 캐시 기준점을 초기화할까요? 다음 전송부터 새 기준점이 생성되며 기존 프리픽스 캐시가 초기화됩니다.',
          confirmText: '초기화 실행',
          onConfirm: resetCurrent,
        }),
    });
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
        resetButton,
        buildUploadButton(logs),
        closeButton(),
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

    statusNode = el('div', { role: 'status' });
    setStatus(statusBanner?.tone, statusBanner?.text);
    body.appendChild(statusNode);

    const diagStatus = controller.getDiagnosticStatus?.();
    const hookStatus = controller.getHookStatus?.();
    if (
      diagStatus?.pluginWriteFailureCount ||
      diagStatus?.scopeSkipped ||
      (hookStatus && !['registered', 'direct'].includes(hookStatus.registrationState))
    ) {
      body.appendChild(
        el('div', {
          className: 'jc-status warn',
          text: [
            diagStatus?.pluginWriteFailureCount ? '플러그인 저장 실패' : null,
            diagStatus?.scopeSkipped
              ? [
                  'write_false_mem_fallback',
                  'write_unverified_mem_fallback',
                  'oversized_mem_fallback',
                ].includes(diagStatus.lastSkippedSaveOutcome ?? diagStatus.lastScopeSaveOutcome)
                ? '캐시 저장 제한(임시 유지)'
                : '캐시 용량 초과'
              : null,
            hookStatus?.registrationState,
            hookStatus?.hookOrder,
          ]
            .filter(Boolean)
            .join(' · '),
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

    setUploadingLogs(uploadingLogs);
    shell.appendChild(body);
    return shell;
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
    const parseOptNum = (v, scale = 1) => (String(v ?? '').trim() === '' ? undefined : Number(v) / scale);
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
          if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
            setStatus('err', 'API 키는 저장했으나 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
          } else {
            uiCustomUrlDraft = null;
            uiCustomModelDraft = null;
            saveMutationEpoch += 1;
            setStatus(
              'ok',
              `커스텀 API(${draft.customModel.trim()} · ${normalizeCustomApiUrl(draft.customApiUrl)}) 설정을 저장했습니다.${keyInput.value.trim() ? ' (API 키 포함)' : ' (무인증 모드)'}`
            );
          }
        } else {
          let settingsFailed = false;
          if (targetProvider !== resolveApiProvider(settings)) {
            await controller.saveSettings({ ...settings, apiProvider: targetProvider });
            settingsFailed = Boolean(controller.getDiagnosticStatus?.().lastSettingsWriteFailed);
          }
          if (settingsFailed) {
            setStatus('err', 'API 키는 저장했으나 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
          } else {
            saveMutationEpoch += 1;
            setStatus(
              'ok',
              keyInput.value.trim()
                ? `${meta.label} 키를 기기 로컬 저장소에 저장했습니다.`
                : `저장된 ${meta.label} 키를 삭제했습니다.`
            );
          }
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

    const apiCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '1. API 공급자 · 키 & 판단 모델' }),
      keyHelp,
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
              const enteredKey = keyInput.value.trim();
              const testedCustomUrl = String(draft.customApiUrl || '').trim();
              const testedCustomModel = String(draft.customModel || '').trim();
              const startSaveEpoch = saveMutationEpoch;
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
                    ? enteredKey
                    : enteredKey || apiKeys?.[targetProvider] || '';
                const res = await controller.testConnection(keyToTest, {
                  apiProvider: targetProvider,
                  pinnedModel: draft.pinnedModel,
                  customApiUrl: draft.customApiUrl,
                  customModel: draft.customModel,
                });
                if (res.ok) {
                  const [latestSettings, latestSavedKeyRaw] = await Promise.all([
                    controller.getSettings(),
                    controller.getApiKey(targetProvider),
                  ]);
                  const latestSavedProvider = resolveApiProvider(latestSettings);
                  const latestSavedKey = String(latestSavedKeyRaw || '').trim();
                  const isProviderUnsaved = targetProvider !== latestSavedProvider;
                  const usedSavedKeyFallback =
                    targetProvider !== 'custom' &&
                    enteredKey === '' &&
                    latestSavedKey !== '' &&
                    keyToTest === latestSavedKey;
                  const isKeyUnsaved =
                    targetProvider === 'custom'
                      ? enteredKey !== latestSavedKey
                      : enteredKey !== '' && enteredKey !== latestSavedKey;
                  const isCustomUnsaved =
                    targetProvider === 'custom' &&
                    (testedCustomUrl !== String(latestSettings.customApiUrl || '').trim() ||
                      testedCustomModel !== String(latestSettings.customModel || '').trim());
                  const hasUnsavedConfig = isProviderUnsaved || isKeyUnsaved || isCustomUnsaved;
                  if (saveMutationEpoch !== startSaveEpoch && hasUnsavedConfig) {
                    return;
                  }
                  const saveReminder = !hasUnsavedConfig
                    ? ''
                    : usedSavedKeyFallback && isProviderUnsaved && !isKeyUnsaved
                      ? ` · 저장된 키로 연결되었으나 공급자 선택은 아직 저장되지 않았습니다 — 아래 '설정 저장' 버튼을 눌러 적용하세요 (빈 입력창에서 '${meta.saveButtonText}'을 누르면 저장된 키가 삭제됩니다).`
                      : ` · 아직 저장되지 않았습니다 — '${meta.saveButtonText}' 버튼을 눌러야 실제 요청에 적용됩니다.`;
                  const costOrTok =
                    targetProvider === 'custom' && !(res.usage?.costUsd > 0)
                      ? `입력 ${res.usage?.inputTokens || 0} tok`
                      : `비용: ${formatUsd(res.usage?.costUsd)}`;
                  setStatus(
                    'ok',
                    `${meta.label} 연결 성공 · 모델: ${res.resolvedModel} · 지연: ${res.latencyMs}ms · ${costOrTok}${saveReminder}`
                  );
                } else if (saveMutationEpoch === startSaveEpoch) {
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
    const historyMinKeepInput = el('input', {
      className: 'jc-input',
      type: 'number',
      min: HISTORY_CUTOFF_MIN_KEEP_MIN,
      max: HISTORY_CUTOFF_MIN_KEEP_MAX,
      step: 1,
      value: draft.historyCutoffMinKeepMessages,
      disabled: draft.historyCutoffEnabled === false,
      onInput: (e) => {
        draft.historyCutoffMinKeepMessages = parseOptNum(e.target.value);
      },
    });
    const historyCheck = el('input', {
      type: 'checkbox',
      checked: draft.historyCutoffEnabled !== false,
      onChange: (e) => {
        draft.historyCutoffEnabled = e.target.checked;
        historyMinKeepInput.disabled = !e.target.checked;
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
    const telemetryCheck = el('input', {
      type: 'checkbox',
      checked: draft.serverCacheTelemetry !== false,
      onChange: (e) => {
        draft.serverCacheTelemetry = e.target.checked;
      },
    });
    const autoUploadCheck = el('input', {
      type: 'checkbox',
      checked: draft.autoUploadLogs === true,
      onChange: (e) => {
        draft.autoUploadLogs = e.target.checked;
      },
    });
    const badgeCheck = el('input', {
      type: 'checkbox',
      checked: draft.showResponseBadge !== false,
      onChange: (e) => {
        draft.showResponseBadge = e.target.checked;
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
        historyCheck,
        '컨텍스트 한도에 가까워지면 최근 대화 약 20%부터 다시 누적 (저장된 대화는 유지)',
      ]),
      el('div', { className: 'jc-field', style: 'margin-left: 24px;' }, [
        el('label', {
          text: `대화 정리 후 최소 유지 과거 메시지 수 (${HISTORY_CUTOFF_MIN_KEEP_MIN}~${HISTORY_CUTOFF_MIN_KEEP_MAX} · 기본 ${HISTORY_CUTOFF_MIN_KEEP_MESSAGES} ≈ 4턴)`,
        }),
        historyMinKeepInput,
        el('p', {
          className: 'jc-help',
          text: '대화 정리(컷오프) 후 최소한 이 개수만큼 최근 과거 메시지를 남깁니다(기본 8 = 유저·어시스턴트 약 4턴, 챕터형 프리셋은 절반 적용). 변경 사항은 기존 캐시를 보호하기 위해 이미 고정된 기준점은 유지한 채 다음 새 정리·롤오버부터 적용되며, 기본값(8)에서는 짧은 3회 연속 슬라이딩 창 최적화 시 최소 4개가 유지될 수 있습니다.',
        }),
      ]),
      el('label', { className: 'jc-check' }, [
        blueprintCheck,
        '3턴 변동 청사진 학습·재사용 (확정된 상습 변동 슬롯은 Jev 호출 0회)',
      ]),
      el('label', { className: 'jc-check' }, [loreHintCheck, '활성 로어북 이름 힌트 수집 (출처 라벨 정확도 향상)']),
      el('label', { className: 'jc-check' }, [
        dynamicLorebookCheck,
        '동적 로어북 3-Tier 격리 (현재 턴에 활성화된 항목만 후미 적용 · Jev 호출 0회)',
      ]),
      el('label', { className: 'jc-check' }, [
        lorebookPoolCheck,
        '반복 대형 동적 로어북 콘텐츠 풀 승격 (2회 이상 발동 시 캐시 풀에 동결 · 참조 태그 재사용)',
      ]),
      el('label', { className: 'jc-check' }, [
        telemetryCheck,
        'LLM 응답 실측 캐시율 자동 기록 (fetchLogs 권한으로 캐시토큰·총토큰·비용 기록)',
      ]),
      el('label', { className: 'jc-check' }, [
        autoUploadCheck,
        '저캐싱 자동 로그 송신 (프리픽스 < 80% 또는 서버 캐싱 < 60% 시 자동 송신)',
      ]),
      el('p', {
        className: 'jc-help',
        text: '기본값은 꺼짐입니다. 진단 로그 기록 중 프리픽스 일치율이 80% 미만이거나 첫 턴 이후 서버 캐시 적중률이 60% 미만일 때만 마스킹된 진단 로그를 송신합니다. 대화 원문과 API 키는 보내지 않으며, 채팅은 송신을 기다리지 않습니다.',
      }),
      el('label', { className: 'jc-check' }, [
        badgeCheck,
        '응답 좌측 하단에 [JC] 캐싱율 알림 박스 표시 (PC 한 줄 · 모바일 5초 자동표시 후 [JC] 터치 토글 · 대화 원문 미변경)',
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
        ? `동적 로어북 풀 활성: ${currentScopeInfo.lorebookPoolEntries}개 항목 · 약 ${(currentScopeInfo.lorebookPoolTokens || 0).toLocaleString()} 토큰 동결 중`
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
              draft.maxChangeRatio = parseOptNum(e.target.value, 100);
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
              draft.maxDeltaTokens = parseOptNum(e.target.value);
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
              draft.maxFrozenTurns = parseOptNum(e.target.value);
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
              draft.implicitTtlSeconds = parseOptNum(e.target.value);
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
                draft.timeoutMs = parseOptNum(e.target.value);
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
                draft.actionConfidenceThreshold = parseOptNum(e.target.value);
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
                draft.boundaryConfidenceThreshold = parseOptNum(e.target.value);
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
                draft.contradictionWarningThreshold = parseOptNum(e.target.value);
              },
            }),
          ]),
          ...[
            ['lorebookPoolMinTokens', '로어북 풀 최소 토큰', 100, 8000, 100],
            ['maxLorebookPoolTokens', '로어북 풀 최대 누적 토큰', 1000, 100000, 1000],
            ['maxLorebookPoolEntries', '로어북 풀 최대 항목 수', 1, 256, 1],
          ].map(([field, label, min, max, step]) =>
            el('div', { className: 'jc-field' }, [
              el('label', { text: `${label} (${min}~${max})` }),
              el('input', {
                className: 'jc-input',
                type: 'number',
                min,
                max,
                step,
                value: draft[field],
                onInput: (e) => {
                  draft[field] = parseOptNum(e.target.value);
                },
              }),
            ])
          ),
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
              if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
                setStatus('err', '설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
              } else {
                uiProvider = resolveApiProvider(draft);
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                saveMutationEpoch += 1;
                setStatus('ok', '설정을 저장했습니다.');
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '추천 설정 초기화 (300K/60K)',
            onClick: async () => {
              const {
                enabled,
                apiProvider,
                model,
                pinnedModel,
                customApiUrl,
                customModel,
                serverCacheTelemetry,
                showResponseBadge,
                debugLogging,
                autoUploadLogs,
              } = settings;
              await controller.saveSettings({
                ...DEFAULT_SETTINGS,
                ...RECOMMENDED_300K_SETTINGS,
                historyCutoffEnabled: settings.historyCutoffEnabled,
                historyCutoffMinKeepMessages: settings.historyCutoffMinKeepMessages,
                enabled,
                apiProvider,
                model,
                pinnedModel,
                customApiUrl,
                customModel,
                serverCacheTelemetry,
                showResponseBadge,
                debugLogging,
                autoUploadLogs,
              });
              if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
                setStatus('err', '추천 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
              } else {
                uiProvider = apiProvider;
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                setStatus(
                  'ok',
                  '300K 입력 · 60K 출력 추천 설정으로 초기화했습니다. (TTL 1시간 · 델타 28k · 최대 24턴 · 로어북 풀 64k, API 키·프로바이더 유지)'
                );
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '기본값 복원',
            onClick: async () => {
              await controller.saveSettings(DEFAULT_SETTINGS);
              if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
                setStatus('err', '기본값 복원 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
              } else {
                uiProvider = DEFAULT_SETTINGS.apiProvider;
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                setStatus('warn', '설정을 기본값으로 복원했습니다. (API 키는 유지됩니다)');
              }
              await render();
            },
          }),
        ]),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '전체 채팅 기준점 초기화',
          onClick: () =>
            openConfirmModal({
              title: '전체 채팅 기준점 초기화 확인',
              message:
                '저장된 모든 채팅의 캐시 기준점을 초기화할까요? 모든 채팅방의 기존 프리픽스 캐시가 초기화됩니다.',
              confirmText: '전체 초기화',
              onConfirm: resetAllScopes,
            }),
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
    const teleStatus = controller.getTelemetryStatus?.() || { permissionState: 'unavailable', enabled: false };
    const cumHitPct =
      stats.serverPromptTokens > 0
        ? `${((stats.serverCachedTokens * 100) / stats.serverPromptTokens).toFixed(1)}%`
        : '미측정';
    const lastHitText =
      stats.lastServerEvidence === 'reported' && Number.isFinite(stats.lastServerHitPct)
        ? `${stats.lastServerHitPct.toFixed(1)}%`
        : '미측정';
    const lastTokSub =
      stats.lastServerEvidence === 'reported' &&
      Number.isSafeInteger(stats.lastServerCachedTokens) &&
      Number.isSafeInteger(stats.lastServerPromptTokens)
        ? `캐시토큰 ${stats.lastServerCachedTokens.toLocaleString()}t / 총토큰 ${stats.lastServerPromptTokens.toLocaleString()}t`
        : Number.isSafeInteger(stats.lastServerPromptTokens) && stats.lastServerPromptTokens > 0
          ? `캐시토큰 - / 총토큰 ${stats.lastServerPromptTokens.toLocaleString()}t${stats.lastServerModel ? ` · ${stats.lastServerModel}` : ''}`
          : stats.lastServerModel
            ? `최근 모델: ${stats.lastServerModel}`
            : '실측 이력 없음';
    const domPermLabel =
      teleStatus.domPermissionState === 'granted'
        ? '채팅 배지(mainDom) 실시간 표시 활성'
        : teleStatus.domPermissionState === 'denied'
          ? '채팅 배지(mainDom) 권한 거부됨 · 배지 미표시'
          : teleStatus.domPermissionState === 'prompt'
            ? '채팅 배지(mainDom) 권한 필요'
            : '채팅 배지(mainDom) 미지원 · 배지 미표시';
    const permLabel =
      teleStatus.permissionState === 'granted'
        ? `응답 로그(fetchLogs) 허용됨 · ${domPermLabel}`
        : teleStatus.permissionState === 'denied'
          ? `응답 로그 권한 거부됨 · ${domPermLabel}`
          : teleStatus.permissionState === 'prompt'
            ? `응답 로그 권한 필요 · ${domPermLabel}`
            : `getFetchLogs 미지원 · ${domPermLabel}`;

    const frag = document.createDocumentFragment();
    frag.appendChild(
      el('section', { className: 'jc-card' }, [
        el('div', { className: 'jc-row' }, [
          el('h2', { text: '실제 서버 캐시 실측 (response.cache_usage)' }),
          el('div', { className: 'jc-header-actions' }, [
            teleStatus.domPermissionState &&
            teleStatus.domPermissionState !== 'granted' &&
            teleStatus.domPermissionState !== 'unavailable'
              ? el('button', {
                  className: 'jc-btn',
                  type: 'button',
                  text: '배지 DOM 권한 허용',
                  onClick: async () => {
                    const ok = await controller.requestDomBadgePermission?.();
                    setStatus(
                      ok ? 'ok' : 'warn',
                      ok
                        ? '채팅 하단 [JC] 실시간 배지 표시가 활성화되었습니다.'
                        : 'mainDom 권한을 사용할 수 없어 [JC] 배지가 표시되지 않습니다.'
                    );
                    await render();
                  },
                })
              : null,
            teleStatus.permissionState !== 'unavailable'
              ? el('button', {
                  className: teleStatus.permissionState === 'granted' ? 'jc-btn' : 'jc-btn primary',
                  type: 'button',
                  text: teleStatus.permissionState === 'granted' ? '지금 스캔' : '권한 허용 · 지금 스캔',
                  onClick: async () => {
                    if (teleStatus.permissionState !== 'granted') {
                      const ok = await controller.requestFetchLogsPermission?.();
                      if (!ok) {
                        setStatus('warn', 'fetchLogs 권한이 거부되었습니다. 로컬 프리픽스 진단은 계속 동작합니다.');
                        await render();
                        return;
                      }
                    }
                    const res = await controller.scanServerCacheNow?.();
                    if (res?.matched > 0) {
                      setStatus('ok', `실측 서버 캐시 응답 ${res.matched}건을 기록했습니다.`);
                    } else {
                      setStatus('warn', `새로 기록할 서버 캐시 응답이 없습니다 (${res?.reason || 'none'}).`);
                    }
                    await render();
                  },
                })
              : null,
          ]),
        ]),
        el('p', {
          className: `jc-help ${teleStatus.permissionState === 'granted' ? 'ok' : 'warn'}`,
          text: permLabel,
        }),
        el('div', { className: 'jc-kpi-grid' }, [
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '누적 실측 캐싱율' }),
            el('span', { className: 'jc-kpi-val', text: cumHitPct }),
            el('span', {
              className: 'jc-kpi-sub',
              text: `실측 ${stats.serverUsageCount || 0}회 · 캐시 ${Number(stats.serverCachedTokens || 0).toLocaleString()}t / 총 ${Number(stats.serverPromptTokens || 0).toLocaleString()}t`,
            }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '최근 턴 실측 캐싱율' }),
            el('span', { className: 'jc-kpi-val', text: lastHitText }),
            el('span', { className: 'jc-kpi-sub', text: lastTokSub }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '최근 LLM 모델 / 캐시 기록' }),
            el('span', { className: 'jc-kpi-val', text: stats.lastServerModel || '-' }),
            el('span', {
              className: 'jc-kpi-sub',
              text:
                (stats.serverCacheWriteTokens || 0) > 0
                  ? `누적 캐시 쓰기 ${Number(stats.serverCacheWriteTokens).toLocaleString()}t`
                  : stats.lastServerCostUsd != null
                    ? `최근 요청 요금 ${formatUsd(stats.lastServerCostUsd)}`
                    : '서버 응답 usage 기준',
            }),
          ]),
        ]),
      ])
    );

    frag.appendChild(
      el('section', { className: 'jc-card' }, [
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
              text: `입력 ${Number(stats.jevInputTokens || 0).toLocaleString()} tok · 출력 무료`,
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
      ])
    );

    return frag;
  }

  function buildLogsTab(logs) {
    const copyFallback = el('div', { className: 'jc-hidden' });
    const list = el('div', { className: 'jc-log-list' });
    if (!logs || logs.length === 0) {
      list.appendChild(el('p', { className: 'jc-help', text: '기록된 진단 로그가 없습니다.' }));
    } else {
      for (const entry of logs) {
        const severity = String(entry?.severity || 'info');
        const sevClass =
          severity === 'error' || severity === 'warn'
            ? `jc-log-sev-${severity}`
            : 'jc-log-sev-info';
        list.appendChild(
          el('div', { className: 'jc-log-item' }, [
            el('div', { className: 'jc-log-head' }, [
              el('span', { className: sevClass, text: `[${severity.toUpperCase()}] ${entry?.event || ''}` }),
              el('span', { text: entry?.time || '' }),
            ]),
            entry?.details ? el('div', { text: JSON.stringify(entry.details) }) : null,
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
                await render();
              } catch {
                const box = document.createElement('textarea');
                box.className = 'jc-input';
                box.readOnly = true;
                box.value = text;
                box.style.cssText = 'width:100%;height:180px;font-size:13px;font-family:monospace;';
                copyFallback.className = '';
                copyFallback.replaceChildren(
                  el('p', {
                    className: 'jc-help warn',
                    style: 'margin-bottom:6px;',
                    text: '클립보드 권한이 제한되어 아래 상자에 로그를 열었습니다. 길게 눌러 전체 선택 후 복사하세요.',
                  }),
                  box
                );
                box.focus();
                box.select();
                try {
                  box.setSelectionRange(0, text.length);
                } catch {
                  // Ignore selection range errors on older WebViews
                }
              }
            },
          }),
          buildUploadButton(logs),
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
      copyFallback,
      list,
    ]);
  }

  return {
    open,
    isCurrent,
    cancelPending,
    render,
    setStatus,
    setUploadingLogs,
  };
}

  // ===== src/main.js =====
const EXPECTED_AUTO_REBASE_REASONS = new Set([
  'implicit_ttl_expired',
  'history_cutoff',
  'delta_tokens_limit',
  'delta_tokens_limit_projected',
  'frozen_turns_limit',
  'lorebook_pool_limit',
  'past_chat_deleted',
  'promotion_mode_changed',
  'tail_optimization_toggled',
  'dynamic_lorebook_baseline_upgrade',
  'dynamic_lorebook_toggled',
  'insert_position_changed',
  'prechat_cards_moved_to_chat',
  'shifted_post_invalidated',
  'hook_order_stabilized',
]);

const HEALTHY_LOW_PREFIX_SUPPRESS_MS = 60 * 60 * 1000;
const HEALTHY_LOW_PREFIX_MAX_SCOPES = 32;
const HEALTHY_LOW_PREFIX_PREFIX_DROP_PP = 5;
const HEALTHY_LOW_PREFIX_HIT_DROP_PP = 10;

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

function evaluateLightweightAuxiliaryGuard(list, scope, prev, mode) {
  if (mode !== 'model' || !Array.isArray(list) || list.length === 0 || list.length > 3) {
    return false;
  }
  const meta = scope?.chatMeta;
  if (
    !meta ||
    (meta.storeMessageCount < 2 && !(prev?.lastRawMessages?.length >= 6))
  ) {
    return false;
  }
  const targets = [meta.lastActiveUserData, ...(Array.isArray(meta.recentTexts) ? meta.recentTexts : [])].filter(
    Boolean
  );
  if (targets.length === 0) return false;
  return !list.some(
    (m) =>
      !m ||
      m.removable === true ||
      isNewChatMarker(m) ||
      isContinueMessage(m) ||
      isJevcacheSyntheticMessage(m) ||
      (typeof m.memo === 'string' && scope.chatMessageIds?.has(m.memo.trim())) ||
      typeof m.content !== 'string' ||
      targets.some((t) => m.content.includes(t))
  );
}

function leadHashes(list, n) {
  return new Set(list.slice(0, n).map((m) => hashText(String(m?.content || '').trim())));
}

function isOwnEmittedOutput(last, list, rawLeadSys, storeMessageCount, nowMs) {
  if (list.some(isJevcacheSyntheticMessage)) return true;
  if (
    !last ||
    last.storeMessageCount !== storeMessageCount ||
    nowMs - last.at > (storeMessageCount > 0 ? 600_000 : 120_000) ||
    last.outLeadSys <= last.rawLeadSys ||
    rawLeadSys <= last.rawLeadSys ||
    rawLeadSys < Math.max(3, last.outLeadSys - 2) ||
    !last.hoistedOnlyHashSet?.size
  ) {
    return false;
  }
  const current = leadHashes(list, rawLeadSys);
  const hashes = [...last.hoistedOnlyHashSet];
  return hashes.filter((h) => current.has(h)).length >= Math.ceil(0.8 * hashes.length);
}
function createJevcacheController(api, options = {}) {
  const storage = createStorage(api);
  const fetchFn = options.fetchFn || null;
  const nowFn = options.nowFn || (() => Date.now());
  const getHookOrder = typeof options.getHookOrder === 'function' ? options.getHookOrder : null;
  const onManualReset = typeof options.onManualReset === 'function' ? options.onManualReset : null;
  const onRequestStarted =
    typeof options.onRequestStarted === 'function' ? options.onRequestStarted : null;
  const onRequestCompleted =
    typeof options.onRequestCompleted === 'function' ? options.onRequestCompleted : null;

  // Short-lived in-memory replay cache so RisuAI's internal retry loop
  // (`while(true)` in request.ts) never triggers a duplicate Jev API call.
  const recentRawCache = new Map();
  const pendingByScope = new Map();
  const emitted = new Map();
  const healthyLowPrefixByScope = new Map();
  const activeHealthyUploadTokens = new Set();
  const telemetry = createCacheTelemetry({
    api,
    storage,
    nowFn,
    onCacheUsageLogged: maybeAutoUpload,
  });
  let uploadInFlight = false;
  let lastAutoAt = -Infinity;
  let lastAutoKey = null;

  async function uploadLogs({ trigger = 'manual', reason, metrics } = {}) {
    const auto = trigger === 'auto';
    if (uploadInFlight) return { ok: false, error: '이미 로그를 송신 중입니다.' };
    if (auto && nowFn() - lastAutoAt < AUTO_UPLOAD_COOLDOWN_MS) return { ok: false };

    uploadInFlight = true;
    try {
      ui.setUploadingLogs(true);
      const settings = await storage.getSettings();
      if (auto && (settings.autoUploadLogs !== true || settings.debugLogging === false)) {
        return { ok: false };
      }
      const [logs, stats, localStorageKind] = await Promise.all([
        storage.getLogs(),
        storage.getStats(),
        storage.getLocalStorageKind(),
      ]);
      const diagStatus = storage.getDiagnosticStatus();
      if (!logs.length) return { ok: false, error: '송신할 진단 로그가 없습니다.' };
      const key = `${logs[0].time}${logs[0].event}`;
      if (auto && key === lastAutoKey) return { ok: false };

      const summary = {};
      for (const field of [
        'totalRequests',
        'jevCalls',
        'jevErrors',
        'prefixKeptCount',
        'serverUsageCount',
        'serverPromptTokens',
        'serverCachedTokens',
        'lastServerHitPct',
      ]) {
        if (Number.isFinite(stats[field])) summary[field] = stats[field];
      }
      const payload = {
        client: { name: DISPLAY_NAME, version: VERSION },
        meta: {
          trigger: auto ? 'auto' : 'manual',
          ...(reason ? { reason: redactString(reason) } : {}),
          ...(metrics ? { metrics: redactObject(metrics) } : {}),
          provider: resolveApiProvider(settings),
          debugLogging: Boolean(settings.debugLogging),
          storage: {
            localKind: localStorageKind,
            ...(diagStatus.scopeSkipped ? { scopeSkipped: true } : {}),
            ...(diagStatus.lastScopeSaveOutcome && diagStatus.lastScopeSaveOutcome !== 'disk'
              ? { lastSave: diagStatus.lastScopeSaveOutcome }
              : {}),
          },
          stats: summary,
        },
        logs: redactObject(logs),
      };
      if (auto) lastAutoAt = nowFn();
      const result = await postLogBatch(payload);
      if (auto && result.ok) lastAutoKey = key;
      return result;
    } catch {
      return { ok: false, error: '진단 로그를 불러오지 못했습니다.' };
    } finally {
      uploadInFlight = false;
      ui.setUploadingLogs(false);
    }
  }

  async function postLogBatch(payload) {
    let timer;
    let timedOut = false;
    try {
      // Provider errors can echo prompts. Keep identifiers and free text local.
      const omit =
        /^(scopeKey|endpoint|error|messages?|content|text|body|prompt|headers|chatId|chatText)$/i;
      const abort = typeof AbortController === 'function' ? new AbortController() : null;
      const init = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload, (k, v) =>
          omit.test(k) || (k === 'room' && typeof v === 'string') ? undefined : v
        ),
        ...(abort ? { signal: abort.signal } : {}),
      };
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('timeout'));
          abort?.abort();
        }, LOG_UPLOAD_TIMEOUT_MS);
      });
      const fetcher = fetchFn || api?.nativeFetch?.bind(api);
      const request = fetcher
        ? fetcher(LOG_UPLOAD_URL, init)
        : globalThis.fetch(LOG_UPLOAD_URL, { ...init, credentials: 'omit' });
      const res = await Promise.race([request, deadline]);
      if (!res.ok) {
        const errors = {
          413: '로그가 너무 큽니다. 로그를 비운 뒤 문제를 다시 재현해 주세요.',
          401: '로그 수집 서버 인증에 실패했습니다.',
          429: '송신 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.',
        };
        const error =
          errors[res.status] ||
          (res.status >= 500
            ? '로그 수집 서버에 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.'
            : '로그 송신에 실패했습니다.');
        return { ok: false, error: `${error} (HTTP ${res.status})` };
      }
      return { ok: true, count: payload.logs.length };
    } catch {
      const error = timedOut
        ? '로그 송신 시간이 초과되었습니다.'
        : '로그 송신에 실패했습니다. 네트워크 연결을 확인해 주세요.';
      return { ok: false, error };
    } finally {
      clearTimeout(timer);
    }
  }

  function pruneHealthyLowPrefix(nowMs) {
    for (const [k, entry] of healthyLowPrefixByScope) {
      if (!entry || nowMs - entry.at >= HEALTHY_LOW_PREFIX_SUPPRESS_MS) {
        healthyLowPrefixByScope.delete(k);
      }
    }
    while (healthyLowPrefixByScope.size > HEALTHY_LOW_PREFIX_MAX_SCOPES) {
      const oldest = healthyLowPrefixByScope.keys().next().value;
      if (oldest === undefined) break;
      healthyLowPrefixByScope.delete(oldest);
    }
  }

  function clearHealthyLowPrefix(scopeKey) {
    if (scopeKey) healthyLowPrefixByScope.delete(scopeKey);
    else healthyLowPrefixByScope.clear();
    for (const tok of activeHealthyUploadTokens) {
      if (!scopeKey || tok.scopeKey === scopeKey) tok.invalidated = true;
    }
  }

  function recordHealthyLowPrefix(scopeKey, minPrefixPct, hitPct) {
    if (!scopeKey || !Number.isFinite(minPrefixPct) || !Number.isFinite(hitPct)) return;
    const nowMs = nowFn();
    healthyLowPrefixByScope.delete(scopeKey);
    healthyLowPrefixByScope.set(scopeKey, { at: nowMs, minPrefixPct, hitPct });
    pruneHealthyLowPrefix(nowMs);
  }

  function maybeAutoUpload({
    scopeKey,
    autoUploadLogs,
    outcome,
    requestReason,
    rebasePattern,
    evidence,
    hitPct,
    wirePrefixCharPct,
    wireFirstDiff,
    outboundPrefixCharPct,
  }) {
    if (scopeKey && (outcome === 'baseline' || outcome === 'baseline_created')) {
      clearHealthyLowPrefix(scopeKey);
    }
    if (
      autoUploadLogs !== true ||
      outcome === 'baseline' ||
      outcome === 'baseline_created' ||
      outcome === 'reentrant_own_output_sealed'
    ) {
      return;
    }
    const rebase = outcome === 'auto_rebase';
    if (scopeKey && (rebase || outcome === 'fail_open')) {
      clearHealthyLowPrefix(scopeKey);
    }
    if (
      outcome === 'fail_open' &&
      (requestReason === 'missing_api_key' ||
        requestReason === 'missing_custom_config' ||
        requestReason === 'auth_error')
    ) {
      return;
    }
    if (rebase && requestReason === 'implicit_ttl_expired') return;
    if (rebase && !rebasePattern && EXPECTED_AUTO_REBASE_REASONS.has(requestReason)) return;

    const wireCompactLowerBound = Boolean(wireFirstDiff?.compact);
    const effectiveWirePrefixPct =
      wireCompactLowerBound &&
      Number.isFinite(outboundPrefixCharPct) &&
      outboundPrefixCharPct >= AUTO_UPLOAD_PREFIX_THRESHOLD
        ? null
        : wirePrefixCharPct;
    const prefixCandidates = [effectiveWirePrefixPct, outboundPrefixCharPct].filter((pct) =>
      Number.isFinite(pct)
    );
    const measuredPrefix = prefixCandidates.length > 0 ? Math.min(...prefixCandidates) : null;
    const lowPrefix = prefixCandidates.some((pct) => pct < AUTO_UPLOAD_PREFIX_THRESHOLD);
    const wireDroppedBelowOutbound =
      Number.isFinite(effectiveWirePrefixPct) &&
      Number.isFinite(outboundPrefixCharPct) &&
      effectiveWirePrefixPct + HEALTHY_LOW_PREFIX_PREFIX_DROP_PP <= outboundPrefixCharPct;
    const lowHit =
      evidence === 'reported' &&
      Number.isFinite(hitPct) &&
      hitPct < AUTO_UPLOAD_CACHE_HIT_THRESHOLD;
    if (scopeKey) {
      const prefixRecovered =
        !lowPrefix &&
        prefixCandidates.some((pct) => pct >= AUTO_UPLOAD_PREFIX_THRESHOLD);
      if (
        prefixRecovered ||
        lowHit ||
        evidence === 'unavailable' ||
        wireDroppedBelowOutbound
      ) {
        clearHealthyLowPrefix(scopeKey);
      }
    }
    if (
      !lowPrefix &&
      !lowHit &&
      rebase &&
      requestReason === 'history_cutoff' &&
      rebasePattern === 'alternating' &&
      [wirePrefixCharPct, outboundPrefixCharPct].some(
        (pct) => Number.isFinite(pct) && pct >= AUTO_UPLOAD_PREFIX_THRESHOLD
      )
    ) {
      return;
    }
    let reason;
    if (lowPrefix && lowHit) reason = 'low_prefix_and_cache_hit';
    else if (lowPrefix) reason = 'low_prefix';
    else if (lowHit) reason = 'low_cache_hit';
    else if (rebasePattern) reason = `rebase_${rebasePattern}`;
    else return;
    const isHealthyLowPrefixOnly = Boolean(
      scopeKey &&
        reason === 'low_prefix' &&
        !rebase &&
        outcome !== 'fail_open' &&
        !rebasePattern &&
        evidence === 'reported' &&
        Number.isFinite(hitPct) &&
        hitPct >= AUTO_UPLOAD_CACHE_HIT_THRESHOLD &&
        !wireDroppedBelowOutbound &&
        Number.isFinite(measuredPrefix)
    );
    if (isHealthyLowPrefixOnly) {
      const nowMs = nowFn();
      pruneHealthyLowPrefix(nowMs);
      const prev = healthyLowPrefixByScope.get(scopeKey);
      if (
        prev &&
        nowMs - prev.at < HEALTHY_LOW_PREFIX_SUPPRESS_MS &&
        measuredPrefix > prev.minPrefixPct - HEALTHY_LOW_PREFIX_PREFIX_DROP_PP &&
        hitPct > prev.hitPct - HEALTHY_LOW_PREFIX_HIT_DROP_PP
      ) {
        return;
      }
    }
    const pendingToken = isHealthyLowPrefixOnly ? { scopeKey, invalidated: false } : null;
    if (pendingToken) activeHealthyUploadTokens.add(pendingToken);
    void uploadLogs({
      trigger: 'auto',
      reason,
      metrics: {
        outboundPrefixCharPct,
        wirePrefixCharPct,
        hitPct,
        ...(rebase ? { rebaseReason: requestReason, rebasePattern } : {}),
      },
    })
      .then((res) => {
        if (pendingToken && res?.ok && !pendingToken.invalidated) {
          recordHealthyLowPrefix(scopeKey, measuredPrefix, hitPct);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (pendingToken) activeHealthyUploadTokens.delete(pendingToken);
      });
  }

  function checkOutbound(settings, { outbound, uploadInfo }, scopeKey = null) {
    if (settings.autoUploadLogs !== true || settings.debugLogging === false) return;
    if (settings.serverCacheTelemetry && telemetry.getStatus().permissionState === 'granted') return;
    maybeAutoUpload({
      ...uploadInfo,
      scopeKey,
      autoUploadLogs: true,
      outboundPrefixCharPct: outbound?.prefixCharPct,
    });
  }
  const hookStatus = options.hookStatus || {
    registrationState: 'direct',
    rebindFailedCount: 0,
    passthroughCount: 0,
  };
  const order = () => (getHookOrder ? getHookOrder() : 'direct');

  let budgetRead;
  let refreshAt = 0;
  const budgetTimeoutMs = Number.isFinite(options.budgetTimeoutMs) ? options.budgetTimeoutMs : 150;

  async function readHostContextBudget(hostApi) {
    if (typeof hostApi?.getDatabase !== 'function') return null;
    if (nowFn() >= refreshAt) {
      refreshAt = Infinity;
      budgetRead = Promise.resolve()
        .then(async () => {
          const db = await hostApi.getDatabase(['maxContext', 'maxResponse']);
          const { maxContext: c, maxResponse: r } = db || {};
          if (!Number.isFinite(c) || !Number.isFinite(r) || r < 0 || c <= r) {
            return null;
          }
          refreshAt = nowFn() + 300_000;
          return c - r;
        })
        .catch(() => null);
    }

    // Never block chat generation waiting for a host permission dialog.
    let timer = null;
    return Promise.race([
      budgetRead,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), budgetTimeoutMs);
      }),
    ]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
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
    // Only optimize RisuAI main model requests; pass through submodel/memory/emotion/translate/otherAx.
    if (modelMode && modelMode !== 'model') {
      return messages;
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

    const nowMs = nowFn();
    const hookOrder = order();
    if (onRequestStarted) {
      try {
        onRequestStarted();
      } catch {
        // Ignore hook startup suppression errors
      }
    }
    let releaseScope = null;
    try {
      const settings = await storage.getSettings();
      if (!settings.enabled) {
        return messages;
      }

      const provider = resolveApiProvider(settings);
      const providerSig =
        provider === 'custom'
          ? `${provider}:${resolveApiEndpoint(settings)}:${resolveModelSlug(settings)}`
          : `${provider}:${resolveModelSlug(settings)}`;
      const scope = await resolveChatScope(api, messages, settings);
      const key = scope.scopeKey;
      const prior = pendingByScope.get(key);
      let release = null;
      const done = new Promise((resolve) => {
        release = resolve;
      });
      pendingByScope.set(key, done);
      releaseScope = () => {
        if (pendingByScope.get(key) === done) pendingByScope.delete(key);
        release?.();
      };
      if (prior) await prior;

      const rawHash = rawMessagesHash(messages);
      const { leadSys: rawLeadSys, leadSysChars } = summarizeMessageShape(messages);
      const last = emitted.get(key);
      const pass = async (reason, out, extra = null, outObs = null) => {
        hookStatus.passthroughCount += 1;
        const logged = await storage
          .appendLog('info', 'request.passthrough', {
            v: VERSION,
            scopeKey: key,
            reason,
            hookOrder,
            ...(settings.debugLogging && extra ? extra : {}),
          })
          .catch(() => {});
        if (logged && outObs) checkOutbound(settings, outObs, key);
        return out;
      };

      const [prevScopeState, apiKey, authStateMap] = await Promise.all([
        storage.getScopeState(key),
        storage.getApiKey(provider),
        storage.getAuthState(),
      ]);
      const scopeReadOutcome = storage.getScopeDiagnostic(key).read ?? null;
      const ready = hasUsableProviderConfig(settings, apiKey);
      const authCredHash = ready ? computeAuthCredHash(settings, apiKey) : null;
      const authEntry = authCredHash ? authStateMap?.[authCredHash] || null : null;
      const ctrlAuthCooldownActive = Boolean(
        authEntry &&
          authEntry.status === 'failed' &&
          Number.isFinite(authEntry.until) &&
          nowMs < authEntry.until
      );
      const authVerifiedForCred = Boolean(authEntry && authEntry.status === 'verified');

      if (ready && isOwnEmittedOutput(last, messages, rawLeadSys, scope.storeMessageCount, nowMs)) {
        const seal =
          last?.seal ??
          (settings.preChatSystemPromotion !== 'off' && settings.hoistSystemPreChat !== false);
        const tail = sealPostPreChatSystemRoles(messages.slice(rawLeadSys), seal);
        const lead = messages.slice(0, rawLeadSys);
        const prev = last?.leadFps;
        const fps = lead.map(messageFingerprint);
        let firstLeadDiff = prev?.findIndex((fp, i) => i >= rawLeadSys || fp !== fps[i]) ?? null;
        if (firstLeadDiff === -1 && rawLeadSys > prev.length) firstLeadDiff = prev.length;
        const synthetic = messages.some(isJevcacheSyntheticMessage);
        let restored = null;
        if (
          last &&
          last.leadExactHashes?.length === rawLeadSys &&
          firstLeadDiff >= 0 &&
          last.storeMessageCount === scope.storeMessageCount &&
          nowMs - last.at <= (synthetic ? 600_000 : 120_000)
        ) {
          const byExact = new Map();
          for (let i = rawLeadSys - 1; i >= 0; i--) {
            const h = hashText(lead[i]);
            if (!byExact.has(h)) byExact.set(h, []);
            byExact.get(h).push(lead[i]);
          }
          const ordered = last.leadExactHashes.map((h) => byExact.get(h)?.pop());
          if (ordered.every(Boolean)) restored = ordered;
        }

        let extra = null;
        if (settings.debugLogging) {
          extra = {
            reentrantDiag: {
              ageMs: last ? Math.max(0, Math.trunc(nowMs - last.at)) : null,
              synthetic,
              originalLeadSys: last?.rawLeadSys ?? null,
              previousOutLeadSys: last?.outLeadSys ?? null,
              incomingLeadSys: rawLeadSys,
              incomingLeadChars: leadSysChars,
              firstLeadDiff,
              ...(restored ? { restoredLeadOrder: true } : {}),
              sealedCount: tail.demotedCount,
            },
          };
        }
        const sealedOut = [...cloneMessages(restored ?? lead), ...tail.messages];
        const outObs = telemetry.observeOutbound({
          scopeKey: key,
          charIdx: scope.charIdx,
          chatIdx: scope.chatIdx,
          messages: sealedOut,
          outcome: 'reentrant_own_output_sealed',
          requestReason: 'reentrant_own_output_sealed',
          settings,
          prevScopeState,
        });
        if (settings.debugLogging && extra) {
          extra.room = outObs.room;
          extra.attempt = outObs.attempt;
          extra.prefix = outObs.outbound;
        }
        return pass('reentrant_own_output_sealed', sealedOut, extra, outObs);
      }

      if (evaluateLightweightAuxiliaryGuard(messages, scope, prevScopeState, modelMode)) {
        return pass('auxiliary_plugin_request', messages);
      }

      const prevBaselineRawLeadSys =
        prevScopeState?.baselineRawLeadSys ??
        prevScopeState?.lastRawLeadSys ??
        summarizeMessageShape(prevScopeState?.lastRawMessages).leadSys;
      const hookOrderShifted = Boolean(
        prevScopeState?.baselineHookOrder &&
          prevScopeState.baselineHookOrder !== hookOrder &&
          rawLeadSys > prevBaselineRawLeadSys
      );

      const cacheKey = hashText([
        providerSig,
        settings,
        rawHash,
        hookOrder,
        ready,
        scope.lorebookCatalogLoaded,
        scope.lorebookEntries,
      ]);

      pruneRecentCache(nowMs);
      const chapterAnchorInvalid = Boolean(
        prevScopeState?.ledger?.turns?.some(
          (t) =>
            t?.chapterId &&
            (!scope.chatMeta?.allChatIds?.has(t.id) || scope.chatMeta?.disabledChatIds?.has(t.id))
        )
      );
      const recent =
        !hookOrderShifted &&
        !chapterAnchorInvalid &&
        !hasStaleCarriedChapters(prevScopeState, scope.chatMeta) &&
        !hasStalePreservedHiddenUsers(prevScopeState, scope.chatMeta, messages) &&
        !scope.lorebookCatalogFailed
          ? recentRawCache.get(key)
          : null;
      if (recent && recent.key === cacheKey && nowMs - recent.at <= RECENT_REQUEST_TTL_MS) {
        const replayed = cloneMessages(recent.messages);
        const outObs = telemetry.observeOutbound({
          scopeKey: key,
          charIdx: scope.charIdx,
          chatIdx: scope.chatIdx,
          messages: replayed,
          outcome: 'recent_replay',
          requestReason: 'recent_replay',
          settings,
          prevScopeState,
        });
        checkOutbound(settings, outObs, key);
        return replayed;
      }

      const result = await processRequestTurn({
        scopeKey: key,
        currRawMessages: messages,
        prevScopeState,
        hostContextBudget:
          ready && settings.historyCutoffEnabled !== false
            ? await readHostContextBudget(api)
            : null,
        chatMessageIds: scope.chatMessageIds,
        liveChatMessageIds: scope.liveChatMessageIds,
        chatMeta: scope.chatMeta,
        lorebookHints: scope.lorebookHints,
        lorebookEntries: scope.lorebookEntries,
        lorebookCatalogLoaded: scope.lorebookCatalogLoaded,
        hookOrderShifted,
        settings,
        apiKey,
        nowMs,
        authCooldownActive: ctrlAuthCooldownActive,
        authCooldownUntilMs: ctrlAuthCooldownActive ? authEntry.until : 0,
        authVerifiedForCred,
        evaluateJevFn: ({ hunks, apiKey: keyVal, settings: cfg, threeTurnProfile, maxBatches, maxCalls }) =>
          evaluateHunksWithJev({
            hunks,
            apiKey: keyVal,
            settings: cfg,
            threeTurnProfile,
            maxBatches,
            maxCalls,
            fetchFn,
            api,
          }),
        evaluateTailLayoutFn: ({ candidateSlots, contextInfo, apiKey: keyVal, settings: cfg }) =>
          evaluateTailLayoutWithJev({
            candidateSlots,
            contextInfo,
            apiKey: keyVal,
            settings: cfg,
            fetchFn,
            api,
          }),
        evaluateTailRefinementFn: ({ candidates, tailContext, apiKey: keyVal, settings: cfg }) =>
          evaluateTailRefinementWithJev({
            candidates,
            tailContext,
            apiKey: keyVal,
            settings: cfg,
            fetchFn,
            api,
          }),
      });

      const jevStages = result.jevResult?.stages;
      if (authCredHash && Array.isArray(jevStages)) {
        if (jevStages.some((s) => s?.ok === false && s.reason === 'auth_error')) {
          await storage
            .setAuthEntry(authCredHash, {
              status: 'failed',
              at: nowMs,
              until: nowMs + AUTH_ERROR_COOLDOWN_MS,
            })
            .catch(() => {});
        } else if (jevStages.some((s) => s?.ok === true)) {
          await storage
            .setAuthEntry(authCredHash, { status: 'verified', at: nowMs })
            .catch(() => {});
        }
      }

      let savedScopeState = null;
      let scopeSaveOutcome = null;
      if (result.nextScopeState && result.nextScopeState !== prevScopeState) {
        const fresh = ['baseline_created', 'auto_rebase', 'fail_open'].includes(result.outcome);
        const replay = result.outcome === 'fast_path_replay';
        try {
          savedScopeState = await storage.saveScopeState(key, {
            ...result.nextScopeState,
            baselineHookOrder: replay ? prevScopeState?.baselineHookOrder : hookOrder,
            baselineRawLeadSys: fresh ? rawLeadSys : prevBaselineRawLeadSys,
            lastRawLeadSys: rawLeadSys,
          });
          scopeSaveOutcome = storage.getScopeDiagnostic(key).save ?? null;
        } catch (err) {
          scopeSaveOutcome = 'error';
          await storage
            .appendLog('warn', 'scope.save_failed', {
              v: VERSION,
              ...(typeof telemetry?.getRoomId === 'function' ? { room: telemetry.getRoomId(key) } : {}),
              error: redactString(err?.message || String(err)),
            })
            .catch(() => {});
        }
      }

      const outLeadSys = summarizeMessageShape(result.messages).leadSys;
      const hoistedOnlyHashSet = leadHashes(result.messages, outLeadSys);
      for (const h of leadHashes(messages, rawLeadSys)) {
        hoistedOnlyHashSet.delete(h);
      }
      emitted.delete(key);
      if (ready && result.outcome !== 'fail_open') {
        emitted.set(key, {
          at: nowFn(),
          storeMessageCount: scope.storeMessageCount,
          rawLeadSys,
          outLeadSys,
          leadFps: result.messages.slice(0, outLeadSys).map(messageFingerprint),
          leadExactHashes: result.messages.slice(0, outLeadSys).map((m) => hashText(m)),
          hoistedOnlyHashSet,
          seal: result.nextScopeState?.hoistSystemPreChat,
        });
        if (emitted.size > 64) {
          emitted.delete(emitted.keys().next().value);
        }
      }

      recentRawCache.delete(key);
      if (!scope.lorebookCatalogFailed && result.outcome !== 'fail_open') {
        recentRawCache.set(key, {
          key: cacheKey,
          at: nowMs,
          messages: cloneMessages(result.messages),
        });
      }

      // Update usage.cost and cache stats
      await storage.updateStats((st) => {
        st.totalRequests += 1;
        const jev = result.jevResult;
        const calls = jev?.callCount || 0;
        if (
          calls === 0 &&
          ['fast_path', 'fast_path_replay', 'continue_transient'].includes(result.outcome)
        ) {
          st.fastPathSkips += 1;
        }
        if (result.summary?.blueprintReusedCount > 0 && result.summary?.jevEvaluatedCount === 0) {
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
        if (jev) {
          const failedStages = Array.isArray(jev.stages)
            ? jev.stages.filter((s) => s?.ok === false).length
            : 0;
          st.jevCalls += calls;
          st.jevErrors += failedStages || (jev.ok === false ? 1 : 0);
          st.jevInputTokens += jev.usage?.inputTokens || 0;
          st.jevCostUsd += jev.usage?.costUsd || 0;
          st.jevTotalLatencyMs += jev.latencyMs || 0;
          if (jev.resolvedModel) st.lastResolvedModel = jev.resolvedModel;
        }
      });

      const outObs = telemetry.observeOutbound({
        scopeKey: key,
        charIdx: scope.charIdx,
        chatIdx: scope.chatIdx,
        messages: result.messages,
        outcome: result.outcome,
        requestReason: result.reason ?? null,
        settings,
        prevScopeState,
        scopeStateUpdatedAt: savedScopeState?.updatedAt ?? null,
      });

      if (settings.debugLogging) {
        const severity = result.outcome === 'fail_open' ? 'warn' : 'info';
        const localKind = await storage.getLocalStorageKind();
        const includeScopeStorage =
          scopeReadOutcome === 'mem_fallback' ||
          scopeReadOutcome === 'read_error_mem_fallback' ||
          (result.outcome === 'baseline_created' &&
            (scopeReadOutcome !== 'missing' ||
              Number.isFinite(outObs.outbound?.prefixCharPct) ||
              (scopeSaveOutcome != null && scopeSaveOutcome !== 'disk'))) ||
          (scopeSaveOutcome != null && scopeSaveOutcome !== 'disk');
        const diagPayload = {
          ...(result.diag || {}),
          room: outObs.room,
          attempt: outObs.attempt,
          prefix: outObs.outbound,
          ...(includeScopeStorage
            ? {
                scopeStorage: {
                  driver: localKind,
                  read: scopeReadOutcome,
                  ...(scopeSaveOutcome ? { save: scopeSaveOutcome } : {}),
                },
              }
            : {}),
          lbCatalog: scope.lorebookEntries.length,
          ...(scope.lorebookCatalogFailed ? { lbFailed: true } : {}),
          hookOrder,
          hookStatus: { ...hookStatus },
          rawShape: summarizeMessageShape(messages),
          outShape: summarizeMessageShape(result.messages),
        };
        const logged = await storage.appendLog(severity, `request.${result.outcome}`, {
          v: VERSION,
          scopeKey: scope.scopeKey,
          reason: result.reason || null,
          prefixPreserved: result.prefixPreserved,
          error: result.error || null,
          summary: result.summary || null,
          diag: diagPayload,
          jev: result.jevResult
            ? {
                ok: result.jevResult.ok,
                provider,
                model: result.jevResult.resolvedModel || null,
                calls: result.jevResult.callCount || 0,
                stages: result.jevResult.stages || [],
                latencyMs: result.jevResult.latencyMs || 0,
                inputTokens: result.jevResult.usage?.inputTokens || 0,
                costUsd: result.jevResult.usage?.costUsd || 0,
                ...(result.jevResult.tailLayoutDecisions?.length
                  ? {
                      tailLayout: result.jevResult.tailLayoutDecisions.map((d) => ({
                        negOffset: d.negOffset,
                        action: d.action,
                        role: d.hoistRole,
                        ...(['append_only', 'replace_state', 'retrieval_set', 'static_reference'].includes(d.updateMode)
                          ? { updateMode: d.updateMode }
                          : {}),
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
        if (logged) checkOutbound(settings, outObs, key);
      }

      if (onRequestCompleted) {
        try {
          onRequestCompleted();
        } catch {
          // Ignore post-request hook scheduling errors
        }
      }

      return result.messages;
    } catch (err) {
      // Fail-Open: never block main model chat generation on plugin errors.
      try {
        await storage.updateStats((st) => {
          st.totalRequests += 1;
          st.jevErrors += 1;
        });
        await storage.appendLog('error', 'request.unhandled_fail_open', {
          v: VERSION,
          error: redactString(err?.message || String(err)),
        });
      } catch {
        // Ignore secondary logging failures
      }
      return messages;
    } finally {
      releaseScope?.();
    }
  }

  const pendingResets = new Map();

  async function manualResetCurrentScope() {
    const scope = await resolveScopeIdentity(api);
    const { scopeKey } = scope;
    if (pendingResets.has(scopeKey)) return pendingResets.get(scopeKey);
    const prior = pendingByScope.get(scopeKey) || Promise.resolve();
    const reset = prior.then(async () => {
      await storage.deleteScopeState(scopeKey);
      recentRawCache.delete(scopeKey);
      emitted.delete(scopeKey);
      const settings = await storage.getSettings();
      const apiKey = await storage.getApiKey(resolveApiProvider(settings));
      if (hasUsableProviderConfig(settings, apiKey)) {
        await storage
          .setAuthEntry(computeAuthCredHash(settings, apiKey), {
            status: 'verified',
            at: nowFn(),
          })
          .catch(() => {});
      }
      clearHealthyLowPrefix(scopeKey);
      telemetry.resetScope(scopeKey);
      return scope;
    });
    // Only the reset caller should receive a deletion error.
    const done = reset.catch(() => {});
    pendingByScope.set(scopeKey, done);
    pendingResets.set(scopeKey, reset);
    try {
      await reset;
    } finally {
      pendingResets.delete(scopeKey);
      if (pendingByScope.get(scopeKey) === done) pendingByScope.delete(scopeKey);
    }
    if (onManualReset) {
      try {
        await onManualReset();
      } catch {
        // Ignore hook rebind errors during manual reset
      }
    }
    await Promise.allSettled([
      storage.updateStats((st) => {
        st.manualRebaseCount += 1;
      }),
      storage.appendLog('info', 'scope.manual_reset', { v: VERSION, scopeKey }),
    ]);
    return scope;
  }

  async function getCurrentScopeSummary() {
    const scope = await resolveScopeIdentity(api);
    // A quick reopen must not display the snapshot being deleted.
    const reset = pendingResets.get(scope.scopeKey);
    if (reset) await reset.catch(() => {});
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
      lorebookPoolEntries: state.lorebookPool?.totalPoolEntries || 0,
      lorebookPoolTokens: state.lorebookPool?.totalPoolTokens || 0,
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
    handleChatOutput: (event) => {
      try {
        telemetry.signalOutput(event, 0, { trigger: 'chat_output' });
      } catch {
        // Ignore telemetry errors
      }
    },
    handleAfterRequest: (content, type) => {
      try {
        if (!type || type === 'model') {
          telemetry.signalOutput(null, 0, { trigger: 'after_request' });
        }
      } catch {
        // Ignore telemetry errors
      }
      return content;
    },
    handleScriptOutput: (content) => {
      try {
        telemetry.signalOutput(null, 600, { trigger: 'script_output' });
      } catch {
        // Ignore telemetry errors
      }
      return content;
    },
    configureTelemetry: (cfg) => telemetry.configure(cfg),
    requestFetchLogsPermission: () => telemetry.requestPermission(),
    requestDomBadgePermission: () => telemetry.requestDomPermission(),
    reconcileDomBadges: () => telemetry.reconcileDomBadges(),
    scanServerCacheNow: () => telemetry.scanNow(),
    waitForTelemetryIdle: () => telemetry.waitForIdle(),
    getTelemetryStatus: () => telemetry.getStatus(),
    disposeTelemetry: () => telemetry.dispose(),
    manualResetCurrentScope,
    getCurrentScopeSummary,
    getSettings: () => storage.getSettings(),
    async saveSettings(next) {
      const saved = await storage.saveSettings(next);
      if (!storage.getDiagnosticStatus().lastSettingsWriteFailed) {
        telemetry.configure(saved);
        if (saved.enabled !== false && saved.showResponseBadge !== false) {
          const st = telemetry.getStatus();
          if (st.domPermissionState === 'prompt') {
            void controller.requestDomBadgePermission().catch(() => {});
          }
        }
      }
      return saved;
    },
    getApiKey: (provider = 'openrouter') => storage.getApiKey(provider),
    async saveApiKey(keyVal, provider = 'openrouter') {
      const saved = await storage.setApiKey(keyVal, provider);
      recentRawCache.clear();
      const settings = await storage.getSettings();
      const credHash = computeAuthCredHash({ ...settings, apiProvider: provider }, keyVal);
      await storage.setAuthEntry(credHash, { status: 'verified', at: nowFn() }).catch(() => {});
      return saved;
    },
    getLocalStorageKind: () => storage.getLocalStorageKind(),
    getDiagnosticStatus: () => storage.getDiagnosticStatus(),
    getHookStatus: () => ({ ...hookStatus, hookOrder: order() }),
    logHook: (event, reason) =>
      storage.appendLog('warn', event, { v: VERSION, reason, hookOrder: order() }).catch(() => {}),
    getStats: () => storage.getStats(),
    resetStats: () => storage.resetStats(),
    getLogs: () => storage.getLogs(),
    uploadLogs,
    clearLogs: () => storage.clearLogs(),
    async clearAllScopes() {
      await storage.clearAllScopes();
      recentRawCache.clear();
      emitted.clear();
      clearHealthyLowPrefix();
      telemetry.resetScope();
      await storage.appendLog('warn', 'scope.clear_all', { v: VERSION });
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
        const testedCredHash = computeAuthCredHash(effectiveSettings, key);
        await storage
          .setAuthEntry(testedCredHash, { status: 'verified', at: nowFn() })
          .catch(() => {});
        await storage.updateStats((st) => {
          st.jevCalls += 1;
          st.jevInputTokens += res.usage?.inputTokens || 0;
          st.jevCostUsd += res.usage?.costUsd || 0;
          st.jevTotalLatencyMs += res.latencyMs || 0;
          st.lastResolvedModel = res.resolvedModel || st.lastResolvedModel;
        });
        if (effectiveSettings.debugLogging) {
          await storage.appendLog('info', 'connection.test_ok', {
            v: VERSION,
            provider,
            ...(customEndpoint ? { endpoint: customEndpoint } : {}),
            model: res.resolvedModel,
            latencyMs: res.latencyMs,
            costUsd: res.usage?.costUsd || 0,
          });
        }
      } else {
        if (effectiveSettings.debugLogging) {
          await storage.appendLog('error', 'connection.test_failed', {
            v: VERSION,
            provider,
            ...(customEndpoint ? { endpoint: customEndpoint } : {}),
            reason: res.reason,
            httpStatus: res.httpStatus || null,
            error: res.error,
          });
        }
      }
      return res;
    },
    async openPanel() {
      if (options.isUnloaded?.()) return;
      let seq;
      try {
        seq = ui.open();
        if (seq == null) return;
        await api?.showContainer?.('fullscreen');
        if (ui.isCurrent(seq)) await ui.render();
      } catch {
        if (seq == null || ui.isCurrent(seq)) await controller.closePanel();
      }
    },
    async closePanel() {
      ui.cancelPending();
      if (api && typeof api.hideContainer === 'function') {
        await api.hideContainer();
      }
    },
  };

  const ui = createSettingsUI(controller, options);
  return controller;
}

const DEFAULT_LATE_REBIND_DELAY_MS = 2500;
const DEFAULT_SECONDARY_REBIND_DELAY_MS = 8000;
const DEFAULT_POST_FIRST_REQ_REBIND_DELAY_MS = 30_000;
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
    const t = setTimeout(() => {
      activeTimers.delete(t);
      if (!unloaded) void fn();
    }, delayMs);
    if (t && typeof t === 'object' && typeof t.unref === 'function') {
      t.unref();
    }
    activeTimers.add(t);
  }

  const hookStatus = {
    registrationState: 'unavailable',
    rebindFailedCount: 0,
    passthroughCount: 0,
  };
  let started = false;

  async function bind(move = false) {
    if (unloaded || rebindInFlight || !controller || typeof api.addRisuReplacer !== 'function') {
      return false;
    }
    const live = hookStatus.registrationState === 'registered';
    if (live && (!move || typeof api.removeRisuReplacer !== 'function')) {
      return false;
    }
    rebindInFlight = true;
    const fn = controller.handleBeforeRequest;
    const add = async () => {
      if (unloaded || (await api.addRisuReplacer('beforeRequest', fn)) === false) return false;
      if (unloaded) {
        await api.removeRisuReplacer?.('beforeRequest', fn);
        return false;
      }
      hookStatus.registrationState = 'registered';
      if (live) rebindCount += 1;
      return true;
    };
    let reason = 'permission_denied';
    try {
      if (typeof api.requestPluginPermission === 'function') {
        if ((await api.requestPluginPermission('replacer')) === false) {
          throw new Error(reason);
        }
      }
      if (unloaded) return false;
      reason = 'registration_failed';
      if (live) {
        if ((await api.removeRisuReplacer('beforeRequest', fn)) === false) {
          throw new Error(reason);
        }
        hookStatus.registrationState = 'detached';
      }
      if (!(await add())) throw new Error(reason);
      return true;
    } catch {
      if (live) hookStatus.rebindFailedCount += 1;
      if (hookStatus.registrationState === 'detached') {
        await add().catch(() => false);
      }
      if (hookStatus.registrationState !== 'registered') {
        hookStatus.registrationState = reason;
      }
      await controller.logHook(live ? 'hook.rebind_failed' : 'hook.registration_failed', reason);
      return false;
    } finally {
      rebindInFlight = false;
    }
  }

  const rebindBeforeRequestToEnd = () => bind(true);
  const startupRebind = () => (!started ? bind(true) : false);
  const registeredHooks = {
    chatOutput: false,
    afterRequest: false,
    scriptOutput: false,
  };

  async function ensurePostHooks(replacerBound = true) {
    if (unloaded || !controller) return;
    if (replacerBound && !registeredHooks.afterRequest && typeof api.addRisuReplacer === 'function') {
      try {
        if ((await api.addRisuReplacer('afterRequest', controller.handleAfterRequest)) !== false) {
          registeredHooks.afterRequest = true;
        }
      } catch {
        // Ignore if host lacks afterRequest replacer
      }
    }
    if (
      !unloaded &&
      !registeredHooks.chatOutput &&
      (replacerBound || typeof api.requestPluginPermission !== 'function') &&
      typeof api.addRisuChatListener === 'function'
    ) {
      try {
        if ((await api.addRisuChatListener('output', controller.handleChatOutput)) !== false) {
          registeredHooks.chatOutput = true;
        }
      } catch {
        // Ignore if chat listener unavailable
      }
    }
    if (
      !unloaded &&
      !registeredHooks.chatOutput &&
      !registeredHooks.scriptOutput &&
      typeof api.addRisuScriptHandler === 'function'
    ) {
      try {
        if ((await api.addRisuScriptHandler('output', controller.handleScriptOutput)) !== false) {
          registeredHooks.scriptOutput = true;
        }
      } catch {
        // Ignore if script output handler unavailable
      }
    }
  }

  controller = createJevcacheController(api, {
    ...options,
    hookStatus,
    isUnloaded: () => unloaded,
    getHookOrder: () => (rebindCount > 0 ? `tail_rebound_${rebindCount}` : 'initial'),
    onRequestStarted: () => {
      started = true;
    },
    onManualReset: async () => {
      if (await bind(false)) await ensurePostHooks();
    },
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
  const rememberUiPart = (part) => {
    const id = typeof part === 'string' ? part : part?.id;
    if (typeof id === 'string' && id) registeredUiIds.push(id);
  };
  const openSettings = () => {
    if (unloaded) return;
    return controller.openPanel();
  };

  // Register UI parts first so sibling plugins have extra time to register beforeRequest hooks
  // before Jevcache attaches to the tail of RisuAI's beforeRequest Set.
  if (typeof api.registerSetting === 'function') {
    try {
      const id = await api.registerSetting(
        DISPLAY_NAME,
        openSettings,
        '',
        'none',
        'jevcache:settings'
      );
      rememberUiPart(id);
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
        openSettings
      );
      rememberUiPart(openBtnId);

      const resetBtnId = await api.registerButton(
        {
          name: 'Jevcache 기준점 초기화',
          icon: '↺',
          iconType: 'html',
          location: 'chat',
          id: 'jevcache-reset-chat',
        },
        async () => {
          if (unloaded) return;
          try {
            await controller.manualResetCurrentScope();
          } catch {
            if (!unloaded) await controller.logHook('scope.manual_reset_failed', 'storage_error');
          }
        }
      );
      rememberUiPart(resetBtnId);
    } catch {
      // Ignore if chat menu button registration is unavailable
    }
  }

  const bootSettings = await controller.getSettings().catch(() => null);
  if (bootSettings) {
    controller.configureTelemetry(bootSettings);
  }

  const boundReplacer = await bind(false);
  if (boundReplacer) {
    // Because RisuAI loads v3 plugins concurrently, zero-dep Jevcache often finishes booting
    // ahead of heavier prompt-formatter or memory plugins. Re-append after startup so Jevcache
    // runs LAST in `pluginV2.replacerbeforeRequest` (Set) without creating duplicate entries.
    if (rebindDelayMs > 0) {
      scheduleTimer(startupRebind, rebindDelayMs);
    }
    if (secondaryRebindDelayMs > rebindDelayMs) {
      scheduleTimer(startupRebind, secondaryRebindDelayMs);
    }
  }
  await ensurePostHooks(boundReplacer);

  void (async () => {
    if (
      !unloaded &&
      options.autoRequestFetchLogs !== false &&
      bootSettings?.enabled !== false &&
      bootSettings?.serverCacheTelemetry !== false &&
      typeof api.getFetchLogs === 'function' &&
      typeof api.requestPluginPermission === 'function'
    ) {
      await controller.requestFetchLogsPermission().catch(() => {});
    }
    if (
      !unloaded &&
      options.autoRequestDom !== false &&
      bootSettings?.enabled !== false &&
      bootSettings?.showResponseBadge !== false &&
      typeof api.getRootDocument === 'function'
    ) {
      await controller.requestDomBadgePermission().catch(() => {});
    }
  })();

  if (typeof api.onUnload === 'function') {
    await api.onUnload(async () => {
      unloaded = true;
      for (const t of activeTimers) {
        clearTimeout(t);
      }
      activeTimers.clear();
      const cleanupTasks = [controller.closePanel(), controller.disposeTelemetry()];
      if (typeof api.unregisterUIPart === 'function') {
        cleanupTasks.push(...registeredUiIds.map(async (id) => api.unregisterUIPart(id)));
      }
      if (typeof api.removeRisuReplacer === 'function') {
        cleanupTasks.push(api.removeRisuReplacer('beforeRequest', controller.handleBeforeRequest));
        if (registeredHooks.afterRequest) {
          cleanupTasks.push(api.removeRisuReplacer('afterRequest', controller.handleAfterRequest));
        }
      }
      if (registeredHooks.chatOutput && typeof api.removeRisuChatListener === 'function') {
        cleanupTasks.push(api.removeRisuChatListener('output', controller.handleChatOutput));
      }
      if (registeredHooks.scriptOutput && typeof api.removeRisuScriptHandler === 'function') {
        cleanupTasks.push(api.removeRisuScriptHandler('output', controller.handleScriptOutput));
      }
      await Promise.allSettled(cleanupTasks);
    });
  }

  controller.rebindBeforeRequestToEnd = rebindBeforeRequestToEnd;
  return controller;
}

  if (typeof initJevcachePlugin === 'function') {
    initJevcachePlugin();
  }
})();
