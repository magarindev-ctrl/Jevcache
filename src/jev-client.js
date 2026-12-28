import {
  DEFAULT_SETTINGS,
  DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS,
  OPENROUTER_DECISIONS_URL,
  TYPESAFE_SYSTEMONE_URL,
  normalizeCustomApiUrl,
  resolveApiEndpoint,
  resolveApiProvider,
  resolveModelSlug,
  utf8ByteLength,
} from './config.js';
import { redactString } from './storage.js';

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
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (s.length <= limit) return s;
  const marker = limit >= 36 ? '\n...[truncated]...\n' : '...';
  if (limit <= marker.length + 2) {
    let end = limit;
    if (end > 0 && end <= s.length) {
      const lastCode = s.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
    }
    return s.slice(0, end);
  }
  const available = limit - marker.length;
  let head =
    limit >= 120
      ? Math.max(40, Math.floor(available * 0.65))
      : Math.max(1, Math.floor(available * 0.65));
  if (head > available - 1) head = available - 1;
  if (head > 0 && head <= s.length) {
    const lastHeadCode = s.charCodeAt(head - 1);
    if (lastHeadCode >= 0xd800 && lastHeadCode <= 0xdbff) head -= 1;
  }
  const tailLen = Math.max(1, available - head);
  let tailStart = Math.max(head, s.length - tailLen);
  if (tailStart > 0 && tailStart < s.length) {
    const firstTailCode = s.charCodeAt(tailStart);
    if (firstTailCode >= 0xdc00 && firstTailCode <= 0xdfff) tailStart += 1;
  }
  return `${s.slice(0, head)}${marker}${s.slice(tailStart)}`;
}

function serializeHunkForState(hunk, previewBudget, trajectory = null, opts = null) {
  const candidatesObj = {};
  const list = Array.isArray(hunk.candidates) ? hunk.candidates : [];
  const compactCandidates = Boolean(opts?.compactCandidates);
  const dedupSameAsAfter = Boolean(opts?.dedupSameAsAfter || previewBudget < 200);
  const candBudget =
    previewBudget >= 200 && !compactCandidates
      ? Math.max(160, Math.floor(previewBudget * 0.8))
      : Math.max(48, Math.floor(previewBudget * 0.65));
  const afterStr = hunk.afterText || '';
  for (const c of list) {
    if (dedupSameAsAfter && afterStr.length > 0 && c.text === afterStr) {
      candidatesObj[c.level] = {
        chars: c.text.length,
        sameAsAfter: true,
      };
    } else {
      candidatesObj[c.level] = {
        chars: c.text.length,
        preview: truncatePreview(c.text, candBudget),
      };
    }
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

export function buildDecisionBatchPayload(hunks, settings, threeTurnProfile = null) {
  const model = resolveModelSlug(settings);
  const maxBytes = settings?.maxStateBytes || DEFAULT_SETTINGS.maxStateBytes;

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

  // Progressive degradation: keep changed text, hints and compact candidate excerpts as long as possible.
  delete state.promptStability3Turns;
  for (const h of state.hunks) {
    delete h.threeTurnHistory;
  }
  if (fits()) return payload;

  for (const h of state.hunks) {
    delete h.contextBefore;
    delete h.contextAfter;
  }
  if (fits()) return payload;

  // Stage 3: compact candidate excerpts (64 chars) + sameAsAfter dedup while retaining hints.
  for (let i = 0; i < state.hunks.length; i++) {
    const rawHunk = hunks[i];
    const sHunk = state.hunks[i];
    const list = Array.isArray(rawHunk?.candidates) ? rawHunk.candidates : [];
    const afterStr = rawHunk?.afterText || '';
    const compactCands = {};
    for (const c of list) {
      if (afterStr.length > 0 && c.text === afterStr) {
        compactCands[c.level] = { chars: c.text.length, sameAsAfter: true };
      } else {
        compactCands[c.level] = { chars: c.text.length, preview: truncatePreview(c.text, 64) };
      }
    }
    sHunk.candidates = compactCands;
  }
  if (fits()) return payload;

  // Stage 4: drop hints.
  for (const h of state.hunks) {
    delete h.hints;
  }
  if (fits()) return payload;

  // Stage 5: drop candidate previews completely.
  for (const h of state.hunks) {
    for (const c of Object.values(h.candidates)) delete c.preview;
  }
  while (!fits()) {
    if (state.hunks.length <= 1) return null;
    state.hunks.pop();
    const prefix = `h${state.hunks.length}_`;
    for (const key of Object.keys(questions)) if (key.startsWith(prefix)) delete questions[key];
  }
  return payload;
}

export function chunkHunksForJev(hunks, settings, maxBatches = 4) {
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

export async function callJevDecisions({
  apiKey,
  provider = 'openrouter',
  endpointUrl = '',
  model,
  state,
  questions,
  timeoutMs = DEFAULT_SETTINGS.timeoutMs,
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

export function interpretHunkDecision(hunk, answers, index, settings) {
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

export async function evaluateHunksWithJev({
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
      timeoutMs: settings?.timeoutMs ?? DEFAULT_SETTINGS.timeoutMs,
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

export function buildTailLayoutPayload(candidateSlots, contextInfo = {}, settings = null) {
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

export function interpretTailLayoutDecision(slot, answers, index) {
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

export async function evaluateTailLayoutWithJev({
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
    timeoutMs: settings?.timeoutMs ?? DEFAULT_SETTINGS.timeoutMs,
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

export function selectTopRefinementCandidates(candidates, limit = 8) {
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

export function buildTailRefinementPayload(candidates, tailContext = {}, settings = null) {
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

export function interpretTailRefinementDecision(candidate, answers, index) {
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

export async function evaluateTailRefinementWithJev({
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
    timeoutMs: settings?.timeoutMs ?? DEFAULT_SETTINGS.timeoutMs,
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

export async function testJevConnection({ apiKey, settings, fetchFn = null, api = null }) {
  const provider = resolveApiProvider(settings);
  const endpointUrl = resolveApiEndpoint(settings);
  const model = resolveModelSlug(settings);
  const pingLabel =
    provider === 'typesafe'
      ? 'Jevcache TypeSafe API connectivity check'
      : provider === 'custom'
        ? 'Jevcache Custom System One API connectivity check'
        : 'Jevcache OpenRouter connectivity check';
  const baseTimeout = settings?.timeoutMs || DEFAULT_SETTINGS.timeoutMs;
  const defaultTimeout =
    provider === 'custom'
      ? Math.min(15000, Math.max(5000, baseTimeout))
      : Math.min(15000, Math.max(3000, baseTimeout));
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
