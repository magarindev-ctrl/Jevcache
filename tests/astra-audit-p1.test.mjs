import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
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
  assert.ok(elapsed1 < 80, `Timeout should fire promptly (~20ms), took ${elapsed1}ms`);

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

test('Low #5: Building with Windows CRLF sources produces zero-CR dist/jevcache.js with identical SHA-256', async () => {
  const origBuf = await readFile(resolve(rootDir, 'dist/jevcache.js'));
  assert.equal(origBuf.includes(0x0d), false, 'dist/jevcache.js must not contain raw CR bytes');
  const origHash = createHash('sha256').update(origBuf).digest('hex');

  const tempDir = await mkdtemp(join(tmpdir(), 'jevcache-p1-crlf-'));
  try {
    await cp(resolve(rootDir, 'package.json'), join(tempDir, 'package.json'));
    await cp(resolve(rootDir, 'src'), join(tempDir, 'src'), { recursive: true });
    await cp(resolve(rootDir, 'tools'), join(tempDir, 'tools'), { recursive: true });

    for (const fileName of await readdir(join(tempDir, 'src'))) {
      const fullPath = join(tempDir, 'src', fileName);
      const raw = await readFile(fullPath, 'utf8');
      await writeFile(fullPath, raw.replace(/\r?\n/g, '\r\n'), 'utf8');
    }

    execFileSync(process.execPath, ['tools/build.mjs'], { cwd: tempDir, stdio: 'pipe' });
    const crlfBuf = await readFile(join(tempDir, 'dist/jevcache.js'));
    assert.equal(crlfBuf.includes(0x0d), false, 'CRLF-built dist/jevcache.js must not contain raw CR bytes');
    const crlfHash = createHash('sha256').update(crlfBuf).digest('hex');
    assert.equal(crlfHash, origHash, 'CRLF and LF source builds must produce byte-identical SHA-256');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
