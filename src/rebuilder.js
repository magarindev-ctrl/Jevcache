import {
  DEFAULT_SETTINGS,
  LEDGER_VERSION,
  LOREBOOK_ISOLATION_VERSION,
  DELTA_TAGS,
  SOURCE_CATEGORY_LABELS,
  estimateTokens,
  hasUsableProviderConfig,
  hashText,
  resolveApiProvider,
} from './config.js';
import {
  DELTA_MSG_NAME,
  TAIL_PLAN_VERSION,
  BASELINE_TAIL_OPT_MIN_TOKENS,
  cloneMessage,
  cloneMessages,
  messageFingerprint,
  rawMessagesHash,
  isDeltaMessage,
  isLorebookPoolMessage,
  isJevcacheSyntheticMessage,
  getTurnMessageId,
  partitionMessages,
  findActiveTurn,
  detectContinueRequest,
  detectShiftedPostSuffix,
  validateDetectedPostCount,
  promotePreChatMessages,
  sealPostPreChatSystemRoles,
  analyzeShiftedTailSlots,
  analyzeSingleTurnTailSlots,
  insertFrozenTailSlotsIntoPreChat,
  countPreChatInsertedTailSlots,
  partitionPostMessagesByTailPlan,
  freezeHeavyKeptTailSlots,
  validateTailPlan,
  detectReroll,
  detectRewrittenHistory,
  alignSlidingChatCorrespondence,
  syncCacheBreakpointsFromRaw,
} from './scope.js';
import {
  extractDynamicLorebooksFromPreChat,
  createEmptyLorebookPool,
  evaluateLorebookPoolTransition,
  collectPinnedLorebookPoolMessages,
} from './lorebook.js';
import {
  extractPrefixZone,
  checkFastPath,
  extractPrefixDiff,
  hasFrozenTailSlotChanges,
  extractFrozenTailSlotDiffs,
  findCommonPrefix,
  extractStableFieldIds,
  encodeFieldToken,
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
export function validateLedgerIntegrity(ledger, activeChatIds, { frozenSentPrefix = null } = {}) {
  if (!ledger || ledger.version !== LEDGER_VERSION || !Array.isArray(ledger.turns)) {
    return { valid: false, reason: 'ledger_schema_invalid' };
  }
  if (ledger.turns.length === 0) {
    return { valid: true, reason: null };
  }

  // Filter turns whose anchored user message is still inside the active prompt window,
  // OR whose delta remains verified verbatim inside `frozenSentPrefix` (prefix-pinned evicted
  // sliding turns or split-range baked early turns, H3-R7, H3-R8).
  const hasPrefixVerify = Array.isArray(frozenSentPrefix);
  const isPinnedOrBakedPresent = (t) => {
    if (!t || !(t.pinnedToPrefix || t.bakedInFrozenPreChat)) return false;
    if (!t.text) return true;
    if (!hasPrefixVerify) return true;
    return frozenSentPrefix.some((m) => m && typeof m.content === 'string' && m.content.includes(t.text));
  };
  const survivingTurns = activeChatIds
    ? ledger.turns.filter((t) => t && t.id && (activeChatIds.has(t.id) || isPinnedOrBakedPresent(t)))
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

/**
 * Build a human/LLM-friendly source label combining Jev's category + deterministic structural hints.
 */
function buildSourceLabel(hunk, decision, selectedCandidate = null) {
  const catLabel = SOURCE_CATEGORY_LABELS[decision.sourceCategory] || SOURCE_CATEGORY_LABELS.other_dynamic;
  const mdParts = [];
  const plainParts = [];
  if (hunk.hints?.matchedLorebook) {
    mdParts.push(`\`${hunk.hints.matchedLorebook}\``);
    plainParts.push(hunk.hints.matchedLorebook);
  }
  const structDisplay =
    selectedCandidate?.containerDisplayPath ||
    hunk.hints?.containerDisplayPath ||
    (selectedCandidate?.enclosingTag
      ? `<${selectedCandidate.enclosingTag}>`
      : hunk.hints?.enclosingTag
        ? `<${hunk.hints.enclosingTag}>`
        : selectedCandidate?.enclosingHeading || hunk.hints?.enclosingHeading || '');
  if (structDisplay) {
    mdParts.push(`\`${structDisplay}\``);
    plainParts.push(structDisplay);
  }
  const ownerDisplay =
    selectedCandidate?.ownerDisplayLabel ||
    selectedCandidate?.ownerLabel ||
    hunk.hints?.ownerDisplayLabel ||
    '';
  const subSectionDisplay =
    selectedCandidate?.subSectionDisplayLabel ||
    hunk.hints?.subSectionDisplayLabel ||
    '';
  if (ownerDisplay && !structDisplay.toLowerCase().includes(ownerDisplay.toLowerCase())) {
    const labelWithSub = subSectionDisplay ? `${ownerDisplay} > ${subSectionDisplay}` : ownerDisplay;
    mdParts.push(`[${labelWithSub}]`);
    plainParts.push(`[${labelWithSub}]`);
  } else if (subSectionDisplay && !structDisplay.toLowerCase().includes(subSectionDisplay.toLowerCase())) {
    mdParts.push(`[${subSectionDisplay}]`);
    plainParts.push(`[${subSectionDisplay}]`);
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
    plainOrigin,
  };
}

const STRUCTURED_STATE_CATEGORIES = new Set([
  'status_tracker',
  'character_state',
  'world_state',
  'rules_constraint',
]);

/**
 * Build a stable ledger key for a relocated block so future updates to the same block
 * produce `update` + `replaces` instead of duplicates, while keeping every distinct
 * owner/container/field isolated and maintaining exact cross-granularity coverage links.
 */
function buildBlockIdentity(hunk, decision, selectedCandidate) {
  const isExplicitRootRemoval = Boolean(
    hunk.changeKind === 'removed' &&
      hunk.removedMeta?.explicitRootScope &&
      !hunk.removedMeta?.containerInstanceId
  );
  const tag = isExplicitRootRemoval ? '' : selectedCandidate?.enclosingTag || hunk.hints?.enclosingTag || '';
  const heading = isExplicitRootRemoval
    ? ''
    : selectedCandidate?.enclosingHeading || hunk.hints?.enclosingHeading || '';
  const instanceId = isExplicitRootRemoval
    ? ''
    : selectedCandidate?.containerInstanceId || hunk.hints?.containerInstanceId || '';
  const lore = hunk.hints?.matchedLorebook || '';
  const structAnchor = instanceId || tag || heading;
  // Combine lorebook hint with structural container instance path so two distinct instances
  // (`Member[id=alice]` vs `Member[id=bob]`) matching the same Lorebook never collapse!
  const containerAnchor =
    lore && structAnchor
      ? lore === structAnchor
        ? structAnchor
        : `lore:${encodeFieldToken(lore)}:${structAnchor}`
      : lore || structAnchor;
  const anchor = containerAnchor || hunk.hints?.stableKeySeed || hunk.id;
  // Persistent identity uses Epoch-stable message identity (`stableMessageId`) and excludes volatile
  // Jev `sourceCategory` so dynamic lorebook insertion shifts (`2 -> 3 -> 2`) and Jev category flips
  // (`status_tracker -> persona_character -> status_tracker`) keep continuous history (H1-R31).
  const stableMsgId =
    hunk.stableMessageId ||
    (hunk.isFrozenTailSlot ? `slot${Math.abs(hunk.messageIndex)}` : `idx${hunk.messageIndex}`);
  const baseScope = `msg:${hunk.role}:${stableMsgId}`;
  const wholeMessageKey = `${baseScope}:__msg__`;
  const scopePrefix = containerAnchor ? `${baseScope}:${containerAnchor}` : baseScope;
  const containerKey = containerAnchor ? scopePrefix : null;

  // Collect all enclosing ancestor container keys (for L0/L1 <-> L2 <-> L3 <-> L4 bidirectional invalidation)
  const rawAncestors = Array.isArray(selectedCandidate?.ancestorContainerIds)
    ? selectedCandidate.ancestorContainerIds
    : structAnchor
      ? [structAnchor]
      : [];
  const ancestorSet = new Set();
  if (containerKey) ancestorSet.add(containerKey);
  for (const ancId of rawAncestors) {
    if (!ancId) continue;
    ancestorSet.add(`${baseScope}:${ancId}`);
    if (lore && lore !== ancId) {
      ancestorSet.add(`${baseScope}:lore:${encodeFieldToken(lore)}:${ancId}`);
    }
  }
  ancestorSet.add(wholeMessageKey);
  const ancestorContainerKeys = [...ancestorSet];

  // Dedicated removal event identity (`${scopePrefix}:removed:...`): NEVER share L2/L3/L4
  // container keys, keep distinct removed owners/fields isolated in the same turn, forbid
  // past removal-notice `ref` reuse, and prevent partial deletions from superseding a parent
  // container (H1-R33).
  if (hunk.changeKind === 'removed') {
    const rm = hunk.removedMeta || null;
    const allScopes = rm
      ? [rm, ...(Array.isArray(rm.extraScopes) ? rm.extraScopes : [])]
      : [];
    const removedOwners = [];
    const seenOwnerKeys = new Set();
    const removedSpecs = [];
    const removedSubs = [];
    const seenSubs = new Set();
    let anyOverflow = false;
    for (const s of allScopes) {
      if (!s) continue;
      if (s.removedFieldCoverage === 'overflow') anyOverflow = true;
      for (const o of Array.isArray(s.removedOwners) ? s.removedOwners : []) {
        if (o?.key && !seenOwnerKeys.has(o.key)) {
          seenOwnerKeys.add(o.key);
          removedOwners.push(o);
        }
      }
      for (const sp of Array.isArray(s.removedFieldSpecs) ? s.removedFieldSpecs : []) {
        removedSpecs.push(s.containerInstanceId ? `${s.containerInstanceId}:${sp}` : sp);
      }
      for (const ss of Array.isArray(s.removedSubScopes) ? s.removedSubScopes : []) {
        if (!seenSubs.has(ss)) {
          seenSubs.add(ss);
          removedSubs.push(ss);
        }
      }
    }
    const detailTok =
      removedSpecs.length > 0 && !anyOverflow
        ? `:f:${hashText(removedSpecs.join('|'))}`
        : `:h:${hashText(String(hunk.beforeText || '').trim().slice(0, 200))}`;
    let remKey;
    if (hunk.isWholeMessageRemoved) {
      remKey = `${wholeMessageKey}:removed:${hashText(String(hunk.beforeText || '').slice(0, 200))}`;
    } else if (removedOwners.length === 1) {
      const owTok = encodeFieldToken(removedOwners[0].key);
      const subTok = removedSubs.length === 1 ? `:sub:${encodeFieldToken(removedSubs[0])}` : '';
      remKey = `${scopePrefix}:removed:owner:${owTok}${subTok}${detailTok}`;
    } else if (removedOwners.length > 1) {
      const owToks = removedOwners.map((o) => encodeFieldToken(o.key)).join(',');
      remKey = `${scopePrefix}:removed:owners:${owToks}${detailTok}`;
    } else if (removedSpecs.length > 0) {
      remKey = `${scopePrefix}:removed:fields:${hashText(removedSpecs.join('|'))}`;
    } else {
      remKey = `${scopePrefix}:removed:span:${hashText(String(hunk.beforeText || '').trim().slice(0, 200))}`;
    }
    return {
      key: remKey,
      containerKey: null,
      ancestorContainerKeys,
      coveredFieldKeys: null,
      isRemovalNotice: true,
      allowCrossKeyContentRef: false,
    };
  }

  // Additive chronological entries and distinct RAG memory episodes inside a frozen rolling tail
  // slot must NOT overwrite/supersede each other merely because they landed at the same line index;
  // key them by content-prefix hash so each episode keeps its own identity and hits `mode: 'ref'`
  // when re-retrieved at any line position!
  if (
    hunk.isFrozenTailSlot &&
    (hunk.changeKind === 'added' || decision.sourceCategory === 'memory_summary') &&
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph')
  ) {
    const stableAnchor = containerAnchor || 'mem';
    return {
      key: `${baseScope}:${stableAnchor}:${hashText(selectedCandidate.text.slice(0, 64))}`,
      containerKey: null,
      ancestorContainerKeys: decision.sourceCategory === 'memory_summary' ? null : ancestorContainerKeys,
      coveredFieldKeys: null,
      allowCrossKeyContentRef: decision.sourceCategory === 'memory_summary',
    };
  }

  const rawCoveredSpecs = Array.isArray(selectedCandidate?.coveredFieldSpecs)
    ? selectedCandidate.coveredFieldSpecs
    : null;
  const rawCovered = Array.isArray(selectedCandidate?.coveredFieldIds)
    ? selectedCandidate.coveredFieldIds
    : null;
  const buildCoveredKeysFromSpecs = (specs) => {
    if (!Array.isArray(specs) || specs.length === 0) return null;
    const out = [];
    for (const suf of specs) {
      out.push(`${scopePrefix}:${suf}`);
      if (lore && structAnchor && lore !== structAnchor) {
        out.push(`${baseScope}:${structAnchor}:${suf}`);
      }
    }
    return [...new Set(out)];
  };
  const buildLegacyCoveredKeys = (ids, ownerPrefix = '', occSuffix = '') => {
    if (!Array.isArray(ids) || ids.length === 0) return null;
    const out = [];
    for (const fid of ids) {
      const tok = encodeFieldToken(fid);
      out.push(`${scopePrefix}${ownerPrefix}:field:${tok}${occSuffix}`);
    }
    return [...new Set(out)];
  };

  // Whole-message granularity (`L4_message`) MUST always use its own dedicated `wholeMessageKey`
  // so it NEVER collides with an `L2_section` child key (`L2` editing Alice must never emit
  // `supersedes` for an `L4` entry that also carried Bob's state!).
  if (selectedCandidate?.level === 'L4_message') {
    return {
      key: wholeMessageKey,
      containerKey: wholeMessageKey,
      ancestorContainerKeys: [wholeMessageKey],
      isWholeMessage: true,
      wholeMessageKey,
      coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs) || buildLegacyCoveredKeys(rawCovered),
      coverageIncomplete: selectedCandidate.coverageComplete === false,
      allowCrossKeyContentRef: Boolean(hunk.isFrozenTailSlot || decision.sourceCategory === 'memory_summary'),
    };
  }

  // Sub-container granularity (L0_line / L1_paragraph): differentiate independent fields/lines
  // inside the same enclosing tag/heading/lorebook with canonical per-field or owner stability
  // that never depends on which sibling fields changed in the current turn.
  if (
    selectedCandidate &&
    (selectedCandidate.level === 'L0_line' || selectedCandidate.level === 'L1_paragraph')
  ) {
    const canonicalSuffixes = Array.isArray(selectedCandidate.fieldCanonicalSuffixes)
      ? selectedCandidate.fieldCanonicalSuffixes
      : null;
    const fieldIds = Array.isArray(selectedCandidate.fieldIds)
      ? selectedCandidate.fieldIds
      : extractStableFieldIds(selectedCandidate.text, { enclosingTag: tag });
    const relPos = Number.isInteger(selectedCandidate.relLineInContainer)
      ? `rel${selectedCandidate.relLineInContainer}`
      : Number.isInteger(selectedCandidate.lineStart)
        ? `line${selectedCandidate.lineStart}`
        : Number.isInteger(hunk.bLineStart)
          ? `line${hunk.bLineStart}`
          : null;
    const coverageIncomplete = selectedCandidate.coverageComplete === false;

    if (canonicalSuffixes && canonicalSuffixes.length > 0) {
      const uniqueness = selectedCandidate.fieldUniqueness || 'unique';
      const key =
        canonicalSuffixes.length === 1
          ? `${scopePrefix}:${canonicalSuffixes[0]}`
          : `${scopePrefix}:fields:${canonicalSuffixes.join('|')}`;
      return {
        key,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs || canonicalSuffixes),
        coverageIncomplete,
        ownerLabel: selectedCandidate.ownerLabel || null,
        subParaScope: selectedCandidate.subParaScope || null,
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        ambiguousFieldKey: uniqueness === 'unknown',
        allowCrossKeyContentRef: false,
      };
    }

    if (fieldIds && fieldIds.length > 0) {
      const uniqueness =
        selectedCandidate.fieldUniqueness ||
        (selectedCandidate.fieldDuplicateInContainer ? 'duplicate' : 'unique');
      const ownerPrefix =
        uniqueness === 'duplicate' && selectedCandidate.ownerLabel && selectedCandidate.ownerFieldUnique
          ? `:owner:${encodeFieldToken(selectedCandidate.ownerLabel)}`
          : '';
      const occSuffix =
        uniqueness === 'duplicate' && !ownerPrefix
          ? Number.isInteger(selectedCandidate.fieldOccurrenceOrdinal)
            ? `:occ${selectedCandidate.fieldOccurrenceOrdinal}`
            : relPos
              ? `:${relPos}`
              : `:${hunk.id}`
          : uniqueness === 'unknown'
            ? `:${relPos || hunk.id}`
            : '';

      const key =
        fieldIds.length === 1
          ? `${scopePrefix}${ownerPrefix}:field:${encodeFieldToken(fieldIds[0])}${occSuffix}`
          : `${scopePrefix}${ownerPrefix}:fields:${fieldIds.map(encodeFieldToken).join(',')}${occSuffix}`;
      return {
        key,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys:
          buildCoveredKeysFromSpecs(rawCoveredSpecs) ||
          buildLegacyCoveredKeys(rawCovered || fieldIds, ownerPrefix, occSuffix),
        coverageIncomplete,
        ownerLabel: selectedCandidate.ownerLabel || null,
        subParaScope: selectedCandidate.subParaScope || null,
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        ambiguousFieldKey: uniqueness === 'unknown',
        allowCrossKeyContentRef: false,
      };
    }

    // Owner-scoped L1 paragraph: distinguish the owner's primary header paragraph
    // (`[Alice]\nHP: 85\nRole: Knight` -> `para:owner:alice`) from independent subsequent
    // sub-paragraphs using their structural sub-scope (`sub:inventory`, `sub:bank`, `sub#1`, etc.)
    // so sibling paragraphs with identical field shapes NEVER overwrite or supersede each other (H1-R9, H1-R16)!
    if (
      selectedCandidate.level === 'L1_paragraph' &&
      selectedCandidate.ownerLabel &&
      selectedCandidate.ownerUniqueInContainer
    ) {
      const encOwner = encodeFieldToken(selectedCandidate.ownerLabel);
      const subScope = selectedCandidate.subParaScope || null;
      let paraKey;
      if (selectedCandidate.ownerHeaderInSpan !== false || subScope === 'main') {
        paraKey = `${scopePrefix}:para:owner:${encOwner}`;
      } else if (subScope) {
        paraKey = `${scopePrefix}:para:owner:${encOwner}:${subScope}`;
      } else if (Number.isInteger(selectedCandidate.ownerSubParaOrdinal)) {
        paraKey = `${scopePrefix}:para:owner:${encOwner}:sub#${selectedCandidate.ownerSubParaOrdinal}`;
      } else {
        paraKey = `${scopePrefix}:para:owner:${encOwner}:${relPos || hunk.id}`;
      }
      return {
        key: paraKey,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs),
        coverageIncomplete,
        ownerLabel: selectedCandidate.ownerLabel,
        subParaScope: subScope || (selectedCandidate.ownerHeaderInSpan !== false ? 'main' : null),
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        allowCrossKeyContentRef: false,
      };
    }

    if (containerAnchor && relPos) {
      const subKind = selectedCandidate.level === 'L1_paragraph' ? 'para' : 'line';
      return {
        key: `${scopePrefix}:${subKind}:${relPos}`,
        containerKey,
        ancestorContainerKeys,
        coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs) || buildLegacyCoveredKeys(rawCovered),
        coverageIncomplete,
        positionalFallback: true,
        ownerLabel: selectedCandidate.ownerLabel || null,
        subParaScope: selectedCandidate.subParaScope || null,
        ownerSubParaOrdinal: Number.isInteger(selectedCandidate.ownerSubParaOrdinal)
          ? selectedCandidate.ownerSubParaOrdinal
          : null,
        containerLineCount: Number.isInteger(selectedCandidate.containerLineCount)
          ? selectedCandidate.containerLineCount
          : null,
        // Structurally anchored blocks (XML tags / Markdown sections / owners) NEVER cross-alias
        // via Epoch content hash; reserve cross-key hash reuse for movable RAG memory chunks (H1-R12).
        allowCrossKeyContentRef: Boolean(
          hunk.isFrozenTailSlot ||
            (decision.sourceCategory === 'memory_summary' && !structAnchor && !selectedCandidate.ownerLabel)
        ),
      };
    }
  }

  const allowCrossKeyContentRef = Boolean(
    hunk.isFrozenTailSlot ||
      (decision.sourceCategory === 'memory_summary' && !structAnchor)
  );
  return {
    key: `${baseScope}:${anchor}`,
    containerKey,
    ancestorContainerKeys,
    coveredFieldKeys: buildCoveredKeysFromSpecs(rawCoveredSpecs) || buildLegacyCoveredKeys(rawCovered),
    coverageIncomplete: selectedCandidate?.coverageComplete === false,
    allowCrossKeyContentRef,
  };
}

function buildBlockKey(hunk, decision, selectedCandidate) {
  return buildBlockIdentity(hunk, decision, selectedCandidate).key;
}

/**
 * Format the structured XML + Markdown tail block for the current turn's relocated items.
 */
export function formatDeltaMarkdown(turnLabel, items) {
  const activeItems = items.filter((it) => it.mode !== 'ref' && it.mode !== 'baseline_ref');
  const refItems = items.filter((it) => it.mode === 'ref' || it.mode === 'baseline_ref');

  if (activeItems.length === 0 && refItems.length === 0) {
    return '';
  }

  // Sort active items by priority ascending so highest-priority blocks sit closest to the end
  // (strongest LLM recency attention).
  const sortedActive = [...activeItems].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));

  const lines = [
    `<${DELTA_TAGS.envelope} turn="${turnLabel}" authority="latest_overrides_earlier">`,
    '> System reference block (NOT spoken by the user). These entries are newly activated or updated context for this turn, relocated here to keep the earlier prompt prefix cacheable. If any entry conflicts with earlier context, ALWAYS treat this block as the current authoritative truth.',
  ];

  const hasSupersedes = sortedActive.some((it) => it.mode === 'update' && it.replaces);
  if (hasSupersedes) {
    lines.push('> Entries with `supersedes` completely replace the referenced earlier entry.');
  }

  for (const item of sortedActive) {
    const attrs = [
      `id="${escapeXmlAttr(item.contentLabel)}"`,
      `category="${escapeXmlAttr(item.sourceCategory || 'other_dynamic')}"`,
      `origin="${escapeXmlAttr(item.plainOrigin || item.shortLabel || 'prompt')}"`,
      `priority="${priorityTier(item.priority)}"`,
    ];
    if (item.mode === 'update' && item.replaces) {
      attrs.push(`supersedes="${escapeXmlAttr(item.replaces)}"`);
    }
    if (item.strongOverrideWarning) {
      attrs.push('conflict_override="true"');
    }

    const mdMeta = [`ref: ${item.contentLabel}`];
    if (item.mode === 'update' && item.replaces) {
      mdMeta.push(`supersedes: ${item.replaces}`);
    }
    if (item.strongOverrideWarning) {
      mdMeta.push('latest overrides earlier');
    }

    lines.push('');
    lines.push(`<${DELTA_TAGS.entry} ${attrs.join(' ')}>`);
    lines.push(`### [${item.sourceLabel}] (${mdMeta.map((m) => `\`${m}\``).join(', ')})`);
    lines.push(escapeDeltaTagContent(item.text));
    lines.push(`</${DELTA_TAGS.entry}>`);
  }

  if (refItems.length > 0) {
    const retainedRefs = refItems.filter((r) => !r.modifiedReappearance);
    const reactivatedRefs = refItems.filter((r) => r.modifiedReappearance);
    lines.push('');
    lines.push(`<${DELTA_TAGS.retained}>`);
    if (retainedRefs.length > 0) {
      const refs = retainedRefs.map((r) => `\`${r.contentLabel}\` (${r.shortLabel})`).join(', ');
      lines.push(`Still active from earlier updates without change (do not discard): ${refs}`);
    }
    if (reactivatedRefs.length > 0) {
      const refs = reactivatedRefs.map((r) => `\`${r.contentLabel}\` (${r.shortLabel})`).join(', ');
      lines.push(`Reactivated from baseline with the updates above applied (do not treat as removed): ${refs}`);
    }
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

/**
 * In sliding-window mode, preserve evicted turns' deltas verbatim as append-only pinned blocks
 * right after `workingFrozenPreChat` instead of evicting and re-packing them into Turn N's delta.
 * Once a turn is marked `pinnedToPrefix`, it stays at its exact chronological prefix position
 * for the rest of the Epoch so Turn 1..K deltas remain 100% byte-identical and cacheable.
 */
/**
 * Strip the occurrence-disambiguation suffix (`#2`, `#3`, ...) that `findActiveTurn` appends
 * to duplicate `anon:` turn IDs so occurrence tracking and `occMapById` consistently key by
 * the canonical base turn ID returned by `getTurnMessageId` (H3-R4).
 */
function normalizeTurnBaseId(turnId) {
  if (typeof turnId !== 'string') return '';
  return turnId.startsWith('anon:') ? turnId.replace(/#\d+$/, '') : turnId;
}

function partitionSlidingLedgerTurns(
  ledger,
  activeTurnIds,
  currentActiveUserId = null,
  { occMapById = null, currentActiveOrdinal = null, bakedDeltaTexts = null } = {}
) {
  const turns = Array.isArray(ledger?.turns) ? ledger.turns : [];
  const pinnedTurns = [];
  const anchoredTurns = [];
  const currActiveBaseId = currentActiveUserId ? normalizeTurnBaseId(currentActiveUserId) : null;

  // First pass: remap ordinal-bearing turns using exact previous-to-current occurrence mapping
  // (`occMapById`) so evicted duplicate occurrences (e.g. X1 when X2/X3 survive) become pinned
  // and surviving occurrences update their window-relative ordinal (e.g. X2: 1 -> 0) (H3-R4).
  // Turns already baked verbatim inside a split-range `workingFrozenPreChat` are marked
  // `bakedInFrozenPreChat` and omitted from both pinned and anchored lists so they are never
  // emitted twice (H3-R7).
  const occupiedCurrOccsById = new Map();
  const reserveOcc = (id, occ) => {
    let s = occupiedCurrOccsById.get(id);
    if (!s) {
      s = new Set();
      occupiedCurrOccsById.set(id, s);
    }
    s.add(occ);
  };
  if (currActiveBaseId && Number.isInteger(currentActiveOrdinal) && currentActiveOrdinal >= 0) {
    reserveOcc(currActiveBaseId, currentActiveOrdinal);
  }

  const decisionByIdx = new Map();
  const legacyIndicesById = new Map();

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t || !t.text) continue;
    if (t.bakedInFrozenPreChat || (bakedDeltaTexts && bakedDeltaTexts.has(t.text))) {
      t.bakedInFrozenPreChat = true;
      decisionByIdx.set(i, 'baked');
      continue;
    }
    if (t.pinnedToPrefix) {
      decisionByIdx.set(i, 'pin');
      continue;
    }
    const baseId = normalizeTurnBaseId(t.id);
    const stillActive = Boolean(
      baseId && activeTurnIds && (activeTurnIds.has(t.id) || activeTurnIds.has(baseId))
    );
    if (!stillActive) {
      t.pinnedToPrefix = true;
      decisionByIdx.set(i, 'pin');
      continue;
    }

    const hasOrdinal = Number.isInteger(t.anchorSameIdOrdinal) && t.anchorSameIdOrdinal >= 0;
    if (hasOrdinal) {
      let nextOrdinal = t.anchorSameIdOrdinal;
      if (occMapById) {
        const idMap = occMapById.get(baseId);
        if (!idMap || !idMap.has(t.anchorSameIdOrdinal)) {
          t.pinnedToPrefix = true;
          decisionByIdx.set(i, 'pin');
          continue;
        }
        nextOrdinal = idMap.get(t.anchorSameIdOrdinal);
      }
      const collidesWithCurrent = Boolean(
        currActiveBaseId &&
          baseId === currActiveBaseId &&
          (!Number.isInteger(currentActiveOrdinal) || nextOrdinal === currentActiveOrdinal)
      );
      if (collidesWithCurrent) {
        t.pinnedToPrefix = true;
        decisionByIdx.set(i, 'pin');
      } else {
        t.anchorSameIdOrdinal = nextOrdinal;
        reserveOcc(baseId, nextOrdinal);
        decisionByIdx.set(i, 'anchor');
      }
    } else {
      let arr = legacyIndicesById.get(baseId);
      if (!arr) {
        arr = [];
        legacyIndicesById.set(baseId, arr);
      }
      arr.push(i);
    }
  }

  // Second pass: resolve legacy turns (without stored ordinal) against unoccupied surviving
  // occurrences so evicted legacy occurrences pin cleanly instead of colliding with ordinal turns.
  for (const [turnBaseId, idxList] of legacyIndicesById.entries()) {
    if (occMapById) {
      const idMap = occMapById.get(turnBaseId);
      const occOccupied = occupiedCurrOccsById.get(turnBaseId) || new Set();
      const freeSurviving = idMap
        ? [...idMap.values()].filter((occ) => !occOccupied.has(occ)).sort((a, b) => a - b)
        : [];
      const evictCount = Math.max(0, idxList.length - freeSurviving.length);
      for (let k = 0; k < idxList.length; k++) {
        const turnIdx = idxList[k];
        const t = turns[turnIdx];
        if (k < evictCount) {
          t.pinnedToPrefix = true;
          decisionByIdx.set(turnIdx, 'pin');
        } else {
          const assignedOcc = freeSurviving[freeSurviving.length - (idxList.length - k)];
          t.anchorSameIdOrdinal = assignedOcc;
          reserveOcc(turnBaseId, assignedOcc);
          decisionByIdx.set(turnIdx, 'anchor');
        }
      }
    } else {
      for (const turnIdx of idxList) {
        const t = turns[turnIdx];
        const collidesWithCurrent = Boolean(
          currActiveBaseId &&
            turnBaseId === currActiveBaseId &&
            (!Number.isInteger(currentActiveOrdinal) || currentActiveOrdinal === 0)
        );
        if (collidesWithCurrent) {
          t.pinnedToPrefix = true;
          decisionByIdx.set(turnIdx, 'pin');
        } else {
          decisionByIdx.set(turnIdx, 'anchor');
        }
      }
    }
  }

  for (let i = 0; i < turns.length; i++) {
    const d = decisionByIdx.get(i);
    if (d === 'pin') pinnedTurns.push(turns[i]);
    else if (d === 'anchor') anchoredTurns.push(turns[i]);
  }

  return { pinnedTurns, anchoredTurns };
}

function evaluateCommonEpochPolicyReset(prevScopeState, settings, nowMs) {
  const ledger = prevScopeState?.ledger;
  if (!ledger) return { shouldReset: false, reason: null };
  const hasAccumulatedTurns = Array.isArray(ledger.turns) && ledger.turns.length > 0;
  const hasPooledLorebooks = Number(prevScopeState?.lorebookPool?.totalPoolEntries || 0) > 0;

  // Inactivity TTL expired AND accumulated delta or pooled lorebooks exist (implicit cache already expired on server)
  const ttlMs = Math.max(0, Number(settings?.implicitTtlSeconds || 0)) * 1000;
  if (
    ttlMs > 0 &&
    (hasAccumulatedTurns || hasPooledLorebooks) &&
    Number.isFinite(prevScopeState.lastRequestAtMs) &&
    nowMs - prevScopeState.lastRequestAtMs >= ttlMs
  ) {
    return { shouldReset: true, reason: 'implicit_ttl_expired' };
  }

  // Break-even thresholds: accumulated delta tokens or consecutive frozen turns exceeded
  const maxDeltaTokens = settings?.maxDeltaTokens ?? 16000;
  if (hasAccumulatedTurns && ledger.totalDeltaTokens >= maxDeltaTokens) {
    return { shouldReset: true, reason: 'delta_tokens_limit' };
  }

  const maxFrozenTurns = settings?.maxFrozenTurns ?? 12;
  if (hasAccumulatedTurns && ledger.frozenTurnCount >= maxFrozenTurns) {
    return { shouldReset: true, reason: 'frozen_turns_limit' };
  }

  // P1-LB-R5: Enforce lowered Lorebook Reference Pool ceilings against an existing Epoch pool.
  const poolTokens = Number(prevScopeState?.lorebookPool?.totalPoolTokens || 0);
  const poolEntries = Number(prevScopeState?.lorebookPool?.totalPoolEntries || 0);
  const maxPoolTokens =
    settings?.maxLorebookPoolTokens ?? DEFAULT_SETTINGS.maxLorebookPoolTokens;
  const maxPoolEntries =
    settings?.maxLorebookPoolEntries ?? DEFAULT_SETTINGS.maxLorebookPoolEntries;
  if (poolEntries > 0 && (poolTokens > maxPoolTokens || poolEntries > maxPoolEntries)) {
    return { shouldReset: true, reason: 'lorebook_pool_limit' };
  }

  return { shouldReset: false, reason: null };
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
  nowMs = Date.now(),
}) {
  if (!prevScopeState || !prevScopeState.ledger || !Array.isArray(prevScopeState.frozenSentPrefix)) {
    return { shouldReset: true, reason: 'no_baseline' };
  }

  const ledger = prevScopeState.ledger;
  const currZone = extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, postCountOverride);
  const frozenPreChat = getFrozenPreChat(prevScopeState, chatMessageIds);

  // Genuine mid-chat deletion, chat clear, or edited/deleted anonymous assistant dialogue always
  // triggers a clean rebase so stale/edited assistant replies never survive in frozenSentPrefix or
  // get relocated into user-role deltas (H6-R30, H6-R34).
  if (
    rewrittenHistory &&
    (rewrittenHistory.midDeletedCount > 0 ||
      rewrittenHistory.chatCleared ||
      rewrittenHistory.anonAssistantHistoryMutated)
  ) {
    return {
      shouldReset: true,
      reason:
        rewrittenHistory.midDeletedCount > 0 || rewrittenHistory.chatCleared
          ? 'past_chat_deleted'
          : 'past_chat_rewritten',
    };
  }

  const isSlidingWindow = Boolean(
    rewrittenHistory &&
      rewrittenHistory.frontTrimmedCount > 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      frozenPreChat.length > 0
  );

  const activeTurnIds = new Set(
    currZone.part.chatIndices.map(
      (idx) => currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(currRawMessages[idx], idx)
    )
  );

  // In append-only mode with stripped `memo` (`anon:` content-hash IDs), a sibling plugin may
  // slightly reformat a prior turn's text while the chat grows cleanly. Because that turn's delta
  // remains verbatim inside `prevScopeState.frozenSentPrefix`, its refs/replaces stay 100% intact.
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
      if (!t || !t.id || activeTurnIds.has(t.id) || !t.id.startsWith('anon:')) continue;
      if (
        t.text &&
        prevScopeState.frozenSentPrefix.some(
          (m) => m && typeof m.content === 'string' && m.content.includes(t.text)
        )
      ) {
        activeTurnIds.add(t.id);
      }
    }
  }

  // 1. Context window shift / ledger integrity check
  const isBaselineShiftedSuffixTransition =
    Number.isInteger(postCountOverride) && postCountOverride > 0 && ledger.turns.length === 0;
  if (!isSlidingWindow) {
    if (
      !isBaselineShiftedSuffixTransition &&
      !rewrittenHistory?.growingMarkerShift &&
      ledger.firstChatId &&
      currZone.part.firstChatId &&
      ledger.firstChatId !== currZone.part.firstChatId
    ) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
    const integrity = validateLedgerIntegrity(ledger, activeTurnIds, {
      frozenSentPrefix: prevScopeState.frozenSentPrefix,
    });
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
  } else {
    // In sliding-window mode, evicted turns stay pinned verbatim right after frozenPreChat,
    // so internal ref/replaces integrity holds across the entire Epoch (verify internal consistency).
    const integrity = validateLedgerIntegrity(ledger, null);
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
  }

  // 2 & 3. Common Epoch policy checks (inactivity TTL, accumulated delta tokens, consecutive frozen turns)
  const policyReset = evaluateCommonEpochPolicyReset(prevScopeState, settings, nowMs);
  if (policyReset.shouldReset) {
    return policyReset;
  }

  // 4. Multimodal attachment mutation forces clean rebase (cannot be faithfully represented as text delta, H4)
  if (diffSummary?.multimodalChanged) {
    return { shouldReset: true, reason: 'multimodal_changed' };
  }

  // 5. Prefix change ratio exceeded threshold
  const maxChangeRatio = settings?.maxChangeRatio ?? 0.3;
  if (diffSummary && diffSummary.changeRatio > maxChangeRatio) {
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
      return { shouldReset: true, reason: 'jev_rebase_reset', hunkId: h?.id };
    }
    if (d.severeContradiction) {
      severeCount += 1;
      rebaseShare += h?.prefixShare || 0;
    }
  }

  if (severeCount >= 2 || rebaseShare >= maxChangeRatio * 0.6) {
    return { shouldReset: true, reason: 'jev_severe_contradiction' };
  }

  return { shouldReset: false, reason: null };
}

/**
 * Insert the formatted delta block into the new tail messages according to `insertPosition`.
 */
function appendDeltaToUserMessage(target, deltaText) {
  if (!target || typeof target !== 'object') return target;
  if (Array.isArray(target.content)) {
    return {
      ...target,
      content: [...target.content, { type: 'text', text: `\n\n${deltaText}` }],
    };
  }
  if (Array.isArray(target.parts)) {
    return {
      ...target,
      parts: [...target.parts, { text: `\n\n${deltaText}` }],
    };
  }
  return {
    ...target,
    content: `${target.content || ''}\n\n${deltaText}`,
  };
}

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

  // Find the last actual user message inside the newly added tail.
  let lastUserIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i] && tail[i].role === 'user' && !isJevcacheSyntheticMessage(tail[i])) {
      lastUserIdx = i;
      break;
    }
  }

  if (insertPosition === 'append_last_user' && lastUserIdx >= 0) {
    tail[lastUserIdx] = appendDeltaToUserMessage(tail[lastUserIdx], deltaText);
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
 * Project a canonical full-request `partitionMessages` result onto a `[startOffset, endOffset)`
 * chat slice so rescued active-user anchors and chat membership remain 100% consistent across
 * diffing, ordinal computation, sliding alignment, and assembly (H3-R14).
 */
function slicePartitionForChatRange(fullPart, startOffset, endOffset) {
  if (!fullPart || !Array.isArray(fullPart.chatIndices)) return null;
  const chatIndices = [];
  const rescuedAnchors = new Map();
  for (const idx of fullPart.chatIndices) {
    if (idx >= startOffset && idx < endOffset) {
      const rel = idx - startOffset;
      chatIndices.push(rel);
      if (fullPart.rescuedAnchors?.has(idx)) {
        rescuedAnchors.set(rel, fullPart.rescuedAnchors.get(idx));
      }
    }
  }
  return { chatIndices, rescuedAnchors };
}

function buildSavedRescuedChatMeta(rawList, part, chatMessageIds, chatMeta) {
  if (!part) return null;
  const trimmedPrefills =
    Number.isInteger(part.trimmedTrailingPrefillCount) && part.trimmedTrailingPrefillCount > 0
      ? part.trimmedTrailingPrefillCount
      : 0;
  const data = typeof chatMeta?.lastActiveUserData === 'string' ? chatMeta.lastActiveUserData.trim() : '';
  const lastIdx = part.chatEnd;
  const lastMsg = lastIdx >= 0 ? rawList[lastIdx] : null;
  const lastMemo = typeof lastMsg?.memo === 'string' ? lastMsg.memo.trim() : '';
  const wasRescued = Boolean(
    data &&
      (part.rescuedAnchors?.size > 0 ||
        (part.hasExplicitMarkers &&
          lastMsg &&
          lastMsg.role === 'user' &&
          lastMsg.removable !== true &&
          !(lastMemo && chatMessageIds && chatMessageIds.has(lastMemo))))
  );
  // Always persist authoritative `trimmedTrailingPrefillCount` (including `0`) so historical
  // partitioning never re-classifies edited/deleted assistant dialogue as a trailing prefill (H6-R30).
  return {
    ...(wasRescued
      ? {
          lastActiveUserData: data,
          lastActiveUserChatId:
            typeof chatMeta?.lastActiveUserChatId === 'string' ? chatMeta.lastActiveUserChatId.trim() : '',
        }
      : {}),
    trimmedTrailingPrefillCount: trimmedPrefills,
  };
}

/**
 * Maintain a bounded chronological list of previously-rescued turn anchors (`{ chatId, contentNorm, role }`)
 * so stripped-marker messages retain their historical turn correspondence across subsequent sliding turns
 * and Continue requests (H3-R17).
 */
function buildUpdatedHistoricalRescuedAnchors(prevAnchors, rawList, part, chatMessageIds, chatMeta) {
  const byId = new Map();
  const storeIdToIndex = chatMeta?.chatIdToIndex instanceof Map ? chatMeta.chatIdToIndex : null;
  if (Array.isArray(prevAnchors)) {
    for (const a of prevAnchors) {
      if (a && typeof a.chatId === 'string' && a.chatId.trim() && typeof a.contentNorm === 'string' && a.contentNorm.trim()) {
        const id = a.chatId.trim();
        byId.set(id, {
          chatId: id,
          contentNorm: a.contentNorm.trim(),
          role: a.role || 'user',
          ...(typeof a.prevAnchorId === 'string' && a.prevAnchorId.trim() ? { prevAnchorId: a.prevAnchorId.trim() } : {}),
          ...(typeof a.nextAnchorId === 'string' && a.nextAnchorId.trim() ? { nextAnchorId: a.nextAnchorId.trim() } : {}),
          ...(a.hadNewerTurn ? { hadNewerTurn: true } : {}),
          ...(storeIdToIndex && storeIdToIndex.has(id)
            ? { storeIndex: storeIdToIndex.get(id) }
            : Number.isInteger(a.storeIndex)
              ? { storeIndex: a.storeIndex }
              : {}),
        });
      }
    }
  }

  // Build ordered chat ID list for the current turn so every rescued anchor records its exact
  // surrounding chronological anchors (`prevAnchorId` / `nextAnchorId`) and whether any newer turn
  // has appeared after it (H3-R18, H3-R19).
  const orderedIndices = Array.isArray(part?.chatIndices) ? part.chatIndices : [];
  const orderedIds = orderedIndices.map((idx) => {
    const rId = part?.rescuedAnchors?.get(idx);
    if (typeof rId === 'string' && rId.trim()) return rId.trim();
    const mm = typeof rawList?.[idx]?.memo === 'string' ? rawList[idx].memo.trim() : '';
    return mm || null;
  });
  const posByIdx = new Map();
  for (let p = 0; p < orderedIndices.length; p++) posByIdx.set(orderedIndices[p], p);

  const lastOrderedId = orderedIds.length > 0 ? orderedIds[orderedIds.length - 1] : null;
  if (lastOrderedId) {
    for (const [aid, entry] of byId.entries()) {
      if (aid !== lastOrderedId && !entry.hadNewerTurn) {
        entry.hadNewerTurn = true;
      }
    }
  }

  if (part?.rescuedAnchors && part.rescuedAnchors.size > 0) {
    for (const [idx, anchorId] of part.rescuedAnchors.entries()) {
      const m = rawList?.[idx];
      const id = typeof anchorId === 'string' ? anchorId.trim() : '';
      const norm = typeof m?.content === 'string' ? m.content.replace(/\r\n?/g, '\n').trim() : '';
      if (!id || !norm) continue;
      const existing = byId.get(id) || {};
      const pos = posByIdx.get(idx);
      let prevAnchorId = existing.prevAnchorId || null;
      let nextAnchorId = existing.nextAnchorId || null;
      let hadNewerTurn = Boolean(existing.hadNewerTurn);
      if (Number.isInteger(pos)) {
        for (let k = pos - 1; k >= 0; k--) {
          if (orderedIds[k]) {
            prevAnchorId = orderedIds[k];
            break;
          }
        }
        for (let k = pos + 1; k < orderedIds.length; k++) {
          if (orderedIds[k]) {
            nextAnchorId = orderedIds[k];
            hadNewerTurn = true;
            break;
          }
        }
        if (pos < orderedIndices.length - 1) hadNewerTurn = true;
      }
      const storeIndex =
        storeIdToIndex && storeIdToIndex.has(id)
          ? storeIdToIndex.get(id)
          : Number.isInteger(existing.storeIndex)
            ? existing.storeIndex
            : null;
      byId.set(id, {
        chatId: id,
        contentNorm: norm,
        role: m.role || 'user',
        ...(prevAnchorId ? { prevAnchorId } : {}),
        ...(nextAnchorId ? { nextAnchorId } : {}),
        ...(hadNewerTurn ? { hadNewerTurn: true } : {}),
        ...(storeIndex !== null ? { storeIndex } : {}),
      });
    }
  }
  const savedActive = buildSavedRescuedChatMeta(rawList, part, chatMessageIds, chatMeta);
  if (savedActive?.lastActiveUserChatId && savedActive?.lastActiveUserData) {
    const id = savedActive.lastActiveUserChatId.trim();
    const norm = savedActive.lastActiveUserData.replace(/\r\n?/g, '\n').trim();
    if (id && norm && !byId.has(id)) {
      const storeIndex = storeIdToIndex && storeIdToIndex.has(id) ? storeIdToIndex.get(id) : null;
      let prevAnchorId = null;
      for (let k = orderedIds.length - 1; k >= 0; k--) {
        if (orderedIds[k] && orderedIds[k] !== id) {
          prevAnchorId = orderedIds[k];
          break;
        }
      }
      byId.set(id, {
        chatId: id,
        contentNorm: norm,
        role: 'user',
        ...(prevAnchorId ? { prevAnchorId } : {}),
        ...(storeIndex !== null ? { storeIndex } : {}),
      });
    }
  }
  const list = [...byId.values()];
  return list.length > 32 ? list.slice(-32) : list;
}

function withHistoricalRescuedAnchors(meta, historicalAnchors, { historical = false } = {}) {
  const hasAnchors = Array.isArray(historicalAnchors) && historicalAnchors.length > 0;
  if (!hasAnchors && !historical) {
    return meta || null;
  }
  const base = meta && typeof meta === 'object' ? { ...meta } : {};
  if (historical) {
    // Historical partitions must rely solely on their own recorded prefill count (never live store
    // fingerprints, which lose edited/deleted historical assistant turns, H6-R30).
    delete base.storeTurnFingerprints;
    if (!Number.isInteger(base.trimmedTrailingPrefillCount)) {
      base.trimmedTrailingPrefillCount = 0;
    }
  }
  if (hasAnchors) {
    base.historicalRescuedAnchors = historicalAnchors;
  }
  return base;
}

/**
 * Compute the 0-based same-ID occurrence ordinal of the latest message matching `targetTurnId`
 * inside `chatMessages`, so duplicate resolved turn IDs (e.g. repeated anonymous `"Continue"` turns)
 * stay pinned to their exact original occurrence across subsequent sliding turns & Continue (H3-R3, H3-R14).
 */
function computeAnchorSameIdOrdinal(
  chatMessages,
  chatStartOffset,
  targetTurnId,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const baseTargetId = normalizeTurnBaseId(targetTurnId);
  if (!baseTargetId || !Array.isArray(chatMessages) || chatMessages.length === 0) return null;
  const part = canonicalPart || partitionMessages(chatMessages, chatMessageIds, chatMeta);
  const indices = part.chatIndices.length > 0 ? part.chatIndices : null;
  let lastIdx = -1;
  let count = 0;
  if (indices) {
    for (const i of indices) {
      const m = chatMessages[i];
      if (!m || isDeltaMessage(m)) continue;
      const id = part.rescuedAnchors?.get(i) || getTurnMessageId(m, chatStartOffset + i);
      if (id === baseTargetId) {
        lastIdx = i;
        count += 1;
      }
    }
  } else {
    for (let i = 0; i < chatMessages.length; i++) {
      if (getTurnMessageId(chatMessages[i], chatStartOffset + i) === baseTargetId) {
        lastIdx = i;
        count += 1;
      }
    }
  }
  return lastIdx >= 0 ? count - 1 : null;
}

/**
 * Reassemble the sliding chat tail (after frozenPreChat) by:
 * 1. Emitting previously pinned (evicted) sliding-window deltas verbatim in chronological order
 *    right after `workingFrozenPreChat` so prior deltas stay 100% byte-identical and cacheable.
 * 2. Re-attaching still-in-window ledger deltas to their exact occurrence index (preventing
 *    duplicate resolved turn IDs from jumping backward onto earlier occurrences, H3-R3) and
 *    placing the current turn's delta according to `insertPosition`.
 */
function assembleSlidingChatWithDeltas(
  currChatMessages,
  chatStartOffset,
  pinnedTurns,
  anchoredTurns,
  activeUserId,
  currentDeltaText,
  insertPosition,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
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

  const part = canonicalPart || partitionMessages(currChatMessages, chatMessageIds, chatMeta);
  const chatTurnIndices = part.chatIndices.length > 0 ? part.chatIndices : null;
  const indicesById = new Map();
  if (chatTurnIndices) {
    for (const i of chatTurnIndices) {
      const m = currChatMessages[i];
      if (!m || isDeltaMessage(m)) continue;
      const id = part.rescuedAnchors?.get(i) || getTurnMessageId(m, chatStartOffset + i);
      let arr = indicesById.get(id);
      if (!arr) {
        arr = [];
        indicesById.set(id, arr);
      }
      arr.push(i);
    }
  } else {
    for (let i = 0; i < currChatMessages.length; i++) {
      const id = getTurnMessageId(currChatMessages[i], chatStartOffset + i);
      let arr = indicesById.get(id);
      if (!arr) {
        arr = [];
        indicesById.set(id, arr);
      }
      arr.push(i);
    }
  }

  const anchoredByTurnId = new Map();
  for (const t of Array.isArray(anchoredTurns) ? anchoredTurns : []) {
    if (t && t.id && t.text) {
      const baseId = normalizeTurnBaseId(t.id);
      let arr = anchoredByTurnId.get(baseId);
      if (!arr) {
        arr = [];
        anchoredByTurnId.set(baseId, arr);
      }
      arr.push(t);
    }
  }

  const deltasByChatIdx = new Map();
  const pushDeltaAtIdx = (chatIdx, text) => {
    let arr = deltasByChatIdx.get(chatIdx);
    if (!arr) {
      arr = [];
      deltasByChatIdx.set(chatIdx, arr);
    }
    arr.push(text);
  };

  const activeBaseId = activeUserId ? normalizeTurnBaseId(activeUserId) : null;
  for (const [turnId, turnList] of anchoredByTurnId.entries()) {
    const occList = indicesById.get(turnId);
    if (!occList || occList.length === 0) continue;
    const occupiedPositions = new Set();
    if (activeBaseId && currentDeltaText && turnId === activeBaseId) {
      occupiedPositions.add(occList.length - 1);
    }
    const ordinalTurns = [];
    const legacyTurns = [];
    for (const t of turnList) {
      if (Number.isInteger(t.anchorSameIdOrdinal) && t.anchorSameIdOrdinal >= 0) {
        ordinalTurns.push(t);
      } else {
        legacyTurns.push(t);
      }
    }
    for (const t of ordinalTurns) {
      const occPos = Math.min(t.anchorSameIdOrdinal, occList.length - 1);
      occupiedPositions.add(occPos);
      pushDeltaAtIdx(occList[occPos], t.text);
    }
    if (legacyTurns.length > 0) {
      const freePositions = [];
      for (let pos = 0; pos < occList.length; pos++) {
        if (!occupiedPositions.has(pos)) freePositions.push(pos);
      }
      const targetPool = freePositions.length > 0 ? freePositions : occList.map((_, pos) => pos);
      for (let lIdx = 0; lIdx < legacyTurns.length; lIdx++) {
        const remaining = legacyTurns.length - lIdx;
        const poolPos = Math.max(0, targetPool.length - remaining);
        const occPos = targetPool[poolPos];
        pushDeltaAtIdx(occList[occPos], legacyTurns[lIdx].text);
      }
    }
  }

  let currentAnchorIdx = -1;
  if (activeBaseId && currentDeltaText) {
    const occList = indicesById.get(activeBaseId);
    if (occList && occList.length > 0) {
      currentAnchorIdx = occList[occList.length - 1];
      pushDeltaAtIdx(currentAnchorIdx, currentDeltaText);
    }
  }

  for (let i = 0; i < currChatMessages.length; i++) {
    const msg = cloneMessage(currChatMessages[i]);
    const deltaList = deltasByChatIdx.get(i) || [];

    if (deltaList.length === 0) {
      out.push(msg);
      continue;
    }

    const deltaMsgs = deltaList.map((text) => ({
      role: 'user',
      name: DELTA_MSG_NAME,
      content: text,
    }));

    if (insertPosition === 'append_last_user' && msg.role === 'user') {
      out.push(appendDeltaToUserMessage(msg, deltaList.join('\n\n')));
    } else if (insertPosition === 'after_last_user' || msg.role === 'assistant') {
      out.push(msg, ...deltaMsgs);
    } else {
      out.push(...deltaMsgs, msg);
    }
  }

  // If currentDeltaText wasn't anchored (no matching turn ID), append safely at end.
  if (currentDeltaText && currentAnchorIdx < 0) {
    out.push({
      role: 'user',
      name: DELTA_MSG_NAME,
      content: currentDeltaText,
    });
  }

  return out;
}

function buildSlidingActiveTurnIds(
  currChatMessages,
  chatStartOffset,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const ids = new Set();
  const list = Array.isArray(currChatMessages) ? currChatMessages : [];
  const part = canonicalPart || partitionMessages(list, chatMessageIds, chatMeta);
  if (part.chatIndices.length > 0) {
    for (const i of part.chatIndices) {
      const m = list[i];
      if (!m || isDeltaMessage(m)) continue;
      ids.add(part.rescuedAnchors?.get(i) || getTurnMessageId(m, chatStartOffset + i));
    }
  } else {
    for (let i = 0; i < list.length; i++) {
      ids.add(getTurnMessageId(list[i], chatStartOffset + i));
    }
  }
  return ids;
}

/**
 * Extract lightweight identity+fingerprint records for chat turns baked into `frozenPreChat`
 * so retained-range validity never depends on fragile absolute raw offsets when pre-chat
 * system/lore messages are inserted, removed, or reordered (H3-R15).
 */
function extractBakedChatTurnsFromRawRange(rawList, startIdx, endIdx, chatMessageIds, chatMeta = null, canonicalPart = null) {
  if (!Array.isArray(rawList) || rawList.length === 0 || endIdx <= startIdx) return [];
  const part = canonicalPart || partitionMessages(rawList, chatMessageIds, chatMeta);
  const out = [];
  for (const idx of part.chatIndices) {
    if (idx >= startIdx && idx < endIdx) {
      const m = rawList[idx];
      if (!m || isDeltaMessage(m)) continue;
      out.push({
        id: part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx),
        fp: messageFingerprint(m),
      });
    }
  }
  return out;
}

function extractBakedChatTurnsFromFrozenPreChat(frozenPreChat, chatMessageIds) {
  if (!Array.isArray(frozenPreChat) || frozenPreChat.length === 0) return [];
  const bakedPart = partitionMessages(frozenPreChat, chatMessageIds);
  const out = [];
  for (const idx of bakedPart.chatIndices) {
    const m = frozenPreChat[idx];
    if (!m || isDeltaMessage(m)) continue;
    out.push({
      id: getTurnMessageId(m, idx),
      fp: messageFingerprint(m),
    });
  }
  return out;
}

/**
 * Compute the persisted raw start index of the active unbaked chat window (`lastChatWindowStartIdx`).
 * When a previous split-range turn baked retained early chat turns into `workingFrozenPreChat`,
 * subsequent append-only turns preserve the post-baked window offset by matching persisted
 * `bakedChatTurns` against the leading chat turns — even when pre-chat system/lore cards are
 * inserted, removed, or reordered before `[Start a new chat]` (H3-R9, H3-R15).
 */
function resolveNextChatWindowStartIdx(workingPrev, rawList, currZone, isSlidingWindow, bakedChatTurns = null) {
  const currPreLen = currZone.preChatMessages.length;
  if (isSlidingWindow) return currPreLen;
  const effectiveBaked = Array.isArray(bakedChatTurns) && bakedChatTurns.length > 0
    ? bakedChatTurns
    : Array.isArray(workingPrev?.bakedChatTurns) && workingPrev.bakedChatTurns.length > 0
      ? workingPrev.bakedChatTurns
      : null;
  if (effectiveBaked && effectiveBaked.length > 0) {
    const chatIndices = Array.isArray(currZone?.part?.chatIndices) ? currZone.part.chatIndices : [];
    if (chatIndices.length >= effectiveBaked.length) {
      let allMatch = true;
      for (let i = 0; i < effectiveBaked.length; i++) {
        const m = rawList[chatIndices[i]];
        if (!m || messageFingerprint(m) !== effectiveBaked[i].fp) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        return chatIndices[effectiveBaked.length - 1] + 1;
      }
    }
    return currPreLen;
  }
  const prevWindowStart = workingPrev?.lastChatWindowStartIdx;
  if (
    !Number.isInteger(prevWindowStart) ||
    prevWindowStart <= currPreLen ||
    !Array.isArray(workingPrev?.lastRawMessages) ||
    workingPrev.lastRawMessages.length < prevWindowStart ||
    rawList.length < prevWindowStart
  ) {
    return currPreLen;
  }
  for (let i = currPreLen; i < prevWindowStart; i++) {
    if (messageFingerprint(rawList[i]) !== messageFingerprint(workingPrev.lastRawMessages[i])) {
      return currPreLen;
    }
  }
  return prevWindowStart;
}

/**
 * Verify that `frozenPreChat` and the reconstructed sliding `currChatMessages` represent disjoint
 * conversation ranges before assembly so retained early turns can never be emitted twice (H3-R9).
 */
function hasFrozenPreChatOverlap(
  frozenPreChat,
  currChatMessages,
  chatMessageIds,
  splitDisjointOk = true,
  chatMeta = null,
  currChatPart = null
) {
  if (!splitDisjointOk) return true;
  if (!Array.isArray(frozenPreChat) || frozenPreChat.length === 0) return false;
  if (!Array.isArray(currChatMessages) || currChatMessages.length === 0) return false;
  const bakedPart = partitionMessages(frozenPreChat, chatMessageIds);
  if (bakedPart.chatIndices.length === 0) return false;
  const bakedExplicitIds = new Set();
  for (const idx of bakedPart.chatIndices) {
    const m = frozenPreChat[idx];
    if (!m || isDeltaMessage(m)) continue;
    const id = getTurnMessageId(m, idx);
    if (id && !id.startsWith('anon:') && !id.startsWith('idx:')) {
      bakedExplicitIds.add(id);
    }
  }
  if (bakedExplicitIds.size === 0) return false;
  const currPart = currChatPart || partitionMessages(currChatMessages, chatMessageIds, chatMeta);
  for (const idx of currPart.chatIndices) {
    const m = currChatMessages[idx];
    if (!m || isDeltaMessage(m)) continue;
    const id = currPart.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx);
    if (bakedExplicitIds.has(id)) return true;
  }
  return false;
}

/**
 * Verify BOTH disjointness (H3-R9) AND exact retained-range correspondence (H3-R12) whenever
 * `frozenPreChat` carries baked early chat turns: if any previously baked turn was evicted or
 * mutated in `currRawMessages`, refuse to reuse stale baked dialogue so normal turns rebase
 * cleanly and Continue falls back to immutable passthrough.
 */
function checkFrozenPreChatRangeValidity({
  prevState,
  frozenPreChat,
  currRawMessages,
  currZone,
  chatMessageIds,
  splitPreRes,
  postCountOverride = null,
  chatMeta = null,
  prevChatMeta = null,
}) {
  const currChatPart = slicePartitionForChatRange(
    currZone.part,
    currZone.preChatMessages.length,
    currZone.prefixMessages.length
  );
  if (
    hasFrozenPreChatOverlap(
      frozenPreChat,
      currZone.chatMessages,
      chatMessageIds,
      splitPreRes?.disjointOk !== false,
      chatMeta,
      currChatPart
    )
  ) {
    return { valid: false, reason: 'split_range_overlap_rebase' };
  }
  if (!prevState || !Array.isArray(prevState.lastRawMessages)) {
    return { valid: true, reason: null };
  }

  // Prefer persisted offset-independent baked chat membership (H3-R15, H3-R21) — distinguishing an
  // explicitly persisted empty list `[]` (zero baked chat turns) from a legacy missing field — so
  // ordinary pre-chat unmarked user/assistant preset cards never trigger false baked-eviction rebases.
  let expectedBakedFps = null;
  if (Array.isArray(splitPreRes?.bakedChatTurns)) {
    expectedBakedFps = splitPreRes.bakedChatTurns.map((t) => t.fp);
  } else if (Array.isArray(prevState.bakedChatTurns)) {
    expectedBakedFps = prevState.bakedChatTurns.map((t) => t.fp);
  } else {
    const prevFullZone = extractPrefixZone(
      prevState.lastRawMessages,
      chatMessageIds,
      null,
      prevChatMeta,
      prevState.detectedPostCount || postCountOverride || null
    );
    const baseRawPreLen = prevFullZone.preChatMessages.length;
    const prevWindowStart = Number.isInteger(prevState.lastChatWindowStartIdx)
      ? prevState.lastChatWindowStartIdx
      : baseRawPreLen;
    const effectiveBakedRawEnd = Number.isInteger(splitPreRes?.bakedRawEnd)
      ? splitPreRes.bakedRawEnd
      : prevWindowStart;
    if (effectiveBakedRawEnd > baseRawPreLen) {
      const derived = [];
      for (const idx of prevFullZone.part.chatIndices) {
        if (idx < effectiveBakedRawEnd) {
          derived.push(messageFingerprint(prevState.lastRawMessages[idx]));
        }
      }
      if (derived.length > 0) expectedBakedFps = derived;
    }
    if (!expectedBakedFps) {
      const fromFrozen = extractBakedChatTurnsFromFrozenPreChat(frozenPreChat, chatMessageIds);
      if (fromFrozen.length > 0) {
        expectedBakedFps = fromFrozen.map((t) => t.fp);
      }
    }
  }

  if (!expectedBakedFps || expectedBakedFps.length === 0) {
    return { valid: true, reason: null };
  }

  const currPreEnd = currZone.preChatMessages.length;
  const currPreTurns = [];
  for (const idx of currZone.part.chatIndices) {
    if (idx < currPreEnd) {
      currPreTurns.push(currRawMessages[idx]);
    }
  }
  if (currPreTurns.length !== expectedBakedFps.length) {
    return { valid: false, reason: 'split_range_baked_evicted_rebase' };
  }
  for (let i = 0; i < expectedBakedFps.length; i++) {
    if (messageFingerprint(currPreTurns[i]) !== expectedBakedFps[i]) {
      return { valid: false, reason: 'split_range_baked_evicted_rebase' };
    }
  }
  return { valid: true, reason: null };
}

/**
 * Unified sliding-window prefix reassembly shared by normal sliding turns, fast-path sliding turns,
 * zero-hunk sliding turns, and transient sliding Continue requests (`cloneLedger: true`).
 * Guarantees every ledger turn is either anchored inside `currChatMessages` or pinned verbatim
 * immediately after `basePreChat` — never dropped and never mutating `prevScopeState.ledger` when
 * `cloneLedger` is enabled (H3).
 */
/**
 * Explicitly preserve retained early chat messages (and any deltas already attached to them)
 * across split-range sliding transitions (`U1 A1 U2 A2 U3 A3 U4` -> `U1 A1 U2 A2 U4 A4 U5`)
 * by matching retained raw messages directly against `prevState.frozenSentPrefix` instead of
 * relying on raw-vs-frozen index arithmetic or rejecting slices containing delta messages.
 * Falls back to keeping `currSplitIdx = null` if retained messages cannot be matched cleanly
 * so retained conversation turns are NEVER silently discarded (H3-R7).
 */
function resolveSplitRangeFrozenPreChat({
  prevState,
  historyInfo,
  basePreChat,
  chatMessageIds,
  postCountOverride = null,
  prevChatMeta = null,
}) {
  const defaultCurrSplit =
    Number.isInteger(historyInfo?.currSlidingStartIdx) && historyInfo.currSlidingStartIdx >= 0
      ? historyInfo.currSlidingStartIdx
      : null;
  const emptyBaked = new Set();
  const prevPersistedBaked = Array.isArray(prevState?.bakedChatTurns)
    ? prevState.bakedChatTurns
    : extractBakedChatTurnsFromFrozenPreChat(basePreChat, chatMessageIds);
  if (
    !prevState ||
    !historyInfo ||
    !(historyInfo.frontTrimmedCount > 0) ||
    historyInfo.midDeletedCount > 0 ||
    historyInfo.chatCleared ||
    !Number.isInteger(historyInfo.firstTrimmedPrevIdx) ||
    !Array.isArray(prevState.lastRawMessages) ||
    !Array.isArray(prevState.frozenSentPrefix)
  ) {
    return {
      frozenPreChat: basePreChat,
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts: emptyBaked,
      disjointOk: true,
      bakedRawEnd: prevState?.lastChatWindowStartIdx ?? null,
      bakedChatTurns: prevPersistedBaked,
    };
  }

  const prevFullZone = extractPrefixZone(
    prevState.lastRawMessages,
    chatMessageIds,
    null,
    prevChatMeta,
    prevState.detectedPostCount || postCountOverride || null
  );
  const baseRawPreLen = prevFullZone.preChatMessages.length;
  const prevWindowStart = Number.isInteger(prevState.lastChatWindowStartIdx)
    ? prevState.lastChatWindowStartIdx
    : baseRawPreLen;

  // No additional retained early chat messages before `firstTrimmedPrevIdx` beyond what
  // `basePreChat` already baked -> standard front-trim / already-baked split-range trim.
  if (historyInfo.firstTrimmedPrevIdx <= prevWindowStart) {
    return {
      frozenPreChat: basePreChat,
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts: emptyBaked,
      disjointOk: true,
      bakedRawEnd: prevWindowStart,
      bakedChatTurns: prevPersistedBaked,
    };
  }

  const prevRetained = prevState.lastRawMessages.slice(prevWindowStart, historyInfo.firstTrimmedPrevIdx);
  if (prevRetained.length === 0) {
    return {
      frozenPreChat: basePreChat,
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts: emptyBaked,
      disjointOk: true,
      bakedRawEnd: prevWindowStart,
      bakedChatTurns: prevPersistedBaked,
    };
  }

  const frozen = prevState.frozenSentPrefix;
  const ledgerTurns = Array.isArray(prevState.ledger?.turns) ? prevState.ledger.turns : [];
  const retainedTurnIds = new Set();
  for (let i = 0; i < prevRetained.length; i++) {
    retainedTurnIds.add(normalizeTurnBaseId(getTurnMessageId(prevRetained[i], prevWindowStart + i)));
  }

  const matchesFrozenMsg = (fm, rm) => {
    if (!fm || !rm || isJevcacheSyntheticMessage(fm)) return false;
    const roleCompat =
      fm.role === rm.role || (rm.role === 'system' && fm.role === 'user');
    if (!roleCompat) return false;
    // Recognize structured `content[]` and `parts[]` messages with appended delta text parts (H4-R3).
    if (Array.isArray(fm.content) !== Array.isArray(rm.content)) return false;
    if (Array.isArray(fm.content) && Array.isArray(rm.content)) {
      if (JSON.stringify(fm.content) === JSON.stringify(rm.content)) {
        return { ok: true, appendedDelta: false };
      }
      if (
        fm.content.length > rm.content.length &&
        JSON.stringify(fm.content.slice(0, rm.content.length)) === JSON.stringify(rm.content)
      ) {
        const trailing = fm.content.slice(rm.content.length);
        if (trailing.every((p) => p && typeof p.text === 'string')) {
          return { ok: true, appendedDelta: true, appendedText: trailing.map((p) => p.text).join('\n') };
        }
      }
      return false;
    }
    if (Array.isArray(fm.parts) !== Array.isArray(rm.parts)) return false;
    if (Array.isArray(fm.parts) && Array.isArray(rm.parts)) {
      if (JSON.stringify(fm.parts) === JSON.stringify(rm.parts)) {
        return { ok: true, appendedDelta: false };
      }
      if (
        fm.parts.length > rm.parts.length &&
        JSON.stringify(fm.parts.slice(0, rm.parts.length)) === JSON.stringify(rm.parts)
      ) {
        const trailing = fm.parts.slice(rm.parts.length);
        if (trailing.every((p) => p && typeof p.text === 'string')) {
          return { ok: true, appendedDelta: true, appendedText: trailing.map((p) => p.text).join('\n') };
        }
      }
      return false;
    }
    const fc = String(fm.content || '');
    const rc = String(rm.content || '');
    if (fc === rc) return { ok: true, appendedDelta: false };
    if (fm.memo && rm.memo && fm.memo === rm.memo) {
      return { ok: true, appendedDelta: fc.length > rc.length && fc.startsWith(`${rc}\n\n`), appendedText: fc };
    }
    if (rm.role === 'user' && fm.role === 'user' && rc.length > 0 && fc.startsWith(`${rc}\n\n`)) {
      return { ok: true, appendedDelta: true, appendedText: fc };
    }
    return false;
  };

  let cursor = basePreChat.length;
  const bakedDeltaTexts = new Set();
  let matchedAll = true;

  for (let ri = 0; ri < prevRetained.length; ri++) {
    const rm = prevRetained[ri];
    while (
      cursor < frozen.length &&
      (isDeltaMessage(frozen[cursor]) || isLorebookPoolMessage(frozen[cursor]))
    ) {
      if (isDeltaMessage(frozen[cursor]) && frozen[cursor].content) {
        bakedDeltaTexts.add(frozen[cursor].content);
      }
      cursor += 1;
    }
    if (cursor >= frozen.length) {
      matchedAll = false;
      break;
    }
    const hit = matchesFrozenMsg(frozen[cursor], rm);
    if (!hit) {
      matchedAll = false;
      break;
    }
    if (hit.appendedDelta) {
      const searchText = typeof hit.appendedText === 'string' ? hit.appendedText : String(frozen[cursor].content || '');
      for (const t of ledgerTurns) {
        if (t && t.text && searchText.includes(t.text)) {
          bakedDeltaTexts.add(t.text);
        }
      }
    }
    cursor += 1;
  }

  if (matchedAll) {
    // Include any immediately trailing `after_last_user` delta belonging specifically to a
    // retained early turn (never swallowing a `before_last_user` delta belonging to the first trimmed turn!).
    while (cursor < frozen.length && isDeltaMessage(frozen[cursor])) {
      const dText = frozen[cursor].content || '';
      const ownerTurn = ledgerTurns.find((t) => t && t.text === dText);
      if (ownerTurn && retainedTurnIds.has(normalizeTurnBaseId(ownerTurn.id))) {
        bakedDeltaTexts.add(dText);
        cursor += 1;
      } else {
        break;
      }
    }
    const newlyBakedTurns = extractBakedChatTurnsFromRawRange(
      prevState.lastRawMessages,
      prevWindowStart,
      historyInfo.firstTrimmedPrevIdx,
      chatMessageIds,
      prevChatMeta,
      prevFullZone.part
    );
    return {
      frozenPreChat: cloneMessages(frozen.slice(0, cursor)),
      currSplitIdx: defaultCurrSplit,
      bakedDeltaTexts,
      disjointOk: true,
      bakedRawEnd: historyInfo.firstTrimmedPrevIdx,
      bakedChatTurns: [...prevPersistedBaked, ...newlyBakedTurns],
    };
  }

  // Conservative fallback: keep retained early messages inside `currZone.chatMessages` so no
  // conversation turns are ever silently dropped, and flag `disjointOk: false` if `basePreChat`
  // already baked earlier chat turns that `currSplitIdx: null` would duplicate (H3-R9).
  return {
    frozenPreChat: basePreChat,
    currSplitIdx: null,
    bakedDeltaTexts: emptyBaked,
    disjointOk: prevWindowStart <= baseRawPreLen && prevPersistedBaked.length === 0,
    bakedRawEnd: prevWindowStart,
    bakedChatTurns: prevPersistedBaked,
  };
}

function assembleSlidingWindowPrefix({
  basePreChat,
  prevChatMessages = null,
  prevChatStartOffset = 0,
  prevChatPart = null,
  currChatMessages,
  chatStartOffset,
  currChatPart = null,
  chatMessageIds = null,
  chatMeta = null,
  prevChatMeta = null,
  bakedDeltaTexts = null,
  ledger = null,
  pinnedTurns = null,
  anchoredTurns = null,
  currentActiveUserId = null,
  currentDeltaText = '',
  insertPosition = 'before_last_user',
  frozenTailSlots = [],
  pinnedPoolMessages = [],
  hoistToTop = true,
  excludeDynamicNegOffsets = null,
  extraDynamicAppended = [],
  cloneLedger = false,
}) {
  let resolvedPinned = pinnedTurns;
  let resolvedAnchored = anchoredTurns;
  if (!Array.isArray(resolvedPinned) || !Array.isArray(resolvedAnchored)) {
    const workingLedger = cloneLedger
      ? JSON.parse(JSON.stringify(ledger || { turns: [] }))
      : ledger;
    const slidingIds = buildSlidingActiveTurnIds(
      currChatMessages,
      chatStartOffset,
      chatMessageIds,
      chatMeta,
      currChatPart
    );
    const occMapById = Array.isArray(prevChatMessages)
      ? alignSlidingChatCorrespondence(
          prevChatMessages,
          prevChatStartOffset,
          currChatMessages,
          chatStartOffset,
          chatMessageIds,
          chatMeta,
          {
            prevChatMeta,
            prevCanonicalPart: prevChatPart,
            currCanonicalPart: currChatPart,
          }
        ).occMapById
      : null;
    const activeIdForDelta = currentDeltaText ? currentActiveUserId : null;
    const currentActiveOrdinal = activeIdForDelta
      ? computeAnchorSameIdOrdinal(
          currChatMessages,
          chatStartOffset,
          activeIdForDelta,
          chatMessageIds,
          chatMeta,
          currChatPart
        )
      : null;
    const parted = partitionSlidingLedgerTurns(workingLedger, slidingIds, activeIdForDelta, {
      occMapById,
      currentActiveOrdinal,
      bakedDeltaTexts,
    });
    resolvedPinned = parted.pinnedTurns;
    resolvedAnchored = parted.anchoredTurns;
  }
  const slidingChat = assembleSlidingChatWithDeltas(
    currChatMessages,
    chatStartOffset,
    resolvedPinned,
    resolvedAnchored,
    currentDeltaText ? currentActiveUserId : null,
    currentDeltaText,
    insertPosition,
    chatMessageIds,
    chatMeta,
    currChatPart
  );
  const pinnedDyn = collectPinnedDynamicTailMessages(
    frozenTailSlots,
    hoistToTop,
    excludeDynamicNegOffsets
  );
  const sealedSliding = sealPostPreChatSystemRoles(slidingChat, hoistToTop);
  const messages = [
    ...cloneMessages(basePreChat),
    ...cloneMessages(pinnedPoolMessages),
    ...pinnedDyn.messages,
    ...sealedSliding.messages,
    ...cloneMessages(extraDynamicAppended),
  ];
  return {
    messages,
    pinnedTurns: resolvedPinned,
    anchoredTurns: resolvedAnchored,
    sealedCount: sealedSliding.demotedCount + pinnedDyn.demotedCount,
  };
}

const ROUTINE_RESET_REASONS = new Set([
  'implicit_ttl_expired',
  'delta_tokens_limit',
  'frozen_turns_limit',
  'delta_tokens_limit_projected',
  'promotion_mode_changed',
  'tail_optimization_toggled',
  'insert_position_changed',
  'lorebook_pool_limit',
  'dynamic_lorebook_toggled',
  'dynamic_lorebook_baseline_upgrade',
  'hook_order_stabilized',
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

function resolveInsertPosition(settings) {
  const pos = settings?.insertPosition;
  if (pos === 'before_last_user' || pos === 'append_last_user' || pos === 'after_last_user') {
    return pos;
  }
  return DEFAULT_SETTINGS.insertPosition || 'before_last_user';
}

function resolveMaxJevCalls(settings) {
  const raw = Number(settings?.maxJevCallsPerTurn ?? DEFAULT_SETTINGS.maxJevCallsPerTurn);
  if (!Number.isFinite(raw)) return DEFAULT_SETTINGS.maxJevCallsPerTurn;
  return Math.min(3, Math.max(1, Math.trunc(raw)));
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
    if (!dec || slot.lockedKeepAtTail) {
      return {
        slotIdx: slot.slotIdx,
        negOffset: slot.negOffset,
        role: slot.role,
        isStatic: Boolean(slot.isStatic),
        signature: slot.signature || null,
        action: 'keep_at_tail',
        hoistRole: 'keep_role',
        locked: Boolean(slot.lockedKeepAtTail),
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
      hoistRole: dec.hoistRole || 'keep_role',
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

function buildFrozenTailSlotsFromPlan(
  tailPlan,
  currRawMessages,
  { rawPostMessages = null, hasPriorNonSystem = false } = {}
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
  const part = partitionPostMessagesByTailPlan(rawPost, tailPlan, { hasPriorNonSystem });
  const strippedSet = new Set(part.strippedNegOffsets);
  const matchedByNeg = part.matchedByNegOffset || new Map();
  const frozenTailSlots = [];

  for (const s of tailPlan.slots || []) {
    if (!s || !strippedSet.has(s.negOffset)) continue;
    const matchedPostIdx = matchedByNeg.get(s.negOffset);
    const baseMessage =
      Number.isInteger(matchedPostIdx) && matchedPostIdx >= 0 && matchedPostIdx < rawPost.length
        ? rawPost[matchedPostIdx]
        : list[list.length - s.negOffset];
    if (!baseMessage) continue;
    // When promoted directly into `frozenPreChat` on a fresh baseline, clear `dynamicAppend`
    // so the slot acts as a full first-class baseline frozen slot in the new Epoch.
    if (s.dynamicAppend) s.dynamicAppend = false;
    frozenTailSlots.push({
      slotIdx: s.slotIdx,
      negOffset: s.negOffset,
      ...(Number.isInteger(s.preferredNegOffset) ? { preferredNegOffset: s.preferredNegOffset } : {}),
      role: s.role,
      action: s.action,
      hoistRole: s.hoistRole || 'keep_role',
      dynamicAppend: false,
      signature: s.signature || null,
      baseMessage: cloneMessage(baseMessage),
    });
  }

  return {
    frozenTailSlots,
    keptPostMessages: part.keptPostMessages,
    keptEstimatedTokens: part.keptEstimatedTokens,
  };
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

function createJevTracker() {
  return {
    stages: [],
    callCount: 0,
    succeededCallCount: 0,
    failedCallCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    exactCostUsd: 0,
    estimatedCostUsd: 0,
    hasEstimatedCost: false,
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
  const calls = Number.isFinite(Number(res.callCount))
    ? Math.max(0, Math.trunc(Number(res.callCount)))
    : res.ok
      ? 1
      : 0;
  const lat = Number(res.latencyMs || 0);
  const inTok = Number(res.usage?.inputTokens || 0);
  const outTok = Number(res.usage?.outputTokens || 0);
  const cost = Number(res.usage?.costUsd || 0);
  const costEstimated = Boolean(res.usage?.costEstimated);
  const exactCost = Number.isFinite(Number(res.usage?.exactCostUsd))
    ? Number(res.usage.exactCostUsd)
    : costEstimated
      ? 0
      : cost;
  const estimatedCost = Number.isFinite(Number(res.usage?.estimatedCostUsd))
    ? Number(res.usage.estimatedCostUsd)
    : costEstimated
      ? cost
      : 0;
  const succeededCalls = Number.isFinite(Number(res.succeededCallCount))
    ? Math.max(0, Math.trunc(Number(res.succeededCallCount)))
    : res.ok
      ? calls
      : 0;
  const failedCalls = Number.isFinite(Number(res.failedCallCount))
    ? Math.max(0, Math.trunc(Number(res.failedCallCount)))
    : res.ok
      ? 0
      : Math.max(1, calls - succeededCalls);

  tracker.callCount += calls;
  tracker.succeededCallCount += succeededCalls;
  tracker.failedCallCount += failedCalls;
  tracker.latencyMs += lat;

  // Always accumulate already-billed usage/tokens/cost even on partial batch failure (M6).
  tracker.inputTokens += inTok;
  tracker.outputTokens += outTok;
  tracker.costUsd += cost;
  tracker.exactCostUsd += exactCost;
  tracker.estimatedCostUsd += estimatedCost;
  if (costEstimated || estimatedCost > 0) {
    tracker.hasEstimatedCost = true;
  }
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
    succeededCalls,
    failedCalls,
    latencyMs: lat,
    inputTokens: inTok,
    costUsd: cost,
    costEstimated,
    ...(res.ok ? {} : { reason: res.reason || 'jev_error' }),
  });
}

function finalizeJevTracker(tracker) {
  if (!tracker || tracker.stages.length === 0) return null;
  const usage = {
    inputTokens: tracker.inputTokens,
    outputTokens: tracker.outputTokens,
    costUsd: tracker.costUsd,
    exactCostUsd: tracker.exactCostUsd,
    estimatedCostUsd: tracker.estimatedCostUsd,
    costEstimated: tracker.hasEstimatedCost,
  };
  if (tracker.fatalError) {
    return {
      ok: false,
      reason: tracker.fatalError.reason,
      httpStatus: tracker.fatalError.httpStatus,
      error: tracker.fatalError.error,
      resolvedModel: tracker.resolvedModel,
      latencyMs: tracker.latencyMs,
      callCount: tracker.callCount,
      succeededCallCount: tracker.succeededCallCount,
      failedCallCount: tracker.failedCallCount,
      usage,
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
    succeededCallCount: tracker.succeededCallCount,
    failedCallCount: tracker.failedCallCount,
    usage,
    stages: tracker.stages,
    decisions: tracker.decisions,
    tailLayoutDecisions: tracker.tailLayoutDecisions,
    refinementDecisions: tracker.refinementDecisions,
  };
}

function makeOverflowFallbackDecision(hunk) {
  const levels = (hunk?.candidates || []).map((c) => c.level);
  const boundaryLevel = levels.includes('L2_section')
    ? 'L2_section'
    : levels.includes('L1_paragraph')
      ? 'L1_paragraph'
      : levels[0] || 'L4_message';
  return {
    hunkId: hunk?.id || 'overflow',
    action: hunk?.changeKind === 'removed' ? 'ignore_keep_frozen' : 'relocate_to_tail',
    actionConfidence: 0.5,
    lowActionConfidenceFallback: true,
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

const MIN_EPOCH_CONTENT_REF_TOKENS = 42;

function buildTurnItemsFromResolvedEntries(
  resolvedEntries,
  priorLatestByKey,
  carriedEvictedItems,
  turnLabel,
  priorActiveByContentHash = null,
  baselineRefs = [],
  disappearingScopePrefixes = null
) {
  const selectedSpansByMsg = new Map();
  const seenKeysThisTurn = new Set();
  const seenRefLabelsThisTurn = new Set();
  const turnItems = [];
  const activeEntryIndices = [];
  let seq = 0;

  // Pre-scan keys/containers actively modified, removed, or disappearing in this turn so
  // cross-slot reference borrowing & existing borrowed refs never point to a dying source (H2-R7, H2-R12).
  const supersededKeysThisTurn = new Set();
  const supersededContainerPrefixesThisTurn = new Set(
    disappearingScopePrefixes ? [...disappearingScopePrefixes] : []
  );
  for (let idx = 0; idx < resolvedEntries.length; idx++) {
    const entry = resolvedEntries[idx];
    if (!entry || entry.droppedByRefinement || !entry.blockText) continue;
    const preId = buildBlockIdentity(entry.hunk, entry.decision, entry.selectedCandidate);
    const prePrior = priorLatestByKey.get(preId.key);
    if (preId.isRemovalNotice || (prePrior && prePrior.hash !== hashText(entry.blockText))) {
      supersededKeysThisTurn.add(preId.key);
      if (preId.isWholeMessage && preId.wholeMessageKey) {
        supersededKeysThisTurn.add(preId.wholeMessageKey);
        const msgPref = preId.wholeMessageKey.replace(/:__msg__$/, ':');
        if (msgPref !== preId.wholeMessageKey) supersededContainerPrefixesThisTurn.add(msgPref);
      } else if (
        preId.containerKey &&
        (entry.selectedCandidate?.level === 'L2_section' ||
          entry.selectedCandidate?.level === 'L3_parent' ||
          entry.selectedCandidate?.level === 'L4_message')
      ) {
        supersededKeysThisTurn.add(preId.containerKey);
        supersededContainerPrefixesThisTurn.add(`${preId.containerKey}:`);
      }
    }
  }
  const isSupersededThisTurn = (k) => {
    if (!k) return false;
    if (supersededKeysThisTurn.has(k)) return true;
    for (const pref of supersededContainerPrefixesThisTurn) {
      if (k.startsWith(pref)) return true;
    }
    return false;
  };

  for (let idx = 0; idx < resolvedEntries.length; idx++) {
    const entry = resolvedEntries[idx];
    if (!entry || entry.droppedByRefinement) continue;
    const { hunk, decision, selectedCandidate, blockText } = entry;
    if (!blockText) continue;

    // Deduplicate identical or strictly contained character spans within the same message
    const hasNumericSpan =
      selectedCandidate &&
      Number.isFinite(selectedCandidate.start) &&
      Number.isFinite(selectedCandidate.end);
    if (hasNumericSpan) {
      const existingSpans = selectedSpansByMsg.get(hunk.messageIndex) || [];
      const covered = existingSpans.some(
        (sp) => sp.start <= selectedCandidate.start && selectedCandidate.end <= sp.end
      );
      if (covered) continue;
      existingSpans.push({ start: selectedCandidate.start, end: selectedCandidate.end });
      selectedSpansByMsg.set(hunk.messageIndex, existingSpans);
    }

    const blockId = buildBlockIdentity(hunk, decision, selectedCandidate);
    let blockKey = blockId.key;
    let disambiguatedThisTurn = false;
    if (seenKeysThisTurn.has(blockKey)) {
      // Independent non-overlapping span (or distinct removal notice) whose persistent key still
      // collided: disambiguate deterministically instead of silently dropping the edit (H1-R33).
      const spanDisambig =
        selectedCandidate && Number.isInteger(selectedCandidate.relLineInContainer)
          ? `rel${selectedCandidate.relLineInContainer}`
          : selectedCandidate && Number.isInteger(selectedCandidate.lineStart)
            ? `line${selectedCandidate.lineStart}`
            : hasNumericSpan
              ? `span${selectedCandidate.start}_${selectedCandidate.end}`
              : Number.isInteger(hunk.aLineStart)
                ? `aline${hunk.aLineStart}`
                : `hunk${idx}`;
      let candidateKey = `${blockKey}:${spanDisambig}`;
      let dupIdx = 2;
      while (seenKeysThisTurn.has(candidateKey)) {
        candidateKey = `${blockKey}:${spanDisambig}:${dupIdx}`;
        dupIdx += 1;
      }
      blockKey = candidateKey;
      disambiguatedThisTurn = true;
    }
    seenKeysThisTurn.add(blockKey);

    const contentHash = hashText(blockText);
    const blockTokens = estimateTokens(blockText);
    const { fullLabel, shortLabel, plainOrigin } = buildSourceLabel(hunk, decision, selectedCandidate);
    const prior = priorLatestByKey.get(blockKey);
    const ownerMismatch = Boolean(
      prior?.ownerLabel && blockId.ownerLabel && prior.ownerLabel !== blockId.ownerLabel
    );
    const positionalPriorMatch =
      !blockId.positionalFallback ||
      Boolean(
        prior &&
          (prior.ownerLabel || null) === (blockId.ownerLabel || null) &&
          Number.isInteger(prior.containerLineCount) &&
          prior.containerLineCount === blockId.containerLineCount
      );
    const allowPriorRef = Boolean(
      !blockId.isRemovalNotice &&
        prior &&
        !prior.refInvalidated &&
        !(prior.borrowedRef && prior.refSourceKey && isSupersededThisTurn(prior.refSourceKey)) &&
        !ownerMismatch &&
        prior.hash &&
        prior.hash === contentHash &&
        !blockId.ambiguousFieldKey &&
        !disambiguatedThisTurn &&
        positionalPriorMatch
    );
    const activeByHashCand =
      !blockId.isRemovalNotice &&
      !prior &&
      blockId.allowCrossKeyContentRef === true &&
      !blockId.ambiguousFieldKey &&
      !disambiguatedThisTurn &&
      blockTokens >= MIN_EPOCH_CONTENT_REF_TOKENS &&
      priorActiveByContentHash
        ? priorActiveByContentHash.get(contentHash)
        : null;
    const activeByHash =
      activeByHashCand && !isSupersededThisTurn(activeByHashCand.key) ? activeByHashCand : null;

    if (allowPriorRef) {
      if (!seenRefLabelsThisTurn.has(prior.contentLabel)) {
        seenRefLabelsThisTurn.add(prior.contentLabel);
        turnItems.push({
          key: blockKey,
          ...(prior.refSourceKey ? { refSourceKey: prior.refSourceKey } : {}),
          ...(prior.borrowedRef ? { borrowedRef: true } : {}),
          hash: contentHash,
          textLen: prior.textLen || blockText.length,
          textTokens: prior.textTokens || blockTokens,
          mode: 'ref',
          contentLabel: prior.contentLabel,
          sourceCategory: decision.sourceCategory,
          sourceLabel: fullLabel,
          shortLabel: prior.shortLabel || shortLabel,
          plainOrigin,
          priority: decision.priorityScore,
          strongOverrideWarning: false,
          ...(blockId.containerKey ? { containerKey: blockId.containerKey } : {}),
          ...(blockId.ancestorContainerKeys ? { ancestorContainerKeys: blockId.ancestorContainerKeys } : {}),
          ...(blockId.isWholeMessage ? { isWholeMessage: true, wholeMessageKey: blockId.wholeMessageKey } : {}),
          ...(blockId.coveredFieldKeys ? { coveredFieldKeys: blockId.coveredFieldKeys } : {}),
          ...(blockId.ownerLabel ? { ownerLabel: blockId.ownerLabel } : {}),
          ...(blockId.subParaScope ? { subParaScope: blockId.subParaScope } : {}),
          ...(Number.isInteger(blockId.ownerSubParaOrdinal) ? { ownerSubParaOrdinal: blockId.ownerSubParaOrdinal } : {}),
          ...(Number.isInteger(blockId.containerLineCount) ? { containerLineCount: blockId.containerLineCount } : {}),
          ...(blockId.allowCrossKeyContentRef ? { allowCrossKeyContentRef: true } : {}),
        });
      }
    } else if (activeByHash) {
      if (!seenRefLabelsThisTurn.has(activeByHash.contentLabel)) {
        seenRefLabelsThisTurn.add(activeByHash.contentLabel);
        // Key cross-slot content refs under the DESTINATION `blockKey` (recording `refSourceKey`
        // separately) so ledger replay can NEVER resurrect an invalidated source key and future
        // disappearance of the destination slot invalidates this ref cleanly (H2-R5).
        turnItems.push({
          key: blockKey,
          refSourceKey: activeByHash.key || null,
          borrowedRef: true,
          hash: contentHash,
          textLen: activeByHash.textLen || blockText.length,
          textTokens: activeByHash.textTokens || blockTokens,
          mode: 'ref',
          contentLabel: activeByHash.contentLabel,
          sourceCategory: decision.sourceCategory,
          sourceLabel: fullLabel,
          shortLabel: activeByHash.shortLabel || shortLabel,
          plainOrigin,
          priority: decision.priorityScore,
          strongOverrideWarning: false,
          ...(blockId.containerKey ? { containerKey: blockId.containerKey } : {}),
          ...(blockId.ancestorContainerKeys ? { ancestorContainerKeys: blockId.ancestorContainerKeys } : {}),
          ...(blockId.isWholeMessage ? { isWholeMessage: true, wholeMessageKey: blockId.wholeMessageKey } : {}),
          allowCrossKeyContentRef: true,
        });
      }
    } else {
      seq += 1;
      const contentLabel = `T${turnLabel}-${seq}`;
      const canSupersedePrior = Boolean(
        !blockId.isRemovalNotice &&
          prior &&
          !prior.refInvalidated &&
          !prior.borrowedRef &&
          !ownerMismatch &&
          !blockId.ambiguousFieldKey &&
          positionalPriorMatch
      );
      activeEntryIndices.push(idx);
      turnItems.push({
        key: blockKey,
        hash: contentHash,
        textLen: blockText.length,
        textTokens: blockTokens,
        mode: canSupersedePrior ? 'update' : 'full',
        contentLabel,
        ...(canSupersedePrior ? { replaces: prior.contentLabel } : {}),
        ...(blockId.isRemovalNotice ? { isRemovalNotice: true } : {}),
        sourceCategory: decision.sourceCategory,
        sourceLabel: fullLabel,
        shortLabel,
        plainOrigin,
        priority: decision.priorityScore,
        strongOverrideWarning: Boolean(decision.strongOverrideWarning),
        text: blockText,
        ...(blockId.containerKey ? { containerKey: blockId.containerKey } : {}),
        ...(blockId.ancestorContainerKeys ? { ancestorContainerKeys: blockId.ancestorContainerKeys } : {}),
        ...(blockId.isWholeMessage ? { isWholeMessage: true, wholeMessageKey: blockId.wholeMessageKey } : {}),
        ...(blockId.coveredFieldKeys ? { coveredFieldKeys: blockId.coveredFieldKeys } : {}),
        ...(blockId.coverageIncomplete ? { coverageIncomplete: true } : {}),
        ...(blockId.ownerLabel ? { ownerLabel: blockId.ownerLabel } : {}),
        ...(blockId.subParaScope ? { subParaScope: blockId.subParaScope } : {}),
        ...(Number.isInteger(blockId.ownerSubParaOrdinal) ? { ownerSubParaOrdinal: blockId.ownerSubParaOrdinal } : {}),
        ...(blockId.allowCrossKeyContentRef ? { allowCrossKeyContentRef: true } : {}),
        ...(blockId.positionalFallback
          ? {
              ownerLabel: blockId.ownerLabel || null,
              containerLineCount: blockId.containerLineCount,
            }
          : {}),
      });
    }
  }

  // Carry forward any active items from evicted sliding-window turns that weren't updated this turn.
  for (const carried of carriedEvictedItems) {
    if (seenKeysThisTurn.has(carried.key)) continue;
    seenKeysThisTurn.add(carried.key);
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
    seenKeysThisTurn.add(bKey);
    const label = `Baseline-Slot-${bref.slotNeg}`;
    const metaSuffix = bref.metadataNote ? ` [${bref.metadataNote}]` : '';
    turnItems.push({
      key: bKey,
      hash: bref.hash,
      textLen: Number(bref.chars || 0),
      mode: 'baseline_ref',
      ...(bref.modifiedReappearance ? { modifiedReappearance: true } : {}),
      ...(bref.metadataNote ? { metadataNote: bref.metadataNote } : {}),
      contentLabel: label,
      sourceCategory: 'memory_summary',
      sourceLabel: `기억·요약 · 출처: Post-Slot -${bref.slotNeg}${metaSuffix}`,
      shortLabel: `"${String(bref.snippet || '').trim()}…"${metaSuffix}`,
      plainOrigin: `Post-Slot -${bref.slotNeg}`,
      priority: 1,
      strongOverrideWarning: false,
    });
  }

  const deltaText = formatDeltaMarkdown(turnLabel, turnItems);
  const deltaTokens = estimateTokens(deltaText);
  return { turnItems, deltaText, deltaTokens, activeEntryIndices };
}

/**
 * Locate the trailing active `user` message ONLY when the message slice genuinely ends on a
 * non-synthetic `user` turn. Never jumps backward across a trailing `assistant` reply in
 * empty-input Generate requests (P1-LB-R11).
 */
function findTrailingActiveUserIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || isJevcacheSyntheticMessage(m)) continue;
    return m.role === 'user' ? i : -1;
  }
  return -1;
}

function buildTieredOutgoingMessages({
  frozenSentPrefix = [],
  activeLorebookMsg = null,
  deferredTailMessages = [],
  keptPostMessages = [],
}) {
  return [
    ...cloneMessages(frozenSentPrefix),
    ...(activeLorebookMsg ? [cloneMessage(activeLorebookMsg)] : []),
    ...cloneMessages(deferredTailMessages),
    ...cloneMessages(keptPostMessages),
  ];
}

function assembleBaselineMessages(state) {
  return buildTieredOutgoingMessages({
    frozenSentPrefix: state?.frozenSentPrefix || [],
    activeLorebookMsg: state?.lastActiveLorebookMsg || null,
    deferredTailMessages: state?.lastDeferredTailMessages || [],
    keptPostMessages: state?.lastPostMessages || [],
  });
}

function finalizeBaselineWithLorebooks({
  state,
  origRawHash,
  extractedEntries = [],
  settings = null,
  dynamicLorebookEnabled = false,
  lorebookPoolEnabled = false,
  recordDynamicSetting = dynamicLorebookEnabled,
  recordPoolSetting = lorebookPoolEnabled,
  isolatedBaseline = false,
  insertPosition = DEFAULT_SETTINGS.insertPosition,
}) {
  if (!state) return state;
  const emptyPool = createEmptyLorebookPool(state.epochId);
  state.lastRawHash = origRawHash;
  state.dynamicLorebookIsolation = Boolean(recordDynamicSetting);
  state.lorebookPoolEnabled = Boolean(recordPoolSetting);
  state.lorebookIsolationVersion = LOREBOOK_ISOLATION_VERSION;
  state.lorebookIsolatedBaseline = Boolean(isolatedBaseline);
  state.lastActiveLorebookMsg = null;
  state.lastDeferredTailMessages = [];
  state.lorebookPool = emptyPool;

  if (!dynamicLorebookEnabled || !Array.isArray(extractedEntries) || extractedEntries.length === 0) {
    return state;
  }

  const poolRes = evaluateLorebookPoolTransition(emptyPool, extractedEntries, settings, {
    epochId: state.epochId,
  });
  state.lorebookPool = poolRes.nextPool;
  state.lastActiveLorebookMsg = poolRes.activeLorebookMsg || null;

  if (
    poolRes.activeLorebookMsg &&
    insertPosition === 'before_last_user' &&
    !(state.detectedPostCount > 0)
  ) {
    const preLen = Array.isArray(state.frozenPreChat) ? state.frozenPreChat.length : 0;
    const chatPortion = Array.isArray(state.frozenSentPrefix)
      ? state.frozenSentPrefix.slice(preLen)
      : [];
    const relUserIdx = findTrailingActiveUserIndex(chatPortion);
    if (relUserIdx >= 0) {
      const splitIdx = preLen + relUserIdx;
      state.lastDeferredTailMessages = cloneMessages(state.frozenSentPrefix.slice(splitIdx));
      state.frozenSentPrefix = state.frozenSentPrefix.slice(0, splitIdx);
    }
  }

  return state;
}

/**
 * Assemble a non-sliding turn into strict 3-Tier layout:
 * [Tier 1: Frozen Prefix + prior chat]
 *   -> [Tier 1.5: Newly promoted Lorebook Reference Pool + newly dynamically frozen tail slots]
 *   -> [Tier 2: Persistent State Delta Ledger]
 *   -> [Tier 3: Non-Persistent Active Dynamic Lorebook Zone (NOT stored in frozenSentPrefix)]
 *   -> [Deferred Latest User Message (for before_last_user) / Kept Post Messages]
 */
function assembleTieredNonSlidingTurn({
  workingFrozenSentPrefix,
  workingDeferredTail = [],
  baseNewTailMessages = [],
  deltaText = '',
  newlyPooledMsg = null,
  activeLorebookMsg = null,
  dynamicAppendedMessages = [],
  insertPosition = DEFAULT_SETTINGS.insertPosition,
  hasShiftedPostSuffix = false,
  hoistToTop = true,
}) {
  // P1-LB-R6: Commit the PREVIOUS turn's deferred tail onto `workingFrozenSentPrefix` FIRST,
  // then run `assembleTailWithDelta` and active-user target detection strictly on the CURRENT
  // turn's `baseNewTailMessages`. This ensures empty-input Generate (`baseNewTailMessages = [A1]`,
  // no new user message) appends the current delta & Tier 3 AFTER `[U1, A1]` instead of jumping
  // backward before historical `U1`.
  const committedDeferred = sealPostPreChatSystemRoles(
    cloneMessages(workingDeferredTail),
    hoistToTop
  );
  const basePrefixWithDeferred = [
    ...cloneMessages(workingFrozenSentPrefix),
    ...committedDeferred.messages,
  ];
  const tailWithDelta = assembleTailWithDelta(
    cloneMessages(baseNewTailMessages),
    deltaText,
    insertPosition,
    hasShiftedPostSuffix
  );
  const sealedTail = sealPostPreChatSystemRoles(tailWithDelta, hoistToTop);
  const sealedMsgs = sealedTail.messages;
  const totalSealedCount = committedDeferred.demotedCount + sealedTail.demotedCount;
  const dynMsgs = cloneMessages(dynamicAppendedMessages);

  if (activeLorebookMsg && insertPosition === 'before_last_user' && !hasShiftedPostSuffix) {
    const splitUserIdx = findTrailingActiveUserIndex(sealedMsgs);
    if (splitUserIdx >= 0) {
      const prefixPart = sealedMsgs.slice(0, splitUserIdx);
      let beforeDelta = prefixPart;
      let trailingDelta = [];
      if (
        deltaText &&
        prefixPart.length > 0 &&
        isDeltaMessage(prefixPart[prefixPart.length - 1])
      ) {
        beforeDelta = prefixPart.slice(0, -1);
        trailingDelta = [prefixPart[prefixPart.length - 1]];
      }
      const nextFrozenPrefix = [
        ...basePrefixWithDeferred,
        ...beforeDelta,
        ...(newlyPooledMsg ? [cloneMessage(newlyPooledMsg)] : []),
        ...dynMsgs,
        ...trailingDelta,
      ];
      return {
        nextFrozenPrefix,
        deferredTailMessages: sealedMsgs.slice(splitUserIdx),
        activeLorebookMsg: cloneMessage(activeLorebookMsg),
        sealedCount: totalSealedCount,
      };
    }
  }

  let beforeEndDelta = sealedMsgs;
  let endDelta = [];
  if (
    deltaText &&
    newlyPooledMsg &&
    sealedMsgs.length > 0 &&
    isDeltaMessage(sealedMsgs[sealedMsgs.length - 1])
  ) {
    beforeEndDelta = sealedMsgs.slice(0, -1);
    endDelta = [sealedMsgs[sealedMsgs.length - 1]];
  }
  const nextFrozenPrefix = [
    ...basePrefixWithDeferred,
    ...beforeEndDelta,
    ...(newlyPooledMsg ? [cloneMessage(newlyPooledMsg)] : []),
    ...dynMsgs,
    ...endDelta,
  ];
  return {
    nextFrozenPrefix,
    deferredTailMessages: [],
    activeLorebookMsg: activeLorebookMsg ? cloneMessage(activeLorebookMsg) : null,
    sealedCount: totalSealedCount,
  };
}

function splitSlidingPrefixForActiveLorebook({
  slidingMessages,
  basePreChatLen = 0,
  extraDynamicCount = 0,
  activeLorebookMsg = null,
  insertPosition = DEFAULT_SETTINGS.insertPosition,
  hasShiftedPostSuffix = false,
}) {
  if (!activeLorebookMsg || insertPosition !== 'before_last_user' || hasShiftedPostSuffix) {
    return {
      nextFrozenPrefix: slidingMessages,
      deferredTailMessages: [],
      activeLorebookMsg: activeLorebookMsg ? cloneMessage(activeLorebookMsg) : null,
    };
  }
  const safeExtra = Math.max(0, Math.min(extraDynamicCount, slidingMessages.length));
  const mainPart = slidingMessages.slice(0, slidingMessages.length - safeExtra);
  const extraPart = safeExtra > 0 ? slidingMessages.slice(slidingMessages.length - safeExtra) : [];
  const chatSlice = mainPart.slice(basePreChatLen);
  const relUserIdx = findTrailingActiveUserIndex(chatSlice);
  if (relUserIdx < 0) {
    return {
      nextFrozenPrefix: slidingMessages,
      deferredTailMessages: [],
      activeLorebookMsg: cloneMessage(activeLorebookMsg),
    };
  }
  const splitIdx = basePreChatLen + relUserIdx;
  return {
    nextFrozenPrefix: [...mainPart.slice(0, splitIdx), ...extraPart],
    deferredTailMessages: mainPart.slice(splitIdx),
    activeLorebookMsg: cloneMessage(activeLorebookMsg),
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
  insertPosition = DEFAULT_SETTINGS.insertPosition || 'before_last_user'
) {
  const postOverride =
    Number.isInteger(detectedPostCount) && detectedPostCount > 0 ? detectedPostCount : null;
  const zone = extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, postOverride);
  const activeTurn = findActiveTurn(currRawMessages, chatMessageIds, chatMeta);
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
  let tailPlan = null;
  let frozenTailSlots = [];

  const baselineTailPostCount = postOverride || zone.postMessages.length;
  const hasPriorNonSystemChat = zone.chatMessages.some((m) => m && m.role !== 'system');
  if (
    tailOptEnabled &&
    baselineTailPostCount > 0 &&
    preservedTailPlan &&
    validateTailPlan(preservedTailPlan, currRawMessages, baselineTailPostCount)
  ) {
    tailPlan = JSON.parse(JSON.stringify(preservedTailPlan));
    const built = buildFrozenTailSlotsFromPlan(tailPlan, currRawMessages, {
      rawPostMessages: zone.postMessages,
      hasPriorNonSystem: hasPriorNonSystemChat,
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
    chatMeta,
    postCountOverride: postOverride,
    turnSeq: nextTurnSeq(baseHistory),
    nowMs,
  });
  const blueprint = preservedBlueprint
    ? { ...JSON.parse(JSON.stringify(preservedBlueprint)), epochId }
    : createEmptyBlueprint(epochId);

  const initLedger = createEmptyLedger(zone.part.firstChatId, staticHash, epochId);
  initLedger.prefixMessageIds = zone.prefixMessages.map((_, idx) => `m${idx}`);
  initLedger.nextMessageSeq = zone.prefixMessages.length;
  const savedRescuedMeta = buildSavedRescuedChatMeta(currRawMessages, zone.part, chatMessageIds, chatMeta);
  const initialHistoricalRescuedAnchors = buildUpdatedHistoricalRescuedAnchors(
    chatMeta?.historicalRescuedAnchors || null,
    currRawMessages,
    zone.part,
    chatMessageIds,
    chatMeta
  );

  return {
    scopeKey,
    epochId,
    frozenPreChat,
    frozenSentPrefix,
    preChatPromotionMode: promotionMode,
    hoistSystemPreChat: effectiveHoist,
    tailOptimizationEnabled: Boolean(tailOptEnabled),
    insertPosition: insertPosition || DEFAULT_SETTINGS.insertPosition || 'before_last_user',
    tailPlan,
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
    lastChatWindowStartIdx: zone.preChatMessages.length,
    bakedChatTurns: [],
    ...(savedRescuedMeta ? { lastRescuedChatMeta: savedRescuedMeta } : {}),
    ...(initialHistoricalRescuedAnchors.length > 0
      ? { historicalRescuedAnchors: initialHistoricalRescuedAnchors }
      : {}),
    lastRequestAtMs: nowMs,
    beforeLastTurn: null,
    turnHistory: appendTurnHistory(baseHistory, entry),
    blueprint,
    ledger: initLedger,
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
  insertPosition = DEFAULT_SETTINGS.insertPosition || 'before_last_user'
) {
  const keepBlueprint =
    ROUTINE_RESET_REASONS.has(reason) && Boolean(blueprintOverride || prevState?.blueprint);
  let carriedPostCount = 0;
  let carriedTailPlan = null;

  const dropPrevTailPlan =
    reason === 'tail_optimization_toggled' || reason === 'frozen_tail_slots_lost';
  const candidatePost =
    Number.isInteger(detectedPostCountOverride) && detectedPostCountOverride > 0
      ? detectedPostCountOverride
      : dropPrevTailPlan
        ? 0
        : Number(prevState?.detectedPostCount || 0);
  if (candidatePost > 0 && Array.isArray(prevState?.lastRawMessages)) {
    carriedPostCount = validateDetectedPostCount(
      prevState.lastRawMessages,
      currRawMessages,
      candidatePost,
      chatMessageIds
    );
  }

  // Carry any structurally validated tailPlan across routine/rewrite resets (except explicit
  // toggle-off or `frozen_tail_slots_lost`, where stale `prevState.tailPlan` MUST be dropped, H2)
  // so the new Epoch starts cleanly with `#1 system` frozen tail slots and `< 2,049 tok` tail!
  const candidatePlan = tailPlanOverride || (dropPrevTailPlan ? null : prevState?.tailPlan || null);
  const planPostCount =
    carriedPostCount > 0
      ? carriedPostCount
      : extractPrefixZone(currRawMessages, chatMessageIds, null, chatMeta, null).postMessages.length;
  if (
    tailOptEnabled &&
    !dropPrevTailPlan &&
    planPostCount > 0 &&
    candidatePlan &&
    validateTailPlan(candidatePlan, currRawMessages, planPostCount)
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
    insertPosition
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
  activeUser,
  tailOptEnabled,
  apiKey,
  settings,
  evaluateTailLayoutFn,
  maxJevCalls,
  jevTracker = null,
  jevCallsUsed = 0,
  nowMs = Date.now(),
  isStaleFn = null,
}) {
  if (typeof isStaleFn === 'function' && isStaleFn()) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null, abortedStale: true };
  }
  if (
    !baselineState ||
    baselineState.tailPlan ||
    !tailOptEnabled ||
    !hasUsableProviderConfig(settings, apiKey) ||
    typeof evaluateTailLayoutFn !== 'function' ||
    jevCallsUsed >= maxJevCalls ||
    !Array.isArray(baselineState.lastPostMessages) ||
    baselineState.lastPostMessages.length === 0
  ) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null };
  }

  const postCount = baselineState.lastPostMessages.length;
  const analysis = analyzeSingleTurnTailSlots(rawList, postCount, {
    chatMessageIds,
    activeTurnIndex: activeUser?.index ?? -1,
  });

  if (
    analysis.candidateSlots.length === 0 ||
    analysis.candidateEstimatedTokens < BASELINE_TAIL_OPT_MIN_TOKENS
  ) {
    return { state: baselineState, jevTracker, jevCallsUsed, keptTailTokens: null };
  }

  const tracker = jevTracker || createJevTracker();
  if (typeof isStaleFn === 'function' && isStaleFn()) {
    return { state: baselineState, jevTracker: tracker, jevCallsUsed, keptTailTokens: null, abortedStale: true };
  }
  const layoutRes = await evaluateTailLayoutFn({
    candidateSlots: analysis.candidateSlots,
    contextInfo: {
      totalMessages: rawList.length,
      postCount,
      estimatedPostTokens: analysis.totalEstimatedTokens,
      activeTurnNegOffset: analysis.activeTurnNegOffset,
      singleTurnBaseline: true,
    },
    apiKey,
    settings,
  });
  const nextCallsUsed =
    jevCallsUsed + (Number.isFinite(Number(layoutRes?.callCount)) ? Number(layoutRes.callCount) : 1);
  recordJevStage(tracker, 'tail_layout', layoutRes, { fatal: false });
  if (typeof isStaleFn === 'function' && isStaleFn()) {
    return { state: baselineState, jevTracker: tracker, jevCallsUsed: nextCallsUsed, keptTailTokens: null, abortedStale: true };
  }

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
  const hasPriorNonSystem = chatPortion.some((m) => m && m.role !== 'system');
  // Use untouched `rawList.slice(-postCount)` so original `role: 'system'` slots match `tailPlan`!
  const rawPostSlice = rawList.slice(-postCount);
  const built = buildFrozenTailSlotsFromPlan(planned, rawList, {
    rawPostMessages: rawPostSlice,
    hasPriorNonSystem,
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
 * @param {{
 *   scopeKey: string,
 *   currRawMessages: RisuMessage[],
 *   prevScopeState: ScopeState | null,
 *   chatMessageIds: Set<string>,
 *   liveChatMessageIds?: Set<string> | null,
 *   chatMeta?: Record<string, any> | null,
 *   lorebookHints?: LorebookHint[],
 *   lorebookEntries?: RisuLorebookEntry[],
 *   lorebookCatalogLoaded?: boolean,
 *   hookOrderShifted?: boolean,
 *   settings: JevcacheSettings,
 *   apiKey: string,
 *   evaluateJevFn: Function,
 *   evaluateTailLayoutFn?: Function | null,
 *   evaluateTailRefinementFn?: Function | null,
 *   nowMs?: number,
 *   isStaleFn?: (() => boolean) | null,
 * }} params
 * @returns {Promise<RebuildResult>}
 */
export async function processRequestTurn(params) {
  const res = await processRequestTurnCore(params);
  if (
    !res ||
    res.outcome === 'passthrough_empty' ||
    res.outcome === 'aborted_stale' ||
    !Array.isArray(params?.currRawMessages) ||
    params.currRawMessages.length === 0
  ) {
    return res;
  }
  const syncedMessages = Array.isArray(res.messages)
    ? syncCacheBreakpointsFromRaw(res.messages, params.currRawMessages)
    : res.messages;
  let nextState = res.nextScopeState;
  if (nextState && nextState !== params.prevScopeState) {
    const fPrefix = Array.isArray(nextState.frozenSentPrefix) ? nextState.frozenSentPrefix : [];
    const fDeferred = Array.isArray(nextState.lastDeferredTailMessages)
      ? nextState.lastDeferredTailMessages
      : [];
    const fPost = Array.isArray(nextState.lastPostMessages) ? nextState.lastPostMessages : [];
    const combined = [...fPrefix, ...fDeferred, ...fPost];
    const syncedCombined = syncCacheBreakpointsFromRaw(combined, params.currRawMessages);
    if (syncedCombined !== combined) {
      nextState = {
        ...nextState,
        frozenSentPrefix: syncedCombined.slice(0, fPrefix.length),
        ...(Array.isArray(nextState.lastDeferredTailMessages)
          ? {
              lastDeferredTailMessages: syncedCombined.slice(
                fPrefix.length,
                fPrefix.length + fDeferred.length
              ),
            }
          : {}),
        ...(Array.isArray(nextState.lastPostMessages)
          ? {
              lastPostMessages: syncedCombined.slice(fPrefix.length + fDeferred.length),
            }
          : {}),
      };
    }
  }
  if (syncedMessages === res.messages && nextState === res.nextScopeState) {
    return res;
  }
  return {
    ...res,
    messages: syncedMessages,
    nextScopeState: nextState,
  };
}

async function processRequestTurnCore({
  scopeKey,
  currRawMessages,
  prevScopeState,
  chatMessageIds,
  liveChatMessageIds = null,
  chatMeta = null,
  lorebookHints = [],
  lorebookEntries = [],
  lorebookCatalogLoaded = undefined,
  hookOrderShifted = false,
  settings,
  apiKey,
  evaluateJevFn,
  evaluateTailLayoutFn = null,
  evaluateTailRefinementFn = null,
  nowMs = Date.now(),
  isStaleFn = null,
}) {
  const origRawList = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (origRawList.length === 0) {
    return {
      outcome: 'passthrough_empty',
      messages: origRawList,
      nextScopeState: prevScopeState || null,
      prefixPreserved: false,
      jevResult: null,
    };
  }

  const isAborted = () => typeof isStaleFn === 'function' && Boolean(isStaleFn());
  const makeAbortedResult = (tracker = null) => ({
    outcome: 'aborted_stale',
    reason: 'config_or_scope_changed',
    messages: cloneMessages(origRawList),
    nextScopeState: null,
    prefixPreserved: false,
    jevResult: finalizeJevTracker(tracker),
  });
  if (isAborted()) {
    return makeAbortedResult(null);
  }

  // M7: Never mutate roles (system promotion/hoisting/tail optimization) on first request or while
  // staying unconfigured; if a previously configured scope loses its provider config, preserve
  // `layoutSettingChanged = false` so Step 8 cleanly reaches `fail_open` (`missing_api_key` /
  // `missing_custom_config`) rather than silently auto-rebasing.
  const providerReady = hasUsableProviderConfig(settings, apiKey);
  const preserveUnconfiguredLayout =
    !providerReady && (!prevScopeState || prevScopeState.preChatPromotionMode === 'off');
  const promotionMode = preserveUnconfiguredLayout ? 'off' : resolvePromotionMode(settings);
  const hoistToTop =
    !preserveUnconfiguredLayout && promotionMode !== 'off' && resolveHoistToTop(settings);
  const tailOptEnabled = !preserveUnconfiguredLayout && resolveTailOptEnabled(settings);
  const dynamicLorebookEnabled =
    !preserveUnconfiguredLayout && providerReady && settings?.dynamicLorebookIsolation !== false;
  const lorebookPoolEnabled = dynamicLorebookEnabled && settings?.lorebookPoolEnabled !== false;
  const insertPosition = resolveInsertPosition(settings);
  const maxJevCalls = resolveMaxJevCalls(settings);
  // Always hash the ORIGINAL unstripped request so lorebook activation/deactivation skips
  // identical-request replay and enters fast_path to update Tier 3 cleanly.
  const currRawHash = rawMessagesHash(origRawList);
  const initialChatMeta = withHistoricalRescuedAnchors(chatMeta, prevScopeState?.historicalRescuedAnchors);

  // Pre-Diff Dynamic Lorebook Isolation (Pattern A standalone + Pattern B lossless in-message split).
  // Executes strictly BEFORE promotePreChatMessages, checkFastPath, extractPrefixDiff,
  // buildThreeTurnProfile, matchHunksAgainstBlueprint, and changeRatio.
  const lorebookExtract = dynamicLorebookEnabled
    ? extractDynamicLorebooksFromPreChat(origRawList, lorebookEntries, {
        chatMessageIds,
        chatMeta: initialChatMeta,
      })
    : {
        strippedMessages: origRawList,
        extractedEntries: [],
        patternACount: 0,
        patternBCount: 0,
        verifiedSplits: 0,
        abortedSplits: 0,
        catalogSize: 0,
      };
  const rawList =
    lorebookExtract.extractedEntries.length > 0 ? lorebookExtract.strippedMessages : origRawList;
  const catalogVerifiedAvailable = Boolean(
    lorebookCatalogLoaded === true ||
      (lorebookCatalogLoaded === undefined && Array.isArray(lorebookEntries) && lorebookEntries.length > 0)
  );

  const finalizeFreshBaseline = (
    freshState,
    {
      enabled = dynamicLorebookEnabled,
      recordDynamicSetting = enabled,
      recordPoolSetting = enabled && lorebookPoolEnabled,
      isolatedBaseline = Boolean(enabled && catalogVerifiedAvailable),
    } = {}
  ) =>
    finalizeBaselineWithLorebooks({
      state: freshState,
      origRawHash: currRawHash,
      extractedEntries: enabled ? lorebookExtract.extractedEntries : [],
      settings,
      dynamicLorebookEnabled: enabled,
      lorebookPoolEnabled: enabled && lorebookPoolEnabled,
      recordDynamicSetting,
      recordPoolSetting,
      isolatedBaseline,
      insertPosition,
    });

  const buildLorebookDiag = (poolState = null, poolRes = null) => {
    const diagExtra = {};
    if (lorebookExtract.catalogSize > 0) {
      diagExtra.lbCatalog = lorebookExtract.catalogSize;
    }
    if (lorebookExtract.extractedEntries.length > 0) {
      diagExtra.dynamicLorebooks = lorebookExtract.extractedEntries.length;
    }
    if (lorebookExtract.patternACount > 0) {
      diagExtra.lorebookPatternA = lorebookExtract.patternACount;
    }
    if (lorebookExtract.patternBCount > 0) {
      diagExtra.lorebookPatternB = lorebookExtract.patternBCount;
    }
    if (lorebookExtract.abortedSplits > 0) {
      diagExtra.lorebookAbortedSplits = lorebookExtract.abortedSplits;
    }
    const totalPoolEntries = Number(poolState?.totalPoolEntries || 0);
    const totalPoolTokens = Number(poolState?.totalPoolTokens || 0);
    if (totalPoolEntries > 0) {
      diagExtra.lorebookPoolEntries = totalPoolEntries;
      diagExtra.lorebookPoolTokens = totalPoolTokens;
    }
    if (poolRes && poolRes.pooledRefCount > 0) {
      diagExtra.lorebookPoolRefs = poolRes.pooledRefCount;
    }
    if (poolRes && poolRes.promotedCount > 0) {
      diagExtra.lorebookPoolPromoted = poolRes.promotedCount;
    }
    return diagExtra;
  };

  const activeUser = findActiveTurn(rawList, chatMessageIds, initialChatMeta);
  const storeChatIdsCount = chatMeta?.allChatIds ? chatMeta.allChatIds.size : liveChatMessageIds ? liveChatMessageIds.size : 0;
  const currStoreCount = Number(chatMeta?.storeMessageCount || storeChatIdsCount || 0);
  const prevStoreCount = Number(prevScopeState?.lastStoreMessageCount || 0);

  // 1. First request protection (no previous baseline or no chat turn yet)
  if (!prevScopeState || !Array.isArray(prevScopeState.lastRawMessages) || !activeUser) {
    // Never seed a cold baseline from a transient Continue request containing CONTINUE_SENTINEL (H6-R35, H6-R38).
    if (
      !prevScopeState &&
      detectContinueRequest(rawList, null, chatMessageIds, initialChatMeta)
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_cold_passthrough',
        messages: cloneMessages(origRawList),
        nextScopeState: null,
        prefixPreserved: false,
        jevResult: null,
      };
    }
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
      insertPosition
    );
    const opt =
      providerReady && activeUser
        ? await applyBaselineTailLayoutIfHeavy({
            baselineState: baseFresh,
            rawList,
            chatMessageIds,
            activeUser,
            tailOptEnabled,
            apiKey,
            settings,
            evaluateTailLayoutFn,
            maxJevCalls,
            nowMs,
            isStaleFn,
          })
        : { state: baseFresh, jevTracker: null, jevCallsUsed: 0, keptTailTokens: null };
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state, { enabled: providerReady && dynamicLorebookEnabled });
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'baseline_created',
      reason: prevScopeState ? 'first_request_blank' : 'no_previous_baseline',
      messages: providerReady ? assembleBaselineMessages(fresh) : cloneMessages(origRawList),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker),
      diag: {
        totalMsgs: origRawList.length,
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
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed: opt.jevCallsUsed,
        ...(opt.jevTracker?.stages?.length
          ? { jevStages: opt.jevTracker.stages.map((s) => s.stage) }
          : {}),
      },
    };
  }

  // 1.25. Unavailable provider config after an existing scope was created (M7-R1):
  //       Never serve transformed messages (replayed deltas, converted roles, frozen tail slots,
  //       dynamic lorebook isolation, or blueprint reuse) once the API key / custom provider
  //       config is removed or invalidated.
  //       Preserve cold/transient Continue semantics without mutating persistent state.
  if (!providerReady) {
    const unconfPrevMeta = withHistoricalRescuedAnchors(
      prevScopeState.lastRescuedChatMeta,
      prevScopeState.historicalRescuedAnchors,
      { historical: true }
    );
    if (
      detectContinueRequest(
        origRawList,
        prevScopeState.lastRawMessages,
        chatMessageIds,
        initialChatMeta,
        unconfPrevMeta
      )
    ) {
      return {
        outcome: 'continue_transient',
        reason: 'continue_passthrough_unchanged_state',
        messages: cloneMessages(origRawList),
        nextScopeState: prevScopeState,
        prefixPreserved: false,
        jevResult: null,
      };
    }

    const prevWasTransformed =
      (prevScopeState.preChatPromotionMode || 'off') !== 'off' ||
      Boolean(prevScopeState.hoistSystemPreChat) ||
      Boolean(prevScopeState.tailOptimizationEnabled) ||
      Boolean(prevScopeState.lastActiveLorebookMsg) ||
      Number(prevScopeState.lorebookPool?.totalPoolEntries || 0) > 0 ||
      (Array.isArray(prevScopeState.ledger?.turns) && prevScopeState.ledger.turns.length > 0) ||
      (Array.isArray(prevScopeState.frozenTailSlots) && prevScopeState.frozenTailSlots.length > 0);
    if (prevWasTransformed) {
      const fresh = finalizeFreshBaseline(
        buildBaselineState(
          scopeKey,
          origRawList,
          chatMessageIds,
          nowMs,
          prevScopeState.blueprint || null,
          prevScopeState.turnHistory || [],
          chatMeta,
          0,
          'off',
          false,
          false,
          null,
          insertPosition
        ),
        { enabled: false }
      );
      return {
        outcome: 'fail_open',
        reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
        messages: cloneMessages(origRawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: null,
        diag: {
          totalMsgs: origRawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          jevCallsUsed: 0,
        },
      };
    }
  }

  // 1.5. Role-promotion, top-hoisting, tail-optimization, or dynamic-lorebook setting changed
  //      (or upgraded from an older snapshot with a shifted post suffix): perform a clean routine
  //      rebase preserving the learned blueprint and shifted post count so the new layout warms immediately.
  const prevPromotionMode = prevScopeState.preChatPromotionMode || 'off';
  const prevHoistToTop = Boolean(prevScopeState.hoistSystemPreChat);
  const prevTailOptEnabled =
    typeof prevScopeState.tailOptimizationEnabled === 'boolean'
      ? prevScopeState.tailOptimizationEnabled
      : prevScopeState.detectedPostCount > 0
        ? false
        : DEFAULT_SETTINGS.tailOptimizationEnabled;
  const prevInsertPosition =
    prevScopeState.insertPosition || DEFAULT_SETTINGS.insertPosition || 'before_last_user';
  const prevDynamicLorebook =
    typeof prevScopeState.dynamicLorebookIsolation === 'boolean'
      ? prevScopeState.dynamicLorebookIsolation
      : DEFAULT_SETTINGS.dynamicLorebookIsolation;
  const prevLorebookPoolEnabled =
    typeof prevScopeState.lorebookPoolEnabled === 'boolean'
      ? prevScopeState.lorebookPoolEnabled
      : DEFAULT_SETTINGS.lorebookPoolEnabled;
  // P1-LB-R2: Rebase legacy (v0.3.13) or unisolated fallback baselines (catalog-unavailable /
  // Jev fail_open raw baselines) before replay or diffing as soon as a dynamic lorebook catalog
  // is present, so deactivated lorebooks can never linger in frozenPreChat or duplicate in Tier 3.
  const prevBaselineIsolated =
    prevScopeState.lorebookIsolationVersion === LOREBOOK_ISOLATION_VERSION &&
    prevScopeState.lorebookIsolatedBaseline === true;

  // P1-LB-R8: If a previously isolated Epoch temporarily loses lorebook catalog availability
  // mid-epoch (`lorebookCatalogLoaded === false`), fail open with a state-immutable raw
  // passthrough instead of diffing unidentified dynamic lorebooks into persistent deltas or Jev.
  if (dynamicLorebookEnabled && prevBaselineIsolated && lorebookCatalogLoaded === false) {
    return {
      outcome: 'fail_open',
      reason: 'lorebook_catalog_unavailable',
      messages: cloneMessages(origRawList),
      nextScopeState: prevScopeState,
      prefixPreserved: false,
      jevResult: null,
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: Array.isArray(prevScopeState.frozenPreChat)
          ? prevScopeState.frozenPreChat.length
          : 0,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        jevCallsUsed: 0,
      },
    };
  }

  const needsLorebookBaselineUpgrade = Boolean(
    dynamicLorebookEnabled && !prevBaselineIsolated && lorebookExtract.catalogSize > 0
  );
  const dynamicLorebookSettingChanged =
    prevDynamicLorebook !== dynamicLorebookEnabled ||
    (dynamicLorebookEnabled &&
      prevLorebookPoolEnabled &&
      !lorebookPoolEnabled &&
      Number(prevScopeState.lorebookPool?.totalPoolEntries || 0) > 0);

  const layoutSettingChanged =
    prevPromotionMode !== promotionMode ||
    prevHoistToTop !== hoistToTop ||
    prevTailOptEnabled !== tailOptEnabled ||
    prevInsertPosition !== insertPosition ||
    dynamicLorebookSettingChanged ||
    needsLorebookBaselineUpgrade ||
    Boolean(hookOrderShifted);

  // 2. Identical raw retry / exact reroll (when layout settings are unchanged) -> enforce common
  //    Epoch policy (TTL / maxDeltaTokens / maxFrozenTurns, M1) before returning exact replay.
  if (!layoutSettingChanged && prevScopeState.lastRawHash && prevScopeState.lastRawHash === currRawHash) {
    const replayPolicy = evaluateCommonEpochPolicyReset(prevScopeState, settings, nowMs);
    if (replayPolicy.shouldReset) {
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        replayPolicy.reason,
        prevScopeState,
        null,
        chatMeta,
        prevScopeState.detectedPostCount || 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        prevScopeState.tailPlan || null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: replayPolicy.reason,
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: origRawList.length,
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
          ...buildLorebookDiag(fresh.lorebookPool),
          jevCallsUsed: opt.jevCallsUsed,
        },
      };
    }
    const replayed = assembleBaselineMessages(prevScopeState);
    return {
      outcome: 'fast_path_replay',
      reason: 'identical_request_replay',
      messages: replayed,
      nextScopeState: { ...prevScopeState, lastRequestAtMs: nowMs },
      prefixPreserved: true,
      jevResult: null,
    };
  }

  // 3. Continue request detection -> transient pass keeping frozen prefix intact with zero ledger
  //    mutation on fast path, OR state-immutable raw passthrough when non-fast-path (H3).
  const contPrevMeta = withHistoricalRescuedAnchors(
    prevScopeState.lastRescuedChatMeta,
    prevScopeState.historicalRescuedAnchors,
    { historical: true }
  );
  const isContinue = detectContinueRequest(
    rawList,
    prevScopeState.lastRawMessages,
    chatMessageIds,
    initialChatMeta,
    contPrevMeta
  );
  if (isContinue) {
    if (!layoutSettingChanged) {
      const contPostCount = validateDetectedPostCount(
        prevScopeState.lastRawMessages,
        rawList,
        prevScopeState.detectedPostCount || 0,
        chatMessageIds
      );
      const contHistory = detectRewrittenHistory(
        prevScopeState.lastRawMessages,
        rawList,
        chatMessageIds,
        {
          liveChatMessageIds,
          chatMeta: initialChatMeta,
          prevChatMeta: contPrevMeta,
          postCountOverride: contPostCount || null,
          isContinue: true,
        }
      );
      const fast = checkFastPath(
        prevScopeState.lastRawMessages,
        rawList,
        chatMessageIds,
        contHistory,
        contPostCount || null,
        initialChatMeta,
        contPrevMeta
      );
      if (fast.isFastPath) {
        let basePrefix = fast.slidingWindow
          ? cloneMessages(getFrozenPreChat(prevScopeState, chatMessageIds))
          : cloneMessages(prevScopeState.frozenSentPrefix);
        let contBakedDeltaTexts = new Set();
        let contSplitRes = {
          frozenPreChat: basePrefix,
          currSplitIdx:
            fast.slidingWindow &&
            Number.isInteger(contHistory.currSlidingStartIdx) &&
            contHistory.currSlidingStartIdx >= 0
              ? contHistory.currSlidingStartIdx
              : null,
          bakedDeltaTexts: contBakedDeltaTexts,
          disjointOk: true,
          bakedRawEnd: prevScopeState.lastChatWindowStartIdx ?? null,
        };
        if (fast.slidingWindow) {
          contSplitRes = resolveSplitRangeFrozenPreChat({
            prevState: prevScopeState,
            historyInfo: contHistory,
            basePreChat: basePrefix,
            chatMessageIds,
            postCountOverride: contPostCount || null,
            prevChatMeta: contPrevMeta,
          });
          basePrefix = contSplitRes.frozenPreChat;
          contBakedDeltaTexts = contSplitRes.bakedDeltaTexts;
        }
        const contCurrSplitIdx = contSplitRes.currSplitIdx;
        const contPrevSplitIdx =
          fast.slidingWindow && Number.isInteger(contHistory.firstTrimmedPrevIdx)
            ? contHistory.firstTrimmedPrevIdx
            : null;
        const contPrevZone = extractPrefixZone(
          prevScopeState.lastRawMessages,
          chatMessageIds,
          contPrevSplitIdx,
          contPrevMeta,
          contPostCount || null
        );
        const contCurrZone = extractPrefixZone(
          rawList,
          chatMessageIds,
          contCurrSplitIdx,
          initialChatMeta,
          contPostCount || null
        );
        const prevHadFrozenTailSlots =
          Array.isArray(prevScopeState.frozenTailSlots) && prevScopeState.frozenTailSlots.length > 0;
        const contTailPostCount = contPostCount || contCurrZone.postMessages.length;
        const contPlan =
          tailOptEnabled &&
          contTailPostCount > 0 &&
          prevScopeState.tailPlan &&
          validateTailPlan(prevScopeState.tailPlan, rawList, contTailPostCount)
            ? prevScopeState.tailPlan
            : null;
        const contTailLost = prevHadFrozenTailSlots && !contPlan;
        const contTailChanged =
          prevHadFrozenTailSlots &&
          Boolean(contPlan) &&
          hasFrozenTailSlotChanges(
            prevScopeState.lastRawMessages,
            rawList,
            prevScopeState.frozenTailSlots,
            {
              tailPlan: contPlan,
              prevPostMessages: contPrevZone.postMessages,
              currPostMessages: contCurrZone.postMessages,
            }
          );

        const contRangeCheck = fast.slidingWindow
          ? checkFrozenPreChatRangeValidity({
              prevState: prevScopeState,
              frozenPreChat: basePrefix,
              currRawMessages: rawList,
              currZone: contCurrZone,
              chatMessageIds,
              splitPreRes: contSplitRes,
              postCountOverride: contPostCount || null,
              chatMeta: initialChatMeta,
              prevChatMeta: contPrevMeta,
            })
          : { valid: true, reason: null };

        const canServeFastContinue =
          !contTailLost &&
          !contTailChanged &&
          contRangeCheck.valid &&
          (!fast.slidingWindow || (!contHistory.chatCleared && basePrefix.length > 0));

        if (canServeFastContinue) {
          const contPoolRes = dynamicLorebookEnabled
            ? evaluateLorebookPoolTransition(
                prevScopeState.lorebookPool,
                lorebookExtract.extractedEntries,
                settings,
                { epochId: prevScopeState.epochId, readOnly: true }
              )
            : { activeLorebookMsg: null };
          const contActiveLoreMsg = contPoolRes.activeLorebookMsg || null;
          const contHasPriorNonSystem = fast.slidingWindow
            ? contCurrZone.chatMessages.some((m) => m && m.role !== 'system')
            : [...(prevScopeState.lastDeferredTailMessages || []), ...fast.newTailMessages].some(
                (m) => m && m.role !== 'system'
              );
          const rawContPost = partitionPostMessagesByTailPlan(fast.postMessages, contPlan, {
            hasPriorNonSystem: contHasPriorNonSystem,
          }).keptPostMessages;
          const contPost = sealPostPreChatSystemRoles(rawContPost, hoistToTop).messages;

          let contOutMessages;
          if (fast.slidingWindow) {
            const contPrevOrdZone = extractPrefixZone(
              prevScopeState.lastRawMessages,
              chatMessageIds,
              Number.isInteger(prevScopeState.lastChatWindowStartIdx)
                ? prevScopeState.lastChatWindowStartIdx
                : null,
              contPrevMeta,
              prevScopeState.detectedPostCount || contPostCount || null
            );
            const contPrevChatPart = slicePartitionForChatRange(
              contPrevOrdZone.part,
              contPrevOrdZone.preChatMessages.length,
              contPrevOrdZone.prefixMessages.length
            );
            const contCurrChatPart = slicePartitionForChatRange(
              contCurrZone.part,
              contCurrZone.preChatMessages.length,
              contCurrZone.prefixMessages.length
            );
            const assembled = assembleSlidingWindowPrefix({
              basePreChat: basePrefix,
              prevChatMessages: contPrevOrdZone.chatMessages,
              prevChatStartOffset: contPrevOrdZone.preChatMessages.length,
              prevChatPart: contPrevChatPart,
              currChatMessages: contCurrZone.chatMessages,
              chatStartOffset: contCurrZone.preChatMessages.length,
              currChatPart: contCurrChatPart,
              chatMessageIds,
              chatMeta: initialChatMeta,
              prevChatMeta: contPrevMeta,
              bakedDeltaTexts: contBakedDeltaTexts,
              ledger: prevScopeState.ledger,
              currentActiveUserId: null,
              currentDeltaText: '',
              insertPosition,
              frozenTailSlots: prevScopeState.frozenTailSlots,
              pinnedPoolMessages: collectPinnedLorebookPoolMessages(
                prevScopeState.lorebookPool,
                basePrefix
              ),
              hoistToTop,
              cloneLedger: true,
            });
            const splitCont = splitSlidingPrefixForActiveLorebook({
              slidingMessages: assembled.messages,
              basePreChatLen: basePrefix.length,
              activeLorebookMsg: contActiveLoreMsg,
              insertPosition,
              hasShiftedPostSuffix: contPostCount > 0,
            });
            contOutMessages = buildTieredOutgoingMessages({
              frozenSentPrefix: splitCont.nextFrozenPrefix,
              activeLorebookMsg: splitCont.activeLorebookMsg,
              deferredTailMessages: splitCont.deferredTailMessages,
              keptPostMessages: contPost,
            });
          } else {
            const contTiered = assembleTieredNonSlidingTurn({
              workingFrozenSentPrefix: basePrefix,
              workingDeferredTail: prevScopeState.lastDeferredTailMessages || [],
              baseNewTailMessages: fast.newTailMessages,
              deltaText: '',
              newlyPooledMsg: null,
              activeLorebookMsg: contActiveLoreMsg,
              dynamicAppendedMessages: [],
              insertPosition,
              hasShiftedPostSuffix: contPostCount > 0,
              hoistToTop,
            });
            contOutMessages = buildTieredOutgoingMessages({
              frozenSentPrefix: contTiered.nextFrozenPrefix,
              activeLorebookMsg: contTiered.activeLorebookMsg,
              deferredTailMessages: contTiered.deferredTailMessages,
              keptPostMessages: contPost,
            });
          }

          return {
            outcome: 'continue_transient',
            reason: 'continue_prefix_preserved',
            messages: contOutMessages,
            nextScopeState: { ...prevScopeState, lastRequestAtMs: nowMs },
            prefixPreserved: true,
            jevResult: null,
          };
        }
      }
    }

    // Non-fast-path Continue (e.g. system prompt/status mutated, frozen tail slots changed/lost,
    // layout toggled, or history rewritten): pass through raw messages verbatim WITHOUT mutating
    // persistent scope state, ledger, or turnHistory (H3).
    return {
      outcome: 'continue_transient',
      reason: 'continue_passthrough_unchanged_state',
      messages: cloneMessages(origRawList),
      nextScopeState: prevScopeState,
      prefixPreserved: false,
      jevResult: null,
    };
  }

  if (layoutSettingChanged) {
    const reason =
      prevPromotionMode !== promotionMode || prevHoistToTop !== hoistToTop
        ? 'promotion_mode_changed'
        : prevTailOptEnabled !== tailOptEnabled
          ? 'tail_optimization_toggled'
          : dynamicLorebookSettingChanged
            ? 'dynamic_lorebook_toggled'
            : needsLorebookBaselineUpgrade
              ? 'dynamic_lorebook_baseline_upgrade'
              : hookOrderShifted
                ? 'hook_order_stabilized'
                : 'insert_position_changed';
    const fresh = finalizeFreshBaseline(
      buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        reason,
        prevScopeState,
        null,
        chatMeta,
        prevScopeState.detectedPostCount || 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        needsLorebookBaselineUpgrade || hookOrderShifted ? prevScopeState.tailPlan || null : null,
        insertPosition
      )
    );
    const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: null,
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots,
        frozenMemorySlots,
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed: 0,
      },
    };
  }

  // 3.5. Enforce inactivity TTL even if the incoming non-Continue turn would otherwise be a reroll (M1).
  {
    const ttlMs = Math.max(0, Number(settings?.implicitTtlSeconds || 0)) * 1000;
    const hasTtlAccumulatedState =
      (Array.isArray(prevScopeState.ledger?.turns) && prevScopeState.ledger.turns.length > 0) ||
      Number(prevScopeState.lorebookPool?.totalPoolEntries || 0) > 0;
    if (
      ttlMs > 0 &&
      hasTtlAccumulatedState &&
      Number.isFinite(prevScopeState.lastRequestAtMs) &&
      nowMs - prevScopeState.lastRequestAtMs >= ttlMs
    ) {
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        'implicit_ttl_expired',
        prevScopeState,
        null,
        chatMeta,
        prevScopeState.detectedPostCount || 0,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        prevScopeState.tailPlan || null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: 'implicit_ttl_expired',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: origRawList.length,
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
          ...buildLorebookDiag(fresh.lorebookPool),
          jevCallsUsed: opt.jevCallsUsed,
        },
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
        null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      const { hoistedTailSlots, frozenMemorySlots } = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'baseline_created',
        reason: 'baseline_turn_rerolled',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker),
        diag: {
          totalMsgs: origRawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          prevStoreChatIds: prevStoreCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          topSystemChars: fresh.topSystemChars || 0,
          hoistedTailSlots,
          frozenMemorySlots,
          ...(opt.keptTailTokens !== null ? { keptTailTokens: opt.keptTailTokens } : {}),
          ...buildLorebookDiag(fresh.lorebookPool),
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
      dynamicLorebookIsolation:
        typeof prevScopeState.beforeLastTurn.dynamicLorebookIsolation === 'boolean'
          ? prevScopeState.beforeLastTurn.dynamicLorebookIsolation
          : dynamicLorebookEnabled,
      lorebookPoolEnabled:
        typeof prevScopeState.beforeLastTurn.lorebookPoolEnabled === 'boolean'
          ? prevScopeState.beforeLastTurn.lorebookPoolEnabled
          : lorebookPoolEnabled,
      lorebookIsolationVersion:
        prevScopeState.beforeLastTurn.lorebookIsolationVersion ?? LOREBOOK_ISOLATION_VERSION,
      lorebookIsolatedBaseline: Boolean(prevScopeState.beforeLastTurn.lorebookIsolatedBaseline),
      insertPosition: prevScopeState.beforeLastTurn.insertPosition || insertPosition,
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
      lastActiveLorebookMsg: prevScopeState.beforeLastTurn.lastActiveLorebookMsg
        ? cloneMessage(prevScopeState.beforeLastTurn.lastActiveLorebookMsg)
        : null,
      lastDeferredTailMessages: cloneMessages(
        prevScopeState.beforeLastTurn.lastDeferredTailMessages || []
      ),
      lorebookPool: prevScopeState.beforeLastTurn.lorebookPool
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.lorebookPool))
        : createEmptyLorebookPool(prevScopeState.epochId),
      lastActiveUserId: prevScopeState.beforeLastTurn.lastActiveUserId,
      lastActiveUserHash: prevScopeState.beforeLastTurn.lastActiveUserHash,
      lastStoreMessageCount: Number(prevScopeState.beforeLastTurn.lastStoreMessageCount || 0),
      ...(Number.isInteger(prevScopeState.beforeLastTurn.lastChatWindowStartIdx)
        ? { lastChatWindowStartIdx: prevScopeState.beforeLastTurn.lastChatWindowStartIdx }
        : {}),
      ...(Array.isArray(prevScopeState.beforeLastTurn.bakedChatTurns)
        ? { bakedChatTurns: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.bakedChatTurns)) }
        : { bakedChatTurns: [] }),
      ...(prevScopeState.beforeLastTurn.lastRescuedChatMeta
        ? { lastRescuedChatMeta: prevScopeState.beforeLastTurn.lastRescuedChatMeta }
        : { lastRescuedChatMeta: null }),
      ...(Array.isArray(prevScopeState.beforeLastTurn.historicalRescuedAnchors)
        ? { historicalRescuedAnchors: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.historicalRescuedAnchors)) }
        : { historicalRescuedAnchors: [] }),
      turnHistory: Array.isArray(prevScopeState.beforeLastTurn.turnHistory)
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.turnHistory))
        : [],
      blueprint: prevScopeState.beforeLastTurn.blueprint
        ? JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.blueprint))
        : createEmptyBlueprint(prevScopeState.epochId),
      ledger: JSON.parse(JSON.stringify(prevScopeState.beforeLastTurn.ledger)),
      beforeLastTurn: prevScopeState.beforeLastTurn,
    };
  }

  let workingFrozenPreChat = cloneMessages(getFrozenPreChat(workingPrev, chatMessageIds));
  const snapshotBeforeThisTurn = {
    frozenPreChat: cloneMessages(workingFrozenPreChat),
    frozenSentPrefix: cloneMessages(workingPrev.frozenSentPrefix),
    preChatPromotionMode: workingPrev.preChatPromotionMode || promotionMode,
    hoistSystemPreChat: Boolean(workingPrev.hoistSystemPreChat),
    tailOptimizationEnabled:
      typeof workingPrev.tailOptimizationEnabled === 'boolean'
        ? workingPrev.tailOptimizationEnabled
        : tailOptEnabled,
    dynamicLorebookIsolation:
      typeof workingPrev.dynamicLorebookIsolation === 'boolean'
        ? workingPrev.dynamicLorebookIsolation
        : dynamicLorebookEnabled,
    lorebookPoolEnabled:
      typeof workingPrev.lorebookPoolEnabled === 'boolean'
        ? workingPrev.lorebookPoolEnabled
        : lorebookPoolEnabled,
    lorebookIsolationVersion:
      workingPrev.lorebookIsolationVersion ?? LOREBOOK_ISOLATION_VERSION,
    lorebookIsolatedBaseline: Boolean(workingPrev.lorebookIsolatedBaseline),
    insertPosition: workingPrev.insertPosition || insertPosition,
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
    lastActiveLorebookMsg: workingPrev.lastActiveLorebookMsg
      ? cloneMessage(workingPrev.lastActiveLorebookMsg)
      : null,
    lastDeferredTailMessages: cloneMessages(workingPrev.lastDeferredTailMessages || []),
    lorebookPool: workingPrev.lorebookPool
      ? JSON.parse(JSON.stringify(workingPrev.lorebookPool))
      : createEmptyLorebookPool(workingPrev.epochId),
    lastActiveUserId: workingPrev.lastActiveUserId,
    lastActiveUserHash: workingPrev.lastActiveUserHash,
    lastStoreMessageCount: Number(workingPrev.lastStoreMessageCount || 0),
    ...(Number.isInteger(workingPrev.lastChatWindowStartIdx)
      ? { lastChatWindowStartIdx: workingPrev.lastChatWindowStartIdx }
      : {}),
    ...(Array.isArray(workingPrev.bakedChatTurns) && workingPrev.bakedChatTurns.length > 0
      ? { bakedChatTurns: JSON.parse(JSON.stringify(workingPrev.bakedChatTurns)) }
      : {}),
    ...(workingPrev.lastRescuedChatMeta
      ? { lastRescuedChatMeta: workingPrev.lastRescuedChatMeta }
      : {}),
    ...(Array.isArray(workingPrev.historicalRescuedAnchors) && workingPrev.historicalRescuedAnchors.length > 0
      ? { historicalRescuedAnchors: JSON.parse(JSON.stringify(workingPrev.historicalRescuedAnchors)) }
      : {}),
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
  const rawCurrPart = partitionMessages(rawList, chatMessageIds, chatMeta);
  const naturalPostCount =
    rawCurrPart.chatEnd >= 0 ? Math.max(0, rawList.length - (rawCurrPart.chatEnd + 1)) : 0;

  const hasExistingNativeTailPlan = Boolean(
    tailOptEnabled &&
      workingPrev.tailPlan &&
      workingPrev.tailPlan.source !== 'shifted_post' &&
      Number.isInteger(workingPrev.tailPlan.postCount) &&
      workingPrev.tailPlan.postCount > 0
  );
  const nativeTailPlanValidNatural =
    hasExistingNativeTailPlan &&
    naturalPostCount > 0 &&
    validateTailPlan(workingPrev.tailPlan, rawList, naturalPostCount);
  const nativeTailPlanValidFallback =
    hasExistingNativeTailPlan &&
    !nativeTailPlanValidNatural &&
    validateTailPlan(workingPrev.tailPlan, rawList, workingPrev.tailPlan.postCount);
  const hasActiveNativeTailPlan = nativeTailPlanValidNatural || nativeTailPlanValidFallback;

  // Detect or validate a shifted trailing post-chat suffix ONLY when no active `native_post`
  // tailPlan already governs the tail AND only when it strictly extends beyond `naturalPostCount`.
  const prevDetectedPost = Number(workingPrev.detectedPostCount || 0);
  let detectedShiftedPostCount = 0;
  if (!hasActiveNativeTailPlan) {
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
        const canAdoptCleanly =
          workingPrev.ledger.turns.length === 0 ||
          (workingPrev.lastPostMessages?.length || 0) >= shiftedPost.postCount;
        if (canAdoptCleanly) {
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
    workingPrev.tailPlan &&
    Number.isInteger(workingPrev.tailPlan.postCount) &&
    workingPrev.tailPlan.postCount > 0
  ) {
    if (workingPrev.tailPlan.source === 'shifted_post') {
      if (validateTailPlan(workingPrev.tailPlan, rawList, workingPrev.tailPlan.postCount)) {
        lockedTailPlanPostCount = workingPrev.tailPlan.postCount;
      }
    } else if (nativeTailPlanValidFallback) {
      lockedTailPlanPostCount = workingPrev.tailPlan.postCount;
    }
  }

  const effectivePostCount = Math.max(detectedShiftedPostCount, lockedTailPlanPostCount);
  const postCountOverride = effectivePostCount > 0 ? effectivePostCount : null;

  const workingChatMeta = withHistoricalRescuedAnchors(chatMeta, workingPrev.historicalRescuedAnchors);
  const prevRescuedChatMeta = withHistoricalRescuedAnchors(
    workingPrev.lastRescuedChatMeta,
    workingPrev.historicalRescuedAnchors,
    { historical: true }
  );

  // Detect history relationship (normal growth vs maxContext/split-range sliding trim vs genuine deletion)
  const rewrittenHistory = detectRewrittenHistory(
    workingPrev.lastRawMessages,
    rawList,
    chatMessageIds,
    { liveChatMessageIds, chatMeta: workingChatMeta, prevChatMeta: prevRescuedChatMeta, postCountOverride }
  );

  // In split-range templates (pinned early chat turns + non-chat summaries + sliding recent window),
  // explicitly preserve retained early chat turns (and any deltas already baked into them) inside
  // `workingFrozenPreChat` by matching against `workingPrev.frozenSentPrefix` (H3-R7).
  const prevInsertedTailCount = countPreChatInsertedTailSlots(workingPrev.frozenTailSlots);
  const splitPreRes = resolveSplitRangeFrozenPreChat({
    prevState: workingPrev,
    historyInfo: rewrittenHistory,
    basePreChat: workingFrozenPreChat,
    chatMessageIds,
    postCountOverride,
    prevChatMeta: prevRescuedChatMeta,
  });
  workingFrozenPreChat = splitPreRes.frozenPreChat;
  const splitBakedDeltaTexts = splitPreRes.bakedDeltaTexts;

  let workingFrozenSentPrefix = cloneMessages(workingPrev.frozenSentPrefix);
  let workingDeferredTail = cloneMessages(workingPrev.lastDeferredTailMessages || []);
  // On the baseline -> Turn 1 transition when a shifted post-chat suffix is first detected,
  // trim those trailing suffix messages off the baseline `[frozenSentPrefix, deferredTail]`
  // so they stay cleanly in `postMessages` and never sit frozen in the middle of subsequent turns!
  const prevPostLen = workingPrev.lastPostMessages?.length || 0;
  const combinedBaselineLen = workingFrozenSentPrefix.length + workingDeferredTail.length;
  if (
    detectedShiftedPostCount > 0 &&
    workingPrev.ledger.turns.length === 0 &&
    prevPostLen < detectedShiftedPostCount &&
    combinedBaselineLen + prevPostLen === workingPrev.lastRawMessages.length &&
    combinedBaselineLen > detectedShiftedPostCount - prevPostLen
  ) {
    let remainingTrim = detectedShiftedPostCount - prevPostLen;
    if (workingDeferredTail.length > 0) {
      const trimDeferred = Math.min(workingDeferredTail.length, remainingTrim);
      workingDeferredTail = workingDeferredTail.slice(0, workingDeferredTail.length - trimDeferred);
      remainingTrim -= trimDeferred;
    }
    if (remainingTrim > 0) {
      workingFrozenSentPrefix = workingFrozenSentPrefix.slice(
        0,
        Math.max(0, workingFrozenSentPrefix.length - remainingTrim)
      );
    }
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

  const currPreChatSplitIdx = isSlidingWindow ? splitPreRes.currSplitIdx : null;

  const prevZone = extractPrefixZone(
    workingPrev.lastRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(rewrittenHistory.firstTrimmedPrevIdx)
      ? rewrittenHistory.firstTrimmedPrevIdx
      : null,
    prevRescuedChatMeta,
    postCountOverride
  );
  const prevOrdinalChatZone = extractPrefixZone(
    workingPrev.lastRawMessages,
    chatMessageIds,
    Number.isInteger(workingPrev.lastChatWindowStartIdx)
      ? workingPrev.lastChatWindowStartIdx
      : null,
    prevRescuedChatMeta,
    workingPrev.detectedPostCount || postCountOverride || null
  );
  const currZone = extractPrefixZone(
    rawList,
    chatMessageIds,
    currPreChatSplitIdx,
    workingChatMeta,
    postCountOverride
  );
  const currSavedRescuedMeta = buildSavedRescuedChatMeta(
    rawList,
    currZone.part,
    chatMessageIds,
    workingChatMeta
  );
  const currHistoricalRescuedAnchors = buildUpdatedHistoricalRescuedAnchors(
    workingPrev.historicalRescuedAnchors,
    rawList,
    currZone.part,
    chatMessageIds,
    workingChatMeta
  );
  const nextBakedChatTurns = Array.isArray(splitPreRes?.bakedChatTurns)
    ? splitPreRes.bakedChatTurns
    : Array.isArray(workingPrev.bakedChatTurns)
      ? workingPrev.bakedChatTurns
      : [];
  const prevOrdinalChatPart = slicePartitionForChatRange(
    prevOrdinalChatZone.part,
    prevOrdinalChatZone.preChatMessages.length,
    prevOrdinalChatZone.prefixMessages.length
  );
  const currChatPart = slicePartitionForChatRange(
    currZone.part,
    currZone.preChatMessages.length,
    currZone.prefixMessages.length
  );
  const activeTurnIds = new Set(
    currZone.part.chatIndices.map(
      (idx) => currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(rawList[idx], idx)
    )
  );
  const nextChatWindowStartIdx = resolveNextChatWindowStartIdx(
    workingPrev,
    rawList,
    currZone,
    isSlidingWindow,
    nextBakedChatTurns
  );

  const jevTracker = createJevTracker();
  let jevCallsUsed = 0;

  // Disjointness & retained-range guard (H3-R9, H3-R12, H3-R15): if `workingFrozenPreChat` and the sliding
  // `currZone.chatMessages` overlap on already-baked retained turns OR previously baked turns were
  // evicted/shrunk out of `rawList`, cleanly rebase instead of duplicating or retaining obsolete history.
  const bakedRangeCheck = isSlidingWindow
    ? checkFrozenPreChatRangeValidity({
        prevState: workingPrev,
        frozenPreChat: workingFrozenPreChat,
        currRawMessages: rawList,
        currZone,
        chatMessageIds,
        splitPreRes,
        postCountOverride,
        chatMeta: workingChatMeta,
        prevChatMeta: prevRescuedChatMeta,
      })
    : { valid: true, reason: null };
  if (isSlidingWindow && !bakedRangeCheck.valid) {
    const rebaseReason = bakedRangeCheck.reason || 'split_range_overlap_rebase';
    const fresh = finalizeFreshBaseline(
      buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        rebaseReason,
        workingPrev,
        workingPrev.blueprint || null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        null,
        insertPosition
      )
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: rebaseReason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(jevTracker),
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        prevChatCount: rewrittenHistory.prevChatCount,
        currChatCount: rewrittenHistory.currChatCount,
        frontTrimmed: rewrittenHistory.frontTrimmedCount,
        midDeleted: rewrittenHistory.midDeletedCount,
        chatCleared: rewrittenHistory.chatCleared,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        nativePost: 0,
        lockedTailPost: 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed,
      },
    };
  }
  const hasPriorNonSystemChat = currZone.chatMessages.some((m) => m && m.role !== 'system');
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
    rewrittenHistory,
    postCountOverride,
    workingChatMeta,
    prevRescuedChatMeta
  );

  // ============================================================================
  // Step 4.5 — Call #1: Epoch Tail Layout Planner (cached in scopeState.tailPlan)
  //            Runs on BOTH shifted post-suffixes AND native postMessages (even in sliding window!)
  // ============================================================================
  let activeTailPlan = null;
  let activeFrozenTailSlots = [];
  let tailPlanJustCreated = false;
  let workingTopSystemChars = Number(workingPrev.topSystemChars || 0);

  const prevHadFrozenTailSlots =
    Array.isArray(workingPrev.frozenTailSlots) && workingPrev.frozenTailSlots.length > 0;
  const prevTailPlanValid = Boolean(
    tailOptEnabled &&
      workingPrev.tailPlan &&
      currTailCheckCount > 0 &&
      validateTailPlan(workingPrev.tailPlan, rawList, currTailCheckCount)
  );

  // H2: When previously frozen tail slots (already baked into frozenPreChat/frozenSentPrefix)
  // are completely lost or invalidated by `validateTailPlan`, immediately auto_rebase WITHOUT
  // reusing stale `workingPrev.tailPlan` so ghost cards never persist or duplicate on return.
  if (tailOptEnabled && prevHadFrozenTailSlots && !prevTailPlanValid) {
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'frozen_tail_slots_lost',
      workingPrev,
      null,
      chatMeta,
      detectedShiftedPostCount,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      null,
      insertPosition
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      nowMs,
      isStaleFn,
    });
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker || jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state);
    jevCallsUsed = opt.jevCallsUsed;
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'frozen_tail_slots_lost',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
      diag: {
        totalMsgs: origRawList.length,
        preChatCount: fresh.frozenPreChat.length,
        prevChatCount: rewrittenHistory.prevChatCount,
        currChatCount: rewrittenHistory.currChatCount,
        frontTrimmed: rewrittenHistory.frontTrimmedCount,
        midDeleted: rewrittenHistory.midDeletedCount,
        chatCleared: rewrittenHistory.chatCleared,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        nativePost: nativePostCount,
        lockedTailPost: 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        ...buildLorebookDiag(fresh.lorebookPool),
        jevCallsUsed,
      },
    };
  }

  if (tailOptEnabled && (currTailCheckCount > 0 || tailPlanPostCount > 0)) {
    if (prevTailPlanValid) {
      // Reuse existing validated Epoch tail layout (0 Jev calls!)
      activeTailPlan = workingPrev.tailPlan;
      activeFrozenTailSlots = Array.isArray(workingPrev.frozenTailSlots)
        ? workingPrev.frozenTailSlots
        : [];
    } else if (
      tailPlanPostCount > 0 &&
      workingPrev.ledger.turns.length === 0 &&
      prevInsertedTailCount === 0 &&
      hasUsableProviderConfig(settings, apiKey) &&
      typeof evaluateTailLayoutFn === 'function' &&
      jevCallsUsed < maxJevCalls &&
      (maxJevCalls >= 2 || fastPath.isFastPath)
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
        {
          chatMessageIds,
          activeTurnIndex: activeUser?.index ?? -1,
        }
      );

      if (analysis.candidateSlots.length > 0) {
        if (isAborted()) {
          return makeAbortedResult(jevTracker);
        }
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
        jevCallsUsed += Number.isFinite(Number(layoutRes?.callCount))
          ? Number(layoutRes.callCount)
          : 1;
        recordJevStage(jevTracker, 'tail_layout', layoutRes, { fatal: false });
        if (isAborted()) {
          return makeAbortedResult(jevTracker);
        }

        if (layoutRes && layoutRes.ok) {
          const planned = buildTailPlanFromDecisions(
            analysis,
            layoutRes.decisions,
            tailPlanPostCount,
            nowMs,
            detectedShiftedPostCount > 0 ? 'shifted_post' : 'native_post'
          );
          const built = buildFrozenTailSlotsFromPlan(planned, rawList, {
            rawPostMessages: currZone.postMessages,
            hasPriorNonSystem: hasPriorNonSystemChat,
          });
          activeTailPlan = planned;
          activeFrozenTailSlots = built.frozenTailSlots;
          tailPlanJustCreated = true;

          if (activeFrozenTailSlots.length > 0) {
            const oldPreLen = workingFrozenPreChat.length;
            const inserted = insertFrozenTailSlotsIntoPreChat(
              workingFrozenPreChat,
              activeFrozenTailSlots,
              hoistToTop
            );
            workingFrozenPreChat = inserted.messages;
            workingTopSystemChars = inserted.topSystemChars;
            const postPreTail = workingFrozenSentPrefix.slice(oldPreLen);
            workingFrozenSentPrefix = [...cloneMessages(workingFrozenPreChat), ...postPreTail];
          }
        }
      }
    }
  }

  let newlyDynamicFrozenCount = 0;

  const partitionOutPost = (rawPost, { allowDynamicFreeze = false } = {}) => {
    const parted = partitionPostMessagesByTailPlan(rawPost, activeTailPlan, {
      hasPriorNonSystem: hasPriorNonSystemChat,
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

    if (canDynamicFreeze) {
      const dyn = freezeHeavyKeptTailSlots(rawPost, parted, {
        activeTailPlan,
        activeFrozenTailSlots,
        hasPriorNonSystem: hasPriorNonSystemChat,
        chatMessageIds,
        activeTurnIndexInPost: activeIdxInPost,
        hoistToTop,
        nowMs,
      });
      if (dyn.changed) {
        activeTailPlan = dyn.nextTailPlan;
        activeFrozenTailSlots = dyn.nextFrozenTailSlots;
        newlyDynamicFrozenCount = dyn.newlyFrozenSlots.length;
        return {
          ...parted,
          keptPostMessages: dyn.keptPostMessages,
          keptOriginalIndices: dyn.keptOriginalIndices,
          keptEstimatedTokens: dyn.keptEstimatedTokens,
          sealedPostCount: dyn.sealedPostCount,
          dynamicAppendedMessages: dyn.appendedMessages,
          dynamicSealedCount: dyn.dynamicSealedCount,
          newlyDynamicNegOffsets: new Set(dyn.newlyFrozenSlots.map((s) => s.negOffset)),
        };
      }
    }

    const sealed = sealPostPreChatSystemRoles(parted.keptPostMessages, hoistToTop);
    return {
      ...parted,
      keptPostMessages: sealed.messages,
      sealedPostCount: sealed.demotedCount,
      dynamicAppendedMessages: [],
      dynamicSealedCount: 0,
      newlyDynamicNegOffsets: null,
    };
  };

  const effectivePrevForReset =
    workingFrozenPreChat.length !== (workingPrev.frozenPreChat?.length || 0)
      ? { ...workingPrev, frozenPreChat: workingFrozenPreChat }
      : workingPrev;

  const buildDiag = (
    diffSum = null,
    extraPostPart = null,
    pinnedCount = 0,
    sealedTailCount = 0,
    poolState = null,
    poolRes = null
  ) => {
    const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
      countTailSlotKinds(activeFrozenTailSlots);
    const totalSealedSystem =
      (extraPostPart?.sealedPostCount || 0) +
      (extraPostPart?.dynamicSealedCount || 0) +
      Number(sealedTailCount || 0);
    return {
      totalMsgs: origRawList.length,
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
      promotedSystem: Number(workingPrev.promotedSystemCount || 0),
      hoistedSystem: Number(workingPrev.hoistedSystemCount || 0),
      ...(totalSealedSystem > 0 ? { sealedTailSystem: totalSealedSystem } : {}),
      topSystemChars: workingTopSystemChars,
      hoistedTailSlots,
      frozenMemorySlots,
      ...(dynamicFrozenSlots > 0 ? { dynamicFrozenSlots } : {}),
      ...(newlyDynamicFrozenCount > 0 ? { newlyDynamicFrozen: newlyDynamicFrozenCount } : {}),
      pinnedSlidingTurns: pinnedCount,
      ...(extraPostPart ? { keptTailTokens: extraPostPart.keptEstimatedTokens } : {}),
      ...buildLorebookDiag(poolState || workingPrev.lorebookPool, poolRes),
      jevCallsUsed,
      ...(jevTracker.stages.length > 0
        ? { jevStages: jevTracker.stages.map((s) => s.stage) }
        : {}),
      ...(diffSum
        ? {
            hunkCount: diffSum.hunks.length,
            changeRatio: Number((diffSum.changeRatio || 0).toFixed(4)),
            ...(diffSum.shiftedTailInPrefix > 0
              ? { shiftedTailInPrefix: diffSum.shiftedTailInPrefix }
              : {}),
            ...(Array.isArray(diffSum.tailSlotStats) && diffSum.tailSlotStats.length > 0
              ? { tailSlotDiff: diffSum.tailSlotStats }
              : {}),
          }
        : {}),
    };
  };

  const evaluateActiveLorebookPool = () =>
    dynamicLorebookEnabled
      ? evaluateLorebookPoolTransition(
          workingPrev.lorebookPool,
          lorebookExtract.extractedEntries,
          settings,
          { epochId: workingPrev.epochId }
        )
      : {
          nextPool: workingPrev.lorebookPool || createEmptyLorebookPool(workingPrev.epochId),
          activeRenderItems: [],
          newlyPooledItems: [],
          newlyPooledMsg: null,
          activeLorebookMsg: null,
          poolLimitExceeded: false,
          pooledRefCount: 0,
          promotedCount: 0,
        };

  const runLorebookPoolLimitRebase = async ({
    blueprintOverride = null,
    diffSum = null,
    extraPostPart = null,
    pinnedCount = 0,
  } = {}) => {
    const baseFresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'lorebook_pool_limit',
      workingPrev,
      blueprintOverride,
      chatMeta,
      detectedShiftedPostCount,
      promotionMode,
      hoistToTop,
      tailOptEnabled,
      activeTailPlan,
      insertPosition
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      nowMs,
      isStaleFn,
    });
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker || jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state);
    jevCallsUsed = opt.jevCallsUsed;
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'lorebook_pool_limit',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
      diag: {
        ...buildDiag(diffSum, extraPostPart, pinnedCount, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
        jevCallsUsed,
      },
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
    });

  if (fastPath.isFastPath && !frozenTailChanged) {
    const preReset = evaluatePreJevEpochReset({
      prevScopeState: effectivePrevForReset,
      currRawMessages: rawList,
      diffSummary: null,
      rewrittenHistory,
      chatMessageIds,
      chatMeta: workingChatMeta,
      settings,
      postCountOverride,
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
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        jevTracker,
        jevCallsUsed,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker || jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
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
          ...buildDiag(null, null, 0, 0, fresh.lorebookPool),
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

    const poolRes = evaluateActiveLorebookPool();
    if (poolRes.poolLimitExceeded) {
      return runLorebookPoolLimitRebase();
    }

    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    {
      const prevIds = Array.isArray(nextLedger.prefixMessageIds)
        ? nextLedger.prefixMessageIds
        : [];
      const targetLen = currZone.prefixMessages.length;
      let seq = Number.isInteger(nextLedger.nextMessageSeq)
        ? nextLedger.nextMessageSeq
        : prevIds.length;
      const keepLen = fastPath.slidingWindow
        ? Math.min(prevIds.length, currZone.preChatMessages.length)
        : Math.min(prevIds.length, targetLen);
      const nextIds = prevIds.slice(0, keepLen);
      while (nextIds.length < targetLen) nextIds.push(`m${seq++}`);
      nextLedger.prefixMessageIds = nextIds;
      nextLedger.nextMessageSeq = seq;
    }
    if (
      ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
        rewrittenHistory.growingMarkerShift) &&
      currZone.part.firstChatId
    ) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    const postPart = partitionOutPost(fastPath.postMessages, { allowDynamicFreeze: true });
    let nextFrozenPrefix;
    let nextDeferredTail = [];
    let nextActiveLorebookMsg = null;
    let verify;
    let pinnedCount = 0;
    let fastSealedTailCount = 0;

    if (fastPath.slidingWindow) {
      const assembled = assembleSlidingWindowPrefix({
        basePreChat: workingFrozenPreChat,
        prevChatMessages: prevOrdinalChatZone.chatMessages,
        prevChatStartOffset: prevOrdinalChatZone.preChatMessages.length,
        prevChatPart: prevOrdinalChatPart,
        currChatMessages: currZone.chatMessages,
        chatStartOffset: currZone.preChatMessages.length,
        currChatPart,
        chatMessageIds,
        chatMeta: workingChatMeta,
        prevChatMeta: prevRescuedChatMeta,
        bakedDeltaTexts: splitBakedDeltaTexts,
        ledger: nextLedger,
        currentActiveUserId: null,
        currentDeltaText: '',
        insertPosition,
        frozenTailSlots: activeFrozenTailSlots,
        pinnedPoolMessages: collectPinnedLorebookPoolMessages(
          poolRes.nextPool,
          workingFrozenPreChat
        ),
        hoistToTop,
        excludeDynamicNegOffsets: postPart.newlyDynamicNegOffsets,
        extraDynamicAppended: postPart.dynamicAppendedMessages,
        cloneLedger: false,
      });
      pinnedCount = assembled.pinnedTurns.length;
      nextLedger.firstChatId = currZone.part.firstChatId;
      fastSealedTailCount = assembled.sealedCount;
      const splitSliding = splitSlidingPrefixForActiveLorebook({
        slidingMessages: assembled.messages,
        basePreChatLen: workingFrozenPreChat.length,
        extraDynamicCount: postPart.dynamicAppendedMessages.length,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
      });
      nextFrozenPrefix = splitSliding.nextFrozenPrefix;
      nextDeferredTail = splitSliding.deferredTailMessages;
      nextActiveLorebookMsg = splitSliding.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
    } else {
      const tiered = assembleTieredNonSlidingTurn({
        workingFrozenSentPrefix,
        workingDeferredTail,
        baseNewTailMessages: fastPath.newTailMessages,
        deltaText: '',
        newlyPooledMsg: poolRes.newlyPooledMsg,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        dynamicAppendedMessages: postPart.dynamicAppendedMessages,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
        hoistToTop,
      });
      fastSealedTailCount = tiered.sealedCount;
      nextFrozenPrefix = tiered.nextFrozenPrefix;
      nextDeferredTail = tiered.deferredTailMessages;
      nextActiveLorebookMsg = tiered.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
    }

    // On a reroll, workingPrev already restored beforeLastTurn (pre-turn count), so adding +1
    // preserves exactly one contribution from this turn instead of decrementing the count (M1-R2).
    if (nextLedger.turns.length > 0) {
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
        chatMeta,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );

    const outMessages = buildTieredOutgoingMessages({
      frozenSentPrefix: nextFrozenPrefix,
      activeLorebookMsg: nextActiveLorebookMsg,
      deferredTailMessages: nextDeferredTail,
      keptPostMessages: postPart.keptPostMessages,
    });
    const finalizedJev = finalizeJevTracker(jevTracker);
    const tailOptimizedNow = tailPlanJustCreated && activeFrozenTailSlots.length > 0;
    const { hoistedTailSlots, frozenMemorySlots, dynamicFrozenSlots } =
      countTailSlotKinds(activeFrozenTailSlots);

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
      nextScopeState: {
        ...workingPrev,
        frozenPreChat: workingFrozenPreChat,
        frozenSentPrefix: nextFrozenPrefix,
        tailOptimizationEnabled: tailOptEnabled,
        dynamicLorebookIsolation: dynamicLorebookEnabled,
        lorebookPoolEnabled,
        insertPosition,
        tailPlan: activeTailPlan,
        frozenTailSlots: activeFrozenTailSlots,
        topSystemChars: workingTopSystemChars,
        detectedPostCount: detectedShiftedPostCount,
        lastRawMessages: cloneMessages(rawList),
        lastRawHash: currRawHash,
        lastPostMessages: postPart.keptPostMessages,
        lastActiveLorebookMsg: nextActiveLorebookMsg,
        lastDeferredTailMessages: nextDeferredTail,
        lorebookPool: poolRes.nextPool,
        lastActiveUserId: activeUser.id,
        lastActiveUserHash: activeUser.messageHash,
        lastStoreMessageCount: currStoreCount,
        lastChatWindowStartIdx: nextChatWindowStartIdx,
        bakedChatTurns: nextBakedChatTurns,
        lastRescuedChatMeta: currSavedRescuedMeta,
        historicalRescuedAnchors: currHistoricalRescuedAnchors,
        lastRequestAtMs: nowMs,
        beforeLastTurn: snapshotBeforeThisTurn,
        turnHistory: nextTurnHistory,
        blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
        ledger: nextLedger,
      },
      prefixPreserved: verify.preserved,
      jevResult: finalizedJev,
      diag: buildDiag(null, postPart, pinnedCount, fastSealedTailCount, poolRes.nextPool, poolRes),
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
    chatMeta: workingChatMeta,
    prevChatMeta: prevRescuedChatMeta,
    lorebookHints,
    frontTrimmedIds: isSlidingWindow ? rewrittenHistory.frontTrimmedIds : new Set(),
    prevPreChatSplitIdx: isSlidingWindow ? rewrittenHistory.firstTrimmedPrevIdx : null,
    currPreChatSplitIdx,
    postCountOverride,
    prevPrefixMessageIds: workingPrev.ledger?.prefixMessageIds || null,
    nextMessageSeq: workingPrev.ledger?.nextMessageSeq ?? null,
  });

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
      }
    );
    if (tailSlotDiff.multimodalChanged) {
      diffSummary.multimodalChanged = true;
    }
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
      diffSummary.tailSlotStats = tailSlotDiff.slotStats;
    }
  }

  // 7. Pre-Jev automatic Epoch Reset check (saves Call #2 when reset is already required!)
  const preReset = evaluatePreJevEpochReset({
    prevScopeState: effectivePrevForReset,
    currRawMessages: rawList,
    diffSummary,
    rewrittenHistory,
    chatMessageIds,
    chatMeta: workingChatMeta,
    settings,
    postCountOverride,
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
      insertPosition
    );
    const opt = await applyBaselineTailLayoutIfHeavy({
      baselineState: baseFresh,
      rawList,
      chatMessageIds,
      activeUser,
      tailOptEnabled,
      apiKey,
      settings,
      evaluateTailLayoutFn,
      maxJevCalls,
      jevTracker,
      jevCallsUsed,
      nowMs,
      isStaleFn,
    });
    if (opt.abortedStale || isAborted()) {
      return makeAbortedResult(opt.jevTracker || jevTracker);
    }
    const fresh = finalizeFreshBaseline(opt.state);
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
        changeRatio: diffSummary.changeRatio,
      },
      diag: {
        ...buildDiag(diffSummary, null, 0, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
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
    const poolRes = evaluateActiveLorebookPool();
    if (poolRes.poolLimitExceeded) {
      return runLorebookPoolLimitRebase({ diffSum: diffSummary });
    }

    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    if (Array.isArray(diffSummary.nextPrefixMessageIds)) {
      nextLedger.prefixMessageIds = diffSummary.nextPrefixMessageIds;
    }
    if (Number.isInteger(diffSummary.nextMessageSeq)) {
      nextLedger.nextMessageSeq = diffSummary.nextMessageSeq;
    }
    if (
      ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
        rewrittenHistory.growingMarkerShift) &&
      currZone.part.firstChatId
    ) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    const postPart = partitionOutPost(diffSummary.postMessages, { allowDynamicFreeze: true });
    let nextFrozenPrefix;
    let nextDeferredTail = [];
    let nextActiveLorebookMsg = null;
    let verify;
    let pinnedCount = 0;
    let zeroHunkSealedTailCount = 0;
    if (isSlidingWindow) {
      const assembled = assembleSlidingWindowPrefix({
        basePreChat: workingFrozenPreChat,
        prevChatMessages: prevOrdinalChatZone.chatMessages,
        prevChatStartOffset: prevOrdinalChatZone.preChatMessages.length,
        prevChatPart: prevOrdinalChatPart,
        currChatMessages: currZone.chatMessages,
        chatStartOffset: currZone.preChatMessages.length,
        currChatPart,
        chatMessageIds,
        chatMeta: workingChatMeta,
        prevChatMeta: prevRescuedChatMeta,
        bakedDeltaTexts: splitBakedDeltaTexts,
        ledger: nextLedger,
        currentActiveUserId: null,
        currentDeltaText: '',
        insertPosition,
        frozenTailSlots: activeFrozenTailSlots,
        pinnedPoolMessages: collectPinnedLorebookPoolMessages(
          poolRes.nextPool,
          workingFrozenPreChat
        ),
        hoistToTop,
        excludeDynamicNegOffsets: postPart.newlyDynamicNegOffsets,
        extraDynamicAppended: postPart.dynamicAppendedMessages,
        cloneLedger: false,
      });
      pinnedCount = assembled.pinnedTurns.length;
      nextLedger.firstChatId = currZone.part.firstChatId;
      zeroHunkSealedTailCount = assembled.sealedCount;
      const splitSliding = splitSlidingPrefixForActiveLorebook({
        slidingMessages: assembled.messages,
        basePreChatLen: workingFrozenPreChat.length,
        extraDynamicCount: postPart.dynamicAppendedMessages.length,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
      });
      nextFrozenPrefix = splitSliding.nextFrozenPrefix;
      nextDeferredTail = splitSliding.deferredTailMessages;
      nextActiveLorebookMsg = splitSliding.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
    } else {
      const tiered = assembleTieredNonSlidingTurn({
        workingFrozenSentPrefix,
        workingDeferredTail,
        baseNewTailMessages: diffSummary.newTailMessages,
        deltaText: '',
        newlyPooledMsg: poolRes.newlyPooledMsg,
        activeLorebookMsg: poolRes.activeLorebookMsg,
        dynamicAppendedMessages: postPart.dynamicAppendedMessages,
        insertPosition,
        hasShiftedPostSuffix: detectedShiftedPostCount > 0,
        hoistToTop,
      });
      zeroHunkSealedTailCount = tiered.sealedCount;
      nextFrozenPrefix = tiered.nextFrozenPrefix;
      nextDeferredTail = tiered.deferredTailMessages;
      nextActiveLorebookMsg = tiered.activeLorebookMsg;
      verify = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
    }
    if (nextLedger.turns.length > 0) {
      nextLedger.frozenTurnCount += 1;
    }
    const nextTurnHistory = appendTurnHistory(
      workingPrev.turnHistory,
      createTurnHistoryEntry({
        currRawMessages: rawList,
        chatMessageIds,
        diffSummary: null,
        slidingWindow: isSlidingWindow,
        preChatSplitIdx: currPreChatSplitIdx,
        chatMeta,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );
    const outMessages = buildTieredOutgoingMessages({
      frozenSentPrefix: nextFrozenPrefix,
      activeLorebookMsg: nextActiveLorebookMsg,
      deferredTailMessages: nextDeferredTail,
      keptPostMessages: postPart.keptPostMessages,
    });
    const tailOptimizedNow = tailPlanJustCreated && activeFrozenTailSlots.length > 0;
    return {
      outcome: tailOptimizedNow ? 'relocated' : 'fast_path',
      reason: tailOptimizedNow
        ? 'tail_layout_optimized'
        : newlyDynamicFrozenCount > 0
          ? 'dynamic_tail_frozen'
          : 'post_chat_only_change',
      messages: outMessages,
      nextScopeState: {
        ...workingPrev,
        frozenPreChat: workingFrozenPreChat,
        frozenSentPrefix: nextFrozenPrefix,
        tailOptimizationEnabled: tailOptEnabled,
        dynamicLorebookIsolation: dynamicLorebookEnabled,
        lorebookPoolEnabled,
        insertPosition,
        tailPlan: activeTailPlan,
        frozenTailSlots: activeFrozenTailSlots,
        topSystemChars: workingTopSystemChars,
        detectedPostCount: detectedShiftedPostCount,
        lastRawMessages: cloneMessages(rawList),
        lastRawHash: currRawHash,
        lastPostMessages: postPart.keptPostMessages,
        lastActiveLorebookMsg: nextActiveLorebookMsg,
        lastDeferredTailMessages: nextDeferredTail,
        lorebookPool: poolRes.nextPool,
        lastActiveUserId: activeUser.id,
        lastActiveUserHash: activeUser.messageHash,
        lastStoreMessageCount: currStoreCount,
        lastChatWindowStartIdx: nextChatWindowStartIdx,
        bakedChatTurns: nextBakedChatTurns,
        lastRescuedChatMeta: currSavedRescuedMeta,
        historicalRescuedAnchors: currHistoricalRescuedAnchors,
        lastRequestAtMs: nowMs,
        beforeLastTurn: snapshotBeforeThisTurn,
        turnHistory: nextTurnHistory,
        blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
        ledger: nextLedger,
      },
      prefixPreserved: verify.preserved,
      jevResult: finalizeJevTracker(jevTracker),
      diag: buildDiag(diffSummary, postPart, pinnedCount, zeroHunkSealedTailCount, poolRes.nextPool, poolRes),
    };
  }

  // 8. Build 3-turn volatility profile & match against confirmed caching blueprint before Call #2
  // M7-R1: Never apply learned blueprint reuse or emit relocated deltas when provider config is missing.
  if (!providerReady) {
    const fresh = finalizeFreshBaseline(
      buildBaselineState(
        scopeKey,
        origRawList,
        chatMessageIds,
        nowMs,
        workingPrev.blueprint || null,
        workingPrev.turnHistory || [],
        chatMeta,
        0,
        'off',
        false,
        false,
        null,
        insertPosition
      ),
      { enabled: false }
    );
    return {
      outcome: 'fail_open',
      reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
      messages: cloneMessages(origRawList),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizeJevTracker(jevTracker),
      diag: buildDiag(diffSummary),
    };
  }

  const threeTurnProfile = buildThreeTurnProfile({
    prevTurnHistory: workingPrev.turnHistory,
    currRawMessages: rawList,
    chatMessageIds,
    diffSummary,
    slidingWindow: isSlidingWindow,
    preChatSplitIdx: currPreChatSplitIdx,
    chatMeta,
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
      const fresh = finalizeFreshBaseline(
        buildBaselineState(
          scopeKey,
          origRawList,
          chatMessageIds,
          nowMs,
          workingPrev.blueprint || null,
          workingPrev.turnHistory || [],
          chatMeta,
          detectedShiftedPostCount,
          'off',
          false,
          false,
          null,
          insertPosition
        ),
        { enabled: false }
      );
      return {
        outcome: 'fail_open',
        reason: resolveApiProvider(settings) === 'custom' ? 'missing_custom_config' : 'missing_api_key',
        messages: cloneMessages(origRawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(jevTracker),
        diag: buildDiag(diffSummary),
      };
    }

    const remainingCallsBeforeCall2 = Math.max(1, maxJevCalls - jevCallsUsed);
    const maxHunksPerWidenedBatch = resolveApiProvider(settings) === 'custom' ? 12 : 16;
    const shouldReserveForCall3 =
      settings?.adaptiveTailRefinement !== false &&
      typeof evaluateTailRefinementFn === 'function' &&
      remainingCallsBeforeCall2 >= 2 &&
      hunksNeedingJev.length <= (remainingCallsBeforeCall2 - 1) * maxHunksPerWidenedBatch;
    const remainingBatchesForCall2 = shouldReserveForCall3
      ? remainingCallsBeforeCall2 - 1
      : remainingCallsBeforeCall2;
    if (isAborted()) {
      return makeAbortedResult(jevTracker);
    }
    let diffJevRes = await evaluateJevFn({
      hunks: hunksNeedingJev.map((x) => x.hunk),
      apiKey,
      settings,
      threeTurnProfile,
      maxBatches: remainingBatchesForCall2,
    });
    if (isAborted()) {
      if (diffJevRes && Number(diffJevRes.callCount || 0) > 0) {
        recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: false });
      }
      return makeAbortedResult(jevTracker);
    }
    // M2-R2: If Call #3 reservation left too few batches for actual UTF-8 byte packing,
    // release the optional refinement reservation (0 HTTP calls spent) and retry with full budget.
    if (
      diffJevRes &&
      !diffJevRes.ok &&
      diffJevRes.reason === 'batch_capacity_exceeded' &&
      remainingBatchesForCall2 < remainingCallsBeforeCall2
    ) {
      if (isAborted()) {
        return makeAbortedResult(jevTracker);
      }
      diffJevRes = await evaluateJevFn({
        hunks: hunksNeedingJev.map((x) => x.hunk),
        apiKey,
        settings,
        threeTurnProfile,
        maxBatches: remainingCallsBeforeCall2,
      });
      if (isAborted()) {
        if (diffJevRes && Number(diffJevRes.callCount || 0) > 0) {
          recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: false });
        }
        return makeAbortedResult(jevTracker);
      }
    }
    if (diffJevRes && !diffJevRes.ok && diffJevRes.reason === 'batch_capacity_exceeded') {
      // Hunks exceeded the strict per-turn batch / UTF-8 byte budget: cleanly rebase instead of
      // silently dropping overflow hunks or burning wasted API calls (M2).
      const baseFresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        'jev_batch_capacity_exceeded',
        workingPrev,
        null,
        chatMeta,
        detectedShiftedPostCount,
        promotionMode,
        hoistToTop,
        tailOptEnabled,
        null,
        insertPosition
      );
      const opt = await applyBaselineTailLayoutIfHeavy({
        baselineState: baseFresh,
        rawList,
        chatMessageIds,
        activeUser,
        tailOptEnabled,
        apiKey,
        settings,
        evaluateTailLayoutFn,
        maxJevCalls,
        jevTracker,
        jevCallsUsed,
        nowMs,
        isStaleFn,
      });
      if (opt.abortedStale || isAborted()) {
        return makeAbortedResult(opt.jevTracker || jevTracker);
      }
      const fresh = finalizeFreshBaseline(opt.state);
      jevCallsUsed = opt.jevCallsUsed;
      const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
      return {
        outcome: 'auto_rebase',
        reason: 'jev_batch_capacity_exceeded',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: finalizeJevTracker(opt.jevTracker || jevTracker),
        diag: {
          ...buildDiag(diffSummary, null, 0, 0, fresh.lorebookPool),
          overflowCount: Number(diffJevRes.overflowCount || 0),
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
    jevCallsUsed += Number.isFinite(Number(diffJevRes?.callCount))
      ? Number(diffJevRes.callCount)
      : 1;
    recordJevStage(jevTracker, 'diff_decisions', diffJevRes, { fatal: true });

    if (!diffJevRes || !diffJevRes.ok) {
      const fresh = finalizeFreshBaseline(
        buildBaselineState(
          scopeKey,
          origRawList,
          chatMessageIds,
          nowMs,
          workingPrev.blueprint || null,
          workingPrev.turnHistory || [],
          chatMeta,
          detectedShiftedPostCount,
          'off',
          false,
          false,
          null,
          insertPosition
        ),
        {
          enabled: false,
          recordDynamicSetting: dynamicLorebookEnabled,
          recordPoolSetting: lorebookPoolEnabled,
          isolatedBaseline: false,
        }
      );
      return {
        outcome: 'fail_open',
        reason: diffJevRes?.reason || 'jev_error',
        error: diffJevRes?.error || 'Jev 호출 실패',
        messages: cloneMessages(origRawList),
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
    const fresh = finalizeFreshBaseline(
      buildResetState(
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
        insertPosition
      )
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
        ...buildDiag(diffSummary, null, 0, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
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
    currentTurnSeq: threeTurnProfile.currHistoryEntry?.turnSeq ?? null,
    resolvedModel: jevTracker.resolvedModel || workingPrev.blueprint?.resolvedModel || '',
    nowMs,
  });

  const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
  if (Array.isArray(diffSummary.nextPrefixMessageIds)) {
    nextLedger.prefixMessageIds = diffSummary.nextPrefixMessageIds;
  }
  if (Number.isInteger(diffSummary.nextMessageSeq)) {
    nextLedger.nextMessageSeq = diffSummary.nextMessageSeq;
  }
  if (
    ((effectivePostCount > 0 && nextLedger.turns.length === 0) ||
      rewrittenHistory.growingMarkerShift) &&
    currZone.part.firstChatId
  ) {
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  let slidingPinnedTurns = [];
  let slidingAnchoredTurns = [];
  if (isSlidingWindow) {
    const slidingIds = buildSlidingActiveTurnIds(
      currZone.chatMessages,
      currZone.preChatMessages.length,
      chatMessageIds,
      chatMeta,
      currChatPart
    );
    const { occMapById } = alignSlidingChatCorrespondence(
      prevOrdinalChatZone.chatMessages,
      prevOrdinalChatZone.preChatMessages.length,
      currZone.chatMessages,
      currZone.preChatMessages.length,
      chatMessageIds,
      chatMeta,
      {
        prevChatMeta: prevRescuedChatMeta,
        prevCanonicalPart: prevOrdinalChatPart,
        currCanonicalPart: currChatPart,
      }
    );
    const currentActiveOrdinal = computeAnchorSameIdOrdinal(
      currZone.chatMessages,
      currZone.preChatMessages.length,
      activeUser.id,
      chatMessageIds,
      chatMeta,
      currChatPart
    );
    const parted = partitionSlidingLedgerTurns(nextLedger, slidingIds, activeUser.id, {
      occMapById,
      currentActiveOrdinal,
      bakedDeltaTexts: splitBakedDeltaTexts,
    });
    slidingPinnedTurns = parted.pinnedTurns;
    slidingAnchoredTurns = parted.anchoredTurns;
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  const carriedEvictedItems = [];

  const priorLatestByKey = new Map();
  const keysCoveringField = new Map(); // coveredFieldKey -> Set<itemKey>
  const childrenByContainer = new Map(); // ancestorContainerKey -> Set<itemKey>
  const incompleteParentsByContainer = new Map(); // containerKey -> Map<itemKey, { ownerLabel, subParaScope }>
  const itemsByContainer = new Map(); // scopeContainer -> Map<itemKey, { ownerLabel, coveredFieldKeys }>
  const itemsByContainerOwner = new Map(); // `${scopeContainer}\0${owner}` -> Map<itemKey, { subParaScope, coveredFieldKeys }>
  const itemsByOwnerParaOrd = new Map(); // `${scopeContainer}\0${owner}\0${ord}` -> Map<itemKey, subParaScope>
  const occKeysByFieldBase = new Map(); // baseFieldKey (without :occN) -> Set<occItemKey>
  const wholeMessageKeysByScope = new Map(); // wholeMessageKey -> Set<itemKey>
  const ownerMatchesKey = (ownerLabel, targetKey) => {
    if (!ownerLabel) return true;
    const ownerTag = `:owner:${encodeFieldToken(ownerLabel)}`;
    if (!targetKey.includes(':owner:')) return true;
    return targetKey.endsWith(ownerTag) || targetKey.includes(`${ownerTag}:`);
  };
  const subScopeCompatible = (aOwner, aSub, bOwner, bSub, bKey) => {
    if (aOwner && bOwner && aOwner !== bOwner) return false;
    if (aOwner && !bOwner && bKey && !ownerMatchesKey(aOwner, bKey)) return false;
    if (aSub && bSub && aSub !== bSub) return false;
    return true;
  };
  const borrowedRefsBySourceKey = new Map();
  const borrowedRefsBySourceLabel = new Map();
  const invalidateBorrowedDependents = (sourceKey, sourceLabel, selfKey) => {
    if (sourceKey) {
      const deps = borrowedRefsBySourceKey.get(sourceKey);
      if (deps) {
        for (const depKey of [...deps]) {
          if (depKey === selfKey) continue;
          const dep = priorLatestByKey.get(depKey);
          if (dep && dep.borrowedRef) {
            dep.hash = null;
            dep.refInvalidated = true;
          }
        }
        borrowedRefsBySourceKey.delete(sourceKey);
      }
    }
    if (sourceLabel) {
      const labelDeps = borrowedRefsBySourceLabel.get(sourceLabel);
      if (labelDeps) {
        for (const depKey of [...labelDeps]) {
          if (depKey === selfKey) continue;
          const dep = priorLatestByKey.get(depKey);
          if (dep && dep.borrowedRef && dep.contentLabel === sourceLabel) {
            dep.hash = null;
            dep.refInvalidated = true;
          }
        }
        borrowedRefsBySourceLabel.delete(sourceLabel);
      }
    }
  };
  const invalidatePriorKey = (k, selfKey) => {
    if (!k || k === selfKey) return;
    const prev = priorLatestByKey.get(k);
    if (prev) {
      const prevLabel = !prev.borrowedRef ? prev.contentLabel : null;
      prev.hash = null;
      prev.refInvalidated = true;
      invalidateBorrowedDependents(k, prevLabel, selfKey);
    } else {
      invalidateBorrowedDependents(k, null, selfKey);
    }
  };
  const invalidateKeyAndHolders = (targetKey, selfKey) => {
    invalidatePriorKey(targetKey, selfKey);
    const holders = keysCoveringField.get(targetKey);
    if (holders) {
      for (const hKey of holders) {
        invalidatePriorKey(hKey, selfKey);
      }
    }
  };
  const registerOccKey = (k) => {
    if (typeof k !== 'string') return;
    const occReg = k.match(/^(.*:field:[^:]+):occ\d+$/);
    if (occReg) {
      let s = occKeysByFieldBase.get(occReg[1]);
      if (!s) {
        s = new Set();
        occKeysByFieldBase.set(occReg[1], s);
      }
      s.add(k);
    }
  };
  const invalidateItemWithCovered = (pKey, pInfo, selfKey = null) => {
    invalidateKeyAndHolders(pKey, selfKey);
    if (Array.isArray(pInfo?.coveredFieldKeys)) {
      for (const fk of pInfo.coveredFieldKeys) {
        invalidateKeyAndHolders(fk, selfKey);
      }
    }
  };
  for (const turn of nextLedger.turns) {
    // Step 1 (turn-level structural invalidations BEFORE replaying this turn's emitted items):
    // Apply deduplicated `scopeSnapshots` (`complete` exact-set vs `overflow`/`unknown` conservative
    // invalidation, H1-R29) and explicit `invalidatedKeys` from deleted owners/fields/messages (H1-R30).
    if (turn.scopeSnapshots && typeof turn.scopeSnapshots === 'object') {
      for (const [snapScope, snap] of Object.entries(turn.scopeSnapshots)) {
        if (!snap || typeof snap !== 'object') continue;
        const prevInContainer = itemsByContainer.get(snapScope);
        if (prevInContainer) {
          if (snap.ownerCoverage === 'overflow' || snap.ownerCoverage === 'unknown') {
            for (const [pKey, pInfo] of prevInContainer.entries()) {
              invalidateItemWithCovered(pKey, pInfo, null);
            }
          } else if (snap.ownerCoverage === 'complete' && Array.isArray(snap.activeOwners)) {
            const activeOwners = new Set(snap.activeOwners);
            for (const [pKey, pInfo] of prevInContainer.entries()) {
              if (pInfo.ownerLabel && !activeOwners.has(pInfo.ownerLabel)) {
                invalidateItemWithCovered(pKey, pInfo, null);
              }
            }
          }
        }
        if (snap.subScopesByOwner && typeof snap.subScopesByOwner === 'object') {
          for (const [ow, subSnap] of Object.entries(snap.subScopesByOwner)) {
            if (!subSnap || typeof subSnap !== 'object') continue;
            const prevForOwner = itemsByContainerOwner.get(`${snapScope}\0${ow}`);
            if (!prevForOwner) continue;
            if (subSnap.coverage === 'overflow' || subSnap.coverage === 'unknown') {
              for (const [pKey, pInfo] of prevForOwner.entries()) {
                if (pInfo.subParaScope && pInfo.subParaScope !== 'main') {
                  invalidateItemWithCovered(pKey, pInfo, null);
                }
              }
            } else if (subSnap.coverage === 'complete' && Array.isArray(subSnap.activeSubScopes)) {
              const activeSubs = new Set(subSnap.activeSubScopes);
              for (const [pKey, pInfo] of prevForOwner.entries()) {
                if (
                  pInfo.subParaScope &&
                  pInfo.subParaScope !== 'main' &&
                  !activeSubs.has(pInfo.subParaScope)
                ) {
                  invalidateItemWithCovered(pKey, pInfo, null);
                }
              }
            }
          }
        }
      }
    }
    const turnWholeInvalidatedPrefixes = new Set();
    const turnInvalidatedKeySet = new Set();
    if (Array.isArray(turn.wholeMessageInvalidatedScopes)) {
      for (const scopeBase of turn.wholeMessageInvalidatedScopes) {
        if (typeof scopeBase !== 'string' || !scopeBase) continue;
        const msgPrefix = `${scopeBase}:`;
        turnWholeInvalidatedPrefixes.add(msgPrefix);
        for (const existingKey of priorLatestByKey.keys()) {
          if (existingKey.startsWith(msgPrefix)) {
            invalidatePriorKey(existingKey, null);
          }
        }
      }
    }
    if (Array.isArray(turn.invalidatedKeys)) {
      for (const invKey of turn.invalidatedKeys) {
        turnInvalidatedKeySet.add(invKey);
        invalidateKeyAndHolders(invKey, null);
        const containerChildren = childrenByContainer.get(invKey);
        if (containerChildren) {
          for (const childKey of containerChildren) {
            turnInvalidatedKeySet.add(childKey);
            invalidatePriorKey(childKey, null);
          }
        }
        const incompleteParents = incompleteParentsByContainer.get(invKey);
        if (incompleteParents) {
          for (const pKey of incompleteParents.keys()) {
            turnInvalidatedKeySet.add(pKey);
            invalidatePriorKey(pKey, null);
          }
        }
      }
    }
    if (Array.isArray(turn.invalidatedSelfOnlyKeys)) {
      for (const selfOnlyKey of turn.invalidatedSelfOnlyKeys) {
        turnInvalidatedKeySet.add(selfOnlyKey);
        invalidatePriorKey(selfOnlyKey, null);
        const incompleteParents = incompleteParentsByContainer.get(selfOnlyKey);
        if (incompleteParents) {
          for (const pKey of incompleteParents.keys()) {
            turnInvalidatedKeySet.add(pKey);
            invalidatePriorKey(pKey, null);
          }
        }
        const wmHolders = wholeMessageKeysByScope.get(selfOnlyKey);
        if (wmHolders) {
          for (const wmKey of wmHolders) {
            turnInvalidatedKeySet.add(wmKey);
            invalidatePriorKey(wmKey, null);
          }
        }
      }
    }
    const isKeyInvalidatedInTurn = (k) => {
      if (!k) return false;
      if (turnInvalidatedKeySet.has(k)) return true;
      for (const pref of turnWholeInvalidatedPrefixes) {
        if (k.startsWith(pref)) return true;
      }
      return false;
    };
    for (const item of turn.items || []) {
      if (item.mode === 'baseline_ref') continue;
      const textLen = typeof item.text === 'string' ? item.text.length : Number(item.textLen || 0);
      const textTokens =
        typeof item.text === 'string'
          ? estimateTokens(item.text)
          : Number(item.textTokens || Math.ceil(textLen / 4));
      const covered = Array.isArray(item.coveredFieldKeys) ? item.coveredFieldKeys : null;
      const ancestors = Array.isArray(item.ancestorContainerKeys)
        ? item.ancestorContainerKeys
        : item.containerKey
          ? [item.containerKey]
          : null;
      const scopeContainer =
        item.containerKey ||
        item.wholeMessageKey ||
        (Array.isArray(ancestors) ? ancestors[0] : null) ||
        null;
      // Shift-immune disappearance invalidation: whenever a turn observes the exact active
      // owners in `scopeContainer` or exact active non-main sub-scopes under `(scopeContainer, owner)`,
      // invalidate any prior owner or sub-scope that disappeared on that turn (even when sibling
      // paragraph insertions/deletions shifted ordinals, H1-R26 / H1-R28).
      if (scopeContainer && Array.isArray(item.activeContainerOwners)) {
        const activeOwners = new Set(item.activeContainerOwners);
        const prevInContainer = itemsByContainer.get(scopeContainer);
        if (prevInContainer) {
          for (const [pKey, pInfo] of prevInContainer.entries()) {
            if (pInfo.ownerLabel && !activeOwners.has(pInfo.ownerLabel)) {
              invalidateKeyAndHolders(pKey, item.key);
              if (Array.isArray(pInfo.coveredFieldKeys)) {
                for (const fk of pInfo.coveredFieldKeys) {
                  invalidateKeyAndHolders(fk, item.key);
                }
              }
            }
          }
        }
      }
      if (scopeContainer && item.ownerLabel && Array.isArray(item.activeOwnerSubScopes)) {
        const activeSubs = new Set(item.activeOwnerSubScopes);
        const coKey = `${scopeContainer}\0${item.ownerLabel}`;
        const prevForOwner = itemsByContainerOwner.get(coKey);
        if (prevForOwner) {
          for (const [pKey, pInfo] of prevForOwner.entries()) {
            if (
              pInfo.subParaScope &&
              pInfo.subParaScope !== 'main' &&
              !activeSubs.has(pInfo.subParaScope)
            ) {
              invalidateKeyAndHolders(pKey, item.key);
              if (Array.isArray(pInfo.coveredFieldKeys)) {
                for (const fk of pInfo.coveredFieldKeys) {
                  invalidateKeyAndHolders(fk, item.key);
                }
              }
            }
          }
        }
      }
      // Cross-granularity & nested container bidirectional invalidation:
      // 1. An outer container (L2 / L3 / L4) update invalidates every descendant field/child ref.
      // 2. A child/field/compound update invalidates every overlapping field/compound ref AND
      //    every enclosing ancestor container (L2 / L3 / L4) ref AND any incomplete-coverage parent.
      if (item.mode !== 'ref') {
        const containerChildren = childrenByContainer.get(item.key);
        if (containerChildren) {
          for (const childKey of containerChildren) {
            invalidatePriorKey(childKey, item.key);
          }
        }
        if (item.isWholeMessage && item.wholeMessageKey) {
          const msgChildren = childrenByContainer.get(item.wholeMessageKey);
          if (msgChildren) {
            for (const childKey of msgChildren) {
              invalidatePriorKey(childKey, item.key);
            }
          }
        }
        if (item.coverageIncomplete && scopeContainer) {
          const scopeChildren = childrenByContainer.get(scopeContainer);
          if (scopeChildren) {
            for (const childKey of scopeChildren) {
              const childMeta = priorLatestByKey.get(childKey);
              if (
                !subScopeCompatible(
                  item.ownerLabel || null,
                  item.subParaScope || null,
                  childMeta?.ownerLabel || null,
                  childMeta?.subParaScope || null,
                  childKey
                )
              ) {
                continue;
              }
              invalidatePriorKey(childKey, item.key);
            }
          }
        }
        // Fallback ONLY when neither per-item `activeOwnerSubScopes` nor turn-level complete
        // `scopeSnapshots[scopeContainer].subScopesByOwner[owner]` is present (legacy/uncapped):
        // when complete turn-level coverage exists, Step 1 already invalidated disappeared sub-scopes
        // accurately without breaking shifted-but-present sub-scopes like `Inventory` (H1-R36).
        const turnHasCompleteOwnerSubScopeSnap = Boolean(
          scopeContainer &&
            item.ownerLabel &&
            turn.scopeSnapshots?.[scopeContainer]?.subScopesByOwner?.[item.ownerLabel]?.coverage === 'complete'
        );
        if (
          !Array.isArray(item.activeOwnerSubScopes) &&
          !turnHasCompleteOwnerSubScopeSnap &&
          scopeContainer &&
          item.ownerLabel &&
          Number.isInteger(item.ownerSubParaOrdinal) &&
          item.ownerSubParaOrdinal >= 1 &&
          item.subParaScope
        ) {
          const ordKey = `${scopeContainer}\0${item.ownerLabel}\0${item.ownerSubParaOrdinal}`;
          const prevAtOrd = itemsByOwnerParaOrd.get(ordKey);
          if (prevAtOrd) {
            for (const [pKey, pSub] of prevAtOrd.entries()) {
              if (pSub && pSub !== item.subParaScope) {
                invalidateKeyAndHolders(pKey, item.key);
              }
            }
          }
        }
        // Invalidate across bare <-> :occN multiplicity flips for the exact same scoped field base,
        // propagating to covering parent paragraphs too (H1-R17, H1-R25)!
        const invalidateFieldMultiplicity = (fk) => {
          if (typeof fk !== 'string') return;
          const m = fk.match(/^(.*:field:[^:]+)(:occ\d+)?$/);
          if (!m) return;
          const baseFieldKey = m[1];
          if (m[2]) {
            invalidateKeyAndHolders(baseFieldKey, item.key);
          } else {
            const prevOccs = occKeysByFieldBase.get(baseFieldKey);
            if (prevOccs) {
              for (const ok of prevOccs) invalidateKeyAndHolders(ok, item.key);
            }
          }
        };
        invalidateFieldMultiplicity(item.key);
        if (covered) {
          for (const fk of covered) {
            invalidateKeyAndHolders(fk, item.key);
            invalidateFieldMultiplicity(fk);
          }
        }
        if (ancestors) {
          for (const ancKey of ancestors) {
            invalidatePriorKey(ancKey, item.key);
            const incompleteParents = incompleteParentsByContainer.get(ancKey);
            if (incompleteParents) {
              for (const [pKey, pMeta] of incompleteParents.entries()) {
                if (
                  !subScopeCompatible(
                    pMeta?.ownerLabel || null,
                    pMeta?.subParaScope || null,
                    item.ownerLabel || null,
                    item.subParaScope || null,
                    item.key
                  )
                ) {
                  continue;
                }
                invalidatePriorKey(pKey, item.key);
              }
            }
            const wmHolders = wholeMessageKeysByScope.get(ancKey);
            if (wmHolders) {
              for (const wmKey of wmHolders) {
                invalidatePriorKey(wmKey, item.key);
              }
            }
          }
        }
      }
      // Prevent reference replay from resurrecting any key invalidated in the same turn or
      // referencing a source key/label that was invalidated or superseded (H2-R5, H2-R7).
      if (item.mode === 'ref') {
        const srcEntry = item.refSourceKey ? priorLatestByKey.get(item.refSourceKey) : null;
        const refSourceInvalidated = Boolean(
          item.refSourceKey &&
            (isKeyInvalidatedInTurn(item.refSourceKey) ||
              !srcEntry ||
              srcEntry.refInvalidated ||
              (item.contentLabel && srcEntry.contentLabel !== item.contentLabel))
        );
        if (isKeyInvalidatedInTurn(item.key) || refSourceInvalidated) {
          continue;
        }
      } else {
        // When an owning key emits a fresh `update` or `full` entry, invalidate any cross-slot
        // borrowed refs that still depended on the superseded source key or label (H2-R7).
        const prevAtItemKey = priorLatestByKey.get(item.key);
        const oldOwnedLabel =
          item.replaces ||
          (prevAtItemKey && !prevAtItemKey.borrowedRef && prevAtItemKey.contentLabel !== item.contentLabel
            ? prevAtItemKey.contentLabel
            : null);
        if (oldOwnedLabel || (prevAtItemKey && !prevAtItemKey.borrowedRef)) {
          invalidateBorrowedDependents(item.key, oldOwnedLabel, item.key);
        }
      }
      const isBorrowedRef = Boolean(item.mode === 'ref' && (item.refSourceKey || item.borrowedRef));
      priorLatestByKey.set(item.key, {
        hash: item.hash,
        contentLabel: item.contentLabel,
        shortLabel: item.shortLabel,
        textLen,
        textTokens,
        refInvalidated: false,
        borrowedRef: isBorrowedRef,
        refSourceKey: item.refSourceKey || null,
        allowCrossKeyContentRef: Boolean(item.allowCrossKeyContentRef),
        ownerLabel: item.ownerLabel ?? null,
        subParaScope: item.subParaScope ?? null,
        containerLineCount: Number.isInteger(item.containerLineCount) ? item.containerLineCount : null,
      });
      if (isBorrowedRef) {
        if (item.refSourceKey) {
          let sDeps = borrowedRefsBySourceKey.get(item.refSourceKey);
          if (!sDeps) {
            sDeps = new Set();
            borrowedRefsBySourceKey.set(item.refSourceKey, sDeps);
          }
          sDeps.add(item.key);
        }
        if (item.contentLabel) {
          let lDeps = borrowedRefsBySourceLabel.get(item.contentLabel);
          if (!lDeps) {
            lDeps = new Set();
            borrowedRefsBySourceLabel.set(item.contentLabel, lDeps);
          }
          lDeps.add(item.key);
        }
      }
      registerOccKey(item.key);
      if (scopeContainer && item.ownerLabel) {
        let cm = itemsByContainer.get(scopeContainer);
        if (!cm) {
          cm = new Map();
          itemsByContainer.set(scopeContainer, cm);
        }
        cm.set(item.key, { ownerLabel: item.ownerLabel, coveredFieldKeys: covered });
        const coKey = `${scopeContainer}\0${item.ownerLabel}`;
        let om = itemsByContainerOwner.get(coKey);
        if (!om) {
          om = new Map();
          itemsByContainerOwner.set(coKey, om);
        }
        om.set(item.key, { subParaScope: item.subParaScope || null, coveredFieldKeys: covered });
      }
      if (
        scopeContainer &&
        item.ownerLabel &&
        Number.isInteger(item.ownerSubParaOrdinal) &&
        item.ownerSubParaOrdinal >= 1 &&
        item.subParaScope
      ) {
        const ordKey = `${scopeContainer}\0${item.ownerLabel}\0${item.ownerSubParaOrdinal}`;
        let pm = itemsByOwnerParaOrd.get(ordKey);
        if (!pm) {
          pm = new Map();
          itemsByOwnerParaOrd.set(ordKey, pm);
        }
        pm.set(item.key, item.subParaScope);
      }
      if (item.coverageIncomplete && scopeContainer) {
        let ip = incompleteParentsByContainer.get(scopeContainer);
        if (!ip) {
          ip = new Map();
          incompleteParentsByContainer.set(scopeContainer, ip);
        }
        ip.set(item.key, {
          ownerLabel: item.ownerLabel || null,
          subParaScope: item.subParaScope || null,
        });
      }
      if (ancestors) {
        for (const ancKey of ancestors) {
          if (!ancKey || ancKey === item.key) continue;
          let cs = childrenByContainer.get(ancKey);
          if (!cs) {
            cs = new Set();
            childrenByContainer.set(ancKey, cs);
          }
          cs.add(item.key);
        }
      }
      if (item.isWholeMessage && item.wholeMessageKey) {
        let ws = wholeMessageKeysByScope.get(item.wholeMessageKey);
        if (!ws) {
          ws = new Set();
          wholeMessageKeysByScope.set(item.wholeMessageKey, ws);
        }
        ws.add(item.key);
      }
      if (covered) {
        for (const fk of covered) {
          registerOccKey(fk);
          let s = keysCoveringField.get(fk);
          if (!s) {
            s = new Set();
            keysCoveringField.set(fk, s);
          }
          s.add(item.key);
        }
      }
    }
  }
  // Exclude currently disappearing whole-message scopes from cross-key reference selection so
  // a simultaneous same-turn cross-slot transfer can NEVER borrow a disappearing card's ref (H2-R5).
  const disappearingScopePrefixesThisTurn = new Set();
  for (const h of diffSummary.hunks) {
    if (h.changeKind === 'removed' && h.isWholeMessageRemoved) {
      const smid =
        h.stableMessageId ||
        (h.isFrozenTailSlot ? `slot${Math.abs(h.messageIndex)}` : `idx${h.messageIndex}`);
      disappearingScopePrefixesThisTurn.add(`msg:${h.role}:${smid}:`);
    }
  }
  const isDisappearingThisTurn = (k) => {
    if (!k || disappearingScopePrefixesThisTurn.size === 0) return false;
    for (const pref of disappearingScopePrefixesThisTurn) {
      if (k.startsWith(pref)) return true;
    }
    return false;
  };
  const priorActiveByContentHash = new Map();
  for (const [key, info] of priorLatestByKey.entries()) {
    if (
      info.allowCrossKeyContentRef &&
      info.hash &&
      !info.refInvalidated &&
      !info.borrowedRef &&
      !isDisappearingThisTurn(key) &&
      info.textTokens >= MIN_EPOCH_CONTENT_REF_TOKENS &&
      !priorActiveByContentHash.has(info.hash)
    ) {
      priorActiveByContentHash.set(info.hash, { ...info, key });
    }
  }
  const tailBaselineRefs = Array.isArray(diffSummary.baselineRefs) ? diffSummary.baselineRefs : [];

  const turnLabel =
    nextLedger.turns.reduce((max, t) => Math.max(max, Number(t.label) || 0), 0) + 1;
  let ignoredCount = 0;

  // Emit model-visible removal notices for fields deleted inside a `modified` hunk whenever
  // NO active replacement in the same message unambiguously covers the deleted scope (e.g. Jev
  // chose `L0_line`, or Call #3 tightened `L2_section` -> `L0_line`, or the deleted field belonged
  // to a different container/root scope than the selected replacement, H1-R41).
  const isScopeCoveredByCandidate = (scopeRm, cand) => {
    if (!scopeRm || !cand) return false;
    if (cand.level === 'L4_message') return true;
    if (
      (cand.level === 'L2_section' || cand.level === 'L3_parent') &&
      cand.containerInstanceId &&
      !scopeRm.explicitRootScope
    ) {
      if (
        scopeRm.containerInstanceId === cand.containerInstanceId ||
        (Array.isArray(scopeRm.ancestorContainerIds) &&
          scopeRm.ancestorContainerIds.includes(cand.containerInstanceId))
      ) {
        return true;
      }
    }
    if (
      cand.level === 'L1_paragraph' &&
      cand.ownerLabel &&
      cand.subParaScope &&
      !scopeRm.hasUnownedDeletedField &&
      !scopeRm.hasUnscopedDeletedField &&
      (scopeRm.explicitRootScope
        ? !cand.containerInstanceId
        : Boolean(cand.containerInstanceId) && scopeRm.containerInstanceId === cand.containerInstanceId) &&
      Array.isArray(scopeRm.removedOwners) &&
      scopeRm.removedOwners.length === 1 &&
      scopeRm.removedOwners[0].key === cand.ownerLabel &&
      Array.isArray(scopeRm.removedSubScopes) &&
      scopeRm.removedSubScopes.length === 1 &&
      scopeRm.removedSubScopes[0] === cand.subParaScope
    ) {
      return true;
    }
    return false;
  };

  const formatNarrativeExcerpt = (line) => {
    const clean = String(line || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= 220) return clean;
    return `${clean.slice(0, 84)}…${clean.slice(-28)}`;
  };
  const formatRemovalNoticeDetail = (scopeRm, isWholeMessageRemoved, fallbackDetail = '') => {
    const parts = [];
    const rmFields = Array.isArray(scopeRm?.removedFieldNames) ? scopeRm.removedFieldNames : [];
    const totalFields = rmFields.length > 0 ? Number(scopeRm?.removedFieldTotalCount || rmFields.length) : 0;
    if (rmFields.length > 0) {
      const shownList = rmFields.slice(0, 8);
      const shown = shownList.join(', ');
      const extra = totalFields > 8 ? ` 외 ${totalFields - shownList.length}개` : '';
      parts.push(`제거된 필드: ${shown}${extra}`);
    }
    const rmNarr = !isWholeMessageRemoved && Array.isArray(scopeRm?.removedNarrativeLines)
      ? scopeRm.removedNarrativeLines
      : [];
    const totalNarr = rmNarr.length > 0 ? Number(scopeRm?.removedNarrativeTotalCount || rmNarr.length) : 0;
    if (rmNarr.length > 0) {
      const shownNarr = rmNarr.slice(0, 6).map(formatNarrativeExcerpt);
      const extraNarr = totalNarr > shownNarr.length ? ` 외 ${totalNarr - shownNarr.length}개` : '';
      parts.push(`제거된 항목: ${shownNarr.join(' | ')}${extraNarr}`);
    }
    if (parts.length > 0) return ` · ${parts.join(' · ')}`;
    return fallbackDetail;
  };

  const makeSyntheticRemovalEntries = (baseEntries) => {
    const activeCandidatesByMsg = new Map();
    const existingRemovedScopesByMsg = new Map();
    for (const e of baseEntries) {
      if (!e || e.isSyntheticRemovalNotice || e.droppedByRefinement) continue;
      if (e.selectedCandidate) {
        let arr = activeCandidatesByMsg.get(e.hunk.messageIndex);
        if (!arr) {
          arr = [];
          activeCandidatesByMsg.set(e.hunk.messageIndex, arr);
        }
        arr.push(e.selectedCandidate);
      }
      if (e.hunk?.changeKind === 'removed' && e.hunk.removedMeta) {
        let rArr = existingRemovedScopesByMsg.get(e.hunk.messageIndex);
        if (!rArr) {
          rArr = [];
          existingRemovedScopesByMsg.set(e.hunk.messageIndex, rArr);
        }
        rArr.push(e.hunk.removedMeta);
        if (Array.isArray(e.hunk.removedMeta.extraScopes)) {
          rArr.push(...e.hunk.removedMeta.extraScopes);
        }
      }
    }
    const isCoveredByExistingRemovedNotice = (msgIndex, scopeRm) => {
      const existing = existingRemovedScopesByMsg.get(msgIndex);
      if (!existing || existing.length === 0) return false;
      const scopeContainer = scopeRm.explicitRootScope ? null : scopeRm.containerInstanceId || null;
      const scopeOwner = scopeRm.ownerDisplayLabel || scopeRm.removedOwners?.[0]?.display || null;
      const scopeOwnerKey = scopeRm.removedOwners?.[0]?.key || (scopeOwner ? scopeOwner.toLowerCase() : null);
      const scopeSpecs = Array.isArray(scopeRm.removedFieldSpecs) ? scopeRm.removedFieldSpecs : [];
      return existing.some((ex) => {
        if (!ex || ex.suppressRemovalNotice) return false;
        const exContainer = ex.explicitRootScope ? null : ex.containerInstanceId || null;
        const exOwner = ex.ownerDisplayLabel || ex.removedOwners?.[0]?.display || null;
        const containerMatches =
          exContainer === scopeContainer ||
          Boolean(scopeContainer && Array.isArray(ex.ancestorContainerIds) && ex.ancestorContainerIds.includes(scopeContainer));
        if (!containerMatches) return false;
        // Deduplicate ONLY when the existing notice deactivated the whole owner/container OR
        // already covers every specific field specification in `scopeRm` (H1-R64, H1-R71).
        const exDeactivatedOwner = Boolean(
          scopeOwnerKey &&
            exOwner === scopeOwner &&
            ex.scopeSnapshot?.ownerCoverage === 'complete' &&
            Array.isArray(ex.scopeSnapshot?.activeOwners) &&
            !ex.scopeSnapshot.activeOwners.includes(scopeOwnerKey)
        );
        if (exDeactivatedOwner) return true;
        if (exContainer !== scopeContainer) return false;
        if (scopeOwner && exOwner !== scopeOwner) return false;
        if (!scopeOwner && exOwner) return false;
        if (scopeSpecs.length === 0) return true;
        if (ex.removedFieldCoverage === 'overflow' || ex.removedFieldCoverage === 'unknown') return true;
        const exSpecs = Array.isArray(ex.removedFieldSpecs) ? ex.removedFieldSpecs : [];
        return scopeSpecs.every((sp) => exSpecs.includes(sp));
      });
    };

    const synth = [];
    for (const entry of baseEntries) {
      if (!entry || entry.isSyntheticRemovalNotice) continue;
      if (entry.selectedCandidate?.level === 'L4_message') continue;
      const hunk = entry.hunk;
      if (!hunk || (hunk.changeKind !== 'modified' && !hunk.isStructuralTransfer) || !hunk.removedMeta) continue;
      const msgCands = activeCandidatesByMsg.get(hunk.messageIndex) || [];
      const allScopes = [
        hunk.removedMeta,
        ...(Array.isArray(hunk.removedMeta.extraScopes) ? hunk.removedMeta.extraScopes : []),
      ];
      const uncoveredScopes = [];
      for (const scopeRm of allScopes) {
        if (!scopeRm || scopeRm.suppressRemovalNotice) continue;
        if (hunk.isStructuralTransfer && isCoveredByExistingRemovedNotice(hunk.messageIndex, scopeRm)) {
          continue;
        }
        // Require positive deletion evidence before emitting a model-visible removal notice so
        // unindexed value-only modifications (`removedFieldCoverage === 'unknown'`) still trigger
        // conservative ledger invalidation without fabricating a deletion claim (H1-R45, H2-R8).
        const hasPositiveDeletionEvidence =
          (scopeRm.removedFieldCoverage !== 'unknown' &&
            ((Array.isArray(scopeRm.removedFieldSpecs) && scopeRm.removedFieldSpecs.length > 0) ||
              scopeRm.removedFieldCoverage === 'overflow')) ||
          (Array.isArray(scopeRm.removedNarrativeLines) && scopeRm.removedNarrativeLines.length > 0);
        if (!hasPositiveDeletionEvidence) continue;
        if (!msgCands.some((cand) => isScopeCoveredByCandidate(scopeRm, cand))) {
          uncoveredScopes.push(scopeRm);
        }
      }
      for (let sIdx = 0; sIdx < uncoveredScopes.length; sIdx++) {
        const { extraScopes: _dropExtra, ...scopeRm } = uncoveredScopes[sIdx];
        const syntheticHunk = {
          ...entry.hunk,
          id: `${entry.hunk.id}:removed_fields_${sIdx}`,
          changeKind: 'removed',
          isWholeMessageRemoved: false,
          removedMeta: scopeRm,
          hints: {
            ...entry.hunk.hints,
            enclosingTag: scopeRm.explicitRootScope
              ? null
              : scopeRm.enclosingTag || entry.hunk.hints?.enclosingTag || null,
            enclosingHeading: scopeRm.explicitRootScope
              ? null
              : scopeRm.enclosingHeading || entry.hunk.hints?.enclosingHeading || null,
            containerInstanceId: scopeRm.explicitRootScope ? null : scopeRm.containerInstanceId || null,
            containerDisplayPath: scopeRm.explicitRootScope ? null : scopeRm.containerDisplayPath || null,
            ownerDisplayLabel: scopeRm.ownerDisplayLabel || null,
            subSectionDisplayLabel: scopeRm.subSectionDisplayLabel || null,
          },
        };
        const label = buildSourceLabel(syntheticHunk, entry.decision);
        const fieldDetail = formatRemovalNoticeDetail(scopeRm, false, ' · 일부 항목 제거됨');
        const blockText = `(이전 컨텍스트에서 제거/비활성화됨: ${label.plainOrigin}${fieldDetail})`;
        synth.push({
          origOrder: entry.origOrder + (sIdx + 1) * 0.001,
          hunk: syntheticHunk,
          decision: entry.decision,
          selectedCandidate: null,
          blockText,
          spanWidth: 0,
          droppedByRefinement: false,
          isSyntheticRemovalNotice: true,
        });
      }
    }
    return synth;
  };

  // Pre-resolve candidate spans and process wider spans first so a smaller hunk contained
  // inside an already-selected block from the same message is never duplicated.
  const baseResolvedEntries = [];
  for (let i = 0; i < diffSummary.hunks.length; i++) {
    const hunk = diffSummary.hunks[i];
    const decision = decisions[i];
    if (!decision || decision.action === 'ignore_keep_frozen') {
      ignoredCount += 1;
      continue;
    }
    let selectedCandidate = null;
    let blockText = '';
    if (hunk.changeKind === 'removed') {
      // When a non-whole-message narrative removal cannot be unambiguously identified by a concise
      // excerpt (e.g. >6 deleted lines or duplicate lines), emit the complete current-state
      // replacement so the model never has to guess which fragments disappeared (H2-R3).
      if (!hunk.isWholeMessageRemoved && hunk.ambiguousNarrativeRemoval && Array.isArray(hunk.candidates) && hunk.candidates.length > 0) {
        const fullCand = hunk.candidates[0];
        if (fullCand?.text) {
          baseResolvedEntries.push({
            origOrder: i,
            hunk: { ...hunk, changeKind: 'modified' },
            decision,
            selectedCandidate: fullCand,
            blockText: fullCand.text,
            spanWidth: fullCand.end - fullCand.start,
            droppedByRefinement: false,
          });
          continue;
        }
      }
      const rmAllScopes = hunk.removedMeta
        ? [
            hunk.removedMeta,
            ...(Array.isArray(hunk.removedMeta.extraScopes) ? hunk.removedMeta.extraScopes : []),
          ]
        : [];
      const activeRmScopes = rmAllScopes.filter((sc) => sc && !sc.suppressRemovalNotice);
      // When every scope of a pure `removed` hunk had all removed fields survive elsewhere in
      // the message (e.g. `-MP: 20` ... `+MP: 21`, H1-R51), suppress the contradictory notice.
      if (rmAllScopes.length > 0 && activeRmScopes.length === 0) {
        continue;
      }
      // Emit independently labelled removal notices per previous container when a single hunk
      // deleted multiple sibling containers (e.g. `<box id="A">` + `<box id="B">`, H1-R50).
      if (activeRmScopes.length > 1) {
        for (let sIdx = 0; sIdx < activeRmScopes.length; sIdx++) {
          const { extraScopes: _dropExtra, ...sc } = activeRmScopes[sIdx];
          const scopedHunk = {
            ...hunk,
            id: `${hunk.id}:scope_${sIdx}`,
            removedMeta: sc,
            hints: {
              ...hunk.hints,
              enclosingTag: sc.explicitRootScope ? null : sc.enclosingTag || null,
              enclosingHeading: sc.explicitRootScope ? null : sc.enclosingHeading || null,
              containerInstanceId: sc.explicitRootScope ? null : sc.containerInstanceId || null,
              containerDisplayPath: sc.explicitRootScope ? null : sc.containerDisplayPath || null,
              ownerDisplayLabel: sc.ownerDisplayLabel || null,
              subSectionDisplayLabel: sc.subSectionDisplayLabel || null,
            },
          };
          const scLabel = buildSourceLabel(scopedHunk, decision);
          const scDetail = formatRemovalNoticeDetail(sc, Boolean(hunk.isWholeMessageRemoved), '');
          const scText = `(이전 컨텍스트에서 제거/비활성화됨: ${scLabel.plainOrigin}${scDetail})`;
          baseResolvedEntries.push({
            origOrder: i + sIdx * 0.001,
            hunk: scopedHunk,
            decision,
            selectedCandidate: null,
            blockText: scText,
            spanWidth: 0,
            droppedByRefinement: false,
          });
        }
        continue;
      }
      const rawSingleScope = activeRmScopes[0] || hunk.removedMeta || null;
      const singleScope = rawSingleScope
        ? (({ extraScopes: _dropExtra, ...rest }) => rest)(rawSingleScope)
        : null;
      const singleHunk = singleScope
        ? {
            ...hunk,
            removedMeta: singleScope,
            hints: {
              ...hunk.hints,
              enclosingTag: singleScope.explicitRootScope
                ? null
                : singleScope.enclosingTag || hunk.hints?.enclosingTag || null,
              enclosingHeading: singleScope.explicitRootScope
                ? null
                : singleScope.enclosingHeading || hunk.hints?.enclosingHeading || null,
              containerInstanceId: singleScope.explicitRootScope
                ? null
                : singleScope.containerInstanceId || hunk.hints?.containerInstanceId || null,
              containerDisplayPath: singleScope.explicitRootScope
                ? null
                : singleScope.containerDisplayPath || hunk.hints?.containerDisplayPath || null,
              ownerDisplayLabel: singleScope.ownerDisplayLabel || null,
              subSectionDisplayLabel: singleScope.subSectionDisplayLabel || null,
            },
          }
        : hunk;
      const label = buildSourceLabel(singleHunk, decision);
      const fieldDetail = formatRemovalNoticeDetail(singleScope, Boolean(hunk.isWholeMessageRemoved), '');
      blockText = `(이전 컨텍스트에서 제거/비활성화됨: ${label.plainOrigin}${fieldDetail})`;
      if (!blockText) continue;
      baseResolvedEntries.push({
        origOrder: i,
        hunk: singleHunk,
        decision,
        selectedCandidate: null,
        blockText,
        spanWidth: 0,
        droppedByRefinement: false,
      });
      continue;
    } else {
      selectedCandidate =
        hunk.ambiguousNarrativeRemoval && hunk.candidates?.[0]?.level === 'L4_message'
          ? hunk.candidates[0]
          : (hunk.candidates || []).find((c) => c.level === decision.boundaryLevel) ||
            (hunk.candidates || [])[0] ||
            null;
      blockText = selectedCandidate ? selectedCandidate.text : String(hunk.afterText || '').trim();
    }
    if (!blockText) continue;
    const spanWidth = selectedCandidate ? selectedCandidate.end - selectedCandidate.start : 0;
    baseResolvedEntries.push({
      origOrder: i,
      hunk,
      decision,
      selectedCandidate,
      blockText,
      spanWidth,
      droppedByRefinement: false,
    });
  }

  const sortResolvedEntries = (list) => {
    list.sort((a, b) => {
      if (a.hunk.messageIndex === b.hunk.messageIndex) {
        return b.spanWidth - a.spanWidth || a.origOrder - b.origOrder;
      }
      return a.origOrder - b.origOrder;
    });
    return list;
  };

  let resolvedEntries = sortResolvedEntries([
    ...baseResolvedEntries,
    ...makeSyntheticRemovalEntries(baseResolvedEntries),
  ]);

  const postPart = partitionOutPost(diffSummary.postMessages, { allowDynamicFreeze: true });
  const keptPostTokens = postPart.keptEstimatedTokens;

  let builtDelta = buildTurnItemsFromResolvedEntries(
    resolvedEntries,
    priorLatestByKey,
    carriedEvictedItems,
    turnLabel,
    priorActiveByContentHash,
    tailBaselineRefs,
    disappearingScopePrefixesThisTurn
  );

  // ============================================================================
  // Step 10.5 — Call #3: Conditional Adaptive Tail Refinement (NEVER drops memory_summary)
  // ============================================================================
  let refinedTightenedCount = 0;
  let refinedDroppedCount = 0;

  if (
    settings?.adaptiveTailRefinement !== false &&
    typeof evaluateTailRefinementFn === 'function' &&
    hasUsableProviderConfig(settings, apiKey) &&
    jevCallsUsed < maxJevCalls &&
    (builtDelta.deltaTokens >= 900 ||
      (builtDelta.deltaTokens + keptPostTokens > 1800 && builtDelta.deltaTokens >= 400))
  ) {
    const refineCandidates = [];
    for (const entryIdx of builtDelta.activeEntryIndices) {
      const entry = resolvedEntries[entryIdx];
      if (!entry || entry.isSyntheticRemovalNotice || entry.hunk.changeKind === 'removed') continue;
      const isMemory = entry.decision.sourceCategory === 'memory_summary';
      const minimalCand = findSmallestStrictCandidate(entry.hunk, entry.selectedCandidate);
      // Long-term memory entries without a smaller valid candidate are NEVER sent to Call #3.
      if (isMemory && !minimalCand) continue;
      refineCandidates.push({
        entryId: entryIdx,
        hunkId: entry.hunk.id,
        sourceCategory: entry.decision.sourceCategory,
        positionLabel: entry.hunk.hints?.positionLabel || null,
        selectedLevel: entry.selectedCandidate?.level || null,
        selectedText: entry.blockText,
        selectedTokens: estimateTokens(entry.blockText),
        minimalCandidate: minimalCand,
        minimalLevel: minimalCand?.level || null,
        minimalText: minimalCand?.text || null,
        minimalTokens: minimalCand ? estimateTokens(minimalCand.text) : 0,
      });
    }

    if (refineCandidates.length >= 2) {
      if (isAborted()) {
        return makeAbortedResult(jevTracker);
      }
      const refRes = await evaluateTailRefinementFn({
        candidates: refineCandidates,
        tailContext: {
          preliminaryDeltaTokens: builtDelta.deltaTokens,
          keptPostTokens,
        },
        apiKey,
        settings,
      });
      jevCallsUsed += Number.isFinite(Number(refRes?.callCount))
        ? Number(refRes.callCount)
        : 1;
      recordJevStage(jevTracker, 'tail_refinement', refRes, { fatal: false });
      if (isAborted()) {
        return makeAbortedResult(jevTracker);
      }

      if (refRes && refRes.ok && Array.isArray(refRes.decisions)) {
        const candByEntryId = new Map(refineCandidates.map((c) => [c.entryId, c]));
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
            entry.decision.sourceCategory !== 'memory_summary'
          ) {
            entry.droppedByRefinement = true;
            ignoredCount += 1;
            refinedDroppedCount += 1;
            changedAny = true;
          }
        }
        if (changedAny) {
          resolvedEntries = sortResolvedEntries([
            ...baseResolvedEntries,
            ...makeSyntheticRemovalEntries(baseResolvedEntries),
          ]);
          builtDelta = buildTurnItemsFromResolvedEntries(
            resolvedEntries,
            priorLatestByKey,
            carriedEvictedItems,
            turnLabel,
            priorActiveByContentHash,
            tailBaselineRefs,
            disappearingScopePrefixesThisTurn
          );
        }
      }
    }
  }

  const { turnItems, deltaText, deltaTokens } = builtDelta;
  const finalizedJev = finalizeJevTracker(jevTracker);

  // Check if adding this delta would cross the break-even token ceiling right now (including first delta, M1).
  if (
    deltaText &&
    nextLedger.totalDeltaTokens + deltaTokens > (settings?.maxDeltaTokens ?? 16000)
  ) {
    const fresh = finalizeFreshBaseline(
      buildResetState(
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
        activeTailPlan,
        insertPosition
      )
    );
    const freshTailKinds = countTailSlotKinds(fresh.frozenTailSlots);
    return {
      outcome: 'auto_rebase',
      reason: 'delta_tokens_limit_projected',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: finalizedJev,
      diag: {
        ...buildDiag(diffSummary, postPart, slidingPinnedTurns.length, 0, fresh.lorebookPool),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        ...(fresh.sealedTailSystemCount > 0 ? { sealedTailSystem: fresh.sealedTailSystemCount } : {}),
        topSystemChars: fresh.topSystemChars || 0,
        hoistedTailSlots: freshTailKinds.hoistedTailSlots,
        frozenMemorySlots: freshTailKinds.frozenMemorySlots,
      },
    };
  }

  const poolRes = evaluateActiveLorebookPool();
  if (poolRes.poolLimitExceeded) {
    return runLorebookPoolLimitRebase({
      blueprintOverride: nextBlueprint,
      diffSum: diffSummary,
      extraPostPart: postPart,
      pinnedCount: slidingPinnedTurns.length,
    });
  }

  let nextFrozenPrefix;
  let nextDeferredTail = [];
  let nextActiveLorebookMsg = null;
  let prefixCheck;
  let relocatedSealedTailCount = 0;

  if (isSlidingWindow) {
    const assembled = assembleSlidingWindowPrefix({
      basePreChat: workingFrozenPreChat,
      currChatMessages: currZone.chatMessages,
      chatStartOffset: currZone.preChatMessages.length,
      currChatPart,
      chatMessageIds,
      chatMeta,
      prevChatMeta: prevRescuedChatMeta,
      pinnedTurns: slidingPinnedTurns,
      anchoredTurns: slidingAnchoredTurns,
      currentActiveUserId: activeUser.id,
      currentDeltaText: deltaText,
      insertPosition,
      frozenTailSlots: activeFrozenTailSlots,
      pinnedPoolMessages: collectPinnedLorebookPoolMessages(
        poolRes.nextPool,
        workingFrozenPreChat
      ),
      hoistToTop,
      excludeDynamicNegOffsets: postPart.newlyDynamicNegOffsets,
      extraDynamicAppended: postPart.dynamicAppendedMessages,
      cloneLedger: false,
    });
    relocatedSealedTailCount = assembled.sealedCount;
    const splitSliding = splitSlidingPrefixForActiveLorebook({
      slidingMessages: assembled.messages,
      basePreChatLen: workingFrozenPreChat.length,
      extraDynamicCount: postPart.dynamicAppendedMessages.length,
      activeLorebookMsg: poolRes.activeLorebookMsg,
      insertPosition,
      hasShiftedPostSuffix: detectedShiftedPostCount > 0,
    });
    nextFrozenPrefix = splitSliding.nextFrozenPrefix;
    nextDeferredTail = splitSliding.deferredTailMessages;
    nextActiveLorebookMsg = splitSliding.activeLorebookMsg;
    prefixCheck = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
  } else {
    const tiered = assembleTieredNonSlidingTurn({
      workingFrozenSentPrefix,
      workingDeferredTail,
      baseNewTailMessages: diffSummary.newTailMessages,
      deltaText,
      newlyPooledMsg: poolRes.newlyPooledMsg,
      activeLorebookMsg: poolRes.activeLorebookMsg,
      dynamicAppendedMessages: postPart.dynamicAppendedMessages,
      insertPosition,
      hasShiftedPostSuffix: detectedShiftedPostCount > 0,
      hoistToTop,
    });
    relocatedSealedTailCount = tiered.sealedCount;
    nextFrozenPrefix = tiered.nextFrozenPrefix;
    nextDeferredTail = tiered.deferredTailMessages;
    nextActiveLorebookMsg = tiered.activeLorebookMsg;
    prefixCheck = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
  }

  const outMessages = buildTieredOutgoingMessages({
    frozenSentPrefix: nextFrozenPrefix,
    activeLorebookMsg: nextActiveLorebookMsg,
    deferredTailMessages: nextDeferredTail,
    keptPostMessages: postPart.keptPostMessages,
  });

  // Build deduplicated turn-level `scopeSnapshots` and `invalidatedKeys` across ALL diff hunks
  // (including deleted owners/fields/messages and ignored hunks) so structural consistency stays
  // independent of Jev action choices and avoids repeating active-owner arrays on every item (H1-R29, H1-R30).
  const turnScopeSnapshots = {};
  const turnInvalidatedKeySet = new Set();
  const turnInvalidatedSelfOnlyKeySet = new Set();
  const turnWholeScopeInvalidatedSet = new Set();
  const mergeScopeSnap = (scopeContainer, snap) => {
    if (!scopeContainer || !snap) return;
    let cur = turnScopeSnapshots[scopeContainer];
    if (!cur) {
      cur = {
        ownerCoverage: snap.ownerCoverage || 'unknown',
        ...(snap.ownerCoverage === 'complete' && Array.isArray(snap.activeOwners)
          ? { activeOwners: snap.activeOwners }
          : {}),
      };
      turnScopeSnapshots[scopeContainer] = cur;
    } else if (snap.ownerCoverage === 'unknown' || snap.ownerCoverage === 'overflow') {
      if (cur.ownerCoverage !== 'unknown') {
        cur.ownerCoverage = snap.ownerCoverage;
        delete cur.activeOwners;
      }
    }
    const mergeSub = (ow, cov, list) => {
      if (!ow || !cov) return;
      if (!cur.subScopesByOwner) cur.subScopesByOwner = {};
      const prevSub = cur.subScopesByOwner[ow];
      if (!prevSub) {
        cur.subScopesByOwner[ow] = {
          coverage: cov,
          ...(cov === 'complete' && Array.isArray(list) ? { activeSubScopes: list } : {}),
        };
      } else if (cov === 'unknown' || cov === 'overflow') {
        if (prevSub.coverage !== 'unknown') {
          prevSub.coverage = cov;
          delete prevSub.activeSubScopes;
        }
      }
    };
    if (snap.ownerLabel && snap.subScopeCoverage) {
      mergeSub(snap.ownerLabel, snap.subScopeCoverage, snap.activeOwnerSubScopes);
    }
    if (snap.subScopesByOwner && typeof snap.subScopesByOwner === 'object') {
      for (const [ow, subObj] of Object.entries(snap.subScopesByOwner)) {
        if (subObj) mergeSub(ow, subObj.coverage, subObj.activeSubScopes);
      }
    }
  };

  for (let i = 0; i < diffSummary.hunks.length; i++) {
    const hunk = diffSummary.hunks[i];
    if (!hunk) continue;
    const stableMsgId =
      hunk.stableMessageId ||
      (hunk.isFrozenTailSlot ? `slot${Math.abs(hunk.messageIndex)}` : `idx${hunk.messageIndex}`);
    const baseScope = `msg:${hunk.role}:${stableMsgId}`;
    const wholeMessageKey = `${baseScope}:__msg__`;
    const lore = hunk.hints?.matchedLorebook || '';
    const resolveScopeContainer = (instId, { explicitRootScope = false } = {}) => {
      const structAnchor =
        explicitRootScope && !instId
          ? ''
          : instId || hunk.hints?.enclosingTag || hunk.hints?.enclosingHeading || '';
      const containerAnchor =
        lore && structAnchor
          ? lore === structAnchor
            ? structAnchor
            : `lore:${encodeFieldToken(lore)}:${structAnchor}`
          : lore || structAnchor;
      return containerAnchor ? `${baseScope}:${containerAnchor}` : wholeMessageKey;
    };
    const recordRemovedMetaInvalidation = (rm) => {
      if (!rm) return;
      const scopes = [rm, ...(Array.isArray(rm.extraScopes) ? rm.extraScopes : [])];
      for (const scopeRm of scopes) {
        if (!scopeRm) continue;
        const explicitRootScope = Boolean(scopeRm.explicitRootScope && !scopeRm.containerInstanceId);
        const sc = resolveScopeContainer(scopeRm.containerInstanceId, { explicitRootScope });
        const structAnchor = explicitRootScope
          ? ''
          : scopeRm.containerInstanceId || hunk.hints?.enclosingTag || hunk.hints?.enclosingHeading || '';
        const invalidateAncestors = () => {
          if (Array.isArray(scopeRm.ancestorContainerIds)) {
            for (const ancId of scopeRm.ancestorContainerIds) {
              if (!ancId) continue;
              turnInvalidatedSelfOnlyKeySet.add(`${baseScope}:${ancId}`);
              if (lore && lore !== ancId) {
                turnInvalidatedSelfOnlyKeySet.add(`${baseScope}:lore:${encodeFieldToken(lore)}:${ancId}`);
              }
            }
          }
          turnInvalidatedSelfOnlyKeySet.add(wholeMessageKey);
        };
        if (scopeRm.scopeSnapshot) {
          mergeScopeSnap(sc, scopeRm.scopeSnapshot);
        }
        if (scopeRm.removedFieldCoverage === 'overflow' || scopeRm.removedFieldCoverage === 'unknown') {
          // Conservative container-wide invalidation when >64 removed fields overflowed, container
          // exceeded index limits, or a compact shifted hunk dropped lines — while ALWAYS also
          // invalidating enclosing ancestor containers so nested L3/L4 refs never survive (H1-R35, H1-R42).
          turnInvalidatedKeySet.add(sc);
          if (lore && structAnchor && lore !== structAnchor) {
            turnInvalidatedKeySet.add(`${baseScope}:${structAnchor}`);
          }
          if (explicitRootScope && lore) {
            turnInvalidatedKeySet.add(wholeMessageKey);
          }
          invalidateAncestors();
          continue;
        }
        if (Array.isArray(scopeRm.removedFieldSpecs) && scopeRm.removedFieldSpecs.length > 0) {
          const scopePrefix = sc === wholeMessageKey ? baseScope : sc;
          for (const spec of scopeRm.removedFieldSpecs) {
            turnInvalidatedKeySet.add(`${scopePrefix}:${spec}`);
            if (lore && structAnchor && lore !== structAnchor) {
              turnInvalidatedKeySet.add(`${baseScope}:${structAnchor}:${spec}`);
            }
            if (explicitRootScope && lore) {
              turnInvalidatedKeySet.add(`${baseScope}:${spec}`);
            }
          }
        }
        if (
          hunk.changeKind === 'removed' ||
          (Array.isArray(scopeRm.removedFieldSpecs) && scopeRm.removedFieldSpecs.length > 0)
        ) {
          turnInvalidatedSelfOnlyKeySet.add(sc);
          if (lore && structAnchor && lore !== structAnchor) {
            turnInvalidatedSelfOnlyKeySet.add(`${baseScope}:${structAnchor}`);
          }
          invalidateAncestors();
        }
      }
    };

    if (hunk.changeKind === 'removed') {
      if (hunk.isWholeMessageRemoved) {
        turnInvalidatedKeySet.add(wholeMessageKey);
        turnWholeScopeInvalidatedSet.add(baseScope);
        continue;
      }
      recordRemovedMetaInvalidation(hunk.removedMeta);
      continue;
    }

    if (hunk.removedMeta) {
      recordRemovedMetaInvalidation(hunk.removedMeta);
    }

    const subCand =
      (hunk.candidates || []).find((c) => c && c.scopeSnapshot && c.level === 'L0_line') ||
      (hunk.candidates || []).find((c) => c && c.scopeSnapshot) ||
      null;
    if (subCand?.scopeSnapshot) {
      const sc = resolveScopeContainer(subCand.scopeSnapshot.containerInstanceId || subCand.containerInstanceId);
      mergeScopeSnap(sc, subCand.scopeSnapshot);
    }
  }

  const hasScopeSnapshots = Object.keys(turnScopeSnapshots).length > 0;
  const turnInvalidatedKeys = turnInvalidatedKeySet.size > 0 ? [...turnInvalidatedKeySet] : null;
  const turnInvalidatedSelfOnlyKeys =
    turnInvalidatedSelfOnlyKeySet.size > 0 ? [...turnInvalidatedSelfOnlyKeySet] : null;
  const turnWholeScopeInvalidated =
    turnWholeScopeInvalidatedSet.size > 0 ? [...turnWholeScopeInvalidatedSet] : null;

  const anchorWindowEnd = rawList.length - currZone.postMessages.length;
  const anchorWindowStart =
    !isSlidingWindow && nextChatWindowStartIdx > currZone.preChatMessages.length
      ? nextChatWindowStartIdx
      : currZone.preChatMessages.length;
  const anchorWindowChatSlice =
    anchorWindowStart > currZone.preChatMessages.length
      ? rawList.slice(anchorWindowStart, anchorWindowEnd)
      : currZone.chatMessages;
  const anchorWindowChatPart = slicePartitionForChatRange(
    currZone.part,
    anchorWindowStart,
    anchorWindowEnd
  );
  const anchorSameIdOrdinal = computeAnchorSameIdOrdinal(
    anchorWindowChatSlice,
    anchorWindowStart,
    activeUser.id,
    chatMessageIds,
    chatMeta,
    anchorWindowChatPart
  );

  if (
    deltaText ||
    hasScopeSnapshots ||
    turnInvalidatedKeys ||
    turnInvalidatedSelfOnlyKeys ||
    turnWholeScopeInvalidated
  ) {
    nextLedger.turns.push({
      id: activeUser.id,
      ...(Number.isInteger(anchorSameIdOrdinal) ? { anchorSameIdOrdinal } : {}),
      label: turnLabel,
      messageHash: activeUser.messageHash,
      text: deltaText || '',
      tokens: deltaText ? deltaTokens : 0,
      items: deltaText ? turnItems : [],
      ...(hasScopeSnapshots ? { scopeSnapshots: turnScopeSnapshots } : {}),
      ...(turnInvalidatedKeys ? { invalidatedKeys: turnInvalidatedKeys } : {}),
      ...(turnInvalidatedSelfOnlyKeys ? { invalidatedSelfOnlyKeys: turnInvalidatedSelfOnlyKeys } : {}),
      ...(turnWholeScopeInvalidated ? { wholeMessageInvalidatedScopes: turnWholeScopeInvalidated } : {}),
      pinnedToPrefix: false,
    });
    if (deltaText) nextLedger.totalDeltaTokens += deltaTokens;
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

  return {
    outcome: relocatedCount > 0 || refCount > 0 ? 'relocated' : 'frozen_noise_ignored',
    reason,
    messages: outMessages,
    nextScopeState: {
      ...workingPrev,
      frozenPreChat: workingFrozenPreChat,
      frozenSentPrefix: nextFrozenPrefix,
      tailOptimizationEnabled: tailOptEnabled,
      dynamicLorebookIsolation: dynamicLorebookEnabled,
      lorebookPoolEnabled,
      insertPosition,
      tailPlan: activeTailPlan,
      frozenTailSlots: activeFrozenTailSlots,
      topSystemChars: workingTopSystemChars,
      detectedPostCount: detectedShiftedPostCount,
      lastRawMessages: cloneMessages(rawList),
      lastRawHash: currRawHash,
      lastPostMessages: postPart.keptPostMessages,
      lastActiveLorebookMsg: nextActiveLorebookMsg,
      lastDeferredTailMessages: nextDeferredTail,
      lorebookPool: poolRes.nextPool,
      lastActiveUserId: activeUser.id,
      lastActiveUserHash: activeUser.messageHash,
      lastStoreMessageCount: currStoreCount,
      lastChatWindowStartIdx: nextChatWindowStartIdx,
      bakedChatTurns: nextBakedChatTurns,
      lastRescuedChatMeta: currSavedRescuedMeta,
      historicalRescuedAnchors: currHistoricalRescuedAnchors,
      lastRequestAtMs: nowMs,
      beforeLastTurn: snapshotBeforeThisTurn,
      turnHistory: threeTurnProfile.nextTurnHistory,
      blueprint: nextBlueprint,
      ledger: nextLedger,
    },
    prefixPreserved: prefixCheck.preserved,
    jevResult: finalizedJev,
    diag: buildDiag(
      diffSummary,
      postPart,
      slidingPinnedTurns.length,
      relocatedSealedTailCount,
      poolRes.nextPool,
      poolRes
    ),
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
      jevEvaluatedCount: hunksNeedingJev.length,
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
