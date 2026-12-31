import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SETTINGS, STORAGE_KEYS, VERSION } from '../src/config.js';
import { createJevcacheController, initJevcachePlugin } from '../src/main.js';
import { processRequestTurn } from '../src/rebuilder.js';
import {
  compareOutboundPrefix,
  extractWireMessages,
  formatResponseBadgeLabel,
  parseServerUsage,
} from '../src/telemetry.js';

function makeMapDriver(map) {
  return {
    async getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async setItem(k, v) {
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
          model: 'typesafe/jev-1.16-20261216',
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

test('v0.6.0-A: rescued active user memo enables 12-chapter assistant-only cutoff across consecutive turns while preserving mixed-history behavior', async () => {
  const n = 12;
  const preBase = Array.from({ length: 24 }, (_, i) => sys(`sys-rule-${i} ` + 'z'.repeat(2400)));
  const post = [sys('post-card')];
  const unfolding = bot('(The input below is message #0; the response continues from it.) </unfolding>');

  let prev = null;
  for (let t = 0; t <= 3; t += 1) {
    const seq = Array.from({ length: n + t }, (_, i) => [`u${i * 2 + 1}`, `a${i + 1}`]).flat();
    const u = `u${2 * n + 1 + 2 * t}`;
    seq.push(u);
    const ids = new Set(seq);
    const pre = structuredClone(preBase);
    pre[11].content = Array.from(
      { length: 4 },
      (_, i) => `summary-${i}: ${String.fromCharCode(65 + t).repeat(1200)}\nfixed-${i}`
    ).join('\n');
    const hist = Array.from({ length: n }, (_, i) =>
      bot(`chapter-${i + 1 + t} `.padEnd(11000, 'c'), { memo: `a${i + 1 + t}`, removable: true })
    );
    // Active user has NO memo and NO removable — rescued purely via chatMeta.lastActiveUserData!
    const userText = `write next chapter ${u}`;
    const user = usr(userText);
    const raw = [...pre, ...hist, unfolding, user, ...post];
    const meta = {
      allChatIds: ids,
      chatIdToIndex: new Map(seq.map((id, idx) => [id, idx])),
      disabledChatIds: new Set(),
      storeMessageCount: ids.size,
      lastActiveUserData: userText,
      lastActiveUserChatId: u,
    };

    const res = await processRequestTurn({
      scopeKey: 'v060-a-rescued',
      currRawMessages: raw,
      prevScopeState: prev,
      hostContextBudget: 270_000,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      chatMeta: meta,
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        tailOptimizationEnabled: false,
        dynamicLorebookIsolation: false,
      },
      apiKey: 'sk-or-v1-test',
      nowMs: 100_000 + t * 60_000,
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

    if (t === 1) {
      assert.equal(res.reason, 'history_cutoff', 'rescued active user must trigger 12-chapter cutoff');
      assert.deepEqual(res.nextScopeState.historyCutoff, { key: 'id:a10', pinned: 0, chapters: true });
      assert.equal(res.diag.historyCutoffRemoved, 8);
    } else if (t >= 2) {
      assert.equal(res.prefixPreserved, true, `turn ${t} must preserve prefix`);
      assert.equal(res.nextScopeState.historyCutoff?.key, 'id:a10');
      assert.ok(res.diag.prevSuffixTok < 2049, `turn ${t} prevSuffixTok must stay below deadzone`);
    }
    prev = res.nextScopeState;
  }
});

test('v0.6.0-B: zero-PII cutoffDiag pinpoints rewritten chapters, overlap breaks, shape failures, and short histories', async () => {
  const pre = Array.from({ length: 10 }, (_, i) => sys(`rule-${i} ` + 'z'.repeat(1600)));

  const runCase = async (kind) => {
    let prev = null;
    for (let t = 0; t < 2; t += 1) {
      const n = kind === 'short' ? 7 : 12;
      const seq = Array.from({ length: n + t }, (_, i) => [`u${i * 2 + 1}`, `a${i + 1}`]).flat();
      const u = `u${2 * n + 1 + 2 * t}`;
      seq.push(u);
      const ids = new Set(seq);
      const hist = Array.from({ length: n }, (_, i) => {
        const ch = i + 1 + t;
        const prefix = kind === 'renumbered' ? `<${i + 1} date="2025-05-14"> ` : '';
        const extra = kind === 'interior' && t === 1 && i === 4 ? ' EDITED' : '';
        const role = kind === 'non_assistant' && ch === 3 ? 'user' : 'assistant';
        const memo = kind === 'missing_memo' && ch === 3 ? 'firstMessage' : `a${ch}`;
        return {
          role,
          content: `${prefix}chapter-${ch}${extra} `.padEnd(11000, 'c'),
          memo,
          removable: true,
        };
      });
      const user = usr(`next ${u}`, { memo: u, removable: true });
      const raw = [...pre, ...hist, user];
      const meta = {
        allChatIds: ids,
        chatIdToIndex: new Map(seq.map((id, idx) => [id, idx])),
        disabledChatIds: new Set(),
        storeMessageCount: ids.size,
        lastActiveUserData: user.content,
        lastActiveUserChatId: u,
      };
      const res = await processRequestTurn({
        scopeKey: `v060-b-${kind}`,
        currRawMessages: raw,
        prevScopeState: prev,
        hostContextBudget: 270_000,
        chatMessageIds: ids,
        liveChatMessageIds: ids,
        chatMeta: meta,
        settings: {
          ...DEFAULT_SETTINGS,
          debugLogging: true,
          tailOptimizationEnabled: false,
          dynamicLorebookIsolation: false,
        },
        apiKey: 'sk-or-v1-test',
        nowMs: 100_000 + t * 10_000,
      });
      if (t === 1) return res.diag;
      prev = res.nextScopeState;
    }
    return null;
  };

  const dRenum = await runCase('renumbered');
  assert.equal(dRenum.cutoffDiag.stop, 'no_adjacent_pair');
  assert.equal(dRenum.cutoffDiag.shape, 0);
  assert.equal(dRenum.cutoffDiag.run, 12);
  assert.equal(dRenum.cutoffDiag.shift, -1);
  assert.equal(dRenum.cutoffDiag.rewritten, 11);

  const dInterior = await runCase('interior');
  assert.equal(dInterior.cutoffDiag.stop, 'overlap_changed');
  assert.equal(dInterior.cutoffDiag.shift, 1);
  assert.equal(dInterior.cutoffDiag.rewritten, 1);

  const dNonAsst = await runCase('non_assistant');
  assert.equal(dNonAsst.cutoffDiag.stop, 'no_unique_boundary');
  assert.equal(dNonAsst.cutoffDiag.shape & 4, 4);
  assert.equal(dNonAsst.cutoffDiag.rewritten, 0);

  const dMissingMemo = await runCase('missing_memo');
  assert.equal(dMissingMemo.cutoffDiag.stop, 'no_unique_boundary');
  assert.equal(dMissingMemo.cutoffDiag.shape & 8, 8);

  const dShort = await runCase('short');
  assert.equal(dShort.cutoffDiag.stop, 'short_run');
  assert.equal(dShort.cutoffDiag.run, 7);
});

test('v0.6.0-C: compareOutboundPrefix tracks exact offsets, mergedSeg, diffKind, pins, and A->B->B->A reentrant sequences', () => {
  const lead = [sys('System A '.repeat(20)), sys('System B '.repeat(20)), sys('System C '.repeat(20))];
  const body = '* 날짜: 2025-05-14 | 장소: 체육관\n본문 내용이 길게 이어집니다.';

  // Baseline turn
  const base = [...lead, bot(`<1 date="2025-05-14"> ${body}`), usr('hi', { cache_control: { type: 'ephemeral' } })];
  const r0 = compareOutboundPrefix(null, base);
  assert.equal(r0.prefixCharPct, null);
  assert.equal(r0.segCount, 5);
  assert.equal(r0.mergedSegCount, 3); // 3 leadSys collapsed to 1 + bot + usr
  assert.equal(r0.pinCount, 1);
  assert.equal(r0.firstDiff, null);

  // Leading chapter tag only change (<1> -> <2> with identical attributes and body)
  const tagOnly = [...lead, bot(`<2 date="2025-05-14"> ${body}`), usr('hi', { cache_control: { type: 'ephemeral' } })];
  const rTag = compareOutboundPrefix(base, tagOnly);
  assert.equal(rTag.firstDiff.seg, 4);
  assert.equal(rTag.firstDiff.mergedSeg, 2);
  assert.equal(rTag.firstDiff.offset, 1);
  assert.equal(rTag.firstDiff.diffKind, 'leading_tag_only');
  assert.equal(rTag.pinMoved, false);

  // Content diff with exact shared prefix offset
  const diffBody = [...lead, bot(`<1 date="2025-05-14"> * 날짜: 2025-05-14 | 장소: 탈의실`), usr('hi')];
  const rCont = compareOutboundPrefix(base, diffBody);
  assert.equal(rCont.firstDiff.diffKind, 'content_diff');
  assert.equal(rCont.firstDiff.offset, '<1 date="2025-05-14"> * 날짜: 2025-05-14 | 장소: '.length);
  assert.equal(rCont.pinMoved, true);
  assert.ok(rCont.prevTailTok > 0);

  // Role changed, inserted, removed
  const rRole = compareOutboundPrefix(base, [...lead, usr(`<1 date="2025-05-14"> ${body}`), usr('hi')]);
  assert.equal(rRole.firstDiff.diffKind, 'role_changed');

  const rIns = compareOutboundPrefix(base, [...lead, usr('inserted'), ...base.slice(3)]);
  assert.equal(rIns.firstDiff.diffKind, 'inserted');

  const rRem = compareOutboundPrefix(base, [...lead, base[4]]);
  assert.equal(rRem.firstDiff.diffKind, 'removed');

  // Reentrant A -> B -> B -> A oscillation signature
  const promptA = [sys('S0'.repeat(50)), usr('X'.repeat(800)), usr('Y'.repeat(800))];
  const promptB = [sys('S0'.repeat(50)), sys('H1'.repeat(400)), sys('H2'.repeat(400)), usr('Y'.repeat(800))];
  const ab = compareOutboundPrefix(promptA, promptB);
  const bb = compareOutboundPrefix(promptB, promptB);
  const ba = compareOutboundPrefix(promptB, promptA);
  assert.ok(ab.prefixCharPct < 15);
  assert.equal(bb.prefixCharPct, 100);
  assert.ok(ba.prefixCharPct < 15);
});

test('v0.6.0-D: parseServerUsage & extractWireMessages handle OpenAI, OpenRouter, Gemini, Anthropic JSON/SSE and never turn missing usage into 0%', () => {
  // 1. OpenAI SSE stream with final choices:[] usage + OpenRouter cost & cache_write
  const oaiSse = [
    'data: {"id":"gen-1","model":"google/gemini-4-neon","choices":[{"delta":{"content":"Hi"}}]}\n\n',
    'data: {"id":"gen-1","model":"google/gemini-4-neon","choices":[],"usage":{"prompt_tokens":81402,"completion_tokens":4381,"cost":0.199,"prompt_tokens_details":{"cached_tokens":24355,"cache_write_tokens":1200},"completion_tokens_details":{"reasoning_tokens":2104}}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const uOai = parseServerUsage(oaiSse);
  assert.equal(uOai.evidence, 'reported');
  assert.equal(uOai.format, 'openai');
  assert.equal(uOai.model, 'google/gemini-4-neon');
  assert.equal(uOai.promptTokens, 81402);
  assert.equal(uOai.cachedTokens, 24355);
  assert.equal(uOai.cacheWriteTokens, 1200);
  assert.equal(uOai.completionTokens, 4381);
  assert.equal(uOai.reasoningTokens, 2104);
  assert.equal(uOai.hitPct, 29.9);
  assert.equal(uOai.costUsd, 0.199);

  // 2. Gemini JSON array with usageMetadata
  const gemArr = JSON.stringify([
    { candidates: [{ content: { parts: [{ text: 'hello' }] } }] },
    {
      modelVersion: 'gemini-4-carbon',
      responseId: 'gem-resp-2',
      usageMetadata: {
        promptTokenCount: 100000,
        cachedContentTokenCount: 88000,
        candidatesTokenCount: 1500,
        thoughtsTokenCount: 900,
      },
    },
  ]);
  const uGem = parseServerUsage(gemArr);
  assert.equal(uGem.evidence, 'reported');
  assert.equal(uGem.format, 'gemini');
  assert.equal(uGem.hitPct, 88);
  assert.equal(uGem.reasoningTokens, 900);

  // 3. Anthropic SSE merging message_start + message_delta with additive prompt denominator
  const anthSse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":500,"cache_read_input_tokens":9000,"cache_creation_input_tokens":500}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":720}}\n\n',
  ].join('');
  const uAnth = parseServerUsage(anthSse);
  assert.equal(uAnth.evidence, 'reported');
  assert.equal(uAnth.format, 'anthropic');
  assert.equal(uAnth.promptTokens, 10000);
  assert.equal(uAnth.cachedTokens, 9000);
  assert.equal(uAnth.cacheWriteTokens, 500);
  assert.equal(uAnth.completionTokens, 720);
  assert.equal(uAnth.hitPct, 90);

  // 4. Missing cached_tokens -> unavailable (NEVER 0%!)
  const uMissing = parseServerUsage(JSON.stringify({ id: 'gen-2', usage: { prompt_tokens: 5000, completion_tokens: 200 } }));
  assert.equal(uMissing.evidence, 'unavailable');
  assert.equal(uMissing.hitPct, null);

  // 5. Explicit cached_tokens: 0 -> reported 0.0%
  const uZero = parseServerUsage(JSON.stringify({ id: 'gen-3', usage: { prompt_tokens: 5000, prompt_tokens_details: { cached_tokens: 0 } } }));
  assert.equal(uZero.evidence, 'reported');
  assert.equal(uZero.hitPct, 0);

  // 6. Streaming placeholders -> pending
  assert.equal(parseServerUsage('Streamed Fetch').pending, true);
  assert.equal(parseServerUsage('Streaming').pending, true);

  // 7. Wire body extraction across OpenAI, double-encoded JSON, Gemini, Anthropic, and Jev System One rejection
  assert.equal(extractWireMessages(JSON.stringify({ model: 'jev', state: {}, questions: [] })), null);
  const dblEncoded = JSON.stringify(JSON.stringify({ model: 'google/gemini-4-neon', messages: [sys('S'), usr('U')] }));
  assert.equal(extractWireMessages(dblEncoded).messages.length, 2);

  const gemWire = extractWireMessages({
    systemInstruction: { parts: [{ text: 'Sys' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Hi' }] },
      { role: 'model', parts: [{ text: 'Hello' }] },
    ],
  });
  assert.equal(gemWire.format, 'gemini');
  assert.deepEqual(gemWire.messages.map((m) => m.role), ['system', 'user', 'assistant']);

  const anthWire = extractWireMessages({
    model: 'claude-sonnet-4-5',
    system: [{ type: 'text', text: 'Sys', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Hello' }],
  });
  assert.equal(anthWire.format, 'anthropic');
  assert.equal(anthWire.messages.length, 2);
});

async function badgeHits(store) {
  await new Promise(setImmediate);
  const saved = await store.getResponseBadges();
  return Object.fromEntries(saved.map((b) => [b.chatId, b.hitPct]));
}

test('v0.6.0-E/F/H/I: deferred streaming flush, multi-plugin/room correlation, zero-PII logs and ID-bound badges', async () => {
  const local = new Map();
  const plugin = new Map();
  let fetchLogs = [];
  let chatListeners = new Map();
  let scriptHandlers = new Map();
  let replacers = new Map();
  let unloadFn = null;

  const chat = {
    id: 'chat-main-1',
    message: [{ chatId: 'u1', role: 'user', data: '첫 번째 실제 질문 내용입니다.' }],
  };
  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'char-main-1', name: '하은', chats: [chat] }),
    getChatFromIndex: async () => chat,
    getCurrentLorebookEntries: async () => [],
    async requestPluginPermission(perm) {
      return perm === 'replacer' || perm === 'fetchLogs';
    },
    async getFetchLogs() {
      return fetchLogs;
    },
    async addRisuReplacer(type, fn) {
      if (!replacers.has(type)) replacers.set(type, new Set());
      replacers.get(type).add(fn);
    },
    async removeRisuReplacer(type, fn) {
      replacers.get(type)?.delete(fn);
    },
    async addRisuChatListener(type, fn) {
      if (!chatListeners.has(type)) chatListeners.set(type, new Set());
      chatListeners.get(type).add(fn);
    },
    async removeRisuChatListener(type, fn) {
      chatListeners.get(type)?.delete(fn);
    },
    async addRisuScriptHandler(type, fn) {
      if (!scriptHandlers.has(type)) scriptHandlers.set(type, new Set());
      scriptHandlers.get(type).add(fn);
    },
    async removeRisuScriptHandler(type, fn) {
      scriptHandlers.get(type)?.delete(fn);
    },
    async onUnload(fn) {
      unloadFn = fn;
    },
  };

  let now = 500_000;
  const ctrl = await initJevcachePlugin({
    api,
    fetchFn: makeMockJevFetch(),
    nowFn: () => now,
    rebindDelayMs: 0,
    secondaryRebindDelayMs: 0,
    postFirstReqDelayMs: 0,
    autoRequestFetchLogs: false,
  });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    tailOptimizationEnabled: false,
    dynamicLorebookIsolation: false,
  });
  await ctrl.saveApiKey('sk-or-v1-secret-token-123456', 'openrouter');

  // Pre-existing historical log before permission grant must be watermarked (ignored!)
  fetchLogs = [
    {
      url: 'https://secret.proxy.example/v1/chat/completions',
      status: 200,
      timestamp: now - 10_000,
      body: JSON.stringify({ model: 'google/gemini-4-neon', messages: [sys('stale')] }),
      response: JSON.stringify({ id: 'stale-resp', usage: { prompt_tokens: 99999, prompt_tokens_details: { cached_tokens: 99999 } } }),
    },
  ];
  assert.equal(await ctrl.requestFetchLogsPermission(), true);

  // Turn 1 beforeRequest
  const req1 = [
    sys('World rules secret prompt body that must never leak into logs. '.repeat(10)),
    usr('첫 번째 실제 질문 내용입니다.', { memo: 'u1', removable: true }),
  ];
  const out1 = await ctrl.handleBeforeRequest(req1, 'model');

  // Interleave Jev System One call + BardWiki auxiliary call + streaming placeholder for main turn
  const wireBody1 = JSON.stringify({ model: 'google/gemini-4-neon', messages: out1 });
  fetchLogs = [
    {
      url: 'https://secret.proxy.example/v1/chat/completions',
      status: 200,
      timestamp: now + 50,
      body: wireBody1,
      response: 'Streamed Fetch',
    },
    {
      url: 'https://openrouter.ai/api/alpha/decisions',
      status: 200,
      timestamp: now + 20,
      body: JSON.stringify({ model: 'typesafe/jev-latest', state: {}, questions: [] }),
      response: JSON.stringify({ answers: [] }),
    },
    {
      url: 'https://bardwiki.private.host/v1/chat/completions',
      status: 200,
      timestamp: now + 10,
      body: JSON.stringify({ model: 'google/gemini-4-neon', messages: [sys('BardWiki unrelated task')] }),
      response: JSON.stringify({ id: 'bw-1', usage: { prompt_tokens: 5000, prompt_tokens_details: { cached_tokens: 4500 } } }),
    },
    ...fetchLogs,
  ];

  // Response finishes while fetchLog is still 'Streamed Fetch'
  const reply1 = '<thought>internal</thought>\n조용한 체육관에 빗소리가 잔잔하게 울려 퍼졌다. 하은은 창밖을 바라보며 조용히 고개를 끄덕였다.';
  chat.message.push({ chatId: 'a1', role: 'char', data: reply1 });
  const outputEvt = {
    char: { chaId: 'char-main-1' },
    chat,
    characterIndex: 0,
    chatIndex: 0,
    messageIndex: 1,
  };
  ctrl.handleChatOutput(outputEvt);
  await ctrl.waitForTelemetryIdle();
  // Not yet measured while placeholder
  assert.equal((await ctrl.getStats()).serverUsageCount, 0);

  // Now pipeFetchLog finishes flushing the SSE usage chunk!
  fetchLogs[0].response = JSON.stringify({
    id: 'resp-turn-1',
    model: 'google/gemini-4-neon',
    usage: {
      prompt_tokens: 73443,
      completion_tokens: 1200,
      cost: 0.081,
      prompt_tokens_details: { cached_tokens: 0 },
    },
  });
  const scan1 = await ctrl.scanServerCacheNow();
  assert.equal(scan1.matched, 1);

  // Duplicate scan / duplicate afterRequest hook must NOT double-count!
  ctrl.handleAfterRequest(reply1, 'model');
  const scanDup = await ctrl.scanServerCacheNow();
  assert.equal(scanDup.matched, 0);

  // Turn 2: clean append with 87.7% real cache hit + sibling wire mutation detected!
  now += 60_000;
  chat.message.push({ chatId: 'u2', role: 'user', data: '두 번째 질문입니다.' });
  const req2 = [
    ...req1,
    bot(reply1, { memo: 'a1', removable: true }),
    usr('두 번째 질문입니다.', { memo: 'u2', removable: true }),
  ];
  const out2 = await ctrl.handleBeforeRequest(req2, 'model');

  const reply2 = '그녀가 천천히 발걸음을 옮기며 연습실 중앙의 매트 위에 섰다. 부드러운 음악이 흐르기 시작했다.';
  chat.message.push({ chatId: 'a2', role: 'char', data: reply2 });

  // Sibling plugin appended a card AFTER Jevcache on the wire
  const wireMsgs2 = [...out2, usr('Trailing sibling wire note')];
  fetchLogs = [
    {
      url: 'https://secret.proxy.example/v1/chat/completions',
      status: 200,
      timestamp: now + 80,
      body: JSON.stringify({ model: 'google/gemini-4-neon', messages: wireMsgs2 }),
      response: JSON.stringify({
        id: 'resp-turn-2',
        model: 'google/gemini-4-neon',
        usage: {
          prompt_tokens: 125431,
          completion_tokens: 2400,
          cost: 0.142,
          prompt_tokens_details: { cached_tokens: 110026 },
          completion_tokens_details: { reasoning_tokens: 900 },
        },
      }),
    },
    ...fetchLogs,
  ];
  ctrl.handleChatOutput({ ...outputEvt, messageIndex: 3 });
  await ctrl.waitForTelemetryIdle();

  const stats = await ctrl.getStats();
  assert.equal(stats.serverUsageCount, 2);
  assert.equal(stats.serverPromptTokens, 73443 + 125431);
  assert.equal(stats.serverCachedTokens, 110026);
  assert.equal(stats.lastServerHitPct, 87.7);
  assert.equal(stats.lastServerCachedTokens, 110026);
  assert.equal(stats.lastServerPromptTokens, 125431);

  const logs = await ctrl.getLogs();
  const usageLogs = logs.filter((l) => l.event === 'response.cache_usage');
  assert.equal(usageLogs.length, 2, 'must record exactly 2 response.cache_usage entries');
  assert.equal(usageLogs[0].details.v, VERSION);
  assert.equal(usageLogs[0].details.scopeKey, undefined, 'response.cache_usage must omit raw scopeKey');
  assert.equal(usageLogs[0].details.hitPct, 87.7);
  assert.equal(usageLogs[0].details.emittedToWireFirstDiff?.diffKind, 'inserted');

  // Zero-PII check across ALL logs: no secret proxy URL, no prompt prose, no reply prose, no API key!
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('secret.proxy.example'), false);
  assert.equal(serializedLogs.includes('bardwiki.private.host'), false);
  assert.equal(serializedLogs.includes('World rules secret prompt body'), false);
  assert.equal(serializedLogs.includes('조용한 체육관'), false);
  assert.equal(serializedLogs.includes('sk-or-v1-secret'), false);

  assert.equal(scriptHandlers.has('display'), false);
  assert.equal(chat.message[3].data, reply2);
  await new Promise(setImmediate);
  const saved = local.get(STORAGE_KEYS.localBadges);
  assert.deepEqual(saved.map((b) => b.chatId), ['a2', 'a1']);
  assert.ok(saved.every((b) => !Object.hasOwn(b, 'keys')));
  const label = formatResponseBadgeLabel(saved[0]);
  assert.ok(label.startsWith('[JC] 캐싱율 87.7% , 프리픽스 '));
  assert.ok(label.includes('캐시토큰 110,026t/총토큰 125,431t'));
  assert.equal(formatResponseBadgeLabel(saved[1]), '[JC] 캐싱율 0% , 프리픽스 기준턴, 캐시토큰 0t/총토큰 73,443t');

  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, showResponseBadge: false });
  assert.equal(ctrl.getTelemetryStatus().showBadge, false);

  // Unload cleans up EVERY registered hook cleanly
  assert.equal(chatListeners.get('output').size, 1);
  assert.equal(replacers.get('afterRequest').size, 1);
  await unloadFn();
  assert.equal(chatListeners.get('output').size, 0);
  assert.equal(scriptHandlers.has('display'), false);
  assert.equal(replacers.get('afterRequest').size, 0);
  assert.equal(replacers.get('beforeRequest').size, 0);
});

test('v0.6.0-G: fail-open resilience when fetchLogs is denied, unavailable, or throws; badge labels', async () => {
  const local = new Map();
  const plugin = new Map();
  const chat = { id: 'c-deny', message: [{ chatId: 'u1', role: 'user', data: '안녕' }] };
  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-deny', name: '하은', chats: [chat] }),
    getChatFromIndex: async () => chat,
    getCurrentLorebookEntries: async () => [],
    async requestPluginPermission() {
      return false;
    },
    async getFetchLogs() {
      throw new Error('fetchLogs crashed');
    },
  };
  const ctrl = createJevcacheController(api, { fetchFn: makeMockJevFetch(), nowFn: () => 100_000 });
  await ctrl.saveApiKey('sk-or-v1-test', 'openrouter');
  assert.equal(await ctrl.requestFetchLogsPermission(), false);
  assert.equal(ctrl.getTelemetryStatus().permissionState, 'denied');

  // Main chat generation continues smoothly
  const out = await ctrl.handleBeforeRequest([sys('Rules'), usr('안녕', { memo: 'u1', removable: true })], 'model');
  assert.equal(out.length, 2);

  // Badge formatting for permission-needed and unmeasured states
  const labelPerm = formatResponseBadgeLabel({
    evidence: 'unavailable',
    permission: 'denied',
    prefixPct: 96.8,
    estTokens: 81402,
  });
  assert.equal(labelPerm, '[JC] 캐싱율 권한필요 , 프리픽스 96.8%, 캐시토큰 -/총토큰 ~81,402t');

  const labelMiss = formatResponseBadgeLabel({
    evidence: 'unavailable',
    permission: 'granted',
    prefixPct: null,
    estTokens: 55000,
  });
  assert.equal(labelMiss, '[JC] 캐싱율 미측정 , 프리픽스 기준턴, 캐시토큰 -/총토큰 ~55,000t');
});

test('v0.6.0-J: ambiguous multi-room tie leaves stats untouched and dispose cancels pending deferred timers', async () => {
  const local = new Map();
  const plugin = new Map();
  let fetchLogs = [];
  const scheduled = [];
  let timerId = 0;

  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    async requestPluginPermission() {
      return true;
    },
    async getFetchLogs() {
      return fetchLogs;
    },
  };
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const storage = createStorage(api);
  const tele = createCacheTelemetry({
    api,
    storage,
    nowFn: () => 200_000,
    scheduleFn: (fn, ms) => {
      timerId += 1;
      const entry = { id: timerId, fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimerFn: (entry) => {
      if (entry) entry.cleared = true;
    },
  });
  assert.equal(await tele.requestPermission(), true);

  // Two distinct rooms share the exact same anchor messages, and the wire payload mutates a third card
  // so exact seqHash doesn't match and both attempts tie with 2 shared anchors.
  const sharedA = sys('Shared long system anchor A for multi-room ambiguity test. '.repeat(2));
  const sharedB = usr('Shared long user anchor B for multi-room ambiguity test. '.repeat(2));
  tele.observeOutbound({ scopeKey: 'room-A', messages: [sharedA, sharedB, usr('diff-A')], outcome: 'baseline_created' });
  tele.observeOutbound({ scopeKey: 'room-B', messages: [sharedA, sharedB, usr('diff-B')], outcome: 'baseline_created' });

  fetchLogs = [
    {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      status: 200,
      timestamp: 200_050,
      body: JSON.stringify({ model: 'google/gemini-4-neon', messages: [sharedA, sharedB, usr('mutated-by-sibling')] }),
      response: JSON.stringify({ id: 'ambig-1', usage: { prompt_tokens: 40000, prompt_tokens_details: { cached_tokens: 30000 } } }),
    },
  ];
  const scanRes = await tele.scanNow();
  assert.equal(scanRes.matched, 0);
  assert.equal(scanRes.reason, 'ambiguous');
  assert.equal((await storage.getStats()).serverUsageCount, 0);

  // Schedule a deferred streaming scan, then dispose() before timers fire -> timers cancelled, no writes!
  fetchLogs[0].response = 'Streamed Fetch';
  tele.signalOutput(null, 200);
  assert.ok(scheduled.length > 0);
  tele.dispose();
  assert.ok(scheduled.every((t) => t.cleared), 'dispose must cancel every scheduled deferred timer');
});

test('v0.6.0-K: Astra review fixes — exact-before-anchor attribution, badge isolation across chapters/reloads, non-blocking output, opt-out gating, Anthropic/empty/wire/proxy', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');

  const mkLog = (messages, id, cached, model = 'google/gemini-4-neon', prompt = 10000) => ({
    url: 'https://private.proxy.example/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model, messages }),
    response: JSON.stringify({
      id,
      model,
      usage: { prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: cached } },
    }),
  });
  const mkEvt = (data, chatId = 'reply') => ({
    char: { chaId: 'c1' },
    chat: { id: 'ch1', message: [{ role: 'char', chatId, data }] },
    characterIndex: 0,
    chatIndex: 0,
    messageIndex: 0,
  });

  // 1. Exact main match (93.5%) beats earlier auxiliary call (1.2%) sharing 1 system prompt,
  // and unmatched auxiliary entry is marked seen so next turn never steals it.
  {
    const store = createStorage({});
    let logs = [];
    const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
    const tele = createCacheTelemetry({ api, storage: store, nowFn: () => 10_000 });
    await tele.requestPermission();
    const sharedSys = sys('Long shared system prompt across main chat and auxiliary plugin. '.repeat(2));
    const mainPrompt = [sharedSys, usr('Main turn user story line one long enough.'), usr('Tail card long enough for anchor.')];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: mainPrompt, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    // Newest-first array: aux is older (index 1), exact main is newer (index 0)
    logs = [
      mkLog(mainPrompt, 'main-935', 9350),
      mkLog([sharedSys, usr('Summarize briefly')], 'aux-12', 120),
    ];
    const r1 = await tele.scanNow();
    assert.equal(r1.matched, 1);
    assert.equal((await store.getStats()).lastServerHitPct, 93.5);

    // Next turn with NO new fetch log must NOT steal aux-12 or main-935!
    tele.observeOutbound({
      scopeKey: 'char:c1:chat:ch1',
      messages: [...mainPrompt, bot('Assistant reply prose long enough.'), usr('Follow-up prompt.')],
      outcome: 'relocated',
      settings: DEFAULT_SETTINGS,
    });
    const r2 = await tele.scanNow();
    assert.equal(r2.matched, 0);
    assert.equal((await store.getStats()).serverUsageCount, 1);
    tele.dispose();
  }

  // 2. Historical chapter badges sharing identical date/location opening NEVER overwrite each other,
  // and reloading telemetry (attemptSeq resets to 0) NEVER overwrites persisted badges.
  {
    const local = new Map();
    const plugin = new Map();
    let logs = [];
    const api = {
      pluginStorage: makeMapDriver(plugin),
      getLocalPluginStorage: async () => makeMapDriver(local),
      getFetchLogs: async () => logs,
      requestPluginPermission: async () => true,
    };
    const store = createStorage(api);
    const tele1 = createCacheTelemetry({ api, storage: store, nowFn: () => 20_000 });
    await tele1.requestPermission();
    const base = [sys('System prompt '.repeat(4)), usr('First turn '.repeat(4))];
    const chA = '<1 date="2025-05-14"> * 날짜: 2025-05-14 (수) | 오후 * 장소: 종합체육관 리듬체조 연습실에서 시작하는 첫 장면';
    const chB = '<1 date="2025-05-14"> * 날짜: 2025-05-14 (수) | 오후 * 장소: 종합체육관 여자 탈의실에서 진행된 다른 장면';

    tele1.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: [...base, usr('q1')], outcome: 'baseline', settings: DEFAULT_SETTINGS });
    logs = [mkLog([...base, usr('q1')], 'b1', 3000)];
    tele1.signalOutput(mkEvt(chA, 'a'));
    await tele1.waitForIdle();

    tele1.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: [...base, usr('q2')], outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs.unshift(mkLog([...base, usr('q2')], 'b2', 9000));
    tele1.signalOutput(mkEvt(chB, 'b'));
    await tele1.waitForIdle();

    // Unrelated auxiliary afterRequest without room scope must NOT steal chB's badge
    tele1.signalOutput(null, 0, { trigger: 'after_request' });
    assert.deepEqual(await badgeHits(store), { a: 30, b: 90 });
    tele1.dispose();

    // Reload telemetry -> attemptSeq restarts at 1; new 35% reply must NOT overwrite chA (30%) or chB (90%)!
    const tele2 = createCacheTelemetry({ api, storage: store, nowFn: () => 30_000 });
    await tele2.requestPermission();
    const chC = '완전히 다른 새로운 장면으로 숲속 오두막에서 비가 내리는 밤의 이야기입니다.';
    tele2.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: [...base, usr('q3')], outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs.unshift(mkLog([...base, usr('q3')], 'b3', 3500));
    tele2.signalOutput(mkEvt(chC, 'c'));
    await tele2.waitForIdle();

    assert.equal(tele2.getStatus().badgeCount, 3);
    assert.deepEqual(await badgeHits(store), { a: 30, b: 90, c: 35 });
    tele2.dispose();
  }

  // 3. Fire-and-forget handleChatOutput never blocks & disabling telemetry mid-fetch blocks stats commit.
  {
    const store = createStorage({});
    let resolveLogs = null;
    const api = {
      getFetchLogs: async () => new Promise((r) => { resolveLogs = r; }),
      requestPluginPermission: async () => true,
    };
    const ctrl = createJevcacheController(api, { storage: store, nowFn: () => 40_000 });
    // Grant permission with immediate empty array first
    const origGet = api.getFetchLogs;
    api.getFetchLogs = async () => [];
    await ctrl.requestFetchLogsPermission();
    api.getFetchLogs = origGet;

    const req = [sys('System rules '.repeat(5)), usr('User prompt '.repeat(4))];
    await ctrl.handleBeforeRequest(req, 'model');
    const t0 = Date.now();
    ctrl.handleChatOutput(mkEvt('Response text while fetchLogs is slow.'));
    assert.ok(Date.now() - t0 < 50, 'handleChatOutput must return immediately without blocking');

    // Disable telemetry while getFetchLogs() is pending -> must NOT commit stats when it resolves!
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, serverCacheTelemetry: false });
    if (resolveLogs) resolveLogs([mkLog(req, 'late-1', 9900)]);
    await ctrl.waitForTelemetryIdle();
    assert.equal((await ctrl.getStats()).serverUsageCount, 0);
    ctrl.disposeTelemetry();
  }

  // 4. Booting with enabled=false skips fetchLogs permission, AND Proxy-style rejecting addRisuChatListener
  // falls back cleanly to addRisuScriptHandler('output').
  {
    const installed = [];
    const perms = [];
    let unload = null;
    const pluginMap = new Map([
      [STORAGE_KEYS.settings, JSON.stringify({ ...DEFAULT_SETTINGS, enabled: false })],
    ]);
    const api = {
      pluginStorage: makeMapDriver(pluginMap),
      getLocalPluginStorage: async () => makeMapDriver(new Map()),
      getFetchLogs: async () => [],
      requestPluginPermission: async (p) => {
        perms.push(p);
        return true;
      },
      addRisuReplacer: async (k) => { installed.push(`replacer:${k}`); },
      removeRisuReplacer: async () => {},
      addRisuChatListener: async () => { throw new Error('API method addRisuChatListener not found'); },
      addRisuScriptHandler: async (k) => { installed.push(`script:${k}`); },
      removeRisuScriptHandler: async () => {},
      onUnload: async (fn) => { unload = fn; },
    };
    const ctrl = await initJevcachePlugin({
      api,
      rebindDelayMs: 0,
      secondaryRebindDelayMs: 0,
      postFirstReqDelayMs: 0,
    });
    assert.equal(perms.includes('fetchLogs'), false, 'disabled plugin must not request fetchLogs permission');
    assert.equal(ctrl.getTelemetryStatus().enabled, false);
    assert.ok(installed.includes('script:output'), 'must fall back to scriptHandler output when chatListener rejects');
    assert.ok(!installed.includes('script:display'));
    await unload();
  }

  // 5. Anthropic missing cache_read_input_tokens -> unavailable (NOT 0%),
  // private email model alias rejected, synthetic __jevcache_delta__ name normalized,
  // leading-system consolidation + sibling card reports actual sibling diff,
  // and empty fetch logs clear stale recent-turn KPI on final retry.
  {
    const anthNoRead = parseServerUsage({
      type: 'message',
      usage: { input_tokens: 450, cache_creation_input_tokens: 1300 },
    });
    assert.equal(anthNoRead.evidence, 'unavailable');
    assert.equal(anthNoRead.hitPct, null);

    const store = createStorage({});
    let logs = [];
    const scheduled = [];
    const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
    const tele = createCacheTelemetry({
      api,
      storage: store,
      nowFn: () => 50_000,
      scheduleFn: (fn) => {
        scheduled.push(fn);
        return scheduled.length;
      },
      clearTimerFn: () => {},
    });
    await tele.requestPermission();

    // Synthetic name __jevcache_delta__ stripped by host -> exact match with emittedToWireFirstDiff === null
    const emittedDelta = [
      sys('Sys A '.repeat(8)),
      bot('Reply A '.repeat(8)),
      { role: 'user', name: '__jevcache_delta__', content: '<jevcache_delta>delta body</jevcache_delta>' },
      usr('Next question '.repeat(4)),
    ];
    const wireDelta = emittedDelta.map(({ name: _n, ...rest }) => rest);
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: emittedDelta, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkLog(wireDelta, 'delta-ok', 8000, 'alice.kim@example.test')];
    const rDelta = await tele.scanNow();
    assert.equal(rDelta.matched, 1);
    const deltaLog = (await store.getLogs())[0].details;
    assert.equal(deltaLog.emittedToWireFirstDiff, null);
    assert.equal(deltaLog.model, null, 'private email alias must not leak into model field');
    assert.equal(deltaLog.scopeKey, undefined);

    // Host consolidates 2 leading systems AND sibling plugin appends trailing card -> reports trailing inserted diff!
    const emittedTwoSys = [
      sys('Sys part one '.repeat(6)),
      sys('Sys part two '.repeat(6)),
      usr('Turn anchor message long enough.'),
      usr('Post instruction long enough for anchor.'),
    ];
    const wireConsolidatedPlusSibling = [
      sys(`${emittedTwoSys[0].content}\n\n${emittedTwoSys[1].content}`),
      emittedTwoSys[2],
      emittedTwoSys[3],
      usr('Sibling plugin injected tail'),
    ];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: emittedTwoSys, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkLog(wireConsolidatedPlusSibling, 'cons-1', 7500, 'google/gemini-4-neon')];
    const rCons = await tele.scanNow();
    assert.equal(rCons.matched, 1);
    const consLog = (await store.getLogs())[0].details;
    assert.equal(consLog.emittedToWireFirstDiff?.diffKind, 'inserted');
    assert.equal(consLog.emittedToWireFirstDiff?.seg, 4);

    // Empty fetch logs on final deferred retry must clear stale recent-turn KPI (75% -> null)
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: emittedTwoSys, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [];
    scheduled.length = 0;
    tele.signalOutput(mkEvt('Empty log turn reply prose.'), 0);
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    while (scheduled.length > 0) {
      const fn = scheduled.shift();
      await fn();
      await tele.waitForIdle();
      await new Promise((r) => setTimeout(r, 0));
    }
    const afterEmpty = await store.getStats();
    assert.equal(afterEmpty.lastServerEvidence, 'unavailable');
    assert.equal(afterEmpty.lastServerHitPct, null);
    assert.equal(afterEmpty.lastServerModel, null);
    assert.equal(afterEmpty.lastServerPromptTokens, null);
    assert.equal(afterEmpty.lastServerCostUsd, null);
    tele.dispose();
  }
});

test('v0.6.0-L: Astra Round 2 fixes — pending streaming reservation, competing exact guard, opted-out isolation, unscoped afterRequest/Continue/multi-room badges, fine-tune redaction', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');

  const common = [
    sys('Shared long character system instructions present across main and aux requests.'),
    bot('Shared long last chapter before branch that provides a second anchor.'),
  ];
  const main = [...common, usr('Main turn user input for this scene.')];
  const aux = [...common, usr('Summarize the last chapter in one paragraph.')];
  const mkEntry = (messages, id, cached, model = 'google/gemini-4-neon') => ({
    url: 'https://proxy.example/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model, messages }),
    response:
      cached === null
        ? 'Streamed Fetch'
        : JSON.stringify({
            id,
            model,
            usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: cached } },
          }),
  });
  const mkEvt = (data, id = 'ch1', chatId = 'reply') => ({
    char: { chaId: 'c1' },
    chat: { id, message: [{ role: 'char', chatId, data }] },
    characterIndex: 0,
    chatIndex: 0,
    messageIndex: 0,
  });

  // 1. Streaming main ('Streamed Fetch') + overlapping 2-anchor aux (1.2%) -> aux must NOT steal main;
  // polling continues until main flushes 93.5%.
  {
    const store = createStorage({});
    let logs = [];
    const queue = [];
    const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
    const tele = createCacheTelemetry({
      api,
      storage: store,
      nowFn: () => 100_000,
      scheduleFn: (fn) => {
        queue.push(fn);
        return queue.length;
      },
      clearTimerFn: () => {},
    });
    await tele.requestPermission();
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: main, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkEntry(main, 'main', null), mkEntry(aux, 'aux', 120)];
    tele.signalOutput(mkEvt('Final reply after stream.'), 0);
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal((await store.getStats()).serverUsageCount, 0, 'aux must not steal streaming main');
    assert.ok(queue.length > 0, 'deferred scan must stay scheduled while main streams');

    logs = [mkEntry(main, 'main', 9350), mkEntry(aux, 'aux', 120)];
    const fn = queue.shift();
    await fn();
    await tele.waitForIdle();
    assert.equal((await store.getStats()).lastServerHitPct, 93.5);
    assert.equal((await store.getStats()).serverUsageCount, 1);
    tele.dispose();
  }

  // 2. Duplicate same-ID rows resolve cleanly; competing distinct exact rows block aux fallback;
  // late turn 1 matching does NOT cancel polling for streaming turn 2.
  {
    const store = createStorage({});
    let logs = [];
    const queue = [];
    const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
    const tele = createCacheTelemetry({
      api,
      storage: store,
      nowFn: () => 110_000,
      scheduleFn: (fn) => {
        queue.push(fn);
        return queue.length;
      },
      clearTimerFn: () => {},
    });
    await tele.requestPermission();

    // Duplicate same-id row + aux -> matches 93.5% cleanly
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: main, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    const dupRow = mkEntry(main, 'dup-id', 9350);
    logs = [dupRow, dupRow, mkEntry(aux, 'aux-dup', 120)];
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await store.getStats()).lastServerHitPct, 93.5);

    // 2 competing distinct exact responses + aux -> ambiguous (0 matched, aux does NOT steal!)
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: main, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkEntry(main, 'ex-a', 9350), mkEntry(main, 'ex-b', 1200), mkEntry(aux, 'aux-c', 120)];
    const rComp = await tele.scanNow();
    assert.equal(rComp.matched, 0);
    assert.equal(rComp.reason, 'ambiguous');
    tele.resetScope();

    // Late turn 1 completes (45%) while turn 2 is still streaming -> polling continues and captures turn 2 (72%)
    const turn2 = [...main, bot('Reply 1 prose long enough.'), usr('Turn 2 user question.')];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: main, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: turn2, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkEntry(turn2, 't2', null), mkEntry(main, 't1', 4500)];
    queue.length = 0;
    tele.signalOutput(mkEvt('Turn 2 reply prose.'), 0);
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal((await store.getStats()).lastServerHitPct, 45);
    assert.ok(queue.length > 0, 'polling must continue until turn 2 resolves');
    logs = [mkEntry(turn2, 't2', 7200), mkEntry(main, 't1', 4500)];
    await queue.shift()();
    await tele.waitForIdle();
    assert.equal((await store.getStats()).lastServerHitPct, 72);
    tele.dispose();
  }

  // 3. Opted-out turn is NEVER collected after re-enabling telemetry.
  {
    const chat = { id: 'ch1', message: [{ chatId: 'u1', role: 'user', data: 'Continue morning.' }] };
    let logs = [];
    const api = {
      getFetchLogs: async () => logs,
      requestPluginPermission: async () => true,
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacterFromIndex: async () => ({ chaId: 'c1', chats: [chat] }),
      getChatFromIndex: async () => chat,
      getCurrentLorebookEntries: async () => [],
    };
    const ctrl = createJevcacheController(api, { nowFn: () => 120_000 });
    await ctrl.requestFetchLogsPermission();
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, serverCacheTelemetry: false });
    const sent = await ctrl.handleBeforeRequest(
      [common[0], { role: 'user', content: chat.message[0].data, memo: 'u1', removable: true }],
      'model'
    );
    logs = [mkEntry(sent, 'opted-out-42', 4200)];
    ctrl.handleChatOutput(mkEvt('Reply while telemetry disabled.'));
    await ctrl.waitForTelemetryIdle();
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, serverCacheTelemetry: true });
    const afterReenable = await ctrl.scanServerCacheNow();
    assert.equal(afterReenable.matched, 0);
    assert.equal((await ctrl.getStats()).serverUsageCount, 0);
    ctrl.disposeTelemetry();
  }

  // 4. Unscoped afterRequest preserves Continue and multi-room badge attribution,
  // and private fine-tune model IDs (ft:gpt-4o-mini-2024-07-18:alice-kim:job:abc123) are redacted.
  {
    const store = createStorage({});
    let logs = [];
    const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
    const tele = createCacheTelemetry({ api, storage: store, nowFn: () => 130_000 });
    await tele.requestPermission();

    // Continue concatenation after raw afterRequest + private fine-tune model ID
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: main, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkEntry(main, 'cont-1', 7400, 'ft:gpt-4o-mini-2024-07-18:alice-kim:job:abc123')];
    const rawPart = 'She opened the window and watched the sunrise.';
    const combined = `Before dawn, she stepped outside. ${rawPart}`;
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    await tele.waitForIdle();
    assert.equal(tele.getStatus().badgeCount, 0);
    tele.signalOutput(mkEvt(combined, 'ch1', 'continued'));
    await tele.waitForIdle();
    assert.deepEqual(await badgeHits(store), { continued: 74 });
    assert.equal((await store.getLogs())[0].details.model, null, 'private fine-tune model must be rejected');

    // Two simultaneous rooms (74% vs 26%) with interleaved unscoped afterRequest
    const prompt2 = [sys('Entirely different room 2 system instructions.'), usr('Room 2 unique question.')];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: main, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch2', messages: prompt2, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    const r1Text = 'Room one response text that belongs strictly to room one.';
    const r2Text = 'Room two response text that belongs strictly to room two.';
    logs = [mkEntry(main, 'rm1', 7400)];
    tele.signalOutput();
    await tele.waitForIdle();
    tele.signalOutput(mkEvt(r1Text, 'ch1', 'r1'));
    await tele.waitForIdle();
    logs = [mkEntry(prompt2, 'rm2', 2600), mkEntry(main, 'rm1', 7400)];
    tele.signalOutput();
    await tele.waitForIdle();
    tele.signalOutput(mkEvt(r2Text, 'ch2', 'r2'));
    await tele.waitForIdle();
    assert.deepEqual(await badgeHits(store), { continued: 74, r1: 74, r2: 26 });
    tele.dispose();
  }

  // 5. Round 3 fixes: (a) loggedUnavailable turn 1 never steals aux via Pass 2,
  // (b) scoped output arriving mid-async-write still receives 74% badge,
  // (c) Room B resolving does NOT cancel Room A's deferred streaming timer.
  {
    const store = createStorage({});
    let logs = [];
    const queue = new Set();
    const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
    const tele = createCacheTelemetry({
      api,
      storage: store,
      nowFn: () => 140_000,
      scheduleFn: (fn) => {
        queue.add(fn);
        return fn;
      },
      clearTimerFn: (fn) => queue.delete(fn),
    });
    await tele.requestPermission();
    const flushAll = async () => {
      await tele.waitForIdle();
      await new Promise((r) => setTimeout(r, 0));
      while (queue.size > 0) {
        const fn = queue.values().next().value;
        queue.delete(fn);
        await fn();
        await tele.waitForIdle();
        await new Promise((r) => setTimeout(r, 0));
      }
    };

    // (a) Turn 1 ends unavailable -> Turn 2 streams + overlapping aux -> Turn 1 must NOT steal 1.2% aux!
    const p1 = [...common, usr('Turn 1 unique question in the rain.')];
    const p2 = [...common, usr('Turn 2 unique question in the forest.')];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: p1, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [];
    tele.signalOutput(mkEvt('Turn 1 reply text while logs empty.', 'ch1'), 0);
    await flushAll();
    assert.equal((await store.getStats()).serverUsageCount, 0);

    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: p2, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkEntry(p2, 't2-exact', null), mkEntry(aux, 'aux-steal', 120)];
    tele.signalOutput(mkEvt('Turn 2 reply text while streaming.', 'ch1'), 0);
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal((await store.getStats()).serverUsageCount, 0, 'unavailable Turn 1 must not steal aux');
    logs = [mkEntry(p2, 't2-exact', 9350), mkEntry(aux, 'aux-steal', 120)];
    await flushAll();
    assert.equal((await store.getStats()).serverUsageCount, 1);
    assert.equal((await store.getStats()).lastServerHitPct, 93.5);

    // (b) Scoped chatListener('output') arriving 1 microtask after afterRequest (mid storage write!) gets 74% badge!
    const p3 = [...common, usr('Turn 3 race condition test prompt.')];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:ch1', messages: p3, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [mkEntry(p3, 't3-race', 7400)];
    const r3 = 'Turn 3 final visible reply text published during storage write.';
    tele.signalOutput();
    await Promise.resolve();
    tele.signalOutput(mkEvt(r3, 'ch1', 'r3'));
    await flushAll();
    assert.equal((await badgeHits(store)).r3, 74, 'mid-write scoped output must get 74% badge');

    // (c) Room A streaming retry survives Room B resolving at 26%, then collects Room A's 74%!
    const pA = [...common, usr('Room A streaming prompt.')];
    const pB = [...common, usr('Room B fast prompt.')];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:roomA', messages: pA, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    tele.observeOutbound({ scopeKey: 'char:c1:chat:roomB', messages: pB, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    const rA = 'Room A streaming response prose long enough.';
    const rB = 'Room B immediate response prose long enough.';
    logs = [mkEntry(pA, 'idA', null)];
    tele.signalOutput(mkEvt(rA, 'roomA', 'a'));
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(queue.size, 1, 'Room A retry timer scheduled');

    logs = [mkEntry(pB, 'idB', 2600), mkEntry(pA, 'idA', null)];
    tele.signalOutput(mkEvt(rB, 'roomB', 'b'));
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(queue.size, 1, 'Room B resolving must NOT cancel Room A retry timer');

    logs = [mkEntry(pB, 'idB', 2600), mkEntry(pA, 'idA', 7400)];
    await flushAll();
    const hits = await badgeHits(store);
    assert.equal(hits.a, 74);
    assert.equal(hits.b, 26);
    tele.dispose();
  }
});

test('v0.6.1-A: 12-chapter <1>..<12> renumbering triggers cutoff, preserves byte-exact emitted tags across 12 turns + rollover, and respects genuine edits', async () => {
  const { rawMessagesHash } = await import('../src/scope.js');
  const buildReq = (t, prev, editMemo = '') => {
    const u = `u${13 + t}`;
    const seq = Array.from({ length: 12 + t }, (_, i) => [`u${i + 1}`, `a${i + 1}`])
      .flat()
      .concat(u);
    const ids = new Set(seq);
    const hist = Array.from({ length: 12 }, (_, i) => {
      const memo = `a${t + i + 1}`;
      const body = `chapter ${memo} `.padEnd(11000, 'x') + (memo === editMemo ? ' EDITED' : '');
      return bot(`<${i + 1} date="2026-01-01"> ${body}`, { memo, removable: true });
    });
    const raw = [sys('s'.repeat(89597)), ...hist, usr(`write ${u}`, { memo: u, removable: true })];
    return {
      scopeKey: 'v061-renum',
      currRawMessages: raw,
      prevScopeState: prev,
      hostContextBudget: 270_000,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        chatIdToIndex: new Map(seq.map((id, idx) => [id, idx])),
        disabledChatIds: new Set(),
        storeMessageCount: ids.size,
        lastActiveUserData: raw.at(-1).content,
        lastActiveUserChatId: u,
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        tailOptimizationEnabled: false,
        dynamicLorebookIsolation: false,
      },
      apiKey: 'sk-or-v1-test',
      nowMs: 100_000 + t * 60_000,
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
    };
  };

  let prev = null;
  let lastMsgs = null;
  for (let t = 0; t <= 11; t += 1) {
    const req = buildReq(t, prev);
    const rawCopy = structuredClone(req.currRawMessages);
    const res = await processRequestTurn(req);
    assert.deepEqual(req.currRawMessages, rawCopy, 'currRawMessages must never be mutated');
    const cmp = compareOutboundPrefix(lastMsgs, res.messages);
    const tags = res.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => Number(/^<(\d+)/.exec(m.content)[1]));

    if (t === 0) {
      assert.deepEqual(tags, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    } else if (t === 1) {
      assert.equal(res.reason, 'history_cutoff');
      assert.deepEqual(res.nextScopeState.historyCutoff, { key: 'id:a10', pinned: 0, chapters: true });
      assert.deepEqual(tags, [10, 11, 12, 13]);
    } else if (t >= 2 && t <= 9) {
      assert.equal(res.prefixPreserved, true, `turn ${t} must stay append-only`);
      assert.ok(cmp.prefixCharPct > 90, `turn ${t} prefixCharPct must exceed 90%, got ${cmp.prefixCharPct}`);
      assert.equal(tags[0], 10);
      assert.equal(tags.at(-1), 12 + t);
      assert.deepEqual(res.messages.slice(0, lastMsgs.length - 1), lastMsgs.slice(0, -1));
    } else if (t === 10) {
      // Anchor a10 rolled out of 12-chapter window -> clean rollover cutoff to a19!
      assert.equal(res.reason, 'history_cutoff');
      assert.deepEqual(res.nextScopeState.historyCutoff, { key: 'id:a19', pinned: 0, chapters: true });
      assert.deepEqual(tags, [19, 20, 21, 22]);
    } else if (t === 11) {
      assert.equal(res.prefixPreserved, true);
      assert.ok(cmp.prefixCharPct > 90);
      assert.deepEqual(tags, [19, 20, 21, 22, 23]);
    }

    if (t >= 1) {
      assert.equal(res.nextScopeState.lastRawHash, rawMessagesHash(req.currRawMessages));
      const replay = await processRequestTurn({ ...req, prevScopeState: res.nextScopeState });
      assert.deepEqual(replay.messages, res.messages, `turn ${t} identical replay must match`);
    }

    // Genuine body edit on a11 must reject renumbering projection and preserve edited content!
    if (t === 1 || t === 3) {
      const edited = await processRequestTurn(buildReq(t, prev, 'a11'));
      if (t === 1) assert.equal(edited.nextScopeState.historyCutoff, null);
      assert.ok(edited.messages.some((m) => m.memo === 'a11' && m.content.endsWith(' EDITED')));
    }

    prev = structuredClone(res.nextScopeState);
    lastMsgs = res.messages;
  }
});

test('v0.6.1-B: reload-safe prefixCharPct from prevScopeState and singleton text-part wire normalization', async () => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  // 1. Cold-start telemetry hydrates previousOutbound from prevScopeState.frozenSentPrefix
  const sysMsg = sys('World lore '.repeat(200));
  const turn1Msgs = [sysMsg, usr('Turn 1 question', { memo: 'u1', removable: true })];
  const r1 = await processRequestTurn({
    scopeKey: 'reload-scope',
    currRawMessages: turn1Msgs,
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    liveChatMessageIds: new Set(['u1']),
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    nowMs: 100_000,
  });
  const turn2Msgs = [
    sysMsg,
    usr('Turn 1 question', { memo: 'u1', removable: true }),
    bot('Turn 1 reply body.', { memo: 'a1', removable: true }),
    usr('Turn 2 question', { memo: 'u2', removable: true }),
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'reload-scope',
    currRawMessages: turn2Msgs,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    liveChatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    nowMs: 160_000,
  });

  // Brand-new telemetry instance (simulating mobile page reload -> empty in-memory previousOutbound)
  const coldTele = createCacheTelemetry({ api: {}, storage: createStorage({}) });
  const obs = coldTele.observeOutbound({
    scopeKey: 'reload-scope',
    messages: r2.messages,
    outcome: r2.outcome,
    settings: DEFAULT_SETTINGS,
    prevScopeState: r1.nextScopeState,
  });
  const expectedCmp = compareOutboundPrefix(r1.messages, r2.messages);
  assert.deepEqual(obs.outbound, expectedCmp);
  assert.ok(obs.outbound.prefixCharPct > 95);

  // 2. Singleton text content-part wrapper [{ type: 'text', text, cache_control }] matches string content cleanly
  const bigSysA = sys('A'.repeat(44800));
  const bigSysB = sys('B'.repeat(44847));
  const mergedText = `${bigSysA.content}\n\n${bigSysB.content}`;
  assert.equal(mergedText.length, 89649);
  const store = createStorage({});
  let logs = [];
  const api = { getFetchLogs: async () => logs, requestPluginPermission: async () => true };
  const tele = createCacheTelemetry({ api, storage: store, nowFn: () => 200_000 });
  await tele.requestPermission();

  const emitted = [bigSysA, bigSysB, usr('Prompt message long enough for test.')];
  tele.observeOutbound({ scopeKey: 'wire-norm', messages: emitted, outcome: 'relocated', settings: DEFAULT_SETTINGS });
  logs = [
    {
      url: 'https://proxy.example/v1/chat/completions',
      status: 200,
      body: JSON.stringify({
        model: 'google/gemini-4-neon',
        messages: [
          { role: 'system', content: [{ type: 'text', text: mergedText, cache_control: { type: 'ephemeral' } }] },
          emitted[2],
        ],
      }),
      response: JSON.stringify({
        id: 'wire-ok-1',
        model: 'google/gemini-4-neon',
        usage: { prompt_tokens: 80000, prompt_tokens_details: { cached_tokens: 72000 } },
      }),
    },
  ];
  const scanRes = await tele.scanNow();
  assert.equal(scanRes.matched, 1);
  const logEntry = (await store.getLogs())[0].details;
  assert.equal(logEntry.emittedToWireFirstDiff, null, 'singleton text wrapper must not trigger false content_diff');
  assert.equal(logEntry.wirePinCount, 1);
  tele.dispose();
});

test('v0.6.1-C: live DOM badges, sibling placement, remounts, room isolation, mobile toggle and hydration', async () => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  // Faithful RisuAI/PocketRisu v3 SafeDocument / SafeElement / SafeClassArray / MutationObserver mock
  function createMockRootDom(initialWidth = 1280) {
    let viewportWidth = initialWidth;
    const chatRows = new Map(); // chatId -> { wrapper, chatText | null }
    const observers = new Set();
    let listenerSeq = 0;
    const activeListeners = new Map(); // id -> { el, type, fn }
    const distinctBridgeCallbacks = new Set();
    const textWrites = [];

    const makeSafeEl = (tag) => {
      const attrs = new Map();
      const listeners = new Map(); // id -> { type, fn }
      const el = {
        tag,
        text: '',
        styleCss: '',
        children: [],
        parent: null,
        async getParent() {
          return el.parent;
        },
        async setAttribute(name, val) {
          if (!String(name).startsWith('x-')) {
            throw new Error(`SafeElement only allows x- attributes, got: ${name}`);
          }
          attrs.set(name, String(val));
        },
        async getAttribute(name) {
          if (!String(name).startsWith('x-')) return null;
          return attrs.has(name) ? attrs.get(name) : null;
        },
        async setStyleAttribute(css) {
          el.styleCss = String(css);
        },
        async setTextContent(txt) {
          el.text = String(txt);
          textWrites.push(el.text);
        },
        async addEventListener(type, fn) {
          listenerSeq += 1;
          distinctBridgeCallbacks.add(fn);
          const id = `l-${listenerSeq}`;
          listeners.set(id, { type, fn });
          activeListeners.set(id, { el, type, fn });
          return id;
        },
        async removeEventListener(type, id) {
          const rec = listeners.get(id);
          if (rec && rec.type === type) {
            listeners.delete(id);
            activeListeners.delete(id);
          }
        },
        async trigger(type) {
          for (const rec of [...listeners.values()]) {
            if (rec.type === type) await rec.fn({});
          }
        },
        async appendChild(child) {
          child.parent = el;
          el.children.push(child);
        },
        async remove() {
          if (el.parent) {
            el.parent.children = el.parent.children.filter((c) => c !== el);
            el.parent = null;
          }
        },
        async querySelector(sel) {
          const m = /^\[x-jc-badge="([^"]+)"\]$/.exec(sel);
          if (m) {
            return el.children.find((c) => c._rawAttr('x-jc-badge') === m[1]) || null;
          }
          return null;
        },
        _rawAttr(name) {
          return attrs.get(name) ?? null;
        },
      };
      return el;
    };

    const mountMessage = (chatId, { editing = false } = {}) => {
      const wrapper = makeSafeEl('div');
      const chatText = editing ? null : makeSafeEl('div');
      if (chatText) {
        chatText.parent = wrapper;
        wrapper.children.push(chatText);
      }
      chatRows.set(chatId, { wrapper, chatText });
      return { wrapper, chatText };
    };

    const rootDoc = {
      async querySelector(sel) {
        if (sel === 'body') {
          return { async getBoundingClientRect() { return { width: viewportWidth, height: 800 }; } };
        }
        const mText = /^\.risu-chat\[data-chat-id="([^"]+)"\]\s+\.chattext$/.exec(sel);
        if (mText) return chatRows.get(mText[1])?.chatText || null;
        const mBadge = /^\.risu-chat\[data-chat-id="([^"]+)"\]\s+\[x-jc-badge="([^"]+)"\]$/.exec(sel);
        if (mBadge) {
          return (
            chatRows
              .get(mBadge[1])
              ?.wrapper.children.find((c) => c._rawAttr('x-jc-badge') === mBadge[2]) || null
          );
        }
        return null;
      },
      // Returns a remote SafeClassArray (NOT a native JS Array!) matching upstream RisuAI/PocketRisu
      async querySelectorAll(sel) {
        const out = [];
        if (sel === '[x-jc-badge]') {
          for (const row of chatRows.values()) {
            for (const ch of row.wrapper.children) {
              if (ch._rawAttr('x-jc-badge')) out.push(ch);
            }
          }
        }
        return {
          async length() {
            return out.length;
          },
          async at(i) {
            return out.at(i);
          },
        };
      },
      async createElement(tag) {
        return makeSafeEl(tag);
      },
    };

    const createMutationObserver = async (cb) => {
      const obs = {
        active: false,
        cb,
        async observe() {
          obs.active = true;
          observers.add(obs);
        },
        async disconnect() {
          obs.active = false;
          observers.delete(obs);
        },
      };
      return obs;
    };

    return {
      rootDoc,
      createMutationObserver,
      mountMessage,
      setWidth(w) { viewportWidth = w; },
      fireMutations() {
        for (const o of observers) {
          if (o.active) o.cb([]);
        }
      },
      observerCount: () => observers.size,
      activeListenerCount: () => activeListeners.size,
      distinctBridgeCallbackCount: () => distinctBridgeCallbacks.size,
      textWrites,
      getRow(chatId) {
        return chatRows.get(chatId) || null;
      },
      getBadgeEl(chatId) {
        return chatRows.get(chatId)?.wrapper.children.find((c) => c._rawAttr('x-jc-badge') === chatId) || null;
      },
    };
  }

  // 1. Startup permission race (prompt must NOT emit duplicate static HTML), PC nowrap sibling mounting,
  // Mobile 5s auto-peek + tap toggle, zero listener leaks across 5 remounts, SafeClassArray disable/dispose cleanup!
  {
    const dom = createMockRootDom(1280);
    const local = new Map();
    const plugin = new Map();
    let logs = [];
    const timers = [];
    let currentChatId = 'r1';
    const api = {
      pluginStorage: makeMapDriver(plugin),
      getLocalPluginStorage: async () => makeMapDriver(local),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacterFromIndex: async (charIdx) => (charIdx === 0 ? { chaId: 'c1' } : null),
      getChatFromIndex: async (charIdx, chatIdx) =>
        charIdx === 0 && chatIdx === 0 ? { id: currentChatId } : null,
      requestPluginPermission: async () => true,
      getFetchLogs: async () => logs,
      getRootDocument: async () => dom.rootDoc,
      createMutationObserver: dom.createMutationObserver,
    };
    const store = createStorage(api);
    const tele = createCacheTelemetry({
      api,
      storage: store,
      nowFn: () => 300_000,
      scheduleFn: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimerFn: (entry) => {
        if (entry) entry.cleared = true;
      },
    });
    await tele.requestPermission();

    const prompt = [sys('World rules '.repeat(6)), usr('Question 1 '.repeat(4))];
    dom.mountMessage('msg-pc-1');
    tele.observeOutbound({ scopeKey: 'char:c1:chat:r1', messages: prompt, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs = [
      {
        url: 'https://proxy.example/v1/chat/completions',
        status: 200,
        body: JSON.stringify({ model: 'google/gemini-4-neon', messages: prompt }),
        response: JSON.stringify({
          id: 'dom-pc-1',
          model: 'google/gemini-4-neon',
          usage: { prompt_tokens: 125431, prompt_tokens_details: { cached_tokens: 110026 } },
        }),
      },
    ];
    const replyText = 'PC 응답 문장입니다. 딥플 상태창이 뒤에 붙어도 관계없습니다.';
    tele.signalOutput(
      { char: { chaId: 'c1' }, chat: { id: 'r1', message: [{ role: 'char', chatId: 'msg-pc-1', data: replyText }] }, messageIndex: 0 },
      0
    );
    await tele.waitForIdle();

    assert.equal(tele.getStatus().domPermissionState, 'prompt');
    assert.equal(dom.getBadgeEl('msg-pc-1'), null);

    assert.equal(await tele.requestDomPermission(), true);
    assert.equal(dom.observerCount(), 1);

    const pcRow = dom.getRow('msg-pc-1');
    const pcBadge = dom.getBadgeEl('msg-pc-1');
    assert.equal(pcBadge?.tag, 'span');
    assert.equal(pcRow.chatText.children.length, 0, 'badge must mount as sibling of .chattext, NOT inside .chattext');
    assert.equal(pcBadge.parent, pcRow.wrapper);
    assert.equal(pcBadge.text, '[JC] 캐싱율 87.7% , 프리픽스 기준턴, 캐시토큰 110,026t/총토큰 125,431t');
    assert.ok(pcBadge.styleCss.includes('white-space:nowrap'), 'PC badge must stay single-line nowrap');
    assert.ok(pcBadge.styleCss.includes('margin:8px auto 0 0'), 'badge must be left-bottom aligned');

    // Edit mode (.chattext absent): badge skipped cleanly
    dom.mountMessage('msg-edit-skip', { editing: true });
    await tele.reconcileDomBadges();
    assert.equal(dom.getBadgeEl('msg-edit-skip'), null);

    // Switch to Mobile (390px) for Turn 2: 5s auto-peek -> auto-collapse -> tap toggle -> 5 remounts (ZERO listener leaks!)
    dom.setWidth(390);
    dom.mountMessage('msg-mob-2');
    const prompt2 = [...prompt, bot(replyText), usr('Question 2 '.repeat(4))];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:r1', messages: prompt2, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs.unshift({
      url: 'https://proxy.example/v1/chat/completions',
      status: 200,
      body: JSON.stringify({ model: 'google/gemini-4-neon', messages: prompt2 }),
      response: JSON.stringify({
        id: 'dom-mob-2',
        model: 'google/gemini-4-neon',
        usage: { prompt_tokens: 100000, prompt_tokens_details: { cached_tokens: 92000 } },
      }),
    });
    timers.length = 0;
    tele.signalOutput(
      { char: { chaId: 'c1' }, chat: { id: 'r1', message: [{ role: 'char', chatId: 'msg-mob-2', data: '모바일 응답 문장입니다.' }] }, messageIndex: 0 },
      0
    );
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));

    const mobBadge = dom.getBadgeEl('msg-mob-2');
    assert.ok(mobBadge, 'Mobile DOM badge must mount immediately');
    assert.ok(mobBadge.text.startsWith('[JC] 캐싱율 92%'));
    assert.ok(mobBadge.styleCss.includes('white-space:normal'));
    const peekTimer = timers.find((t) => !t.cleared && t.ms === 5000);
    assert.ok(peekTimer, '5000ms mobile auto-collapse timer must be scheduled');

    await peekTimer.fn();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(mobBadge.text, '[JC]', 'mobile badge must collapse to [JC] after 5 seconds');

    await mobBadge.trigger('click');
    assert.ok(mobBadge.text.startsWith('[JC] 캐싱율 92%'));
    await mobBadge.trigger('click');
    assert.equal(mobBadge.text, '[JC]');

    // 5 consecutive Svelte remounts -> ZERO listener leaks (still 1 per active badge = 2 total for pc-1 + mob-2!)
    for (let i = 0; i < 5; i += 1) {
      dom.mountMessage('msg-mob-2');
      await tele.reconcileDomBadges();
    }
    assert.equal(dom.getBadgeEl('msg-mob-2')?.text, '[JC]');
    assert.equal(dom.activeListenerCount(), 2, 'remounting 5 times must not leak click listeners');
    assert.equal(dom.distinctBridgeCallbackCount(), 2, 'remounting 5 times must reuse bridge click callbacks');

    // Breakpoint resize mobile -> desktop while collapsed: clicking expands to PC one-line nowrap!
    dom.setWidth(1200);
    await dom.getBadgeEl('msg-mob-2').trigger('click');
    assert.ok(dom.getBadgeEl('msg-mob-2').text.startsWith('[JC] 캐싱율 92%'));
    assert.ok(dom.getBadgeEl('msg-mob-2').styleCss.includes('white-space:nowrap'));

    // Cross-room branched chatId collision: same chatId 'msg-mob-2' in room 'r2' (50%) must NOT ping-pong writes!
    const promptR2 = [sys('Branch room 2 system '.repeat(5)), usr('Branch question '.repeat(4))];
    tele.observeOutbound({ scopeKey: 'char:c1:chat:r2', messages: promptR2, outcome: 'relocated', settings: DEFAULT_SETTINGS });
    logs.unshift({
      url: 'https://proxy.example/v1/chat/completions',
      status: 200,
      body: JSON.stringify({ model: 'google/gemini-4-neon', messages: promptR2 }),
      response: JSON.stringify({
        id: 'dom-r2',
        model: 'google/gemini-4-neon',
        usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 5000 } },
      }),
    });
    tele.signalOutput(
      { char: { chaId: 'c1' }, chat: { id: 'r2', message: [{ role: 'char', chatId: 'msg-mob-2', data: '브랜치 2 응답' }] }, messageIndex: 0 },
      0
    );
    await tele.waitForIdle();
    await new Promise((r) => setTimeout(r, 0));
    const writesBefore = dom.textWrites.length;
    await tele.reconcileDomBadges();
    await tele.reconcileDomBadges();
    assert.equal(dom.textWrites.length, writesBefore, 'repeated reconcile must make ZERO alternating writes');
    assert.ok(dom.getBadgeEl('msg-mob-2').text.startsWith('[JC] 캐싱율 92%'), 'active room r1 keeps its 92% badge');

    // Switch active room to r2 -> shows r2's 50% badge cleanly!
    currentChatId = 'r2';
    await tele.reconcileDomBadges();
    assert.ok(dom.getBadgeEl('msg-mob-2').text.startsWith('[JC] 캐싱율 50%'), 'switched room r2 shows its 50% badge');

    // Disabling showResponseBadge removes all badges via SafeClassArray and disconnects observer!
    tele.configure({ ...DEFAULT_SETTINGS, showResponseBadge: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dom.getBadgeEl('msg-mob-2'), null, 'SafeClassArray cleanup must remove badge on disable');
    assert.equal(dom.observerCount(), 0, 'observer must disconnect when badges disabled');
    assert.equal(dom.activeListenerCount(), 0, 'all click listeners must be removed on disable');

    // Re-enabling reconnects observer and restores badge, then dispose() awaits full cleanup!
    tele.configure({ ...DEFAULT_SETTINGS, showResponseBadge: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dom.observerCount(), 1);
    assert.ok(dom.getBadgeEl('msg-mob-2'));

    await tele.dispose();
    assert.equal(dom.getBadgeEl('msg-mob-2'), null);
    assert.equal(dom.observerCount(), 0);
    assert.equal(dom.activeListenerCount(), 0);
  }

  // 2. Slow hydration with two identical status windows and a host missing getParent().
  {
    const dom = createMockRootDom();
    const status = '<status>\nLocation: Central Station\nWeather: Clear skies today\n</status>';
    const one = dom.mountMessage('one');
    const two = dom.mountMessage('two');
    one.chatText.text = 'First scene.\n' + status;
    two.chatText.text = 'Other scene.\n' + status;
    const unsupported = dom.mountMessage('unsupported');
    delete unsupported.chatText.getParent;
    const savedBadges = [
      {
        badgeId: 'prev:1',
        msgKey: 'm:abc',
        chatId: 'one',
        evidence: 'reported',
        permission: 'granted',
        hitPct: 84.5,
        prefixPct: 96.2,
        cachedTokens: 42250,
        promptTokens: 50000,
      },
      { chatId: 'unsupported', hitPct: 10 },
    ];
    let resolveLoad;
    let loads = 0;
    const loading = new Promise((resolve) => { resolveLoad = resolve; });
    const tele = createCacheTelemetry({
      api: { getRootDocument: () => dom.rootDoc },
      storage: { getResponseBadges() { loads++; return loading; } },
    });
    const ready = tele.requestDomPermission();
    await Promise.resolve();
    const again = tele.reconcileDomBadges();
    resolveLoad(savedBadges);
    await Promise.all([ready, again]);
    await new Promise(setImmediate);
    assert.equal(loads, 1);
    assert.equal(one.chatText.text, 'First scene.\n' + status);
    assert.equal(two.chatText.text, 'Other scene.\n' + status);
    assert.equal(dom.getBadgeEl('one')?.text, formatResponseBadgeLabel(savedBadges[0]));
    assert.equal(dom.getBadgeEl('two'), null);
    assert.equal(unsupported.chatText.children.length, 0);
    assert.equal(dom.getBadgeEl('unsupported'), null);
    assert.equal(dom.activeListenerCount(), 1);
    await tele.dispose();
  }
});

function chapterText062(n, memo, paired) {
  const body = 'private ' + memo + ' | 3 turns ago | ' + 'x'.repeat(3000);
  return ' \n<' + n + ' date="2025-05-14"> \n' + body + '\n' + (paired ? '</' + n + '>' : '') + ' \t';
}

function chapterReq062(t, prev, base = 1, paired = true) {
  const u = 'u' + (t + 13);
  const seq = Array.from({ length: t + 12 }, (_, i) => ['u' + (i + 1), 'a' + (i + 1)]).flat().concat(u);
  const ids = new Set(seq);
  const hist = Array.from({ length: 12 }, (_, i) => {
    const memo = 'a' + (t + i + 1);
    return bot(chapterText062(base + i, memo, paired), { memo, removable: true });
  });
  const user = usr('write ' + u, { memo: u, removable: true });
  return {
    scopeKey: 'v062-chapters',
    currRawMessages: [sys('World rules'), ...hist, user],
    prevScopeState: prev,
    hostContextBudget: 270_000,
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    chatMeta: {
      allChatIds: ids,
      chatIdToIndex: new Map(seq.map((id, i) => [id, i])),
      disabledChatIds: new Set(),
      storeMessageCount: ids.size,
      lastActiveUserData: user.content,
      lastActiveUserChatId: u,
    },
    settings: {
      ...DEFAULT_SETTINGS,
      debugLogging: true,
      tailOptimizationEnabled: false,
      dynamicLorebookIsolation: false,
    },
    apiKey: 'sk-or-v1-test',
    nowMs: 100_000 + t * 60_000,
  };
}

test('v0.6.2-A: four ordinal modes, paired and open-only, continuity, rollover and replay', async () => {
  const { rawMessagesHash } = await import('../src/scope.js');
  for (const [ord, base] of [['one', 1], ['zero', 0], ['neg1', -12], ['neg0', -11]]) {
    for (const paired of [false, true]) {
      let prev = null;
      let last = null;
      for (let t = 0; t < 12; t += 1) {
        const req = chapterReq062(t, prev, base, paired);
        const raw = structuredClone(req.currRawMessages);
        const result = await processRequestTurn(req);
        const state = result.nextScopeState;
        const first = t === 0 ? 1 : t < 10 ? 10 : 19;
        const expected = Array.from({ length: t + 13 - first }, (_, i) => {
          const id = first + i;
          return chapterText062(base + id - 1, 'a' + id, paired);
        });
        const actual = result.messages.filter((m) => m.role === 'assistant').map((m) => m.content);
        assert.deepEqual(actual, expected, [ord, paired, t].join('/'));
        assert.equal(state.lastRawHash, rawMessagesHash(raw));
        assert.equal(result.diag?.cutoffDiag?.proj, undefined);
        if (t === 0) {
          assert.equal(state.historyCutoff, null);
        } else {
          const anchor = { key: 'id:a' + first, pinned: 0, chapters: true };
          if (ord !== 'one') anchor.ord = ord;
          assert.deepEqual(state.historyCutoff, anchor);
          if (t === 1 || t === 10) {
            assert.equal(result.reason, 'history_cutoff');
          } else {
            assert.equal(result.prefixPreserved, true);
            assert.deepEqual(result.messages.slice(0, last.length - 1), last.slice(0, -1));
          }
        }
        const replay = await processRequestTurn({ ...req, prevScopeState: structuredClone(state) });
        assert.deepEqual(replay.messages, result.messages);
        assert.deepEqual(req.currRawMessages, raw);
        last = result.messages;
        prev = structuredClone(state);
      }
    }
  }
});

test('v0.6.2-B: reject non-ordinal changes with exact zero-PII projection diagnostics', async () => {
  const { projectHistory, rawMessagesHash } = await import('../src/scope.js');
  const baseline = (await processRequestTurn(chapterReq062(0, null))).nextScopeState;
  const fresh = () => chapterReq062(1, structuredClone(baseline));
  const check = (req, expected) => {
    const { currRawMessages: raw, prevScopeState: prev, chatMessageIds: ids, chatMeta: meta } = req;
    const original = structuredClone(raw);
    const view = projectHistory(raw, raw, prev, ids, meta, 270_000, true, rawMessagesHash(raw));
    assert.equal(view.state.historyCutoff, null);
    assert.deepEqual(view.cutoffDiag?.proj, expected);
    assert.deepEqual(view.clean, original);
    assert.deepEqual(raw, original);
  };

  const zero = (await processRequestTurn(chapterReq062(0, null, 0))).nextScopeState;
  for (const bad of ['2', '-0', '01', '+1', '1 ']) {
    const req = bad === '-0' ? chapterReq062(1, structuredClone(zero), 0) : fresh();
    const m = req.currRawMessages[1];
    m.content = m.content.replace(/<\/\d+>/, '</' + bad + '>');
    const off = m.content.indexOf('</') + 2 + (bad === '1 ' ? 1 : 0);
    check(req, { stop: 'close', ch: 1, off, tailDiff: true });
  }
  const mixed = fresh();
  mixed.currRawMessages[3].content = chapterText062(-3, 'a4', true);
  check(mixed, { stop: 'sequence', ch: 3 });
  check(chapterReq062(1, structuredClone(baseline), 0), { stop: 'mode', ch: 1 });

  for (const [from, to, stop] of [
    ['5-05', '6-05', 'attributes'],
    ['3 turns ago', '4 turns ago', 'body'],
    ['private', 'edited', 'body'],
    ['\t', ' ', 'body'],
  ]) {
    const req = fresh();
    const m = req.currRawMessages[3];
    m.content = m.content.replace(from, to);
    const prior = baseline.lastRawMessages[4].content;
    const expected = {
      stop, ch: 3, off: prior.indexOf(from),
      prevLen: prior.length, currLen: prior.length + to.length - from.length,
      tailDiff: from === '\t',
    };
    check(req, expected);
    const original = structuredClone(req.currRawMessages);
    const result = await processRequestTurn(req);
    assert.deepEqual(result.diag?.cutoffDiag?.proj, expected);
    assert.ok(result.messages.some((x) => x.memo === m.memo && x.content === m.content));
    assert.deepEqual(req.currRawMessages, original);
    req.settings.debugLogging = false;
    const quiet = await processRequestTurn(req);
    assert.equal(quiet.diag?.cutoffDiag, undefined);
  }

  const duplicate = fresh();
  duplicate.currRawMessages[3].memo = 'a3';
  check(duplicate, { stop: 'duplicate', ch: 3 });
  const reordered = fresh();
  reordered.currRawMessages[12].memo = 'a1';
  check(reordered, { stop: 'memo', ch: 12 });
  const deleted = fresh();
  deleted.currRawMessages.splice(3, 1);
  deleted.chatMessageIds.delete('a4');
  deleted.chatMeta.chatIdToIndex.delete('a4');
  check(deleted, { stop: 'missing', ch: 4 });
  const disabled = fresh();
  disabled.chatMeta.disabledChatIds.add('a4');
  check(disabled, { stop: 'disabled', ch: 4 });
  const named = fresh();
  named.currRawMessages[3].name = 'private-name';
  check(named, { stop: 'name', ch: 3 });
  const parts = fresh();
  parts.currRawMessages[3].parts = [{ text: 'private-metadata' }];
  check(parts, { stop: 'metadata', ch: 3 });
});

function makeUsageEntry(id, messages) {
  return {
    url: 'https://proxy.example/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ messages }),
    response: JSON.stringify({
      id,
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 70 } },
    }),
  };
}

async function matchFixture(t, logs = []) {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const storage = createStorage({});
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage,
    nowFn: () => 50000,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();
  const messages = [sys('private-system'.repeat(4)), usr('private-user'.repeat(4))];
  tele.observeOutbound({ scopeKey: 'private-room', messages });
  const latest = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return (await storage.getLogs())[0].details;
  };
  return { logs, tele, messages, latest, storage };
}

test('unscoped output records usage and stats without persisting a badge', async (t) => {
  for (const [trigger, delay] of [['after_request', 0], ['script_output', 600]]) {
    const { logs, tele, messages, storage } = await matchFixture(t);
    logs.push(makeUsageEntry(trigger, messages));
    tele.signalOutput(null, delay, { trigger });
    await new Promise(setImmediate);
    await tele.waitForIdle();
    const usage = (await storage.getLogs()).filter((l) => l.event === 'response.cache_usage');
    assert.equal(usage.length, 1);
    assert.equal(usage[0].details.hitPct, 70);
    const stats = await storage.getStats();
    assert.equal(stats.serverUsageCount, 1);
    assert.equal(stats.serverCachedTokens, 70);
    assert.equal(tele.getStatus().badgeCount, 0);
    assert.deepEqual(await storage.getResponseBadges(), []);
  }
});

test('unavailable scans count only fixed body categories, filters and in-window candidates', async (t) => {
  const old = makeUsageEntry('old', [usr('private')]);
  const { logs, tele, messages, latest } = await matchFixture(t, [old]);
  logs.unshift(
    { url: 'https://private/api/alpha/decisions' },
    { status: 403 },
    { body: { input: 'private' } },
    { body: '{"prompt_chat":"private"}' },
    { body: ' ' },
    { body: { private: 'private' } },
    { body: { messages } },
    { ...makeUsageEntry('stale', messages), timestamp: 40000 }
  );
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  const d = await latest();
  assert.equal(d.reason, 'stream_pending');
  assert.deepEqual(d.matchDiag, {
    total: 9,
    skippedOwn: 1,
    skippedHttp: 1,
    skippedSeen: 1,
    skippedPending: 1,
    parsedWire: 3,
    unparsed: { total: 4, input: 1, prompt_chat: 1, empty: 1, other: 1 },
    timePass: 0,
    attAnchors: 2,
    maxOverlap: 0,
    wireShapes: [['openai', 2, 1]],
    trigger: 'after_request',
  });
});

for (const [name, wire, timestamp, pending] of [
  ['no shared anchors', () => [sys('unrelated'.repeat(4)), usr('different'.repeat(4))], 50000, false],
  ['an out-of-window exact match', (m) => m, 40000, false],
  ['one shared anchor', ([s]) => [s, usr('different'.repeat(4))], 50000, false],
  ['two shared anchors', (m) => [...m, usr('different')], 50000, true],
  ['an in-window exact match', (m) => m, 50000, true],
]) {
  test(`pending wire with ${name}`, async (t) => {
    const { logs, tele, messages, latest } = await matchFixture(t);
    logs.push({ body: { messages: wire(messages) }, timestamp, response: 'Streamed Fetch' });
    const reason = pending ? 'stream_pending' : 'no_matching_fetch_log';
    assert.deepEqual(await tele.scanNow(), { ok: true, matched: 0, pending, reason });
    tele.signalOutput();
    const d = await latest();
    assert.equal(d.reason, reason);
    assert.equal(d.matchDiag.skippedPending, 1);
  });
}

test('a pending request in room A does not mark room B as streaming', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  const b = tele.observeOutbound({ scopeKey: 'char:c:chat:b', messages: [usr('room B')] });
  logs.push({ body: { messages } });
  tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'b' } });
  const d = await latest();
  assert.equal(d.attempt, b.attempt);
  assert.equal(d.reason, 'no_matching_fetch_log');
  assert.equal(tele.getStatus().lastScanReason, 'stream_pending');

  logs[0].timestamp = 40000;
  const scan = await tele.scanNow();
  assert.equal(scan.pending, false);
  assert.equal(scan.reason, 'no_matching_fetch_log');
  assert.equal(tele.getStatus().lastScanReason, scan.reason);
});

test('an anchor-only pending match leaves completed fallback eligible', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  logs.push(
    { body: { messages: [...messages, usr('summarize')] } },
    makeUsageEntry('done', [...messages, usr('continue')])
  );
  assert.deepEqual(await tele.scanNow(), { ok: true, matched: 1, pending: true, reason: 'ok' });
  assert.equal((await latest()).evidence, 'reported');
});

test('a completed retry does not mark the reserved older attempt as streaming', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  const retry = tele.observeOutbound({ scopeKey: 'private-room', messages });
  logs.push(makeUsageEntry('retry', messages), { body: { messages: [usr('unrelated')] } });
  assert.deepEqual(await tele.scanNow(), { ok: true, matched: 1, pending: false, reason: 'ok' });
  assert.equal((await latest()).attempt, retry.attempt);
  tele.signalOutput();
  const older = await latest();
  assert.equal(older.attempt, 1);
  assert.equal(older.reason, 'no_matching_fetch_log');
});

test('a finalized Gemini tie still blocks fallback on rescan but allows an exact match', async (t) => {
  const { logs, tele, messages, latest, storage } = await matchFixture(t);
  const emit = (messages) => tele.observeOutbound({ scopeKey: 'private-room', messages });
  emit(messages); // Retry the fixture's first request.
  const reply = 'Shared assistant response before the retry';
  const question = 'Shared user question for both attempts';
  const tail = [bot(reply), usr(question)];
  emit([sys('Original'), ...tail]);
  emit([sys('Reroll'), ...tail]);
  const wire = (systemInstruction) => ({
    body: {
      systemInstruction,
      contents: [
        { role: 'model', parts: [{ text: reply }] },
        { role: 'user', parts: [{ text: question }] },
      ],
    },
    response: { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 70 } },
  });

  logs.push(wire('Edited'));
  tele.signalOutput();
  const d = await latest();
  assert.equal(d.attempt, 4);
  assert.equal(d.reason, 'ambiguous');
  assert.equal(d.matchDiag.maxOverlap, 2);
  const rescan = await tele.scanNow();
  assert.equal(rescan.reason, 'ambiguous');
  assert.equal(rescan.matched, 0);
  assert.equal((await storage.getStats()).serverUsageCount, 0);

  for (const [label, attempt] of [['Reroll', 4], ['Original', 3]]) {
    logs.push(wire(label));
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await latest()).attempt, attempt);
  }
});

test('unparsed input_msgs counts non-message input arrays while Responses API message inputs parse cleanly', async (t) => {
  for (const withMessages of [false, true]) {
    const { logs, tele, messages, latest } = await matchFixture(t);
    const inputs = ['text', ['a', 'b'], [1, 2, 3], [usr(null)]];
    if (withMessages) inputs.push(messages, [{ type: 'reasoning' }, usr('hello')]);
    for (const input of inputs) logs.push({ body: { input } });
    tele.signalOutput();
    const diag = (await latest()).matchDiag;
    assert.equal(diag.unparsed.input, 4);
    assert.ok(!Object.hasOwn(diag.unparsed, 'input_msgs'));
    assert.equal(diag.parsedWire, withMessages ? 2 : 0);
  }
});

test('one anchor stays unmatched across retries while two still report usage', async (t) => {
  for (const count of [1, 2]) {
    const { logs, tele, messages, latest } = await matchFixture(t);
    await tele.scanNow();
    logs.push(makeUsageEntry('wire', [...messages.slice(0, count), usr('different'.repeat(5))]));
    tele.signalOutput({}, 0, { trigger: 'chat_output' });
    const d = await latest();
    if (count === 2) {
      assert.equal(d.evidence, 'reported');
      assert.ok(!Object.hasOwn(d, 'matchDiag'));
    } else {
      assert.equal(d.reason, 'no_matching_fetch_log');
      assert.equal(d.matchDiag.trigger, 'chat_output');
      assert.equal(d.matchDiag.maxOverlap, 1);
      assert.equal(d.matchDiag.timePass, 1);
      assert.equal(d.matchDiag.skippedSeen, 0);
      assert.deepEqual(d.matchDiag.wireShapes, [['openai', 2, 1]]);
    }
  }
});

test('manual match without usage includes diagnostics from the matching scan', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  logs.push({ body: { messages }, response: { id: 'no-usage' } });
  assert.equal((await tele.scanNow()).matched, 1);
  const d = await latest();
  assert.equal(d.evidence, 'unavailable');
  assert.equal(d.matchDiag.trigger, 'manual');
  assert.equal(d.matchDiag.maxOverlap, 2);
  assert.deepEqual(d.matchDiag.wireShapes, []);
});

test('v0.6.2-C: pinSegs and wirePinSegs use 1-based message positions and are omitted when empty', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const cache_control = { type: 'ephemeral' };
  const plain = [sys('Rules'), sys('Lore'), usr('Question')];
  const pinned = [
    sys('Rules', { cachePoint: true }),
    plain[1],
    usr([{ type: 'text', text: 'Question', cache_control }]),
  ];
  const moved = [plain[0], sys('Lore', { cache_control }), usr('Next question')];

  for (const previous of [null, pinned]) {
    const cmp = compareOutboundPrefix(previous, pinned);
    assert.deepEqual(cmp.pinSegs, [1, 3]);
    assert.equal(cmp.pinCount, 2);
    assert.equal(cmp.pinMoved, false);
  }
  const changed = compareOutboundPrefix(pinned, moved);
  assert.deepEqual(changed.pinSegs, [2]);
  assert.equal(changed.pinCount, 1);
  assert.equal(changed.pinMoved, true);
  for (const [previous, pinMoved] of [[null, false], [plain, false], [pinned, true], [moved, true]]) {
    const cmp = compareOutboundPrefix(previous, plain);
    assert.equal(Object.hasOwn(cmp, 'pinSegs'), false);
    assert.equal(cmp.pinCount, 0);
    assert.equal(cmp.pinMoved, pinMoved);
  }

  const logs = [];
  const storage = createStorage({});
  const tele = createCacheTelemetry({ api: { getFetchLogs: async () => logs }, storage });
  t.after(() => tele.dispose());
  await tele.requestPermission();
  for (const [id, emitted, wire] of [['added', plain, pinned], ['removed', pinned, plain]]) {
    tele.observeOutbound({ scopeKey: 'pins', messages: emitted });
    logs.unshift(makeUsageEntry(id, wire));
    assert.equal((await tele.scanNow()).matched, 1);
  }
  const usage = (await storage.getLogs()).filter((log) => log.event === 'response.cache_usage');
  assert.equal(usage.length, 2);
  const [removed, added] = usage.map((log) => log.details);
  assert.deepEqual(added.wirePinSegs, [1, 3]);
  assert.equal(added.wirePinCount, 2);
  assert.equal(Object.hasOwn(removed, 'wirePinSegs'), false);
  assert.equal(removed.wirePinCount, 0);
});

test('v0.6.2-D: late usage on collapsed mobile pills', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const emerald = 'rgba(52,211,153,0.55)';
  const slate = 'rgba(148,163,184,0.45)';
  for (const collapse of ['tap', 'timeout']) {
    let width = 390;
    let mounted = null;
    const host = {
      async querySelector() { return mounted; },
      async appendChild(el) { mounted = el; },
    };
    const doc = {
      async querySelector(sel) {
        if (sel === 'body') return { getBoundingClientRect: () => ({ width }) };
        if (sel === '.risu-chat[data-chat-id="late"] .chattext') return { getParent: () => host };
        return null;
      },
      async createElement() {
        const attrs = new Map();
        return {
          async getAttribute(key) { return attrs.get(key); },
          async setAttribute(key, value) { attrs.set(key, value); },
          async setStyleAttribute(css) { this.css = css; },
          async setTextContent(text) { this.text = text; },
          async addEventListener(type, fn) { this[type] = fn; },
        };
      },
    };
    const logs = [];
    const timers = new Map();
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs, getRootDocument: async () => doc },
      scheduleFn(fn, ms) { timers.set(ms, fn); return ms; },
      clearTimerFn(ms) { timers.delete(ms); },
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    const scopeKey = 'char:c1:chat:r1';
    const first = [sys('World rules'), usr('First question')];
    tele.observeOutbound({ scopeKey, messages: first });
    logs.unshift(makeUsageEntry('first', first));
    assert.equal((await tele.scanNow()).matched, 1);

    const messages = [...first, bot('First reply'), usr('Next question')];
    tele.observeOutbound({ scopeKey, messages });
    tele.signalOutput({
      char: { chaId: 'c1' },
      chat: { id: 'r1', message: [{ role: 'char', chatId: 'late', data: 'Second reply' }] },
      messageIndex: 0,
    }, 300);
    assert.equal(await tele.requestDomPermission(), true);
    const pill = mounted;
    assert.ok(pill);
    assert.ok(pill.text.startsWith('[JC] 캐싱율 미측정'));
    assert.equal(await pill.getAttribute('x-jc-sig'), `m1:slate:${pill.text}`);
    if (collapse === 'tap') {
      await pill.click();
    } else {
      await timers.get(5000)();
      await new Promise(setImmediate);
    }
    assert.equal(pill.text, '[JC]');
    assert.equal(await pill.getAttribute('x-jc-sig'), 'm0:slate:[JC]');
    assert.ok(pill.css.includes(`border:1px solid ${slate};`));
    assert.ok(pill.css.includes('padding:4px 10px;border-radius:999px;white-space:nowrap;cursor:pointer;'));

    logs.unshift(makeUsageEntry('late', messages));
    assert.equal((await tele.scanNow()).matched, 1);
    await new Promise(setImmediate);
    assert.equal(mounted, pill);
    assert.equal(pill.text, '[JC]');
    assert.equal(await pill.getAttribute('x-jc-sig'), 'm0:emerald:[JC]');
    assert.ok(pill.css.includes(`border:1px solid ${emerald};`));
    assert.ok(pill.css.includes('border-radius:999px;'));

    await pill.click();
    assert.ok(pill.text.startsWith('[JC] 캐싱율 70%'));
    assert.equal(await pill.getAttribute('x-jc-sig'), `m1:emerald:${pill.text}`);
    assert.ok(pill.css.includes('padding:5px 10px;border-radius:10px;white-space:normal;word-break:break-word;cursor:pointer;'));
    await pill.click();
    assert.equal(await pill.getAttribute('x-jc-sig'), 'm0:emerald:[JC]');
    width = 1200;
    await pill.click();
    assert.ok(pill.text.startsWith('[JC] 캐싱율 70%'));
    assert.equal(await pill.getAttribute('x-jc-sig'), `pc:emerald:${pill.text}`);
    assert.ok(pill.css.includes('padding:5px 10px;border-radius:10px;white-space:nowrap;overflow-x:auto;cursor:default;'));
  }
});

test('v0.6.3-C: Gemini role consolidation, same-room retries and competing responses', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const setup = async () => {
    let logs = [];
    const storage = createStorage({});
    const tele = createCacheTelemetry({ api: { getFetchLogs: async () => logs }, storage });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    return {
      emit: (messages, scopeKey = 'A') =>
        tele.observeOutbound({ scopeKey, messages: [sys('Rules'), sys('Lore'), ...messages] }),
      scan: (...rows) => {
        logs = rows;
        return tele.scanNow();
      },
      latest: async () => (await storage.getLogs())[0].details,
      count: async () => (await storage.getStats()).serverUsageCount,
      pending: () => tele.getStatus().pendingAttempts,
    };
  };
  const row = (responseId, messages, cached = 70) => ({
    body: {
      systemInstruction: { parts: [{ text: 'Rules\n\nLore' }] },
      contents: messages.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : role,
        parts: [content].flat().map((text) => ({ text })),
      })),
    },
    response: {
      responseId,
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: cached },
    },
  });
  const split = [usr('one', { name: '__jevcache_delta__' }), usr('two'), bot('a'), bot('b'), bot('c')];
  const parts = [usr(['one', 'two']), bot(['a', 'b', 'c'])];
  const joined = [usr('one\n\ntwo'), bot('a\n\nb\n\nc')];

  // No message reaches the 24-character anchor threshold. Only Pass 1 can match.
  {
    const { emit, scan, latest, count } = await setup();
    const history = Array.from({ length: 7 }, (_, i) => [usr('u' + i), bot('b' + i)]).flat();
    let batches = 0;
    for (const [first, last] of [[1, 3], [4, 6], [7, 7], [8, 10], [11, 17]]) {
      const tail = [...history, usr('turn ' + last)];
      for (let i = first; i <= last; i += 1) {
        assert.equal(emit([...split, ...tail]).outbound.segCount, 22);
      }
      const main = row('retry-' + last, [...(last % 2 ? parts : joined), ...tail]);
      assert.equal((await scan(main, { ...main, timestamp: Date.now() })).matched, 1);
      const log = await latest();
      assert.equal(log.attempt, last);
      assert.equal(log.wireSegs, 18);
      assert.equal(log.emittedToWireFirstDiff, null);
      batches += 1;
      assert.equal(await count(), batches);
    }
  }

  const tail = [bot('Static post-chat style instructions.'), usr('Static post-chat output constraints.')];
  const main = [...split, usr('red fox'), ...tail];
  const exact = row('main', [...parts, usr('red fox'), ...tail]);
  const edited = row('edit', [...parts, usr('red hen'), ...tail]);
  const aux = row('aux', [usr('Summarize'), ...tail], 1);

  // Only the two static anchors survive. Preserve the sibling's actual wire diff.
  {
    const { emit, scan, latest, count } = await setup();
    for (let i = 0; i < 7; i += 1) emit(main);
    assert.equal((await scan(edited)).matched, 1);
    const log = await latest();
    assert.equal(log.attempt, 7);
    assert.deepEqual(log.emittedToWireFirstDiff, {
      seg: 4, mergedSeg: 4, role: 'user', offset: 4, prevLen: 7, currLen: 7, diffKind: 'content_diff',
    });
    assert.equal(await count(), 1);
  }
  {
    const { emit, scan, latest } = await setup();
    emit([...joined, usr('red fox'), ...tail]);
    emit(main);
    const inserted = row('insert', [...joined, usr('red fox'), ...tail, bot('Sibling')]);
    assert.equal((await scan(inserted)).matched, 1);
    const log = await latest();
    assert.equal(log.attempt, 2);
    assert.equal(log.emittedToWireFirstDiff.diffKind, 'inserted');
    assert.equal(log.emittedToWireFirstDiff.seg, 7);
  }

  const ambiguous = async (attempts, ...rows) => {
    const { emit, scan, count } = await setup();
    for (const [room, messages] of attempts) emit(messages, room);
    const result = await scan(...rows);
    assert.equal(result.matched, 0);
    assert.equal(result.reason, 'ambiguous');
    assert.equal(await count(), 0);
  };
  await ambiguous([['A', main], ['A', [...split, usr('blue fox'), ...tail]]], edited);
  await ambiguous([['A', main], ['B', main]], edited);
  await ambiguous([['', main], ['', main]], edited);
  const other = row('other', [...joined, usr('red fox'), ...tail]);
  await ambiguous([['A', main]], exact, other);
  await ambiguous([['A', main], ['A', main]], exact, other, aux);
  await ambiguous([['A', main]], edited, aux);

  {
    const { emit, scan, latest, count } = await setup();
    emit(main);
    const streaming = await scan({ ...exact, response: 'Streamed Fetch' }, aux);
    assert.equal(streaming.matched, 0);
    assert.equal(streaming.reason, 'stream_pending');
    assert.equal(await count(), 0);
    assert.equal((await scan(exact, aux)).matched, 1);
    assert.equal((await latest()).cachedTokens, 70);
    assert.equal(await count(), 1);
  }
  {
    const { emit, scan, latest, count, pending } = await setup();
    for (let i = 0; i < 3; i += 1) emit(main);
    assert.equal((await scan(exact, aux)).matched, 1);
    assert.equal((await latest()).attempt, 3);
    assert.equal(await count(), 1);
    assert.equal(pending(), 2);
    assert.equal((await scan(row('late', [...parts, usr('red fox'), ...tail]))).matched, 1);
    assert.equal((await latest()).attempt, 2);
  }

  for (const props of [{ name: 'speaker' }, { multimodals: [{ type: 'image', data: 'img' }] }]) {
    const { emit, scan } = await setup();
    emit([usr('one'), usr('two', props)]);
    assert.equal((await scan(row('blocked', [parts[0]]))).matched, 0);
  }
  {
    const { emit, scan } = await setup();
    emit(split);
    const openai = makeUsageEntry('openai', [sys('Rules\n\nLore'), ...joined]);
    const anthropic = makeUsageEntry('anthropic', joined);
    anthropic.body = { system: 'Rules\n\nLore', messages: joined };
    assert.equal((await scan(openai)).matched, 0);
    // RisuAI anthropic.ts merges consecutive same-role messages with "\n\n".
    assert.equal((await scan(anthropic)).matched, 1);
  }
});

test('v0.6.14: Gemini merged anchors isolate auxiliaries and preserve retry ties', async (t) => {
  const { logs, tele, latest, messages: [header, first] } = await matchFixture(t);
  const reply = 'Previous assistant reply with enough text to anchor.';
  const cards = Array.from({ length: 7 }, (_, i) => usr('Post card ' + i + ' with enough text to anchor.'));
  const emit = (scopeKey) => tele.observeOutbound({ scopeKey, messages: [header, bot(reply), ...cards] });
  const scan = (contents) => {
    logs[0] = {
      body: { systemInstruction: header.content, contents },
      response: { usageMetadata: { promptTokenCount: 100 } },
    };
    return tele.scanNow();
  };
  const model = { role: 'model', parts: [{ text: reply }] };
  const user = (text) => ({ role: 'user', parts: [{ text }] });
  assert.equal((await scan([user(first.content)])).matched, 1); // Exact two-message chat.
  for (const joiner of ['\n', '\n\n']) {
    tele.resetScope();
    emit('A');
    const retry = emit('A');
    const tail = user(cards.map((m) => m.content).join(joiner) + '!');
    assert.equal((await scan([tail])).matched, 0);
    assert.equal((await scan([model, tail])).matched, 1);
    const log = await latest();
    assert.equal(log.attempt, retry.attempt);
    assert.equal(log.matchDiag.maxOverlap, 3);
    assert.equal(log.emittedToWireFirstDiff.seg, 3);
  }
  tele.resetScope();
  emit('A');
  emit('B');
  const tail = user(cards.map((m) => m.content).join('\n') + '?');
  assert.equal((await scan([model, tail])).reason, 'ambiguous');
});

test('v0.6.14: OpenAI LF consolidation, sibling edits and auxiliary isolation', async (t) => {
  const { logs, tele, latest } = await matchFixture(t);
  tele.resetScope();
  const emit = (m) => tele.observeOutbound({ scopeKey: 'room', messages: m });
  const check = async (id, m) => {
    logs.unshift(makeUsageEntry(id, m));
    return (await tele.scanNow()).matched;
  };
  emit([sys('A'), sys('B'), usr('u'), usr('v'), bot('x'), bot('y')]);
  assert.equal(await check('short', [sys('A\nB'), usr('u\nv'), bot('x\ny')]), 1);
  assert.equal((await latest()).emittedToWireFirstDiff, null);

  const reply = bot('Last assistant reply providing an independent anchor.');
  const cards = Array.from({ length: 8 }, (_, i) => usr('Post card ' + i + ' with enough text to anchor.'));
  const merged = usr(cards.map((m) => m.content).join('\n'));
  emit([sys('A'), sys('B'), reply, ...cards]);
  assert.equal(await check('aux', [reply, merged]), 0);
  assert.equal(await check('sibling', [sys('A\nB'), reply, merged, usr('extra')]), 1);
  const diff = (await latest()).emittedToWireFirstDiff;
  assert.equal(diff.diffKind, 'inserted');
  assert.equal(diff.seg, 4);
});

test('v0.6.14: scoped wire gaps, late responses, zero bridges and reset', async (t) => {
  const { logs, tele, latest } = await matchFixture(t);
  const emit = (id, scopeKey = 'A') => tele.observeOutbound({ scopeKey, messages: [usr(id)] });
  const finish = async (id, zero = false) => {
    const row = makeUsageEntry(id, [usr(id)]);
    if (zero) row.response = { id, usage: { prompt_tokens: 0 } };
    logs.unshift(row);
    assert.equal((await tele.scanNow()).matched, 1);
    return latest();
  };
  emit('old');
  await finish('old');
  emit('missing');
  emit('new');
  const gap = await finish('new');
  assert.equal(gap.wirePrefixCharPct, null);
  assert.equal(gap.wireFirstDiff, null);
  assert.equal((await finish('missing')).wirePrefixCharPct, null);
  emit('other', 'B');
  emit('new!');
  assert.equal((await finish('new!')).wirePrefixCharPct, 75);
  emit('skipped');
  emit('zero');
  await finish('zero', true);
  emit('again');
  const again = await finish('again');
  assert.equal(again.wirePrefixCharPct, null);
  assert.equal(again.prevModelSame, undefined);
  assert.equal(again.prevCacheRead, undefined);
  assert.equal(again.prevGapSec, undefined);
  tele.resetScope('A');
  emit('reset');
  assert.equal((await finish('reset')).wirePrefixCharPct, null);
});

test('v0.6.4-B3 skips a zero-token wire baseline and advances on missing usage', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const logs = [];
  const storage = createStorage({});
  const tele = createCacheTelemetry({ api: { getFetchLogs: async () => logs }, storage });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const send = async (id, messages, response) => {
    tele.observeOutbound({ scopeKey: 'b3', messages });
    const entry = makeUsageEntry(id, messages);
    if (response) entry.response = JSON.stringify({ id, ...response });
    logs.unshift(entry);
    assert.equal((await tele.scanNow()).matched, 1);
    return (await storage.getLogs())[0].details;
  };
  const a = [usr('Alpha')];
  const b = [usr('Beta')];
  await send('a1', a);
  const zero = await send('b1', b, { usage: { prompt_tokens: 0 } });
  assert.equal(zero.promptTokens, 0);
  assert.equal(zero.wirePrefixCharPct, 0);
  assert.equal((await send('a2', a)).wirePrefixCharPct, 100);

  const missing = await send('b2', b, { choices: [{ message: bot('OK') }] });
  assert.equal(missing.promptTokens, null);
  assert.equal((await send('a3', a)).wirePrefixCharPct, 0);
});

test('v0.7.0-B1: signalOutput pins targetAttemptId, shares scanInFlight finalizers, and finalizes even when another room matches', async (t) => {
  const timeout = setTimeout;
  const scheduled = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    if (ms < 3000) {
      scheduled.push({ fn, ms });
      return scheduled.length;
    }
    return timeout(fn, ms);
  });
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const logs = [];
  let releaseLogs = null;
  let fetchCalls = 0;
  const storage = createStorage({});
  const tele = createCacheTelemetry({
    api: {
      getFetchLogs: async () => {
        fetchCalls += 1;
        if (releaseLogs) await releaseLogs.promise;
        return logs;
      },
    },
    storage,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  // Room A and Room B both send requests.
  const msgsA = [sys('Room A sys'), usr('Hello from Room A')];
  const msgsB = [sys('Room B sys'), usr('Hello from Room B')];
  const attA = tele.observeOutbound({ scopeKey: 'char:a:chat:1', messages: msgsA });
  const attB = tele.observeOutbound({ scopeKey: 'char:b:chat:1', messages: msgsB });
  logs.push(makeUsageEntry('resp-b', msgsB));

  // Gate getFetchLogs so Room A's finalizing scan joins an in-flight non-finalizing scanNow().
  let resolveGate;
  releaseLogs = {
    promise: new Promise((r) => {
      resolveGate = r;
    }),
  };
  const callsBefore = fetchCalls;
  const scanPromise = tele.scanNow();
  // Fire Room A chat output while scanPromise is in flight.
  tele.signalOutput({ char: { chaId: 'a' }, chat: { id: '1' } }, 0, { trigger: 'chat_output' });
  assert.equal(fetchCalls, callsBefore + 1, 'signalOutput must share in-flight scan');
  resolveGate();
  releaseLogs = null;
  const scanRes = await scanPromise;
  assert.equal(scanRes.matched, 1, 'Room B must match');
  await new Promise((r) => setImmediate(r));
  // Flush Room A's remaining scheduled retries (none match Room A, Room B already matched).
  while (scheduled.length > 0) {
    const next = scheduled.shift();
    next.fn();
    await new Promise((r) => setImmediate(r));
  }
  await tele.waitForIdle();
  const entries = await storage.getLogs();
  const unavailableA = entries.find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === attA.attempt && e.details.evidence === 'unavailable'
  );
  assert.ok(unavailableA, 'Room A targetAttemptId must be finalized unavailable even though Room B matched');
  assert.ok(
    entries.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attB.attempt && e.details.evidence === 'reported'),
    'Room B must remain reported'
  );

  // Verify shared scanInFlight preserves per-caller finalizeUnavailable on concurrent calls.
  const msgsC = [sys('Room C sys'), usr('Hello from Room C')];
  const msgsD = [sys('Room D sys'), usr('Hello from Room D')];
  const attC = tele.observeOutbound({ scopeKey: 'char:c:chat:1', messages: msgsC });
  const attD = tele.observeOutbound({ scopeKey: 'char:d:chat:1', messages: msgsD });
  // Only Room D gets a wire response; Room C stays unmatched.
  logs.push(makeUsageEntry('resp-d', msgsD));
  let resolveShared;
  releaseLogs = {
    promise: new Promise((r) => {
      resolveShared = r;
    }),
  };
  const sharedScan = tele.scanNow(); // finalizeUnavailable: false
  // Unscoped multi-pending signalOutput with initialDelayMs=0 starts runStep(0), then we advance
  // to final step while sharedScan is still awaiting getFetchLogs? Easier: use one step delay via
  // observing unscoped after firing while sharedScan is gated.
  tele.signalOutput({ char: { chaId: 'c' }, chat: { id: '1' } }, 1, { trigger: 'script_output' });
  // Trigger all 3 script_output steps synchronously so the finalizing step pushes into inFlightFinalizers!
  assert.equal(scheduled.length, 1);
  scheduled.shift().fn(); // step 0 -> queues? No, joins sharedScan.
  resolveShared();
  releaseLogs = null;
  await sharedScan;
  await new Promise((r) => setImmediate(r));
  while (scheduled.length > 0) {
    const next = scheduled.shift();
    next.fn();
    await new Promise((r) => setImmediate(r));
  }
  await tele.waitForIdle();
  const afterCD = await storage.getLogs();
  assert.ok(
    afterCD.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attD.attempt && e.details.evidence === 'reported')
  );
  assert.ok(
    afterCD.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attC.attempt && e.details.evidence === 'unavailable')
  );

  // Unscoped multi-pending with independent concurrent rooms must NOT prematurely finalize newest room F or newer room G.
  const msgsE = [sys('Room E sys'), usr('Hello from Room E')];
  const msgsF = [sys('Room F sys'), usr('Hello from Room F')];
  const msgsG = [sys('Room G sys'), usr('Hello from Room G')];
  const attE = tele.observeOutbound({ scopeKey: 'char:e:chat:1', messages: msgsE });
  const attF = tele.observeOutbound({ scopeKey: 'char:f:chat:1', messages: msgsF });
  scheduled.length = 0;
  // Unscoped output fires when E and F are both pending -> ambiguous, must not declare either unavailable.
  tele.signalOutput(null, 600, { trigger: 'script_output' });
  // Newer request G starts before timer runs.
  const attG = tele.observeOutbound({ scopeKey: 'char:g:chat:1', messages: msgsG });
  while (scheduled.length > 0) {
    const next = scheduled.shift();
    next.fn();
    await new Promise((r) => setImmediate(r));
  }
  await tele.waitForIdle();
  const afterEFG = await storage.getLogs();
  assert.ok(
    !afterEFG.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attE.attempt && e.details.evidence === 'unavailable'),
    'ambiguous unscoped output must not finalize pending room E'
  );
  assert.ok(
    !afterEFG.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attF.attempt && e.details.evidence === 'unavailable'),
    'ambiguous unscoped output must not prematurely finalize concurrent room F'
  );
  assert.ok(
    !afterEFG.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attG.attempt),
    'newer attempt G must not be finalized by earlier unscoped output timer'
  );
});

test('v0.7.0-B1: concurrent finalizing callers sharing scanInFlight both finalize their targets', async (t) => {
  const timeout = setTimeout;
  const scheduled = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    if (ms < 3000) {
      scheduled.push({ fn, ms });
      return scheduled.length;
    }
    return timeout(fn, ms);
  });
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const logs = [];
  let releaseLogs = null;
  let fetchCalls = 0;
  const storage = createStorage({});
  const tele = createCacheTelemetry({
    api: {
      getFetchLogs: async () => {
        fetchCalls += 1;
        if (releaseLogs) await releaseLogs.promise;
        return logs;
      },
    },
    storage,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const msgsA = [sys('A'), usr('Hello A')];
  const msgsB = [sys('B'), usr('Hello B')];
  const msgsMatch = [sys('M'), usr('Hello M')];
  const attA = tele.observeOutbound({ scopeKey: 'char:a:chat:1', messages: msgsA });
  const attB = tele.observeOutbound({ scopeKey: 'char:b:chat:1', messages: msgsB });
  tele.observeOutbound({ scopeKey: 'char:m:chat:1', messages: msgsMatch });
  logs.push(makeUsageEntry('resp-m', msgsMatch));

  // Advance both A and B to their final (isLast=true) step first.
  tele.signalOutput({ char: { chaId: 'a' }, chat: { id: '1' } }, 0, { trigger: 'chat_output' });
  tele.signalOutput({ char: { chaId: 'b' }, chat: { id: '1' } }, 0, { trigger: 'chat_output' });
  await new Promise((r) => setImmediate(r));
  // Run steps 1 and 2 so step 3 (finalizing) is queued for both A and B.
  for (let round = 0; round < 2; round += 1) {
    const batch = scheduled.splice(0);
    for (const item of batch) item.fn();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(scheduled.length, 2, 'both rooms should have their final step queued');
  let resolveGate;
  releaseLogs = {
    promise: new Promise((r) => {
      resolveGate = r;
    }),
  };
  const callsBeforeFinal = fetchCalls;
  for (const item of scheduled.splice(0)) item.fn();
  assert.equal(fetchCalls, callsBeforeFinal + 1, 'both finalizers must share a single scanInFlight');
  resolveGate();
  releaseLogs = null;
  await tele.waitForIdle();
  await new Promise((r) => setImmediate(r));

  const entries = await storage.getLogs();
  for (const att of [attA, attB]) {
    assert.ok(
      entries.some((e) => e.event === 'response.cache_usage' && e.details.attempt === att.attempt && e.details.evidence === 'unavailable'),
      `attempt ${att.attempt} must be finalized unavailable via shared scanInFlight`
    );
  }
});

test('v0.7.0-H7: identical recent_replay and reentrant_own_output_sealed reuse pending attempt while modified snaps take normal path', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  let now = 10_000;
  const storage = createStorage({});
  const logs = [];
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage,
    nowFn: () => now,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const base = [sys('S'), usr('Q')];
  const orig = tele.observeOutbound({
    scopeKey: 'char:h:chat:1',
    messages: base,
    outcome: 'auto_rebase',
    requestReason: 'context_window_shifted',
  });
  assert.equal(tele.getStatus().pendingAttempts, 1);

  now = 15_000;
  const replay = tele.observeOutbound({
    scopeKey: 'char:h:chat:1',
    messages: base,
    outcome: 'recent_replay',
    requestReason: 'recent_replay',
  });
  assert.equal(replay.attempt, orig.attempt);
  assert.equal(tele.getStatus().pendingAttempts, 1);

  now = 20_000;
  const reentrant = tele.observeOutbound({
    scopeKey: 'char:h:chat:1',
    messages: base,
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
  });
  assert.equal(reentrant.attempt, orig.attempt);
  assert.equal(tele.getStatus().pendingAttempts, 1);

  // Modified pin / fp / role takes the normal path and creates a new attempt.
  const pinChanged = tele.observeOutbound({
    scopeKey: 'char:h:chat:1',
    messages: [{ ...base[0], cache_control: { type: 'ephemeral' } }, base[1]],
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
  });
  assert.notEqual(pinChanged.attempt, orig.attempt);
  assert.equal(tele.getStatus().pendingAttempts, 2);

  // After chatId is bound via signalOutput, identical replay must NOT reuse.
  tele.signalOutput({
    characterIndex: 0,
    chatIndex: 0,
    char: { chaId: 'h' },
    chat: { id: '1', message: [{ role: 'char', chatId: 'm1', data: 'ok' }] },
    messageIndex: 0,
  });
  const afterBind = tele.observeOutbound({
    scopeKey: 'char:h:chat:1',
    messages: [{ ...base[0], cache_control: { type: 'ephemeral' } }, base[1]],
    outcome: 'recent_replay',
    requestReason: 'recent_replay',
  });
  assert.notEqual(afterBind.attempt, pinChanged.attempt);

  // Local badge path (!isTelemetryActive) reuses unbound identical snap and splits after keysBound.
  tele.configure({ ...DEFAULT_SETTINGS, serverCacheTelemetry: false, showResponseBadge: true });
  const localOrig = tele.observeOutbound({ scopeKey: 'char:l:chat:1', messages: base });
  const localReplay = tele.observeOutbound({
    scopeKey: 'char:l:chat:1',
    messages: base,
    outcome: 'recent_replay',
    requestReason: 'recent_replay',
  });
  assert.equal(localReplay.attempt, localOrig.attempt);
  const localMod = tele.observeOutbound({
    scopeKey: 'char:l:chat:1',
    messages: [sys('S'), usr('Q2')],
    outcome: 'recent_replay',
    requestReason: 'recent_replay',
  });
  assert.notEqual(localMod.attempt, localOrig.attempt);
});

test('v0.7.0-B1: stale scoped output after completion does not schedule a retry that marks a newer same-room attempt unavailable', async (t) => {
  const timeout = setTimeout;
  const scheduled = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    if (ms < 3000) {
      scheduled.push({ fn, ms });
      return scheduled.length;
    }
    return timeout(fn, ms);
  });
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const logs = [];
  const storage = createStorage({});
  const tele = createCacheTelemetry({ api: { getFetchLogs: async () => logs }, storage });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  // Room B stays pending; Room A1 completes before its scoped output event arrives.
  const msgsA1 = [sys('Room A sys'), usr('A1')];
  const msgsB = [sys('Room B sys'), usr('B1')];
  tele.observeOutbound({ scopeKey: 'char:a:chat:1', messages: msgsA1 });
  tele.observeOutbound({ scopeKey: 'char:b:chat:1', messages: msgsB });
  logs.push(makeUsageEntry('resp-a1', msgsA1));
  assert.equal((await tele.scanNow()).matched, 1);

  // Stale scoped output for completed A1 must NOT schedule a retry while B is still pending.
  tele.signalOutput({ char: { chaId: 'a' }, chat: { id: '1' } }, 600, { trigger: 'chat_output' });
  assert.equal(scheduled.length, 0);

  // Newer same-room request A2 starts; flushing timers must leave A2 untouched.
  const attA2 = tele.observeOutbound({ scopeKey: 'char:a:chat:1', messages: [sys('Room A sys'), usr('A2')] });
  while (scheduled.length > 0) {
    scheduled.shift().fn();
    await new Promise((r) => setImmediate(r));
  }
  await tele.waitForIdle();
  const entries = await storage.getLogs();
  assert.ok(
    !entries.some((e) => e.event === 'response.cache_usage' && e.details.attempt === attA2.attempt),
    'newer same-room attempt A2 must not be marked unavailable by stale A1 output'
  );
  assert.equal(tele.getStatus().pendingAttempts, 2);
});

test('v0.7.1: empty-body fetchLogs emit zero-PII counters only when non-zero and never attribute usage', async (t) => {
  const { logs: bareLogs, tele: bareTele, latest: bareLatest, storage: bareStorage } = await matchFixture(t);
  bareLogs.push({ body: '' });
  bareTele.signalOutput(null, 0, { trigger: 'after_request' });
  const bare = await bareLatest();
  assert.equal(bare.evidence, 'unavailable');
  assert.deepEqual(bare.matchDiag.unparsed, { total: 1, input: 0, prompt_chat: 0, empty: 1, other: 0 });
  assert.equal('emptyHasUrl' in bare.matchDiag.unparsed, false);
  assert.equal('emptyWithResponse' in bare.matchDiag.unparsed, false);
  assert.equal('emptyWithUsage' in bare.matchDiag.unparsed, false);
  assert.equal('emptyPending' in bare.matchDiag.unparsed, false);
  assert.equal((await bareStorage.getStats()).serverUsageCount, 0);

  const { logs, tele, latest, storage } = await matchFixture(t);
  logs.push(
    { body: ' ', url: 'https://proxy.example/v1/chat/completions' },
    { body: null, url: '   ', response: 'Streamed Fetch' },
    {
      body: '',
      url: 'https://proxy.example/v1/chat/completions',
      response: JSON.stringify({
        id: 'empty-usage-1',
        usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 70 } },
      }),
    },
    { body: null, response: {} }
  );
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  const d = await latest();
  assert.equal(d.evidence, 'unavailable');
  assert.equal(d.promptTokens, null);
  assert.equal(d.cachedTokens, null);
  assert.deepEqual(d.matchDiag.unparsed, {
    total: 4,
    input: 0,
    prompt_chat: 0,
    empty: 4,
    other: 0,
    emptyHasUrl: 2,
    emptyWithResponse: 3,
    emptyWithUsage: 1,
    emptyPending: 1,
  });
  assert.equal((await storage.getStats()).serverUsageCount, 0);
});

test('v0.7.1: retry scan observing emptyWithUsage supersedes equal-rank emptyPending matchDiag', async (t) => {
  const { logs, tele, latest, storage } = await matchFixture(t);
  logs.push({
    body: '',
    url: 'https://proxy.example/v1/chat/completions',
    response: 'Streamed Fetch',
  });
  assert.equal((await tele.scanNow()).matched, 0);

  logs[0].response = JSON.stringify({
    id: 'empty-usage-retry',
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } },
  });
  assert.equal((await tele.scanNow()).matched, 0);

  // A subsequent equal-rank scan without emptyWithUsage must not downgrade the snapshot.
  logs[0].response = 'Streamed Fetch';
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  const d = await latest();
  assert.equal(d.evidence, 'unavailable');
  assert.equal(d.matchDiag.unparsed.empty, 1);
  assert.equal(d.matchDiag.unparsed.emptyHasUrl, 1);
  assert.equal(d.matchDiag.unparsed.emptyWithResponse, 1);
  assert.equal(d.matchDiag.unparsed.emptyWithUsage, 1);
  assert.equal(d.matchDiag.unparsed.emptyPending, undefined);
  assert.equal((await storage.getStats()).serverUsageCount, 0);
});

test('v0.7.1: obscured-URL object-shaped Jev payloads are skipped as own requests', async (t) => {
  const { extractWireMessages } = await import('../src/telemetry.js');
  const ownObjPayload = {
    model: 'jev-latest',
    state: { prefix: 'abc' },
    questions: { h0_action: { type: 'choice', choices: ['keep', 'drop'] } },
  };
  const legacyArrayPayload = {
    model: 'jev-latest',
    state: { prefix: 'abc' },
    questions: [{ id: 'q1' }],
  };
  assert.equal(extractWireMessages(ownObjPayload), null);
  assert.equal(extractWireMessages(JSON.stringify(ownObjPayload)), null);
  assert.equal(extractWireMessages(legacyArrayPayload), null);

  const { logs, tele, latest } = await matchFixture(t);
  logs.push({
    url: 'https://relay.example/opaque-proxy',
    status: 200,
    body: JSON.stringify(ownObjPayload),
    response: JSON.stringify({ answers: {} }),
  });
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  const d = await latest();
  assert.equal(d.evidence, 'unavailable');
  assert.equal(d.matchDiag.skippedOwn, 1);
  assert.equal(d.matchDiag.skippedOwnPayload, 1);
  assert.equal(d.matchDiag.unparsed.other, 0);
  assert.equal(d.matchDiag.unparsed.total, 0);
});

test('v0.7.1: parseServerUsage reports distinct unmeasured reasons without altering usage_missing or 0% hits', () => {
  const missingUsage = parseServerUsage(JSON.stringify({ id: 'u-0' }));
  assert.equal(missingUsage.evidence, 'unavailable');
  assert.equal(missingUsage.reason, 'usage_missing');

  const zeroPrompt = parseServerUsage(
    JSON.stringify({ id: 'u-1', usage: { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } })
  );
  assert.equal(zeroPrompt.evidence, 'unavailable');
  assert.equal(zeroPrompt.hitPct, null);
  assert.equal(zeroPrompt.reason, 'zero_prompt_tokens');

  const missingPrompt = parseServerUsage(
    JSON.stringify({ id: 'u-2', usage: { prompt_tokens_details: { cached_tokens: 10 } } })
  );
  assert.equal(missingPrompt.evidence, 'unavailable');
  assert.equal(missingPrompt.hitPct, null);
  assert.equal(missingPrompt.reason, 'prompt_tokens_missing');

  const missingCached = parseServerUsage(
    JSON.stringify({ id: 'u-3', usage: { prompt_tokens: 5000, completion_tokens: 200 } })
  );
  assert.equal(missingCached.evidence, 'unavailable');
  assert.equal(missingCached.hitPct, null);
  assert.equal(missingCached.reason, 'cached_tokens_missing');

  const invalidCached = parseServerUsage(
    JSON.stringify({ id: 'u-4', usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 150 } } })
  );
  assert.equal(invalidCached.evidence, 'unavailable');
  assert.equal(invalidCached.hitPct, null);
  assert.equal(invalidCached.reason, 'invalid_cached_tokens');

  const zeroHit = parseServerUsage(
    JSON.stringify({ id: 'u-5', usage: { prompt_tokens: 5000, prompt_tokens_details: { cached_tokens: 0 } } })
  );
  assert.equal(zeroHit.evidence, 'reported');
  assert.equal(zeroHit.hitPct, 0);
  assert.equal(Object.hasOwn(zeroHit, 'reason'), false);
});

test('v0.7.1: pendingDiag records zero-PII counts, shapes, claimed/ambiguous, and 2-msg fallback exclusion', async (t) => {
  // 1. Ambiguous 2-msg OpenAI exact match still counts exact and ambiguous; out-of-window adds shape only.
  {
    const { logs, tele, messages, latest } = await matchFixture(t);
    logs.push(
      { body: { messages }, timestamp: 50000, response: 'Streamed Fetch' },
      { body: { messages }, timestamp: 50000, response: 'Streamed Fetch' },
      { body: { messages: [sys('s3'.repeat(12)), usr('u3'.repeat(12)), bot('a3'.repeat(12))] }, timestamp: 40000, response: 'Streamed Fetch' },
      { body: { messages: [usr('extra-fourth-shape'.repeat(3))] }, timestamp: 40000, response: 'Streamed Fetch' }
    );
    const scan = await tele.scanNow();
    assert.equal(scan.matched, 0);
    // Single pending room with two identical pending responses preserves ambiguity and finalizes cleanly.
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    const d = await latest();
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.deepEqual(d.matchDiag.pendingDiag, {
      timePass: 2,
      exact: 2,
      maxOverlap: 2,
      ambiguous: 2,
      shapes: [
        ['openai', 2, 1],
        ['openai', 2, 1],
        ['openai', 3, 1],
      ],
    });
  }

  // 2. 2-msg OpenAI exact-claimed by another room is excluded from claimed for non-exact overlap.
  {
    const { logs, tele, messages, latest } = await matchFixture(t);
    const a = tele.observeOutbound({
      scopeKey: 'char:c:chat:room-a',
      messages: [...messages, bot('tail-a'.repeat(5))],
    });
    logs.push({ body: { messages }, timestamp: 50000, response: 'Streamed Fetch' });
    tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'room-a' } });
    const d = await latest();
    assert.equal(d.attempt, a.attempt);
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.deepEqual(d.matchDiag.pendingDiag, {
      timePass: 0,
      exact: 0,
      maxOverlap: 0,
      shapes: [],
    });
  }

  // 3. 3-msg OpenAI exact-claimed by another room increments claimed via overlap >= 2.
  {
    const { logs, tele, messages, latest } = await matchFixture(t);
    const a = tele.observeOutbound({
      scopeKey: 'char:c:chat:room-a',
      messages: [...messages, bot('shared-third-msg'.repeat(3))],
    });
    const other3 = [...messages, bot('other-third-msg'.repeat(3))];
    tele.observeOutbound({ scopeKey: 'char:c:chat:room-b', messages: other3 });
    logs.push({ body: { messages: other3 }, timestamp: 50000, response: 'Streamed Fetch' });
    tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'room-a' } });
    const d = await latest();
    assert.equal(d.attempt, a.attempt);
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.deepEqual(d.matchDiag.pendingDiag, {
      timePass: 0,
      exact: 0,
      maxOverlap: 0,
      claimed: 1,
      shapes: [],
    });
  }

  // 4. Exact 2-msg OpenAI pending entry claimed by preferred scope increments exact-based claimed on loser.
  {
    const { logs, tele, messages, latest } = await matchFixture(t);
    tele.observeOutbound({ scopeKey: 'char:c:chat:room-b', messages });
    const a = tele.observeOutbound({ scopeKey: 'char:c:chat:room-a', messages });
    logs.push({ body: { messages }, timestamp: 50000, response: 'Streamed Fetch' });
    // Preferred scope claims the exact pending entry for room-b; room-a observes claimed: 1.
    tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'room-b' } });
    await latest();
    logs[0] = { body: { messages: [usr('unrelated-after-claim'.repeat(2))] }, timestamp: 40000, response: 'Streamed Fetch' };
    tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'room-a' } });
    const d = await latest();
    assert.equal(d.attempt, a.attempt);
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.deepEqual(d.matchDiag.pendingDiag, {
      timePass: 0,
      exact: 0,
      maxOverlap: 0,
      claimed: 1,
      shapes: [],
    });
  }

  // 5. 2-msg Gemini ambiguous entry is excluded from ambiguous for a non-exact overlapping attempt.
  {
    const { logs, tele, latest } = await matchFixture(t);
    const gSys = 'gemini-system-anchor'.repeat(2);
    const gUsr = 'gemini-user-anchor'.repeat(2);
    const gemPair = [sys(gSys), usr(gUsr)];
    const nonExact = tele.observeOutbound({
      scopeKey: 'char:c:chat:room-gem-extra',
      messages: [...gemPair, bot('extra-assistant-turn'.repeat(2))],
    });
    tele.observeOutbound({ scopeKey: 'char:c:chat:room-gem-1', messages: gemPair });
    tele.observeOutbound({ scopeKey: 'char:c:chat:room-gem-2', messages: gemPair });
    logs.push({
      body: {
        systemInstruction: { parts: [{ text: gSys }] },
        contents: [{ role: 'user', parts: [{ text: gUsr }] }],
      },
      timestamp: 50000,
      response: 'Streamed Fetch',
    });
    tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'room-gem-extra' } });
    const d = await latest();
    assert.equal(d.attempt, nonExact.attempt);
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.deepEqual(d.matchDiag.pendingDiag, {
      timePass: 1,
      exact: 0,
      maxOverlap: 2,
      shapes: [['gemini', 2, 1]],
    });
    assert.equal(Object.hasOwn(d.matchDiag.pendingDiag, 'ambiguous'), false);
  }
});

test('v0.7.1: retry matching stream_pending strips stale pendingDiag from final log', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  logs.push({ body: { messages }, timestamp: 40000, response: 'Streamed Fetch' });
  assert.deepEqual(await tele.scanNow(), {
    ok: true,
    matched: 0,
    pending: false,
    reason: 'no_matching_fetch_log',
  });

  // Pending entry enters the attempt time window on retry.
  logs[0].timestamp = 50000;
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  const d = await latest();
  assert.equal(d.reason, 'stream_pending');
  assert.equal(Object.hasOwn(d.matchDiag, 'pendingDiag'), false);
});

test('v0.7.1: equal-rank matchDiag tiebreak preserves emptyWithUsage and promotes richer pendingDiag on ties', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  const a = tele.observeOutbound({ scopeKey: 'char:c:chat:room-target', messages });
  const emptyUsageEntry = {
    body: '',
    url: 'https://proxy.example/v1/chat/completions',
    response: JSON.stringify({
      id: 'empty-usage-keep',
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 } },
    }),
  };
  const pendingEntry = {
    body: { messages: [messages[0], usr('different-user-msg'.repeat(3))] },
    timestamp: 40000,
    response: 'Streamed Fetch',
  };
  logs.push(emptyUsageEntry, pendingEntry);
  assert.equal((await tele.scanNow()).matched, 0);

  // Same rank (2) and same emptyWithUsage (1): in-window pending (timePass=1, maxOverlap=1) promotes.
  pendingEntry.timestamp = 50000;
  assert.equal((await tele.scanNow()).matched, 0);

  // Same rank (2) with emptyWithUsage dropped to 0: richer ambiguous/exact pendingDiag must NOT displace it.
  // Attempt 1 (private-room) already shares exact messages with room-target, so scanNow() sees ambiguous=1.
  emptyUsageEntry.response = 'Streamed Fetch';
  logs[1] = { body: { messages }, timestamp: 50000, response: 'Streamed Fetch' };
  assert.equal((await tele.scanNow()).matched, 0);

  // Finalize room-target after switching logs[1] back to out-of-window unrelated pending.
  logs[1] = { body: { messages: [usr('unrelated'.repeat(5))] }, timestamp: 40000, response: 'Streamed Fetch' };
  tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'room-target' } });
  const d = await latest();
  assert.equal(d.attempt, a.attempt);
  assert.equal(d.matchDiag.unparsed.emptyWithUsage, 1);
  assert.deepEqual(d.matchDiag.pendingDiag, {
    timePass: 1,
    exact: 0,
    maxOverlap: 1,
    shapes: [['openai', 2, 1]],
  });
});

test('v0.7.1: completed matched attempt with usage_missing omits pendingDiag even with another pending entry', async (t) => {
  const { logs, tele, messages, latest } = await matchFixture(t);
  logs.push(
    { body: { messages }, response: { id: 'no-usage-completed' } },
    { body: { messages: [usr('other-pending-request'.repeat(3))] }, timestamp: 50000, response: 'Streamed Fetch' }
  );
  assert.equal((await tele.scanNow()).matched, 1);
  const d = await latest();
  assert.equal(d.evidence, 'unavailable');
  assert.equal(d.reason, 'usage_missing');
  assert.equal(Object.hasOwn(d.matchDiag, 'pendingDiag'), false);
});

test('v0.7.2: persisted compact wire snapshot survives reload with zero PII and exact role_changed diff', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const local = new Map();
  const storage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(local) });
  const logs = [];
  const scopeKey = 'char:r:chat:1';
  const makeTele = () =>
    createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => 50000,
      scheduleFn: queueMicrotask,
    });

  const s1 = await storage.saveScopeState(scopeKey, { marker: 1 });
  const turn1 = [sys('SECRET_SYS_ALPHA'), usr('SECRET_USER_ONE'), bot('SECRET_BOT_ONE')];
  const tele1 = makeTele();
  await tele1.requestPermission();
  tele1.observeOutbound({
    scopeKey,
    messages: turn1,
    prevScopeState: null,
    scopeStateUpdatedAt: s1.updatedAt,
  });
  logs.unshift(makeUsageEntry('reload-1', turn1));
  assert.equal((await tele1.scanNow()).matched, 1);
  await tele1.dispose();

  const persistedMap = local.get(STORAGE_KEYS.localWireSnapshots);
  assert.ok(persistedMap && typeof persistedMap === 'object');
  const serialized = JSON.stringify(persistedMap);
  assert.equal(serialized.includes('SECRET_SYS_ALPHA'), false);
  assert.equal(serialized.includes('SECRET_USER_ONE'), false);
  assert.equal(serialized.includes('SECRET_BOT_ONE'), false);
  const storedEntry = Object.values(persistedMap)[0];
  assert.equal(storedEntry.throughUpdatedAt, s1.updatedAt);
  for (const seg of storedEntry.snap) {
    assert.deepEqual(Object.keys(seg).sort(), ['fp', 'len', 'pin', 'role', 'tok']);
  }

  const s2 = await storage.saveScopeState(scopeKey, { marker: 2 });
  assert.notEqual(s2.updatedAt, s1.updatedAt);
  const turn2 = [sys('SECRET_SYS_ALPHA'), usr('SECRET_USER_ONE'), usr('SECRET_USER_TWO')];
  const tele2 = makeTele();
  t.after(() => tele2.dispose());
  await tele2.requestPermission();
  tele2.observeOutbound({
    scopeKey,
    messages: turn2,
    prevScopeState: s1,
    scopeStateUpdatedAt: s2.updatedAt,
  });
  logs.unshift(makeUsageEntry('reload-2', turn2));
  assert.equal((await tele2.scanNow()).matched, 1);
  const d = (await storage.getLogs())[0].details;
  assert.equal(d.v, VERSION);
  assert.equal(d.wirePrefixCharPct, compareOutboundPrefix(turn1, turn2).prefixCharPct);
  assert.deepEqual(d.wireFirstDiff, {
    seg: 3,
    mergedSeg: 3,
    role: 'user',
    offset: 0,
    prevLen: 'SECRET_BOT_ONE'.length,
    currLen: 'SECRET_USER_TWO'.length,
    diffKind: 'role_changed',
  });
  assert.equal(Object.hasOwn(d.wireFirstDiff, 'compact'), false);
});

test('v0.7.2: compact wire snapshot reports content_diff offset 0 compact true on same-role change', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const local = new Map();
  const storage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(local) });
  const logs = [];
  const scopeKey = 'char:c:chat:1';
  const makeTele = () =>
    createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => 50000,
      scheduleFn: queueMicrotask,
    });

  const s1 = await storage.saveScopeState(scopeKey, { marker: 1 });
  const turn1 = [sys('PREFIX_SYSTEM_BLOCK'), usr('OLD_USER_TEXT_1234')];
  const tele1 = makeTele();
  await tele1.requestPermission();
  tele1.observeOutbound({
    scopeKey,
    messages: turn1,
    prevScopeState: null,
    scopeStateUpdatedAt: s1.updatedAt,
  });
  logs.unshift(makeUsageEntry('cmp-1', turn1));
  assert.equal((await tele1.scanNow()).matched, 1);
  await tele1.dispose();

  const s2 = await storage.saveScopeState(scopeKey, { marker: 2 });
  const turn2 = [sys('PREFIX_SYSTEM_BLOCK'), usr('NEW_USER_TEXT_123456')];
  const tele2 = makeTele();
  t.after(() => tele2.dispose());
  await tele2.requestPermission();
  tele2.observeOutbound({
    scopeKey,
    messages: turn2,
    prevScopeState: s1,
    scopeStateUpdatedAt: s2.updatedAt,
  });
  logs.unshift(makeUsageEntry('cmp-2', turn2));
  assert.equal((await tele2.scanNow()).matched, 1);
  const d = (await storage.getLogs())[0].details;
  const expectedPct = Math.round(('PREFIX_SYSTEM_BLOCK'.length * 1000) / ('PREFIX_SYSTEM_BLOCK'.length + 'NEW_USER_TEXT_123456'.length)) / 10;
  assert.equal(d.wirePrefixCharPct, expectedPct);
  assert.deepEqual(d.wireFirstDiff, {
    seg: 2,
    mergedSeg: 2,
    role: 'user',
    offset: 0,
    prevLen: 'OLD_USER_TEXT_1234'.length,
    currLen: 'NEW_USER_TEXT_123456'.length,
    diffKind: 'content_diff',
    compact: true,
  });
});

test('v0.7.2: wire snapshot invalidates on unmeasured gap, bridges zero-token turn across reload, and clears without deadlock', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const local = new Map();
  const storage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(local) });
  const logs = [];
  const scopeKey = 'char:z:chat:1';
  const makeTele = () =>
    createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => 50000,
      scheduleFn: queueMicrotask,
    });

  // 1) Zero-token bridge across two reloads
  const s1 = await storage.saveScopeState(scopeKey, { t: 1 });
  const alpha = [usr('alpha-turn')];
  const beta = [usr('beta-zero')];
  const tele1 = makeTele();
  await tele1.requestPermission();
  tele1.observeOutbound({ scopeKey, messages: alpha, scopeStateUpdatedAt: s1.updatedAt });
  logs.unshift(makeUsageEntry('z-1', alpha));
  assert.equal((await tele1.scanNow()).matched, 1);
  await tele1.dispose();

  const s2 = await storage.saveScopeState(scopeKey, { t: 2 });
  const tele2 = makeTele();
  await tele2.requestPermission();
  tele2.observeOutbound({
    scopeKey,
    messages: beta,
    prevScopeState: s1,
    scopeStateUpdatedAt: s2.updatedAt,
  });
  const zeroEntry = makeUsageEntry('z-2', beta);
  zeroEntry.response = JSON.stringify({ id: 'z-2', usage: { prompt_tokens: 0 } });
  logs.unshift(zeroEntry);
  assert.equal((await tele2.scanNow()).matched, 1);
  await tele2.dispose();

  const s3 = await storage.saveScopeState(scopeKey, { t: 3 });
  const tele3 = makeTele();
  await tele3.requestPermission();
  tele3.observeOutbound({
    scopeKey,
    messages: alpha,
    prevScopeState: s2,
    scopeStateUpdatedAt: s3.updatedAt,
  });
  logs.unshift(makeUsageEntry('z-3', alpha));
  assert.equal((await tele3.scanNow()).matched, 1);
  assert.equal((await storage.getLogs())[0].details.wirePrefixCharPct, 100);
  await tele3.dispose();

  // 2) Unmeasured intermediate turn invalidates persisted wire snapshot
  const s4 = await storage.saveScopeState(scopeKey, { t: 4 });
  const tele4 = makeTele();
  t.after(() => tele4.dispose());
  await tele4.requestPermission();
  tele4.observeOutbound({
    scopeKey,
    messages: [usr('unmatched-turn')],
    prevScopeState: s3,
    scopeStateUpdatedAt: s4.updatedAt,
  });
  tele4.signalOutput(null, 0, { trigger: 'after_request' });
  await new Promise((resolve) => setImmediate(resolve));
  await tele4.waitForIdle();
  assert.equal(await storage.getWireSnapshot(scopeKey), null);

  // 3) resetScope, deleteScopeState, clearAllScopes, and disable clear snapshot without deadlock
  const seed = async () => {
    await storage.saveWireSnapshot(scopeKey, {
      throughUpdatedAt: s4.updatedAt,
      savedAt: 50000,
      snap: [{ role: 'user', fp: 'fp1', pin: '', tok: 1, len: 1 }],
    });
    assert.ok(await storage.getWireSnapshot(scopeKey));
  };
  await seed();
  tele4.resetScope(scopeKey);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await storage.getWireSnapshot(scopeKey), null);

  await seed();
  await storage.deleteScopeState(scopeKey);
  assert.equal(await storage.getWireSnapshot(scopeKey), null);

  await seed();
  await storage.clearAllScopes();
  assert.equal(await storage.getWireSnapshot(scopeKey), null);

  await seed();
  tele4.configure({ serverCacheTelemetry: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await storage.getWireSnapshot(scopeKey), null);
});

test('v0.7.2: admin diagnostic logs include current VERSION', async () => {
  const local = new Map();
  const plugin = new Map();
  const api = {
    getLocalPluginStorage: async () => makeMapDriver(local),
    pluginStorage: makeMapDriver(plugin),
    getCharIndex: () => 0,
    getChatIndex: () => 0,
    getCharacter: async () => ({ chaId: 'c1', chats: [{ id: 'ch1', message: [] }] }),
  };
  let failConn = false;
  const ctrl = createJevcacheController(api, {
    fetchFn: async (url, opts) => {
      if (failConn) {
        return {
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ error: { message: 'unauthorized' } }),
        };
      }
      return makeMockJevFetch()(url, opts);
    },
  });
  await ctrl.saveApiKey('sk-or-test-key-1234567890');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, debugLogging: true });
  await ctrl.manualResetCurrentScope();
  await ctrl.clearAllScopes();
  await ctrl.testConnection();
  failConn = true;
  await ctrl.testConnection();

  const logs = await ctrl.getLogs();
  const byEvent = new Map(logs.map((e) => [e.event, e.details]));
  for (const name of [
    'scope.manual_reset',
    'scope.clear_all',
    'connection.test_ok',
    'connection.test_failed',
  ]) {
    assert.equal(byEvent.get(name)?.v, VERSION, `${name} should include v=${VERSION}`);
  }
});

test('v0.7.4-P2: Pass-2 fallback quarantines extreme scale mismatch and preserves exact/normal matches', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const bigSys = sys('Shared long world system prompt anchor for scale mismatch test. '.repeat(400));
  const bigHist = bot('Long canonical story scene paragraph providing shared anchor. '.repeat(950));
  const mainMsgs = [bigSys, bigHist, usr('Main turn user input asking to continue the scene carefully.')];
  const mismatchedWireMsgs = [
    bigSys,
    bigHist,
    usr('Mutated wire tail payload that shares two anchors with the main request.'),
  ];
  const makeEntry = (id, messages, promptTokens, cachedTokens = 0) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    timestamp: 60_000,
    body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages }),
    response: JSON.stringify({
      id,
      model: 'google/gemini-3.8-flash',
      usage: { prompt_tokens: promptTokens, prompt_tokens_details: { cached_tokens: cachedTokens } },
    }),
  });

  // 1) Extreme scale mismatch (831 vs >20k estTokens on both emitted and wire, non-null firstDiff) is quarantined
  {
    const store = createStorage({});
    let logs = [];
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => 60_000,
      scheduleFn: queueMicrotask,
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    tele.observeOutbound({
      scopeKey: 'char:p2:chat:1',
      messages: mainMsgs,
      outcome: 'relocated',
      settings: DEFAULT_SETTINGS,
    });
    logs = [makeEntry('bad-831', mismatchedWireMsgs, 831, 0)];
    const r1 = await tele.scanNow();
    assert.equal(r1.matched, 0, 'extreme scale mismatch must be quarantined');
    assert.equal((await store.getStats()).serverUsageCount, 0);
    assert.equal((await store.getLogs()).filter((e) => e.event === 'response.cache_usage').length, 0);

    // Rescan with same bad entry does not pollute anything
    const r2 = await tele.scanNow();
    assert.equal(r2.matched, 0);

    // Subsequent genuine response still matches the same pending attempt cleanly
    logs = [makeEntry('real-main', mainMsgs, 22_000, 20_000), ...logs];
    const r3 = await tele.scanNow();
    assert.equal(r3.matched, 1);
    const st = await store.getStats();
    assert.equal(st.serverUsageCount, 1);
    assert.equal(st.serverPromptTokens, 22_000);
    assert.equal(st.serverCachedTokens, 20_000);
  }

  // 2) matchDiag reports skippedScaleMismatch === 1 when finalized unavailable
  {
    const store = createStorage({});
    let logs = [];
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => 60_000,
      scheduleFn: queueMicrotask,
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    tele.observeOutbound({
      scopeKey: 'char:p2:chat:2',
      messages: mainMsgs,
      outcome: 'relocated',
      settings: DEFAULT_SETTINGS,
    });
    logs = [makeEntry('bad-diag', mismatchedWireMsgs, 831, 0)];
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    await new Promise((resolve) => setImmediate(resolve));
    await tele.waitForIdle();
    const usageLog = (await store.getLogs()).find((e) => e.event === 'response.cache_usage');
    assert.equal(usageLog?.details?.evidence, 'unavailable');
    assert.equal(usageLog?.details?.matchDiag?.skippedScaleMismatch, 1);
  }

  // 3) Positive guards: Pass-1 exact, Pass-2 <20x ratio, Pass-2 <4000 estTokens, and Pass-1 collapsed lead system all match
  {
    const cases = [
      {
        name: 'pass1-exact-tiny',
        attMsgs: mainMsgs,
        wireMsgs: mainMsgs,
        promptTokens: 831,
      },
      {
        name: 'pass2-under-20x',
        attMsgs: mainMsgs,
        wireMsgs: mismatchedWireMsgs,
        promptTokens: 2000,
      },
      {
        name: 'pass2-both-under-4000',
        attMsgs: [
          sys('Anchor boundary system line. '.repeat(220)),
          bot('Anchor boundary history line. '.repeat(200)),
          usr('Short outbound tail.'),
        ],
        wireMsgs: [
          sys('Anchor boundary system line. '.repeat(220)),
          bot('Anchor boundary history line. '.repeat(200)),
          usr('Short mutated wire tail.'),
        ],
        promptTokens: 100,
        assertTokens: (attTok, wireTok) => {
          assert.ok(attTok > 2000 && attTok < 4000, `attTok=${attTok}`);
          assert.ok(wireTok > 2000 && wireTok < 4000, `wireTok=${wireTok}`);
        },
      },
      {
        name: 'pass2-wire-under-4000-asymmetric',
        attMsgs: [
          sys('Asymmetric anchor one. '.repeat(260)),
          bot('Asymmetric anchor two. '.repeat(240)),
          bigHist,
          usr('Extra long history segment for asymmetric bound. '.repeat(500)),
          usr('Long outbound tail.'),
        ],
        wireMsgs: [
          sys('Asymmetric anchor one. '.repeat(260)),
          bot('Asymmetric anchor two. '.repeat(240)),
          usr('Short mutated asymmetric wire tail.'),
        ],
        promptTokens: 100,
        assertTokens: (attTok, wireTok) => {
          assert.ok(attTok > 20000, `attTok=${attTok}`);
          assert.ok(wireTok > 2000 && wireTok < 4000, `wireTok=${wireTok}`);
        },
      },
      {
        name: 'pass1-collapsed-lead-sys',
        attMsgs: [
          sys('Lead system part one. '.repeat(200)),
          sys('Lead system part two. '.repeat(200)),
          bigHist,
          usr('Main turn user input asking to continue the scene carefully.'),
        ],
        wireMsgs: [
          sys('Lead system part one. '.repeat(200) + '\n\n' + 'Lead system part two. '.repeat(200)),
          bigHist,
          usr('Main turn user input asking to continue the scene carefully.'),
        ],
        promptTokens: 831,
      },
    ];
    for (const c of cases) {
      const store = createStorage({});
      let logs = [];
      const tele = createCacheTelemetry({
        api: { getFetchLogs: async () => logs },
        storage: store,
        nowFn: () => 60_000,
        scheduleFn: queueMicrotask,
      });
      t.after(() => tele.dispose());
      await tele.requestPermission();
      const out = tele.observeOutbound({
        scopeKey: `char:p2:pos:${c.name}`,
        messages: c.attMsgs,
        outcome: 'relocated',
        settings: DEFAULT_SETTINGS,
      });
      if (c.assertTokens) {
        const wireTok = compareOutboundPrefix(null, c.wireMsgs).estTokens;
        c.assertTokens(out.outbound.estTokens, wireTok);
      }
      logs = [makeEntry(c.name, c.wireMsgs, c.promptTokens, 0)];
      const r = await tele.scanNow();
      assert.equal(r.matched, 1, `expected positive guard ${c.name} to match`);
      assert.equal((await store.getStats()).serverPromptTokens, c.promptTokens, c.name);
    }
  }
});

test('v0.7.4-P2 (M1 & M3): quarantine never redirects mismatched response to weaker room and preserves skippedScaleMismatch on equal-rank retry', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const world = sys('Shared system instructions. '.repeat(850));
  const postA = usr('Use third-person narration, present tense. Keep the requested output format.');
  const postB = usr('Include a full and updated status panel at the end of the scene.');
  const mainA = [
    world,
    usr('Prior long chat scene. '.repeat(20700)),
    bot('The fire settles into red embers at her feet.'),
    usr('Wait a minute. Why is my name written here?'),
    postA,
    postB,
  ];
  const mainB = [
    world,
    usr('Short prior scene. '.repeat(250)),
    bot('The captain joined the marchers in the city square.'),
    usr('Follow him through the gates to the city.'),
    postA,
    postB,
  ];
  const editedA = [
    ...mainA.slice(0, 3),
    usr('Player: Wait a minute. Why is my name written here?'),
    postA,
    postB,
  ];
  const mkEntry = (ts, id, messages, promptTokens, cachedTokens = 0) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    timestamp: ts,
    body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages }),
    response: JSON.stringify({
      id,
      model: 'google/gemini-3.8-flash',
      usage: { prompt_tokens: promptTokens, prompt_tokens_details: { cached_tokens: cachedTokens } },
    }),
  });

  // M1a: stronger match A (both finalized and pending) prevents reassignment to weaker match B
  for (const finalizedA of [false, true]) {
    let now = 50_000;
    let logs = [];
    const store = createStorage({});
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => now,
      scheduleFn: queueMicrotask,
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    tele.observeOutbound({
      scopeKey: 'char:m1:chat:A',
      messages: mainA,
      settings: DEFAULT_SETTINGS,
      scopeStateUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    if (finalizedA) {
      tele.signalOutput(null, 0, { trigger: 'after_request' });
      await new Promise((resolve) => setImmediate(resolve));
      await tele.waitForIdle();
    }
    now += 10_000;
    tele.observeOutbound({
      scopeKey: 'char:m1:chat:B',
      messages: mainB,
      settings: DEFAULT_SETTINGS,
      scopeStateUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    logs = [mkEntry(now, 'bad-831', editedA, 831, 0)];
    const rBad = await tele.scanNow();
    assert.equal(rBad.matched, 0, `finalizedA=${finalizedA}: bad 831 must never redirect to B`);
    assert.equal((await store.getStats()).serverUsageCount, 0);
    assert.equal(await store.getWireSnapshot('char:m1:chat:B'), null);

    logs = [mkEntry(now, 'real-B', mainB, 8136, 7198), ...logs];
    const rReal = await tele.scanNow();
    assert.equal(rReal.matched, 1, `finalizedA=${finalizedA}: genuine B response must match`);
    assert.equal((await store.getStats()).serverPromptTokens, 8136);
    assert.ok(await store.getWireSnapshot('char:m1:chat:B'), `finalizedA=${finalizedA}: genuine B must persist wire snapshot`);
  }

  // M1b: top-overlap tie containing a scale-mismatched room cannot be handed to another room via scoped signalOutput
  {
    let now = 70_000;
    let logs = [];
    const store = createStorage({});
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => now,
      scheduleFn: queueMicrotask,
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    tele.observeOutbound({
      scopeKey: 'char:tie:chat:A',
      messages: mainA,
      settings: DEFAULT_SETTINGS,
      scopeStateUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    now += 1_000;
    const attB = tele.observeOutbound({
      scopeKey: 'char:tie:chat:B',
      messages: mainB,
      settings: DEFAULT_SETTINGS,
      scopeStateUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    const tiedWire = [
      world,
      usr('Tie long payload. '.repeat(20700)),
      postA,
      postB,
      usr('Distinct ending message.'),
    ];
    logs = [mkEntry(now, 'bad-tie', tiedWire, 831, 0)];
    tele.signalOutput(
      { char: { chaId: 'tie' }, chat: { id: 'B', message: [{ role: 'char', chatId: 'B-out' }] }, messageIndex: 0 },
      0
    );
    await new Promise((resolve) => setImmediate(resolve));
    await tele.waitForIdle();
    const usageLog = (await store.getLogs()).find((e) => e.event === 'response.cache_usage');
    assert.equal(usageLog?.details?.attempt, attB.attempt);
    assert.equal(usageLog?.details?.evidence, 'unavailable');
    assert.equal(usageLog?.details?.matchDiag?.skippedScaleMismatch, 1);
    assert.equal((await store.getStats()).serverUsageCount, 0);
    assert.equal(await store.getWireSnapshot('char:tie:chat:B'), null);
  }

  // M3: equal-ranked retry scan preserves skippedScaleMismatch over earlier 2-msg aux scan
  {
    let now = 90_000;
    let logs = [];
    const store = createStorage({});
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => now,
      scheduleFn: queueMicrotask,
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    tele.observeOutbound({ scopeKey: 'char:m3:chat:1', messages: mainA, settings: DEFAULT_SETTINGS });
    // Scan 1: excluded 2-message aux with overlap 2
    logs = [mkEntry(now, 'aux-2msg', [world, postB], 500, 0)];
    assert.equal((await tele.scanNow()).matched, 0);
    // Scan 2: 3-message scale-mismatched wire with same overlap 2
    now += 300;
    logs = [
      mkEntry(now, 'mis-3msg', [world, mainA[1], usr('Edited prompt before send.')], 831, 0),
      ...logs,
    ];
    assert.equal((await tele.scanNow()).matched, 0);
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    await new Promise((resolve) => setImmediate(resolve));
    await tele.waitForIdle();
    const usageLog = (await store.getLogs()).find((e) => e.event === 'response.cache_usage');
    assert.equal(usageLog?.details?.evidence, 'unavailable');
    assert.equal(usageLog?.details?.matchDiag?.skippedScaleMismatch, 1);
  }
});

test('v0.7.5-P2a: compareOutboundPrefix labels equal-text fingerprint diffs as metadata_diff', () => {
  const prev = [
    { role: 'system', content: 'Static world rules.' },
    { role: 'user', name: 'alice', content: 'Hello there' },
  ];
  const currMetaDiff = [
    { role: 'system', content: 'Static world rules.' },
    { role: 'user', name: 'bob', content: 'Hello there' },
  ];
  const metaRes = compareOutboundPrefix(prev, currMetaDiff);
  assert.equal(metaRes.firstDiff.diffKind, 'metadata_diff');
  assert.equal(metaRes.firstDiff.seg, 2);
  assert.equal(metaRes.firstDiff.offset, 'Hello there'.length);
  assert.equal(metaRes.firstDiff.prevLen, 'Hello there'.length);
  assert.equal(metaRes.firstDiff.currLen, 'Hello there'.length);

  const currTextDiff = [
    { role: 'system', content: 'Static world rules.' },
    { role: 'user', name: 'alice', content: 'Hello world' },
  ];
  const textRes = compareOutboundPrefix(prev, currTextDiff);
  assert.equal(textRes.firstDiff.diffKind, 'content_diff');
  assert.equal(textRes.firstDiff.seg, 2);
  assert.equal(textRes.firstDiff.offset, 6);
});

test('v0.7.11: head-divergent reentrant_own_output_sealed isolates snapshots and stats while non-divergent keeps advancing', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const scopeKey = 'char:reent:chat:1';
  let now = 20_000;
  let logs = [];
  const store = createStorage({});
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage: store,
    nowFn: () => now,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const mkEntry = (id, messages, promptTokens, cachedTokens) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    timestamp: now,
    body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages }),
    response: JSON.stringify({
      id,
      model: 'google/gemini-3.8-flash',
      usage: cachedTokens == null
        ? { prompt_tokens: promptTokens }
        : { prompt_tokens: promptTokens, prompt_tokens_details: { cached_tokens: cachedTokens } },
    }),
  });

  const turn1 = [sys('World rules ' + 'A'.repeat(4000)), usr('Turn 1 main request.')];
  const att1 = tele.observeOutbound({
    scopeKey,
    messages: turn1,
    outcome: 'relocated',
    requestReason: 'jev_relocated_to_tail',
    scopeStateUpdatedAt: '2026-12-23T11:30:00.000Z',
  });
  logs = [mkEntry('t1', turn1, 1200, 960)];
  assert.equal((await tele.scanNow()).matched, 1);
  assert.equal((await store.getStats()).lastServerHitPct, 80);
  const turn1Wire = await store.getWireSnapshot(scopeKey);
  assert.ok(turn1Wire);

  // Divergent sibling re-entrant call 1 & 2 mutate the leading system segment (< 50% prefix).
  now += 2_000;
  const sib1 = [sys('Mutated sibling head ' + 'Z'.repeat(2000)), usr('Turn 1 main request.')];
  const att2 = tele.observeOutbound({
    scopeKey,
    messages: sib1,
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
    scopeStateUpdatedAt: '2026-12-23T11:30:00.000Z',
  });
  assert.ok(att2.outbound.prefixCharPct < 50);

  now += 1_000;
  const sib2 = [...sib1, usr('Sibling follow-up.')];
  const att3 = tele.observeOutbound({
    scopeKey,
    messages: sib2,
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
    scopeStateUpdatedAt: '2026-12-23T11:30:00.000Z',
  });
  // Must still compare against Turn 1 (not sib1).
  assert.ok(att3.outbound.prefixCharPct < 50);

  // Sibling 1 resolves with 0% / missing cached_tokens; must not clobber stats or wire snapshot.
  logs = [mkEntry('s1', sib1, 600, null), ...logs];
  assert.equal((await tele.scanNow()).matched, 1);
  assert.equal((await store.getStats()).lastServerHitPct, 80);
  assert.equal((await store.getStats()).serverUsageCount, 1);
  assert.deepEqual(await store.getWireSnapshot(scopeKey), turn1Wire);

  // Sibling 2 remains unmatched and finalizes unavailable without deleting wire snapshot or clobbering stats.
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  await new Promise((resolve) => setImmediate(resolve));
  await tele.waitForIdle();
  assert.equal((await store.getStats()).lastServerHitPct, 80);
  assert.deepEqual(await store.getWireSnapshot(scopeKey), turn1Wire);
  const sib3Log = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === att3.attempt
  );
  assert.equal(sib3Log?.details?.evidence, 'unavailable');

  // Main-chat Turn 2 extends Turn 1 and must see high outbound and wire prefix percentages.
  now += 3_000;
  const turn2 = [...turn1, usr('Turn 2 main request.')];
  const att4 = tele.observeOutbound({
    scopeKey,
    messages: turn2,
    outcome: 'relocated',
    requestReason: 'jev_relocated_to_tail',
    scopeStateUpdatedAt: '2026-12-23T11:36:00.000Z',
  });
  assert.ok(att4.outbound.prefixCharPct > 80);
  logs = [mkEntry('t2', turn2, 1300, 1060), ...logs];
  assert.equal((await tele.scanNow()).matched, 1);
  const turn2Log = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === att4.attempt
  );
  assert.ok(turn2Log?.details?.wirePrefixCharPct > 80);
  assert.equal(turn2Log?.details?.hitPct, 81.5);
  assert.notEqual(att1.attempt, att4.attempt);

  // Non-divergent reentrant_own_output_sealed (>= 50% prefix) still advances previousOutbound and latestAttemptByScope.
  now += 2_000;
  const minorReentrant = [...turn2, usr('Tail tweak.')];
  const att5 = tele.observeOutbound({
    scopeKey,
    messages: minorReentrant,
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
    scopeStateUpdatedAt: '2026-12-23T11:36:00.000Z',
  });
  assert.ok(att5.outbound.prefixCharPct >= 50);
  logs = [mkEntry('r5', minorReentrant, 1350, 1200), ...logs];
  assert.equal((await tele.scanNow()).matched, 1);

  now += 2_000;
  const turn3 = [...minorReentrant, usr('Turn 3 extends minor reentrant.')];
  const att6 = tele.observeOutbound({
    scopeKey,
    messages: turn3,
    outcome: 'relocated',
    requestReason: 'jev_relocated_to_tail',
    scopeStateUpdatedAt: '2026-12-23T11:40:00.000Z',
  });
  assert.ok(att6.outbound.prefixCharPct > 90);
  logs = [mkEntry('t3', turn3, 1400, 1300), ...logs];
  assert.equal((await tele.scanNow()).matched, 1);
  const turn3Log = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === att6.attempt
  );
  assert.ok(turn3Log?.details?.wirePrefixCharPct > 90);
});

test('v0.7.11: identical divergent reentrant_own_output_sealed retries reuse pending attempt and never cause ambiguous main matching', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const scopeKey = 'char:reent-dup:chat:1';
  const common = [
    usr('What do I find at the end of the road?'),
    bot('There is a school at the end of the road.'),
    usr('I want to talk to the teacher about a course.'),
  ];
  const world = sys('World rules: ' + 'This is a world full of magic. '.repeat(260));
  const base = [world, ...common];
  const sib = [sys('Summarize the following for the memory archive'), ...base.slice(1)];
  const main = [...base, bot('Why of course.'), usr('What now?')];
  const editedMainWire = [sys('Additional lorebook context\n' + world.content), ...main.slice(1)];

  let now = 5_000;
  let logs = [];
  const store = createStorage({});
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage: store,
    nowFn: () => now,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const mkEntry = (id, messages, promptTokens, cachedTokens) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    timestamp: now,
    body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages }),
    response: JSON.stringify({
      id,
      model: 'google/gemini-3.8-flash',
      usage: {
        prompt_tokens: promptTokens,
        prompt_tokens_details: { cached_tokens: cachedTokens },
      },
    }),
  });

  // Turn 1 establishes reported stats and persisted wire snapshot.
  tele.observeOutbound({
    scopeKey,
    messages: base,
    outcome: 'relocated',
    scopeStateUpdatedAt: '2026-12-23T12:00:00.000Z',
  });
  logs = [mkEntry('b1', base, 2300, 1840)];
  assert.equal((await tele.scanNow()).matched, 1);
  assert.equal((await store.getStats()).lastServerHitPct, 80);

  // Two identical head-divergent reentrant retries before response arrives must share one attempt.
  now += 10_000;
  const attSib1 = tele.observeOutbound({
    scopeKey,
    messages: sib,
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
    scopeStateUpdatedAt: null,
  });
  const attSib2 = tele.observeOutbound({
    scopeKey,
    messages: sib,
    outcome: 'reentrant_own_output_sealed',
    requestReason: 'reentrant_own_output_sealed',
    scopeStateUpdatedAt: null,
  });
  assert.ok(attSib1.outbound.prefixCharPct < 50);
  assert.ok(attSib2.outbound.prefixCharPct < 50);
  assert.equal(attSib2.attempt, attSib1.attempt);
  assert.equal(tele.getStatus().pendingAttempts, 1);

  // One sibling response clears the single pending attempt without clobbering main stats.
  logs = [mkEntry('s1', sib, 2300, 0), ...logs];
  assert.equal((await tele.scanNow()).matched, 1);
  assert.equal(tele.getStatus().pendingAttempts, 0);
  assert.equal((await store.getStats()).lastServerHitPct, 80);

  // Subsequent downstream-edited main turn must match cleanly (not ambiguous).
  now += 5_000;
  tele.observeOutbound({
    scopeKey,
    messages: main,
    outcome: 'relocated',
    scopeStateUpdatedAt: '2026-12-23T12:05:00.000Z',
  });
  logs = [mkEntry('m2', editedMainWire, 2300, 2070), ...logs];
  assert.equal((await tele.scanNow()).matched, 1);
  assert.equal(tele.getStatus().pendingAttempts, 0);
  const st = await store.getStats();
  assert.equal(st.lastServerHitPct, 90);
  assert.equal(st.serverUsageCount, 2);
  assert.equal((await store.getWireSnapshot(scopeKey))?.throughUpdatedAt, '2026-12-23T12:05:00.000Z');
});

test('v0.7.11: unscoped after_request and script_output watch streaming main attempt over completed divergent sibling', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const scopeKey = 'char:reent-unscoped:chat:1';
  const common = [
    usr('What do I find at the end of the road?'),
    bot('There is a school at the end of the road.'),
    usr('I want to talk to the teacher about a course.'),
  ];
  const world = sys('World rules: ' + 'This is a world full of magic. '.repeat(260));
  const base = [world, ...common];
  const main = [...base, bot('The teacher waits for you in the hall.'), usr('I ask about the subject and schedule.')];
  const sib = [sys('Summarize the following for the memory archive'), ...main.slice(1)];

  for (const trigger of ['after_request', 'script_output']) {
    let now = 5_000;
    let logs = [];
    const queued = [];
    const store = createStorage({});
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => now,
      scheduleFn: (fn) => queued.push(fn),
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();

    const mkEntry = (id, messages, cachedTokens, pending = false) => ({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      timestamp: now,
      body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages }),
      response: pending
        ? 'Streaming'
        : JSON.stringify({
            id,
            model: 'google/gemini-3.8-flash',
            usage: {
              prompt_tokens: 2300,
              prompt_tokens_details: { cached_tokens: cachedTokens },
            },
          }),
    });

    tele.observeOutbound({
      scopeKey,
      messages: base,
      outcome: 'relocated',
      scopeStateUpdatedAt: '2026-12-23T12:00:00.000Z',
    });
    logs = [mkEntry('b1', base, 1840)];
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await store.getStats()).lastServerHitPct, 80);

    // Main and divergent sibling overlap; sibling finishes while main is still streaming.
    now += 10_000;
    tele.observeOutbound({
      scopeKey,
      messages: main,
      outcome: 'relocated',
      scopeStateUpdatedAt: '2026-12-23T12:10:00.000Z',
    });
    tele.observeOutbound({
      scopeKey,
      messages: sib,
      outcome: 'reentrant_own_output_sealed',
      requestReason: 'reentrant_own_output_sealed',
      scopeStateUpdatedAt: null,
    });
    logs = [mkEntry('s1', sib, 0), mkEntry('m1', main, 2070, true), ...logs];

    tele.signalOutput(null, trigger === 'script_output' ? 600 : 0, { trigger });
    if (trigger === 'script_output') await queued.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    await tele.waitForIdle();

    assert.equal(tele.getStatus().pendingAttempts, 1, `${trigger}: main must remain pending`);
    assert.ok(queued.length > 0, `${trigger}: deferred scan timer must remain scheduled for main`);
    assert.equal((await store.getStats()).lastServerHitPct, 80);

    // Main completes; draining deferred scans must resolve main and persist wire snapshot.
    logs[1] = mkEntry('m1', main, 2070, false);
    while (queued.length) {
      await queued.shift()();
      await new Promise((resolve) => setImmediate(resolve));
      await tele.waitForIdle();
    }
    assert.equal(tele.getStatus().pendingAttempts, 0, `${trigger}: main must resolve`);
    const st = await store.getStats();
    assert.equal(st.lastServerHitPct, 90, `${trigger}: stats must reflect main`);
    assert.equal(st.serverUsageCount, 2, `${trigger}: serverUsageCount must increment once for main`);
    assert.equal((await store.getWireSnapshot(scopeKey))?.throughUpdatedAt, '2026-12-23T12:10:00.000Z');
  }
});

test('v0.7.11: unscoped fallback does not hijack an older orphaned attempt when a divergent sibling\'s parent already completed', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const scopeKey = 'char:school:chat:1';
  const prompts = (question) => [sys('School rules. '.repeat(350)), usr(question)];
  const mkEntry = (id, messages, cachedTokens, status = 200) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: { messages, model: 'google/gemini-3.8-flash' },
    status,
    response: status >= 400
      ? 'Service Unavailable'
      : {
          id,
          usage: {
            prompt_tokens: 1000,
            prompt_tokens_details: { cached_tokens: cachedTokens },
          },
        },
  });

  for (const trigger of ['after_request', 'script_output']) {
    let now = 50_000;
    const queue = [];
    const logs = [];
    const store = createStorage({});
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage: store,
      nowFn: () => now,
      scheduleFn: (fn, ms) => queue.push({ fn, ms }),
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();

    const drain = async () => {
      await new Promise((r) => setImmediate(r));
      await tele.waitForIdle();
      while (queue.length) {
        const item = queue.shift();
        now += item.ms;
        await item.fn();
        await tele.waitForIdle();
      }
    };
    const emit = (messages, outcome = 'relocated') =>
      tele.observeOutbound({
        scopeKey,
        messages,
        outcome,
        scopeStateUpdatedAt: outcome === 'reentrant_own_output_sealed' ? null : new Date(now).toISOString(),
      });

    // Turn 1 completes with 80%.
    const t1 = prompts('Explain this place.');
    emit(t1);
    logs.unshift(mkEntry('t1', t1, 800));
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await store.getStats()).lastServerHitPct, 80);
    now += 10_000;

    // Older Turn 2 fails with HTTP 503 and remains pending/orphaned.
    const t2 = prompts('Take me to the old library.');
    const orphaned = emit(t2);
    logs.unshift(mkEntry('t2-fail', t2, 0, 503));
    now += 30_000;

    // Turn 3 completes with 90% and updates persisted wire snapshot.
    const t3 = prompts('Show me the path.');
    const t3UpdatedAt = new Date(now).toISOString();
    emit(t3);
    logs.unshift(mkEntry('t3', t3, 900));
    tele.signalOutput(null, trigger === 'after_request' ? 0 : 600, { trigger });
    await drain();
    assert.equal((await store.getStats()).lastServerHitPct, 90);
    assert.equal((await store.getWireSnapshot(scopeKey))?.throughUpdatedAt, t3UpdatedAt);
    now += 10_000;

    // Divergent sibling for completed Turn 3 resolves with 0% and fires unscoped output.
    const sib = [sys('Summarize this turn for the memory archive.'), t3[1]];
    const sibAtt = emit(sib, 'reentrant_own_output_sealed');
    assert.ok(sibAtt.outbound.prefixCharPct < 50);
    logs.unshift(mkEntry('sib', sib, 0));
    tele.signalOutput(null, trigger === 'after_request' ? 0 : 600, { trigger });
    await drain();

    assert.equal((await store.getStats()).lastServerHitPct, 90, `${trigger}: must keep Turn 3 hitPct`);
    assert.equal(
      (await store.getWireSnapshot(scopeKey))?.throughUpdatedAt,
      t3UpdatedAt,
      `${trigger}: must preserve Turn 3 wire snapshot`
    );
    const orphanLog = (await store.getLogs()).find(
      (e) => e.event === 'response.cache_usage' && e.details.attempt === orphaned.attempt
    );
    assert.equal(orphanLog, undefined, `${trigger}: older orphaned attempt must not be finalized unavailable`);
  }
});

test('v0.7.12: OpenAI Responses API parses input/instructions/developer and SSE response.completed usage end-to-end', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  assert.equal(extractWireMessages({ input: 'text' }), null);
  assert.equal(extractWireMessages({ input: ['a', 'b'] }), null);
  assert.equal(extractWireMessages({ input: [1, 2, 3] }), null);

  const wireReq = {
    model: 'openai/gpt-4.1',
    instructions: 'Static world instructions.',
    input: [
      { type: 'reasoning', summary: [] },
      { role: 'developer', content: [{ type: 'input_text', text: 'Developer rule.' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'Hello hero.' }] },
      { type: 'function_call', call_id: 'c1', name: 'noop', arguments: '{}' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Greetings traveler.' }] },
    ],
  };
  const parsedWire = extractWireMessages(wireReq);
  assert.equal(parsedWire.format, 'openai');
  assert.equal(parsedWire.model, 'openai/gpt-4.1');
  assert.deepEqual(
    parsedWire.messages.map((m) => m.role),
    ['system', 'system', 'user', 'assistant']
  );

  const respSse = [
    'event: response.created',
    'data: ' + JSON.stringify({
      type: 'response.created',
      response: { id: 'resp_sse_1', model: 'gpt-4.1-2025-04-14', usage: null },
    }),
    '',
    'event: response.completed',
    'data: ' + JSON.stringify({
      type: 'response.completed',
      response: {
        id: 'resp_sse_1',
        model: 'gpt-4.1-2025-04-14',
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 750 },
          output_tokens: 120,
          output_tokens_details: { reasoning_tokens: 30 },
        },
      },
    }),
    '',
  ].join('\n');
  const sseUsage = parseServerUsage(respSse);
  assert.equal(sseUsage.evidence, 'reported');
  assert.equal(sseUsage.format, 'openai');
  assert.equal(sseUsage.responseId, 'resp_sse_1');
  assert.equal(sseUsage.promptTokens, 1000);
  assert.equal(sseUsage.cachedTokens, 750);
  assert.equal(sseUsage.completionTokens, 120);
  assert.equal(sseUsage.reasoningTokens, 30);
  assert.equal(sseUsage.hitPct, 75);

  const jsonUsage = parseServerUsage({
    id: 'resp_json_1',
    model: 'gpt-4.1',
    usage: {
      input_tokens: 2000,
      input_tokens_details: { cached_tokens: 1600 },
      output_tokens: 80,
    },
  });
  assert.equal(jsonUsage.evidence, 'reported');
  assert.equal(jsonUsage.hitPct, 80);

  // End-to-end exact Pass-1 scan matching using input_text/output_text and developer->system.
  const store = createStorage({});
  const logs = [];
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage: store,
    nowFn: () => 10_000,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const emitted = [
    sys('Static world instructions.'),
    sys('Developer rule.'),
    usr('Hello hero.'),
    bot('Greetings traveler.'),
  ];
  const att = tele.observeOutbound({ scopeKey: 'char:resp:chat:1', messages: emitted });
  logs.push({
    url: 'https://api.openai.com/v1/responses',
    timestamp: 10_000,
    body: JSON.stringify(wireReq),
    response: respSse,
  });
  assert.equal((await tele.scanNow()).matched, 1);
  const cu = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === att.attempt
  );
  assert.equal(cu?.details?.evidence, 'reported');
  assert.equal(cu?.details?.hitPct, 75);
  assert.equal(cu?.details?.promptTokens, 1000);
  assert.equal(cu?.details?.cachedTokens, 750);
  assert.equal(cu?.details?.emittedToWireFirstDiff, null);
});

test('v0.7.12: wrapped Gemini/Vertex {request,response}, Bedrock Converse camelCase usage, and collapsed Anthropic matching', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  // 1. Wrapped Gemini/Vertex proxy request & SSE response
  const wrappedReq = {
    model: 'gemini-4-carbon',
    request: {
      systemInstruction: { parts: [{ text: 'System world.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'User turn one.' }] },
        { role: 'model', parts: [{ text: 'Model reply one.' }] },
      ],
    },
  };
  const wrappedWire = extractWireMessages(wrappedReq);
  assert.equal(wrappedWire.format, 'gemini');
  assert.equal(wrappedWire.model, 'gemini-4-carbon');
  assert.deepEqual(
    wrappedWire.messages.map((m) => m.role),
    ['system', 'user', 'assistant']
  );
  const wrappedSse =
    'data: ' +
    JSON.stringify({
      response: {
        modelVersion: 'gemini-4-carbon',
        responseId: 'gem-wrap-1',
        usageMetadata: {
          promptTokenCount: 2000,
          cachedContentTokenCount: 1500,
          candidatesTokenCount: 100,
          thoughtsTokenCount: 40,
        },
      },
    }) +
    '\n\n';
  const gemU = parseServerUsage(wrappedSse);
  assert.equal(gemU.evidence, 'reported');
  assert.equal(gemU.format, 'gemini');
  assert.equal(gemU.responseId, 'gem-wrap-1');
  assert.equal(gemU.hitPct, 75);
  assert.equal(gemU.reasoningTokens, 40);

  // 2. Bedrock Converse camelCase usage: reported, explicit 0%, and missing cacheReadInputTokens
  const brReported = parseServerUsage({
    metadata: {
      usage: {
        inputTokens: 200,
        cacheReadInputTokens: 700,
        cacheWriteInputTokens: 100,
        outputTokens: 50,
      },
    },
  });
  assert.equal(brReported.evidence, 'reported');
  assert.equal(brReported.format, 'anthropic');
  assert.equal(brReported.promptTokens, 1000);
  assert.equal(brReported.cachedTokens, 700);
  assert.equal(brReported.cacheWriteTokens, 100);
  assert.equal(brReported.completionTokens, 50);
  assert.equal(brReported.hitPct, 70);

  const brZero = parseServerUsage({
    metadata: { usage: { inputTokens: 800, cacheReadInputTokens: 0, outputTokens: 20 } },
  });
  assert.equal(brZero.evidence, 'reported');
  assert.equal(brZero.hitPct, 0);

  const brMissing = parseServerUsage({
    metadata: { usage: { inputTokens: 800, outputTokens: 20 } },
  });
  assert.equal(brMissing.evidence, 'unavailable');
  assert.equal(brMissing.reason, 'cached_tokens_missing');

  // 3. End-to-end Bedrock Converse cachePoint cleanup + collapsed adjacent user matching
  const store = createStorage({});
  const logs = [];
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage: store,
    nowFn: () => 20_000,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const emittedBedrock = [
    sys('World rules A.'),
    usr('First user line.'),
    usr('Second user line.'),
  ];
  const brAtt = tele.observeOutbound({ scopeKey: 'char:br:chat:1', messages: emittedBedrock });
  const bedrockWire = {
    model: 'anthropic/claude-sonnet-4',
    system: [{ text: 'World rules A.' }, { cachePoint: { type: 'default' } }],
    messages: [
      {
        role: 'user',
        content: [{ text: 'First user line.\nSecond user line.' }, { cachePoint: { type: 'default' } }],
      },
    ],
  };
  logs.push({
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/converse-stream',
    timestamp: 20_000,
    body: JSON.stringify(bedrockWire),
    response: JSON.stringify({
      metadata: {
        usage: {
          inputTokens: 200,
          cacheReadInputTokens: 700,
          cacheWriteInputTokens: 100,
          outputTokens: 50,
        },
      },
    }),
  });
  assert.equal((await tele.scanNow()).matched, 1);
  const brLog = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === brAtt.attempt
  );
  assert.equal(brLog?.details?.evidence, 'reported');
  assert.equal(brLog?.details?.format, 'anthropic');
  assert.equal(brLog?.details?.hitPct, 70);
  assert.equal(brLog?.details?.promptTokens, 1000);

  // 4. Standard Anthropic provider collapsing adjacent user turns with '\n\n'
  const emittedAnth = [sys('World rules B.'), usr('Alpha prompt.'), usr('Beta prompt.')];
  const anthAtt = tele.observeOutbound({ scopeKey: 'char:anth:chat:1', messages: emittedAnth });
  logs.push({
    url: 'https://api.anthropic.com/v1/messages',
    timestamp: 20_000,
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      system: [{ type: 'text', text: 'World rules B.' }],
      messages: [{ role: 'user', content: 'Alpha prompt.\n\nBeta prompt.' }],
    }),
    response: JSON.stringify({
      id: 'msg_anth_collapse_1',
      model: 'claude-sonnet-4-20250514',
      type: 'message',
      usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 40 },
    }),
  });
  assert.equal((await tele.scanNow()).matched, 1);
  const anthLog = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === anthAtt.attempt
  );
  assert.equal(anthLog?.details?.evidence, 'reported');
  assert.equal(anthLog?.details?.hitPct, 90);
});

test('v0.7.12: Pass-2 full-prompt tie-breaker resolves stale-wire snowball with 6 static tail cards while keeping genuine reroll ties ambiguous', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const staticTail = Array.from({ length: 6 }, (_, i) =>
    usr(`Static post-chat instruction card #${i + 1} with stable wording.`)
  );
  const baseSys = sys('Long base system prompt. '.repeat(20));
  const turn1 = [baseSys, usr('Opening turn message.'), bot('Opening assistant reply.'), ...staticTail];
  const turn2 = [
    baseSys,
    usr('Opening turn message.'),
    bot('Opening assistant reply.'),
    usr('Turn two player action.'),
    bot('Turn two narrator response.'),
    ...staticTail,
  ];
  const turn3 = [
    ...turn2.slice(0, -staticTail.length),
    usr('Turn three player action.'),
    bot('Turn three narrator response.'),
    ...staticTail,
  ];
  const downstreamWire = (msgs) => [
    msgs[0],
    sys('Sibling injected marker at seg 2.'),
    ...msgs.slice(1),
  ];

  const store = createStorage({});
  const logs = [];
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage: store,
    nowFn: () => 30_000,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  // Turn 2 arrives with BOTH stale Turn 1 wire and true Turn 2 wire (no timestamps, both overlap=6).
  const att2 = tele.observeOutbound({ scopeKey: 'char:snow:chat:1', messages: turn2 });
  logs.push(
    {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn1) }),
      response: JSON.stringify({
        id: 'stale-t1',
        usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 100 } },
      }),
    },
    {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn2) }),
      response: JSON.stringify({
        id: 'real-t2',
        usage: { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 960 } },
      }),
    }
  );
  assert.equal((await tele.scanNow()).matched, 1);
  const cu2 = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === att2.attempt
  );
  assert.equal(cu2?.details?.evidence, 'reported');
  assert.equal(cu2?.details?.hitPct, 80);

  // Stale Turn 1 wire was marked seen, so Turn 3 matches cleanly without snowballing.
  const att3 = tele.observeOutbound({ scopeKey: 'char:snow:chat:1', messages: turn3 });
  logs.unshift({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn3) }),
    response: JSON.stringify({
      id: 'real-t3',
      usage: { prompt_tokens: 1400, prompt_tokens_details: { cached_tokens: 1190 } },
    }),
  });
  assert.equal((await tele.scanNow()).matched, 1);
  const cu3 = (await store.getLogs()).find(
    (e) => e.event === 'response.cache_usage' && e.details.attempt === att3.attempt
  );
  assert.equal(cu3?.details?.evidence, 'reported');
  assert.equal(cu3?.details?.hitPct, 85);

  // Genuine reroll tie (same length and identical non-diff content) stays ambiguous.
  const sharedTail = [bot('Shared assistant response before reroll.'), usr('Shared user question for reroll.')];
  tele.observeOutbound({ scopeKey: 'char:tie-reroll:chat:1', messages: [sys('Original system'), ...sharedTail] });
  tele.observeOutbound({ scopeKey: 'char:tie-reroll:chat:1', messages: [sys('Reroll system!!'), ...sharedTail] });
  logs.unshift({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({
      model: 'google/gemini-3.8-flash',
      messages: [sys('Edited system!!'), ...sharedTail],
    }),
    response: JSON.stringify({
      id: 'ambig-reroll',
      usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 500 } },
    }),
  });
  const res = await tele.scanNow();
  assert.equal(res.matched, 0);
  assert.equal(res.reason, 'ambiguous');
});

test('v0.7.12: Astra review regressions — matched-first tie-break, Anthropic 2-msg aux guard, split-system collapse, system-less Anthropic/Bedrock, and Responses prompt_cache_breakpoint', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const mkFixture = async () => {
    const storage = createStorage({});
    const logs = [];
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => 30_000,
      scheduleFn: queueMicrotask,
    });
    t.after(() => tele.dispose());
    await tele.requestPermission();
    return {
      storage,
      logs,
      tele,
      latest: async () => (await storage.getLogs()).find((e) => e.event === 'response.cache_usage')?.details,
    };
  };

  // MAJOR 1a (Location 2): prefer strictly more matched segments over smaller symDiff.
  {
    const { logs, tele, latest } = await mkFixture();
    const tail = Array.from({ length: 6 }, (_, i) => usr(`Static post-chat instruction card #${i + 1} with stable wording.`));
    const baseSys = sys('Long base system prompt. '.repeat(20));
    const header = [baseSys, usr('Opening turn message.'), bot('Opening assistant reply.'), usr('Let me through!')];
    const t1 = [...header, ...tail];
    const t2 = [...header, bot('The captain waves you through.'), usr('I run down the stairs.'), ...tail];
    const inject = (msgs, n) => [msgs[0], ...Array.from({ length: n }, (_, i) => sys(`Retrieved memory #${i + 1}`)), ...msgs.slice(1)];
    tele.observeOutbound({ scopeKey: 'char:c:chat:a', messages: t2 });
    logs.push(
      {
        body: { messages: inject(t1, 1) },
        response: { id: 'stale-inj', usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 100 } } },
      },
      {
        body: { messages: inject(t2, 4) },
        response: { id: 'live-inj', usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 } } },
      }
    );
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await latest())?.hitPct, 80);
  }

  // MAJOR 1b (Location 1): equal matched counts must NOT override preferredScopeKey with shorter other-room attempt.
  {
    const { logs, tele, storage, latest } = await mkFixture();
    const tail = Array.from({ length: 6 }, (_, i) => usr(`Static post-chat instruction card #${i + 1} with stable wording.`));
    const baseSys = sys('Long base system prompt. '.repeat(20));
    const header = [baseSys, usr('Opening turn message.'), bot('Opening assistant reply.'), usr('Let me through!')];
    const t1 = [...header, ...tail];
    const t2 = [...header, bot('The captain waves you through.'), usr('I run down the stairs.'), ...tail];
    const spk = (msgs) =>
      msgs.map((m, i) => (i > 0 && i < msgs.length - 6 ? { ...m, content: `${m.role === 'assistant' ? 'Captain' : 'Player'}: ${m.content}` } : m));
    tele.observeOutbound({ scopeKey: 'char:c:chat:b', messages: t1 });
    const attA = tele.observeOutbound({ scopeKey: 'char:c:chat:a', messages: t2 });
    logs.push({
      body: { messages: spk(t2) },
      response: { id: 'room-a-wire', usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 } } },
    });
    tele.signalOutput({ char: { chaId: 'c' }, chat: { id: 'a' } });
    await new Promise((resolve) => setImmediate(resolve));
    await tele.waitForIdle();
    const cu = await latest();
    assert.equal(cu?.attempt, attA.attempt);
    assert.equal(cu?.hitPct, 80);
    assert.equal((await storage.getStats()).serverUsageCount, 1);
  }

  // MAJOR 2: 2-message Anthropic auxiliary must not steal multi-turn main, while 2-msg main still passes Pass 1.
  {
    const { logs, tele, latest } = await mkFixture();
    const s1 = 'Act as the narrator of a medieval fantasy setting.';
    const s2 = 'Keep all actions consistent with prior world history.';
    const last = 'Please have the guard open the gates at dawn.';
    const msgs = [sys(s1), sys(s2), usr('I have a pass from the king.'), bot('The captain nods and hands back your pass.'), usr(last)];
    const row = (id, m, read) => ({
      body: { system: `${s1}\n\n${s2}`, messages: m },
      response: { id, type: 'message', usage: { cache_read_input_tokens: read, input_tokens: 2000 - read } },
    });
    tele.observeOutbound({ scopeKey: 'char:anth:aux', messages: msgs });
    logs.push(row('aux-2msg', [usr(last)], 0));
    assert.equal((await tele.scanNow()).matched, 0);
    logs.unshift(row('main-full', msgs.slice(2), 1600));
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await latest())?.hitPct, 80);

    // Exact Pass-1 match for legitimate 2-message Anthropic main request still works.
    const twoMsg = [sys(s1), sys(s2), usr(last)];
    const att2 = tele.observeOutbound({ scopeKey: 'char:anth:two', messages: twoMsg });
    logs.unshift(row('main-2msg', [usr(last)], 1400));
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await latest())?.attempt, att2.attempt);
    assert.equal((await latest())?.hitPct, 70);
  }

  // MINOR 3: separate leading system blocks + collapsed adjacent user messages match Pass 1 exactly.
  for (const isBedrock of [false, true]) {
    const { logs, tele, latest } = await mkFixture();
    const s1 = 'Long character rules. '.repeat(20);
    const s2 = 'Long dynamic lore card. '.repeat(10);
    const mark = { cachePoint: { type: 'default' } };
    tele.observeOutbound({
      scopeKey: `char:split:${isBedrock}`,
      messages: [sys(s1), sys(s2), usr('Hello'), usr('World')],
    });
    const body = isBedrock
      ? {
          system: [{ text: s1 }, mark, { text: s2 }],
          messages: [{ role: 'user', content: [{ text: 'Hello\nWorld' }, mark] }],
        }
      : {
          system: [{ type: 'text', text: s1, cache_control: { type: 'ephemeral' } }, { type: 'text', text: s2 }],
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello\n\nWorld' }] }],
        };
    const response = isBedrock
      ? { metadata: { usage: { inputTokens: 200, cacheReadInputTokens: 800 } } }
      : { id: 'anth-split-1', type: 'message', model: 'claude-sonnet-4', usage: { input_tokens: 200, cache_read_input_tokens: 800 } };
    logs.push({ body, response });
    assert.equal((await tele.scanNow()).matched, 1);
    const cu = await latest();
    assert.equal(cu?.hitPct, 80);
    assert.equal(cu?.emittedToWireFirstDiff, null);
  }

  // MINOR 4: system-less Anthropic & Bedrock classify as 'anthropic'; OpenRouter OpenAI stays 'openai'.
  {
    const anthNoSys = extractWireMessages({
      model: 'claude-sonnet-4',
      max_tokens: 2048,
      messages: [usr([{ type: 'text', text: 'Hello\n\nWorld' }])],
    });
    assert.equal(anthNoSys.format, 'anthropic');

    const brNoSys = extractWireMessages({
      messages: [usr([{ text: 'Hello\n\nWorld' }, { cachePoint: { type: 'default' } }])],
    });
    assert.equal(brNoSys.format, 'anthropic');

    const orOai = extractWireMessages({
      model: 'anthropic/claude-sonnet-4',
      messages: [usr('Hello\n\nWorld')],
    });
    assert.equal(orOai.format, 'openai');

    const { logs, tele, latest } = await mkFixture();
    tele.observeOutbound({ scopeKey: 'char:nosys:anth', messages: [usr('Hello'), usr('World')] });
    logs.push({
      body: { model: 'claude-sonnet-4', max_tokens: 2048, messages: [usr([{ type: 'text', text: 'Hello\n\nWorld' }])] },
      response: { id: 'anth-nosys-1', type: 'message', usage: { input_tokens: 200, cache_read_input_tokens: 800 } },
    });
    assert.equal((await tele.scanNow()).matched, 1);
    assert.equal((await latest())?.hitPct, 80);
  }

  // MINOR 5: Responses API prompt_cache_breakpoint projects onto wirePinCount & wirePinSegs.
  {
    const { logs, tele, latest } = await mkFixture();
    const emitted = [sys('Pinned instructions.', { cachePoint: true }), usr('Player turn.')];
    const att = tele.observeOutbound({ scopeKey: 'char:resp:pin', messages: emitted });
    assert.equal(att.outbound.pinCount, 1);
    logs.push({
      url: 'https://api.openai.com/v1/responses',
      body: {
        model: 'gpt-5',
        input: [
          { role: 'developer', content: [{ type: 'input_text', text: 'Pinned instructions.', prompt_cache_breakpoint: true }] },
          { role: 'user', content: [{ type: 'input_text', text: 'Player turn.' }] },
        ],
      },
      response: {
        id: 'resp-pin-1',
        usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 } },
      },
    });
    assert.equal((await tele.scanNow()).matched, 1);
    const cu = await latest();
    assert.equal(cu?.hitPct, 90);
    assert.equal(cu?.wirePinCount, 1);
    assert.deepEqual(cu?.wirePinSegs, [1]);
    assert.equal(cu?.emittedToWireFirstDiff, null);
  }
});

test('v0.7.13-P2-2: pendingWireEntries retain wireSnap for 6-anchor full-prompt disambiguation while keeping indistinguishable ties unresolved', async (t) => {
  const staticTail = Array.from({ length: 6 }, (_, i) =>
    usr(`Static post-chat instruction card #${i + 1} with stable wording.`)
  );
  const baseSys = sys('Long base system prompt. '.repeat(20));
  const turn1 = [baseSys, usr('Opening turn message.'), bot('Opening assistant reply.'), ...staticTail];
  const turn2 = [
    baseSys,
    usr('Opening turn message.'),
    bot('Opening assistant reply.'),
    usr('Turn two player action.'),
    bot('Turn two narrator response.'),
    ...staticTail,
  ];
  const downstreamWire = (msgs) => [
    msgs[0],
    sys('Sibling injected marker at seg 2.'),
    ...msgs.slice(1),
  ];

  // 1) Distinguishable 6-anchor pending logs resolve uniquely to turn2 -> stream_pending.
  {
    const { logs, tele, latest } = await matchFixture(t);
    const att = tele.observeOutbound({ scopeKey: 'char:pend:chat:1', messages: turn2 });
    logs.push(
      {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        timestamp: 50_000,
        body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn1) }),
        response: 'Streamed Fetch',
      },
      {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        timestamp: 50_000,
        body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn2) }),
        response: 'Streamed Fetch',
      }
    );
    const scan = await tele.scanNow();
    assert.equal(scan.matched, 0);
    assert.equal(scan.pending, true);
    tele.signalOutput({ char: { chaId: 'pend' }, chat: { id: '1' } });
    const d = await latest();
    assert.equal(d.attempt, att.attempt);
    assert.equal(d.reason, 'stream_pending');
    assert.equal(Object.hasOwn(d.matchDiag, 'pendingDiag'), false);
  }

  // 2) Indistinguishable 6-anchor pending logs stay unresolved -> no_matching_fetch_log + pendingDiag.ambiguous === 2.
  {
    const { logs, tele, latest } = await matchFixture(t);
    const att = tele.observeOutbound({ scopeKey: 'char:pend:chat:2', messages: turn2 });
    logs.push(
      {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        timestamp: 50_000,
        body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn2) }),
        response: 'Streamed Fetch',
      },
      {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        timestamp: 50_000,
        body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: downstreamWire(turn2) }),
        response: 'Streamed Fetch',
      }
    );
    const scan = await tele.scanNow();
    assert.equal(scan.matched, 0);
    assert.equal(scan.pending, false);
    tele.signalOutput({ char: { chaId: 'pend' }, chat: { id: '2' } });
    const d = await latest();
    assert.equal(d.attempt, att.attempt);
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.equal(d.matchDiag.pendingDiag?.ambiguous, 2);
  }
});

test('Stage 1-B: response.cache_usage logs prevModelSame, prevCacheRead, prevGapSec, and emittedPrefixCharPct gap', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  let now = 50_000;
  const advance = (ms) => {
    now += ms;
  };
  const logs = [];
  const storage = createStorage({});
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage,
    nowFn: () => now,
    scheduleFn: queueMicrotask,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();
  const latest = async () => {
    await new Promise((r) => setImmediate(r));
    return (await storage.getLogs())[0].details;
  };

  const scopeKey = 'char:diag1b:chat:1';
  const baseSys = { role: 'system', content: 'A'.repeat(2000) };
  const turn1 = [baseSys, { role: 'user', content: 'turn 1 question with enough anchor text' }];
  const turn2 = [baseSys, { role: 'user', content: 'turn 1 question with enough anchor text' }, { role: 'assistant', content: 'reply 1 with enough anchor text' }, { role: 'user', content: 'turn 2 question with enough anchor text' }];
  const turn3 = [...turn2, { role: 'assistant', content: 'reply 2 with enough anchor text' }, { role: 'user', content: 'turn 3 question with enough anchor text' }];
  const turn4 = [...turn3, { role: 'assistant', content: 'reply 3 with enough anchor text' }, { role: 'user', content: 'turn 4 question with enough anchor text' }];
  const turn5 = [...turn4, { role: 'assistant', content: 'reply 4 with enough anchor text' }, { role: 'user', content: 'turn 5 question with enough anchor text' }];

  const send = async (msgs, model, cached, prompt, mutatedWireSys = null) => {
    tele.observeOutbound({ scopeKey, messages: msgs, outcome: 'relocated' });
    const wireMsgs = mutatedWireSys ? [{ role: 'system', content: mutatedWireSys }, ...msgs.slice(1)] : msgs;
    logs.push({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      status: 200,
      timestamp: now,
      body: JSON.stringify({ model, messages: wireMsgs }),
      response: JSON.stringify({ model, usage: { prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 10 } }),
    });
    await tele.scanNow();
    return latest();
  };

  const d1 = await send(turn1, 'google/gemini-4-carbon', 900, 1000);
  assert.equal(d1.prevModelSame, undefined);
  assert.equal(d1.prevCacheRead, undefined);
  assert.equal(d1.prevGapSec, undefined);

  advance(12_000);
  const d2 = await send(turn2, 'google/gemini-4-carbon', 0, 1200);
  assert.equal(d2.prevModelSame, true);
  assert.equal(d2.prevCacheRead, true);
  assert.equal(d2.prevGapSec, 12);
  assert.equal(d2.emittedPrefixCharPct, undefined);

  advance(5_000);
  const d3 = await send(turn3, 'google/gemini-helium', 0, 1400, 'B'.repeat(2000));
  assert.equal(d3.prevModelSame, false);
  assert.equal(d3.prevCacheRead, false);
  assert.equal(d3.prevGapSec, 5);
  assert.ok(typeof d3.emittedPrefixCharPct === 'number' && d3.emittedPrefixCharPct > d3.wirePrefixCharPct);

  advance(7_000);
  await send(turn4, 'google/gemini-helium', 0, 0);

  advance(3_000);
  const d5 = await send(turn5, 'google/gemini-helium', 100, 1500);
  assert.equal(d5.prevModelSame, true);
  assert.equal(d5.prevCacheRead, false);
  assert.equal(d5.prevGapSec, 10);

  // Delayed batch scan: two requests logged 90s apart scanned together must report prevGapSec === 90.
  const scope2 = 'char:diag1b:chat:2';
  const t1 = now;
  const t2 = t1 + 90_000;
  const { room: room2 } = tele.observeOutbound({ scopeKey: scope2, messages: turn1, outcome: 'relocated' });
  logs.unshift({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    timestamp: t1,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: turn1 }),
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 10 } }),
  });
  now = t2;
  tele.observeOutbound({ scopeKey: scope2, messages: turn2, outcome: 'relocated' });
  logs.unshift({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    timestamp: t2,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: turn2 }),
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 10 } }),
  });
  now = t2 + 20_000;
  await tele.scanNow();
  await new Promise((r) => setImmediate(r));
  const batchEntries = (await storage.getLogs())
    .filter((l) => l.event === 'response.cache_usage' && l.details.room === room2);
  const second = batchEntries.find((l) => l.details.promptTokens === 1200)?.details;
  assert.ok(second, 'expected second batch entry');
  assert.equal(second.prevGapSec, 90);
});

test('v0.7.17-P3: classifies all-empty-body fetch logs as fetch_body_unavailable without hiding mixed or prior parsedWire scans', async (t) => {
  // 1) All unparsed entries are empty body -> fetch_body_unavailable (including when own Jev logs are skipped)
  {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push(
      { url: 'https://openrouter.ai/api/alpha/decisions', body: '{}', response: '{}' },
      { url: 'https://openrouter.ai/api/v1/chat/completions', body: '', response: 'Streamed Fetch' },
      { url: 'https://openrouter.ai/api/v1/chat/completions', body: null, response: {} }
    );
    const scan = await tele.scanNow();
    assert.equal(scan.reason, 'fetch_body_unavailable');
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    const d = await latest();
    assert.equal(d.reason, 'fetch_body_unavailable');
    assert.equal(d.matchDiag.parsedWire, 0);
    assert.equal(d.matchDiag.unparsed.empty, 2);
    assert.equal(d.matchDiag.unparsed.total, 2);
  }

  // 2) Mixed unparsed (input + empty) stays no_matching_fetch_log
  {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push(
      { url: 'https://proxy.example/v1/responses', body: { input: 'plain' } },
      { url: 'https://proxy.example/v1/chat/completions', body: '' }
    );
    const scan = await tele.scanNow();
    assert.equal(scan.reason, 'no_matching_fetch_log');
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    assert.equal((await latest()).reason, 'no_matching_fetch_log');
  }

  // 3) parsedWire > 0 with empty entries stays no_matching_fetch_log
  {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push(
      { url: 'https://proxy.example/v1/chat/completions', body: '' },
      { url: 'https://proxy.example/v1/chat/completions', body: { messages: [usr('unrelated'.repeat(5))] }, timestamp: 50000, response: {} }
    );
    const scan = await tele.scanNow();
    assert.equal(scan.reason, 'no_matching_fetch_log');
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    assert.equal((await latest()).reason, 'no_matching_fetch_log');
  }

  // 4) Empty fetchLogs array stays empty_logs
  {
    const { tele, latest } = await matchFixture(t);
    const scan = await tele.scanNow();
    assert.equal(scan.reason, 'empty_logs');
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    assert.equal((await latest()).reason, 'empty_logs');
  }

  // 5) Prior scan saw parsedWire > 0; finalization scan sees all-empty bodies -> target keeps no_matching_fetch_log
  {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push({
      url: 'https://proxy.example/v1/chat/completions',
      body: { messages: [usr('unrelated-wire-msg'.repeat(4))] },
      timestamp: 50000,
      response: { usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } } },
    });
    assert.equal((await tele.scanNow()).reason, 'no_matching_fetch_log');
    logs.length = 0;
    logs.push({ url: 'https://proxy.example/v1/chat/completions', body: '', response: 'Streamed Fetch' });
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    const d = await latest();
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.equal(d.matchDiag.parsedWire, 1);
  }

  // 6) Prior scan had mixed unparsed (input + empty); retry scan has all-empty -> lastScanReason is fetch_body_unavailable,
  //    while finalized response.cache_usage retains mixed matchDiag and emits no_matching_fetch_log (no contradiction).
  {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push(
      { url: 'https://proxy.example/v1/responses', body: { input: 'plain' } },
      { url: 'https://proxy.example/v1/chat/completions', body: '' }
    );
    assert.equal((await tele.scanNow()).reason, 'no_matching_fetch_log');
    logs.length = 0;
    logs.push({ url: 'https://proxy.example/v1/chat/completions', body: '', response: 'Streamed Fetch' });
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    const d = await latest();
    assert.equal(tele.getStatus().lastScanReason, 'fetch_body_unavailable');
    assert.equal(d.reason, 'no_matching_fetch_log');
    assert.equal(d.matchDiag.unparsed.total, 2);
    assert.equal(d.matchDiag.unparsed.input, 1);
    assert.equal(d.matchDiag.unparsed.empty, 1);
  }
});

test('v0.7.19-P2: completedBadge.prefixPct uses outbound prefix on compact wire lower bound unless emittedToWireFirstDiff is at or before it', async (t) => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const runCase = async ({
    mutateWireSeg2 = false,
    mutatePrevWire = false,
    bridgeZero = false,
    changedZeroRetry = false,
  }) => {
    const local = new Map();
    const storage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(local) });
    const logs = [];
    const makeEl = () => {
      const attrs = new Map();
      const el = {
        children: [],
        parent: null,
        async getParent() { return el.parent; },
        async setAttribute(k, v) { attrs.set(k, String(v)); },
        async getAttribute(k) { return attrs.get(k) ?? null; },
        async setText() {},
        async setStyle() {},
        async appendChild(c) { c.parent = el; el.children.push(c); },
        async removeChild() {},
        async remove() {},
        async addEventListener() {},
        async getBoundingClientRect() { return { width: 1280, height: 800 }; },
      };
      return el;
    };
    const wrapper = makeEl();
    const chatText = makeEl();
    chatText.parent = wrapper;
    wrapper.children.push(chatText);
    const rootDoc = {
      async querySelector(sel) {
        if (sel === 'body') return makeEl();
        if (sel.includes('.chattext')) return chatText;
        return null;
      },
      async querySelectorAll() {
        return { async length() { return 0; }, async at() { return null; } };
      },
      async createElement() { return makeEl(); },
    };
    const scopeKey = 'char:badge:chat:1';
    const makeTele = () =>
      createCacheTelemetry({
        api: { getFetchLogs: async () => logs, getRootDocument: () => rootDoc },
        storage,
        nowFn: () => 50000,
        scheduleFn: queueMicrotask,
      });

    const tailSeg = usr('TAIL_ANCHOR_'.repeat(5));
    const turn1 = [
      sys((changedZeroRetry ? 'Q' : 'P').repeat(700)),
      usr('A'.repeat(250) + '1'.repeat(50)),
      tailSeg,
    ];
    const prevWire = mutatePrevWire
      ? [sys('[Memory] ' + turn1[0].content), ...turn1.slice(1)]
      : turn1;
    const s1 = await storage.saveScopeState(scopeKey, { marker: 1, frozenSentPrefix: turn1 });
    const tele1 = makeTele();
    await tele1.requestPermission();
    tele1.observeOutbound({
      scopeKey,
      messages: turn1,
      prevScopeState: null,
      scopeStateUpdatedAt: s1.updatedAt,
    });
    logs.unshift(makeUsageEntry('b-1', prevWire));
    assert.equal((await tele1.scanNow()).matched, 1);
    await tele1.dispose();

    const emitted2 = [sys('P'.repeat(700)), usr('A'.repeat(250) + '2'.repeat(50)), tailSeg];
    let prevStateFor2 = s1;
    if (bridgeZero || changedZeroRetry) {
      const zeroMessages = changedZeroRetry ? emitted2 : turn1;
      const z = makeTele();
      await z.requestPermission();
      const zeroState = await storage.saveScopeState(scopeKey, {
        marker: 'zero',
        frozenSentPrefix: zeroMessages,
      });
      z.observeOutbound({
        scopeKey,
        messages: zeroMessages,
        prevScopeState: s1,
        scopeStateUpdatedAt: zeroState.updatedAt,
      });
      const zEntry = makeUsageEntry('zero', zeroMessages);
      zEntry.response = JSON.stringify({ id: 'zero', usage: { prompt_tokens: 0 } });
      logs.unshift(zEntry);
      assert.equal((await z.scanNow()).matched, 1);
      await z.dispose();
      prevStateFor2 = zeroState;
    }

    const s2 = await storage.saveScopeState(scopeKey, { marker: 2 });
    const wire2 = mutateWireSeg2
      ? [sys('P'.repeat(700)), usr('A'.repeat(250) + '2'.repeat(49) + 'Z'), tailSeg]
      : emitted2;
    const tele2 = makeTele();
    t.after(() => tele2.dispose());
    await tele2.requestPermission();
    await tele2.requestDomPermission();
    tele2.observeOutbound({
      scopeKey,
      messages: emitted2,
      prevScopeState: prevStateFor2,
      scopeStateUpdatedAt: s2.updatedAt,
    });
    logs.unshift(makeUsageEntry('b-2', wire2));
    assert.equal((await tele2.scanNow()).matched, 1);
    tele2.signalOutput({
      char: { chaId: 'badge' },
      chat: { id: '1', message: [{ role: 'char', data: 'ok', chatId: 'b-msg-2' }] },
      messageIndex: 0,
    });
    await new Promise(setImmediate);
    const log = (await storage.getLogs())[0].details;
    const badge = (await storage.getResponseBadges()).find((b) => b.chatId === 'b-msg-2');
    const persistedSnap = await storage.getWireSnapshot(scopeKey);
    return { log, badge, persistedSnap };
  };

  // No earlier emittedToWireFirstDiff -> badge uses outbound 89.6%, while log preserves raw compact wire 66.0%.
  const clean = await runCase({ mutateWireSeg2: false });
  assert.equal(clean.log.wireFirstDiff.compact, true);
  assert.equal(clean.log.wirePrefixCharPct, 66);
  assert.equal(clean.log.emittedToWireFirstDiff, null);
  assert.equal(clean.badge.prefixPct, 89.6);

  // Downstream mutation at seg 2 (<= wireFirstDiff.seg) -> badge stays conservative at 66.0%.
  const mutated = await runCase({ mutateWireSeg2: true });
  assert.equal(mutated.log.wireFirstDiff.compact, true);
  assert.equal(mutated.log.emittedToWireFirstDiff.seg, 2);
  assert.equal(mutated.badge.prefixPct, 66);

  // m4: previous-turn downstream mutation at seg 1 (emittedDiffSeg <= wireFirstDiff.seg) -> badge stays conservative at 0%.
  const prevMutated = await runCase({ mutatePrevWire: true });
  assert.equal(prevMutated.log.wireFirstDiff.compact, true);
  assert.equal(prevMutated.log.wirePrefixCharPct, 0);
  assert.equal(prevMutated.log.emittedToWireFirstDiff, null);
  assert.equal(prevMutated.badge.prefixPct, 0);

  // MINOR-2: previous mutation survives reload + zero-token bridge (emittedDiffSeg preserved, badge stays 0%).
  const prevBridged = await runCase({ mutatePrevWire: true, bridgeZero: true });
  assert.equal(prevBridged.log.wireFirstDiff.compact, true);
  assert.equal(prevBridged.log.wirePrefixCharPct, 0);
  assert.equal(prevBridged.badge.prefixPct, 0);

  // MINOR-2: changed zero-token request followed by identical retry after reload stays 0% (no false 100%).
  const changedZero = await runCase({ changedZeroRetry: true });
  assert.equal(changedZero.log.wireFirstDiff.compact, true);
  assert.equal(changedZero.log.wirePrefixCharPct, 0);
  assert.equal(changedZero.badge.prefixPct, 0);
  assert.equal(changedZero.persistedSnap.bridgedZero, undefined);
});

test('v0.7.19-C4: response badge and telemetry show exact server promptTokens when cachedTokens is missing', async () => {
  // 1) Pure label formatting: positive promptTokens beats estTokens; missing/zero falls back to ~estTokens.
  assert.equal(
    formatResponseBadgeLabel({
      evidence: 'unavailable',
      permission: 'granted',
      prefixPct: 92.4,
      promptTokens: 29789,
      cachedTokens: null,
      estTokens: 33623,
    }),
    '[JC] 캐싱율 미측정 , 프리픽스 92.4%, 캐시토큰 -/총토큰 29,789t'
  );
  assert.equal(
    formatResponseBadgeLabel({
      evidence: 'unavailable',
      permission: 'granted',
      prefixPct: null,
      promptTokens: null,
      estTokens: 33623,
    }),
    '[JC] 캐싱율 미측정 , 프리픽스 기준턴, 캐시토큰 -/총토큰 ~33,623t'
  );
  assert.equal(
    formatResponseBadgeLabel({
      evidence: 'unavailable',
      permission: 'granted',
      prefixPct: null,
      promptTokens: 0,
      estTokens: 1200,
    }),
    '[JC] 캐싱율 미측정 , 프리픽스 기준턴, 캐시토큰 -/총토큰 ~1,200t'
  );

  // 2) End-to-end Gemini cached_tokens_missing scan persists promptTokens into stats and badge.
  const local = new Map();
  const driver = {
    getItem: async (k) => (local.has(k) ? local.get(k) : null),
    setItem: async (k, v) => {
      local.set(k, v);
      return true;
    },
    removeItem: async (k) => {
      local.delete(k);
      return true;
    },
  };
  const wire = [];
  const api = {
    getCharacterIndex: async () => 0,
    getChatIndex: async () => 0,
    getCurrentChat: async () => ({ id: 'gem-c4', message: [{ role: 'char', data: 'hi', chatId: 'gem-msg-1' }] }),
    getLocalPluginStorage: async () => driver,
    getFetchLogs: async () => wire,
  };
  const ctrl = createJevcacheController(api, { nowFn: () => 1_000_000 });
  await ctrl.saveSettings({ serverCacheTelemetry: true, showResponseBadge: true, debugLogging: true });
  await ctrl.requestFetchLogsPermission();
  const reqMsgs = [
    { role: 'system', content: 'Rules' },
    { role: 'user', memo: 'gem-u1', content: 'Hello Gemini' },
  ];
  const out = await ctrl.handleBeforeRequest(reqMsgs, 'model');
  wire.push({
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-helium:generateContent',
    body: { contents: [{ role: 'user', parts: [{ text: 'Hello Gemini' }] }], systemInstruction: { parts: [{ text: 'Rules' }] } },
    response: {
      modelVersion: 'gemini-4-helium',
      usageMetadata: { promptTokenCount: 29789 },
    },
  });
  ctrl.handleChatOutput({
    char: { chaId: 'c0' },
    chat: { id: 'gem-c4', message: [{ role: 'char', data: 'hi', chatId: 'gem-msg-1' }] },
    messageIndex: 0,
  });
  assert.equal((await ctrl.scanServerCacheNow()).matched, 1);
  await new Promise(setImmediate);
  const stats = await ctrl.getStats();
  assert.equal(stats.lastServerEvidence, 'unavailable');
  assert.equal(stats.lastServerPromptTokens, 29789);
  assert.equal(stats.lastServerCachedTokens, null);
  const rawLogs = await ctrl.getLogs();
  const usageLog = rawLogs.find((l) => l.event === 'response.cache_usage');
  assert.equal(usageLog?.details?.evidence, 'unavailable');
  assert.equal(usageLog?.details?.reason, 'cached_tokens_missing');
  assert.equal(usageLog?.details?.promptTokens, 29789);
  assert.ok(out.length >= 2);
});

test('v0.7.20-D5: unrecognized_response respShape, compact-wire effectivePrefixCharPct (<5pt gap), and non-self reentrant parentAttempt', async () => {
  // 1) parseServerUsage primitive-only respShape on unrecognized_response (no raw text)
  const htmlErr = parseServerUsage('<!doctype html><html><body>SECRET_TOKEN_XYZ</body></html>');
  assert.equal(htmlErr.reason, 'unrecognized_response');
  assert.deepEqual(htmlErr.respShape, {
    type: 'string',
    len: 57,
    sseLines: 0,
    hasDataPrefix: false,
    hasBraces: false,
    looksHtml: true,
  });
  assert.ok(!JSON.stringify(htmlErr).includes('SECRET_TOKEN_XYZ'));

  const badSse = parseServerUsage('data: {broken json\ndata: also broken');
  assert.equal(badSse.reason, 'unrecognized_response');
  assert.deepEqual(badSse.respShape, {
    type: 'string',
    len: 36,
    sseLines: 2,
    hasDataPrefix: true,
    hasBraces: false,
    looksHtml: false,
  });

  // 2) compact-wire promotion with <5pt gap logs emittedPrefixCharPct and effectivePrefixCharPct independently
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');
  const storage = createStorage({});
  const wire = [];
  let now = 1_000_000;
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => wire },
    storage,
    nowFn: () => now,
  });
  tele.configure({ serverCacheTelemetry: true, showResponseBadge: true, debugLogging: true });
  await tele.requestPermission();
  const baseBody = 'A'.repeat(1000) + 'X' + 'B'.repeat(40);
  const nextBody = 'A'.repeat(1000) + 'Y' + 'B'.repeat(40);
  const obs1 = tele.observeOutbound({
    scopeKey: 'd5-compact',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: baseBody }, { role: 'user', content: 'Turn 1' }],
    outcome: 'baseline_created',
  });
  wire.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({ messages: [{ role: 'system', content: baseBody }, { role: 'user', content: 'Turn 1' }] }),
    response: JSON.stringify({ model: 'm1', usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } } }),
    timestamp: now + 100,
  });
  await tele.scanNow();
  now += 5000;
  const obs2 = tele.observeOutbound({
    scopeKey: 'd5-compact',
    charIdx: 0,
    chatIdx: 0,
    messages: [
      { role: 'system', content: nextBody },
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Ok' },
      { role: 'user', content: 'Turn 2' },
    ],
    outcome: 'relocated',
  });
  assert.equal(obs2.parentAttempt, obs1.attempt);
  wire.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({
      messages: [
        { role: 'system', content: nextBody },
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Ok' },
        { role: 'user', content: 'Turn 2' },
      ],
    }),
    response: '<html>gateway error</html>',
    timestamp: now + 100,
  });
  await tele.scanNow();
  const logs = await storage.getLogs();
  const unrecLog = logs.find((l) => l.details?.reason === 'unrecognized_response');
  assert.ok(unrecLog?.details?.matchDiag?.respShape);
  assert.equal(unrecLog.details.matchDiag.respShape.looksHtml, true);
  assert.ok(!JSON.stringify(unrecLog.details.matchDiag.respShape).includes('gateway'));

  // 3) Reentrant passthrough preserves parentAttempt and never emits self-parent
  const reObs = tele.observeOutbound({
    scopeKey: 'd5-reent',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U1' }],
    outcome: 'baseline_created',
  });
  const rePass = tele.observeOutbound({
    scopeKey: 'd5-reent',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U1' }],
    outcome: 'reentrant_own_output_sealed',
  });
  assert.equal(rePass.attempt, reObs.attempt);
  assert.equal(rePass.parentAttempt, null, 'reused identical pending attempt must not self-parent');

  const reDiv = tele.observeOutbound({
    scopeKey: 'd5-reent',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: 'COMPLETELY DIFFERENT' }, { role: 'user', content: 'DIVERGENT' }],
    outcome: 'reentrant_own_output_sealed',
  });
  assert.notEqual(reDiv.attempt, reObs.attempt);
  assert.equal(reDiv.parentAttempt, reObs.attempt);

  // 3b) Reentrant parentAttempt is also preserved when serverCacheTelemetry is disabled
  const localTele = createCacheTelemetry({ api: { getFetchLogs: async () => [] }, storage, nowFn: () => now });
  localTele.configure({ serverCacheTelemetry: false, debugLogging: true, showResponseBadge: true });
  const lBase = localTele.observeOutbound({
    scopeKey: 'd5-local-reent',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: 'x'.repeat(200) }, { role: 'user', content: 'new' }],
    outcome: 'baseline_created',
  });
  const lSame = localTele.observeOutbound({
    scopeKey: 'd5-local-reent',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: 'x'.repeat(200) }, { role: 'user', content: 'new' }],
    outcome: 'reentrant_own_output_sealed',
  });
  assert.equal(lSame.attempt, lBase.attempt);
  assert.equal(lSame.parentAttempt, null);
  const lDiv = localTele.observeOutbound({
    scopeKey: 'd5-local-reent',
    charIdx: 0,
    chatIdx: 0,
    messages: [{ role: 'system', content: 'y'.repeat(200) }, { role: 'user', content: 'new' }],
    outcome: 'reentrant_own_output_sealed',
  });
  assert.notEqual(lDiv.attempt, lBase.attempt);
  assert.equal(lDiv.parentAttempt, lBase.attempt);
  await localTele.dispose();

  // 4) Compact wire <5pt gap promotion (persisted compact snapshot loaded after reload) emits both emittedPrefixCharPct and effectivePrefixCharPct
  const cMap = new Map();
  const cStorage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(cMap) });
  const cSys = { role: 'system', content: 'P'.repeat(10000) };
  const cTail = { role: 'user', content: 'T'.repeat(50) };
  const cUsr1 = { role: 'user', content: 'A'.repeat(250) + '1'.repeat(50) };
  const cUsr2 = { role: 'user', content: 'A'.repeat(250) + '2'.repeat(50) };
  const wPrev = [cSys, cUsr1, cTail];
  const wCurr = [cSys, cUsr2, cTail];
  const cWire = [];
  const makeCTele = () => {
    const t = createCacheTelemetry({ api: { getFetchLogs: async () => cWire }, storage: cStorage, nowFn: () => now });
    t.configure({ serverCacheTelemetry: true, showResponseBadge: true, debugLogging: true });
    return t;
  };
  const cs1 = await cStorage.saveScopeState('d5-gap', { marker: 1, frozenSentPrefix: wPrev });
  const cTele1 = makeCTele();
  await cTele1.requestPermission();
  cTele1.observeOutbound({ scopeKey: 'd5-gap', charIdx: 0, chatIdx: 0, messages: wPrev, outcome: 'baseline_created', scopeStateUpdatedAt: cs1.updatedAt });
  cWire.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({ messages: wPrev }),
    response: JSON.stringify({ model: 'm1', usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } } }),
    timestamp: now + 200,
  });
  await cTele1.scanNow();
  await cTele1.dispose();
  now += 2000;
  const cs2 = await cStorage.saveScopeState('d5-gap', { marker: 2 });
  const cTele2 = makeCTele();
  await cTele2.requestPermission();
  cTele2.observeOutbound({ scopeKey: 'd5-gap', charIdx: 0, chatIdx: 0, messages: wCurr, outcome: 'relocated', prevScopeState: cs1, scopeStateUpdatedAt: cs2.updatedAt });
  cWire.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({ messages: wCurr }),
    response: JSON.stringify({ model: 'm1', usage: { prompt_tokens: 110, prompt_tokens_details: { cached_tokens: 50 } } }),
    timestamp: now + 200,
  });
  await cTele2.scanNow();
  const gapLogs = await cStorage.getLogs();
  const lastUsage = gapLogs.find((l) => l.details?.promptTokens === 110)?.details;
  assert.ok(lastUsage);
  assert.equal(lastUsage.wireFirstDiff?.compact, true);
  assert.equal(typeof lastUsage.emittedPrefixCharPct, 'number');
  assert.equal(lastUsage.effectivePrefixCharPct, lastUsage.emittedPrefixCharPct);
  assert.ok(lastUsage.effectivePrefixCharPct - lastUsage.wirePrefixCharPct < 5);
  assert.ok(lastUsage.effectivePrefixCharPct > lastUsage.wirePrefixCharPct);
  tele.dispose();
  cTele2.dispose();
});

test('v0.7.21-A1: stale fetch log is never replayed after >120 completed wire entries without timestamps', async (t) => {
  const { logs, tele, latest, storage } = await matchFixture(t);
  const sharedSys = [
    sys('Shared system block alpha ' + 'A'.repeat(160)),
    sys('Shared system block beta ' + 'B'.repeat(160)),
    sys('Shared system block gamma ' + 'C'.repeat(160)),
  ];
  const sharedTail = [
    usr('Shared anchor user 1 ' + 'U'.repeat(120)),
    bot('Shared anchor assistant 1 ' + 'R'.repeat(120)),
    usr('Shared anchor user 2 ' + 'V'.repeat(120)),
  ];
  const req1Msgs = [...sharedSys, usr('Unique turn 1 payload ' + '1'.repeat(180)), ...sharedTail];
  const makeWire = (msgs, promptTokens, cachedTokens) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: msgs }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: 1027,
        prompt_tokens_details: { cached_tokens: cachedTokens },
      },
    }),
    // Deliberately omit numeric `timestamp` to match real RisuAI fetchLogs shape
  });

  // Attempt 1 matches wire #1 (42,649 / 13,306)
  tele.observeOutbound({ scopeKey: 'a1-room', messages: req1Msgs });
  logs.push(makeWire(req1Msgs, 42649, 13306));
  const r1 = await tele.scanNow();
  assert.equal(r1.matched, 1);
  assert.equal((await latest()).promptTokens, 42649);
  assert.equal((await latest()).cachedTokens, 13306);

  // Interpose 150 distinct completed wire entries (exceeds old MAX_SEEN_RESPONSES = 120)
  for (let i = 0; i < 150; i += 1) {
    logs.push(
      makeWire(
        [...sharedSys, usr(`Auxiliary filler ${i} ` + 'X'.repeat(140)), ...sharedTail],
        12000 + i,
        0
      )
    );
  }
  await tele.scanNow();

  // Later attempt shares 5/6 template anchors with wire #1
  const reqLaterMsgs = [
    ...sharedSys,
    usr('Unique turn 72 payload ' + '7'.repeat(240)),
    ...sharedTail,
  ];
  tele.observeOutbound({ scopeKey: 'a1-room', messages: reqLaterMsgs });

  // Case A: new response not yet present -> MUST NOT replay wire #1
  const rA = await tele.scanNow();
  assert.equal(rA.matched, 0, 'stale wire #1 must never be re-attributed after >120 intervening entries');
  const stAfterA = await storage.getStats();
  assert.equal(stAfterA.serverUsageCount, 1);
  assert.equal(stAfterA.serverPromptTokens, 42649);
  assert.equal(stAfterA.serverCachedTokens, 13306);

  // Case B: new response arrives -> matches cleanly (not ambiguous, not wire #1)
  const reqLaterEdited = [
    ...sharedSys,
    usr('Unique turn 72 payload ' + '7'.repeat(240) + ' (edited)'),
    ...sharedTail,
  ];
  logs.push(makeWire(reqLaterEdited, 55713, 51214));
  const rB = await tele.scanNow();
  assert.equal(rB.matched, 1);
  assert.equal((await latest()).promptTokens, 55713);
  assert.equal((await latest()).cachedTokens, 51214);
  assert.equal((await storage.getStats()).serverUsageCount, 2);
});

test('v0.7.21-A1: consumedResponses resists >1024 auxiliary flood and snapshotWatermark skips non-wire/HTTP>=400', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const logs = [];
  const driver = makeMapDriver(new Map());
  const storage = createStorage({ getLocalPluginStorage: async () => driver });
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage,
    nowFn: () => 1_700_000_000_000,
  });
  t.after(() => tele.dispose());
  tele.configure({ serverCacheTelemetry: true, showResponseBadge: true, debugLogging: true });

  const makeEntry = (idx, { status = 200, body, prompt = 1000 + idx, cached = 0 } = {}) => ({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status,
    body: body ?? JSON.stringify({ model: 'm', messages: [usr(`wm-${idx}`), bot(`rep-${idx}`)] }),
    response: JSON.stringify({
      model: 'm',
      usage: { prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: cached } },
    }),
  });

  // Pre-seed >120 live completed wire entries + non-wire & HTTP>=400 noise before requestPermission()
  for (let i = 0; i < 150; i += 1) logs.push(makeEntry(i));
  logs.push(makeEntry(9991, { status: 500 }));
  logs.push(makeEntry(9992, { body: JSON.stringify({ prompt_chat: true }) }));
  logs.push(makeEntry(9993, { body: '' }));
  await tele.requestPermission();

  // Attempt matching one of the pre-existing 150 watermark entries must NOT match it
  const oldTarget = [usr('wm-0'), bot('rep-0')];
  tele.observeOutbound({ scopeKey: 'wm-room', messages: oldTarget });
  assert.equal((await tele.scanNow()).matched, 0, 'snapshotWatermark must retain >120 live completed wire entries');

  // Now attribute a main-chat response, then flood >1024 auxiliary entries (exceeding MAX_SEEN_RESPONSES)
  const mainSys = [sys('Flood main system ' + 'S'.repeat(160)), sys('Flood main rules ' + 'M'.repeat(160))];
  const mainTail = [usr('Flood anchor 1 ' + 'A'.repeat(120)), bot('Flood anchor 2 ' + 'B'.repeat(120))];
  const mainMsgs = [...mainSys, usr('Flood main unique ' + 'Q'.repeat(160)), ...mainTail];
  tele.observeOutbound({ scopeKey: 'flood-room', messages: mainMsgs });
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'm', messages: mainMsgs }),
    response: JSON.stringify({
      model: 'm',
      usage: { prompt_tokens: 40000, prompt_tokens_details: { cached_tokens: 30000 } },
    }),
  });
  assert.equal((await tele.scanNow()).matched, 1);

  for (let i = 0; i < 1100; i += 1) {
    logs.push({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      status: 200,
      body: JSON.stringify({
        model: 'm',
        messages: [...mainSys, usr(`Flood aux ${i}`), ...mainTail],
      }),
      response: JSON.stringify({
        model: 'm',
        usage: { prompt_tokens: 5000 + i, prompt_tokens_details: { cached_tokens: 0 } },
      }),
    });
  }
  await tele.scanNow();

  // Consumed main response is STILL visible in host fetchLogs and must remain un-replayable
  tele.observeOutbound({
    scopeKey: 'flood-room',
    messages: [...mainSys, usr('Flood main retry unique ' + 'Z'.repeat(160)), ...mainTail],
  });
  const afterFlood = await tele.scanNow();
  assert.equal(afterFlood.matched, 0, 'consumed main response must survive >1024 auxiliary flood');
  assert.equal((await storage.getStats()).serverUsageCount, 1);

  // Rotate auxiliary entries out of host logs and scan again to exercise pruneSeenMap
  logs.splice(150, 1100);
  const afterRotate = await tele.scanNow();
  assert.equal(afterRotate.matched, 0);
  assert.equal((await storage.getStats()).serverUsageCount, 1);
  await tele.dispose();
});

test('v0.7.26-P2: classifyCacheMissHint, formatResponseBadgeLabel, and stale badge hint clearing', async () => {
  const { classifyCacheMissHint, createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  // 1) Unit classification cases
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 14.5,
      wirePrefixCharPct: 94.7,
      prevModelSame: true,
      prevGapSec: 2425,
      prevCacheRead: true,
      wirePinSegs: [5],
      wirePinMoved: true,
      wireFirstDiff: { seg: 5, diffKind: 'content_diff' },
    }),
    'server_ttl_likely_expired'
  );
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 0,
      wirePrefixCharPct: 94.9,
      prevModelSame: true,
      prevGapSec: 538,
      prevCacheRead: false,
      wirePinSegs: [5],
      wirePinMoved: false,
      wireFirstDiff: { seg: 5, diffKind: 'content_diff' },
      emittedToWireFirstDiff: null,
    }),
    'pinned_seg_changed'
  );
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 0,
      wirePrefixCharPct: 94.9,
      prevModelSame: true,
      prevGapSec: 538,
      prevCacheRead: false,
      wirePinSegs: [5],
      wirePinMoved: true,
      wireFirstDiff: { seg: 5, diffKind: 'content_diff' },
    }),
    'cold_gap_miss'
  );
  // Negative guards: healthy hit, compact lower bound, model unknown/changed, inserted pin, competing downstream diff
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 98.1,
      wirePrefixCharPct: 99.6,
      prevModelSame: true,
      prevGapSec: 2500,
    }),
    null
  );
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 0,
      wirePrefixCharPct: 94.9,
      prevModelSame: true,
      prevGapSec: 120,
      wirePinSegs: [5],
      wirePinMoved: false,
      wireFirstDiff: { seg: 5, diffKind: 'content_diff', compact: true },
    }),
    null
  );
  for (const prevModelSame of [null, false]) {
    assert.equal(
      classifyCacheMissHint({
        evidence: 'reported',
        hitPct: 0,
        wirePrefixCharPct: 95,
        prevModelSame,
        prevGapSec: 2425,
      }),
      null
    );
  }
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 0,
      wirePrefixCharPct: 95,
      prevModelSame: true,
      prevGapSec: 60,
      wirePinSegs: [5],
      wirePinMoved: false,
      wireFirstDiff: { seg: 5, diffKind: 'inserted' },
    }),
    null
  );
  assert.equal(
    classifyCacheMissHint({
      evidence: 'reported',
      hitPct: 0,
      wirePrefixCharPct: 95,
      prevModelSame: true,
      prevGapSec: 60,
      wirePinSegs: [5],
      wirePinMoved: false,
      wireFirstDiff: { seg: 5, diffKind: 'content_diff' },
      emittedToWireFirstDiff: { seg: 5 },
    }),
    null
  );

  // 2) formatResponseBadgeLabel exact strings
  const baseBadge = {
    evidence: 'reported',
    hitPct: 14.5,
    prefixPct: 94.7,
    cachedTokens: 21088,
    promptTokens: 145100,
  };
  assert.equal(
    formatResponseBadgeLabel(baseBadge),
    '[JC] 캐싱율 14.5% , 프리픽스 94.7%, 캐시토큰 21,088t/총토큰 145,100t'
  );
  assert.equal(
    formatResponseBadgeLabel({ ...baseBadge, missHint: 'server_ttl_likely_expired' }),
    '[JC] 캐싱율 14.5% , 프리픽스 94.7%, 캐시토큰 21,088t/총토큰 145,100t (긴공백)'
  );
  assert.equal(
    formatResponseBadgeLabel({ ...baseBadge, missHint: 'pinned_seg_changed' }),
    '[JC] 캐싱율 14.5% , 프리픽스 94.7%, 캐시토큰 21,088t/총토큰 145,100t (핀구간변경)'
  );
  assert.equal(
    formatResponseBadgeLabel({ ...baseBadge, missHint: 'cold_gap_miss' }),
    '[JC] 캐싱율 14.5% , 프리픽스 94.7%, 캐시토큰 21,088t/총토큰 145,100t (미적중공백)'
  );
  assert.equal(
    formatResponseBadgeLabel({ ...baseBadge, missHint: 'unknown_hint' }),
    formatResponseBadgeLabel(baseBadge)
  );
  assert.equal(
    formatResponseBadgeLabel({ ...baseBadge, evidence: 'unavailable', missHint: 'server_ttl_likely_expired' }),
    '[JC] 캐싱율 미측정 , 프리픽스 94.7%, 캐시토큰 -/총토큰 145,100t'
  );

  // 3) MINOR 3: persisted hinted badge -> unavailable preview -> 95% hit MUST clear stale hint
  const local = new Map();
  const plugin = new Map();
  const logs = [];
  let now = 1_000_000;
  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getFetchLogs: async () => logs,
    requestPluginPermission: async () => true,
  };
  const storage = createStorage(api);
  const tele = createCacheTelemetry({ api, storage, nowFn: () => now });
  await tele.configure({ ...DEFAULT_SETTINGS, serverCacheTelemetry: true, showResponseBadge: true });
  await tele.requestPermission();

  const sysMsg = { role: 'system', content: 'System prefix '.repeat(80) };
  const makeReq = (tailText) => [sysMsg, { role: 'user', content: tailText }];
  const scopeKey = 'char:c1:chat:hint-chat';
  const outputEvt = {
    char: { chaId: 'c1' },
    chat: { id: 'hint-chat', message: [{ role: 'char', chatId: 'reply-hint-1', data: 'Assistant reply' }] },
    characterIndex: 0,
    chatIndex: 0,
    messageIndex: 0,
  };
  const flushBadges = async () => {
    await tele.waitForIdle();
    await new Promise(setImmediate);
    return storage.getResponseBadges();
  };

  // Turn 0 baseline
  const r0 = makeReq('Initial turn ' + 'A'.repeat(120));
  tele.observeOutbound({ scopeKey, messages: r0 });
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r0 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 0 } },
    }),
  });
  await tele.scanNow();

  // Turn 1 after 40m gap with low hit -> sets missHint: 'server_ttl_likely_expired'
  now += 2_425_000;
  const r1 = makeReq('After gap turn ' + 'B'.repeat(120));
  tele.observeOutbound({ scopeKey, messages: r1 });
  tele.signalOutput(outputEvt);
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r1 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10200, prompt_tokens_details: { cached_tokens: 1000 } },
    }),
  });
  await tele.scanNow();
  let savedBadges = await flushBadges();
  assert.equal(savedBadges[0]?.missHint, 'server_ttl_likely_expired');

  // Pending/unavailable update on same message clears stale hint immediately
  now += 5_000;
  const r1b = makeReq('After gap turn retry ' + 'C'.repeat(120));
  tele.observeOutbound({ scopeKey, messages: r1b });
  tele.signalOutput(outputEvt);
  savedBadges = await flushBadges();
  assert.equal(savedBadges[0]?.missHint, undefined);

  // Subsequent 95% hit on same message must NOT resurrect stale hint
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r1b }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10300, prompt_tokens_details: { cached_tokens: 9800 } },
    }),
  });
  await tele.scanNow();
  savedBadges = await flushBadges();
  assert.equal(savedBadges[0]?.hitPct, 95.1);
  assert.equal(savedBadges[0]?.missHint, undefined);

  // 4) MINOR 1: delayed older attempt completion must NOT overwrite newer badge bound to same message
  now += 2_425_000;
  const r2 = makeReq('Delayed attempt two ' + 'D'.repeat(120));
  tele.observeOutbound({ scopeKey, messages: r2 });
  tele.signalOutput(outputEvt);
  const badgeBeforeRetry = (await flushBadges())[0];
  assert.ok(badgeBeforeRetry?.badgeId);

  now += 5_000;
  const r3 = makeReq('Newer retry attempt three ' + 'E'.repeat(120));
  tele.observeOutbound({ scopeKey, messages: r3 });
  tele.signalOutput(outputEvt);
  const retryBadge = (await flushBadges())[0];
  assert.notEqual(retryBadge?.badgeId, badgeBeforeRetry.badgeId);
  assert.equal(retryBadge?.missHint, undefined);

  // Older attempt (r2) completes late with 9.8% / server_ttl_likely_expired
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r2 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10200, prompt_tokens_details: { cached_tokens: 1000 } },
    }),
  });
  const scanOld = await tele.scanNow();
  assert.equal(scanOld.matched, 1, 'older delayed attempt must match and reach upsertBadge');
  const usageLogsAfterOld = (await storage.getLogs()).filter((l) => l.event === 'response.cache_usage');
  assert.equal(usageLogsAfterOld[0]?.details?.missHint, 'server_ttl_likely_expired');
  savedBadges = await flushBadges();
  assert.equal(savedBadges[0]?.badgeId, retryBadge.badgeId, 'delayed older attempt must not replace newer badgeId');
  assert.equal(savedBadges[0]?.missHint, undefined, 'delayed older attempt must not resurrect stale missHint');
  assert.notEqual(savedBadges[0]?.hitPct, 9.8, 'delayed older attempt must not overwrite newer hitPct');

  await new Promise((resolve) => setTimeout(resolve, 3350));
  savedBadges = await flushBadges();
  assert.equal(savedBadges[0]?.badgeId, retryBadge.badgeId);
  assert.equal(savedBadges[0]?.missHint, undefined);
  assert.equal(savedBadges[0]?.evidence, 'unavailable');

  // Completing r3 cleanly with 95.1% updates the badge normally
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r3 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10300, prompt_tokens_details: { cached_tokens: 9800 } },
    }),
  });
  await tele.scanNow();
  savedBadges = await flushBadges();
  assert.equal(savedBadges[0]?.badgeId, retryBadge.badgeId);
  assert.equal(savedBadges[0]?.hitPct, 95.1);
  assert.equal(savedBadges[0]?.missHint, undefined);
  await tele.dispose();
});

test('fetch_body_unavailable UX lifecycle: badge suffix, bound-before/after finalization, late reported upgrade, retry clearing, and stats reason', async () => {
  assert.equal(
    formatResponseBadgeLabel({
      evidence: 'unavailable',
      permission: 'granted',
      hitPct: null,
      prefixPct: 95,
      cachedTokens: null,
      promptTokens: null,
      estTokens: 12000,
      unavailableReason: 'fetch_body_unavailable',
    }),
    '[JC] 캐싱율 미측정 , 프리픽스 95%, 캐시토큰 -/총토큰 ~12,000t (본문미노출)'
  );
  assert.equal(
    formatResponseBadgeLabel({
      evidence: 'unavailable',
      permission: 'granted',
      hitPct: null,
      prefixPct: 95,
      cachedTokens: null,
      promptTokens: null,
      estTokens: 12000,
      unavailableReason: 'no_matching_fetch_log',
    }),
    '[JC] 캐싱율 미측정 , 프리픽스 95%, 캐시토큰 -/총토큰 ~12,000t'
  );

  const local = new Map();
  const plugin = new Map();
  const logs = [];
  let now = 2_000_000;
  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getFetchLogs: async () => logs,
    requestPluginPermission: async () => true,
  };
  const { createStorage: createTeleStorage } = await import('../src/storage.js');
  const { createCacheTelemetry: createTele } = await import('../src/telemetry.js');
  const storage = createTeleStorage(api);
  const tele = createTele({ api, storage, nowFn: () => now });
  await tele.configure({ ...DEFAULT_SETTINGS, serverCacheTelemetry: true, showResponseBadge: true });
  await tele.requestPermission();

  const scopeKey = 'char:c1:chat:empty-body';
  const makeReq = (txt) => [{ role: 'system', content: 'Sys '.repeat(50) }, { role: 'user', content: txt }];
  const makeOutEvt = (chatId) => ({
    char: { chaId: 'c1' },
    chat: { id: 'empty-body', message: [{ role: 'char', chatId, data: 'Reply' }] },
    characterIndex: 0,
    chatIndex: 0,
    messageIndex: 0,
  });
  const flush = async () => {
    await tele.waitForIdle();
    await new Promise(setImmediate);
    return storage.getResponseBadges();
  };

  // All fetch logs have empty request bodies
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: '',
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000 } }),
  });

  // 1) Bound BEFORE finalization: provisional badge updates to unavailableReason='fetch_body_unavailable'
  const r1 = makeReq('Attempt one ' + 'A'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r1 });
  tele.signalOutput(makeOutEvt('reply-u1'));
  await new Promise((resolve) => setTimeout(resolve, 3350));
  let saved = await flush();
  assert.equal(saved[0]?.unavailableReason, 'fetch_body_unavailable');
  assert.ok(formatResponseBadgeLabel(saved[0]).endsWith('(본문미노출)'));
  let st = await storage.getStats();
  assert.equal(st.lastServerEvidence, 'unavailable');
  assert.equal(st.lastServerUnavailableReason, 'fetch_body_unavailable');

  // 2) Late exact reported response upgrades the finalized attempt and clears unavailableReason
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r1 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 9200 } },
    }),
  });
  const up = await tele.scanNow();
  assert.equal(up.matched, 1);
  saved = await flush();
  assert.equal(saved[0]?.evidence, 'reported');
  assert.equal(saved[0]?.hitPct, 92);
  assert.equal(saved[0]?.unavailableReason, undefined);
  st = await storage.getStats();
  assert.equal(st.lastServerEvidence, 'reported');
  assert.equal(st.lastServerUnavailableReason, null);

  // 3) Bound AFTER finalization (unscoped after-request finalizes before chat output binds chatId)
  logs.length = 0;
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: '',
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000 } }),
  });
  now += 10_000;
  const r2 = makeReq('Attempt two ' + 'B'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r2 });
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  await new Promise((resolve) => setTimeout(resolve, 3350));
  await tele.waitForIdle();
  tele.signalOutput(makeOutEvt('reply-u2'));
  saved = await flush();
  assert.equal(saved[0]?.chatId, 'reply-u2');
  assert.equal(saved[0]?.unavailableReason, 'fetch_body_unavailable');
  assert.ok(formatResponseBadgeLabel(saved[0]).endsWith('(본문미노출)'));

  // 4) Newer retry on same message clears stale unavailableReason; older delayed response cannot overwrite it
  now += 5_000;
  const r3 = makeReq('Attempt three retry ' + 'C'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r3 });
  tele.signalOutput(makeOutEvt('reply-u2'));
  saved = await flush();
  assert.equal(saved[0]?.unavailableReason, undefined, 'fresh retry provisional badge must clear stale unavailableReason');
  const r3BadgeId = saved[0]?.badgeId;
  // Old r2 completes late with fetch_body_unavailable or reported low hit -> must NOT overwrite r3
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r2 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 9000, prompt_tokens_details: { cached_tokens: 100 } },
    }),
  });
  await tele.scanNow();
  saved = await flush();
  assert.equal(saved[0]?.badgeId, r3BadgeId);
  assert.equal(saved[0]?.hitPct, null);
  assert.equal(saved[0]?.unavailableReason, undefined);

  await tele.dispose();
});

test('R2 m3: late older telemetry does not overwrite newer lastServer* stats while preserving cumulative totals and same-attempt upgrades', async () => {
  let now = 1_760_100_000_000;
  const local = new Map();
  const plugin = new Map();
  const logs = [];
  const api = {
    pluginStorage: makeMapDriver(plugin),
    getLocalPluginStorage: async () => makeMapDriver(local),
    getFetchLogs: async () => logs,
    requestPluginPermission: async () => true,
  };
  const { createStorage: createTeleStorage } = await import('../src/storage.js');
  const { createCacheTelemetry: createTele } = await import('../src/telemetry.js');
  const storage = createTeleStorage(api);
  const tele = createTele({ api, storage, nowFn: () => now });
  await tele.configure({
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    serverCacheTelemetry: true,
    showResponseBadge: false,
  });
  await tele.requestPermission();
  const scopeKey = 'char:m3:chat:1';
  const makeReq = (tag) => [
    { role: 'system', content: 'System prompt '.repeat(40) },
    { role: 'user', content: tag },
  ];

  // (a) Newer attempt r2 finalizes as fetch_body_unavailable; late older r1 reports 1% ->
  // cumulative stats increment, but lastServer* stays r2's fetch_body_unavailable.
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: '',
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000 } }),
  });
  const r1 = makeReq('M3 older one ' + '1'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r1 });
  now += 5_000;
  const r2 = makeReq('M3 newer two ' + '2'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r2 });
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  await new Promise((resolve) => setTimeout(resolve, 3350));
  await tele.waitForIdle();
  let st = await storage.getStats();
  assert.equal(st.lastServerEvidence, 'unavailable');
  assert.equal(st.lastServerUnavailableReason, 'fetch_body_unavailable');
  assert.equal(st.serverUsageCount || 0, 0);

  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r1 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 100 } },
    }),
  });
  await tele.scanNow();
  await tele.waitForIdle();
  st = await storage.getStats();
  assert.equal(st.serverUsageCount, 1, 'cumulative count must still increment for late older reported usage');
  assert.equal(st.serverPromptTokens, 10000);
  assert.equal(st.serverCachedTokens, 100);
  assert.equal(st.lastServerEvidence, 'unavailable', 'late older r1 must NOT overwrite newer r2 lastServerEvidence');
  assert.equal(st.lastServerUnavailableReason, 'fetch_body_unavailable');
  assert.equal(st.lastServerHitPct, null);

  // (b) Same-attempt late upgrade on r2 updates lastServer* cleanly to 80%
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r2 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 8000 } },
    }),
  });
  await tele.scanNow();
  await tele.waitForIdle();
  st = await storage.getStats();
  assert.equal(st.serverUsageCount, 2);
  assert.equal(st.lastServerEvidence, 'reported');
  assert.equal(st.lastServerUnavailableReason, null);
  assert.equal(st.lastServerHitPct, 80);

  // (c) Newer attempt r4 completes at 92%; late older r3 finalizing unavailable must NOT overwrite r4
  logs.splice(0, logs.length, {
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: '',
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000 } }),
  });
  now += 5_000;
  const r3 = makeReq('M3 older three ' + '3'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r3 });
  tele.signalOutput(null, 0, { trigger: 'after_request' });
  await tele.waitForIdle();
  now += 500;
  const r4 = makeReq('M3 newer four ' + '4'.repeat(100));
  tele.observeOutbound({ scopeKey, messages: r4 });
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: r4 }),
    response: JSON.stringify({
      model: 'google/gemini-4-carbon',
      usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 9200 } },
    }),
  });
  await tele.scanNow();
  await tele.waitForIdle();
  st = await storage.getStats();
  assert.equal(st.lastServerEvidence, 'reported');
  assert.equal(st.lastServerHitPct, 92);
  assert.equal(st.lastServerUnavailableReason, null);

  // Remove r4 log so r3's armed finalization timer settles as fetch_body_unavailable
  logs.splice(0, logs.length, {
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: '',
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000 } }),
  });
  await new Promise((resolve) => setTimeout(resolve, 3350));
  await tele.waitForIdle();
  const allLogs = await storage.getLogs();
  const r3Unavail = allLogs.find(
    (entry) =>
      entry.event === 'response.cache_usage' &&
      entry.details?.attempt === 3 &&
      entry.details?.evidence === 'unavailable' &&
      entry.details?.reason === 'fetch_body_unavailable'
  );
  assert.ok(r3Unavail, 'r3 must actually finalize as unavailable (fetch_body_unavailable)');
  st = await storage.getStats();
  assert.equal(st.lastServerEvidence, 'reported', 'late older r3 unavailable must NOT overwrite newer r4 reported');
  assert.equal(st.lastServerHitPct, 92);
  assert.equal(st.lastServerUnavailableReason, null);

  await tele.dispose();
});

test('A5: parseServerUsage merges streaming chunks without clobbering valid counters with null or empty {}', () => {
  // Anthropic message_start (30 + 70 cached) + message_delta (null cached, output 20)
  const anthSse = [
    { type: 'message_start', message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 30, cache_read_input_tokens: 70 } } },
    { type: 'message_delta', usage: { output_tokens: 20, cache_read_input_tokens: null, input_tokens: null } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const anth = parseServerUsage(anthSse);
  assert.equal(anth.evidence, 'reported');
  assert.equal(anth.promptTokens, 100);
  assert.equal(anth.cachedTokens, 70);
  assert.equal(anth.completionTokens, 20);

  // OpenAI valid chunk + trailing empty {} + trailing completion-only chunk
  const oaiSse = [
    { model: 'google/gemini-4-carbon', usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 70 } } },
    { model: 'google/gemini-4-carbon', usage: {} },
    { model: 'google/gemini-4-carbon', usage: { completion_tokens: 25, prompt_tokens_details: { cached_tokens: null } } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const oai = parseServerUsage(oaiSse);
  assert.equal(oai.evidence, 'reported');
  assert.equal(oai.promptTokens, 100);
  assert.equal(oai.cachedTokens, 70);
  assert.equal(oai.completionTokens, 25);

  // Gemini valid usageMetadata + trailing empty {}
  const gemSse = [
    { modelVersion: 'gemini-4-carbon', usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 70 } },
    { usageMetadata: {} },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const gem = parseServerUsage(gemSse);
  assert.equal(gem.evidence, 'reported');
  assert.equal(gem.promptTokens, 100);
  assert.equal(gem.cachedTokens, 70);

  // Explicit 0 cached tokens is preserved; absent cached tokens stays unavailable (cached_tokens_missing)
  const zeroSse = [
    { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 0 } } },
    { type: 'message_delta', usage: { output_tokens: 10, cache_read_input_tokens: null } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const zero = parseServerUsage(zeroSse);
  assert.equal(zero.evidence, 'reported');
  assert.equal(zero.cachedTokens, 0);

  const absent = parseServerUsage(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 10 } }));
  assert.equal(absent.evidence, 'unavailable');
  assert.equal(absent.reason, 'cached_tokens_missing');

  // Partial camelCase metadata.usage chunks merge independently in either order
  const camelForward = [
    { metadata: { usage: { inputTokens: 30 } } },
    { metadata: { usage: { cacheReadInputTokens: 70, outputTokens: 20 } } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const cf = parseServerUsage(camelForward);
  assert.equal(cf.evidence, 'reported');
  assert.equal(cf.promptTokens, 100);
  assert.equal(cf.cachedTokens, 70);
  assert.equal(cf.hitPct, 70);
  assert.equal(cf.completionTokens, 20);

  const camelReverse = [
    { metadata: { usage: { outputTokens: 20 } } },
    { metadata: { usage: { inputTokens: 30, cacheReadInputTokens: 70 } } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const cr = parseServerUsage(camelReverse);
  assert.equal(cr.evidence, 'reported');
  assert.equal(cr.promptTokens, 100);
  assert.equal(cr.cachedTokens, 70);
  assert.equal(cr.hitPct, 70);
  assert.equal(cr.completionTokens, 20);

  // OpenAI-compatible partial usage chunks carrying cache_read_input_tokens alias stay openai
  const oaiAlias1 = [
    { usage: { prompt_tokens: 100, cache_read_input_tokens: 70 } },
    { usage: { completion_tokens: 20, cache_read_input_tokens: null } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const oa1 = parseServerUsage(oaiAlias1);
  assert.equal(oa1.format, 'openai');
  assert.equal(oa1.evidence, 'reported');
  assert.equal(oa1.hitPct, 70);
  assert.equal(oa1.completionTokens, 20);

  const oaiAlias2 = [
    { usage: { prompt_tokens: 100 } },
    { usage: { completion_tokens: 20, cache_read_input_tokens: 70 } },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const oa2 = parseServerUsage(oaiAlias2);
  assert.equal(oa2.format, 'openai');
  assert.equal(oa2.evidence, 'reported');
  assert.equal(oa2.hitPct, 70);
  assert.equal(oa2.completionTokens, 20);
});

test('A6: paired hooks and coalesced unscoped callbacks preserve Room B snapshot and auto-collect Room B', async () => {
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  const { createStorage } = await import('../src/storage.js');

  const msgs = (tag) => [
    { role: 'system', content: `Room ${tag} settings` },
    { role: 'user', content: `Hello from room ${tag}` },
  ];
  const makeRecord = (tag, pending = false) => ({
    status: 200,
    timestamp: 50000,
    body: JSON.stringify({ messages: msgs(tag) }),
    response: pending
      ? 'Streamed Fetch'
      : JSON.stringify({
          id: tag,
          usage: {
            prompt_tokens: 100,
            prompt_tokens_details: { cached_tokens: tag === 'A' ? 70 : 90 },
          },
        }),
  });

  const makeHarness = async () => {
    const logs = [];
    const deletedSnapshots = [];
    const queued = new Map();
    const storage = createStorage({});
    const origDelete = storage.deleteWireSnapshot.bind(storage);
    storage.deleteWireSnapshot = async (key) => {
      deletedSnapshots.push(key);
      await origDelete(key);
    };
    await storage.saveWireSnapshot('room-B', {
      throughUpdatedAt: '2026-12-27T08:30:00.000Z',
      snap: [{ role: 'system', fp: 'test', tok: 30, len: 100 }],
    });
    let now = 50000;
    let id = 0;
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => now,
      scheduleFn: (fn, ms) => {
        queued.set(++id, { fn, ms });
        return id;
      },
      clearTimerFn: (key) => queued.delete(key),
    });
    await tele.requestPermission();
    const idle = async () => {
      await tele.waitForIdle();
      await new Promise((r) => setImmediate(r));
    };
    const drain = async () => {
      while (queued.size > 0) {
        const [key, { fn, ms }] = queued.entries().next().value;
        queued.delete(key);
        now += ms;
        await fn();
        await idle();
      }
    };
    const attA = tele.observeOutbound({
      scopeKey: 'room-A',
      messages: msgs('A'),
      scopeStateUpdatedAt: '2026-12-27T08:31:00.000Z',
    });
    const attB = tele.observeOutbound({
      scopeKey: 'room-B',
      messages: msgs('B'),
      scopeStateUpdatedAt: '2026-12-27T08:31:00.000Z',
    });
    logs.push(makeRecord('B', true), makeRecord('A', false));
    return {
      logs,
      deletedSnapshots,
      storage,
      tele,
      attA,
      attB,
      advance: (ms) => {
        now += ms;
      },
      idle,
      drain,
    };
  };

  // 1) Paired hooks: unscoped after_request matches A -> trailing unscoped script_output must NOT finalize B
  {
    const h = await makeHarness();
    h.tele.signalOutput(null, 0, { trigger: 'after_request' });
    await h.idle();
    h.advance(100);
    h.tele.signalOutput(null, 600, { trigger: 'script_output' });
    await h.drain();
    const entries = await h.storage.getLogs();
    assert.ok(
      entries.some((l) => l.event === 'response.cache_usage' && l.details.attempt === h.attA.attempt && l.details.evidence === 'reported')
    );
    assert.ok(
      !entries.some((l) => l.event === 'response.cache_usage' && l.details.attempt === h.attB.attempt && l.details.evidence === 'unavailable')
    );
    assert.equal(h.deletedSnapshots.includes('room-B'), false);
    assert.ok((await h.storage.getWireSnapshot('room-B')) !== null);
    assert.equal((await h.storage.getStats()).lastServerEvidence, 'reported');
    await h.tele.dispose();
  }

  // 2) Paired hooks: scoped chat_output matches A -> trailing unscoped after_request must NOT finalize B
  {
    const logs = [];
    const deletedSnapshots = [];
    const queued = new Map();
    const storage = createStorage({});
    const origDelete = storage.deleteWireSnapshot.bind(storage);
    storage.deleteWireSnapshot = async (key) => {
      deletedSnapshots.push(key);
      await origDelete(key);
    };
    await storage.saveWireSnapshot('char:b:chat:1', {
      throughUpdatedAt: '2026-12-27T08:30:00.000Z',
      snap: [{ role: 'system', fp: 'test', tok: 30, len: 100 }],
    });
    let now = 50000;
    let id = 0;
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => now,
      scheduleFn: (fn, ms) => {
        queued.set(++id, { fn, ms });
        return id;
      },
      clearTimerFn: (key) => queued.delete(key),
    });
    await tele.requestPermission();
    const idle = async () => {
      await tele.waitForIdle();
      await new Promise((r) => setImmediate(r));
    };
    const drain = async () => {
      while (queued.size > 0) {
        const [key, { fn, ms }] = queued.entries().next().value;
        queued.delete(key);
        now += ms;
        await fn();
        await idle();
      }
    };
    const attA = tele.observeOutbound({
      scopeKey: 'char:a:chat:1',
      messages: msgs('A'),
      scopeStateUpdatedAt: '2026-12-27T08:31:00.000Z',
    });
    const attB = tele.observeOutbound({
      scopeKey: 'char:b:chat:1',
      messages: msgs('B'),
      scopeStateUpdatedAt: '2026-12-27T08:31:00.000Z',
    });
    logs.push(makeRecord('B', true), makeRecord('A', false));
    tele.signalOutput({ char: { chaId: 'a' }, chat: { id: '1' } }, 0, { trigger: 'chat_output' });
    await idle();
    now += 50;
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    await drain();
    const entries = await storage.getLogs();
    assert.ok(
      entries.some((l) => l.event === 'response.cache_usage' && l.details.attempt === attA.attempt && l.details.evidence === 'reported')
    );
    assert.ok(
      !entries.some((l) => l.event === 'response.cache_usage' && l.details.attempt === attB.attempt && l.details.evidence === 'unavailable')
    );
    assert.equal(deletedSnapshots.includes('char:b:chat:1'), false);
    assert.ok((await storage.getWireSnapshot('char:b:chat:1')) !== null);
    await tele.dispose();
  }

  // 3) Coalesced overlapping unscoped callbacks (m1): A matches immediately, B completes 200ms later via timer (no manual scanNow!)
  {
    const h = await makeHarness();
    h.tele.signalOutput(null, 0, { trigger: 'after_request' });
    h.tele.signalOutput(null, 0, { trigger: 'after_request' });
    await h.idle();
    h.advance(200);
    h.logs[0] = makeRecord('B', false);
    await h.drain();
    const entries = await h.storage.getLogs();
    assert.ok(
      entries.some((l) => l.event === 'response.cache_usage' && l.details.attempt === h.attA.attempt && l.details.hitPct === 70),
      'Room A must report 70%'
    );
    assert.ok(
      entries.some((l) => l.event === 'response.cache_usage' && l.details.attempt === h.attB.attempt && l.details.hitPct === 90),
      'Room B must be auto-collected with 90% by scheduled retry timer'
    );
    await h.tele.dispose();
  }
});

test('C1: completed ambiguous response watermark prevents stale cascade and misattribution while preserving original contenders', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');

  const tail = Array.from({ length: 6 }, (_, i) =>
    (i % 2 === 0 ? bot : usr)(`Shared anchor turn ${i} wording preserved across retries.`)
  );
  const mainPrompt = [sys('Base room prompt. '.repeat(200)), ...tail];
  const makeGeminiWire = (id, cached, { editFirstTail = true, sysOverride = null } = {}) => {
    const bodyTail = tail.map((m, i) =>
      i === 0 && editFirstTail ? { ...m, content: `Edited: ${m.content}` } : m
    );
    return {
      body: {
        systemInstruction: { parts: [{ text: sysOverride ?? mainPrompt[0].content }] },
        contents: [usr('start'), ...bodyTail].map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
      },
      // Intentionally omit timestamp to reproduce retained fetch entries without usable timestamps.
      response: {
        responseId: `wm-res-${id}`,
        modelVersion: 'gemini-helium',
        usageMetadata: { promptTokenCount: 5000, cachedContentTokenCount: cached },
      },
    };
  };
  const makeVariant = (extra) => [sys(`${extra} ${mainPrompt[0].content}`), ...tail];

  const makeHarness = async () => {
    let time = Date.parse('2026-12-28T09:10:00.000Z');
    const logs = [];
    const queued = [];
    const storage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(new Map()) });
    const tele = createCacheTelemetry({
      api: { getFetchLogs: async () => logs },
      storage,
      nowFn: () => time,
      scheduleFn: (fn) => {
        queued.push(fn);
        return queued.length;
      },
      clearTimerFn: () => {},
    });
    t.after(() => tele.dispose());
    tele.configure({ serverCacheTelemetry: true, showResponseBadge: true, debugLogging: true });
    await tele.requestPermission();
    const scanFinalize = async () => {
      tele.signalOutput(null, 0, { trigger: 'after_request' });
      await tele.waitForIdle();
      await new Promise((r) => setImmediate(r));
      while (queued.length) {
        await queued.shift()();
        await tele.waitForIdle();
        await new Promise((r) => setImmediate(r));
      }
    };
    const usageLogs = async () =>
      (await storage.getLogs()).filter((l) => l.event === 'response.cache_usage').map((l) => l.details);
    return {
      logs,
      tele,
      storage,
      scanFinalize,
      usageLogs,
      setTime: (iso) => {
        time = Date.parse(iso);
      },
    };
  };

  // Case 1: Fresh response for subsequent retry matches cleanly instead of cascading ambiguous
  // once the earlier divergent sibling expires past ATTEMPT_TTL_MS.
  {
    const h = await makeHarness();
    h.setTime('2026-12-28T09:10:18.000Z');
    h.tele.observeOutbound({ scopeKey: 'wm-r1', messages: mainPrompt, outcome: 'fast_path_replay' });
    h.setTime('2026-12-28T09:10:20.000Z');
    h.tele.observeOutbound({ scopeKey: 'wm-r1', messages: makeVariant('Extra context '.repeat(35)), outcome: 'reentrant_own_output_sealed' });
    h.setTime('2026-12-28T09:10:57.000Z');
    const att65 = h.tele.observeOutbound({ scopeKey: 'wm-r1', messages: mainPrompt, outcome: 'fast_path_replay' }).attempt;
    h.setTime('2026-12-28T09:12:03.000Z');
    h.logs.unshift(makeGeminiWire(65, 1065));
    await h.scanFinalize();

    // Advance past the divergent sibling's 10-min TTL; stale ambiguous wire 65 must not block att68's fresh wire.
    h.setTime('2026-12-28T09:20:30.000Z');
    const att68 = h.tele.observeOutbound({ scopeKey: 'wm-r1', messages: mainPrompt, outcome: 'fast_path_replay' }).attempt;
    h.setTime('2026-12-28T09:21:15.000Z');
    h.logs.unshift(makeGeminiWire(68, 1068));
    await h.scanFinalize();

    const u = await h.usageLogs();
    const u65 = u.find((d) => d.attempt === att65);
    const u68 = u.find((d) => d.attempt === att68);
    assert.equal(u65.reason, 'ambiguous');
    assert.equal(u68.evidence, 'reported');
    assert.equal(u68.cachedTokens, 1068);
  }

  // Case 2: Original contenders age out; stale ambiguous response must NOT misattribute or appear in timePass.
  {
    const h = await makeHarness();
    h.setTime('2026-12-28T09:10:00.000Z');
    h.tele.observeOutbound({ scopeKey: 'wm-r2', messages: mainPrompt, outcome: 'relocated' });
    h.setTime('2026-12-28T09:10:03.000Z');
    h.tele.observeOutbound({ scopeKey: 'wm-r2', messages: makeVariant('Variant A '.repeat(35)), outcome: 'reentrant_own_output_sealed' });
    h.setTime('2026-12-28T09:11:00.000Z');
    h.logs.unshift(makeGeminiWire(1, 2222));
    assert.equal((await h.tele.scanNow()).reason, 'ambiguous');

    // Advance past ATTEMPT_TTL_MS so original contenders expire, then issue a new retry with no fresh wire.
    h.setTime('2026-12-28T09:25:00.000Z');
    const attLater = h.tele.observeOutbound({ scopeKey: 'wm-r2', messages: mainPrompt, outcome: 'fast_path_replay' }).attempt;
    h.setTime('2026-12-28T09:26:00.000Z');
    await h.scanFinalize();

    const u = await h.usageLogs();
    const later = u.find((d) => d.attempt === attLater);
    assert.equal(later.evidence, 'unavailable');
    assert.equal(later.reason, 'no_matching_fetch_log');
    assert.equal(later.matchDiag.timePass, 0);
    assert.equal((await h.storage.getStats()).serverUsageCount, 0);
  }

  // Case 3: Original contender retains late exact match resolution even after watermark is recorded.
  {
    const h = await makeHarness();
    h.setTime('2026-12-28T09:10:00.000Z');
    const origA = h.tele.observeOutbound({ scopeKey: 'wm-r3', messages: mainPrompt, outcome: 'relocated' }).attempt;
    h.setTime('2026-12-28T09:10:02.000Z');
    h.tele.observeOutbound({ scopeKey: 'wm-r3', messages: makeVariant('Variant B '.repeat(35)), outcome: 'reentrant_own_output_sealed' });
    h.setTime('2026-12-28T09:10:30.000Z');
    h.logs.unshift(makeGeminiWire(10, 3333, { editFirstTail: false, sysOverride: mainPrompt[0].content }));
    // Create an ambiguous 5-anchor entry first alongside exact competition:
    h.logs.unshift(makeGeminiWire(11, 4444, { editFirstTail: true }));
    const scan1 = await h.tele.scanNow();
    assert.equal(scan1.matched, 1, 'exact match resolves origA');
    const u = await h.usageLogs();
    assert.equal(u.find((d) => d.attempt === origA)?.cachedTokens, 3333);

    // Late exact response for an original contender that stayed unresolved under watermark still resolves.
    const h2 = await makeHarness();
    h2.setTime('2026-12-28T09:10:00.000Z');
    h2.tele.observeOutbound({ scopeKey: 'wm-r4', messages: mainPrompt, outcome: 'relocated' });
    h2.setTime('2026-12-28T09:10:02.000Z');
    const varAtt = h2.tele.observeOutbound({ scopeKey: 'wm-r4', messages: makeVariant('Variant C '.repeat(35)), outcome: 'reentrant_own_output_sealed' }).attempt;
    h2.setTime('2026-12-28T09:10:30.000Z');
    h2.logs.unshift(makeGeminiWire(20, 5555));
    assert.equal((await h2.tele.scanNow()).reason, 'ambiguous');
    // Original contender varAtt's exact match arrives later and clears cleanly.
    h2.logs.unshift(makeGeminiWire(21, 6666, { editFirstTail: false, sysOverride: makeVariant('Variant C '.repeat(35))[0].content }));
    assert.equal((await h2.tele.scanNow()).matched, 1);
    assert.equal((await h2.usageLogs()).find((d) => d.attempt === varAtt)?.cachedTokens, 6666);
  }
});

test('C2: scan-wide ambiguity does not contaminate unrelated continuation attempt or suppress its latest unavailable stat', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');

  const tail = Array.from({ length: 6 }, (_, i) =>
    (i % 2 === 0 ? bot : usr)(`Anchor line ${i} shared between competing attempts.`)
  );
  const sysMsg = sys('System instructions for room C2. '.repeat(200));
  const mainPrompt = [sysMsg, ...tail];
  const variant = [sys(`Different prefix. ${'X'.repeat(300)} ${sysMsg.content}`), ...tail];
  const wire = {
    body: {
      systemInstruction: { parts: [{ text: sysMsg.content }] },
      contents: [usr('start'), ...tail.map((m, i) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: i === 0 ? `Prefaced: ${m.content}` : m.content }],
      }))],
    },
    response: {
      responseId: 'c2-ambig-res',
      modelVersion: 'gemini-helium',
      usageMetadata: { promptTokenCount: 4000, cachedContentTokenCount: 2500 },
    },
  };

  let time = 100_000;
  const logs = [];
  const queued = [];
  const storage = createStorage({ getLocalPluginStorage: async () => makeMapDriver(new Map()) });
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage,
    nowFn: () => time,
    scheduleFn: (fn) => {
      queued.push(fn);
      return queued.length;
    },
    clearTimerFn: () => {},
  });
  t.after(() => tele.dispose());
  tele.configure({ serverCacheTelemetry: true, showResponseBadge: true, debugLogging: true });
  await tele.requestPermission();

  const scanFinalize = async () => {
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    await tele.waitForIdle();
    await new Promise((r) => setImmediate(r));
    while (queued.length) {
      await queued.shift()();
      await tele.waitForIdle();
      await new Promise((r) => setImmediate(r));
    }
  };

  tele.observeOutbound({ scopeKey: 'c2-room', messages: mainPrompt, outcome: 'baseline_created' });
  time += 2_000;
  tele.observeOutbound({ scopeKey: 'c2-room', messages: variant, outcome: 'reentrant_own_output_sealed' });

  // Unrelated continuation shares only 1 anchor (< 2 required for fallback) during the same scan
  // in which the earlier pair ties on `wire`.
  time += 30_000;
  const contAtt = tele.observeOutbound({
    scopeKey: 'c2-room',
    messages: [
      sysMsg,
      ...tail.map((m, i) => (i === 5 ? m : { ...m, content: `Unique continuation segment ${i}` })),
    ],
    outcome: 'continue_transient',
  }).attempt;
  time += 30_000;
  logs.unshift(wire);
  assert.equal((await tele.scanNow()).reason, 'ambiguous');
  await scanFinalize();

  const usage = (await storage.getLogs()).filter((l) => l.event === 'response.cache_usage').map((l) => l.details);
  const contLog = usage.find((d) => d.attempt === contAtt);
  assert.equal(contLog.evidence, 'unavailable');
  assert.equal(contLog.reason, 'no_matching_fetch_log');
  assert.equal(contLog.matchDiag.maxOverlap, 1);

  const stats = await storage.getStats();
  assert.equal(stats.lastServerEvidence, 'unavailable');
  assert.equal(stats.lastServerUnavailableReason, 'no_matching_fetch_log');
});

test('C4: near-all-empty fetch windows (19/20 with 1 other) classify as fetch_body_unavailable while mixed windows stay no_matching_fetch_log', async (t) => {
  const mkEmpty = (n) =>
    Array.from({ length: n }, (_, i) => ({
      url: `https://generativelanguage.googleapis.com/v1beta/models/gemini:streamGenerateContent?i=${i}`,
      body: '',
      response: 'Streamed Fetch',
    }));
  const mkOther = (n) =>
    Array.from({ length: n }, (_, i) => ({
      url: `https://proxy.example/aux/${i}`,
      body: JSON.stringify({ ping: i }),
      response: '{}',
    }));
  const mkInput = (n) =>
    Array.from({ length: n }, (_, i) => ({
      url: `https://proxy.example/v1/responses/${i}`,
      body: { input: `plain-${i}` },
    }));

  // 1) 19 empty (url + response) + 1 other (total 20, parsedWire 0) -> fetch_body_unavailable
  {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push(...mkEmpty(19), ...mkOther(1));
    assert.equal((await tele.scanNow()).reason, 'fetch_body_unavailable');
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    const d = await latest();
    assert.equal(d.reason, 'fetch_body_unavailable');
    assert.equal(d.matchDiag.unparsed.empty, 19);
    assert.equal(d.matchDiag.unparsed.other, 1);
    assert.equal(d.matchDiag.unparsed.total, 20);
  }

  // 2) Mixed windows stay no_matching_fetch_log: 13 empty + 4 input + 1 other; 6 empty + 11 other + 1 input; 19 empty missing response
  for (const entries of [
    [...mkEmpty(13), ...mkInput(4), ...mkOther(1)],
    [...mkEmpty(6), ...mkOther(11), ...mkInput(1)],
    [
      ...mkEmpty(18),
      { url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent', body: '' },
      ...mkOther(1),
    ],
  ]) {
    const { logs, tele, latest } = await matchFixture(t);
    logs.push(...entries);
    assert.equal((await tele.scanNow()).reason, 'no_matching_fetch_log');
    tele.signalOutput(null, 0, { trigger: 'after_request' });
    assert.equal((await latest()).reason, 'no_matching_fetch_log');
  }
});

test('Google Interactions API: parseServerUsage handles total_*_tokens, camelCase, SSE interaction.complete, and deferred pending statuses', () => {
  // 1) Completed Interactions response with total_input_tokens / total_cached_tokens
  const completed = parseServerUsage(
    JSON.stringify({
      id: 'v1_inter_1',
      model: 'gemini-2.5-flash',
      status: 'completed',
      outputs: [{ type: 'text', text: 'Done.' }],
      usage: {
        total_input_tokens: 20000,
        total_cached_tokens: 18000,
        total_output_tokens: 320,
        total_thought_tokens: 95,
        total_tokens: 20415,
      },
    })
  );
  assert.equal(completed.pending, false);
  assert.equal(completed.evidence, 'reported');
  assert.equal(completed.format, 'gemini');
  assert.equal(completed.model, 'gemini-2.5-flash');
  assert.equal(completed.responseId, 'v1_inter_1');
  assert.equal(completed.promptTokens, 20000);
  assert.equal(completed.cachedTokens, 18000);
  assert.equal(completed.completionTokens, 320);
  assert.equal(completed.reasoningTokens, 95);
  assert.equal(completed.hitPct, 90);

  // 2) Explicit 0 cached tokens is reported as 0%
  const zeroCached = parseServerUsage({
    id: 'v1_inter_zero',
    model: 'gemini-2.5-pro',
    status: 'completed',
    usage: { total_input_tokens: 10000, total_cached_tokens: 0, total_output_tokens: 100 },
  });
  assert.equal(zeroCached.evidence, 'reported');
  assert.equal(zeroCached.hitPct, 0);

  // 3) Omitted total_cached_tokens stays unavailable (never fabricated as 0%)
  const missingCached = parseServerUsage({
    id: 'v1_inter_nocache',
    model: 'gemini-2.5-pro',
    status: 'completed',
    usage: { total_input_tokens: 10000, total_output_tokens: 100 },
  });
  assert.equal(missingCached.evidence, 'unavailable');
  assert.equal(missingCached.reason, 'cached_tokens_missing');

  // 4) Deferred queued / in_progress without usage is pending
  for (const status of ['queued', 'in_progress']) {
    const pend = parseServerUsage(
      JSON.stringify({ id: `v1_pend_${status}`, model: 'gemini-2.5-flash', status })
    );
    assert.equal(pend.pending, true);
    assert.equal(pend.responseId, `v1_pend_${status}`);
    assert.equal(pend.interactionStatus, status);
  }

  // 5) SSE interaction.complete with nested interaction + camelCase usage
  const sse = parseServerUsage(
    'event: interaction.complete\ndata: {"event_type":"interaction.complete","interaction":{"id":"v1_sse_1","model":"gemini-2.5-flash","status":"completed","usage":{"totalInputTokens":8000,"totalCachedTokens":6000,"totalOutputTokens":250}}}\n\n'
  );
  assert.equal(sse.pending, false);
  assert.equal(sse.evidence, 'reported');
  assert.equal(sse.format, 'gemini');
  assert.equal(sse.responseId, 'v1_sse_1');
  assert.equal(sse.promptTokens, 8000);
  assert.equal(sse.cachedTokens, 6000);
  assert.equal(sse.hitPct, 75);
});

test('Google Interactions API: extractWireMessages normalizes system_instruction, model role, and format=gemini while preserving OpenAI Responses API', () => {
  const inter = extractWireMessages({
    model: 'gemini-2.5-flash',
    service_tier: 'deferred',
    background: true,
    store: true,
    system_instruction: 'Static world lorebook instructions.',
    input: [
      { role: 'user', content: 'Hello from turn 1.' },
      { role: 'model', content: [{ type: 'text', text: 'Reply from model turn 1.' }] },
      { role: 'user', content: 'Follow up turn 2.' },
    ],
  });
  assert.ok(inter);
  assert.equal(inter.format, 'gemini');
  assert.equal(inter.model, 'gemini-2.5-flash');
  assert.deepEqual(
    inter.messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'user']
  );
  assert.equal(inter.messages[0].content, 'Static world lorebook instructions.');

  // Single-string input with deferred/system_instruction
  const single = extractWireMessages({
    model: 'gemini-2.5-pro',
    service_tier: 'deferred',
    background: true,
    system_instruction: 'System rule.',
    input: 'Single prompt body.',
  });
  assert.ok(single);
  assert.equal(single.format, 'gemini');
  assert.deepEqual(single.messages, [
    { role: 'system', content: 'System rule.' },
    { role: 'user', content: 'Single prompt body.' },
  ]);

  // Typed input blocks (user_input / system_input / model_input)
  const typed = extractWireMessages({
    model: 'gemini-2.5-pro',
    service_tier: 'deferred',
    background: true,
    input: [
      { type: 'system_input', content: [{ type: 'text', text: 'System block.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'User turn.' }] },
      { type: 'model_input', content: [{ type: 'text', text: 'Model turn.' }] },
    ],
  });
  assert.ok(typed);
  assert.equal(typed.format, 'gemini');
  assert.deepEqual(
    typed.messages.map((m) => m.role),
    ['system', 'user', 'assistant']
  );

  // Parts-based input turns & flat text content block array
  const partsInput = extractWireMessages({
    model: 'gemini-2.5-flash',
    system_instruction: 'Sys rule.',
    input: [
      { role: 'user', parts: [{ text: 'Hello parts.' }] },
      { role: 'model', parts: [{ text: 'Hi parts.' }] },
    ],
  });
  assert.ok(partsInput);
  assert.equal(partsInput.format, 'gemini');
  assert.deepEqual(
    partsInput.messages.map((m) => [m.role, m.content]),
    [
      ['system', 'Sys rule.'],
      ['user', 'Hello parts.'],
      ['assistant', 'Hi parts.'],
    ]
  );

  const flatBlocks = extractWireMessages({
    model: 'gemini-2.5-flash',
    service_tier: 'deferred',
    system_instruction: 'Sys rule.',
    input: [{ type: 'text', text: 'Flat text block.' }],
  });
  assert.ok(flatBlocks);
  assert.equal(flatBlocks.format, 'gemini');
  assert.deepEqual(
    flatBlocks.messages.map((m) => [m.role, m.content]),
    [
      ['system', 'Sys rule.'],
      ['user', 'Flat text block.'],
    ]
  );

  // OpenAI Responses API stays format='openai'
  const oai = extractWireMessages({
    model: 'gpt-4.1',
    instructions: 'OpenAI system prompt.',
    input: [{ role: 'user', content: 'Hi OpenAI.' }],
  });
  assert.ok(oai);
  assert.equal(oai.format, 'openai');
});

test('Vertex Google Interactions deferred tier: correlates POST queued + GET polling completed across turns and ring-buffer POST eviction', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { createCacheTelemetry } = await import('../src/telemetry.js');
  let now = 2_000_000;
  const logs = [];
  const storage = createStorage({});
  const tele = createCacheTelemetry({
    api: { getFetchLogs: async () => logs },
    storage,
    nowFn: () => now,
  });
  t.after(() => tele.dispose());
  await tele.requestPermission();

  const baseUrl =
    'https://aiplatform.googleapis.com/v1beta1/projects/demo/locations/global/interactions';
  const sys1 = 'Long immutable world setting and character instructions block for caching test.';
  const sys2 = 'Secondary stable formatting rules for roleplay consistency.';
  const u1 = 'First user message in deferred interactions session.';
  const a1 = 'First assistant reply returned after deferred polling finished.';
  const u2 = 'Second user message verifying prefix match and cache hit measurement.';

  // Turn 1: POST queued -> intermediate GET in_progress -> final GET completed
  const turn1Msgs = [
    { role: 'system', content: sys1 },
    { role: 'system', content: sys2 },
    { role: 'user', content: u1 },
  ];
  tele.observeOutbound({ scopeKey: 'room:vertex-deferred', messages: turn1Msgs, outcome: 'baseline' });

  const post1 = {
    url: baseUrl,
    status: 200,
    timestamp: now + 50,
    body: JSON.stringify({
      model: 'gemini-2.5-pro',
      service_tier: 'deferred',
      background: true,
      store: true,
      system_instruction: `${sys1}\n\n${sys2}`,
      input: [{ role: 'user', content: u1 }],
    }),
    response: JSON.stringify({
      id: 'v1_def_turn1',
      model: 'gemini-2.5-pro',
      status: 'queued',
    }),
  };
  const poll1a = {
    url: `${baseUrl}/v1_def_turn1`,
    status: 200,
    timestamp: now + 2000,
    body: '',
    response: JSON.stringify({ id: 'v1_def_turn1', status: 'in_progress' }),
  };
  // RisuAI fetchLogs stores newest first
  logs.unshift(post1);
  logs.unshift(poll1a);

  // Scan while still in_progress: must treat as pending, NOT log usage_missing!
  const midScan = await tele.scanNow();
  assert.equal(midScan.matched, 0);
  assert.equal(midScan.pending, true);
  assert.equal(
    (await storage.getLogs()).filter((l) => l.event === 'response.cache_usage').length,
    0,
    'in_progress deferred interaction must not finalize as unavailable'
  );

  // Now simulate POST evicted from fetchLogs ring buffer by many polls, then final GET completed arrives!
  now += 25_000;
  logs.length = 0;
  logs.unshift({
    url: `${baseUrl}/v1_def_turn1`,
    status: 200,
    timestamp: now,
    body: '',
    response: JSON.stringify({
      id: 'v1_def_turn1',
      model: 'gemini-2.5-pro',
      status: 'completed',
      outputs: [{ type: 'text', text: a1 }],
      usage: {
        total_input_tokens: 15000,
        total_cached_tokens: 0,
        total_output_tokens: 210,
        total_thought_tokens: 40,
      },
    }),
  });

  const t1Scan = await tele.scanNow();
  assert.equal(t1Scan.matched, 1);
  const t1Log = (await storage.getLogs()).find((l) => l.event === 'response.cache_usage');
  assert.ok(t1Log);
  assert.equal(t1Log.details.evidence, 'reported');
  assert.equal(t1Log.details.format, 'gemini');
  assert.equal(t1Log.details.model, 'gemini-2.5-pro');
  assert.equal(t1Log.details.promptTokens, 15000);
  assert.equal(t1Log.details.cachedTokens, 0);
  assert.equal(t1Log.details.hitPct, 0);

  // Turn 2: POST queued + GET in_progress + GET completed all present together in fetchLogs
  now += 15_000;
  const turn2Msgs = [
    ...turn1Msgs,
    { role: 'assistant', content: a1 },
    { role: 'user', content: u2 },
  ];
  tele.observeOutbound({ scopeKey: 'room:vertex-deferred', messages: turn2Msgs, outcome: 'fast_path' });

  logs.unshift({
    url: baseUrl,
    status: 200,
    timestamp: now + 40,
    body: JSON.stringify({
      model: 'gemini-2.5-pro',
      service_tier: 'deferred',
      background: true,
      store: true,
      system_instruction: `${sys1}\n\n${sys2}`,
      input: [
        { role: 'user', content: u1 },
        { role: 'model', content: [{ type: 'text', text: a1 }] },
        { role: 'user', content: u2 },
      ],
    }),
    response: JSON.stringify({
      id: 'v1_def_turn2',
      model: 'gemini-2.5-pro',
      status: 'queued',
    }),
  });
  logs.unshift({
    url: `${baseUrl}/v1_def_turn2`,
    status: 200,
    timestamp: now + 3000,
    body: '',
    response: JSON.stringify({ id: 'v1_def_turn2', status: 'in_progress' }),
  });
  logs.unshift({
    url: `${baseUrl}/v1_def_turn2`,
    status: 200,
    timestamp: now + 12_000,
    body: '',
    response: JSON.stringify({
      id: 'v1_def_turn2',
      model: 'gemini-2.5-pro',
      status: 'completed',
      outputs: [{ type: 'text', text: 'Second reply.' }],
      usage: {
        total_input_tokens: 16000,
        total_cached_tokens: 14400,
        total_output_tokens: 180,
        total_thought_tokens: 60,
      },
    }),
  });

  const t2Scan = await tele.scanNow();
  assert.equal(t2Scan.matched, 1);
  const usageLogs = (await storage.getLogs()).filter((l) => l.event === 'response.cache_usage');
  const t2Log = usageLogs[0];
  assert.equal(t2Log.details.evidence, 'reported');
  assert.equal(t2Log.details.format, 'gemini');
  assert.equal(t2Log.details.promptTokens, 16000);
  assert.equal(t2Log.details.cachedTokens, 14400);
  assert.equal(t2Log.details.completionTokens, 180);
  assert.equal(t2Log.details.reasoningTokens, 60);
  assert.equal(t2Log.details.hitPct, 90);
  assert.ok(
    Number.isFinite(t2Log.details.wirePrefixCharPct) && t2Log.details.wirePrefixCharPct > 50,
    `expected Turn 2 wirePrefixCharPct > 50, got ${t2Log.details.wirePrefixCharPct}`
  );

  // Rescan must not double-count the already consumed deferred interaction
  const rescan = await tele.scanNow();
  assert.equal(rescan.matched, 0);
  const stats = await storage.getStats();
  assert.equal(stats.serverUsageCount, 2);
  assert.equal(stats.serverPromptTokens, 31000);
  assert.equal(stats.serverCachedTokens, 14400);
  assert.equal(stats.lastServerHitPct, 90);
});
