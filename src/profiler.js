import { hashText } from './config.js';
import { messageFingerprint } from './scope.js';
import { extractPrefixZone } from './diff.js';

export const MAX_TURN_HISTORY = 3;
export const BLUEPRINT_VERSION = 1;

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
export function computeSlotKey(hunk) {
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
export function createTurnHistoryEntry({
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
 */
export function matchHunksAgainstBlueprint(hunks, blueprint, settings) {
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
  const slotKeyCounts = new Map();
  for (let i = 0; i < list.length; i++) {
    const sk = computeSlotKey(list[i]);
    slotKeyCounts.set(sk, (slotKeyCounts.get(sk) || 0) + 1);
  }

  for (let i = 0; i < list.length; i++) {
    const hunk = list[i];
    const slotKey = computeSlotKey(hunk);
    const rule = blueprint.slots[slotKey];

    const hunkIsRemoved = hunk.changeKind === 'removed';
    if (
      !rule ||
      rule.action === 'rebase_reset' ||
      (rule.isRemoved !== undefined && Boolean(rule.isRemoved) !== hunkIsRemoved) ||
      (rule.isRemoved === undefined && rule.action === 'ignore_keep_frozen' && !hunkIsRemoved) ||
      (rule.action === 'ignore_keep_frozen' && (slotKeyCounts.get(slotKey) || 0) > 1) ||
      (rule.action === 'ignore_keep_frozen' &&
        Boolean(blueprint.invalidatedSlots?.[slotKey]?.blockIgnoreReuse))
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
    const sizeExploded =
      deltaChars > baselineChars * 4 &&
      ((hunk.prefixShare || 0) >= maxChangeRatio * 0.45 ||
        (rule.action === 'ignore_keep_frozen' && deltaChars >= 1200));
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
  const markSlotInvalidated = (slotKey, blockIgnoreReuse = false) => {
    if (!next.invalidatedSlots || typeof next.invalidatedSlots !== 'object') {
      next.invalidatedSlots = {};
    }
    const prevGuard = next.invalidatedSlots[slotKey];
    next.invalidatedSlots[slotKey] = {
      at: nowMs,
      blockIgnoreReuse: Boolean(prevGuard?.blockIgnoreReuse || blockIgnoreReuse),
    };
  };

  // Group decisions by slotKey so mixed/conflicting multi-hunk slots never silently overwrite each other.
  const groups = new Map();
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    const dec = decisions[i];
    if (!hunk || !dec) continue;
    const slotKey = computeSlotKey(hunk);
    const deltaChars = Math.max((hunk.beforeText || '').length, (hunk.afterText || '').length);
    const isRemoved = hunk.changeKind === 'removed';
    let list = groups.get(slotKey);
    if (!list) {
      list = [];
      groups.set(slotKey, list);
    }
    list.push({ hunk, dec, deltaChars, isRemoved });
  }

  for (const [slotKey, items] of groups) {
    if (items.some((x) => x.dec.action === 'rebase_reset')) {
      delete next.slots[slotKey];
      markSlotInvalidated(slotKey, false);
      continue;
    }

    const existing = next.slots[slotKey];
    const freshItems = items.filter((x) => !x.dec.fromBlueprint);
    const maxDeltaChars = Math.max(...items.map((x) => x.deltaChars));

    if (freshItems.length === 0) {
      if (existing) {
        existing.hitCount = (existing.hitCount || 0) + items.length;
        existing.lastSeenAtMs = nowMs;
        const baseline = Math.max(64, Number(existing.typicalDeltaChars || 0));
        if (maxDeltaChars <= baseline * 2) {
          existing.typicalDeltaChars = Math.round(
            (Number(existing.typicalDeltaChars || maxDeltaChars) * 2 + maxDeltaChars) / 3
          );
        }
      }
      continue;
    }

    const hasOverflow = items.some((x) => Boolean(x.dec.overflowFallback));
    if (hasOverflow) {
      const mixedWithReal = freshItems.some((x) => !x.dec.overflowFallback);
      const conflictsExisting = Boolean(existing && existing.action !== items[0].dec.action);
      if (mixedWithReal || conflictsExisting) {
        delete next.slots[slotKey];
        markSlotInvalidated(
          slotKey,
          Boolean(
            existing?.action === 'relocate_to_tail' ||
              items.some((x) => x.dec.action === 'relocate_to_tail')
          )
        );
      }
      continue;
    }

    const actions = new Set(items.map((x) => x.dec.action));
    const removedKinds = new Set(items.map((x) => x.isRemoved));
    if (actions.size > 1 || removedKinds.size > 1) {
      delete next.slots[slotKey];
      markSlotInvalidated(
        slotKey,
        Boolean(actions.has('relocate_to_tail') || existing?.action === 'relocate_to_tail')
      );
      continue;
    }

    const action = items[0].dec.action;
    const isRemoved = items[0].isRemoved;
    const boundaryLevel = items[0].dec.boundaryLevel;
    const sourceCategory = items[0].dec.sourceCategory;
    if (action === 'relocate_to_tail') {
      const boundaries = new Set(items.map((x) => x.dec.boundaryLevel));
      const sources = new Set(items.map((x) => x.dec.sourceCategory));
      if (boundaries.size > 1 || sources.size > 1) {
        delete next.slots[slotKey];
        markSlotInvalidated(slotKey, false);
        continue;
      }
    }

    const prevSlot =
      prevBlueprint?.version === BLUEPRINT_VERSION ? prevBlueprint.slots?.[slotKey] : null;
    const samePriorRule = Boolean(
      prevSlot &&
        prevSlot.action === action &&
        (prevSlot.isRemoved === undefined || Boolean(prevSlot.isRemoved) === isRemoved) &&
        (action !== 'relocate_to_tail' ||
          (prevSlot.boundaryLevel === boundaryLevel && prevSlot.sourceCategory === sourceCategory))
    );
    if (prevSlot && !samePriorRule) {
      const flippedRelocateIgnore =
        (prevSlot.action === 'relocate_to_tail' && action === 'ignore_keep_frozen') ||
        (prevSlot.action === 'ignore_keep_frozen' && action === 'relocate_to_tail');
      markSlotInvalidated(slotKey, flippedRelocateIgnore);
    }
    const slotGuard = next.invalidatedSlots?.[slotKey] || null;
    const priorTurns = samePriorRule
      ? Number(prevSlot.learnedFromTurns || 0)
      : !slotGuard && windowTurns === 2 && freshItems.every((x) => x.hunk.changeKind === 'modified')
        ? 1
        : 0;
    const observations = Math.max(
      0,
      ...freshItems.map((x) => Number(hunkTrajectories?.[x.hunk.id]?.observedInRecentTurns || 0))
    );
    let learnedFromTurns =
      !samePriorRule && prevSlot
        ? 1
        : slotGuard
          ? samePriorRule
            ? Math.min(3, priorTurns + 1)
            : 1
          : priorTurns >= 3
            ? priorTurns
            : Math.min(3, Math.max(observations, priorTurns + 1));
    if (slotGuard?.blockIgnoreReuse && action === 'ignore_keep_frozen') {
      learnedFromTurns = Math.min(2, learnedFromTurns);
    }
    if (slotGuard && !slotGuard.blockIgnoreReuse && learnedFromTurns >= 3) {
      delete next.invalidatedSlots[slotKey];
    }

    const repHunk = freshItems[0].hunk;
    next.slots[slotKey] = {
      slotKey,
      positionLabel:
        repHunk.hints?.positionLabel || `${repHunk.role} #${(repHunk.messageIndex ?? 0) + 1}`,
      action,
      boundaryLevel,
      sourceCategory,
      priorityScore: Math.max(...freshItems.map((x) => x.dec.priorityScore ?? 1)),
      strongOverrideWarning: freshItems.some((x) => Boolean(x.dec.strongOverrideWarning)),
      contradictionProb: Math.max(...freshItems.map((x) => x.dec.contradictionProb ?? 0)),
      confidence: Math.min(...freshItems.map((x) => x.dec.actionConfidence ?? 0)),
      boundaryConfidence: Math.min(
        ...freshItems.map((x) => x.dec.boundaryConfidence ?? x.dec.actionConfidence ?? 0)
      ),
      sourceConfidence: Math.min(
        ...freshItems.map((x) => x.dec.sourceConfidence ?? x.dec.actionConfidence ?? 0)
      ),
      isRemoved,
      learnedFromTurns,
      typicalDeltaChars:
        samePriorRule && existing
          ? Math.round((Number(existing.typicalDeltaChars || maxDeltaChars) + maxDeltaChars) / 2)
          : maxDeltaChars,
      hitCount: samePriorRule ? existing?.hitCount || 0 : 0,
      lastSeenAtMs: nowMs,
    };
  }

  // Cap stored blueprint slots to 24 most recently seen slots.
  const entries = Object.entries(next.slots);
  if (entries.length > 24) {
    entries.sort((a, b) => (b[1]?.lastSeenAtMs || 0) - (a[1]?.lastSeenAtMs || 0));
    next.slots = Object.fromEntries(entries.slice(0, 24));
  }

  if (next.invalidatedSlots && typeof next.invalidatedSlots === 'object') {
    const guardEntries = Object.entries(next.invalidatedSlots);
    if (guardEntries.length === 0) {
      delete next.invalidatedSlots;
    } else if (guardEntries.length > 24) {
      guardEntries.sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0));
      next.invalidatedSlots = Object.fromEntries(guardEntries.slice(0, 24));
    }
  }

  return next;
}
