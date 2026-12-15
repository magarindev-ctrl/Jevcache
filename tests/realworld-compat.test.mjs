import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SETTINGS, STORAGE_KEYS } from '../src/config.js';
import {
  DELTA_MSG_NAME,
  rawMessagesHash,
  partitionMessages,
  analyzeSingleTurnTailSlots,
  analyzeShiftedTailSlots,
  freezeHeavyKeptTailSlots,
  validateTailPlan,
  detectRewrittenHistory,
  getTailSlotLockReason,
  syncCacheBreakpointsFromRaw,
  matchesGreetingText,
  matchesWrappedOrSystemizedTurn,
  alignRenderedChatTurns,
  diagnoseTurnCorrespondence,
  resolveChatScope,
} from '../src/scope.js';
import { extractPrefixDiff } from '../src/diff.js';
import { extractDynamicLorebooksFromPreChat } from '../src/lorebook.js';
import { processRequestTurn } from '../src/rebuilder.js';
import { createJevcacheController, initJevcachePlugin } from '../src/main.js';
import { createSettingsUI } from '../src/ui.js';
import { createStorage } from '../src/storage.js';

const STATIC_SYSTEM_PREFIX =
  'You are an immersive roleplay narrator. Keep tone consistent, preserve continuity, and follow all world rules.\n'.repeat(12);

function makeMapDriver(map, { failWrite = false } = {}) {
  return {
    async getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async setItem(k, v) {
      if (failWrite) return false;
      map.set(k, v);
      return true;
    },
    async removeItem(k) {
      map.delete(k);
    },
  };
}

function makeMockJevFetch() {
  return async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) {
        if (q.startsWith('s')) {
          answers[q] = { type: 'choice', choice: 'freeze_base_and_diff', confidence: 0.94 };
        } else {
          answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
        }
      } else if (q.endsWith('_role')) {
        answers[q] = { type: 'choice', choice: 'system', confidence: 0.9 };
      } else if (q.endsWith('_recency')) {
        answers[q] = { type: 'noul', noul: 0.1 };
      } else if (q.endsWith('_boundary')) {
        answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      } else if (q.endsWith('_source')) {
        answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      } else if (q.endsWith('_contradiction')) {
        answers[q] = { type: 'noul', noul: 0.1 };
      } else if (q.endsWith('_priority')) {
        answers[q] = { type: 'score', score: 1.5 };
      }
    }
    const payload = JSON.stringify({
      model: 'typesafe/jev-1.14-test',
      answers,
      usage: { input_tokens: 120, output_tokens: 12, cost: 0.00001 },
    });
    return {
      ok: true,
      status: 200,
      async json() {
        return JSON.parse(payload);
      },
      async text() {
        return payload;
      },
    };
  };
}

function build36SegPreset({
  turnNum = 1,
  hp = 100,
  marks = 'id',
  tailSuffixRole = 'user',
  assistantCardContent = `확인했습니다. 모든 지침과 서술 규칙을 준수하여 다음 장면을 자연스럽게 이어가겠습니다.\n${'가'.repeat(284)}`,
  assistantCardRemovable = undefined,
  includeCachePoints = true,
  includeNewChatMarker = true,
  includeEarlyAssistant = true,
  historyTransform = 'original',
  greetingText = null,
  extraPreLoreCount = 0,
}) {
  const hist = [];
  for (let t = 0; t < turnNum; t++) {
    hist.push({
      chatId: `u-${t + 1}`,
      role: 'user',
      data: `유저의 행동 ${t + 1}: 조심스럽게 문 너머를 살피며 주변의 기척을 확인한다.`,
    });
    if (t < turnNum - 1) {
      hist.push({
        chatId: `a-${t + 1}`,
        role: 'char',
        data: `어시스턴트 응답 ${t + 1}: 복도 끝에서 희미한 등불 빛이 흔들리며 천천히 발소리가 다가온다. ${'서술 '.repeat(40)}`,
      });
    }
  }

  const extraPreLore = [];
  for (let k = 0; k < extraPreLoreCount; k++) {
    extraPreLore.push({
      role: 'user',
      content: `system: (구조 블록 #${k + 1})\n${`배경 설정 단락 ${k + 1} `.repeat(18)}`,
    });
  }

  const pre = [
    { role: 'system', content: `${STATIC_SYSTEM_PREFIX}<Status>\nHP: ${hp}/100\n</Status>` },
    { role: 'user', content: '# Overall\n전체 세계관 개요 설명입니다.' },
    ...(includeEarlyAssistant
      ? [{ role: 'assistant', content: '알겠습니다. 세계관 개요와 톤을 반영하겠습니다. '.repeat(6) }]
      : []),
    { role: 'user', content: `system: # Setting 하은\n${'하은 설정 '.repeat(60)}` },
    { role: 'user', content: `system: # Setting 진솔(PC)\n${'진솔 설정 '.repeat(25)}` },
    ...extraPreLore,
    ...(includeNewChatMarker ? [{ role: 'system', memo: 'NewChat', content: '[Start a new chat]' }] : []),
  ];

  const greetingMsgs = greetingText
    ? [{ role: 'assistant', removable: true, content: greetingText }]
    : [];

  const chatMsgs = hist.map((entry, idx) => {
    const isBpTurn = includeCachePoints && hist.length >= 3 && idx === hist.length - 3;
    const meta = {
      ...(marks === 'id' ? { memo: entry.chatId } : {}),
      ...(marks === 'none' ? {} : { removable: true }),
      ...(isBpTurn ? { cachePoint: true } : {}),
    };
    const sysMeta = {
      ...(marks === 'none' ? {} : { removable: true }),
      ...(isBpTurn ? { cachePoint: true } : {}),
    };
    if (entry.role === 'user') {
      if (historyTransform === 'system_all') {
        return { role: 'system', content: `user: ${entry.data}`, ...sysMeta };
      }
      return { role: 'user', content: entry.data, ...meta };
    }
    if (historyTransform === 'wrap') {
      return { role: 'assistant', content: `<story>\n${entry.data}\n</story>`, ...meta };
    }
    if (historyTransform === 'user_system') {
      return { role: 'user', content: `system: assistant: ${entry.data}`, ...meta };
    }
    if (historyTransform === 'system_assist' || historyTransform === 'system_all') {
      return { role: 'system', content: `assistant: ${entry.data}`, ...sysMeta };
    }
    return { role: 'assistant', content: entry.data, ...meta };
  });

  const post = [
    { role: 'user', content: 'Depth note 1: 현재 장면의 분위기를 유지하세요.' },
    { role: 'user', content: 'Depth note 2: 캐릭터 말투를 일관되게 쓰세요.' },
    { role: 'user', content: `system: # Guidance\n${'지침 문단 '.repeat(35)}` },
    { role: 'user', content: `보조 스타일 안내문입니다. ${'스타일 '.repeat(45)}` },
    {
      role: 'assistant',
      content: assistantCardContent,
      ...(assistantCardRemovable !== undefined ? { removable: assistantCardRemovable } : {}),
      ...(includeCachePoints ? { cachePoint: true } : {}),
    },
    { role: tailSuffixRole, content: `<tracker>\nTurn: ${turnNum}\n${'추적 항목 '.repeat(90)}\n</tracker>` },
    { role: tailSuffixRole, content: `<rules>\n${'정적 후미 규칙 '.repeat(130)}\n</rules>` },
    { role: tailSuffixRole, content: '짧은 체크' },
    { role: tailSuffixRole, content: `<memory>\nEpisode ${turnNum}\n${'장기기억 요약 '.repeat(360)}\n</memory>` },
    { role: 'user', content: '지금까지의 맥락과 설정을 반영해 다음 장면을 작성해 주세요.' },
  ];

  return {
    chat: { id: 'chat-36seg', message: hist },
    messages: [...pre, ...greetingMsgs, ...chatMsgs, ...post],
    assistantCardContent,
  };
}

test('P0-A & P0-B: 36-segment RisuAI preset with unmarked 333-char #31 assistant + #32..#36 user cards observes on Turn 1, auto-confirms on Turn 2, caches on Turns 3-4, and preserves #31 + moving cachePoint', async () => {
  const local = new Map();
  const plugin = new Map();
  const chats = [{ id: 'chat-36seg', message: [] }];
  let clock = 1_700_000_000_000;

  const api = {
    getLocalPluginStorage: async () => makeMapDriver(local),
    pluginStorage: makeMapDriver(plugin),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getChatFromIndex: async () => chats[0],
    getCharacterFromIndex: async () => ({ chaId: 'char-haeun', name: '하은', chats }),
    getCurrentLorebookEntries: async () => [],
  };

  const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => clock });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    apiProvider: 'openrouter',
    blueprintReuseEnabled: false,
    tailOptimizationEnabled: true,
    strictScopeGuard: true,
  });
  await ctrl.saveApiKey('sk-or-v1-test-36seg', 'openrouter');
  await ctrl.manualResetCurrentScope();

  // Turn 1 (cold after manual reset): unverified 333-char unmarked #31 assistant card safely passes
  // through WITHOUT touching ScopeState, while recording explicit `request.passthrough` observability.
  clock += 41_000;
  const t1 = build36SegPreset({ turnNum: 2, hp: 100 });
  chats[0].message = t1.chat.message;
  const out1 = await ctrl.handleBeforeRequest(t1.messages, 'model');
  assert.deepEqual(out1, t1.messages, 'Cold Turn 1 with unverified #31 assistant card must passthrough safely');
  assert.equal((await ctrl.getStats()).totalRequests, 0);
  assert.equal(await ctrl.getCurrentScopeSummary(), null);
  const logs1 = await ctrl.getLogs();
  assert.equal(logs1[0].event, 'request.passthrough');
  assert.equal(logs1[0].details.reason, 'unverified_assistant_before_trailing_user');
  assert.equal(logs1[0].details.observingTemplateCard, true);
  assert.ok(!JSON.stringify(logs1[0]).includes('확인했습니다'), 'Passthrough log must never leak raw prompt text');
  const hookStat1 = ctrl.getHookStatus();
  assert.equal(hookStat1.passthroughCount, 1);
  assert.equal(hookStat1.lastPassthroughReason, 'unverified_assistant_before_trailing_user');

  // Turn 2 (store advances +2 with brand-new user turn, identical #31 recurs):
  // Auto-confirms #31 as a verified static template card and creates baseline!
  clock += 60_000;
  const t2 = build36SegPreset({ turnNum: 3, hp: 100 });
  chats[0].message = t2.chat.message;
  const out2 = await ctrl.handleBeforeRequest(t2.messages, 'model');
  const logs2 = await ctrl.getLogs();
  assert.equal(logs2[0].event, 'request.baseline_created', 'Turn 2 must auto-confirm #31 and create baseline');
  const assistIdx2 = out2.findIndex((m) => m.content === t2.assistantCardContent);
  assert.ok(assistIdx2 >= 0, '#31 assistant card must remain present');
  assert.equal(out2[assistIdx2].role, 'assistant', '#31 assistant card must NOT be converted to system');
  assert.equal(out2[assistIdx2].cachePoint, true, '#31 cachePoint must stay intact');

  // Turn 3 (prefix mutates HP 100->85, chat advances, cachePoint moves from u-2 to u-3):
  // Must relocate diff to tail, keep prefix frozen, protect #31, and refresh cachePoint cleanly!
  clock += 60_000;
  const t3 = build36SegPreset({ turnNum: 4, hp: 85 });
  chats[0].message = t3.chat.message;
  const out3 = await ctrl.handleBeforeRequest(t3.messages, 'model');
  const logs3 = await ctrl.getLogs();
  assert.equal(logs3[0].event, 'request.relocated', 'Turn 3 must relocate prefix diff');
  assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 85/100')));
  const bpMemos3 = out3.filter((m) => m.cachePoint === true).map((m) => m.memo || m.role);
  assert.ok(bpMemos3.includes('u-3'), `Moving chat cachePoint must update to u-3, got: ${JSON.stringify(bpMemos3)}`);
  assert.ok(!bpMemos3.includes('u-2'), `Stale u-2 cachePoint must be cleared, got: ${JSON.stringify(bpMemos3)}`);
  assert.ok(bpMemos3.includes('assistant'), `#31 assistant cachePoint must remain set, got: ${JSON.stringify(bpMemos3)}`);

  // Manual reset on THIS already-verified scope preserves proven #31 so Turn 4 creates baseline immediately!
  await ctrl.manualResetCurrentScope();
  clock += 45_000;
  const t4 = build36SegPreset({ turnNum: 5, hp: 80 });
  chats[0].message = t4.chat.message;
  await ctrl.handleBeforeRequest(t4.messages, 'model');
  assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created');

  // clearAllScopes wipes verified template cards cleanly (returns to cold observation safety)
  await ctrl.clearAllScopes();
  clock += 45_000;
  const outAfterClear = await ctrl.handleBeforeRequest(t4.messages, 'model');
  assert.deepEqual(outAfterClear, t4.messages);
  assert.equal((await ctrl.getLogs())[0].event, 'request.passthrough');
});

test('P0-B: #31 structural stub (<thought>) followed by #32..#36 user cards works on Turn 1 cold start, while foreign branch assistant reply at #31 stays strictly blocked', async () => {
  // Part A: <thought> at #31 followed by #32..#36 user cards works immediately on Turn 1
  {
    const local = new Map();
    const plugin = new Map();
    const t1 = build36SegPreset({ turnNum: 2, hp: 100, assistantCardContent: '<thought>' });
    const chats = [t1.chat];
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chats[0],
      getCharacterFromIndex: async () => ({ chaId: 'char-stub', name: '하은', chats }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 50_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-test-stub', 'openrouter');
    await ctrl.handleBeforeRequest(t1.messages, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created');
  }

  // Part B: Foreign branch assistant reply at identical #31 position (333 chars) followed by #32..#36 user cards
  // MUST be rejected on both cold and warm destination Chat B without contaminating Chat B!
  for (const warm of [false, true]) {
    const local = new Map();
    const plugin = new Map();
    const sharedHist = [
      { chatId: 'u-1', role: 'user', data: '탑 입구에 도착해서 횃불을 켠다.' },
      { chatId: 'a-1', role: 'char', data: '철문이 천천히 열리며 차가운 바람이 불어 나온다.' },
      { chatId: 'u-2', role: 'user', data: '계단을 올라가며 주변을 살핀다.' },
    ];
    const foreignReplyA = `나는 비밀 상자를 열어 왕관을 손에 넣었다. ${'외부 분기 서술 '.repeat(35)}`;
    const chats = [
      { id: 'fork_a', message: [...sharedHist, { chatId: 'a-2-a', role: 'char', data: foreignReplyA }] },
      { id: 'fork_b', message: [...sharedHist] },
    ];
    let idx = 1;
    let clock = 100_000;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacterFromIndex: async () => ({ chaId: 'char-fork', name: '하은', chats }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => clock });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-test-fork', 'openrouter');

    const getBState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('fork_b'));

    if (warm) {
      const warmReqB = [
        { role: 'system', content: `${STATIC_SYSTEM_PREFIX}<Status>\nQuest: Buy cloak\n</Status>` },
        { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
        ...sharedHist.map((e) => ({
          role: e.role === 'user' ? 'user' : 'assistant',
          memo: e.chatId,
          removable: true,
          content: e.data,
        })),
        { role: 'user', content: '다음 장면을 자연스럽게 이어 주세요.' },
      ];
      await ctrl.handleBeforeRequest(warmReqB, 'model');
      assert.ok(getBState(), 'Warm setup must persist Chat B baseline');
    }

    const beforeB = JSON.stringify(getBState());
    // Chat A request arrives while currentChatIndex has already switched to Chat B (idx=1)
    clock += 45_000;
    const foreignReqA = [
      { role: 'system', content: `${STATIC_SYSTEM_PREFIX}<Status>\nQuest: Steal crown\n</Status>` },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      ...sharedHist.map((e) => ({
        role: e.role === 'user' ? 'user' : 'assistant',
        memo: e.chatId,
        removable: true,
        content: e.data,
      })),
      { role: 'assistant', content: foreignReplyA },
      { role: 'user', content: '다음 장면을 자연스럽게 이어 주세요.' },
    ];
    const outA = await ctrl.handleBeforeRequest(foreignReqA, 'model');
    assert.deepEqual(outA, foreignReqA, `Foreign branch reply at #31 (warm=${warm}) must passthrough untouched`);
    assert.equal(JSON.stringify(getBState()), beforeB, `Chat B state (warm=${warm}) must remain completely untouched`);
    assert.equal((await ctrl.getLogs())[0].event, 'request.passthrough');
  }
});

test('P0-C: Character firstMessage / alternateGreetings with CBS expansion pass cold start across chats without weakening foreign opening assistant isolation', async () => {
  const local = new Map();
  const plugin = new Map();
  const firstMsgTemplate = '{{char}}가 창밖의 비를 바라보며 {{user}}에게 조용히 말을 걸었다. "오늘도 늦었네."';
  const renderedGreeting = '하은가 창밖의 비를 바라보며 진솔에게 조용히 말을 걸었다. "오늘도 늦었네."';
  const chats = [
    { id: 'greet-chat-1', fmIndex: -1, message: [{ chatId: 'u1', role: 'user', data: '미안, 길이 많이 막혔어.' }] },
    { id: 'greet-chat-2', fmIndex: -1, message: [{ chatId: 'b-u1', role: 'user', data: '오늘은 우산을 챙겼어.' }] },
  ];
  let chatIdx = 0;
  let clock = 200_000;
  const api = {
    getLocalPluginStorage: async () => makeMapDriver(local),
    pluginStorage: makeMapDriver(plugin),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => chatIdx,
    getChatFromIndex: async (_c, j) => chats[j],
    getCharacterFromIndex: async () => ({
      chaId: 'char-greet',
      name: '하은',
      firstMessage: firstMsgTemplate,
      alternateGreetings: ['대체 인사말입니다.'],
      chats,
    }),
    getCurrentLorebookEntries: async () => [],
  };

  const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => clock });
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
  await ctrl.saveApiKey('sk-or-v1-test-greet', 'openrouter');

  // Chat 1 with character greeting (`removable: true`, NO memo, absent from `chat.message`) -> baseline_created!
  const req1 = [
    { role: 'system', content: `${STATIC_SYSTEM_PREFIX}<Status>\nHP: 100\n</Status>` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'assistant', removable: true, content: renderedGreeting },
    { role: 'user', memo: 'u1', removable: true, content: '미안, 길이 많이 막혔어.' },
  ];
  await ctrl.handleBeforeRequest(req1, 'model');
  assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created', 'Verified firstMessage greeting must pass cold start');

  // Chat 2 of same character sharing identical firstMessage -> must NOT trigger known_other_scope!
  chatIdx = 1;
  clock += 45_000;
  const req2 = [
    { role: 'system', content: `${STATIC_SYSTEM_PREFIX}<Status>\nHP: 95\n</Status>` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'assistant', removable: true, content: renderedGreeting },
    { role: 'user', memo: 'b-u1', removable: true, content: '오늘은 우산을 챙겼어.' },
  ];
  await ctrl.handleBeforeRequest(req2, 'model');
  assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created', 'Shared character greeting across sibling chat must pass');

  // Unverified foreign opening assistant (NOT matching firstMessage/alternateGreetings) MUST still reject!
  clock += 45_000;
  const foreignGreetingReq = [
    { role: 'system', content: `${STATIC_SYSTEM_PREFIX}<Status>\nHP: 90\n</Status>` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'assistant', removable: true, content: '전혀 다른 타 채팅의 어시스턴트 발화입니다.' },
    { role: 'user', memo: 'b-u1', removable: true, content: '오늘은 우산을 챙겼어.' },
  ];
  const outForeign = await ctrl.handleBeforeRequest(foreignGreetingReq, 'model');
  assert.deepEqual(outForeign, foreignGreetingReq, 'Non-greeting opening assistant absent from store must stay blocked');
  assert.equal((await ctrl.getLogs())[0].event, 'request.passthrough');
});

test('P0-C: Wrapped assistant history, sendChatAsSystem history, and stripped pre-chat #3 assistant work cleanly AND detect edits to systemized assistant dialogue', async () => {
  // Part A: Wrapped assistant without memo (`removable: true` only) + sendChatAsSystem (`role: 'system'`)
  for (const transform of ['wrap', 'user_system', 'system_assist']) {
    const local = new Map();
    const plugin = new Map();
    const t1 = build36SegPreset({
      turnNum: 3,
      hp: 100,
      marks: 'strip',
      assistantCardRemovable: false,
      historyTransform: transform,
    });
    const chats = [t1.chat];
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chats[0],
      getCharacterFromIndex: async () => ({ chaId: `char-${transform}`, name: '하은', chats }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 300_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-test-wrap', 'openrouter');
    await ctrl.handleBeforeRequest(t1.messages, 'model');
    assert.equal(
      (await ctrl.getLogs())[0].event,
      'request.baseline_created',
      `Transform=${transform} must pass correspondence and create baseline`
    );
  }

  // Part B: Editing a `sendChatAsSystem` assistant reply must trigger `detectRewrittenHistory` -> auto_rebase (never Jev diff!)
  {
    const baseHist = [
      { chatId: 'u1', role: 'user', data: '탑 안으로 들어가서 촛불을 밝힌다.' },
      { chatId: 'a1', role: 'char', data: '어두운 복도 끝에서 낡은 철문이 삐걱거리며 열렸다.' },
      { chatId: 'u2', role: 'user', data: '문 안쪽으로 천천히 발걸음을 옮긴다.' },
    ];
    const editedHist = [
      baseHist[0],
      { chatId: 'a1', role: 'char', data: '밝은 복도 끝에서 황금 문이 활짝 열려 있었다.' },
      baseHist[2],
    ];
    const mkSysPrompt = (h) => [
      { role: 'system', content: `${STATIC_SYSTEM_PREFIX}Static World` },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      { role: 'user', memo: 'u1', removable: true, content: h[0].data },
      { role: 'system', content: `assistant: ${h[1].data}` },
      { role: 'user', memo: 'u2', removable: true, content: h[2].data },
    ];
    const mkMeta = (h) => ({
      allChatIds: new Set(h.map((x) => x.chatId)),
      disabledChatIds: new Set(),
      chatIdToIndex: new Map(h.map((x, i) => [x.chatId, i])),
      storeTurnFingerprints: new Set(h.map((x) => `${x.role === 'user' ? 'user' : 'assistant'}\0${x.data}`)),
      storeTurnSequence: h.map((x) => ({
        id: x.chatId,
        role: x.role === 'user' ? 'user' : 'assistant',
        fp: `${x.role === 'user' ? 'user' : 'assistant'}\0${x.data}`,
        rawText: x.data,
      })),
      storeMessageCount: h.length,
      charName: '하은',
    });

    let jevCalls = 0;
    const prevRaw = mkSysPrompt(baseHist);
    const prevMeta = mkMeta(baseHist);
    const part1 = partitionMessages(prevRaw, prevMeta.allChatIds, prevMeta);
    assert.equal(part1.chatIndices.length, 3, 'partitionMessages must recover systemized assistant reply');

    const r1 = await processRequestTurn({
      scopeKey: 'sys_rewrite_test',
      currRawMessages: prevRaw,
      prevScopeState: null,
      chatMessageIds: prevMeta.allChatIds,
      liveChatMessageIds: prevMeta.allChatIds,
      chatMeta: prevMeta,
      settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async () => {
        jevCalls += 1;
        throw new Error('Must not send edited dialogue to Jev');
      },
      nowMs: 1000,
    });
    assert.equal(r1.outcome, 'baseline_created');

    const currRaw = mkSysPrompt(editedHist);
    const currMeta = mkMeta(editedHist);
    const rewrite = detectRewrittenHistory(prevRaw, currRaw, currMeta.allChatIds, {
      chatMeta: currMeta,
      prevChatMeta: {
        ...(r1.nextScopeState.lastRescuedChatMeta || {}),
        historicalRescuedAnchors: r1.nextScopeState.historicalRescuedAnchors || [],
      },
    });
    assert.equal(rewrite.rewrittenCount, 1, 'Edited systemized assistant reply must be detected as rewritten history');

    // Editing a systemized historical turn must surface as a non-preChat chat_correction hunk
    // (never silently ignored as a system gap or fast-pathed).
    const seenHunks = [];
    const r2 = await processRequestTurn({
      scopeKey: 'sys_rewrite_test',
      currRawMessages: currRaw,
      prevScopeState: r1.nextScopeState,
      chatMessageIds: currMeta.allChatIds,
      liveChatMessageIds: currMeta.allChatIds,
      chatMeta: currMeta,
      settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => {
        jevCalls += 1;
        seenHunks.push(...hunks);
        return {
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'rebase_reset',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates[0]?.level || 'L4_message',
            sourceCategory: 'chat_correction',
            contradictionProb: 0.95,
            priorityScore: 2,
          })),
        };
      },
      nowMs: 5000,
    });
    assert.equal(jevCalls, 1);
    assert.ok(seenHunks.length >= 1 && seenHunks.every((h) => h.inPreChat === false), 'Edited systemized assistant turn must be classified inside chatMessages (inPreChat=false)');
    assert.equal(r2.outcome, 'auto_rebase');

    // Deleting a systemized assistant reply must immediately auto-rebase (`past_chat_deleted`) with 0 Jev calls!
    const deletedHist = [baseHist[0], baseHist[2]];
    const deletedRaw = [
      { role: 'system', content: `${STATIC_SYSTEM_PREFIX}Static World` },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      { role: 'user', memo: 'u1', removable: true, content: deletedHist[0].data },
      { role: 'user', memo: 'u2', removable: true, content: deletedHist[1].data },
    ];
    const deletedMeta = mkMeta(deletedHist);
    let deleteJevCalls = 0;
    const rDel = await processRequestTurn({
      scopeKey: 'sys_rewrite_test',
      currRawMessages: deletedRaw,
      prevScopeState: r1.nextScopeState,
      chatMessageIds: deletedMeta.allChatIds,
      liveChatMessageIds: deletedMeta.allChatIds,
      chatMeta: deletedMeta,
      settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async () => {
        deleteJevCalls += 1;
        throw new Error('Deleted systemized assistant turn must auto-rebase without calling Jev');
      },
      nowMs: 6000,
    });
    assert.equal(rDel.outcome, 'auto_rebase');
    assert.equal(rDel.reason, 'past_chat_deleted');
    assert.equal(deleteJevCalls, 0);
  }

  // Part C: Fully stripped (`none`) layout WITHOUT `NewChat` marker and WITH early `#3 assistant` + `#31 assistant`
  {
    const local = new Map();
    const plugin = new Map();
    const chats = [{ id: 'stripped-no-newchat', message: [] }];
    let clock = 400_000;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chats[0],
      getCharacterFromIndex: async () => ({ chaId: 'char-stripped', name: '하은', chats }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => clock });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-test-stripped', 'openrouter');

    const t1 = build36SegPreset({ turnNum: 2, hp: 100, marks: 'none', includeNewChatMarker: false, includeEarlyAssistant: true });
    chats[0].message = t1.chat.message;
    const out1 = await ctrl.handleBeforeRequest(t1.messages, 'model');
    assert.deepEqual(out1, t1.messages, 'Cold stripped Turn 1 without NewChat observes #3 & #31 safely');
    assert.equal((await ctrl.getLogs())[0].event, 'request.passthrough');

    clock += 60_000;
    const t2 = build36SegPreset({ turnNum: 3, hp: 100, marks: 'none', includeNewChatMarker: false, includeEarlyAssistant: true });
    chats[0].message = t2.chat.message;
    await ctrl.handleBeforeRequest(t2.messages, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created', 'Turn 2 confirms #3 & #31 and builds baseline');

    clock += 60_000;
    const t3 = build36SegPreset({ turnNum: 4, hp: 77, marks: 'none', includeNewChatMarker: false, includeEarlyAssistant: true });
    chats[0].message = t3.chat.message;
    const out3 = await ctrl.handleBeforeRequest(t3.messages, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.relocated');
    assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 77/100')));
  }
});

test('P1-A: Tail planner protects assistant ack cards and cachePoint-bearing cards, and toggling cachePoint off never replays stale breakpoints', async () => {
  const t1 = build36SegPreset({ turnNum: 3, hp: 100, includeCachePoints: true });
  const t1NoBp = build36SegPreset({ turnNum: 3, hp: 100, includeCachePoints: false });

  // rawMessagesHash must distinguish breakpoint changes so fast_path_replay never returns stale BPs
  assert.notEqual(
    rawMessagesHash(t1.messages),
    rawMessagesHash(t1NoBp.messages),
    'rawMessagesHash must include cachePoint state'
  );

  // Single-turn and shifted tail analyzers must lock #31 assistant card and any cachePoint card
  const postCount = 10;
  const singleAnalysis = analyzeSingleTurnTailSlots(t1.messages, postCount, {
    chatMessageIds: new Set(['u-1', 'a-1', 'u-2', 'a-2', 'u-3']),
  });
  assert.ok(
    !singleAnalysis.candidateSlots.some((s) => s.role === 'assistant'),
    'Compact #31 assistant ack card must NEVER be offered to tail layout planner'
  );
  const t2 = build36SegPreset({ turnNum: 4, hp: 100, includeCachePoints: true });
  const shiftedAnalysis = analyzeShiftedTailSlots(t1.messages, t2.messages, postCount, [], {
    chatMessageIds: new Set(['u-1', 'a-1', 'u-2', 'a-2', 'u-3', 'a-3', 'u-4']),
  });
  assert.ok(
    !shiftedAnalysis.candidateSlots.some((s) => s.role === 'assistant'),
    'Shifted tail analyzer must also lock compact assistant card'
  );

  // Legacy tailPlan attempting to hoist a compact assistant card must be invalidated by validateTailPlan
  const badLegacyPlan = {
    version: 1,
    postCount,
    slots: [
      {
        slotIdx: 4,
        negOffset: 6,
        role: 'assistant',
        action: 'freeze_base_and_diff',
        signature: {
          firstLine: '확인했습니다.',
          lastLine: '가'.repeat(40),
          headText: t1.assistantCardContent.slice(0, 120),
          chars: t1.assistantCardContent.length,
        },
      },
    ],
  };
  assert.equal(validateTailPlan(badLegacyPlan, t1.messages, postCount), false);

  // Dynamic append-freezing must also skip cachePoint-bearing heavy cards
  const heavyBpPost = [
    { role: 'user', cachePoint: true, content: `<memory>\n${'아주 긴 캐시 핀 카드 '.repeat(400)}\n</memory>` },
    { role: 'user', content: 'short end' },
  ];
  const dynRes = freezeHeavyKeptTailSlots(
    heavyBpPost,
    {
      keptPostMessages: heavyBpPost,
      keptOriginalIndices: [0, 1],
      keptEstimatedTokens: 3200,
    },
    { hasPriorNonSystem: true }
  );
  assert.equal(dynRes.changed, false, 'Heavy card carrying cachePoint must stay locked at tail');

  // Toggling cachePoint off on identical prompt text must clear stale BPs rather than replaying them
  const ids = new Set(t1.chat.message.map((m) => m.chatId));
  const r1 = await processRequestTurn({
    scopeKey: 'bp_toggle_test',
    currRawMessages: t1.messages,
    prevScopeState: null,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async () => {
      throw new Error('No Jev call expected');
    },
    nowMs: 1000,
  });
  assert.ok(r1.messages.some((m) => m.cachePoint === true), 'Baseline preserves incoming cachePoints');

  const r2 = await processRequestTurn({
    scopeKey: 'bp_toggle_test',
    currRawMessages: t1NoBp.messages,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async () => {
      throw new Error('No Jev call expected when only cachePoint toggled');
    },
    nowMs: 5000,
  });
  assert.ok(!r2.messages.some((m) => m.cachePoint === true), 'Removed cachePoints must be cleared on output');
});

test('P1-B & P0-A: Hook permission denial, non-destructive manualResetCurrentScope, rebind failure recovery, debugLogging=false consent, and PocketRisu storage write warnings', async () => {
  // 1. Permission denied at startup -> explicit registrationState + hook.registration_failed log
  {
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      requestPluginPermission: async () => false,
      addRisuReplacer: async (_t, fn) => hooks.add(fn),
      removeRisuReplacer: async (_t, fn) => hooks.delete(fn),
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    assert.equal(hooks.size, 0, 'Must not register hook when replacer permission is denied');
    assert.equal(ctrl.getHookStatus().registrationState, 'permission_denied');
    const logs = await ctrl.getLogs();
    assert.equal(logs[0].event, 'hook.registration_failed');
    assert.equal(logs[0].details.reason, 'permission_denied');
  }

  // 2. Working hook + manualResetCurrentScope() must NOT remove the working hook even if re-add would fail!
  {
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let addCalls = 0;
    let removeCalls = 0;
    const chat = { id: 'c1', message: [{ chatId: 'u1', role: 'user', data: '안녕' }] };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'ch1', name: 'Bot', chats: [chat] }),
      addRisuReplacer: async (_t, fn) => {
        addCalls += 1;
        if (addCalls > 1) throw new Error('second add denied');
        hooks.add(fn);
      },
      removeRisuReplacer: async (_t, fn) => {
        removeCalls += 1;
        hooks.delete(fn);
      },
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    assert.equal(hooks.size, 1);
    await ctrl.manualResetCurrentScope();
    assert.equal(removeCalls, 0, 'manualResetCurrentScope must NOT destructively remove an already-registered hook');
    assert.equal(hooks.size, 1, 'Working hook must survive manualResetCurrentScope');
  }

  // 3. Rebind failure after remove recovers via immediate retry and logs hook.rebind_failed
  {
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let addCalls = 0;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      addRisuReplacer: async (_t, fn) => {
        addCalls += 1;
        if (addCalls === 2) throw new Error('transient add failure');
        hooks.add(fn);
      },
      removeRisuReplacer: async (_t, fn) => hooks.delete(fn),
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    assert.equal(hooks.size, 1);
    const ok = await ctrl.rebindBeforeRequestToEnd();
    assert.equal(ok, false);
    assert.equal(hooks.size, 1, 'Immediate retry must restore hook after transient re-add failure');
    assert.equal(ctrl.getHookStatus().registrationState, 'registered');
    assert.equal(ctrl.getHookStatus().rebindFailedCount, 1);
    assert.equal((await ctrl.getLogs())[0].event, 'hook.rebind_failed');
  }

  // 4. debugLogging=false produces ZERO logs even on passthrough rejections
  {
    const local = new Map();
    const plugin = new Map();
    const t1 = build36SegPreset({ turnNum: 2, hp: 100 });
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => t1.chat,
      getCharacterFromIndex: async () => ({ chaId: 'ch-nolog', name: '하은', chats: [t1.chat] }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 500_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, debugLogging: false });
    await ctrl.clearLogs();
    await ctrl.handleBeforeRequest(t1.messages, 'model');
    assert.deepEqual(await ctrl.getLogs(), [], 'debugLogging=false must write ZERO passthrough logs');
    assert.equal(ctrl.getHookStatus().passthroughCount, 1, 'In-memory hook telemetry still tracks passthrough');
  }

  // 5. PocketRisu pluginStorage.setItem() returning `false` triggers diagnostic status & UI warning
  {
    const local = new Map();
    const plugin = new Map();
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin, { failWrite: true }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 600_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: true });
    const diag = ctrl.getDiagnosticStatus();
    assert.ok(diag.pluginWriteFailureCount >= 1, 'False return from pluginStorage.setItem must be tracked');

    const prevDoc = globalThis.document;
    const makeNode = (tag) => {
      const node = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        children: [],
        listeners: {},
        setAttribute() {},
        appendChild(c) {
          this.children.push(c);
        },
        addEventListener(ev, fn) {
          this.listeners[ev] = fn;
        },
      };
      return node;
    };
    const collectText = (n, out = []) => {
      if (!n) return out;
      if (n.textContent) out.push(String(n.textContent));
      for (const c of n.children || []) collectText(c, out);
      return out;
    };
    const mockBody = makeNode('body');
    globalThis.document = {
      head: makeNode('head'),
      body: mockBody,
      getElementById: () => null,
      createElement: (t) => makeNode(t),
      createTextNode: (t) => ({ tagName: '#TEXT', textContent: String(t) }),
      createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); } }),
    };
    try {
      const ui = createSettingsUI(ctrl);
      await ui.render();
      const text = collectText(mockBody).join('\n');
      assert.ok(text.includes('저장소 쓰기 실패 감지'), `UI must warn on pluginStorage write failure, got: ${text}`);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  }
});


test('TEST-1: Exact 36-segment production layout (#31 assistant at index 30, 333 chars, #32..#36 user tail) caches across id, strip, none, and system_assist+none', async () => {
  // Exact 36 segments on Turn 4: 6 base pre + 13 extraPreLore = 19 preChat, 7 chat turns (#20..#26),
  // 4 pre-#31 post blocks (#27..#30), #31 assistant at exact index 30 (333 chars), 5 user blocks (#32..#36) -> 36 total!
  const sampleT4 = build36SegPreset({ turnNum: 4, hp: 100, extraPreLoreCount: 13 });
  assert.equal(sampleT4.messages.length, 36, 'Exact 36-segment fixture must have 36 messages on Turn 4');
  assert.equal(sampleT4.messages[30].role, 'assistant', '#31 (index 30) must be the unmarked assistant template card');
  assert.equal(sampleT4.messages[30].content.length, 333, '#31 assistant template card must be exactly 333 chars');
  assert.equal(sampleT4.messages[30].removable, undefined, '#31 assistant template card must have removable: undefined');
  assert.equal(sampleT4.messages.slice(31).length, 5, '#32..#36 must be 5 trailing user cards');

  for (const mode of [
    { name: 'id', marks: 'id', historyTransform: 'original' },
    { name: 'strip', marks: 'strip', historyTransform: 'original' },
    { name: 'none', marks: 'none', historyTransform: 'original' },
    { name: 'system_assist_none', marks: 'none', historyTransform: 'system_assist' },
    { name: 'system_all_marked', marks: 'strip', historyTransform: 'system_all' },
  ]) {
    const local = new Map();
    const plugin = new Map();
    const chats = [{ id: `exact36-${mode.name}`, message: [] }];
    let clock = 2_000_000;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chats[0],
      getCharacterFromIndex: async () => ({ chaId: 'char-36', name: '하은', chats }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => clock });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-test-exact36', 'openrouter');

    const t2 = build36SegPreset({ turnNum: 2, hp: 100, extraPreLoreCount: 13, marks: mode.marks, historyTransform: mode.historyTransform });
    chats[0].message = t2.chat.message;
    const out2 = await ctrl.handleBeforeRequest(t2.messages, 'model');
    assert.deepEqual(out2, t2.messages, `${mode.name}: cold Turn 2 must passthrough safely while observing #31`);

    clock += 60_000;
    const t3 = build36SegPreset({ turnNum: 3, hp: 100, extraPreLoreCount: 13, marks: mode.marks, historyTransform: mode.historyTransform });
    chats[0].message = t3.chat.message;
    await ctrl.handleBeforeRequest(t3.messages, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created', `${mode.name}: Turn 3 must confirm #31 and create baseline`);
    const savedT3 = [...local.values()].find((v) => v?.scopeKey?.endsWith(`chat:exact36-${mode.name}`));
    if (mode.marks === 'id' || mode.historyTransform === 'system_assist' || mode.historyTransform === 'system_all') {
      assert.equal(savedT3.lastActiveUserId, 'u-3', `${mode.name}: Turn 3 active user must be u-3 (SYS-1 Case B)`);
    } else {
      assert.ok(
        savedT3.lastActiveUserId === 'u-3' || String(savedT3.lastActiveUserId || '').startsWith('anon:user:'),
        `${mode.name}: Turn 3 active turn must be user, got ${savedT3.lastActiveUserId}`
      );
    }
    assert.equal(savedT3.lastPostMessages.length, 10, `${mode.name}: Turn 3 must have 10 post messages`);

    clock += 60_000;
    const t4 = build36SegPreset({ turnNum: 4, hp: 82, extraPreLoreCount: 13, marks: mode.marks, historyTransform: mode.historyTransform });
    assert.equal(t4.messages.length, 36, `${mode.name}: Turn 4 must be 36 segments`);
    chats[0].message = t4.chat.message;
    const out4 = await ctrl.handleBeforeRequest(t4.messages, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.relocated', `${mode.name}: Turn 4 must relocate prefix HP diff`);
    assert.ok(out4.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 82/100')), `${mode.name}: delta must include HP: 82/100`);
    const savedT4 = [...local.values()].find((v) => v?.scopeKey?.endsWith(`chat:exact36-${mode.name}`));
    if (mode.marks === 'id' || mode.historyTransform === 'system_assist' || mode.historyTransform === 'system_all') {
      assert.equal(savedT4.lastActiveUserId, 'u-4', `${mode.name}: Turn 4 active user must be u-4`);
    } else {
      assert.ok(
        savedT4.lastActiveUserId === 'u-4' || String(savedT4.lastActiveUserId || '').startsWith('anon:user:'),
        `${mode.name}: Turn 4 active turn must be user, got ${savedT4.lastActiveUserId}`
      );
    }
  }
});

test('Review #1 P0 regressions (H6-1..H6-5): cross-chat isolation holds against stale replay, pre->post confirmation reuse, systemized bypass, loose wrappers, greeting bypass, and Turn-1 fallback override', async () => {
  const usr = (data, chatId = 'u1') => ({ role: 'user', chatId, data });
  const asst = (data, chatId = 'a1') => ({ role: 'char', chatId, data });
  const u1 = usr('Open the door.', 'u1');
  const a1 = asst('The door opens.', 'a1');
  const u2 = usr('Keep walking.', 'u2');
  const a2 = asst('A light flickers.', 'a2');
  const u3 = usr('Continue forward.', 'u3');
  const foreignReply = 'There is a crown in the northern courtyard.';
  const sys = (content, attr = {}) => ({ role: 'system', content, ...attr });
  const bot = (content, attr = {}) => ({ role: 'assistant', content, ...attr });
  const user = (content, attr = {}) => ({ role: 'user', content, ...attr });
  const marker = sys('[Start a new chat]', { memo: 'NewChat' });
  const headA = sys(`# World\nQuest: Find the crown.\n${'The rain pours. '.repeat(80)}`);
  const headB = sys(`# World\nQuest: Buy a cloak.\n${'The rain pours. '.repeat(80)}`);
  const msgOf = (e, style = 'id') => ({
    role: e.role === 'user' ? 'user' : 'assistant',
    content: e.data,
    ...(style === 'id' ? { memo: e.chatId } : {}),
    ...(style === 'none' ? {} : { removable: true }),
  });
  const sysOf = (e, flags = { removable: true }) => sys(`${e.role === 'user' ? 'user' : 'assistant'}: ${e.data}`, flags);

  const makeEnv = async (hist, { char = {}, chatOverrides = {}, cfg = {} } = {}) => {
    const local = new Map();
    const plugin = new Map();
    const chat = { id: 'B', message: [...hist], ...chatOverrides };
    let now = 100_000;
    let jevCalls = 0;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'char', name: 'Alice', chats: [chat], ...char }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, {
      nowFn: () => now,
      fetchFn: async (url, opts) => {
        jevCalls += 1;
        return makeMockJevFetch()(url, opts);
      },
    });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false, ...cfg });
    await ctrl.saveApiKey('sk-or-v1-h6-test', 'openrouter');
    const getState = () => [...local.values()].find((v) => v?.scopeKey?.endsWith('chat:B'));
    const send = async (messages) => {
      now += 45_000;
      const out = await ctrl.handleBeforeRequest(messages, 'model');
      const ev = (await ctrl.getLogs())[0];
      return { out, event: ev?.event, reason: ev?.details?.reason };
    };
    return { ctrl, chat, local, getState, send, getJevCalls: () => jevCalls };
  };

  // H6-1 Case A: Stale foreign request `[U1, X]` sent before AND after B advances `[U1] -> [U1, A1, U2]`
  {
    const env = await makeEnv([u1]);
    const staleReq = [headA, marker, msgOf(u1), bot(foreignReply)];
    const r1 = await env.send(staleReq);
    assert.deepEqual(r1.out, staleReq);
    assert.equal(r1.event, 'request.passthrough');
    assert.equal(env.getState(), undefined, 'H6-1A: Step 1 must not create baseline');

    env.chat.message = [u1, a1, u2];
    const r2 = await env.send(staleReq);
    assert.deepEqual(r2.out, staleReq, 'H6-1A: Identical stale [U1, X] must return raw passthrough');
    assert.equal(r2.event, 'request.passthrough', 'H6-1A: Stale request must NEVER create baseline on B');
    assert.equal(r2.reason, 'latest_user_missing');
    assert.equal(env.getState(), undefined, 'H6-1A: Destination B scope state must remain untouched');
    assert.equal(env.getJevCalls(), 0, 'H6-1A: Zero Jev calls on rejected stale request');

    // Legitimate B request establishes clean baseline with zero A contamination
    const legitB = [headB, marker, msgOf(u1), msgOf(a1), msgOf(u2)];
    const r3 = await env.send(legitB);
    assert.equal(r3.event, 'request.baseline_created');
    assert.ok(!JSON.stringify(r3.out).includes('Find the crown'), 'H6-1A: B must never receive A context');
    assert.ok(!JSON.stringify(r3.out).includes(foreignReply), 'H6-1A: B must never contain foreign reply');
  }

  // H6-1 Case B: Confirm X as pre-chat card, manualResetCurrentScope(), then send X as post-chat reply -> REJECTED
  {
    const env = await makeEnv([u1, a1, u2]);
    const makePreReq = () => [headB, marker, bot(foreignReply), ...env.chat.message.map((e) => msgOf(e, 'none'))];
    const p1 = await env.send(makePreReq());
    assert.equal(p1.event, 'request.passthrough');
    env.chat.message.push(a2, u3);
    const p2 = await env.send(makePreReq());
    assert.equal(p2.event, 'request.baseline_created', 'H6-1B: Pre-chat card confirmed over 2 advancing turns');
    assert.equal(env.getState()?.confirmedTemplateCards?.[0]?.kind, 'pre');
    assert.equal(env.getState()?.confirmedTemplateFps, undefined, 'H6-1B: Legacy bare-string field must not be stored');

    await env.ctrl.manualResetCurrentScope();
    const postAttack = [headA, marker, ...env.chat.message.map((e) => msgOf(e)), bot(foreignReply)];
    const p3 = await env.send(postAttack);
    assert.deepEqual(p3.out, postAttack, 'H6-1B: Pre-chat confirmation must NEVER authorize a post-chat reply');
    assert.equal(p3.event, 'request.passthrough');
    assert.equal(env.getState(), undefined, 'H6-1B: Destination B must remain untouched');
  }

  // H6-2 Case A: Systemized history (`role:'system', removable:true`) + unmarked foreign assistant + trailing user -> REJECTED
  {
    const env = await makeEnv([u1, a1, u2]);
    const req = [headA, marker, sysOf(u1), sysOf(a1), sysOf(u2), bot(foreignReply), user('end prompt')];
    const r = await env.send(req);
    assert.deepEqual(r.out, req, 'H6-2A: Systemized history must NOT bypass trailing unmarked assistant validation');
    assert.equal(r.event, 'request.passthrough');
    assert.equal(env.getState(), undefined);
    assert.equal(env.getJevCalls(), 0);
  }

  // H6-2 Case B: Systemized history with unmatched removable foreign systemized turns -> REJECTED
  {
    const env = await makeEnv([u1, a1, u2]);
    const req = [headA, marker, sysOf(u1), sysOf(asst(foreignReply, 'fa')), sysOf(usr('A foreign ending.', 'fu'))];
    const r = await env.send(req);
    assert.deepEqual(r.out, req, 'H6-2B: Unmatched removable systemized turns must NOT vanish silently');
    assert.equal(r.event, 'request.passthrough');
    assert.equal(env.getState(), undefined);
    assert.equal(env.getJevCalls(), 0);
  }

  // H6-3: Loose wrapper / appended prose on warm B (`Keep walking.\nRun away into a different room.`) -> REJECTED
  {
    const env = await makeEnv([u1, a1, u2]);
    const warmB = [headB, marker, msgOf(u1), msgOf(a1), msgOf(u2)];
    const r0 = await env.send(warmB);
    assert.equal(r0.event, 'request.baseline_created');

    const foreignUserReq = [
      headA,
      marker,
      msgOf(u1, 'strip'),
      msgOf(a1, 'strip'),
      user(`${u2.data}\nRun away into a different room.`, { removable: true }),
    ];
    const r1 = await env.send(foreignUserReq);
    assert.deepEqual(r1.out, foreignUserReq, 'H6-3: Appended user prose must return raw passthrough');
    assert.equal(r1.event, 'request.passthrough');
    assert.ok(!JSON.stringify(r1.out).includes('Buy a cloak'), 'H6-3: B context must NEVER leak into A');
    assert.equal(env.getJevCalls(), 0, 'H6-3: Jev must NOT be called');

    const foreignAssistReq = [
      headA,
      marker,
      msgOf(u1, 'strip'),
      bot(`${a1.data}\n${foreignReply}`, { removable: true }),
      msgOf(u2, 'strip'),
    ];
    const r2 = await env.send(foreignAssistReq);
    assert.deepEqual(r2.out, foreignAssistReq, 'H6-3: Appended assistant prose must return raw passthrough');
    assert.equal(r2.event, 'request.passthrough');
    assert.equal(env.getJevCalls(), 0);
    assert.ok(!JSON.stringify(env.getState()).includes('Find the crown'), 'H6-3: B state must stay uncontaminated');
  }

  // H6-4: Greeting exemption must route remaining single user through strict latest-user check AND honor fmIndex
  {
    const env = await makeEnv([u1, a1, u2], {
      char: { firstMessage: 'Hi Alice', alternateGreetings: ['other intro'] },
      chatOverrides: { fmIndex: -1 },
    });
    const staleGreetingReq = [headA, marker, bot('Hi Alice', { removable: true }), msgOf(u1, 'strip')];
    const r1 = await env.send(staleGreetingReq);
    assert.deepEqual(r1.out, staleGreetingReq, 'H6-4A: [Hi Alice, stale U1] on [U1, A1, U2] must passthrough');
    assert.equal(r1.event, 'request.passthrough');
    assert.equal(r1.reason, 'single_user_mismatch');
    assert.equal(env.getState(), undefined);
    assert.equal(env.getJevCalls(), 0);

    // Inactive alternate greeting rejected when fmIndex === -1
    const envAlt = await makeEnv([u1], {
      char: { firstMessage: 'Hi Alice', alternateGreetings: ['other intro'] },
      chatOverrides: { fmIndex: -1 },
    });
    const inactiveAltReq = [headA, marker, bot('other intro', { removable: true }), msgOf(u1)];
    const r2 = await envAlt.send(inactiveAltReq);
    assert.deepEqual(r2.out, inactiveAltReq, 'H6-4B: Inactive alternate greeting must be rejected when fmIndex === -1');
    assert.equal(r2.event, 'request.passthrough');
    assert.equal(envAlt.getState(), undefined);

    // Selected alternate greeting accepted when fmIndex === 0
    const envAltSelected = await makeEnv([u1], {
      char: { firstMessage: 'Hi Alice', alternateGreetings: ['other intro'] },
      chatOverrides: { fmIndex: 0 },
    });
    const activeAltReq = [headB, marker, bot('other intro', { removable: true }), msgOf(u1)];
    const r3 = await envAltSelected.send(activeAltReq);
    assert.equal(r3.event, 'request.baseline_created', 'H6-4C: Active alternateGreetings[0] must be accepted when fmIndex === 0');
  }

  // H6-5: Turn-1 fallback exception must NEVER override failed chronological check on established chat
  {
    const repU1 = usr('Keep walking.', 'u1');
    const repU2 = usr('Keep walking.', 'u2');
    const env = await makeEnv([repU1, a1, repU2]);
    const staleFallback = [headA, marker, msgOf(repU1, 'none'), msgOf(a1, 'none'), bot('<thought>')];
    const r = await env.send(staleFallback);
    assert.deepEqual(r.out, staleFallback, 'H6-5: Stale [U1, A1, <thought>] on [U1, A1, U2] must passthrough');
    assert.equal(r.event, 'request.passthrough');
    assert.equal(r.reason, 'ordered_store_stale_tail');
    assert.equal(env.getState(), undefined);
    assert.equal(env.getJevCalls(), 0);
  }
});

test('Review #1 P1/P2 regressions (BP-1..BP-4, SYS-1 Case A, ST-1, HOOK-1, LOG-1)', async () => {
  // BP-1: Frozen tail slot gaining `cachePoint: true` invalidates tailPlan with ZERO duplicate Alpha
  {
    const local = new Map();
    const plugin = new Map();
    const u1 = { role: 'user', chatId: 'u1', data: 'Open the door.' };
    const a1 = { role: 'char', chatId: 'a1', data: 'The door opens.' };
    const u2 = { role: 'user', chatId: 'u2', data: 'Keep walking.' };
    const chat = { id: 'bp1', message: [u1] };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'c-bp1', name: 'Alice', chats: [chat] }),
      getCurrentLorebookEntries: async () => [],
    };
    let now = 300_000;
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => now });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: true, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-bp1', 'openrouter');

    const head = { role: 'system', content: `# World\n${'The rain pours. '.repeat(80)}` };
    const marker = { role: 'system', memo: 'NewChat', content: '[Start a new chat]' };
    const extra = [
      { role: 'user', content: `# Alpha\n${'a'.repeat(1000)}` },
      { role: 'user', content: `# Beta\n${'b'.repeat(6000)}` },
      { role: 'user', content: `# Gamma\n${'g'.repeat(6000)}` },
      { role: 'user', content: 'End' },
    ];
    await ctrl.handleBeforeRequest([head, marker, { role: 'user', memo: 'u1', removable: true, content: u1.data }, ...extra], 'model');

    now += 45_000;
    chat.message = [u1, a1, u2];
    const extraBp = [{ ...extra[0], cachePoint: true }, extra[1], extra[2], extra[3]];
    const out2 = await ctrl.handleBeforeRequest(
      [
        head,
        marker,
        { role: 'user', memo: 'u1', removable: true, content: u1.data },
        { role: 'assistant', memo: 'a1', removable: true, content: a1.data },
        { role: 'user', memo: 'u2', removable: true, content: u2.data },
        ...extraBp,
      ],
      'model'
    );
    const alphaMatches = out2.filter((m) => typeof m.content === 'string' && m.content.startsWith('# Alpha'));
    assert.equal(alphaMatches.length, 1, 'BP-1: Newly locked Alpha must NEVER appear twice in output');
    assert.equal(alphaMatches[0].cachePoint, true, 'BP-1: Single remaining Alpha must retain cachePoint: true');
  }

  // BP-2: Canonical memo reservation + append_last_user BP preservation + modified frozen preChat BP preservation
  {
    const outSynced = syncCacheBreakpointsFromRaw(
      [
        { role: 'user', memo: 'old', content: 'Keep going.' },
        { role: 'user', memo: 'new', content: 'Keep going.' },
      ],
      [{ role: 'user', memo: 'new', content: 'Keep going.', cachePoint: true }]
    );
    assert.equal(outSynced[0].cachePoint, undefined, 'BP-2A: old memo must NOT steal new memo cachePoint');
    assert.equal(outSynced[1].cachePoint, true, 'BP-2A: new memo must keep cachePoint');

    // BP-2B: append_last_user with memo-stripped history preserves active user cachePoint across relocation & replay
    const local = new Map();
    const plugin = new Map();
    const u1 = { role: 'user', chatId: 'u1', data: 'Open the door.' };
    const a1 = { role: 'char', chatId: 'a1', data: 'The door opens.' };
    const u2 = { role: 'user', chatId: 'u2', data: 'Keep walking.' };
    const chat = { id: 'bp2b', message: [u1] };
    let now = 400_000;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'c-bp2', name: 'Alice', chats: [chat] }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => now });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      insertPosition: 'append_last_user',
      tailOptimizationEnabled: false,
      blueprintReuseEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-bp2', 'openrouter');

    const mkHead = (hp, cp = false) => ({
      role: 'system',
      content: `# World\n${'Static lore line.\n'.repeat(40)}<Status>\nHP: ${hp}/100\n</Status>`,
      ...(cp ? { cachePoint: true } : {}),
    });
    const marker = { role: 'system', memo: 'NewChat', content: '[Start a new chat]' };
    await ctrl.handleBeforeRequest([mkHead(100, true), marker, { role: 'user', removable: true, content: u1.data }], 'model');

    now += 45_000;
    chat.message = [u1, a1, u2];
    const req2 = [
      mkHead(75, true),
      marker,
      { role: 'user', removable: true, content: u1.data },
      { role: 'assistant', removable: true, content: a1.data },
      { role: 'user', removable: true, content: u2.data, cachePoint: true },
    ];
    const out2 = await ctrl.handleBeforeRequest(req2, 'model');
    assert.equal(out2[0].cachePoint, true, 'BP-2C: Modified frozen preChat system card must preserve cachePoint');
    const lastUserOut2 = out2[out2.length - 1];
    assert.ok(lastUserOut2.content.includes('HP: 75/100'), 'BP-2B: append_last_user must append delta');
    assert.equal(lastUserOut2.cachePoint, true, 'BP-2B: append_last_user active user must preserve cachePoint');
  }

  // BP-3: Content-part `cache_control` toggle must NOT trigger multimodal_changed auto_rebase
  {
    const baseMsgs = [
      {
        role: 'system',
        content: [{ type: 'text', text: `${STATIC_SYSTEM_PREFIX}World lore block`, cache_control: { type: 'ephemeral' } }],
      },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      { role: 'user', memo: 'u1', removable: true, content: 'Hello' },
    ];
    const noCcMsgs = [
      {
        role: 'system',
        content: [{ type: 'text', text: `${STATIC_SYSTEM_PREFIX}World lore block` }],
      },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      { role: 'user', memo: 'u1', removable: true, content: 'Hello' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'Hi there' },
      { role: 'user', memo: 'u2', removable: true, content: 'Next turn' },
    ];
    assert.notEqual(
      rawMessagesHash(baseMsgs),
      rawMessagesHash([noCcMsgs[0], noCcMsgs[1], noCcMsgs[2]]),
      'BP-3: rawMessagesHash must track content-part cache_control'
    );
    const r0 = await processRequestTurn({
      scopeKey: 's_bp3',
      currRawMessages: baseMsgs,
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false },
      apiKey: 'sk-or-v1-bp3',
      evaluateJevFn: async () => { throw new Error('unexpected jev call'); },
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: 's_bp3',
      currRawMessages: noCcMsgs,
      prevScopeState: r0.nextScopeState,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false },
      apiKey: 'sk-or-v1-bp3',
      evaluateJevFn: async () => { throw new Error('BP-3: content-part cache_control toggle must not call Jev or rebase'); },
      nowMs: 2000,
    });
    assert.equal(r1.outcome, 'fast_path', 'BP-3: Removing content-part cache_control must stay fast_path (never multimodal_changed rebase)');
    assert.equal(r1.prefixPreserved, true, 'BP-3: Prefix must remain preserved on content-part cache_control toggle');
    assert.equal(r1.messages[0].content[0].cache_control, undefined, 'BP-3: Cleared content-part cache_control must be removed on output');
  }

  // BP-4: Long (>800 chars) assistant cards starting with <thinking>, [OOC], ## Assistant stay LOCKED
  {
    for (const prefix of ['<thinking>\n', '[OOC] ', '## Assistant\n']) {
      const msg = { role: 'assistant', content: `${prefix}${'Long reasoning prose. '.repeat(60)}` };
      assert.equal(getTailSlotLockReason(msg), 'assistant_tail_card', `BP-4: ${prefix.trim()} assistant card must stay locked`);
    }
    const worldArchive = { role: 'assistant', content: `## Post World Rules A\n${'Immutable archive. '.repeat(60)}` };
    const memArchive = { role: 'assistant', content: `<memory>\n${'Long term memory record. '.repeat(60)}\n</memory>` };
    assert.equal(getTailSlotLockReason(worldArchive), null, 'BP-4: Large ## Post World Rules archive remains eligible');
    assert.equal(getTailSlotLockReason(memArchive), null, 'BP-4: Large <memory> archive remains eligible');
  }

  // SYS-1 Case A: Short Korean systemized user turn (`user: 계속`) is recovered as active user
  {
    const local = new Map();
    const plugin = new Map();
    const hist = [
      { role: 'user', chatId: 'u1', data: 'Open the door.' },
      { role: 'char', chatId: 'a1', data: 'The door opens.' },
      { role: 'user', chatId: 'u2', data: '계속' },
    ];
    const chat = { id: 'sys1a', message: hist };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'c-sys1', name: 'Alice', chats: [chat] }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 500_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-sys1', 'openrouter');
    await ctrl.handleBeforeRequest(
      [
        { role: 'system', content: `# World\n${'Static lore. '.repeat(80)}` },
        { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
        { role: 'system', content: 'user: Open the door.', removable: true },
        { role: 'system', content: 'assistant: The door opens.', removable: true },
        { role: 'system', content: 'user: 계속', removable: true },
      ],
      'model'
    );
    const saved = [...local.values()].find((v) => v?.scopeKey?.endsWith('chat:sys1a'));
    assert.equal(saved.lastActiveUserId, 'u2', 'SYS-1A: Short Korean systemized user turn must be selected as active turn');
    assert.equal(saved.lastPostMessages.length, 0, 'SYS-1A: Active user must not be pushed into postMessages');
  }

  // ST-1: Failed writes preserve opt-out in memory, fail-open on scope persist failure, and roll back unindexed scope payloads
  {
    const local = new Map();
    const plugin = new Map();
    let failPluginWrites = false;
    let failScopeIndexWrite = false;
    let failScopePayloadWrite = false;
    const chat = { id: 'st1', message: [{ role: 'user', chatId: 'u1', data: 'Hello world.' }] };
    const api = {
      getLocalPluginStorage: async () => ({
        async getItem(k) { return local.has(k) ? local.get(k) : null; },
        async setItem(k, v) {
          if (failScopeIndexWrite && k === STORAGE_KEYS.localScopeIndex) return false;
          if (failScopePayloadWrite && k.startsWith(STORAGE_KEYS.localScopePrefix)) return false;
          local.set(k, v);
          return true;
        },
        async removeItem(k) { local.delete(k); return true; },
      }),
      pluginStorage: {
        async getItem(k) { return plugin.has(k) ? plugin.get(k) : null; },
        async setItem(k, v) {
          if (failPluginWrites) return false;
          plugin.set(k, v);
          return true;
        },
        async removeItem(k) { plugin.delete(k); return true; },
      },
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'c-st1', name: 'Alice', chats: [chat] }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 600_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-st1', 'openrouter');

    // Failed debugLogging=false write must still stay false on subsequent getSettings()
    failPluginWrites = true;
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: false });
    assert.equal(ctrl.getDiagnosticStatus().lastSettingsWriteFailed, true, 'ST-1: lastSettingsWriteFailed must be true');
    assert.equal((await ctrl.getSettings()).debugLogging, false, 'ST-1: Failed opt-out write must remain false in memory');
    failPluginWrites = false;
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false });
    assert.equal(ctrl.getDiagnosticStatus().lastSettingsWriteFailed, false);

    // Failed scope index write rolls back payload so clearAllScopes leaves zero orphan scope payloads
    failScopeIndexWrite = true;
    const req = [
      { role: 'system', content: `# World\n${'Static lore. '.repeat(80)}` },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      { role: 'user', memo: 'u1', removable: true, content: 'Hello world.' },
    ];
    const outFailIdx = await ctrl.handleBeforeRequest(req, 'model');
    assert.deepEqual(outFailIdx, req, 'ST-1: Failed scope index persistence must fail-open with raw messages');
    assert.equal((await ctrl.getLogs())[0].event, 'request.persist_failed', 'ST-1: Must log request.persist_failed, not baseline_created');
    assert.equal(ctrl.getDiagnosticStatus().lastScopeWriteFailed, true);
    const scopeKeysAfterIdxFail = [...local.keys()].filter((k) => k.startsWith(STORAGE_KEYS.localScopePrefix));
    assert.equal(scopeKeysAfterIdxFail.length, 0, 'ST-1: Unindexed scope payload must be rolled back on index write failure');

    // Failed scope payload write logs persist_failed and does NOT populate recentRawCache
    failScopeIndexWrite = false;
    failScopePayloadWrite = true;
    await ctrl.handleBeforeRequest(req, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.persist_failed');
    failScopePayloadWrite = false;
    await ctrl.handleBeforeRequest(req, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created', 'ST-1: Next retry after payload failure must create real baseline (not replay failed cache)');
  }

  // HOOK-1: Concurrent rebind serialization, late addRisuReplacer after unload, explicit false return, and hookVerifiedInvoked
  {
    // A. Concurrent rebinds with slow permission check serialize cleanly
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let addCalls = 0;
    let removeCalls = 0;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      requestPluginPermission: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return true;
      },
      addRisuReplacer: async (_t, fn) => { addCalls += 1; hooks.add(fn); },
      removeRisuReplacer: async (_t, fn) => { removeCalls += 1; hooks.delete(fn); },
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    assert.equal(ctrl.getHookStatus().hookVerifiedInvoked, false, 'HOOK-1D: hookVerifiedInvoked starts false');
    const [r1, r2] = await Promise.all([ctrl.rebindBeforeRequestToEnd(), ctrl.rebindBeforeRequestToEnd()]);
    assert.deepEqual([r1, r2], [true, false], 'HOOK-1A: Second concurrent rebind must be skipped');
    assert.equal(removeCalls, 1, 'HOOK-1A: Only one remove call expected');
    assert.equal(addCalls, 2, 'HOOK-1A: Only initial add + single rebind add expected');
    await ctrl.handleBeforeRequest([], 'submodel');
    assert.equal(ctrl.getHookStatus().hookVerifiedInvoked, true, 'HOOK-1D: hookVerifiedInvoked flips true after invocation');
  }

  {
    // B. Late addRisuReplacer resolving after unload removes itself cleanly
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let unloadCb = null;
    let releaseDelayedAdd = null;
    let addCount = 0;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      addRisuReplacer: async (_t, fn) => {
        addCount += 1;
        if (addCount === 2) {
          await new Promise((r) => { releaseDelayedAdd = r; });
        }
        hooks.add(fn);
      },
      removeRisuReplacer: async (_t, fn) => { hooks.delete(fn); },
      onUnload: async (cb) => { unloadCb = cb; },
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    const rebindP = ctrl.rebindBeforeRequestToEnd();
    await new Promise((r) => setTimeout(r, 10));
    const unloadP = unloadCb();
    releaseDelayedAdd();
    await Promise.all([rebindP, unloadP]);
    assert.equal(hooks.size, 0, 'HOOK-1B: Hook must NOT survive unload after delayed addRisuReplacer');
    assert.equal(ctrl.getHookStatus().registrationState, 'unloaded');
  }

  {
    // C. addRisuReplacer returning explicit `false` marks failed so manualReset attempts recovery
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let addAttempts = 0;
    const chat = { id: 'h1c', message: [{ role: 'user', chatId: 'u1', data: 'Hi' }] };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'c-h1c', name: 'Bot', chats: [chat] }),
      addRisuReplacer: async (_t, fn) => {
        addAttempts += 1;
        if (addAttempts === 1) return false;
        hooks.add(fn);
        return true;
      },
      removeRisuReplacer: async (_t, fn) => { hooks.delete(fn); },
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    assert.equal(ctrl.getHookStatus().registrationState, 'failed', 'HOOK-1C: Explicit false return must mark registration failed');
    assert.equal(hooks.size, 0);
    await ctrl.manualResetCurrentScope();
    assert.equal(addAttempts, 2, 'HOOK-1C: manualResetCurrentScope must retry registration after prior false return');
    assert.equal(hooks.size, 1);
    assert.equal(ctrl.getHookStatus().registrationState, 'registered');
  }

  // LOG-1: In-flight appendLog delayed on async read MUST NOT write after saveSettings({ debugLogging: false })
  {
    const plugin = new Map();
    let releaseLogRead = null;
    let interceptNextLogRead = false;
    const api = {
      pluginStorage: {
        async getItem(k) {
          if (interceptNextLogRead && k.includes('logs')) {
            interceptNextLogRead = false;
            await new Promise((r) => { releaseLogRead = r; });
          }
          return plugin.has(k) ? plugin.get(k) : null;
        },
        async setItem(k, v) { plugin.set(k, v); return true; },
        async removeItem(k) { plugin.delete(k); return true; },
      },
    };
    const st = createStorage(api);
    await st.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: true });
    interceptNextLogRead = true;
    const inFlightLog = st.appendLog('warn', 'request.passthrough', { reason: 'race' });
    await new Promise((r) => setTimeout(r, 10));
    const optOut = st.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: false });
    releaseLogRead();
    await Promise.all([inFlightLog, optOut]);
    assert.deepEqual(await st.getLogs(), [], 'LOG-1: In-flight appendLog must abort before writing once debugLogging is disabled');
  }
});


test('Review #2 regressions (R2-H6-1..5, R2-BP-1..3, R2-SYS-1..2, R2-TEMPLATE-1, R2-ST-1..3, R2-HOOK-1..2)', async () => {
  const usr = (data, chatId = 'u1') => ({ role: 'user', chatId, data });
  const asst = (data, chatId = 'a1') => ({ role: 'char', chatId, data });
  const u1 = usr('Open the door.', 'u1');
  const a1 = asst('The door opens.', 'a1');
  const u2 = usr('Keep walking.', 'u2');
  const a2 = asst('A light flickers.', 'a2');
  const u3 = usr('Continue forward.', 'u3');
  const foreignReply = 'There is a crown in the northern courtyard.';
  const sys = (content, attr = {}) => ({ role: 'system', content, ...attr });
  const bot = (content, attr = {}) => ({ role: 'assistant', content, ...attr });
  const user = (content, attr = {}) => ({ role: 'user', content, ...attr });
  const marker = sys('[Start a new chat]', { memo: 'NewChat' });
  const headA = sys(`# World\nQuest: Find the crown.\n${'The rain pours. '.repeat(80)}`);
  const headB = sys(`# World\nQuest: Buy a cloak.\n${'The rain pours. '.repeat(80)}`);
  const msgOf = (e, style = 'id') => ({
    role: e.role === 'user' ? 'user' : 'assistant',
    content: e.data,
    ...(style === 'id' ? { memo: e.chatId } : {}),
    ...(style === 'none' ? {} : { removable: true }),
  });
  const sysOf = (e, flags = { removable: true }) => sys(`${e.role === 'user' ? 'user' : 'assistant'}: ${e.data}`, flags);

  const makeEnv = async (hist, { char = {}, chatOverrides = {}, cfg = {} } = {}) => {
    const local = new Map();
    const plugin = new Map();
    const chat = { id: 'B', message: [...hist], ...chatOverrides };
    let now = 200_000;
    let jevCalls = 0;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'char', name: 'Alice', chats: [chat], ...char }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, {
      nowFn: () => now,
      fetchFn: async (url, opts) => {
        jevCalls += 1;
        return makeMockJevFetch()(url, opts);
      },
    });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false, ...cfg });
    await ctrl.saveApiKey('sk-or-v1-r2-test', 'openrouter');
    const getState = () => [...local.values()].find((v) => v?.scopeKey?.endsWith('chat:B'));
    const send = async (messages) => {
      now += 45_000;
      const out = await ctrl.handleBeforeRequest(messages, 'model');
      const ev = (await ctrl.getLogs())[0];
      return { out, event: ev?.event, reason: ev?.details?.reason };
    };
    return { ctrl, chat, local, plugin, getState, send, getJevCalls: () => jevCalls };
  };

  // R2-H6-1: Repeated dialogue (`...` / `계속`) identical resubmission CANNOT confirm foreign card
  {
    const ra1 = asst('...', 'a1');
    const ru2 = usr('계속', 'u2');
    const ra2 = asst('...', 'a2');
    const ru3 = usr('계속', 'u3');
    const env = await makeEnv([u1, ra1, ru2]);
    const foreignReq = [headA, marker, msgOf(u1, 'strip'), msgOf(ra1, 'strip'), msgOf(ru2, 'strip'), bot(foreignReply)];
    const r1 = await env.send(foreignReq);
    assert.equal(r1.event, 'request.passthrough');
    env.chat.message.push(ra2, ru3);
    const r2 = await env.send(foreignReq);
    assert.deepEqual(r2.out, foreignReq, 'R2-H6-1: Identical repeated-dialogue resubmission must passthrough');
    assert.equal(r2.event, 'request.passthrough');
    assert.equal(env.getState(), undefined, 'R2-H6-1: Destination B must stay untouched');
    assert.equal(env.getJevCalls(), 0);

    // Legitimate advancing B request with same repeated dialogue still confirms cleanly
    const legitB = [headB, marker, ...env.chat.message.map((e) => msgOf(e, 'strip')), bot(foreignReply)];
    const r3 = await env.send(legitB);
    assert.equal(r3.event, 'request.baseline_created', 'R2-H6-1: Genuine advancing repeated dialogue confirms cleanly');
  }

  // R2-H6-2: Confirmed assistant card at offsetFromEnd=5 must NOT pass at offsetFromEnd=0 or on assistant-ended B
  {
    const env = await makeEnv([u1]);
    const fiveUsers = [1, 2, 3, 4, 5].map((n) => user(`Post card ${n}`));
    const makeWith5 = () => [headB, marker, ...env.chat.message.map((e) => msgOf(e)), bot(foreignReply), ...fiveUsers];
    await env.send(makeWith5());
    env.chat.message.push(a1, u2);
    const c2 = await env.send(makeWith5());
    assert.equal(c2.event, 'request.baseline_created');
    assert.equal(env.getState()?.confirmedTemplateCards?.[0]?.offsetFromEnd, 5);

    const movedToEndAttack = [headA, marker, ...env.chat.message.map((e) => msgOf(e)), bot(foreignReply)];
    const rMoved = await env.send(movedToEndAttack);
    assert.deepEqual(rMoved.out, movedToEndAttack, 'R2-H6-2: offsetFromEnd=0 must reject card confirmed at offsetFromEnd=5');
    assert.equal(rMoved.event, 'request.passthrough');

    // Assistant-ended destination B must also reject appended X
    env.chat.message.push(a2);
    const assistEndedAttack = [headA, marker, ...env.chat.message.map((e) => msgOf(e)), bot(foreignReply), ...fiveUsers];
    const rAssistEnd = await env.send(assistEndedAttack);
    assert.deepEqual(rAssistEnd.out, assistEndedAttack, 'R2-H6-2: Assistant-ended B must reject appended template card');
    assert.equal(rAssistEnd.event, 'request.passthrough');
  }

  // R2-H6-3: Mixed systemized history with foreign unmarked assistant between systemized users OR trailing unmarked systemized assistant
  {
    const envA = await makeEnv([u1, a1, u2]);
    const reqBetween = [headA, marker, sysOf(u1), bot(foreignReply), sysOf(u2)];
    const rA = await envA.send(reqBetween);
    assert.deepEqual(rA.out, reqBetween, 'R2-H6-3A: Foreign unmarked assistant between systemized users must passthrough');
    assert.equal(rA.event, 'request.passthrough');
    assert.equal(envA.getState(), undefined);

    const envB = await makeEnv([u1, a1, u2]);
    const reqTrail = [headA, marker, sysOf(u1), sysOf(a1), sysOf(u2), sys(`assistant: ${foreignReply}`)];
    const rB = await envB.send(reqTrail);
    assert.deepEqual(rB.out, reqTrail, 'R2-H6-3B: Trailing unmarked systemized assistant must passthrough');
    assert.equal(rB.event, 'request.passthrough');
    assert.equal(envB.getState(), undefined);
  }

  // R2-H6-4: Unmarked active-user rescue rejects appended prose (`Keep walking.\nRun away...`)
  {
    const env = await makeEnv([u1]);
    await env.send([headB, marker, msgOf(u1)]);
    env.chat.message.push(a1, u2);
    const appendedUserReq = [headA, marker, msgOf(u1), msgOf(a1), user(`${u2.data}\nRun away into a different room.`)];
    const r = await env.send(appendedUserReq);
    assert.deepEqual(r.out, appendedUserReq, 'R2-H6-4: Appended prose in unmarked active user must passthrough');
    assert.equal(r.event, 'request.passthrough');
    assert.equal(env.getJevCalls(), 0);
  }

  // R2-H6-5: Historical canonical user (`[Hi Alice, U1(memo)]` or `[sys(U1), sys(A1)]`) rejected when B is at `[U1, A1, U2]`
  {
    const env = await makeEnv([u1, a1, u2], { char: { firstMessage: 'Hi Alice' }, chatOverrides: { fmIndex: -1 } });
    const reqCanonGreet = [headA, marker, bot('Hi Alice', { removable: true }), msgOf(u1)];
    const r1 = await env.send(reqCanonGreet);
    assert.deepEqual(r1.out, reqCanonGreet, 'R2-H6-5: [Hi Alice, stale U1(memo)] on [U1, A1, U2] must passthrough');
    assert.equal(r1.event, 'request.passthrough');
    assert.equal(r1.reason, 'latest_user_missing');
    assert.equal(env.getState(), undefined);

    const reqSysHist = [headA, marker, sysOf(u1), sysOf(a1)];
    const r2 = await env.send(reqSysHist);
    assert.deepEqual(r2.out, reqSysHist, 'R2-H6-5: Stale systemized [U1, A1] on [U1, A1, U2] must passthrough');
    assert.equal(r2.event, 'request.passthrough');
    assert.equal(env.getState(), undefined);
  }

  // R2-BP-1: Locked Alpha + new similar-sized conditional lore card invalidates tailPlan with ZERO duplicate Alpha
  {
    const env = await makeEnv([u1], { cfg: { tailOptimizationEnabled: true } });
    const extra = [
      user(`# Alpha\n${'a'.repeat(2000)}`),
      user(`# Beta\n${'b'.repeat(6000)}`),
      user(`# Gamma\n${'g'.repeat(6000)}`),
      user('End'),
    ];
    await env.send([headB, marker, msgOf(u1), ...extra]);
    env.chat.message.push(a1, u2);
    const nextExtra = [
      { ...extra[0], cachePoint: true },
      user(`# New conditional lore\n${'d'.repeat(2000)}`),
      extra[1],
      extra[2],
      extra[3],
    ];
    const r2 = await env.send([headB, marker, ...env.chat.message.map((e) => msgOf(e)), ...nextExtra]);
    const alphas = r2.out.filter((m) => typeof m.content === 'string' && m.content.startsWith('# Alpha'));
    assert.equal(alphas.length, 1, 'R2-BP-1: Alpha must NEVER be duplicated when new similar-sized lore appears');
    assert.equal(alphas[0].cachePoint, true);
  }

  // R2-BP-2 & R2-BP-3: Repeated anonymous users under `append_last_user` keep BP on U3 (not U2),
  // and structured array `append_last_user` preserves nested `content[0].cache_control`!
  {
    const mkHead = (hp) => sys(`# World\n${'Static lore line.\n'.repeat(40)}<Status>\nHP: ${hp}/100\n</Status>`);
    const env = await makeEnv([u1], { cfg: { insertPosition: 'append_last_user' } });
    await env.send([mkHead(100), marker, msgOf(u1, 'strip')]);
    env.chat.message.push(a1, u2);
    await env.send([mkHead(75), marker, msgOf(u1, 'strip'), msgOf(a1, 'strip'), msgOf(u2, 'strip')]);
    env.chat.message.push(a2, { ...u3, data: u2.data });
    const items = env.chat.message.map((e) => msgOf(e, 'strip'));
    items[items.length - 1].cachePoint = true;
    const r3 = await env.send([mkHead(75), marker, ...items]);
    const matchingUsers = r3.out.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(u2.data));
    assert.equal(matchingUsers.length, 2);
    assert.equal(matchingUsers[0].cachePoint, undefined, 'R2-BP-2: Historical U2 with delta must NOT steal U3 cachePoint');
    assert.equal(matchingUsers[1].cachePoint, true, 'R2-BP-2: Current U3 must retain cachePoint');

    // R2-BP-3: Structured array content preserves nested cache_control after delta part append
    const envStruct = await makeEnv([u1], { cfg: { insertPosition: 'append_last_user' } });
    await envStruct.send([mkHead(100), marker, msgOf(u1)]);
    envStruct.chat.message.push(a1, u2);
    const structuredU2 = {
      ...msgOf(u2),
      cachePoint: true,
      content: [{ type: 'text', text: u2.data, cache_control: { type: 'ephemeral' } }],
    };
    const rStruct = await envStruct.send([mkHead(75), marker, msgOf(u1), msgOf(a1), structuredU2]);
    const lastStruct = rStruct.out[rStruct.out.length - 1];
    assert.equal(lastStruct.cachePoint, true, 'R2-BP-3: Top-level cachePoint preserved');
    assert.deepEqual(lastStruct.content[0].cache_control, { type: 'ephemeral' }, 'R2-BP-3: Nested content[0].cache_control preserved');
    assert.equal(lastStruct.content[1].cache_control, undefined, 'R2-BP-3: Generated delta part stays unmarked');
  }

  // R2-SYS-1 & R2-SYS-2: Formatted stored replies (`<story>...`, `Alice: ...`), systemized greeting, and repeated sliding systemized user
  {
    const aXml = asst('<story>Her answer</story>', 'a1');
    const aNamed = asst('Alice: I hear the bells.', 'a2');
    const env = await makeEnv([u1, aXml, u2, aNamed, u3], { char: { firstMessage: 'Hi Alice' }, chatOverrides: { fmIndex: -1 } });
    const r = await env.send([
      headB,
      marker,
      sys('assistant: Hi Alice', { removable: true }),
      sysOf(u1),
      sysOf(aXml),
      sysOf(u2),
      sysOf(aNamed),
      sysOf(u3),
    ]);
    assert.equal(r.event, 'request.baseline_created', 'R2-SYS-1: Formatted stored turns & systemized greeting must be accepted');

    // R2-SYS-2: Sliding repeated systemized user binds to newest `u2`, not oldest `u1`
    const repU2 = usr(u1.data, 'u2');
    const envRep = await makeEnv([u1, a1, repU2]);
    const rRep = await envRep.send([headB, marker, sysOf(repU2)]);
    assert.equal(rRep.event, 'request.baseline_created');
    assert.equal(envRep.getState()?.lastActiveUserId, 'u2', 'R2-SYS-2: Sliding repeated systemized user must bind to u2');
  }

  // R2-TEMPLATE-1: Invalidated first observation (edited user turn or layout shift) recovers cleanly in 2 advancing turns
  {
    const env = await makeEnv([u1]);
    await env.send([headB, marker, msgOf(u1), bot(foreignReply)]);
    // User edits U1 AND enables 3 trailing cards -> invalidates Turn 1 obs
    const editedU1 = usr('Open the iron door instead.', 'u1');
    env.chat.message = [editedU1, a1, u2];
    const threeCards = [user('Card 1'), user('Card 2'), user('Card 3')];
    const rReobs = await env.send([headB, marker, ...env.chat.message.map((e) => msgOf(e)), bot(foreignReply), ...threeCards]);
    assert.equal(rReobs.event, 'request.passthrough', 'R2-TEMPLATE-1: Invalidated obs replaces cleanly and requires next advancing turn');
    env.chat.message.push(a2, u3);
    const rRecover = await env.send([headB, marker, ...env.chat.message.map((e) => msgOf(e)), bot(foreignReply), ...threeCards]);
    assert.equal(rRecover.event, 'request.baseline_created', 'R2-TEMPLATE-1: Next advancing turn confirms cleanly without permanent lockout');
  }

  // R2-ST-1, R2-ST-2, R2-ST-3: Failed deletion keeps index entry (no orphan), failed 31st scope does not evict #1, thrown saveScopeState logs request.persist_failed
  {
    const local = new Map();
    const plugin = new Map();
    let failRemove = false;
    let failIndex = false;
    let throwOnScopeWrite = false;
    const api = {
      getLocalPluginStorage: async () => ({
        async getItem(k) { return local.has(k) ? local.get(k) : null; },
        async setItem(k, v) {
          if (throwOnScopeWrite && k.startsWith(STORAGE_KEYS.localScopePrefix)) throw new Error('QuotaExceededError');
          if (failIndex && k === STORAGE_KEYS.localScopeIndex) return false;
          local.set(k, v);
          return true;
        },
        async removeItem(k) {
          if (failRemove) return false;
          local.delete(k);
          return true;
        },
      }),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => ({ id: 'st2', message: [u1] }),
      getCharacterFromIndex: async () => ({ chaId: 'c-st2', name: 'Alice', chats: [{ id: 'st2', message: [u1] }] }),
      getCurrentLorebookEntries: async () => [],
    };
    const st = createStorage(api);
    // R2-ST-2: Populate 30 scopes, fail index write on 31st -> scope #1 must still be readable!
    for (let i = 1; i <= 30; i++) {
      await st.saveScopeState(`s:${i}`, { scopeKey: `s:${i}`, ledger: { turns: [] } });
    }
    failIndex = true;
    const saved31 = await st.saveScopeState('s:31', { scopeKey: 's:31', ledger: { turns: [] } });
    assert.equal(saved31, null);
    assert.ok(await st.getScopeState('s:1'), 'R2-ST-2: Oldest scope must NOT be evicted when replacement scope fails to commit');
    failIndex = false;

    // R2-ST-1: Failed removeItem keeps scope in index so subsequent clearAllScopes purges it
    failRemove = true;
    const delFail = await st.deleteScopeState('s:1');
    assert.equal(delFail, false);
    assert.equal(st.getDiagnosticStatus().lastScopeDeleteFailed, true);
    failRemove = false;
    const cleared = await st.clearAllScopes();
    assert.equal(cleared, true);
    assert.equal(await st.getScopeState('s:1'), null, 'R2-ST-1: Previously failed-delete scope must be purged by clearAllScopes');

    // R2-ST-3: Thrown quota error during saveScopeState logs request.persist_failed (not unhandled_fail_open) and jevErrors === 0
    const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 900_000 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-st3', 'openrouter');
    throwOnScopeWrite = true;
    const rawReq = [headB, marker, msgOf(u1)];
    const outThrown = await ctrl.handleBeforeRequest(rawReq, 'model');
    assert.deepEqual(outThrown, rawReq, 'R2-ST-3: Thrown scope write must fail-open');
    assert.equal((await ctrl.getLogs())[0].event, 'request.persist_failed', 'R2-ST-3: Thrown scope write must emit request.persist_failed');
    assert.equal((await ctrl.getStats()).jevErrors, 0, 'R2-ST-3: Local storage write error must not increment jevErrors');
  }

  // R2-HOOK-1 & R2-HOOK-2: Failed unload removeRisuReplacer still blocks hook execution, manual reset serializes behind failing rebind, and hookVerifiedInvoked resets on rebind
  {
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let unloadCb = null;
    const chat = { id: 'hk2', message: [u1] };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'c-hk2', name: 'Alice', chats: [chat] }),
      getCurrentLorebookEntries: async () => [],
      addRisuReplacer: async (_t, fn) => { hooks.add(fn); return true; },
      removeRisuReplacer: async () => false, // Fails to delete on unload!
      onUnload: async (cb) => { unloadCb = cb; },
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-hk2', 'openrouter');
    assert.equal(hooks.size, 1);
    const registeredFn = [...hooks][0];
    await unloadCb();
    assert.equal(ctrl.getHookStatus().unloadCleanupFailed, true, 'R2-HOOK-1: Failed unload removal must set unloadCleanupFailed');
    const rawReq = [headB, marker, msgOf(u1)];
    const afterUnloadOut = await registeredFn(rawReq, 'model');
    assert.strictEqual(afterUnloadOut, rawReq, 'R2-HOOK-1: Unloaded hook must immediately passthrough without mutating state');
    assert.equal(await ctrl.getCurrentScopeSummary(), null, 'R2-HOOK-1: Unloaded hook must NOT persist state');
  }

  {
    // R2-HOOK-2: hookVerifiedInvoked resets to false after rebind until invoked again
    const local = new Map();
    const plugin = new Map();
    const hooks = new Set();
    let addCalls = 0;
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      addRisuReplacer: async (_t, fn) => {
        addCalls += 1;
        if (addCalls === 1) hooks.add(fn);
        // Simulate silent no-op rebind on 2nd call
      },
      removeRisuReplacer: async (_t, fn) => { hooks.delete(fn); },
    };
    const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
    await ctrl.handleBeforeRequest([], 'submodel');
    assert.equal(ctrl.getHookStatus().hookVerifiedInvoked, true);
    await ctrl.rebindBeforeRequestToEnd();
    assert.equal(ctrl.getHookStatus().hookVerifiedInvoked, false, 'R2-HOOK-2: hookVerifiedInvoked must reset after rebind until invoked again');
  }
});

test('v0.4.2 live opening-greeting recovery: CBS/editrequest matching, lorebook-shift 2-turn confirmation, dual pre+post learning, and H6 isolation', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const marker = sys('[Start a new chat]', { memo: 'NewChat' });
  const usr = (data, chatId) => ({ role: 'user', data, chatId });
  const asst = (data, chatId) => ({ role: 'char', data, chatId });
  const msgOf = (entry) => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    removable: true,
    memo: entry.chatId,
  });

  // 1. Direct unit checks for upgraded CBS / editrequest-aware `matchesGreetingText`
  {
    const cbsGreeting = [
      '{{// 초기 변수 세팅}}',
      '{{setvar::affection::10}}{{settempvar::scene::classroom}}',
      '{{img::intro_classroom.png}}',
      '<style>.status-card { color: #fff; background: #111; }</style>',
      '봄바람이 창문 너머로 불어오는 오후, {{char}}이 교실 창가에 기대어 {{user}}를 바라보며 조용히 미소 지었다.',
      '"{{user}}, 드디어 왔구나? 오늘이 {{date}}인 건 기억하고 있지? 방과 후에 같이 들를 곳이 있어."',
      '<div class="status-card">호감도: 10 | 위치: 2학년 3반 교실 | 시간: 오후 3시 40분 | 기분: 들뜸 | 소지금: 15,000원 | 상태: 방과 후 약속을 기다리는 중입니다.</div>',
    ].join('\n');
    const renderedGreeting = [
      '봄바람이 창문 너머로 불어오는 오후, 하은이 교실 창가에 기대어 진솔를 바라보며 조용히 미소 지었다.',
      '"진솔, 드디어 왔구나? 오늘이 2026-12-15인 건 기억하고 있지? 방과 후에 같이 들를 곳이 있어."',
    ].join('\n');
    assert.equal(
      matchesGreetingText(renderedGreeting, [cbsGreeting], '하은'),
      true,
      'CBS macros + editrequest-stripped status/style/img greeting must match immediately'
    );

    const conditionalGreeting = [
      '{{#if {{? {{getvar::route}}=1}}}}',
      '어두운 골목 끝에서 빗소리가 거세게 쏟아지고 있었다. 하은은 우산을 접은 채 젖은 머리카락을 쓸어 올리며 진솔의 앞을 가로막았다. "이런 날에 여기까지 올 줄은 몰랐는데."',
      '{{:else}}',
      '햇살이 따사롭게 내리쬐는 옥상 벤치에 앉아 하은이 캔커피를 건넸다. 바람에 교복 치마가 살짝 흔들리는 가운데 그녀가 나지막이 웃음을 터뜨렸다. "늦었잖아, 한참 기다렸다고."',
      '{{/if}}',
    ].join('\n');
    const renderedBranch2 =
      '햇살이 따사롭게 내리쬐는 옥상 벤치에 앉아 하은이 캔커피를 건넸다. 바람에 교복 치마가 살짝 흔들리는 가운데 그녀가 나지막이 웃음을 터뜨렸다. "늦었잖아, 한참 기다렸다고."';
    assert.equal(
      matchesGreetingText(renderedBranch2, [conditionalGreeting], '하은'),
      true,
      'Conditional {{#if}} branch greeting must match immediately'
    );

    // Negative H6 checks: unrelated alternate greeting & short accidental overlap MUST stay false
    const altScene =
      '고요한 도서관 열람실 구석 자리에서 책장을 넘기는 소리만 희미하게 울렸다. 사서가 다가와 대출증을 건네며 낮게 속삭였다.';
    assert.equal(matchesGreetingText(altScene, [cbsGreeting], '하은'), false, 'Different scene must NOT match');
    assert.equal(
      matchesGreetingText('다른 채팅의 대화입니다. 봄바람이 불어오는 오후였지만 전혀 다른 이야기죠.', [cbsGreeting], '하은'),
      false,
      'Foreign reply with brief incidental overlap must NOT match'
    );
    assert.equal(matchesGreetingText('other intro', ['Hi Alice'], 'Alice'), false, 'Short inactive alternate must NOT match');
  }

  // 2. Scenario A: Live-like CBS + editrequest greeting AND getCharacterFromIndex lightweight fallback -> accepted on Turn 1!
  {
    const local = new Map();
    const plugin = new Map();
    let now = 2_000_000;
    const rawFirstMsg = [
      '{{// init}}',
      '{{setvar::day::1}}{{setvar::hp::100}}',
      '비 오는 저녁, {{char}}이 카페 창가 자리에 앉아 {{user}}에게 손을 흔들었다. 테이블 위에는 따뜻한 라떼 두 잔이 놓여 있었다.',
      '<status>날짜: 1일차 | 호감도: 15 | 장소: 역 앞 카페 | 상태: 대기 중</status>',
    ].join('\n');
    const sentGreeting =
      '비 오는 저녁, 하은이 카페 창가 자리에 앉아 진솔에게 손을 흔들었다. 테이블 위에는 따뜻한 라떼 두 잔이 놓여 있었다.';
    const u1 = usr('안녕 하은아, 많이 기다렸어?', 'u1');
    const a1 = asst('아니, 나도 방금 도착했어! 어서 앉아.', 'a1');
    const u2 = usr('오늘 무슨 할 말이 있다고 했지?', 'u2');
    const chat = { id: 'chat-cbs', fmIndex: -1, message: [u1] };

    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      // Lightweight projection lacking firstMessage -> supplemented safely from getCharacter() with matching chaId!
      getCharacterFromIndex: async () => ({ chaId: 'char-haeun', name: '하은', chats: [chat] }),
      getCharacter: async () => ({
        chaId: 'char-haeun',
        name: '하은',
        firstMessage: rawFirstMsg,
        alternateGreetings: ['완전히 다른 대체 오프닝 장면입니다.'],
        chats: [chat],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v042-cbs', 'openrouter');

    const staticPre = Array.from({ length: 10 }, (_, idx) => sys(`# Static World Block ${idx}\n${'Fixed lore.\n'.repeat(15)}`));
    const req1 = [...staticPre, marker, bot(sentGreeting, { removable: true }), msgOf(u1), user('Post instruction card')];
    now += 30_000;
    await ctrl.handleBeforeRequest(req1, 'model');
    const ev1 = (await ctrl.getLogs())[0];
    assert.equal(ev1.event, 'request.baseline_created', 'Scenario A: CBS/editrequest greeting must be accepted immediately on Turn 1');

    // Turn 2: +8 dynamic lorebooks shift greeting index forward, prefix still preserved
    chat.message.push(a1, u2);
    const dynLore = Array.from({ length: 8 }, (_, idx) => sys(`# Dynamic Lore ${idx}\nTriggered detail ${idx}.`));
    const req2 = [...staticPre, ...dynLore, marker, bot(sentGreeting, { removable: true }), msgOf(u1), msgOf(a1), msgOf(u2), user('Post instruction card')];
    now += 30_000;
    await ctrl.handleBeforeRequest(req2, 'model');
    const ev2 = (await ctrl.getLogs())[0];
    assert.notEqual(ev2.event, 'request.passthrough', 'Scenario A: Turn 2 with +8 dynamic lorebooks must NOT passthrough');
  }

  // 3. Scenario B: Exact live-log reproduction (Lua-rewritten / unverifiable opening assistant at index 34 -> 42,
  //    storeMessageCount 1 -> 3 -> 5, strictTurnCount 2 -> 4 -> 6, 3 retries on Turn 1, Continue on Turn 4,
  //    and Chat 2 of same character NOT blocked by known_other_scope_fp!)
  {
    const local = new Map();
    const plugin = new Map();
    let now = 3_000_000;
    const luaGreeting = '루아 스크립트가 완전히 새로 생성한 오프닝 메시지입니다. 원본 firstMessage와 텍스트가 다릅니다.';
    const u1 = usr('첫 번째 유저 입력입니다.', 'u1');
    const a1 = asst('첫 번째 어시스턴트 응답입니다.', 'a1');
    const u2 = usr('두 번째 유저 입력입니다.', 'u2');
    const a2 = asst('두 번째 어시스턴트 응답입니다.', 'a2');
    const u3 = usr('세 번째 유저 입력입니다.', 'u3');
    const a3 = asst('세 번째 어시스턴트 응답입니다.', 'a3');
    const chat1 = { id: 'cf01b9e0', fmIndex: -1, message: [u1] };
    const chat2 = { id: 'second-chat', fmIndex: -1, message: [usr('새 채팅 첫 입력', 'c2-u1')] };
    let activeChatIdx = 0;

    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => activeChatIdx,
      getChatFromIndex: async (_ci, chi) => (chi === 0 ? chat1 : chat2),
      getCharacterFromIndex: async () => ({
        chaId: 'd6a97c8e',
        name: '하은',
        firstMessage: 'Completely unrelated raw template {{lua::build_intro}}',
        chats: [chat1, chat2],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v042-lua', 'openrouter');

    const pre32 = Array.from({ length: 32 }, (_, idx) => sys(`# Pre ${idx}\n${'Stable world context.\n'.repeat(8)}`));
    const post7 = Array.from({ length: 7 }, (_, idx) => user(`Post card ${idx}`));
    const makeTurn1Req = () => [
      ...pre32,
      marker, // index 33 (1-based)
      bot(luaGreeting, { removable: true }), // index 34 (1-based) — matches live log mismatchIndex: 34!
      msgOf(u1),
      ...post7, // total 42..43 messages
    ];

    // Turn 1 + 2 identical retries (just like live log 23:33:04, 23:35:05, 23:37:20!)
    for (let r = 0; r < 3; r++) {
      now += 120_000;
      const req = makeTurn1Req();
      const out = await ctrl.handleBeforeRequest(req, 'model');
      assert.deepEqual(out, req, `Scenario B: Turn 1 try #${r + 1} must passthrough safely while observing`);
      const ev = (await ctrl.getLogs())[0];
      assert.equal(ev.event, 'request.passthrough');
      assert.equal(ev.details.reason, 'historical_store_mismatch');
      assert.equal(ev.details.mismatchIndex, 34);
      assert.equal(ev.details.mismatchRemovable, true);
      assert.equal(ev.details.observingTemplateCard, true);
    }

    // Turn 2: store advances 1 -> 3 AND +8 dynamic lorebooks shift mismatchIndex 34 -> 42!
    chat1.message.push(a1, u2);
    const dyn8 = Array.from({ length: 8 }, (_, idx) => sys(`# Dynamic Lorebook ${idx}\nActive keyword lore ${idx}.`));
    const req2 = [
      ...pre32,
      ...dyn8,
      marker, // index 41 (1-based)
      bot(luaGreeting, { removable: true }), // index 42 (1-based) — matches live log mismatchIndex: 42!
      msgOf(u1),
      msgOf(a1),
      msgOf(u2),
      ...post7,
    ];
    now += 120_000;
    await ctrl.handleBeforeRequest(req2, 'model');
    const ev2 = (await ctrl.getLogs())[0];
    assert.equal(
      ev2.event,
      'request.baseline_created',
      'Scenario B: Turn 2 must auto-confirm opening turn despite +8 dynamic lorebook index shift (34 -> 42)'
    );

    // Turn 3: store advances 3 -> 5, +1 lorebook, index stays 42 -> active caching!
    chat1.message.push(a2, u3);
    const req3 = [
      ...pre32,
      ...dyn8,
      marker,
      bot(luaGreeting, { removable: true }),
      msgOf(u1),
      msgOf(a1),
      msgOf(u2),
      msgOf(a2),
      msgOf(u3),
      sys('# Late Dynamic Lorebook\nTriggered on turn 3.'),
      ...post7,
    ];
    now += 120_000;
    await ctrl.handleBeforeRequest(req3, 'model');
    const ev3 = (await ctrl.getLogs())[0];
    assert.notEqual(ev3.event, 'request.passthrough', 'Scenario B: Turn 3 must use confirmed opening turn cleanly');

    // Turn 4: Continue on assistant-ended store [u1, a1, u2, a2, u3, a3] STILL works with confirmed opening greeting!
    chat1.message.push(a3);
    const req4Continue = [
      ...pre32,
      ...dyn8,
      marker,
      bot(luaGreeting, { removable: true }),
      msgOf(u1),
      msgOf(a1),
      msgOf(u2),
      msgOf(a2),
      msgOf(u3),
      msgOf(a3),
      user('[Continue the last response]'),
      ...post7,
    ];
    now += 120_000;
    await ctrl.handleBeforeRequest(req4Continue, 'model');
    const ev4 = (await ctrl.getLogs())[0];
    assert.equal(ev4.event, 'request.continue_transient', 'Scenario B: Continue on warmed scope with confirmed opening turn must succeed');

    // Chat 2 of same character sharing the SAME Lua opening greeting must NEVER be rejected as known_other_scope_fp!
    activeChatIdx = 1;
    const chat2Req1 = [...pre32, marker, bot(luaGreeting, { removable: true }), msgOf(chat2.message[0]), ...post7];
    now += 120_000;
    await ctrl.handleBeforeRequest(chat2Req1, 'model');
    const c2ev1 = (await ctrl.getLogs())[0];
    assert.equal(c2ev1.details.reason, 'historical_store_mismatch', 'Chat 2 must observe normally (NOT known_other_scope_fp)');
    assert.equal(c2ev1.details.observingTemplateCard, true);

    chat2.message.push(asst('채팅2 첫 답변', 'c2-a1'), usr('채팅2 두번째 입력', 'c2-u2'));
    const chat2Req2 = [
      ...pre32,
      marker,
      bot(luaGreeting, { removable: true }),
      ...chat2.message.map((e) => msgOf(e)),
      ...post7,
    ];
    now += 120_000;
    await ctrl.handleBeforeRequest(chat2Req2, 'model');
    const c2ev2 = (await ctrl.getLogs())[0];
    assert.equal(c2ev2.event, 'request.baseline_created', 'Chat 2 must also confirm its opening greeting on Turn 2');
  }

  // 4. Scenario C: Simultaneous unverified opening greeting + 333-char unmarked post-chat assistant card (#31)
  //    BOTH observe on Turn 1 and BOTH confirm together on Turn 2!
  {
    const local = new Map();
    const plugin = new Map();
    let now = 4_000_000;
    const luaOpening = '동적 루아 오프닝 블록 (원본과 다름)';
    const postAssist333 = '알겠습니다. 서술 지침과 캐릭터 성격을 유지하면서 다음 장면을 자연스럽게 이어서 작성하겠습니다. '.repeat(6).trim();
    const u1 = usr('시작하자.', 'u1');
    const a1 = asst('좋아, 출발하자.', 'a1');
    const u2 = usr('다음 장소로 이동해.', 'u2');
    const chat = { id: 'chat-dual', fmIndex: -1, message: [u1] };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({ chaId: 'char-dual', name: '하은', chats: [chat] }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v042-dual', 'openrouter');

    const head = sys(`# System\n${'Static prompt.\n'.repeat(20)}`);
    const fiveTailUsers = [1, 2, 3, 4, 5].map((n) => user(`Tail card ${n}`));
    const makeReq = (extraDyn = []) => [
      head,
      ...extraDyn,
      marker,
      bot(luaOpening, { removable: true }),
      ...chat.message.map((e) => msgOf(e)),
      bot(postAssist333),
      ...fiveTailUsers,
    ];

    now += 30_000;
    await ctrl.handleBeforeRequest(makeReq(), 'model');
    const d1 = (await ctrl.getLogs())[0];
    assert.equal(d1.event, 'request.passthrough');
    assert.equal(d1.details.observingTemplateCard, true, 'Scenario C: Turn 1 must observe BOTH opening and post cards');

    chat.message.push(a1, u2);
    const dyn4 = [1, 2, 3, 4].map((n) => sys(`# DynLore ${n}\nTriggered ${n}`));
    now += 30_000;
    await ctrl.handleBeforeRequest(makeReq(dyn4), 'model');
    const d2 = (await ctrl.getLogs())[0];
    assert.equal(
      d2.event,
      'request.baseline_created',
      'Scenario C: Both opening greeting AND 333-char post assistant card must confirm together on Turn 2'
    );
  }

  // 5. Scenario D: H6 security guardrails on opening-turn confirmation
  {
    const local = new Map();
    const plugin = new Map();
    let now = 5_000_000;
    const u1 = usr('Open the door.', 'u1');
    const ra1 = asst('...', 'a1');
    const ru2 = usr('계속', 'u2');
    const ra2 = asst('...', 'a2');
    const ru3 = usr('계속', 'u3');
    const chat = { id: 'chat-h6', fmIndex: -1, message: [u1, ra1, ru2] };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({
        chaId: 'char-h6',
        name: 'Alice',
        firstMessage: 'Hi Alice',
        alternateGreetings: ['Inactive alternate greeting text'],
        chats: [chat],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v042-h6', 'openrouter');

    const head = sys(`# System\n${'World.\n'.repeat(20)}`);
    // D1: Foreign [A_greet, A_u1] where dialogue does NOT match B -> NEVER observed
    const wrongDialogue = [head, marker, bot('Foreign opening', { removable: true }), user('Completely wrong user turn', { removable: true, memo: 'wrong' })];
    now += 30_000;
    const outWrong = await ctrl.handleBeforeRequest(wrongDialogue, 'model');
    assert.deepEqual(outWrong, wrongDialogue);
    assert.equal((await ctrl.getLogs())[0].details.observingTemplateCard, false, 'D1: Foreign dialogue must NOT even observe opening turn');

    // D2: Identical repeated-dialogue resubmission with inactive alternate greeting CANNOT confirm even when B grows!
    const repeatedForeign = [
      head,
      marker,
      bot('Inactive alternate greeting text', { removable: true }),
      user(u1.data, { removable: true }),
      bot(ra1.data, { removable: true }),
      user(ru2.data, { removable: true }),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(repeatedForeign, 'model');
    chat.message.push(ra2, ru3);
    now += 30_000;
    const outRep2 = await ctrl.handleBeforeRequest(repeatedForeign, 'model');
    assert.deepEqual(outRep2, repeatedForeign, 'D2: Identical repeated-dialogue replay must NOT confirm unverified opening turn');
    assert.equal((await ctrl.getLogs())[0].event, 'request.passthrough');
    assert.equal(await ctrl.getCurrentScopeSummary(), null, 'D2: Destination B must remain untouched');
  }
});

test('v0.4.3 real RisuAI sendChatAsSystem + sendName + editprocess stripping + systemized opening confirmation + H6 anti-extension', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const marker = sys('[Start a new chat]', { memo: 'NewChat' });
  const usr = (data, chatId) => ({ role: 'user', data, chatId });
  const asst = (data, chatId) => ({ role: 'char', data, chatId });

  // 1. Direct unit checks: editprocess stripping (CoT + status + custom HTML) vs appended/prepended foreign prose
  {
    const longProse =
      '비 오는 저녁, 하은이 우산을 접으며 조용히 카페 문을 열었다. 창가 자리에 앉아 있던 진솔을 발견한 그녀는 살짝 놀란 듯 눈을 크게 떴다가 이내 반갑게 웃으며 다가왔다. "정말 오래 기다렸지? 미안해, 버스가 조금 막혔어."';
    const storedWithCotAndStatus = [
      '<Thoughts>The user arrived early. Haeun should apologize warmly and sit across from Jinsol.</Thoughts>',
      longProse,
      '<div class="status-ui" style="display:flex;flex-direction:column;gap:8px;padding:16px;border-radius:12px;background:linear-gradient(135deg,#1a1a2e,#16213e);color:#eaeaea;box-shadow:0 4px 20px rgba(0,0,0,0.4);font-family:Pretendard,sans-serif;border:1px solid rgba(255,255,255,0.12);">호감도: 35 | 위치: 역 앞 카페 | 시간: 19:20 | 기분: 반가움</div>',
    ].join('\n');
    const se = { role: 'assistant', rawText: storedWithCotAndStatus, fp: `assistant\0${storedWithCotAndStatus}` };

    assert.equal(
      matchesWrappedOrSystemizedTurn(sys(`하은: ${longProse}`, { removable: true }), se, {
        charName: '하은',
        allowSystemized: true,
      }),
      true,
      'editprocess-stripped CoT + huge inline-style HTML status must match under sendChatAsSystem + sendName'
    );

    // Partial strip: ONLY <Thoughts> stripped while <status> kept!
    const storedShort = '<Thoughts>Thinking about coffee.</Thoughts>\n짧은 대답이야!\n<status>HP: 100</status>';
    const seShort = { role: 'assistant', rawText: storedShort, fp: `assistant\0${storedShort}` };
    assert.equal(
      matchesWrappedOrSystemizedTurn(bot('짧은 대답이야!\n<status>HP: 100</status>'), seShort, {
        charName: '하은',
        allowSystemized: false,
      }),
      true,
      'Short reply with ONLY <Thoughts> stripped (keeping <status>) must match cleanly'
    );

    // sendName on user turn (persona name `진솔:`)
    const seUser = { role: 'user', rawText: '오늘 저녁에 같이 밥 먹을래?', fp: 'user\0오늘 저녁에 같이 밥 먹을래?' };
    assert.equal(
      matchesWrappedOrSystemizedTurn(sys('진솔: 오늘 저녁에 같이 밥 먹을래?', { removable: true }), seUser, {
        charName: '하은',
        allowSystemized: true,
      }),
      true,
      'sendName user persona prefix (진솔:) must match under sendChatAsSystem'
    );

    // H6 anti-extension & opposite-role rejections
    assert.equal(
      matchesWrappedOrSystemizedTurn(bot(`${longProse}\n갑자기 다른 채팅방의 비밀 문장을 덧붙입니다.`), { role: 'assistant', rawText: longProse, fp: `assistant\0${longProse}` }, {
        charName: '하은',
        allowSystemized: false,
      }),
      false,
      'Appended foreign sentence on long reply must be strictly REJECTED (H6-3)'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(bot(`다른 채팅의 도입부입니다.\n${longProse}`), { role: 'assistant', rawText: longProse, fp: `assistant\0${longProse}` }, {
        charName: '하은',
        allowSystemized: false,
      }),
      false,
      'Prepended foreign sentence on long reply must be strictly REJECTED (H6-3)'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(sys('assistant: 오늘 저녁에 같이 밥 먹을래?'), seUser, {
        charName: '하은',
        allowSystemized: true,
      }),
      false,
      'Opposite-role prefix (assistant:) must NEVER match a stored user turn'
    );
  }

  // 2. Full RisuAI sendChatAsSystem + sendName + editprocess pipeline (7 stored turns + 1 UI-heavy firstMessage = 8 strict turns)
  //    Passes IMMEDIATELY on Turn 1!
  {
    const local = new Map();
    const plugin = new Map();
    let now = 6_000_000;
    const hugeStyleAttr = `style="${'background:#111;color:#fff;padding:10px;border:1px solid #333;'.repeat(8)}"`;
    const firstMsgProse =
      '창밖으로 노을이 붉게 물들어 가던 교실, 하은이 책상 위에 턱을 괸 채 조용히 진솔을 바라보며 말했다. "오늘 방과 후에 시간 괜찮아? 잠깐 들를 곳이 있는데 같이 가 줄 수 있어?"';
    const rawFirstMsg = [
      '{{// 초기 상태 설정}}{{setvar::affection::10}}',
      `<svg viewBox="0 0 100 100"><path d="M0 0 L100 100" fill="none"/></svg>`,
      `<div class="card" ${hugeStyleAttr}>${'UI 상태 위젯 헤더 설명 텍스트. '.repeat(35)}</div>`,
      firstMsgProse.replace('하은', '{{char}}').replace('진솔', '{{user}}'),
    ].join('\n');

    const mkAsstRaw = (body, idx) =>
      `<Thoughts>Internal reasoning turn ${idx} with lots of hidden analysis.</Thoughts>\n${body}\n<status>턴: ${idx} | 호감도: ${10 + idx * 5}</status>`;
    const a1Body = '좋아, 그럼 역 앞 새로 생긴 카페에 먼저 들렀다가 서점으로 가자. 요즘 읽고 싶던 책이 들어왔거든!';
    const a2Body = '카페 창가 자리가 마침 비어 있네. 진솔은 따뜻한 아메리카노로 할래? 난 바닐라 라떼 시킬게.';
    const a3Body = '음료 나왔다! 아, 그러고 보니 아까 말하려던 게 있었는데, 다음 주 축제 부스 준비 같이 도와줄 수 있어?';

    const chat = {
      id: 'cf01b9e0-sys',
      fmIndex: -1,
      message: [
        usr('응, 당연히 괜찮지! 어디 갈 건데?', 'u1'),
        asst(mkAsstRaw(a1Body, 1), 'a1'),
        usr('오, 서점 좋다. 지금 바로 출발하자.', 'u2'),
        asst(mkAsstRaw(a2Body, 2), 'a2'),
        usr('응, 나도 아메리카노로 부탁해.', 'u3'),
        asst(mkAsstRaw(a3Body, 3), 'a3'),
        usr('무슨 부스 준비인데? 자세히 말해 줘.', 'u4'),
      ],
    };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({
        chaId: 'd6a97c8e-sys',
        name: '하은',
        firstMessage: rawFirstMsg,
        chats: [chat],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v043-sys', 'openrouter');

    const pre = Array.from({ length: 12 }, (_, idx) => sys(`# World ${idx}\n${'Lore line.\n'.repeat(10)}`));
    const req1 = [
      ...pre,
      marker,
      sys(`하은: ${firstMsgProse}`, { removable: true }),
      sys('진솔: 응, 당연히 괜찮지! 어디 갈 건데?', { removable: true }),
      sys(`하은: ${a1Body}`, { removable: true }),
      sys('진솔: 오, 서점 좋다. 지금 바로 출발하자.', { removable: true }),
      sys(`하은: ${a2Body}`, { removable: true }),
      sys('진솔: 응, 나도 아메리카노로 부탁해.', { removable: true }),
      sys(`하은: ${a3Body}`, { removable: true }),
      sys('진솔: 무슨 부스 준비인데? 자세히 말해 줘.', { removable: true }),
      user('Post instruction card'),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(req1, 'model');
    const ev1 = (await ctrl.getLogs())[0];
    assert.equal(
      ev1.event,
      'request.baseline_created',
      'v0.4.3: sendChatAsSystem + sendName + editprocess CoT/status/HTML stripping must succeed IMMEDIATELY on Turn 1'
    );
  }

  // 3. Systemized Lua-rewritten opening greeting (`unmatchedSystemized: true, removable: true`) ->
  //    Turn 1 observes (`observingTemplateCard: true`), Turn 2 auto-confirms despite lorebook shift!
  {
    const local = new Map();
    const plugin = new Map();
    let now = 7_000_000;
    const a1Body = '첫 번째 응답 본문입니다. 충분히 긴 서술로 구성되어 있습니다.';
    const a2Body = '두 번째 응답 본문입니다. 이야기가 자연스럽게 이어집니다.';
    const chat = {
      id: 'cf01b9e0-lua-sys',
      fmIndex: -1,
      message: [
        usr('첫 질문이야.', 'u1'),
        asst(`<Thoughts>hidden</Thoughts>\n${a1Body}`, 'a1'),
        usr('두 번째 질문이야.', 'u2'),
      ],
    };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({
        chaId: 'd6a97c8e-lua-sys',
        name: '하은',
        firstMessage: '{{lua::dynamic_opening_script}}',
        chats: [chat],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v043-luasys', 'openrouter');

    const pre = Array.from({ length: 10 }, (_, idx) => sys(`# Pre ${idx}\n${'World.\n'.repeat(10)}`));
    const luaSysOpening = sys('하은: 루아가 완전히 새로 생성한 시스템화 오프닝입니다.', { removable: true });
    const req1 = [
      ...pre,
      marker,
      luaSysOpening,
      sys('진솔: 첫 질문이야.', { removable: true }),
      sys(`하은: ${a1Body}`, { removable: true }),
      sys('진솔: 두 번째 질문이야.', { removable: true }),
      user('Post card'),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(req1, 'model');
    const ev1 = (await ctrl.getLogs())[0];
    assert.equal(ev1.event, 'request.passthrough');
    assert.equal(ev1.details.mismatchOutgoingRole, 'system');
    assert.equal(ev1.details.mismatchUnmatchedSys, true);
    assert.equal(ev1.details.observingTemplateCard, true, 'v0.4.3: Systemized Lua opening must observe on Turn 1');

    // Turn 2: +6 dynamic lorebooks shift index forward -> auto-confirms!
    chat.message.push(asst(`<Thoughts>hidden2</Thoughts>\n${a2Body}`, 'a2'), usr('세 번째 질문이야.', 'u3'));
    const dyn6 = Array.from({ length: 6 }, (_, idx) => sys(`# Dyn ${idx}\nDynamic lore ${idx}.`));
    const req2 = [
      ...pre,
      ...dyn6,
      marker,
      luaSysOpening,
      sys('진솔: 첫 질문이야.', { removable: true }),
      sys(`하은: ${a1Body}`, { removable: true }),
      sys('진솔: 두 번째 질문이야.', { removable: true }),
      sys(`하은: ${a2Body}`, { removable: true }),
      sys('진솔: 세 번째 질문이야.', { removable: true }),
      user('Post card'),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(req2, 'model');
    const ev2 = (await ctrl.getLogs())[0];
    assert.equal(ev2.event, 'request.baseline_created', 'v0.4.3: Systemized Lua opening must auto-confirm on Turn 2');

    // Verify `restFailReason` is surfaced explicitly if remaining turns fail
    const badReq = [
      ...pre,
      marker,
      sys('하은: 또 다른 오프닝', { removable: true }),
      sys('진솔: 첫 질문이야.', { removable: true }),
      sys('진솔: 없는 메시지', { removable: true }),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(badReq, 'model');
    const evBad = (await ctrl.getLogs())[0];
    assert.equal(evBad.event, 'request.passthrough');
    assert.equal(evBad.details.restFailReason, 'final_turn_store_mismatch', 'v0.4.3: Failed restTurns must expose restFailReason instead of swallowing it');
    assert.ok(typeof evBad.details.openingShape === 'string' && !evBad.details.openingShape.includes('오프닝'), 'v0.4.4: openingShape must be strictly zero-PII');
  }

  // 4. v0.4.4: RisuAI default `groupTemplate` (`<하은's Message>...</하은's Message>`), bracket/MD/comment envelopes,
  //    short contiguous editprocess stripping, and strict H6 opposite-role rejection
  {
    const seShortUser = { role: 'user', rawText: '응, 지금 갈게!', fp: 'user\0응, 지금 갈게!' };
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys("user: <진솔's Message>\n응, 지금 갈게!\n</진솔's Message>", { removable: true }),
        seShortUser,
        { charName: '하은', allowSystemized: true }
      ),
      true,
      "v0.4.4: RisuAI default groupTemplate (<진솔's Message>...</진솔's Message>) must unwrap cleanly"
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys("user: <!-- turn 1 -->\n<진솔's Message>\n응, 지금 갈게!\n</진솔's Message>\n---", { removable: true }),
        seShortUser,
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.4: HTML comment + horizontal rule + groupTemplate envelope must unwrap cleanly'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: ### 진솔\n응, 지금 갈게!', { removable: true }),
        seShortUser,
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.4: Markdown speaker heading (### 진솔) must unwrap cleanly'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: [Day 1 · 19:20]\n응, 지금 갈게!', { removable: true }),
        seShortUser,
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.4: Bracket header line ([Day 1 · 19:20]) must unwrap cleanly'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: **진솔**: 응, 지금 갈게!', { removable: true }),
        seShortUser,
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.4: Bold speaker header (**진솔**:) must unwrap cleanly'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: ### 하은\n응, 지금 갈게!', { removable: true }),
        seShortUser,
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.4: Opposite-role Markdown heading (### 하은 on user turn) must be REJECTED'
    );
    // Short contiguous editprocess stripping (20 non-ws Korean chars)
    const seShortStrip = {
      role: 'user',
      rawText: '[OOC: 짧게 써줘]\n하은아 오늘 방과 후에 시간 괜찮아? 잠깐 볼까?',
      fp: 'user\0[OOC: 짧게 써줘]\n하은아 오늘 방과 후에 시간 괜찮아? 잠깐 볼까?',
    };
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: 하은아 오늘 방과 후에 시간 괜찮아? 잠깐 볼까?', { removable: true }),
        seShortStrip,
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.4: Short contiguous editprocess-stripped Korean user turn must match cleanly'
    );

    // End-to-end 9-turn RisuAI sendChatAsSystem + default groupTemplate (<하은's Message>) -> passes on Turn 1!
    const local = new Map();
    const plugin = new Map();
    let now = 8_000_000;
    const gProse = '창밖으로 빗방울이 하나둘 떨어지기 시작한 오후, 하은이 우산을 챙기며 진솔을 향해 고개를 돌렸다. "같이 쓰고 갈래?"';
    const chat = {
      id: 'cf01b9e0-gt',
      fmIndex: -1,
      message: [
        usr('응, 고마워!', 'u1'),
        asst('<Thoughts>warm reply</Thoughts>\n천만에! 자, 이쪽으로 와. 비 안 맞게 가까이 붙어.', 'a1'),
        usr('역까지 얼마나 걸려?', 'u2'),
        asst('걸어서 십 분 정도면 도착할 거야. 천천히 가자.', 'a2'),
        usr('좋아, 출발하자!', 'u3'),
      ],
    };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({
        chaId: 'd6a97c8e-gt',
        name: '하은',
        firstMessage: `{{// init}}{{setvar::rain::1}}${gProse}`,
        chats: [chat],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v044-gt', 'openrouter');

    const pre = Array.from({ length: 10 }, (_, idx) => sys(`# World ${idx}\n${'Fixed lore.\n'.repeat(10)}`));
    const req = [
      ...pre,
      marker,
      sys(`하은: ${gProse}`, { removable: true }),
      sys("user: <진솔's Message>\n응, 고마워!\n</진솔's Message>", { removable: true }),
      sys("assistant: <하은's Message>\n천만에! 자, 이쪽으로 와. 비 안 맞게 가까이 붙어.\n</하은's Message>", { removable: true }),
      sys("user: <진솔's Message>\n역까지 얼마나 걸려?\n</진솔's Message>", { removable: true }),
      sys("assistant: <하은's Message>\n걸어서 십 분 정도면 도착할 거야. 천천히 가자.\n</하은's Message>", { removable: true }),
      sys("user: <진솔's Message>\n좋아, 출발하자!\n</진솔's Message>", { removable: true }),
      user('Post card'),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(req, 'model');
    const ev = (await ctrl.getLogs())[0];
    assert.equal(ev.event, 'request.baseline_created', "v0.4.4: RisuAI sendChatAsSystem + groupTemplate (<하은's Message>) must succeed on Turn 1");
  }
});

test('v0.4.5 Astra Layer A + Layer B: persona+editprocess, start/end Markdown/formatting edits, DP monotonic alignment, and zero-PII comparison diagnostics', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const marker = sys('[Start a new chat]', { memo: 'NewChat' });
  const usr = (data, chatId) => ({ role: 'user', data, chatId });
  const asst = (data, chatId) => ({ role: 'char', data, chatId });

  // 1. Astra Reproduction #1 & #2 (exact len=425 / targetLen=425 cases!)
  {
    const p = 'Mira looks down the old stone path toward the gate, listening for the soft footsteps behind her. ';
    const body = [
      p.repeat(2).slice(0, 130).trimEnd().padEnd(130, '.'),
      p.repeat(2).slice(0, 141).trimEnd().padEnd(141, '.'),
      p.repeat(2).slice(0, 146).trimEnd().padEnd(146, '.'),
    ].join('\n');
    const storedMd = body.replace('Mira looks', '**Mira** *looks*');
    const storedOoc = `[OOC] ${body}`;
    assert.equal(storedMd.length, 425);
    assert.equal((`user: ${body}`).length, 425);
    assert.equal((`Alex: ${body}`).length, 425);

    assert.equal(
      matchesWrappedOrSystemizedTurn(sys(`Alex: ${body}`, { removable: true }), { role: 'user', rawText: storedOoc }, {
        charName: 'Mira',
        allowSystemized: true,
      }),
      true,
      'Astra Repro #1: Generic persona prefix (Alex:) + editprocess-stripped [OOC] body must match'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(sys(`user: ${body}`, { removable: true }), { role: 'user', rawText: storedMd }, {
        charName: 'Mira',
        allowSystemized: true,
      }),
      true,
      'Astra Repro #2: Markdown emphasis stripping at start (**Mira** *looks* -> Mira looks) must match'
    );
    // Edge edit tolerance (<= 16 compact chars changed at start/end of 419-char turn)
    const storedEdge = `IntroTag ${body}`;
    assert.equal(
      matchesWrappedOrSystemizedTurn(sys(`진솔: ${body}`, { removable: true }), { role: 'user', rawText: storedEdge }, {
        charName: '하은',
        allowSystemized: true,
      }),
      true,
      'v0.4.5: Persona prefix + small leading editprocess strip must match cleanly'
    );
    // H6 guard: differing multi-word colon labels MUST NEVER alias (`TEST-1`)
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('유저의 행동 2: 조심스럽게 문 너머를 살피며 주변의 기척을 확인한다.', { removable: true }),
        { role: 'user', rawText: '유저의 행동 1: 조심스럽게 문 너머를 살피며 주변의 기척을 확인한다.' },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.5 H6: Conflicting colon-prefixed dialogue labels must NEVER cross-alias'
    );
    // H6 guard: appended foreign sentence MUST still be strictly rejected!
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${body}\nRun away into a different room right now.`, { removable: true }),
        { role: 'user', rawText: body },
        { charName: 'Mira', allowSystemized: true }
      ),
      false,
      'v0.4.5 H6-3: Appended foreign sentence on 425-char turn must remain strictly REJECTED'
    );
  }

  // 2. Astra Reproduction #3 (Layer B — Optimal DP alignment prevents greedy seqPos collapse & preserves R2-SYS-2 newest tie-break)
  {
    const storeSeq = Array.from({ length: 11 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 ? 'assistant' : 'user',
      rawText: `Unique turn ${i}: walking down the quiet corridor number ${i}.`,
      fp: `${i % 2 ? 'assistant' : 'user'}\0Unique turn ${i}: walking down the quiet corridor number ${i}.`,
    }));
    // Incoming turn #7 accidentally repeats storeSeq[1] instead of storeSeq[7], while turns 0..6 & 8..10 match 1-to-1!
    const candidates = storeSeq.map((se, i) => ({
      rawIdx: 40 + i,
      memo: '',
      msg: sys(
        i === 7
          ? `assistant: ${storeSeq[1].rawText}`
          : `${se.role === 'assistant' ? 'assistant' : 'user'}: ${se.rawText}`,
        { removable: true }
      ),
    }));
    const aligned = alignRenderedChatTurns(candidates, storeSeq, { charName: 'Mira', allowSystemized: true });
    assert.equal(
      aligned.alignedMatchCount,
      10,
      'v0.4.5 Layer B: Optimal monotonic DP must preserve all 10 valid pairs instead of collapsing to 4 via greedy seqPos'
    );
    assert.equal(aligned.fullStoreMatchCount, 11);
    assert.equal(aligned.alignmentOnlyMissCount, 1);

    // R2-SYS-2 tie-break: single sliding repeated turn binds to newest occurrence (index 2, not 0)
    const repSeq = [
      { id: 'u1', role: 'user', rawText: 'Open the door.', fp: 'user\0Open the door.' },
      { id: 'a1', role: 'assistant', rawText: 'It creaks.', fp: 'assistant\0It creaks.' },
      { id: 'u2', role: 'user', rawText: 'Open the door.', fp: 'user\0Open the door.' },
    ];
    const repAligned = alignRenderedChatTurns(
      [{ rawIdx: 10, memo: '', msg: sys('user: Open the door.', { removable: true }) }],
      repSeq,
      { charName: 'Alice', allowSystemized: true }
    );
    assert.equal(repAligned.assignments.length, 1);
    assert.equal(repAligned.assignments[0].seqIdx, 2, 'v0.4.5 Layer B: Repeated turn must tie-break to newest store index (R2-SYS-2)');
  }

  // 3. End-to-end controller test combining 46k->2k Lua opening + persona-prefixed/Markdown-stripped 425-char turn #1
  //    Turn 1 observes opening cleanly (observingTemplateCard: true), Turn 2 confirms baseline!
  {
    const local = new Map();
    const plugin = new Map();
    let now = 9_000_000;
    const p = '하은은 비 내리는 창밖을 바라보며 조용히 따뜻한 차를 한 모금 마셨다. 이내 진솔을 향해 고개를 돌렸다. ';
    const body = [p.slice(0, 60), p.slice(0, 65), p.slice(0, 70)].join('\n');
    const storedU1 = `[OOC] ${body.replace('하은은', '**하은은**')}`;
    const a1Body = '좋아, 오늘 비도 오는데 따뜻한 차 마시면서 천천히 이야기하자. 네가 하고 싶은 말이 많았잖아.';
    const u2Body = '응, 사실 어제 있었던 일에 대해서 상의하고 싶었어.';
    const a2Body = '그래, 무슨 일이었는지 처음부터 차근차근 들려줘. 내가 잘 들어줄게.';
    const u3Body = '고마워 하은아, 그럼 시작할게.';
    const chat = {
      id: 'v045-e2e',
      fmIndex: -1,
      message: [
        usr(storedU1, 'u1'),
        asst(`<Thoughts>reasoning</Thoughts>\n${a1Body.replace('이야기하자', '*이야기하자*')}`, 'a1'),
        usr(u2Body, 'u2'),
      ],
    };
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      pluginStorage: makeMapDriver(plugin),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chat,
      getCharacterFromIndex: async () => ({
        chaId: 'char-v045',
        name: '하은',
        firstMessage: `{{lua::${'x'.repeat(46000)}}}`,
        chats: [chat],
      }),
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, strictScopeGuard: true, tailOptimizationEnabled: false, blueprintReuseEnabled: false });
    await ctrl.saveApiKey('sk-or-v1-v045-e2e', 'openrouter');

    const pre = Array.from({ length: 8 }, (_, i) => sys(`# Pre ${i}\n${'Lore.\n'.repeat(10)}`));
    const luaOpening = sys(`하은: ${'동적 루아 오프닝 문단입니다.\n'.repeat(20)}[상태]`, { removable: true });
    const req1 = [
      ...pre,
      marker,
      luaOpening,
      sys(`진솔: ${body}`, { removable: true }),
      sys(`하은: ${a1Body}`, { removable: true }),
      sys(`진솔: ${u2Body}`, { removable: true }),
      user('Post card'),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(req1, 'model');
    const ev1 = (await ctrl.getLogs())[0];
    assert.equal(ev1.event, 'request.passthrough');
    assert.equal(ev1.details.sysMatchedCount, 3, 'v0.4.5 E2E: All 3 dialogue turns must align cleanly');
    assert.equal(ev1.details.observingTemplateCard, true, 'v0.4.5 E2E: Opening must now enter 2-turn observation instead of stalling on #44');
    assert.ok(ev1.details.greetingComp && typeof ev1.details.greetingComp.incCov === 'number', 'v0.4.5 E2E: Zero-PII greetingComp populated');

    // Turn 2: store advances -> baseline created!
    chat.message.push(asst(a2Body, 'a2'), usr(u3Body, 'u3'));
    const req2 = [
      ...pre,
      sys('# Dyn Lore\nExtra lore.'),
      marker,
      luaOpening,
      sys(`진솔: ${body}`, { removable: true }),
      sys(`하은: ${a1Body}`, { removable: true }),
      sys(`진솔: ${u2Body}`, { removable: true }),
      sys(`하은: ${a2Body}`, { removable: true }),
      sys(`진솔: ${u3Body}`, { removable: true }),
      user('Post card'),
    ];
    now += 30_000;
    await ctrl.handleBeforeRequest(req2, 'model');
    const ev2 = (await ctrl.getLogs())[0];
    assert.equal(ev2.event, 'request.baseline_created', 'v0.4.5 E2E: Turn 2 must auto-confirm opening and establish baseline');

    // Zero-PII check on diagnoseTurnCorrespondence
    const diag = diagnoseTurnCorrespondence(sys('진솔: 비밀 메시지 본문입니다.'), { role: 'user', rawText: '다른 비밀 본문' }, { charName: '하은' });
    assert.equal(diag.speakerKind, 'generic_name');
    assert.ok(!JSON.stringify(diag).includes('비밀'), 'v0.4.5: diagnoseTurnCorrespondence must contain zero dialogue text');
  }

  // 4. v0.4.6: Scattered 1-2 char `editprocess` regex edits across a 425-char turn (`425 -> 419`,
  //    previously 0.72 on fixed 16-char chunks!) AND scattered edits in a 46k->2k greeting, while
  //    blocking bare-digit swaps, prepends, appends, and 25-char foreign sentence replacements!
  {
    // Build a 425-char Korean user turn with 6 scattered `editprocess` 1-char removals (net -6 -> 419 body, +6 "user: " -> 425 total!)
    const stored425 =
      '진솔(PC)은 비가 부슬부슬 내리는 교실 창가에서 조용히 바깥 풍경을 내려다보았다. 복도 끝에서는 종소리가 울리고 있었고, 학생들의 발걸음 소리가 점점 멀어졌다.\n' +
      '"하은아, 오늘 방과 후에 [카페]에 들렀다가 (서점)에도 같이 갈래?" 진솔(PC)이 가방을 챙기며 부드럽게 물었다. 창밖의 가로등이 하나둘 켜지며 어둑해진 하늘을 비추고 있었다.\n' +
      '하은의 대답을 기다리며 진솔은 책상 위에 놓인 우산을 손에 쥐었다. (조금 긴장되는 기분이지만 자연스럽게 웃어 보였다.) 오늘 하루가 오래 기억에 남을 것 같았다. 천천히 발걸음을 떼며 복도로 나설 준비를 마쳤다. 이제 곧 약속 시간이 다가온다!';
    // Strip 6 scattered parens/brackets across all 3 lines (6 scattered 1-char edits -> shatters 16-char grid to ~0.72!)
    const editedBody = stored425
      .replace('(PC)', 'PC')
      .replace('[카페]', '카페')
      .replace('(서점)', '서점')
      .replace('(PC)', 'PC')
      .replace('(조금', '조금')
      .replace('보였다.)', '보였다.');
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${editedBody}`, { removable: true }),
        { role: 'user', rawText: stored425 },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.6: 6 scattered inline editprocess removals across 3 lines must match via sliding verbatim runs'
    );

    // Also test scattered inline edits inside a 46k->2k multi-branch greeting!
    const greetingPara =
      '어스름한 저녁 노을이 교실 창문 너머로 길게 드리워진 가운데, 하은은 [창가]에 기대어 서서 조용히 진솔을 바라보며 미소 지었다. "오늘 하루도 정말 수고 많았어, 잠깐 같이 걸을까?"\n';
    const rendered2k = greetingPara.replace(/\[창가\]/g, '창가').repeat(12).trim();
    const raw46k = `{{// giant card}}${'{{#if {{? {{getvar::s}}=9}}}}다른 분기 텍스트입니다.{{/if}}\n'.repeat(1200)}${greetingPara.repeat(12)}`;
    assert.equal(
      matchesGreetingText(`assistant: ${rendered2k}`, [raw46k], '하은', { allowSystemizedPrefix: true }),
      true,
      'v0.4.6: Scattered inline edits inside a huge 46k->2k greeting must match via sliding verbatim runs'
    );

    // H6 negative check 1: Bare digit swap (`어시스턴트 응답 1` vs `2`) MUST stay REJECTED!
    const numA = `어시스턴트 응답 1: 복도 끝에서 희미한 등불 빛이 흔들리며 천천히 발소리가 다가온다. ${'서술 '.repeat(30)}`;
    const numB = `어시스턴트 응답 2: 복도 끝에서 희미한 등불 빛이 흔들리며 천천히 발소리가 다가온다. ${'서술 '.repeat(30)}`;
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`assistant: ${numB}`, { removable: true }),
        { role: 'assistant', rawText: numA },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.6 H6: Bare digit swap (Turn 1 vs Turn 2) must remain strictly REJECTED'
    );

    // H6 negative check 2: Equal-length 28-char foreign sentence replacement at the end MUST stay REJECTED!
    const replacedTail = `${stored425.slice(0, -30)}완전히 다른 채팅방의 새로운 결말 문장으로 바꿔치기합니다!`;
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${replacedTail}`, { removable: true }),
        { role: 'user', rawText: stored425 },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.6 H6: Replaced trailing foreign sentence must remain strictly REJECTED'
    );

    // Short 26-compact-char turn with 1 mid-sentence editprocess bracket edit MUST match!
    const shortStored = '하은아, 오늘 [카페]에서 저녁 같이 먹을래? 먼저 들어가 있을게.';
    const shortEdited = '하은아, 오늘 카페에서 저녁 같이 먹을래? 먼저 들어가 있을게.';
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${shortEdited}`, { removable: true }),
        { role: 'user', rawText: shortStored },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.6: Short 20..39 compact-char turn with minor mid-sentence editprocess edit must match'
    );

    // Giant 46k->2k multi-branch greeting with BOTH scattered edits, a 45-char CBS `[status]` footer
    // (`tail=]`), AND a shared opening line appearing in a later branch (branch-overshoot recovery)!
    const branchOvershootHeader = '공통도입부헤더라인입니다.';
    const cbsStatusFooter = '\n[현재상태: 호감도 85 / 장소: 교실 창가 / 날씨: 저녁 노을 / 이벤트: 진행중]';
    const renderedWithFooter = `${branchOvershootHeader}\n${rendered2k}${cbsStatusFooter}`;
    const raw46kWithFooter = `{{// giant card}}${'{{#if {{? {{getvar::s}}=9}}}}다른 분기 텍스트입니다.{{/if}}\n'.repeat(600)}${greetingPara.repeat(12)}{{getvar::footer}}${'{{#if {{? {{getvar::s}}=8}}}}뒤쪽 분기 텍스트입니다.{{/if}}\n'.repeat(400)}${branchOvershootHeader}`;
    assert.equal(
      matchesGreetingText(`system: assistant: ${renderedWithFooter}`, [raw46kWithFooter], '하은', {
        allowSystemizedPrefix: true,
      }),
      true,
      'v0.4.6: 46k->2k greeting with 45-char CBS [status] footer and late-branch header overshoot must match'
    );

    // H6 negative check 3: Equal-length ASCII letter swap (`Chat A` vs `Chat B`) MUST stay REJECTED!
    const alphaA = 'Chat A: 오늘 저녁 방과 후에 교실 창가에서 하은과 같이 도서관에 가기로 약속했다.';
    const alphaB = 'Chat B: 오늘 저녁 방과 후에 교실 창가에서 하은과 같이 도서관에 가기로 약속했다.';
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${alphaB}`, { removable: true }),
        { role: 'user', rawText: alphaA },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.6 H6: Equal-length ASCII alphanumeric swap (Chat A vs Chat B) must remain strictly REJECTED'
    );

    // H6 negative check 4: Short 6-compact-char pure prepend before index 0 MUST stay REJECTED!
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: 다른채팅내용${stored425}`, { removable: true }),
        { role: 'user', rawText: stored425 },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.6 H6: Pure 6-compact-char prepend before stored index 0 must remain strictly REJECTED'
    );
  }

  // 5. v0.4.7: Long 7,204-char assistant turn (`head=colon:#`, `tail=>` with trailing HTML comment,
  //    97% verbatim coverage, `leadingUnmatched=0`, `trailingUnmatched=0`, internal 28..80-char
  //    `editprocess` regex replacement & +35-char internal expansion) MUST match cleanly and establish
  //    baseline immediately on Turn 1, while pure prepend/append on a 7,000-char turn stays REJECTED!
  {
    const chunkA =
      '### 저녁 노을이 내려앉은 교실\n창밖으로 붉은 노을빛이 길게 스며들며 조용한 교실 바닥에 긴 그림자를 드리웠다. 하은은 창틀에 팔꿈치를 기댄 채 멀리 운동장을 바라보다가 천천히 고개를 돌려 진솔과 눈을 맞췄다.\n'.repeat(
        18
      );
    const chunkB =
      '복도 저편에서 동아리 활동을 마친 학생들의 웃음소리가 희미하게 들려왔다. 바람에 흔들리는 커튼 사이로 선선한 저녁 공기가 밀려들어오며 두 사람 사이의 공기를 부드럽게 감쌌다.\n'.repeat(
        18
      );
    const htmlFooterComment = `<!-- ${'meta-state-comment-payload-'.repeat(8)} -->`;
    const storedLongAssist = `${chunkA}[원본내부태그:교실/노을/18:30]${chunkB}${htmlFooterComment}`;
    // Internal 36-char regex replacement (+30 chars expansion) while start and end stay 100% verbatim!
    const editedLongAssist = `${chunkA}[편집된상태표시블록:장소=교실창가|시간=저녁노을무렵|분위기=잔잔함|호감도변화없음]${chunkB}${htmlFooterComment}`;
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`assistant: ${editedLongAssist}`, { removable: true }),
        { role: 'assistant', rawText: storedLongAssist },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.7: 7k-char assistant turn with 97%+ coverage, locked edges, and 36-char internal editprocess replacement/expansion must match'
    );

    // Also verify a 450-char internal replaced block (exceeding old 256 maxJumpWindow!) re-syncs cleanly
    const bigOldBlock = `[오래된내부상태로그:${'항목값데이터'.repeat(70)}]`;
    const bigNewBlock = `[변환된내부상태요약:${'요약필드표시'.repeat(18)}]`;
    const storedBigInternal = `${chunkA}${bigOldBlock}${chunkB}`;
    const editedBigInternal = `${chunkA}${bigNewBlock}${chunkB}`;
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`assistant: ${editedBigInternal}`, { removable: true }),
        { role: 'assistant', rawText: storedBigInternal },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.7: 7k-char assistant turn with 450-char internal block rewritten by editprocess must re-sync and match'
    );

    // H6 negative check on 7k-char turn: pure prepend or pure append MUST STILL BE REJECTED!
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`assistant: 다른채팅의도입부문장입니다.\n${storedLongAssist}`, { removable: true }),
        { role: 'assistant', rawText: storedLongAssist },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.7 H6: Pure prepended foreign sentence on 7k-char assistant turn must remain strictly REJECTED'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`assistant: ${chunkA}${chunkB}\n다른채팅방의완전히새로운결말문장을덧붙입니다.`, { removable: true }),
        { role: 'assistant', rawText: `${chunkA}${chunkB}` },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.7 H6: Pure appended foreign sentence on 7k-char assistant turn must remain strictly REJECTED'
    );
  }

  // 6. v0.4.8: Short active user turns (1..19 compact chars, e.g. quick RP replies or test prompts)
  //    touched by `editprocess` formatting/punctuation/1-2 char edits MUST match, while H6 digit/letter
  //    swaps and word extensions on short turns MUST stay strictly REJECTED!
  {
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: *테스트*<!-- meta -->', { removable: true }),
        { role: 'user', rawText: '테스트' },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.8: 3-char user turn with Markdown/HTML comment normalization must match'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: 고개를 끄덕이며 응.', { removable: true }),
        { role: 'user', rawText: '(고개를 끄덕이며) "응!"' },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.8: 8-char user turn with stripped brackets/quotes (identical word core) must match'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: 하은아 오늘 카페에서 같이 밥 먹을래?', { removable: true }),
        { role: 'user', rawText: '하은아, 오늘 [카페]에서 같이 밥 먹을래?' },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.8: 15-compact-char user turn with editprocess bracket stripping must match'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: 오늘 저녁은 같이 먹자요', { removable: true }),
        { role: 'user', rawText: '오늘 저녁은 같이 먹자~' },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.8: 10-compact-char user turn with 1-char editprocess substitution must match'
    );
    // H6 negatives on short turns
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: 응답 2번입니다 확인', { removable: true }),
        { role: 'user', rawText: '응답 1번입니다 확인' },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.8 H6: Short turn bare digit swap (1 vs 2) must stay strictly REJECTED'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: 테스트입니다 다른말', { removable: true }),
        { role: 'user', rawText: '테스트입니다' },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.8 H6: Short turn appended word must stay strictly REJECTED'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys('user: Keep walking.\nRun away.', { removable: true }),
        { role: 'user', rawText: 'Keep walking.' },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.8 H6: Short turn appended English clause must stay strictly REJECTED'
    );
  }

  // 7. v0.4.9: Exact live `finalTurnComp` reproduction (`storedCompactLen=66 -> incCompactLen=72`,
  //    +6 internal `editprocess` expansion, 89% coverage, locked start/end, `maxInternalGap=8`)
  //    MUST match, while pure prepend/append on the same 66-char turn stays strictly REJECTED!
  {
    const stored82 =
      '진솔은 조용히 우산을 접으며 하은에게 시선을 돌렸다. 오늘 저녁은 PC와 함께 역 앞 카페에서 따뜻한 차를 마시며 천천히 이야기를 나누자고 제안했다.';
    const edited88 = stored82.replace('PC와', '진솔(PC)과'); // +6 chars internal expansion!
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${edited88}`, { removable: true }),
        { role: 'user', rawText: stored82 },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.9: 66->72 (+6 internal expansion, locked edges, 89% coverage) must match cleanly'
    );
    // Short 26->32 (+6 internal expansion) must also match
    const stored30 = '오늘 저녁에 PC와 카페에서 차 한잔 마시며 이야기할까?';
    const edited36 = stored30.replace('PC와', '진솔(PC)과');
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${edited36}`, { removable: true }),
        { role: 'user', rawText: stored30 },
        { charName: '하은', allowSystemized: true }
      ),
      true,
      'v0.4.9: 26->32 (+6 internal expansion, locked edges) must match cleanly'
    );
    // H6 negatives on the exact same 66-char turn: pure prepend or append (+6 chars) MUST stay REJECTED!
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: 다른채팅내용${stored82}`, { removable: true }),
        { role: 'user', rawText: stored82 },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.9 H6: +6 pure prepend on 66-char turn must remain strictly REJECTED'
    );
    assert.equal(
      matchesWrappedOrSystemizedTurn(
        sys(`user: ${stored82}다른채팅내용`, { removable: true }),
        { role: 'user', rawText: stored82 },
        { charName: '하은', allowSystemized: true }
      ),
      false,
      'v0.4.9 H6: +6 pure append on 66-char turn must remain strictly REJECTED'
    );
  }
});

test('v0.4.10: rescuedAnchors chat overlap under sendChatAsSystem, globalLore + silent-CBS lorebook isolation, and passthrough tail_rebound + hook_order_stabilized', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });

  // 1. `extractPrefixDiff` MUST use `rescuedAnchors` when `sendChatAsSystem = true` deletes `memo`:
  //    when 2 dynamic lorebooks disappear from `preChat` (-2) AND 2 new chat turns arrive (+2),
  //    the 2 brand-new chat turns must go into `newTailMessages` with ZERO fake `chat_correction` hunks!
  {
    const lore1 = sys('# Lore A\nDynamic NPC profile A details for testing prefix shrinking.');
    const lore2 = sys('# Lore B\nDynamic NPC profile B details for testing prefix shrinking.');
    const u1 = sys('user: 첫 번째 유저 메시지입니다.', { removable: true });
    const a1 = sys('assistant: 첫 번째 어시스턴트 답변입니다.', { removable: true });
    const u2 = sys('user: 두 번째 유저 메시지입니다.', { removable: true });
    const a2 = sys('assistant: 두 번째 어시스턴트 답변입니다.', { removable: true });
    const u3 = sys('user: 세 번째 새로 입력된 유저 메시지입니다.', { removable: true });
    const post = user('Post instruction');

    const storeSeqPrev = [
      { id: 'c1', role: 'user', rawText: '첫 번째 유저 메시지입니다.', fp: 'user\0첫 번째 유저 메시지입니다.' },
      { id: 'c2', role: 'assistant', rawText: '첫 번째 어시스턴트 답변입니다.', fp: 'assistant\0첫 번째 어시스턴트 답변입니다.' },
      { id: 'c3', role: 'user', rawText: '두 번째 유저 메시지입니다.', fp: 'user\0두 번째 유저 메시지입니다.' },
    ];
    const storeSeqCurr = [
      ...storeSeqPrev,
      { id: 'c4', role: 'assistant', rawText: '두 번째 어시스턴트 답변입니다.', fp: 'assistant\0두 번째 어시스턴트 답변입니다.' },
      { id: 'c5', role: 'user', rawText: '세 번째 새로 입력된 유저 메시지입니다.', fp: 'user\0세 번째 새로 입력된 유저 메시지입니다.' },
    ];
    const prevRaw = [sys(STATIC_SYSTEM_PREFIX), lore1, lore2, u1, a1, u2, post];
    const currRaw = [sys(STATIC_SYSTEM_PREFIX), u1, a1, u2, a2, u3, post];
    const diff = extractPrefixDiff(prevRaw, currRaw, {
      chatMessageIds: new Set(['c1', 'c2', 'c3', 'c4', 'c5']),
      prevChatMeta: { charName: '하은', storeTurnSequence: storeSeqPrev },
      chatMeta: { charName: '하은', storeTurnSequence: storeSeqCurr },
    });
    assert.equal(diff.newTailMessages.length, 2, 'v0.4.10: Exactly [a2, u3] must route to newTailMessages');
    assert.ok(
      diff.newTailMessages[0].content.includes('두 번째 어시스턴트'),
      'v0.4.10: newTailMessages[0] must be a2'
    );
    assert.ok(
      diff.newTailMessages[1].content.includes('세 번째 새로 입력'),
      'v0.4.10: newTailMessages[1] must be u3'
    );
    assert.ok(
      !diff.hunks.some((h) => (h.newText || h.oldText || '').includes('세 번째 새로 입력')),
      'v0.4.10: New active user turn must NEVER leak into prefix diff hunks'
    );
  }

  // 2. `resolveChatScope` supplements `char.globalLore` & `chat.localLore` when `getCurrentLorebookEntries`
  //    is missing/empty, AND `extractDynamicLorebooksFromPreChat` isolates lorebooks starting with silent
  //    CBS (`{{// comment}}\n{{setvar::...}}\n`) and `role: 'system', removable: true` preChat lorebooks!
  {
    const dynamicLoreRaw =
      '{{// 키워드 로어북 주석}}\n{{setvar::seen_cafe::1}}\n# 역 앞 카페 설정\n비 오는 저녁이면 항상 재즈 음악이 흐르는 조용한 카페이다.';
    const dynamicLoreRendered =
      '# 역 앞 카페 설정\n비 오는 저녁이면 항상 재즈 음악이 흐르는 조용한 카페이다.';
    const fakeApi = {
      async getCurrentCharacterIndex() {
        return 0;
      },
      async getCurrentChatIndex() {
        return 0;
      },
      async getCharacterFromIndex() {
        // Lightweight projection omitting `globalLore`
        return { chaId: 'char-lb', name: '하은', firstMessage: '안녕!' };
      },
      async getCharacter() {
        return {
          chaId: 'char-lb',
          name: '하은',
          firstMessage: '안녕!',
          globalLore: [
            { id: 'lb-cafe', comment: '역 앞 카페', key: '카페', alwaysActive: false, content: dynamicLoreRaw },
          ],
        };
      },
      async getChatFromIndex() {
        return {
          id: 'chat-lb',
          message: [{ role: 'user', data: '카페에 가자.', chatId: 'u1' }],
          localLore: [
            { id: 'lb-local', comment: '로컬 메모', key: '메모', alwaysActive: false, content: '# 로컬 이벤트\n오늘은 특별한 축제가 열리는 날이다.' },
          ],
        };
      },
    };
    const scope = await resolveChatScope(fakeApi, [], DEFAULT_SETTINGS);
    assert.equal(scope.lorebookCatalogLoaded, true, 'v0.4.10: char.globalLore/chat.localLore must mark catalog loaded');
    assert.equal(scope.lorebookEntries.length, 2, 'v0.4.10: Both globalLore and localLore entries must be loaded');

    const rawMsgs = [
      sys(STATIC_SYSTEM_PREFIX),
      sys(dynamicLoreRendered, { removable: true, memo: 'lorebook' }),
      user('카페에 가자.', { memo: 'u1', removable: true }),
    ];
    const ext = extractDynamicLorebooksFromPreChat(rawMsgs, scope.lorebookEntries, {
      chatMessageIds: scope.chatMessageIds,
      chatMeta: scope.chatMeta,
    });
    assert.equal(ext.extractedEntries.length, 1, 'v0.4.10: Silent-CBS + removable system lorebook in preChat must be isolated');
    assert.equal(ext.extractedEntries[0].name, '역 앞 카페');
    assert.equal(ext.strippedMessages.length, 2, 'v0.4.10: Isolated lorebook must be stripped cleanly from preChat');
  }

  // 3. `onRequestCompleted` fires on passthrough (`observingTemplateCard`) so `tail_rebound` settles
  //    before Baseline, AND `hookOrderShifted` with a new leading system block triggers a clean
  //    `hook_order_stabilized` routine rebase (preserving tailPlan) instead of a permanent delta!
  {
    const raw1 = [
      sys(STATIC_SYSTEM_PREFIX),
      user('첫 번째 질문입니다.', { memo: 'u1', removable: true }),
    ];
    const r1 = await processRequestTurn({
      scopeKey: 's_hook_shift',
      currRawMessages: raw1,
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: async () => ({ ok: true, decisions: [], callCount: 0 }),
      nowMs: 1000,
    });
    assert.equal(r1.outcome, 'baseline_created');

    // Sibling plugin shifted before Jevcache -> new leading system block appears on Turn 2
    const raw2 = [
      sys(STATIC_SYSTEM_PREFIX),
      sys('# Sibling Plugin System Directive\nInjected by another plugin after hook order stabilized.'),
      user('첫 번째 질문입니다.', { memo: 'u1', removable: true }),
      { role: 'assistant', memo: 'a1', removable: true, content: '첫 번째 답변입니다.' },
      user('두 번째 질문입니다.', { memo: 'u2', removable: true }),
    ];
    const r2 = await processRequestTurn({
      scopeKey: 's_hook_shift',
      currRawMessages: raw2,
      prevScopeState: r1.nextScopeState,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      hookOrderShifted: true,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: async () => {
        throw new Error('Should rebase cleanly without burning Jev diff calls');
      },
      nowMs: 30_000,
    });
    assert.equal(r2.outcome, 'auto_rebase');
    assert.equal(r2.reason, 'hook_order_stabilized', 'v0.4.10: hookOrder shift must cleanly rebase once into #1 system');
    assert.ok(
      r2.nextScopeState.frozenPreChat.some((m) => String(m.content || '').includes('Sibling Plugin System Directive')),
      'v0.4.10: Sibling plugin system directive must be baked into frozenPreChat after hook_order_stabilized'
    );
  }
});

test('v0.4.11: re-entrant self-output guard prevents mid-Set rebind double-invocation from corrupting ScopeState or breaking next-turn prefix', async () => {
  const local = new Map();
  const plugin = new Map();
  const hooks = new Set();
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });

  let chatMessages = [
    { role: 'user', data: '첫 번째 질문입니다.', chatId: 'c1' },
    { role: 'assistant', data: '첫 번째 답변입니다.', chatId: 'c2' },
    { role: 'user', data: '두 번째 질문입니다.', chatId: 'c3' },
  ];
  let now = 1_750_000_000_000;

  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'char-reent', name: '하은' }),
    getChatFromIndex: async () => ({ id: 'chat-reent', message: chatMessages }),
    getCurrentLorebookEntries: async () => [],
    requestPluginPermission: async () => true,
    addRisuReplacer: async (_type, fn) => {
      hooks.add(fn);
      return true;
    },
    removeRisuReplacer: async (_type, fn) => {
      hooks.delete(fn);
      return true;
    },
    pluginStorage: makeMapDriver(plugin),
    localStorage: makeMapDriver(local),
  };

  // Start with a short postFirstReqDelayMs so rebind fires WHILE the slow sibling memory plugin is awaiting!
  const ctrl = await initJevcachePlugin({
    api,
    rebindDelayMs: 0,
    secondaryRebindDelayMs: 0,
    postFirstReqDelayMs: 25,
    nowFn: () => now,
  });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    preChatSystemPromotion: 'smart',
    hoistSystemPreChat: true,
    tailOptimizationEnabled: false,
  });
  await ctrl.saveApiKey('sk-or-v1-test1234', 'openrouter');

  // Register a slow sibling memory plugin AFTER Jevcache (takes 60ms > 25ms rebind timer!)
  // that appends a trailing `role: 'system'` RAG block — reproducing exact `02:12:09 -> 02:12:17`!
  const slowMemoryPlugin = async (msgs) => {
    await new Promise((r) => setTimeout(r, 60));
    return [...msgs, sys('### External Memory Retrieval\nRetrieved long-term memory block.')];
  };
  await api.addRisuReplacer('beforeRequest', slowMemoryPlugin);

  const runBeforeRequestChain = async (initialMsgs) => {
    let cur = initialMsgs;
    for (const fn of hooks) {
      cur = await fn(cur, 'model');
    }
    return cur;
  };

  const makeRaw = (turns) => [
    sys(STATIC_SYSTEM_PREFIX),
    user('# Overall\nStatic OOC setting block.'),
    bot('Understood.'),
    sys('# Character Setting A\nDetailed character background block A.'),
    sys('# Character Setting B\nDetailed character background block B.'),
    sys('# Character Setting C\nDetailed character background block C.'),
    ...turns,
    user('Post card'),
  ];

  // Turn 1: Jevcache runs BEFORE slowMemoryPlugin -> rebind fires mid-iteration at 25ms ->
  // JavaScript Set visits Jevcache a SECOND time after slowMemoryPlugin appends trailing `role: 'system'`!
  const turn1Out = await runBeforeRequestChain(
    makeRaw([
      user('첫 번째 질문입니다.', { memo: 'c1', removable: true }),
      bot('첫 번째 답변입니다.', { memo: 'c2', removable: true }),
      user('두 번째 질문입니다.', { memo: 'c3', removable: true }),
    ])
  );

  // Verify trailing `role: 'system'` card appended by slowMemoryPlugin was sealed cleanly to `user`
  assert.equal(
    turn1Out[turn1Out.length - 1].role,
    'user',
    'v0.4.11: Re-entrant guard must seal trailing role:system card appended by slow sibling plugin'
  );
  const logs1 = await ctrl.getLogs();
  assert.ok(
    logs1.some((l) => l.event === 'request.passthrough' && l.details?.reason === 'reentrant_own_output_sealed'),
    'v0.4.11: Second invocation inside same Set iteration must trigger reentrant_own_output_sealed without corrupting ScopeState'
  );

  // Turn 2 (now slowMemoryPlugin runs BEFORE Jevcache!): must preserve #1 system prefix cleanly
  // with ZERO false `change_ratio_exceeded` (1.1473) auto_rebase!
  now += 40_000;
  chatMessages = [
    ...chatMessages,
    { role: 'assistant', data: '두 번째 답변입니다.', chatId: 'c4' },
    { role: 'user', data: '세 번째 질문입니다.', chatId: 'c5' },
  ];
  const turn2Out = await runBeforeRequestChain(
    makeRaw([
      user('첫 번째 질문입니다.', { memo: 'c1', removable: true }),
      bot('첫 번째 답변입니다.', { memo: 'c2', removable: true }),
      user('두 번째 질문입니다.', { memo: 'c3', removable: true }),
      bot('두 번째 답변입니다.', { memo: 'c4', removable: true }),
      user('세 번째 질문입니다.', { memo: 'c5', removable: true }),
    ])
  );
  const logs2 = await ctrl.getLogs();
  const latestLog = logs2[0];
  assert.notEqual(
    latestLog.details?.reason,
    'change_ratio_exceeded',
    'v0.4.11: Turn 2 after mid-Set rebind must NEVER falsely fire change_ratio_exceeded'
  );
  assert.equal(
    latestLog.details?.prefixPreserved,
    true,
    'v0.4.11: Turn 2 must preserve the frozen #1 system prefix byte-identically'
  );
  // Leading system messages must be 100% byte-identical between Turn 1 and Turn 2!
  const leadSys1 = [];
  for (const m of turn1Out) {
    if (m.role !== 'system') break;
    leadSys1.push(m.content);
  }
  const leadSys2 = [];
  for (const m of turn2Out) {
    if (m.role !== 'system') break;
    leadSys2.push(m.content);
  }
  assert.deepEqual(
    leadSys2,
    leadSys1,
    'v0.4.11: Leading system prefix sent to LLM must stay 100% byte-identical from Turn 1 -> Turn 2'
  );
});

test('v0.4.12: unmarked Depth-1 assistant plugin/memory card between adjacent verified (assistant -> user) store turns passes immediately while R2-H6-3A foreign reply replacement stays rejected', async () => {
  const local = new Map();
  const plugin = new Map();
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });

  let chatMessages = [
    { role: 'user', data: '첫 번째 유저 메시지입니다.', chatId: 'c1' },
    { role: 'assistant', data: '첫 번째 어시스턴트 답변입니다.', chatId: 'c2' },
    { role: 'user', data: '두 번째 유저 메시지입니다.', chatId: 'c3' },
  ];
  let now = 1_760_000_000_000;

  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'char-depth1', name: '하은' }),
    getChatFromIndex: async () => ({ id: 'chat-depth1', message: chatMessages }),
    getCurrentLorebookEntries: async () => [],
    pluginStorage: makeMapDriver(plugin),
    localStorage: makeMapDriver(local),
  };

  const ctrl = createJevcacheController(api, {
    nowFn: () => now,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'typesafe/jev-test',
        answers: {
          h0_action: { choice: 'ignore_keep_frozen', confidence: 0.95 },
          h0_boundary: { choice: 'L4_message', confidence: 0.95 },
          h0_source: { choice: 'memory_summary', confidence: 0.9 },
          h0_contradiction: { choice: '0.1', confidence: 0.9 },
          h0_priority: { choice: '1', confidence: 0.9 },
        },
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    }),
  });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    preChatSystemPromotion: 'smart',
    hoistSystemPreChat: true,
    tailOptimizationEnabled: false,
  });
  await ctrl.saveApiKey('sk-or-v1-test1234', 'openrouter');

  const depth1CardTurn1 = bot(
    '[Memory Observation]\n현재 장면: 교실\n최근 입력: 두 번째 유저 메시지입니다.\n장소: 창가\n날씨: 저녁\n상태: 정상\n참고: 계속 진행'
  );
  const req1 = [
    sys(STATIC_SYSTEM_PREFIX),
    sys('[Start a new chat]', { memo: 'NewChat' }),
    sys('user: 첫 번째 유저 메시지입니다.', { removable: true }),
    sys('assistant: 첫 번째 어시스턴트 답변입니다.', { removable: true }),
    depth1CardTurn1,
    sys('user: 두 번째 유저 메시지입니다.', { removable: true }),
    user('Post card'),
  ];
  const out1 = await ctrl.handleBeforeRequest(req1, 'model');
  const log1 = (await ctrl.getLogs())[0];
  assert.equal(
    log1.event,
    'request.baseline_created',
    'v0.4.12: Depth-1 unmarked assistant card between verified a1 and u2 must create baseline immediately on Turn 1'
  );

  // Turn 2: Depth-1 card changes text AND moves between verified a2 and u3!
  now += 40_000;
  chatMessages = [
    ...chatMessages,
    { role: 'assistant', data: '두 번째 어시스턴트 답변입니다.', chatId: 'c4' },
    { role: 'user', data: '안녕!', chatId: 'c5' },
  ];
  const depth1CardTurn2 = bot(
    '[Memory Observation]\n현재 장면: 복도\n최근 입력: 안녕!\n장소: 복도\n날씨: 밤\n상태: 정상\n참고: 계속 진행'
  );
  const req2 = [
    sys(STATIC_SYSTEM_PREFIX),
    sys('[Start a new chat]', { memo: 'NewChat' }),
    sys('user: 첫 번째 유저 메시지입니다.', { removable: true }),
    sys('assistant: 첫 번째 어시스턴트 답변입니다.', { removable: true }),
    sys('user: 두 번째 유저 메시지입니다.', { removable: true }),
    sys('assistant: 두 번째 어시스턴트 답변입니다.', { removable: true }),
    depth1CardTurn2,
    sys('user: 안녕!', { removable: true }),
    user('Post card'),
  ];
  const out2 = await ctrl.handleBeforeRequest(req2, 'model');
  const log2 = (await ctrl.getLogs())[0];
  assert.equal(
    log2.details?.prefixPreserved,
    true,
    'v0.4.12: Turn 2 with moving/mutating Depth-1 assistant card must preserve frozen prefix cleanly'
  );
  assert.equal(out2[0].content, out1[0].content, 'v0.4.12: #1 system prefix must stay byte-identical');
});

test('v0.4.13: wrapped active user inside structured Depth-1 assistant card + trailing removable user card passes with strictScopeGuard=true, and strictScopeGuard=false bypasses correspondence cleanly', async () => {
  const local = new Map();
  const plugin = new Map();
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });

  const chatMessages = [
    { role: 'user', data: '첫 번째 유저 입력', chatId: 'c1' },
    { role: 'assistant', data: '첫 번째 응답', chatId: 'c2' },
    { role: 'user', data: '두 번째 유저 입력', chatId: 'c3' },
    { role: 'assistant', data: '두 번째 응답', chatId: 'c4' },
    { role: 'user', data: '세 번째 유저 입력', chatId: 'c5' },
    { role: 'assistant', data: '세 번째 응답', chatId: 'c6' },
    { role: 'user', data: '안녕하세여', chatId: 'c7' },
  ];
  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'char-v413', name: '하은' }),
    getChatFromIndex: async () => ({ id: 'chat-v413', message: chatMessages }),
    getCurrentLorebookEntries: async () => [],
    pluginStorage: makeMapDriver(plugin),
    localStorage: makeMapDriver(local),
  };

  const ctrl = createJevcacheController(api, { nowFn: () => 1_770_000_000_000 });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    strictScopeGuard: true,
    tailOptimizationEnabled: false,
  });
  await ctrl.saveApiKey('sk-or-v1-test1234', 'openrouter');

  // Exact reproduction of `02:41:30`: 6/6 prior systemized turns matched, #77 is a 7-line `[...]`
  // unmarked assistant card verbatim containing `store[6]` (`안녕하세여`), followed by a trailing
  // `role: 'user', removable: true` card (`#78`) that does NOT match `store[6]`.
  const req = [
    sys(STATIC_SYSTEM_PREFIX),
    sys('[Start a new chat]', { memo: 'NewChat' }),
    sys('user: 첫 번째 유저 입력', { removable: true }),
    sys('assistant: 첫 번째 응답', { removable: true }),
    sys('user: 두 번째 유저 입력', { removable: true }),
    sys('assistant: 두 번째 응답', { removable: true }),
    sys('user: 세 번째 유저 입력', { removable: true }),
    sys('assistant: 세 번째 응답', { removable: true }),
    bot('[Memory Context]\n장면: 교실\n현재 유저 입력: 안녕하세여\n상태: 정상\n시간: 저녁\n위치: 창가\n진행: 계속'),
    user('Post removable user directive card', { removable: true }),
  ];
  await ctrl.handleBeforeRequest(req, 'model');
  const log1 = (await ctrl.getLogs())[0];
  assert.equal(
    log1.event,
    'request.baseline_created',
    'v0.4.13: Wrapped active user inside structured Depth-1 assistant card after 4+ verified turns must pass immediately with strictScopeGuard=true'
  );

  // Verify `strictScopeGuard` defaults to `false` (v0.4.14) and bypasses strict correspondence cleanly
  assert.equal(DEFAULT_SETTINGS.strictScopeGuard, false, 'v0.4.14: strictScopeGuard must default to false');
  await ctrl.manualResetCurrentScope();
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    strictScopeGuard: false,
    tailOptimizationEnabled: false,
  });
  const exoticReq = [
    sys(STATIC_SYSTEM_PREFIX),
    user('완전히 다른 외부 플러그인 래핑 입력입니다.', { removable: true }),
  ];
  await ctrl.handleBeforeRequest(exoticReq, 'model');
  const log2 = (await ctrl.getLogs())[0];
  assert.equal(
    log2.event,
    'request.baseline_created',
    'v0.4.13: strictScopeGuard=false must bypass scope_correspondence passthrough cleanly'
  );
});

test('v0.4.14: default strictScopeGuard=false never blocks exotic real chats on Turn 1 while lightweight guard still isolates tiny non-chat auxiliary plugin requests', async () => {
  const local = new Map();
  const plugin = new Map();
  let clock = 1_780_000_000_000;
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });

  const chat = {
    id: 'chat-v414',
    message: [
      { role: 'user', data: '첫 번째 입력', chatId: 'u1' },
      { role: 'assistant', data: '첫 번째 답변', chatId: 'a1' },
      { role: 'user', data: '두 번째 입력', chatId: 'u2' },
    ],
  };
  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'char-v414', name: '하은', chats: [chat] }),
    getChatFromIndex: async () => chat,
    getCurrentLorebookEntries: async () => [],
    getLocalPluginStorage: async () => makeMapDriver(local),
    pluginStorage: makeMapDriver(plugin),
  };

  const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => clock });
  // Use pure DEFAULT_SETTINGS (strictScopeGuard defaults to false)
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    tailOptimizationEnabled: false,
    blueprintReuseEnabled: false,
  });
  await ctrl.saveApiKey('sk-or-v1-test-v414', 'openrouter');

  // 1. Exotic real chat with unmarked Depth-1 assistant card + 333-char post-chat assistant card ->
  //    MUST create baseline IMMEDIATELY on Turn 1 (zero passthroughs)!
  const exoticRealChat = [
    sys(STATIC_SYSTEM_PREFIX),
    sys('하은: 루아가 생성한 오프닝입니다.', { removable: true }),
    sys('user: 편집된 첫 번째 입력', { removable: true }),
    sys('assistant: 편집된 첫 번째 답변', { removable: true }),
    bot('[External Memory Plugin]\n현재 입력 래핑: 전혀 다른 형태로 변형된 입력\n장면: 교실\n시간: 저녁'),
    bot('알겠습니다. 서술 지침과 캐릭터 성격을 유지하며 다음 장면을 자연스럽게 이어서 작성하겠습니다. '.repeat(4).trim()),
    user('Post directive card'),
  ];
  await ctrl.handleBeforeRequest(exoticRealChat, 'model');
  const ev1 = (await ctrl.getLogs())[0];
  assert.equal(
    ev1.event,
    'request.baseline_created',
    'v0.4.14: Default settings must immediately create baseline on Turn 1 without strict passthrough'
  );
  const scopeStateBeforeAux = [...local.values()]
    .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
    .find((x) => x && x.scopeKey?.endsWith('chat-v414'));
  assert.ok(scopeStateBeforeAux, 'Baseline ScopeState must exist after Turn 1');

  // 2. Stray 2-message non-chat auxiliary plugin request sent mistakenly under `modelMode === "model"` ->
  //    lightweight guard MUST passthrough with `auxiliary_plugin_request` without touching ScopeState!
  clock += 30_000;
  const auxReq = [
    sys('Translate the following paragraph into natural English. Return only the translation.'),
    user('오늘 날씨가 정말 좋네요.'),
  ];
  const auxOut = await ctrl.handleBeforeRequest(auxReq, 'model');
  assert.deepEqual(auxOut, auxReq, 'v0.4.14: Stray 2-message auxiliary plugin call must pass through untouched');
  const evAux = (await ctrl.getLogs())[0];
  assert.equal(evAux.event, 'request.passthrough');
  assert.equal(evAux.details.reason, 'auxiliary_plugin_request');
  const scopeStateAfterAux = [...local.values()]
    .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
    .find((x) => x && x.scopeKey?.endsWith('chat-v414'));
  assert.deepEqual(
    scopeStateAfterAux,
    scopeStateBeforeAux,
    'v0.4.14: Auxiliary plugin passthrough must leave ScopeState completely untouched'
  );

  // 3. Real short chat (<= 3 messages) that contains active user text OR removable/NewChat marker ->
  //    MUST NEVER be blocked by lightweight guard!
  await ctrl.manualResetCurrentScope();
  clock += 30_000;
  const shortRealChat = [
    sys(STATIC_SYSTEM_PREFIX),
    user('두 번째 입력'),
  ];
  await ctrl.handleBeforeRequest(shortRealChat, 'model');
  const evShort = (await ctrl.getLogs())[0];
  assert.equal(
    evShort.event,
    'request.baseline_created',
    'v0.4.14: Real short chat matching active user text must NEVER be blocked by lightweight guard'
  );
});
