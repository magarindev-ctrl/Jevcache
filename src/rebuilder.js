import {
  AUTH_ERROR_COOLDOWN_MS,
  DEFAULT_SETTINGS,
  DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS,
  LEDGER_VERSION,
  LOREBOOK_ISOLATION_VERSION,
  DELTA_TAGS,
  SOURCE_CATEGORY_LABELS,
  computeAuthCredHash,
  estimateTokens,
  hasUsableProviderConfig,
  hashText,
  resolveApiProvider,
} from './config.js';
import {
  DELTA_MSG_NAME,
  TAIL_PLAN_VERSION,
  BASELINE_TAIL_OPT_MIN_TOKENS,
  DYNAMIC_TAIL_MIN_SLOT_TOKENS,
  historyTokens,
  projectHistory,
  cloneMessage,
  cloneMessages,
  cacheStamp,
  getTailSlotLockReason,
  hasMultimodal,
  isRemovableMemoryCard,
  multimodalFingerprint,
  messageFingerprint,
  rawMessagesHash,
  isDeltaMessage,
  isJevcacheSyntheticMessage,
  isContinueMessage,
  isNewChatMarker,
  getTurnMessageId,
  buildDisambiguatedEntries,
  partitionMessages,
  cutsVerifiedChatTurn,
  findActiveTurn,
  detectContinueRequest,
  detectShiftedPostSuffix,
  validateDetectedPostCount,
  promotePreChatMessages,
  sealPostPreChatSystemRoles,
  analyzeShiftedTailSlots,
  analyzeSingleTurnTailSlots,
  extractTailSlotSignature,
  scoreTailSlotSignature,
  tailChurnKey,
  tailChurnIndices,
  isActiveChurnKeepValue,
  resolveChurnKeeps,
  insertFrozenTailSlotsIntoPreChat,
  countPreChatInsertedTailSlots,
  partitionPostMessagesByTailPlan,
  freezeHeavyKeptTailSlots,
  validateTailPlan,
  getSlidingAnchor,
  collectVisibleUserDbHashes,
  collectVisibleChatDbIds,
  frozenUserMatches,
  inspectPreservedHiddenUsers,
  detectReroll,
  detectRewrittenHistory,
} from './scope.js';
import {
  collectPinnedLorebookPoolMessages,
  collectVerifiedPoolHashes,
  createEmptyLorebookPool,
  evaluateLorebookPoolTransition,
  extractDynamicLorebooksFromPreChat,
} from './lorebook.js';
import {
  capitalizeRole,
  extractPrefixZone,
  checkFastPath,
  diffTextHunks,
  extractPrefixDiff,
  hasFrozenTailSlotChanges,
  extractFrozenTailSlotDiffs,
  findCommonPrefix,
  resolveGrowingMarkerShiftBoundary,
} from './diff.js';
import {
  createTurnHistoryEntry,
  nextTurnSeq,
  appendTurnHistory,
  buildThreeTurnProfile,
  createEmptyBlueprint,
  matchHunksAgainstBlueprint,
  updateBlueprint,
} from './profiler.js';
import { selectTopRefinementCandidates } from './jev-client.js';

function createEpochId(nowMs = Date.now()) {
  return `ep-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createEmptyLedger(firstChatId, staticHash, epochId = createEpochId()) {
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
export function validateLedgerIntegrity(ledger, activeChatIds) {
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
export function escapeDeltaTagContent(text) {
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
export function formatDeltaMarkdown(turnLabel, items, options = {}) {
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
    subreason: 'chapter_invalidated',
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
    subreason: 'hidden_user_deleted',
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
function retireReconciledLeadingLedgerItems(ledger) {
  if (!ledger || !Array.isArray(ledger.turns) || ledger.turns.length === 0) return false;
  let changed = false;
  const keptTurns = [];
  for (const turn of ledger.turns) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    if (!items.some((it) => it?.fromReconciledLeading)) {
      keptTurns.push(turn);
      continue;
    }
    changed = true;
    const remaining = items.filter((it) => !it?.fromReconciledLeading);
    if (remaining.length === 0) continue;
    const nextText = formatDeltaMarkdown(turn.label, remaining);
    if (!nextText) continue;
    keptTurns.push({
      ...turn,
      items: remaining,
      text: nextText,
      tokens: estimateTokens(nextText),
    });
  }
  if (changed) {
    ledger.turns = keptTurns;
    ledger.totalDeltaTokens = keptTurns.reduce((sum, t) => sum + (Number(t?.tokens) || 0), 0);
  }
  return changed;
}

function partitionSlidingLedgerTurns(
  ledger,
  activeTurnIds,
  currentActiveUserId = null,
  activeOrder = null
) {
  const turns = Array.isArray(ledger?.turns) ? ledger.turns : [];
  const pinnedTurns = [];
  const anchoredTurns = [];
  const anonBaseOf = (id) =>
    typeof id === 'string' && id.startsWith('anon:') ? id.replace(/#\d+$/, '') : null;

  const activeAnonBaseCounts = new Map();
  if (activeTurnIds) {
    for (const id of activeTurnIds) {
      const base = anonBaseOf(id);
      if (base) activeAnonBaseCounts.set(base, (activeAnonBaseCounts.get(base) || 0) + 1);
    }
  }
  const ledgerAnonBaseCounts = new Map();
  for (const t of turns) {
    if (!t || !t.text) continue;
    const base = anonBaseOf(t.id);
    if (base) ledgerAnonBaseCounts.set(base, (ledgerAnonBaseCounts.get(base) || 0) + 1);
  }
  const currentActiveAnonBase = anonBaseOf(currentActiveUserId);
  const isAmbiguousAnon = (resolvedId) => {
    const base = anonBaseOf(resolvedId);
    if (!base) return false;
    return (
      /#\d+$/.test(resolvedId) ||
      (activeAnonBaseCounts.get(base) || 0) > 1 ||
      (ledgerAnonBaseCounts.get(base) || 0) > 1 ||
      currentActiveAnonBase === base
    );
  };

  const entries = [];
  for (const t of turns) {
    if (!t || !t.text) continue;
    const chapterFallback = Boolean(
      t.chapterId && !t.pinnedToPrefix && !activeTurnIds.has(t.id) && activeTurnIds.has(t.chapterId)
    );
    const resolvedId = chapterFallback ? t.chapterId : t.id;
    const collidesWithCurrent = Boolean(currentActiveUserId && resolvedId === currentActiveUserId);
    const stillActive = Boolean(resolvedId && activeTurnIds && activeTurnIds.has(resolvedId));
    const wantsPin = Boolean(
      t.pinnedToPrefix || !stillActive || collidesWithCurrent || isAmbiguousAnon(resolvedId)
    );
    const pos =
      activeOrder instanceof Map && activeOrder.has(resolvedId) ? activeOrder.get(resolvedId) : -1;
    entries.push({ turn: t, chapterFallback, wantsPin, pos });
  }

  let lastPinnedIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].wantsPin) lastPinnedIdx = i;
  }
  if (activeOrder instanceof Map) {
    let minFuturePos =
      currentActiveUserId && activeOrder.has(currentActiveUserId)
        ? activeOrder.get(currentActiveUserId)
        : Infinity;
    for (let i = entries.length - 1; i > lastPinnedIdx; i--) {
      const pos = entries[i].pos;
      if (pos >= 0 && pos > minFuturePos) {
        lastPinnedIdx = i;
      } else if (pos >= 0) {
        minFuturePos = Math.min(minFuturePos, pos);
      }
    }
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (i <= lastPinnedIdx) {
      entry.turn.pinnedToPrefix = true;
      pinnedTurns.push(entry.turn);
    } else {
      anchoredTurns.push(
        entry.chapterFallback ? { ...entry.turn, id: entry.turn.chapterId } : entry.turn
      );
    }
  }

  return { pinnedTurns, anchoredTurns };
}

export function resolveEffectiveMaxDeltaTokens(settings, budgetCtx = null) {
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
export function evaluatePreJevEpochReset({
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
  reconcileShiftReason = null,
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
    return {
      shouldReset: true,
      reason: 'context_window_shifted',
      contextShiftReason: reconcileShiftReason || 'reconciled_split_unresolved',
    };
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
      return {
        shouldReset: true,
        reason: 'context_window_shifted',
        contextShiftReason: 'hidden_user_slide_blocked',
      };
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
      return {
        shouldReset: true,
        reason: 'context_window_shifted',
        contextShiftReason: 'first_chat_id_changed',
      };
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
      return {
        shouldReset: true,
        reason: 'context_window_shifted',
        contextShiftReason: 'untracked_tail_omission',
      };
    }
    if (rewrittenHistory?.growingMarkerShift && !shiftBoundary && !diffSummary?.hasShiftedInsert) {
      return {
        shouldReset: true,
        reason: 'context_window_shifted',
        contextShiftReason: 'growing_marker_shift_unresolved',
      };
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
  if ((ledger.deltaGracePending || ledger.totalDeltaTokens > maxDeltaTokens) && ledger.turns.length > 0) {
    return {
      shouldReset: true,
      reason: 'delta_tokens_limit',
      ...(ledger.deltaGracePending ? { deltaGraceReset: true } : {}),
    };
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
export function evaluatePostJevEpochReset(hunks, decisions, settings) {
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
function buildSlidingTurnIdentityMap(rawMessages, zone) {
  const entries = buildDisambiguatedEntries(rawMessages, zone.part);
  const idByRawIdx = new Map();
  const activeIds = new Set();
  const activeOrder = new Map();
  const chatStart = zone.preChatMessages.length;
  const chatEnd = chatStart + zone.chatMessages.length;
  for (const e of entries) {
    idByRawIdx.set(e.index, e.id);
    if (e.index >= chatStart && e.index < chatEnd) {
      activeIds.add(e.id);
      activeOrder.set(e.id, e.index - chatStart);
    }
  }
  return { idByRawIdx, activeIds, activeOrder };
}

function assembleSlidingChatWithDeltas(
  currChatMessages,
  chatStartOffset,
  pinnedTurns,
  anchoredTurns,
  activeUserId,
  currentDeltaText,
  insertPosition,
  turnIdByRawIdx = null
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

  let currentDeltaEmitted = false;
  for (let i = 0; i < currChatMessages.length; i++) {
    const msg = cloneMessage(currChatMessages[i]);
    const rawIdx = chatStartOffset + i;
    const id = turnIdByRawIdx?.get(rawIdx) || getTurnMessageId(msg, rawIdx);
    const deltaTexts = deltasByTurnId.get(id);

    if (!deltaTexts) {
      out.push(msg);
      continue;
    }
    deltasByTurnId.delete(id);
    if (activeUserId && currentDeltaText && id === activeUserId) {
      currentDeltaEmitted = true;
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
  if (currentDeltaText && !currentDeltaEmitted) {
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
  'saturated_hold_assembled_limit',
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

function resolvePrevReconciledRawPreChatEnd(prevState, prevRawPart, chatMessageIds) {
  const prevRaw = Array.isArray(prevState?.lastRawMessages) ? prevState.lastRawMessages : [];
  const prevChatStart = prevRawPart?.chatStart ?? 0;
  if (prevChatStart <= 0 || prevRaw.length < prevChatStart) return null;

  if (
    Number.isInteger(prevState?.reconciledRawPreChatEnd) &&
    prevState.reconciledRawPreChatEnd > 0 &&
    prevState.reconciledRawPreChatEnd < prevChatStart
  ) {
    const explicitEnd = prevState.reconciledRawPreChatEnd;
    let hasNewChat = false;
    for (let i = explicitEnd; i < prevChatStart; i++) {
      if (isNewChatMarker(prevRaw[i])) {
        hasNewChat = true;
        break;
      }
    }
    if (!hasNewChat) return explicitEnd;
  }

  if (
    prevState?.reconciledRawPreChatEnd == null &&
    Array.isArray(prevState?.reconciledInteriorFps) &&
    prevState.reconciledInteriorFps.length > 0
  ) {
    const prevRawFrozenEnd = Math.max(
      0,
      getFrozenPreChat(prevState, chatMessageIds).length -
        countPreChatInsertedTailSlots(prevState?.frozenTailSlots)
    );
    if (prevRawFrozenEnd > 0 && prevRawFrozenEnd < prevChatStart) {
      const recSet = new Set(prevState.reconciledInteriorFps.filter(Boolean));
      const leadPrev = prevRaw.slice(prevRawFrozenEnd, prevChatStart);
      if (
        leadPrev.every(
          (m) =>
            !m ||
            isJevcacheSyntheticMessage(m) ||
            (!isNewChatMarker(m) && recSet.has(messageFingerprint(m)))
        )
      ) {
        return prevRawFrozenEnd;
      }
    }
  }

  return null;
}

function reestablishLeadingReconciledEnd(
  prevState,
  prevRawPart,
  currRawMessages,
  currRawPart,
  chatMessageIds
) {
  const prevEnd = resolvePrevReconciledRawPreChatEnd(prevState, prevRawPart, chatMessageIds);
  if (
    prevEnd == null ||
    !Array.isArray(currRawMessages) ||
    !currRawPart ||
    currRawPart.chatStart <= 0
  ) {
    return null;
  }
  const prevRaw = prevState.lastRawMessages || [];
  const prevLead = prevRaw.slice(prevEnd, prevRawPart.chatStart);
  const L = prevLead.length;
  if (L <= 0) return null;

  const hasNoNewChat = (slice) => slice.every((m) => !isNewChatMarker(m));
  const matchesPositional = (a, b) => {
    if (a.length !== b.length) return false;
    let exactCount = 0;
    for (let k = 0; k < a.length; k++) {
      const pm = a[k];
      const cm = b[k];
      if (!pm && !cm) continue;
      if (!pm || !cm) return false;
      if (messageFingerprint(pm) === messageFingerprint(cm)) {
        exactCount += 1;
        continue;
      }
      if (
        pm.role === cm.role &&
        (pm.memo ?? null) === (cm.memo ?? null) &&
        hasMovingCardContinuity(pm, cm)
      ) {
        continue;
      }
      return false;
    }
    return { ok: true, exactCount };
  };
  const matchesExactMultisetSubset = (currSlice, prevSlice) => {
    const counts = new Map();
    for (const pm of prevSlice) {
      if (!pm || isJevcacheSyntheticMessage(pm)) continue;
      const fp = messageFingerprint(pm);
      counts.set(fp, (counts.get(fp) || 0) + 1);
    }
    for (const cm of currSlice) {
      if (!cm || isJevcacheSyntheticMessage(cm)) continue;
      const fp = messageFingerprint(cm);
      const left = counts.get(fp) || 0;
      if (left <= 0) return false;
      counts.set(fp, left - 1);
    }
    return true;
  };

  // Branch A: Full prevLead tail-aligned match (unchanged, grown, shifted, shrunk, reordered, or ordinary-card edit)
  const cand = currRawPart.chatStart - L;
  if (cand > 0) {
    const currSlice = currRawMessages.slice(cand, currRawPart.chatStart);
    if (hasNoNewChat(currSlice)) {
      const bothNewChatAnchored =
        prevEnd > 0 &&
        isNewChatMarker(prevRaw[prevEnd - 1]) &&
        isNewChatMarker(currRawMessages[cand - 1]);
      const pos = matchesPositional(prevLead, currSlice);
      if (pos && pos.ok) {
        if (cand === prevEnd || pos.exactCount > 0 || bothNewChatAnchored) return cand;
      } else if (
        currSlice.length === prevLead.length &&
        matchesExactMultisetSubset(currSlice, prevLead)
      ) {
        return cand;
      } else if (currSlice.length === prevLead.length) {
        let posExactCount = 0;
        for (let k = 0; k < prevLead.length; k++) {
          const pm = prevLead[k];
          const cm = currSlice[k];
          if (pm && cm && messageFingerprint(pm) === messageFingerprint(cm)) {
            posExactCount += 1;
          }
        }
        const half = Math.max(1, Math.ceil(prevLead.length * 0.5));
        if (
          (bothNewChatAnchored && posExactCount >= half) ||
          (cand === prevEnd && prevLead.length >= 2 && posExactCount >= half)
        ) {
          return cand;
        }
      }
    }
  }

  // Branch B: Partial return-to-interior (prefix-retained when currLead is a subset of prevLead)
  if (prevEnd < currRawPart.chatStart) {
    const currLead = currRawMessages.slice(prevEnd, currRawPart.chatStart);
    if (
      currLead.length > 0 &&
      currLead.length < L &&
      hasNoNewChat(currLead) &&
      matchesExactMultisetSubset(currLead, prevLead)
    ) {
      return prevEnd;
    }
  }

  return null;
}

function resolveRoutineReconciledSplit(
  prevState,
  currRawMessages,
  chatMessageIds,
  chatMeta,
  reason,
  fallbackFps = null
) {
  if (!prevState || !ROUTINE_RESET_REASONS.has(reason) || reason === 'history_cutoff') {
    return null;
  }
  const prevRawPart = partitionMessages(prevState.lastRawMessages || [], chatMessageIds, chatMeta);
  const currRawPart = partitionMessages(currRawMessages, chatMessageIds, chatMeta);
  const currEnd = reestablishLeadingReconciledEnd(
    prevState,
    prevRawPart,
    currRawMessages,
    currRawPart,
    chatMessageIds
  );
  if (!Number.isInteger(currEnd) || currEnd <= 0 || currEnd >= currRawPart.chatStart) {
    return null;
  }
  return {
    preChatSplitIdx: currEnd,
    reconciledInteriorFps: Array.isArray(fallbackFps)
      ? fallbackFps
      : Array.isArray(prevState.reconciledInteriorFps)
        ? prevState.reconciledInteriorFps
        : [],
  };
}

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

const ALLOWED_PIN_DIAG_ROLES = new Set([
  'system',
  'user',
  'assistant',
  'model',
  'developer',
  'tool',
  'function',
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
const CHURN_RECOVERY_MAX_AFTER_TOKENS = 900;
const CHURN_RECOVERY_MAX_AFTER_RATIO = 0.25;
const CHURN_RECOVERY_MAX_TOTAL_RATIO = 0.30;
const MAX_TAIL_CHURN_KEYS = 32;

function isPendingTailChurn(value) {
  return value === 1 || value === 'h1' || value === 'h2';
}

function observeTailChurn(previous, slotStats, frozenSlots, rawPost, matchedByNegOffset, hitKeysOut = null) {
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
    hitKeysOut?.add(key);
    const prevVal = previous?.[key];
    delete next[key];
    if (isActiveChurnKeepValue(prevVal)) {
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

function observeTailChurnRecovery(
  previous,
  rawPost,
  prevRawPost,
  { chatMessageIds = null, chatMeta = null, activeTurnIndexInPost = -1, hitKeys = null } = {}
) {
  const obs = {
    next: previous ? { ...previous } : {},
    recoveredKeys: new Set(),
    observedCount: 0,
    maxChangePct: 0,
    maxCalmStreak: 0,
  };
  if (
    !previous ||
    !Array.isArray(rawPost) ||
    rawPost.length === 0 ||
    !Array.isArray(prevRawPost) ||
    prevRawPost.length === 0
  ) {
    return obs;
  }
  const activeKeys = Object.keys(previous).filter(
    (k) => isActiveChurnKeepValue(previous[k]) && !hitKeys?.has(k)
  );
  if (activeKeys.length === 0) return obs;

  const currIndices = tailChurnIndices(rawPost);
  const prevIndices = tailChurnIndices(prevRawPost);

  for (const key of activeKeys) {
    const val = previous[key];
    const currIdx = currIndices.get(key);
    const prevIdx = prevIndices.get(key);
    if (!Number.isInteger(currIdx) || currIdx < 0 || !Number.isInteger(prevIdx) || prevIdx < 0) {
      continue;
    }
    const currMsg = rawPost[currIdx];
    const prevMsg = prevRawPost[prevIdx];
    // Scope automatic recovery strictly to eligible, unlocked system cards so non-system cards
    // cannot leak into the dynamic deadzone budget and freeze unrelated neighbors.
    if (
      !currMsg ||
      currMsg.role !== 'system' ||
      typeof currMsg.content !== 'string' ||
      typeof prevMsg?.content !== 'string' ||
      currIdx === activeTurnIndexInPost ||
      getTailSlotLockReason(currMsg) ||
      hasMultimodal(currMsg) ||
      isContinueMessage(currMsg) ||
      isNewChatMarker(currMsg) ||
      isJevcacheSyntheticMessage(currMsg) ||
      (currMsg.removable === true && !isRemovableMemoryCard(currMsg, chatMeta)) ||
      (typeof currMsg.memo === 'string' && chatMessageIds?.has(currMsg.memo))
    ) {
      continue;
    }
    const currTok = estimateTokens(currMsg.content);
    if (currTok < DYNAMIC_TAIL_MIN_SLOT_TOKENS) continue;

    let afterTok = 0;
    let changedTok = 0;
    if (prevMsg.content !== currMsg.content) {
      const hunks = diffTextHunks(prevMsg.content, currMsg.content);
      for (const h of hunks) {
        const aTok = estimateTokens(h.afterText || '');
        const bTok = estimateTokens(h.beforeText || '');
        afterTok += aTok;
        changedTok += Math.max(aTok, bTok);
      }
    }
    const changePct = Math.round((100 * changedTok) / Math.max(1, currTok));
    const calm =
      afterTok < CHURN_RECOVERY_MAX_AFTER_TOKENS &&
      afterTok <= currTok * CHURN_RECOVERY_MAX_AFTER_RATIO &&
      changedTok <= currTok * CHURN_RECOVERY_MAX_TOTAL_RATIO;

    let streak = 0;
    if (calm) {
      if (val === 'keep') {
        obs.next[key] = 'k1';
        streak = 1;
      } else if (val === 'k1') {
        obs.next[key] = 'k2';
        streak = 2;
      } else {
        delete obs.next[key];
        obs.recoveredKeys.add(key);
        streak = 3;
      }
    } else {
      obs.next[key] = 'keep';
      streak = 0;
    }
    obs.observedCount += 1;
    if (changePct > obs.maxChangePct) obs.maxChangePct = changePct;
    if (streak > obs.maxCalmStreak) obs.maxCalmStreak = streak;
  }

  return obs;
}

const isReconcilableChurnSlot = (slot) =>
  Boolean(
    slot?.churnKeep &&
      (slot.locked !== true || (slot.role === 'system' && slot.lockReason === 'cache_breakpoint'))
  );

function reconcileTailPlanWithChurn(tailPlan, tailChurn) {
  if (!tailPlan || !Array.isArray(tailPlan.slots) || tailPlan.slots.length === 0) return tailPlan;
  const staleIndices = [];
  for (let i = 0; i < tailPlan.slots.length; i++) {
    const slot = tailPlan.slots[i];
    if (!isReconcilableChurnSlot(slot)) continue;
    const key = tailChurnKey(slot.role, slot.signature);
    if (!key) continue;
    const val = tailChurn?.[key];
    if (!isActiveChurnKeepValue(val) && val !== 2) {
      staleIndices.push(i);
    }
  }
  if (staleIndices.length === 0) return tailPlan;
  const copy = JSON.parse(JSON.stringify(tailPlan));
  for (const i of staleIndices) {
    const slot = copy.slots[i];
    delete slot.churnKeep;
    delete slot.actionConfidence;
    slot.locked = false;
    slot.lockReason = null;
    slot.unevaluated = true;
  }
  return copy;
}

function collectTailChurnModes(baseModes, tailChurn, ...slotSources) {
  const next = { ...(baseModes && typeof baseModes === 'object' ? baseModes : {}) };
  for (const slots of slotSources) {
    for (const s of Array.isArray(slots) ? slots : []) {
      if (!s || s.role !== 'system' || s.updateMode == null) continue;
      const key = tailChurnKey(s.role, s.signature);
      if (key && (s.churnKeep || (tailChurn && Object.prototype.hasOwnProperty.call(tailChurn, key)))) {
        next[key] = s.updateMode;
      }
    }
  }
  const keys = Object.keys(next);
  if (keys.length > MAX_TAIL_CHURN_KEYS) {
    keys.sort(
      (a, b) =>
        Number(Boolean(tailChurn && Object.prototype.hasOwnProperty.call(tailChurn, a))) -
        Number(Boolean(tailChurn && Object.prototype.hasOwnProperty.call(tailChurn, b)))
    );
    for (const k of keys.slice(0, -MAX_TAIL_CHURN_KEYS)) delete next[k];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function syncChurnModesFromLayoutDecisions(baseModes, analysis, layoutDecisions) {
  if (
    !baseModes ||
    !Object.keys(baseModes).length ||
    !analysis?.slots?.length ||
    !Array.isArray(layoutDecisions)
  ) {
    return baseModes;
  }
  const byNegOffset = new Map();
  for (const dec of layoutDecisions) {
    if (dec && Number.isInteger(dec.negOffset)) byNegOffset.set(dec.negOffset, dec);
  }
  const next = { ...baseModes };
  for (const slot of analysis.slots) {
    if (!slot || slot.role !== 'system' || slot.churnKeep || slot.lockedKeepAtTail) continue;
    const dec = byNegOffset.get(slot.negOffset);
    if (!dec) continue;
    const key = tailChurnKey(slot.role, slot.signature);
    if (!key || !Object.prototype.hasOwnProperty.call(next, key)) continue;
    if (dec.updateMode != null) next[key] = dec.updateMode;
    else delete next[key];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function reconcileAllKeepPlanForPost(plan, rawPost, activeTurnNegOffset = null, source = null) {
  if (
    !plan ||
    !Array.isArray(plan.slots) ||
    plan.slots.length === 0 ||
    plan.slots.some((s) => s && (s.action === 'freeze_base_and_diff' || s.action === 'hoist_static_to_prefix')) ||
    !Array.isArray(rawPost) ||
    rawPost.length === 0 ||
    !(plan.postCount > rawPost.length) ||
    !plan.slots.some((s) => Boolean(s?.signature?.headText))
  ) {
    return plan;
  }
  const postIndices = tailChurnIndices(rawPost);
  const usedPlanIdx = new Set();
  const matchedSlots = [];
  for (let idx = 0; idx < rawPost.length; idx += 1) {
    const rawMsg = rawPost[idx];
    if (!rawMsg) continue;
    const key = tailChurnKey(rawMsg.role, extractTailSlotSignature(rawMsg));
    let pi = -1;
    if (key && postIndices.get(key) === idx) {
      const keyMatches = [];
      for (let j = 0; j < plan.slots.length; j += 1) {
        if (usedPlanIdx.has(j)) continue;
        const s = plan.slots[j];
        if (s?.role === rawMsg.role && tailChurnKey(s.role, s.signature) === key) {
          keyMatches.push(j);
        }
      }
      if (keyMatches.length === 1) pi = keyMatches[0];
    }
    if (pi < 0) {
      const sigMatches = [];
      for (let j = 0; j < plan.slots.length; j += 1) {
        if (usedPlanIdx.has(j)) continue;
        const s = plan.slots[j];
        if (
          s?.role === rawMsg.role &&
          s?.signature?.headText &&
          scoreTailSlotSignature(s.signature, rawMsg) >= 0.85
        ) {
          sigMatches.push(j);
        }
      }
      if (sigMatches.length === 1) pi = sigMatches[0];
    }
    if (pi >= 0) {
      usedPlanIdx.add(pi);
      matchedSlots.push({
        ...JSON.parse(JSON.stringify(plan.slots[pi])),
        slotIdx: idx,
        negOffset: rawPost.length - idx,
      });
    }
  }
  if (matchedSlots.length === 0) return plan;
  const copy = JSON.parse(JSON.stringify(plan));
  delete copy.singleTurnInputHash;
  copy.postCount = rawPost.length;
  copy.activeTurnNegOffset = activeTurnNegOffset ?? null;
  if (source) copy.source = source;
  copy.slots = matchedSlots;
  return copy;
}

function applyChurnKeeps(plan, rawPost, tailChurn, activeTurnNegOffset = null, source = null) {
  const reconciled = reconcileTailPlanWithChurn(plan, tailChurn);
  const copy = reconciled ? JSON.parse(JSON.stringify(reconciled)) : null;
  if (copy) delete copy.singleTurnInputHash;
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
  const finalPlan = copy ? reconcileAllKeepPlanForPost(copy, rawPost, activeTurnNegOffset, source) : null;
  return { plan: finalPlan, tailChurn: next, demotedCount };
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

function carryPriorChurnUpdateModes(analysis, rawPost, priorTailPlan, priorChurnModes = null) {
  if (!analysis?.slots?.length || !Array.isArray(rawPost)) return;
  const priorSlots = Array.isArray(priorTailPlan?.slots)
    ? priorTailPlan.slots.filter((s) => s && s.role === 'system' && s.updateMode != null)
    : [];
  const hasModes = Boolean(
    priorChurnModes && typeof priorChurnModes === 'object' && Object.keys(priorChurnModes).length > 0
  );
  if (priorSlots.length === 0 && !hasModes) return;
  const postIndices = tailChurnIndices(rawPost);
  for (const slot of analysis.slots) {
    if (!slot?.churnKeep || slot.updateMode != null) continue;
    const idx = rawPost.length - slot.negOffset;
    const rawMsg = rawPost[idx];
    if (!rawMsg || rawMsg.role !== 'system') continue;
    const key = tailChurnKey(rawMsg.role, extractTailSlotSignature(rawMsg));
    let match = null;
    if (priorSlots.length > 0) {
      if (key && postIndices.get(key) === idx) {
        const keyMatches = priorSlots.filter((ps) => tailChurnKey(ps.role, ps.signature) === key);
        if (keyMatches.length === 1) match = keyMatches[0];
      }
      if (!match) {
        const sigMatches = priorSlots.filter(
          (ps) => ps.signature?.headText && scoreTailSlotSignature(ps.signature, rawMsg) >= 0.85
        );
        if (sigMatches.length === 1) match = sigMatches[0];
      }
    }
    if (match) {
      slot.updateMode = match.updateMode;
    } else if (hasModes && key && postIndices.get(key) === idx && priorChurnModes[key] != null) {
      slot.updateMode = priorChurnModes[key];
    }
  }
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
          ? { churnKeep: true, ...(slot.updateMode != null ? { updateMode: slot.updateMode } : {}) }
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
  {
    rawPostMessages = null,
    hasPriorNonSystem = false,
    priorEndsWithAssistant = false,
    hoistToTop = false,
    ctx = null,
    dynamicAppend = false,
  } = {}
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
  const part = partitionPostMessagesByTailPlan(rawPost, tailPlan, {
    hasPriorNonSystem,
    priorEndsWithAssistant,
    hoistToTop,
    ctx,
  });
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
  if (
    Number.isInteger(prevState?.reconciledRawPreChatEnd) &&
    prevState.reconciledRawPreChatEnd > 0 &&
    Array.isArray(prevState?.lastRawMessages) &&
    Number.isInteger(history?.firstTrimmedPrevIdx) &&
    prevState.reconciledRawPreChatEnd < history.firstTrimmedPrevIdx
  ) {
    const end = Math.min(history.firstTrimmedPrevIdx, prevState.lastRawMessages.length);
    for (let i = prevState.reconciledRawPreChatEnd; i < end; i++) {
      const pm = prevState.lastRawMessages[i];
      if (pm && !isJevcacheSyntheticMessage(pm)) {
        blockedRawFps.add(messageFingerprint(pm));
      }
    }
  }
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
  const hasExplicitReconciledBoundary =
    Number.isInteger(prevState?.reconciledRawPreChatEnd) &&
    prevState.reconciledRawPreChatEnd === effectivePreEnd &&
    effectivePreEnd < history.firstTrimmedPrevIdx;
  if ((reconciledFps.size > 0 || hasExplicitReconciledBoundary) && effectivePreEnd < history.firstTrimmedPrevIdx) {
    let allPrevReconciled = true;
    for (let i = effectivePreEnd; i < history.firstTrimmedPrevIdx; i++) {
      const pm = prevState.lastRawMessages[i];
      if (
        !pm ||
        isJevcacheSyntheticMessage(pm) ||
        prevChatSet.has(i) ||
        (!hasExplicitReconciledBoundary && !reconciledFps.has(messageFingerprint(pm)))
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

function isStructuredChangedFieldLine(trimmedLine) {
  const m = /^([^:\r\n：=]+)(?:[:：](?:\s|$)|\s*=\s*)/u.exec(String(trimmedLine || '').trim());
  if (!m) return false;
  const label = m[1].trim();
  return Boolean(label && label.length <= 48);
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
  frozenTailSlotContents = null,
  diagOut = null
) {
  const fail = (reason) => {
    if (diagOut) diagOut.reason = reason;
    return false;
  };
  const origCollisionSet = new Set(origDelta.keyCollisionIndices || []);
  for (const idx of candDelta.keyCollisionIndices || []) {
    if (!origCollisionSet.has(idx)) return fail('collision');
  }
  for (const idx of origDelta.emittedByEntryIdx.keys()) {
    if (!candDelta.emittedByEntryIdx.has(idx) && !candDelta.coveredByEntryIdx.has(idx)) {
      return fail('coverage_dropped');
    }
  }
  for (const idx of origDelta.coveredByEntryIdx) {
    if (!candDelta.emittedByEntryIdx.has(idx) && !candDelta.coveredByEntryIdx.has(idx)) {
      return fail('coverage_dropped');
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
    if (!priorText || !beforeText) return fail('replace_mismatch');
    if (!priorText.includes(beforeText) && !beforeText.includes(priorText)) {
      return fail('replace_mismatch');
    }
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
            return fail('multi_section_repeated_field');
          }
          const origSpannedMulti =
            a.origCand?.level === 'L4_message' || a.origCand?.level === 'L3_parent';
          const outsideForField = attr.sectionCand
            ? getOutsideSectionText(msgContent, attr.sectionCand)
            : '';
          const hasCrossSectionSameField = Boolean(
            outsideForField && [...changedFields].some((f) => hasFieldLabelLine(outsideForField, f))
          );
          const changedInfo = collectChangedLineInfo(a.entry);
          const hasUnlabeledChangedLine =
            changedInfo.lines.size === 0 ||
            [...changedInfo.lines].some((l) => !isStructuredChangedFieldLine(l));
          const needsAttribution =
            cand?.level !== 'L2_section'
              ? origSpannedMulti ||
                hasCrossSectionSameField ||
                (a.origCand?.level === 'L2_section' && hasUnlabeledChangedLine)
              : Boolean(origSpannedMulti && hasCrossSectionSameField);
          if (needsAttribution) {
            if (!attr.sectionCand || !attr.header || !a.text.includes(attr.header)) {
              return fail('multi_section_missing_attr');
            }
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
              return fail('single_section_repeated_field');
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
            if (!preservedDistinctHeader) return fail('cross_section_field_collision');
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
    const fromReconciledLeading = Boolean(hunk.fromReconciledLeading);
    const rawPrior = priorLatestByKey.get(blockKey);
    const prior =
      rawPrior && Boolean(rawPrior.fromReconciledLeading) === fromReconciledLeading
        ? rawPrior
        : null;
    const activeByHash =
      !prior && blockTokens >= MIN_EPOCH_CONTENT_REF_TOKENS && priorActiveByContentHash
        ? priorActiveByContentHash.get(
            `${contentHash}\0${sectionOrigin}\0${fromReconciledLeading ? '1' : '0'}`
          )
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
          ...(fromReconciledLeading ? { fromReconciledLeading: true } : {}),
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
          ...(fromReconciledLeading ? { fromReconciledLeading: true } : {}),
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
        ...(fromReconciledLeading ? { fromReconciledLeading: true } : {}),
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

export function assembleBaselineMessages(state) {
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
  tailChurn = null,
  preservePendingChurn = false,
  hasActiveLorebookBeforePost = false,
  epochIdOverride = null,
  tailChurnModes = null,
  reconciledSplit = null
) {
  const rawPart = partitionMessages(currRawMessages, chatMessageIds, chatMeta);
  detectedPostCount = rawPart.fixedPostCount ?? detectedPostCount;
  const postOverride =
    Number.isInteger(detectedPostCount) && detectedPostCount > 0 ? detectedPostCount : null;
  const splitOverride =
    Number.isInteger(reconciledSplit?.preChatSplitIdx) &&
    reconciledSplit.preChatSplitIdx > 0 &&
    reconciledSplit.preChatSplitIdx < rawPart.chatStart
      ? reconciledSplit.preChatSplitIdx
      : null;
  const zone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    splitOverride,
    chatMeta,
    postOverride
  );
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
  const baselineTailPostCount = postOverride || zone.postMessages.length;
  const activeNegForBaseline =
    ctx.activeNeg > 0 && ctx.activeNeg <= baselineTailPostCount ? ctx.activeNeg : null;
  const applied = preservePendingChurn
    ? {
        plan: preservedTailPlan ? JSON.parse(JSON.stringify(preservedTailPlan)) : null,
        tailChurn: { ...(tailChurn || {}) },
        demotedCount: 0,
      }
    : applyChurnKeeps(
        preservedTailPlan,
        zone.postMessages,
        tailChurn,
        activeNegForBaseline,
        postOverride ? 'shifted_post' : 'native_post'
      );
  if (applied.plan) {
    ctx.churnKeepIndices = resolveChurnKeeps(zone.postMessages, applied.tailChurn, {
      includePending: !preservePendingChurn,
    }).indices;
  }
  let tailPlan = null;
  let frozenTailSlots = [];

  const hasPriorNonSystemChat =
    hasNonSystem(frozenPreChat) || hasNonSystem(zone.chatMessages, effectiveHoist);
  ctx.hoistToTop = effectiveHoist;
  if (hasActiveLorebookBeforePost) ctx.hasActiveLorebookBeforePost = true;
  if (
    tailOptEnabled &&
    baselineTailPostCount > 0 &&
    applied.plan &&
    validateTailPlan(applied.plan, currRawMessages, baselineTailPostCount, ctx)
  ) {
    tailPlan = applied.plan;
    const priorEndsWithAssistant =
      !hasActiveLorebookBeforePost &&
      (zone.chatMessages.at(-1) ?? frozenPreChat.at(-1))?.role === 'assistant';
    const built = buildFrozenTailSlotsFromPlan(tailPlan, currRawMessages, {
      rawPostMessages: zone.postMessages,
      hasPriorNonSystem: hasPriorNonSystemChat,
      priorEndsWithAssistant,
      hoistToTop: effectiveHoist,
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
  const epochId = epochIdOverride || createEpochId(nowMs);
  const baseHistory = Array.isArray(prevTurnHistory) ? prevTurnHistory : [];
  const entry = createTurnHistoryEntry({
    currRawMessages,
    chatMessageIds,
    diffSummary: null,
    slidingWindow: false,
    preChatSplitIdx: splitOverride,
    postCountOverride: postOverride,
    turnSeq: nextTurnSeq(baseHistory),
    nowMs,
  });
  const blueprint = preservedBlueprint
    ? { ...JSON.parse(JSON.stringify(preservedBlueprint)), epochId }
    : createEmptyBlueprint(epochId);

  const mergedChurnModes = tailOptEnabled
    ? collectTailChurnModes(tailChurnModes, applied.tailChurn, preservedTailPlan?.slots)
    : undefined;

  let baseReconciledFps = [];
  if (splitOverride != null) {
    const seen = new Set();
    const seeded = Array.isArray(reconciledSplit?.reconciledInteriorFps)
      ? reconciledSplit.reconciledInteriorFps
      : [];
    for (const fp of seeded) {
      if (!fp || seen.has(fp)) continue;
      seen.add(fp);
      baseReconciledFps.push(fp);
    }
    for (let i = splitOverride; i < rawPart.chatStart; i++) {
      const m = currRawMessages[i];
      if (!m || isJevcacheSyntheticMessage(m)) continue;
      const fp = messageFingerprint(m);
      if (!fp || seen.has(fp)) continue;
      seen.add(fp);
      baseReconciledFps.push(fp);
    }
    if (baseReconciledFps.length > 64) baseReconciledFps = baseReconciledFps.slice(-64);
  }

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
    ...(mergedChurnModes && { tailChurnModes: mergedChurnModes }),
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
    ...(splitOverride != null ? { reconciledRawPreChatEnd: splitOverride } : {}),
    ...(baseReconciledFps.length > 0 ? { reconciledInteriorFps: baseReconciledFps } : {}),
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
  tailPlanOverride = null,
  hasActiveLorebookBeforePostFor = null,
  reconciledSplit = null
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
  const resetZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    null,
    chatMeta,
    carriedPostCount > 0 ? carriedPostCount : null
  );
  const planPostCount = carriedPostCount > 0 ? carriedPostCount : resetZone.postMessages.length;
  const effectiveHoist = promotionMode !== 'off' && Boolean(hoistToTop);
  const resetEpochId = createEpochId(nowMs);
  const resolvedDetectedPostCount =
    partitionMessages(currRawMessages, chatMessageIds, chatMeta).fixedPostCount ?? carriedPostCount;
  const hasActiveLb = Boolean(
    tailOptEnabled &&
      reason !== 'tail_optimization_toggled' &&
      planPostCount > 0 &&
      candidatePlan &&
      hasActiveLorebookBeforePostFor?.(
        {
          epochId: resetEpochId,
          beforeLastTurn: null,
          detectedPostCount: resolvedDetectedPostCount > 0 ? resolvedDetectedPostCount : 0,
        },
        reason
      )
  );
  const resetCtx = makeTailContext(currRawMessages, chatMessageIds, chatMeta);
  resetCtx.hoistToTop = effectiveHoist;
  if (hasActiveLb) resetCtx.hasActiveLorebookBeforePost = true;
  const activeNegForReset =
    resetCtx.activeNeg > 0 && resetCtx.activeNeg <= planPostCount ? resetCtx.activeNeg : null;
  const reconciledCandidate = candidatePlan
    ? reconcileAllKeepPlanForPost(
        candidatePlan,
        resetZone.postMessages,
        activeNegForReset,
        carriedPostCount > 0 ? 'shifted_post' : 'native_post'
      )
    : null;
  if (
    tailOptEnabled &&
    reason !== 'tail_optimization_toggled' &&
    planPostCount > 0 &&
    reconciledCandidate &&
    validateTailPlan(
      reconciledCandidate,
      currRawMessages,
      planPostCount,
      resetCtx
    )
  ) {
    carriedTailPlan = JSON.parse(JSON.stringify(reconciledCandidate));
    delete carriedTailPlan.singleTurnInputHash;
  }

  const carriedChurnModes =
    tailOptEnabled && reason !== 'tail_optimization_toggled'
      ? collectTailChurnModes(
          prevState?.tailChurnModes,
          prevState?.tailChurn,
          prevState?.tailPlan?.slots,
          prevState?.frozenTailSlots,
          candidatePlan?.slots
        )
      : null;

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
    tailOptEnabled && reason !== 'tail_optimization_toggled' ? prevState?.tailChurn : null,
    false,
    hasActiveLb,
    resetEpochId,
    carriedChurnModes,
    reconciledSplit
  );
}

/**
 * When a fresh baseline (Turn 0 or un-planned auto_rebase) already carries heavy native
 * `postMessages` (>= 1,200 tok of unlocked candidates), run Call #1 (`tail_layout`) immediately
 * on Turn 0 so `#1 system` is warmed at its final layout on the very first turn — eliminating the
 * forced Turn 0 -> Turn 1 `systemInstruction` cache miss!
 */
function computeSingleTurnTailLayoutInputHash(
  rawList,
  postCount,
  analysis,
  postBudgetTokens,
  { promotionMode, hoistToTop, tailOptEnabled }
) {
  return hashText([
    rawList.length,
    postCount,
    analysis.totalEstimatedTokens,
    postBudgetTokens,
    analysis.activeTurnNegOffset,
    promotionMode,
    Boolean(hoistToTop),
    Boolean(tailOptEnabled),
    (analysis.slots || []).map((s) => [
      s.negOffset,
      s.role,
      Boolean(s.lockedKeepAtTail),
      s.lockReason || null,
      Boolean(s.reviewAssistant),
      Boolean(s.churnKeep),
      s.signature || null,
      cacheStamp(s.currMsg) || null,
      s.estimatedTokens,
      !s.lockedKeepAtTail && !s.churnKeep ? messageFingerprint(s.currMsg) : null,
    ]),
  ]);
}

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
  hasActiveLorebookBeforePostFor = null,
  resetReason = null,
  authCooldownActive = false,
  priorTailPlan = null,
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
  const effectiveHoist = Boolean(baselineState.hoistSystemPreChat);
  const hasActiveLb = Boolean(hasActiveLorebookBeforePostFor?.(baselineState, resetReason));
  const analysis = analyzeSingleTurnTailSlots(rawList, postCount, {
    ...ctx,
    hoistToTop: effectiveHoist,
    hasActiveLorebookBeforePost: hasActiveLb,
  });
  const rawPost = rawList.slice(-postCount);
  ctx.churnKeepIndices = resolveChurnKeeps(rawPost, baselineState.tailChurn).indices;
  excludeChurnKeeps(analysis, rawPost, ctx.churnKeepIndices);
  carryPriorChurnUpdateModes(analysis, rawPost, priorTailPlan, baselineState.tailChurnModes);
  const postBudgetTokens =
    typeof postBudgetFor === 'function'
      ? postBudgetFor(baselineState, activeUser, resetReason)
      : DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS;
  if (
    (!analysis.candidateSlots.length &&
      (ctx.churnKeepIndices.size ||
        ((resetReason === 'tail_plan_invalidated' ||
          analysis.totalEstimatedTokens > postBudgetTokens) &&
          analysis.slots.some((s) => s.lockReason === 'trailing_non_assistant_guard')))) ||
    (ctx.churnKeepIndices.size > 0 &&
      analysis.slots.some((s) => s.churnKeep && s.updateMode != null) &&
      analysis.candidateEstimatedTokens < BASELINE_TAIL_OPT_MIN_TOKENS &&
      analysis.totalEstimatedTokens <= postBudgetTokens)
  ) {
    const tailPlan = buildTailPlanFromDecisions(analysis, [], postCount, nowMs);
    return { state: { ...baselineState, tailPlan }, jevTracker, jevCallsUsed, keptTailTokens: historyTokens(rawPost) };
  }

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
  planned.singleTurnInputHash = computeSingleTurnTailLayoutInputHash(
    rawList,
    postCount,
    analysis,
    postBudgetTokens,
    {
      promotionMode: baselineState.preChatPromotionMode || resolvePromotionMode(settings),
      hoistToTop: Boolean(baselineState.hoistSystemPreChat),
      tailOptEnabled,
    }
  );
  const preLen = baselineState.frozenPreChat.length;
  const chatPortion = baselineState.frozenSentPrefix.slice(preLen);
  const hasPriorNonSystem = hasNonSystem(baselineState.frozenSentPrefix);
  const priorEndsWithAssistant =
    !hasActiveLb && baselineState.frozenSentPrefix.at(-1)?.role === 'assistant';
  // Use untouched `rawList.slice(-postCount)` so original `role: 'system'` slots match `tailPlan`!
  const built = buildFrozenTailSlotsFromPlan(planned, rawList, {
    rawPostMessages: rawPost,
    hasPriorNonSystem,
    priorEndsWithAssistant,
    hoistToTop: effectiveHoist,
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
  const nextChurnModes = syncChurnModesFromLayoutDecisions(
    baselineState.tailChurnModes,
    analysis,
    layoutRes.decisions
  );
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
  if (nextChurnModes) updatedState.tailChurnModes = nextChurnModes;
  else delete updatedState.tailChurnModes;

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
  slidingTrimStart = -1,
  diagOut = null
) {
  const preOld = oldList.slice(0, prev.chatStart);
  const preNew = newList.slice(0, curr.chatStart);
  if (changedSlots(preOld, preNew, multimodalFingerprint)) {
    if (diagOut) {
      const slotsOf = (list) =>
        list.flatMap((m, i) => {
          const v = multimodalFingerprint(m);
          return v ? [[i, m.role, m.memo || '', v]] : [];
        });
      const aSlots = slotsOf(preOld);
      const bSlots = slotsOf(preNew);
      diagOut.zone = 'prechat';
      if (aSlots.length < bSlots.length) diagOut.kind = 'added';
      else if (aSlots.length > bSlots.length) diagOut.kind = 'removed';
      else {
        const diff = aSlots.findIndex(
          (sa, idx) =>
            sa[0] !== bSlots[idx][0] ||
            sa[1] !== bSlots[idx][1] ||
            sa[2] !== bSlots[idx][2] ||
            sa[3] !== bSlots[idx][3]
        );
        diagOut.kind =
          diff >= 0 && aSlots[diff][3] !== bSlots[diff][3] ? 'changed' : 'shifted';
      }
    }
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
      const currMm = multimodalFingerprint(newList[i + growth]);
      if (!prevMm && !currMm) continue;
      if (messageFingerprint(oldList[i]) !== messageFingerprint(newList[i + growth])) {
        if (diagOut) {
          diagOut.zone = 'moved_post';
          diagOut.kind = !prevMm ? 'added' : !currMm ? 'removed' : 'changed';
        }
        return true;
      }
    } else {
      if (!prevMm) continue;
      const currMm = multimodalFingerprint(newList[i]);
      if (prevMm !== currMm) {
        if (diagOut) {
          diagOut.zone = 'chat';
          diagOut.kind = !currMm ? 'removed' : 'changed';
        }
        return true;
      }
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
  hiddenIds = null,
  rawSourceStart = part.chatStart
) {
  if (!Array.isArray(prefix) || prefix.length <= preLen || !Array.isArray(currRawMessages)) {
    return false;
  }
  const byMemoAndContent = new Map();
  const byMemo = new Map();
  const byContent = new Map();
  const currMemoCount = new Map();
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

  const sourceStart =
    Number.isInteger(rawSourceStart) && rawSourceStart >= 0
      ? Math.min(rawSourceStart, part.chatStart)
      : part.chatStart;
  for (let i = sourceStart; i < currRawMessages.length; i++) {
    const cm = currRawMessages[i];
    if (!cm || isJevcacheSyntheticMessage(cm)) continue;
    const memo = typeof cm.memo === 'string' ? cm.memo.trim() : '';
    const ck = contentKey(cm);
    if (memo) {
      pushQ(byMemoAndContent, `${memo}\0${ck}`, cm);
      pushQ(byMemo, memo, cm);
      currMemoCount.set(memo, (currMemoCount.get(memo) || 0) + 1);
    }
    pushQ(byContent, ck, cm);
  }

  const targets = [];
  const targetMemoCount = new Map();
  for (let i = Math.max(0, preLen); i < prefix.length; i++) {
    const pm = prefix[i];
    if (!pm || isJevcacheSyntheticMessage(pm)) continue;
    const memo = typeof pm.memo === 'string' ? pm.memo.trim() : '';
    if (memo && hiddenIds?.has(memo)) continue;
    const ck = contentKey(pm);
    if (memo) targetMemoCount.set(memo, (targetMemoCount.get(memo) || 0) + 1);
    targets.push({ i, pm, memo, ck });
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

  const matched = new Map();
  // Pass 1: reserve exact (memo + content) matches, or exact content for memo-less messages.
  for (const t of targets) {
    const exact = t.memo
      ? takeUnused(byMemoAndContent.get(`${t.memo}\0${t.ck}`))
      : takeUnused(byContent.get(t.ck));
    if (exact) matched.set(t.i, exact);
  }
  // Pass 2: safe fallback for remaining unmatched targets (content match, or unique-memo match).
  for (const t of targets) {
    if (matched.has(t.i)) continue;
    let src = takeUnused(byContent.get(t.ck));
    if (
      !src &&
      t.memo &&
      currMemoCount.get(t.memo) === 1 &&
      targetMemoCount.get(t.memo) === 1
    ) {
      src = takeUnused(byMemo.get(t.memo));
    }
    matched.set(t.i, src || null);
  }

  let changed = false;
  for (const { i, pm } of targets) {
    const src = matched.get(i) || null;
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

export async function processRequestTurn(args) {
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
  let view = projectHistory(
    ext.strippedMessages,
    raw,
    prev,
    chatMessageIds,
    chatMeta,
    args.hostContextBudget,
    ready && cfg.historyCutoffEnabled !== false,
    originalHash,
    Boolean(cfg.debugLogging),
    cfg.historyCutoffMinKeepMessages,
    cfg.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens
  );
  if (
    prev &&
    originalHash !== prev.lastRawHash &&
    view.state.historyCutoff &&
    !view.changed &&
    !view.transient &&
    !view.saturatedOverheadHold &&
    prev.beforeLastTurn?.provisionalCutoffHold === true &&
    prev.beforeLastTurn.ledger &&
    detectReroll(view.clean, prev, chatMessageIds, chatMeta).isReroll
  ) {
    const blt = prev.beforeLastTurn;
    const rerollPrev = {
      ...prev,
      historyTokenDelta: blt.historyTokenDelta,
      ledger: blt.ledger,
      lastRawMessages: blt.lastRawMessages,
      lastRawHash: blt.lastRawHash,
      lastActiveUserId: blt.lastActiveUserId,
      lastActiveUserHash: blt.lastActiveUserHash,
      lastStoreMessageCount: blt.lastStoreMessageCount,
      detectedPostCount: blt.detectedPostCount,
      preservedHiddenUsers: blt.preservedHiddenUsers,
    };
    const rerollView = projectHistory(
      ext.strippedMessages,
      raw,
      rerollPrev,
      chatMessageIds,
      chatMeta,
      args.hostContextBudget,
      ready && cfg.historyCutoffEnabled !== false,
      originalHash,
      Boolean(cfg.debugLogging),
      cfg.historyCutoffMinKeepMessages,
      cfg.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens
    );
    if (rerollView.changed) {
      view = rerollView;
    } else if (rerollView.state.historyCutoff) {
      const rerollResolver =
        typeof rerollView.resolveProvisionalCutoff === 'function'
          ? rerollView.resolveProvisionalCutoff
          : () => {
              const forced = projectHistory(
                ext.strippedMessages,
                raw,
                rerollPrev,
                chatMessageIds,
                chatMeta,
                args.hostContextBudget,
                ready && cfg.historyCutoffEnabled !== false,
                originalHash,
                Boolean(cfg.debugLogging),
                cfg.historyCutoffMinKeepMessages,
                cfg.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens,
                true
              );
              return forced.changed ? forced : null;
            };
      view = {
        ...view,
        saturatedOverheadHold: true,
        resolveProvisionalCutoff: rerollResolver,
      };
    }
  }
  let { clean } = view;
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
  const hasActiveLorebookBeforePostFor = (stateObj, resetReason = null) => {
    if (!isolated || !stateObj) return false;
    const tr = transition(
      resetReason
        ? stateObj
        : {
            epochId: stateObj.epochId,
            beforeLastTurn: stateObj,
            detectedPostCount: stateObj.detectedPostCount,
          },
      resetReason
    );
    return Boolean(tr?.activeLorebookMsg && tr.activeLorebookMsg.role !== 'assistant');
  };
  const reset = async (reason, previous = null) => {
    const mode = resolvePromotionMode(cfg);
    const resetPrev = previous?.nextScopeState
      ? (() => {
          const merged = { ...prev };
          const tc = Object.prototype.hasOwnProperty.call(previous, '_preRecoveryTailChurn')
            ? previous._preRecoveryTailChurn
            : previous.nextScopeState.tailChurn;
          if (tc && Object.keys(tc).length > 0) merged.tailChurn = tc;
          else delete merged.tailChurn;
          const tm = collectTailChurnModes(
            previous.nextScopeState.tailChurnModes || prev?.tailChurnModes,
            merged.tailChurn,
            previous.nextScopeState.tailPlan?.slots,
            previous.nextScopeState.frozenTailSlots,
            prev?.tailPlan?.slots,
            prev?.frozenTailSlots
          );
          if (tm) merged.tailChurnModes = tm;
          else delete merged.tailChurnModes;
          return merged;
        })()
      : prev;
    const fresh = buildResetState(
      scopeKey,
      clean,
      chatMessageIds,
      nowMs,
      reason,
      resetPrev,
      null,
      chatMeta,
      null,
      mode,
      mode !== 'off' && resolveHoistToTop(cfg),
      resolveTailOptEnabled(cfg),
      null,
      hasActiveLorebookBeforePostFor,
      resolveRoutineReconciledSplit(resetPrev, clean, chatMessageIds, chatMeta, reason)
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
      hasActiveLorebookBeforePostFor,
      resetReason: reason,
      authCooldownActive: effectiveAuthCooldown,
      priorTailPlan: previous?.nextScopeState?.tailPlan || prev?.tailPlan || null,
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
  if (
    ready &&
    !reason &&
    prev?.historyCutoffPending &&
    view.transient &&
    findActiveTurn(clean, chatMessageIds, chatMeta)?.role === 'assistant'
  ) {
    return {
      outcome: 'continue_transient',
      reason: 'continue_passthrough_unchanged_state',
      messages: cloneMessages(view.original),
      nextScopeState: prev,
      prefixPreserved: false,
      jevResult: null,
    };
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

  const carriedPrevChurnModes =
    resolveTailOptEnabled(cfg) && prev
      ? collectTailChurnModes(
          prev.tailChurnModes,
          prev.tailChurn,
          prev.tailPlan?.slots,
          prev.frozenTailSlots
        )
      : undefined;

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
          ...(carriedPrevChurnModes ? { tailChurnModes: carriedPrevChurnModes } : {}),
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
          historyCutoffActive: Boolean(view.state.historyCutoff),
          saturatedOverheadHold: Boolean(view.saturatedOverheadHold),
          sourceTokens: view.sourceTokens,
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
        hasActiveLorebookBeforePostFor,
        checkPoolLimitExceeded,
        lorebookExtraTokFor,
        historyBudgetContext,
        authCooldownActive: effectiveAuthCooldown,
      });

  if (result.outcome === 'pool_limit_early_exit') {
    result = await reset('lorebook_pool_limit');
  }
  if (
    view.saturatedOverheadHold &&
    typeof view.resolveProvisionalCutoff === 'function' &&
    result.outcome === 'auto_rebase' &&
    (result.reason === 'delta_tokens_limit_projected' ||
      result.reason === 'saturated_hold_assembled_limit')
  ) {
    const resolved = view.resolveProvisionalCutoff();
    if (resolved?.changed) {
      view = resolved;
      clean = view.clean;
      result = await reset('history_cutoff', result);
    }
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
      ...(carriedPrevChurnModes ? { tailChurnModes: carriedPrevChurnModes } : {}),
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

  if (result.outcome === 'fail_open' && resolveTailOptEnabled(cfg)) {
    if (prev?.tailChurn) {
      result.nextScopeState = { ...result.nextScopeState, tailChurn: prev.tailChurn };
    }
    const fallbackModes = collectTailChurnModes(
      result.nextScopeState?.tailChurnModes || carriedPrevChurnModes,
      result.nextScopeState?.tailChurn || prev?.tailChurn,
      prev?.tailPlan?.slots,
      prev?.frozenTailSlots
    );
    if (fallbackModes) {
      result.nextScopeState = { ...result.nextScopeState, tailChurnModes: fallbackModes };
    }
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
        ...(result.nextScopeState?.tailChurnModes && { tailChurnModes: result.nextScopeState.tailChurnModes }),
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
  let cleanPart = partitionMessages(clean, chatMessageIds, chatMeta);
  const tailSources = cfg.debugLogging ? new Map() : null;
  const buildCutoffDiag = () => ({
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
      view.cutoffDiag?.transition === 'retained_slide' ||
      view.cutoffDiag?.stop === 'activated' ||
      view.cutoffDiag?.stop === 'low_saving' ||
      view.cutoffDiag?.stop === 'budget_not_reached')
      ? { cutoffDiag: view.cutoffDiag }
      : {}),
  });
  let cutoffDiag = buildCutoffDiag();
  const exceedsSaturatedHoldCeiling = () =>
    Boolean(
      view.saturatedOverheadHold &&
        typeof view.resolveProvisionalCutoff === 'function' &&
        result.outcome !== 'auto_rebase' &&
        result.outcome !== 'fail_open' &&
        Number.isFinite(args.hostContextBudget) &&
        args.hostContextBudget > 0 &&
        historyTokens(assembleBaselineMessages(state)) > args.hostContextBudget * 1.1
    );
  const triggerProvisionalCutoffReset = async () => {
    const resolved = view.resolveProvisionalCutoff();
    const advanced = Boolean(resolved?.changed);
    if (advanced) {
      view = resolved;
      clean = view.clean;
    }
    pending = null;
    if (lbPool) {
      for (const k of Object.keys(lbPool)) delete lbPool[k];
    }
    if (tailSources) tailSources.clear();
    result = await reset(advanced ? 'history_cutoff' : 'saturated_hold_assembled_limit', result);
    state = result.nextScopeState;
    cleanPart = partitionMessages(clean, chatMessageIds, chatMeta);
    cutoffDiag = buildCutoffDiag();
    return true;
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
        const priorEndsWithAssistant =
          !state.lastDeferredTailMessages?.length &&
          !state.lastActiveLorebookMsg &&
          (chatMessages.at(-1) ?? state.frozenPreChat.at(-1))?.role === 'assistant';
        const part = partitionPostMessagesByTailPlan(postMessages, state.tailPlan, {
          hasPriorNonSystem,
          priorEndsWithAssistant,
          hoistToTop: Boolean(state.hoistSystemPreChat),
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
          priorEndsWithAssistant,
          nowMs,
          activeTurnIndexInPost: postMessages.length - ctx.activeNeg,
          hoistToTop: state.hoistSystemPreChat,
          churnModes: state.tailChurnModes,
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
    const { _preRecoveryTailChurn: _ignoredPreRecovery, ...cleanResult } = result;
    return {
      ...cleanResult,
      messages,
      nextScopeState: view.transient && prev ? prev : state,
      ...(Object.keys(cutoffDiag).length > 0
        ? { diag: { ...(cleanResult.diag || {}), ...cutoffDiag } }
        : {}),
    };
  };

  if (!isolated) {
    if (result.outcome === 'fail_open') {
      const { _preRecoveryTailChurn: _ignoredPreRecovery, ...cleanResult } = result;
      if (isAuthFail && cleanResult.nextScopeState) {
        return { ...cleanResult, nextScopeState: { ...cleanResult.nextScopeState, ...authFailMeta } };
      }
      return cleanResult;
    }
    if (exceedsSaturatedHoldCeiling()) {
      await triggerProvisionalCutoffReset();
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
      preservedHiddenIdSet(state),
      Number.isInteger(state?.reconciledRawPreChatEnd)
        ? state.reconciledRawPreChatEnd
        : cleanPart.chatStart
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
  const applyIsolatedState = async () => {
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
      preservedHiddenIdSet(state),
      Number.isInteger(state?.reconciledRawPreChatEnd)
        ? state.reconciledRawPreChatEnd
        : cleanPart.chatStart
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
    return tr;
  };
  let tr = await applyIsolatedState();
  if (exceedsSaturatedHoldCeiling() && (await triggerProvisionalCutoffReset())) {
    tr = await applyIsolatedState();
  }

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
  hasActiveLorebookBeforePostFor = null,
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
  ctx.hoistToTop = hoistToTop;
  const tailValidateCtxFor = (stateObj, baseCtx = ctx) => {
    const hasActiveLb = Boolean(hasActiveLorebookBeforePostFor?.(stateObj));
    return {
      ...baseCtx,
      hoistToTop,
      ...(hasActiveLb ? { hasActiveLorebookBeforePost: true } : {}),
    };
  };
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
      tailOptEnabled ? prevScopeState?.tailChurn : null,
      false,
      false,
      null,
      tailOptEnabled
        ? collectTailChurnModes(
            prevScopeState?.tailChurnModes,
            prevScopeState?.tailChurn,
            prevScopeState?.tailPlan?.slots,
            prevScopeState?.frozenTailSlots
          )
        : null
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
          hasActiveLorebookBeforePostFor,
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
  const mmDiag = {};
  const multimodalChanged = hasFrozenMultimodalChange(
    old,
    rawList,
    prevRawPart,
    rawCurrPart,
    prevScopeState,
    chatMessageIds,
    slidingTrimStart,
    mmDiag
  );
  const rawPrevPre = old.slice(0, prevRawPart.chatStart);
  const rawCurrPre = rawList.slice(0, rawCurrPart.chatStart);
  const rawPrevChat = old.slice(prevRawPart.chatStart);
  const rawCurrChat = rawList.slice(rawCurrPart.chatStart);

  const prevReconciledPinEnd = resolvePrevReconciledRawPreChatEnd(
    prevScopeState,
    prevRawPart,
    chatMessageIds
  );
  const prevPinPreEnd = prevReconciledPinEnd ?? prevRawPart.chatStart;

  let currPinPreEnd = rawCurrPart.chatStart;
  let preChatCacheBreakpointChanged = changedSlots(
    old.slice(0, prevPinPreEnd),
    rawList.slice(0, currPinPreEnd),
    cacheStamp
  );
  if (
    preChatCacheBreakpointChanged &&
    (currPinPreEnd > prevPinPreEnd || prevPinPreEnd < prevRawPart.chatStart)
  ) {
    const pinNormMemo = (m) => (typeof m?.memo === 'string' ? m.memo.trim() : '');
    const pinPostOverride =
      fixed > 0
        ? fixed
        : validateDetectedPostCount(
            old,
            rawList,
            prevScopeState.detectedPostCount || 0,
            chatMessageIds
          ) || null;
    const prevPinPostOverride =
      prevRawPart.fixedPostCount > 0
        ? prevRawPart.fixedPostCount
        : Math.max(0, Number(prevScopeState.detectedPostCount) || 0);
    const prevPinDefaultEnd = prevRawPart.chatEnd >= 0 ? prevRawPart.chatEnd + 1 : old.length;
    const prevPinEnd =
      prevPinPostOverride > 0 && old.length - prevPinPostOverride >= 1
        ? Math.min(prevPinDefaultEnd, old.length - prevPinPostOverride)
        : prevPinDefaultEnd;
    const currPinDefaultEnd = rawCurrPart.chatEnd >= 0 ? rawCurrPart.chatEnd + 1 : rawList.length;
    const currPinEnd =
      pinPostOverride > 0 && rawList.length - pinPostOverride >= 1
        ? Math.min(currPinDefaultEnd, rawList.length - pinPostOverride)
        : currPinDefaultEnd;
    const prevChatSetForPins = new Set(prevRawPart.chatIndices);
    const currChatSetForPins = new Set(rawCurrPart.chatIndices);
    const verifyPulledInteriorPinsMatch = (reconciledCurrEnd) => {
      if (
        !Number.isInteger(reconciledCurrEnd) ||
        reconciledCurrEnd < 0 ||
        reconciledCurrEnd >= rawCurrPart.chatStart
      ) {
        return false;
      }
      const pool = [];
      for (let i = Math.max(0, prevPinPreEnd); i < prevPinEnd; i++) {
        const pm = old[i];
        if (!pm || isJevcacheSyntheticMessage(pm) || prevChatSetForPins.has(i)) continue;
        pool.push({
          fp: messageFingerprint(pm),
          memo: pinNormMemo(pm),
          stamp: cacheStamp(pm) || '',
          used: false,
        });
      }
      // Reserve current sliding-tail occurrences first (matching reconcileInteriorNonChatSlidingSplit).
      for (let k = rawCurrPart.chatStart; k < currPinEnd; k++) {
        const cm = rawList[k];
        if (!cm || isJevcacheSyntheticMessage(cm) || currChatSetForPins.has(k)) continue;
        const fp = messageFingerprint(cm);
        const memo = pinNormMemo(cm);
        const stamp = cacheStamp(cm) || '';
        const match = pool.find(
          (e) => !e.used && e.fp === fp && e.memo === memo && e.stamp === stamp
        );
        if (match) match.used = true;
      }
      for (let j = reconciledCurrEnd; j < rawCurrPart.chatStart; j++) {
        const cm = rawList[j];
        if (!cm || isJevcacheSyntheticMessage(cm)) continue;
        const stamp = cacheStamp(cm);
        if (!stamp) continue;
        const fp = messageFingerprint(cm);
        const memo = pinNormMemo(cm);
        const match = pool.find(
          (e) => !e.used && e.fp === fp && e.memo === memo && e.stamp === stamp
        );
        if (!match) return false;
        match.used = true;
      }
      return true;
    };

    const rawPinsUnchanged = !changedSlots(rawPrevPre, rawCurrPre, cacheStamp);
    let pinHistory = null;
    const ensurePinHistory = () => {
      pinHistory ??= detectSlidingHistory(prevScopeState, pinPostOverride);
      return pinHistory;
    };

    // Case A: reroll / consecutive leading-cards turn when prev already carried a reconciled split.
    const currReestablishedPinEnd = reestablishLeadingReconciledEnd(
      prevScopeState,
      prevRawPart,
      rawList,
      rawCurrPart,
      chatMessageIds
    );
    if (
      prevPinPreEnd < prevRawPart.chatStart &&
      currReestablishedPinEnd != null &&
      verifyPulledInteriorPinsMatch(currReestablishedPinEnd)
    ) {
      if (rawPinsUnchanged && currReestablishedPinEnd === prevPinPreEnd) {
        currPinPreEnd = currReestablishedPinEnd;
      } else {
        const hA = ensurePinHistory();
        if (hA.midDeletedCount === 0 && !hA.chatCleared) {
          const oldLeadPins = [];
          for (let i = Math.max(0, prevPinPreEnd); i < prevRawPart.chatStart; i++) {
            const pm = old[i];
            if (!pm || isJevcacheSyntheticMessage(pm)) continue;
            const stamp = cacheStamp(pm);
            if (!stamp) continue;
            oldLeadPins.push({
              fp: messageFingerprint(pm),
              memo: pinNormMemo(pm),
              stamp,
              used: false,
            });
          }
          let allInOldLead = true;
          for (let j = currReestablishedPinEnd; j < rawCurrPart.chatStart; j++) {
            const cm = rawList[j];
            if (!cm || isJevcacheSyntheticMessage(cm)) continue;
            const stamp = cacheStamp(cm);
            if (!stamp) continue;
            const fp = messageFingerprint(cm);
            const memo = pinNormMemo(cm);
            const hit = oldLeadPins.find(
              (e) => !e.used && e.fp === fp && e.memo === memo && e.stamp === stamp
            );
            if (!hit) {
              allInOldLead = false;
              break;
            }
            hit.used = true;
          }
          if (allInOldLead) {
            currPinPreEnd = currReestablishedPinEnd;
          }
        }
      }
    }

    // Case B: sliding-window flush or consecutive slide (accept split pulled back by either helper).
    if (currPinPreEnd === rawCurrPart.chatStart) {
      const hB = ensurePinHistory();
      if (hB.frontTrimmedCount > 0 && hB.midDeletedCount === 0 && !hB.chatCleared) {
        const pinBasePre = cloneMessages(getFrozenPreChat(prevScopeState, chatMessageIds));
        const evictedAt = pinBasePre.findIndex(
          (m) => typeof m?.memo === 'string' && hB.frontTrimmedIds.has(m.memo.trim())
        );
        if (evictedAt >= 0) pinBasePre.length = evictedAt;
        const unabsorbedRes = resolveUnabsorbedSlidingSplit(
          pinBasePre,
          prevScopeState,
          rawList,
          rawCurrPart,
          hB,
          hoistToTop,
          countPreChatInsertedTailSlots(prevScopeState.frozenTailSlots),
          chatMessageIds,
          chatMeta
        );
        const interiorRes = reconcileInteriorNonChatSlidingSplit(
          pinBasePre,
          prevScopeState,
          rawList,
          rawCurrPart,
          unabsorbedRes.effectiveHistory,
          chatMessageIds,
          chatMeta,
          pinPostOverride
        );
        const reconciledEnd = interiorRes.effectiveHistory?.currSlidingStartIdx;
        if (
          !unabsorbedRes.blockedByUnabsorbedPreChat &&
          !unabsorbedRes.blockedByReconciled &&
          Number.isInteger(reconciledEnd) &&
          reconciledEnd >= 0 &&
          reconciledEnd < rawCurrPart.chatStart &&
          verifyPulledInteriorPinsMatch(reconciledEnd)
        ) {
          currPinPreEnd = reconciledEnd;
        }
      }
    }

    preChatCacheBreakpointChanged = changedSlots(
      old.slice(0, prevPinPreEnd),
      rawList.slice(0, currPinPreEnd),
      cacheStamp
    );
  }
  let pinSyncFail;
  let pinDiag = null;
  if (preChatCacheBreakpointChanged) {
    const before = old.slice(0, prevPinPreEnd);
    const after = rawList.slice(0, currPinPreEnd);
    const syncPins = (st) => {
      const fail = (reason, failingPin = null) => {
        if (st === prevScopeState) {
          pinSyncFail ??= reason;
          if (settings?.debugLogging && !pinDiag) {
            const diag = {
              prevChatStart: prevRawPart.chatStart,
              currChatStart: rawCurrPart.chatStart,
              ...(prevPinPreEnd !== prevRawPart.chatStart || currPinPreEnd !== rawCurrPart.chatStart
                ? { effectivePrevChatStart: prevPinPreEnd, effectiveCurrChatStart: currPinPreEnd }
                : {}),
              frozenPreLen: Array.isArray(st?.frozenPreChat) ? st.frozenPreChat.length : null,
              frozenPrefixLen: Array.isArray(st?.frozenSentPrefix)
                ? st.frozenSentPrefix.length
                : null,
              prevPrePins: rawPrevPre.filter(cacheStamp).length,
              currPrePins: rawCurrPre.filter(cacheStamp).length,
              prevChatPins: rawPrevChat.filter(cacheStamp).length,
              currChatPins: rawCurrChat.filter(cacheStamp).length,
            };
            if (failingPin) {
              const key = messageFingerprint(failingPin);
              const exactMatch = (m) =>
                m && m.memo === failingPin.memo && messageFingerprint(m) === key;
              const roleFlexMatch = (m) => m && exactMatch({ ...m, role: failingPin.role });
              const currChatMatches = rawCurrChat.filter(exactMatch);
              diag.failPinRole =
                typeof failingPin.role === 'string' && ALLOWED_PIN_DIAG_ROLES.has(failingPin.role)
                  ? failingPin.role
                  : failingPin.role != null && failingPin.role !== ''
                    ? 'other'
                    : null;
              diag.failPinIdKind =
                typeof failingPin.memo === 'string'
                  ? describeIdKind(failingPin.memo)
                  : failingPin.memo == null
                    ? 'none'
                    : 'other';
              diag.inPrevPreMatches = rawPrevPre.filter(exactMatch).length;
              diag.inCurrPreMatches = rawCurrPre.filter(exactMatch).length;
              diag.inPrevChatMatches = rawPrevChat.filter(exactMatch).length;
              diag.inCurrChatMatches = currChatMatches.length;
              diag.inCurrChatPinMatches = currChatMatches.filter(cacheStamp).length;
              if (Array.isArray(st?.frozenSentPrefix)) {
                diag.inFrozenPrefixMatches = st.frozenSentPrefix.filter(roleFlexMatch).length;
              }
            }
            pinDiag = diag;
          }
        }
        return null;
      };
      if (!st || !Array.isArray(st.frozenPreChat) || !Array.isArray(st.frozenSentPrefix)) {
        return fail('invalid_state');
      }
      const pre = st.frozenPreChat.slice();
      const prefix = st.frozenSentPrefix.slice();
      const pins = [...before, ...after].filter(cacheStamp);
      const synced = pins.every((pin) => {
        const key = messageFingerprint(pin);
        const matches = (m) => m && m.memo === pin.memo && messageFingerprint(m) === key;
        const src = after.find(matches);
        const idx = pre.findIndex((m) => m && matches({ ...m, role: pin.role }));
        if (!src) return fail('current_missing', pin);
        if (idx < 0) return fail('frozen_missing', pin);
        if (!before.some(matches)) return fail('previous_missing', pin);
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
    (activeUser?.role === 'user' || activeUser?.role === 'assistant') &&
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
      null,
      hasActiveLorebookBeforePostFor,
      resolveRoutineReconciledSplit(prevScopeState, rawList, chatMessageIds, chatMeta, reason)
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
          hasActiveLorebookBeforePostFor,
          resetReason: reason,
          authCooldownActive,
          priorTailPlan: prevScopeState?.tailPlan || null,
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
        ...(settings?.debugLogging && reason === 'cache_breakpoint_changed' && pinDiag
          ? { pinDiag }
          : {}),
        ...(settings?.debugLogging && reason === 'multimodal_changed' && mmDiag.zone
          ? { mmDiag }
          : {}),
        ...(settings?.debugLogging && reason === 'depth_layout_changed'
          ? {
              depthDiag: {
                prevFixedPost: prevRawPart.fixedPostCount ?? null,
                currFixedPost: fixed ?? null,
                prevDetectedPost: prevScopeState.detectedPostCount || 0,
              },
            }
          : {}),
        ...(reason === 'past_chat_deleted' && {
          deleteDiag: replacedActiveUser
            ? (() => {
                const storeDelta =
                  Number.isInteger(prevScopeState?.lastStoreMessageCount) &&
                  prevScopeState.lastStoreMessageCount > 0 &&
                  Number.isInteger(chatMeta?.storeMessageCount) &&
                  chatMeta.storeMessageCount >= 0
                    ? chatMeta.storeMessageCount - prevScopeState.lastStoreMessageCount
                    : null;
                const survivingOldStoreMemos = Array.isArray(old)
                  ? old.filter(
                      (m) => m && typeof m.memo === 'string' && m.memo && storeIds.has(m.memo)
                    ).length
                  : 0;
                const oldChatRoleMemos = Array.isArray(old)
                  ? old.filter(
                      (m) =>
                        m &&
                        typeof m.memo === 'string' &&
                        m.memo &&
                        (m.role === 'user' || m.role === 'assistant')
                    ).length
                  : 0;
                const activeWasInOld =
                  Array.isArray(old) && old.some((m) => m?.memo === activeUser?.id);
                const hadMultiplePrev =
                  (prevScopeState?.lastStoreMessageCount || 0) > 1 || oldChatRoleMemos >= 2;
                const subreason =
                  survivingOldStoreMemos === 0 &&
                  ((storeDelta !== null && storeDelta < 0) || hadMultiplePrev)
                    ? 'chat_cleared'
                    : !activeWasInOld &&
                        (storeDelta === 0 || (storeDelta === null && survivingOldStoreMemos > 0))
                      ? 'final_user_replaced'
                      : 'historical_deletion';
                return {
                  source: 'replaced_active_user',
                  subreason,
                  storeDelta,
                  prevActiveIdKind: describeIdKind(prevId),
                  activeIdKind: describeIdKind(activeUser?.id),
                };
              })()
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
    const replayAssembled = assembleBaselineMessages(prevScopeState);
    const rawLastRole = rawList.at(-1)?.role;
    const replayExposesTrailingAssistant =
      Boolean(rawLastRole && rawLastRole !== 'assistant') &&
      replayAssembled.at(-1)?.role === 'assistant';
    if (!replayExposesTrailingAssistant) {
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
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'tail_plan_invalidated',
      prevScopeState,
      null,
      chatMeta,
      fixed ?? (prevScopeState.detectedPostCount || 0),
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      null,
      hasActiveLorebookBeforePostFor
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
          hasActiveLorebookBeforePostFor,
          resetReason: 'tail_plan_invalidated',
          authCooldownActive,
          priorTailPlan: prevScopeState?.tailPlan || null,
          nowMs,
        })
      : { state: baseFresh, jevTracker: null, jevCallsUsed: 0, keptTailTokens: null };
    const fresh = opt.state;
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'tail_plan_invalidated',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker),
      diag: {
        tailInvalidReason: 'trailing_assistant_exposed',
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
    const contValidateCtx = tailValidateCtxFor(
      prevScopeState,
      useTrimmedSentinel && ctx
        ? {
            ...ctx,
            activeNeg: ctx.activeNeg > 1 ? ctx.activeNeg - 1 : -1,
            hasTrailingContinueSentinel: true,
          }
        : ctx
    );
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
        validateTailPlan(
          prevScopeState.tailPlan,
          rawList,
          contTailPostCount,
          tailValidateCtxFor(prevScopeState)
        )
          ? prevScopeState.tailPlan
          : null;
      const contHasPriorNonSystem =
        hasNonSystem(basePrefix) ||
        hasNonSystem(fast.newTailMessages, hoistToTop) ||
        (fast.slidingWindow &&
          Boolean(prevScopeState.frozenTailSlots?.some(
            (s) => s.dynamicAppend && s.baseMessage && (s.baseMessage.role !== 'system' || hoistToTop)
          )));
      const contPostLen = Array.isArray(fast.postMessages) ? fast.postMessages.length : 0;
      const contPriorEndsWithAssistant =
        !hasActiveLorebookBeforePostFor?.(prevScopeState) &&
        rawList[rawList.length - contPostLen - 1]?.role === 'assistant';
      const rawContPost = partitionPostMessagesByTailPlan(fast.postMessages, contPlan, {
        hasPriorNonSystem: contHasPriorNonSystem,
        priorEndsWithAssistant: contPriorEndsWithAssistant,
        hoistToTop,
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
        const {
          idByRawIdx: contIdByRawIdx,
          activeIds: contActiveTurnIds,
          activeOrder: contActiveOrder,
        } = buildSlidingTurnIdentityMap(rawList, contZone);
        const contLedger = JSON.parse(JSON.stringify(prevScopeState.ledger || { turns: [] }));
        retireReconciledLeadingLedgerItems(contLedger);
        const { pinnedTurns, anchoredTurns } = partitionSlidingLedgerTurns(
          contLedger,
          contActiveTurnIds,
          null,
          contActiveOrder
        );
        const contSlidingChat = assembleSlidingChatWithDeltas(
          contZone.chatMessages,
          contZone.preChatMessages.length,
          pinnedTurns,
          anchoredTurns,
          null,
          '',
          settings?.insertPosition || 'before_last_user',
          contIdByRawIdx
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
        const contSourceStart =
          reestablishLeadingReconciledEnd(
            prevScopeState,
            prevRawPart,
            rawList,
            rawCurrPart,
            chatMessageIds
          ) ?? rawCurrPart.chatStart;
        syncRetainedChatCacheBreakpoints(
          basePrefix,
          prevScopeState.frozenPreChat?.length || 0,
          rawList,
          rawCurrPart,
          null,
          preservedHiddenIdSet(prevScopeState),
          contSourceStart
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
    const prevTailPostLen = prevContDetectedPost || prevContNaturalPost;
    const trimmedFollowsPrevPost = (() => {
      if (
        !useTrimmedSentinel ||
        prevTailPostLen <= 0 ||
        rawList.length <= 1 ||
        !Array.isArray(prevScopeState.lastRawMessages) ||
        prevScopeState.lastRawMessages.length < prevTailPostLen
      ) {
        return false;
      }
      const prevPostSlice = prevScopeState.lastRawMessages.slice(-prevTailPostLen);
      const matchesPrevPost = (region) => {
        if (!Array.isArray(region) || region.length === 0) return false;
        let matched = 0;
        let searchFrom = 0;
        for (let i = 0; i < prevTailPostLen; i += 1) {
          const pm = prevPostSlice[i];
          if (!pm) continue;
          for (let j = searchFrom; j < region.length; j += 1) {
            const cm = region[j];
            if (!cm || pm.role !== cm.role) continue;
            if (
              messageFingerprint(pm) === messageFingerprint(cm) ||
              scoreTailSlotSignature(extractTailSlotSignature(pm), cm) >= 0.45
            ) {
              matched += 1;
              searchFrom = j + 1;
              break;
            }
          }
        }
        return matched >= Math.ceil(prevTailPostLen * 0.5);
      };
      const trimmed = rawList.slice(0, -1);
      const trimmedPart = partitionMessages(trimmed, chatMessageIds, chatMeta);
      const trimmedNaturalPost =
        trimmedPart.chatEnd >= 0 && trimmedPart.postChatStart < trimmed.length
          ? trimmed.slice(trimmedPart.postChatStart)
          : [];
      if (matchesPrevPost(trimmedNaturalPost)) return true;
      if (trimmedNaturalPost.length < prevTailPostLen) {
        let tailStart = trimmed.length;
        const minStart = Math.max(0, trimmed.length - (prevTailPostLen + 2));
        while (tailStart > minStart) {
          const candidate = trimmed[tailStart - 1];
          const memo = typeof candidate?.memo === 'string' ? candidate.memo.trim() : '';
          if (memo && chatMessageIds?.has(memo)) break;
          tailStart -= 1;
        }
        if (tailStart < trimmed.length) {
          return matchesPrevPost(trimmed.slice(tailStart));
        }
      }
      return false;
    })();
    if (
      contHistory.anonOpeningMutated ||
      isolated ||
      prevScopeState.preservedHiddenUsers?.length ||
      prevScopeState.historyCutoff?.mixed ||
      (activeUser?.role === 'assistant' && prevScopeState.beforeLastTurn?.provisionalCutoffHold === true) ||
      trimmedFollowsPrevPost ||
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
      let reusedRerollTailPlan = null;
      const prevFixedRaw = prevRawPart.fixedPostCount ?? null;
      const currFixedRaw = rawCurrPart.fixedPostCount ?? null;
      const currFixedPost = currFixedRaw > 0 ? currFixedRaw : 0;
      const prevDetectedPost = prevScopeState.detectedPostCount || 0;
      const rerollEpochId = createEpochId(nowMs);
      const hasActiveLbReroll = Boolean(
        tailOptEnabled &&
          hasActiveLorebookBeforePostFor?.(
            {
              epochId: rerollEpochId,
              beforeLastTurn: null,
              detectedPostCount: currFixedPost,
            },
            'baseline_turn_rerolled'
          )
      );
      if (
        tailOptEnabled &&
        prevScopeState.tailPlan?.source === 'native_post' &&
        typeof prevScopeState.tailPlan.singleTurnInputHash === 'string' &&
        prevScopeState.tailPlan.singleTurnInputHash.length > 0 &&
        prevFixedRaw === currFixedRaw &&
        currFixedPost === prevDetectedPost
      ) {
        const currZone = extractPrefixZone(
          rawList,
          chatMessageIds,
          null,
          chatMeta,
          currFixedPost > 0 ? currFixedPost : null
        );
        const postCount = currZone.postMessages.length;
        if (postCount > 0 && postCount === prevScopeState.tailPlan.postCount) {
          const rerollCtx = {
            ...makeTailContext(rawList, chatMessageIds, chatMeta, activeUser),
            hoistToTop,
            ...(hasActiveLbReroll ? { hasActiveLorebookBeforePost: true } : {}),
          };
          const analysis = analyzeSingleTurnTailSlots(rawList, postCount, rerollCtx);
          rerollCtx.churnKeepIndices = resolveChurnKeeps(
            currZone.postMessages,
            prevScopeState.tailChurn
          ).indices;
          excludeChurnKeeps(analysis, currZone.postMessages, rerollCtx.churnKeepIndices);
          const postBudgetTokens =
            typeof postBudgetFor === 'function'
              ? postBudgetFor(
                  {
                    epochId: rerollEpochId,
                    beforeLastTurn: null,
                    detectedPostCount: currFixedPost,
                  },
                  activeUser,
                  'baseline_turn_rerolled'
                )
              : DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS;
          const currInputHash = computeSingleTurnTailLayoutInputHash(
            rawList,
            postCount,
            analysis,
            postBudgetTokens,
            { promotionMode, hoistToTop, tailOptEnabled }
          );
          if (
            currInputHash === prevScopeState.tailPlan.singleTurnInputHash &&
            validateTailPlan(prevScopeState.tailPlan, rawList, postCount, rerollCtx)
          ) {
            reusedRerollTailPlan = JSON.parse(JSON.stringify(prevScopeState.tailPlan));
          }
        }
      }
      const rerollPrevModes = tailOptEnabled
        ? collectTailChurnModes(
            prevScopeState?.tailChurnModes,
            prevScopeState?.tailChurn,
            prevScopeState?.tailPlan?.slots,
            prevScopeState?.frozenTailSlots
          )
        : null;
      const rerollReconciledEnd = reestablishLeadingReconciledEnd(
        prevScopeState,
        prevRawPart,
        rawList,
        rawCurrPart,
        chatMessageIds
      );
      const rerollReconciledSplit =
        rerollReconciledEnd != null
          ? {
              preChatSplitIdx: rerollReconciledEnd,
              reconciledInteriorFps: Array.isArray(prevScopeState?.reconciledInteriorFps)
                ? prevScopeState.reconciledInteriorFps
                : [],
            }
          : null;
      const baseFresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        null,
        [],
        chatMeta,
        reusedRerollTailPlan ? currFixedPost : 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        reusedRerollTailPlan,
        reusedRerollTailPlan ? prevScopeState.tailChurn : null,
        Boolean(reusedRerollTailPlan),
        hasActiveLbReroll,
        rerollEpochId,
        reusedRerollTailPlan ? rerollPrevModes : null,
        rerollReconciledSplit
      );
      if (prevScopeState.tailChurn && !reusedRerollTailPlan) {
        baseFresh.tailChurn = prevScopeState.tailChurn;
      }
      if (rerollPrevModes && !reusedRerollTailPlan) {
        baseFresh.tailChurnModes = rerollPrevModes;
      }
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
        hasActiveLorebookBeforePostFor,
        resetReason: 'baseline_turn_rerolled',
        authCooldownActive,
        priorTailPlan: prevScopeState?.tailPlan || null,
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
          ...(settings?.debugLogging && reusedRerollTailPlan
            ? { tailPlanReusedOnReroll: true }
            : {}),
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
      reconciledRawPreChatEnd: Number.isInteger(prevScopeState.beforeLastTurn.reconciledRawPreChatEnd)
        ? prevScopeState.beforeLastTurn.reconciledRawPreChatEnd
        : undefined,
      ...(Number.isFinite(prevScopeState.beforeLastTurn.historyTokenDelta)
        ? { historyTokenDelta: prevScopeState.beforeLastTurn.historyTokenDelta }
        : {}),
      ledger: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.ledger)),
      beforeLastTurn: prevScopeState.beforeLastTurn,
    };
    if (!workingPrev.reconciledInteriorFps) delete workingPrev.reconciledInteriorFps;
    if (!workingPrev.reconciledRawPreChatEnd) delete workingPrev.reconciledRawPreChatEnd;
  }

  const activeBudgetContext =
    reroll.isReroll &&
    prevScopeState?.beforeLastTurn &&
    Number.isFinite(prevScopeState.beforeLastTurn.historyTokenDelta) &&
    historyBudgetContext &&
    Number.isFinite(historyBudgetContext.sourceTokens)
      ? {
          ...historyBudgetContext,
          projectedContextTokens:
            historyBudgetContext.sourceTokens + workingPrev.historyTokenDelta,
        }
      : historyBudgetContext;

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
    ...(Number.isInteger(workingPrev.reconciledRawPreChatEnd)
      ? { reconciledRawPreChatEnd: workingPrev.reconciledRawPreChatEnd }
      : {}),
    ...(Number.isFinite(workingPrev.historyTokenDelta)
      ? { historyTokenDelta: workingPrev.historyTokenDelta }
      : {}),
    ...(historyBudgetContext?.saturatedOverheadHold ? { provisionalCutoffHold: true } : {}),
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
    validateTailPlan(workingPrev.tailPlan, rawList, naturalPostCount, tailValidateCtxFor(workingPrev));
  const nativeTailPlanValidFallback =
    hasExistingNativeTailPlan &&
    !nativeTailPlanValidNatural &&
    validateTailPlan(
      workingPrev.tailPlan,
      rawList,
      workingPrev.tailPlan.postCount,
      tailValidateCtxFor(workingPrev)
    );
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
      if (
        validateTailPlan(
          workingPrev.tailPlan,
          rawList,
          workingPrev.tailPlan.postCount,
          tailValidateCtxFor(workingPrev)
        ) &&
        !cutsVerifiedChatTurn(rawList, rawCurrPart, workingPrev.tailPlan.postCount, ctx)
      ) {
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
  let reconcileShiftReason = null;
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
    if (unabsorbedRes.blockedByUnabsorbedPreChat && !unabsorbedRes.reconciled) {
      unresolvedReconciledSplit = true;
      reconcileShiftReason = 'unabsorbed_prechat_mismatch';
    } else if (unabsorbedRes.blockedByReconciled && !unabsorbedRes.reconciled) {
      unresolvedReconciledSplit = true;
      reconcileShiftReason = 'reconciled_split_unresolved';
    }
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
  const prevReconciledList = Array.isArray(workingPrev.reconciledInteriorFps)
    ? workingPrev.reconciledInteriorFps
    : [];
  const currNonFrozenFps = (() => {
    if (prevReconciledList.length === 0 && pulledBackInteriorFps.length === 0) return null;
    const rawScanStart = Math.min(
      currZone.preChatMessages.length,
      Math.max(0, workingFrozenPreChat.length - prevInsertedTailCount)
    );
    const rawScanEnd = currZone.preChatMessages.length + currZone.chatMessages.length;
    const fps = new Set();
    for (let i = rawScanStart; i < rawScanEnd; i++) {
      const m = rawList[i];
      if (!m || isJevcacheSyntheticMessage(m)) continue;
      fps.add(messageFingerprint(m));
    }
    return fps;
  })();
  const nextReconciledInteriorFps = (() => {
    if (!currNonFrozenFps) return [];
    const kept = [];
    const seen = new Set();
    for (const fp of [...prevReconciledList, ...pulledBackInteriorFps]) {
      if (!fp || seen.has(fp) || !currNonFrozenFps.has(fp)) continue;
      seen.add(fp);
      kept.push(fp);
    }
    return kept.length > 64 ? kept.slice(-64) : kept;
  })();
  const prevReconciledEnd = resolvePrevReconciledRawPreChatEnd(
    workingPrev,
    prevPartForBoundary,
    chatMessageIds
  );
  const reestablishedCurrReconciledEnd =
    !isSlidingWindow && !unresolvedReconciledSplit
      ? reestablishLeadingReconciledEnd(
          workingPrev,
          prevPartForBoundary,
          rawList,
          rawCurrPart,
          chatMessageIds
        )
      : null;
  const nextReconciledRawPreChatEnd =
    Number.isInteger(currPreChatSplitIdx) &&
    currPreChatSplitIdx > 0 &&
    currPreChatSplitIdx < rawCurrPart.chatStart
      ? currPreChatSplitIdx
      : Number.isInteger(reestablishedCurrReconciledEnd) &&
          reestablishedCurrReconciledEnd > 0 &&
          reestablishedCurrReconciledEnd < rawCurrPart.chatStart
        ? reestablishedCurrReconciledEnd
        : undefined;
  const routineReconciledSplitFor = (reason, fps = nextReconciledInteriorFps) => {
    if (
      !ROUTINE_RESET_REASONS.has(reason) ||
      reason === 'history_cutoff' ||
      unresolvedReconciledSplit ||
      !Number.isInteger(nextReconciledRawPreChatEnd) ||
      nextReconciledRawPreChatEnd <= 0 ||
      nextReconciledRawPreChatEnd >= rawCurrPart.chatStart
    ) {
      return null;
    }
    return {
      preChatSplitIdx: nextReconciledRawPreChatEnd,
      reconciledInteriorFps: fps,
    };
  };
  const reconciledLeadingEditedNonSliding = (() => {
    if (isSlidingWindow || unresolvedReconciledSplit) return false;
    const prevReconciled = Array.isArray(workingPrev.reconciledInteriorFps)
      ? workingPrev.reconciledInteriorFps.filter(Boolean)
      : [];
    const hasExplicitPrevBoundary = prevReconciledEnd != null;
    if (!hasExplicitPrevBoundary && prevReconciled.length === 0) return false;
    const prevRecSet = new Set(prevReconciled);
    const rawFrozenEnd = Math.max(0, workingFrozenPreChat.length - prevInsertedTailCount);
    const prevLeadStart = hasExplicitPrevBoundary ? prevReconciledEnd : rawFrozenEnd;
    const prevLeadReconciled = [];
    const prevRaw = workingPrev.lastRawMessages || [];
    for (let i = prevLeadStart; i < Math.min(prevZone.preChatMessages.length, prevRaw.length); i++) {
      const pm = prevRaw[i];
      if (!pm || isJevcacheSyntheticMessage(pm)) continue;
      const fp = messageFingerprint(pm);
      if (hasExplicitPrevBoundary || prevRecSet.has(fp)) prevLeadReconciled.push({ msg: pm, fp });
    }
    if (prevLeadReconciled.length === 0) return false;
    const currLeadStart = reestablishedCurrReconciledEnd ?? prevLeadStart;
    const currLeadFps = new Set();
    const currLeadMsgs = [];
    for (let i = currLeadStart; i < currZone.preChatMessages.length; i++) {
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
  if (!reconcileShiftReason && reconciledLeadingEditedNonSliding) {
    reconcileShiftReason = 'reconciled_leading_edited';
  }
  const reconciledLeadingRange = (() => {
    if (isSlidingWindow || unresolvedReconciledSplit || !reconciledLeadingEditedNonSliding) {
      return null;
    }
    const prevRecSet = new Set(
      Array.isArray(workingPrev.reconciledInteriorFps)
        ? workingPrev.reconciledInteriorFps.filter(Boolean)
        : []
    );
    const hasExplicitPrevBoundary = prevReconciledEnd != null;
    if (!hasExplicitPrevBoundary && prevRecSet.size === 0) return null;
    const rawFrozenEnd = Math.max(0, workingFrozenPreChat.length - prevInsertedTailCount);
    const prevLeadStart = hasExplicitPrevBoundary ? prevReconciledEnd : rawFrozenEnd;
    const prevRaw = workingPrev.lastRawMessages || [];
    const prevPreLen = Math.min(prevZone.preChatMessages.length, prevRaw.length);
    const currPreLen = currZone.preChatMessages.length;
    if (
      !(currPreLen < prevPreLen && currPreLen >= prevLeadStart) ||
      currZone.chatMessages.length <= prevZone.chatMessages.length
    ) {
      return null;
    }
    for (let i = prevLeadStart; i < currPreLen; i++) {
      const pm = prevRaw[i];
      const cm = rawList[i];
      if (
        !pm ||
        !cm ||
        isJevcacheSyntheticMessage(pm) ||
        isJevcacheSyntheticMessage(cm) ||
        messageFingerprint(pm) !== messageFingerprint(cm)
      ) {
        return null;
      }
    }
    for (let i = currPreLen; i < prevPreLen; i++) {
      const pm = prevRaw[i];
      if (
        !pm ||
        isJevcacheSyntheticMessage(pm) ||
        (!hasExplicitPrevBoundary && !prevRecSet.has(messageFingerprint(pm)))
      ) {
        return null;
      }
    }
    return { start: currPreLen, end: prevPreLen };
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
  const {
    idByRawIdx: currTurnIdByRawIdx,
    activeIds: activeTurnIds,
    activeOrder: activeTurnOrder,
  } = buildSlidingTurnIdentityMap(rawList, currZone);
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
  if (reroll.isReroll && workingPrev.tailPlan?.slots?.some((s) => s?.churnKeep)) {
    const planKeepKeys = new Set();
    for (const s of workingPrev.tailPlan.slots) {
      if (!s?.churnKeep) continue;
      const k = tailChurnKey(s.role, s.signature);
      if (k) planKeepKeys.add(k);
    }
    if (planKeepKeys.size > 0) {
      for (const [k, i] of tailChurnIndices(currZone.postMessages)) {
        if (i >= 0 && planKeepKeys.has(k) && !keeps.indices.has(i)) {
          keeps.indices.add(i);
          keeps.tokens += historyTokens([currZone.postMessages[i]]);
        }
      }
    }
  }
  ctx.churnKeepIndices = keeps.indices;
  const tailInvalidDiag = {};
  if (tailOptEnabled && (currTailCheckCount || tailPlanPostCount || workingPrev.tailPlan || workingPrev.frozenTailSlots?.length)) {
    if (
      workingPrev.tailPlan &&
      (!hasActiveSlots || !currTailCheckCount ||
        validateTailPlan(
          workingPrev.tailPlan,
          rawList,
          currTailCheckCount,
          tailValidateCtxFor(workingPrev),
          tailInvalidDiag
        ))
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
        null,
        hasActiveLorebookBeforePostFor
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
        hasActiveLorebookBeforePostFor,
        resetReason: 'tail_plan_invalidated',
        authCooldownActive,
        priorTailPlan: workingPrev?.tailPlan || null,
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
        tailValidateCtxFor(workingPrev)
      );

      excludeChurnKeeps(analysis, currZone.postMessages, keeps.indices);
      carryPriorChurnUpdateModes(
        analysis,
        currZone.postMessages,
        workingPrev?.tailPlan,
        workingPrev?.tailChurnModes
      );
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
          const nextModes = syncChurnModesFromLayoutDecisions(
            workingPrev.tailChurnModes,
            analysis,
            layoutRes.decisions
          );
          if (nextModes !== workingPrev.tailChurnModes) {
            workingPrev = { ...workingPrev };
            if (nextModes) workingPrev.tailChurnModes = nextModes;
            else delete workingPrev.tailChurnModes;
          }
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
          const hasActiveLbChat = Boolean(hasActiveLorebookBeforePostFor?.(workingPrev));
          const priorEndsWithAssistantChat =
            !hasActiveLbChat &&
            (
              currZone.chatMessages.at(-1) ??
              (isSlidingWindow ? workingFrozenPreChat : workingFrozenSentPrefix).at(-1)
            )?.role === 'assistant';
          plannedPost = buildFrozenTailSlotsFromPlan(planned, rawList, {
            dynamicAppend: true,
            rawPostMessages: currZone.postMessages,
            hasPriorNonSystem: hasPriorNonSystemChat,
            priorEndsWithAssistant: priorEndsWithAssistantChat,
            hoistToTop,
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
    const hasActiveLb = Boolean(hasActiveLorebookBeforePostFor?.(workingPrev));
    const priorEndsWithAssistant =
      !hasActiveLb &&
      (
        currZone.chatMessages.at(-1) ??
        (isSlidingWindow ? workingFrozenPreChat : workingFrozenSentPrefix).at(-1)
      )?.role === 'assistant';
    // Keep Call #1's exact partition so the budget pass sees only remaining cards.
    const parted = plannedPost ?? partitionPostMessagesByTailPlan(rawPost, activeTailPlan, {
      hasPriorNonSystem,
      priorEndsWithAssistant,
      hoistToTop,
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
        priorEndsWithAssistant,
        chatMessageIds,
        chatMeta,
        activeTurnIndexInPost: activeIdxInPost,
        hoistToTop,
        churnModes: workingPrev.tailChurnModes,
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

  let churnObs = null;
  let churnHitKeys = null;
  let preRecoveryTailChurn = null;
  let recoveryCommitted = false;
  const advanceChurnRecovery = () => {
    if (!tailOptEnabled || reroll.isReroll || isContinue || !workingPrev.tailChurn) return;
    const rec = observeTailChurnRecovery(
      workingPrev.tailChurn,
      currZone.postMessages,
      prevZone.postMessages,
      {
        chatMessageIds,
        chatMeta,
        activeTurnIndexInPost: activeIdxInPost,
        hitKeys: churnHitKeys,
      }
    );
    churnObs = rec;
    if (rec.observedCount > 0) {
      if (!recoveryCommitted) {
        preRecoveryTailChurn = { ...workingPrev.tailChurn };
        recoveryCommitted = true;
      }
      workingPrev = { ...workingPrev };
      const capturedModes = collectTailChurnModes(
        workingPrev.tailChurnModes,
        workingPrev.tailChurn,
        activeFrozenTailSlots,
        activeTailPlan?.slots
      );
      if (capturedModes) workingPrev.tailChurnModes = capturedModes;
      else delete workingPrev.tailChurnModes;
      if (Object.keys(rec.next).length) workingPrev.tailChurn = rec.next;
      else delete workingPrev.tailChurn;
      if (rec.recoveredKeys.size > 0 && activeTailPlan) {
        activeTailPlan = reconcileTailPlanWithChurn(activeTailPlan, workingPrev.tailChurn);
      }
    }
  };
  const advanceChurn = (postPart, stats = [], deltaTokByNeg, { allowRecovery = true } = {}) => {
    for (const stat of stats) stat.deltaTok = deltaTokByNeg?.get(stat.neg) ?? 0;
    if (!tailOptEnabled || reroll.isReroll || isContinue) return;
    if (!stats.length && !workingPrev.tailChurn) return;
    const hitKeys = new Set();
    const next = observeTailChurn(
      workingPrev.tailChurn,
      stats,
      activeFrozenTailSlots,
      currZone.postMessages,
      postPart.matchedByNegOffset,
      hitKeys
    );
    churnHitKeys = hitKeys;
    workingPrev = { ...workingPrev };
    const capturedModes = collectTailChurnModes(
      workingPrev.tailChurnModes,
      next,
      activeFrozenTailSlots,
      activeTailPlan?.slots
    );
    if (capturedModes) workingPrev.tailChurnModes = capturedModes;
    else delete workingPrev.tailChurnModes;
    if (Object.keys(next).length) workingPrev.tailChurn = next;
    else delete workingPrev.tailChurn;
    if (allowRecovery) advanceChurnRecovery();
  };
  const persistedTailPlan = () => reconcileTailPlanWithChurn(activeTailPlan, workingPrev.tailChurn);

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
      ...(churnObs?.recoveredKeys?.size > 0
        ? { churnRecoveredSlots: churnObs.recoveredKeys.size }
        : {}),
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
            if (keptTailDiag && churnObs?.observedCount > 0) {
              keptTailDiag.churnKeepMaxChangePct = churnObs.maxChangePct;
              keptTailDiag.churnKeepCalmStreak = churnObs.maxCalmStreak;
            }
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
      historyBudgetContext: activeBudgetContext,
      unresolvedReconciledSplit: unresolvedReconciledSplit || reconciledLeadingEditedNonSliding,
      reconcileShiftReason,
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
        activeTailPlan,
        hasActiveLorebookBeforePostFor,
        routineReconciledSplitFor(preReset.reason)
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
        hasActiveLorebookBeforePostFor,
        resetReason: preReset.reason,
        authCooldownActive,
        priorTailPlan: workingPrev?.tailPlan || null,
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
          ...((settings ?? DEFAULT_SETTINGS).debugLogging && preReset.deltaGraceReset
            ? { deltaGraceReset: true }
            : {}),
          ...(settings?.debugLogging && preReset.contextShiftReason
            ? { contextShiftReason: preReset.contextShiftReason }
            : {}),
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
      retireReconciledLeadingLedgerItems(nextLedger);
      const { pinnedTurns, anchoredTurns } = partitionSlidingLedgerTurns(
        nextLedger,
        activeTurnIds,
        activeUser.id,
        activeTurnOrder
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
        settings?.insertPosition || 'before_last_user',
        currTurnIdByRawIdx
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
        preChatSplitIdx: currPreChatSplitIdx ?? nextReconciledRawPreChatEnd ?? null,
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
      tailPlan: persistedTailPlan(),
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
      reconciledRawPreChatEnd: nextReconciledRawPreChatEnd,
      turnHistory: nextTurnHistory,
      blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
      ledger: nextLedger,
    };
    if (!nextScopeState.reconciledInteriorFps) delete nextScopeState.reconciledInteriorFps;
    if (!nextScopeState.reconciledRawPreChatEnd) delete nextScopeState.reconciledRawPreChatEnd;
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
      ...(recoveryCommitted ? { _preRecoveryTailChurn: preRecoveryTailChurn } : {}),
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
    reconciledLeadingRange,
    reconciledInteriorFps: workingPrev.reconciledInteriorFps,
    prevFrozenPreChatEnd:
      prevReconciledEnd ?? Math.max(0, workingFrozenPreChat.length - prevInsertedTailCount),
    hasExplicitPrevReconciledBoundary: prevReconciledEnd != null,
    postCountOverride,
    debugLogging: settings?.debugLogging !== false,
  });
  const effectiveReconciledInteriorFps = (() => {
    const paired = Array.isArray(diffSummary.reconciledPairedCurrFps)
      ? diffSummary.reconciledPairedCurrFps.filter(Boolean)
      : [];
    if (paired.length === 0 || !currNonFrozenFps) return nextReconciledInteriorFps;
    const merged = [...nextReconciledInteriorFps];
    const seen = new Set(merged);
    for (const fp of paired) {
      if (seen.has(fp) || !currNonFrozenFps.has(fp)) continue;
      seen.add(fp);
      merged.push(fp);
    }
    return merged.length > 64 ? merged.slice(-64) : merged;
  })();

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
  const preJevBudgetContext = activeBudgetContext
    ? {
        ...activeBudgetContext,
        projectedContextTokens: Math.max(
          activeBudgetContext.projectedContextTokens,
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
    unresolvedReconciledSplit:
      unresolvedReconciledSplit ||
      (reconciledLeadingEditedNonSliding &&
        !(reconciledLeadingRange && diffSummary.reconciledLeadingFullyPaired === true)),
    reconcileShiftReason,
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
      activeTailPlan,
      hasActiveLorebookBeforePostFor,
      routineReconciledSplitFor(preReset.reason, effectiveReconciledInteriorFps)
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
      hasActiveLorebookBeforePostFor,
      resetReason: preReset.reason,
      authCooldownActive,
      priorTailPlan: workingPrev?.tailPlan || null,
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
        ...((settings ?? DEFAULT_SETTINGS).debugLogging && preReset.deltaGraceReset
          ? { deltaGraceReset: true }
          : {}),
        ...(settings?.debugLogging && preReset.contextShiftReason
          ? { contextShiftReason: preReset.contextShiftReason }
          : {}),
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
      retireReconciledLeadingLedgerItems(nextLedger);
      const { pinnedTurns, anchoredTurns } = partitionSlidingLedgerTurns(
        nextLedger,
        activeTurnIds,
        activeUser.id,
        activeTurnOrder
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
        settings?.insertPosition || 'before_last_user',
        currTurnIdByRawIdx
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
        preChatSplitIdx: currPreChatSplitIdx ?? nextReconciledRawPreChatEnd ?? null,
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
      tailPlan: persistedTailPlan(),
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
        effectiveReconciledInteriorFps.length > 0 ? effectiveReconciledInteriorFps : undefined,
      reconciledRawPreChatEnd: nextReconciledRawPreChatEnd,
      turnHistory: nextTurnHistory,
      blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
      ledger: nextLedger,
    };
    if (!nextScopeState.reconciledInteriorFps) delete nextScopeState.reconciledInteriorFps;
    if (!nextScopeState.reconciledRawPreChatEnd) delete nextScopeState.reconciledRawPreChatEnd;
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
      ...(recoveryCommitted ? { _preRecoveryTailChurn: preRecoveryTailChurn } : {}),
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
    preChatSplitIdx: currPreChatSplitIdx ?? nextReconciledRawPreChatEnd ?? null,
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
      activeTailPlan,
      hasActiveLorebookBeforePostFor,
      routineReconciledSplitFor(postReset.reason, effectiveReconciledInteriorFps)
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
    retireReconciledLeadingLedgerItems(nextLedger);
    const parted = partitionSlidingLedgerTurns(
      nextLedger,
      activeTurnIds,
      activeUser.id,
      activeTurnOrder
    );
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
        fromReconciledLeading: Boolean(item.fromReconciledLeading),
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
    const hashSecKey = `${info.hash}\0${info.sectionOrigin || ''}\0${info.fromReconciledLeading ? '1' : '0'}`;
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
    if (!activeBudgetContext) return maxDeltaTokens;
    const deltaAdd = Number(extraDeltaTokens) || 0;
    const projected = Math.max(
      activeBudgetContext.projectedContextTokens + deltaAdd,
      assembledBaseTok + (deltaAdd > 0 ? deltaAdd + 4 : 0)
    );
    return resolveEffectiveMaxDeltaTokens(settings, {
      ...activeBudgetContext,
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
  let budgetTightenDiag = null;
  let candLimit = effectiveLimitFor(builtDelta.deltaTokens);
  if (builtDelta.deltaText && prevDeltaTok + builtDelta.deltaTokens > candLimit) {
    const collectTightenDiag = Boolean((settings ?? DEFAULT_SETTINGS).debugLogging);
    const origDeltaTok = builtDelta.deltaTokens;
    const initialExcessTok = prevDeltaTok + origDeltaTok - candLimit;
    let diagActiveEntries = 0;
    let diagMemoryEntries = 0;
    let diagBelowMinTok = 0;
    let diagNoSmallerCand = 0;
    let diagNoAltLevel = 0;
    let diagAlreadySmallest = 0;
    let diagRatioBlocked = 0;
    let diagTokNotReduced = 0;
    let diagEligible = 0;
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
    const BUDGET_TIGHTEN_MIN_ENTRY_TOKENS = 250;
    let candidateDelta = builtDelta;
    let iter = 0;
    const maxIters = Math.max(1, resolvedEntries.length * 4);
    while (iter < maxIters && prevDeltaTok + candidateDelta.deltaTokens > candLimit) {
      iter += 1;
      const excess = prevDeltaTok + candidateDelta.deltaTokens - candLimit;
      const eligible = [];
      const countStats = collectTightenDiag && iter === 1;
      if (countStats) diagActiveEntries = candidateDelta.activeEntryIndices.length;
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
        if (countStats) diagMemoryEntries += 1;
        const currentTok = estimateTokens(entry.blockText);
        const origRec = saved.get(entry);
        const origSelectedTok = origRec ? origRec.selectedTok : currentTok;
        if (!countStats && origSelectedTok < BUDGET_TIGHTEN_MIN_ENTRY_TOKENS) {
          continue;
        }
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
        if (smallerCands.length === 0) {
          if (countStats) {
            diagNoSmallerCand += 1;
            const altCands = (Array.isArray(entry.hunk?.candidates) ? entry.hunk.candidates : [])
              .filter((c) => c && c.text && c.level !== entry.selectedCandidate.level);
            if (altCands.length === 0) {
              diagNoAltLevel += 1;
            } else {
              const shorterCands = altCands.filter((c) => c.text.length < selectedLen);
              if (shorterCands.length === 0) {
                diagAlreadySmallest += 1;
              } else if (!shorterCands.some((c) => c.text.length < selectedLen * 0.75)) {
                diagRatioBlocked += 1;
              } else {
                diagTokNotReduced += 1;
              }
            }
          }
          continue;
        }
        if (origSelectedTok < BUDGET_TIGHTEN_MIN_ENTRY_TOKENS) {
          if (countStats) diagBelowMinTok += 1;
          continue;
        }
        if (countStats) diagEligible += 1;
        const smallestItem = smallerCands.reduce(
          (best, item) => (item.tok < best.tok ? item : best),
          smallerCands[0]
        );
        const smallestTok = smallestItem.tok;
        if (!saved.has(entry) && smallestTok > oversizedMinTok) {
          oversizedMinTok = smallestTok;
        }
        eligible.push({ entry, smallerCands, currentTok, smallestTok, smallestItem });
      }
      if (eligible.length === 0) break;
      eligible.sort(
        (a, b) => b.currentTok - b.smallestTok - (a.currentTok - a.smallestTok)
      );
      const { entry, smallerCands, currentTok, smallestItem } = eligible[0];
      let chosen = null;
      const byDescTok = [...smallerCands].sort((a, b) => b.tok - a.tok);
      for (const item of byDescTok) {
        if (currentTok - item.tok >= excess) {
          chosen = item;
          break;
        }
      }
      if (!chosen) chosen = smallestItem;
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
    const safetyDiag = collectTightenDiag ? {} : null;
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
        frozenTailSlotContents,
        safetyDiag
      )
    ) {
      builtDelta = candidateDelta;
      budgetTightenedCount = saved.size;
      if (collectTightenDiag) {
        budgetTightenDiag = {
          stop: 'applied',
          activeEntries: diagActiveEntries,
          memoryEntries: diagMemoryEntries,
          belowMinTok: diagBelowMinTok,
          noSmallerCand: diagNoSmallerCand,
          eligible: diagEligible,
          attempted: saved.size,
          excessTok: initialExcessTok,
          savedTok: origDeltaTok - builtDelta.deltaTokens,
        };
      }
    } else {
      if (saved.size > 0) {
        for (const [entry, orig] of saved.entries()) {
          entry.selectedCandidate = orig.selectedCandidate;
          entry.blockText = orig.blockText;
          entry.spanWidth = orig.spanWidth;
        }
      }
      if (collectTightenDiag) {
        const stop =
          saved.size === 0
            ? 'no_eligible'
            : prevDeltaTok + candidateDelta.deltaTokens > candLimit
              ? 'insufficient_savings'
              : 'unsafe';
        budgetTightenDiag = {
          stop,
          activeEntries: diagActiveEntries,
          memoryEntries: diagMemoryEntries,
          belowMinTok: diagBelowMinTok,
          noSmallerCand: diagNoSmallerCand,
          eligible: diagEligible,
          attempted: saved.size,
          excessTok: initialExcessTok,
          ...(stop === 'unsafe' && safetyDiag?.reason ? { safetyReason: safetyDiag.reason } : {}),
        };
      }
    }
    if (collectTightenDiag && budgetTightenDiag && diagNoSmallerCand > 0) {
      budgetTightenDiag.noSmallerReasons = {
        noAltLevel: diagNoAltLevel,
        alreadySmallest: diagAlreadySmallest,
        ratioBlocked: diagRatioBlocked,
        tokNotReduced: diagTokNotReduced,
      };
    }
  }

  const { turnItems, deltaText, deltaTokens } = builtDelta;
  advanceChurn(postPart, diffSummary.tailSlotStats, builtDelta.deltaTokByNeg, { allowRecovery: false });
  const projectedDeltaTok = prevDeltaTok + deltaTokens;
  const effectiveMaxDeltaTokens = effectiveLimitFor(deltaTokens);
  const protectedPrefixTok = historyTokens(
    isSlidingWindow ? workingFrozenPreChat : workingFrozenSentPrefix
  );
  const assembledWithDeltaTok =
    assembledBaseTok + (deltaTokens > 0 ? deltaTokens + 4 : 0);
  const deltaExcessTok = projectedDeltaTok - effectiveMaxDeltaTokens;
  const deltaGraceCap = Math.min(1000, Math.round(effectiveMaxDeltaTokens * 0.04));
  const graceBudget = Number(activeBudgetContext?.historyBudget);
  const graceBudgetEligible =
    Number.isFinite(graceBudget) &&
    graceBudget >= 100000 &&
    activeBudgetContext?.reactiveOnly !== true;
  const ordinaryGraceSafe =
    graceBudgetEligible &&
    assembledWithDeltaTok <= graceBudget &&
    deltaExcessTok <= deltaGraceCap;
  // Explicitly scoped saturated active-cutoff ultra-micro tolerance (e.g. C07 200K 12-tok overflow):
  // requires >=180K budget, active historyCutoff, >=120K protected prefix, <=1.08x budget, and <=500 tok excess.
  const saturatedCutoffGraceSafe =
    graceBudgetEligible &&
    graceBudget >= 180000 &&
    activeBudgetContext?.historyCutoffActive === true &&
    protectedPrefixTok >= 120000 &&
    assembledWithDeltaTok <= graceBudget * 1.08 &&
    deltaExcessTok <= Math.min(500, deltaGraceCap);
  const saturatedHoldTooLarge =
    activeBudgetContext?.saturatedOverheadHold === true &&
    Number.isFinite(graceBudget) &&
    graceBudget > 0 &&
    assembledWithDeltaTok > graceBudget * 1.10;
  const allowOneShotDeltaGrace =
    Boolean(deltaText) &&
    !saturatedHoldTooLarge &&
    deltaExcessTok > 0 &&
    maxDeltaTokens >= 16000 &&
    !nextLedger.deltaGracePending &&
    prevDeltaTok <= effectiveMaxDeltaTokens &&
    protectedPrefixTok >= 80000 &&
    (ordinaryGraceSafe || saturatedCutoffGraceSafe);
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
      ...(allowOneShotDeltaGrace ? { deltaGraceUsedTok: deltaExcessTok } : {}),
      ...(budgetTightenedCount > 0 ? { budgetTightenedCount } : {}),
      ...(budgetTightenDiag ? { budgetTightenDiag } : {}),
      ...(overflowFallbackCount > 0 ? { overflowFallbackCount, overflowFallbackTok } : {}),
      ...(oversizedMinTok > 0 && projectedDeltaTok > effectiveMaxDeltaTokens
        ? { oversizedMinTok }
        : {}),
    });
  }
  const finalizedJev = finalizeJevTracker(jevTracker);

  // Check if adding this delta would cross the break-even token ceiling right now.
  if (
    saturatedHoldTooLarge ||
    (deltaText && projectedDeltaTok > effectiveMaxDeltaTokens && !allowOneShotDeltaGrace)
  ) {
    const rebaseReason =
      deltaText && projectedDeltaTok > effectiveMaxDeltaTokens && !allowOneShotDeltaGrace
        ? 'delta_tokens_limit_projected'
        : 'saturated_hold_assembled_limit';
    const fresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      rebaseReason,
      workingPrev,
      nextBlueprint,
      chatMeta,
      detectedShiftedPostCount,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      activeTailPlan,
      hasActiveLorebookBeforePostFor,
      routineReconciledSplitFor(rebaseReason, effectiveReconciledInteriorFps)
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    const diag = buildDiag(diffSummary, postPart, slidingPinnedTurns.length);
    delete diag.newlyDynamicFrozen;
    return {
      outcome: 'auto_rebase',
      reason: rebaseReason,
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

  advanceChurnRecovery();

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
      insertPos,
      currTurnIdByRawIdx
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
    if (allowOneShotDeltaGrace) nextLedger.deltaGracePending = true;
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
    tailPlan: persistedTailPlan(),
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
      effectiveReconciledInteriorFps.length > 0 ? effectiveReconciledInteriorFps : undefined,
    reconciledRawPreChatEnd: nextReconciledRawPreChatEnd,
    turnHistory: threeTurnProfile.nextTurnHistory,
    blueprint: nextBlueprint,
    ledger: nextLedger,
  };
  if (!nextScopeState.reconciledInteriorFps) delete nextScopeState.reconciledInteriorFps;
  if (!nextScopeState.reconciledRawPreChatEnd) delete nextScopeState.reconciledRawPreChatEnd;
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
    ...(recoveryCommitted ? { _preRecoveryTailChurn: preRecoveryTailChurn } : {}),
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
