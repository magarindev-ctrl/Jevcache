import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  DEFAULT_JEV_MODEL,
  DEFAULT_TYPESAFE_MODEL,
  TYPESAFE_SYSTEMONE_URL,
  hasUsableProviderConfig,
  normalizeCustomApiUrl,
  normalizeSettings,
  resolveApiEndpoint,
  resolveModelSlug,
  utf8ByteLength,
} from '../src/config.js';
import { redactString, redactObject } from '../src/storage.js';
import {
  buildDecisionBatchPayload,
  chunkHunksForJev,
  callJevDecisions,
  interpretHunkDecision,
  evaluateHunksWithJev,
  buildTailLayoutPayload,
  interpretTailLayoutDecision,
  evaluateTailLayoutWithJev,
  selectTopRefinementCandidates,
  buildTailRefinementPayload,
  interpretTailRefinementDecision,
  evaluateTailRefinementWithJev,
  testJevConnection,
} from '../src/jev-client.js';

test('buildDecisionBatchPayload defaults to ~typesafe/jev-latest and respects 32KB budget', () => {
  const bigText = 'A'.repeat(40000);
  const hunks = [
    {
      id: 'hunk_0',
      changeKind: 'modified',
      messageIndex: 0,
      role: 'system',
      beforeText: bigText,
      afterText: bigText,
      contextBefore: bigText,
      contextAfter: bigText,
      prefixShare: 0.05,
      candidates: [
        { level: 'L0_line', text: 'HP: 70', description: 'line' },
        { level: 'L2_section', text: '<Status>\nHP: 70\n</Status>', description: 'section' },
      ],
      hints: { enclosingTag: 'Status' },
    },
  ];

  const payload = buildDecisionBatchPayload(hunks, DEFAULT_SETTINGS);
  assert.equal(payload.model, DEFAULT_JEV_MODEL);
  assert.ok(payload.questions.h0_action);
  assert.ok(payload.questions.h0_boundary);
  assert.ok(payload.questions.h0_source);
  assert.ok(payload.questions.h0_contradiction);
  assert.equal(payload.questions.h0_priority, undefined);
  assert.ok(utf8ByteLength(JSON.stringify(payload)) <= DEFAULT_SETTINGS.maxStateBytes);
});

test('buildDecisionBatchPayload skips boundary question when only 1 candidate exists', () => {
  const hunks = [
    {
      id: 'msg_1_added',
      changeKind: 'added',
      messageIndex: 1,
      role: 'system',
      beforeText: '',
      afterText: '로어북 신규 항목',
      prefixShare: 0.04,
      candidates: [{ level: 'L4_message', text: '로어북 신규 항목', description: 'whole message' }],
      hints: {},
    },
  ];
  const payload = buildDecisionBatchPayload(hunks, { ...DEFAULT_SETTINGS, pinnedModel: 'typesafe/jev-1.14' });
  assert.equal(payload.model, 'typesafe/jev-1.14');
  assert.equal(payload.questions.h0_boundary, undefined);
});

test('buildDecisionBatchPayload embeds 3-turn stability profile and trajectories within 28KB budget', () => {
  const hunks = [
    {
      id: 'hunk_volatile',
      changeKind: 'modified',
      messageIndex: 15,
      role: 'user',
      beforeText: 'Day: 2',
      afterText: 'Day: 3',
      prefixShare: 0.002,
      candidates: [
        { level: 'L0_line', text: 'Day: 3', description: 'line' },
        { level: 'L2_section', text: '<TurnMeta>\nDay: 3\n</TurnMeta>', description: 'section' },
      ],
      hints: { enclosingTag: 'TurnMeta' },
    },
  ];
  const threeTurnProfile = {
    windowTurns: 3,
    chatWindowPattern: 'sliding_window',
    preChatSegmentCount: 32,
    chatSegmentCount: 4,
    stabilityMap: [
      { range: '#1..#15', status: 'stable_3of3', segments: 15, totalChars: 71000 },
      { range: '#16', role: 'user', status: 'mutated_every_turn_2of2', chars: 38998, charRange: '38994..38998', head: 'World' },
      { range: '#17..#31', status: 'stable_3of3', segments: 15, totalChars: 75000 },
    ],
    hunkTrajectories: {
      hunk_volatile: {
        slotKey: 'user:15:<TurnMeta>',
        observedInRecentTurns: 2,
        windowTurns: 3,
        isHabitualVolatile: true,
        recentTransitions: [
          { turnSeq: 2, changeKind: 'modified', deltaChars: 6, before: 'Day: 1', after: 'Day: 2' },
          { turnSeq: 3, changeKind: 'modified', deltaChars: 6, before: 'Day: 2', after: 'Day: 3' },
        ],
      },
    },
  };

  const payload = buildDecisionBatchPayload(hunks, DEFAULT_SETTINGS, threeTurnProfile);
  assert.equal(payload.state.promptStability3Turns.windowTurns, 3);
  assert.equal(payload.state.promptStability3Turns.chatWindowPattern, 'sliding_window');
  assert.equal(payload.state.promptStability3Turns.stabilityMap.length, 3);
  assert.equal(payload.state.hunks[0].threeTurnHistory.isHabitualVolatile, true);
  assert.equal(payload.state.hunks[0].threeTurnHistory.recentTransitions.length, 2);
  assert.ok(utf8ByteLength(JSON.stringify(payload)) <= DEFAULT_SETTINGS.maxStateBytes);
});

test('callJevDecisions parses exact usage.cost and resolved snapshot model', async () => {
  let capturedUrl = '';
  let capturedAuth = '';
  const mockFetch = async (url, opts) => {
    capturedUrl = url;
    capturedAuth = opts.headers.Authorization;
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          id: 'gen-dec-123',
          model: 'typesafe/jev-1.14-20261201',
          provider: 'TypeSafe',
          answers: {
            h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.93 },
          },
          usage: {
            input_tokens: 1000,
            output_tokens: 45,
            cost: 0.000042,
          },
        });
      },
    };
  };

  const res = await callJevDecisions({
    apiKey: 'sk-or-v1-secretkey123456',
    model: DEFAULT_JEV_MODEL,
    state: { test: true },
    questions: { h0_action: { type: 'choice', instructions: '?', criteria: { a: 'a', b: 'b' } } },
    fetchFn: mockFetch,
  });

  assert.equal(capturedUrl, 'https://openrouter.ai/api/alpha/decisions');
  assert.equal(capturedAuth, 'Bearer sk-or-v1-secretkey123456');
  assert.equal(res.ok, true);
  assert.equal(res.resolvedModel, 'typesafe/jev-1.14-20261201');
  assert.equal(res.usage.inputTokens, 1000);
  assert.equal(res.usage.costUsd, 0.000042);
  assert.equal(res.usage.costEstimated, false);
});

test('callJevDecisions fails open on HTTP 401 and redacts secrets in error message', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 401,
    async text() {
      return JSON.stringify({
        error: { message: 'Invalid key sk-or-v1-supersecret999999 in Bearer tok_abcdef123456' },
      });
    },
  });

  const res = await callJevDecisions({
    apiKey: 'sk-or-v1-supersecret999999',
    model: DEFAULT_JEV_MODEL,
    state: {},
    questions: {},
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'auth_error');
  assert.ok(!res.error.includes('supersecret999999'));
  assert.ok(res.error.includes('sk-or-[REDACTED]'));
});

test('callJevDecisions fails open cleanly on timeout', async () => {
  const mockFetch = (_url, opts) =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  const res = await callJevDecisions({
    apiKey: 'sk-or-v1-timeoutkey123456',
    model: DEFAULT_JEV_MODEL,
    state: {},
    questions: {},
    timeoutMs: 30,
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
});

test('interpretHunkDecision applies conservative low-confidence fallbacks', () => {
  const hunk = {
    id: 'h0',
    prefixShare: 0.05,
    candidates: [
      { level: 'L0_line', text: 'HP: 70' },
      { level: 'L1_paragraph', text: 'HP: 70\nMP: 50' },
      { level: 'L2_section', text: '<Status>\nHP: 70\nMP: 50\n</Status>' },
    ],
    hints: {},
  };

  // Low boundary confidence should promote L0_line -> L1_paragraph
  const dec1 = interpretHunkDecision(
    hunk,
    {
      h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.88 },
      h0_boundary: { type: 'choice', choice: 'L0_line', confidence: 0.42 },
      h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.91 },
      h0_contradiction: { type: 'noul', noul: 0.8 },
      h0_priority: { type: 'score', score: 1.9 },
    },
    0,
    DEFAULT_SETTINGS
  );

  assert.equal(dec1.action, 'relocate_to_tail');
  assert.equal(dec1.boundaryLevel, 'L1_paragraph');
  assert.equal(dec1.lowBoundaryConfidencePromoted, true);
  assert.equal(dec1.strongOverrideWarning, true);
  assert.equal(dec1.severeContradiction, false);

  // Low action confidence with small hunk should default to relocate_to_tail + at least L2_section
  const dec2 = interpretHunkDecision(
    hunk,
    {
      h0_action: { type: 'choice', choice: 'ignore_keep_frozen', confidence: 0.35 },
      h0_boundary: { type: 'choice', choice: 'L0_line', confidence: 0.9 },
    },
    0,
    DEFAULT_SETTINGS
  );
  assert.equal(dec2.lowActionConfidenceFallback, true);
  assert.equal(dec2.action, 'relocate_to_tail');
  assert.equal(dec2.boundaryLevel, 'L2_section');
});

test('redactString and redactObject mask API keys, bearer headers, and URL query strings', () => {
  const masked = redactObject({
    apiKey: 'sk-or-v1-secret123456',
    note: 'Used Bearer eyJhbGciOiJIUzI1NiJ9 and https://api.example.com/v1?key=abc',
  });
  assert.equal(masked.apiKey, '[REDACTED]');
  assert.ok(!masked.note.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!masked.note.includes('key=abc'));
  assert.equal(redactString('sk-or-v1-abcdef123456'), 'sk-or-[REDACTED]');
});

test('evaluateHunksWithJev runs batches and aggregates usage and cost', async () => {
  const hunks = [
    {
      id: 'h0',
      changeKind: 'modified',
      messageIndex: 0,
      role: 'system',
      beforeText: 'HP: 100',
      afterText: 'HP: 70',
      prefixShare: 0.05,
      candidates: [{ level: 'L2_section', text: '<Status>HP: 70</Status>' }],
      hints: {},
    },
  ];
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        model: 'typesafe/jev-1.14',
        answers: {
          h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
          h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.92 },
          h0_contradiction: { type: 'noul', noul: 0.2 },
          h0_priority: { type: 'score', score: 1.8 },
        },
        usage: { input_tokens: 500, output_tokens: 30, cost: 0.000021 },
      });
    },
  });

  const res = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: DEFAULT_SETTINGS,
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.decisions.length, 1);
  assert.equal(res.decisions[0].sourceCategory, 'status_tracker');
  assert.equal(res.usage.costUsd, 0.000021);
});

function evaluateBatchResponses(...responses) {
  return evaluateHunksWithJev({
    hunks: responses.map((_, i) => ({ id: 'h' + i })),
    apiKey: 'test',
    settings: { ...DEFAULT_SETTINGS, maxHunksPerBatch: 1 },
    fetchFn: async () => responses.shift(),
  });
}

test('evaluateHunksWithJev counts usage before and after a failed batch', async () => {
  const res = await evaluateBatchResponses(
    Response.json({ model: 'jev-a', answers: {}, usage: { input_tokens: 500, output_tokens: 30, cost: 0.000021 } }),
    new Response('Bad gateway', { status: 502 }),
    Response.json({ model: 'jev-b', answers: {}, usage: { input_tokens: 1000, output_tokens: 40, cost: 0.000042 } })
  );
  assert.equal(res.ok, false);
  assert.equal(res.callCount, 3);
  assert.equal(res.httpStatus, 502);
  assert.deepEqual(res.usage, { inputTokens: 1500, outputTokens: 70, costUsd: 0.000063 });
  assert.equal(res.resolvedModel, 'jev-b');
  assert.equal(res.decisions, undefined);
});

test('evaluateHunksWithJev reports the first error without usage or model when all batches fail', async () => {
  const res = await evaluateBatchResponses(
    new Response('first', { status: 500 }),
    new Response('second', { status: 500 })
  );
  assert.equal(res.ok, false);
  assert.equal(res.callCount, 2);
  assert.equal(res.httpStatus, 500);
  assert.equal(res.error, 'first');
  assert.equal(res.usage, undefined);
  assert.equal(res.resolvedModel, undefined);
});

test('chunkHunksForJev respects maxBatches budget by widening batch size without dropping hunks up to 12', () => {
  const hunks12 = Array.from({ length: 12 }, (_, i) => ({ id: `h_${i}` }));
  const widened = chunkHunksForJev(hunks12, { maxHunksPerBatch: 8 }, 1);
  assert.equal(widened.length, 1);
  assert.equal(widened[0].length, 12);

  const hunks14 = Array.from({ length: 14 }, (_, i) => ({ id: `h_${i}` }));
  const batches1 = chunkHunksForJev(hunks14, { maxHunksPerBatch: 8 }, 1);
  assert.equal(batches1.length, 1);
  assert.equal(batches1[0].length, 12);

  const batches2 = chunkHunksForJev(hunks14, { maxHunksPerBatch: 8 }, 2);
  assert.equal(batches2.length, 2);
  assert.equal(batches2[0].length + batches2[1].length, 14);
});

test('Call #1 tail layout payload & interpreter enforce static/mutating actions and conservative recency/confidence gates', async () => {
  const slots = [
    {
      slotIdx: 2,
      negOffset: 5,
      role: 'user',
      chars: 4000,
      estimatedTokens: 1200,
      isStatic: true,
      lockedKeepAtTail: false,
      currContent: '## Static World Card\n' + 'Rule detail. '.repeat(100),
      prevContent: '## Static World Card\n' + 'Rule detail. '.repeat(100),
    },
    {
      slotIdx: 5,
      negOffset: 2,
      role: 'user',
      chars: 9000,
      estimatedTokens: 3200,
      isStatic: false,
      lockedKeepAtTail: false,
      currContent: '<memory>Long term memory v2...</memory>',
      prevContent: '<memory>Long term memory v1...</memory>',
    },
    {
      slotIdx: 6,
      negOffset: 1,
      role: 'user',
      chars: 500,
      estimatedTokens: 150,
      isStatic: true,
      lockedKeepAtTail: false,
      currContent: '[OOC Output Format] Always end with JSON.',
      prevContent: '[OOC Output Format] Always end with JSON.',
    },
  ];

  const payload = buildTailLayoutPayload(slots, { totalMessages: 61, postCount: 7, estimatedPostTokens: 18000 }, DEFAULT_SETTINGS);
  assert.ok(payload.questions.s0_action.criteria.hoist_static_to_prefix);
  assert.equal(payload.questions.s0_action.criteria.freeze_base_and_diff, undefined);
  assert.ok(payload.questions.s1_action.criteria.freeze_base_and_diff);
  assert.equal(payload.questions.s1_action.criteria.hoist_static_to_prefix, undefined);
  assert.ok(utf8ByteLength(JSON.stringify(payload)) <= DEFAULT_SETTINGS.maxStateBytes);

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        model: 'typesafe/jev-1.14',
        answers: {
          s0_action: { type: 'choice', choice: 'hoist_static_to_prefix', confidence: 0.91 },
          s0_role: { type: 'choice', choice: 'system', confidence: 0.88 },
          s0_recency: { type: 'noul', noul: 0.12 },
          s1_action: { type: 'choice', choice: 'freeze_base_and_diff', confidence: 0.89 },
          s1_role: { type: 'choice', choice: 'system', confidence: 0.92 },
          s1_recency: { type: 'noul', noul: 0.25 },
          // High recency sensitivity (0.82 >= 0.70) MUST force safe fallback to keep_at_tail!
          s2_action: { type: 'choice', choice: 'hoist_static_to_prefix', confidence: 0.85 },
          s2_role: { type: 'choice', choice: 'system', confidence: 0.7 },
          s2_recency: { type: 'noul', noul: 0.82 },
        },
        usage: { input_tokens: 900, output_tokens: 30, cost: 0.0000378 },
      });
    },
  });

  const res = await evaluateTailLayoutWithJev({
    candidateSlots: slots,
    contextInfo: { totalMessages: 61, postCount: 7, estimatedPostTokens: 18000 },
    apiKey: 'sk-or-v1-test12345678',
    settings: DEFAULT_SETTINGS,
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.callCount, 1);
  assert.equal(res.decisions[0].action, 'hoist_static_to_prefix');
  assert.equal(res.decisions[0].hoistRole, 'system');
  assert.equal(res.decisions[1].action, 'freeze_base_and_diff');
  assert.equal(res.decisions[1].hoistRole, 'system');
  assert.equal(res.decisions[2].action, 'keep_at_tail');
  assert.equal(res.decisions[2].fallbackReason, 'high_recency_sensitivity');

  // Low confidence (<0.65) also falls back safely to keep_at_tail
  const lowConf = interpretTailLayoutDecision(
    slots[0],
    {
      s0_action: { type: 'choice', choice: 'hoist_static_to_prefix', confidence: 0.5 },
      s0_recency: { type: 'noul', noul: 0.1 },
    },
    0
  );
  assert.equal(lowConf.action, 'keep_at_tail');
  assert.equal(lowConf.fallbackReason, 'low_confidence');
});

test('Call #3 tail refinement omits drop option for memory_summary and hard-rejects memory drops in interpreter', async () => {
  const candidates = [
    {
      entryId: 0,
      hunkId: 'tail_neg2_hunk_0',
      sourceCategory: 'memory_summary',
      positionLabel: 'Post-Slot -2 (User)',
      selectedLevel: 'L2_section',
      selectedText: '<memory>\nOld context...\nNew Episode 5: Hero crossed the bridge.\n</memory>',
      selectedTokens: 450,
      minimalLevel: 'L0_line',
      minimalText: 'New Episode 5: Hero crossed the bridge.',
      minimalTokens: 15,
    },
    {
      entryId: 1,
      hunkId: 'msg_2_hunk_1',
      sourceCategory: 'other_dynamic',
      positionLabel: 'User #3',
      selectedLevel: 'L1_paragraph',
      selectedText: 'Tick counter updated to 42',
      selectedTokens: 120,
      minimalLevel: null,
      minimalText: null,
      minimalTokens: 0,
    },
  ];

  const payload = buildTailRefinementPayload(
    candidates,
    { preliminaryDeltaTokens: 1200, keptPostTokens: 400 },
    DEFAULT_SETTINGS
  );
  // memory_summary MUST NOT expose drop_redundant_noise in criteria!
  assert.equal(payload.questions.r0_refine.criteria.drop_redundant_noise, undefined);
  assert.ok(payload.questions.r0_refine.criteria.tighten_to_minimal);
  assert.ok(payload.questions.r1_refine.criteria.drop_redundant_noise);
  assert.ok(utf8ByteLength(JSON.stringify(payload)) <= DEFAULT_SETTINGS.maxStateBytes);

  // Even if API returns drop_redundant_noise for memory_summary, interpreter MUST hard-reject it!
  const rejectedDrop = interpretTailRefinementDecision(
    candidates[0],
    { r0_refine: { type: 'choice', choice: 'drop_redundant_noise', confidence: 0.99 } },
    0
  );
  assert.equal(rejectedDrop.action, 'keep_selected');
  assert.equal(rejectedDrop.rejectedReason, 'memory_protected_from_drop');

  // Evaluate full Call #3 with valid tighten on memory_summary and drop on non-memory noise
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        model: 'typesafe/jev-1.14',
        answers: {
          r0_refine: { type: 'choice', choice: 'tighten_to_minimal', confidence: 0.88 },
          r1_refine: { type: 'choice', choice: 'drop_redundant_noise', confidence: 0.91 },
        },
        usage: { input_tokens: 400, output_tokens: 20, cost: 0.0000168 },
      });
    },
  });

  const res = await evaluateTailRefinementWithJev({
    candidates,
    tailContext: { preliminaryDeltaTokens: 1200, keptPostTokens: 400 },
    apiKey: 'sk-or-v1-test12345678',
    settings: DEFAULT_SETTINGS,
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.callCount, 1);
  assert.equal(res.decisions[0].action, 'tighten_to_minimal');
  assert.equal(res.decisions[1].action, 'drop_redundant_noise');
});

test('selectTopRefinementCandidates prioritizes heaviest savable tail_neg2 candidates over tiny early hunks', () => {
  const tinyEarly = Array.from({ length: 9 }, (_, i) => ({
    entryId: i,
    hunkId: `msg_${i}_hunk_0`,
    sourceCategory: 'system_directive',
    selectedText: 'tiny line',
    selectedTokens: 15 + i,
    minimalText: null,
    minimalTokens: 0,
  }));
  const heavyMemory = {
    entryId: 9,
    hunkId: 'tail_neg2_hunk_8',
    sourceCategory: 'memory_summary',
    selectedText: 'M'.repeat(4000),
    selectedTokens: 1400,
    minimalText: 'M'.repeat(300),
    minimalTokens: 120,
  };
  const chosen = selectTopRefinementCandidates([...tinyEarly, heavyMemory], 8);
  assert.equal(chosen.length, 8);
  assert.equal(chosen[0].hunkId, 'tail_neg2_hunk_8');
});

test('interpretHunkDecision clamps oversized L4_message on frozen rolling tail slots to L2_section/L1_paragraph', () => {
  const hunk = {
    id: 'tail_neg2_hunk_8',
    isFrozenTailSlot: true,
    prefixShare: 0.04,
    candidates: [
      { level: 'L1_paragraph', text: 'Episode 12: New secret uncovered. '.repeat(6) },
      { level: 'L2_section', text: '## Recent Episodes\n' + 'Episode 12: New secret uncovered. '.repeat(8) },
      { level: 'L4_message', text: '## Full Long Term Memory\n' + 'Old episode archive. '.repeat(120) },
    ],
    hints: {},
  };

  // Explicit L4_message choice on huge rolling memory should clamp to L2_section
  const decExplicit = interpretHunkDecision(
    hunk,
    {
      h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 },
      h0_boundary: { type: 'choice', choice: 'L4_message', confidence: 0.85 },
      h0_source: { type: 'choice', choice: 'memory_summary', confidence: 0.95 },
    },
    0,
    DEFAULT_SETTINGS
  );
  assert.equal(decExplicit.boundaryLevel, 'L2_section');

  // Low boundary confidence on L2_section must not auto-promote into L4_message on frozen tail slot
  const decLowConf = interpretHunkDecision(
    hunk,
    {
      h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 },
      h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.3 },
      h0_source: { type: 'choice', choice: 'memory_summary', confidence: 0.95 },
    },
    0,
    DEFAULT_SETTINGS
  );
  assert.equal(decLowConf.boundaryLevel, 'L2_section');

  // Even when a frozen tail hunk only has [L0_line, L4_message], L4_message MUST clamp to L0_line!
  const l0OnlyHunk = {
    id: 'tail_neg3_hunk_23',
    isFrozenTailSlot: true,
    prefixShare: 0.05,
    candidates: [
      { level: 'L0_line', text: 'Updated memory line 23: Arrived at the tower.' },
      { level: 'L4_message', text: 'Huge 7.5k token memory archive.\n'.repeat(120) },
    ],
    hints: {},
  };
  const decClampL0 = interpretHunkDecision(
    l0OnlyHunk,
    {
      h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.8 },
      h0_boundary: { type: 'choice', choice: 'L4_message', confidence: 0.9 },
      h0_source: { type: 'choice', choice: 'memory_summary', confidence: 0.95 },
    },
    0,
    DEFAULT_SETTINGS
  );
  assert.equal(decClampL0.boundaryLevel, 'L0_line');
});

test('v0.3.6: interpretTailLayoutDecision hoists large (>=1000 tok) low-recency deadzone-threatening tail slots at conf >= 0.55 while keeping small or high-recency slots at tail', () => {
  const bigTailSlot = {
    slotIdx: 6,
    negOffset: 1,
    role: 'system',
    estimatedTokens: 1947,
    isStatic: false,
    lockedKeepAtTail: false,
  };
  const promoted = interpretTailLayoutDecision(
    bigTailSlot,
    {
      s0_action: { type: 'choice', choice: 'freeze_base_and_diff', confidence: 0.64 },
      s0_role: { type: 'choice', choice: 'system', confidence: 0.85 },
      s0_recency: { type: 'noul', noul: 0.5 },
    },
    0
  );
  assert.equal(promoted.action, 'freeze_base_and_diff');
  assert.equal(promoted.hoistRole, 'system');

  // Same 0.64 confidence on a small (<1000 tok) slot MUST stay safely at tail (< 0.65)!
  const smallSlot = { ...bigTailSlot, estimatedTokens: 450 };
  const keptSmall = interpretTailLayoutDecision(
    smallSlot,
    {
      s0_action: { type: 'choice', choice: 'freeze_base_and_diff', confidence: 0.64 },
      s0_role: { type: 'choice', choice: 'system', confidence: 0.85 },
      s0_recency: { type: 'noul', noul: 0.3 },
    },
    0
  );
  assert.equal(keptSmall.action, 'keep_at_tail');

  // Large slot with elevated recency risk (> 0.55) at moderate confidence (0.60) MUST stay at tail!
  const keptHighRecency = interpretTailLayoutDecision(
    bigTailSlot,
    {
      s0_action: { type: 'choice', choice: 'freeze_base_and_diff', confidence: 0.6 },
      s0_role: { type: 'choice', choice: 'system', confidence: 0.85 },
      s0_recency: { type: 'noul', noul: 0.62 },
    },
    0
  );
  assert.equal(keptHighRecency.action, 'keep_at_tail');
});

test('v0.3.11: TypeSafe Direct API calls /v1/systemone with Bearer auth, jev-latest normalization, cost estimation, and 422/529 handling', async () => {
  const tsSettings = { ...DEFAULT_SETTINGS, apiProvider: 'typesafe', pinnedModel: '' };
  assert.equal(resolveModelSlug(tsSettings), DEFAULT_TYPESAFE_MODEL);
  assert.equal(resolveModelSlug({ ...tsSettings, pinnedModel: '~typesafe/jev-latest' }), 'jev-latest');
  assert.equal(resolveModelSlug({ ...tsSettings, pinnedModel: 'typesafe/jev-1.14.0' }), 'jev-1.14.0');
  assert.equal(resolveModelSlug({ ...tsSettings, pinnedModel: 'jev-preview' }), 'jev-preview');

  const seenCalls = [];
  const mockFetch = async (url, opts) => {
    seenCalls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'jev-1.14.0',
          answers: {
            ready: { type: 'noul', noul: 0.99 },
          },
          usage: { input_tokens: 1000, output_tokens: 14 },
        });
      },
    };
  };

  const res = await testJevConnection({
    apiKey: 'sk-ts-direct-secret-9876543210',
    settings: tsSettings,
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.apiProvider, 'typesafe');
  assert.equal(res.resolvedModel, 'jev-1.14.0');
  assert.equal(res.provider, 'TypeSafe Direct');
  assert.equal(res.usage.inputTokens, 1000);
  assert.equal(res.usage.outputTokens, 14);
  assert.equal(res.usage.costEstimated, true);
  assert.ok(Math.abs(res.usage.costUsd - 0.000042) < 1e-12);

  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].url, TYPESAFE_SYSTEMONE_URL);
  assert.equal(seenCalls[0].headers.Authorization, 'Bearer sk-ts-direct-secret-9876543210');
  assert.equal(seenCalls[0].headers['HTTP-Referer'], undefined, 'TypeSafe Direct API must not send OpenRouter headers');
  assert.equal(seenCalls[0].headers['X-Title'], undefined);
  assert.equal(seenCalls[0].body.model, 'jev-latest');

  // Verify 422 validation error (detail array) and 529 overloaded status handling
  const res422 = await callJevDecisions({
    apiKey: 'sk-ts-direct-secret-9876543210',
    provider: 'typesafe',
    model: 'jev-latest',
    state: 'bad',
    questions: {},
    fetchFn: async () => ({
      ok: false,
      status: 422,
      async text() {
        return JSON.stringify({ detail: [{ msg: 'questions must not be empty' }] });
      },
    }),
  });
  assert.equal(res422.ok, false);
  assert.equal(res422.reason, 'validation_error');
  assert.ok(res422.error.includes('questions must not be empty'));

  const res529 = await callJevDecisions({
    apiKey: 'sk-ts-direct-secret-9876543210',
    provider: 'typesafe',
    model: 'jev-latest',
    state: 'ping',
    questions: { q: { type: 'noul', instructions: 'ok?' } },
    fetchFn: async () => ({
      ok: false,
      status: 529,
      async text() {
        return JSON.stringify({ message: 'Service temporarily overloaded' });
      },
    }),
  });
  assert.equal(res529.ok, false);
  assert.equal(res529.reason, 'overloaded');

  // Verify TypeSafe API key redaction in strings and objects
  const redactedStr = redactString('Auth failed for sk-live-abcdef1234567890 and ts_live_9876543210abcdef');
  assert.equal(redactedStr.includes('abcdef1234567890'), false);
  assert.equal(redactedStr.includes('9876543210abcdef'), false);
  const redactedObj = redactObject({ typesafe_api_key: 'sk-live-secret99999999999', ok: true });
  assert.equal(redactedObj.typesafe_api_key, '[REDACTED]');
  assert.equal(redactedObj.ok, true);
});

test('v0.3.12: Custom System One provider supports Ollama Clef keyless local mode, Ollama Cloud Bearer auth, URL normalization, cost=0 default, and 12-hunk batch cap', async () => {
  // Smart URL normalization (bare origin & /v1 auto-append /v1/systemone; custom paths preserved verbatim)
  assert.equal(normalizeCustomApiUrl('http://localhost:11434'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeCustomApiUrl('http://localhost:11434/'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeCustomApiUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeCustomApiUrl('https://ollama.com'), 'https://ollama.com/v1/systemone');
  assert.equal(normalizeCustomApiUrl('https://ollama.com/v1/systemone/'), 'https://ollama.com/v1/systemone');
  assert.equal(
    normalizeCustomApiUrl('https://gateway.example.com/api/custom/decide'),
    'https://gateway.example.com/api/custom/decide'
  );
  assert.equal(normalizeCustomApiUrl('javascript:alert(1)'), '');
  assert.equal(normalizeCustomApiUrl('localhost:11434'), '');
  assert.equal(normalizeCustomApiUrl(''), '');

  const localOllamaSettings = {
    ...DEFAULT_SETTINGS,
    apiProvider: 'custom',
    customApiUrl: 'http://localhost:11434',
    customModel: 'clef-flash',
  };
  assert.equal(resolveApiEndpoint(localOllamaSettings), 'http://localhost:11434/v1/systemone');
  assert.equal(resolveModelSlug(localOllamaSettings), 'clef-flash');
  assert.equal(hasUsableProviderConfig(localOllamaSettings, ''), true, 'Local custom endpoint needs no API key');
  assert.equal(hasUsableProviderConfig({ ...localOllamaSettings, customModel: '' }, ''), false);
  assert.equal(hasUsableProviderConfig({ ...localOllamaSettings, customApiUrl: '' }, ''), false);
  assert.equal(hasUsableProviderConfig(DEFAULT_SETTINGS, ''), false);

  // 12-hunk batch cap (12 * 5 = 60 <= 64 Ollama Cloud question limit)
  const manyHunks = Array.from({ length: 15 }, (_, i) => ({ id: `h_${i}` }));
  const customSingleBatch = chunkHunksForJev(manyHunks, localOllamaSettings, 1);
  assert.equal(customSingleBatch.length, 1);
  assert.equal(customSingleBatch[0].length, 12, 'Custom provider must cap single widened batch at 12 hunks (<= 60 questions)');

  const customTwoBatches = chunkHunksForJev(Array.from({ length: 20 }, (_, i) => ({ id: `h_${i}` })), localOllamaSettings, 2);
  assert.equal(customTwoBatches.length, 2);
  assert.equal(customTwoBatches[0].length, 10);
  assert.equal(customTwoBatches[1].length, 10);

  // Local Ollama keyless connectivity test: no Authorization header, costUsd = 0, costEstimated = false
  const seenCalls = [];
  const mockFetch = async (url, opts) => {
    seenCalls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: JSON.parse(opts.body).model,
          answers: { ready: { type: 'noul', noul: 0.97 } },
          usage: { input_tokens: 240, output_tokens: 11 },
        });
      },
    };
  };

  const localRes = await testJevConnection({
    apiKey: '',
    settings: localOllamaSettings,
    fetchFn: mockFetch,
  });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.apiProvider, 'custom');
  assert.equal(localRes.resolvedModel, 'clef-flash');
  assert.equal(localRes.provider, 'Custom');
  assert.equal(localRes.usage.costUsd, 0);
  assert.equal(localRes.usage.costEstimated, false);
  assert.equal(seenCalls[0].url, 'http://localhost:11434/v1/systemone');
  assert.equal(seenCalls[0].headers.Authorization, undefined, 'Keyless custom endpoint must omit Authorization');
  assert.equal(seenCalls[0].headers['HTTP-Referer'], undefined);
  assert.equal(seenCalls[0].body.model, 'clef-flash');

  // Ollama Cloud call with optional Bearer key & explicit usage.cost support
  const cloudRes = await callJevDecisions({
    apiKey: 'ollama-cloud-token-999999',
    provider: 'custom',
    endpointUrl: 'https://ollama.com',
    model: 'clef',
    state: { check: true },
    questions: { q: { type: 'noul', instructions: 'ok?' } },
    fetchFn: async (url, opts) => {
      seenCalls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'clef',
            answers: { q: { type: 'noul', noul: 0.9 } },
            usage: { input_tokens: 500, output_tokens: 12, cost: 0.00012 },
          });
        },
      };
    },
  });
  assert.equal(cloudRes.ok, true);
  assert.equal(cloudRes.usage.costUsd, 0.00012);
  assert.equal(cloudRes.usage.costEstimated, false);
  assert.equal(seenCalls[1].url, 'https://ollama.com/v1/systemone');
  assert.equal(seenCalls[1].headers.Authorization, 'Bearer ollama-cloud-token-999999');

  // Missing endpoint / missing model validation errors
  const missingEndpoint = await callJevDecisions({
    apiKey: '',
    provider: 'custom',
    endpointUrl: 'invalid-url',
    model: 'clef',
    state: {},
    questions: {},
    fetchFn: mockFetch,
  });
  assert.equal(missingEndpoint.ok, false);
  assert.equal(missingEndpoint.reason, 'missing_endpoint');

  const missingModel = await callJevDecisions({
    apiKey: '',
    provider: 'custom',
    endpointUrl: 'http://localhost:11434',
    model: '',
    state: {},
    questions: {},
    fetchFn: mockFetch,
  });
  assert.equal(missingModel.ok, false);
  assert.equal(missingModel.reason, 'missing_model');

  // Redaction of custom_api_key, ollama_api_key, and URL credentials
  const redactedObj = redactObject({
    custom_api_key: 'my-secret-custom-key',
    ollama_api_key: 'my-secret-ollama-key',
    endpoint: 'https://admin:superpass@ollama.internal/v1/systemone?token=abc',
  });
  assert.equal(redactedObj.custom_api_key, '[REDACTED]');
  assert.equal(redactedObj.ollama_api_key, '[REDACTED]');
  assert.equal(redactedObj.endpoint.includes('superpass'), false);
  assert.equal(redactedObj.endpoint.includes('token=abc'), false);
});

test('v0.6.5-B1 tail questions and allowed update modes depend on slot type', () => {
  const slots = [
    { role: 'system', isStatic: false, singleTurnBaseline: true },
    { role: 'assistant', isStatic: false, reviewAssistant: true },
    { role: 'user', isStatic: false },
    { role: 'user', isStatic: true },
  ];
  const { questions } = buildTailLayoutPayload(slots);
  assert.equal(questions.s0_role, undefined);
  assert.equal(questions.s1_role, undefined);
  assert.equal(questions.s2_role.type, 'choice');
  assert.equal(questions.s3_role.type, 'choice');
  assert.equal(questions.s3_update_mode, undefined);

  const modes = ['append_only', 'replace_state', 'retrieval_set', 'static_reference'];
  for (const i of [0, 1, 2]) {
    const q = questions[`s${i}_update_mode`];
    assert.equal(q.type, 'choice');
    assert.deepEqual(Object.keys(q.criteria), modes);
  }

  const modeFor = (slot, choice) =>
    interpretTailLayoutDecision(slot, { s0_update_mode: { choice } }, 0).updateMode;
  for (const mode of modes) assert.equal(modeFor(slots[0], mode), mode);
  assert.equal(modeFor(slots[0], 'unknown'), null);
  assert.equal(modeFor(slots[0], 'constructor'), null);
  assert.equal(modeFor(slots[3], 'static_reference'), null);
  assert.equal(modeFor({ ...slots[0], lockedKeepAtTail: true }, 'replace_state'), null);
});

test('v0.6.5-B1 baseline budget override checks emitted roles and accepts missing update modes', async () => {
  const candidateSlots = ['system', 'assistant', 'user'].map((role, i) => ({
    role,
    slotIdx: i,
    negOffset: 3 - i,
    estimatedTokens: 700,
    isStatic: false,
    singleTurnBaseline: true,
    reviewAssistant: role === 'assistant',
  }));
  const keep = { choice: 'keep_at_tail', confidence: 0.6 };
  const answers = {
    s0_action: keep, s0_recency: { noul: 0.2 },
    s1_action: keep, s1_recency: { noul: 0.2 },
    s2_action: keep, s2_recency: { noul: 0.2 },
    s2_role: { choice: 'keep_role', confidence: 0.9 },
  };
  const run = async (changes = {}) => {
    const res = await evaluateTailLayoutWithJev({
      candidateSlots,
      contextInfo: { singleTurnBaseline: true, postCount: 3, estimatedPostTokens: 2100, postBudgetTokens: 1500 },
      settings: DEFAULT_SETTINGS,
      apiKey: 'test',
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ answers: { ...answers, ...changes } }) }),
    });
    assert.equal(res.ok, true);
    return res.decisions[0];
  };

  const system = await run();
  assert.equal(system.budgetEligible, true);
  assert.equal(system.hoistRole, 'system');
  assert.equal(system.action, 'freeze_base_and_diff');
  assert.equal(system.fallbackReason, 'tail_budget_override');
  assert.equal(system.updateMode, null);
  assert.equal((await run({ s0_update_mode: { choice: 'replace_state' } })).updateMode, 'replace_state');

  for (const changes of [
    { s1_action: undefined },
    { s1_action: { choice: 'keep_at_tail' } },
    { s1_recency: undefined },
    { s2_role: undefined },
    { s2_role: { choice: 'keep_role' } },
    { s2_role: { choice: 'invalid', confidence: 0.9 } },
  ]) {
    assert.equal((await run(changes)).action, 'keep_at_tail');
  }
});

test('v0.6.5-B2 hunk priority uses source and contradiction unless a legacy score is finite', () => {
  const score = (choice, noul = 0, priority) =>
    interpretHunkDecision(
      { id: 'h0' },
      { h0_source: { choice }, h0_contradiction: { noul }, h0_priority: priority },
      0,
      DEFAULT_SETTINGS
    ).priorityScore;

  assert.equal(score('status_tracker'), 2);
  assert.equal(score('system_directive'), 2);
  assert.equal(score('memory_summary', DEFAULT_SETTINGS.contradictionWarningThreshold), 2);
  assert.equal(score('lorebook', 0.1), 1);
  assert.equal(score('status_tracker', 0, { score: '0.5' }), 0.5);
  assert.equal(score('lorebook', 0, { score: 0 }), 0);
  assert.equal(score('system_directive', 0, { score: 'invalid' }), 2);
});

test('v0.6.14: bound UTF-8 payloads and keep trimmed decisions aligned', async () => {
  const text = '항구에 도착한 일행은 배를 탔다. '.repeat(50);
  const hunks = Array.from({ length: 16 }, (_, i) => ({
    id: 'change' + i, role: 'system', messageIndex: i, changeKind: 'modified',
    beforeText: text, afterText: text + i, candidates: [{ level: 'L0_line', text }],
  }));
  const payload = buildDecisionBatchPayload(hunks, DEFAULT_SETTINGS);
  assert.ok(utf8ByteLength(JSON.stringify(payload)) <= DEFAULT_SETTINGS.maxStateBytes);
  const settings = { ...DEFAULT_SETTINGS, maxStateBytes: 4000 };
  const sent = [];
  const sizes = [];
  const run = (status) => evaluateHunksWithJev({
    hunks, apiKey: 'test', settings, maxBatches: 2,
    fetchFn: async (_, { body }) => {
      sizes.push(utf8ByteLength(body));
      const { state, questions } = JSON.parse(body);
      assert.ok(state.hunks.length > 0 && state.hunks.length < 8);
      assert.equal(Object.keys(questions).length, 3 * state.hunks.length);
      sent.push(...state.hunks.map((h) => h.id));
      return { ok: status === 200, status, json: async () => ({ answers: {} }) };
    },
  });
  const ok = await run(200);
  assert.equal(ok.callCount, 2);
  assert.deepEqual(sent, hunks.slice(0, sent.length).map((h) => h.id));
  assert.deepEqual(ok.decisions.map((d) => d.hunkId), sent);
  assert.equal(ok.batchBytes, Math.max(...sizes));
  const failed = await run(413);
  assert.equal(failed.httpStatus, 413);
  assert.equal(failed.batchBytes, sizes[2]);
  assert.ok(sizes.every((n) => n <= settings.maxStateBytes));
});

test('v0.6.5-B2 batches of 8 to 12 hunks fit 24000 bytes with useful previews', () => {
  const settings = { ...DEFAULT_SETTINGS, maxStateBytes: 24000 };
  const hunks = Array.from({ length: 12 }, (_, i) => {
    const beforeText = 'The party reached the harbor. '.repeat(30);
    const afterText = beforeText + 'They boarded the ferry.';
    const section = `<memory>\n${afterText}\n</memory>`;
    return {
      id: `msg_${i}_hunk_0`,
      messageIndex: i,
      role: 'system',
      changeKind: 'modified',
      beforeText,
      afterText,
      contextBefore: '<memory>',
      contextAfter: '</memory>',
      candidates: [
        { level: 'L0_line', text: afterText, description: 'Changed line(s) only' },
        { level: 'L2_section', text: section, description: 'Enclosing structural section (memory)' },
      ],
    };
  });

  for (let n = 8; n <= 12; n++) {
    const payload = buildDecisionBatchPayload(hunks.slice(0, n), settings);
    const { questions, state } = payload;
    assert.equal(state.hunks.length, n);
    assert.ok(utf8ByteLength(JSON.stringify(questions)) <= 900 * n);
    assert.ok(utf8ByteLength(JSON.stringify(payload)) < settings.maxStateBytes);
    for (const [i, h] of state.hunks.entries()) {
      assert.equal(questions[`h${i}_priority`], undefined);
      for (const key of ['action', 'boundary', 'source', 'contradiction']) {
        assert.ok(questions[`h${i}_${key}`]);
      }
      assert.ok(h.before.length >= 200 && h.after.length >= 200);
      assert.ok(h.candidates.L2_section.preview.length >= 160);
      assert.ok(h.after.endsWith('They boarded the ferry.'));
    }
  }
});

test('v0.7.3-P1: buildDecisionBatchPayload sanitizes/preserves surrogate pairs and skips single-option boundary questions', () => {
  const loneHigh = 'prefix-' + '\uD83D' + '-mid';
  const emojiPad = 'x'.repeat(440) + '🔥'.repeat(20) + 'y'.repeat(440) + '🗡️';
  const hunks = [
    {
      id: 'h_emoji',
      changeKind: 'modified',
      messageIndex: 0,
      role: 'system',
      beforeText: loneHigh + emojiPad,
      afterText: emojiPad + '\uDC00',
      prefixShare: 0.05,
      candidates: [
        { level: 'L2_section', text: emojiPad },
        { level: 'L2_section', text: emojiPad + ' dup' },
      ],
      hints: {},
    },
  ];
  const payload = buildDecisionBatchPayload(hunks, DEFAULT_SETTINGS);
  assert.equal(payload.questions.h0_boundary, undefined, 'duplicate levels yielding 1 choice must omit _boundary');
  const serialized = JSON.stringify(payload);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(serialized), false);
});

test('v0.7.4-P1 (from v0.7.3-P1): evaluateHunksWithJev caps batches at 12 and splits HTTP 400 batch once preserving order, usage, callCount, and splitRetried', async () => {
  const hunks = Array.from({ length: 16 }, (_, i) => ({
    id: `h_${i}`,
    changeKind: 'modified',
    messageIndex: i,
    role: 'system',
    beforeText: `before ${i}`,
    afterText: `after ${i}`,
    prefixShare: 0.01,
    candidates: [{ level: 'L0_line', text: `after ${i}` }],
    hints: {},
  }));
  const seenSizes = [];
  const res = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxHunksPerBatch: 10 },
    maxBatches: 1,
    fetchFn: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const n = body.state.hunks.length;
      seenSizes.push(n);
      if (n === 12) {
        return new Response(JSON.stringify({ error: { message: 'Too many questions in request' } }), { status: 400 });
      }
      const answers = {};
      for (let i = 0; i < n; i++) {
        answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 };
        answers[`h${i}_source`] = { type: 'choice', choice: i % 2 === 0 ? 'lorebook' : 'status_tracker', confidence: 0.9 };
        answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.1 };
      }
      return Response.json({
        model: 'typesafe/jev-1.16-test',
        answers,
        usage: { input_tokens: 100 * n, output_tokens: 0, cost: 0.001 * n },
      });
    },
  });

  assert.deepEqual(seenSizes, [12, 6, 6]);
  assert.equal(res.ok, true);
  assert.equal(res.callCount, 3);
  assert.equal(res.splitRetried, 1);
  assert.equal(res.decisions.length, 12);
  assert.deepEqual(
    res.decisions.map((d) => d.hunkId),
    hunks.slice(0, 12).map((h) => h.id)
  );
  assert.equal(res.usage.inputTokens, 1200);
  assert.ok(Math.abs(res.usage.costUsd - 0.012) < 1e-9);
});

test('v0.7.4-P1 (from v0.7.3-P1): split retry still failing returns zero-PII batchHunks, batchQuestions, errorCode, splitRetried and partial usage', async () => {
  const hunks = Array.from({ length: 16 }, (_, i) => ({
    id: `h_${i}`,
    changeKind: 'modified',
    messageIndex: i,
    role: 'system',
    beforeText: `before ${i}`,
    afterText: `after ${i}`,
    prefixShare: 0.01,
    candidates: [{ level: 'L0_line', text: `after ${i}` }],
    hints: {},
  }));
  let call = 0;
  const res = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxHunksPerBatch: 10 },
    maxBatches: 1,
    fetchFn: async () => {
      call += 1;
      if (call === 2) {
        return Response.json({
          model: 'typesafe/jev-1.16-test',
          answers: {},
          usage: { input_tokens: 777, output_tokens: 0, cost: 0.000777 },
        });
      }
      return new Response(
        JSON.stringify({ error: { message: 'Too many questions: secret-prompt-echo' } }),
        { status: 400 }
      );
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.callCount, 3);
  assert.equal(res.splitRetried, 1);
  assert.equal(res.httpStatus, 400);
  assert.equal(res.batchHunks, 6);
  assert.equal(res.batchQuestions, 18);
  assert.equal(res.errorCode, 'too_many_questions');
  assert.deepEqual(res.usage, { inputTokens: 777, outputTokens: 0, costUsd: 0.000777 });
  assert.ok(res.batchBytes > 0);
});

test('v0.7.4-P1: chunkHunksForJev caps OpenRouter and TypeSafe batches at 12 hunks (<= 48 questions)', () => {
  const makeHunks = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: `h_${i}`,
      changeKind: 'modified',
      messageIndex: i,
      role: 'system',
      beforeText: `before ${i}`,
      afterText: `after ${i}`,
      candidates: [
        { level: 'L0_line', text: `after ${i}` },
        { level: 'L2_section', text: `<s${i}>after ${i}</s${i}>` },
      ],
    }));

  for (const provider of ['openrouter', 'typesafe']) {
    const settings = { ...DEFAULT_SETTINGS, apiProvider: provider, maxHunksPerBatch: 16 };
    for (const total of [16, 69, 91]) {
      const batches = chunkHunksForJev(makeHunks(total), settings, 3);
      assert.ok(batches.length <= 3);
      for (const batch of batches) {
        assert.ok(batch.length <= 12, `${provider} total=${total} exceeded 12: ${batch.length}`);
        const payload = buildDecisionBatchPayload(batch, settings);
        assert.ok(
          Object.keys(payload.questions).length <= 48,
          `${provider} total=${total} exceeded 48 questions`
        );
      }
    }
  }
});

test('v0.7.4-P1: split-retry enforces physical maxCalls ceiling across cap=1, cap=3, and partial budget', async () => {
  const makeHunks = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: `h_${i}`,
      changeKind: 'modified',
      messageIndex: i,
      role: 'system',
      beforeText: `before ${i}`,
      afterText: `after ${i}`,
      candidates: [{ level: 'L0_line', text: `after ${i}` }],
    }));
  const always400 = async () =>
    new Response(JSON.stringify({ error: { message: 'Too many questions' } }), { status: 400 });

  // cap=1, 7 hunks -> strictly 1 call, no split retry
  const rCap1 = await evaluateHunksWithJev({
    hunks: makeHunks(7),
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, maxHunksPerBatch: 8 },
    maxBatches: 1,
    maxCalls: 1,
    fetchFn: always400,
  });
  assert.equal(rCap1.ok, false);
  assert.equal(rCap1.callCount, 1);
  assert.equal(rCap1.splitRetried, undefined);

  // M2: omitting both maxBatches and maxCalls still obeys settings.maxJevCallsPerTurn === 1
  const rDefaultBudget = await evaluateHunksWithJev({
    hunks: makeHunks(7),
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, maxHunksPerBatch: 8 },
    fetchFn: always400,
  });
  assert.equal(rDefaultBudget.ok, false);
  assert.equal(rDefaultBudget.callCount, 1);
  assert.equal(rDefaultBudget.splitRetried, undefined);

  // cap=3, 69 hunks -> 3x12 initial batches, strictly 3 calls, no split retry
  const seen69 = [];
  const rCap3 = await evaluateHunksWithJev({
    hunks: makeHunks(69),
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 3, maxHunksPerBatch: 12 },
    maxBatches: 3,
    maxCalls: 3,
    fetchFn: async (_url, opts) => {
      seen69.push(JSON.parse(opts.body).state.hunks.length);
      return always400();
    },
  });
  assert.deepEqual(seen69, [12, 12, 12]);
  assert.equal(rCap3.ok, false);
  assert.equal(rCap3.callCount, 3);
  assert.equal(rCap3.splitRetried, undefined);

  // maxCalls=5, maxBatches=2 -> only first failed batch splits (2 initial + 2 halves = 4 <= 5)
  const seenPartial = [];
  const rPartial = await evaluateHunksWithJev({
    hunks: makeHunks(24),
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 5, maxHunksPerBatch: 12 },
    maxBatches: 2,
    maxCalls: 5,
    fetchFn: async (_url, opts) => {
      seenPartial.push(JSON.parse(opts.body).state.hunks.length);
      return always400();
    },
  });
  assert.deepEqual(seenPartial, [12, 12, 6, 6]);
  assert.equal(rPartial.ok, false);
  assert.equal(rPartial.callCount, 4);
  assert.equal(rPartial.splitRetried, 1);
});

test('v0.7.4-P1: evaluateHunksWithJev reports two-wave wall-clock latency instead of single-group max', async () => {
  const hunks = Array.from({ length: 24 }, (_, i) => ({
    id: `h_${i}`,
    changeKind: 'modified',
    messageIndex: i,
    role: 'system',
    beforeText: `before ${i}`,
    afterText: `after ${i}`,
    candidates: [{ level: 'L0_line', text: `after ${i}` }],
  }));
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  let initialIdx = 0;
  const res = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 4, maxHunksPerBatch: 12 },
    maxBatches: 2,
    maxCalls: 4,
    fetchFn: async (_url, opts) => {
      const n = JSON.parse(opts.body).state.hunks.length;
      if (n === 12) {
        const myIdx = initialIdx++;
        if (myIdx === 0) {
          await delay(10);
          return new Response(JSON.stringify({ error: { message: 'Too many questions' } }), { status: 400 });
        }
        await delay(90);
        return Response.json({ model: 'jev-test', answers: {}, usage: { input_tokens: 100, output_tokens: 0, cost: 0.001 } });
      }
      await delay(60);
      return Response.json({ model: 'jev-test', answers: {}, usage: { input_tokens: 50, output_tokens: 0, cost: 0.0005 } });
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.callCount, 4);
  assert.equal(res.splitRetried, 1);
  // Group 0 sum would be ~70ms and group 1 would be ~90ms; true two-wave wall time is ~150ms.
  assert.ok(res.latencyMs >= 120, `expected wall-clock latency >= 120ms, got ${res.latencyMs}ms`);
});

test('v0.7.5-P2b: evaluateHunksWithJev preserves exact batchQuestions on timeout, network_error, and invalid_response', async () => {
  const hunks = [
    {
      id: 'h_0',
      changeKind: 'modified',
      messageIndex: 0,
      role: 'system',
      beforeText: 'HP: 100',
      afterText: 'HP: 80',
      candidates: [{ level: 'L0_line', text: 'HP: 80' }],
    },
  ];
  const expectedQuestions = Object.keys(
    buildDecisionBatchPayload(hunks, DEFAULT_SETTINGS).questions
  ).length;
  assert.ok(expectedQuestions > 0);

  const timeoutRes = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, maxHunksPerBatch: 12 },
    fetchFn: async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, 'timeout');
  assert.equal(timeoutRes.batchQuestions, expectedQuestions);

  const netRes = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, maxHunksPerBatch: 12 },
    fetchFn: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(netRes.ok, false);
  assert.equal(netRes.reason, 'network_error');
  assert.equal(netRes.batchQuestions, expectedQuestions);

  const invalidRes = await evaluateHunksWithJev({
    hunks,
    apiKey: 'sk-or-v1-test12345678',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, maxHunksPerBatch: 12 },
    fetchFn: async () => new Response(JSON.stringify({ model: 'jev-test' }), { status: 200 }),
  });
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.reason, 'invalid_response');
  assert.equal(invalidRes.batchQuestions, expectedQuestions);
});

test('v0.7.6-P2-3: evaluateTailLayoutWithJev and evaluateTailRefinementWithJev forward exact batchQuestions on failure', async () => {
  const candidateSlots = [
    {
      negOffset: 2,
      slotIdx: 0,
      role: 'system',
      isStatic: false,
      estimatedTokens: 800,
      currContent: 'Long memory summary block. '.repeat(30),
    },
    {
      negOffset: 3,
      slotIdx: 1,
      role: 'user',
      isStatic: true,
      estimatedTokens: 600,
      currContent: 'Dynamic instruction block. '.repeat(25),
    },
  ];
  const contextInfo = { totalMessages: 20, postCount: 4, estimatedPostTokens: 2000, postBudgetTokens: 1200 };
  const expectedLayoutQuestions = Object.keys(
    buildTailLayoutPayload(candidateSlots, contextInfo, DEFAULT_SETTINGS).questions
  ).length;
  assert.ok(expectedLayoutQuestions > 0);

  const layoutFail = await evaluateTailLayoutWithJev({
    candidateSlots,
    contextInfo,
    apiKey: 'sk-or-v1-test12345678',
    settings: DEFAULT_SETTINGS,
    fetchFn: async () => {
      throw new TypeError('network down');
    },
  });
  assert.equal(layoutFail.ok, false);
  assert.equal(layoutFail.reason, 'network_error');
  assert.equal(layoutFail.batchQuestions, expectedLayoutQuestions);

  const candidates = [
    {
      hunkId: 'cand_0',
      sourceCategory: 'lorebook_entry',
      positionLabel: 'System #4',
      selectedLevel: 'L2_section',
      selectedTokens: 350,
      selectedText: 'Refinement candidate block. '.repeat(20),
      minimalLevel: 'L0_line',
      minimalTokens: 80,
      minimalText: 'Refinement candidate block.',
    },
  ];
  const tailContext = { preliminaryDeltaTokens: 1500, keptPostTokens: 600 };
  const expectedRefQuestions = Object.keys(
    buildTailRefinementPayload(candidates, tailContext, DEFAULT_SETTINGS).questions
  ).length;
  assert.ok(expectedRefQuestions > 0);

  const refFail = await evaluateTailRefinementWithJev({
    candidates,
    tailContext,
    apiKey: 'sk-or-v1-test12345678',
    settings: DEFAULT_SETTINGS,
    fetchFn: async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });
  assert.equal(refFail.ok, false);
  assert.equal(refFail.reason, 'timeout');
  assert.equal(refFail.batchQuestions, expectedRefQuestions);
});

test('v0.7.25-B2: all Jev client entry points default to 10000ms and testJevConnection clamps cleanly', async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  const recordedTimeouts = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    recordedTimeouts.push(ms);
    const tId = realSetTimeout(fn, 60_000, ...args);
    tId?.unref?.();
    return tId;
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });

  const okFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({ answers: { ready: { type: 'noul', noul: 'true' } }, usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    text: async () => JSON.stringify({ answers: { ready: { type: 'noul', noul: 'true' } }, usage: { prompt_tokens: 1, completion_tokens: 1 } }),
  });

  // 1) callJevDecisions default timeoutMs = 10000
  recordedTimeouts.length = 0;
  await callJevDecisions({
    apiKey: 'sk-or-v1-test',
    provider: 'openrouter',
    model: DEFAULT_JEV_MODEL,
    state: { s: 'ok' },
    questions: { ready: { type: 'noul', instructions: 'ok?', criteria: { true: 'y', false: 'n' } } },
    fetchFn: okFetch,
  });
  assert.deepEqual(recordedTimeouts, [10000]);

  // 2) evaluateHunksWithJev default timeoutMs = 10000
  recordedTimeouts.length = 0;
  await evaluateHunksWithJev({
    apiKey: 'sk-or-v1-test',
    settings: { apiProvider: 'openrouter' },
    hunks: [
      {
        id: 'h0',
        changeKind: 'modified',
        messageIndex: 0,
        role: 'system',
        beforeText: 'HP: 100',
        afterText: 'HP: 90',
        contextBefore: '',
        contextAfter: '',
        prefixShare: 0.1,
        candidates: [{ level: 'L0_line', text: 'HP: 90', description: 'line' }],
      },
    ],
    fetchFn: okFetch,
  });
  assert.deepEqual(recordedTimeouts, [10000]);

  // 3) evaluateTailLayoutWithJev default timeoutMs = 10000
  recordedTimeouts.length = 0;
  await evaluateTailLayoutWithJev({
    apiKey: 'sk-or-v1-test',
    settings: { apiProvider: 'openrouter' },
    candidateSlots: [
      {
        negOffset: 1,
        slotIdx: 0,
        role: 'system',
        isStatic: true,
        estimatedTokens: 1200,
        preview: 'Status block',
      },
    ],
    contextInfo: { totalMessages: 10, preChatCount: 2 },
    fetchFn: okFetch,
  });
  assert.deepEqual(recordedTimeouts, [10000]);

  // 4) evaluateTailRefinementWithJev default timeoutMs = 10000
  recordedTimeouts.length = 0;
  await evaluateTailRefinementWithJev({
    apiKey: 'sk-or-v1-test',
    settings: { apiProvider: 'openrouter' },
    candidates: [
      {
        id: 'r0',
        hunkId: 'h0',
        sourceCategory: 'memory_summary',
        tokens: 600,
        preview: 'Summary update',
      },
    ],
    tailContext: { keptTailTokens: 2000, deltaTokens: 1000 },
    fetchFn: okFetch,
  });
  assert.deepEqual(recordedTimeouts, [10000]);

  // 5) testJevConnection default = 10000 across all 3 providers, upper clamp = 15000, custom floor = 5000
  for (const [provider, timeoutMs, expected] of [
    ['openrouter', undefined, 10000],
    ['typesafe', undefined, 10000],
    ['custom', undefined, 10000],
    ['openrouter', 20000, 15000],
    ['typesafe', 20000, 15000],
    ['custom', 20000, 15000],
    ['custom', 2000, 5000],
    ['openrouter', 2000, 3000],
  ]) {
    recordedTimeouts.length = 0;
    await testJevConnection({
      apiKey: 'sk-test',
      settings: {
        apiProvider: provider,
        ...(provider === 'custom' ? { customApiUrl: 'http://localhost:11434', customModel: 'clef' } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      fetchFn: okFetch,
    });
    assert.deepEqual(recordedTimeouts, [expected], `provider=${provider} timeoutMs=${timeoutMs}`);
  }
});

test('A2: Korean 10-hunk 24KB batch degrades progressively, retaining hints and compact previews', () => {
  const beforeText = '마을의 지형과 현재 자원 수량, 탐사단원 체력과 장비 정보. '.repeat(10);
  const afterText = beforeText.replace('마을', '왕국');
  const hunks = Array.from({ length: 10 }, (_, i) => ({
    id: `msg_0_hunk_${i}`,
    messageIndex: 0,
    role: 'system',
    changeKind: 'modified',
    prefixShare: 0.002,
    beforeText,
    afterText,
    contextBefore: beforeText,
    contextAfter: afterText,
    hints: { enclosingHeading: '상태창' },
    candidates: ['L0_line', 'L1_paragraph', 'L2_section'].map((level, j) => ({
      level,
      text: afterText.repeat(j + 1),
    })),
  }));
  const profile = {
    windowTurns: 3,
    stabilityMap: [],
    hunkTrajectories: Object.fromEntries(
      hunks.map((h) => [
        h.id,
        { slotKey: `system:0:##상태창`, observedInRecentTurns: 3, recentTransitions: [{ before: beforeText, after: afterText }] },
      ])
    ),
  };
  const payload = buildDecisionBatchPayload(hunks, { ...DEFAULT_SETTINGS }, profile);
  const bytes = utf8ByteLength(JSON.stringify(payload));
  assert.ok(bytes <= DEFAULT_SETTINGS.maxStateBytes, `expected <= 24000 bytes, got ${bytes}`);
  assert.equal(payload.state.hunks.length, 10);
  const h0 = payload.state.hunks[0];
  assert.ok(h0.hints?.enclosingHeading === '상태창', 'Stage 3 should retain hints before stripping them');
  assert.equal(h0.candidates.L0_line.sameAsAfter, true, 'identical L0 candidate should deduplicate via sameAsAfter');
  assert.ok(typeof h0.candidates.L1_paragraph.preview === 'string' && h0.candidates.L1_paragraph.preview.length > 0, 'compact candidate preview must be retained');
  assert.ok(typeof h0.candidates.L2_section.preview === 'string' && h0.candidates.L2_section.preview.length > 0);
  assert.equal(payload.state.promptStability3Turns, undefined);
  assert.equal(h0.threeTurnHistory, undefined);

  // Incomplete settings without maxStateBytes must default to DEFAULT_SETTINGS.maxStateBytes (24000)
  const payloadIncomplete = buildDecisionBatchPayload(hunks, { apiProvider: 'openrouter' }, profile);
  assert.ok(utf8ByteLength(JSON.stringify(payloadIncomplete)) <= 24000);

  // Widened 12-hunk Korean batch directly exercises Stage 3 with true <= 64-char compact previews
  const hunks12 = Array.from({ length: 12 }, (_, i) => ({
    ...hunks[0],
    id: `msg_0_hunk_${i}`,
  }));
  const profile12 = {
    windowTurns: 3,
    stabilityMap: [],
    hunkTrajectories: Object.fromEntries(
      hunks12.map((h) => [
        h.id,
        { slotKey: `system:0:##상태창`, observedInRecentTurns: 3, recentTransitions: [{ before: beforeText, after: afterText }] },
      ])
    ),
  };
  const payload12 = buildDecisionBatchPayload(hunks12, { ...DEFAULT_SETTINGS }, profile12);
  const bytes12 = utf8ByteLength(JSON.stringify(payload12));
  assert.ok(bytes12 <= 24000, `expected 12-hunk payload <= 24000 bytes, got ${bytes12}`);
  assert.equal(payload12.state.hunks.length, 12);
  const h12 = payload12.state.hunks[0];
  assert.equal(h12.candidates.L0_line.sameAsAfter, true);
  assert.ok(
    typeof h12.candidates.L1_paragraph.preview === 'string' &&
      h12.candidates.L1_paragraph.preview.length > 0 &&
      h12.candidates.L1_paragraph.preview.length <= 64,
    `Stage 3 L1 preview must be 1..64 chars, got ${h12.candidates.L1_paragraph.preview?.length}`
  );
  assert.ok(
    typeof h12.candidates.L2_section.preview === 'string' &&
      h12.candidates.L2_section.preview.length > 0 &&
      h12.candidates.L2_section.preview.length <= 64,
    `Stage 3 L2 preview must be 1..64 chars, got ${h12.candidates.L2_section.preview?.length}`
  );
});

test('A9: normalizeSettings recovers defaults on null/blank numeric fields while preserving explicit 0', () => {
  for (const blank of [null, '', '   ']) {
    const out = normalizeSettings({
      maxDeltaTokens: blank,
      maxFrozenTurns: blank,
      implicitTtlSeconds: blank,
      maxChangeRatio: blank,
      actionConfidenceThreshold: blank,
      maxStateBytes: blank,
    });
    assert.equal(out.maxDeltaTokens, DEFAULT_SETTINGS.maxDeltaTokens);
    assert.equal(out.maxFrozenTurns, DEFAULT_SETTINGS.maxFrozenTurns);
    assert.equal(out.implicitTtlSeconds, DEFAULT_SETTINGS.implicitTtlSeconds);
    assert.equal(out.maxChangeRatio, DEFAULT_SETTINGS.maxChangeRatio);
    assert.equal(out.actionConfidenceThreshold, DEFAULT_SETTINGS.actionConfidenceThreshold);
    assert.equal(out.maxStateBytes, DEFAULT_SETTINGS.maxStateBytes);
  }
  assert.equal(normalizeSettings({ implicitTtlSeconds: 0 }).implicitTtlSeconds, 0);
  assert.equal(normalizeSettings({ implicitTtlSeconds: '0' }).implicitTtlSeconds, 0);
});



