import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DEFAULT_SETTINGS,
  LOREBOOK_POOL_MSG_NAME,
  RECOMMENDED_300K_SETTINGS,
  normalizeSettings,
  hashText,
  utf8ByteLength,
} from '../src/config.js';
import { extractPrefixDiff } from '../src/diff.js';
import {
  callJevDecisions,
  evaluateTailLayoutWithJev,
  interpretTailLayoutDecision,
} from '../src/jev-client.js';
import {
  extractDynamicLorebooksFromPreChat,
} from '../src/lorebook.js';
import { createJevcacheController, initJevcachePlugin } from '../src/main.js';
import { evaluatePostJevEpochReset, processRequestTurn } from '../src/rebuilder.js';
import {
  analyzeShiftedTailSlots,
  analyzeSingleTurnTailSlots,
  CONTINUE_SENTINEL,
  detectReroll,
  findActiveTurn,
  detectRewrittenHistory,
  freezeHeavyKeptTailSlots,
  getTailSlotLockReason,
  hasMultimodal,
  matchTailSlotsInPostMessages,
  multimodalFingerprint,
  partitionMessages,
  partitionPostMessagesByTailPlan,
  projectHistory,
  extractTailSlotSignature,
  historyTokens,
  resolveChurnKeeps,
  tailChurnKey,
  resolveChatScope,
  validateTailPlan,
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
  const saved = [...local.values()].find((s) => s?.ledger);
  assert.equal(saved.baselineHookOrder, 'initial');
  assert.equal(saved.baselineRawLeadSys, 1);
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

test('v0.6.7: hook baseline survives a transient missing system, replay and legacy state', async (t) => {
  const local = new Map();
  const state = () => [...local.values()].find((s) => s?.ledger);
  const chat = [usr('start', { memo: 'u1' })];
  let order = 'tail_rebound_2';
  const ctrl = createJevcacheController(
    { getLocalPluginStorage: async () => makeMapDriver(local) },
    { getHookOrder: () => order, fetchFn: makeMockJevFetch(), nowFn: () => chat.length * 150_000 }
  );
  t.after(() => ctrl.disposeTelemetry());
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    tailOptimizationEnabled: false,
    insertPosition: 'append_last_user',
  });
  await ctrl.saveApiKey('sk-or-v1-test');
  const rules = Array.from({ length: 15 }, (_, i) => sys('Rule ' + i));
  const send = async (lead) => {
    await ctrl.handleBeforeRequest([...lead, ...chat], 'model');
    return (await ctrl.getLogs())[0];
  };

  await send(rules);
  assert.equal(state().baselineRawLeadSys, 15);
  delete state().baselineRawLeadSys;
  order = 'tail_rebound_3';
  chat.push(bot('reply', { memo: 'a1' }), usr('next', { memo: 'u2' }));
  const dip = await send(rules.filter((_, i) => i !== 11));
  assert.equal(dip.event, 'request.frozen_noise_ignored');
  assert.equal(state().baselineHookOrder, order);
  assert.equal(state().baselineRawLeadSys, 15);
  assert.equal(state().lastRawLeadSys, 14);

  chat.push(bot('reply2', { memo: 'a2' }), usr('again', { removable: true }));
  const restored = await send(rules);
  assert.equal(restored.event, 'request.relocated');
  assert.equal(restored.details.diag.chatTailShape.at(-1)[3], 'active');
  assert.equal(state().lastRawLeadSys, 15);
  const saved = state();
  await send(rules);
  assert.equal(state(), saved, 'recent replay must skip saving');

  order = 'tail_rebound_4';
  assert.equal((await send(rules)).event, 'request.fast_path_replay');
  assert.equal(state().baselineHookOrder, 'tail_rebound_3');
  assert.equal(state().baselineRawLeadSys, 15);
  delete state().baselineRawLeadSys;
  delete state().lastRawLeadSys;
  assert.equal((await send([sys('new'), ...rules])).details.reason, 'hook_order_stabilized');
  assert.equal(state().baselineHookOrder, order);
  assert.equal(state().baselineRawLeadSys, 16);

  await ctrl.saveApiKey('');
  order = 'tail_rebound_5';
  assert.equal((await send(rules)).event, 'request.fail_open');
  assert.equal(state().baselineHookOrder, order);
  assert.equal(state().baselineRawLeadSys, 15);
});

test('v0.6.7: chatTailShape distinguishes large cards from memo, anonymous and rescued turns', async () => {
  const lead = Array.from({ length: 30 }, (_, i) => sys('Rule ' + i));
  const history = Array.from({ length: 8 }, (_, i) => bot('chapter ' + i, { memo: 'a' + i }));
  const ids = new Set([...history.map((m) => m.memo), 'private-id']);
  const large = 'x'.repeat(34200);
  for (const mode of ['memo', 'anon', 'rescued']) {
    const active = usr(mode === 'memo' ? 'next' : large, { name: 'private-name' });
    if (mode === 'memo') active.memo = 'private-id';
    if (mode === 'anon') active.removable = true;
    const raw = [
      ...lead,
      ...history,
      usr('delta', { name: '__jevcache_delta__' }),
      sys('x'.repeat(78)),
      bot(mode === 'memo' ? large : 'card'),
      active,
      sys('post'),
    ];
    const result = await processRequestTurn({
      scopeKey: 'tail-shape',
      currRawMessages: raw,
      chatMessageIds: ids,
      chatMeta:
        mode === 'rescued'
          ? { lastActiveUserData: active.content, lastActiveUserChatId: 'private-id' }
          : null,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false },
      apiKey: 'sk-or-v1-test',
    });
    assert.deepEqual(
      result.diag.chatTailShape,
      [
        [35, 'a', 3, 'chat'],
        [36, 'a', 3, 'chat'],
        [37, 'a', 3, 'chat'],
        [38, 'a', 3, 'chat'],
        [39, 'u', 2, 'synth'],
        [40, 'u', 21, 'non_chat'],
        [41, 'a', mode === 'memo' ? 9000 : 2, 'non_chat'],
        [42, 'u', mode === 'memo' ? 2 : 9000, 'active'],
      ],
      mode
    );
  }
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

  // Toggling cache_control inside an unchanged preChat block syncs in-place WITHOUT destructive auto_rebase!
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
  assert.equal(bp3.prefixPreserved, true, 'Toggling cache_control on an unchanged preChat block must sync in-place without rebasing');
  assert.deepEqual(bp3.messages[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(bp3.nextScopeState.frozenPreChat[0].cache_control, { type: 'ephemeral' });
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

test('v0.5.1: markerless sendChatAsSystem (no NewChat) separates preChat vs chat cleanly, survives transient tail cards (s:4132 disappearing) without depth_layout_changed/cache_breakpoint_changed, and runs tail_layout on early resets', async () => {
  const turn = (content, props = {}) => sys(content, { removable: true, ...props });
  const loreText = 'The northern station opens at dawn and closes at sunset.';
  const loreEntry = { id: 'station', content: loreText };
  const preLoreUnmarked = turn(loreText);
  const preRules = sys('Fixed world rules. '.repeat(30));
  const preLoreMarked = sys(loreText, { removable: true, memo: 'lorebook' });
  const pre = [preLoreUnmarked, preRules, preLoreMarked];

  // Exact markerless live shape: NO NewChat marker, inline system card inside history, Depth-1 assistant card + rolling cache_control + transient trailing card!
  const history = [turn('진솔: one'), turn('하은: two'), sys('inline note'), turn(`하은: ${loreText}`)];
  const depthCard = bot('depth card');
  const memCard = sys('[External Memory]\n기억 내용입니다.');
  const transientCard = sys('[Transient Tail Card]\n일시적 후미 카드');

  const raw1 = [
    ...pre,
    ...history,
    depthCard,
    memCard,
    usr('진솔: three', { removable: true, cache_control: { type: 'ephemeral' } }),
    transientCard,
  ];
  const raw2 = [
    ...pre,
    ...history,
    turn('진솔: three'),
    turn('하은: four'),
    depthCard,
    memCard,
    usr('진솔: five', { removable: true, cache_control: { type: 'ephemeral' } }),
  ];

  // 1. Markerless partition separates preChat (0..2) from chat turns cleanly
  const p1 = partitionMessages(raw1, new Set());
  const p2 = partitionMessages(raw2, new Set());
  assert.deepEqual(p1.chatIndices, [3, 4, 6, 9]);
  assert.deepEqual(p2.chatIndices, [3, 4, 6, 7, 8, 11]);
  assert.equal(p1.fixedPostCount, 4); // depthCard + memCard + activeUser + transientCard
  assert.equal(p2.fixedPostCount, 3); // depthCard + memCard + activeUser (transientCard disappeared!)

  // 2. Lorebook extraction strips ONLY preChat lorebooks (2), NEVER touching post-chatStart dialogue quoting identical lore text
  const ext1 = extractDynamicLorebooksFromPreChat(raw1, [loreEntry]);
  assert.equal(ext1.patternACount, 2);
  assert.equal(ext1.strippedMessages.length, raw1.length - 2);
  assert.ok(ext1.strippedMessages.some((m) => m.content === `하은: ${loreText}`));

  // 3. Turn 1 -> Turn 2 with transient trailing card disappearing + rolling cache_control MUST stay fast_path (ZERO auto_rebase!)
  const settings = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false };
  const r1 = await processRequestTurn({
    scopeKey: 'markerless-v051',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-v051',
    lorebookEntries: [loreEntry],
    nowMs: 10_000,
  });
  assert.equal(r1.outcome, 'baseline_created');
  assert.equal(r1.diag.preChatCount, 1, 'Only non-lorebook preRules stays in frozenPreChat (NOT 44 chat turns!)');
  assert.equal(r1.diag.lbDynamicCatalog, 1);

  const r2 = await processRequestTurn({
    scopeKey: 'markerless-v051',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-v051',
    lorebookEntries: [loreEntry],
    nowMs: 20_000,
  });
  assert.equal(r2.outcome, 'fast_path', `Transient tail card disappearing must stay fast_path (got ${r2.outcome}:${r2.reason})`);
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.messages.filter((m) => m.cache_control).length, 1, 'Rolling cache_control stays strictly at 1');
  assert.equal(r2.messages.filter((m) => m.content === depthCard.content).length, 1, 'Depth-1 card never duplicates');
  assert.deepEqual(
    r2.messages.filter((m) => m.role === 'system'),
    r1.messages.filter((m) => m.role === 'system'),
    '#1 system stays 100% byte-identical'
  );

  // 4. Early reset (e.g. depth_layout_changed when Depth-1 card is genuinely removed) runs applyBaselineTailLayoutIfHeavy immediately!
  const heavyMem = sys('memory entry '.repeat(1500));
  const evalTail = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'freeze_base_and_diff',
      actionConfidence: 0.95,
      recencyProb: 0.2,
    })),
    stages: [{ stage: 'tail_layout', ok: true, calls: 1 }],
  });
  const baseWithDepth = [
    sys('Static rules. '.repeat(20)),
    turn('진솔: one'),
    turn('하은: two'),
    bot('depth card'),
    usr('진솔: three', { removable: true }),
    heavyMem,
  ];
  const noDepth = [
    sys('Static rules. '.repeat(20)),
    turn('진솔: one'),
    turn('하은: two'),
    turn('진솔: three'),
    turn('하은: four'),
    usr('진솔: five', { removable: true }),
    heavyMem,
  ];
  const h1 = await processRequestTurn({
    scopeKey: 'heavy-early-v051',
    currRawMessages: baseWithDepth,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v051',
    evaluateTailLayoutFn: evalTail,
    nowMs: 10_000,
  });
  assert.equal(h1.diag.frozenMemorySlots, 1);

  const h2 = await processRequestTurn({
    scopeKey: 'heavy-early-v051',
    currRawMessages: noDepth,
    prevScopeState: h1.nextScopeState,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v051',
    evaluateTailLayoutFn: evalTail,
    nowMs: 20_000,
  });
  assert.equal(h2.outcome, 'auto_rebase');
  assert.equal(h2.reason, 'depth_layout_changed');
  assert.equal(h2.diag.frozenMemorySlots, 1, 'Early rebase carries validated tailPlan cleanly with 0 extra Jev calls');
  assert.equal(h2.diag.jevCallsUsed, 0);

  // 5. Early reset WITHOUT an existing tailPlan (e.g. toggling tailOptimizationEnabled off -> on) runs applyBaselineTailLayoutIfHeavy immediately!
  const h3a = await processRequestTurn({
    scopeKey: 'heavy-toggle-v051',
    currRawMessages: noDepth,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, tailOptimizationEnabled: false },
    apiKey: 'sk-or-v1-v051',
    evaluateTailLayoutFn: evalTail,
    nowMs: 10_000,
  });
  assert.equal(h3a.diag.frozenMemorySlots, 0);

  const h3b = await processRequestTurn({
    scopeKey: 'heavy-toggle-v051',
    currRawMessages: noDepth,
    prevScopeState: h3a.nextScopeState,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, tailOptimizationEnabled: true },
    apiKey: 'sk-or-v1-v051',
    evaluateTailLayoutFn: evalTail,
    nowMs: 20_000,
  });
  assert.equal(h3b.outcome, 'auto_rebase');
  assert.equal(h3b.reason, 'tail_optimization_toggled');
  assert.equal(h3b.diag.frozenMemorySlots, 1, 'Early rebase without prior tailPlan must freeze heavy memory immediately via tail_layout');
  assert.equal(h3b.diag.jevCallsUsed, 1);
  assert.deepEqual(h3b.diag.jevStages, ['tail_layout']);
});

test('v0.5.2: large character lorebooks (>24 CBS anchors, <user>/<char>, multiline {{#if}}/{{#when}}/{{:else}}, blank-line drift, conditional decorators) isolate via Pattern A', async () => {
  const longCard = [
    '### Hibiki Amane (히비키 아마네) / Celesphonia (셀레스포니아)',
    '',
    '#### Essence',
    ...Array.from(
      { length: 34 },
      (_, i) =>
        `- Trait ${i}: respects {{user}} and guards <char> while <user> trusts {{char}} in combat.`
    ),
    'End of character profile.',
  ].join('\n');

  const render = (tpl) =>
    tpl
      .replace(/\{\{user\}\}|<user>/gi, '진솔')
      .replace(/\{\{char\}\}|<char>/gi, '하은')
      .replace(/\n+/g, '\n  ');

  // 1. >24 CBS anchors + <user>/<char> + blank-line & trailing-space drift + @@activate_only_after on alwaysActive
  const diag = {};
  const renderedLong = render(longCard);
  const extLong = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', content: 'Core world rules. '.repeat(20) },
      { role: 'system', removable: true, memo: 'lorebook', content: renderedLong },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [
      { id: 'static-1', comment: 'Always On', alwaysActive: true, content: 'Static world lorebook entry text.' },
      { id: 'unsafe-1', comment: 'Pure CBS', alwaysActive: false, content: '{{getvar::opaque_status_blob}}' },
      {
        id: 'amane-1',
        comment: 'Hibiki Amane',
        alwaysActive: true,
        content: `@@activate_only_after 2\n${longCard}`,
      },
    ],
    { chatMessageIds: new Set(['u1']), diag }
  );
  assert.equal(extLong.patternACount, 1, 'Large >24-anchor character lorebook must isolate via Pattern A');
  assert.equal(extLong.patternBCount, 0);
  assert.equal(extLong.extractedEntries[0].poolEligible, true, '<user>/<char>/{{user}}/{{char}} only stays poolEligible');
  assert.deepEqual(diag, { lbAlwaysActive: 1, lbCbsUnsafe: 1 });

  // 2. Leading {{#when}} + trailing {{#if}}...{{:else}}...{{/if}} + full {{#if_pure}} wrapper
  const leadCond = '{{#when::flag}}\nIntro notes for {{char}} and allies.\n{{/when}}\n';
  const trailCond =
    '\n{{#if {{greater::affection::50}}}}\nHigh affection secret about {{user}}.\n{{:else}}\nCautious stance toward {{user}}.\n{{/if}}';
  const condEntry = { id: 'amane-cond', comment: 'Amane Cond', alwaysActive: false, content: leadCond + longCard + trailCond };
  const wrapperEntry = {
    id: 'amane-wrap',
    comment: 'Amane Wrap',
    alwaysActive: false,
    content: `{{#if_pure true}}\n${longCard}\n{{/if}}`,
  };

  for (const leadOut of ['', 'Intro notes for 하은 and allies.\n']) {
    for (const trailOut of [
      '\nHigh affection secret about 진솔.',
      '\nCautious stance toward 진솔.',
    ]) {
      const rendered = render(leadOut + longCard + trailOut);
      const ext = extractDynamicLorebooksFromPreChat(
        [
          { role: 'system', removable: true, memo: 'lorebook', content: rendered },
          { role: 'user', memo: 'u1', removable: true, content: 'hi' },
        ],
        [condEntry],
        { chatMessageIds: new Set(['u1']) }
      );
      assert.equal(ext.patternACount, 1, `Conditional edge combination must match Pattern A`);
    }
  }

  // Unrelated trailing system instruction must STILL be rejected on Pattern A
  const poisoned = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', removable: true, memo: 'lorebook', content: `${render(longCard)}\nReply in Korean only.` },
      { role: 'user', memo: 'u1', removable: true, content: 'hi' },
    ],
    [condEntry, wrapperEntry],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(poisoned.patternACount, 0, 'Unrelated trailing instructions must never match Pattern A');
  assert.equal(poisoned.patternBCount, 0, 'Standalone-only wrapper entry must stay excluded from Pattern B');

  // Whole-card {{#if_pure}} wrapper matches Pattern A cleanly (also without memo when followed by static preChat card)
  const extWrap = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', removable: true, content: render(longCard) },
      { role: 'system', content: '<character_persona_and_initiative>\nStatic directives.\n</character_persona_and_initiative>' },
      { role: 'user', memo: 'u1', removable: true, content: 'hi' },
    ],
    [wrapperEntry],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(extWrap.patternACount, 1);

  // 3. Stale v0.5.1 baseline (lorebookIsolationVersion: 1) cleanly upgrades once on v0.5.2
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const coreSys = { role: 'system', content: 'Core world rules. '.repeat(30) };
  const turn1 = await processRequestTurn({
    scopeKey: 'v052-upgrade',
    currRawMessages: [
      coreSys,
      { role: 'system', removable: true, memo: 'lorebook', content: renderedLong },
      { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    lorebookEntries: [{ id: 'amane-1', comment: 'Hibiki Amane', alwaysActive: false, content: longCard }],
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-v052',
    nowMs: 10_000,
  });
  assert.equal(turn1.diag.lorebookPatternA, 1);
  assert.equal(turn1.diag.lbAlwaysActive, 0);
  assert.equal(turn1.diag.lbCbsUnsafe, 0);

  const simulatedV051Prev = { ...turn1.nextScopeState, lorebookIsolationVersion: 1 };
  const turn2 = await processRequestTurn({
    scopeKey: 'v052-upgrade',
    currRawMessages: [
      coreSys,
      { role: 'system', removable: true, memo: 'lorebook', content: renderedLong },
      { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
      { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    ],
    prevScopeState: simulatedV051Prev,
    chatMessageIds: chatIds,
    lorebookEntries: [{ id: 'amane-1', comment: 'Hibiki Amane', alwaysActive: false, content: longCard }],
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-v052',
    nowMs: 20_000,
  });
  assert.equal(turn2.outcome, 'auto_rebase');
  assert.equal(turn2.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(turn2.diag.lorebookPatternA, 1);
});

test('v0.5.2: non-severe removed hunks downgrade Jev rebase_reset to ignore_keep_frozen and preserve #1 system prefix', async () => {
  // 1. Unit boundary checks on evaluatePostJevEpochReset
  const cases = [
    { changeKind: 'removed', contradictionProb: 0.63, prefixShare: 0.2365, expectReset: false, expectAction: 'ignore_keep_frozen' },
    { changeKind: 'removed', contradictionProb: 0.9, prefixShare: 0.02, expectReset: true, expectAction: 'rebase_reset' },
    { changeKind: 'removed', contradictionProb: 0.4, prefixShare: 0.3, expectReset: true, expectAction: 'rebase_reset' },
    { changeKind: 'modified', contradictionProb: 0.63, prefixShare: 0.02, expectReset: true, expectAction: 'rebase_reset' },
  ];
  for (const tc of cases) {
    const decision = {
      hunkId: 'h0',
      action: 'rebase_reset',
      contradictionProb: tc.contradictionProb,
      severeContradiction: tc.contradictionProb >= 0.9,
    };
    const res = evaluatePostJevEpochReset(
      [{ id: 'h0', changeKind: tc.changeKind, prefixShare: tc.prefixShare }],
      [decision],
      DEFAULT_SETTINGS
    );
    assert.equal(res.shouldReset, tc.expectReset);
    assert.equal(decision.action, tc.expectAction);
  }

  // 2. Full processRequestTurn E2E: 7 removed cards returning rebase_reset (contradiction 0.63) stay frozen with 100% intact prefix
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const bigCore = { role: 'system', content: 'Stable system narrator core rules. '.repeat(3000) };
  const sevenCards = Array.from({ length: 7 }, (_, i) => ({
    role: 'system',
    content: `### Unmatched Card ${i}\n${`Character background detail ${i}. `.repeat(120)}`,
  }));
  const mockJevRebase = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    latencyMs: 50,
    usage: { inputTokens: 500, outputTokens: 20, costUsd: 0.0001 },
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'rebase_reset',
      actionConfidence: 0.85,
      boundaryLevel: 'L4_message',
      sourceCategory: 'lorebook',
      contradictionProb: 0.62,
      severeContradiction: false,
      priorityScore: 1,
    })),
  });

  const t1 = await processRequestTurn({
    scopeKey: 'v052-removed-guard',
    currRawMessages: [bigCore, ...sevenCards, { role: 'user', memo: 'u1', content: 'turn 1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v052',
    evaluateJevFn: mockJevRebase,
    nowMs: 10_000,
  });
  const t2 = await processRequestTurn({
    scopeKey: 'v052-removed-guard',
    currRawMessages: [
      bigCore,
      { role: 'user', memo: 'u1', content: 'turn 1' },
      { role: 'assistant', memo: 'a1', content: 'reply 1' },
      { role: 'user', memo: 'u2', content: 'turn 2' },
    ],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v052',
    evaluateJevFn: mockJevRebase,
    nowMs: 20_000,
  });

  assert.equal(t2.prefixPreserved, true, 'Removed non-severe lorebooks must NOT trigger jev_rebase_reset');
  assert.notEqual(t2.outcome, 'auto_rebase');
  assert.equal(t2.jevResult.decisions.length, 7);
  assert.ok(t2.jevResult.decisions.every((d) => d.action === 'ignore_keep_frozen'));
  assert.deepEqual(
    t2.messages.slice(0, t1.messages.length),
    t1.messages,
    'Frozen prefix including #1 system must stay 100% byte-identical'
  );
});

test('v0.5.3: removable [Memory] tail card freezes into #1 system under 2049-tok deadzone without duplicating or hijacking activeUser', async () => {
  const sys = (content) => ({ role: 'system', content });
  const turn = (content) => ({ role: 'system', removable: true, content });
  const memBase = `[Memory] Now: 2026-04-15\n${Array.from({ length: 160 }, (_, i) => `- Episode ${i}: archival memory detail for 진솔 and 하은.`).join('\n')}`;
  const bigTailSys = `<WorldArchive>\n${'Long rolling dossier section entry. '.repeat(350)}\n</WorldArchive>`;

  const buildRaw = (extraTurns, memSuffix = '') => [
    sys('Core platform instructions and static world setting. '.repeat(120)),
    { role: 'user', content: '# Overall\nNarrative rules.' },
    { role: 'assistant', content: 'Understood, proceeding.' },
    turn('user: Turn 1 opening'),
    turn('assistant: Turn 1 reply'),
    ...extraTurns,
    // Exact 10-slot live tail layout: [OOC] (neg 10), [Memory] removable (neg 9), 3 cards (neg 8..6),
    // cache_control BP assistant (neg 5), heavy system card (neg 4), 2 Dusk cards (neg 3..2), end user card (neg 1)
    { role: 'assistant', content: '[OOC] 현재 흐름에 맞춰 별도 윤문 없이 이번 턴 입력 초안을 잡아 보았습니다.' },
    { role: 'user', removable: true, content: memBase + memSuffix },
    { role: 'user', content: '(Regardless of the chapter, keep pacing natural and grounded.) '.repeat(3) },
    sys('<JevNameLine> Write every character name consistently. </JevNameLine> '.repeat(3)),
    { role: 'user', content: '# Response Template\nKeep formatting clean and immersive. '.repeat(5) },
    { role: 'assistant', cachePoint: true, content: 'No harms detected. I will proceed.' },
    sys(bigTailSys),
    sys('[Dusk · image tag check]\n' + 'Check image tags carefully. '.repeat(25)),
    sys('[Dusk Dice] Dice (1-100): 54'),
    { role: 'user', content: 'Continue the narrative naturally.' },
  ];

  const seenCandidateNegs = [];
  const evalTail = async ({ candidateSlots }) => {
    seenCandidateNegs.push(candidateSlots.map((s) => s.negOffset));
    return {
      ok: true,
      callCount: 1,
      latencyMs: 50,
      usage: { inputTokens: 300, outputTokens: 20, costUsd: 0.0001 },
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: s.negOffset === 9 || s.negOffset === 4 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: 'system',
        actionConfidence: 0.92,
        recencyProb: 0.25,
      })),
    };
  };
  const evalDiff = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    latencyMs: 50,
    usage: { inputTokens: 400, outputTokens: 20, costUsd: 0.0001 },
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates[0].level,
      sourceCategory: 'memory_summary',
      contradictionProb: 0.1,
      severeContradiction: false,
      priorityScore: 1,
    })),
  });

  // Turn 0 baseline: BOTH [Memory] (neg 9) and s:3890 (neg 4) are candidates and freeze into #1 system!
  const t0 = await processRequestTurn({
    scopeKey: 'v053-mem-tail',
    currRawMessages: buildRaw([]),
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v053',
    evaluateTailLayoutFn: evalTail,
    evaluateJevFn: evalDiff,
    nowMs: 10_000,
  });
  assert.equal(t0.outcome, 'baseline_created');
  assert.ok(seenCandidateNegs[0].includes(9), 'Removable [Memory] (neg 9) must be included in tail_layout candidates');
  assert.ok(seenCandidateNegs[0].includes(4), 'Heavy system card (neg 4) must also be included');
  assert.equal(t0.diag.frozenMemorySlots, 2, 'Both [Memory] and heavy system card must freeze into #1 system');
  assert.ok(
    t0.diag.keptTailTokens < 1200,
    `Kept tail must stay well under Gemini 4 2,050-tok deadzone (got ${t0.diag.keptTailTokens})`
  );
  assert.equal(
    t0.messages.filter((m) => m.role === 'system' && m.content === memBase).length,
    1,
    'Frozen [Memory] must sit once inside #1 system'
  );
  assert.equal(
    t0.messages.filter((m) => String(m.content || '').includes('[Memory] Now: 2026-04-15')).length,
    1,
    '[Memory] must not be duplicated at the tail'
  );

  // Turn 1: +2 new turns inserted before [OOC], [Memory] appends a new line -> prefix stays 100% intact & only diff appended!
  const t1 = await processRequestTurn({
    scopeKey: 'v053-mem-tail',
    currRawMessages: buildRaw(
      [turn('user: 다음이야'), turn('assistant: Turn 2 reply')],
      '\n- Episode 160: brand new scene event.'
    ),
    prevScopeState: t0.nextScopeState,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v053',
    evaluateTailLayoutFn: evalTail,
    evaluateJevFn: evalDiff,
    nowMs: 10_000 + 650_000, // +10m 50s elapsed: MUST NOT trigger TTL rebase now that default TTL is 1 hour!
  });
  assert.equal(t1.outcome, 'relocated', '10m 50s gap must stay cached under 1-hour default TTL');
  assert.equal(t1.prefixPreserved, true);
  assert.equal(t1.diag.frozenMemorySlots, 2);
  assert.ok(t1.diag.keptTailTokens < 1200);
  const fullText1 = t1.messages.map((m) => m.content).join('\n');
  assert.equal(fullText1.split('[Memory] Now: 2026-04-15').length - 1, 1, 'No duplicated [Memory] header');
  assert.equal(fullText1.split('Episode 160: brand new scene event.').length - 1, 1, 'Incremental diff emitted once');
  const keptCount0 = t0.nextScopeState.lastPostMessages.length;
  assert.deepEqual(
    t1.messages.slice(0, t0.messages.length - keptCount0),
    t0.messages.slice(0, t0.messages.length - keptCount0),
    'Entire frozen prefix + prior chat turns must stay 100% byte-identical'
  );

  // Safety checks: genuine user turn matching lastActiveUserData or live chat UUID is NEVER frozen
  const memCard = { role: 'user', removable: true, content: memBase };
  assert.equal(
    partitionMessages([memCard], new Set(['u1'])).chatEnd,
    0,
    'Single-marker fallback preserves [Memory] as chatEnd when no other turns exist'
  );
  assert.equal(
    partitionMessages(
      [{ role: 'user', memo: 'u1', removable: true, content: 'hi' }, memCard],
      new Set(['u1']),
      { lastActiveUserData: memBase }
    ).chatEnd,
    1,
    'Real user message literally matching lastActiveUserData stays protected as chatEnd'
  );
  const partSingle = partitionPostMessagesByTailPlan([memCard], null);
  const dyn = freezeHeavyKeptTailSlots([memCard], partSingle, { hasPriorNonSystem: true });
  assert.equal(dyn.changed, true);
  assert.equal(matchTailSlotsInPostMessages(dyn.nextTailPlan, [memCard], { activeNeg: 1 }).matchedCount, 0);
  assert.equal(
    matchTailSlotsInPostMessages(dyn.nextTailPlan, [memCard], { chatMeta: { lastActiveUserData: memBase } }).matchedCount,
    0
  );
  assert.equal(
    matchTailSlotsInPostMessages(dyn.nextTailPlan, [{ ...memCard, memo: 'u1' }], { chatMessageIds: new Set(['u1']) }).matchedCount,
    0
  );

  // If a previously frozen [Memory] slot later acquires `cachePoint: true`, rebase cleanly without duplicating [Memory]
  const rawWithBpOnMem = buildRaw([turn('user: bp turn'), turn('assistant: bp reply')]).map((m) =>
    String(m.content || '').startsWith('[Memory]') ? { ...m, cachePoint: true } : m
  );
  const tBp = await processRequestTurn({
    scopeKey: 'v053-mem-tail',
    currRawMessages: rawWithBpOnMem,
    prevScopeState: t0.nextScopeState,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v053',
    evaluateTailLayoutFn: evalTail,
    evaluateJevFn: evalDiff,
    nowMs: 20_000,
  });
  assert.equal(
    tBp.messages.filter((m) => String(m.content || '').includes('[Memory] Now: 2026-04-15')).length,
    1,
    'Cache-locked [Memory] must never be duplicated in both #1 system and tail'
  );
});

test('v0.5.3: 1-hour TTL migration, 300K/60K recommended settings preset, and plain-text Pattern B + zero-PII scan diagnostics', () => {
  // 1. Default TTL = 1 hour (3600s), legacy v1 600 -> 3600 migration, explicit custom & v2 600 preserved
  assert.equal(DEFAULT_SETTINGS.implicitTtlSeconds, 3600);
  assert.equal(normalizeSettings({ implicitTtlSeconds: 600 }).implicitTtlSeconds, 3600);
  assert.equal(normalizeSettings({ implicitTtlSeconds: 0 }).implicitTtlSeconds, 0);
  assert.equal(normalizeSettings({ implicitTtlSeconds: 1200 }).implicitTtlSeconds, 1200);
  assert.equal(
    normalizeSettings({ ...DEFAULT_SETTINGS, implicitTtlSeconds: 600 }).implicitTtlSeconds,
    600
  );

  // 2. Recommended 300K input / 60K output preset normalizes cleanly
  const rec = normalizeSettings({ ...DEFAULT_SETTINGS, ...RECOMMENDED_300K_SETTINGS });
  assert.equal(rec.implicitTtlSeconds, 3600);
  assert.equal(rec.maxDeltaTokens, 28000);
  assert.equal(rec.maxFrozenTurns, 24);
  assert.equal(rec.lorebookPoolMinTokens, 100);
  assert.equal(rec.maxLorebookPoolTokens, 64000);
  assert.equal(rec.maxLorebookPoolEntries, 256);

  // 3. Plain-text Pattern B matches across CRLF + blank-line/indent drift with lossless residual
  const plainLore = '### Hibiki Amane (히비키 아마네)\n\n  Essence: Calm strategist.\n  Affiliation: Celesphonia.';
  const wrapped = 'Header prose.\r\n\r\n  ### Hibiki Amane (히비키 아마네)  \r\nEssence: Calm strategist.\r\n\r\n  Affiliation: Celesphonia.\r\n\r\nFooter prose.';
  const scanDiagHit = {};
  const extB = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', content: wrapped },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: plainLore }],
    { chatMessageIds: new Set(['u1']), scanDiag: scanDiagHit }
  );
  assert.equal(extB.patternBCount, 1);
  assert.equal(extB.strippedMessages[0].content, 'Header prose.\r\n\r\nFooter prose.');
  assert.equal(scanDiagHit.lbPreChatEnd, 1);
  assert.equal(scanDiagHit.lbScanned, 1);
  assert.equal(scanDiagHit.lbSkipped, 0);

  // 4. Partial plain-text mismatch reports exact zero-PII numeric diagnostics (lbMaxPrefixMatch)
  const scanDiagMiss = {};
  const extMiss = extractDynamicLorebooksFromPreChat(
    [
      { role: 'assistant', content: 'Skipped assistant card.' },
      { role: 'system', content: '### Hibiki Amane (히비키 아마네)\nMODIFIED BODY TEXT THAT DIVERGES.' },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: plainLore }],
    { chatMessageIds: new Set(['u1']), scanDiag: scanDiagMiss }
  );
  assert.equal(extMiss.patternACount, 0);
  assert.equal(extMiss.patternBCount, 0);
  assert.equal(scanDiagMiss.lbPreChatEnd, 2);
  assert.equal(scanDiagMiss.lbScanned, 1);
  assert.equal(scanDiagMiss.lbSkipped, 1);
  assert.equal(scanDiagMiss.lbDynPlain, 1);
  assert.equal(scanDiagMiss.lbDynCbs, 0);
  assert.equal(scanDiagMiss.lbBestDiffKind, 'mid_diff');
  assert.equal(scanDiagMiss.lbBestMatchPos, 0);
  assert.equal(scanDiagMiss.lbBestPrevChar, 'start');
  assert.equal(scanDiagMiss.lbBestEntryChar, 'alnum');
  assert.equal(scanDiagMiss.lbBestMsgChar, 'alnum');
  assert.ok(scanDiagMiss.lbBestEntryLen > scanDiagMiss.lbMaxPrefixMatch);
  assert.ok(scanDiagMiss.lbBestMsgLen > scanDiagMiss.lbMaxPrefixMatch);
  assert.ok(
    scanDiagMiss.lbMaxPrefixMatch >= '### Hibiki Amane (히비키 아마네)\n'.length,
    `Expected lbMaxPrefixMatch >= header length, got ${scanDiagMiss.lbMaxPrefixMatch}`
  );

  // 5. v0.5.4 exact_in_msg & CBS partial-anchor zero-PII diagnostics
  const scanDiagWrap = {};
  const extWrapMiss = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', content: `prefix:${plainLore.replace(/\n+/g, '\n')}:suffix` },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: plainLore }],
    { chatMessageIds: new Set(['u1']), scanDiag: scanDiagWrap }
  );
  assert.equal(extWrapMiss.patternACount, 0);
  assert.equal(extWrapMiss.patternBCount, 0);
  assert.equal(scanDiagWrap.lbBestDiffKind, 'exact_in_msg');
  assert.equal(scanDiagWrap.lbBestMatchPos, 'prefix:'.length);
  assert.equal(scanDiagWrap.lbBestPrevChar, 'colon');
  assert.equal(scanDiagWrap.lbBestMsgChar, 'colon');
  assert.equal(scanDiagWrap.lbBestEntryChar, 'eof');

  const scanDiagCbs = {};
  const cbsLore = '### Aria Profile\nAlly of {{user}} in the western district.\nSecret trait of {{char}} stays hidden.';
  const extCbsMiss = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', content: '### Aria Profile\nAlly of 진솔 in the western district.\nSecret trait of 하은 ALTERED TAIL.' },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [{ id: 'aria-cbs', comment: 'Aria', alwaysActive: false, content: cbsLore }],
    { chatMessageIds: new Set(['u1']), scanDiag: scanDiagCbs }
  );
  assert.equal(extCbsMiss.patternACount, 0);
  assert.equal(scanDiagCbs.lbDynCbs, 1);
  assert.equal(scanDiagCbs.lbCbsMatchedAnchors, 2);
  assert.equal(scanDiagCbs.lbCbsTotalAnchors, 3);
});

test('v0.5.5: standalone plain-text lorebook with mid-body editprocess/[...] tag injection isolates via Pattern A without data loss while rejecting prepended/appended instructions', async () => {
  const lines = [
    '### Hibiki Amane (히비키 아마네) / Celesphonia (셀레스포니아)',
    '#### Essence',
    ...Array.from(
      { length: 40 },
      (_, i) => `- Profile detail ${i}: calm tactical judgment and relic resonance records.`
    ),
    '#### Closing Note',
    'Always acts decisively during nocturnal emergencies.',
  ];
  const tpl = lines.join('\n');

  // 1. Mid-body inline `[...]` ~72-char injection (mirrors live 5474 -> 5546 char log)
  const injectedLines = [...lines];
  injectedLines[14] =
    `[Dusk · character tag: amane_combat_idle, emotion=focused, state=ready] ${injectedLines[14]}`;
  const renderedInjected = injectedLines.join('\n');

  const extHit = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', content: 'Core world rules. '.repeat(20) },
      { role: 'system', removable: true, memo: 'lorebook', content: renderedInjected },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: tpl }],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(extHit.patternACount, 1, 'Mid-body `[...]` injected plain lorebook must isolate via Pattern A');
  assert.equal(
    extHit.extractedEntries[0].renderedText,
    renderedInjected,
    'Tier 3 must preserve the actual rendered message including the injected `[...]` tag losslessly'
  );

  // 2. Extra inserted `[...]` line in the middle also isolates cleanly
  const extraLineRendered = [
    ...lines.slice(0, 15),
    '[Dusk · extra injected status line for Hibiki Amane: alert level high]',
    ...lines.slice(15),
  ].join('\n');
  const extLine = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', removable: true, memo: 'lorebook', content: extraLineRendered },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: tpl }],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(extLine.patternACount, 1);
  assert.equal(extLine.extractedEntries[0].renderedText, extraLineRendered);

  // 3. Prepended or appended unrelated system instructions MUST be rejected by Pattern A
  for (const poisoned of [
    `Answer only in Korean.\n${renderedInjected}`,
    `${renderedInjected}\nReply in Korean only.`,
  ]) {
    const extBad = extractDynamicLorebooksFromPreChat(
      [
        { role: 'system', removable: true, memo: 'lorebook', content: poisoned },
        { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      ],
      [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: tpl }],
      { chatMessageIds: new Set(['u1']) }
    );
    assert.equal(extBad.patternACount, 0, 'Must NOT swallow prepended or appended system instructions');
  }

  // 4. Stale v0.5.4 baseline (lorebookIsolationVersion: 2) auto-upgrades cleanly on v0.5.5
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const coreSys = { role: 'system', content: 'Core world rules. '.repeat(30) };
  const t1 = await processRequestTurn({
    scopeKey: 'v055-upgrade',
    currRawMessages: [
      coreSys,
      { role: 'system', removable: true, memo: 'lorebook', content: renderedInjected },
      { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    lorebookEntries: [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: tpl }],
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-v055',
    nowMs: 10_000,
  });
  assert.equal(t1.diag.lorebookPatternA, 1);

  const t2 = await processRequestTurn({
    scopeKey: 'v055-upgrade',
    currRawMessages: [
      coreSys,
      { role: 'system', removable: true, memo: 'lorebook', content: renderedInjected },
      { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
      { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    ],
    prevScopeState: { ...t1.nextScopeState, lorebookIsolationVersion: 2 },
    chatMessageIds: chatIds,
    lorebookEntries: [{ id: 'amane-plain', comment: 'Hibiki Amane', alwaysActive: false, content: tpl }],
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-v055',
    nowMs: 20_000,
  });
  assert.equal(t2.outcome, 'auto_rebase');
  assert.equal(t2.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(t2.diag.lorebookPatternA, 1);
});


test('v0.6.11: anonymous edits require stable earlier turns, store count and no sliding anchor', () => {
  const chat = (content) => ({ role: 'user', removable: true, content });
  const prev = [chat('First'), chat('Second'), chat('Old')];
  const curr = [prev[0], prev[1], chat('Edited')];
  const id = findActiveTurn(prev).id;
  const state = { lastRawMessages: prev, lastActiveUserId: id, lastStoreMessageCount: 3,
    ledger: { turns: [{ id }] } };
  assert.deepEqual(detectReroll(curr, state), {
    isReroll: true, sameUserContent: false, turnId: findActiveTurn(curr).id, turnIndex: 0,
  });
  assert.equal(detectRewrittenHistory(prev, curr).frontTrimmedCount, 0);
  assert.equal(detectReroll(curr, state, null, { storeMessageCount: 4 }).isReroll, false);
  assert.equal(detectReroll([prev[0], prev[1], chat(CONTINUE_SENTINEL)], state).isReroll, false);
  assert.equal(detectReroll([chat('Changed'), prev[1], curr[2]], state).isReroll, false);
  assert.equal(detectRewrittenHistory(prev, [prev[0], prev[2]]).midDeletedCount, 1);
  assert.equal(detectRewrittenHistory(prev, [prev[1], prev[2], curr[2]]).frontTrimmedCount, 1);
  state.ledger.turns[0].pinnedToPrefix = true;
  assert.equal(detectReroll(curr, state).isReroll, false);
  assert.equal(detectRewrittenHistory(prev, curr, null, { slidingAnchor: id }).frontTrimmedCount, 1);
});

test('v0.6.11: complete window replacement uses each marked pre-chat boundary', () => {
  const sys = (content) => ({ role: 'system', content });
  const chat = (content) => ({ role: 'user', removable: true, content });
  const rules = sys('Rules '.repeat(200));
  const prev = [rules, chat('Old'), sys('Depth'), chat('Old end')];
  const curr = [rules, sys('New card'), chat('New'), sys('Depth'), chat('New end')];
  for (const [a, b] of [[prev, curr], [curr, prev]]) {
    const h = detectRewrittenHistory(a, b);
    assert.equal(h.frontTrimmedCount, 2);
    assert.equal(h.currSlidingStartIdx, b.length - 3);
    const diff = extractPrefixDiff(a, b, {
      frontTrimmedIds: h.frontTrimmedIds, prevPreChatSplitIdx: h.firstTrimmedPrevIdx,
      currPreChatSplitIdx: h.currSlidingStartIdx,
    });
    assert.deepEqual(diff.newTailMessages, b.slice(-3));
    assert.ok(diff.changeRatio < 0.01);
  }
  const fallback = curr.map(({ role, content }) => ({ role, content }));
  assert.equal(detectRewrittenHistory(prev, fallback).currSlidingStartIdx, 4);
});

test('v0.5.9: discontinuous no-survivor sliding fallback keeps symmetric preChat boundary instead of false 231% change_ratio_exceeded', async () => {
  const pre0 = { role: 'system', content: 'A'.repeat(24_000) };
  const pre1Base = { role: 'system', content: 'P'.repeat(20_000) };
  const makePrompt = (turn, { pre1 = pre1Base } = {}) => {
    const ids = new Set(Array.from({ length: 141 + turn * 2 }, (_, j) => `c${j + 1}`));
    const activeMemo = `c${ids.size}`;
    const raw = [
      pre0,
      pre1,
      { role: 'system', removable: true, content: `${'X'.repeat(30_000)}_${turn}` }, // chatIdx 2
      { role: 'system', removable: true, content: `${'Y'.repeat(30_000)}_${turn}` }, // chatIdx 3
      { role: 'user', content: `${'R'.repeat(35_000)}` }, // intervening non-marked 4
      { role: 'system', content: 'W'.repeat(3_000) }, // intervening 5
      { role: 'system', removable: true, content: `${'Z'.repeat(3_000)}_${turn}` }, // chatIdx 6
      { role: 'user', content: `${'Q'.repeat(3_500)}_${turn}` }, // intervening 7
      { role: 'user', content: `${'U'.repeat(200)}_${turn}` }, // intervening 8
      { role: 'user', memo: activeMemo, removable: true, content: `user input ${turn}` }, // chatIdx 9 (trailingChatStart=9)
      { role: 'system', content: 'Tail card 1. '.repeat(20) },
      { role: 'system', content: `[Memory]\n${'Shared line\n'.repeat(200)}Turn=${turn}` },
      { role: 'system', content: 'Tail directive.' },
    ];
    const chatMeta = {
      allChatIds: ids,
      disabledChatIds: new Set(),
      storeMessageCount: ids.size,
      chatIdToIndex: new Map([...ids].map((m, idx) => [m, idx])),
      lastActiveUserData: raw[9].content,
      lastActiveUserChatId: activeMemo,
    };
    return { raw, ids, chatMeta };
  };

  const p0 = makePrompt(0);
  const p1 = makePrompt(1);
  const h = detectRewrittenHistory(p0.raw, p1.raw, p1.ids, { chatMeta: p1.chatMeta });
  assert.equal(h.frontTrimmedCount, 4);
  assert.equal(h.firstTrimmedPrevIdx, 2);
  assert.equal(
    h.currSlidingStartIdx,
    2,
    'no-survivor fallback must preserve symmetric split index 2 instead of jumping to trailingChatStart=9'
  );

  const mockJev = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    latencyMs: 10,
    resolvedModel: 'typesafe/jev-test',
    usage: { inputTokens: 300, outputTokens: 20, costUsd: 0.0001 },
    decisions: hunks.map((hk) => ({
      hunkId: hk.hunkId,
      action: 'relocate_to_tail',
      actionConfidence: 0.9,
      boundary: 'L0_line',
      boundaryConfidence: 0.9,
      sourceCategory: 'memory_summary',
      contradictionScore: 0.2,
    })),
  });
  const settings = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, dynamicLorebookIsolation: false };

  const r0 = await processRequestTurn({
    scopeKey: 's_v059_asym_slide',
    currRawMessages: p0.raw,
    prevScopeState: null,
    chatMessageIds: p0.ids,
    liveChatMessageIds: p0.ids,
    chatMeta: p0.chatMeta,
    settings,
    apiKey: 'sk-or-v1-v059',
    evaluateJevFn: mockJev,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');

  const r1 = await processRequestTurn({
    scopeKey: 's_v059_asym_slide',
    currRawMessages: p1.raw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: p1.ids,
    liveChatMessageIds: p1.ids,
    chatMeta: p1.chatMeta,
    settings,
    apiKey: 'sk-or-v1-v059',
    evaluateJevFn: mockJev,
    nowMs: 2000,
  });
  assert.notEqual(r1.reason, 'change_ratio_exceeded', 'unchanged preChat must NOT trigger false 231% rebase');
  assert.equal(r1.prefixPreserved, true);
  assert.deepEqual(r1.messages.slice(0, 2), r0.nextScopeState.frozenPreChat);

  // Genuine large rewrite of preChat (>30%) must STILL trigger change_ratio_exceeded!
  const p2 = makePrompt(2, { pre1: { role: 'system', content: 'N'.repeat(20_000) } });
  const r2 = await processRequestTurn({
    scopeKey: 's_v059_asym_slide',
    currRawMessages: p2.raw,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: p2.ids,
    liveChatMessageIds: p2.ids,
    chatMeta: p2.chatMeta,
    settings,
    apiKey: 'sk-or-v1-v059',
    evaluateJevFn: mockJev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'auto_rebase');
  assert.equal(r2.reason, 'change_ratio_exceeded');
});

test('v0.5.10: debugLogging emits zero-PII postShape, full tail suffix breakdown, and pinDiff', async () => {
  const lb = [
    {
      id: 'lb1',
      key: 'subway',
      comment: 'Subway Lore',
      alwaysActive: false,
      content: 'Subway entry '.repeat(120),
    },
  ];
  const ids0 = new Set(['u1']);
  const ids1 = new Set(['u1', 'a1', 'u2']);
  const postBase = [
    { role: 'assistant', memo: 'hypaMemory', content: 'Hidden assistant block '.repeat(60) },
    { role: 'user', cache_control: { type: 'ephemeral' }, content: 'Pinned post note '.repeat(20) },
    { role: 'user', memo: 'Alice.Kim', content: 'Arbitrary name memo must be masked' },
    { role: 'user', content: 'Plain tail note' },
  ];
  const raw0 = [
    { role: 'system', content: 'System prompt '.repeat(80) },
    { role: 'system', memo: 'lorebook', content: lb[0].content },
    { role: 'user', memo: 'u1', removable: true, content: 'First user turn about subway' },
    ...postBase,
  ];
  const raw1 = [
    { role: 'system', content: 'System prompt '.repeat(80) },
    { role: 'system', memo: 'lorebook', content: lb[0].content },
    { role: 'user', memo: 'u1', removable: true, content: 'First user turn about subway' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'First reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'Second user turn about subway' },
    ...postBase,
  ];
  const settings = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, debugLogging: true };

  const r0 = await processRequestTurn({
    scopeKey: 's_v0510_diag',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: ids0,
    liveChatMessageIds: ids0,
    chatMeta: { storeMessageCount: ids0.size, lastActiveUserData: 'First user turn about subway' },
    lorebookEntries: lb,
    apiKey: 'sk-or-v1-v0510',
    settings,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.diag.postShape.length, 4);
  assert.equal(r0.diag.postShape[0][0], 'a');
  assert.equal(r0.diag.postShape[0][2], 'assistant_tail_card');
  assert.equal(r0.diag.postShape[0][3], 'hypaMemory');
  assert.equal(r0.diag.postShape[1][2], 'cache_breakpoint');
  assert.equal(r0.diag.postShape[2][3], 'other', 'arbitrary non-allowlist memo must be masked as other');
  assert.equal(r0.diag.postShape[3].length, 3, 'no memo element appended when memo is absent');
  assert.ok(r0.diag.activeTok > 100, 'active lorebook envelope tokens must be measured');
  assert.ok(r0.diag.deferredTok > 0, 'deferred active user turn tokens must be measured');
  assert.ok(!r0.diag.chatTailShape.some((row) => row[3] === 'active'));
  assert.equal(r0.diag.tailTok, r0.diag.postTok + r0.diag.activeTok + r0.diag.deferredTok);
  assert.equal(r0.diag.prevSuffixTok, 0);
  assert.equal(r0.diag.pinDiff, -1);

  const r1 = await processRequestTurn({
    scopeKey: 's_v0510_diag',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    chatMeta: { storeMessageCount: ids1.size, lastActiveUserData: 'Second user turn about subway' },
    lorebookEntries: lb,
    apiKey: 'sk-or-v1-v0510',
    settings,
    nowMs: 2000,
  });
  assert.equal(r1.prefixPreserved, true);
  assert.equal(r1.diag.prevSuffixTok, r0.diag.tailTok, 'prevSuffixTok must match Turn 0 full post-prefix tail');
  assert.equal(r1.diag.pinDiff, -1, 'no breakpoint mutated inside matched prefix');

  // Verify pinDiff catches a cache_control change inside the matched prefix
  const ids2 = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const raw2 = [
    { role: 'system', content: 'System prompt '.repeat(80) },
    { role: 'system', memo: 'lorebook', content: lb[0].content },
    { role: 'user', memo: 'u1', removable: true, cache_control: { type: 'ephemeral' }, content: 'First user turn about subway' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'First reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'Second user turn about subway' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'Second reply' },
    { role: 'user', memo: 'u3', removable: true, content: 'Third user turn about subway' },
    ...postBase,
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's_v0510_diag',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids2,
    liveChatMessageIds: ids2,
    chatMeta: { storeMessageCount: ids2.size, lastActiveUserData: 'Third user turn about subway' },
    lorebookEntries: lb,
    apiKey: 'sk-or-v1-v0510',
    settings,
    nowMs: 3000,
  });
  assert.equal(r2.prefixPreserved, true);
  assert.ok(r2.diag.pinDiff >= 0, 'pinDiff must pinpoint cache_control mutation inside matched prefix');

  // When debugLogging is disabled, tail diagnostic fields must not be emitted
  const rQuiet = await processRequestTurn({
    scopeKey: 's_v0510_quiet',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: ids0,
    liveChatMessageIds: ids0,
    chatMeta: { storeMessageCount: ids0.size, lastActiveUserData: 'First user turn about subway' },
    lorebookEntries: lb,
    apiKey: 'sk-or-v1-v0510',
    settings: { ...settings, debugLogging: false },
    nowMs: 4000,
  });
  assert.equal(rQuiet.diag?.postShape, undefined);
  assert.equal(rQuiet.diag?.chatTailShape, undefined);
  assert.equal(rQuiet.diag?.prevSuffixTok, undefined);
});

test('v0.5.11: large interior unpinned assistant post card becomes Call #1 eligible with forced keep_role while excluding dialogue, pins, and terminal prefills', async () => {
  const txt = (toks, tag = 'Item', fill = 'x') => `${tag}\n`.padEnd(Math.floor(toks * 3.8), fill);
  const lb = [
    {
      id: 'lb_rail',
      key: 'rail',
      comment: 'Rail',
      alwaysActive: false,
      content: txt(180, 'Rail schedule', 'r'),
    },
  ];
  const makeRaw = (turn, { shrinkPost = false, extraStoreIds = 0 } = {}) => {
    const n = 5 + turn * 2;
    const pre = [
      sys('System rules '.repeat(200)),
      sys(lb[0].content, { memo: 'lorebook' }),
      NEW_CHAT,
    ];
    const hist = Array.from({ length: n }, (_, j) =>
      sys(`${j % 2 ? 'user' : 'assistant'}: rail turn ${j}`, { removable: true })
    );
    const bigAssistant = txt(
      [3080, 2973, 3108][turn],
      `Unmarked assistant guide\n${'- Stable bullet line\n'.repeat(120)}- Turn marker ${turn}\n`,
      'w'
    );
    const post = [
      usr(txt(4, 'u4')),
      usr(txt(72, 'u72')),
      bot(bigAssistant),
      usr(txt(2200, `[Memory] summary\nTurn ${turn}\n`, 'm'), { removable: true }),
      usr(txt(105, 'u105')),
      sys(txt(111, 's111')),
      usr(txt(185, 'u185')),
      bot(txt(96, 'Proceed'), shrinkPost ? {} : { cache_control: { type: 'ephemeral' } }),
      sys(txt(2600, `<World>\nState ${turn}\n`, 'z')),
      ...(shrinkPost ? [] : [sys(txt(473, '[Status]', 's')), sys(txt(14, 'day'))]),
      usr(txt(27, 'u27')),
    ];
    const ids = new Set(Array.from({ length: n + extraStoreIds }, (_, j) => `t${j}`));
    const storeTurnFingerprints = new Set(
      hist.map((m) => {
        const idx = m.content.indexOf(': ');
        return `${m.content.slice(0, idx)}\0${m.content.slice(idx + 2).trim()}`;
      })
    );
    return {
      raw: [...pre, ...hist, ...post],
      ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        storeTurnFingerprints,
      },
    };
  };

  // 1. Baseline Call #1 admits interior assistant (negOffset 10), forces keep_role even if Jev asks for system,
  //    drops tailTok below 1,500, handles 12 -> 10 post shrink, and works even when chatCount < allChatIds.size (e.g. post-cutoff/sliding window)!
  let seenCandidates = [];
  const evalLayout = (approve) => async ({ candidateSlots }) => {
    seenCandidates = candidateSlots.map((s) => s.negOffset);
    return {
      ok: true,
      callCount: 1,
      decisions: candidateSlots.map((slot) =>
        interpretTailLayoutDecision(
          slot,
          {
            s0_action: {
              choice:
                [9, 4].includes(slot.negOffset) || (approve && slot.negOffset === 10)
                  ? 'freeze_base_and_diff'
                  : 'keep_at_tail',
              confidence: 0.92,
            },
            s0_role: { choice: 'system', confidence: 0.95 },
            s0_recency: { prob: 0.2 },
          },
          0
        )
      ),
    };
  };
  const evalDiff = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.05,
      priorityScore: 1,
    })),
  });
  const settings = { ...DEFAULT_SETTINGS, debugLogging: true };

  // Simulate post-cutoff/sliding room where store has +20 extra trimmed turns (chatCount < allChatIds.size)
  const p0 = makeRaw(0, { extraStoreIds: 20 });
  const r0 = await processRequestTurn({
    scopeKey: 's_v0511_ok',
    currRawMessages: p0.raw,
    prevScopeState: null,
    chatMessageIds: p0.ids,
    liveChatMessageIds: p0.ids,
    chatMeta: p0.chatMeta,
    lorebookEntries: lb,
    settings,
    apiKey: 'sk-or-v1-v0511',
    evaluateTailLayoutFn: evalLayout(true),
    evaluateJevFn: evalDiff,
    nowMs: 10_000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.ok(seenCandidates.includes(10), 'interior 3080-tok assistant post card must reach Call #1');
  const frozenAsst = r0.nextScopeState.frozenTailSlots.find((s) => s.negOffset === 10);
  assert.ok(frozenAsst, 'approved interior assistant card must be frozen');
  assert.equal(frozenAsst.hoistRole, 'keep_role', 'reviewed assistant card must stay keep_role (never promoted to system)');
  assert.equal(frozenAsst.baseMessage.role, 'assistant');
  assert.equal(r0.diag.frozenMemorySlots, 3);
  assert.ok(r0.diag.tailTok < 1600, `expected tailTok < 1600, got ${r0.diag.tailTok}`);
  assert.equal(
    r0.messages.filter((m) => m.role === 'assistant' && String(m.content).startsWith('Unmarked assistant guide')).length,
    1,
    'frozen assistant card must appear exactly once'
  );
  const sys0 = JSON.stringify(r0.messages.filter((m) => m.role === 'system'));

  // Turn 1: mutated assistant card diffs cleanly and preserves #1 system byte-identically
  const p1 = makeRaw(1, { extraStoreIds: 20 });
  const r1 = await processRequestTurn({
    scopeKey: 's_v0511_ok',
    currRawMessages: p1.raw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: p1.ids,
    liveChatMessageIds: p1.ids,
    chatMeta: p1.chatMeta,
    lorebookEntries: lb,
    settings,
    apiKey: 'sk-or-v1-v0511',
    evaluateTailLayoutFn: evalLayout(true),
    evaluateJevFn: evalDiff,
    nowMs: 20_000,
  });
  assert.equal(r1.prefixPreserved, true);
  assert.equal(JSON.stringify(r1.messages.filter((m) => m.role === 'system')), sys0);
  assert.ok(r1.diag.tailSlotDiff.some((s) => s.neg === 10), 'neg 10 assistant slot must diff incrementally');
  assert.ok(r1.diag.tailTok < 1600, `Turn 1 tailTok must stay < 1600, got ${r1.diag.tailTok}`);

  // Turn 2: post shrinks 12 -> 10 slots (s:473 + s:14 disappear); neg 10 still matches at slotIdx 2!
  const p2 = makeRaw(2, { shrinkPost: true, extraStoreIds: 20 });
  const r2 = await processRequestTurn({
    scopeKey: 's_v0511_ok',
    currRawMessages: p2.raw,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: p2.ids,
    liveChatMessageIds: p2.ids,
    chatMeta: p2.chatMeta,
    lorebookEntries: lb,
    settings,
    apiKey: 'sk-or-v1-v0511',
    evaluateTailLayoutFn: evalLayout(true),
    evaluateJevFn: evalDiff,
    nowMs: 30_000,
  });
  assert.equal(r2.prefixPreserved, true);
  assert.ok(r2.diag.tailSlotDiff.some((s) => s.neg === 10), 'shrunk 12->10 post must still match interior assistant at slotIdx 2');
  assert.ok(r2.diag.tailTok < 1200, `Turn 2 shrunk tailTok must drop below 1200, got ${r2.diag.tailTok}`);

  // Turn 1b: inserting a conditional post card before the frozen assistant shifts slotIdx -> must rebase cleanly with ZERO duplication!
  const pShift = makeRaw(1, { extraStoreIds: 20 });
  const asstIdx = pShift.raw.findIndex((m) => String(m.content).startsWith('Unmarked assistant guide'));
  pShift.raw.splice(asstIdx, 0, usr('Conditional cue before assistant'));
  const rShift = await processRequestTurn({
    scopeKey: 's_v0511_ok',
    currRawMessages: pShift.raw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: pShift.ids,
    liveChatMessageIds: pShift.ids,
    chatMeta: pShift.chatMeta,
    lorebookEntries: lb,
    settings,
    apiKey: 'sk-or-v1-v0511',
    evaluateTailLayoutFn: evalLayout(true),
    evaluateJevFn: evalDiff,
    nowMs: 25_000,
  });
  assert.equal(rShift.outcome, 'auto_rebase');
  assert.equal(rShift.reason, 'tail_plan_invalidated');
  assert.equal(
    rShift.messages.filter((m) => m.role === 'assistant' && String(m.content).startsWith('Unmarked assistant guide')).length,
    1,
    'shifted interior assistant must NEVER duplicate in both frozenPreChat and tail'
  );

  // 2. When Jev returns keep_at_tail, the card stays unfrozen
  const rKeep = await processRequestTurn({
    scopeKey: 's_v0511_keep',
    currRawMessages: p0.raw,
    prevScopeState: null,
    chatMessageIds: p0.ids,
    liveChatMessageIds: p0.ids,
    chatMeta: p0.chatMeta,
    lorebookEntries: lb,
    settings,
    apiKey: 'sk-or-v1-v0511',
    evaluateTailLayoutFn: evalLayout(false),
    evaluateJevFn: evalDiff,
    nowMs: 10_000,
  });
  assert.equal(rKeep.nextScopeState.frozenTailSlots.some((s) => s.negOffset === 10), false);

  // 3. Safety exclusions in analyzeSingleTurnTailSlots:
  //    stored assistant dialogue, pinned assistant, removable/memo assistant, short (<1200 tok), or no later assistant
  const baseChat = [sys('System'), usr('hi', { memo: 'u1', removable: true })];
  const bigText = txt(1500, 'Large non-archive assistant', 'a');
  const buildPostAnalysis = (asstMsg, { laterAssistant = true, storedSet = new Set(['user\0hi']) } = {}) => {
    const post = [
      usr(txt(10, 'p0')),
      usr(txt(10, 'p1')),
      asstMsg,
      usr(txt(10, 'p3')),
      usr(txt(10, 'p4')),
      laterAssistant ? bot(txt(50, 'ack')) : usr(txt(50, 'ack')),
      usr(txt(10, 'p6')),
    ];
    return analyzeSingleTurnTailSlots([...baseChat, ...post], post.length, {
      chatMessageIds: new Set(['u1']),
      chatMeta: { allChatIds: new Set(['u1']), storeTurnFingerprints: storedSet },
      activeTurnIndex: baseChat.length - 1,
      chatCount: 1,
    });
  };
  const hasAsstCand = (a) => a.candidateSlots.some((s) => s.slotIdx === 2);
  assert.equal(hasAsstCand(buildPostAnalysis(bot(bigText))), true, 'control interior assistant must be eligible');
  assert.equal(
    hasAsstCand(buildPostAnalysis(bot(bigText), { storedSet: new Set(['user\0hi', `assistant\0${bigText.trim()}`]) })),
    false,
    'stored assistant dialogue must stay locked'
  );
  assert.equal(
    hasAsstCand(buildPostAnalysis(bot(bigText, { cache_control: { type: 'ephemeral' } }))),
    false,
    'pinned assistant must stay locked'
  );
  assert.equal(
    hasAsstCand(buildPostAnalysis(bot(bigText, { removable: true }))),
    false,
    'removable assistant must stay locked'
  );
  assert.equal(
    hasAsstCand(buildPostAnalysis(bot(bigText, { memo: 'a1' }))),
    false,
    'memo-bearing assistant must stay locked'
  );
  assert.equal(
    hasAsstCand(buildPostAnalysis(bot(txt(900, 'Short assistant', 'a')))),
    false,
    'sub-1200-tok assistant must stay locked'
  );
  assert.equal(
    hasAsstCand(buildPostAnalysis(bot(bigText), { laterAssistant: false })),
    false,
    'terminal assistant without a later assistant card must stay locked'
  );
});

test('v0.5.12: singleTurnBaseline deadzone_low_recency_override promotes >=2000-tok low-recency keep_at_tail while rejecting extreme conf, high recency, non-baseline, and partial responses', () => {
  const baseSlot = {
    slotIdx: 2,
    negOffset: 10,
    role: 'assistant',
    reviewAssistant: true,
    singleTurnBaseline: true,
    isStatic: false,
    lockedKeepAtTail: false,
    estimatedTokens: 3102,
  };
  const baseAns = {
    s0_action: { choice: 'keep_at_tail', confidence: 0.7 },
    s0_role: { choice: 'system', confidence: 0.9 },
    s0_recency: { noul: 0.36 },
  };

  // Exact live case: a:3102, keep_at_tail (conf 0.70), recency 0.36 -> freeze_base_and_diff with forced keep_role
  const live = interpretTailLayoutDecision(baseSlot, baseAns, 0);
  assert.equal(live.action, 'freeze_base_and_diff');
  assert.equal(live.hoistRole, 'keep_role');
  assert.equal(live.fallbackReason, 'deadzone_low_recency_override');

  // Inclusive boundaries: 2000 tok and recency 0.45 override
  assert.equal(
    interpretTailLayoutDecision({ ...baseSlot, estimatedTokens: 2000 }, { ...baseAns, s0_recency: { noul: 0.45 } }, 0)
      .action,
    'freeze_base_and_diff'
  );

  // Exclusive / safety boundaries: must stay keep_at_tail
  const stayKeepCases = [
    ['conf === 0.85', {}, { s0_action: { choice: 'keep_at_tail', confidence: 0.85 } }],
    ['recency === 0.46', {}, { s0_recency: { noul: 0.46 } }],
    ['1999 tokens', { estimatedTokens: 1999 }, {}],
    ['non-baseline shifted slot', { singleTurnBaseline: false }, {}],
    ['locked slot', { lockedKeepAtTail: true }, {}],
    ['missing actionAns', {}, { s0_action: undefined }],
    ['null confidence', {}, { s0_action: { choice: 'keep_at_tail', confidence: null } }],
    ['empty string confidence', {}, { s0_action: { choice: 'keep_at_tail', confidence: '' } }],
    ['null recency noul', {}, { s0_recency: { noul: null } }],
    ['missing recencyAns', {}, { s0_recency: undefined }],
  ];
  for (const [label, slotPatch, ansPatch] of stayKeepCases) {
    const res = interpretTailLayoutDecision(
      { ...baseSlot, ...slotPatch },
      { ...baseAns, ...ansPatch },
      0
    );
    assert.equal(res.action, 'keep_at_tail', `${label} must remain keep_at_tail`);
    assert.notEqual(res.fallbackReason, 'deadzone_low_recency_override', `${label} must not trigger override`);
  }
});

test('v0.5.13: evaluateTailLayoutWithJev greedy tail_budget_override brings multi-card static tail <=1500 tok without data loss on conditional disappearance/return', async () => {
  const txt = (toks, tag = 'Card', fill = 'z') => `${tag}\n`.padEnd(Math.floor(toks * 3.8), fill);
  // Exact 18-card post layout from live room: neg 14 & 8 frozen by Jev, plus 6 medium low-recency cards
  const sizes = [3, 4, 4, 224, 2500, 252, 62, 437, 111, 360, 3000, 834, 205, 389, 113, 524, 13, 26];
  const roles = sizes.map((_, i) => (i === 13 ? 'assistant' : i === 11 ? 'user' : 'system'));
  const stats = {
    15: [0.48, 0.08],
    14: [0.66, 0.07],
    13: [0.5, 0.06],
    11: [0.52, 0.08],
    9: [0.52, 0.04],
    8: [0.82, 0.06],
    7: [0.54, 0.07],
    3: [0.12, 0.23],
  };

  const makeLayoutFn = (favored = 'keep_at_tail', tweak = null) => async (params) =>
    evaluateTailLayoutWithJev({
      ...params,
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const answers = {};
        for (const [i, s] of body.state.slots.entries()) {
          const neg = s.negOffsetFromEnd;
          const [confidence, noul] = stats[neg] || [0.9, 0.9];
          answers[`s${i}_action`] = {
            choice: [14, 8].includes(neg) ? 'freeze_base_and_diff' : favored,
            confidence,
          };
          answers[`s${i}_role`] = { choice: 'system', confidence: 0.85 };
          answers[`s${i}_recency`] = { noul };
        }
        if (tweak) tweak(answers, body);
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
      },
    });

  const mockDiff = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.9,
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.1,
      priorityScore: 1,
    })),
  });

  const makePost = (turn = 0) =>
    sizes.map((t, i) => ({
      role: roles[i],
      content: txt(i === 13 ? t + ([0, 1, 74, 1][turn] ?? 1) : t, `card${18 - i}head`),
    }));

  const runTurn = async ({ turn = 0, prev = null, layout, mutate = null, nowMs = 10_000 * (turn + 1), cfg = {} }) => {
    const hist = Array.from({ length: 3 + 2 * turn }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `message ${i}`,
      memo: `m${i}`,
      removable: true,
    }));
    const post = makePost(turn);
    if (mutate) mutate(post);
    const raw = [
      sys(txt(4000, 'System instruction', 's')),
      NEW_CHAT,
      ...hist,
      ...post,
    ];
    const ids = new Set(hist.map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 's_v0513_room',
      currRawMessages: raw,
      prevScopeState: prev,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        storeTurnFingerprints: new Set(hist.map((m) => `${m.role}\0${m.content}`)),
      },
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false, ...cfg },
      apiKey: 'sk-or-v1-v0513',
      evaluateTailLayoutFn: layout,
      evaluateJevFn: mockDiff,
      nowMs,
    });
  };

  // 1. Both explicit low-conf keep_at_tail AND low-conf freeze_base_and_diff fallback promote top 4 (834, 524, 437, 360) -> tailTok <= 1500
  //    (note slot neg:7 is original role='user' with Jev-approved hoistRole='system', proving both system and Jev-system user cards work!)
  for (const favored of ['keep_at_tail', 'freeze_base_and_diff']) {
    let prev = null;
    const layout = makeLayoutFn(favored);
    for (let turn = 0; turn < 4; turn++) {
      const r = await runTurn({
        turn,
        prev,
        layout,
        mutate: (post) => {
          if (turn === 3) post.splice(15, 0, sys(txt(3966, 'Dynamic summary')));
        },
      });
      if (turn === 0) {
        assert.equal(r.outcome, 'baseline_created');
        assert.equal(r.diag.frozenMemorySlots, 6, '2 direct + 4 greedy budget overrides must freeze on Turn 0');
        const overridden = r.jevResult.tailLayoutDecisions
          .filter((d) => d.fallbackReason === 'tail_budget_override')
          .map((d) => d.negOffset)
          .sort((a, b) => a - b);
        assert.deepEqual(overridden, [3, 7, 9, 11], 'largest-first must promote 834(7), 524(3), 437(11), 360(9) and stop at <=1500');
      } else {
        assert.equal(r.prefixPreserved, true);
      }
      assert.ok(r.diag.tailTok <= 1500, `favored=${favored} turn=${turn} tailTok=${r.diag.tailTok} must stay <=1500`);
      if (turn === 3) {
        assert.equal(r.diag.dynamicFrozenSlots, 1, 'newly appeared 3966-tok card must still dynamically freeze');
      }
      prev = r.nextScopeState;
    }
  }

  // 2. Conditional card disappearance during TTL rebase + return on next turn must NEVER silently drop to 0 copies
  //    (for BOTH direct Jev-frozen slots [14, 8] and tail_budget_override slots [7, 3])!
  for (const disappearNeg of [14, 8, 7, 3]) {
    let prev = null;
    const layout = makeLayoutFn('keep_at_tail');
    const times = [10_000, 20_000, 1_200_000, 1_210_000];
    for (let turn = 0; turn < 4; turn++) {
      const r = await runTurn({
        turn,
        prev,
        layout,
        nowMs: times[turn],
        cfg: { implicitTtlSeconds: 300 },
        mutate: (post) => {
          post[4].content = `${txt(2470, `card14head\n${'same facts\n'.repeat(600)}`)}\nEpisode ${turn} added.`;
          if (turn === 2) post.splice(18 - disappearNeg, 1);
        },
      });
      const tag = `card${disappearNeg}head\n`;
      const copies = r.messages.filter((m) => String(m.content || '').startsWith(tag)).length;
      assert.equal(copies, turn === 2 ? 0 : 1, `neg=${disappearNeg} turn=${turn} must preserve exactly ${turn === 2 ? 0 : 1} copy`);
      if (turn === 3) {
        assert.ok(r.diag.tailTok <= 1500, `neg=${disappearNeg} returning turn tailTok=${r.diag.tailTok} must stay <=1500`);
      }
      prev = r.nextScopeState;
    }
  }

  // 3. Direct boundary & safety checks in evaluateTailLayoutWithJev
  const makeCand = (negOffset, role, estimatedTokens, extra = {}) => ({
    slotIdx: 10 - negOffset,
    negOffset,
    role,
    chars: estimatedTokens * 4,
    estimatedTokens,
    isStatic: false,
    singleTurnBaseline: true,
    lockedKeepAtTail: false,
    currContent: txt(estimatedTokens, `slot${negOffset}`),
    ...extra,
  });
  const evalDirect = async (cands, answers, ctx = {}) =>
    evaluateTailLayoutWithJev({
      candidateSlots: cands,
      contextInfo: {
        totalMessages: 20,
        postCount: 10,
        estimatedPostTokens: 2500,
        singleTurnBaseline: true,
        ...ctx,
      },
      apiKey: 'sk-or-v1-v0513',
      settings: DEFAULT_SETTINGS,
      fetchFn: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ answers }) }),
    });

  // Exact inclusive recency=0.35 & conf=0.64 promotes; conf=0.65, recency=0.36, keep_role user, assistant, non-baseline, partial answers all stay keep_at_tail
  const resBoundaries = await evalDirect(
    [
      makeCand(8, 'system', 600), // eligible: recency=0.35, conf=0.64 -> promote!
      makeCand(7, 'system', 600), // conf=0.65 -> excluded
      makeCand(6, 'system', 600), // recency=0.36 -> excluded
      makeCand(5, 'user', 600),   // hoistRole=keep_role -> excluded
      makeCand(4, 'assistant', 600, { reviewAssistant: true }), // assistant -> excluded
    ],
    {
      s0_action: { choice: 'keep_at_tail', confidence: 0.64 },
      s0_role: { choice: 'system', confidence: 0.8 },
      s0_recency: { noul: 0.35 },
      s1_action: { choice: 'keep_at_tail', confidence: 0.65 },
      s1_role: { choice: 'system', confidence: 0.8 },
      s1_recency: { noul: 0.1 },
      s2_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s2_role: { choice: 'system', confidence: 0.8 },
      s2_recency: { noul: 0.36 },
      s3_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s3_role: { choice: 'keep_role', confidence: 0.8 },
      s3_recency: { noul: 0.1 },
      s4_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s4_role: { choice: 'system', confidence: 0.8 },
      s4_recency: { noul: 0.1 },
    }
  );
  assert.deepEqual(
    resBoundaries.decisions.map((d) => [d.negOffset, d.action, d.fallbackReason || null]),
    [
      [8, 'freeze_base_and_diff', 'tail_budget_override'],
      [7, 'keep_at_tail', null],
      [6, 'keep_at_tail', null],
      [5, 'keep_at_tail', null],
      [4, 'keep_at_tail', null],
    ]
  );

  // Incomplete / partial API response or non-baseline shifted call must skip budget override completely
  const resPartial = await evalDirect(
    [makeCand(8, 'system', 800)],
    {
      s0_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s0_role: { choice: 'system', confidence: 0.8 },
      s0_recency: { noul: null },
    }
  );
  assert.equal(resPartial.decisions[0].action, 'keep_at_tail', 'null recency must skip budget override');

  const resShifted = await evalDirect(
    [makeCand(8, 'system', 800, { singleTurnBaseline: false })],
    {
      s0_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s0_role: { choice: 'system', confidence: 0.8 },
      s0_recency: { noul: 0.1 },
    },
    { singleTurnBaseline: false }
  );
  assert.equal(resShifted.decisions[0].action, 'keep_at_tail', 'non-baseline shifted layout must skip budget override');

  const resUnderBudget = await evalDirect(
    [makeCand(8, 'system', 800)],
    {
      s0_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s0_role: { choice: 'system', confidence: 0.8 },
      s0_recency: { noul: 0.1 },
    },
    { estimatedPostTokens: 1500 }
  );
  assert.equal(resUnderBudget.decisions[0].action, 'keep_at_tail', 'tail already <=1500 must stay untouched');
});

test('v0.5.14-A: combined volatile suffix budgeting (post+active+deferred) and content-part array tokens keep tailTok <= 1500', async () => {
  const txt = (tok, head, ch = 'a') => {
    const need = Math.max(0, Math.floor(tok * 3.8) - head.length - 1);
    return `${head}\n${ch.repeat(need)}`;
  };
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };

  const makeLowConfLayout = (counter) => async (params) => {
    counter.calls += 1;
    return evaluateTailLayoutWithJev({
      ...params,
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const answers = {};
        for (const [i] of body.state.slots.entries()) {
          answers[`s${i}_action`] = { choice: 'keep_at_tail', confidence: 0.4 };
          answers[`s${i}_role`] = { choice: 'system', confidence: 0.85 };
          answers[`s${i}_recency`] = { noul: 0.1 };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
      },
    });
  };

  const runCase = async ({
    preChat = [],
    hist,
    post,
    lorebookEntries = [],
    cfg = {},
  }) => {
    const counter = { calls: 0 };
    const raw = [sys(txt(2000, 'System prompt', 's')), ...preChat, NEW_CHAT, ...hist, ...post];
    const ids = new Set(hist.map((m) => m.memo));
    const res = await processRequestTurn({
      scopeKey: 's_v0514_a',
      currRawMessages: raw,
      prevScopeState: null,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      lorebookEntries,
      lorebookCatalogLoaded: lorebookEntries.length > 0,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        storeTurnFingerprints: new Set(hist.map((m) => `${m.role}\0${m.content}`)),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: lorebookEntries.length > 0,
        lorebookPoolEnabled: false,
        insertPosition: 'before_last_user',
        ...cfg,
      },
      apiKey: 'sk-or-v1-v0514',
      evaluateTailLayoutFn: makeLowConfLayout(counter),
      nowMs: 10_000,
    });
    return { res, calls: counter.calls };
  };

  const baseHist = [
    { role: 'user', content: 'hi there', memo: 'm0', removable: true },
    { role: 'assistant', content: 'hello back', memo: 'm1', removable: true },
    { role: 'user', content: txt(20, 'active user turn'), memo: 'm2', removable: true },
  ];
  const activeLoreText = txt(592, '[World Lore Entry]');
  const loreEntry = { id: 'lore-world', key: 'world', comment: 'World Lore', content: activeLoreText, alwaysActive: false };

  // 1. 1,480 post + ~592 active lorebook + ~20 deferred user (candidate=800 < 1200, post=1480 <= 1500, total > 2000)
  const postWithPin = [
    sys(txt(800, 'Unlocked card A')),
    { role: 'user', content: txt(680, 'Pinned card B'), cachePoint: true },
  ];
  const rCombined = await runCase({
    preChat: [sys(activeLoreText, { removable: true, memo: 'lorebook' })],
    hist: baseHist,
    post: postWithPin,
    lorebookEntries: [loreEntry],
  });
  assert.equal(rCombined.calls, 1, 'combined volatile suffix > 1500 must trigger Call #1 even when candidate < 1200');
  assert.ok(rCombined.res.diag.activeTok >= 550, `activeTok=${rCombined.res.diag.activeTok} must reflect active lorebook`);
  assert.ok(rCombined.res.diag.deferredTok >= 15, `deferredTok=${rCombined.res.diag.deferredTok} must reflect deferred user`);
  assert.ok(rCombined.res.diag.tailTok <= 1500, `combined tailTok=${rCombined.res.diag.tailTok} must stay <= 1500`);

  // 2. Exact same 1,480 post WITHOUT active lorebook must skip Call #1 (0 calls, no unnecessary overhead)
  const rPostOnly = await runCase({
    hist: baseHist,
    post: postWithPin,
    lorebookEntries: [],
  });
  assert.equal(rPostOnly.calls, 0, 'post <= 1500 with candidate < 1200 and no active lorebook must skip Call #1');
  assert.ok(rPostOnly.res.diag.tailTok <= 1500);

  // 3. Pinned OpenAI content-part array (~1,100 tok) + unlocked sys(1,100 tok) = 2,200 tok must trigger Call #1
  const rArrayPin = await runCase({
    hist: baseHist,
    post: [
      sys(txt(1100, 'Unlocked static card')),
      { role: 'user', content: [{ type: 'text', text: txt(1100, 'Pinned array part') }], cachePoint: true },
    ],
  });
  assert.equal(rArrayPin.calls, 1, 'pinned content-part array tokens must count toward total volatile budget');
  assert.ok(rArrayPin.res.diag.tailTok <= 1500, `array-pin tailTok=${rArrayPin.res.diag.tailTok} must stay <= 1500`);

  // 4. Heavy deferred user (~810 tok) + active lorebook (~236 tok) + 1,480 post -> budget deducts BOTH active & deferred
  const smallLoreText = txt(236, '[Short Lore]');
  const smallLore = { id: 'lore-short', key: 'short', comment: 'Short Lore', content: smallLoreText, alwaysActive: false };
  const heavyUserHist = [
    { role: 'user', content: 'hi there', memo: 'm0', removable: true },
    { role: 'assistant', content: 'hello back', memo: 'm1', removable: true },
    { role: 'user', content: txt(810, 'Long deferred user prompt'), memo: 'm2', removable: true },
  ];
  const rHeavyDefer = await runCase({
    preChat: [sys(smallLoreText, { removable: true, memo: 'lorebook' })],
    hist: heavyUserHist,
    post: [sys(txt(600, 'Card 1')), sys(txt(500, 'Card 2')), sys(txt(380, 'Card 3'))],
    lorebookEntries: [smallLore],
  });
  assert.equal(rHeavyDefer.calls, 1);
  assert.ok(rHeavyDefer.res.diag.deferredTok >= 800);
  assert.ok(rHeavyDefer.res.diag.tailTok <= 1500, `heavy-defer tailTok=${rHeavyDefer.res.diag.tailTok} must stay <= 1500`);
});

test('v0.5.14-B: carried rebase (implicit_ttl_expired, history_cutoff, change_ratio_exceeded) dynamically freezes newly heavy cards with 0 extra layout calls', async () => {
  const txt = (tok, head, ch = 'a') => {
    const need = Math.max(0, Math.floor(tok * 3.8) - head.length - 1);
    return `${head}\n${ch.repeat(need)}`;
  };
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };

  const makeMockDiff = () => async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.9,
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.1,
      priorityScore: 1,
    })),
  });

  const makeLayoutFn = (counter) => async (params) => {
    counter.calls += 1;
    return evaluateTailLayoutWithJev({
      ...params,
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const answers = {};
        for (const [i, s] of body.state.slots.entries()) {
          const isBase = s.negOffsetFromEnd === 3;
          answers[`s${i}_action`] = {
            choice: isBase ? 'freeze_base_and_diff' : 'keep_at_tail',
            confidence: 0.9,
          };
          answers[`s${i}_role`] = { choice: 'system', confidence: 0.9 };
          answers[`s${i}_recency`] = { noul: isBase ? 0.1 : 0.9 };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
      },
    });
  };

  const makeHist = (count, turnTok = 120) =>
    Array.from({ length: count }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: txt(turnTok, `history turn ${i}`),
      memo: `m${i}`,
      removable: true,
    }));

  const newHeavyCard = () => sys(txt(3966, 'NewlyAppearedSummaryCard'));

  for (const mode of ['implicit_ttl_expired', 'history_cutoff', 'change_ratio_exceeded']) {
    const counter = { calls: 0 };
    const layout = makeLayoutFn(counter);
    const diffFn = makeMockDiff();
    const baseHist = makeHist(mode === 'history_cutoff' ? 19 : 5, mode === 'history_cutoff' ? 500 : 120);
    const basePost = [
      sys(txt(2200, 'BaseFrozenCard')),
      sys(txt(600, 'SmallKeptA')),
      sys(txt(500, 'SmallKeptB')),
    ];
    const baseSys = txt(1800, 'Core System Prompt', 's');

    const run = ({ raw, hist, allIds = null, prev, nowMs, cfg = {}, hostContextBudget = 0 }) => {
      const ids = allIds || new Set(hist.map((m) => m.memo));
      return processRequestTurn({
        scopeKey: `s_v0514_b_${mode}`,
        currRawMessages: raw,
        prevScopeState: prev,
        chatMessageIds: ids,
        liveChatMessageIds: ids,
        hostContextBudget,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          storeTurnFingerprints: new Set(hist.map((m) => `${m.role}\0${m.content}`)),
        },
        settings: {
          ...DEFAULT_SETTINGS,
          debugLogging: true,
          dynamicLorebookIsolation: false,
          ...cfg,
        },
        apiKey: 'sk-or-v1-v0514',
        evaluateTailLayoutFn: layout,
        evaluateJevFn: diffFn,
        nowMs,
      });
    };

    const r0 = await run({
      raw: [sys(baseSys), NEW_CHAT, ...baseHist, ...basePost],
      hist: baseHist,
      prev: null,
      nowMs: 10_000,
      cfg: mode === 'implicit_ttl_expired' ? { implicitTtlSeconds: 300 } : {},
      hostContextBudget: mode === 'history_cutoff' ? 24000 : 0,
    });
    assert.equal(r0.outcome, 'baseline_created');
    assert.equal(counter.calls, 1);
    assert.ok(r0.diag.tailTok <= 1500);

    let prevState = r0.nextScopeState;
    let curHist = baseHist;
    let curBaseFrozen = basePost[0];

    // For implicit_ttl_expired, first accumulate 1 ledger turn (since TTL reset fires only when accumulated delta exists)
    if (mode === 'implicit_ttl_expired') {
      curHist = [
        ...baseHist,
        { role: 'assistant', content: txt(120, 'reply 0'), memo: 'm_pre_a', removable: true },
        { role: 'user', content: txt(120, 'user 0'), memo: 'm_pre_u', removable: true },
      ];
      curBaseFrozen = sys(`${basePost[0].content}\nEpisode 1 added.`);
      const rMid = await run({
        raw: [sys(baseSys), NEW_CHAT, ...curHist, curBaseFrozen, basePost[1], basePost[2]],
        hist: curHist,
        prev: prevState,
        nowMs: 20_000,
        cfg: { implicitTtlSeconds: 300 },
      });
      assert.equal(rMid.prefixPreserved, true);
      prevState = rMid.nextScopeState;
    }

    // Rebase turn triggers the specific carried-rebase reason while introducing a new 3,966-tok card
    let nextHist = [
      ...curHist,
      { role: 'assistant', content: txt(120, 'reply 1'), memo: 'm_t1_a', removable: true },
      { role: 'user', content: txt(120, 'user 1'), memo: 'm_t1_u', removable: true },
    ];
    const allIds1 = new Set(nextHist.map((m) => m.memo));
    let nextSys = baseSys;
    if (mode === 'history_cutoff') {
      // Simulate host sliding oldest 2 turns out of the window while they remain in chat.message store
      nextHist = nextHist.slice(2);
    } else if (mode === 'change_ratio_exceeded') {
      nextSys = txt(1800, 'Completely Rewritten System Prompt', 'z');
    }

    const r1 = await run({
      raw: [sys(nextSys), NEW_CHAT, ...nextHist, curBaseFrozen, newHeavyCard(), basePost[1], basePost[2]],
      hist: nextHist,
      allIds: allIds1,
      prev: prevState,
      nowMs: mode === 'implicit_ttl_expired' ? 500_000 : 20_000,
      cfg: mode === 'implicit_ttl_expired' ? { implicitTtlSeconds: 300 } : {},
      hostContextBudget: mode === 'history_cutoff' ? 24000 : 0,
    });
    assert.equal(r1.outcome, 'auto_rebase', `${mode}: expected auto_rebase`);
    assert.equal(r1.reason, mode, `${mode}: expected reason=${mode}, got ${r1.reason}`);
    assert.equal(counter.calls, 1, `${mode}: carried rebase must use 0 extra Call #1 layout calls`);
    assert.ok(r1.diag.tailTok <= 1500, `${mode}: rebase tailTok=${r1.diag.tailTok} must stay <= 1500`);
    assert.ok((r1.diag.newlyDynamicFrozen || 0) >= 1, `${mode}: newlyDynamicFrozen must report dynamic freeze`);
    assert.equal(
      r1.diag.preChatCount,
      r1.nextScopeState.frozenPreChat.length,
      `${mode}: preChatCount diag must match new frozenPreChat length`
    );
    const copies1 = r1.messages.filter((m) => String(m.content || '').includes('NewlyAppearedSummaryCard')).length;
    assert.equal(copies1, 1, `${mode}: newly frozen card must appear exactly once on rebase turn`);

    // Turn 2 continues cleanly with prefix preserved and still 1 copy
    const turn2Hist = [
      ...nextHist,
      { role: 'assistant', content: txt(120, 'reply 2'), memo: 'm_t2_a', removable: true },
      { role: 'user', content: txt(120, 'user 2'), memo: 'm_t2_u', removable: true },
    ];
    const allIds2 = new Set([...allIds1, 'm_t2_a', 'm_t2_u']);
    const r2 = await run({
      raw: [sys(nextSys), NEW_CHAT, ...turn2Hist, curBaseFrozen, newHeavyCard(), basePost[1], basePost[2]],
      hist: turn2Hist,
      allIds: allIds2,
      prev: r1.nextScopeState,
      nowMs: mode === 'implicit_ttl_expired' ? 510_000 : 30_000,
      cfg: mode === 'implicit_ttl_expired' ? { implicitTtlSeconds: 300 } : {},
      hostContextBudget: mode === 'history_cutoff' ? 24000 : 0,
    });
    assert.equal(r2.prefixPreserved, true, `${mode}: turn 2 after carried rebase must preserve prefix`);
    assert.ok(r2.diag.tailTok <= 1500, `${mode}: turn 2 tailTok=${r2.diag.tailTok} must stay <= 1500`);
    const copies2 = r2.messages.filter((m) => String(m.content || '').includes('NewlyAppearedSummaryCard')).length;
    assert.equal(copies2, 1, `${mode}: turn 2 must still have exactly 1 copy`);
  }
});

test('v0.5.14-C: mid-epoch budgetHash eligibility freezes growing or lorebook-pushed low-risk system cards while rejecting unsafe/rewritten cards', async () => {
  const txt = (tok, head, ch = 'a') => {
    const need = Math.max(0, Math.floor(tok * 3.8) - head.length - 1);
    return `${head}\n${ch.repeat(need)}`;
  };
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };

  const makeLayoutFn = () => async (params) =>
    evaluateTailLayoutWithJev({
      ...params,
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const answers = {};
        for (const [i, s] of body.state.slots.entries()) {
          if (s.negOffsetFromEnd === 3) {
            answers[`s${i}_action`] = { choice: 'freeze_base_and_diff', confidence: 0.9 };
            answers[`s${i}_role`] = { choice: 'system', confidence: 0.9 };
            answers[`s${i}_recency`] = { noul: 0.1 };
          } else if (s.negOffsetFromEnd === 2) {
            // Qualified low-risk keep_at_tail -> gets budgetHash when kept under budget!
            answers[`s${i}_action`] = { choice: 'keep_at_tail', confidence: 0.4 };
            answers[`s${i}_role`] = { choice: 'system', confidence: 0.85 };
            answers[`s${i}_recency`] = { noul: 0.15 };
          } else {
            // High-confidence, high-recency keep_at_tail -> must NEVER get budgetHash
            answers[`s${i}_action`] = { choice: 'keep_at_tail', confidence: 0.88 };
            answers[`s${i}_role`] = { choice: 'system', confidence: 0.85 };
            answers[`s${i}_recency`] = { noul: 0.85 };
          }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
      },
    });

  // 1. Mid-epoch growth of qualified keep_at_tail system card (520 -> 1,150 tok, total ~2,110 -> <= 1,500)
  const growBase = txt(520, 'GrowingNotesCard');
  const highConfCard = txt(960, 'HighRecencyGuide');
  const hist0 = [
    { role: 'user', content: 'turn 0', memo: 'm0', removable: true },
    { role: 'assistant', content: 'resp 0', memo: 'm1', removable: true },
    { role: 'user', content: 'turn 1', memo: 'm2', removable: true },
  ];
  const ids0 = new Set(hist0.map((m) => m.memo));
  const r0 = await processRequestTurn({
    scopeKey: 's_v0514_c_grow',
    currRawMessages: [
      sys(txt(2000, 'System', 's')),
      NEW_CHAT,
      ...hist0,
      sys(txt(2000, 'BaseFrozen')),
      sys(growBase),
      sys(highConfCard),
    ],
    prevScopeState: null,
    chatMessageIds: ids0,
    liveChatMessageIds: ids0,
    chatMeta: { allChatIds: ids0, storeMessageCount: ids0.size },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0514',
    evaluateTailLayoutFn: makeLayoutFn(),
    nowMs: 10_000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.ok(r0.diag.tailTok <= 1500);
  const growSlot = r0.nextScopeState.tailPlan.slots.find((s) => s.negOffset === 2);
  const highSlot = r0.nextScopeState.tailPlan.slots.find((s) => s.negOffset === 1);
  assert.ok(growSlot?.budgetHash, 'qualified low-risk system keep_at_tail must persist budgetHash');
  assert.equal(highSlot?.budgetHash, undefined, 'high-conf/recency keep_at_tail must NOT persist budgetHash');

  const hist1 = [
    ...hist0,
    { role: 'assistant', content: 'resp 1', memo: 'm3', removable: true },
    { role: 'user', content: 'turn 2', memo: 'm4', removable: true },
  ];
  const ids1 = new Set(hist1.map((m) => m.memo));
  const grownCard = `${growBase}\n${txt(630, 'Appended details', 'b')}`;
  const r1 = await processRequestTurn({
    scopeKey: 's_v0514_c_grow',
    currRawMessages: [
      sys(txt(2000, 'System', 's')),
      NEW_CHAT,
      ...hist1,
      sys(txt(2000, 'BaseFrozen')),
      sys(grownCard),
      sys(highConfCard),
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    chatMeta: { allChatIds: ids1, storeMessageCount: ids1.size },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0514',
    evaluateTailLayoutFn: makeLayoutFn(),
    nowMs: 20_000,
  });
  assert.equal(r1.prefixPreserved, true);
  assert.equal(r1.diag.dynamicFrozenSlots, 1, 'qualified growing card must dynamically freeze via budgetHash');
  assert.ok(r1.diag.tailTok <= 1500, `growing tailTok=${r1.diag.tailTok} must stay <= 1500`);

  // 1b. Rewritten-body card sharing only heading MUST NOT match budgetHash!
  const rewrittenSameHeading = `GrowingNotesCard\n${'z'.repeat(grownCard.length)}`;
  const rRewritten = await processRequestTurn({
    scopeKey: 's_v0514_c_grow',
    currRawMessages: [
      sys(txt(2000, 'System', 's')),
      NEW_CHAT,
      ...hist1,
      sys(txt(2000, 'BaseFrozen')),
      sys(rewrittenSameHeading),
      sys(highConfCard),
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    chatMeta: { allChatIds: ids1, storeMessageCount: ids1.size },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0514',
    evaluateTailLayoutFn: makeLayoutFn(),
    nowMs: 20_000,
  });
  assert.equal(rRewritten.diag.dynamicFrozenSlots || 0, 0, 'rewritten body sharing only heading must NOT pass budgetHash');

  // 2. Mid-epoch lorebook activation pushes unchanged qualified card over combined 1,500 budget -> dynamically freezes
  const dynLoreText = txt(600, '[Activated Lore Entry]');
  const loreEntries = [{ id: 'lore-act', key: 'lore', comment: 'Activated Lore', content: dynLoreText, alwaysActive: false }];
  const unchangedQual = txt(890, 'StaticLowRiskCard');
  const smallHighConf = txt(560, 'SmallHighConf');
  const rl0 = await processRequestTurn({
    scopeKey: 's_v0514_c_lore',
    currRawMessages: [
      sys(txt(2000, 'System', 's')),
      NEW_CHAT,
      ...hist0,
      sys(txt(2000, 'BaseFrozen')),
      sys(unchangedQual),
      sys(smallHighConf),
    ],
    prevScopeState: null,
    chatMessageIds: ids0,
    liveChatMessageIds: ids0,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    chatMeta: { allChatIds: ids0, storeMessageCount: ids0.size },
    settings: {
      ...DEFAULT_SETTINGS,
      debugLogging: true,
      dynamicLorebookIsolation: true,
      lorebookPoolEnabled: false,
      insertPosition: 'before_last_user',
    },
    apiKey: 'sk-or-v1-v0514',
    evaluateTailLayoutFn: makeLayoutFn(),
    nowMs: 10_000,
  });
  assert.equal(rl0.outcome, 'baseline_created');
  assert.ok(rl0.diag.tailTok <= 1500);

  const rl1 = await processRequestTurn({
    scopeKey: 's_v0514_c_lore',
    currRawMessages: [
      sys(txt(2000, 'System', 's')),
      sys(dynLoreText, { removable: true, memo: 'lorebook' }),
      NEW_CHAT,
      ...hist1,
      sys(txt(2000, 'BaseFrozen')),
      sys(unchangedQual),
      sys(smallHighConf),
    ],
    prevScopeState: rl0.nextScopeState,
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    chatMeta: { allChatIds: ids1, storeMessageCount: ids1.size },
    settings: {
      ...DEFAULT_SETTINGS,
      debugLogging: true,
      dynamicLorebookIsolation: true,
      lorebookPoolEnabled: false,
      insertPosition: 'before_last_user',
    },
    apiKey: 'sk-or-v1-v0514',
    evaluateTailLayoutFn: makeLayoutFn(),
    nowMs: 20_000,
  });
  assert.equal(rl1.prefixPreserved, true);
  assert.equal(rl1.diag.dynamicFrozenSlots, 1, 'lorebook activation pushing combined tail > 1500 must freeze qualified card');
  assert.ok(rl1.diag.tailTok <= 1500, `lorebook-pushed tailTok=${rl1.diag.tailTok} must stay <= 1500`);

  // 3. Direct safety gate checks on budgetEligible (partial response, conf=0.65, recency=0.36, role=user, pinned card)
  const makeCand = (negOffset, role, estimatedTokens) => ({
    slotIdx: 10 - negOffset,
    negOffset,
    role,
    chars: estimatedTokens * 4,
    estimatedTokens,
    isStatic: false,
    singleTurnBaseline: true,
    lockedKeepAtTail: false,
    currContent: txt(estimatedTokens, `slot${negOffset}`),
  });
  const evalDirect = (cands, answers) =>
    evaluateTailLayoutWithJev({
      candidateSlots: cands,
      contextInfo: {
        totalMessages: 20,
        postCount: 10,
        estimatedPostTokens: 1200, // under 1500 budget so kept at tail
        postBudgetTokens: 1500,
        singleTurnBaseline: true,
      },
      apiKey: 'sk-or-v1-v0514',
      settings: DEFAULT_SETTINGS,
      fetchFn: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ answers }) }),
    });

  const resGates = await evalDirect(
    [
      makeCand(8, 'system', 300), // eligible: conf=0.64, recency=0.35, role=system
      makeCand(7, 'system', 300), // conf=0.65 -> rejected
      makeCand(6, 'system', 300), // recency=0.36 -> rejected
      makeCand(5, 'user', 300),   // role=user (even with hoistRole=system) -> rejected
    ],
    {
      s0_action: { choice: 'keep_at_tail', confidence: 0.64 },
      s0_role: { choice: 'system', confidence: 0.8 },
      s0_recency: { noul: 0.35 },
      s1_action: { choice: 'keep_at_tail', confidence: 0.65 },
      s1_role: { choice: 'system', confidence: 0.8 },
      s1_recency: { noul: 0.1 },
      s2_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s2_role: { choice: 'system', confidence: 0.8 },
      s2_recency: { noul: 0.36 },
      s3_action: { choice: 'keep_at_tail', confidence: 0.4 },
      s3_role: { choice: 'system', confidence: 0.8 },
      s3_recency: { noul: 0.1 },
    }
  );
  assert.deepEqual(
    resGates.decisions.map((d) => Boolean(d.budgetEligible)),
    [true, false, false, false],
    'only complete low-conf (<0.65) low-recency (<=0.35) system slots may receive budgetEligible'
  );

  const resPartial = await evalDirect([makeCand(8, 'system', 300)], {
    s0_action: { choice: 'keep_at_tail', confidence: 0.4 },
    s0_role: { choice: 'system', confidence: 0.8 },
    s0_recency: { noul: null },
  });
  assert.equal(Boolean(resPartial.decisions[0].budgetEligible), false, 'partial response must NOT set budgetEligible');

  // Pinned card with budgetHash must never dynamically freeze
  const pinnedRaw = [{ role: 'system', content: growBase, cachePoint: true }];
  const pinnedDyn = freezeHeavyKeptTailSlots(
    pinnedRaw,
    { keptPostMessages: pinnedRaw, keptOriginalIndices: [0], keptEstimatedTokens: 520 },
    {
      activeTailPlan: { slots: [{ ...growSlot, slotIdx: 0, negOffset: 1 }] },
      activeFrozenTailSlots: [],
      deadzoneBudgetTokens: 100,
    }
  );
  assert.equal(pinnedDyn.changed, false, 'cachePoint pinned card must never dynamically freeze even with budgetHash');
});

test('v0.5.14-D: dynamic-only frozen slot survives disappearance and reactivates unchanged via baseline_ref with 0 Jev calls and 0 duplication', async () => {
  const txt = (tok, head, ch = 'a') => {
    const need = Math.max(0, tok * 4 - head.length - 1);
    return `${head}\n${ch.repeat(need)}`;
  };
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };
  const dynCardText = txt(3966, 'DynamicOnlySummaryCard');
  const smallTailText = txt(200, 'TinyTailNote');

  for (const withOtherPost of [true, false]) {
    let prev = null;
    let jevDiffCalls = 0;
    let jevLayoutCalls = 0;

    const runTurn = async (turn, includeDynCard) => {
      const hist = Array.from({ length: 3 + 2 * turn }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: `turn msg ${i}`,
        memo: `m${i}`,
        removable: true,
      }));
      const post = [
        ...(includeDynCard ? [sys(dynCardText)] : []),
        ...(withOtherPost ? [sys(smallTailText)] : []),
      ];
      const ids = new Set(hist.map((m) => m.memo));
      const res = await processRequestTurn({
        scopeKey: `s_v0514_d_${withOtherPost ? 'with_post' : 'empty_post'}`,
        currRawMessages: [sys(txt(2000, 'System', 's')), NEW_CHAT, ...hist, ...post],
        prevScopeState: prev,
        chatMessageIds: ids,
        liveChatMessageIds: ids,
        chatMeta: { allChatIds: ids, storeMessageCount: ids.size },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
        apiKey: 'sk-or-v1-v0514',
        evaluateTailLayoutFn: async () => {
          jevLayoutCalls += 1;
          return { ok: true, callCount: 1, decisions: [] };
        },
        evaluateJevFn: async ({ hunks }) => {
          jevDiffCalls += 1;
          return {
            ok: true,
            callCount: 1,
            decisions: hunks.map((h) => ({
              hunkId: h.id,
              action: 'ignore_keep_frozen',
              actionConfidence: 0.9,
              boundaryLevel: h.candidates?.[0]?.level || 'L4_message',
              sourceCategory: 'memory_summary',
              contradictionProb: 0.1,
              priorityScore: 1,
            })),
          };
        },
        nowMs: 10_000 * (turn + 1),
      });
      prev = res.nextScopeState;
      return res;
    };

    // Turn 0: no baseline frozen slots (small/empty post -> 0 Call #1)
    const r0 = await runTurn(0, false);
    assert.equal(r0.outcome, 'baseline_created');
    assert.equal(jevLayoutCalls, 0);

    // Turn 1: 3,966-tok card appears -> dynamically append-frozen
    const r1 = await runTurn(1, true);
    assert.equal(r1.prefixPreserved, true);
    assert.equal(r1.diag.dynamicFrozenSlots, 1);
    assert.ok(r1.diag.tailTok <= 1500);
    assert.equal(
      r1.messages.filter((m) => String(m.content || '').includes('DynamicOnlySummaryCard')).length,
      1
    );
    const layoutCallsAfterT1 = jevLayoutCalls;

    // Turn 2: dynamic-only card disappears -> tailPlan & frozenTailSlots stay tracked!
    const r2 = await runTurn(2, false);
    assert.equal(r2.prefixPreserved, true, `withOtherPost=${withOtherPost}: turn 2 must preserve prefix`);
    assert.equal(r2.nextScopeState.frozenTailSlots.length, 1, `withOtherPost=${withOtherPost}: frozen slot tracking must survive absence`);
    assert.equal(jevLayoutCalls, layoutCallsAfterT1, `withOtherPost=${withOtherPost}: turn 2 absence must use 0 extra layout calls`);

    // Turn 3: card returns unchanged -> reactivated via baseline_ref with 0 extra Jev calls and EXACTLY 1 full copy!
    const diffCallsBeforeReturn = jevDiffCalls;
    const r3 = await runTurn(3, true);
    assert.equal(r3.prefixPreserved, true, `withOtherPost=${withOtherPost}: turn 3 return must preserve prefix`);
    assert.notEqual(r3.outcome, 'auto_rebase');
    assert.equal(jevDiffCalls, diffCallsBeforeReturn, `withOtherPost=${withOtherPost}: unchanged return must use 0 Jev diff calls`);
    assert.equal(jevLayoutCalls, layoutCallsAfterT1, `withOtherPost=${withOtherPost}: unchanged return must use 0 extra layout calls`);
    assert.ok(r3.diag.tailTok <= 1500, `withOtherPost=${withOtherPost}: return tailTok=${r3.diag.tailTok} must stay <= 1500`);
    const fullCopies = r3.messages.filter((m) => String(m.content || '').includes(dynCardText)).length;
    assert.equal(fullCopies, 1, `withOtherPost=${withOtherPost}: returning dynamic card must have exactly 1 full copy (no duplication!)`);
    assert.ok(
      r3.messages.some((m) => String(m.content || '').includes('<turn_context_updates') && String(m.content || '').includes('Baseline-Slot-')),
      `withOtherPost=${withOtherPost}: unchanged return must emit compact baseline_ref reactivation`
    );
  }
});

test('v0.5.14-E: rescued markerless active user across 3 consecutive turns with before_last_user lorebook deferral never duplicates or pollutes postTok', async () => {
  const txt = (tok, head, ch = 'a') => {
    const need = Math.max(0, tok * 4 - head.length - 1);
    return `${head}\n${ch.repeat(need)}`;
  };
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };
  const loreText = txt(300, '[Rescued Room Lore]');
  const loreEntries = [{ id: 'lore-rescued', key: 'rescued', comment: 'Rescued Lore', content: loreText, alwaysActive: false }];
  const smallPost = sys(txt(120, 'Footer instruction'));

  for (const useMemoOnOldTurns of [true, false]) {
    let prev = null;
    const storeTurns = [
      { id: 'u0', role: 'user', data: 'First user line in store' },
      { id: 'a0', role: 'assistant', data: 'First assistant response' },
    ];

    for (let turn = 0; turn < 3; turn++) {
      const activeUserId = `u_${turn + 1}`;
      const activeUserText = `Rescued active user input turn ${turn + 1} unique text`;
      if (turn > 0) {
        storeTurns.push({ id: `a_${turn}`, role: 'assistant', data: `Assistant reply ${turn}` });
      }
      const priorMessages = storeTurns.map((t) => ({
        role: t.role,
        content: t.data,
        ...(useMemoOnOldTurns ? { memo: t.id } : {}),
        removable: true,
      }));
      // Newly submitted active user has NO memo and NO removable (stripped by wrapper/template)
      const activeUserMsg = { role: 'user', content: activeUserText };
      storeTurns.push({ id: activeUserId, role: 'user', data: activeUserText });

      const ids = new Set(storeTurns.map((t) => t.id));
      const res = await processRequestTurn({
        scopeKey: `s_v0514_e_${useMemoOnOldTurns ? 'memo' : 'removable'}`,
        currRawMessages: [
          sys(txt(2000, 'System', 's')),
          sys(loreText, { removable: true, memo: 'lorebook' }),
          NEW_CHAT,
          ...priorMessages,
          activeUserMsg,
          smallPost,
        ],
        prevScopeState: prev,
        chatMessageIds: ids,
        liveChatMessageIds: ids,
        lorebookEntries: loreEntries,
        lorebookCatalogLoaded: true,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          lastActiveUserData: activeUserText,
          lastActiveUserChatId: activeUserId,
          storeTurnFingerprints: new Set(storeTurns.map((t) => `${t.role}\0${t.data}`)),
        },
        settings: {
          ...DEFAULT_SETTINGS,
          debugLogging: true,
          dynamicLorebookIsolation: true,
          lorebookPoolEnabled: false,
          insertPosition: 'before_last_user',
        },
        apiKey: 'sk-or-v1-v0514',
        nowMs: 10_000 * (turn + 1),
      });

      if (turn === 0) {
        assert.equal(res.outcome, 'baseline_created');
      } else {
        assert.equal(
          res.prefixPreserved,
          true,
          `useMemo=${useMemoOnOldTurns} turn=${turn} must preserve prefix (got ${res.outcome}/${res.reason})`
        );
      }
      // Every user turn submitted so far must appear EXACTLY ONCE in outbound messages!
      for (const t of storeTurns) {
        if (t.role !== 'user') continue;
        const count = res.messages.filter((m) => String(m.content || '') === t.data).length;
        assert.equal(
          count,
          1,
          `useMemo=${useMemoOnOldTurns} turn=${turn} user "${t.id}" appeared ${count} times (expected 1)`
        );
      }
      // Rescued active user must NOT leak into postTok (only smallPost ~120 tok is in post)
      assert.ok(
        res.diag.postTok < 200,
        `useMemo=${useMemoOnOldTurns} turn=${turn} postTok=${res.diag.postTok} must not include rescued active user`
      );
      prev = res.nextScopeState;
    }

    // Also verify a ledger-creating relocation on Turn 1 never triggers false ledger_turn_evicted on Turn 2+!
    let prevReloc = null;
    const relocTurns = [
      { id: 'ru0', role: 'user', data: 'Reloc base user' },
      { id: 'ra0', role: 'assistant', data: 'Reloc base assistant' },
    ];
    for (let turn = 0; turn < 4; turn++) {
      const activeId = `ru_${turn + 1}`;
      const activeText = `Reloc rescued input turn ${turn + 1}`;
      if (turn > 0) relocTurns.push({ id: `ra_${turn}`, role: 'assistant', data: `Reloc reply ${turn}` });
      const priorMsgs = relocTurns.map((t) => ({
        role: t.role,
        content: t.data,
        ...(useMemoOnOldTurns ? { memo: t.id } : {}),
        removable: true,
      }));
      relocTurns.push({ id: activeId, role: 'user', data: activeText });
      const ids = new Set(relocTurns.map((t) => t.id));
      const res = await processRequestTurn({
        scopeKey: `s_v0514_e_reloc_${useMemoOnOldTurns ? 'memo' : 'removable'}`,
        currRawMessages: [
          sys(txt(2000, 'System', 's')),
          sys(`[Memory]\nLocation: town\n${turn === 0 ? 'Snowy morning.' : 'Sunny afternoon.'}`),
          NEW_CHAT,
          ...priorMsgs,
          { role: 'user', content: activeText },
          smallPost,
        ],
        prevScopeState: prevReloc,
        chatMessageIds: ids,
        liveChatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          lastActiveUserData: activeText,
          lastActiveUserChatId: activeId,
          storeTurnFingerprints: new Set(relocTurns.map((t) => `${t.role}\0${t.data}`)),
        },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
        apiKey: 'sk-or-v1-v0514',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
            sourceCategory: 'memory_summary',
            contradictionProb: 0.1,
            priorityScore: 1,
          })),
        }),
        nowMs: 10_000 * (turn + 1),
      });
      if (turn > 0) {
        assert.equal(
          res.prefixPreserved,
          true,
          `reloc useMemo=${useMemoOnOldTurns} turn=${turn} must preserve prefix (got ${res.outcome}/${res.reason})`
        );
      }
      prevReloc = res.nextScopeState;
    }
  }
});

test('v0.5.15-A: unevaluated top-8 overflow system cards dynamically freeze (new & legacy plans) while preserving explicit keeps, user cards, pins, and carried rebases', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const usr = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };
  const card = (i, tok) => `Card_${i}\n${String.fromCharCode(65 + (i % 26)).repeat(Math.max(1, Math.floor(tok * 3.8) - 8))}`;

  // 25 native post messages mirroring the reported large-preset room:
  // 0..5: 6 evaluated 800-tok system freezes -> baseline frozen
  // 6:    1 evaluated 800-tok explicit keep -> retained
  // 7:    1 evaluated 800-tok missing-answer partial fallback (actionConfidence: 0) -> retained
  // 8..13: 6 unevaluated >=400-tok system cards (659, 602, 591, 424, 487, 468) -> dynamically frozen!
  // 14..17: 4 unevaluated <400-tok system cards (318, 343, 343, 328) -> retained
  // 18:   1 unevaluated 562-tok user card -> retained (system-only guard)
  // 19:   1 locked 480-tok assistant_tail_card -> retained
  // 20:   1 cache_control pinned 740-tok system card -> retained
  // 21..24: 4 tiny cards (3, 4, 4, 26) -> retained
  const post = [
    ...Array.from({ length: 8 }, (_, i) => sys(card(i, 800))),
    ...[659, 602, 591, 424, 487, 468, 318, 343, 343, 328].map((n, i) => sys(card(i + 8, n))),
    usr(card(18, 562)),
    bot(card(19, 480)),
    sys(card(20, 740), { cache_control: { type: 'ephemeral' } }),
    ...[3, 4, 4, 26].map((n, i) => usr(card(21 + i, n))),
  ];

  let layoutCalls = 0;
  const evalLayout = (params) =>
    evaluateTailLayoutWithJev({
      ...params,
      fetchFn: async (_url, req) => {
        layoutCalls += 1;
        const slots = JSON.parse(req.body).state.slots;
        assert.equal(slots.length, 8, 'Call #1 must evaluate top 8 candidates');
        const answers = {};
        slots.forEach((s, i) => {
          assert.equal(s.slotIndexInPost, i);
          if (i === 7) return; // partial/missing answer -> actionConfidence: 0, NOT unevaluated
          answers[`s${i}_action`] = {
            choice: i < 6 ? 'freeze_base_and_diff' : 'keep_at_tail',
            confidence: 0.94,
          };
          answers[`s${i}_role`] = { choice: 'system', confidence: 0.9 };
          answers[`s${i}_recency`] = { noul: i < 6 ? 0.1 : 0.8 };
        });
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
      },
    });

  const run = (turn, prev = null) => {
    const hist = Array.from({ length: 2 * turn + 3 }, (_, i) =>
      (i % 2 ? bot : usr)(`real turn ${i}`, { memo: `chat${i}`, removable: true })
    );
    const ids = new Set(hist.map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 'v0515-A',
      currRawMessages: [sys('root '.repeat(1200)), NEW_CHAT, ...hist, ...post],
      prevScopeState: prev,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      chatMeta: { allChatIds: ids, storeMessageCount: ids.size },
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
      apiKey: 'sk-or-v1-v0515',
      evaluateTailLayoutFn: evalLayout,
      nowMs: turn * 10_000 + 10_000,
    });
  };

  const base = await run(0);
  const plan = base.nextScopeState.tailPlan;
  assert.equal(plan.slots.length, 25);
  assert.equal(
    plan.slots.filter((s) => s.unevaluated).length,
    11,
    'all 11 unlocked unevaluated post slots outside top-8 (indices 8..18) must be marked unevaluated while tiny cards stay locked'
  );
  assert.equal(plan.slots[7].actionConfidence, 0, 'partial fallback slot must keep numeric confidence 0');
  assert.equal(plan.slots[7].unevaluated, undefined, 'evaluated partial fallback must NOT be marked unevaluated');
  assert.equal(plan.slots[19].locked, true, 'assistant_tail_card must stay locked');
  assert.equal(plan.slots[20].locked, true, 'cache_control card must stay locked');

  const verifyPostAndFrozen = (res, label) => {
    for (const m of post) {
      assert.equal(
        res.messages.filter((q) => q.content === m.content).length,
        1,
        `${label}: every post card must appear exactly once`
      );
    }
    const expectedKept = post.filter((_, i) => i === 6 || i === 7 || i >= 14).map((m) => m.content);
    assert.deepEqual(
      res.nextScopeState.lastPostMessages.map((m) => m.content),
      expectedKept,
      `${label}: exactly the 6 unevaluated >=400-tok system cards must freeze while explicit keeps, partial fallback, <400 cards, user card, assistant card, and pin remain`
    );
    assert.equal(res.nextScopeState.frozenTailSlots.length, 12, `${label}: 6 baseline + 6 dynamic = 12 frozen slots`);
  };

  for (const legacy of [false, true]) {
    const tag = legacy ? 'legacy-v0514-plan' : 'new-v0515-plan';
    const prev0 = structuredClone(base.nextScopeState);
    if (legacy) {
      for (const s of prev0.tailPlan.slots) delete s.unevaluated;
    }

    // Turn 1: dynamic freeze picks up all 6 unevaluated >=400-tok system cards
    const r1 = await run(1, prev0);
    assert.equal(r1.prefixPreserved, true, `${tag} turn 1: ${r1.reason}`);
    assert.equal(r1.diag.newlyDynamicFrozen, 6, `${tag} turn 1 must freeze exactly 6 cards`);
    verifyPostAndFrozen(r1, `${tag} turn 1`);

    // Turn 2: stable follow-up creates 0 duplicate dynamic freezes
    const r2 = await run(2, r1.nextScopeState);
    assert.equal(r2.prefixPreserved, true);
    assert.equal(r2.diag.newlyDynamicFrozen, undefined, `${tag} turn 2 must not re-freeze`);
    verifyPostAndFrozen(r2, `${tag} turn 2`);

    // Turn 3: later carried rebase after dynamic freeze preserves all 12 frozen cards
    const reb = structuredClone(r2.nextScopeState);
    reb.ledger.turns.push({ id: 'hidden-user', items: [], text: 'previous delta' });
    const r3 = await run(3, reb);
    assert.equal(r3.reason, 'ledger_turn_evicted');
    verifyPostAndFrozen(r3, `${tag} turn 3 carried rebase`);

    // Turn 4: turn after carried rebase stays stable with 12 frozen cards
    const r4 = await run(4, r3.nextScopeState);
    assert.equal(r4.prefixPreserved, true);
    verifyPostAndFrozen(r4, `${tag} turn 4 post-rebase`);

    // Immediate carried rebase directly from Turn 0 plan (before mid-epoch freeze) freezes all 6 in finish()!
    const imm = structuredClone(prev0);
    imm.ledger.turns.push({ id: 'hidden-user', items: [], text: 'previous delta' });
    const rImm = await run(1, imm);
    assert.equal(rImm.reason, 'ledger_turn_evicted');
    verifyPostAndFrozen(rImm, `${tag} immediate carried rebase`);
  }

  assert.equal(layoutCalls, 1, 'entire matrix must use only the initial Turn 0 Call #1 layout call');
});

test('v0.5.15-B: zero-PII ledgerEvict counters cover all eviction reasons on fast-path and full-diff resets with accurate pinnedSlidingTurns', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const usr = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const bot = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const NEW_CHAT = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };

  const hist0 = [
    usr('turn zero', { memo: 'm0', removable: true }),
    bot('reply zero', { memo: 'm1', removable: true }),
    usr('turn one', { memo: 'm2', removable: true }),
  ];
  const baseIds = new Set(['m0', 'm1', 'm2']);
  const baseSysText = 'System prompt base '.repeat(200);
  const footer = sys('Footer note');

  const r0 = await processRequestTurn({
    scopeKey: 'v0515-B',
    currRawMessages: [sys(baseSysText), NEW_CHAT, ...hist0, footer],
    prevScopeState: null,
    chatMessageIds: baseIds,
    liveChatMessageIds: baseIds,
    chatMeta: { allChatIds: baseIds, storeMessageCount: baseIds.size },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0515',
    nowMs: 10_000,
  });

  const hist1 = [
    ...hist0,
    bot('reply one', { memo: 'm3', removable: true }),
    usr('turn two', { memo: 'm4', removable: true }),
  ];
  const ids1 = new Set(['m0', 'm1', 'm2', 'm3', 'm4', 'm_in_store', 'm_disabled']);
  const disabledIds = new Set(['m_disabled']);

  // Build an outgoing state with 7 ledger turns spanning every category
  const makeStateForReason = (reasonKind) => {
    const st = structuredClone(r0.nextScopeState);
    // Inject recovered anon text into frozenSentPrefix so turn #7 is recovered by clean-growth recovery!
    st.frozenSentPrefix.push(usr('recovered anon delta block'));
    const extraItemForSurviving =
      reasonKind === 'ledger_ref_evicted'
        ? [{ mode: 'ref', contentLabel: 'T1-1' }]
        : reasonKind === 'ledger_replaces_evicted'
          ? [{ mode: 'update', contentLabel: 'T2-1', replaces: 'T1-1' }]
          : [{ mode: 'full', contentLabel: 'T2-1' }];
    st.ledger.turns = [
      // 1. Missing, pinned, enabled memo still in store (defines T1-1 for ref/replaces eviction tests)
      { id: 'm_in_store', pinnedToPrefix: true, items: [{ mode: 'full', contentLabel: 'T1-1' }], text: 'secret delta 1' },
      // 2. Missing, disabled memo still in store
      { id: 'm_disabled', items: [{ mode: 'full', contentLabel: 'T1-2' }], text: 'secret delta 2' },
      // 3. Missing memo absent from store
      { id: 'm_deleted', items: [{ mode: 'full', contentLabel: 'T1-3' }], text: 'secret delta 3' },
      // 4. Missing anonymous anchor (not in frozenSentPrefix)
      { id: 'anon:user:missinghash', items: [{ mode: 'full', contentLabel: 'T1-4' }], text: 'unrecoverable anon' },
      // 5. Missing index anchor
      { id: 'idx:99', items: [{ mode: 'full', contentLabel: 'T1-5' }], text: 'index anchor' },
      // 6. Surviving pinned memo (m2)
      { id: 'm2', pinnedToPrefix: true, items: extraItemForSurviving, text: 'surviving delta' },
      // 7. Anonymous anchor recovered from frozenSentPrefix on clean growth
      { id: 'anon:user:recovered', items: [{ mode: 'full', contentLabel: 'T1-7' }], text: 'recovered anon delta block' },
    ];
    return st;
  };

  for (const pathKind of ['fast_path', 'full_diff']) {
    for (const expectedReason of ['ledger_turn_evicted', 'ledger_ref_evicted', 'ledger_replaces_evicted']) {
      const sysMsg =
        pathKind === 'full_diff'
          ? sys(`${baseSysText}\nSmall prefix change for full diff path.`)
          : sys(baseSysText);
      const res = await processRequestTurn({
        scopeKey: `v0515-B-${pathKind}-${expectedReason}`,
        currRawMessages: [sysMsg, NEW_CHAT, ...hist1, footer],
        prevScopeState: makeStateForReason(expectedReason),
        chatMessageIds: ids1,
        liveChatMessageIds: ids1,
        chatMeta: {
          allChatIds: ids1,
          disabledChatIds: disabledIds,
          storeMessageCount: ids1.size,
        },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
        apiKey: 'sk-or-v1-v0515',
        nowMs: 20_000,
      });

      assert.equal(res.outcome, 'auto_rebase', `${pathKind}/${expectedReason}`);
      assert.equal(res.reason, expectedReason, `${pathKind}/${expectedReason}`);
      assert.equal(res.diag.pinnedSlidingTurns, 2, `${pathKind}/${expectedReason}: 2 pinned turns in outgoing ledger`);
      assert.deepEqual(res.diag.ledgerEvict, {
        total: 7,
        missing: 5,
        memo: 3,
        anon: 1,
        idx: 1,
        pinned: 1,
        rescuedNow: 0,
        inStore: 2,
        disabled: 1,
      });
      for (const v of Object.values(res.diag.ledgerEvict)) {
        assert.equal(Number.isInteger(v), true, 'every ledgerEvict counter must be an integer (zero PII)');
      }
    }
  }

  // Missing DB metadata omits inStore and disabled instead of reporting 0
  const resNoMeta = await processRequestTurn({
    scopeKey: 'v0515-B-nometa',
    currRawMessages: [sys(baseSysText), NEW_CHAT, ...hist1, footer],
    prevScopeState: makeStateForReason('ledger_turn_evicted'),
    chatMessageIds: ids1,
    liveChatMessageIds: null,
    chatMeta: null,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0515',
    nowMs: 20_000,
  });
  assert.equal(resNoMeta.reason, 'ledger_turn_evicted');
  assert.deepEqual(resNoMeta.diag.ledgerEvict, {
    total: 7,
    missing: 5,
    memo: 3,
    anon: 1,
    idx: 1,
    pinned: 1,
    rescuedNow: 0,
  });
  assert.equal('inStore' in resNoMeta.diag.ledgerEvict, false);
  assert.equal('disabled' in resNoMeta.diag.ledgerEvict, false);

  // Rescued current active user increments rescuedNow and is NOT counted as missing
  const stRescued = structuredClone(r0.nextScopeState);
  stRescued.ledger.turns = [
    { id: 'm_deleted', items: [{ mode: 'full', contentLabel: 'T1-1' }], text: 'missing' },
    { id: 'm4', items: [{ mode: 'full', contentLabel: 'T1-2' }], text: 'rescued active' },
  ];
  const resRescued = await processRequestTurn({
    scopeKey: 'v0515-B-rescued',
    currRawMessages: [
      sys(baseSysText),
      NEW_CHAT,
      ...hist0,
      bot('reply one', { memo: 'm3', removable: true }),
      usr('turn two rescued'), // stripped memo & removable
      footer,
    ],
    prevScopeState: stRescued,
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    chatMeta: {
      allChatIds: ids1,
      storeMessageCount: ids1.size,
      lastActiveUserData: 'turn two rescued',
      lastActiveUserChatId: 'm4',
    },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0515',
    nowMs: 20_000,
  });
  assert.equal(resRescued.reason, 'ledger_turn_evicted');
  assert.deepEqual(resRescued.diag.ledgerEvict, {
    total: 2,
    missing: 1,
    memo: 1,
    anon: 0,
    idx: 0,
    pinned: 0,
    rescuedNow: 1,
    inStore: 0,
  });

  // Clean append & non-eviction ledger_dangling_ref must NOT emit ledgerEvict
  const resClean = await processRequestTurn({
    scopeKey: 'v0515-B-clean',
    currRawMessages: [sys(baseSysText), NEW_CHAT, ...hist1, footer],
    prevScopeState: structuredClone(r0.nextScopeState),
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    chatMeta: { allChatIds: ids1, storeMessageCount: ids1.size },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0515',
    nowMs: 20_000,
  });
  assert.equal(resClean.prefixPreserved, true);
  assert.equal(resClean.diag.ledgerEvict, undefined);

  const stDangling = structuredClone(r0.nextScopeState);
  stDangling.ledger.turns = [
    { id: 'm2', items: [{ mode: 'ref', contentLabel: 'T99-99' }], text: 'dangling' },
  ];
  const resDangling = await processRequestTurn({
    scopeKey: 'v0515-B-dangling',
    currRawMessages: [sys(baseSysText), NEW_CHAT, ...hist1, footer],
    prevScopeState: stDangling,
    chatMessageIds: ids1,
    liveChatMessageIds: ids1,
    chatMeta: { allChatIds: ids1, storeMessageCount: ids1.size },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-v0515',
    nowMs: 20_000,
  });
  assert.equal(resDangling.reason, 'ledger_dangling_ref');
  assert.equal(resDangling.diag.ledgerEvict, undefined, 'non-eviction integrity error must omit ledgerEvict');
});

test('v0.5.16-A: established sliding epoch preserves #1 system and pinned deltas across Turn B->C trailing anchor eviction (split-range and contiguous)', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const chat = (i, role = i % 2 ? 'user' : 'assistant') => ({
    role,
    content: `utterance ${i}`,
    memo: `id${i}`,
    removable: true,
  });

  const first = Array.from({ length: 25 }, (_, i) =>
    sys(`rule${i} ${`section${i} `.repeat(120)}`)
  );
  const pre = (day) => [...first, sys(`Setting condition changed day ${day}`)];
  const post = Array.from({ length: 12 }, (_, i) =>
    sys(`Post${i} ${String.fromCharCode(65 + i).repeat(i < 8 ? 19 : 1800)}`)
  );
  const idsFor = (n) => new Set(Array.from({ length: n }, (_, i) => `id${i + 1}`));
  const metaFor = (n) => ({
    allChatIds: idsFor(n),
    disabledChatIds: new Set(),
    storeMessageCount: n,
    chatIdToIndex: new Map([...idsFor(n)].map((x, i) => [x, i])),
  });

  const runTurn = (scopeKey, raw, n, prev) =>
    processRequestTurn({
      scopeKey,
      currRawMessages: raw,
      prevScopeState: prev,
      chatMessageIds: idsFor(n),
      liveChatMessageIds: idsFor(n),
      chatMeta: metaFor(n),
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
      apiKey: 'sk-or-v1-v0516',
      nowMs: n * 1000,
      evaluateTailLayoutFn: async ({ candidateSlots }) => ({
        ok: true,
        callCount: 1,
        decisions: candidateSlots.map((s) => ({
          negOffset: s.negOffset,
          action: 'freeze_base_and_diff',
          hoistRole: 'system',
          actionConfidence: 0.9,
          recencyProb: 0.1,
        })),
      }),
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
          sourceCategory: 'memory_summary',
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      }),
    });

  // 1. Split-range layout mirroring reported Turn A (49) -> Turn B (43, frontTrimmed=9) -> Turn C (44, 2->3)
  const t1 = [...pre(1), ...[3, 4, 5, 6, 7, 8, 9, 10, 15].map((i) => chat(i)), ...post];
  const turnA = [
    ...pre(2),
    ...[4, 5, 6, 7, 8].map((i) => chat(i)),
    sys('midnote'),
    sys('midnote2'),
    ...[9, 10, 16, 17].map((i) => chat(i)),
    ...post,
  ];
  const mid = [sys('aux26'), chat(1), sys('aux28'), sys('aux29')];
  const turnB = [...pre(3), ...mid, chat(19), ...post];
  const turnC = [...pre(4), ...mid, chat(20), chat(21), ...post];

  let prev = null;
  let sysBeforeC = null;
  let preLenBeforeC = 0;
  for (const [label, n, raw] of [
    ['base', 13, [...pre(0), ...t1.slice(26, -14), ...post]],
    ['T1', 15, t1],
    ['A', 17, turnA],
    ['B', 19, turnB],
  ]) {
    const r = await runTurn('v0516-A-split', raw, n, prev);
    if (label !== 'base') assert.equal(r.prefixPreserved, true, `${label} must preserve prefix`);
    prev = r.nextScopeState;
    if (label === 'B') {
      sysBeforeC = r.messages[0].content;
      preLenBeforeC = prev.frozenPreChat.length;
      assert.equal(prev.ledger.turns.filter((t) => t.pinnedToPrefix).length, 2, 'Turn B must have 2 pinned turns');
    }
  }

  const rC = await runTurn('v0516-A-split', turnC, 21, prev);
  assert.equal(rC.prefixPreserved, true, `Turn C must preserve prefix instead of ${rC.reason}`);
  assert.notEqual(rC.outcome, 'auto_rebase');
  assert.equal(rC.messages[0].content, sysBeforeC, 'Turn C must keep #1 system byte-identical');
  assert.equal(rC.nextScopeState.frozenPreChat.length, preLenBeforeC);
  assert.equal(
    rC.nextScopeState.ledger.turns.filter((t) => t.pinnedToPrefix).length,
    3,
    'Turn C must retain T1/T2 pins and pin evicted T3'
  );
  // Previous frozen prefix through pinned T1/T2 must remain verbatim at the front of Turn C!
  const pinnedDeltaMsgsBeforeC = prev.frozenSentPrefix.filter((m) => m?.name === '__jevcache_delta__');
  assert.ok(pinnedDeltaMsgsBeforeC.length >= 2);
  for (const pm of pinnedDeltaMsgsBeforeC) {
    assert.ok(
      rC.messages.some((m) => m?.name === '__jevcache_delta__' && m.content === pm.content),
      'Turn C must preserve prior pinned delta blocks verbatim'
    );
  }
  // A20 must remain in its original assistant role, U19 must NOT linger as stale chat, U21 once
  const a20 = rC.messages.filter((m) => m.content === 'utterance 20');
  assert.deepEqual(a20.map((m) => m.role), ['assistant'], 'A20 must stay in original assistant role');
  assert.equal(rC.messages.filter((m) => m.content === 'utterance 19').length, 0, 'evicted U19 must not stay as stale chat');
  assert.equal(rC.messages.filter((m) => m.content === 'utterance 21').length, 1, 'U21 must appear once');

  // 2. Contiguous layout ([id1, id19] -> [id1, id20, id21] without intervening aux messages)
  let prevCont = null;
  for (const [n, raw] of [
    [13, [...pre(0), ...[3, 4, 5, 6, 7, 8, 9, 10, 13].map((i) => chat(i)), ...post]],
    [15, [...pre(1), ...[3, 4, 5, 6, 7, 8, 9, 10, 15].map((i) => chat(i)), ...post]],
    [17, [...pre(2), ...[5, 6, 7, 8, 9, 10, 16, 17].map((i) => chat(i)), ...post]],
    [19, [...pre(3), chat(1), chat(19), ...post]],
  ]) {
    const r = await runTurn('v0516-A-contig', raw, n, prevCont);
    prevCont = r.nextScopeState;
  }
  const sysContBefore = prevCont.frozenPreChat[0].content;
  const rContC = await runTurn('v0516-A-contig', [...pre(4), chat(1), chat(20), chat(21), ...post], 21, prevCont);
  assert.equal(rContC.prefixPreserved, true, `contiguous Turn C must preserve prefix (got ${rContC.reason})`);
  assert.equal(rContC.messages[0].content, sysContBefore, 'contiguous Turn C must keep #1 system byte-identical');
  assert.equal(rContC.messages.filter((m) => m.content === 'utterance 1').length, 1, 'surviving id1 must appear once');
  assert.deepEqual(
    rContC.messages.filter((m) => m.content === 'utterance 20').map((m) => m.role),
    ['assistant'],
    'contiguous A20 must stay assistant'
  );
  assert.equal(rContC.messages.filter((m) => m.content === 'utterance 19').length, 0);
});

test('v0.5.16-B: non-sliding turns after pinned sliding deltas preserve prefix across fast-path, zero-hunk, and diff paths while still catching corrupted pins', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const chat = (i, role = i % 2 ? 'user' : 'assistant') => ({
    role,
    content: `msg ${i}`,
    memo: `m${i}`,
    removable: true,
  });
  const baseSys = Array.from({ length: 4 }, (_, i) => sys(`Sys block ${i} ${'info '.repeat(120)}`));
  const pre = (v) => [...baseSys, sys(`World state v${v}`)];
  const post = (p = 'v0') => [sys(`Footer ${p}`)];
  const idsFor = (n) => new Set(Array.from({ length: n }, (_, i) => `m${i + 1}`));
  const metaFor = (n) => ({ allChatIds: idsFor(n), disabledChatIds: new Set(), storeMessageCount: n });

  const run = (raw, n, prev) =>
    processRequestTurn({
      scopeKey: 'v0516-B',
      currRawMessages: raw,
      prevScopeState: prev,
      chatMessageIds: idsFor(n),
      liveChatMessageIds: idsFor(n),
      chatMeta: metaFor(n),
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
      apiKey: 'sk-or-v1-v0516',
      nowMs: n * 1000,
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.95,
          boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
          sourceCategory: 'memory_summary',
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      }),
    });

  // Establish an epoch with 2 pinned sliding turns (T1, T2) plus active T3 (m9)
  let prev = null;
  for (const [n, raw] of [
    [3, [...pre(0), chat(1), chat(2), chat(3), ...post()]],
    [5, [...pre(1), chat(1), chat(2), chat(3), chat(4), chat(5), ...post()]], // T1 anchored on m5
    [7, [...pre(2), chat(6), chat(7), ...post()]],                            // frontTrimmed -> T1 pinned, T2 anchored on m7
    [9, [...pre(3), chat(8), chat(9), ...post()]],                            // frontTrimmed -> T1+T2 pinned, T3 anchored on m9
  ]) {
    const r = await run(raw, n, prev);
    prev = r.nextScopeState;
  }
  assert.equal(prev.ledger.turns.filter((t) => t.pinnedToPrefix).length, 2);
  const pinnedTexts = prev.ledger.turns.filter((t) => t.pinnedToPrefix).map((t) => t.text);
  assert.equal(pinnedTexts.length, 2);

  // 1. Ordinary fast_path (frontTrimmed=0, m8+m9 preserved, clean append m10+m11)
  const rFast = await run([...pre(3), chat(8), chat(9), chat(10), chat(11), ...post()], 11, structuredClone(prev));
  assert.equal(rFast.outcome, 'fast_path', `expected fast_path, got ${rFast.outcome}/${rFast.reason}`);
  assert.equal(rFast.prefixPreserved, true);
  for (const txt of pinnedTexts) {
    assert.ok(rFast.messages.some((m) => m?.name === '__jevcache_delta__' && m.content === txt));
  }

  // 2. Ordinary zero-hunk (frontTrimmed=0, only post footer changes)
  const rZero = await run([...pre(3), chat(8), chat(9), chat(10), chat(11), ...post('changed')], 11, structuredClone(prev));
  assert.equal(rZero.prefixPreserved, true, `zero-hunk failed: ${rZero.outcome}/${rZero.reason}`);
  for (const txt of pinnedTexts) {
    assert.ok(rZero.messages.some((m) => m?.name === '__jevcache_delta__' && m.content === txt));
  }

  // 3. Ordinary relocated diff (frontTrimmed=0, preChat mutates cleanly)
  const rDiff = await run([...pre(4), chat(8), chat(9), chat(10), chat(11), ...post()], 11, structuredClone(prev));
  assert.equal(rDiff.outcome, 'relocated', `expected relocated, got ${rDiff.outcome}/${rDiff.reason}`);
  assert.equal(rDiff.prefixPreserved, true);
  for (const txt of pinnedTexts) {
    assert.ok(rDiff.messages.some((m) => m?.name === '__jevcache_delta__' && m.content === txt));
  }

  // 4. Negative guard: if a pinned turn's DELTA_MSG_NAME message is genuinely absent from frozenSentPrefix,
  //    ledger_turn_evicted MUST still fire with accurate ledgerEvict.pinned count!
  const corrupted = structuredClone(prev);
  const removedIdx = corrupted.frozenSentPrefix.findIndex(
    (m) => m?.name === '__jevcache_delta__' && m.content === pinnedTexts[0]
  );
  assert.ok(removedIdx >= 0);
  corrupted.frozenSentPrefix.splice(removedIdx, 1);
  const rCorrupt = await run([...pre(3), chat(8), chat(9), chat(10), chat(11), ...post()], 11, corrupted);
  assert.equal(rCorrupt.outcome, 'auto_rebase');
  assert.equal(rCorrupt.reason, 'ledger_replaces_evicted');
  assert.equal(rCorrupt.diag.ledgerEvict?.pinned, 1, 'missing corrupted pin must be reported in ledgerEvict');

  // 5. Astra blocker #1: inline depth-1 system card [m8, m10, system("Author note"), m11] when m9 is slidingAnchor
  //    MUST preserve m8 (assistant), m10 (assistant), Author note, and m11 (user) without dropping m8 or turning m10 into delta!
  const rDepth1 = await run(
    [...pre(4), chat(8), chat(10), sys('Author note'), chat(11), ...post()],
    11,
    structuredClone(prev)
  );
  assert.equal(rDepth1.prefixPreserved, true, `depth-1 trailing anchor failed: ${rDepth1.reason}`);
  assert.deepEqual(
    rDepth1.messages.filter((m) => m.content === 'msg 8').map((m) => m.role),
    ['assistant'],
    'surviving assistant m8 must remain intact'
  );
  assert.deepEqual(
    rDepth1.messages.filter((m) => m.content === 'msg 10').map((m) => m.role),
    ['assistant'],
    'new assistant m10 before depth-1 system note must remain in assistant role'
  );
  assert.equal(rDepth1.messages.filter((m) => m.content === 'Author note').length, 1);
  assert.equal(rDepth1.messages.filter((m) => m.content === 'msg 11').length, 1);
  assert.equal(rDepth1.messages.filter((m) => m.content === 'msg 9').length, 0);

  // 6. Astra blocker #2: pinned opening m1 already in workingFrozenPreChat (both direct AND after an intervening non-sliding turn)
  //    MUST emit m1 EXACTLY ONCE (never duplicate m1 in sliding chat)!
  for (const withNonSlidingMiddle of [false, true]) {
    let prevPin = null;
    const seq = withNonSlidingMiddle
      ? [
          [0, 3, [1, 2, 3]],
          [1, 5, [1, 2, 3, 4, 5]],
          [2, 7, [1, 6, 7]],             // front-trims 2..5 -> m1 absorbed into frozenPreChat, T1 pinned!
          [3, 9, [1, 6, 7, 8, 9]],       // intervening NON-sliding turn (turnHistory.preChatCount drops back to 5!)
          [4, 11, [1, 6, 7, 8, 10, 11]], // m9 slidingAnchor evicted
        ]
      : [
          [0, 3, [1, 2, 3]],
          [1, 5, [1, 2, 3, 4, 5]],
          [2, 7, [1, 4, 5, 6, 7]],
          [3, 9, [1, 6, 7, 8, 9]],
          [4, 11, [1, 6, 7, 8, 10, 11]],
        ];
    let lastRes = null;
    for (const [v, n, list] of seq) {
      lastRes = await run([...pre(v), ...list.map((i) => chat(i)), ...post()], n, prevPin);
      if (v > 0) {
        assert.equal(
          lastRes.prefixPreserved,
          true,
          `pinned-opening mid=${withNonSlidingMiddle} v=${v} failed: ${lastRes.reason}`
        );
      }
      assert.equal(
        lastRes.messages.filter((m) => m.content === 'msg 1').length,
        1,
        `pinned-opening mid=${withNonSlidingMiddle} v=${v}: m1 must appear EXACTLY ONCE on every turn`
      );
      prevPin = lastRes.nextScopeState;
    }
    assert.deepEqual(
      lastRes.messages.filter((m) => m.content === 'msg 10').map((m) => m.role),
      ['assistant']
    );
    assert.equal(lastRes.messages.filter((m) => m.content === 'msg 9').length, 0);
    assert.equal(lastRes.messages.filter((m) => m.content === 'msg 11').length, 1);
  }
});

test('v0.5.17-A: shifted post-chat multimodal cards preserve prefix while genuine post, historical, pre-chat, and stale-override media changes still rebase', async () => {
  const imageA = { multimodals: [{ type: 'image', base64: 'AAA' }] };
  const imageB = { multimodals: [{ type: 'image', base64: 'BBB' }] };
  const footer = usr('caption', imageA);
  const pre = [sys('rules'), usr('one', { memo: 'u1', removable: true })];
  const grown2 = [
    ...pre,
    bot('reply', { memo: 'a1', removable: true }),
    usr('two', { memo: 'u2', removable: true }),
  ];
  const grown1 = [...pre, usr('two', { memo: 'u2', removable: true })];
  const ids = new Set(['u1', 'a1', 'u2']);
  const settings = { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false };

  const base = await processRequestTurn({
    scopeKey: 'v0517-a-post',
    currRawMessages: [...pre, footer],
    prevScopeState: null,
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 100_000,
  });

  // 1. Identical post image shifts +2 -> fast_path exact_prefix_match, image appears once
  const rShift2 = await processRequestTurn({
    scopeKey: 'v0517-a-post',
    currRawMessages: [...grown2, footer],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rShift2.outcome, 'fast_path');
  assert.equal(rShift2.reason, 'exact_prefix_match');
  assert.equal(rShift2.prefixPreserved, true);
  assert.equal(rShift2.messages.filter((m) => hasMultimodal(m)).length, 1);

  // 2. Identical post image shifts +1 -> fast_path exact_prefix_match
  const rShift1 = await processRequestTurn({
    scopeKey: 'v0517-a-post',
    currRawMessages: [...grown1, footer],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rShift1.outcome, 'fast_path');
  assert.equal(rShift1.reason, 'exact_prefix_match');

  // 3. Post image bytes change, caption changes, post count changes, or request shrinks -> multimodal_changed
  for (const [label, curr] of [
    ['bytes_changed', [...grown2, usr('caption', imageB)]],
    ['caption_changed', [...grown2, usr('changed', imageA)]],
    ['post_count_changed', [...grown2, sys('extra'), footer]],
    ['shrunk_dropped_post_image', pre],
  ]) {
    const r = await processRequestTurn({
      scopeKey: 'v0517-a-post',
      currRawMessages: curr,
      prevScopeState: structuredClone(base.nextScopeState),
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      settings,
      apiKey: 'sk-or-v1-test',
      nowMs: 120_000,
    });
    assert.equal(r.outcome, 'auto_rebase', `${label}: expected auto_rebase`);
    assert.equal(r.reason, 'multimodal_changed', `${label}: expected multimodal_changed`);
  }

  // 4. Historical chat image preserved on growth, rebased when stripped; pre-chat image change rebases
  const histBase = await processRequestTurn({
    scopeKey: 'v0517-a-hist',
    currRawMessages: [sys('rules', imageA), usr('one', { memo: 'u1', removable: true, ...imageA })],
    prevScopeState: null,
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 100_000,
  });
  const rHistKeep = await processRequestTurn({
    scopeKey: 'v0517-a-hist',
    currRawMessages: [
      sys('rules', imageA),
      usr('one', { memo: 'u1', removable: true, ...imageA }),
      bot('reply', { memo: 'a1', removable: true }),
      usr('two', { memo: 'u2', removable: true }),
    ],
    prevScopeState: structuredClone(histBase.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rHistKeep.outcome, 'fast_path');
  assert.equal(rHistKeep.reason, 'exact_prefix_match');

  const rHistDrop = await processRequestTurn({
    scopeKey: 'v0517-a-hist',
    currRawMessages: [
      sys('rules', imageA),
      usr('one', { memo: 'u1', removable: true }),
      bot('reply', { memo: 'a1', removable: true }),
      usr('two', { memo: 'u2', removable: true }),
    ],
    prevScopeState: structuredClone(histBase.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rHistDrop.reason, 'multimodal_changed');

  const rPreChange = await processRequestTurn({
    scopeKey: 'v0517-a-hist',
    currRawMessages: [sys('rules', imageB), usr('one', { memo: 'u1', removable: true, ...imageA })],
    prevScopeState: structuredClone(histBase.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rPreChange.reason, 'multimodal_changed');

  // 5. Unmodified markerless fresh baseline learns shifted multimodal post suffix across 2 consecutive appends;
  //    stale suffix change on subsequent turn still triggers multimodal_changed
  const head = [sys('rules'), usr('first'), usr('second')];
  const cards = [footer, usr('instructions'.repeat(15))];
  const shiftedBase = await processRequestTurn({
    scopeKey: 'v0517-a-shifted',
    currRawMessages: [...head, ...cards],
    prevScopeState: null,
    chatMessageIds: new Set(),
    liveChatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 100_000,
  });
  assert.equal(shiftedBase.nextScopeState.detectedPostCount, 0);

  const turn1Msgs = [...head, bot('reply 1'), usr('latest 1'), ...cards];
  const rShifted1 = await processRequestTurn({
    scopeKey: 'v0517-a-shifted',
    currRawMessages: turn1Msgs,
    prevScopeState: structuredClone(shiftedBase.nextScopeState),
    chatMessageIds: new Set(),
    liveChatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rShifted1.outcome, 'fast_path');
  assert.equal(rShifted1.reason, 'exact_prefix_match');
  assert.equal(rShifted1.diag.shiftedPost, 2);
  assert.equal(rShifted1.nextScopeState.detectedPostCount, 2);
  assert.equal(rShifted1.messages.filter((m) => hasMultimodal(m)).length, 1);

  const turn2Msgs = [...head, bot('reply 1'), usr('latest 1'), bot('reply 2'), usr('latest 2'), ...cards];
  const rShifted2 = await processRequestTurn({
    scopeKey: 'v0517-a-shifted',
    currRawMessages: turn2Msgs,
    prevScopeState: structuredClone(rShifted1.nextScopeState),
    chatMessageIds: new Set(),
    liveChatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 140_000,
  });
  assert.equal(rShifted2.outcome, 'fast_path');
  assert.equal(rShifted2.reason, 'exact_prefix_match');
  assert.equal(rShifted2.diag.shiftedPost, 2);
  assert.equal(rShifted2.messages.filter((m) => hasMultimodal(m)).length, 1);

  const rShiftedStale = await processRequestTurn({
    scopeKey: 'v0517-a-shifted',
    currRawMessages: [
      ...head,
      bot('reply 1'),
      usr('latest 1'),
      bot('reply 2'),
      usr('latest 2'),
      footer,
      usr('different footer text'.repeat(10)),
    ],
    prevScopeState: structuredClone(rShifted1.nextScopeState),
    chatMessageIds: new Set(),
    liveChatMessageIds: new Set(),
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 140_000,
  });
  assert.equal(rShiftedStale.outcome, 'auto_rebase');
  assert.equal(rShiftedStale.reason, 'multimodal_changed');
});

test('v0.5.17-B: reentrant_own_output_sealed emits zero-PII reentrantDiag with exact firstLeadDiff while preserving sibling edits and debugLogging=false consent', async () => {
  const makeCtrl = async (nowRef, debugLogging = true) => {
    const local = new Map();
    const plugin = new Map();
    const chat = { id: 'c-v0517b', message: [{ chatId: 'u1', role: 'user', data: '안녕' }] };
    const api = {
      pluginStorage: makeMapDriver(plugin),
      getLocalPluginStorage: async () => makeMapDriver(local),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacterFromIndex: async () => ({ chaId: 'ch-v0517b', name: '하은', chats: [chat] }),
      getChatFromIndex: async () => chat,
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, {
      fetchFn: makeMockJevFetch(),
      nowFn: () => nowRef.now,
      getHookOrder: () => 'tail_rebound_3',
    });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      debugLogging,
      tailOptimizationEnabled: false,
      dynamicLorebookIsolation: false,
    });
    await ctrl.saveApiKey('sk-or-v1-v0517b', 'openrouter');
    return ctrl;
  };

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

  const nowRef = { now: 100_000 };
  const ctrl = await makeCtrl(nowRef, true);
  const out = await ctrl.handleBeforeRequest(baseReq, 'model');
  // 1 base system + 5 promoted blocks + 1 NEW_CHAT system marker = 7 leading system messages
  assert.equal(out.slice(0, 7).every((m) => m.role === 'system'), true);
  assert.equal(out[7].role, 'user');

  const checkPass = async (incoming, deltaMs) => {
    nowRef.now = 100_000 + deltaMs;
    const res = await ctrl.handleBeforeRequest(incoming, 'model');
    const log = (await ctrl.getLogs())[0];
    assert.equal(log.event, 'request.passthrough');
    assert.equal(log.details.reason, 'reentrant_own_output_sealed');
    assert.equal(typeof log.details.scopeKey, 'string');
    const diag = log.details.reentrantDiag;
    assert.ok(diag && typeof diag === 'object');
    assert.ok(
      Object.values(diag).every((v) => v === null || typeof v === 'boolean' || Number.isInteger(v)),
      'reentrantDiag must contain only integers, booleans, or null'
    );
    return { res, diag };
  };

  // 1. Identical reentry at +19,438 ms
  const c1 = await checkPass(structuredClone(out), 19_438);
  assert.deepEqual(c1.diag, {
    ageMs: 19_438,
    synthetic: false,
    originalLeadSys: 1,
    previousOutLeadSys: 7,
    incomingLeadSys: 7,
    incomingLeadChars: out.slice(0, 7).reduce((s, m) => s + m.content.length, 0),
    firstLeadDiff: -1,
    sealedCount: 0,
  });
  assert.equal((await ctrl.getStats()).totalRequests, 1);

  // 2. Trailing sibling system card sealed to user
  const c2 = await checkPass([...structuredClone(out), sys('[External Memory] appended')], 25_000);
  assert.equal(c2.diag.sealedCount, 1);
  assert.equal(c2.diag.firstLeadDiff, -1);
  assert.equal(c2.res.at(-1).role, 'user');

  // 3. Sibling edits leading index 2 -> firstLeadDiff=2 and edit preserved verbatim
  const edited = structuredClone(out);
  edited[2].content = 'Sibling updated block B';
  const c3 = await checkPass(edited, 30_000);
  assert.equal(c3.diag.firstLeadDiff, 2);
  assert.equal(c3.res[2].content, 'Sibling updated block B');

  // 4. Swap leading indices 1 and 2 -> firstLeadDiff=1
  const swapped = structuredClone(out);
  [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  const c4 = await checkPass(swapped, 35_000);
  assert.equal(c4.diag.firstLeadDiff, 1);

  // 5. Remove final leading system message -> firstLeadDiff=6
  const trimmedLead = [...structuredClone(out).slice(0, 6), ...structuredClone(out).slice(7)];
  const c5 = await checkPass(trimmedLead, 40_000);
  assert.equal(c5.diag.firstLeadDiff, 6);
  assert.equal(c5.diag.incomingLeadSys, 6);

  // 6. Append 8th leading system message -> firstLeadDiff=7
  const extraLead = [
    ...structuredClone(out).slice(0, 7),
    sys('Extra leading card'),
    ...structuredClone(out).slice(7),
  ];
  const c6 = await checkPass(extraLead, 45_000);
  assert.equal(c6.diag.firstLeadDiff, 7);
  assert.equal(c6.diag.incomingLeadSys, 8);

  // 7. Cache-point-only metadata change -> firstLeadDiff=-1 (follows messageFingerprint)
  const cacheMetaOnly = structuredClone(out);
  cacheMetaOnly[0].cachePoint = true;
  const c7 = await checkPass(cacheMetaOnly, 50_000);
  assert.equal(c7.diag.firstLeadDiff, -1);

  // 8. Reentry exactly at 120,000 ms still recognized
  const c8 = await checkPass(structuredClone(out), 120_000);
  assert.equal(c8.diag.ageMs, 120_000);
  assert.equal(c8.diag.firstLeadDiff, -1);

  // 9. Synthetic reentry with no prior emitted output -> null prior fields and synthetic=true
  const freshCtrl = await makeCtrl({ now: 200_000 }, true);
  await freshCtrl.handleBeforeRequest(
    [sys('Lead'), usr('안녕', { memo: 'u1', removable: true }), usr('delta', { name: '__jevcache_delta__' })],
    'model'
  );
  const synLog = (await freshCtrl.getLogs())[0];
  assert.equal(synLog.details.reason, 'reentrant_own_output_sealed');
  assert.deepEqual(synLog.details.reentrantDiag, {
    ageMs: null,
    synthetic: true,
    originalLeadSys: null,
    previousOutLeadSys: null,
    incomingLeadSys: 1,
    incomingLeadChars: 4,
    firstLeadDiff: null,
    sealedCount: 0,
  });

  // 10. debugLogging=false writes no diagnostic log on reentry
  const quietRef = { now: 300_000 };
  const quietCtrl = await makeCtrl(quietRef, false);
  const quietOut = await quietCtrl.handleBeforeRequest(baseReq, 'model');
  quietRef.now += 15_000;
  await quietCtrl.handleBeforeRequest(structuredClone(quietOut), 'model');
  assert.deepEqual(await quietCtrl.getLogs(), []);
});

test('v0.5.17-C: multimodalPenaltyCount tracks both 40% surcharge paths and surfaces in auto_rebase diag', async () => {
  const imageA = { multimodals: [{ type: 'image', base64: 'AAA' }] };

  // 1. Ordinary aligned message gains attachment with identical text
  const rulesLines = Array.from({ length: 12 }, (_, i) => `Rule line ${i}: stable world context text.`).join('\n');
  const rulesUpdated = rulesLines.replace('Rule line 11: stable world context text.', 'Rule line 11: minor edit.');
  const prevOrd = [sys(rulesLines), usr('msg1', { memo: 'm1', removable: true })];
  const currOrd = [
    sys(rulesLines),
    usr('msg1', { memo: 'm1', removable: true, ...imageA }),
    bot('reply', { memo: 'a1', removable: true }),
    usr('msg2', { memo: 'm2', removable: true }),
  ];
  const diffOrd = extractPrefixDiff(prevOrd, currOrd, {
    chatMessageIds: new Set(['m1', 'a1', 'm2']),
  });
  assert.equal(diffOrd.multimodalPenaltyCount, 1);
  assert.equal(diffOrd.changedChars, Math.ceil(diffOrd.totalPrevChars * 0.4));
  assert.equal(diffOrd.hunks.length, 0);

  // 2. Shifted pairwise trailing message gains attachment with identical text
  const beforeShift = [
    sys('rules'),
    usr('one', { memo: 'm1', removable: true }),
    { role: 'system', content: 'two', memo: 'm2', removable: true },
    sys('anchor1'),
    sys('anchor2'),
    usr('suffix', { removable: true }),
  ];
  const afterShift = [
    ...beforeShift.slice(0, 3),
    bot('new reply', { removable: true }),
    usr('new input', { removable: true }),
    ...beforeShift.slice(3, 5),
    { ...beforeShift[5], ...imageA },
  ];
  const diffShift = extractPrefixDiff(beforeShift, afterShift);
  assert.equal(diffShift.shiftedTailInPrefix, 3);
  assert.equal(diffShift.multimodalPenaltyCount, 1);
  assert.equal(diffShift.changedChars, Math.ceil(diffShift.totalPrevChars * 0.4));

  // 3. Both surcharge paths in a single comparison -> count 2
  const afterBoth = structuredClone(afterShift);
  Object.assign(afterBoth[1], imageA);
  const diffBoth = extractPrefixDiff(beforeShift, afterBoth);
  assert.equal(diffBoth.multimodalPenaltyCount, 2);
  assert.equal(diffBoth.changedChars, 2 * Math.ceil(diffBoth.totalPrevChars * 0.4));

  // 4. End-to-end processRequestTurn surfaces multimodalPenaltyCount on auto_rebase and omits when 0
  const ids = new Set(['m1', 'a1', 'm2']);
  const settings = { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false };
  const base = await processRequestTurn({
    scopeKey: 'v0517-c-e2e',
    currRawMessages: prevOrd,
    prevScopeState: null,
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 100_000,
  });
  const rebased = await processRequestTurn({
    scopeKey: 'v0517-c-e2e',
    currRawMessages: currOrd,
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
  });
  assert.equal(rebased.outcome, 'auto_rebase');
  assert.equal(rebased.reason, 'change_ratio_exceeded');
  assert.equal(rebased.diag.multimodalPenaltyCount, 1);
  assert.equal(rebased.diffSummary.multimodalPenaltyCount, 1);

  // 5. Text-only diff has multimodalPenaltyCount === 0 and omits diag field
  const diffTextOnly = extractPrefixDiff(prevOrd, [
    sys(rulesUpdated),
    usr('msg1', { memo: 'm1', removable: true }),
    bot('reply', { memo: 'a1', removable: true }),
    usr('msg2', { memo: 'm2', removable: true }),
  ], { chatMessageIds: ids });
  assert.equal(diffTextOnly.multimodalPenaltyCount, 0);

  const relocTextOnly = await processRequestTurn({
    scopeKey: 'v0517-c-text',
    currRawMessages: [
      sys(rulesUpdated),
      usr('msg1', { memo: 'm1', removable: true }),
      bot('reply', { memo: 'a1', removable: true }),
      usr('msg2', { memo: 'm2', removable: true }),
    ],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test',
    nowMs: 120_000,
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
        sourceCategory: 'memory_summary',
        contradictionProb: 0.1,
        priorityScore: 1,
      })),
    }),
  });
  assert.equal(relocTextOnly.outcome, 'relocated');
  assert.equal('multimodalPenaltyCount' in relocTextOnly.diag, false);
});

test('v0.5.18-B: assistant-only 12-chapter sliding preset with stripped previous users and </unfolding> preserves byte-exact prefix through prior deltas without ledger_turn_evicted', async () => {
  const n = 12;
  const unfolding = bot('(The input below is message #0; the response continues from it.) </unfolding>');
  const preBase = Array.from({ length: 24 }, (_, i) =>
    (i < 20 ? sys : usr)(`pre-block-${i} ` + 'z'.repeat(1600))
  );
  const postCards = Array.from({ length: 12 }, (_, i) => sys(`post-card-${i} ` + 'p'.repeat(40)));

  const buildTurn = (t, { mutates = true } = {}) => {
    const seq = Array.from({ length: n + t }, (_, i) => [`u${i * 2 + 1}`, `a${i + 1}`]).flat();
    const u = `u${2 * n + 1 + 2 * t}`;
    seq.push(u);
    const ids = new Set(seq);
    const pre = structuredClone(preBase);
    pre[11].content = Array.from(
      { length: 8 },
      (_, i) => `summary-${i}: ${String.fromCharCode(65 + (mutates ? t : 1)).repeat(1400)}\nfixed-${i}`
    ).join('\n');
    const hist = Array.from({ length: n }, (_, i) =>
      bot(`chapter-${i + 1 + t} `.padEnd(11000, 'c'), { memo: `a${i + 1 + t}`, removable: true })
    );
    const user = usr(`write next chapter ${u}`, { memo: u, removable: true });
    return {
      u,
      ids,
      raw: [...pre, ...hist, unfolding, user, ...postCards],
      chatMeta: {
        allChatIds: ids,
        chatIdToIndex: new Map(seq.map((id, idx) => [id, idx])),
        disabledChatIds: new Set(),
        storeMessageCount: ids.size,
        lastActiveUserData: user.content,
        lastActiveUserChatId: u,
      },
    };
  };

  let prev = null;
  let prevPrefix = null;
  const settings = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    tailOptimizationEnabled: false,
    dynamicLorebookIsolation: false,
    maxDeltaTokens: 28_000,
  };

  for (let t = 0; t <= 5; t++) {
    const turn = buildTurn(t);
    const seenHunkMsgs = new Set();
    const res = await processRequestTurn({
      scopeKey: 'v0518-b-chapters',
      currRawMessages: turn.raw,
      prevScopeState: prev,
      hostContextBudget: 270_000,
      chatMessageIds: turn.ids,
      liveChatMessageIds: turn.ids,
      chatMeta: turn.chatMeta,
      settings,
      apiKey: 'sk-or-v1-test',
      nowMs: 100_000 + t * 300_000,
      evaluateJevFn: async ({ hunks }) => {
        for (const h of hunks) seenHunkMsgs.add(h.messageIndex);
        return {
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
            sourceCategory: 'memory_summary',
            contradictionProb: 0.1,
            priorityScore: 1,
          })),
        };
      },
    });

    if (t === 0) {
      assert.equal(res.reason, 'no_previous_baseline');
      assert.equal(res.nextScopeState.historyCutoff, null);
    } else if (t === 1) {
      assert.equal(res.reason, 'history_cutoff');
      assert.deepEqual(res.nextScopeState.historyCutoff, { key: 'id:a10', pinned: 0, chapters: true });
      assert.equal(res.diag.historyCutoffRemoved, 8);
    } else {
      assert.equal(res.prefixPreserved, true, `turn ${t} lost prefix: ${res.reason}`);
      assert.notEqual(res.reason, 'ledger_turn_evicted');
      assert.equal(res.nextScopeState.historyCutoff?.key, 'id:a10');
      assert.deepEqual([...seenHunkMsgs], t === 2 ? [11] : [], `turn ${t}: hunks must stay confined to msg_11`);
      // Exact emitted chat order: A10..A(12+t) with prior deltas immediately after their chapter,
      // current delta after latest chapter BEFORE </unfolding>, and ONLY the current real user!
      const chatSeq = res.messages
        .filter((m) => m.memo || m.name === '__jevcache_delta__' || m.content === unfolding.content)
        .map((m) => (m.name === '__jevcache_delta__' ? 'D' : m.content === unfolding.content ? 'UNF' : m.memo));
      const expected = ['a10', 'a11', 'a12', 'a13'];
      for (let k = 2; k <= t; k++) {
        expected.push(`a${12 + k}`, 'D');
      }
      expected.push('UNF', turn.u);
      assert.deepEqual(chatSeq, expected, `turn ${t}: emitted chat sequence mismatch`);
      assert.equal(res.messages.filter((m) => m.content === unfolding.content).length, 1);
      // Byte-exact prefix continuity all the way through the previous delta (excluding moving </unfolding> + omitted U_prev)
      assert.deepEqual(
        res.messages.slice(0, prevPrefix.length - 2),
        prevPrefix.slice(0, -2),
        `turn ${t}: emitted prefix must match byte-exact through prior delta`
      );
      assert.ok(res.diag.prevSuffixTok < 2049, `turn ${t}: prevSuffixTok (${res.diag.prevSuffixTok}) must stay below 2049 deadzone`);
    }

    prev = res.nextScopeState;
    prevPrefix = prev.frozenSentPrefix;
  }
});

test('v0.5.18-C: assistant-only chapter cutoff handles deletion/disable, chapter edit, reroll, quiet turn, multi-delta same chapterId, rollover, and default delta cap', async () => {
  const n = 12;
  const unfolding = bot('(The input below is message #0; the response continues from it.) </unfolding>');
  const preBase = Array.from({ length: 24 }, (_, i) => sys(`sys-block-${i} ` + 'z'.repeat(2500)));
  const postCards = [sys('post-footer')];

  const makeReq = (t, { mutVal = t, removeId = null, disableId = null, editChapter = null, rerollText = null, omitNewChapter = false, extraUsers = [] } = {}) => {
    const maxAsst = omitNewChapter ? n + t - 1 : n + t;
    const seq = Array.from({ length: maxAsst }, (_, i) => [`u${i * 2 + 1}`, `a${i + 1}`]).flat();
    for (const eu of extraUsers) seq.push(eu);
    const u = extraUsers.length ? extraUsers.at(-1) : `u${2 * n + 1 + 2 * t}`;
    if (!extraUsers.length) seq.push(u);
    const ids = new Set(seq);
    if (removeId) ids.delete(removeId);
    const disabledChatIds = new Set(disableId ? [disableId] : []);
    const pre = structuredClone(preBase);
    pre[11].content = Array.from(
      { length: 8 },
      (_, i) => `summary-${i}: ${String.fromCharCode(65 + mutVal).repeat(1600)}\nfixed-${i}`
    ).join('\n');
    const startAsst = Math.max(1, maxAsst - n + 1);
    const hist = Array.from({ length: n }, (_, i) => {
      const id = `a${startAsst + i}`;
      const content = editChapter && id === editChapter ? 'EDITED CHAPTER CONTENT' : `chapter-${id} `.padEnd(11000, 'c');
      return bot(content, { memo: id, removable: true });
    });
    const user = usr(rerollText || `write next ${u}`, { memo: u, removable: true });
    return {
      u,
      ids,
      raw: [...pre, ...hist, unfolding, user, ...postCards],
      chatMeta: {
        allChatIds: ids,
        chatIdToIndex: new Map(seq.map((id, idx) => [id, idx])),
        disabledChatIds,
        storeMessageCount: ids.size,
        lastActiveUserData: user.content,
        lastActiveUserChatId: u,
      },
    };
  };

  const runTurn = async (req, prev, settingsOverride = {}, nowMs = 100_000) =>
    processRequestTurn({
      scopeKey: 'v0518-c-guards',
      currRawMessages: req.raw,
      prevScopeState: prev,
      hostContextBudget: 270_000,
      chatMessageIds: req.ids,
      liveChatMessageIds: req.ids,
      chatMeta: req.chatMeta,
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        tailOptimizationEnabled: false,
        dynamicLorebookIsolation: false,
        ...settingsOverride,
      },
      apiKey: 'sk-or-v1-test',
      nowMs,
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.95,
          boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
          sourceCategory: 'memory_summary',
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      }),
    });

  // Establish Turn 0 -> Turn 1 (history_cutoff id:a10) -> Turn 2 (T1 anchored on u29, chapterId: a14)
  const r0 = await runTurn(makeReq(0), null, {}, 100_000);
  const r1 = await runTurn(makeReq(1), r0.nextScopeState, {}, 110_000);
  assert.equal(r1.reason, 'history_cutoff');
  const r2 = await runTurn(makeReq(2), r1.nextScopeState, {}, 120_000);
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.nextScopeState.ledger.turns[0].id, 'u29');
  assert.equal(r2.nextScopeState.ledger.turns[0].chapterId, 'a14');

  // 1. Deleting or disabling u29 triggers past_chat_deleted
  const rDel = await runTurn(makeReq(3, { removeId: 'u29' }), structuredClone(r2.nextScopeState), {}, 130_000);
  assert.equal(rDel.outcome, 'auto_rebase');
  assert.equal(rDel.reason, 'past_chat_deleted');

  const rDis = await runTurn(makeReq(3, { disableId: 'u29' }), structuredClone(r2.nextScopeState), {}, 130_000);
  assert.equal(rDis.outcome, 'auto_rebase');
  assert.equal(rDis.reason, 'past_chat_deleted');

  // 2. Disabling an older omitted ledger user (u29 on Turn 4 after Turn 3 succeeds) also triggers past_chat_deleted
  const r3 = await runTurn(makeReq(3), structuredClone(r2.nextScopeState), {}, 130_000);
  assert.equal(r3.prefixPreserved, true);
  const rDisOld = await runTurn(makeReq(4, { disableId: 'u29' }), structuredClone(r3.nextScopeState), {}, 140_000);
  assert.equal(rDisOld.outcome, 'auto_rebase');
  assert.equal(rDisOld.reason, 'past_chat_deleted');

  // 3. Editing a retained chapter sends its updated content
  const rEdit = await runTurn(makeReq(3, { editChapter: 'a14' }), structuredClone(r2.nextScopeState), {}, 130_000);
  assert.ok(rEdit.messages.some((m) => m.memo === 'a14' && m.content === 'EDITED CHAPTER CONTENT'));

  // 4. Rerolling u29 produces exactly 1 replacement delta
  const rReroll = await runTurn(makeReq(2, { rerollText: 'edited u29 prompt' }), structuredClone(r2.nextScopeState), {}, 125_000);
  assert.equal(rReroll.prefixPreserved, true);
  assert.equal(rReroll.messages.filter((m) => m.name === '__jevcache_delta__').length, 1);
  assert.equal(rReroll.nextScopeState.ledger.turns.length, 1);

  // 5. Quiet memory turn uses sliding_window_prechat_match and retains prior delta
  const rQuiet = await runTurn(makeReq(3, { mutVal: 2 }), structuredClone(r2.nextScopeState), {}, 130_000);
  assert.equal(rQuiet.outcome, 'fast_path');
  assert.equal(rQuiet.reason, 'sliding_window_prechat_match');
  assert.equal(rQuiet.messages.filter((m) => m.name === '__jevcache_delta__').length, 1);

  // 6. Two consecutive user turns sharing the same chapterId ('a14') emit BOTH deltas losslessly
  const rSameChap = await runTurn(
    makeReq(3, { omitNewChapter: true, extraUsers: ['u29', 'u30_extra'] }),
    structuredClone(r2.nextScopeState),
    {},
    130_000
  );
  assert.equal(rSameChap.prefixPreserved, true);
  assert.equal(rSameChap.messages.filter((m) => m.name === '__jevcache_delta__').length, 2);

  // 7. Default maxDeltaTokens (16,000) still triggers delta_tokens_limit_projected cleanly
  let stCap = structuredClone(r3.nextScopeState);
  let sawProjected = false;
  for (let t = 4; t <= 7; t++) {
    const rt = await runTurn(makeReq(t), stCap, {}, 100_000 + t * 10_000);
    stCap = rt.nextScopeState;
    if (rt.reason === 'delta_tokens_limit_projected' || rt.reason === 'delta_tokens_limit') {
      sawProjected = true;
      break;
    }
  }
  assert.equal(sawProjected, true, 'default maxDeltaTokens limit must still trigger rebase');

  // 8. Complete cutoff rollover: a10 persists through Turn 9 and rolls to a19 on Turn 10
  let stRoll = r0.nextScopeState;
  for (let t = 1; t <= 10; t++) {
    const rt = await runTurn(makeReq(t, { mutVal: 0 }), stRoll, {}, 100_000 + t * 10_000);
    stRoll = rt.nextScopeState;
    if (t < 10) {
      assert.equal(stRoll.historyCutoff?.key, 'id:a10', `turn ${t} must keep id:a10`);
    } else {
      assert.equal(rt.reason, 'history_cutoff');
      assert.equal(stRoll.historyCutoff?.key, 'id:a19', 'turn 10 must roll anchor cleanly to id:a19');
    }
  }

  // 9. Continue with new assistant a15 + changed memory places D2 after a15 (NOT after a14!)
  const qCont = makeReq(3);
  qCont.ids.delete('u31');
  qCont.chatMeta.chatIdToIndex.delete('u31');
  qCont.chatMeta.lastActiveUserChatId = 'u29';
  qCont.chatMeta.lastActiveUserData = 'write next u29';
  qCont.chatMeta.storeMessageCount = qCont.ids.size;
  qCont.raw.splice(-3, 2, usr('[Continue the last response]'));
  const rCont = await runTurn(qCont, structuredClone(r2.nextScopeState), {}, 130_000);
  const contSeq = rCont.messages
    .filter((m) => m.memo || m.name === '__jevcache_delta__' || m.content === '[Continue the last response]')
    .map((m) =>
      m.name === '__jevcache_delta__'
        ? m.content === r2.nextScopeState.ledger.turns[0].text
          ? 'D1'
          : 'D2'
        : m.memo || 'CONT'
    );
  assert.deepEqual(
    contSeq.slice(-5),
    ['a14', 'D1', 'a15', 'D2', 'CONT'],
    'Continue with active assistant must place D2 after a15, not after a14'
  );

  // 10. Identical-request replay (both processRequestTurn & controller recentRawCache) must NOT bypass deleted/disabled chapter anchor u29
  for (const kind of [{ disableId: 'u29' }, { removeId: 'u29' }]) {
    const qReplay = makeReq(3, kind);
    qReplay.chatMeta.storeMessageCount = qReplay.ids.size;
    if (kind.removeId) qReplay.chatMeta.chatIdToIndex.delete(kind.removeId);
    assert.deepEqual(qReplay.raw, makeReq(3).raw);
    const rReplay = await runTurn(qReplay, structuredClone(r3.nextScopeState), {}, 210_000);
    assert.equal(rReplay.outcome, 'auto_rebase');
    assert.equal(rReplay.reason, 'past_chat_deleted');
    assert.equal(rReplay.nextScopeState.ledger.turns.length, 0);
  }

  // Controller-level recentRawCache bypass within RECENT_REQUEST_TTL_MS when omitted u29 is disabled in store
  const localMap = new Map();
  const pluginMap = new Map();
  const req0 = makeReq(0);
  const chatObj = {
    id: 'c-v0518c',
    message: [...req0.ids].map((id, idx) => ({
      chatId: id,
      role: id.startsWith('u') ? 'user' : 'char',
      data: id.startsWith('u') ? `write next ${id}` : `chapter-${id}`,
    })),
  };
  const ctrlApi = {
    pluginStorage: makeMapDriver(pluginMap),
    getLocalPluginStorage: async () => makeMapDriver(localMap),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-v0518c', name: '하은', chats: [chatObj] }),
    getChatFromIndex: async () => chatObj,
    getCurrentLorebookEntries: async () => [],
  };
  let now = 100_000;
  const ctrl = createJevcacheController(ctrlApi, {
    fetchFn: makeMockJevFetch(),
    nowFn: () => now,
  });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    tailOptimizationEnabled: false,
    dynamicLorebookIsolation: false,
  });
  await ctrl.saveApiKey('sk-or-v1-v0518c', 'openrouter');

  const syncChat = (req) => {
    chatObj.message = [...req.ids].map((id) => ({
      chatId: id,
      role: id.startsWith('u') ? 'user' : 'char',
      data: id.startsWith('u') ? `write next ${id}` : `chapter-${id}`,
      disabled: req.chatMeta.disabledChatIds.has(id),
    }));
  };
  for (const t of [0, 1, 2, 3]) {
    now += 10_000;
    const rq = makeReq(t);
    syncChat(rq);
    await ctrl.handleBeforeRequest(rq.raw, 'model');
  }
  // Within 2 seconds (< RECENT_REQUEST_TTL_MS), disable omitted u29 and resend identical Turn 3
  now += 2_000;
  const rqDis = makeReq(3, { disableId: 'u29' });
  syncChat(rqDis);
  const outDis = await ctrl.handleBeforeRequest(rqDis.raw, 'model');
  assert.equal(outDis.filter((m) => m.name === '__jevcache_delta__').length, 0);
  const lastLog = (await ctrl.getLogs())[0];
  assert.equal(lastLog.event, 'request.auto_rebase');
  assert.equal(lastLog.details.reason, 'past_chat_deleted');
});

function tailCardText(label, tokens) {
  return (label + '\n').padEnd(Math.floor(tokens * 3.8), 'x');
}

const rolling = sys(tailCardText('Rolling card', 5000));
const neighbor = sys(tailCardText('Stable neighbor', 1700).replaceAll('x', 'z'));
const cardKey = (m) => tailChurnKey(m.role, extractTailSlotSignature(m));
const rollingKey = cardKey(rolling);

function planTurn(n, post, prevScopeState = null, options = {}) {
  const chat = Array.from({ length: 2 * n + 1 }, (_, i) =>
    (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
  return processRequestTurn({
    scopeKey: 'churn', apiKey: 'test', nowMs: 1000 + n, settings: DEFAULT_SETTINGS,
    chatMessageIds: new Set(chat.map((m) => m.memo)), prevScopeState,
    currRawMessages: [sys('World rules'), NEW_CHAT, ...chat, ...post],
    evaluateJevFn: async ({ hunks }) => ({
      ok: true, decisions: hunks.map((h) => ({
        hunkId: h.id, action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker',
      })),
    }),
    evaluateTailLayoutFn: async ({ candidateSlots }) => ({
      ok: true, decisions: candidateSlots.map(({ negOffset }) => ({
        negOffset, action: 'freeze_base_and_diff', hoistRole: 'system',
      })),
    }),
    ...options,
  });
}

test('v0.6.18: natural rebases apply pending keeps once and preserve other observations', async () => {
  const initial = await planTurn(0, [sys(rolling.content + '\nold entry')]);
  const base = (await planTurn(1, [sys(rolling.content + '\nnew entry')], initial.nextScopeState)).nextScopeState;
  assert.equal(base.ledger.turns.length, 1);
  const tailChurn = { [rollingKey]: 2, pending: 1, old: 'keep' };
  for (const [reason, card, state, options] of [
    ['implicit_ttl_expired', rolling, {}, { nowMs: 4000000 }],
    ['change_ratio_exceeded', sys(rolling.content.replaceAll('x', 'y')), {}, {}],
    ['history_cutoff', rolling, { historyCutoffPending: true }, {}],
    ['tail_plan_invalidated', { ...rolling, cachePoint: true }, {}, {}],
  ]) {
    const r = await planTurn(2, [card], { ...base, ...state, tailChurn }, options);
    assert.equal(r.reason, reason);
    assert.deepEqual(r.nextScopeState.tailChurn, { ...tailChurn, [rollingKey]: 'keep' });
    assert.equal(r.diag.churnDemotedSlots, 1);
    assert.equal(r.messages.filter((m) => m.content === card.content).length, 1);
    assert.equal(tailChurn[rollingKey], 2);
    assert.equal(base.tailPlan.slots[0].action, 'freeze_base_and_diff');
  }
});

test('v0.6.18: all-keep plans survive a shrinking post without locking or replanning', async () => {
  const post = [rolling, neighbor];
  const base = (await planTurn(0, post)).nextScopeState;
  const tailChurn = Object.fromEntries(post.map((m) => [cardKey(m), 2]));
  const reset = await planTurn(1, post, { ...base, tailChurn, historyCutoffPending: true });
  assert.equal(reset.diag.churnDemotedSlots, 2);
  const state = reset.nextScopeState;
  assert.equal(state.frozenTailSlots.length, 0);
  assert.deepEqual(state.tailPlan.slots.map((s) => s.churnKeep), [true, true]);
  for (const source of ['native_post', 'shifted_post']) {
    let prev = { ...state, tailPlan: { ...state.tailPlan, source } };
    for (const n of [2, 3]) {
      const r = await planTurn(n, [rolling], prev, { evaluateTailLayoutFn: assert.fail });
      assert.equal(r.diag.lockedTailPost, 0);
      assert.equal(r.diag.churnDemotedSlots, undefined);
      prev = r.nextScopeState;
      assert.ok(prev.tailPlan);
      assert.equal(prev.frozenTailSlots.length, 0);
      assert.deepEqual(prev.lastPostMessages.map((m) => m.content), [rolling.content]);
    }
  }
});

test('v0.6.18: balloon and budgetHash cannot re-freeze a keep or charge it to a small neighbor', () => {
  const small = sys(tailCardText('Small neighbor', 700).replaceAll('x', 's'));
  for (const [approved, other] of [[false, small], [true, small], [false, neighbor], [true, neighbor]]) {
    const card = sys(rolling.content.repeat(approved ? 1 : 3));
    const post = [card, other];
    const slot = {
      slotIdx: 0, negOffset: 2, role: 'system', action: 'keep_at_tail',
      signature: extractTailSlotSignature(rolling),
      ...(approved && { budgetHash: hashText(rolling.content) }),
    };
    const activeTailPlan = { postCount: 2, slots: [slot] };
    const part = partitionPostMessagesByTailPlan(post, activeTailPlan);
    const control = freezeHeavyKeptTailSlots(post, part, { activeTailPlan });
    assert.equal(control.newlyFrozenSlots[0].preferredNegOffset, 2);
    const { indices, tokens } = resolveChurnKeeps(post, { [rollingKey]: 'keep' });
    const r = freezeHeavyKeptTailSlots(post, part, {
      activeTailPlan, churnKeepIndices: indices, churnKeepTokens: tokens,
    });
    assert.deepEqual(r.keptOriginalIndices, other === small ? [0, 1] : [0]);
    assert.equal(r.keptEstimatedTokens, historyTokens(other === small ? post : [card]));
  }
});

test('v0.6.18: native and shifted layouts exclude keeps before JEV and tail_budget_override', async () => {
  const tailChurn = { [rollingKey]: 'keep' };
  const seen = [];
  const evaluateTailLayoutFn = async (args) => {
    seen.push([args.candidateSlots.map((s) => s.negOffset), args.contextInfo.estimatedPostTokens]);
    const answers = { s0_action: { choice: 'keep_at_tail', confidence: 0.6 }, s0_recency: { noul: 0.2 } };
    return evaluateTailLayoutWithJev({
      ...args, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ answers }) }),
    });
  };
  const base = (await planTurn(0, [])).nextScopeState;
  const native = await planTurn(1, [rolling, neighbor], { ...base, tailChurn, historyCutoffPending: true },
    { evaluateTailLayoutFn });
  assert.equal(native.nextScopeState.tailPlan.slots[1].fallbackReason, 'tail_budget_override');
  assert.equal(native.diag.keptTailTokens, historyTokens([rolling]));

  const suffix = (text) => [usr('Depth cue'), usr(text), rolling, neighbor, usr('Reply now')];
  const shifted = (chat, prevScopeState) => planTurn(0, [], prevScopeState, {
    chatMessageIds: new Set(), currRawMessages: [sys('World rules'), NEW_CHAT, ...chat], evaluateTailLayoutFn,
  });
  const first = await shifted(suffix('First'));
  const second = await shifted([usr('First'), bot('Reply'), ...suffix('Second')],
    { ...first.nextScopeState, tailChurn });
  assert.equal(second.nextScopeState.tailPlan.source, 'shifted_post');
  assert.deepEqual(seen, [
    [[1], historyTokens([neighbor])],
    [[2], historyTokens(suffix('Second')) - historyTokens([rolling])],
  ]);
});

test('v0.6.18: dynamic 101 follows its card and rejects reused offsets and ambiguous headings', async () => {
  const base = (await planTurn(0, [neighbor])).nextScopeState;
  const changed = sys(rolling.content.replaceAll('x', 'y'));
  const short = sys(tailCardText('Short', 5000));
  for (const [original, post, expected] of [
    [rolling, [changed, sys('footer')], 1],
    [rolling, [sys(changed.content.replace('Rolling card', 'Other card'))], 0],
    [short, [sys(short.content.replaceAll('x', 'y'))], 0],
    [rolling, [sys('Rolling card\nduplicate'), changed], 0],
  ]) {
    const added = (await planTurn(1, [neighbor, original], base)).nextScopeState;
    assert.equal(added.frozenTailSlots.at(-1).negOffset, 101);
    const r = await planTurn(2, [neighbor, ...post], added,
      { settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 1 } });
    const [s] = r.diag.tailSlotDiff;
    assert.equal(s.neg, 101);
    assert.ok(s.deltaTok >= 4000);
    assert.deepEqual(r.nextScopeState.tailChurn, expected ? { [rollingKey]: 1 } : undefined);
  }
});

test('v0.6.18: legacy state, storage round-trip, toggle and manual reset', async () => {
  const { createStorage } = await import('../src/storage.js');
  const local = makeMapDriver(new Map());
  const api = { getLocalPluginStorage: async () => local, pluginStorage: makeMapDriver(new Map()) };
  const { scopeKey } = await resolveChatScope(api, [], DEFAULT_SETTINGS);
  const store = createStorage(api);
  const legacy = (await planTurn(0, [rolling])).nextScopeState;
  assert.ok(!Object.hasOwn(legacy, 'tailChurn'));
  await store.saveScopeState(scopeKey, legacy);
  const next = await planTurn(1, [rolling], await store.getScopeState(scopeKey), { scopeKey });
  assert.equal(next.outcome, 'fast_path');
  const tailChurn = { [rollingKey]: 'keep', once: 1, pending: 2, heavy1: 'h1', heavy2: 'h2' };
  await store.saveScopeState(scopeKey, { ...next.nextScopeState, tailChurn });
  const saved = await createStorage(api).getScopeState(scopeKey);
  assert.deepEqual(saved.tailChurn, tailChurn);
  const off = await planTurn(2, [rolling], saved, {
    scopeKey, settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false },
  });
  assert.equal(off.reason, 'tail_optimization_toggled');
  assert.ok(!Object.hasOwn(off.nextScopeState, 'tailChurn'));
  await createJevcacheController(api).manualResetCurrentScope();
  assert.equal(await store.getScopeState(scopeKey), null);
});

test('v0.6.18: pinSyncFail reports only the primary failure', async () => {
  const pin = sys('Pinned rules', { cachePoint: true });
  const send = (pre, prev) => planTurn(prev ? 1 : 0, [], prev, {
    currRawMessages: [pre, NEW_CHAT, usr('Begin', { memo: 'm0' }),
      ...(prev ? [bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })] : [])],
  });
  const base = (await send(pin)).nextScopeState;
  const plain = sys(pin.content);
  const other = sys('Different rules');
  const invalid = { frozenPreChat: null };
  for (const [expected, pre, overrides] of [
    ['invalid_state', plain, invalid],
    ['current_missing', other, { beforeLastTurn: invalid }],
    ['frozen_missing', plain, { frozenPreChat: [] }],
    ['previous_missing', pin, { lastRawMessages: [other, ...base.lastRawMessages.slice(1)] }],
    [undefined, plain, { beforeLastTurn: invalid }],
  ]) {
    const r = await send(pre, { ...base, ...overrides });
    if (expected) {
      assert.equal(r.reason, 'cache_breakpoint_changed');
      assert.equal(r.diag.pinSyncFail, expected);
    } else {
      assert.notEqual(r.reason, 'cache_breakpoint_changed');
      assert.ok(!Object.hasOwn(r.diag, 'pinSyncFail'));
    }
  }
});

function makeAssistantPost() {
  return [
    sys(tailCardText('Post rules', 3884)),
    bot(tailCardText('Guide A', 6012)),
    usr(tailCardText('Cue', 33)),
    bot(tailCardText('Guide B', 5476)),
    usr(tailCardText('Footer', 411)),
  ];
}

test('v0.6.3-A: paired assistant review requires two safe cards and 1200 tokens on admission and reuse', () => {
  const post = makeAssistantPost();
  const [rules, first, cue, second, footer] = post;
  const chat = [sys('Root'), usr('Ask', { memo: 'u1', removable: true })];
  const ids = new Set(['u1']);
  const ctx = {
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, storeTurnFingerprints: new Set(['user\0Ask']) },
    activeTurnIndex: 1,
    chatCount: 1,
  };
  const analyze = (cards, options = ctx) =>
    analyzeSingleTurnTailSlots([...chat, ...cards], cards.length, options);
  const reviewed = (cards, options) =>
    analyze(cards, options).candidateSlots.filter((s) => s.reviewAssistant).map((s) => s.negOffset);

  assert.deepEqual(analyze(post).slots.map((s) => s.estimatedTokens), [3884, 6012, 33, 5476, 411]);
  assert.deepEqual(reviewed(post), [4, 2]);
  assert.deepEqual(reviewed(post, { ...ctx, chatCount: 0 }), []);
  assert.deepEqual(reviewed(post, { ...ctx, activeTurnIndex: 0 }), []);
  assert.deepEqual(reviewed([usr('Start'), first, cue, second, footer]), []);
  assert.deepEqual(reviewed([rules, first, cue, second]), [], 'terminal prefill');
  assert.deepEqual(reviewed([rules, first, cue, footer]), [], 'lone assistant');
  assert.deepEqual(reviewed([first, cue, second, footer]), [], 'assistant at post start');

  for (const storeTurnFingerprints of [
    undefined, new Set(), new Set(['assistant\0' + first.content.trim()]),
  ]) {
    assert.deepEqual(reviewed(post, { ...ctx, chatMeta: { storeTurnFingerprints } }), []);
  }

  const media = { multimodals: [{ type: 'image', base64: 'AA==' }] };
  const sentinel = '[Continue the last response]';
  for (const invalid of [
    { memo: 'a1' }, { removable: true }, { cachePoint: true },
    { cache_control: { type: 'ephemeral' } }, media, { content: sentinel },
    { name: '__jevcache_delta__' }, { name: ACTIVE_LOREBOOK_MSG_NAME },
    { name: LOREBOOK_POOL_MSG_NAME }, { content: [{ type: 'text', text: first.content }] },
    ...[96, 389, 1199].map((n) => ({ content: tailCardText('Guide A', n) })),
  ]) {
    const cards = [rules, { ...first, ...invalid }, cue, second, footer];
    assert.equal(analyze(cards).candidateSlots.some((s) => s.role === 'assistant'), false);
  }
  const archive = bot(tailCardText('<memory>', 1500));
  assert.deepEqual(reviewed([rules, archive, cue, second, footer]), [], 'archive cannot corroborate');
  for (const invalid of [
    sys('End'), usr('Footer', { memo: 'u1' }), usr('Footer', { removable: true }),
    usr(sentinel), NEW_CHAT, usr('Footer', { name: '__jevcache_delta__' }), usr('Footer', media),
  ]) {
    assert.deepEqual(reviewed([rules, first, cue, second, invalid]), []);
  }

  // The original interior rule relies on the separate rematch size guard.
  const interior = [cue, cue, first, cue, cue, bot('ack'), footer];
  for (const [cards, offsets] of [[post, [4, 2]], [interior, [5]]]) {
    const idx = cards.indexOf(first);
    const slots = analyze(cards).candidateSlots
      .filter((s) => s.reviewAssistant)
      .map((s) => ({ ...s, action: 'freeze_base_and_diff' }));
    const plan = { postCount: cards.length, slots };
    for (const n of [1199, 1200]) {
      const current = cards.slice();
      current[idx] = bot(tailCardText('Guide A', n));
      const expected = n === 1200 ? offsets : [];
      assert.deepEqual(reviewed(current), expected);
      const match = matchTailSlotsInPostMessages(plan, current, { ...ctx, activeNeg: current.length + 1 });
      assert.deepEqual([...match.matchesByNegOffset.keys()], expected);
    }
  }
});

test('v0.6.3-B: one native layout freezes both assistants in order across turns, rerolls and history cutoff', async () => {
  const post = makeAssistantPost();
  const [rules, first, cue, second, footer] = post;
  for (const marker of [false, true]) {
    const pre = [sys('Root'), ...(marker ? [NEW_CHAT] : [])];
    let calls = 0;
    let nowMs = 0;
    const layout = (params) => evaluateTailLayoutWithJev({
      ...params,
      fetchFn: async (_url, req) => {
        calls++;
        const answers = {};
        for (const [i, slot] of JSON.parse(req.body).state.slots.entries()) {
          const lowRiskKeep = slot.role === 'assistant' && slot.negOffsetFromEnd === 2;
          const freeze = slot.role === 'system' || (slot.role === 'assistant' && !lowRiskKeep);
          answers['s' + i + '_action'] = {
            choice: freeze ? 'freeze_base_and_diff' : 'keep_at_tail',
            confidence: lowRiskKeep ? 0.70 : 0.92,
          };
          answers['s' + i + '_role'] = { choice: 'system', confidence: 0.99 };
          answers['s' + i + '_recency'] = { noul: lowRiskKeep ? 0.36 : 0.2 };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
      },
    });
    const run = (turn, prev, cards = post, edited = false) => {
      const ids = new Set(Array.from({ length: 197 + turn * 2 }, (_, i) => 'm' + i));
      // The host drops two old turns on Turn 3 but keeps both IDs in the store.
      const history = [...ids].slice(turn >= 3 ? 180 : 178).map((memo, i) =>
        (i % 2 ? bot : usr)(tailCardText('History ' + memo, 510), { memo, removable: true })
      );
      if (edited) history.at(-1).content = 'Edited question';
      nowMs += 10_000;
      return processRequestTurn({
        scopeKey: 'paired-' + marker,
        currRawMessages: [...pre, ...history, ...cards],
        prevScopeState: prev,
        chatMessageIds: ids,
        liveChatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          storeTurnFingerprints: new Set(history.map((m) => m.role + '\0' + m.content.trim())),
        },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
        apiKey: 'sk-or-v1-test',
        evaluateTailLayoutFn: layout,
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates[0]?.level || 'L0_line',
            sourceCategory: 'memory_summary',
            contradictionProb: 0.05,
            priorityScore: 1,
          })),
        }),
        nowMs,
      });
    };

    const check = (r) => {
      const state = r.nextScopeState;
      assert.deepEqual(state.frozenPreChat, [pre[0], rules, first, second, ...pre.slice(1)]);
      assert.deepEqual(r.messages.slice(0, state.frozenPreChat.length), state.frozenPreChat);
      assert.deepEqual(state.lastPostMessages, [cue, footer]);
      assert.deepEqual(r.messages.slice(-2), [cue, footer]);
      for (const m of post) assert.equal(r.messages.filter((x) => x.content === m.content).length, 1);
      assert.equal(r.diag.postTok, 444);
      assert.equal(r.diag.tailTok, 444);
      assert.equal(calls, 1);
    };

    const r0 = await run(0, null);
    assert.equal(r0.outcome, 'baseline_created');
    assert.deepEqual(r0.diag.jevStages, ['tail_layout']);
    const base = r0.nextScopeState;
    assert.equal(base.tailPlan.source, 'native_post');
    assert.deepEqual(
      base.tailPlan.slots.filter((s) => s.reviewAssistant)
        .map((s) => [s.negOffset, s.action, s.hoistRole, s.fallbackReason]),
      [
        [4, 'freeze_base_and_diff', 'keep_role', null],
        [2, 'freeze_base_and_diff', 'keep_role', 'deadzone_low_recency_override'],
      ]
    );
    assert.deepEqual(
      base.frozenTailSlots.map((s) => [s.negOffset, s.hoistRole]),
      [[5, 'system'], [4, 'keep_role'], [2, 'keep_role']]
    );
    check(r0);

    const r1 = await run(1, base);
    const r2 = await run(2, r1.nextScopeState);
    for (const r of [r1, r2]) {
      assert.equal(r.prefixPreserved, true);
      check(r);
    }
    const replay = await run(2, r2.nextScopeState);
    assert.equal(replay.outcome, 'fast_path_replay');
    assert.deepEqual(replay.messages, r2.messages);
    assert.equal(replay.jevResult, null);
    const reroll = await run(2, replay.nextScopeState, post, true);
    assert.equal(reroll.reason, 'reroll_fast_path');
    assert.equal(reroll.messages.at(-3).content, 'Edited question');
    check(reroll);

    const cut = await run(3, reroll.nextScopeState);
    assert.equal(cut.outcome, 'auto_rebase');
    assert.equal(cut.reason, 'history_cutoff');
    const { singleTurnInputHash: baseHash, ...basePlanWithoutHash } = base.tailPlan;
    assert.ok(typeof baseHash === 'string' && baseHash.length > 0);
    assert.deepEqual(cut.nextScopeState.tailPlan, basePlanWithoutHash);
    check(cut);
    const after = await run(4, cut.nextScopeState);
    assert.equal(after.prefixPreserved, true);
    check(after);

    for (const idx of [1, 3]) {
      const changed = post.slice();
      const update = 'Updated instruction ' + idx;
      changed[idx] = bot(post[idx].content + '\n' + update);
      const r = await run(1, base, changed);
      assert.equal(r.prefixPreserved, true);
      assert.deepEqual(r.diag.tailSlotDiff.map((s) => s.neg), [post.length - idx]);
      assert.ok(r.messages.some((m) => m.name === '__jevcache_delta__' && m.content.includes(update)));
      check(r);
    }

    for (const cards of [
      [rules, { ...first, cachePoint: true }, cue, second, footer],
      [rules, usr('Extra cue'), first, cue, second, footer],
      [rules, first, cue, second],
      [rules, first, cue, bot(tailCardText('Guide B', 1199)), footer],
    ]) {
      const r = await run(1, base, cards);
      assert.equal(r.outcome, 'auto_rebase');
      assert.equal(r.reason, 'tail_plan_invalidated');
      for (const m of cards) assert.equal(r.messages.filter((x) => x.content === m.content).length, 1);
      assert.equal(r.messages.filter((m) => m.content.startsWith('Guide B\n')).length, 1);
    }
  }
});

test('v0.6.17: delayed baseline re-entry needs an unchanged positive store count', async (t) => {
  const answers = {
    s0_action: { choice: 'freeze_base_and_diff', confidence: 0.95 },
    s0_recency: { noul: 0.1 },
  };
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ answers }) });
  for (const [count, ageMs, sealed] of [
    [1, 178_261, true],
    [1, 600_000, true],
    [1, 600_001, false],
    [0, 120_000, true],
    [0, 178_261, false],
  ]) {
    let now = 100_000;
    const local = new Map();
    const state = () => [...local.values()].find((s) => s?.ledger);
    const message = count ? [{ chatId: 'u1', role: 'user', data: 'Ask' }] : [];
    const api = {
      getLocalPluginStorage: async () => makeMapDriver(local),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => ({ id: 'retry', message }),
    };
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn });
    t.after(() => ctrl.disposeTelemetry());
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false });
    await ctrl.saveApiKey('sk-or-v1-test');
    const raw = [
      sys('Root'), sys('Rules'), usr('Ask', { memo: 'u1', removable: true }),
      sys(tailCardText('Archive', 3000)),
    ];
    const out = await ctrl.handleBeforeRequest(raw, 'model');
    const before = structuredClone(state());
    assert.equal(before.lastStoreMessageCount, count);
    assert.ok(before.tailPlan && before.frozenTailSlots.length > 0);
    assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created');

    now += ageMs;
    await ctrl.handleBeforeRequest(out, 'model');
    const { event, details } = (await ctrl.getLogs())[0];
    assert.equal(details.reason === 'reentrant_own_output_sealed', sealed, `count=${count}, age=${ageMs}`);
    if (sealed) {
      assert.equal(event, 'request.passthrough');
      assert.equal(details.reentrantDiag.synthetic, false);
      assert.equal(details.reentrantDiag.ageMs, ageMs);
      for (const key of ['frozenTailSlots', 'lastRawMessages', 'tailPlan']) {
        assert.deepEqual(state()[key], before[key]);
      }
    }
  }
});

test('v0.6.4-B1 restores only exact permutations of emitted leading system messages', async (t) => {
  const start = 100_000;
  let now = start;
  const chat = { id: 'b1', message: [{ chatId: 'u1', role: 'user', data: 'Question' }] };
  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getChatFromIndex: async () => chat,
  };
  const makeCtrl = async (debugLogging = true) => {
    const ctrl = createJevcacheController(api, { nowFn: () => now, fetchFn: makeMockJevFetch() });
    t.after(() => ctrl.disposeTelemetry());
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      debugLogging,
      tailOptimizationEnabled: false,
      dynamicLorebookIsolation: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test');
    return ctrl;
  };
  const run = (ctrl, messages) => ctrl.handleBeforeRequest(structuredClone(messages), 'model');
  const lead = Array.from({ length: 27 }, (_, i) => sys('[Rule] ' + i));
  lead[20] = { ...lead[14] };
  const user = usr('Question', { memo: 'u1', removable: true });
  // Promoting the final rule also lets the non-synthetic retry qualify.
  const raw = [...lead.slice(0, 26), usr(lead[26].content), user];
  const moved = [...lead.slice(0, 14), ...lead.slice(15), lead[14]];
  const tail = [user, usr('delta', { name: '__jevcache_delta__' })];
  const ctrl = await makeCtrl();
  const quiet = await makeCtrl(false);
  for (const c of [ctrl, quiet]) {
    assert.deepEqual(await run(c, raw), [...lead, user]);
  }

  now = start + 35_000;
  assert.deepEqual(await run(ctrl, [...moved, user]), [...lead, user]);
  for (const ageMs of [80_084, 175_241]) {
    now = start + ageMs;
    const out = await run(ctrl, [...moved, ...tail]);
    assert.deepEqual(out, [...lead, ...tail]);
    assert.notEqual(out[14], out[20]);
    const { reason, reentrantDiag: diag, prefix } = (await ctrl.getLogs())[0].details;
    assert.equal(reason, 'reentrant_own_output_sealed');
    assert.equal(diag.ageMs, ageMs);
    assert.equal(diag.synthetic, true);
    assert.equal(diag.firstLeadDiff, 14);
    assert.equal(diag.restoredLeadOrder, true);
    // Only the first synthetic retry adds the delta after the 27 rules and the user.
    assert.equal(prefix.firstDiff?.seg, ageMs === 80_084 ? 29 : undefined);
    assert.equal((await ctrl.getStats()).totalRequests, 1);
  }
  assert.deepEqual(await run(quiet, [...moved, ...tail]), [...lead, ...tail]);
  assert.deepEqual(await quiet.getLogs(), []);

  const unchanged = async (c, prefix) => {
    const incoming = [...prefix, ...tail];
    assert.deepEqual(await run(c, incoming), incoming);
    const { reason, reentrantDiag } = (await c.getLogs())[0].details;
    assert.equal(reason, 'reentrant_own_output_sealed');
    assert.equal(Object.hasOwn(reentrantDiag, 'restoredLeadOrder'), false);
    return reentrantDiag;
  };
  const shorter = moved.slice(0, -1);
  await unchanged(ctrl, [...shorter, sys('[Rule] 99')]);
  await unchanged(ctrl, [...shorter, lead[15]]); // Same distinct rules, different counts.
  await unchanged(ctrl, [...shorter, { ...lead[14], cachePoint: true }]);
  await unchanged(ctrl, [...moved, sys('Extra')]);
  await unchanged(ctrl, shorter);
  chat.message.push({ chatId: 'a1', role: 'char', data: 'Reply' });
  await unchanged(ctrl, moved);
  chat.message.pop();
  const fresh = await makeCtrl();
  assert.equal((await unchanged(fresh, moved)).firstLeadDiff, null);
  now = start + 600_001;
  await unchanged(ctrl, moved);
});

test('v0.6.4-A1: sendChatAsSystem keeps one frozen user memory across a slide, Continue and rebase', async () => {
  const { CONTINUE_SENTINEL, DELTA_MSG_NAME } = await import('../src/scope.js');
  const turns = Array.from({ length: 10 }, (_, i) =>
    sys((i % 2 ? 'assistant: Reply ' : 'user: Turn ') + i, { memo: 'm' + i, removable: true })
  );
  const base = usr(tailCardText('[Memory] Travel log', 1700), { removable: true });
  const update = 'The captain found the missing key.';
  const live = { ...base, content: base.content + '\n' + update };
  const run = (history, cards, prevScopeState, nowMs, seal = true) => {
    const ids = new Set(turns.map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 'v064-memory',
      currRawMessages: [sys('World rules.'), NEW_CHAT, ...history, ...cards],
      prevScopeState,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      settings: {
        ...DEFAULT_SETTINGS,
        hoistSystemPreChat: seal,
        dynamicLorebookIsolation: false,
        implicitTtlSeconds: 60,
      },
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: async ({ candidateSlots }) => ({
        ok: true,
        callCount: 1,
        decisions: candidateSlots.map((s) => ({
          negOffset: s.negOffset,
          action: 'freeze_base_and_diff',
          hoistRole: 'keep_role',
          actionConfidence: 0.95,
          recencyProb: 0.1,
        })),
      }),
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.95,
          boundaryLevel: h.candidates[0].level,
          sourceCategory: 'memory_summary',
          contradictionProb: 0.05,
          priorityScore: 1,
        })),
      }),
      nowMs,
    });
  };

  const checkCard = (r, card) => {
    const { frozenPreChat, frozenTailSlots, lastPostMessages } = r.nextScopeState;
    assert.equal(frozenTailSlots[0]?.hoistRole, 'keep_role');
    assert.deepEqual(frozenPreChat.filter((m) => m.content === card.content), [card]);
    assert.deepEqual(r.messages.slice(0, frozenPreChat.length), frozenPreChat);
    const tail = r.messages.slice(frozenPreChat.length);
    assert.equal(tail.some((m) => m.content.includes(card.content)), false, 'duplicate memory');
    assert.equal(lastPostMessages.length, 0);
  };
  const checkUpdate = (r) => {
    checkCard(r, base);
    const deltas = r.messages.filter((m) => m.name === DELTA_MSG_NAME);
    assert.equal(deltas.length, 1);
    assert.ok(deltas[0].content.includes(update));
    assert.equal(r.messages.some((m) => m.content === live.content), false);
  };

  const first = await run(turns.slice(0, 5), [base], null, 1000);
  assert.equal(first.outcome, 'baseline_created');
  checkCard(first, base);

  const slide = await run(turns.slice(2, 7), [live], first.nextScopeState, 2000);
  assert.equal(slide.outcome, 'relocated');
  assert.equal(slide.diag.frontTrimmed, 2);
  assert.equal(slide.diag.midDeleted, 0);
  assert.deepEqual(slide.diag.tailSlotDiff.map((s) => [s.neg, s.hunks]), [[1, 1]]);
  checkUpdate(slide);

  const sentinel = sys(CONTINUE_SENTINEL, { removable: true });
  const cont = await run([...turns.slice(2, 8), sentinel], [live], slide.nextScopeState, 3000);
  assert.equal(cont.outcome, 'continue_transient');
  assert.equal(cont.reason, 'continue_prefix_preserved');
  assert.equal(cont.messages.at(-1).content, CONTINUE_SENTINEL);
  checkUpdate(cont);

  const rebase = await run(turns.slice(2, 9), [live], slide.nextScopeState, 100000);
  assert.equal(rebase.outcome, 'auto_rebase');
  assert.equal(rebase.reason, 'implicit_ttl_expired');
  checkCard(rebase, live);
  assert.equal(rebase.messages.some((m) => m.name === DELTA_MSG_NAME || m.content === base.content), false);

  // A second large card arrives on the rebase turn.
  const extra = usr(tailCardText('[Archive] Ship manifest', 2200));
  const heavy = await run(turns.slice(2, 9), [live, extra], slide.nextScopeState, 100000);
  assert.equal(heavy.reason, 'implicit_ttl_expired');
  checkCard(heavy, live);
  assert.deepEqual(heavy.nextScopeState.frozenSentPrefix.at(-1), extra);
  assert.equal(heavy.nextScopeState.frozenTailSlots.at(-1).dynamicAppend, true);

  // An under-budget card stays live on the next turn.
  const small = usr(tailCardText('[Memory] Travel log', 900), { removable: true });
  const light = await run(turns.slice(0, 5), [small], null, 1000);
  assert.equal(light.nextScopeState.tailPlan, null);
  const planned = await run(turns.slice(2, 7), [small], light.nextScopeState, 2000);
  assert.equal(planned.nextScopeState.tailPlan, null);
  assert.deepEqual(planned.nextScopeState.lastPostMessages, [small]);
  assert.deepEqual(planned.messages.filter((m) => m.content === small.content), [small]);

  // Without sealing, the only user message must survive at the tail.
  const unsealed = await run(turns.slice(0, 5), [base], null, 1000, false);
  assert.deepEqual(unsealed.nextScopeState.frozenTailSlots, []);
  assert.deepEqual(unsealed.nextScopeState.lastPostMessages, [base]);
  assert.deepEqual(unsealed.messages.filter((m) => m.role !== 'system'), [base]);

  // An existing dialogue in preChat permits freezing even without sealing.
  const pair = [usr('Example input'), bot('Example response')];
  const demo = await run([...pair, ...turns.slice(0, 5)], [base], null, 1000, false);
  checkCard(demo, base);

  // Only the pinned dynamic card supplies a user role after the original card leaves.
  const dyn = await run(turns.slice(2, 7), [base, extra], unsealed.nextScopeState, 2000, false);
  assert.equal(dyn.nextScopeState.frozenTailSlots[0]?.dynamicAppend, true);
  const solo = await run(turns.slice(4, 9), [extra], dyn.nextScopeState, 3000, false);
  const slidingCont = await run([...turns.slice(5), sentinel], [extra], solo.nextScopeState, 4000, false);
  assert.equal(slidingCont.reason, 'continue_prefix_preserved');
  for (const r of [solo, slidingCont]) {
    assert.deepEqual(r.messages.filter((m) => m.role === 'user'), [extra]);
    assert.deepEqual(r.messages[r.nextScopeState.frozenPreChat.length], extra);
  }

  // Appending the first keep_role slot lets the second freeze on the same turn.
  const short = usr(tailCardText('[Archive] Ship manifest', 200));
  const seed = await run(turns.slice(0, 5), [small, short], null, 1000, false);
  const grown = await run(turns.slice(2, 7), [small, extra], seed.nextScopeState, 2000, false);
  assert.deepEqual(grown.nextScopeState.frozenPreChat, seed.nextScopeState.frozenPreChat);
  assert.deepEqual(grown.nextScopeState.frozenTailSlots.map((s) => s.dynamicAppend), [true, true]);
  assert.deepEqual(grown.nextScopeState.lastPostMessages, []);
  assert.deepEqual(grown.messages.filter((m) => m.role === 'user'), [small, extra]);
  assert.deepEqual(grown.nextScopeState.frozenSentPrefix.slice(-2), [small, extra]);
});

test('v0.6.4-A3: the 1500-token deferral cap applies only to system chat', async () => {
  const { historyTokens } = await import('../src/scope.js');
  const lore = {
    id: 'harbor', comment: 'Harbor', content: 'The harbor gates close at dusk.', alwaysActive: false,
  };
  for (const [role, tokens, defer] of [
    ['system', 1500, true],
    ['system', 1501, false],
    ['system', 14000, false],
    ['user', 14000, true],
  ]) {
    const turn = { role, memo: 'u1', removable: true, content: tailCardText('user: Voyage', tokens) };
    assert.equal(historyTokens([turn]), tokens);
    const r = await processRequestTurn({
      scopeKey: 'v064-' + role + tokens,
      currRawMessages: [sys('World rules.'), sys(lore.content), NEW_CHAT, turn],
      prevScopeState: null,
      chatMessageIds: new Set(['u1']),
      lorebookEntries: [lore],
      settings: {
        ...DEFAULT_SETTINGS,
        dynamicLorebookIsolation: true,
        insertPosition: 'before_last_user',
        debugLogging: true,
      },
      apiKey: 'sk-or-v1-test',
      nowMs: 1000,
    });
    assert.equal(r.outcome, 'baseline_created');
    assert.equal(r.diag.activeRole, role);
    assert.equal(r.diag.deferredTok, defer ? tokens : 0);
    const { frozenSentPrefix, lastDeferredTailMessages } = r.nextScopeState;
    const isTurn = (m) => m.memo === turn.memo && m.content === turn.content;
    assert.equal(frozenSentPrefix.some(isTurn), !defer);
    assert.equal(lastDeferredTailMessages.some(isTurn), defer);
    assert.equal(r.messages.filter(isTurn).length, 1);
    const active = r.messages.findIndex((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
    assert.ok(active >= 0 && r.messages[active].content.includes(lore.content));
    assert.equal(r.messages.findIndex(isTurn), active + (defer ? 1 : -1));
  }
});

test('v0.6.5-B3: only replace_state reports the removed item in a frozen memory card', async () => {
  const { DELTA_MSG_NAME } = await import('../src/scope.js');
  const chat = ['u1', 'a1', 'u2', 'a2', 'u3'].map((memo, i) =>
    (i % 2 ? bot : usr)('Turn ' + i, { memo })
  );
  const base = tailCardText('[Inventory]', 1300) + '\n- 지도\n- 은색 열쇠\n- 횃불';
  const card = base + '\n' + tailCardText('Notes', 400);
  for (const [updateMode, dynamic] of [
    ['replace_state', false], ['replace_state', true], ['retrieval_set', false], [undefined, false],
  ]) {
    const run = (turn, text, prevScopeState = null) => processRequestTurn({
      scopeKey: 'b3-' + updateMode + dynamic,
      currRawMessages: [sys('World rules.'), ...chat.slice(0, 2 * turn - 1), sys(text)],
      prevScopeState,
      chatMessageIds: new Set(chat.map((m) => m.memo)),
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: async ({ candidateSlots }) => ({
        ok: true,
        decisions: candidateSlots.map(({ negOffset }) => ({
          negOffset, updateMode, budgetEligible: dynamic,
          action: dynamic ? 'keep_at_tail' : 'freeze_base_and_diff',
        })),
      }),
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        decisions: hunks.map((h) => ({
          hunkId: h.id, action: 'relocate_to_tail', sourceCategory: 'status_tracker',
        })),
      }),
    });
    const first = await run(1, dynamic ? base : card);
    const frozen = dynamic ? await run(2, card, first.nextScopeState) : first;
    const state = frozen.nextScopeState;
    assert.equal(state.tailPlan.slots.at(-1).updateMode, updateMode ?? null);
    assert.equal(state.frozenTailSlots[0].dynamicAppend, dynamic);
    assert.equal(state.frozenTailSlots[0].updateMode, updateMode ?? null);

    const next = await run(dynamic ? 3 : 2, card.replace('- 은색 열쇠\n', ''), state);
    const delta = next.messages.find((m) => m.name === DELTA_MSG_NAME);
    const replace = updateMode === 'replace_state';
    assert.equal(next.diag.tailSlotDiff[0].hunks, replace ? 1 : 0);
    if (replace) assert.match(delta.content, /제거\/비활성화됨: .*\)\n- 은색 열쇠/);
    else assert.equal(delta, undefined);
  }
});

test('v0.7.1: tailChurnKey hashes short structural opening tags without altering >=6-char keys or plain Short', () => {
  assert.equal(
    tailChurnKey('system', extractTailSlotSignature({ content: '<db>\nbody' })),
    hashText('system\0tag\0<db>')
  );
  assert.equal(
    tailChurnKey('user', extractTailSlotSignature({ content: '[상태]\nbody' })),
    hashText('user\0tag\0[상태]')
  );
  assert.equal(
    tailChurnKey('system', extractTailSlotSignature({ content: '## AB\nbody' })),
    hashText('system\0tag\0## ab')
  );
  assert.equal(
    tailChurnKey('system', extractTailSlotSignature({ content: '<rules>\nbody' })),
    hashText('system\0<rules>')
  );
  assert.equal(
    tailChurnKey('system', extractTailSlotSignature({ content: 'Short\nbody' })),
    null
  );
  assert.equal(
    tailChurnKey('system', extractTailSlotSignature({ content: '## A\nbody' })),
    null
  );
});

test('Stage 2-B: projectHistory recovers overlap_changed via verified plain-slide carry only when DB source hash is unchanged', () => {
  const sys = { role: 'system', content: 'World rules '.repeat(60) };
  const makeMsg = (i, content = `History turn ${i} ` + 'detail '.repeat(260)) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: `h${i}`,
    removable: true,
    content,
  });
  const longAll = Array.from({ length: 28 }, (_, i) => makeMsg(i));
  const longIds = new Set(longAll.map((m) => m.memo));
  const longMeta = {
    allChatIds: longIds,
    disabledChatIds: new Set(),
    chatIdToHash: new Map(longAll.map((m) => [m.memo, hashText(m.content)])),
    chatIdToIndex: new Map(longAll.map((m, i) => [m.memo, i])),
    storeMessageCount: longAll.length,
  };
  const longPrevRaw = [sys, ...longAll.slice(0, 20)];
  const longPrev = {
    historyCutoff: { key: 'id:h2', pinned: 0 },
    lastRawMessages: longPrevRaw,
    lastRawHash: 'lp-hash',
    chapterSourceHashes: Object.fromEntries(longAll.slice(0, 20).map((m) => [m.memo, hashText(m.content)])),
    carriedChapterMemos: [],
  };
  const longCurr = [
    sys,
    ...longAll.slice(4, 23).map((m) =>
      m.memo === 'h16' ? { ...m, content: `${m.content} (aged)` } : m
    ),
  ];

  // Case 1: front-slide evicts old.key (h2) AND one recent overlapping turn (h16) has display-aged text
  // with UNCHANGED DB chatIdToHash -> recovers as verified `mixed: 'plain'` cutoff anchor!
  const rec = projectHistory(longCurr, longCurr, longPrev, longIds, longMeta, 50000, true, 'lc-hash-ok', true);
  assert.equal(rec.state.historyCutoff?.mixed, 'plain');
  assert.equal(rec.cutoffDiag?.stop, 'activated');
  assert.equal(rec.cutoffDiag?.proj?.recoveredOverlap, true);
  assert.equal(rec.cutoffDiag?.transition, 'recovered');
  assert.ok(rec.clean.some((m) => m.memo === 'h16' && m.content.includes('(aged)')));

  // Case 2: SAME scenario, but h16's DB source hash ALSO changed (genuine user edit) -> MUST NOT recover!
  const editedMeta = {
    ...longMeta,
    chatIdToHash: new Map(longMeta.chatIdToHash),
  };
  editedMeta.chatIdToHash.set('h16', hashText('genuinely edited user/assistant text'));
  const rej = projectHistory(longCurr, longCurr, longPrev, longIds, editedMeta, 50000, true, 'lc-hash-edit', true);
  assert.equal(rej.state.historyCutoff, null);
  assert.equal(rej.cutoffDiag?.stop, 'overlap_changed');
  assert.equal(rej.cutoffDiag?.proj?.stop, 'source');
});

test('v0.7.21-B5: cache_breakpoint_changed emits zero-PII pinDiag under debugLogging only', async () => {
  const pin = sys('Pinned rules private text', { cachePoint: true });
  const preRule = sys('Static base rules');
  const send = (rawMsgs, prev, debugLogging = true) =>
    planTurn(prev ? 1 : 0, [], prev, {
      currRawMessages: rawMsgs,
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
      },
    });

  // Case 1: frozen_missing (cachePoint toggled off on curr so syncPins runs, but pin is absent from frozenPreChat)
  const plainPin = sys(pin.content);
  const base1 = (
    await send([preRule, pin, NEW_CHAT, usr('Begin', { memo: 'm0' })], null)
  ).nextScopeState;
  const rFrozen = await send(
    [preRule, plainPin, NEW_CHAT, usr('Begin', { memo: 'm0' }), bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })],
    { ...base1, frozenPreChat: [preRule] }
  );
  assert.equal(rFrozen.reason, 'cache_breakpoint_changed');
  assert.equal(rFrozen.diag.pinSyncFail, 'frozen_missing');
  assert.deepEqual(rFrozen.diag.pinDiag, {
    prevChatStart: 3,
    currChatStart: 3,
    frozenPreLen: 1,
    frozenPrefixLen: base1.frozenSentPrefix.length,
    prevPrePins: 1,
    currPrePins: 0,
    prevChatPins: 0,
    currChatPins: 0,
    failPinRole: 'system',
    failPinIdKind: 'none',
    inPrevPreMatches: 1,
    inCurrPreMatches: 1,
    inPrevChatMatches: 0,
    inCurrChatMatches: 0,
    inCurrChatPinMatches: 0,
    inFrozenPrefixMatches: 1,
  });
  assert.ok(!JSON.stringify(rFrozen.diag.pinDiag).includes('private'));

  // Case 2: current_missing where the exact pinned message moved into currChat with cachePoint preserved
  const movedChatPin = { role: 'system', content: 'Moved pinned card private', memo: 'card1', cachePoint: true };
  const base2 = (
    await send([preRule, movedChatPin, NEW_CHAT, usr('Begin', { memo: 'm0' })], null)
  ).nextScopeState;
  const rMoved = await send(
    [preRule, NEW_CHAT, usr('Begin', { memo: 'm0' }), movedChatPin, bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })],
    base2
  );
  assert.equal(rMoved.reason, 'cache_breakpoint_changed');
  assert.equal(rMoved.diag.pinSyncFail, 'current_missing');
  assert.equal(rMoved.diag.pinDiag.prevChatStart, 3);
  assert.equal(rMoved.diag.pinDiag.currChatStart, 2);
  assert.equal(rMoved.diag.pinDiag.prevPrePins, 1);
  assert.equal(rMoved.diag.pinDiag.currPrePins, 0);
  assert.equal(rMoved.diag.pinDiag.prevChatPins, 0);
  assert.equal(rMoved.diag.pinDiag.currChatPins, 1);
  assert.equal(rMoved.diag.pinDiag.failPinRole, 'system');
  assert.equal(rMoved.diag.pinDiag.failPinIdKind, 'memo');
  assert.equal(rMoved.diag.pinDiag.inPrevPreMatches, 1);
  assert.equal(rMoved.diag.pinDiag.inCurrPreMatches, 0);
  assert.equal(rMoved.diag.pinDiag.inPrevChatMatches, 0);
  assert.equal(rMoved.diag.pinDiag.inCurrChatMatches, 1);
  assert.equal(rMoved.diag.pinDiag.inCurrChatPinMatches, 1);
  assert.equal(rMoved.diag.pinDiag.inFrozenPrefixMatches, 1);

  // Case 3: debugLogging = false omits pinDiag
  const rQuiet = await send(
    [preRule, NEW_CHAT, usr('Begin', { memo: 'm0' }), movedChatPin, bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })],
    base2,
    false
  );
  assert.equal(rQuiet.reason, 'cache_breakpoint_changed');
  assert.equal(rQuiet.diag.pinSyncFail, 'current_missing');
  assert.equal(Object.hasOwn(rQuiet.diag, 'pinDiag'), false);

  // Case 4: successful syncPins omits both pinSyncFail and pinDiag
  const rSynced = await send(
    [preRule, sys(pin.content), NEW_CHAT, usr('Begin', { memo: 'm0' }), bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })],
    base1,
    true
  );
  assert.notEqual(rSynced.reason, 'cache_breakpoint_changed');
  assert.equal(Object.hasOwn(rSynced.diag, 'pinSyncFail'), false);
  assert.equal(Object.hasOwn(rSynced.diag, 'pinDiag'), false);

  // Case 5 (R1 MAJOR-1): non-string memo on pinned pre-chat message must NOT throw or fail_open under debugLogging
  const numMemoPin = { role: 'system', content: 'Numeric memo pin private', memo: 42, cachePoint: true };
  const baseNum = (
    await send([preRule, numMemoPin, NEW_CHAT, usr('Begin', { memo: 'm0' })], null, true)
  ).nextScopeState;
  const rNum = await send(
    [preRule, NEW_CHAT, usr('Begin', { memo: 'm0' }), bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })],
    baseNum,
    true
  );
  assert.equal(rNum.outcome, 'auto_rebase');
  assert.equal(rNum.reason, 'cache_breakpoint_changed');
  assert.equal(rNum.diag.pinSyncFail, 'current_missing');
  assert.equal(rNum.diag.pinDiag.failPinIdKind, 'other');

  // Case 6 (R1 MAJOR-2): non-standard role label on pinned pre-chat message is sanitized to 'other'
  const customRolePin = { role: 'ExampleCharacter', content: 'Custom role pin private', memo: 'cr1', cachePoint: true };
  const baseRole = (
    await send([preRule, customRolePin, NEW_CHAT, usr('Begin', { memo: 'm0' })], null, true)
  ).nextScopeState;
  const rRole = await send(
    [preRule, NEW_CHAT, usr('Begin', { memo: 'm0' }), bot('OK', { memo: 'm1' }), usr('Next', { memo: 'm2' })],
    baseRole,
    true
  );
  assert.equal(rRole.outcome, 'auto_rebase');
  assert.equal(rRole.reason, 'cache_breakpoint_changed');
  assert.equal(rRole.diag.pinDiag.failPinRole, 'other');
  assert.ok(!JSON.stringify(rRole.diag.pinDiag).includes('ExampleCharacter'));
});

test('v0.7.22: trailing_non_assistant_guard prevents emitted prompt from ending with assistant role', async () => {
  const sysMsg = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const usrMsg = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const botMsg = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const marker = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };
  const makeCard = (label, tok) =>
    `${label}\n${'X'.repeat(Math.max(10, Math.floor(tok * 3.8) - label.length - 1))}`;

  const hist = (n) =>
    Array.from({ length: 2 * n + 1 }, (_, i) =>
      (i % 2 ? botMsg : usrMsg)(`turn ${i}`, { memo: `c${i}`, removable: true })
    );
  const makeCtx = (raw, h) => {
    const ids = new Set(h.map((m) => m.memo));
    return {
      chatMessageIds: ids,
      chatMeta: { allChatIds: ids, storeMessageCount: ids.size },
      activeTurnIndex: raw.indexOf(h.at(-1)),
      chatCount: h.length,
    };
  };

  // 1) Exact production layout: [..., a:81 (assistant_tail_card), u:782]
  const sBig = sysMsg(makeCard('PostSys', 1300));
  const a81 = botMsg(makeCard('AsstTail', 81));
  const u782 = usrMsg(makeCard('UserFooter', 782));
  const h0 = hist(1);
  const raw0 = [sysMsg(makeCard('Root', 200)), marker, ...h0, sBig, a81, u782];
  const ctx0 = makeCtx(raw0, h0);
  const single = analyzeSingleTurnTailSlots(raw0, 3, ctx0);
  assert.equal(single.slots[2].lockedKeepAtTail, true);
  assert.equal(single.slots[2].lockReason, 'trailing_non_assistant_guard');
  assert.equal(single.candidateSlots.some((s) => s.currMsg === u782), false);
  assert.equal(single.candidateSlots.some((s) => s.currMsg === sBig), true);

  const h1 = hist(2);
  const raw1 = [sysMsg(makeCard('Root', 200)), marker, ...h1, sBig, a81, u782];
  const shifted = analyzeShiftedTailSlots(raw0, raw1, 3, [], makeCtx(raw1, h1));
  assert.equal(shifted.slots[2].lockedKeepAtTail, true);
  assert.equal(shifted.slots[2].lockReason, 'trailing_non_assistant_guard');
  assert.equal(shifted.candidateSlots.some((s) => s.currMsg === u782), false);

  const freezeAllLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'freeze_base_and_diff',
      hoistRole: s.role === 'system' ? 'system' : 'keep_role',
      actionConfidence: 0.99,
      recencyProb: 0.05,
    })),
  });
  const t0 = await processRequestTurn({
    scopeKey: 'v0722-prod',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: ctx0.chatMessageIds,
    chatMeta: ctx0.chatMeta,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAllLayout,
    nowMs: 1000,
  });
  assert.equal(t0.messages.at(-1).role, 'user');
  assert.equal(t0.messages.at(-1).content, u782.content);
  assert.equal(t0.messages.filter((m) => m.content === u782.content).length, 1);
  const t1 = await processRequestTurn({
    scopeKey: 'v0722-prod',
    currRawMessages: raw1,
    prevScopeState: t0.nextScopeState,
    chatMessageIds: makeCtx(raw1, h1).chatMessageIds,
    chatMeta: makeCtx(raw1, h1).chatMeta,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAllLayout,
    nowMs: 5000,
  });
  assert.equal(t1.messages.at(-1).role, 'user');
  assert.equal(t1.messages.at(-1).content, u782.content);
  assert.equal(t1.messages.filter((m) => m.content === u782.content).length, 1);

  // 2) Large user card before locked tiny user card stays optimizable
  const u2000 = usrMsg(makeCard('BigUser', 2000));
  const u20 = usrMsg('tiny footer');
  const rawTiny = [sysMsg('Root'), marker, ...h0, a81, u2000, u20];
  const singleTiny = analyzeSingleTurnTailSlots(rawTiny, 3, makeCtx(rawTiny, h0));
  assert.equal(singleTiny.slots[1].lockedKeepAtTail, false);
  assert.equal(singleTiny.candidateSlots.some((s) => s.currMsg === u2000), true);

  // 3) User card followed by tiny system card: u782 stays guarded even with hoistSystemPreChat=false
  const sTiny = sysMsg('tiny sys');
  const rawSysTail = [sysMsg('Root'), marker, ...h0, a81, u782, sTiny];
  const singleSysTail = analyzeSingleTurnTailSlots(rawSysTail, 3, makeCtx(rawSysTail, h0));
  assert.equal(singleSysTail.slots[1].lockedKeepAtTail, true);
  assert.equal(singleSysTail.slots[1].lockReason, 'trailing_non_assistant_guard');

  // 4) Chat ending with assistant + post [u2200] (priorEndsWithAssistant=true) blocks dynamic freeze
  const hAsst = [...hist(1), botMsg('last assistant turn', { memo: 'a_last', removable: true })];
  const u2200 = usrMsg(makeCard('HeavyUserPost', 2200));
  const dynAsst = freezeHeavyKeptTailSlots(
    [u2200],
    { keptPostMessages: [u2200], keptOriginalIndices: [0], keptEstimatedTokens: 2200 },
    {
      hasPriorNonSystem: true,
      priorEndsWithAssistant: true,
      chatMessageIds: new Set(hAsst.map((m) => m.memo)),
      chatMeta: { allChatIds: new Set(hAsst.map((m) => m.memo)) },
      hoistToTop: true,
    }
  );
  assert.equal(dynAsst.changed, false);
  assert.equal(dynAsst.keptPostMessages.at(-1).role, 'user');

  // 5) Dynamic freeze refuses to freeze u2200 after a:81 even when keptEstimatedTokens > 1500
  const dynPost = freezeHeavyKeptTailSlots(
    [a81, u2200],
    { keptPostMessages: [a81, u2200], keptOriginalIndices: [0, 1], keptEstimatedTokens: 2281 },
    {
      hasPriorNonSystem: true,
      priorEndsWithAssistant: false,
      chatMessageIds: ctx0.chatMessageIds,
      chatMeta: ctx0.chatMeta,
      hoistToTop: true,
    }
  );
  assert.equal(dynPost.changed, false);
  assert.equal(dynPost.keptPostMessages.at(-1).role, 'user');

  // 6) Persisted legacy broken tailPlan auto-heals via trailing_assistant_exposed
  const legacyPlan = {
    version: 1,
    source: 'native_post',
    postCount: 3,
    activeTurnNegOffset: null,
    createdAtMs: 500,
    slots: [
      { slotIdx: 0, negOffset: 3, role: 'system', action: 'freeze_base_and_diff', hoistRole: 'system', locked: false, signature: extractTailSlotSignature(sBig) },
      { slotIdx: 1, negOffset: 2, role: 'assistant', action: 'keep_at_tail', hoistRole: 'keep_role', locked: true, lockReason: 'assistant_tail_card', signature: extractTailSlotSignature(a81) },
      { slotIdx: 2, negOffset: 1, role: 'user', action: 'freeze_base_and_diff', hoistRole: 'keep_role', locked: false, signature: extractTailSlotSignature(u782) },
    ],
  };
  const diagOut = {};
  assert.equal(validateTailPlan(legacyPlan, raw0, 3, ctx0, diagOut), false);
  assert.equal(diagOut.reason, 'trailing_assistant_exposed');

  const brokenState = {
    ...t0.nextScopeState,
    frozenPreChat: [sysMsg(makeCard('Root', 200)), sBig, u782, marker],
    frozenSentPrefix: [sysMsg(makeCard('Root', 200)), sBig, u782, marker, ...h0],
    lastPostMessages: [a81],
    tailPlan: legacyPlan,
    frozenTailSlots: [
      { slotIdx: 0, negOffset: 3, role: 'system', action: 'freeze_base_and_diff', hoistRole: 'system', signature: extractTailSlotSignature(sBig), baseMessage: sBig },
      { slotIdx: 2, negOffset: 1, role: 'user', action: 'freeze_base_and_diff', hoistRole: 'keep_role', signature: extractTailSlotSignature(u782), baseMessage: u782 },
    ],
  };
  const healed = await processRequestTurn({
    scopeKey: 'v0722-prod',
    currRawMessages: raw1,
    prevScopeState: brokenState,
    chatMessageIds: makeCtx(raw1, h1).chatMessageIds,
    chatMeta: makeCtx(raw1, h1).chatMeta,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAllLayout,
    nowMs: 9000,
  });
  assert.equal(healed.outcome, 'auto_rebase');
  assert.equal(healed.reason, 'tail_plan_invalidated');
  assert.equal(healed.messages.at(-1).role, 'user');
  assert.equal(healed.messages.at(-1).content, u782.content);
  assert.equal(healed.messages.filter((m) => m.content === u782.content).length, 1);

  // 7) Deliberate assistant prefill (raw ends with assistant) is untouched
  const rawPrefill = [sysMsg('Root'), marker, ...h0, sBig, a81];
  const partPrefill = partitionPostMessagesByTailPlan(
    [sBig, a81],
    {
      version: 1,
      postCount: 2,
      slots: [
        { slotIdx: 0, negOffset: 2, role: 'system', action: 'freeze_base_and_diff', signature: extractTailSlotSignature(sBig) },
        { slotIdx: 1, negOffset: 1, role: 'assistant', action: 'keep_at_tail', signature: extractTailSlotSignature(a81) },
      ],
    },
    { hasPriorNonSystem: true, priorEndsWithAssistant: true, ctx: makeCtx(rawPrefill, h0) }
  );
  assert.deepEqual(partPrefill.keptPostMessages, [a81]);

  // 8) Continue fast-path with trailing sentinel does not falsely trigger trailing_assistant_exposed
  const contPlan = {
    version: 1,
    source: 'native_post',
    postCount: 1,
    slots: [
      { slotIdx: 0, negOffset: 1, role: 'system', action: 'freeze_base_and_diff', hoistRole: 'system', signature: extractTailSlotSignature(sBig) },
    ],
  };
  const contDiag = {};
  assert.equal(
    validateTailPlan(
      contPlan,
      [sysMsg('Root'), marker, ...hAsst, sBig],
      1,
      { ...makeCtx([sysMsg('Root'), marker, ...hAsst, sBig], hAsst), hasTrailingContinueSentinel: true },
      contDiag
    ),
    true
  );
  assert.equal(contDiag.reason, undefined);
});

test('v0.7.22-R1: fixes identical replay, Continue passthrough, sealed system footer, active lorebook, keep-only convergence, and paired review', async () => {
  const sysMsg = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const usrMsg = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const botMsg = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const marker = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };
  const makeCard = (label, tok) =>
    `${label}\n${'X'.repeat(Math.max(10, Math.floor(tok * 3.8) - label.length - 1))}`;
  const hist = (n, endAsst = false) =>
    Array.from({ length: 2 * n + 1 + Number(endAsst) }, (_, i) =>
      (i % 2 ? botMsg : usrMsg)(`turn ${i}`, { memo: `r${i}`, removable: true })
    );
  const makeMeta = (h) => {
    const ids = new Set(h.map((m) => m.memo));
    return {
      ids,
      meta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        storeTurnFingerprints: new Set(h.map((m) => `${m.role}\0${m.content.trim()}`)),
      },
    };
  };
  const freezeAll = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'freeze_base_and_diff',
      hoistRole: s.role === 'system' ? 'system' : 'keep_role',
      actionConfidence: 0.99,
      recencyProb: 0.05,
    })),
  });
  const baseSettings = (overrides = {}) => ({
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    ...overrides,
  });

  const sBig = sysMsg(makeCard('PostSys', 1300));
  const a81 = botMsg(makeCard('AsstTail', 81));
  const u782 = usrMsg(makeCard('UserFooter', 782));
  const u2000 = usrMsg(makeCard('BigUserFooter', 2000));
  const u20 = usrMsg('tiny footer');
  const s5 = sysMsg('tiny sys');

  // 1) BLOCKER: Identical retry of persisted broken legacy state ending with assistant MUST rebuild once, then replay cleanly
  const h1 = hist(1);
  const m1 = makeMeta(h1);
  const raw0 = [sysMsg(makeCard('Root', 200)), marker, ...h1, sBig, a81, u782];
  const validBase = await processRequestTurn({
    scopeKey: 'v0722-r1-replay',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: m1.ids,
    chatMeta: m1.meta,
    settings: baseSettings(),
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAll,
    nowMs: 1000,
  });
  const brokenState = {
    ...validBase.nextScopeState,
    frozenPreChat: [sysMsg(makeCard('Root', 200)), sBig, u782, marker],
    frozenSentPrefix: [sysMsg(makeCard('Root', 200)), sBig, u782, marker, ...h1],
    lastPostMessages: [a81],
    tailPlan: {
      version: 1,
      source: 'native_post',
      postCount: 3,
      activeTurnNegOffset: null,
      createdAtMs: 500,
      slots: [
        { slotIdx: 0, negOffset: 3, role: 'system', action: 'freeze_base_and_diff', hoistRole: 'system', locked: false, signature: extractTailSlotSignature(sBig) },
        { slotIdx: 1, negOffset: 2, role: 'assistant', action: 'keep_at_tail', hoistRole: 'keep_role', locked: true, lockReason: 'assistant_tail_card', signature: extractTailSlotSignature(a81) },
        { slotIdx: 2, negOffset: 1, role: 'user', action: 'freeze_base_and_diff', hoistRole: 'keep_role', locked: false, signature: extractTailSlotSignature(u782) },
      ],
    },
    frozenTailSlots: [
      { slotIdx: 0, negOffset: 3, role: 'system', action: 'freeze_base_and_diff', hoistRole: 'system', signature: extractTailSlotSignature(sBig), baseMessage: sBig },
      { slotIdx: 2, negOffset: 1, role: 'user', action: 'freeze_base_and_diff', hoistRole: 'keep_role', signature: extractTailSlotSignature(u782), baseMessage: u782 },
    ],
  };
  const retry1 = await processRequestTurn({
    scopeKey: 'v0722-r1-replay',
    currRawMessages: raw0,
    prevScopeState: brokenState,
    chatMessageIds: m1.ids,
    chatMeta: m1.meta,
    settings: baseSettings(),
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAll,
    nowMs: 91000,
  });
  assert.equal(retry1.outcome, 'auto_rebase');
  assert.equal(retry1.reason, 'tail_plan_invalidated');
  assert.equal(retry1.diag?.tailInvalidReason, 'trailing_assistant_exposed');
  assert.equal(retry1.messages.at(-1).role, 'user');
  assert.equal(retry1.messages.filter((m) => m.content === u782.content).length, 1);
  const retry2 = await processRequestTurn({
    scopeKey: 'v0722-r1-replay',
    currRawMessages: raw0,
    prevScopeState: retry1.nextScopeState,
    chatMessageIds: m1.ids,
    chatMeta: m1.meta,
    settings: baseSettings(),
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAll,
    nowMs: 181000,
  });
  assert.equal(retry2.outcome, 'fast_path_replay');
  assert.equal(retry2.messages.at(-1).role, 'user');

  // 2) MAJOR-1: Continue with guard-suppressed tailPlan=null must stay transient and NEVER duplicate post cards
  const s500 = sysMsg(makeCard('MidSys', 500));
  const contPost = [s500, a81, u782];
  const cBase = await processRequestTurn({
    scopeKey: 'v0722-r1-cont',
    currRawMessages: [sysMsg(makeCard('Root', 200)), marker, ...h1, ...contPost],
    prevScopeState: null,
    chatMessageIds: m1.ids,
    chatMeta: m1.meta,
    settings: baseSettings(),
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAll,
    nowMs: 1000,
  });
  assert.equal(cBase.nextScopeState.tailPlan, null);
  const h1Asst = hist(1, true);
  const m1Asst = makeMeta(h1Asst);
  const cCont = await processRequestTurn({
    scopeKey: 'v0722-r1-cont',
    currRawMessages: [sysMsg(makeCard('Root', 200)), marker, ...h1Asst, ...contPost, usrMsg(CONTINUE_SENTINEL)],
    prevScopeState: cBase.nextScopeState,
    chatMessageIds: m1Asst.ids,
    chatMeta: m1Asst.meta,
    settings: baseSettings(),
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAll,
    nowMs: 6000,
  });
  assert.equal(cCont.outcome, 'continue_transient');
  assert.equal(cCont.nextScopeState, cBase.nextScopeState);
  const h2 = hist(2);
  const m2 = makeMeta(h2);
  const cNext = await processRequestTurn({
    scopeKey: 'v0722-r1-cont',
    currRawMessages: [sysMsg(makeCard('Root', 200)), marker, ...h2, ...contPost],
    prevScopeState: cCont.nextScopeState,
    chatMessageIds: m2.ids,
    chatMeta: m2.meta,
    settings: baseSettings(),
    apiKey: 'sk-or-v1-test',
    evaluateTailLayoutFn: freezeAll,
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates[0]?.level || 'L0_line',
        sourceCategory: 'status_tracker',
      })),
    }),
    nowMs: 12000,
  });
  for (const card of contPost) {
    assert.equal(cNext.messages.filter((m) => m.content === card.content).length, 1);
  }

  // 3) MAJOR-2: Sealed system footer (hoistSystemPreChat: true) prevents false invalidation on alternating u:20
  let sState = null;
  for (let i = 0; i < 6; i += 1) {
    const h = hist(i + 2);
    const m = makeMeta(h);
    const post = i % 2 === 0 ? [a81, u2000, u20, s5] : [a81, u2000, s5];
    const r = await processRequestTurn({
      scopeKey: 'v0722-r1-sealed-sys',
      currRawMessages: [sysMsg(makeCard('Root', 200)), marker, ...h, ...post],
      prevScopeState: sState,
      chatMessageIds: m.ids,
      chatMeta: m.meta,
      settings: baseSettings({ hoistSystemPreChat: true }),
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: freezeAll,
      nowMs: 20000 + i * 5000,
    });
    assert.notEqual(r.reason, 'tail_plan_invalidated', `turn ${i} must not falsely invalidate with sealed system footer`);
    assert.equal(r.messages.at(-1).role, 'user');
    sState = r.nextScopeState;
  }
  const rawUnsealed = [sysMsg('Root'), marker, ...h1, a81, u782, s5];
  const unsealedCheck = analyzeSingleTurnTailSlots(rawUnsealed, 3, {
    chatMessageIds: m1.ids,
    chatMeta: m1.meta,
    activeTurnIndex: rawUnsealed.indexOf(h1.at(-1)),
    chatCount: h1.length,
    hoistToTop: false,
  });
  assert.equal(unsealedCheck.slots[1].lockReason, 'trailing_non_assistant_guard');

  // 4) MAJOR-3: Active lorebook message (before_last_user) satisfies effective non-assistant role before post
  const lbText = makeCard('ActiveLore', 300);
  const lbPre = sysMsg(lbText);
  let lbState = null;
  for (let i = 0; i < 5; i += 1) {
    const isAsstAdvance = i % 2 === 1;
    const h = hist(i + 2, isAsstAdvance);
    const m = makeMeta(h);
    const post = [u2000];
    const r = await processRequestTurn({
      scopeKey: 'v0722-r1-lb',
      currRawMessages: [sysMsg(makeCard('Root', 200)), lbPre, marker, ...h, ...post],
      prevScopeState: lbState,
      chatMessageIds: m.ids,
      chatMeta: m.meta,
      lorebookEntries: [{ id: 'lb1', comment: 'Active Lore', content: lbText, alwaysActive: false }],
      settings: baseSettings({
        dynamicLorebookIsolation: true,
        insertPosition: 'before_last_user',
        lorebookPoolEnabled: false,
      }),
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: freezeAll,
      nowMs: 50000 + i * 5000,
    });
    assert.notEqual(r.reason, 'tail_plan_invalidated', `lorebook turn ${i} must not falsely invalidate`);
    assert.equal(r.messages.at(-1).role, 'user');
    lbState = r.nextScopeState;
  }

  // 5) MAJOR-4: Disappearing conditional user footer converges via keep-only tailPlan (no rebase loop)
  let cState = null;
  const outcomes = [];
  for (let i = 0; i < 6; i += 1) {
    const h = hist(i + 2);
    const m = makeMeta(h);
    const post = i % 2 === 0 ? [a81, u2000, u20] : [a81, u2000];
    const r = await processRequestTurn({
      scopeKey: 'v0722-r1-converge',
      currRawMessages: [sysMsg(makeCard('Root', 200)), marker, ...h, ...post],
      prevScopeState: cState,
      chatMessageIds: m.ids,
      chatMeta: m.meta,
      settings: baseSettings(),
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: freezeAll,
      nowMs: 90000 + i * 5000,
    });
    outcomes.push(r.reason);
    assert.equal(r.messages.at(-1).role, 'user');
    cState = r.nextScopeState;
  }
  assert.equal(outcomes[1], 'tail_plan_invalidated');
  assert.equal(outcomes.slice(2).includes('tail_plan_invalidated'), false, `expected convergence after turn 1, got ${outcomes.join(', ')}`);

  // 6) MINOR-1: Paired reviewAssistant does not unnecessarily lock a 2,200-tok user footer
  const rRules = sysMsg(makeCard('PairRules', 1400));
  const rFirst = botMsg(makeCard('GuideA', 1400));
  const rCue = usrMsg(makeCard('Cue', 33));
  const rSecond = botMsg(makeCard('GuideB', 1400));
  const rFooter = usrMsg(makeCard('BigFooter', 2200));
  const rawPair = [sysMsg('Root'), marker, ...h1, rRules, rFirst, rCue, rSecond, rFooter];
  const pairAnalysis = analyzeSingleTurnTailSlots(rawPair, 5, {
    chatMessageIds: m1.ids,
    chatMeta: m1.meta,
    activeTurnIndex: rawPair.indexOf(h1.at(-1)),
    chatCount: h1.length,
  });
  assert.equal(pairAnalysis.slots[4].lockedKeepAtTail, false);
  assert.equal(pairAnalysis.candidateSlots.some((s) => s.currMsg === rFooter), true);
  // If JEV keeps rSecond at tail, partition rescue STILL protects rFooter so output ends in 'user'
  const partKeepAsst = partitionPostMessagesByTailPlan(
    [rRules, rFirst, rCue, rSecond, rFooter],
    {
      version: 1,
      postCount: 5,
      slots: [
        { slotIdx: 0, negOffset: 5, role: 'system', action: 'freeze_base_and_diff', signature: extractTailSlotSignature(rRules) },
        { slotIdx: 1, negOffset: 4, role: 'assistant', action: 'freeze_base_and_diff', reviewAssistant: true, signature: extractTailSlotSignature(rFirst) },
        { slotIdx: 3, negOffset: 2, role: 'assistant', action: 'keep_at_tail', signature: extractTailSlotSignature(rSecond) },
        { slotIdx: 4, negOffset: 1, role: 'user', action: 'freeze_base_and_diff', signature: extractTailSlotSignature(rFooter) },
      ],
    },
    { hasPriorNonSystem: true, priorEndsWithAssistant: false, ctx: { chatMessageIds: m1.ids, chatMeta: m1.meta } }
  );
  assert.equal(partKeepAsst.keptPostMessages.at(-1).role, 'user');
  assert.equal(partKeepAsst.keptPostMessages.at(-1).content, rFooter.content);
});

test('v0.7.22-R2: Continue conditional footer dedup + routine reset preserves sealed and lorebook-protected tailPlans', async () => {
  const { DEFAULT_SETTINGS } = await import('../src/config.js');
  const { processRequestTurn } = await import('../src/rebuilder.js');
  const makeCard = (label, tokens) =>
    `${label}\n${'X'.repeat(Math.max(10, Math.floor(tokens * 3.8) - label.length - 1))}`;
  const sysMsg = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const usrMsg = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const botMsg = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const marker = sysMsg('[Start a new chat]', { memo: 'NewChat' });
  const hist = (n, endAsst = false) =>
    Array.from({ length: n * 2 + 1 + Number(endAsst) }, (_, i) =>
      (i % 2 === 0 ? usrMsg : botMsg)(`turn ${i}`, { memo: `c${i}`, removable: true })
    );
  const makeMeta = (h) => ({
    ids: new Set(h.map((m) => m.memo)),
    meta: {
      allChatIds: new Set(h.map((m) => m.memo)),
      storeMessageCount: h.length,
      storeTurnFingerprints: new Set(h.map((m) => `${m.role}\0${m.content.trim()}`)),
    },
  });
  const baseSettings = (overrides = {}) => ({
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    ...overrides,
  });
  const relocateAll = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.05,
      priorityScore: 1,
    })),
  });
  const rebaseResetAll = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'rebase_reset',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.05,
      priorityScore: 1,
    })),
  });
  const freezeAll = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'freeze_base_and_diff',
      hoistRole: s.role === 'system' ? 'system' : 'keep_role',
      actionConfidence: 0.99,
      recencyProb: 0.05,
    })),
  });

  const s500 = sysMsg(makeCard('MidSys', 500));
  const a81 = botMsg(makeCard('AsstTail', 81));
  const u782 = usrMsg(makeCard('UserFooter', 782));
  const u2000 = usrMsg(makeCard('HeavyMem', 2000));
  const s5 = sysMsg(makeCard('SysCue', 5));
  const u20 = usrMsg(makeCard('UserCue', 20));
  const root16k = sysMsg(makeCard('MainPreset', 16000));

  // 1) MAJOR: Continue with conditional s:5 footer AND conditional short u:20 footer
  for (const [label, conditionalCard] of [
    ['sys_footer', s5],
    ['user_footer', u20],
  ]) {
    const h1 = hist(4);
    const m1 = makeMeta(h1);
    const contPost = [s500, a81, u782];
    const base = await processRequestTurn({
      scopeKey: `v0722-r2-cont-${label}`,
      currRawMessages: [root16k, marker, ...h1, ...contPost],
      prevScopeState: null,
      chatMessageIds: m1.ids,
      chatMeta: m1.meta,
      settings: baseSettings(),
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: freezeAll,
      nowMs: 1000,
    });
    assert.equal(base.nextScopeState.tailPlan, null, `${label}: baseline guard should leave tailPlan null`);

    const h1Asst = hist(4, true);
    const m1Asst = makeMeta(h1Asst);
    const cont = await processRequestTurn({
      scopeKey: `v0722-r2-cont-${label}`,
      currRawMessages: [root16k, marker, ...h1Asst, ...contPost, conditionalCard, usrMsg(CONTINUE_SENTINEL)],
      prevScopeState: base.nextScopeState,
      chatMessageIds: m1Asst.ids,
      chatMeta: m1Asst.meta,
      settings: baseSettings(),
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: freezeAll,
      nowMs: 6000,
    });
    assert.equal(cont.outcome, 'continue_transient', `${label}: continue must stay transient`);
    assert.equal(cont.reason, 'continue_passthrough_unchanged_state', `${label}: continue must pass through unchanged`);
    assert.equal(cont.nextScopeState, base.nextScopeState, `${label}: continue must not mutate scope state`);

    const h2 = hist(5);
    const m2 = makeMeta(h2);
    const next = await processRequestTurn({
      scopeKey: `v0722-r2-cont-${label}`,
      currRawMessages: [root16k, marker, ...h2, ...contPost],
      prevScopeState: cont.nextScopeState,
      chatMessageIds: m2.ids,
      chatMeta: m2.meta,
      settings: baseSettings(),
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: freezeAll,
      evaluateJevFn: relocateAll,
      nowMs: 12000,
    });
    for (const card of contPost) {
      assert.equal(
        next.messages.filter((m) => m.content === card.content).length,
        1,
        `${label}: original post card must appear exactly once`
      );
    }
    assert.equal(
      next.messages.filter((m) => m.content === conditionalCard.content).length,
      0,
      `${label}: removed conditional footer must not survive`
    );
    assert.equal(next.messages.at(-1).role, 'user', `${label}: final role must remain user`);
  }

  // 2) MINOR: Routine resets (TTL expiry + Jev rebase_reset) preserve sealed system footer tailPlan
  for (const mode of ['ttl', 'jev_reset']) {
    let layoutCalls = 0;
    const countingFreeze = async (args) => {
      layoutCalls += 1;
      return freezeAll(args);
    };
    const settings = baseSettings({ hoistSystemPreChat: true, implicitTtlSeconds: 60 });
    const h0 = hist(4);
    const m0 = makeMeta(h0);
    const r0 = await processRequestTurn({
      scopeKey: `v0722-r2-reset-sealed-${mode}`,
      currRawMessages: [root16k, marker, ...h0, a81, u2000, s5],
      prevScopeState: null,
      chatMessageIds: m0.ids,
      chatMeta: m0.meta,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: countingFreeze,
      nowMs: 1000,
    });
    assert.equal(layoutCalls, 1, `sealed/${mode}: baseline calls tail_layout once`);
    assert.ok(r0.nextScopeState.frozenTailSlots.length > 0);

    const h1 = hist(5);
    const m1 = makeMeta(h1);
    const mem1 = usrMsg(`${u2000.content}\nThe captain found the missing key.`);
    const r1 = await processRequestTurn({
      scopeKey: `v0722-r2-reset-sealed-${mode}`,
      currRawMessages: [root16k, marker, ...h1, a81, mem1, s5],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: m1.ids,
      chatMeta: m1.meta,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: countingFreeze,
      evaluateJevFn: mode === 'jev_reset' ? rebaseResetAll : relocateAll,
      nowMs: 12000,
    });
    const rReset = mode === 'ttl'
      ? await processRequestTurn({
          scopeKey: `v0722-r2-reset-sealed-${mode}`,
          currRawMessages: [root16k, marker, ...hist(6), a81, mem1, s5],
          prevScopeState: r1.nextScopeState,
          chatMessageIds: makeMeta(hist(6)).ids,
          chatMeta: makeMeta(hist(6)).meta,
          settings,
          apiKey: 'sk-or-v1-test',
          evaluateTailLayoutFn: countingFreeze,
          evaluateJevFn: relocateAll,
          nowMs: 102000,
        })
      : r1;
    assert.equal(rReset.outcome, 'auto_rebase', `sealed/${mode}: expected reset rebase`);
    assert.equal(layoutCalls, 1, `sealed/${mode}: reset must reuse tailPlan with 0 extra tail_layout calls`);
    assert.ok(rReset.nextScopeState.frozenTailSlots.length > 0, `sealed/${mode}: frozen tail slots must persist`);
    assert.equal(
      rReset.nextScopeState.lastPostMessages.some((m) => m.content.includes(u2000.content)),
      false,
      `sealed/${mode}: heavy memory card must remain frozen out of post`
    );
    assert.equal(rReset.messages.at(-1).role, 'user', `sealed/${mode}: output must end with user role`);
  }

  // 3) MINOR: Routine resets (TTL expiry + Jev rebase_reset) preserve lorebook-protected tailPlan
  const lbText = makeCard('[Rescued Room Lore]', 300);
  const lbPre = sysMsg(lbText, { removable: true, memo: 'lorebook' });
  for (const mode of ['ttl', 'jev_reset']) {
    let layoutCalls = 0;
    const countingFreeze = async (args) => {
      layoutCalls += 1;
      return freezeAll(args);
    };
    const settings = baseSettings({
      dynamicLorebookIsolation: true,
      lorebookPoolEnabled: false,
      insertPosition: 'before_last_user',
      implicitTtlSeconds: 60,
    });
    const lorebookEntries = [
      { id: 'lore-rescued', key: 'rescued', comment: 'Rescued Lore', content: lbText, alwaysActive: false },
    ];
    const h0 = hist(4, true);
    const m0 = makeMeta(h0);
    const r0 = await processRequestTurn({
      scopeKey: `v0722-r2-reset-lb-${mode}`,
      currRawMessages: [root16k, lbPre, marker, ...h0, u2000],
      prevScopeState: null,
      chatMessageIds: m0.ids,
      chatMeta: m0.meta,
      lorebookEntries,
      lorebookCatalogLoaded: true,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: countingFreeze,
      nowMs: 1000,
    });
    assert.equal(layoutCalls, 1, `lb/${mode}: baseline calls tail_layout once`);
    assert.ok(r0.nextScopeState.frozenTailSlots.length > 0);

    const h1 = hist(5, true);
    const m1 = makeMeta(h1);
    const mem1 = usrMsg(`${u2000.content}\nThe captain found the missing key.`);
    const r1 = await processRequestTurn({
      scopeKey: `v0722-r2-reset-lb-${mode}`,
      currRawMessages: [root16k, lbPre, marker, ...h1, mem1],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: m1.ids,
      chatMeta: m1.meta,
      lorebookEntries,
      lorebookCatalogLoaded: true,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateTailLayoutFn: countingFreeze,
      evaluateJevFn: mode === 'jev_reset' ? rebaseResetAll : relocateAll,
      nowMs: 12000,
    });
    const rReset = mode === 'ttl'
      ? await processRequestTurn({
          scopeKey: `v0722-r2-reset-lb-${mode}`,
          currRawMessages: [root16k, lbPre, marker, ...hist(6, true), mem1],
          prevScopeState: r1.nextScopeState,
          chatMessageIds: makeMeta(hist(6, true)).ids,
          chatMeta: makeMeta(hist(6, true)).meta,
          lorebookEntries,
          lorebookCatalogLoaded: true,
          settings,
          apiKey: 'sk-or-v1-test',
          evaluateTailLayoutFn: countingFreeze,
          evaluateJevFn: relocateAll,
          nowMs: 102000,
        })
      : r1;
    assert.equal(rReset.outcome, 'auto_rebase', `lb/${mode}: expected reset rebase`);
    assert.equal(layoutCalls, 1, `lb/${mode}: reset must reuse lorebook-protected tailPlan with 0 extra tail_layout calls`);
    assert.ok(rReset.nextScopeState.frozenTailSlots.length > 0, `lb/${mode}: frozen tail slots must persist`);
    assert.equal(rReset.messages.at(-1).role, 'user', `lb/${mode}: output must end with user role`);
  }
});

test('v0.7.26-P1: tailChurn calm-streak auto-recovery preserves replace_state, shrinking shifted_post, dynamic 101, reroll consistency, non-system guards, and debug observability', async () => {
  const { DELTA_MSG_NAME, isActiveChurnKeepValue } = await import('../src/scope.js');
  const { createStorage } = await import('../src/storage.js');

  assert.equal(isActiveChurnKeepValue('keep'), true);
  assert.equal(isActiveChurnKeepValue('k1'), true);
  assert.equal(isActiveChurnKeepValue('k2'), true);
  assert.equal(isActiveChurnKeepValue(2), false);
  assert.equal(isActiveChurnKeepValue(undefined), false);

  const relocateAll = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      boundaryLevel: 'L0_line',
      sourceCategory: 'status_tracker',
    })),
  });

  // 1) BLOCKER 1: replace_state inventory card -> churn demotion -> 3 calm turns -> refreeze -> deletion delta preserved
  {
    const baseInv = `${tailCardText('[Inventory]', 1800)}\n- 지도\n- 은색 열쇠\n- 횃불`;
    const invKey = tailChurnKey('system', extractTailSlotSignature(sys(baseInv)));
    const mkInvTurn = (n, invText, prev, extra = {}) =>
      planTurn(n, [sys(invText)], prev, {
        scopeKey: 'v0726-b1',
        settings: { ...DEFAULT_SETTINGS, debugLogging: true },
        evaluateJevFn: relocateAll,
        evaluateTailLayoutFn: async ({ candidateSlots }) => ({
          ok: true,
          decisions: candidateSlots.map(({ negOffset }) => ({
            negOffset,
            action: 'freeze_base_and_diff',
            hoistRole: 'system',
            updateMode: 'replace_state',
          })),
        }),
        ...extra,
      });

    const t0 = await mkInvTurn(0, baseInv, null);
    assert.equal(t0.nextScopeState.tailPlan.slots[0].updateMode, 'replace_state');
    // Demote via natural rebase with pending churn 2 -> 'keep'
    const demoted = await mkInvTurn(1, baseInv, {
      ...t0.nextScopeState,
      tailChurn: { [invKey]: 2 },
      historyCutoffPending: true,
    });
    assert.equal(demoted.nextScopeState.tailChurn[invKey], 'keep');
    assert.equal(demoted.nextScopeState.tailPlan.slots[0].updateMode, 'replace_state');
    assert.equal(demoted.nextScopeState.frozenTailSlots.length, 0);

    // 3 calm turns: keep -> k1 -> k2 -> recovered (deleted from tailChurn)
    const c1 = await mkInvTurn(2, baseInv, demoted.nextScopeState);
    assert.equal(c1.nextScopeState.tailChurn[invKey], 'k1');
    assert.equal(c1.diag.keptTailDiag.churnKeepMaxChangePct, 0);
    assert.equal(c1.diag.keptTailDiag.churnKeepCalmStreak, 1);

    // Storage round-trip for k1/k2
    const storage = createStorage(null);
    await storage.saveScopeState('v0726-b1', c1.nextScopeState);
    const reloaded = await storage.getScopeState('v0726-b1');
    assert.equal(reloaded.tailChurn[invKey], 'k1');

    const c2 = await mkInvTurn(3, baseInv, reloaded);
    assert.equal(c2.nextScopeState.tailChurn[invKey], 'k2');
    assert.equal(c2.diag.keptTailDiag.churnKeepCalmStreak, 2);

    const c3 = await mkInvTurn(4, baseInv, c2.nextScopeState);
    assert.equal(c3.nextScopeState.tailChurn, undefined);
    assert.equal(c3.diag.churnRecoveredSlots, 1);
    assert.equal(c3.diag.keptTailDiag.churnKeepCalmStreak, 3);
    assert.equal(c3.nextScopeState.tailPlan.slots[0].unevaluated, true);
    assert.equal(c3.nextScopeState.tailPlan.slots[0].updateMode, 'replace_state');

    // Turn 5 dynamically refreezes and preserves replace_state WITHOUT redundant placeholder
    const refrozen = await mkInvTurn(5, baseInv, c3.nextScopeState);
    assert.equal(refrozen.reason, 'dynamic_tail_frozen');
    assert.equal(refrozen.nextScopeState.tailPlan.slots.length, 1);
    assert.equal(refrozen.nextScopeState.tailPlan.slots[0].updateMode, 'replace_state');
    assert.equal(refrozen.nextScopeState.frozenTailSlots.length, 1);
    assert.equal(refrozen.nextScopeState.frozenTailSlots[0].updateMode, 'replace_state');

    // Turn 6 deletes an inventory item -> MUST emit removal delta hunk!
    const afterDelete = await mkInvTurn(6, baseInv.replace('- 은색 열쇠\n', ''), refrozen.nextScopeState);
    assert.equal(afterDelete.diag.tailSlotDiff[0].hunks, 1);
    const deltaMsg = afterDelete.messages.find((m) => m.name === DELTA_MSG_NAME);
    assert.ok(deltaMsg && /제거\/비활성화됨: .*\)\n- 은색 열쇠/.test(deltaMsg.content));
  }

  // 2) BLOCKER 2: shrinking all-keep plan (native_post & shifted_post) through recovery, refreeze & 2 advancing turns
  for (const source of ['native_post', 'shifted_post']) {
    const post = [rolling, neighbor];
    const base = (await planTurn(0, post)).nextScopeState;
    const tailChurn = Object.fromEntries(post.map((m) => [cardKey(m), 2]));
    const reset = await planTurn(1, post, { ...base, tailChurn, historyCutoffPending: true });
    let prev = { ...reset.nextScopeState, tailPlan: { ...reset.nextScopeState.tailPlan, source } };
    // neighbor disappears; rolling stays calm for 3 turns -> recovers -> refreezes -> 2 advancing turns
    for (const n of [2, 3, 4, 5, 6, 7]) {
      const r = await planTurn(n, [rolling], prev, {
        scopeKey: `v0726-b2-${source}`,
        evaluateTailLayoutFn: assert.fail,
      });
      const expectedChatMemos = Array.from({ length: 2 * n + 1 }, (_, i) => `m${i}`);
      const seenPositions = [];
      for (const memo of expectedChatMemos) {
        const matches = r.messages
          .map((m, idx) => (m.memo === memo ? idx : -1))
          .filter((idx) => idx >= 0);
        assert.equal(matches.length, 1, `${source} n=${n} memo ${memo} count=${matches.length}`);
        seenPositions.push(matches[0]);
      }
      for (let i = 1; i < seenPositions.length; i++) {
        assert.ok(seenPositions[i] > seenPositions[i - 1], `${source} n=${n} chat ordering violated`);
      }
      if (n === 5) {
        assert.equal(r.reason, 'dynamic_tail_frozen', `${source} must refreeze after recovery`);
        assert.equal(r.nextScopeState.tailPlan.postCount, 1, `${source} must reconcile stale postCount 2->1`);
      }
      prev = r.nextScopeState;
    }
  }

  // 3) MAJOR 1: dynamic offset 101 card (originally locked: undefined) recovers & refreezes
  {
    const base = (await planTurn(0, [neighbor])).nextScopeState;
    const added = (await planTurn(1, [neighbor, rolling], base)).nextScopeState;
    assert.equal(added.frozenTailSlots.at(-1).negOffset, 101);
    const dynPlanSlot = added.tailPlan.slots.find((s) => s.negOffset === 101);
    assert.equal(dynPlanSlot.locked, undefined);
    const demoted = await planTurn(2, [neighbor, rolling], {
      ...added,
      tailChurn: { [rollingKey]: 2 },
      historyCutoffPending: true,
    });
    let st = demoted.nextScopeState;
    for (const n of [3, 4, 5]) {
      st = (await planTurn(n, [neighbor, rolling], st)).nextScopeState;
    }
    assert.equal(st.tailChurn, undefined);
    const refrozen = await planTurn(6, [neighbor, rolling], st);
    assert.equal(refrozen.reason, 'dynamic_tail_frozen');
    assert.equal(refrozen.diag.keptTailTokens, 0);
  }

  // 4) MAJOR 2: changed recovery-turn reroll preserves recovery-turn exclusions & reconciles tailPlan
  {
    const base = (await planTurn(0, [rolling])).nextScopeState;
    const demoted = await planTurn(1, [rolling], {
      ...base,
      tailChurn: { [rollingKey]: 2 },
      historyCutoffPending: true,
    });
    let st = demoted.nextScopeState;
    st = (await planTurn(2, [rolling], st)).nextScopeState;
    st = (await planTurn(3, [rolling], st)).nextScopeState;
    const recovered = await planTurn(4, [rolling], st);
    assert.equal(recovered.nextScopeState.tailChurn, undefined);
    assert.equal(recovered.nextScopeState.tailPlan.slots[0].unevaluated, true);
    // Changed reroll on turn 4 (same memo m8, different user text) must NOT freeze on reroll
    const rerollChat = Array.from({ length: 9 }, (_, i) =>
      (i % 2 ? bot : usr)(i === 8 ? 'Turn 8 edited' : 'Turn ' + i, { memo: 'm' + i })
    );
    const rerolled = await processRequestTurn({
      scopeKey: 'churn',
      apiKey: 'test',
      nowMs: 1005,
      settings: DEFAULT_SETTINGS,
      chatMessageIds: new Set(rerollChat.map((m) => m.memo)),
      prevScopeState: recovered.nextScopeState,
      currRawMessages: [sys('World rules'), NEW_CHAT, ...rerollChat, rolling],
      evaluateJevFn: relocateAll,
      evaluateTailLayoutFn: assert.fail,
    });
    assert.equal(rerolled.nextScopeState.frozenTailSlots.length, 0, 'reroll must preserve recovery-turn exclusion');
    assert.equal(rerolled.nextScopeState.tailPlan.slots[0].churnKeep, undefined, 'persisted tailPlan must be reconciled');
    assert.equal(rerolled.nextScopeState.tailPlan.slots[0].unevaluated, true);
    // Turn 5 (preserving edited m8) freezes cleanly; turn 6 hits fast_path (no redundant jev_ref_only)
    const chatFor = (n) =>
      Array.from({ length: 2 * n + 1 }, (_, i) =>
        (i % 2 ? bot : usr)(i === 8 ? 'Turn 8 edited' : 'Turn ' + i, { memo: 'm' + i })
      );
    const t5Chat = chatFor(5);
    const t5 = await processRequestTurn({
      scopeKey: 'churn',
      apiKey: 'test',
      nowMs: 1006,
      settings: DEFAULT_SETTINGS,
      chatMessageIds: new Set(t5Chat.map((m) => m.memo)),
      prevScopeState: rerolled.nextScopeState,
      currRawMessages: [sys('World rules'), NEW_CHAT, ...t5Chat, rolling],
      evaluateJevFn: relocateAll,
      evaluateTailLayoutFn: assert.fail,
    });
    assert.equal(t5.reason, 'dynamic_tail_frozen');
    const t6Chat = chatFor(6);
    const t6 = await processRequestTurn({
      scopeKey: 'churn',
      apiKey: 'test',
      nowMs: 1007,
      settings: DEFAULT_SETTINGS,
      chatMessageIds: new Set(t6Chat.map((m) => m.memo)),
      prevScopeState: t5.nextScopeState,
      currRawMessages: [sys('World rules'), NEW_CHAT, ...t6Chat, rolling],
      evaluateJevFn: relocateAll,
      evaluateTailLayoutFn: assert.fail,
    });
    assert.equal(t6.outcome, 'fast_path');
  }

  // 5) MAJOR 3: calm user/assistant churn-kept cards do NOT auto-recover or leak tokens to freeze small neighbor
  {
    const userRolling = usr(tailCardText('Rolling user memory', 3000));
    const userKey = cardKey(userRolling);
    const smallSys = sys(tailCardText('Small static rule', 700).replaceAll('x', 's'));
    const keepSmallOpts = {
      evaluateTailLayoutFn: async ({ candidateSlots }) => ({
        ok: true,
        decisions: candidateSlots.map(({ negOffset }) => ({
          negOffset,
          action: negOffset === 2 ? 'freeze_base_and_diff' : 'keep_at_tail',
          hoistRole: negOffset === 2 ? 'keep_role' : 'system',
        })),
      }),
    };
    const base = (await planTurn(0, [userRolling, smallSys], null, keepSmallOpts)).nextScopeState;
    const demoted = await planTurn(1, [userRolling, smallSys], {
      ...base,
      tailChurn: { [userKey]: 2 },
      historyCutoffPending: true,
    }, keepSmallOpts);
    assert.equal(demoted.nextScopeState.frozenTailSlots.length, 0);
    let st = demoted.nextScopeState;
    for (const n of [2, 3, 4, 5]) {
      const r = await planTurn(n, [userRolling, smallSys], st);
      st = r.nextScopeState;
      assert.equal(st.tailChurn[userKey], 'keep', 'non-system card must stay excluded from auto-recovery');
      assert.equal(st.frozenTailSlots.length, 0, 'must not leak non-system tokens to freeze neighbor');
    }
  }

  // 6) MINOR 1 & MINOR 2 & SUGGESTION 1: missing/ambiguous card preserves streak; noisy turn resets k2->keep; projected rebase does NOT commit recovery; debugLogging gate
  {
    const base = (await planTurn(0, [rolling])).nextScopeState;
    const demoted = await planTurn(1, [rolling], {
      ...base,
      tailChurn: { [rollingKey]: 2 },
      historyCutoffPending: true,
    });
    // Missing card keeps 'keep' unchanged
    const missing = await planTurn(2, [], demoted.nextScopeState);
    assert.equal(missing.nextScopeState.tailChurn[rollingKey], 'keep');
    // Ambiguous duplicate cards keep 'keep' unchanged (and the transition turn from ambiguous prevRawPost also preserves 'keep')
    const ambig = await planTurn(3, [rolling, sys(rolling.content + '\ndup')], missing.nextScopeState);
    assert.equal(ambig.nextScopeState.tailChurn[rollingKey], 'keep');
    const afterAmbig = await planTurn(4, [rolling], ambig.nextScopeState);
    assert.equal(afterAmbig.nextScopeState.tailChurn[rollingKey], 'keep');
    // Unambiguous single card -> k1 -> k2
    const k1 = await planTurn(5, [rolling], afterAmbig.nextScopeState, { settings: { ...DEFAULT_SETTINGS, debugLogging: false } });
    assert.equal(k1.nextScopeState.tailChurn[rollingKey], 'k1');
    assert.equal(k1.diag.keptTailDiag, undefined, 'debugLogging:false must omit keptTailDiag');
    const k2 = await planTurn(6, [rolling], k1.nextScopeState);
    assert.equal(k2.nextScopeState.tailChurn[rollingKey], 'k2');
    // Noisy single-line change (>900 afterTok) resets k2 -> keep
    const noisy = sys(tailCardText('Rolling card', 5000).replaceAll('x', 'n'));
    const reset = await planTurn(7, [noisy], k2.nextScopeState, {
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    });
    assert.equal(reset.nextScopeState.tailChurn[rollingKey], 'keep');
    assert.equal(reset.diag.keptTailDiag.churnKeepCalmStreak, 0);
    assert.ok(reset.diag.keptTailDiag.churnKeepMaxChangePct >= 90);
    // Projected auto_rebase (delta_tokens_limit_projected) does NOT commit calm recovery
    const preRoll = (await planTurn(8, [noisy], reset.nextScopeState)).nextScopeState;
    const preRoll2 = (await planTurn(9, [noisy], preRoll)).nextScopeState;
    assert.equal(preRoll2.tailChurn[rollingKey], 'k2');
    const stableWorld = sys('World rules\n' + 'Static guide. '.repeat(2200));
    const hugeWorld = sys(
      stableWorld.content + '\n<status>\n' + 'New world status information. '.repeat(235) + '\n</status>'
    );
    const projCard = (variant) =>
      sys(`[Inventory]\nWeapon stats and current status ${variant.repeat(6500)}\n- 지도\n- 횃불`);
    const projKey = cardKey(projCard('A'));
    let projPrev = null;
    for (let n = 0; n <= 5; n++) {
      const chat = Array.from({ length: 2 * n + 1 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
      const r = await processRequestTurn({
        scopeKey: 'churn-proj',
        apiKey: 'test',
        nowMs: (n >= 3 ? 4000000 : 1000) + n * 1000,
        settings: { ...DEFAULT_SETTINGS, debugLogging: true },
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        prevScopeState: projPrev,
        currRawMessages: [stableWorld, NEW_CHAT, ...chat, projCard('ABC'[Math.min(2, n)])],
        evaluateJevFn: relocateAll,
        evaluateTailLayoutFn: async ({ candidateSlots }) => ({
          ok: true,
          decisions: candidateSlots.map(({ negOffset }) => ({ negOffset, action: 'freeze_base_and_diff', hoistRole: 'system' })),
        }),
      });
      projPrev = r.nextScopeState;
    }
    assert.equal(projPrev.tailChurn?.[projKey], 'k2');
    const projChat = Array.from({ length: 13 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
    const projRebase = await processRequestTurn({
      scopeKey: 'churn-proj',
      apiKey: 'test',
      nowMs: 4006000,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxDeltaTokens: 1500 },
      chatMessageIds: new Set(projChat.map((m) => m.memo)),
      prevScopeState: projPrev,
      currRawMessages: [hugeWorld, NEW_CHAT, ...projChat, projCard('C')],
      evaluateJevFn: relocateAll,
      evaluateTailLayoutFn: async ({ candidateSlots }) => ({
        ok: true,
        decisions: candidateSlots.map(({ negOffset }) => ({ negOffset, action: 'keep_at_tail' })),
      }),
    });
    assert.equal(projRebase.outcome, 'auto_rebase');
    assert.equal(projRebase.reason, 'delta_tokens_limit_projected');
    assert.equal(projRebase.nextScopeState.tailChurn?.[projKey], 'k2');
    assert.equal(projRebase.diag?.churnRecoveredSlots, undefined);
  }
});

test('v0.7.26-R1: BLOCKER 1 preserves replace_state across post shrink, demotion, and sibling invalidation', async () => {
  const world = sys('World rules\n' + 'Static guide. '.repeat(2200));
  const briefRule = sys('[Upcoming event]\nMarket day is tomorrow.');
  const invCard = (variant, { removeKey = false } = {}) =>
    sys(
      `[Inventory]\nWeapon stats and current status ${variant.repeat(6500)}\n- 지도\n${
        removeKey ? '' : '- 은색 열쇠\n'
      }- 횃불`
    );
  const invKey = cardKey(invCard('A'));
  const invOpts = {
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        boundaryLevel: 'L0_line',
        sourceCategory: 'status_tracker',
      })),
    }),
    evaluateTailLayoutFn: async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map(({ negOffset }) => ({
        negOffset,
        action: 'freeze_base_and_diff',
        hoistRole: 'system',
        updateMode: 'replace_state',
      })),
    }),
  };
  const runTurn = (scopeKey, n, prev, post, extra = {}) => {
    const chat = Array.from({ length: 2 * n + 1 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
    return processRequestTurn({
      scopeKey,
      apiKey: 'test',
      nowMs: (extra.afterTtl ? 4000000 : 1000) + n * 1000,
      chatMessageIds: new Set(chat.map((m) => m.memo)),
      prevScopeState: prev,
      currRawMessages: [world, NEW_CHAT, ...chat, ...post],
      ...invOpts,
      ...extra,
    });
  };

  // (a) Footer disappears on TTL rebase turn during demotion (post shrinks 2 -> 1)
  {
    let prev = null;
    for (let n = 0; n <= 8; n++) {
      const card = invCard('ABC'[Math.min(2, n)], { removeKey: n === 8 });
      const post = n < 3 ? [card, briefRule] : [card];
      const r = await runTurn('blocker1-a', n, prev, post, { afterTtl: n >= 3 });
      prev = r.nextScopeState;
      if (n === 3) {
        assert.equal(prev.tailChurn?.[invKey], 'keep');
        assert.equal(prev.tailPlan?.slots?.[0]?.updateMode, 'replace_state');
      }
      if (n === 6) {
        assert.equal(prev.tailChurn?.[invKey], undefined);
      }
      if (n === 7) {
        assert.equal(prev.frozenTailSlots.length, 1);
        assert.equal(prev.tailPlan?.slots?.[0]?.updateMode, 'replace_state');
      }
      if (n === 8) {
        assert.ok(
          r.messages.some((m) => m.content.includes('제거/비활성화됨')),
          'deleting an inventory item must emit a removal hunk after recovery'
        );
      }
    }
  }

  // (b) Footer disappears on a later rebase after demotion (all-keep plan shrinks 2 -> 1 in buildResetState)
  {
    let prev = null;
    for (let n = 0; n <= 9; n++) {
      const card = invCard('ABC'[Math.min(2, n)], { removeKey: n === 9 });
      const post = n < 4 ? [card, briefRule] : [card];
      const prevForTurn = n === 4 ? { ...prev, historyCutoffPending: true } : prev;
      const r = await runTurn('blocker1-b', n, prevForTurn, post, { afterTtl: n >= 3 });
      prev = r.nextScopeState;
      if (n === 4) {
        assert.equal(r.outcome, 'auto_rebase');
        assert.equal(prev.tailPlan?.postCount, 1);
        assert.equal(prev.tailPlan?.slots?.[0]?.updateMode, 'replace_state');
        assert.equal(prev.tailChurn?.[invKey], 'keep');
      }
      if (n === 5) assert.equal(prev.tailChurn?.[invKey], 'k1');
      if (n === 6) assert.equal(prev.tailChurn?.[invKey], 'k2');
      if (n === 7) assert.equal(prev.tailChurn?.[invKey], undefined);
      if (n === 8) {
        assert.equal(prev.frozenTailSlots.length, 1);
        assert.equal(
          prev.tailPlan?.slots?.find((s) => s.action === 'freeze_base_and_diff')?.updateMode,
          'replace_state'
        );
      }
      if (n === 9) {
        assert.ok(
          r.messages.some((m) => m.content.includes('제거/비활성화됨')),
          'late all-keep shrink must still preserve replace_state removal hunk'
        );
      }
    }
  }

  // (c) Sibling cache_breakpoint invalidates tailPlan while inventory card is churn-kept
  {
    const sibling = sys('[Rules]\n' + 'Stable sibling rule. '.repeat(200));
    let prev = null;
    for (let n = 0; n <= 3; n++) {
      const card = invCard('ABC'[Math.min(2, n)]);
      const post = n === 3 ? [card, { ...sibling, cachePoint: true }] : [card, sibling];
      const r = await runTurn('blocker1-c', n, prev, post);
      prev = r.nextScopeState;
      if (n === 3) {
        assert.equal(r.reason, 'tail_plan_invalidated');
        assert.equal(prev.tailChurn?.[invKey], 'keep');
        const invSlot = prev.tailPlan?.slots?.find((s) => s.role === 'system' && s.churnKeep);
        assert.equal(invSlot?.updateMode, 'replace_state');
      }
    }
  }
});

test('v0.7.26-R1: MAJOR 1 defers provisional churn recovery across late history_cutoff ceiling fallback', async () => {
  const fillTokLocal = (msg, targetTok, prefix) => {
    const unit = 'alpha beta gamma delta ';
    let len = Math.max(20, Math.floor(targetTok * 3.8));
    const build = (n) => prefix + unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    msg.content = build(len);
    while (historyTokens([msg]) < targetTok) {
      len += 80;
      msg.content = build(len);
    }
    while (len > 40 && historyTokens([msg]) > targetTok) {
      len -= 40;
      msg.content = build(len);
    }
  };
  const makeMutableLogLocal = (tag, tok, variant) => {
    const m = { role: 'system', content: '' };
    const prefix = `<memory>\n${tag}: ${variant} `;
    let len = Math.max(20, Math.floor(tok * 3.8));
    const unit = variant === 'A' ? 'Alpha calm record. ' : 'Bravo changed note. ';
    const build = (n) => `${prefix}${unit.repeat(Math.ceil(n / unit.length)).slice(0, n)}\n</memory>`;
    m.content = build(len);
    while (historyTokens([m]) < tok) {
      len += 80;
      m.content = build(len);
    }
    while (len > 40 && historyTokens([m]) > tok) {
      len -= 40;
      m.content = build(len);
    }
    return m;
  };
  const makeChurnCard = (variant, label = 'Rolling card') => {
    const p = { role: 'system', content: '' };
    const header = `${label}\n`;
    fillTokLocal(p, 2000, header);
    p.content = header + p.content.slice(header.length).replaceAll('a', variant);
    return p;
  };
  const rollingA = makeChurnCard('a');
  const rollingKeyLocal = cardKey(rollingA);

  for (const debugLogging of [true, false]) {
    const arcA = makeMutableLogLocal('Arc', 12_500, 'A');
    const arcB = makeMutableLogLocal('Arc', 12_500, 'B');
    const poolEntries = Array.from({ length: 6 }, (_, i) => ({
      id: `lb-pool-${i}`,
      key: `lore_key_${i}`,
      content: `LoreEntry_${i}: ${`Ancient charter clause ${i}. `.repeat(345)}`,
      alwaysActive: false,
    }));
    const poolMsgs = poolEntries.map((e) => ({ role: 'system', content: e.content }));
    const sysStatic = { role: 'system', content: '' };
    fillTokLocal(sysStatic, 144_000, 'Static rules ');

    const run = async (n, prev, { memMsg, includeLore, card, extraPost = [], nowMs }) => {
      const chatCount = n * 2 + 1;
      const chat = Array.from({ length: chatCount }, (_, i) => {
        const m = {
          role: i % 2 ? 'assistant' : 'user',
          memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
          content: '',
        };
        fillTokLocal(m, i % 2 ? 5800 : 120, m.memo + ' ');
        return m;
      });
      const ids = new Set(chat.map((m) => m.memo));
      return processRequestTurn({
        scopeKey: `major1-${debugLogging}`,
        prevScopeState: prev,
        currRawMessages: [
          sysStatic,
          memMsg,
          ...(includeLore ? poolMsgs.map((m) => ({ ...m })) : []),
          ...chat,
          card,
          ...extraPost,
        ],
        lorebookEntries: poolEntries,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          disabledChatIds: new Set(),
          chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        },
        hostContextBudget: 200_000,
        settings: {
          ...DEFAULT_SETTINGS,
          ...RECOMMENDED_300K_SETTINGS,
          debugLogging,
          dynamicLorebookIsolation: true,
          tailOptimizationEnabled: true,
          adaptiveTailRefinement: false,
          maxDeltaTokens: 28_000,
        },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => {
            const l2 = h.candidates.find((c) => c.level === 'L2_section') || h.candidates[0];
            return {
              hunkId: h.id,
              action: 'relocate_to_tail',
              actionConfidence: 0.95,
              boundaryLevel: l2.level,
              sourceCategory: 'memory_summary',
              contradictionProbability: 0.05,
            };
          }),
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
          latencyMs: 5,
        }),
        evaluateTailLayoutFn: async ({ candidateSlots }) => ({
          ok: true,
          decisions: candidateSlots.map((s) => ({
            negOffset: s.negOffset,
            action: 'freeze_base_and_diff',
            hoistRole: 'system',
            updateMode: 'replace_state',
          })),
        }),
        nowMs,
      });
    };

    const cardFor = (n) => makeChurnCard(n === 2 ? 'u' : n === 3 ? 'v' : 'a');
    let prev = null;
    let lastRes = null;
    for (let n = 2; n <= 9; n++) {
      lastRes = await run(n, prev, {
        memMsg: n < 8 ? arcA : arcB,
        includeLore: n === 7 || n === 8,
        card: cardFor(n),
        nowMs: (n >= 5 ? 4000000 : 0) + n * 1000,
      });
      prev = lastRes.nextScopeState;
      assert.equal(Object.prototype.hasOwnProperty.call(lastRes, '_preRecoveryTailChurn'), false);
      if (n === 8) {
        assert.equal(prev.tailChurn?.[rollingKeyLocal], 'k2', `debugLogging=${debugLogging} expected k2 before late cutoff`);
      }
    }
    assert.equal(lastRes.outcome, 'auto_rebase', `debugLogging=${debugLogging}`);
    assert.equal(lastRes.reason, 'history_cutoff', `debugLogging=${debugLogging}`);
    assert.equal(prev.tailChurn?.[rollingKeyLocal], 'k2', `debugLogging=${debugLogging} late cutoff must revert provisional recovery`);
    assert.equal(prev.frozenTailSlots.length, 0, `debugLogging=${debugLogging} must not refreeze on fallback rebase`);
    assert.equal(lastRes.diag?.churnRecoveredSlots, undefined, `debugLogging=${debugLogging}`);
  }

  // Also verify a legitimate churn hit on a second frozen card on the same turn survives the fallback
  {
    const arcA = makeMutableLogLocal('Arc', 12_500, 'A');
    const arcB = makeMutableLogLocal('Arc', 12_500, 'B');
    const poolEntries = Array.from({ length: 6 }, (_, i) => ({
      id: `lb-pool2-${i}`,
      key: `lore_key_${i}`,
      content: `LoreEntry_${i}: ${`Ancient charter clause ${i}. `.repeat(345)}`,
      alwaysActive: false,
    }));
    const poolMsgs = poolEntries.map((e) => ({ role: 'system', content: e.content }));
    const sysStatic = { role: 'system', content: '' };
    fillTokLocal(sysStatic, 144_000, 'Static rules ');
    const cardBBase = makeChurnCard('a', 'Second rolling card');
    const cardBMut = makeChurnCard('q', 'Second rolling card');
    const cardBKey = cardKey(cardBBase);

    const run2 = async (n, prev, { memMsg, includeLore, card, cardB, nowMs }) => {
      const chatCount = n * 2 + 1;
      const chat = Array.from({ length: chatCount }, (_, i) => {
        const m = {
          role: i % 2 ? 'assistant' : 'user',
          memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
          content: '',
        };
        fillTokLocal(m, i % 2 ? 5800 : 120, m.memo + ' ');
        return m;
      });
      const ids = new Set(chat.map((m) => m.memo));
      return processRequestTurn({
        scopeKey: 'major1-legit-hit',
        prevScopeState: prev,
        currRawMessages: [
          sysStatic,
          memMsg,
          ...(includeLore ? poolMsgs.map((m) => ({ ...m })) : []),
          ...chat,
          card,
          cardB,
        ],
        lorebookEntries: poolEntries,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          disabledChatIds: new Set(),
          chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        },
        hostContextBudget: 200_000,
        settings: {
          ...DEFAULT_SETTINGS,
          ...RECOMMENDED_300K_SETTINGS,
          debugLogging: true,
          dynamicLorebookIsolation: true,
          tailOptimizationEnabled: true,
          adaptiveTailRefinement: false,
          maxDeltaTokens: 28_000,
        },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => {
            const l2 = h.candidates.find((c) => c.level === 'L2_section') || h.candidates[0];
            return {
              hunkId: h.id,
              action: 'relocate_to_tail',
              actionConfidence: 0.95,
              boundaryLevel: l2.level,
              sourceCategory: 'memory_summary',
              contradictionProbability: 0.05,
            };
          }),
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
          latencyMs: 5,
        }),
        evaluateTailLayoutFn: async ({ candidateSlots }) => ({
          ok: true,
          decisions: candidateSlots.map((s) => ({
            negOffset: s.negOffset,
            action: 'freeze_base_and_diff',
            hoistRole: 'system',
            updateMode: 'replace_state',
          })),
        }),
        nowMs,
      });
    };

    let prev = null;
    let lastRes = null;
    for (let n = 2; n <= 9; n++) {
      lastRes = await run2(n, prev, {
        memMsg: n < 8 ? arcA : arcB,
        includeLore: n === 7 || n === 8,
        card: makeChurnCard(n === 2 ? 'u' : n === 3 ? 'v' : 'a'),
        cardB: n === 9 ? cardBMut : cardBBase,
        nowMs: (n >= 5 ? 4000000 : 0) + n * 1000,
      });
      prev = lastRes.nextScopeState;
    }
    assert.equal(lastRes.outcome, 'auto_rebase');
    assert.equal(lastRes.reason, 'history_cutoff');
    assert.equal(prev.tailChurn?.[rollingKeyLocal], 'k2', 'calm card recovery must be reverted');
    assert.equal(prev.tailChurn?.[cardBKey], 1, 'legitimate churn hit on second frozen card must survive fallback');
  }
});

test('v0.7.26-R2: BLOCKER 1 preserves replace_state across temporary cache pin, temporary absence on TTL reset, and v0.7.25 upgrade', async () => {
  const world = sys('World rules\n' + 'Static guide. '.repeat(2200));
  const briefRule = sys('[Upcoming event]\nMarket day is tomorrow.');
  const invCard = (variant, { removeKey = false } = {}) =>
    sys(
      `[Inventory]\nWeapon stats and current status ${variant.repeat(6500)}\n- 지도\n${
        removeKey ? '' : '- 은색 열쇠\n'
      }- 횃불`
    );
  const invKey = cardKey(invCard('A'));
  const invOpts = {
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        boundaryLevel: 'L0_line',
        sourceCategory: 'status_tracker',
      })),
    }),
    evaluateTailLayoutFn: async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map(({ negOffset }) => ({
        negOffset,
        action: 'freeze_base_and_diff',
        hoistRole: 'system',
        updateMode: 'replace_state',
      })),
    }),
  };
  const runTurn = (scopeKey, n, prev, post, extra = {}) => {
    const chat = Array.from({ length: 2 * n + 1 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
    return processRequestTurn({
      scopeKey,
      apiKey: 'test',
      nowMs: extra.nowMs ?? (1000 + n * 1000),
      chatMessageIds: new Set(chat.map((m) => m.memo)),
      prevScopeState: prev,
      currRawMessages: [world, NEW_CHAT, ...chat, ...post],
      ...invOpts,
      ...extra,
    });
  };

  // Sub-case A: temporary cache_control and cachePoint moving onto inventory card
  for (const pin of [{ cache_control: { type: 'ephemeral' } }, { cachePoint: true }]) {
    const pinLabel = pin.cachePoint ? 'cachePoint' : 'cache_control';
    let prev = null;
    for (let n = 0; n <= 8; n++) {
      const basePost = n === 3 ? [invCard('ABC'[Math.min(2, n)])] : [invCard('ABC'[Math.min(2, n)], { removeKey: n === 8 }), briefRule];
      basePost[basePost.length - 1] = { ...basePost.at(-1), ...pin };
      const r = await runTurn(`r2-pin-${pinLabel}`, n, prev, basePost);
      prev = JSON.parse(JSON.stringify(r.nextScopeState));
      assert.equal(Object.hasOwn(prev.beforeLastTurn || {}, 'tailChurnModes'), false);
      if (n === 3) {
        assert.equal(r.reason, 'tail_plan_invalidated', `${pinLabel} must trigger invalidation`);
        assert.equal(prev.tailChurn?.[invKey], 'keep');
        assert.equal(prev.tailChurnModes?.[invKey], 'replace_state');
      }
      if (n === 6) {
        assert.equal(prev.tailChurn?.[invKey], undefined, `${pinLabel} must recover after 3 calm turns`);
        assert.equal(prev.tailPlan?.slots?.some((s) => s.churnKeep && s.lockReason === 'cache_breakpoint'), false);
      }
      if (n === 7) {
        assert.equal(prev.frozenTailSlots.length, 1, `${pinLabel} must refreeze after recovery`);
        assert.equal(prev.frozenTailSlots[0]?.updateMode, 'replace_state', `${pinLabel} must preserve replace_state`);
      }
      if (n === 8) {
        assert.ok(
          r.messages.some((m) => m.name === '__jevcache_delta__' && m.content.includes('제거/비활성화됨') && m.content.includes('- 은색 열쇠')),
          `${pinLabel}: deleting inventory item after recovery must emit removal hunk`
        );
      }
    }
  }

  // Sub-case B: inventory card temporarily disappears during a later TTL reset at k1
  {
    let prev = null;
    for (let n = 0; n <= 10; n++) {
      const dynamicWorld = n < 4 ? world : sys(world.content + '\n<status>\nLast chapter has ended.\n</status>');
      const chat = Array.from({ length: 2 * n + 1 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
      const post = n === 5 ? [briefRule] : [invCard('ABC'[Math.min(2, n)], { removeKey: n === 10 }), briefRule];
      const r = await processRequestTurn({
        scopeKey: 'r2-absent-ttl',
        apiKey: 'test',
        nowMs: (n >= 5 ? 8000000 : n >= 3 ? 4000000 : 1000) + n * 1000,
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        prevScopeState: prev,
        currRawMessages: [dynamicWorld, NEW_CHAT, ...chat, ...post],
        ...invOpts,
      });
      prev = JSON.parse(JSON.stringify(r.nextScopeState));
      assert.equal(Object.hasOwn(prev.beforeLastTurn || {}, 'tailChurnModes'), false);
      if (n === 4) assert.equal(prev.tailChurn?.[invKey], 'k1');
      if (n === 5) {
        assert.equal(r.reason, 'implicit_ttl_expired');
        assert.equal(prev.tailChurn?.[invKey], 'k1');
        assert.equal(prev.tailChurnModes?.[invKey], 'replace_state');
      }
      if (n === 9) {
        assert.equal(prev.frozenTailSlots.length, 1);
        assert.equal(prev.frozenTailSlots[0]?.updateMode, 'replace_state');
      }
      if (n === 10) {
        assert.ok(
          r.messages.some((m) => m.name === '__jevcache_delta__' && m.content.includes('제거/비활성화됨') && m.content.includes('- 은색 열쇠')),
          'deleting inventory item after temporary TTL absence must emit removal hunk'
        );
      }
    }
  }

  // Sub-case C: tailOptimizationEnabled:false clears tailChurnModes, and persisted v0.7.25 state upgrades seamlessly
  {
    const base = (await runTurn('r2-upgrade', 0, null, [invCard('A'), briefRule])).nextScopeState;
    const demoted = (await runTurn('r2-upgrade', 1, { ...base, tailChurn: { [invKey]: 2 }, historyCutoffPending: true }, [invCard('A'), briefRule])).nextScopeState;
    const toggledOff = await runTurn('r2-upgrade', 2, demoted, [invCard('A'), briefRule], {
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false },
    });
    assert.equal(toggledOff.nextScopeState.tailChurnModes, undefined);

    // Simulate a persisted v0.7.25 state (no tailChurnModes field) with churnKeep slot carrying replace_state
    const legacyState = JSON.parse(JSON.stringify(demoted));
    delete legacyState.tailChurnModes;
    assert.equal(legacyState.tailChurn?.[invKey], 'keep');
    assert.equal(legacyState.tailPlan?.slots?.[0]?.updateMode, 'replace_state');

    let prev = legacyState;
    const upgradedWorld = sys(world.content + '\n<status>\nChapter upgraded.\n</status>');
    for (let n = 2; n <= 8; n++) {
      const chat = Array.from({ length: 2 * n + 1 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
      const post = n === 3 ? [briefRule] : [invCard('A', { removeKey: n === 8 }), briefRule];
      const r = await processRequestTurn({
        scopeKey: 'r2-upgrade',
        apiKey: 'test',
        nowMs: (n >= 3 ? 8000000 : 1000) + n * 1000,
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        prevScopeState: prev,
        currRawMessages: [upgradedWorld, NEW_CHAT, ...chat, ...post],
        ...invOpts,
      });
      prev = JSON.parse(JSON.stringify(r.nextScopeState));
      if (n === 2) {
        assert.equal(prev.tailChurnModes?.[invKey], 'replace_state', 'v0.7.25 state must backfill tailChurnModes before recovery');
      }
      if (n === 3) {
        assert.equal(r.reason, 'implicit_ttl_expired');
        assert.equal(prev.tailChurn?.[invKey], 'k1');
        assert.equal(prev.tailChurnModes?.[invKey], 'replace_state');
      }
      if (n === 7) {
        assert.equal(prev.frozenTailSlots.length, 1);
        assert.equal(prev.frozenTailSlots[0]?.updateMode, 'replace_state');
      }
      if (n === 8) {
        assert.ok(
          r.messages.some((m) => m.name === '__jevcache_delta__' && m.content.includes('제거/비활성화됨') && m.content.includes('- 은색 열쇠')),
          'upgraded v0.7.25 state must emit removal hunk after temporary absence and recovery'
        );
      }
    }
  }

  // Sub-case D (R3 MAJOR 1): legacy v0.7.25 state whose first upgraded request fails open (network_error or cooldown) still preserves replace_state
  {
    const base = (await runTurn('r3-failopen', 0, null, [invCard('A'), briefRule])).nextScopeState;
    const demoted = (await runTurn('r3-failopen', 1, { ...base, tailChurn: { [invKey]: 2 }, historyCutoffPending: true }, [invCard('A'), briefRule])).nextScopeState;
    const legacyFailState = JSON.parse(JSON.stringify(demoted));
    delete legacyFailState.tailChurnModes;
    assert.equal(legacyFailState.tailChurn?.[invKey], 'keep');
    assert.equal(legacyFailState.tailPlan?.slots?.[0]?.updateMode, 'replace_state');

    const failWorld = sys(world.content + '\n<status>\nLast chapter has ended.\n</status>');
    let prev = legacyFailState;
    for (let n = 2; n <= 8; n++) {
      const chat = Array.from({ length: 2 * n + 1 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i }));
      const post = [invCard('A', { removeKey: n === 8 }), briefRule];
      const r = await processRequestTurn({
        scopeKey: 'r3-failopen',
        apiKey: 'test',
        nowMs: (n >= 2 ? 40000000 : 1000) + n * 1000,
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        prevScopeState: prev,
        currRawMessages: [failWorld, NEW_CHAT, ...chat, ...post],
        ...invOpts,
        ...(n === 2
          ? { evaluateJevFn: async () => ({ ok: false, reason: 'network_error', error: 'Jev API unavailable' }) }
          : {}),
      });
      prev = JSON.parse(JSON.stringify(r.nextScopeState));
      if (n === 2) {
        assert.equal(r.outcome, 'fail_open');
        assert.equal(prev.tailChurn?.[invKey], 'keep');
        assert.equal(prev.tailChurnModes?.[invKey], 'replace_state', 'first upgraded fail_open must derive tailChurnModes');
      }
      if (n === 3) assert.equal(r.reason, 'promotion_mode_changed');
      if (n === 7) {
        assert.equal(prev.frozenTailSlots.length, 1);
        assert.equal(prev.frozenTailSlots[0]?.updateMode, 'replace_state');
      }
      if (n === 8) {
        assert.ok(
          r.messages.some((m) => m.name === '__jevcache_delta__' && m.content.includes('제거/비활성화됨') && m.content.includes('- 은색 열쇠')),
          'legacy state recovering after first-turn fail_open must emit removal hunk'
        );
      }
    }

    // Cooldown auth_error deferral preserves legacy mode; tailOptimizationEnabled:false drops it on fail_open
    const cooldownRes = await processRequestTurn({
      scopeKey: 'r3-cooldown',
      apiKey: 'test',
      nowMs: 50000,
      authCooldownActive: true,
      authCooldownUntilMs: 90000,
      chatMessageIds: new Set(['m0', 'm1', 'm2', 'm3', 'm4']),
      prevScopeState: { ...legacyFailState, historyCutoffPending: true },
      currRawMessages: [
        failWorld,
        NEW_CHAT,
        ...Array.from({ length: 5 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i })),
        invCard('A'),
        briefRule,
      ],
      ...invOpts,
    });
    assert.equal(cooldownRes.outcome, 'fail_open');
    assert.equal(cooldownRes.reason, 'auth_error');
    assert.equal(cooldownRes.nextScopeState.tailChurnModes?.[invKey], 'replace_state');

    const offFailRes = await processRequestTurn({
      scopeKey: 'r3-off-failopen',
      apiKey: 'test',
      nowMs: 50000,
      chatMessageIds: new Set(['m0', 'm1', 'm2', 'm3', 'm4']),
      prevScopeState: { ...legacyFailState, tailOptimizationEnabled: false },
      currRawMessages: [
        failWorld,
        NEW_CHAT,
        ...Array.from({ length: 5 }, (_, i) => (i % 2 ? bot : usr)('Turn ' + i, { memo: 'm' + i })),
        invCard('A'),
        briefRule,
      ],
      ...invOpts,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false },
      evaluateJevFn: async () => ({ ok: false, reason: 'network_error', error: 'Jev API unavailable' }),
    });
    assert.equal(offFailRes.outcome, 'fail_open');
    assert.equal(offFailRes.nextScopeState.tailChurnModes, undefined);
  }
});
