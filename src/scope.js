import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DELTA_TAGS,
  LOREBOOK_POOL_MSG_NAME,
  LOREBOOK_TAGS,
  estimateTokens,
  hashText,
} from './config.js';

export const CONTINUE_SENTINEL = '[Continue the last response]';
export const DELTA_MSG_NAME = '__jevcache_delta__';

const NON_CHAT_MEMOS = new Set([
  'NewChat',
  'NewChatExample',
  'supaMemory',
  'supaPrompt',
  'hypaMemory',
  'inlay',
  'example',
]);

function cloneNestedValue(val, depth = 0) {
  if (val === null || typeof val !== 'object' || depth > 8) return val;
  if (Array.isArray(val)) return val.map((item) => cloneNestedValue(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneNestedValue(v, depth + 1);
  }
  return out;
}

/**
 * @param {RisuMessage} msg
 * @returns {RisuMessage}
 */
export function cloneMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  if (Array.isArray(msg.content)) {
    copy.content = cloneNestedValue(msg.content);
  }
  if (Array.isArray(msg.parts)) {
    copy.parts = cloneNestedValue(msg.parts);
  }
  if (msg.inlineData && typeof msg.inlineData === 'object') {
    copy.inlineData = cloneNestedValue(msg.inlineData);
  }
  if (Array.isArray(msg.multimodals)) {
    copy.multimodals = cloneNestedValue(msg.multimodals);
  }
  if (Array.isArray(msg.images)) {
    copy.images = cloneNestedValue(msg.images);
  }
  if (Array.isArray(msg.attr)) {
    copy.attr = [...msg.attr];
  }
  if (Array.isArray(msg.thoughts)) {
    copy.thoughts = [...msg.thoughts];
  }
  return copy;
}

/**
 * @param {RisuMessage[]} messages
 * @returns {RisuMessage[]}
 */
export function cloneMessages(messages) {
  return Array.isArray(messages) ? messages.map(cloneMessage) : [];
}

function serializeMultimodalPayload(obj) {
  if (obj == null) return '';
  if (typeof obj === 'string') return obj;
  if (typeof obj !== 'object') return String(obj);
  try {
    return JSON.stringify(obj);
  } catch {
    return String(obj);
  }
}

export function collectMultimodalParts(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const parts = [];
  if (Array.isArray(msg.multimodals) && msg.multimodals.length > 0) {
    for (const m of msg.multimodals) {
      if (!m) continue;
      const inline = m.inlineData || m.inline_data || null;
      const payload =
        typeof m.base64 === 'string'
          ? m.base64
          : typeof m.data === 'string'
            ? m.data
            : typeof m.url === 'string'
              ? m.url
              : typeof inline?.data === 'string'
                ? inline.data
                : serializeMultimodalPayload(m);
      const mediaType =
        m.mimeType || m.mime_type || m.mediaType || inline?.mimeType || inline?.mime_type || m.type || 'unknown';
      parts.push({ kind: 'mm', mediaType: String(mediaType), id: String(m.id || ''), payload });
    }
  }
  if (Array.isArray(msg.images) && msg.images.length > 0) {
    for (const img of msg.images) {
      if (!img) continue;
      const inline = img.inlineData || img.inline_data || null;
      const payload =
        typeof img === 'string'
          ? img
          : typeof img.data === 'string'
            ? img.data
            : typeof img.url === 'string'
              ? img.url
              : typeof img.base64 === 'string'
                ? img.base64
                : typeof inline?.data === 'string'
                  ? inline.data
                  : serializeMultimodalPayload(img);
      const mediaType =
        typeof img === 'string'
          ? 'image'
          : img.mediaType || img.mimeType || img.mime_type || inline?.mimeType || inline?.mime_type || img.type || 'unknown';
      parts.push({ kind: 'img', mediaType: String(mediaType), id: String(img?.id || ''), payload });
    }
  }
  const topInline = msg.inlineData || msg.inline_data;
  if (topInline && typeof topInline === 'object') {
    const list = Array.isArray(topInline) ? topInline : [topInline];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const payload = typeof item.data === 'string' ? item.data : serializeMultimodalPayload(item);
      const mediaType = item.mimeType || item.mime_type || item.type || 'inlineData';
      parts.push({ kind: 'inlineData', mediaType: String(mediaType), id: String(item.id || ''), payload });
    }
  }
  const collectContentArray = (arr, kindPrefix) => {
    if (!Array.isArray(arr) || arr.length === 0) return;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const inline = item.inlineData || item.inline_data || null;
      const imageUrl = item.image_url || item.imageUrl || null;
      const source = item.source && typeof item.source === 'object' ? item.source : null;
      const isNonTextTyped = typeof item.type === 'string' && item.type !== 'text' && item.type !== 'input_text';
      if (!inline && !imageUrl && !source && !isNonTextTyped && typeof item.base64 !== 'string') {
        continue;
      }
      const payload =
        typeof inline?.data === 'string'
          ? inline.data
          : typeof imageUrl === 'string'
            ? imageUrl
            : typeof imageUrl?.url === 'string'
              ? imageUrl.url
              : typeof source?.data === 'string'
                ? source.data
                : typeof source?.url === 'string'
                  ? source.url
                  : typeof item.base64 === 'string'
                    ? item.base64
                    : typeof item.data === 'string'
                      ? item.data
                      : serializeMultimodalPayload(
                          Object.prototype.hasOwnProperty.call(item, 'cache_control')
                            ? (() => {
                                const { cache_control: _ignored, ...rest } = item;
                                return rest;
                              })()
                            : item
                        );
      const mediaType =
        inline?.mimeType ||
        inline?.mime_type ||
        source?.media_type ||
        source?.mediaType ||
        item.mimeType ||
        item.mime_type ||
        item.type ||
        'unknown';
      parts.push({ kind: kindPrefix, mediaType: String(mediaType), id: String(item.id || ''), payload });
    }
  };
  collectContentArray(msg.content, 'content_part');
  collectContentArray(msg.parts, 'part');
  return parts;
}

export function multimodalFingerprint(msg) {
  const collected = collectMultimodalParts(msg);
  if (collected.length === 0) return '';
  const partHashes = collected.map((p) => {
    // Hash the FULL payload (never head/tail slicing) so mid-image edits are always detected (H4).
    const payloadHash = hashText(p.payload);
    return `${p.kind}:${p.mediaType}:${p.id}:${p.payload.length}:${payloadHash}`;
  });
  return hashText(partHashes.join('|'));
}

export function hasStructuredContent(msg) {
  return Boolean(msg && typeof msg === 'object' && (Array.isArray(msg.content) || Array.isArray(msg.parts)));
}

export function hasMultimodal(msg) {
  return collectMultimodalParts(msg).length > 0;
}

export function hasCacheBreakpoint(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.cachePoint === true) return true;
  if (msg.cache_control && typeof msg.cache_control === 'object') return true;
  if (Array.isArray(msg.content) && msg.content.some((p) => p && typeof p === 'object' && p.cache_control)) {
    return true;
  }
  return false;
}

export function messageCacheBreakpointSig(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const cp = msg.cachePoint === true ? '1' : msg.cachePoint === false ? '0' : '';
  const cc = msg.cache_control && typeof msg.cache_control === 'object' ? JSON.stringify(msg.cache_control) : '';
  let partCc = '';
  if (Array.isArray(msg.content)) {
    const partEntries = [];
    for (let i = 0; i < msg.content.length; i++) {
      const p = msg.content[i];
      if (p && typeof p === 'object' && p.cache_control && typeof p.cache_control === 'object') {
        partEntries.push(`${i}:${JSON.stringify(p.cache_control)}`);
      }
    }
    if (partEntries.length > 0) partCc = partEntries.join(',');
  }
  return cp || cc || partCc ? `${cp}|${cc}|${partCc}` : '';
}

const ASSISTANT_TAIL_CARD_PROTECT_MAX_CHARS = 800;
const ASSISTANT_ARCHIVE_HEADER_RE =
  /^(?:<(?:memory|memories|world|lore|lorebook|archive|summary|recap|rules|world_rules|setting|settings|context|reference|knowledge)\b|#{1,4}\s+(?:post\s+)?(?:world|lore|lorebook|memory|memories|rules|setting|settings|archive|summary|reference|세계관|로어북|장기기억|기억|요약|규칙|설정)\b|\[(?:memory|world|lore|lorebook|rules|archive|summary|장기기억|세계관|로어북|규칙)\b)/i;

function isLargeStructuredAssistantArchive(text, chars = null) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const len = chars != null && Number.isFinite(Number(chars)) ? Number(chars) : trimmed.length;
  return len >= ASSISTANT_TAIL_CARD_PROTECT_MAX_CHARS && ASSISTANT_ARCHIVE_HEADER_RE.test(trimmed);
}

export function getTailSlotLockReason(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (hasCacheBreakpoint(msg)) return 'cache_breakpoint';
  if (msg.role === 'assistant') {
    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    // Protect assistant prefill / acknowledgement / OOC / <thinking> / dialogue cards from
    // hoisting or role conversion, allowing only positively identified large structured
    // reference/memory archives (>= 800 chars, e.g. `## Post World Rules`, `<memory>`).
    if (!isLargeStructuredAssistantArchive(content)) {
      return 'assistant_tail_card';
    }
  }
  return null;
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
  const semanticContent = Array.isArray(msg.content) ? stripContentPartCacheControl(msg.content) : msg.content;
  const content = typeof semanticContent === 'string' ? semanticContent : JSON.stringify(semanticContent ?? '');
  const parts = Array.isArray(msg.parts) ? JSON.stringify(msg.parts) : '';
  const name = typeof msg.name === 'string' ? msg.name : '';
  const mm = multimodalFingerprint(msg);
  return hashText(`${role}\x00${name}\x00${mm}\x00${content}\x00${parts}`);
}

export function rawMessagesHash(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return hashText(
    list
      .map((m) => {
        const rm = m?.removable === true ? '1' : m?.removable === false ? '0' : '';
        const bp = messageCacheBreakpointSig(m);
        return `${m?.memo || ''}:${rm}:${bp}:${messageFingerprint(m)}`;
      })
      .join('\n')
  );
}

function messageContentOnlyFingerprint(msg) {
  if (!msg || typeof msg !== 'object') return 'null';
  const semanticContent = Array.isArray(msg.content) ? stripContentPartCacheControl(msg.content) : msg.content;
  const content = typeof semanticContent === 'string' ? semanticContent : JSON.stringify(semanticContent ?? '');
  const parts = Array.isArray(msg.parts) ? JSON.stringify(msg.parts) : '';
  const mm = multimodalFingerprint(msg);
  return hashText(`${mm}\x00${content}\x00${parts}`);
}

function extractCanonicalMemoForBp(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.memo === 'string' && msg.memo.trim() && !NON_CHAT_MEMOS.has(msg.memo)) {
    return msg.memo.trim();
  }
  return '';
}

function sharesStrongPreChatOpening(aText, bText) {
  const a = typeof aText === 'string' ? aText.replace(/\r\n?/g, '\n').trim() : '';
  const b = typeof bText === 'string' ? bText.replace(/\r\n?/g, '\n').trim() : '';
  if (!a || !b) return false;
  const aFirst = a.split('\n').map((l) => l.trim()).find(Boolean) || '';
  const bFirst = b.split('\n').map((l) => l.trim()).find(Boolean) || '';
  if (aFirst.length >= 4 && aFirst === bFirst) return true;
  const minLen = Math.min(a.length, b.length);
  let common = 0;
  while (common < minLen && a.charCodeAt(common) === b.charCodeAt(common)) common += 1;
  return common >= 32;
}

/**
 * Synchronize top-level `cachePoint`, `cache_control`, and content-part `cache_control` flags
 * on reconstructed output messages against `currRawMessages` without altering semantic
 * `messageFingerprint` or triggering unnecessary Jev diffs (BP-2, BP-3).
 * - Pass 1 reserves exact canonical `memo` matches across the entire array first (preventing
 *   old duplicates from stealing a newer canonical turn's breakpoint).
 * - Pass 2 matches remaining messages by exact `messageFingerprint` (forbidding cross-memo aliasing).
 * - Pass 3 matches promoted/sealed messages by role-agnostic `messageContentOnlyFingerprint`.
 * - Pass 4 recovers intentionally modified targets (`append_last_user` delta-appended active user
 *   and modified frozen preChat slots at the same opening position).
 */
export function syncCacheBreakpointsFromRaw(outputMessages, currRawMessages) {
  const outList = Array.isArray(outputMessages) ? outputMessages : [];
  const rawList = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (outList.length === 0) return outList;

  const hasAnyBp =
    outList.some(
      (m) =>
        m &&
        (m.cachePoint !== undefined ||
          m.cache_control !== undefined ||
          (Array.isArray(m.content) && m.content.some((p) => p && typeof p === 'object' && p.cache_control !== undefined)))
    ) ||
    rawList.some(
      (m) =>
        m &&
        (m.cachePoint !== undefined ||
          m.cache_control !== undefined ||
          (Array.isArray(m.content) && m.content.some((p) => p && typeof p === 'object' && p.cache_control !== undefined)))
    );
  if (!hasAnyBp) {
    return outList;
  }

  const rawByMemo = new Map();
  const rawByFp = new Map();
  const rawByContent = new Map();
  const rawMemos = new Array(rawList.length).fill('');
  const pushIdx = (map, key, idx) => {
    if (!key) return;
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(idx);
  };

  for (let i = 0; i < rawList.length; i++) {
    const rm = rawList[i];
    if (!rm || typeof rm !== 'object' || isJevcacheSyntheticMessage(rm)) continue;
    const memo = extractCanonicalMemoForBp(rm);
    rawMemos[i] = memo;
    if (memo) pushIdx(rawByMemo, memo, i);
    pushIdx(rawByFp, messageFingerprint(rm), i);
    pushIdx(rawByContent, messageContentOnlyFingerprint(rm), i);
  }

  const deltaStripRe = new RegExp(`\\n+<${DELTA_TAGS.envelope}[\\s\\S]*$`);
  const stripAppendedDeltaForBp = (msg) => {
    if (!msg || typeof msg !== 'object' || msg.role !== 'user') {
      return { baseMsg: msg, appendedPartCount: 0 };
    }
    if (typeof msg.content === 'string' && msg.content.includes(`<${DELTA_TAGS.envelope}`)) {
      const stripped = msg.content.replace(deltaStripRe, '');
      if (stripped !== msg.content) {
        return { baseMsg: { ...msg, content: stripped }, appendedPartCount: 0 };
      }
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      let appended = 0;
      while (outPartIsAppendedDelta(msg.content[msg.content.length - 1 - appended])) {
        appended += 1;
      }
      if (appended > 0 && appended < msg.content.length) {
        return {
          baseMsg: { ...msg, content: msg.content.slice(0, msg.content.length - appended) },
          appendedPartCount: appended,
        };
      }
    }
    return { baseMsg: msg, appendedPartCount: 0 };
  };
  const outPartIsAppendedDelta = (part) =>
    Boolean(
      part &&
        typeof part === 'object' &&
        typeof part.text === 'string' &&
        part.text.includes(`<${DELTA_TAGS.envelope}`)
    );

  const usedRaw = new Set();
  const matchedRawIdxByOutIdx = new Array(outList.length).fill(-1);
  const outMemos = outList.map((m) => extractCanonicalMemoForBp(m));
  const outDeltaMeta = outList.map((m) => stripAppendedDeltaForBp(m));

  const claimFromMap = (map, key, outMemo) => {
    if (!key) return -1;
    const arr = map.get(key);
    if (!arr) return -1;
    for (const idx of arr) {
      if (usedRaw.has(idx)) continue;
      // Never allow conflicting canonical memos to alias through content fingerprints (BP-2).
      if (outMemo && rawMemos[idx] && outMemo !== rawMemos[idx]) continue;
      if (outMemo && !rawMemos[idx]) continue;
      if (!outMemo && rawMemos[idx]) continue;
      usedRaw.add(idx);
      return idx;
    }
    return -1;
  };

  // Pass 1: Reserve all exact canonical `memo` matches globally first.
  for (let o = 0; o < outList.length; o++) {
    const outMsg = outList[o];
    if (!outMsg || typeof outMsg !== 'object' || isJevcacheSyntheticMessage(outMsg)) continue;
    const memo = outMemos[o];
    if (!memo) continue;
    const arr = rawByMemo.get(memo);
    if (!arr) continue;
    for (const idx of arr) {
      if (!usedRaw.has(idx)) {
        usedRaw.add(idx);
        matchedRawIdxByOutIdx[o] = idx;
        break;
      }
    }
  }

  // Pass 2: Exact `messageFingerprint` matching in chronological order, normalizing recognized
  // `append_last_user` deltas FIRST so repeated anonymous user turns preserve occurrence order (R2-BP-2).
  for (let o = 0; o < outList.length; o++) {
    if (matchedRawIdxByOutIdx[o] >= 0) continue;
    const outMsg = outList[o];
    if (!outMsg || typeof outMsg !== 'object' || isJevcacheSyntheticMessage(outMsg)) continue;
    const baseMsg = outDeltaMeta[o].baseMsg;
    matchedRawIdxByOutIdx[o] = claimFromMap(rawByFp, messageFingerprint(baseMsg), outMemos[o]);
    if (matchedRawIdxByOutIdx[o] < 0 && baseMsg !== outMsg) {
      matchedRawIdxByOutIdx[o] = claimFromMap(rawByFp, messageFingerprint(outMsg), outMemos[o]);
    }
  }

  // Pass 3: Role-agnostic `messageContentOnlyFingerprint` matching (promoted/sealed roles).
  for (let o = 0; o < outList.length; o++) {
    if (matchedRawIdxByOutIdx[o] >= 0) continue;
    const outMsg = outList[o];
    if (!outMsg || typeof outMsg !== 'object' || isJevcacheSyntheticMessage(outMsg)) continue;
    const baseMsg = outDeltaMeta[o].baseMsg;
    matchedRawIdxByOutIdx[o] = claimFromMap(rawByContent, messageContentOnlyFingerprint(baseMsg), outMemos[o]);
    if (matchedRawIdxByOutIdx[o] < 0 && baseMsg !== outMsg) {
      matchedRawIdxByOutIdx[o] = claimFromMap(rawByContent, messageContentOnlyFingerprint(outMsg), outMemos[o]);
    }
  }

  // Pass 4: Recover modified frozen preChat messages and trimmed `append_last_user` fallbacks.
  for (let o = 0; o < outList.length; o++) {
    if (matchedRawIdxByOutIdx[o] >= 0) continue;
    const outMsg = outList[o];
    if (!outMsg || typeof outMsg !== 'object' || isJevcacheSyntheticMessage(outMsg)) continue;
    if (outMemos[o]) continue;

    // 4a. Trimmed string fallback for `append_last_user` if whitespace differed slightly.
    const baseMsg = outDeltaMeta[o].baseMsg;
    if (outMsg.role === 'user' && baseMsg !== outMsg && typeof baseMsg.content === 'string') {
      const strippedBase = baseMsg.content.trim();
      if (strippedBase) {
        for (let r = 0; r < rawList.length; r++) {
          if (usedRaw.has(r) || rawMemos[r]) continue;
          const rm = rawList[r];
          if (!rm || rm.role !== 'user' || typeof rm.content !== 'string') continue;
          if (rm.content.trim() === strippedBase) {
            usedRaw.add(r);
            matchedRawIdxByOutIdx[o] = r;
            break;
          }
        }
        if (matchedRawIdxByOutIdx[o] >= 0) continue;
      }
    }

    // 4b. Modified frozen preChat message (same index first, or hoisted pre-chat slot).
    const isCompatiblePreChatPair = (rm) =>
      Boolean(
        rm &&
          !isJevcacheSyntheticMessage(rm) &&
          (rm.role === outMsg.role ||
            (outMsg.role === 'system' && rm.role === 'user') ||
            (outMsg.role === 'user' && rm.role === 'system')) &&
          typeof outMsg.content === 'string' &&
          typeof rm.content === 'string' &&
          sharesStrongPreChatOpening(outMsg.content, rm.content)
      );
    if (o < rawList.length && !usedRaw.has(o) && !rawMemos[o] && isCompatiblePreChatPair(rawList[o])) {
      usedRaw.add(o);
      matchedRawIdxByOutIdx[o] = o;
    } else if (typeof outMsg.content === 'string' && (outMsg.role === 'system' || outMsg.role === 'user')) {
      for (let r = 0; r < rawList.length; r++) {
        if (usedRaw.has(r) || rawMemos[r]) continue;
        const rm = rawList[r];
        if (
          rm &&
          (rm.memo === 'NewChat' ||
            (rm.role === 'system' && typeof rm.content === 'string' && rm.content.trim() === '[Start a new chat]'))
        ) {
          break;
        }
        if (isCompatiblePreChatPair(rm)) {
          usedRaw.add(r);
          matchedRawIdxByOutIdx[o] = r;
          break;
        }
      }
    }
  }

  let anyChanged = false;
  const result = outList.map((outMsg, o) => {
    if (!outMsg || typeof outMsg !== 'object' || isJevcacheSyntheticMessage(outMsg)) {
      return outMsg;
    }
    const matchedIdx = matchedRawIdxByOutIdx[o];
    const matchedRaw = matchedIdx >= 0 ? rawList[matchedIdx] : null;
    const nextCp = matchedRaw && matchedRaw.cachePoint !== undefined ? matchedRaw.cachePoint : undefined;
    const nextCc =
      matchedRaw && matchedRaw.cache_control && typeof matchedRaw.cache_control === 'object'
        ? cloneNestedValue(matchedRaw.cache_control)
        : undefined;

    const sameCp = outMsg.cachePoint === nextCp;
    const sameCc =
      (outMsg.cache_control === undefined && nextCc === undefined) ||
      (outMsg.cache_control !== undefined &&
        nextCc !== undefined &&
        JSON.stringify(outMsg.cache_control) === JSON.stringify(nextCc));

    // Synchronize nested content-part `cache_control` for structured array content (BP-3, R2-BP-3),
    // accounting for verified appended `<turn_context_updates>` delta part(s) under `append_last_user`.
    let contentPartsChanged = false;
    let nextContent = outMsg.content;
    if (Array.isArray(outMsg.content)) {
      const appendedParts = outDeltaMeta[o]?.appendedPartCount || 0;
      const rawParts =
        matchedRaw &&
        Array.isArray(matchedRaw.content) &&
        (matchedRaw.content.length === outMsg.content.length ||
          (appendedParts > 0 && matchedRaw.content.length + appendedParts === outMsg.content.length))
          ? matchedRaw.content
          : null;
      const syncedParts = outMsg.content.map((part, pIdx) => {
        if (!part || typeof part !== 'object') return part;
        const targetPartCc =
          rawParts &&
          pIdx < rawParts.length &&
          rawParts[pIdx] &&
          typeof rawParts[pIdx] === 'object' &&
          rawParts[pIdx].cache_control &&
          typeof rawParts[pIdx].cache_control === 'object'
            ? cloneNestedValue(rawParts[pIdx].cache_control)
            : undefined;
        const samePartCc =
          (part.cache_control === undefined && targetPartCc === undefined) ||
          (part.cache_control !== undefined &&
            targetPartCc !== undefined &&
            JSON.stringify(part.cache_control) === JSON.stringify(targetPartCc));
        if (samePartCc) return part;
        contentPartsChanged = true;
        const clonedPart = cloneNestedValue(part);
        if (targetPartCc !== undefined) {
          clonedPart.cache_control = targetPartCc;
        } else {
          delete clonedPart.cache_control;
        }
        return clonedPart;
      });
      if (contentPartsChanged) {
        nextContent = syncedParts;
      }
    }

    if (sameCp && sameCc && !contentPartsChanged) {
      return outMsg;
    }

    anyChanged = true;
    const copy = cloneMessage(outMsg);
    if (contentPartsChanged) {
      copy.content = nextContent;
    }
    if (nextCp !== undefined) {
      copy.cachePoint = nextCp;
    } else {
      delete copy.cachePoint;
    }
    if (nextCc !== undefined) {
      copy.cache_control = nextCc;
    } else {
      delete copy.cache_control;
    }
    return copy;
  });

  return anyChanged ? result : outList;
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

function isNewChatMarker(msg) {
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

function escapeRegexLiteral(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractPlainTextFromMsg(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content.replace(/\r\n?/g, '\n').trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((p) => p && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .replace(/\r\n?/g, '\n')
      .trim();
  }
  if (Array.isArray(msg.parts)) {
    return msg.parts
      .filter((p) => p && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .replace(/\r\n?/g, '\n')
      .trim();
  }
  return '';
}

const SILENT_CBS_MACRO_PREFIXES = [
  '//',
  'comment::',
  'setvar::',
  'addvar::',
  'settempvar::',
  'setdefaultvar::',
  'setglobalvar::',
  'calc::',
  'button::',
  'hidden_key::',
  'metadata::',
];

/**
 * Linear O(n) tokenizer splitting a RisuAI CBS template into literal text spans and balanced
 * `{{...}}` macro tokens (supporting nested `{{...}}` without regex backtracking).
 */
function tokenizeCbsTemplate(input) {
  const s = String(input || '');
  const tokens = [];
  let litStart = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === '{' && s[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < s.length && depth > 0) {
        if (s[j] === '{' && s[j + 1] === '{') {
          depth += 1;
          j += 2;
        } else if (s[j] === '}' && s[j + 1] === '}') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (depth === 0) {
        if (i > litStart) {
          tokens.push({ type: 'text', value: s.slice(litStart, i) });
        }
        tokens.push({ type: 'macro', raw: s.slice(i, j), inner: s.slice(i + 2, j - 2).trim() });
        i = j;
        litStart = j;
        continue;
      }
    }
    i += 1;
  }
  if (litStart < s.length) {
    tokens.push({ type: 'text', value: s.slice(litStart) });
  }
  return tokens;
}

function isSilentCbsMacro(inner) {
  const lower = String(inner || '').trim().toLowerCase();
  if (!lower) return true;
  if (lower.startsWith('//')) return true;
  for (const prefix of SILENT_CBS_MACRO_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  return false;
}

function isConditionalOrBranchCbsMacro(inner) {
  const lower = String(inner || '').trim().toLowerCase();
  return (
    lower.startsWith('#') ||
    lower.startsWith('/') ||
    lower.startsWith(':') ||
    lower.startsWith('random::') ||
    lower.startsWith('pick::') ||
    lower.startsWith('roll::')
  );
}

function stripNonProseMarkupForGreeting(text) {
  let s = String(text || '').replace(/\r\n?/g, '\n');
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '\n');
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '\n');
  s = s.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '\n');
  s = s.replace(/<!--[\s\S]*?-->/g, '\n');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '\n');
  // Strip HTML/XML tags of any attribute length (linear negated-class scan; handles huge inline CSS `style="..."`)
  s = s.replace(/<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s[^>]*)?\/?>/g, '\n');
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&');
  return s;
}

function stripCommonEditprocessBlocks(text, cleanChar = '', { thoughtsOnly = false } = {}) {
  const tokens = tokenizeCbsTemplate(String(text || '').replace(/\r\n?/g, '\n'));
  const parts = [];
  for (const tok of tokens) {
    if (tok.type === 'text') {
      parts.push(tok.value);
    } else if (isSilentCbsMacro(tok.inner)) {
      continue;
    } else if (/^char$/i.test(tok.inner) && cleanChar) {
      parts.push(cleanChar);
    } else {
      parts.push(tok.raw);
    }
  }
  let s = parts.join('');
  if (thoughtsOnly) {
    s = s.replace(/<(?:thoughts?|thinking|cot|reasoning)\b[^>]*>[\s\S]*?<\/(?:thoughts?|thinking|cot|reasoning)>/gi, '\n');
  } else {
    s = s.replace(/<(?:thoughts?|thinking|cot|reasoning|status|style|script|svg)\b[^>]*>[\s\S]*?<\/(?:thoughts?|thinking|cot|reasoning|status|style|script|svg)>/gi, '\n');
  }
  s = s.replace(/<!--[\s\S]*?-->/g, '\n');
  return s.trim();
}

function compactNonWs(text) {
  return String(text || '').replace(/\s+/g, '');
}

/**
 * Normalize harmless inline formatting differences (smart quotes, ellipsis, inline Markdown
 * emphasis delimiters) symmetrically on both stored and outgoing prose for comparison.
 */
function normalizeInlineFormattingForMatch(text) {
  return String(text || '')
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/\*{1,3}|_{2,3}|~~|`/g, '');
}

function compactNormalizedProse(text) {
  return compactNonWs(normalizeInlineFormattingForMatch(stripNonProseMarkupForGreeting(text)));
}

/**
 * Strip non-word punctuation/brackets/quotes/symbols while keeping every Unicode letter and digit
 * verbatim in exact order, for short turns where `editprocess` only altered quotes/brackets/symbols.
 */
function compactWordCore(text) {
  return String(text || '').replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Compute Levenshtein edit distance bounded by `maxDist` (returns `maxDist + 1` on exceed),
 * used exclusively for short 8..19 compact-char turns with 1-2 inline `editprocess` edits.
 */
function boundedEditDistance(a, b, maxDist) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  let prev = new Int16Array(n + 1);
  let curr = new Int16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      let v = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      if (ins < v) v = ins;
      if (sub < v) v = sub;
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

/**
 * Detect equal-length strings whose ONLY differing characters are non-case-only ASCII alphanumerics
 * (e.g. `어시스턴트 응답 1: ...` vs `2`, or `Chat A` vs `Chat B`), preventing numbered/labeled turns
 * from ever cross-aliasing via fuzzy run matching while still allowing punctuation/markup edits.
 */
function isBareAlnumOnlySwap(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diffCount = 0;
  let hasNonCaseDiff = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      diffCount += 1;
      const ca = a.charCodeAt(i);
      const cb = b.charCodeAt(i);
      const isAlnumA =
        (ca >= 48 && ca <= 57) || (ca >= 65 && ca <= 90) || (ca >= 97 && ca <= 122);
      const isAlnumB =
        (cb >= 48 && cb <= 57) || (cb >= 65 && cb <= 90) || (cb >= 97 && cb <= 122);
      if (!isAlnumA || !isAlnumB) return false;
      if (a[i].toLowerCase() !== b[i].toLowerCase()) {
        hasNonCaseDiff = true;
      }
    }
  }
  return diffCount > 0 && hasNonCaseDiff;
}

/**
 * Sliding ordered verbatim-run matcher (bounded O(N)):
 * Finds maximal contiguous verbatim runs (>= minRunLen chars) of `incCompact` appearing in
 * strictly ascending order inside `storedCompact`. Resilient to scattered 1-3 char `editprocess`
 * regex edits (which shatter fixed 16/32-char grids) while returning exact geometric boundaries
 * (`leadingUnmatched`, `trailingUnmatched`, `firstStoredPos`, `storedTrailing`, `maxUnmatchedGap`)
 * to distinguish in-place regex edits from prepended/appended foreign prose.
 */
function matchOrderedVerbatimRuns(
  incCompact,
  storedCompact,
  { minRunLen = 6, allowLargeJumps = false } = {}
) {
  const incLen = incCompact.length;
  const storedLen = storedCompact.length;
  if (incLen < minRunLen || storedLen < minRunLen) {
    return {
      matchedChars: 0,
      coverage: 0,
      leadingUnmatched: incLen,
      trailingUnmatched: incLen,
      firstStoredPos: -1,
      storedTrailing: storedLen,
      maxInternalGap: incLen,
      maxUnmatchedGap: incLen,
      runCount: 0,
    };
  }
  let i = 0;
  let sCursor = 0;
  let matchedChars = 0;
  let firstIncStart = -1;
  let lastIncEnd = -1;
  let firstStoredPos = -1;
  let lastStoredEnd = -1;
  let maxInternalGap = 0;
  let runCount = 0;
  let consecutiveMisses = 0;
  const maxJumpWindow = allowLargeJumps
    ? storedLen
    : Math.max(
        256,
        Math.abs(storedLen - incLen) + 128,
        Math.min(1200, Math.floor(storedLen * 0.2))
      );

  while (i + minRunLen <= incLen && sCursor + minRunLen <= storedLen) {
    const seed = incCompact.slice(i, i + minRunLen);
    let pos = storedCompact.indexOf(seed, sCursor);
    if (pos < 0) {
      consecutiveMisses += 1;
      i += consecutiveMisses > 64 ? 3 : 1;
      continue;
    }
    const jump = pos - sCursor;
    let runLen = minRunLen;
    while (
      i + runLen < incLen &&
      pos + runLen < storedLen &&
      incCompact[i + runLen] === storedCompact[pos + runLen]
    ) {
      runLen += 1;
    }
    // Require stronger anchor (>= 10 verbatim chars) before jumping far across stored text
    // (protects against an accidental 6-char coincidence skipping over real prose regardless of allowLargeJumps).
    if (jump > maxJumpWindow) {
      if (firstIncStart < 0 && runLen >= 10) {
        // Allowed for locating the initial match after a large stripped header (e.g. <Thoughts>)
      } else {
        consecutiveMisses += 1;
        i += consecutiveMisses > 64 ? 3 : 1;
        continue;
      }
    } else if (jump > 128 && runLen < 10) {
      consecutiveMisses += 1;
      i += consecutiveMisses > 64 ? 3 : 1;
      continue;
    }

    consecutiveMisses = 0;
    if (firstIncStart < 0) {
      firstIncStart = i;
      firstStoredPos = pos;
    } else {
      const gap = i - lastIncEnd;
      if (gap > maxInternalGap) maxInternalGap = gap;
    }
    matchedChars += runLen;
    lastIncEnd = i + runLen;
    lastStoredEnd = pos + runLen;
    runCount += 1;
    i += runLen;
    sCursor = pos + runLen;
  }

  const leadingUnmatched = firstIncStart >= 0 ? firstIncStart : incLen;
  const trailingUnmatched = lastIncEnd >= 0 ? Math.max(0, incLen - lastIncEnd) : incLen;
  const storedTrailing = lastStoredEnd >= 0 ? Math.max(0, storedLen - lastStoredEnd) : storedLen;
  const maxGap = Math.max(maxInternalGap, leadingUnmatched, trailingUnmatched);
  return {
    matchedChars,
    coverage: incLen > 0 ? matchedChars / incLen : 0,
    leadingUnmatched,
    trailingUnmatched,
    firstStoredPos,
    storedTrailing,
    maxInternalGap,
    maxUnmatchedGap: maxGap,
    runCount,
  };
}

/**
 * Verify whether an unmarked opening assistant message matches one of the character's
 * configured greetings (`firstMessage` / `alternateGreetings`), handling:
 * 1) Exact / line-trimmed / outer XML envelope & speaker-prefix matching,
 * 2) Silent CBS stripping (`{{//...}}`, `{{setvar::...}}`, etc.) and scalar `{{char}}`/`{{user}}`
 *    full-string expansion, and
 * 3) Deterministic ordered literal-prose anchor matching for greetings containing dynamic CBS
 *    macros (`{{getvar::...}}`, `{{#if ...}}`, `{{img::...}}`, `{{date}}`, etc.) or `editrequest`
 *    regex stripping (HTML/status/style blocks), with strict verbatim coverage thresholds so
 *    inactive alternate greetings and foreign replies never match.
 */
export function matchesGreetingText(
  text,
  greetingCandidates,
  charName = '',
  { allowSystemizedPrefix = false } = {}
) {
  const norm = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
  if (!norm || !Array.isArray(greetingCandidates) || greetingCandidates.length === 0) {
    return false;
  }
  const cleanChar = typeof charName === 'string' ? charName.trim() : '';
  const roleRe = new RegExp(
    `^(?:assistant|char|model${cleanChar ? `|${escapeRegexLiteral(cleanChar)}` : ''})\\s*[:：]\\s*`,
    'i'
  );
  const variantSet = new Set();
  const variants = [];
  const addVariant = (s) => {
    const trimmed = typeof s === 'string' ? s.trim() : '';
    if (!trimmed || variantSet.has(trimmed)) return;
    variantSet.add(trimmed);
    variants.push(trimmed);
  };
  addVariant(norm);
  const unwrappedXml = stripOuterXmlEnvelopes(norm);
  if (unwrappedXml && unwrappedXml !== norm) addVariant(unwrappedXml);
  for (const seed of [...variants]) {
    let cur = seed;
    if (allowSystemizedPrefix) {
      const sysStripped = cur.replace(/^system\s*[:：]\s*/i, '').trim();
      if (sysStripped && sysStripped !== cur) {
        addVariant(sysStripped);
        cur = sysStripped;
      }
    }
    const roleStripped = cur.replace(roleRe, '').trim();
    if (roleStripped && roleStripped !== cur) {
      addVariant(roleStripped);
      const innerXml = stripOuterXmlEnvelopes(roleStripped);
      if (innerXml && innerXml !== roleStripped) addVariant(innerXml);
    }
  }

  const testSimpleCharUserRegex = (template, candidateVariant) => {
    if (!/\{\{\s*(?:char|user)\s*\}\}/i.test(template) || template.length > 16000) return false;
    const parts = template.split(/(\{\{\s*(?:char|user)\s*\}\})/i);
    let pattern = '^';
    for (const part of parts) {
      if (/^\{\{\s*char\s*\}\}$/i.test(part)) {
        pattern += cleanChar ? escapeRegexLiteral(cleanChar) : '[^\\n]{1,40}';
      } else if (/^\{\{\s*user\s*\}\}$/i.test(part)) {
        pattern += '[^\\n]{1,40}';
      } else {
        pattern += escapeRegexLiteral(part);
      }
    }
    pattern += '$';
    try {
      return new RegExp(pattern).test(candidateVariant);
    } catch {
      return false;
    }
  };

  const variantMeta = variants.map((v) => ({
    raw: v,
    linesTrim: normalizeLinesTrim(v),
    compactProse: compactNormalizedProse(v),
  }));

  for (const rawCand of greetingCandidates) {
    if (typeof rawCand !== 'string') continue;
    const cand = rawCand.replace(/\r\n?/g, '\n').trim();
    if (!cand) continue;
    const candLinesTrim = normalizeLinesTrim(cand);

    // Stage 1: Exact or line-trimmed match
    for (const vm of variantMeta) {
      if (vm.raw === cand || vm.linesTrim === candLinesTrim) return true;
      if (testSimpleCharUserRegex(cand, vm.raw) || testSimpleCharUserRegex(candLinesTrim, vm.linesTrim)) {
        return true;
      }
    }

    // Stage 2: Tokenize CBS macros, strip silent state/comment macros, and re-test exact/char-user match
    const tokens = tokenizeCbsTemplate(cand);
    let hasAnyMacro = false;
    let hasNonCharUserOutputMacro = false;
    let hasConditionalCbs = false;
    const silentStrippedParts = [];
    for (const tok of tokens) {
      if (tok.type === 'text') {
        silentStrippedParts.push(tok.value);
      } else {
        hasAnyMacro = true;
        if (isSilentCbsMacro(tok.inner)) {
          continue;
        }
        if (isConditionalOrBranchCbsMacro(tok.inner)) {
          hasConditionalCbs = true;
        }
        if (!/^(?:char|user)$/i.test(tok.inner)) {
          hasNonCharUserOutputMacro = true;
        }
        silentStrippedParts.push(tok.raw);
      }
    }
    const silentStrippedCand = silentStrippedParts.join('').trim();
    if (silentStrippedCand && silentStrippedCand !== cand) {
      const strippedLinesTrim = normalizeLinesTrim(silentStrippedCand);
      for (const vm of variantMeta) {
        if (vm.raw === silentStrippedCand || vm.linesTrim === strippedLinesTrim) return true;
        if (
          !hasNonCharUserOutputMacro &&
          (testSimpleCharUserRegex(silentStrippedCand, vm.raw) ||
            testSimpleCharUserRegex(strippedLinesTrim, vm.linesTrim))
        ) {
          return true;
        }
      }
    }

    // Stage 3: Ordered verbatim literal-prose anchor match for dynamic CBS or `editrequest` markup stripping.
    // Merge literal spans with known `{{char}}` expansion; split on every other output macro.
    const rawLiteralSpans = [];
    let currentSpan = '';
    for (const tok of tokens) {
      if (tok.type === 'text') {
        currentSpan += tok.value;
      } else if (isSilentCbsMacro(tok.inner)) {
        continue;
      } else if (/^char$/i.test(tok.inner) && cleanChar) {
        currentSpan += cleanChar;
      } else {
        if (currentSpan) {
          rawLiteralSpans.push(currentSpan);
          currentSpan = '';
        }
      }
    }
    if (currentSpan) rawLiteralSpans.push(currentSpan);

    const anchorFrags = [];
    const shortScalarFrags = [];
    let totalCandCompactChars = 0;
    const minAnchorLen = hasAnyMacro ? 8 : 12;
    const pushAnchorPieces = (compLine) => {
      if (compLine.length <= 64) {
        if (compLine.length >= minAnchorLen) anchorFrags.push(compLine);
        return;
      }
      // Split long lines into verbatim 32-char chunks so a single mid-paragraph `editrequest`
      // regex deletion/substitution (e.g. stripping `[img]` or inline markup) only affects one chunk.
      const step = 32;
      for (let off = 0; off < compLine.length; off += step) {
        const chunk = compLine.slice(off, off + step);
        if (chunk.length >= minAnchorLen) {
          anchorFrags.push(chunk);
        }
      }
    };
    for (const span of rawLiteralSpans) {
      const cleaned = normalizeInlineFormattingForMatch(stripNonProseMarkupForGreeting(span));
      for (const line of cleaned.split('\n')) {
        const comp = compactNonWs(line);
        if (!comp) continue;
        if (comp.length >= 4) {
          totalCandCompactChars += comp.length;
          shortScalarFrags.push(comp);
        }
        pushAnchorPieces(comp);
      }
    }
    if (totalCandCompactChars < 12) continue;

    for (const vm of variantMeta) {
      const vCompact = vm.compactProse;
      if (vCompact.length < 12) continue;

      // 3a. Short scalar-CBS greeting (e.g. "안녕하세요 {{user}}님! 오늘은 {{date}}입니다."):
      // Require ALL literal fragments (>= 4 chars) to match in strict ascending order.
      if (hasAnyMacro && !hasConditionalCbs && shortScalarFrags.length > 0 && totalCandCompactChars < 60) {
        let cur = 0;
        let allMatched = true;
        let matchedShort = 0;
        for (const frag of shortScalarFrags) {
          const pos = vCompact.indexOf(frag, cur);
          if (pos < 0) {
            allMatched = false;
            break;
          }
          cur = pos + frag.length;
          matchedShort += frag.length;
        }
        if (
          allMatched &&
          matchedShort >= 12 &&
          matchedShort / totalCandCompactChars >= 0.9 &&
          matchedShort / vCompact.length >= 0.4
        ) {
          return true;
        }
      }

      if (anchorFrags.length === 0) continue;
      let cursor = 0;
      let matchedChars = 0;
      const maxShortJump = Math.max(2000, Math.floor(vCompact.length * 0.5));
      for (const frag of anchorFrags) {
        const pos = vCompact.indexOf(frag, cursor);
        if (pos >= 0) {
          // Guard against a short fragment inside an unexecuted conditional branch jumping cursor far ahead
          if (hasConditionalCbs && frag.length < 24 && pos - cursor > maxShortJump) {
            continue;
          }
          cursor = pos + frag.length;
          matchedChars += frag.length;
        }
      }

      if (
        matchedChars >= 40 &&
        totalCandCompactChars >= 40 &&
        matchedChars / totalCandCompactChars >= 0.55 &&
        matchedChars / vCompact.length >= 0.45
      ) {
        return true;
      }
      if (hasConditionalCbs && matchedChars >= 80 && matchedChars / vCompact.length >= 0.7) {
        return true;
      }
      // Large HTML/status widget stripped by `editrequest` regex (e.g. leaving >= 60 verbatim
      // non-ws prose chars accounting for >= 80% of the entire incoming greeting).
      if (
        matchedChars >= 60 &&
        matchedChars / vCompact.length >= 0.8 &&
        matchedChars / totalCandCompactChars >= 0.25
      ) {
        return true;
      }
      // UI-heavy character card (`firstMessage` with large HTML/CSS/SVG/status layout stripped by
      // `editprocess`, leaving >= 50 verbatim non-ws prose chars accounting for >= 85% of incoming).
      if (matchedChars >= 50 && matchedChars / vCompact.length >= 0.85) {
        return true;
      }
    }

    // Stage 4: Sliding ordered verbatim-run match resilient to scattered 1-3 char `editprocess`
    // regex substitutions inside large/multi-branch greetings (where fixed 32-char chunks shatter).
    const candCompactAll = compactNormalizedProse(rawLiteralSpans.join('\n'));
    if (candCompactAll.length >= 80 && candCompactAll.length <= 120000) {
      const seenCompact = new Set();
      for (let vi = variantMeta.length - 1; vi >= 0; vi--) {
        const vCompact = variantMeta[vi]?.compactProse || '';
        if (vCompact.length < 80 || vCompact.length > 12000 || seenCompact.has(vCompact)) continue;
        seenCompact.add(vCompact);
        if (isBareAlnumOnlySwap(vCompact, candCompactAll)) continue;
        const allowLargeJumps = hasConditionalCbs || candCompactAll.length > vCompact.length * 2;
        let run = matchOrderedVerbatimRuns(vCompact, candCompactAll, {
          minRunLen: 6,
          allowLargeJumps,
        });
        // If an opening boilerplate line accidentally matched inside a later branch of a giant
        // multi-branch card (`firstStoredPos` far into `candCompactAll`), retry once skipping
        // the leading slice so the true active branch is not overshot.
        if (
          allowLargeJumps &&
          run.coverage < 0.78 &&
          run.firstStoredPos > Math.floor(candCompactAll.length * 0.2)
        ) {
          const skipHead = Math.min(Math.floor(vCompact.length * 0.15), 120);
          if (vCompact.length - skipHead >= 80) {
            const retry = matchOrderedVerbatimRuns(vCompact.slice(skipHead), candCompactAll, {
              minRunLen: 6,
              allowLargeJumps: true,
            });
            const adjCov = retry.matchedChars / vCompact.length;
            if (adjCov > run.coverage) {
              run = {
                ...retry,
                coverage: adjCov,
                leadingUnmatched: retry.leadingUnmatched + skipHead,
                maxUnmatchedGap: Math.max(retry.maxUnmatchedGap, retry.leadingUnmatched + skipHead),
              };
            }
          }
        }
        const maxGreetingGap = hasAnyMacro
          ? Math.max(64, Math.floor(vCompact.length * 0.2))
          : Math.max(32, Math.floor(vCompact.length * 0.1));
        if (
          run.matchedChars >= 80 &&
          run.coverage >= 0.78 &&
          (run.maxUnmatchedGap <= maxGreetingGap || (run.matchedChars >= 200 && run.coverage >= 0.85))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Zero-PII comparison telemetry explaining how closely an opening assistant message matched
 * `greetingCandidates` (strictly numeric counts/ratios; never logs any dialogue text).
 */
export function diagnoseGreetingMatch(
  text,
  greetingCandidates,
  charName = '',
  { allowSystemizedPrefix = false } = {}
) {
  const norm = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
  if (!norm || !Array.isArray(greetingCandidates) || greetingCandidates.length === 0) {
    return { matched: false, matchedChars: 0, incCov: 0, candCov: 0 };
  }
  if (matchesGreetingText(norm, greetingCandidates, charName, { allowSystemizedPrefix })) {
    return { matched: true, matchedChars: compactNormalizedProse(norm).length, incCov: 1, candCov: 1 };
  }
  const cleanChar = typeof charName === 'string' ? charName.trim() : '';
  let stripped = norm;
  if (allowSystemizedPrefix) stripped = stripped.replace(/^system\s*[:：]\s*/i, '').trim();
  const roleRe = new RegExp(
    `^(?:assistant|char|model${cleanChar ? `|${escapeRegexLiteral(cleanChar)}` : ''})\\s*[:：]\\s*`,
    'i'
  );
  stripped = stripOuterXmlEnvelopes(stripped.replace(roleRe, '').trim());
  const vCompact = compactNormalizedProse(stripped || norm);
  if (!vCompact) return { matched: false, matchedChars: 0, incCov: 0, candCov: 0 };

  let bestMatched = 0;
  let bestIncCov = 0;
  let bestCandCov = 0;
  let bestMaxGap = vCompact.length;
  for (const rawCand of greetingCandidates) {
    if (typeof rawCand !== 'string') continue;
    const tokens = tokenizeCbsTemplate(rawCand.replace(/\r\n?/g, '\n').trim());
    const spans = [];
    let cur = '';
    for (const tok of tokens) {
      if (tok.type === 'text') cur += tok.value;
      else if (isSilentCbsMacro(tok.inner)) continue;
      else if (/^char$/i.test(tok.inner) && cleanChar) cur += cleanChar;
      else if (cur) {
        spans.push(cur);
        cur = '';
      }
    }
    if (cur) spans.push(cur);
    let totalCand = 0;
    const frags = [];
    for (const sp of spans) {
      const cleaned = normalizeInlineFormattingForMatch(stripNonProseMarkupForGreeting(sp));
      for (const line of cleaned.split('\n')) {
        const comp = compactNonWs(line);
        if (comp.length >= 4) totalCand += comp.length;
        if (comp.length <= 64) {
          if (comp.length >= 8) frags.push(comp);
        } else {
          for (let off = 0; off < comp.length; off += 32) {
            const p = comp.slice(off, off + 32);
            if (p.length >= 8) frags.push(p);
          }
        }
      }
    }
    let cursor = 0;
    let matchedChars = 0;
    for (const frag of frags) {
      const pos = vCompact.indexOf(frag, cursor);
      if (pos >= 0) {
        cursor = pos + frag.length;
        matchedChars += frag.length;
      }
    }
    const incCov = vCompact.length > 0 ? matchedChars / vCompact.length : 0;
    const candCov = totalCand > 0 ? matchedChars / totalCand : 0;
    if (incCov > bestIncCov || (incCov === bestIncCov && matchedChars > bestMatched)) {
      bestMatched = matchedChars;
      bestIncCov = incCov;
      bestCandCov = candCov;
    }
    const candAllCompact = compactNormalizedProse(spans.join('\n'));
    if (candAllCompact.length >= 40 && candAllCompact.length <= 120000 && vCompact.length <= 12000) {
      const allowLargeJumps = candAllCompact.length > vCompact.length * 2;
      let run = matchOrderedVerbatimRuns(vCompact, candAllCompact, {
        minRunLen: 6,
        allowLargeJumps,
      });
      if (
        allowLargeJumps &&
        run.coverage < 0.78 &&
        run.firstStoredPos > Math.floor(candAllCompact.length * 0.2)
      ) {
        const skipHead = Math.min(Math.floor(vCompact.length * 0.15), 120);
        if (vCompact.length - skipHead >= 40) {
          const retry = matchOrderedVerbatimRuns(vCompact.slice(skipHead), candAllCompact, {
            minRunLen: 6,
            allowLargeJumps: true,
          });
          const adjCov = retry.matchedChars / vCompact.length;
          if (adjCov > run.coverage) {
            run = {
              ...retry,
              coverage: adjCov,
              maxUnmatchedGap: Math.max(retry.maxUnmatchedGap, retry.leadingUnmatched + skipHead),
            };
          }
        }
      }
      if (run.coverage > bestIncCov) {
        bestMatched = run.matchedChars;
        bestIncCov = run.coverage;
        bestCandCov = candAllCompact.length > 0 ? run.matchedChars / candAllCompact.length : 0;
        bestMaxGap = run.maxUnmatchedGap;
      }
    }
  }
  return {
    matched: false,
    matchedChars: bestMatched,
    incCompactLen: vCompact.length,
    incCov: Math.round(bestIncCov * 100) / 100,
    candCov: Math.round(bestCandCov * 100) / 100,
    maxGap: bestMaxGap,
  };
}

function normalizeLinesTrim(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
}

const EXACT_BALANCED_ANGLE_ENVELOPE_RE = /^<([^<>\n]{1,80})>\s*([\s\S]*?)\s*<\/\1>$/;
const ATTRIBUTED_XML_ENVELOPE_RE = /^<([A-Za-z0-9_.:-\u00C0-\uFFFF]{1,48})(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/\1>$/;
const BALANCED_BRACKET_ENVELOPE_RE = /^\[([^\[\]\n]{1,64})\]\s*([\s\S]*?)\s*\[\/\1\]$/;

function stripLeadingTrailingStructuralDelimiters(text) {
  let cur = String(text || '').trim();
  for (let i = 0; i < 4; i++) {
    const next = cur
      .replace(/^(?:<!--[\s\S]*?-->\s*)+/, '')
      .replace(/(?:\s*<!--[\s\S]*?-->)+$/, '')
      .replace(/^(?:[-*_═=]{3,}\s*\n)+/, '')
      .replace(/(?:\n\s*[-*_═=]{3,})+$/, '')
      .trim();
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function unwrapOneOuterEnvelope(text) {
  const cur = String(text || '').trim();
  const exactAngle = cur.match(EXACT_BALANCED_ANGLE_ENVELOPE_RE);
  if (exactAngle && exactAngle[2].trim()) return exactAngle[2].trim();
  const attrXml = cur.match(ATTRIBUTED_XML_ENVELOPE_RE);
  if (attrXml && attrXml[2].trim()) return attrXml[2].trim();
  const bracket = cur.match(BALANCED_BRACKET_ENVELOPE_RE);
  if (bracket && bracket[2].trim()) return bracket[2].trim();
  return null;
}

function stripOuterXmlEnvelopes(text) {
  let cur = stripLeadingTrailingStructuralDelimiters(text);
  for (let i = 0; i < 4; i++) {
    const inner = unwrapOneOuterEnvelope(cur);
    if (!inner || inner === cur) break;
    cur = stripLeadingTrailingStructuralDelimiters(inner);
  }
  return cur;
}

function stripRoleValidatedPrefixes(text, expectedRole, { charName = '', allowSystemPrefix = false } = {}) {
  let cur = String(text || '').trim();
  let strippedAny = false;
  if (allowSystemPrefix) {
    const sysStripped = cur.replace(/^system\s*[:：]\s*/i, '');
    if (sysStripped !== cur) {
      cur = sysStripped.trim();
      strippedAny = true;
    }
  }
  const cleanChar = typeof charName === 'string' ? charName.trim() : '';
  const roleRe =
    expectedRole === 'user'
      ? /^(?:user)\s*[:：]\s*/i
      : new RegExp(`^(?:assistant|char|model${cleanChar ? `|${escapeRegexLiteral(cleanChar)}` : ''})\\s*[:：]\\s*`, 'i');
  const roleStripped = cur.replace(roleRe, '');
  if (roleStripped !== cur) {
    cur = roleStripped.trim();
    strippedAny = true;
  }
  return { text: cur, strippedAny };
}

/**
 * Strict deterministic envelope matcher verifying whether an outgoing prompt message corresponds
 * to a stored live chat turn (`seqEntry`) WITHOUT accepting appended/prepended prose paragraphs
 * (H6-3, SYS-1):
 * - Exact role & text equality
 * - Exact outer XML envelope (`<story>...</story>`) and/or role-validated speaker prefix stripping
 *   (`user:`, `assistant:`, `char:`, `<charName>:`, plus optional `system:` when `allowSystemized`),
 *   followed by FULL-TEXT equality against the stored turn (tolerating only per-line horizontal trim).
 */
export function matchesWrappedOrSystemizedTurn(
  msg,
  seqEntry,
  { charName = '', allowSystemized = false } = {}
) {
  if (!msg || !seqEntry) return false;
  const targetRaw =
    typeof seqEntry.rawText === 'string' && seqEntry.rawText
      ? seqEntry.rawText.replace(/\r\n?/g, '\n').trim()
      : typeof seqEntry.fp === 'string' && seqEntry.fp.includes('\0')
        ? seqEntry.fp.slice(seqEntry.fp.indexOf('\0') + 1).replace(/\r\n?/g, '\n').trim()
        : '';
  if (!targetRaw) return false;
  const msgText = extractPlainTextFromMsg(msg);
  if (!msgText) return false;

  const targetNorm = normalizeLinesTrim(targetRaw);
  const sameRole = msg.role === seqEntry.role;
  if (sameRole && (msgText === targetRaw || normalizeLinesTrim(msgText) === targetNorm)) {
    return true;
  }

  const expectedRole = seqEntry.role === 'user' ? 'user' : 'assistant';
  const cleanChar = typeof charName === 'string' ? charName.trim() : '';
  const roleRe =
    expectedRole === 'user'
      ? /^(?:user|human)\s*[:：]\s*/i
      : new RegExp(`^(?:assistant|char|model${cleanChar ? `|${escapeRegexLiteral(cleanChar)}` : ''})\\s*[:：]\\s*`, 'i');
  // Support RisuAI `promptSettings.sendName = true` (e.g. `<PersonaName>: ...`), Markdown headings
  // (`### User\n...`), bold speaker tags (`**진솔**: ...`), and bracket headers (`[진솔]\n...`).
  const sendNamePrefixRe = /^([^\n:：.!?。！？"'“”‘’「」『』]{1,32})\s*[:：]\s*([\s\S]+)$/;
  const mdHeadingSpeakerRe = /^#{1,6}\s+([^\n:：.!?。！？"'“”‘’]{1,40})\s*\n+([\s\S]+)$/;
  const boldSpeakerRe = /^\*\*([^\n*:：.!?。！？]{1,32})\*\*\s*[:：]?\s*\n?([\s\S]+)$/;
  const bracketSpeakerRe = /^[\[【「]([^\]】」\n.!?。！？]{1,32})[\]】」]\s*[:：]?\s*\n?([\s\S]+)$/;

  const isOppositeRoleSpeaker = (rawHead) => {
    const head = String(rawHead || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const normCharLower = cleanChar.replace(/\s+/g, ' ').toLowerCase();
    return expectedRole === 'user'
      ? head === 'assistant' ||
          head === 'char' ||
          head === 'bot' ||
          head === 'model' ||
          head === 'system' ||
          (Boolean(normCharLower) && head === normCharLower)
      : head === 'user' || head === 'human' || head === 'system';
  };

  const targetColonMatch = targetRaw.match(/^([^\n:：]{1,40})\s*[:：]\s*/);
  const targetColonHeadLower = targetColonMatch ? targetColonMatch[1].trim().replace(/\s+/g, ' ').toLowerCase() : '';

  const isSafePersonaSpeakerForSubset = (rawHead) => {
    const cleanHead = String(rawHead || '').trim().replace(/\s+/g, ' ');
    if (!cleanHead || cleanHead.length > 24) return false;
    if (isOppositeRoleSpeaker(cleanHead)) return false;
    const words = cleanHead.split(' ').filter(Boolean);
    if (words.length > 2) return false;
    const lowerHead = cleanHead.toLowerCase();
    // Never strip a generic colon prefix for subset matching if the stored turn itself starts with
    // a different colon label (prevents `유저의 행동 2: ...` from aliasing `유저의 행동 1: ...`, TEST-1).
    if (targetColonHeadLower && targetColonHeadLower !== lowerHead) return false;
    return true;
  };

  // Helper: compare against `targetNorm` after EVERY single deterministic unwrapping step
  // (outer XML/groupTemplate/bracket envelope, structural delimiters, role-validated speaker prefix,
  // or single-line speaker header), stopping as soon as exact equality is established (R2-SYS-1).
  const collectUnwrappedAndCheckExact = (allowSystemPrefix) => {
    const visited = new Set();
    const unwrappedList = [];
    const transformedEligibleList = [];
    const queue = [{ text: msgText.trim(), depth: 0, usedSys: false, usedSendName: false, subsetSafe: true }];
    while (queue.length > 0 && visited.size < 32) {
      const { text: cur, depth, usedSys, usedSendName, subsetSafe } = queue.shift();
      if (!cur || visited.has(cur)) continue;
      visited.add(cur);
      unwrappedList.push(cur);
      if (subsetSafe) {
        transformedEligibleList.push(cur);
      }
      if (normalizeLinesTrim(cur) === targetNorm) {
        return { exact: true, unwrappedList, transformedEligibleList };
      }
      if (depth >= 6) continue;

      const delimStripped = stripLeadingTrailingStructuralDelimiters(cur);
      if (delimStripped && delimStripped !== cur) {
        queue.push({ text: delimStripped, depth: depth + 1, usedSys, usedSendName, subsetSafe });
      }
      if (allowSystemPrefix && !usedSys) {
        const sysStripped = cur.replace(/^system\s*[:：]\s*/i, '').trim();
        if (sysStripped && sysStripped !== cur) {
          queue.push({ text: sysStripped, depth: depth + 1, usedSys: true, usedSendName, subsetSafe });
        }
      }
      const roleStripped = cur.replace(roleRe, '').trim();
      if (roleStripped && roleStripped !== cur) {
        queue.push({ text: roleStripped, depth: depth + 1, usedSys, usedSendName, subsetSafe });
      }
      if (!usedSendName) {
        for (const speakerRe of [sendNamePrefixRe, mdHeadingSpeakerRe, boldSpeakerRe, bracketSpeakerRe]) {
          const spMatch = cur.match(speakerRe);
          if (spMatch) {
            const spBody = spMatch[2].trim();
            if (!isOppositeRoleSpeaker(spMatch[1]) && spBody && spBody !== cur) {
              const safeForSubset = subsetSafe && isSafePersonaSpeakerForSubset(spMatch[1]);
              queue.push({
                text: spBody,
                depth: depth + 1,
                usedSys,
                usedSendName: true,
                subsetSafe: safeForSubset,
              });
            }
          }
        }
      }
      const envInner = unwrapOneOuterEnvelope(cur);
      if (envInner && envInner !== cur) {
        queue.push({ text: envInner, depth: depth + 1, usedSys, usedSendName, subsetSafe });
      }
    }
    return { exact: false, unwrappedList, transformedEligibleList };
  };

  // Fallback for real RisuAI `processScriptFull(..., 'editprocess')` & `risuChatParser` stripping
  // on stored turns (e.g. removing `<Thoughts>`, `<status>`, HTML/CSS widgets, images, Markdown
  // formatting, or silent CBS from `chat.message[i].data` while NEVER accepting appended/prepended
  // foreign prose, H6-3/R2-H6-4).
  const matchesEditprocessTransformedStored = (unwrappedList, transformedEligibleList, allowSystemPrefix) => {
    const strippedThoughts = stripCommonEditprocessBlocks(targetRaw, cleanChar, { thoughtsOnly: true });
    const strippedThoughtsNorm = strippedThoughts ? normalizeLinesTrim(strippedThoughts) : '';
    const strippedCommon = stripCommonEditprocessBlocks(targetRaw, cleanChar, { thoughtsOnly: false });
    const strippedCommonNorm = strippedCommon ? normalizeLinesTrim(strippedCommon) : '';
    if (
      (strippedThoughtsNorm && strippedThoughtsNorm !== targetNorm) ||
      (strippedCommonNorm && strippedCommonNorm !== targetNorm)
    ) {
      for (const candText of unwrappedList) {
        const candNorm = normalizeLinesTrim(candText);
        if (
          (strippedThoughtsNorm && candNorm === strippedThoughtsNorm) ||
          (strippedCommonNorm && candNorm === strippedCommonNorm)
        ) {
          return true;
        }
      }
    }

    // Use full `targetRaw` (with silent CBS, HTML tags, and harmless inline formatting normalized,
    // preserving `<status>`/`<Thoughts>` text as reference superset) so any combination of blocks
    // stripped or inline-formatted by `editprocess` matches cleanly.
    const rawStoredNoSilent = (() => {
      const toks = tokenizeCbsTemplate(targetRaw);
      const out = [];
      for (const tok of toks) {
        if (tok.type === 'text') out.push(tok.value);
        else if (isSilentCbsMacro(tok.inner)) continue;
        else if (/^char$/i.test(tok.inner) && cleanChar) out.push(cleanChar);
        else out.push(tok.raw);
      }
      return out.join('');
    })();
    const storedCompact = compactNormalizedProse(rawStoredNoSilent);
    if (storedCompact.length < 1) return false;
    const storedCore = compactWordCore(storedCompact);
    const hasCbsInStored = /\{\{[\s\S]+?\}\}/.test(targetRaw);

    for (const candText of transformedEligibleList) {
      const cleanedCand = normalizeInlineFormattingForMatch(stripNonProseMarkupForGreeting(candText));
      const incCompact = compactNonWs(cleanedCand);
      if (incCompact.length < 1) continue;

      // Exact equality after symmetric inline formatting normalization (smart quotes, Markdown emphasis, HTML tags)
      // — applies at ALL lengths (>= 1 char) so short user turns ("테스트", "응", "계속") never fail formatting edits.
      if (incCompact === storedCompact) {
        return true;
      }

      // Exact word-core equality (every letter/Hangul/CJK/digit verbatim identical; only punctuation/brackets/quotes
      // differed due to `editprocess` regexes), blocking any added/changed word or digit swap (H6).
      const incCore = compactWordCore(incCompact);
      if (
        incCore.length >= 2 &&
        incCore === storedCore &&
        incCompact.length <= storedCompact.length + 6
      ) {
        return true;
      }

      if (hasCbsInStored && incCompact.length <= Math.floor(storedCompact.length * 1.35) + 40) {
        if (matchesGreetingText(candText, [targetRaw], cleanChar, { allowSystemizedPrefix: allowSystemPrefix })) {
          return true;
        }
      }

      if (storedCompact.length < 8 || incCompact.length < 8) continue;

      // Short contiguous verbatim-subset proof (e.g. an 8-39 char Korean user/assistant turn where
      // `editprocess` stripped an inline `<OOC>`/`<img>`/markup tag while keeping 100% of remaining text verbatim).
      if (
        incCompact.length >= 8 &&
        incCompact.length <= storedCompact.length &&
        incCompact.length / storedCompact.length >= (incCompact.length >= 16 ? 0.45 : 0.5) &&
        storedCompact.includes(incCompact)
      ) {
        return true;
      }

      // Very short turn (8..19 compact chars) with 1-2 minor inline `editprocess` character edits:
      // Rejects alnum-only swaps (`Turn 1` vs `Turn 2`), word prepends/appends, and >2-char length shifts.
      if (
        incCompact.length >= 8 &&
        incCompact.length < 20 &&
        Math.abs(incCompact.length - storedCompact.length) <= 2 &&
        !isBareAlnumOnlySwap(incCompact, storedCompact) &&
        !(
          incCompact.length > storedCompact.length &&
          (incCompact.startsWith(storedCompact) || incCompact.endsWith(storedCompact))
        )
      ) {
        const maxDist = incCompact.length >= 14 ? 2 : 1;
        if (boundedEditDistance(incCompact, storedCompact, maxDist) <= maxDist) {
          return true;
        }
      }

      // Short turn (20..39 compact chars) with minor `editprocess` inline edits/substitutions:
      // high-precision sliding run guard rejecting any alnum swap or pure prepend/append.
      if (
        incCompact.length >= 20 &&
        incCompact.length < 40 &&
        incCompact.length <= storedCompact.length + 10 &&
        !isBareAlnumOnlySwap(incCompact, storedCompact)
      ) {
        const shortRun = matchOrderedVerbatimRuns(incCompact, storedCompact, {
          minRunLen: storedCompact.length <= 50 ? 4 : 6,
        });
        const shortHeadPos = incCompact.indexOf(storedCompact.slice(0, 10));
        const shortTailAnchor = storedCompact.slice(-10);
        const shortTailPos = incCompact.lastIndexOf(shortTailAnchor);
        const shortAppended =
          shortTailPos >= 0 ? incCompact.length - (shortTailPos + shortTailAnchor.length) : 0;
        const shortPureEdge =
          (shortHeadPos > 2 && shortHeadPos <= shortRun.leadingUnmatched + 2) ||
          (shortTailPos >= 0 && shortAppended > 2 && shortAppended <= shortRun.trailingUnmatched + 2);
        const shortLeadOk =
          shortRun.leadingUnmatched <= 2 ||
          (shortRun.leadingUnmatched <= 6 && shortRun.firstStoredPos > 0);
        const shortTrailOk =
          shortRun.trailingUnmatched <= 2 ||
          (shortRun.trailingUnmatched <= 6 && shortRun.storedTrailing > 0);
        const shortLockedEdges =
          shortRun.leadingUnmatched === 0 &&
          shortRun.trailingUnmatched === 0 &&
          shortRun.firstStoredPos === 0 &&
          shortRun.storedTrailing === 0;
        const shortCovOk =
          shortRun.coverage >= 0.8 ||
          (shortLockedEdges &&
            shortRun.coverage >= 0.72 &&
            shortRun.matchedChars / storedCompact.length >= 0.85);
        if (
          !shortPureEdge &&
          shortRun.matchedChars >= 16 &&
          shortCovOk &&
          shortRun.maxInternalGap <= 10 &&
          shortLeadOk &&
          shortTrailOk
        ) {
          return true;
        }
      }

      // Sliding ordered verbatim-run proof for arbitrary `editprocess` block stripping, internal
      // regex substitutions, and scattered 1-3 char inline edits:
      // - Strictly blocks pure prepends/appends (`<= 4` chars whenever `firstStoredPos === 0` or
      //   `storedTrailing === 0`, plus 12-char head/tail anchor checks) at ALL turn lengths so
      //   H6-3 / R2-H6-4 stay airtight.
      // - Bounds length expansion consistently with `coverage >= 0.8` (`<= min(400, max(20, 25%))`
      //   for `< 350` turns so a 66->72 internal `+6` regex expansion with locked edges passes, while
      //   pure prepends/appends and `>20%` insertions stay blocked).
      // - Rejects equal-length bare alphanumeric swaps (`Turn 1` vs `Turn 2`, `Chat A` vs `Chat B`).
      const maxLengthExpand =
        storedCompact.length < 350
          ? Math.max(20, Math.floor(storedCompact.length * 0.25))
          : Math.min(400, Math.max(24, Math.floor(storedCompact.length * 0.08)));
      if (incCompact.length < 40 || incCompact.length > storedCompact.length + maxLengthExpand) continue;
      if (isBareAlnumOnlySwap(incCompact, storedCompact)) continue;
      const run = matchOrderedVerbatimRuns(incCompact, storedCompact, { minRunLen: 6 });
      // Guard against pure prepend before stored index 0 or pure append after stored end
      // (even when repeated prose inside `storedCompact` could otherwise shift `firstStoredPos > 0`).
      const storedHeadAnchor = storedCompact.slice(0, 12);
      const headPosInInc = incCompact.indexOf(storedHeadAnchor);
      if (headPosInInc > 4 && headPosInInc <= run.leadingUnmatched + 4) continue;
      const storedTailAnchor = storedCompact.slice(-12);
      const tailPosInInc = incCompact.lastIndexOf(storedTailAnchor);
      if (tailPosInInc >= 0) {
        const appendedAfterTail = incCompact.length - (tailPosInInc + storedTailAnchor.length);
        if (appendedAfterTail > 4 && appendedAfterTail <= run.trailingUnmatched + 4) continue;
      }
      const maxEdgeSub =
        incCompact.length < 450
          ? 18
          : Math.min(160, Math.max(18, Math.floor(incCompact.length * 0.05)));
      const edgeExpandSlack =
        incCompact.length < 450
          ? 4
          : Math.min(48, Math.max(4, Math.floor(incCompact.length * 0.02)));
      const maxAllowedInternalGap =
        incCompact.length < 350
          ? 24
          : Math.min(400, Math.max(24, Math.floor(incCompact.length * 0.1)));
      const leadingOk =
        run.leadingUnmatched <= 4 ||
        (run.leadingUnmatched <= maxEdgeSub &&
          run.firstStoredPos > 0 &&
          run.firstStoredPos >= run.leadingUnmatched - edgeExpandSlack);
      const trailingOk =
        run.trailingUnmatched <= 4 ||
        (run.trailingUnmatched <= maxEdgeSub &&
          run.storedTrailing > 0 &&
          run.storedTrailing >= run.trailingUnmatched - edgeExpandSlack);
      if (
        run.matchedChars >= 40 &&
        run.coverage >= 0.8 &&
        run.maxInternalGap <= maxAllowedInternalGap &&
        leadingOk &&
        trailingOk
      ) {
        return true;
      }
    }
    return false;
  };

  if (sameRole) {
    const res = collectUnwrappedAndCheckExact(false);
    if (res.exact) return true;
    return matchesEditprocessTransformedStored(res.unwrappedList, res.transformedEligibleList, false);
  }

  if (!allowSystemized) return false;

  const isSystemizedMsg =
    msg.role === 'system' ||
    (msg.role === 'user' &&
      expectedRole === 'assistant' &&
      (/^(?:system|assistant|char|model)\s*[:：]|^<[A-Za-z][A-Za-z0-9_.:-]*>/i.test(msgText) ||
        (cleanChar && new RegExp(`^${escapeRegexLiteral(cleanChar)}\\s*[:：]`, 'i').test(msgText))));
  if (!isSystemizedMsg) return false;

  // Require an explicit system/role/sendName/XML envelope OR >= 8-char match when role differs,
  // so short exact `user: 계속` / `진솔: 계속` / `assistant: 응` matches cleanly (SYS-1) while
  // random short system directives never match a stored turn.
  const hasExplicitEnvelope =
    /^(?:system|assistant|char|user|human|model)\s*[:：]/i.test(msgText) ||
    (cleanChar && new RegExp(`^${escapeRegexLiteral(cleanChar)}\\s*[:：]`, 'i').test(msgText)) ||
    (msg.role === 'system' &&
      (sendNamePrefixRe.test(msgText) ||
        mdHeadingSpeakerRe.test(msgText) ||
        boldSpeakerRe.test(msgText) ||
        bracketSpeakerRe.test(msgText))) ||
    Boolean(unwrapOneOuterEnvelope(msgText));
  if (!hasExplicitEnvelope && targetRaw.length < 8) {
    return false;
  }
  const res = collectUnwrappedAndCheckExact(true);
  if (res.exact) return true;
  return matchesEditprocessTransformedStored(res.unwrappedList, res.transformedEligibleList, true);
}

/**
 * Zero-PII comparison-level diagnostic describing why an outgoing prompt turn did or did not
 * match a target stored entry (returns only structural enums, lengths, and ratios; zero text).
 */
export function diagnoseTurnCorrespondence(
  msg,
  seqEntry,
  { charName = '', allowSystemized = true } = {}
) {
  const msgText = extractPlainTextFromMsg(msg);
  const targetRaw =
    typeof seqEntry?.rawText === 'string' && seqEntry.rawText
      ? seqEntry.rawText.replace(/\r\n?/g, '\n').trim()
      : '';
  const cleanChar = typeof charName === 'string' ? charName.trim() : '';
  let speakerKind = 'none';
  let body = msgText;
  const sysM = body.match(/^system\s*[:：]\s*([\s\S]+)$/i);
  if (sysM) {
    body = sysM[1].trim();
  }
  if (/^(?:user|human|assistant|char|bot|model)\s*[:：]\s*/i.test(body)) {
    speakerKind = 'explicit_role';
    body = body.replace(/^(?:user|human|assistant|char|bot|model)\s*[:：]\s*/i, '').trim();
  } else if (cleanChar && new RegExp(`^${escapeRegexLiteral(cleanChar)}\\s*[:：]\\s*`, 'i').test(body)) {
    speakerKind = 'char_name';
    body = body.replace(new RegExp(`^${escapeRegexLiteral(cleanChar)}\\s*[:：]\\s*`, 'i'), '').trim();
  } else {
    const genM = body.match(/^([^\n:：.!?。！？"'“”‘’「」『』]{1,32})\s*[:：]\s*([\s\S]+)$/);
    if (genM) {
      speakerKind = 'generic_name';
      body = genM[2].trim();
    } else if (unwrapOneOuterEnvelope(body)) {
      speakerKind = 'envelope';
    }
  }
  body = stripOuterXmlEnvelopes(body);
  const prefixLen = Math.max(0, msgText.length - body.length);
  const incCompact = compactNormalizedProse(body);
  const storedCompact = compactNormalizedProse(targetRaw);
  const bodyContainedInTarget = Boolean(body && targetRaw && targetRaw.includes(body));
  const normBodyContainedInTarget = Boolean(incCompact && storedCompact && storedCompact.includes(incCompact));
  const targetHasCbs = /\{\{[\s\S]+?\}\}/.test(targetRaw);

  const run = matchOrderedVerbatimRuns(incCompact, storedCompact, { minRunLen: 6 });
  return {
    speakerKind,
    prefixLen,
    bodyLen: body.length,
    targetLen: targetRaw.length,
    incCompactLen: incCompact.length,
    storedCompactLen: storedCompact.length,
    bodyContainedInTarget,
    normBodyContainedInTarget,
    targetHasCbs,
    matchedCoverage: Math.round(run.coverage * 100) / 100,
    leadingUnmatched: run.leadingUnmatched,
    trailingUnmatched: run.trailingUnmatched,
    firstStoredPos: run.firstStoredPos,
    storedTrailing: run.storedTrailing,
    maxInternalGap: run.maxInternalGap,
    maxUnmatchedGap: run.maxUnmatchedGap,
    matched: Boolean(seqEntry && matchesWrappedOrSystemizedTurn(msg, seqEntry, { charName, allowSystemized })),
  };
}

/**
 * Unified optimal monotonic 1-to-1 alignment between rendered outgoing candidates and
 * `storeTurnSequence` (Layer B). Maximizes `(matchedPairs, qualityScore, sumOfStoreIndices)` via
 * bounded DP so:
 * - A single stray match against an older repeated turn can NEVER exhaust `seqPos` and cascade-drop
 *   subsequent valid turns,
 * - Canonical IDs (`score: 1000`) and exact matches (`score: 100`) beat transformed matches (`score: 50`),
 * - Ties prefer the newest store occurrences (preserving `R2-SYS-2` repeated-turn sliding).
 */
export function alignRenderedChatTurns(
  candidates,
  storeSeq,
  { charName = '', allowSystemized = true, lockedSeqByCandIdx = null } = {}
) {
  const candList = Array.isArray(candidates) ? candidates : [];
  const fullSeq = Array.isArray(storeSeq) ? storeSeq : [];
  const assignedByRawIdx = new Map();
  const fullStoreCountsByRawIdx = new Map();
  if (candList.length === 0 || fullSeq.length === 0) {
    return {
      assignments: [],
      assignedByRawIdx,
      fullStoreMatchCount: 0,
      alignedMatchCount: 0,
      alignmentOnlyMissCount: 0,
      fullStoreCountsByRawIdx,
    };
  }

  // Bound DP window on massive multi-thousand-turn histories while keeping full accuracy on all active tails.
  const maxStoreWindow = Math.max(candList.length + 80, 240);
  const storeOffset = fullSeq.length > maxStoreWindow ? fullSeq.length - maxStoreWindow : 0;
  const seq = storeOffset > 0 ? fullSeq.slice(storeOffset) : fullSeq;
  const N = candList.length;
  const M = seq.length;

  // Precompute pairwise match scores + per-candidate full-store match counts
  const scores = Array.from({ length: N }, () => new Int16Array(M));
  let fullStoreMatchCount = 0;
  for (let i = 0; i < N; i++) {
    const c = candList[i];
    const lockedGlobal = lockedSeqByCandIdx ? lockedSeqByCandIdx.get(i) : undefined;
    const lockedLocal = Number.isInteger(lockedGlobal) ? lockedGlobal - storeOffset : -1;
    const memo = typeof c.memo === 'string' ? c.memo.trim() : '';
    let matchCount = 0;
    for (let j = 0; j < M; j++) {
      const se = seq[j];
      if (lockedLocal >= 0) {
        if (j === lockedLocal) {
          scores[i][j] = 10000;
          matchCount += 1;
        }
        continue;
      }
      if (memo && se.id) {
        if (memo === se.id) {
          scores[i][j] = 1000;
          matchCount += 1;
        }
        continue;
      }
      if (matchesWrappedOrSystemizedTurn(c.msg, se, { charName, allowSystemized })) {
        const plain = extractPlainTextFromMsg(c.msg);
        const exactish =
          plain === se.rawText ||
          (se.rawText && plain.length <= se.rawText.length + 64 && plain.includes(se.rawText));
        scores[i][j] = exactish ? 100 : 50;
        matchCount += 1;
      }
    }
    fullStoreCountsByRawIdx.set(c.rawIdx, matchCount);
    if (matchCount > 0) fullStoreMatchCount += 1;
  }

  // 2D DP maximizing (pairs, totalScore, sumOfSeqIndices)
  const stride = M + 1;
  const dpPairs = new Int32Array((N + 1) * stride);
  const dpScore = new Int32Array((N + 1) * stride);
  const dpIdxSum = new Int32Array((N + 1) * stride);
  const dpChoice = new Uint8Array((N + 1) * stride); // 0=skip i, 1=skip j, 2=match(i-1,j-1)

  const isBetter = (pA, sA, iA, pB, sB, iB) => {
    if (pA !== pB) return pA > pB;
    if (sA !== sB) return sA > sB;
    return iA > iB;
  };

  for (let i = 1; i <= N; i++) {
    const rowScores = scores[i - 1];
    for (let j = 1; j <= M; j++) {
      const idx = i * stride + j;
      const upIdx = (i - 1) * stride + j;
      const leftIdx = i * stride + (j - 1);

      let bestP = dpPairs[upIdx];
      let bestS = dpScore[upIdx];
      let bestI = dpIdxSum[upIdx];
      let bestC = 0;

      if (isBetter(dpPairs[leftIdx], dpScore[leftIdx], dpIdxSum[leftIdx], bestP, bestS, bestI)) {
        bestP = dpPairs[leftIdx];
        bestS = dpScore[leftIdx];
        bestI = dpIdxSum[leftIdx];
        bestC = 1;
      }

      const pairScore = rowScores[j - 1];
      if (pairScore > 0) {
        const diagIdx = (i - 1) * stride + (j - 1);
        const candP = dpPairs[diagIdx] + 1;
        const candS = dpScore[diagIdx] + pairScore;
        const candI = dpIdxSum[diagIdx] + (storeOffset + j - 1);
        if (isBetter(candP, candS, candI, bestP, bestS, bestI)) {
          bestP = candP;
          bestS = candS;
          bestI = candI;
          bestC = 2;
        }
      }

      dpPairs[idx] = bestP;
      dpScore[idx] = bestS;
      dpIdxSum[idx] = bestI;
      dpChoice[idx] = bestC;
    }
  }

  const assignments = [];
  let ci = N;
  let si = M;
  while (ci > 0 && si > 0) {
    const choice = dpChoice[ci * stride + si];
    if (choice === 2) {
      const cand = candList[ci - 1];
      const globalSeqIdx = storeOffset + si - 1;
      const se = fullSeq[globalSeqIdx];
      assignments.push({ candIdx: ci - 1, rawIdx: cand.rawIdx, seqIdx: globalSeqIdx, seqEntry: se });
      assignedByRawIdx.set(cand.rawIdx, { seqIdx: globalSeqIdx, seqEntry: se });
      ci -= 1;
      si -= 1;
    } else if (choice === 0) {
      ci -= 1;
    } else {
      si -= 1;
    }
  }
  assignments.reverse();
  const alignedMatchCount = assignments.length;
  return {
    assignments,
    assignedByRawIdx,
    fullStoreMatchCount,
    alignedMatchCount,
    alignmentOnlyMissCount: Math.max(0, fullStoreMatchCount - alignedMatchCount),
    fullStoreCountsByRawIdx,
  };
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
export function partitionMessages(messages, chatMessageIds, chatMeta = null) {
  const list = Array.isArray(messages) ? messages : [];
  const chatIndices = [];
  const rescuedAnchors = new Map();

  for (let i = 0; i < list.length; i++) {
    if (isChatTurnMessage(list[i], chatMessageIds)) {
      chatIndices.push(i);
    }
  }
  // A lone Continue sentinel without any marked chat turns is not an explicit marker set;
  // fall back to `[Start a new chat]` / role scanning so anonymous chat turns stay intact.
  if (chatIndices.length > 0 && chatIndices.every((idx) => isContinueMessage(list[idx]))) {
    chatIndices.length = 0;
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
      curLastMsg.role === 'user' &&
      ((lastActiveUserChatId && curLastMsg.memo === lastActiveUserChatId) ||
        String(curLastMsg.content || '').replace(/\r\n?/g, '\n').includes(normTarget));

    if (!alreadyCovered) {
      const targetSeqEntry = { role: 'user', rawText: normTarget, fp: `user\0${normTarget}` };
      const charNameForRescue = typeof chatMeta?.charName === 'string' ? chatMeta.charName : '';
      let chosenIdx = -1;
      for (let i = list.length - 1; i > curLastIdx; i--) {
        const m = list[i];
        if (!m || m.role !== 'user') continue;
        if (isJevcacheSyntheticMessage(m)) continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
        const normContent = String(m.content || '').replace(/\r\n?/g, '\n');
        const normTrim = normContent.trim();
        if (normTrim === normTarget) {
          chosenIdx = i;
          break;
        }
        // Strict deterministic envelope matching only (no loose line-bounded prose containment, R2-H6-4).
        if (
          chosenIdx < 0 &&
          matchesWrappedOrSystemizedTurn(m, targetSeqEntry, {
            charName: charNameForRescue,
            allowSystemized: false,
          })
        ) {
          chosenIdx = i;
        }
      }
      if (chosenIdx >= 0) {
        chatIndices.push(chosenIdx);
        if (lastActiveUserChatId) {
          rescuedAnchors.set(chosenIdx, lastActiveUserChatId);
        }
      }
    }
  }

  // Carry forward surviving previously-rescued turn anchors into historical chat membership when
  // a formatter consistently strips markers (`memo` / `removable`) across turns (H3-R17, H3-R18, H3-R19).
  // Constrain historical rescue strictly to chronologically eligible positions using surrounding
  // anchors (`prevAnchorId` / `nextAnchorId` / `chatIdToIndex`), never allowing an older anchor to
  // bind past a newer active chat turn into post-chat cards, and resolve repeated identical texts
  // via global chronological 1-to-1 correspondence.
  const historicalRescued = Array.isArray(chatMeta?.historicalRescuedAnchors)
    ? chatMeta.historicalRescuedAnchors
    : [];
  if (hasExplicitMarkers && historicalRescued.length > 0 && chatIndices.length > 0) {
    let newChatIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (isNewChatMarker(list[i])) {
        newChatIdx = i;
        break;
      }
    }
    const minHistScan = newChatIdx >= 0 ? newChatIdx + 1 : 0;
    const chatIndexSet = new Set(chatIndices);
    const presentExplicitMemos = new Set();
    const storeIdToIndex = chatMeta?.chatIdToIndex instanceof Map ? chatMeta.chatIdToIndex : null;
    const idToPlacedIndex = new Map();
    for (let i = 0; i < list.length; i++) {
      const mm = typeof list[i]?.memo === 'string' ? list[i].memo.trim() : '';
      if (mm) {
        presentExplicitMemos.add(mm);
        if (chatIndexSet.has(i) && !idToPlacedIndex.has(mm)) {
          idToPlacedIndex.set(mm, i);
        }
      }
    }
    for (const [rIdx, rId] of rescuedAnchors.entries()) {
      if (rId && !idToPlacedIndex.has(rId)) idToPlacedIndex.set(rId, rIdx);
    }
    const boundAnchorIds = new Set(rescuedAnchors.values());
    let addedAnyHistorical = false;

    const normalizedHistorical = [];
    for (let hIdx = 0; hIdx < historicalRescued.length; hIdx++) {
      const anchor = historicalRescued[hIdx];
      const anchorId = typeof anchor?.chatId === 'string' ? anchor.chatId.trim() : '';
      const anchorNorm = typeof anchor?.contentNorm === 'string' ? anchor.contentNorm.trim() : '';
      if (!anchorId || !anchorNorm) continue;
      const storeIdx =
        storeIdToIndex && storeIdToIndex.has(anchorId)
          ? storeIdToIndex.get(anchorId)
          : Number.isInteger(anchor?.storeIndex)
            ? anchor.storeIndex
            : null;
      normalizedHistorical.push({
        order: hIdx,
        anchorId,
        anchorNorm,
        role: anchor?.role || 'user',
        prevAnchorId: typeof anchor?.prevAnchorId === 'string' && anchor.prevAnchorId.trim() ? anchor.prevAnchorId.trim() : null,
        nextAnchorId: typeof anchor?.nextAnchorId === 'string' && anchor.nextAnchorId.trim() ? anchor.nextAnchorId.trim() : null,
        hadNewerTurn: Boolean(anchor?.hadNewerTurn),
        storeIdx,
      });
    }

    const computeChronologicalBounds = (entry, curLast) => {
      let lower = minHistScan;
      let upper = list.length - 1;

      const curLastMsg = list[curLast];
      const curLastId =
        rescuedAnchors.get(curLast) ||
        (typeof curLastMsg?.memo === 'string' ? curLastMsg.memo.trim() : '');
      const curLastStoreIdx =
        curLastId && storeIdToIndex && storeIdToIndex.has(curLastId)
          ? storeIdToIndex.get(curLastId)
          : null;

      // Historical anchors come from prior turns: never allow them to capture post-chat cards
      // beyond a newer active turn (H3-R18).
      const canScanPastCurLast = Boolean(
        !entry.hadNewerTurn &&
          !entry.nextAnchorId &&
          entry.anchorId === lastActiveUserChatId &&
          !(curLastStoreIdx !== null && entry.storeIdx !== null && entry.storeIdx < curLastStoreIdx)
      );
      if (!canScanPastCurLast) {
        upper = Math.min(upper, curLast - 1);
      }

      if (entry.prevAnchorId && idToPlacedIndex.has(entry.prevAnchorId)) {
        lower = Math.max(lower, idToPlacedIndex.get(entry.prevAnchorId) + 1);
      }
      if (entry.nextAnchorId && idToPlacedIndex.has(entry.nextAnchorId)) {
        upper = Math.min(upper, idToPlacedIndex.get(entry.nextAnchorId) - 1);
      }

      if (entry.storeIdx !== null && storeIdToIndex) {
        for (const [placedId, placedIdx] of idToPlacedIndex.entries()) {
          if (!storeIdToIndex.has(placedId)) continue;
          const pStore = storeIdToIndex.get(placedId);
          if (pStore < entry.storeIdx) {
            lower = Math.max(lower, placedIdx + 1);
          } else if (pStore > entry.storeIdx) {
            upper = Math.min(upper, placedIdx - 1);
          }
        }
      }

      for (const other of normalizedHistorical) {
        if (other.anchorId === entry.anchorId) continue;
        const otherPlaced = idToPlacedIndex.get(other.anchorId);
        if (!Number.isInteger(otherPlaced)) continue;
        if (other.order < entry.order) {
          lower = Math.max(lower, otherPlaced + 1);
        } else if (other.order > entry.order) {
          upper = Math.min(upper, otherPlaced - 1);
        }
      }

      return { lower, upper };
    };

    // Resolve anchors iteratively so multi-turn adjacent unmarked chains expand contiguously
    // while strictly honoring chronological bounds and 1-to-1 ordered correspondence (H3-R18, H3-R19).
    let progress = true;
    let passes = 0;
    while (progress && passes < 6) {
      progress = false;
      passes += 1;
      const curFirst = Math.min(...chatIndices);
      const curLast = Math.max(...chatIndices);

      const isRegionEligible = (idx) => {
        if (idx < minHistScan) return false;
        if (idx >= curFirst && idx <= curLast) return true;
        if (idx < curFirst) {
          for (let k = idx + 1; k < curFirst; k++) {
            const mk = list[k];
            if (!mk) return false;
            if (isNewChatMarker(mk)) return false;
            if (isJevcacheSyntheticMessage(mk)) continue;
            if (chatIndexSet.has(k)) continue;
            if (mk.role !== 'user' && mk.role !== 'assistant') return false;
          }
          return true;
        }
        for (let k = curLast + 1; k < idx; k++) {
          const mk = list[k];
          if (!mk) return false;
          if (isJevcacheSyntheticMessage(mk)) continue;
          if (chatIndexSet.has(k)) continue;
          if (mk.role !== 'user' && mk.role !== 'assistant') return false;
        }
        return true;
      };

      const pendingCandidates = [];
      for (const entry of normalizedHistorical) {
        const { anchorId, anchorNorm, role: anchorRole } = entry;
        if (presentExplicitMemos.has(anchorId) || boundAnchorIds.has(anchorId)) continue;
        const { lower, upper } = computeChronologicalBounds(entry, curLast);
        if (lower > upper) continue;

        const maxWrapperLen = Math.max(1500, anchorNorm.length * 4);
        const exactMatches = [];
        const boundedMatches = [];
        for (let i = lower; i <= upper; i++) {
          const m = list[i];
          if (!m || m.role !== anchorRole) continue;
          if (isJevcacheSyntheticMessage(m)) continue;
          if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
          if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
          const mMemo = typeof m.memo === 'string' ? m.memo.trim() : '';
          if (mMemo && chatMessageIds && chatMessageIds.has(mMemo)) continue;
          if (rescuedAnchors.has(i)) continue;
          if (!isRegionEligible(i)) continue;

          const normContent = String(m.content || '').replace(/\r\n?/g, '\n');
          const normTrim = normContent.trim();
          if (normTrim === anchorNorm) {
            exactMatches.push(i);
            continue;
          }
          if (normTrim.length > maxWrapperLen) continue;
          if (
            matchesWrappedOrSystemizedTurn(
              m,
              { role: anchorRole, rawText: anchorNorm, fp: `${anchorRole}\0${anchorNorm}` },
              { charName: typeof chatMeta?.charName === 'string' ? chatMeta.charName : '', allowSystemized: false }
            )
          ) {
            boundedMatches.push(i);
          }
        }

        const chosenList = exactMatches.length > 0 ? exactMatches : boundedMatches;
        if (chosenList.length === 0) continue;
        pendingCandidates.push({ entry, chosenList, lower, upper });
      }

      // First bind any anchor that has a unique candidate not contested by another anchor in this pass.
      const claimCountByIdx = new Map();
      for (const pc of pendingCandidates) {
        for (const idx of pc.chosenList) {
          claimCountByIdx.set(idx, (claimCountByIdx.get(idx) || 0) + 1);
        }
      }
      let boundThisPass = false;
      for (const pc of pendingCandidates) {
        if (pc.chosenList.length === 1 && claimCountByIdx.get(pc.chosenList[0]) === 1) {
          const chosenIdx = pc.chosenList[0];
          if (!chatIndexSet.has(chosenIdx)) {
            chatIndices.push(chosenIdx);
            chatIndexSet.add(chosenIdx);
            addedAnyHistorical = true;
          }
          rescuedAnchors.set(chosenIdx, pc.entry.anchorId);
          boundAnchorIds.add(pc.entry.anchorId);
          idToPlacedIndex.set(pc.entry.anchorId, chosenIdx);
          progress = true;
          boundThisPass = true;
        }
      }
      if (boundThisPass) continue;

      // Second: when repeated identical-text anchors share the exact same candidate set of equal
      // cardinality (e.g. two unmarked `"X"` turns with `k` anchors and `k` surviving candidates in
      // chronological order), bind them 1-to-1 in chronological order; otherwise remain conservative (H3-R19).
      const bucketsByCandKey = new Map();
      for (const pc of pendingCandidates) {
        const key = `${pc.entry.role}\0${pc.entry.anchorNorm}\0${pc.chosenList.join(',')}`;
        let arr = bucketsByCandKey.get(key);
        if (!arr) {
          arr = [];
          bucketsByCandKey.set(key, arr);
        }
        arr.push(pc);
      }
      for (const group of bucketsByCandKey.values()) {
        const candIndices = group[0].chosenList;
        if (group.length !== candIndices.length) continue;
        const disjointFromOthers = candIndices.every((idx) => claimCountByIdx.get(idx) === group.length);
        if (!disjointFromOthers) continue;
        group.sort((a, b) => {
          if (a.entry.storeIdx !== null && b.entry.storeIdx !== null && a.entry.storeIdx !== b.entry.storeIdx) {
            return a.entry.storeIdx - b.entry.storeIdx;
          }
          return a.entry.order - b.entry.order;
        });
        for (let k = 0; k < group.length; k++) {
          const chosenIdx = candIndices[k];
          const aid = group[k].entry.anchorId;
          if (!chatIndexSet.has(chosenIdx)) {
            chatIndices.push(chosenIdx);
            chatIndexSet.add(chosenIdx);
            addedAnyHistorical = true;
          }
          rescuedAnchors.set(chosenIdx, aid);
          boundAnchorIds.add(aid);
          idToPlacedIndex.set(aid, chosenIdx);
          progress = true;
        }
      }
    }

    if (addedAnyHistorical) {
      chatIndices.sort((a, b) => a - b);
    }
  } else if (chatIndices.length === 0 && historicalRescued.length > 0 && list.length > 0) {
    // Also recover previously-anchored `sendChatAsSystem` (`role: 'system'`) streams — plus any
    // interleaved stripped `user`/`assistant` turns from `system_assist + marks:'none'` — on
    // historical snapshots where `storeTurnSequence` is not attached (P0-C, SYS-1).
    const hasSysAnchor = historicalRescued.some(
      (a) => a && a.role === 'system' && typeof a.chatId === 'string' && a.chatId.trim() && typeof a.contentNorm === 'string' && a.contentNorm.trim()
    );
    if (hasSysAnchor) {
      const replayAnchors = historicalRescued.filter(
        (a) =>
          a &&
          (a.role === 'system' || a.role === 'user' || a.role === 'assistant') &&
          typeof a.chatId === 'string' &&
          a.chatId.trim() &&
          typeof a.contentNorm === 'string' &&
          a.contentNorm.trim()
      );
      let newChatIdx = -1;
      for (let i = 0; i < list.length; i++) {
        if (isNewChatMarker(list[i])) {
          newChatIdx = i;
          break;
        }
      }
      let scanFrom = newChatIdx >= 0 ? newChatIdx + 1 : 0;
      for (const a of replayAnchors) {
        const targetNorm = a.contentNorm.replace(/\r\n?/g, '\n').trim();
        for (let i = scanFrom; i < list.length; i++) {
          const m = list[i];
          if (!m || m.role !== a.role || isNewChatMarker(m) || isJevcacheSyntheticMessage(m)) continue;
          const mNorm = typeof m.content === 'string' ? m.content.replace(/\r\n?/g, '\n').trim() : '';
          if (mNorm === targetNorm) {
            chatIndices.push(i);
            rescuedAnchors.set(i, a.chatId.trim());
            scanFrom = i + 1;
            break;
          }
        }
      }
    }
  }

  // Recover verified `sendChatAsSystem` (`role: 'system'` / `system: `-prefixed) historical turns
  // in strict chronological 1-to-1 order against `chatMeta.storeTurnSequence` so downstream
  // partitioning and rewrite detection never drop systemized assistant replies (P0-C, SYS-1).
  const storeSeqForSys = Array.isArray(chatMeta?.storeTurnSequence) ? chatMeta.storeTurnSequence : null;
  if (storeSeqForSys && storeSeqForSys.length > 0 && list.length > 0) {
    let newChatIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (isNewChatMarker(list[i])) {
        newChatIdx = i;
        break;
      }
    }
    const existingSet = new Set(chatIndices);
    const charNameForSys = typeof chatMeta?.charName === 'string' ? chatMeta.charName : '';
    const hasSystemizedTurnInList = list.some(
      (m, idx) =>
        idx > newChatIdx &&
        !existingSet.has(idx) &&
        m &&
        m.role === 'system' &&
        m.removable !== false &&
        !isNewChatMarker(m) &&
        !isJevcacheSyntheticMessage(m) &&
        !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
        !(typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) &&
        storeSeqForSys.some((se) =>
          matchesWrappedOrSystemizedTurn(m, se, { charName: charNameForSys, allowSystemized: true })
        )
    );
    if (hasSystemizedTurnInList) {
      // Unified optimal monotonic 1-to-1 alignment shared with admission (`alignRenderedChatTurns`, Layer B):
      // Preserves existing canonical/anchored turns while optimally recovering systemized and stripped
      // turns without greedy `seqPos` exhaustion, breaking repeated-turn ties toward newest entries (R2-SYS-2).
      const scanStart = newChatIdx >= 0 ? newChatIdx + 1 : 0;
      const alignCandidates = [];
      const lockedSeqByCandIdx = new Map();
      const seqIdxById = new Map();
      for (let s = 0; s < storeSeqForSys.length; s++) {
        if (storeSeqForSys[s].id) seqIdxById.set(storeSeqForSys[s].id, s);
      }
      for (let i = scanStart; i < list.length; i++) {
        const m = list[i];
        if (!m || isNewChatMarker(m) || isJevcacheSyntheticMessage(m)) continue;
        if (m.removable === false && !existingSet.has(i)) continue;
        if (m.role !== 'system' && m.role !== 'user' && m.role !== 'assistant') continue;
        if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
        if (typeof m.memo === 'string' && NON_CHAT_MEMOS.has(m.memo)) continue;
        const candIdx = alignCandidates.length;
        const cmId = rescuedAnchors.get(i) || (typeof m.memo === 'string' ? m.memo.trim() : '');
        alignCandidates.push({ rawIdx: i, msg: m, memo: cmId });
        if (existingSet.has(i) && cmId && seqIdxById.has(cmId)) {
          lockedSeqByCandIdx.set(candIdx, seqIdxById.get(cmId));
        }
      }
      const aligned = alignRenderedChatTurns(alignCandidates, storeSeqForSys, {
        charName: charNameForSys,
        allowSystemized: true,
        lockedSeqByCandIdx,
      });
      let addedSystemized = false;
      for (const asgn of aligned.assignments) {
        if (!existingSet.has(asgn.rawIdx)) {
          chatIndices.push(asgn.rawIdx);
          existingSet.add(asgn.rawIdx);
          addedSystemized = true;
        }
        if (asgn.seqEntry?.id && !rescuedAnchors.has(asgn.rawIdx)) {
          rescuedAnchors.set(asgn.rawIdx, asgn.seqEntry.id);
        }
      }
      if (addedSystemized) {
        chatIndices.sort((a, b) => a - b);
      }
    }
  }

  let trimmedTrailingPrefillCount = 0;
  // Fallback when both `removable` and `memo` markers were stripped:
  // If a `[Start a new chat]` / `NewChat` marker exists, only scan after it so pre-chat
  // [OOC]/character/lorebook user+assistant blocks are never misclassified as chat turns.
  if (chatIndices.length === 0) {
    let newChatIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (isNewChatMarker(list[i])) {
        newChatIdx = i;
        break;
      }
    }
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
    // Exclude confirmed trailing unmarked assistant prefills (e.g. `Narrator prefill:`) and
    // trailing unmarked post-chat user instructions (e.g. `[End] Reply now.`) that do not exist in
    // the live chat store when preceded by the confirmed latest chat turn (H6-R25, H6-R26, H6-R30, H6-R32).
    // When `chatMeta.trimmedTrailingPrefillCount` is explicitly recorded (including `0` for historical
    // partitions), treat that recorded boundary as authoritative and NEVER re-evaluate against the
    // current live store (so edited or deleted historical dialogue remains visible to rewrite detection).
    const storeFps = chatMeta?.storeTurnFingerprints;
    const storeSeq = Array.isArray(chatMeta?.storeTurnSequence) ? chatMeta.storeTurnSequence : null;
    const lastStoreSeqFp =
      storeSeq && storeSeq.length > 0 ? storeSeq[storeSeq.length - 1]?.fp || '' : '';
    const hasAuthoritativePrefillCount = Number.isInteger(chatMeta?.trimmedTrailingPrefillCount);
    const savedPrefillCount = hasAuthoritativePrefillCount
      ? Math.max(0, chatMeta.trimmedTrailingPrefillCount)
      : 0;
    if (
      chatIndices.length >= 2 &&
      (hasAuthoritativePrefillCount ? savedPrefillCount > 0 : Boolean(storeFps && storeFps.size > 0))
    ) {
      while (chatIndices.length >= 2) {
        const tailIdx = chatIndices[chatIndices.length - 1];
        const tailMsg = list[tailIdx];
        if (
          !tailMsg ||
          (tailMsg.role !== 'assistant' && tailMsg.role !== 'user') ||
          isContinueMessage(tailMsg)
        ) {
          break;
        }
        const tailText = typeof tailMsg.content === 'string' ? tailMsg.content.trim() : '';
        if (!tailText) break;
        if (hasAuthoritativePrefillCount) {
          if (trimmedTrailingPrefillCount >= savedPrefillCount) break;
        } else if (tailMsg.role === 'assistant') {
          const shouldTrimByStore = Boolean(
            storeFps &&
              storeFps.size > 0 &&
              !storeFps.has(`assistant\0${tailText}`) &&
              chatIndices.slice(0, -1).some((prevIdx) => {
                const pm = list[prevIdx];
                if (!pm || (pm.role !== 'user' && pm.role !== 'assistant')) return false;
                const pt = typeof pm.content === 'string' ? pm.content.trim() : '';
                return Boolean(pt && storeFps.has(`${pm.role}\0${pt}`));
              })
          );
          if (!shouldTrimByStore) break;
        } else {
          // Trailing unmarked `user` post-chat card (e.g. `[End] Reply now.`): trim ONLY when not
          // in the live store, non-multimodal, AND the live store's latest turn is already present
          // earlier in `chatIndices` (so a modified active user turn is never misclassified).
          const shouldTrimPostUser = Boolean(
            storeFps &&
              storeFps.size > 0 &&
              lastStoreSeqFp &&
              !hasMultimodal(tailMsg) &&
              !storeFps.has(`user\0${tailText}`) &&
              chatIndices.slice(0, -1).some((prevIdx) => {
                const pm = list[prevIdx];
                if (!pm || (pm.role !== 'user' && pm.role !== 'assistant')) return false;
                const pt = typeof pm.content === 'string' ? pm.content.trim() : '';
                return Boolean(pt && `${pm.role}\0${pt}` === lastStoreSeqFp);
              })
          );
          if (!shouldTrimPostUser) break;
        }
        chatIndices.pop();
        trimmedTrailingPrefillCount += 1;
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

  return {
    chatIndices,
    chatStart,
    trailingChatStart,
    hasSplitChatRanges: trailingChatStart > chatStart,
    hasExplicitMarkers,
    rescuedAnchors,
    chatEnd,
    postChatStart,
    trimmedTrailingPrefillCount,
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

export function detectContinueRequest(
  messages,
  prevRawMessages,
  chatMessageIds,
  chatMeta = null,
  prevChatMeta = null
) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return false;
  // Explicit RisuAI continue sentinel (check both trailing tail and `part.chatEnd` so
  // presets with 3+ post-chat system/memory cards after CONTINUE_SENTINEL are still detected).
  for (let i = list.length - 1; i >= Math.max(0, list.length - 3); i--) {
    if (isContinueMessage(list[i])) return true;
  }
  const part = partitionMessages(list, chatMessageIds, chatMeta);
  if (part.chatEnd >= 0 && isContinueMessage(list[part.chatEnd])) return true;
  // Trailing chat message is assistant ONLY when it is the exact same assistant turn as before
  // (true "Continue" on the same response, NOT a brand new turn in empty-input RP).
  if (part.chatEnd >= 0 && list[part.chatEnd]?.role === 'assistant') {
    if (Array.isArray(prevRawMessages) && prevRawMessages.length > 0) {
      const prevPart = partitionMessages(
        prevRawMessages,
        chatMessageIds,
        prevChatMeta !== null ? prevChatMeta : chatMeta
      );
      const prevEnd = prevPart.chatEnd;
      const currEndId =
        part.rescuedAnchors?.get(part.chatEnd) || getTurnMessageId(list[part.chatEnd], part.chatEnd);
      const prevEndId =
        prevEnd >= 0
          ? prevPart.rescuedAnchors?.get(prevEnd) || getTurnMessageId(prevRawMessages[prevEnd], prevEnd)
          : null;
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
// Keep trailing un-frozen postMessages safely beneath the 2,049-token implicit cache deadzone
// (leaving ~550 tokens of tokenizer-variance safety margin) by append-freezing heavy newly-appeared cards.
export const DYNAMIC_TAIL_DEADZONE_BUDGET_TOKENS = 1500;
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
  { chatMessageIds = null, activeTurnIndex = -1 } = {}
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
    const estimatedTokens = estimateTokens(currContent);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = null;

    const tailSlotLock = getTailSlotLockReason(cm) || getTailSlotLockReason(pm);
    if (
      (!isStatic && newTailFps.has(prevFp)) ||
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      cm?.removable === true ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (tailSlotLock) {
      lockedKeepAtTail = true;
      lockReason = tailSlotLock;
    } else if (hasMultimodal(cm) || hasMultimodal(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm) || isContinueMessage(pm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isDeltaMessage(cm) || isNewChatMarker(cm)) {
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

  return {
    slots,
    candidateSlots,
    totalEstimatedTokens,
    candidateEstimatedTokens,
    activeTurnNegOffset,
  };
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
  { chatMessageIds = null, activeTurnIndex = -1 } = {}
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
    const estimatedTokens = estimateTokens(currContent);
    totalEstimatedTokens += estimatedTokens;

    let lockedKeepAtTail = false;
    let lockReason = null;

    const tailSlotLock = getTailSlotLockReason(cm);
    if (
      (Number.isInteger(activeTurnIndex) && activeTurnIndex === cIdx) ||
      cm?.removable === true ||
      (typeof cm?.memo === 'string' && chatMessageIds && chatMessageIds.has(cm.memo))
    ) {
      lockedKeepAtTail = true;
      lockReason = 'active_turn_slot';
      activeTurnNegOffset = negOffset;
    } else if (tailSlotLock) {
      lockedKeepAtTail = true;
      lockReason = tailSlotLock;
    } else if (hasMultimodal(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'multimodal';
    } else if (isContinueMessage(cm)) {
      lockedKeepAtTail = true;
      lockReason = 'continue_sentinel';
    } else if (isDeltaMessage(cm) || isNewChatMarker(cm)) {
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
    while (leadingSysEnd < out.length && out[leadingSysEnd]?.role === 'system') {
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
export function matchTailSlotsInPostMessages(tailPlan, postMessages) {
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

  const isEligibleCandidate = (slot, msg) => {
    if (!msg || msg.role !== slot.role) return false;
    if (getTailSlotLockReason(msg)) return false;
    if (hasMultimodal(msg) || isContinueMessage(msg) || isNewChatMarker(msg) || isJevcacheSyntheticMessage(msg)) {
      return false;
    }
    if (msg.removable === true) return false;
    return true;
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
      if (isEligibleCandidate(s, msg)) {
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
      if (!isEligibleCandidate(s, msg)) continue;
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

  // Detect protected counterparts BEFORE permissive Pass 2.5 scale-based fallback so a newly
  // locked slot (e.g. gaining `cachePoint` or changing role while keeping its signature) can NEVER
  // be hidden by another similar-sized card claiming its frozen slot (BP-1, R2-BP-1).
  let protectedConflictCount = 0;
  const protectedConflictedSlots = new Set();
  for (const s of unmatched) {
    if (matchesByNegOffset.has(s.negOffset)) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    const sigChars = Number(s.signature?.chars || 0);
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!msg || !getTailSlotLockReason(msg)) continue;
      const hasSig = Boolean(s.signature?.headText);
      // Allow role-agnostic strong content match when a locked card also changed role (`user -> system`).
      const sigMatch = hasSig
        ? scoreTailSlotSignature(s.signature, msg) >= 0.45
        : idx === expectedIdx && msg.role === s.role;
      const nearbyRewrittenBpMatch =
        !sigMatch &&
        hasCacheBreakpoint(msg) &&
        msg.role === s.role &&
        Math.abs(idx - expectedIdx) <= 1 &&
        sigChars >= 400 &&
        typeof msg.content === 'string' &&
        msg.content.length / Math.max(1, sigChars) >= 0.35 &&
        msg.content.length / Math.max(1, sigChars) <= 2.8;
      if (sigMatch || nearbyRewrittenBpMatch) {
        protectedConflictCount += 1;
        protectedConflictedSlots.add(s.negOffset);
        break;
      }
    }
  }

  // Pass 2.5: role + scale + nearby-offset fallback for large (>= 1,200-char) rolling
  // `freeze_base_and_diff` cards whose opening lines were rewritten by an auxiliary LLM.
  for (const s of unmatched) {
    if (matchesByNegOffset.has(s.negOffset) || protectedConflictedSlots.has(s.negOffset)) continue;
    if (s.action !== 'freeze_base_and_diff') continue;
    const sigChars = Number(s.signature?.chars || 0);
    if (sigChars < 1200) continue;
    const expectedIdx = count - Number(s.preferredNegOffset || s.negOffset || 0);
    const nearbyLarge = [];
    for (let idx = 0; idx < count; idx++) {
      if (matchedPostIndices.has(idx)) continue;
      const msg = list[idx];
      if (!isEligibleCandidate(s, msg)) continue;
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
    if (matchesByNegOffset.has(s.negOffset) || protectedConflictedSlots.has(s.negOffset) || s.signature?.headText || s.dynamicAppend) continue;
    const idx = count - s.negOffset;
    if (idx >= 0 && idx < count && !matchedPostIndices.has(idx) && isEligibleCandidate(s, list[idx])) {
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
    protectedConflictCount,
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
  { hasPriorNonSystem = false } = {}
) {
  const list = Array.isArray(postMessages) ? postMessages : [];
  if (
    !tailPlan ||
    !Array.isArray(tailPlan.slots) ||
    tailPlan.slots.length === 0 ||
    tailPlan.postCount <= 0 ||
    list.length === 0
  ) {
    const keptEstimatedTokens = list.reduce(
      (sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''),
      0
    );
    return {
      keptPostMessages: cloneMessages(list),
      keptOriginalIndices: list.map((_, idx) => idx),
      strippedNegOffsets: [],
      matchedByNegOffset: new Map(),
      keptEstimatedTokens,
    };
  }

  const matchInfo = matchTailSlotsInPostMessages(tailPlan, list);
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

  const keptPostMessages = keptIndices.map((idx) => cloneMessage(list[idx]));
  const strippedNegOffsets = [];
  for (let i = 0; i < count; i++) {
    if (strippedPostIndices.has(i)) {
      const neg = negByPostIdx.get(i);
      if (neg !== undefined) strippedNegOffsets.push(neg);
    }
  }
  const keptEstimatedTokens = keptPostMessages.reduce(
    (sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''),
    0
  );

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
    hasPriorNonSystem = false,
    chatMessageIds = null,
    activeTurnIndexInPost = -1,
    hoistToTop = true,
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

  // Identify slots that Call #1 explicitly decided to keep at tail (so we respect explicit Call #1
  // `keep_at_tail` decisions unless the card later ballooned by >= 3x and >= 1,200 tokens).
  const explicitKeepSlots = Array.isArray(activeTailPlan?.slots)
    ? activeTailPlan.slots.filter((s) => s && s.action === 'keep_at_tail')
    : [];

  const matchesExplicitKeepWithoutBalloon = (rawMsg, kIdx, tok) => {
    if (explicitKeepSlots.length === 0) return false;
    const currChars = typeof rawMsg?.content === 'string' ? rawMsg.content.length : 0;
    const rawNeg = rawList.length - kIdx;
    for (const ks of explicitKeepSlots) {
      if (ks.role && rawMsg.role !== ks.role) continue;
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
    const rawMsg = rawList[kIdx];
    if (!rawMsg) continue;
    const content = typeof rawMsg.content === 'string' ? rawMsg.content : '';
    const tok = estimateTokens(content);
    if (tok < minSlotTokens) continue;
    if (kIdx === activeTurnIndexInPost) continue;
    if (rawMsg.removable === true) continue;
    if (getTailSlotLockReason(rawMsg)) continue;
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
    if (matchesExplicitKeepWithoutBalloon(rawMsg, kIdx, tok)) continue;
    candidates.push({ pos, kIdx, rawMsg, tok });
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
  let remainingTokens = keptEstimatedTokens;
  const chosen = [];

  for (const cand of candidates) {
    if (remainingTokens <= deadzoneBudgetTokens) break;
    const isNonSys = cand.rawMsg.role !== 'system';
    if (!hasPriorNonSystem && hadNonSystemInKept && isNonSys && remainingNonSystemCount <= 1) {
      continue;
    }
    chosen.push(cand);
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
  const nextKeptEstimatedTokens = sealedKept.messages.reduce(
    (sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''),
    0
  );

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
export function validateTailPlan(tailPlan, currRawMessages, postCount) {
  if (
    !tailPlan ||
    tailPlan.version !== TAIL_PLAN_VERSION ||
    !Array.isArray(tailPlan.slots) ||
    !Number.isInteger(tailPlan.postCount) ||
    tailPlan.postCount <= 0 ||
    !Number.isInteger(postCount) ||
    postCount <= 0
  ) {
    return false;
  }
  const curr = Array.isArray(currRawMessages) ? currRawMessages : [];
  if (curr.length <= postCount + 1) return false;

  const activeSlots = tailPlan.slots.filter(
    (s) => s && (s.action === 'hoist_static_to_prefix' || s.action === 'freeze_base_and_diff')
  );
  if (
    activeSlots.some((s) => {
      if (s.role !== 'assistant') return false;
      const sigChars = Number(s.signature?.chars || 0);
      const firstLine = String(s.signature?.firstLine || '').trim();
      return !isLargeStructuredAssistantArchive(firstLine, sigChars);
    })
  ) {
    return false;
  }
  if (activeSlots.length === 0) return postCount >= tailPlan.postCount;

  const hasSignatures = activeSlots.some((s) => Boolean(s.signature?.headText));
  if (!hasSignatures) {
    if (postCount < tailPlan.postCount || curr.length <= tailPlan.postCount + 1) return false;
    for (const s of activeSlots) {
      if (!Number.isInteger(s.negOffset) || s.negOffset < 1 || s.negOffset > tailPlan.postCount) {
        return false;
      }
      const cm = curr[curr.length - s.negOffset];
      if (!cm) return false;
      if (cm.role !== s.role) return false;
      if (getTailSlotLockReason(cm)) return false;
      if (hasMultimodal(cm) || isContinueMessage(cm) || isNewChatMarker(cm)) return false;
    }
    return true;
  }

  const postSlice = curr.slice(-postCount);
  const matchInfo = matchTailSlotsInPostMessages(tailPlan, postSlice);
  if ((matchInfo.protectedConflictCount || 0) > 0) {
    return false;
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

  if (checkMatched === 0) return false;
  if (checkMatched === checkActive) return true;
  // Allow 1-2 transient cards (e.g. conditional lorebook) to disappear without invalidating the
  // entire Epoch tailPlan as long as the majority of frozen slots (>= 50% count AND >= 60% weight)
  // still match cleanly inside `postSlice`.
  return (
    checkMatched >= Math.ceil(checkActive * 0.5) &&
    checkMatchedWeight >= checkTotalWeight * 0.6
  );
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

    // Partition previous raw request using its own saved rescued/prefill boundary (never the current
    // live store fingerprints, so deleted/edited historical replies are never misclassified as prefills, H6-R30).
    const prevPartMeta = {
      ...(prevScopeState.lastRescuedChatMeta && typeof prevScopeState.lastRescuedChatMeta === 'object'
        ? prevScopeState.lastRescuedChatMeta
        : {}),
      trimmedTrailingPrefillCount: Number.isInteger(
        prevScopeState.lastRescuedChatMeta?.trimmedTrailingPrefillCount
      )
        ? prevScopeState.lastRescuedChatMeta.trimmedTrailingPrefillCount
        : 0,
      ...(Array.isArray(prevScopeState.historicalRescuedAnchors) &&
      prevScopeState.historicalRescuedAnchors.length > 0
        ? { historicalRescuedAnchors: prevScopeState.historicalRescuedAnchors }
        : {}),
    };
    const prevPart = partitionMessages(prevScopeState.lastRawMessages, chatMessageIds, prevPartMeta);
    const currPart = partitionMessages(messages, chatMessageIds, chatMeta);
    const prevEntries = buildDisambiguatedEntries(prevScopeState.lastRawMessages, prevPart);
    const currEntries = buildDisambiguatedEntries(messages, currPart);

    if (currEntries.length > prevEntries.length) {
      return { isReroll: false, sameUserContent: false };
    }

    const prevLast = prevEntries.length > 0 ? prevEntries[prevEntries.length - 1] : null;
    const currLast = currEntries.length > 0 ? currEntries[currEntries.length - 1] : null;
    if (prevLast && currLast && prevLast.id !== currLast.id) {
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

  const turns = Array.isArray(prevScopeState.ledger.turns) ? prevScopeState.ledger.turns : [];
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

function buildDisambiguatedEntries(rawMessages, part) {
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
    return { index: idx, baseId, id, fp: messageFingerprint(m), msg: m };
  });
}

function alignChatEntrySequences(prevList, currList) {
  const P = prevList.length;
  const C = currList.length;
  const matchesEntry = (p, c) => {
    const pe = prevList[p];
    const ce = currList[c];
    if (pe.baseId === ce.baseId && pe.fp === ce.fp) return true;
    if (
      !pe.baseId.startsWith('anon:') &&
      !pe.baseId.startsWith('idx:') &&
      pe.baseId === ce.baseId
    ) {
      return true;
    }
    return false;
  };

  let maxPin = 0;
  while (maxPin < P && maxPin < C && matchesEntry(maxPin, maxPin)) {
    maxPin += 1;
  }
  if (maxPin === P) {
    const matchedPairs = [];
    for (let i = 0; i < P; i++) matchedPairs.push({ prevPos: i, currPos: i });
    return {
      matchedPairs,
      pinLen: P,
      slidePrevStart: P,
      suffixMatchLen: 0,
      matchedFullSuffix: true,
    };
  }

  // Track baseId multiplicity so ambiguous repeated anonymous messages (e.g. two identical
  // `"again"` turns) cannot disguise an in-place history rewrite as front-trimming (H3-R6).
  const prevBaseCounts = new Map();
  for (let i = 0; i < P; i++) {
    const id = prevList[i].baseId;
    prevBaseCounts.set(id, (prevBaseCounts.get(id) || 0) + 1);
  }
  const currBaseCounts = new Map();
  for (let i = 0; i < C; i++) {
    const id = currList[i].baseId;
    currBaseCounts.set(id, (currBaseCounts.get(id) || 0) + 1);
  }
  const isUnambiguousMatch = (p, c) => {
    const id = prevList[p].baseId;
    if (!id.startsWith('anon:') && !id.startsWith('idx:')) return true;
    return prevBaseCounts.get(id) === 1 && currBaseCounts.get(id) === 1;
  };

  let inPlaceMatches = 0;
  let inPlaceUniqueMatches = 0;
  const minLen = Math.min(P, C);
  const inPlacePrefixMatches = new Int32Array(minLen + 1);
  const inPlacePrefixUnique = new Int32Array(minLen + 1);
  for (let i = 0; i < minLen; i++) {
    let matched = 0;
    let unique = 0;
    if (matchesEntry(i, i)) {
      matched = 1;
      inPlaceMatches += 1;
      if (isUnambiguousMatch(i, i)) {
        unique = 1;
        inPlaceUniqueMatches += 1;
      }
    }
    inPlacePrefixMatches[i + 1] = inPlacePrefixMatches[i] + matched;
    inPlacePrefixUnique[i + 1] = inPlacePrefixUnique[i] + unique;
  }

  let best = null;
  for (let pinLen = 0; pinLen <= maxPin; pinLen++) {
    const suffixInPlaceMatches = inPlaceMatches - inPlacePrefixMatches[Math.min(pinLen, minLen)];
    const suffixInPlaceUniqueMatches =
      inPlaceUniqueMatches - inPlacePrefixUnique[Math.min(pinLen, minLen)];
    for (let k = pinLen + 1; k < P; k++) {
      let mLen = 0;
      while (k + mLen < P && pinLen + mLen < C && matchesEntry(k + mLen, pinLen + mLen)) {
        mLen += 1;
      }
      if (mLen === 0 || k + mLen !== P) continue;
      const hasSplitGap = pinLen > 0;
      const hasNewTail = C > pinLen + mLen;
      if (hasSplitGap && !hasNewTail) continue;

      let pinUniqueMatches = 0;
      for (let i = 0; i < pinLen; i++) {
        if (isUnambiguousMatch(i, i)) pinUniqueMatches += 1;
      }
      let suffixSlideUniqueMatches = 0;
      for (let j = 0; j < mLen; j++) {
        if (isUnambiguousMatch(k + j, pinLen + j)) suffixSlideUniqueMatches += 1;
      }
      const slideUniqueMatches = pinUniqueMatches + suffixSlideUniqueMatches;
      const totalMatched = pinLen + mLen;

      // Reject ambiguous sliding interpretations independently within the moving suffix (so
      // unchanged opening turns cannot mask an ambiguous history-edit suffix, H3-R6, H3-R10).
      if (slideUniqueMatches < inPlaceUniqueMatches) continue;
      if (suffixSlideUniqueMatches < suffixInPlaceUniqueMatches) continue;
      if (suffixSlideUniqueMatches === 0 && mLen <= suffixInPlaceMatches) continue;
      if (mLen === 1 && suffixSlideUniqueMatches === 0 && suffixInPlaceMatches > 0) continue;

      if (
        !best ||
        slideUniqueMatches > best.slideUniqueMatches ||
        (slideUniqueMatches === best.slideUniqueMatches && totalMatched > best.totalMatched) ||
        (slideUniqueMatches === best.slideUniqueMatches &&
          totalMatched === best.totalMatched &&
          !hasSplitGap &&
          best.hasSplitGap) ||
        (slideUniqueMatches === best.slideUniqueMatches &&
          totalMatched === best.totalMatched &&
          hasSplitGap === best.hasSplitGap &&
          k < best.slidePrevStart)
      ) {
        best = {
          pinLen,
          slidePrevStart: k,
          suffixMatchLen: mLen,
          totalMatched,
          slideUniqueMatches,
          hasSplitGap,
        };
      }
    }
  }

  if (best) {
    const matchedPairs = [];
    for (let i = 0; i < best.pinLen; i++) {
      matchedPairs.push({ prevPos: i, currPos: i });
    }
    for (let j = 0; j < best.suffixMatchLen; j++) {
      matchedPairs.push({ prevPos: best.slidePrevStart + j, currPos: best.pinLen + j });
    }
    return {
      matchedPairs,
      pinLen: best.pinLen,
      slidePrevStart: best.slidePrevStart,
      suffixMatchLen: best.suffixMatchLen,
      matchedFullSuffix: true,
    };
  }

  const matchedPairs = [];
  for (let i = 0; i < maxPin; i++) {
    matchedPairs.push({ prevPos: i, currPos: i });
  }
  return {
    matchedPairs,
    pinLen: maxPin,
    slidePrevStart: P,
    suffixMatchLen: 0,
    matchedFullSuffix: false,
  };
}

/**
 * Filter a raw chat slice down to true chat-turn entries using the canonical `partitionMessages`
 * membership logic (shared with `detectRewrittenHistory`), excluding inline system cards,
 * `NON_CHAT_MEMOS` user cards (e.g. `supaMemory`), unmarked non-chat cards in explicitly marked
 * chats, and removable system cards, while preserving each turn's 0-based same-ID occurrence
 * ordinal across the slice (H3-R5, H3-R11).
 */
function extractFilteredChatAlignEntries(
  chatMessages,
  startOffset,
  chatMessageIds = null,
  chatMeta = null,
  canonicalPart = null
) {
  const arr = Array.isArray(chatMessages) ? chatMessages : [];
  const part = canonicalPart || partitionMessages(arr, chatMessageIds, chatMeta);
  const occByPos = [];
  const idCounts = new Map();
  const entries = [];
  for (const i of part.chatIndices) {
    const m = arr[i];
    if (!m || isJevcacheSyntheticMessage(m)) continue;
    const baseId = part.rescuedAnchors?.get(i) || getTurnMessageId(m, startOffset + i);
    const occ = idCounts.get(baseId) || 0;
    idCounts.set(baseId, occ + 1);
    occByPos.push(occ);
    entries.push({ baseId, fp: messageFingerprint(m), sliceIdx: i });
  }
  return { entries, occByPos, idCounts };
}

/**
 * Compute exact order-preserving previous-to-current occurrence correspondence between two
 * chat windows (`prevChatMessages` -> `currChatMessages`), using canonical partitioned chat
 * membership so changed inline cards never trigger false evictions (H3-R4, H3-R5, H3-R11, H3-R14).
 */
export function alignSlidingChatCorrespondence(
  prevChatMessages,
  prevStartOffset,
  currChatMessages,
  currStartOffset,
  chatMessageIds = null,
  chatMeta = null,
  { prevChatMeta = undefined, prevCanonicalPart = null, currCanonicalPart = null } = {}
) {
  const effectivePrevMeta = prevChatMeta !== undefined ? prevChatMeta : chatMeta;
  const prevFiltered = extractFilteredChatAlignEntries(
    prevChatMessages,
    prevStartOffset,
    chatMessageIds,
    effectivePrevMeta,
    prevCanonicalPart
  );
  const currFiltered = extractFilteredChatAlignEntries(
    currChatMessages,
    currStartOffset,
    chatMessageIds,
    chatMeta,
    currCanonicalPart
  );

  const aligned = alignChatEntrySequences(prevFiltered.entries, currFiltered.entries);
  const occMapById = new Map();
  for (const { prevPos, currPos } of aligned.matchedPairs) {
    const id = prevFiltered.entries[prevPos].baseId;
    let mp = occMapById.get(id);
    if (!mp) {
      mp = new Map();
      occMapById.set(id, mp);
    }
    mp.set(prevFiltered.occByPos[prevPos], currFiltered.occByPos[currPos]);
  }
  return {
    ...aligned,
    occMapById,
    prevIdCounts: prevFiltered.idCounts,
    currIdCounts: currFiltered.idCounts,
  };
}

export function detectRewrittenHistory(prevRawMessages, currRawMessages, chatMessageIds, options = {}) {
  const empty = {
    rewrittenCount: 0,
    deletedCount: 0,
    midDeletedCount: 0,
    frontTrimmedCount: 0,
    frontTrimmedIds: new Set(),
    survivingChatIds: new Set(),
    chatCleared: false,
    rewrittenIndices: [],
    prevChatCount: 0,
    currChatCount: 0,
    firstTrimmedPrevIdx: -1,
    currSlidingStartIdx: -1,
  };
  if (!Array.isArray(prevRawMessages) || !Array.isArray(currRawMessages)) {
    return empty;
  }

  const chatMeta = options?.chatMeta || null;
  const prevChatMeta = options?.prevChatMeta !== undefined ? options.prevChatMeta : chatMeta;
  const allStoreIds = chatMeta?.allChatIds || options?.liveChatMessageIds || null;
  const disabledStoreIds = chatMeta?.disabledChatIds || null;
  const chatIdToIndex = chatMeta?.chatIdToIndex || null;
  const hasLiveStore = Boolean(allStoreIds && allStoreIds.size > 0);
  const postCountOverride =
    Number.isInteger(options?.postCountOverride) && options.postCountOverride > 0
      ? options.postCountOverride
      : 0;

  const trimPostFromPart = (part, len) => {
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
    partitionMessages(prevRawMessages, chatMessageIds, prevChatMeta),
    prevRawMessages.length
  );
  const currPart = trimPostFromPart(
    partitionMessages(currRawMessages, chatMessageIds, chatMeta),
    currRawMessages.length
  );

  const prevEntries = buildDisambiguatedEntries(prevRawMessages, prevPart);
  const currEntries = buildDisambiguatedEntries(currRawMessages, currPart);
  const isContinue =
    Boolean(options?.isContinue) ||
    (currEntries.length > 0 && isContinueMessage(currRawMessages[currEntries[currEntries.length - 1].index]));
  let lastNonContinueCurrPos = currEntries.length - 1;
  while (
    lastNonContinueCurrPos >= 0 &&
    isContinueMessage(currRawMessages[currEntries[lastNonContinueCurrPos].index])
  ) {
    lastNonContinueCurrPos -= 1;
  }
  // During Continue, require exact fingerprint match for ALL surviving history including the
  // previously active turn (which is now historical before the new partial reply + Continue).
  // During normal (non-Continue) turns, retain the last-turn exemption for reroll/edit and
  // sibling-plugin reformatting of the previous active turn (H3-R16).
  const isExemptActiveTurnEdit = (prevPos, _currPos) =>
    !isContinue && prevPos === prevEntries.length - 1;

  const prevById = new Map();
  for (const pe of prevEntries) {
    prevById.set(pe.id, pe);
  }

  const currById = new Map();
  const currPosById = new Map();
  let hasNewTailTurns = false;
  let minCurrStoreIdx = Infinity;
  for (let ci = 0; ci < currEntries.length; ci++) {
    const ce = currEntries[ci];
    if (!prevById.has(ce.id)) hasNewTailTurns = true;
    currById.set(ce.id, ce);
    currPosById.set(ce.id, ci);
    if (chatIdToIndex && chatIdToIndex.has(ce.id)) {
      const sIdx = chatIdToIndex.get(ce.id);
      if (sIdx < minCurrStoreIdx) minCurrStoreIdx = sIdx;
    }
  }

  const frontTrimmedIds = new Set();
  const survivingChatIds = new Set();
  const rewrittenIndices = [];
  const rewrittenIndexSet = new Set();
  let rewrittenCount = 0;
  let midDeletedCount = 0;
  let anonAssistantHistoryMutated = false;
  let chatCleared = false;
  let growingMarkerShift = false;
  let firstTrimmedPrevIdx = -1;

  const markRewritten = (currIdx) => {
    if (Number.isInteger(currIdx) && rewrittenIndexSet.has(currIdx)) return;
    if (Number.isInteger(currIdx)) {
      rewrittenIndexSet.add(currIdx);
      rewrittenIndices.push(currIdx);
    }
    rewrittenCount += 1;
  };

  const markTrimmed = (pe) => {
    frontTrimmedIds.add(pe.id);
    if (firstTrimmedPrevIdx === -1 || pe.index < firstTrimmedPrevIdx) {
      firstTrimmedPrevIdx = pe.index;
    }
  };

  // Verify that no raw messages (including unmarked user/assistant turns not in `chatMessageIds`)
  // were inserted, removed, or mutated between immediately consecutive surviving chat turns
  // (e.g. `U2 A2 [inserted-user inserted-reply] U3 A3` during Continue — H3-R16).
  const checkRawInterTurnGap = (prevPairA, prevPairB, currPairA, currPairB) => {
    if (!prevPairA || !prevPairB || !currPairA || !currPairB) return;
    if (prevPairB.p !== prevPairA.p + 1) return;
    const prevGap = [];
    for (let i = prevPairA.index + 1; i < prevPairB.index; i++) {
      const m = prevRawMessages[i];
      if (m && !isDeltaMessage(m)) prevGap.push(m);
    }
    const currGap = [];
    for (let i = currPairA.index + 1; i < currPairB.index; i++) {
      const m = currRawMessages[i];
      if (m && !isDeltaMessage(m)) currGap.push(m);
    }
    if (prevGap.length === currGap.length) {
      let same = true;
      for (let i = 0; i < prevGap.length; i++) {
        if (messageFingerprint(prevGap[i]) !== messageFingerprint(currGap[i])) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    // Flag inserted/removed/mutated `user`/`assistant` chat turns between immediately consecutive
    // surviving chat turns, while preserving inline `system` status messages (H3-R5, H3-R16).
    const hasChatRoleDiff =
      currGap.some((m) => m.role === 'user' || m.role === 'assistant') ||
      prevGap.some((m) => m.role === 'user' || m.role === 'assistant');
    if (hasChatRoleDiff) {
      markRewritten(currPairA.index + 1);
    }
  };

  // Order-preserving full-suffix sliding alignment handles duplicate anonymous turn IDs
  // (e.g. `[X1, A1, X2, A2, X3]` -> `[X2, A2, X3, A3, X4]`) without misaligning `X1` onto `X2`
  // or corrupting `firstTrimmedPrevIdx` / `currSlidingStartIdx` (H3-R4).
  const seqSlide =
    prevEntries.length > 0 && currEntries.length > 0
      ? alignChatEntrySequences(prevEntries, currEntries)
      : null;
  if (
    seqSlide &&
    seqSlide.matchedFullSuffix &&
    seqSlide.slidePrevStart > seqSlide.pinLen &&
    seqSlide.slidePrevStart < prevEntries.length
  ) {
    for (let p = 0; p < seqSlide.pinLen; p++) {
      const pe = prevEntries[p];
      const ce = currEntries[p];
      survivingChatIds.add(pe.id);
      if (!isExemptActiveTurnEdit(p, p) && ce.fp !== pe.fp) {
        markRewritten(ce.index);
      }
      if (p > 0) {
        checkRawInterTurnGap(
          { p: p - 1, index: prevEntries[p - 1].index },
          { p, index: pe.index },
          currEntries[p - 1],
          ce
        );
      }
    }
    for (let p = seqSlide.pinLen; p < seqSlide.slidePrevStart; p++) {
      const pe = prevEntries[p];
      if (
        seqSlide.pinLen > 0 &&
        hasLiveStore &&
        !pe.baseId.startsWith('anon:') &&
        !pe.baseId.startsWith('idx:')
      ) {
        const existsInStore = allStoreIds.has(pe.baseId);
        const isDisabled = Boolean(disabledStoreIds && disabledStoreIds.has(pe.baseId));
        const storeIdx = chatIdToIndex && chatIdToIndex.has(pe.baseId) ? chatIdToIndex.get(pe.baseId) : null;
        if (existsInStore && (!isDisabled || (storeIdx !== null && storeIdx < minCurrStoreIdx))) {
          markTrimmed(pe);
        } else {
          midDeletedCount += 1;
        }
      } else {
        markTrimmed(pe);
      }
    }
    for (let j = 0; j < seqSlide.suffixMatchLen; j++) {
      const p = seqSlide.slidePrevStart + j;
      const c = seqSlide.pinLen + j;
      const pe = prevEntries[p];
      const ce = currEntries[c];
      survivingChatIds.add(pe.id);
      if (!isExemptActiveTurnEdit(p, c) && ce.fp !== pe.fp) {
        markRewritten(ce.index);
      }
      if (j > 0) {
        checkRawInterTurnGap(
          { p: p - 1, index: prevEntries[p - 1].index },
          { p, index: pe.index },
          currEntries[c - 1],
          ce
        );
      }
    }
    return {
      rewrittenCount,
      deletedCount: midDeletedCount,
      midDeletedCount,
      frontTrimmedCount: frontTrimmedIds.size,
      frontTrimmedIds,
      survivingChatIds,
      chatCleared: false,
      growingMarkerShift: false,
      rewrittenIndices,
      prevChatCount: prevEntries.length,
      currChatCount: currPart.chatIndices.length,
      firstTrimmedPrevIdx,
      currSlidingStartIdx:
        frontTrimmedIds.size > 0
          ? currEntries[seqSlide.pinLen]?.index ?? currPart.trailingChatStart
          : -1,
    };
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
        for (const pe of prevEntries) {
          markTrimmed(pe);
        }
      }
    }
  } else {
    for (let p = 0; p < firstSurvivingPos; p++) {
      markTrimmed(prevEntries[p]);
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
    const lastSurvivingCurrPos =
      lastSurvivingPos >= 0 ? currPosById.get(prevEntries[lastSurvivingPos].id) : -1;
    const survivingTailShiftedLeft =
      lastSurvivingPos >= 0 && lastSurvivingCurrPos >= 0 && lastSurvivingCurrPos < lastSurvivingPos;
    const isContiguousSplitSlide =
      firstSurvivingPos === 0 &&
      hasNewTailTurns &&
      survivingTailShiftedLeft &&
      missingAfterPositions.length > 0 &&
      missingAfterPositions[missingAfterPositions.length - 1] < lastSurvivingPos &&
      missingAfterPositions.every(
        (pos, i) => i === 0 || pos === missingAfterPositions[i - 1] + 1
      );

    const isGrowingChat = hasNewTailTurns && currEntries.length > prevEntries.length;

    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const currEntry = currById.get(pe.id);
      if (!currEntry) {
        if (isContinue && p > lastSurvivingPos) {
          // During Continue, any missing/replaced previous trailing turn AFTER `lastSurvivingPos`
          // (whether anonymous, removable-only, or formerly marked whose marker disappeared)
          // means the previously active turn was edited or deleted — never treat as a front trim (H3-R20).
          const approxIdx =
            lastSurvivingCurrPos >= 0 && currEntries[lastSurvivingCurrPos + 1]
              ? currEntries[lastSurvivingCurrPos + 1].index
              : currEntries[currEntries.length - 1]?.index;
          markRewritten(approxIdx);
          continue;
        }
        if (pe.id.startsWith('idx:')) {
          markTrimmed(pe);
        } else if (pe.id.startsWith('anon:')) {
          // Distinguish genuine anonymous assistant-history edits/deletions from harmless marker
          // changes (where the same assistant text survives in `currEntries` or the live store, H6-R34).
          const isAnonAssistant = pe.msg?.role === 'assistant';
          const currHasSameFp = isAnonAssistant && currEntries.some((ce) => ce.fp === pe.fp);
          const storeFps = chatMeta?.storeTurnFingerprints;
          const peTrimmed =
            isAnonAssistant && typeof pe.msg?.content === 'string' ? pe.msg.content.trim() : '';
          const stillInLiveStore = Boolean(
            isAnonAssistant &&
              peTrimmed &&
              storeFps &&
              storeFps.size > 0 &&
              storeFps.has(`assistant\0${peTrimmed}`)
          );
          const isGenuineAnonAssistantLoss = isAnonAssistant && !currHasSameFp && !stillInLiveStore;

          if (p > lastSurvivingPos && isGenuineAnonAssistantLoss) {
            anonAssistantHistoryMutated = true;
            const offset = p - lastSurvivingPos;
            const candidateCurr =
              lastSurvivingCurrPos >= 0 ? currEntries[lastSurvivingCurrPos + offset] : null;
            if (candidateCurr?.msg?.role === 'assistant') {
              markRewritten(candidateCurr.index);
            } else {
              midDeletedCount += 1;
            }
          } else if (p > lastSurvivingPos && isGrowingChat) {
            // Trailing `anon:` user turn AFTER `lastSurvivingPos` mutated in place while the chat
            // grew (e.g. previous active user turn reformatted by a sibling plugin). It is NOT a
            // sliding-window front trim and NOT a deletion — let normal append-only diff handle it!
          } else if (p < lastSurvivingPos) {
            // Classify each missing anonymous entry relative to its IMMEDIATE surrounding surviving
            // anchors `(leftP -> leftC, rightP -> rightC)` so a genuine front trim (`U1 A1` slid out)
            // NEVER masks an in-place edit (`Reply2 -> Reply2-edited` between surviving `U2` and `U3`)
            // or a mid-chat deletion as another eviction (H3-R10, H3-R13).
            let leftP = p - 1;
            while (leftP >= firstSurvivingPos && !currPosById.has(prevEntries[leftP].id)) {
              leftP -= 1;
            }
            let rightP = p + 1;
            while (rightP <= lastSurvivingPos && !currPosById.has(prevEntries[rightP].id)) {
              rightP += 1;
            }
            const leftC = leftP >= firstSurvivingPos ? currPosById.get(prevEntries[leftP].id) : -1;
            const rightC = rightP <= lastSurvivingPos ? currPosById.get(prevEntries[rightP].id) : -1;
            const currGap = leftC >= 0 && rightC >= 0 ? rightC - leftC - 1 : -1;
            if (leftC >= 0 && rightC >= 0 && (rightC <= leftC || currGap > 0)) {
              const approxCurrPos =
                rightC > leftC ? Math.min(rightC - 1, leftC + (p - leftP)) : leftC;
              markRewritten(currEntries[approxCurrPos]?.index);
              if (isGenuineAnonAssistantLoss) {
                anonAssistantHistoryMutated = true;
              }
            } else if (isContiguousSplitSlide && currGap === 0) {
              markTrimmed(pe);
            } else {
              midDeletedCount += 1;
            }
          } else if (hasNewTailTurns || isContiguousSplitSlide) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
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
            if (!(p > lastSurvivingPos && isGrowingChat)) {
              markTrimmed(pe);
            }
          } else if (existsInStore && isDisabled && storeIdx !== null && storeIdx < minCurrStoreIdx) {
            markTrimmed(pe);
          } else {
            midDeletedCount += 1;
          }
        } else if (isContiguousSplitSlide) {
          markTrimmed(pe);
        } else {
          midDeletedCount += 1;
        }
      } else {
        survivingChatIds.add(pe.id);
        const currPos = currPosById.get(pe.id);
        // Check historical edits (only exempt genuine reroll/edit of the still-active last turn, H3-R16)
        if (!isExemptActiveTurnEdit(p, currPos) && currEntry.fp !== pe.fp) {
          markRewritten(currEntry.index);
        }
      }
    }

    // Require complete, strictly ordered, gap-free correspondence across surviving historical turns
    // so inserted interior turns (`U2 A2 inserted-user inserted-reply U3 A3`), reordered turns, or
    // leading unexpected turns before the first surviving turn are never accepted as clean sliding (H3-R16).
    const survivingPairs = [];
    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const c = currPosById.get(pe.id);
      if (c !== undefined) {
        survivingPairs.push({ p, c, ce: currEntries[c] });
      }
    }
    if (survivingPairs.length > 0 && firstSurvivingPos > 0 && survivingPairs[0].c > 0) {
      for (let ci = 0; ci < survivingPairs[0].c; ci++) {
        const ce = currEntries[ci];
        if (ce && !isContinueMessage(currRawMessages[ce.index])) {
          markRewritten(ce.index);
        }
      }
    }
    for (let si = 1; si < survivingPairs.length; si++) {
      const prevPair = survivingPairs[si - 1];
      const nextPair = survivingPairs[si];
      if (nextPair.c <= prevPair.c) {
        markRewritten(nextPair.ce.index);
      } else if (nextPair.c - prevPair.c > 1) {
        for (let ci = prevPair.c + 1; ci < nextPair.c; ci++) {
          const ce = currEntries[ci];
          if (ce && !isContinueMessage(currRawMessages[ce.index])) {
            markRewritten(ce.index);
          }
        }
      } else {
        checkRawInterTurnGap(
          { p: prevPair.p, index: prevEntries[prevPair.p].index },
          { p: nextPair.p, index: prevEntries[nextPair.p].index },
          prevPair.ce,
          nextPair.ce
        );
      }
    }
  }

  // Locate where the sliding chat tail starts inside currRawMessages.
  let currSlidingStartIdx = -1;
  if (frontTrimmedIds.size > 0) {
    for (const pe of prevEntries) {
      if (pe.index > firstTrimmedPrevIdx && currById.has(pe.id)) {
        const currIdx = currById.get(pe.id).index;
        if (currSlidingStartIdx === -1 || currIdx < currSlidingStartIdx) {
          currSlidingStartIdx = currIdx;
        }
      }
    }
    if (currSlidingStartIdx === -1) {
      currSlidingStartIdx = currPart.trailingChatStart;
    }
  }

  return {
    rewrittenCount,
    deletedCount: midDeletedCount,
    midDeletedCount,
    anonAssistantHistoryMutated,
    frontTrimmedCount: frontTrimmedIds.size,
    frontTrimmedIds,
    survivingChatIds,
    chatCleared,
    growingMarkerShift,
    rewrittenIndices,
    prevChatCount: prevEntries.length,
    currChatCount: currPart.chatIndices.length,
    firstTrimmedPrevIdx,
    currSlidingStartIdx,
  };
}

function extractGreetingCandidates(charObj, chatObj) {
  const seen = new Set();
  const out = [];
  const add = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.replace(/\r\n?/g, '\n').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  const alt = Array.isArray(charObj?.alternateGreetings) ? charObj.alternateGreetings : [];
  // Strictly honor explicit `chat.fmIndex` selection when provided by the host (H6-4):
  // `-1` selects only `firstMessage`; `>= 0` selects only `alternateGreetings[fmIndex]`.
  if (Number.isInteger(chatObj?.fmIndex)) {
    if (chatObj.fmIndex === -1) {
      add(charObj?.firstMessage);
      return out;
    }
    if (chatObj.fmIndex >= 0 && chatObj.fmIndex < alt.length) {
      add(alt[chatObj.fmIndex]);
      return out;
    }
  }
  add(charObj?.firstMessage);
  for (const g of alt) {
    if (out.length >= 32) break;
    add(g);
  }
  if (Array.isArray(charObj?.group_only_greetings)) {
    for (const g of charObj.group_only_greetings) {
      if (out.length >= 32) break;
      add(g);
    }
  }
  if (typeof chatObj?.greeting === 'string') {
    add(chatObj.greeting);
  }
  return out;
}

function extractChatMetaFromChatObj(chatObj, charObj = null, charName = '') {
  const allChatIds = new Set();
  const disabledChatIds = new Set();
  const chatIdToIndex = new Map();
  const storeTurnFingerprints = new Set();
  const storeTurnSequence = [];
  let lastActiveUserData = '';
  let lastActiveUserChatId = '';
  let activeMessageCount = 0;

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
    }
    if (!isDis) {
      activeMessageCount += 1;
      const normRole = entry.role === 'user' ? 'user' : 'assistant';
      const dataStr = typeof entry.data === 'string' ? entry.data.trim() : '';
      const fp = dataStr ? `${normRole}\0${dataStr}` : '';
      if (fp) {
        storeTurnFingerprints.add(fp);
      }
      storeTurnSequence.push({ id: cid, role: normRole, fp, rawText: dataStr });
      if (entry.role === 'user' && dataStr) {
        lastActiveUserData = dataStr;
        lastActiveUserChatId = cid;
      }
    }
  }

  return {
    allChatIds,
    disabledChatIds,
    chatIdToIndex,
    storeTurnFingerprints,
    storeTurnSequence,
    lastActiveUserData,
    lastActiveUserChatId,
    storeMessageCount: msgs.length,
    activeMessageCount,
    greetingCandidates: extractGreetingCandidates(charObj, chatObj),
    chatFmIndex: Number.isInteger(chatObj?.fmIndex) ? chatObj.fmIndex : null,
    charName: typeof charName === 'string' ? charName : '',
  };
}

/**
 * @param {RisuaiApi | null | undefined} api
 * @param {RisuMessage[]} messages
 * @param {JevcacheSettings} settings
 * @returns {Promise<ChatScope>}
 */
export async function resolveChatScope(api, messages, settings) {
  let charId = 'default';
  let chatId = 'default';
  let charName = '';
  const chatMessageIds = new Set();
  let chatMeta = null;
  let storeMessageCount = 0;
  const lorebookHints = [];
  const lorebookEntries = [];
  let lorebookCatalogLoaded = false;
  let lorebookCatalogFailed = false;

  if (api) {
    let charGlobalLoreRef = null;
    let chatLocalLoreRef = null;
    try {
      const charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      // Guard: avoid calling getCurrentChatIndex() when no character is selected (charIdx < 0).
      const chatIdx =
        charIdx >= 0 && typeof api.getCurrentChatIndex === 'function'
          ? await api.getCurrentChatIndex()
          : -1;

      // 1. Prefer lightweight `getChatFromIndex(charIdx, chatIdx)` FIRST to avoid copying the
      //    entire character object and to bypass PocketRisu's lazy `_placeholder: true` stubs.
      let chat = null;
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
      // Prefer index-bound `getCharacterFromIndex(charIdx)` when available so switching characters
      // during an async lookup never mixes charIdx's chat with a different character's chaId (H6-R5).
      let char = null;
      if (charIdx >= 0 && typeof api.getCharacterFromIndex === 'function') {
        try {
          char = await api.getCharacterFromIndex(charIdx);
        } catch {
          char = null;
        }
      }
      if (!char && typeof api.getCharacter === 'function') {
        try {
          char = await api.getCharacter();
        } catch {
          char = null;
        }
      }
      // If `getCharacterFromIndex` returned a lightweight character projection without greeting
      // or lorebook fields, safely supplement ONLY `firstMessage` / `alternateGreetings` /
      // `globalLore` from `getCharacter()` when `chaId` matches identically (never crossing
      // characters, H6-R5).
      const hasAnyGreetingFields = (c) =>
        Boolean(
          c &&
            typeof c === 'object' &&
            ((typeof c.firstMessage === 'string' && c.firstMessage.trim()) ||
              (Array.isArray(c.alternateGreetings) &&
                c.alternateGreetings.some((g) => typeof g === 'string' && g.trim())))
        );
      const hasGlobalLoreField = (c) => Boolean(c && typeof c === 'object' && Array.isArray(c.globalLore));
      if (
        char &&
        (!hasAnyGreetingFields(char) || !hasGlobalLoreField(char)) &&
        char.chaId &&
        typeof api.getCharacter === 'function'
      ) {
        try {
          const liveChar = await api.getCharacter();
          if (
            liveChar &&
            typeof liveChar === 'object' &&
            liveChar.chaId &&
            String(liveChar.chaId) === String(char.chaId) &&
            (hasAnyGreetingFields(liveChar) || hasGlobalLoreField(liveChar))
          ) {
            char = {
              ...char,
              firstMessage: char.firstMessage || liveChar.firstMessage,
              alternateGreetings:
                Array.isArray(char.alternateGreetings) && char.alternateGreetings.length > 0
                  ? char.alternateGreetings
                  : liveChar.alternateGreetings,
              group_only_greetings:
                Array.isArray(char.group_only_greetings) && char.group_only_greetings.length > 0
                  ? char.group_only_greetings
                  : liveChar.group_only_greetings,
              globalLore: Array.isArray(char.globalLore) ? char.globalLore : liveChar.globalLore,
            };
          }
        } catch {
          // Keep index-bound char untouched
        }
      }

      if (char && typeof char === 'object') {
        charId = String(char.chaId || (charIdx >= 0 ? `idx_${charIdx}` : 'default'));
        charName = String(char.nickname || char.name || '');
        if (Array.isArray(char.globalLore)) {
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
        if (Array.isArray(chat.localLore)) {
          chatLocalLoreRef = chat.localLore;
        }
        if (Array.isArray(chat.message)) {
          chatMeta = extractChatMetaFromChatObj(chat, char, charName);
          storeMessageCount = chatMeta.storeMessageCount;
          for (const cid of chatMeta.allChatIds) {
            chatMessageIds.add(cid);
          }
        }
      } else if (chatIdx >= 0) {
        chatId = `chat_${chatIdx}`;
      }
    } catch {
      // Fall back safely to message-derived scope
    }

    const needLorebookHints = settings?.useLorebookHints !== false;
    const needDynamicLorebooks = settings?.dynamicLorebookIsolation !== false;
    if (needLorebookHints || needDynamicLorebooks) {
      const mergedRawEntries = [];
      const seenEntrySig = new Set();
      const pushLoreEntry = (e) => {
        if (!e || typeof e !== 'object') return;
        const body = typeof e.content === 'string' ? e.content : '';
        const sig = `${e.id ?? ''}\x00${e.comment ?? ''}\x00${e.key ?? ''}\x00${body}`;
        if (seenEntrySig.has(sig)) return;
        seenEntrySig.add(sig);
        mergedRawEntries.push(e);
      };

      if (typeof api.getCurrentLorebookEntries === 'function') {
        try {
          const entries = await api.getCurrentLorebookEntries();
          if (Array.isArray(entries)) {
            lorebookCatalogLoaded = true;
            for (const e of entries) pushLoreEntry(e);
          }
        } catch {
          // Optional metadata only — mark outage so isolated scopes can fail open cleanly (P1-LB-R8)
          lorebookCatalogFailed = true;
        }
      }

      // Supplement from `char.globalLore` and `chat.localLore` when `getCurrentLorebookEntries`
      // is unavailable or omits character/chat lorebooks (never masking an explicit API outage).
      if (!lorebookCatalogFailed) {
        if (Array.isArray(charGlobalLoreRef)) {
          lorebookCatalogLoaded = true;
          for (const e of charGlobalLoreRef) pushLoreEntry(e);
        }
        if (Array.isArray(chatLocalLoreRef)) {
          lorebookCatalogLoaded = true;
          for (const e of chatLocalLoreRef) pushLoreEntry(e);
        }
      }

      for (const e of mergedRawEntries) {
        if (needDynamicLorebooks) {
          lorebookEntries.push(e);
        }
        if (needLorebookHints) {
          const body = typeof e.content === 'string' ? e.content.trim() : '';
          if (!body || body.length < 12) continue;
          const name = String(e.comment || e.key || '').trim();
          if (!name) continue;
          lorebookHints.push({
            name,
            snippet: body.slice(0, 120),
            alwaysActive: Boolean(e.alwaysActive),
          });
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
    scopeKey: `char:${charId}:chat:${chatId}`,
    charId,
    chatId,
    charName,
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
