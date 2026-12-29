export const VERSION = '0.7.28';
export const PLUGIN_NAME = 'jevcache';
export const DISPLAY_NAME = 'Jevcache';

export const API_PROVIDERS = Object.freeze(['openrouter', 'typesafe', 'custom']);
export const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
export const TYPESAFE_SYSTEMONE_URL = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_OPENROUTER_MODEL = '~typesafe/jev-latest';
export const DEFAULT_TYPESAFE_MODEL = 'jev-latest';
export const DEFAULT_JEV_MODEL = DEFAULT_OPENROUTER_MODEL;
export const LEDGER_VERSION = 1;

export const CUSTOM_PROVIDER_PRESETS = Object.freeze([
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

export const STORAGE_KEYS = Object.freeze({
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

export const MAX_SCOPES = 30;
export const MAX_LOG_ENTRIES = 80;
export const LOG_UPLOAD_URL = 'https://jevcache-log-worker.magarin1518.workers.dev/v1/logs';
export const LOG_UPLOAD_TIMEOUT_MS = 10_000;
export const AUTO_UPLOAD_PREFIX_THRESHOLD = 80;
export const AUTO_UPLOAD_CACHE_HIT_THRESHOLD = 60;
export const AUTO_UPLOAD_COOLDOWN_MS = 60_000;
export const AUTH_ERROR_COOLDOWN_MS = 5 * 60_000;
export const RECENT_REQUEST_TTL_MS = 30_000;

export const INSERT_POSITIONS = Object.freeze([
  'before_last_user',
  'after_last_user',
  'append_last_user',
]);

export const PRECHAT_PROMOTION_MODES = Object.freeze([
  'smart',
  'all_prechat',
  'off',
]);

export const DELTA_TAGS = Object.freeze({
  envelope: 'turn_context_updates',
  entry: 'update_entry',
  retained: 'retained_references',
});

export const ACTIVE_LOREBOOK_MSG_NAME = '__jevcache_active_lorebook__';
export const LOREBOOK_POOL_MSG_NAME = '__jevcache_lorebook_pool__';
export const LOREBOOK_ISOLATION_VERSION = 4;
export const HISTORY_CUTOFF_KEEP_RATIO = 0.2;
export const HISTORY_CUTOFF_MIN_KEEP_MESSAGES = 8;
export const HISTORY_CUTOFF_MIN_KEEP_MIN = 6;
export const HISTORY_CUTOFF_MIN_KEEP_MAX = 100;
// Keep trailing un-frozen postMessages safely beneath the 2,049-token implicit cache deadzone
// (leaving ~550 tokens of tokenizer-variance safety margin).
export const DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS = 1500;

export const LOREBOOK_TAGS = Object.freeze({
  activeEnvelope: 'active_lorebook_context',
  activeEntry: 'active_lorebook',
  activeRef: 'active_lorebook_ref',
  poolEnvelope: 'lorebook_reference_pool',
  poolEntry: 'pool_entry',
});

export const SOURCE_CATEGORY_LABELS = Object.freeze({
  lorebook: '로어북',
  status_tracker: '상태창',
  memory_summary: '기억·요약',
  system_directive: '시스템 지침',
  persona_character: '캐릭터·페르소나',
  chat_correction: '과거 대화 보정',
  other_dynamic: '동적 자료',
});

export const DEFAULT_SETTINGS = Object.freeze({
  settingsVersion: 4,
  enabled: true,
  historyCutoffEnabled: true,
  historyCutoffMinKeepMessages: HISTORY_CUTOFF_MIN_KEEP_MESSAGES,
  apiProvider: 'openrouter',
  model: DEFAULT_JEV_MODEL,
  pinnedModel: '',
  customApiUrl: '',
  customModel: '',
  timeoutMs: 10000,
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
export const RECOMMENDED_300K_SETTINGS = Object.freeze({
  timeoutMs: 10000,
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
  if (value == null || (typeof value === 'string' && value.trim() === '')) {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.trunc(clamped) : clamped;
}

export function normalizeCustomApiUrl(rawUrl) {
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

export function resolveApiProvider(settings) {
  if (settings?.apiProvider === 'typesafe') return 'typesafe';
  if (settings?.apiProvider === 'custom') return 'custom';
  return 'openrouter';
}

export function getDefaultModelForProvider(provider) {
  if (provider === 'typesafe') return DEFAULT_TYPESAFE_MODEL;
  if (provider === 'custom') return '';
  return DEFAULT_OPENROUTER_MODEL;
}

export function resolveApiEndpoint(settings) {
  const provider = resolveApiProvider(settings);
  if (provider === 'typesafe') return TYPESAFE_SYSTEMONE_URL;
  if (provider === 'custom') return normalizeCustomApiUrl(settings?.customApiUrl);
  return OPENROUTER_DECISIONS_URL;
}

export function normalizeSettings(raw) {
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
  const rawTimeout =
    input.timeoutMs == null || input.timeoutMs === '' ? undefined : input.timeoutMs;
  const legacyTimeoutMigrated =
    version < 4 && Number(rawTimeout) === 4000
      ? DEFAULT_SETTINGS.timeoutMs
      : rawTimeout;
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
    timeoutMs: clampNumber(legacyTimeoutMigrated, DEFAULT_SETTINGS.timeoutMs, 1000, 30000, true),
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

export function resolveModelSlug(settings) {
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

export function hasUsableProviderConfig(settings, apiKey) {
  const provider = resolveApiProvider(settings);
  if (provider === 'custom') {
    return Boolean(resolveApiEndpoint(settings) && resolveModelSlug(settings));
  }
  return Boolean(typeof apiKey === 'string' && apiKey.trim());
}

export function computeAuthCredHash(settings, apiKey) {
  const provider = resolveApiProvider(settings);
  const endpoint = resolveApiEndpoint(settings);
  const model = resolveModelSlug(settings);
  return hashText([provider, endpoint, model, String(apiKey || '').trim()]);
}

/**
 * Fast deterministic 64-bit hex hash (dual FNV-1a) for synchronous prefix/segment comparison.
 */
export function hashText(input) {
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
export function estimateTokens(text) {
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

export function utf8ByteLength(text) {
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
