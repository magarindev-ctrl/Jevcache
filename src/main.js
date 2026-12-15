import {
  VERSION,
  DISPLAY_NAME,
  RECENT_REQUEST_TTL_MS,
  normalizeSettings,
  resolveApiEndpoint,
  resolveApiProvider,
  resolveModelSlug,
  estimateTokens,
  hashText,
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
  alignRenderedChatTurns,
  cloneMessages,
  diagnoseGreetingMatch,
  diagnoseTurnCorrespondence,
  hasMultimodal,
  isJevcacheSyntheticMessage,
  matchesGreetingText,
  matchesWrappedOrSystemizedTurn,
  multimodalFingerprint,
  rawMessagesHash,
  resolveChatScope,
  sealPostPreChatSystemRoles,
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
 *   isUnloaded?: (() => boolean) | null,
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
  const isUnloaded = typeof options.isUnloaded === 'function' ? options.isUnloaded : null;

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
  // Per-scope recurring template-card proof (2 advancing turns required before admitting
  // unverified unmarked post/pre assistant template cards, preserving H6 cross-chat isolation).
  const pendingTemplateCardObsByScope = new Map();
  const confirmedTemplateCardsByScope = new Map();
  const lastEmittedTransformByScope = new Map();
  const recentPassthroughLogAt = new Map();
  const hookTelemetry = {
    registrationState: 'unregistered',
    registrationError: null,
    hookVerifiedInvoked: false,
    unloadCleanupFailed: false,
    rebindCount: 0,
    rebindFailedCount: 0,
    lastRebindError: null,
    hookInvocations: 0,
    mainModelInvocations: 0,
    passthroughCount: 0,
    lastInvocationAt: null,
    lastModelMode: null,
    lastPassthroughReason: null,
    lastPassthroughAt: null,
    lastPassthroughDetails: null,
  };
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

  function summarizeTurnShape(text, targetText = '') {
    const s = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
    const t = typeof targetText === 'string' ? targetText.replace(/\r\n?/g, '\n').trim() : '';
    const classifyChar = (ch) => {
      if (!ch) return 'empty';
      if (ch === '<') return '<';
      if (ch === '>') return '>';
      if (ch === '[' || ch === '【' || ch === '「') return '[';
      if (ch === ']' || ch === '】' || ch === '」') return ']';
      if (ch === '#') return '#';
      if (ch === '*') return '*';
      if (ch === '-') return '-';
      return 'text';
    };
    let head = classifyChar(s[0] || '');
    const colonM = s.match(/^[^\n:：]{1,40}\s*[:：]\s*([\s\S]*)$/);
    if (colonM) {
      head = `colon:${classifyChar((colonM[1] || '').trim()[0] || '')}`;
    }
    const tail = classifyChar(s[s.length - 1] || '');
    const lines = s ? s.split('\n').length : 0;
    const containsTarget = Boolean(t && s && s.includes(t));
    return `len=${s.length},lines=${lines},head=${head},tail=${tail},targetLen=${t.length},containsTarget=${containsTarget}`;
  }

  function inferSystemizedSpeakerRole(text, charName = '') {
    let s = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
    if (!s) return null;
    // Unwrap up to 2 balanced outer XML/groupTemplate/bracket envelopes
    for (let depth = 0; depth < 2; depth++) {
      const m =
        s.match(/^<([^<>\n]{1,80})>\s*([\s\S]*?)\s*<\/\1>$/) ||
        s.match(/^<([A-Za-z0-9_.:-\u00C0-\uFFFF]{1,48})(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/\1>$/) ||
        s.match(/^\[([^\[\]\n]{1,64})\]\s*([\s\S]*?)\s*\[\/\1\]$/);
      if (!m) break;
      s = m[2].trim();
    }
    const sysStripped = s.replace(/^system\s*[:：]\s*/i, '').trim();
    if (sysStripped && sysStripped !== s) {
      s = sysStripped;
    }
    const colonMatch = s.match(/^([^\n:：]{1,48})\s*[:：]\s*([\s\S]+)$/);
    if (!colonMatch) return null;
    const headRaw = colonMatch[1].trim();
    const body = colonMatch[2].trim();
    if (!headRaw || !body) return null;
    const head = headRaw.replace(/\s+/g, ' ').toLowerCase();
    if (head === 'user' || head === 'human') return 'user';
    if (head === 'assistant' || head === 'char' || head === 'bot' || head === 'model') return 'assistant';
    const normChar = typeof charName === 'string' ? charName.trim().replace(/\s+/g, ' ').toLowerCase() : '';
    if (normChar && head === normChar) return 'assistant';
    return null;
  }

  function extractIncomingChatTurns(msgs, scope = null) {
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    let startIdx = -1;
    let firstMarkedIdx = -1;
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
        if (firstMarkedIdx < 0) firstMarkedIdx = i;
        lastMarkedIdx = i;
        markedCount += 1;
      }
    }
    const storeSeq = Array.isArray(scope?.chatMeta?.storeTurnSequence) ? scope.chatMeta.storeTurnSequence : null;
    const charNameForSys = scope?.charName || scope?.chatMeta?.charName || '';
    const sysScanStart = startIdx >= 0 ? startIdx : 0;
    const systemizedMatchesByIdx = new Map();
    const sysFullStoreCountsByIdx = new Map();
    if (storeSeq && storeSeq.length > 0) {
      // Unified optimal monotonic 1-to-1 alignment (`alignRenderedChatTurns`, Layer B):
      // Maximizes total valid chronological pairs while preferring canonical > exact > transformed
      // matches and newest repeated occurrences (R2-SYS-2), preventing greedy `seqPos` exhaustion.
      const sysCandidates = [];
      for (let i = sysScanStart; i < msgs.length; i++) {
        const m = msgs[i];
        if (!m || m.role !== 'system' || m.removable === false || isJevcacheSyntheticMessage(m)) continue;
        if (m.memo === 'NewChat' || (typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')) {
          continue;
        }
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
        const mMemo = typeof m.memo === 'string' ? m.memo.trim() : '';
        sysCandidates.push({ rawIdx: i, msg: m, memo: mMemo });
      }
      if (sysCandidates.length > 0) {
        const aligned = alignRenderedChatTurns(sysCandidates, storeSeq, {
          charName: charNameForSys,
          allowSystemized: true,
        });
        for (const [rIdx, cnt] of aligned.fullStoreCountsByRawIdx.entries()) {
          sysFullStoreCountsByIdx.set(rIdx, cnt);
        }
        for (const asgn of aligned.assignments) {
          const m = msgs[asgn.rawIdx];
          systemizedMatchesByIdx.set(asgn.rawIdx, asgn.seqEntry);
          if (m && (m.removable === true || (typeof m.memo === 'string' && m.memo.trim().length > 0))) {
            if (firstMarkedIdx < 0 || asgn.rawIdx < firstMarkedIdx) firstMarkedIdx = asgn.rawIdx;
            if (asgn.rawIdx > lastMarkedIdx) lastMarkedIdx = asgn.rawIdx;
            markedCount += 1;
          }
        }
      }
    }
    // Preserve unmatched systemized dialogue turns (e.g. `role: 'system'` with `removable: true`
    // and/or speaker prefix `user:`/`assistant:`) as correspondence evidence so foreign systemized
    // messages can never silently disappear during admission (H6-2, R2-H6-3).
    const unmatchedSystemizedByIdx = new Map();
    for (let i = sysScanStart; i < msgs.length; i++) {
      if (systemizedMatchesByIdx.has(i)) continue;
      const m = msgs[i];
      if (!m || m.role !== 'system' || m.removable === false || isJevcacheSyntheticMessage(m)) continue;
      if (m.memo === 'NewChat' || (typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')) {
        continue;
      }
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
      const txt = extractMessageTextForScope(m);
      if (!txt || txt === CONTINUE_SENTINEL) continue;
      const memo = typeof m.memo === 'string' && m.memo.trim() ? m.memo.trim() : '';
      const inferredRole = inferSystemizedSpeakerRole(txt, charNameForSys);
      const isMarkedSysDialogue =
        (m.removable === true && (Boolean(inferredRole) || Boolean(memo) || systemizedMatchesByIdx.size > 0)) ||
        Boolean(memo);
      const isUnmarkedSysDialogueInStream = !isMarkedSysDialogue && systemizedMatchesByIdx.size > 0 && Boolean(inferredRole);
      if (isMarkedSysDialogue || isUnmarkedSysDialogueInStream) {
        unmatchedSystemizedByIdx.set(i, {
          role: inferredRole || 'user',
          marked: isMarkedSysDialogue,
          memo,
        });
        if (isMarkedSysDialogue) {
          if (firstMarkedIdx < 0 || i < firstMarkedIdx) firstMarkedIdx = i;
          if (i > lastMarkedIdx) lastMarkedIdx = i;
          markedCount += 1;
        }
      }
    }
    const hasExplicitMarker = lastMarkedIdx >= 0;
    // Preserve unmarked historical dialogue before `lastMarkedIdx`:
    // - In single-marker layouts (`markedCount === 1`), an unmarked assistant between `[Start a new chat]`
    //   and `lastMarkedIdx` pulls in the entire preceding dialogue span (H6-R14, H6-R17, H6-R21).
    // - In multi-marker layouts (`markedCount >= 2`), ALWAYS preserve any unmarked `assistant` message
    //   sitting between the chat window start and `lastMarkedIdx` so foreign unmarked assistant replies
    //   interleaved between marked/systemized turns can NEVER vanish (R2-H6-3).
    let lastUnmarkedAssistantInWindowIdx = -1;
    const unmarkedAssistBetweenMarkedSet = new Set();
    const chatWindowScanStart = startIdx >= 0 ? startIdx : firstMarkedIdx;
    if (hasExplicitMarker && chatWindowScanStart >= 0 && lastMarkedIdx > chatWindowScanStart) {
      for (let i = chatWindowScanStart; i < lastMarkedIdx; i++) {
        const m = msgs[i];
        if (!m || m.role !== 'assistant') continue;
        if (m.removable === false || isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
        const mMemo = typeof m.memo === 'string' && m.memo.trim() ? m.memo.trim() : '';
        if (m.removable === true || mMemo) continue;
        const txt = extractMessageTextForScope(m);
        if (txt === CONTINUE_SENTINEL) continue;
        if (!txt && !hasUsableStructuredPayload(m)) continue;
        if (markedCount === 1 && startIdx >= 0) {
          lastUnmarkedAssistantInWindowIdx = i;
        } else {
          unmarkedAssistBetweenMarkedSet.add(i);
        }
      }
    }
    const fallbackStart = !hasExplicitMarker ? (startIdx >= 0 ? startIdx : 0) : -1;
    const turns = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      const sysEntry = systemizedMatchesByIdx.get(i) || null;
      const unmatchedSys = unmatchedSystemizedByIdx.get(i) || null;
      if (!sysEntry && !unmatchedSys && m.role !== 'user' && m.role !== 'assistant') continue;
      if (isJevcacheSyntheticMessage(m)) continue;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (typeof m.memo === 'string' && NON_CHAT_MEMOS_SET.has(m.memo)) continue;
      // Exclude explicit non-removable prompt/post cards (both user instructions and assistant prefills/cards, H6-R10 & H6-R13).
      if (m.removable === false) continue;
      const memo = typeof m.memo === 'string' && m.memo.trim() ? m.memo.trim() : '';
      const hasMemo = memo.length > 0;
      const isMarkedTurn = m.removable === true || hasMemo || Boolean(sysEntry) || Boolean(unmatchedSys);
      const isHistoricalBetweenMarkerAndActive =
        (markedCount === 1 &&
          lastUnmarkedAssistantInWindowIdx >= 0 &&
          i >= startIdx &&
          i <= lastUnmarkedAssistantInWindowIdx) ||
        unmarkedAssistBetweenMarkedSet.has(i);
      const isFallbackTurn = !hasExplicitMarker && i >= fallbackStart;
      if (hasExplicitMarker && !isMarkedTurn && !isHistoricalBetweenMarkerAndActive) continue;
      const isChatTurn = isMarkedTurn || isHistoricalBetweenMarkerAndActive || isFallbackTurn;
      if (!isChatTurn) continue;
      const txt = extractMessageTextForScope(m);
      if (txt === CONTINUE_SENTINEL) continue;
      const hasStructured = hasUsableStructuredPayload(m);
      if (!txt && !hasStructured) continue;
      const effectiveRole = sysEntry ? sysEntry.role : unmatchedSys ? unmatchedSys.role : m.role;
      // Keep `hasMemo` strictly for explicitly supplied canonical `m.memo` (never text-recovered
      // `sysEntry.id`) so recovered systemized turns still undergo full chronological verification (R2-H6-3, R2-H6-5).
      turns.push({
        memo,
        recoveredStoreId: sysEntry?.id || '',
        fp: sysEntry?.fp || (txt ? `${effectiveRole}\0${txt}` : ''),
        rawText: txt,
        rawIdx: i,
        mmFp: hasMultimodal(m) ? multimodalFingerprint(m) : '',
        role: effectiveRole,
        outgoingRole: m.role,
        removable: m.removable === true,
        hasMemo,
        systemized: Boolean(sysEntry || unmatchedSys),
        unmatchedSystemized: Boolean(unmatchedSys),
        fullStoreCandidateCount: sysFullStoreCountsByIdx.get(i) || 0,
        inChatWindow: isHistoricalBetweenMarkerAndActive,
        fallbackTurn: isFallbackTurn,
        textlessStructured: !txt && hasStructured,
      });
    }
    return turns;
  }

  function isVerifiedOpeningGreetingTurn(turn, scope) {
    if (!turn || turn.role !== 'assistant' || turn.hasMemo) return false;
    const candidates = scope?.chatMeta?.greetingCandidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return false;
    const txt =
      typeof turn.rawText === 'string' && turn.rawText
        ? turn.rawText
        : turn.fp && turn.fp.startsWith('assistant\0')
          ? turn.fp.slice('assistant\0'.length)
          : '';
    return matchesGreetingText(txt, candidates, scope?.charName || scope?.chatMeta?.charName || '', {
      allowSystemizedPrefix: turn.outgoingRole === 'system',
    });
  }

  function extractStrictChatTurnFps(turns, scope = null, confirmedOpeningFps = null) {
    return turns
      .filter((t, idx) => {
        if (!t.fp) return false;
        if (
          idx === 0 &&
          (isVerifiedOpeningGreetingTurn(t, scope) ||
            (confirmedOpeningFps && confirmedOpeningFps.has(t.fp)))
        ) {
          return false;
        }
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
      if (storeFps.has(turn.fp)) return true;
      const seq = scope?.chatMeta?.storeTurnSequence;
      if (Array.isArray(seq) && seq.length > 0 && turn.rawText) {
        const msgView = { role: turn.outgoingRole || turn.role, content: turn.rawText };
        const charName = scope?.charName || scope?.chatMeta?.charName || '';
        for (const se of seq) {
          if (matchesWrappedOrSystemizedTurn(msgView, se, { charName, allowSystemized: true })) {
            return true;
          }
        }
      }
      return false;
    }
    if (scope?.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      return false;
    }
    return null;
  }

  function turnMatchesSeqEntry(turn, entry, scope = null) {
    if (!turn || !entry) return false;
    if (turn.hasMemo && entry.id) {
      return turn.memo === entry.id;
    }
    if (turn.fp && entry.fp && turn.fp === entry.fp) {
      return true;
    }
    if (!turn.hasMemo && turn.rawText) {
      const msgView = { role: turn.outgoingRole || turn.role, content: turn.rawText };
      const charName = scope?.charName || scope?.chatMeta?.charName || '';
      if (matchesWrappedOrSystemizedTurn(msgView, entry, { charName, allowSystemized: true })) {
        return true;
      }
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
      charName = '',
    } = {}
  ) {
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

  function isFpKnownInOtherScope(fp, scopeKey) {
    if (!fp) return false;
    for (const [otherKey, otherFps] of knownScopeTurnFps.entries()) {
      if (otherKey !== scopeKey && otherFps && otherFps.has(fp)) {
        return true;
      }
    }
    return false;
  }

  function templateCardKey(kind, fp) {
    return `${kind}\0${fp}`;
  }

  function isValidConfirmedTemplateCard(rec) {
    return Boolean(
      rec &&
        typeof rec === 'object' &&
        rec.v === 2 &&
        typeof rec.fp === 'string' &&
        rec.fp.length > 0 &&
        (rec.kind === 'post' || rec.kind === 'pre') &&
        Number.isInteger(rec.offsetFromEnd) &&
        Number.isInteger(rec.offsetFromStart)
    );
  }

  function computeIncomingDialogueDigest(turns, seq, scope) {
    const seqKeys = [];
    const assistCountByFp = {};
    const userCountByFp = {};
    const explicitMemos = [];
    if (!Array.isArray(turns) || !Array.isArray(seq) || seq.length === 0) {
      return { sig: '', assistCountByFp, userCountByFp, explicitMemos };
    }
    for (const t of turns) {
      if (!t) continue;
      let matchedEntry = null;
      for (let j = seq.length - 1; j >= 0; j--) {
        if (turnMatchesSeqEntry(t, seq[j], scope)) {
          matchedEntry = seq[j];
          break;
        }
      }
      if (!matchedEntry) continue;
      const key = t.hasMemo ? `m:${t.memo}` : `f:${matchedEntry.fp || t.fp || ''}`;
      seqKeys.push(key);
      if (t.hasMemo && t.memo) explicitMemos.push(t.memo);
      const effFp = matchedEntry.fp || t.fp || '';
      if (matchedEntry.role === 'assistant' && effFp) {
        assistCountByFp[effFp] = (assistCountByFp[effFp] || 0) + 1;
      } else if (matchedEntry.role === 'user' && effFp) {
        userCountByFp[effFp] = (userCountByFp[effFp] || 0) + 1;
      }
    }
    return {
      sig: seqKeys.length > 0 ? hashText(seqKeys.join('\n')) : '',
      assistCountByFp,
      userCountByFp,
      explicitMemos,
    };
  }

  function recordPendingTemplateCardObservations(scopeKey, candidates) {
    if (!scopeKey || !Array.isArray(candidates) || candidates.length === 0) return;
    let map = pendingTemplateCardObsByScope.get(scopeKey);
    if (!map) {
      map = new Map();
      pendingTemplateCardObsByScope.set(scopeKey, map);
    }
    for (const cand of candidates) {
      if (!cand?.fp || (cand.kind !== 'post' && cand.kind !== 'pre')) continue;
      const key = templateCardKey(cand.kind, cand.fp);
      const { replaceExisting, ...storedCand } = cand;
      // Preserve earliest storeCount observation for the same card so repeated turns at the same
      // storeCount never erase the earlier baseline storeCount — UNLESS the earlier observation
      // was permanently invalidated by a user edit or layout shift (`replaceExisting`, R2-TEMPLATE-1).
      const prev = map.get(key);
      if (replaceExisting || !prev || prev.kind !== storedCand.kind || storedCand.storeCount < prev.storeCount) {
        map.set(key, storedCand);
      } else if (storedCand.storeCount === prev.storeCount) {
        map.set(key, {
          ...prev,
          offsetFromEnd: storedCand.offsetFromEnd,
          offsetFromStart: storedCand.offsetFromStart,
          ...(Number.isInteger(storedCand.offsetFromNewChat)
            ? { offsetFromNewChat: storedCand.offsetFromNewChat }
            : {}),
          ...(Number.isInteger(storedCand.gapToFirstStoreTurn)
            ? { gapToFirstStoreTurn: storedCand.gapToFirstStoreTurn }
            : {}),
          observedAtMs: storedCand.observedAtMs,
        });
      }
    }
    while (map.size > 16) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    if (pendingTemplateCardObsByScope.size > 64) {
      const oldestScope = pendingTemplateCardObsByScope.keys().next().value;
      if (oldestScope !== undefined) pendingTemplateCardObsByScope.delete(oldestScope);
    }
  }

  function commitConfirmedTemplateCards(scopeKey, cards) {
    if (!scopeKey || !Array.isArray(cards) || cards.length === 0) return;
    let map = confirmedTemplateCardsByScope.get(scopeKey);
    if (!map) {
      map = new Map();
      confirmedTemplateCardsByScope.set(scopeKey, map);
    }
    const pendingMap = pendingTemplateCardObsByScope.get(scopeKey);
    for (const card of cards) {
      if (!isValidConfirmedTemplateCard(card)) continue;
      const key = templateCardKey(card.kind, card.fp);
      map.set(key, { ...card });
      if (pendingMap) pendingMap.delete(key);
    }
    while (map.size > 16) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    if (confirmedTemplateCardsByScope.size > 64) {
      const oldestScope = confirmedTemplateCardsByScope.keys().next().value;
      if (oldestScope !== undefined) confirmedTemplateCardsByScope.delete(oldestScope);
    }
  }

  function computePreChatOffsets(rawIdx, ctx) {
    const newChatStartIdx = Number.isInteger(ctx?.newChatStartIdx) ? ctx.newChatStartIdx : -1;
    const firstMatchedRawIdx = Number.isInteger(ctx?.firstMatchedRawIdx) ? ctx.firstMatchedRawIdx : -1;
    const offsetFromNewChat =
      rawIdx >= 0 && newChatStartIdx >= 0 && rawIdx >= newChatStartIdx ? rawIdx - newChatStartIdx : -1;
    const gapToFirstStoreTurn =
      rawIdx >= 0 && firstMatchedRawIdx > rawIdx ? firstMatchedRawIdx - rawIdx : -1;
    return { offsetFromNewChat, gapToFirstStoreTurn };
  }

  function isPreChatPositionStable(entry, rawIdx, offsets, ref) {
    if (typeof ref.removable === 'boolean' && Boolean(entry?.removable) !== ref.removable) {
      return false;
    }
    const offsetFromStartStable =
      rawIdx >= 0 && Number.isInteger(ref.offsetFromStart) && ref.offsetFromStart >= 0 && Math.abs(rawIdx - ref.offsetFromStart) <= 2;
    const offsetFromNewChatStable =
      offsets.offsetFromNewChat >= 0 &&
      Number.isInteger(ref.offsetFromNewChat) &&
      ref.offsetFromNewChat >= 0 &&
      Math.abs(offsets.offsetFromNewChat - ref.offsetFromNewChat) <= 2;
    const gapToFirstStoreTurnStable =
      offsets.gapToFirstStoreTurn >= 1 &&
      Number.isInteger(ref.gapToFirstStoreTurn) &&
      ref.gapToFirstStoreTurn >= 1 &&
      Math.abs(offsets.gapToFirstStoreTurn - ref.gapToFirstStoreTurn) <= 2;
    return offsetFromStartStable || offsetFromNewChatStable || gapToFirstStoreTurnStable;
  }

  function matchesConfirmedTemplateCard(entry, kind, ctx) {
    const fp = entry?.fp || '';
    if (!fp || !ctx || (ctx.storeFps && ctx.storeFps.has(fp)) || isFpKnownInOtherScope(fp, ctx.scopeKey)) {
      return false;
    }
    const allowWarmedOpeningContinue = Boolean(
      kind === 'pre' &&
        ctx.isOpeningSlot &&
        ctx.hasPrev &&
        ctx.prevMatchedStore &&
        (ctx.storeEndsOnAssistant || ctx.hasContinueSentinel)
    );
    if (!allowWarmedOpeningContinue) {
      if (ctx.hasContinueSentinel || ctx.storeEndsOnAssistant || !ctx.currMatchesLatestUser) {
        return false;
      }
    }
    const rec = ctx.confirmedTemplateCards ? ctx.confirmedTemplateCards.get(templateCardKey(kind, fp)) : null;
    if (!isValidConfirmedTemplateCard(rec) || rec.kind !== kind || rec.fp !== fp) {
      return false;
    }
    const rawIdx = Number.isInteger(entry.rawIdx) ? entry.rawIdx : -1;
    const rawLen = Number(ctx.rawLen || 0);
    const offsetFromEnd = rawIdx >= 0 && rawLen > 0 ? rawLen - 1 - rawIdx : -1;
    if (kind === 'post') {
      return offsetFromEnd >= 0 && rec.offsetFromEnd >= 0 && Math.abs(offsetFromEnd - rec.offsetFromEnd) <= 2;
    }
    const preOffsets = computePreChatOffsets(rawIdx, ctx);
    return isPreChatPositionStable(entry, rawIdx, preOffsets, rec);
  }

  function checkOrObserveRecurringTemplateCard(entry, kind, ctx) {
    const fp = entry?.fp || '';
    if (!fp || !ctx) return { allowed: false, observeCandidate: null };
    // Always check already-confirmed cards first (with strict ownership/state guards inside
    // `matchesConfirmedTemplateCard`), then enforce Continue/storeEndsOnAssistant/live-user guards
    // BEFORE learning or confirming any unseen candidate card (H6-1).
    if (matchesConfirmedTemplateCard(entry, kind, ctx)) {
      return { allowed: true, newlyConfirmed: false, confirmedCard: null, observeCandidate: null };
    }
    if (
      ctx.hasContinueSentinel ||
      ctx.storeEndsOnAssistant ||
      !ctx.currMatchesLatestUser ||
      (ctx.storeFps && ctx.storeFps.has(fp)) ||
      isFpKnownInOtherScope(fp, ctx.scopeKey)
    ) {
      return { allowed: false, observeCandidate: null };
    }
    // Preserve H6-R41: never auto-confirm or learn an unseen card on a warmed scope whose live
    // chat store has NOT genuinely advanced to a brand-new user turn.
    if (ctx.hasPrev && ctx.prevMatchedStore && !ctx.hasFreshLiveUserAdvance) {
      return { allowed: false, observeCandidate: null };
    }
    const rawIdx = Number.isInteger(entry.rawIdx) ? entry.rawIdx : -1;
    const rawLen = Number(ctx.rawLen || 0);
    const offsetFromEnd = rawIdx >= 0 && rawLen > 0 ? rawLen - 1 - rawIdx : -1;
    const offsetFromStart = rawIdx;
    const preOffsets = kind === 'pre' ? computePreChatOffsets(rawIdx, ctx) : { offsetFromNewChat: -1, gapToFirstStoreTurn: -1 };
    const currStoreCount = Number(ctx.currStoreCount || 0);
    const seq = Array.isArray(ctx.seq) ? ctx.seq : [];
    const latestUserSeqIdx = Number.isInteger(ctx.latestUserSeqIdx) ? ctx.latestUserSeqIdx : -1;
    const latestUserId = ctx.latestStoreUser?.id || '';
    const latestUserFp = ctx.latestStoreUser?.fp || '';

    const currDigest = computeIncomingDialogueDigest(ctx.incomingTurns, seq, ctx.scope);
    const pendingMap = pendingTemplateCardObsByScope.get(ctx.scopeKey);
    const obs = pendingMap ? pendingMap.get(templateCardKey(kind, fp)) : null;
    let shouldReplaceInvalidatedObs = false;
    if (obs && obs.kind === kind && obs.fp === fp) {
      const storeAdvancedEnough =
        currStoreCount >= obs.storeCount + 2 &&
        seq.length > obs.seqLen &&
        latestUserSeqIdx > obs.latestUserSeqIdx;
      const prevObsEntry =
        obs.latestUserSeqIdx >= 0 && obs.latestUserSeqIdx < seq.length
          ? seq[obs.latestUserSeqIdx]
          : null;
      const prevObsStillIntact = Boolean(
        prevObsEntry &&
          prevObsEntry.role === 'user' &&
          (!obs.latestUserId || prevObsEntry.id === obs.latestUserId) &&
          (!obs.latestUserFp || prevObsEntry.fp === obs.latestUserFp)
      );
      const hasNewUserIdentity =
        !latestUserId || !obs.latestUserId || latestUserId !== obs.latestUserId;
      const interveningStoredAssists = [];
      if (obs.latestUserSeqIdx >= 0 && latestUserSeqIdx > obs.latestUserSeqIdx) {
        for (let s = obs.latestUserSeqIdx + 1; s < latestUserSeqIdx; s++) {
          if (seq[s]?.role === 'assistant') {
            interveningStoredAssists.push(seq[s]);
          }
        }
      }
      const hasInterveningStoredAssist = interveningStoredAssists.length > 0;
      const posStable =
        kind === 'post'
          ? offsetFromEnd >= 0 && obs.offsetFromEnd >= 0 && Math.abs(offsetFromEnd - obs.offsetFromEnd) <= 2
          : isPreChatPositionStable(entry, offsetFromStart, preOffsets, obs);

      // Require request-side dialogue advancement distinct from the original observation so
      // resubmitting an identical request with repeated dialogue (e.g. `...` / `계속`) can NEVER
      // confirm a foreign card solely from destination-store growth (R2-H6-1).
      const dialogueChanged = Boolean(currDigest.sig && obs.incomingDialogueSig && currDigest.sig !== obs.incomingDialogueSig);
      const prevExplicitSet = new Set(Array.isArray(obs.incomingExplicitMemos) ? obs.incomingExplicitMemos : []);
      const currExplicitSet = new Set(currDigest.explicitMemos);
      const hasVerifiedCanonicalAdvance = Boolean(
        dialogueChanged &&
          ctx.currLatestUserHasVerifiedMemo &&
          obs.latestUserId &&
          latestUserId &&
          latestUserId !== obs.latestUserId &&
          !prevExplicitSet.has(latestUserId)
      );
      const prevAssistCounts = obs.incomingAssistCounts || {};
      const prevUserCounts = obs.incomingUserCounts || {};
      const hasNewAssistOccurrence =
        dialogueChanged &&
        interveningStoredAssists.some((ae) => {
          if (ae.id && currExplicitSet.has(ae.id) && !prevExplicitSet.has(ae.id)) return true;
          if (!ae.fp) return false;
          const currCnt = currDigest.assistCountByFp[ae.fp] || 0;
          const prevCnt = prevAssistCounts[ae.fp] || 0;
          return currCnt > prevCnt;
        });
      const userOccurrenceAdvanced =
        !latestUserFp ||
        !(prevUserCounts[latestUserFp] > 0) ||
        (currDigest.userCountByFp[latestUserFp] || 0) > (prevUserCounts[latestUserFp] || 0) ||
        interveningStoredAssists.some((ae) => ae.fp && (currDigest.assistCountByFp[ae.fp] || 0) > 0 && !(prevAssistCounts[ae.fp] > 0));
      const hasRequestAdvancement =
        hasVerifiedCanonicalAdvance || (hasNewAssistOccurrence && userOccurrenceAdvanced);

      if (
        storeAdvancedEnough &&
        prevObsStillIntact &&
        hasNewUserIdentity &&
        hasInterveningStoredAssist &&
        hasRequestAdvancement &&
        posStable
      ) {
        return {
          allowed: true,
          newlyConfirmed: true,
          confirmedCard: {
            v: 2,
            fp,
            kind,
            offsetFromEnd,
            offsetFromStart,
            ...(kind === 'pre'
              ? {
                  offsetFromNewChat: preOffsets.offsetFromNewChat,
                  gapToFirstStoreTurn: preOffsets.gapToFirstStoreTurn,
                  removable: Boolean(entry.removable),
                }
              : {}),
            confirmedAtMs: nowFn(),
          },
          observeCandidate: null,
        };
      }
      // If the earlier observation became permanently invalidated (user edited Turn 1 or changed
      // trailing template layout), replace it with the current independently verified observation so
      // future advancing turns can recover cleanly (R2-TEMPLATE-1).
      if (!prevObsStillIntact || !posStable) {
        shouldReplaceInvalidatedObs = true;
      }
    }

    if (rawIdx >= 0 && currStoreCount >= 1 && latestUserSeqIdx >= 0 && currDigest.sig) {
      return {
        allowed: false,
        observeCandidate: {
          fp,
          role: entry.role || 'assistant',
          kind,
          offsetFromEnd,
          offsetFromStart,
          ...(kind === 'pre'
            ? {
                offsetFromNewChat: preOffsets.offsetFromNewChat,
                gapToFirstStoreTurn: preOffsets.gapToFirstStoreTurn,
                removable: Boolean(entry.removable),
              }
            : {}),
          storeCount: currStoreCount,
          seqLen: seq.length,
          latestUserSeqIdx,
          latestUserId,
          latestUserFp,
          incomingDialogueSig: currDigest.sig,
          incomingAssistCounts: currDigest.assistCountByFp,
          incomingUserCounts: currDigest.userCountByFp,
          incomingExplicitMemos: currDigest.explicitMemos,
          replaceExisting: shouldReplaceInvalidatedObs,
          observedAtMs: nowFn(),
        },
      };
    }
    return { allowed: false, observeCandidate: null };
  }

  /**
   * Verify whether an unmarked non-chat `role: 'assistant'` message sitting inside the chat window
   * is an inline Depth-1/Depth-N plugin/lorebook injection (e.g. external memory `placement_messages`
   * injected directly between verified `assistant` turn `seq[s]` and adjacent `user` turn `seq[s+1]`)
   * rather than a foreign reply replacing a stored assistant turn (strictly preserves R2-H6-3A/B).
   */
  function isVerifiedInlineDepthAssistantCard(idx, turns, seq, scope) {
    if (!Array.isArray(turns) || !Array.isArray(seq) || seq.length < 2) return false;
    if (idx <= 0 || idx >= turns.length - 1) return false;
    const t = turns[idx];
    if (
      !t ||
      t.hasMemo ||
      t.removable ||
      t.systemized ||
      t.outgoingRole !== 'assistant' ||
      !t.inChatWindow ||
      isFpKnownInOtherScope(t.fp, scope?.scopeKey)
    ) {
      return false;
    }
    let prevIdx = idx - 1;
    while (
      prevIdx >= 0 &&
      turns[prevIdx] &&
      !turns[prevIdx].hasMemo &&
      !turns[prevIdx].removable &&
      !turns[prevIdx].systemized &&
      turns[prevIdx].inChatWindow &&
      turnMatchesScopeStore(turns[prevIdx], scope) === false
    ) {
      prevIdx -= 1;
    }
    let nextIdx = idx + 1;
    while (
      nextIdx < turns.length &&
      turns[nextIdx] &&
      !turns[nextIdx].hasMemo &&
      !turns[nextIdx].removable &&
      !turns[nextIdx].systemized &&
      turns[nextIdx].inChatWindow &&
      turnMatchesScopeStore(turns[nextIdx], scope) === false
    ) {
      nextIdx += 1;
    }
    if (prevIdx < 0 || nextIdx >= turns.length) return false;
    const prevT = turns[prevIdx];
    const nextT = turns[nextIdx];
    for (let s = seq.length - 2; s >= 0; s--) {
      if (
        seq[s]?.role === 'assistant' &&
        seq[s + 1]?.role === 'user' &&
        turnMatchesSeqEntry(prevT, seq[s], scope) &&
        turnMatchesSeqEntry(nextT, seq[s + 1], scope)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Verify an established multi-turn chat (`seq.length >= 6`, user-ended) where a preset/plugin
   * wraps the latest active user input inside an unmarked structured multi-line `role: 'assistant'`
   * card (`head=[`/`<`/`#`, lines >= 2, verbatim containing `seq[last].rawText`) immediately after
   * >= 4 verified consecutive historical turns ending on `seq[last - 1]` (`assistant`), followed by
   * a trailing marked `user` card. Strictly rejects forked/foreign chats and skipped assistant turns.
   */
  function isVerifiedWrappedLatestUserTail(turns, seq, scope) {
    if (!Array.isArray(turns) || !Array.isArray(seq) || seq.length < 6 || turns.length < 6) {
      return false;
    }
    const lastStore = seq[seq.length - 1];
    const prevStore = seq[seq.length - 2];
    if (!lastStore || lastStore.role !== 'user' || !prevStore || prevStore.role !== 'assistant') {
      return false;
    }
    const lastStoreRaw = typeof lastStore.rawText === 'string' ? lastStore.rawText.trim() : '';
    if (!lastStoreRaw) return false;
    const penult = turns[turns.length - 2];
    const tailTurn = turns[turns.length - 1];
    if (
      !penult ||
      penult.hasMemo ||
      penult.removable ||
      penult.systemized ||
      penult.outgoingRole !== 'assistant' ||
      !penult.inChatWindow ||
      isFpKnownInOtherScope(penult.fp, scope?.scopeKey)
    ) {
      return false;
    }
    if (!tailTurn || tailTurn.role !== 'user') return false;
    const penultRaw = typeof penult.rawText === 'string' ? penult.rawText.replace(/\r\n?/g, '\n').trim() : '';
    if (!penultRaw || !penultRaw.includes('\n') || !/^[<[#]/.test(penultRaw)) return false;
    if (!penultRaw.includes(lastStoreRaw)) return false;
    // Require the 4 immediately preceding turns to match `seq[last - 5 .. last - 2]` with ZERO gaps!
    for (let k = 1; k <= 4; k++) {
      const tCheck = turns[turns.length - 2 - k];
      const sCheck = seq[seq.length - 1 - k];
      if (!tCheck || !sCheck || !turnMatchesSeqEntry(tCheck, sCheck, scope)) {
        return false;
      }
    }
    return true;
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
    prefillCtx = null,
    templateCtx = null
  ) {
    const seq = scope?.chatMeta?.storeTurnSequence;
    if (!Array.isArray(seq) || seq.length < 2) {
      return { matched: false, reason: 'ordered_store_too_short', newlyConfirmedCards: [], observeCandidates: [] };
    }
    const storeEndsOnAssistant = seq[seq.length - 1]?.role === 'assistant';
    let lastUserSeqIdx = -1;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (seq[j].role === 'user') {
        lastUserSeqIdx = j;
        break;
      }
    }
    if (lastUserSeqIdx < 0) {
      return { matched: false, reason: 'ordered_store_no_user', newlyConfirmedCards: [], observeCandidates: [] };
    }

    // Exclude a verified opening character greeting (`firstMessage` / selected `alternateGreetings[fmIndex]`)
    // when absent from `chat.message` so cold-start fallback/memo-stripped chats align cleanly.
    const workingTurns =
      strictTurns.length >= 2 &&
      isVerifiedOpeningGreetingTurn(strictTurns[0], scope) &&
      turnMatchesScopeStore(strictTurns[0], scope) !== true
        ? strictTurns.slice(1)
        : strictTurns;

    const matched = [];
    const skippedUnmarkedUserTurnPositions = [];
    const newlyConfirmedCards = [];
    const observeCandidates = [];
    let unconfirmedPostStubCount = 0;
    let firstRejectReason = null;
    let firstRejectDetails = null;
    let cursor = seq.length - 1;

    for (let k = workingTurns.length - 1; k >= 0; k--) {
      const t = workingTurns[k];
      let found = -1;
      for (let j = cursor; j >= 0; j--) {
        if (turnMatchesSeqEntry(t, seq[j], scope)) {
          found = j;
          break;
        }
      }
      if (found >= 0) {
        matched.push({ turnPos: k, seqIdx: found, role: seq[found].role || t.role });
        cursor = found - 1;
        continue;
      }

      const isPostChatZone = matched.length === 0;
      const isPreChatZone = matched.length > 0 && cursor < 0;
      const isUnmarkedAssist = !t.removable && !t.hasMemo && t.role === 'assistant';
      const isUnmarkedUserCandidate =
        !t.removable && !t.hasMemo && t.role === 'user' && (t.inChatWindow || t.fallbackTurn);

      if (isPostChatZone && isUnmarkedAssist) {
        if (templateCtx && matchesConfirmedTemplateCard(t, 'post', templateCtx)) {
          continue;
        }
        const allowedStub =
          unconfirmedPostStubCount === 0 &&
          isAllowedTrailingAssistantPrefill(t.fp, t.rawText || '', {
            hasContinueSentinel: Boolean(prefillCtx?.hasContinueSentinel),
            hasPrev: Boolean(prefillCtx?.hasPrev),
            prevMatchedStore: Boolean(prefillCtx?.prevMatchedStore),
            hasFreshLiveUserAdvance: Boolean(prefillCtx?.hasFreshLiveUserAdvance),
            storeEndsOnAssistant,
            charName: prefillCtx?.charName || scope?.charName || '',
          });
        if (allowedStub) {
          unconfirmedPostStubCount += 1;
          continue;
        }
        if (templateCtx) {
          const recurring = checkOrObserveRecurringTemplateCard(t, 'post', templateCtx);
          if (recurring.allowed) {
            if (recurring.newlyConfirmed && recurring.confirmedCard) {
              newlyConfirmedCards.push(recurring.confirmedCard);
            }
            continue;
          }
          if (recurring.observeCandidate) {
            observeCandidates.push(recurring.observeCandidate);
            if (!firstRejectReason) {
              firstRejectReason =
                skippedUnmarkedUserTurnPositions.length > 0
                  ? 'unverified_assistant_before_trailing_user'
                  : 'unrecognized_assistant_prefill';
              firstRejectDetails = {
                assistantIndex: Number.isInteger(t.rawIdx) ? t.rawIdx + 1 : null,
                assistantChars: (t.rawText || '').length,
                trailingUserCountAfterAssistant: skippedUnmarkedUserTurnPositions.length,
              };
            }
            // Continue scanning remaining turns solely to verify whether history aligns cleanly
            // before recording a safe observation (still returns matched: false below).
            continue;
          }
        }
        return {
          matched: false,
          reason:
            skippedUnmarkedUserTurnPositions.length > 0
              ? 'unverified_assistant_before_trailing_user'
              : 'unrecognized_assistant_prefill',
          details: {
            assistantIndex: Number.isInteger(t.rawIdx) ? t.rawIdx + 1 : null,
            assistantChars: (t.rawText || '').length,
            trailingUserCountAfterAssistant: skippedUnmarkedUserTurnPositions.length,
          },
          newlyConfirmedCards: [],
          observeCandidates: [],
        };
      }

      if (isPreChatZone && isUnmarkedAssist && templateCtx) {
        const earliestMatched = matched.length > 0 ? workingTurns[matched[matched.length - 1].turnPos] : null;
        const preCtx = {
          ...templateCtx,
          firstMatchedRawIdx: Number.isInteger(earliestMatched?.rawIdx)
            ? earliestMatched.rawIdx
            : templateCtx.firstMatchedRawIdx,
        };
        const recurring = checkOrObserveRecurringTemplateCard(t, 'pre', preCtx);
        if (recurring.allowed) {
          if (recurring.newlyConfirmed && recurring.confirmedCard) {
            newlyConfirmedCards.push(recurring.confirmedCard);
          }
          continue;
        }
        if (recurring.observeCandidate) {
          observeCandidates.push(recurring.observeCandidate);
          if (!firstRejectReason) {
            firstRejectReason = 'unverified_pre_chat_assistant_card';
            firstRejectDetails = {
              assistantIndex: Number.isInteger(t.rawIdx) ? t.rawIdx + 1 : null,
              assistantChars: (t.rawText || '').length,
            };
          }
          continue;
        }
      }

      if (isUnmarkedUserCandidate) {
        skippedUnmarkedUserTurnPositions.push(k);
      } else if (isVerifiedInlineDepthAssistantCard(k, workingTurns, seq, scope)) {
        continue;
      } else {
        return {
          matched: false,
          reason: 'ordered_store_mismatch',
          details: {
            unmatchedRole: t.role,
            unmatchedIndex: Number.isInteger(t.rawIdx) ? t.rawIdx + 1 : null,
          },
          newlyConfirmedCards: [],
          observeCandidates: [],
        };
      }
    }

    if (matched.length < 2) {
      return { matched: false, reason: 'ordered_store_insufficient_matches', newlyConfirmedCards: [], observeCandidates: [] };
    }
    matched.reverse();
    const firstMatch = matched[0];
    const lastMatch = matched[matched.length - 1];
    const hasAssistant = matched.some((m) => m.role === 'assistant');
    const hasUser = matched.some((m) => m.role === 'user');
    if (!hasAssistant || !hasUser) {
      return { matched: false, reason: 'ordered_store_missing_role', newlyConfirmedCards: [], observeCandidates: [] };
    }
    if (lastMatch.seqIdx < lastUserSeqIdx) {
      return { matched: false, reason: 'ordered_store_stale_tail', newlyConfirmedCards: [], observeCandidates: [] };
    }

    // Reject unconfirmed new user turn extending past a stored trailing assistant reply (H6-R27 at-fork),
    // while allowing previously confirmed recurring post-chat user instructions (H6-R32).
    if (
      seq[lastMatch.seqIdx]?.role === 'assistant' &&
      skippedUnmarkedUserTurnPositions.some((pos) => {
        if (pos <= lastMatch.turnPos) return false;
        const fp = workingTurns[pos]?.fp || '';
        return !(fp && confirmedPostFps && confirmedPostFps.has(fp));
      })
    ) {
      return { matched: false, reason: 'unconfirmed_trailing_user', newlyConfirmedCards: [], observeCandidates: [] };
    }

    // Per-interval check: allow pure split-range sliding gaps (`sB - sA > 1` with zero unmatched
    // user turns inside the gap, H6-R29), while rejecting any unmatched user turn sitting inside a
    // store gap (replaced historical turn!).
    for (let p = 0; p < matched.length - 1; p++) {
      const a = matched[p];
      const b = matched[p + 1];
      if (b.seqIdx - a.seqIdx > 1) {
        if (skippedUnmarkedUserTurnPositions.some((pos) => pos > a.turnPos && pos < b.turnPos)) {
          return { matched: false, reason: 'ordered_store_replaced_gap_turn', newlyConfirmedCards: [], observeCandidates: [] };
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
      return { matched: false, reason: 'ordered_store_replaced_leading_user', newlyConfirmedCards: [], observeCandidates: [] };
    }

    // If history aligned cleanly EXCEPT for unverified post/pre assistant template card(s),
    // return `matched: false` with safe `observeCandidates` so the caller rejects this turn
    // cleanly without touching ScopeState while enabling 2-turn confirmation on the next turn.
    if (firstRejectReason) {
      return {
        matched: false,
        reason: firstRejectReason,
        details: firstRejectDetails,
        newlyConfirmedCards: [],
        observeCandidates,
      };
    }

    return { matched: true, reason: null, newlyConfirmedCards, observeCandidates: [] };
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

  function turnMatchesTarget(turn, targetId, targetFp, scope = null) {
    if (targetId && turn.hasMemo) {
      return turn.memo === targetId;
    }
    if (targetFp && turn.fp) {
      if (turn.fp === targetFp) return true;
      if (!turn.hasMemo && turn.rawText && targetFp.includes('\0')) {
        const sep = targetFp.indexOf('\0');
        const targetRole = targetFp.slice(0, sep);
        const targetRaw = targetFp.slice(sep + 1);
        if (
          matchesWrappedOrSystemizedTurn(
            { role: turn.outgoingRole || turn.role, content: turn.rawText },
            { role: targetRole, fp: targetFp, rawText: targetRaw },
            { charName: scope?.charName || '', allowSystemized: true }
          )
        ) {
          return true;
        }
      }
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

  function evaluateKnownOtherScopeMismatch(explicitMemos, incomingTurns, scope) {
    if (!scope?.scopeKey) return { mismatch: false, reason: null, details: null };

    // 1. Switch into an empty chat while carrying existing multi-turn conversation history (H6-R7).
    if (scope.chatMeta && scope.chatMeta.storeMessageCount === 0) {
      const nonGreetingTurns = incomingTurns.filter(
        (t, idx) => !(idx === 0 && isVerifiedOpeningGreetingTurn(t, scope))
      );
      const hasAssistantTurn = nonGreetingTurns.some((t) => t.role === 'assistant');
      const removableCount = nonGreetingTurns.filter((t) => t.removable).length;
      if (hasAssistantTurn || removableCount >= 2 || explicitMemos.length >= 2) {
        return {
          mismatch: true,
          reason: 'empty_store_with_history',
          details: {
            storeMessageCount: 0,
            incomingTurnCount: incomingTurns.length,
            explicitMemoCount: explicitMemos.length,
          },
        };
      }
    }

    // 2. Unified per-turn cross-scope ownership check (canonical IDs where present, text fingerprints otherwise, H6-R5..R13).
    for (let idx = 0; idx < incomingTurns.length; idx++) {
      const turn = incomingTurns[idx];
      if (idx === 0 && isVerifiedOpeningGreetingTurn(turn, scope)) continue;
      if (turnMatchesScopeStore(turn, scope) === true) continue;
      if (turn.hasMemo) {
        for (const [otherKey, otherIds] of knownScopeLiveIds.entries()) {
          if (otherKey !== scope.scopeKey && otherIds.has(turn.memo)) {
            return {
              mismatch: true,
              reason: 'known_other_scope_memo',
              details: { turnRole: turn.role, turnIndex: Number.isInteger(turn.rawIdx) ? turn.rawIdx + 1 : null },
            };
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
            return {
              mismatch: true,
              reason: 'known_other_scope_fp',
              details: { turnRole: turn.role, turnIndex: Number.isInteger(turn.rawIdx) ? turn.rawIdx + 1 : null },
            };
          }
        }
      }
    }
    return { mismatch: false, reason: null, details: null };
  }

  function unmarkedUserMatchesLiveTarget(msg, targetData, charName = '') {
    if (!msg || msg.role !== 'user' || !targetData) return false;
    const rawText = extractMessageTextForScope(msg);
    if (!rawText) return false;
    const normTarget = targetData.replace(/\r\n?/g, '\n').trim();
    if (!normTarget) return false;
    const normTrim = rawText.replace(/\r\n?/g, '\n').trim();
    if (normTrim === normTarget) return true;
    // Strict deterministic envelope matching only (no loose line-bounded prose containment, R2-H6-4).
    return matchesWrappedOrSystemizedTurn(
      msg,
      { role: 'user', rawText: normTarget, fp: `user\0${normTarget}` },
      { charName, allowSystemized: false }
    );
  }

  /**
   * Lightweight default guard (when `strictScopeGuard` is off): never blocks real RisuAI chats
   * regardless of `sendChatAsSystem`, `editprocess`, or external memory plugins, while still
   * safely passing through tiny auxiliary plugin requests (<= 3 messages, no chat markers, no
   * match to active user) accidentally sent under `modelMode === 'model'`.
   */
  function evaluateLightweightAuxiliaryGuard(rawMessages, scope, prevScopeState) {
    const ok = { mismatch: false, reason: null, details: null, newlyConfirmedCards: [], observeCandidates: [] };
    if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > 3) {
      return ok;
    }
    const chatIds = scope?.chatMessageIds;
    const hasChatSignal = rawMessages.some(
      (m) =>
        m &&
        (m.removable === true ||
          m.memo === 'NewChat' ||
          (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]') ||
          (typeof m.memo === 'string' && chatIds && chatIds.has(m.memo.trim())))
    );
    if (hasChatSignal) return ok;

    const storeCount = Number(scope?.chatMeta?.storeMessageCount || 0);
    const prevRawLen = Array.isArray(prevScopeState?.lastRawMessages)
      ? prevScopeState.lastRawMessages.length
      : 0;
    if (storeCount < 2 && prevRawLen < 6) return ok;

    const lastUserData =
      typeof scope?.chatMeta?.lastActiveUserData === 'string'
        ? scope.chatMeta.lastActiveUserData.trim()
        : '';
    const seq = Array.isArray(scope?.chatMeta?.storeTurnSequence) ? scope.chatMeta.storeTurnSequence : [];
    const charName = scope?.charName || scope?.chatMeta?.charName || '';
    const checkTargets = [];
    if (lastUserData) {
      checkTargets.push({ role: 'user', rawText: lastUserData, fp: `user\0${lastUserData}` });
    }
    for (let i = Math.max(0, seq.length - 2); i < seq.length; i++) {
      if (seq[i]?.rawText) checkTargets.push(seq[i]);
    }
    if (checkTargets.length === 0 && prevRawLen < 6) return ok;
    if (checkTargets.length > 0) {
      const matchesRecent = rawMessages.some((m) => {
        if (!m) return false;
        const txt = extractMessageTextForScope(m);
        for (const targetSeq of checkTargets) {
          if (txt && targetSeq.rawText && txt.includes(targetSeq.rawText)) return true;
          if (matchesWrappedOrSystemizedTurn(m, targetSeq, { charName, allowSystemized: true })) {
            return true;
          }
        }
        return false;
      });
      if (matchesRecent) return ok;
    }

    return {
      mismatch: true,
      reason: 'auxiliary_plugin_request',
      details: {
        messageCount: rawMessages.length,
        storeMessageCount: storeCount,
        prevRawLen,
      },
      newlyConfirmedCards: [],
      observeCandidates: [],
    };
  }

  function evaluateScopeStoreCorrespondenceMismatch(incomingTurns, scope, prevScopeState, rawMessages = null) {
    const okResult = (newlyConfirmedCards = []) => ({
      mismatch: false,
      reason: null,
      details: null,
      newlyConfirmedCards,
      observeCandidates: [],
    });
    const failResult = (reason, details = null, observeCandidates = []) => ({
      mismatch: true,
      reason,
      details,
      newlyConfirmedCards: [],
      observeCandidates,
    });

    if (!scope?.scopeKey || !scope.chatMeta) return okResult();
    const rawStrictTurns = incomingTurns.filter(
      (t) => t.removable || t.hasMemo || t.inChatWindow || t.fallbackTurn || t.role === 'assistant' || t.systemized
    );
    if (rawStrictTurns.length === 0) return okResult();

    // Empty chat cannot positively confirm any incoming chat turn — preserve raw request without
    // committing an unverified baseline until chat.message confirms correspondence (H6-R7, H6-R15, H6-R18).
    if (scope.chatMeta.storeMessageCount === 0) {
      return failResult('empty_store', {
        storeMessageCount: 0,
        strictTurnCount: rawStrictTurns.length,
        messageCount: Array.isArray(rawMessages) ? rawMessages.length : 0,
      });
    }

    // Strip verified opening character greeting (`firstMessage` / selected `alternateGreetings[fmIndex]`)
    // absent from `chat.message` ONCE up front so all remaining turn(s) undergo full single-user /
    // multi-turn / fallback / trailing correspondence checks identically (H6-4).
    const strictTurns =
      rawStrictTurns.length >= 2 &&
      isVerifiedOpeningGreetingTurn(rawStrictTurns[0], scope) &&
      turnMatchesScopeStore(rawStrictTurns[0], scope) !== true
        ? rawStrictTurns.slice(1)
        : rawStrictTurns;

    const seq = Array.isArray(scope.chatMeta.storeTurnSequence) ? scope.chatMeta.storeTurnSequence : [];
    let latestStoreUser = null;
    let latestUserSeqIdx = -1;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (seq[j].role === 'user') {
        latestStoreUser = seq[j];
        latestUserSeqIdx = j;
        break;
      }
    }
    const liveCurrentUserFp =
      latestStoreUser?.fp ||
      (!latestStoreUser && scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '');

    const hasPrev = Boolean(prevScopeState?.lastRawMessages);
    const prevRawTurns = hasPrev ? extractIncomingChatTurns(prevScopeState.lastRawMessages, scope) : [];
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

    // Collect previously confirmed recurring post-chat USER instructions (H6-R32), plus structured
    // v2 recurring assistant template cards (H6-1, R2-H6-2). Assistant cards from `lastPostMessages`
    // are strictly routed through v2 positional/ownership/store-state validation (never bare fps).
    const confirmedPostFps = new Set();
    const confirmedTemplateCards = new Map();
    const storeFps = scope?.chatMeta?.storeTurnFingerprints;
    const scopeMemConfirmed = confirmedTemplateCardsByScope.get(scope.scopeKey);
    if (scopeMemConfirmed) {
      for (const [k, rec] of scopeMemConfirmed.entries()) {
        if (isValidConfirmedTemplateCard(rec) && !(storeFps && storeFps.has(rec.fp))) {
          confirmedTemplateCards.set(k, rec);
        }
      }
    }
    if (hasPrev && prevMatchedStore) {
      if (Array.isArray(prevScopeState.confirmedTemplateCards)) {
        for (const rec of prevScopeState.confirmedTemplateCards) {
          if (isValidConfirmedTemplateCard(rec) && !(storeFps && storeFps.has(rec.fp))) {
            confirmedTemplateCards.set(templateCardKey(rec.kind, rec.fp), rec);
          }
        }
      }
      const isUnmarkedNonStorePost = (m, roleFilter = null) => {
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
        if (roleFilter && m.role !== roleFilter) return false;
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
        const postList = prevScopeState.lastPostMessages;
        const prevRawLen = Array.isArray(prevScopeState.lastRawMessages)
          ? prevScopeState.lastRawMessages.length
          : postList.length;
        for (let pIdx = 0; pIdx < postList.length; pIdx++) {
          const m = postList[pIdx];
          if (!m) continue;
          if (m.role === 'user') {
            const fp = isUnmarkedNonStorePost(m, 'user');
            if (fp) confirmedPostFps.add(fp);
          } else if (m.role === 'assistant') {
            const fp = isUnmarkedNonStorePost(m, 'assistant');
            if (fp) {
              const key = templateCardKey('post', fp);
              if (!confirmedTemplateCards.has(key)) {
                const offsetFromEnd = postList.length - 1 - pIdx;
                const offsetFromStart = Math.max(0, prevRawLen - postList.length + pIdx);
                confirmedTemplateCards.set(key, {
                  v: 2,
                  fp,
                  kind: 'post',
                  offsetFromEnd,
                  offsetFromStart,
                  confirmedAtMs: 0,
                });
              }
            }
          }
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
        if (sole.fp && liveCurrentUserFp && sole.fp === liveCurrentUserFp) return true;
        if (
          sole.rawText &&
          latestStoreUser &&
          matchesWrappedOrSystemizedTurn(
            { role: sole.outgoingRole || sole.role, content: sole.rawText },
            latestStoreUser,
            { charName: scope?.charName || '', allowSystemized: true }
          )
        ) {
          return true;
        }
        return false;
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
        (prevTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp, scope)) ||
          (prevScopeState?.lastRescuedChatMeta?.lastActiveUserData &&
            `user\0${prevScopeState.lastRescuedChatMeta.lastActiveUserData.trim()}` === latestStoreUser.fp))
    );
    const currLatestUserInStrict = Boolean(
      latestStoreUser &&
        strictTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp, scope))
    );
    const currLatestUserHasVerifiedMemo = Boolean(
      latestStoreUser?.id &&
        strictTurns.some((t) => t.hasMemo && t.memo === latestStoreUser.id)
    );
    const currMatchesLatestUser = Boolean(
      latestStoreUser &&
        (currLatestUserInStrict ||
          (latestStoreUser.fp &&
            latestStoreUser.fp.startsWith('user\0') &&
            Array.isArray(rawMessages) &&
            rawMessages.some(
              (m) =>
                m &&
                m.role === 'user' &&
                unmarkedUserMatchesLiveTarget(
                  m,
                  latestStoreUser.fp.slice('user\0'.length),
                  scope?.charName || ''
                )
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
      charName: scope?.charName || '',
    };
    let newChatStartIdx = -1;
    if (Array.isArray(rawMessages)) {
      for (let i = 0; i < rawMessages.length; i++) {
        const m = rawMessages[i];
        if (
          m &&
          (m.memo === 'NewChat' ||
            (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]'))
        ) {
          newChatStartIdx = i + 1;
        }
      }
    }
    const baseTemplateCtx = {
      scopeKey: scope.scopeKey,
      scope,
      rawLen: Array.isArray(rawMessages) ? rawMessages.length : 0,
      newChatStartIdx,
      currStoreCount,
      seq,
      latestStoreUser,
      latestUserSeqIdx,
      storeFps,
      storeEndsOnAssistant,
      hasContinueSentinel: requestHasContinueSentinel,
      hasPrev,
      prevMatchedStore,
      hasFreshLiveUserAdvance,
      confirmedTemplateCards,
    };

    const validateStrictTurns = (activeTurns) => {
      const verifiedWrappedLatestUserTail = isVerifiedWrappedLatestUserTail(activeTurns, seq, scope);
      const activeIsMultiTurnOrAssistant =
        activeTurns.length >= 2 || activeTurns.some((t) => t.role === 'assistant');
      const activeLatestUserInStrict = Boolean(
        verifiedWrappedLatestUserTail ||
          (latestStoreUser &&
            activeTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp, scope)))
      );
      const activeLatestUserHasVerifiedMemo = Boolean(
        latestStoreUser?.id &&
          activeTurns.some((t) => t.hasMemo && t.memo === latestStoreUser.id)
      );
      const firstStoreMatchedTurn = activeTurns.find(
        (t) => Number.isInteger(t.rawIdx) && turnMatchesScopeStore(t, scope) === true
      );
      const templateCtx = {
        ...baseTemplateCtx,
        currMatchesLatestUser: activeLatestUserInStrict,
        currLatestUserHasVerifiedMemo: activeLatestUserHasVerifiedMemo,
        incomingTurns: activeTurns,
        firstMatchedRawIdx: Number.isInteger(firstStoreMatchedTurn?.rawIdx)
          ? firstStoreMatchedTurn.rawIdx
          : Number.isInteger(activeTurns[0]?.rawIdx)
            ? activeTurns[0].rawIdx
            : -1,
      };
      const baseDiag = {
        messageCount: Array.isArray(rawMessages) ? rawMessages.length : 0,
        strictTurnCount: activeTurns.length,
        storeMessageCount: currStoreCount,
        storeEndsOnAssistant,
        hasPreviousBaseline: hasPrev,
      };

    // Shared trailing-unmarked-turn correspondence check (H6-R24, H6-R27, H6-R31..R33, H6-R35..R38, P0-B):
    // When historical turns keep canonical/removable markers and newer turn(s) or template cards
    // lack `memo` and `removable`, independently validate BOTH:
    //  1) unmarked trailing user turns (must match `latestStoreUser` when absent from `activeTurns`,
    //     or belong to `confirmedPostFps` when extending past a stored assistant without Continue), AND
    //  2) unmarked trailing assistant turns: distinguish genuine pre-latest-user historical dialogue
    //     from post-chat template cards sitting strictly AFTER the confirmed/rescued latest user turn.
    const evaluateTrailingUnmarkedMismatch = () => {
      if (!Array.isArray(rawMessages) || rawMessages.length === 0 || !latestStoreUser) {
        return okResult();
      }
      const hasLatestUserInStrict = Boolean(
        verifiedWrappedLatestUserTail ||
          activeTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp, scope))
      );
      let lastMarkedIdx = -1;
      let lastMarkedRole = null;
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
          lastMarkedRole = m.role;
        }
      }
      // Include recognized systemized/marked turns from `activeTurns` so fully systemized history
      // (`role: 'system'`) establishes the true trailing boundary (H6-2), excluding unmatched
      // unmarked systemized cards so they cannot mask themselves from trailing validation (R2-H6-3).
      for (const t of activeTurns) {
        if (
          Number.isInteger(t.rawIdx) &&
          (t.removable || t.hasMemo || (t.systemized && !t.unmatchedSystemized)) &&
          t.rawIdx >= lastMarkedIdx
        ) {
          lastMarkedIdx = t.rawIdx;
          lastMarkedRole = t.role;
        }
      }
      if (lastMarkedIdx < 0) return okResult();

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
          trailingUnmarkedAssists.push({ msg: m, text: txt, fp: txt ? `assistant\0${txt}` : '', rawIdx: i, role: 'assistant' });
        }
      }

      let rescuedLatestUserRawIdx = -1;
      // (1) Unmarked trailing user validation
      if (trailingUnmarkedUsers.length > 0) {
        if (!hasLatestUserInStrict) {
          const liveTargetData =
            latestStoreUser.fp && latestStoreUser.fp.startsWith('user\0')
              ? latestStoreUser.fp.slice('user\0'.length)
              : (scope.chatMeta.lastActiveUserData || '');
          if (liveTargetData) {
            for (const entry of trailingUnmarkedUsers) {
              if (unmarkedUserMatchesLiveTarget(entry.msg, liveTargetData, scope?.charName || '')) {
                rescuedLatestUserRawIdx = entry.rawIdx;
              }
            }
          }
          if (rescuedLatestUserRawIdx < 0) {
            return failResult('latest_user_missing', {
              ...baseDiag,
              lastMarkedIndex: lastMarkedIdx + 1,
              trailingUserCount: trailingUnmarkedUsers.length,
            });
          }
        } else if (
          storeEndsOnAssistant &&
          lastMarkedRole === 'assistant' &&
          !hasContinueSentinel
        ) {
          const hasUnconfirmedUser = trailingUnmarkedUsers.some(
            ({ fp }) => !(fp && confirmedPostFps.has(fp))
          );
          if (hasUnconfirmedUser) {
            return failResult('unconfirmed_trailing_user', {
              ...baseDiag,
              lastMarkedIndex: lastMarkedIdx + 1,
              trailingUserCount: trailingUnmarkedUsers.length,
            });
          }
        }
      }

      // On user-ended destinations, require the live current active user to be present either in
      // `strictTurns` OR rescued from `trailingUnmarkedUsers` — preventing stale historical canonical
      // requests (e.g. `[Hi Alice, U1(memo)]` or `[U1(memo), A1(memo)]` when B is at `[U1, A1, U2]`)
      // from bypassing latest-user correspondence (R2-H6-5).
      if (
        !storeEndsOnAssistant &&
        !hasLatestUserInStrict &&
        rescuedLatestUserRawIdx < 0 &&
        Boolean(latestStoreUser.id || latestStoreUser.fp)
      ) {
        return failResult('latest_user_missing', {
          ...baseDiag,
          lastMarkedIndex: lastMarkedIdx + 1,
          trailingUserCount: trailingUnmarkedUsers.length,
          trailingAssistantCount: trailingUnmarkedAssists.length,
        });
      }

      // (2) Independent unmarked trailing assistant validation (runs EVEN AFTER trailing-user rescue
      //     AND EVEN WHEN `CONTINUE_SENTINEL` is present, H6-R35, H6-R36, H6-R38, P0-B, R2-H6-2)
      if (trailingUnmarkedAssists.length > 0) {
        if (storeEndsOnAssistant) {
          const latestStoreAssistFp = seq.length > 0 ? seq[seq.length - 1]?.fp || '' : '';
          const nonPrefillAssists = trailingUnmarkedAssists;
          if (nonPrefillAssists.length > 0) {
            const lastAssist = nonPrefillAssists[nonPrefillAssists.length - 1];
            if (!lastAssist.fp || lastAssist.fp !== latestStoreAssistFp) {
              return failResult('unmatched_trailing_assistant', {
                ...baseDiag,
                lastMarkedIndex: lastMarkedIdx + 1,
                assistantIndex: lastAssist.rawIdx + 1,
                assistantChars: lastAssist.text.length,
              });
            }
            for (let k = 0; k < nonPrefillAssists.length - 1; k++) {
              const aEntry = nonPrefillAssists[k];
              if (!aEntry.fp || !storeFps || !storeFps.has(aEntry.fp)) {
                return failResult('unmatched_historical_assistant', {
                  ...baseDiag,
                  lastMarkedIndex: lastMarkedIdx + 1,
                  assistantIndex: aEntry.rawIdx + 1,
                  assistantChars: aEntry.text.length,
                });
              }
            }
          }
        } else {
          const effectiveLatestUserRawIdx = hasLatestUserInStrict
            ? lastMarkedIdx
            : rescuedLatestUserRawIdx;

          const newlyConfirmedCards = [];
          const observeCandidates = [];
          const validatedHistoricalAssists = [];
          let firstPostReject = null;
          let unconfirmedStubCount = 0;

          for (let k = 0; k < trailingUnmarkedAssists.length; k++) {
            const aEntry = trailingUnmarkedAssists[k];
            const isPostChatAssist = aEntry.rawIdx > effectiveLatestUserRawIdx;
            if (!isPostChatAssist) {
              const matchesStore =
                Boolean(aEntry.fp && storeFps && storeFps.has(aEntry.fp)) ||
                seq.some((se) =>
                  matchesWrappedOrSystemizedTurn(aEntry.msg, se, {
                    charName: scope?.charName || '',
                    allowSystemized: false,
                  })
                );
              if (!matchesStore) {
                return failResult('unmatched_historical_assistant', {
                  ...baseDiag,
                  lastMarkedIndex: lastMarkedIdx + 1,
                  assistantIndex: aEntry.rawIdx + 1,
                  assistantChars: aEntry.text.length,
                  effectiveLatestUserIndex: effectiveLatestUserRawIdx + 1,
                });
              }
              validatedHistoricalAssists.push({
                memo: '',
                fp: aEntry.fp,
                rawText: aEntry.text,
                rawIdx: aEntry.rawIdx,
                role: 'assistant',
                outgoingRole: 'assistant',
                hasMemo: false,
                removable: false,
              });
              continue;
            }

            const trailingTemplateCtx = {
              ...templateCtx,
              currMatchesLatestUser: hasLatestUserInStrict || rescuedLatestUserRawIdx >= 0,
              incomingTurns:
                validatedHistoricalAssists.length > 0
                  ? [...activeTurns, ...validatedHistoricalAssists]
                  : activeTurns,
            };
            if (matchesConfirmedTemplateCard(aEntry, 'post', trailingTemplateCtx)) {
              continue;
            }
            if (
              unconfirmedStubCount === 0 &&
              isAllowedTrailingAssistantPrefill(aEntry.fp, aEntry.text, prefillCtx)
            ) {
              unconfirmedStubCount += 1;
              continue;
            }
            const recurring = checkOrObserveRecurringTemplateCard(aEntry, 'post', trailingTemplateCtx);
            if (recurring.allowed) {
              if (recurring.newlyConfirmed && recurring.confirmedCard) {
                newlyConfirmedCards.push(recurring.confirmedCard);
              }
              continue;
            }
            if (recurring.observeCandidate) {
              observeCandidates.push(recurring.observeCandidate);
            }
            if (!firstPostReject) {
              firstPostReject = {
                reason:
                  aEntry.rawIdx < lastTrailingUserRawIdx
                    ? 'unverified_assistant_before_trailing_user'
                    : 'unrecognized_assistant_prefill',
                details: {
                  ...baseDiag,
                  lastMarkedIndex: lastMarkedIdx + 1,
                  assistantIndex: aEntry.rawIdx + 1,
                  assistantChars: aEntry.text.length,
                  lastTrailingUserIndex: lastTrailingUserRawIdx >= 0 ? lastTrailingUserRawIdx + 1 : null,
                  observingTemplateCard: Boolean(recurring.observeCandidate),
                },
              };
            }
          }

          if (firstPostReject) {
            return failResult(firstPostReject.reason, firstPostReject.details, observeCandidates);
          }
          if (newlyConfirmedCards.length > 0) {
            return okResult(newlyConfirmedCards);
          }
        }
      }

      return okResult();
    };

    if (!activeIsMultiTurnOrAssistant) {
      if (!matchesSingleUserTurn(activeTurns[0])) {
        return failResult('single_user_mismatch', baseDiag);
      }
      if (activeTurns[0].hasMemo || activeTurns[0].removable || activeTurns[0].systemized) {
        return evaluateTrailingUnmarkedMismatch();
      }
      return okResult();
    }

    // Unified per-turn store correspondence for multi-turn / assistant-bearing requests (covers
    // cold-start, greeting-only chats, full chats, forked chats, stripped memos, and partially stripped memos, H6-R6..R12):
    const hasUsableCheck = activeTurns.some((t) => turnMatchesScopeStore(t, scope) !== null);
    if (!hasUsableCheck) {
      // Conservative correspondence when structured turns carry no usable text or canonical IDs (H6-R9, H6-R19).
      if (activeTurns.some((t) => t.textlessStructured)) {
        const hasSelfMmMatch =
          hasPrev &&
          prevMatchedStore &&
          activeTurns.some((t) => t.mmFp && prevMmFpSet.has(t.mmFp));
        if (!hasSelfMmMatch) {
          return failResult('textless_multimodal_unverified', baseDiag);
        }
      }
      return okResult();
    }

    // Fully stripped fallback layout (`!hasExplicitMarker` — no `removable`/`memo` markers anywhere):
    // Require live active-user correspondence and ordered gap-free store alignment so shared preset cards
    // (`[End] Reply now.`, `[Depth-1 Note]`, `Narrator prefill:`) can never authorize unrelated chats (H6-R18, H6-R22, H6-R25).
    const isFallbackOnly = activeTurns.every((t) => t.fallbackTurn);
    if (isFallbackOnly) {
      if (activeTurns.length === 1 && activeTurns[0].role === 'user') {
        return matchesSingleUserTurn(activeTurns[0])
          ? okResult()
          : failResult('single_user_mismatch', baseDiag);
      }

      const hasAnyAssistant = activeTurns.some((t) => t.role === 'assistant');
      // Single unmarked user + trailing unmatched assistant prefill -> validate sole user turn strictly
      // ONLY when the trailing assistant qualifies as a legitimate prefill (H6-R33, H6-R38).
      if (
        activeTurns.length === 2 &&
        activeTurns[0].role === 'user' &&
        activeTurns[1].role === 'assistant' &&
        turnMatchesScopeStore(activeTurns[1], scope) === false
      ) {
        if (isAllowedTrailingAssistantPrefill(activeTurns[1].fp, activeTurns[1].rawText || '', prefillCtx)) {
          return matchesSingleUserTurn(activeTurns[0])
            ? okResult()
            : failResult('single_user_mismatch', baseDiag);
        }
        if (matchesSingleUserTurn(activeTurns[0])) {
          const recurring = checkOrObserveRecurringTemplateCard(activeTurns[1], 'post', templateCtx);
          if (recurring.allowed) {
            return okResult(recurring.newlyConfirmed && recurring.confirmedCard ? [recurring.confirmedCard] : []);
          }
          return failResult(
            'unrecognized_assistant_prefill',
            {
              ...baseDiag,
              assistantIndex: Number.isInteger(activeTurns[1].rawIdx)
                ? activeTurns[1].rawIdx + 1
                : null,
              assistantChars: (activeTurns[1].rawText || '').length,
              observingTemplateCard: Boolean(recurring.observeCandidate),
            },
            recurring.observeCandidate ? [recurring.observeCandidate] : []
          );
        }
      }
      if (hasAnyAssistant) {
        // Multi-turn with assistant reply(s): require ordered chronological store correspondence reaching the live active user.
        const orderedRes = matchesOrderedStoreWithUnmarkedDepthCards(
          activeTurns,
          scope,
          confirmedPostFps,
          prefillCtx,
          templateCtx
        );
        if (orderedRes.matched) {
          return okResult(orderedRes.newlyConfirmedCards);
        }
        // Special case: strictly Turn 1 (live store has ONLY its initial user and zero stored
        // assistants, with zero prior incoming assistants and exactly one trailing unmatched
        // assistant template/prefill card, H6-5). Never override a failed chronological check on
        // an established multi-turn chat.
        const isStrictTurn1NoStoredAssist =
          seq.length === 1 && seq[0]?.role === 'user' && !storeEndsOnAssistant;
        if (isStrictTurn1NoStoredAssist) {
          const matchedUserIdx = activeTurns.findIndex(
            (t) => t.role === 'user' && matchesSingleUserTurn(t)
          );
          if (matchedUserIdx >= 0) {
            const priorAssist = activeTurns.slice(0, matchedUserIdx).some((t) => t.role === 'assistant');
            const allPostAssists = activeTurns.slice(matchedUserIdx + 1).filter((t) => t.role === 'assistant');
            if (
              !priorAssist &&
              allPostAssists.length === 1 &&
              turnMatchesScopeStore(allPostAssists[0], scope) === false
            ) {
              const pa = allPostAssists[0];
              if (isAllowedTrailingAssistantPrefill(pa.fp, pa.rawText || '', prefillCtx)) {
                return okResult();
              }
              const recurring = checkOrObserveRecurringTemplateCard(pa, 'post', templateCtx);
              if (recurring.allowed) {
                return okResult(recurring.newlyConfirmed && recurring.confirmedCard ? [recurring.confirmedCard] : []);
              }
              return failResult(
                pa.rawIdx < activeTurns[activeTurns.length - 1].rawIdx
                  ? 'unverified_assistant_before_trailing_user'
                  : 'unrecognized_assistant_prefill',
                {
                  ...baseDiag,
                  assistantIndex: Number.isInteger(pa.rawIdx) ? pa.rawIdx + 1 : null,
                  assistantChars: (pa.rawText || '').length,
                  observingTemplateCard: Boolean(recurring.observeCandidate),
                },
                recurring.observeCandidate ? [recurring.observeCandidate] : []
              );
            }
          }
        }
        return failResult(
          orderedRes.reason || 'ordered_store_mismatch',
          { ...baseDiag, ...(orderedRes.details || {}), observingTemplateCard: orderedRes.observeCandidates.length > 0 },
          orderedRes.observeCandidates
        );
      }
      // Unmarked user cards only (e.g. Turn 0 `[Depth-1 Note], activeUser, staticCard, <memory>, [End]`):
      // Require the destination's CURRENT active user (`matchesSingleUserTurn`) to be present (H6-R22, H6-R23).
      return activeTurns.some((t) => t.role === 'user' && matchesSingleUserTurn(t))
        ? okResult()
        : failResult('latest_user_missing', baseDiag);
    }

    // Check ordered chronological store correspondence first when unmarked inline depth cards (Depth-1, Depth-2, ...)
    // may appear inside a single-marker conversation window (H6-R17, H6-R21), then ALWAYS run trailing
    // unmarked validation (H6-R37).
    const hasUnmarkedUserInWindow = activeTurns.some(
      (t) => !t.removable && !t.hasMemo && t.role === 'user' && t.inChatWindow
    );
    if (hasUnmarkedUserInWindow) {
      const orderedWindowRes = matchesOrderedStoreWithUnmarkedDepthCards(
        activeTurns,
        scope,
        confirmedPostFps,
        prefillCtx,
        templateCtx
      );
      if (orderedWindowRes.matched) {
        const trailingRes = evaluateTrailingUnmarkedMismatch();
        if (trailingRes.mismatch) return trailingRes;
        return okResult([...orderedWindowRes.newlyConfirmedCards, ...trailingRes.newlyConfirmedCards]);
      }
    }

    // 1. Every non-final turn must correspond to the resolved live chat store (or persisted history of this scope).
    //    Verified opening character greetings (`firstMessage` / `alternateGreetings`) absent from
    //    `chat.message` are safely allowed at position 0 (P0-C).
    for (let i = 0; i < activeTurns.length - 1; i++) {
      const t = activeTurns[i];
      const storeHit = turnMatchesScopeStore(t, scope);
      if (storeHit === false) {
        if (i === 0 && isVerifiedOpeningGreetingTurn(t, scope)) {
          continue;
        }
        if (isVerifiedInlineDepthAssistantCard(i, activeTurns, seq, scope)) {
          continue;
        }
        if (verifiedWrappedLatestUserTail && i === activeTurns.length - 2) {
          continue;
        }
        if (!hasPrev || !turnMatchesPrevLookup(t, prevMemoSet, prevFpSet)) {
          const sysFullCount = activeTurns.filter((x) => x.systemized && (x.fullStoreCandidateCount > 0 || !x.unmatchedSystemized)).length;
          const sysAlignedCount = activeTurns.filter((x) => x.systemized && !x.unmatchedSystemized).length;
          const mismatchComp = diagnoseTurnCorrespondence(
            { role: t.outgoingRole || t.role, content: t.rawText || '' },
            seq[i] || null,
            { charName: scope?.charName || '', allowSystemized: true }
          );
          return failResult('historical_store_mismatch', {
            ...baseDiag,
            mismatchTurnPosition: i,
            mismatchRole: t.role,
            mismatchOutgoingRole: t.outgoingRole || t.role,
            mismatchIndex: Number.isInteger(t.rawIdx) ? t.rawIdx + 1 : null,
            mismatchHasMemo: Boolean(t.hasMemo),
            mismatchRemovable: Boolean(t.removable),
            mismatchInChatWindow: Boolean(t.inChatWindow),
            mismatchUnmatchedSys: Boolean(t.unmatchedSystemized),
            strictMemoCount: activeTurns.filter((x) => x.hasMemo).length,
            strictSysCount: activeTurns.filter((x) => x.systemized).length,
            sysMatchedCount: sysAlignedCount,
            sysFullStoreMatchCount: sysFullCount,
            sysAlignmentOnlyMissCount: Math.max(0, sysFullCount - sysAlignedCount),
            mismatchShape: summarizeTurnShape(t.rawText || '', seq[i]?.rawText || ''),
            mismatchComp: { ...mismatchComp, fullStoreCandidateCount: t.fullStoreCandidateCount || 0 },
            storeIdCount: scope.liveChatMessageIds ? scope.liveChatMessageIds.size : 0,
            greetingCandidatesCount: Array.isArray(scope.chatMeta?.greetingCandidates)
              ? scope.chatMeta.greetingCandidates.length
              : 0,
            chatFmIndex: Number.isInteger(scope.chatMeta?.chatFmIndex) ? scope.chatMeta.chatFmIndex : null,
            observingTemplateCard: false,
          });
        }
      } else if (storeHit === null && t.textlessStructured) {
        if (!(t.mmFp && hasPrev && prevMatchedStore && prevMmFpSet.has(t.mmFp))) {
          return failResult('textless_multimodal_unverified', baseDiag);
        }
      }
    }

    // 2. Final turn correspondence & parent-at-fork / repeated-text / assistant-ended fork protection
    //    (H6-R6..R12, H6-R27, H6-R28, H6-R31):
    const lastTurn = activeTurns[activeTurns.length - 1];
    const lastStoreHit = turnMatchesScopeStore(lastTurn, scope);
    let orderedConfirmedCards = [];
    if (lastStoreHit === false) {
      if (verifiedWrappedLatestUserTail) {
        const trailingRes = evaluateTrailingUnmarkedMismatch();
        if (trailingRes.mismatch) return trailingRes;
        return okResult(trailingRes.newlyConfirmedCards);
      }
      // An incoming active user turn OR marked assistant turn (`removable: true` / `memo`) that
      // does not exist in the resolved chat store extends the chat beyond its confirmed history
      // (e.g. parent chat at fork point `[u1, a1]` receiving `a-u2` or empty-input `a2`, H6-R27, H6-R31).
      if (
        lastTurn.role === 'user' ||
        (lastTurn.role === 'assistant' && (lastTurn.hasMemo || lastTurn.removable || lastTurn.unmatchedSystemized))
      ) {
        if (!hasPrev || !prevMatchedStore || !turnMatchesPrevLookup(lastTurn, prevMemoSet, prevFpSet)) {
          const finalTarget = seq.length > 0 ? seq[seq.length - 1] : null;
          const finalTurnComp = diagnoseTurnCorrespondence(
            { role: lastTurn.outgoingRole || lastTurn.role, content: lastTurn.rawText || '' },
            finalTarget,
            { charName: scope?.charName || '', allowSystemized: true }
          );
          return failResult('final_turn_store_mismatch', {
            ...baseDiag,
            finalTurnRole: lastTurn.role,
            finalTurnOutgoingRole: lastTurn.outgoingRole || lastTurn.role,
            finalTurnIndex: Number.isInteger(lastTurn.rawIdx) ? lastTurn.rawIdx + 1 : null,
            finalTurnHasMemo: Boolean(lastTurn.hasMemo),
            finalTurnRemovable: Boolean(lastTurn.removable),
            strictSysCount: activeTurns.filter((x) => x.systemized).length,
            sysMatchedCount: activeTurns.filter((x) => x.systemized && !x.unmatchedSystemized).length,
            finalTurnShape: summarizeTurnShape(lastTurn.rawText || '', finalTarget?.rawText || ''),
            finalTurnComp: { ...finalTurnComp, fullStoreCandidateCount: lastTurn.fullStoreCandidateCount || 0 },
          });
        }
      }
      const liveLastId = scope.chatMeta.lastActiveUserChatId || '';
      const liveLastFp = scope.chatMeta.lastActiveUserData ? `user\0${scope.chatMeta.lastActiveUserData}` : '';
      const hasLiveLast = activeTurns.some((t) => turnMatchesTarget(t, liveLastId, liveLastFp, scope));
      if ((liveLastId || liveLastFp) && !hasLiveLast) {
        return failResult('latest_user_missing', baseDiag);
      }
      if (hasPrev && prevMatchedStore && prevTurns.length > 0) {
        const prevLast = prevTurns[prevTurns.length - 1];
        const hasPrevLast = activeTurns.some((t) =>
          turnMatchesTarget(t, prevLast.hasMemo ? prevLast.memo : '', prevLast.fp, scope)
        );
        if (!hasPrevLast) return failResult('prev_last_turn_missing', baseDiag);
      }
    } else if (lastStoreHit === null && lastTurn.textlessStructured) {
      if (!(lastTurn.mmFp && hasPrev && prevMatchedStore && prevMmFpSet.has(lastTurn.mmFp))) {
        return failResult('textless_multimodal_unverified', baseDiag);
      }
    } else if (lastStoreHit === true && !lastTurn.hasMemo && seq.length >= 2) {
      // Memo-stripped multi-turn requests (`removable: true`, no memo): enforce ordered chronological
      // correspondence reaching the live active turn so repeated RP inputs ("Keep going." or repeated
      // assistant text) matching an older turn cannot bypass validation (H6-R27, H6-R28, H6-R31).
      if (activeTurns.length >= 2) {
        const orderedStripRes = matchesOrderedStoreWithUnmarkedDepthCards(
          activeTurns,
          scope,
          confirmedPostFps,
          prefillCtx,
          templateCtx
        );
        if (!orderedStripRes.matched) {
          return failResult(
            orderedStripRes.reason || 'ordered_store_mismatch',
            { ...baseDiag, ...(orderedStripRes.details || {}) },
            orderedStripRes.observeCandidates
          );
        }
        orderedConfirmedCards = orderedStripRes.newlyConfirmedCards;
      } else if (
        lastTurn.role === 'assistant' &&
        !turnMatchesSeqEntry(lastTurn, seq[seq.length - 1], scope)
      ) {
        return failResult('ordered_store_mismatch', baseDiag);
      }
    }

    // 3. Shared trailing-unmarked-turn correspondence check (H6-R24, H6-R27, H6-R31..R33, H6-R35, H6-R36, P0-B)
    const trailingRes = evaluateTrailingUnmarkedMismatch();
    if (trailingRes.mismatch) {
      return trailingRes;
    }

    return okResult([...orderedConfirmedCards, ...trailingRes.newlyConfirmedCards]);
    };

    // Unverified non-memo opening assistant turn (e.g. Lua/regex-rewritten character greeting,
    // missing `firstMessage` metadata on `getCharacterFromIndex`, or pre-chat assistant card
    // sitting immediately before `chat.message[0]`): verify ALL remaining turns cleanly first,
    // then apply hardened v2 2-turn advancing confirmation (`kind: 'pre'`) with lorebook-shift-safe
    // anchors (`offsetFromNewChat` / `gapToFirstStoreTurn`) so real chats recover by Turn 2 while
    // cold-start cross-chat switches and inactive alternate greetings stay strictly rejected.
    const canBeUnverifiedOpeningAssistant =
      strictTurns === rawStrictTurns &&
      rawStrictTurns.length >= 2 &&
      rawStrictTurns[0].role === 'assistant' &&
      !rawStrictTurns[0].hasMemo &&
      (!rawStrictTurns[0].unmatchedSystemized || rawStrictTurns[0].removable) &&
      Boolean(rawStrictTurns[0].fp) &&
      turnMatchesScopeStore(rawStrictTurns[0], scope) === false &&
      !isVerifiedOpeningGreetingTurn(rawStrictTurns[0], scope);

    if (canBeUnverifiedOpeningAssistant) {
      const openingTurn = rawStrictTurns[0];
      const restTurns = rawStrictTurns.slice(1);
      const restLatestUserInStrict = Boolean(
        latestStoreUser &&
          restTurns.some((t) => turnMatchesTarget(t, latestStoreUser.id, latestStoreUser.fp, scope))
      );
      const restLatestUserHasVerifiedMemo = Boolean(
        latestStoreUser?.id &&
          restTurns.some((t) => t.hasMemo && t.memo === latestStoreUser.id)
      );
      const firstRestStoreTurn = restTurns.find(
        (t) => Number.isInteger(t.rawIdx) && turnMatchesScopeStore(t, scope) === true
      );
      const openingCtx = {
        ...baseTemplateCtx,
        currMatchesLatestUser: restLatestUserInStrict || currMatchesLatestUser,
        currLatestUserHasVerifiedMemo: restLatestUserHasVerifiedMemo,
        incomingTurns: restTurns,
        isOpeningSlot: true,
        firstMatchedRawIdx: Number.isInteger(firstRestStoreTurn?.rawIdx)
          ? firstRestStoreTurn.rawIdx
          : Number.isInteger(restTurns[0]?.rawIdx)
            ? restTurns[0].rawIdx
            : -1,
      };
      const openSysFullCount = rawStrictTurns.filter(
        (x) => x.systemized && (x.fullStoreCandidateCount > 0 || !x.unmatchedSystemized)
      ).length;
      const openSysAlignedCount = rawStrictTurns.filter((x) => x.systemized && !x.unmatchedSystemized).length;
      const greetingComp = diagnoseGreetingMatch(
        openingTurn.rawText || '',
        scope.chatMeta?.greetingCandidates || [],
        scope?.charName || scope?.chatMeta?.charName || '',
        { allowSystemizedPrefix: openingTurn.outgoingRole === 'system' }
      );
      const openingDiag = {
        messageCount: Array.isArray(rawMessages) ? rawMessages.length : 0,
        strictTurnCount: rawStrictTurns.length,
        storeMessageCount: currStoreCount,
        storeEndsOnAssistant,
        hasPreviousBaseline: hasPrev,
        mismatchTurnPosition: 0,
        mismatchRole: openingTurn.role,
        mismatchOutgoingRole: openingTurn.outgoingRole || openingTurn.role,
        mismatchIndex: Number.isInteger(openingTurn.rawIdx) ? openingTurn.rawIdx + 1 : null,
        mismatchHasMemo: Boolean(openingTurn.hasMemo),
        mismatchRemovable: Boolean(openingTurn.removable),
        mismatchInChatWindow: Boolean(openingTurn.inChatWindow),
        mismatchUnmatchedSys: Boolean(openingTurn.unmatchedSystemized),
        strictMemoCount: rawStrictTurns.filter((x) => x.hasMemo).length,
        strictSysCount: rawStrictTurns.filter((x) => x.systemized).length,
        sysMatchedCount: openSysAlignedCount,
        sysFullStoreMatchCount: openSysFullCount,
        sysAlignmentOnlyMissCount: Math.max(0, openSysFullCount - openSysAlignedCount),
        openingShape: summarizeTurnShape(
          openingTurn.rawText || '',
          Array.isArray(scope.chatMeta?.greetingCandidates) ? scope.chatMeta.greetingCandidates[0] || '' : ''
        ),
        greetingComp,
        storeIdCount: scope.liveChatMessageIds ? scope.liveChatMessageIds.size : 0,
        greetingCandidatesCount: Array.isArray(scope.chatMeta?.greetingCandidates)
          ? scope.chatMeta.greetingCandidates.length
          : 0,
        chatFmIndex: Number.isInteger(scope.chatMeta?.chatFmIndex) ? scope.chatMeta.chatFmIndex : null,
      };

      if (
        matchesConfirmedTemplateCard(openingTurn, 'pre', openingCtx) ||
        (hasPrev &&
          prevMatchedStore &&
          prevRawTurns.length >= 2 &&
          prevRawTurns[0]?.fp === openingTurn.fp &&
          !isFpKnownInOtherScope(openingTurn.fp, scope.scopeKey) &&
          turnMatchesPrevLookup(openingTurn, prevMemoSet, prevFpSet))
      ) {
        return validateStrictTurns(restTurns);
      }

      const restRes = validateStrictTurns(restTurns);
      if (!restRes.mismatch) {
        const openingCheck = checkOrObserveRecurringTemplateCard(openingTurn, 'pre', openingCtx);
        if (openingCheck.allowed) {
          return okResult([
            ...(openingCheck.confirmedCard ? [openingCheck.confirmedCard] : []),
            ...restRes.newlyConfirmedCards,
          ]);
        }
        return failResult(
          'historical_store_mismatch',
          {
            ...openingDiag,
            observingTemplateCard: Boolean(openingCheck.observeCandidate),
          },
          openingCheck.observeCandidate ? [openingCheck.observeCandidate] : []
        );
      }
      if (restRes.observeCandidates.length > 0) {
        const openingCheck = checkOrObserveRecurringTemplateCard(openingTurn, 'pre', openingCtx);
        if (openingCheck.allowed) {
          return failResult(restRes.reason, restRes.details, restRes.observeCandidates);
        }
        const combinedObs = [
          ...(openingCheck.observeCandidate ? [openingCheck.observeCandidate] : []),
          ...restRes.observeCandidates,
        ];
        return failResult(
          'historical_store_mismatch',
          {
            ...openingDiag,
            restFailReason: restRes.reason || null,
            observingTemplateCard: combinedObs.length > 0,
          },
          combinedObs
        );
      }
      return failResult('historical_store_mismatch', {
        ...openingDiag,
        restFailReason: restRes.reason || null,
        restFailTurnPos: restRes.details?.mismatchTurnPosition ?? null,
        restFailRole:
          restRes.details?.mismatchRole ??
          restRes.details?.finalTurnRole ??
          restRes.details?.unmatchedRole ??
          null,
        restFailIndex:
          restRes.details?.mismatchIndex ??
          restRes.details?.finalTurnIndex ??
          restRes.details?.unmatchedIndex ??
          null,
        restFailHasMemo:
          restRes.details?.mismatchHasMemo ?? restRes.details?.finalTurnHasMemo ?? null,
        restFailShape: restRes.details?.mismatchShape ?? null,
        restFailComp: restRes.details?.mismatchComp ?? null,
        observingTemplateCard: false,
      });
    }

    return validateStrictTurns(strictTurns);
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

  function invalidateScopeCaches(scopeKey, { clearConfirmedTemplates = false } = {}) {
    if (!scopeKey) {
      recentRawCache.clear();
      inFlightByCacheKey.clear();
      lastAdmittedCacheKeyByScope.clear();
      knownScopeLiveIds.clear();
      knownScopeTurnFps.clear();
      pendingTemplateCardObsByScope.clear();
      lastEmittedTransformByScope.clear();
      if (clearConfirmedTemplates) {
        confirmedTemplateCardsByScope.clear();
      }
      return;
    }
    knownScopeLiveIds.delete(scopeKey);
    knownScopeTurnFps.delete(scopeKey);
    lastAdmittedCacheKeyByScope.delete(scopeKey);
    pendingTemplateCardObsByScope.delete(scopeKey);
    lastEmittedTransformByScope.delete(scopeKey);
    if (clearConfirmedTemplates) {
      confirmedTemplateCardsByScope.delete(scopeKey);
    }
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

  async function recordPassthrough(phase, reason, details, debugLoggingEnabled, severity = 'warn') {
    const nowIso = new Date(nowFn()).toISOString();
    hookTelemetry.passthroughCount += 1;
    hookTelemetry.lastPassthroughReason = String(reason || 'unknown');
    hookTelemetry.lastPassthroughAt = nowIso;
    hookTelemetry.lastPassthroughDetails = details ? { phase, ...details } : { phase };
    if (!debugLoggingEnabled) return;
    const rateKey = `${phase}:${reason}:${details?.scopeKey || ''}:${details?.rawHash || ''}`;
    const lastAt = recentPassthroughLogAt.get(rateKey) || 0;
    const nowMsVal = nowFn();
    if (nowMsVal - lastAt < 2500) return;
    recentPassthroughLogAt.set(rateKey, nowMsVal);
    if (recentPassthroughLogAt.size > 64) {
      const oldest = recentPassthroughLogAt.keys().next().value;
      if (oldest !== undefined) recentPassthroughLogAt.delete(oldest);
    }
    try {
      await storage.appendLog(severity, 'request.passthrough', {
        v: VERSION,
        phase,
        reason,
        ...(getHookOrder ? { hookOrder: getHookOrder() } : {}),
        ...(details || {}),
      });
    } catch {
      // Never block request passthrough on diagnostic logging errors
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
    // Lifecycle guard: if the plugin was unloaded (even when host `removeRisuReplacer()` failed
    // or threw), immediately return original messages untouched without mutating state (R2-HOOK-1).
    if (isUnloaded && isUnloaded()) {
      return messages;
    }
    const nowMs = nowFn();
    hookTelemetry.hookInvocations += 1;
    hookTelemetry.hookVerifiedInvoked = true;
    hookTelemetry.lastInvocationAt = new Date(nowMs).toISOString();
    hookTelemetry.lastModelMode = modelMode == null ? 'null' : String(modelMode);

    // Only optimize RisuAI main model requests; pass through submodel/memory/emotion/translate/otherAx/empty.
    if (modelMode !== 'model') {
      return messages;
    }
    hookTelemetry.mainModelInvocations += 1;
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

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

    try {
      const explicitMemos = extractExplicitChatMemos(messages);
      const admitted = await enqueueAdmission(async () => {
        const settings = await settingsPromise;
        debugLoggingEnabled = settings.debugLogging !== false;
        if (!settings.enabled) {
          return {
            passthrough: true,
            phase: 'admission',
            reason: 'disabled',
            severity: 'info',
            details: { modelMode, messageCount: messages.length },
          };
        }
        if (entryConfigRev !== configRevision) {
          return {
            passthrough: true,
            phase: 'admission',
            reason: 'config_changed',
            severity: 'info',
            details: { modelMode, messageCount: messages.length },
          };
        }
        const provider = resolveApiProvider(settings);
        const providerSig =
          provider === 'custom'
            ? `${provider}:${resolveApiEndpoint(settings)}:${resolveModelSlug(settings)}`
            : `${provider}:${resolveModelSlug(settings)}`;
        const scope = await scopePromise;
        if (!scope) {
          return {
            passthrough: true,
            phase: 'admission',
            reason: 'scope_unavailable',
            severity: 'warn',
            details: { modelMode, messageCount: messages.length },
          };
        }
        const incomingTurns = extractIncomingChatTurns(messages, scope);
        const otherScopeCheck = evaluateKnownOtherScopeMismatch(explicitMemos, incomingTurns, scope);
        if (otherScopeCheck.mismatch) {
          return {
            passthrough: true,
            phase: 'known_other_scope',
            reason: otherScopeCheck.reason || 'known_other_scope',
            severity: 'warn',
            details: {
              scopeKey: scope.scopeKey,
              modelMode,
              messageCount: messages.length,
              ...(otherScopeCheck.details || {}),
            },
          };
        }
        recordKnownScopeSnapshot(scope);
        const entryGen = storage.resolveGenerationFromSnapshot(arrivalGenSnap, scope.scopeKey);
        if (storage.isGenerationStale(scope.scopeKey, entryGen) || entryConfigRev !== configRevision) {
          return {
            passthrough: true,
            phase: 'admission',
            reason: entryConfigRev !== configRevision ? 'config_changed' : 'generation_stale',
            severity: 'info',
            details: { scopeKey: scope.scopeKey, modelMode, messageCount: messages.length },
          };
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
            await recordPassthrough(
              'queue',
              entryConfigRev !== configRevision ? 'config_changed' : 'generation_stale',
              { scopeKey: scope.scopeKey, modelMode, messageCount: messages.length, rawHash },
              debugLoggingEnabled,
              'info'
            );
            return cloneMessages(messages);
          }
          const lastSeq = lastCommittedSeqByScope.get(scope.scopeKey) || 0;
          if (arrivalSeq < lastSeq) {
            await recordPassthrough(
              'queue',
              'superseded_arrival_seq',
              { scopeKey: scope.scopeKey, modelMode, messageCount: messages.length, rawHash },
              debugLoggingEnabled,
              'info'
            );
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
          // and guard against cross-chat scope mismatch via unified per-turn store correspondence (H6-R5..R45, P0-B/C).
          if (storage.isGenerationStale(scope.scopeKey, entryGen) || entryConfigRev !== configRevision) {
            await recordPassthrough(
              'scope_correspondence',
              entryConfigRev !== configRevision ? 'config_changed' : 'generation_stale',
              { scopeKey: scope.scopeKey, modelMode, messageCount: messages.length, rawHash },
              debugLoggingEnabled,
              'info'
            );
            return cloneMessages(messages);
          }

          // Re-entrant self-output guard: if a slow async sibling `beforeRequest` plugin (e.g.
          // external RAG/memory taking 5-25s) was running while a deferred `Set` rebind fired,
          // JavaScript `Set` iteration visits Jevcache a SECOND time on its own already-transformed
          // output. Never corrupt `ScopeState`/`lastRawMessages`; seal any trailing `role: 'system'`
          // cards appended by that sibling plugin and return cleanly.
          const countLeadingSys = (arr) => {
            if (!Array.isArray(arr)) return 0;
            let n = 0;
            while (n < arr.length && arr[n]?.role === 'system') n += 1;
            return n;
          };
          const currLeadSysCount = countLeadingSys(messages);
          const lastEmitted = lastEmittedTransformByScope.get(scope.scopeKey) || null;
          let reentrantMatchReason = null;
          if (messages.some(isJevcacheSyntheticMessage)) {
            reentrantMatchReason = 'synthetic_marker';
          } else if (
            lastEmitted &&
            lastEmitted.hasTransformedLayout &&
            lastEmitted.storeMessageCount === scope.storeMessageCount &&
            execNowMs - lastEmitted.emittedAtMs <= 120_000 &&
            lastEmitted.leadSysCount > lastEmitted.rawLeadSysCount &&
            lastEmitted.hoistedOnlyHashSet.size > 0 &&
            currLeadSysCount >= Math.max(3, lastEmitted.leadSysCount - 2) &&
            currLeadSysCount > lastEmitted.rawLeadSysCount
          ) {
            let matchedHoisted = 0;
            const seenHit = new Set();
            for (let i = 0; i < currLeadSysCount; i++) {
              const h = hashText(String(messages[i]?.content || '').trim());
              if (lastEmitted.hoistedOnlyHashSet.has(h) && !seenHit.has(h)) {
                seenHit.add(h);
                matchedHoisted += 1;
              }
            }
            if (matchedHoisted >= Math.ceil(lastEmitted.hoistedOnlyHashSet.size * 0.8)) {
              reentrantMatchReason = 'hoisted_prefix_match';
            }
          }
          if (reentrantMatchReason) {
            const shouldSealAfterLead = Boolean(
              lastEmitted
                ? lastEmitted.hoistToTop
                : settings.preChatSystemPromotion !== 'off' && settings.hoistSystemPreChat !== false
            );
            const headPart = cloneMessages(messages.slice(0, currLeadSysCount));
            const tailPart = messages.slice(currLeadSysCount);
            const sealedTail = shouldSealAfterLead
              ? sealPostPreChatSystemRoles(tailPart, true)
              : { messages: cloneMessages(tailPart), demotedCount: 0 };
            await recordPassthrough(
              'reentrant_guard',
              'reentrant_own_output_sealed',
              {
                scopeKey: scope.scopeKey,
                modelMode,
                messageCount: messages.length,
                rawHash,
                matchReason: reentrantMatchReason,
                leadSysCount: currLeadSysCount,
                sealedAfterLeadSys: sealedTail.demotedCount,
              },
              debugLoggingEnabled,
              'info'
            );
            return [...headPart, ...sealedTail.messages];
          }
          const correspondence =
            settings.strictScopeGuard === true
              ? evaluateScopeStoreCorrespondenceMismatch(
                  incomingTurns,
                  scope,
                  prevScopeState,
                  messages
                )
              : evaluateLightweightAuxiliaryGuard(messages, scope, prevScopeState);
          if (correspondence.mismatch) {
            if (correspondence.observeCandidates.length > 0) {
              recordPendingTemplateCardObservations(scope.scopeKey, correspondence.observeCandidates);
            }
            await recordPassthrough(
              'scope_correspondence',
              correspondence.reason || 'scope_store_mismatch',
              {
                scopeKey: scope.scopeKey,
                modelMode,
                rawHash,
                ...(correspondence.details || {}),
              },
              debugLoggingEnabled,
              'warn'
            );
            // Trigger deferred one-time tail-rebind even on the first passthrough/observing turn
            // so sibling plugins registering lazily settle BEFORE Baseline creation (prevents a
            // mid-Epoch `tail_rebound_2 -> tail_rebound_3` flip breaking `#1 system` on Turn 1).
            if (onRequestCompleted) {
              try {
                onRequestCompleted();
              } catch {
                // Ignore post-request hook scheduling errors
              }
            }
            return cloneMessages(messages);
          }
          if (correspondence.newlyConfirmedCards.length > 0) {
            commitConfirmedTemplateCards(scope.scopeKey, correspondence.newlyConfirmedCards);
          }
          const confirmedOpeningFps = new Set();
          const memConfirmedForScope = confirmedTemplateCardsByScope.get(scope.scopeKey);
          if (memConfirmedForScope) {
            for (const rec of memConfirmedForScope.values()) {
              if (rec?.kind === 'pre' && rec.fp) confirmedOpeningFps.add(rec.fp);
            }
          }
          if (Array.isArray(prevScopeState?.confirmedTemplateCards)) {
            for (const rec of prevScopeState.confirmedTemplateCards) {
              if (rec?.kind === 'pre' && rec.fp) confirmedOpeningFps.add(rec.fp);
            }
          }
          recordKnownScopeSnapshot(
            scope,
            explicitMemos,
            extractStrictChatTurnFps(incomingTurns, scope, confirmedOpeningFps)
          );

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

          const currentHookOrder = getHookOrder ? getHookOrder() : null;
          const hookOrderShifted = Boolean(
            prevScopeState &&
              prevScopeState.baselineHookOrder &&
              currentHookOrder &&
              prevScopeState.baselineHookOrder !== currentHookOrder &&
              currLeadSysCount > countLeadingSys(prevScopeState.lastRawMessages)
          );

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
            hookOrderShifted,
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
          let scopePersistFailed = false;
          let scopePersistError = null;

          if (result.nextScopeState && result.nextScopeState !== prevScopeState && !isStale) {
            const mergedConfirmedMap = new Map();
            if (Array.isArray(prevScopeState?.confirmedTemplateCards)) {
              for (const rec of prevScopeState.confirmedTemplateCards) {
                if (isValidConfirmedTemplateCard(rec)) {
                  mergedConfirmedMap.set(templateCardKey(rec.kind, rec.fp), rec);
                }
              }
            }
            const scopeMemMap = confirmedTemplateCardsByScope.get(scope.scopeKey);
            if (scopeMemMap) {
              for (const [k, rec] of scopeMemMap.entries()) {
                if (isValidConfirmedTemplateCard(rec)) {
                  mergedConfirmedMap.set(k, rec);
                }
              }
            }
            const mergedConfirmedList = [...mergedConfirmedMap.values()].slice(-16);
            const nextBaselineHookOrder =
              result.outcome === 'baseline_created' || result.outcome === 'auto_rebase'
                ? currentHookOrder || null
                : prevScopeState?.baselineHookOrder || currentHookOrder || null;
            const stateToSave = {
              ...result.nextScopeState,
              ...(nextBaselineHookOrder ? { baselineHookOrder: nextBaselineHookOrder } : {}),
              ...(mergedConfirmedList.length > 0
                ? { confirmedTemplateCards: mergedConfirmedList }
                : {}),
            };
            let saved = null;
            try {
              saved = await storage.saveScopeState(scope.scopeKey, stateToSave, entryGen);
            } catch (persistErr) {
              scopePersistFailed = true;
              scopePersistError = redactString(persistErr?.message || String(persistErr));
            }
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
            } else if (!scopePersistFailed && !storage.isGenerationStale(scope.scopeKey, entryGen)) {
              scopePersistFailed = true;
            }
          }

          const outputMessages = isStale || scopePersistFailed ? cloneMessages(messages) : result.messages;

          if (
            !isStale &&
            !scopePersistFailed &&
            result.outcome !== 'fail_open' &&
            result.outcome !== 'passthrough_empty' &&
            Array.isArray(outputMessages) &&
            outputMessages.length > 0
          ) {
            const outLeadSys = countLeadingSys(outputMessages);
            const rawLeadSysHashSet = new Set();
            for (let i = 0; i < currLeadSysCount; i++) {
              rawLeadSysHashSet.add(hashText(String(messages[i]?.content || '').trim()));
            }
            const hoistedOnlyHashSet = new Set();
            for (let i = 0; i < outLeadSys; i++) {
              const h = hashText(String(outputMessages[i]?.content || '').trim());
              if (!rawLeadSysHashSet.has(h)) hoistedOnlyHashSet.add(h);
            }
            const nextSt = result.nextScopeState;
            const hasTransformedLayout = Boolean(
              (nextSt?.promotedSystemCount || 0) > 0 ||
                (nextSt?.hoistedSystemCount || 0) > 0 ||
                (nextSt?.sealedTailSystemCount || 0) > 0 ||
                (Array.isArray(nextSt?.frozenTailSlots) && nextSt.frozenTailSlots.length > 0) ||
                outLeadSys > currLeadSysCount ||
                outputMessages.some(isJevcacheSyntheticMessage)
            );
            lastEmittedTransformByScope.set(scope.scopeKey, {
              emittedAtMs: execNowMs,
              storeMessageCount: scope.storeMessageCount,
              rawLeadSysCount: currLeadSysCount,
              leadSysCount: outLeadSys,
              hoistedOnlyHashSet,
              hasTransformedLayout,
              hoistToTop: Boolean(
                nextSt?.hoistSystemPreChat ??
                  (settings.preChatSystemPromotion !== 'off' && settings.hoistSystemPreChat !== false)
              ),
            });
            while (lastEmittedTransformByScope.size > 64) {
              const oldestKey = lastEmittedTransformByScope.keys().next().value;
              if (oldestKey !== undefined) lastEmittedTransformByScope.delete(oldestKey);
            }
          }

          // Never populate recentRawCache if config/generation changed in-flight (M5-R1/M5-R2),
          // if scope persistence failed (ST-1), if the turn failed open, or if the committed
          // ledger already reached an Epoch policy limit (M1-R1).
          const reachedPolicyLimit = hasReachedEpochPolicyLimit(result.nextScopeState, settings);
          if (
            !isStale &&
            !scopePersistFailed &&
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
              if (!isStale && !scopePersistFailed) {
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
              const effectiveOutcome = scopePersistFailed ? 'persist_failed' : result.outcome;
              const severity =
                scopePersistFailed || result.outcome === 'fail_open' || result.outcome === 'aborted_stale'
                  ? 'warn'
                  : 'info';
              const diagPayload = {
                ...(result.diag || {}),
                ...(getHookOrder ? { hookOrder: getHookOrder() } : {}),
                rawShape: summarizeMessageShape(messages),
                outShape: summarizeMessageShape(outputMessages),
              };
              await storage.appendLog(severity, `request.${effectiveOutcome}`, {
                v: VERSION,
                scopeKey: scope.scopeKey,
                reason: scopePersistFailed ? 'scope_state_write_failed' : result.reason || null,
                ...(scopePersistFailed
                  ? {
                      originalOutcome: result.outcome,
                      persistFailed: true,
                      ...(scopePersistError ? { persistError: scopePersistError } : {}),
                    }
                  : {}),
                prefixPreserved: isStale || scopePersistFailed ? false : result.prefixPreserved,
                error: scopePersistFailed ? scopePersistError || result.error || null : result.error || null,
                summary: isStale || scopePersistFailed ? null : result.summary || null,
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

      if (admitted.passthrough) {
        await recordPassthrough(
          admitted.phase || 'admission',
          admitted.reason || 'passthrough',
          admitted.details || { modelMode, messageCount: messages.length },
          debugLoggingEnabled,
          admitted.severity || 'warn'
        );
        return messages;
      }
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
      } catch {
        // Isolate stats write failure from error logging
      }
      if (debugLoggingEnabled) {
        try {
          await storage.appendLog('error', 'request.unhandled_fail_open', {
            error: redactString(err?.message || String(err)),
          });
        } catch {
          // Ignore secondary logging failures
        }
      }
      return messages;
    }
  }

  async function manualResetCurrentScope() {
    const settings = await storage.getSettings();
    const scope = await resolveChatScope(api, [], settings);
    // Preserve already-proven structured v2 recurring template cards for THIS exact scope across
    // manual cache rebase (wiped on `clearAllScopes`) while deleting all cached prefix/ledger/observation state.
    try {
      const existing = await storage.getScopeState(scope.scopeKey);
      if (Array.isArray(existing?.confirmedTemplateCards) && existing.confirmedTemplateCards.length > 0) {
        commitConfirmedTemplateCards(scope.scopeKey, existing.confirmedTemplateCards);
      }
    } catch {
      // Optional template carry-over only
    }
    storage.bumpScopeGeneration(scope.scopeKey);
    invalidateScopeCaches(scope.scopeKey, { clearConfirmedTemplates: false });
    let resetOk = false;
    let resetError = null;
    try {
      resetOk = Boolean(await storage.deleteScopeState(scope.scopeKey));
    } catch (err) {
      resetOk = false;
      resetError = redactString(err?.message || String(err));
    }
    if (onManualReset) {
      try {
        await onManualReset();
      } catch {
        // Ignore hook recovery errors during manual reset
      }
    }
    if (resetOk) {
      try {
        await storage.updateStats((st) => {
          st.manualRebaseCount += 1;
        });
      } catch {
        // Ignore secondary stats errors on manual reset
      }
    }
    if (settings.debugLogging) {
      try {
        await storage.appendLog(
          resetOk ? 'info' : 'warn',
          resetOk ? 'scope.manual_reset' : 'scope.manual_reset_failed',
          {
            scopeKey: scope.scopeKey,
            ...(resetError ? { error: resetError } : {}),
          }
        );
      } catch {
        // Ignore secondary log errors on manual reset
      }
    }
    return { ...scope, resetOk };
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
    getDiagnosticStatus: () => storage.getDiagnosticStatus(),
    getHookStatus: () => ({
      ...hookTelemetry,
      hookOrder: getHookOrder ? getHookOrder() : 'direct',
    }),
    _updateHookTelemetry(patch) {
      if (patch && typeof patch === 'object') {
        Object.assign(hookTelemetry, patch);
      }
    },
    async _recordHookEvent(severity, event, details = null) {
      try {
        const settings = await storage.getSettings();
        if (settings.debugLogging) {
          await storage.appendLog(severity, event, { v: VERSION, ...(details || {}) });
        }
      } catch {
        // Ignore diagnostic hook log failures
      }
    },
    getStats: () => storage.getStats(),
    resetStats: () => storage.resetStats(),
    getLogs: () => storage.getLogs(),
    clearLogs: () => storage.clearLogs(),
    async clearAllScopes() {
      storage.bumpGlobalGeneration();
      invalidateScopeCaches(null, { clearConfirmedTemplates: true });
      let clearedOk = false;
      let clearError = null;
      try {
        clearedOk = Boolean(await storage.clearAllScopes());
      } catch (err) {
        clearedOk = false;
        clearError = redactString(err?.message || String(err));
      }
      try {
        const settings = await storage.getSettings();
        if (settings.debugLogging) {
          await storage.appendLog(
            'warn',
            clearedOk ? 'scope.clear_all' : 'scope.clear_all_failed',
            clearError ? { error: clearError } : {}
          );
        }
      } catch {
        // Ignore secondary log errors on clearAllScopes
      }
      return clearedOk;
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
const DEFAULT_POST_FIRST_REQ_REBIND_DELAY_MS = 30000;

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
  let rebindFailedCount = 0;
  let rebindInFlight = false;
  let hookRegistered = false;
  let postFirstReqScheduled = false;
  /** @type {Promise<void>} */
  let hookOpChain = Promise.resolve();
  const activeTimers = new Set();
  let controller = null;

  /**
   * Serialize hook registration, recovery, rebind, and unload cleanup so asynchronous host calls
   * can never overlap or resurrect a hook after unload (HOOK-1).
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function enqueueHookOp(fn) {
    const p = hookOpChain.then(fn, fn);
    hookOpChain = p.then(() => {}, () => {});
    return p;
  }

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

  async function checkReplacerPermission() {
    if (typeof api.requestPluginPermission !== 'function') {
      return { granted: true, checked: false };
    }
    try {
      const granted = await api.requestPluginPermission('replacer');
      return { granted: granted !== false, checked: true };
    } catch (err) {
      return {
        granted: false,
        checked: true,
        error: redactString(err?.message || String(err)),
      };
    }
  }

  async function removeHookAfterLateUnload() {
    hookRegistered = false;
    let cleanupFailed = false;
    let cleanupError = null;
    if (controller && typeof api.removeRisuReplacer === 'function') {
      try {
        const remRes = await api.removeRisuReplacer('beforeRequest', controller.handleBeforeRequest);
        if (remRes === false) {
          cleanupFailed = true;
          cleanupError = 'removeRisuReplacer returned false';
        }
      } catch (err) {
        cleanupFailed = true;
        cleanupError = redactString(err?.message || String(err));
      }
    }
    if (controller) {
      controller._updateHookTelemetry({
        registrationState: 'unloaded',
        hookVerifiedInvoked: false,
        unloadCleanupFailed: cleanupFailed,
        ...(cleanupError ? { registrationError: cleanupError } : {}),
      });
    }
  }

  async function registerBeforeRequestHookUnlocked(source = 'init') {
    if (unloaded || !controller) return false;
    if (typeof api.addRisuReplacer !== 'function') {
      hookRegistered = false;
      controller._updateHookTelemetry({
        registrationState: 'failed',
        registrationError: 'addRisuReplacer unavailable',
        hookVerifiedInvoked: false,
      });
      await controller._recordHookEvent('error', 'hook.registration_failed', {
        source,
        reason: 'api_unavailable',
      });
      return false;
    }
    const perm = await checkReplacerPermission();
    if (unloaded) {
      hookRegistered = false;
      controller._updateHookTelemetry({ registrationState: 'unloaded', hookVerifiedInvoked: false });
      return false;
    }
    if (!perm.granted) {
      hookRegistered = false;
      controller._updateHookTelemetry({
        registrationState: 'permission_denied',
        registrationError: perm.error || 'replacer permission denied',
        hookVerifiedInvoked: false,
      });
      await controller._recordHookEvent('error', 'hook.registration_failed', {
        source,
        reason: 'permission_denied',
        ...(perm.error ? { error: perm.error } : {}),
      });
      return false;
    }
    try {
      const addRes = await api.addRisuReplacer('beforeRequest', controller.handleBeforeRequest);
      if (addRes === false) {
        hookRegistered = false;
        controller._updateHookTelemetry({
          registrationState: 'failed',
          registrationError: 'addRisuReplacer returned false',
          hookVerifiedInvoked: false,
        });
        await controller._recordHookEvent('error', 'hook.registration_failed', {
          source,
          reason: 'add_returned_false',
        });
        return false;
      }
      if (unloaded) {
        await removeHookAfterLateUnload();
        return false;
      }
      hookRegistered = true;
      controller._updateHookTelemetry({
        registrationState: 'registered',
        registrationError: null,
        hookVerifiedInvoked: false,
      });
      return true;
    } catch (err) {
      hookRegistered = false;
      const msg = redactString(err?.message || String(err));
      controller._updateHookTelemetry({
        registrationState: 'failed',
        registrationError: msg,
        hookVerifiedInvoked: false,
      });
      await controller._recordHookEvent('error', 'hook.registration_failed', {
        source,
        reason: 'add_threw',
        error: msg,
      });
      return false;
    }
  }

  async function registerBeforeRequestHook(source = 'init') {
    if (unloaded || !controller) return false;
    return enqueueHookOp(() => registerBeforeRequestHookUnlocked(source));
  }

  async function ensureBeforeRequestRegistered() {
    if (unloaded || !controller) return false;
    // Check `hookRegistered` INSIDE the serialized operation queue so manual reset waits for any
    // in-flight rebind to settle and recovers if that rebind lost the hook (R2-HOOK-1).
    return enqueueHookOp(async () => {
      if (unloaded || !controller) return false;
      if (hookRegistered) return true;
      return registerBeforeRequestHookUnlocked('manual_reset_recovery');
    });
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
    // Acquire rebind lock synchronously BEFORE any await so concurrent rebind triggers
    // (e.g. overlapping startup & post-first-request timers) never double-rebind (HOOK-1).
    rebindInFlight = true;
    try {
      return await enqueueHookOp(async () => {
        if (unloaded || !controller) return false;
        const perm = await checkReplacerPermission();
        if (unloaded) {
          hookRegistered = false;
          controller._updateHookTelemetry({ registrationState: 'unloaded', hookVerifiedInvoked: false });
          return false;
        }
        if (!perm.granted) {
          rebindFailedCount += 1;
          controller._updateHookTelemetry({
            rebindFailedCount,
            lastRebindError: perm.error || 'replacer permission denied',
            ...(hookRegistered ? {} : { registrationState: 'permission_denied', hookVerifiedInvoked: false }),
          });
          await controller._recordHookEvent('warn', 'hook.rebind_failed', {
            stage: 'permission_check',
            reason: 'permission_denied',
            hookPreserved: hookRegistered,
          });
          return false;
        }
        let removed = false;
        try {
          const remRes = await api.removeRisuReplacer('beforeRequest', controller.handleBeforeRequest);
          if (remRes === false) {
            throw new Error('removeRisuReplacer returned false');
          }
          removed = true;
          if (unloaded) {
            hookRegistered = false;
            controller._updateHookTelemetry({ registrationState: 'unloaded', hookVerifiedInvoked: false });
            return false;
          }
          const addRes = await api.addRisuReplacer('beforeRequest', controller.handleBeforeRequest);
          if (addRes === false) {
            throw new Error('addRisuReplacer returned false');
          }
          if (unloaded) {
            await removeHookAfterLateUnload();
            return false;
          }
          hookRegistered = true;
          rebindCount += 1;
          // Reset `hookVerifiedInvoked` after each re-registration attempt so telemetry reflects
          // actual invocation since the most recent registration (R2-HOOK-2).
          controller._updateHookTelemetry({
            registrationState: 'registered',
            registrationError: null,
            hookVerifiedInvoked: false,
            rebindCount,
            lastRebindError: null,
          });
          return true;
        } catch (err) {
          const msg = redactString(err?.message || String(err));
          // If removal succeeded before re-add failed, attempt immediate 1-shot recovery so a working
          // hook is never silently lost (P1-B), while honoring mid-flight unload (HOOK-1).
          if (removed && !unloaded) {
            try {
              const retryRes = await api.addRisuReplacer('beforeRequest', controller.handleBeforeRequest);
              if (retryRes === false) {
                throw new Error('addRisuReplacer returned false');
              }
              if (unloaded) {
                await removeHookAfterLateUnload();
                return false;
              }
              hookRegistered = true;
              rebindFailedCount += 1;
              controller._updateHookTelemetry({
                registrationState: 'registered',
                hookVerifiedInvoked: false,
                rebindFailedCount,
                lastRebindError: `${msg} (recovered)`,
              });
              await controller._recordHookEvent('warn', 'hook.rebind_failed', {
                stage: 'readd_recovered',
                error: msg,
              });
              return false;
            } catch (retryErr) {
              hookRegistered = false;
              const retryMsg = redactString(retryErr?.message || String(retryErr));
              rebindFailedCount += 1;
              controller._updateHookTelemetry({
                registrationState: 'failed',
                registrationError: retryMsg,
                hookVerifiedInvoked: false,
                rebindFailedCount,
                lastRebindError: retryMsg,
              });
              await controller._recordHookEvent('error', 'hook.rebind_failed', {
                stage: 'readd_lost',
                error: msg,
                retryError: retryMsg,
              });
              return false;
            }
          }
          rebindFailedCount += 1;
          controller._updateHookTelemetry({
            rebindFailedCount,
            lastRebindError: msg,
          });
          await controller._recordHookEvent('warn', 'hook.rebind_failed', {
            stage: 'remove',
            error: msg,
            hookPreserved: hookRegistered,
          });
          return false;
        }
      });
    } finally {
      rebindInFlight = false;
    }
  }

  controller = createJevcacheController(api, {
    ...options,
    isUnloaded: () => unloaded,
    getHookOrder: () => (rebindCount > 0 ? `tail_rebound_${rebindCount}` : 'initial'),
    // Never destructively remove a working hook during manual cache reset (P1-B); only recover
    // if initial registration failed or was denied earlier.
    onManualReset: ensureBeforeRequestRegistered,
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

  const registered = await registerBeforeRequestHook('init');
  if (registered && typeof api.removeRisuReplacer === 'function') {
    // Because RisuAI loads v3 plugins concurrently, zero-dep Jevcache often finishes booting
    // ahead of heavier prompt-formatter or memory plugins. Re-append after startup so Jevcache
    // runs LAST in `pluginV2.replacerbeforeRequest` (Set) without creating duplicate entries.
    if (rebindDelayMs > 0) {
      scheduleTimer(rebindBeforeRequestToEnd, rebindDelayMs);
    }
    if (secondaryRebindDelayMs > rebindDelayMs) {
      scheduleTimer(rebindBeforeRequestToEnd, secondaryRebindDelayMs);
    }
  }

  if (typeof api.onUnload === 'function') {
    await api.onUnload(async () => {
      unloaded = true;
      for (const t of activeTimers) {
        clearTimeout(t);
      }
      activeTimers.clear();
      await enqueueHookOp(async () => {
        await removeHookAfterLateUnload();
      });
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
