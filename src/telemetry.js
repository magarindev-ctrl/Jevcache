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
const MAX_SEEN_RESPONSES = 120;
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

function teleCollapseLeadSystemSnap(snap) {
  const leadSys = teleLeadSystemCount(snap);
  if (leadSys <= 1) return snap;
  const mergedText = snap
    .slice(0, leadSys)
    .map((m) => m.text)
    .join('\n\n');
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

function teleCollapseGeminiSnap(snap, joiner = '\n') {
  const base = teleCollapseLeadSystemSnap(snap);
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
      part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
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

  const prevSnap = Array.isArray(previous) && previous[0]?.fp !== undefined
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

  if (diffIdx >= prevSnap.length) {
    diffKind = 'inserted';
    currLen = currSnap[diffIdx]?.text.length || 0;
    role = currSnap[diffIdx]?.role || 'user';
  } else if (diffIdx >= currSnap.length) {
    diffKind = 'removed';
    prevLen = prevSnap[diffIdx]?.text.length || 0;
    role = prevSnap[diffIdx]?.role || 'user';
    for (let j = diffIdx; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
  } else {
    const pm = prevSnap[diffIdx];
    const cm = currSnap[diffIdx];
    prevLen = pm.text.length;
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
    } else {
      offset = teleFirstCharDiff(pm.text, cm.text);
      matchedChars += offset;
      if (offset > 0) {
        matchedTok += estimateTokens(cm.text.slice(0, offset));
      }
      if (diffIdx + 1 < prevSnap.length && prevSnap[diffIdx + 1].fp === cm.fp) {
        diffKind = 'removed';
      } else if (diffIdx + 1 < currSnap.length && currSnap[diffIdx + 1].fp === pm.fp) {
        diffKind = 'inserted';
      } else if (teleIsLeadingTagOnlyDiff(pm.text, cm.text)) {
        diffKind = 'leading_tag_only';
      } else {
        diffKind = 'content_diff';
      }
      prevTailTok = estimateTokens(pm.text.slice(offset));
      for (let j = diffIdx + 1; j < prevSnap.length; j += 1) prevTailTok += prevSnap[j].tok;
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
    return { pending: false, evidence: 'unavailable', reason: 'unrecognized_response' };
  }

  let format = null;
  let model = null;
  let responseId = null;

  // OpenAI / OpenRouter latest usage
  let oaiUsage = null;
  // Gemini / Vertex latest usageMetadata
  let gemUsage = null;
  // Anthropic merged message_start + message_delta usage
  let anthSeen = false;
  const anthUsage = {};

  for (const item of payloads) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.model === 'string' && !model) model = teleSanitizeModel(item.model);
    if (typeof item.modelVersion === 'string' && !model) model = teleSanitizeModel(item.modelVersion);
    if (typeof item.id === 'string' && !responseId) responseId = item.id;
    if (typeof item.responseId === 'string' && !responseId) responseId = item.responseId;

    if (item.usageMetadata && typeof item.usageMetadata === 'object') {
      gemUsage = item.usageMetadata;
      format = 'gemini';
      if (typeof item.modelVersion === 'string') model = teleSanitizeModel(item.modelVersion) || model;
      continue;
    }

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
      if (item.message.usage && typeof item.message.usage === 'object') {
        Object.assign(anthUsage, item.message.usage);
      }
      continue;
    }

    if (item.type === 'message_delta' && item.usage && typeof item.usage === 'object') {
      anthSeen = true;
      format = 'anthropic';
      Object.assign(anthUsage, item.usage);
      continue;
    }

    if (item.type === 'message' && item.usage && typeof item.usage === 'object') {
      anthSeen = true;
      format = 'anthropic';
      Object.assign(anthUsage, item.usage);
      continue;
    }

    if (item.usage && typeof item.usage === 'object') {
      if (
        item.usage.input_tokens !== undefined &&
        item.usage.prompt_tokens === undefined &&
        (item.usage.cache_read_input_tokens !== undefined ||
          item.usage.cache_creation_input_tokens !== undefined ||
          item.stop_reason !== undefined)
      ) {
        anthSeen = true;
        format = 'anthropic';
        Object.assign(anthUsage, item.usage);
      } else {
        oaiUsage = item.usage;
        format = 'openai';
      }
    }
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
    return { pending: false, evidence: 'unavailable', reason: 'usage_missing', format, model };
  }

  const measured =
    promptTokens !== null &&
    promptTokens > 0 &&
    cachedTokens !== null &&
    cachedTokens >= 0 &&
    cachedTokens <= promptTokens;

  return {
    pending: false,
    format: format || 'openai',
    model,
    responseId,
    promptTokens,
    cachedTokens,
    cacheWriteTokens,
    completionTokens,
    reasoningTokens,
    costUsd,
    hitPct: measured ? Math.round((cachedTokens * 1000) / promptTokens) / 10 : null,
    evidence: measured ? 'reported' : 'unavailable',
    ...(measured ? {} : { reason: 'cached_tokens_missing' }),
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
export function extractWireMessages(body) {
  const obj = teleSafeJsonParse(body);
  if (!obj || typeof obj !== 'object') return null;
  if (obj.state && Array.isArray(obj.questions)) return null;

  const model = teleSanitizeModel(obj.model);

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
          (m) => Array.isArray(m?.content) && m.content.some((b) => b && b.type === 'tool_result')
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
            messages.push({
              role: 'system',
              content: typeof blk.text === 'string' ? blk.text : '',
              ...(blk.cache_control ? { cache_control: blk.cache_control } : {}),
            });
          }
        }
      }
    }
    for (const m of obj.messages) {
      if (!m || typeof m !== 'object') continue;
      messages.push({
        role: String(m.role || 'user'),
        content: m.content,
        ...(m.cache_control ? { cache_control: m.cache_control } : {}),
        ...(m.cachePoint !== undefined ? { cachePoint: m.cachePoint } : {}),
        ...(Array.isArray(m.multimodals) ? { multimodals: m.multimodals } : {}),
      });
    }
    return { format: isAnthropic ? 'anthropic' : 'openai', model, messages };
  }

  return null;
}

/**
 * Extract normalized prose fingerprints from an assistant message so display-only
 * badge attachment survives character `editdisplay` tag transformations without storing prose.
 */
function isStrongDisplayKey(key) {
  return typeof key === 'string' && (key.startsWith('f:') || key.startsWith('s:'));
}

export function extractDisplayKeys(text) {
  if (typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  const keys = [`f:${hashText(trimmed.replace(/\s+/g, ' '))}`];
  const blockBroken = trimmed
    .replace(/<(thought|thoughts|thinking|think|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<\/?(?:div|p|section|article|header|footer|h[1-6]|li|tr|br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const stripped = blockBroken.replace(/\s+/g, ' ').trim();
  if (stripped.length >= 8) {
    keys.push(`s:${hashText(stripped)}`);
  }
  if (stripped.length >= 48) {
    keys.push(`p:${hashText(`${stripped.slice(0, 32)}|${stripped.slice(-32)}`)}`);
  }
  const sentences = blockBroken
    .split(/[.!?。！？\r\n]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 20)
    .sort((a, b) => b.length - a.length);
  const seenSent = new Set();
  for (const sent of sentences) {
    if (seenSent.size >= 3) break;
    const h = `c:${hashText(sent)}`;
    if (!seenSent.has(h)) {
      seenSent.add(h);
      keys.push(h);
    }
  }
  return keys;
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
      : Number.isSafeInteger(badge.estTokens) && badge.estTokens > 0
        ? `캐시토큰 -/총토큰 ~${badge.estTokens.toLocaleString('en-US')}t`
        : '캐시토큰 -/총토큰 -';

  return `[JC] 캐싱율 ${hitText} , 프리픽스 ${prefixText}, ${tokText}`;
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

/**
 * Format the left-bottom aligned `[JC]` cache summary badge HTML (used for `display`
 * degraded fallback when `mainDom` permission is unavailable or denied).
 */
export function formatResponseBadgeHtml(badge) {
  const label = formatResponseBadgeLabel(badge);
  if (!label) return '';
  return (
    '\n\n<div style="display:flex;justify-content:flex-start;">' +
    `<span style="${badgeStyle(badge, 'pc')}">${label}</span></div>`
  );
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
  let roomSeq = 0;
  const sessionNonce = hashText(`${nowFn()}:${Math.random()}`);

  const roomIds = new Map();
  const previousOutbound = new Map();
  const previousWire = new Map();
  const rebaseHistory = new Map();
  const pendingAttempts = new Map();
  const latestAttemptByScope = new Map();
  const lastOutboundByScope = new Map();
  const lastCompletedByScope = new Map();
  const seenResponses = new Map();
  const timers = new Set();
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
  let loaded = false;
  const isDomBadge = (b) => typeof b?.chatId === 'string' && SAFE_CHAT_ID_RE.test(b.chatId);
  const needsDisplayFallback = () =>
    isBadgeActive() &&
    (!loaded || badges.length > 0) &&
    (domPermissionState === 'denied' || domPermissionState === 'unavailable');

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

  const clearScanTimers = () => {
    for (const [key, handle] of timerByKey.entries()) {
      if (key.startsWith('peek:') || key === 'dom:reconcile') continue;
      timerByKey.delete(key);
      timers.delete(handle);
      if (clearTimerFn) clearTimerFn(handle);
      else clearTimeout(handle);
    }
  };

  const clearAllTimers = () => {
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
            const existingStrong = new Set(
              badges.flatMap((b) => (Array.isArray(b.keys) ? b.keys.filter(isStrongDisplayKey) : []))
            );
            for (const raw of stored) {
              if (!raw || typeof raw !== 'object') continue;
              const rawKeys = Array.isArray(raw.keys) ? raw.keys : [];
              const cleanKeys = rawKeys.filter(
                (k) => typeof k === 'string' && !k.startsWith('h:') && !k.startsWith('t:')
              );
              const rawChatId =
                typeof raw.chatId === 'string' && SAFE_CHAT_ID_RE.test(raw.chatId)
                  ? raw.chatId
                  : null;
              const rawMsgKey =
                typeof raw.msgKey === 'string' && raw.msgKey.startsWith('m:') ? raw.msgKey : null;
              if (cleanKeys.length === 0 && !rawChatId) continue;
              const strong = cleanKeys.filter(isStrongDisplayKey);
              if (
                (raw.badgeId && existingIds.has(raw.badgeId)) ||
                (rawMsgKey && existingMsgKeys.has(rawMsgKey)) ||
                (!rawMsgKey && strong.some((k) => existingStrong.has(k)))
              ) {
                continue;
              }
              const normalized = {
                ...raw,
                keys: cleanKeys,
                ...(rawChatId ? { chatId: rawChatId } : {}),
                ...(rawMsgKey ? { msgKey: rawMsgKey } : {}),
              };
              delete normalized.attempt;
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
  void ensureBadgesLoaded().then(() => {
    loaded = true;
  });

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
            typeof chatText.getParent === 'function' ? await chatText.getParent() : chatText;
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

  const upsertBadge = (entry, { peekMobile = false } = {}) => {
    if (!isBadgeActive()) return;
    if (!entry) return;
    const entryKeys = Array.isArray(entry.keys) ? entry.keys : [];
    const entryChatId =
      typeof entry.chatId === 'string' && SAFE_CHAT_ID_RE.test(entry.chatId) ? entry.chatId : null;
    const entryMsgKey =
      typeof entry.msgKey === 'string' && entry.msgKey.startsWith('m:') ? entry.msgKey : null;
    const entryScopeHash =
      typeof entry.scopeHash === 'string' && entry.scopeHash.length > 0 ? entry.scopeHash : null;
    if (entryKeys.length === 0 && !entryChatId) return;

    const entryStrong = entryKeys.filter(isStrongDisplayKey);
    const idx = badges.findIndex((b) => {
      if (entryMsgKey && b.msgKey && entryMsgKey !== b.msgKey) return false;
      if (entry.badgeId && b.badgeId && b.badgeId === entry.badgeId) return true;
      if (entryMsgKey && b.msgKey && b.msgKey === entryMsgKey) return true;
      if (entryStrong.length === 0 || !Array.isArray(b.keys)) return false;
      return b.keys.some((k) => isStrongDisplayKey(k) && entryStrong.includes(k));
    });
    const mergedEntry = {
      ...entry,
      keys: entryKeys,
      ...(entryChatId ? { chatId: entryChatId } : {}),
      ...(entryMsgKey ? { msgKey: entryMsgKey } : {}),
      ...(entryScopeHash ? { scopeHash: entryScopeHash } : {}),
    };
    if (idx >= 0) {
      badges[idx] = {
        ...badges[idx],
        ...mergedEntry,
        keys: [...new Set([...(badges[idx].keys || []), ...entryKeys])],
      };
    } else {
      badges.unshift(mergedEntry);
      if (badges.length > MAX_BADGE_ENTRIES) badges.length = MAX_BADGE_ENTRIES;
    }
    persistBadges();
    const storedEntry = idx >= 0 ? badges[idx] : mergedEntry;
    const identityKey = getBadgeIdentity(storedEntry);
    if (peekMobile && identityKey && isDomBadge(storedEntry)) {
      if (!domBadgeState.has(identityKey)) mobile = null;
      triggerMobilePeek(identityKey);
    }
    if (domPermissionState === 'granted' && rootDoc) {
      if (badges.some(isDomBadge)) scheduleDomReconcile(0);
      else if (observerStart || domObserver || resizeHandler || domPillRegistry.size) {
        void stopDomObserver();
        void clearDomBadges();
      }
    }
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

  const matchesExact = (att, format, wireSeqHash, wireMergedHash) =>
    att.seqHash === wireSeqHash ||
    att.mergedSeqHash === wireMergedHash ||
    (format === 'gemini' && att.geminiSeqHashes.has(wireSeqHash));

  const resolveCandidates = (wireEntries, preferredScopeKey, reservedPendingAttempts) => {
    const remainingAttempts = new Map(pendingAttempts);
    const assigned = new Map();
    const ambiguousEntries = new Set();
    let sawAmbiguous = false;

    // Pass 1: exact / collapsed-exact matches ALWAYS beat anchored fallbacks.
    const exactByAttempt = new Map();
    for (let i = 0; i < wireEntries.length; i += 1) {
      const cand = wireEntries[i];
      const matches = [...remainingAttempts.values()].filter(
        (att) =>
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
          for (const m of matches) remainingAttempts.delete(m.attempt);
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
        for (const item of list) ambiguousEntries.add(item.idx);
      }
    }

    // Exclude streaming requests and older exact retries from this scan's fallback only.
    for (const attId of reservedPendingAttempts) remainingAttempts.delete(attId);

    // Pass 2: multi-anchor fallback strictly requires >= 2 independent matching anchors.
    const anchoredByAttempt = new Map();
    for (let i = 0; i < wireEntries.length; i += 1) {
      if (assigned.has(i) || ambiguousEntries.has(i)) continue;
      const cand = wireEntries[i];
      if (cand.wireAnchors.size < 2) continue;

      const scored = [];
      for (const att of remainingAttempts.values()) {
        if (att.loggedUnavailable) continue;
        if (!withinAttemptTime(att, cand.ts)) continue;
        let overlap = 0;
        for (const a of cand.wireAnchors) {
          if (att.anchors.has(a)) overlap += 1;
        }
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
          if (preferredScopeKey) {
            const scoped = tied.filter((s) => s.att.scopeKey === preferredScopeKey);
            if (scoped.length === 1) chosen = scoped[0];
            else if (scoped.length > 1) tied = scoped;
          }
          if (!chosen && cand.wire.format === 'gemini') {
            const first = tied[0].att;
            const sameRoom =
              first.scopeKey && tied.every(({ att }) => att.scopeKey === first.scopeKey);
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
            sawAmbiguous = true;
            ambiguousEntries.add(i);
            continue;
          }
        }
      }
      if (chosen) {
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
          sawAmbiguous = true;
          for (const item of list) ambiguousEntries.add(item.idx);
        }
      }
    }

    return { assigned, ambiguousEntries, sawAmbiguous };
  };

  async function snapshotWatermark(prefetchedLogs = null) {
    if (!api || typeof api.getFetchLogs !== 'function') return;
    try {
      const logs = Array.isArray(prefetchedLogs) ? prefetchedLogs : await api.getFetchLogs();
      if (!Array.isArray(logs)) return;
      for (const entry of logs) {
        if (!entry || typeof entry !== 'object') continue;
        if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) continue;
        const parsed = parseServerUsage(entry.response);
        if (parsed.pending) continue;
        setBounded(seenResponses, entryKey(entry, parsed), true, MAX_SEEN_RESPONSES);
      }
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

  function observeOutbound({
    scopeKey,
    charIdx,
    chatIdx,
    messages,
    outcome = 'unknown',
    requestReason = null,
    settings,
    prevScopeState = null,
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
    setBounded(previousOutbound, scopeKey, snap, MAX_SNAPSHOT_ROOMS);

    attemptSeq += 1;
    const badgeId = `${sessionNonce}:${attemptSeq}`;
    setBounded(
      lastOutboundByScope,
      scopeKey,
      { badgeId, outbound, keysBound: false },
      MAX_SNAPSHOT_ROOMS
    );

    if (isTelemetryActive()) {
      const mergedSnap = teleCollapseLeadSystemSnap(snap);
      const attempt = {
        attempt: attemptSeq,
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
        geminiSeqHashes: new Set(
          TELE_GEMINI_JOINERS.map((joiner) => teleSeqHash(teleCollapseGeminiSnap(mergedSnap, joiner)))
        ),
        anchors: teleBuildAttemptAnchors(snap),
        displayKeys: null,
        chatId: null,
        msgKey: null,
        loggedUnavailable: false,
      };
      setBounded(pendingAttempts, attempt.attempt, attempt, MAX_PENDING_ATTEMPTS);
      latestAttemptByScope.set(scopeKey, attempt.attempt);
    }
    return { room, attempt: attemptSeq, outbound, uploadInfo };
  }

  function notifyCacheUsage(att, entry) {
    if (!entry || !onCacheUsageLogged || !isTelemetryActive()) return;
    void Promise.resolve()
      .then(() =>
        onCacheUsageLogged({
          ...entry.details,
          ...att.uploadInfo,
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

  async function runScan({ preferredScopeKey = null, finalizeUnavailable = false, trigger = 'manual' } = {}) {
    if (!isTelemetryActive()) return { ok: false, reason: 'disabled', matched: 0 };
    if (permissionState !== 'granted') {
      return { ok: false, reason: permissionState, matched: 0 };
    }
    if (!api || typeof api.getFetchLogs !== 'function') {
      permissionState = 'unavailable';
      return { ok: false, reason: 'unavailable', matched: 0 };
    }
    if (scanInFlight) return scanInFlight;

    const epoch = configEpoch;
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
        let sawPending = false;
        let sawAmbiguous = false;

        // Collect all unseen completed wire candidates oldest-to-newest,
        // deduplicating identical response keys within this scan and reserving
        // attempts whose exact wire request is still streaming.
        const wireEntries = [];
        const scanKeys = new Set();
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
            if (obj?.state && Array.isArray(obj.questions)) {
              scan.skippedOwn += 1;
              continue;
            }
            const counts = scan.unparsed;
            counts.total += 1;
            if (obj && Object.hasOwn(obj, 'input')) counts.input += 1;
            else if (obj && Object.hasOwn(obj, 'prompt_chat')) counts.prompt_chat += 1;
            else if (entry.body == null || (typeof entry.body === 'string' && !entry.body.trim())) counts.empty += 1;
            else counts.other += 1;
            continue;
          }
          scan.parsedWire += 1;

          const wireSnap = teleSnapshotMessages(wire.messages);
          const wireSeqHash = teleSeqHash(wireSnap);
          const wireMergedHash = teleSeqHash(teleCollapseLeadSystemSnap(wireSnap));
          const ts = Number.isFinite(entry?.timestamp) ? entry.timestamp : null;

          const usage = parseServerUsage(entry.response);
          if (usage.pending) {
            scan.skippedPending += 1;
            sawPending = true;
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

          const key = entryKey(entry, usage);
          if (seenResponses.has(key) || scanKeys.has(key)) {
            scan.skippedSeen += 1;
            continue;
          }
          scanKeys.add(key);

          wireEntries.push({
            entry,
            wire,
            usage,
            key,
            wireSnap,
            wireSeqHash,
            wireMergedHash,
            wireAnchors: teleBuildAttemptAnchors(wireSnap),
            ts,
          });
        }

        const resolution = resolveCandidates(wireEntries, preferredScopeKey, reservedPendingAttempts);
        if (resolution.sawAmbiguous) sawAmbiguous = true;

        const matchDiag = (att) => {
          const diag = { ...scan, timePass: 0, attAnchors: att.anchors.size, maxOverlap: 0, wireShapes: [] };
          for (let i = wireEntries.length - 1; i >= 0; i -= 1) {
            const owner = resolution.assigned.get(i);
            if (owner && owner !== att) continue;
            const { wire, wireSnap, wireAnchors, ts } = wireEntries[i];
            if (!owner && diag.wireShapes.length < 3) {
              diag.wireShapes.push([wire.format, wireSnap.length, teleLeadSystemCount(wireSnap)]);
            }
            if (!withinAttemptTime(att, ts)) continue;
            diag.timePass += 1;
            let overlap = 0;
            for (const a of wireAnchors) if (att.anchors.has(a)) overlap += 1;
            diag.maxOverlap = Math.max(diag.maxOverlap, overlap);
          }
          return diag;
        };
        const assigned = new Set(resolution.assigned.values());
        for (const att of pendingAttempts.values()) {
          if (assigned.has(att) || att.loggedUnavailable) continue;
          const diag = matchDiag(att);
          if (!att.matchDiag || matchDiagRank(diag) > matchDiagRank(att.matchDiag)) {
            att.matchDiag = diag;
          }
        }

        // Mark completed non-ambiguous unmatched entries as seen so auxiliary/stale logs
        // can never be stolen by a subsequent turn.
        for (let i = 0; i < wireEntries.length; i += 1) {
          if (!resolution.assigned.has(i) && !resolution.ambiguousEntries.has(i)) {
            setBounded(seenResponses, wireEntries[i].key, true, MAX_SEEN_RESPONSES);
          }
        }

        for (let i = 0; i < wireEntries.length; i += 1) {
          const att = resolution.assigned.get(i);
          if (!att) continue;
          if (!isTelemetryActive() || epoch !== configEpoch) {
            return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
          }

          const { wire, usage, key, wireSnap } = wireEntries[i];
          setBounded(seenResponses, key, true, MAX_SEEN_RESPONSES);
          pendingAttempts.delete(att.attempt);
          matchedCount += 1;

          const prevWireSnap = previousWire.get(att.scopeKey) || null;
          const wireComp = compareOutboundPrefix(prevWireSnap, wireSnap);
          if (usage.promptTokens !== 0) {
            setBounded(previousWire, att.scopeKey, wireSnap, MAX_SNAPSHOT_ROOMS);
          }

          const emittedCmp = compareOutboundPrefix(att.snap, wireSnap);
          const hostConsolidatedLeadSys =
            teleLeadSystemCount(att.snap) > 1 && teleLeadSystemCount(wireSnap) === 1;
          const collapsedLead =
            emittedCmp.firstDiff && hostConsolidatedLeadSys
              ? teleCollapseLeadSystemSnap(att.snap)
              : null;
          let emittedToWireFirstDiff = collapsedLead
            ? compareOutboundPrefix(collapsedLead, wireSnap).firstDiff
            : emittedCmp.firstDiff;
          if (wire.format === 'gemini' && emittedToWireFirstDiff) {
            // Keep the longest matching wire prefix so sibling edits remain visible.
            for (const joiner of TELE_GEMINI_JOINERS) {
              const normalized = teleCollapseGeminiSnap(collapsedLead || att.snap, joiner);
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

          const model = usage.model || wire.model || null;
          const hasBoundIdentity = Boolean(
            (att.displayKeys && att.displayKeys.length > 0) || att.chatId
          );
          const completedBadge = {
            badgeId: att.badgeId,
            ...(att.chatId ? { chatId: att.chatId } : {}),
            ...(att.msgKey ? { msgKey: att.msgKey } : {}),
            ...(att.scopeKey ? { scopeHash: hashText(att.scopeKey) } : {}),
            evidence: usage.evidence,
            permission: permissionState,
            hitPct: usage.hitPct ?? null,
            prefixPct: wireComp.prefixCharPct ?? att.outbound?.prefixCharPct ?? null,
            cachedTokens: usage.cachedTokens ?? null,
            promptTokens: usage.promptTokens ?? null,
            estTokens: att.outbound?.estTokens ?? null,
            keysBound: hasBoundIdentity,
          };
          // Publish completed badge synchronously right alongside pendingAttempts.delete()
          // so a scoped chat output listener firing during async storage writes never misses it.
          setBounded(lastCompletedByScope, att.scopeKey, completedBadge, MAX_SNAPSHOT_ROOMS);
          if (hasBoundIdentity && isBadgeActive() && epoch === configEpoch) {
            // Refresh an active preview without reopening a pill closed by a tap or timeout.
            const state = domBadgeState.get(getBadgeIdentity(completedBadge));
            upsertBadge(
              { ...completedBadge, keys: att.displayKeys || [] },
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
            ...(usage.evidence === 'unavailable' ? { matchDiag: matchDiag(att) } : {}),
            promptTokens: usage.promptTokens ?? null,
            cachedTokens: usage.cachedTokens ?? null,
            cacheWriteTokens: usage.cacheWriteTokens ?? null,
            completionTokens: usage.completionTokens ?? null,
            reasoningTokens: usage.reasoningTokens ?? null,
            hitPct: usage.hitPct ?? null,
            costUsd: usage.costUsd ?? null,
            wireSegs: wireComp.segCount,
            wirePinCount: wireComp.pinCount,
            ...(wireComp.pinSegs ? { wirePinSegs: wireComp.pinSegs } : {}),
            wirePrefixCharPct: wireComp.prefixCharPct,
            wireFirstDiff: wireComp.firstDiff,
            emittedToWireFirstDiff,
          };

          if (isTelemetryActive() && epoch === configEpoch && storage) {
            const logged = await storage.appendLog('info', 'response.cache_usage', payload).catch(() => {});
            if (!isTelemetryActive() || epoch !== configEpoch) {
              return { ok: false, reason: disposed ? 'disposed' : 'disabled', matched: matchedCount };
            }
            await storage
              .updateStats((st) => {
                st.lastServerEvidence = usage.evidence;
                st.lastServerModel = model;
                if (usage.evidence === 'reported') {
                  st.serverUsageCount = (st.serverUsageCount || 0) + 1;
                  st.serverPromptTokens = (st.serverPromptTokens || 0) + usage.promptTokens;
                  st.serverCachedTokens = (st.serverCachedTokens || 0) + usage.cachedTokens;
                  if (Number.isSafeInteger(usage.cacheWriteTokens)) {
                    st.serverCacheWriteTokens =
                      (st.serverCacheWriteTokens || 0) + usage.cacheWriteTokens;
                  }
                  st.lastServerHitPct = usage.hitPct;
                  st.lastServerPromptTokens = usage.promptTokens;
                  st.lastServerCachedTokens = usage.cachedTokens;
                  st.lastServerCostUsd = usage.costUsd ?? null;
                } else {
                  st.lastServerHitPct = null;
                  st.lastServerPromptTokens = usage.promptTokens ?? null;
                  st.lastServerCachedTokens = null;
                  st.lastServerCostUsd = null;
                }
              })
              .catch(() => {});
            notifyCacheUsage(att, logged);
          }
        }

        if (finalizeUnavailable && matchedCount === 0 && pendingAttempts.size > 0) {
          const targetId = preferredScopeKey ? latestAttemptByScope.get(preferredScopeKey) : null;
          const target = targetId ? pendingAttempts.get(targetId) : [...pendingAttempts.values()].at(-1);
          if (target && !target.loggedUnavailable) {
            target.loggedUnavailable = true;
            const reason = sawPending
              ? 'stream_pending'
              : sawAmbiguous
                ? 'ambiguous'
                : entries.length === 0
                  ? 'empty_logs'
                  : 'no_matching_fetch_log';
            lastScanReason = reason;
            if (isTelemetryActive() && epoch === configEpoch && storage) {
              const logged = await storage
                .appendLog('info', 'response.cache_usage', {
                  v: VERSION,
                  room: target.room,
                  attempt: target.attempt,
                  evidence: 'unavailable',
                  matchDiag: target.matchDiag,
                  reason,
                  hitPct: null,
                  promptTokens: null,
                  cachedTokens: null,
                })
                .catch(() => {});
              if (!sawAmbiguous && isTelemetryActive() && epoch === configEpoch) {
                await storage
                  .updateStats((st) => {
                    st.lastServerEvidence = 'unavailable';
                    st.lastServerModel = null;
                    st.lastServerHitPct = null;
                    st.lastServerPromptTokens = null;
                    st.lastServerCachedTokens = null;
                    st.lastServerCostUsd = null;
                  })
                  .catch(() => {});
              }
              notifyCacheUsage(target, logged);
            }
          }
        } else if (matchedCount > 0) {
          lastScanReason = 'ok';
        } else if (entries.length === 0) {
          lastScanReason = 'empty_logs';
        } else if (sawPending) {
          lastScanReason = 'stream_pending';
        } else if (sawAmbiguous) {
          lastScanReason = 'ambiguous';
        }

        return { ok: true, reason: lastScanReason || 'ok', matched: matchedCount, pending: sawPending };
      } catch {
        lastScanReason = 'scan_error';
        return { ok: false, reason: 'scan_error', matched: 0 };
      } finally {
        scanInFlight = null;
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

  function extractOutputMetaFromEvent(event) {
    if (!event || typeof event !== 'object') return { text: '', chatId: null };
    const msgs = event.chat?.message;
    const idx = event.messageIndex;
    if (Array.isArray(msgs) && Number.isInteger(idx) && idx >= 0 && idx < msgs.length) {
      const m = msgs[idx];
      if (m && m.role !== 'user') {
        const text = typeof m.data === 'string' ? m.data : '';
        const rawId = typeof m.chatId === 'string' ? m.chatId.trim() : '';
        const chatId = rawId && SAFE_CHAT_ID_RE.test(rawId) ? rawId : null;
        return { text, chatId };
      }
    }
    return { text: '', chatId: null };
  }

  function signalOutput(event = null, initialDelayMs = 0, fallbackText = '', opts = null) {
    if (disposed || !masterEnabled) return;
    const preferredScopeKey = extractScopeFromOutputEvent(event);
    if (isBadgeActive()) rememberScope(event?.characterIndex, event?.chatIndex, preferredScopeKey);
    const meta = extractOutputMetaFromEvent(event);
    const outText = meta.text || (typeof fallbackText === 'string' ? fallbackText : '');
    const chatId = meta.chatId;
    const msgKey = preferredScopeKey && chatId ? `m:${hashText(`${preferredScopeKey}:${chatId}`)}` : null;
    const scopeHash = preferredScopeKey ? hashText(preferredScopeKey) : null;

    const targetId = preferredScopeKey
      ? latestAttemptByScope.get(preferredScopeKey)
      : pendingAttempts.size === 1
        ? pendingAttempts.keys().next().value
        : null;
    const target = targetId ? pendingAttempts.get(targetId) : null;
    const canBindDisplay =
      Boolean(preferredScopeKey) || Boolean(opts && opts.allowUnscopedDisplayBind === true);

    if ((outText || chatId) && isBadgeActive() && canBindDisplay) {
      const keys = outText ? extractDisplayKeys(outText) : [];
      if (keys.length > 0 || chatId) {
        if (target) {
          target.displayKeys = [...new Set([...(target.displayKeys || []), ...keys])];
          if (chatId) target.chatId = chatId;
          if (msgKey) target.msgKey = msgKey;
          upsertBadge(
            {
              badgeId: target.badgeId,
              ...(target.chatId ? { chatId: target.chatId } : {}),
              ...(target.msgKey ? { msgKey: target.msgKey } : {}),
              ...(scopeHash ? { scopeHash } : {}),
              keys: target.displayKeys,
              evidence: 'unavailable',
              permission: permissionState,
              hitPct: null,
              prefixPct: target.outbound?.prefixCharPct ?? null,
              cachedTokens: null,
              promptTokens: null,
              estTokens: target.outbound?.estTokens ?? null,
            },
            { peekMobile: true }
          );
        } else if (preferredScopeKey) {
          const completed = lastCompletedByScope.get(preferredScopeKey);
          if (completed && !completed.keysBound) {
            completed.keysBound = true;
            if (chatId) completed.chatId = chatId;
            if (msgKey) completed.msgKey = msgKey;
            upsertBadge(
              {
                ...completed,
                ...(chatId ? { chatId } : {}),
                ...(msgKey ? { msgKey } : {}),
                ...(scopeHash ? { scopeHash } : {}),
                keys,
              },
              { peekMobile: true }
            );
          } else {
            const localOut = lastOutboundByScope.get(preferredScopeKey);
            if (localOut && !localOut.keysBound && (!completed || completed.badgeId !== localOut.badgeId)) {
              localOut.keysBound = true;
              upsertBadge(
                {
                  badgeId: localOut.badgeId,
                  ...(chatId ? { chatId } : {}),
                  ...(msgKey ? { msgKey } : {}),
                  ...(scopeHash ? { scopeHash } : {}),
                  keys,
                  evidence: 'unavailable',
                  permission: permissionState,
                  hitPct: null,
                  prefixPct: localOut.outbound?.prefixCharPct ?? null,
                  cachedTokens: null,
                  promptTokens: null,
                  estTokens: localOut.outbound?.estTokens ?? null,
                },
                { peekMobile: true }
              );
            }
          }
        }
      }
    }

    if (!isTelemetryActive() || permissionState !== 'granted' || pendingAttempts.size === 0) return;

    const timerKey = preferredScopeKey || (target ? target.scopeKey : 'global');
    clearTimerForKey(timerKey);
    const delays =
      initialDelayMs > 0
        ? [initialDelayMs, initialDelayMs + 900, initialDelayMs + 2400]
        : DEFERRED_SCAN_DELAYS_MS;

    const epoch = configEpoch;
    const watchedAttemptId = target?.attempt ?? null;
    const runStep = async (stepIdx) => {
      if (!isTelemetryActive() || epoch !== configEpoch) return;
      const isLast = stepIdx >= delays.length - 1;
      const res = await runScan({
        preferredScopeKey,
        finalizeUnavailable: isLast,
        trigger: ['chat_output', 'after_request', 'script_output'].includes(opts?.trigger)
          ? opts.trigger
          : event
            ? 'chat_output'
            : initialDelayMs > 0
              ? 'script_output'
              : 'after_request',
      });
      const targetResolved =
        watchedAttemptId != null
          ? !pendingAttempts.has(watchedAttemptId)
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

  async function decorateDisplay(content, settings = null) {
    if (disposed || typeof content !== 'string' || !content) return content;
    if (settings) configure(settings);
    const allowDisplayFallback = () =>
      domPermissionState === 'denied' || domPermissionState === 'unavailable';
    if (!isBadgeActive() || !allowDisplayFallback()) return content;
    if (content.includes('[JC] 캐싱율')) return content;
    await ensureBadgesLoaded();
    if (disposed || !isBadgeActive() || !allowDisplayFallback() || badges.length === 0) {
      return content;
    }

    const keys = extractDisplayKeys(content);
    if (keys.length === 0) return content;
    const strong = keys.filter(isStrongDisplayKey);
    const pair = keys.filter((k) => k.startsWith('p:'));
    const mid = keys.filter((k) => k.startsWith('c:'));

    if (strong.length > 0) {
      const strongMatches = badges.filter(
        (b) => Array.isArray(b.keys) && strong.some((k) => b.keys.includes(k))
      );
      if (strongMatches.length === 1) {
        return content + formatResponseBadgeHtml(strongMatches[0]);
      }
    }
    if (pair.length > 0) {
      const pairMatches = badges.filter(
        (b) => Array.isArray(b.keys) && pair.some((k) => b.keys.includes(k))
      );
      if (pairMatches.length === 1) {
        return content + formatResponseBadgeHtml(pairMatches[0]);
      }
    }
    if (mid.length >= 2) {
      const midMatches = badges.filter((b) => {
        if (!Array.isArray(b.keys)) return false;
        let overlap = 0;
        for (const k of mid) {
          if (b.keys.includes(k)) overlap += 1;
        }
        return overlap >= 2;
      });
      if (midMatches.length === 1) {
        return content + formatResponseBadgeHtml(midMatches[0]);
      }
    }
    return content;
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
      latestAttemptByScope.clear();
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
    } else {
      previousOutbound.clear();
      previousWire.clear();
      rebaseHistory.clear();
      pendingAttempts.clear();
      latestAttemptByScope.clear();
      lastOutboundByScope.clear();
      lastCompletedByScope.clear();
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
    configEpoch += 1;
    clearAllTimers();
    const docToClear = rootDoc;
    rootDoc = null;
    domBadgeState.clear();
    pendingAttempts.clear();
    previousOutbound.clear();
    previousWire.clear();
    rebaseHistory.clear();
    latestAttemptByScope.clear();
    lastOutboundByScope.clear();
    lastCompletedByScope.clear();
    return Promise.allSettled([stopDomObserver(), clearDomBadges(docToClear)]);
  }

  return {
    observeOutbound,
    signalOutput,
    decorateDisplay,
    needsDisplayFallback,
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
