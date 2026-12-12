import {
  DEFAULT_SETTINGS,
  LEDGER_VERSION,
  DELTA_TAGS,
  SOURCE_CATEGORY_LABELS,
  estimateTokens,
  hashText,
} from './config.js';
import {
  DELTA_MSG_NAME,
  cloneMessage,
  cloneMessages,
  messageFingerprint,
  rawMessagesHash,
  isDeltaMessage,
  getTurnMessageId,
  findActiveTurn,
  detectContinueRequest,
  detectShiftedPostSuffix,
  validateDetectedPostCount,
  promotePreChatMessages,
  detectReroll,
  detectRewrittenHistory,
} from './scope.js';
import {
  extractPrefixZone,
  checkFastPath,
  extractPrefixDiff,
  findCommonPrefix,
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
        if (item.mode !== 'ref') availableLabels.add(item.contentLabel);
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
function buildSourceLabel(hunk, decision) {
  const catLabel = SOURCE_CATEGORY_LABELS[decision.sourceCategory] || SOURCE_CATEGORY_LABELS.other_dynamic;
  const mdParts = [];
  const plainParts = [];
  if (hunk.hints?.matchedLorebook) {
    mdParts.push(`\`${hunk.hints.matchedLorebook}\``);
    plainParts.push(hunk.hints.matchedLorebook);
  }
  if (hunk.hints?.enclosingTag) {
    mdParts.push(`\`<${hunk.hints.enclosingTag}>\``);
    plainParts.push(`<${hunk.hints.enclosingTag}>`);
  } else if (hunk.hints?.enclosingHeading) {
    mdParts.push(`\`${hunk.hints.enclosingHeading}\``);
    plainParts.push(hunk.hints.enclosingHeading);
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

/**
 * Build a stable ledger key for a relocated block so future updates to the same block
 * produce `update` + `replaces` instead of duplicates.
 */
function buildBlockKey(hunk, decision, selectedCandidate) {
  const tag = selectedCandidate?.enclosingTag || hunk.hints?.enclosingTag || '';
  const heading = selectedCandidate?.enclosingHeading || hunk.hints?.enclosingHeading || '';
  const lore = hunk.hints?.matchedLorebook || '';
  const anchor = lore || tag || heading || hunk.hints?.stableKeySeed || hunk.id;
  return `${decision.sourceCategory}:${hunk.role}:${hunk.messageIndex}:${anchor}`;
}

/**
 * Format the structured XML + Markdown tail block for the current turn's relocated items.
 */
export function formatDeltaMarkdown(turnLabel, items) {
  const activeItems = items.filter((it) => it.mode !== 'ref');
  const refItems = items.filter((it) => it.mode === 'ref');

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
    const refs = refItems.map((r) => `\`${r.contentLabel}\` (${r.shortLabel})`).join(', ');
    lines.push('');
    lines.push(`<${DELTA_TAGS.retained}>`);
    lines.push(`Still active from earlier updates without change (do not discard): ${refs}`);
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
 * Partition ledger turns into surviving vs evicted (slid out of maxContext window),
 * collecting the latest non-superseded active delta items from evicted turns so they can
 * be carried forward into the current turn without losing state or breaking frozenPreChat.
 */
function pruneEvictedLedgerTurns(ledger, activeTurnIds) {
  const turns = Array.isArray(ledger?.turns) ? ledger.turns : [];
  const survivingTurns = [];
  const evictedTurns = [];

  for (const t of turns) {
    if (t && t.id && activeTurnIds.has(t.id)) {
      survivingTurns.push(t);
    } else if (t) {
      evictedTurns.push(t);
    }
  }

  const survivingKeys = new Set();
  const survivingLabels = new Set();
  for (const t of survivingTurns) {
    for (const item of t.items || []) {
      if (item.mode !== 'ref') {
        survivingKeys.add(item.key);
        survivingLabels.add(item.contentLabel);
      }
    }
  }

  let hasDanglingSurvivingRef = false;
  for (const t of survivingTurns) {
    for (const item of t.items || []) {
      // Only `ref` entries omit body text and genuinely depend on an evicted turn's content.
      // `update` entries already carry the complete latest text verbatim, so evicting a
      // previously superseded older turn in a sliding window leaves zero missing context.
      if (item.mode === 'ref' && !survivingLabels.has(item.contentLabel)) {
        hasDanglingSurvivingRef = true;
      }
    }
  }

  // Keep latest non-ref item per key among evicted turns that isn't already updated in survivingTurns.
  const latestEvictedByKey = new Map();
  for (const t of evictedTurns) {
    for (const item of t.items || []) {
      if (item.mode !== 'ref' && item.text && !survivingKeys.has(item.key)) {
        latestEvictedByKey.set(item.key, item);
      }
    }
  }

  const survivingDeltaTokens = survivingTurns.reduce((sum, t) => sum + (Number(t.tokens) || 0), 0);
  return {
    survivingTurns,
    evictedTurns,
    carriedItems: [...latestEvictedByKey.values()],
    hasDanglingSurvivingRef,
    survivingDeltaTokens,
  };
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
  settings,
  postCountOverride = null,
  nowMs = Date.now(),
}) {
  if (!prevScopeState || !prevScopeState.ledger || !Array.isArray(prevScopeState.frozenSentPrefix)) {
    return { shouldReset: true, reason: 'no_baseline' };
  }

  const ledger = prevScopeState.ledger;
  const currZone = extractPrefixZone(currRawMessages, chatMessageIds, null, null, postCountOverride);
  const frozenPreChat = getFrozenPreChat(prevScopeState, chatMessageIds);

  // Genuine mid-chat deletion or chat clear always triggers reset.
  if (rewrittenHistory && (rewrittenHistory.midDeletedCount > 0 || rewrittenHistory.chatCleared)) {
    return { shouldReset: true, reason: 'past_chat_deleted' };
  }

  const isSlidingWindow = Boolean(
    rewrittenHistory &&
      rewrittenHistory.frontTrimmedCount > 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      frozenPreChat.length > 0
  );

  const activeTurnIds = new Set(
    currZone.part.chatIndices.map((idx) => getTurnMessageId(currRawMessages[idx], idx))
  );

  // 1. Context window shift / ledger integrity check
  const isBaselineShiftedSuffixTransition =
    Number.isInteger(postCountOverride) && postCountOverride > 0 && ledger.turns.length === 0;
  if (!isSlidingWindow) {
    if (
      !isBaselineShiftedSuffixTransition &&
      ledger.firstChatId &&
      currZone.part.firstChatId &&
      ledger.firstChatId !== currZone.part.firstChatId
    ) {
      return { shouldReset: true, reason: 'context_window_shifted' };
    }
    const integrity = validateLedgerIntegrity(ledger, activeTurnIds);
    if (!integrity.valid) {
      return { shouldReset: true, reason: integrity.reason };
    }
  } else {
    // In maxContext sliding-window mode, keep frozenPreChat intact unless a surviving turn has dangling refs.
    const pruned = pruneEvictedLedgerTurns(ledger, activeTurnIds);
    if (pruned.hasDanglingSurvivingRef) {
      return { shouldReset: true, reason: 'ledger_ref_evicted' };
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
  const maxDeltaTokens = settings?.maxDeltaTokens ?? 16000;
  if (ledger.totalDeltaTokens >= maxDeltaTokens && ledger.turns.length > 0) {
    return { shouldReset: true, reason: 'delta_tokens_limit' };
  }

  const maxFrozenTurns = settings?.maxFrozenTurns ?? 12;
  if (ledger.frozenTurnCount >= maxFrozenTurns && ledger.turns.length > 0) {
    return { shouldReset: true, reason: 'frozen_turns_limit' };
  }

  // 4. Prefix change ratio exceeded threshold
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
 * Reassemble the sliding chat tail (after frozenPreChat) by re-attaching surviving ledger deltas
 * at their anchored user turns and placing the current turn's delta according to `insertPosition`.
 */
function assembleSlidingChatWithDeltas(
  currChatMessages,
  chatStartOffset,
  survivingTurns,
  activeUserId,
  currentDeltaText,
  insertPosition
) {
  const deltaByTurnId = new Map();
  for (const t of survivingTurns) {
    if (t && t.id && t.text) {
      deltaByTurnId.set(t.id, t.text);
    }
  }
  if (activeUserId && currentDeltaText) {
    deltaByTurnId.set(activeUserId, currentDeltaText);
  }

  const out = [];
  for (let i = 0; i < currChatMessages.length; i++) {
    const msg = cloneMessage(currChatMessages[i]);
    const id = getTurnMessageId(msg, chatStartOffset + i);
    const deltaText = deltaByTurnId.get(id);

    if (!deltaText) {
      out.push(msg);
      continue;
    }

    const deltaMsg = {
      role: 'user',
      name: DELTA_MSG_NAME,
      content: deltaText,
    };

    if (insertPosition === 'append_last_user' && msg.role === 'user') {
      out.push({ ...msg, content: `${msg.content || ''}\n\n${deltaText}` });
    } else if (insertPosition === 'after_last_user' || msg.role === 'assistant') {
      out.push(msg, deltaMsg);
    } else {
      out.push(deltaMsg, msg);
    }
  }

  // If currentDeltaText wasn't anchored (no matching turn ID), append safely at end.
  if (currentDeltaText && (!activeUserId || !currChatMessages.some((m, i) => getTurnMessageId(m, chatStartOffset + i) === activeUserId))) {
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
  'promotion_mode_changed',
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

function assembleBaselineMessages(state) {
  return [
    ...cloneMessages(state?.frozenSentPrefix || []),
    ...cloneMessages(state?.lastPostMessages || []),
  ];
}

/**
 * Build a fresh Epoch 0 baseline state from current raw messages.
 * Optionally preserves a learned caching blueprint and rolling 3-turn history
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
  hoistToTop = DEFAULT_SETTINGS.hoistSystemPreChat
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
  const frozenPreChat = promoted.messages;
  const frozenSentPrefix = [...cloneMessages(frozenPreChat), ...cloneMessages(zone.chatMessages)];
  const staticHash = hashText(frozenPreChat.map(messageFingerprint).join('|'));
  const epochId = createEpochId(nowMs);
  const baseHistory = Array.isArray(prevTurnHistory) ? prevTurnHistory : [];
  const entry = createTurnHistoryEntry({
    currRawMessages,
    chatMessageIds,
    diffSummary: null,
    slidingWindow: false,
    postCountOverride: postOverride,
    turnSeq: nextTurnSeq(baseHistory),
    nowMs,
  });
  const blueprint = preservedBlueprint
    ? { ...JSON.parse(JSON.stringify(preservedBlueprint)), epochId }
    : createEmptyBlueprint(epochId);

  return {
    scopeKey,
    epochId,
    frozenPreChat,
    frozenSentPrefix,
    preChatPromotionMode: promotionMode,
    hoistSystemPreChat: effectiveHoist,
    promotedSystemCount: promoted.promotedCount,
    hoistedSystemCount: promoted.hoistedCount,
    topSystemChars: promoted.topSystemChars,
    detectedPostCount: postOverride || 0,
    lastRawMessages: cloneMessages(currRawMessages),
    lastRawHash: rawMessagesHash(currRawMessages),
    lastPostMessages: cloneMessages(zone.postMessages),
    lastActiveUserId: activeTurn?.id || null,
    lastActiveUserHash: activeTurn?.messageHash || null,
    lastStoreMessageCount: Number(chatMeta?.storeMessageCount || 0),
    lastRequestAtMs: nowMs,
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
  hoistToTop = DEFAULT_SETTINGS.hoistSystemPreChat
) {
  const keepBlueprint = ROUTINE_RESET_REASONS.has(reason) && Boolean(blueprintOverride || prevState?.blueprint);
  let carriedPostCount = 0;
  if (keepBlueprint) {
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
    hoistToTop
  );
}

/**
 * Main end-to-end turn processor.
 * Coordinates:
 * - First request / blank protection
 * - Reroll (Regenerate) deduplication & rollback
 * - Continue transient handling
 * - Fast Path (0ms, 0 Jev calls) — both growing chat & sliding-window preChat
 * - 3-Turn Volatility Profile + Jev Caching Blueprint learning & 0-call reuse
 * - Hierarchical Diff + Jev 1-pass Decisions
 * - Frozen Prefix byte-exact preservation + Ledger (full/update/ref/replaces) + Auto Epoch Reset
 * - Sliding-window preChat freezing & active delta carry-forward
 * - Fail-Open pass-through on any Jev error/timeout
 */
export async function processRequestTurn({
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

  const promotionMode = resolvePromotionMode(settings);
  const hoistToTop = promotionMode !== 'off' && resolveHoistToTop(settings);
  const currRawHash = rawMessagesHash(rawList);
  const activeUser = findActiveTurn(rawList, chatMessageIds, chatMeta);
  const storeChatIdsCount = chatMeta?.allChatIds ? chatMeta.allChatIds.size : liveChatMessageIds ? liveChatMessageIds.size : 0;
  const currStoreCount = Number(chatMeta?.storeMessageCount || storeChatIdsCount || 0);
  const prevStoreCount = Number(prevScopeState?.lastStoreMessageCount || 0);

  // 1. First request protection (no previous baseline or no chat turn yet)
  if (!prevScopeState || !Array.isArray(prevScopeState.lastRawMessages) || !activeUser) {
    const fresh = buildBaselineState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      null,
      [],
      chatMeta,
      0,
      promotionMode,
      hoistToTop
    );
    return {
      outcome: 'baseline_created',
      reason: prevScopeState ? 'first_request_blank' : 'no_previous_baseline',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: null,
      diag: {
        totalMsgs: rawList.length,
        preChatCount: fresh.frozenPreChat.length,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
      },
    };
  }

  // 1.5. Role-promotion or top-hoisting setting changed (or upgraded from an older snapshot):
  //      perform a clean routine rebase preserving the learned blueprint and shifted post count
  //      so the new `systemInstruction` cache warms immediately on this request.
  const prevPromotionMode = prevScopeState.preChatPromotionMode || 'off';
  const prevHoistToTop = Boolean(prevScopeState.hoistSystemPreChat);
  if (prevPromotionMode !== promotionMode || prevHoistToTop !== hoistToTop) {
    const fresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'promotion_mode_changed',
      prevScopeState,
      null,
      chatMeta,
      prevScopeState.detectedPostCount || 0,
      promotionMode,
      hoistToTop
    );
    return {
      outcome: 'auto_rebase',
      reason: 'promotion_mode_changed',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: null,
      diag: {
        totalMsgs: rawList.length,
        preChatCount: fresh.frozenPreChat.length,
        storeChatIds: storeChatIdsCount,
        activeIdKind: describeIdKind(activeUser?.id),
        activeRole: activeUser?.role || null,
        shiftedPost: fresh.detectedPostCount || 0,
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
      },
    };
  }

  // 2. Identical raw retry / exact reroll -> return exact same transformed output, 0 Jev calls
  if (prevScopeState.lastRawHash && prevScopeState.lastRawHash === currRawHash) {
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

  // 3. Continue request detection -> transient pass keeping frozen prefix intact, zero ledger mutation
  const isContinue = detectContinueRequest(rawList, prevScopeState.lastRawMessages, chatMessageIds, chatMeta);
  if (isContinue) {
    const contHistory = detectRewrittenHistory(
      prevScopeState.lastRawMessages,
      rawList,
      chatMessageIds,
      { liveChatMessageIds, chatMeta }
    );
    const contPostCount = validateDetectedPostCount(
      prevScopeState.lastRawMessages,
      rawList,
      prevScopeState.detectedPostCount || 0,
      chatMessageIds
    );
    const fast = checkFastPath(
      prevScopeState.lastRawMessages,
      rawList,
      chatMessageIds,
      contHistory,
      contPostCount || null
    );
    if (fast.isFastPath) {
      let basePrefix = fast.slidingWindow
        ? cloneMessages(getFrozenPreChat(prevScopeState, chatMessageIds))
        : cloneMessages(prevScopeState.frozenSentPrefix);
      if (
        fast.slidingWindow &&
        contHistory.firstTrimmedPrevIdx > basePrefix.length &&
        Array.isArray(prevScopeState.frozenSentPrefix) &&
        prevScopeState.frozenSentPrefix.length >= contHistory.firstTrimmedPrevIdx
      ) {
        const cand = prevScopeState.frozenSentPrefix.slice(0, contHistory.firstTrimmedPrevIdx);
        if (!cand.some(isDeltaMessage)) basePrefix = cloneMessages(cand);
      }
      const out = [
        ...basePrefix,
        ...cloneMessages(fast.newTailMessages),
        ...cloneMessages(fast.postMessages),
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
  }

  // 4. Reroll detection (same active turn ID with no new turn / DB growth / window advance)
  let workingPrev = prevScopeState;
  const reroll = detectReroll(rawList, prevScopeState, chatMessageIds, chatMeta);
  if (reroll.isReroll) {
    if (!prevScopeState.beforeLastTurn) {
      const fresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        null,
        [],
        chatMeta,
        0,
        promotionMode,
        hoistToTop
      );
      return {
        outcome: 'baseline_created',
        reason: 'baseline_turn_rerolled',
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: null,
        diag: {
          totalMsgs: rawList.length,
          preChatCount: fresh.frozenPreChat.length,
          storeChatIds: storeChatIdsCount,
          prevStoreChatIds: prevStoreCount,
          activeIdKind: describeIdKind(activeUser?.id),
          activeRole: activeUser?.role || null,
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          topSystemChars: fresh.topSystemChars || 0,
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

  // Detect history relationship (normal growth vs maxContext/split-range sliding trim vs genuine deletion)
  const rewrittenHistory = detectRewrittenHistory(
    workingPrev.lastRawMessages,
    rawList,
    chatMessageIds,
    { liveChatMessageIds, chatMeta }
  );

  // In split-range templates (pinned early chat turns + non-chat summaries + sliding recent window),
  // upgrade workingFrozenPreChat to include everything up to the first trimmed sliding-window message
  // so all pinned segments stay byte-exact frozen!
  if (
    rewrittenHistory.frontTrimmedCount > 0 &&
    rewrittenHistory.midDeletedCount === 0 &&
    !rewrittenHistory.chatCleared &&
    Number.isInteger(rewrittenHistory.firstTrimmedPrevIdx) &&
    rewrittenHistory.firstTrimmedPrevIdx > workingFrozenPreChat.length &&
    Array.isArray(workingPrev.frozenSentPrefix) &&
    workingPrev.frozenSentPrefix.length >= rewrittenHistory.firstTrimmedPrevIdx
  ) {
    const candidatePre = workingPrev.frozenSentPrefix.slice(0, rewrittenHistory.firstTrimmedPrevIdx);
    if (!candidatePre.some(isDeltaMessage)) {
      workingFrozenPreChat = cloneMessages(candidatePre);
    }
  }

  // Detect or validate a shifted trailing post-chat suffix (e.g., depth-injected cards +
  // post-history instructions + trailing `[System]` memory summary + static user/OOC cards)
  // that shifts right together as the chat grows.
  const prevDetectedPost = Number(workingPrev.detectedPostCount || 0);
  let effectivePostCount = 0;
  if (prevDetectedPost > 0) {
    effectivePostCount = validateDetectedPostCount(
      workingPrev.lastRawMessages,
      rawList,
      prevDetectedPost,
      chatMessageIds
    );
  } else {
    const shiftedPost = detectShiftedPostSuffix(workingPrev.lastRawMessages, rawList, chatMessageIds);
    if (shiftedPost.postCount > 0) {
      const canAdoptCleanly =
        workingPrev.ledger.turns.length === 0 ||
        (workingPrev.lastPostMessages?.length || 0) >= shiftedPost.postCount;
      if (canAdoptCleanly) {
        effectivePostCount = shiftedPost.postCount;
      }
    }
  }

  let workingFrozenSentPrefix = cloneMessages(workingPrev.frozenSentPrefix);
  // On the baseline -> Turn 1 transition when a shifted post-chat suffix is first detected,
  // trim those trailing suffix messages off the baseline frozenSentPrefix so they stay cleanly
  // in `postMessages` and never sit frozen in the middle of subsequent turns!
  if (
    effectivePostCount > 0 &&
    workingPrev.ledger.turns.length === 0 &&
    (workingPrev.lastPostMessages?.length || 0) < effectivePostCount &&
    workingFrozenSentPrefix.length === workingPrev.lastRawMessages.length &&
    workingFrozenSentPrefix.length > effectivePostCount
  ) {
    workingFrozenSentPrefix = workingFrozenSentPrefix.slice(
      0,
      workingPrev.lastRawMessages.length - effectivePostCount
    );
    if (workingFrozenPreChat.length > workingFrozenSentPrefix.length) {
      workingFrozenPreChat = workingFrozenPreChat.slice(0, workingFrozenSentPrefix.length);
    }
  }

  const postCountOverride = effectivePostCount > 0 ? effectivePostCount : null;

  const isSlidingWindow = Boolean(
    rewrittenHistory.frontTrimmedCount > 0 &&
      rewrittenHistory.midDeletedCount === 0 &&
      !rewrittenHistory.chatCleared &&
      workingFrozenPreChat.length > 0
  );

  const currPreChatSplitIdx =
    isSlidingWindow &&
    Number.isInteger(rewrittenHistory.currSlidingStartIdx) &&
    rewrittenHistory.currSlidingStartIdx >= 0
      ? rewrittenHistory.currSlidingStartIdx
      : null;

  const currZone = extractPrefixZone(
    rawList,
    chatMessageIds,
    currPreChatSplitIdx,
    chatMeta,
    postCountOverride
  );
  const activeTurnIds = new Set(
    currZone.part.chatIndices.map((idx) => getTurnMessageId(rawList[idx], idx))
  );

  const effectivePrevForReset =
    workingFrozenPreChat.length !== (workingPrev.frozenPreChat?.length || 0)
      ? { ...workingPrev, frozenPreChat: workingFrozenPreChat }
      : workingPrev;

  const buildDiag = (diffSum = null) => ({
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
    shiftedPost: effectivePostCount,
    promotedSystem: Number(workingPrev.promotedSystemCount || 0),
    hoistedSystem: Number(workingPrev.hoistedSystemCount || 0),
    topSystemChars: Number(workingPrev.topSystemChars || 0),
    ...(diffSum
      ? {
          hunkCount: diffSum.hunks.length,
          changeRatio: Number((diffSum.changeRatio || 0).toFixed(4)),
        }
      : {}),
  });

  // 5. Fast Path check (byte-exact match of previous raw prefix or sliding-window preChat -> 0ms, 0 Jev calls!)
  const fastPath = checkFastPath(
    workingPrev.lastRawMessages,
    rawList,
    chatMessageIds,
    rewrittenHistory,
    postCountOverride
  );
  if (fastPath.isFastPath) {
    const preReset = evaluatePreJevEpochReset({
      prevScopeState: effectivePrevForReset,
      currRawMessages: rawList,
      diffSummary: null,
      rewrittenHistory,
      chatMessageIds,
      settings,
      postCountOverride,
      nowMs,
    });
    if (preReset.shouldReset) {
      const fresh = buildResetState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        preReset.reason,
        workingPrev,
        null,
        chatMeta,
        effectivePostCount,
        promotionMode,
        hoistToTop
      );
      return {
        outcome: 'auto_rebase',
        reason: preReset.reason,
        messages: assembleBaselineMessages(fresh),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: null,
        diag: {
          ...buildDiag(),
          promotedSystem: fresh.promotedSystemCount || 0,
          hoistedSystem: fresh.hoistedSystemCount || 0,
          topSystemChars: fresh.topSystemChars || 0,
        },
      };
    }

    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    if (effectivePostCount > 0 && nextLedger.turns.length === 0 && currZone.part.firstChatId) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    let nextFrozenPrefix;
    let verify;

    if (fastPath.slidingWindow) {
      const pruned = pruneEvictedLedgerTurns(nextLedger, activeTurnIds);
      nextLedger.turns = pruned.survivingTurns;
      nextLedger.totalDeltaTokens = pruned.survivingDeltaTokens;
      nextLedger.firstChatId = currZone.part.firstChatId;

      let carriedDeltaText = '';
      if (pruned.carriedItems.length > 0) {
        const turnLabel =
          nextLedger.turns.reduce((max, t) => Math.max(max, Number(t.label) || 0), 0) + 1;
        let seq = 0;
        const carriedTurnItems = pruned.carriedItems.map((it) => {
          seq += 1;
          return {
            ...it,
            mode: 'full',
            contentLabel: `T${turnLabel}-${seq}`,
            replaces: undefined,
          };
        });
        carriedDeltaText = formatDeltaMarkdown(turnLabel, carriedTurnItems);
        const carriedTokens = estimateTokens(carriedDeltaText);
        nextLedger.turns.push({
          id: activeUser.id,
          label: turnLabel,
          messageHash: activeUser.messageHash,
          text: carriedDeltaText,
          tokens: carriedTokens,
          items: carriedTurnItems,
        });
        nextLedger.totalDeltaTokens += carriedTokens;
      }

      const slidingChat = assembleSlidingChatWithDeltas(
        currZone.chatMessages,
        currZone.preChatMessages.length,
        pruned.survivingTurns,
        activeUser.id,
        carriedDeltaText,
        settings?.insertPosition || 'before_last_user'
      );
      nextFrozenPrefix = [...workingFrozenPreChat, ...slidingChat];
      verify = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
    } else {
      nextFrozenPrefix = [
        ...cloneMessages(workingFrozenSentPrefix),
        ...cloneMessages(fastPath.newTailMessages),
      ];
      verify = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
    }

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
        preChatSplitIdx: currPreChatSplitIdx,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );

    const outMessages = [...nextFrozenPrefix, ...cloneMessages(fastPath.postMessages)];

    return {
      outcome: 'fast_path',
      reason: reroll.isReroll
        ? 'reroll_fast_path'
        : fastPath.slidingWindow
          ? 'sliding_window_prechat_match'
          : 'exact_prefix_match',
      messages: outMessages,
      nextScopeState: {
        ...workingPrev,
        frozenPreChat: workingFrozenPreChat,
        frozenSentPrefix: nextFrozenPrefix,
        detectedPostCount: effectivePostCount,
        lastRawMessages: cloneMessages(rawList),
        lastRawHash: currRawHash,
        lastPostMessages: cloneMessages(fastPath.postMessages),
        lastActiveUserId: activeUser.id,
        lastActiveUserHash: activeUser.messageHash,
        lastStoreMessageCount: currStoreCount,
        lastRequestAtMs: nowMs,
        beforeLastTurn: snapshotBeforeThisTurn,
        turnHistory: nextTurnHistory,
        blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
        ledger: nextLedger,
      },
      prefixPreserved: verify.preserved,
      jevResult: null,
      diag: buildDiag(),
    };
  }

  // 6. Hierarchical prefix diff (excluding trimmed sliding-window chat turns and shifted post-chat suffix)
  const diffSummary = extractPrefixDiff(workingPrev.lastRawMessages, rawList, {
    chatMessageIds,
    lorebookHints,
    frontTrimmedIds: isSlidingWindow ? rewrittenHistory.frontTrimmedIds : new Set(),
    prevPreChatSplitIdx: isSlidingWindow ? rewrittenHistory.firstTrimmedPrevIdx : null,
    currPreChatSplitIdx,
    postCountOverride,
  });

  // 7. Pre-Jev automatic Epoch Reset check (saves Jev call when reset is already required!)
  const preReset = evaluatePreJevEpochReset({
    prevScopeState: effectivePrevForReset,
    currRawMessages: rawList,
    diffSummary,
    rewrittenHistory,
    chatMessageIds,
    settings,
    postCountOverride,
    nowMs,
  });

  if (preReset.shouldReset) {
    const fresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      preReset.reason,
      workingPrev,
      null,
      chatMeta,
      effectivePostCount,
      promotionMode,
      hoistToTop
    );
    return {
      outcome: 'auto_rebase',
      reason: preReset.reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult: null,
      diffSummary: {
        hunkCount: diffSummary.hunks.length,
        changeRatio: diffSummary.changeRatio,
      },
      diag: {
        ...buildDiag(diffSummary),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
      },
    };
  }

  // If diff yielded zero hunks (e.g., only trailing post-chat instruction changed while prefix stayed identical)
  if (diffSummary.hunks.length === 0) {
    const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
    if (effectivePostCount > 0 && nextLedger.turns.length === 0 && currZone.part.firstChatId) {
      nextLedger.firstChatId = currZone.part.firstChatId;
    }
    let nextFrozenPrefix;
    let verify;
    if (isSlidingWindow) {
      const pruned = pruneEvictedLedgerTurns(nextLedger, activeTurnIds);
      nextLedger.turns = pruned.survivingTurns;
      nextLedger.totalDeltaTokens = pruned.survivingDeltaTokens;
      nextLedger.firstChatId = currZone.part.firstChatId;
      const slidingChat = assembleSlidingChatWithDeltas(
        currZone.chatMessages,
        currZone.preChatMessages.length,
        pruned.survivingTurns,
        activeUser.id,
        '',
        settings?.insertPosition || 'before_last_user'
      );
      nextFrozenPrefix = [...workingFrozenPreChat, ...slidingChat];
      verify = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
    } else {
      nextFrozenPrefix = [
        ...cloneMessages(workingFrozenSentPrefix),
        ...cloneMessages(diffSummary.newTailMessages),
      ];
      verify = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
    }
    const nextTurnHistory = appendTurnHistory(
      workingPrev.turnHistory,
      createTurnHistoryEntry({
        currRawMessages: rawList,
        chatMessageIds,
        diffSummary: null,
        slidingWindow: isSlidingWindow,
        preChatSplitIdx: currPreChatSplitIdx,
        postCountOverride,
        turnSeq: nextTurnSeq(workingPrev.turnHistory),
        nowMs,
      })
    );
    const outMessages = [...nextFrozenPrefix, ...cloneMessages(diffSummary.postMessages)];
    return {
      outcome: 'fast_path',
      reason: 'post_chat_only_change',
      messages: outMessages,
      nextScopeState: {
        ...workingPrev,
        frozenPreChat: workingFrozenPreChat,
        frozenSentPrefix: nextFrozenPrefix,
        detectedPostCount: effectivePostCount,
        lastRawMessages: cloneMessages(rawList),
        lastRawHash: currRawHash,
        lastPostMessages: cloneMessages(diffSummary.postMessages),
        lastActiveUserId: activeUser.id,
        lastActiveUserHash: activeUser.messageHash,
        lastStoreMessageCount: currStoreCount,
        lastRequestAtMs: nowMs,
        beforeLastTurn: snapshotBeforeThisTurn,
        turnHistory: nextTurnHistory,
        blueprint: workingPrev.blueprint || createEmptyBlueprint(workingPrev.epochId),
        ledger: nextLedger,
      },
      prefixPreserved: verify.preserved,
      jevResult: null,
      diag: buildDiag(diffSummary),
    };
  }

  // 8. Build 3-turn volatility profile & match against confirmed caching blueprint before calling Jev
  const threeTurnProfile = buildThreeTurnProfile({
    prevTurnHistory: workingPrev.turnHistory,
    currRawMessages: rawList,
    chatMessageIds,
    diffSummary,
    slidingWindow: isSlidingWindow,
    preChatSplitIdx: currPreChatSplitIdx,
    postCountOverride,
    nowMs,
  });

  const { reusedDecisionsByIndex, hunksNeedingJev } = matchHunksAgainstBlueprint(
    diffSummary.hunks,
    workingPrev.blueprint,
    settings
  );

  let jevResult = null;
  const decisions = new Array(diffSummary.hunks.length);
  for (const [origIdx, dec] of reusedDecisionsByIndex.entries()) {
    decisions[origIdx] = dec;
  }

  if (hunksNeedingJev.length > 0) {
    // Call OpenRouter Jev (~typesafe/jev-latest) only for unconfirmed/new/anomalous hunks — Fail-Open on error
    if (!apiKey || typeof evaluateJevFn !== 'function') {
      const fresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        workingPrev.blueprint || null,
        workingPrev.turnHistory || [],
        chatMeta,
        effectivePostCount,
        'off',
        false
      );
      return {
        outcome: 'fail_open',
        reason: 'missing_api_key',
        messages: cloneMessages(rawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult: null,
        diag: buildDiag(diffSummary),
      };
    }

    jevResult = await evaluateJevFn({
      hunks: hunksNeedingJev.map((x) => x.hunk),
      apiKey,
      settings,
      threeTurnProfile,
    });

    if (!jevResult || !jevResult.ok) {
      const fresh = buildBaselineState(
        scopeKey,
        rawList,
        chatMessageIds,
        nowMs,
        workingPrev.blueprint || null,
        workingPrev.turnHistory || [],
        chatMeta,
        effectivePostCount,
        'off',
        false
      );
      return {
        outcome: 'fail_open',
        reason: jevResult?.reason || 'jev_error',
        error: jevResult?.error || 'Jev 호출 실패',
        messages: cloneMessages(rawList),
        nextScopeState: fresh,
        prefixPreserved: false,
        jevResult,
        diag: buildDiag(diffSummary),
      };
    }

    for (let j = 0; j < hunksNeedingJev.length; j++) {
      decisions[hunksNeedingJev[j].origIndex] = jevResult.decisions[j];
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
      effectivePostCount,
      promotionMode,
      hoistToTop
    );
    return {
      outcome: 'auto_rebase',
      reason: postReset.reason,
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult,
      diag: {
        ...buildDiag(diffSummary),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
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
    resolvedModel: jevResult?.resolvedModel || workingPrev.blueprint?.resolvedModel || '',
    nowMs,
  });

  const nextLedger = JSON.parse(JSON.stringify(workingPrev.ledger));
  if (effectivePostCount > 0 && nextLedger.turns.length === 0 && currZone.part.firstChatId) {
    nextLedger.firstChatId = currZone.part.firstChatId;
  }
  let carriedEvictedItems = [];
  if (isSlidingWindow) {
    const pruned = pruneEvictedLedgerTurns(nextLedger, activeTurnIds);
    nextLedger.turns = pruned.survivingTurns;
    nextLedger.totalDeltaTokens = pruned.survivingDeltaTokens;
    nextLedger.firstChatId = currZone.part.firstChatId;
    carriedEvictedItems = pruned.carriedItems;
  }

  const priorLatestByKey = new Map();
  for (const turn of nextLedger.turns) {
    for (const item of turn.items || []) {
      priorLatestByKey.set(item.key, {
        hash: item.hash,
        contentLabel: item.contentLabel,
        shortLabel: item.shortLabel,
      });
    }
  }

  const turnLabel =
    nextLedger.turns.reduce((max, t) => Math.max(max, Number(t.label) || 0), 0) + 1;
  const selectedSpansByMsg = new Map();
  const seenKeysThisTurn = new Set();
  const turnItems = [];
  let seq = 0;
  let ignoredCount = 0;

  // Pre-resolve candidate spans and process wider spans first so a smaller hunk contained
  // inside an already-selected block from the same message is never duplicated.
  const resolvedEntries = [];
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
      const label = buildSourceLabel(hunk, decision);
      blockText = `(이전 컨텍스트에서 제거/비활성화됨: ${label.shortLabel})`;
    } else {
      selectedCandidate =
        (hunk.candidates || []).find((c) => c.level === decision.boundaryLevel) ||
        (hunk.candidates || [])[0] ||
        null;
      blockText = selectedCandidate ? selectedCandidate.text : String(hunk.afterText || '').trim();
    }
    if (!blockText) continue;
    const spanWidth = selectedCandidate ? selectedCandidate.end - selectedCandidate.start : 0;
    resolvedEntries.push({ origOrder: i, hunk, decision, selectedCandidate, blockText, spanWidth });
  }

  resolvedEntries.sort((a, b) => {
    if (a.hunk.messageIndex === b.hunk.messageIndex) {
      return b.spanWidth - a.spanWidth || a.origOrder - b.origOrder;
    }
    return a.origOrder - b.origOrder;
  });

  for (const entry of resolvedEntries) {
    const { hunk, decision, selectedCandidate, blockText } = entry;

    // Deduplicate identical or strictly contained character spans within the same message
    if (selectedCandidate) {
      const existingSpans = selectedSpansByMsg.get(hunk.messageIndex) || [];
      const covered = existingSpans.some(
        (sp) => sp.start <= selectedCandidate.start && selectedCandidate.end <= sp.end
      );
      if (covered) continue;
      existingSpans.push({ start: selectedCandidate.start, end: selectedCandidate.end });
      selectedSpansByMsg.set(hunk.messageIndex, existingSpans);
    }

    const blockKey = buildBlockKey(hunk, decision, selectedCandidate);
    if (seenKeysThisTurn.has(blockKey)) continue;
    seenKeysThisTurn.add(blockKey);

    const contentHash = hashText(blockText);
    const { fullLabel, shortLabel, plainOrigin } = buildSourceLabel(hunk, decision);
    const prior = priorLatestByKey.get(blockKey);

    if (prior && prior.hash === contentHash) {
      turnItems.push({
        key: blockKey,
        hash: contentHash,
        mode: 'ref',
        contentLabel: prior.contentLabel,
        sourceCategory: decision.sourceCategory,
        sourceLabel: fullLabel,
        shortLabel: prior.shortLabel || shortLabel,
        plainOrigin,
        priority: decision.priorityScore,
        strongOverrideWarning: false,
      });
    } else {
      seq += 1;
      const contentLabel = `T${turnLabel}-${seq}`;
      turnItems.push({
        key: blockKey,
        hash: contentHash,
        mode: prior ? 'update' : 'full',
        contentLabel,
        ...(prior ? { replaces: prior.contentLabel } : {}),
        sourceCategory: decision.sourceCategory,
        sourceLabel: fullLabel,
        shortLabel,
        plainOrigin,
        priority: decision.priorityScore,
        strongOverrideWarning: Boolean(decision.strongOverrideWarning),
        text: blockText,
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

  const deltaText = formatDeltaMarkdown(turnLabel, turnItems);
  const deltaTokens = estimateTokens(deltaText);

  // Check if adding this delta would cross the break-even token ceiling right now.
  if (
    deltaText &&
    nextLedger.turns.length > 0 &&
    nextLedger.totalDeltaTokens + deltaTokens > (settings?.maxDeltaTokens ?? 16000)
  ) {
    const fresh = buildResetState(
      scopeKey,
      rawList,
      chatMessageIds,
      nowMs,
      'delta_tokens_limit_projected',
      workingPrev,
      nextBlueprint,
      chatMeta,
      effectivePostCount,
      promotionMode,
      hoistToTop
    );
    return {
      outcome: 'auto_rebase',
      reason: 'delta_tokens_limit_projected',
      messages: assembleBaselineMessages(fresh),
      nextScopeState: fresh,
      prefixPreserved: false,
      jevResult,
      diag: {
        ...buildDiag(diffSummary),
        promotedSystem: fresh.promotedSystemCount || 0,
        hoistedSystem: fresh.hoistedSystemCount || 0,
        topSystemChars: fresh.topSystemChars || 0,
      },
    };
  }

  let nextFrozenPrefix;
  let prefixCheck;

  if (isSlidingWindow) {
    const slidingChat = assembleSlidingChatWithDeltas(
      currZone.chatMessages,
      currZone.preChatMessages.length,
      nextLedger.turns,
      activeUser.id,
      deltaText,
      settings?.insertPosition || 'before_last_user'
    );
    nextFrozenPrefix = [...workingFrozenPreChat, ...slidingChat];
    prefixCheck = findCommonPrefix(workingFrozenPreChat, nextFrozenPrefix);
  } else {
    const tailWithDelta = assembleTailWithDelta(
      diffSummary.newTailMessages,
      deltaText,
      settings?.insertPosition || 'before_last_user',
      effectivePostCount > 0
    );
    nextFrozenPrefix = [...cloneMessages(workingFrozenSentPrefix), ...tailWithDelta];
    prefixCheck = findCommonPrefix(workingFrozenSentPrefix, nextFrozenPrefix);
  }

  const outMessages = [...nextFrozenPrefix, ...cloneMessages(diffSummary.postMessages)];

  if (deltaText) {
    nextLedger.turns.push({
      id: activeUser.id,
      label: turnLabel,
      messageHash: activeUser.messageHash,
      text: deltaText,
      tokens: deltaTokens,
      items: turnItems,
    });
    nextLedger.totalDeltaTokens += deltaTokens;
  }
  nextLedger.frozenTurnCount += 1;

  const refCount = turnItems.filter((it) => it.mode === 'ref').length;
  const relocatedCount = turnItems.filter((it) => it.mode !== 'ref').length;
  const pureBlueprintHit = reusedDecisionsByIndex.size > 0 && hunksNeedingJev.length === 0;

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
      detectedPostCount: effectivePostCount,
      lastRawMessages: cloneMessages(rawList),
      lastRawHash: currRawHash,
      lastPostMessages: cloneMessages(diffSummary.postMessages),
      lastActiveUserId: activeUser.id,
      lastActiveUserHash: activeUser.messageHash,
      lastStoreMessageCount: currStoreCount,
      lastRequestAtMs: nowMs,
      beforeLastTurn: snapshotBeforeThisTurn,
      turnHistory: threeTurnProfile.nextTurnHistory,
      blueprint: nextBlueprint,
      ledger: nextLedger,
    },
    prefixPreserved: prefixCheck.preserved,
    jevResult,
    diag: buildDiag(diffSummary),
    summary: {
      turnLabel: deltaText ? turnLabel : null,
      slidingWindow: isSlidingWindow,
      relocatedCount,
      refCount,
      ignoredCount,
      carriedCount: carriedEvictedItems.length,
      deltaTokens,
      windowTurns: threeTurnProfile.windowTurns,
      blueprintReusedCount: reusedDecisionsByIndex.size,
      jevEvaluatedCount: hunksNeedingJev.length,
      blueprintSlotCount: Object.keys(nextBlueprint.slots || {}).length,
    },
  };
}
