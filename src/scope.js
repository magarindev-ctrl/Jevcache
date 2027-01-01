import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DELTA_TAGS,
  DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS,
  HISTORY_CUTOFF_KEEP_RATIO,
  HISTORY_CUTOFF_MIN_KEEP_MESSAGES,
  HISTORY_CUTOFF_MIN_KEEP_MIN,
  HISTORY_CUTOFF_MIN_KEEP_MAX,
  LOREBOOK_POOL_MSG_NAME,
  LOREBOOK_TAGS,
  estimateTokens,
  hashText,
} from './config.js';

export const CONTINUE_SENTINEL = '[Continue the last response]';
export const DELTA_MSG_NAME = '__jevcache_delta__';

export const NON_CHAT_MEMOS = new Set([
  'NewChat',
  'NewChatExample',
  'supaMemory',
  'supaPrompt',
  'hypaMemory',
  'inlay',
  'example',
]);

export function cloneMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  for (const k of [
    'multimodals',
    'images',
    'content',
    'parts',
    'inlineData',
    'inline_data',
    'cache_control',
  ]) {
    if (msg[k] && typeof msg[k] === 'object') {
      copy[k] = JSON.parse(JSON.stringify(msg[k]));
    }
  }
  if (Array.isArray(msg.attr)) {
    copy.attr = [...msg.attr];
  }
  if (Array.isArray(msg.thoughts)) {
    copy.thoughts = [...msg.thoughts];
  }
  return copy;
}

export function cloneMessages(messages) {
  return Array.isArray(messages) ? messages.map(cloneMessage) : [];
}

const ASSISTANT_ARCHIVE_HEADER_RE =
  /^(?:<(?:memory|memories|world|lore|lorebook|archive|summary|recap|rules|world_rules|setting|settings|context|reference|knowledge)\b|#{1,4}\s+(?:post\s+)?(?:(?:world|lore|lorebook|memory|memories|rules|setting|settings|archive|summary|reference)\b|(?:세계관|로어북|장기기억|기억|요약|규칙|설정)(?![가-힣A-Za-z0-9_]))|\[(?:(?:memory|world|lore|lorebook|rules|archive|summary)\b|(?:장기기억|세계관|로어북|기억|요약|규칙|설정)(?![가-힣A-Za-z0-9_])))/i;

function mediaParts(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const parts = [];
  for (const k of ['multimodals', 'images', 'inlineData', 'inline_data']) {
    const v = msg[k];
    if (Array.isArray(v) ? v.length > 0 : Boolean(v)) parts.push([k, v]);
  }
  for (const k of ['content', 'parts']) {
    if (!Array.isArray(msg[k])) continue;
    msg[k].forEach((p, i) => {
      if (
        p &&
        typeof p === 'object' &&
        (p.inlineData ||
          p.inline_data ||
          p.image_url ||
          p.imageUrl ||
          p.source ||
          p.base64 ||
          (p.type && !['text', 'input_text', 'output_text'].includes(p.type)))
      ) {
        parts.push([k, i, p]);
      }
    });
  }
  return parts;
}

export function multimodalFingerprint(msg) {
  const parts = mediaParts(msg);
  return parts.length > 0 ? hashText(parts) : '';
}

export function hasMultimodal(msg) {
  return mediaParts(msg).length > 0;
}

export function cacheStamp(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const parts = Array.isArray(msg.content)
    ? msg.content.flatMap((p, i) =>
        p && typeof p === 'object' && p.cache_control ? [[i, p.cache_control]] : []
      )
    : [];
  return msg.cachePoint != null || msg.cache_control || parts.length > 0
    ? hashText([msg.cachePoint ?? null, msg.cache_control ?? null, parts])
    : '';
}

export function getTailSlotLockReason(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (
    msg.cachePoint === true ||
    (msg.cache_control && typeof msg.cache_control === 'object') ||
    (Array.isArray(msg.content) && msg.content.some((p) => p && typeof p === 'object' && p.cache_control))
  ) {
    return 'cache_breakpoint';
  }
  if (msg.role !== 'assistant') return null;
  const s = typeof msg.content === 'string' ? msg.content.trim() : '';
  return s.length >= 800 && ASSISTANT_ARCHIVE_HEADER_RE.test(s) ? null : 'assistant_tail_card';
}

function stripContentPartCacheControl(content) {
  if (!Array.isArray(content)) return content;
  let mutated = false;
  const cleaned = content.map((part) => {
    if (part && typeof part === 'object' && Object.prototype.hasOwnProperty.call(part, 'cache_control')) {
      mutated = true;
      const { cache_control: _ignored, ...rest } = part;
      return rest;
    }
    return part;
  });
  return mutated ? cleaned : content;
}

export function messageFingerprint(msg) {
  if (!msg || typeof msg !== 'object') return 'null';
  const role = String(msg.role || '');
  const semanticContent = Array.isArray(msg.content)
    ? stripContentPartCacheControl(msg.content)
    : msg.content;
  const content =
    typeof semanticContent === 'string' ? semanticContent : JSON.stringify(semanticContent ?? '');
  const parts = Array.isArray(msg.parts) ? JSON.stringify(msg.parts) : '';
  const name = typeof msg.name === 'string' ? msg.name : '';
  const mm = multimodalFingerprint(msg);
  return hashText(`${role}\x00${name}\x00${mm}\x00${content}\x00${parts}`);
}

export function rawMessagesHash(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return hashText(
    list
      .map((m) => `${m?.memo || ''}:${m?.removable === true ? '1' : ''}:${cacheStamp(m)}:${messageFingerprint(m)}`)
      .join('\n')
  );
}

export function isDeltaMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.name === DELTA_MSG_NAME) return true;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trimStart();
    if (trimmed.startsWith(`<${DELTA_TAGS.envelope}`)) return true;
  }
  return false;
}

export function isActiveLorebookMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.name === ACTIVE_LOREBOOK_MSG_NAME) return true;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trimStart();
    if (trimmed.startsWith(`<${LOREBOOK_TAGS.activeEnvelope}`)) return true;
  }
  return false;
}

export function isLorebookPoolMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.name === LOREBOOK_POOL_MSG_NAME) return true;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trimStart();
    if (trimmed.startsWith(`<${LOREBOOK_TAGS.poolEnvelope}`)) return true;
  }
  return false;
}

export function isJevcacheSyntheticMessage(msg) {
  return isDeltaMessage(msg) || isActiveLorebookMessage(msg) || isLorebookPoolMessage(msg);
}

export function isNewChatMarker(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.memo === 'NewChat') return true;
  if (msg.role === 'system' && typeof msg.content === 'string' && msg.content.trim() === '[Start a new chat]') {
    return true;
  }
  return false;
}

function hasLineBoundedText(haystack, needle) {
  let pos = haystack.indexOf(needle);
  while (pos >= 0) {
    const end = pos + needle.length;
    if ((pos === 0 || haystack[pos - 1] === '\n') && (end === haystack.length || haystack[end] === '\n')) {
      return true;
    }
    pos = haystack.indexOf(needle, pos + 1);
  }
  return false;
}

export function isChatTurnMessage(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'user' && msg.role !== 'assistant') return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (typeof msg.memo === 'string' && NON_CHAT_MEMOS.has(msg.memo)) return false;
  if (isContinueMessage(msg)) return true;
  // RisuAI natively tags actual chat turns with `removable: true` in beforeRequest.
  if (msg.removable === true) return true;
  if (chatMessageIds && chatMessageIds.size > 0) {
    return typeof msg.memo === 'string' && chatMessageIds.has(msg.memo);
  }
  if (typeof msg.memo === 'string' && msg.memo.trim()) {
    return true;
  }
  return false;
}

/**
 * Partition a RisuAI OpenAIChat[] array into:
 * - preChat: system/character/lorebook messages before the conversation history
 * - chatEnd: index of the last actual chat turn message (-1 if none)
 * - chatIndices: indices of all chat turn messages
 * - trailingChatStart: start of the trailing contiguous chat turn block
 * - postChatStart: index where trailing post-history instructions begin (messages.length if none)
 */
function isSystemizedChatTurn(msg, chatMessageIds = null) {
  if (!msg || typeof msg !== 'object' || msg.role !== 'system') return false;
  if (isNewChatMarker(msg) || isJevcacheSyntheticMessage(msg)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (typeof msg.memo === 'string' && (NON_CHAT_MEMOS.has(msg.memo) || msg.memo === 'lorebook')) {
    return false;
  }
  if (msg.removable === true) return true;
  if (chatMessageIds && chatMessageIds.size > 0 && typeof msg.memo === 'string') {
    return chatMessageIds.has(msg.memo.trim());
  }
  return false;
}

function systemStart(list, ids, marker) {
  if (marker >= 0) return marker + 1;
  const turn = (m) => isSystemizedChatTurn(m, ids);
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (isChatTurnMessage(m, ids)) return i + 1;
    if (!turn(m)) continue;
    const next = list[i + 1];
    if (
      (typeof m.memo === 'string' && ids?.has(m.memo.trim())) ||
      !next ||
      turn(next) ||
      isChatTurnMessage(next, ids) ||
      (next.role === 'assistant' &&
        !next.memo &&
        next.removable !== true &&
        list[i + 2] &&
        (turn(list[i + 2]) || isChatTurnMessage(list[i + 2], ids)))
    ) {
      return i;
    }
  }
  return list.length;
}

function cutsSystemTurn(list, count, chatMessageIds = null, exceptIdx = -1) {
  const start = systemStart(list, chatMessageIds, list.findIndex(isNewChatMarker));
  const from = Math.max(start, list.length - count);
  for (let i = from; i < list.length; i++) {
    if (i === exceptIdx) continue;
    if (isSystemizedChatTurn(list[i], chatMessageIds)) return true;
  }
  return false;
}

export function cutsVerifiedChatTurn(messages, part, postCount, ctx) {
  if (!part || part.chatEnd < 0 || !Number.isInteger(postCount) || postCount <= 0) return false;
  const cutStart = messages.length - postCount;
  if (cutStart > part.chatEnd) return false;
  // Ignore inferred activeNeg. Markerless fallback alone cannot verify a turn.
  return part.chatIndices.some((idx) =>
    idx >= cutStart &&
    (part.rescuedAnchors?.has(idx) || isProtectedTailTurn(messages[idx], null, ctx))
  );
}

const REMOVABLE_MEMORY_HEADER_RE = /^\s*(?:\[Memory\]|<memories?>|<memory_summary>)/i;

export function isRemovableMemoryCard(msg, chatMeta = null) {
  if (!msg || msg.role !== 'user' || msg.removable !== true || typeof msg.content !== 'string') {
    return false;
  }
  const hasNonChatMemo = typeof msg.memo === 'string' && NON_CHAT_MEMOS.has(msg.memo);
  if (msg.memo && !hasNonChatMemo) return false;
  if (!hasNonChatMemo && !REMOVABLE_MEMORY_HEADER_RE.test(msg.content)) return false;
  const last = typeof chatMeta?.lastActiveUserData === 'string' ? chatMeta.lastActiveUserData : '';
  return (
    !last ||
    msg.content.trim().replace(/\r\n?/g, '\n') !== last.trim().replace(/\r\n?/g, '\n')
  );
}

function isProtectedTailTurn(msg, neg, ctx = null) {
  if (!msg) return false;
  if (ctx && Number.isInteger(ctx.activeNeg) && neg === ctx.activeNeg) return true;
  if (typeof msg.memo === 'string' && ctx?.chatMessageIds && ctx.chatMessageIds.has(msg.memo)) {
    return true;
  }
  return msg.removable === true && !isRemovableMemoryCard(msg, ctx?.chatMeta);
}

export function partitionMessages(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  let chatIndices = [];
  const rescuedAnchors = new Map();
  const newChatIdx = list.findIndex(isNewChatMarker);
  const start = systemStart(list, chatMessageIds, newChatIdx);
  let systemHistory = false;

  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const sysTurn = i >= start && isSystemizedChatTurn(m, chatMessageIds);
    if (sysTurn) systemHistory = true;
    if (sysTurn || isChatTurnMessage(m, chatMessageIds)) {
      chatIndices.push(i);
    }
  }

  // Keep removable `[Memory]` cards out of `chatIndices` whenever real chat turns already exist
  // (while preserving single-marker templates where `[Memory]` is the only marked message).
  const realTurns = chatIndices.filter((i) => !isRemovableMemoryCard(list[i], chatMeta));
  if (realTurns.length > 0) {
    chatIndices = realTurns;
  }

  const hasExplicitMarkers = chatIndices.length > 0;

  // Rescue: when explicit removable/chatId markers exist, occasionally the newly submitted
  // last user message loses removable/memo due to a template or plugin wrapper.
  // Match trailing non-chat user message against the latest active user text from chat.message.
  const lastActiveUserData =
    typeof chatMeta?.lastActiveUserData === 'string' ? chatMeta.lastActiveUserData.trim() : '';
  const lastActiveUserChatId =
    typeof chatMeta?.lastActiveUserChatId === 'string' ? chatMeta.lastActiveUserChatId.trim() : '';

  if (hasExplicitMarkers && lastActiveUserData) {
    const normTarget = lastActiveUserData.replace(/\r\n?/g, '\n');
    const curLastIdx = chatIndices[chatIndices.length - 1];
    const curLastMsg = list[curLastIdx];
    const alreadyCovered =
      curLastMsg &&
      (curLastMsg.role === 'user' || systemHistory) &&
      ((lastActiveUserChatId && curLastMsg.memo === lastActiveUserChatId) ||
        String(curLastMsg.content || '').replace(/\r\n?/g, '\n').includes(normTarget));

    if (!alreadyCovered) {
      const maxWrapperLen = Math.max(1500, normTarget.length * 4);
      let exactOrSuffixIdx = -1;
      let boundedIdx = -1;
      for (let i = list.length - 1; i > curLastIdx; i--) {
        const m = list[i];
        if (isRemovableMemoryCard(m, chatMeta)) continue;
        if (!m || m.role !== 'user') continue;
        if (isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
        const normContent = String(m.content || '').replace(/\r\n?/g, '\n');
        const normTrim = normContent.trim();
        if (normTrim === normTarget) {
          exactOrSuffixIdx = i;
          break;
        }
        // Giant post-history memory/lore blocks (e.g. 5k-token summaries quoting short past user
        // inputs like "다음 이어서 계속") must never be misclassified as the active user turn.
        if (normTrim.length > maxWrapperLen) continue;
        if (
          exactOrSuffixIdx < 0 &&
          normTarget.length >= 4 &&
          normTrim.length > normTarget.length &&
          normTrim.endsWith(normTarget) &&
          normTrim[normTrim.length - normTarget.length - 1] === '\n'
        ) {
          exactOrSuffixIdx = i;
        } else if (
          boundedIdx < 0 &&
          normTarget.length >= 6 &&
          normContent.length > normTarget.length &&
          hasLineBoundedText(normContent, normTarget)
        ) {
          boundedIdx = i;
        }
      }
      const chosenIdx = exactOrSuffixIdx >= 0 ? exactOrSuffixIdx : boundedIdx;
      if (chosenIdx >= 0) {
        chatIndices.push(chosenIdx);
        const usesMemo = chatIndices.some(
          (j) => j !== chosenIdx && chatMessageIds?.has(list[j]?.memo)
        );
        rescuedAnchors.set(
          chosenIdx,
          usesMemo && lastActiveUserChatId && chatMessageIds?.has(lastActiveUserChatId)
            ? lastActiveUserChatId
            : getTurnMessageId(list[chosenIdx], chosenIdx)
        );
      }
    }
  }

  // Fallback when both `removable` and `memo` markers were stripped:
  // If a `[Start a new chat]` / `NewChat` marker exists, only scan after it so pre-chat
  // [OOC]/character/lorebook user+assistant blocks are never misclassified as chat turns.
  if (chatIndices.length === 0) {
    const startScan = newChatIdx >= 0 ? newChatIdx + 1 : 0;
    let sawNonSystem = newChatIdx >= 0;
    for (let i = startScan; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      if (isJevcacheSyntheticMessage(m)) continue;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
      if (m.role === 'user' || m.role === 'assistant') {
        sawNonSystem = true;
        chatIndices.push(i);
      } else if (sawNonSystem && m.role === 'system') {
        // Inline or trailing system message — do not push as chat turn
      }
    }
  }

  const chatStart = chatIndices.length > 0 ? chatIndices[0] : list.length;
  const chatEnd = chatIndices.length > 0 ? chatIndices[chatIndices.length - 1] : -1;
  const postChatStart = chatEnd >= 0 ? chatEnd + 1 : list.length;

  // Walk backward from the end of chatIndices to locate the trailing contiguous chat block
  // (important when a prompt template has pinned earlier chat messages + non-chat summaries
  // before a sliding recent chat window).
  let trailingChatStart = chatStart;
  if (chatIndices.length > 0) {
    let k = chatIndices.length - 1;
    while (k > 0 && chatIndices[k] - chatIndices[k - 1] === 1) {
      k -= 1;
    }
    trailingChatStart = chatIndices[k];
  }

  let cardIdx = chatEnd - 1;
  const prior = chatIndices.at(-2) ?? chatEnd - 2;
  while (cardIdx > prior && list[cardIdx]?.role === 'system') cardIdx -= 1;
  const card = cardIdx > prior ? list[cardIdx] : null;
  const depthOne = Boolean(
    card &&
      (chatIndices.length > 1 || list[cardIdx - 1]?.role !== 'user') &&
      card.role === 'assistant' &&
      !card.memo &&
      card.removable !== true &&
      getTailSlotLockReason(card) === 'assistant_tail_card'
  );
  const fixedPostCount = systemHistory ? (depthOne ? list.length - cardIdx : 0) : null;

  return {
    chatIndices,
    chatStart,
    trailingChatStart,
    hasSplitChatRanges: trailingChatStart > chatStart,
    hasExplicitMarkers,
    rescuedAnchors,
    chatEnd,
    postChatStart,
    fixedPostCount,
    firstChatId:
      chatIndices.length > 0
        ? rescuedAnchors.get(chatIndices[0]) || getTurnMessageId(list[chatIndices[0]], chatIndices[0])
        : null,
  };
}

export function getTurnMessageId(msg, fallbackIndex) {
  if (msg && typeof msg.memo === 'string' && msg.memo.trim() && !NON_CHAT_MEMOS.has(msg.memo)) {
    return msg.memo.trim();
  }
  if (msg && typeof msg.content === 'string' && msg.content.trim()) {
    return `anon:${msg.role || 'user'}:${hashText(msg.content.trim())}`;
  }
  return `idx:${fallbackIndex}`;
}

export function findActiveUserTurn(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  for (let i = part.chatIndices.length - 1; i >= 0; i--) {
    const idx = part.chatIndices[i];
    const m = list[idx];
    if (m && m.role === 'user' && !isContinueMessage(m)) {
      return {
        index: idx,
        id: part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx),
        role: 'user',
        message: m,
        messageHash: messageFingerprint(m),
      };
    }
  }
  return null;
}

/**
 * Find the active turn anchor for the current request:
 * - Prefers the trailing non-continue chat message (whether `user` in normal chat,
 *   or `assistant` when the user advances the chat via empty-input Continue/Generate).
 */
export function findActiveTurn(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  const entries = buildDisambiguatedEntries(list, part);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.msg && !isContinueMessage(e.msg)) {
      return {
        index: e.index,
        id: e.id,
        role: e.msg.role || 'user',
        message: e.msg,
        messageHash: e.fp,
        precedingId: i > 0 ? entries[i - 1].id : null,
        precedingHash: i > 0 ? entries[i - 1].fp : null,
        chatCount: entries.length,
      };
    }
  }
  return null;
}

export function isContinueMessage(msg) {
  if (!msg || typeof msg.content !== 'string') return false;
  return msg.content.trim() === CONTINUE_SENTINEL;
}

export function detectContinueRequest(messages, prevRawMessages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return false;
  // Explicit RisuAI continue sentinel
  for (let i = list.length - 1; i >= Math.max(0, list.length - 3); i--) {
    if (isContinueMessage(list[i])) return true;
  }
  // Trailing chat message is assistant ONLY when it is the exact same assistant turn as before
  // (true "Continue" on the same response, NOT a brand new turn in empty-input RP).
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  if (part.chatEnd >= 0 && list[part.chatEnd]?.role === 'assistant') {
    if (Array.isArray(prevRawMessages) && prevRawMessages.length > 0) {
      const prevPart = partitionMessages(prevRawMessages, chatMessageIds, chatMeta);
      const prevEnd = prevPart.chatEnd;
      const currEndId = getTurnMessageId(list[part.chatEnd], part.chatEnd);
      const prevEndId = prevEnd >= 0 ? getTurnMessageId(prevRawMessages[prevEnd], prevEnd) : null;
      if (prevEnd >= 0 && prevEndId === currEndId) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Helper to check whether two aligned trailing messages carry distinct live chat UUID memos
 * (meaning they are distinct conversation turns that merely share identical text, NOT a shifted suffix).
 */
function hasDistinctChatUuids(pm, cm, chatMessageIds) {
  if (!chatMessageIds || chatMessageIds.size === 0) return false;
  const pMemo = typeof pm?.memo === 'string' && chatMessageIds.has(pm.memo) ? pm.memo : '';
  const cMemo = typeof cm?.memo === 'string' && chatMessageIds.has(cm.memo) ? cm.memo : '';
  if (pMemo && cMemo && pMemo !== cMemo) return true;
  if (pMemo && !cMemo) return true;
  if (!pMemo && cMemo) return true;
  return false;
}

/**
 * Detect a trailing post-chat suffix (e.g., depth-injected cards before the latest user turn,
 * post-history instructions, trailing `[System]` memory summaries, and static trailing user/OOC cards)
 * that shifts right together as the chat grows (`curr.length > prev.length`), even when `memo` markers
 * were stripped or trailing cards look like `user`/`assistant` messages.
 */
export function detectShiftedPostSuffix(prevRawMessages, currRawMessages, chatMessageIds) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const prevLen = prev.length;
  const currLen = curr.length;
  if (prevLen < 3 || currLen <= prevLen) {
    return { postCount: 0, exactMatchCount: 0 };
  }

  // Never scan backward into or past `[Start a new chat]` / `NewChat`.
  let prevNewChatIdx = -1;
  for (let i = 0; i < prevLen; i++) {
    if (isNewChatMarker(prev[i])) {
      prevNewChatIdx = i;
      break;
    }
  }

  // A newly surfaced `[Start a new chat]` marker (optionally accompanied by pre-chat memory/RAG
  // cards) shifts the retained DB-backed chat right by `growth`. Never mistake that shifted
  // conversation for a trailing post-chat suffix.
  const growth = currLen - prevLen;
  if (prevNewChatIdx < 0 && growth >= 1 && chatMessageIds?.size > 0) {
    const currNewChatIdx = curr.findIndex(isNewChatMarker);
    if (currNewChatIdx >= 0 && currNewChatIdx < currLen - 1) {
      const prevStart = currNewChatIdx + 1 - growth;
      let matchedDbTurns = 0;
      let allDbAligned = true;
      for (let pIdx = Math.max(0, prevStart); pIdx < prevLen; pIdx++) {
        const pm = prev[pIdx];
        const cm = curr[pIdx + growth];
        const pmIsDb = Boolean(typeof pm?.memo === 'string' && chatMessageIds.has(pm.memo));
        const cmIsDb = Boolean(typeof cm?.memo === 'string' && chatMessageIds.has(cm.memo));
        if (pmIsDb || cmIsDb) {
          if (!pmIsDb || !cmIsDb || pm.memo !== cm.memo) {
            allDbAligned = false;
            break;
          }
          matchedDbTurns += 1;
        }
      }
      if (allDbAligned && matchedDbTurns >= 2) {
        return { postCount: 0, exactMatchCount: 0 };
      }
    }
  }

  const maxScan = Math.min(12, prevLen - 1 - Math.max(0, prevNewChatIdx));
  let k = 0;
  let exactMatchCount = 0;
  let shiftedCount = 0;
  let totalExactChars = 0;
  let hasSystemInSuffix = false;

  while (k < maxScan) {
    const pIdx = prevLen - 1 - k;
    const cIdx = currLen - 1 - k;
    const pm = prev[pIdx];
    const cm = curr[cIdx];
    if (!pm || !cm) break;
    if (isNewChatMarker(pm) || isNewChatMarker(cm)) break;
    if (hasDistinctChatUuids(pm, cm, chatMessageIds)) break;

    const pmFp = messageFingerprint(pm);
    const cmFp = messageFingerprint(cm);
    const unshiftedMatch = Boolean(curr[pIdx] && pmFp === messageFingerprint(curr[pIdx]));

    if (pmFp === cmFp) {
      exactMatchCount += 1;
      if (!unshiftedMatch) shiftedCount += 1;
      totalExactChars += String(pm.content || '').trim().length;
      if (pm.role === 'system') hasSystemInSuffix = true;
      k += 1;
      continue;
    }

    // Stop if prev[pIdx] stayed put at the exact same unshifted index in curr
    // (it belongs to the unshifted conversation prefix, NOT a shifted trailing suffix).
    if (unshiftedMatch) {
      break;
    }

    // Allow a single-slot mutated block inside the shifted suffix (e.g. a trailing `[System]`
    // memory summary at `total-2`, or the active user turn right after a depth-1 injected card)
    // ONLY when it keeps the same role, did not stay unshifted, and is immediately preceded by
    // an exact matching shifted suffix message at `k + 1` (which also did not stay unshifted).
    if (k + 1 < maxScan && pm.role === cm.role) {
      const pPrevIdx = pIdx - 1;
      const cPrevIdx = cIdx - 1;
      const pPrev = prev[pPrevIdx];
      const cPrev = curr[cPrevIdx];
      if (
        pPrev &&
        cPrev &&
        !isNewChatMarker(pPrev) &&
        !isNewChatMarker(cPrev) &&
        !hasDistinctChatUuids(pPrev, cPrev, chatMessageIds) &&
        !(curr[pPrevIdx] && messageFingerprint(pPrev) === messageFingerprint(curr[pPrevIdx])) &&
        messageFingerprint(pPrev) === messageFingerprint(cPrev)
      ) {
        shiftedCount += 1;
        if (pm.role === 'system') hasSystemInSuffix = true;
        k += 1;
        continue;
      }
    }

    break;
  }

  // Require strong structural evidence + at least one genuinely shifted position so pure
  // append-only repeated short user/assistant replies ("hi"/"ok") are never misclassified.
  if (
    shiftedCount >= 1 &&
    ((exactMatchCount >= 2 && (hasSystemInSuffix || totalExactChars >= 120)) ||
      (k === 1 && prev[prevLen - 1]?.role === 'system'))
  ) {
    if (cutsSystemTurn(prev, k, chatMessageIds) || cutsSystemTurn(curr, k, chatMessageIds)) {
      return { postCount: 0, exactMatchCount: 0 };
    }
    return { postCount: k, exactMatchCount };
  }

  return { postCount: 0, exactMatchCount: 0 };
}

/**
 * Validate whether a previously detected shifted post-chat suffix count still holds
 * between `prevRawMessages` and `currRawMessages` (including when total length stayed equal,
 * e.g. under a maxContext cap or reroll).
 */
export function validateDetectedPostCount(prevRawMessages, currRawMessages, detectedPostCount, chatMessageIds) {
  const count = Number(detectedPostCount) || 0;
  if (count <= 0) return 0;
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (prev.length <= count + 1 || curr.length <= count + 1) return 0;
  if (cutsSystemTurn(prev, count, chatMessageIds) || cutsSystemTurn(curr, count, chatMessageIds)) return 0;

  let exactMatches = 0;
  let hasSystem = false;
  for (let k = 0; k < count; k++) {
    const pm = prev[prev.length - 1 - k];
    const cm = curr[curr.length - 1 - k];
    if (!pm || !cm) return 0;
    if (isNewChatMarker(pm) || isNewChatMarker(cm)) return 0;
    if (hasDistinctChatUuids(pm, cm, chatMessageIds)) return 0;
    if (pm.role === 'system' && cm.role === 'system') hasSystem = true;
    if (messageFingerprint(pm) === messageFingerprint(cm)) {
      exactMatches += 1;
    }
  }

  if (exactMatches >= 2 || (count === 1 && hasSystem)) {
    return count;
  }
  return 0;
}

const STRUCTURAL_HEADER_RE =
  /^(?:\[(?:system|world|lore|lorebook|character|char|persona|note|memory|rule|rules|context|scenario|instruction|ooc|meta)\b|#{1,4}\s|<[A-Za-z가-힣_]|---+\s*$)/i;

function isPromotablePreChatUser(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'user') return false;
  if (hasMultimodal(msg)) return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (msg.removable === true) return false;
  if (typeof msg.memo === 'string' && chatMessageIds && chatMessageIds.has(msg.memo)) return false;
  return typeof msg.content === 'string' && msg.content.trim().length > 0;
}

/**
 * Position-agnostic, preset-independent role normalization for frozen `preChat` messages.
 * Promotes eligible static/lorebook/world `user` messages in `preChat` to `role: 'system'` so
 * OpenAI-to-Gemini/Vertex proxies that cache `systemInstruction` achieve high server cache hit rates
 * regardless of where those blocks sit in any RisuAI preset.
 *
 * Modes:
 * - `'smart'`: Preserves `user` -> `assistant` few-shot/OOC dialogue pairs intact (never orphans an
 *   `assistant` reply), while promoting non-dialogue `user` runs (>= 400 chars or structural header)
 *   and large leading blocks before a paired `user` turn. Never touches multimodal, `example_*`,
 *   or live chat messages.
 * - `'all_prechat'`: Promotes every eligible `user` message in `preChat`.
 * - `'off'`: No role modification.
 */
export function measureTopSystemChars(messages) {
  const arr = Array.isArray(messages) ? messages : [];
  let chars = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]?.role !== 'system') break;
    chars += String(arr[i]?.content || '').length;
  }
  return chars;
}

export function promotePreChatMessages(
  preChatMessages,
  { mode = 'smart', hoistToTop = false, chatMessageIds = null, hasLaterNonSystem = true } = {}
) {
  let list = cloneMessages(preChatMessages);

  if (mode === 'off' || list.length === 0) {
    return {
      messages: list,
      promotedCount: 0,
      promotedChars: 0,
      hoistedCount: 0,
      topSystemChars: measureTopSystemChars(list),
    };
  }

  const promotedIndices = new Set();

  if (mode === 'all_prechat') {
    for (let i = 0; i < list.length; i++) {
      if (isPromotablePreChatUser(list[i], chatMessageIds)) {
        promotedIndices.add(i);
      }
    }
  } else {
    // `'smart'` mode: scan consecutive `role: 'user'` runs anywhere inside `preChat`
    let i = 0;
    while (i < list.length) {
      if (list[i]?.role !== 'user') {
        i += 1;
        continue;
      }
      const runStart = i;
      while (i < list.length && list[i]?.role === 'user') {
        i += 1;
      }
      const runEnd = i - 1;
      const followedByAssistant = list[runEnd + 1]?.role === 'assistant';

      // If immediately followed by an `assistant` reply in `preChat`, preserve `runEnd` as `user`
      // so the few-shot/OOC dialogue pair stays intact; still allow earlier big blocks in the run.
      const eligibleEnd = followedByAssistant ? runEnd - 1 : runEnd;
      if (eligibleEnd < runStart) continue;

      const eligible = [];
      let runChars = 0;
      let hasStructuralHeader = false;
      for (let k = runStart; k <= eligibleEnd; k++) {
        if (!isPromotablePreChatUser(list[k], chatMessageIds)) continue;
        const trimmed = list[k].content.trim();
        eligible.push(k);
        runChars += trimmed.length;
        if (STRUCTURAL_HEADER_RE.test(trimmed)) {
          hasStructuralHeader = true;
        }
      }

      if (eligible.length > 0 && (runChars >= 400 || hasStructuralHeader)) {
        for (const idx of eligible) {
          promotedIndices.add(idx);
        }
      }
    }
  }

  // Safety guard: if there are no later non-system messages in the entire request, keep at least
  // one `user` message unpromoted so providers requiring non-empty `contents[]` never reject it.
  if (!hasLaterNonSystem && promotedIndices.size > 0) {
    const anyNonSystemRemaining = list.some(
      (m, idx) => m && m.role !== 'system' && !promotedIndices.has(idx)
    );
    if (!anyNonSystemRemaining) {
      const lastPromoted = Math.max(...promotedIndices);
      promotedIndices.delete(lastPromoted);
    }
  }

  let promotedChars = 0;
  for (const idx of promotedIndices) {
    list[idx] = { ...list[idx], role: 'system' };
    promotedChars += String(list[idx].content || '').length;
  }

  // Optional top-zone consolidation (`hoistToTop`): move all non-NewChat `role: 'system'` blocks
  // located after the first non-system message (e.g. after [OOC] dialogue pairs) up into the
  // leading contiguous `system` zone while preserving exact relative order. This prevents
  // downstream triggers/formatters from rewriting mid-prompt `system` blocks back to `user`
  // and maximizes Gemini/proxy `systemInstruction` cache hits (Checkpoint #1).
  let hoistedCount = 0;
  if (hoistToTop && list.length > 1) {
    let leadingSysEnd = 0;
    while (leadingSysEnd < list.length && list[leadingSysEnd]?.role === 'system') {
      leadingSysEnd += 1;
    }
    if (leadingSysEnd < list.length) {
      const hoisted = [];
      const remaining = [];
      for (let i = leadingSysEnd; i < list.length; i++) {
        const m = list[i];
        if (m && m.role === 'system' && !isNewChatMarker(m)) {
          hoisted.push(m);
        } else {
          remaining.push(m);
        }
      }
      if (hoisted.length > 0) {
        hoistedCount = hoisted.length;
        list = [...list.slice(0, leadingSysEnd), ...hoisted, ...remaining];
      }
    }
  }

  return {
    messages: list,
    promotedCount: promotedIndices.size,
    promotedChars,
    hoistedCount,
    topSystemChars: measureTopSystemChars(list),
  };
}

/**
 * Demote any `role: 'system'` message placed AFTER the sealed leading `frozenPreChat` zone
 * (inside appended chat turns, sliding chat, or kept trailing post-chat cards) to `role: 'user'`.
 *
 * OpenAI-to-Gemini proxies extract EVERY `role: 'system'` message across the entire `messages[]`
 * array into `systemInstruction`. Leaving a newly appended turn (formatted as `role: 'system'`
 * by a preset/module) or a mutating tail card as `role: 'system'` mutates `systemInstruction` on
 * every turn, breaking Checkpoint #1 AND shifting all of `contents[]` (0.0% server cache hit even
 * at 98.5% OpenAI prefix match!). Demoting them to `role: 'user'` seals `systemInstruction`
 * byte-exact across the entire Epoch while keeping trailing instructions at their true tail position.
 */
export function sealPostPreChatSystemRoles(messages, enabled = true) {
  const list = cloneMessages(messages);
  if (!enabled || list.length === 0) {
    return { messages: list, demotedCount: 0 };
  }
  let demotedCount = 0;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m && m.role === 'system' && !isNewChatMarker(m)) {
      list[i] = { ...m, role: 'user' };
      demotedCount += 1;
    }
  }
  return { messages: list, demotedCount };
}

export const TAIL_PLAN_VERSION = 1;
const MIN_TAIL_OPTIMIZE_CHARS = 160;
export const BASELINE_TAIL_OPT_MIN_TOKENS = 1200;
export { DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS };
export const DYNAMIC_TAIL_MIN_SLOT_TOKENS = 400;

function extractOpeningMarker(firstLine) {
  const s = String(firstLine || '').trim();
  if (!s) return '';
  const xml = s.match(/^<([a-zA-Z0-9_:-]{2,40})(?:\s|>)/);
  if (xml) return `<${xml[1].toLowerCase()}>`;
  const bracket = s.match(/^(\[[^\]]{2,44}\])/);
  if (bracket) return bracket[1].toLowerCase();
  const heading = s.match(/^(#{1,4}\s+\S.{1,40})/);
  if (heading) return heading[1].toLowerCase().trim();
  return '';
}

/**
 * Build a compact structural signature for a trailing post-chat slot so an active `tailPlan`
 * keeps matching the exact same logical cards even when a transient card appears or disappears
 * and shifts `negOffset` by 1-2 slots, or when an auxiliary model rewrites opening lines.
 */
export function extractTailSlotSignature(msg) {
  const raw = typeof msg?.content === 'string' ? msg.content : '';
  const trimmed = raw.trim();
  if (!trimmed) {
    return { firstLine: '', lastLine: '', openingTag: '', headText: '', chars: 0 };
  }
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const firstLine = (lines[0] || '').replace(/\s+/g, ' ').slice(0, 120);
  const lastLine = (lines[lines.length - 1] || '').replace(/\s+/g, ' ').slice(0, 120);
  const openingTag = extractOpeningMarker(firstLine);
  const headText = trimmed.replace(/\s+/g, ' ').slice(0, 260);
  return {
    firstLine,
    lastLine,
    openingTag,
    headText,
    chars: raw.length,
  };
}

export function tailChurnKey(role, signature) {
  const line = signature?.firstLine;
  if (line && line.length >= 6) return hashText(`${role || 'user'}\0${line}`);
  if (signature?.openingTag) return hashText(`${role || 'user'}\0tag\0${signature.openingTag}`);
  return null;
}

export function tailChurnIndices(rawPost) {
  const byKey = new Map();
  rawPost.forEach((msg, i) => {
    const key = tailChurnKey(msg?.role, extractTailSlotSignature(msg));
    if (key) byKey.set(key, byKey.has(key) ? -1 : i);
  });
  return byKey;
}

export function isActiveChurnKeepValue(v) {
  return v === 'keep' || v === 'k1' || v === 'k2';
}

export function resolveChurnKeeps(rawPost, tailChurn, { includePending = false } = {}) {
  const indices = new Set();
  let tokens = 0;
  const keep = (v) => isActiveChurnKeepValue(v) || (includePending && v === 2);
  if (tailChurn && Object.values(tailChurn).some(keep)) {
    for (const [key, i] of tailChurnIndices(rawPost)) {
      if (i < 0 || !keep(tailChurn[key])) continue;
      indices.add(i);
      tokens += messageContentTokens(rawPost[i]);
    }
  }
  return { indices, tokens };
}

function tokenizeSignatureText(text) {
  const matches = String(text || '')
    .toLowerCase()
    .match(/[a-z0-9가-힣_]{2,}/g);
  return new Set(matches || []);
}

export function scoreTailSlotSignature(signature, msg) {
  if (!signature || !msg) return 0;
  const currSig = extractTailSlotSignature(msg);
  if (!signature.headText || !currSig.headText) return 0;
  if (signature.headText === currSig.headText) return 1.0;

  let score = 0;
  if (
    signature.firstLine &&
    currSig.firstLine &&
    signature.firstLine.length >= 6 &&
    signature.firstLine === currSig.firstLine
  ) {
    score = Math.max(score, 0.88);
  }

  // Structural XML / bracket / heading wrapper match (resilient even when opening prose changes)
  if (
    signature.openingTag &&
    currSig.openingTag &&
    signature.openingTag === currSig.openingTag
  ) {
    if (signature.lastLine && currSig.lastLine && signature.lastLine === currSig.lastLine) {
      score = Math.max(score, 0.82);
    } else {
      score = Math.max(score, 0.62);
    }
  }
  if (
    signature.lastLine &&
    currSig.lastLine &&
    signature.lastLine === currSig.lastLine &&
    /^<\/[a-zA-Z0-9_:-]{2,40}>$/.test(signature.lastLine)
  ) {
    score = Math.max(score, 0.78);
  }

  // Common normalized prefix ratio on the head snippet
  const a = signature.headText;
  const b = currSig.headText;
  const minLen = Math.min(a.length, b.length);
  let common = 0;
  while (common < minLen && a[common] === b[common]) common += 1;
  if (minLen >= 24) {
    score = Math.max(score, common / minLen);
  }

  // Token Jaccard on head text (robust when a small counter/timestamp mutates in line 1)
  const tokA = tokenizeSignatureText(a);
  const tokB = tokenizeSignatureText(b);
  if (tokA.size > 0 && tokB.size > 0) {
    let inter = 0;
    for (const t of tokA) {
      if (tokB.has(t)) inter += 1;
    }
    const union = tokA.size + tokB.size - inter;
    if (union > 0) {
      score = Math.max(score, inter / union);
    }
  }

  return score;
}

function findTrailingAssistantRescueIndex(
  rawPost,
  keptIndices,
  priorEndsWithAssistant = false,
  sealSystemToUser = false
) {
  if (!Array.isArray(rawPost) || rawPost.length === 0) return -1;
  const lastRaw = rawPost[rawPost.length - 1];
  if (!lastRaw || lastRaw.role === 'assistant') return -1;

  let lastKeptAsstIdx = -1;
  for (let i = keptIndices.length - 1; i >= 0; i -= 1) {
    const idx = keptIndices[i];
    if (rawPost[idx]?.role === 'assistant') {
      lastKeptAsstIdx = idx;
      break;
    }
  }
  if (lastKeptAsstIdx < 0 && !priorEndsWithAssistant) return -1;

  const anchorIdx = lastKeptAsstIdx;
  const startSearch = anchorIdx + 1;
  if (startSearch >= rawPost.length) return -1;

  const isEffectiveNonAssistantTail = (m) =>
    Boolean(
      m &&
        m.role !== 'assistant' &&
        (m.role !== 'system' || (sealSystemToUser && !isNewChatMarker(m)))
    );

  let lastNonSysIdx = -1;
  for (let i = rawPost.length - 1; i >= startSearch; i -= 1) {
    if (isEffectiveNonAssistantTail(rawPost[i])) {
      lastNonSysIdx = i;
      break;
    }
  }
  if (lastNonSysIdx >= 0) {
    const hasKeptNonSys = keptIndices.some(
      (idx) => idx > anchorIdx && isEffectiveNonAssistantTail(rawPost[idx])
    );
    return hasKeptNonSys ? -1 : lastNonSysIdx;
  }

  const hasAnyKeptAfter = keptIndices.some((idx) => idx > anchorIdx);
  return hasAnyKeptAfter ? -1 : rawPost.length - 1;
}

function applyTrailingNonAssistantGuard(
  curr,
  count,
  slots,
  candidateSlots,
  { sealSystemToUser = false, hasActiveLorebookBeforePost = false } = {}
) {
  if (!Array.isArray(slots) || slots.length === 0 || count <= 0) return 0;
  const rawPost = slots.map((s) => s.currMsg);
  const priorBeforePostIsAssistant =
    !hasActiveLorebookBeforePost && curr[curr.length - count - 1]?.role === 'assistant';
  const lockedIndices = [];
  for (let i = 0; i < slots.length; i += 1) {
    if (slots[i]?.lockedKeepAtTail) {
      lockedIndices.push(i);
    }
  }
  const rescueIdx = findTrailingAssistantRescueIndex(
    rawPost,
    lockedIndices,
    priorBeforePostIsAssistant,
    sealSystemToUser
  );
  if (rescueIdx < 0) return 0;
  const target = slots[rescueIdx];
  if (!target || target.lockedKeepAtTail) return 0;
  target.lockedKeepAtTail = true;
  target.lockReason = 'trailing_non_assistant_guard';
  const candIdx = candidateSlots.indexOf(target);
  if (candIdx >= 0) candidateSlots.splice(candIdx, 1);
  return target.estimatedTokens || 0;
}

/**
 * Inspect each slot of a detected shifted or native trailing post-chat suffix (`postCount` messages
 * at the end of `prevRawMessages` and `currRawMessages`) to deterministically lock active user turns,
 * multimodal messages, continue sentinels, and tiny cards at the tail while surfacing substantive
 * static or rolling-reference slots for Jev Call #1.
 */
export function analyzeShiftedTailSlots(
  prevRawMessages,
  currRawMessages,
  postCount,
  newTailMessages = [],
  {
    chatMessageIds = null,
    chatMeta = null,
    activeTurnIndex = -1,
    hoistToTop = false,
    hasActiveLorebookBeforePost = false,
  } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const count = Number(postCount) || 0;
  if (count <= 0 || prev.length <= count || curr.length <= count) {
    return {
      slots: [],
      candidateSlots: [],
      totalEstimatedTokens: 0,
      candidateEstimatedTokens: 0,
      activeTurnNegOffset: null,
    };
  }

  const newTailFps = new Set(
    (Array.isArray(newTailMessages) ? newTailMessages : []).map(messageFingerprint)
  );
  const slots = [];
  const candidateSlots = [];
  let totalEstimatedTokens = 0;
  let candidateEstimatedTokens = 0;
  let activeTurnNegOffset = null;

  for (let slotIdx = 0; slotIdx < count; slotIdx++) {
    const negOffset = count - slotIdx;
    const pIdx = prev.length - negOffset;
    const cIdx = curr.length - negOffset;
    const pm = prev[pIdx];
    const cm = curr[cIdx];
    const prevFp = messageFingerprint(pm);
    const currFp = messageFingerprint(cm);
    const isStatic = prevFp === currFp;
    const prevContent = typeof pm?.content === 'string' ? pm.content : '';
    const currContent = typeof cm?.content === 'string' ? cm.content : '';
    const chars = currContent.length;
    const estimatedTokens = messageContentTokens(cm);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = getTailSlotLockReason(cm) || getTailSlotLockReason(pm);

    if (
      (!isStatic && newTailFps.has(prevFp)) ||
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      (cm?.removable === true && !isRemovableMemoryCard(cm, chatMeta)) ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (lockReason) {
      lockedKeepAtTail = true;
    } else if (hasMultimodal(cm) || hasMultimodal(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm) || isContinueMessage(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isJevcacheSyntheticMessage(cm) || isNewChatMarker(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'structural_marker';
    } else if (currContent.trim().length < MIN_TAIL_OPTIMIZE_CHARS) {
      lockedKeepAtTail = true;
      lockReason = 'tiny_tail_card';
    }

    const slot = {
      slotIdx,
      negOffset,
      role: cm?.role || 'user',
      chars,
      estimatedTokens,
      isStatic,
      lockedKeepAtTail,
      lockReason,
      signature: extractTailSlotSignature(cm),
      prevContent,
      currContent,
      prevMsg: pm,
      currMsg: cm,
    };
    slots.push(slot);
    if (!lockedKeepAtTail) {
      candidateSlots.push(slot);
      candidateEstimatedTokens += estimatedTokens;
    }
  }

  const guardedShiftedTok = applyTrailingNonAssistantGuard(curr, count, slots, candidateSlots, {
    sealSystemToUser: Boolean(hoistToTop),
    hasActiveLorebookBeforePost: Boolean(hasActiveLorebookBeforePost),
  });
  if (guardedShiftedTok > 0) {
    candidateEstimatedTokens = Math.max(0, candidateEstimatedTokens - guardedShiftedTok);
  }

  return {
    slots,
    candidateSlots,
    totalEstimatedTokens,
    candidateEstimatedTokens,
    activeTurnNegOffset,
  };
}

function isInteriorAssistant(list, start, i, meta) {
  const m = list[i];
  const stored = meta?.storeTurnFingerprints;
  if (
    i >= start + 2 &&
    i + 3 < list.length &&
    !m.memo &&
    !m.removable &&
    typeof m.content === 'string' &&
    stored?.size > 0 &&
    !stored.has(`assistant\0${m.content.trim()}`) &&
    list.slice(i + 1).some((x) => x?.role === 'assistant')
  ) return true;

  // A system-led post may also contain two large assistant cards before a user footer.
  const last = list.at(-1);
  if (
    !stored?.size ||
    list[start]?.role !== 'system' ||
    i <= start ||
    i >= list.length - 1 ||
    last?.role !== 'user' ||
    last.memo ||
    last.removable ||
    isContinueMessage(last) ||
    isNewChatMarker(last) ||
    isJevcacheSyntheticMessage(last) ||
    hasMultimodal(last)
  ) return false;

  const isLargeCard = (x) =>
    x?.role === 'assistant' &&
    !x.memo &&
    !x.removable &&
    typeof x.content === 'string' &&
    getTailSlotLockReason(x) === 'assistant_tail_card' &&
    !hasMultimodal(x) &&
    !isContinueMessage(x) &&
    !isNewChatMarker(x) &&
    !isJevcacheSyntheticMessage(x) &&
    !stored.has('assistant\0' + x.content.trim()) &&
    messageContentTokens(x) >= BASELINE_TAIL_OPT_MIN_TOKENS;

  if (!isLargeCard(m)) return false;
  for (let j = start + 1; j < list.length - 1; j++) {
    if (j !== i && isLargeCard(list[j])) return true;
  }
  return false;
}

/**
 * Single-turn variant of `analyzeShiftedTailSlots` for Baseline (Turn 0) planning when a preset
 * already exposes large native `postMessages` (e.g. >1200 tok of trailing long-term memory/rules).
 * All unlocked candidates are conservatively marked `isStatic: false` (`freeze_base_and_diff`),
 * which cleanly handles both static cards (0-byte future diffs) and rolling memory (incremental diffs)
 * while eliminating the cold Turn 0 -> Turn 1 `systemInstruction` cache miss!
 */
export function analyzeSingleTurnTailSlots(
  currRawMessages,
  postCount,
  {
    chatMessageIds = null,
    chatMeta = null,
    activeTurnIndex = -1,
    chatCount = 0,
    hoistToTop = false,
    hasActiveLorebookBeforePost = false,
  } = {}
) {
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const count = Number(postCount) || 0;
  if (count <= 0 || curr.length <= count) {
    return {
      slots: [],
      candidateSlots: [],
      totalEstimatedTokens: 0,
      candidateEstimatedTokens: 0,
      activeTurnNegOffset: null,
    };
  }

  const slots = [];
  const candidateSlots = [];
  let totalEstimatedTokens = 0;
  let candidateEstimatedTokens = 0;
  let activeTurnNegOffset = null;

  for (let slotIdx = 0; slotIdx < count; slotIdx++) {
    const negOffset = count - slotIdx;
    const cIdx = curr.length - negOffset;
    const cm = curr[cIdx];
    const currContent = typeof cm?.content === 'string' ? cm.content : '';
    const chars = currContent.length;
    const estimatedTokens = messageContentTokens(cm);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = getTailSlotLockReason(cm);
    const reviewAssistant =
      lockReason === 'assistant_tail_card' &&
      chatCount > 0 &&
      activeTurnIndex === curr.length - count - 1 &&
      estimatedTokens >= BASELINE_TAIL_OPT_MIN_TOKENS &&
      isInteriorAssistant(curr, curr.length - count, cIdx, chatMeta);
    if (reviewAssistant) lockReason = null;

    if (
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      (cm?.removable === true && !isRemovableMemoryCard(cm, chatMeta)) ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (lockReason) {
      lockedKeepAtTail = true;
    } else if (hasMultimodal(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isJevcacheSyntheticMessage(cm) || isNewChatMarker(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'structural_marker';
    } else if (currContent.trim().length < MIN_TAIL_OPTIMIZE_CHARS) {
      lockedKeepAtTail = true;
      lockReason = 'tiny_tail_card';
    }

    const slot = {
      slotIdx,
      negOffset,
      role: cm?.role || 'user',
      chars,
      estimatedTokens,
      isStatic: false,
      singleTurnBaseline: true,
      reviewAssistant,
      lockedKeepAtTail,
      lockReason,
      signature: extractTailSlotSignature(cm),
      prevContent: '',
      currContent,
      prevMsg: null,
      currMsg: cm,
    };
    slots.push(slot);
    if (!lockedKeepAtTail) {
      candidateSlots.push(slot);
      candidateEstimatedTokens += estimatedTokens;
    }
  }

  const guardedSingleTok = applyTrailingNonAssistantGuard(curr, count, slots, candidateSlots, {
    sealSystemToUser: Boolean(hoistToTop),
    hasActiveLorebookBeforePost: Boolean(hasActiveLorebookBeforePost),
  });
  if (guardedSingleTok > 0) {
    candidateEstimatedTokens = Math.max(0, candidateEstimatedTokens - guardedSingleTok);
  }

  return {
    slots,
    candidateSlots,
    totalEstimatedTokens,
    candidateEstimatedTokens,
    activeTurnNegOffset,
  };
}

/**
 * Insert Jev-approved hoisted/frozen trailing tail slots into `frozenPreChat`.
 * - Slots with `hoistRole === 'system'` are promoted to `role: 'system'` and appended right at the
 *   end of the leading contiguous `system` zone when `hoistToTop` is true (preserving existing
 *   leading `system` messages byte-for-byte while enlarging `systemInstruction`).
 * - Slots with `hoistRole !== 'system'` (or when `hoistToTop` is false) are inserted right before
 *   any `[Start a new chat]` marker (or at the end of `frozenPreChat`).
 */
export function insertFrozenTailSlotsIntoPreChat(
  frozenPreChat,
  frozenTailSlots,
  hoistToTop = true
) {
  const list = cloneMessages(frozenPreChat);
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  if (slots.length === 0) {
    return {
      messages: list,
      insertedCount: 0,
      topSystemChars: measureTopSystemChars(list),
    };
  }

  // Sort in chronological tail order (highest negOffset = earliest slot first).
  const ordered = [...slots]
    .filter((s) => s && s.baseMessage)
    .sort(
      (a, b) =>
        Number(b.preferredNegOffset || b.negOffset || 0) -
        Number(a.preferredNegOffset || a.negOffset || 0)
    );

  const topSystemMsgs = [];
  const preNewChatMsgs = [];

  for (const s of ordered) {
    const cloned = cloneMessage(s.baseMessage);
    if (s.hoistRole === 'system') {
      const asSys = { ...cloned, role: 'system' };
      if (hoistToTop) {
        topSystemMsgs.push(asSys);
      } else {
        preNewChatMsgs.push(asSys);
      }
    } else {
      preNewChatMsgs.push(cloned);
    }
  }

  let out = list;
  if (topSystemMsgs.length > 0) {
    let leadingSysEnd = 0;
    while (
      leadingSysEnd < out.length &&
      out[leadingSysEnd]?.role === 'system' &&
      (preNewChatMsgs.length === 0 || !isNewChatMarker(out[leadingSysEnd]))
    ) {
      leadingSysEnd += 1;
    }
    out = [...out.slice(0, leadingSysEnd), ...topSystemMsgs, ...out.slice(leadingSysEnd)];
  }

  if (preNewChatMsgs.length > 0) {
    let newChatIdx = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (isNewChatMarker(out[i])) {
        newChatIdx = i;
        break;
      }
    }
    if (newChatIdx >= 0) {
      out = [...out.slice(0, newChatIdx), ...preNewChatMsgs, ...out.slice(newChatIdx)];
    } else {
      out = [...out, ...preNewChatMsgs];
    }
  }

  return {
    messages: out,
    insertedCount: topSystemMsgs.length + preNewChatMsgs.length,
    topSystemChars: measureTopSystemChars(out),
  };
}

/**
 * Count frozen tail slots physically inserted into `frozenPreChat` (excluding `dynamicAppend`
 * slots appended at the end of `frozenSentPrefix` after chat turns).
 */
export function countPreChatInsertedTailSlots(frozenTailSlots) {
  let count = 0;
  for (const s of Array.isArray(frozenTailSlots) ? frozenTailSlots : []) {
    if (s && !s.dynamicAppend) count += 1;
  }
  return count;
}

/**
 * Match active hoisted/frozen slots from `tailPlan` against a trailing `postMessages` slice.
 * 1. Exact `negOffset` match first when `postMessages.length === tailPlan.postCount` and role/signature agree.
 * 2. Signature fallback across `postMessages` so a transient card appearing/disappearing (shifting
 *    `negOffset` by +/-1..2) still maps every persistent memory/rule slot cleanly.
 * 2.5. Role + scale + nearby-offset fallback for large (>= 1,200-char) rolling `freeze_base_and_diff`
 *      cards whose opening prose was rewritten by an auxiliary model.
 */
export function matchTailSlotsInPostMessages(tailPlan, postMessages, ctx = null) {
  const list = Array.isArray(postMessages) ? postMessages : [];
  const matchesByNegOffset = new Map();
  const matchedPostIndices = new Set();

  if (
    !tailPlan ||
    !Array.isArray(tailPlan.slots) ||
    tailPlan.slots.length === 0 ||
    list.length === 0
  ) {
    return {
      matchesByNegOffset,
      matchedPostIndices,
      activeCount: 0,
      matchedCount: 0,
      matchedWeight: 0,
      totalWeight: 0,
      baselineActiveCount: 0,
      baselineMatchedCount: 0,
      baselineMatchedWeight: 0,
      baselineTotalWeight: 0,
    };
  }

  const activeSlots = tailPlan.slots.filter(
    (s) => s && (s.action === 'hoist_static_to_prefix' || s.action === 'freeze_base_and_diff')
  );
  if (activeSlots.length === 0) {
    return {
      matchesByNegOffset,
      matchedPostIndices,
      activeCount: 0,
      matchedCount: 0,
      matchedWeight: 0,
      totalWeight: 0,
      baselineActiveCount: 0,
      baselineMatchedCount: 0,
      baselineMatchedWeight: 0,
      baselineTotalWeight: 0,
    };
  }

  // Previous-post diff matching can pass a reduced context.
  let excluded = ctx?.churnKeepIndices;
  if (!excluded && tailPlan.slots.some((s) => s?.churnKeep)) {
    const kept = {};
    for (const s of tailPlan.slots) {
      if (s?.churnKeep) kept[tailChurnKey(s.role, s.signature)] = 'keep';
    }
    excluded = resolveChurnKeeps(list, kept).indices;
  }
  const isEligibleCandidate = (slot, idx) => {
    if (excluded?.has(idx)) return false;
    const msg = list[idx];
    if (!msg || msg.role !== slot.role) return false;
    const lock = getTailSlotLockReason(msg);
    if (slot.reviewAssistant) {
      if (
        lock === 'cache_breakpoint' ||
        idx !== slot.slotIdx ||
        (ctx?.activeNeg != null && ctx.activeNeg <= list.length) ||
        !isInteriorAssistant(list, 0, idx, ctx?.chatMeta) ||
        messageContentTokens(msg) < BASELINE_TAIL_OPT_MIN_TOKENS
      ) {
        return false;
      }
    } else if (lock) {
      return false;
    }
    if (hasMultimodal(msg) || isContinueMessage(msg) || isNewChatMarker(msg) || isJevcacheSyntheticMessage(msg)) {
      return false;
    }
    return !isProtectedTailTurn(msg, list.length - idx, ctx);
  };

  const count = list.length;
  const samePostCount = count === tailPlan.postCount;
  const unmatched = [];

  // Pass 1: exact negOffset match (when postCount matches and signature does not contradict).
  for (const s of activeSlots) {
    const expectedNeg = Number(s.preferredNegOffset || s.negOffset || 0);
    const idx = count - expectedNeg;
    if (!s.dynamicAppend && samePostCount && idx >= 0 && idx < count && !matchedPostIndices.has(idx)) {
      const msg = list[idx];
      if (isEligibleCandidate(s, idx)) {
        const hasSig = Boolean(s.signature?.headText);
        const sigScore = hasSig ? scoreTailSlotSignature(s.signature, msg) : 1;
        if (!hasSig || sigScore >= 0.35) {
          matchesByNegOffset.set(s.negOffset, idx);
          matchedPostIndices.add(idx);
          continue;
        }
      }
    }
    unmatched.push(s);
  }

  // Pass 2: signature-based match across remaining postMessages (handles +/-1..2 transient card shifts).
  const scoredPairs = [];
  for (const s of unmatched) {
    if (!s.signature?.headText) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!isEligibleCandidate(s, idx)) continue;
      const score = scoreTailSlotSignature(s.signature, msg);
      if (score >= 0.45) {
        const distPenalty = Math.abs(idx - expectedIdx) * 0.01;
        scoredPairs.push({ slot: s, idx, score: score - distPenalty });
      }
    }
  }
  scoredPairs.sort((a, b) => b.score - a.score);
  for (const pair of scoredPairs) {
    if (matchesByNegOffset.has(pair.slot.negOffset) || matchedPostIndices.has(pair.idx)) continue;
    matchesByNegOffset.set(pair.slot.negOffset, pair.idx);
    matchedPostIndices.add(pair.idx);
  }

  // Pass 2.5: role + scale + nearby-offset fallback for large (>= 1,200-char) rolling
  // `freeze_base_and_diff` cards whose opening lines were rewritten by an auxiliary LLM.
  for (const s of unmatched) {
    if (matchesByNegOffset.has(s.negOffset)) continue;
    if (s.reviewAssistant || s.action !== 'freeze_base_and_diff') continue;
    const sigChars = Number(s.signature?.chars || 0);
    if (sigChars < 1200) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    const nearbyLarge = [];
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!isEligibleCandidate(s, idx)) continue;
      const currChars = typeof msg?.content === 'string' ? msg.content.length : 0;
      if (currChars < 1200) continue;
      const scaleRatio = currChars / Math.max(1, sigChars);
      if (scaleRatio < 0.35 || scaleRatio > 2.8) continue;
      const dist = Math.abs(idx - expectedIdx);
      if (dist > 2) continue;
      const score = s.signature?.headText ? scoreTailSlotSignature(s.signature, msg) : 0;
      nearbyLarge.push({ idx, dist, score, sizeDelta: Math.abs(1 - scaleRatio) });
    }
    if (nearbyLarge.length === 0) continue;
    nearbyLarge.sort(
      (a, b) => b.score - a.score || a.dist - b.dist || a.sizeDelta - b.sizeDelta
    );
    const best = nearbyLarge[0];
    if (best.score >= 0.15 || nearbyLarge.length === 1) {
      matchesByNegOffset.set(s.negOffset, best.idx);
      matchedPostIndices.add(best.idx);
    }
  }

  // Pass 3: legacy fallback (plans without signatures when list.length >= tailPlan.postCount)
  for (const s of unmatched) {
    if (matchesByNegOffset.has(s.negOffset) || s.signature?.headText || s.dynamicAppend) continue;
    const idx = count - s.negOffset;
    if (idx >= 0 && idx < count && !matchedPostIndices.has(idx) && isEligibleCandidate(s, idx)) {
      matchesByNegOffset.set(s.negOffset, idx);
      matchedPostIndices.add(idx);
    }
  }

  let matchedWeight = 0;
  let totalWeight = 0;
  let baselineActiveCount = 0;
  let baselineMatchedCount = 0;
  let baselineMatchedWeight = 0;
  let baselineTotalWeight = 0;
  for (const s of activeSlots) {
    const w = Math.max(1, Number(s.signature?.chars || 100));
    const matched = matchesByNegOffset.has(s.negOffset);
    totalWeight += w;
    if (matched) matchedWeight += w;
    if (!s.dynamicAppend) {
      baselineActiveCount += 1;
      baselineTotalWeight += w;
      if (matched) {
        baselineMatchedCount += 1;
        baselineMatchedWeight += w;
      }
    }
  }

  return {
    matchesByNegOffset,
    matchedPostIndices,
    activeCount: activeSlots.length,
    matchedCount: matchesByNegOffset.size,
    matchedWeight,
    totalWeight,
    baselineActiveCount,
    baselineMatchedCount,
    baselineMatchedWeight,
    baselineTotalWeight,
  };
}

/**
 * Partition `postMessages` according to a validated `tailPlan`, stripping slots that were
 * hoisted/frozen into the prefix (by exact `negOffset` or signature match) while guaranteeing
 * at least one non-system message remains at the tail whenever `postMessages` contained one.
 */
export function partitionPostMessagesByTailPlan(
  postMessages,
  tailPlan,
  { hasPriorNonSystem = false, priorEndsWithAssistant = false, hoistToTop = false, ctx = null } = {}
) {
  const list = Array.isArray(postMessages) ? postMessages : [];
  if (
    !tailPlan ||
    !Array.isArray(tailPlan.slots) ||
    tailPlan.slots.length === 0 ||
    tailPlan.postCount <= 0 ||
    list.length === 0
  ) {
    const keptEstimatedTokens = historyTokens(list);
    return {
      keptPostMessages: cloneMessages(list),
      keptOriginalIndices: list.map((_, idx) => idx),
      strippedNegOffsets: [],
      matchedByNegOffset: new Map(),
      keptEstimatedTokens,
    };
  }

  const matchInfo = matchTailSlotsInPostMessages(tailPlan, list, ctx);
  const strippedPostIndices = new Set(matchInfo.matchedPostIndices);
  const negByPostIdx = new Map();
  for (const [negOffset, postIdx] of matchInfo.matchesByNegOffset.entries()) {
    negByPostIdx.set(postIdx, negOffset);
  }

  const count = list.length;
  const hadNonSystem = list.some((m) => m && m.role !== 'system');
  let keptIndices = [];
  for (let i = 0; i < count; i++) {
    if (!strippedPostIndices.has(i)) {
      keptIndices.push(i);
    }
  }

  // Safety invariant: if there is no non-system chat message earlier in the prompt (e.g. active
  // user turn resides inside `postMessages`), guarantee at least one non-system tail message remains.
  if (
    !hasPriorNonSystem &&
    hadNonSystem &&
    !keptIndices.some((idx) => list[idx] && list[idx].role !== 'system')
  ) {
    let rescueIdx = -1;
    if (Number.isInteger(tailPlan.activeTurnNegOffset)) {
      const activeIdx = count - tailPlan.activeTurnNegOffset;
      if (activeIdx >= 0 && activeIdx < count && list[activeIdx]?.role !== 'system') {
        rescueIdx = activeIdx;
      }
    }
    if (rescueIdx < 0) {
      for (let i = count - 1; i >= 0; i--) {
        if (list[i] && list[i].role !== 'system') {
          rescueIdx = i;
          break;
        }
      }
    }
    if (rescueIdx >= 0) {
      strippedPostIndices.delete(rescueIdx);
      const rescuedNeg = negByPostIdx.get(rescueIdx);
      if (rescuedNeg !== undefined) {
        matchInfo.matchesByNegOffset.delete(rescuedNeg);
        negByPostIdx.delete(rescueIdx);
      }
      keptIndices = [];
      for (let i = 0; i < count; i++) {
        if (!strippedPostIndices.has(i)) keptIndices.push(i);
      }
    }
  }

  const trailingRescueIdx = findTrailingAssistantRescueIndex(
    list,
    keptIndices,
    priorEndsWithAssistant,
    Boolean(hoistToTop)
  );
  if (trailingRescueIdx >= 0) {
    strippedPostIndices.delete(trailingRescueIdx);
    const rescuedNeg = negByPostIdx.get(trailingRescueIdx);
    if (rescuedNeg !== undefined) {
      matchInfo.matchesByNegOffset.delete(rescuedNeg);
      negByPostIdx.delete(trailingRescueIdx);
    }
    keptIndices = [];
    for (let i = 0; i < count; i++) {
      if (!strippedPostIndices.has(i)) keptIndices.push(i);
    }
  }

  const keptPostMessages = keptIndices.map((idx) => cloneMessage(list[idx]));
  const strippedNegOffsets = [];
  for (let i = 0; i < count; i++) {
    if (strippedPostIndices.has(i)) {
      const neg = negByPostIdx.get(i);
      if (neg !== undefined) strippedNegOffsets.push(neg);
    }
  }
  const keptEstimatedTokens = historyTokens(keptPostMessages);

  return {
    keptPostMessages,
    keptOriginalIndices: keptIndices,
    strippedNegOffsets,
    matchedByNegOffset: matchInfo.matchesByNegOffset,
    keptEstimatedTokens,
  };
}

/**
 * Append-in-place dynamic tail slot freezing (`v0.3.10`):
 * When a brand-new heavy non-chat card (e.g. an 8,251-tok rolling memory card or 2,128-tok card
 * absent at Baseline Turn 0) appears mid-Epoch in `postMessages` and pushes `keptEstimatedTokens`
 * above `DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS` (1,500 tok, safely beneath the 2,049-tok deadzone),
 * freeze that card at the END of this turn's `frozenSentPrefix` (sealed as `role: 'user'` when
 * `hoistToTop` is active) instead of leaving it in `keptPostMessages`.
 *
 * - Current turn keeps the previous turn's prefix 100% byte-identical (zero cache loss!).
 * - Current turn's trailing divergence (`keptEstimatedTokens`) immediately drops below 1,500 tok,
 *   preventing the 2,049-token deadzone failure on the NEXT turn!
 * - On all subsequent turns, the dynamically frozen slot is stripped from `keptPostMessages` and
 *   diffed incrementally via `extractFrozenTailSlotDiffs` (zero extra Jev layout calls!).
 */
export function freezeHeavyKeptTailSlots(
  rawPostMessages,
  postPart,
  {
    activeTailPlan = null,
    activeFrozenTailSlots = [],
    churnKeepIndices = null,
    churnKeepTokens = 0,
    hasPriorNonSystem = false,
    priorEndsWithAssistant = false,
    chatMessageIds = null,
    chatMeta = null,
    activeTurnIndexInPost = -1,
    hoistToTop = true,
    churnModes = null,
    nowMs = Date.now(),
    deadzoneBudgetTokens = DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS,
    minSlotTokens = DYNAMIC_TAIL_MIN_SLOT_TOKENS,
  } = {}
) {
  const rawList = Array.isArray(rawPostMessages) ? rawPostMessages : [];
  const keptIndices = Array.isArray(postPart?.keptOriginalIndices)
    ? postPart.keptOriginalIndices
    : rawList.map((_, idx) => idx);
  const keptEstimatedTokens = Number(postPart?.keptEstimatedTokens || 0);

  if (
    rawList.length === 0 ||
    keptIndices.length === 0 ||
    keptEstimatedTokens <= deadzoneBudgetTokens
  ) {
    return {
      changed: false,
      nextTailPlan: activeTailPlan,
      nextFrozenTailSlots: activeFrozenTailSlots,
      newlyFrozenSlots: [],
      appendedMessages: [],
      dynamicSealedCount: 0,
      keptPostMessages: Array.isArray(postPart?.keptPostMessages)
        ? postPart.keptPostMessages
        : cloneMessages(rawList),
      keptOriginalIndices: keptIndices,
      keptEstimatedTokens,
    };
  }

  const explicitKeepSlots = Array.isArray(activeTailPlan?.slots)
    ? activeTailPlan.slots.filter((s) => s && !s.churnKeep && s.action === 'keep_at_tail')
    : [];
  const isUnevaluatedKeepSlot = (ks) =>
    Boolean(
      ks &&
        ks.locked !== true &&
        (ks.unevaluated ?? (ks.lockReason == null && ks.actionConfidence === undefined))
    );
  const unevaluatedKeepSlots = explicitKeepSlots.filter(isUnevaluatedKeepSlot);
  const hasChurnModes = Boolean(churnModes && typeof churnModes === 'object' && Object.keys(churnModes).length > 0);
  const currChurnByKey = unevaluatedKeepSlots.length > 0 || hasChurnModes ? tailChurnIndices(rawList) : null;

  const findUniqueUnevaluatedSlot = (rawMsg, kIdx) => {
    if (!unevaluatedKeepSlots.length || rawMsg?.role !== 'system') return null;
    const key = tailChurnKey(rawMsg.role, extractTailSlotSignature(rawMsg));
    if (key && currChurnByKey?.get(key) === kIdx) {
      const keyMatches = unevaluatedKeepSlots.filter(
        (ks) => ks.role === 'system' && tailChurnKey(ks.role, ks.signature) === key
      );
      if (keyMatches.length === 1) return keyMatches[0];
    }
    const sigMatches = unevaluatedKeepSlots.filter(
      (ks) =>
        ks.role === 'system' &&
        ks.signature?.headText &&
        scoreTailSlotSignature(ks.signature, rawMsg) >= 0.85
    );
    return sigMatches.length === 1 ? sigMatches[0] : null;
  };

  const matchesExplicitKeepWithoutBalloon = (rawMsg, kIdx, tok, approved) => {
    if (explicitKeepSlots.length === 0) return false;
    const currChars = typeof rawMsg?.content === 'string' ? rawMsg.content.length : 0;
    const rawNeg = rawList.length - kIdx;
    for (const ks of explicitKeepSlots) {
      if (ks === approved) continue;
      if (ks.lockReason === 'active_turn_slot' && isRemovableMemoryCard(rawMsg, chatMeta)) continue;
      if (ks.role && rawMsg.role !== ks.role) continue;
      if (rawMsg.role === 'system' && isUnevaluatedKeepSlot(ks)) {
        continue;
      }
      let matched = false;
      if (ks.signature?.headText) {
        if (scoreTailSlotSignature(ks.signature, rawMsg) >= 0.45) matched = true;
      } else if (rawList.length === activeTailPlan?.postCount && ks.negOffset === rawNeg) {
        matched = true;
      }
      if (!matched) continue;
      const plannedChars = Number(ks.signature?.chars || 0);
      const ballooned = plannedChars > 0 && tok >= 1200 && currChars >= plannedChars * 3;
      if (!ballooned) return true;
    }
    return false;
  };

  const candidates = [];
  for (let pos = 0; pos < keptIndices.length; pos++) {
    const kIdx = keptIndices[pos];
    if (churnKeepIndices?.has(kIdx)) continue;
    const rawMsg = rawList[kIdx];
    if (!rawMsg) continue;
    const content = typeof rawMsg.content === 'string' ? rawMsg.content : '';
    const tok = estimateTokens(content);
    const approved =
      rawMsg.role === 'system' &&
      explicitKeepSlots.find(
        (s) =>
          s.budgetHash &&
          s.signature?.chars > 0 &&
          content.length >= s.signature.chars &&
          (s.slotIdx === kIdx || s.negOffset === rawList.length - kIdx) &&
          hashText(content.slice(0, s.signature.chars)) === s.budgetHash
      );
    if (tok < minSlotTokens && !approved) continue;
    if (kIdx === activeTurnIndexInPost) continue;
    if (getTailSlotLockReason(rawMsg)) continue;
    if (rawMsg.removable === true && !isRemovableMemoryCard(rawMsg, chatMeta)) continue;
    if (typeof rawMsg.memo === 'string' && chatMessageIds && chatMessageIds.has(rawMsg.memo)) {
      continue;
    }
    if (
      hasMultimodal(rawMsg) ||
      isContinueMessage(rawMsg) ||
      isNewChatMarker(rawMsg) ||
      isJevcacheSyntheticMessage(rawMsg)
    ) {
      continue;
    }
    if (matchesExplicitKeepWithoutBalloon(rawMsg, kIdx, tok, approved)) continue;
    const recoveredSlot = findUniqueUnevaluatedSlot(rawMsg, kIdx);
    const rawKey =
      rawMsg.role === 'system' ? tailChurnKey(rawMsg.role, extractTailSlotSignature(rawMsg)) : '';
    const churnMode =
      rawKey && currChurnByKey?.get(rawKey) === kIdx && churnModes?.[rawKey] != null
        ? churnModes[rawKey]
        : null;
    const replacedPlaceholderIdx = recoveredSlot
      ? (activeTailPlan?.slots || []).indexOf(recoveredSlot)
      : -1;
    candidates.push({
      pos,
      kIdx,
      rawMsg,
      tok,
      updateMode: approved?.updateMode ?? recoveredSlot?.updateMode ?? churnMode ?? null,
      replacedPlaceholderIdx,
    });
  }

  if (candidates.length === 0) {
    return {
      changed: false,
      nextTailPlan: activeTailPlan,
      nextFrozenTailSlots: activeFrozenTailSlots,
      newlyFrozenSlots: [],
      appendedMessages: [],
      dynamicSealedCount: 0,
      keptPostMessages: postPart.keptPostMessages,
      keptOriginalIndices: keptIndices,
      keptEstimatedTokens,
    };
  }

  // Greedily freeze largest deadzone-busting cards first until kept tail fits safely under budget.
  candidates.sort((a, b) => b.tok - a.tok || a.kIdx - b.kIdx);
  const hadNonSystemInKept = keptIndices.some((idx) => rawList[idx] && rawList[idx].role !== 'system');
  let remainingNonSystemCount = keptIndices.filter(
    (idx) => rawList[idx] && rawList[idx].role !== 'system'
  ).length;
  let remainingTokens = Math.max(0, keptEstimatedTokens - churnKeepTokens);
  const chosen = [];
  const chosenIdxSet = new Set();

  for (const cand of candidates) {
    if (remainingTokens <= deadzoneBudgetTokens) break;
    const isNonSys = cand.rawMsg.role !== 'system';
    if (!hasPriorNonSystem && hadNonSystemInKept && isNonSys && remainingNonSystemCount <= 1) {
      continue;
    }
    const nextKept = keptIndices.filter((idx) => idx !== cand.kIdx && !chosenIdxSet.has(idx));
    if (
      findTrailingAssistantRescueIndex(
        rawList,
        nextKept,
        priorEndsWithAssistant,
        Boolean(hoistToTop)
      ) >= 0
    ) {
      continue;
    }
    chosen.push(cand);
    chosenIdxSet.add(cand.kIdx);
    remainingTokens = Math.max(0, remainingTokens - cand.tok);
    if (isNonSys) remainingNonSystemCount -= 1;
  }

  if (chosen.length === 0) {
    return {
      changed: false,
      nextTailPlan: activeTailPlan,
      nextFrozenTailSlots: activeFrozenTailSlots,
      newlyFrozenSlots: [],
      appendedMessages: [],
      dynamicSealedCount: 0,
      keptPostMessages: postPart.keptPostMessages,
      keptOriginalIndices: keptIndices,
      keptEstimatedTokens,
    };
  }

  // Restore original chronological tail order when appending into frozenSentPrefix.
  chosen.sort((a, b) => a.kIdx - b.kIdx);
  const chosenRawIdxSet = new Set(chosen.map((c) => c.kIdx));

  const nextTailPlan = activeTailPlan
    ? JSON.parse(JSON.stringify(activeTailPlan))
    : {
        version: TAIL_PLAN_VERSION,
        source: 'dynamic_tail',
        postCount: rawList.length,
        activeTurnNegOffset:
          activeTurnIndexInPost >= 0 ? rawList.length - activeTurnIndexInPost : null,
        createdAtMs: nowMs,
        slots: [],
      };
  delete nextTailPlan.singleTurnInputHash;
  const hadActiveSlots = Boolean(
    activeTailPlan?.slots?.some(
      (s) => s && (s.action === 'freeze_base_and_diff' || s.action === 'hoist_static_to_prefix')
    )
  );
  if (activeTailPlan && !hadActiveSlots && nextTailPlan.postCount > rawList.length) {
    nextTailPlan.postCount = rawList.length;
    nextTailPlan.activeTurnNegOffset =
      activeTurnIndexInPost >= 0 ? rawList.length - activeTurnIndexInPost : null;
  }
  const nextFrozenTailSlots = Array.isArray(activeFrozenTailSlots)
    ? JSON.parse(JSON.stringify(activeFrozenTailSlots))
    : [];

  let maxSlotId = 100;
  for (const s of nextTailPlan.slots || []) {
    if (Number.isInteger(s?.negOffset) && s.negOffset > maxSlotId) maxSlotId = s.negOffset;
  }
  for (const s of nextFrozenTailSlots) {
    if (Number.isInteger(s?.negOffset) && s.negOffset > maxSlotId) maxSlotId = s.negOffset;
  }

  const replacedPlaceholderIndices = new Set(
    chosen
      .map((c) => c.replacedPlaceholderIdx)
      .filter((idx) => Number.isInteger(idx) && idx >= 0)
  );
  if (replacedPlaceholderIndices.size > 0 && Array.isArray(nextTailPlan.slots)) {
    nextTailPlan.slots = nextTailPlan.slots.filter((_, idx) => !replacedPlaceholderIndices.has(idx));
  }

  const newlyFrozenSlots = [];
  const rawToAppend = [];

  for (const cand of chosen) {
    maxSlotId += 1;
    const slotNeg = maxSlotId;
    const preferredNegOffset = rawList.length - cand.kIdx;
    const signature = extractTailSlotSignature(cand.rawMsg);
    const hoistRole = cand.rawMsg.role === 'system' ? 'system' : 'keep_role';
    const planSlot = {
      slotIdx: nextTailPlan.slots.length,
      negOffset: slotNeg,
      preferredNegOffset,
      role: cand.rawMsg.role || 'user',
      isStatic: false,
      action: 'freeze_base_and_diff',
      hoistRole,
      dynamicAppend: true,
      signature,
      updateMode: cand.updateMode,
      actionConfidence: 1,
      recencyProb: 0.2,
    };
    const frozenSlot = {
      slotIdx: planSlot.slotIdx,
      negOffset: slotNeg,
      preferredNegOffset,
      role: planSlot.role,
      action: 'freeze_base_and_diff',
      hoistRole,
      dynamicAppend: true,
      signature,
      updateMode: planSlot.updateMode,
      baseMessage: cloneMessage(cand.rawMsg),
    };
    nextTailPlan.slots.push(planSlot);
    nextFrozenTailSlots.push(frozenSlot);
    newlyFrozenSlots.push(frozenSlot);
    rawToAppend.push(cloneMessage(cand.rawMsg));
  }

  // Seal appended baseline copies as `role: 'user'` when `hoistToTop` is active so Gemini
  // `systemInstruction` stays 100% byte-identical across the entire Epoch!
  const sealedAppended = sealPostPreChatSystemRoles(rawToAppend, hoistToTop);

  const nextKeptOriginalIndices = [];
  const nextKeptRaw = [];
  for (const kIdx of keptIndices) {
    if (!chosenRawIdxSet.has(kIdx)) {
      nextKeptOriginalIndices.push(kIdx);
      nextKeptRaw.push(cloneMessage(rawList[kIdx]));
    }
  }
  const sealedKept = sealPostPreChatSystemRoles(nextKeptRaw, hoistToTop);
  const nextKeptEstimatedTokens = historyTokens(sealedKept.messages);

  return {
    changed: true,
    nextTailPlan,
    nextFrozenTailSlots,
    newlyFrozenSlots,
    appendedMessages: sealedAppended.messages,
    dynamicSealedCount: sealedAppended.demotedCount,
    keptPostMessages: sealedKept.messages,
    keptOriginalIndices: nextKeptOriginalIndices,
    keptEstimatedTokens: nextKeptEstimatedTokens,
    sealedPostCount: sealedKept.demotedCount,
  };
}

/**
 * Verify whether an existing `tailPlan` still structurally matches `currRawMessages` and `postCount`.
 * Supports signature-based matching when transient cards shift `postCount` by +/-1..2 slots, while
 * strictly preserving exact-offset validation for legacy plans without signatures.
 * Transient `dynamicAppend` slots disappearing later never invalidate a valid baseline `tailPlan`.
 */
export function validateTailPlan(tailPlan, currRawMessages, postCount, ctx = null, diagOut = null) {
  const fail = (reason) => {
    if (diagOut) diagOut.reason = reason;
    return false;
  };
  if (
    !tailPlan ||
    tailPlan.version !== TAIL_PLAN_VERSION ||
    !Array.isArray(tailPlan.slots) ||
    !Number.isInteger(tailPlan.postCount) ||
    tailPlan.postCount <= 0 ||
    !Number.isInteger(postCount) ||
    postCount <= 0
  ) {
    return fail('invalid_args');
  }
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (curr.length <= postCount + 1) return fail('too_short');
  const currPart = partitionMessages(curr, ctx?.chatMessageIds || null, ctx?.chatMeta || null);
  const exceptIdx =
    currPart.fixedPostCount > 0 && currPart.fixedPostCount === postCount ? currPart.chatEnd : -1;
  if (cutsSystemTurn(curr, postCount, ctx?.chatMessageIds || null, exceptIdx)) {
    return fail('cuts_system_turn');
  }

  const activeSlots = tailPlan.slots.filter(
    (s) => s && (s.action === 'hoist_static_to_prefix' || s.action === 'freeze_base_and_diff')
  );
  if (activeSlots.length === 0) return postCount >= tailPlan.postCount || fail('post_shrunk');

  const hasSignatures = activeSlots.some((s) => Boolean(s.signature?.headText));
  if (!hasSignatures) {
    if (postCount < tailPlan.postCount || curr.length <= tailPlan.postCount + 1) {
      return fail('post_shrunk');
    }
    for (const s of activeSlots) {
      if (!Number.isInteger(s.negOffset) || s.negOffset < 1 || s.negOffset > tailPlan.postCount) {
        return fail('legacy_slot_mismatch');
      }
      const cm = curr[curr.length - s.negOffset];
      if (!cm || isProtectedTailTurn(cm, s.negOffset, ctx)) return fail('legacy_slot_mismatch');
      if (cm.role !== s.role) return fail('role_changed');
      if (getTailSlotLockReason(cm) || hasMultimodal(cm) || isContinueMessage(cm) || isNewChatMarker(cm)) {
        return fail('legacy_slot_mismatch');
      }
    }
    if (!ctx?.hasTrailingContinueSentinel) {
      const legacyPost = curr.slice(-postCount);
      const legacyStripped = new Set(activeSlots.map((s) => postCount - s.negOffset));
      const legacyKept = [];
      for (let i = 0; i < legacyPost.length; i += 1) {
        if (!legacyStripped.has(i)) legacyKept.push(i);
      }
      if (
        findTrailingAssistantRescueIndex(
          legacyPost,
          legacyKept,
          !ctx?.hasActiveLorebookBeforePost &&
            curr[curr.length - postCount - 1]?.role === 'assistant',
          Boolean(ctx?.hoistToTop)
        ) >= 0
      ) {
        return fail('trailing_assistant_exposed');
      }
    }
    return true;
  }

  const postSlice = curr.slice(-postCount);
  const matchInfo = matchTailSlotsInPostMessages(tailPlan, postSlice, ctx);
  if (!ctx?.hasTrailingContinueSentinel) {
    const keptPostIndices = [];
    for (let i = 0; i < postSlice.length; i += 1) {
      if (!matchInfo.matchedPostIndices.has(i)) keptPostIndices.push(i);
    }
    if (
      findTrailingAssistantRescueIndex(
        postSlice,
        keptPostIndices,
        !ctx?.hasActiveLorebookBeforePost &&
          curr[curr.length - postCount - 1]?.role === 'assistant',
        Boolean(ctx?.hoistToTop)
      ) >= 0
    ) {
      return fail('trailing_assistant_exposed');
    }
  }

  // If a previously frozen slot is still present in `postSlice` but newly carries a cache
  // breakpoint (`cachePoint`/`cache_control`), invalidate the plan so it rebases cleanly
  // instead of duplicating the frozen `#1 system` copy alongside the live tail copy.
  for (const s of activeSlots) {
    if (matchInfo.matchesByNegOffset.has(s.negOffset)) continue;
    if (s.reviewAssistant) return fail('review_assistant_missing');
    const lockedStillPresent = postSlice.some(
      (m, idx) =>
        !matchInfo.matchedPostIndices.has(idx) &&
        m?.role === s.role &&
        getTailSlotLockReason(m) === 'cache_breakpoint' &&
        (!s.signature?.headText || scoreTailSlotSignature(s.signature, m) >= 0.45)
    );
    if (lockedStillPresent) return fail('cache_breakpoint_added');
    const roleChangedStillPresent = postSlice.some(
      (m, idx) =>
        !matchInfo.matchedPostIndices.has(idx) &&
        m?.role !== s.role &&
        Boolean(s.signature?.headText) &&
        scoreTailSlotSignature(s.signature, m) >= 0.65
    );
    if (roleChangedStillPresent) return fail('role_changed');
  }

  if (
    !matchInfo.baselineActiveCount &&
    ctx?.activeNeg === postCount + 1 &&
    tailPlan.source !== 'shifted_post'
  ) {
    return true;
  }

  // Judge structural validity primarily against baseline (non-dynamic) slots when any exist, so
  // a transient mid-Epoch card dynamically frozen on Turn T and absent on Turn T+2 never invalidates
  // the baseline tailPlan!
  const checkActive =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineActiveCount : matchInfo.activeCount;
  const checkMatched =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineMatchedCount : matchInfo.matchedCount;
  const checkMatchedWeight =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineMatchedWeight : matchInfo.matchedWeight;
  const checkTotalWeight =
    matchInfo.baselineActiveCount > 0 ? matchInfo.baselineTotalWeight : matchInfo.totalWeight;

  if (checkMatched === 0) return fail('coverage_low');
  if (checkMatched === checkActive) return true;
  // Allow 1-2 transient cards (e.g. conditional lorebook) to disappear without invalidating the
  // entire Epoch tailPlan as long as the majority of frozen slots (>= 50% count AND >= 60% weight)
  // still match cleanly inside `postSlice`.
  return (
    (checkMatched >= Math.ceil(checkActive * 0.5) &&
      checkMatchedWeight >= checkTotalWeight * 0.6) ||
    fail('coverage_low')
  );
}

export function getSlidingAnchor(state) {
  const turns = state?.ledger?.turns;
  const active = state?.lastActiveUserId;
  if (state?.historyCutoff?.chapters) return active;
  return active && turns?.at(-1)?.id === active && turns.some((t) => t?.pinnedToPrefix)
    ? active
    : null;
}

// An edit changes an anonymous ID. Require an unchanged history before the active turn.
function isAnonymousActiveReplacement(prev, curr, prevCount, currCount, slidingAnchor) {
  if (prev.length < 2 || prev.length !== curr.length) return false;
  if (prevCount > 0 && currCount > 0 && prevCount !== currCount) return false;
  const a = prev.at(-1);
  const b = curr.at(-1);
  return a.id !== slidingAnchor && a.id !== b.id &&
    a.id.startsWith('anon:') && b.id.startsWith('anon:') &&
    a.index === b.index && a.msg.role === b.msg.role &&
    !isContinueMessage(a.msg) && !isContinueMessage(b.msg) &&
    prev.slice(0, -1).every(({ id, fp }, i) => id === curr[i].id && fp === curr[i].fp);
}

function isMinorInPlaceAnonOpeningMutation(prev, curr, prevCount, currCount, slidingAnchor) {
  if (!Array.isArray(prev) || !Array.isArray(curr) || prev.length < 3 || curr.length <= prev.length) {
    return false;
  }
  if (prevCount > 0 && currCount > 0 && currCount <= prevCount) return false;
  const a = prev[0];
  const b = curr[0];
  if (
    !a ||
    !b ||
    a.id === slidingAnchor ||
    a.id === b.id ||
    !a.id.startsWith('anon:') ||
    !b.id.startsWith('anon:') ||
    a.index !== b.index ||
    a.msg?.role !== b.msg?.role ||
    (a.msg.role !== 'assistant' && a.msg.role !== 'user') ||
    a.msg?.memo !== b.msg?.memo ||
    !prev[1]?.id ||
    !curr[1]?.id ||
    prev[1].id !== curr[1].id ||
    hasMultimodal(a.msg) ||
    hasMultimodal(b.msg) ||
    cacheStamp(a.msg) ||
    cacheStamp(b.msg) ||
    isContinueMessage(a.msg) ||
    isContinueMessage(b.msg) ||
    typeof a.msg.content !== 'string' ||
    typeof b.msg.content !== 'string'
  ) {
    return false;
  }
  const sa = a.msg.content;
  const sb = b.msg.content;
  const maxLen = Math.max(sa.length, sb.length);
  if (maxLen <= 0) return false;
  const minLen = Math.min(sa.length, sb.length);
  let lcp = 0;
  while (lcp < minLen && sa[lcp] === sb[lcp]) lcp += 1;
  let lcs = 0;
  while (lcs < minLen - lcp && sa[sa.length - 1 - lcs] === sb[sb.length - 1 - lcs]) lcs += 1;
  if ((lcp + lcs) / maxLen < 0.75) return false;
  if (prev.at(-1).id.startsWith('anon:')) {
    const growth = curr.length - prev.length;
    if (
      (growth !== 1 && growth !== 2) ||
      !prev.slice(1).every((pe, k) => pe.id === curr[k + 1]?.id && pe.fp === curr[k + 1]?.fp)
    ) {
      return false;
    }
  }
  return true;
}

function inspectDeletedPriorLiveChat(
  prevState,
  prevById,
  currById,
  allStoreIds,
  disabledStoreIds,
  chatIdToIndex,
  minCurrStoreIdx
) {
  let hasAnyDeleted = false;
  let missingFromPrevCount = 0;
  if (!prevState || !allStoreIds || allStoreIds.size === 0) {
    return { hasAnyDeleted, missingFromPrevCount };
  }
  const priorIds = new Set([
    ...Object.keys(prevState.lastUserDbHashes || {}),
    ...Object.keys(prevState.chapterSourceHashes || {}),
    ...(Array.isArray(prevState.lastVisibleChatIds) ? prevState.lastVisibleChatIds : []),
  ]);
  for (const id of priorIds) {
    if (!id || currById.has(id)) continue;
    let deleted = false;
    if (!allStoreIds.has(id)) {
      deleted = true;
    } else if (disabledStoreIds && disabledStoreIds.has(id)) {
      const storeIdx = chatIdToIndex && chatIdToIndex.has(id) ? chatIdToIndex.get(id) : null;
      if (storeIdx === null || storeIdx >= minCurrStoreIdx) deleted = true;
    }
    if (!deleted) continue;
    hasAnyDeleted = true;
    if (!prevById.has(id)) missingFromPrevCount += 1;
  }
  return { hasAnyDeleted, missingFromPrevCount };
}

export function detectReroll(messages, prevScopeState, chatMessageIds, chatMeta = null) {
  if (!prevScopeState || !prevScopeState.ledger) return { isReroll: false, sameUserContent: false };
  const activeTurn = findActiveTurn(messages, chatMessageIds, chatMeta);
  if (!activeTurn) return { isReroll: false, sameUserContent: false };

  // 1. Live RisuAI DB guard: if chat.message grew since the previous request,
  //    a brand new message was added -> NEVER a reroll!
  const currStoreCount = Number(chatMeta?.storeMessageCount || 0);
  const prevStoreCount = Number(prevScopeState.lastStoreMessageCount || 0);
  if (prevStoreCount > 0 && currStoreCount > prevStoreCount) {
    return { isReroll: false, sameUserContent: false };
  }

  const turns = Array.isArray(prevScopeState.ledger.turns) ? prevScopeState.ledger.turns : [];
  // 2. Compare chat window structure against prevScopeState.lastRawMessages:
  //    a genuine reroll never grows the chat tail, never slides the window forward,
  //    and never changes the preceding message right before the active turn.
  if (Array.isArray(prevScopeState.lastRawMessages) && prevScopeState.lastRawMessages.length > 0) {
    if (
      messages.length > prevScopeState.lastRawMessages.length &&
      detectShiftedPostSuffix(prevScopeState.lastRawMessages, messages, chatMessageIds).postCount > 0
    ) {
      return { isReroll: false, sameUserContent: false };
    }

    const prevPart = partitionMessages(prevScopeState.lastRawMessages, chatMessageIds, chatMeta);
    const currPart = partitionMessages(messages, chatMessageIds, chatMeta);
    const prevEntries = buildDisambiguatedEntries(prevScopeState.lastRawMessages, prevPart);
    const currEntries = buildDisambiguatedEntries(messages, currPart);

    if (currEntries.length > prevEntries.length) {
      return { isReroll: false, sameUserContent: false };
    }

    const prevLast = prevEntries.length > 0 ? prevEntries[prevEntries.length - 1] : null;
    const currLast = currEntries.length > 0 ? currEntries[currEntries.length - 1] : null;
    if (prevLast && currLast && prevLast.id !== currLast.id) {
      if (isAnonymousActiveReplacement(
        prevEntries, currEntries, prevStoreCount, currStoreCount, getSlidingAnchor(prevScopeState)
      )) {
        return {
          isReroll: true,
          sameUserContent: false,
          turnId: activeTurn.id,
          turnIndex: turns.at(-1)?.id === prevLast.id ? turns.length - 1 : -1,
        };
      }
      return { isReroll: false, sameUserContent: false };
    }

    // Check preceding chat turn right before the active turn (catches repeated identical
    // user text like "다음 이어서 계속" when memo was stripped to an `anon:` hash!).
    const prevBefore = prevEntries.length >= 2 ? prevEntries[prevEntries.length - 2] : null;
    const currBefore = currEntries.length >= 2 ? currEntries[currEntries.length - 2] : null;
    if (prevBefore && currBefore && (prevBefore.id !== currBefore.id || prevBefore.fp !== currBefore.fp)) {
      return { isReroll: false, sameUserContent: false };
    }

    // Check if the first previous chat entry disappeared (sliding window advanced -> NOT a reroll!)
    if (prevEntries.length >= 2 && currEntries.length >= 2) {
      const currIdSet = new Set(currEntries.map((e) => e.id));
      if (!currIdSet.has(prevEntries[0].id)) {
        return { isReroll: false, sameUserContent: false };
      }
    }
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  if (lastTurn && lastTurn.id && lastTurn.id === activeTurn.id) {
    return {
      isReroll: true,
      sameUserContent: lastTurn.messageHash === activeTurn.messageHash,
      turnId: activeTurn.id,
      turnIndex: turns.length - 1,
    };
  }

  // Also check against previous raw snapshot's last active turn even when no delta turn was recorded yet.
  if (prevScopeState.lastActiveUserId && prevScopeState.lastActiveUserId === activeTurn.id) {
    return {
      isReroll: true,
      sameUserContent: prevScopeState.lastActiveUserHash === activeTurn.messageHash,
      turnId: activeTurn.id,
      turnIndex: -1,
    };
  }

  return { isReroll: false, sameUserContent: false };
}

export function buildDisambiguatedEntries(rawMessages, part) {
  const seenCounts = new Map();
  return part.chatIndices.map((idx) => {
    const m = rawMessages[idx];
    const baseId = part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx);
    let id = baseId;
    if (baseId.startsWith('anon:')) {
      const cnt = (seenCounts.get(baseId) || 0) + 1;
      seenCounts.set(baseId, cnt);
      id = cnt === 1 ? baseId : `${baseId}#${cnt}`;
    }
    return { index: idx, id, fp: messageFingerprint(m), msg: m };
  });
}

// Only retain an omitted prompt while its original rendered text is still verifiable.
export function frozenUserMatches(state, id, contentHash, turn) {
  const user = state.frozenSentPrefix?.find((m) => m.memo === id);
  if (
    !user ||
    user.role !== 'user' ||
    typeof user.content !== 'string' ||
    hasMultimodal(user) ||
    cacheStamp(user)
  ) {
    return false;
  }
  if (!turn) return hashText(user.content) === contentHash;
  if (!turn.text) return false;
  const suffix = '\n\n' + turn.text;
  if (user.content.endsWith(suffix)) {
    return hashText(user.content.slice(0, -suffix.length)) === contentHash;
  }
  return (
    hashText(user.content) === contentHash &&
    state.frozenSentPrefix.some((m) => m.name === DELTA_MSG_NAME && m.content === turn.text)
  );
}

export function collectVisibleUserDbHashes(messages, meta) {
  if (!Array.isArray(messages) || !meta?.chatIdToHash?.size) return null;
  const out = {};
  let count = 0;
  for (const m of messages) {
    if (!m || m.role !== 'user' || typeof m.memo !== 'string') continue;
    const id = m.memo.trim();
    if (!id || !meta.chatIdToHash.has(id)) continue;
    out[id] = meta.chatIdToHash.get(id);
    count += 1;
  }
  return count > 0 ? out : null;
}

export function collectVisibleChatDbIds(messages, meta) {
  if (!Array.isArray(messages) || !meta?.allChatIds?.size) return null;
  const seen = new Set();
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.memo !== 'string') continue;
    const id = m.memo.trim();
    if (!id || !meta.allChatIds.has(id)) continue;
    seen.add(id);
  }
  return seen.size > 0 ? [...seen] : null;
}

export function inspectPreservedHiddenUsers(state, meta, messages) {
  const users = state?.preservedHiddenUsers;
  if (!users?.length) return null;
  if (!meta?.allChatIds || !meta.disabledChatIds) return 'hidden_user_state_changed';
  if (users.some(({ id }) => !meta.allChatIds.has(id) || meta.disabledChatIds.has(id))) {
    return 'past_chat_deleted';
  }
  return users.some(
    ({ id, sourceHash }) =>
      meta.chatIdToHash?.get(id) !== sourceHash || messages.some((m) => m.memo === id)
  )
    ? 'hidden_user_state_changed'
    : null;
}

export function hasStalePreservedHiddenUsers(state, meta, messages) {
  return inspectPreservedHiddenUsers(state, meta, messages) !== null;
}

function matchesStrippedUserInGap(rawMsg, msg, dbHash, meta) {
  if (!rawMsg || typeof rawMsg.content !== 'string') return false;
  if (rawMsg.role !== 'user' && rawMsg.role !== 'system') return false;
  if (isJevcacheSyntheticMessage(rawMsg) || isRemovableMemoryCard(rawMsg, meta)) return false;
  if (typeof rawMsg.name === 'string' && rawMsg.name.startsWith('example_')) return false;
  if (typeof rawMsg.memo === 'string' && NON_CHAT_MEMOS.has(rawMsg.memo)) return false;

  const normMsg = msg.content.replace(/\r\n?/g, '\n');
  const normTarget = normMsg.trim();
  const normRaw = rawMsg.content.replace(/\r\n?/g, '\n');
  const normRawTrim = normRaw.trim();
  if (!normTarget || !normRawTrim) return false;
  if (ASSISTANT_ARCHIVE_HEADER_RE.test(normRawTrim)) return false;

  const matchesPayload = (candidate) => {
    if (typeof candidate !== 'string' || !candidate) return false;
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    return (
      candidate === normMsg ||
      trimmed === normTarget ||
      hashText(candidate) === dbHash ||
      hashText(trimmed) === dbHash ||
      (trimmed.includes('\n') && hashText(trimmed.replace(/\n/g, '\r\n')) === dbHash)
    );
  };

  if (
    rawMsg.content === msg.content ||
    hashText(rawMsg.content) === dbHash ||
    matchesPayload(normRaw)
  ) {
    return true;
  }

  const maxWrapperLen =
    rawMsg.role === 'system'
      ? Math.min(2000, normTarget.length + 120)
      : Math.min(2000, Math.max(normTarget.length + 240, normTarget.length * 4));
  if (normRawTrim.length > maxWrapperLen) return false;

  // Single-line speaker prefix (e.g. "User: <text>", "Player: <text>", "<Name>: <text>")
  const speakerMatch = normRawTrim.match(/^[^\n:：]{1,40}[:：][ \t]*([\s\S]+)$/);
  if (speakerMatch && matchesPayload(speakerMatch[1])) {
    return true;
  }

  // Tight single-tag wrapper (e.g. "<user><text></user>" or "<player_input><text></player_input>")
  const tagMatch = normRawTrim.match(/^<([a-zA-Z][\w-]{0,30})(?:\s[^>\n]{0,60})?>([\s\S]+)<\/\1>$/);
  if (tagMatch && matchesPayload(tagMatch[2])) {
    return true;
  }

  // Explicit paired bracket wrapper (e.g. "[Player input]\n<text>\n[/Player input]")
  const bracketPairMatch = normRawTrim.match(/^\[([^\n\[\]]{1,40})\][ \t]*\n([\s\S]+?)\n\[\/\1\]$/);
  if (bracketPairMatch && matchesPayload(bracketPairMatch[2])) {
    return true;
  }

  // Explicit single-line bracket header wrapper (e.g. "[Player input]\n<text>")
  const bracketHeadMatch = normRawTrim.match(/^\[[^\n\[\]]{1,40}\][ \t]*\n([\s\S]+)$/);
  if (bracketHeadMatch && matchesPayload(bracketHeadMatch[1])) {
    return true;
  }

  // Bounded suffix after newline (e.g. "header\n<text>")
  if (
    normTarget.length >= 4 &&
    normRawTrim.length > normTarget.length &&
    normRawTrim.endsWith(normTarget) &&
    normRawTrim[normRawTrim.length - normTarget.length - 1] === '\n'
  ) {
    return true;
  }

  // Bounded line-delimited wrapper (e.g. multi-line header/footer around <text>)
  if (
    normTarget.length >= 6 &&
    normRaw.length > normTarget.length &&
    hasLineBoundedText(normRaw, normTarget)
  ) {
    return true;
  }

  return false;
}

// One older user disappears while the DB appends exactly one reply and one prompt.
function hiddenLiveUser(prev, curr, pos, options, currRawMessages) {
  const { chatMeta: meta, prevState: state, prevStoreMessageCount: count } = options;
  if (
    !state ||
    !meta?.allChatIds ||
    !meta.disabledChatIds ||
    !meta.chatIdToHash ||
    !count ||
    meta.storeMessageCount !== count + 2 ||
    curr.length !== prev.length + 1 ||
    options.slidingAnchor ||
    state.historyCutoff?.chapters ||
    state.ledger?.turns?.some((t) => t.pinnedToPrefix)
  ) {
    return null;
  }

  const { id, msg } = prev[pos];
  const active = prev.at(-1);
  const live = (e) =>
    e.msg.memo === e.id && meta.allChatIds.has(e.id) && !meta.disabledChatIds.has(e.id);
  if (
    !live(prev[pos]) ||
    msg.role !== 'user' ||
    typeof msg.content !== 'string' ||
    !msg.content.trim() ||
    msg.content.length > 1500 ||
    hasMultimodal(msg) ||
    cacheStamp(msg) ||
    !live(active) ||
    active.msg.role !== 'user' ||
    !live(curr.at(-3)) ||
    !live(curr.at(-2)) ||
    curr.at(-2).msg.role !== 'assistant' ||
    !live(curr.at(-1)) ||
    curr.at(-1).msg.role !== 'user' ||
    new Set(prev.map((e) => e.id)).size !== prev.length ||
    new Set(curr.map((e) => e.id)).size !== curr.length ||
    !prev.every((e, i) => i === pos || e.id === curr[i - Number(i > pos)].id)
  ) {
    return null;
  }

  const contentHash = hashText(msg.content);
  const dbHash = meta.chatIdToHash.get(id);
  const expectedDbHash = state.lastUserDbHashes ? state.lastUserDbHashes[id] : contentHash;
  const tokens = estimateTokens(msg.content);
  const kept = state.preservedHiddenUsers || [];
  if (
    typeof dbHash !== 'string' ||
    !dbHash ||
    dbHash !== expectedDbHash ||
    tokens > 600 ||
    kept.length >= 24 ||
    kept.reduce((sum, u) => sum + u.tokens, tokens) > 4000 ||
    !frozenUserMatches(
      state,
      id,
      contentHash,
      state.ledger?.turns?.find((t) => t.id === id)
    )
  ) {
    return null;
  }
  if (pos === prev.length - 1 && meta.chatIdToIndex instanceof Map) {
    const prevSurvIdx = meta.chatIdToIndex.get(curr.at(-3).id);
    const hiddenIdx = meta.chatIdToIndex.get(id);
    const replyIdx = meta.chatIdToIndex.get(curr.at(-2).id);
    const nextUserIdx = meta.chatIdToIndex.get(curr.at(-1).id);
    if (
      !Number.isInteger(prevSurvIdx) ||
      !Number.isInteger(hiddenIdx) ||
      !Number.isInteger(replyIdx) ||
      !Number.isInteger(nextUserIdx) ||
      !(prevSurvIdx < hiddenIdx && hiddenIdx < replyIdx && replyIdx < nextUserIdx)
    ) {
      return null;
    }
  }
  if (Array.isArray(currRawMessages)) {
    const gapStart = pos > 0 ? curr[pos - 1].index + 1 : 0;
    const gapEnd = curr[pos].index;
    for (let i = gapStart; i < gapEnd; i++) {
      if (matchesStrippedUserInGap(currRawMessages[i], msg, dbHash, meta)) {
        return null;
      }
    }
  }
  return { id, sourceHash: dbHash, contentHash, tokens };
}

export function detectRewrittenHistory(prevRawMessages, currRawMessages, chatMessageIds, options = {}) {
  const empty = {
    rewrittenCount: 0,
    deletedCount: 0,
    midDeletedCount: 0,
    frontTrimmedCount: 0,
    frontTrimmedIds: new Set(),
    hiddenLiveChatIds: new Set(),
    survivingChatIds: new Set(),
    chatCleared: false,
    anonOpeningMutated: false,
    untrackedTailOmission: false,
    rewrittenIndices: [],
    prevChatCount: 0,
    currChatCount: 0,
    firstTrimmedPrevIdx: -1,
    currSlidingStartIdx: -1,
    deleteDiag: null,
  };
  if (!Array.isArray(prevRawMessages) || !Array.isArray(currRawMessages)) {
    return empty;
  }

  const chatMeta = options?.chatMeta || null;
  const allStoreIds = chatMeta?.allChatIds || options?.liveChatMessageIds || null;
  const disabledStoreIds = chatMeta?.disabledChatIds || null;
  const chatIdToIndex = chatMeta?.chatIdToIndex || null;
  const hasLiveStore = Boolean(allStoreIds && allStoreIds.size > 0);
  const postCountOverride =
    Number.isInteger(options?.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : 0;

  const trimPostFromPart = (part, len) => {
    if (part.fixedPostCount != null) return part;
    if (!postCountOverride || len <= postCountOverride) return part;
    const cutoff = len - postCountOverride;
    const filtered = part.chatIndices.filter((idx) => idx < cutoff);
    let trailingChatStart = filtered.length > 0 ? filtered[0] : cutoff;
    if (filtered.length > 0) {
      let k = filtered.length - 1;
      while (k > 0 && filtered[k] - filtered[k - 1] === 1) {
        k -= 1;
      }
      trailingChatStart = filtered[k];
    }
    return {
      ...part,
      chatIndices: filtered,
      trailingChatStart,
    };
  };

  const prevPart = trimPostFromPart(
    partitionMessages(prevRawMessages, chatMessageIds, chatMeta),
    prevRawMessages.length
  );
  const currPart = trimPostFromPart(
    partitionMessages(currRawMessages, chatMessageIds, chatMeta),
    currRawMessages.length
  );

  const prevEntries = buildDisambiguatedEntries(prevRawMessages, prevPart);
  const currEntries = buildDisambiguatedEntries(currRawMessages, currPart);

  const prevById = new Map();
  for (const pe of prevEntries) {
    prevById.set(pe.id, pe);
  }

  const currById = new Map();
  let hasNewTailTurns = false;
  let minCurrStoreIdx = Infinity;
  for (const ce of currEntries) {
    if (!prevById.has(ce.id)) hasNewTailTurns = true;
    currById.set(ce.id, ce);
    if (chatIdToIndex && chatIdToIndex.has(ce.id)) {
      const sIdx = chatIdToIndex.get(ce.id);
      if (sIdx < minCurrStoreIdx) minCurrStoreIdx = sIdx;
    }
  }

  let effectiveMinCurrStoreIdx = minCurrStoreIdx;
  if (hasLiveStore && chatIdToIndex && currPart.chatStart > 0) {
    const currPreFps = new Set();
    const currPreChatHashes = new Set();
    for (let i = 0; i < currPart.chatStart; i++) {
      const m = currRawMessages[i];
      if (!m) continue;
      currPreFps.add(messageFingerprint(m));
      if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') {
        currPreChatHashes.add(hashText(m.content));
        currPreChatHashes.add(hashText(m.content.trim()));
      }
    }
    for (const pe of prevEntries) {
      if (
        !pe.id.startsWith('anon:') &&
        !pe.id.startsWith('idx:') &&
        allStoreIds.has(pe.id) &&
        !(disabledStoreIds && disabledStoreIds.has(pe.id)) &&
        chatIdToIndex.has(pe.id) &&
        currPreFps.has(pe.fp)
      ) {
        const sIdx = chatIdToIndex.get(pe.id);
        if (sIdx < effectiveMinCurrStoreIdx) effectiveMinCurrStoreIdx = sIdx;
      }
    }
    if (chatMeta?.chatIdToHash instanceof Map) {
      for (const [cid, h] of chatMeta.chatIdToHash.entries()) {
        if (disabledStoreIds && disabledStoreIds.has(cid)) continue;
        if (!chatIdToIndex.has(cid) || !currPreChatHashes.has(h)) continue;
        const sIdx = chatIdToIndex.get(cid);
        if (sIdx < effectiveMinCurrStoreIdx) effectiveMinCurrStoreIdx = sIdx;
      }
    }
    const prevKnownFps = options?.prevState?.knownTurnFingerprints;
    if (prevKnownFps && typeof prevKnownFps === 'object') {
      for (const [cid, fp] of Object.entries(prevKnownFps)) {
        if (!allStoreIds.has(cid) || (disabledStoreIds && disabledStoreIds.has(cid))) continue;
        if (!chatIdToIndex.has(cid) || !currPreFps.has(fp)) continue;
        const sIdx = chatIdToIndex.get(cid);
        if (sIdx < effectiveMinCurrStoreIdx) effectiveMinCurrStoreIdx = sIdx;
      }
    }
  }

  // Find first and last surviving previous chat positions.
  let firstSurvivingPos = -1;
  let lastSurvivingPos = -1;
  for (let p = 0; p < prevEntries.length; p++) {
    if (currById.has(prevEntries[p].id)) {
      if (firstSurvivingPos === -1) firstSurvivingPos = p;
      lastSurvivingPos = p;
    }
  }

  let hiddenUser = null;
  let untrackedTailOmission = false;
  const frontTrimmedIds = new Set();
  const survivingChatIds = new Set();
  const rewrittenIndices = [];
  let rewrittenCount = 0;
  let midDeletedCount = 0;
  let chatCleared = false;
  let growingMarkerShift = false;
  let anonOpeningMutated = false;
  let firstTrimmedPrevIdx = -1;
  const midDeleteSamples = [];

  const recordMidDelete = (branch, pe, pos, storeStatus) => {
    if (midDeleteSamples.length >= 4) return;
    const idKind = !pe
      ? 'memo'
      : pe.id.startsWith('anon:')
        ? 'anon'
        : pe.id.startsWith('idx:')
          ? 'idx'
          : 'memo';
    const role = pe?.msg?.role || null;
    const posFromEnd = pos >= 0 ? prevEntries.length - 1 - pos : -1;
    const prevSurvived = pos > 0 ? currById.has(prevEntries[pos - 1].id) : null;
    const nextSurvived =
      pos >= 0 && pos + 1 < prevEntries.length ? currById.has(prevEntries[pos + 1].id) : null;
    const samePosCand =
      pos >= 0 && pos < currEntries.length && prevEntries.length === currEntries.length
        ? currEntries[pos]
        : pos === prevEntries.length - 1
          ? currEntries.at(-1)
          : null;
    const replacedAtPos = Boolean(
      pe && samePosCand && !prevById.has(samePosCand.id) && samePosCand.msg?.role === role
    );
    midDeleteSamples.push({
      branch,
      idKind,
      role,
      pos,
      posFromEnd,
      storeStatus,
      prevSurvived,
      nextSurvived,
      replacedAtPos,
    });
  };

  const markTrimmed = (pe) => {
    frontTrimmedIds.add(pe.id);
    if (firstTrimmedPrevIdx === -1 || pe.index < firstTrimmedPrevIdx) {
      firstTrimmedPrevIdx = pe.index;
    }
  };

  if (firstSurvivingPos === -1) {
    if (prevEntries.length > 0) {
      const activeStoreCount = hasLiveStore
        ? allStoreIds.size - (disabledStoreIds ? disabledStoreIds.size : 0)
        : 0;
      const storeHasHistory = hasLiveStore && activeStoreCount > 2;
      // When a sibling formatter strips `removable`/UUID markers from older turns and leaves
      // only the latest turn(s) marked, the raw prompt still grows (`curr.length > prev.length`)
      // and the marked index advances strictly forward. That is an append-only growth, NOT a
      // sliding-window eviction!
      const isGrowingMarkerShift =
        currRawMessages.length > prevRawMessages.length &&
        currEntries.length > 0 &&
        currEntries[0].index > prevEntries[prevEntries.length - 1].index &&
        prevEntries.every(
          (pe) =>
            pe.id.startsWith('anon:') ||
            (hasLiveStore && allStoreIds.has(pe.id) && !(disabledStoreIds && disabledStoreIds.has(pe.id)))
        );

      if (isGrowingMarkerShift) {
        growingMarkerShift = true;
      } else if (currPart.chatIndices.length <= 1 && prevEntries.length > 1 && !storeHasHistory) {
        // User cleared/restarted the chat.
        chatCleared = true;
        midDeletedCount = prevEntries.length;
      } else {
        // Ultra-narrow sliding window where all previous turns slid out together.
        for (let p = 0; p < prevEntries.length; p++) {
          const pe = prevEntries[p];
          if (hasLiveStore && !pe.id.startsWith('anon:') && !pe.id.startsWith('idx:')) {
            const existsInStore = allStoreIds.has(pe.id);
            const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.id));
            const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.id) ? chatIdToIndex.get(pe.id) : null;
            if (!existsInStore || (isDisabled && !(storeIdx !== null && storeIdx < effectiveMinCurrStoreIdx))) {
              midDeletedCount += 1;
              recordMidDelete('all_missing', pe, p, !existsInStore ? 'missing' : 'disabled');
              continue;
            }
          }
          markTrimmed(pe);
        }
      }
    }
  } else {
    const inPlaceAnonOpeningCandidate =
      firstSurvivingPos === 1 &&
      hasNewTailTurns &&
      (!prevEntries.at(-1)?.id?.startsWith('anon:') ||
        (prevPart.hasExplicitMarkers && currPart.hasExplicitMarkers)) &&
      isMinorInPlaceAnonOpeningMutation(
        prevEntries,
        currEntries,
        options?.prevStoreMessageCount,
        chatMeta?.storeMessageCount,
        options?.slidingAnchor
      );
    const priorLiveDel = inPlaceAnonOpeningCandidate
      ? inspectDeletedPriorLiveChat(
          options?.prevState,
          prevById,
          currById,
          allStoreIds,
          disabledStoreIds,
          chatIdToIndex,
          effectiveMinCurrStoreIdx
        )
      : { hasAnyDeleted: false, missingFromPrevCount: 0 };
    if (inPlaceAnonOpeningCandidate && priorLiveDel.hasAnyDeleted) {
      midDeletedCount += priorLiveDel.missingFromPrevCount;
      if (priorLiveDel.missingFromPrevCount > 0) {
        recordMidDelete('prior_live', null, -1, 'missing_or_disabled');
      }
    } else if (inPlaceAnonOpeningCandidate) {
      anonOpeningMutated = true;
      rewrittenCount += 1;
      rewrittenIndices.push(currEntries[0].index);
    } else {
      for (let p = 0; p < firstSurvivingPos; p++) {
        const pe = prevEntries[p];
        if (hasLiveStore && !pe.id.startsWith('anon:') && !pe.id.startsWith('idx:')) {
          const existsInStore = allStoreIds.has(pe.id);
          const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.id));
          const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.id) ? chatIdToIndex.get(pe.id) : null;
          const deletedMidUnmarked =
            !existsInStore &&
            effectiveMinCurrStoreIdx < minCurrStoreIdx &&
            Boolean(
              options?.prevState?.knownTurnFingerprints?.[pe.id] ||
                options?.prevState?.lastUserDbHashes?.[pe.id] ||
                options?.prevState?.lastVisibleChatIds?.includes(pe.id)
            );
          if (
            deletedMidUnmarked ||
            (existsInStore && isDisabled && !(storeIdx !== null && storeIdx < effectiveMinCurrStoreIdx))
          ) {
            midDeletedCount += 1;
            recordMidDelete('before_first', pe, p, !existsInStore ? 'missing' : 'disabled');
            continue;
          }
        }
        markTrimmed(pe);
      }
    }

    // Check whether missing entries after firstSurvivingPos form a single contiguous gap
    // strictly before lastSurvivingPos (characteristic of split chat ranges such as
    // pinned opening turns [0..k] + sliding recent window [-4..end]).
    const missingAfterPositions = [];
    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      if (!currById.has(prevEntries[p].id)) {
        missingAfterPositions.push(p);
      }
    }
    const isContiguousSplitSlide =
      hasNewTailTurns &&
      missingAfterPositions.length > 0 &&
      missingAfterPositions[missingAfterPositions.length - 1] < lastSurvivingPos &&
      missingAfterPositions.every(
        (pos, i) => i === 0 || pos === missingAfterPositions[i - 1] + 1
      );

    if (
      firstSurvivingPos === 0 &&
      (lastSurvivingPos === prevEntries.length - 1 ||
        (prevEntries.length >= 2 && lastSurvivingPos === prevEntries.length - 2)) &&
      missingAfterPositions.length === 1
    ) {
      hiddenUser = hiddenLiveUser(
        prevEntries,
        currEntries,
        missingAfterPositions[0],
        options,
        currRawMessages
      );
    }

    const isGrowingChat = hasNewTailTurns && currEntries.length > prevEntries.length;
    const activeReplacement = lastSurvivingPos === prevEntries.length - 2 &&
      isAnonymousActiveReplacement(
        prevEntries, currEntries, options?.prevStoreMessageCount, chatMeta?.storeMessageCount,
        options?.slidingAnchor
      );

    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const currEntry = currById.get(pe.id);
      if (!currEntry) {
        if (pe.id === hiddenUser?.id) continue;
        if (pe.id.startsWith('idx:')) {
          markTrimmed(pe);
        } else if (pe.id.startsWith('anon:')) {
          if (p > lastSurvivingPos && (isGrowingChat || activeReplacement)) continue;
          if (hasNewTailTurns || isContiguousSplitSlide) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
            recordMidDelete('anon', pe, p, 'no_store');
          }
        } else if (hasLiveStore) {
          // Ground truth from RisuAI DB:
          // - Active in chat.message => NOT deleted (trimmed by maxContext / split range / LTM).
          // - Disabled strictly BEFORE the current active window => older cut/summary, NOT mid-delete.
          // - Missing from chat.message OR disabled mid-window => genuine user deletion.
          const existsInStore = allStoreIds.has(pe.id);
          const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.id));
          const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.id) ? chatIdToIndex.get(pe.id) : null;
          if (existsInStore && !isDisabled) {
            if (!(p > lastSurvivingPos && isGrowingChat) || pe.id === options?.slidingAnchor) {
              markTrimmed(pe);
            } else {
              untrackedTailOmission = true;
            }
          } else if (existsInStore && isDisabled && storeIdx !== null && storeIdx < effectiveMinCurrStoreIdx) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
            recordMidDelete(
              'live_store',
              pe,
              p,
              !existsInStore ? 'missing' : isDisabled ? 'disabled' : 'active'
            );
          }
        } else if (isContiguousSplitSlide) {
          markTrimmed(pe);
        } else {
          midDeletedCount += 1;
          recordMidDelete('no_store', pe, p, 'no_store');
        }
      } else {
        survivingChatIds.add(pe.id);
        // Check historical edits (ignore the very last turn if it's being rerolled/edited)
        if (p < prevEntries.length - 1 && currEntry.fp !== pe.fp) {
          rewrittenCount += 1;
          rewrittenIndices.push(currEntry.index);
        }
      }
    }
  }

  // Locate where the sliding chat tail starts inside currRawMessages.
  let currSlidingStartIdx = -1;
  if (frontTrimmedIds.size > 0) {
    if (
      options?.slidingAnchor &&
      frontTrimmedIds.size === 1 &&
      frontTrimmedIds.has(options.slidingAnchor)
    ) {
      const prevPreLen = Number.isInteger(options.slidingPreChatCount)
        ? options.slidingPreChatCount
        : -1;
      const frozenPreIds = options.slidingFrozenPreIds;
      const isInPrevPre = (pe) =>
        (prevPreLen >= 0 && pe.index < prevPreLen) || Boolean(frozenPreIds?.has(pe.id));
      let lastPreSurvCurrIdx = -1;
      for (const pe of prevEntries) {
        const ce = currById.get(pe.id);
        if (!ce) continue;
        if (isInPrevPre(pe)) {
          if (ce.index > lastPreSurvCurrIdx) lastPreSurvCurrIdx = ce.index;
        } else if (currSlidingStartIdx === -1) {
          firstTrimmedPrevIdx = pe.index;
          currSlidingStartIdx = ce.index;
        }
      }
      if (currSlidingStartIdx === -1) {
        const nextAfterPre = currEntries.find((ce) => ce.index > lastPreSurvCurrIdx);
        currSlidingStartIdx = nextAfterPre ? nextAfterPre.index : currPart.trailingChatStart;
      }
    } else {
      for (const pe of prevEntries) {
        if (pe.index > firstTrimmedPrevIdx && currById.has(pe.id)) {
          const currIdx = currById.get(pe.id).index;
          if (currSlidingStartIdx === -1 || currIdx < currSlidingStartIdx) {
            currSlidingStartIdx = currIdx;
          }
        }
      }
      if (
        currSlidingStartIdx > 0 &&
        firstSurvivingPos > 0 &&
        currPart.hasExplicitMarkers &&
        prevPart.hasExplicitMarkers
      ) {
        const trimmedAnonRoles = new Set(
          prevEntries
            .slice(0, firstSurvivingPos)
            .filter(
              (pe) =>
                pe.id.startsWith('anon:') &&
                (pe.msg?.role === 'assistant' || pe.msg?.role === 'user')
            )
            .map((pe) => pe.msg.role)
        );
        if (trimmedAnonRoles.size > 0) {
          for (const ce of currEntries) {
            if (ce.index >= currSlidingStartIdx) break;
            if (
              ce.id.startsWith('anon:') &&
              !prevById.has(ce.id) &&
              !options?.slidingFrozenPreIds?.has(ce.id) &&
              trimmedAnonRoles.has(ce.msg?.role)
            ) {
              currSlidingStartIdx = ce.index;
              break;
            }
          }
        }
      }
      if (currSlidingStartIdx === -1) {
        if (
          firstSurvivingPos >= 0 &&
          options?.slidingFrozenPreIds?.has(prevEntries[lastSurvivingPos].id)
        ) {
          const lastSurvCurrIdx = currById.get(prevEntries[lastSurvivingPos].id).index;
          const nextAfterSurv = currEntries.find((ce) => ce.index > lastSurvCurrIdx);
          currSlidingStartIdx = nextAfterSurv ? nextAfterSurv.index : currPart.trailingChatStart;
        } else {
          const first = currPart.chatIndices[0];
          const marked = prevPart.hasExplicitMarkers && currPart.hasExplicitMarkers;
          currSlidingStartIdx =
            firstSurvivingPos === -1 && first != null && (marked || first === firstTrimmedPrevIdx)
              ? first
              : currPart.trailingChatStart;
        }
      }
    }
  }

  const storeDelta =
    Number.isInteger(options?.prevStoreMessageCount) &&
    options.prevStoreMessageCount > 0 &&
    Number.isInteger(chatMeta?.storeMessageCount) &&
    chatMeta.storeMessageCount >= 0
      ? chatMeta.storeMessageCount - options.prevStoreMessageCount
      : null;

  const deleteSubreason = chatCleared
    ? 'chat_cleared'
    : midDeletedCount === 1 &&
        midDeleteSamples.length === 1 &&
        midDeleteSamples[0]?.posFromEnd === 0 &&
        midDeleteSamples[0]?.replacedAtPos === true &&
        midDeleteSamples[0]?.role === 'user' &&
        storeDelta === 0
      ? 'final_user_replaced'
      : 'historical_deletion';

  return {
    rewrittenCount,
    deletedCount: midDeletedCount,
    midDeletedCount,
    frontTrimmedCount: frontTrimmedIds.size,
    frontTrimmedIds,
    hiddenLiveChatIds: new Set(hiddenUser ? [hiddenUser.id] : []),
    hiddenUser,
    survivingChatIds,
    chatCleared,
    growingMarkerShift,
    anonOpeningMutated,
    untrackedTailOmission,
    rewrittenIndices,
    prevChatCount: prevEntries.length,
    currChatCount: currPart.chatIndices.length,
    firstTrimmedPrevIdx,
    currSlidingStartIdx,
    deleteDiag:
      midDeletedCount > 0 || chatCleared
        ? {
            source: chatCleared ? 'chat_cleared' : 'rewritten_history',
            subreason: deleteSubreason,
            firstSurvivingPos,
            lastSurvivingPos,
            storeDelta,
            ...(midDeleteSamples.length > 0 ? { entries: midDeleteSamples } : {}),
          }
        : null,
  };
}

function messageContentTokens(msg) {
  const c = msg?.content;
  if (typeof c === 'string') return estimateTokens(c);
  if (Array.isArray(c)) {
    let n = 0;
    for (const part of c) {
      if (typeof part === 'string') n += estimateTokens(part);
      else if (part && typeof part.text === 'string') n += estimateTokens(part.text);
    }
    return n;
  }
  return 0;
}

export function historyTokens(list) {
  let n = 0;
  for (const m of list || []) n += messageContentTokens(m);
  return n;
}

function historyRun(list, p, post) {
  const end = list.length - (p.fixedPostCount ?? post);
  const indices = p.chatIndices.filter((i) => i < end && !isContinueMessage(list[i]));
  const last = indices.at(-1);

  // Protect the active input, including systemized chat.
  if (
    last === p.chatEnd &&
    list[last]?.role !== 'assistant' &&
    !/^assistant:/i.test(String(list[last]?.content || '').trimStart())
  ) {
    indices.pop();
  }

  return indices;
}

function detectPinnedOpeningCount(list, run, meta) {
  const maxOpening = Math.min(8, run.length - 1);
  if (maxOpening <= 0) return 0;
  const idToIdx = meta?.chatIdToIndex;
  let pinned = 0;

  for (let k = 1; k <= maxOpening; k += 1) {
    const prevIdx = run[k - 1];
    const currIdx = run[k];
    if (idToIdx instanceof Map) {
      const sPrev = idToIdx.get(list[prevIdx]?.memo);
      const sCurr = idToIdx.get(list[currIdx]?.memo);
      if (Number.isInteger(sPrev) && Number.isInteger(sCurr) && sCurr - sPrev >= 4) {
        pinned = k;
        continue;
      }
    }
    if (currIdx > prevIdx + 1) {
      for (let g = prevIdx + 1; g < currIdx; g += 1) {
        const gm = list[g];
        if (
          gm &&
          (gm.memo === 'supaMemory' ||
            gm.memo === 'hypaMemory' ||
            (typeof gm.content === 'string' && REMOVABLE_MEMORY_HEADER_RE.test(gm.content)))
        ) {
          pinned = k;
          break;
        }
      }
    }
  }
  return pinned;
}

const CHAPTER_ORDINAL_TAG_RE = /^(\s*<)(0|-?[1-9]\d*)(?=[\s>])[^>]*>/;
const CHAPTER_CLOSE_RE = /<\/(\s*[+-]?\d+\s*)>\s*$/;

function parseChapterTag(text) {
  const open = typeof text === 'string' && CHAPTER_ORDINAL_TAG_RE.exec(text);
  if (!open || !Number.isSafeInteger(Number(open[2]))) return null;
  const close = CHAPTER_CLOSE_RE.exec(text);
  return { n: Number(open[2]), open, close };
}

function chapterMode(tags, step) {
  const sign = Math.sign(step);
  const first = tags[0].n;
  const last = tags.at(-1).n;
  if (first === sign) return 'one';
  if (first === 0) return 'zero';
  if (first === step) return 'step';
  if (last === -sign) return 'neg1';
  if (last === 0) return 'neg0';
  return last === -step ? 'negStep' : null;
}

function chapterDiffOffset(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  return i;
}

export function hasStaleCarriedChapters(prev, meta) {
  const memos = prev?.carriedChapterMemos;
  if (!Array.isArray(memos) || !memos.length) return false;
  return memos.some((memo) =>
    !meta?.allChatIds?.has(memo) ||
    meta.disabledChatIds?.has(memo) ||
    !(meta.chatIdToHash instanceof Map) ||
    !prev.chapterSourceHashes?.[memo] ||
    meta.chatIdToHash.get(memo) !== prev.chapterSourceHashes[memo]
  );
}

const looksNumbered = (m) =>
  typeof m?.content === 'string' && /^\s*<\s*[+-]?\d[^>]*>|<\/\s*[+-]?\d+\s*>\s*$/.test(m.content);

function projectNumberedChapters(clean, run, prior, ids, meta, post, options) {
  const {
    old,
    found,
    pinned,
    reject,
    debug,
    prevSourceHashes,
    prevCarried,
    mixed,
    isMatchingRerollCarry = false,
    activeAssistantIndex = -1,
  } = options;
  if (old && prevSourceHashes && meta?.allChatIds instanceof Set) {
    for (let i = 0; i < prior.length; i += 1) {
      const memo = prior[i]?.memo;
      if (!memo || !prevSourceHashes[memo]) continue;
      if (!meta.allChatIds.has(memo)) return reject('missing', i + 1);
      if (meta.disabledChatIds?.has(memo)) return reject('disabled', i + 1);
    }
  }
  const prev = historyRun(prior, partitionMessages(prior, ids, meta), post).map((i) => prior[i]);
  const curr = run.map((i) => clean[i]);
  if (prev.length < 2) return reject('short_prev');
  if (curr.length < 2) return reject('alignment');

  const lastPrevMemo = prev.at(-1).memo;
  const end = lastPrevMemo ? curr.findIndex((m) => m.memo === lastPrevMemo) : -1;
  const shift = prev.length - end - 1;
  let opening = mixed && old ? old.pinned : 0;
  if (mixed && !old && shift > 0) {
    while (
      opening <= end &&
      prev[opening].memo &&
      prev[opening].memo === curr[opening].memo &&
      !looksNumbered(prev[opening]) &&
      !looksNumbered(curr[opening])
    ) {
      opening += 1;
    }
  }
  const start = found >= 0 ? found : opening;
  if (options.stats) {
    const count = (role, tagged) =>
      [prev, curr].map((list) =>
        list.filter((m) => m.role === role && Boolean(parseChapterTag(m.content)) === tagged).length
      );
    Object.assign(options.stats, {
      pinned: opening,
      taggedUsers: count('user', true),
      plainUsers: count('user', false),
      taggedAssistants: count('assistant', true),
    });
  }
  if (start < opening || opening > prev.length || opening > curr.length) return reject('pinned');
  for (let i = 0; i < opening; i += 1) {
    const p = prev[i];
    const m = curr[i];
    if (
      !m.memo ||
      p.memo !== m.memo ||
      p.role !== m.role ||
      looksNumbered(p) ||
      looksNumbered(m) ||
      messageFingerprint(p) !== messageFingerprint(m) ||
      cacheStamp(p) !== cacheStamp(m) ||
      !prevSourceHashes?.[m.memo] ||
      prevSourceHashes[m.memo] !== meta.chatIdToHash.get(m.memo)
    ) {
      return reject('pinned', i + 1);
    }
  }
  let relaxed = opening > 0 && mixed !== 'plain';
  const before = [];
  const after = [];
  const byMessage = new Map();

  const fail = (stop, tags, i, extra) => {
    if (mixed) {
      if (!debug) return reject(stop, i + 1, { side: tags === before ? 'prev' : 'curr' });
      const tag = tags[i] ?? tags.at(-1);
      return reject(stop, i + 1, {
        side: tags === before ? 'prev' : 'curr',
        ...(tags[0] ? { n0: tags[0].n } : {}),
        ...(tags[1] ? { n1: tags[1].n } : {}),
        ...(tag ? { n: tag.n } : {}),
        ...(tags[1] && tags[0] ? { step: tags[1].n - tags[0].n } : {}),
        ...extra,
      });
    }
    if (!debug) return reject(stop, stop === 'alignment' ? undefined : i + 1);
    const tag = tags[i] ?? tags.at(-1);
    return reject(stop, i + 1, {
      side: tags === before ? 'prev' : 'curr',
      n0: tags[0]?.n,
      n1: tags[1]?.n,
      n: tag?.n,
      step: tags[1] && tags[0] ? tags[1].n - tags[0].n : undefined,
      ...extra,
    });
  };

  const prevIds = new Set();
  for (const [list, tags, seen] of [[prev, before, prevIds], [curr, after, new Set()]]) {
    let untaggedSincePrevTag = 0;
    let prevTagRole = null;
    for (let i = 0; i < list.length; i += 1) {
      const { role, memo } = list[i];
      // A dropped greeting may have no DB row. Never use it as overlap evidence.
      if (
        !meta?.allChatIds?.has(memo) &&
        !prevSourceHashes?.[memo] &&
        ((mixed && !old && list === prev && i >= opening && i < opening + shift) ||
          (old &&
            found >= 0 &&
            list === curr &&
            i >= (mixed ? opening : pinned) &&
            i < start &&
            (role === 'assistant' || (mixed && role === 'user')) &&
            (mixed === 'plain' || !looksNumbered(list[i]))))
      ) {
        continue;
      }
      if (role !== 'assistant' && !(mixed && role === 'user')) return reject('role', i + 1);
      if (!meta?.allChatIds?.has(memo)) return reject('missing', i + 1);
      if (meta.disabledChatIds?.has(memo)) return reject('disabled', i + 1);
      if (seen.has(memo)) return reject('duplicate', i + 1);
      seen.add(memo);
      const tag = parseChapterTag(list[i].content);
      if (mixed) {
        const side = list === prev ? 'prev' : 'curr';
        if (typeof list[i].content !== 'string') return reject('metadata', i + 1);
        if (i < opening) continue;
        if (mixed === 'all' && role === 'user' && !tag && !looksNumbered(list[i])) {
          relaxed = true;
          if (tags.length > 0) untaggedSincePrevTag += 1;
          continue;
        }
        if (mixed === 'plain' || (mixed === 'assistant' && role === 'user')) {
          if (looksNumbered(list[i])) return reject('open', i + 1, { side, role });
          if (mixed === 'assistant' && tags.length > 0) untaggedSincePrevTag += 1;
          continue;
        }
        if (!tag) return reject('open', i + 1, { side, role });
      }
      if (!tag) return reject('open', i + 1);
      byMessage.set(list[i], tag);
      const k = tags.push(tag) - 1;
      const { n, open, close } = tag;
      if (close && close[1] !== open[2]) {
        const off = close.index + 2 + chapterDiffOffset(open[2], close[1]);
        return reject('close', i + 1, { off, tailDiff: true });
      }
      if (k > 0) {
        const step = tags[1].n - tags[0].n;
        if (!Number.isSafeInteger(step) || step === 0 || n - tags[k - 1].n !== step) {
          return fail(
            'sequence',
            tags,
            k,
            mixed && debug
              ? {
                  nPrev: tags[k - 1].n,
                  observedStep: n - tags[k - 1].n,
                  untaggedBetween: untaggedSincePrevTag,
                  prevRole: prevTagRole,
                  currRole: role,
                }
              : undefined
          );
        }
      }
      untaggedSincePrevTag = 0;
      prevTagRole = role;
    }
  }

  const plain = mixed === 'plain';
  if (!plain && (before.length < 2 || after.length < 2)) return reject('short_prev');
  const prevStep = !plain && before[1].n - before[0].n;
  const step = !plain && after[1].n - after[0].n;
  if (!plain && old && prevStep !== (old.step ?? 1)) {
    const expectedStep = old.step ?? 1;
    return fail('mode', before, 0, Number.isSafeInteger(expectedStep) ? { expectedStep } : {});
  }
  if (prevStep !== step) return fail('mode', after, 0, { expectedStep: prevStep });

  // Retained tags are already projected and may have crossed zero.
  const expected = !plain && (old ? (old.ord ?? 'one') : chapterMode(before, step));
  const ord = !plain && chapterMode(after, step);
  if (!plain && !expected) return fail('mode', before, 0);
  if (!plain && (!ord || ord !== expected)) return fail('mode', after, 0, { prev0: before[0].n });

  if (end - start < 1) return fail('alignment', after, 0, { end, start, shift });
  if (found < 0 ? shift <= 0 || end + 1 >= curr.length : start + shift !== pinned) {
    return fail('alignment', after, 0, { end, start, shift });
  }
  const last = !plain && curr.slice(start, end + 1).findLast((m) => byMessage.has(m));
  const offset = last ? before.at(-1).n - byMessage.get(last).n : 0;
  if (!plain && (!last || !Number.isSafeInteger(offset) || offset % step || offset / step < (mixed ? 0 : 1))) {
    const lastTagIdx = last ? after.indexOf(byMessage.get(last)) : -1;
    return fail('alignment', after, lastTagIdx >= 0 ? lastTagIdx : Math.max(0, after.length - 1), { end, start, shift, offset });
  }

  const priorCarried = new Set(Array.isArray(prevCarried) ? prevCarried : []);
  const live = [];
  const carried = [];
  let exactMatchCount = 0;
  let exactAssistants = 0;
  let newCarryCount = 0;
  const messages = clean.slice();
  for (let j = start; j < curr.length; j += 1) {
    const m = curr[j];
    if (j > end && prevIds.has(m.memo)) return reject('memo', j + 1);
    const p = prev[j + shift];
    if (j <= end && (p.memo !== m.memo || (mixed && p.role !== m.role))) return reject('memo', j + 1);
    let content = m.content;
    const tag = byMessage.get(m);
    if (mixed && j <= end && byMessage.has(p) !== byMessage.has(m)) return reject('tag_state', j + 1);
    if (tag) {
      const { n, open, close } = tag;
      if (!Number.isSafeInteger(n + offset)) {
        const tagIdx = after.indexOf(tag);
        return fail('alignment', after, tagIdx >= 0 ? tagIdx : Math.max(0, after.length - 1), { end, start, shift, offset });
      }
      const next = String(n + offset);
      const at = open[1].length;
      const len = open[2].length;
      if (close) content = content.slice(0, close.index + 2) + next + content.slice(close.index + 2 + len);
      content = content.slice(0, at) + next + content.slice(at + len);
    }
    let projected = { ...m, content };
    messages[run[j]] = projected;
    if (j > end) continue;
    if (mixed) {
      const hash = meta.chatIdToHash.get(m.memo);
      const priorHash = prevSourceHashes?.[m.memo];
      if (!hash || !priorHash || hash !== priorHash) {
        return reject('source', j + 1, { sourceHashMatch: hash && priorHash ? false : null });
      }
    }
    if (p.content === content) {
      exactMatchCount += 1;
      if (m.role === 'assistant') exactAssistants += 1;
    } else {
      const prevHash = prevSourceHashes?.[m.memo];
      const currHash = meta?.chatIdToHash instanceof Map ? meta.chatIdToHash.get(m.memo) : null;
      const sourceUnchanged = Boolean(prevHash && currHash && prevHash === currHash);
      const isPriorCarried = priorCarried.has(m.memo);
      const isRecentAging = mixed
        ? (end + 1 < curr.length || (isMatchingRerollCarry && end + 1 === curr.length)) &&
          j >= end - 7 &&
          newCarryCount < 4
        : !isPriorCarried &&
          j >= Math.max(start, end - 3) &&
          newCarryCount < 2 &&
          (end - start < 2 || exactMatchCount > 0);
      if (
        run[j] !== activeAssistantIndex &&
        sourceUnchanged &&
        (isPriorCarried || isRecentAging)
      ) {
        live.push([run[j], projected]);
        carried.push(m.memo);
        if (!isPriorCarried) newCarryCount += 1;
        messages[run[j]] = projected = { ...m, content: p.content };
      } else {
        if (mixed) {
          return reject(
            end + 1 >= curr.length ? 'reroll' : j < end - 7 ? 'outside_tail' : 'carry_limit',
            j + 1
          );
        }
        const tag = before[j + shift];
        const off = chapterDiffOffset(p.content, content);
        const tailDiff = off >= (tag.close?.index ?? p.content.trimEnd().length);
        const stop = off < tag.open[0].length ? 'attributes' : 'body';
        const extra = { off, prevLen: p.content.length, currLen: content.length, tailDiff };
        // Preserve the legacy diagnostic shape when neither side has DB hash metadata.
        if (debug && stop === 'body' && (prevSourceHashes || meta?.chatIdToHash instanceof Map)) {
          const a = p.content.length - off;
          const b = content.length - off;
          let s = 0;
          while (
            s < Math.min(a, b) &&
            p.content[p.content.length - 1 - s] === content[content.length - 1 - s]
          ) s += 1;
          Object.assign(extra, {
            commonSuffixLen: s,
            deletedLen: a - s,
            insertedLen: b - s,
            diffType: a === s ? 'insert' : b === s ? 'delete' : 'replace',
            sourceHashMatch: prevHash && currHash ? prevHash === currHash : null,
          });
        }
        return reject(stop, j + 1, extra);
      }
    }
    if (p.name !== m.name) return reject('name', j + 1);
    if (messageFingerprint(p) !== messageFingerprint(projected)) return reject('metadata', j + 1);
  }
  if (mixed && (exactMatchCount < 4 || exactAssistants < (relaxed ? 2 : 1))) return reject('insufficient_exact');
  return { messages, ord, step, live, carried, end, offset, exactMatchCount, newCarryCount, opening };
}

export function projectHistory(
  clean,
  raw,
  prev,
  ids,
  meta,
  budget,
  enabled,
  hash,
  debug = false,
  minKeepMessages = HISTORY_CUTOFF_MIN_KEEP_MESSAGES,
  maxDeltaTokens = null,
  forceCutoff = false
) {
  const old = prev?.historyCutoff ?? null;
  const prior = prev?.lastRawMessages || [];
  const rawSize = enabled && budget ? historyTokens(raw) : 0;
  const reactive =
    Boolean(budget) &&
    (rawSize > budget * 1.15 ||
      (prev?.historyBudgetKey === budget && prev.historyBudgetReactiveOnly === true));

  const state = {
    historyBudgetKey: budget ?? prev?.historyBudgetKey ?? null,
    historyBudgetReactiveOnly: budget ? reactive : Boolean(prev?.historyBudgetReactiveOnly),
  };

  const strip = (list, dropIndices) => {
    if (!dropIndices || dropIndices.length === 0) return list;
    const offset = list.length - clean.length;
    const drop = new Set();
    for (const idx of dropIndices) {
      const shifted = idx + offset;
      if (shifted >= 0 && shifted < list.length) drop.add(shifted);
    }
    return drop.size > 0 ? list.filter((_, i) => !drop.has(i)) : list;
  };

  const prevSourceHashes = prev?.chapterSourceHashes || null;
  const currChapterHashes = meta?.chatIdToHash instanceof Map ? {} : null;
  let numbered = null;
  let live = [];
  let carried = [];
  let newCarryCount = 0;
  const select = (anchor, retainedSlide = false) => {
    if (!(anchor?.chapters || anchor?.mixed) || !numbered) return clean;
    // A fresh cutoff uses live projected text after verifying the overlap.
    if (anchor !== old && !retainedSlide) {
      for (const [idx, message] of live) numbered[idx] = message;
    }
    return numbered;
  };
  let nextShortSlides = 0;
  let proj;
  const done = (anchor = null, dropIndices = [], cutoffDiag = null, opts = null) => {
    const retainedSlide = Boolean(opts?.retainedSlide);
    const shortSlides = anchor && anchor === old ? (prev?.shortSlides || 0) : nextShortSlides;
    let transition = null;
    if (retainedSlide && anchor) transition = 'retained_slide';
    else if (proj?.recoveredOverlap && anchor) transition = 'recovered';
    else if (!old && anchor) transition = 'activated';
    else if (old && anchor === old) transition = 'retained';
    else if (old && anchor && anchor !== old) transition = 'advanced';
    else if (old && !anchor) transition = 'cleared';
    const nextCutoffDiag =
      debug && transition && cutoffDiag ? { ...cutoffDiag, transition } : cutoffDiag;
    const nextCarried = anchor && (anchor === old || retainedSlide)
      ? (hash === prev?.lastRawHash ? prev.carriedChapterMemos : carried) || []
      : [];
    if (currChapterHashes && prevSourceHashes) {
      for (const memo of nextCarried) {
        if (prevSourceHashes[memo]) currChapterHashes[memo] = prevSourceHashes[memo];
      }
    }
    return {
      clean: strip(select(anchor, retainedSlide), dropIndices),
      original: raw,
      state: {
        ...state,
        historyCutoff: anchor,
        ...(shortSlides || prev?.shortSlides ? { shortSlides } : {}),
        ...(currChapterHashes && Object.keys(currChapterHashes).length > 0
          ? { chapterSourceHashes: currChapterHashes } : {}),
        ...(anchor?.mixed || nextCarried.length || prev?.carriedChapterMemos?.length || carried.length
          ? { carriedChapterMemos: nextCarried } : {}),
      },
      changed: retainedSlide ? false : anchor !== old,
      removedCount: dropIndices.length,
      sourceTokens: rawSize
        ? rawSize - dropIndices.reduce((n, idx) => n + messageContentTokens(clean[idx]), 0)
        : 0,
      ...(nextCutoffDiag ? { cutoffDiag: nextCutoffDiag } : {}),
    };
  };

  if (!enabled) return done(null, [], { stop: 'disabled', shape: 0, run: 0, shift: -1, rewritten: null });

  const post = validateDetectedPostCount(prior, clean, prev?.detectedPostCount, ids);
  const part = partitionMessages(clean, ids, meta);
  const run = historyRun(clean, part, post);
  if (currChapterHashes) {
    for (const idx of run) {
      const m = clean[idx];
      if ((m?.role === 'assistant' || m?.role === 'user') && m.memo && meta.chatIdToHash.has(m.memo)) {
        currChapterHashes[m.memo] = meta.chatIdToHash.get(m.memo);
      }
    }
  }
  const active = clean[part.chatEnd];
  const rescuedActiveId = part.rescuedAnchors.get(part.chatEnd);
  const activeId = rescuedActiveId ?? active?.memo;
  const activeInStore = Boolean(meta?.allChatIds?.has(activeId));
  const hasNonAssistant = run.some((i) => clean[i].role !== 'assistant');
  const hasMissingHistMemo = run.some((i) => !meta?.allChatIds?.has(clean[i].memo));
  const invalidChatOrRole = part.chatStart <= 0 || active?.role !== 'user';
  const shape =
    (rescuedActiveId ? 1 : 0) |
    (!activeInStore ? 2 : 0) |
    (hasNonAssistant ? 4 : 0) |
    (hasMissingHistMemo ? 8 : 0) |
    (invalidChatOrRole ? 16 : 0);
  let ord;
  let step;
  const diag = (stop, shift = -1, rewritten = null) => ({
    stop,
    shape,
    run: run.length,
    shift,
    rewritten,
    ...(proj && { proj }),
  });
  let fp = null;
  let keys = null;
  let unique = null;
  const initKeys = () => {
    if (keys) return;
    fp = run.map((i) => messageFingerprint(clean[i]));
    keys = run.map((i, j) =>
      ids?.has(clean[i].memo) ? `id:${clean[i].memo}` : `${fp[j]}/${fp[j + 1]}`
    );
    unique = (key) =>
      keys.indexOf(key) === keys.lastIndexOf(key) ? keys.indexOf(key) : -1;
  };
  let found = -1;
  let pinned = 0;
  let from = 0;
  if (old) {
    initKeys();
    found = unique(old.key);
    pinned = found >= 0 ? Math.min(found, old.pinned) : 0;
    from = found >= 0 ? found : 0;
  }
  const isDroppedGreetingAt = (msg, pos) =>
    Boolean(
      old &&
        found >= 0 &&
        pos >= pinned &&
        pos < found &&
        !meta?.allChatIds?.has(msg?.memo) &&
        !prevSourceHashes?.[msg?.memo] &&
        (msg?.role === 'assistant' || (old.mixed && msg?.role === 'user')) &&
        (old.mixed === 'plain' || !looksNumbered(msg))
    );
  const hasMissingKeptHistMemo =
    old && found >= 0
      ? run.some(
          (idx, pos) =>
            !meta?.allChatIds?.has(clean[idx].memo) &&
            !isDroppedGreetingAt(clean[idx], pos)
        )
      : hasMissingHistMemo;
  const chapters = !invalidChatOrRole && activeInStore && !hasNonAssistant && !hasMissingKeptHistMemo;
  const rawMinKeep =
    minKeepMessages === '' || minKeepMessages == null ? NaN : Number(minKeepMessages);
  const baseMinKeep = Number.isFinite(rawMinKeep)
    ? Math.min(HISTORY_CUTOFF_MIN_KEEP_MAX, Math.max(HISTORY_CUTOFF_MIN_KEEP_MIN, Math.trunc(rawMinKeep)))
    : HISTORY_CUTOFF_MIN_KEEP_MESSAGES;
  const minKeep = chapters ? Math.max(2, Math.floor(baseMinKeep / 2)) : baseMinKeep;
  const minRun = minKeep + 4;
  const shortBudget = budget || prev?.historyBudgetKey || null;
  const shortRawSize = enabled && shortBudget ? (budget ? rawSize : historyTokens(raw)) : 0;
  const shortOverhead = Math.max(0, Number(prev?.historyTokenDelta) || 0);
  const shortProjected = shortRawSize + shortOverhead;
  let nearShortBudget = Boolean(shortBudget) && shortProjected >= shortBudget * 0.90;
  if (
    !nearShortBudget &&
    shortBudget &&
    !chapters &&
    baseMinKeep === HISTORY_CUTOFF_MIN_KEEP_MESSAGES &&
    shape === 4 &&
    run.length >= 8 &&
    run.length < minRun &&
    shortProjected >= shortBudget * 0.70
  ) {
    const rSizes = run.map((i) => messageContentTokens(clean[i]));
    const rTotal = rSizes.reduce((n, x) => n + x, 0);
    let maxPair = 0;
    for (let i = 0; i < rSizes.length; i += 2) {
      const pairTok = rSizes[i] + (rSizes[i + 1] || 0);
      if (pairTok > maxPair) maxPair = pairTok;
    }
    if (rTotal >= 8000 && shortRawSize * 1.15 + shortOverhead + maxPair >= shortBudget * 0.90) {
      nearShortBudget = true;
    }
  }
  const shortProbe =
    !chapters &&
    baseMinKeep === HISTORY_CUTOFF_MIN_KEEP_MESSAGES &&
    shape === 4 &&
    run.length >= 8 &&
    run.length < minRun &&
    prior.length > 0 &&
    nearShortBudget &&
    Number.isInteger(meta?.storeMessageCount) &&
    Number.isInteger(prev?.lastStoreMessageCount) &&
    meta.storeMessageCount - prev.lastStoreMessageCount === 2;
  if (!old && run.length < minRun && !shortProbe && hash !== prev?.lastRawHash) {
    return done(null, [], diag('short_run'));
  }

  initKeys();
  const assistantActive = part.chatStart > 0 && active?.role === 'assistant';
  const mixShape = assistantActive ? (shape & ~16) : shape;
  const hasActiveConflict = () =>
    meta.disabledChatIds?.has(activeId) ||
    run.some((i) => !(assistantActive && i === part.chatEnd) && clean[i].memo === activeId);
  const activeAssistantIndex = assistantActive ? part.chatEnd : -1;
  const canMix =
    (mixShape === 4 || (old?.mixed && found >= 0 && (mixShape & ~8) === 4 && !hasMissingKeptHistMemo)) &&
    meta?.chatIdToHash instanceof Map &&
    !prev?.preservedHiddenUsers?.length &&
    (!old || old.mixed) &&
    run.some((i, pos) => !isDroppedGreetingAt(clean[i], pos) && clean[i].role === 'user') &&
    run.some((i, pos) => !isDroppedGreetingAt(clean[i], pos) && clean[i].role === 'assistant');
  let mixed;
  let mixedEnd;
  const keep = (cutoffDiag = null) =>
    found >= 0
      ? done(old, run.slice(pinned, from),
          proj?.diffType || mixed || cutoffDiag?.stop === 'low_saving' || (debug && cutoffDiag?.stop === 'budget_not_reached')
            ? cutoffDiag
            : null)
      : done(null, [], cutoffDiag);

  const isMatchingRerollCarry = Boolean(
    old?.mixed &&
      found >= 0 &&
      typeof prev?.lastActiveUserId === 'string' &&
      prev.lastActiveUserId &&
      activeId === prev.lastActiveUserId &&
      !(
        Number.isInteger(meta?.storeMessageCount) &&
        Number.isInteger(prev?.lastStoreMessageCount) &&
        meta.storeMessageCount > prev.lastStoreMessageCount
      )
  );

  const project = () => {
    const stats = debug && canMix ? {} : null;
    const reject = (stop, ch, extra) => {
      proj = { stop, ...(ch != null && { ch }), ...(mixed && { mode: mixed }),
        ...stats, ...(!mixed || debug ? extra : {}) };
      return null;
    };
    if (canMix) {
      const tagged = run.filter((i, pos) => !isDroppedGreetingAt(clean[i], pos) && looksNumbered(clean[i]));
      mixed = !tagged.length ? 'plain' : tagged.some((i) => clean[i].role === 'user') ? 'all' : 'assistant';
      if (old && old.mixed !== mixed) return reject('mode');
      if (hasActiveConflict()) return reject('active');
    }
    const result = projectNumberedChapters(clean, run, prior, ids, meta, post, {
      old, found, pinned, reject, debug, prevSourceHashes, mixed, stats,
      prevCarried: prev?.carriedChapterMemos || null,
      isMatchingRerollCarry,
      activeAssistantIndex,
    });
    if (!result) return;
    ({ messages: numbered, ord, step, live, carried, newCarryCount } = result);
    if (mixed) {
      mixedEnd = result.end;
      pinned = result.opening;
      if (debug) proj = { ...stats, mode: mixed, stop: 'ok', offset: result.offset,
        exact: result.exactMatchCount, newCarry: result.newCarryCount, priorCarry: carried.length - result.newCarryCount };
    }
  };
  if (prior.length && ((chapters && (!old || old.chapters)) || (old?.mixed && found >= 0 && canMix))) {
    project();
  }

  const recoveringPending =
    assistantActive &&
    prev?.historyCutoffPending === true &&
    hash === prev.lastRawHash;
  if (!recoveringPending && detectContinueRequest(clean, prior, ids, meta)) {
    if (old?.mixed && hasStaleCarriedChapters(prev, meta)) {
      return { ...done(null, [], diag('stale_carry')), transient: true };
    }
    const original = found >= 0 ? strip(raw, run.slice(pinned, from)) : raw;
    return { ...keep(diag('continue')), original, changed: false, transient: true };
  }

  if (hash === prev?.lastRawHash) {
    if (hasStaleCarriedChapters(prev, meta)) return done(null, [], diag('stale_carry'));
    if (old?.mixed && found >= 0 && !numbered) return done(null, [], diag('projection_failed'));
    nextShortSlides = prev?.shortSlides || 0;
    return keep(diag('identical'));
  }
  if (old?.chapters && !chapters) return done(null, [], diag('shape_changed'));
  if (old?.chapters && !numbered && (proj?.stop === 'missing' || proj?.stop === 'disabled')) {
    return done(null, [], diag('projection_failed'));
  }
  if (old?.mixed && (hasStaleCarriedChapters(prev, meta) || (found >= 0 && !numbered))) {
    return done(null, [], diag('projection_failed'));
  }
  if (mixedEnd === run.length - 1) return keep(diag('reroll'));
  if (run.length - from < minRun && found >= 0) return keep(diag('short_run'));

  let slide = false;
  let smallSlide = false;
  let slideStop = null;
  let slideShift = -1;
  let slideRewritten = null;
  if (found < 0 && prior.length) {
    const h = detectRewrittenHistory(prior, numbered || clean, ids, {
      chatMeta: meta,
      prevState: prev,
      prevStoreMessageCount: prev?.lastStoreMessageCount,
      slidingAnchor: getSlidingAnchor(prev),
      postCountOverride: post,
    });
    slideRewritten = h.rewrittenCount;
    if (h.chatCleared || h.midDeletedCount) return done(null, [], diag('history_deleted', -1, slideRewritten));

    if ((old || h.frontTrimmedCount) && !h.growingMarkerShift) {
      if (canMix && h.frontTrimmedCount && !detectReroll(clean, prev, ids, meta).isReroll) project();
      if ((old?.mixed || mixed) && !numbered) return done(null, [], diag('projection_failed', -1, slideRewritten));
      const before = historyRun(prior, partitionMessages(prior, ids, meta), post).map((i) =>
        messageFingerprint(prior[i])
      );
      const slideFp = numbered ? run.map((i) => messageFingerprint(numbered[i])) : fp;
      const j = mixed ? mixedEnd - 1 : slideFp.findIndex(
        (f, i) => f === before.at(-2) && slideFp[i + 1] === before.at(-1)
      );
      const shift = before.length - j - 2;

      if (j < 0) {
        slideStop = 'no_adjacent_pair';
      } else if (!(shift > 0 && j + 2 < slideFp.length)) {
        slideStop = 'invalid_shift';
        slideShift = shift;
      } else {
        slideShift = shift;
        // Preserve adjacent pinned opening messages before the sliding suffix.
        let k = mixed ? pinned : 0;
        while (!mixed && k < j && before[k] === slideFp[k] && before[k + shift] !== slideFp[k]) k += 1;
        slide = before.slice(k + shift).every((f, i) => f === slideFp[k + i]);
        if (slide) from = pinned = k;
        else slideStop = 'overlap_changed';
        if (
          slideStop === 'overlap_changed' &&
          old &&
          !old.mixed &&
          !old.chapters &&
          found < 0 &&
          h.frontTrimmedCount > 0 &&
          !detectReroll(clean, prev, ids, meta).isReroll &&
          mixShape === 4 &&
          meta?.chatIdToHash instanceof Map &&
          !prev?.preservedHiddenUsers?.length &&
          run.some((i) => clean[i].role === 'user') &&
          run.some((i) => clean[i].role === 'assistant') &&
          !run.some((i) => looksNumbered(clean[i])) &&
          !hasActiveConflict()
        ) {
          const recResult = projectNumberedChapters(clean, run, prior, ids, meta, post, {
            old,
            found,
            pinned: old.pinned || 0,
            reject: (stop, ch, extra) => {
              proj = { stop, ...(ch != null && { ch }), mode: 'plain', ...(debug ? extra : {}) };
              return null;
            },
            debug,
            prevSourceHashes,
            mixed: 'plain',
            stats: null,
            prevCarried: prev?.carriedChapterMemos || null,
            activeAssistantIndex,
          });
          if (recResult) {
            const candFp = run.map((i) => messageFingerprint(recResult.messages[i]));
            const candJ = recResult.end - 1;
            const candShift = before.length - candJ - 2;
            const candK = recResult.opening;
            if (
              candJ >= 0 &&
              candShift > 0 &&
              candJ + 2 < candFp.length &&
              before.slice(candK + candShift).every((f, i) => f === candFp[candK + i])
            ) {
              numbered = recResult.messages;
              live = recResult.live;
              carried = recResult.carried;
              newCarryCount = recResult.newCarryCount;
              mixed = 'plain';
              mixedEnd = recResult.end;
              from = pinned = candK;
              slideShift = candShift;
              slide = true;
              slideStop = null;
              if (debug) {
                proj = {
                  mode: 'plain',
                  stop: 'ok',
                  offset: recResult.offset,
                  exact: recResult.exactMatchCount,
                  newCarry: recResult.newCarryCount,
                  priorCarry: carried.length - recResult.newCarryCount,
                  recoveredOverlap: true,
                };
              }
            }
          }
        }
        smallSlide = shortProbe && slide && Boolean(mixed) && Boolean(numbered) &&
          pinned === 0 && h.frontTrimmedCount === 2 && slideShift === 2 && before.length === run.length;
      }
    } else if (h.growingMarkerShift) {
      slideStop = 'growing_marker';
    }
  }

  const retainOrKeep = (cutoffDiag = null) => {
    if (found >= 0) return keep(cutoffDiag);
    if (
      old &&
      slide &&
      from === pinned &&
      pinned === (old.pinned || 0) &&
      from < run.length &&
      unique(keys[from]) === from &&
      !hasStaleCarriedChapters(prev, meta) &&
      !(old.chapters && (proj?.stop === 'missing' || proj?.stop === 'disabled'))
    ) {
      const slideMixed = old.mixed || (mixed && carried.length > 0 ? mixed : undefined);
      const slideAnchor = {
        key: keys[from],
        pinned,
        ...(old.chapters && { chapters: true }),
        ...(slideMixed && { mixed: slideMixed }),
        ...(old.carryKeep && { carryKeep: old.carryKeep }),
        ...(ord && ord !== 'one' && { ord }),
        ...(step && step !== 1 && { step }),
      };
      return done(slideAnchor, [], cutoffDiag, { retainedSlide: true });
    }
    return done(null, [], cutoffDiag);
  };

  if (smallSlide) nextShortSlides = Math.min(3, (prev?.shortSlides || 0) + 1);
  const shortConfirmed = smallSlide && nextShortSlides >= 3;
  if (shortProbe && !shortConfirmed) return retainOrKeep(diag('short_run', slideShift, slideRewritten));

  if (old && found < 0 && !slide) return done(null, [], diag(slideStop || 'overlap_changed', slideShift, slideRewritten));
  if (chapters && !slide) return keep(diag(slideStop || 'no_slide', slideShift, slideRewritten));

  let projected = 0;
  let overhead = 0;
  let keptSourceTokens = rawSize;
  if (!slide) {
    overhead = Number(prev?.historyTokenDelta) || 0;
    const stopReason =
      slideStop || (!budget ? 'no_budget' : reactive ? 'reactive_only' : 'budget_not_reached');
    const view = keep(diag(stopReason, slideShift, slideRewritten));
    keptSourceTokens = view.sourceTokens;
    projected = view.sourceTokens + overhead;
    if (!budget || reactive || (!forceCutoff && projected < budget * 0.95)) {
      if (debug && !reactive && budget && view.cutoffDiag?.stop === 'budget_not_reached') {
        view.cutoffDiag = { ...view.cutoffDiag, rawSize, projected, overhead };
      }
      return view;
    }
    if (!forceCutoff && prev && detectReroll(view.clean, prev, ids, meta).isReroll) {
      return keep(diag('reroll', slideShift, slideRewritten));
    }
    if (found < 0) {
      const opening = detectPinnedOpeningCount(clean, run, meta);
      if (opening > 0) from = pinned = opening;
    }
  }

  const sizes = run.map((i) => messageContentTokens(clean[i]));
  const total = sizes.slice(from).reduce((n, x) => n + x, 0);
  const mixedCarryFloor =
    mixed && (newCarryCount > 2 || (old?.carryKeep && carried.length > 2))
      ? HISTORY_CUTOFF_MIN_KEEP_MESSAGES
      : 0;
  const cutMinKeep = shortConfirmed ? 4 : Math.max(minKeep, mixedCarryFloor);
  const cutMinRun = shortConfirmed ? 8 : cutMinKeep + 4;
  const cutMinTotal = shortConfirmed ? 4000 : 8000;
  if (run.length - from < cutMinRun || total < cutMinTotal) {
    return retainOrKeep(diag(run.length - from < cutMinRun ? 'short_run' : 'small_history', slideShift, slideRewritten));
  }

  let cut = run.length;
  let retained = 0;
  while (
    cut > from &&
    (run.length - cut < cutMinKeep || retained < total * HISTORY_CUTOFF_KEEP_RATIO)
  ) {
    retained += sizes[--cut];
  }

  while (cut - from >= 4) {
    const m = clean[run[cut]];
    const trimmed = typeof m?.content === 'string' ? m.content.trimStart() : '';
    const boundary =
      chapters ||
      m.role === 'user' ||
      (m.role === 'system' &&
        (/^user:/i.test(trimmed) ||
          (!/^assistant:/i.test(trimmed) && (run.length - cut) % 2 === 0)));

    if (boundary && unique(keys[cut]) === cut) {
      const dropTokens = sizes.slice(from, cut).reduce((n, t) => n + t, 0);
      const retainedTokens = sizes.slice(cut).reduce((n, t) => n + t, 0);
      const buildActivatedView = () => {
        const anchor = {
          key: keys[cut],
          pinned,
          ...(chapters && { chapters }),
          ...(mixed && { mixed }),
          ...(mixedCarryFloor > minKeep && { carryKeep: mixedCarryFloor }),
        };
        if (ord && ord !== 'one') anchor.ord = ord;
        if (step && step !== 1) anchor.step = step;
        return done(
          anchor,
          run.slice(pinned, cut),
          debug
            ? {
                ...diag('activated', slideShift, slideRewritten),
                from,
                cut,
                minKeep: cutMinKeep,
                cfgMinKeep: baseMinKeep,
                rawSize,
                projected: slide ? null : projected,
                retainedTokens,
                dropTokens,
                slide,
              }
            : null
        );
      };
      if (!slide && dropTokens < budget * 0.10) {
        const chats = new Set(part.chatIndices);
        const dominantCard = clean.some(
          (m, i) =>
            i > part.chatStart &&
            i < part.chatEnd &&
            !chats.has(i) &&
            m?.role === 'user' &&
            messageContentTokens(m) >= budget * 0.50
        );
        const staticBase = Math.max(0, keptSourceTokens - (dropTokens + retainedTokens));
        const postCutSource = Math.max(0, keptSourceTokens - dropTokens);
        const dominantLowSaving = projected <= budget && dominantCard;
        const saturatedLowSaving =
          Boolean(prev) &&
          projected < budget * 1.15 &&
          staticBase >= budget * 0.75 &&
          postCutSource >= budget * 0.85 &&
          (projected <= budget ||
            (found >= 0 &&
              prev.ledger?.totalDeltaTokens === 0 &&
              projected <= keptSourceTokens));
        const ledgerTurns = Array.isArray(prev?.ledger?.turns) ? prev.ledger.turns.length : 0;
        const ledgerDeltaTok = Math.max(0, Number(prev?.ledger?.totalDeltaTokens) || 0);
        const maxDeltaCap =
          Number.isFinite(maxDeltaTokens) && maxDeltaTokens > 0 ? maxDeltaTokens : null;
        const saturatedOverheadHold =
          Boolean(prev) &&
          found >= 0 &&
          budget >= 180000 &&
          keptSourceTokens <= budget &&
          projected > budget &&
          projected <= budget * 1.05 &&
          staticBase >= budget * 0.72 &&
          postCutSource >= budget * 0.85 &&
          !prev.ledger?.deltaGracePending &&
          ledgerTurns === 1 &&
          ledgerDeltaTok > 0 &&
          ledgerDeltaTok <= budget * 0.08 &&
          overhead <= budget * 0.09 &&
          maxDeltaCap != null &&
          ledgerDeltaTok <= maxDeltaCap * 0.65;
        if (!forceCutoff && (dominantLowSaving || saturatedLowSaving || saturatedOverheadHold)) {
          const heldView = keep({
            ...diag('low_saving', slideShift, slideRewritten),
            ...(debug && {
              from,
              cut,
              rawSize,
              projected,
              retainedTokens,
              dropTokens,
              staticBase,
              postCutSource,
              slide: false,
              ...(saturatedOverheadHold && { holdKind: 'saturated_overhead' }),
            }),
          });
          if (saturatedOverheadHold) {
            return {
              ...heldView,
              saturatedOverheadHold: true,
              resolveProvisionalCutoff: buildActivatedView,
            };
          }
          return heldView;
        }
      }
      return buildActivatedView();
    }
    cut -= 1;
  }

  return retainOrKeep(diag('no_unique_boundary', slideShift, slideRewritten));
}

function extractChatMetaFromChatObj(chatObj) {
  const allChatIds = new Set();
  const disabledChatIds = new Set();
  const storeTurnFingerprints = new Set();
  const chatIdToIndex = new Map();
  const chatIdToHash = new Map();
  const recentTexts = [];
  let lastActiveUserData = '';
  let lastActiveUserChatId = '';

  const msgs = Array.isArray(chatObj?.message) ? chatObj.message : [];
  let allBeforeIdx = -1;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]?.disabled === 'allBefore') {
      allBeforeIdx = i;
    }
  }

  for (let i = 0; i < msgs.length; i++) {
    const entry = msgs[i];
    if (!entry || typeof entry !== 'object') continue;
    const cid = typeof entry.chatId === 'string' ? entry.chatId.trim() : '';
    const isDis =
      entry.disabled === true ||
      entry.disabled === 'allBefore' ||
      (allBeforeIdx >= 0 && i < allBeforeIdx) ||
      entry.isComment === true;

    if (cid) {
      allChatIds.add(cid);
      chatIdToIndex.set(cid, i);
      if (isDis) disabledChatIds.add(cid);
      else if (typeof entry.data === 'string') chatIdToHash.set(cid, hashText(entry.data));
    }
    if (!isDis && typeof entry.data === 'string' && entry.data.trim()) {
      const trimmedData = entry.data.trim();
      const role = entry.role === 'char' ? 'assistant' : entry.role;
      if (role === 'user' || role === 'assistant') {
        storeTurnFingerprints.add(`${role}\0${trimmedData}`);
      }
      recentTexts.push(trimmedData);
      if (recentTexts.length > 2) recentTexts.shift();
      if (entry.role === 'user') {
        lastActiveUserData = trimmedData;
        lastActiveUserChatId = cid;
      }
    }
  }

  return {
    allChatIds,
    disabledChatIds,
    storeTurnFingerprints,
    chatIdToIndex,
    chatIdToHash,
    recentTexts,
    lastActiveUserData,
    lastActiveUserChatId,
    storeMessageCount: msgs.length,
  };
}

export async function resolveScopeIdentity(api, { includeSources = false } = {}) {
  let charId = 'default';
  let chatId = 'default';
  let charName = '';
  let chat = null;
  let charGlobalLoreRef = null;
  let chatLocalLoreRef = null;
  let charIdx = -1;
  let chatIdx = -1;

  if (api) {
    try {
      charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      // Guard: avoid calling getCurrentChatIndex() when no character is selected (charIdx < 0).
      chatIdx =
        charIdx >= 0 && typeof api.getCurrentChatIndex === 'function'
          ? await api.getCurrentChatIndex()
          : -1;

      // 1. Prefer lightweight `getChatFromIndex(charIdx, chatIdx)` FIRST to avoid copying the
      //    entire character object and to bypass PocketRisu's lazy `_placeholder: true` stubs.
      if (charIdx >= 0 && chatIdx >= 0 && typeof api.getChatFromIndex === 'function') {
        try {
          const fetched = await api.getChatFromIndex(charIdx, chatIdx);
          if (fetched && typeof fetched === 'object' && fetched._placeholder !== true) {
            chat = fetched;
          }
        } catch {
          // Fall through to getCharacter
        }
      }

      // 2. Fetch character metadata (chaId/name) and fallback chat object if needed.
      let char = null;
      if (typeof api.getCharacter === 'function') {
        try {
          char = await api.getCharacter();
        } catch {
          char = null;
        }
      }
      if (!char && charIdx >= 0 && typeof api.getCharacterFromIndex === 'function') {
        try {
          char = await api.getCharacterFromIndex(charIdx);
        } catch {
          char = null;
        }
      }

      if (char && typeof char === 'object') {
        charId = String(char.chaId || (charIdx >= 0 ? `idx_${charIdx}` : 'default'));
        charName = String(char.nickname || char.name || '');
        if (Array.isArray(char.globalLore) && char.globalLore.length > 0) {
          charGlobalLoreRef = char.globalLore;
        }
        if (!chat && chatIdx >= 0 && Array.isArray(char.chats) && char.chats[chatIdx]) {
          const candChat = char.chats[chatIdx];
          if (candChat && typeof candChat === 'object' && candChat._placeholder !== true) {
            chat = candChat;
          }
        }
      } else if (charIdx >= 0) {
        charId = `idx_${charIdx}`;
      }

      if (chat && typeof chat === 'object') {
        chatId = String(chat.id || (chatIdx >= 0 ? `chat_${chatIdx}` : 'default'));
        if (Array.isArray(chat.localLore) && chat.localLore.length > 0) {
          chatLocalLoreRef = chat.localLore;
        }
      } else if (chatIdx >= 0) {
        chatId = `chat_${chatIdx}`;
      }
    } catch {
      // Keep the same default IDs when the host has no active chat.
    }
  }

  const identity = {
    scopeKey: `char:${charId}:chat:${chatId}`,
    charId,
    chatId,
    charName,
    charIdx,
    chatIdx,
  };
  return includeSources ? { ...identity, chat, charGlobalLoreRef, chatLocalLoreRef } : identity;
}

export async function resolveChatScope(api, messages, settings) {
  const { chat, charGlobalLoreRef, chatLocalLoreRef, ...identity } =
    await resolveScopeIdentity(api, { includeSources: true });
  const chatMessageIds = new Set();
  let chatMeta = null;
  let storeMessageCount = 0;
  const lorebookHints = [];
  const lorebookEntries = [];
  let lorebookCatalogLoaded = false;
  let lorebookCatalogFailed = false;

  if (api) {
    if (Array.isArray(chat?.message)) {
      chatMeta = extractChatMetaFromChatObj(chat);
      storeMessageCount = chatMeta.storeMessageCount;
      for (const cid of chatMeta.allChatIds) chatMessageIds.add(cid);
    }

    const needLorebookHints = settings?.useLorebookHints !== false;
    const needDynamicLorebooks = settings?.dynamicLorebookIsolation !== false;
    if (needLorebookHints || needDynamicLorebooks) {
      let primary = null;
      if (typeof api.getCurrentLorebookEntries === 'function') {
        try {
          primary = await api.getCurrentLorebookEntries();
        } catch {
          lorebookCatalogFailed = true;
        }
      }
      // An explicit API outage must not leave us with a partial catalog.
      const seenEntrySig = new Set();
      const sources = lorebookCatalogFailed ? [] : [primary, charGlobalLoreRef, chatLocalLoreRef];
      for (const source of sources) {
        if (!Array.isArray(source)) continue;
        lorebookCatalogLoaded = true;
        for (const e of source) {
          if (typeof e?.content !== 'string') continue;
          const sig = JSON.stringify([
            ...[e.id, e.comment, e.key, e.secondkey, e.folder].map((v) => String(v ?? '').trim()),
            e.mode ?? '',
            Boolean(e.alwaysActive),
            Boolean(e.selective),
            Number(e.activationPercent),
            e.content.replace(/\r\n?/g, '\n').trim(),
          ]);
          if (seenEntrySig.has(sig)) continue;
          seenEntrySig.add(sig);
          if (needDynamicLorebooks) lorebookEntries.push(e);
          if (!needLorebookHints) continue;
          const body = e.content.trim();
          const name = String(e.comment || e.key || '').trim();
          if (!name || body.length < 12) continue;
          lorebookHints.push({ name, snippet: body.slice(0, 120), alwaysActive: Boolean(e.alwaysActive) });
        }
      }
    }
  }

  // If RisuAI chat message IDs were unavailable, infer from message memos.
  if (chatMessageIds.size === 0 && Array.isArray(messages)) {
    for (const m of messages) {
      if (
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.memo === 'string' &&
        m.memo.trim() &&
        !NON_CHAT_MEMOS.has(m.memo)
      ) {
        chatMessageIds.add(m.memo.trim());
      }
    }
  }

  return {
    ...identity,
    chatMessageIds,
    chatMeta,
    liveChatMessageIds: chatMeta ? chatMeta.allChatIds : null,
    storeMessageCount,
    lorebookHints,
    lorebookEntries,
    lorebookCatalogLoaded,
    lorebookCatalogFailed,
  };
}
