import {
  OPENROUTER_DECISIONS_URL,
  resolveModelSlug,
  utf8ByteLength,
} from './config.js';
import { redactString } from './storage.js';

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

function truncatePreview(text, maxChars) {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= maxChars) return s;
  const head = Math.max(40, Math.floor(maxChars * 0.65));
  const tail = Math.max(20, maxChars - head - 18);
  return `${s.slice(0, head)}\n...[truncated]...\n${s.slice(-tail)}`;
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

export function buildDecisionBatchPayload(hunks, settings, threeTurnProfile = null) {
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
      task: 'Optimize RisuAI prompt caching by analyzing the 3-turn prompt stability profile and judging prefix diffs to pick optimal reusable slot rules and self-contained boundary blocks.',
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
        instructions: `Using state.promptStability3Turns and state.hunks[${i}].threeTurnHistory (when present), for hunk "${h.id}" (role=${h.role}, changeKind=${h.changeKind}), should we freeze the prefix and relocate this change to the tail, ignore it as trivial noise, or rebase/reset the cache?`,
        criteria: ACTION_CRITERIA,
      };

      const cands = Array.isArray(h.candidates) ? h.candidates : [];
      if (cands.length > 1 && h.changeKind !== 'removed') {
        const boundaryCriteria = {};
        for (const c of cands) {
          boundaryCriteria[c.level] = c.description || `Candidate boundary ${c.level} (${c.text.length} chars)`;
        }
        questions[`${prefix}_boundary`] = {
          type: 'choice',
          instructions: `For hunk "${h.id}", choose the smallest candidate boundary in state.hunks[${i}].candidates that remains completely self-contained and understandable when relocated to a tail reference block. Strongly prefer compact blocks (L0_line / L1_paragraph / L2_section) to avoid wasting delta tokens.`,
          criteria: boundaryCriteria,
        };
      }

      questions[`${prefix}_source`] = {
        type: 'choice',
        instructions: `For hunk "${h.id}", what kind of prompt source did this changed content originate from?`,
        criteria: SOURCE_CRITERIA,
      };

      questions[`${prefix}_contradiction`] = {
        type: 'noul',
        instructions: `For hunk "${h.id}", would keeping state.hunks[${i}].before frozen in the earlier prefix while appending state.hunks[${i}].after at the end cause severe model confusion?`,
        criteria: CONTRADICTION_CRITERIA,
      };

      questions[`${prefix}_priority`] = {
        type: 'score',
        instructions: `For hunk "${h.id}", how critical is this changed block for generating the immediate next reply?`,
        criteria: PRIORITY_CRITERIA,
      };
    }

    const totalBytes = utf8ByteLength(JSON.stringify({ model, state, questions }));
    if (totalBytes <= maxBytes || previewBudget <= 120) {
      break;
    }
    previewBudget = Math.max(120, Math.floor(previewBudget * 0.55));
  }

  return { model, state, questions };
}

export function chunkHunksForJev(hunks, settings) {
  const list = Array.isArray(hunks) ? hunks : [];
  if (list.length === 0) return [];
  const batchSize = Math.max(1, settings?.maxHunksPerBatch || 8);
  const batches = [];
  for (let i = 0; i < list.length; i += batchSize) {
    batches.push(list.slice(i, i + batchSize));
  }
  // Cap at 4 batches (up to 32 hunks with default batchSize=8) to guarantee bounded latency/cost.
  return batches.slice(0, 4);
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
  model,
  state,
  questions,
  timeoutMs = 4000,
  fetchFn = null,
  api = null,
}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    return { ok: false, reason: 'missing_api_key', error: 'OpenRouter API 키가 등록되지 않았습니다.', latencyMs: 0 };
  }

  const fetcher = fetchFn || getDefaultFetch(api);
  if (!fetcher) {
    return { ok: false, reason: 'fetch_unavailable', error: '네트워크 fetch 함수를 찾을 수 없습니다.', latencyMs: 0 };
  }

  const startedAt = Date.now();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  let timedOut = false;

  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }, timeoutMs);
  }

  try {
    const response = await fetcher(OPENROUTER_DECISIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/magarindev-ctrl/Jevcache',
        'X-Title': 'Jevcache',
      },
      body: JSON.stringify({ model, state, questions }),
      ...(controller ? { signal: controller.signal } : {}),
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const status = Number(response?.status || 0);
    let data = null;
    let rawText = '';

    if (typeof response?.text === 'function') {
      rawText = await response.text();
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
    } else if (typeof response?.json === 'function') {
      data = await response.json();
    }

    if (!response?.ok) {
      const apiMsg =
        data?.error?.message ||
        (typeof data?.error === 'string' ? data.error : '') ||
        rawText.slice(0, 200) ||
        `HTTP ${status}`;
      return {
        ok: false,
        reason: status === 401 || status === 403 ? 'auth_error' : status === 429 ? 'rate_limited' : 'http_error',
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
        error: 'OpenRouter Decisions 응답에 answers 필드가 없습니다.',
        latencyMs,
      };
    }

    const usage = data.usage && typeof data.usage === 'object' ? data.usage : {};
    const inputTokens = Number.isFinite(Number(usage.input_tokens)) ? Math.max(0, Math.trunc(Number(usage.input_tokens))) : 0;
    const outputTokens = Number.isFinite(Number(usage.output_tokens)) ? Math.max(0, Math.trunc(Number(usage.output_tokens))) : 0;
    const rawCost = Number(usage.cost);
    const costUsd = Number.isFinite(rawCost) && rawCost >= 0
      ? rawCost
      : inputTokens * JEV_INPUT_PRICE_PER_TOKEN;

    return {
      ok: true,
      id: data.id || null,
      resolvedModel: String(data.model || model),
      provider: data.provider || 'TypeSafe',
      answers: data.answers,
      usage: {
        inputTokens,
        outputTokens,
        costUsd,
        costEstimated: !(Number.isFinite(rawCost) && rawCost >= 0),
      },
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const isAbort = timedOut || err?.name === 'AbortError';
    return {
      ok: false,
      reason: isAbort ? 'timeout' : 'network_error',
      error: redactString(isAbort ? `Jev 요청 시간 초과 (${timeoutMs}ms)` : err?.message || String(err)),
      latencyMs,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function promoteBoundaryLevel(level, availableLevels) {
  const idx = BOUNDARY_ORDER.indexOf(level);
  if (idx < 0) return availableLevels[0] || level;
  for (let i = idx + 1; i < BOUNDARY_ORDER.length; i++) {
    if (availableLevels.includes(BOUNDARY_ORDER[i])) {
      return BOUNDARY_ORDER[i];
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
    action = (hunk.prefixShare || 0) >= maxChangeRatio * 0.7 ? 'rebase_reset' : 'relocate_to_tail';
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
    const promoted = promoteBoundaryLevel(boundaryLevel, availableLevels);
    if (promoted !== boundaryLevel) {
      boundaryLevel = promoted;
      lowBoundaryConfidencePromoted = true;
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

export async function evaluateHunksWithJev({
  hunks,
  apiKey,
  settings,
  threeTurnProfile = null,
  fetchFn = null,
  api = null,
}) {
  const batches = chunkHunksForJev(hunks, settings);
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

  const results = await Promise.all(
    batches.map((batch) => {
      const payload = buildDecisionBatchPayload(batch, settings, threeTurnProfile);
      return callJevDecisions({
        apiKey,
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
  let maxLatencyMs = 0;
  let resolvedModel = resolveModelSlug(settings);

  for (const { batch, res } of results) {
    maxLatencyMs = Math.max(maxLatencyMs, res.latencyMs || 0);
    if (!res.ok) {
      return {
        ok: false,
        reason: res.reason,
        httpStatus: res.httpStatus || null,
        error: res.error,
        latencyMs: maxLatencyMs,
        callCount: results.length,
      };
    }
    resolvedModel = res.resolvedModel || resolvedModel;
    totalInputTokens += res.usage?.inputTokens || 0;
    totalOutputTokens += res.usage?.outputTokens || 0;
    totalCostUsd += res.usage?.costUsd || 0;

    for (let i = 0; i < batch.length; i++) {
      decisions.push(interpretHunkDecision(batch[i], res.answers, i, settings));
    }
  }

  return {
    ok: true,
    decisions,
    resolvedModel,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      costUsd: totalCostUsd,
    },
    latencyMs: maxLatencyMs,
    callCount: results.length,
  };
}

export async function testJevConnection({ apiKey, settings, fetchFn = null, api = null }) {
  const model = resolveModelSlug(settings);
  return callJevDecisions({
    apiKey,
    model,
    state: { ping: 'Jevcache OpenRouter connectivity check', status: 'ok' },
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
    timeoutMs: Math.min(8000, Math.max(3000, settings?.timeoutMs || 4000)),
    fetchFn,
    api,
  });
}
