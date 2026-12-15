import { estimateTokens, hashText } from './config.js';
import {
  hasMultimodal,
  hasStructuredContent,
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
  postCountOverride = null,
  chatMeta = null,
  prevChatMeta = undefined
) {
  const hasSlidingSplit = Boolean(
    historyInfo &&
      historyInfo.frontTrimmedCount > 0 &&
      Number.isInteger(historyInfo.firstTrimmedPrevIdx) &&
      historyInfo.firstTrimmedPrevIdx >= 0
  );
  const effectivePrevMeta = prevChatMeta !== undefined ? prevChatMeta : chatMeta;
  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    hasSlidingSplit ? historyInfo.firstTrimmedPrevIdx : null,
    effectivePrevMeta,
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

const MAX_INDEXED_LINES = 50_000;

export function encodeFieldToken(raw) {
  return String(raw || '').replace(/[%+,:|/[\]]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  );
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineIndex(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function extractXmlAttrInfo(attrChunk, allowedKeys = null) {
  if (!attrChunk) return null;
  const attrs = new Map();
  const attrRe = /\b([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]{1,64})"|'([^']{1,64})'|([^\s"'=<>`]{1,64}))/g;
  let m;
  while ((m = attrRe.exec(attrChunk)) !== null) {
    const rawKey = m[1];
    const k = rawKey.toLowerCase();
    const rawVal = String(m[2] ?? m[3] ?? m[4] ?? '').trim();
    const normVal = normalizeFieldLabel(rawVal, { allowPureNumber: true });
    if (normVal && !attrs.has(k)) {
      attrs.set(k, {
        attrId: `${k}=${normVal}`,
        attrDisplay: `${rawKey}="${rawVal.replace(/["<>]/g, '')}"`,
      });
    }
  }
  const priority =
    Array.isArray(allowedKeys) && allowedKeys.length > 0
      ? allowedKeys
      : ['id', 'name', 'key', 'char', 'character', 'entity', 'label', 'slot', 'type'];
  for (const key of priority) {
    if (attrs.has(key)) return attrs.get(key);
  }
  return null;
}

function extractOwnerHeaderInfo(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.length > 96) return null;
  // Bracketed entity header: [Alice], [파티원 A]
  const br = trimmed.match(/^\[([^\[\]\r\n]{1,48})\]\s*:?\s*$/);
  if (br) {
    const display = br[1].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'section' } : null;
  }
  // Markdown subheading: ### Alice
  const md = trimmed.match(/^#{1,6}\s+(.{1,60})$/);
  if (md) {
    const display = md[1].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'section' } : null;
  }
  // Bold-only entity header: **Alice** or **Alice**:
  const bold = trimmed.match(/^\*\*([^*\r\n]{1,48})\*\*\s*:?\s*$/);
  if (bold) {
    const display = bold[1].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'section' } : null;
  }
  // Explicit entity name line: Name: Alice / 이름: 앨리스 / Character: Bob
  // Deliberately excludes mutable attributes like Title/Class/Role/대상(target) so changing
  // an interaction target or title never mutates the persistent owner key of sibling fields (H1-R15, H1-R27).
  const named = trimmed.match(
    /^(?:[-*•+▪▫◆◇▶▷]\s+)?(name|이름|character|캐릭터|캐릭|인물|member|npc|pc)\s*[:：=]\s*([^\r\n]{1,48})$/i
  );
  if (named) {
    const fieldKey = named[1].toLowerCase();
    const display = named[2].trim();
    const key = normalizeFieldLabel(display);
    return key ? { key, display, kind: 'named_field', fieldKey } : null;
  }
  return null;
}

function extractSubSectionHeaderInfo(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.length > 28) return null;
  if (/^<\/?[A-Za-z가-힣_]/.test(trimmed)) return null;
  if (/[:：=]/.test(trimmed)) return null;
  if (/[.!?。！？,]$/.test(trimmed)) return null;
  if (trimmed.split(/\s+/).length > 3) return null;
  if (extractOwnerHeaderInfo(trimmed)) return null;
  const key = normalizeFieldLabel(trimmed);
  if (!key || /^\d+$/.test(key)) return null;
  return { key, display: trimmed };
}

function extractOwnerHeaderLabel(line) {
  return extractOwnerHeaderInfo(line)?.key || null;
}

function parseAllXmlBlocks(text, lineStarts, lines) {
  /** @type {XmlBlock[]} */
  const blocks = [];
  const tagRe = /<(\/?)([A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*)(\s[^<>]*)?(\/?)>/g;
  const stack = [];
  let match;
  while ((match = tagRe.exec(text)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2];
    const attrChunk = match[3] || '';
    const isSelfClose = match[4] === '/';
    if (isSelfClose) continue;
    if (!isClose) {
      const attrInfo = extractXmlAttrInfo(attrChunk);
      stack.push({
        name,
        attrId: attrInfo?.attrId || null,
        attrDisplay: attrInfo?.attrDisplay || null,
        openStart: match.index,
        openEnd: match.index + match[0].length,
        parentOpenStart: stack.length > 0 ? stack[stack.length - 1].openStart : -1,
      });
    } else {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          const open = stack.splice(s, 1)[0];
          const closeEnd = match.index + match[0].length;
          blocks.push({
            tag: open.name,
            attrId: open.attrId,
            attrDisplay: open.attrDisplay,
            start: open.openStart,
            end: closeEnd,
            startLine: offsetToLineIndex(lineStarts, open.openStart),
            endLine: offsetToLineIndex(lineStarts, Math.max(open.openStart, closeEnd - 1)),
            parentOpenStart: open.parentOpenStart,
          });
          break;
        }
      }
    }
  }
  // Sort by opening offset so sibling ordinals are deterministic
  blocks.sort((a, b) => a.start - b.start || b.end - a.end);

  const byOpenStart = new Map();
  const byParentAndTag = new Map();
  const tagTotalCounts = new Map();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    byOpenStart.set(b.start, b);
    const tl = b.tag.toLowerCase();
    tagTotalCounts.set(tl, (tagTotalCounts.get(tl) || 0) + 1);
    const gk = `${b.parentOpenStart}:${tl}`;
    const grp = byParentAndTag.get(gk) || [];
    grp.push(b);
    byParentAndTag.set(gk, grp);
  }

  // Assign stable local instance IDs & human-readable display labels for repeated/attributed tags
  for (const grp of byParentAndTag.values()) {
    const isMulti = grp.length > 1;
    const ownerCandidates = isMulti
      ? grp.map((b) => {
          if (b.attrId) return null;
          let checked = 0;
          for (let li = b.startLine + 1; li <= b.endLine && checked < 3; li++) {
            const t = String(lines[li] || '').trim();
            if (!t || /^<\//.test(t)) continue;
            checked += 1;
            const ow = extractOwnerHeaderInfo(t);
            if (ow) return ow;
          }
          return null;
        })
      : [];
    const ownerCounts = new Map();
    for (const ow of ownerCandidates) {
      if (ow) ownerCounts.set(ow.key, (ownerCounts.get(ow.key) || 0) + 1);
    }
    const localSeen = new Map();
    for (let i = 0; i < grp.length; i++) {
      const b = grp[i];
      let localId;
      let localDisplay;
      if (b.attrId) {
        localId = `${b.tag}[${encodeFieldToken(b.attrId)}]`;
        localDisplay = `<${b.tag} ${b.attrDisplay}>`;
      } else if (isMulti) {
        const ow = ownerCandidates[i];
        if (ow && ownerCounts.get(ow.key) === 1) {
          localId = `${b.tag}[owner=${encodeFieldToken(ow.key)}]`;
          localDisplay = `<${b.tag} (${ow.display})>`;
        } else {
          localId = `${b.tag}#${i}`;
          localDisplay = `<${b.tag} #${i + 1}>`;
        }
      } else {
        localId = b.tag;
        localDisplay = `<${b.tag}>`;
      }
      const seenCount = localSeen.get(localId) || 0;
      localSeen.set(localId, seenCount + 1);
      b.localInstanceId = seenCount > 0 ? `${localId}#${seenCount}` : localId;
      b.localDisplay = seenCount > 0 ? `${localDisplay} #${seenCount + 1}` : localDisplay;
      b.isDistinctInstance = Boolean(b.attrId || isMulti);
    }
  }

  // Build full structural XML ancestor path (`Party/Hero/Stats` vs `Party/Companion/Stats`,
  // `Party/Member[id=alice]` vs `Party/Member[id=bob]`) AND track ancestor instance IDs
  // so nested containers never collide and L0/L1/L2/L3 bidirectional invalidation stays exact.
  for (const b of blocks) {
    const rawAncestors = [];
    let cur = b;
    let depth = 0;
    while (cur && depth < 64) {
      rawAncestors.unshift(cur);
      cur = cur.parentOpenStart >= 0 ? byOpenStart.get(cur.parentOpenStart) : null;
      depth += 1;
    }
    const pathIds = [];
    const ancestorInstanceIds = [];
    for (let i = 0; i < rawAncestors.length; i++) {
      pathIds.push(rawAncestors[i].localInstanceId);
      ancestorInstanceIds.unshift(pathIds.join('/'));
    }
    b.instanceId = ancestorInstanceIds[0];
    b.ancestorInstanceIds = ancestorInstanceIds;
    b._rawAncestors = rawAncestors;
    b.displayPath = b.localDisplay;
  }

  // Compute minimal distinguishing displayPath across ALL blocks so shared intermediate containers
  // (e.g. `Party/Hero/Sheet/Stats` vs `Party/Companion/Sheet/Stats`) ALWAYS remain distinguishable
  // in final Delta `origin` and headings at any nesting depth!
  const maxDepth = blocks.reduce((m, b) => Math.max(m, b._rawAncestors.length), 1);
  for (let suffixLen = 1; suffixLen <= maxDepth; suffixLen++) {
    const pathCounts = new Map();
    for (const b of blocks) {
      pathCounts.set(b.displayPath, (pathCounts.get(b.displayPath) || 0) + 1);
    }
    let expandedAny = false;
    for (const b of blocks) {
      if ((pathCounts.get(b.displayPath) || 0) > 1 && b._rawAncestors.length > suffixLen) {
        b.displayPath = b._rawAncestors
          .slice(-(suffixLen + 1))
          .map((anc) => anc.localDisplay)
          .join(' > ');
        expandedAny = true;
      }
    }
    if (!expandedAny) break;
  }
  // If any block still has distinct ancestors (e.g. `<Member id="Alice"><Stats>` vs a single `<Stats>`),
  // ensure distinct ancestor identity is preserved in displayPath too.
  for (const b of blocks) {
    if (b._rawAncestors.length > 1) {
      const hasDistinctAnc = b._rawAncestors.slice(0, -1).some((anc) => anc.isDistinctInstance);
      if (hasDistinctAnc && !b.displayPath.includes(' > ')) {
        const distinctAnc = b._rawAncestors.slice(0, -1).filter((anc) => anc.isDistinctInstance).at(-1);
        if (distinctAnc) {
          b.displayPath = `${distinctAnc.localDisplay} > ${b.displayPath}`;
        }
      }
    }
    delete b._rawAncestors;
  }

  return blocks;
}

function parseAllMarkdownSections(text, lineStarts, lines) {
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      headings.push({ lineIdx: i, level: m[1].length, title: m[2].trim(), start: lineStarts[i] });
    }
  }
  if (headings.length === 0) return [];

  const titleCounts = new Map();
  for (const h of headings) {
    const k = h.title.toLowerCase();
    titleCounts.set(k, (titleCounts.get(k) || 0) + 1);
  }
  const titleSeen = new Map();
  const sections = [];
  for (let h = 0; h < headings.length; h++) {
    const cur = headings[h];
    let secEnd = text.length;
    let endLine = lines.length - 1;
    for (let next = h + 1; next < headings.length; next++) {
      if (headings[next].level <= cur.level) {
        secEnd = headings[next].start;
        endLine = Math.max(cur.lineIdx, headings[next].lineIdx - 1);
        while (secEnd > cur.start && (text[secEnd - 1] === '\n' || text[secEnd - 1] === '\r')) {
          secEnd -= 1;
        }
        break;
      }
    }
    const normTitle = cur.title.toLowerCase();
    const ord = titleSeen.get(normTitle) || 0;
    titleSeen.set(normTitle, ord + 1);
    const instanceId =
      (titleCounts.get(normTitle) || 0) > 1 ? `${cur.title}#${ord}` : cur.title;
    sections.push({
      heading: cur.title,
      level: cur.level,
      start: cur.start,
      end: secEnd,
      startLine: cur.lineIdx,
      endLine,
      instanceId,
    });
  }
  return sections;
}

export function createTextStructureIndex(text) {
  const str = String(text || '');
  const lines = str.split('\n');
  const lineStarts = buildLineStarts(str);
  const xmlBlocks = parseAllXmlBlocks(str, lineStarts, lines);
  const mdSections = parseAllMarkdownSections(str, lineStarts, lines);
  const lineFieldCache = new Map(); // enclosingTagLower -> Array(lines.length)
  const containerStatsCache = new Map();

  const getLineFieldArray = (enclosingTag = '') => {
    const key = String(enclosingTag || '').toLowerCase();
    let arr = lineFieldCache.get(key);
    if (!arr) {
      arr = new Array(lines.length);
      lineFieldCache.set(key, arr);
    }
    return arr;
  };

  const getLineFieldId = (lineIdx, enclosingTag = '') => {
    if (lineIdx < 0 || lineIdx >= lines.length) return null;
    const arr = getLineFieldArray(enclosingTag);
    if (arr[lineIdx] === undefined) {
      arr[lineIdx] = extractSingleLineFieldId(lines[lineIdx], enclosingTag);
    }
    return arr[lineIdx];
  };

  const getContainerStats = (startLine, endLine, enclosingTag = '') => {
    const sLine = Math.max(0, startLine);
    const eLine = Math.min(lines.length - 1, endLine);
    const cKey = `${sLine}:${eLine}:${String(enclosingTag || '').toLowerCase()}`;
    const cached = containerStatsCache.get(cKey);
    if (cached) return cached;
    if (eLine - sLine + 1 > MAX_INDEXED_LINES) {
      const unknown = { status: 'unknown' };
      containerStatsCache.set(cKey, unknown);
      return unknown;
    }
    const fieldCounts = new Map();
    const fieldLines = new Map();
    const lineOwner = new Map();
    const lineOwnerKind = new Map();
    const lineSubParaOrdinal = new Map();
    const lineSubSection = new Map();
    const ownerDisplayByKey = new Map();
    const ownerHeaderCounts = new Map();
    const ownerHeaderFirstLine = new Map();
    const ownerSubLabelCounts = new Map();
    const ownerFieldCounts = new Map();
    const paraHasField = new Map(); // `${owner}\0${paraOrd}` -> boolean
    const paraSubCandidate = new Map(); // `${owner}\0${paraOrd}` -> { key, display, lineIdx }
    const subSectionHeaderLines = new Set();
    let currentOwner = null;
    let currentOwnerKind = null;
    let currentOwnerFieldKey = null;
    let currentOwnerParaOrd = 0;
    let sawBlankSinceHeader = false;
    for (let li = sLine; li <= eLine; li++) {
      const raw = lines[li];
      const trimmed = raw.trim();
      if (!trimmed) {
        sawBlankSinceHeader = true;
        continue;
      }
      // Skip pure opening/closing container XML tags (`<Party>`, `</Party>`, `<Member id="Alice">`)
      // so a closing tag after a blank line never gets counted as a phantom owner sub-paragraph (H1-R29).
      if (/^<\/?[A-Za-z가-힣_][A-Za-z0-9가-힣_:-]*(?:\s[^<>]*)?\/?>$/.test(trimmed)) {
        continue;
      }
      const ownerHdr = extractOwnerHeaderInfo(trimmed);
      let switchedOwner = false;
      if (ownerHdr) {
        // Section headers ([Alice], ### Alice, **Alice**) always establish a new owner.
        // Explicit entity-name lines (`Name: Alice`, `Name: Bob`) start a new owner at the start
        // of a container, after a blank line, OR when the SAME record-opening field keyword repeats
        // consecutively without a blank line (H1-R21), while NEVER letting a different attribute
        // hijack an existing `Name:`/`이름:` record mid-paragraph (H1-R27).
        const sameNamedRecordKey =
          currentOwnerKind === 'named_field' &&
          ownerHdr.kind === 'named_field' &&
          ownerHdr.fieldKey &&
          ownerHdr.fieldKey === currentOwnerFieldKey;
        if (
          ownerHdr.kind === 'section' ||
          !currentOwner ||
          sawBlankSinceHeader ||
          sameNamedRecordKey
        ) {
          currentOwner = ownerHdr.key;
          currentOwnerKind = ownerHdr.kind;
          currentOwnerFieldKey = ownerHdr.fieldKey || null;
          currentOwnerParaOrd = 0;
          sawBlankSinceHeader = false;
          switchedOwner = true;
          if (!ownerDisplayByKey.has(ownerHdr.key)) {
            ownerDisplayByKey.set(ownerHdr.key, ownerHdr.display);
          }
          if (!ownerHeaderFirstLine.has(ownerHdr.key)) {
            ownerHeaderFirstLine.set(ownerHdr.key, li);
          }
          ownerHeaderCounts.set(ownerHdr.key, (ownerHeaderCounts.get(ownerHdr.key) || 0) + 1);
        }
      }
      const fId = getLineFieldId(li, enclosingTag);
      if (currentOwner && !switchedOwner && sawBlankSinceHeader) {
        currentOwnerParaOrd += 1;
        sawBlankSinceHeader = false;
        const subHdr = !fId ? extractSubSectionHeaderInfo(trimmed) : null;
        if (subHdr) {
          paraSubCandidate.set(`${currentOwner}\0${currentOwnerParaOrd}`, { ...subHdr, lineIdx: li });
        }
      }
      if (currentOwner) {
        lineOwner.set(li, currentOwner);
        lineOwnerKind.set(li, currentOwnerKind);
        lineSubParaOrdinal.set(li, currentOwnerParaOrd);
      }
      if (fId) {
        fieldCounts.set(fId, (fieldCounts.get(fId) || 0) + 1);
        const list = fieldLines.get(fId);
        if (list) list.push(li);
        else fieldLines.set(fId, [li]);
        if (currentOwner) {
          const ok = `${currentOwner}\0${fId}`;
          ownerFieldCounts.set(ok, (ownerFieldCounts.get(ok) || 0) + 1);
          paraHasField.set(`${currentOwner}\0${currentOwnerParaOrd}`, true);
        }
      }
    }
    // Only promote a sub-paragraph first line to a named sub-section (`sub:inventory`, `sub:bank`,
    // `sub:pet`) when that sub-paragraph actually contains structured `Key: Value` fields, AND
    // record exact confirmed header line indices for coverage completeness checks (H1-R24).
    const validParaSubSection = new Map();
    for (const [pk, subHdr] of paraSubCandidate.entries()) {
      if (!paraHasField.get(pk)) continue;
      validParaSubSection.set(pk, subHdr);
      subSectionHeaderLines.add(subHdr.lineIdx);
      const ow = pk.slice(0, pk.indexOf('\0'));
      const sk = `${ow}\0${subHdr.key}`;
      ownerSubLabelCounts.set(sk, (ownerSubLabelCounts.get(sk) || 0) + 1);
    }
    for (const [li, ow] of lineOwner.entries()) {
      const ord = lineSubParaOrdinal.get(li) || 0;
      if (ord > 0) {
        const subHdr = validParaSubSection.get(`${ow}\0${ord}`);
        if (subHdr) lineSubSection.set(li, subHdr);
      }
    }
    const getLineSubScope = (li) => {
      const ow = lineOwner.get(li);
      if (!ow) return null;
      const ord = lineSubParaOrdinal.get(li) || 0;
      if (ord === 0) return 'main';
      const sub = lineSubSection.get(li);
      if (sub && (ownerSubLabelCounts.get(`${ow}\0${sub.key}`) || 0) === 1) {
        return `sub:${encodeFieldToken(sub.key)}`;
      }
      return `sub#${ord}`;
    };
    const ownerActiveSubScopes = new Map();
    for (const [li, ow] of lineOwner.entries()) {
      const ss = getLineSubScope(li);
      if (ss && ss !== 'main') {
        let s = ownerActiveSubScopes.get(ow);
        if (!s) {
          s = new Set();
          ownerActiveSubScopes.set(ow, s);
        }
        s.add(ss);
      }
    }
    const ownerSubScopeFieldCounts = new Map();
    const ownerSubScopeFieldLines = new Map();
    for (const [fId, linesForField] of fieldLines.entries()) {
      for (const li of linesForField) {
        const ow = lineOwner.get(li);
        if (!ow) continue;
        const subScope = getLineSubScope(li);
        const key = `${ow}\0${subScope}\0${fId}`;
        ownerSubScopeFieldCounts.set(key, (ownerSubScopeFieldCounts.get(key) || 0) + 1);
        const arr = ownerSubScopeFieldLines.get(key);
        if (arr) arr.push(li);
        else ownerSubScopeFieldLines.set(key, [li]);
      }
    }
    const stats = {
      status: 'indexed',
      fieldCounts,
      fieldLines,
      lineOwner,
      lineOwnerKind,
      lineSubParaOrdinal,
      lineSubSection,
      subSectionHeaderLines,
      getLineSubScope,
      ownerDisplayByKey,
      ownerHeaderCounts,
      ownerHeaderFirstLine,
      ownerSubLabelCounts,
      ownerActiveSubScopes,
      ownerFieldCounts,
      ownerSubScopeFieldCounts,
      ownerSubScopeFieldLines,
    };
    containerStatsCache.set(cKey, stats);
    return stats;
  };

  return {
    text: str,
    lines,
    lineStarts,
    xmlBlocks,
    mdSections,
    offsetToLine: (offset) => offsetToLineIndex(lineStarts, offset),
    getLineFieldId,
    getContainerStats,
  };
}

/**
 * Find enclosing balanced XML/HTML tags around a character span [start, end].
 */
function findEnclosingXmlBlocks(text, start, end, structureIndex = null) {
  const idx = structureIndex || createTextStructureIndex(text);
  const blocks = [];
  for (const b of idx.xmlBlocks) {
    if (b.start <= start && b.end >= end) {
      blocks.push(b);
    }
  }
  blocks.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return blocks;
}

/**
 * Find enclosing Markdown heading sections around [start, end].
 */
function findEnclosingMarkdownSections(text, start, end, structureIndex = null) {
  const idx = structureIndex || createTextStructureIndex(text);
  const sections = [];
  for (const s of idx.mdSections) {
    if (s.start > start) break;
    if (s.start <= start && s.end >= end) {
      sections.push(s);
    }
  }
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

function normalizeFieldLabel(raw, { allowPureNumber = false } = {}) {
  if (!raw) return null;
  const rawTrimmed = String(raw).trim();
  if (!rawTrimmed) return null;
  // Reject URLs, schemes, and ISO date/timestamps before stripping punctuation
  if (/:\/\//.test(rawTrimmed) || /^https?:/i.test(rawTrimmed)) return null;
  if (/^\d{4}-\d{2}-\d{2}(?:[tT\s]\d{1,2}(?::\d{2}(?::\d{2})?)?)?Z?$/i.test(rawTrimmed)) return null;
  const s = rawTrimmed
    .replace(/[*_`~"'[\](){}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 40) return null;
  if (!allowPureNumber && /^[\d\s.,/\\\-+!?#@$%^&*=<>|:;~]+$/.test(s)) return null;
  if (/^[\s.,/\\\-+!?#@$%^&*=<>|:;~]+$/.test(s)) return null;
  if (s.split(' ').length > 4) return null;
  return s.toLowerCase();
}

function extractSingleLineFieldId(line, enclosingTag = '') {
  let trimmed = String(line || '').trim();
  if (!trimmed) return null;

  // Markdown table row: | Key | Value | (timestamps, alignment rows :---, and URLs are rejected)
  const tableMatch = trimmed.match(/^\|\s*([^|\r\n]{1,48}?)\s*\|/);
  if (tableMatch) {
    const cell = normalizeFieldLabel(tableMatch[1]);
    if (cell) return cell;
    return null;
  }

  // Inline XML subtag on the line: <hp>80/100</hp> or <stat name="HP">80</stat>
  const xmlMatch = trimmed.match(/^<([A-Za-z_][\w.:-]{0,47})(\s+[^>]*)?>/);
  if (xmlMatch) {
    const tagLower = xmlMatch[1].toLowerCase();
    const encLower = String(enclosingTag || '').toLowerCase();
    if (!encLower || tagLower !== encLower) {
      const nameAttr = trimmed.match(
        /^<[A-Za-z_][\w.:-]{0,47}[^>]*\b(?:name|key|id)\s*=\s*["']([^"']{1,48})["']/i
      );
      const tagLabel = normalizeFieldLabel(nameAttr ? `${xmlMatch[1]}.${nameAttr[1]}` : xmlMatch[1]);
      if (tagLabel) return tagLabel;
    } else {
      trimmed = trimmed.slice(xmlMatch[0].length).trim();
    }
  }

  // Strip leading blockquote / bullet / numbering markers
  const stripped = trimmed
    .replace(/^(?:>\s*)+/, '')
    .replace(/^(?:[-*•+▪▫◆◇▶▷]|\d+[.)])\s+/, '')
    .trim();

  // Reject standalone URLs or ISO timestamps before key-value split
  if (/^https?:\/\//i.test(stripped)) return null;
  if (/^\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}/.test(stripped)) return null;

  // Key-value delimiter: ":", "：", "=" (avoid URLs like https://)
  const kvMatch = stripped.match(/^([^:=\r\n|]{1,48}?)\s*(?::|：|=)(?!\/\/)/);
  if (kvMatch) {
    const label = normalizeFieldLabel(kvMatch[1]);
    if (label) return label;
  }

  return null;
}

export function extractStableFieldIds(text, options = {}) {
  const enclosingTag = options?.enclosingTag || '';
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 4) return null;
  const ids = [];
  for (const line of lines) {
    const id = extractSingleLineFieldId(line, enclosingTag);
    if (!id) return null;
    ids.push(id);
  }
  return ids;
}

export function extractStableFieldId(text, options = {}) {
  const ids = extractStableFieldIds(text, options);
  if (!ids) return null;
  if (ids.length === 1) return encodeFieldToken(ids[0]);
  return `multi:${ids.map(encodeFieldToken).join(',')}`;
}

/**
 * Single canonical per-field identifier generator shared by L0 single fields, L0 compound edits,
 * L1 paragraphs, and L2/L3 coverage keys so a logical field ALWAYS produces the exact same suffix
 * regardless of which sibling fields changed or which boundary level was chosen.
 */
function describeFieldAtLine(lineIdx, fieldId, containerStats, scopeStartLine = 0) {
  const encFid = encodeFieldToken(fieldId);
  if (!containerStats || containerStats.status !== 'indexed') {
    const rel = Math.max(0, lineIdx - scopeStartLine);
    return {
      fieldId,
      canonicalSuffix: `field:${encFid}:rel${rel}`,
      uniqueness: 'unknown',
      ownerLabel: null,
      ownerDisplayLabel: null,
      ambiguous: true,
    };
  }
  const ow = containerStats.lineOwner.get(lineIdx) || null;
  const owKind = ow ? containerStats.lineOwnerKind.get(lineIdx) || null : null;
  const owDisplay = ow ? containerStats.ownerDisplayByKey.get(ow) || ow : null;
  const subScope = ow ? containerStats.getLineSubScope(lineIdx) : null;
  const subSection = ow ? containerStats.lineSubSection.get(lineIdx) || null : null;
  const count = containerStats.fieldCounts.get(fieldId) || 0;
  // Always scope fields by their structural owner (`[Alice]`, `### Alice`, `**Alice**`, or
  // `Name: Alice`) regardless of whether the enclosing XML container carries an attribute
  // (e.g. `<Party id="red">` is a group container holding multiple `Name:` records, H1-R26).
  if (ow && subScope) {
    const encOwner = encodeFieldToken(ow);
    const scopePrefix = subScope === 'main' ? `owner:${encOwner}` : `owner:${encOwner}:${subScope}`;
    const subKey = `${ow}\0${subScope}\0${fieldId}`;
    const subCount = containerStats.ownerSubScopeFieldCounts.get(subKey) || 0;
    if (subCount === 1) {
      return {
        fieldId,
        canonicalSuffix: `${scopePrefix}:field:${encFid}`,
        uniqueness: count > 1 ? 'duplicate' : 'unique',
        ownerLabel: ow,
        ownerDisplayLabel: owDisplay,
        subParaScope: subScope,
        subSectionDisplayLabel: subSection?.display || null,
        ambiguous: false,
      };
    }
    const subLines = containerStats.ownerSubScopeFieldLines.get(subKey) || [];
    const subOrd = subLines.indexOf(lineIdx);
    const occTag = subOrd >= 0 ? `occ${subOrd}` : `rel${Math.max(0, lineIdx - scopeStartLine)}`;
    return {
      fieldId,
      canonicalSuffix: `${scopePrefix}:field:${encFid}:${occTag}`,
      uniqueness: 'duplicate',
      ownerLabel: ow,
      ownerDisplayLabel: owDisplay,
      subParaScope: subScope,
      subSectionDisplayLabel: subSection?.display || null,
      ambiguous: false,
    };
  }
  if (count <= 1) {
    return {
      fieldId,
      canonicalSuffix: `field:${encFid}`,
      uniqueness: 'unique',
      ownerLabel: ow,
      ownerDisplayLabel: owDisplay,
      subParaScope: subScope,
      subSectionDisplayLabel: subSection?.display || null,
      ambiguous: false,
    };
  }
  const occList = containerStats.fieldLines.get(fieldId) || [];
  const ordIdx = occList.indexOf(lineIdx);
  const occTag = ordIdx >= 0 ? `occ${ordIdx}` : `rel${Math.max(0, lineIdx - scopeStartLine)}`;
  return {
    fieldId,
    canonicalSuffix: `field:${encFid}:${occTag}`,
    uniqueness: 'duplicate',
    ownerLabel: ow,
    ownerDisplayLabel: owDisplay,
    subParaScope: subScope,
    subSectionDisplayLabel: subSection?.display || null,
    ambiguous: false,
  };
}

/**
 * Build deduplicated L0..L4 deterministic candidate boundaries for a changed span in `text`.
 */
export function buildCandidateBoundaries(text, spanStart, spanEnd, options = {}) {
  const fullLen = text.length;
  if (fullLen === 0) return [];

  const forFrozenTailSlot = Boolean(options?.forFrozenTailSlot);
  const structureIndex = options?.structureIndex || createTextStructureIndex(text);
  const lineB = expandLineBounds(text, spanStart, spanEnd);
  const paraB = expandParagraphBounds(text, spanStart, spanEnd);
  const xmlBlocks = findEnclosingXmlBlocks(text, lineB.start, lineB.end, structureIndex);
  const mdSections = findEnclosingMarkdownSections(text, lineB.start, lineB.end, structureIndex);

  // Merge structural containers (XML tags & Markdown sections) ordered smallest -> largest
  const structural = [
    ...xmlBlocks.map((b) => ({
      start: b.start,
      end: b.end,
      startLine: b.startLine,
      endLine: b.endLine,
      label: `<${b.tag}>`,
      enclosingTag: b.tag,
      enclosingHeading: null,
      instanceId: b.instanceId || b.tag,
      ancestorInstanceIds: b.ancestorInstanceIds || [b.instanceId || b.tag],
      displayPath: b.displayPath || `<${b.tag}>`,
      isDistinctInstance: Boolean(b.isDistinctInstance),
    })),
    ...mdSections.map((s) => ({
      start: s.start,
      end: s.end,
      startLine: s.startLine,
      endLine: s.endLine,
      label: `## ${s.heading}`,
      enclosingTag: null,
      enclosingHeading: s.heading,
      instanceId: s.instanceId || s.heading,
      ancestorInstanceIds: [s.instanceId || s.heading],
      displayPath: s.heading,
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
      containerInstanceId: compactStructural[0].instanceId,
      ancestorContainerIds: compactStructural[0].ancestorInstanceIds,
      containerDisplayPath: compactStructural[0].displayPath,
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
      containerInstanceId: compactStructural[1].instanceId,
      ancestorContainerIds: compactStructural[1].ancestorInstanceIds,
      containerDisplayPath: compactStructural[1].displayPath,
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
  const innerContainer = compactStructural[0] || structural[0] || null;
  const scopeStartLine = innerContainer ? innerContainer.startLine : 0;
  const scopeEndLine = innerContainer ? innerContainer.endLine : structureIndex.lines.length - 1;
  const scopeEncTag = innerContainer?.enclosingTag || '';
  const containerStats = structureIndex.getContainerStats(scopeStartLine, scopeEndLine, scopeEncTag);
  const innerAncestors = innerContainer?.ancestorInstanceIds || (innerContainer ? [innerContainer.instanceId] : null);

  for (const c of rawCandidates) {
    const sliced = text.slice(c.start, c.end).trim();
    if (!sliced) continue;
    const spanKey = `${c.start}:${c.end}`;
    const isSubContainer = c.level === 'L0_line' || c.level === 'L1_paragraph';
    const lineStart = structureIndex.offsetToLine(c.start);
    const lineEnd = structureIndex.offsetToLine(Math.max(c.start, c.end - 1));
    const relLineInContainer =
      isSubContainer &&
      innerContainer &&
      innerContainer.start <= c.start &&
      c.end <= innerContainer.end
        ? lineStart - innerContainer.startLine
        : null;

    let fieldIds = null;
    let fieldCanonicalSuffixes = null;
    let fieldUniqueness = null;
    let ownerLabel = null;
    let ownerDisplayLabel = null;
    let ownerFieldUnique = false;
    let ownerUniqueInContainer = false;
    let ownerHeaderInSpan = false;
    let ownerSubParaOrdinal = null;
    let subParaScope = null;
    let subSectionDisplayLabel = null;
    let fieldOccurrenceOrdinal = null;
    let coveredFieldIds = null;
    let coveredFieldSpecs = null;
    let coverageComplete = false;

    if (isSubContainer) {
      // Extract structural owner + precomputed sub-paragraph scope in O(1) per line so owner-headed
      // L1 paragraphs (`[Alice]`) and independent sub-paragraphs (`Inventory`, `Bank`, `Pet`, prose)
      // stay completely isolated without any O(N^2) rescanning (H1-R9, H1-R16, H1-R17).
      if (containerStats.status === 'indexed') {
        const spanOwners = new Set();
        const spanSubScopes = new Set();
        for (let li = lineStart; li <= lineEnd; li++) {
          const trimmed = String(structureIndex.lines[li] || '').trim();
          if (!trimmed) continue;
          const ow = containerStats.lineOwner.get(li);
          if (ow) {
            spanOwners.add(ow);
            const ss = containerStats.getLineSubScope(li);
            if (ss) spanSubScopes.add(ss);
          }
        }
        if (spanOwners.size === 1) {
          const soleOwner = [...spanOwners][0];
          ownerLabel = soleOwner;
          ownerDisplayLabel = containerStats.ownerDisplayByKey.get(soleOwner) || soleOwner;
          ownerUniqueInContainer = (containerStats.ownerHeaderCounts.get(soleOwner) || 0) === 1;
          for (let li = lineStart; li <= lineEnd; li++) {
            const hdr = extractOwnerHeaderInfo(structureIndex.lines[li]);
            if (hdr && hdr.key === soleOwner) {
              ownerHeaderInSpan = true;
              break;
            }
          }
          if (spanSubScopes.size === 1) {
            subParaScope = [...spanSubScopes][0];
            const firstOrd = containerStats.lineSubParaOrdinal.get(lineStart);
            if (!ownerHeaderInSpan && Number.isInteger(firstOrd) && firstOrd >= 1) {
              ownerSubParaOrdinal = firstOrd;
            }
            const subObj = containerStats.lineSubSection.get(lineStart);
            if (subObj?.display) subSectionDisplayLabel = subObj.display;
          }
        }
      }

      fieldIds = extractStableFieldIds(sliced, { enclosingTag: scopeEncTag });
      if (fieldIds && fieldIds.length > 0) {
        // Match each non-empty line in [lineStart..lineEnd] to its exact canonical field descriptor
        const specs = [];
        for (let li = lineStart; li <= lineEnd; li++) {
          const tLine = String(structureIndex.lines[li] || '').trim();
          if (!tLine) continue;
          const fid = structureIndex.getLineFieldId(li, scopeEncTag);
          if (fid) {
            specs.push({
              lineIdx: li,
              ...describeFieldAtLine(li, fid, containerStats, scopeStartLine),
            });
          }
        }
        if (specs.length === fieldIds.length) {
          fieldCanonicalSuffixes = specs.map((s) => s.canonicalSuffix);
          if (containerStats.status !== 'indexed') {
            fieldUniqueness = 'unknown';
          } else {
            const anyDup = specs.some((s) => s.uniqueness === 'duplicate');
            fieldUniqueness = anyDup ? 'duplicate' : 'unique';
            if (anyDup) {
              const firstDup = specs.find((s) => s.uniqueness === 'duplicate') || specs[0];
              if (firstDup.ownerLabel) {
                ownerLabel = firstDup.ownerLabel;
                ownerDisplayLabel = firstDup.ownerDisplayLabel || firstDup.ownerLabel;
                ownerFieldUnique = specs
                  .filter((s) => s.uniqueness === 'duplicate')
                  .every((s) => (containerStats.ownerFieldCounts.get(`${s.ownerLabel}\0${s.fieldId}`) || 0) === 1);
              }
              const occList = containerStats.fieldLines.get(firstDup.fieldId) || [];
              const ordIdx = occList.indexOf(firstDup.lineIdx);
              if (ordIdx >= 0) fieldOccurrenceOrdinal = ordIdx;
            }
          }
        } else {
          fieldUniqueness = containerStats.status !== 'indexed' ? 'unknown' : 'unique';
        }
      }
    }

    // Collect exact canonical per-field coverage specs for this candidate (using the SAME
    // describeFieldAtLine function used by standalone L0 fields!) AND record `coverageComplete`:
    // multi-line / enclosing candidates with >64 fields, >200 lines, OR unlabeled prose lines
    // mark `coverageComplete = false` so L0 <-> L1 transitions conservatively invalidate (H1-R13, H1-R18).
    if (containerStats.status === 'indexed' && lineEnd - lineStart <= 200) {
      const covIds = new Set();
      const covSpecs = new Set();
      let capped = false;
      let hasUnlabeledContentLine = false;
      for (let li = lineStart; li <= lineEnd; li++) {
        const trimmed = String(structureIndex.lines[li] || '').trim();
        if (!trimmed) continue;
        const fid = structureIndex.getLineFieldId(li, scopeEncTag);
        if (fid) {
          const spec = describeFieldAtLine(
            li,
            fid,
            containerStats,
            scopeStartLine
          ).canonicalSuffix;
          if (!covSpecs.has(spec) && covSpecs.size >= 64) {
            capped = true;
            break;
          }
          covIds.add(fid);
          covSpecs.add(spec);
        } else if (
          !extractOwnerHeaderInfo(trimmed) &&
          !containerStats.subSectionHeaderLines?.has(li) &&
          !/^<\/?[A-Za-z가-힣_]/.test(trimmed)
        ) {
          hasUnlabeledContentLine = true;
        }
      }
      const isEnclosingOrMultiLine = c.level !== 'L0_line' || lineEnd > lineStart;
      coverageComplete = !capped && (!isEnclosingOrMultiLine || (covIds.size > 0 && !hasUnlabeledContentLine));
      if (covIds.size > 0) coveredFieldIds = [...covIds];
      if (covSpecs.size > 0) coveredFieldSpecs = [...covSpecs];
    }

    let scopeSnapshot = null;
    if (isSubContainer) {
      if (containerStats.status !== 'indexed') {
        scopeSnapshot = {
          containerInstanceId: innerContainer?.instanceId || null,
          ownerCoverage: 'unknown',
          activeOwners: null,
          ...(ownerLabel ? { ownerLabel, subScopeCoverage: 'unknown', activeOwnerSubScopes: null } : {}),
        };
      } else {
        const ownerCoverage = containerStats.ownerDisplayByKey.size <= 64 ? 'complete' : 'overflow';
        const activeOwners =
          ownerCoverage === 'complete' ? [...containerStats.ownerDisplayByKey.keys()] : null;
        let subScopeCoverage = null;
        let activeOwnerSubScopes = null;
        if (ownerLabel) {
          const subSet = containerStats.ownerActiveSubScopes?.get(ownerLabel);
          if (!subSet) {
            subScopeCoverage = 'complete';
            activeOwnerSubScopes = [];
          } else if (subSet.size <= 64) {
            subScopeCoverage = 'complete';
            activeOwnerSubScopes = [...subSet];
          } else {
            subScopeCoverage = 'overflow';
            activeOwnerSubScopes = null;
          }
        }
        scopeSnapshot = {
          containerInstanceId: innerContainer?.instanceId || null,
          ownerCoverage,
          activeOwners,
          ...(ownerLabel ? { ownerLabel, subScopeCoverage, activeOwnerSubScopes } : {}),
        };
      }
    }

    const candidate = {
      level: c.level,
      start: c.start,
      end: c.end,
      text: sliced,
      description: `${c.description} (${sliced.length} chars)`,
      enclosingTag: c.enclosingTag || null,
      enclosingHeading: c.enclosingHeading || null,
      containerInstanceId: c.containerInstanceId || (isSubContainer ? innerContainer?.instanceId || null : null),
      ancestorContainerIds: c.ancestorContainerIds || (isSubContainer ? innerAncestors : null),
      containerDisplayPath: c.containerDisplayPath || (isSubContainer ? innerContainer?.displayPath || null : null),
      containerLineCount: scopeEndLine - scopeStartLine + 1,
      lineStart,
      ...(relLineInContainer !== null ? { relLineInContainer } : {}),
      ...(fieldIds ? { fieldIds } : {}),
      ...(fieldCanonicalSuffixes ? { fieldCanonicalSuffixes } : {}),
      ...(fieldUniqueness ? { fieldUniqueness } : {}),
      ...(fieldUniqueness === 'duplicate' ? { fieldDuplicateInContainer: true } : {}),
      ...(scopeSnapshot ? { scopeSnapshot } : {}),
      ...(ownerLabel
        ? {
            ownerLabel,
            ownerDisplayLabel,
            ownerFieldUnique,
            ownerUniqueInContainer,
            ownerHeaderInSpan,
            ...(ownerSubParaOrdinal !== null ? { ownerSubParaOrdinal } : {}),
            ...(subParaScope ? { subParaScope } : {}),
            ...(subSectionDisplayLabel ? { subSectionDisplayLabel } : {}),
          }
        : {}),
      ...(fieldOccurrenceOrdinal !== null ? { fieldOccurrenceOrdinal } : {}),
      ...(coveredFieldIds ? { coveredFieldIds } : {}),
      ...(coveredFieldSpecs ? { coveredFieldSpecs } : {}),
      coverageComplete,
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

function diffLineRange(aLines, bLines, bOffsets, bStrLen, aStart, aEnd, bStart, bEnd, depth = 0) {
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
        afterStart: startOff,
        afterEnd: endOff,
        aLineStart: sA,
        aLineEnd: eA,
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
              ...diffLineRange(aLines, bLines, bOffsets, bStrLen, curA, anc.aIdx, curB, anc.bIdx, depth + 1)
            );
          }
          curA = anc.aIdx + 1;
          curB = anc.bIdx + 1;
        }
        if (eA > curA || eB > curB) {
          splitHunks.push(
            ...diffLineRange(aLines, bLines, bOffsets, bStrLen, curA, eA, curB, eB, depth + 1)
          );
        }
        return splitHunks;
      }
    }
    const startOff = bOffsets[sB].start;
    const endOff = bOffsets[eB - 1].end;
    return [
      {
        changeKind: 'modified',
        beforeText: aLines.slice(sA, eA).join('\n'),
        afterText: bLines.slice(sB, eB).join('\n'),
        afterStart: startOff,
        afterEnd: endOff,
        aLineStart: sA,
        aLineEnd: eA,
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
  let curA = sA;
  let curB = sB;
  while (k < ops.length) {
    if (ops[k].type === 'eq') {
      curA = ops[k].aIdx + 1;
      curB = ops[k].bIdx + 1;
      k += 1;
      continue;
    }
    const hunkStartA = curA;
    const hunkStartB = curB;
    const delLines = [];
    const delIndices = [];
    const insIndices = [];
    while (k < ops.length) {
      if (ops[k].type === 'del') {
        delLines.push(aLines[ops[k].aIdx]);
        delIndices.push(ops[k].aIdx);
        curA = ops[k].aIdx + 1;
        k += 1;
      } else if (ops[k].type === 'ins') {
        insIndices.push(ops[k].bIdx);
        curB = ops[k].bIdx + 1;
        k += 1;
      } else if (
        k + 1 < ops.length &&
        ops[k + 1].type !== 'eq' &&
        !bLines[ops[k].bIdx].trim()
      ) {
        // Bridge single blank line between adjacent changes
        delLines.push(aLines[ops[k].aIdx]);
        delIndices.push(ops[k].aIdx);
        insIndices.push(ops[k].bIdx);
        curA = ops[k].aIdx + 1;
        curB = ops[k].bIdx + 1;
        k += 1;
      } else {
        break;
      }
    }

    const aStartLine = delIndices.length > 0 ? delIndices[0] : Math.min(aLines.length, hunkStartA);
    const aEndLine = delIndices.length > 0 ? delIndices[delIndices.length - 1] + 1 : aStartLine;
    const bStartLine = insIndices.length > 0 ? insIndices[0] : Math.min(bLines.length, hunkStartB);
    const bEndLine = insIndices.length > 0 ? insIndices[insIndices.length - 1] + 1 : bStartLine;
    const afterStart =
      insIndices.length > 0
        ? bOffsets[bStartLine].start
        : bStartLine < bOffsets.length
          ? bOffsets[bStartLine].start
          : bStrLen;
    const afterEnd = insIndices.length > 0 ? bOffsets[bEndLine - 1].end : afterStart;

    hunks.push({
      changeKind: delLines.length === 0 ? 'added' : insIndices.length === 0 ? 'removed' : 'modified',
      beforeText: delLines.join('\n'),
      afterText: insIndices.map((idx) => bLines[idx]).join('\n'),
      afterStart,
      afterEnd,
      aLineStart: aStartLine,
      aLineEnd: aEndLine,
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

  const bOffsets = [];
  let off = 0;
  for (const l of bLines) {
    bOffsets.push({ start: off, end: off + l.length });
    off += l.length + 1;
  }

  return diffLineRange(aLines, bLines, bOffsets, bStr.length, 0, aLines.length, 0, bLines.length, 0);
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

function findInnermostStructuralContainer(text, idx, startOff, endOff) {
  const xmls = findEnclosingXmlBlocks(text, startOff, endOff, idx);
  const mds = findEnclosingMarkdownSections(text, startOff, endOff, idx);
  const list = [
    ...xmls.map((b) => ({
      start: b.start,
      end: b.end,
      startLine: b.startLine,
      endLine: b.endLine,
      enclosingTag: b.tag,
      enclosingHeading: null,
      instanceId: b.instanceId || b.tag,
      ancestorInstanceIds: b.ancestorInstanceIds || [b.instanceId || b.tag],
      displayPath: b.displayPath || `<${b.tag}>`,
    })),
    ...mds.map((s) => ({
      start: s.start,
      end: s.end,
      startLine: s.startLine,
      endLine: s.endLine,
      enclosingTag: null,
      enclosingHeading: s.heading,
      instanceId: s.instanceId || s.heading,
      ancestorInstanceIds: [s.instanceId || s.heading],
      displayPath: s.heading,
    })),
  ].sort((a, b) => (a.end - a.start) - (b.end - b.start));
  return list[0] || null;
}

function extractFieldDisplayName(line, fallbackFid) {
  const trimmed = String(line || '').trim();
  const kv = trimmed.match(/^(?:[-*•+]\s*)?(?:\*\*|__)?([A-Za-z가-힣_][^:=<>]{0,36}?)(?:\*\*|__)?\s*[:=]/);
  if (kv && kv[1]) return kv[1].trim();
  const xmlAttr = trimmed.match(/^<([A-Za-z가-힣_][\w가-힣.-]*)\b[^>]*\b(?:name|id|key)\s*=\s*["']([^"']{1,40})["']/i);
  if (xmlAttr && xmlAttr[2]) return `${xmlAttr[1]}[${xmlAttr[2].trim()}]`;
  return fallbackFid;
}

/**
 * Build (lazily memoized on `structureIndex`) the complete map of container-scoped field
 * canonical suffixes across an entire message so cross-hunk field moves (`-MP: 20` ... `+MP: 21`)
 * are distinguished from true field deletions (H1-R44).
 */
function getMessageScopedFieldSet(text, structureIndex) {
  if (!structureIndex) {
    return {
      scopedSpecs: new Set(),
      unindexedScopes: new Set(),
      fieldBaseCounts: new Map(),
      specsByBaseKey: new Map(),
      linesByBaseKey: new Map(),
      trimmedLines: new Set(),
      trimmedLinesByOwnerSubScope: new Map(),
      ownersByScope: new Map(),
    };
  }
  if (structureIndex._fullScopedFieldSet) return structureIndex._fullScopedFieldSet;
  const scopedSpecs = new Set();
  const unindexedScopes = new Set();
  const fieldBaseCounts = new Map();
  const specsByBaseKey = new Map();
  const linesByBaseKey = new Map();
  const trimmedLines = new Set();
  const trimmedLinesByOwnerSubScope = new Map();
  const ownersByScope = new Map();
  for (let li = 0; li < structureIndex.lines.length; li++) {
    const trimmed = String(structureIndex.lines[li] || '').trim();
    if (!trimmed) continue;
    trimmedLines.add(trimmed);
    const cont = findLineStructuralContainer(text, structureIndex, li);
    const scopeId = cont?.instanceId || '';
    const sLine = cont ? cont.startLine : 0;
    const eLine = cont ? cont.endLine : structureIndex.lines.length - 1;
    const encTag = cont?.enclosingTag || '';
    const stats = structureIndex.getContainerStats(sLine, eLine, encTag);
    if (stats.status !== 'indexed') {
      unindexedScopes.add(scopeId);
      continue;
    }
    const lineOw = stats.lineOwner.get(li) || '';
    if (lineOw) {
      let owSet = ownersByScope.get(scopeId);
      if (!owSet) {
        owSet = new Set();
        ownersByScope.set(scopeId, owSet);
      }
      owSet.add(lineOw);
    }
    const fid = structureIndex.getLineFieldId(li, encTag);
    if (fid) {
      const spec = describeFieldAtLine(li, fid, stats, sLine).canonicalSuffix;
      scopedSpecs.add(`${scopeId}\0${spec}`);
      const ow = lineOw;
      const ss = ow ? stats.getLineSubScope(li) || '' : '';
      const baseKey = `${scopeId}\0${ow}\0${ss}\0${fid}`;
      fieldBaseCounts.set(baseKey, (fieldBaseCounts.get(baseKey) || 0) + 1);
      let spSet = specsByBaseKey.get(baseKey);
      if (!spSet) {
        spSet = new Set();
        specsByBaseKey.set(baseKey, spSet);
      }
      spSet.add(spec);
      let lineArr = linesByBaseKey.get(baseKey);
      if (!lineArr) {
        lineArr = [];
        linesByBaseKey.set(baseKey, lineArr);
      }
      lineArr.push({ spec, trimmed, lineIdx: li, fid, scopeId, ow, ss });
      const ownerSubTrimKey = `${ow}\0${ss}\0${trimmed}`;
      let ownerSubScopes = trimmedLinesByOwnerSubScope.get(ownerSubTrimKey);
      if (!ownerSubScopes) {
        ownerSubScopes = new Set();
        trimmedLinesByOwnerSubScope.set(ownerSubTrimKey, ownerSubScopes);
      }
      ownerSubScopes.add(scopeId);
    }
  }
  const result = {
    scopedSpecs,
    unindexedScopes,
    fieldBaseCounts,
    specsByBaseKey,
    linesByBaseKey,
    trimmedLines,
    trimmedLinesByOwnerSubScope,
    ownersByScope,
  };
  structureIndex._fullScopedFieldSet = result;
  return result;
}

/**
 * Produce a concise excerpt for a removed narrative or repeated-field line that stays guaranteed
 * distinct from any surviving/sibling line sharing the same prefix & suffix (H1-R68, H2-R10).
 */
function buildDistinguishingLineExcerpt(rawLine, comparisonIterable = null, maxLen = 120) {
  const clean = String(rawLine || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const defaultExcerpt = `${clean.slice(0, 84)}…${clean.slice(-28)}`;
  if (!comparisonIterable) return defaultExcerpt;
  const colliders = [];
  for (const rawOther of comparisonIterable) {
    const other = String(rawOther || '').replace(/\s+/g, ' ').trim();
    if (!other || other === clean || other.length <= maxLen) continue;
    const otherDefault = `${other.slice(0, 84)}…${other.slice(-28)}`;
    if (otherDefault === defaultExcerpt) {
      colliders.push(other);
      if (colliders.length >= 8) break;
    }
  }
  if (colliders.length === 0) return defaultExcerpt;
  if (clean.length <= 220) return clean;
  let firstDiff = clean.length;
  let lastDiff = 0;
  for (const other of colliders) {
    const minLen = Math.min(clean.length, other.length);
    let dStart = 0;
    while (dStart < minLen && clean.charCodeAt(dStart) === other.charCodeAt(dStart)) dStart += 1;
    let dEndFromRight = 0;
    while (
      dEndFromRight < minLen - dStart &&
      clean.charCodeAt(clean.length - 1 - dEndFromRight) ===
        other.charCodeAt(other.length - 1 - dEndFromRight)
    ) {
      dEndFromRight += 1;
    }
    if (dStart < firstDiff) firstDiff = dStart;
    const curEnd = clean.length - dEndFromRight;
    if (curEnd > lastDiff) lastDiff = curEnd;
  }
  const midStart = Math.max(24, firstDiff - 14);
  const midEnd = Math.min(clean.length - 20, Math.max(midStart + 24, lastDiff + 14));
  const midSlice = clean.slice(midStart, Math.min(midEnd, midStart + 72));
  return `${clean.slice(0, 24)}…${midSlice}…${clean.slice(-20)}`;
}

function extractLeadingNarrativeToken(line) {
  const m = String(line || '')
    .trim()
    .match(/^(?:[-*•]\s+)?(\[[^\[\]]{1,48}\]|\([^()]{1,48}\)|#?\d+[.)]|\w{1,24}:)/);
  return m ? m[1].toLowerCase() : '';
}

function narrativeLineSimilarity(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return 0;
  if (sa === sb) return 1000;
  const tokA = extractLeadingNarrativeToken(sa);
  const tokB = extractLeadingNarrativeToken(sb);
  let score = 0;
  if (tokA && tokB && tokA === tokB) score += 200;
  const wa = new Set(sa.toLowerCase().split(/\s+/).filter(Boolean));
  const wb = new Set(sb.toLowerCase().split(/\s+/).filter(Boolean));
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  const denom = wa.size + wb.size;
  if (denom > 0) score += Math.round((100 * 2 * shared) / denom);
  return score;
}

/**
 * Detect in O(n) time whether repeated occurrences of the same `(scope, owner, subScope, fid)`
 * field shifted correspondence even when net cardinality stayed equal (e.g. `Tag: A, B, C` ->
 * `Tag: A, C, D` or `Tag: A, B, C` -> `Tag: B, A, C`), so stale `occN` ledger refs are retired
 * without cubic scaling on large repeated field lists (H1-R54, H1-R61).
 */
function hasDuplicateCorrespondenceShift(prevList, currList) {
  if (!Array.isArray(prevList) || !Array.isArray(currList)) return false;
  if (prevList.length !== currList.length) {
    return prevList.length > 1 || currList.length > 1;
  }
  const n = prevList.length;
  if (n <= 1) return false;
  let anyMismatch = false;
  for (let i = 0; i < n; i++) {
    if (prevList[i].trimmed !== currList[i].trimmed) {
      anyMismatch = true;
      break;
    }
  }
  if (!anyMismatch) return false;
  const prevSet = new Set();
  const currSet = new Set();
  for (let i = 0; i < n; i++) {
    prevSet.add(prevList[i].trimmed);
    currSet.add(currList[i].trimmed);
  }
  // Because `pTxt !== cTxt` whenever index `i` differs, `currList[i].trimmed !== pTxt` and
  // `prevList[i].trimmed !== cTxt`, so membership in `currSet`/`prevSet` guarantees a match at `j !== i`.
  for (let i = 0; i < n; i++) {
    const pTxt = prevList[i].trimmed;
    const cTxt = currList[i].trimmed;
    if (pTxt === cTxt) continue;
    if (currSet.has(pTxt) || prevSet.has(cTxt)) {
      return true;
    }
  }
  return false;
}

/**
 * Memoized O(1)-amortized correspondence-shift lookup per `(prevStructureIndex, currStructureIndex, baseKey)`
 * so 500+ repeated field lines evaluate `hasDuplicateCorrespondenceShift` once per logical base key (H1-R61).
 */
function isDuplicateBaseKeyShifted(prevStructureIndex, currStructureIndex, prevMsgFields, currMsgFields, baseCountKey) {
  let byCurr = prevStructureIndex._dupShiftCache;
  if (!byCurr) {
    byCurr = new WeakMap();
    prevStructureIndex._dupShiftCache = byCurr;
  }
  let keyCache = byCurr.get(currStructureIndex);
  if (!keyCache) {
    keyCache = new Map();
    byCurr.set(currStructureIndex, keyCache);
  }
  if (keyCache.has(baseCountKey)) {
    return keyCache.get(baseCountKey);
  }
  const shifted = hasDuplicateCorrespondenceShift(
    prevMsgFields.linesByBaseKey.get(baseCountKey),
    currMsgFields.linesByBaseKey.get(baseCountKey)
  );
  keyCache.set(baseCountKey, shifted);
  return shifted;
}

function getStructureScopeIdSet(structureIndex) {
  if (!structureIndex) return new Set();
  if (structureIndex._scopeIdSet) return structureIndex._scopeIdSet;
  const s = new Set();
  for (const b of structureIndex.xmlBlocks || []) s.add(b.instanceId || b.tag);
  for (const md of structureIndex.mdSections || []) s.add(md.instanceId || md.heading);
  structureIndex._scopeIdSet = s;
  return s;
}

function mergeRemovedMetas(primary, secondary) {
  if (!primary) return secondary || null;
  if (!secondary) return primary;
  const pScopes = [primary, ...(Array.isArray(primary.extraScopes) ? primary.extraScopes : [])];
  const sScopes = [secondary, ...(Array.isArray(secondary.extraScopes) ? secondary.extraScopes : [])];
  const combined = [...pScopes, ...sScopes].map((s) => {
    const { extraScopes, ...rest } = s;
    return rest;
  });
  if (combined.length === 1) return combined[0];
  return { ...combined[0], extraScopes: combined.slice(1) };
}

/**
 * Reconcile confirmed net deletion counts ONCE per `(message, baseCountKey)` across ALL hunks
 * of a single modified message so split deletion+edit hunks (e.g. `-Tag: A` + `Tag: C -> Tag: C2`,
 * or two `-Tag` hunks with one `+Tag` elsewhere) never double-claim the same message-level
 * net deletion allowance (H1-R62).
 */
function reconcileMessageHunkRemovalCounts(msgHunks) {
  if (!Array.isArray(msgHunks) || msgHunks.length === 0) return;

  const trackedScopes = [];
  const remainingBudget = new Map(); // baseCountKey -> net message deletion cap

  for (let hIdx = 0; hIdx < msgHunks.length; hIdx++) {
    const hunk = msgHunks[hIdx];
    const rm = hunk?.removedMeta;
    if (!rm) continue;
    const scopeList = [rm, ...(Array.isArray(rm.extraScopes) ? rm.extraScopes : [])];
    for (let sIdx = 0; sIdx < scopeList.length; sIdx++) {
      const sc = scopeList[sIdx];
      if (!sc || !Array.isArray(sc._deletionClaims)) continue;
      if (!sc.suppressRemovalNotice) {
        for (const cl of sc._deletionClaims) {
          if (cl.msgNetDelCap > 0 && !remainingBudget.has(cl.baseCountKey)) {
            remainingBudget.set(cl.baseCountKey, cl.msgNetDelCap);
          }
          cl.allocated = 0;
        }
      }
      trackedScopes.push({
        hIdx,
        sIdx,
        isPureRemoved: hunk.changeKind === 'removed',
        sc,
      });
    }
  }

  if (trackedScopes.length === 0) return;

  // Allocate pure `removed` hunks first, then `modified` hunks with positive local net deletion
  const ordered = [...trackedScopes].sort(
    (a, b) => Number(b.isPureRemoved) - Number(a.isPureRemoved) || a.hIdx - b.hIdx || a.sIdx - b.sIdx
  );

  // Pass 1: Strict local net deletion allocation (`localNetDel > 0`)
  for (const entry of ordered) {
    if (entry.sc.suppressRemovalNotice) continue;
    for (const cl of entry.sc._deletionClaims) {
      if (cl.localNetDel <= 0) continue;
      const rem = remainingBudget.get(cl.baseCountKey) || 0;
      if (rem <= 0) continue;
      const alloc = Math.min(cl.localNetDel, rem);
      cl.allocated += alloc;
      remainingBudget.set(cl.baseCountKey, rem - alloc);
    }
  }

  // Pass 2: Fallback allocation when an owner/container header shift left positive message-level
  // net deletion budget that exceeded individual hunks' local net shrink
  for (const entry of ordered) {
    if (entry.sc.suppressRemovalNotice) continue;
    for (const cl of entry.sc._deletionClaims) {
      const rem = remainingBudget.get(cl.baseCountKey) || 0;
      const avail = Math.max(0, cl.prevHunkCount - cl.allocated);
      if (rem <= 0 || avail <= 0) continue;
      const alloc = Math.min(avail, rem);
      cl.allocated += alloc;
      remainingBudget.set(cl.baseCountKey, rem - alloc);
    }
  }

  // Finalize per-scope totals, field names, and suppression flags; strip transient claim fields
  for (const { sc } of trackedScopes) {
    const claims = sc._deletionClaims;
    const sawOtherNonField = Boolean(sc._sawOtherNonFieldRemoval);
    delete sc._deletionClaims;
    delete sc._sawOtherNonFieldRemoval;
    if (sc.suppressRemovalNotice) continue;

    let totalAllocated = 0;
    const names = [];
    const seenLabels = new Set();
    for (const cl of claims) {
      if (cl.allocated <= 0) continue;
      totalAllocated += cl.allocated;
      const candidateLabels =
        Array.isArray(cl.repeatedDisplayNames) && cl.repeatedDisplayNames.length > 0
          ? cl.repeatedDisplayNames
          : [cl.displayName];
      for (const lbl of candidateLabels) {
        if (!lbl || seenLabels.has(lbl)) continue;
        seenLabels.add(lbl);
        if (names.length < 12) names.push(lbl);
      }
    }

    sc.removedFieldTotalCount = totalAllocated;
    sc.removedFieldNames = names.length > 0 ? names : null;
    if (totalAllocated === 0 && !sawOtherNonField && sc.removedFieldCoverage !== 'unknown') {
      sc.suppressRemovalNotice = true;
    }
  }
}

function buildCurrContainerScopeSnapshot(currText, currStructureIndex, pCont, removedOwnersMap, fallbackCurrPos) {
  let currCont = null;
  if (pCont?.instanceId) {
    const matchXml = currStructureIndex.xmlBlocks.find(
      (b) => (b.instanceId || b.tag) === pCont.instanceId
    );
    if (matchXml) {
      currCont = {
        startLine: matchXml.startLine,
        endLine: matchXml.endLine,
        enclosingTag: matchXml.tag,
        instanceId: matchXml.instanceId || matchXml.tag,
      };
    } else {
      const matchMd = currStructureIndex.mdSections.find(
        (s) => (s.instanceId || s.heading) === pCont.instanceId
      );
      if (matchMd) {
        currCont = {
          startLine: matchMd.startLine,
          endLine: matchMd.endLine,
          enclosingTag: null,
          instanceId: matchMd.instanceId || matchMd.heading,
        };
      }
    }
  } else if (!pCont) {
    const pos = Math.max(0, Math.min(currText.length, Number(fallbackCurrPos) || 0));
    currCont = findInnermostStructuralContainer(currText, currStructureIndex, pos, pos);
  }
  const cStartLine = currCont ? currCont.startLine : 0;
  const cEndLine = currCont ? currCont.endLine : Math.max(0, currStructureIndex.lines.length - 1);
  const cEncTag = currCont?.enclosingTag || '';
  const currStats = currStructureIndex.getContainerStats(cStartLine, cEndLine, cEncTag);
  const snapContainerId = pCont?.instanceId || currCont?.instanceId || null;
  if (currStats.status !== 'indexed') {
    return {
      containerInstanceId: snapContainerId,
      ownerCoverage: 'unknown',
      activeOwners: null,
    };
  }
  const ownerCoverage = currStats.ownerDisplayByKey.size <= 64 ? 'complete' : 'overflow';
  const activeOwners =
    ownerCoverage === 'complete' ? [...currStats.ownerDisplayByKey.keys()] : null;
  const subScopesByOwner = {};
  for (const ow of removedOwnersMap.keys()) {
    const subSet = currStats.ownerActiveSubScopes?.get(ow);
    if (!subSet) {
      subScopesByOwner[ow] = { coverage: 'complete', activeSubScopes: [] };
    } else if (subSet.size <= 64) {
      subScopesByOwner[ow] = { coverage: 'complete', activeSubScopes: [...subSet] };
    } else {
      subScopesByOwner[ow] = { coverage: 'overflow', activeSubScopes: null };
    }
  }
  return {
    containerInstanceId: snapContainerId,
    ownerCoverage,
    activeOwners,
    ...(Object.keys(subScopesByOwner).length > 0 ? { subScopesByOwner } : {}),
  };
}

function isPureStructuralDelimiterLine(trimmed) {
  if (!trimmed) return true;
  if (/^<\/?[A-Za-z가-힣_][\w가-힣.:-]*(?:\s+[^<>]*)?\/?>$/.test(trimmed)) return true;
  if (/^\[([^\[\]\r\n]{1,48})\]\s*:?\s*$/.test(trimmed)) return true;
  return false;
}

function inspectRemovedSpan(prevText, prevStructureIndex, currText, currStructureIndex, th, options = null) {
  if (!prevStructureIndex || !currStructureIndex) return null;
  const aStartLine = Number.isInteger(th.aLineStart) ? Math.max(0, th.aLineStart) : 0;
  const aEndLineExcl = Number.isInteger(th.aLineEnd) ? Math.max(aStartLine + 1, th.aLineEnd) : aStartLine + 1;
  const aEndLine = Math.min(prevStructureIndex.lines.length - 1, aEndLineExcl - 1);
  if (aStartLine > aEndLine || prevStructureIndex.lines.length === 0) return null;

  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const currScopeIds = getStructureScopeIdSet(currStructureIndex);
  const claimedDisappearedContainerIds = options?.claimedDisappearedContainerIds || null;
  const groupsByContainer = new Map();
  const getOrCreateContainerGroup = (pCont) => {
    const scopeKey = pCont?.instanceId || '';
    let g = groupsByContainer.get(scopeKey);
    if (!g) {
      g = {
        pCont: pCont || null,
        enclosingTag: pCont?.enclosingTag || null,
        enclosingHeading: pCont?.enclosingHeading || null,
        containerInstanceId: pCont?.instanceId || null,
        explicitRootScope: !pCont,
        ancestorContainerIds: pCont?.ancestorInstanceIds || null,
        containerDisplayPath: pCont?.displayPath || null,
        removedOwnersMap: new Map(),
        removedSubLabels: new Set(),
        removedSubScopes: new Set(),
        removedFieldSpecs: new Set(),
        retiredBaseKeys: new Set(),
        removedFieldNamesSet: new Set(),
        removedFieldNames: [],
        removedNarrativeLines: [],
        removedNarrativeTotalCount: 0,
        removedNarrativeAmbiguous: false,
        hunkDeletedLinesByBaseKey: new Map(),
        netDeletedCapByBaseKey: new Map(),
        claimMetaByBaseKey: new Map(),
        overflow: false,
        unindexed: false,
        sawAnyRemovedLine: false,
        sawAnyUnsurvivedLine: false,
        sawNonFieldRemovedLine: false,
        survivedMovedFieldCount: 0,
        onlyAlreadyClaimedWrapper: false,
      };
      groupsByContainer.set(scopeKey, g);
    }
    return g;
  };

  const inspectedLines = new Set();
  const disappearedContainers = new Map();
  const inspectLine = (li, { fromWrapperBoundary = false } = {}) => {
    if (inspectedLines.has(li)) return;
    inspectedLines.add(li);
    const trimmed = String(prevStructureIndex.lines[li] || '').trim();
    if (!trimmed) return;
    const pCont = findLineStructuralContainer(prevText, prevStructureIndex, li);
    if (
      pCont &&
      pCont.instanceId &&
      (li === pCont.startLine || li === pCont.endLine) &&
      !disappearedContainers.has(pCont.instanceId)
    ) {
      if (!currScopeIds.has(pCont.instanceId)) {
        if (claimedDisappearedContainerIds?.has(pCont.instanceId)) {
          // This container's full interior was already inspected and notified by an earlier
          // pure-removal hunk (e.g. `<box id="A">` already covered `</box>`, H1-R64).
          const g = getOrCreateContainerGroup(pCont);
          if (!g.sawAnyRemovedLine) {
            g.onlyAlreadyClaimedWrapper = true;
          }
          return;
        }
        disappearedContainers.set(pCont.instanceId, pCont);
        claimedDisappearedContainerIds?.add(pCont.instanceId);
      }
    }
    const g = getOrCreateContainerGroup(pCont);
    g.onlyAlreadyClaimedWrapper = false;
    g.sawAnyRemovedLine = true;
    const pScopeId = pCont?.instanceId || '';
    const pStartLine = pCont ? pCont.startLine : 0;
    const pEndLine = pCont ? pCont.endLine : prevStructureIndex.lines.length - 1;
    const pEncTag = pCont?.enclosingTag || '';
    const pStats = prevStructureIndex.getContainerStats(pStartLine, pEndLine, pEncTag);
    if (pStats.status !== 'indexed') {
      g.unindexed = true;
      g.sawAnyUnsurvivedLine = true;
      g.sawNonFieldRemovedLine = true;
      return;
    }
    const fid = prevStructureIndex.getLineFieldId(li, pEncTag);
    // Moving an existing owner header (`[Bob]`) upward/downward across fields leaves `[Bob]` active
    // inside the same surviving container: do NOT emit a false `[Bob]` deactivation notice (H1-R66).
    if (!fid && !fromWrapperBoundary) {
      const movedHdr = extractOwnerHeaderInfo(trimmed);
      if (movedHdr && currMsgFields.ownersByScope.get(pScopeId)?.has(movedHdr.key)) {
        g.survivedMovedFieldCount += 1;
        return;
      }
    }
    const ow = pStats.lineOwner.get(li);
    if (ow && !g.removedOwnersMap.has(ow)) {
      g.removedOwnersMap.set(ow, pStats.ownerDisplayByKey.get(ow) || ow);
    }
    if (ow) {
      const ss = pStats.getLineSubScope(li);
      if (ss) g.removedSubScopes.add(ss);
    }
    const subObj = pStats.lineSubSection.get(li);
    if (subObj?.display) g.removedSubLabels.add(subObj.display);
    if (fid) {
      const spec = describeFieldAtLine(li, fid, pStats, pStartLine).canonicalSuffix;
      const ss = ow ? pStats.getLineSubScope(li) || '' : '';
      const baseCountKey = `${pScopeId}\0${ow || ''}\0${ss}\0${fid}`;
      const prevLogicalCount = prevMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
      const currLogicalCount = currMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
      const cardinalityChanged =
        (prevLogicalCount > 1 || currLogicalCount > 1) && currLogicalCount !== prevLogicalCount;
      // Any pure-removed occurrence of a repeated field (`prevLogicalCount > 1 || currLogicalCount > 1`)
      // shifts duplicate occurrence ordinals even when another hunk re-adds an occurrence to keep
      // net cardinality equal (e.g. `Tag: A, B, C` -> `Tag: A, C, D`, H1-R54).
      const duplicateShifted =
        cardinalityChanged ||
        (!fromWrapperBoundary && (prevLogicalCount > 1 || currLogicalCount > 1));
      // Reconcile pure-removal field survival across the whole message so moving a unique field
      // (`-MP: 20` ... `+MP: 21`) never emits a contradictory deletion notice (H1-R51),
      // while duplicate-field contraction or equal-cardinality shifts retire all prior occurrence
      // keys without conflating retired specs with confirmed deletion counts (H1-R49, H1-R54, H1-R57).
      if (
        !duplicateShifted &&
        currMsgFields.scopedSpecs.has(`${pScopeId}\0${spec}`) &&
        currLogicalCount >= prevLogicalCount
      ) {
        if (!fromWrapperBoundary) g.survivedMovedFieldCount += 1;
        return;
      }
      if (!fromWrapperBoundary && currLogicalCount < prevLogicalCount) {
        g.sawAnyUnsurvivedLine = true;
      }
      // Only treat an interior line from a deleted container wrapper as migrated-in-place when
      // a line with the SAME `(owner, subScope)` survives inside a valid ancestor container
      // (e.g. unwrapping unowned `<box id="A">HP: 10</box>` -> root `HP: 10`, H1-R46), NEVER
      // when ownership transferred to a different owner like `[Alice]` -> `[Bob]` (H1-R64).
      let sameOwnerAncestorSurvived = false;
      if (fromWrapperBoundary) {
        const destScopes = currMsgFields.trimmedLinesByOwnerSubScope.get(`${ow || ''}\0${ss}\0${trimmed}`);
        if (destScopes && destScopes.size > 0) {
          const prevAncestors = Array.isArray(pCont?.ancestorInstanceIds) ? pCont.ancestorInstanceIds : [];
          for (const dScope of destScopes) {
            if (dScope === '' || prevAncestors.includes(dScope)) {
              sameOwnerAncestorSurvived = true;
              break;
            }
          }
        }
      }
      const migratedInteriorSurvived =
        (fromWrapperBoundary && sameOwnerAncestorSurvived) ||
        (!fromWrapperBoundary && currLogicalCount >= prevLogicalCount && currLogicalCount > 0);
      if (duplicateShifted) {
        if (!g.retiredBaseKeys.has(baseCountKey)) {
          g.retiredBaseKeys.add(baseCountKey);
          for (const sp of prevMsgFields.specsByBaseKey.get(baseCountKey) || [spec]) {
            if (g.removedFieldSpecs.has(sp)) continue;
            if (g.removedFieldSpecs.size >= 64) {
              g.overflow = true;
              break;
            }
            g.removedFieldSpecs.add(sp);
          }
        }
      } else if (!g.removedFieldSpecs.has(spec)) {
        if (g.removedFieldSpecs.size >= 64) {
          g.overflow = true;
        } else {
          g.removedFieldSpecs.add(spec);
        }
      }
      if (!migratedInteriorSurvived) {
        const netDeletedCap = Math.max(0, prevLogicalCount - currLogicalCount);
        const rawDisplayName = extractFieldDisplayName(trimmed, fid);
        let displayName = rawDisplayName;
        const isPartialRepeatedDeletion = prevLogicalCount > 1 && currLogicalCount > 0;
        if (isPartialRepeatedDeletion) {
          const siblingLines = (currMsgFields.linesByBaseKey.get(baseCountKey) || []).map((x) => x.trimmed);
          const repExcerpt = buildDistinguishingLineExcerpt(trimmed, siblingLines);
          displayName = `${rawDisplayName} (${repExcerpt})`;
          if (siblingLines.includes(trimmed)) {
            g.removedNarrativeAmbiguous = true;
          }
        }
        if (netDeletedCap > 0) {
          g.hunkDeletedLinesByBaseKey.set(
            baseCountKey,
            (g.hunkDeletedLinesByBaseKey.get(baseCountKey) || 0) + 1
          );
          g.netDeletedCapByBaseKey.set(baseCountKey, netDeletedCap);
          let meta = g.claimMetaByBaseKey.get(baseCountKey);
          if (!meta) {
            meta = { fid, displayName, repeatedDisplayNames: isPartialRepeatedDeletion ? [displayName] : null };
            g.claimMetaByBaseKey.set(baseCountKey, meta);
          } else if (isPartialRepeatedDeletion) {
            if (!Array.isArray(meta.repeatedDisplayNames)) meta.repeatedDisplayNames = [meta.displayName];
            if (!meta.repeatedDisplayNames.includes(displayName) && meta.repeatedDisplayNames.length < 12) {
              meta.repeatedDisplayNames.push(displayName);
            }
          }
        }
        const nameKey = isPartialRepeatedDeletion ? `${fid}\0${displayName}` : fid;
        if (!g.removedFieldNamesSet.has(nameKey)) {
          g.removedFieldNamesSet.add(nameKey);
          if (g.removedFieldNames.length < 12) {
            g.removedFieldNames.push(displayName);
          }
        }
      }
    } else if (!fromWrapperBoundary) {
      g.sawAnyUnsurvivedLine = true;
      g.sawNonFieldRemovedLine = true;
      if (!isPureStructuralDelimiterLine(trimmed)) {
        g.removedNarrativeTotalCount += 1;
        if (g.removedNarrativeLines.length < 12) {
          g.removedNarrativeLines.push(buildDistinguishingLineExcerpt(trimmed, currMsgFields.trimmedLines));
        }
        if (currMsgFields.trimmedLines.has(trimmed)) {
          g.removedNarrativeAmbiguous = true;
        }
      }
    }
  };

  for (let li = aStartLine; li <= aEndLine; li++) {
    inspectLine(li);
  }

  // If pure removal deleted a container wrapper (`<box id="A">` / `</box>`) while leaving interior
  // lines unchanged, scan the disappeared container's interior so all old child field keys are
  // retired under `box[id=a]` (H1-R46).
  for (const pCont of disappearedContainers.values()) {
    const endCap = Math.min(prevStructureIndex.lines.length - 1, pCont.endLine);
    for (let li = pCont.startLine; li <= endCap; li++) {
      inspectLine(li, { fromWrapperBoundary: true });
    }
  }

  // When all removed lines had blank/non-container lines only, still fall back to span container
  if (groupsByContainer.size === 0) {
    const prevSpanStart = prevStructureIndex.lineStarts[aStartLine] ?? 0;
    const prevSpanEnd =
      (prevStructureIndex.lineStarts[aEndLine] ?? prevSpanStart) +
      String(prevStructureIndex.lines[aEndLine] || '').length;
    const fallbackCont = findInnermostStructuralContainer(prevText, prevStructureIndex, prevSpanStart, prevSpanEnd);
    getOrCreateContainerGroup(fallbackCont);
  }

  const scopes = [];
  for (const g of groupsByContainer.values()) {
    const removedOwners = [...g.removedOwnersMap.entries()].map(([key, display]) => ({ key, display }));
    const ownerDisplayLabel =
      removedOwners.length === 1
        ? removedOwners[0].display
        : removedOwners.length > 3
          ? `${removedOwners.slice(0, 3).map((o) => o.display).join(', ')} 외 ${removedOwners.length - 3}`
          : removedOwners.length > 1
            ? removedOwners.map((o) => o.display).join(', ')
            : null;
    const subSectionDisplayLabel = g.removedSubLabels.size === 1 ? [...g.removedSubLabels][0] : null;
    const scopeSnapshot = buildCurrContainerScopeSnapshot(
      currText,
      currStructureIndex,
      g.pCont,
      g.removedOwnersMap,
      th.afterStart
    );
    const suppressRemovalNotice =
      g.onlyAlreadyClaimedWrapper ||
      (!g.sawAnyUnsurvivedLine &&
        g.removedFieldNames.length === 0 &&
        (g.survivedMovedFieldCount > 0 || g.removedFieldSpecs.size > 0 || g.overflow));
    let confirmedDeletedTotal = 0;
    const deletionClaims = [];
    for (const [bk, seenLines] of g.hunkDeletedLinesByBaseKey.entries()) {
      const cap = g.netDeletedCapByBaseKey.get(bk) || 0;
      const meta = g.claimMetaByBaseKey.get(bk);
      confirmedDeletedTotal += Math.min(seenLines, cap);
      if (meta && cap > 0) {
        deletionClaims.push({
          baseCountKey: bk,
          fid: meta.fid,
          displayName: meta.displayName,
          ...(Array.isArray(meta.repeatedDisplayNames) ? { repeatedDisplayNames: meta.repeatedDisplayNames } : {}),
          localNetDel: seenLines,
          prevHunkCount: seenLines,
          msgNetDelCap: cap,
          allocated: 0,
        });
      }
    }
    scopes.push({
      enclosingTag: g.enclosingTag,
      enclosingHeading: g.enclosingHeading,
      containerInstanceId: g.containerInstanceId,
      explicitRootScope: g.explicitRootScope,
      ancestorContainerIds: g.ancestorContainerIds,
      containerDisplayPath: g.containerDisplayPath,
      ownerDisplayLabel,
      subSectionDisplayLabel,
      removedOwners,
      removedSubScopes: g.removedSubScopes.size > 0 ? [...g.removedSubScopes] : null,
      removedFieldSpecs: g.unindexed ? null : g.removedFieldSpecs.size > 0 ? [...g.removedFieldSpecs] : null,
      removedFieldNames: g.removedFieldNames.length > 0 ? g.removedFieldNames : null,
      removedFieldTotalCount: confirmedDeletedTotal,
      ...(g.removedNarrativeLines.length > 0
        ? {
            removedNarrativeLines: g.removedNarrativeLines,
            removedNarrativeTotalCount: g.removedNarrativeTotalCount,
            ...(g.removedNarrativeAmbiguous ? { removedNarrativeAmbiguous: true } : {}),
          }
        : {}),
      removedFieldCoverage: g.unindexed ? 'unknown' : g.overflow ? 'overflow' : 'complete',
      ...(suppressRemovalNotice ? { suppressRemovalNotice: true } : {}),
      scopeSnapshot,
      ...(deletionClaims.length > 0 ? { _deletionClaims: deletionClaims, _sawOtherNonFieldRemoval: g.sawNonFieldRemovedLine } : {}),
    });
  }

  if (scopes.length === 1) return scopes[0];
  return {
    ...scopes[0],
    extraScopes: scopes.slice(1),
  };
}

/**
 * Detect textually unchanged interior field lines whose structural owner or sub-section changed
 * between `prevText` and `currText` (e.g. removing `<box id="A">\n[Alice]` and `</box>` around an
 * unchanged `HP: 10` so `HP: 10` now belongs to `[Bob]` in `<world>`, H1-R64).
 * Synthesizes contiguous destination `added` hunks for those transferred lines (and attaches old-owner
 * invalidation metadata when no pure-removal wrapper hunk already claimed the source container).
 */
function buildStructuralTransferHunks(
  prevText,
  prevStructureIndex,
  currText,
  currStructureIndex,
  rawTextHunks,
  claimedDisappearedContainerIds = null
) {
  if (!prevStructureIndex || !currStructureIndex || !Array.isArray(rawTextHunks) || rawTextHunks.length === 0) {
    return [];
  }
  const prevLines = prevStructureIndex.lines;
  const currLines = currStructureIndex.lines;
  const gaps = [];
  let aCur = 0;
  let bCur = 0;
  for (const th of rawTextHunks) {
    if (th.aLineStart > aCur && th.bLineStart > bCur && th.aLineStart - aCur === th.bLineStart - bCur) {
      gaps.push({ aStart: aCur, bStart: bCur, len: th.aLineStart - aCur });
    }
    aCur = Math.max(aCur, Number(th.aLineEnd ?? th.aLineStart ?? aCur));
    bCur = Math.max(bCur, Number(th.bLineEnd ?? th.bLineStart ?? bCur));
  }
  if (prevLines.length > aCur && currLines.length > bCur && prevLines.length - aCur === currLines.length - bCur) {
    gaps.push({ aStart: aCur, bStart: bCur, len: prevLines.length - aCur });
  }
  if (gaps.length === 0) return [];

  const transferred = [];
  for (const gap of gaps) {
    for (let k = 0; k < gap.len; k++) {
      const pi = gap.aStart + k;
      const ci = gap.bStart + k;
      const lineStr = currLines[ci];
      if (prevLines[pi] !== lineStr) continue;
      const trimmed = String(lineStr || '').trim();
      if (!trimmed || isPureStructuralDelimiterLine(trimmed)) continue;

      const pCont = findLineStructuralContainer(prevText, prevStructureIndex, pi);
      const cCont = findLineStructuralContainer(currText, currStructureIndex, ci);
      const pStart = pCont ? pCont.startLine : 0;
      const pEnd = pCont ? pCont.endLine : prevLines.length - 1;
      const pTag = pCont?.enclosingTag || '';
      const cStart = cCont ? cCont.startLine : 0;
      const cEnd = cCont ? cCont.endLine : currLines.length - 1;
      const cTag = cCont?.enclosingTag || '';

      const pStats = prevStructureIndex.getContainerStats(pStart, pEnd, pTag);
      const cStats = currStructureIndex.getContainerStats(cStart, cEnd, cTag);
      if (pStats.status !== 'indexed' || cStats.status !== 'indexed') continue;

      const pFid = prevStructureIndex.getLineFieldId(pi, pTag);
      const cFid = currStructureIndex.getLineFieldId(ci, cTag);
      if (!pFid && !cFid) continue;

      const pOwner = pStats.lineOwner.get(pi) || '';
      const cOwner = cStats.lineOwner.get(ci) || '';
      const pSub = pOwner ? pStats.getLineSubScope(pi) || '' : '';
      const cSub = cOwner ? cStats.getLineSubScope(ci) || '' : '';
      const pScopeId = pCont?.instanceId || '';
      const cScopeId = cCont?.instanceId || '';
      const ownerOrSubChanged = pOwner !== cOwner || pSub !== cSub;
      const prevAncestors = Array.isArray(pCont?.ancestorInstanceIds) ? pCont.ancestorInstanceIds : [];
      const isUnwrapIntoAncestor = cScopeId === '' || prevAncestors.includes(cScopeId);
      const nonAncestorContainerChanged = pScopeId !== cScopeId && !isUnwrapIntoAncestor;
      if (!ownerOrSubChanged && !nonAncestorContainerChanged) continue;
      const pSpec = pFid ? describeFieldAtLine(pi, pFid, pStats, pStart).canonicalSuffix : null;
      const pOwnerDisplay = pOwner ? pStats.ownerDisplayByKey.get(pOwner) || pOwner : null;
      const pSubDisplay = pStats.lineSubSection.get(pi)?.display || null;
      transferred.push({
        pi,
        ci,
        trimmed,
        lineStr,
        pCont,
        pScopeId,
        cScopeId,
        pOwner,
        pOwnerDisplay,
        pSub,
        pSubDisplay,
        pFid,
        pSpec,
        cOwner,
        cSub,
      });
    }
  }
  if (transferred.length === 0) return [];

  const groups = [];
  for (const tr of transferred) {
    const prev = groups[groups.length - 1];
    if (
      prev &&
      prev.endCi + 1 === tr.ci &&
      prev.pScopeId === tr.pScopeId &&
      prev.pOwner === tr.pOwner &&
      prev.pSub === tr.pSub &&
      prev.cScopeId === tr.cScopeId &&
      prev.cOwner === tr.cOwner &&
      prev.cSub === tr.cSub
    ) {
      prev.items.push(tr);
      prev.endCi = tr.ci;
    } else {
      groups.push({
        startPi: tr.pi,
        startCi: tr.ci,
        endCi: tr.ci,
        pCont: tr.pCont,
        pScopeId: tr.pScopeId,
        pOwner: tr.pOwner,
        pOwnerDisplay: tr.pOwnerDisplay,
        pSub: tr.pSub,
        pSubDisplay: tr.pSubDisplay,
        cScopeId: tr.cScopeId,
        cOwner: tr.cOwner,
        cSub: tr.cSub,
        items: [tr],
      });
    }
  }

  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const out = [];
  for (const gr of groups) {
    const afterStart = currStructureIndex.lineStarts[gr.startCi] ?? 0;
    const endLineStr = currLines[gr.endCi] || '';
    const afterEnd = (currStructureIndex.lineStarts[gr.endCi] ?? afterStart) + endLineStr.length;
    const afterText = gr.items.map((x) => x.lineStr).join('\n');
    const alreadyCoveredByWrapper =
      Boolean(gr.pScopeId) && Boolean(claimedDisappearedContainerIds?.has(gr.pScopeId));
    const specsSet = new Set();
    const fieldNames = [];
    const seenNameKeys = new Set();
    for (const x of gr.items) {
      if (x.pSpec) specsSet.add(x.pSpec);
      if (x.pFid) {
        const srcBaseKey = `${gr.pScopeId}\0${gr.pOwner || ''}\0${gr.pSub || ''}\0${x.pFid}`;
        const srcPrevCnt = prevMsgFields.fieldBaseCounts.get(srcBaseKey) || 0;
        const srcCurrCnt = currMsgFields.fieldBaseCounts.get(srcBaseKey) || 0;
        if (srcPrevCnt > 1) {
          for (const sp of prevMsgFields.specsByBaseKey.get(srcBaseKey) || []) specsSet.add(sp);
        }
        const rawDisplay = extractFieldDisplayName(x.trimmed, x.pFid);
        const isPartialRepeated = srcPrevCnt > 1 && srcCurrCnt > 0;
        const displayName = isPartialRepeated
          ? `${rawDisplay} (${buildDistinguishingLineExcerpt(
              x.trimmed,
              (currMsgFields.linesByBaseKey.get(srcBaseKey) || []).map((l) => l.trimmed)
            )})`
          : rawDisplay;
        const nk = isPartialRepeated ? `${x.pFid}\0${displayName}` : x.pFid;
        if (!seenNameKeys.has(nk)) {
          seenNameKeys.add(nk);
          fieldNames.push(displayName);
        }
      }
    }
    const specs = [...specsSet];
    const transferRemovedMeta =
      !alreadyCoveredByWrapper && specs.length > 0
        ? {
            enclosingTag: gr.pCont?.enclosingTag || null,
            enclosingHeading: gr.pCont?.enclosingHeading || null,
            containerInstanceId: gr.pCont?.instanceId || null,
            explicitRootScope: !gr.pCont,
            ancestorContainerIds: gr.pCont?.ancestorInstanceIds || null,
            containerDisplayPath: gr.pCont?.displayPath || null,
            ownerDisplayLabel: gr.pOwnerDisplay || null,
            subSectionDisplayLabel: gr.pSubDisplay || null,
            removedOwners: gr.pOwner ? [{ key: gr.pOwner, display: gr.pOwnerDisplay || gr.pOwner }] : [],
            removedSubScopes: gr.pSub ? [gr.pSub] : null,
            hasUnownedDeletedField: !gr.pOwner,
            hasUnscopedDeletedField: !gr.pSub,
            removedFieldSpecs: specs,
            removedFieldNames: fieldNames.length > 0 ? fieldNames : null,
            removedFieldTotalCount: gr.items.length,
            removedFieldCoverage: 'complete',
          }
        : null;
    out.push({
      changeKind: 'added',
      beforeText: '',
      afterText,
      afterStart,
      afterEnd,
      aLineStart: gr.startPi,
      aLineEnd: gr.startPi,
      bLineStart: gr.startCi,
      bLineEnd: gr.endCi + 1,
      isStructuralTransfer: true,
      ...(transferRemovedMeta ? { transferRemovedMeta } : {}),
    });
  }
  return out;
}

function hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) {
  if (!removedMeta) return false;
  const scopes = [removedMeta, ...(Array.isArray(removedMeta.extraScopes) ? removedMeta.extraScopes : [])];
  for (const sc of scopes) {
    if (!sc || sc.suppressRemovalNotice) continue;
    if (sc.removedNarrativeAmbiguous) return true;
    if (Number(sc.removedNarrativeTotalCount || 0) > 6) return true;
  }
  return false;
}

/**
 * Resolve the innermost structural container for a single line index inside `structureIndex`.
 */
function findLineStructuralContainer(text, structureIndex, lineIdx) {
  const startOff = structureIndex.lineStarts[lineIdx] ?? 0;
  const endOff = startOff + String(structureIndex.lines[lineIdx] || '').length;
  return findInnermostStructuralContainer(text, structureIndex, startOff, endOff);
}

/**
 * Detect fields removed inside a `modified` hunk (`prevScopedSpecs \ currFullMessageScopedSpecs`)
 * while:
 * - Comparing container-scoped field identities against the ENTIRE current message so moving a field
 *   to another hunk (`-MP: 20` ... `+MP: 21`) never triggers a false removal notice (H1-R44).
 * - Preserving each deleted field's actual `prev` container (including explicit root scope, H1-R38).
 * - Grouping deleted fields by `(container, owner, subScope)` (with explicit unowned/unscoped keys)
 *   so partial L1 replacements never suppress unrelated unowned/other-subscope removals (H1-R48),
 *   while still tracking per-container 64-field overflow (H1-R42).
 */
function inspectModifiedDeletedFields(prevText, prevStructureIndex, currText, currStructureIndex, th) {
  if (!prevStructureIndex || !currStructureIndex) return null;
  const aStartLine = Number.isInteger(th.aLineStart) ? Math.max(0, th.aLineStart) : 0;
  const aEndLineExcl = Number.isInteger(th.aLineEnd) ? Math.max(aStartLine, th.aLineEnd) : aStartLine;
  const aEndLine = Math.min(prevStructureIndex.lines.length - 1, aEndLineExcl - 1);
  if (aStartLine > aEndLine || prevStructureIndex.lines.length === 0) return null;

  const bStartLine = Number.isInteger(th.bLineStart) ? Math.max(0, th.bLineStart) : 0;
  const bEndLineExcl = Number.isInteger(th.bLineEnd) ? Math.max(bStartLine, th.bLineEnd) : bStartLine;
  const bEndLine = Math.min(currStructureIndex.lines.length - 1, bEndLineExcl - 1);

  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const prevScopeIds = getStructureScopeIdSet(prevStructureIndex);
  const currScopeIds = getStructureScopeIdSet(currStructureIndex);
  const currContainersAtHunk = new Set();
  const currHunkLinesByBaseKey = new Map();
  if (bStartLine <= bEndLine && currStructureIndex.lines.length > 0) {
    for (let li = bStartLine; li <= bEndLine; li++) {
      const trimmed = String(currStructureIndex.lines[li] || '').trim();
      if (!trimmed) continue;
      const cCont = findLineStructuralContainer(currText, currStructureIndex, li);
      if (cCont?.instanceId) currContainersAtHunk.add(cCont.instanceId);
      const cScopeId = cCont?.instanceId || '';
      const cStartLine = cCont ? cCont.startLine : 0;
      const cEndLine = cCont ? cCont.endLine : currStructureIndex.lines.length - 1;
      const cEncTag = cCont?.enclosingTag || '';
      const cStats = currStructureIndex.getContainerStats(cStartLine, cEndLine, cEncTag);
      if (cStats.status === 'indexed') {
        const cFid = currStructureIndex.getLineFieldId(li, cEncTag);
        if (cFid) {
          const cOw = cStats.lineOwner.get(li) || '';
          const cSs = cOw ? cStats.getLineSubScope(li) || '' : '';
          const cBaseKey = `${cScopeId}\0${cOw}\0${cSs}\0${cFid}`;
          const prevEntry = currHunkLinesByBaseKey.get(cBaseKey) || {
            fid: cFid,
            scopeId: cScopeId,
            migKey: `${cOw}\0${cSs}\0${cFid}`,
            count: 0,
          };
          prevEntry.count += 1;
          currHunkLinesByBaseKey.set(cBaseKey, prevEntry);
        }
      }
    }
  }

  // Compute genuinely net-new field targets keyed by `(owner, subScope, fid)` AND target scope
  // so cross-owner replacements (`[Alice] HP: 10` deleted while `[Bob] HP: 20` added) or
  // sibling-container insertions never falsely suppress genuine removal notices (H1-R55, H1-R59).
  const msgNetNewEntriesByMigKey = new Map();
  for (const [cBaseKey, currCnt] of currMsgFields.fieldBaseCounts.entries()) {
    const prevCnt = prevMsgFields.fieldBaseCounts.get(cBaseKey) || 0;
    const netAdded = Math.max(0, currCnt - prevCnt);
    if (netAdded <= 0) continue;
    const linesArr = currMsgFields.linesByBaseKey.get(cBaseKey) || [];
    const first = linesArr[0];
    if (!first?.fid) continue;
    const migKey = `${first.ow || ''}\0${first.ss || ''}\0${first.fid}`;
    let entryList = msgNetNewEntriesByMigKey.get(migKey);
    if (!entryList) {
      entryList = [];
      msgNetNewEntriesByMigKey.set(migKey, entryList);
    }
    const trimmedSet = new Set();
    for (const item of linesArr) trimmedSet.add(item.trimmed);
    entryList.push({
      scopeId: first.scopeId || '',
      netAdded,
      trimmedSet,
    });
  }
  const hunkNetNewEntriesByMigKey = new Map();
  for (const [cBaseKey, info] of currHunkLinesByBaseKey.entries()) {
    const prevCnt = prevMsgFields.fieldBaseCounts.get(cBaseKey) || 0;
    const currCnt = currMsgFields.fieldBaseCounts.get(cBaseKey) || 0;
    const netAdded = Math.min(info.count, Math.max(0, currCnt - prevCnt));
    if (netAdded > 0) {
      let entryList = hunkNetNewEntriesByMigKey.get(info.migKey);
      if (!entryList) {
        entryList = [];
        hunkNetNewEntriesByMigKey.set(info.migKey, entryList);
      }
      entryList.push({ scopeId: info.scopeId || '', netAdded });
    }
  }
  const isValidUnwrapOrRenameTarget = (pCont, targetScopeId) => {
    if (!targetScopeId) return true;
    if (Array.isArray(pCont?.ancestorInstanceIds) && pCont.ancestorInstanceIds.includes(targetScopeId)) {
      return true;
    }
    return !prevScopeIds.has(targetScopeId);
  };

  const containerDeletedSpecSets = new Map();
  const containerOverflowSet = new Set();
  const groupsByScope = new Map();
  const getOrCreateGroup = (pCont, owKey, owDisplay, subScope, subDisplay, suppressNotice = false) => {
    const scopeKey = `${pCont?.instanceId || ''}\0${owKey || ''}\0${subScope || ''}\0${suppressNotice ? '1' : '0'}`;
    let g = groupsByScope.get(scopeKey);
    if (!g) {
      g = {
        pScopeId: pCont?.instanceId || '',
        containerInstanceId: pCont?.instanceId || null,
        explicitRootScope: !pCont,
        ancestorContainerIds: pCont?.ancestorInstanceIds || null,
        enclosingTag: pCont?.enclosingTag || null,
        enclosingHeading: pCont?.enclosingHeading || null,
        containerDisplayPath: pCont?.displayPath || null,
        ownerKey: owKey || null,
        ownerDisplay: owDisplay || null,
        subScope: subScope || null,
        subDisplay: subDisplay || null,
        suppressRemovalNotice: Boolean(suppressNotice),
        deletedSpecs: new Set(),
        retiredBaseKeys: new Set(),
        removedFieldNamesSet: new Set(),
        removedFieldNames: [],
        removedNarrativeLines: [],
        removedNarrativeTotalCount: 0,
        removedNarrativeAmbiguous: false,
        hunkDeletedLinesByBaseKey: new Map(),
        netDeletedCapByBaseKey: new Map(),
        claimMetaByBaseKey: new Map(),
        overflow: false,
        unindexed: false,
      };
      groupsByScope.set(scopeKey, g);
    }
    return g;
  };

  const inspectedPrevLines = new Set();
  const renamedPrevContainers = new Map();
  const pendingCandidates = [];
  const disappearedContainerCandidatesByMigKey = new Map();
  const prevNarrativeByScope = new Map();
  const currNarrativeByScope = new Map();
  for (let li = bStartLine; li <= bEndLine; li++) {
    const trimmed = String(currStructureIndex.lines[li] || '').trim();
    if (!trimmed || isPureStructuralDelimiterLine(trimmed)) continue;
    const cCont = findLineStructuralContainer(currText, currStructureIndex, li);
    const cScopeId = cCont?.instanceId || '';
    const cStart = cCont ? cCont.startLine : 0;
    const cEnd = cCont ? cCont.endLine : currStructureIndex.lines.length - 1;
    const cTag = cCont?.enclosingTag || '';
    const cStats = currStructureIndex.getContainerStats(cStart, cEnd, cTag);
    if (cStats.status !== 'indexed') continue;
    const cFid = currStructureIndex.getLineFieldId(li, cTag);
    if (cFid) continue;
    if (extractOwnerHeaderInfo(trimmed)) continue;
    const cOw = cStats.lineOwner.get(li) || '';
    const cSs = cOw ? cStats.getLineSubScope(li) || '' : '';
    const nKey = `${cScopeId}\0${cOw}\0${cSs}`;
    let arr = currNarrativeByScope.get(nKey);
    if (!arr) {
      arr = [];
      currNarrativeByScope.set(nKey, arr);
    }
    arr.push(trimmed);
  }
  const collectPrevLine = (li, pContOverride = null, { fromDisappearedContainer = false } = {}) => {
    if (inspectedPrevLines.has(li)) return;
    inspectedPrevLines.add(li);
    const trimmed = String(prevStructureIndex.lines[li] || '').trim();
    if (!trimmed) return;
    const pCont = pContOverride || findLineStructuralContainer(prevText, prevStructureIndex, li);
    if (
      pCont &&
      pCont.instanceId &&
      (li === pCont.startLine || li === pCont.endLine) &&
      !currContainersAtHunk.has(pCont.instanceId) &&
      !renamedPrevContainers.has(pCont.instanceId)
    ) {
      renamedPrevContainers.set(pCont.instanceId, pCont);
    }
    const pScopeId = pCont?.instanceId || '';
    const pStartLine = pCont ? pCont.startLine : 0;
    const pEndLine = pCont ? pCont.endLine : prevStructureIndex.lines.length - 1;
    const pEncTag = pCont?.enclosingTag || '';
    const pStats = prevStructureIndex.getContainerStats(pStartLine, pEndLine, pEncTag);

    if (pStats.status !== 'indexed' || currMsgFields.unindexedScopes.has(pScopeId)) {
      const g = getOrCreateGroup(pCont, null, null, null, null, false);
      g.unindexed = true;
      return;
    }

    const fid = prevStructureIndex.getLineFieldId(li, pEncTag);
    if (!fid) {
      if (!fromDisappearedContainer && !isPureStructuralDelimiterLine(trimmed)) {
        const hdr = extractOwnerHeaderInfo(trimmed);
        if (hdr && currMsgFields.ownersByScope.get(pScopeId)?.has(hdr.key)) return;
        const ow = pStats.lineOwner.get(li) || null;
        const owDisplay = ow ? pStats.ownerDisplayByKey.get(ow) || ow : null;
        const ss = ow ? pStats.getLineSubScope(li) || null : null;
        const subObj = pStats.lineSubSection.get(li);
        const nKey = `${pScopeId}\0${ow || ''}\0${ss || ''}`;
        let bucket = prevNarrativeByScope.get(nKey);
        if (!bucket) {
          bucket = {
            pCont,
            ow,
            owDisplay,
            ss,
            subDisplay: subObj?.display || null,
            lines: [],
          };
          prevNarrativeByScope.set(nKey, bucket);
        }
        bucket.lines.push(trimmed);
      }
      return;
    }
    const spec = describeFieldAtLine(li, fid, pStats, pStartLine).canonicalSuffix;
    const ow = pStats.lineOwner.get(li) || null;
    const owDisplay = ow ? pStats.ownerDisplayByKey.get(ow) || ow : null;
    const ss = ow ? pStats.getLineSubScope(li) || null : null;
    const subObj = pStats.lineSubSection.get(li);
    const baseCountKey = `${pScopeId}\0${ow || ''}\0${ss || ''}\0${fid}`;
    const migKey = `${ow || ''}\0${ss || ''}\0${fid}`;
    const prevLogicalCount = prevMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
    const currLogicalCount = currMsgFields.fieldBaseCounts.get(baseCountKey) || 0;
    const cardinalityChanged =
      (prevLogicalCount > 1 || currLogicalCount > 1) && currLogicalCount !== prevLogicalCount;
    const equalCardShifted =
      prevLogicalCount > 1 &&
      currLogicalCount === prevLogicalCount &&
      isDuplicateBaseKeyShifted(
        prevStructureIndex,
        currStructureIndex,
        prevMsgFields,
        currMsgFields,
        baseCountKey
      );
    const duplicateShifted = cardinalityChanged || equalCardShifted;

    // Duplicate-field contraction/expansion or equal-cardinality shift changes occurrence ordinals
    // (`occ2 -> occ1`), so an existing `occ1` key in `curr` does NOT prove the historical `occ1`
    // field survived: retire all prior occurrence keys (H1-R49, H1-R54).
    if (!duplicateShifted && currMsgFields.scopedSpecs.has(`${pScopeId}\0${spec}`)) return;

    const containerDisappearedInCurr = Boolean(pScopeId) && !currScopeIds.has(pScopeId);
    if (containerDisappearedInCurr) {
      disappearedContainerCandidatesByMigKey.set(
        migKey,
        (disappearedContainerCandidatesByMigKey.get(migKey) || 0) + 1
      );
    }

    pendingCandidates.push({
      pCont,
      pScopeId,
      fid,
      spec,
      ow,
      owDisplay,
      ss,
      subDisplay: subObj?.display || null,
      trimmed,
      baseCountKey,
      migKey,
      prevLogicalCount,
      currLogicalCount,
      duplicateShifted,
      fromDisappearedContainer,
      containerDisappearedInCurr,
    });
  };

  for (let li = aStartLine; li <= aEndLine; li++) {
    collectPrevLine(li);
  }

  // If the modified hunk renamed or removed a structural container boundary (e.g. `<box id="A">`
  // -> `<box id="B">` while inner `HP: 10` lines stayed textually unchanged), also inspect the
  // container's interior lines so all obsolete fields under `box[id=a]` are invalidated (H1-R38).
  for (const pCont of renamedPrevContainers.values()) {
    if (currScopeIds.has(pCont.instanceId)) continue;
    const endCap = Math.min(prevStructureIndex.lines.length - 1, pCont.endLine);
    for (let li = pCont.startLine; li <= endCap; li++) {
      collectPrevLine(li, null, { fromDisappearedContainer: true });
    }
  }

  for (const cand of pendingCandidates) {
    const {
      pCont,
      pScopeId,
      fid,
      spec,
      ow,
      owDisplay,
      ss,
      subDisplay,
      trimmed,
      baseCountKey,
      migKey,
      prevLogicalCount,
      currLogicalCount,
      duplicateShifted,
      fromDisappearedContainer,
      containerDisappearedInCurr,
    } = cand;
    // Suppress model-visible removal notices (while still retiring old ledger keys) ONLY when:
    // 1. Logical field count in the same scope did not shrink (canonical key migration or
    //    equal-cardinality duplicate shift, H1-R44, H1-R54), OR
    // 2. Unambiguous one-to-one container unwrap/rename migration into a net-new field occurrence
    //    with compatible `(owner, subScope, fid)` and valid ancestor/new-container target (H1-R52, H1-R55, H1-R59).
    const disappearedCountForMig = disappearedContainerCandidatesByMigKey.get(migKey) || 0;
    const hunkTargets = hunkNetNewEntriesByMigKey.get(migKey) || [];
    const msgTargets = msgNetNewEntriesByMigKey.get(migKey) || [];
    const totalHunkNetNew = hunkTargets.reduce((sum, t) => sum + t.netAdded, 0);
    const validHunkNetNew = hunkTargets.reduce(
      (sum, t) => sum + (isValidUnwrapOrRenameTarget(pCont, t.scopeId) ? t.netAdded : 0),
      0
    );
    const totalMsgNetNew = msgTargets.reduce((sum, t) => sum + t.netAdded, 0);
    const validMsgNetNewMatch = msgTargets.some(
      (t) => isValidUnwrapOrRenameTarget(pCont, t.scopeId) && t.trimmedSet.has(trimmed)
    );
    const unwrappedOneToOne =
      containerDisappearedInCurr &&
      disappearedCountForMig === 1 &&
      ((totalHunkNetNew === 1 && validHunkNetNew === 1) ||
        (fromDisappearedContainer && totalMsgNetNew === 1 && validMsgNetNewMatch));
    const suppressNotice =
      (!fromDisappearedContainer && currLogicalCount >= prevLogicalCount && currLogicalCount > 0) ||
      unwrappedOneToOne;
    const g = getOrCreateGroup(pCont, ow, owDisplay, ss, subDisplay, suppressNotice);

    let contSet = containerDeletedSpecSets.get(pScopeId);
    if (!contSet) {
      contSet = new Set();
      containerDeletedSpecSets.set(pScopeId, contSet);
    }
    if (duplicateShifted) {
      if (!g.retiredBaseKeys.has(baseCountKey)) {
        g.retiredBaseKeys.add(baseCountKey);
        for (const sp of prevMsgFields.specsByBaseKey.get(baseCountKey) || [spec]) {
          if (!contSet.has(sp)) {
            if (contSet.size >= 64) {
              containerOverflowSet.add(pScopeId);
            } else {
              contSet.add(sp);
            }
          }
          if (!g.deletedSpecs.has(sp)) {
            if (g.deletedSpecs.size >= 64 || containerOverflowSet.has(pScopeId)) {
              g.overflow = true;
            } else {
              g.deletedSpecs.add(sp);
            }
          }
          if (g.overflow && containerOverflowSet.has(pScopeId)) break;
        }
      }
    } else {
      if (!contSet.has(spec)) {
        if (contSet.size >= 64) {
          containerOverflowSet.add(pScopeId);
        } else {
          contSet.add(spec);
        }
      }
      if (!g.deletedSpecs.has(spec)) {
        if (g.deletedSpecs.size >= 64 || containerOverflowSet.has(pScopeId)) {
          g.overflow = true;
        } else {
          g.deletedSpecs.add(spec);
        }
      }
    }
    if (!suppressNotice) {
      const netDeletedCap = Math.max(0, prevLogicalCount - currLogicalCount);
      const rawDisplayName = extractFieldDisplayName(trimmed, fid);
      let displayName = rawDisplayName;
      const isPartialRepeatedDeletion = prevLogicalCount > 1 && currLogicalCount > 0;
      if (isPartialRepeatedDeletion) {
        const siblingLines = (currMsgFields.linesByBaseKey.get(baseCountKey) || []).map((x) => x.trimmed);
        const repExcerpt = buildDistinguishingLineExcerpt(trimmed, siblingLines);
        displayName = `${rawDisplayName} (${repExcerpt})`;
        if (siblingLines.includes(trimmed)) {
          g.removedNarrativeAmbiguous = true;
        }
      }
      if (netDeletedCap > 0) {
        g.hunkDeletedLinesByBaseKey.set(
          baseCountKey,
          (g.hunkDeletedLinesByBaseKey.get(baseCountKey) || 0) + 1
        );
        g.netDeletedCapByBaseKey.set(baseCountKey, netDeletedCap);
        let meta = g.claimMetaByBaseKey.get(baseCountKey);
        if (!meta) {
          meta = {
            fid,
            displayName,
            repeatedDisplayNames: isPartialRepeatedDeletion ? [displayName] : null,
            containerDisappearedInCurr,
          };
          g.claimMetaByBaseKey.set(baseCountKey, meta);
        } else if (isPartialRepeatedDeletion) {
          if (!Array.isArray(meta.repeatedDisplayNames)) meta.repeatedDisplayNames = [meta.displayName];
          if (!meta.repeatedDisplayNames.includes(displayName) && meta.repeatedDisplayNames.length < 12) {
            meta.repeatedDisplayNames.push(displayName);
          }
        }
      }
      const nameKey = isPartialRepeatedDeletion ? `${fid}\0${displayName}` : fid;
      if (!g.removedFieldNamesSet.has(nameKey)) {
        g.removedFieldNamesSet.add(nameKey);
        if (g.removedFieldNames.length < 12) {
          g.removedFieldNames.push(displayName);
        }
      }
    }
  }

  // Reconcile mixed narrative edits + deletions inside modified hunks (e.g. record #35 edited AND
  // adjacent record #36 deleted in the same hunk, H2-R8).
  for (const [nKey, bucket] of prevNarrativeByScope.entries()) {
    const afterLines = currNarrativeByScope.get(nKey) || [];
    const afterBag = new Map();
    for (const al of afterLines) afterBag.set(al, (afterBag.get(al) || 0) + 1);
    const remBefore = [];
    for (const bl of bucket.lines) {
      const cnt = afterBag.get(bl) || 0;
      if (cnt > 0) {
        afterBag.set(bl, cnt - 1);
      } else {
        remBefore.push(bl);
      }
    }
    const remAfter = [];
    for (const [al, cnt] of afterBag.entries()) {
      for (let k = 0; k < cnt; k++) remAfter.push(al);
    }
    if (remBefore.length <= remAfter.length) continue;

    // Pair up `remAfter.length` edited lines greedily by leading ID/token similarity; any remaining
    // unmatched `remBefore` lines are genuinely deleted narrative lines (and ties mark ambiguity).
    const usedBefore = new Set();
    let pairingAmbiguous = false;
    for (const al of remAfter) {
      let bestScore = -1;
      let bestIndices = [];
      for (let bi = 0; bi < remBefore.length; bi++) {
        if (usedBefore.has(bi)) continue;
        const sc = narrativeLineSimilarity(remBefore[bi], al);
        if (sc > bestScore) {
          bestScore = sc;
          bestIndices = [bi];
        } else if (sc === bestScore) {
          bestIndices.push(bi);
        }
      }
      if (bestIndices.length > 1) pairingAmbiguous = true;
      if (bestIndices.length >= 1) usedBefore.add(bestIndices[0]);
    }
    const deletedNarr = [];
    for (let bi = 0; bi < remBefore.length; bi++) {
      if (!usedBefore.has(bi)) deletedNarr.push(remBefore[bi]);
    }
    if (deletedNarr.length === 0) continue;
    const g = getOrCreateGroup(
      bucket.pCont,
      bucket.ow,
      bucket.owDisplay,
      bucket.ss,
      bucket.subDisplay,
      false
    );
    if (pairingAmbiguous) g.removedNarrativeAmbiguous = true;
    for (const dl of deletedNarr) {
      g.removedNarrativeTotalCount += 1;
      if (g.removedNarrativeLines.length < 12) {
        g.removedNarrativeLines.push(buildDistinguishingLineExcerpt(dl, currMsgFields.trimmedLines));
      }
      if (currMsgFields.trimmedLines.has(dl)) {
        g.removedNarrativeAmbiguous = true;
      }
    }
  }

  const scopes = [];
  for (const g of groupsByScope.values()) {
    const isOverflow = g.overflow || containerOverflowSet.has(g.pScopeId);
    const hasNarrativeDel = g.removedNarrativeLines.length > 0 || g.removedNarrativeTotalCount > 0;
    if (!g.unindexed && !isOverflow && g.deletedSpecs.size === 0 && !hasNarrativeDel) continue;
    const removedOwners = g.ownerKey ? [{ key: g.ownerKey, display: g.ownerDisplay || g.ownerKey }] : [];
    let confirmedDeletedTotal = 0;
    const deletionClaims = [];
    for (const [bk, seenLines] of g.hunkDeletedLinesByBaseKey.entries()) {
      const cap = g.netDeletedCapByBaseKey.get(bk) || 0;
      const meta = g.claimMetaByBaseKey.get(bk);
      const currHunkCnt = meta?.containerDisappearedInCurr
        ? 0
        : currHunkLinesByBaseKey.get(bk)?.count || 0;
      const localNetDel = Math.max(0, seenLines - currHunkCnt);
      confirmedDeletedTotal += Math.min(seenLines, cap);
      if (meta && cap > 0) {
        deletionClaims.push({
          baseCountKey: bk,
          fid: meta.fid,
          displayName: meta.displayName,
          ...(Array.isArray(meta.repeatedDisplayNames) ? { repeatedDisplayNames: meta.repeatedDisplayNames } : {}),
          localNetDel,
          prevHunkCount: seenLines,
          msgNetDelCap: cap,
          allocated: 0,
        });
      }
    }
    scopes.push({
      enclosingTag: g.enclosingTag,
      enclosingHeading: g.enclosingHeading,
      containerInstanceId: g.containerInstanceId,
      explicitRootScope: g.explicitRootScope,
      ancestorContainerIds: g.ancestorContainerIds,
      containerDisplayPath: g.containerDisplayPath,
      ownerDisplayLabel: g.ownerDisplay || null,
      subSectionDisplayLabel: g.subDisplay || null,
      removedOwners,
      removedSubScopes: g.subScope ? [g.subScope] : null,
      hasUnownedDeletedField: !g.ownerKey,
      hasUnscopedDeletedField: !g.subScope,
      ...(g.suppressRemovalNotice ? { suppressRemovalNotice: true } : {}),
      removedFieldSpecs: g.unindexed ? null : g.deletedSpecs.size > 0 ? [...g.deletedSpecs] : null,
      removedFieldNames: g.removedFieldNames.length > 0 ? g.removedFieldNames : null,
      removedFieldTotalCount: confirmedDeletedTotal,
      ...(hasNarrativeDel
        ? {
            removedNarrativeLines: g.removedNarrativeLines,
            removedNarrativeTotalCount: g.removedNarrativeTotalCount,
            ...(g.removedNarrativeAmbiguous ? { removedNarrativeAmbiguous: true } : {}),
          }
        : {}),
      removedFieldCoverage: g.unindexed ? 'unknown' : isOverflow ? 'overflow' : 'complete',
      ...(deletionClaims.length > 0 ? { _deletionClaims: deletionClaims, _sawOtherNonFieldRemoval: hasNarrativeDel } : {}),
    });
  }

  if (scopes.length === 0) return null;
  if (scopes.length === 1) return scopes[0];
  return {
    ...scopes[0],
    extraScopes: scopes.slice(1),
  };
}

/**
 * When an `added` hunk introduces a new container wrapper around previously unchanged lines
 * (e.g. root `HP: 10` wrapped into `<box id="B">\nHP: 10\n</box>`), detect the wrapped fields'
 * original `prev` scope (including explicit root scope) so prior ledger refs are invalidated
 * without emitting a spurious deletion notice (H1-R38).
 */
function inspectAddedContainerScopeMigration(
  prevText,
  prevStructureIndex,
  currText,
  currStructureIndex,
  thOrList,
  allTextHunks = null
) {
  if (!prevStructureIndex || !currStructureIndex) return null;
  const targetHunks = Array.isArray(thOrList) ? thOrList : thOrList ? [thOrList] : [];
  if (targetHunks.length === 0) return null;

  const newContainers = [];
  const seenIds = new Set();
  const prevMsgFields = getMessageScopedFieldSet(prevText, prevStructureIndex);
  const currMsgFields = getMessageScopedFieldSet(currText, currStructureIndex);
  const groupsByScope = new Map();
  const getOrCreateScopeGroup = (pCont) => {
    const pScopeId = pCont?.instanceId || '';
    let g = groupsByScope.get(pScopeId);
    if (!g) {
      g = {
        containerInstanceId: pCont?.instanceId || null,
        explicitRootScope: !pCont,
        ancestorContainerIds: pCont?.ancestorInstanceIds || null,
        enclosingTag: pCont?.enclosingTag || null,
        enclosingHeading: pCont?.enclosingHeading || null,
        containerDisplayPath: pCont?.displayPath || null,
        deletedSpecs: new Set(),
        retiredBaseKeys: new Set(),
        overflow: false,
        unindexed: false,
      };
      groupsByScope.set(pScopeId, g);
    }
    return g;
  };

  for (const th of targetHunks) {
    if (!th) continue;
    const bStartLine = Number.isInteger(th.bLineStart) ? Math.max(0, th.bLineStart) : 0;
    const bEndLineExcl = Number.isInteger(th.bLineEnd) ? Math.max(bStartLine, th.bLineEnd) : bStartLine;
    const bEndLine = Math.min(currStructureIndex.lines.length - 1, bEndLineExcl - 1);
    if (bStartLine > bEndLine) continue;

    for (let li = bStartLine; li <= bEndLine; li++) {
      const cCont = findLineStructuralContainer(currText, currStructureIndex, li);
      if (cCont && cCont.startLine === li && cCont.instanceId && !seenIds.has(cCont.instanceId)) {
        seenIds.add(cCont.instanceId);
        newContainers.push(cCont);
      }
      // Also retire shifted repeated-field occurrence keys when an added/modified line expands or
      // shifts duplicate field correspondence (e.g. `Tag: A, B` -> `Tag: X, A, B` or
      // `Tag: A, B, C` -> `Tag: A, C, D`) (H1-R49, H1-R54, H1-R61).
      const cScopeId = cCont?.instanceId || '';
      const cStartLine = cCont ? cCont.startLine : 0;
      const cEndLine = cCont ? cCont.endLine : currStructureIndex.lines.length - 1;
      const cEncTag = cCont?.enclosingTag || '';
      const cStats = currStructureIndex.getContainerStats(cStartLine, cEndLine, cEncTag);
      if (cStats.status === 'indexed') {
        const fid = currStructureIndex.getLineFieldId(li, cEncTag);
        if (fid) {
          const ow = cStats.lineOwner.get(li) || '';
          const ss = ow ? cStats.getLineSubScope(li) || '' : '';
          const baseKey = `${cScopeId}\0${ow}\0${ss}\0${fid}`;
          const prevCnt = prevMsgFields.fieldBaseCounts.get(baseKey) || 0;
          const currCnt = currMsgFields.fieldBaseCounts.get(baseKey) || 0;
          const shouldRetireDup =
            (prevCnt >= 1 && currCnt > prevCnt && currCnt > 1) ||
            (th.changeKind === 'added' && prevCnt > 1 && currCnt > 1) ||
            (prevCnt > 1 &&
              currCnt === prevCnt &&
              isDuplicateBaseKeyShifted(
                prevStructureIndex,
                currStructureIndex,
                prevMsgFields,
                currMsgFields,
                baseKey
              ));
          if (shouldRetireDup) {
            const prevSpecs = prevMsgFields.specsByBaseKey.get(baseKey);
            if (prevSpecs && prevSpecs.size > 0) {
              const g = getOrCreateScopeGroup(cCont);
              if (!g.retiredBaseKeys.has(baseKey)) {
                g.retiredBaseKeys.add(baseKey);
                for (const sp of prevSpecs) {
                  if (!g.deletedSpecs.has(sp)) {
                    if (g.deletedSpecs.size >= 64) {
                      g.overflow = true;
                      break;
                    }
                    g.deletedSpecs.add(sp);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Derive exact previous-line correspondence from `allTextHunks` (no fixed `+4` scan limit!)
  // so wrapping unchanged interior lines after arbitrarily many replaced/removed preceding lines
  // always invalidates obsolete root/container refs (H1-R56, H1-R60).
  const prevLineCount = prevStructureIndex.lines.length;
  const hunksForMap =
    Array.isArray(allTextHunks) && allTextHunks.length > 0 ? allTextHunks : targetHunks;
  const mapCurrLineToPrevLines = (ci) => {
    let delta = 0;
    for (const h of hunksForMap) {
      const aS = Number.isInteger(h.aLineStart) ? h.aLineStart : 0;
      const aE = Number.isInteger(h.aLineEnd) ? h.aLineEnd : aS;
      const bS = Number.isInteger(h.bLineStart) ? h.bLineStart : 0;
      const bE = Number.isInteger(h.bLineEnd) ? h.bLineEnd : bS;
      if (ci < bS) {
        const pli = ci + delta;
        return pli >= 0 && pli < prevLineCount ? [pli] : [];
      }
      if (ci < bE) {
        const out = [];
        const endCap = Math.min(prevLineCount, aE);
        for (let pli = Math.max(0, aS); pli < endCap; pli++) out.push(pli);
        return out;
      }
      delta = aE - bE;
    }
    const pli = ci + delta;
    return pli >= 0 && pli < prevLineCount ? [pli] : [];
  };

  for (const cCont of newContainers) {
    const cEndCap = Math.min(currStructureIndex.lines.length - 1, cCont.endLine);
    // Include `cEndCap` for Markdown headings (whose final content line IS `endLine`, H1-R47);
    // XML closing tags (`</box>`) naturally produce no field match in `prev`.
    const lastInteriorLine = cCont.enclosingTag ? cEndCap - 1 : cEndCap;
    const seenPrevLines = new Set();
    for (let ci = cCont.startLine + 1; ci <= lastInteriorLine; ci++) {
      const cTrim = String(currStructureIndex.lines[ci] || '').trim();
      if (!cTrim) continue;
      const prevCandidates = mapCurrLineToPrevLines(ci);
      for (const pli of prevCandidates) {
        if (seenPrevLines.has(pli)) continue;
        const pTrim = String(prevStructureIndex.lines[pli] || '').trim();
        if (!pTrim || pTrim !== cTrim) continue;
        seenPrevLines.add(pli);
        const pCont = findLineStructuralContainer(prevText, prevStructureIndex, pli);
        const pScopeId = pCont?.instanceId || '';
        if (pScopeId === cCont.instanceId) continue;

        const pStartLine = pCont ? pCont.startLine : 0;
        const pEndLine = pCont ? pCont.endLine : prevStructureIndex.lines.length - 1;
        const pEncTag = pCont?.enclosingTag || '';
        const pStats = prevStructureIndex.getContainerStats(pStartLine, pEndLine, pEncTag);

        const g = getOrCreateScopeGroup(pCont);

        if (pStats.status !== 'indexed') {
          g.unindexed = true;
          continue;
        }
        const fid = prevStructureIndex.getLineFieldId(pli, pEncTag);
        if (!fid) continue;
        const spec = describeFieldAtLine(pli, fid, pStats, pStartLine).canonicalSuffix;
        if (!g.deletedSpecs.has(spec)) {
          if (g.deletedSpecs.size >= 64) g.overflow = true;
          else g.deletedSpecs.add(spec);
        }
      }
    }
  }

  const scopes = [];
  for (const g of groupsByScope.values()) {
    if (!g.unindexed && !g.overflow && g.deletedSpecs.size === 0) continue;
    scopes.push({
      enclosingTag: g.enclosingTag,
      enclosingHeading: g.enclosingHeading,
      containerInstanceId: g.containerInstanceId,
      explicitRootScope: g.explicitRootScope,
      ancestorContainerIds: g.ancestorContainerIds,
      containerDisplayPath: g.containerDisplayPath,
      removedOwners: [],
      removedSubScopes: null,
      removedFieldSpecs: g.unindexed ? null : g.deletedSpecs.size > 0 ? [...g.deletedSpecs] : null,
      removedFieldNames: null,
      removedFieldTotalCount: g.deletedSpecs.size,
      removedFieldCoverage: g.unindexed ? 'unknown' : g.overflow ? 'overflow' : 'complete',
      suppressRemovalNotice: true,
    });
  }

  if (scopes.length === 0) return null;
  if (scopes.length === 1) return scopes[0];
  return { ...scopes[0], extraScopes: scopes.slice(1) };
}

function getNormalizedMemo(msg) {
  return typeof msg?.memo === 'string' && msg.memo.trim() ? msg.memo.trim() : '';
}

function hasConflictingMemo(pm, cm) {
  const pMemo = getNormalizedMemo(pm);
  const cMemo = getNormalizedMemo(cm);
  return Boolean(pMemo && cMemo && pMemo !== cMemo);
}

function diceOverlap(aSet, bSet) {
  if (!aSet || !bSet || aSet.size === 0 || bSet.size === 0) return 0;
  let shared = 0;
  for (const item of aSet) {
    if (bSet.has(item)) shared += 1;
  }
  return (2 * shared) / (aSet.size + bSet.size);
}

function multisetLineDice(aCounts, aTotal, bCounts, bTotal) {
  if (!aCounts || !bCounts || aTotal === 0 || bTotal === 0) return 0;
  let shared = 0;
  const [smaller, larger] = aCounts.size <= bCounts.size ? [aCounts, bCounts] : [bCounts, aCounts];
  for (const [line, cnt] of smaller.entries()) {
    const other = larger.get(line);
    if (other) shared += cnt < other ? cnt : other;
  }
  return (2 * shared) / (aTotal + bTotal);
}

const STRONG_XML_IDENTITY_KEYS = ['id', 'name', 'key', 'char', 'character', 'entity', 'slot'];

/**
 * Skip leading XML prolog constructs across line boundaries: whitespace, comments (`<!-- ... -->`),
 * processing instructions (`<? ... ?>`), and DOCTYPE declarations including `[ ... ]` internal
 * subsets with quoted strings and nested comments/PIs (H1-R53, H1-R58, H1-R63).
 */
function skipXmlPrologOffset(text) {
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    while (pos < len && /\s/.test(text[pos])) pos += 1;
    if (pos >= len) break;
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end < 0) return len;
      pos = end + 3;
      continue;
    }
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      if (end < 0) return len;
      pos = end + 2;
      continue;
    }
    if (text[pos] === '<' && text[pos + 1] === '!' && /^<!DOCTYPE\b/i.test(text.slice(pos, pos + 10))) {
      let i = pos + 9;
      let bracketDepth = 0;
      let quote = null;
      let closed = false;
      while (i < len) {
        const ch = text[i];
        if (quote) {
          if (ch === quote) quote = null;
          i += 1;
          continue;
        }
        if (bracketDepth > 0) {
          if (text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i + 4);
            if (end < 0) return len;
            i = end + 3;
            continue;
          }
          if (text.startsWith('<?', i)) {
            const end = text.indexOf('?>', i + 2);
            if (end < 0) return len;
            i = end + 2;
            continue;
          }
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          i += 1;
          continue;
        }
        if (ch === '[') {
          bracketDepth += 1;
          i += 1;
          continue;
        }
        if (ch === ']' && bracketDepth > 0) {
          bracketDepth -= 1;
          i += 1;
          continue;
        }
        if (ch === '>' && bracketDepth === 0) {
          pos = i + 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return len;
      continue;
    }
    break;
  }
  return pos;
}

/**
 * Mask XML comments (`<!-- ... -->`), processing instructions (`<? ... ?>`), and CDATA sections
 * (`<![CDATA[ ... ]]>`) throughout a document body (preserving line breaks) so example tags or
 * headers inside comments never register as sibling entity identities (H1-R69).
 */
function stripXmlNonElementRegions(text) {
  let out = '';
  let i = 0;
  const len = text.length;
  const maskRegion = (endPos) => {
    for (let k = i; k < endPos; k++) {
      out += text.charCodeAt(k) === 10 ? '\n' : ' ';
    }
    i = endPos;
  };
  while (i < len) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      maskRegion(end >= 0 ? end + 3 : len);
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      maskRegion(end >= 0 ? end + 3 : len);
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      maskRegion(end >= 0 ? end + 2 : len);
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function extractPrimaryMessageIdentity(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;

  // 1. Primary outer XML opening tag carrying a strong structural identity attribute (`id`, `name`, `key`, etc.).
  //    Consume leading XML declarations (`<?xml ...?>`), DOCTYPE (including `[...]` internal subsets),
  //    and comments (`<!-- ... -->`) across line boundaries (H1-R53, H1-R58, H1-R63), strip non-element
  //    comment/PI/CDATA regions throughout the body (H1-R69), and do NOT return early so we also collect
  //    any single-owner entity header (H1-R43).
  let xmlIdentity = null;
  const fullText = lines.join('\n');
  const contentOffset = skipXmlPrologOffset(fullText);
  const restAfterProlog = stripXmlNonElementRegions(fullText.slice(contentOffset));
  const cleanedBodyLines = restAfterProlog.split('\n').map((l) => l.trim());
  const firstOpen = restAfterProlog.match(/^<([A-Za-z가-힣_][\w가-힣.:-]*)(\s+[^<>]+)>/);
  if (firstOpen && !restAfterProlog.startsWith('</')) {
    const tag = firstOpen[1].toLowerCase();
    const attr = extractXmlAttrInfo(firstOpen[2], STRONG_XML_IDENTITY_KEYS);
    if (attr?.attrId) {
      const distinctIds = new Set([attr.attrId]);
      const afterFirstOpen = restAfterProlog.slice(firstOpen[0].length);
      const firstNewline = afterFirstOpen.indexOf('\n');
      const sameLineRest = firstNewline >= 0 ? afterFirstOpen.slice(0, firstNewline) : afterFirstOpen;
      if (sameLineRest) {
        const sameLineRe = /<([A-Za-z가-힣_][\w가-힣.:-]*)(\s+[^<>]+)>/g;
        let sm;
        while ((sm = sameLineRe.exec(sameLineRest)) !== null) {
          if (sm[1].toLowerCase() === tag) {
            const other = extractXmlAttrInfo(sm[2], STRONG_XML_IDENTITY_KEYS);
            if (other?.attrId) distinctIds.add(other.attrId);
          }
        }
      }
      let openEndRelLine = 0;
      for (let i = 0; i < firstOpen[0].length; i++) {
        if (firstOpen[0].charCodeAt(i) === 10) openEndRelLine += 1;
      }
      for (let i = openEndRelLine + 1; i < cleanedBodyLines.length; i++) {
        const line = cleanedBodyLines[i];
        if (!line) continue;
        const m = line.match(/^<([A-Za-z가-힣_][\w가-힣.:-]*)(\s+[^<>]+)>/);
        if (m && !line.startsWith('</') && m[1].toLowerCase() === tag) {
          const other = extractXmlAttrInfo(m[2], STRONG_XML_IDENTITY_KEYS);
          if (other?.attrId) distinctIds.add(other.attrId);
        }
      }
      if (distinctIds.size === 1) {
        const eqIdx = attr.attrId.indexOf('=');
        const attrKey = eqIdx >= 0 ? attr.attrId.slice(0, eqIdx) : 'id';
        const attrVal = eqIdx >= 0 ? attr.attrId.slice(eqIdx + 1) : attr.attrId;
        xmlIdentity = {
          tag,
          attrKey,
          attrVal,
          full: `xml:${tag}[${attr.attrId}]`,
        };
      }
    }
  }

  // 2. Single-owner entity header (`[Alice]` or `Name: Alice` / `이름: 앨리스`) near the top of the message.
  //    Deliberately excludes Markdown headings (`# Status - Day 1`) so evolving subtitles still align.
  let ownerIdentity = null;
  const entityOwners = new Set();
  let firstOwnerIdx = -1;
  for (let i = 0; i < cleanedBodyLines.length; i++) {
    const l = cleanedBodyLines[i];
    if (!l) continue;
    const isBracket = /^\[([^\[\]\r\n]{1,48})\]\s*:?\s*$/.test(l);
    const hdr = extractOwnerHeaderInfo(l);
    if (hdr && (isBracket || hdr.kind === 'named_field')) {
      entityOwners.add(hdr.key);
      if (firstOwnerIdx < 0) firstOwnerIdx = i;
    }
  }
  if (entityOwners.size === 1 && firstOwnerIdx >= 0 && firstOwnerIdx <= 2) {
    ownerIdentity = [...entityOwners][0];
  }

  if (!xmlIdentity && !ownerIdentity) return null;
  const comparableKey = ownerIdentity || xmlIdentity?.attrVal || null;
  const anchorKey = xmlIdentity ? xmlIdentity.full : `owner:${ownerIdentity}`;
  return {
    xmlIdentity,
    ownerIdentity,
    comparableKey,
    anchorKey,
  };
}

function extractMessageAlignFeatures(msg) {
  const text = String(msg?.content || '').trim();
  const allLines = text
    ? text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  // Resolve primary XML/owner identity from the FULL original message lines before applying
  // the 400-line similarity-feature cap so long leading XML comments/prologs never drop identity (H1-R65).
  const primaryIdentity = extractPrimaryMessageIdentity(allLines);
  const lines = allLines.slice(0, 400);
  const lineCounts = new Map();
  const xmlTags = new Set();
  let primaryTag = primaryIdentity?.xmlIdentity?.tag || '';
  const headings = new Set();
  const fieldKeys = new Set();

  for (const l of lines) {
    lineCounts.set(l, (lineCounts.get(l) || 0) + 1);
    const tagMatch = l.match(/^<([A-Za-z가-힣_][\w가-힣.-]*)(?:[\s>]|$)/);
    if (tagMatch && !l.startsWith('</')) {
      const t = tagMatch[1].toLowerCase();
      if (!primaryTag) primaryTag = t;
      xmlTags.add(t);
    }
    const headMatch = l.match(/^#{1,6}\s+(.+)$/);
    if (headMatch) {
      headings.add(headMatch[1].trim().toLowerCase());
    }
    const ownerMatch = l.match(/^\[([^\[\]]{1,40})\]$/);
    if (ownerMatch) {
      fieldKeys.add(`[${ownerMatch[1].trim().toLowerCase()}]`);
    } else {
      const keyMatch = l.match(/^(?:[-*•]\s*)?([A-Za-z가-힣_][\w가-힣\s-]{0,28})\s*[:=]/);
      if (keyMatch) {
        fieldKeys.add(keyMatch[1].trim().toLowerCase());
      }
    }
  }

  return {
    role: msg?.role || '',
    memo: getNormalizedMemo(msg),
    empty: !text,
    lineCounts,
    lineTotal: lines.length,
    xmlTags,
    primaryTag,
    primaryIdentity,
    headings,
    fieldKeys,
  };
}

function computeMessagePairScore(fa, fb) {
  if (!fa || !fb || fa.role !== fb.role) return -Infinity;
  if (fa.memo && fb.memo && fa.memo !== fb.memo) return -Infinity;
  if (fa.empty && fb.empty) return 1.0;
  if (fa.empty || fb.empty) return fa.memo && fa.memo === fb.memo ? 1.5 : -Infinity;

  // Reject conflicting primary structural identities across BOTH same-format (`<card id="Alice">` vs
  // `<card id="Bob">`) AND mixed-format (`<card id="Bob">` vs `<card>\nName: Alice`) cards (H1-R37, H1-R43).
  let identityBonus = 0;
  const idA = fa.primaryIdentity;
  const idB = fb.primaryIdentity;
  if (idA && idB) {
    if (idA.xmlIdentity && idB.xmlIdentity && idA.xmlIdentity.tag === idB.xmlIdentity.tag) {
      if (idA.xmlIdentity.full !== idB.xmlIdentity.full) return -Infinity;
      identityBonus = 1.2;
    }
    if (idA.ownerIdentity && idB.ownerIdentity) {
      if (idA.ownerIdentity !== idB.ownerIdentity) return -Infinity;
      identityBonus = 1.2;
    }
    if (identityBonus === 0 && idA.comparableKey && idB.comparableKey) {
      if (idA.comparableKey !== idB.comparableKey) return -Infinity;
      if (Boolean(idA.xmlIdentity) !== Boolean(idB.xmlIdentity)) {
        identityBonus = 1.2;
      }
    }
  }

  const lineSim = multisetLineDice(fa.lineCounts, fa.lineTotal, fb.lineCounts, fb.lineTotal);

  let tagBonus = 0;
  if (fa.xmlTags.size > 0 && fb.xmlTags.size > 0) {
    const tagSim = diceOverlap(fa.xmlTags, fb.xmlTags);
    if (tagSim > 0) {
      tagBonus = Math.max(0.65 * tagSim, fa.primaryTag && fa.primaryTag === fb.primaryTag ? 0.55 : 0);
    } else {
      tagBonus = -0.6;
    }
  }

  let headingBonus = 0;
  if (fa.headings.size > 0 && fb.headings.size > 0) {
    const headSim = diceOverlap(fa.headings, fb.headings);
    headingBonus = headSim > 0 ? 0.5 * headSim : -0.35;
  }

  let keyBonus = 0;
  if (fa.fieldKeys.size > 0 && fb.fieldKeys.size > 0) {
    const keySim = diceOverlap(fa.fieldKeys, fb.fieldKeys);
    if (keySim > 0) keyBonus = 0.4 * keySim;
  }

  const sameMemoBonus = fa.memo && fb.memo && fa.memo === fb.memo ? 1.0 : 0;
  return lineSim + tagBonus + headingBonus + keyBonus + sameMemoBonus + identityBonus;
}

const GAP_MIN_MATCH_SCORE = 0.3;
const GAP_AMBIGUITY_MARGIN = 0.06;

function solveGapMonotonicDp(gapM, gapN, scores, forbidA = -1, forbidB = -1) {
  const cols = gapN + 1;
  const dp = new Float64Array((gapM + 1) * cols);
  for (let a = gapM - 1; a >= 0; a--) {
    const rowOff = a * cols;
    const nextRowOff = (a + 1) * cols;
    for (let b = gapN - 1; b >= 0; b--) {
      let best = dp[nextRowOff + b];
      const skipB = dp[rowOff + b + 1];
      if (skipB > best) best = skipB;
      if (!(a === forbidA && b === forbidB)) {
        const s = scores[a * gapN + b];
        if (s >= GAP_MIN_MATCH_SCORE) {
          const diag = s + dp[nextRowOff + b + 1];
          if (diag > best) best = diag;
        }
      }
      dp[rowOff + b] = best;
    }
  }
  return dp;
}

/**
 * Align an unmatched gap `prevPrefix[pStart..pEnd)` vs `currPrefix[cStart..cEnd)` using
 * weighted monotonic DP with structural tag/heading/field bonuses, forbidding conflicting memos,
 * and rejecting ambiguous matches so uncertain replacements receive fresh `stableMessageId`s (H1-R34).
 */
function alignUnmatchedGap(prevPrefix, currPrefix, pStart, pEnd, cStart, cEnd, outPairs) {
  const gapM = pEnd - pStart;
  const gapN = cEnd - cStart;
  if (gapM === 0) {
    for (let j = cStart; j < cEnd; j++) outPairs.push({ kind: 'added', prevIdx: null, currIdx: j });
    return;
  }
  if (gapN === 0) {
    for (let i = pStart; i < pEnd; i++) outPairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
    return;
  }

  // Fallback cap for pathological massive unmatched gaps
  if (gapM * gapN > 2500) {
    for (let i = pStart; i < pEnd; i++) outPairs.push({ kind: 'removed', prevIdx: i, currIdx: null });
    for (let j = cStart; j < cEnd; j++) outPairs.push({ kind: 'added', prevIdx: null, currIdx: j });
    return;
  }

  const prevFeats = [];
  for (let a = 0; a < gapM; a++) prevFeats.push(extractMessageAlignFeatures(prevPrefix[pStart + a]));
  const currFeats = [];
  for (let b = 0; b < gapN; b++) currFeats.push(extractMessageAlignFeatures(currPrefix[cStart + b]));

  // Reserve unique matching primary structural identity anchors (e.g. `<card id="Bob">` <-> `<card id="Bob">`)
  // BEFORE running similarity-based DP so two unrelated/mixed-format cards can never outvote a surviving
  // uniquely-identified entity (H1-R43).
  const prevIdCounts = new Map();
  const prevIdPos = new Map();
  for (let a = 0; a < gapM; a++) {
    const key = prevFeats[a].primaryIdentity?.anchorKey;
    if (!key) continue;
    const next = (prevIdCounts.get(key) || 0) + 1;
    prevIdCounts.set(key, next);
    if (next === 1) prevIdPos.set(key, a);
    else prevIdPos.delete(key);
  }
  const currIdCounts = new Map();
  const currIdPos = new Map();
  for (let b = 0; b < gapN; b++) {
    const key = currFeats[b].primaryIdentity?.anchorKey;
    if (!key) continue;
    const next = (currIdCounts.get(key) || 0) + 1;
    currIdCounts.set(key, next);
    if (next === 1) currIdPos.set(key, b);
    else currIdPos.delete(key);
  }
  const idCandPairs = [];
  for (let a = 0; a < gapM; a++) {
    const key = prevFeats[a].primaryIdentity?.anchorKey;
    if (!key || prevIdCounts.get(key) !== 1 || currIdCounts.get(key) !== 1) continue;
    const b = currIdPos.get(key);
    if (
      b !== undefined &&
      prevFeats[a].role === currFeats[b].role &&
      !hasConflictingMemo(prevPrefix[pStart + a], currPrefix[cStart + b]) &&
      computeMessagePairScore(prevFeats[a], currFeats[b]) !== -Infinity
    ) {
      idCandPairs.push({ a, b });
    }
  }
  if (idCandPairs.length > 0) {
    // LIS on `b`
    const tails = [];
    const prevLink = new Int32Array(idCandPairs.length).fill(-1);
    for (let k = 0; k < idCandPairs.length; k++) {
      const val = idCandPairs[k].b;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (idCandPairs[tails[mid]].b < val) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prevLink[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const chosenIdAnchors = [];
    let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
    while (cur >= 0) {
      chosenIdAnchors.push(idCandPairs[cur]);
      cur = prevLink[cur];
    }
    chosenIdAnchors.reverse();
    let subP = pStart;
    let subC = cStart;
    for (const anc of chosenIdAnchors) {
      const absP = pStart + anc.a;
      const absC = cStart + anc.b;
      if (subP < absP || subC < absC) {
        alignUnmatchedGap(prevPrefix, currPrefix, subP, absP, subC, absC, outPairs);
      }
      outPairs.push({ kind: 'modified', prevIdx: absP, currIdx: absC });
      subP = absP + 1;
      subC = absC + 1;
    }
    if (subP < pEnd || subC < cEnd) {
      alignUnmatchedGap(prevPrefix, currPrefix, subP, pEnd, subC, cEnd, outPairs);
    }
    return;
  }

  const scores = new Float64Array(gapM * gapN);
  for (let a = 0; a < gapM; a++) {
    for (let b = 0; b < gapN; b++) {
      scores[a * gapN + b] = computeMessagePairScore(prevFeats[a], currFeats[b]);
    }
  }

  const cols = gapN + 1;
  const dp = solveGapMonotonicDp(gapM, gapN, scores);
  const bestTotalScore = dp[0];

  // Recover optimal matched pairs monotonically
  const matched = [];
  let a = 0;
  let b = 0;
  while (a < gapM && b < gapN) {
    const s = scores[a * gapN + b];
    const curVal = dp[a * cols + b];
    const diagVal = s >= GAP_MIN_MATCH_SCORE ? s + dp[(a + 1) * cols + (b + 1)] : -Infinity;
    const skipAVal = dp[(a + 1) * cols + b];
    const skipBVal = dp[a * cols + (b + 1)];
    if (diagVal >= curVal - 1e-9 && diagVal >= skipAVal - 1e-9 && diagVal >= skipBVal - 1e-9) {
      matched.push({ a, b, score: s });
      a += 1;
      b += 1;
    } else if (skipAVal >= skipBVal) {
      a += 1;
    } else {
      b += 1;
    }
  }

  // Reject any match that is ambiguous (an alternative alignment excluding `(a, b)` achieves
  // within GAP_AMBIGUITY_MARGIN of `bestTotalScore`), across the ENTIRE supported gap range
  // without exempting duplicate memos (unique memos are already anchored beforehand, H1-R34, H1-R39).
  const confirmedMatches = [];
  for (const m of matched) {
    const altDp = solveGapMonotonicDp(gapM, gapN, scores, m.a, m.b);
    if (bestTotalScore - altDp[0] <= GAP_AMBIGUITY_MARGIN) {
      continue;
    }
    confirmedMatches.push(m);
  }

  // Emit removed / added / modified operations monotonically around confirmed matches
  let curA = 0;
  let curB = 0;
  for (const m of confirmedMatches) {
    while (curA < m.a) {
      outPairs.push({ kind: 'removed', prevIdx: pStart + curA, currIdx: null });
      curA += 1;
    }
    while (curB < m.b) {
      outPairs.push({ kind: 'added', prevIdx: null, currIdx: cStart + curB });
      curB += 1;
    }
    outPairs.push({ kind: 'modified', prevIdx: pStart + m.a, currIdx: cStart + m.b });
    curA = m.a + 1;
    curB = m.b + 1;
  }
  while (curA < gapM) {
    outPairs.push({ kind: 'removed', prevIdx: pStart + curA, currIdx: null });
    curA += 1;
  }
  while (curB < gapN) {
    outPairs.push({ kind: 'added', prevIdx: null, currIdx: cStart + curB });
    curB += 1;
  }
}

/**
 * Align two prefix message lists using:
 * 1. Top-priority unique identical `memo` anchors + exact-fingerprint anchors (never matching
 *    conflicting non-empty memos).
 * 2. Weighted monotonic gap DP across every unmatched span (handling 2..5+ simultaneous dynamic
 *    lorebook insertions, structural tag/heading bonuses, and fresh-ID demotion on ambiguity, H1-R34).
 */
function alignPrefixMessages(prevPrefix, currPrefix) {
  const m = prevPrefix.length;
  const n = currPrefix.length;

  const prevFps = prevPrefix.map(messageFingerprint);
  const currFps = currPrefix.map(messageFingerprint);
  const prevMemos = prevPrefix.map(getNormalizedMemo);
  const currMemos = currPrefix.map(getNormalizedMemo);

  const pairs = [];

  // Trim identical leading and trailing (fingerprint + memo) runs first
  let sP = 0;
  let sC = 0;
  while (sP < m && sC < n && prevFps[sP] === currFps[sC] && prevMemos[sP] === currMemos[sC]) {
    pairs.push({ kind: 'same', prevIdx: sP, currIdx: sC });
    sP += 1;
    sC += 1;
  }

  let eP = m;
  let eC = n;
  const trailingSame = [];
  while (
    eP > sP &&
    eC > sC &&
    prevFps[eP - 1] === currFps[eC - 1] &&
    prevMemos[eP - 1] === currMemos[eC - 1]
  ) {
    eP -= 1;
    eC -= 1;
    trailingSame.push({ kind: 'same', prevIdx: eP, currIdx: eC });
  }
  trailingSame.reverse();

  const midM = eP - sP;
  const midN = eC - sC;
  if (midM === 0 && midN === 0) {
    pairs.push(...trailingSame);
    return pairs;
  }

  // Count non-empty memos within the active middle range so unique identical memos get top-priority anchors
  const prevMemoCounts = new Map();
  for (let i = sP; i < eP; i++) {
    if (prevMemos[i]) prevMemoCounts.set(prevMemos[i], (prevMemoCounts.get(prevMemos[i]) || 0) + 1);
  }
  const currMemoCounts = new Map();
  for (let j = sC; j < eC; j++) {
    if (currMemos[j]) currMemoCounts.set(currMemos[j], (currMemoCounts.get(currMemos[j]) || 0) + 1);
  }

  const isUniqueMemoAnchor = (pi, cj) =>
    Boolean(
      prevMemos[pi] &&
        prevMemos[pi] === currMemos[cj] &&
        prevPrefix[pi]?.role === currPrefix[cj]?.role &&
        prevMemoCounts.get(prevMemos[pi]) === 1 &&
        currMemoCounts.get(currMemos[cj]) === 1
    );

  const lisOnCurrIdx = (candPairs) => {
    if (!Array.isArray(candPairs) || candPairs.length === 0) return [];
    const tails = [];
    const prevLink = new Int32Array(candPairs.length).fill(-1);
    for (let k = 0; k < candPairs.length; k++) {
      const val = candPairs[k].currIdx;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (candPairs[tails[mid]].currIdx < val) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prevLink[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const chosen = [];
    let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
    while (cur >= 0) {
      chosen.push(candPairs[cur]);
      cur = prevLink[cur];
    }
    chosen.reverse();
    return chosen;
  };

  const anchors = [];
  if (midM > 0 && midN > 0) {
    if (midM * midN <= 120_000) {
      // Exact lexicographic optimization maximizing (uniqueMemoCount, exactFpCount) using
      // Float64Array integer arithmetic (exact up to 2^53 - 1, H1-R40).
      const cols = midN + 1;
      const FP_WEIGHT = 1;
      const MEMO_WEIGHT = Math.max(midM, midN) + 1;
      const dp = new Float64Array((midM + 1) * cols);
      for (let i = midM - 1; i >= 0; i--) {
        const pi = sP + i;
        const rowOff = i * cols;
        const nextRowOff = (i + 1) * cols;
        for (let j = midN - 1; j >= 0; j--) {
          const cj = sC + j;
          let weight = 0;
          if (isUniqueMemoAnchor(pi, cj)) {
            weight = MEMO_WEIGHT;
          } else if (prevFps[pi] === currFps[cj] && !hasConflictingMemo(prevPrefix[pi], currPrefix[cj])) {
            weight = FP_WEIGHT;
          }
          let best = dp[nextRowOff + j];
          const skipC = dp[rowOff + j + 1];
          if (skipC > best) best = skipC;
          if (weight > 0) {
            const diag = weight + dp[nextRowOff + j + 1];
            if (diag > best) best = diag;
          }
          dp[rowOff + j] = best;
        }
      }

      let i = 0;
      let j = 0;
      while (i < midM && j < midN) {
        const pi = sP + i;
        const cj = sC + j;
        let weight = 0;
        let kind = null;
        if (isUniqueMemoAnchor(pi, cj)) {
          weight = MEMO_WEIGHT;
          kind = prevFps[pi] === currFps[cj] ? 'same' : 'modified';
        } else if (prevFps[pi] === currFps[cj] && !hasConflictingMemo(prevPrefix[pi], currPrefix[cj])) {
          weight = FP_WEIGHT;
          kind = 'same';
        }
        const curVal = dp[i * cols + j];
        if (weight > 0 && curVal === weight + dp[(i + 1) * cols + (j + 1)]) {
          anchors.push({ kind, prevIdx: pi, currIdx: cj });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
          i += 1;
        } else {
          j += 1;
        }
      }
    } else {
      // Large-chat O(k log k) two-stage priority LIS: lock maximum unique memo anchors FIRST,
      // then run unique exact-fp LIS inside each gap between chosen memo anchors (H1-R40).
      const currUniqueMemoPos = new Map();
      for (let j = sC; j < eC; j++) {
        if (currMemos[j] && currMemoCounts.get(currMemos[j]) === 1) {
          currUniqueMemoPos.set(currMemos[j], j);
        }
      }
      const memoCands = [];
      for (let i = sP; i < eP; i++) {
        if (prevMemos[i] && prevMemoCounts.get(prevMemos[i]) === 1 && currUniqueMemoPos.has(prevMemos[i])) {
          const cj = currUniqueMemoPos.get(prevMemos[i]);
          if (prevPrefix[i]?.role === currPrefix[cj]?.role) {
            memoCands.push({
              kind: prevFps[i] === currFps[cj] ? 'same' : 'modified',
              prevIdx: i,
              currIdx: cj,
            });
          }
        }
      }
      const chosenMemos = lisOnCurrIdx(memoCands);

      const prevFpCounts = new Map();
      for (let i = sP; i < eP; i++) prevFpCounts.set(prevFps[i], (prevFpCounts.get(prevFps[i]) || 0) + 1);
      const currFpCounts = new Map();
      const currUniqueFpPos = new Map();
      for (let j = sC; j < eC; j++) {
        const next = (currFpCounts.get(currFps[j]) || 0) + 1;
        currFpCounts.set(currFps[j], next);
        if (next === 1) currUniqueFpPos.set(currFps[j], j);
        else currUniqueFpPos.delete(currFps[j]);
      }

      const bounds = [
        { prevIdx: sP - 1, currIdx: sC - 1, isSentinel: true },
        ...chosenMemos,
        { prevIdx: eP, currIdx: eC, isSentinel: true },
      ];
      for (let bIdx = 0; bIdx < bounds.length - 1; bIdx++) {
        const left = bounds[bIdx];
        const right = bounds[bIdx + 1];
        const pLo = left.prevIdx + 1;
        const pHi = right.prevIdx;
        const cLo = left.currIdx + 1;
        const cHi = right.currIdx;
        if (pLo < pHi && cLo < cHi) {
          const fpCands = [];
          for (let i = pLo; i < pHi; i++) {
            if (prevFpCounts.get(prevFps[i]) === 1 && currUniqueFpPos.has(prevFps[i])) {
              const cj = currUniqueFpPos.get(prevFps[i]);
              if (cj >= cLo && cj < cHi && !hasConflictingMemo(prevPrefix[i], currPrefix[cj])) {
                fpCands.push({ kind: 'same', prevIdx: i, currIdx: cj });
              }
            }
          }
          if (fpCands.length > 0) {
            anchors.push(...lisOnCurrIdx(fpCands));
          }
        }
        if (!right.isSentinel) {
          anchors.push(right);
        }
      }
    }
  }

  // Align every unmatched gap between consecutive hard anchors
  let curP = sP;
  let curC = sC;
  for (const anc of anchors) {
    if (anc.prevIdx > curP || anc.currIdx > curC) {
      alignUnmatchedGap(prevPrefix, currPrefix, curP, anc.prevIdx, curC, anc.currIdx, pairs);
    }
    pairs.push(anc);
    curP = anc.prevIdx + 1;
    curC = anc.currIdx + 1;
  }
  if (eP > curP || eC > curC) {
    alignUnmatchedGap(prevPrefix, currPrefix, curP, eP, curC, eC, pairs);
  }

  pairs.push(...trailingSame);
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
  { baseText = '', slotNeg = 0, suppressRemovedFragments = false } = {}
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

  // Pass 1: Build multiset of deleted paragraphs & long lines from `beforeText`
  const delParaCounts = new Map();
  const delLineCounts = new Map();
  for (const h of list) {
    const before = String(h?.beforeText || '');
    if (!before) continue;
    for (const para of splitParagraphsPreserveTrim(before)) {
      if (estimateTokens(para) >= MIN_REORDER_BLOCK_TOKENS) {
        delParaCounts.set(para, (delParaCounts.get(para) || 0) + 1);
      }
    }
    for (const rawLine of before.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        delLineCounts.set(line, (delLineCounts.get(line) || 0) + 1);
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
  let reorderedSavedChars = 0;
  let reorderedSavedTokens = 0;
  let baselineRefSavedChars = 0;
  let baselineRefSavedTokens = 0;
  let removedFragmentChars = 0;

  const consumeParaFromDel = (para) => {
    const c = delParaCounts.get(para) || 0;
    if (c <= 0) return false;
    delParaCounts.set(para, c - 1);
    for (const rawLine of para.split('\n')) {
      const line = rawLine.trim();
      if (estimateTokens(line) >= MIN_REORDER_BLOCK_TOKENS) {
        const lc = delLineCounts.get(line) || 0;
        if (lc > 0) delLineCounts.set(line, lc - 1);
      }
    }
    return true;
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

  for (const h of list) {
    if (h.changeKind === 'removed') {
      if (suppressRemovedFragments) {
        removedFragmentChars += String(h.beforeText || '').length;
        continue;
      }
      filtered.push(h);
      continue;
    }

    const after = String(h.afterText || '');
    if (!after.trim()) continue;

    const paras = splitParagraphsPreserveTrim(after);
    const keptParas = [];
    let strippedAny = false;

    for (const para of paras) {
      const paraTok = estimateTokens(para);
      if (paraTok >= MIN_REORDER_BLOCK_TOKENS && consumeParaFromDel(para)) {
        reorderedSavedChars += para.length;
        reorderedSavedTokens += paraTok;
        strippedAny = true;
        continue;
      }
      if (paraTok >= MIN_BASELINE_REF_BLOCK_TOKENS && baseLongParas.has(para)) {
        recordBaselineRef(para);
        strippedAny = true;
        continue;
      }

      // Check individual lines inside this paragraph
      const lines = para.split('\n');
      const keptLines = [];
      let strippedLineInPara = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        const lineTok = estimateTokens(line);
        if (lineTok >= MIN_REORDER_BLOCK_TOKENS && (delLineCounts.get(line) || 0) > 0) {
          delLineCounts.set(line, delLineCounts.get(line) - 1);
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

    if (!strippedAny) {
      filtered.push(h);
      continue;
    }

    const nextAfter = keptParas.join('\n\n').trim();
    if (!nextAfter) continue;

    filtered.push({
      ...h,
      afterText: nextAfter,
      // When reordered/baseline text was stripped, clear redundant moved beforeText so
      // `changedChars` reflects only the genuinely new/changed text!
      beforeText: h.changeKind === 'added' ? '' : String(h.beforeText || '').slice(0, nextAfter.length),
      compactCombined: true,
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

/**
 * Extract all prefix diff hunks between previous raw messages and current raw messages,
 * with L0..L4 candidate boundaries and zero-cost structural source hints.
 * @param {RisuMessage[]} prevRawMessages
 * @param {RisuMessage[]} currRawMessages
 * @param {Record<string, any>} [options]
 * @returns {DiffSummary}
 */
export function extractPrefixDiff(prevRawMessages, currRawMessages, options = {}) {
  const chatMessageIds = options.chatMessageIds || new Set();
  const lorebookHints = options.lorebookHints || [];
  const frontTrimmedIds = options.frontTrimmedIds || new Set();
  const chatMeta = options.chatMeta || null;
  const prevChatMeta = options.prevChatMeta !== undefined ? options.prevChatMeta : null;
  const postCountOverride =
    Number.isInteger(options.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : null;
  const isSlidingWindow = frontTrimmedIds.size > 0;

  const prevZone = extractPrefixZone(
    prevRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.prevPreChatSplitIdx) ? options.prevPreChatSplitIdx : null,
    prevChatMeta,
    postCountOverride
  );
  const currZone = extractPrefixZone(
    currRawMessages,
    chatMessageIds,
    isSlidingWindow && Number.isInteger(options.currPreChatSplitIdx) ? options.currPreChatSplitIdx : null,
    chatMeta,
    postCountOverride
  );

  let currOverlapPrefix;
  let newTailMessages;
  let prevCompareEntries;
  let currCompareEntries;
  let shiftedTailPairs = [];
  let shiftedTailInPrefix = 0;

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
      ? prevZone.part.rescuedAnchors?.get(prevZone.part.chatEnd) ||
        getTurnMessageId(prevLastChat, prevZone.part.chatEnd)
      : null;

    let currOverlapEnd = Math.min(currZone.prefixMessages.length, prevPrefixEnd);
    const hasUniquePrevLastChatId =
      Boolean(prevLastChatId) &&
      !prevLastChatId.startsWith('idx:') &&
      !prevLastChatId.startsWith('anon:');

    if (hasUniquePrevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) =>
          (currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx)) === prevLastChatId
      );
      if (foundIdx >= 0) {
        currOverlapEnd = foundIdx + 1;
      } else if (isSlidingWindow) {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    } else if (isSlidingWindow && prevLastChatId) {
      const foundIdx = currZone.prefixMessages.findIndex(
        (m, idx) =>
          idx < prevPrefixEnd &&
          (currZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx)) === prevLastChatId
      );
      if (foundIdx >= 0) {
        currOverlapEnd = foundIdx + 1;
      } else {
        currOverlapEnd = currZone.preChatMessages.length;
      }
    }

    // Check whether new chat turns were inserted right before a shifted trailing card/memory block
    // (e.g. [cardA, cardB, cardC, [Memory]] shifting +2 every turn because `[Memory]` was marked
    // removable). When detected, route the inserted turns cleanly to `newTailMessages` and compare
    // the shifted trailing cards pairwise instead of emitting fake added/removed hunks + duplicates!
    const shiftedInsert =
      !isSlidingWindow && !hasUniquePrevLastChatId && currZone.prefixMessages.length > prevPrefixEnd
        ? detectInsertedSliceBeforeShiftedTail(
            prevZone.prefixMessages,
            currZone.prefixMessages,
            chatMessageIds
          )
        : null;

    if (shiftedInsert) {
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

      prevCompareEntries = [];
      for (let idx = 0; idx < prevZone.prefixMessages.length; idx++) {
        const m = prevZone.prefixMessages[idx];
        if (isSlidingWindow) {
          const id = prevZone.part.rescuedAnchors?.get(idx) || getTurnMessageId(m, idx);
          if (frontTrimmedIds.has(id)) continue;
        }
        prevCompareEntries.push({ origIdx: idx, msg: m });
      }
      currCompareEntries = currOverlapPrefix.map((m, idx) => ({ origIdx: idx, msg: m }));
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

  const prevPrefixMessageIds = Array.isArray(options.prevPrefixMessageIds)
    ? options.prevPrefixMessageIds
    : null;
  let msgSeq = Number.isInteger(options.nextMessageSeq)
    ? Math.max(options.nextMessageSeq, prevZone.prefixMessages.length)
    : prevZone.prefixMessages.length;
  const getPrevStableMsgId = (origPrevIdx) =>
    (prevPrefixMessageIds && typeof prevPrefixMessageIds[origPrevIdx] === 'string' && prevPrefixMessageIds[origPrevIdx]) ||
    `m${origPrevIdx}`;
  const nextPrefixMessageIds = new Array(currZone.prefixMessages.length).fill(null);

  const alignments = alignPrefixMessages(prevCompareMsgs, currCompareMsgs);
  /** @type {DiffHunk[]} */
  const hunks = [];
  let changedChars = 0;
  let multimodalChanged = false;

  for (const pair of alignments) {
    if (pair.kind === 'same') {
      const pOrig = prevCompareEntries[pair.prevIdx].origIdx;
      const cOrig = currCompareEntries[pair.currIdx].origIdx;
      nextPrefixMessageIds[cOrig] = getPrevStableMsgId(pOrig);
      continue;
    }

    if (pair.kind === 'added') {
      const entry = currCompareEntries[pair.currIdx];
      const msg = entry.msg;
      const origCurrIdx = entry.origIdx;
      const stableMessageId = `m${msgSeq++}`;
      nextPrefixMessageIds[origCurrIdx] = stableMessageId;
      if (hasMultimodal(msg) || hasStructuredContent(msg)) {
        multimodalChanged = true;
      }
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
        stableMessageId,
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
          stableKeySeed: `${msg.role || 'system'}:${stableMessageId}:${enclosingTag || enclosingHeading || matchedLorebook || hashText(text.slice(0, 64))}`,
        },
      });
      continue;
    }

    if (pair.kind === 'removed') {
      const entry = prevCompareEntries[pair.prevIdx];
      const msg = entry.msg;
      const origPrevIdx = entry.origIdx;
      const stableMessageId = getPrevStableMsgId(origPrevIdx);
      if (hasMultimodal(msg) || hasStructuredContent(msg)) {
        multimodalChanged = true;
      }
      const text = String(msg?.content || '');
      if (!text.trim()) continue;
      changedChars += text.length;
      const matchedLorebook = matchLorebookHint(text, lorebookHints);
      hunks.push({
        id: `msg_${origPrevIdx}_removed_${hunks.length}`,
        changeKind: 'removed',
        isWholeMessageRemoved: true,
        messageIndex: origPrevIdx,
        prevMessageIndex: origPrevIdx,
        stableMessageId,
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
          stableKeySeed: `${msg.role || 'system'}:${stableMessageId}:${matchedLorebook || hashText(text.slice(0, 64))}`,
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
    const stableMessageId = getPrevStableMsgId(origPrevIdx);
    nextPrefixMessageIds[origCurrIdx] = stableMessageId;

    // Detect multimodal attachment changes AND any structured content/parts edit (e.g. caption edits
    // on structured multimodal messages) unconditionally so stale content is never reused (H4, H4-R2).
    const prevText = typeof prevMsg?.content === 'string' ? prevMsg.content : '';
    const currText = typeof currMsg?.content === 'string' ? currMsg.content : '';
    const structuredDiff =
      (hasStructuredContent(prevMsg) || hasStructuredContent(currMsg)) &&
      messageFingerprint(prevMsg) !== messageFingerprint(currMsg);
    if (structuredDiff || multimodalFingerprint(prevMsg) !== multimodalFingerprint(currMsg)) {
      multimodalChanged = true;
      changedChars += Math.ceil(totalPrevChars * 0.4);
      if (structuredDiff || prevText === currText) {
        continue;
      }
    }

    const rawTextHunks = diffTextHunks(prevText, currText);
    const msgStructureIndex = rawTextHunks.length > 0 ? createTextStructureIndex(currText) : null;
    const prevStructureIndex = rawTextHunks.length > 0 ? createTextStructureIndex(prevText) : null;
    const claimedDisappearedContainerIds = new Set();
    const removedMetaByRawIdx = new Map();
    if (prevStructureIndex) {
      for (let hi = 0; hi < rawTextHunks.length; hi++) {
        if (rawTextHunks[hi].changeKind === 'removed') {
          removedMetaByRawIdx.set(
            hi,
            inspectRemovedSpan(prevText, prevStructureIndex, currText, msgStructureIndex, rawTextHunks[hi], {
              claimedDisappearedContainerIds,
            })
          );
        }
      }
    }
    const transferHunks = prevStructureIndex
      ? buildStructuralTransferHunks(
          prevText,
          prevStructureIndex,
          currText,
          msgStructureIndex,
          rawTextHunks,
          claimedDisappearedContainerIds
        )
      : [];
    const textHunks = transferHunks.length > 0 ? [...rawTextHunks, ...transferHunks] : rawTextHunks;
    const msgHunksStart = hunks.length;
    for (let hi = 0; hi < textHunks.length; hi++) {
      const th = textHunks[hi];
      const deltaLen = Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const isRemoved = th.changeKind === 'removed';
      const removedMeta = isRemoved
        ? removedMetaByRawIdx.get(hi) ??
          inspectRemovedSpan(prevText, prevStructureIndex, currText, msgStructureIndex, th, {
            claimedDisappearedContainerIds,
          })
        : th.isStructuralTransfer
          ? mergeRemovedMetas(
              th.transferRemovedMeta || null,
              prevStructureIndex
                ? inspectAddedContainerScopeMigration(
                    prevText,
                    prevStructureIndex,
                    currText,
                    msgStructureIndex,
                    th,
                    rawTextHunks
                  )
                : null
            )
          : th.changeKind === 'modified' && prevStructureIndex
            ? mergeRemovedMetas(
                inspectModifiedDeletedFields(prevText, prevStructureIndex, currText, msgStructureIndex, th),
                inspectAddedContainerScopeMigration(prevText, prevStructureIndex, currText, msgStructureIndex, th, rawTextHunks)
              )
            : th.changeKind === 'added' && prevStructureIndex
              ? inspectAddedContainerScopeMigration(prevText, prevStructureIndex, currText, msgStructureIndex, th, rawTextHunks)
              : null;
      const ambiguousNarrativeRemoval =
        (isRemoved || th.changeKind === 'modified') &&
        hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) &&
        currText.trim().length > 0 &&
        currText.length <= 64000;
      const candidates = ambiguousNarrativeRemoval
        ? [
            {
              level: 'L4_message',
              start: 0,
              end: currText.length,
              text: currText.trim(),
              description: `Complete current message replacement (${currText.trim().length} chars)`,
              enclosingTag: removedMeta?.enclosingTag || null,
              enclosingHeading: removedMeta?.enclosingHeading || null,
              containerInstanceId: removedMeta?.containerInstanceId || null,
              containerDisplayPath: removedMeta?.containerDisplayPath || null,
              lineStart: 0,
            },
          ]
        : isRemoved
          ? []
        : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
            structureIndex: msgStructureIndex,
          });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      // Keep previous-scope deletion metadata strictly separate from current replacement hints
      // so unwrapping `<box id="B">\nHP: 30\n</box>` -> root `HP: 10` never leaks the obsolete
      // `<box id="B">` identity onto the new uncontained root replacement (H1-R52).
      const enclosingTag = isRemoved ? removedMeta?.enclosingTag || null : sectionCand?.enclosingTag || null;
      const enclosingHeading = isRemoved ? removedMeta?.enclosingHeading || null : sectionCand?.enclosingHeading || null;
      const containerInstanceId = isRemoved
        ? removedMeta?.containerInstanceId || null
        : sectionCand?.containerInstanceId || null;
      const containerDisplayPath = isRemoved
        ? removedMeta?.containerDisplayPath || null
        : sectionCand?.containerDisplayPath || null;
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
        stableMessageId,
        inPreChat: origCurrIdx < currZone.preChatMessages.length,
        aLineStart: th.aLineStart,
        bLineStart: th.bLineStart,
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
        ...(ambiguousNarrativeRemoval ? { ambiguousNarrativeRemoval: true } : {}),
        ...(th.isStructuralTransfer ? { isStructuralTransfer: true } : {}),
        ...(removedMeta ? { removedMeta } : {}),
        hints: {
          enclosingTag,
          enclosingHeading,
          containerInstanceId,
          containerDisplayPath,
          ...(isRemoved && removedMeta?.ownerDisplayLabel ? { ownerDisplayLabel: removedMeta.ownerDisplayLabel } : {}),
          ...(isRemoved && removedMeta?.subSectionDisplayLabel ? { subSectionDisplayLabel: removedMeta.subSectionDisplayLabel } : {}),
          matchedLorebook,
          positionLabel: `${capitalizeRole(currMsg.role)} #${origCurrIdx + 1}`,
          stableKeySeed: `${currMsg.role || 'system'}:${stableMessageId}:${containerInstanceId || enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
    if (hunks.length > msgHunksStart) {
      reconcileMessageHunkRemovalCounts(hunks.slice(msgHunksStart));
    }
  }

  // Pairwise diff any shifted trailing cards/memory blocks right after the inserted chat turns
  for (const sp of shiftedTailPairs) {
    const stableMessageId = getPrevStableMsgId(sp.prevIdx);
    nextPrefixMessageIds[sp.currIdx] = stableMessageId;
    if (messageFingerprint(sp.prevMsg) === messageFingerprint(sp.currMsg)) continue;
    const prevText = typeof sp.prevMsg?.content === 'string' ? sp.prevMsg.content : '';
    const currText = typeof sp.currMsg?.content === 'string' ? sp.currMsg.content : '';
    const structuredDiff =
      (hasStructuredContent(sp.prevMsg) || hasStructuredContent(sp.currMsg)) &&
      messageFingerprint(sp.prevMsg) !== messageFingerprint(sp.currMsg);
    if (structuredDiff || multimodalFingerprint(sp.prevMsg) !== multimodalFingerprint(sp.currMsg)) {
      multimodalChanged = true;
      changedChars += Math.ceil(totalPrevChars * 0.4);
      if (structuredDiff || prevText === currText) {
        continue;
      }
    } else if (prevText === currText) {
      continue;
    }

    const isLargeRolling = currText.length > 2400;
    const rawTextHunks = diffTextHunks(prevText, currText);
    let textHunks = rawTextHunks;
    if (isLargeRolling) {
      const filtered = filterReorderedFrozenTailHunks(rawTextHunks, currText, {
        suppressRemovedFragments: true,
      });
      textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    }

    const shiftedStructureIndex = textHunks.length > 0 ? createTextStructureIndex(currText) : null;
    const shiftedPrevStructureIndex = textHunks.length > 0 ? createTextStructureIndex(prevText) : null;
    const shiftedClaimedDisappeared = new Set();
    const shiftedRemovedByIdx = new Map();
    if (shiftedPrevStructureIndex) {
      for (let hi = 0; hi < textHunks.length; hi++) {
        if (!textHunks[hi].compactCombined && textHunks[hi].changeKind === 'removed') {
          shiftedRemovedByIdx.set(
            hi,
            inspectRemovedSpan(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, textHunks[hi], {
              claimedDisappearedContainerIds: shiftedClaimedDisappeared,
            })
          );
        }
      }
    }
    const shiftedTransfers =
      !isLargeRolling && shiftedPrevStructureIndex
        ? buildStructuralTransferHunks(
            prevText,
            shiftedPrevStructureIndex,
            currText,
            shiftedStructureIndex,
            rawTextHunks,
            shiftedClaimedDisappeared
          )
        : [];
    const finalShiftedHunks = shiftedTransfers.length > 0 ? [...textHunks, ...shiftedTransfers] : textHunks;
    const shiftedHunksStart = hunks.length;
    for (let hi = 0; hi < finalShiftedHunks.length; hi++) {
      const th = finalShiftedHunks[hi];
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      const isRemoved = th.changeKind === 'removed';
      const candidates = isRemoved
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
                lineStart: th.bLineStart,
              },
            ].filter((c) => Boolean(c.text))
          : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
              forFrozenTailSlot: isLargeRolling,
              structureIndex: shiftedStructureIndex,
            });
      const compactMigrationMeta =
        th.compactCombined && shiftedPrevStructureIndex
          ? inspectAddedContainerScopeMigration(
              prevText,
              shiftedPrevStructureIndex,
              currText,
              shiftedStructureIndex,
              Array.isArray(th.sourceHunks) ? th.sourceHunks : th,
              rawTextHunks
            )
          : null;
      let compactDerivedMeta = null;
      if (th.compactCombined && shiftedPrevStructureIndex && !isLargeRolling && Array.isArray(th.sourceHunks) && th.sourceHunks.length > 0) {
        for (const srcHunk of th.sourceHunks) {
          let srcMeta = null;
          if (srcHunk.changeKind === 'removed') {
            srcMeta = inspectRemovedSpan(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, srcHunk, {
              claimedDisappearedContainerIds: shiftedClaimedDisappeared,
            });
          } else if (srcHunk.changeKind === 'modified') {
            srcMeta = inspectModifiedDeletedFields(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, srcHunk);
          }
          if (srcMeta) compactDerivedMeta = mergeRemovedMetas(compactDerivedMeta, srcMeta);
        }
      }
      const compactUnknownMeta =
        th.compactCombined && !compactDerivedMeta && (isRemoved || String(th.beforeText || '').trim())
          ? {
              containerInstanceId: null,
              explicitRootScope: true,
              ancestorContainerIds: null,
              removedFieldSpecs: null,
              removedFieldCoverage: 'unknown',
              ...(isLargeRolling && !isRemoved ? { suppressRemovalNotice: true } : {}),
            }
          : null;
      const removedMeta = th.compactCombined
        ? mergeRemovedMetas(compactDerivedMeta || compactUnknownMeta, compactMigrationMeta)
        : th.isStructuralTransfer
          ? mergeRemovedMetas(
              th.transferRemovedMeta || null,
              shiftedPrevStructureIndex
                ? inspectAddedContainerScopeMigration(
                    prevText,
                    shiftedPrevStructureIndex,
                    currText,
                    shiftedStructureIndex,
                    th,
                    rawTextHunks
                  )
                : null
            )
          : shiftedPrevStructureIndex
            ? isRemoved
              ? shiftedRemovedByIdx.get(hi) ??
                inspectRemovedSpan(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th, {
                  claimedDisappearedContainerIds: shiftedClaimedDisappeared,
                })
              : th.changeKind === 'modified'
                ? mergeRemovedMetas(
                    inspectModifiedDeletedFields(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th),
                    inspectAddedContainerScopeMigration(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th, rawTextHunks)
                  )
                : th.changeKind === 'added'
                  ? inspectAddedContainerScopeMigration(prevText, shiftedPrevStructureIndex, currText, shiftedStructureIndex, th, rawTextHunks)
                  : null
            : null;

      const ambiguousNarrativeRemoval =
        (isRemoved || th.changeKind === 'modified') &&
        hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) &&
        currText.trim().length > 0 &&
        currText.length <= 64000;
      const finalCandidates =
        ambiguousNarrativeRemoval
          ? [
              {
                level: 'L4_message',
                start: 0,
                end: currText.length,
                text: currText.trim(),
                description: `Complete current trailing message replacement (${currText.trim().length} chars)`,
                enclosingTag: removedMeta?.enclosingTag || null,
                enclosingHeading: removedMeta?.enclosingHeading || null,
                containerInstanceId: removedMeta?.containerInstanceId || null,
                containerDisplayPath: removedMeta?.containerDisplayPath || null,
                lineStart: 0,
              },
            ]
          : candidates;

      const sectionCand = finalCandidates.find((c) => c.level === 'L2_section') || finalCandidates[0] || null;
      const enclosingTag = isRemoved ? removedMeta?.enclosingTag || null : sectionCand?.enclosingTag || null;
      const enclosingHeading = isRemoved ? removedMeta?.enclosingHeading || null : sectionCand?.enclosingHeading || null;
      const containerInstanceId = isRemoved
        ? removedMeta?.containerInstanceId || null
        : sectionCand?.containerInstanceId || null;
      const containerDisplayPath = isRemoved
        ? removedMeta?.containerDisplayPath || null
        : sectionCand?.containerDisplayPath || null;
      const matchedLorebook = matchLorebookHint(
        sectionCand?.text || th.afterText || th.beforeText,
        lorebookHints
      );
      const ctxBefore = currText.slice(Math.max(0, th.afterStart - 220), th.afterStart);
      const ctxAfter = currText.slice(th.afterEnd, Math.min(currText.length, th.afterEnd + 220));

      hunks.push({
        id: `shifted_tail_${sp.shiftedTailOffset}_hunk_${hunks.length}`,
        changeKind: th.changeKind,
        messageIndex: sp.currIdx,
        prevMessageIndex: sp.prevIdx,
        stableMessageId,
        inPreChat: false,
        isFrozenTailSlot: isLargeRolling,
        shiftedPrefixTailOffset: sp.shiftedTailOffset,
        aLineStart: th.aLineStart,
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
        candidates: finalCandidates,
        ...(ambiguousNarrativeRemoval ? { ambiguousNarrativeRemoval: true } : {}),
        ...(th.isStructuralTransfer ? { isStructuralTransfer: true } : {}),
        ...(removedMeta ? { removedMeta } : {}),
        hints: {
          enclosingTag,
          enclosingHeading,
          containerInstanceId,
          containerDisplayPath,
          ...(isRemoved && removedMeta?.ownerDisplayLabel ? { ownerDisplayLabel: removedMeta.ownerDisplayLabel } : {}),
          ...(isRemoved && removedMeta?.subSectionDisplayLabel ? { subSectionDisplayLabel: removedMeta.subSectionDisplayLabel } : {}),
          matchedLorebook,
          positionLabel: `Trailing-Slot -${sp.shiftedTailOffset} (${capitalizeRole(sp.currMsg.role)})`,
          stableKeySeed: `shifted_tail:${sp.shiftedTailOffset}:${sp.currMsg.role || 'user'}:${containerInstanceId || enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
    if (hunks.length > shiftedHunksStart) {
      reconcileMessageHunkRemovalCounts(hunks.slice(shiftedHunksStart));
    }
  }

  // Assign fresh stable IDs to newly appended tail messages so future turns track them consistently
  for (let idx = 0; idx < nextPrefixMessageIds.length; idx++) {
    if (!nextPrefixMessageIds[idx]) {
      nextPrefixMessageIds[idx] = `m${msgSeq++}`;
    }
  }

  return {
    hunks,
    changedChars,
    totalPrevChars,
    changeRatio: changedChars / totalPrevChars,
    multimodalChanged,
    slidingWindow: isSlidingWindow,
    shiftedTailInPrefix,
    prevPrefixLength: prevZone.prefixMessages.length,
    currOverlapPrefix,
    currChatMessages: currZone.chatMessages,
    newTailMessages,
    postMessages: currZone.postMessages,
    nextPrefixMessageIds,
    nextMessageSeq: msgSeq,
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
  } = {}
) {
  const prev = Array.isArray(prevRawMessages) ? prevRawMessages : [];
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  const slots = Array.isArray(frozenTailSlots) ? frozenTailSlots : [];
  const denom = Math.max(1, Number(totalPrevChars) || 1);
  /** @type {DiffHunk[]} */
  const hunks = [];
  const baselineRefs = [];
  const slotStats = [];
  let changedChars = 0;
  let multimodalChanged = false;

  if (slots.length === 0) {
    return { hunks, changedChars, multimodalChanged, baselineRefs, slotStats };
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
    // removal notice with whole-slot invalidation metadata so historical refs are retired (H2-R2).
    if (prevPresent && !currPresent && pm) {
      if (hasMultimodal(pm) || hasStructuredContent(pm)) {
        multimodalChanged = true;
      }
      const removedText = String(pm.content || '');
      if (!removedText.trim()) continue;
      changedChars += Math.min(removedText.length, 400);
      const matchedLorebook = matchLorebookHint(removedText, lorebookHints);
      hunks.push({
        id: `tail_neg${neg}_removed_${hunks.length}`,
        changeKind: 'removed',
        isWholeMessageRemoved: true,
        messageIndex: -neg,
        prevMessageIndex: -neg,
        stableMessageId: `slot${neg}`,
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
        removedMeta: {
          containerInstanceId: null,
          explicitRootScope: true,
          ancestorContainerIds: null,
          removedFieldSpecs: null,
          removedFieldCoverage: 'unknown',
        },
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
    if (
      multimodalFingerprint(pm) !== multimodalFingerprint(cm) ||
      ((hasStructuredContent(pm) || hasStructuredContent(cm)) &&
        messageFingerprint(pm) !== messageFingerprint(cm))
    ) {
      multimodalChanged = true;
    }
    const isReappearing = !prevPresent && currPresent;
    const prevText = String(pm.content || '');
    const currText = String(cm.content || '');
    const slotMetaChanges = [];
    if ((pm.name || '') !== (cm.name || '')) {
      slotMetaChanges.push(`name=${cm.name || '(none)'}`);
    }
    if ((pm.role || '') !== (cm.role || '')) {
      slotMetaChanges.push(`role=${cm.role || 'system'}`);
    }
    const slotMetaNote = slotMetaChanges.length > 0 ? slotMetaChanges.join(', ') : null;
    // Handle verbatim reappearance AND metadata-only transitions (`name` / `role` added, changed,
    // or removed on an otherwise unchanged slot) BEFORE text-equality early exit (H2-R6, H2-R11).
    if (prevText === currText && (isReappearing || slotMetaNote)) {
      const reappearedText = currText;
      if (reappearedText.trim()) {
        baselineRefs.push({
          slotNeg: neg,
          hash: hashText(slotMetaNote ? `${reappearedText}\0meta:${slotMetaNote}` : reappearedText),
          chars: reappearedText.length,
          snippet: reappearedText.trim().slice(0, 72),
          ...(slotMetaNote ? { metadataNote: slotMetaNote } : {}),
        });
      }
      continue;
    }
    if (messageFingerprint(pm) === messageFingerprint(cm)) continue;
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
      // On reappearance after prior absence, never silently discard deleted fragments (H2-R1).
      suppressRemovedFragments: isRollingMemory && !isReappearing,
    });
    if (filtered.baselineRefs.length > 0) {
      baselineRefs.push(...filtered.baselineRefs);
    }

    const textHunks = coalesceFrozenTailTextHunks(filtered.hunks, currText, 8);
    let slotNetTokens = 0;

    const tailStructureIndex = textHunks.length > 0 ? createTextStructureIndex(currText) : null;
    const tailPrevStructureIndex = textHunks.length > 0 ? createTextStructureIndex(prevText) : null;
    const tailClaimedDisappeared = new Set();
    const tailRemovedByIdx = new Map();
    if (tailPrevStructureIndex) {
      for (let hi = 0; hi < textHunks.length; hi++) {
        if (!textHunks[hi].compactCombined && (!isRollingMemory || isReappearing) && textHunks[hi].changeKind === 'removed') {
          tailRemovedByIdx.set(
            hi,
            inspectRemovedSpan(prevText, tailPrevStructureIndex, currText, tailStructureIndex, textHunks[hi], {
              claimedDisappearedContainerIds: tailClaimedDisappeared,
            })
          );
        }
      }
    }
    const tailTransfers =
      (!isRollingMemory || isReappearing) && tailPrevStructureIndex
        ? buildStructuralTransferHunks(
            prevText,
            tailPrevStructureIndex,
            currText,
            tailStructureIndex,
            rawTextHunks,
            tailClaimedDisappeared
          )
        : [];
    const finalTailHunks = tailTransfers.length > 0 ? [...textHunks, ...tailTransfers] : textHunks;
    let slotHasFullReplacement = false;
    const slotHunksStart = hunks.length;
    for (let hi = 0; hi < finalTailHunks.length; hi++) {
      const th = finalTailHunks[hi];
      const deltaLen = th.compactCombined
        ? Math.max(1, String(th.afterText || '').length)
        : Math.max(th.beforeText.length, th.afterText.length);
      changedChars += deltaLen;
      slotNetTokens += estimateTokens(String(th.afterText || ''));
      const isRemoved = th.changeKind === 'removed';
      const compactMigrationMeta =
        th.compactCombined && tailPrevStructureIndex
          ? inspectAddedContainerScopeMigration(
              prevText,
              tailPrevStructureIndex,
              currText,
              tailStructureIndex,
              Array.isArray(th.sourceHunks) ? th.sourceHunks : th,
              rawTextHunks
            )
          : null;
      // Derive exact deletion evidence from original `sourceHunks` before Pass 2 compaction so
      // 9+ scattered changes never bypass field or narrative deletion reporting (H2-R4, H2-R9).
      let compactDerivedMeta = null;
      if (th.compactCombined && tailPrevStructureIndex && (!isRollingMemory || isReappearing) && Array.isArray(th.sourceHunks) && th.sourceHunks.length > 0) {
        for (const srcHunk of th.sourceHunks) {
          let srcMeta = null;
          if (srcHunk.changeKind === 'removed') {
            srcMeta = inspectRemovedSpan(prevText, tailPrevStructureIndex, currText, tailStructureIndex, srcHunk, {
              claimedDisappearedContainerIds: tailClaimedDisappeared,
            });
          } else if (srcHunk.changeKind === 'modified') {
            srcMeta = inspectModifiedDeletedFields(prevText, tailPrevStructureIndex, currText, tailStructureIndex, srcHunk);
          }
          if (srcMeta) compactDerivedMeta = mergeRemovedMetas(compactDerivedMeta, srcMeta);
        }
      }
      const compactUnknownMeta =
        th.compactCombined && !compactDerivedMeta && (isRemoved || String(th.beforeText || '').trim())
          ? {
              containerInstanceId: null,
              explicitRootScope: true,
              ancestorContainerIds: null,
              removedFieldSpecs: null,
              removedFieldCoverage: 'unknown',
              ...(isRollingMemory && !isRemoved && !isReappearing ? { suppressRemovalNotice: true } : {}),
            }
          : null;
      const removedMeta = th.compactCombined
        ? mergeRemovedMetas(compactDerivedMeta || compactUnknownMeta, compactMigrationMeta)
        : th.isStructuralTransfer
          ? mergeRemovedMetas(
              th.transferRemovedMeta || null,
              tailPrevStructureIndex
                ? inspectAddedContainerScopeMigration(
                    prevText,
                    tailPrevStructureIndex,
                    currText,
                    tailStructureIndex,
                    th,
                    rawTextHunks
                  )
                : null
            )
          : tailPrevStructureIndex
            ? (!isRollingMemory || isReappearing) && isRemoved
              ? tailRemovedByIdx.get(hi) ??
                inspectRemovedSpan(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th, {
                  claimedDisappearedContainerIds: tailClaimedDisappeared,
                })
              : (!isRollingMemory || isReappearing) && th.changeKind === 'modified'
                ? mergeRemovedMetas(
                    inspectModifiedDeletedFields(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th),
                    inspectAddedContainerScopeMigration(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th, rawTextHunks)
                  )
                : th.changeKind === 'added' || (isRollingMemory && !isReappearing && th.changeKind === 'modified')
                  ? inspectAddedContainerScopeMigration(prevText, tailPrevStructureIndex, currText, tailStructureIndex, th, rawTextHunks)
                  : null
            : null;

      const ambiguousNarrativeRemoval =
        (isRemoved || th.changeKind === 'modified') &&
        hasAmbiguousOrOversizedNarrativeRemoval(removedMeta) &&
        currText.trim().length > 0 &&
        currText.length <= 64000;
      if (ambiguousNarrativeRemoval || (!isRemoved && th.afterStart === 0 && th.afterEnd >= currText.length)) {
        slotHasFullReplacement = true;
      }
      const candidates = ambiguousNarrativeRemoval
        ? [
            {
              level: 'L4_message',
              start: 0,
              end: currText.length,
              text: currText.trim(),
              description: `Complete current slot replacement (${currText.trim().length} chars)`,
              enclosingTag: removedMeta?.enclosingTag || null,
              enclosingHeading: removedMeta?.enclosingHeading || null,
              containerInstanceId: removedMeta?.containerInstanceId || null,
              containerDisplayPath: removedMeta?.containerDisplayPath || null,
              lineStart: 0,
            },
          ]
        : isRemoved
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
                lineStart: th.bLineStart,
              },
            ].filter((c) => Boolean(c.text))
          : buildCandidateBoundaries(currText, th.afterStart, th.afterEnd, {
              forFrozenTailSlot: true,
              structureIndex: tailStructureIndex,
            });

      const sectionCand = candidates.find((c) => c.level === 'L2_section') || candidates[0] || null;
      const enclosingTag = isRemoved ? removedMeta?.enclosingTag || null : sectionCand?.enclosingTag || null;
      const enclosingHeading = isRemoved ? removedMeta?.enclosingHeading || null : sectionCand?.enclosingHeading || null;
      const containerInstanceId = isRemoved
        ? removedMeta?.containerInstanceId || null
        : sectionCand?.containerInstanceId || null;
      const containerDisplayPath = isRemoved
        ? removedMeta?.containerDisplayPath || null
        : sectionCand?.containerDisplayPath || null;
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
        stableMessageId: `slot${neg}`,
        inPreChat: false,
        isFrozenTailSlot: true,
        tailNegOffset: neg,
        tailSlotAction: slot.action || 'freeze_base_and_diff',
        aLineStart: th.aLineStart,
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
        ...(ambiguousNarrativeRemoval ? { ambiguousNarrativeRemoval: true } : {}),
        ...(th.isStructuralTransfer ? { isStructuralTransfer: true } : {}),
        ...(removedMeta ? { removedMeta } : {}),
        hints: {
          enclosingTag,
          enclosingHeading,
          containerInstanceId,
          containerDisplayPath,
          ...(isRemoved && removedMeta?.ownerDisplayLabel ? { ownerDisplayLabel: removedMeta.ownerDisplayLabel } : {}),
          ...(isRemoved && removedMeta?.subSectionDisplayLabel ? { subSectionDisplayLabel: removedMeta.subSectionDisplayLabel } : {}),
          matchedLorebook,
          positionLabel: `Post-Slot -${neg} (${capitalizeRole(cm.role)})`,
          stableKeySeed: `tail:${neg}:${cm.role || 'system'}:${containerInstanceId || enclosingTag || enclosingHeading || matchedLorebook || `line${th.bLineStart}`}`,
        },
      });
    }
    // Emit reactivation / metadata transition baseline_ref whenever a previously absent slot
    // reappears OR slot metadata (`name`/`role`) changed alongside text updates (H2-R1, H2-R3, H2-R11).
    if (currText.trim() && ((isReappearing && !slotHasFullReplacement) || slotMetaNote)) {
      baselineRefs.push({
        slotNeg: neg,
        hash: hashText(slotMetaNote ? `${currText}\0meta:${slotMetaNote}` : currText),
        chars: currText.length,
        snippet: currText.trim().slice(0, 72),
        ...(isReappearing && finalTailHunks.length > 0 ? { modifiedReappearance: true } : {}),
        ...(slotMetaNote ? { metadataNote: slotMetaNote } : {}),
      });
    }
    if (hunks.length > slotHunksStart) {
      reconcileMessageHunkRemovalCounts(hunks.slice(slotHunksStart));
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

  return { hunks, changedChars, multimodalChanged, baselineRefs, slotStats };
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
      if (Number.isInteger(h.aLineStart)) {
        prev.aLineStart = Number.isInteger(prev.aLineStart)
          ? Math.min(prev.aLineStart, h.aLineStart)
          : h.aLineStart;
      }
      if (Number.isInteger(h.aLineEnd)) {
        prev.aLineEnd = Number.isInteger(prev.aLineEnd)
          ? Math.max(prev.aLineEnd, h.aLineEnd)
          : h.aLineEnd;
      }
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
      const aStarts = slice.map((s) => s.aLineStart).filter(Number.isInteger);
      const aEnds = slice.map((s) => s.aLineEnd).filter(Number.isInteger);
      out.push({
        changeKind: slice.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
        beforeText: slice.map((s) => s.beforeText).filter(Boolean).join('\n'),
        afterText: slice.map((s) => String(s.afterText || '').trim()).filter(Boolean).join('\n'),
        afterStart: first.afterStart,
        afterEnd: last.afterEnd,
        ...(aStarts.length > 0 ? { aLineStart: Math.min(...aStarts) } : {}),
        ...(aEnds.length > 0 ? { aLineEnd: Math.max(...aEnds) } : {}),
        bLineStart: first.bLineStart,
        bLineEnd: last.bLineEnd,
        compactCombined: true,
        sourceHunks: slice,
      });
    }
  }

  if (removedOnly.length > 0) {
    const firstRem = removedOnly[0];
    const lastRem = removedOnly[removedOnly.length - 1];
    const remAStarts = removedOnly.map((s) => s.aLineStart).filter(Number.isInteger);
    const remAEnds = removedOnly.map((s) => s.aLineEnd).filter(Number.isInteger);
    out.push({
      changeKind: 'removed',
      beforeText: removedOnly.map((s) => s.beforeText).filter(Boolean).join('\n'),
      afterText: '',
      afterStart: firstRem.afterStart,
      afterEnd: firstRem.afterStart,
      ...(remAStarts.length > 0 ? { aLineStart: Math.min(...remAStarts) } : {}),
      ...(remAEnds.length > 0 ? { aLineEnd: Math.max(...remAEnds) } : {}),
      bLineStart: firstRem.bLineStart,
      bLineEnd: lastRem.bLineEnd,
      ...(removedOnly.length > 1 ? { compactCombined: true, sourceHunks: removedOnly } : {}),
    });
  }

  return out;
}

function capitalizeRole(role) {
  const s = String(role || 'system');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
