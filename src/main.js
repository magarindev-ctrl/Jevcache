import {
  VERSION,
  DISPLAY_NAME,
  RECENT_REQUEST_TTL_MS,
  normalizeSettings,
  resolveApiEndpoint,
  resolveApiProvider,
  resolveModelSlug,
  estimateTokens,
} from './config.js';
import { createStorage, redactString } from './storage.js';
import {
  evaluateHunksWithJev,
  evaluateTailLayoutWithJev,
  evaluateTailRefinementWithJev,
  testJevConnection,
} from './jev-client.js';
import {
  DELTA_MSG_NAME,
  CONTINUE_SENTINEL,
  cloneMessages,
  rawMessagesHash,
  resolveChatScope,
} from './scope.js';
import { processRequestTurn } from './rebuilder.js';
import { createSettingsUI } from './ui.js';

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

export function createJevcacheController(api, options = {}) {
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
  const inFlightByCacheKey = new Map();
  const lastCommittedSeqByScope = new Map();
  const knownScopeLiveIds = new Map();
  const knownScopeTurnFps = new Map();
  let admissionChain = Promise.resolve();
  let nextArrivalSeq = 0;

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
      (Array.isArray(msg.content) && msg.content.length > 0) ||
      (Array.isArray(msg.parts) && msg.parts.length > 0)
    );
  }

  function extractIncomingChatTurns(msgs) {
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    let startIdx = -1;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      if (
        m.memo === 'NewChat' ||
        (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')
      ) {
        startIdx = i + 1;
      }
    }
    const turns = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      if (m.name === DELTA_MSG_NAME) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
      const hasMemo = typeof m.memo === 'string' && m.memo.trim().length > 0;
      const isChatTurn = (startIdx >= 0 && i >= startIdx) || m.removable === true || hasMemo;
      if (!isChatTurn) continue;
      const txt = extractMessageTextForScope(m);
      if (txt === CONTINUE_SENTINEL) continue;
      if (!txt && !hasUsableStructuredPayload(m)) continue;
      turns.push({
        fp: txt ? `${m.role}\0${txt}` : '',
        role: m.role,
        removable: m.removable === true,
        hasMemo,
        textlessStructured: !txt && hasUsableStructuredPayload(m),
      });
    }
    return turns;
  }

  function extractStrictChatTurnFps(turns) {
    return turns
      .filter((t) => t.fp && (t.removable || t.role === 'assistant' || t.hasMemo))
      .map((t) => t.fp);
  }

  function extractIncomingChatTurnFps(msgs) {
    return extractStrictChatTurnFps(extractIncomingChatTurns(msgs));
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
    const liveIds = scope.liveChatMessageIds;
    const storeFps = scope.chatMeta?.storeTurnFingerprints;
    // Exclude non-removable user prompt/post cards so shared preset instructions never masquerade as
    // chat ownership evidence across independent chats (H6-R10).
    const strictTurnFps = extractStrictChatTurnFps(incomingTurns);

    // 1. Switch into an empty chat while carrying existing multi-turn conversation history (H6-R7).
    if (scope.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      const hasAssistantTurn = incomingTurns.some((t) => t.role === 'assistant');
      const removableCount = incomingTurns.filter((t) => t.removable).length;
      if (hasAssistantTurn || removableCount >= 2 || explicitMemos.length >= 2) {
        return true;
      }
    }

    // 2. Explicit memo divergence check (covers both disjoint and forked chats sharing early IDs, H6-R5 & H6-R6).
    if (explicitMemos.length > 0) {
      const missingMemos =
        liveIds && liveIds.size > 0
          ? explicitMemos.filter((id) => !liveIds.has(id))
          : scope.chatMeta && scope.chatMeta.storeMessageCount === 0
            ? explicitMemos
            : [];
      if (missingMemos.length > 0) {
        for (const [otherKey, otherIds] of knownScopeLiveIds.entries()) {
          if (otherKey === scope.scopeKey) continue;
          if (missingMemos.some((id) => otherIds.has(id))) {
            return true;
          }
        }
      }
    }

    // 3. Marker-stripped / actual chat-turn correspondence check across known scopes (H6-R7, H6-R10).
    if (strictTurnFps.length > 0) {
      const missingFps =
        storeFps && storeFps.size > 0
          ? strictTurnFps.filter((fp) => !storeFps.has(fp))
          : scope.chatMeta && scope.chatMeta.storeMessageCount === 0
            ? strictTurnFps
            : [];
      if (missingFps.length > 0) {
        for (const [otherKey, otherFps] of knownScopeTurnFps.entries()) {
          if (otherKey === scope.scopeKey) continue;
          if (missingFps.some((fp) => otherFps.has(fp))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function hasColdStartScopeMismatch(explicitMemos, incomingTurns, scope) {
    if (!scope?.scopeKey || !scope.chatMeta) return false;
    const hasAssistantTurn = incomingTurns.some((t) => t.role === 'assistant');
    if (!hasAssistantTurn || scope.chatMeta.activeMessageCount < 2) return false;

    // Cold-start explicit memo validation: in a multi-turn request with canonical IDs, prior turns
    // before the active user must exist in the resolved live chat, and an unknown active memo must
    // not replace an established chat's live active turn (H6-R8).
    if (explicitMemos.length >= 2 && scope.liveChatMessageIds && scope.liveChatMessageIds.size > 0) {
      const nonFinalMissing = explicitMemos.slice(0, -1).filter((id) => !scope.liveChatMessageIds.has(id));
      if (nonFinalMissing.length > 0) return true;
      const currActive = explicitMemos[explicitMemos.length - 1];
      if (
        currActive &&
        !scope.liveChatMessageIds.has(currActive) &&
        scope.chatMeta.lastActiveUserChatId &&
        !explicitMemos.includes(scope.chatMeta.lastActiveUserChatId)
      ) {
        return true;
      }
    }

    // Cold-start marker-stripped / structured validation: prior actual chat turns must correspond to
    // the resolved live chat's stored messages (H6-R8, H6-R9).
    const storeFps = scope.chatMeta.storeTurnFingerprints;
    if (explicitMemos.length === 0 && storeFps && storeFps.size > 0) {
      const strictTurns = incomingTurns.filter((t) => t.removable || t.role === 'assistant');
      const strictFps = strictTurns.filter((t) => t.fp).map((t) => t.fp);
      if (strictFps.length > 0) {
        const nonFinalMissing = strictTurns
          .slice(0, -1)
          .filter((t) => t.fp && !storeFps.has(t.fp));
        if (nonFinalMissing.length > 0) return true;
        if (!strictFps.some((fp) => storeFps.has(fp))) return true;
        const currActiveFp = strictFps[strictFps.length - 1];
        const liveLastUserFp = scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '';
        if (currActiveFp && !storeFps.has(currActiveFp) && liveLastUserFp && !strictFps.includes(liveLastUserFp)) {
          return true;
        }
      } else if (strictTurns.some((t) => t.textlessStructured)) {
        // Conservative correspondence when structured turns carry no usable text against a text-populated chat (H6-R9).
        return true;
      }
    }
    return false;
  }

  function hasPersistedScopeMismatch(explicitMemos, incomingTurns, scope, prevScopeState) {
    if (!scope?.scopeKey) return false;
    if (!prevScopeState?.lastRawMessages) {
      return hasColdStartScopeMismatch(explicitMemos, incomingTurns, scope);
    }

    // 1. Persisted explicit memo divergence (catches forked chats even if the source chat was never observed earlier, H6-R6).
    if (explicitMemos.length > 0 && scope.liveChatMessageIds && scope.liveChatMessageIds.size > 0) {
      const missingMemos = explicitMemos.filter((id) => !scope.liveChatMessageIds.has(id));
      if (missingMemos.length > 0) {
        const prevMemos = extractExplicitChatMemos(prevScopeState.lastRawMessages);
        if (prevMemos.length > 0 && prevMemos.some((id) => scope.liveChatMessageIds.has(id))) {
          const prevSet = new Set(prevMemos);
          const nonFinalMissing = explicitMemos.slice(0, -1).filter((id) => !scope.liveChatMessageIds.has(id));
          if (nonFinalMissing.length > 0) return true;
          if (!explicitMemos.some((id) => prevSet.has(id))) return true;
          const prevActive = prevMemos[prevMemos.length - 1];
          const currActive = explicitMemos[explicitMemos.length - 1];
          if (
            prevActive &&
            currActive &&
            !scope.liveChatMessageIds.has(currActive) &&
            !explicitMemos.includes(prevActive)
          ) {
            return true;
          }
        }
      }
    }

    // 2. Persisted marker-stripped turn content divergence (H6-R7, H6-R9), excluding non-removable depth/post user cards.
    const storeFps = scope.chatMeta?.storeTurnFingerprints;
    const strictTurns = incomingTurns.filter((t) => t.removable || t.role === 'assistant');
    const strictFps = strictTurns.filter((t) => t.fp).map((t) => t.fp);
    if (explicitMemos.length === 0 && storeFps && storeFps.size > 0) {
      const prevFps = extractIncomingChatTurnFps(prevScopeState.lastRawMessages);
      if (prevFps.length > 0 && prevFps.some((fp) => storeFps.has(fp))) {
        if (strictFps.length > 0) {
          if (!strictFps.some((fp) => storeFps.has(fp))) return true;
          const prevSet = new Set(prevFps);
          const strictNonFinalMissing = strictTurns
            .slice(0, -1)
            .filter((t) => t.fp && !storeFps.has(t.fp) && !prevSet.has(t.fp));
          if (strictNonFinalMissing.length > 0) return true;
        } else if (strictTurns.some((t) => t.textlessStructured)) {
          return true;
        }
      }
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
      settings.maxJevCallsPerTurn || 3,
      settings.maxChangeRatio ?? 0.3,
      settings.maxDeltaTokens ?? 16000,
      settings.maxFrozenTurns ?? 12,
      settings.implicitTtlSeconds ?? 600,
    ].join(':');
  }

  function enqueueAdmission(fn) {
    const p = admissionChain.then(fn, fn);
    admissionChain = p.catch(() => {});
    return p;
  }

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
      knownScopeLiveIds.clear();
      knownScopeTurnFps.clear();
      return;
    }
    knownScopeLiveIds.delete(scopeKey);
    knownScopeTurnFps.delete(scopeKey);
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
    // Only optimize RisuAI main model requests; pass through submodel/memory/emotion/translate/otherAx.
    if (modelMode && modelMode !== 'model') {
      return messages;
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

    const nowMs = nowFn();
    // Capture arrival sequence, generation snapshot, and start chat-scope lookup IMMEDIATELY upon
    // hook invocation (before awaiting admission order) so switching chats while an earlier lookup
    // is delayed can never bind a request to the wrong chat (H6-R1..R3, H6-R5).
    const arrivalSeq = ++nextArrivalSeq;
    const arrivalGenSnap = storage.captureGenerationSnapshot();
    const settingsPromise = storage.getSettings();
    const scopePromise = settingsPromise.then((s) =>
      s && s.enabled ? resolveChatScope(api, messages, s) : null
    );
    // Attach no-op rejection handlers so queued requests never emit UnhandledPromiseRejection before awaiting.
    settingsPromise.catch(() => {});
    scopePromise.catch(() => {});
    const explicitMemos = extractExplicitChatMemos(messages);
    const incomingTurns = extractIncomingChatTurns(messages);
    const incomingStrictTurnFps = extractStrictChatTurnFps(incomingTurns);

    try {
      const admitted = await enqueueAdmission(async () => {
        const settings = await settingsPromise;
        if (!settings.enabled) {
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
        if (storage.isGenerationStale(scope.scopeKey, entryGen)) {
          return { passthrough: true };
        }
        const rawHash = rawMessagesHash(messages);
        const cacheKey = `${scope.scopeKey}:${buildSettingsCacheSig(settings, providerSig)}:${rawHash}`;

        pruneRecentCache(nowFn());
        const recent = recentRawCache.get(cacheKey);
        if (
          recent &&
          nowFn() - recent.at <= RECENT_REQUEST_TTL_MS &&
          !storage.isGenerationStale(scope.scopeKey, recent.gen)
        ) {
          return { cachedMessages: cloneMessages(recent.messages) };
        }

        const existingInFlight = inFlightByCacheKey.get(cacheKey);
        if (existingInFlight && !storage.isGenerationStale(scope.scopeKey, existingInFlight.gen)) {
          return { sharedPromise: existingInFlight.promise };
        }

        const workPromise = enqueueScopeTask(scope.scopeKey, async () => {
          // Reject stale queued requests BEFORE reading state or calling Jev (H6-R1, H6-R3).
          if (storage.isGenerationStale(scope.scopeKey, entryGen)) {
            return cloneMessages(messages);
          }
          const lastSeq = lastCommittedSeqByScope.get(scope.scopeKey) || 0;
          if (arrivalSeq < lastSeq) {
            return cloneMessages(messages);
          }

          const execNowMs = nowFn();
          pruneRecentCache(execNowMs);
          const queuedHit = recentRawCache.get(cacheKey);
          if (
            queuedHit &&
            execNowMs - queuedHit.at <= RECENT_REQUEST_TTL_MS &&
            !storage.isGenerationStale(scope.scopeKey, queuedHit.gen)
          ) {
            return cloneMessages(queuedHit.messages);
          }

          const [prevScopeState, apiKey] = await Promise.all([
            storage.getScopeState(scope.scopeKey),
            storage.getApiKey(provider),
          ]);
          // Re-verify generation after waiting on storage reset barriers (H6-R2), and guard against
          // cross-chat scope mismatch against persisted canonical memos/turns (H6-R5..R7).
          if (
            storage.isGenerationStale(scope.scopeKey, entryGen) ||
            hasPersistedScopeMismatch(explicitMemos, incomingTurns, scope, prevScopeState)
          ) {
            return cloneMessages(messages);
          }
          recordKnownScopeSnapshot(scope, explicitMemos, incomingStrictTurnFps);

          const result = await processRequestTurn({
            scopeKey: scope.scopeKey,
            currRawMessages: messages,
            prevScopeState,
            chatMessageIds: scope.chatMessageIds,
            liveChatMessageIds: scope.liveChatMessageIds,
            chatMeta: scope.chatMeta,
            lorebookHints: scope.lorebookHints,
            settings,
            apiKey,
            nowMs: execNowMs,
            evaluateJevFn: ({ hunks, apiKey: key, settings: cfg, threeTurnProfile, maxBatches }) =>
              evaluateHunksWithJev({
                hunks,
                apiKey: key,
                settings: cfg,
                threeTurnProfile,
                maxBatches,
                fetchFn,
                api,
              }),
            evaluateTailLayoutFn: ({ candidateSlots, contextInfo, apiKey: key, settings: cfg }) =>
              evaluateTailLayoutWithJev({
                candidateSlots,
                contextInfo,
                apiKey: key,
                settings: cfg,
                fetchFn,
                api,
              }),
            evaluateTailRefinementFn: ({ candidates, tailContext, apiKey: key, settings: cfg }) =>
              evaluateTailRefinementWithJev({
                candidates,
                tailContext,
                apiKey: key,
                settings: cfg,
                fetchFn,
                api,
              }),
          });

          const isStale =
            storage.isGenerationStale(scope.scopeKey, entryGen) ||
            arrivalSeq < (lastCommittedSeqByScope.get(scope.scopeKey) || 0);
          if (result.nextScopeState && !isStale) {
            const saved = await storage.saveScopeState(scope.scopeKey, result.nextScopeState, entryGen);
            if (saved) {
              lastCommittedSeqByScope.set(
                scope.scopeKey,
                Math.max(lastCommittedSeqByScope.get(scope.scopeKey) || 0, arrivalSeq)
              );
            }
          }

          if (!isStale && !storage.isGenerationStale(scope.scopeKey, entryGen)) {
            recentRawCache.set(cacheKey, {
              at: execNowMs,
              gen: entryGen,
              messages: cloneMessages(result.messages),
            });
          }

          // Update usage.cost and cache stats
          await storage.updateStats((st) => {
            st.totalRequests += 1;
            if (
              result.outcome === 'fast_path' ||
              result.outcome === 'fast_path_replay' ||
              (result.outcome === 'continue_transient' && result.prefixPreserved)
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
            if (result.jevResult) {
              if (result.jevResult.ok) {
                st.jevCalls += result.jevResult.callCount || 1;
                st.jevInputTokens += result.jevResult.usage?.inputTokens || 0;
                st.jevCostUsd += result.jevResult.usage?.costUsd || 0;
                st.jevTotalLatencyMs += result.jevResult.latencyMs || 0;
                if (result.jevResult.resolvedModel) {
                  st.lastResolvedModel = result.jevResult.resolvedModel;
                }
              } else {
                st.jevErrors += 1;
              }
            }
          });

          if (settings.debugLogging) {
            const severity = result.outcome === 'fail_open' ? 'warn' : 'info';
            const diagPayload = {
              ...(result.diag || {}),
              ...(getHookOrder ? { hookOrder: getHookOrder() } : {}),
              rawShape: summarizeMessageShape(messages),
              outShape: summarizeMessageShape(result.messages),
            };
            await storage.appendLog(severity, `request.${result.outcome}`, {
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
          }

          if (onRequestCompleted) {
            try {
              onRequestCompleted();
            } catch {
              // Ignore post-request hook scheduling errors
            }
          }

          return result.messages;
        });

        const inFlightEntry = { promise: workPromise, gen: entryGen, scopeKey: scope.scopeKey };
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
        await storage.appendLog('error', 'request.unhandled_fail_open', {
          error: redactString(err?.message || String(err)),
        });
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
    await storage.updateStats((st) => {
      st.manualRebaseCount += 1;
    });
    await storage.appendLog('info', 'scope.manual_reset', { scopeKey: scope.scopeKey });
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
      const saved = await storage.saveSettings(next);
      invalidateScopeCaches(null);
      return saved;
    },
    getApiKey: (provider = 'openrouter') => storage.getApiKey(provider),
    saveApiKey: (key, provider = 'openrouter') => storage.setApiKey(key, provider),
    getLocalStorageKind: () => storage.getLocalStorageKind(),
    getStats: () => storage.getStats(),
    resetStats: () => storage.resetStats(),
    getLogs: () => storage.getLogs(),
    clearLogs: () => storage.clearLogs(),
    async clearAllScopes() {
      storage.bumpGlobalGeneration();
      invalidateScopeCaches(null);
      await storage.clearAllScopes();
      await storage.appendLog('warn', 'scope.clear_all', {});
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
        await storage.updateStats((st) => {
          st.jevCalls += 1;
          st.jevInputTokens += res.usage?.inputTokens || 0;
          st.jevCostUsd += res.usage?.costUsd || 0;
          st.jevTotalLatencyMs += res.latencyMs || 0;
          st.lastResolvedModel = res.resolvedModel || st.lastResolvedModel;
        });
        await storage.appendLog('info', 'connection.test_ok', {
          provider,
          ...(customEndpoint ? { endpoint: customEndpoint } : {}),
          model: res.resolvedModel,
          latencyMs: res.latencyMs,
          costUsd: res.usage?.costUsd || 0,
        });
      } else {
        await storage.appendLog('error', 'connection.test_failed', {
          provider,
          ...(customEndpoint ? { endpoint: customEndpoint } : {}),
          reason: res.reason,
          httpStatus: res.httpStatus || null,
          error: res.error,
        });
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
