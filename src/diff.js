import { estimateTokens, hashText } from './config.js';
import {
  NON_CHAT_MEMOS,
  cacheStamp,
  hasMultimodal,
  isContinueMessage,
  isJevcacheSyntheticMessage,
  isRemovableMemoryCard,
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
  const effectivePostOverride =
    part.fixedPostCount > 0 ? part.fixedPostCount : postCountOverride;
  const end =
    Number.isInteger(effectivePostOverride) &&
    effectivePostOverride > 0 &&
    list.length - effectivePostOverride >= 1
      ? Math.min(defaultEnd, list.length - effectivePostOverride)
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
  postCountOverride = null,
  chatMeta = null
) {
  if (historyInfo?.hiddenLiveChatIds?.size) return { isFastPath: false, reason: 'prefix_modified' };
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
    chatMeta,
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
  const allBlocks = [];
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
          allBlocks.push({
            tag: open.name,
            tagLower: open.name.toLowerCase(),
            start: open.openStart,
            end: closeEnd,
          });
          break;
        }
      }
    }
  }
  const blocks = [];
  for (const b of allBlocks) {
    if (b.start <= start && b.end >= end) {
      const sectionIndex = allBlocks.filter((x) => x.tagLower === b.tagLower && x.start < b.start).length;
      blocks.push({
        tag: b.tag,
        start: b.start,
        end: b.end,
        sectionIndex,
      });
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
    const m = lines[i].text.match(/^(#{1,4})\s+(.+?)\r?$/);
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
    let effectiveEnd = end;
    while (effectiveEnd > start && (text[effectiveEnd - 1] === '\r' || text[effectiveEnd - 1] === '\n')) {
      effectiveEnd -= 1;
    }
    if (cur.start <= start && secEnd >= effectiveEnd) {
      const sectionIndex = headings
        .slice(0, h)
        .filter((prevH) => prevH.title.toLowerCase() === cur.title.toLowerCase()).length;
      sections.push({
        heading: cur.title,
        level: cur.level,
        start: cur.start,
        end: secEnd,
        sectionIndex,
      });
    }
  }
  // Sort innermost (deepest heading level / smallest span) first
  sections.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return sections;
}

function buildSectionIndex(text) {
  const src = typeof text === 'string' ? text : '';
  const xmlBlocks = [];
  const tagRe = /<(\/?)([A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*)(?:\s[^<>]*)?(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(src)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2];
    const isSelfClose = match[3] === '/';
    if (isSelfClose) continue;
    if (!isClose) {
      stack.push({ name, openStart: match.index });
    } else {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          const open = stack.splice(s, 1)[0];
          const closeEnd = match.index + match[0].length;
          const tagLower = open.name.toLowerCase();
          xmlBlocks.push({
            tag: open.name,
            tagLower,
            start: open.openStart,
            end: closeEnd,
            sectionIndex: 0,
          });
          break;
        }
      }
    }
  }
  xmlBlocks.sort((a, b) => a.start - b.start || b.end - a.end);
  const xmlTagCounts = new Map();
  for (const b of xmlBlocks) {
    const idx = xmlTagCounts.get(b.tagLower) || 0;
    b.sectionIndex = idx;
    xmlTagCounts.set(b.tagLower, idx + 1);
  }

  const lines = [];
  let offset = 0;
  for (const rawLine of src.split('\n')) {
    lines.push({ text: rawLine, start: offset, end: offset + rawLine.length });
    offset += rawLine.length + 1;
  }

  const mdHeadings = [];
  const bracketHeadings = [];
  for (let i = 0; i < lines.length; i++) {
    const md = lines[i].text.match(/^(#{1,4})\s+(.+?)\r?$/);
    if (md) {
      mdHeadings.push({ lineIdx: i, level: md[1].length, title: md[2].trim(), start: lines[i].start });
      continue;
    }
    const br = lines[i].text.match(/^\[([^\[\]\r\n]{1,60})\]\r?$/);
    if (br) {
      bracketHeadings.push({ lineIdx: i, title: br[1].trim(), start: lines[i].start });
    }
  }

  const trimTrailingNewlines = (pos, floor) => {
    let end = pos;
    while (end > floor && (src[end - 1] === '\n' || src[end - 1] === '\r')) end -= 1;
    return end;
  };

  const mdEndPos = new Array(mdHeadings.length).fill(src.length);
  const mdLevelStack = [];
  for (let h = 0; h < mdHeadings.length; h++) {
    const cur = mdHeadings[h];
    while (
      mdLevelStack.length > 0 &&
      mdHeadings[mdLevelStack[mdLevelStack.length - 1]].level >= cur.level
    ) {
      const prevIdx = mdLevelStack.pop();
      mdEndPos[prevIdx] = trimTrailingNewlines(cur.start, mdHeadings[prevIdx].start);
    }
    mdLevelStack.push(h);
  }
  const mdTitleCounts = new Map();
  const mdSections = mdHeadings.map((cur, h) => {
    const titleLower = cur.title.toLowerCase();
    const sectionIndex = mdTitleCounts.get(titleLower) || 0;
    mdTitleCounts.set(titleLower, sectionIndex + 1);
    return {
      heading: cur.title,
      headingLower: titleLower,
      level: cur.level,
      start: cur.start,
      end: mdEndPos[h],
      sectionIndex,
    };
  });

  const mdStarts = mdHeadings.map((h) => h.start);
  let mdCursor = 0;
  const brTitleCounts = new Map();
  const bracketSections = bracketHeadings.map((cur, b) => {
    let secEnd = src.length;
    if (b + 1 < bracketHeadings.length) secEnd = Math.min(secEnd, bracketHeadings[b + 1].start);
    while (mdCursor < mdStarts.length && mdStarts[mdCursor] <= cur.start) {
      mdCursor += 1;
    }
    if (mdCursor < mdStarts.length) {
      secEnd = Math.min(secEnd, mdStarts[mdCursor]);
    }
    secEnd = trimTrailingNewlines(secEnd, cur.start);
    const titleLower = cur.title.toLowerCase();
    const sectionIndex = brTitleCounts.get(titleLower) || 0;
    brTitleCounts.set(titleLower, sectionIndex + 1);
    return {
      heading: cur.title,
      headingLower: titleLower,
      start: cur.start,
      end: secEnd,
      sectionIndex,
    };
  });

  return { src, xmlBlocks, mdSections, bracketSections };
}

function lookupEnclosing(index, start, end) {
  if (!index) return { xml: [], md: [], bracket: [], s: 0, effectiveEnd: 0 };
  const s = Math.max(0, Number.isInteger(start) ? start : 0);
  const rawEnd = Math.max(s, Number.isInteger(end) ? end : s);
  let effectiveEnd = rawEnd;
  while (
    effectiveEnd > s &&
    (index.src[effectiveEnd - 1] === '\r' || index.src[effectiveEnd - 1] === '\n')
  ) {
    effectiveEnd -= 1;
  }
  const bySpanAsc = (a, b) => (a.end - a.start) - (b.end - b.start);
  const xml = index.xmlBlocks.filter((b) => b.start <= s && b.end >= effectiveEnd).sort(bySpanAsc);
  const md = index.mdSections.filter((b) => b.start <= s && b.end >= effectiveEnd).sort(bySpanAsc);
  const bracket = index.bracketSections
    .filter((b) => b.start <= s && b.end >= effectiveEnd)
    .sort(bySpanAsc);
  return { xml, md, bracket, s, effectiveEnd };
}

function lookupSectionKey(index, start, end, options = {}) {
  const { xml, md, bracket, s, effectiveEnd } = lookupEnclosing(index, start, end);
  const xmlList = options?.includeSelfXml
    ? xml
    : xml.filter((b) => b.start < s || b.end > effectiveEnd);
  const parts = [];
  if (xmlList.length > 0) {
    parts.push(`xml:${xmlList.map((x) => `${x.tagLower}#${x.sectionIndex}`).join('/')}`);
  }
  if (md.length > 0) parts.push(`md:${md.map((x) => `h${x.level}:${x.headingLower}#${x.sectionIndex}`).join('/')}`);
  if (bracket.length > 0) parts.push(`br:${bracket.map((x) => `${x.headingLower}#${x.sectionIndex}`).join('/')}`);
  return parts.join('|');
}

function lookupSectionHints(index, start, end, options = {}) {
  const { xml, md, bracket, s, effectiveEnd } = lookupEnclosing(index, start, end);
  const strictXml = xml.filter((b) => b.start < s || b.end > effectiveEnd);
  const xmlHit = options?.includeSelfXml ? xml[0] || null : strictXml[0] || xml[0] || null;
  const mdHit = md[0] || null;
  const brHit = bracket[0] || null;
  const candidates = [];
  if (xmlHit) {
    candidates.push({
      span: xmlHit.end - xmlHit.start,
      rank: 0,
      enclosingTag: xmlHit.tag,
      enclosingHeading: null,
      sectionIndex: xmlHit.sectionIndex,
    });
  }
  if (mdHit) {
    candidates.push({
      span: mdHit.end - mdHit.start,
      rank: 1,
      enclosingTag: null,
      enclosingHeading: mdHit.heading,
      sectionIndex: mdHit.sectionIndex,
    });
  }
  if (brHit) {
    candidates.push({
      span: brHit.end - brHit.start,
      rank: 2,
      enclosingTag: null,
      enclosingHeading: brHit.heading,
      sectionIndex: brHit.sectionIndex,
    });
  }
  if (candidates.length === 0) {
    return { enclosingTag: null, enclosingHeading: null, sectionIndex: 0, span: Infinity };
  }
  candidates.sort((a, b) => a.span - b.span || a.rank - b.rank);
  const winner = candidates[0];
  return {
    enclosingTag: winner.enclosingTag,
    enclosingHeading: winner.enclosingHeading,
    sectionIndex: winner.sectionIndex,
    span: winner.span,
  };
}

function collectAncestorOrigins(index, start, end, ownOrigin, ownSpan) {
  if (!index) return [];
  const { xml, md, bracket } = lookupEnclosing(index, start, end);
  const out = [];
  const seen = new Set(ownOrigin ? [ownOrigin] : []);
  const add = (origin, span) => {
    if (!origin || seen.has(origin)) return;
    if (Number.isFinite(ownSpan) && span <= ownSpan) return;
    seen.add(origin);
    out.push(origin);
  };
  for (const x of xml) add(`<${x.tag}>`, x.end - x.start);
  for (const m of md) add(m.heading, m.end - m.start);
  for (const b of bracket) add(b.heading, b.end - b.start);
  return out;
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
      sectionIndex: b.sectionIndex,
    })),
    ...mdSections.map((s) => ({
      start: s.start,
      end: s.end,
      label: `## ${s.heading}`,
      enclosingTag: null,
      enclosingHeading: s.heading,
      sectionIndex: s.sectionIndex,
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

  // A small edit in a document without blank lines can span the entire document at L1.
  const paraLen = paraB.end - paraB.start;
  const allowParagraph = forFrozenTailSlot
    ? paraLen <= 3200 || paraLen <= deltaLen * 3
    : fullLen <= maxFullMessageCandidateChars || paraLen <= 4000 || paraLen <= deltaLen * 4;
  if (allowParagraph) {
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
      sectionIndex: compactStructural[0].sectionIndex,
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
      sectionIndex: compactStructural[1].sectionIndex,
    });
  }

  const allowFullMessage = fullLen <= maxFullMessageCandidateChars;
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
      sectionIndex: Number.isInteger(c.sectionIndex) ? c.sectionIndex : null,
    };
    const existing = bySpan.get(spanKey);
    if (!existing || (priorityRank[candidate.level] || 0) > (priorityRank[existing.level] || 0)) {
      bySpan.set(spanKey, candidate);
    }
  }

  if (allowFullMessage && bySpan.size === 0) {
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

const MAX_LCS_CELLS = 120_000;

function computeUniqueLineAnchors(aLines, bLines, aStart, aEnd, bStart, bEnd) {
  const aCounts = new Map();
  for (let i = aStart; i < aEnd; i++) {
    const line = aLines[i];
    if (!line.trim()) continue;
    aCounts.set(line, (aCounts.get(line) || 0) + 1);
  }
  const bUniquePos = new Map();
  const bCounts = new Map();
  for (let j = bStart; j < bEnd; j++) {
    const line = bLines[j];
    if (!line.trim()) continue;
    const next = (bCounts.get(line) || 0) + 1;
    bCounts.set(line, next);
    if (next === 1) bUniquePos.set(line, j);
    else bUniquePos.delete(line);
  }

  const pairs = [];
  for (let i = aStart; i < aEnd; i++) {
    const line = aLines[i];
    if (aCounts.get(line) === 1 && bUniquePos.has(line)) {
      pairs.push({ aIdx: i, bIdx: bUniquePos.get(line) });
    }
  }
  if (pairs.length === 0) return [];

  // Longest Increasing Subsequence on bIdx in O(k log k)
  const tails = [];
  const prevIdx = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const val = pairs[i].bIdx;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]].bIdx < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIdx[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const anchors = [];
  let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (cur >= 0) {
    anchors.push(pairs[cur]);
    cur = prevIdx[cur];
  }
  anchors.reverse();
  return anchors;
}

function diffLineRange(
  aLines,
  bLines,
  aOffsets,
  aStrLen,
  bOffsets,
  bStrLen,
  aStart,
  aEnd,
  bStart,
  bEnd,
  depth = 0
) {
  // Trim identical leading and trailing lines within this range
  let sA = aStart;
  let sB = bStart;
  while (sA < aEnd && sB < bEnd && aLines[sA] === bLines[sB]) {
    sA += 1;
    sB += 1;
  }
  let eA = aEnd;
  let eB = bEnd;
  while (eA > sA && eB > sB && aLines[eA - 1] === bLines[eB - 1]) {
    eA -= 1;
    eB -= 1;
  }

  const m = eA - sA;
  const n = eB - sB;
  if (m === 0 && n === 0) return [];

  if (m === 0 || n === 0) {
    const beforeStart =
      m > 0
        ? aOffsets[sA].start
        : sA < aOffsets.length
          ? aOffsets[sA].start
          : aStrLen;
    const beforeEnd = m > 0 ? aOffsets[eA - 1].end : beforeStart;
    const startOff =
      n > 0
        ? bOffsets[sB].start
        : sB < bOffsets.length
          ? bOffsets[sB].start
          : bStrLen;
    const endOff = n > 0 ? bOffsets[eB - 1].end : startOff;
    return [
      {
        changeKind: m === 0 ? 'added' : 'removed',
        beforeText: aLines.slice(sA, eA).join('\n'),
        afterText: bLines.slice(sB, eB).join('\n'),
        beforeStart,
        beforeEnd,
        afterStart: startOff,
        afterEnd: endOff,
        bLineStart: sB,
        bLineEnd: eB,
      },
    ];
  }

  if (m * n > MAX_LCS_CELLS) {
    if (depth < 3) {
      const anchors = computeUniqueLineAnchors(aLines, bLines, sA, eA, sB, eB);
      if (anchors.length > 0) {
        const splitHunks = [];
        let curA = sA;
        let curB = sB;
        for (const anc of anchors) {
          if (anc.aIdx > curA || anc.bIdx > curB) {
            splitHunks.push(
              ...diffLineRange(
                aLines,
                bLines,
                aOffsets,
                aStrLen,
                bOffsets,
                bStrLen,
                curA,
                anc.aIdx,
                curB,
                anc.bIdx,
                depth + 1
              )
            );
          }
          curA = anc.aIdx + 1;
          curB = anc.bIdx + 1;
        }
        if (eA > curA || eB > curB) {
          splitHunks.push(
            ...diffLineRange(
              aLines,
              bLines,
              aOffsets,
              aStrLen,
              bOffsets,
              bStrLen,
              curA,
              eA,
              curB,
              eB,
              depth + 1
            )
          );
        }
        return splitHunks;
      }
    }
    const beforeStart = aOffsets[sA].start;
    const beforeEnd = aOffsets[eA - 1].end;
    const startOff = bOffsets[sB].start;
    const endOff = bOffsets[eB - 1].end;
    return [
      {
        changeKind: 'modified',
        beforeText: aLines.slice(sA, eA).join('\n'),
        afterText: bLines.slice(sB, eB).join('\n'),
        beforeStart,
        beforeEnd,
        afterStart: startOff,
        afterEnd: endOff,
        bLineStart: sB,
        bLineEnd: eB,
      },
    ];
  }

  // Exact DP LCS on aLines[sA..eA) vs bLines[sB..eB)
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (aLines[sA + i] === bLines[sB + j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aLines[sA + i] === bLines[sB + j]) {
      ops.push({ type: 'eq', aIdx: sA + i, bIdx: sB + j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', aIdx: sA + i });
      i += 1;
    } else {
      ops.push({ type: 'ins', bIdx: sB + j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', aIdx: sA + i });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'ins', bIdx: sB + j });
    j += 1;
  }

  // Group consecutive non-eq ops (merging hunks separated by <= 1 blank/eq line to avoid fragmentation)
  const hunks = [];
  let k = 0;
  let aCursor = sA;
  let bCursor = sB;
  while (k < ops.length) {
    if (ops[k].type === 'eq') {
      aCursor = ops[k].aIdx + 1;
      bCursor = ops[k].bIdx + 1;
      k += 1;
      continue;
    }
    const hunkStartACursor = aCursor;
    const hunkStartBCursor = bCursor;
    const delIndices = [];
    const insIndices = [];
    while (k < ops.length) {
      if (ops[k].type === 'del') {
        delIndices.push(ops[k].aIdx);
        aCursor = ops[k].aIdx + 1;
        k += 1;
      } else if (ops[k].type === 'ins') {
        insIndices.push(ops[k].bIdx);
        bCursor = ops[k].bIdx + 1;
        k += 1;
      } else if (
        k + 1 < ops.length &&
        ops[k + 1].type !== 'eq' &&
        !bLines[ops[k].bIdx].trim()
      ) {
        // Bridge single blank line between adjacent changes
        delIndices.push(ops[k].aIdx);
        insIndices.push(ops[k].bIdx);
        aCursor = ops[k].aIdx + 1;
        bCursor = ops[k].bIdx + 1;
        k += 1;
      } else {
        break;
      }
    }

    const aStartLine = delIndices.length > 0 ? delIndices[0] : Math.min(aLines.length, hunkStartACursor);
    const aEndLine = delIndices.length > 0 ? delIndices[delIndices.length - 1] + 1 : aStartLine;
    const beforeStart =
      delIndices.length > 0
        ? aOffsets[aStartLine].start
        : aStartLine < aOffsets.length
          ? aOffsets[aStartLine].start
          : aStrLen;
    const beforeEnd = delIndices.length > 0 ? aOffsets[aEndLine - 1].end : beforeStart;

    const bStartLine = insIndices.length > 0 ? insIndices[0] : Math.min(bLines.length, hunkStartBCursor);
    const bEndLine = insIndices.length > 0 ? insIndices[insIndices.length - 1] + 1 : bStartLine;
    const afterStart =
      insIndices.length > 0
        ? bOffsets[bStartLine].start
        : bStartLine < bOffsets.length
          ? bOffsets[bStartLine].start
          : bStrLen;
    const afterEnd = insIndices.length > 0 ? bOffsets[bEndLine - 1].end : afterStart;

    hunks.push({
      changeKind: delIndices.length === 0 ? 'added' : insIndices.length === 0 ? 'removed' : 'modified',
      beforeText: delIndices.map((idx) => aLines[idx]).join('\n'),
      afterText: insIndices.map((idx) => bLines[idx]).join('\n'),
      beforeStart,
      beforeEnd,
      afterStart,
      afterEnd,
      bLineStart: bStartLine,
      bLineEnd: bEndLine,
    });
  }

  return hunks;
}

/**
 * Compute line-level diff hunks between `beforeText` and `afterText` using exact DP LCS on lines,
 * with leading/trailing trim and Patience-Diff unique-line LIS anchor splitting for large texts.
 */
export function diffTextHunks(beforeText, afterText) {
  const aStr = typeof beforeText === 'string' ? beforeText : '';
  const bStr = typeof afterText === 'string' ? afterText : '';
  if (aStr === bStr) return [];

  const aLines = aStr ? aStr.split('\n') : [];
  const bLines = bStr ? bStr.split('\n') : [];

  const aOffsets = [];
  let aOff = 0;
  for (const l of aLines) {
    aOffsets.push({ start: aOff, end: aOff + l.length });
    aOff += l.length + 1;
  }

  const bOffsets = [];
  let off = 0;
  for (const l of bLines) {
    bOffsets.push({ start: off, end: off + l.length });
    off += l.length + 1;
  }

  const hunks = diffLineRange(
    aLines,
    bLines,
    aOffsets,
    aStr.length,
    bOffsets,
    bStr.length,
    0,
    aLines.length,
    0,
    bLines.length,
    0
  );
  return hunks.flatMap((h) => {
    if (h.afterText.trim()) return [h];
    if (!h.beforeText.trim()) return [];
    return [{
      ...h, changeKind: 'removed', afterText: '', afterEnd: h.afterStart, bLineEnd: h.bLineStart,
    }];
  });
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
function alignPrefixMessages(prevPrefix, currPrefix, anchorLastChat = false) {
  // Keep the old user aligned by memo even if its text and an adjacent card both changed.
  const m = prevPrefix.length - Number(anchorLastChat);
  const n = currPrefix.length - Number(anchorLastChat);

  // Build exact key for LCS alignment: exact fingerprint, or chat memo ID when both share a chat memo.
  const prevFps = prevPrefix.map(messageFingerprint);
  const currFps = currPrefix.map(messageFingerprint);
  const prevMemoCounts = new Map();
  const currMemoCounts = new Map();
  for (let idx = 0; idx < prevPrefix.length; idx++) {
    const memo = prevPrefix[idx]?.memo;
    if (memo) prevMemoCounts.set(memo, (prevMemoCounts.get(memo) || 0) + 1);
  }
  for (let idx = 0; idx < currPrefix.length; idx++) {
    const memo = currPrefix[idx]?.memo;
    if (memo) currMemoCounts.set(memo, (currMemoCounts.get(memo) || 0) + 1);
  }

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
      ((prevPrefix[i]?.memo &&
        prevPrefix[i].memo === currPrefix[j]?.memo &&
        prevPrefix[i].memo !== 'lorebook' &&
        !NON_CHAT_MEMOS.has(prevPrefix[i].memo) &&
        prevMemoCounts.get(prevPrefix[i].memo) === 1 &&
        currMemoCounts.get(currPrefix[j].memo) === 1) ||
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
  if (anchorLastChat) {
    pairs.push({ kind: prevFps[m] === currFps[n] ? 'same' : 'modified', prevIdx: m, currIdx: n });
  }
  return pairs;
}

function hasDistinctLiveChatUuids(pm, cm, chatMessageIds) {
  if (!chatMessageIds || chatMessageIds.size === 0) return false;
  const pMemo = typeof pm?.memo === 'string' && chatMessageIds.has(pm.memo) ? pm.memo : '';
  const cMemo = typeof cm?.memo === 'string' && chatMessageIds.has(cm.memo) ? cm.memo : '';
  if (pMemo && cMemo && pMemo !== cMemo) return true;
  if (pMemo && !cMemo) return true;
  if (!pMemo && cMemo) return true;
  return false;
}

const MIN_ROLLING_CARD_CHARS = 2400;
const MOVING_CARD_MIN_LINES = 6;
const MOVING_CARD_MIN_LEN_RATIO = 0.75;
const MOVING_CARD_MIN_LINE_OVERLAP_PCT = 75;
const MOVING_CARD_MIN_ORDERED_CHAR_SURVIVAL = 0.75;
const MOVING_CARD_MAX_CHANGED_CHAR_RATIO = 0.25;

function splitTrimmedNonEmptyLines(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function lineOverlapPctFromLines(linesA, linesB) {
  const denom = Math.min(linesA.length, linesB.length);
  if (denom <= 0) return 0;
  const counts = new Map();
  for (const line of linesA) counts.set(line, (counts.get(line) || 0) + 1);
  let shared = 0;
  for (const line of linesB) {
    const left = counts.get(line) || 0;
    if (left > 0) {
      shared += 1;
      counts.set(line, left - 1);
    }
  }
  return Math.floor((shared * 100) / denom);
}

function lineOverlapPct(a, b) {
  return lineOverlapPctFromLines(splitTrimmedNonEmptyLines(a), splitTrimmedNonEmptyLines(b));
}

function evaluateMovingCardContinuity(prevText, currText) {
  if (typeof prevText !== 'string' || typeof currText !== 'string') return null;
  const minLen = Math.min(prevText.length, currText.length);
  const maxLen = Math.max(prevText.length, currText.length);
  if (maxLen <= 0 || minLen < maxLen * MOVING_CARD_MIN_LEN_RATIO) return null;

  const linesA = splitTrimmedNonEmptyLines(prevText);
  const linesB = splitTrimmedNonEmptyLines(currText);
  const minLines = Math.min(linesA.length, linesB.length);
  const maxLines = Math.max(linesA.length, linesB.length);
  if (minLines < MOVING_CARD_MIN_LINES || minLines < maxLines * MOVING_CARD_MIN_LEN_RATIO) {
    return null;
  }

  if (lineOverlapPctFromLines(linesA, linesB) < MOVING_CARD_MIN_LINE_OVERLAP_PCT) return null;

  const rawTextHunks = diffTextHunks(prevText, currText);
  let removedChars = 0;
  let addedChars = 0;
  let maxSideChangedChars = 0;
  for (const h of rawTextHunks) {
    const bLen = String(h.beforeText || '').length;
    const aLen = String(h.afterText || '').length;
    removedChars += bLen;
    addedChars += aLen;
    maxSideChangedChars += Math.max(bLen, aLen);
  }
  const prevSurvived = Math.max(0, prevText.length - removedChars);
  const currSurvived = Math.max(0, currText.length - addedChars);
  if (
    prevSurvived < prevText.length * MOVING_CARD_MIN_ORDERED_CHAR_SURVIVAL ||
    currSurvived < currText.length * MOVING_CARD_MIN_ORDERED_CHAR_SURVIVAL ||
    maxSideChangedChars > maxLen * MOVING_CARD_MAX_CHANGED_CHAR_RATIO
  ) {
    return null;
  }

  return { rawTextHunks };
}

// Cards immediately before the active turn can move as new chat arrives.
// Match in order within the two gaps between partitioned chat turns.
function matchMovingCards(prev, curr, foundIdx, chatMessageIds, omitted = 0, missDiag = null, opts = {}) {
  const {
    prevLastHidden = false,
    hasPreservedHidden = false,
    chatIdToIndex = null,
    reconciledLeadingRange = null,
  } = opts;
  const a = prev.part.chatIndices;
  const b = curr.part.chatIndices;
  const hasOmittedTurnBetween = (zone, idxA, idxB) => {
    if (!(chatIdToIndex instanceof Map) || idxA == null || idxB == null) return false;
    const idA = zone.part.rescuedAnchors?.get(idxA) || zone.prefixMessages[idxA]?.memo;
    const idB = zone.part.rescuedAnchors?.get(idxB) || zone.prefixMessages[idxB]?.memo;
    if (typeof idA !== 'string' || typeof idB !== 'string') return false;
    const posA = chatIdToIndex.get(idA);
    const posB = chatIdToIndex.get(idB);
    return Number.isInteger(posA) && Number.isInteger(posB) && posB > posA + 1;
  };
  const gap1Delta = prevLastHidden ? null : -(omitted || 0);
  const pairs = matchCardGap(
    prev, curr, foundIdx, chatMessageIds, gap1Delta,
    (a.at(-2) ?? -1) + 1, prev.part.chatEnd,
    Math.max(foundIdx, b.at(-2) ?? -1) + 1, curr.part.chatEnd,
    missDiag,
    reconciledLeadingRange
  );
  const betweenTurns = (zone, indices, allowAdjacentAssistants = false) => {
    const prevRole = zone.prefixMessages[indices.at(-3)]?.role;
    const replyRole = zone.prefixMessages[indices.at(-2)]?.role;
    return (
      (prevRole === 'user' || (allowAdjacentAssistants && prevRole === 'assistant')) &&
      replyRole === 'assistant'
    );
  };
  const allowPrevAdj = Boolean(
    hasPreservedHidden || hasOmittedTurnBetween(prev, a.at(-3), a.at(-2))
  );
  const allowCurrAdj = Boolean(prevLastHidden && b.at(-3) === foundIdx);
  const gap2Delta = prevLastHidden ? foundIdx - a.at(-2) : -(omitted || 0);
  if (
    b.at(-3) >= foundIdx &&
    betweenTurns(prev, a, allowPrevAdj) &&
    betweenTurns(curr, b, allowCurrAdj)
  ) {
    pairs.push(...matchCardGap(
      prev, curr, foundIdx, chatMessageIds, gap2Delta,
      a.at(-3) + 1, a.at(-2), b.at(-3) + 1, b.at(-2),
      missDiag,
      reconciledLeadingRange
    ));
  }
  return pairs;
}

function matchCardGap(prev, curr, foundIdx, chatMessageIds, stationaryDelta, prevStart, prevEnd, currStart, end, missDiag = null, reconciledLeadingRange = null) {
  // Only treat an index inside the retained overlap (< foundIdx) as stationary.
  const stationary = (i) => {
    if (!Number.isInteger(stationaryDelta)) return null;
    const j = i + stationaryDelta;
    return j >= 0 && j < foundIdx ? curr.prefixMessages[j] : null;
  };
  const lcpLen = (a, b) => {
    const minLen = Math.min(a.length, b.length);
    let i = 0;
    while (i < minLen && a[i] === b[i]) i += 1;
    return i;
  };
  const bumpMaxLcp = (a, b) => {
    const minLen = Math.min(a.length, b.length);
    if (minLen <= 0) return;
    const pct = Math.floor((lcpLen(a, b) * 100) / minLen);
    missDiag.maxLcpPct = missDiag.maxLcpPct === null ? pct : Math.max(missDiag.maxLcpPct, pct);
  };
  const bumpMaxLineOverlap = (a, b) => {
    const pct = lineOverlapPct(a, b);
    missDiag.maxLineOverlapPct =
      missDiag.maxLineOverlapPct === null ? pct : Math.max(missDiag.maxLineOverlapPct, pct);
  };
  const pairs = [];
  const recordMissDiag = (beforeMap, afterMap, skippedStationary, skippedHalfPrefix) => {
    const matchedPrev = new Set(pairs.map((p) => p.prevIdx));
    const matchedCurr = new Set(pairs.map((p) => p.currIdx));
    const pStart = Math.max(prevStart, prev.part.chatStart ?? 0);
    const cStart = Math.max(currStart, curr.part.chatStart ?? 0);
    const eligiblePrev = new Set();
    const eligibleCurr = new Set();
    const collect = (zone, start, limit, matched, eligible, isCurr) => {
      for (let i = start; i < limit; i++) {
        const m = zone.prefixMessages[i];
        if (
          matched.has(i) ||
          typeof m?.content !== 'string' ||
          m.content.length < MIN_ROLLING_CARD_CHARS ||
          chatMessageIds.has(m.memo) ||
          hasMultimodal(m)
        ) continue;
        if (isCurr) {
          missDiag.currLarge += 1;
          missDiag.currLargeTok += estimateTokens(m.content);
        } else {
          missDiag.prevLarge += 1;
        }
        if (m.removable === true && !isRemovableMemoryCard(m)) {
          missDiag.removableBlocked += 1;
          continue;
        }
        eligible.add(i);
      }
    };
    collect(prev, pStart, prevEnd, matchedPrev, eligiblePrev, false);
    collect(curr, cStart, end, matchedCurr, eligibleCurr, true);

    const handledPrev = new Set();
    const handledCurr = new Set();
    // Count colliding head260 keys affecting at least one eligible (i >= start) card; reuse existingMap when present so < start collisions match the loop.
    const markAmbiguous = (zone, eligible, handled, existingMap) => {
      const byHead = new Map();
      for (const i of eligible) {
        const m = zone.prefixMessages[i];
        const key = JSON.stringify([m.role, m.name, m.memo, cacheStamp(m), m.content.slice(0, 260)]);
        let list = byHead.get(key);
        if (!list) {
          list = [];
          byHead.set(key, list);
        }
        list.push(i);
      }
      for (const [key, indices] of byHead) {
        if (existingMap ? existingMap.get(key) === null : indices.length >= 2) {
          missDiag.ambiguousHead += 1;
          for (const i of indices) handled.add(i);
        }
      }
    };
    markAmbiguous(prev, eligiblePrev, handledPrev, beforeMap);
    markAmbiguous(curr, eligibleCurr, handledCurr, afterMap);

    if (skippedStationary) {
      for (const prevIdx of skippedStationary) {
        if (eligiblePrev.has(prevIdx)) {
          missDiag.stationaryCopy += 1;
          handledPrev.add(prevIdx);
        }
      }
    }
    if (skippedHalfPrefix) {
      for (const [prevIdx, currIdx] of skippedHalfPrefix) {
        if (eligiblePrev.has(prevIdx) && eligibleCurr.has(currIdx)) {
          missDiag.halfPrefixFail += 1;
          handledPrev.add(prevIdx);
          handledCurr.add(currIdx);
          bumpMaxLcp(prev.prefixMessages[prevIdx].content, curr.prefixMessages[currIdx].content);
          bumpMaxLineOverlap(prev.prefixMessages[prevIdx].content, curr.prefixMessages[currIdx].content);
        }
      }
    }

    const byUniqueIdentity = (zone, eligible, handled) => {
      const byId = new Map();
      for (const i of eligible) {
        if (handled.has(i)) continue;
        const m = zone.prefixMessages[i];
        const idKey = JSON.stringify([m.role, m.name, m.memo, cacheStamp(m)]);
        byId.set(idKey, byId.has(idKey) ? null : i);
      }
      return byId;
    };
    const prevById = byUniqueIdentity(prev, eligiblePrev, handledPrev);
    const currById = byUniqueIdentity(curr, eligibleCurr, handledCurr);
    for (const [idKey, prevIdx] of prevById) {
      const currIdx = currById.get(idKey);
      if (prevIdx == null || currIdx == null) continue;
      const prevContent = prev.prefixMessages[prevIdx].content;
      const currContent = curr.prefixMessages[currIdx].content;
      if (prevContent.slice(0, 260) === currContent.slice(0, 260)) continue;
      missDiag.headMismatch += 1;
      bumpMaxLcp(prevContent, currContent);
    }
  };
  const skippedStationary = missDiag ? new Set() : null;
  let next = currStart;
  for (let prevIdx = prevStart; prevIdx < prevEnd && next < end; prevIdx++) {
    const prevMsg = prev.prefixMessages[prevIdx];
    const fp = messageFingerprint(prevMsg);
    const stamp = cacheStamp(prevMsg);
    const strictReconciledIdentity = Boolean(
      reconciledLeadingRange &&
        prevIdx >= reconciledLeadingRange.start &&
        prevIdx < reconciledLeadingRange.end
    );
    const matches = (m) =>
      m &&
      !hasDistinctLiveChatUuids(prevMsg, m, chatMessageIds) &&
      messageFingerprint(m) === fp &&
      cacheStamp(m) === stamp &&
      (!strictReconciledIdentity ||
        ((m.name ?? null) === (prevMsg.name ?? null) &&
          (m.memo ?? null) === (prevMsg.memo ?? null)));
    if (matches(stationary(prevIdx))) {
      if (missDiag) skippedStationary.add(prevIdx);
      continue;
    }
    for (let currIdx = next; currIdx < end; currIdx++) {
      const currMsg = curr.prefixMessages[currIdx];
      if (!matches(currMsg)) continue;
      pairs.push({ prevIdx, currIdx, prevMsg, currMsg, shiftedTailOffset: curr.part.chatEnd - currIdx });
      next = currIdx + 1;
      break;
    }
  }

  // Exact matches take priority. Only pair edited cards with a unique prefix in both gaps.
  if (pairs.length === prevEnd - prevStart || pairs.length === end - currStart) {
    if (missDiag) recordMissDiag(null, null, skippedStationary, null);
    return pairs;
  }
  const unmatched = (zone, start, limit, used) => {
    const byPrefix = new Map();
    for (let i = start; i < limit; i++) {
      const m = zone.prefixMessages[i];
      if (
        used.has(i) ||
        typeof m?.content !== 'string' ||
        m.content.length < MIN_ROLLING_CARD_CHARS ||
        chatMessageIds.has(m.memo) ||
        (m.removable === true && !isRemovableMemoryCard(m)) ||
        hasMultimodal(m)
      ) continue;
      const key = JSON.stringify([m.role, m.name, m.memo, cacheStamp(m), m.content.slice(0, 260)]);
      byPrefix.set(key, byPrefix.has(key) ? null : i);
    }
    return byPrefix;
  };
  const before = unmatched(prev, prevStart, prevEnd, new Set(pairs.map((p) => p.prevIdx)));
  const after = unmatched(curr, currStart, end, new Set(pairs.map((p) => p.currIdx)));
  const skippedHalfPrefix = missDiag ? [] : null;
  for (const [key, prevIdx] of before) {
    const currIdx = after.get(key);
    if (prevIdx == null || currIdx == null) continue;
    const prevMsg = prev.prefixMessages[prevIdx];
    const currMsg = curr.prefixMessages[currIdx];
    if (prevMsg.content === currMsg.content) {
      if (missDiag && stationary(prevIdx)?.content === prevMsg.content) {
        skippedStationary.add(prevIdx);
      }
      continue;
    }
    if (stationary(prevIdx)?.content === prevMsg.content) {
      if (missDiag) skippedStationary.add(prevIdx);
      continue;
    }
    // A shared template header alone is insufficient unless ordered content continuity is strong.
    const half = Math.floor(Math.min(prevMsg.content.length, currMsg.content.length) / 2);
    let precomputedRawHunks = null;
    let viaContinuityFallback = false;
    if (!currMsg.content.startsWith(prevMsg.content.slice(0, half))) {
      const continuity = evaluateMovingCardContinuity(prevMsg.content, currMsg.content);
      if (!continuity) {
        if (missDiag) skippedHalfPrefix.push([prevIdx, currIdx]);
        continue;
      }
      precomputedRawHunks = continuity.rawTextHunks;
      viaContinuityFallback = true;
    }
    pairs.push({
      prevIdx,
      currIdx,
      prevMsg,
      currMsg,
      shiftedTailOffset: curr.part.chatEnd - currIdx,
      ...(precomputedRawHunks ? { precomputedRawHunks, viaContinuityFallback } : {}),
    });
  }
  if (reconciledLeadingRange && reconciledLeadingRange.end > reconciledLeadingRange.start) {
    const rStart = Math.max(prevStart, reconciledLeadingRange.start);
    const rEnd = Math.min(prevEnd, reconciledLeadingRange.end);
    if (rEnd > rStart) {
      const usedPrev = new Set(pairs.map((p) => p.prevIdx));
      const usedCurr = new Set(pairs.map((p) => p.currIdx));
      const eligibleCard = (m) =>
        Boolean(
          m &&
            typeof m.content === 'string' &&
            m.content.length >= MIN_ROLLING_CARD_CHARS &&
            !chatMessageIds.has(m.memo) &&
            !(m.removable === true && !isRemovableMemoryCard(m)) &&
            !hasMultimodal(m)
        );
      const prevCandidates = [];
      for (let prevIdx = rStart; prevIdx < rEnd; prevIdx++) {
        if (usedPrev.has(prevIdx)) continue;
        const pm = prev.prefixMessages[prevIdx];
        if (!eligibleCard(pm)) continue;
        if (stationary(prevIdx)?.content === pm.content) continue;
        prevCandidates.push(prevIdx);
      }
      const currCandidates = [];
      for (let currIdx = currStart; currIdx < end; currIdx++) {
        if (usedCurr.has(currIdx)) continue;
        const cm = curr.prefixMessages[currIdx];
        if (!eligibleCard(cm)) continue;
        currCandidates.push(currIdx);
      }
      const matchesByPrev = new Map();
      const prevHitsByCurr = new Map();
      for (const prevIdx of prevCandidates) {
        const pm = prev.prefixMessages[prevIdx];
        const pStamp = cacheStamp(pm);
        const hits = [];
        for (const currIdx of currCandidates) {
          const cm = curr.prefixMessages[currIdx];
          if (
            cm.role !== pm.role ||
            (cm.name ?? null) !== (pm.name ?? null) ||
            (cm.memo ?? null) !== (pm.memo ?? null) ||
            cacheStamp(cm) !== pStamp ||
            hasDistinctLiveChatUuids(pm, cm, chatMessageIds)
          ) {
            continue;
          }
          const continuity = evaluateMovingCardContinuity(pm.content, cm.content);
          if (!continuity) continue;
          hits.push({ currIdx, cm, continuity });
          prevHitsByCurr.set(currIdx, (prevHitsByCurr.get(currIdx) || 0) + 1);
        }
        if (hits.length === 1) matchesByPrev.set(prevIdx, hits[0]);
      }
      for (const [prevIdx, hit] of matchesByPrev.entries()) {
        if (prevHitsByCurr.get(hit.currIdx) !== 1) continue;
        pairs.push({
          prevIdx,
          currIdx: hit.currIdx,
          prevMsg: prev.prefixMessages[prevIdx],
          currMsg: hit.cm,
          shiftedTailOffset: curr.part.chatEnd - hit.currIdx,
          precomputedRawHunks: hit.continuity.rawTextHunks,
          viaContinuityFallback: true,
        });
      }
    }
  }
  if (missDiag) recordMissDiag(before, after, skippedStationary, skippedHalfPrefix);
  return pairs;
}

function detectPreChatCardsMovedToChat({
  alignments,
  prevCompareEntries,
  currCompareEntries,
  newTailEntries,
  prevZone,
  currZone,
  chatMessageIds,
}) {
  if (
    currZone.part.chatIndices.length <= prevZone.part.chatIndices.length ||
    prevZone.preChatMessages.length === 0 ||
    prevZone.part.chatIndices.length === 0 ||
    newTailEntries.length === 0
  ) {
    return null;
  }

  const prevChatIdxSet = new Set(prevZone.part.chatIndices);
  const currChatIdxSet = new Set(currZone.part.chatIndices);
  const isMovableCard = (msg, origIdx, part, chatIdxSet) =>
    Boolean(
      msg &&
        typeof msg.content === 'string' &&
        msg.content.trim().length > 0 &&
        !chatIdxSet.has(origIdx) &&
        !part.rescuedAnchors?.has(origIdx) &&
        !(typeof msg.memo === 'string' && chatMessageIds?.has(msg.memo)) &&
        !hasMultimodal(msg) &&
        !cacheStamp(msg) &&
        !isJevcacheSyntheticMessage(msg) &&
        !isContinueMessage(msg)
    );
  const cardKey = (msg) =>
    `${msg.role || ''}\0${msg.name || ''}\0${msg.memo || ''}\0${messageFingerprint(msg)}`;

  const removedPreCards = [];
  for (const pair of alignments) {
    if (pair.kind !== 'removed' && pair.kind !== 'modified') continue;
    const entry = prevCompareEntries[pair.prevIdx];
    if (!entry || entry.origIdx >= prevZone.preChatMessages.length) continue;
    if (isMovableCard(entry.msg, entry.origIdx, prevZone.part, prevChatIdxSet)) {
      removedPreCards.push(entry);
    }
  }
  if (removedPreCards.length === 0) return null;

  const tailNonChatCards = newTailEntries.filter((entry) =>
    isMovableCard(entry.msg, entry.origIdx, currZone.part, currChatIdxSet)
  );
  if (tailNonChatCards.length === 0) return null;

  const currOverlapKeys = new Set(currCompareEntries.map((e) => cardKey(e.msg)));
  const removedByKey = new Map();
  for (const entry of removedPreCards) {
    const k = cardKey(entry.msg);
    let list = removedByKey.get(k);
    if (!list) {
      list = [];
      removedByKey.set(k, list);
    }
    list.push(entry);
  }
  const tailByKey = new Map();
  for (const entry of tailNonChatCards) {
    const k = cardKey(entry.msg);
    let list = tailByKey.get(k);
    if (!list) {
      list = [];
      tailByKey.set(k, list);
    }
    list.push(entry);
  }

  let matchedCount = 0;
  let matchedTokens = 0;
  for (const [k, remList] of removedByKey.entries()) {
    if (currOverlapKeys.has(k)) continue;
    const tailList = tailByKey.get(k);
    if (!tailList || tailList.length !== remList.length) continue;
    let exact = true;
    for (let i = 0; i < remList.length; i++) {
      if (
        remList[i].msg.content !== tailList[i].msg.content ||
        remList[i].msg.role !== tailList[i].msg.role
      ) {
        exact = false;
        break;
      }
    }
    if (!exact) continue;
    matchedCount += remList.length;
    matchedTokens += remList.reduce((sum, e) => sum + estimateTokens(e.msg.content), 0);
  }

  if ((matchedCount >= 2 && matchedTokens >= 150) || (matchedCount >= 1 && matchedTokens >= 400)) {
    return { count: matchedCount, tokens: matchedTokens };
  }
  return null;
}

function pairMovedInteriorCards(alignments, prev, curr, prevPart, currPart, chatMessageIds) {
  const prevChats = new Set(prevPart.chatIndices);
  const currChats = new Set(currPart.chatIndices);
  const unmatched = new Map();
  let gap = 0;
  for (const pair of alignments) {
    if (pair.kind === 'removed') unmatched.set(prev[pair.prevIdx], { pair, gap });
    else if (pair.kind === 'added') unmatched.set(curr[pair.currIdx], { pair, gap });
    else if (prevChats.has(prev[pair.prevIdx].origIdx) && currChats.has(curr[pair.currIdx].origIdx)) {
      gap += 1;
    }
  }

  // Aligned copies can veto an ambiguous key, but only unmatched entries can move.
  const cards = (entries, part, chats) => new Set(entries.filter(({ origIdx: i, msg: m }) =>
    i > part.chatStart && i < part.chatEnd && !chats.has(i) && !part.rescuedAnchors.has(i) &&
    m && !chatMessageIds.has(m.memo) && !hasMultimodal(m) && !cacheStamp(m) &&
    !isJevcacheSyntheticMessage(m) && !isContinueMessage(m) &&
    (m.removable !== true || isRemovableMemoryCard(m))
  ));
  const before = cards(prev, prevPart, prevChats);
  const after = cards(curr, currPart, currChats);
  const unique = (entries, edited) => {
    const byKey = new Map();
    for (const entry of entries) {
      const m = entry.msg;
      if (edited && (typeof m.content !== 'string' || m.content.length < MIN_ROLLING_CARD_CHARS)) continue;
      const key = edited ? m.content.slice(0, 260) : messageFingerprint(m);
      byKey.set(key, byKey.has(key) ? null : entry);
    }
    return byKey;
  };

  const match = (edited) => {
    const targets = unique(after, edited);
    let count = 0;
    for (const [key, a] of unique(before, edited)) {
      const b = targets.get(key);
      const removed = unmatched.get(a);
      const added = unmatched.get(b);
      if (!removed || !added || removed.gap === added.gap) continue;
      const distance = Math.abs((b.origIdx - currPart.chatStart) - (a.origIdx - prevPart.chatStart));
      if (distance < 1 || distance > 8) continue;
      const p = a.msg;
      const c = b.msg;
      if (p.role !== c.role || p.name !== c.name || p.memo !== c.memo) continue;
      if (edited) {
        const half = Math.ceil(Math.min(p.content.length, c.content.length) / 2);
        if (p.content === c.content || !c.content.startsWith(p.content.slice(0, half))) continue;
      }
      added.pair.kind = edited ? 'modified' : 'same';
      added.pair.prevIdx = removed.pair.prevIdx;
      alignments.splice(alignments.indexOf(removed.pair), 1);
      before.delete(a);
      after.delete(b);
      count += 1;
    }
    return count;
  };
  const interiorMovedExact = match(false);
  const interiorMovedEdited = match(true);
  return { interiorMovedExact, interiorMovedEdited };
}

/**
 * Detect when new chat turn messages (`delta = 1..6`) were inserted immediately BEFORE a
 * trailing block of shifted non-chat/memory cards inside `prefixMessages` (e.g. when a `[Memory]`
 * card carries `removable: true` and sits after 2-3 Depth cards right ahead of `postMessages`).
 *
 * Returns `{ insertStart, insertEnd, tailLen, exactMatches }` or `null` when normal append-only
 * alignment applies.
 */
export function detectInsertedSliceBeforeShiftedTail(prevPrefix, currPrefix, chatMessageIds = null) {
  const prev = Array.isArray(prevPrefix) ? prevPrefix : [];
  const curr = Array.isArray(currPrefix) ? currPrefix : [];
  const m = prev.length;
  const n = curr.length;
  const delta = n - m;
  if (delta < 1 || delta > 6 || m < 6) return null;

  // If the final message of prev stayed put at the exact same unshifted index in curr,
  // new turns were appended cleanly at the end — never a shifted interior insertion.
  if (messageFingerprint(prev[m - 1]) === messageFingerprint(curr[m - 1])) {
    return null;
  }

  const maxTail = Math.min(8, m - 2);
  for (let tailLen = maxTail; tailLen >= 2; tailLen--) {
    const start = m - tailLen;
    const pmStart = prev[start];
    const cmShiftedStart = curr[start + delta];
    if (!pmStart || !cmShiftedStart) continue;
    if (hasDistinctLiveChatUuids(pmStart, cmShiftedStart, chatMessageIds)) continue;

    const startPrevFp = messageFingerprint(pmStart);
    if (startPrevFp !== messageFingerprint(cmShiftedStart)) continue;
    if (curr[start] && startPrevFp === messageFingerprint(curr[start])) continue;

    let valid = true;
    let exactMatches = 0;
    let unshiftedMatches = 0;
    let totalExactChars = 0;
    let hasSystem = false;

    for (let k = 0; k < tailLen; k++) {
      const pm = prev[start + k];
      const cm = curr[start + delta + k];
      if (!pm || !cm || pm.role !== cm.role) {
        valid = false;
        break;
      }
      if (hasDistinctLiveChatUuids(pm, cm, chatMessageIds)) {
        valid = false;
        break;
      }
      const pmFp = messageFingerprint(pm);
      const cmFp = messageFingerprint(cm);
      if (curr[start + k] && pmFp === messageFingerprint(curr[start + k])) {
        unshiftedMatches += 1;
      }
      if (pmFp === cmFp) {
        exactMatches += 1;
        totalExactChars += String(pm.content || '').trim().length;
        if (pm.role === 'system') hasSystem = true;
      }
    }

    if (
      valid &&
      unshiftedMatches === 0 &&
      exactMatches >= 2 &&
      exactMatches >= Math.ceil(tailLen * 0.5) &&
      (hasSystem || totalExactChars >= 80)
    ) {
      return {
        insertStart: start,
        insertEnd: start + delta,
        tailLen,
        exactMatches,
      };
    }
  }

  return null;
}

const MUTABLE_STATUS_LINE_RE =
  /(?:^|\n)\s*(?:[-*•]\s*)?(?:Current\s+[\w\s]+Status|Status|State|HP|MP|SP|Mood|Location|Date|Time|Day|Turn)\s*[:=]|Lv\.\s*\d+\s*\(\s*\d+\s*\/\s*\d+\s*\)/i;

// Token-based thresholds (CJK/Korean-aware): ~18 tok ≈ 28-32 Korean chars / ~70 English chars;
// ~45 tok ≈ 75-85 Korean chars / ~175 English chars (while guarding mutable status lines).
const MIN_REORDER_BLOCK_TOKENS = 18;
const MIN_BASELINE_REF_BLOCK_TOKENS = 45;

function splitParagraphsPreserveTrim(text) {
  return String(text || '')
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Filter order-invariant re-ranked RAG/memory chunks and verbatim baseline re-activations out of
 * raw line-diff hunks for a frozen rolling memory slot:
 * 1. Any paragraph (>= 18 tok) or line (>= 18 tok) appearing verbatim in BOTH deleted
 *    (`beforeText`) and inserted (`afterText`) hunks of the same slot is a pure reorder (zero
 *    factual change, zero status-revert risk) -> strip 1-for-1.
 * 2. When `suppressRemovedFragments` is true (still-present `freeze_base_and_diff` slot), skip
 *    pure `removed`-only line fragments so generic "disabled" stubs never mislead the LLM.
 * 3. When `baseText` (the slot's frozen `#1 system` baseline) is provided, any surviving
 *    >= 45-tok non-status narrative block verbatim in `baseText` is emitted as a compact
 *    `baselineRef` pointer instead of re-sending hundreds of duplicate tokens.
 */
export function filterReorderedFrozenTailHunks(
  rawHunks,
  currText,
  {
    baseText = '',
    slotNeg = 0,
    suppressRemovedFragments = false,
    prevText = '',
    preserveCrossSectionMoves = false,
    prevSecIndex = null,
    currSecIndex = null,
  } = {}
) {
  const list = Array.isArray(rawHunks) ? rawHunks : [];
  if (list.length === 0) {
    return {
      hunks: [],
      baselineRefs: [],
      reorderedSavedChars: 0,
      reorderedSavedTokens: 0,
      baselineRefSavedChars: 0,
      baselineRefSavedTokens: 0,
      removedFragmentChars: 0,
    };
  }

  const sectionAware = Boolean(
    preserveCrossSectionMoves && typeof prevText === 'string' && prevText.length > 0
  );
  const resolvedPrevSecIndex = sectionAware ? prevSecIndex || buildSectionIndex(prevText) : null;
  const resolvedCurrSecIndex = sectionAware ? currSecIndex || buildSectionIndex(currText) : null;
  const resolveBlockSecKey = (doc, secIndex, hStart, hEnd, block) => {
    if (!sectionAware || !secIndex || !block) return '';
    const text = String(doc || '');
    const start = Math.max(0, Number.isInteger(hStart) ? hStart : 0);
    const end = Math.max(start, Number.isInteger(hEnd) ? hEnd : text.length);
    const localIdx = text.slice(start, end).indexOf(block);
    if (localIdx >= 0) {
      return lookupSectionKey(secIndex, start + localIdx, start + localIdx + block.length);
    }
    const fallbackIdx = text.indexOf(block);
    if (fallbackIdx >= 0 && text.indexOf(block, fallbackIdx + 1) < 0) {
      return lookupSectionKey(secIndex, fallbackIdx, fallbackIdx + block.length);
    }
    return lookupSectionKey(secIndex, start, end);
  };
  const scopedKey = (secKey, text) => (secKey ? `${secKey}\0${text}` : text);

  // Pass 1: Build multiset of deleted paragraphs & long lines from `beforeText`
  const delParaCounts = new Map();
  const delLineCounts = new Map();
  for (const h of list) {
    const before = String(h?.beforeText || '');
    if (!before) continue;
    for (const para of splitParagraphsPreserveTrim(before)) {
      if (estimateTokens(para) >= MIN_REORDER_BLOCK_TOKENS) {
        const key = scopedKey(
          resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, para),
          para
        );
        delParaCounts.set(key, (delParaCounts.get(key) || 0) + 1);
      }
    }
    for (const rawLine of before.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        const key = scopedKey(
          resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, line),
          line
        );
        delLineCounts.set(key, (delLineCounts.get(key) || 0) + 1);
      }
    }
  }

  // Build baseline verbatim lookup sets (>= 55-tok non-status narrative chunks in `#1 system`)
  const baseLongParas = new Set();
  const baseLongLines = new Set();
  if (typeof baseText === 'string' && estimateTokens(baseText) >= MIN_BASELINE_REF_BLOCK_TOKENS) {
    for (const para of splitParagraphsPreserveTrim(baseText)) {
      if (estimateTokens(para) >= MIN_BASELINE_REF_BLOCK_TOKENS && !MUTABLE_STATUS_LINE_RE.test(para)) {
        baseLongParas.add(para);
      }
    }
    for (const rawLine of baseText.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_BASELINE_REF_BLOCK_TOKENS && !MUTABLE_STATUS_LINE_RE.test(line)) {
        baseLongLines.add(line);
      }
    }
  }

  const filtered = [];
  const baselineRefs = [];
  const seenBaselineHashes = new Set();
  const consumedParaCounts = new Map();
  const consumedLineCounts = new Map();
  let reorderedSavedChars = 0;
  let reorderedSavedTokens = 0;
  let baselineRefSavedChars = 0;
  let baselineRefSavedTokens = 0;
  let removedFragmentChars = 0;

  const consumeParaFromDel = (secKey, para) => {
    const key = scopedKey(secKey, para);
    const c = delParaCounts.get(key) || 0;
    if (c <= 0) return false;
    delParaCounts.set(key, c - 1);
    consumedParaCounts.set(key, (consumedParaCounts.get(key) || 0) + 1);
    for (const rawLine of para.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        const lineKey = scopedKey(secKey, line);
        const lc = delLineCounts.get(lineKey) || 0;
        if (lc > 0) delLineCounts.set(lineKey, lc - 1);
      }
    }
    return true;
  };

  const stripConsumedBeforeText = (h) => {
    const beforeStr = String(h?.beforeText || '');
    if (!beforeStr) return { text: '', stripped: false };
    const paras = splitParagraphsPreserveTrim(beforeStr);
    const keptParas = [];
    let stripped = false;
    for (const para of paras) {
      const paraTok = estimateTokens(para);
      const paraKey = scopedKey(
        resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, para),
        para
      );
      if (paraTok >= MIN_REORDER_BLOCK_TOKENS && (consumedParaCounts.get(paraKey) || 0) > 0) {
        consumedParaCounts.set(paraKey, consumedParaCounts.get(paraKey) - 1);
        stripped = true;
        continue;
      }
      const lines = para.split('\n');
      const keptLines = [];
      let strippedLineInPara = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const lineTok = estimateTokens(line);
        const lineKey = scopedKey(
          resolveBlockSecKey(prevText, resolvedPrevSecIndex, h.beforeStart, h.beforeEnd, line),
          line
        );
        if (lineTok >= MIN_REORDER_BLOCK_TOKENS && (consumedLineCounts.get(lineKey) || 0) > 0) {
          consumedLineCounts.set(lineKey, consumedLineCounts.get(lineKey) - 1);
          strippedLineInPara = true;
          stripped = true;
          continue;
        }
        keptLines.push(rawLine);
      }
      if (strippedLineInPara) {
        const joined = keptLines.join('\n').trim();
        if (joined) keptParas.push(joined);
      } else {
        keptParas.push(para);
      }
    }
    if (!stripped) return { text: beforeStr, stripped: false };
    return { text: keptParas.join('\n\n').trim(), stripped: true };
  };

  const recordBaselineRef = (block) => {
    const h = hashText(block);
    const tok = estimateTokens(block);
    if (!seenBaselineHashes.has(h)) {
      seenBaselineHashes.add(h);
      baselineRefs.push({
        slotNeg,
        hash: h,
        snippet: block.replace(/\s+/g, ' ').slice(0, 76),
        chars: block.length,
        tokens: tok,
      });
    }
    baselineRefSavedChars += block.length;
    baselineRefSavedTokens += tok;
  };

  // Pass 2a: Reserve whole-paragraph matches across all `afterText` hunks first so
  // line-level matching in Pass 2b cannot decrement `delLineCounts` and leave the
  // enclosing paragraph in `delParaCounts` for a second cancellation.
  const stagedInputs = list.map((h) => {
    if (h.changeKind === 'removed') {
      return { h, after: '', paras: null, matched: null, strippedAny: false };
    }
    const after = String(h.afterText || '');
    if (!after.trim()) {
      return { h, after: '', paras: null, matched: null, strippedAny: false };
    }
    const paras = splitParagraphsPreserveTrim(after);
    const matched = new Array(paras.length).fill(false);
    let strippedAny = false;
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      const para = paras[pIdx];
      const paraTok = estimateTokens(para);
      const secKey = resolveBlockSecKey(currText, resolvedCurrSecIndex, h.afterStart, h.afterEnd, para);
      if (paraTok >= MIN_REORDER_BLOCK_TOKENS && consumeParaFromDel(secKey, para)) {
        reorderedSavedChars += para.length;
        reorderedSavedTokens += paraTok;
        matched[pIdx] = true;
        strippedAny = true;
        continue;
      }
      if (paraTok >= MIN_BASELINE_REF_BLOCK_TOKENS && baseLongParas.has(para)) {
        recordBaselineRef(para);
        matched[pIdx] = true;
        strippedAny = true;
      }
    }
    return { h, after, paras, matched, strippedAny };
  });

  // Pass 2b: Match remaining unmatched paragraphs at individual-line granularity,
  // preserving original paragraph order when reconstructing `nextAfter`.
  const staged = [];
  for (const entry of stagedInputs) {
    const { h, after, paras, matched } = entry;
    let strippedAny = entry.strippedAny;
    if (!paras) {
      staged.push({ h, nextAfter: '', strippedAfter: false });
      continue;
    }

    const keptParas = [];
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      if (matched[pIdx]) continue;
      const para = paras[pIdx];
      const lines = para.split('\n');
      const keptLines = [];
      let strippedLineInPara = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const lineTok = estimateTokens(line);
        const lineKey = scopedKey(
          resolveBlockSecKey(currText, resolvedCurrSecIndex, h.afterStart, h.afterEnd, line),
          line
        );
        if (lineTok >= MIN_REORDER_BLOCK_TOKENS && (delLineCounts.get(lineKey) || 0) > 0) {
          delLineCounts.set(lineKey, delLineCounts.get(lineKey) - 1);
          consumedLineCounts.set(lineKey, (consumedLineCounts.get(lineKey) || 0) + 1);
          reorderedSavedChars += line.length;
          reorderedSavedTokens += lineTok;
          strippedLineInPara = true;
          strippedAny = true;
          continue;
        }
        if (lineTok >= MIN_BASELINE_REF_BLOCK_TOKENS && baseLongLines.has(line)) {
          recordBaselineRef(line);
          strippedLineInPara = true;
          strippedAny = true;
          continue;
        }
        keptLines.push(rawLine);
      }

      if (strippedLineInPara) {
        const joined = keptLines.join('\n').trim();
        if (joined) keptParas.push(joined);
      } else {
        keptParas.push(para);
      }
    }

    staged.push({
      h,
      nextAfter: strippedAny ? keptParas.join('\n\n').trim() : after,
      strippedAfter: strippedAny,
    });
  }

  // Pass 3: Bilaterally strip matched reorder blocks from `beforeText` while preserving
  // genuine deletions (never truncating `beforeText` to `nextAfter.length`).
  for (const { h, nextAfter, strippedAfter } of staged) {
    if (h.changeKind === 'removed') {
      const { text: nextBefore } = stripConsumedBeforeText(h);
      if (!nextBefore) continue;
      if (suppressRemovedFragments) {
        removedFragmentChars += nextBefore.length;
        continue;
      }
      filtered.push({ ...h, beforeText: nextBefore });
      continue;
    }

    const beforeRes =
      h.changeKind === 'added'
        ? { text: '', stripped: false }
        : stripConsumedBeforeText(h);
    const nextBefore = beforeRes.text;

    if (!nextAfter) {
      if (!nextBefore) continue;
      if (suppressRemovedFragments) {
        removedFragmentChars += nextBefore.length;
        continue;
      }
      filtered.push({
        ...h,
        changeKind: 'removed',
        beforeText: nextBefore,
        afterText: '',
        afterEnd: h.afterStart,
        bLineEnd: h.bLineStart,
      });
      continue;
    }

    if (!strippedAfter && !beforeRes.stripped) {
      filtered.push(h);
      continue;
    }

    filtered.push({
      ...h,
      changeKind: !nextBefore ? 'added' : h.changeKind,
      afterText: nextAfter,
      beforeText: nextBefore,
      compactCombined: strippedAfter,
    });
  }

  return {
    hunks: filtered,
    baselineRefs,
    reorderedSavedChars,
    reorderedSavedTokens,
    baselineRefSavedChars,
    baselineRefSavedTokens,
    removedFragmentChars,
  };
}

export function resolveGrowingMarkerShiftBoundary(
  prevRawMessages,
  currRawMessages,
  prevZone,
  currZone,
  prevHistoryStartIdx = null,
  chatMeta = null
) {
  const prevPrefixEnd = prevZone?.prefixMessages?.length || 0;
  const prevLastIdx = prevZone?.part?.chatEnd ?? -1;
  if (prevLastIdx < 0 || prevLastIdx !== prevPrefixEnd - 1) return null;

  const currChatStart = currZone?.part?.chatStart ?? -1;
  if (currChatStart <= 0 || currChatStart > (currZone?.prefixMessages?.length || 0)) return null;

  let histStart =
    Number.isInteger(prevHistoryStartIdx) &&
    prevHistoryStartIdx >= 0 &&
    prevHistoryStartIdx <= prevLastIdx
      ? prevHistoryStartIdx
      : (prevZone?.part?.chatStart ?? -1);
  if (histStart < 0 || histStart > prevLastIdx) return null;
  if (prevHistoryStartIdx == null) {
    const storeTurnFps =
      chatMeta?.storeTurnFingerprints instanceof Set && chatMeta.storeTurnFingerprints.size > 0
        ? chatMeta.storeTurnFingerprints
        : null;
    const storeContentHashes =
      !storeTurnFps && chatMeta?.chatIdToHash instanceof Map && chatMeta.chatIdToHash.size > 0
        ? new Set(chatMeta.chatIdToHash.values())
        : null;
    const isHistoricalDialogueMsg = (m) => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
      if (isJevcacheSyntheticMessage(m) || isRemovableMemoryCard(m)) return false;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) return false;
      const memo = typeof m.memo === 'string' ? m.memo.trim() : '';
      if (memo && (NON_CHAT_MEMOS.has(memo) || memo === 'lorebook')) return false;
      if (storeTurnFps) {
        return storeTurnFps.has(`${m.role}\0${String(m.content || '').trim()}`);
      }
      if (storeContentHashes) {
        const raw = typeof m.content === 'string' ? m.content : '';
        return storeContentHashes.has(hashText(raw)) || storeContentHashes.has(hashText(raw.trim()));
      }
      return true;
    };
    while (histStart > 0 && isHistoricalDialogueMsg(prevRawMessages[histStart - 1])) {
      histStart -= 1;
    }
  }

  if (currChatStart > prevLastIdx) {
    let exactZeroShift = true;
    for (let i = 0; i <= prevLastIdx; i++) {
      if (messageFingerprint(prevRawMessages[i]) !== messageFingerprint(currRawMessages[i])) {
        exactZeroShift = false;
        break;
      }
    }
    if (exactZeroShift) {
      return {
        matchedLastIdx: prevLastIdx,
        shift: 0,
        prevHistoryStart: histStart,
        currHistoryStart: histStart,
      };
    }
  }

  const prevSeqFps = [];
  for (let i = histStart; i <= prevLastIdx; i++) {
    prevSeqFps.push(messageFingerprint(prevRawMessages[i]));
  }
  const seqLen = prevSeqFps.length;
  if (seqLen <= 0 || seqLen > currChatStart) return null;

  const matches = [];
  for (let c = seqLen - 1; c < currChatStart; c++) {
    let ok = true;
    for (let k = 0; k < seqLen; k++) {
      if (messageFingerprint(currRawMessages[c - seqLen + 1 + k]) !== prevSeqFps[k]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(c);
  }
  if (matches.length !== 1) return null;

  const matchedLastIdx = matches[0];
  if (seqLen === 1 && prevLastIdx > 0) {
    const prevBeforeFp = messageFingerprint(prevRawMessages[prevLastIdx - 1]);
    const precedesMatch =
      matchedLastIdx > 0 && messageFingerprint(currRawMessages[matchedLastIdx - 1]) === prevBeforeFp;
    if (!precedesMatch) {
      for (let j = matchedLastIdx + 1; j < currChatStart; j++) {
        if (messageFingerprint(currRawMessages[j]) === prevBeforeFp) return null;
      }
    }
  }
  const shift = matchedLastIdx - prevLastIdx;
  return {
    matchedLastIdx,
    shift,
    prevHistoryStart: histStart,
    currHistoryStart: histStart + shift,
  };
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
  const reconciledLeadingRange =
    options.reconciledLeadingRange &&
    Number.isInteger(options.reconciledLeadingRange.start) &&
    Number.isInteger(options.reconciledLeadingRange.end) &&
    options.reconciledLeadingRange.end > options.reconciledLeadingRange.start
      ? options.reconciledLeadingRange
      : null;
  const reconciledInteriorFpSet =
    Array.isArray(options.reconciledInteriorFps) && options.reconciledInteriorFps.length > 0
      ? new Set(options.reconciledInteriorFps.filter(Boolean))
      : null;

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
    options.chatMeta,
    postCountOverride
  );

  let currOverlapPrefix;
  let newTailMessages;
  let newTailEntries = [];
  let prevCompareEntries;
  let currCompareEntries;
  let shiftedTailPairs = [];
  let shiftedTailInPrefix = 0;
  let anchorLastChat = false;
  let anchoredPrevLastChat = false;
  let hasShiftedInsert = false;
  let canPairInterior = false;
  const missDiag = options.debugLogging === true
    ? {
        prevLarge: 0,
        currLarge: 0,
        currLargeTok: 0,
        removableBlocked: 0,
        ambiguousHead: 0,
        stationaryCopy: 0,
        halfPrefixFail: 0,
        headMismatch: 0,
        maxLcpPct: null,
        maxLineOverlapPct: null,
      }
    : null;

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
    const growingShiftPrevLastIdx =
      !isSlidingWindow &&
      Number.isInteger(options.growingShiftPrevLastIdx) &&
      options.growingShiftPrevLastIdx >= 0 &&
      options.growingShiftPrevLastIdx < currZone.prefixMessages.length
        ? options.growingShiftPrevLastIdx
        : -1;
    const hasUniquePrevLastChatId =
      Boolean(prevLastChatId) &&
      !prevLastChatId.startsWith('idx:') &&
      !prevLastChatId.startsWith('anon:');

    // Anonymous text can repeat. Anchor by ordinal only after verifying the entire chat prefix.
    const prevChats = prevZone.part.chatIndices;
    const currChats = currZone.part.chatIndices;
    const growth = currChats.length - prevChats.length;
    const hidden = !isSlidingWindow && hasUniquePrevLastChatId ? options.hiddenLiveChatIds : null;
    const prevLastHidden = Boolean(hidden?.has(prevLastChatId));
    const prevAnchorChatIdx =
      prevLastHidden && prevChats.length >= 2
        ? prevChats[prevChats.length - 2]
        : prevZone.part.chatEnd;
    const prevAnchorChat =
      prevAnchorChatIdx >= 0 ? prevZone.prefixMessages[prevAnchorChatIdx] : null;
    const prevAnchorChatId = prevLastHidden
      ? prevAnchorChat
        ? prevZone.part.rescuedAnchors?.get(prevAnchorChatIdx) ||
          getTurnMessageId(prevAnchorChat, prevAnchorChatIdx)
        : null
      : prevLastChatId;
    const hasUniquePrevAnchorId =
      Boolean(prevAnchorChatId) &&
      !prevAnchorChatId.startsWith('idx:') &&
      !prevAnchorChatId.startsWith('anon:');
    const anonAppend = !isSlidingWindow && prevLastChatId?.startsWith('anon:') &&
      prevZone.part.hasExplicitMarkers && currZone.part.hasExplicitMarkers &&
      currZone.part.chatEnd < currZone.prefixMessages.length &&
      (growth === 1 || growth === 2) && prevChats.every((idx, i) => {
        const a = prevRawMessages[idx];
        const b = currRawMessages[currChats[i]];
        if (hasDistinctLiveChatUuids(a, b, chatMessageIds)) return false;
        if (
          i === 0 &&
          options.anonOpeningMutated &&
          idx === currChats[0] &&
          a?.role === b?.role &&
          a?.memo === b?.memo
        ) {
          return true;
        }
        return messageFingerprint(a) === messageFingerprint(b);
      });

    if (hasUniquePrevAnchorId || anonAppend) {
      const foundIdx = anonAppend
        ? currChats[prevChats.length - 1]
        : currZone.prefixMessages.findIndex(
            (m, idx) =>
              (currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx)) ===
              prevAnchorChatId
          );
      if (foundIdx >= 0) {
        anchoredPrevLastChat = true;
        currOverlapEnd = foundIdx + 1;
        if (
          !isSlidingWindow &&
          currZone.part.chatEnd > foundIdx &&
          currZone.part.chatEnd < currZone.prefixMessages.length
        ) {
          shiftedTailPairs = matchMovingCards(
            prevZone,
            currZone,
            foundIdx,
            chatMessageIds,
            hidden?.size || 0,
            missDiag,
            {
              prevLastHidden,
              hasPreservedHidden: Boolean(options.hasPreservedHiddenUsers),
              chatIdToIndex: options.chatMeta?.chatIdToIndex || null,
              reconciledLeadingRange,
            }
          );
          shiftedTailInPrefix = shiftedTailPairs.length;
          anchorLastChat =
            shiftedTailInPrefix > 0 && !prevLastHidden && prevZone.part.chatEnd === prevPrefixEnd - 1;
          canPairInterior = prevZone.part.hasExplicitMarkers && currZone.part.hasExplicitMarkers;
        }
      } else if (isSlidingWindow) {
        currOverlapEnd = currZone.preChatMessages.length;
      } else if (growingShiftPrevLastIdx >= 0) {
        currOverlapEnd = growingShiftPrevLastIdx + 1;
      }
    } else if (isSlidingWindow && prevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) => idx < prevPrefixEnd && getTurnMessageId(m, idx) === prevLastChatId
      );
      if (foundIdx >= 0) {
        anchoredPrevLastChat = true;
        currOverlapEnd = foundIdx + 1;
      } else {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    } else if (growingShiftPrevLastIdx >= 0) {
      currOverlapEnd = growingShiftPrevLastIdx + 1;
    }

    // Check whether new chat turns were inserted right before a shifted trailing card/memory block
    // (e.g. [cardA, cardB, cardC, [Memory]] shifting +2 every turn because `[Memory]` was marked
    // removable). When detected, route the inserted turns cleanly to `newTailMessages` and compare
    // the shifted trailing cards pairwise instead of emitting fake added/removed hunks + duplicates!
    const shiftedInsert =
      !isSlidingWindow && !hasUniquePrevAnchorId && !anonAppend &&
      growingShiftPrevLastIdx < 0 &&
      currZone.prefixMessages.length > prevPrefixEnd
        ? detectInsertedSliceBeforeShiftedTail(
            prevZone.prefixMessages,
            currZone.prefixMessages,
            chatMessageIds
          )
        : null;

    if (shiftedInsert) {
      hasShiftedInsert = true;
      shiftedTailInPrefix = shiftedInsert.tailLen;
      const headEnd = shiftedInsert.insertStart;
      const tailStartCurr = shiftedInsert.insertEnd;
      currOverlapPrefix = [
        ...currZone.prefixMessages.slice(0, headEnd),
        ...currZone.prefixMessages.slice(tailStartCurr),
      ];
      newTailMessages = currZone.prefixMessages.slice(headEnd, tailStartCurr);
      prevCompareEntries = prevZone.prefixMessages
        .slice(0, headEnd)
        .map((m, idx) => ({ origIdx: idx, msg: m }));
      currCompareEntries = currZone.prefixMessages
        .slice(0, headEnd)
        .map((m, idx) => ({ origIdx: idx, msg: m }));
      for (let k = 0; k < shiftedInsert.tailLen; k++) {
        shiftedTailPairs.push({
          prevIdx: headEnd + k,
          currIdx: tailStartCurr + k,
          prevMsg: prevZone.prefixMessages[headEnd + k],
          currMsg: currZone.prefixMessages[tailStartCurr + k],
          shiftedTailOffset: shiftedInsert.tailLen - k,
        });
      }
    } else {
      currOverlapPrefix = currZone.prefixMessages.slice(0, currOverlapEnd);
      newTailMessages = currZone.prefixMessages.slice(currOverlapEnd);
      newTailEntries = newTailMessages.map((msg, i) => ({ origIdx: currOverlapEnd + i, msg }));

      prevCompareEntries = [];
      for (let idx = 0; idx < prevZone.prefixMessages.length; idx++) {
        const m = prevZone.prefixMessages[idx];
        if (hidden?.has(m.memo)) continue;
        if (isSlidingWindow) {
          const id = getTurnMessageId(m, idx);
          if (frontTrimmedIds.has(id)) continue;
        }
        prevCompareEntries.push({ origIdx: idx, msg: m });
      }
      currCompareEntries = currOverlapPrefix.map((m, idx) => ({ origIdx: idx, msg: m }));
      if (shiftedTailInPrefix > 0) {
        const movedPrev = new Set(shiftedTailPairs.map((p) => p.prevIdx));
        const movedCurr = new Set(shiftedTailPairs.map((p) => p.currIdx));
        prevCompareEntries = prevCompareEntries.filter((e) => !movedPrev.has(e.origIdx));
        newTailEntries = newTailEntries.filter((e) => !movedCurr.has(e.origIdx));
        newTailMessages = newTailEntries.map((e) => e.msg);
      }
    }
  }

  const prevCompareMsgs = prevCompareEntries.map((e) => e.msg);
  const currCompareMsgs = currCompareEntries.map((e) => e.msg);

  const shiftedPrevChars = shiftedTailPairs.reduce(
    (sum, p) => sum + String(p.prevMsg?.content || '').length,
    0
  );
  const totalPrevChars = Math.max(
    1,
    prevCompareMsgs.reduce((sum, m) => sum + String(m?.content || '').length, 0) + shiftedPrevChars
  );

  const alignments = alignPrefixMessages(prevCompareMsgs, currCompareMsgs, anchorLastChat);
  const { interiorMovedExact, interiorMovedEdited } = canPairInterior
    ? pairMovedInteriorCards(
        alignments, prevCompareEntries, currCompareEntries, prevZone.part, currZone.part, chatMessageIds
      )
    : { interiorMovedExact: 0, interiorMovedEdited: 0 };
  let reconciledLeadingFullyPaired = false;
  if (!isSlidingWindow && anchoredPrevLastChat && reconciledLeadingRange && !hasShiftedInsert) {
    const movedByPrev = new Map(shiftedTailPairs.map((p) => [p.prevIdx, p]));
    reconciledLeadingFullyPaired = true;
    for (let idx = reconciledLeadingRange.start; idx < reconciledLeadingRange.end; idx++) {
      const pair = movedByPrev.get(idx);
      if (
        !pair ||
        (pair.prevMsg?.name ?? null) !== (pair.currMsg?.name ?? null) ||
        (pair.prevMsg?.memo ?? null) !== (pair.currMsg?.memo ?? null)
      ) {
        reconciledLeadingFullyPaired = false;
        break;
      }
    }
  }

  const preChatMovedToChat =
    !isSlidingWindow && anchoredPrevLastChat && !hasShiftedInsert
      ? detectPreChatCardsMovedToChat({
          alignments,
          prevCompareEntries,
          currCompareEntries,
          newTailEntries,
          prevZone,
          currZone,
          chatMessageIds,
        })
      : null;
  const hunks = [];
  let changedChars = 0;
  let multimodalPenaltyCount = 0;
  const reconciledPairedCurrFps = [];
  const prevFrozenPreChatEnd =
    Number.isInteger(options.prevFrozenPreChatEnd) && options.prevFrozenPreChatEnd >= 0
      ? options.prevFrozenPreChatEnd
      : prevZone.preChatMessages.length;
  const isReconciledPrevCard = (origPrevIdx, prevMsg) => {
    if (!prevMsg || isJevcacheSyntheticMessage(prevMsg)) return false;
    if (
      reconciledLeadingRange &&
      origPrevIdx >= reconciledLeadingRange.start &&
      origPrevIdx < reconciledLeadingRange.end
    ) {
      return true;
    }
    if (origPrevIdx < prevFrozenPreChatEnd) return false;
    if (
      options.hasExplicitPrevReconciledBoundary &&
      origPrevIdx < prevZone.preChatMessages.length
    ) {
      return true;
    }
    return Boolean(
      reconciledInteriorFpSet && reconciledInteriorFpSet.has(messageFingerprint(prevMsg))
    );
  };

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
      const trimmed = text.trim();
      const removedTag = findEnclosingXmlBlocks(trimmed, 0, trimmed.length)[0]?.tag || null;
      const removedHeading =
        findEnclosingMarkdownSections(trimmed, 0, trimmed.length)[0]?.heading || null;
      const fromReconciledLeading = !isSlidingWindow && isReconciledPrevCard(origPrevIdx, msg);
      hunks.push({
        id: `msg_${origPrevIdx}_removed_${hunks.length}`,
        changeKind: 'removed',
        ...(fromReconciledLeading ? { fromReconciledLeading: true } : {}),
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
          ...(removedTag ? { removedTag } : {}),
          ...(removedHeading ? { removedHeading } : {}),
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
    const fromReconciledLeading = !isSlidingWindow && isReconciledPrevCard(origPrevIdx, prevMsg);
    if (fromReconciledLeading && currMsg) {
      reconciledPairedCurrFps.push(messageFingerprint(currMsg));
    }

    // Account for multimodal attachment changes even when text also changed.
    const prevText = String(prevMsg?.content || '');
    const currText = String(currMsg?.content || '');
    if (multimodalFingerprint(prevMsg) !== multimodalFingerprint(currMsg)) {
      changedChars += Math.ceil(totalPrevChars * 0.4);
      multimodalPenaltyCount += 1;
      if (prevText === currText) continue;
    }

    const rawTextHunks = diffTextHunks(prevText, currText);
    let ordCurrSecIndex = null;
    let ordPrevSecIndex = null;
    let textHunks = rawTextHunks;
    if (currText.length >= MIN_ROLLING_CARD_CHARS && rawTextHunks.length > 12) {
      ordCurrSecIndex = buildSectionIndex(currText);
      if (rawTextHunks.some((h) => h.changeKind === 'removed')) {
        ordPrevSecIndex = buildSectionIndex(prevText);
      }
      textHunks = coalesceOrdinaryTextHunks(
        rawTextHunks,
        currText,
        prevText,
        ordCurrSecIndex,
        ordPrevSecIndex,
        12
      );
    }
    for (const th of textHunks) {
      const deltaLen = Number.isFinite(th._rawDeltaLen)
        ? th._rawDeltaLen
        : th.compactCombined
          ? Math.max(1, String(th.beforeText || '').length, String(th.afterText || '').length)
          : Math.max(th.beforeText.length, th.afterText.length);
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
                  compactCombined: true,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd);

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      let enclosingTag = sectionCand?.enclosingTag || null;
      let enclosingHeading = sectionCand?.enclosingHeading || null;
      let sectionIndex = Number.isInteger(sectionCand?.sectionIndex) ? sectionCand.sectionIndex : 0;
      let ancestorOrigins = [];
      if (th.compactCombined || (th.changeKind !== 'removed' && ordCurrSecIndex)) {
        const hintIndex = th.changeKind === 'removed' ? ordPrevSecIndex : ordCurrSecIndex;
        const hintStart =
          th._hintStart ?? (th.changeKind === 'removed' ? th.beforeStart : th.afterStart);
        const hintEnd =
          th._hintEnd ?? (th.changeKind === 'removed' ? th.beforeEnd : th.afterEnd);
        const secHints = lookupSectionHints(hintIndex, hintStart, hintEnd, { includeSelfXml: true });
        const secHintsHasSection = Boolean(secHints.enclosingTag || secHints.enclosingHeading);
        const hasSectionFromCand = Boolean(enclosingTag || enclosingHeading);
        const candSpan =
          sectionCand && Number.isInteger(sectionCand.start) && Number.isInteger(sectionCand.end)
            ? sectionCand.end - sectionCand.start
            : Infinity;
        const appliedSecHints =
          th.compactCombined ||
          (secHintsHasSection && (!hasSectionFromCand || secHints.span < candSpan));
        if (appliedSecHints) {
          enclosingTag = secHints.enclosingTag;
          enclosingHeading = secHints.enclosingHeading;
          sectionIndex = secHints.sectionIndex;
        }
        if (th.changeKind !== 'removed' && hintIndex) {
          const ownOrigin = enclosingTag ? `<${enclosingTag}>` : enclosingHeading || '';
          const ownSpan = appliedSecHints ? secHints.span : candSpan;
          ancestorOrigins = collectAncestorOrigins(hintIndex, hintStart, hintEnd, ownOrigin, ownSpan);
        }
      }
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );

      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `msg_${origCurrIdx}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        ...(th.compactCombined ? { compactCombined: true } : {}),
        ...(th.groupMemberSig ? { groupMemberSig: th.groupMemberSig } : {}),
        messageIndex: origCurrIdx,
        prevMessageIndex: origPrevIdx,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        ...(fromReconciledLeading ? { fromReconciledLeading: true } : {}),
        role: currMsg.role || 'system',
        memo: currMsg.memo || null,
        beforeText: th.beforeText,
        afterText: th.afterText,
        afterStart: th.afterStart,
        afterEnd: th.afterEnd,
        bLineStart: th.bLineStart,
        bLineEnd: th.bLineEnd,
        ...(Array.isArray(th.memberLines) && th.memberLines.length > 0
          ? { memberLines: th.memberLines }
          : {}),
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        prefixShare: deltaLen / totalPrevChars,
        candidates,
        hints: {
          enclosingTag,
          enclosingHeading,
          sectionIndex,
          ...(ancestorOrigins.length > 0 ? { ancestorOrigins } : {}),
          matchedLorebook,
          positionLabel: `${capitalizeRole(currMsg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${currMsg.role || 'system'}:${origCurrIdx}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
  }

  // Pairwise diff any shifted trailing cards/memory blocks right after the inserted chat turns
  const continuityFallbackMatched =
    options.debugLogging === true
      ? shiftedTailPairs.filter((sp) => sp.viaContinuityFallback).length
      : 0;
  for (const sp of shiftedTailPairs) {
    const fromReconciledLeading = !isSlidingWindow && isReconciledPrevCard(sp.prevIdx, sp.prevMsg);
    if (fromReconciledLeading && sp.currMsg) {
      reconciledPairedCurrFps.push(messageFingerprint(sp.currMsg));
    }
    if (messageFingerprint(sp.prevMsg) === messageFingerprint(sp.currMsg)) continue;
    const prevText = String(sp.prevMsg?.content || '');
    const currText = String(sp.currMsg?.content || '');
    if (multimodalFingerprint(sp.prevMsg) !== multimodalFingerprint(sp.currMsg)) {
      changedChars += Math.ceil(totalPrevChars * 0.4);
      multimodalPenaltyCount += 1;
    }
    if (prevText === currText) continue;

    const isLargeRolling = currText.length >= MIN_ROLLING_CARD_CHARS;
    const rawTextHunks = sp.precomputedRawHunks ?? diffTextHunks(prevText, currText);
    let textHunks = rawTextHunks;
    let prevSecIndex = null;
    let currSecIndex = null;
    if (isLargeRolling) {
      const preserveCrossSectionMoves = Boolean(sp.viaContinuityFallback);
      if (preserveCrossSectionMoves && rawTextHunks.length > 0 && prevText.length > 0) {
        prevSecIndex = buildSectionIndex(prevText);
        currSecIndex = buildSectionIndex(currText);
      }
      const filtered = filterReorderedFrozenTailHunks(rawTextHunks, currText, {
        suppressRemovedFragments: false,
        prevText,
        preserveCrossSectionMoves,
        prevSecIndex,
        currSecIndex,
      });
      textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    }

    for (const th of textHunks) {
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.beforeText || '').length, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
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
                  compactCombined: true,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
                forFrozenTailSlot: isLargeRolling,
              });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      let enclosingTag = sectionCand?.enclosingTag || null;
      let enclosingHeading = sectionCand?.enclosingHeading || null;
      let sectionIndex = Number.isInteger(sectionCand?.sectionIndex) ? sectionCand.sectionIndex : 0;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );
      let removedCue = null;
      if (th.changeKind === 'removed') {
        prevSecIndex ??= buildSectionIndex(prevText);
        const remHints = lookupSectionHints(prevSecIndex, th.beforeStart, th.beforeEnd);
        enclosingTag = remHints.enclosingTag;
        enclosingHeading = remHints.enclosingHeading;
        sectionIndex = remHints.sectionIndex;
        if (!matchedLorebook && !enclosingTag && !enclosingHeading) {
          const firstLine = String(th.beforeText || '')
            .split('\n')
            .map((l) => l.trim())
            .find(Boolean);
          if (firstLine) {
            removedCue = firstLine.replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, 60).trim();
          }
        }
      } else {
        currSecIndex ??= buildSectionIndex(currText);
        const currHints = lookupSectionHints(currSecIndex, th.afterStart, th.afterEnd);
        const currHintsHasSection = Boolean(currHints.enclosingTag || currHints.enclosingHeading);
        const hasSectionFromCand = Boolean(enclosingTag || enclosingHeading);
        const candSpan =
          sectionCand && Number.isInteger(sectionCand.start) && Number.isInteger(sectionCand.end)
            ? sectionCand.end - sectionCand.start
            : Infinity;
        const isSelfXmlTag = Boolean(
          sectionCand?.enclosingTag &&
            currHints.enclosingTag !== sectionCand.enclosingTag &&
            candSpan <= Math.max(0, th.afterEnd - th.afterStart)
        );
        if (currHintsHasSection && (!hasSectionFromCand || currHints.span < candSpan || isSelfXmlTag)) {
          enclosingTag = currHints.enclosingTag;
          enclosingHeading = currHints.enclosingHeading;
          sectionIndex = currHints.sectionIndex;
        }
      }
      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `shifted_tail_${sp.shiftedTailOffset}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: sp.currIdx,
        prevMessageIndex: sp.prevIdx,
        inPreChat: false,
        isFrozenTailSlot: isLargeRolling,
        shiftedPrefixTailOffset: sp.shiftedTailOffset,
        ...(fromReconciledLeading ? { fromReconciledLeading: true } : {}),
        bLineStart: th.bLineStart,
        role: sp.currMsg.role || 'user',
        memo: sp.currMsg.memo || null,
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
          sectionIndex,
          matchedLorebook,
          ...(removedCue ? { removedCue } : {}),
          positionLabel: `Trailing-Slot -${sp.shiftedTailOffset} (${capitalizeRole(sp.currMsg.role)})`,
          stableKeySeed: `shifted_tail:${sp.shiftedTailOffset}:${sp.currMsg.role || 'user'}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
  }

  const movingCardMiss =
    missDiag && (missDiag.prevLarge > 0 || missDiag.currLarge > 0)
      ? {
          prevLarge: missDiag.prevLarge,
          currLarge: missDiag.currLarge,
          currLargeTok: missDiag.currLargeTok,
          ...(missDiag.removableBlocked > 0 ? { removableBlocked: missDiag.removableBlocked } : {}),
          ...(missDiag.ambiguousHead > 0 ? { ambiguousHead: missDiag.ambiguousHead } : {}),
          ...(missDiag.stationaryCopy > 0 ? { stationaryCopy: missDiag.stationaryCopy } : {}),
          ...(missDiag.halfPrefixFail > 0 ? { halfPrefixFail: missDiag.halfPrefixFail } : {}),
          ...(missDiag.headMismatch > 0 ? { headMismatch: missDiag.headMismatch } : {}),
          ...(missDiag.maxLcpPct !== null ? { maxLcpPct: missDiag.maxLcpPct } : {}),
          ...(missDiag.maxLineOverlapPct !== null ? { maxLineOverlapPct: missDiag.maxLineOverlapPct } : {}),
        }
      : null;

  return {
    hunks,
    changedChars,
    multimodalPenaltyCount,
    totalPrevChars,
    changeRatio: changedChars / totalPrevChars,
    slidingWindow: isSlidingWindow,
    shiftedTailInPrefix,
    reconciledLeadingFullyPaired,
    reconciledPairedCurrFps,
    continuityFallbackMatched,
    hasShiftedInsert,
    interiorMovedExact,
    interiorMovedEdited,
    preChatMovedToChat,
    movingCardMiss,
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
  } else if (!slot?.dynamicAppend && prev.length >= neg) {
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
  } else if (!slot?.dynamicAppend && curr.length >= neg) {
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
  { tailPlan = null, prevPostMessages = null, currPostMessages = null, ctx = null } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  if (slots.length === 0) return false;

  const prevCtx = ctx ? { chatMessageIds: ctx.chatMessageIds, chatMeta: ctx.chatMeta } : undefined;
  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages, prevCtx).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages, ctx || undefined).matchesByNegOffset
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
    if (prevPresent !== currPresent) return true;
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
    ctx = null,
  } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  const denom = Math.max(1, Number(totalPrevChars) || 1);
  const hunks = [];
  const baselineRefs = [];
  const slotStats = [];
  const matchedSlotContents = new Map();
  let changedChars = 0;

  if (slots.length === 0) {
    return { hunks, changedChars, baselineRefs, slotStats, matchedSlotContents };
  }

  const prevCtx = ctx ? { chatMessageIds: ctx.chatMessageIds, chatMeta: ctx.chatMeta } : undefined;
  const prevMatch =
    tailPlan && Array.isArray(prevPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, prevPostMessages, prevCtx).matchesByNegOffset
      : null;
  const currMatch =
    tailPlan && Array.isArray(currPostMessages)
      ? matchTailSlotsInPostMessages(tailPlan, currPostMessages, ctx || undefined).matchesByNegOffset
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
    if (messageFingerprint(pm) === messageFingerprint(cm)) {
      if (prevPresent) continue;
      const text = String(cm.content || '');
      baselineRefs.push({
        slotNeg: neg,
        hash: hashText(text),
        chars: text.length,
        snippet: text.replace(/\s+/g, ' ').slice(0, 76),
        tokens: estimateTokens(text),
      });
      continue;
    }

    const prevText = String(pm.content || '');
    const currText = String(cm.content || '');
    matchedSlotContents.set(neg, currText);
    if (prevText === currText) continue;

    const isRollingMemory = (slot.action || 'freeze_base_and_diff') === 'freeze_base_and_diff';
    const baseText =
      isRollingMemory && typeof slot?.baseMessage?.content === 'string' && slot.baseMessage.content !== prevText
        ? slot.baseMessage.content
        : '';

    const rawTextHunks = diffTextHunks(prevText, currText);
    const filtered = filterReorderedFrozenTailHunks(rawTextHunks, currText, {
      baseText,
      slotNeg: neg,
      suppressRemovedFragments: isRollingMemory && slot.updateMode !== 'replace_state',
    });
    if (filtered.baselineRefs.length > 0) {
      baselineRefs.push(...filtered.baselineRefs);
    }

    const textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    let slotNetTokens = 0;

    for (const th of textHunks) {
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.beforeText || '').length, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      slotNetTokens += estimateTokens(String(th.afterText || ''));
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
                  compactCombined: true,
                },
              ].filter((c) => Boolean(c.text))
            : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
                forFrozenTailSlot: true,
              });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      const enclosingTag = sectionCand?.enclosingTag || null;
      const enclosingHeading = sectionCand?.enclosingHeading || null;
      const sectionIndex = Number.isInteger(sectionCand?.sectionIndex) ? sectionCand.sectionIndex : 0;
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
        updateMode: slot.updateMode ?? null,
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
          sectionIndex,
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(cm.role)})`,
          stableKeySeed: `tail:${neg}:${cm.role || 'system'}:${enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }

    slotStats.push({
      neg,
      rawTok: estimateTokens(currText),
      diffTok: slotNetTokens,
      moveSavedTok: filtered.reorderedSavedTokens,
      baseRefSavedTok: filtered.baselineRefSavedTokens,
      hunks: textHunks.length,
    });
  }

  return { hunks, changedChars, baselineRefs, slotStats, matchedSlotContents };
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
  // (never merge `compactCombined` hunks via raw `currText.slice` or stripped moved lines return!)
  const merged = [];
  for (const h of list) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      !prev.compactCombined &&
      !h.compactCombined &&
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

  if (removedOnly.length === 1) {
    out.push(removedOnly[0]);
  } else if (removedOnly.length > 1) {
    const firstRem = removedOnly[0];
    const lastRem = removedOnly[removedOnly.length - 1];
    out.push({
      changeKind: 'removed',
      beforeText: removedOnly.map((s) => s.beforeText).filter(Boolean).join('\n'),
      afterText: '',
      ...(Number.isInteger(firstRem.beforeStart) && Number.isInteger(lastRem.beforeEnd)
        ? { beforeStart: firstRem.beforeStart, beforeEnd: lastRem.beforeEnd }
        : {}),
      afterStart: firstRem.afterStart,
      afterEnd: firstRem.afterStart,
      bLineStart: firstRem.bLineStart,
      bLineEnd: lastRem.bLineEnd,
    });
  }

  return out;
}

/**
 * Coalesce scattered hunks inside a large ordinary modified message (e.g. giant `msg_0`
 * emitting 60+ hunks and saturating JEV's batching cap) without crossing section boundaries
 * or losing any changed line.
 */
function extractOrdFieldLabel(line) {
  const label = /^([^:\r\n：=]+)(?:[:：]|\s*=\s*)/u.exec(String(line || '').trim())?.[1]?.trim();
  return label && label.length <= 48 ? label : null;
}

function coalesceOrdinaryTextHunks(
  rawTextHunks,
  currText,
  prevText,
  currSecIndex,
  prevSecIndex,
  maxHunks = 12
) {
  const list = Array.isArray(rawTextHunks) ? rawTextHunks : [];
  if (list.length <= maxHunks) return list;

  const currLines = String(currText || '').split('\n');
  const lineStarts = new Array(currLines.length);
  let pos = 0;
  for (let i = 0; i < currLines.length; i++) {
    lineStarts[i] = pos;
    pos += currLines[i].length + 1;
  }
  const offsetToLineIdx = (charOffset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= charOffset) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  };
  const computeMemberMeta = (h) => {
    const afterStr = String(h?.afterText || '');
    if (!afterStr) return { ids: [], lines: [] };
    const { xml, md, bracket } = lookupEnclosing(currSecIndex, h.afterStart, h.afterEnd);
    const encCands = [];
    if (xml[0]) encCands.push(xml[0]);
    if (md[0]) encCands.push(md[0]);
    if (bracket[0]) encCands.push(bracket[0]);
    encCands.sort((a, b) => (a.end - a.start) - (b.end - b.start));
    const secStart = encCands[0] ? encCands[0].start : 0;
    const secLineStart = offsetToLineIdx(secStart);
    const baseLine = Number.isInteger(h.bLineStart) ? h.bLineStart : offsetToLineIdx(h.afterStart);
    const splitLines = afterStr.split('\n');
    const ids = [];
    const memberLines = [];
    for (let offset = 0; offset < splitLines.length; offset++) {
      const line = splitLines[offset];
      if (!line.trim()) continue;
      const li = baseLine + offset;
      memberLines.push(li);
      const label = extractOrdFieldLabel(line);
      if (label) {
        let occ = 0;
        for (let k = secLineStart; k < li && k < currLines.length; k++) {
          if (extractOrdFieldLabel(currLines[k]) === label) occ += 1;
        }
        ids.push(`f:${label}:${occ}`);
      } else {
        ids.push(`l:${li}`);
      }
    }
    return { ids, lines: memberLines };
  };

  const tagged = list.map((h) => {
    const isRemoved = h.changeKind === 'removed';
    const secKey = isRemoved
      ? lookupSectionKey(prevSecIndex, h.beforeStart, h.beforeEnd, { includeSelfXml: true })
      : lookupSectionKey(currSecIndex, h.afterStart, h.afterEnd, { includeSelfXml: true });
    const rawDeltaLen = Math.max(String(h.beforeText || '').length, String(h.afterText || '').length);
    const meta = isRemoved ? { ids: [], lines: [] } : computeMemberMeta(h);
    return {
      ...h,
      _secKey: secKey,
      _rawDeltaLen: rawDeltaLen,
      _memberIds: meta.ids,
      _memberLines: meta.lines,
      _mergedCount: 1,
    };
  });

  // Pass 1: merge nearby non-removed hunks inside the exact same section along raw boundaries.
  const merged = [];
  for (const h of tagged) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      !prev.compactCombined &&
      !h.compactCombined &&
      prev.changeKind !== 'removed' &&
      h.changeKind !== 'removed' &&
      prev._secKey === h._secKey &&
      Number.isInteger(h.bLineStart) &&
      Number.isInteger(prev.bLineEnd) &&
      h.bLineStart - prev.bLineEnd <= 4 &&
      h.afterEnd - prev.afterStart <= 1800
    ) {
      prev.changeKind = prev.changeKind === 'added' && h.changeKind === 'added' ? 'added' : 'modified';
      prev.beforeText = [prev.beforeText, h.beforeText].filter(Boolean).join('\n');
      if (Number.isInteger(prev.beforeStart) && Number.isInteger(h.beforeStart)) {
        prev.beforeStart = Math.min(prev.beforeStart, h.beforeStart);
      }
      if (Number.isInteger(prev.beforeEnd) && Number.isInteger(h.beforeEnd)) {
        prev.beforeEnd = Math.max(prev.beforeEnd, h.beforeEnd);
      }
      prev.afterStart = Math.min(prev.afterStart, h.afterStart);
      prev.afterEnd = Math.max(prev.afterEnd, h.afterEnd);
      prev.afterText = currText.slice(prev.afterStart, prev.afterEnd);
      prev.bLineEnd = Math.max(prev.bLineEnd, h.bLineEnd);
      prev._rawDeltaLen += h._rawDeltaLen;
      prev._memberIds.push(...h._memberIds);
      prev._memberLines.push(...h._memberLines);
      prev._mergedCount += h._mergedCount;
    } else {
      merged.push({ ...h, _memberIds: [...h._memberIds], _memberLines: [...h._memberLines] });
    }
  }

  const finalizeHunk = ({ _secKey, _memberIds, _memberLines, _mergedCount, ...rest }) => {
    const isContiguousMerged = rest.changeKind !== 'removed' && _mergedCount > 1;
    const outMemberLines =
      rest.changeKind === 'removed'
        ? []
        : isContiguousMerged && Number.isInteger(rest.bLineStart)
          ? String(rest.afterText || '')
              .split('\n')
              .map((line, offset) => ({ line, li: rest.bLineStart + offset }))
              .filter((x) => x.line.trim().length > 0)
              .map((x) => x.li)
          : _memberLines;
    return {
      ...rest,
      ...(isContiguousMerged && _memberIds.length > 0
        ? { groupMemberSig: hashText(`${_secKey || ''}\0${_memberIds.join('\0')}`) }
        : {}),
      ...(outMemberLines.length > 0 ? { memberLines: outMemberLines } : {}),
    };
  };
  if (merged.length <= maxHunks) return merged.map(finalizeHunk);

  // Pass 2: partition into contiguous same-(isRemoved, sectionKey) runs and bucket losslessly.
  const runs = [];
  for (const h of merged) {
    const isRemoved = h.changeKind === 'removed';
    const lastRun = runs[runs.length - 1];
    if (lastRun && lastRun.isRemoved === isRemoved && lastRun.secKey === h._secKey) {
      lastRun.items.push(h);
    } else {
      runs.push({ isRemoved, secKey: h._secKey, items: [h] });
    }
  }

  const quotas = runs.map(() => 1);
  if (runs.length < maxHunks) {
    let remaining = maxHunks - runs.length;
    while (remaining > 0) {
      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < runs.length; i++) {
        if (quotas[i] >= runs[i].items.length) continue;
        const score = runs[i].items.length / quotas[i];
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      quotas[bestIdx] += 1;
      remaining -= 1;
    }
  }

  const out = [];
  for (let r = 0; r < runs.length; r++) {
    const { isRemoved, secKey, items } = runs[r];
    const quota = quotas[r];
    let idx = 0;
    for (let q = 0; q < quota && idx < items.length; q++) {
      const size = Math.ceil((items.length - idx) / (quota - q));
      const slice = items.slice(idx, idx + size);
      idx += size;
      if (slice.length === 1) {
        out.push(finalizeHunk(slice[0]));
        continue;
      }
      const first = slice[0];
      const last = slice[slice.length - 1];
      const rawDeltaLen = slice.reduce((sum, s) => sum + (s._rawDeltaLen || 0), 0);
      if (isRemoved) {
        out.push({
          changeKind: 'removed',
          beforeText: slice.map((s) => String(s.beforeText || '').trim()).filter(Boolean).join('\n'),
          afterText: '',
          ...(Number.isInteger(first.beforeStart) && Number.isInteger(last.beforeEnd)
            ? { beforeStart: first.beforeStart, beforeEnd: last.beforeEnd }
            : {}),
          afterStart: first.afterStart,
          afterEnd: first.afterStart,
          bLineStart: first.bLineStart,
          bLineEnd: last.bLineEnd,
          _rawDeltaLen: rawDeltaLen,
          compactCombined: true,
          _hintStart: first.beforeStart,
          _hintEnd: first.beforeEnd,
        });
      } else {
        const memberIds = slice.flatMap((s) => s._memberIds || []);
        const memberLines = slice.flatMap((s) => {
          const splitLines = String(s.afterText || '').split('\n');
          if (s._mergedCount > 1 && Number.isInteger(s.bLineStart)) {
            return splitLines
              .map((line, offset) => ({ line, li: s.bLineStart + offset }))
              .filter((x) => x.line.trim().length > 0)
              .map((x) => x.li);
          }
          return s._memberLines || [];
        });
        out.push({
          changeKind: slice.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
          beforeText: slice.map((s) => s.beforeText).filter(Boolean).join('\n'),
          afterText: slice.map((s) => String(s.afterText || '').trim()).filter(Boolean).join('\n'),
          afterStart: first.afterStart,
          afterEnd: last.afterEnd,
          bLineStart: first.bLineStart,
          bLineEnd: last.bLineEnd,
          _rawDeltaLen: rawDeltaLen,
          compactCombined: true,
          ...(memberIds.length > 0
            ? { groupMemberSig: hashText(`${secKey || ''}\0${memberIds.join('\0')}`) }
            : {}),
          ...(memberLines.length > 0 ? { memberLines } : {}),
          _hintStart: first.afterStart,
          _hintEnd: first.afterEnd,
        });
      }
    }
  }

  return out;
}

export function capitalizeRole(role) {
  const s = String(role || 'system');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
