import { hashText } from './config.js';
import { messageFingerprint } from './scope.js';
import { extractPrefixZone } from './diff.js';

export const MAX_TURN_HISTORY = 3;
export const BLUEPRINT_VERSION = 3;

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
export function computeSlotKey(hunk) {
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
export function createTurnHistoryEntry({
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

export function nextTurnSeq(prevHistory) {
  if (!Array.isArray(prevHistory) || prevHistory.length === 0) return 1;
  const last = prevHistory[prevHistory.length - 1];
  return Math.max(prevHistory.length, Number(last?.turnSeq || 0)) + 1;
}

/**
 * Append a new turn entry to the rolling 3-turn history ring buffer.
 */
export function appendTurnHistory(prevHistory, entry) {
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
export function buildThreeTurnProfile({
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

export function createEmptyBlueprint(epochId) {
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
export function matchHunksAgainstBlueprint(hunks, blueprint, settings) {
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
export function updateBlueprint({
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
