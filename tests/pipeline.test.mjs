import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DEFAULT_SETTINGS, VERSION } from '../src/config.js';
import { createJevcacheController, initJevcachePlugin } from '../src/main.js';
import { DELTA_MSG_NAME } from '../src/scope.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

function createMockRisuApi({ nativeFetch } = {}) {
  const pluginStore = new Map();
  const localStore = new Map();
  const replacers = new Map();
  const buttons = [];
  const settingsHooks = [];
  const unloadHooks = [];

  const api = {
    pluginStorage: {
      async getItem(k) { return pluginStore.has(k) ? pluginStore.get(k) : null; },
      async setItem(k, v) { pluginStore.set(k, String(v)); },
      async removeItem(k) { pluginStore.delete(k); },
      async keys() { return [...pluginStore.keys()]; },
    },
    async getLocalPluginStorage() {
      return {
        async getItem(k) { return localStore.has(k) ? localStore.get(k) : null; },
        async setItem(k, v) { localStore.set(k, v); },
        async removeItem(k) { localStore.delete(k); },
        async keys() { return [...localStore.keys()]; },
      };
    },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
    async getCharacter() {
      return {
        chaId: 'char-aria',
        name: 'Aria',
        chats: [
          {
            id: 'chat-001',
            message: [
              { chatId: 'u1', role: 'user', data: '안녕' },
              { chatId: 'a1', role: 'char', data: '반가워' },
              { chatId: 'u2', role: 'user', data: '상태 확인' },
            ],
          },
        ],
      };
    },
    async getCurrentLorebookEntries() {
      return [
        { comment: '왕국 법전', key: '왕국', content: '왕국 법전 제1조: 시민의 안전을 최우선으로 지킨다.' },
      ];
    },
    async nativeFetch(url, opts) {
      if (nativeFetch) return nativeFetch(url, opts);
      throw new Error('No mock nativeFetch provided');
    },
    async addRisuReplacer(type, fn) {
      if (!replacers.has(type)) replacers.set(type, new Set());
      replacers.get(type).add(fn);
    },
    async removeRisuReplacer(type, fn) {
      replacers.get(type)?.delete(fn);
    },
    async registerSetting(name, cb) {
      settingsHooks.push({ name, cb });
      return `setting:${name}`;
    },
    async registerButton(opts, cb) {
      buttons.push({ opts, cb });
      return opts.id;
    },
    async unregisterUIPart() {},
    async onUnload(cb) {
      unloadHooks.push(cb);
    },
    async showContainer() {},
    async hideContainer() {},
    _debug: { pluginStore, localStore, replacers, buttons, settingsHooks, unloadHooks },
  };

  return api;
}

test('v0.6.12: recent replay cannot resurrect a disabled hidden user', async () => {
  const api = createMockRisuApi();
  const chat = { id: 'chat-001', message: [] };
  api.getChatFromIndex = async () => chat;
  const ctrl = createJevcacheController(api, { nowFn: () => 10000 });
  await ctrl.saveApiKey('sk-or-v1-localonlysecret999');
  const send = (hidden) => ctrl.handleBeforeRequest([
    { role: 'system', content: 'rules' },
    ...chat.message.filter((m) => !hidden || m.chatId !== 'u2').map((m) => ({
      memo: m.chatId, role: m.role === 'char' ? 'assistant' : 'user', content: m.data,
    })),
  ], 'model');
  for (const id of ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']) {
    chat.message.push({ chatId: id, role: id[0] === 'u' ? 'user' : 'char', data: id });
    if (id === 'u3') await send(false);
  }
  const warm = await send(true);
  assert.ok(warm.some((m) => m.memo === 'u2'));
  assert.deepEqual(await send(true), warm);
  chat.message[2].disabled = true;
  assert.ok(!(await send(true)).some((m) => m.memo === 'u2'));
  assert.equal((await ctrl.getLogs())[0].details.reason, 'past_chat_deleted');
});

test('End-to-end controller: local API key isolation, main-model filter, retry cache, usage.cost, Fail-Open, manual reset', async () => {
  let jevHttpCalls = 0;
  let shouldFail = false;

  const mockFetch = async () => {
    jevHttpCalls += 1;
    if (shouldFail) {
      return { ok: false, status: 500, async text() { return 'Upstream error'; } };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          id: 'gen-dec-e2e',
          model: 'typesafe/jev-1.14-20261201',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.94 },
            h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.91 },
            h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.96 },
            h0_contradiction: { type: 'noul', noul: 0.2 },
            h0_priority: { type: 'score', score: 1.9 },
          },
          usage: { input_tokens: 800, output_tokens: 45, cost: 0.0000336 },
        });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  let clock = 10_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });

  // 1. API key is strictly isolated to device-local storage (never in synced pluginStorage)
  await ctrl.saveApiKey('sk-or-v1-localonlysecret999');
  assert.equal(await ctrl.getApiKey(), 'sk-or-v1-localonlysecret999');
  for (const val of api._debug.pluginStore.values()) {
    assert.ok(!val.includes('localonlysecret999'));
  }

  // 2. Non-main models ('submodel', 'translate', 'memory') pass through untouched
  const auxMessages = [{ role: 'user', content: 'Translate this' }];
  const auxOut = await ctrl.handleBeforeRequest(auxMessages, 'translate');
  assert.strictEqual(auxOut, auxMessages);
  assert.equal(jevHttpCalls, 0);

  // 3. Turn 1 baseline
  const sysBase = 'You are Aria. Keep story coherent across turns.\n'.repeat(12);
  const turn1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', content: '안녕' },
  ];
  const out1 = await ctrl.handleBeforeRequest(turn1, 'model');
  assert.equal(out1.length, 2);
  assert.equal(jevHttpCalls, 0);

  // 4. Turn 2 status change -> Jev relocates <Status> to tail while freezing prefix
  clock += 5000;
  const turn2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 70\n</Status>` },
    { role: 'user', memo: 'u1', content: '안녕' },
    { role: 'assistant', memo: 'a1', content: '반가워' },
    { role: 'user', memo: 'u2', content: '상태 확인' },
  ];
  const out2 = await ctrl.handleBeforeRequest(turn2, 'model');
  assert.equal(jevHttpCalls, 1);
  assert.ok(out2[0].content.includes('HP: 100'));
  assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 70')));

  // 5. Immediate RisuAI internal retry with identical raw payload -> 0 extra Jev calls!
  clock += 1000;
  const out2Retry = await ctrl.handleBeforeRequest(turn2, 'model');
  assert.equal(jevHttpCalls, 1);
  assert.deepEqual(out2Retry, out2);

  // 6. Check usage.cost stats
  const stats = await ctrl.getStats();
  assert.equal(stats.jevCalls, 1);
  assert.equal(stats.jevInputTokens, 800);
  assert.ok(Math.abs(stats.jevCostUsd - 0.0000336) < 1e-12);
  assert.equal(stats.lastResolvedModel, 'typesafe/jev-1.14-20261201');
  assert.equal(stats.relocatedBlocksCount, 1);

  // 7. Manual Epoch Reset clears scope state and increments manualRebaseCount
  await ctrl.manualResetCurrentScope();
  assert.equal(await ctrl.getCurrentScopeSummary(), null);
  assert.equal((await ctrl.getStats()).manualRebaseCount, 1);

  // 8. Fail-Open on HTTP 500: rebuild baseline, then trigger error on next changed turn
  clock += 2000;
  await ctrl.handleBeforeRequest(turn1, 'model');
  shouldFail = true;
  clock += 2000;
  const outFailOpen = await ctrl.handleBeforeRequest(turn2, 'model');
  assert.deepEqual(outFailOpen, turn2); // Passed through untouched!
  const logs = await ctrl.getLogs();
  assert.ok(logs.some((l) => l.event === 'request.fail_open'));
  assert.ok(!JSON.stringify(logs).includes('localonlysecret999'));
});

test('Controller tracks blueprintReuseHits stat and exposes learned blueprint slots in scope summary', async () => {
  let jevHttpCalls = 0;
  let lastPayload = null;
  const mockFetch = async (_url, opts) => {
    jevHttpCalls += 1;
    lastPayload = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          id: `gen-dec-bp-${jevHttpCalls}`,
          model: 'typesafe/jev-1.14-20261201',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.96 },
            h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.93 },
            h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
            h0_contradiction: { type: 'noul', noul: 0.1 },
            h0_priority: { type: 'score', score: 1.8 },
          },
          usage: { input_tokens: 700, output_tokens: 40, cost: 0.0000294 },
        });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  api.getCharacter = async () => ({
    chaId: 'char-bp',
    name: 'Aria',
    chats: [
      {
        id: 'chat-bp',
        message: [
          { chatId: 'u1', role: 'user', data: '1' },
          { chatId: 'a1', role: 'char', data: '1r' },
          { chatId: 'u2', role: 'user', data: '2' },
          { chatId: 'a2', role: 'char', data: '2r' },
          { chatId: 'u3', role: 'user', data: '3' },
          { chatId: 'a3', role: 'char', data: '3r' },
          { chatId: 'u4', role: 'user', data: '4' },
        ],
      },
    ],
  });

  let clock = 10_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-bptestsecret999');

  const sysBase = 'You are Aria. Keep story coherent across turns.\n'.repeat(12);
  const turn1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', content: '1' },
  ];
  await ctrl.handleBeforeRequest(turn1, 'model');
  assert.equal(jevHttpCalls, 0);

  clock += 5000;
  const turn2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 90\n</Status>` },
    { role: 'user', memo: 'u1', content: '1' },
    { role: 'assistant', memo: 'a1', content: '1r' },
    { role: 'user', memo: 'u2', content: '2' },
  ];
  await ctrl.handleBeforeRequest(turn2, 'model');
  assert.equal(jevHttpCalls, 1);
  assert.equal(lastPayload.state.promptStability3Turns.windowTurns, 2);

  clock += 5000;
  const turn3 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
    ...turn2.slice(1),
    { role: 'assistant', memo: 'a2', content: '2r' },
    { role: 'user', memo: 'u3', content: '3' },
  ];
  await ctrl.handleBeforeRequest(turn3, 'model');
  assert.equal(jevHttpCalls, 2);
  assert.equal(lastPayload.state.promptStability3Turns.windowTurns, 3);

  // Turn 4: pure blueprint hit -> 0 HTTP calls!
  clock += 5000;
  const turn4 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 70\n</Status>` },
    ...turn3.slice(1),
    { role: 'assistant', memo: 'a3', content: '3r' },
    { role: 'user', memo: 'u4', content: '4' },
  ];
  const out4 = await ctrl.handleBeforeRequest(turn4, 'model');
  assert.equal(jevHttpCalls, 2);
  assert.ok(out4[0].content.includes('HP: 100'));
  assert.ok(out4.filter((m) => m.name === DELTA_MSG_NAME).at(-1).content.includes('HP: 70'));

  const stats = await ctrl.getStats();
  assert.equal(stats.jevCalls, 2);
  assert.equal(stats.blueprintReuseHits, 1);

  const summary = await ctrl.getCurrentScopeSummary();
  assert.equal(summary.blueprintSlotCount, 1);
  assert.equal(summary.turnsTracked, 3);
  assert.equal(summary.blueprintSlots[0].hitCount, 1);
});

test('resolveChatScope prefers getChatFromIndex over PocketRisu _placeholder stubs and captures versioned diag logs', async () => {
  const api = createMockRisuApi();
  // Simulate PocketRisu where getCharacter().chats[0] is a lazy `_placeholder: true` stub
  api.getCharacter = async () => ({
    chaId: 'char-pocket',
    name: 'PocketChar',
    chats: [{ id: 'chat-pocket-1', _placeholder: true }],
  });
  api.getChatFromIndex = async (_ci, _chi) => ({
    id: 'chat-pocket-1',
    message: [
      { chatId: 'old1', role: 'user', data: 'old', disabled: 'allBefore' },
      { chatId: 'u1', role: 'user', data: '안녕 포켓' },
      { chatId: 'a1', role: 'char', data: '반가워' },
      { chatId: 'u2', role: 'user', data: '최신 질문' },
    ],
  });

  const ctrl = createJevcacheController(api, { nowFn: () => 50_000 });
  const raw = [
    { role: 'system', content: 'Static prompt\n'.repeat(20) },
    { role: 'user', memo: 'u1', removable: true, content: '안녕 포켓' },
    { role: 'assistant', memo: 'a1', removable: true, content: '반가워' },
    // Last user message missing removable/memo -> should be rescued by lastActiveUserData!
    { role: 'user', content: '최신 질문' },
  ];
  await ctrl.handleBeforeRequest(raw, 'model');

  const logs = await ctrl.getLogs();
  assert.equal(logs[0].event, 'request.baseline_created');
  assert.equal(logs[0].details.v, VERSION);
  assert.equal(logs[0].details.scopeKey, 'char:char-pocket:chat:chat-pocket-1');
  assert.equal(logs[0].details.diag.storeChatIds, 4);
  assert.equal(logs[0].details.diag.preChatCount, 1);
  assert.equal(logs[0].details.diag.rawShape.len, 4);
  assert.equal(logs[0].details.diag.outShape.len, 4);
});

test('an optional tail layout auth failure counts as a call and an error on the fast path', async () => {
  const api = createMockRisuApi({
    nativeFetch: async () => ({ ok: false, status: 401 }),
  });
  const ctrl = createJevcacheController(api);
  await ctrl.saveApiKey('sk-or-v1-test');
  const prefix = [
    { role: 'system', content: 'Rules' },
    { role: 'user', memo: 'u1', content: '안녕' },
  ];
  await ctrl.handleBeforeRequest([...prefix, { role: 'system', content: 'Notes' }], 'model');
  const heavy = 'World history. '.repeat(500);
  const out = await ctrl.handleBeforeRequest([
    ...prefix,
    { role: 'assistant', memo: 'a1', content: '반가워' },
    { role: 'user', memo: 'u2', content: '상태 확인' },
    { role: 'system', content: heavy },
  ], 'model');

  const [log] = await ctrl.getLogs();
  assert.equal(log.event, 'request.fast_path');
  assert.equal(log.details.jev.ok, false);
  assert.equal(log.details.jev.reason ?? log.details.jev.stages[0].reason, 'auth_error');
  assert.equal(log.details.jev.stages[0].stage, 'tail_layout');
  assert.equal(log.details.jev.stages[0].reason, 'auth_error');
  assert.ok(out.some((m) => m.content === heavy));
  const stats = await ctrl.getStats();
  assert.equal(stats.jevCalls, 1);
  assert.equal(stats.jevErrors, 1);
  assert.equal(stats.fastPathSkips, 0);
});

test('End-to-end controller runs Call #1 tail layout + Call #2 diffs within 3-call cap and exposes tail plan summary', async () => {
  let jevHttpCalls = 0;
  const seenTasks = [];

  const mockFetch = async (_url, opts) => {
    jevHttpCalls += 1;
    const body = JSON.parse(opts.body);
    seenTasks.push(body.state.task);

    // Call #1: Tail Layout Planner
    if (Array.isArray(body.state.slots)) {
      const answers = {};
      for (let i = 0; i < body.state.slots.length; i++) {
        const s = body.state.slots[i];
        answers[`s${i}_action`] = {
          type: 'choice',
          choice: s.isStaticAcrossTurns ? 'hoist_static_to_prefix' : 'freeze_base_and_diff',
          confidence: 0.94,
        };
        answers[`s${i}_role`] = { type: 'choice', choice: 'system', confidence: 0.92 };
        answers[`s${i}_recency`] = { type: 'noul', noul: 0.15 };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            id: `gen-layout-${jevHttpCalls}`,
            model: 'typesafe/jev-1.14-20261201',
            answers,
            usage: { input_tokens: 900, output_tokens: 40, cost: 0.0000378 },
          });
        },
      };
    }

    // Call #2: Diff Decisions
    const answers = {};
    for (let i = 0; i < (body.state.hunks || []).length; i++) {
      const h = body.state.hunks[i];
      answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      answers[`h${i}_boundary`] = {
        type: 'choice',
        choice: h.candidates?.L1_paragraph ? 'L1_paragraph' : 'L0_line',
        confidence: 0.91,
      };
      answers[`h${i}_source`] = {
        type: 'choice',
        choice: String(h.id || '').startsWith('tail_') ? 'memory_summary' : 'status_tracker',
        confidence: 0.93,
      };
      answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.2 };
      answers[`h${i}_priority`] = { type: 'score', score: 1.7 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          id: `gen-diff-${jevHttpCalls}`,
          model: 'typesafe/jev-1.14-20261201',
          answers,
          usage: { input_tokens: 600, output_tokens: 35, cost: 0.0000252 },
        });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  api.getCharacter = async () => ({
    chaId: 'char-tail3',
    name: 'Aria',
    chats: [
      {
        id: 'chat-tail3',
        message: [
          { chatId: 'm1', role: 'user', data: '첫 턴' },
          { chatId: 'm2', role: 'char', data: '첫 응답' },
          { chatId: 'm3', role: 'user', data: '둘째 턴' },
          { chatId: 'm4', role: 'char', data: '둘째 응답' },
          { chatId: 'm5', role: 'user', data: '셋째 턴' },
        ],
      },
    ],
  });

  let clock = 100_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-tailtestkey999');

  const staticCard = `## World Rules\n${'Static detailed lore card text.\n'.repeat(180)}`;
  const buildMsgs = (hp, completed, activeText, memLines) => [
    { role: 'system', content: `${'Policy line.\n'.repeat(20)}<Status>\nHP: ${hp}\n</Status>` },
    { role: 'system', content: '[Start a new chat]' },
    ...completed,
    { role: 'user', content: '[Depth-1 Note] Keep prose vivid.' },
    { role: 'user', content: activeText },
    { role: 'user', content: staticCard },
    { role: 'user', content: `<memory>\n${memLines.join('\n\n')}\n</memory>` },
    { role: 'user', content: '[End] Reply now.' },
  ];

  // Turn 0 baseline
  const out0 = await ctrl.handleBeforeRequest(
    buildMsgs(100, [], '첫 턴', ['Episode 1: Arrived at the ancient gate. '.repeat(8)]),
    'model'
  );
  assert.equal(jevHttpCalls, 0);

  // Turn 1: Call #1 (tail layout) + Call #2 (preChat diff) = 2 calls
  clock += 5000;
  const out1 = await ctrl.handleBeforeRequest(
    buildMsgs(
      90,
      [
        { role: 'user', content: '첫 턴' },
        { role: 'assistant', content: '첫 응답' },
      ],
      '둘째 턴',
      [
        'Episode 1: Arrived at the ancient gate. '.repeat(8),
        'Episode 2: Entered the crystal hall. '.repeat(8),
      ]
    ),
    'model'
  );
  assert.equal(jevHttpCalls, 2);
  assert.deepEqual(out1.slice(0, 2), out0.slice(0, 2));
  assert.equal(out1.some((m, i) => i >= 2 && m.role === 'system'), false);
  assert.equal(out1.filter((m) => m.content === staticCard).length, 1);
  assert.ok(out1.some((m) => m.role === 'user' && m.content.includes('Episode 2')));
  assert.ok(!out1.slice(-3).some((m) => m.content.includes('World Rules')));

  const summary = await ctrl.getCurrentScopeSummary();
  assert.equal(summary.hoistedTailSlots, 1);
  assert.equal(summary.frozenMemorySlots, 1);

  // Turn 2: Reuses tailPlan (0 Call #1 calls!) + Call #2 diffs preChat & new Episode 3 = 1 call
  clock += 5000;
  const out2 = await ctrl.handleBeforeRequest(
    buildMsgs(
      80,
      [
        { role: 'user', content: '첫 턴' },
        { role: 'assistant', content: '첫 응답' },
        { role: 'user', content: '둘째 턴' },
        { role: 'assistant', content: '둘째 응답' },
      ],
      '셋째 턴',
      [
        'Episode 1: Arrived at the ancient gate. '.repeat(8),
        'Episode 2: Entered the crystal hall. '.repeat(8),
        'Episode 3: Discovered the hidden vault key. '.repeat(6),
      ]
    ),
    'model'
  );
  assert.equal(jevHttpCalls, 3);
  const lastDelta = out2.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(lastDelta && lastDelta.content.includes('Episode 3'));
  assert.ok(lastDelta.content.includes('HP: 80'));
});

test('v0.7.4-P1 (S2): controller forwards remaining maxCalls after Call #1 layout call, blocking HTTP 422 split retry', async () => {
  const calls = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.state?.slots) {
      calls.push('layout');
      const answers = {};
      for (const [i, s] of body.state.slots.entries()) {
        answers[`s${i}_action`] = {
          type: 'choice',
          choice: s.isStaticAcrossTurns ? 'hoist_static_to_prefix' : 'freeze_base_and_diff',
          confidence: 0.94,
        };
        answers[`s${i}_role`] = { type: 'choice', choice: 'system', confidence: 0.92 };
        answers[`s${i}_recency`] = { type: 'noul', noul: 0.15 };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            id: `gen-layout-${calls.length}`,
            model: 'typesafe/jev-1.14-20261201',
            answers,
            usage: { input_tokens: 100, output_tokens: 4, cost: 0.001 },
          });
        },
      };
    }
    calls.push(`diff:${body.state.hunks.length}`);
    return {
      ok: false,
      status: 422,
      async text() {
        return JSON.stringify({ error: { message: 'Validation rejected' } });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  api.getCharacter = async () => ({
    chaId: 'char-cap-fwd',
    name: 'Aria',
    chats: [
      {
        id: 'chat-cap-fwd',
        message: [
          { chatId: 'm1', role: 'user', data: '첫 턴' },
          { chatId: 'm2', role: 'char', data: '첫 응답' },
          { chatId: 'm3', role: 'user', data: '둘째 턴' },
        ],
      },
    ],
  });

  let clock = 200_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-capforward999');
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    autoUploadLogs: false,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    maxJevCallsPerTurn: 3,
    maxChangeRatio: 0.9,
    maxDeltaTokens: 50000,
  });

  const makeMsgs = (turn) => [
    { role: 'system', content: 'Static policy for this story. '.repeat(760) },
    ...Array.from({ length: 7 }, (_, i) => ({
      role: 'system',
      content: `Dynamic card ${i} header\nValue: day ${turn}-${i}\nShared footer line`,
    })),
    { role: 'system', content: '[Start a new chat]' },
    ...(turn
      ? [
          { role: 'user', content: '첫 턴' },
          { role: 'assistant', content: '첫 응답' },
        ]
      : []),
    { role: 'user', content: '[Depth-1 Note] Keep prose vivid.' },
    { role: 'user', content: turn ? '둘째 턴' : '첫 턴' },
    { role: 'user', content: `## World Rules\n${'Static detailed lore card text.\n'.repeat(180)}` },
    {
      role: 'user',
      content: `<memory>\n${'Episode 1: Arrived at the ancient gate. '.repeat(8)}${turn ? 'Episode 2: Entered the crystal hall. '.repeat(8) : ''}\n</memory>`,
    },
    { role: 'user', content: '[End] Reply now.' },
  ];

  await ctrl.handleBeforeRequest(makeMsgs(0), 'model');
  assert.equal(calls.length, 0);

  clock += 5000;
  const raw1 = makeMsgs(1);
  const out1 = await ctrl.handleBeforeRequest(raw1, 'model');
  assert.deepEqual(calls, ['layout', 'diff:7']);
  assert.deepEqual(out1, raw1);

  const reqLog = (await ctrl.getLogs()).find((e) => e.event === 'request.fail_open');
  assert.ok(reqLog);
  assert.deepEqual(
    reqLog.details.jev.stages.map((s) => s.stage),
    ['tail_layout', 'diff_decisions']
  );
  assert.equal(reqLog.details.jev.stages[1].httpStatus, 422);
  assert.equal(reqLog.details.jev.stages[1].calls, 1);
  assert.equal(reqLog.details.jev.stages[1].splitRetried, undefined);
  ctrl.disposeTelemetry();
});

test('Built dist/jevcache.js bundle has valid RisuAI v3 headers and initializes cleanly in sandbox', async () => {
  const bundlePath = resolve(rootDir, 'dist/jevcache.js');
  const code = await readFile(bundlePath, 'utf8');

  // Verify RisuAI API v3 headers sit in the first 512 bytes
  const head = code.slice(0, 512);
  assert.match(head, /^\/\/@name jevcache$/m);
  assert.match(head, /^\/\/@api 3\.0$/m);
  assert.match(head, /^\/\/@version \d+\.\d+\.\d+$/m);
  assert.match(head, /^\/\/@update-url https:\/\/raw\.githubusercontent\.com\/magarindev-ctrl\/Jevcache\/main\/dist\/jevcache\.js$/m);

  // Execute bundle inside an isolated VM with mock Risuai global
  const api = createMockRisuApi();
  const sandbox = {
    Risuai: api,
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    AbortController,
    URL,
    Promise,
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(code, sandbox, { filename: 'dist/jevcache.js' });
  // Allow async initJevcachePlugin microtasks to settle
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(api._debug.replacers.get('beforeRequest')?.size, 1);
  assert.equal(api._debug.settingsHooks.length, 1);
  assert.equal(api._debug.buttons.length, 2);
  assert.equal(api._debug.unloadHooks.length, 1);

  // Verify unload cleanly removes the beforeRequest replacer
  await api._debug.unloadHooks[0]();
  assert.equal(api._debug.replacers.get('beforeRequest')?.size, 0);
});

test('initJevcachePlugin rebinds beforeRequest behind slower sibling plugins with zero duplicate hooks', async () => {
  const api = createMockRisuApi();
  const siblingFormatter = async (msgs) => msgs;

  const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 30 });
  // Simulate a slower sibling plugin registering its beforeRequest hook after Jevcache boots
  await api.addRisuReplacer('beforeRequest', siblingFormatter);

  const beforeOrder = [...api._debug.replacers.get('beforeRequest')];
  assert.equal(beforeOrder.length, 2);
  assert.equal(beforeOrder[0], ctrl.handleBeforeRequest);
  assert.equal(beforeOrder[1], siblingFormatter);

  // Wait for deferred tail rebind to settle
  await new Promise((r) => setTimeout(r, 70));

  const afterOrder = [...api._debug.replacers.get('beforeRequest')];
  assert.equal(afterOrder.length, 2, 'must not create duplicate beforeRequest entries');
  assert.equal(afterOrder[0], siblingFormatter, 'sibling plugin must now run BEFORE Jevcache');
  assert.equal(afterOrder[1], ctrl.handleBeforeRequest, 'Jevcache must run LAST');

  // Verify hookOrder is recorded in request diagnostics
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: 'Base system prompt\n'.repeat(10) },
      { role: 'user', memo: 'm1', removable: true, content: '안녕' },
    ],
    'model'
  );
  const logs = await ctrl.getLogs();
  assert.equal(logs[0].details.diag.hookOrder, 'tail_rebound_1');

  // Clean unload removes only Jevcache and leaves sibling intact
  await api._debug.unloadHooks[0]();
  const finalOrder = [...api._debug.replacers.get('beforeRequest')];
  assert.deepEqual(finalOrder, [siblingFormatter]);
});

test('v0.3.11: End-to-end controller supports TypeSafe Direct API with isolated dual-provider local keys and live provider switching', async () => {
  const seenUrls = [];
  const seenAuth = [];
  const seenModels = [];

  const mockFetch = async (url, opts) => {
    seenUrls.push(url);
    seenAuth.push(opts.headers.Authorization);
    const body = JSON.parse(opts.body);
    seenModels.push(body.model);

    if (body.questions?.ready) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'jev-1.14.0',
            answers: { ready: { type: 'noul', noul: 0.98 } },
            usage: { input_tokens: 180, output_tokens: 10 },
          });
        },
      };
    }

    const answers = {};
    for (let i = 0; i < (body.state.hunks || []).length; i++) {
      answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      answers[`h${i}_boundary`] = { type: 'choice', choice: 'L0_line', confidence: 0.92 };
      answers[`h${i}_source`] = { type: 'choice', choice: 'status_tracker', confidence: 0.94 };
      answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.15 };
      answers[`h${i}_priority`] = { type: 'score', score: 1.8 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'jev-1.14.0',
          answers,
          usage: { input_tokens: 650, output_tokens: 24 },
        });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  let clock = 500_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });

  // Store BOTH OpenRouter and TypeSafe keys independently in device-local storage
  await ctrl.saveApiKey('sk-or-v1-openrouter-key-11111111', 'openrouter');
  await ctrl.saveApiKey('sk-ts-direct-key-22222222222222', 'typesafe');
  assert.equal(await ctrl.getApiKey('openrouter'), 'sk-or-v1-openrouter-key-11111111');
  assert.equal(await ctrl.getApiKey('typesafe'), 'sk-ts-direct-key-22222222222222');

  // Neither key may ever touch synced pluginStorage!
  const syncedDump = JSON.stringify([...api._debug.pluginStore.entries()]);
  assert.equal(syncedDump.includes('openrouter-key-11111111'), false);
  assert.equal(syncedDump.includes('direct-key-22222222222222'), false);

  // Live connection test against TypeSafe BEFORE saving apiProvider setting
  const testRes = await ctrl.testConnection('', { apiProvider: 'typesafe' });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.resolvedModel, 'jev-1.14.0');
  assert.equal(seenUrls[0], 'https://api.typesafe.ai/v1/systemone');
  assert.equal(seenAuth[0], 'Bearer sk-ts-direct-key-22222222222222');
  assert.equal(seenModels[0], 'jev-latest');

  // Switch active provider to TypeSafe Direct API and run 2 turns
  await ctrl.saveSettings({ ...(await ctrl.getSettings()), apiProvider: 'typesafe' });

  const baseSys = 'System rules.\n'.repeat(18);
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${baseSys}HP: 100/100` },
      { role: 'user', memo: 'm1', removable: true, content: '첫 턴' },
    ],
    'model'
  );

  clock += 4000;
  const out1 = await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${baseSys}HP: 65/100` },
      { role: 'user', memo: 'm1', removable: true, content: '첫 턴' },
      { role: 'assistant', memo: 'm2', removable: true, content: '첫 응답' },
      { role: 'user', memo: 'm3', removable: true, content: '둘째 턴' },
    ],
    'model'
  );

  assert.equal(seenUrls.length, 2);
  assert.equal(seenUrls[1], 'https://api.typesafe.ai/v1/systemone');
  assert.equal(seenAuth[1], 'Bearer sk-ts-direct-key-22222222222222');
  assert.equal(seenModels[1], 'jev-latest');
  assert.equal(out1[0].content, `${baseSys}HP: 100/100`, 'Prefix must stay frozen');
  assert.ok(out1.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 65/100')));

  const logs = await ctrl.getLogs();
  assert.equal(logs[0].event, 'request.relocated');
  assert.equal(logs[0].details.jev.provider, 'typesafe');
  assert.equal(logs[0].details.jev.model, 'jev-1.14.0');
});

test('v0.3.12: End-to-end controller supports keyless local Ollama Clef pipeline, 3-provider key isolation, and custom config fail-open', async () => {
  const seenCalls = [];

  const mockFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seenCalls.push({ url, headers: opts.headers, body });

    if (body.questions?.ready) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: body.model,
            answers: { ready: { type: 'noul', noul: 0.99 } },
            usage: { input_tokens: 120, output_tokens: 8 },
          });
        },
      };
    }

    const answers = {};
    for (let i = 0; i < (body.state.hunks || []).length; i++) {
      answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.94 };
      answers[`h${i}_boundary`] = { type: 'choice', choice: 'L0_line', confidence: 0.91 };
      answers[`h${i}_source`] = { type: 'choice', choice: 'status_tracker', confidence: 0.93 };
      answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.12 };
      answers[`h${i}_priority`] = { type: 'score', score: 1.7 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: body.model,
          answers,
          usage: { input_tokens: 480, output_tokens: 18 },
        });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  let clock = 700_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });

  // Verify 3-provider device-local key isolation (never synced to pluginStore)
  await ctrl.saveApiKey('sk-or-v1-or-secret-11111111', 'openrouter');
  await ctrl.saveApiKey('sk-ts-direct-secret-22222222', 'typesafe');
  await ctrl.saveApiKey('ollama-cloud-secret-33333333', 'custom');
  assert.equal(await ctrl.getApiKey('openrouter'), 'sk-or-v1-or-secret-11111111');
  assert.equal(await ctrl.getApiKey('typesafe'), 'sk-ts-direct-secret-22222222');
  assert.equal(await ctrl.getApiKey('custom'), 'ollama-cloud-secret-33333333');

  const syncedDump = JSON.stringify([...api._debug.pluginStore.entries()]);
  assert.equal(syncedDump.includes('33333333'), false, 'Custom API key must never enter synced pluginStore');

  // Test keyless local Ollama Clef even while a custom key is stored (explicit '' override)
  const localTestRes = await ctrl.testConnection('', {
    apiProvider: 'custom',
    customApiUrl: 'http://localhost:11434',
    customModel: 'clef-flash',
  });
  assert.equal(localTestRes.ok, true);
  assert.equal(localTestRes.resolvedModel, 'clef-flash');
  assert.equal(localTestRes.usage.costUsd, 0);
  assert.equal(seenCalls[0].url, 'http://localhost:11434/v1/systemone');
  assert.equal(seenCalls[0].headers.Authorization, undefined, 'Local keyless Ollama must not send Authorization');
  assert.equal(seenCalls[0].body.model, 'clef-flash');

  // Clear custom key and switch active provider to local Ollama clef-flash
  await ctrl.saveApiKey('', 'custom');
  await ctrl.saveSettings({
    ...(await ctrl.getSettings()),
    apiProvider: 'custom',
    customApiUrl: 'http://localhost:11434',
    customModel: 'clef-flash',
  });

  const baseSys = 'World bible rules.\n'.repeat(18);
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${baseSys}HP: 100/100` },
      { role: 'user', memo: 'm1', removable: true, content: '첫 턴' },
    ],
    'model'
  );

  clock += 4000;
  const out1 = await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${baseSys}HP: 55/100` },
      { role: 'user', memo: 'm1', removable: true, content: '첫 턴' },
      { role: 'assistant', memo: 'm2', removable: true, content: '첫 응답' },
      { role: 'user', memo: 'm3', removable: true, content: '둘째 턴' },
    ],
    'model'
  );

  assert.equal(seenCalls.length, 2);
  assert.equal(seenCalls[1].url, 'http://localhost:11434/v1/systemone');
  assert.equal(seenCalls[1].headers.Authorization, undefined);
  assert.equal(seenCalls[1].body.model, 'clef-flash');
  assert.equal(out1[0].content, `${baseSys}HP: 100/100`, 'Prefix must stay frozen on keyless Ollama Clef');
  assert.ok(out1.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 55/100')));

  const logsAfterReloc = await ctrl.getLogs();
  assert.equal(logsAfterReloc[0].event, 'request.relocated');
  assert.equal(logsAfterReloc[0].details.jev.provider, 'custom');
  assert.equal(logsAfterReloc[0].details.jev.model, 'clef-flash');
  assert.equal(logsAfterReloc[0].details.jev.costUsd, 0);

  // Incomplete custom config (missing model) must fail-open cleanly with missing_custom_config
  await ctrl.saveSettings({
    ...(await ctrl.getSettings()),
    apiProvider: 'custom',
    customApiUrl: 'http://localhost:11434',
    customModel: '',
  });
  clock += 4000;
  const rawTurn2 = [
    { role: 'system', content: `${baseSys}HP: 30/100` },
    { role: 'user', memo: 'm1', removable: true, content: '첫 턴' },
    { role: 'assistant', memo: 'm2', removable: true, content: '첫 응답' },
    { role: 'user', memo: 'm3', removable: true, content: '둘째 턴' },
    { role: 'assistant', memo: 'm4', removable: true, content: '둘째 응답' },
    { role: 'user', memo: 'm5', removable: true, content: '셋째 턴' },
  ];
  const out2 = await ctrl.handleBeforeRequest(rawTurn2, 'model');
  assert.equal(out2[0].content, `${baseSys}HP: 30/100`, 'Missing custom model must fail-open');
  const logsAfterFailOpen = await ctrl.getLogs();
  assert.equal(logsAfterFailOpen[0].event, 'request.fail_open');
  assert.equal(logsAfterFailOpen[0].details.reason, 'missing_custom_config');
});

test('v0.7.5-P1: controller shares 401 cooldown across rooms with original deadline, skips auto-upload on low-prefix auth_error/missing_custom_config, and recovers across reloads per credential', async () => {
  let clock = 10_000;
  let activeRoom = { charId: 'char-a', chatId: 'chat-a' };
  let jevMode = '401';
  let jevCalls = 0;
  let uploadCalls = 0;
  const baseSys = 'Static world lore. '.repeat(250);
  const altSys = 'Rewritten distant setting rules. '.repeat(140);
  const heavyPost = 'Dynamic memory card. '.repeat(450);
  const flushUploads = () => new Promise((r) => setTimeout(r, 20));

  const api = createMockRisuApi({
    nativeFetch: async (url, opts) => {
      if (String(url).includes('jevcache-log-worker')) {
        uploadCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      jevCalls += 1;
      const body = JSON.parse(opts.body);
      if (body.state?.ping) {
        if (jevMode === '401') {
          return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status: 401 });
        }
        return Response.json({
          id: `ping-${jevCalls}`,
          model: 'typesafe/jev-test',
          answers: { ready: { type: 'noul', noul: 0.99 } },
          usage: { input_tokens: 10, output_tokens: 0, cost: 0.0001 },
        });
      }
      if (jevMode === '401') {
        return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status: 401 });
      }
      if (Array.isArray(body.state?.slots)) {
        const answers = {};
        for (let i = 0; i < body.state.slots.length; i++) {
          answers[`s${i}_action`] = { type: 'choice', choice: 'keep_at_tail', confidence: 0.9 };
          answers[`s${i}_update`] = { type: 'choice', choice: 'replace_state', confidence: 0.9 };
          answers[`s${i}_recency`] = { type: 'noul', noul: 0.8 };
        }
        return Response.json({
          id: `tl-${jevCalls}`,
          model: 'typesafe/jev-test',
          answers,
          usage: { input_tokens: 50, output_tokens: 0, cost: 0.0005 },
        });
      }
      const answers = {};
      for (const h of body.state?.hunks || []) {
        answers[`${h.id}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.92 };
        answers[`${h.id}_boundary`] = { type: 'choice', choice: 'L0_line', confidence: 0.9 };
        answers[`${h.id}_source`] = { type: 'choice', choice: 'status_tracker', confidence: 0.9 };
        answers[`${h.id}_contra`] = { type: 'noul', noul: 0.1 };
      }
      return Response.json({
        id: `df-${jevCalls}`,
        model: 'typesafe/jev-test',
        answers,
        usage: { input_tokens: 100, output_tokens: 0, cost: 0.001 },
      });
    },
  });

  api.getCharacter = async () => ({
    chaId: activeRoom.charId,
    name: activeRoom.charId,
    chats: [{ id: activeRoom.chatId, message: [] }],
  });

  const makeCtrl = () => createJevcacheController(api, { nowFn: () => clock });
  let ctrl = makeCtrl();
  await ctrl.saveSettings({
    ...(await ctrl.getSettings()),
    autoUploadLogs: true,
    serverCacheTelemetry: false,
    debugLogging: true,
    tailOptimizationEnabled: true,
    preChatSystemPromotion: 'smart',
  });
  await ctrl.saveApiKey('sk-or-v1-bad-key');

  // Room A Turn 1 (t = 20_000): heavy post triggers Call #1 -> 401 (deadline = 320_000)
  clock = 20_000;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 100` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'system', content: heavyPost },
  ], 'model');
  assert.equal(jevCalls, 1, 'Room A baseline hits 401 once');
  await flushUploads();
  assert.equal(uploadCalls, 0);

  // Room B (t = 50_000): inherits Room A's exact deadline (320_000) and skips low-prefix auto-upload on auth_error
  activeRoom = { charId: 'char-b', chatId: 'chat-b' };
  const callsAfterA = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 100` },
    { role: 'user', memo: 'b1', content: '방B 시작' },
    { role: 'system', content: heavyPost },
  ], 'model');
  clock = 60_000;
  const outB2 = await ctrl.handleBeforeRequest([
    { role: 'system', content: `${altSys}\nHP: 50` },
    { role: 'user', memo: 'b1', content: '방B 시작' },
    { role: 'assistant', memo: 'b2', content: '응답' },
    { role: 'user', memo: 'b3', content: '다음' },
    { role: 'system', content: `${heavyPost} v2` },
  ], 'model');
  assert.equal(jevCalls, callsAfterA, 'Room B must make 0 JEV calls during controller cooldown');
  assert.equal(outB2[0].content, `${altSys}\nHP: 50`);
  const logsB = await ctrl.getLogs();
  assert.equal(logsB[0].event, 'request.fail_open');
  assert.equal(logsB[0].details.reason, 'auth_error');
  assert.equal(logsB[0].details.diag.authCooldown, true);
  assert.ok(logsB[0].details.diag.prefix.prefixCharPct < 80, 'Fixture must produce genuinely low prefix for auth_error');
  await flushUploads();
  assert.equal(uploadCalls, 0, 'low-prefix auth_error must NOT trigger auto-upload');

  // At t = 319_999 (1ms before Room A's original deadline), Room B is STILL suppressed
  clock = 319_999;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${altSys}\nHP: 40` },
    { role: 'user', memo: 'b1', content: '방B 시작' },
    { role: 'assistant', memo: 'b2', content: '응답' },
    { role: 'user', memo: 'b3', content: '다음' },
    { role: 'assistant', memo: 'b4', content: '응답2' },
    { role: 'user', memo: 'b5', content: '다음2' },
    { role: 'system', content: `${heavyPost} v2` },
  ], 'model');
  assert.equal(jevCalls, callsAfterA, 'Room B must stay suppressed through t = 319_999');

  // At t = 320_000 (Room A's exact deadline), Room B probes once
  clock = 320_000;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${altSys}\nHP: 30` },
    { role: 'user', memo: 'b1', content: '방B 시작' },
    { role: 'assistant', memo: 'b2', content: '응답' },
    { role: 'user', memo: 'b3', content: '다음' },
    { role: 'assistant', memo: 'b4', content: '응답2' },
    { role: 'user', memo: 'b5', content: '다음2' },
    { role: 'assistant', memo: 'b6', content: '응답3' },
    { role: 'user', memo: 'b7', content: '다음3' },
    { role: 'system', content: `${heavyPost} v2` },
  ], 'model');
  assert.equal(jevCalls, callsAfterA + 1, 'Room B must probe at Room A original deadline t = 320_000');

  // Fast-path turn in Room C without hunks preserves prefix with 0 calls during cooldown
  activeRoom = { charId: 'char-c', chatId: 'chat-c' };
  const callsAfterProbe = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: baseSys },
    { role: 'user', memo: 'c1', content: '안녕' },
  ], 'model');
  const outC2 = await ctrl.handleBeforeRequest([
    { role: 'system', content: baseSys },
    { role: 'user', memo: 'c1', content: '안녕' },
    { role: 'assistant', memo: 'c2', content: '반가워' },
    { role: 'user', memo: 'c3', content: '계속' },
  ], 'model');
  assert.equal(jevCalls, callsAfterProbe);
  assert.ok(outC2.some((m) => m.content === '계속'));
  assert.equal((await ctrl.getLogs())[0].event, 'request.fast_path');

  // m2: saving the IDENTICAL key immediately clears cooldown
  jevMode = 'ok';
  await ctrl.saveApiKey('sk-or-v1-bad-key');
  activeRoom = { charId: 'char-b', chatId: 'chat-b' };
  const callsBeforeSameKey = jevCalls;
  const outB3 = await ctrl.handleBeforeRequest([
    { role: 'system', content: `${altSys}\nHP: 20` },
    { role: 'user', memo: 'b1', content: '방B 시작' },
    { role: 'assistant', memo: 'b2', content: '응답' },
    { role: 'user', memo: 'b3', content: '다음' },
    { role: 'system', content: `${heavyPost} v3` },
  ], 'model');
  assert.ok(jevCalls > callsBeforeSameKey, 'Saving identical key must immediately clear cooldown');
  assert.equal(outB3[0].content, `${altSys}\nHP: 20`);

  // M4 (1): Room A 401 -> testConnection() ok -> reload -> Room A recovers immediately
  activeRoom = { charId: 'char-a', chatId: 'chat-a' };
  clock = 400_000;
  jevMode = '401';
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 90` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'system', content: heavyPost },
  ], 'model');
  jevMode = 'ok';
  assert.equal((await ctrl.testConnection()).ok, true);
  ctrl = makeCtrl(); // reload
  clock = 401_000;
  const callsM41 = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 80` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'system', content: heavyPost },
  ], 'model');
  assert.ok(jevCalls > callsM41, 'M4(1): verified testConnection must survive reload');

  // M4 (2): Room A 401 at t = 500_000 -> reload -> testConnection() ok at SAME frozen t = 500_000 -> recovers immediately
  clock = 500_000;
  jevMode = '401';
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 70` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'assistant', memo: 'a6', content: '응3' },
    { role: 'user', memo: 'a7', content: '다음3' },
    { role: 'system', content: heavyPost },
  ], 'model');
  ctrl = makeCtrl(); // reload at same frozen timestamp
  jevMode = 'ok';
  assert.equal((await ctrl.testConnection()).ok, true);
  const callsM42 = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 60` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'assistant', memo: 'a6', content: '응3' },
    { role: 'user', memo: 'a7', content: '다음3' },
    { role: 'assistant', memo: 'a8', content: '응4' },
    { role: 'user', memo: 'a9', content: '다음4' },
    { role: 'system', content: heavyPost },
  ], 'model');
  assert.ok(jevCalls > callsM42, 'M4(2): same-timestamp post-reload testConnection must clear cooldown');

  // M4 (3): Room A 401 -> reload -> Room D is blocked during cooldown, then succeeds (stale Room A snapshot still has future authFailCooldownUntil) -> Room A recovers immediately
  clock = 600_000;
  jevMode = '401';
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 50` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'assistant', memo: 'a6', content: '응3' },
    { role: 'user', memo: 'a7', content: '다음3' },
    { role: 'assistant', memo: 'a8', content: '응4' },
    { role: 'user', memo: 'a9', content: '다음4' },
    { role: 'assistant', memo: 'a10', content: '응5' },
    { role: 'user', memo: 'a11', content: '다음5' },
    { role: 'system', content: heavyPost },
  ], 'model');
  ctrl = makeCtrl(); // reload
  jevMode = 'ok';
  activeRoom = { charId: 'char-d', chatId: 'chat-d' };
  const callsDBlocked = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 100` },
    { role: 'user', memo: 'd1', content: '방D 시작' },
    { role: 'system', content: heavyPost },
  ], 'model');
  assert.equal(jevCalls, callsDBlocked, 'M4(3a): persisted cooldown must still suppress Room D immediately after reload');

  // Clear only the device-local cooldown cache so Room D runs while Room A's scope snapshot still carries authFailCooldownUntil: 900_000
  api._debug.localStore.delete('jevcache:local:auth-cooldown');
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 95` },
    { role: 'user', memo: 'd1', content: '방D 시작' },
    { role: 'assistant', memo: 'd2', content: '응답' },
    { role: 'user', memo: 'd3', content: '다음' },
    { role: 'system', content: heavyPost },
  ], 'model'); // Room D succeeds JEV stage with same key -> marks credHash verified!
  assert.ok(jevCalls > callsDBlocked, 'M4(3b): Room D executes JEV call once local cooldown clears');
  activeRoom = { charId: 'char-a', chatId: 'chat-a' };
  const callsM43 = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 40` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'assistant', memo: 'a6', content: '응3' },
    { role: 'user', memo: 'a7', content: '다음3' },
    { role: 'assistant', memo: 'a8', content: '응4' },
    { role: 'user', memo: 'a9', content: '다음4' },
    { role: 'assistant', memo: 'a10', content: '응5' },
    { role: 'user', memo: 'a11', content: '다음5' },
    { role: 'assistant', memo: 'a12', content: '응6' },
    { role: 'user', memo: 'a13', content: '다음6' },
    { role: 'system', content: heavyPost },
  ], 'model');
  assert.ok(jevCalls > callsM43, 'M4(3): Room D success on same key must unblock Room A even when Room A snapshot still has future authFailCooldownUntil');

  // M4 (4): Room A 401 for key A -> testConnection(other draft key) succeeds -> Room A stays in cooldown!
  clock = 700_000;
  jevMode = '401';
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 30` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'assistant', memo: 'a6', content: '응3' },
    { role: 'user', memo: 'a7', content: '다음3' },
    { role: 'assistant', memo: 'a8', content: '응4' },
    { role: 'user', memo: 'a9', content: '다음4' },
    { role: 'assistant', memo: 'a10', content: '응5' },
    { role: 'user', memo: 'a11', content: '다음5' },
    { role: 'assistant', memo: 'a12', content: '응6' },
    { role: 'user', memo: 'a13', content: '다음6' },
    { role: 'assistant', memo: 'a14', content: '응7' },
    { role: 'user', memo: 'a15', content: '다음7' },
    { role: 'system', content: heavyPost },
  ], 'model');
  jevMode = 'ok';
  assert.equal((await ctrl.testConnection('sk-or-v1-other-draft')).ok, true);
  clock = 710_000;
  const callsM44 = jevCalls;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${baseSys}\nHP: 20` },
    { role: 'user', memo: 'a1', content: '시작' },
    { role: 'assistant', memo: 'a2', content: '응' },
    { role: 'user', memo: 'a3', content: '다음' },
    { role: 'assistant', memo: 'a4', content: '응2' },
    { role: 'user', memo: 'a5', content: '다음2' },
    { role: 'assistant', memo: 'a6', content: '응3' },
    { role: 'user', memo: 'a7', content: '다음3' },
    { role: 'assistant', memo: 'a8', content: '응4' },
    { role: 'user', memo: 'a9', content: '다음4' },
    { role: 'assistant', memo: 'a10', content: '응5' },
    { role: 'user', memo: 'a11', content: '다음5' },
    { role: 'assistant', memo: 'a12', content: '응6' },
    { role: 'user', memo: 'a13', content: '다음6' },
    { role: 'assistant', memo: 'a14', content: '응7' },
    { role: 'user', memo: 'a15', content: '다음7' },
    { role: 'assistant', memo: 'a16', content: '응8' },
    { role: 'user', memo: 'a17', content: '다음8' },
    { role: 'system', content: heavyPost },
  ], 'model');
  assert.equal(jevCalls, callsM44, 'M4(4): unrelated draft key test must NOT clear active key cooldown');

  // m1: genuinely low-prefix missing_custom_config must NOT trigger auto-upload
  await flushUploads();
  const uploadsBeforeCustom = uploadCalls;
  await ctrl.saveSettings({
    ...(await ctrl.getSettings()),
    apiProvider: 'custom',
    customApiUrl: 'http://localhost:11434',
    customModel: '',
  });
  clock = 800_000;
  await ctrl.handleBeforeRequest([
    { role: 'system', content: `${altSys}\nHP: 5` },
    { role: 'user', memo: 'a1', content: '시작' },
  ], 'model');
  const logsCustom = await ctrl.getLogs();
  assert.equal(logsCustom[0].event, 'request.fail_open');
  assert.equal(logsCustom[0].details.reason, 'missing_custom_config');
  assert.ok(
    logsCustom[0].details.diag.prefix.prefixCharPct < 80,
    `Fixture must produce genuinely low prefix for missing_custom_config, got ${logsCustom[0].details.diag.prefix.prefixCharPct}`
  );
  await flushUploads();
  assert.equal(uploadCalls, uploadsBeforeCustom, 'low-prefix missing_custom_config must NOT trigger auto-upload');
});

test('C5: blueprintReuseHits does not increment when blueprint reuse still runs a tail_refinement Jev call', async () => {
  let jevHttpCalls = 0;
  let refinementCalls = 0;
  const mockFetch = async (_url, opts) => {
    jevHttpCalls += 1;
    const payload = JSON.parse(opts.body);
    const questionKeys = Object.keys(payload.questions || {});
    const isRefinement = questionKeys.some((k) => k.endsWith('_refine'));
    if (isRefinement) {
      refinementCalls += 1;
      const answers = {};
      for (const k of questionKeys) {
        if (k.endsWith('_refine')) {
          answers[k] = { type: 'choice', choice: 'keep_selected', confidence: 0.9 };
        }
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            id: `gen-ref-${jevHttpCalls}`,
            model: 'typesafe/jev-1.14-20261201',
            answers,
            usage: { input_tokens: 400, output_tokens: 20, cost: 0.00001 },
          });
        },
      };
    }

    const answers = {};
    for (const k of questionKeys) {
      if (k.endsWith('_action')) answers[k] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.96 };
      else if (k.endsWith('_boundary')) answers[k] = { type: 'choice', choice: 'L2_section', confidence: 0.93 };
      else if (k.endsWith('_source')) answers[k] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (k.endsWith('_contradiction')) answers[k] = { type: 'noul', noul: 0.1 };
      else if (k.endsWith('_priority')) answers[k] = { type: 'score', score: 1.8 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          id: `gen-dec-c5-${jevHttpCalls}`,
          model: 'typesafe/jev-1.14-20261201',
          answers,
          usage: { input_tokens: 700, output_tokens: 40, cost: 0.0000294 },
        });
      },
    };
  };

  const api = createMockRisuApi({ nativeFetch: mockFetch });
  api.getCharacter = async () => ({
    chaId: 'char-c5',
    name: 'C5Bot',
    chats: [
      {
        id: 'chat-c5',
        message: [
          { chatId: 'u1', role: 'user', data: '1' },
          { chatId: 'a1', role: 'char', data: '1r' },
          { chatId: 'u2', role: 'user', data: '2' },
          { chatId: 'a2', role: 'char', data: '2r' },
          { chatId: 'u3', role: 'user', data: '3' },
          { chatId: 'a3', role: 'char', data: '3r' },
          { chatId: 'u4', role: 'user', data: '4' },
        ],
      },
    ],
  });

  let clock = 10_000;
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-c5testsecret999');
  const curSettings = await ctrl.getSettings();
  await ctrl.saveSettings({
    ...curSettings,
    adaptiveTailRefinement: true,
    maxDeltaTokens: 1500,
    debugLogging: true,
  });

  const sysBase = 'You are C5Bot. Keep story coherent across turns.\n'.repeat(20);
  const tracker = (hp, q) =>
    `<Status>\nHP: ${hp}\n${'Status detail line '.repeat(25)}\n</Status>\n<Quest>\nStep: ${q}\n${'Quest detail line '.repeat(25)}\n</Quest>`;

  const turn1 = [
    { role: 'system', content: `${sysBase}${tracker(100, 1)}` },
    { role: 'user', memo: 'u1', content: '1' },
  ];
  await ctrl.handleBeforeRequest(turn1, 'model');

  clock += 5000;
  const turn2 = [
    { role: 'system', content: `${sysBase}${tracker(90, 2)}` },
    { role: 'user', memo: 'u1', content: '1' },
    { role: 'assistant', memo: 'a1', content: '1r' },
    { role: 'user', memo: 'u2', content: '2' },
  ];
  await ctrl.handleBeforeRequest(turn2, 'model');

  clock += 5000;
  const turn3 = [
    { role: 'system', content: `${sysBase}${tracker(80, 3)}` },
    ...turn2.slice(1),
    { role: 'assistant', memo: 'a2', content: '2r' },
    { role: 'user', memo: 'u3', content: '3' },
  ];
  await ctrl.handleBeforeRequest(turn3, 'model');

  const refBefore = refinementCalls;
  const statsBefore = await ctrl.getStats();
  clock += 5000;
  const turn4 = [
    { role: 'system', content: `${sysBase}${tracker(70, 4)}` },
    ...turn3.slice(1),
    { role: 'assistant', memo: 'a3', content: '3r' },
    { role: 'user', memo: 'u4', content: '4' },
  ];
  await ctrl.handleBeforeRequest(turn4, 'model');

  const logs = await ctrl.getLogs();
  const lastLog = logs.find((l) => l.event === 'request.relocated');
  assert.ok(lastLog?.details?.summary?.blueprintReusedCount > 0, 'turn 4 should reuse learned blueprint slots');
  assert.equal(lastLog?.details?.summary?.jevEvaluatedCount, 0, 'turn 4 should skip diff evaluation');
  assert.ok(refinementCalls > refBefore, 'turn 4 should trigger tail_refinement');
  const statsAfter = await ctrl.getStats();
  assert.equal(
    statsAfter.blueprintReuseHits,
    statsBefore.blueprintReuseHits,
    'blueprintReuseHits must NOT increment when tail_refinement made a Jev call'
  );
});


