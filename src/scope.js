import { DELTA_TAGS, hashText } from './config.js';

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

export function cloneMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  if (Array.isArray(msg.multimodals)) {
    copy.multimodals = msg.multimodals.map((m) => (m && typeof m === 'object' ? { ...m } : m));
  }
  if (Array.isArray(msg.images)) {
    copy.images = msg.images.map((m) => (m && typeof m === 'object' ? { ...m } : m));
  }
  if (Array.isArray(msg.attr)) {
    copy.attr = [...msg.attr];
  }
  if (Array.isArray(msg.thoughts)) {
    copy.thoughts = [...msg.thoughts];
  }
  return copy;
}

export function cloneMessages(messages) {
  return Array.isArray(messages) ? messages.map(cloneMessage) : [];
}

export function multimodalFingerprint(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const parts = [];
  if (Array.isArray(msg.multimodals) && msg.multimodals.length > 0) {
    for (const m of msg.multimodals) {
      const b64 = typeof m?.base64 === 'string' ? m.base64 : '';
      parts.push(
        `mm:${m?.type || 'unknown'}:${b64.length}:${b64.slice(0, 48)}:${b64.slice(-48)}`
      );
    }
  }
  if (Array.isArray(msg.images) && msg.images.length > 0) {
    for (const img of msg.images) {
      const data = typeof img?.data === 'string' ? img.data : typeof img?.url === 'string' ? img.url : '';
      parts.push(
        `img:${img?.mediaType || img?.type || 'unknown'}:${data.length}:${data.slice(0, 48)}:${data.slice(-48)}`
      );
    }
  }
  return parts.length > 0 ? hashText(parts.join('|')) : '';
}

export function hasMultimodal(msg) {
  return Boolean(
    msg &&
      ((Array.isArray(msg.multimodals) && msg.multimodals.length > 0) ||
        (Array.isArray(msg.images) && msg.images.length > 0))
  );
}

export function messageFingerprint(msg) {
  if (!msg || typeof msg !== 'object') return 'null';
  const role = String(msg.role || '');
  const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
  const name = typeof msg.name === 'string' ? msg.name : '';
  const mm = multimodalFingerprint(msg);
  return hashText(`${role}\x00${name}\x00${mm}\x00${content}`);
}

export function rawMessagesHash(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return hashText(list.map((m) => `${m?.memo || ''}:${messageFingerprint(m)}`).join('\n'));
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

export function isChatTurnMessage(msg, chatMessageIds) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role !== 'user' && msg.role !== 'assistant') return false;
  if (msg.name === DELTA_MSG_NAME) return false;
  if (typeof msg.name === 'string' && msg.name.startsWith('example_')) return false;
  if (isContinueMessage(msg)) return true;
  if (chatMessageIds && chatMessageIds.size > 0) {
    return typeof msg.memo === 'string' && chatMessageIds.has(msg.memo);
  }
  if (typeof msg.memo === 'string' && msg.memo.trim() && !NON_CHAT_MEMOS.has(msg.memo)) {
    return true;
  }
  return false;
}

/**
 * Partition a RisuAI OpenAIChat[] array into:
 * - preChat: system/character/lorebook messages before the conversation history
 * - chatEnd: index of the last actual chat turn message (-1 if none)
 * - chatIndices: indices of all chat turn messages
 * - postChatStart: index where trailing post-history instructions begin (messages.length if none)
 */
export function partitionMessages(messages, chatMessageIds) {
  const list = Array.isArray(messages) ? messages : [];
  const chatIndices = [];
  for (let i = 0; i < list.length; i++) {
    if (isChatTurnMessage(list[i], chatMessageIds)) {
      chatIndices.push(i);
    }
  }

  // Fallback when memos are absent (e.g., synthetic/minimal chat prompts):
  // treat user/assistant messages after initial system block as chat turns.
  if (chatIndices.length === 0) {
    let sawNonSystem = false;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      if (m.name === DELTA_MSG_NAME) continue;
      if (typeof m.name === 'string' && m.name.startsWith('example_')) continue;
      if (m.role === 'user' || m.role === 'assistant') {
        sawNonSystem = true;
        chatIndices.push(i);
      } else if (sawNonSystem && m.role === 'system') {
        // Inline or trailing system message — do not push as chat turn
      }
    }
  }

  const chatStart = chatIndices.length > 0 ? chatIndices[0] : list.length;
  const chatEnd = chatIndices.length > 0 ? chatIndices[chatIndices.length - 1] : -1;
  const postChatStart = chatEnd >= 0 ? chatEnd + 1 : list.length;

  return {
    chatIndices,
    chatStart,
    chatEnd,
    postChatStart,
    firstChatId: chatIndices.length > 0 ? getTurnMessageId(list[chatIndices[0]], chatIndices[0]) : null,
  };
}

export function getTurnMessageId(msg, fallbackIndex) {
  if (msg && typeof msg.memo === 'string' && msg.memo.trim() && !NON_CHAT_MEMOS.has(msg.memo)) {
    return msg.memo.trim();
  }
  return `idx:${fallbackIndex}`;
}

export function findActiveUserTurn(messages, chatMessageIds) {
  const list = Array.isArray(messages) ? messages : [];
  const part = partitionMessages(list, chatMessageIds);
  for (let i = part.chatIndices.length - 1; i >= 0; i--) {
    const idx = part.chatIndices[i];
    const m = list[idx];
    if (m && m.role === 'user' && !isContinueMessage(m)) {
      return {
        index: idx,
        id: getTurnMessageId(m, idx),
        message: m,
        messageHash: messageFingerprint(m),
      };
    }
  }
  return null;
}

export function isContinueMessage(msg) {
  if (!msg || typeof msg.content !== 'string') return false;
  return msg.content.trim() === CONTINUE_SENTINEL;
}

export function detectContinueRequest(messages, prevRawMessages, chatMessageIds) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return false;
  // Explicit RisuAI continue sentinel
  for (let i = list.length - 1; i >= Math.max(0, list.length - 3); i--) {
    if (isContinueMessage(list[i])) return true;
  }
  // Trailing chat message is assistant (user clicked "Continue" on assistant reply)
  const part = partitionMessages(list, chatMessageIds);
  if (part.chatEnd >= 0 && list[part.chatEnd]?.role === 'assistant') {
    if (Array.isArray(prevRawMessages) && prevRawMessages.length > 0) {
      return true;
    }
  }
  return false;
}

export function detectReroll(messages, prevScopeState, chatMessageIds) {
  if (!prevScopeState || !prevScopeState.ledger) return { isReroll: false, sameUserContent: false };
  const activeUser = findActiveUserTurn(messages, chatMessageIds);
  if (!activeUser) return { isReroll: false, sameUserContent: false };

  const turns = Array.isArray(prevScopeState.ledger.turns) ? prevScopeState.ledger.turns : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  if (lastTurn && lastTurn.id && lastTurn.id === activeUser.id) {
    return {
      isReroll: true,
      sameUserContent: lastTurn.messageHash === activeUser.messageHash,
      turnId: activeUser.id,
      turnIndex: turns.length - 1,
    };
  }

  // Also check against previous raw snapshot's last user message even when no delta turn was recorded yet.
  if (prevScopeState.lastActiveUserId && prevScopeState.lastActiveUserId === activeUser.id) {
    return {
      isReroll: true,
      sameUserContent: prevScopeState.lastActiveUserHash === activeUser.messageHash,
      turnId: activeUser.id,
      turnIndex: -1,
    };
  }

  return { isReroll: false, sameUserContent: false };
}

export function detectRewrittenHistory(prevRawMessages, currRawMessages, chatMessageIds) {
  if (!Array.isArray(prevRawMessages) || !Array.isArray(currRawMessages)) {
    return {
      rewrittenCount: 0,
      deletedCount: 0,
      midDeletedCount: 0,
      frontTrimmedCount: 0,
      frontTrimmedIds: new Set(),
      survivingChatIds: new Set(),
      chatCleared: false,
      rewrittenIndices: [],
    };
  }
  const prevPart = partitionMessages(prevRawMessages, chatMessageIds);
  const currPart = partitionMessages(currRawMessages, chatMessageIds);

  const currById = new Map();
  for (const idx of currPart.chatIndices) {
    const m = currRawMessages[idx];
    const id = getTurnMessageId(m, idx);
    currById.set(id, { index: idx, fp: messageFingerprint(m), msg: m });
  }

  const prevEntries = prevPart.chatIndices.map((idx) => {
    const m = prevRawMessages[idx];
    return { index: idx, id: getTurnMessageId(m, idx), fp: messageFingerprint(m) };
  });

  // Find the first previous chat turn that still exists in the current prompt window.
  // Contiguous missing entries BEFORE it are normal maxContext sliding-window trims;
  // missing entries AFTER it are genuine user deletions.
  let firstSurvivingPos = -1;
  for (let p = 0; p < prevEntries.length; p++) {
    if (currById.has(prevEntries[p].id)) {
      firstSurvivingPos = p;
      break;
    }
  }

  const frontTrimmedIds = new Set();
  const survivingChatIds = new Set();
  const rewrittenIndices = [];
  let rewrittenCount = 0;
  let midDeletedCount = 0;
  let chatCleared = false;

  if (firstSurvivingPos === -1) {
    if (prevEntries.length > 0) {
      if (currPart.chatIndices.length <= 1 && prevEntries.length > 1) {
        // User cleared/restarted the chat.
        chatCleared = true;
        midDeletedCount = prevEntries.length;
      } else {
        // Ultra-narrow sliding window where all previous turns slid out together.
        for (const pe of prevEntries) {
          frontTrimmedIds.add(pe.id);
        }
      }
    }
  } else {
    for (let p = 0; p < firstSurvivingPos; p++) {
      frontTrimmedIds.add(prevEntries[p].id);
    }
    for (let p = firstSurvivingPos; p < prevEntries.length; p++) {
      const pe = prevEntries[p];
      const currEntry = currById.get(pe.id);
      if (!currEntry) {
        midDeletedCount += 1;
      } else {
        survivingChatIds.add(pe.id);
        // Check historical edits (ignore the very last turn if it's being rerolled/edited)
        if (p < prevEntries.length - 1 && currEntry.fp !== pe.fp) {
          rewrittenCount += 1;
          rewrittenIndices.push(currEntry.index);
        }
      }
    }
  }

  return {
    rewrittenCount,
    deletedCount: midDeletedCount,
    midDeletedCount,
    frontTrimmedCount: frontTrimmedIds.size,
    frontTrimmedIds,
    survivingChatIds,
    chatCleared,
    rewrittenIndices,
  };
}

export async function resolveChatScope(api, messages, settings) {
  let charId = 'default';
  let chatId = 'default';
  let charName = '';
  const chatMessageIds = new Set();
  const lorebookHints = [];

  if (api) {
    try {
      const charIdx =
        typeof api.getCurrentCharacterIndex === 'function'
          ? await api.getCurrentCharacterIndex()
          : -1;
      const chatIdx =
        typeof api.getCurrentChatIndex === 'function' ? await api.getCurrentChatIndex() : -1;

      const char =
        typeof api.getCharacter === 'function'
          ? await api.getCharacter()
          : charIdx >= 0 && typeof api.getCharacterFromIndex === 'function'
            ? await api.getCharacterFromIndex(charIdx)
            : null;

      if (char && typeof char === 'object') {
        charId = String(char.chaId || (charIdx >= 0 ? `idx_${charIdx}` : 'default'));
        charName = String(char.name || '');
        const chat =
          chatIdx >= 0 && Array.isArray(char.chats) && char.chats[chatIdx]
            ? char.chats[chatIdx]
            : charIdx >= 0 && chatIdx >= 0 && typeof api.getChatFromIndex === 'function'
              ? await api.getChatFromIndex(charIdx, chatIdx)
              : null;

        if (chat && typeof chat === 'object') {
          chatId = String(chat.id || (chatIdx >= 0 ? `chat_${chatIdx}` : 'default'));
          if (Array.isArray(chat.message)) {
            for (const entry of chat.message) {
              if (entry && typeof entry.chatId === 'string' && entry.chatId.trim()) {
                chatMessageIds.add(entry.chatId.trim());
              }
            }
          }
        } else if (chatIdx >= 0) {
          chatId = `chat_${chatIdx}`;
        }
      } else if (charIdx >= 0) {
        charId = `idx_${charIdx}`;
        if (chatIdx >= 0) chatId = `chat_${chatIdx}`;
      }
    } catch {
      // Fall back safely to message-derived scope
    }

    if (settings?.useLorebookHints !== false && typeof api.getCurrentLorebookEntries === 'function') {
      try {
        const entries = await api.getCurrentLorebookEntries();
        if (Array.isArray(entries)) {
          for (const e of entries) {
            const body = typeof e?.content === 'string' ? e.content.trim() : '';
            if (!body || body.length < 12) continue;
            const name = String(e?.comment || e?.key || '').trim();
            if (!name) continue;
            lorebookHints.push({
              name,
              snippet: body.slice(0, 120),
              alwaysActive: Boolean(e?.alwaysActive),
            });
          }
        }
      } catch {
        // Optional hint only — ignore failures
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
    lorebookHints,
  };
}
