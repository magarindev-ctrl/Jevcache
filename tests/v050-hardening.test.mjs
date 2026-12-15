import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DEFAULT_SETTINGS,
  LOREBOOK_POOL_MSG_NAME,
  utf8ByteLength,
} from '../src/config.js';
import { callJevDecisions } from '../src/jev-client.js';
import {
  extractDynamicLorebooksFromPreChat,
} from '../src/lorebook.js';
import { createJevcacheController, initJevcachePlugin } from '../src/main.js';
import { processRequestTurn } from '../src/rebuilder.js';
import {
  detectRewrittenHistory,
  getTailSlotLockReason,
  hasMultimodal,
  multimodalFingerprint,
  partitionMessages,
  resolveChatScope,
} from '../src/scope.js';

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
    const questions = Array.isArray(body.questions) ? body.questions : [];
    const answers = questions.map((q) => {
      const n = Array.isArray(q.choices) ? q.choices.length : 2;
      const scores = new Array(n).fill(0.02);
      scores[0] = 0.94;
      return { scores };
    });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'typesafe/jev-1.14-20261014',
          answers,
          usage: { prompt_tokens: 100, cost: 0.0001 },
        });
      },
    };
  };
}

const sys = (content, props = {}) => ({ role: 'system', content, ...props });
const usr = (content, props = {}) => ({ role: 'user', content, ...props });
const bot = (content, props = {}) => ({ role: 'assistant', content, ...props });
const NEW_CHAT = sys('[Start a new chat]', { memo: 'NewChat' });

test('A1: sendChatAsSystem with pre-NewChat removable system lorebook, Korean speaker names, Depth-1 assistant card, and trailing memory grows cleanly without duplication or context_window_shifted', async () => {
  const preLore = sys('Fixed world rules. '.repeat(200), { removable: true, memo: 'lorebook' });
  const depthCard = bot('[Memory Context]\n장면: 교실\n시간: 저녁\n상태: 정상\n위치: 창가\n메모: 계속\n진행: 자연스럽게');
  const trailingMem = sys('[External Memory]\n장기기억 요약 블록입니다.');

  const t1 = [
    preLore,
    NEW_CHAT,
    sys('진솔: 첫 번째 입력', { removable: true }),
    sys('하은: 첫 번째 응답', { removable: true }),
    depthCard,
    sys('진솔: 두 번째 입력', { removable: true }),
    trailingMem,
  ];
  const t2 = [
    preLore,
    NEW_CHAT,
    sys('진솔: 첫 번째 입력', { removable: true }),
    sys('하은: 첫 번째 응답', { removable: true }),
    sys('진솔: 두 번째 입력', { removable: true }),
    sys('하은: 두 번째 응답', { removable: true }),
    depthCard,
    sys('진솔: 세 번째 입력', { removable: true }),
    trailingMem,
  ];

  const p1 = partitionMessages(t1, new Set());
  const p2 = partitionMessages(t2, new Set());
  assert.deepEqual(p1.chatIndices, [2, 3, 5]);
  assert.deepEqual(p2.chatIndices, [2, 3, 4, 5, 7]);
  assert.equal(p1.fixedPostCount, 3);
  assert.equal(p2.fixedPostCount, 3);

  const histSame = detectRewrittenHistory(t1, t1, new Set(), { postCountOverride: 3 });
  assert.equal(histSame.prevChatCount, 3);
  assert.equal(histSame.currChatCount, 3);
  assert.equal(histSame.frontTrimmedCount, 0);

  const histGrow = detectRewrittenHistory(t1, t2, new Set(), { postCountOverride: 3 });
  assert.equal(histGrow.prevChatCount, 3);
  assert.equal(histGrow.currChatCount, 5);
  assert.equal(histGrow.frontTrimmedCount, 0);

  const settings = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, dynamicLorebookIsolation: false };
  const r1 = await processRequestTurn({
    scopeKey: 'sys-chat',
    currRawMessages: t1,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 10_000,
  });
  assert.equal(r1.outcome, 'baseline_created');
  assert.equal(r1.nextScopeState.frozenPreChat.length, 2, 'Only preLore and NewChat stay in frozenPreChat');

  const r2 = await processRequestTurn({
    scopeKey: 'sys-chat',
    currRawMessages: t2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 20_000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(
    r2.messages.filter((m) => m.content === depthCard.content).length,
    1,
    'Depth-1 assistant card must appear exactly once (never duplicated!)'
  );
  assert.deepEqual(
    r2.messages.filter((m) => m.role === 'system'),
    r1.messages.filter((m) => m.role === 'system'),
    '#1 leading system prefix must remain 100% byte-identical across turns'
  );

  // Removing Depth-1 card triggers clean depth_layout_changed rebase
  const t3NoCard = [
    preLore,
    NEW_CHAT,
    sys('진솔: 첫 번째 입력', { removable: true }),
    sys('하은: 첫 번째 응답', { removable: true }),
    sys('진솔: 두 번째 입력', { removable: true }),
    sys('하은: 두 번째 응답', { removable: true }),
    sys('진솔: 세 번째 입력', { removable: true }),
    sys('하은: 세 번째 응답', { removable: true }),
    sys('진솔: 네 번째 입력', { removable: true }),
    trailingMem,
  ];
  const r3 = await processRequestTurn({
    scopeKey: 'sys-chat',
    currRawMessages: t3NoCard,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 30_000,
  });
  assert.equal(r3.outcome, 'auto_rebase');
  assert.equal(r3.reason, 'depth_layout_changed');
});

test('A2: Mutable Set rebind mid-request triggers reentrant_own_output_sealed without double-counting, and genuine leading-system growth after rebind triggers hook_order_stabilized', async () => {
  const local = new Map();
  const plugin = new Map();
  const set = new Set();
  const chat = { id: 'c-reent', message: [{ chatId: 'u1', role: 'user', data: '안녕' }] };

  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-reent', name: '하은', chats: [chat] }),
    getChatFromIndex: async () => chat,
    getCurrentLorebookEntries: async () => [],
    async addRisuReplacer(type, fn) {
      if (type === 'beforeRequest') set.add(fn);
    },
    async removeRisuReplacer(type, fn) {
      if (type === 'beforeRequest') set.delete(fn);
    },
  };

  let now = 100_000;
  const ctrl = await initJevcachePlugin({
    api,
    fetchFn: makeMockJevFetch(),
    nowFn: () => now,
    rebindDelayMs: 0,
    secondaryRebindDelayMs: 0,
    postFirstReqDelayMs: 5,
  });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    tailOptimizationEnabled: false,
    dynamicLorebookIsolation: false,
  });
  await ctrl.saveApiKey('sk-or-v1-reent', 'openrouter');

  // Slow sibling plugin runs after initial Jevcache and awaits 25ms while postFirstReqDelayMs=5 rebinds Jevcache to Set tail!
  set.add(async (msgs) => {
    await new Promise((r) => setTimeout(r, 25));
    return [...msgs, sys('[External Memory]\n동적 메모리 추가')];
  });

  const baseReq = [
    sys('Base system prompt.'),
    usr('Static block A. '.repeat(40)),
    usr('Static block B. '.repeat(40)),
    usr('Static block C. '.repeat(40)),
    usr('Static block D. '.repeat(40)),
    usr('Static block E. '.repeat(40)),
    NEW_CHAT,
    usr('안녕', { memo: 'u1', removable: true }),
  ];

  let cur = baseReq;
  for (const fn of set) {
    cur = await fn(cur, 'model');
  }
  const logs = await ctrl.getLogs();
  assert.equal(logs[0].event, 'request.passthrough');
  assert.equal(logs[0].details.reason, 'reentrant_own_output_sealed');
  assert.equal(cur.at(-1).role, 'user', 'Trailing sibling system memory must be sealed to user on re-entry');
  assert.equal((await ctrl.getStats()).totalRequests, 1, 'Re-entrant pass must not double-count totalRequests');

  // Genuine leading-system insertion after rebind triggers one hook_order_stabilized rebase
  now += 40_000;
  chat.message.push({ chatId: 'a1', role: 'char', data: '응!' }, { chatId: 'u2', role: 'user', data: '다음' });
  const reqAfterRebind = [
    sys('Leading plugin block injected before Jevcache.'),
    sys('Base system prompt.'),
    usr('Static block A. '.repeat(40)),
    usr('Static block B. '.repeat(40)),
    usr('Static block C. '.repeat(40)),
    usr('Static block D. '.repeat(40)),
    usr('Static block E. '.repeat(40)),
    NEW_CHAT,
    usr('안녕', { memo: 'u1', removable: true }),
    bot('응!', { memo: 'a1', removable: true }),
    usr('다음', { memo: 'u2', removable: true }),
  ];
  await ctrl.handleBeforeRequest(reqAfterRebind, 'model');
  const logs2 = await ctrl.getLogs();
  assert.equal(logs2[0].event, 'request.auto_rebase');
  assert.equal(logs2[0].details.reason, 'hook_order_stabilized');
});

test('A3: Permission denial, strict debugLogging=false consent on failed PocketRisu writes, and 4 MiB UTF-8 snapshot pruning', async () => {
  assert.equal(utf8ByteLength('한글A😀'), 3 + 3 + 1 + 4);

  const local = new Map();
  const plugin = new Map();
  let failWrite = false;
  const api = {
    pluginStorage: {
      async getItem(k) { return plugin.has(k) ? plugin.get(k) : null; },
      async setItem(k, v) { if (failWrite) return false; plugin.set(k, v); return true; },
      async removeItem(k) { plugin.delete(k); },
    },
    getLocalPluginStorage: async () => makeMapDriver(local),
    requestPluginPermission: async () => false,
    addRisuReplacer: async () => { throw new Error('must not be called after permission denial'); },
  };

  const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0, secondaryRebindDelayMs: 0 });
  assert.equal(ctrl.getHookStatus().registrationState, 'permission_denied');

  // Turn off debugLogging while PocketRisu write fails -> stays opted out in memory & writes zero logs
  await ctrl.clearLogs();
  failWrite = true;
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: false });
  assert.equal(ctrl.getDiagnosticStatus().lastSettingsWriteFailed, true);
  assert.ok(ctrl.getDiagnosticStatus().pluginWriteFailureCount >= 1);
  failWrite = false;
  await ctrl.manualResetCurrentScope();
  assert.deepEqual(await ctrl.getLogs(), [], 'debugLogging=false must suppress all logs even if storage write failed');

  // 4 MiB snapshot budget: first prune beforeLastTurn, then skip if essential payload itself > 4 MiB
  const storageApi = {
    pluginStorage: makeMapDriver(new Map()),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-big', name: 'Big' }),
    getChatFromIndex: async () => ({ id: 'big-chat', message: [{ chatId: 'u1', role: 'user', data: 'go' }] }),
  };
  const ctrlBig = createJevcacheController(storageApi);
  await ctrlBig.saveApiKey('sk-or-v1-big', 'openrouter');
  // 1.5M Hangul chars = 4.5 MiB UTF-8 (> 4 MiB cap)
  const hugeMsg = '한'.repeat(1_500_000);
  await ctrlBig.handleBeforeRequest([sys(hugeMsg), usr('go', { memo: 'u1', removable: true })], 'model');
  assert.equal(ctrlBig.getDiagnosticStatus().scopeSkipped, true);
});

test('A4: Promise.race timeout aborts hanging fetcher, response.text(), and response.json()', async () => {
  for (const hangAt of ['fetch', 'text', 'json']) {
    let aborted = false;
    const hangingFetch = (_url, opts) => {
      opts.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      if (hangAt === 'fetch') return new Promise(() => {});
      if (hangAt === 'text') {
        return Promise.resolve({ ok: true, status: 200, text: () => new Promise(() => {}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) });
    };
    const res = await callJevDecisions({
      apiKey: 'sk-or-v1-timeout',
      model: DEFAULT_SETTINGS.model,
      timeoutMs: 15,
      state: 'state',
      questions: [{ prompt: 'q', choices: ['a', 'b'] }],
      fetchFn: hangingFetch,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'timeout', `hangAt=${hangAt} must fail open with timeout`);
    assert.equal(aborted, true, `hangAt=${hangAt} must abort AbortController`);
  }
});

test('A5: Multimodal middle-byte change triggers multimodal_changed, preChat breakpoint toggle rebases cleanly, rolling chat/post cache_control + #31 assistant card stay locked WITHOUT false rebase, and unconfigured roles stay intact', async () => {
  const b64A = `${'A'.repeat(60)}X${'B'.repeat(60)}`;
  const b64B = `${'A'.repeat(60)}Y${'B'.repeat(60)}`;
  const imgMsgA = usr('describe', { multimodals: [{ type: 'image', base64: b64A }] });
  const imgMsgB = usr('describe', { multimodals: [{ type: 'image', base64: b64B }] });
  assert.equal(hasMultimodal(imgMsgA), true);
  assert.notEqual(multimodalFingerprint(imgMsgA), multimodalFingerprint(imgMsgB));
  assert.ok(multimodalFingerprint(usr([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }])));

  // Assistant card lock (< 800 chars or non-archive) vs 800+ char structured archive
  assert.equal(getTailSlotLockReason(bot('x'.repeat(799))), 'assistant_tail_card');
  assert.equal(getTailSlotLockReason(bot(`<memory>\n${'기억 항목입니다.\n'.repeat(100)}</memory>`)), null);
  assert.equal(getTailSlotLockReason(usr('bp', { cache_control: { type: 'ephemeral' } })), 'cache_breakpoint');

  // Unconfigured first request preserves raw roles
  const uncfg = await processRequestTurn({
    scopeKey: 'uncfg',
    currRawMessages: [sys('sys'), usr('Large static lore. '.repeat(50)), usr('hi', { memo: 'u1', removable: true })],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: '',
  });
  assert.equal(uncfg.messages[1].role, 'user', 'Unconfigured provider must preserve raw user role');

  // Multimodal middle-byte edit in preChat triggers multimodal_changed
  const settings = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, dynamicLorebookIsolation: false };
  const m1 = await processRequestTurn({
    scopeKey: 'mm',
    currRawMessages: [sys('world'), imgMsgA, usr('turn 1', { memo: 'u1', removable: true })],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    settings,
    apiKey: 'sk-or-v1-mm',
    nowMs: 1000,
  });
  const m2 = await processRequestTurn({
    scopeKey: 'mm',
    currRawMessages: [sys('world'), imgMsgB, usr('turn 1', { memo: 'u1', removable: true }), bot('ok', { memo: 'a1', removable: true }), usr('turn 2', { memo: 'u2', removable: true })],
    prevScopeState: m1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings,
    apiKey: 'sk-or-v1-mm',
    nowMs: 2000,
  });
  assert.equal(m2.outcome, 'auto_rebase');
  assert.equal(m2.reason, 'multimodal_changed');
  assert.equal(m2.messages[1].multimodals[0].base64, b64B);

  // Rolling RisuAI cache_control in growing chat + #31 unmarked assistant card MUST NOT cause auto_rebase!
  const card333 = bot('알겠습니다. 지침을 준수하여 다음 장면을 자연스럽게 이어 쓰겠습니다. '.repeat(8).trim(), {
    cache_control: { type: 'ephemeral' },
  });
  const bp1 = await processRequestTurn({
    scopeKey: 'bp-roll',
    currRawMessages: [
      sys('Static rules. '.repeat(40)),
      NEW_CHAT,
      usr('first', { memo: 'u1', removable: true, cachePoint: true }),
      card333,
      usr('post directive'),
    ],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    settings,
    apiKey: 'sk-or-v1-bp',
    nowMs: 1000,
  });
  assert.equal(bp1.outcome, 'baseline_created');

  // Turn 2: cachePoint rolls off u1 onto u2, #31 card333 shifts with post -> MUST be fast_path (NOT auto_rebase / past_chat_rewritten)!
  const bp2 = await processRequestTurn({
    scopeKey: 'bp-roll',
    currRawMessages: [
      sys('Static rules. '.repeat(40)),
      NEW_CHAT,
      usr('first', { memo: 'u1', removable: true }),
      bot('reply', { memo: 'a1', removable: true }),
      usr('second', { memo: 'u2', removable: true, cachePoint: true }),
      card333,
      usr('post directive'),
    ],
    prevScopeState: bp1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings,
    apiKey: 'sk-or-v1-bp',
    nowMs: 2000,
  });
  assert.equal(bp2.outcome, 'fast_path', 'Rolling cachePoint in growing chat must stay fast_path (never rebase!)');
  assert.equal(bp2.prefixPreserved, true);
  assert.ok(bp2.messages.some((m) => m.cachePoint === true && m.content === 'second'));
  assert.ok(bp2.messages.some((m) => m.role === 'assistant' && m.cache_control?.type === 'ephemeral'));

  // Toggling cache_control inside preChat DOES trigger cache_breakpoint_changed
  const bp3 = await processRequestTurn({
    scopeKey: 'bp-roll',
    currRawMessages: [
      sys('Static rules. '.repeat(40), { cache_control: { type: 'ephemeral' } }),
      NEW_CHAT,
      usr('first', { memo: 'u1', removable: true }),
      bot('reply', { memo: 'a1', removable: true }),
      usr('second', { memo: 'u2', removable: true, cachePoint: true }),
      card333,
      usr('post directive'),
    ],
    prevScopeState: bp2.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings,
    apiKey: 'sk-or-v1-bp',
    nowMs: 3000,
  });
  assert.equal(bp3.outcome, 'auto_rebase');
  assert.equal(bp3.reason, 'cache_breakpoint_changed');
  assert.deepEqual(bp3.messages[0].cache_control, { type: 'ephemeral' });
});

test('A6: Lightweight auxiliary guard isolates stray 2-message non-chat plugin calls under modelMode=model while never blocking real short chats', async () => {
  const local = new Map();
  const plugin = new Map();
  const chat = {
    id: 'chat-aux',
    message: [
      { chatId: 'u1', role: 'user', data: '안녕 하은아' },
      { chatId: 'a1', role: 'char', data: '응, 오늘 기분 좋아!' },
      { chatId: 'u2', role: 'user', data: '같이 산책할까?' },
    ],
  };
  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-aux', name: '하은', chats: [chat] }),
    getChatFromIndex: async () => chat,
    getCurrentLorebookEntries: async () => [],
  };

  const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 50_000 });
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, dynamicLorebookIsolation: false });
  await ctrl.saveApiKey('sk-or-v1-aux', 'openrouter');

  // 1. Stray 2-message translation request -> passthrough without creating baseline
  const stray = [sys('Translate the following into English.'), usr('완전히 무관한 번역 대상 문장')];
  const outStray = await ctrl.handleBeforeRequest(stray, 'model');
  assert.deepEqual(outStray, stray);
  assert.equal((await ctrl.getLogs())[0].event, 'request.passthrough');
  assert.equal((await ctrl.getLogs())[0].details.reason, 'auxiliary_plugin_request');
  assert.equal(await ctrl.getCurrentScopeSummary(), null);

  // 2. Positive real-chat fixtures MUST bypass auxiliary guard
  const positiveFixtures = [
    [sys('World'), usr('Wrapper: 같이 산책할까?')],
    [sys('World'), bot('응, 오늘 기분 좋아!')],
    [sys('World'), NEW_CHAT, usr('짧은 입력')],
    [sys('World'), sys('진솔: 변형된 입력', { removable: true })],
    [sys('World'), usr('변형됨', { memo: 'u2' })],
  ];
  for (const fixture of positiveFixtures) {
    await ctrl.manualResetCurrentScope();
    await ctrl.handleBeforeRequest(fixture, 'model');
    assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created');
  }
});

test('B1-B5: 3-tier dynamic lorebook integration with globalLore/localLore supplement, silent CBS, sendChatAsSystem, hoisting, pool promotion, and replay safety', async () => {
  const text = 'The northern station opens at dawn and closes at sunset.';
  const card = { id: 'station', content: `{{// note}}\n{{setvar::seen::1}}\n${text}` };
  const localLore = { id: 'lake', content: 'Lake district ferry timetable and customs.' };
  const lore = sys(text, { removable: true, memo: 'lorebook' });
  const settings = { ...DEFAULT_SETTINGS, useLorebookHints: false, tailOptimizationEnabled: false };

  // B1: Global and local lore supplement absent, empty, and partial API catalogs
  for (const primary of [undefined, [], [card]]) {
    const scope = await resolveChatScope(
      {
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getCharacter: async () => ({ chaId: 'c', globalLore: [card] }),
        getChatFromIndex: async () => ({ id: 'j', localLore: [localLore], message: [] }),
        getCurrentLorebookEntries: primary && (async () => primary),
      },
      [],
      settings
    );
    assert.equal(scope.lorebookCatalogLoaded, true);
    assert.deepEqual(scope.lorebookEntries, [card, localLore]);
    assert.deepEqual(scope.lorebookHints, []);
  }

  // B2: Removable system lore before either marker never extracts identical post-marker chat
  for (const boundary of [sys('[Start a new chat]'), sys('Chat begins', { memo: 'NewChat' })]) {
    const turns = [sys(text, { removable: true }), sys(`하은:\n${text}`, { removable: true })];
    const x = extractDynamicLorebooksFromPreChat([lore, boundary, ...turns], [card]);
    assert.equal(x.patternACount, 1);
    assert.equal(x.patternBCount, 0);
    assert.deepEqual(x.strippedMessages, [boundary, ...turns]);
  }

  // B3: All-system sendChatAsSystem chat with OOC pair + hoisting preserves #1 system across lorebook activation, shift, and removal
  {
    const base = sys('Fixed world rules');
    const notes = usr('Static facts. '.repeat(40));
    const history = [];
    let prev;
    let expected;
    for (const [i, pre] of [
      [base, notes],
      [lore, base, notes],
      [base, notes, lore],
      [base, notes],
    ].entries()) {
      if (i) history.push(sys(`하은: reply ${i}`, { removable: true }));
      history.push(sys(`진솔: request ${i}`, { removable: true }));
      const result = await processRequestTurn({
        currRawMessages: [
          ...pre,
          usr('OOC', { name: 'example_user' }),
          bot('OK', { name: 'example_assistant' }),
          sys('Hoist me'),
          NEW_CHAT,
          ...history,
        ],
        prevScopeState: prev,
        scopeKey: 'test-b3',
        chatMessageIds: new Set(),
        settings,
        apiKey: 'sk-or-v1-test',
        lorebookEntries: [card],
        evaluateJevFn: async () => assert.fail('Unexpected Jev call for dynamic lorebook churn'),
      });
      const systemBytes = Buffer.from(JSON.stringify(result.messages.filter((m) => m.role === 'system')));
      assert.equal(result.messages[2].content, 'Hoist me');
      expected ??= systemBytes;
      assert.deepEqual(systemBytes, expected);
      assert.equal(result.outcome, i ? 'fast_path' : 'baseline_created');
      assert.equal(
        result.messages.filter((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME).length,
        Number(pre.includes(lore))
      );
      assert.equal(result.messages.some((m) => m.name === LOREBOOK_POOL_MSG_NAME), false);
      prev = result.nextScopeState;
    }
  }

  // B4: Pool promotion + simultaneous status edit preserves all system bytes with exactly 1 Jev call
  {
    const body = 'Railway service changes in winter. '.repeat(75).trim();
    const entries = [{ id: 'train', content: body }, card];
    const history = [];
    let previous;
    let system;
    let calls = 0;
    for (let i = 0; i < 4; i++) {
      if (i) history.push(sys(`하은: response ${i}`, { removable: true }));
      history.push(sys(`진솔: next ${i}`, { removable: true }));
      const status = sys(`${'World. '.repeat(250)}\nHP: ${i < 2 ? '90' : '80'}`);
      const pre = i === 0 ? [lore, status, sys(body)] : i === 1 ? [sys(body), status, lore] : [status];
      const r = await processRequestTurn({
        scopeKey: 'pool-b4',
        currRawMessages: [...pre, NEW_CHAT, ...history],
        prevScopeState: previous,
        chatMessageIds: new Set(),
        settings,
        apiKey: 'sk-or-v1-test',
        lorebookEntries: entries,
        evaluateJevFn: async ({ hunks }) => {
          calls += 1;
          assert.equal(hunks.length, 1);
          assert.doesNotMatch(JSON.stringify(hunks), /Railway|northern station|next 2|response 2/);
          return {
            ok: true,
            callCount: 1,
            decisions: hunks.map((h) => ({
              hunkId: h.id,
              action: 'relocate_to_tail',
              actionConfidence: 0.99,
              boundaryLevel: h.candidates[0].level,
              boundaryConfidence: 0.99,
              sourceCategory: 'status_tracker',
              contradictionProb: 0.01,
              priorityScore: 2,
            })),
          };
        },
      });
      const bytes = Buffer.from(JSON.stringify(r.messages.filter((m) => m.role === 'system')));
      system ??= bytes;
      assert.deepEqual(bytes, system);
      assert.equal(r.messages.filter((m) => m.name === LOREBOOK_POOL_MSG_NAME).length, Number(i > 0));
      const active = r.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
      if (i === 1) assert.match(active.content, /active_lorebook_ref id="LP-1"/);
      if (i > 1) assert.equal(active, undefined);
      previous = r.nextScopeState;
    }
    assert.equal(calls, 1);
  }

  // B5: Same user with changed lorebook activation cannot replay stale Tier 3
  {
    const userMsg = usr('Request', { memo: 'u', removable: true });
    let prev;
    for (const on of [true, false, true]) {
      const raw = [sys('World'), ...(on ? [lore] : []), NEW_CHAT, userMsg];
      const req = {
        scopeKey: 'replay-b5',
        currRawMessages: raw,
        prevScopeState: prev,
        settings,
        apiKey: 'sk-or-v1-test',
        lorebookEntries: [card],
        chatMessageIds: new Set(['u']),
      };
      const r = await processRequestTurn(req);
      assert.notEqual(r.outcome, 'fast_path_replay');
      assert.equal(r.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), on);
      const retry = await processRequestTurn({ ...req, prevScopeState: r.nextScopeState });
      assert.equal(retry.outcome, 'fast_path_replay');
      assert.deepEqual(retry.messages, r.messages);
      assert.deepEqual(retry.nextScopeState.lorebookPool, r.nextScopeState.lorebookPool);
      prev = retry.nextScopeState;
    }
  }
});

test('R1-R3 (Astra review fixes): rolling cache_control never accumulates across 5 turns, Depth-1 Continue preserves baseline & lorebook pool, and cachePoint preChat lorebook is excluded from isolation', async () => {
  const loreEntry = {
    id: 'elf',
    comment: 'elves',
    key: 'elf',
    content: 'Long history of elves in the ancient forest. '.repeat(80).trim(),
  };
  const settings = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false };

  // R1: 5 consecutive turns with 1 rolling cache_control per turn -> output ALWAYS keeps exactly 1 cache_control (both with and without lorebook isolation)
  for (const loreEntries of [[], [loreEntry]]) {
    let prev = null;
    const chat = [];
    for (let i = 1; i <= 5; i++) {
      if (i > 1) chat.push(bot(`answer ${i}`, { memo: `a${i}`, removable: true }));
      chat.push(usr(`question ${i}`, { memo: `u${i}`, removable: true }));
      const hist = chat.map((m) => ({ ...m }));
      hist.at(-1).cache_control = { type: 'ephemeral' };
      const raw = [
        sys('instructions'),
        ...(loreEntries.length ? [sys(loreEntry.content, { memo: 'lorebook' })] : []),
        NEW_CHAT,
        ...hist,
      ];
      const r = await processRequestTurn({
        scopeKey: `r1-${loreEntries.length}`,
        settings,
        apiKey: 'sk-or-v1-r1',
        currRawMessages: raw,
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        prevScopeState: prev,
        lorebookEntries: loreEntries,
        nowMs: i * 10_000,
      });
      const ccMsgs = r.messages.filter((m) => Boolean(m.cache_control));
      assert.equal(ccMsgs.length, 1, `Turn ${i} (lore=${loreEntries.length}) must retain exactly 1 rolling cache_control`);
      assert.equal(ccMsgs[0].memo, `u${i}`);
      if (i > 1) assert.equal(r.outcome, 'fast_path');
      prev = r.nextScopeState;
    }
  }

  // R2: Depth-1 assistant card + sendChatAsSystem + active lorebook pool -> Continue MUST NOT trigger auto_rebase: depth_layout_changed!
  {
    const card = bot('Please follow the writing guidelines carefully.');
    let prev = null;
    const chat = [];
    for (let i = 1; i <= 2; i++) {
      if (i > 1) chat.push(sys(`하은: answer ${i}`, { memo: `a${i}`, removable: true }));
      chat.push(sys(`진솔: question ${i}`, { memo: `u${i}`, removable: true }));
      const hist = chat.map((m) => ({ ...m }));
      hist.splice(-1, 0, card);
      const raw = [sys('instructions'), sys(loreEntry.content, { memo: 'lorebook' }), NEW_CHAT, ...hist];
      const r = await processRequestTurn({
        scopeKey: 'r2-cont',
        settings,
        apiKey: 'sk-or-v1-r2',
        currRawMessages: raw,
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        prevScopeState: prev,
        lorebookEntries: [loreEntry],
        nowMs: i * 10_000,
      });
      prev = r.nextScopeState;
    }
    const poolBeforeCont = prev.lorebookPool;
    assert.ok(poolBeforeCont && poolBeforeCont.totalPoolEntries >= 1, 'Lorebook pool must be populated by Turn 2');
    const contHist = [...chat.map((m) => ({ ...m })), usr('[Continue the last response]')];
    const contRaw = [sys('instructions'), sys(loreEntry.content, { memo: 'lorebook' }), NEW_CHAT, ...contHist];
    const rCont = await processRequestTurn({
      scopeKey: 'r2-cont',
      settings,
      apiKey: 'sk-or-v1-r2',
      currRawMessages: contRaw,
      chatMessageIds: new Set(chat.map((m) => m.memo)),
      prevScopeState: prev,
      lorebookEntries: [loreEntry],
      nowMs: 30_000,
    });
    assert.equal(rCont.outcome, 'continue_transient', 'Depth-1 Continue must NEVER trigger depth_layout_changed auto_rebase');
    assert.equal(rCont.nextScopeState, prev, 'Continue must leave prevScopeState and lorebookPool completely intact');
  }

  // R3: Standalone preChat lorebook carrying explicit cachePoint: true stays excluded from isolation & retains breakpoint
  {
    const markedLore = sys(loreEntry.content, { memo: 'lorebook', cachePoint: true });
    const raw1 = [sys('instructions'), markedLore, NEW_CHAT, usr('hello', { memo: 'u1', removable: true })];
    const r1 = await processRequestTurn({
      scopeKey: 'r3-bp-lore',
      settings,
      apiKey: 'sk-or-v1-r3',
      currRawMessages: raw1,
      chatMessageIds: new Set(['u1']),
      prevScopeState: null,
      lorebookEntries: [loreEntry],
      nowMs: 10_000,
    });
    assert.equal(r1.diag.lorebookPatternA, 0, 'Explicit cachePoint preChat lorebook must not be isolated');
    assert.ok(
      r1.messages.some((m) => m.cachePoint === true && m.content === loreEntry.content),
      'Explicit cachePoint preChat lorebook must retain its breakpoint in output'
    );
    // Toggling cachePoint off on the next turn is detected cleanly as cache_breakpoint_changed
    const raw2 = [
      sys('instructions'),
      sys(loreEntry.content, { memo: 'lorebook' }),
      NEW_CHAT,
      usr('hello', { memo: 'u1', removable: true }),
      bot('hi', { memo: 'a1', removable: true }),
      usr('next', { memo: 'u2', removable: true }),
    ];
    const r2 = await processRequestTurn({
      scopeKey: 'r3-bp-lore',
      settings,
      apiKey: 'sk-or-v1-r3',
      currRawMessages: raw2,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      prevScopeState: r1.nextScopeState,
      lorebookEntries: [loreEntry],
      nowMs: 20_000,
    });
    assert.equal(r2.outcome, 'auto_rebase');
    assert.equal(r2.reason, 'cache_breakpoint_changed');
  }
});
