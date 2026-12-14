import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DEFAULT_SETTINGS, utf8ByteLength } from '../src/config.js';
import {
  buildDecisionBatchPayload,
  planHunkBatchesForJev,
  evaluateHunksWithJev,
  buildTailLayoutPayload,
  buildTailRefinementPayload,
  callJevDecisions,
} from '../src/jev-client.js';
import { processRequestTurn } from '../src/rebuilder.js';
import { createJevcacheController } from '../src/main.js';
import * as scopeMod from '../src/scope.js';
import { createSettingsUI } from '../src/ui.js';
import { buildBundleInMemory } from '../tools/build.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

function makeMockApi({
  nativeFetch,
  failStatsWrite = false,
  failLogsWrite = false,
  charId = 'char-p1',
  chatId = 'chat-p1',
  chatMessages = [],
} = {}) {
  const pluginStore = new Map();
  const localStore = new Map();
  const state = {
    failStatsWrite,
    failLogsWrite,
    chatMessages,
  };

  const api = {
    pluginStorage: {
      async getItem(k) {
        return pluginStore.has(k) ? pluginStore.get(k) : null;
      },
      async setItem(k, v) {
        if (state.failStatsWrite && k === 'jevcache:stats') {
          throw new Error('simulated stats write failure');
        }
        if (state.failLogsWrite && k === 'jevcache:logs') {
          throw new Error('simulated logs write failure');
        }
        pluginStore.set(k, v);
      },
      async removeItem(k) {
        pluginStore.delete(k);
      },
    },
    async getLocalPluginStorage() {
      return {
        async getItem(k) {
          return localStore.has(k) ? localStore.get(k) : null;
        },
        async setItem(k, v) {
          localStore.set(k, v);
        },
        async removeItem(k) {
          localStore.delete(k);
        },
      };
    },
    async getCharacter() {
      return {
        chaId: charId,
        name: 'Aria',
        chatPage: 0,
        chats: [{ id: chatId, message: state.chatMessages }],
      };
    },
    async getChat() {
      return { id: chatId, message: state.chatMessages };
    },
    async getCurrentLorebookEntries() {
      return [];
    },
    nativeFetch:
      nativeFetch ||
      (async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ answers: {}, usage: { input_tokens: 100, output_tokens: 5, cost: 0.00001 } });
        },
      })),
    _state: state,
    _stores: { pluginStore, localStore },
  };
  return api;
}

function makeRelocateMock(costUsd = 0.00002) {
  return async ({ hunks }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    succeededCallCount: 1,
    failedCallCount: 0,
    latencyMs: 40,
    usage: {
      inputTokens: 400,
      outputTokens: 12,
      costUsd,
      exactCostUsd: costUsd,
      estimatedCostUsd: 0,
      costEstimated: false,
    },
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: (h.candidates || []).some((c) => c.level === 'L2_section')
        ? 'L2_section'
        : h.candidates?.[0]?.level || 'L4_message',
      boundaryConfidence: 0.92,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.94,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 2,
    })),
  });
}

// ============================================================================
// M1: Common Epoch Policy Enforcement (TTL on replay, post-only frozenTurnCount, first delta maxDeltaTokens)
// ============================================================================

test('M1-a: Identical request after implicitTtlSeconds triggers auto_rebase instead of fast_path_replay, and short TTL caps recentRawCache', async () => {
  const sysBase = 'You are Aria. Keep story coherent across turns.\n'.repeat(12);
  const t1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
  ];
  const t2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 70\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
    { role: 'assistant', memo: 'a1', removable: true, content: '반가워' },
    { role: 'user', memo: 'u2', removable: true, content: '상태 확인' },
  ];
  const ids = new Set(['u1', 'a1', 'u2']);

  const r1 = await processRequestTurn({
    scopeKey: 'm1-ttl-replay',
    currRawMessages: t1,
    prevScopeState: null,
    chatMessageIds: ids,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'm1-ttl-replay',
    currRawMessages: t2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.nextScopeState.ledger.turns.length, 1);

  // 998 seconds later (> default 600s TTL), identical raw request MUST rebase instead of fast_path_replay
  const r3Expired = await processRequestTurn({
    scopeKey: 'm1-ttl-replay',
    currRawMessages: t2,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: ids,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 2000 + 998_000,
  });
  assert.equal(r3Expired.outcome, 'auto_rebase');
  assert.equal(r3Expired.reason, 'implicit_ttl_expired');
  assert.equal(r3Expired.nextScopeState.ledger.turns.length, 0);
  assert.ok(r3Expired.messages[0].content.includes('HP: 70'), 'Rebased baseline must contain fresh HP: 70');

  // Controller-level: short implicitTtlSeconds (5s < 30s RECENT_REQUEST_TTL_MS) must NOT replay stale cache after 6s
  let clock = 10_000;
  const api = makeMockApi({
    chatMessages: [
      { chatId: 'u1', role: 'user', data: '안녕' },
      { chatId: 'a1', role: 'char', data: '반가워' },
      { chatId: 'u2', role: 'user', data: '상태 확인' },
    ],
    nativeFetch: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'typesafe/jev-1.14',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
            h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
            h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
            h0_contradiction: { type: 'noul', noul: 0.1 },
            h0_priority: { type: 'score', score: 2 },
          },
          usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
        });
      },
    }),
  });
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-test1234');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, implicitTtlSeconds: 5 });

  await ctrl.handleBeforeRequest(t1, 'model');
  clock += 1000;
  const out2 = await ctrl.handleBeforeRequest(t2, 'model');
  assert.ok(out2.some((m) => m.name === scopeMod.DELTA_MSG_NAME), 'Turn 2 should relocate delta');

  clock += 6000; // 6s > 5s TTL, still < 30s RECENT_REQUEST_TTL_MS
  const out3 = await ctrl.handleBeforeRequest(t2, 'model');
  assert.ok(!out3.some((m) => m.name === scopeMod.DELTA_MSG_NAME), 'After 6s (> 5s TTL), identical request must rebase instead of hitting recentRawCache');
  assert.ok(out3[0].content.includes('HP: 70'));
});

test('M1-b: Post-chat-only updates increment frozenTurnCount and enforce maxFrozenTurns', async () => {
  const sysBase = 'Static world rules.\n'.repeat(15);
  const settings = {
    ...DEFAULT_SETTINGS,
    maxFrozenTurns: 2,
    tailOptimizationEnabled: false,
  };
  const ids = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);

  const r1 = await processRequestTurn({
    scopeKey: 'm1-post-only',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'user', content: '[Post OOC v1]' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 1000,
  });

  // Turn 2: prefix diff -> relocated (frozenTurnCount = 1)
  const r2 = await processRequestTurn({
    scopeKey: 'm1-post-only',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'user', content: '[Post OOC v1]' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.nextScopeState.ledger.frozenTurnCount, 1);

  // Turn 3: ONLY post-chat changed + new chat turn -> post_chat_only_change MUST increment frozenTurnCount to 2!
  const r3 = await processRequestTurn({
    scopeKey: 'm1-post-only',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
      { role: 'user', memo: 'u3', removable: true, content: 't3' },
      { role: 'user', content: '[Post OOC v2 changed]' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 3000,
  });
  assert.equal(r3.reason, 'post_chat_only_change');
  assert.equal(r3.nextScopeState.ledger.frozenTurnCount, 2);

  // Turn 4: frozenTurnCount (2) >= maxFrozenTurns (2) -> MUST auto_rebase!
  const r4 = await processRequestTurn({
    scopeKey: 'm1-post-only',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
      { role: 'user', memo: 'u3', removable: true, content: 't3' },
      { role: 'assistant', memo: 'a3', removable: true, content: 'r3' },
      { role: 'user', memo: 'u4', removable: true, content: 't4' },
      { role: 'user', content: '[Post OOC v3 changed]' },
    ],
    prevScopeState: r3.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 4000,
  });
  assert.equal(r4.outcome, 'auto_rebase');
  assert.equal(r4.reason, 'frozen_turns_limit');
});

test('M1-c: First delta exceeding maxDeltaTokens immediately triggers auto_rebase (delta_tokens_limit_projected)', async () => {
  const staticLead = 'Static lore prefix block.\n'.repeat(300);
  const bigStatusBefore = `<Status>\n${'HP: 100 / MP: 100 / Status detail line.\n'.repeat(10)}</Status>`;
  // ~900+ tokens in Korean/English exceeding maxDeltaTokens=500 while staying well under maxChangeRatio=0.3
  const bigStatusAfter = `<Status>\n${'한국어 상태창 상세 기록 항목입니다. 마력 체력 호감도 위치 퀘스트 진행 상황을 기록합니다.\n'.repeat(30)}</Status>`;
  const ids = new Set(['u1', 'a1', 'u2']);
  const settings = { ...DEFAULT_SETTINGS, maxDeltaTokens: 500, maxChangeRatio: 0.5 };

  const r1 = await processRequestTurn({
    scopeKey: 'm1-first-delta-cap',
    currRawMessages: [
      { role: 'system', content: `${staticLead}${bigStatusBefore}` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 1000,
  });

  const r2 = await processRequestTurn({
    scopeKey: 'm1-first-delta-cap',
    currRawMessages: [
      { role: 'system', content: `${staticLead}${bigStatusAfter}` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'auto_rebase');
  assert.equal(r2.reason, 'delta_tokens_limit_projected');
  assert.equal(r2.nextScopeState.ledger.totalDeltaTokens, 0);
});

// ============================================================================
// M2: Strict UTF-8 maxStateBytes Enforcement & >48 Hunk Overflow Handling
// ============================================================================

test('M2-a: Heavy Korean 8-hunk decision payload, tight byte-budget splitting, tail layout & refinement strictly stay <= maxStateBytes', async () => {
  const krBlock = '아르카디아 왕국의 기사단과 마법탑의 상세한 세계관 설정 및 인물 관계도 기록입니다. '.repeat(60);
  const hunks = Array.from({ length: 8 }, (_, i) => ({
    id: `kr_hunk_${i}`,
    changeKind: 'modified',
    messageIndex: i,
    role: 'system',
    beforeText: `[이전 ${i}] ${krBlock}`,
    afterText: `[이후 ${i}] ${krBlock}`,
    contextBefore: `[앞문맥 ${i}] ${krBlock}`,
    contextAfter: `[뒷문맥 ${i}] ${krBlock}`,
    prefixShare: 0.02,
    hints: { enclosingTag: `LoreEntry${i}`, enclosingHeading: `제${i}장 세계관`, matchedLorebook: `로어북_${i}` },
    candidates: [
      { level: 'L0_line', text: `항목 ${i}: ${krBlock.slice(0, 400)}`, description: '변경된 단일 줄' },
      { level: 'L1_paragraph', text: `문단 ${i}:\n${krBlock.slice(0, 800)}`, description: '문단 경계' },
      { level: 'L2_section', text: `<LoreEntry${i}>\n${krBlock}\n</LoreEntry${i}>`, description: 'XML 섹션' },
      { level: 'L4_message', text: krBlock.repeat(2), description: '메시지 전체' },
    ],
  }));

  // 1. Default 24,000B budget on 8 heavy Korean hunks
  const payload24k = buildDecisionBatchPayload(hunks, DEFAULT_SETTINGS);
  const bytes24k = utf8ByteLength(JSON.stringify(payload24k));
  assert.ok(
    bytes24k <= DEFAULT_SETTINGS.maxStateBytes,
    `8 Korean hunks payload must be <= 24000B UTF-8, got ${bytes24k}B`
  );

  // 2. Tight 8,000B budget forces dynamic UTF-8 byte-aware batch splitting across maxBatches=3
  const sentBodySizes = [];
  const evalTight = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test1234',
    settings: { ...DEFAULT_SETTINGS, maxStateBytes: 8000 },
    maxBatches: 3,
    fetchFn: async (_url, opts) => {
      sentBodySizes.push(utf8ByteLength(opts.body));
      const parsed = JSON.parse(opts.body);
      const answers = {};
      for (let i = 0; i < parsed.state.hunks.length; i++) {
        answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 };
        answers[`h${i}_boundary`] = { type: 'choice', choice: 'L2_section', confidence: 0.9 };
        answers[`h${i}_source`] = { type: 'choice', choice: 'lorebook', confidence: 0.9 };
        answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.1 };
        answers[`h${i}_priority`] = { type: 'score', score: 1 };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ model: 'typesafe/jev-1.14', answers, usage: { input_tokens: 200, output_tokens: 10, cost: 0.00001 } });
        },
      };
    },
  });
  assert.equal(evalTight.ok, true);
  assert.equal(evalTight.decisions.length, 8);
  assert.ok(sentBodySizes.length >= 2 && sentBodySizes.length <= 3, `Expected dynamic split into 2-3 batches, got ${sentBodySizes.length}`);
  for (const sz of sentBodySizes) {
    assert.ok(sz <= 8000, `Every split batch body must stay <= 8000B UTF-8, got ${sz}B`);
  }

  // 3. Call #1 tail layout & Call #3 tail refinement with heavy Korean slots strictly <= 8000B
  const krSlots = Array.from({ length: 8 }, (_, i) => ({
    slotIdx: i,
    negOffset: 8 - i,
    role: 'user',
    chars: krBlock.length,
    estimatedTokens: 1500 - i * 50,
    isStatic: i % 2 === 0,
    currContent: krBlock,
    prevContent: krBlock,
  }));
  const layoutPayload = buildTailLayoutPayload(krSlots, { totalMessages: 12, postCount: 8, estimatedPostTokens: 10000 }, { ...DEFAULT_SETTINGS, maxStateBytes: 8000 });
  assert.ok(utf8ByteLength(JSON.stringify({ model: layoutPayload.model, state: layoutPayload.state, questions: layoutPayload.questions })) <= 8000);

  const krRefine = Array.from({ length: 8 }, (_, i) => ({
    entryId: i,
    hunkId: `ref_${i}`,
    sourceCategory: i === 0 ? 'memory_summary' : 'lorebook',
    positionLabel: `System #${i} / 긴 한국어 제목`,
    selectedLevel: 'L2_section',
    selectedText: krBlock,
    selectedTokens: 1200,
    minimalLevel: 'L0_line',
    minimalText: krBlock.slice(0, 300),
    minimalTokens: 200,
  }));
  const refinePayload = buildTailRefinementPayload(krRefine, { preliminaryDeltaTokens: 3000, keptPostTokens: 800 }, { ...DEFAULT_SETTINGS, maxStateBytes: 8000 });
  assert.ok(utf8ByteLength(JSON.stringify({ model: refinePayload.model, state: refinePayload.state, questions: refinePayload.questions })) <= 8000);
});

test('M2-b: 49 hunks exceeding 3x16=48 capacity never silently truncate — triggers clean auto_rebase with 0 wasted calls', async () => {
  const hunks49 = Array.from({ length: 49 }, (_, i) => ({
    id: `h_${i}`,
    changeKind: 'modified',
    messageIndex: 0,
    role: 'system',
    beforeText: `old_${i}`,
    afterText: `new_${i}`,
    prefixShare: 0.002,
    candidates: [{ level: 'L0_line', text: `new_${i}`, description: 'line' }],
    hints: {},
  }));

  const plan = planHunkBatchesForJev(hunks49, DEFAULT_SETTINGS, null, 3);
  assert.equal(plan.capacityExceeded, true);
  assert.equal(plan.overflowCount, 1);

  let httpCalls = 0;
  const evalRes = await evaluateHunksWithJev({
    hunks: hunks49,
    apiKey: 'sk-or-v1-test1234',
    settings: DEFAULT_SETTINGS,
    maxBatches: 3,
    fetchFn: async () => {
      httpCalls += 1;
      throw new Error('should not make wasted HTTP calls on capacity overflow');
    },
  });
  assert.equal(evalRes.ok, false);
  assert.equal(evalRes.reason, 'batch_capacity_exceeded');
  assert.equal(evalRes.overflowCount, 1);
  assert.equal(httpCalls, 0);

  // Full turn integration: processRequestTurn converts batch_capacity_exceeded into clean auto_rebase
  const staticPad = 'Static lore pad.\n'.repeat(200);
  const unchangedGap = 'Unchanged separator line 1.\nUnchanged separator line 2.\nUnchanged separator line 3.';
  const make49Msg = (ver) =>
    staticPad +
    Array.from({ length: 49 }, (_, i) => `<Tag${i}>item_${i}_${ver}</Tag${i}>`).join(`\n${unchangedGap}\n`);
  const ids = new Set(['u1', 'a1', 'u2']);

  const r1 = await processRequestTurn({
    scopeKey: 'm2-overflow-49',
    currRawMessages: [
      { role: 'system', content: make49Msg('v1') },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: ({ hunks, apiKey, settings, threeTurnProfile, maxBatches }) =>
      evaluateHunksWithJev({ hunks, apiKey, settings, threeTurnProfile, maxBatches, fetchFn: async () => { httpCalls += 1; throw new Error('unexpected'); } }),
    nowMs: 1000,
  });

  const r2 = await processRequestTurn({
    scopeKey: 'm2-overflow-49',
    currRawMessages: [
      { role: 'system', content: make49Msg('v2') },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: ({ hunks, apiKey, settings, threeTurnProfile, maxBatches }) =>
      evaluateHunksWithJev({ hunks, apiKey, settings, threeTurnProfile, maxBatches, fetchFn: async () => { httpCalls += 1; throw new Error('unexpected'); } }),
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'auto_rebase');
  assert.equal(r2.reason, 'jev_batch_capacity_exceeded');
  assert.equal(httpCalls, 0);
  assert.ok(r2.messages[0].content.includes('item_48_v2'), '49th hunk must be preserved in rebased baseline');
});

// ============================================================================
// M3: Host-Independent Promise.race Timeout
// ============================================================================

test('M3: callJevDecisions enforces timeout via Promise.race even when fetch ignores AbortSignal or body reading hangs', async () => {
  // 1. Fetch ignores AbortSignal and resolves late after 90ms
  const signalIgnoringFetch = async () =>
    new Promise((resolve) => {
      setTimeout(() => {
        resolve({
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ answers: { q: { type: 'noul', noul: 0.9 } } });
          },
        });
      }, 90);
    });

  const t0 = Date.now();
  const res1 = await callJevDecisions({
    apiKey: 'sk-or-v1-test1234',
    model: '~typesafe/jev-latest',
    state: { check: true },
    questions: { q: { type: 'noul', instructions: 'ok?' } },
    timeoutMs: 20,
    fetchFn: signalIgnoringFetch,
  });
  const elapsed1 = Date.now() - t0;
  assert.equal(res1.ok, false);
  assert.equal(res1.reason, 'timeout');
  assert.ok(elapsed1 < 250, `Timeout should fire promptly (~20ms), took ${elapsed1}ms`);

  // 2. Fetch resolves immediately, but response.text() stalls past timeoutMs
  const hangingBodyFetch = async () => ({
    ok: true,
    status: 200,
    text() {
      return new Promise((resolve) => {
        setTimeout(() => resolve(JSON.stringify({ answers: {} })), 90);
      });
    },
  });
  const res2 = await callJevDecisions({
    apiKey: 'sk-or-v1-test1234',
    model: '~typesafe/jev-latest',
    state: { check: true },
    questions: { q: { type: 'noul', instructions: 'ok?' } },
    timeoutMs: 20,
    fetchFn: hangingBodyFetch,
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, 'timeout');

  // Allow late timers to settle cleanly without unhandled rejection
  await new Promise((r) => setTimeout(r, 110));
});

// ============================================================================
// M4: Isolate Post-Commit Stats & Debug Log Storage Errors
// ============================================================================

test('M4: Failing jevcache:stats or jevcache:logs writes never abort or fail-open already-committed transformed messages', async () => {
  const api = makeMockApi({
    failStatsWrite: true,
    failLogsWrite: true,
    chatMessages: [
      { chatId: 'u1', role: 'user', data: '안녕' },
      { chatId: 'a1', role: 'char', data: '반가워' },
      { chatId: 'u2', role: 'user', data: '상태 확인' },
    ],
    nativeFetch: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'typesafe/jev-1.14',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
            h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
            h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
            h0_contradiction: { type: 'noul', noul: 0.1 },
            h0_priority: { type: 'score', score: 2 },
          },
          usage: { input_tokens: 400, output_tokens: 10, cost: 0.0000168 },
        });
      },
    }),
  });

  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  await ctrl.saveApiKey('sk-or-v1-test1234');

  const sysBase = 'You are Aria. Keep story coherent.\n'.repeat(12);
  const t1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
  ];
  const t2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 65\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
    { role: 'assistant', memo: 'a1', removable: true, content: '반가워' },
    { role: 'user', memo: 'u2', removable: true, content: '상태 확인' },
  ];

  await ctrl.handleBeforeRequest(t1, 'model');
  const out2 = await ctrl.handleBeforeRequest(t2, 'model');

  // Even though BOTH stats & logs storage threw errors, committed transformed messages MUST be returned!
  assert.ok(out2[0].content.includes('HP: 100'), 'Frozen prefix must be returned despite stats/log failure');
  assert.ok(
    out2.some((m) => m.name === scopeMod.DELTA_MSG_NAME && m.content.includes('HP: 65')),
    'Relocated delta must be returned despite stats/log failure'
  );
  const summary = await ctrl.getCurrentScopeSummary();
  assert.equal(summary.turnsCount, 1);

  // Manual reset & clearAllScopes must also succeed even when stats/log storage throws
  await ctrl.manualResetCurrentScope();
  assert.equal(await ctrl.getCurrentScopeSummary(), null);
  await ctrl.clearAllScopes();
});

// ============================================================================
// M5: Full Settings Invalidation (insertPosition & thresholds)
// ============================================================================

test('M5: Changing insertPosition invalidates recentRawCache & fast_path_replay so stale delta position is never reused', async () => {
  let clock = 1000;
  const api = makeMockApi({
    chatMessages: [
      { chatId: 'u1', role: 'user', data: 't1' },
      { chatId: 'a1', role: 'char', data: 'r1' },
      { chatId: 'u2', role: 'user', data: 't2' },
      { chatId: 'a2', role: 'char', data: 'r2' },
      { chatId: 'u3', role: 'user', data: 't3' },
    ],
    nativeFetch: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'typesafe/jev-1.14',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
            h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
            h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
            h0_contradiction: { type: 'noul', noul: 0.1 },
            h0_priority: { type: 'score', score: 2 },
          },
          usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
        });
      },
    }),
  });
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-test1234');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, insertPosition: 'before_last_user' });

  const sysBase = 'World lore.\n'.repeat(20);
  const t1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: 't1' },
  ];
  const t2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: 't1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
    { role: 'user', memo: 'u2', removable: true, content: 't2' },
  ];

  await ctrl.handleBeforeRequest(t1, 'model');
  clock += 1000;
  const outBefore = await ctrl.handleBeforeRequest(t2, 'model');
  const deltaIdxBefore = outBefore.findIndex((m) => m.name === scopeMod.DELTA_MSG_NAME);
  const u2IdxBefore = outBefore.findIndex((m) => m.memo === 'u2');
  assert.ok(deltaIdxBefore >= 0 && deltaIdxBefore < u2IdxBefore, 'Delta should sit before u2 initially');

  // Change insertPosition to after_last_user and immediately resend identical t2 (within 1s!)
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, insertPosition: 'after_last_user' });
  clock += 1000;
  const outAfterSwitch = await ctrl.handleBeforeRequest(t2, 'model');
  assert.ok(
    !outAfterSwitch.some((m) => m.name === scopeMod.DELTA_MSG_NAME),
    'Identical retry after insertPosition change must cleanly rebase instead of replaying stale before_last_user layout'
  );
  assert.ok(outAfterSwitch[0].content.includes('HP: 80'));

  // Next delta turn uses the new after_last_user position!
  clock += 1000;
  const t3 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 60\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: 't1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
    { role: 'user', memo: 'u2', removable: true, content: 't2' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
    { role: 'user', memo: 'u3', removable: true, content: 't3' },
  ];
  const outT3 = await ctrl.handleBeforeRequest(t3, 'model');
  const deltaIdxT3 = outT3.findIndex((m) => m.name === scopeMod.DELTA_MSG_NAME);
  const u3IdxT3 = outT3.findIndex((m) => m.memo === 'u3');
  assert.ok(deltaIdxT3 > u3IdxT3, 'New delta after insertPosition switch must sit AFTER u3');
});

// ============================================================================
// M6: Accurate Fast Path Skips, Partial Batch Failure Cost, Exact vs Estimated Cost
// ============================================================================

test('M6-a: fastPathSkips does NOT increment when Call #1 ran and kept all slots at tail', async () => {
  let fetchCalls = 0;
  const api = makeMockApi({
    chatMessages: [
      { chatId: 'u1', role: 'user', data: 't1' },
      { chatId: 'a1', role: 'char', data: 'r1' },
      { chatId: 'u2', role: 'user', data: 't2' },
    ],
    nativeFetch: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        async text() {
          // Call #1 keeps all slots at tail (0 hoisted slots)
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              s0_action: { type: 'choice', choice: 'keep_at_tail', confidence: 0.95 },
              s0_role: { type: 'choice', choice: 'keep_role', confidence: 0.95 },
              s0_recency: { type: 'noul', noul: 0.92 },
            },
            usage: { input_tokens: 500, output_tokens: 10, cost: 0.000021 },
          });
        },
      };
    },
  });
  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  await ctrl.saveApiKey('sk-or-v1-test1234');

  // ~700 tok: stays below Turn 0 BASELINE_TAIL_OPT_MIN_TOKENS (1200) so Turn 1 creates baseline
  // with 0 Jev calls, then Turn 2 runs Call #1 tail planner while returning outcome='fast_path'.
  const bigTailCard = 'Important recency rule. '.repeat(110);
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: 'System rules.\n'.repeat(20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'user', content: bigTailCard },
    ],
    'model'
  );
  assert.equal(fetchCalls, 0, 'Turn 1 baseline should not trigger Call #1 for ~700 tok tail card');
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: 'System rules.\n'.repeat(20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'user', content: bigTailCard },
    ],
    'model'
  );

  const stats = await ctrl.getStats();
  assert.equal(fetchCalls, 1, 'Call #1 tail planner should have been invoked on Turn 2');
  assert.equal(stats.jevCalls, 1);
  assert.equal(stats.fastPathSkips, 0, 'fastPathSkips must remain 0 when Call #1 made an API call');
});

test('M6-b: Partial batch failure preserves succeeded batch usage/cost, and exact vs estimated cost are tracked separately', async () => {
  // 1. Unit level: 2 batches where batch 0 succeeds (exact cost) and batch 1 fails (HTTP 500)
  let callNum = 0;
  const hunks10 = Array.from({ length: 10 }, (_, i) => ({
    id: `h_${i}`,
    changeKind: 'modified',
    messageIndex: 0,
    role: 'system',
    beforeText: `old ${i}`,
    afterText: `new ${i}`,
    prefixShare: 0.01,
    candidates: [{ level: 'L0_line', text: `new ${i}`, description: 'line' }],
    hints: {},
  }));
  const partialRes = await evaluateHunksWithJev({
    hunks: hunks10,
    apiKey: 'sk-or-v1-test1234',
    settings: { ...DEFAULT_SETTINGS, maxHunksPerBatch: 5 },
    maxBatches: 2,
    fetchFn: async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              model: 'typesafe/jev-1.14',
              answers: {
                h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 },
              },
              usage: { input_tokens: 600, output_tokens: 15, cost: 0.0000252 },
            });
          },
        };
      }
      return {
        ok: false,
        status: 500,
        async text() {
          return JSON.stringify({ error: { message: 'upstream error' } });
        },
      };
    },
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.succeededCallCount, 1);
  assert.equal(partialRes.failedCallCount, 1);
  assert.equal(partialRes.usage.inputTokens, 600);
  assert.ok(Math.abs(partialRes.usage.costUsd - 0.0000252) < 1e-12);
  assert.ok(Math.abs(partialRes.usage.exactCostUsd - 0.0000252) < 1e-12);
  assert.equal(partialRes.usage.estimatedCostUsd, 0);

  // 2. Controller level: partial batch failure + estimated cost call both tracked accurately
  let reqStep = 0;
  let clock = 1000;
  const api = makeMockApi({
    chatMessages: [
      { chatId: 'u1', role: 'user', data: 't1' },
      { chatId: 'a1', role: 'char', data: 'r1' },
      { chatId: 'u2', role: 'user', data: 't2' },
      { chatId: 'a2', role: 'char', data: 'r2' },
      { chatId: 'u3', role: 'user', data: 't3' },
    ],
    nativeFetch: async () => {
      reqStep += 1;
      if (reqStep === 1) {
        // Batch 0 of Turn 2: succeeds with EXACT cost
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              model: 'typesafe/jev-1.14',
              answers: { h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 } },
              usage: { input_tokens: 500, output_tokens: 10, cost: 0.000021 },
            });
          },
        };
      }
      if (reqStep === 2) {
        // Batch 1 of Turn 2: fails HTTP 500 -> partial failure!
        return { ok: false, status: 500, async text() { return 'server error'; } };
      }
      // Turn 3: succeeds WITHOUT usage.cost -> ESTIMATED cost!
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
              h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
              h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
              h0_contradiction: { type: 'noul', noul: 0.1 },
              h0_priority: { type: 'score', score: 2 },
            },
            usage: { input_tokens: 1000, output_tokens: 10 },
          });
        },
      };
    },
  });

  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-test1234');
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    maxHunksPerBatch: 1,
    maxJevCallsPerTurn: 2,
    adaptiveTailRefinement: false,
    tailOptimizationEnabled: false,
    preChatSystemPromotion: 'off',
  });

  const pad = 'Static lore pad.\n'.repeat(30);
  const midUnchanged = '\nStable divider 1.\nStable divider 2.\nStable divider 3.\nStable divider 4.\n';
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${pad}<A>v1</A>${midUnchanged}<B>v1</B>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    'model'
  );
  clock += 1000;
  // Turn 2: 2 distinct hunks -> 2 batches (maxHunksPerBatch: 1) -> batch 0 succeeds (exact), batch 1 fails
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${pad}<A>v2</A>${midUnchanged}<B>v2</B>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    'model'
  );
  clock += 1000;
  // Turn 3: 1 hunk -> 1 batch -> succeeds with ESTIMATED cost (1000 * 0.042 / 1e6 = 0.000042)
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${pad}<A>v3</A>${midUnchanged}<B>v2</B>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
      { role: 'user', memo: 'u3', removable: true, content: 't3' },
    ],
    'model'
  );

  const stats = await ctrl.getStats();
  assert.equal(stats.jevErrors, 1);
  assert.equal(stats.jevCalls, 2, '1 succeeded batch from partial failure + 1 succeeded call on Turn 3');
  assert.equal(stats.jevInputTokens, 1500);
  assert.ok(Math.abs(stats.jevExactCostUsd - 0.000021) < 1e-12, `Expected exact cost 0.000021, got ${stats.jevExactCostUsd}`);
  assert.ok(Math.abs(stats.jevEstimatedCostUsd - 0.000042) < 1e-12, `Expected estimated cost 0.000042, got ${stats.jevEstimatedCostUsd}`);
  assert.ok(Math.abs(stats.jevCostUsd - 0.000063) < 1e-12);
});

// ============================================================================
// M7: Preserve Original Roles on No-API-Key Requests & Clean Transition on Key Save
// ============================================================================

test('M7: Requests without a usable API key preserve original roles verbatim (system->user->system) across Turn 1 and Turn 2', async () => {
  const api = makeMockApi({
    chatMessages: [
      { chatId: 'u1', role: 'user', data: 'hello' },
      { chatId: 'a1', role: 'char', data: 'hi' },
      { chatId: 'u2', role: 'user', data: 'next' },
    ],
  });
  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  // No API key saved!

  const t1 = [
    { role: 'system', content: 'Lead system prompt.\n'.repeat(10) },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    { role: 'system', content: 'Post-chat system directive.' },
  ];
  const out1 = await ctrl.handleBeforeRequest(t1, 'model');
  assert.deepEqual(
    out1.map((m) => m.role),
    ['system', 'user', 'system'],
    'Turn 1 without API key must preserve system->user->system untouched'
  );

  const t2 = [
    { role: 'system', content: 'Lead system prompt.\n'.repeat(10) },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'hi' },
    { role: 'user', memo: 'u2', removable: true, content: 'next' },
    { role: 'system', content: 'Post-chat system directive.' },
  ];
  const out2 = await ctrl.handleBeforeRequest(t2, 'model');
  assert.deepEqual(
    out2.map((m) => m.role),
    ['system', 'user', 'assistant', 'user', 'system'],
    'Turn 2 without API key must still preserve original roles untouched'
  );

  // Once an API key IS saved, retry cache is invalidated and layout promotion/sealing engages cleanly
  await ctrl.saveApiKey('sk-or-v1-newlyadded1234');
  const outAfterKey = await ctrl.handleBeforeRequest(t2, 'model');
  assert.equal(
    outAfterKey[outAfterKey.length - 1].role,
    'user',
    'After saving API key, trailing system directive should now be sealed to user role'
  );
});

// ============================================================================
// M8 & Low #4: UI Privacy Disclosure, Memory Storage Warning & Cost Split Rendering
// ============================================================================

test('M8 & Low #4: Settings UI displays data-transmission/retention disclosure, volatile memory warning, and exact/estimated cost split', async () => {
  // Minimal mock DOM for ui.js render()
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      checked: false,
      children: [],
      listeners: {},
      style: {},
      classList: {
        add() {},
        remove() {},
      },
      setAttribute(k, v) {
        node[k] = v;
      },
      addEventListener(evt, fn) {
        node.listeners[evt] = fn;
      },
      appendChild(child) {
        if (child && child.isFragment) {
          for (const c of child.children) node.children.push(c);
        } else if (child) {
          node.children.push(child);
        }
        return child;
      },
    };
    return node;
  };
  const collectText = (n, out = []) => {
    if (!n) return out;
    if (n.textContent) out.push(n.textContent);
    for (const c of n.children || []) collectText(c, out);
    return out;
  };
  const findButtons = (n, out = []) => {
    if (!n) return out;
    if (n.tagName === 'BUTTON') out.push(n);
    for (const c of n.children || []) findButtons(c, out);
    return out;
  };

  const prevDoc = globalThis.document;
  const mockHead = makeNode('head');
  const mockBody = makeNode('body');
  globalThis.document = {
    head: mockHead,
    body: mockBody,
    getElementById: () => null,
    createElement: (t) => makeNode(t),
    createTextNode: (t) => ({ tagName: '#TEXT', textContent: String(t) }),
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
  };

  try {
    const fakeCtrl = {
      getSettings: async () => ({ ...DEFAULT_SETTINGS }),
      getApiKey: async () => '',
      getLocalStorageKind: async () => 'memory',
      getStats: async () => ({
        totalRequests: 5,
        fastPathSkips: 2,
        blueprintReuseHits: 1,
        jevCalls: 3,
        jevErrors: 0,
        jevInputTokens: 1500,
        jevCostUsd: 0.000063,
        jevExactCostUsd: 0.000021,
        jevEstimatedCostUsd: 0.000042,
        jevTotalLatencyMs: 300,
        prefixKeptCount: 4,
        autoRebaseCount: 0,
        manualRebaseCount: 0,
        relocatedBlocksCount: 2,
        refDeduplicatedCount: 1,
        lastResolvedModel: 'typesafe/jev-1.14',
      }),
      getLogs: async () => [],
      getCurrentScopeSummary: async () => null,
      closePanel: async () => {},
    };

    const ui = createSettingsUI(fakeCtrl);
    await ui.render();
    const settingsText = collectText(mockBody).join('\n');
    assert.ok(settingsText.includes('메모리 임시 저장소'), 'Must show volatile memory storage warning banner');
    assert.ok(settingsText.includes('데이터 전송 및 로컬 저장 안내'), 'Must show privacy/data transmission notice');
    assert.ok(settingsText.includes('멀티모달 이미지는 전송되지 않습니다'), 'Must clarify multimodal images are not sent');

    // Switch to Stats tab and verify exact vs estimated cost breakdown renders
    const statsBtn = findButtons(mockBody).find((b) => b.textContent.startsWith('통계'));
    assert.ok(statsBtn);
    await statsBtn.listeners.click();
    const statsText = collectText(mockBody).join('\n');
    assert.ok(statsText.includes('실제 $0.000021'), `Stats tab must display exact cost, got: ${statsText}`);
    assert.ok(statsText.includes('추정 $0.000042'), `Stats tab must display estimated cost, got: ${statsText}`);

    // Switch to Logs tab and verify retention notice renders
    const logsBtn = findButtons(mockBody).find((b) => b.textContent.startsWith('진단 로그'));
    assert.ok(logsBtn);
    await logsBtn.listeners.click();
    const logsText = collectText(mockBody).join('\n');
    assert.ok(logsText.includes('설정 탭의 진단 로그 옵션을 끌 수 있습니다'));
  } finally {
    if (prevDoc === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDoc;
    }
  }
});

// ============================================================================
// Low #1, #2, #3, #5 & Review #34 Nonblocking Label ('assistant reply')
// ============================================================================

test('Low #1-#3 & Review #34: Empty modelMode passthrough, findActiveUserTurn removed, retry cache <= 16, and ### Assistant Reply: prefill caches cleanly', async () => {
  // Low #3: Unused findActiveUserTurn removed
  assert.equal(scopeMod.findActiveUserTurn, undefined);

  // Low #2: Empty or undefined modelMode passes through untouched
  let fetchCount = 0;
  const api = makeMockApi({
    chatMessages: [{ chatId: 'u1', role: 'user', data: 'hello' }],
    nativeFetch: async () => {
      fetchCount += 1;
      return { ok: true, status: 200, async text() { return JSON.stringify({ answers: {} }); } };
    },
  });
  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  await ctrl.saveApiKey('sk-or-v1-test1234');

  const raw = [
    { role: 'system', content: 'Sys prompt' },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
  ];
  assert.strictEqual(await ctrl.handleBeforeRequest(raw, ''), raw);
  assert.strictEqual(await ctrl.handleBeforeRequest(raw, undefined), raw);
  assert.equal(fetchCount, 0);
  assert.equal(await ctrl.getCurrentScopeSummary(), null);

  // Review #34 nonblocking item: `### Assistant Reply:` prefill stub caches cleanly on user-ended chat
  const prefillTurn = [
    { role: 'system', content: 'Sys prompt\n'.repeat(10) },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    { role: 'assistant', content: '### Assistant Reply:' },
  ];
  await ctrl.handleBeforeRequest(prefillTurn, 'model');
  const summary = await ctrl.getCurrentScopeSummary();
  assert.ok(summary !== null, '### Assistant Reply: prefill stub should be accepted and cached');

  // Low #1: Retry cache strictly caps at 16 entries (17th distinct request evicts 1st entry)
  const cacheApi = makeMockApi({
    chatMessages: [{ chatId: 'u1', role: 'user', data: 'hello' }],
  });
  const cacheCtrl = createJevcacheController(cacheApi, { nowFn: () => 5000 });
  await cacheCtrl.saveApiKey('sk-or-v1-test1234');
  const firstReq = [
    { role: 'system', content: 'Cache probe #0' },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
  ];
  await cacheCtrl.handleBeforeRequest(firstReq, 'model');
  for (let i = 1; i <= 16; i++) {
    await cacheCtrl.handleBeforeRequest(
      [
        { role: 'system', content: `Cache probe #${i}` },
        { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      ],
      'model'
    );
  }
  const beforeReplayStats = (await cacheCtrl.getStats()).totalRequests;
  // Re-sending firstReq must NOT hit recentRawCache (it was evicted when 17th entry was pruned to 16)
  await cacheCtrl.handleBeforeRequest(firstReq, 'model');
  const afterReplayStats = (await cacheCtrl.getStats()).totalRequests;
  assert.equal(
    afterReplayStats,
    beforeReplayStats + 1,
    '1st entry must be evicted once 16 newer distinct entries are cached (strict <= 16 cap)'
  );
});

test('Low #5: Building with LF and Windows CRLF sources produces zero-CR dist/jevcache.js with identical SHA-256 (sandbox-safe)', async () => {
  const origBuf = await readFile(resolve(rootDir, 'dist/jevcache.js'));
  assert.equal(origBuf.includes(0x0d), false, 'dist/jevcache.js must not contain raw CR bytes');
  const origHash = createHash('sha256').update(origBuf).digest('hex');

  const lfBuild = await buildBundleInMemory({ lineEnding: 'LF' });
  const crlfBuild = await buildBundleInMemory({ lineEnding: 'CRLF' });

  assert.equal(Buffer.from(lfBuild.bundle, 'utf8').includes(0x0d), false);
  assert.equal(Buffer.from(crlfBuild.bundle, 'utf8').includes(0x0d), false);
  assert.equal(lfBuild.sha256, origHash, 'In-memory LF build must match committed dist/jevcache.js');
  assert.equal(crlfBuild.sha256, origHash, 'In-memory CRLF build must produce byte-identical SHA-256');
});

// ============================================================================
// P1 Review #1 Regression Tests (M7-R1, M2-R1, M2-R2, M1-R1, M1-R2, M5-R1, M8-R1, M6-R1)
// ============================================================================

test('M7-R1: Removing API key immediately stops fast_path_replay, fast_path growth, and learned blueprint reuse across consecutive turns', async () => {
  let clock = 10_000;
  let jevCalls = 0;
  const api = makeMockApi({
    chatMessages: [{ chatId: 'u1', role: 'user', data: 't1' }],
    nativeFetch: async () => {
      jevCalls += 1;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.96 },
              h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.96 },
              h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.96 },
              h0_contradiction: { type: 'noul', noul: 0.05 },
              h0_priority: { type: 'score', score: 2 },
            },
            usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
          });
        },
      };
    },
  });
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-activekey1234');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false });

  const sysBase = 'Static world lore.\n'.repeat(20);
  const postDirective = { role: 'system', content: 'Trailing system directive.' };
  const mkTurns = (n, hp) => {
    const msgs = [{ role: 'system', content: `${sysBase}<Status>\nHP: ${hp}\n</Status>` }];
    const store = [];
    for (let i = 1; i <= n; i++) {
      msgs.push({ role: 'user', memo: `u${i}`, removable: true, content: `user_${i}` });
      store.push({ chatId: `u${i}`, role: 'user', data: `user_${i}` });
      if (i < n) {
        msgs.push({ role: 'assistant', memo: `a${i}`, removable: true, content: `reply_${i}` });
        store.push({ chatId: `a${i}`, role: 'char', data: `reply_${i}` });
      }
    }
    msgs.push(postDirective);
    api._state.chatMessages = store;
    return msgs;
  };

  // Turns 1..4 learn the <Status> slot blueprint (3 independent observations on T2, T3, T4)
  await ctrl.handleBeforeRequest(mkTurns(1, 100), 'model');
  clock += 1000;
  await ctrl.handleBeforeRequest(mkTurns(2, 90), 'model');
  clock += 1000;
  await ctrl.handleBeforeRequest(mkTurns(3, 80), 'model');
  clock += 1000;
  const outT4 = await ctrl.handleBeforeRequest(mkTurns(4, 70), 'model');
  assert.ok(outT4.some((m) => m.name === scopeMod.DELTA_MSG_NAME));
  assert.equal(outT4[outT4.length - 1].role, 'user', 'While configured, trailing system directive is sealed');
  assert.equal((await ctrl.getLogs())[0].details.reason, 'blueprint_reused_to_tail', 'Turn 4 proves blueprint reuse is active before key removal');
  assert.equal(jevCalls, 2);

  // Now remove API key!
  await ctrl.saveApiKey('');

  // 1) Identical retry after key removal -> MUST fail open with raw roles & zero deltas (NO fast_path_replay)
  clock += 1000;
  const rawRetry = mkTurns(4, 70);
  const outRetry = await ctrl.handleBeforeRequest(rawRetry, 'model');
  assert.deepEqual(outRetry, rawRetry, 'Identical retry after key removal must return raw messages verbatim');
  assert.equal((await ctrl.getLogs())[0].event, 'request.fail_open');

  // 2) Append-only growth after key removal -> MUST preserve raw roles & zero deltas
  clock += 1000;
  const rawGrowth = mkTurns(5, 70);
  const outGrowth = await ctrl.handleBeforeRequest(rawGrowth, 'model');
  assert.deepEqual(outGrowth, rawGrowth, 'Growth after key removal must return raw messages verbatim');

  // 3) Learned HP update on consecutive turns after key removal -> MUST NEVER invoke blueprint_reused_to_tail
  clock += 1000;
  const rawBp1 = mkTurns(6, 60);
  const outBp1 = await ctrl.handleBeforeRequest(rawBp1, 'model');
  assert.deepEqual(outBp1, rawBp1, 'First learned HP change after key removal must fail open raw');
  assert.equal((await ctrl.getLogs())[0].event, 'request.fail_open');

  clock += 1000;
  const rawBp2 = mkTurns(7, 50);
  const outBp2 = await ctrl.handleBeforeRequest(rawBp2, 'model');
  assert.deepEqual(outBp2, rawBp2, 'Second consecutive learned HP change after key removal must also fail open raw');
  assert.equal((await ctrl.getLogs())[0].event, 'request.fail_open');
  assert.equal(jevCalls, 2, 'No Jev calls should be made after key removal');
});

test('M2-R1 & M2-R2: Never emit empty before/after/candidate previews; release optional Call #3 reservation instead of unnecessary rebase', async () => {
  const sysPad = 'Static lore prefix.\n'.repeat(120);
  const mkNpcPrompt = (count, delta) =>
    sysPad +
    Array.from(
      { length: count },
      (_, i) =>
        `<NPC id="${i}">\nStatus: The party is moving north. Health points remaining: ${90 + i - delta}\n</NPC>`
    ).join('\n\nStable divider line.\n\n');

  const ids = new Set(['u1', 'a1', 'u2']);

  // 1) 15 NPC hunks with maxJevCallsPerTurn=2 -> releases Call #3 reservation to 2 batches with non-empty evidence!
  const sentBatches15 = [];
  const makeRealEval = (capture) => (params) =>
    evaluateHunksWithJev({
      ...params,
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        capture.push({ bytes: utf8ByteLength(opts.body), hunks: body.state.hunks });
        const answers = {};
        for (let i = 0; i < body.state.hunks.length; i++) {
          answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.94 };
          answers[`h${i}_boundary`] = { type: 'choice', choice: 'L2_section', confidence: 0.92 };
          answers[`h${i}_source`] = { type: 'choice', choice: 'status_tracker', confidence: 0.94 };
          answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.1 };
          answers[`h${i}_priority`] = { type: 'score', score: 2 };
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              model: 'typesafe/jev-1.14',
              answers,
              usage: { input_tokens: 400, output_tokens: 15, cost: 0.000017 },
            });
          },
        };
      },
    });

  const r15Base = await processRequestTurn({
    scopeKey: 'm2-r1-15',
    currRawMessages: [
      { role: 'system', content: mkNpcPrompt(15, 0) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 2, maxChangeRatio: 0.8 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRealEval(sentBatches15),
    evaluateTailRefinementFn: async () => ({ ok: true, decisions: [] }),
    nowMs: 1000,
  });
  const r15Turn2 = await processRequestTurn({
    scopeKey: 'm2-r1-15',
    currRawMessages: [
      { role: 'system', content: mkNpcPrompt(15, 20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    prevScopeState: r15Base.nextScopeState,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 2, maxChangeRatio: 0.8 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRealEval(sentBatches15),
    evaluateTailRefinementFn: async () => ({ ok: true, decisions: [] }),
    nowMs: 2000,
  });
  assert.equal(r15Turn2.outcome, 'relocated', '15 NPC hunks with 2 calls must release Call #3 reservation and relocate');
  assert.equal(sentBatches15.length, 2, '15 NPC hunks must split into 2 rich batches instead of 1 empty-evidence batch');
  for (const b of sentBatches15) {
    assert.ok(b.bytes <= 24000, `Batch exceeded 24KB: ${b.bytes}B`);
    for (const h of b.hunks) {
      assert.ok(h.before.length > 0 && h.after.length > 0, `Hunk ${h.id} must retain non-empty before/after evidence`);
      for (const c of Object.values(h.candidates)) {
        assert.ok(typeof c.preview === 'string' && c.preview.length > 0, `Hunk ${h.id} candidate must retain non-empty preview`);
      }
    }
  }

  // 2) 31 NPC hunks with maxJevCallsPerTurn=3 -> releases Call #3 reservation to 3 batches cleanly!
  const sentBatches31 = [];
  const r31Base = await processRequestTurn({
    scopeKey: 'm2-r2-31',
    currRawMessages: [
      { role: 'system', content: mkNpcPrompt(31, 0) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 3, maxChangeRatio: 0.8 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRealEval(sentBatches31),
    evaluateTailRefinementFn: async () => ({ ok: true, decisions: [] }),
    nowMs: 1000,
  });
  const r31Turn2 = await processRequestTurn({
    scopeKey: 'm2-r2-31',
    currRawMessages: [
      { role: 'system', content: mkNpcPrompt(31, 20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    prevScopeState: r31Base.nextScopeState,
    chatMessageIds: ids,
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 3, maxChangeRatio: 0.8 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRealEval(sentBatches31),
    evaluateTailRefinementFn: async () => ({ ok: true, decisions: [] }),
    nowMs: 2000,
  });
  assert.equal(r31Turn2.outcome, 'relocated', '31 NPC hunks with 3 calls must release Call #3 reservation and relocate');
  assert.equal(sentBatches31.length, 3);
  for (const b of sentBatches31) {
    assert.ok(b.bytes <= 24000);
    for (const h of b.hunks) {
      assert.ok(h.before.length > 0 && h.after.length > 0);
    }
  }

  // 3) Tail layout & tail refinement at 4,000B minimum budget must never emit empty previews
  const kr = '장기기억 한국어 요약 문단 내용입니다. '.repeat(50);
  const layout4k = buildTailLayoutPayload(
    Array.from({ length: 8 }, (_, i) => ({
      slotIdx: i,
      negOffset: 8 - i,
      role: 'user',
      chars: kr.length,
      estimatedTokens: 1500 - i * 50,
      isStatic: i % 2 === 0,
      currContent: kr,
      prevContent: kr,
    })),
    { totalMessages: 12, postCount: 8, estimatedPostTokens: 10000 },
    { ...DEFAULT_SETTINGS, maxStateBytes: 4000 }
  );
  assert.ok(utf8ByteLength(JSON.stringify({ model: layout4k.model, state: layout4k.state, questions: layout4k.questions })) <= 4000);
  for (const slot of layout4k.state.slots) {
    assert.ok(slot.preview.length > 0, 'Tail layout slot preview must never be empty at 4KB');
  }

  const refine4k = buildTailRefinementPayload(
    Array.from({ length: 8 }, (_, i) => ({
      entryId: i,
      hunkId: `ref_${i}`,
      sourceCategory: i === 0 ? 'memory_summary' : 'lorebook',
      positionLabel: `System #${i}`,
      selectedLevel: 'L2_section',
      selectedText: kr,
      selectedTokens: 1200,
      minimalLevel: 'L0_line',
      minimalText: kr.slice(0, 200),
      minimalTokens: 200,
    })),
    { preliminaryDeltaTokens: 3000, keptPostTokens: 800 },
    { ...DEFAULT_SETTINGS, maxStateBytes: 4000 }
  );
  assert.ok(utf8ByteLength(JSON.stringify({ model: refine4k.model, state: refine4k.state, questions: refine4k.questions })) <= 4000);
  for (const cand of refine4k.state.candidates) {
    assert.ok(cand.selectedPreview.length > 0, 'Tail refinement selectedPreview must never be empty at 4KB');
  }
});

test('M1-R1: Immediate retry (1s later) enforces maxFrozenTurns=1 auto_rebase instead of returning recentRawCache', async () => {
  let clock = 10_000;
  const api = makeMockApi({
    chatMessages: [{ chatId: 'u1', role: 'user', data: '안녕' }],
    nativeFetch: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'typesafe/jev-1.14',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
            h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
            h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
            h0_contradiction: { type: 'noul', noul: 0.1 },
            h0_priority: { type: 'score', score: 2 },
          },
          usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
        });
      },
    }),
  });
  const ctrl = createJevcacheController(api, { nowFn: () => clock });
  await ctrl.saveApiKey('sk-or-v1-test1234');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, maxFrozenTurns: 1 });

  const sysBase = 'You are Aria.\n'.repeat(15);
  const t1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
  ];
  const t2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 70\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
    { role: 'assistant', memo: 'a1', removable: true, content: '반가워' },
    { role: 'user', memo: 'u2', removable: true, content: '상태 확인' },
  ];

  await ctrl.handleBeforeRequest(t1, 'model');
  api._state.chatMessages = [
    { chatId: 'u1', role: 'user', data: '안녕' },
    { chatId: 'a1', role: 'char', data: '반가워' },
    { chatId: 'u2', role: 'user', data: '상태 확인' },
  ];
  clock += 1000;
  const out2 = await ctrl.handleBeforeRequest(t2, 'model');
  assert.ok(out2.some((m) => m.name === scopeMod.DELTA_MSG_NAME));
  assert.equal((await ctrl.getCurrentScopeSummary()).frozenTurnCount, 1);

  // Immediate retry 1s later (< 30s recent cache window): MUST trigger auto_rebase / frozen_turns_limit!
  clock += 1000;
  const outRetry1s = await ctrl.handleBeforeRequest(t2, 'model');
  assert.ok(!outRetry1s.some((m) => m.name === scopeMod.DELTA_MSG_NAME), '1s retry at maxFrozenTurns=1 must rebase');
  assert.ok(outRetry1s[0].content.includes('HP: 70'));
  const latestLog = (await ctrl.getLogs())[0];
  assert.equal(latestLog.event, 'request.auto_rebase');
  assert.equal(latestLog.details.reason, 'frozen_turns_limit');
});

test('M1-R2: Rerolling a post-only turn preserves frozenTurnCount=2 so Turn 4 rebases at maxFrozenTurns=2', async () => {
  const sysBase = 'Static world rules.\n'.repeat(15);
  const settings = { ...DEFAULT_SETTINGS, maxFrozenTurns: 2, tailOptimizationEnabled: false };
  const ids = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);

  const r1 = await processRequestTurn({
    scopeKey: 'm1-r2-reroll',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'user', content: '[Post v1]' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 1000,
  });

  // Turn 2: relocated -> frozenTurnCount = 1
  const r2 = await processRequestTurn({
    scopeKey: 'm1-r2-reroll',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'user', content: '[Post v1]' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 2000,
  });
  assert.equal(r2.nextScopeState.ledger.frozenTurnCount, 1);

  // Turn 3: post-only change -> frozenTurnCount = 2
  const r3 = await processRequestTurn({
    scopeKey: 'm1-r2-reroll',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
      { role: 'user', memo: 'u3', removable: true, content: 't3' },
      { role: 'user', content: '[Post v2]' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 3000,
  });
  assert.equal(r3.nextScopeState.ledger.frozenTurnCount, 2);

  // Turn 3 reroll with changed post instruction -> MUST stay 2 (never decrement to 1!)
  const r3Reroll = await processRequestTurn({
    scopeKey: 'm1-r2-reroll',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
      { role: 'user', memo: 'u3', removable: true, content: 't3' },
      { role: 'user', content: '[Post v2 rerolled]' },
    ],
    prevScopeState: r3.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 3500,
  });
  assert.equal(r3Reroll.nextScopeState.ledger.frozenTurnCount, 2, 'Post-only reroll must preserve frozenTurnCount=2');

  // Turn 4 ordinary growth -> MUST auto_rebase / frozen_turns_limit!
  const r4 = await processRequestTurn({
    scopeKey: 'm1-r2-reroll',
    currRawMessages: [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'r2' },
      { role: 'user', memo: 'u3', removable: true, content: 't3' },
      { role: 'assistant', memo: 'a3', removable: true, content: 'r3' },
      { role: 'user', memo: 'u4', removable: true, content: 't4' },
      { role: 'user', content: '[Post v2 rerolled]' },
    ],
    prevScopeState: r3Reroll.nextScopeState,
    chatMessageIds: ids,
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeRelocateMock(),
    nowMs: 4000,
  });
  assert.equal(r4.outcome, 'auto_rebase');
  assert.equal(r4.reason, 'frozen_turns_limit');
});

test('M5-R1: Delayed HTTP 401 from old API key never repopulates recentRawCache or poisons queued retry after saveApiKey', async () => {
  let releaseOld401;
  let old401StartedResolve;
  const old401Started = new Promise((r) => {
    old401StartedResolve = r;
  });
  const seenAuthHeaders = [];

  const api = makeMockApi({
    chatMessages: [
      { chatId: 'u1', role: 'user', data: 't1' },
      { chatId: 'a1', role: 'char', data: 'r1' },
      { chatId: 'u2', role: 'user', data: 't2' },
    ],
    nativeFetch: async (_url, opts) => {
      const auth = opts.headers.Authorization;
      seenAuthHeaders.push(auth);
      if (auth.includes('old-bad-key')) {
        old401StartedResolve();
        await new Promise((r) => {
          releaseOld401 = r;
        });
        return {
          ok: false,
          status: 401,
          async text() {
            return JSON.stringify({ error: { message: 'Invalid key' } });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
              h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
              h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
              h0_contradiction: { type: 'noul', noul: 0.05 },
              h0_priority: { type: 'score', score: 2 },
            },
            usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
          });
        },
      };
    },
  });

  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  await ctrl.saveApiKey('sk-or-v1-old-bad-key-1234');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false });

  const sysBase = 'World lore.\n'.repeat(20);
  const t1 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: 't1' },
  ];
  const t2 = [
    { role: 'system', content: `${sysBase}<Status>\nHP: 70\n</Status>` },
    { role: 'user', memo: 'u1', removable: true, content: 't1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
    { role: 'user', memo: 'u2', removable: true, content: 't2' },
  ];

  await ctrl.handleBeforeRequest(t1, 'model');

  // 1) Start Turn 2 with old bad key (blocks on delayed HTTP 401)
  const pOld = ctrl.handleBeforeRequest(t2, 'model');
  await old401Started;

  // 2) Replace API key while pOld is still in-flight
  await ctrl.saveApiKey('sk-or-v1-good-new-key-9999');

  // 3) Submit identical Turn 2 while pOld is still running
  const pNew = ctrl.handleBeforeRequest(t2, 'model');

  // 4) Release old 401
  releaseOld401();
  const [outOld, outNew] = await Promise.all([pOld, pNew]);

  assert.equal(outOld[0].content.includes('HP: 70'), true, 'Old 401 request fails open raw');
  assert.ok(outNew[0].content.includes('HP: 100'), 'Queued retry after saveApiKey must freeze Turn 1 prefix cleanly');
  assert.ok(
    outNew.some((m) => m.name === scopeMod.DELTA_MSG_NAME && m.content.includes('HP: 70')),
    'Queued retry must execute with replacement key instead of consuming stale 401 cache'
  );
  assert.equal(seenAuthHeaders.length, 2);
  assert.ok(seenAuthHeaders[1].includes('good-new-key'));
});

test('M8-R1 & M6-R1: Settings UI exposes working debugLogging opt-out (silencing all logs) and preserves historical unclassified cost', async () => {
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      checked: false,
      children: [],
      listeners: {},
      style: {},
      classList: { add() {}, remove() {} },
      setAttribute(k, v) {
        node[k] = v;
      },
      addEventListener(evt, fn) {
        node.listeners[evt] = fn;
      },
      appendChild(child) {
        if (child && child.isFragment) {
          for (const c of child.children) node.children.push(c);
        } else if (child) {
          node.children.push(child);
        }
        return child;
      },
    };
    return node;
  };
  const walk = (n, fn) => {
    if (!n) return;
    fn(n);
    for (const c of n.children || []) walk(c, fn);
  };

  const prevDoc = globalThis.document;
  const mockBody = makeNode('body');
  globalThis.document = {
    head: makeNode('head'),
    body: mockBody,
    getElementById: () => null,
    createElement: (t) => makeNode(t),
    createTextNode: (t) => ({ tagName: '#TEXT', textContent: String(t) }),
    createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
  };

  try {
    const api = makeMockApi({
      chatMessages: [{ chatId: 'u1', role: 'user', data: 'hello' }],
      nativeFetch: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: { ready: { type: 'noul', noul: 0.99 } },
            usage: { input_tokens: 100, output_tokens: 5, cost: 0.000012 },
          });
        },
      }),
    });
    // Seed pre-v0.3.13 historical stats ($0.15 unclassified) for M6-R1 verification
    await api.pluginStorage.setItem(
      'jevcache:stats',
      JSON.stringify({
        schemaVersion: 1,
        totalRequests: 10,
        fastPathSkips: 4,
        blueprintReuseHits: 1,
        jevCalls: 5,
        jevErrors: 0,
        jevInputTokens: 20000,
        jevCostUsd: 0.15,
        jevTotalLatencyMs: 500,
        prefixKeptCount: 9,
        autoRebaseCount: 0,
        manualRebaseCount: 0,
        relocatedBlocksCount: 5,
        refDeduplicatedCount: 2,
        lastResolvedModel: 'typesafe/jev-1.14',
      })
    );

    const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
    await ctrl.saveApiKey('sk-or-v1-test1234');

    // Render real Settings UI backed by real controller
    const ui = createSettingsUI(ctrl);
    await ui.render();

    // Find the debugLogging checkbox via its label text and disable it
    let debugCheckbox = null;
    let saveBtn = null;
    walk(mockBody, (n) => {
      if (n.tagName === 'LABEL') {
        const texts = [];
        walk(n, (c) => {
          if (c.textContent) texts.push(c.textContent);
        });
        if (texts.join('').includes('진단 로그 기록')) {
          debugCheckbox = n.children.find((c) => c.tagName === 'INPUT' && c.type === 'checkbox');
        }
      }
      if (n.tagName === 'BUTTON' && n.textContent === '설정 저장') {
        saveBtn = n;
      }
    });
    assert.ok(debugCheckbox, 'Settings UI must expose a debugLogging checkbox');
    assert.equal(debugCheckbox.checked, true);
    assert.ok(saveBtn, 'Settings UI must have save button');

    debugCheckbox.checked = false;
    debugCheckbox.listeners.change({ target: debugCheckbox });
    await saveBtn.listeners.click();

    assert.equal((await ctrl.getSettings()).debugLogging, false, 'Saving UI form must persist debugLogging=false');
    await ctrl.clearLogs();

    // Execute request, connection test (which also records $0.000012 exact cost), manual reset, and clearAllScopes
    await ctrl.handleBeforeRequest(
      [
        { role: 'system', content: 'Sys prompt' },
        { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      ],
      'model'
    );
    await ctrl.testConnection();
    await ctrl.manualResetCurrentScope();
    await ctrl.clearAllScopes();

    assert.equal((await ctrl.getLogs()).length, 0, 'With debugLogging=false, ZERO logs may be recorded across all operations');

    // M6-R1: Check Stats tab displays exact $0.000012 AND 기존 미분류 $0.150000 (NOT '실제 청구액 기준' for $0.150012!)
    await ui.render();
    let statsBtn = null;
    walk(mockBody, (n) => {
      if (n.tagName === 'BUTTON' && n.textContent.startsWith('통계')) statsBtn = n;
    });
    assert.ok(statsBtn);
    await statsBtn.listeners.click();
    const statsTexts = [];
    walk(mockBody, (n) => {
      if (n.textContent) statsTexts.push(n.textContent);
    });
    const combinedStats = statsTexts.join('\n');
    assert.ok(combinedStats.includes('$0.150012'), `Expected combined total $0.150012, got: ${combinedStats}`);
    assert.ok(combinedStats.includes('실제 $0.000012'), `Expected exact $0.000012, got: ${combinedStats}`);
    assert.ok(combinedStats.includes('기존 미분류 $0.150000'), `Expected historical unclassified $0.150000, got: ${combinedStats}`);
    assert.ok(!combinedStats.includes('실제 청구액 기준'), 'Must not label unclassified historical total as exact charges');
  } finally {
    if (prevDoc === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDoc;
    }
  }
});

// ============================================================================
// P1 Review #2 Regression Tests (M2-R3, M5-R2, M8-R2)
// ============================================================================

test('M2-R3: Truncated previews center on middle-of-line Korean diffs so actual HP changes remain visible and distinguishable', async () => {
  const roster = ['Aria', 'Leon', 'Cora', 'Kian', 'Leo', 'James', 'Robin', 'Jane'];
  const sysPad = 'Static world lore.\n'.repeat(250);
  const mkPrompt = (delta) =>
    sysPad +
    roster
      .map(
        (name, i) =>
          `<NPC id="${i}">\n이름: ${name} | 소속: 은빛 기사단 | 직업: 성기사 | 현재 위치: 북문 성벽 경비 초소 | HP: ${90 + i - delta}/100 | MP: 80/100 | 기분: 평온 | 관계: 중립 | 소지품: 검, 방패 | 임무: 북문 방어\n</NPC>`
      )
      .join('\n\nStable divider.\n\n');

  const ids = new Set(['u1', 'a1', 'u2']);
  const capturedPayloads = [];
  const evalFn = (params) =>
    evaluateHunksWithJev({
      ...params,
      fetchFn: async (_url, opts) => {
        const parsed = JSON.parse(opts.body);
        capturedPayloads.push({ bytes: utf8ByteLength(opts.body), hunks: parsed.state.hunks });
        const answers = {};
        for (let i = 0; i < parsed.state.hunks.length; i++) {
          const h = parsed.state.hunks[i];
          // Evaluator strictly treats identical before/after previews as noise!
          const action = h.before === h.after ? 'ignore_keep_frozen' : 'relocate_to_tail';
          answers[`h${i}_action`] = { type: 'choice', choice: action, confidence: 0.95 };
          answers[`h${i}_boundary`] = { type: 'choice', choice: 'L2_section', confidence: 0.94 };
          answers[`h${i}_source`] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
          answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.05 };
          answers[`h${i}_priority`] = { type: 'score', score: 2 };
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              model: 'typesafe/jev-1.14',
              answers,
              usage: { input_tokens: 450, output_tokens: 15, cost: 0.000019 },
            });
          },
        };
      },
    });

  const r1 = await processRequestTurn({
    scopeKey: 'm2-r3-korean-status',
    currRawMessages: [
      { role: 'system', content: mkPrompt(0) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: ids,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: evalFn,
    evaluateTailRefinementFn: async () => ({ ok: true, decisions: [] }),
    nowMs: 1000,
  });

  const r2 = await processRequestTurn({
    scopeKey: 'm2-r3-korean-status',
    currRawMessages: [
      { role: 'system', content: mkPrompt(20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: evalFn,
    evaluateTailRefinementFn: async () => ({ ok: true, decisions: [] }),
    nowMs: 2000,
  });

  assert.equal(r2.outcome, 'relocated', 'All 8 Korean HP edits must relocate instead of becoming frozen_noise_ignored');
  assert.ok(capturedPayloads.length >= 1);
  let totalHunksSeen = 0;
  for (const p of capturedPayloads) {
    assert.ok(p.bytes <= DEFAULT_SETTINGS.maxStateBytes, `Payload exceeded 24KB: ${p.bytes}B`);
    for (const h of p.hunks) {
      totalHunksSeen += 1;
      assert.notEqual(h.before, h.after, `Hunk ${h.id} before/after previews must remain distinguishable`);
      assert.ok(h.before.includes('HP: ') && h.after.includes('HP: '), `Hunk ${h.id} must preserve HP context`);
    }
  }
  assert.equal(totalHunksSeen, 8);
  const outJson = JSON.stringify(r2.messages);
  assert.ok(outJson.includes('HP: 70/100') && outJson.includes('HP: 77/100'), 'Updated HP values must reach outgoing prompt');
});

test('M5-R2: Removing API key or disabling Jevcache while Call #2 is in-flight prevents Call #3 dispatch and returns raw messages', async () => {
  for (const mode of ['remove_key', 'disable_plugin']) {
    let call2EnteredResolve;
    const call2Entered = new Promise((r) => {
      call2EnteredResolve = r;
    });
    let releaseCall2;
    const call2Gate = new Promise((r) => {
      releaseCall2 = r;
    });
    const dispatchedStages = [];

    const api = makeMockApi({
      chatMessages: [{ chatId: 'u1', role: 'user', data: 't1' }],
      nativeFetch: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const stage = body.state?.tailContext
          ? 'tail_refinement'
          : body.state?.hunks
            ? 'diff_decisions'
            : 'other';
        dispatchedStages.push(stage);
        if (stage === 'diff_decisions') {
          call2EnteredResolve();
          await call2Gate;
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              model: 'typesafe/jev-1.14',
              answers: {
                h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.98 },
                h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.98 },
                h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.98 },
                h0_contradiction: { type: 'noul', noul: 0.05 },
                h0_priority: { type: 'score', score: 2 },
                h1_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.98 },
                h1_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.98 },
                h1_source: { type: 'choice', choice: 'status_tracker', confidence: 0.98 },
                h1_contradiction: { type: 'noul', noul: 0.05 },
                h1_priority: { type: 'score', score: 2 },
              },
              usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
            });
          },
        };
      },
    });

    const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
    await ctrl.saveApiKey('sk-or-v1-active1234');
    await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, adaptiveTailRefinement: true });

    const sysBase = 'Static world lore.\n'.repeat(190);
    const mkMsgs = (n, hp) => {
      const msgs = [
        { role: 'system', content: sysBase },
        ...['Aria', 'Knight'].map((name, i) => ({
          role: 'system',
          memo: `status${i}`,
          content: `<Profile>\nName: ${name}\nHP: ${hp}\n${'While in the city, the party keeps quiet and observes the guards.\n'.repeat(33)}\n</Profile>`,
        })),
      ];
      const store = [];
      for (let i = 1; i <= n; i++) {
        msgs.push({ role: 'user', memo: `u${i}`, removable: true, content: `u${i}` });
        store.push({ chatId: `u${i}`, role: 'user', data: `u${i}` });
        if (i < n) {
          msgs.push({ role: 'assistant', memo: `a${i}`, removable: true, content: `a${i}` });
          store.push({ chatId: `a${i}`, role: 'char', data: `a${i}` });
        }
      }
      api._state.chatMessages = store;
      return msgs;
    };

    await ctrl.handleBeforeRequest(mkMsgs(1, 100), 'model');
    const rawTurn2 = mkMsgs(2, 90);
    const pendingTurn2 = ctrl.handleBeforeRequest(rawTurn2, 'model');
    await call2Entered;

    if (mode === 'remove_key') {
      await ctrl.saveApiKey('');
    } else {
      await ctrl.saveSettings({ ...(await ctrl.getSettings()), enabled: false });
    }

    releaseCall2();
    const outTurn2 = await pendingTurn2;

    assert.deepEqual(dispatchedStages, ['diff_decisions'], `${mode}: Call #3 refinement must NOT be dispatched after config change`);
    assert.deepEqual(outTurn2, rawTurn2, `${mode}: In-flight request must return raw untouched messages (no transformed delta)`);
    assert.equal((await ctrl.getCurrentScopeSummary()).turnsCount, 0, `${mode}: Persistent ledger must remain untouched`);
  }
});

test('M8-R2: Pending request and connection test never recreate logs after debugLogging is disabled and cleared', async () => {
  // 1) In-flight handleBeforeRequest
  let reqEnteredResolve;
  const reqEntered = new Promise((r) => {
    reqEnteredResolve = r;
  });
  let releaseReq;
  const reqGate = new Promise((r) => {
    releaseReq = r;
  });
  let connEnteredResolve;
  const connEntered = new Promise((r) => {
    connEnteredResolve = r;
  });
  let releaseConn;
  const connGate = new Promise((r) => {
    releaseConn = r;
  });

  const api = makeMockApi({
    chatMessages: [{ chatId: 'u1', role: 'user', data: 't1' }],
    nativeFetch: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.state?.ping) {
        connEnteredResolve();
        await connGate;
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              model: 'typesafe/jev-1.14',
              answers: { ready: { type: 'noul', noul: 0.99 } },
              usage: { input_tokens: 100, output_tokens: 5, cost: 0.00001 },
            });
          },
        };
      }
      reqEnteredResolve();
      await reqGate;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
              h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
              h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
              h0_contradiction: { type: 'noul', noul: 0.05 },
              h0_priority: { type: 'score', score: 2 },
            },
            usage: { input_tokens: 300, output_tokens: 10, cost: 0.000012 },
          });
        },
      };
    },
  });

  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  await ctrl.saveApiKey('sk-or-v1-test1234');
  await ctrl.saveSettings({ ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, debugLogging: true });

  const sysBase = 'World lore.\n'.repeat(20);
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${sysBase}<Status>\nHP: 100\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
    ],
    'model'
  );
  api._state.chatMessages = [
    { chatId: 'u1', role: 'user', data: 't1' },
    { chatId: 'a1', role: 'char', data: 'r1' },
    { chatId: 'u2', role: 'user', data: 't2' },
  ];

  // Start BOTH a request AND a connection test while debugLogging === true
  const pReq = ctrl.handleBeforeRequest(
    [
      { role: 'system', content: `${sysBase}<Status>\nHP: 80\n</Status>` },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
    ],
    'model'
  );
  const pConn = ctrl.testConnection();
  await Promise.all([reqEntered, connEntered]);

  // Disable debugLogging and clear logs while both are in-flight
  await ctrl.saveSettings({ ...(await ctrl.getSettings()), debugLogging: false });
  await ctrl.clearLogs();
  assert.deepEqual(await ctrl.getLogs(), []);

  // Release both pending network calls
  releaseReq();
  releaseConn();
  await Promise.all([pReq, pConn]);

  assert.deepEqual(
    await ctrl.getLogs(),
    [],
    'Neither pending handleBeforeRequest nor pending testConnection may recreate logs after debugLogging=false & clearLogs'
  );
});

// ============================================================================
// P1 Review #3 Regression Test (M2-R4)
// ============================================================================

test('M2-R4: Simultaneous multi-field changes (>32B changed span) stay visible in both Call #1 tail-layout and Call #2 candidate previews', async () => {
  const head =
    Array.from(
      { length: 10 },
      (_, i) => `인물 ${i + 1} | 직업: 성기사 | 현재 위치: 북문 성벽 경비 초소 | 관계: 중립`
    ).join('\n') + '\n';
  const tail =
    '\n' +
    Array.from(
      { length: 8 },
      (_, i) => `인물 ${12 + i} | 직업: 상인 | 현재 위치: 성벽 안 상점 | 관계: 중립`
    ).join('\n');
  const mkLine = (hp, loc, mood) =>
    `인물 11 | HP: ${hp}/100 | 소속: 은빛 기사단 | 위치: ${loc} | 기분: ${mood} | 임무: 북문 방어`;
  const oldLine = mkLine(90, '북문', '평온');
  const newLine = mkLine(70, '치료소', '불안');
  const beforeCard = `${head}${oldLine}${tail}`;
  const afterCard = `${head}${newLine}${tail}`;

  // 1) Controller-level Call #1 tail-layout payload preserves ALL 3 simultaneous field changes (HP, location, mood)
  let capturedTailSlot = null;
  const api = makeMockApi({
    chatMessages: [{ chatId: 'u1', role: 'user', data: 't1' }],
    nativeFetch: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (Array.isArray(body.state?.slots)) {
        capturedTailSlot = body.state.slots[0];
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              s0_action: { type: 'choice', choice: 'keep_at_tail', confidence: 0.95 },
              s0_role: { type: 'choice', choice: 'keep_role', confidence: 0.95 },
              s0_recency: { type: 'noul', noul: 0.9 },
            },
            usage: { input_tokens: 400, output_tokens: 10, cost: 0.000017 },
          });
        },
      };
    },
  });
  const ctrl = createJevcacheController(api, { nowFn: () => 5000 });
  await ctrl.saveApiKey('sk-or-v1-test1234');

  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: 'System rules.\n'.repeat(20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'user', content: beforeCard },
    ],
    'model'
  );
  api._state.chatMessages = [
    { chatId: 'u1', role: 'user', data: 't1' },
    { chatId: 'a1', role: 'char', data: 'r1' },
    { chatId: 'u2', role: 'user', data: 't2' },
  ];
  await ctrl.handleBeforeRequest(
    [
      { role: 'system', content: 'System rules.\n'.repeat(20) },
      { role: 'user', memo: 'u1', removable: true, content: 't1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'r1' },
      { role: 'user', memo: 'u2', removable: true, content: 't2' },
      { role: 'user', content: afterCard },
    ],
    'model'
  );

  assert.ok(capturedTailSlot, 'Call #1 tail layout slot must be sent on Turn 2');
  assert.ok(capturedTailSlot.prevPreview.includes('HP: 90/100'), 'prevPreview must contain old HP');
  assert.ok(capturedTailSlot.preview.includes('HP: 70/100'), 'current preview must contain updated HP');
  assert.ok(capturedTailSlot.preview.includes('위치: 치료소'), 'current preview must contain updated location');
  assert.ok(capturedTailSlot.preview.includes('기분: 불안'), 'current preview must contain updated mood');

  // 2) Decision candidate previews (L0_line, L2_section, L4_message) also preserve ALL 3 simultaneous field changes
  const hunk = {
    id: 'multi_field_hunk',
    changeKind: 'modified',
    role: 'system',
    messageIndex: 0,
    beforeText: oldLine,
    afterText: newLine,
    prefixShare: 0.05,
    hints: {},
    candidates: [
      { level: 'L0_line', text: newLine },
      { level: 'L2_section', text: afterCard },
      { level: 'L4_message', text: afterCard },
    ],
  };
  const planned = planHunkBatchesForJev([hunk], DEFAULT_SETTINGS);
  assert.equal(planned.capacityExceeded, false);
  const serHunk = planned.payloads[0].state.hunks[0];
  assert.ok(serHunk.before.includes('HP: 90/100'));
  assert.ok(serHunk.after.includes('HP: 70/100') && serHunk.after.includes('치료소') && serHunk.after.includes('불안'));
  for (const level of ['L0_line', 'L2_section', 'L4_message']) {
    const pv = serHunk.candidates[level].preview;
    assert.ok(pv.includes('HP: 70/100'), `${level} candidate preview must include updated HP`);
    assert.ok(pv.includes('위치: 치료소'), `${level} candidate preview must include updated location`);
    assert.ok(pv.includes('기분: 불안'), `${level} candidate preview must include updated mood`);
  }
});
