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
  hasMultimodal,
  isJevcacheSyntheticMessage,
  multimodalFingerprint,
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

/**
 * @param {RisuaiApi | null | undefined} api
 * @param {{
 *   fetchFn?: Function | null,
 *   nowFn?: () => number,
 *   getHookOrder?: (() => any) | null,
 *   onManualReset?: (() => any) | null,
 *   onRequestCompleted?: (() => any) | null,
 * }} [options]
 */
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
  const activeScopeQueueCount = new Map();
  const lastAdmittedCacheKeyByScope = new Map();
  const inFlightByCacheKey = new Map();
  const lastCommittedSeqByScope = new Map();
  const knownScopeLiveIds = new Map();
  const knownScopeTurnFps = new Map();
  /** @type {Promise<void>} */
  let admissionChain = Promise.resolve();
  let nextArrivalSeq = 0;
  let configRevision = 0;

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
      hasMultimodal(msg) ||
      (Array.isArray(msg.content) && msg.content.length > 0) ||
      (Array.isArray(msg.parts) && msg.parts.length > 0)
    );
  }

  function extractIncomingChatTurns(msgs) {
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    let startIdx = -1;
    let lastMarkedIdx = -1;
    let markedCount = 0;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      if (
        m.memo === 'NewChat' ||
        (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')
      ) {
        startIdx = i + 1;
      }
      if (
        (m.role === 'user' || m.role === 'assistant') &&
        m.removable !== false &&
        !isJevcacheSyntheticMessage(m) &&
        !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
        !(typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) &&
        (m.removable === true || (typeof m.memo === 'string' && m.memo.trim().length > 0))
      ) {
        lastMarkedIdx = i;
        markedCount += 1;
      }
    }
    const hasExplicitMarker = lastMarkedIdx >= 0;
    // Only treat unmarked messages between `[Start a new chat]` and `lastMarkedIdx` as historical
    // chat turns in single-marker layouts (`markedCount === 1`) where an unmarked assistant turn
    // proves earlier dialogue exists (H6-R14), while preserving unmarked inline depth notes (e.g.
    // Depth-1 / Depth-2 user cards) via ordered store correspondence (H6-R17, H6-R21).
    let lastUnmarkedAssistantInWindowIdx = -1;
    if (markedCount === 1 && startIdx >= 0 && lastMarkedIdx > startIdx) {
      for (let i = startIdx; i < lastMarkedIdx; i++) {
        const m = msgs[i];
        if (!m || m.role !== 'assistant') continue;
        if (m.removable === false || isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
        const txt = extractMessageTextForScope(m);
        if (txt === CONTINUE_SENTINEL) continue;
        if (!txt && !hasUsableStructuredPayload(m)) continue;
        lastUnmarkedAssistantInWindowIdx = i;
      }
    }
    const fallbackStart = !hasExplicitMarker ? (startIdx >= 0 ? startIdx : 0) : -1;
    const turns = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      if (isJevcacheSyntheticMessage(m)) continue;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
      // Exclude explicit non-removable prompt/post cards (both user instructions and assistant prefills/cards, H6-R10 & H6-R13).
      if (m.removable === false) continue;
      const memo = typeof m.memo === 'string' && m.memo.trim() ? m.memo.trim() : '';
      const hasMemo = memo.length > 0;
      const isMarkedTurn = m.removable === true || hasMemo;
      const isHistoricalBetweenMarkerAndActive =
        markedCount === 1 &&
        lastUnmarkedAssistantInWindowIdx >= 0 &&
        i >= startIdx &&
        i <= lastUnmarkedAssistantInWindowIdx;
      const isFallbackTurn = !hasExplicitMarker && i >= fallbackStart;
      if (hasExplicitMarker && !isMarkedTurn && !isHistoricalBetweenMarkerAndActive) continue;
      const isChatTurn = isMarkedTurn || isHistoricalBetweenMarkerAndActive || isFallbackTurn;
      if (!isChatTurn) continue;
      const txt = extractMessageTextForScope(m);
      if (txt === CONTINUE_SENTINEL) continue;
      const hasStructured = hasUsableStructuredPayload(m);
      if (!txt && !hasStructured) continue;
      turns.push({
        memo,
        fp: txt ? `${m.role}\0${txt}` : '',
        mmFp: hasMultimodal(m) ? multimodalFingerprint(m) : '',
        role: m.role,
        removable: m.removable === true,
        hasMemo,
        inChatWindow: isHistoricalBetweenMarkerAndActive,
        fallbackTurn: isFallbackTurn,
        textlessStructured: !txt && hasStructured,
      });
    }
    return turns;
  }

  function extractStrictChatTurnFps(turns, scope = null) {
    return turns
      .filter((t) => {
        if (!t.fp) return false;
        if (t.removable || t.hasMemo) return true;
        // Never register shared unmarked preset cards or trailing assistant prefills into
        // cross-scope ownership fingerprints unless positively confirmed in the store (H6-R22, H6-R25).
        if (scope?.chatMeta) {
          return turnMatchesScopeStore(t, scope) === true;
        }
        return Boolean(t.inChatWindow || t.role === 'assistant');
      })
      .map((t) => t.fp);
  }

  function turnMatchesScopeStore(turn, scope) {
    const liveIds = scope?.liveChatMessageIds;
    const storeFps = scope?.chatMeta?.storeTurnFingerprints;
    if (turn.hasMemo && liveIds && liveIds.size > 0) {
      return liveIds.has(turn.memo);
    }
    if (turn.fp && storeFps && storeFps.size > 0) {
      return storeFps.has(turn.fp);
    }
    if (scope?.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      return false;
    }
    return null;
  }

  function turnMatchesSeqEntry(turn, entry) {
    if (!turn || !entry) return false;
    if (turn.hasMemo && entry.id) {
      return turn.memo === entry.id;
    }
    if (turn.fp && entry.fp) {
      return turn.fp === entry.fp;
    }
    return false;
  }

  const EXACT_PREFILL_LABELS = new Set([
    'prefill',
    'narrator',
    'narration',
    'narrator prefill',
    'assistant',
    'assistant prefill',
    'assistant reply',
    'assistant response',
    'response',
    'reply',
    'output',
    'thought',
    'thinking',
    'ooc',
    'draft',
    'answer',
    '프리필',
    '서술',
    '응답',
    '답변',
  ]);

  /**
   * Exact whole-string structural matcher for unconfirmed assistant prefill stubs (e.g.
   * `Narrator prefill:`, `<thought>`, `### Response:`, `[Narration]`, ```` ``` ````, or exact
   * `<charName>:` matching `scope.charName`). Strictly rejects ordinary dialogue, quoted speech,
   * ellipsis prose, and arbitrary bracketed RPG messages (`[No answer]`, `[No response]`,
   * `[The gate creaks open]`) so foreign assistant replies never qualify (H6-R38..R45).
   */
  function looksLikeAssistantPrefillStub(text, charName = '') {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t || t.length > 64 || /\n/.test(t)) return false;
    // Standalone opening XML/HTML tag or comment (e.g. `<thought>`, `<response>`, `<!--`)
    if (/^(?:<[A-Za-z][A-Za-z0-9_.:-]{0,31}(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:="[^"\n]*")?)*>|<!--)$/.test(t)) {
      return true;
    }
    // Standalone code fence opening (e.g. ``` or ```json)
    if (/^```[A-Za-z0-9_-]{0,16}$/.test(t)) {
      return true;
    }
    // Exact resolved character-name colon prefill (e.g. `Alice:` when `scope.charName === 'Alice'`, H6-R45)
    const normChar = typeof charName === 'string' ? charName.trim().replace(/\s+/g, ' ').toLowerCase() : '';
    if (normChar && t.endsWith(':')) {
      const colonHead = t.slice(0, -1).trim().replace(/\s+/g, ' ').toLowerCase();
      if (colonHead === normChar) {
        return true;
      }
    }
    // Reject any quote or sentence punctuation in structural label/heading/bracket stubs
    if (/[.!?。！？"'“”‘’「」『』…]/.test(t)) {
      return false;
    }
    const normalizeLabel = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
    // Exact colon-terminated structural label (e.g. `Narrator prefill:`, `Assistant:`, `### Response:`)
    if (t.endsWith(':')) {
      const inner = normalizeLabel(t.slice(0, -1).replace(/^#{1,6}\s+/, ''));
      if (EXACT_PREFILL_LABELS.has(inner)) {
        return true;
      }
    }
    // Exact standalone bracketed structural label (e.g. `[Narration]`, `[Response]`, `[OOC]`)
    if (t.startsWith('[') && t.endsWith(']')) {
      const inner = normalizeLabel(t.slice(1, -1));
      if (EXACT_PREFILL_LABELS.has(inner)) {
        return true;
      }
    }
    // Exact markdown heading structural label (e.g. `### Response`, `## Narration`)
    if (/^#{1,6}\s+/.test(t)) {
      const inner = normalizeLabel(t.replace(/^#{1,6}\s+/, ''));
      if (EXACT_PREFILL_LABELS.has(inner)) {
        return true;
      }
    }
    return false;
  }

  function isAllowedTrailingAssistantPrefill(
    fp,
    rawText,
    {
      hasContinueSentinel = false,
      hasPrev = false,
      prevMatchedStore = false,
      hasFreshLiveUserAdvance = false,
      storeEndsOnAssistant = false,
      confirmedPostFps = null,
      charName = '',
    } = {}
  ) {
    if (fp && confirmedPostFps && confirmedPostFps.has(fp)) {
      return true;
    }
    if (hasContinueSentinel || storeEndsOnAssistant) {
      return false;
    }
    // On a warmed scope, only allow an unseen prefill stub when the chat has independently
    // advanced to a brand-new live user turn not present in `prevScopeState` (recovering mid-chat
    // preset prefill changes like `Narrator prefill:` -> `<thought>` / `Alice:` without weakening
    // cross-chat isolation on unchanged warmed chats, H6-R40, H6-R43, H6-R45).
    if (hasPrev && prevMatchedStore && !hasFreshLiveUserAdvance) {
      return false;
    }
    const text =
      typeof rawText === 'string' && rawText
        ? rawText
        : fp && fp.startsWith('assistant\0')
          ? fp.slice('assistant\0'.length)
          : '';
    return looksLikeAssistantPrefillStub(text, charName);
  }

  /**
   * Ordered chronological store alignment for single-marker, memo-stripped multi-turn, and unmarked
   * fallback chats (H6-R14, H6-R21, H6-R27, H6-R28, H6-R29).
   * - Every marked/assistant/historical turn must align in strictly increasing chronological order
   *   with `storeTurnSequence` and reach the live active user turn.
   * - Contiguous store pairs allow extra unmarked `user` depth notes (Depth-1, Depth-2, ...).
   * - Pure split-range sliding gaps (`sB - sA > 1` with NO unmatched user turn inside the gap) are
   *   permitted, while replaced historical turns inside a gap or unconfirmed user turns extending
   *   past a stored trailing assistant reply are rejected.
   */
  function matchesOrderedStoreWithUnmarkedDepthCards(
    strictTurns,
    scope,
    confirmedPostFps = null,
    prefillCtx = null
  ) {
    const seq = scope?.chatMeta?.storeTurnSequence;
    if (!Array.isArray(seq) || seq.length < 2) return false;
    const storeEndsOnAssistant = seq[seq.length - 1]?.role === 'assistant';
    let lastUserSeqIdx = -1;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (seq[j].role === 'user') {
        lastUserSeqIdx = j;
        break;
      }
    }
    if (lastUserSeqIdx < 0) return false;

    const matched = [];
    const skippedUnmarkedUserTurnPositions = [];
    let cursor = seq.length - 1;

    for (let k = strictTurns.length - 1; k >= 0; k--) {
      const t = strictTurns[k];
      // Treat an unmatched trailing unmarked assistant message as a prefill ONLY when validated
      // by `isAllowedTrailingAssistantPrefill` (never on Continue, never when store ends on
      // assistant without prior confirmation, never for foreign prose replies on cold/warm chats,
      // H6-R31, H6-R33, H6-R38).
      const isTrailingUnmarkedAssist =
        k === strictTurns.length - 1 &&
        !t.removable &&
        !t.hasMemo &&
        t.role === 'assistant' &&
        isAllowedTrailingAssistantPrefill(t.fp, '', {
          hasContinueSentinel: Boolean(prefillCtx?.hasContinueSentinel),
          hasPrev: Boolean(prefillCtx?.hasPrev),
          prevMatchedStore: Boolean(prefillCtx?.prevMatchedStore),
          hasFreshLiveUserAdvance: Boolean(prefillCtx?.hasFreshLiveUserAdvance),
          storeEndsOnAssistant,
          confirmedPostFps,
          charName: prefillCtx?.charName || scope?.charName || '',
        });
      const isUnmarkedUserCandidate =
        !t.removable && !t.hasMemo && t.role === 'user' && (t.inChatWindow || t.fallbackTurn);

      let found = -1;
      for (let j = cursor; j >= 0; j--) {
        if (turnMatchesSeqEntry(t, seq[j])) {
          found = j;
          break;
        }
      }
      if (found >= 0) {
        matched.push({ turnPos: k, seqIdx: found, role: t.role });
        cursor = found - 1;
      } else if (isTrailingUnmarkedAssist) {
        continue;
      } else if (isUnmarkedUserCandidate) {
        skippedUnmarkedUserTurnPositions.push(k);
      } else {
        return false;
      }
    }

    if (matched.length < 2) return false;
    matched.reverse();
    const firstMatch = matched[0];
    const lastMatch = matched[matched.length - 1];
    const hasAssistant = matched.some((m) => m.role === 'assistant');
    const hasUser = matched.some((m) => m.role === 'user');
    if (!hasAssistant || !hasUser) return false;
    if (lastMatch.seqIdx < lastUserSeqIdx) return false;

    // Reject unconfirmed new user turn extending past a stored trailing assistant reply (H6-R27 at-fork),
    // while allowing previously confirmed recurring post-chat user instructions (H6-R32).
    if (
      seq[lastMatch.seqIdx]?.role === 'assistant' &&
      skippedUnmarkedUserTurnPositions.some((pos) => {
        if (pos <= lastMatch.turnPos) return false;
        const fp = strictTurns[pos]?.fp || '';
        return !(fp && confirmedPostFps && confirmedPostFps.has(fp));
      })
    ) {
      return false;
    }

    // Per-interval check: allow pure split-range sliding gaps (`sB - sA > 1` with zero unmatched
    // user turns inside the gap, H6-R29), while rejecting any unmatched user turn sitting inside a
    // store gap (replaced historical turn!).
    for (let p = 0; p < matched.length - 1; p++) {
      const a = matched[p];
      const b = matched[p + 1];
      if (b.seqIdx - a.seqIdx > 1) {
        if (skippedUnmarkedUserTurnPositions.some((pos) => pos > a.turnPos && pos < b.turnPos)) {
          return false;
        }
      }
    }

    // If an unmatched unmarked user sits before the earliest matched turn while the store ALSO has an
    // unmatched user turn immediately preceding `firstMatch.seqIdx`, treat it as a replaced user turn.
    if (
      firstMatch.seqIdx > 0 &&
      seq[firstMatch.seqIdx - 1]?.role === 'user' &&
      skippedUnmarkedUserTurnPositions.some((pos) => pos < firstMatch.turnPos)
    ) {
      return false;
    }
    return true;
  }

  function turnMatchesPrevLookup(turn, prevMemoSet, prevFpSet) {
    // Canonical IDs take strict precedence whenever present — never let identical text
    // (e.g. "Keep going.") override conflicting or absent canonical memos (H6-R16).
    if (turn.hasMemo) {
      return prevMemoSet.has(turn.memo);
    }
    if (turn.fp && prevFpSet.has(turn.fp)) return true;
    return false;
  }

  function turnMatchesTarget(turn, targetId, targetFp) {
    if (targetId && turn.hasMemo) {
      return turn.memo === targetId;
    }
    if (targetFp && turn.fp) {
      return turn.fp === targetFp;
    }
    return false;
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

    // 1. Switch into an empty chat while carrying existing multi-turn conversation history (H6-R7).
    if (scope.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      const hasAssistantTurn = incomingTurns.some((t) => t.role === 'assistant');
      const removableCount = incomingTurns.filter((t) => t.removable).length;
      if (hasAssistantTurn || removableCount >= 2 || explicitMemos.length >= 2) {
        return true;
      }
    }

    // 2. Unified per-turn cross-scope ownership check (canonical IDs where present, text fingerprints otherwise, H6-R5..R13).
    for (const turn of incomingTurns) {
      if (turnMatchesScopeStore(turn, scope) === true) continue;
      if (turn.hasMemo) {
        for (const [otherKey, otherIds] of knownScopeLiveIds.entries()) {
          if (otherKey !== scope.scopeKey && otherIds.has(turn.memo)) {
            return true;
          }
        }
      }
      if (turn.fp && (turn.removable || turn.hasMemo || turn.role === 'assistant')) {
        for (const [otherKey, otherFps] of knownScopeTurnFps.entries()) {
          if (otherKey === scope.scopeKey) continue;
          const otherIds = knownScopeLiveIds.get(otherKey);
          // Do not let identical short text (e.g. "Keep going.") falsely cross-attribute a turn
          // when canonical IDs exist on both sides and do not match (H6-R16).
          if (turn.hasMemo && otherIds && otherIds.size > 0) continue;
          if (otherFps.has(turn.fp)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function matchesLineBoundedTextForScope(haystack, needle) {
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

  function unmarkedUserMatchesLiveTarget(msg, targetData) {
    if (!msg || msg.role !== 'user' || !targetData) return false;
    const rawText = extractMessageTextForScope(msg);
    if (!rawText) return false;
    const normTarget = targetData.replace(/\r\n?/g, '\n').trim();
    if (!normTarget) return false;
    const normContent = rawText.replace(/\r\n?/g, '\n');
    const normTrim = normContent.trim();
    if (normTrim === normTarget) return true;
    const maxWrapperLen = Math.max(1500, normTarget.length * 4);
    if (normTrim.length > maxWrapperLen) return false;
    if (
      normTarget.length >= 4 &&
      normTrim.length > normTarget.length &&
      normTrim.endsWith(normTarget) &&
      normTrim[normTrim.length - normTarget.length - 1] === '\n'
    ) {
      return true;
    }
    if (normTarget.length >= 6 && normContent.length > normTarget.length) {
      return matchesLineBoundedTextForScope(normContent, normTarget);
    }
    return false;
  }

  function hasScopeStoreCorrespondenceMismatch(incomingTurns, scope, prevScopeState, rawMessages = null) {
    if (!scope?.scopeKey || !scope.chatMeta) return false;
    const strictTurns = incomingTurns.filter(
      (t) => t.removable || t.hasMemo || t.inChatWindow || t.fallbackTurn || t.role === 'assistant'
    );
    if (strictTurns.length === 0) return false;

    // Empty chat cannot positively confirm any incoming chat turn — preserve raw request without
    // committing an unverified baseline until chat.message confirms correspondence (H6-R7, H6-R15, H6-R18).
    if (scope.chatMeta.storeMessageCount === 0) {
      return true;
    }

    const seq = Array.isArray(scope.chatMeta.storeTurnSequence) ? scope.chatMeta.storeTurnSequence : [];
    let latestStoreUser = null;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (seq[j].role === 'user') {
        latestStoreUser = seq[j];
        break;
      }
    }
    const liveCurrentUserFp =
      latestStoreUser?.fp ||
      (!latestStoreUser && scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '');

    const hasPrev = Boolean(prevScopeState?.lastRawMessages);
    const prevRawTurns = hasPrev ? extractIncomingChatTurns(prevScopeState.lastRawMessages) : [];
    // Exclude non-store unmarked preset/post cards from previous-turn lookup evidence so shared preset
    // cards (e.g. `[End] Reply now.`) can never authorize an unrelated chat (H6-R22).
    const prevTurns = prevRawTurns.filter(
      (t) => t.removable || t.hasMemo || turnMatchesScopeStore(t, scope) === true
    );
    const prevMemoSet = new Set(prevTurns.filter((t) => t.hasMemo).map((t) => t.memo));
    const prevFpSet = new Set(prevTurns.filter((t) => t.fp).map((t) => t.fp));
    const prevMmFpSet = new Set(prevTurns.filter((t) => t.mmFp).map((t) => t.mmFp));
    const prevMatchedStore = prevTurns.some((t) => turnMatchesScopeStore(t, scope) === true);
    let prevLastUser = null;
    for (let i = prevTurns.length - 1; i >= 0; i--) {
      if (prevTurns[i].role === 'user') {
        prevLastUser = prevTurns[i];
        break;
      }
    }

    // Collect previously confirmed recurring post-chat instructions & prefills belonging to THIS
    // resolved scope (H6-R31, H6-R32) so empty-input Generate with recurring `[End] Reply now.` or
    // `Narrator prefill:` keeps caching while unknown trailing extensions remain rejected.
    const confirmedPostFps = new Set();
    if (hasPrev && prevMatchedStore) {
      const storeFps = scope?.chatMeta?.storeTurnFingerprints;
      const isUnmarkedNonStorePost = (m) => {
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
        if (m.removable === true || isJevcacheSyntheticMessage(m)) return false;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) return false;
        const memo = typeof m.memo === 'string' ? m.memo.trim() : '';
        if (memo && !NON_CHAT_MEMOS_SET.has(memo)) return false;
        const txt = extractMessageTextForScope(m);
        if (!txt || txt === CONTINUE_SENTINEL) return false;
        const fp = `${m.role}\0${txt}`;
        if (storeFps && storeFps.has(fp)) return false;
        return fp;
      };
      if (Array.isArray(prevScopeState.lastPostMessages)) {
        for (const m of prevScopeState.lastPostMessages) {
          const fp = isUnmarkedNonStorePost(m);
          if (fp) confirmedPostFps.add(fp);
        }
      }
      // On fully stripped requests where recurring trailing unmarked `user` instructions (e.g.
      // `[End] Reply now.`) have not been split into `lastPostMessages`, recognize them when they
      // sit strictly after a store-matched `user` turn (Turn 1 baseline `[u1, [End]]`) OR recurred
      // at the trailing tail across two consecutive committed turns (`beforeLastTurn` -> `lastRawMessages`).
      if (
        (!Array.isArray(prevScopeState.lastPostMessages) || prevScopeState.lastPostMessages.length === 0) &&
        Array.isArray(prevScopeState.lastRawMessages) &&
        prevScopeState.lastRawMessages.length > 0 &&
        storeFps &&
        storeFps.size > 0
      ) {
        const prevRawList = prevScopeState.lastRawMessages;
        let lastStoreMatchIdx = -1;
        let lastStoreMatchRole = null;
        for (let i = 0; i < prevRawList.length; i++) {
          const m = prevRawList[i];
          if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
          const txt = extractMessageTextForScope(m);
          if (txt && storeFps.has(`${m.role}\0${txt}`)) {
            lastStoreMatchIdx = i;
            lastStoreMatchRole = m.role;
          }
        }
        if (lastStoreMatchIdx >= 0) {
          if (lastStoreMatchRole === 'user') {
            for (let i = lastStoreMatchIdx + 1; i < prevRawList.length; i++) {
              const m = prevRawList[i];
              if (!m || m.role !== 'user') continue;
              const fp = isUnmarkedNonStorePost(m);
              if (fp) confirmedPostFps.add(fp);
            }
          } else if (Array.isArray(prevScopeState.beforeLastTurn?.lastRawMessages)) {
            const earlierTailFps = new Set();
            const earlierRaw = prevScopeState.beforeLastTurn.lastRawMessages;
            for (let i = earlierRaw.length - 1; i >= 0; i--) {
              const m = earlierRaw[i];
              if (!m) continue;
              if (m.role === 'user') {
                const fp = isUnmarkedNonStorePost(m);
                if (fp) {
                  earlierTailFps.add(fp);
                  continue;
                }
              }
              if (m.role === 'system') continue;
              break;
            }
            for (let i = lastStoreMatchIdx + 1; i < prevRawList.length; i++) {
              const m = prevRawList[i];
              if (!m || m.role !== 'user') continue;
              const fp = isUnmarkedNonStorePost(m);
              if (fp && earlierTailFps.has(fp)) {
                confirmedPostFps.add(fp);
              }
            }
          }
        }
      }
    }

    // Single incoming user turn (e.g. Turn 1, sliding-window single active-user, stripped user, or image-only turn):
    // Live active user takes strict precedence over stale cached baselines (H6-R14, H6-R15, H6-R18..R20, H6-R23).
    const matchesSingleUserTurn = (sole) => {
      if (sole.hasMemo) {
        const storeHit = turnMatchesScopeStore(sole, scope);
        if (storeHit === true) return true;
        if (storeHit === false) {
          return Boolean(hasPrev && prevMatchedStore && prevMemoSet.has(sole.memo));
        }
        if (sole.textlessStructured) {
          return Boolean(sole.mmFp && hasPrev && prevMatchedStore && prevLastUser?.mmFp === sole.mmFp);
        }
        return false;
      }
      if (sole.textlessStructured) {
        if (latestStoreUser && latestStoreUser.fp) {
          // Live active user has text while incoming turn is textless image-only -> incompatible (H6-R19, H6-R23).
          return false;
        }
        return Boolean(
          sole.mmFp && hasPrev && prevMatchedStore && prevLastUser && !prevLastUser.hasMemo && prevLastUser.mmFp === sole.mmFp
        );
      }
      // When the resolved live store has a current active user, validate strictly against it — never let
      // a stale cached `prevLastUser` override contradictory live history (H6-R20, H6-R23).
      if (latestStoreUser || liveCurrentUserFp) {
        return Boolean(sole.fp && liveCurrentUserFp && sole.fp === liveCurrentUserFp);
      }
      return false;
    };

    const isMultiTurnOrAssistant = strictTurns.length >= 2 || strictTurns.some((t) => t.role === 'assistant');
    const storeEndsOnAssistant = seq.length > 0 && seq[seq.length - 1]?.role === 'assistant';
    const requestHasContinueSentinel = Boolean(
      Array.isArray(rawMessages) &&
        rawMessages.some((m) => m && typeof m.content === 'string' && m.content.trim() === CONTINUE_SENTINEL)
    );
    const prevStoreCount = Number(prevScopeState?.lastStoreMessageCount || 0);
    const currStoreCount = Number(scope?.chatMeta?.storeMessageCount || seq.length || 0);
    const prevSavedActiveIds = new Set(
      [
        prevScopeState?.lastActiveUserId,
        prevScopeState?.lastRescuedChatMeta?.lastActiveUserChatId,
      ].filter((v) => typeof v === 'string' && v.trim().length > 0)
    );
    // Consult persisted canonical AND rescued active-user identities so an unchanged rescued user
    // turn never masquerades as fresh store advancement (H6-R41), while verified chronological
    // store growth (`currStoreCount > prevStoreCount` with a new store ID) still recovers mid-chat
    // prefill switches even when anonymous user text repeats like `"Keep going."` (H6-R43).
    const prevAlreadyHadLatestId = Boolean(
      latestStoreUser?.id &&
        (prevSavedActiveIds.has(latestStoreUser.id) ||
          prevTurns.some((t) => t.hasMemo && t.memo === latestStoreUser.id))
    );
    const storeGrewChronologically = Boolean(
      prevStoreCount > 0 && currStoreCount > prevStoreCount && !prevAlreadyHadLatestId
    );
    const prevHadLatestFp = Boolean(
      latestStoreUser?.fp &&
        (prevTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp)) ||
          (prevScopeState?.lastRescuedChatMeta?.lastActiveUserData &&
            `user\0${prevScopeState.lastRescuedChatMeta.lastActiveUserData.trim()}` === latestStoreUser.fp))
    );
    const currMatchesLatestUser = Boolean(
      latestStoreUser &&
        (strictTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp)) ||
          (latestStoreUser.fp &&
            latestStoreUser.fp.startsWith('user\0') &&
            Array.isArray(rawMessages) &&
            rawMessages.some(
              (m) =>
                m &&
                m.role === 'user' &&
                unmarkedUserMatchesLiveTarget(m, latestStoreUser.fp.slice('user\0'.length))
            )))
    );
    const hasFreshLiveUserAdvance = Boolean(
      hasPrev &&
        prevMatchedStore &&
        !storeEndsOnAssistant &&
        latestStoreUser &&
        !prevAlreadyHadLatestId &&
        currMatchesLatestUser &&
        (storeGrewChronologically || (prevStoreCount === 0 && !prevHadLatestFp))
    );
    const prefillCtx = {
      hasContinueSentinel: requestHasContinueSentinel,
      hasPrev,
      prevMatchedStore,
      hasFreshLiveUserAdvance,
      storeEndsOnAssistant,
      confirmedPostFps,
      charName: scope?.charName || '',
    };

    // Shared trailing-unmarked-turn correspondence check (H6-R24, H6-R27, H6-R31..R33, H6-R35..R38):
    // When historical turns keep canonical/removable markers and newer turn(s) lose both `memo` and
    // `removable` (single-marker or multi-marker), independently validate BOTH:
    //  1) unmarked trailing user turns (must match `latestStoreUser` when absent from `strictTurns`,
    //     or belong to `confirmedPostFps` when extending past a stored assistant without Continue), AND
    //  2) unmarked trailing assistant turns (validated independently of trailing-user rescue AND
    //     independently of `CONTINUE_SENTINEL` so divergent/foreign assistant dialogue can never slip through).
    const hasTrailingUnmarkedMismatch = () => {
      if (!Array.isArray(rawMessages) || rawMessages.length === 0 || !latestStoreUser) {
        return false;
      }
      const hasLatestUserInStrict = strictTurns.some((t) =>
        turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp)
      );
      let lastMarkedIdx = -1;
      for (let i = 0; i < rawMessages.length; i++) {
        const m = rawMessages[i];
        if (
          m &&
          (m.role === 'user' || m.role === 'assistant') &&
          m.removable !== false &&
          !isJevcacheSyntheticMessage(m) &&
          !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
          !(typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) &&
          (m.removable === true || (typeof m.memo === 'string' && m.memo.trim().length > 0))
        ) {
          lastMarkedIdx = i;
        }
      }
      if (lastMarkedIdx < 0) return false;

      const hasContinueSentinel = requestHasContinueSentinel;
      const trailingUnmarkedUsers = [];
      const trailingUnmarkedAssists = [];
      let lastTrailingUserRawIdx = -1;
      for (let i = lastMarkedIdx + 1; i < rawMessages.length; i++) {
        const m = rawMessages[i];
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
        if (m.removable === false || isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
        const txt = extractMessageTextForScope(m);
        if (txt === CONTINUE_SENTINEL) continue;
        if (!txt && !hasUsableStructuredPayload(m)) continue;
        if (m.role === 'user') {
          trailingUnmarkedUsers.push({ msg: m, fp: txt ? `user\0${txt}` : '', rawIdx: i });
          lastTrailingUserRawIdx = i;
        } else {
          trailingUnmarkedAssists.push({ msg: m, text: txt, fp: txt ? `assistant\0${txt}` : '', rawIdx: i });
        }
      }

      // (1) Unmarked trailing user validation
      if (trailingUnmarkedUsers.length > 0) {
        if (!hasLatestUserInStrict) {
          const liveTargetData =
            latestStoreUser.fp && latestStoreUser.fp.startsWith('user\0')
              ? latestStoreUser.fp.slice('user\0'.length)
              : (scope.chatMeta.lastActiveUserData || '');
          const matchedTrailingUser = liveTargetData
            ? trailingUnmarkedUsers.some(({ msg }) => unmarkedUserMatchesLiveTarget(msg, liveTargetData))
            : false;
          if (!matchedTrailingUser) {
            return true;
          }
        } else if (
          storeEndsOnAssistant &&
          rawMessages[lastMarkedIdx]?.role === 'assistant' &&
          !hasContinueSentinel
        ) {
          const hasUnconfirmedUser = trailingUnmarkedUsers.some(
            ({ fp }) => !(fp && confirmedPostFps.has(fp))
          );
          if (hasUnconfirmedUser) {
            return true;
          }
        }
      }

      // (2) Independent unmarked trailing assistant validation (runs EVEN AFTER trailing-user rescue
      //     AND EVEN WHEN `CONTINUE_SENTINEL` is present, H6-R35, H6-R36, H6-R38)
      if (trailingUnmarkedAssists.length > 0) {
        const storeFps = scope?.chatMeta?.storeTurnFingerprints;
        if (storeEndsOnAssistant) {
          const latestStoreAssistFp = seq.length > 0 ? seq[seq.length - 1]?.fp || '' : '';
          const nonPrefillAssists = trailingUnmarkedAssists.filter(
            ({ fp }) => !(fp && confirmedPostFps.has(fp))
          );
          if (nonPrefillAssists.length > 0) {
            const lastAssist = nonPrefillAssists[nonPrefillAssists.length - 1];
            if (!lastAssist.fp || lastAssist.fp !== latestStoreAssistFp) {
              return true;
            }
            for (let k = 0; k < nonPrefillAssists.length - 1; k++) {
              const fp = nonPrefillAssists[k].fp;
              if (!fp || !storeFps || !storeFps.has(fp)) {
                return true;
              }
            }
          }
        } else {
          // Store ends on a user turn:
          // - Any unmarked assistant BEFORE `lastTrailingUserRawIdx` is historical dialogue -> must exist in store.
          // - Any unmarked assistant AFTER `lastTrailingUserRawIdx` (or trailing after marked user) must either
          //   be a confirmed recurring prefill or a cold structural prefill stub (never Continue or foreign prose, H6-R38).
          for (let k = 0; k < trailingUnmarkedAssists.length; k++) {
            const aEntry = trailingUnmarkedAssists[k];
            const isVeryLastAssist =
              k === trailingUnmarkedAssists.length - 1 && aEntry.rawIdx > lastTrailingUserRawIdx;
            if (!isVeryLastAssist) {
              if (!aEntry.fp || !storeFps || !storeFps.has(aEntry.fp)) {
                return true;
              }
            } else if (!isAllowedTrailingAssistantPrefill(aEntry.fp, aEntry.text, prefillCtx)) {
              return true;
            }
          }
        }
      }

      return false;
    };

    if (!isMultiTurnOrAssistant) {
      if (!matchesSingleUserTurn(strictTurns[0])) {
        return true;
      }
      if (strictTurns[0].hasMemo || strictTurns[0].removable) {
        return hasTrailingUnmarkedMismatch();
      }
      return false;
    }

    // Unified per-turn store correspondence for multi-turn / assistant-bearing requests (covers
    // cold-start, greeting-only chats, full chats, forked chats, stripped memos, and partially stripped memos, H6-R6..R12):
    const hasUsableCheck = strictTurns.some((t) => turnMatchesScopeStore(t, scope) !== null);
    if (!hasUsableCheck) {
      // Conservative correspondence when structured turns carry no usable text or canonical IDs (H6-R9, H6-R19).
      if (strictTurns.some((t) => t.textlessStructured)) {
        const hasSelfMmMatch =
          hasPrev &&
          prevMatchedStore &&
          strictTurns.some((t) => t.mmFp && prevMmFpSet.has(t.mmFp));
        if (!hasSelfMmMatch) {
          return true;
        }
      }
      return false;
    }

    // Fully stripped fallback layout (`!hasExplicitMarker` — no `removable`/`memo` markers anywhere):
    // Require live active-user correspondence and ordered gap-free store alignment so shared preset cards
    // (`[End] Reply now.`, `[Depth-1 Note]`, `Narrator prefill:`) can never authorize unrelated chats (H6-R18, H6-R22, H6-R25).
    const isFallbackOnly = strictTurns.every((t) => t.fallbackTurn);
    if (isFallbackOnly) {
      const hasAnyAssistant = strictTurns.some((t) => t.role === 'assistant');
      // Single unmarked user + trailing unmatched assistant prefill -> validate sole user turn strictly
      // ONLY when the trailing assistant qualifies as a legitimate prefill (H6-R33, H6-R38).
      if (
        strictTurns.length === 2 &&
        strictTurns[0].role === 'user' &&
        strictTurns[1].role === 'assistant' &&
        turnMatchesScopeStore(strictTurns[1], scope) === false &&
        isAllowedTrailingAssistantPrefill(strictTurns[1].fp, '', prefillCtx)
      ) {
        return !matchesSingleUserTurn(strictTurns[0]);
      }
      if (hasAnyAssistant) {
        // Multi-turn with assistant reply(s): require ordered chronological store correspondence reaching the live active user.
        if (matchesOrderedStoreWithUnmarkedDepthCards(strictTurns, scope, confirmedPostFps, prefillCtx)) {
          return false;
        }
        // Special case: Turn 1 (single user + post-chat cards + trailing unmatched assistant prefill, no stored assistant yet).
        const nonTrailingAssist = strictTurns.slice(0, -1).some((t) => t.role === 'assistant');
        const lastIsUnmatchedAssist =
          strictTurns[strictTurns.length - 1].role === 'assistant' &&
          turnMatchesScopeStore(strictTurns[strictTurns.length - 1], scope) === false;
        if (
          !nonTrailingAssist &&
          lastIsUnmatchedAssist &&
          isAllowedTrailingAssistantPrefill(strictTurns[strictTurns.length - 1].fp, '', prefillCtx)
        ) {
          const userTurns = strictTurns.slice(0, -1).filter((t) => t.role === 'user');
          return !userTurns.some((t) => matchesSingleUserTurn(t));
        }
        return true;
      }
      // Unmarked user cards only (e.g. Turn 0 `[Depth-1 Note], activeUser, staticCard, <memory>, [End]`):
      // Require the destination's CURRENT active user (`matchesSingleUserTurn`) to be present (H6-R22, H6-R23).
      return !strictTurns.some((t) => t.role === 'user' && matchesSingleUserTurn(t));
    }

    // Check ordered chronological store correspondence first when unmarked inline depth cards (Depth-1, Depth-2, ...)
    // may appear inside a single-marker conversation window (H6-R17, H6-R21), then ALWAYS run trailing
    // unmarked validation (H6-R37).
    const hasUnmarkedUserInWindow = strictTurns.some(
      (t) => !t.removable && !t.hasMemo && t.role === 'user' && t.inChatWindow
    );
    if (
      hasUnmarkedUserInWindow &&
      matchesOrderedStoreWithUnmarkedDepthCards(strictTurns, scope, confirmedPostFps, prefillCtx)
    ) {
      return hasTrailingUnmarkedMismatch();
    }

    // 1. Every non-final turn must correspond to the resolved live chat store (or persisted history of this scope).
    for (let i = 0; i < strictTurns.length - 1; i++) {
      const t = strictTurns[i];
      const storeHit = turnMatchesScopeStore(t, scope);
      if (storeHit === false) {
        if (!hasPrev || !turnMatchesPrevLookup(t, prevMemoSet, prevFpSet)) {
          return true;
        }
      } else if (storeHit === null && t.textlessStructured) {
        if (!(t.mmFp && hasPrev && prevMatchedStore && prevMmFpSet.has(t.mmFp))) {
          return true;
        }
      }
    }

    // 2. Final turn correspondence & parent-at-fork / repeated-text / assistant-ended fork protection
    //    (H6-R6..R12, H6-R27, H6-R28, H6-R31):
    const lastTurn = strictTurns[strictTurns.length - 1];
    const lastStoreHit = turnMatchesScopeStore(lastTurn, scope);
    if (lastStoreHit === false) {
      // An incoming active user turn OR marked assistant turn (`removable: true` / `memo`) that
      // does not exist in the resolved chat store extends the chat beyond its confirmed history
      // (e.g. parent chat at fork point `[u1, a1]` receiving `a-u2` or empty-input `a2`, H6-R27, H6-R31).
      if (
        lastTurn.role === 'user' ||
        (lastTurn.role === 'assistant' && (lastTurn.hasMemo || lastTurn.removable))
      ) {
        if (!hasPrev || !prevMatchedStore || !turnMatchesPrevLookup(lastTurn, prevMemoSet, prevFpSet)) {
          return true;
        }
      }
      const liveLastId = scope.chatMeta.lastActiveUserChatId || '';
      const liveLastFp = scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '';
      const hasLiveLast = strictTurns.some((t) => turnMatchesTarget(t, liveLastId, liveLastFp));
      if ((liveLastId || liveLastFp) && !hasLiveLast) {
        return true;
      }
      if (hasPrev && prevMatchedStore && prevTurns.length > 0) {
        const prevLast = prevTurns[prevTurns.length - 1];
        const hasPrevLast = strictTurns.some((t) =>
          turnMatchesTarget(t, prevLast.hasMemo ? prevLast.memo : '', prevLast.fp)
        );
        if (!hasPrevLast) return true;
      }
    } else if (lastStoreHit === null && lastTurn.textlessStructured) {
      if (!(lastTurn.mmFp && hasPrev && prevMatchedStore && prevMmFpSet.has(lastTurn.mmFp))) {
        return true;
      }
    } else if (lastStoreHit === true && !lastTurn.hasMemo && seq.length >= 2) {
      // Memo-stripped multi-turn requests (`removable: true`, no memo): enforce ordered chronological
      // correspondence reaching the live active turn so repeated RP inputs ("Keep going." or repeated
      // assistant text) matching an older turn cannot bypass validation (H6-R27, H6-R28, H6-R31).
      if (strictTurns.length >= 2) {
        if (!matchesOrderedStoreWithUnmarkedDepthCards(strictTurns, scope, confirmedPostFps, prefillCtx)) {
          return true;
        }
      } else if (lastTurn.role === 'assistant' && !turnMatchesSeqEntry(lastTurn, seq[seq.length - 1])) {
        return true;
      }
    }

    // 3. Shared trailing-unmarked-turn correspondence check (H6-R24, H6-R27, H6-R31..R33, H6-R35, H6-R36)
    if (hasTrailingUnmarkedMismatch()) {
      return true;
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
      settings.useLorebookHints !== false ? '1' : '0',
      settings.dynamicLorebookIsolation !== false ? '1' : '0',
      settings.lorebookPoolEnabled !== false ? '1' : '0',
      settings.lorebookPoolMinTokens ?? 400,
      settings.maxLorebookPoolTokens ?? 12000,
      settings.maxLorebookPoolEntries ?? 24,
      settings.maxJevCallsPerTurn || 3,
      settings.actionConfidenceThreshold ?? 0.6,
      settings.boundaryConfidenceThreshold ?? 0.55,
      settings.contradictionWarningThreshold ?? 0.75,
      settings.contradictionRebaseThreshold ?? 0.9,
      settings.maxChangeRatio ?? 0.3,
      settings.maxDeltaTokens ?? 16000,
      settings.maxFrozenTurns ?? 12,
      settings.implicitTtlSeconds ?? 600,
      settings.maxStateBytes ?? 24000,
      settings.maxHunksPerBatch ?? 8,
    ].join(':');
  }

  function addUsageCostToStats(st, usage) {
    if (!usage) return;
    const total = Number(usage.costUsd || 0);
    const exact = Number.isFinite(Number(usage.exactCostUsd))
      ? Number(usage.exactCostUsd)
      : usage.costEstimated
        ? 0
        : total;
    const estimated = Number.isFinite(Number(usage.estimatedCostUsd))
      ? Number(usage.estimatedCostUsd)
      : usage.costEstimated
        ? total
        : 0;
    st.jevCostUsd = (st.jevCostUsd || 0) + total;
    st.jevExactCostUsd = (st.jevExactCostUsd || 0) + exact;
    st.jevEstimatedCostUsd = (st.jevEstimatedCostUsd || 0) + estimated;
  }

  function hasReachedEpochPolicyLimit(scopeState, settings) {
    const poolTokens = Number(scopeState?.lorebookPool?.totalPoolTokens || 0);
    const poolEntries = Number(scopeState?.lorebookPool?.totalPoolEntries || 0);
    const maxPoolTokens = settings?.maxLorebookPoolTokens ?? 12000;
    const maxPoolEntries = settings?.maxLorebookPoolEntries ?? 24;
    if (poolEntries > 0 && (poolTokens > maxPoolTokens || poolEntries > maxPoolEntries)) {
      return true;
    }
    const ledger = scopeState?.ledger;
    if (!ledger || !Array.isArray(ledger.turns) || ledger.turns.length === 0) {
      return false;
    }
    const maxDeltaTokens = settings?.maxDeltaTokens ?? 16000;
    if (ledger.totalDeltaTokens >= maxDeltaTokens) {
      return true;
    }
    const maxFrozenTurns = settings?.maxFrozenTurns ?? 12;
    if (ledger.frozenTurnCount >= maxFrozenTurns) {
      return true;
    }
    return false;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function enqueueAdmission(fn) {
    const p = admissionChain.then(fn, fn);
    admissionChain = p.then(() => {}, () => {});
    return p;
  }

  /**
   * @template T
   * @param {string} scopeKey
   * @param {() => Promise<T>} taskFn
   * @returns {Promise<T>}
   */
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
      lastAdmittedCacheKeyByScope.clear();
      knownScopeLiveIds.clear();
      knownScopeTurnFps.clear();
      return;
    }
    knownScopeLiveIds.delete(scopeKey);
    knownScopeTurnFps.delete(scopeKey);
    lastAdmittedCacheKeyByScope.delete(scopeKey);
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
    // Only optimize RisuAI main model requests; pass through submodel/memory/emotion/translate/otherAx/empty.
    if (modelMode !== 'model') {
      return messages;
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

    const nowMs = nowFn();
    // Capture arrival sequence, generation snapshot, provider config revision, and start chat-scope
    // lookup IMMEDIATELY upon hook invocation (before awaiting admission order) so switching chats
    // or updating API keys/settings while earlier requests are pending can never bind to the wrong
    // chat or republish stale cache entries (H6-R1..R3, H6-R5, M5-R1).
    const arrivalSeq = ++nextArrivalSeq;
    const entryConfigRev = configRevision;
    const arrivalGenSnap = storage.captureGenerationSnapshot();
    const settingsPromise = storage.getSettings();
    let debugLoggingEnabled = true;
    const scopePromise = settingsPromise.then((s) => {
      if (s && typeof s.debugLogging === 'boolean') {
        debugLoggingEnabled = s.debugLogging;
      }
      return s && s.enabled ? resolveChatScope(api, messages, s) : null;
    });
    // Attach no-op rejection handlers so queued requests never emit UnhandledPromiseRejection before awaiting.
    settingsPromise.catch(() => {});
    scopePromise.catch(() => {});
    const explicitMemos = extractExplicitChatMemos(messages);
    const incomingTurns = extractIncomingChatTurns(messages);

    try {
      const admitted = await enqueueAdmission(async () => {
        const settings = await settingsPromise;
        debugLoggingEnabled = settings.debugLogging !== false;
        if (!settings.enabled) {
          return { passthrough: true };
        }
        if (entryConfigRev !== configRevision) {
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
        if (storage.isGenerationStale(scope.scopeKey, entryGen) || entryConfigRev !== configRevision) {
          return { passthrough: true };
        }
        const rawHash = rawMessagesHash(messages);
        const cacheKey = `${scope.scopeKey}:${buildSettingsCacheSig(settings, providerSig)}:${rawHash}`;
        const effectiveRecentTtlMs =
          Number(settings.implicitTtlSeconds || 0) > 0
            ? Math.min(RECENT_REQUEST_TTL_MS, Number(settings.implicitTtlSeconds) * 1000)
            : RECENT_REQUEST_TTL_MS;

        pruneRecentCache(nowFn());
        const pendingForScope = activeScopeQueueCount.get(scope.scopeKey) || 0;
        const lastAdmittedKey = lastAdmittedCacheKeyByScope.get(scope.scopeKey) || null;
        // P1-LB-R9: Only hit recentRawCache when NO task is pending for this scope, and only
        // share an in-flight promise when no distinct intervening request was admitted after it.
        // Consecutive identical retries still deduplicate; overlapping A -> B -> A serializes in FIFO.
        const recent =
          pendingForScope === 0 && !scope.lorebookCatalogFailed
            ? recentRawCache.get(cacheKey)
            : null;
        if (
          recent &&
          recent.configRev === configRevision &&
          nowFn() - recent.at < effectiveRecentTtlMs &&
          !storage.isGenerationStale(scope.scopeKey, recent.gen)
        ) {
          return { cachedMessages: cloneMessages(recent.messages) };
        }

        const existingInFlight =
          lastAdmittedKey === cacheKey ? inFlightByCacheKey.get(cacheKey) : null;
        if (
          existingInFlight &&
          existingInFlight.configRev === configRevision &&
          !storage.isGenerationStale(scope.scopeKey, existingInFlight.gen)
        ) {
          return { sharedPromise: existingInFlight.promise };
        }

        // Evict stale same-scope recentRawCache entries immediately upon admitting a distinct request.
        const scopeCachePrefix = `${scope.scopeKey}:`;
        for (const k of [...recentRawCache.keys()]) {
          if (k.startsWith(scopeCachePrefix) && k !== cacheKey) {
            recentRawCache.delete(k);
          }
        }
        lastAdmittedCacheKeyByScope.set(scope.scopeKey, cacheKey);
        activeScopeQueueCount.set(scope.scopeKey, pendingForScope + 1);

        const workPromise = enqueueScopeTask(scope.scopeKey, async () => {
          try {
          // Reject stale queued requests BEFORE reading state or calling Jev (H6-R1, H6-R3, M5-R1).
          if (storage.isGenerationStale(scope.scopeKey, entryGen) || entryConfigRev !== configRevision) {
            return cloneMessages(messages);
          }
          const lastSeq = lastCommittedSeqByScope.get(scope.scopeKey) || 0;
          if (arrivalSeq < lastSeq) {
            return cloneMessages(messages);
          }

          const execNowMs = nowFn();
          pruneRecentCache(execNowMs);
          const queuedHit = !scope.lorebookCatalogFailed ? recentRawCache.get(cacheKey) : null;
          if (
            queuedHit &&
            queuedHit.configRev === configRevision &&
            execNowMs - queuedHit.at < effectiveRecentTtlMs &&
            !storage.isGenerationStale(scope.scopeKey, queuedHit.gen)
          ) {
            return cloneMessages(queuedHit.messages);
          }

          const [prevScopeState, apiKey] = await Promise.all([
            storage.getScopeState(scope.scopeKey),
            storage.getApiKey(provider),
          ]);
          // Re-verify generation & config revision after waiting on storage reset barriers (H6-R2, M5-R1),
          // and guard against cross-chat scope mismatch via unified per-turn store correspondence (H6-R5..R25).
          if (
            storage.isGenerationStale(scope.scopeKey, entryGen) ||
            entryConfigRev !== configRevision ||
            hasScopeStoreCorrespondenceMismatch(incomingTurns, scope, prevScopeState, messages)
          ) {
            return cloneMessages(messages);
          }
          recordKnownScopeSnapshot(scope, explicitMemos, extractStrictChatTurnFps(incomingTurns, scope));

          const isStaleNow = () =>
            storage.isGenerationStale(scope.scopeKey, entryGen) ||
            entryConfigRev !== configRevision;
          const makeAbortedStageRes = () => ({
            ok: false,
            reason: 'aborted_stale',
            callCount: 0,
            succeededCallCount: 0,
            failedCallCount: 0,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, exactCostUsd: 0, estimatedCostUsd: 0, costEstimated: false },
            latencyMs: 0,
          });

          const result = await processRequestTurn({
            scopeKey: scope.scopeKey,
            currRawMessages: messages,
            prevScopeState,
            chatMessageIds: scope.chatMessageIds,
            liveChatMessageIds: scope.liveChatMessageIds,
            chatMeta: scope.chatMeta,
            lorebookHints: scope.lorebookHints,
            lorebookEntries: scope.lorebookEntries,
            lorebookCatalogLoaded: scope.lorebookCatalogLoaded,
            settings,
            apiKey,
            nowMs: execNowMs,
            isStaleFn: isStaleNow,
            evaluateJevFn: ({ hunks, apiKey: key, settings: cfg, threeTurnProfile, maxBatches }) =>
              isStaleNow()
                ? Promise.resolve(makeAbortedStageRes())
                : evaluateHunksWithJev({
                    hunks,
                    apiKey: key,
                    settings: cfg,
                    threeTurnProfile,
                    maxBatches,
                    fetchFn,
                    api,
                  }),
            evaluateTailLayoutFn: ({ candidateSlots, contextInfo, apiKey: key, settings: cfg }) =>
              isStaleNow()
                ? Promise.resolve(makeAbortedStageRes())
                : evaluateTailLayoutWithJev({
                    candidateSlots,
                    contextInfo,
                    apiKey: key,
                    settings: cfg,
                    fetchFn,
                    api,
                  }),
            evaluateTailRefinementFn: ({ candidates, tailContext, apiKey: key, settings: cfg }) =>
              isStaleNow()
                ? Promise.resolve(makeAbortedStageRes())
                : evaluateTailRefinementWithJev({
                    candidates,
                    tailContext,
                    apiKey: key,
                    settings: cfg,
                    fetchFn,
                    api,
                  }),
          });

          const isStale =
            result.outcome === 'aborted_stale' ||
            isStaleNow() ||
            arrivalSeq < (lastCommittedSeqByScope.get(scope.scopeKey) || 0);
          const outputMessages = isStale ? cloneMessages(messages) : result.messages;

          if (result.nextScopeState && result.nextScopeState !== prevScopeState && !isStale) {
            const saved = await storage.saveScopeState(scope.scopeKey, result.nextScopeState, entryGen);
            if (saved) {
              lastCommittedSeqByScope.set(
                scope.scopeKey,
                Math.max(lastCommittedSeqByScope.get(scope.scopeKey) || 0, arrivalSeq)
              );
              // P1-LB-R4: Evict older same-scope entries from recentRawCache whenever a new
              // scope state commits so rapid `A -> B -> A` rerolls never return stale cached
              // output while leaving persisted storage on `B` (consecutive identical retries
              // remain cached via the freshly populated `cacheKey` below).
              const scopePrefix = `${scope.scopeKey}:`;
              for (const k of [...recentRawCache.keys()]) {
                if (k.startsWith(scopePrefix) && k !== cacheKey) {
                  recentRawCache.delete(k);
                }
              }
            }
          }

          // Never populate recentRawCache if config/generation changed in-flight (M5-R1/M5-R2),
          // if the turn failed open, or if the committed ledger already reached an Epoch policy limit (M1-R1).
          const reachedPolicyLimit = hasReachedEpochPolicyLimit(result.nextScopeState, settings);
          if (
            !isStale &&
            !storage.isGenerationStale(scope.scopeKey, entryGen) &&
            entryConfigRev === configRevision &&
            result.outcome !== 'fail_open' &&
            !reachedPolicyLimit
          ) {
            recentRawCache.set(cacheKey, {
              at: execNowMs,
              gen: entryGen,
              configRev: entryConfigRev,
              messages: cloneMessages(outputMessages),
            });
            // Keep retry cache strictly bounded at <= 16 entries (Low #1).
            pruneRecentCache(execNowMs);
          } else if (entryConfigRev === configRevision) {
            if (reachedPolicyLimit) {
              const scopePrefix = `${scope.scopeKey}:`;
              for (const k of [...recentRawCache.keys()]) {
                if (k.startsWith(scopePrefix)) recentRawCache.delete(k);
              }
            } else {
              recentRawCache.delete(cacheKey);
            }
          }

          // Update usage.cost and cache stats in an isolated try/catch so post-commit telemetry
          // errors NEVER abort or fail-open already-committed outputMessages (M4).
          try {
            await storage.updateStats((st) => {
              const madeJevCalls = Number(result.jevResult?.callCount || 0) > 0;
              st.totalRequests += 1;
              if (!isStale) {
                if (
                  !madeJevCalls &&
                  (result.outcome === 'fast_path' ||
                    result.outcome === 'fast_path_replay' ||
                    (result.outcome === 'continue_transient' && result.prefixPreserved))
                ) {
                  st.fastPathSkips += 1;
                }
                if (
                  !madeJevCalls &&
                  result.summary?.blueprintReusedCount > 0 &&
                  result.summary?.jevEvaluatedCount === 0
                ) {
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
              }
              if (result.jevResult) {
                const succeededCalls = Number.isFinite(Number(result.jevResult.succeededCallCount))
                  ? Math.max(0, Math.trunc(Number(result.jevResult.succeededCallCount)))
                  : result.jevResult.ok
                    ? Number.isFinite(Number(result.jevResult.callCount))
                      ? Math.max(0, Math.trunc(Number(result.jevResult.callCount)))
                      : 1
                    : 0;
                const failedCalls = Number.isFinite(Number(result.jevResult.failedCallCount))
                  ? Math.max(0, Math.trunc(Number(result.jevResult.failedCallCount)))
                  : result.jevResult.ok
                    ? 0
                    : 1;
                if (result.jevResult.ok) {
                  st.jevCalls += succeededCalls;
                  if (failedCalls > 0) {
                    st.jevErrors += failedCalls;
                  }
                  st.jevInputTokens += result.jevResult.usage?.inputTokens || 0;
                  addUsageCostToStats(st, result.jevResult.usage);
                  st.jevTotalLatencyMs += result.jevResult.latencyMs || 0;
                  if (result.jevResult.resolvedModel) {
                    st.lastResolvedModel = result.jevResult.resolvedModel;
                  }
                } else {
                  st.jevErrors += Math.max(1, failedCalls);
                  // Preserve usage/tokens/cost from any succeeded batches in a partial failure (M6).
                  const partialTokens = Number(result.jevResult.usage?.inputTokens || 0);
                  const partialCost = Number(result.jevResult.usage?.costUsd || 0);
                  if (succeededCalls > 0 || partialTokens > 0 || partialCost > 0) {
                    st.jevCalls += succeededCalls > 0 ? succeededCalls : 1;
                    st.jevInputTokens += partialTokens;
                    addUsageCostToStats(st, result.jevResult.usage);
                    st.jevTotalLatencyMs += result.jevResult.latencyMs || 0;
                    if (result.jevResult.resolvedModel) {
                      st.lastResolvedModel = result.jevResult.resolvedModel;
                    }
                  }
                }
              }
            });
          } catch {
            // Isolate post-commit stats storage failures from main request output (M4).
          }

          // Re-check live debugLogging consent inside storage.appendLog (M8-R2) so disabling
          // logging & clearing logs while a request is in-flight never recreates logs.
          if (settings.debugLogging) {
            try {
              const severity =
                result.outcome === 'fail_open' || result.outcome === 'aborted_stale' ? 'warn' : 'info';
              const diagPayload = {
                ...(result.diag || {}),
                ...(getHookOrder ? { hookOrder: getHookOrder() } : {}),
                rawShape: summarizeMessageShape(messages),
                outShape: summarizeMessageShape(outputMessages),
              };
              await storage.appendLog(severity, `request.${result.outcome}`, {
                v: VERSION,
                scopeKey: scope.scopeKey,
                reason: result.reason || null,
                prefixPreserved: isStale ? false : result.prefixPreserved,
                error: result.error || null,
                summary: isStale ? null : result.summary || null,
                diag: diagPayload,
                jev: result.jevResult
                  ? {
                      ok: result.jevResult.ok,
                      provider,
                      model: result.jevResult.resolvedModel || null,
                      calls: result.jevResult.callCount || 0,
                      ...(Number.isInteger(result.jevResult.succeededCallCount)
                        ? { succeededCalls: result.jevResult.succeededCallCount }
                        : {}),
                      ...(Number.isInteger(result.jevResult.failedCallCount) &&
                      result.jevResult.failedCallCount > 0
                        ? { failedCalls: result.jevResult.failedCallCount }
                        : {}),
                      stages: result.jevResult.stages || [],
                      latencyMs: result.jevResult.latencyMs || 0,
                      inputTokens: result.jevResult.usage?.inputTokens || 0,
                      costUsd: result.jevResult.usage?.costUsd || 0,
                      costEstimated: Boolean(result.jevResult.usage?.costEstimated),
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
            } catch {
              // Isolate post-commit debug log storage failures from main request output (M4).
            }
          }

          if (onRequestCompleted) {
            try {
              onRequestCompleted();
            } catch {
              // Ignore post-request hook scheduling errors
            }
          }

          return outputMessages;
          } finally {
            const rem = (activeScopeQueueCount.get(scope.scopeKey) || 1) - 1;
            if (rem <= 0) {
              activeScopeQueueCount.delete(scope.scopeKey);
            } else {
              activeScopeQueueCount.set(scope.scopeKey, rem);
            }
          }
        });

        const inFlightEntry = {
          promise: workPromise,
          gen: entryGen,
          configRev: entryConfigRev,
          scopeKey: scope.scopeKey,
        };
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
        if (debugLoggingEnabled) {
          await storage.appendLog('error', 'request.unhandled_fail_open', {
            error: redactString(err?.message || String(err)),
          });
        }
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
    try {
      await storage.updateStats((st) => {
        st.manualRebaseCount += 1;
      });
    } catch {
      // Ignore secondary stats errors on manual reset
    }
    if (settings.debugLogging) {
      try {
        await storage.appendLog('info', 'scope.manual_reset', { scopeKey: scope.scopeKey });
      } catch {
        // Ignore secondary log errors on manual reset
      }
    }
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
      lorebookPoolEntries: Number(state.lorebookPool?.totalPoolEntries || 0),
      lorebookPoolTokens: Number(state.lorebookPool?.totalPoolTokens || 0),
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
      configRevision += 1;
      const saved = await storage.saveSettings(next);
      configRevision += 1;
      invalidateScopeCaches(null);
      return saved;
    },
    /** @param {ApiProvider} [provider] */
    getApiKey: (provider = 'openrouter') => storage.getApiKey(provider),
    /**
     * @param {string} key
     * @param {ApiProvider} [provider]
     */
    saveApiKey: async (key, provider = 'openrouter') => {
      configRevision += 1;
      const saved = await storage.setApiKey(key, provider);
      configRevision += 1;
      invalidateScopeCaches(null);
      return saved;
    },
    getLocalStorageKind: () => storage.getLocalStorageKind(),
    getStats: () => storage.getStats(),
    resetStats: () => storage.resetStats(),
    getLogs: () => storage.getLogs(),
    clearLogs: () => storage.clearLogs(),
    async clearAllScopes() {
      storage.bumpGlobalGeneration();
      invalidateScopeCaches(null);
      await storage.clearAllScopes();
      try {
        const settings = await storage.getSettings();
        if (settings.debugLogging) {
          await storage.appendLog('warn', 'scope.clear_all', {});
        }
      } catch {
        // Ignore secondary log errors on clearAllScopes
      }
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
        try {
          await storage.updateStats((st) => {
            st.jevCalls += 1;
            st.jevInputTokens += res.usage?.inputTokens || 0;
            addUsageCostToStats(st, res.usage);
            st.jevTotalLatencyMs += res.latencyMs || 0;
            st.lastResolvedModel = res.resolvedModel || st.lastResolvedModel;
          });
        } catch {
          // Ignore secondary stats errors on connection test
        }
        if (effectiveSettings.debugLogging) {
          try {
            await storage.appendLog('info', 'connection.test_ok', {
              provider,
              ...(customEndpoint ? { endpoint: customEndpoint } : {}),
              model: res.resolvedModel,
              latencyMs: res.latencyMs,
              costUsd: res.usage?.costUsd || 0,
              costEstimated: Boolean(res.usage?.costEstimated),
            });
          } catch {
            // Ignore secondary log errors on connection test
          }
        }
      } else if (effectiveSettings.debugLogging) {
        try {
          await storage.appendLog('error', 'connection.test_failed', {
            provider,
            ...(customEndpoint ? { endpoint: customEndpoint } : {}),
            reason: res.reason,
            httpStatus: res.httpStatus || null,
            error: res.error,
          });
        } catch {
          // Ignore secondary log errors on connection test
        }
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

/**
 * @param {{
 *   api?: RisuaiApi,
 *   rebindDelayMs?: number,
 *   secondaryRebindDelayMs?: number,
 *   postFirstReqDelayMs?: number,
 *   nowFn?: () => number,
 *   fetchFn?: Function | null,
 * }} [options]
 */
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
    /** @type {any} */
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
