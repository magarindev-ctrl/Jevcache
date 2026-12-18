import { VERSION, estimateTokens, hashText, resolveApiEndpoint } from './config.js';
import { cacheStamp, historyTokens, messageFingerprint } from './scope.js';

const MAX_SNAPSHOT_ROOMS = 4;
const MAX_PENDING_ATTEMPTS = 16;
const MAX_SEEN_RESPONSES = 120;
const MAX_BADGE_ENTRIES = 30;
const ATTEMPT_TTL_MS = 10 * 60_000;
const DEFERRED_SCAN_DELAYS_MS = [0, 300, 1200, 3000];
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
    return {
      role: String(m?.role || 'user'),
      text: teleMessageText(m),
      fp: messageFingerprint(fpMsg),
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

  if (!previous) {
    return {
      prefixCharPct: null,
      prefixTokPct: null,
      estTokens,
      segCount,
      mergedSegCount,
      firstDiff: null,
      pinCount: currPins.length,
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
      pinCount: currPins.length,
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
    pinCount: currPins.length,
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
  const stripped = trimmed
    .replace(/<(thought|thoughts|thinking|think|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length >= 8) {
    keys.push(`s:${hashText(stripped)}`);
  }
  if (stripped.length >= 48) {
    keys.push(`p:${hashText(`${stripped.slice(0, 32)}|${stripped.slice(-32)}`)}`);
  }
  return keys;
}

/**
 * Format the left-bottom aligned `[JC]` cache summary badge using strictly
 * formatted numeric values and DOMPurify-safe inline CSS (zero raw text).
 */
export function formatResponseBadgeHtml(badge) {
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

  const label = `[JC] 캐싱율 ${hitText} , 프리픽스 ${prefixText}, ${tokText}`;
  return (
    '\n\n<div style="display:flex;justify-content:flex-start;margin-top:8px;">' +
    '<span style="display:inline-block;padding:3px 8px;border:1px solid rgba(148,163,184,0.45);border-radius:6px;font-size:11px;line-height:1.4;opacity:0.85;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">' +
    label +
    '</span></div>'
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
} = {}) {
  let masterEnabled = true;
  let telemetryEnabled = true;
  let showBadge = true;
  let customEndpoint = '';
  let disposed = false;
  let configEpoch = 0;
  let permissionState =
    api && typeof api.getFetchLogs === 'function' ? 'prompt' : 'unavailable';
  let scanInFlight = null;
  let lastScanReason = null;
  let attemptSeq = 0;
  let roomSeq = 0;
  const sessionNonce = hashText(`${nowFn()}:${Math.random()}`);

  const roomIds = new Map();
  const previousOutbound = new Map();
  const previousWire = new Map();
  const pendingAttempts = new Map();
  const latestAttemptByScope = new Map();
  const lastOutboundByScope = new Map();
  const lastCompletedByScope = new Map();
  const seenResponses = new Map();
  const timers = new Set();
  const timerByKey = new Map();
  let badges = [];
  let badgesLoaded = false;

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

  const ensureBadgesLoaded = async () => {
    if (badgesLoaded) return;
    badgesLoaded = true;
    if (storage && typeof storage.getResponseBadges === 'function') {
      try {
        const stored = await storage.getResponseBadges();
        if (Array.isArray(stored) && stored.length > 0) {
          const existingIds = new Set(badges.map((b) => b.badgeId).filter(Boolean));
          const existingStrong = new Set(
            badges.flatMap((b) => (Array.isArray(b.keys) ? b.keys.filter(isStrongDisplayKey) : []))
          );
          for (const raw of stored) {
            if (!raw || typeof raw !== 'object' || !Array.isArray(raw.keys)) continue;
            const cleanKeys = raw.keys.filter(
              (k) => typeof k === 'string' && !k.startsWith('h:') && !k.startsWith('t:')
            );
            if (cleanKeys.length === 0) continue;
            const strong = cleanKeys.filter(isStrongDisplayKey);
            if (
              (raw.badgeId && existingIds.has(raw.badgeId)) ||
              strong.some((k) => existingStrong.has(k))
            ) {
              continue;
            }
            const normalized = { ...raw, keys: cleanKeys };
            delete normalized.attempt;
            badges.push(normalized);
            if (badges.length >= MAX_BADGE_ENTRIES) break;
          }
        }
      } catch {
        // Non-fatal
      }
    }
  };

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

  const upsertBadge = (entry) => {
    if (!isBadgeActive()) return;
    if (!entry || !Array.isArray(entry.keys) || entry.keys.length === 0) return;
    const entryStrong = entry.keys.filter(isStrongDisplayKey);
    const idx = badges.findIndex((b) => {
      if (entry.badgeId && b.badgeId && b.badgeId === entry.badgeId) return true;
      if (entryStrong.length === 0 || !Array.isArray(b.keys)) return false;
      return b.keys.some((k) => isStrongDisplayKey(k) && entryStrong.includes(k));
    });
    if (idx >= 0) {
      badges[idx] = {
        ...badges[idx],
        ...entry,
        keys: [...new Set([...badges[idx].keys, ...entry.keys])],
      };
    } else {
      badges.unshift(entry);
      if (badges.length > MAX_BADGE_ENTRIES) badges.length = MAX_BADGE_ENTRIES;
    }
    persistBadges();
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
          (att.seqHash === cand.wireSeqHash || att.mergedSeqHash === cand.wireMergedHash)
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

    // Reserve attempts whose exact wire request is still streaming ("Streamed Fetch")
    // so an overlapping completed auxiliary call can never steal them via Pass 2.
    if (reservedPendingAttempts && reservedPendingAttempts.size > 0) {
      for (const attId of reservedPendingAttempts) {
        remainingAttempts.delete(attId);
      }
    }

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
          const tied = scored.filter((s) => s.overlap === topOverlap);
          if (preferredScopeKey) {
            const scoped = tied.filter((s) => s.att.scopeKey === preferredScopeKey);
            if (scoped.length === 1) chosen = scoped[0];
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

  function observeOutbound({ scopeKey, messages, outcome, settings }) {
    if (settings) configure(settings);
    const room = getRoomId(scopeKey);
    if (!masterEnabled || disposed) {
      return { room, attempt: null, outbound: null };
    }
    const nowMs = nowFn();
    pruneAttempts(nowMs);
    const snap = teleSnapshotMessages(messages);
    const prev = previousOutbound.get(scopeKey) || null;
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
      const attempt = {
        attempt: attemptSeq,
        badgeId,
        room,
        scopeKey,
        startedAt: nowMs,
        outcome: String(outcome || 'unknown'),
        outbound,
        snap,
        seqHash: hashText(snap.map((m) => m.fp)),
        mergedSeqHash: hashText(teleCollapseLeadSystemSnap(snap).map((m) => m.fp)),
        anchors: teleBuildAttemptAnchors(snap),
        displayKeys: null,
        loggedUnavailable: false,
      };
      setBounded(pendingAttempts, attempt.attempt, attempt, MAX_PENDING_ATTEMPTS);
      latestAttemptByScope.set(scopeKey, attempt.attempt);
    }
    return { room, attempt: attemptSeq, outbound };
  }

  async function runScan({ preferredScopeKey = null, finalizeUnavailable = false } = {}) {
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
          if (teleIsOwnSystemOneUrl(entry.url, customEndpoint)) continue;
          if (typeof entry.status === 'number' && entry.status >= 400) continue;

          const wire = extractWireMessages(entry.body);
          if (!wire || !Array.isArray(wire.messages) || wire.messages.length === 0) continue;

          const wireSnap = teleSnapshotMessages(wire.messages);
          const wireSeqHash = hashText(wireSnap.map((m) => m.fp));
          const wireMergedHash = hashText(teleCollapseLeadSystemSnap(wireSnap).map((m) => m.fp));
          const ts = Number.isFinite(entry?.timestamp) ? entry.timestamp : null;

          const usage = parseServerUsage(entry.response);
          if (usage.pending) {
            sawPending = true;
            for (const att of pendingAttempts.values()) {
              if (
                withinAttemptTime(att, ts) &&
                (att.seqHash === wireSeqHash || att.mergedSeqHash === wireMergedHash)
              ) {
                reservedPendingAttempts.add(att.attempt);
              }
            }
            continue;
          }

          const key = entryKey(entry, usage);
          if (seenResponses.has(key) || scanKeys.has(key)) continue;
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
          setBounded(previousWire, att.scopeKey, wireSnap, MAX_SNAPSHOT_ROOMS);

          const emittedCmp = compareOutboundPrefix(att.snap, wireSnap);
          const hostConsolidatedLeadSys =
            teleLeadSystemCount(att.snap) > 1 && teleLeadSystemCount(wireSnap) === 1;
          const emittedCollapsedCmp =
            emittedCmp.firstDiff && hostConsolidatedLeadSys
              ? compareOutboundPrefix(teleCollapseLeadSystemSnap(att.snap), wireSnap)
              : null;
          const emittedToWireFirstDiff = emittedCollapsedCmp
            ? emittedCollapsedCmp.firstDiff
            : emittedCmp.firstDiff;

          const model = usage.model || wire.model || null;
          const completedBadge = {
            badgeId: att.badgeId,
            evidence: usage.evidence,
            permission: permissionState,
            hitPct: usage.hitPct ?? null,
            prefixPct: wireComp.prefixCharPct ?? att.outbound?.prefixCharPct ?? null,
            cachedTokens: usage.cachedTokens ?? null,
            promptTokens: usage.promptTokens ?? null,
            estTokens: att.outbound?.estTokens ?? null,
            keysBound: Boolean(att.displayKeys && att.displayKeys.length > 0),
          };
          // Publish completed badge synchronously right alongside pendingAttempts.delete()
          // so a scoped chat output listener firing during async storage writes never misses it.
          setBounded(lastCompletedByScope, att.scopeKey, completedBadge, MAX_SNAPSHOT_ROOMS);
          if (att.displayKeys && att.displayKeys.length > 0 && isBadgeActive() && epoch === configEpoch) {
            upsertBadge({
              ...completedBadge,
              keys: att.displayKeys,
            });
          }

          const payload = {
            v: VERSION,
            room: att.room,
            attempt: att.attempt,
            format: usage.format || wire.format,
            model,
            evidence: usage.evidence,
            ...(usage.reason ? { reason: usage.reason } : {}),
            promptTokens: usage.promptTokens ?? null,
            cachedTokens: usage.cachedTokens ?? null,
            cacheWriteTokens: usage.cacheWriteTokens ?? null,
            completionTokens: usage.completionTokens ?? null,
            reasoningTokens: usage.reasoningTokens ?? null,
            hitPct: usage.hitPct ?? null,
            costUsd: usage.costUsd ?? null,
            wireSegs: wireComp.segCount,
            wirePinCount: wireComp.pinCount,
            wirePrefixCharPct: wireComp.prefixCharPct,
            wireFirstDiff: wireComp.firstDiff,
            emittedToWireFirstDiff,
          };

          if (isTelemetryActive() && epoch === configEpoch && storage) {
            await storage.appendLog('info', 'response.cache_usage', payload).catch(() => {});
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
              await storage
                .appendLog('info', 'response.cache_usage', {
                  v: VERSION,
                  room: target.room,
                  attempt: target.attempt,
                  evidence: 'unavailable',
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

  function extractOutputTextFromEvent(event) {
    if (!event || typeof event !== 'object') return '';
    const msgs = event.chat?.message;
    const idx = event.messageIndex;
    if (Array.isArray(msgs) && Number.isInteger(idx) && idx >= 0 && idx < msgs.length) {
      const m = msgs[idx];
      if (m && m.role !== 'user' && typeof m.data === 'string') {
        return m.data;
      }
    }
    return '';
  }

  function signalOutput(event = null, initialDelayMs = 0, fallbackText = '', opts = null) {
    if (disposed || !masterEnabled) return;
    const preferredScopeKey = extractScopeFromOutputEvent(event);
    const outText =
      extractOutputTextFromEvent(event) || (typeof fallbackText === 'string' ? fallbackText : '');
    const targetId = preferredScopeKey
      ? latestAttemptByScope.get(preferredScopeKey)
      : pendingAttempts.size === 1
        ? pendingAttempts.keys().next().value
        : null;
    const target = targetId ? pendingAttempts.get(targetId) : null;
    const canBindDisplay =
      Boolean(preferredScopeKey) || Boolean(opts && opts.allowUnscopedDisplayBind === true);

    if (outText && isBadgeActive() && canBindDisplay) {
      const keys = extractDisplayKeys(outText);
      if (keys.length > 0) {
        if (target) {
          target.displayKeys = [...new Set([...(target.displayKeys || []), ...keys])];
          upsertBadge({
            badgeId: target.badgeId,
            keys: target.displayKeys,
            evidence: 'unavailable',
            permission: permissionState,
            hitPct: null,
            prefixPct: target.outbound?.prefixCharPct ?? null,
            cachedTokens: null,
            promptTokens: null,
            estTokens: target.outbound?.estTokens ?? null,
          });
        } else if (preferredScopeKey) {
          const completed = lastCompletedByScope.get(preferredScopeKey);
          if (completed && !completed.keysBound) {
            completed.keysBound = true;
            upsertBadge({ ...completed, keys });
          } else {
            const localOut = lastOutboundByScope.get(preferredScopeKey);
            if (localOut && !localOut.keysBound && (!completed || completed.badgeId !== localOut.badgeId)) {
              localOut.keysBound = true;
              upsertBadge({
                badgeId: localOut.badgeId,
                keys,
                evidence: 'unavailable',
                permission: permissionState,
                hitPct: null,
                prefixPct: localOut.outbound?.prefixCharPct ?? null,
                cachedTokens: null,
                promptTokens: null,
                estTokens: localOut.outbound?.estTokens ?? null,
              });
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
    if (!isBadgeActive()) return content;
    if (content.includes('[JC] 캐싱율')) return content;
    await ensureBadgesLoaded();
    if (badges.length === 0) return content;

    const keys = extractDisplayKeys(content);
    if (keys.length === 0) return content;
    const strong = keys.filter(isStrongDisplayKey);
    const pair = keys.filter((k) => k.startsWith('p:'));

    if (strong.length > 0) {
      for (const b of badges) {
        if (!Array.isArray(b.keys)) continue;
        if (strong.some((k) => b.keys.includes(k))) {
          return content + formatResponseBadgeHtml(b);
        }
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
    return content;
  }

  function configure(settings) {
    if (!settings || typeof settings !== 'object') return;
    const prevActive = isTelemetryActive();
    masterEnabled = settings.enabled !== false;
    telemetryEnabled = settings.serverCacheTelemetry !== false;
    showBadge = settings.showResponseBadge !== false;
    customEndpoint = settings.apiProvider === 'custom' ? resolveApiEndpoint(settings) : '';
    const nextActive = isTelemetryActive();
    if (prevActive && !nextActive) {
      configEpoch += 1;
      clearAllTimers();
      pendingAttempts.clear();
      latestAttemptByScope.clear();
    } else if (!prevActive && nextActive && permissionState === 'granted' && pendingAttempts.size === 0) {
      void snapshotWatermark();
    }
  }

  function resetScope(scopeKey = null) {
    if (scopeKey) {
      clearTimerForKey(scopeKey);
      previousOutbound.delete(scopeKey);
      previousWire.delete(scopeKey);
      latestAttemptByScope.delete(scopeKey);
      lastOutboundByScope.delete(scopeKey);
      lastCompletedByScope.delete(scopeKey);
      for (const [id, att] of pendingAttempts.entries()) {
        if (att.scopeKey === scopeKey) pendingAttempts.delete(id);
      }
    } else {
      previousOutbound.clear();
      previousWire.clear();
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
    configEpoch += 1;
    clearAllTimers();
    pendingAttempts.clear();
    previousOutbound.clear();
    previousWire.clear();
    latestAttemptByScope.clear();
    lastOutboundByScope.clear();
    lastCompletedByScope.clear();
  }

  return {
    observeOutbound,
    signalOutput,
    decorateDisplay,
    requestPermission,
    scanNow: () => runScan({ finalizeUnavailable: false }),
    waitForIdle,
    getStatus,
    configure,
    resetScope,
    dispose,
  };
}
