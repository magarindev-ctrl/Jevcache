import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, DEFAULT_JEV_MODEL, utf8ByteLength } from '../src/config.js';
import { redactString, redactObject } from '../src/storage.js';
import {
  buildDecisionBatchPayload,
  callJevDecisions,
  interpretHunkDecision,
  evaluateHunksWithJev,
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
  assert.ok(payload.questions.h0_priority);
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
