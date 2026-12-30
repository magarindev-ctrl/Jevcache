import {
  VERSION,
  DISPLAY_NAME,
  RECENT_REQUEST_TTL_MS,
  LOG_UPLOAD_URL,
  LOG_UPLOAD_TIMEOUT_MS,
  AUTO_UPLOAD_PREFIX_THRESHOLD,
  AUTO_UPLOAD_CACHE_HIT_THRESHOLD,
  AUTO_UPLOAD_COOLDOWN_MS,
  AUTH_ERROR_COOLDOWN_MS,
  computeAuthCredHash,
  normalizeSettings,
  resolveApiEndpoint,
  resolveApiProvider,
  resolveModelSlug,
  estimateTokens,
  hashText,
  hasUsableProviderConfig,
} from './config.js';
import { createStorage, redactObject, redactString } from './storage.js';
import {
  evaluateHunksWithJev,
  evaluateTailLayoutWithJev,
  evaluateTailRefinementWithJev,
  testJevConnection,
} from './jev-client.js';
import {
  cloneMessages,
  hasStaleCarriedChapters,
  hasStalePreservedHiddenUsers,
  isContinueMessage,
  isJevcacheSyntheticMessage,
  isNewChatMarker,
  messageFingerprint,
  rawMessagesHash,
  resolveChatScope,
  resolveScopeIdentity,
  sealPostPreChatSystemRoles,
} from './scope.js';
import { processRequestTurn } from './rebuilder.js';
import { createCacheTelemetry } from './telemetry.js';
import { createSettingsUI } from './ui.js';

const EXPECTED_AUTO_REBASE_REASONS = new Set([
  'implicit_ttl_expired',
  'history_cutoff',
  'delta_tokens_limit',
  'delta_tokens_limit_projected',
  'saturated_hold_assembled_limit',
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

const SAFE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'DOMException',
  'AbortError',
  'TimeoutError',
  'QuotaExceededError',
  'DataCloneError',
  'InvalidStateError',
  'SecurityError',
  'NetworkError',
  'NotFoundError',
  'NotAllowedError',
  'ConstraintError',
  'TransactionInactiveError',
  'ReadOnlyError',
  'VersionError',
  'UnknownError',
]);

function classifySafeErrorName(err) {
  if (err && typeof err === 'object' && typeof err.name === 'string') {
    const name = err.name.trim();
    if (SAFE_ERROR_NAMES.has(name)) return name;
  }
  if (err instanceof Error) return 'CustomError';
  return typeof err === 'string' ? 'StringThrow' : 'NonError';
}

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

export function createJevcacheController(api, options = {}) {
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
    missHint,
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
        ...(missHint ? { missHint } : {}),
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
    let requestStage = 'settings';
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
      requestStage = 'scope';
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

      requestStage = 'load_state';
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
        requestStage = 'reentrant';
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
          if (Number.isInteger(outObs.parentAttempt) && outObs.parentAttempt !== outObs.attempt) {
            extra.reentrantDiag.parentAttempt = outObs.parentAttempt;
          }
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

      requestStage = 'process_turn';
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

      requestStage = 'save_state';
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
          const saveDiag = storage.getScopeDiagnostic?.(key);
          const stage = saveDiag?.stage ?? err?.saveStage ?? null;
          const payloadVerified =
            typeof saveDiag?.payloadVerified === 'boolean'
              ? saveDiag.payloadVerified
              : typeof err?.payloadVerified === 'boolean'
                ? err.payloadVerified
                : null;
          await storage
            .appendLog('warn', 'scope.save_failed', {
              v: VERSION,
              ...(typeof telemetry?.getRoomId === 'function' ? { room: telemetry.getRoomId(key) } : {}),
              ...(stage ? { stage } : {}),
              ...(payloadVerified !== null ? { payloadVerified } : {}),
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
      requestStage = 'stats';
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
        if (
          calls === 0 &&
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

      requestStage = 'telemetry';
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

      requestStage = 'log';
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
          errorName: classifySafeErrorName(err),
          errorStage: requestStage,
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

export async function initJevcachePlugin(options = {}) {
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
