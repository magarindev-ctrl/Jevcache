import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DEFAULT_SETTINGS,
  DELTA_TAGS,
  LOREBOOK_POOL_MSG_NAME,
  LOREBOOK_TAGS,
  estimateTokens,
  hashText,
} from './config.js';
import {
  cacheStamp,
  cloneMessage,
  hasMultimodal,
  isChatTurnMessage,
  isJevcacheSyntheticMessage,
  partitionMessages,
} from './scope.js';

const MIN_LOREBOOK_TEMPLATE_CHARS = 12;
const MIN_CBS_LITERAL_NON_WS_CHARS = 24;
const MIN_CBS_LITERAL_RATIO = 0.4;
const MAX_CBS_RENDERED_EXPANSION_CHARS = 1200;
const MAX_CBS_EDGE_PLACEHOLDER_CHARS = 64;
const MAX_CBS_EDGE_PLACEHOLDER_WORDS = 6;
// Positive allowlist for unambiguous single-line CBS edge placeholder values (e.g. character names,
// ranks, factions, short titles like `Luna`, `Captain`, `Raven Guard`, `Lv.5`, `Dr. Elena Vance`).
// Excludes commas (`,`), brackets (`[]`, `()`, `{}`), XML delimiters (`<>`), assignments (`:`, `=`),
// fractions (`/`), and inline separators (`|`, `;`, `—`, `–`, `•`, `·`) so compound fields/OOC notes
// and comma-separated RPG status lists (`Captain, HP 90, MP 40`) are never swallowed.
const CBS_EDGE_VALUE_ALLOWLIST_RE =
  /^[A-Za-z0-9가-힣ぁ-ゔァ-ヴー々〆〤\u4e00-\u9fff\s'’._-]+$/;
const CBS_TITLE_ABBREV_RE =
  /(^|\s)(?:Dr|Mr|Mrs|Ms|Mx|Prof|St|Capt|Cmdr|Sgt|Lt|Gen|Col|Maj|Rev|Hon|Jr|Sr|Lv|No|Vol|Ch|Pt|[A-Z])\.(?=\s)/gi;

const DECORATOR_LINE_RE = /^@@{1,2}[a-zA-Z0-9_-]+(?:\s+.*)?$/;
const PROBABILITY_DECORATOR_RE = /^@@{1,2}probability\s+(\d+(?:\.\d+)?)\s*$/i;
const CONDITIONAL_ACTIVATION_DECORATOR_RE =
  /^@@{1,2}(?:activate_only_after|activate_only_every|dont_activate)(?:\s|$)/i;
const CBS_ANY_RE = /\{\{[\s\S]*?\}\}|<(?:user|char)>/i;
const CBS_DYNAMIC_RE = /\{\{(?!\s*(?:char|user|br|newline|space|trim)\s*\}\})[\s\S]*?\}\}/i;

const NON_ISOLATABLE_PRECHAT_MEMOS = new Set([
  'NewChat',
  'NewChatExample',
  'example',
]);

function countNonWsChars(str) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c > 32 && c !== 0xa0 && c !== 0x3000) count += 1;
  }
  return count;
}

const SILENT_LOREBOOK_CBS_PREFIXES = [
  '//',
  'comment::',
  'hidden_key::',
  'setvar::',
  'settempvar::',
  'addvar::',
  'setdefaultvar::',
  'setglobalvar::',
  'setvar_::',
];

function isSilentLorebookCbs(inner) {
  const lower = String(inner || '').trim().toLowerCase();
  if (!lower) return true;
  for (const p of SILENT_LOREBOOK_CBS_PREFIXES) {
    if (lower.startsWith(p)) return true;
  }
  return false;
}

/**
 * Strip zero-output silent CBS macros (`{{// ...}}`, `{{setvar::...}}`, etc.) in linear O(n)
 * time without regex backtracking so lorebooks with leading/trailing comment or variable lines
 * keep clean literal start/end anchors for Pre-Diff isolation.
 */
function stripSilentCbsMacros(src) {
  if (!src || !src.includes('{{')) return src;
  const len = src.length;
  const parts = [];
  let litStart = 0;
  let i = 0;
  while (i < len) {
    if (src[i] === '{' && i + 1 < len && src[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (src[j] === '{' && j + 1 < len && src[j + 1] === '{') {
          depth += 1;
          j += 2;
        } else if (src[j] === '}' && j + 1 < len && src[j + 1] === '}') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (depth === 0) {
        const inner = src.slice(i + 2, j - 2).trim();
        if (isSilentLorebookCbs(inner)) {
          if (i > litStart) parts.push(src.slice(litStart, i));
          i = j;
          litStart = j;
          continue;
        }
        i = j;
        continue;
      }
    }
    i += 1;
  }
  if (parts.length === 0) return src;
  if (litStart < len) parts.push(src.slice(litStart));
  return parts.join('');
}

/**
 * Strip RisuAI lorebook decorator lines (`@@depth ...`, `@@position ...`, `@@role ...`, etc.)
 * and zero-output silent CBS macros (`{{// ...}}`, `{{setvar::...}}`), and detect any
 * `@@probability <n>` directive that makes an entry probabilistic.
 */
export function stripLorebookDecorators(rawContent) {
  const normalized = stripSilentCbsMacros(String(rawContent || '').replace(/\r\n?/g, '\n'));
  const lines = normalized.split('\n');
  const kept = [];
  let hasProbabilisticDecorator = false;
  let hasConditionalActivationDecorator = false;
  let decoratorPrefixActive = true;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (decoratorPrefixActive && trimmed === '') {
      continue;
    }
    if (DECORATOR_LINE_RE.test(trimmed)) {
      if (CONDITIONAL_ACTIVATION_DECORATOR_RE.test(trimmed)) {
        hasConditionalActivationDecorator = true;
      }
      const probMatch = trimmed.match(PROBABILITY_DECORATOR_RE);
      if (probMatch) {
        const pct = Number(probMatch[1]);
        if (Number.isFinite(pct) && pct >= 0 && pct < 100) {
          hasProbabilisticDecorator = true;
        }
      }
      continue;
    }
    decoratorPrefixActive = false;
    kept.push(lines[i]);
  }

  return {
    cleanedTemplate: kept.join('\n').trim(),
    hasProbabilisticDecorator,
    hasConditionalActivationDecorator,
  };
}

/**
 * Linear-time CBS scanner (`O(n)` with zero regex backtracking).
 * Extracts literal anchor substrings outside `{{...}}` expressions and `{{#...}}...{{/...}}`
 * conditional blocks so CBS-rendered lorebooks can be matched deterministically while pure-CBS
 * templates safely fall back to untouched normal diff/Jev handling.
 */
export function extractCbsLiteralAnchors(template) {
  const src = String(template || '').replace(/<(user|char)>/gi, '{{$1}}');
  const len = src.length;
  const segments = [];
  const blocks = [];
  let openBlock = null;
  let i = 0;
  let blockDepth = 0;
  let litStart = 0;
  let hasDynamicSegment = false;

  const flushLiteral = (endIdx) => {
    if (endIdx <= litStart) return;
    const chunk = src.slice(litStart, endIdx);
    if (chunk.length > 0) {
      segments.push({ kind: 'literal', text: chunk });
    }
  };

  while (i < len) {
    if (src[i] === '{' && i + 1 < len && src[i + 1] === '{') {
      if (blockDepth === 0) {
        flushLiteral(i);
      }
      // Scan balanced `{{ ... }}` expression in linear time
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (src[j] === '{' && j + 1 < len && src[j + 1] === '{') {
          depth += 1;
          j += 2;
        } else if (src[j] === '}' && j + 1 < len && src[j + 1] === '}') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      const exprInner = src.slice(i + 2, Math.max(i + 2, j - 2)).trim();
      if (exprInner.startsWith('#')) {
        if (blockDepth === 0 && /^#(?:if(?:_pure)?|when)\b/i.test(exprInner)) {
          openBlock = { start: i, branchStarts: [j], branchEnds: [], hasElse: false };
        }
        blockDepth += 1;
        hasDynamicSegment = true;
      } else if (exprInner.startsWith('/')) {
        if (blockDepth > 0) blockDepth -= 1;
        if (blockDepth === 0 && openBlock) {
          openBlock.branchEnds.push(i);
          openBlock.end = j;
          blocks.push(openBlock);
          openBlock = null;
        }
        hasDynamicSegment = true;
      } else if (blockDepth === 1 && openBlock && /^:else(?:if)?\b/i.test(exprInner)) {
        openBlock.branchEnds.push(i);
        openBlock.branchStarts.push(j);
        if (/^:else\s*$/i.test(exprInner)) {
          openBlock.hasElse = true;
        }
      } else if (blockDepth === 0) {
        hasDynamicSegment = true;
        segments.push({ kind: 'cbs', text: src.slice(i, j) });
      }
      if (blockDepth === 0 && (exprInner.startsWith('/') || !exprInner.startsWith('#'))) {
        if (segments.length === 0 || segments[segments.length - 1].kind !== 'cbs') {
          segments.push({ kind: 'cbs', text: '' });
        }
      }
      i = j;
      litStart = j;
      continue;
    }
    i += 1;
  }

  if (blockDepth === 0) {
    flushLiteral(len);
  }

  // Merge adjacent CBS markers and extract non-empty literal anchors
  const merged = [];
  for (const seg of segments) {
    if (seg.kind === 'cbs' && merged.length > 0 && merged[merged.length - 1].kind === 'cbs') {
      continue;
    }
    merged.push(seg);
  }

  const anchors = [];
  let literalNonWsChars = 0;
  for (let mIdx = 0; mIdx < merged.length; mIdx++) {
    const seg = merged[mIdx];
    if (seg.kind !== 'literal') continue;
    let anchorText = seg.text;
    const prevIsCbs = mIdx > 0 && merged[mIdx - 1].kind === 'cbs';
    const nextIsCbs = mIdx + 1 < merged.length && merged[mIdx + 1].kind === 'cbs';
    // Trim newlines (and horizontal spaces adjacent to them) strictly on edges touching a CBS segment
    // so empty conditional blocks (`{{#if ...}}...{{/if}}`) match cleanly across whitespace tweaks.
    if (prevIsCbs) anchorText = anchorText.replace(/^(?:[ \t]*\n)+[ \t]*/, '');
    if (nextIsCbs) anchorText = anchorText.replace(/[ \t]*\n[\n \t]*$/, '');
    const nonWs = countNonWsChars(anchorText);
    if (nonWs === 0) continue;
    literalNonWsChars += nonWs;
    anchors.push(anchorText);
  }

  const firstSeg = merged[0] || null;
  const lastSeg = merged[merged.length - 1] || null;
  const startsWithLiteral = Boolean(firstSeg && firstSeg.kind === 'literal' && countNonWsChars(firstSeg.text) > 0);
  const endsWithLiteral = Boolean(lastSeg && lastSeg.kind === 'literal' && countNonWsChars(lastSeg.text) > 0);

  // Check if leading/trailing dynamic segment sits on a single line (no newline inside template
  // before the first anchor / after the last anchor), which enables safe single-line Pattern B bounds.
  let leadingCbsSingleLine = false;
  if (!startsWithLiteral && anchors.length > 0) {
    const firstAnchorPos = src.indexOf(anchors[0]);
    leadingCbsSingleLine = firstAnchorPos >= 0 && !src.slice(0, firstAnchorPos).includes('\n');
  }
  let trailingCbsSingleLine = false;
  if (!endsWithLiteral && anchors.length > 0) {
    const lastAnchor = anchors[anchors.length - 1];
    const lastAnchorPos = src.lastIndexOf(lastAnchor);
    trailingCbsSingleLine =
      lastAnchorPos >= 0 && !src.slice(lastAnchorPos + lastAnchor.length).includes('\n');
  }

  const totalNonWsChars = Math.max(1, countNonWsChars(src));
  const literalRatio = literalNonWsChars / totalNonWsChars;
  const maxAnchorNonWs = anchors.reduce((max, a) => Math.max(max, countNonWsChars(a)), 0);

  const canMatchSafely =
    !hasDynamicSegment ||
    (anchors.length >= 1 &&
      literalNonWsChars >= MIN_CBS_LITERAL_NON_WS_CHARS &&
      literalRatio >= MIN_CBS_LITERAL_RATIO &&
      (maxAnchorNonWs >= 8 || anchors.length >= 2));

  return {
    src,
    blocks,
    anchors,
    literalNonWsChars,
    literalRatio,
    startsWithLiteral,
    endsWithLiteral,
    leadingCbsSingleLine,
    trailingCbsSingleLine,
    canMatchSafely,
  };
}

/**
 * Normalize a single RisuAI lorebook entry into a structured metadata record.
 * Returns `null` for folder nodes, blank/too-short entries, or invalid records.
 */
export function normalizeLorebookEntry(entry, { disambigKeySuffix = '' } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.mode === 'folder') return null;
  if (typeof entry.content !== 'string') return null;

  const { cleanedTemplate, hasProbabilisticDecorator, hasConditionalActivationDecorator } =
    stripLorebookDecorators(entry.content);
  if (!cleanedTemplate || cleanedTemplate.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return null;
  }

  const activationPercent = Number(entry.activationPercent);
  const isProbabilistic =
    hasProbabilisticDecorator ||
    (Number.isFinite(activationPercent) && activationPercent >= 0 && activationPercent < 100);
  const alwaysActive =
    (Boolean(entry.alwaysActive) || entry.mode === 'constant') &&
    !isProbabilistic &&
    !hasConditionalActivationDecorator;

  const comment = typeof entry.comment === 'string' ? entry.comment.trim() : '';
  const key = typeof entry.key === 'string' ? entry.key.trim() : '';
  const secondkey = typeof entry.secondkey === 'string' ? entry.secondkey.trim() : '';
  const id = entry.id !== undefined && entry.id !== null ? String(entry.id).trim() : '';
  const folder = typeof entry.folder === 'string' ? entry.folder.trim() : '';
  const name = comment || key || id || 'Lorebook';

  // Logical identity is strictly separated from `renderedHash` and `contentLabel`.
  // Prefer stable metadata identity (`id`, or `comment`/`key`/`secondkey`/`folder`) so CBS updates
  // and in-place entry edits preserve logical continuity across turns (`A -> B -> A`).
  let logicalSeed;
  let hasStableMetadataId = true;
  if (id) {
    logicalSeed = `id:${id}`;
  } else if (comment || key) {
    logicalSeed = `meta:${comment}\x00${key}\x00${secondkey}\x00${folder}`;
  } else {
    logicalSeed = `tpl:${hashText(cleanedTemplate)}`;
    hasStableMetadataId = false;
  }
  if (disambigKeySuffix) {
    logicalSeed += `\x00${disambigKeySuffix}`;
    hasStableMetadataId = false;
  }
  const logicalKey = `lb:${hashText(logicalSeed)}`;

  const hasCbs = CBS_ANY_RE.test(cleanedTemplate);
  const hasDynamicCbs = CBS_DYNAMIC_RE.test(cleanedTemplate);
  const anchorInfo = hasCbs
    ? extractCbsLiteralAnchors(cleanedTemplate)
    : {
        anchors: [cleanedTemplate],
        literalNonWsChars: countNonWsChars(cleanedTemplate),
        literalRatio: 1,
        startsWithLiteral: true,
        endsWithLiteral: true,
        leadingCbsSingleLine: false,
        trailingCbsSingleLine: false,
        canMatchSafely: true,
      };

  // Pattern A only: expand edge (or single-wrapper) conditional CBS blocks (`{{#if}}` / `{{#when}}`
  // with optional `{{:else}}` branches) into concrete branch/omission forms so standalone character
  // lorebooks match without ever allowing arbitrary unverified multiline edges.
  let standaloneForms = null;
  if (hasCbs && Array.isArray(anchorInfo.blocks) && anchorInfo.blocks.length > 0) {
    const { src, blocks } = anchorInfo;
    const targetBlocks = blocks.filter((b) => b.start === 0 || b.end === src.length);
    if (targetBlocks.length === 0 && !anchorInfo.canMatchSafely && blocks.length === 1) {
      targetBlocks.push(blocks[0]);
    }
    if (targetBlocks.length > 0) {
      let forms = [src];
      for (const b of targetBlocks.slice().reverse()) {
        const variants = [];
        for (let k = 0; k < b.branchStarts.length && variants.length < 4; k++) {
          variants.push(src.slice(b.branchStarts[k], b.branchEnds[k]));
        }
        if (!b.hasElse) variants.push('');
        forms = forms
          .flatMap((t) => variants.map((v) => t.slice(0, b.start) + v + t.slice(b.end)))
          .slice(0, 8);
      }
      const valid = forms
        .map((t) => t.trim())
        .filter((t) => t.length >= MIN_LOREBOOK_TEMPLATE_CHARS)
        .map((t) => extractCbsLiteralAnchors(t))
        .filter((a) => a.canMatchSafely);
      if (valid.length > 0) {
        standaloneForms = valid;
      }
    }
  }

  return {
    logicalKey,
    name,
    comment,
    key,
    alwaysActive,
    isDynamic: !alwaysActive,
    cleanedTemplate,
    templateHash: hashText(cleanedTemplate),
    estimatedTokens: estimateTokens(cleanedTemplate),
    hasCbs,
    hasDynamicCbs,
    poolEligible: hasStableMetadataId,
    anchors: anchorInfo.anchors,
    standaloneForms,
    literalNonWsChars: anchorInfo.literalNonWsChars,
    literalRatio: anchorInfo.literalRatio,
    startsWithLiteral: anchorInfo.startsWithLiteral,
    endsWithLiteral: anchorInfo.endsWithLiteral,
    leadingCbsSingleLine: anchorInfo.leadingCbsSingleLine,
    trailingCbsSingleLine: anchorInfo.trailingCbsSingleLine,
    canMatchSafely: anchorInfo.canMatchSafely,
  };
}

/**
 * Build a deduplicated, longest-first catalog of dynamic (non-alwaysActive) lorebook entries
 * eligible for deterministic Pre-Diff isolation.
 * @param {RisuLorebookEntry[]} rawEntries
 * @returns {LorebookCatalogEntry[]}
 */
export function collectDynamicLorebookCatalog(rawEntries, diag = null) {
  if (diag) {
    diag.lbAlwaysActive = 0;
    diag.lbCbsUnsafe = 0;
  }
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
  const baseCounts = new Map();
  const staged = [];
  const seenTemplateKey = new Set();

  for (const raw of rawEntries) {
    const firstPass = normalizeLorebookEntry(raw);
    if (!firstPass) continue;
    if (!firstPass.isDynamic) {
      if (diag) diag.lbAlwaysActive += 1;
      continue;
    }
    if (!firstPass.canMatchSafely && !firstPass.standaloneForms?.length) {
      if (diag) diag.lbCbsUnsafe += 1;
      continue;
    }
    const dedupSig = `${firstPass.logicalKey}:${firstPass.templateHash}`;
    if (seenTemplateKey.has(dedupSig)) continue;
    seenTemplateKey.add(dedupSig);
    const prevCount = baseCounts.get(firstPass.logicalKey) || 0;
    baseCounts.set(firstPass.logicalKey, prevCount + 1);
    staged.push({ raw, firstPass, occ: prevCount });
  }

  const catalog = [];
  for (const item of staged) {
    const needsDisambig = (baseCounts.get(item.firstPass.logicalKey) || 0) > 1;
    const norm = needsDisambig
      ? normalizeLorebookEntry(item.raw, {
          disambigKeySuffix: `tpl:${item.firstPass.templateHash}:occ:${item.occ}`,
        })
      : item.firstPass;
    if (!norm) continue;
    catalog.push(norm);
  }

  // Longest templates first so greedy matching never splits a longer entry with a shorter substring.
  catalog.sort(
    (a, b) =>
      b.cleanedTemplate.length - a.cleanedTemplate.length ||
      b.literalNonWsChars - a.literalNonWsChars
  );
  return catalog;
}

/**
 * Exact lossless reconstruction verifier for Pattern B splits.
 * MUST equal the original message content byte-for-byte before any Pattern B split is accepted.
 */
export function reconstructPatternBMessage(residualPieces, extractedSpans) {
  if (!Array.isArray(residualPieces) || !Array.isArray(extractedSpans)) return '';
  if (residualPieces.length !== extractedSpans.length + 1) return '';
  let out = residualPieces[0];
  for (let i = 0; i < extractedSpans.length; i++) {
    const sp = extractedSpans[i];
    out += (sp.prefixSep || '') + (sp.text || '') + (sp.suffixSep || '') + residualPieces[i + 1];
  }
  return out;
}

/**
 * Build LF-normalized copy plus exact index map back to original string offsets when CRLF exists.
 */
function buildNormalizedOffsetView(original) {
  if (!original.includes('\r')) {
    return { text: original, toOrig: (idx) => idx, isIdentity: true };
  }
  const chars = [];
  const map = [];
  for (let i = 0; i < original.length; i++) {
    const ch = original[i];
    if (ch === '\r') {
      if (i + 1 < original.length && original[i + 1] === '\n') {
        chars.push('\n');
        map.push(i);
        i += 1;
      } else {
        chars.push('\n');
        map.push(i);
      }
    } else {
      chars.push(ch);
      map.push(i);
    }
  }
  map.push(original.length);
  return {
    text: chars.join(''),
    toOrig: (idx) => map[Math.min(Math.max(0, idx), map.length - 1)],
    isIdentity: false,
  };
}

function isCleanMatchStart(str, pos) {
  if (pos <= 0) return true;
  const prev = str[pos - 1];
  return prev === '\n' || prev === '\r' || prev === '>';
}

function isCleanMatchEnd(str, pos) {
  if (pos >= str.length) return true;
  const next = str[pos];
  return next === '\n' || next === '\r' || next === '<';
}

function matchAnchorsInOrder(text, anchors, startOffset = 0, maxSpanLen = Infinity) {
  if (!Array.isArray(anchors) || anchors.length === 0) return null;
  let searchFrom = startOffset;
  let firstPos = -1;
  let lastEnd = -1;

  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const idx = text.indexOf(anchor, searchFrom);
    if (idx < 0) return null;
    if (i === 0) firstPos = idx;
    lastEnd = idx + anchor.length;
    if (lastEnd - firstPos > maxSpanLen) return null;
    searchFrom = lastEnd;
  }

  return { firstPos, lastEnd };
}

/**
 * Positively validate a captured leading/trailing single-line CBS edge placeholder slice so only
 * unambiguous short placeholder values (names, ranks, factions, short labels) are accepted, while
 * bracketed status fields (`[HP: 90/100]`, `[HP 90/100]`, `[체력: 90/100]`), inline `[OOC: ...]`,
 * compound separators, or prose instructions are conservatively declined (P1-LB-R3, R10, R12).
 */
function isValidCbsEdgeSlice(slice) {
  if (!slice) return true;
  if (slice.includes('\n') || slice.includes('\r') || slice.includes('\t')) return false;
  const trimmed = slice.trim();
  if (!trimmed) return true;
  if (trimmed.length > MAX_CBS_EDGE_PLACEHOLDER_CHARS) return false;
  if (!CBS_EDGE_VALUE_ALLOWLIST_RE.test(trimmed)) return false;
  const withoutTitleAbbrev = trimmed.replace(CBS_TITLE_ABBREV_RE, '$1');
  if (/[.!?。！？]\s/.test(withoutTitleAbbrev)) return false;
  if (/\s-{1,2}\s/.test(trimmed)) return false;
  if (trimmed.split(/\s+/).length > MAX_CBS_EDGE_PLACEHOLDER_WORDS) return false;
  return true;
}

function normalizeLinesTrimForLorebook(text) {
  return String(text || '')
    .replace(/[^\S\n]*\n\s*/g, '\n')
    .trim();
}

function matchesStandaloneForm(text, form, anchors = form.anchors) {
  if (!form.startsWithLiteral && !form.leadingCbsSingleLine) return false;
  if (!form.endsWithLiteral && !form.trailingCbsSingleLine) return false;
  const hit = matchAnchorsInOrder(text, anchors);
  if (!hit) return false;
  const lead = text.slice(0, hit.firstPos);
  const tail = text.slice(hit.lastEnd);
  return (
    (!lead || (!form.startsWithLiteral && isValidCbsEdgeSlice(lead))) &&
    (!tail || (!form.endsWithLiteral && isValidCbsEdgeSlice(tail)))
  );
}

function classifyDiagChar(ch) {
  if (ch === undefined || ch === '') return 'eof';
  if (ch === '\n' || ch === '\r') return 'nl';
  if (ch === ' ' || ch === '\t') return 'space';
  if (ch === ':') return 'colon';
  if (ch === '<' || ch === '>') return ch === '<' ? 'lt' : 'gt';
  if (ch === '{' || ch === '}') return 'brace';
  if (ch === '[' || ch === ']') return 'bracket';
  const code = ch.charCodeAt(0);
  if (code > 127) return 'non_ascii';
  if (/[A-Za-z0-9]/.test(ch)) return 'alnum';
  return 'punct';
}

function countMatchedAnchorsInOrder(text, anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) return 0;
  let searchFrom = 0;
  let matched = 0;
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const idx = text.indexOf(anchor, searchFrom);
    if (idx < 0) break;
    matched += 1;
    searchFrom = idx + anchor.length;
  }
  return matched;
}

function commonEdgeChars(a, b) {
  const minLen = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < minLen && a.charCodeAt(pre) === b.charCodeAt(pre)) pre += 1;
  let suf = 0;
  while (
    suf < minLen - pre &&
    a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)
  ) {
    suf += 1;
  }
  return pre + suf;
}

/**
 * Conservative Pattern A matcher for standalone plain-text lorebooks that had a small in-place
 * edit or tag injection (e.g. RisuAI `editprocess` regex or sibling plugin `[...]` insertion)
 * while keeping the exact opening/closing boundaries and >= 85% ordered content intact.
 */
function matchesEditedPlainStandaloneLorebook(msg, needle) {
  if (needle.length < 200) return false;
  if (msg.length < needle.length * 0.75 || msg.length > needle.length * 1.35) return false;

  const tplLines = needle.split('\n');
  const msgLines = msg.split('\n');
  if (tplLines.length === 1 && msgLines.length === 1) {
    if (needle.length < 400) return false;
    if (!msg.startsWith(needle.slice(0, 24)) || !msg.endsWith(needle.slice(-24))) return false;
    return commonEdgeChars(needle, msg) / Math.max(needle.length, msg.length) >= 0.85;
  }

  if (
    msgLines[0] !== tplLines[0] &&
    !(needle.length >= 400 && msg.startsWith(needle.slice(0, 24)))
  ) {
    return false;
  }
  const lastLineSame = msgLines[msgLines.length - 1] === tplLines[tplLines.length - 1];
  if (!lastLineSame && !(needle.length >= 400 && msg.endsWith(needle.slice(-24)))) return false;

  let ti = 0;
  let mi = 0;
  let matchedChars = 0;
  const maxLookahead = 8;

  while (ti < tplLines.length && mi < msgLines.length) {
    if (tplLines[ti] === msgLines[mi]) {
      matchedChars += tplLines[ti].length;
      ti += 1;
      mi += 1;
      continue;
    }
    let bestDt = -1;
    let bestDm = -1;
    let bestCost = Infinity;
    const dtMax = Math.min(maxLookahead, tplLines.length - 1 - ti);
    const dmMax = Math.min(maxLookahead, msgLines.length - 1 - mi);
    for (let dt = 0; dt <= dtMax; dt++) {
      for (let dm = 0; dm <= dmMax; dm++) {
        if (dt === 0 && dm === 0) continue;
        if (dt + dm >= bestCost) continue;
        if (tplLines[ti + dt] === msgLines[mi + dm]) {
          bestDt = dt;
          bestDm = dm;
          bestCost = dt + dm;
        }
      }
    }
    if (bestDt === 1 && bestDm === 1) {
      matchedChars += commonEdgeChars(tplLines[ti], msgLines[mi]);
      ti += 1;
      mi += 1;
    } else if (bestCost < Infinity) {
      ti += bestDt;
      mi += bestDm;
    } else {
      matchedChars += commonEdgeChars(tplLines[ti], msgLines[mi]);
      ti += 1;
      mi += 1;
    }
  }

  const tplChars = Math.max(1, needle.length - (tplLines.length - 1));
  const msgChars = Math.max(1, msg.length - (msgLines.length - 1));
  return matchedChars / tplChars >= 0.85 && matchedChars / msgChars >= 0.85;
}

/**
 * Pattern A: match a standalone preChat message against the dynamic lorebook catalog.
 */
export function matchStandaloneLorebookMessage(content, catalog, scanDiag = null) {
  if (typeof content !== 'string' || !Array.isArray(catalog) || catalog.length === 0) {
    return null;
  }
  const normalized = content.replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return null;
  }
  const normalizedLinesTrim = normalizeLinesTrimForLorebook(normalized);

  for (const entry of catalog) {
    if (!entry.hasCbs) {
      const needle = normalizeLinesTrimForLorebook(entry.cleanedTemplate);
      if (
        normalized === entry.cleanedTemplate ||
        normalizedLinesTrim === needle ||
        matchesEditedPlainStandaloneLorebook(normalizedLinesTrim, needle)
      ) {
        return {
          entry,
          renderedText: normalized,
        };
      }
      if (scanDiag && needle.length > scanDiag.lbMaxPrefixMatch) {
        let lo = scanDiag.lbMaxPrefixMatch;
        let hi = Math.min(needle.length, normalizedLinesTrim.length);
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (normalizedLinesTrim.includes(needle.slice(0, mid))) lo = mid;
          else hi = mid - 1;
        }
        if (lo > scanDiag.lbMaxPrefixMatch) {
          const matchPos = normalizedLinesTrim.indexOf(needle.slice(0, lo));
          scanDiag.lbMaxPrefixMatch = lo;
          scanDiag.lbBestEntryLen = needle.length;
          scanDiag.lbBestMsgLen = normalizedLinesTrim.length;
          scanDiag.lbBestMatchPos = matchPos;
          scanDiag.lbBestDiffKind = lo >= needle.length ? 'exact_in_msg' : 'mid_diff';
          scanDiag.lbBestPrevChar =
            matchPos > 0 ? classifyDiagChar(normalizedLinesTrim[matchPos - 1]) : 'start';
          scanDiag.lbBestEntryChar = classifyDiagChar(needle[lo]);
          scanDiag.lbBestMsgChar =
            matchPos >= 0 ? classifyDiagChar(normalizedLinesTrim[matchPos + lo]) : 'eof';
        }
      }
      continue;
    }

    const maxLen = Math.max(
      entry.cleanedTemplate.length * 3,
      entry.cleanedTemplate.length + MAX_CBS_RENDERED_EXPANSION_CHARS
    );
    if (normalized.length > maxLen) {
      continue;
    }

    const forms = entry.standaloneForms?.length ? entry.standaloneForms : [entry];
    for (const form of forms) {
      if (normalized.length < form.literalNonWsChars) {
        continue;
      }
      const trimmedAnchors = form.anchors.map(normalizeLinesTrimForLorebook);
      if (
        matchesStandaloneForm(normalized, form) ||
        matchesStandaloneForm(normalizedLinesTrim, form, trimmedAnchors)
      ) {
        return {
          entry,
          renderedText: normalized,
        };
      }
      if (scanDiag && trimmedAnchors.length > 0) {
        const matched = countMatchedAnchorsInOrder(normalizedLinesTrim, trimmedAnchors);
        if (
          matched > scanDiag.lbCbsMatchedAnchors ||
          (matched > 0 &&
            matched === scanDiag.lbCbsMatchedAnchors &&
            trimmedAnchors.length > scanDiag.lbCbsTotalAnchors)
        ) {
          scanDiag.lbCbsMatchedAnchors = matched;
          scanDiag.lbCbsTotalAnchors = trimmedAnchors.length;
          scanDiag.lbCbsBestTplLen = entry.cleanedTemplate.length;
          scanDiag.lbCbsBestMsgLen = normalizedLinesTrim.length;
        }
      }
    }
  }

  return null;
}

function findPatternBMatchInText(normText, entry, occupiedIntervals) {
  const overlapsOccupied = (start, end) =>
    occupiedIntervals.some((iv) => start < iv.end && end > iv.start);

  if (!entry.hasCbs) {
    const lines = normalizeLinesTrimForLorebook(entry.cleanedTemplate).split('\n');
    if (!lines[0]) return null;
    const gap = /[^\S\n]*\n\s*/y;
    for (let pos = normText.indexOf(lines[0]); pos >= 0; pos = normText.indexOf(lines[0], pos + 1)) {
      let start = pos;
      while (start > 0 && (normText[start - 1] === ' ' || normText[start - 1] === '\t')) {
        start -= 1;
      }
      if (!isCleanMatchStart(normText, start)) continue;
      let end = pos + lines[0].length;
      let i = 1;
      for (; i < lines.length; i++) {
        gap.lastIndex = end;
        if (!gap.test(normText) || !normText.startsWith(lines[i], gap.lastIndex)) break;
        end = gap.lastIndex + lines[i].length;
      }
      if (i !== lines.length) continue;
      while (end < normText.length && (normText[end] === ' ' || normText[end] === '\t')) {
        end += 1;
      }
      if (isCleanMatchEnd(normText, end) && !overlapsOccupied(start, end)) {
        return { start, end };
      }
    }
    return null;
  }

  // Pattern B for CBS entries requires unambiguous start & end boundaries (literal boundary or
  // bounded single-line CBS prefix/suffix) so adjacent non-lorebook prose and XML tags (`<lore>`,
  // `</lore>`) are never corrupted (P1-LB-R3).
  if (!entry.canMatchSafely) {
    return null;
  }
  const canBoundStart = entry.startsWithLiteral || entry.leadingCbsSingleLine;
  const canBoundEnd = entry.endsWithLiteral || entry.trailingCbsSingleLine;
  if (!canBoundStart || !canBoundEnd || entry.anchors.length === 0) {
    return null;
  }

  const maxSpanLen = Math.max(
    entry.cleanedTemplate.length * 3,
    entry.cleanedTemplate.length + MAX_CBS_RENDERED_EXPANSION_CHARS
  );
  const firstAnchor = entry.anchors[0];
  let searchFrom = 0;

  while (searchFrom <= normText.length - firstAnchor.length) {
    const anchor0Pos = normText.indexOf(firstAnchor, searchFrom);
    if (anchor0Pos < 0) break;

    let spanStart = anchor0Pos;
    let startEdgeOk = true;
    if (!entry.startsWithLiteral) {
      // Stop backward scan at nearest newline OR XML closing delimiter `>` so opening tags stay intact.
      let back = anchor0Pos;
      while (back > 0) {
        const ch = normText[back - 1];
        if (ch === '\n' || ch === '\r' || ch === '>') break;
        back -= 1;
      }
      spanStart = back;
      startEdgeOk = isValidCbsEdgeSlice(normText.slice(spanStart, anchor0Pos));
    }

    if (startEdgeOk && isCleanMatchStart(normText, spanStart)) {
      const hit = matchAnchorsInOrder(normText, entry.anchors, anchor0Pos, maxSpanLen);
      if (hit && hit.firstPos === anchor0Pos) {
        let spanEnd = hit.lastEnd;
        let endEdgeOk = true;
        if (!entry.endsWithLiteral) {
          // Stop forward scan at nearest newline OR XML opening delimiter `<` so closing tags stay intact.
          let fwd = hit.lastEnd;
          while (fwd < normText.length) {
            const ch = normText[fwd];
            if (ch === '\n' || ch === '\r' || ch === '<') break;
            fwd += 1;
          }
          spanEnd = fwd;
          endEdgeOk = isValidCbsEdgeSlice(normText.slice(hit.lastEnd, spanEnd));
        }
        if (
          endEdgeOk &&
          spanEnd - spanStart <= maxSpanLen &&
          isCleanMatchEnd(normText, spanEnd) &&
          !overlapsOccupied(spanStart, spanEnd)
        ) {
          return { start: spanStart, end: spanEnd };
        }
      }
    }

    searchFrom = anchor0Pos + 1;
  }

  return null;
}

function countTrailingNewlinesCapped(str) {
  const m = str.match(/(\r?\n){1,2}$/);
  if (!m) return { count: 0, text: '' };
  const text = m[0];
  const count = (text.match(/\n/g) || []).length;
  return { count, text };
}

function countLeadingNewlinesCapped(str) {
  const m = str.match(/^(\r?\n){1,2}/);
  if (!m) return { count: 0, text: '' };
  const text = m[0];
  const count = (text.match(/\n/g) || []).length;
  return { count, text };
}

/**
 * Pattern B: losslessly split one or more dynamic lorebook entries embedded inside a single
 * preChat message, consuming at most one adjacent newline separator per entry so removing any
 * subset of active lorebooks yields a byte-identical static residual message.
 * Self-verifies `reconstructPatternBMessage(residualPieces, extractedSpans) === originalContent`;
 * aborts cleanly (returning `matched: false`) if verification ever fails.
 */
export function splitPatternBLorebooksInMessage(originalContent, catalog) {
  if (typeof originalContent !== 'string' || !Array.isArray(catalog) || catalog.length === 0) {
    return { matched: false, verified: false, aborted: false };
  }

  const view = buildNormalizedOffsetView(originalContent);
  const rawMatches = [];
  const occupied = [];

  for (const entry of catalog) {
    // Allow multiple non-overlapping matches of distinct catalog entries; also check once per entry.
    const hit = findPatternBMatchInText(view.text, entry, occupied);
    if (!hit) continue;
    // Skip if this single match covers the entire trimmed message (Pattern A handles that).
    const origStart = view.toOrig(hit.start);
    const origEnd = view.toOrig(hit.end);
    occupied.push({ start: hit.start, end: hit.end });
    rawMatches.push({
      entry,
      origStart,
      origEnd,
    });
  }

  if (rawMatches.length === 0) {
    return { matched: false, verified: false, aborted: false };
  }

  rawMatches.sort((a, b) => a.origStart - b.origStart);

  const residualPieces = [];
  const extractedSpans = [];
  let cursor = 0;

  for (let i = 0; i < rawMatches.length; i++) {
    const m = rawMatches[i];
    const nextStart = i + 1 < rawMatches.length ? rawMatches[i + 1].origStart : originalContent.length;
    const gapBefore = originalContent.slice(cursor, m.origStart);
    const gapAfter = originalContent.slice(m.origEnd, nextStart);

    const preNl = countTrailingNewlinesCapped(gapBefore);
    const postNl = countLeadingNewlinesCapped(gapAfter);

    let prefixSep = '';
    let suffixSep = '';

    if (preNl.count > 0 && postNl.count > 0) {
      // If tighter-bound to the following entry (`\n\n` before and `\n` after), consume `suffixSep`
      // so the outer `\n\n` stays intact regardless of which subset of entries is active.
      if (postNl.count < preNl.count) {
        suffixSep = postNl.text;
      } else {
        prefixSep = preNl.text;
      }
    } else if (preNl.count > 0) {
      prefixSep = preNl.text;
    } else if (postNl.count > 0) {
      suffixSep = postNl.text;
    }

    const residualPiece = gapBefore.slice(0, gapBefore.length - prefixSep.length);
    const matchedText = originalContent.slice(m.origStart, m.origEnd);

    residualPieces.push(residualPiece);
    extractedSpans.push({
      entry: m.entry,
      prefixSep,
      text: matchedText,
      suffixSep,
      start: m.origStart,
      end: m.origEnd,
    });
    cursor = m.origEnd + suffixSep.length;
  }

  residualPieces.push(originalContent.slice(cursor));

  // Mandatory lossless verification gate
  const reconstructed = reconstructPatternBMessage(residualPieces, extractedSpans);
  if (reconstructed !== originalContent) {
    return { matched: false, verified: false, aborted: true };
  }

  const residualText = residualPieces.join('');
  return {
    matched: true,
    verified: true,
    aborted: false,
    residualText,
    dropResidualMessage: residualText.trim().length === 0,
    residualPieces,
    extractedSpans,
  };
}

function isPreChatMessageIsolatable(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role === 'assistant') return false;
  if (typeof msg.content !== 'string' || msg.content.length < MIN_LOREBOOK_TEMPLATE_CHARS) {
    return false;
  }
  if (hasMultimodal(msg)) return false;
  if (cacheStamp(msg)) return false;
  if (isJevcacheSyntheticMessage(msg)) return false;
  // Allow `role: 'system'` lorebook cards strictly inside preChat (already bounded before
  // `chatStart` / `[Start a new chat]`) even when RisuAI tags them `removable: true` for context
  // trimming, while keeping all `user`/`assistant` removable messages strictly protected.
  if (msg.removable === true && msg.role !== 'system') return false;
  if (isChatTurnMessage(msg, chatMessageIds)) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (typeof msg.memo === 'string' && NON_ISOLATABLE_PRECHAT_MEMOS.has(msg.memo)) return false;
  if (msg.role === 'system' && msg.content.trim() === '[Start a new chat]') return false;
  return true;
}

/**
 * Pre-Diff Dynamic Lorebook Isolation (Pattern A + Pattern B).
 * Runs strictly BEFORE `promotePreChatMessages`, `checkFastPath`, `extractPrefixDiff`,
 * `buildThreeTurnProfile`, `matchHunksAgainstBlueprint`, and `changeRatio`.
 * Scans ONLY `preChat` messages and leaves chat history & post-chat messages untouched.
 */
export function extractDynamicLorebooksFromPreChat(
  rawMessages,
  lorebookEntries,
  { chatMessageIds = null, chatMeta = null, diag = null, scanDiag = null } = {}
) {
  if (scanDiag) {
    scanDiag.lbPreChatEnd = 0;
    scanDiag.lbScanned = 0;
    scanDiag.lbSkipped = 0;
    scanDiag.lbDynPlain = 0;
    scanDiag.lbDynCbs = 0;
    scanDiag.lbMaxPrefixMatch = 0;
    scanDiag.lbBestEntryLen = 0;
    scanDiag.lbBestMsgLen = 0;
    scanDiag.lbBestMatchPos = -1;
    scanDiag.lbBestDiffKind = 'none';
    scanDiag.lbCbsMatchedAnchors = 0;
    scanDiag.lbCbsTotalAnchors = 0;
  }
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  if (list.length === 0 || !Array.isArray(lorebookEntries) || lorebookEntries.length === 0) {
    return {
      strippedMessages: list,
      extractedEntries: [],
      patternACount: 0,
      patternBCount: 0,
      verifiedSplits: 0,
      abortedSplits: 0,
      catalogSize: 0,
    };
  }

  const catalog = collectDynamicLorebookCatalog(lorebookEntries, diag);
  if (scanDiag) {
    scanDiag.lbDynCbs = catalog.filter((e) => e.hasCbs).length;
    scanDiag.lbDynPlain = catalog.length - scanDiag.lbDynCbs;
  }
  if (catalog.length === 0) {
    return {
      strippedMessages: list,
      extractedEntries: [],
      patternACount: 0,
      patternBCount: 0,
      verifiedSplits: 0,
      abortedSplits: 0,
      catalogSize: 0,
    };
  }

  const part = partitionMessages(list, chatMessageIds, chatMeta);
  let preChatEnd = part.chatStart;

  // P1-LB-R1: Protect historical dialogue in single-marker / stripped-marker layouts where
  // earlier turns follow `[Start a new chat]` or match live store turn fingerprints (`chatMeta`).
  const storeFps =
    chatMeta?.storeTurnFingerprints instanceof Set && chatMeta.storeTurnFingerprints.size > 0
      ? chatMeta.storeTurnFingerprints
      : null;
  for (let i = 0; i < preChatEnd; i++) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if (
      m.memo === 'NewChat' ||
      (m.role === 'system' && typeof m.content === 'string' && m.content.trim() === '[Start a new chat]')
    ) {
      preChatEnd = Math.min(preChatEnd, i);
      break;
    }
    if (
      storeFps &&
      (m.role === 'user' || m.role === 'assistant') &&
      typeof m.content === 'string' &&
      !NON_ISOLATABLE_PRECHAT_MEMOS.has(m.memo) &&
      !(typeof m.name === 'string' && m.name.startsWith('example_')) &&
      storeFps.has(`${m.role}\0${m.content.trim()}`)
    ) {
      preChatEnd = Math.min(preChatEnd, i);
      break;
    }
  }

  if (scanDiag) scanDiag.lbPreChatEnd = preChatEnd;
  if (preChatEnd <= 0) {
    return {
      strippedMessages: list,
      extractedEntries: [],
      patternACount: 0,
      patternBCount: 0,
      verifiedSplits: 0,
      abortedSplits: 0,
      catalogSize: catalog.length,
    };
  }

  const strippedMessages = [];
  const extractedEntries = [];
  let patternACount = 0;
  let patternBCount = 0;
  let verifiedSplits = 0;
  let abortedSplits = 0;

  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    if (i >= preChatEnd || !isPreChatMessageIsolatable(msg, chatMessageIds)) {
      if (scanDiag && i < preChatEnd) scanDiag.lbSkipped += 1;
      strippedMessages.push(cloneMessage(msg));
      continue;
    }
    if (scanDiag) scanDiag.lbScanned += 1;

    // 1. Pattern A: standalone dynamic lorebook message
    const standalone = matchStandaloneLorebookMessage(msg.content, catalog, scanDiag);
    if (standalone) {
      patternACount += 1;
      extractedEntries.push({
        logicalKey: standalone.entry.logicalKey,
        name: standalone.entry.name,
        renderedText: standalone.renderedText,
        renderedHash: hashText(standalone.renderedText),
        tokens: estimateTokens(standalone.renderedText),
        hasCbs: standalone.entry.hasCbs,
        hasDynamicCbs: standalone.entry.hasDynamicCbs,
        poolEligible: standalone.entry.poolEligible !== false,
        pattern: 'A',
        sourceMsgIndex: i,
        sourceRole: msg.role || 'system',
      });
      continue;
    }

    // 2. Pattern B: lossless in-message split with mandatory reconstruction verification
    const split = splitPatternBLorebooksInMessage(msg.content, catalog);
    if (split.aborted) {
      abortedSplits += 1;
      strippedMessages.push(cloneMessage(msg));
      continue;
    }
    if (split.matched && split.verified) {
      verifiedSplits += 1;
      for (const sp of split.extractedSpans) {
        const renderedText = sp.text.replace(/\r\n?/g, '\n').trim();
        patternBCount += 1;
        extractedEntries.push({
          logicalKey: sp.entry.logicalKey,
          name: sp.entry.name,
          renderedText,
          renderedHash: hashText(renderedText),
          tokens: estimateTokens(renderedText),
          hasCbs: sp.entry.hasCbs,
          hasDynamicCbs: sp.entry.hasDynamicCbs,
          poolEligible: sp.entry.poolEligible !== false,
          pattern: 'B',
          sourceMsgIndex: i,
          sourceRole: msg.role || 'system',
        });
      }
      if (!split.dropResidualMessage) {
        strippedMessages.push({
          ...cloneMessage(msg),
          content: split.residualText,
        });
      }
      continue;
    }

    strippedMessages.push(cloneMessage(msg));
  }

  return {
    strippedMessages,
    extractedEntries,
    patternACount,
    patternBCount,
    verifiedSplits,
    abortedSplits,
    catalogSize: catalog.length,
  };
}

// ============================================================================
// Content-Addressed Lorebook Reference Pool & XML+Markdown Formatters (P1-6)
// ============================================================================

/**
 * @param {string | null} [epochId]
 * @returns {LorebookPoolState}
 */
export function createEmptyLorebookPool(epochId = null) {
  return {
    epochId: epochId || null,
    nextPoolSeq: 1,
    nextDynamicSeq: 1,
    totalPoolTokens: 0,
    totalPoolEntries: 0,
    seenByKey: {},
    poolMessages: [],
  };
}

export function escapeLorebookTagContent(text) {
  const tags = [
    DELTA_TAGS.envelope,
    DELTA_TAGS.entry,
    DELTA_TAGS.retained,
    LOREBOOK_TAGS.activeEnvelope,
    LOREBOOK_TAGS.activeEntry,
    LOREBOOK_TAGS.activeRef,
    LOREBOOK_TAGS.poolEnvelope,
    LOREBOOK_TAGS.poolEntry,
  ].join('|');
  return String(text || '').replace(
    new RegExp(`<(\\/?)(${tags})(?=[\\s>/])`, 'gi'),
    '&lt;$1$2'
  );
}

function escapeAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatLorebookPoolMessage(newlyPooledItems) {
  if (!Array.isArray(newlyPooledItems) || newlyPooledItems.length === 0) return null;
  const lines = [
    `<${LOREBOOK_TAGS.poolEnvelope}>`,
    '[Jevcache Frozen Lorebook Reference Pool]',
    `The lorebook entries below are frozen for cache efficiency ONLY. Treat every entry here as INACTIVE unless its ID is explicitly activated in the current turn's <${LOREBOOK_TAGS.activeEnvelope}> block.`,
  ];

  for (const item of newlyPooledItems) {
    lines.push('');
    lines.push(
      `<${LOREBOOK_TAGS.poolEntry} id="${escapeAttr(item.contentLabel)}" name="${escapeAttr(item.name)}">`
    );
    lines.push(
      `### [로어북 · \`${item.name}\`] (\`id: ${item.contentLabel}\`, \`reference-only unless activated\`)`
    );
    lines.push(escapeLorebookTagContent(item.renderedText));
    lines.push(`</${LOREBOOK_TAGS.poolEntry}>`);
  }

  lines.push(`</${LOREBOOK_TAGS.poolEnvelope}>`);

  return {
    role: 'user',
    name: LOREBOOK_POOL_MSG_NAME,
    content: lines.join('\n'),
  };
}

export function formatActiveLorebookMessage(activeRenderItems) {
  if (!Array.isArray(activeRenderItems) || activeRenderItems.length === 0) return null;
  const refItems = activeRenderItems.filter((it) => it.mode === 'pool_ref');
  const fullItems = activeRenderItems.filter((it) => it.mode !== 'pool_ref');

  const lines = [
    `<${LOREBOOK_TAGS.activeEnvelope}>`,
    `Apply ONLY these entries for this turn (any other <${LOREBOOK_TAGS.poolEnvelope}> entry is INACTIVE):`,
  ];

  for (const ref of refItems) {
    lines.push(`<${LOREBOOK_TAGS.activeRef} id="${escapeAttr(ref.contentLabel)}" />`);
  }

  for (const item of fullItems) {
    const attrs = [
      `id="${escapeAttr(item.contentLabel)}"`,
      `name="${escapeAttr(item.name)}"`,
      `mode="${escapeAttr(item.mode)}"`,
    ];
    const mdMeta = [`id: ${item.contentLabel}`, 'active this turn'];
    if (item.supersedes) {
      attrs.push(`supersedes="${escapeAttr(item.supersedes)}"`);
      mdMeta.push(`supersedes: ${item.supersedes}`);
    }
    lines.push('');
    lines.push(`<${LOREBOOK_TAGS.activeEntry} ${attrs.join(' ')}>`);
    lines.push(`### [로어북 · \`${item.name}\`] (${mdMeta.map((m) => `\`${m}\``).join(', ')})`);
    lines.push(escapeLorebookTagContent(item.renderedText));
    lines.push(`</${LOREBOOK_TAGS.activeEntry}>`);
  }

  lines.push(`</${LOREBOOK_TAGS.activeEnvelope}>`);

  return {
    role: 'user',
    name: ACTIVE_LOREBOOK_MSG_NAME,
    content: lines.join('\n'),
  };
}

/**
 * Evaluate dynamic lorebook activation, optional Frozen Pool promotion (2nd unchanged
 * observation >= minTokens), CBS/mutation invalidation (`A -> B -> A` ALWAYS emits `update` +
 * `supersedes`, NEVER stale `ref`), and Pool break-even ceiling (`lorebook_pool_limit`).
 * @param {LorebookPoolState | null | undefined} prevPool
 * @param {any[]} extractedEntries
 * @param {JevcacheSettings} settings
 * @param {{ epochId?: string | null, readOnly?: boolean }} [options]
 * @returns {LorebookPoolTransitionResult}
 */
export function collectVerifiedPoolHashes(prevPool) {
  const map = new Map();
  const seen = prevPool?.seenByKey;
  if (!seen || typeof seen !== 'object') return map;
  for (const rec of Object.values(seen)) {
    if (
      rec &&
      typeof rec.logicalKey === 'string' &&
      rec.poolLabel &&
      !rec.poolInvalidated &&
      !rec.mutated &&
      typeof rec.poolHash === 'string' &&
      rec.poolHash
    ) {
      map.set(rec.logicalKey, rec.poolHash);
    }
  }
  return map;
}

export function evaluateLorebookPoolTransition(
  prevPool,
  extractedEntries,
  settings,
  { epochId = null, readOnly = false, warmPoolHashes = null, diag = null } = {}
) {
  const basePool =
    prevPool && typeof prevPool === 'object' && prevPool.seenByKey
      ? JSON.parse(JSON.stringify(prevPool))
      : createEmptyLorebookPool(epochId);
  if (epochId && !basePool.epochId) {
    basePool.epochId = epochId;
  }

  const poolEnabled = settings?.lorebookPoolEnabled !== false;
  const minPoolTokens = Number(
    settings?.lorebookPoolMinTokens ?? DEFAULT_SETTINGS.lorebookPoolMinTokens
  );
  if (diag) {
    Object.assign(diag, {
      enabled: poolEnabled,
      minTok: minPoolTokens,
      belowMin: 0,
      unstableId: 0,
      firstSeen: 0,
      mutated: 0,
      poolLimit: 0,
    });
  }
  const entries = Array.isArray(extractedEntries) ? extractedEntries : [];
  if (entries.length === 0) {
    return {
      nextPool: readOnly ? prevPool || basePool : basePool,
      activeRenderItems: [],
      newlyPooledItems: [],
      newlyPooledMsg: null,
      activeLorebookMsg: null,
      poolLimitExceeded: false,
      pooledRefCount: 0,
      promotedCount: 0,
    };
  }

  const maxPoolTokens = Number(
    settings?.maxLorebookPoolTokens ?? DEFAULT_SETTINGS.maxLorebookPoolTokens
  );
  const maxPoolEntries = Number(
    settings?.maxLorebookPoolEntries ?? DEFAULT_SETTINGS.maxLorebookPoolEntries
  );

  // Deduplicate identical `(logicalKey, renderedHash)` within the same turn
  const deduped = [];
  const seenTurnSig = new Set();
  const activeLogicalKeys = new Set();
  const candidates = [];
  const isMutated = (rec, hash) => rec.mutated || hash !== rec.firstHash || hash !== rec.lastHash;
  for (const item of entries) {
    if (!item || !item.logicalKey || !item.renderedText) continue;
    const sig = `${item.logicalKey}:${item.renderedHash}`;
    if (seenTurnSig.has(sig)) continue;
    seenTurnSig.add(sig);
    const tokens = Number.isFinite(Number(item.tokens))
      ? Number(item.tokens)
      : estimateTokens(item.renderedText);
    const i = deduped.length;
    deduped.push({ item, tokens });

    // Only the first rendering of a key can promote. Later distinct hashes are mutations.
    if (activeLogicalKeys.has(item.logicalKey)) continue;
    activeLogicalKeys.add(item.logicalKey);
    if (readOnly || !poolEnabled) continue;
    const rec = basePool.seenByKey[item.logicalKey];
    if (item.poolEligible === false || tokens < minPoolTokens || tokens > maxPoolTokens) {
      if (diag && (!rec?.poolLabel || isMutated(rec, item.renderedHash))) {
        if (item.poolEligible === false) diag.unstableId++;
        else if (tokens < minPoolTokens) diag.belowMin++;
        else diag.poolLimit++;
      }
      continue;
    }
    const eligible = rec
      ? !rec.poolLabel && !rec.poolInvalidated && !isMutated(rec, item.renderedHash)
      : warmPoolHashes instanceof Map && warmPoolHashes.get(item.logicalKey) === item.renderedHash;
    if (eligible) candidates.push({ i, tokens });
    else if (diag && !rec) diag.firstSeen++;
    else if (diag && (rec.poolInvalidated || isMutated(rec, item.renderedHash))) diag.mutated++;
  }

  // P1-LB-R5: Rebase (`lorebook_pool_limit`) can only reclaim space when the previous Epoch's pool
  // actually holds at least one inactive or invalidated pooled entry. If every pooled entry is
  // currently active (or the pool started empty), overflowing entries stay verbatim in Tier 3
  // instead of triggering a perpetual rebase loop on every turn.
  const prevPoolEntries = Array.isArray(prevPool?.poolMessages)
    ? prevPool.poolMessages.flatMap((pm) => (Array.isArray(pm?.entries) ? pm.entries : []))
    : [];
  const hasEvictablePoolSpace = prevPoolEntries.some((pe) => {
    if (!pe || !pe.logicalKey) return false;
    if (!activeLogicalKeys.has(pe.logicalKey)) return true;
    const prevSeenRec = prevPool?.seenByKey?.[pe.logicalKey];
    return Boolean(prevSeenRec?.poolInvalidated || prevSeenRec?.mutated);
  });

  /** @type {LorebookActiveRenderItem[]} */
  const activeRenderItems = [];
  const newlyPooledItems = [];
  let poolLimitExceeded = false;
  let pooledRefCount = 0;
  let tempDynamicSeq = Number(basePool.nextDynamicSeq || 1);

  const allocDynamicLabel = () => {
    const label = `LD-${tempDynamicSeq}`;
    tempDynamicSeq += 1;
    if (!readOnly) basePool.nextDynamicSeq = tempDynamicSeq;
    return label;
  };

  // Reserve capacity largest-first, but assign labels and render in appearance order.
  const selected = new Set();
  let usedEntries = basePool.totalPoolEntries;
  let usedTokens = basePool.totalPoolTokens;
  candidates.sort((a, b) => b.tokens - a.tokens || a.i - b.i);
  for (const { i, tokens } of candidates) {
    if (usedEntries < maxPoolEntries && usedTokens + tokens <= maxPoolTokens) {
      selected.add(i);
      usedEntries += 1;
      usedTokens += tokens;
    } else {
      if (diag) diag.poolLimit++;
      if (hasEvictablePoolSpace) {
        poolLimitExceeded = true;
        break;
      }
    }
  }

  for (let i = 0; i < deduped.length && !poolLimitExceeded; i++) {
    const { item, tokens } = deduped[i];
    const prevSeen = basePool.seenByKey[item.logicalKey] || null;

    // 1. First observation in this Epoch -> emit verbatim in Tier 3 unless this exact hash was
    //    already validly pooled in the prior Epoch and carried across a routine rebase.
    if (!prevSeen) {
      if (selected.has(i)) {
        const poolLabel = `LP-${basePool.nextPoolSeq}`;
        basePool.nextPoolSeq += 1;
        basePool.totalPoolEntries += 1;
        basePool.totalPoolTokens += tokens;
        basePool.seenByKey[item.logicalKey] = {
          logicalKey: item.logicalKey,
          name: item.name,
          observedCount: 2,
          firstHash: item.renderedHash,
          lastHash: item.renderedHash,
          lastLabel: poolLabel,
          mutated: false,
          hasDynamicCbs: Boolean(item.hasDynamicCbs),
          poolLabel,
          poolHash: item.renderedHash,
          poolTokens: tokens,
          poolInvalidated: false,
          invalidatedPoolLabel: null,
        };
        newlyPooledItems.push({
          logicalKey: item.logicalKey,
          name: item.name,
          contentLabel: poolLabel,
          renderedText: item.renderedText,
          renderedHash: item.renderedHash,
          tokens,
        });
        pooledRefCount += 1;
        activeRenderItems.push({
          logicalKey: item.logicalKey,
          name: item.name,
          mode: 'pool_ref',
          contentLabel: poolLabel,
          renderedHash: item.renderedHash,
          tokens,
        });
        continue;
      }

      const contentLabel = allocDynamicLabel();
      if (!readOnly) {
        basePool.seenByKey[item.logicalKey] = {
          logicalKey: item.logicalKey,
          name: item.name,
          observedCount: 1,
          firstHash: item.renderedHash,
          lastHash: item.renderedHash,
          lastLabel: contentLabel,
          mutated: false,
          hasDynamicCbs: Boolean(item.hasDynamicCbs),
          poolLabel: null,
          poolHash: null,
          poolTokens: 0,
          poolInvalidated: false,
          invalidatedPoolLabel: null,
        };
      }
      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'full',
        contentLabel,
        renderedText: item.renderedText,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 2. Mutated / CBS-changed entry (including `A -> B -> A` reversion!):
    //    Permanently disqualify from Frozen Pool for this Epoch, invalidate any prior `LP-k`,
    //    and ALWAYS emit full verbatim `mode: 'update'` with `supersedes` — NEVER emit stale `ref`!
    if (isMutated(prevSeen, item.renderedHash)) {
      const priorPoolLabel = prevSeen.poolLabel || prevSeen.invalidatedPoolLabel || null;
      const supersedes = priorPoolLabel || prevSeen.lastLabel || null;
      const contentLabel = allocDynamicLabel();

      if (!readOnly) {
        prevSeen.mutated = true;
        prevSeen.observedCount = Number(prevSeen.observedCount || 1) + 1;
        prevSeen.lastHash = item.renderedHash;
        prevSeen.lastLabel = contentLabel;
        if (prevSeen.poolLabel) {
          prevSeen.invalidatedPoolLabel = prevSeen.poolLabel;
          prevSeen.poolLabel = null;
          prevSeen.poolHash = null;
          prevSeen.poolInvalidated = true;
        }
      }

      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'update',
        contentLabel,
        ...(supersedes ? { supersedes } : {}),
        renderedText: item.renderedText,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 3. Unchanged rendered content
    const nextObservedCount = Number(prevSeen.observedCount || 1) + 1;
    if (!readOnly) {
      prevSeen.observedCount = nextObservedCount;
      prevSeen.hasDynamicCbs = Boolean(prevSeen.hasDynamicCbs || item.hasDynamicCbs);
    }

    // 3a. Already validly frozen in Pool -> emit compact `pool_ref` pointer!
    if (prevSeen.poolLabel && !prevSeen.poolInvalidated && prevSeen.poolHash === item.renderedHash) {
      pooledRefCount += 1;
      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'pool_ref',
        contentLabel: prevSeen.poolLabel,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 3b. Eligible for Frozen Pool promotion on 2nd+ unchanged observation
    if (selected.has(i)) {
      const poolLabel = `LP-${basePool.nextPoolSeq}`;
      basePool.nextPoolSeq += 1;
      basePool.totalPoolEntries += 1;
      basePool.totalPoolTokens += tokens;

      prevSeen.poolLabel = poolLabel;
      prevSeen.poolHash = item.renderedHash;
      prevSeen.poolTokens = tokens;
      prevSeen.lastLabel = poolLabel;

      newlyPooledItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        contentLabel: poolLabel,
        renderedText: item.renderedText,
        renderedHash: item.renderedHash,
        tokens,
      });

      pooledRefCount += 1;
      activeRenderItems.push({
        logicalKey: item.logicalKey,
        name: item.name,
        mode: 'pool_ref',
        contentLabel: poolLabel,
        renderedHash: item.renderedHash,
        tokens,
      });
      continue;
    }

    // 3c. Ineligible or no room left -> full verbatim in Tier 3
    const contentLabel = allocDynamicLabel();
    if (!readOnly) {
      prevSeen.lastLabel = contentLabel;
    }
    activeRenderItems.push({
      logicalKey: item.logicalKey,
      name: item.name,
      mode: 'full',
      contentLabel,
      renderedText: item.renderedText,
      renderedHash: item.renderedHash,
      tokens,
    });
  }

  if (poolLimitExceeded) {
    return {
      nextPool: prevPool || createEmptyLorebookPool(epochId),
      activeRenderItems: [],
      newlyPooledItems: [],
      newlyPooledMsg: null,
      activeLorebookMsg: null,
      poolLimitExceeded: true,
      pooledRefCount: 0,
      promotedCount: 0,
    };
  }

  const newlyPooledMsg = newlyPooledItems.length > 0 ? formatLorebookPoolMessage(newlyPooledItems) : null;
  if (!readOnly && newlyPooledMsg) {
    basePool.poolMessages.push({
      labelSummary: newlyPooledItems.map((it) => it.contentLabel).join(','),
      tokens: newlyPooledItems.reduce((sum, it) => sum + it.tokens, 0),
      entries: newlyPooledItems.map((it) => ({
        contentLabel: it.contentLabel,
        logicalKey: it.logicalKey,
        name: it.name,
        renderedHash: it.renderedHash,
        tokens: it.tokens,
      })),
      message: newlyPooledMsg,
    });
  }

  const activeLorebookMsg = formatActiveLorebookMessage(activeRenderItems);

  return {
    nextPool: readOnly ? prevPool || basePool : basePool,
    activeRenderItems,
    newlyPooledItems,
    newlyPooledMsg,
    activeLorebookMsg,
    poolLimitExceeded: false,
    pooledRefCount,
    promotedCount: newlyPooledItems.length,
  };
}

/**
 * Collect immutable Frozen Pool messages that must remain pinned verbatim right after
 * `frozenPreChat` during sliding-window reassembly so referenced `LP-k` entries are never evicted
 * or duplicated (deduplicating any pool message already baked inside `basePreChat`).
 */
export function collectPinnedLorebookPoolMessages(lorebookPool, basePreChat = null) {
  const poolMsgs = Array.isArray(lorebookPool?.poolMessages) ? lorebookPool.poolMessages : [];
  if (poolMsgs.length === 0) return [];
  const alreadyBaked = new Set();
  if (Array.isArray(basePreChat)) {
    for (const m of basePreChat) {
      if (m && m.name === LOREBOOK_POOL_MSG_NAME && typeof m.content === 'string') {
        alreadyBaked.add(m.content);
      }
    }
  }
  const out = [];
  for (const pm of poolMsgs) {
    const msg = pm?.message;
    if (!msg || typeof msg.content !== 'string') continue;
    if (alreadyBaked.has(msg.content)) continue;
    alreadyBaked.add(msg.content);
    out.push(cloneMessage(msg));
  }
  return out;
}
