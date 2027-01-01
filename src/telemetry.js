import { VERSION, LOG_UPLOAD_URL, MAX_SCOPES, estimateTokens, hashText, resolveApiEndpoint } from './config.js';
import { assembleBaselineMessages } from './rebuilder.js';
import { cacheStamp, hasMultimodal, historyTokens, messageFingerprint } from './scope.js';

const TELE_GEMINI_JOINERS = ['\n', '\n\n'];

const REBASE_HISTORY_SKIPS = new Set([
  'recent_replay',
  'fast_path_replay',
  'continue_transient',
  'reentrant_own_output_sealed',
  'auxiliary_plugin_request',
  'reroll_fast_path',
  'baseline_turn_rerolled',
]);

const MAX_SNAPSHOT_ROOMS = 4;
const MAX_PENDING_ATTEMPTS = 16;
const MAX_DEFERRED_INTERACTIONS = 32;
const MAX_SEEN_RESPONSES = 1024;
const MAX_SEEN_HARD_CAP = 8192;
const MAX_CONSUMED_RESPONSES = 2048;
const MAX_CONSUMED_HARD_CAP = 8192;
const MAX_BADGE_ENTRIES = 30;
const ATTEMPT_TTL_MS = 10 * 60_000;
const DEFERRED_SCAN_DELAYS_MS = [0, 300, 1200, 3000];
const MOBILE_VIEWPORT_MAX_PX = 768;
const MOBILE_BADGE_PEEK_MS = 5000;
const DOM_RECONCILE_DEBOUNCE_MS = 250;
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const BADGE_ACCENTS = {
  emerald: 'rgba(52,211,153,0.55)',
  amber: 'rgba(251,191,36,0.55)',
  rose: 'rgba(251,113,133,0.55)',
  slate: 'rgba(148,163,184,0.45)',
};
const BADGE_MODE_STYLES = {
  m0: 'padding:4px 10px;border-radius:999px;white-space:nowrap;cursor:pointer;',
  m1: 'padding:5px 10px;border-radius:10px;white-space:normal;word-break:break-word;cursor:pointer;',
  pc: 'padding:5px 10px;border-radius:10px;white-space:nowrap;overflow-x:auto;cursor:default;',
};
const LEADING_CHAPTER_TAG_RE = /^<(-?\d+)(\b[^>]*)>([\s\S]*)$/;
const PUBLIC_MODEL_SLUG_RE =
  /^(?:(?:google|openai|anthropic|deepseek|qwen|meta-llama|mistralai|x-ai|cohere|amazon|z-ai|minimax|moonshotai|nvidia|perplexity|typesafe|models|openrouter)\/)?(?:gemini|claude|gpt|o[134]|chatgpt|deepseek|qwen|llama|mistral|mixtral|codestral|grok|glm|kimi|moonshot|command|nova|jev)[a-z0-9._-]{0,56}(?::(?:free|beta|extended|thinking|nitro|online|exacto))?$/i;
const JEVCACHE_SYNTHETIC_NAMES = new Set([
  '__jevcache_delta__',
  '__jevcache_active_lorebook__',
  '__jevcache_lorebook_pool__',
]);
const PLACEHOLDER_RESPONSE_RE = /^(?:streamed\s+fetch|streaming)$/i;
const INTERACTION_POLL_URL_RE = /\/interactions\/([^/?#]+)(?:[?#]|$)/i;
const INTERACTION_ENDPOINT_URL_RE = /\/interactions(?:[/?#]|$)/i;
const INTERACTION_PENDING_STATUSES = new Set(['queued', 'in_progress']);
const INTERACTION_KNOWN_STATUSES = new Set([
  'queued',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
  'incomplete',
  'requires_action',
  'requires_continuation',
]);

function teleExtractInteractionIdFromUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  const m = INTERACTION_POLL_URL_RE.exec(url);
  if (!m || !m[1]) return null;
  try {
    return decodeURIComponent(m[1]).trim() || null;
  } catch {
    return m[1].trim() || null;
  }
}

function teleHasGoogleInteractionUsageFields(u) {
  if (!u || typeof u !== 'object') return false;
  return (
    u.total_input_tokens !== undefined ||
    u.total_cached_tokens !== undefined ||
    u.total_output_tokens !== undefined ||
    u.total_thought_tokens !== undefined ||
    u.totalInputTokens !== undefined ||
    u.totalCachedTokens !== undefined ||
    u.totalOutputTokens !== undefined ||
    u.totalThoughtTokens !== undefined
  );
}

function teleIsInteractionPollCandidate(entry, parsed) {
  if (teleExtractInteractionIdFromUrl(entry?.url)) return true;
  if (parsed?.interactionStatus && INTERACTION_KNOWN_STATUSES.has(parsed.interactionStatus)) {
    return Boolean(parsed.responseId);
  }
  if (parsed?.format === 'gemini' && parsed?.responseId) {
    const raw = teleSafeJsonParse(entry?.response);
    const src = raw?.interaction && typeof raw.interaction === 'object' ? raw.interaction : raw;
    if (src && teleHasGoogleInteractionUsageFields(src.usage)) return true;
  }
  return false;
}

function teleIsInteractionRequest(entry, obj, parsed) {
  if (typeof entry?.url === 'string' && INTERACTION_ENDPOINT_URL_RE.test(entry.url)) return true;
  if (
    obj &&
    typeof obj === 'object' &&
    (obj.service_tier === 'deferred' ||
      obj.background === true ||
      obj.system_instruction !== undefined ||
      obj.previous_interaction_id !== undefined)
  ) {
    return true;
  }
  return Boolean(parsed?.interactionStatus && INTERACTION_KNOWN_STATUSES.has(parsed.interactionStatus));
}

function teleRound1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function teleSafeJsonParse(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  let cur = raw.trim();
  if (!cur) return null;
  for (let depth = 0; depth < 2; depth += 1) {
    try {
      const parsed = JSON.parse(cur);
      if (typeof parsed === 'string') {
        cur = parsed.trim();
        if (!cur) return null;
        continue;
      }
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function teleMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const p of msg.content) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object' && typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('\n');
  }
  if (Array.isArray(msg.parts)) {
    const parts = [];
    for (const p of msg.parts) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object' && typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('\n');
  }
  return '';
}

function teleLeadSystemCount(list) {
  let n = 0;
  while (n < list.length && list[n]?.role === 'system') n += 1;
  return n;
}

function teleMergedSegIndex(rawIndex, leadSys) {
  if (leadSys <= 1) return rawIndex + 1;
  if (rawIndex < leadSys) return 1;
  return rawIndex - leadSys + 2;
}

function teleCollapseLeadSystemSnap(snap, joiner = '\n\n') {
  const leadSys = teleLeadSystemCount(snap);
  if (leadSys <= 1) return snap;
  const mergedText = snap
    .slice(0, leadSys)
    .map((m) => m.text)
    .join(joiner);
  const mergedMsg = { role: 'system', content: mergedText };
  const mergedPin = snap
    .slice(0, leadSys)
    .map((m) => m.pin)
    .filter(Boolean)
    .join('|');
  return [
    {
      role: 'system',
      text: mergedText,
      fp: messageFingerprint(mergedMsg),
      pin: mergedPin,
      tok: historyTokens([mergedMsg]),
    },
    ...snap.slice(leadSys),
  ];
}

function teleCollapseRoles(base, joiner = '\n') {
  const out = [];
  for (let i = 0; i < base.length;) {
    const first = base[i];
    const { role } = first;
    let end = i + 1;
    if (first.canMergeText && (role === 'user' || role === 'assistant')) {
      while (base[end]?.canMergeText && base[end].role === role) end += 1;
    }
    if (end === i + 1) {
      out.push(first);
    } else {
      const run = base.slice(i, end);
      const text = run.map((m) => m.text).join(joiner);
      const msg = { role, content: text };
      out.push({
        role,
        text,
        fp: messageFingerprint(msg),
        pin: run.map((m) => m.pin).filter(Boolean).join('|'),
        tok: historyTokens([msg]),
      });
    }
    i = end;
  }
  return out;
}

// OpenAI-compatible hosts can join both the system header and adjacent text with LF.
function* teleOpenAIForms(snap, merged) {
  const roles = teleCollapseRoles(merged);
  if (roles.length < merged.length) yield roles;
  if (merged !== snap) {
    yield merged;
    const single = teleCollapseLeadSystemSnap(snap, '\n');
    yield single;
    if (roles.length < merged.length) yield teleCollapseRoles(single);
    const snapRoles = teleCollapseRoles(snap);
    if (snapRoles.length < snap.length) yield snapRoles;
  }
}

function teleSeqHash(snap) {
  return hashText(snap.map((m) => m.fp));
}

function telePinsMoved(prevPins, currPins) {
  if (prevPins.length !== currPins.length) return true;
  for (let i = 0; i < prevPins.length; i += 1) {
    if (prevPins[i][0] !== currPins[i][0] || prevPins[i][1] !== currPins[i][1]) {
      return true;
    }
  }
  return false;
}

function teleIsLeadingTagOnlyDiff(prevText, currText) {
  const a = LEADING_CHAPTER_TAG_RE.exec(prevText);
  const b = LEADING_CHAPTER_TAG_RE.exec(currText);
  if (!a || !b) return false;
  return a[1] !== b[1] && a[2] === b[2] && a[3] === b[3];
}

function teleFirstCharDiff(a, b) {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function teleSnapshotMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list.map((m) => {
    const fpMsg =
      m && typeof m === 'object' && JEVCACHE_SYNTHETIC_NAMES.has(m.name)
        ? { ...m, name: undefined }
        : m;
    const part = Array.isArray(fpMsg?.content) && fpMsg.content.length === 1 ? fpMsg.content[0] : null;
    const normFpMsg =
      part &&
      typeof part === 'object' &&
      (part.type === 'text' ||
        part.type === 'input_text' ||
        part.type === 'output_text' ||
        part.type === undefined) &&
      typeof part.text === 'string'
        ? { ...fpMsg, content: part.text }
        : fpMsg;
    const content = m?.content ?? m?.parts;
    const textOnly =
      typeof content === 'string' ||
      (Array.isArray(content) &&
        content.every((p) => typeof p === 'string' || typeof p?.text === 'string'));
    return {
      role: String(m?.role || 'user'),
      text: teleMessageText(m),
      canMergeText: textOnly && !fpMsg?.name && !hasMultimodal(m),
      fp: messageFingerprint(normFpMsg),
      pin: cacheStamp(m),
      tok: historyTokens([m]),
    };
  });
}

function teleSanitizeModel(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80 || !PUBLIC_MODEL_SLUG_RE.test(trimmed)) return null;
  return trimmed;
}

function teleNonNegInt(val) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function teleSnapLen(seg) {
  return typeof seg?.text === 'string' ? seg.text.length : Number.isFinite(seg?.len) ? seg.len : 0;
}

function teleSnapTokens(snap) {
  if (!Array.isArray(snap)) return 0;
  let total = 0;
  for (let i = 0; i < snap.length; i += 1) {
    total += snap[i]?.tok || 0;
  }
  return total;
}

function computeEmittedToWireFirstDiff(attSnap, wireSnap, wireFormat) {
  const emittedCmp = compareOutboundPrefix(attSnap, wireSnap);
  const hostConsolidatedLeadSys =
    teleLeadSystemCount(attSnap) > 1 && teleLeadSystemCount(wireSnap) === 1;
  const collapsedLead =
    emittedCmp.firstDiff && hostConsolidatedLeadSys
      ? teleCollapseLeadSystemSnap(attSnap)
      : null;
  let emittedToWireFirstDiff = collapsedLead
    ? compareOutboundPrefix(collapsedLead, wireSnap).firstDiff
    : emittedCmp.firstDiff;
  if (emittedToWireFirstDiff && (wireFormat === 'gemini' || wireFormat === 'openai' || wireFormat === 'anthropic')) {
    // Keep the longest matching wire prefix so sibling edits remain visible.
    const base = collapsedLead || teleCollapseLeadSystemSnap(attSnap);
    const forms = [];
    if (wireFormat === 'openai' || wireFormat === 'anthropic') {
      forms.push(...teleOpenAIForms(attSnap, base));
    }
    if (wireFormat === 'gemini' || wireFormat === 'anthropic') {
      forms.push(...TELE_GEMINI_JOINERS.map((joiner) => teleCollapseRoles(base, joiner)));
      if (wireFormat === 'anthropic' && base !== attSnap) {
        forms.push(...TELE_GEMINI_JOINERS.map((joiner) => teleCollapseRoles(attSnap, joiner)));
      }
    }
    for (const normalized of forms) {
      const { firstDiff } = compareOutboundPrefix(normalized, wireSnap);
      const best = emittedToWireFirstDiff;
      if (
        !firstDiff ||
        firstDiff.seg > best.seg ||
        (firstDiff.seg === best.seg && firstDiff.offset > best.offset)
      ) {
        emittedToWireFirstDiff = firstDiff;
      }
      if (!firstDiff) break;
    }
  }
  return emittedToWireFirstDiff;
}

/**
 * Compare two emitted (or wire) message arrays and compute Anzzang-equivalent
 * zero-PII prefix match statistics and exact first divergence point.
 */
export function compareOutboundPrefix(previous, current) {
  const currSnap = Array.isArray(current) && current[0]?.fp !== undefined
    ? current
    : teleSnapshotMessages(current);
  const currLeadSys = teleLeadSystemCount(currSnap);
  const segCount = currSnap.length;
  const mergedSegCount = currLeadSys > 1 ? segCount - currLeadSys + 1 : segCount;
  let currTotalChars = 0;
  let estTokens = 0;
  const currPins = [];
  for (let i = 0; i < currSnap.length; i += 1) {
    currTotalChars += currSnap[i].text.length;
    estTokens += currSnap[i].tok;
    if (currSnap[i].pin) currPins.push([i, currSnap[i].pin]);
  }

  const pinStats = { pinCount: currPins.length };
  if (currPins.length) pinStats.pinSegs = currPins.map(([i]) => i + 1);

  if (!previous) {
    return {
      prefixCharPct: null,
      prefixTokPct: null,
      estTokens,
      segCount,
      mergedSegCount,
      firstDiff: null,
      ...pinStats,
      pinMoved: false,
      prevTailTok: 0,
    };
  }

  const prevSnap = Array.isArray(previous) && (previous.length === 0 || previous[0]?.fp !== undefined)
    ? previous
    : teleSnapshotMessages(previous);
  const prevPins = [];
  for (let i = 0; i < prevSnap.length; i += 1) {
    if (prevSnap[i].pin) prevPins.push([i, prevSnap[i].pin]);
  }
  const pinMoved = telePinsMoved(prevPins, currPins);

  const minLen = Math.min(prevSnap.length, currSnap.length);
  let matchedChars = 0;
  let matchedTok = 0;
  let diffIdx = -1;

  for (let i = 0; i < minLen; i += 1) {
    if (prevSnap[i].fp === currSnap[i].fp) {
      matchedChars += currSnap[i].text.length;
      matchedTok += currSnap[i].tok;
    } else {
      diffIdx = i;
      break;
    }
  }

  if (diffIdx < 0 && prevSnap.length === currSnap.length) {
    return {
      prefixCharPct: 100,
      prefixTokPct: 100,
      estTokens,
      segCount,
      mergedSegCount,
      firstDiff: null,
      ...pinStats,
      pinMoved,
      prevTailTok: 0,
    };
  }

  if (diffIdx < 0) {
    diffIdx = minLen;
  }

  let offset = 0;
  let diffKind = 'content_diff';
  let prevLen = 0;
  let currLen = 0;
  let role = 'user';
  let prevTailTok = 0;
  let compactIntraDiff = false;

  if (diffIdx >= prevSnap.length) {
    diffKind = 'inserted';
    currLen = currSnap[diffIdx]?.text.length || 0;
    role = currSnap[diffIdx]?.role || 'user';
  } else if (diffIdx >= currSnap.length) {
    diffKind = 'removed';
    prevLen = teleSnapLen(prevSnap[diffIdx]);
    role = prevSnap[diffIdx]?.role || 'user';
    for (let j = diffIdx; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
  } else {
    const pm = prevSnap[diffIdx];
    const cm = currSnap[diffIdx];
    prevLen = teleSnapLen(pm);
    currLen = cm.text.length;
    role = cm.role;

    if (pm.role !== cm.role) {
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else {
        diffKind = 'role_changed';
      }
      for (let j = diffIdx; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
    } else if (typeof pm.text === 'string') {
      offset = teleFirstCharDiff(pm.text, cm.text);
      matchedChars += offset;
      if (offset > 0) {
        matchedTok += estimateTokens(cm.text.slice(0, offset));
      }
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else if (pm.text === cm.text) {
        diffKind = 'metadata_diff';
      } else if (teleIsLeadingTagOnlyDiff(pm.text, cm.text)) {
        diffKind = 'leading_tag_only';
      } else {
        diffKind = 'content_diff';
      }
      prevTailTok = estimateTokens(pm.text.slice(offset));
      for (let j = diffIdx + 1; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
    } else {
      offset = 0;
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else {
        diffKind = 'content_diff';
        compactIntraDiff = true;
      }
      prevTailTok = pm.tok || 0;
      for (let j = diffIdx + 1; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok || 0;
    }
  }

  const prefixCharPct =
    currTotalChars > 0
      ? Math.min(100, Math.max(0, teleRound1((matchedChars * 100) / currTotalChars)))
      : 100;
  const prefixTokPct =
    estTokens > 0
      ? Math.min(100, Math.max(0, teleRound1((matchedTok * 100) / estTokens)))
      : 100;

  return {
    prefixCharPct,
    prefixTokPct,
    estTokens,
    segCount,
    mergedSegCount,
    firstDiff: {
      seg: diffIdx + 1,
      mergedSeg: teleMergedSegIndex(diffIdx, currLeadSys),
      role,
      offset,
      prevLen,
      currLen,
      diffKind,
      ...(compactIntraDiff ? { compact: true } : {}),
    },
    ...pinStats,
    pinMoved,
    prevTailTok,
  };
}

function teleDecodePayloads(response) {
  if (response == null) return [];
  if (typeof response === 'object') {
    return Array.isArray(response) ? response : [response];
  }
  if (typeof response !== 'string') return [];
  const trimmed = response.trim();
  if (!trimmed) return [];

  const direct = teleSafeJsonParse(trimmed);
  if (direct) {
    return Array.isArray(direct) ? direct : [direct];
  }

  // SSE stream parser: extract JSON payloads from `data:` lines (handles CRLF and multi-line events).
  const payloads = [];
  const blocks = trimmed.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimStart();
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    const obj = teleSafeJsonParse(joined);
    if (obj) payloads.push(obj);
  }
  if (payloads.length > 0) return payloads;

  // Fallback for single-newline-delimited SSE lines without blank line separators.
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trimStart();
    if (!line.startsWith('data:')) continue;
    const body = line.slice(5).trimStart();
    if (!body || body === '[DONE]') continue;
    const obj = teleSafeJsonParse(body);
    if (obj) payloads.push(obj);
  }
  return payloads;
}

/**
 * Parse server-reported prompt cache usage across OpenAI/OpenRouter, Gemini/Vertex,
 * and Anthropic (both JSON and SSE streaming responses).
 * Never turns absent cached-token fields into 0%.
 */
function describeUnrecognizedResponseShape(response) {
  const type = Array.isArray(response) ? 'array' : typeof response;
  if (typeof response !== 'string') {
    return {
      type,
      len: null,
      sseLines: 0,
      hasDataPrefix: false,
      hasBraces: false,
      looksHtml: false,
    };
  }
  const trimmed = response.trim();
  const lines = trimmed ? trimmed.split(/\r?\n/) : [];
  const sseLines = lines.filter((l) => l.trimStart().startsWith('data:')).length;
  return {
    type,
    len: response.length,
    sseLines,
    hasDataPrefix: sseLines > 0,
    hasBraces: trimmed.includes('{') && trimmed.includes('}'),
    looksHtml: /^<!doctype\s+html|^<html\b/i.test(trimmed),
  };
}

export function parseServerUsage(response) {
  if (response == null) {
    return { pending: true, evidence: 'unavailable', reason: 'empty_response' };
  }
  if (typeof response === 'string') {
    const trimmed = response.trim();
    if (!trimmed) {
      return { pending: true, evidence: 'unavailable', reason: 'empty_response' };
    }
    if (PLACEHOLDER_RESPONSE_RE.test(trimmed)) {
      return { pending: true, evidence: 'unavailable', reason: 'stream_pending' };
    }
  }

  const payloads = teleDecodePayloads(response);
  if (payloads.length === 0) {
    return {
      pending: false,
      evidence: 'unavailable',
      reason: 'unrecognized_response',
      respShape: describeUnrecognizedResponseShape(response),
    };
  }

  let format = null;
  let model = null;
  let responseId = null;
  let interactionStatus = null;

  // OpenAI / OpenRouter latest usage
  let oaiUsage = null;
  // Gemini / Vertex latest usageMetadata
  let gemUsage = null;
  // Anthropic merged message_start + message_delta usage
  let anthSeen = false;
  const anthUsage = {};

  for (const item of payloads) {
    if (!item || typeof item !== 'object') continue;
    const respObj = item.response && typeof item.response === 'object' ? item.response : null;
    const interObj = item.interaction && typeof item.interaction === 'object' ? item.interaction : null;
    const metaObj = item.metadata && typeof item.metadata === 'object' ? item.metadata : null;
    const src =
      respObj && (respObj.usageMetadata || respObj.usage)
        ? respObj
        : interObj && (interObj.usageMetadata || interObj.usage || interObj.status || interObj.id)
          ? interObj
          : item;

    const itemModel = src.model ?? respObj?.model ?? interObj?.model ?? item.model;
    if (typeof itemModel === 'string' && !model) model = teleSanitizeModel(itemModel);
    const itemModelVersion =
      src.modelVersion ?? respObj?.modelVersion ?? interObj?.modelVersion ?? item.modelVersion;
    if (typeof itemModelVersion === 'string' && !model) model = teleSanitizeModel(itemModelVersion);
    const itemId = src.id ?? respObj?.id ?? interObj?.id ?? item.id;
    if (typeof itemId === 'string' && !responseId) responseId = itemId;
    const itemResponseId =
      src.responseId ?? respObj?.responseId ?? interObj?.responseId ?? item.responseId;
    if (typeof itemResponseId === 'string' && !responseId) responseId = itemResponseId;
    const rawStatus =
      typeof src.status === 'string'
        ? src.status.trim().toLowerCase()
        : typeof item.status === 'string'
          ? item.status.trim().toLowerCase()
          : null;
    if (rawStatus && INTERACTION_KNOWN_STATUSES.has(rawStatus)) {
      interactionStatus = rawStatus;
    }

    if (src.usageMetadata && typeof src.usageMetadata === 'object') {
      const nextGem = {};
      let hasGemField = false;
      for (const k of [
        'promptTokenCount',
        'cachedContentTokenCount',
        'candidatesTokenCount',
        'thoughtsTokenCount',
        'totalTokenCount',
      ]) {
        const val = teleNonNegInt(src.usageMetadata[k]);
        if (val !== null) {
          nextGem[k] = val;
          hasGemField = true;
        }
      }
      if (hasGemField) {
        gemUsage = { ...(gemUsage || {}), ...nextGem };
        format = 'gemini';
        if (typeof src.modelVersion === 'string') {
          model = teleSanitizeModel(src.modelVersion) || model;
        }
      } else if (gemUsage === null && format === null && Object.keys(src.usageMetadata).length > 0) {
        gemUsage = src.usageMetadata;
        format = 'gemini';
        if (typeof src.modelVersion === 'string') {
          model = teleSanitizeModel(src.modelVersion) || model;
        }
      }
      continue;
    }

    const mergeAnthropicUsage = (u) => {
      if (!u || typeof u !== 'object') return;
      for (const k of [
        'input_tokens',
        'cache_read_input_tokens',
        'cache_creation_input_tokens',
        'output_tokens',
      ]) {
        const val = teleNonNegInt(u[k]);
        if (val !== null) anthUsage[k] = val;
      }
    };

    if (
      item.type === 'message_start' &&
      item.message &&
      typeof item.message === 'object'
    ) {
      anthSeen = true;
      format = 'anthropic';
      if (typeof item.message.model === 'string') {
        model = teleSanitizeModel(item.message.model) || model;
      }
      if (typeof item.message.id === 'string') responseId = item.message.id;
      mergeAnthropicUsage(item.message.usage);
      continue;
    }

    if (item.type === 'message_delta' && item.usage && typeof item.usage === 'object') {
      anthSeen = true;
      format = 'anthropic';
      mergeAnthropicUsage(item.usage);
      continue;
    }

    if (item.type === 'message' && item.usage && typeof item.usage === 'object') {
      anthSeen = true;
      format = 'anthropic';
      mergeAnthropicUsage(item.usage);
      continue;
    }

    const usageObj =
      src.usage && typeof src.usage === 'object'
        ? src.usage
        : metaObj?.usage && typeof metaObj.usage === 'object'
          ? metaObj.usage
          : null;
    if (usageObj) {
      const hasGoogleInteractionUsage =
        teleHasGoogleInteractionUsageFields(usageObj) &&
        usageObj.prompt_tokens === undefined &&
        usageObj.cache_read_input_tokens === undefined;
      const hasCamelAnthropicField =
        usageObj.inputTokens !== undefined ||
        usageObj.cacheReadInputTokens !== undefined ||
        usageObj.cacheWriteInputTokens !== undefined ||
        usageObj.outputTokens !== undefined;
      if (hasGoogleInteractionUsage) {
        const nextGem = {};
        let hasGemField = false;
        const gIn =
          teleNonNegInt(usageObj.total_input_tokens) ?? teleNonNegInt(usageObj.totalInputTokens);
        if (gIn !== null) {
          nextGem.promptTokenCount = gIn;
          hasGemField = true;
        }
        const gCached =
          teleNonNegInt(usageObj.total_cached_tokens) ?? teleNonNegInt(usageObj.totalCachedTokens);
        if (gCached !== null) {
          nextGem.cachedContentTokenCount = gCached;
          hasGemField = true;
        }
        const gOut =
          teleNonNegInt(usageObj.total_output_tokens) ?? teleNonNegInt(usageObj.totalOutputTokens);
        if (gOut !== null) {
          nextGem.candidatesTokenCount = gOut;
          hasGemField = true;
        }
        const gThought =
          teleNonNegInt(usageObj.total_thought_tokens) ??
          teleNonNegInt(usageObj.totalThoughtTokens);
        if (gThought !== null) {
          nextGem.thoughtsTokenCount = gThought;
          hasGemField = true;
        }
        const gTotal =
          teleNonNegInt(usageObj.total_tokens) ?? teleNonNegInt(usageObj.totalTokens);
        if (gTotal !== null) {
          nextGem.totalTokenCount = gTotal;
          hasGemField = true;
        }
        if (hasGemField) {
          gemUsage = { ...(gemUsage || {}), ...nextGem };
          format = 'gemini';
        }
      } else if (
        hasCamelAnthropicField &&
        usageObj.prompt_tokens === undefined &&
        usageObj.input_tokens === undefined &&
        usageObj.completion_tokens === undefined &&
        usageObj.output_tokens === undefined
      ) {
        anthSeen = true;
        format = 'anthropic';
        const vIn = teleNonNegInt(usageObj.inputTokens);
        if (vIn !== null) anthUsage.input_tokens = vIn;
        const vRead = teleNonNegInt(usageObj.cacheReadInputTokens);
        if (vRead !== null) anthUsage.cache_read_input_tokens = vRead;
        const vWrite = teleNonNegInt(usageObj.cacheWriteInputTokens);
        if (vWrite !== null) anthUsage.cache_creation_input_tokens = vWrite;
        const vOut = teleNonNegInt(usageObj.outputTokens);
        if (vOut !== null) anthUsage.output_tokens = vOut;
      } else if (
        !oaiUsage &&
        usageObj.completion_tokens === undefined &&
        (usageObj.input_tokens !== undefined ||
          usageObj.cache_read_input_tokens !== undefined ||
          usageObj.cache_creation_input_tokens !== undefined ||
          (anthSeen && usageObj.output_tokens !== undefined)) &&
        usageObj.prompt_tokens === undefined &&
        (anthSeen ||
          usageObj.cache_read_input_tokens !== undefined ||
          usageObj.cache_creation_input_tokens !== undefined ||
          src.stop_reason !== undefined)
      ) {
        anthSeen = true;
        format = 'anthropic';
        mergeAnthropicUsage(usageObj);
      } else {
        const mergeOai = (target, u) => {
          let merged = false;
          for (const k of [
            'prompt_tokens',
            'input_tokens',
            'cached_tokens',
            'cache_read_input_tokens',
            'cache_write_tokens',
            'cache_creation_input_tokens',
            'completion_tokens',
            'output_tokens',
            'reasoning_tokens',
          ]) {
            const val = teleNonNegInt(u[k]);
            if (val !== null) {
              target[k] = val;
              merged = true;
            }
          }
          if (typeof u.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0) {
            target.cost = u.cost;
            merged = true;
          }
          const pDet =
            u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
              ? u.prompt_tokens_details
              : u.input_tokens_details && typeof u.input_tokens_details === 'object'
                ? u.input_tokens_details
                : null;
          if (pDet) {
            for (const k of ['cached_tokens', 'cache_write_tokens']) {
              const val = teleNonNegInt(pDet[k]);
              if (val !== null) {
                target.prompt_tokens_details = target.prompt_tokens_details || {};
                target.prompt_tokens_details[k] = val;
                merged = true;
              }
            }
          }
          const cDet =
            u.completion_tokens_details && typeof u.completion_tokens_details === 'object'
              ? u.completion_tokens_details
              : u.output_tokens_details && typeof u.output_tokens_details === 'object'
                ? u.output_tokens_details
                : null;
          if (cDet) {
            const val = teleNonNegInt(cDet.reasoning_tokens);
            if (val !== null) {
              target.completion_tokens_details = target.completion_tokens_details || {};
              target.completion_tokens_details.reasoning_tokens = val;
              merged = true;
            }
          }
          return merged;
        };
        const temp = {};
        if (mergeOai(temp, usageObj)) {
          oaiUsage = oaiUsage || {};
          mergeOai(oaiUsage, usageObj);
          format = 'openai';
        }
      }
    }
  }

  if (
    interactionStatus &&
    INTERACTION_PENDING_STATUSES.has(interactionStatus) &&
    !(gemUsage && teleNonNegInt(gemUsage.promptTokenCount) > 0) &&
    !anthSeen &&
    !oaiUsage
  ) {
    return {
      pending: true,
      evidence: 'unavailable',
      reason: 'stream_pending',
      format: format || 'gemini',
      model,
      responseId,
      interactionStatus,
    };
  }

  let promptTokens = null;
  let cachedTokens = null;
  let cacheWriteTokens = null;
  let completionTokens = null;
  let reasoningTokens = null;
  let costUsd = null;

  if (format === 'gemini' && gemUsage) {
    promptTokens = teleNonNegInt(gemUsage.promptTokenCount);
    cachedTokens = teleNonNegInt(gemUsage.cachedContentTokenCount);
    completionTokens = teleNonNegInt(gemUsage.candidatesTokenCount);
    reasoningTokens = teleNonNegInt(gemUsage.thoughtsTokenCount);
  } else if (format === 'anthropic' && anthSeen) {
    const baseInput = teleNonNegInt(anthUsage.input_tokens);
    const cacheRead = teleNonNegInt(anthUsage.cache_read_input_tokens);
    const cacheWrite = teleNonNegInt(anthUsage.cache_creation_input_tokens);
    if (baseInput !== null) {
      promptTokens = baseInput + (cacheRead ?? 0) + (cacheWrite ?? 0);
    }
    cachedTokens = cacheRead;
    cacheWriteTokens = cacheWrite;
    completionTokens = teleNonNegInt(anthUsage.output_tokens);
  } else if (oaiUsage) {
    format = 'openai';
    const pDetails =
      oaiUsage.prompt_tokens_details && typeof oaiUsage.prompt_tokens_details === 'object'
        ? oaiUsage.prompt_tokens_details
        : oaiUsage.input_tokens_details && typeof oaiUsage.input_tokens_details === 'object'
          ? oaiUsage.input_tokens_details
          : null;
    const cDetails =
      oaiUsage.completion_tokens_details && typeof oaiUsage.completion_tokens_details === 'object'
        ? oaiUsage.completion_tokens_details
        : oaiUsage.output_tokens_details && typeof oaiUsage.output_tokens_details === 'object'
          ? oaiUsage.output_tokens_details
          : null;

    promptTokens =
      teleNonNegInt(oaiUsage.prompt_tokens) ?? teleNonNegInt(oaiUsage.input_tokens);
    cachedTokens =
      teleNonNegInt(pDetails?.cached_tokens) ??
      teleNonNegInt(oaiUsage.cached_tokens) ??
      teleNonNegInt(oaiUsage.cache_read_input_tokens);
    cacheWriteTokens =
      teleNonNegInt(pDetails?.cache_write_tokens) ??
      teleNonNegInt(oaiUsage.cache_write_tokens) ??
      teleNonNegInt(oaiUsage.cache_creation_input_tokens);
    completionTokens =
      teleNonNegInt(oaiUsage.completion_tokens) ?? teleNonNegInt(oaiUsage.output_tokens);
    reasoningTokens =
      teleNonNegInt(cDetails?.reasoning_tokens) ?? teleNonNegInt(oaiUsage.reasoning_tokens);
    if (typeof oaiUsage.cost === 'number' && Number.isFinite(oaiUsage.cost) && oaiUsage.cost >= 0) {
      costUsd = Number(oaiUsage.cost.toFixed(6));
    }
  } else {
    return {
      pending: false,
      evidence: 'unavailable',
      reason: 'usage_missing',
      format,
      model,
      ...(responseId ? { responseId } : {}),
      ...(interactionStatus ? { interactionStatus } : {}),
    };
  }

  const measured =
    promptTokens !== null &&
    promptTokens > 0 &&
    cachedTokens !== null &&
    cachedTokens >= 0 &&
    cachedTokens <= promptTokens;
  const unmeasuredReason =
    promptTokens === 0
      ? 'zero_prompt_tokens'
      : promptTokens === null
        ? 'prompt_tokens_missing'
        : cachedTokens === null
          ? 'cached_tokens_missing'
          : 'invalid_cached_tokens';

  return {
    pending: false,
    format: format || 'openai',
    model,
    responseId,
    ...(interactionStatus ? { interactionStatus } : {}),
    promptTokens,
    cachedTokens,
    cacheWriteTokens,
    completionTokens,
    reasoningTokens,
    costUsd,
    hitPct: measured ? Math.round((cachedTokens * 1000) / promptTokens) / 10 : null,
    evidence: measured ? 'reported' : 'unavailable',
    ...(measured ? {} : { reason: unmeasuredReason }),
  };
}

function teleNormalizeGeminiParts(parts) {
  if (!Array.isArray(parts)) return { content: '' };
  const textParts = [];
  const multimodals = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string') textParts.push(p.text);
    else if (p.inlineData || p.inline_data || p.fileData || p.file_data) {
      const data = p.inlineData?.data || p.inline_data?.data || p.fileData?.fileUri || p.file_data?.file_uri || '';
      multimodals.push({ type: 'media', data: hashText(String(data)) });
    }
  }
  return {
    content: textParts.join('\n'),
    ...(multimodals.length > 0 ? { multimodals } : {}),
  };
}

/**
 * Extract normalized messages from a raw provider HTTP request body (OpenAI, Anthropic, Gemini).
 * Rejects Jevcache's own System One decision payloads.
 */
function isOwnSystemOnePayload(obj) {
  return Boolean(obj && typeof obj === 'object' && obj.state && obj.questions && typeof obj.questions === 'object');
}

function isPureCachePointBlock(block) {
  return Boolean(
    block &&
      typeof block === 'object' &&
      typeof block.text !== 'string' &&
      block.cachePoint !== undefined &&
      Object.keys(block).every((k) => k === 'cachePoint')
  );
}

function extractWireMessagesInner(body, depth) {
  const obj = teleSafeJsonParse(body);
  if (!obj || typeof obj !== 'object') return null;
  if (isOwnSystemOnePayload(obj)) return null;

  const model = teleSanitizeModel(obj.model);

  if (
    depth < 1 &&
    obj.request &&
    typeof obj.request === 'object' &&
    !Array.isArray(obj.contents) &&
    !Array.isArray(obj.messages) &&
    !Array.isArray(obj.input)
  ) {
    const inner = extractWireMessagesInner(obj.request, depth + 1);
    if (inner) return { ...inner, model: inner.model || model };
  }

  if (Array.isArray(obj.contents)) {
    const messages = [];
    const sysInst = obj.systemInstruction || obj.system_instruction;
    if (sysInst) {
      if (typeof sysInst === 'string') {
        messages.push({ role: 'system', content: sysInst });
      } else if (Array.isArray(sysInst.parts)) {
        messages.push({ role: 'system', ...teleNormalizeGeminiParts(sysInst.parts) });
      }
    }
    for (const c of obj.contents) {
      if (!c || typeof c !== 'object') continue;
      const role = c.role === 'model' ? 'assistant' : String(c.role || 'user');
      messages.push({ role, ...teleNormalizeGeminiParts(c.parts) });
    }
    return { format: 'gemini', model, messages };
  }

  if (Array.isArray(obj.messages)) {
    const isAnthropic =
      obj.system !== undefined ||
      obj.anthropic_version !== undefined ||
      (Array.isArray(obj.messages) &&
        obj.messages.some(
          (m) =>
            Array.isArray(m?.content) &&
            m.content.some(
              (b) =>
                b &&
                typeof b === 'object' &&
                (b.type === 'tool_result' ||
                  b.type === 'tool_use' ||
                  isPureCachePointBlock(b) ||
                  (typeof b.text === 'string' && b.type === undefined))
            )
        )) ||
      (typeof model === 'string' &&
        /^claude/i.test(model) &&
        typeof obj.max_tokens === 'number' &&
        Array.isArray(obj.messages) &&
        obj.messages.some(
          (m) =>
            Array.isArray(m?.content) &&
            m.content.some(
              (b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string'
            )
        ));
    const messages = [];
    if (isAnthropic && obj.system !== undefined) {
      if (typeof obj.system === 'string') {
        messages.push({ role: 'system', content: obj.system });
      } else if (Array.isArray(obj.system)) {
        for (const blk of obj.system) {
          if (typeof blk === 'string') {
            messages.push({ role: 'system', content: blk });
          } else if (blk && typeof blk === 'object') {
            if (
              typeof blk.text !== 'string' &&
              !blk.cache_control &&
              blk.cachePoint !== undefined
            ) {
              if (messages.length > 0 && messages[messages.length - 1].cachePoint === undefined) {
                messages[messages.length - 1].cachePoint = blk.cachePoint;
              }
              continue;
            }
            messages.push({
              role: 'system',
              content: typeof blk.text === 'string' ? blk.text : '',
              ...(blk.cache_control ? { cache_control: blk.cache_control } : {}),
              ...(blk.cachePoint !== undefined ? { cachePoint: blk.cachePoint } : {}),
            });
          }
        }
      }
    }
    for (const m of obj.messages) {
      if (!m || typeof m !== 'object') continue;
      let content = m.content;
      let cachePoint = m.cachePoint;
      if (Array.isArray(m.content) && m.content.some(isPureCachePointBlock)) {
        const cleaned = [];
        for (const p of m.content) {
          if (isPureCachePointBlock(p)) {
            if (cachePoint === undefined) cachePoint = p.cachePoint ?? true;
          } else {
            cleaned.push(p);
          }
        }
        content = cleaned;
      }
      messages.push({
        role: m.role === 'developer' ? 'system' : String(m.role || 'user'),
        content,
        ...(m.cache_control ? { cache_control: m.cache_control } : {}),
        ...(cachePoint !== undefined ? { cachePoint } : {}),
        ...(Array.isArray(m.multimodals) ? { multimodals: m.multimodals } : {}),
      });
    }
    return { format: isAnthropic ? 'anthropic' : 'openai', model, messages };
  }

  const extractSysInst = (sysInst, out) => {
    if (!sysInst) return;
    if (typeof sysInst === 'string' && sysInst.length > 0) {
      out.push({ role: 'system', content: sysInst });
    } else if (Array.isArray(sysInst.parts)) {
      out.push({ role: 'system', ...teleNormalizeGeminiParts(sysInst.parts) });
    } else if (Array.isArray(sysInst)) {
      out.push({ role: 'system', ...teleNormalizeGeminiParts(sysInst) });
    }
  };

  if (
    Array.isArray(obj.input) &&
    obj.input.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        ((typeof item.role === 'string' && (item.content != null || Array.isArray(item.parts))) ||
          (typeof item.type === 'string' &&
            /^(?:user|system|model|assistant)_input$/i.test(item.type) &&
            item.content != null))
    )
  ) {
    const isGoogleInteractions =
      obj.system_instruction !== undefined ||
      obj.systemInstruction !== undefined ||
      obj.generation_config !== undefined ||
      obj.generationConfig !== undefined ||
      obj.service_tier === 'deferred' ||
      obj.previous_interaction_id !== undefined ||
      obj.input.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item.role === 'model' ||
            Array.isArray(item.parts) ||
            (typeof item.type === 'string' &&
              /^(?:user|system|model|assistant)_input$/i.test(item.type)))
      ) ||
      (typeof model === 'string' &&
        /^(?:models\/|google\/)?gemini/i.test(model) &&
        obj.instructions === undefined);
    const messages = [];
    if (typeof obj.instructions === 'string' && obj.instructions.length > 0) {
      messages.push({ role: 'system', content: obj.instructions });
    }
    extractSysInst(obj.system_instruction ?? obj.systemInstruction, messages);
    for (const item of obj.input) {
      if (!item || typeof item !== 'object') continue;
      let rawRole = typeof item.role === 'string' ? item.role : null;
      if (!rawRole && typeof item.type === 'string') {
        const lowerType = item.type.toLowerCase();
        if (lowerType === 'system_input') rawRole = 'system';
        else if (lowerType === 'model_input' || lowerType === 'assistant_input') rawRole = 'assistant';
        else if (lowerType === 'user_input') rawRole = 'user';
      }
      if (!rawRole) continue;
      const role =
        rawRole === 'developer'
          ? 'system'
          : rawRole === 'model'
            ? 'assistant'
            : String(rawRole);
      if (item.content == null && Array.isArray(item.parts)) {
        messages.push({ role, ...teleNormalizeGeminiParts(item.parts) });
        continue;
      }
      if (item.content == null) continue;
      let content = item.content;
      let cachePoint = item.cachePoint;
      if (item.prompt_cache_breakpoint) cachePoint = true;
      if (
        Array.isArray(item.content) &&
        item.content.some(
          (p) => p && typeof p === 'object' && (p.prompt_cache_breakpoint || p.cachePoint !== undefined)
        )
      ) {
        content = item.content.map((p) => {
          if (!p || typeof p !== 'object') return p;
          if (!p.prompt_cache_breakpoint && p.cachePoint === undefined) return p;
          if (cachePoint === undefined) cachePoint = p.prompt_cache_breakpoint ? true : p.cachePoint;
          const { prompt_cache_breakpoint: _pcb, cachePoint: _cp, ...rest } = p;
          return rest;
        });
      }
      messages.push({
        role,
        content,
        ...(item.cache_control ? { cache_control: item.cache_control } : {}),
        ...(cachePoint !== undefined ? { cachePoint } : {}),
      });
    }
    return { format: isGoogleInteractions ? 'gemini' : 'openai', model, messages };
  }

  if (
    Array.isArray(obj.input) &&
    obj.input.some((item) => item && typeof item === 'object' && typeof item.text === 'string') &&
    (obj.system_instruction !== undefined ||
      obj.systemInstruction !== undefined ||
      obj.generation_config !== undefined ||
      obj.generationConfig !== undefined ||
      obj.service_tier === 'deferred' ||
      obj.background === true ||
      obj.previous_interaction_id !== undefined)
  ) {
    const messages = [];
    extractSysInst(obj.system_instruction ?? obj.systemInstruction, messages);
    messages.push({ role: 'user', ...teleNormalizeGeminiParts(obj.input) });
    return { format: 'gemini', model, messages };
  }

  if (
    typeof obj.input === 'string' &&
    obj.input.length > 0 &&
    (obj.system_instruction !== undefined ||
      obj.systemInstruction !== undefined ||
      obj.generation_config !== undefined ||
      obj.generationConfig !== undefined ||
      obj.service_tier === 'deferred' ||
      obj.background === true ||
      obj.previous_interaction_id !== undefined)
  ) {
    const messages = [];
    extractSysInst(obj.system_instruction ?? obj.systemInstruction, messages);
    messages.push({ role: 'user', content: obj.input });
    return { format: 'gemini', model, messages };
  }

  return null;
}

export function extractWireMessages(body) {
  return extractWireMessagesInner(body, 0);
}

const MISS_HINT_BADGE_LABELS = {
  server_ttl_likely_expired: '긴공백',
  pinned_seg_changed: '핀구간변경',
  cold_gap_miss: '미적중공백',
};

/**
 * Classify a high-prefix, low-hit reported cache response into an observational diagnostic hint.
 */
export function classifyCacheMissHint({
  evidence,
  hitPct,
  wirePrefixCharPct,
  prevModelSame,
  prevGapSec,
  prevCacheRead,
  wirePinSegs,
  wirePinMoved,
  wireFirstDiff,
  emittedToWireFirstDiff,
} = {}) {
  if (
    evidence !== 'reported' ||
    !Number.isFinite(hitPct) ||
    hitPct >= 30 ||
    !Number.isFinite(wirePrefixCharPct) ||
    wirePrefixCharPct < 85 ||
    prevModelSame !== true
  ) {
    return null;
  }
  if (Number.isFinite(prevGapSec) && prevGapSec >= 1200) {
    return 'server_ttl_likely_expired';
  }
  if (
    !wireFirstDiff?.compact &&
    wireFirstDiff?.diffKind === 'content_diff' &&
    wirePinMoved === false &&
    Array.isArray(wirePinSegs) &&
    wirePinSegs.length > 0 &&
    Number.isInteger(wireFirstDiff?.seg) &&
    wirePinSegs.includes(wireFirstDiff.seg) &&
    !(
      emittedToWireFirstDiff &&
      Number.isInteger(emittedToWireFirstDiff.seg) &&
      emittedToWireFirstDiff.seg <= wireFirstDiff.seg
    )
  ) {
    return 'pinned_seg_changed';
  }
  if (Number.isFinite(prevGapSec) && prevGapSec >= 300 && prevCacheRead === false) {
    return 'cold_gap_miss';
  }
  return null;
}

/**
 * Format the plain-text `[JC]` cache summary line using strictly formatted numeric values.
 */
export function formatResponseBadgeLabel(badge) {
  if (!badge || typeof badge !== 'object') return '';
  const hitText =
    badge.evidence === 'reported' && Number.isFinite(badge.hitPct)
      ? `${badge.hitPct.toFixed(1).replace(/\.0$/, '')}%`
      : badge.permission === 'denied' || badge.permission === 'prompt'
        ? '권한필요'
        : '미측정';

  const prefixText =
    Number.isFinite(badge.prefixPct)
      ? `${badge.prefixPct.toFixed(1).replace(/\.0$/, '')}%`
      : '기준턴';

  const tokText =
    badge.evidence === 'reported' &&
    Number.isSafeInteger(badge.cachedTokens) &&
    Number.isSafeInteger(badge.promptTokens)
      ? `캐시토큰 ${badge.cachedTokens.toLocaleString('en-US')}t/총토큰 ${badge.promptTokens.toLocaleString('en-US')}t`
      : Number.isSafeInteger(badge.promptTokens) && badge.promptTokens > 0
        ? `캐시토큰 -/총토큰 ${badge.promptTokens.toLocaleString('en-US')}t`
        : Number.isSafeInteger(badge.estTokens) && badge.estTokens > 0
          ? `캐시토큰 -/총토큰 ~${badge.estTokens.toLocaleString('en-US')}t`
          : '캐시토큰 -/총토큰 -';

  const hintLabel =
    badge.evidence === 'reported' && typeof badge.missHint === 'string'
      ? MISS_HINT_BADGE_LABELS[badge.missHint] || ''
      : '';
  const unavailableLabel =
    badge.evidence === 'unavailable' && badge.unavailableReason === 'fetch_body_unavailable'
      ? '본문미노출'
      : '';
  const suffix = hintLabel || unavailableLabel;

  return `[JC] 캐싱율 ${hitText} , 프리픽스 ${prefixText}, ${tokText}${suffix ? ` (${suffix})` : ''}`;
}

function badgeTone(badge) {
  if (badge.prefixPct == null || badge.evidence !== 'reported' || !Number.isFinite(badge.hitPct)) {
    return 'slate';
  }
  if (badge.hitPct >= 70) return 'emerald';
  return badge.hitPct >= 30 ? 'amber' : 'rose';
}

function badgeStyle(badge, mode) {
  const accent = BADGE_ACCENTS[badgeTone(badge)];
  return (
    'display:block;width:fit-content;max-width:100%;margin:8px auto 0 0;' +
    'background-color:rgba(15,23,42,0.82);color:#e2e8f0;' +
    `border:1px solid ${accent};box-shadow:inset 0 1px 0 rgba(129,140,248,0.10);` +
    'font-size:11px;font-weight:500;line-height:1.45;' +
    'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'font-variant-numeric:tabular-nums;box-sizing:border-box;user-select:none;' +
    BADGE_MODE_STYLES[mode]
  );
}

async function renderBadge(pill, badge, mode, prevSig = null) {
  const text = mode === 'm0' ? '[JC]' : formatResponseBadgeLabel(badge);
  const tone = badgeTone(badge);
  const sig = `${mode}:${tone}:${text}`;
  if (prevSig === sig) return sig;

  const desiredStyle = badgeStyle(badge, mode);
  if (typeof pill.setStyleAttribute === 'function') {
    await pill.setStyleAttribute(desiredStyle);
  } else if (pill.style) {
    pill.style.cssText = desiredStyle;
  }
  if (typeof pill.setTextContent === 'function') await pill.setTextContent(text);
  else pill.textContent = text;
  if (typeof pill.setAttribute === 'function') await pill.setAttribute('x-jc-sig', sig);
  return sig;
}

function teleBuildAttemptAnchors(snap) {
  const anchors = new Set();
  for (let i = snap.length - 1; i >= 0 && anchors.size < 6; i -= 1) {
    if (snap[i].text.trim().length >= 24) {
      anchors.add(hashText(`${snap[i].role}:${snap[i].text.trim().slice(0, 120)}`));
    }
  }
  return anchors;
}

function teleAnchorOverlap(att, { wire, wireAnchors }) {
  const score = (anchors) => {
    let n = 0;
    for (const a of wireAnchors) if (anchors.has(a)) n++;
    return n;
  };
  let best = score(att.anchors);
  if (wire.format === 'openai' || wire.format === 'anthropic') {
    for (const anchors of att.openAIForms.values()) best = Math.max(best, score(anchors));
  }
  if (wire.format === 'gemini' || wire.format === 'anthropic') {
    for (const anchors of att.geminiAnchors) best = Math.max(best, score(anchors));
  }
  return best;
}

function teleSnapDiffScore(formSnap, wireSnap) {
  const counts = new Map();
  for (let i = 0; i < formSnap.length; i += 1) {
    const k = `${formSnap[i].role}\0${formSnap[i].text}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let matched = 0;
  for (let i = 0; i < wireSnap.length; i += 1) {
    const k = `${wireSnap[i].role}\0${wireSnap[i].text}`;
    const c = counts.get(k) || 0;
    if (c > 0) {
      matched += 1;
      counts.set(k, c - 1);
    }
  }
  return { symDiff: formSnap.length + wireSnap.length - 2 * matched, matched };
}

function teleFullPromptScore(att, wireSnap, wireFormat) {
  const forms = [att.snap];
  const merged = teleCollapseLeadSystemSnap(att.snap);
  if (merged !== att.snap) forms.push(merged);
  if (wireFormat === 'openai' || wireFormat === 'anthropic') {
    for (const f of teleOpenAIForms(att.snap, merged)) forms.push(f);
  }
  if (wireFormat === 'gemini' || wireFormat === 'anthropic') {
    for (const joiner of TELE_GEMINI_JOINERS) forms.push(teleCollapseRoles(merged, joiner));
    if (wireFormat === 'anthropic' && merged !== att.snap) {
      for (const joiner of TELE_GEMINI_JOINERS) forms.push(teleCollapseRoles(att.snap, joiner));
    }
  }
  let best = null;
  for (const form of forms) {
    const cur = teleSnapDiffScore(form, wireSnap);
    if (
      !best ||
      cur.matched > best.matched ||
      (cur.matched === best.matched && cur.symDiff < best.symDiff)
    ) {
      best = cur;
      if (best.symDiff === 0) break;
    }
  }
  return best || { symDiff: Infinity, matched: 0 };
}

function teleIsOwnSystemOneUrl(url, customUrl) {
  if (typeof url !== 'string' || !url) return false;
  const lower = url.toLowerCase();
  if (lower.startsWith(LOG_UPLOAD_URL.toLowerCase())) return true;
  if (lower.includes('/api/alpha/decisions') || lower.includes('/v1/systemone')) return true;
  if (customUrl && lower.startsWith(customUrl.toLowerCase())) return true;
  return false;
}

export function createCacheTelemetry({
  api,
  storage,
  nowFn = () => Date.now(),
  scheduleFn = null,
  clearTimerFn = null,
  onCacheUsageLogged = null,
} = {}) {
  let masterEnabled = true;
  let telemetryEnabled = true;
  let showBadge = true;
  let customEndpoint = '';
  let disposed = false;
  let configEpoch = 0;
  let permissionState =
    api && typeof api.getFetchLogs === 'function' ? 'prompt' : 'unavailable';
  let domPermissionState =
    api && typeof api.getRootDocument === 'function' ? 'prompt' : 'unavailable';
  let rootDoc = null;
  let domObserver = null;
  let observerStart = null;
  let watchedList = null;
  let searching = false;
  let activeScope = null;
  let mobile = null;
  let writing = 0;
  let domReconciling = false;
  let domReconcilePending = false;
  let scanInFlight = null;
  let lastScanReason = null;
  let attemptSeq = 0;
  let lastStatsAttempt = 0;
  let roomSeq = 0;
  const sessionNonce = hashText(`${nowFn()}:${Math.random()}`);

  const PAIRED_HOOK_WINDOW_MS = 5000;
  const roomIds = new Map();
  const previousOutbound = new Map();
  const previousWire = new Map();
  const rebaseHistory = new Map();
  const pendingAttempts = new Map();
  const deferredInteractions = new Map();
  const recentResolvedScopes = new Map();
  const latestAttemptByScope = new Map();
  const lastOutboundByScope = new Map();
  const lastCompletedByScope = new Map();
  const seenResponses = new Map();
  const consumedResponses = new Map();
  const ambiguousWatermarks = new Map();
  const timers = new Set();
  const harvestTimers = new Set();
  const timerByKey = new Map();
  const domBadgeState = new Map();
  const domPillRegistry = new Map();
  const domClickHandlers = new Map();
  const onDomMutation = () => {
    if ((writing && !watchedList) || !isBadgeActive() || !badges.some(isDomBadge)) return;
    schedule(
      () => {
        if (domReconciling) return onDomMutation();
        return reconcileDomBadges();
      },
      DOM_RECONCILE_DEBOUNCE_MS,
      'dom:reconcile'
    );
  };
  let resizeHandler = null;
  let badges = [];
  let badgesLoadPromise = null;
  const isDomBadge = (b) => typeof b?.chatId === 'string' && SAFE_CHAT_ID_RE.test(b.chatId);

  const isTelemetryActive = () => !disposed && masterEnabled && telemetryEnabled;
  const isBadgeActive = () => !disposed && masterEnabled && showBadge;

  const getRoomId = (scopeKey) => {
    const k = String(scopeKey || 'default');
    if (!roomIds.has(k)) {
      roomSeq += 1;
      roomIds.set(k, roomSeq);
    }
    return roomIds.get(k);
  };

  const setBounded = (map, key, value, max) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      map.delete(map.keys().next().value);
    }
  };

  const markSeenKey = (map, key, hardMax) => {
    map.delete(key);
    map.set(key, true);
    while (map.size > hardMax) {
      map.delete(map.keys().next().value);
    }
  };

  const pruneSeenMap = (map, activeKeys, softMax, hardMax) => {
    if (map.size <= softMax) return;
    if (activeKeys && activeKeys.size > 0) {
      for (const k of map.keys()) {
        if (map.size <= softMax) break;
        if (!activeKeys.has(k)) map.delete(k);
      }
    }
    while (map.size > hardMax) {
      map.delete(map.keys().next().value);
    }
  };

  const clearTimerForKey = (key) => {
    if (!key) return;
    const existing = timerByKey.get(key);
    if (existing != null) {
      timerByKey.delete(key);
      timers.delete(existing);
      if (clearTimerFn) clearTimerFn(existing);
      else clearTimeout(existing);
    }
  };

  const clearHarvestTimers = () => {
    for (const t of harvestTimers) {
      clearTimeout(t);
    }
    harvestTimers.clear();
  };

  const clearScanTimers = () => {
    clearHarvestTimers();
    for (const [key, handle] of timerByKey.entries()) {
      if (key.startsWith('peek:') || key === 'dom:reconcile') continue;
      timerByKey.delete(key);
      timers.delete(handle);
      if (clearTimerFn) clearTimerFn(handle);
      else clearTimeout(handle);
    }
  };

  const clearAllTimers = () => {
    clearHarvestTimers();
    for (const t of timers) {
      if (clearTimerFn) clearTimerFn(t);
      else clearTimeout(t);
    }
    timers.clear();
    timerByKey.clear();
  };

  const schedule = (fn, delayMs, key = null) => {
    if (disposed) return null;
    if (key) clearTimerForKey(key);
    let handle = null;
    const run = () => {
      if (handle != null) timers.delete(handle);
      if (key && timerByKey.get(key) === handle) timerByKey.delete(key);
      if (!disposed) return fn();
      return undefined;
    };
    if (scheduleFn) {
      handle = scheduleFn(run, delayMs);
    } else {
      handle = setTimeout(() => {
        void run();
      }, delayMs);
      if (handle && typeof handle === 'object' && typeof handle.unref === 'function') {
        handle.unref();
      }
    }
    if (handle != null) {
      timers.add(handle);
      if (key) timerByKey.set(key, handle);
    }
    return handle;
  };

  const ensureBadgesLoaded = () => {
    if (badgesLoadPromise) return badgesLoadPromise;
    badgesLoadPromise = (async () => {
      if (storage && typeof storage.getResponseBadges === 'function') {
        try {
          const stored = await storage.getResponseBadges();
          if (Array.isArray(stored) && stored.length > 0) {
            const existingIds = new Set(badges.map((b) => b.badgeId).filter(Boolean));
            const existingMsgKeys = new Set(badges.map((b) => b.msgKey).filter(Boolean));
            for (const raw of stored) {
              if (!isDomBadge(raw)) continue;
              if (
                (raw.badgeId && existingIds.has(raw.badgeId)) ||
                (raw.msgKey && existingMsgKeys.has(raw.msgKey))
              ) {
                continue;
              }
              const { attempt: _attempt, keys: _keys, ...normalized } = raw;
              badges.push(normalized);
              if (badges.length >= MAX_BADGE_ENTRIES) break;
            }
          }
        } catch {
          // Non-fatal
        }
      }
    })();
    return badgesLoadPromise;
  };
  void ensureBadgesLoaded();

  const persistBadges = () => {
    if (disposed || !storage || typeof storage.saveResponseBadges !== 'function') return;
    const epoch = configEpoch;
    void ensureBadgesLoaded()
      .then(() => {
        if (disposed || !masterEnabled || epoch !== configEpoch) return;
        const snapshot = badges.slice(0, MAX_BADGE_ENTRIES).map(({ attempt: _a, ...rest }) => rest);
        return storage.saveResponseBadges(snapshot);
      })
      .catch(() => {});
  };

  const getBadgeIdentity = (b) =>
    (typeof b?.msgKey === 'string' && b.msgKey.startsWith('m:') ? b.msgKey : null) ||
    (typeof b?.chatId === 'string' && SAFE_CHAT_ID_RE.test(b.chatId) ? b.chatId : null);

  async function unwrapSafeList(list) {
    if (!list) return [];
    if (Array.isArray(list)) return list;
    if (api && typeof api.unwarpSafeArray === 'function') {
      try {
        const arr = await api.unwarpSafeArray(list);
        if (Array.isArray(arr)) return arr;
      } catch {
        // Fall back to length/at
      }
    }
    if (typeof list.length === 'function' && typeof list.at === 'function') {
      try {
        const n = await list.length();
        const out = [];
        for (let i = 0; i < n; i += 1) {
          const item = await list.at(i);
          if (item) out.push(item);
        }
        return out;
      } catch {
        return [];
      }
    }
    return [];
  }

  function rememberScope(charIdx, chatIdx, key) {
    if (key && Number.isInteger(charIdx) && charIdx >= 0 && Number.isInteger(chatIdx) && chatIdx >= 0) {
      activeScope = { charIdx, chatIdx, hash: hashText(key) };
    }
  }

  async function resolveActiveScopeHash() {
    const scoped = badges.filter((b) => isDomBadge(b) && b.scopeHash);
    if (!api || !scoped.length) return null;
    try {
      const charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      if (charIdx < 0) return typeof api.getCurrentCharacterIndex === 'function' ? false : null;
      const chatIdx =
        typeof api.getCurrentChatIndex === 'function' ? await api.getCurrentChatIndex() : -1;
      // A slot can be reused. Only a visible candidate from another room
      // (including a shared message UUID) requires rechecking a warm slot.
      const hit = activeScope?.charIdx === charIdx && activeScope.chatIdx === chatIdx;
      if (!hit) activeScope = null;
      const candidates = hit ? scoped.filter((b) => b.scopeHash !== activeScope.hash) : scoped;
      if (!candidates.length) return activeScope.hash;
      if (watchedList?.querySelector) {
        const selector = candidates.map((b) => `.risu-chat[data-chat-id="${b.chatId}"]`).join(',');
        if (!(await watchedList.querySelector(selector))) return hit ? activeScope.hash : false;
      } else if (
        hit &&
        !candidates.some((a) =>
          scoped.some((b) => a.chatId === b.chatId && b.scopeHash === activeScope.hash)
        )
      ) {
        return activeScope.hash;
      }
      const ch =
        typeof api.getCharacterFromIndex === 'function'
          ? await api.getCharacterFromIndex(charIdx)
          : null;
      let chat = ch?.chats?.[chatIdx];
      if (!chat?.id && chatIdx >= 0 && typeof api.getChatFromIndex === 'function') {
        chat = await api.getChatFromIndex(charIdx, chatIdx);
      }
      const charId = ch?.chaId ? String(ch.chaId) : charIdx >= 0 ? `idx_${charIdx}` : null;
      const chatId = chat?.id ? String(chat.id) : chatIdx >= 0 ? `chat_${chatIdx}` : null;
      if (charId && chatId) {
        const key = `char:${charId}:chat:${chatId}`;
        if (ch?.chaId && chat?.id) rememberScope(charIdx, chatIdx, key);
        return hashText(key);
      }
    } catch {
      // Non-fatal
    }
    return null;
  }

  async function detectMobileViewport() {
    if (rootDoc && typeof rootDoc.querySelector === 'function') {
      try {
        const body = await rootDoc.querySelector('body');
        const rect =
          body && typeof body.getBoundingClientRect === 'function'
            ? await body.getBoundingClientRect()
            : null;
        if (rect && Number.isFinite(rect.width) && rect.width > 0) {
          return rect.width <= MOBILE_VIEWPORT_MAX_PX;
        }
      } catch {
        // Fallback below
      }
    }
    if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
      return window.innerWidth <= MOBILE_VIEWPORT_MAX_PX;
    }
    return false;
  }

  function scheduleDomReconcile(delayMs = DOM_RECONCILE_DEBOUNCE_MS) {
    if (disposed || !rootDoc || domPermissionState !== 'granted') return;
    if (delayMs <= 0) {
      clearTimerForKey('dom:reconcile');
      void reconcileDomBadges();
      return;
    }
    schedule(() => reconcileDomBadges(), delayMs, 'dom:reconcile');
  }

  function triggerMobilePeek(identityKey) {
    if (!identityKey || disposed) return;
    let st = domBadgeState.get(identityKey);
    if (!st) {
      st = { expanded: false, manual: false, peekTimer: null };
      setBounded(domBadgeState, identityKey, st, MAX_BADGE_ENTRIES);
    }
    if (st.manual) return;
    st.expanded = true;
    const peekKey = `peek:${identityKey}`;
    clearTimerForKey(peekKey);
    st.peekTimer = schedule(
      () => {
        st.peekTimer = null;
        if (!st.manual && !disposed) {
          st.expanded = false;
          return refreshPill(identityKey).catch(() => {});
        }
      },
      MOBILE_BADGE_PEEK_MS,
      peekKey
    );
  }

  async function writeDom(fn) {
    writing += 1;
    try {
      return await fn();
    } finally {
      writing -= 1;
    }
  }

  async function refreshPill(id, badge = badges.find((b) => getBadgeIdentity(b) === id)) {
    const tracked = domPillRegistry.get(id);
    if (!tracked || !badge || !isBadgeActive()) return;
    const mode = mobile ? (domBadgeState.get(id)?.expanded ? 'm1' : 'm0') : 'pc';
    if (tracked.badge === badge && tracked.sig.startsWith(`${mode}:`)) return;
    tracked.sig = await writeDom(() => renderBadge(tracked.pill, badge, mode, tracked.sig));
    tracked.badge = badge;
  }

  async function releaseTrackedPill(identityKey) {
    const tracked = domPillRegistry.get(identityKey);
    if (!tracked) return;
    domPillRegistry.delete(identityKey);
    try {
      if (tracked.listenerId != null && typeof tracked.pill?.removeEventListener === 'function') {
        await tracked.pill.removeEventListener('click', tracked.listenerId);
      }
    } catch {
      // Non-fatal
    }
    try {
      if (typeof tracked.pill?.remove === 'function') await writeDom(() => tracked.pill.remove());
    } catch {
      // Non-fatal
    }
  }

  const getClickHandler = (identityKey) => {
    let fn = domClickHandlers.get(identityKey);
    if (!fn) {
      fn = async () => {
        if (disposed || !isBadgeActive()) return;
        const pill = domPillRegistry.get(identityKey)?.pill;
        const latest = badges.find((x) => getBadgeIdentity(x) === identityKey);
        if (!pill || !latest) return;
        mobile = await detectMobileViewport();
        if (mobile) {
          let cur = domBadgeState.get(identityKey);
          if (!cur) {
            cur = { expanded: false, manual: false, peekTimer: null };
            setBounded(domBadgeState, identityKey, cur, MAX_BADGE_ENTRIES);
          }
          clearTimerForKey(`peek:${identityKey}`);
          cur.peekTimer = null;
          cur.manual = true;
          cur.expanded = !cur.expanded;
        }
        try {
          await refreshPill(identityKey, latest);
        } catch {
          scheduleDomReconcile(0);
        }
      };
      setBounded(domClickHandlers, identityKey, fn, MAX_BADGE_ENTRIES);
    }
    return fn;
  };

  function startDomObserver() {
    if (!isBadgeActive() || !rootDoc || domPermissionState !== 'granted' || !badges.some(isDomBadge)) {
      return;
    }
    observerStart ??= bindObserver().finally(() => {
      observerStart = null;
    });
    return observerStart;
  }

  async function bindObserver() {
    const doc = rootDoc;
    if (typeof api?.createMutationObserver === 'function') {
      try {
        if (watchedList && (await watchedList.matches?.(':root *'))) return;
        if (searching && !(await doc.querySelector('.default-chat-screen, .risu-chat'))) return;
        searching = false;
        const row = await doc.querySelector('.default-chat-screen .chat-message-container');
        const list =
          (await row?.getParent?.()) ||
          (await doc.querySelector('.default-chat-screen > .flex.flex-col-reverse'));
        if (watchedList && watchedList !== list) activeScope = null;
        const obs = domObserver || (await api.createMutationObserver(onDomMutation));
        if (domObserver) await obs.disconnect();
        domObserver = obs;
        if (disposed || !isBadgeActive() || doc !== rootDoc || !badges.some(isDomBadge)) return;
        watchedList = list;
        // Watch the list and its ancestors for replacements, never the composer subtree.
        let node = list || (await doc.querySelector('.default-chat-screen'));
        if (!node) {
          const app = await doc.querySelector('#app main');
          searching = !!app && !(await doc.querySelector('.risu-chat'));
          await obs.observe(
            app || (await doc.querySelector('body')) || doc,
            app ? { childList: true, subtree: true } : { childList: true }
          );
        }
        while (node) {
          await obs.observe(node, { childList: true });
          if (await node.matches?.('main, #app, body')) break;
          node = await node.getParent?.();
        }
      } catch {
        watchedList = null;
      }
    }
    if (!isBadgeActive() || !badges.some(isDomBadge)) return;
    if (!resizeHandler && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      resizeHandler = () => {
        mobile = null;
        if (!disposed && isBadgeActive()) scheduleDomReconcile(DOM_RECONCILE_DEBOUNCE_MS);
      };
      window.addEventListener('resize', resizeHandler);
    }
  }

  async function stopDomObserver() {
    if (observerStart) await observerStart;
    watchedList = null;
    searching = false;
    activeScope = null;
    mobile = null;
    clearTimerForKey('dom:reconcile');
    if (resizeHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', resizeHandler);
      resizeHandler = null;
    }
    if (domObserver) {
      const obs = domObserver;
      domObserver = null;
      try {
        await obs.disconnect?.();
      } catch {
        // Non-fatal
      }
    }
  }

  async function clearDomBadges(doc = rootDoc) {
    if (!domPillRegistry.size && !badges.some(isDomBadge)) return;
    for (const idKey of [...domPillRegistry.keys()]) {
      await releaseTrackedPill(idKey);
    }
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    try {
      const existing = await unwrapSafeList(await doc.querySelectorAll('[x-jc-badge]'));
      for (const el of existing) {
        try {
          if (el && typeof el.remove === 'function') await el.remove();
        } catch {
          // Ignore stale node removal errors
        }
      }
    } catch {
      // Non-fatal
    }
  }

  async function reconcileDomBadges() {
    if (disposed || !rootDoc || domPermissionState !== 'granted') return;
    if (domReconciling) {
      domReconcilePending = true;
      return;
    }
    domReconciling = true;
    const epoch = configEpoch;
    try {
      await ensureBadgesLoaded();
      if (disposed || !rootDoc) return;
      if (!isBadgeActive() || !badges.some(isDomBadge)) {
        if (domObserver || resizeHandler) await stopDomObserver();
        if (domPillRegistry.size) await clearDomBadges();
        return;
      }
      await startDomObserver();
      if (!isBadgeActive() || epoch !== configEpoch) return;
      if (searching) {
        for (const id of [...domPillRegistry.keys()]) await releaseTrackedPill(id);
        return;
      }

      const activeScopeHash = await resolveActiveScopeHash();
      // false means no scoped rows were found. null preserves legacy matching.
      if (!isBadgeActive() || epoch !== configEpoch) return;

      // Filter to active room (when resolvable) and keep at most one badge per chatId
      // so branched rooms sharing a message UUID never overwrite each other on every pass.
      const seenChatIds = new Set();
      const renderList = [];
      const activeIdentityKeys = new Set();
      for (const b of badges) {
        if (!isDomBadge(b)) continue;
        if (activeScopeHash !== null && b.scopeHash && b.scopeHash !== activeScopeHash) continue;
        if (seenChatIds.has(b.chatId)) continue;
        seenChatIds.add(b.chatId);
        const identityKey = getBadgeIdentity(b);
        if (!identityKey) continue;
        activeIdentityKeys.add(identityKey);
        renderList.push({ badge: b, identityKey });
      }

      // Release evicted or other-room tracked pills and their listeners cleanly.
      for (const idKey of [...domPillRegistry.keys()]) {
        if (!activeIdentityKeys.has(idKey)) {
          await releaseTrackedPill(idKey);
        }
      }

      if (!renderList.length) return;
      mobile ??= await detectMobileViewport();
      // SafeClassArray.length is one RPC. Never unwrap every matched node here.
      let intact = false;
      if (domPillRegistry.size && rootDoc.querySelectorAll) {
        try {
          const selector = [...domPillRegistry.values()]
            .map(({ chatId }) => `.risu-chat[data-chat-id="${chatId}"] [x-jc-badge="${chatId}"]`)
            .join(',');
          const found = await rootDoc.querySelectorAll(selector);
          intact =
            (Array.isArray(found) ? found.length : await found.length()) === domPillRegistry.size;
        } catch {
          /* Older hosts use per-row lookup. */
        }
      }
      const missing = renderList.filter(({ identityKey }) => !domPillRegistry.has(identityKey));
      let skipMissing = false;
      if (missing.length > 1 && watchedList?.querySelector) {
        const selector = missing.map(
          ({ badge }) => `.risu-chat[data-chat-id="${badge.chatId}"] .chattext`
        );
        try {
          skipMissing = !(await watchedList.querySelector(selector.join(',')));
        } catch {
          // Non-fatal
        }
      }

      for (const { badge: b, identityKey } of renderList) {
        if (disposed || !rootDoc || !isBadgeActive() || epoch !== configEpoch) break;

        const tracked = domPillRegistry.get(identityKey);
        if (!tracked && skipMissing) continue;
        if (tracked && intact) {
          await refreshPill(identityKey, b).catch(() => {});
          continue;
        }

        let chatText = null;
        try {
          chatText = await rootDoc.querySelector(`.risu-chat[data-chat-id="${b.chatId}"] .chattext`);
        } catch {
          continue;
        }
        // Skip when message is absent or currently in edit mode (.chattext unmounted).
        if (!chatText) {
          if (tracked) await releaseTrackedPill(identityKey);
          continue;
        }

        let hostParent = null;
        try {
          hostParent =
            typeof chatText.getParent === 'function' ? await chatText.getParent() : null;
        } catch {
          hostParent = null;
        }
        if (!hostParent) continue;

        const st = domBadgeState.get(identityKey);
        const mode = mobile ? (st?.expanded ? 'm1' : 'm0') : 'pc';

        let existing = null;
        try {
          existing =
            typeof hostParent.querySelector === 'function'
              ? await hostParent.querySelector(`[x-jc-badge="${b.chatId}"]`)
              : await rootDoc.querySelector(
                  `.risu-chat[data-chat-id="${b.chatId}"] [x-jc-badge="${b.chatId}"]`
                );
        } catch {
          existing = null;
        }

        if (existing && tracked) {
          await refreshPill(identityKey, b).catch(() => {});
          continue;
        }
        if (existing) {
          const existingId =
            typeof existing.getAttribute === 'function'
              ? await existing.getAttribute('x-jc-id').catch(() => null)
              : null;
          if (existingId && existingId !== identityKey) {
            await releaseTrackedPill(existingId);
            try {
              if (typeof existing.remove === 'function') await writeDom(() => existing.remove());
            } catch {
              // Ignore
            }
            existing = null;
          }
        }

        if (existing) {
          const prevSig =
            typeof existing.getAttribute === 'function'
              ? await existing.getAttribute('x-jc-sig').catch(() => null)
              : null;
          try {
            await writeDom(() => renderBadge(existing, b, mode, prevSig));
          } catch {
            // Non-fatal
          }
          continue;
        }

        // Release any previously detached listener/pill for this identity before mounting a fresh one.
        if (domPillRegistry.has(identityKey)) {
          await releaseTrackedPill(identityKey);
        }

        if (disposed || !rootDoc || !isBadgeActive() || epoch !== configEpoch) break;

        try {
          const pill = await rootDoc.createElement('span');
          if (!pill) continue;
          if (typeof pill.setAttribute === 'function') {
            await pill.setAttribute('x-jc-badge', b.chatId);
            await pill.setAttribute('x-jc-id', identityKey);
          }
          const sig = await renderBadge(pill, b, mode);

          let listenerId = null;
          if (typeof pill.addEventListener === 'function') {
            listenerId = await pill.addEventListener('click', getClickHandler(identityKey));
          }

          // Re-verify active state immediately before appending to prevent post-disable/dispose leaks.
          if (disposed || !rootDoc || !isBadgeActive() || epoch !== configEpoch) {
            if (listenerId != null && typeof pill.removeEventListener === 'function') {
              await pill.removeEventListener('click', listenerId).catch(() => {});
            }
            break;
          }

          if (typeof hostParent.appendChild === 'function') {
            await writeDom(() => hostParent.appendChild(pill));
            domPillRegistry.set(identityKey, { pill, listenerId, chatId: b.chatId, sig, badge: b });
            if (!isBadgeActive() || epoch !== configEpoch) await releaseTrackedPill(identityKey);
          }
        } catch {
          // Non-fatal
        }
      }
    } finally {
      domReconciling = false;
      if (domReconcilePending && !disposed) {
        domReconcilePending = false;
        scheduleDomReconcile(0);
      }
    }
  }

  async function requestDomPermission() {
    if (disposed || !api || typeof api.getRootDocument !== 'function') {
      domPermissionState = 'unavailable';
      return false;
    }
    if (domPermissionState === 'granted' && rootDoc) {
      await reconcileDomBadges();
      return true;
    }
    const epoch = configEpoch;
    try {
      if (typeof api.requestPluginPermission === 'function') {
        const granted = await api.requestPluginPermission('mainDom');
        if (disposed || epoch !== configEpoch) return false;
        if (granted === false) {
          domPermissionState = 'denied';
          return false;
        }
      }
      const doc = await api.getRootDocument();
      if (disposed || epoch !== configEpoch) return false;
      if (!doc) {
        domPermissionState = 'denied';
        return false;
      }
      rootDoc = doc;
      domPermissionState = 'granted';
      await reconcileDomBadges();
      return true;
    } catch {
      domPermissionState = 'denied';
      return false;
    }
  }

  const parseSessionBadgeAttempt = (badgeId) => {
    if (typeof badgeId !== 'string' || !badgeId.startsWith(`${sessionNonce}:`)) return null;
    const n = Number(badgeId.slice(sessionNonce.length + 1));
    return Number.isInteger(n) && n > 0 ? n : null;
  };

  const upsertBadge = (entry, { peekMobile = false } = {}) => {
    if (!isBadgeActive() || !isDomBadge(entry)) return;
    const idx = badges.findIndex((b) => {
      if (entry.msgKey && b.msgKey) return entry.msgKey === b.msgKey;
      return entry.badgeId && entry.badgeId === b.badgeId;
    });
    if (idx >= 0) {
      const existingAtt = parseSessionBadgeAttempt(badges[idx]?.badgeId);
      const incomingAtt = parseSessionBadgeAttempt(entry?.badgeId);
      if (existingAtt !== null && incomingAtt !== null && incomingAtt < existingAtt) {
        return;
      }
      const merged = { ...badges[idx], ...entry };
      if (!merged.missHint) delete merged.missHint;
      if (!merged.unavailableReason) delete merged.unavailableReason;
      badges[idx] = merged;
    } else {
      const cleanEntry = { ...entry };
      if (!cleanEntry.missHint) delete cleanEntry.missHint;
      if (!cleanEntry.unavailableReason) delete cleanEntry.unavailableReason;
      badges.unshift(cleanEntry);
      if (badges.length > MAX_BADGE_ENTRIES) badges.length = MAX_BADGE_ENTRIES;
    }
    persistBadges();
    if (peekMobile && (domPermissionState === 'prompt' || domPermissionState === 'granted')) {
      const identityKey = getBadgeIdentity(idx >= 0 ? badges[idx] : entry);
      if (!domBadgeState.has(identityKey)) mobile = null;
      triggerMobilePeek(identityKey);
    }
    scheduleDomReconcile(0);
  };

  const pruneAttempts = (nowMs) => {
    for (const [id, att] of pendingAttempts.entries()) {
      if (nowMs - att.startedAt > ATTEMPT_TTL_MS) {
        pendingAttempts.delete(id);
      }
    }
    while (pendingAttempts.size > MAX_PENDING_ATTEMPTS) {
      pendingAttempts.delete(pendingAttempts.keys().next().value);
    }
  };

  const entryKey = (entry, parsed) => {
    if (parsed?.responseId) return `rid:${parsed.responseId}`;
    const bodyHash = hashText(typeof entry?.body === 'string' ? entry.body : JSON.stringify(entry?.body || ''));
    const respHash = hashText(
      typeof entry?.response === 'string' ? entry.response : JSON.stringify(entry?.response || '')
    );
    const ts = Number.isFinite(entry?.timestamp) ? entry.timestamp : '';
    return `fp:${bodyHash}:${respHash}:${ts}`;
  };

  const withinAttemptTime = (att, ts) =>
    ts === null || (ts >= att.startedAt - 5_000 && ts <= att.startedAt + ATTEMPT_TTL_MS);

  const withinAmbiguousWatermark = (att, key) => {
    if (!key) return true;
    const maxAttempt = ambiguousWatermarks.get(key);
    return maxAttempt === undefined || att.attempt <= maxAttempt;
  };

  const matchesExact = (att, format, wireSeqHash, wireMergedHash) =>
    att.seqHash === wireSeqHash ||
    att.mergedSeqHash === wireMergedHash ||
    ((format === 'openai' || format === 'anthropic') && att.openAIForms.has(wireSeqHash)) ||
    ((format === 'gemini' || format === 'anthropic') && att.geminiSeqHashes.has(wireSeqHash));

  const resolveCandidates = (wireEntries, preferredScopeKey, reservedPendingAttempts) => {
    const remainingAttempts = new Map(pendingAttempts);
    const assigned = new Map();
    const ambiguousEntries = new Set();
    const ambiguousAttemptIds = new Set();
    let sawAmbiguous = false;

    // Pass 1: exact / collapsed-exact matches ALWAYS beat anchored fallbacks.
    const exactByAttempt = new Map();
    for (let i = 0; i < wireEntries.length; i += 1) {
      const cand = wireEntries[i];
      const matches = [...remainingAttempts.values()].filter(
        (att) =>
          withinAmbiguousWatermark(att, cand.key) &&
          withinAttemptTime(att, cand.ts) &&
          matchesExact(att, cand.wire.format, cand.wireSeqHash, cand.wireMergedHash)
      );
      let chosen = null;
      if (matches.length === 1) {
        chosen = matches[0];
      } else if (matches.length > 1) {
        if (preferredScopeKey) {
          const scoped = matches.filter((a) => a.scopeKey === preferredScopeKey);
          if (scoped.length >= 1) chosen = scoped[scoped.length - 1];
        }
        if (!chosen && new Set(matches.map((a) => a.scopeKey)).size === 1) {
          chosen = matches[matches.length - 1];
        }
        if (!chosen) {
          sawAmbiguous = true;
          ambiguousEntries.add(i);
          for (const m of matches) {
            ambiguousAttemptIds.add(m.attempt);
            remainingAttempts.delete(m.attempt);
          }
          continue;
        }
        // Keep retries visible to competing exact responses until Pass 1 finishes.
        for (const other of matches) {
          if (other !== chosen && other.scopeKey === chosen.scopeKey) {
            reservedPendingAttempts.add(other.attempt);
          }
        }
      }
      if (chosen) {
        if (!exactByAttempt.has(chosen.attempt)) exactByAttempt.set(chosen.attempt, []);
        exactByAttempt.get(chosen.attempt).push({ idx: i, att: chosen });
      }
    }

    for (const [attId, list] of exactByAttempt.entries()) {
      remainingAttempts.delete(attId);
      if (list.length === 1) {
        assigned.set(list[0].idx, list[0].att);
      } else {
        sawAmbiguous = true;
        ambiguousAttemptIds.add(attId);
        for (const item of list) ambiguousEntries.add(item.idx);
      }
    }

    // Exclude streaming requests and older exact retries from this scan's fallback only.
    for (const attId of reservedPendingAttempts) remainingAttempts.delete(attId);

    // Pass 2: multi-anchor fallback strictly requires >= 2 independent matching anchors.
    const isPass2ScaleMismatch = (att, cand) => {
      if (cand.usage?.evidence !== 'reported') return false;
      const promptTokens = cand.usage.promptTokens;
      if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) return false;
      if (!Array.isArray(cand.wireSnap) || !Array.isArray(att?.snap)) return false;
      const attEstTokens = Number.isFinite(att.outbound?.estTokens)
        ? att.outbound.estTokens
        : teleSnapTokens(att.snap);
      const wireEstTokens = teleSnapTokens(cand.wireSnap);
      if (attEstTokens < 4000 || wireEstTokens < 4000) return false;
      if (promptTokens * 20 >= attEstTokens || promptTokens * 20 >= wireEstTokens) return false;
      return computeEmittedToWireFirstDiff(att.snap, cand.wireSnap, cand.wire.format) !== null;
    };

    const anchoredByAttempt = new Map();
    const scaleMismatchIndices = new Set();
    for (let i = 0; i < wireEntries.length; i += 1) {
      if (assigned.has(i) || ambiguousEntries.has(i)) continue;
      const cand = wireEntries[i];
      if (cand.wireAnchors.size < 2) continue;
      // Short auxiliary calls often copy both the system and the last user message.
      if (cand.wire.messages.length === 2 && ['openai', 'gemini', 'anthropic'].includes(cand.wire.format)) continue;

      const scored = [];
      for (const att of remainingAttempts.values()) {
        if (!withinAmbiguousWatermark(att, cand.key)) continue;
        if (!withinAttemptTime(att, cand.ts)) continue;
        const overlap = teleAnchorOverlap(att, cand);
        if (overlap >= 2) {
          scored.push({ att, overlap });
        }
      }
      if (scored.length === 0) continue;

      let chosen = null;
      if (scored.length === 1) {
        chosen = scored[0];
      } else {
        scored.sort((a, b) => b.overlap - a.overlap);
        if (scored[0].overlap > scored[1].overlap) {
          chosen = scored[0];
        } else {
          const topOverlap = scored[0].overlap;
          let tied = scored.filter((s) => s.overlap === topOverlap);
          if (tied.some(({ att }) => isPass2ScaleMismatch(att, cand))) {
            scaleMismatchIndices.add(i);
            continue;
          }
          if (topOverlap >= 6 && Array.isArray(cand.wireSnap)) {
            const scoredTie = tied.map((s) => ({
              ...s,
              full: teleFullPromptScore(s.att, cand.wireSnap, cand.wire.format),
            }));
            scoredTie.sort(
              (a, b) => b.full.matched - a.full.matched || a.full.symDiff - b.full.symDiff
            );
            if (scoredTie[0].full.matched > scoredTie[1].full.matched) {
              chosen = scoredTie[0];
            }
          }
          if (!chosen && preferredScopeKey) {
            const scoped = tied.filter((s) => s.att.scopeKey === preferredScopeKey);
            if (scoped.length === 1) chosen = scoped[0];
            else if (scoped.length > 1) tied = scoped;
          }
          const first = tied[0].att;
          const sameRoom =
            first.scopeKey && tied.every(({ att }) => att.scopeKey === first.scopeKey);
          if (!chosen && cand.wire.format === 'gemini') {
            const samePrompt =
              tied.every(({ att }) => att.seqHash === first.seqHash) ||
              [...first.geminiSeqHashes].some((hash) =>
                tied.every(({ att }) => att.geminiSeqHashes.has(hash))
              );
            if (sameRoom && samePrompt) {
              chosen = tied.reduce((a, b) => (a.att.attempt > b.att.attempt ? a : b));
            }
          }
          if (!chosen) {
            // A later exact match for one retry cannot identify this other response.
            if (sameRoom && cand.key) {
              for (const { att } of tied) (att.tiedResponseKeys ??= new Set()).add(cand.key);
            }
            for (const { att } of tied) ambiguousAttemptIds.add(att.attempt);
            sawAmbiguous = true;
            ambiguousEntries.add(i);
            continue;
          }
        }
      }
      if (chosen && isPass2ScaleMismatch(chosen.att, cand)) {
        scaleMismatchIndices.add(i);
        continue;
      }
      // Finalized attempts still compete on rescans but cannot win a fallback match.
      if (chosen && !chosen.att.loggedUnavailable && !chosen.att.tiedResponseKeys?.has(cand.key)) {
        const id = chosen.att.attempt;
        if (!anchoredByAttempt.has(id)) anchoredByAttempt.set(id, []);
        anchoredByAttempt.get(id).push({ idx: i, att: chosen.att, overlap: chosen.overlap });
      }
    }

    for (const [attId, list] of anchoredByAttempt.entries()) {
      if (list.length === 1) {
        assigned.set(list[0].idx, list[0].att);
        remainingAttempts.delete(attId);
      } else {
        list.sort((a, b) => b.overlap - a.overlap);
        if (list[0].overlap > list[1].overlap) {
          assigned.set(list[0].idx, list[0].att);
          remainingAttempts.delete(attId);
        } else {
          const topOverlap = list[0].overlap;
          const topList = list.filter((x) => x.overlap === topOverlap);
          if (topOverlap >= 6 && topList.every((x) => Array.isArray(wireEntries[x.idx]?.wireSnap))) {
            const scoredTie = topList.map((x) => ({
              ...x,
              full: teleFullPromptScore(
                x.att,
                wireEntries[x.idx].wireSnap,
                wireEntries[x.idx].wire.format
              ),
            }));
            scoredTie.sort(
              (a, b) => b.full.matched - a.full.matched || a.full.symDiff - b.full.symDiff
            );
            if (scoredTie[0].full.matched > scoredTie[1].full.matched) {
              assigned.set(scoredTie[0].idx, scoredTie[0].att);
              remainingAttempts.delete(attId);
              continue;
            }
          }
          sawAmbiguous = true;
          ambiguousAttemptIds.add(attId);
          for (const item of list) ambiguousEntries.add(item.idx);
        }
      }
    }

    let scaleMismatchCount = 0;
    for (const idx of scaleMismatchIndices) {
      if (!assigned.has(idx)) scaleMismatchCount += 1;
    }

    return { assigned, ambiguousEntries, ambiguousAttemptIds, sawAmbiguous, scaleMismatchCount };
  };

  const collectInteractionPolls = (entries) => {
    const pollsById = new Map();
    const pollIndices = new Set();
    for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
      const entry = entries[idx];
      if (!entry || typeof entry !== 'object') continue;
      if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) continue;
      if (typeof entry.status === 'number' && entry.status >= 400) continue;
      const hasBody =
        entry.body != null &&
        (typeof entry.body === 'object' || (typeof entry.body === 'string' && entry.body.trim().length > 0));
      if (hasBody) {
        const obj = teleSafeJsonParse(entry.body);
        if (extractWireMessages(obj)?.messages.length) continue;
      }
      const parsed = parseServerUsage(entry.response);
      if (!teleIsInteractionPollCandidate(entry, parsed)) continue;
      const id = parsed.responseId || teleExtractInteractionIdFromUrl(entry.url);
      if (!id) continue;
      pollIndices.add(idx);
      const slot = pollsById.get(id) || { completed: null, pending: false, latestEntry: null };
      slot.latestEntry = entry;
      if (parsed.pending) {
        slot.pending = true;
      } else {
        const normalizedUsage = parsed.responseId ? parsed : { ...parsed, responseId: id };
        const prev = slot.completed;
        if (
          !prev ||
          normalizedUsage.evidence === 'reported' ||
          prev.usage.evidence !== 'reported'
        ) {
          slot.completed = { entry, usage: normalizedUsage };
        }
      }
      pollsById.set(id, slot);
    }
    return { pollsById, pollIndices };
  };

  async function harvestDeferredInteractions() {
    if (!isTelemetryActive() || permissionState !== 'granted' || pendingAttempts.size === 0) return;
    if (!api || typeof api.getFetchLogs !== 'function') return;
    try {
      const logs = await api.getFetchLogs();
      if (!Array.isArray(logs) || !isTelemetryActive()) return;
      for (let idx = logs.length - 1; idx >= 0; idx -= 1) {
        const entry = logs[idx];
        if (!entry || typeof entry !== 'object') continue;
        if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) continue;
        if (typeof entry.status === 'number' && entry.status >= 400) continue;
        const obj = teleSafeJsonParse(entry.body);
        const wire = extractWireMessages(obj);
        if (!wire?.messages.length) continue;
        const usage = parseServerUsage(entry.response);
        const interId = usage.responseId || teleExtractInteractionIdFromUrl(entry.url);
        if (
          !interId ||
          deferredInteractions.has(interId) ||
          !(
            usage.pending ||
            (usage.evidence !== 'reported' && teleIsInteractionRequest(entry, obj, usage))
          )
        ) {
          continue;
        }
        const wireSnap = teleSnapshotMessages(wire.messages);
        setBounded(
          deferredInteractions,
          interId,
          {
            wire,
            wireSnap,
            wireSeqHash: teleSeqHash(wireSnap),
            wireMergedHash: teleSeqHash(teleCollapseLeadSystemSnap(wireSnap)),
            wireAnchors: teleBuildAttemptAnchors(wireSnap),
            postTs: Number.isFinite(entry?.timestamp) ? entry.timestamp : null,
            entry,
          },
          MAX_DEFERRED_INTERACTIONS
        );
      }
    } catch {
      // Non-fatal
    }
  }

  function scheduleDeferredHarvest() {
    if (scheduleFn || disposed || !isTelemetryActive() || permissionState !== 'granted') return;
    clearHarvestTimers();
    for (const delayMs of [4000, 12000]) {
      const h = setTimeout(() => {
        harvestTimers.delete(h);
        void harvestDeferredInteractions();
      }, delayMs);
      if (h && typeof h === 'object' && typeof h.unref === 'function') {
        h.unref();
      }
      harvestTimers.add(h);
    }
  }

  async function snapshotWatermark(prefetchedLogs = null) {
    if (!api || typeof api.getFetchLogs !== 'function') return;
    try {
      const logs = Array.isArray(prefetchedLogs) ? prefetchedLogs : await api.getFetchLogs();
      if (!Array.isArray(logs)) return;
      const { pollsById } = collectInteractionPolls(logs);
      const activeCompletedKeys = new Set();
      for (let idx = logs.length - 1; idx >= 0; idx -= 1) {
        const entry = logs[idx];
        if (!entry || typeof entry !== 'object') continue;
        if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) continue;
        if (typeof entry.status === 'number' && entry.status >= 400) continue;
        const obj = teleSafeJsonParse(entry.body);
        const wire = extractWireMessages(obj);
        if (!wire?.messages.length) continue;
        let parsed = parseServerUsage(entry.response);
        const interId = parsed.responseId || teleExtractInteractionIdFromUrl(entry.url);
        if (
          interId &&
          (parsed.pending ||
            (parsed.evidence !== 'reported' && teleIsInteractionRequest(entry, obj, parsed)))
        ) {
          const poll = pollsById.get(interId);
          if (poll?.completed) {
            parsed = poll.completed.usage;
          } else if (parsed.pending || poll?.pending) {
            const wireSnap = teleSnapshotMessages(wire.messages);
            setBounded(
              deferredInteractions,
              interId,
              {
                wire,
                wireSnap,
                wireSeqHash: teleSeqHash(wireSnap),
                wireMergedHash: teleSeqHash(teleCollapseLeadSystemSnap(wireSnap)),
                wireAnchors: teleBuildAttemptAnchors(wireSnap),
                postTs: Number.isFinite(entry?.timestamp) ? entry.timestamp : null,
                entry,
              },
              MAX_DEFERRED_INTERACTIONS
            );
            continue;
          }
        }
        if (parsed.pending) continue;
        const key = entryKey(entry, parsed);
        activeCompletedKeys.add(key);
        if (!consumedResponses.has(key)) {
          markSeenKey(seenResponses, key, MAX_SEEN_HARD_CAP);
        }
      }
      pruneSeenMap(seenResponses, activeCompletedKeys, MAX_SEEN_RESPONSES, MAX_SEEN_HARD_CAP);
    } catch {
      // Non-fatal
    }
  }

  async function requestPermission() {
    if (disposed || !api || typeof api.getFetchLogs !== 'function') {
      permissionState = 'unavailable';
      return false;
    }
    if (permissionState === 'granted') {
      return true;
    }
    const epoch = configEpoch;
    try {
      if (typeof api.requestPluginPermission === 'function') {
        const granted = await api.requestPluginPermission('fetchLogs');
        if (disposed || epoch !== configEpoch) return false;
        if (!granted) {
          permissionState = 'denied';
          return false;
        }
      }
      const probe = await api.getFetchLogs();
      if (disposed || epoch !== configEpoch) return false;
      if (probe === null) {
        permissionState = 'denied';
        return false;
      }
      permissionState = 'granted';
      if (pendingAttempts.size === 0) {
        await snapshotWatermark(probe);
      }
      return true;
    } catch {
      permissionState = 'denied';
      return false;
    }
  }

  function trackRebase(scopeKey, outcome, requestReason, ttlSeconds, nowMs) {
    if (REBASE_HISTORY_SKIPS.has(outcome) || REBASE_HISTORY_SKIPS.has(requestReason)) return null;

    let prev = rebaseHistory.get(scopeKey);
    if (prev && ttlSeconds > 0 && nowMs - prev.at >= ttlSeconds * 1000) prev = null;

    if (outcome === 'auto_rebase' && requestReason !== 'implicit_ttl_expired') {
      setBounded(rebaseHistory, scopeKey, { gap: 0, at: nowMs }, MAX_SCOPES);
      if (!prev) return null;
      return prev.gap === 0 ? 'consecutive' : 'alternating';
    }

    // Only one successful, non-rebase turn can bridge two rebases.
    if (prev?.gap === 0 && ['fast_path', 'relocated', 'frozen_noise_ignored'].includes(outcome)) {
      setBounded(rebaseHistory, scopeKey, { gap: 1, at: nowMs }, MAX_SCOPES);
    } else {
      rebaseHistory.delete(scopeKey);
    }
    return null;
  }

  function sameAttemptSnap(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i].role !== b[i].role || a[i].fp !== b[i].fp || a[i].pin !== b[i].pin) return false;
    }
    return true;
  }

  function observeOutbound({
    scopeKey,
    charIdx,
    chatIdx,
    messages,
    outcome = 'unknown',
    requestReason = null,
    settings,
    prevScopeState = null,
    scopeStateUpdatedAt = null,
  }) {
    if (settings) configure(settings);
    if (isBadgeActive()) rememberScope(charIdx, chatIdx, scopeKey);
    const room = getRoomId(scopeKey);
    const uploadInfo = { outcome, requestReason, rebasePattern: null };
    if (!masterEnabled || disposed) {
      return { room, attempt: null, outbound: null, uploadInfo };
    }
    const nowMs = nowFn();
    uploadInfo.rebasePattern = trackRebase(
      scopeKey,
      outcome,
      requestReason,
      settings?.implicitTtlSeconds,
      nowMs
    );
    pruneAttempts(nowMs);
    const snap = teleSnapshotMessages(messages);
    const prev =
      previousOutbound.get(scopeKey) ??
      (prevScopeState?.frozenSentPrefix?.length ? assembleBaselineMessages(prevScopeState) : null);
    const outbound = compareOutboundPrefix(prev, snap);
    const parseBadgeAttempt = (badgeId) => {
      if (typeof badgeId !== 'string') return null;
      const parsed = Number(badgeId.slice(badgeId.lastIndexOf(':') + 1));
      return Number.isInteger(parsed) ? parsed : null;
    };
    const priorScopeAttempt =
      latestAttemptByScope.get(scopeKey) ??
      parseBadgeAttempt(lastOutboundByScope.get(scopeKey)?.badgeId) ??
      null;
    const isReentrantDivergent =
      outcome === 'reentrant_own_output_sealed' &&
      outbound?.prefixCharPct != null &&
      outbound.prefixCharPct < 50;
    if (outcome === 'recent_replay' || outcome === 'reentrant_own_output_sealed') {
      if (isTelemetryActive()) {
        const latestId = priorScopeAttempt;
        let reusablePending = null;
        if (isReentrantDivergent) {
          reusablePending =
            [...pendingAttempts.values()]
              .reverse()
              .find(
                (cand) =>
                  cand.reentrantDivergent === true &&
                  cand.scopeKey === scopeKey &&
                  cand.prevScopeAttempt === latestId &&
                  !cand.loggedUnavailable &&
                  !cand.chatId &&
                  sameAttemptSnap(cand.snap, snap)
              ) || null;
        } else {
          const latestPending = latestId != null ? pendingAttempts.get(latestId) : null;
          if (
            latestPending &&
            !latestPending.loggedUnavailable &&
            !latestPending.chatId &&
            sameAttemptSnap(latestPending.snap, snap)
          ) {
            reusablePending = latestPending;
          }
        }
        if (reusablePending) {
          reusablePending.startedAt = nowMs;
          const parentAttempt =
            reusablePending.prevScopeAttempt != null &&
            reusablePending.prevScopeAttempt !== reusablePending.attempt
              ? reusablePending.prevScopeAttempt
              : null;
          return {
            room: reusablePending.room,
            attempt: reusablePending.attempt,
            parentAttempt,
            outbound,
            uploadInfo,
          };
        }
      } else {
        const prevSnap = previousOutbound.get(scopeKey);
        const localOut = lastOutboundByScope.get(scopeKey);
        if (prevSnap && localOut && !localOut.keysBound && sameAttemptSnap(prevSnap, snap)) {
          const reusedAttempt = Number(localOut.badgeId.slice(localOut.badgeId.lastIndexOf(':') + 1));
          const attempt = Number.isFinite(reusedAttempt) ? reusedAttempt : attemptSeq;
          const parentAttempt =
            priorScopeAttempt != null && priorScopeAttempt !== attempt ? priorScopeAttempt : null;
          return {
            room,
            attempt,
            parentAttempt,
            outbound,
            uploadInfo,
          };
        }
      }
    }
    if (!isReentrantDivergent) {
      setBounded(previousOutbound, scopeKey, snap, MAX_SNAPSHOT_ROOMS);
    }

    attemptSeq += 1;
    const badgeId = `${sessionNonce}:${attemptSeq}`;
    if (!isReentrantDivergent) {
      setBounded(
        lastOutboundByScope,
        scopeKey,
        { badgeId, outbound, keysBound: false },
        MAX_SNAPSHOT_ROOMS
      );
    }

    if (isTelemetryActive()) {
      const mergedSnap = teleCollapseLeadSystemSnap(snap);
      const geminiForms = TELE_GEMINI_JOINERS.map((joiner) => teleCollapseRoles(mergedSnap, joiner));
      if (mergedSnap !== snap) {
        for (const joiner of TELE_GEMINI_JOINERS) {
          const form = teleCollapseRoles(snap, joiner);
          if (form.length < snap.length) geminiForms.push(form);
        }
      }
      const attempt = {
        attempt: attemptSeq,
        reentrantDivergent: isReentrantDivergent,
        prevScopeAttempt: priorScopeAttempt,
        prevScopeUpdatedAt:
          typeof prevScopeState?.updatedAt === 'string' ? prevScopeState.updatedAt : null,
        scopeStateUpdatedAt:
          typeof scopeStateUpdatedAt === 'string' ? scopeStateUpdatedAt : null,
        badgeId,
        room,
        scopeKey,
        startedAt: nowMs,
        uploadInfo,
        autoUploadLogs: settings?.autoUploadLogs === true && settings.debugLogging !== false,
        outbound,
        snap,
        seqHash: teleSeqHash(snap),
        mergedSeqHash: teleSeqHash(mergedSnap),
        geminiSeqHashes: new Set(geminiForms.map(teleSeqHash)),
        geminiAnchors: geminiForms.map(teleBuildAttemptAnchors),
        anchors: teleBuildAttemptAnchors(snap),
        openAIForms: new Map(),
        chatId: null,
        msgKey: null,
        loggedUnavailable: false,
        coexistedConcurrentScope: false,
      };
      for (const form of teleOpenAIForms(snap, mergedSnap)) {
        const hash = teleSeqHash(form);
        if (hash !== attempt.seqHash && !attempt.openAIForms.has(hash)) {
          attempt.openAIForms.set(hash, teleBuildAttemptAnchors(form));
        }
      }
      setBounded(pendingAttempts, attempt.attempt, attempt, MAX_PENDING_ATTEMPTS);
      if (countIndependentPendingScopes() > 1) {
        for (const att of pendingAttempts.values()) {
          if (!att.loggedUnavailable && !att.reentrantDivergent) {
            att.coexistedConcurrentScope = true;
          }
        }
      }
      if (!isReentrantDivergent) {
        latestAttemptByScope.set(scopeKey, attempt.attempt);
      }
      scheduleDeferredHarvest();
    }
    const parentAttempt =
      priorScopeAttempt != null && priorScopeAttempt !== attemptSeq ? priorScopeAttempt : null;
    return { room, attempt: attemptSeq, parentAttempt, outbound, uploadInfo };
  }

  function notifyCacheUsage(att, entry) {
    if (!entry || !onCacheUsageLogged || !isTelemetryActive()) return;
    void Promise.resolve()
      .then(() =>
        onCacheUsageLogged({
          ...entry.details,
          ...att.uploadInfo,
          scopeKey: att.scopeKey,
          autoUploadLogs: att.autoUploadLogs,
          outboundPrefixCharPct: att.outbound?.prefixCharPct,
        })
      )
      .catch(() => {});
  }

  // Keep the first useful scan when a retry sees only previously rejected responses.
  function matchDiagRank(d) {
    if (d.timePass) return 4 + d.maxOverlap;
    if (d.wireShapes.length) return 3;
    if (d.unparsed.total || d.skippedPending) return 2;
    return d.total ? 1 : 0;
  }

  let inFlightFinalizers = null;

  function countIndependentPendingScopes() {
    const scopes = new Set();
    for (const att of pendingAttempts.values()) {
      if (!att.loggedUnavailable && !att.reentrantDivergent) {
        scopes.add(att.scopeKey);
      }
    }
    return scopes.size;
  }

  function hasRecentOtherScopeResolution(targetScopeKey, signalTrigger, nowMs) {
    for (const [scopeKey, info] of recentResolvedScopes.entries()) {
      if (nowMs - info.atMs > PAIRED_HOOK_WINDOW_MS) {
        recentResolvedScopes.delete(scopeKey);
        continue;
      }
      if (scopeKey !== targetScopeKey && info.trigger !== signalTrigger) {
        return true;
      }
    }
    return false;
  }

  function pickFallbackPendingAttempt() {
    let newest = null;
    for (const att of pendingAttempts.values()) {
      if (!att.loggedUnavailable) newest = att;
    }
    if (!newest) return [...pendingAttempts.values()].at(-1) || null;
    if (newest.reentrantDivergent && newest.prevScopeAttempt != null) {
      const parent = pendingAttempts.get(newest.prevScopeAttempt);
      if (
        parent &&
        !parent.loggedUnavailable &&
        !parent.reentrantDivergent &&
        parent.scopeKey === newest.scopeKey
      ) {
        return parent;
      }
    }
    return newest;
  }

  const isFetchBodyUnavailableDiag = (diag) => {
    const u = diag?.unparsed;
    if (!diag || diag.parsedWire !== 0 || !u || !(u.empty > 0)) return false;
    if (u.empty === u.total) return true;
    return (
      u.empty >= 3 &&
      u.empty * 10 >= u.total * 9 &&
      u.other === 1 &&
      (u.input || 0) === 0 &&
      (u.prompt_chat || 0) === 0 &&
      u.emptyHasUrl === u.empty &&
      u.emptyWithResponse === u.empty
    );
  };

  async function finalizeTargetUnavailable({
    targetAttemptId,
    preferredScopeKey,
    pendingMatchedAttempts,
    baseNoMatchReason,
    ambiguousAttemptIds,
    epoch,
  }) {
    if (pendingAttempts.size === 0) return;
    let target;
    if (targetAttemptId != null) {
      target = pendingAttempts.get(targetAttemptId);
      if (!target || target.loggedUnavailable) return;
    } else if (preferredScopeKey) {
      const targetId = latestAttemptByScope.get(preferredScopeKey);
      target = targetId ? pendingAttempts.get(targetId) : null;
      if (!target || target.loggedUnavailable) return;
    } else {
      target = pickFallbackPendingAttempt();
      if (!target || target.loggedUnavailable) return;
    }
    target.loggedUnavailable = true;
    const targetAmbiguous = Boolean(ambiguousAttemptIds?.has(target.attempt));
    const targetNoMatchReason = targetAmbiguous ? 'ambiguous' : baseNoMatchReason;
    const effectiveNoMatchReason =
      targetNoMatchReason === 'fetch_body_unavailable' &&
      target.matchDiag &&
      !isFetchBodyUnavailableDiag(target.matchDiag)
        ? 'no_matching_fetch_log'
        : targetNoMatchReason;
    const reason = pendingMatchedAttempts.has(target.attempt) ? 'stream_pending' : effectiveNoMatchReason;
    target.unavailableReason = reason || null;
    const matchDiagToLog =
      reason === 'stream_pending' && target.matchDiag?.pendingDiag
        ? (({ pendingDiag: _pd, ...rest }) => rest)(target.matchDiag)
        : target.matchDiag;
    if (isTelemetryActive() && epoch === configEpoch && storage) {
      const logged = await storage
        .appendLog('info', 'response.cache_usage', {
          v: VERSION,
          room: target.room,
          attempt: target.attempt,
          evidence: 'unavailable',
          matchDiag: matchDiagToLog,
          reason,
          hitPct: null,
          promptTokens: null,
          cachedTokens: null,
        })
        .catch(() => {});
      if (!targetAmbiguous && !target.reentrantDivergent && isTelemetryActive() && epoch === configEpoch) {
        await storage
          .updateStats((st) => {
            if (target.attempt >= lastStatsAttempt) {
              lastStatsAttempt = target.attempt;
              st.lastServerEvidence = 'unavailable';
              st.lastServerUnavailableReason = reason || null;
              st.lastServerModel = null;
              st.lastServerHitPct = null;
              st.lastServerPromptTokens = null;
              st.lastServerCachedTokens = null;
              st.lastServerCostUsd = null;
            }
          })
          .catch(() => {});
      }
      if (
        !target.reentrantDivergent &&
        isDomBadge(target) &&
        isBadgeActive() &&
        epoch === configEpoch
      ) {
        const badgeRef = {
          badgeId: target.badgeId,
          chatId: target.chatId,
          msgKey: target.msgKey,
          scopeHash: hashText(target.scopeKey),
          evidence: 'unavailable',
          permission: permissionState,
          hitPct: null,
          prefixPct: target.outbound?.prefixCharPct ?? null,
          cachedTokens: null,
          promptTokens: null,
          estTokens: target.outbound?.estTokens ?? null,
          missHint: null,
          unavailableReason: reason || null,
        };
        const state = domBadgeState.get(getBadgeIdentity(badgeRef));
        upsertBadge(badgeRef, { peekMobile: state?.expanded !== false });
      }
      if (!target.reentrantDivergent && storage && typeof storage.deleteWireSnapshot === 'function') {
        await storage.deleteWireSnapshot(target.scopeKey).catch(() => {});
      }
      notifyCacheUsage(target, logged);
    }
  }

  async function runScan({
    preferredScopeKey = null,
    finalizeUnavailable = false,
    trigger = 'manual',
    targetAttemptId = null,
  } = {}) {
    if (!isTelemetryActive()) return { ok: false, reason: 'disabled', matched: 0 };
    if (permissionState !== 'granted') {
      return { ok: false, reason: permissionState, matched: 0 };
    }
    if (!api || typeof api.getFetchLogs !== 'function') {
      permissionState = 'unavailable';
      return { ok: false, reason: 'unavailable', matched: 0 };
    }
    const epoch = configEpoch;
    if (scanInFlight) {
      if (finalizeUnavailable && inFlightFinalizers) {
        inFlightFinalizers.push({ preferredScopeKey, targetAttemptId, epoch });
      }
      return scanInFlight;
    }

    inFlightFinalizers = finalizeUnavailable ? [{ preferredScopeKey, targetAttemptId, epoch }] : [];
    const finalizers = inFlightFinalizers;
    scanInFlight = (async () => {
      try {
        const rawLogs = await api.getFetchLogs();
        if (!isTelemetryActive() || epoch !== configEpoch) {
          return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: 0 };
        }
        if (rawLogs === null) {
          permissionState = 'denied';
          lastScanReason = 'denied';
          return { ok: false, reason: 'denied', matched: 0 };
        }

        const nowMs = nowFn();
        pruneAttempts(nowMs);
        const scanAttemptSeq = attemptSeq;

        const entries = Array.isArray(rawLogs) ? rawLogs : [];
        const scan = {
          total: entries.length,
          skippedOwn: 0,
          skippedHttp: 0,
          skippedSeen: 0,
          skippedPending: 0,
          parsedWire: 0,
          unparsed: { total: 0, input: 0, prompt_chat: 0, empty: 0, other: 0 },
          trigger,
        };
        let matchedCount = 0;
        let sawAmbiguous = false;

        // Collect all unseen completed wire candidates oldest-to-newest,
        // deduplicating identical response keys within this scan and reserving
        // attempts whose exact wire request is still streaming.
        const { pollsById, pollIndices } = collectInteractionPolls(entries);
        if (pollsById.size > 0) scan.deferredPolls = pollsById.size;
        if (deferredInteractions.size > 0) scan.deferredCached = deferredInteractions.size;
        const pairedInteractionIds = new Set();
        const knownInteractionIdsInScan = new Set();
        const wireEntries = [];
        const pendingWireEntries = [];
        const scanKeys = new Set();
        const activeCompletedKeys = new Set();
        const reservedPendingAttempts = new Set();
        for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
          const entry = entries[idx];
          if (!entry || typeof entry !== 'object') continue;
          if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) {
            scan.skippedOwn += 1;
            continue;
          }
          if (typeof entry.status === 'number' && entry.status >= 400) {
            scan.skippedHttp += 1;
            continue;
          }

          const obj = teleSafeJsonParse(entry.body);
          const wire = extractWireMessages(obj);
          if (!wire?.messages.length) {
            if (pollIndices.has(idx)) {
              const pollParsed = parseServerUsage(entry.response);
              const pollId = pollParsed.responseId || teleExtractInteractionIdFromUrl(entry.url);
              if (pollId && (knownInteractionIdsInScan.has(pollId) || deferredInteractions.has(pollId))) {
                const cached = deferredInteractions.get(pollId);
                const pollSlot = pollsById.get(pollId);
                if (
                  cached &&
                  pollSlot?.completed &&
                  pollSlot.completed.entry === entry &&
                  !pairedInteractionIds.has(pollId)
                ) {
                  pairedInteractionIds.add(pollId);
                  scan.parsedWire += 1;
                  const resolvedUsage = pollSlot.completed.usage;
                  const ts =
                    cached.postTs ?? (Number.isFinite(entry?.timestamp) ? entry.timestamp : null);
                  const key = entryKey(entry, resolvedUsage);
                  activeCompletedKeys.add(key);
                  if (consumedResponses.has(key) || seenResponses.has(key) || scanKeys.has(key)) {
                    scan.skippedSeen += 1;
                    continue;
                  }
                  scanKeys.add(key);
                  wireEntries.push({
                    entry,
                    wire: cached.wire,
                    usage: resolvedUsage,
                    key,
                    wireSnap: cached.wireSnap,
                    wireSeqHash: cached.wireSeqHash,
                    wireMergedHash: cached.wireMergedHash,
                    wireAnchors: cached.wireAnchors,
                    ts,
                  });
                }
                continue;
              }
            }
            if (isOwnSystemOnePayload(obj)) {
              scan.skippedOwn += 1;
              scan.skippedOwnPayload = (scan.skippedOwnPayload || 0) + 1;
              continue;
            }
            const counts = scan.unparsed;
            counts.total += 1;
            if (obj && Object.hasOwn(obj, 'input')) {
              counts.input += 1;
              if (Array.isArray(obj.input) && obj.input.some((m) => typeof m?.role === 'string' && m.content != null))
                counts.input_msgs = (counts.input_msgs || 0) + 1;
            } else if (obj && Object.hasOwn(obj, 'prompt_chat')) counts.prompt_chat += 1;
            else if (entry.body == null || (typeof entry.body === 'string' && !entry.body.trim())) {
              counts.empty += 1;
              if (typeof entry.url === 'string' && entry.url.trim()) counts.emptyHasUrl = (counts.emptyHasUrl || 0) + 1;
              const hasResp =
                entry.response != null &&
                (typeof entry.response === 'object' || (typeof entry.response === 'string' && entry.response.trim().length > 0));
              if (hasResp) {
                counts.emptyWithResponse = (counts.emptyWithResponse || 0) + 1;
                const u = parseServerUsage(entry.response);
                if (u.evidence === 'reported') counts.emptyWithUsage = (counts.emptyWithUsage || 0) + 1;
                else if (u.pending) counts.emptyPending = (counts.emptyPending || 0) + 1;
              }
            } else counts.other += 1;
            continue;
          }
          scan.parsedWire += 1;

          const wireSnap = teleSnapshotMessages(wire.messages);
          const wireSeqHash = teleSeqHash(wireSnap);
          const wireMergedHash = teleSeqHash(teleCollapseLeadSystemSnap(wireSnap));
          const wireAnchors = teleBuildAttemptAnchors(wireSnap);
          const ts = Number.isFinite(entry?.timestamp) ? entry.timestamp : null;

          let usage = parseServerUsage(entry.response);
          let effectiveEntry = entry;
          const interId = usage.responseId || teleExtractInteractionIdFromUrl(entry.url);
          if (
            interId &&
            (usage.pending ||
              (usage.evidence !== 'reported' && teleIsInteractionRequest(entry, obj, usage)))
          ) {
            knownInteractionIdsInScan.add(interId);
            setBounded(
              deferredInteractions,
              interId,
              { wire, wireSnap, wireSeqHash, wireMergedHash, wireAnchors, postTs: ts, entry },
              MAX_DEFERRED_INTERACTIONS
            );
            const pollSlot = pollsById.get(interId);
            if (pollSlot?.completed) {
              usage = pollSlot.completed.usage;
              effectiveEntry = pollSlot.completed.entry;
              pairedInteractionIds.add(interId);
            } else if (pollSlot?.pending && !usage.pending) {
              usage = { ...usage, pending: true, reason: 'stream_pending' };
            }
          }

          if (usage.pending) {
            scan.skippedPending += 1;
            pendingWireEntries.push({
              wire, wireSnap, wireSeqHash, wireMergedHash, ts,
              wireAnchors,
            });
            for (const att of pendingAttempts.values()) {
              if (
                withinAttemptTime(att, ts) &&
                matchesExact(att, wire.format, wireSeqHash, wireMergedHash)
              ) {
                reservedPendingAttempts.add(att.attempt);
              }
            }
            continue;
          }

          const key = entryKey(effectiveEntry, usage);
          activeCompletedKeys.add(key);
          if (consumedResponses.has(key) || seenResponses.has(key) || scanKeys.has(key)) {
            scan.skippedSeen += 1;
            continue;
          }
          scanKeys.add(key);

          wireEntries.push({
            entry: effectiveEntry,
            wire,
            usage,
            key,
            wireSnap,
            wireSeqHash,
            wireMergedHash,
            wireAnchors,
            ts,
          });
        }

        const pendingMatchedAttempts = new Set();
        let pendingResolution = null;
        if (pendingWireEntries.length) {
          pendingResolution = resolveCandidates(pendingWireEntries, preferredScopeKey, new Set());
          for (const att of pendingResolution.assigned.values()) pendingMatchedAttempts.add(att.attempt);
        }

        const resolution = resolveCandidates(wireEntries, preferredScopeKey, reservedPendingAttempts);
        if (resolution.scaleMismatchCount > 0) {
          scan.skippedScaleMismatch = (scan.skippedScaleMismatch || 0) + resolution.scaleMismatchCount;
        }
        if (resolution.sawAmbiguous) sawAmbiguous = true;

        const matchDiag = (att, { includePending = true } = {}) => {
          const diag = { ...scan, timePass: 0, attAnchors: att.anchors.size, maxOverlap: 0, wireShapes: [] };
          for (let i = wireEntries.length - 1; i >= 0; i -= 1) {
            const owner = resolution.assigned.get(i);
            if (owner && owner !== att) continue;
            const { wire, wireSnap, ts, key } = wireEntries[i];
            if (!owner && !withinAmbiguousWatermark(att, key)) continue;
            if (!owner && diag.wireShapes.length < 3) {
              diag.wireShapes.push([wire.format, wireSnap.length, teleLeadSystemCount(wireSnap)]);
            }
            if (!withinAttemptTime(att, ts)) continue;
            diag.timePass += 1;
            diag.maxOverlap = Math.max(diag.maxOverlap, teleAnchorOverlap(att, wireEntries[i]));
          }
          if (
            includePending &&
            pendingWireEntries.length > 0 &&
            pendingResolution &&
            !pendingMatchedAttempts.has(att.attempt)
          ) {
            let timePass = 0;
            let exact = 0;
            let maxOverlap = 0;
            let ambiguous = 0;
            let claimed = 0;
            const shapes = [];
            for (let i = pendingWireEntries.length - 1; i >= 0; i -= 1) {
              const cand = pendingWireEntries[i];
              const owner = pendingResolution.assigned.get(i);
              const fallbackBlocked =
                cand.wire.messages.length === 2 &&
                ['openai', 'gemini', 'anthropic'].includes(cand.wire.format);
              if (!owner && shapes.length < 3) {
                shapes.push([
                  cand.wire.format,
                  cand.wire.messages.length,
                  teleLeadSystemCount(cand.wire.messages),
                ]);
              }
              if (!withinAttemptTime(att, cand.ts)) continue;
              const isExact = matchesExact(att, cand.wire.format, cand.wireSeqHash, cand.wireMergedHash);
              const ov = teleAnchorOverlap(att, cand);
              if (owner && owner !== att) {
                if (isExact || (!fallbackBlocked && ov >= 2)) claimed += 1;
                continue;
              }
              timePass += 1;
              if (isExact) exact += 1;
              if (ov > maxOverlap) maxOverlap = ov;
              if (pendingResolution.ambiguousEntries.has(i) && (isExact || (!fallbackBlocked && ov >= 2))) {
                ambiguous += 1;
              }
            }
            diag.pendingDiag = {
              timePass,
              exact,
              maxOverlap,
              ...(ambiguous > 0 ? { ambiguous } : {}),
              ...(claimed > 0 ? { claimed } : {}),
              shapes,
            };
          }
          return diag;
        };
        const comparePendingDiag = (a, b) => {
          const ta = [
            a ? 1 : 0,
            a?.exact || 0,
            a?.ambiguous || 0,
            a?.claimed || 0,
            a?.maxOverlap || 0,
            a?.timePass || 0,
          ];
          const tb = [
            b ? 1 : 0,
            b?.exact || 0,
            b?.ambiguous || 0,
            b?.claimed || 0,
            b?.maxOverlap || 0,
            b?.timePass || 0,
          ];
          for (let i = 0; i < ta.length; i += 1) {
            if (ta[i] !== tb[i]) return ta[i] - tb[i];
          }
          return 0;
        };
        const assigned = new Set(resolution.assigned.values());
        for (const att of pendingAttempts.values()) {
          if (assigned.has(att) || att.loggedUnavailable) continue;
          const diag = matchDiag(att);
          const prevDiag = att.matchDiag;
          const rank = matchDiagRank(diag);
          const prevRank = prevDiag ? matchDiagRank(prevDiag) : -1;
          const emptyUsage = diag.unparsed?.emptyWithUsage || 0;
          const prevEmptyUsage = prevDiag?.unparsed?.emptyWithUsage || 0;
          const pendingCmp = comparePendingDiag(diag.pendingDiag, prevDiag?.pendingDiag);
          const scaleMismatch = diag.skippedScaleMismatch || 0;
          const prevScaleMismatch = prevDiag?.skippedScaleMismatch || 0;
          if (
            !prevDiag ||
            rank > prevRank ||
            (rank === prevRank &&
              (emptyUsage > prevEmptyUsage ||
                (emptyUsage === prevEmptyUsage &&
                  (pendingCmp > 0 ||
                    (pendingCmp === 0 && scaleMismatch > prevScaleMismatch)))))
          ) {
            att.matchDiag = diag;
          }
        }

        // Mark completed non-ambiguous unmatched entries as seen so auxiliary/stale logs
        // can never be stolen by a subsequent turn.
        for (let i = 0; i < wireEntries.length; i += 1) {
          if (!resolution.assigned.has(i) && !resolution.ambiguousEntries.has(i)) {
            markSeenKey(seenResponses, wireEntries[i].key, MAX_SEEN_HARD_CAP);
          } else if (resolution.ambiguousEntries.has(i)) {
            const key = wireEntries[i].key;
            if (key && !ambiguousWatermarks.has(key)) {
              setBounded(ambiguousWatermarks, key, scanAttemptSeq, MAX_SEEN_HARD_CAP);
            }
          }
        }

        for (let i = 0; i < wireEntries.length; i += 1) {
          const att = resolution.assigned.get(i);
          if (!att) continue;
          if (!isTelemetryActive() || epoch !== configEpoch) {
            return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
          }

          const { wire, usage, key, wireSnap, ts } = wireEntries[i];
          const prev = previousWire.get(att.scopeKey);
          let prior = prev && prev.throughAttempt === att.prevScopeAttempt ? prev.snap : null;
          let priorEmittedDiffSeg =
            prev &&
            prev.throughAttempt === att.prevScopeAttempt &&
            Number.isInteger(prev.emittedDiffSeg) &&
            prev.emittedDiffSeg > 0
              ? prev.emittedDiffSeg
              : null;
          let priorBridgedZero = Boolean(
            prev && prev.throughAttempt === att.prevScopeAttempt && prev.bridgedZero
          );
          if (
            !prev &&
            att.prevScopeAttempt == null &&
            att.prevScopeUpdatedAt &&
            storage &&
            typeof storage.getWireSnapshot === 'function'
          ) {
            const persisted = await storage.getWireSnapshot(att.scopeKey).catch(() => null);
            if (!isTelemetryActive() || epoch !== configEpoch) {
              return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
            }
            if (
              persisted &&
              persisted.throughUpdatedAt === att.prevScopeUpdatedAt &&
              Array.isArray(persisted.snap)
            ) {
              prior = persisted.snap;
              priorEmittedDiffSeg =
                Number.isInteger(persisted.emittedDiffSeg) && persisted.emittedDiffSeg > 0
                  ? persisted.emittedDiffSeg
                  : null;
              priorBridgedZero = Boolean(persisted.bridgedZero);
            }
          }

          seenResponses.delete(key);
          ambiguousWatermarks.delete(key);
          markSeenKey(consumedResponses, key, MAX_CONSUMED_HARD_CAP);
          pendingAttempts.delete(att.attempt);
          if (!att.reentrantDivergent) {
            setBounded(recentResolvedScopes, att.scopeKey, { atMs: nowMs, trigger }, MAX_SCOPES);
          }
          matchedCount += 1;

          const model = usage.model || wire.model || null;
          const wireAtMs = Number.isFinite(ts) ? ts : att.startedAt;
          const wireComp = compareOutboundPrefix(prior, wireSnap);
          const advances = !att.reentrantDivergent && (!prev || att.attempt > prev.throughAttempt);
          const nextWireSnap = usage.promptTokens === 0 ? prior : wireSnap;
          const prevMatched = Boolean(
            prev && prior && prev.throughAttempt === att.prevScopeAttempt && !att.reentrantDivergent
          );
          const prevModelSame =
            prevMatched && prev.model && model ? prev.model === model : null;
          const prevCacheRead =
            prevMatched && typeof prev.hitPct === 'number' ? prev.hitPct > 0 : null;
          const prevGapSec =
            prevMatched && Number.isFinite(prev.atMs) && Number.isFinite(wireAtMs)
              ? Math.max(0, Math.round((wireAtMs - prev.atMs) / 1000))
              : null;
          const emittedPrefixCharPct =
            wireComp.prefixCharPct != null &&
            att.outbound?.prefixCharPct != null &&
            att.outbound.prefixCharPct - wireComp.prefixCharPct >= 5
              ? att.outbound.prefixCharPct
              : null;
          const emittedToWireFirstDiff = computeEmittedToWireFirstDiff(att.snap, wireSnap, wire.format);
          const isZeroPrompt = usage.promptTokens === 0;
          const canBridge = isZeroPrompt && prevMatched;
          const nextEmittedDiffSeg = isZeroPrompt
            ? (prior ? priorEmittedDiffSeg : null)
            : (emittedToWireFirstDiff?.seg ?? null);
          const nextBridgedZero = isZeroPrompt ? Boolean(prior) : false;
          if (advances) {
            // A zero-token response bridges consecutive attempts, never a missing wire.
            setBounded(previousWire, att.scopeKey, {
              throughAttempt: att.attempt,
              snap: nextWireSnap,
              emittedDiffSeg: nextEmittedDiffSeg,
              bridgedZero: nextBridgedZero,
              model: isZeroPrompt ? (canBridge ? prev.model : null) : model,
              hitPct: isZeroPrompt
                ? (canBridge ? prev.hitPct : null)
                : usage.evidence === 'reported'
                  ? usage.hitPct
                  : null,
              atMs: isZeroPrompt ? (canBridge ? prev.atMs : null) : wireAtMs,
            }, MAX_SNAPSHOT_ROOMS);
          }

          const wireCompactLowerBound = Boolean(wireComp.firstDiff?.compact);
          const compactWireTrustedOut =
            wireCompactLowerBound &&
            !priorBridgedZero &&
            Number.isFinite(att.outbound?.prefixCharPct) &&
            (!emittedToWireFirstDiff || emittedToWireFirstDiff.seg > wireComp.firstDiff.seg) &&
            (!priorEmittedDiffSeg || priorEmittedDiffSeg > wireComp.firstDiff.seg) &&
            (wireComp.prefixCharPct == null || att.outbound.prefixCharPct > wireComp.prefixCharPct);
          const badgePrefixPct = compactWireTrustedOut
            ? att.outbound.prefixCharPct
            : (wireComp.prefixCharPct ?? att.outbound?.prefixCharPct ?? null);
          const loggedEmittedPrefixCharPct = compactWireTrustedOut
            ? att.outbound.prefixCharPct
            : emittedPrefixCharPct;

          const missHint = classifyCacheMissHint({
            evidence: usage.evidence,
            hitPct: usage.hitPct ?? null,
            wirePrefixCharPct: wireComp.prefixCharPct,
            prevModelSame,
            prevGapSec,
            prevCacheRead,
            wirePinSegs: wireComp.pinSegs ?? null,
            wirePinMoved: wireComp.pinMoved,
            wireFirstDiff: wireComp.firstDiff,
            emittedToWireFirstDiff,
          });
          const unavailableReason =
            usage.evidence === 'reported' ? null : usage.reason || null;
          const hasBoundIdentity = isDomBadge(att);
          const completedBadge = {
            badgeId: att.badgeId,
            ...(att.chatId ? { chatId: att.chatId } : {}),
            ...(att.msgKey ? { msgKey: att.msgKey } : {}),
            ...(att.scopeKey ? { scopeHash: hashText(att.scopeKey) } : {}),
            evidence: usage.evidence,
            permission: permissionState,
            hitPct: usage.hitPct ?? null,
            prefixPct: badgePrefixPct,
            cachedTokens: usage.cachedTokens ?? null,
            promptTokens: usage.promptTokens ?? null,
            estTokens: att.outbound?.estTokens ?? null,
            ...(missHint ? { missHint } : {}),
            ...(unavailableReason ? { unavailableReason } : {}),
            keysBound: hasBoundIdentity,
          };
          // Publish completed badge synchronously right alongside pendingAttempts.delete()
          // so a scoped chat output listener firing during async storage writes never misses it.
          if (advances) setBounded(lastCompletedByScope, att.scopeKey, completedBadge, MAX_SNAPSHOT_ROOMS);
          if (hasBoundIdentity && isBadgeActive() && epoch === configEpoch) {
            // Refresh an active preview without reopening a pill closed by a tap or timeout.
            const state = domBadgeState.get(getBadgeIdentity(completedBadge));
            upsertBadge(
              { ...completedBadge, missHint: missHint || null, unavailableReason },
              { peekMobile: state?.expanded !== false }
            );
          }

          const payload = {
            v: VERSION,
            room: att.room,
            attempt: att.attempt,
            format: usage.format || wire.format,
            model,
            evidence: usage.evidence,
            ...(usage.reason ? { reason: usage.reason } : {}),
            ...(usage.evidence === 'unavailable'
              ? {
                  matchDiag: {
                    ...matchDiag(att, { includePending: false }),
                    ...(usage.respShape ? { respShape: usage.respShape } : {}),
                  },
                }
              : {}),
            promptTokens: usage.promptTokens ?? null,
            cachedTokens: usage.cachedTokens ?? null,
            cacheWriteTokens: usage.cacheWriteTokens ?? null,
            completionTokens: usage.completionTokens ?? null,
            reasoningTokens: usage.reasoningTokens ?? null,
            hitPct: usage.hitPct ?? null,
            ...(missHint ? { missHint } : {}),
            costUsd: usage.costUsd ?? null,
            wireSegs: wireComp.segCount,
            wirePinCount: wireComp.pinCount,
            ...(wireComp.pinSegs ? { wirePinSegs: wireComp.pinSegs } : {}),
            wirePrefixCharPct: wireComp.prefixCharPct,
            ...(loggedEmittedPrefixCharPct !== null
              ? { emittedPrefixCharPct: loggedEmittedPrefixCharPct }
              : {}),
            ...(compactWireTrustedOut ? { effectivePrefixCharPct: badgePrefixPct } : {}),
            ...(prevModelSame !== null ? { prevModelSame } : {}),
            ...(prevCacheRead !== null ? { prevCacheRead } : {}),
            ...(prevGapSec !== null ? { prevGapSec } : {}),
            wireFirstDiff: wireComp.firstDiff,
            emittedToWireFirstDiff,
          };

          if (isTelemetryActive() && epoch === configEpoch && storage) {
            const logged = await storage.appendLog('info', 'response.cache_usage', payload).catch(() => {});
            if (!isTelemetryActive() || epoch !== configEpoch) {
              return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
            }
            if (!att.reentrantDivergent) {
              await storage
                .updateStats((st) => {
                  const updateLatest = att.attempt >= lastStatsAttempt;
                  if (updateLatest) {
                    lastStatsAttempt = att.attempt;
                    st.lastServerEvidence = usage.evidence;
                    st.lastServerUnavailableReason = unavailableReason;
                    st.lastServerModel = model;
                  }
                  if (usage.evidence === 'reported') {
                    st.serverUsageCount = (st.serverUsageCount || 0) + 1;
                    st.serverPromptTokens = (st.serverPromptTokens || 0) + usage.promptTokens;
                    st.serverCachedTokens = (st.serverCachedTokens || 0) + usage.cachedTokens;
                    if (Number.isSafeInteger(usage.cacheWriteTokens)) {
                      st.serverCacheWriteTokens =
                        (st.serverCacheWriteTokens || 0) + usage.cacheWriteTokens;
                    }
                    if (updateLatest) {
                      st.lastServerHitPct = usage.hitPct;
                      st.lastServerPromptTokens = usage.promptTokens;
                      st.lastServerCachedTokens = usage.cachedTokens;
                      st.lastServerCostUsd = usage.costUsd ?? null;
                    }
                  } else if (updateLatest) {
                    st.lastServerHitPct = null;
                    st.lastServerPromptTokens = usage.promptTokens ?? null;
                    st.lastServerCachedTokens = null;
                    st.lastServerCostUsd = null;
                  }
                })
                .catch(() => {});
            }
            if (advances) {
              if (nextWireSnap && att.scopeStateUpdatedAt && typeof storage.saveWireSnapshot === 'function') {
                await storage
                  .saveWireSnapshot(att.scopeKey, {
                    throughUpdatedAt: att.scopeStateUpdatedAt,
                    savedAt: nowMs,
                    snap: nextWireSnap,
                    ...(nextEmittedDiffSeg != null ? { emittedDiffSeg: nextEmittedDiffSeg } : {}),
                    ...(nextBridgedZero ? { bridgedZero: true } : {}),
                  })
                  .catch(() => {});
              } else if (typeof storage.deleteWireSnapshot === 'function') {
                await storage.deleteWireSnapshot(att.scopeKey).catch(() => {});
              }
            }
            notifyCacheUsage(att, logged);
          }
        }

        pruneSeenMap(seenResponses, activeCompletedKeys, MAX_SEEN_RESPONSES, MAX_SEEN_HARD_CAP);
        pruneSeenMap(ambiguousWatermarks, activeCompletedKeys, MAX_SEEN_RESPONSES, MAX_SEEN_HARD_CAP);
        pruneSeenMap(consumedResponses, activeCompletedKeys, MAX_CONSUMED_RESPONSES, MAX_CONSUMED_HARD_CAP);

        const pending = pendingMatchedAttempts.size > 0;
        const fetchBodyUnavailable = isFetchBodyUnavailableDiag(scan);
        const baseNoMatchReason =
          entries.length === 0
            ? 'empty_logs'
            : fetchBodyUnavailable
              ? 'fetch_body_unavailable'
              : 'no_matching_fetch_log';
        const noMatchReason = sawAmbiguous ? 'ambiguous' : baseNoMatchReason;
        lastScanReason = matchedCount > 0 ? 'ok' : pending ? 'stream_pending' : noMatchReason;

        while (finalizers.length > 0) {
          const req = finalizers.shift();
          if (!isTelemetryActive() || req.epoch !== configEpoch) continue;
          if (req.targetAttemptId == null && matchedCount > 0) continue;
          await finalizeTargetUnavailable({
            targetAttemptId: req.targetAttemptId,
            preferredScopeKey: req.preferredScopeKey,
            pendingMatchedAttempts,
            baseNoMatchReason,
            ambiguousAttemptIds: resolution.ambiguousAttemptIds,
            epoch: req.epoch,
          });
        }

        return { ok: true, reason: lastScanReason, matched: matchedCount, pending };
      } catch {
        lastScanReason = 'scan_error';
        return { ok: false, reason: 'scan_error', matched: 0 };
      } finally {
        scanInFlight = null;
        inFlightFinalizers = null;
      }
    })();

    return scanInFlight;
  }

  function extractScopeFromOutputEvent(event) {
    if (!event || typeof event !== 'object') return null;
    const charIdx = Number.isInteger(event.characterIndex) ? event.characterIndex : -1;
    const chatIdx = Number.isInteger(event.chatIndex) ? event.chatIndex : -1;
    const charId = event.char?.chaId
      ? String(event.char.chaId)
      : charIdx >= 0
        ? `idx_${charIdx}`
        : null;
    const chatId = event.chat?.id
      ? String(event.chat.id)
      : chatIdx >= 0
        ? `chat_${chatIdx}`
        : null;
    if (charId && chatId) return `char:${charId}:chat:${chatId}`;
    return null;
  }

  function extractOutputChatId(event) {
    const msgs = event?.chat?.message;
    const idx = event?.messageIndex;
    if (!Array.isArray(msgs) || !Number.isInteger(idx)) return null;
    const m = msgs[idx];
    if (!m || m.role === 'user' || typeof m.chatId !== 'string') return null;
    const id = m.chatId.trim();
    return SAFE_CHAT_ID_RE.test(id) ? id : null;
  }

  function signalOutput(event = null, initialDelayMs = 0, opts = null) {
    if (disposed || !masterEnabled) return;
    const preferredScopeKey = extractScopeFromOutputEvent(event);
    if (isBadgeActive()) rememberScope(event?.characterIndex, event?.chatIndex, preferredScopeKey);

    const targetId = preferredScopeKey
      ? latestAttemptByScope.get(preferredScopeKey)
      : pendingAttempts.size === 1
        ? pendingAttempts.keys().next().value
        : null;
    const target = targetId ? pendingAttempts.get(targetId) : null;
    const chatId = extractOutputChatId(event);
    if (preferredScopeKey && chatId && isBadgeActive()) {
      const msgKey = `m:${hashText(`${preferredScopeKey}:${chatId}`)}`;
      const identity = { chatId, msgKey, scopeHash: hashText(preferredScopeKey) };
      const completed = lastCompletedByScope.get(preferredScopeKey);
      const localOut = lastOutboundByScope.get(preferredScopeKey);
      if (!target && completed && !completed.keysBound) {
        completed.keysBound = true;
        upsertBadge(
          {
            ...completed,
            ...identity,
            missHint: completed.missHint || null,
            unavailableReason: completed.unavailableReason || null,
          },
          { peekMobile: true }
        );
      } else if (target || (localOut && !localOut.keysBound && localOut.badgeId !== completed?.badgeId)) {
        const source = target || localOut;
        if (target) {
          target.chatId = chatId;
          target.msgKey = msgKey;
        } else {
          localOut.keysBound = true;
        }
        upsertBadge(
          {
            badgeId: source.badgeId,
            ...identity,
            evidence: 'unavailable',
            permission: permissionState,
            hitPct: null,
            prefixPct: source.outbound?.prefixCharPct ?? null,
            cachedTokens: null,
            promptTokens: null,
            estTokens: source.outbound?.estTokens ?? null,
            missHint: null,
            unavailableReason: target?.unavailableReason || null,
          },
          { peekMobile: true }
        );
      }
    }

    // Unscoped afterRequest and script output still drive usage scans.
    if (
      !isTelemetryActive() ||
      permissionState !== 'granted' ||
      pendingAttempts.size === 0 ||
      (preferredScopeKey && !target)
    ) {
      return;
    }

    const signalTrigger = ['chat_output', 'after_request', 'script_output'].includes(opts?.trigger)
      ? opts.trigger
      : event
        ? 'chat_output'
        : initialDelayMs > 0
          ? 'script_output'
          : 'after_request';
    const nowMs = nowFn();
    const pendingScopeCount = countIndependentPendingScopes();
    const fallbackCandidate =
      !preferredScopeKey && pendingScopeCount === 1
        ? target || pickFallbackPendingAttempt()
        : null;
    const ambiguousUnscoped =
      !preferredScopeKey &&
      (pendingScopeCount > 1 ||
        Boolean(fallbackCandidate?.coexistedConcurrentScope) ||
        Boolean(
          fallbackCandidate &&
            hasRecentOtherScopeResolution(fallbackCandidate.scopeKey, signalTrigger, nowMs)
        ));
    const allowFinalizeUnavailable = !ambiguousUnscoped;
    const timerKey =
      preferredScopeKey || (allowFinalizeUnavailable && target ? target.scopeKey : 'global');
    clearTimerForKey(timerKey);
    const delays =
      initialDelayMs > 0
        ? [initialDelayMs, initialDelayMs + 900, initialDelayMs + 2400]
        : DEFERRED_SCAN_DELAYS_MS;

    const epoch = configEpoch;
    const watchedAttemptId = preferredScopeKey
      ? target?.attempt ?? null
      : allowFinalizeUnavailable
        ? target?.attempt ??
          (pendingAttempts.size > 0 ? pickFallbackPendingAttempt()?.attempt ?? null : null)
        : null;
    const trackedAttemptIds =
      watchedAttemptId == null
        ? [...pendingAttempts.values()]
            .filter((att) => !att.loggedUnavailable)
            .map((att) => att.attempt)
        : null;
    const runStep = async (stepIdx) => {
      if (!isTelemetryActive() || epoch !== configEpoch) return;
      const isLast = stepIdx >= delays.length - 1;
      const res = await runScan({
        preferredScopeKey,
        finalizeUnavailable: isLast && allowFinalizeUnavailable,
        targetAttemptId: watchedAttemptId,
        trigger: signalTrigger,
      });
      const targetResolved =
        watchedAttemptId != null
          ? !pendingAttempts.has(watchedAttemptId)
          : trackedAttemptIds
            ? trackedAttemptIds.every((id) => {
                const att = pendingAttempts.get(id);
                return !att || att.loggedUnavailable;
              })
            : res.matched > 0 || pendingAttempts.size === 0;
      if (
        !isTelemetryActive() ||
        epoch !== configEpoch ||
        targetResolved ||
        isLast ||
        permissionState !== 'granted'
      ) {
        return;
      }
      const nextDelay = Math.max(50, delays[stepIdx + 1] - delays[stepIdx]);
      schedule(() => runStep(stepIdx + 1), nextDelay, timerKey);
    };

    if (delays[0] === 0) {
      void runStep(0);
      return;
    }
    schedule(() => runStep(0), delays[0], timerKey);
  }

  function configure(settings) {
    if (!settings || typeof settings !== 'object') return;
    const prevActive = isTelemetryActive();
    const prevBadgeActive = isBadgeActive();
    masterEnabled = settings.enabled !== false;
    telemetryEnabled = settings.serverCacheTelemetry !== false;
    showBadge = settings.showResponseBadge !== false;
    customEndpoint = settings.apiProvider === 'custom' ? resolveApiEndpoint(settings) : '';
    const nextActive = isTelemetryActive();
    const nextBadgeActive = isBadgeActive();
    if (prevActive && !nextActive) {
      configEpoch += 1;
      if (!masterEnabled) clearAllTimers();
      else clearScanTimers();
      pendingAttempts.clear();
      deferredInteractions.clear();
      recentResolvedScopes.clear();
      latestAttemptByScope.clear();
      previousWire.clear();
      lastCompletedByScope.clear();
      void storage?.clearWireSnapshots?.().catch(() => {});
    } else if (!prevActive && nextActive && permissionState === 'granted' && pendingAttempts.size === 0) {
      void snapshotWatermark();
    }
    if (prevBadgeActive !== nextBadgeActive && domPermissionState === 'granted' && rootDoc) {
      if (!nextBadgeActive) {
        configEpoch += 1;
        for (const key of [...timerByKey.keys()]) {
          if (key.startsWith('peek:') || key === 'dom:reconcile') clearTimerForKey(key);
        }
        domBadgeState.clear();
        void stopDomObserver();
        void clearDomBadges();
      } else {
        scheduleDomReconcile(0);
      }
    }
  }

  function resetScope(scopeKey = null) {
    activeScope = null;
    if (scopeKey) {
      clearTimerForKey(scopeKey);
      previousOutbound.delete(scopeKey);
      previousWire.delete(scopeKey);
      rebaseHistory.delete(scopeKey);
      latestAttemptByScope.delete(scopeKey);
      lastOutboundByScope.delete(scopeKey);
      lastCompletedByScope.delete(scopeKey);
      for (const [id, att] of pendingAttempts.entries()) {
        if (att.scopeKey === scopeKey) pendingAttempts.delete(id);
      }
      recentResolvedScopes.delete(scopeKey);
      void storage?.deleteWireSnapshot?.(scopeKey).catch(() => {});
    } else {
      previousOutbound.clear();
      previousWire.clear();
      rebaseHistory.clear();
      pendingAttempts.clear();
      deferredInteractions.clear();
      recentResolvedScopes.clear();
      latestAttemptByScope.clear();
      lastOutboundByScope.clear();
      lastCompletedByScope.clear();
      void storage?.clearWireSnapshots?.().catch(() => {});
    }
  }

  function getStatus() {
    return {
      enabled: isTelemetryActive(),
      showBadge: isBadgeActive(),
      permissionState,
      domPermissionState,
      lastScanReason,
      pendingAttempts: pendingAttempts.size,
      trackedRooms: previousOutbound.size,
      badgeCount: badges.length,
    };
  }

  async function waitForIdle() {
    if (scanInFlight) {
      await scanInFlight.catch(() => {});
    }
  }

  function dispose() {
    disposed = true;
    activeScope = null;
    lastStatsAttempt = 0;
    configEpoch += 1;
    clearAllTimers();
    const docToClear = rootDoc;
    rootDoc = null;
    domBadgeState.clear();
    pendingAttempts.clear();
    deferredInteractions.clear();
    recentResolvedScopes.clear();
    previousOutbound.clear();
    previousWire.clear();
    rebaseHistory.clear();
    latestAttemptByScope.clear();
    lastOutboundByScope.clear();
    lastCompletedByScope.clear();
    seenResponses.clear();
    ambiguousWatermarks.clear();
    consumedResponses.clear();
    return Promise.allSettled([stopDomObserver(), clearDomBadges(docToClear)]);
  }

  return {
    getRoomId,
    observeOutbound,
    signalOutput,
    requestPermission,
    requestDomPermission,
    reconcileDomBadges,
    scanNow: () => runScan({ finalizeUnavailable: false }),
    waitForIdle,
    getStatus,
    configure,
    resetScope,
    dispose,
  };
}
