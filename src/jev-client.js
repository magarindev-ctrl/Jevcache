import {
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

export function buildDecisionBatchPayload(hunks, settings, threeTurnProfile = null) {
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

export function chunkHunksForJev(hunks, settings, maxBatches = 4) {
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
export function planHunkBatchesForJev(hunks, settings, threeTurnProfile = null, maxBatches = 4) {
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

export async function callJevDecisions({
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
export async function evaluateHunksWithJev({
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

export function buildTailLayoutPayload(candidateSlots, contextInfo = {}, settings = null) {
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

export function interpretTailLayoutDecision(slot, answers, index) {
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

const TAIL_REFINEMENT_PROFILES = Object.freeze([
  { previewBytes: 560, minRatio: 0.6, compactQ: false },
  { previewBytes: 300, minRatio: 0.55, compactQ: false },
  { previewBytes: 160, minRatio: 0.5, compactQ: false },
  { previewBytes: 80, minRatio: 0.45, compactQ: false },
  { previewBytes: 120, minRatio: 0.5, compactQ: true },
  { previewBytes: 64, minRatio: 0.5, compactQ: true },
]);

export function buildTailRefinementPayload(candidates, tailContext = {}, settings = null) {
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
