import { hashText } from './config.js';
import {
  messageFingerprint,
  multimodalFingerprint,
  partitionMessages,
  getTurnMessageId,
  matchTailSlotsInPostMessages,
} from './scope.js';

/**
 * Exact message-level common prefix scan.
 */
export function findCommonPrefix(prevMessages, currMessages) {
  const a = Array.isArray(prevMessages) ? prevMessages : [];
  const b = Array.isArray(currMessages) ? currMessages : [];
  let i = 0;
  while (i < a.length && i < b.length && messageFingerprint(a[i]) === messageFingerprint(b[i])) {
    i += 1;
  }
  return {
    matchedCount: i,
    previousCount: a.length,
    currentCount: b.length,
    firstMismatchIndex: i < a.length || i < b.length ? i : null,
    preserved: i === a.length,
  };
}

/**
 * Compute byte-exact prefix slice of raw messages that should have remained unchanged
 * between previous turn and current turn:
 * everything up through the previous turn's last chat message (excluding trailing post-chat instructions
 * that naturally shift after the newly appended turn).
 */
export function extractPrefixZone(
  rawMessages,
  chatMessageIds,
  splitIdxOverride = null,
  chatMeta = null,
  postCountOverride = null
) {
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  const defaultEnd = part.chatEnd >= 0 ? part.chatEnd + 1 : list.length;
  const end =
    Number.isInteger(postCountOverride) && postCountOverride > 0 && list.length - postCountOverride >= 1
      ? Math.min(defaultEnd, list.length - postCountOverride)
      : defaultEnd;
  const defaultPreEnd = Math.min(part.chatStart, end);
  const preChatEnd =
    Number.isInteger(splitIdxOverride) && splitIdxOverride >= 0 && splitIdxOverride <= end
      ? splitIdxOverride
      : defaultPreEnd;
  return {
    preChatMessages: list.slice(0, preChatEnd),
    chatMessages: list.slice(preChatEnd, end),
    prefixMessages: list.slice(0, end),
    postMessages: list.slice(end),
    part,
  };
}

function messagesEqualRange(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (messageFingerprint(a[i]) !== messageFingerprint(b[i])) return false;
  }
  return true;
}

/**
 * Detect whether current raw messages are a clean append-only extension of previous raw messages
 * (or a clean maxContext / split-range sliding-window step where the entire preChat prefix stayed identical).
 */
export function checkFastPath(
  prevRawMessages,
  currRawMessages,
  chatMessageIds,
  historyInfo = null,
  postCountOverride = null
) {
  const hasSlidingSplit = Boolean(
    historyInfo &&
      historyInfo.frontTrimmedCount > 0 &&
      Number.isInteger(historyInfo.firstTrimmedPrevIdx) &&
      historyInfo.firstTrimmedPrevIdx >= 0
  );
  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    hasSlidingSplit ? historyInfo.firstTrimmedPrevIdx : null,
    null,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    hasSlidingSplit && Number.isInteger(historyInfo.currSlidingStartIdx) && historyInfo.currSlidingStartIdx >= 0
      ? historyInfo.currSlidingStartIdx
      : null,
    null,
    postCountOverride
  );

  if (prevZone.prefixMessages.length === 0) {
    return { isFastPath: false, reason: 'no_previous_prefix' };
  }

  const postMatches = messagesEqualRange(prevZone.postMessages, currZone.postMessages);

  // 1. Full append-only Fast Path (no sliding window): every previous prefix message matches byte-for-byte.
  if (currZone.prefixMessages.length >= prevZone.prefixMessages.length) {
    let allPrefixMatch = true;
    let firstMismatchIndex = null;
    for (let i = 0; i < prevZone.prefixMessages.length; i++) {
      if (messageFingerprint(prevZone.prefixMessages[i]) !== messageFingerprint(currZone.prefixMessages[i])) {
        allPrefixMatch = false;
        firstMismatchIndex = i;
        break;
      }
    }
    if (allPrefixMatch && postMatches) {
      return {
        isFastPath: true,
        slidingWindow: false,
        reason: 'exact_prefix_match',
        prefixLength: prevZone.prefixMessages.length,
        newTailMessages: currZone.prefixMessages.slice(prevZone.prefixMessages.length),
        chatMessages: currZone.chatMessages,
        postMessages: currZone.postMessages,
      };
    }
    if (!allPrefixMatch && (!historyInfo || historyInfo.frontTrimmedCount === 0)) {
      return {
        isFastPath: false,
        reason: 'prefix_modified',
        firstMismatchIndex,
      };
    }
  }

  // 2. Sliding-window Fast Path: oldest chat turns slid off the window due to maxContext or split chat range,
  //    but preChat (system/preset/lorebook/pinned turns/memory before sliding chat) is 100% identical!
  if (
    historyInfo &&
    historyInfo.frontTrimmedCount > 0 &&
    historyInfo.midDeletedCount === 0 &&
    historyInfo.rewrittenCount === 0 &&
    prevZone.preChatMessages.length > 0 &&
    messagesEqualRange(prevZone.preChatMessages, currZone.preChatMessages) &&
    postMatches
  ) {
    return {
      isFastPath: true,
      slidingWindow: true,
      reason: 'sliding_window_prechat_match',
      prefixLength: prevZone.preChatMessages.length,
      newTailMessages: currZone.chatMessages,
      chatMessages: currZone.chatMessages,
      postMessages: currZone.postMessages,
    };
  }

  return {
    isFastPath: false,
    reason: postMatches ? 'prefix_modified' : 'post_chat_modified',
  };
}

/**
 * Find enclosing balanced XML/HTML tags around a character span [start, end].
 */
function findEnclosingXmlBlocks(text, start, end) {
  const blocks = [];
  const tagRe = /<(\/?)([A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*)(?:\s[^<>]*)?(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(text)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2];
    const isSelfClose = match[3] === '/';
    if (isSelfClose) continue;
    if (!isClose) {
      stack.push({ name, openStart: match.index, openEnd: match.index + match[0].length });
    } else {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          const open = stack.splice(s, 1)[0];
          const closeEnd = match.index + match[0].length;
          if (open.openStart <= start && closeEnd >= end) {
            blocks.push({
              tag: open.name,
              start: open.openStart,
              end: closeEnd,
            });
          }
          break;
        }
      }
    }
  }
  // Sort innermost to outermost
  blocks.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return blocks;
}

/**
 * Find enclosing Markdown heading sections around [start, end].
 */
function findEnclosingMarkdownSections(text, start, end) {
  const lines = [];
  let offset = 0;
  for (const rawLine of text.split('\n')) {
    lines.push({ text: rawLine, start: offset, end: offset + rawLine.length });
    offset += rawLine.length + 1;
  }

  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].text.match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      headings.push({ lineIdx: i, level: m[1].length, title: m[2].trim(), start: lines[i].start });
    }
  }
  if (headings.length === 0) return [];

  const sections = [];
  for (let h = 0; h < headings.length; h++) {
    const cur = headings[h];
    if (cur.start > start) break;
    let secEnd = text.length;
    for (let next = h + 1; next < headings.length; next++) {
      if (headings[next].level <= cur.level) {
        secEnd = headings[next].start;
        // Trim trailing newlines before next heading
        while (secEnd > cur.start && (text[secEnd - 1] === '\n' || text[secEnd - 1] === '\r')) {
          secEnd -= 1;
        }
        break;
      }
    }
    if (cur.start <= start && secEnd >= end) {
      sections.push({
        heading: cur.title,
        level: cur.level,
        start: cur.start,
        end: secEnd,
      });
    }
  }
  // Sort innermost (deepest heading level / smallest span) first
  sections.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return sections;
}

/**
 * Expand [start, end] to full line boundaries and enclosing double-newline paragraph boundaries.
 */
function expandLineBounds(text, start, end) {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  while (s > 0 && text[s - 1] !== '\n') s -= 1;
  while (e < text.length && text[e] !== '\n') e += 1;
  return { start: s, end: e };
}

function expandParagraphBounds(text, start, end) {
  const lineBounds = expandLineBounds(text, start, end);
  let s = lineBounds.start;
  let e = lineBounds.end;

  // Walk backward until blank line
  while (s > 0) {
    const prevNl = text.lastIndexOf('\n', s - 2);
    const prevLineStart = prevNl < 0 ? 0 : prevNl + 1;
    const prevLine = text.slice(prevLineStart, s - 1);
    if (!prevLine.trim()) break;
    s = prevLineStart;
  }

  // Walk forward until blank line
  while (e < text.length) {
    if (text[e] !== '\n') break;
    const nextNl = text.indexOf('\n', e + 1);
    const nextLineEnd = nextNl < 0 ? text.length : nextNl;
    const nextLine = text.slice(e + 1, nextLineEnd);
    if (!nextLine.trim()) break;
    e = nextLineEnd;
  }

  return { start: s, end: e };
}

/**
 * Build deduplicated L0..L4 deterministic candidate boundaries for a changed span in `text`.
 */
export function buildCandidateBoundaries(text, spanStart, spanEnd, options = {}) {
  const fullLen = text.length;
  if (fullLen === 0) return [];

  const forFrozenTailSlot = Boolean(options?.forFrozenTailSlot);
  const lineB = expandLineBounds(text, spanStart, spanEnd);
  const paraB = expandParagraphBounds(text, spanStart, spanEnd);
  const xmlBlocks = findEnclosingXmlBlocks(text, lineB.start, lineB.end);
  const mdSections = findEnclosingMarkdownSections(text, lineB.start, lineB.end);

  // Merge structural containers (XML tags & Markdown sections) ordered smallest -> largest
  const structural = [
    ...xmlBlocks.map((b) => ({
      start: b.start,
      end: b.end,
      label: `<${b.tag}>`,
      enclosingTag: b.tag,
      enclosingHeading: null,
    })),
    ...mdSections.map((s) => ({
      start: s.start,
      end: s.end,
      label: `## ${s.heading}`,
      enclosingTag: null,
      enclosingHeading: s.heading,
    })),
  ].sort((a, b) => (a.end - a.start) - (b.end - b.start));

  const deltaLen = Math.max(1, lineB.end - lineB.start);
  const maxOuterContainerChars = forFrozenTailSlot
    ? Math.min(3200, Math.max(1200, deltaLen * 4))
    : Math.max(4000, deltaLen * 12);
  const maxFullMessageCandidateChars = 2400;

  const rawCandidates = [
    {
      level: 'L0_line',
      start: lineB.start,
      end: lineB.end,
      description: 'Changed line(s) only',
    },
  ];

  // For large frozen tail slots (e.g. 6k-7.5k tok memory archives without blank-line breaks),
  // skip a runaway L1_paragraph that wraps thousands of unchanged chars around a tiny line edit.
  const paraLen = paraB.end - paraB.start;
  if (!forFrozenTailSlot || paraLen <= 3200 || paraLen <= deltaLen * 3) {
    rawCandidates.push({
      level: 'L1_paragraph',
      start: paraB.start,
      end: paraB.end,
      description: 'Enclosing paragraph / list block separated by blank lines',
    });
  }

  // Only include structural containers (L2_section / L3_parent) when they aren't giant
  // whole-document wrappers (e.g. a 39KB <World> tag around a 1-line edit).
  const compactStructural = structural.filter(
    (s) => s.end - s.start <= maxOuterContainerChars
  );

  if (compactStructural.length >= 1) {
    rawCandidates.push({
      level: 'L2_section',
      start: compactStructural[0].start,
      end: compactStructural[0].end,
      description: `Enclosing structural section (${compactStructural[0].label})`,
      enclosingTag: compactStructural[0].enclosingTag,
      enclosingHeading: compactStructural[0].enclosingHeading,
    });
  }

  if (compactStructural.length >= 2) {
    rawCandidates.push({
      level: 'L3_parent',
      start: compactStructural[1].start,
      end: compactStructural[1].end,
      description: `Outer parent container (${compactStructural[1].label})`,
      enclosingTag: compactStructural[1].enclosingTag,
      enclosingHeading: compactStructural[1].enclosingHeading,
    });
  }

  // Only offer L4_message (entire message copy) for compact messages (<= 2400 chars),
  // or non-frozen-tail prefix messages when >= 35% of the message changed.
  // Large frozen tail slots (> 2400 chars) MUST NEVER re-emit the entire message as L4_message!
  const allowFullMessage = forFrozenTailSlot
    ? fullLen <= maxFullMessageCandidateChars
    : fullLen <= maxFullMessageCandidateChars || deltaLen >= fullLen * 0.35;
  if (allowFullMessage) {
    rawCandidates.push({
      level: 'L4_message',
      start: 0,
      end: fullLen,
      description: 'Entire message content',
    });
  }

  // Prefer structural candidates (L2_section, L3_parent) over generic L1_paragraph/L0_line
  // whenever two levels produce the exact same trimmed span.
  const priorityRank = {
    L2_section: 5,
    L3_parent: 4,
    L0_line: 3,
    L1_paragraph: 2,
    L4_message: 1,
  };

  const bySpan = new Map();
  for (const c of rawCandidates) {
    const sliced = text.slice(c.start, c.end).trim();
    if (!sliced) continue;
    const spanKey = `${c.start}:${c.end}`;
    const candidate = {
      level: c.level,
      start: c.start,
      end: c.end,
      text: sliced,
      description: `${c.description} (${sliced.length} chars)`,
      enclosingTag: c.enclosingTag || null,
      enclosingHeading: c.enclosingHeading || null,
    };
    const existing = bySpan.get(spanKey);
    if (!existing || (priorityRank[candidate.level] || 0) > (priorityRank[existing.level] || 0)) {
      bySpan.set(spanKey, candidate);
    }
  }

  // Fallback: if all candidates somehow trimmed empty, include whole message safely.
  if (bySpan.size === 0) {
    const trimmed = text.trim();
    if (trimmed) {
      bySpan.set(`0:${fullLen}`, {
        level: 'L4_message',
        start: 0,
        end: fullLen,
        text: trimmed,
        description: `Entire message content (${trimmed.length} chars)`,
        enclosingTag: null,
        enclosingHeading: null,
      });
    }
  }

  return [...bySpan.values()].sort((a, b) => a.text.length - b.text.length);
}

/**
 * Compute line-level diff hunks between `beforeText` and `afterText` using LCS on lines,
 * with a fast prefix/suffix trim for large texts to guarantee O(N) performance on long prompts.
 */
export function diffTextHunks(beforeText, afterText) {
  const aStr = typeof beforeText === 'string' ? beforeText : '';
  const bStr = typeof afterText === 'string' ? afterText : '';
  if (aStr === bStr) return [];

  const aLines = aStr ? aStr.split('\n') : [];
  const bLines = bStr ? bStr.split('\n') : [];

  // Precompute character start offsets for each line in bStr
  const bOffsets = [];
  let off = 0;
  for (const l of bLines) {
    bOffsets.push({ start: off, end: off + l.length });
    off += l.length + 1;
  }

  // Trim identical leading and trailing lines first
  let lead = 0;
  while (lead < aLines.length && lead < bLines.length && aLines[lead] === bLines[lead]) {
    lead += 1;
  }
  let aEnd = aLines.length;
  let bEnd = bLines.length;
  while (aEnd > lead && bEnd > lead && aLines[aEnd - 1] === bLines[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const aMid = aLines.slice(lead, aEnd);
  const bMid = bLines.slice(lead, bEnd);

  // If the middle slice is small enough, run exact LCS to separate multiple independent hunks;
  // otherwise emit one combined hunk for the bounded changed region.
  const MAX_LCS_CELLS = 120_000;
  if (aMid.length === 0 || bMid.length === 0 || aMid.length * bMid.length > MAX_LCS_CELLS) {
    const startOff = bMid.length > 0 ? bOffsets[lead].start : lead < bOffsets.length ? bOffsets[lead].start : bStr.length;
    const endOff = bMid.length > 0 ? bOffsets[bEnd - 1].end : startOff;
    return [
      {
        changeKind: aMid.length === 0 ? 'added' : bMid.length === 0 ? 'removed' : 'modified',
        beforeText: aMid.join('\n'),
        afterText: bMid.join('\n'),
        afterStart: startOff,
        afterEnd: endOff,
        bLineStart: lead,
        bLineEnd: bEnd,
      },
    ];
  }

  // Exact DP LCS on aMid vs bMid
  const m = aMid.length;
  const n = bMid.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  // Walk DP table to collect raw operations
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aMid[i] === bMid[j]) {
      ops.push({ type: 'eq', aIdx: lead + i, bIdx: lead + j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', aIdx: lead + i });
      i += 1;
    } else {
      ops.push({ type: 'ins', bIdx: lead + j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', aIdx: lead + i });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'ins', bIdx: lead + j });
    j += 1;
  }

  // Group consecutive non-eq ops (merging hunks separated by <= 1 blank/eq line to avoid fragmentation)
  const hunks = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].type === 'eq') {
      k += 1;
      continue;
    }
    const delLines = [];
    const insIndices = [];
    while (k < ops.length) {
      if (ops[k].type === 'del') {
        delLines.push(aLines[ops[k].aIdx]);
        k += 1;
      } else if (ops[k].type === 'ins') {
        insIndices.push(ops[k].bIdx);
        k += 1;
      } else if (
        k + 1 < ops.length &&
        ops[k + 1].type !== 'eq' &&
        !bLines[ops[k].bIdx].trim()
      ) {
        // Bridge single blank line between adjacent changes
        delLines.push(aLines[ops[k].aIdx]);
        insIndices.push(ops[k].bIdx);
        k += 1;
      } else {
        break;
      }
    }

    const bStartLine = insIndices.length > 0 ? insIndices[0] : Math.min(bLines.length, lead);
    const bEndLine = insIndices.length > 0 ? insIndices[insIndices.length - 1] + 1 : bStartLine;
    const afterStart = insIndices.length > 0 ? bOffsets[bStartLine].start : bStartLine < bOffsets.length ? bOffsets[bStartLine].start : bStr.length;
    const afterEnd = insIndices.length > 0 ? bOffsets[bEndLine - 1].end : afterStart;

    hunks.push({
      changeKind: delLines.length === 0 ? 'added' : insIndices.length === 0 ? 'removed' : 'modified',
      beforeText: delLines.join('\n'),
      afterText: insIndices.map((idx) => bLines[idx]).join('\n'),
      afterStart,
      afterEnd,
      bLineStart: bStartLine,
      bLineEnd: bEndLine,
    });
  }

  return hunks;
}

function matchLorebookHint(text, lorebookHints) {
  if (!text || !Array.isArray(lorebookHints) || lorebookHints.length === 0) return null;
  const normalized = text.trim();
  if (normalized.length < 10) return null;
  for (const hint of lorebookHints) {
    if (hint.snippet && (normalized.includes(hint.snippet.slice(0, 40)) || hint.snippet.includes(normalized.slice(0, 40)))) {
      return hint.name;
    }
  }
  return null;
}

/**
 * Align two prefix message lists using message fingerprints & memos so inserted/removed
 * system or lorebook messages don't cascade into false mismatches on every subsequent message.
 */
function alignPrefixMessages(prevPrefix, currPrefix) {
  const m = prevPrefix.length;
  const n = currPrefix.length;

  // Build exact key for LCS alignment: exact fingerprint, or chat memo ID when both share a chat memo.
  const prevFps = prevPrefix.map(messageFingerprint);
  const currFps = currPrefix.map(messageFingerprint);

  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (prevFps[i] === currFps[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (prevFps[i] === currFps[j]) {
      pairs.push({ kind: 'same', prevIdx: i, currIdx: j });
      i += 1;
      j += 1;
    } else if (
      prevPrefix[i]?.role === currPrefix[j]?.role &&
      ((prevPrefix[i]?.memo && prevPrefix[i].memo === currPrefix[j]?.memo) ||
        dp[i + 1][j + 1] >= Math.max(dp[i + 1][j], dp[i][j + 1]))
    ) {
      pairs.push({ kind: 'modified', prevIdx: i, currIdx: j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
      i += 1;
    } else {
      pairs.push({ kind: 'added', prevIdx: null, currIdx: j });
      j += 1;
    }
  }
  while (i < m) {
    pairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
    i += 1;
  }
  while (j < n) {
    pairs.push({ kind: 'added', prevIdx: null, currIdx: j });
    j += 1;
  }
  return pairs;
}

/**
 * Extract all prefix diff hunks between previous raw messages and current raw messages,
 * with L0..L4 candidate boundaries and zero-cost structural source hints.
 */
export function extractPrefixDiff(prevRawMessages, currRawMessages, options = {}) {
  const chatMessageIds = options.chatMessageIds || new Set();
  const lorebookHints = options.lorebookHints || [];
  const frontTrimmedIds = options.frontTrimmedIds || new Set();
  const postCountOverride =
    Number.isInteger(options.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : null;
  const isSlidingWindow = frontTrimmedIds.size > 0;

  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.prevPreChatSplitIdx) ? options.prevPreChatSplitIdx : null,
    null,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.currPreChatSplitIdx) ? options.currPreChatSplitIdx : null,
    null,
    postCountOverride
  );

  let currOverlapPrefix;
  let newTailMessages;
  let prevCompareEntries;
  let currCompareEntries;

  if (isSlidingWindow && prevZone.preChatMessages.length > 0) {
    // In sliding-window mode, ONLY `preChat` is frozen across turns; `currZone.chatMessages`
    // is emitted fresh via `assembleSlidingChatWithDeltas`. Never diff sliding chat turns or
    // inter-chat summary/system injections that scrolled out or got compressed by long-term memory!
    currOverlapPrefix = currZone.preChatMessages;
    newTailMessages = currZone.chatMessages;
    prevCompareEntries = prevZone.preChatMessages.map((m, idx) => ({ origIdx: idx, msg: m }));
    currCompareEntries = currZone.preChatMessages.map((m, idx) => ({ origIdx: idx, msg: m }));
  } else {
    // Locate where the previous conversation ended inside current raw messages.
    // Only consider `prevLastChat` when it actually resides inside `prevZone.prefixMessages`
    // (not inside a trimmed shifted post-chat suffix).
    const prevPrefixEnd = prevZone.prefixMessages.length;
    const prevLastChat =
      prevZone.part.chatEnd >= 0 && prevZone.part.chatEnd < prevPrefixEnd
        ? prevRawMessages[prevZone.part.chatEnd]
        : null;
    const prevLastChatId = prevLastChat
      ? getTurnMessageId(prevLastChat, prevZone.part.chatEnd)
      : null;

    let currOverlapEnd = Math.min(currZone.prefixMessages.length, prevPrefixEnd);
    const hasUniquePrevLastChatId =
      Boolean(prevLastChatId) &&
      !prevLastChatId.startsWith('idx:') &&
      !prevLastChatId.startsWith('anon:');

    if (hasUniquePrevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) => getTurnMessageId(m, idx) === prevLastChatId
      );
      if (foundIdx >= 0) {
        currOverlapEnd = foundIdx + 1;
      } else if (isSlidingWindow) {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    } else if (isSlidingWindow && prevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) => idx < prevPrefixEnd && getTurnMessageId(m, idx) === prevLastChatId
      );
      if (foundIdx >= 0) {
        currOverlapEnd = foundIdx + 1;
      } else {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    }

    currOverlapPrefix = currZone.prefixMessages.slice(0, currOverlapEnd);
    newTailMessages = currZone.prefixMessages.slice(currOverlapEnd);

    prevCompareEntries = [];
    for (let idx = 0; idx < prevZone.prefixMessages.length; idx++) {
      const m = prevZone.prefixMessages[idx];
      if (isSlidingWindow) {
        const id = getTurnMessageId(m, idx);
        if (frontTrimmedIds.has(id)) continue;
      }
      prevCompareEntries.push({ origIdx: idx, msg: m });
    }
    currCompareEntries = currOverlapPrefix.map((m, idx) => ({ origIdx: idx, msg: m }));
  }

  const prevCompareMsgs = prevCompareEntries.map((e) => e.msg);
  const currCompareMsgs = currCompareEntries.map((e) => e.msg);

  const totalPrevChars = Math.max(
    1,
    prevCompareMsgs.reduce((sum, m) => sum + String(m?.content || '').length, 0)
  );

  const alignments = alignPrefixMessages(prevCompareMsgs, currCompareMsgs);
  const hunks = [];
  let changedChars = 0;

  for (const pair of alignments) {
    if (pair.kind === 'same') continue;

    if (pair.kind === 'added') {
      const entry = currCompareEntries[pair.currIdx];
      const msg = entry.msg;
      const origCurrIdx = entry.origIdx;
      const text = String(msg?.content || '');
      if (!text.trim()) continue;
      changedChars += text.length;
      const xmls = findEnclosingXmlBlocks(text, 0, text.length);
      const mds = findEnclosingMarkdownSections(text, 0, text.length);
      const enclosingTag = xmls[0]?.tag || null;
      const enclosingHeading = mds[0]?.heading || null;
      const matchedLorebook = matchLorebookHint(text, lorebookHints);
      const hunkId = `msg_${origCurrIdx}_added_${hunks.length}`;

      hunks.push({
        id: hunkId,
        changeKind: 'added',
        messageIndex: origCurrIdx,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        role: msg.role || 'system',
        memo: msg.memo || null,
        beforeText: '',
        afterText: text,
        contextBefore: '',
        contextAfter: '',
        prefixShare: text.length / totalPrevChars,
        candidates: [
          {
            level: 'L4_message',
            start: 0,
            end: text.length,
            text: text.trim(),
            description: `Newly inserted ${msg.role || 'system'} message (${text.trim().length} chars)`,
            enclosingTag,
            enclosingHeading,
          },
        ],
        hints: {
          enclosingTag,
          enclosingHeading,
          matchedLorebook,
          positionLabel: `${capitalizeRole(msg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${msg.role || 'system'}:${origCurrIdx}:${enclosingTag || enclosingHeading || matchedLorebook || hashText(text.slice(0, 64))}`,
        },
      });
      continue;
    }

    if (pair.kind === 'removed') {
      const entry = prevCompareEntries[pair.prevIdx];
      const msg = entry.msg;
      const origPrevIdx = entry.origIdx;
      const text = String(msg?.content || '');
      if (!text.trim()) continue;
      changedChars += text.length;
      const matchedLorebook = matchLorebookHint(text, lorebookHints);
      hunks.push({
        id: `msg_${origPrevIdx}_removed_${hunks.length}`,
        changeKind: 'removed',
        messageIndex: origPrevIdx,
        inPreChat: origPrevIdx < prevZone.preChatMessages.length,
        role: msg.role || 'system',
        memo: msg.memo || null,
        beforeText: text,
        afterText: '',
        contextBefore: '',
        contextAfter: '',
        prefixShare: text.length / totalPrevChars,
        candidates: [],
        hints: {
          enclosingTag: null,
          enclosingHeading: null,
          matchedLorebook,
          positionLabel: `${capitalizeRole(msg.role)} #${origPrevIdx + 1}`,
          stableKeySeed: `${msg.role || 'system'}:${origPrevIdx}:${matchedLorebook || hashText(text.slice(0, 64))}`,
        },
      });
      continue;
    }

    // pair.kind === 'modified'
    const prevEntry = prevCompareEntries[pair.prevIdx];
    const currEntry = currCompareEntries[pair.currIdx];
    const prevMsg = prevEntry.msg;
    const currMsg = currEntry.msg;
    const origPrevIdx = prevEntry.origIdx;
    const origCurrIdx = currEntry.origIdx;

    // If only multimodal attachment changed while text is identical, skip text slicing
    // and let prefix change ratio account for it safely.
    const prevText = String(prevMsg?.content || '');
    const currText = String(currMsg?.content || '');
    if (prevText === currText && multimodalFingerprint(prevMsg) !== multimodalFingerprint(currMsg)) {
      changedChars += Math.ceil(totalPrevChars * 0.4);
      continue;
    }

    const textHunks = diffTextHunks(prevText, currText);
    for (const th of textHunks) {
      const deltaLen = Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const candidates =
        th.changeKind === 'removed'
          ? []
          : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd);

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      const enclosingTag = sectionCand?.enclosingTag || null;
      const enclosingHeading = sectionCand?.enclosingHeading || null;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );

      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `msg_${origCurrIdx}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: origCurrIdx,
        prevMessageIndex: origPrevIdx,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        role: currMsg.role || 'system',
        memo: currMsg.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / totalPrevChars,
        candidates,
        hints: {
          enclosingTag,
          enclosingHeading,
          matchedLorebook,
          positionLabel: `${capitalizeRole(currMsg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${currMsg.role || 'system'}:${origCurrIdx}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
  }

  return {
    hunks,
    changedChars,
    totalPrevChars,
    changeRatio: changedChars / totalPrevChars,
    slidingWindow: isSlidingWindow,
    prevPrefixLength: prevZone.prefixMessages.length,
    currOverlapPrefix,
    currChatMessages: currZone.chatMessages,
    newTailMessages,
    postMessages: currZone.postMessages,
  };
}

function resolveFrozenTailSlotPair(slot, prev, curr, prevPost, currPost, prevMatch, currMatch) {
  const neg = Number(slot?.negOffset || 0);
  if (neg <= 0) return { prevPresent: false, currPresent: false, pm: null, cm: null };

  let prevPresent = false;
  let pm = null;
  if (prevMatch && Array.isArray(prevPost)) {
    if (prevMatch.has(neg)) {
      prevPresent = true;
      pm = prevPost[prevMatch.get(neg)] || null;
    }
  } else if (prev.length >= neg) {
    prevPresent = true;
    pm = prev[prev.length - neg] || null;
  }

  let currPresent = false;
  let cm = null;
  if (currMatch && Array.isArray(currPost)) {
    if (currMatch.has(neg)) {
      currPresent = true;
      cm = currPost[currMatch.get(neg)] || null;
    }
  } else if (curr.length >= neg) {
    currPresent = true;
    cm = curr[curr.length - neg] || null;
  }

  // If a transient card disappeared on an earlier turn and reappeared now, compare against
  // the frozen baseMessage sitting in the prefix so an unchanged reappearance emits 0 diff.
  if (!prevPresent && currPresent && slot?.baseMessage) {
    pm = slot.baseMessage;
  }

  return { prevPresent, currPresent, pm, cm };
}

/**
 * Fast byte-exact check whether any frozen trailing tail slot (`hoist_static_to_prefix` or
 * `freeze_base_and_diff`) mutated between `prevRawMessages` and `currRawMessages`.
 */
export function hasFrozenTailSlotChanges(
  prevRawMessages,
  currRawMessages,
  frozenTailSlots,
  { tailPlan = null, prevPostMessages = null, currPostMessages = null } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  if (slots.length === 0) return false;

  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages).matchesByNegOffset
      : null;

  for (const slot of slots) {
    const { prevPresent, currPresent, pm, cm } = resolveFrozenTailSlotPair(
      slot,
      prev,
      curr,
      prevPostMessages,
      currPostMessages,
      prevMatch,
      currMatch
    );
    if (!prevPresent && !currPresent) continue;
    if (prevPresent && !currPresent) return true;
    if (pm && cm && messageFingerprint(pm) !== messageFingerprint(cm)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract hierarchical diff hunks for trailing tail slots whose base versions are frozen in
 * the prefix (e.g., rolling long-term memory summaries or hoisted static cards that later mutate).
 * Uses unique negative `messageIndex = -negOffset` so span dedup & blueprint slot keys never
 * collide with `preChat` indices `0..N`.
 */
export function extractFrozenTailSlotDiffs(
  prevRawMessages,
  currRawMessages,
  frozenTailSlots,
  {
    lorebookHints = [],
    totalPrevChars = 1,
    tailPlan = null,
    prevPostMessages = null,
    currPostMessages = null,
  } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  const denom = Math.max(1, Number(totalPrevChars) || 1);
  const hunks = [];
  let changedChars = 0;

  if (slots.length === 0) {
    return { hunks, changedChars };
  }

  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages).matchesByNegOffset
      : null;

  const ordered = [...slots].sort((a, b) => Number(b?.negOffset || 0) - Number(a?.negOffset || 0));

  for (const slot of ordered) {
    const neg = Number(slot?.negOffset || 0);
    if (neg <= 0) continue;
    const { prevPresent, currPresent, pm, cm } = resolveFrozenTailSlotPair(
      slot,
      prev,
      curr,
      prevPostMessages,
      currPostMessages,
      prevMatch,
      currMatch
    );
    if (!prevPresent && !currPresent) continue;

    // A transient tail card that was frozen at baseline disappeared on this turn: emit a compact
    // removal notice without breaking `#1 system` or mis-comparing adjacent cards.
    if (prevPresent && !currPresent && pm) {
      const removedText = String(pm.content || '');
      if (!removedText.trim()) continue;
      changedChars += Math.min(removedText.length, 400);
      const matchedLorebook = matchLorebookHint(removedText, lorebookHints);
      hunks.push({
        id: `tail_neg${neg}_removed_${hunks.length}`,
        changeKind: 'removed',
        messageIndex: -neg,
        prevMessageIndex: -neg,
        inPreChat: false,
        isFrozenTailSlot: true,
        tailNegOffset: neg,
        tailSlotAction: slot.action || 'freeze_base_and_diff',
        role: pm.role || slot.role || 'system',
        memo: pm.memo || null,
        beforeText: removedText,
        afterText: '',
        contextBefore: '',
        contextAfter: '',
        prefixShare: Math.min(removedText.length, 400) / denom,
        candidates: [],
        hints: {
          enclosingTag: null,
          enclosingHeading: null,
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(pm.role || slot.role)})`,
          stableKeySeed: `tail:${neg}:${pm.role || slot.role || 'system'}:${matchedLorebook || hashText(removedText.slice(0, 64))}`,
        },
      });
      continue;
    }

    if (!pm || !cm) continue;
    if (messageFingerprint(pm) === messageFingerprint(cm)) continue;

    const prevText = String(pm.content || '');
    const currText = String(cm.content || '');
    if (prevText === currText) continue;

    const rawTextHunks = diffTextHunks(prevText, currText);
    const textHunks = coalesceFrozenTailTextHunks(rawTextHunks, currText, 8);
    for (const th of textHunks) {
      const deltaLen = Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const candidates =
        th.changeKind === 'removed'
          ? []
          : th.compactCombined
            ? [
                {
                  level: 'L0_line',
                  start: th.afterStart,
                  end: th.afterEnd,
                  text: String(th.afterText || '').trim(),
                  description: `Compact changed lines only (${String(th.afterText || '').trim().length} chars)`,
                  enclosingTag: null,
                  enclosingHeading: null,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
                forFrozenTailSlot: true,
              });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      const enclosingTag = sectionCand?.enclosingTag || null;
      const enclosingHeading = sectionCand?.enclosingHeading || null;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );

      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `tail_neg${neg}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: -neg,
        prevMessageIndex: -neg,
        inPreChat: false,
        isFrozenTailSlot: true,
        tailNegOffset: neg,
        tailSlotAction: slot.action || 'freeze_base_and_diff',
        bLineStart: th.bLineStart,
        role: cm.role || 'system',
        memo: cm.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / denom,
        candidates,
        hints: {
          enclosingTag,
          enclosingHeading,
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(cm.role)})`,
          stableKeySeed: `tail:${neg}:${cm.role || 'system'}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
  }

  return { hunks, changedChars };
}

/**
 * Losslessly coalesce fragmented line-level hunks inside a single frozen rolling-tail slot
 * (e.g. a 6k-7.5k tok re-ranked memory block emitting 20-30 tiny scattered hunks):
 * - Pass 1: merge adjacent non-removed hunks separated by <= 4 lines when combined span <= 1,800 chars.
 * - Pass 2: if still > `maxHunks` (default 8), pack remaining changes into `maxHunks` ordered
 *   buckets containing ONLY the actual changed lines (`compactCombined: true`) so zero memory
 *   lines are ever lost while preventing 60-hunk Call #2 storms and multi-thousand-token bloat!
 */
function coalesceFrozenTailTextHunks(textHunks, currText, maxHunks = 8) {
  const list = Array.isArray(textHunks) ? textHunks : [];
  if (list.length <= 1) return list;

  // Pass 1: merge nearby non-removed hunks cleanly along original text boundaries
  const merged = [];
  for (const h of list) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.changeKind !== 'removed' &&
      h.changeKind !== 'removed' &&
      Number.isInteger(h.bLineStart) &&
      Number.isInteger(prev.bLineEnd) &&
      h.bLineStart - prev.bLineEnd <= 4 &&
      h.afterEnd - prev.afterStart <= 1800
    ) {
      prev.changeKind = prev.changeKind === 'added' && h.changeKind === 'added' ? 'added' : 'modified';
      prev.beforeText = [prev.beforeText, h.beforeText].filter(Boolean).join('\n');
      prev.afterStart = Math.min(prev.afterStart, h.afterStart);
      prev.afterEnd = Math.max(prev.afterEnd, h.afterEnd);
      prev.afterText = currText.slice(prev.afterStart, prev.afterEnd);
      prev.bLineEnd = Math.max(prev.bLineEnd, h.bLineEnd);
    } else {
      merged.push({ ...h });
    }
  }

  if (merged.length <= maxHunks) return merged;

  // Pass 2: bucket into <= maxHunks lossless compact changed-line groups
  const nonRemoved = merged.filter((h) => h.changeKind !== 'removed' && String(h.afterText || '').trim());
  const removedOnly = merged.filter((h) => h.changeKind === 'removed' && String(h.beforeText || '').trim());

  const out = [];
  const activeBudget = removedOnly.length > 0 ? Math.max(1, maxHunks - 1) : maxHunks;

  if (nonRemoved.length <= activeBudget) {
    out.push(...nonRemoved);
  } else {
    const groupSize = Math.ceil(nonRemoved.length / activeBudget);
    for (let i = 0; i < nonRemoved.length; i += groupSize) {
      const slice = nonRemoved.slice(i, i + groupSize);
      if (slice.length === 1) {
        out.push(slice[0]);
        continue;
      }
      const first = slice[0];
      const last = slice[slice.length - 1];
      out.push({
        changeKind: slice.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
        beforeText: slice.map((s) => s.beforeText).filter(Boolean).join('\n'),
        afterText: slice.map((s) => String(s.afterText || '').trim()).filter(Boolean).join('\n'),
        afterStart: first.afterStart,
        afterEnd: last.afterEnd,
        bLineStart: first.bLineStart,
        bLineEnd: last.bLineEnd,
        compactCombined: true,
      });
    }
  }

  if (removedOnly.length > 0) {
    const firstRem = removedOnly[0];
    const lastRem = removedOnly[removedOnly.length - 1];
    out.push({
      changeKind: 'removed',
      beforeText: removedOnly.map((s) => s.beforeText).filter(Boolean).join('\n'),
      afterText: '',
      afterStart: firstRem.afterStart,
      afterEnd: firstRem.afterStart,
      bLineStart: firstRem.bLineStart,
      bLineEnd: lastRem.bLineEnd,
    });
  }

  return out;
}

function capitalizeRole(role) {
  const s = String(role || 'system');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
