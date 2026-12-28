import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTH_ERROR_COOLDOWN_MS, DEFAULT_SETTINGS, estimateTokens, hashText } from '../src/config.js';
import { extractPrefixDiff, findCommonPrefix } from '../src/diff.js';
import { computeSlotKey } from '../src/profiler.js';
import { evaluateHunksWithJev, interpretHunkDecision } from '../src/jev-client.js';
import {
  processRequestTurn,
  escapeDeltaTagContent,
  formatDeltaMarkdown,
  evaluatePreJevEpochReset,
  evaluatePostJevEpochReset,
  resolveEffectiveMaxDeltaTokens,
  validateLedgerIntegrity,
} from '../src/rebuilder.js';
import {
  CONTINUE_SENTINEL, DELTA_MSG_NAME, promotePreChatMessages, projectHistory,
  cutsVerifiedChatTurn, partitionMessages, historyTokens, validateTailPlan,
  resolveChurnKeeps, tailChurnIndices,
} from '../src/scope.js';

function makeMockJev(overrides = {}) {
  let callCount = 0;
  const fn = async ({ hunks }) => {
    callCount += 1;
    const decisions = hunks.map((h) => ({
      hunkId: h.id,
      action: overrides.action || 'relocate_to_tail',
      actionConfidence: 0.94,
      boundaryLevel:
        overrides.boundaryLevel ||
        (h.candidates.some((c) => c.level === 'L2_section')
          ? 'L2_section'
          : h.candidates[0]?.level || 'L4_message'),
      boundaryConfidence: 0.9,
      sourceCategory: overrides.sourceCategory || 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: overrides.contradictionProb ?? 0.25,
      strongOverrideWarning: (overrides.contradictionProb ?? 0.25) >= 0.75,
      severeContradiction: (overrides.contradictionProb ?? 0.25) >= 0.9,
      priorityScore: overrides.priorityScore ?? 1.8,
    }));
    return {
      ok: true,
      decisions,
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 600, outputTokens: 40, costUsd: 0.0000252 },
      latencyMs: 120,
      callCount: 1,
    };
  };
  fn.getCallCount = () => callCount;
  return fn;
}

const LONG_STATIC_SYSTEM =
  'You are an immersive Korean RPG narrator. Maintain world consistency, rich sensory description, and character voice at all times.\n' +
  'Rule 1: Respect player agency.\nRule 2: Keep pacing engaging.\nRule 3: Track physical geography accurately.\n' +
  'Rule 4: Describe lighting, temperature, sound, and NPC reactions naturally without breaking immersion.\n' +
  'Rule 5: Always output well-structured Korean prose with clean paragraph breaks and clear dialogue formatting.\n';

async function firstDelta(
  maxDeltaTokens,
  debugLogging = true,
  evaluateTailRefinementFn,
  sourceCategory = 'memory_summary'
) {
  const args = {
    scopeKey: 'first-delta',
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens, debugLogging },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ sourceCategory, boundaryLevel: 'L2_section' }),
    evaluateTailRefinementFn,
  };
  const system = (value) => ({
    role: 'system',
    content:
      LONG_STATIC_SYSTEM.repeat(20) +
      ['A', 'B']
        .map((tag) => '<' + tag + '>\n' + 'p'.repeat(2600) + '\n' + tag + value + '\n</' + tag + '>')
        .join('\n\n'),
  });
  const user = { role: 'user', memo: 'u1', content: 'start' };
  const base = await processRequestTurn({ ...args, currRawMessages: [system('old'), user] });
  return processRequestTurn({
    ...args,
    prevScopeState: base.nextScopeState,
    currRawMessages: [
      system('new'),
      user,
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ],
  });
}

test('first delta over budget rebases with current memory and no synthetic delta', async () => {
  // Non-memory_summary is never tightened -> rebases cleanly with current content and no synthetic delta
  const r = await firstDelta(500, true, undefined, 'status_tracker');
  assert.equal(r.outcome, 'auto_rebase');
  assert.equal(r.reason, 'delta_tokens_limit_projected');
  assert.equal(r.nextScopeState.ledger.turns.length, 0);
  assert.ok(!r.messages.some((m) => m.name === DELTA_MSG_NAME));
  assert.match(r.messages[0].content, /Anew[\s\S]*Bnew/);
  assert.equal(r.diag.maxDeltaTokens, 500);
  assert.equal(r.diag.prevDeltaTok, 0);
  assert.ok(r.diag.projectedDeltaTok > r.diag.maxBlockTok && r.diag.maxBlockTok > 500);

  // v0.7.23-B2: 688-token memory_summary blocks now tighten safely to stay within 500 tokens
  const tightened = await firstDelta(500);
  assert.equal(tightened.outcome, 'relocated');
  assert.equal(tightened.diag.budgetTightenedCount, 2);
  assert.ok(tightened.diag.projectedDeltaTok <= 500);
  const deltaText = tightened.nextScopeState.ledger.turns[0].text;
  assert.match(deltaText, /Anew[\s\S]*Bnew/);

  // Genuinely impossible cap rolls back cleanly without synthetic delta
  const impossible = await firstDelta(10);
  assert.equal(impossible.outcome, 'auto_rebase');
  assert.equal(impossible.reason, 'delta_tokens_limit_projected');
  assert.equal(impossible.nextScopeState.ledger.turns.length, 0);
  assert.ok(!impossible.messages.some((m) => m.name === DELTA_MSG_NAME));
});

test('first delta at or below budget stays on turn 1 and diagnostics respect debugLogging', async () => {
  const normal = await firstDelta(16000);
  const limit = normal.summary.deltaTokens;
  const exact = await firstDelta(limit);
  assert.equal(exact.summary.turnLabel, 1);
  assert.equal(exact.diag.projectedDeltaTok, limit);
  assert.equal(exact.diag.maxBlockTok, exact.nextScopeState.ledger.turns[0].items[0].textTokens);
  const statusNormal = await firstDelta(16000, true, undefined, 'status_tracker');
  const statusLimit = statusNormal.summary.deltaTokens;
  assert.equal((await firstDelta(statusLimit - 1, true, undefined, 'status_tracker')).diag.projectedDeltaTok, statusLimit);
  const tightenedLimit = await firstDelta(limit - 1);
  assert.equal(tightenedLimit.outcome, 'relocated');
  assert.ok(tightenedLimit.diag.projectedDeltaTok < limit);
  assert.ok(tightenedLimit.diag.budgetTightenedCount >= 1);
  for (const cap of [500, limit]) {
    const r = await firstDelta(cap, false);
    for (const key of ['maxDeltaTokens', 'prevDeltaTok', 'projectedDeltaTok', 'maxBlockTok']) {
      assert.ok(!Object.hasOwn(r.diag, key));
    }
  }
});

test('first delta limit uses refined memory blocks', async () => {
  const r = await firstDelta(500, true, async ({ candidates }) => ({
    ok: true,
    decisions: candidates.map(({ entryId }) => ({ entryId, action: 'tighten_to_minimal' })),
  }));
  assert.equal(r.outcome, 'relocated');
  assert.equal(r.summary.refinedTightenedCount, 2);
  assert.equal(r.diag.projectedDeltaTok, r.summary.deltaTokens);
  assert.ok(r.diag.maxBlockTok < 10 && r.summary.deltaTokens < 500);
});

test('Multi-turn byte-exact prefix freezing + Fast Path + update/replaces + ref deduplication', async () => {
  const jev = makeMockJev();
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const post = { role: 'system', content: '[Post-History Note]' };

  // Turn 1: Baseline (no prior snapshot)
  const raw1 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 100/100\nLocation: 광장\n</Status>` },
    { role: 'user', memo: 'u1', content: '모험을 시작한다.' },
    post,
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'char:c1:chat:t1',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r1.outcome, 'baseline_created');
  assert.equal(jev.getCallCount(), 0);

  // Turn 2: Status window changes HP 100 -> 80 -> prefix MUST stay byte-exact to Turn 1, delta appended
  const raw2 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 80/100\nLocation: 광장\n</Status>` },
    { role: 'user', memo: 'u1', content: '모험을 시작한다.' },
    { role: 'assistant', memo: 'a1', content: '함정에 걸려 상처를 입었다.' },
    { role: 'user', memo: 'u2', content: '포션을 찾는다.' },
    post,
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'char:c1:chat:t1',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 1);
  // Byte-exact prefix match against Turn 1's frozen prefix [Sys(HP:100), u1]
  assert.equal(findCommonPrefix(r1.nextScopeState.frozenSentPrefix, r2.messages).preserved, true);
  assert.ok(r2.messages[0].content.includes('HP: 100/100'));
  const delta1 = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta1);
  assert.ok(delta1.content.includes('<turn_context_updates turn="1" authority="latest_overrides_earlier">'));
  assert.ok(delta1.content.includes('<update_entry id="T1-1" category="status_tracker"'));
  assert.ok(delta1.content.includes('HP: 80/100'));

  // Turn 3: Status stays HP: 80 -> Fast Path! 0 extra Jev calls, byte-exact match with Turn 2!
  const raw3 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 80/100\nLocation: 광장\n</Status>` },
    { role: 'user', memo: 'u1', content: '모험을 시작한다.' },
    { role: 'assistant', memo: 'a1', content: '함정에 걸려 상처를 입었다.' },
    { role: 'user', memo: 'u2', content: '포션을 찾는다.' },
    { role: 'assistant', memo: 'a2', content: '가방에서 포션을 발견했다.' },
    { role: 'user', memo: 'u3', content: '주위를 살핀다.' },
    post,
  ];
  const r3 = await processRequestTurn({
    scopeKey: 'char:c1:chat:t1',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'fast_path');
  assert.equal(r3.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 1); // Still 1!
  assert.equal(findCommonPrefix(r2.nextScopeState.frozenSentPrefix, r3.messages).preserved, true);

  // Turn 4: Status changes HP 80 -> 60 -> Ledger emits `update` with `supersedes="T1-1"`
  const raw4 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 60/100\nLocation: 광장\n</Status>` },
    ...raw3.slice(1, -1),
    { role: 'assistant', memo: 'a3', content: '다시 공격을 받았다.' },
    { role: 'user', memo: 'u4', content: '회복한다.' },
    post,
  ];
  const r4 = await processRequestTurn({
    scopeKey: 'char:c1:chat:t1',
    currRawMessages: raw4,
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r4.outcome, 'relocated');
  assert.equal(r4.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 2);
  assert.equal(findCommonPrefix(r3.nextScopeState.frozenSentPrefix, r4.messages).preserved, true);
  const delta2 = r4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta2.content.includes('id="T2-1"'));
  assert.ok(delta2.content.includes('supersedes="T1-1"'));
  assert.equal(r4.diag.prevDeltaTok, r2.summary.deltaTokens);
  assert.equal(r4.diag.projectedDeltaTok, r4.nextScopeState.ledger.totalDeltaTokens);
  assert.equal(r4.diag.maxBlockTok, r4.nextScopeState.ledger.turns[1].items[0].textTokens);
  assert.ok(delta2.content.includes('HP: 60/100'));

  // Turn 5: Verify exact ref deduplication when same hash repeats against latest active key
  const r4StateCopy = JSON.parse(JSON.stringify(r4.nextScopeState));
  // Pretend lastRaw had HP 999 while Ledger's latest recorded item for <Status> is HP 60 (T2-1)
  r4StateCopy.lastRawMessages[0].content = `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 999/100\nLocation: 광장\n</Status>`;
  const raw5 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 60/100\nLocation: 광장\n</Status>` },
    ...raw4.slice(1, -1),
    { role: 'assistant', memo: 'a4', content: '숨을 고른다.' },
    { role: 'user', memo: 'u5', content: '계속 이동한다.' },
    post,
  ];
  const r5 = await processRequestTurn({
    scopeKey: 'char:c1:chat:t1',
    currRawMessages: raw5,
    prevScopeState: r4StateCopy,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 5000,
  });
  assert.equal(r5.outcome, 'relocated');
  assert.equal(r5.summary.refCount, 1);
  assert.equal(r5.diag.maxBlockTok, 0);
  assert.equal(r5.summary.relocatedCount, 0);
  const delta3 = r5.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta3.content.includes('<retained_references>'));
  assert.ok(delta3.content.includes('T2-1'));
});

test('Reroll with edited user message rolls back last turn slot cleanly without duplicate deltas', async () => {
  const jev = makeMockJev();
  const chatIds = new Set(['u1', 'a1', 'u2']);

  const raw1 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', content: '시작' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  const raw2 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 80\n</Status>` },
    { role: 'user', memo: 'u1', content: '시작' },
    { role: 'assistant', memo: 'a1', content: '응답1' },
    { role: 'user', memo: 'u2', content: '원래 질문' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.messages.filter((m) => m.name === DELTA_MSG_NAME).length, 1);

  // Exact reroll (identical raw) -> fast_path_replay, 0 Jev calls
  const r2Exact = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: raw2,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2500,
  });
  assert.equal(r2Exact.outcome, 'fast_path_replay');
  assert.equal(jev.getCallCount(), 1);
  assert.equal(r2Exact.messages.filter((m) => m.name === DELTA_MSG_NAME).length, 1);

  // Reroll with edited u2 -> still exactly ONE delta block, Turn 1 prefix still byte-exact!
  const raw2Edited = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 75\n</Status>` },
    { role: 'user', memo: 'u1', content: '시작' },
    { role: 'assistant', memo: 'a1', content: '응답1' },
    { role: 'user', memo: 'u2', content: '수정된 질문' },
  ];
  const r2Edit = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: raw2Edited,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r2Edit.outcome, 'relocated');
  assert.equal(r2Edit.prefixPreserved, true);
  assert.equal(r2Edit.messages.filter((m) => m.name === DELTA_MSG_NAME).length, 1);
  assert.ok(r2Edit.messages.find((m) => m.name === DELTA_MSG_NAME).content.includes('HP: 75'));
});

test('Continue request stays transient without polluting ledger and preserves frozen prefix', async () => {
  const jev = makeMockJev();
  const chatIds = new Set(['u1', 'a1']);
  const raw1 = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'user', memo: 'u1', content: '이야기를 들려줘' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_cont',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  const rawContinue = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'user', memo: 'u1', content: '이야기를 들려줘' },
    { role: 'assistant', memo: 'a1', content: '옛날 옛적에...' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const rCont = await processRequestTurn({
    scopeKey: 's_cont',
    currRawMessages: rawContinue,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });

  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.prefixPreserved, true);
  assert.equal(rCont.nextScopeState.ledger.turns.length, 0);
  assert.equal(jev.getCallCount(), 0);
});

test('Multimodal image attachments are preserved intact and never sent to Jev', async () => {
  let jevReceivedImageData = false;
  const jev = async ({ hunks }) => {
    if (JSON.stringify(hunks).includes('BASE64_IMAGE_PAYLOAD')) {
      jevReceivedImageData = true;
    }
    return makeMockJev()({ hunks });
  };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const imgPart = [{ type: 'image', base64: 'data:image/png;base64,BASE64_IMAGE_PAYLOAD_XYZ' }];

  const raw1 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', content: '이 그림 봐줘', multimodals: imgPart },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_mm',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  const raw2 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 90\n</Status>` },
    { role: 'user', memo: 'u1', content: '이 그림 봐줘', multimodals: imgPart },
    { role: 'assistant', memo: 'a1', content: '멋진 그림이네요!' },
    { role: 'user', memo: 'u2', content: '다음 턴' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's_mm',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });

  assert.equal(jevReceivedImageData, false);
  assert.equal(r2.prefixPreserved, true);
  assert.deepEqual(r2.messages[1].multimodals, imgPart);
});

test('Auto Epoch Reset triggers on TTL expiration, change ratio, and Jev rebase_reset', async () => {
  const jev = makeMockJev();
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);

  const raw1 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 100\n</Status>` },
    { role: 'user', memo: 'u1', content: '1턴' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_reset',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  const raw2 = [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\n<Status>\nHP: 80\n</Status>` },
    { role: 'user', memo: 'u1', content: '1턴' },
    { role: 'assistant', memo: 'a1', content: '답1' },
    { role: 'user', memo: 'u2', content: '2턴' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's_reset',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');

  // 1) Inactivity > implicitTtlSeconds (3600s default) with accumulated delta -> Auto Epoch Reset!
  const raw3 = [
    ...raw2,
    { role: 'assistant', memo: 'a2', content: '답2' },
    { role: 'user', memo: 'u3', content: '1시간 뒤 3턴' },
  ];
  const r3Ttl = await processRequestTurn({
    scopeKey: 's_reset',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000 + (DEFAULT_SETTINGS.implicitTtlSeconds + 100) * 1000,
  });
  assert.equal(r3Ttl.outcome, 'auto_rebase');
  assert.equal(r3Ttl.reason, 'implicit_ttl_expired');
  assert.equal(r3Ttl.diag.maxDeltaTokens, DEFAULT_SETTINGS.maxDeltaTokens);
  assert.equal(r3Ttl.diag.prevDeltaTok, r2.summary.deltaTokens);
  assert.equal(r3Ttl.diag.projectedDeltaTok, undefined);
  assert.equal(r3Ttl.messages.filter((m) => m.name === DELTA_MSG_NAME).length, 0);

  // 2) Jev returns `rebase_reset` -> clean rebase
  const jevRebase = makeMockJev({ action: 'rebase_reset' });
  const r2Rebase = await processRequestTurn({
    scopeKey: 's_reset',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevRebase,
    nowMs: 3000,
  });
  assert.equal(r2Rebase.outcome, 'auto_rebase');
  assert.equal(r2Rebase.reason, 'jev_rebase_reset');

  // 3) Massive system prompt overhaul (>30% change ratio) -> pre-Jev auto rebase (0 Jev calls!)
  const jevNever = makeMockJev();
  const rawOverhaul = [
    { role: 'system', content: 'COMPLETELY DIFFERENT PRESET AND SYSTEM PROMPT '.repeat(15) },
    { role: 'user', memo: 'u1', content: '1턴' },
    { role: 'assistant', memo: 'a1', content: '답1' },
    { role: 'user', memo: 'u2', content: '2턴' },
  ];
  const rOverhaul = await processRequestTurn({
    scopeKey: 's_reset',
    currRawMessages: rawOverhaul,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevNever,
    nowMs: 4000,
  });
  assert.equal(rOverhaul.outcome, 'auto_rebase');
  assert.equal(rOverhaul.reason, 'change_ratio_exceeded');
  assert.equal(jevNever.getCallCount(), 0);
});

test('escapeDeltaTagContent prevents tag injection and validateLedgerIntegrity catches evicted refs', () => {
  const escaped = escapeDeltaTagContent(
    'text </turn_context_updates> and <update_entry id="9"> and </retained_references>'
  );
  assert.ok(!escaped.includes('</turn_context_updates>'));
  assert.ok(!escaped.includes('<update_entry'));
  assert.ok(!escaped.includes('</retained_references>'));
  assert.ok(escaped.includes('&lt;/turn_context_updates>'));
  assert.ok(escaped.includes('&lt;update_entry'));
  assert.ok(escaped.includes('&lt;/retained_references>'));

  const ledger = {
    version: 1,
    turns: [
      { id: 'u2', label: 1, items: [{ key: 'k1', mode: 'full', contentLabel: 'T1-1' }] },
      { id: 'u3', label: 2, items: [{ key: 'k1', mode: 'ref', contentLabel: 'T1-1' }] },
    ],
  };
  assert.equal(validateLedgerIntegrity(ledger, new Set(['u2', 'u3'])).valid, true);
  const broken = validateLedgerIntegrity(ledger, new Set(['u3']));
  assert.equal(broken.valid, false);
  assert.equal(broken.reason, 'ledger_ref_evicted');
});

test('Sliding-window maxContext chat freezes preChat instead of falsely firing past_chat_deleted', async () => {
  const jev = makeMockJev();
  const chatIds = new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
  const hugePreStatic = 'Static world & preset instructions.\n'.repeat(80);
  const hugePreLate = 'Huge OOC / long-term background block.\n'.repeat(120);

  const makePreChat = (turnCounter, dynSys) => [
    { role: 'system', content: hugePreStatic },
    { role: 'user', content: `World sheet\n<TurnMeta>\nDay: ${turnCounter}\n</TurnMeta>\nRest of sheet.` },
    { role: 'user', content: hugePreLate },
    { role: 'user', content: `[System]\n${dynSys}` },
  ];

  // Turn 1 (Baseline): 4-message sliding window [m1, m2, m3, m4]
  const raw1 = [
    ...makePreChat(1, 'Quest: Find key'),
    { role: 'assistant', memo: 'm1', content: 'A1' },
    { role: 'user', memo: 'm2', content: 'U1' },
    { role: 'assistant', memo: 'm3', content: 'A2' },
    { role: 'user', memo: 'm4', content: 'U2' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_slide',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r1.outcome, 'baseline_created');

  // Turn 2: maxContext slides window to [m3, m4, m5, m6] (m1, m2 trimmed off front!)
  // AND TurnMeta changes Day 1 -> Day 2 AND [System] grows!
  const raw2 = [
    ...makePreChat(2, 'Quest: Find key\nHint: Check tower'),
    { role: 'assistant', memo: 'm3', content: 'A2' },
    { role: 'user', memo: 'm4', content: 'U2' },
    { role: 'assistant', memo: 'm5', content: 'A3' },
    { role: 'user', memo: 'm6', content: 'U3' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's_slide',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.reason, 'jev_relocated_sliding_window');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 1);
  // Entire preChat (4 messages including hugePreStatic, Day: 1, hugePreLate, old [System]) MUST stay byte-exact!
  assert.equal(findCommonPrefix(r1.nextScopeState.frozenPreChat, r2.messages).preserved, true);
  assert.ok(r2.messages[1].content.includes('Day: 1'));
  const delta2 = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta2);
  assert.ok(delta2.content.includes('Day: 2'));
  assert.ok(delta2.content.includes('Hint: Check tower'));

  // Turn 3: maxContext slides again to [m5, m6, m7, m8], preChat UNCHANGED -> Fast Path (0 Jev calls!)
  const raw3 = [
    ...makePreChat(2, 'Quest: Find key\nHint: Check tower'),
    { role: 'assistant', memo: 'm5', content: 'A3' },
    { role: 'user', memo: 'm6', content: 'U3' },
    { role: 'assistant', memo: 'm7', content: 'A4' },
    { role: 'user', memo: 'm8', content: 'U4' },
  ];
  const r3 = await processRequestTurn({
    scopeKey: 's_slide',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'fast_path');
  assert.equal(r3.reason, 'sliding_window_prechat_match');
  assert.equal(r3.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 1); // Still 1!
  assert.equal(findCommonPrefix(r1.nextScopeState.frozenPreChat, r3.messages).preserved, true);

  // True mid-chat deletion (m6 deleted while m5 and m7 remain) MUST still trigger past_chat_deleted!
  const rawMidDel = [
    ...makePreChat(2, 'Quest: Find key\nHint: Check tower'),
    { role: 'assistant', memo: 'm5', content: 'A3' },
    { role: 'assistant', memo: 'm7', content: 'A4' },
    { role: 'user', memo: 'm8', content: 'U4' },
  ];
  const rMidDel = await processRequestTurn({
    scopeKey: 's_slide',
    currRawMessages: rawMidDel,
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(rMidDel.outcome, 'auto_rebase');
  assert.equal(rMidDel.reason, 'past_chat_deleted');
});

test('3-turn blueprint learning reuses confirmed volatile slots with 0 Jev calls on Turn 4+, partially calls Jev for novel hunks, and survives TTL reset', async () => {
  const seenProfiles = [];
  const seenHunkCounts = [];
  const baseMock = makeMockJev();
  const jev = async (args) => {
    seenProfiles.push(args.threeTurnProfile);
    seenHunkCounts.push(args.hunks.length);
    return baseMock(args);
  };
  jev.getCallCount = () => baseMock.getCallCount();

  const chatIds = new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12']);
  const hugePreStatic = 'Static world & preset instructions.\n'.repeat(80);
  const hugePreLate = 'Huge OOC / long-term background block.\n'.repeat(120);

  const makePrompt = (day, dynSys, chatSlice, extraLore = '') => [
    { role: 'system', content: extraLore ? `${hugePreStatic}\n<Lore>\n${extraLore}\n</Lore>` : hugePreStatic },
    { role: 'user', content: `World sheet\n<TurnMeta>\nDay: ${day}\n</TurnMeta>\nRest of sheet.` },
    { role: 'user', content: hugePreLate },
    { role: 'user', content: `[System]\n${dynSys}` },
    ...chatSlice,
  ];

  // Turn 1: Baseline
  const r1 = await processRequestTurn({
    scopeKey: 's_bp',
    currRawMessages: makePrompt(1, 'Step: 1', [
      { role: 'assistant', memo: 'm1', content: 'A1' },
      { role: 'user', memo: 'm2', content: 'U1' },
      { role: 'assistant', memo: 'm3', content: 'A2' },
      { role: 'user', memo: 'm4', content: 'U2' },
    ]),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r1.outcome, 'baseline_created');

  // Turn 2: 2 slots mutate -> Jev called (windowTurns = 2, learns draft rules)
  const r2 = await processRequestTurn({
    scopeKey: 's_bp',
    currRawMessages: makePrompt(2, 'Step: 2', [
      { role: 'assistant', memo: 'm3', content: 'A2' },
      { role: 'user', memo: 'm4', content: 'U2' },
      { role: 'assistant', memo: 'm5', content: 'A3' },
      { role: 'user', memo: 'm6', content: 'U3' },
    ]),
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(jev.getCallCount(), 1);
  assert.equal(seenProfiles[0].windowTurns, 2);
  assert.equal(seenHunkCounts[0], 2);

  // Turn 3: Same 2 slots mutate again -> Jev called with full 3-turn profile (confirms blueprint!)
  const r3 = await processRequestTurn({
    scopeKey: 's_bp',
    currRawMessages: makePrompt(3, 'Step: 3', [
      { role: 'assistant', memo: 'm5', content: 'A3' },
      { role: 'user', memo: 'm6', content: 'U3' },
      { role: 'assistant', memo: 'm7', content: 'A4' },
      { role: 'user', memo: 'm8', content: 'U4' },
    ]),
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(jev.getCallCount(), 2);
  assert.equal(seenProfiles[1].windowTurns, 3);
  assert.equal(seenProfiles[1].chatWindowPattern, 'sliding_window');
  assert.equal(r3.summary.blueprintSlotCount, 2);

  // Turn 4: Same 2 slots mutate -> PURE BLUEPRINT REUSE! 0 Jev calls, byte-exact frozenPreChat!
  const r4 = await processRequestTurn({
    scopeKey: 's_bp',
    currRawMessages: makePrompt(4, 'Step: 4', [
      { role: 'assistant', memo: 'm7', content: 'A4' },
      { role: 'user', memo: 'm8', content: 'U4' },
      { role: 'assistant', memo: 'm9', content: 'A5' },
      { role: 'user', memo: 'm10', content: 'U5' },
    ]),
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r4.outcome, 'relocated');
  assert.equal(r4.reason, 'blueprint_reused_sliding_window');
  assert.equal(r4.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 2); // Still 2 -> 0 Jev calls on Turn 4!
  assert.equal(r4.jevResult, null);
  assert.equal(r4.summary.blueprintReusedCount, 2);
  assert.equal(r4.summary.jevEvaluatedCount, 0);
  assert.equal(findCommonPrefix(r1.nextScopeState.frozenPreChat, r4.messages).preserved, true);
  const delta4 = r4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta4.content.includes('Day: 4'));
  assert.ok(delta4.content.includes('Step: 4'));

  // Turn 5: Known slots mutate AND a brand-new <Lore> hunk appears in system #1 -> ONLY the 1 novel hunk goes to Jev!
  const r5 = await processRequestTurn({
    scopeKey: 's_bp',
    currRawMessages: makePrompt(
      5,
      'Step: 5',
      [
        { role: 'assistant', memo: 'm9', content: 'A5' },
        { role: 'user', memo: 'm10', content: 'U5' },
        { role: 'assistant', memo: 'm11', content: 'A6' },
        { role: 'user', memo: 'm12', content: 'U6' },
      ],
      'Arcadia Knights lore activated'
    ),
    prevScopeState: r4.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 5000,
  });
  assert.equal(r5.outcome, 'relocated');
  assert.equal(jev.getCallCount(), 3);
  assert.equal(seenHunkCounts[2], 1); // Only the novel <Lore> hunk sent to Jev!
  assert.equal(r5.summary.blueprintReusedCount, 2);
  assert.equal(r5.summary.jevEvaluatedCount, 1);
  assert.equal(r5.prefixPreserved, true);

  // Turn 6: Routine TTL auto-rebase preserves learned blueprint slots!
  const r6Ttl = await processRequestTurn({
    scopeKey: 's_bp',
    currRawMessages: makePrompt(6, 'Step: 6', [
      { role: 'assistant', memo: 'm9', content: 'A5' },
      { role: 'user', memo: 'm10', content: 'U5' },
      { role: 'assistant', memo: 'm11', content: 'A6' },
      { role: 'user', memo: 'm12', content: 'U6' },
    ]),
    prevScopeState: r5.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 5000 + (DEFAULT_SETTINGS.implicitTtlSeconds + 100) * 1000,
  });
  assert.equal(r6Ttl.outcome, 'auto_rebase');
  assert.equal(r6Ttl.reason, 'implicit_ttl_expired');
  assert.ok(Object.keys(r6Ttl.nextScopeState.blueprint.slots).length >= 2);
});

test('five appends retain one copy of each moving card and every distinct chat turn', async () => {
  for (const sizes of [[6, 4, 131, 4], [21, 2], [4], [14, 12199, 4]]) {
    const cards = sizes.map((n, i) => ({
      role: 'system',
      content: String(i).padEnd(Math.floor(n * 3.8), 'x'),
    }));
    const chat = [];
    let state;
    for (let i = 0; i <= 5; i++) {
      chat.push({ role: 'assistant', memo: 'a' + i, content: 'ok' });
      const user = { role: 'user', memo: 'u' + i, content: 'again' };
      if (i === 1 && sizes[0] === 14) cards[0] = { ...cards[0], content: 'updated header' };
      const r = await processRequestTurn({
        scopeKey: 'moving-cards',
        currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM }, ...chat, ...cards, user],
        prevScopeState: state,
        chatMessageIds: new Set([...chat, user].map((m) => m.memo)),
        settings: DEFAULT_SETTINGS,
        apiKey: 'test',
        evaluateJevFn: makeMockJev(),
      });
      chat.push(user);
      if (i) assert.equal(r.prefixPreserved, true, r.reason);
      for (const card of cards) {
        assert.equal(r.messages.filter((m) => m.content === card.content).length, 1);
      }
      assert.deepEqual(r.messages.filter((m) => m.memo), chat);
      state = r.nextScopeState;
    }
  }
});

test('C04: a changing 19k-token memory stays frozen once across three turns', async () => {
  const body = '[Memory]\n' + '일행은 해질녘 항구에 도착했다.\n'.repeat(1900);
  const chat = [];
  const jev = makeMockJev({ sourceCategory: 'memory_summary', boundaryLevel: 'L0_line' });
  let state;
  for (let i = 0; i < 3; i++) {
    chat.push({ role: 'assistant', memo: 'a' + i, content: 'reply ' + i });
    const user = { role: 'user', memo: 'u' + i, content: 'go ' + i };
    const raw = [
      { role: 'system', content: LONG_STATIC_SYSTEM.repeat(240) },
      ...chat, { role: 'system', content: body + 'Day ' + i }, user,
    ];
    const r = await processRequestTurn({
      scopeKey: 'rolling-memory', currRawMessages: raw, prevScopeState: state,
      chatMessageIds: new Set([...chat, user].map((m) => m.memo)),
      settings: DEFAULT_SETTINGS, apiKey: 'test', evaluateJevFn: jev,
    });
    state = r.nextScopeState;
    chat.push(user);
    assert.deepEqual(r.messages.filter((m) => m.memo), chat);
    assert.equal(r.messages.filter((m) => m.content.startsWith(body)).length, 1);
    assert.ok(historyTokens(r.messages) < historyTokens(raw) + 1000);
    if (i) {
      assert.equal(r.prefixPreserved, true, r.reason);
      assert.ok(r.summary.deltaTokens > 0 && r.summary.deltaTokens < 500);
      assert.ok(r.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('Day ' + i)));
    }
  }
});

test('v0.6.13: 072630223 projects 11 replies, carries 4 users and freezes both card gaps', async () => {
  const body = '[Memory]\n' + 'The crew arrived at the harbor.\n'.repeat(200);
  const cards = ['one', 'two', 'three', 'four'].map((content, i) => ({
    role: i === 3 ? 'assistant' : 'user', content,
  }));
  let prev;
  for (const last of [13, 14, 15, 16]) {
    const ids = new Set();
    const raw = [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(40) }];
    for (let i = 1; i <= last; i++) {
      ids.add('u' + i);
      ids.add('a' + i);
      const age = last - i;
      if (age >= 12) continue;
      raw.push({ role: 'user', memo: 'u' + i, content: age >= 4 ? '.' : 'ask ' + age });
      if (!age) raw.push({ role: 'user', content: body + 'Day ' + i });
      raw.push({
        role: 'assistant', memo: 'a' + i,
        content: '<' + (12 - age) + ' date="day">' + ('reply ' + i).padEnd(5000, 'x'),
      });
    }
    const active = 'u' + (last + 1);
    ids.add(active);
    raw.push(...cards, { role: 'user', memo: active, content: 'ask 0' });
    const r = await processRequestTurn({
      scopeKey: 'mixed-cards', currRawMessages: raw, prevScopeState: prev, chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids, storeMessageCount: ids.size, disabledChatIds: new Set(),
        chatIdToHash: new Map([...ids].map((id) => [id, hashText(id)])),
      },
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false, tailOptimizationEnabled: false },
      apiKey: 'test', evaluateJevFn: makeMockJev({ sourceCategory: 'memory_summary', boundaryLevel: 'L0_line' }),
    });
    if (last === 14) {
      assert.equal(r.reason, 'history_cutoff');
      assert.deepEqual(r.nextScopeState.historyCutoff, { key: 'id:u11', pinned: 0, mixed: 'assistant' });
      assert.equal(r.diag.cutoffDiag.rewritten, 15);
      assert.equal(r.diag.cutoffDiag.proj.newCarry, 4);
      assert.equal(r.diag.carriedChapters, 0);
    }
    if (last > 14) {
      assert.equal(r.diag.frontTrimmed, 0);
      assert.equal(r.diag.shiftedTailInPrefix, 5);
      assert.equal(r.diag.carriedChapters, last - 11);
      assert.deepEqual(r.messages.slice(0, prev.frozenSentPrefix.length), prev.frozenSentPrefix);
      assert.ok(r.nextScopeState.ledger.turns.every((t) => !t.chapterId));
      assert.ok(r.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('Day ' + last)));
    }
    assert.equal(r.messages.filter((m) => m.content.startsWith(body)).length, 1);
    prev = r.nextScopeState;
  }
});

test('sliding and Continue keep one dynamic base before the pinned deltas', async () => {
  const sys = (content) => ({ role: 'system', content });
  const archive = sys('Archive '.repeat(800));
  const dynamic = sys('가'.repeat(4087));
  const rules = [1, 2, 3, 4].map((n) => sys('Rule ' + n));
  const chat = [];
  const ids = new Set();
  const args = {
    scopeKey: 'sliding-dynamic',
    chatMessageIds: ids,
    liveChatMessageIds: ids,
    settings: DEFAULT_SETTINGS,
    apiKey: 'test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: async ({ candidateSlots }) => ({
      ok: true,
      callCount: 1,
      decisions: candidateSlots.map(({ negOffset }) => ({
        negOffset,
        action: 'freeze_base_and_diff',
        hoistRole: 'system',
        actionConfidence: 0.9,
      })),
    }),
  };
  let state;
  let stable = [];
  for (let i = 0; i < 10; i++) {
    const a = { role: 'assistant', memo: 'a' + i, content: 'reply ' + i };
    const u = { role: 'user', memo: 'u' + i, content: 'question ' + i };
    chat.push(a, u);
    ids.add(a.memo);
    ids.add(u.memo);
    // Older replies move before the rules. The last ten turns stay together.
    const opening = chat.slice(0, -10).filter((m) => m.role === 'assistant');
    const body = [
      sys(LONG_STATIC_SYSTEM.repeat(10) + '\nDay ' + i),
      ...opening,
      ...rules,
      ...chat.slice(-10),
    ];
    const post = i < 5 ? [archive] : [archive, dynamic];
    const r = await processRequestTurn({
      ...args,
      prevScopeState: state,
      currRawMessages: [...body, ...post],
    });
    state = r.nextScopeState;
    if (i < 5) continue;
    assert.equal(r.diag.frontTrimmed, 1, r.reason);
    assert.equal(r.diag.pinnedSlidingTurns, i - 5);
    assert.deepEqual(state.frozenTailSlots.map((s) => !!s.dynamicAppend), [false, true]);
    assert.equal(state.frozenPreChat.some((m) => m.content === dynamic.content), false);
    assert.equal(r.messages.filter((m) => m.content === dynamic.content).length, 1);
    assert.equal(state.frozenPreChat.at(-1).memo, i === 5 ? 'a0' : 'a1');
    if (i === 5) continue;
    const pinned = state.ledger.turns.filter((t) => t.pinnedToPrefix);
    assert.equal(pinned.length, i - 5);
    const prefix = [
      ...state.frozenPreChat,
      { ...dynamic, role: 'user' },
      ...pinned.map((t) => ({ role: 'user', name: DELTA_MSG_NAME, content: t.text })),
    ];
    assert.deepEqual(r.messages.slice(0, prefix.length), prefix);
    assert.deepEqual(prefix.slice(0, stable.length), stable);
    stable = prefix;

    if (i === 6) {
      const cont = await processRequestTurn({
        ...args,
        prevScopeState: state,
        currRawMessages: [
          ...body.filter((m) => m.memo !== 'u2'),
          { role: 'user', content: CONTINUE_SENTINEL },
          ...post,
        ],
      });
      assert.equal(cont.reason, 'continue_prefix_preserved');
      assert.equal(cont.messages.filter((m) => m.content === dynamic.content).length, 1);
      assert.deepEqual(cont.messages.slice(0, prefix.length), prefix);
    }
  }
});

test('Split-range template (pinned early turns + summaries + sliding tail) freezes full pre-sliding prefix without false past_chat_deleted', async () => {
  const jev = makeMockJev();
  const allStoreIds = new Set(['p1', 'p2', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  const chatIdToIndex = new Map([...allStoreIds].map((id, i) => [id, i]));
  const chatMeta = {
    allChatIds: allStoreIds,
    disabledChatIds: new Set(),
    chatIdToIndex,
    lastActiveUserData: 'U3',
    lastActiveUserChatId: 'm6',
    storeMessageCount: allStoreIds.size,
  };

  const makeSplitPrompt = (day, dynSummary, slidingTail) => [
    { role: 'system', content: 'Policy prompt\n'.repeat(40) },
    { role: 'user', content: `World\n<TurnMeta>\nDay: ${day}\n</TurnMeta>\nTail` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'user', memo: 'p1', removable: true, content: 'Pinned opening user prompt' },
    { role: 'assistant', memo: 'p2', removable: true, content: 'Pinned opening assistant reply' },
    { role: 'system', content: 'user: systemized old turn' },
    { role: 'user', content: `[System]\n${dynSummary}` },
    ...slidingTail,
  ];

  const raw1 = makeSplitPrompt(1, 'Summary v1', [
    { role: 'assistant', memo: 'm1', removable: true, content: 'A1' },
    { role: 'user', memo: 'm2', removable: true, content: 'U1' },
    { role: 'assistant', memo: 'm3', removable: true, content: 'A2' },
    { role: 'user', memo: 'm4', removable: true, content: 'U2' },
  ]);
  const r1 = await processRequestTurn({
    scopeKey: 's_split',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: allStoreIds,
    liveChatMessageIds: allStoreIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r1.outcome, 'baseline_created');

  // Turn 2: p1/p2 stay pinned, m1/m2 slide out of the recent tail, Day & [System] mutate!
  const raw2 = makeSplitPrompt(2, 'Summary v1\nSummary v2', [
    { role: 'assistant', memo: 'm3', removable: true, content: 'A2' },
    { role: 'user', memo: 'm4', removable: true, content: 'U2' },
    { role: 'assistant', memo: 'm5', removable: true, content: 'A3' },
    { role: 'user', memo: 'm6', removable: true, content: 'U3' },
  ]);
  const r2 = await processRequestTurn({
    scopeKey: 's_split',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allStoreIds,
    liveChatMessageIds: allStoreIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });

  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.reason, 'jev_relocated_sliding_window');
  assert.equal(r2.prefixPreserved, true);
  // All 7 pre-sliding segments (policy, TurnMeta, NewChat, p1, p2, systemized->user, [System]) MUST stay byte-exact frozen!
  assert.equal(r2.nextScopeState.frozenPreChat.length, 7);
  assert.equal(r1.messages[5].role, 'user');
  assert.equal(r2.messages[5].role, 'user');
  assert.equal(findCommonPrefix(r1.messages.slice(0, 7), r2.messages).preserved, true);
  assert.equal(r2.diag.midDeleted, 0);
  assert.equal(r2.diag.frontTrimmed, 2);

  // Genuine deletion: m4 is removed from chat.message (not in allChatIds) -> MUST trigger past_chat_deleted!
  const deletedStoreIds = new Set(['p1', 'p2', 'm1', 'm2', 'm3', 'm5', 'm6']);
  const deletedMeta = {
    ...chatMeta,
    allChatIds: deletedStoreIds,
    chatIdToIndex: new Map([...deletedStoreIds].map((id, i) => [id, i])),
  };
  const rawDeleted = makeSplitPrompt(2, 'Summary v1\nSummary v2', [
    { role: 'assistant', memo: 'm3', removable: true, content: 'A2' },
    { role: 'assistant', memo: 'm5', removable: true, content: 'A3' },
    { role: 'user', memo: 'm6', removable: true, content: 'U3' },
  ]);
  const rDel = await processRequestTurn({
    scopeKey: 's_split',
    currRawMessages: rawDeleted,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: deletedStoreIds,
    liveChatMessageIds: deletedStoreIds,
    chatMeta: deletedMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(rDel.outcome, 'auto_rebase');
  assert.equal(rDel.reason, 'past_chat_deleted');
  assert.equal(rDel.diag.midDeleted, 1);
});

test('Stripped memo/removable fallback respects [Start a new chat] marker and uses stable content-hash anchors', async () => {
  const jev = makeMockJev();
  const makeStripped = (day, chatSlice) => [
    { role: 'system', content: 'Policy prompt\n'.repeat(30) },
    { role: 'user', content: '[OOC] static rule' },
    { role: 'assistant', content: 'Understood.' },
    { role: 'user', content: `World\n<TurnMeta>\nDay: ${day}\n</TurnMeta>\nEnd` },
    { role: 'system', content: '[Start a new chat]' },
    ...chatSlice,
  ];

  const raw1 = makeStripped(1, [
    { role: 'assistant', content: 'Turn 1 assistant text' },
    { role: 'user', content: 'Turn 1 user text' },
    { role: 'assistant', content: 'Turn 2 assistant text' },
    { role: 'user', content: 'Turn 2 user text' },
  ]);
  const r1 = await processRequestTurn({
    scopeKey: 's_nomemo',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  // Everything up through [Start a new chat] (5 messages) must stay in frozenPreChat!
  assert.equal(r1.nextScopeState.frozenPreChat.length, 5);

  const raw2 = makeStripped(2, [
    { role: 'assistant', content: 'Turn 2 assistant text' },
    { role: 'user', content: 'Turn 2 user text' },
    { role: 'assistant', content: 'Turn 3 assistant text' },
    { role: 'user', content: 'Turn 3 user text' },
  ]);
  const r2 = await processRequestTurn({
    scopeKey: 's_nomemo',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(findCommonPrefix(raw1.slice(0, 5), r2.messages).preserved, true);
});

test('Empty-input assistant-ended turns and repeated identical user messages never falsely trigger baseline_turn_rerolled', async () => {
  const jev = makeMockJev();
  const makePrompt = (day, tail) => [
    { role: 'system', content: 'Long static policy prompt\n'.repeat(35) },
    { role: 'user', content: `World\n<TurnMeta>\nDay: ${day}\n</TurnMeta>\nEnd` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    ...tail,
  ];

  // Case A: User clicks Send with empty input (assistant-ended turns advancing u1,a1 -> u1,a1,a2 -> u1,a1,a2,a3)
  const idsA = new Set(['u1', 'a1', 'a2', 'a3']);
  const rA1 = await processRequestTurn({
    scopeKey: 's_empty_send',
    currRawMessages: makePrompt(1, [
      { role: 'user', memo: 'u1', removable: true, content: '다음 이어서 계속' },
      { role: 'assistant', memo: 'a1', removable: true, content: '장면 1 응답' },
    ]),
    prevScopeState: null,
    chatMessageIds: idsA,
    chatMeta: { allChatIds: new Set(['u1', 'a1']), disabledChatIds: new Set(), chatIdToIndex: new Map([['u1', 0], ['a1', 1]]), storeMessageCount: 2 },
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(rA1.outcome, 'baseline_created');

  const rA2 = await processRequestTurn({
    scopeKey: 's_empty_send',
    currRawMessages: makePrompt(2, [
      { role: 'user', memo: 'u1', removable: true, content: '다음 이어서 계속' },
      { role: 'assistant', memo: 'a1', removable: true, content: '장면 1 응답' },
      { role: 'assistant', memo: 'a2', removable: true, content: '장면 2 응답' },
    ]),
    prevScopeState: rA1.nextScopeState,
    chatMessageIds: idsA,
    chatMeta: { allChatIds: new Set(['u1', 'a1', 'a2']), disabledChatIds: new Set(), chatIdToIndex: new Map([['u1', 0], ['a1', 1], ['a2', 2]]), storeMessageCount: 3 },
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(rA2.outcome, 'relocated');
  assert.equal(rA2.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 1);

  // Case B: User sends identical text ("다음 이어서 계속") every turn AND memo was stripped (same anon:user hash!)
  const rB1 = await processRequestTurn({
    scopeKey: 's_same_text',
    currRawMessages: makePrompt(1, [
      { role: 'assistant', content: '응답 1' },
      { role: 'user', content: '다음 이어서 계속' },
      { role: 'assistant', content: '응답 2' },
      { role: 'user', content: '다음 이어서 계속' },
    ]),
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(rB1.outcome, 'baseline_created');

  const rB2 = await processRequestTurn({
    scopeKey: 's_same_text',
    currRawMessages: makePrompt(2, [
      { role: 'assistant', content: '응답 2' },
      { role: 'user', content: '다음 이어서 계속' },
      { role: 'assistant', content: '응답 3' },
      { role: 'user', content: '다음 이어서 계속' },
    ]),
    prevScopeState: rB1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(rB2.outcome, 'relocated');
  assert.equal(rB2.prefixPreserved, true);
  assert.equal(jev.getCallCount(), 2);
});

async function subBlockTurns(boundaryLevel, ...blocks) {
  const evaluateJevFn = makeMockJev({ boundaryLevel });
  const chat = [];
  let prevScopeState = null;
  for (const [i, block] of blocks.entries()) {
    if (i) chat.push({ role: 'assistant', memo: `a${i}`, content: `reply ${i}` });
    chat.push({ role: 'user', memo: `u${i + 1}`, content: `turn ${i + 1}` });
    const r = await processRequestTurn({
      scopeKey: 'sub-blocks',
      currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM + block }, ...chat],
      prevScopeState,
      chatMessageIds: new Set(chat.map((m) => m.memo)),
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn,
    });
    assert.equal(r.outcome, i ? 'relocated' : 'baseline_created', r.reason);
    prevScopeState = r.nextScopeState;
  }
  return prevScopeState.ledger.turns.map((turn) => turn.items);
}

function assertDisjointPair(items, first, second) {
  assert.equal(items.length, 2);
  const a = items.find((item) => item.text === first);
  const b = items.find((item) => item.text === second);
  assert.ok(a && b);
  assert.notEqual(a.key, b.key);
  return [a, b];
}

function assertSingleUpdate(items, text, prior) {
  assert.equal(items.length, 1);
  assert.equal(items[0].text, text);
  assert.equal(items[0].mode, 'update');
  assert.equal(items[0].key, prior.key);
  assert.equal(items[0].replaces, prior.contentLabel);
}

test('Disjoint L0_line fields in one XML status replace only their own entries', async () => {
  const status = (hp, gold) => `<status>\nHP: ${hp}\nMP: 40\nGold: ${gold}\n</status>`;
  const [first, hpTurn, goldTurn] = await subBlockTurns(
    'L0_line',
    status(83, 15),
    status(82, 19),
    status(75, 19),
    status(75, 25)
  );
  const [hp, gold] = assertDisjointPair(first, 'HP: 82', 'Gold: 19');
  assertSingleUpdate(hpTurn, 'HP: 75', hp);
  assertSingleUpdate(goldTurn, 'Gold: 25', gold);
});

test('Disjoint L1_paragraph fields under one Markdown heading retain their identities', async () => {
  const log = (route, weather) => `## Travel\n\nRoute:\n${route}\n\nWeather：\n${weather}`;
  const [first, next] = await subBlockTurns(
    'L1_paragraph',
    log('Town', 'Sun'),
    log('Forest', 'Rain'),
    log('Forest', 'Snow')
  );
  const [, weather] = assertDisjointPair(first, 'Route:\nForest', 'Weather：\nRain');
  assert.equal(weather.key, `status_tracker:system:0:Travel:field:${hashText('Weather')}:0`);
  assertSingleUpdate(next, 'Weather：\nSnow', weather);
});

for (const level of ['L0_line', 'L1_paragraph']) {
  test(`Unlabelled ${level} spans under one heading use distinct start offsets`, async () => {
    const scene = (sky, road) => `## Scene\n\n${sky}\nThe air is cool.\n\n${road}\nThe gate is open.`;
    const after = scene('Rain falls.', 'Mud deepens.');
    const [items] = await subBlockTurns(level, scene('Sun shines.', 'Dust rises.'), after);
    const isLine = level === 'L0_line';
    assertDisjointPair(
      items,
      isLine ? 'Rain falls.' : 'Rain falls.\nThe air is cool.',
      isLine ? 'Mud deepens.' : 'Mud deepens.\nThe gate is open.'
    );
    for (const item of items) {
      const start = (LONG_STATIC_SYSTEM + after).indexOf(item.text);
      assert.equal(item.key, `status_tracker:system:0:Scene:at:${start}`);
    }
  });
}

test('Repeated HP labels in one status use their occurrence even when the second line moves', async () => {
  const status = (a, b) => `  <status>\n  Mira\n    HP: ${a}\n  Leon\n    HP: ${b}\n  </status>`;
  const [first, healed, hit] = await subBlockTurns(
    'L0_line',
    status(80, 70),
    status(81, 72),
    status(100, 72),
    status(100, 65)
  );
  const [mira, leon] = assertDisjointPair(first, 'HP: 81', 'HP: 72');
  const prefix = `status_tracker:system:0:status:field:${hashText('HP')}`;
  assert.equal(mira.key, `${prefix}:0`);
  assert.equal(leon.key, `${prefix}:1`);
  assertSingleUpdate(healed, 'HP: 100', mira);
  assertSingleUpdate(hit, 'HP: 65', leon);
});

test('Nested candidate spans within the same message are deduplicated cleanly without bloating delta tokens', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const bigFiller = 'Long unchanging instructions and world background.\n'.repeat(50);
  const raw1 = [
    {
      role: 'system',
      content: `${bigFiller}\n<Status>\nHP: 100/100\nMP: 50/50\nGold: 100\nLocation: Town\n</Status>`,
    },
    { role: 'user', memo: 'u1', content: 'start' },
  ];
  const raw2 = [
    {
      role: 'system',
      content: `${bigFiller}\n<Status>\nHP: 80/100\nMP: 50/50\nGold: 150\nLocation: Town\n</Status>`,
    },
    { role: 'user', memo: 'u1', content: 'start' },
    { role: 'assistant', memo: 'a1', content: 'ok' },
    { role: 'user', memo: 'u2', content: 'next' },
  ];

  // Mock Jev choosing L0_line for hunk 0 (HP) and enclosing L2_section (<Status>) for hunk 1 (Gold)
  const jev = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h, idx) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: idx === 0 ? 'L0_line' : 'L2_section',
      boundaryConfidence: 0.92,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.2,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
    resolvedModel: 'typesafe/jev-1.14-test',
    usage: { inputTokens: 400, outputTokens: 20, costUsd: 0.0000168 },
    latencyMs: 90,
    callCount: 1,
  });

  const r1 = await processRequestTurn({
    scopeKey: 's_nest',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_nest',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });

  assert.equal(r2.outcome, 'relocated');
  // The smaller L0_line (HP: 80/100) is strictly contained inside <Status> (L2_section),
  // so only ONE <update_entry> should be emitted instead of duplicating HP: 80/100!
  assert.equal(r2.summary.relocatedCount, 1);
  const deltaMsg = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(deltaMsg);
  assert.equal((deltaMsg.content.match(/<update_entry /g) || []).length, 1);
  assert.ok(deltaMsg.content.includes('HP: 80/100'));
  assert.ok(deltaMsg.content.includes('Gold: 150'));
});

test('Shifted trailing post-chat suffix (depth card + active user + static cards + mutating memory) stays excluded from prefix diff and hits 0-call blueprint reuse on Turn 4', async () => {
  let jevCalls = 0;
  let lastHunkCount = 0;
  const jev = async ({ hunks }) => {
    jevCalls += 1;
    lastHunkCount = hunks.length;
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.96,
        boundaryLevel: 'L0_line',
        boundaryConfidence: 0.94,
        sourceCategory: h.messageIndex === 2 ? 'status_tracker' : 'lorebook',
        sourceConfidence: 0.95,
        contradictionProb: 0.45,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.6,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 800, outputTokens: 30, costUsd: 0.000034 },
      latencyMs: 110,
      callCount: 1,
    };
  };

  // Reproduces the exact 53 -> 55 -> 57 -> 59 growing prompt layout with stripped `memo`:
  // - 0..45: 46 preChat messages ending at `[Start a new chat]`, with tiny recurring line changes at #2 and #16
  // - growing completed turns (Z_k, X_k)
  // - 7-message shifted suffix: [depthCard(A), activeUser(Z_latest), staticC, staticD, staticE, mutatingMemory(M), staticUser(F)]
  const makePrompt = ({ withdrawal, day, completedTurns, activeUserText, memoryVersion }) => {
    const preChat = [];
    for (let i = 0; i < 45; i++) {
      if (i === 2) {
        preChat.push({
          role: 'user',
          content: `[OOC] Session Header\nDay Count: ${day}\nStatic Rules: Always stay in character.\nKeep pacing consistent.`,
        });
      } else if (i === 16) {
        preChat.push({
          role: 'user',
          content: `${'World Lorebook Background Paragraph.\n'.repeat(40)}Current Withdrawal Status: Lv.0 (${withdrawal}/100) - [Strict Conservative Pacing Rule]\n${'More static lorebook details.\n'.repeat(40)}`,
        });
      } else {
        preChat.push({
          role: i % 2 === 0 ? 'system' : 'user',
          content: `Static preChat block #${i}: ${'Lorem ipsum static content. '.repeat(8)}`,
        });
      }
    }
    preChat.push({ role: 'system', content: '[Start a new chat]' }); // index 45

    const depthCardA = {
      role: 'user',
      removable: true,
      content: '[Depth-1 Style & Continuity Directive] Maintain narrative tone and character voice strictly across turns.',
    };
    const activeUserZ = {
      role: 'user',
      content: activeUserText,
    };
    const staticC = {
      role: 'assistant',
      removable: true,
      content: '[Post-History Anchor C] '.repeat(12),
    };
    const staticD = {
      role: 'system',
      content: '[Post-History Anchor D] '.repeat(12),
    };
    const staticE = {
      role: 'assistant',
      removable: true,
      content: '[Post-History Anchor E] '.repeat(12),
    };
    const mutatingMemoryM = {
      role: 'system',
      content: `[Long-Term Memory Summary v${memoryVersion}]\n${'Detailed rolling memory paragraph that mutates every single turn.\n'.repeat(30)}`,
    };
    const staticUserF = {
      role: 'user',
      removable: true,
      content: '[Final Formatting Checklist] Verify JSON/Markdown structure before replying. '.repeat(4),
    };

    return [
      ...preChat,
      ...completedTurns,
      depthCardA,
      activeUserZ,
      staticC,
      staticD,
      staticE,
      mutatingMemoryM,
      staticUserF,
    ];
  };

  const makeMeta = (storeCount) => ({
    allChatIds: new Set(Array.from({ length: storeCount }, (_, i) => `db_${i}`)),
    disabledChatIds: new Set(),
    chatIdToIndex: new Map(Array.from({ length: storeCount }, (_, i) => [`db_${i}`, i])),
    storeMessageCount: storeCount,
  });

  // Turn 0 (totalMsgs = 53): baseline
  const raw0 = makePrompt({
    withdrawal: 34,
    day: 1,
    completedTurns: [],
    activeUserText: '[System] Turn 0 user input',
    memoryVersion: 0,
  });
  assert.equal(raw0.length, 53);
  const r0 = await processRequestTurn({
    scopeKey: 's_shifted7',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(49),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');

  // Turn 1 (totalMsgs = 55): +2 msgs (Z0, X1), Withdrawal 34 -> 52, memory v0 -> v1
  const raw1 = makePrompt({
    withdrawal: 52,
    day: 2,
    completedTurns: [
      { role: 'user', content: '[System] Turn 0 user input' },
      { role: 'system', content: 'assistant: ## Response Turn 0 '.repeat(40) },
    ],
    activeUserText: '[System] Turn 1 user input',
    memoryVersion: 1,
  });
  assert.equal(raw1.length, 55);
  const r1 = await processRequestTurn({
    scopeKey: 's_shifted7',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(51),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(r1.diag.shiftedPost, 7);
  // ONLY msg_2 and msg_16 should be diffed (2 hunks), NOT the 7 shifted post-chat/memory/chat msgs!
  assert.equal(lastHunkCount, 2);
  assert.ok(r1.summary.deltaTokens < 500, `Expected tiny deltaTokens, got ${r1.summary.deltaTokens}`);
  // Baseline preChat (0..45) stays byte-identical, with large lorebook promoted & hoisted into
  // the leading contiguous `system` zone (before any non-system preChat message)!
  const findLoreIdx = (msgs) => msgs.findIndex((m) => String(m?.content || '').includes('Current Withdrawal Status'));
  const r0LoreIdx = findLoreIdx(r0.messages);
  const r1LoreIdx = findLoreIdx(r1.messages);
  assert.ok(r0LoreIdx >= 0 && r0LoreIdx < 46);
  assert.equal(r1LoreIdx, r0LoreIdx);
  assert.equal(r0.messages[r0LoreIdx].role, 'system');
  assert.equal(r1.messages[r1LoreIdx].role, 'system');
  assert.ok(r0.messages.slice(0, r0LoreIdx + 1).every((m) => m.role === 'system'));
  assert.ok(r0.diag.promotedSystem >= 1);
  assert.ok(r0.diag.hoistedSystem >= 1);
  assert.ok(r0.diag.topSystemChars > 3000);
  assert.equal(findCommonPrefix(r0.messages.slice(0, 46), r1.messages).preserved, true);
  assert.ok(r1.messages[r1LoreIdx].content.includes('(34/100)'));
  // Latest memory summary v1 and active Turn 1 input sit cleanly in postMessages at the end
  assert.ok(r1.messages.at(-2).content.includes('Memory Summary v1'));
  assert.ok(r1.messages.at(-6).content.includes('Turn 1 user input'));
  // Delta sits right after X1 and right before Depth-1 card A
  assert.equal(r1.messages[48].name, DELTA_MSG_NAME);
  assert.ok(r1.messages[48].content.includes('(52/100)'));

  // Turn 2 (totalMsgs = 57): +2 msgs (Z1, X2), Withdrawal 52 -> 68, memory v1 -> v2
  const raw2 = makePrompt({
    withdrawal: 68,
    day: 3,
    completedTurns: [
      { role: 'user', content: '[System] Turn 0 user input' },
      { role: 'system', content: 'assistant: ## Response Turn 0 '.repeat(40) },
      { role: 'user', content: '[System] Turn 1 user input' },
      { role: 'system', content: 'assistant: ## Response Turn 1 '.repeat(40) },
    ],
    activeUserText: '[System] Turn 2 user input',
    memoryVersion: 2,
  });
  assert.equal(raw2.length, 57);
  const r2 = await processRequestTurn({
    scopeKey: 's_shifted7',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(53),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.diag.shiftedPost, 7);
  assert.equal(lastHunkCount, 2);
  assert.equal(jevCalls, 2);
  // ENTIRE Turn 1 prefix (0..48 including Z0, X1, delta T1) matches byte-for-byte on Turn 2!
  assert.equal(findCommonPrefix(r1.messages.slice(0, -7), r2.messages).preserved, true);

  // Turn 3 (totalMsgs = 59): +2 msgs (Z2, X3), Withdrawal 68 -> 82, memory v2 -> v3
  // 3-Turn Blueprint MUST kick in with 0 Jev calls and NO delta_tokens_limit_projected auto-rebase!
  const raw3 = makePrompt({
    withdrawal: 82,
    day: 4,
    completedTurns: [
      { role: 'user', content: '[System] Turn 0 user input' },
      { role: 'system', content: 'assistant: ## Response Turn 0 '.repeat(40) },
      { role: 'user', content: '[System] Turn 1 user input' },
      { role: 'system', content: 'assistant: ## Response Turn 1 '.repeat(40) },
      { role: 'user', content: '[System] Turn 2 user input' },
      { role: 'system', content: 'assistant: ## Response Turn 2 '.repeat(40) },
    ],
    activeUserText: '[System] Turn 3 user input',
    memoryVersion: 3,
  });
  assert.equal(raw3.length, 59);
  const r3 = await processRequestTurn({
    scopeKey: 's_shifted7',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(55),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(r3.reason, 'blueprint_reused_to_tail');
  assert.equal(r3.prefixPreserved, true);
  assert.equal(r3.diag.shiftedPost, 7);
  assert.equal(r3.summary.blueprintReusedCount, 2);
  assert.equal(r3.summary.jevEvaluatedCount, 0);
  assert.equal(jevCalls, 2); // ZERO extra Jev calls on Turn 3!
  // ENTIRE Turn 2 prefix (0..51 including Z0, X1, delta T1, Z1, X2, delta T2) matches byte-for-byte!
  assert.equal(findCommonPrefix(r2.messages.slice(0, -7), r3.messages).preserved, true);
  assert.ok(r3.messages[r0LoreIdx].content.includes('(34/100)'));
  assert.ok(r3.messages.at(-8).content.includes('(82/100)'));
  assert.ok(r3.messages.at(-2).content.includes('Memory Summary v3'));
});

test('Shifted post-suffix detection handles repeated identical user prompts ("다음 이어서 계속") without swallowing earlier replies', async () => {
  const jev = makeMockJev();
  const makePrompt = (day, completedTurns, memVer) => [
    { role: 'system', content: 'Static System Rules\n'.repeat(30) },
    { role: 'user', content: `Lorebook\n<Status>\nDay: ${day}\n</Status>\nTail` },
    { role: 'system', content: '[Start a new chat]' },
    ...completedTurns,
    { role: 'user', content: '[Depth-1 Card] Always follow narrative style rules strictly.' },
    { role: 'user', content: '다음 이어서 계속' },
    { role: 'assistant', content: '[Static Post Card 1] '.repeat(8) },
    { role: 'system', content: `[Memory v${memVer}] Rolling summary update ${memVer}` },
    { role: 'user', content: '[Static Post Card 2] '.repeat(8) },
  ];

  // Even without chatMeta.storeMessageCount, shifted suffix growth must not trigger reroll or over-scan!
  const raw0 = makePrompt(1, [], 0);
  const r0 = await processRequestTurn({
    scopeKey: 's_repeat_shifted',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const raw1 = makePrompt(
    2,
    [
      { role: 'user', content: '다음 이어서 계속' },
      { role: 'system', content: 'assistant: unique reply 1' },
    ],
    1
  );
  const r1 = await processRequestTurn({
    scopeKey: 's_repeat_shifted',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.diag.shiftedPost, 5);

  const raw2 = makePrompt(
    3,
    [
      { role: 'user', content: '다음 이어서 계속' },
      { role: 'system', content: 'assistant: unique reply 1' },
      { role: 'user', content: '다음 이어서 계속' },
      { role: 'system', content: 'assistant: unique reply 2' },
    ],
    2
  );
  const r2 = await processRequestTurn({
    scopeKey: 's_repeat_shifted',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.diag.shiftedPost, 5); // Must NOT over-scan into unique reply 1!
  assert.equal(r2.prefixPreserved, true);
  assert.equal(findCommonPrefix(r1.messages.slice(0, -5), r2.messages).preserved, true);
});

test('promotePreChatMessages is preset/position-agnostic and safely protects OOC pairs, multimodal images, examples, and live chat turns', () => {
  const preChat = [
    { role: 'user', content: `# World Setting at Index 0\n${'World background text. '.repeat(30)}` },
    { role: 'user', content: '[OOC] Please confirm roleplay tone.' },
    { role: 'assistant', content: 'Understood, I will keep the requested tone.' },
    { role: 'user', content: 'Lorebook part A (short lead-in)' },
    { role: 'user', content: `Lorebook part B\n${'Deep lore details. '.repeat(30)}` },
    { role: 'system', content: '# Glossary' },
    { role: 'user', content: 'Reference map image', multimodals: [{ type: 'image', base64: 'data:image/png;base64,AAA' }] },
    { role: 'user', name: 'example_user', content: 'Example user dialogue line '.repeat(25) },
    { role: 'user', content: '[System] Compressed history note' },
    { role: 'system', content: '[Start a new chat]' },
  ];

  // 'smart' mode: promotes #0 (world at index 0!), #3+#4 (multi-msg lorebook run), and #8 ([System]),
  // while keeping #1/#2 (OOC pair), #6 (multimodal), and #7 (example_user) untouched!
  const smart = promotePreChatMessages(preChat, { mode: 'smart', hasLaterNonSystem: true });
  assert.equal(smart.promotedCount, 4);
  assert.equal(smart.messages[0].role, 'system');
  assert.equal(smart.messages[1].role, 'user');
  assert.equal(smart.messages[2].role, 'assistant');
  assert.equal(smart.messages[3].role, 'system');
  assert.equal(smart.messages[4].role, 'system');
  assert.equal(smart.messages[6].role, 'user'); // multimodal protected!
  assert.equal(smart.messages[7].role, 'user'); // example_user protected!
  assert.equal(smart.messages[8].role, 'system');

  // 'all_prechat' mode: also promotes #1 (OOC user), still protects multimodal (#6) & example (#7)
  const allPre = promotePreChatMessages(preChat, { mode: 'all_prechat', hasLaterNonSystem: true });
  assert.equal(allPre.promotedCount, 5);
  assert.equal(allPre.messages[1].role, 'system');
  assert.equal(allPre.messages[6].role, 'user');
  assert.equal(allPre.messages[7].role, 'user');

  // 'off' mode: zero modifications
  const off = promotePreChatMessages(preChat, { mode: 'off', hasLaterNonSystem: true });
  assert.equal(off.promotedCount, 0);
  assert.equal(off.messages[0].role, 'user');
  assert.equal(off.messages[4].role, 'user');
});

test('Switching preChatSystemPromotion mode (or upgrading from an older snapshot) auto-rebases cleanly while preserving learned blueprint', async () => {
  const jev = makeMockJev();
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const worldBlock = `# Overall Lore\n${'Static world bible paragraph.\n'.repeat(40)}`;
  const raw1 = [
    { role: 'system', content: 'Policy prompt' },
    { role: 'user', content: worldBlock },
    { role: 'user', content: '[OOC] Stay concise.' },
    { role: 'assistant', content: 'Will do.' },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'user', memo: 'u1', removable: true, content: '안녕' },
  ];

  // Start with mode = 'off' (simulates pre-v0.2.5 snapshot or user disabling promotion)
  const rOff = await processRequestTurn({
    scopeKey: 's_promo_switch',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, preChatSystemPromotion: 'off' },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(rOff.outcome, 'baseline_created');
  assert.equal(rOff.messages[1].role, 'user'); // unpromoted when off
  assert.equal(rOff.diag.promotedSystem, 0);

  // Attach a synthetic learned blueprint slot to verify promotion_mode_changed preserves it!
  const stateWithBlueprint = {
    ...rOff.nextScopeState,
    blueprint: {
      ...rOff.nextScopeState.blueprint,
      slots: {
        'user:1:body': { slotKey: 'user:1:body', action: 'relocate_to_tail', learnedFromTurns: 3, hitCount: 2 },
      },
    },
  };

  // Switch to 'smart' -> triggers clean promotion_mode_changed auto_rebase preserving blueprint!
  const raw2 = [
    ...raw1,
    { role: 'assistant', memo: 'a1', removable: true, content: '반가워' },
    { role: 'user', memo: 'u2', removable: true, content: '다음' },
  ];
  const rSmart = await processRequestTurn({
    scopeKey: 's_promo_switch',
    currRawMessages: raw2,
    prevScopeState: stateWithBlueprint,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, preChatSystemPromotion: 'smart' },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(rSmart.outcome, 'auto_rebase');
  assert.equal(rSmart.reason, 'promotion_mode_changed');
  assert.equal(rSmart.messages[1].role, 'system'); // World block promoted immediately!
  assert.equal(rSmart.messages[2].role, 'user');   // OOC pair preserved!
  assert.equal(rSmart.messages[3].role, 'assistant');
  assert.equal(rSmart.diag.promotedSystem, 1);
  assert.equal(Object.keys(rSmart.nextScopeState.blueprint.slots).length, 1); // Blueprint preserved!
});

test('hoistToTop consolidates mid-preChat system & promoted user blocks before OOC pairs in chronological order while keeping NewChat at the chat boundary', async () => {
  const preChat = [
    { role: 'system', content: '<policy>Platform Safety</policy>' },
    { role: 'user', content: '[OOC] Tone rule 1' },
    { role: 'assistant', content: 'Acknowledged 1' },
    { role: 'user', content: '[OOC] Tone rule 2' },
    { role: 'assistant', content: 'Acknowledged 2' },
    { role: 'user', content: `# Overall\n${'World setting text.\n'.repeat(30)}` },
    { role: 'system', content: '# Glossary\nTerm A = B' },
    { role: 'user', content: `[System] Lorebook\n${'Lorebook content.\n'.repeat(30)}` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'user', content: `[System] Turn 1 user summary\n${'Summary line.\n'.repeat(20)}` },
    { role: 'system', content: 'assistant: ## Response Turn 1' },
  ];

  const hoisted = promotePreChatMessages(preChat, {
    mode: 'smart',
    hoistToTop: true,
    hasLaterNonSystem: true,
  });

  // 3 promoted user blocks (#Overall, Lorebook, Turn 1 summary) + 2 existing mid-system blocks (#Glossary, Response Turn 1)
  // = 5 hoisted blocks moved right after <policy>, keeping exact chronological order!
  assert.equal(hoisted.promotedCount, 3);
  assert.equal(hoisted.hoistedCount, 5);
  assert.equal(hoisted.messages.length, preChat.length);
  assert.deepEqual(
    hoisted.messages.slice(0, 6).map((m) => [m.role, m.content.split('\n')[0]]),
    [
      ['system', '<policy>Platform Safety</policy>'],
      ['system', '# Overall'],
      ['system', '# Glossary'],
      ['system', '[System] Lorebook'],
      ['system', '[System] Turn 1 user summary'],
      ['system', 'assistant: ## Response Turn 1'],
    ]
  );
  // OOC pairs stay intact right after the contiguous top system zone, followed by [Start a new chat]!
  assert.deepEqual(
    hoisted.messages.slice(6).map((m) => [m.role, m.content]),
    [
      ['user', '[OOC] Tone rule 1'],
      ['assistant', 'Acknowledged 1'],
      ['user', '[OOC] Tone rule 2'],
      ['assistant', 'Acknowledged 2'],
      ['system', '[Start a new chat]'],
    ]
  );
  assert.ok(hoisted.topSystemChars > 1000);

  // Verify upgrading from a v0.2.5 snapshot (hoistSystemPreChat: undefined/false) to v0.2.6 (true)
  // triggers clean promotion_mode_changed auto-rebase preserving blueprint!
  const jev = makeMockJev();
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const raw1 = [
    ...preChat,
    { role: 'user', memo: 'u1', removable: true, content: 'Hello' },
  ];
  const rV25 = await processRequestTurn({
    scopeKey: 's_hoist_upgrade',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, preChatSystemPromotion: 'smart', hoistSystemPreChat: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(rV25.diag.hoistedSystem, 0);
  // Simulate v0.2.5 snapshot lacking hoistSystemPreChat flag but carrying a learned blueprint
  const v25State = {
    ...rV25.nextScopeState,
    blueprint: {
      ...rV25.nextScopeState.blueprint,
      slots: { 'user:7:body': { slotKey: 'user:7:body', action: 'relocate_to_tail', learnedFromTurns: 3, hitCount: 1 } },
    },
  };
  delete v25State.hoistSystemPreChat;

  const raw2 = [
    ...raw1,
    { role: 'assistant', memo: 'a1', removable: true, content: 'Hi' },
    { role: 'user', memo: 'u2', removable: true, content: 'Next' },
  ];
  const rV26 = await processRequestTurn({
    scopeKey: 's_hoist_upgrade',
    currRawMessages: raw2,
    prevScopeState: v25State,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, preChatSystemPromotion: 'smart', hoistSystemPreChat: true },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(rV26.outcome, 'auto_rebase');
  assert.equal(rV26.reason, 'promotion_mode_changed');
  assert.equal(rV26.diag.hoistedSystem, 5);
  assert.ok(rV26.diag.topSystemChars > 1000);
  assert.equal(rV26.messages.slice(0, 6).every((m) => m.role === 'system'), true);
  assert.equal(Object.keys(rV26.nextScopeState.blueprint.slots).length, 1);
});

test('v0.3.0 3-call pipeline: Call #1 hoists static post cards & freezes rolling memory, breaking the 2049-token deadzone while preserving prefix and additive memory across 4 turns + routine reset', async () => {
  let layoutCalls = 0;
  let diffCalls = 0;
  let refineCalls = 0;

  const mockLayoutFn = async ({ candidateSlots }) => {
    layoutCalls += 1;
    // Active turn Z must NEVER appear in candidateSlots (deterministically locked!)
    assert.ok(
      !candidateSlots.some((s) => s.currContent.includes('Turn ') && s.currContent.includes('user input')),
      'Active user input slot must be deterministically locked out of Call #1 candidates'
    );
    return {
      ok: true,
      callCount: 1,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 120,
      usage: { inputTokens: 1200, outputTokens: 30, costUsd: 0.00005 },
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        slotIdx: s.slotIdx,
        role: s.role,
        isStatic: s.isStatic,
        action: s.isStatic ? 'hoist_static_to_prefix' : 'freeze_base_and_diff',
        hoistRole: 'system',
        actionConfidence: 0.94,
        recencyProb: 0.12,
        locked: false,
      })),
    };
  };

  const mockDiffFn = async ({ hunks, maxBatches }) => {
    diffCalls += 1;
    assert.ok(maxBatches >= 1 && maxBatches <= 3);
    return {
      ok: true,
      callCount: 1,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 150,
      usage: { inputTokens: 800, outputTokens: 25, costUsd: 0.000033 },
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph')
          ? 'L1_paragraph'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.92,
        sourceCategory: h.isFrozenTailSlot ? 'memory_summary' : 'status_tracker',
        sourceConfidence: 0.94,
        contradictionProb: 0.2,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.7,
      })),
    };
  };

  const mockRefineFn = async () => {
    refineCalls += 1;
    return { ok: true, callCount: 1, decisions: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, latencyMs: 50 };
  };

  const largeStaticC = `## Static World Codex C\n${'Detailed codex lore entry for realm rules. '.repeat(80)}`;
  const largeStaticD = `## Static NPC Roster D\n${'Detailed faction alliance description. '.repeat(80)}`;
  const largeStaticE = `## Static Style Guide E\n${'Detailed narrative tone and cadence notes. '.repeat(80)}`;
  const baseMemIntro = '<memory>\nEpisode 0: Prologue in the northern citadel with full historical background. '.repeat(60);

  const makePrompt = ({ withdrawal, completedTurns, activeUserText, episodes }) => [
    { role: 'system', content: `<policy>Platform Safety</policy>\n${'Safety rule.\n'.repeat(25)}` },
    { role: 'user', content: '[OOC] Confirm roleplay rules.' },
    { role: 'assistant', content: 'Confirmed, following all rules.' },
    {
      role: 'user',
      content: `# World Lore\n${'Static world history.\n'.repeat(40)}\nCurrent Withdrawal Status: Lv.0 (${withdrawal}/100)\n${'Static tail lore.\n'.repeat(20)}`,
    },
    { role: 'system', content: '[Start a new chat]' },
    ...completedTurns,
    // 7-message shifted trailing post-chat suffix: [A, Z, C, D, E, M, F]
    { role: 'user', content: '[Depth-1] Keep scene immersive.' }, // A (tiny <160 chars -> locked keep_at_tail)
    { role: 'user', content: activeUserText }, // Z (active user input -> locked active_turn_slot!)
    { role: 'user', content: largeStaticC }, // C (static -> hoist_static_to_prefix)
    { role: 'user', content: largeStaticD }, // D (static -> hoist_static_to_prefix)
    { role: 'user', content: largeStaticE }, // E (static -> hoist_static_to_prefix)
    { role: 'user', content: `${baseMemIntro}\n\n${episodes.join('\n\n')}\n</memory>` }, // M (mutating -> freeze_base_and_diff)
    { role: 'user', content: '[Final] Write in vivid Korean prose.' }, // F (tiny <160 chars -> locked keep_at_tail)
  ];

  // Turn 0: Baseline (0 Jev calls)
  const raw0 = makePrompt({
    withdrawal: 34,
    completedTurns: [],
    activeUserText: 'Turn 0 user input: examine the gate',
    episodes: ['Episode 1: Arrived at the northern gate at dusk.'],
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v030_deadzone',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiffFn,
    evaluateTailLayoutFn: mockLayoutFn,
    evaluateTailRefinementFn: mockRefineFn,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(layoutCalls, 0);
  assert.equal(diffCalls, 0);

  // Measure Turn 0's leading contiguous system zone (Checkpoint #1)
  let t0LeadSysEnd = 0;
  while (t0LeadSysEnd < r0.messages.length && r0.messages[t0LeadSysEnd].role === 'system') {
    t0LeadSysEnd += 1;
  }
  assert.ok(t0LeadSysEnd >= 2); // <policy> + hoisted # World Lore

  // Turn 1: Call #1 appends C, D, E and M1 after the new chat.
  //         Call #2 relocates preChat withdrawal diff. Total = 2 calls (<= 3).
  const raw1 = makePrompt({
    withdrawal: 52,
    completedTurns: [
      { role: 'user', content: 'Turn 0 user input: examine the gate' },
      { role: 'assistant', content: 'Turn 0 assistant reply: the iron gate creaks open.' },
    ],
    activeUserText: 'Turn 1 user input: step inside the courtyard',
    episodes: [
      'Episode 1: Arrived at the northern gate at dusk.',
      'Episode 2: Stepped past the iron gate into the snowy courtyard.',
    ],
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v030_deadzone',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiffFn,
    evaluateTailLayoutFn: mockLayoutFn,
    evaluateTailRefinementFn: mockRefineFn,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.diag.shiftedPost, 7);
  assert.equal(r1.diag.hoistedTailSlots, 3); // C, D, E
  assert.equal(r1.diag.frozenMemorySlots, 1); // M
  assert.equal(layoutCalls, 1);
  assert.equal(diffCalls, 1);
  assert.equal(refineCalls, 0);
  assert.equal(r1.summary.jevCallsUsed, 2);
  assert.ok(r1.diag.keptTailTokens < 500, `Kept tail must be far below 2049 deadzone, got ${r1.diag.keptTailTokens}`);
  // Turn 0's leading system zone MUST remain 100% byte-identical on Turn 1 (zero cold turn for Checkpoint #1!)
  assert.equal(findCommonPrefix(r0.messages.slice(0, t0LeadSysEnd), r1.messages).preserved, true);
  assert.notEqual(r1.messages[t0LeadSysEnd].role, 'system');
  assert.deepEqual(r1.nextScopeState.frozenPreChat, r0.nextScopeState.frozenPreChat);
  assert.equal(r1.diag.newlyDynamicFrozen, 4);
  assert.deepEqual(r1.nextScopeState.frozenSentPrefix.slice(-4), raw1.slice(-5, -1));
  // Tail only keeps [A, Z1, F] (length 3, NO C/D/E/M duplication at the tail!)
  assert.equal(r1.nextScopeState.lastPostMessages.length, 3);
  assert.ok(r1.nextScopeState.lastPostMessages[1].content.includes('Turn 1 user input'));
  assert.ok(!r1.nextScopeState.lastPostMessages.some((m) => m.content.includes('Static World Codex C')));

  // Turn 2: Reuses tailPlan (0 Call #1 calls!). M2 appends Episode 3 -> ONLY Episode 3 is diffed to tail!
  const raw2 = makePrompt({
    withdrawal: 68,
    completedTurns: [
      { role: 'user', content: 'Turn 0 user input: examine the gate' },
      { role: 'assistant', content: 'Turn 0 assistant reply: the iron gate creaks open.' },
      { role: 'user', content: 'Turn 1 user input: step inside the courtyard' },
      { role: 'assistant', content: 'Turn 1 assistant reply: lanterns flicker along the stone wall.' },
    ],
    activeUserText: 'Turn 2 user input: talk to the watchman',
    episodes: [
      'Episode 1: Arrived at the northern gate at dusk.',
      'Episode 2: Stepped past the iron gate into the snowy courtyard.',
      'Episode 3: Spoke with the watchman beside the brazier about the missing seal.',
    ],
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v030_deadzone',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiffFn,
    evaluateTailLayoutFn: mockLayoutFn,
    evaluateTailRefinementFn: mockRefineFn,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(layoutCalls, 1); // ZERO extra Call #1 calls!
  assert.equal(diffCalls, 2);
  assert.equal(r2.prefixPreserved, true);
  // ENTIRE Turn 1 frozenSentPrefix (everything except the tiny 3-msg tail [A, Z1, F]) is 100% byte-identical!
  assert.equal(findCommonPrefix(r1.messages.slice(0, -3), r2.messages).preserved, true);
  // Turn 2 delta contains ONLY Episode 3 (not the 60-line prologue!) and updated withdrawal 68/100
  const t2Delta = r2.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(t2Delta.content.includes('Episode 3'));
  assert.ok(!t2Delta.content.includes('Episode 0: Prologue'));
  assert.ok(t2Delta.content.includes('(68/100)'));

  // Turn 3: M3 appends Episode 4 -> additive chronological memory must NOT supersede Episode 3!
  const raw3 = makePrompt({
    withdrawal: 82,
    completedTurns: [
      { role: 'user', content: 'Turn 0 user input: examine the gate' },
      { role: 'assistant', content: 'Turn 0 assistant reply: the iron gate creaks open.' },
      { role: 'user', content: 'Turn 1 user input: step inside the courtyard' },
      { role: 'assistant', content: 'Turn 1 assistant reply: lanterns flicker along the stone wall.' },
      { role: 'user', content: 'Turn 2 user input: talk to the watchman' },
      { role: 'assistant', content: 'Turn 2 assistant reply: the watchman hands over a brass key.' },
    ],
    activeUserText: 'Turn 3 user input: unlock the archive door',
    episodes: [
      'Episode 1: Arrived at the northern gate at dusk.',
      'Episode 2: Stepped past the iron gate into the snowy courtyard.',
      'Episode 3: Spoke with the watchman beside the brazier about the missing seal.',
      'Episode 4: Received the brass archive key and opened the cellar stairs.',
    ],
  });
  const r3 = await processRequestTurn({
    scopeKey: 's_v030_deadzone',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiffFn,
    evaluateTailLayoutFn: mockLayoutFn,
    evaluateTailRefinementFn: mockRefineFn,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(layoutCalls, 1);
  assert.equal(r3.prefixPreserved, true);
  assert.equal(findCommonPrefix(r2.messages.slice(0, -3), r3.messages).preserved, true);
  const t3Delta = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(t3Delta.content.includes('Episode 4'));
  // Episode 4 must NOT have `supersedes=` pointing at Episode 3's memory entry!
  const ep4Tag = t3Delta.content.match(/<update_entry[^>]*category="memory_summary"[^>]*>/);
  assert.ok(ep4Tag && !ep4Tag[0].includes('supersedes='), `Additive memory entry must not supersede previous episode: ${ep4Tag?.[0]}`);

  // Routine Epoch Reset (implicit TTL expired) preserves tailPlan with 0 extra Call #1 calls!
  const rReset = await processRequestTurn({
    scopeKey: 's_v030_deadzone',
    currRawMessages: raw3.map((m, idx) =>
      idx === raw3.length - 6 ? { ...m, content: 'Turn 4 user input after long break' } : m
    ),
    prevScopeState: r3.nextScopeState,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, implicitTtlSeconds: 60 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiffFn,
    evaluateTailLayoutFn: mockLayoutFn,
    evaluateTailRefinementFn: mockRefineFn,
    nowMs: 4000 + 120_000,
  });
  assert.equal(rReset.outcome, 'auto_rebase');
  assert.equal(rReset.reason, 'implicit_ttl_expired');
  assert.equal(layoutCalls, 1); // Preserved tailPlan across routine reset with 0 Call #1 calls!
  assert.equal(rReset.nextScopeState.frozenTailSlots.length, 4);
  assert.equal(rReset.nextScopeState.lastPostMessages.length, 3);
  assert.ok(rReset.messages.slice(0, t0LeadSysEnd + 4).every((m) => m.role === 'system'));
});

const sysCard = (content) => ({ role: 'system', content });
const rules = sysCard(LONG_STATIC_SYSTEM.repeat(12));
const start = { role: 'user', memo: 'u1', content: 'Open the gate' };
const reply = { role: 'assistant', memo: 'a1', content: 'It opens.' };
const next = { role: 'user', memo: 'u2', content: 'Enter the courtyard' };
const archive = sysCard('Archive of the northern kingdom. '.repeat(210));
const footer = sysCard('Stay in character.');

function memoTurn(chat, prevScopeState = null, store = chat) {
  const ids = new Set((store ?? chat).map((m) => m.memo).filter(Boolean));
  return processRequestTurn({
    scopeKey: 'memo-replacement',
    currRawMessages: [rules, ...chat],
    prevScopeState,
    chatMessageIds: ids,
    chatMeta: store && { allChatIds: ids, disabledChatIds: new Set(), storeMessageCount: ids.size },
    settings: DEFAULT_SETTINGS,
    apiKey: 'test',
    evaluateJevFn: makeMockJev(),
  });
}

test('v0.6.16: D 35 -> 36 replaces the first memo-only user without duplicating cards', async () => {
  const opening = [
    { role: 'assistant', removable: true, content: 'Welcome.' },
    { role: 'user', content: 'Choose a path.' },
    { role: 'user', content: 'Go.' },
  ];
  const post = { role: 'user', content: 'Post instruction' };
  const base = await memoTurn([...opening, start, post]);
  assert.equal(base.nextScopeState.beforeLastTurn, null);
  const chat = [...opening, next, { ...post, content: 'Updated post' }];
  const r = await memoTurn(chat, base.nextScopeState);
  assert.equal(r.outcome, 'auto_rebase');
  assert.equal(r.reason, 'past_chat_deleted');
  assert.deepEqual(r.messages, [rules, ...chat]);
  assert.deepEqual(r.nextScopeState.frozenSentPrefix, [rules, ...opening, next]);
  const replay = await memoTurn(chat, r.nextScopeState);
  assert.equal(replay.outcome, 'fast_path_replay');
  assert.deepEqual(replay.messages, r.messages);
});

test('v0.6.16: replacing a later memo-only user discards the stale turn and its cards', async () => {
  const base = await memoTurn([start]);
  const prefix = [start, reply, { role: 'user', content: 'Room card' }];
  const prev = await memoTurn([...prefix, next], base.nextScopeState);
  assert.ok(prev.nextScopeState.beforeLastTurn);
  const chat = [...prefix, { ...next, memo: 'u3', content: 'Stay outside' }];
  const r = await memoTurn(chat, prev.nextScopeState);
  assert.equal(r.outcome, 'auto_rebase');
  assert.equal(r.reason, 'past_chat_deleted');
  assert.deepEqual(r.messages, [rules, ...chat]);
  assert.deepEqual(r.nextScopeState.frozenSentPrefix, [rules, ...chat]);
  assert.equal(r.nextScopeState.beforeLastTurn, null);
});

test('v0.6.17: a shrinking sliding prefix drops absorbed turns and their card', async () => {
  const store = Array.from({ length: 11 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 'm' + (i + 1),
    content: 'Turn ' + (i + 1),
    removable: true,
  }));
  const [first, , u3, a4, u5, a6, u7, a8, u9, a10, u11] = store;
  const u1 = { ...first, memo: ' m1 ' };
  const card = { role: 'user', content: 'Old room card' };
  const run = (n, chat, prev) =>
    memoTurn([sysCard('Day ' + n), ...chat], prev?.nextScopeState, store.slice(0, n));
  const start = await run(3, [u1, card, u3]);
  const base = await run(5, [u1, card, u3, a4, u5], start);
  const grown = await run(7, [u1, card, u3, u5, a6, u7], base);
  const prefix = base.nextScopeState.frozenPreChat;
  assert.deepEqual(grown.nextScopeState.frozenPreChat, [...prefix, u1, card, u3]);
  const deltas = grown.messages.filter((m) => m.name === DELTA_MSG_NAME);
  assert.equal(deltas.length, 2);

  const cut = await run(9, [u7, a8, u9], grown);
  assert.equal(cut.diag.frontTrimmed, 4);
  const after = await run(11, [u9, a10, u11], cut);
  for (const [r, live, pins] of [[cut, [u7, a8, u9], 1], [after, [u9, a10, u11], 2]]) {
    assert.equal(r.prefixPreserved, true, r.reason);
    assert.deepEqual(r.nextScopeState.frozenPreChat, prefix);
    assert.deepEqual(r.messages.filter((m) => m.name !== DELTA_MSG_NAME), [...prefix, ...live]);
    assert.equal(r.diag.pinnedSlidingTurns, pins);
    assert.deepEqual(r.messages.slice(prefix.length, prefix.length + pins), deltas.slice(0, pins));
  }
});

test('v0.6.16: normal growth and sliding past a live user stay on the fast path', async () => {
  const base = await memoTurn([start]);
  const store = [start, reply, next];
  const window = store.slice(1);
  for (const [chat, db] of [[store, store], [window, store], [window, null]]) {
    const r = await memoTurn(chat, base.nextScopeState, db);
    assert.equal(r.outcome, 'fast_path');
    assert.deepEqual(r.messages, [rules, ...chat]);
  }
});

test('v0.6.15: identical interior depth-card move takes zero-hunk fast path with debug counters', async () => {
  const turns = Array.from({ length: 13 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 'm' + i,
    content: 'Turn ' + i,
  }));
  const chatMessageIds = new Set(turns.map((m) => m.memo));
  const depthCard = { role: 'system', content: '[Memory]\n' + 'World history note.\n'.repeat(150) + 'Day 1' };
  const prompt = (len, depthPos, card = depthCard) => [
    rules,
    ...turns.slice(0, depthPos),
    card,
    ...turns.slice(depthPos, len),
  ];
  let jevCalls = 0;
  const evaluateJevFn = async () => {
    jevCalls += 1;
    return { ok: true, callCount: 1, decisions: [] };
  };
  for (const debugLogging of [true, false]) {
    jevCalls = 0;
    const settings = { ...DEFAULT_SETTINGS, debugLogging, tailOptimizationEnabled: false };
    const base = await processRequestTurn({
      scopeKey: 'interior-' + debugLogging,
      currRawMessages: prompt(11, 4),
      chatMessageIds,
      apiKey: 'test',
      settings,
      evaluateJevFn,
    });
    const nextTurn = await processRequestTurn({
      scopeKey: 'interior-' + debugLogging,
      currRawMessages: prompt(13, 6),
      prevScopeState: base.nextScopeState,
      chatMessageIds,
      apiKey: 'test',
      settings,
      evaluateJevFn,
    });
    assert.equal(nextTurn.outcome, 'fast_path');
    assert.equal(jevCalls, 0);
    assert.equal(nextTurn.messages.filter((m) => m.content === depthCard.content).length, 1);
    assert.equal(nextTurn.diag.interiorMovedExact, debugLogging ? 1 : undefined);
    assert.equal(nextTurn.diag.interiorMovedEdited, undefined);
  }
});

test('v0.6.14: count only sent hunks and relocate the capped suffix', async () => {
  const { evaluateHunksWithJev } = await import('../src/jev-client.js');
  let sent = 0;
  const args = {
    scopeKey: 'capped', chatMessageIds: new Set(['u1', 'a1', 'u2']), apiKey: 'test',
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, maxStateBytes: 4000 },
    evaluateJevFn: (req) => evaluateHunksWithJev({
      ...req,
      fetchFn: async (_, { body }) => {
        sent += JSON.parse(body).state.hunks.length;
        return { ok: true, json: async () => ({ answers: {} }) };
      },
    }),
  };
  const base = await processRequestTurn({ ...args, currRawMessages: [rules, start] });
  const cards = Array.from({ length: 6 }, (_, i) => sysCard('New directive ' + i));
  const r = await processRequestTurn({
    ...args, prevScopeState: base.nextScopeState,
    currRawMessages: [rules, ...cards, start, reply, next],
  });
  assert.equal(r.diag.hunkCount, cards.length);
  assert.ok(sent > 0 && sent < cards.length);
  assert.equal(r.summary.jevEvaluatedCount, sent);
  assert.equal(r.summary.relocatedCount, cards.length);
});

test('partial JEV failure preserves raw messages and accounts for successful batches', async () => {
  const { evaluateHunksWithJev } = await import('../src/jev-client.js');
  let calls = 0;
  const fetchFn = async () => {
    if (++calls === 2) return new Response(null, { status: 502 });
    return Response.json({
      model: 'jev-test', answers: {}, usage: { input_tokens: 500, output_tokens: 30, cost: 0.000021 },
    });
  };
  const args = {
    scopeKey: 'partial', chatMessageIds: new Set(['u1', 'a1', 'u2']), apiKey: 'test',
    settings: { ...DEFAULT_SETTINGS, maxHunksPerBatch: 1 },
    evaluateJevFn: (req) => evaluateHunksWithJev({ ...req, fetchFn }),
  };
  const base = await processRequestTurn({ ...args, currRawMessages: [rules, start] });
  const raw = [rules, sysCard('Day 2'), sysCard('HP 80'), sysCard('Rain'), start, reply, next];
  const { outcome, messages, jevResult } = await processRequestTurn({
    ...args, prevScopeState: base.nextScopeState, currRawMessages: raw,
  });
  assert.equal(outcome, 'fail_open');
  assert.deepEqual(messages, raw);
  assert.equal(jevResult.ok, false);
  assert.equal(jevResult.callCount, 3);
  assert.equal(jevResult.httpStatus, 502);
  assert.equal(jevResult.resolvedModel, 'jev-test');
  assert.deepEqual(jevResult.usage, { inputTokens: 1000, outputTokens: 60, costUsd: 0.000042 });
  assert.equal(jevResult.stages[0].inputTokens, 1000);
  assert.equal(jevResult.stages[0].costUsd, 0.000042);
  assert.deepEqual(jevResult.decisions, []);
});

function tailTurns(settings = {}, options = {}) {
  let calls = 0;
  const run = (currRawMessages, prevScopeState = null, chatMeta = null) => processRequestTurn({
    scopeKey: 'tail-boundary',
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    currRawMessages, prevScopeState, chatMeta,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, ...settings },
    apiKey: 'test',
    evaluateJevFn: makeMockJev({ sourceCategory: 'memory_summary' }),
    evaluateTailLayoutFn: async ({ candidateSlots }) => {
      calls++;
      return {
        ok: true, callCount: 1,
        decisions: candidateSlots.map(({ negOffset, isStatic }) => ({
          negOffset, hoistRole: 'system',
          action: isStatic ? 'hoist_static_to_prefix' : 'freeze_base_and_diff',
          updateMode: isStatic ? null : 'append_only',
        })),
      };
    },
    ...options,
  });
  return { run, calls: () => calls };
}

const churnKey = hashText('system\0Rolling card');
const churnChat = [start, reply, next,
  { ...reply, memo: 'a2' }, { ...next, memo: 'u3' },
  { ...reply, memo: 'a3' }, { ...next, memo: 'u4' }];

function churnTurns(settings = {}, hooks = {}) {
  const { run } = tailTurns({ maxChangeRatio: 1, maxDeltaTokens: 60000, ...settings }, {
    nowMs: 1000, chatMessageIds: new Set(churnChat.map((m) => m.memo)),
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L0_line' }), ...hooks,
  });
  return (n, post, prev) => run([rules, ...churnChat.slice(0, 2 * n + 1), ...post], prev);
}

// ASCII costs one token per 3.8 chars. Only the last line changes.
function churnCard(ch, raw = 5000, diff = 4625) {
  const line = ch.repeat(Math.floor(diff * 3.8));
  return sysCard('Rolling card\n'.padEnd(Math.floor(raw * 3.8) - line.length - 1, '.') + '\n' + line);
}

async function checkChurn(neg, raw, cost, hot) {
  const turn = churnTurns();
  const dynamic = neg === 101;
  const post = (ch) => [archive, churnCard(ch, raw, cost), ...Array(dynamic ? 0 : neg - 1).fill(footer)];
  let state = (await turn(0, dynamic ? [archive] : post('a'))).nextScopeState;
  if (dynamic) state = (await turn(1, post('a'), state)).nextScopeState;
  for (const hit of [1, 2]) {
    const r = await turn(hit + Number(dynamic), post('abc'[hit]), state);
    const [s] = r.diag.tailSlotDiff;
    assert.deepEqual([s.neg, s.rawTok, s.diffTok, s.deltaTok], [neg, raw, cost, cost]);
    state = r.nextScopeState;
    assert.deepEqual(state.tailChurn, hot ? { [churnKey]: hit } : undefined);
    assert.ok(state.frozenTailSlots.some((slot) => slot.negOffset === neg));
  }
}

test('v0.6.18: K reserves both expensive slots after two hits without evicting the base', async () => {
  for (const [neg, raw, cost] of [[1, 5000, 4625], [101, 17300, 11418]]) {
    await checkChurn(neg, raw, cost, true);
  }
});

test('v0.6.18: K, H and J control slots stay frozen through repeated changes', async () => {
  for (const [neg, raw, cost] of [
    [4, 7664, 81], [5, 1139, 881], [7, 1886, 693],
    [14, 2331, 1459], [11, 1948, 140],
    [1, 2143, 1499], [1, 3000, 2099],
  ]) await checkChurn(neg, raw, cost, false);
});

test('v0.7.11: extreme-ratio churn (>= 1500 tok & >= 70%) promotes in two turns and demotes on rebase', async () => {
  for (const [neg, raw, cost] of [
    [101, 2261, 2143],
    [1, 2100, 1750],
    [1, 2140, 1500],
  ]) await checkChurn(neg, raw, cost, true);

  const turn = churnTurns({ maxDeltaTokens: 3000 });
  const base = (await turn(0, [churnCard('a', 2100, 1750)])).nextScopeState;
  const hit = (await turn(1, [churnCard('b', 2100, 1750)], base)).nextScopeState;
  assert.deepEqual(hit.tailChurn, { [churnKey]: 1 });
  const r = await turn(2, [churnCard('c', 2100, 1750)], hit);
  assert.equal(r.reason, 'delta_tokens_limit_projected');
  assert.equal(r.diag.churnDemotedSlots, 1);
  assert.deepEqual(r.nextScopeState.tailChurn, { [churnKey]: 'keep' });
  assert.equal(r.nextScopeState.tailPlan.slots[0].action, 'keep_at_tail');
});

async function firstChurnHit(turn) {
  const base = (await turn(0, [churnCard('a')])).nextScopeState;
  const hit = (await turn(1, [churnCard('b')], base)).nextScopeState;
  assert.deepEqual(hit.tailChurn, { [churnKey]: 1 });
  return hit;
}

test('v0.6.18: both cost limits are inclusive and quiet or cheap turns break the streak', async () => {
  for (const [raw, cost, hot] of [[8748, 3499, false], [8000, 4000, true], [10000, 3999, false]]) {
    await checkChurn(1, raw, cost, hot);
  }
  const turn = churnTurns();
  const hit = await firstChurnHit(turn);
  const ignore = churnTurns({}, { evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }) });
  const ignored = await ignore(2, [churnCard('c')], hit);
  assert.equal(ignored.diag.tailSlotDiff[0].deltaTok, 0);
  assert.ok(!Object.hasOwn(ignored.nextScopeState, 'tailChurn'));
  for (const card of [churnCard('b'), sysCard(churnCard('b').content + '\nsmall change')]) {
    const gap = (await turn(2, [card], hit)).nextScopeState;
    assert.ok(!Object.hasOwn(gap, 'tailChurn'));
    assert.deepEqual((await turn(3, [churnCard('d')], gap)).nextScopeState.tailChurn, hit.tailChurn);
  }
});

test('v0.7.11: heavy sawtooth tier progresses h1 -> h2 -> 2, clears on quiet turn, cross-promotes, and protects confirmed keys', async () => {
  for (const [raw, cost] of [[7998, 3999], [10000, 4990]]) {
    const turn = churnTurns();
    const post = (ch) => [archive, churnCard(ch, raw, cost)];
    let state = (await turn(0, post('a'))).nextScopeState;
    for (const [i, expected] of [[1, 'h1'], [2, 'h2'], [3, 2]]) {
      const r = await turn(i, post('abcd'[i]), state);
      const [s] = r.diag.tailSlotDiff;
      assert.deepEqual([s.neg, s.rawTok, s.diffTok, s.deltaTok], [1, raw, cost, cost]);
      state = r.nextScopeState;
      assert.deepEqual(state.tailChurn, { [churnKey]: expected });
      const keeps = resolveChurnKeeps(post('abcd'[i]), state.tailChurn, { includePending: true });
      assert.equal(keeps.indices.size, expected === 2 ? 1 : 0);
    }
  }

  // Quiet or cheap turn clears h1 and h2 cleanly.
  const quietTurn = churnTurns();
  const baseQ = (await quietTurn(0, [churnCard('a', 8356, 3695)])).nextScopeState;
  const h1 = (await quietTurn(1, [churnCard('b', 8356, 3695)], baseQ)).nextScopeState;
  assert.deepEqual(h1.tailChurn, { [churnKey]: 'h1' });
  const h1Gap = (await quietTurn(2, [churnCard('b', 8356, 3695)], h1)).nextScopeState;
  assert.ok(!Object.hasOwn(h1Gap, 'tailChurn'));
  const h2 = (await quietTurn(2, [churnCard('c', 8356, 3695)], h1)).nextScopeState;
  assert.deepEqual(h2.tailChurn, { [churnKey]: 'h2' });
  const h2Gap = (await quietTurn(3, [sysCard(churnCard('c', 8356, 3695).content + '\nsmall change')], h2)).nextScopeState;
  assert.ok(!Object.hasOwn(h2Gap, 'tailChurn'));

  // Bidirectional sawtooth promotion in 2 turns: strong -> heavy and heavy -> strong (fixed raw size).
  const shTurn = churnTurns();
  const shBase = (await shTurn(0, [churnCard('a', 8356, 4625)])).nextScopeState;
  const shHit1 = (await shTurn(1, [churnCard('b', 8356, 4625)], shBase)).nextScopeState;
  assert.deepEqual(shHit1.tailChurn, { [churnKey]: 1 });
  const shHit2 = (await shTurn(2, [churnCard('c', 8356, 3695)], shHit1)).nextScopeState;
  assert.deepEqual(shHit2.tailChurn, { [churnKey]: 2 });

  const hsTurn = churnTurns({ maxDeltaTokens: 8000 });
  const hsBase = (await hsTurn(0, [churnCard('a', 8356, 3695)])).nextScopeState;
  const hsHit1 = (await hsTurn(1, [churnCard('b', 8356, 3695)], hsBase)).nextScopeState;
  assert.deepEqual(hsHit1.tailChurn, { [churnKey]: 'h1' });
  const hsRebase = await hsTurn(2, [churnCard('c', 8356, 4625)], hsHit1);
  assert.equal(hsRebase.reason, 'delta_tokens_limit_projected');
  assert.equal(hsRebase.diag.churnDemotedSlots, 1);
  assert.deepEqual(hsRebase.nextScopeState.tailChurn, { [churnKey]: 'keep' });

  // Eviction at MAX_TAIL_CHURN_KEYS=32 drops pending entries before confirmed ('keep' / 2) entries.
  const evTurn = churnTurns();
  const evBase = (await evTurn(0, [churnCard('a')])).nextScopeState;
  const confirmed = Object.fromEntries(
    Array.from({ length: 32 }, (_, i) => [`confirmed_${i}`, i % 2 ? 'keep' : 2])
  );
  const evRes = await evTurn(1, [churnCard('b')], { ...evBase, tailChurn: confirmed });
  assert.equal(Object.keys(evRes.nextScopeState.tailChurn).length, 32);
  assert.ok(!Object.hasOwn(evRes.nextScopeState.tailChurn, churnKey));
  assert.deepEqual(evRes.nextScopeState.tailChurn, confirmed);
});

test('v0.6.18: deltaTok sums new full/update bodies once, excluding refs and carry', async () => {
  // The public path always supplies an empty carry list. Expose only this builder in a test copy.
  const { readFile } = await import('node:fs/promises');
  const url = new URL('../src/rebuilder.js', import.meta.url);
  const source = (await readFile(url, 'utf8')).replaceAll("from './", "from '" + new URL('.', url));
  const code = source + '\nexport { buildTurnItemsFromResolvedEntries as build };';
  const { build } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const entry = (id, ch) => ({
    hunk: { id, role: 'system', messageIndex: -101, isFrozenTailSlot: true, tailNegOffset: 101 },
    decision: { sourceCategory: 'status_tracker' }, blockText: ch.repeat(380),
  });
  const ref = entry('ref', 'r');
  const prior = build([entry('a', 'a'), ref, entry('carry', 'c')], new Map(), [], 1).turnItems;
  const full = entry('b', 'b');
  const result = build([entry('a', 'x'), full, full, ref], new Map(prior.map((i) => [i.key, i])),
    [prior[2]], 2, null, [{ slotNeg: 101, hash: 'base', chars: 380 }]);
  assert.deepEqual(result.turnItems.map((i) => i.mode), ['update', 'full', 'ref', 'full', 'baseline_ref']);
  assert.deepEqual([...result.deltaTokByNeg], [[101, 200]]);
});

test('v0.6.18: tightening and dropping use only the final selected slot cost', async () => {
  const cards = (ch) => ['Alpha', 'Beta'].map((tag) =>
    sysCard('<' + tag + '>\n' + 'x'.repeat(2800) + '\nvalue ' + ch + '\n</' + tag + '>'));
  const turn = churnTurns({}, {
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L1_paragraph' }),
    evaluateTailRefinementFn: async ({ candidates }) => ({
      ok: true,
      decisions: candidates.map(({ entryId }, i) => ({
        entryId, action: i ? 'drop_redundant_noise' : 'tighten_to_minimal',
      })),
    }),
  });
  const base = await turn(0, cards('a'));
  const r = await turn(1, cards('b'), base.nextScopeState);
  assert.deepEqual([r.summary.refinedTightenedCount, r.summary.refinedDroppedCount], [1, 1]);
  assert.deepEqual(r.diag.tailSlotDiff.map((s) => [s.neg, s.deltaTok]), [[2, 2], [1, 0]]);
});

test('v0.6.18: projected reset consumes the second hit on this same request', async () => {
  const turn = churnTurns({ maxDeltaTokens: 8000 });
  const hit = await firstChurnHit(turn);
  const r = await turn(2, [churnCard('c')], hit);
  assert.equal(r.reason, 'delta_tokens_limit_projected');
  assert.equal(r.diag.tailSlotDiff[0].deltaTok, 4625);
  assert.equal(r.diag.churnDemotedSlots, 1);
  assert.deepEqual(r.nextScopeState.tailChurn, { [churnKey]: 'keep' });
  assert.equal(r.nextScopeState.tailPlan.slots[0].action, 'keep_at_tail');
  assert.equal(hit.tailChurn[churnKey], 1);
});

test('v0.6.18: rollback and snapshot-less rerolls preserve the latest observation', async () => {
  const turn = churnTurns();
  const hit = await firstChurnHit(turn);
  assert.ok(!Object.hasOwn(hit.beforeLastTurn, 'tailChurn'));
  for (const beforeLastTurn of [hit.beforeLastTurn, null]) {
    const r = await turn(1, [churnCard('c')], { ...hit, beforeLastTurn });
    if (beforeLastTurn) assert.equal(r.diag.tailSlotDiff[0].deltaTok, 4625);
    else assert.equal(r.reason, 'baseline_turn_rerolled');
    assert.deepEqual(r.nextScopeState.tailChurn, { [churnKey]: 1 });
  }
});

test('v0.6.18: Continue, replay and failed or pre-JEV turns do not learn', async () => {
  const turn = churnTurns();
  const hit = await firstChurnHit(turn);
  const fail = churnTurns({}, { evaluateJevFn: async () => ({ ok: false, reason: 'http_error' }) });
  const cont = [{ ...reply, memo: 'a2' }, { role: 'user', content: CONTINUE_SENTINEL }, churnCard('b')];
  for (const [expected, r] of [
    ['continue_prefix_preserved', await turn(1, cont, hit)],
    ['identical_request_replay', await turn(1, [churnCard('b')], hit)],
    ['http_error', await fail(2, [churnCard('c')], hit)],
    ['change_ratio_exceeded', await churnTurns({ maxChangeRatio: 0.01 })(2, [churnCard('c')], hit)],
  ]) {
    assert.equal(r.reason, expected);
    assert.deepEqual(r.nextScopeState.tailChurn, { [churnKey]: 1 });
    if (['fail_open', 'auto_rebase'].includes(r.outcome)) assert.equal(r.diag.tailSlotDiff[0].deltaTok, null);
  }
});

test('v0.6.11: editing the last anonymous turn never freezes history into pre-chat', async () => {
  const { run } = tailTurns();
  const chat = (content) => ({ ...sysCard(content), removable: true });
  const turns = Array.from({ length: 25 }, (_, i) => chat('Turn ' + i));
  const prompt = (list) => [rules, ...list.slice(0, -1), sysCard('Depth'), list.at(-1), footer];
  let r = await run(prompt([...turns.slice(0, 14), chat('Draft')]));
  r = await run(prompt(turns.slice(0, 15)), r.nextScopeState);
  assert.equal(r.reason, 'baseline_turn_rerolled');
  const edited = [...turns.slice(0, 22), chat('Edited')];
  const appends = [17, 19, 21, 23].map((n) => turns.slice(0, n));
  for (const list of [...appends, edited]) {
    r = await run(prompt(list), r.nextScopeState, { storeMessageCount: list.length });
    assert.equal(r.nextScopeState.frozenPreChat.length, 1, r.reason);
    assert.deepEqual(r.messages.filter((m) => m.removable).map((m) => m.content),
      list.map((m) => m.content));
  }
  const window = [...edited.slice(14), ...turns.slice(23)];
  r = await run(prompt(window), r.nextScopeState, { storeMessageCount: 25 });
  assert.equal(r.diag.frontTrimmed, 14, r.reason);
  assert.equal(r.nextScopeState.frozenPreChat.length, 1);
});

test('v0.6.11: refinement only sees noise alongside a correction and an added chat turn', async () => {
  const args = {
    scopeKey: 'protect-dialogue', chatMessageIds: new Set(['u1', 'a1', 'u2', 'u3']),
    settings: DEFAULT_SETTINGS, apiKey: 'test',
    evaluateJevFn: async (args) => {
      const result = await makeMockJev({ sourceCategory: 'other_dynamic' })(args);
      result.decisions[0].sourceCategory = 'chat_correction';
      return result;
    },
    evaluateTailRefinementFn: async ({ candidates }) => {
      assert.equal(candidates.length, 2);
      assert.ok(candidates.every((c) => c.selectedText.startsWith('Noise')));
      return { ok: true, decisions: candidates.map(({ entryId }) =>
        ({ entryId, action: 'drop_redundant_noise' })) };
    },
  };
  const header = sysCard(rules.content.repeat(6));
  const answer = { ...sysCard(reply.content), removable: true };
  const base = await processRequestTurn({ ...args, currRawMessages: [header, start, next] });
  const r = await processRequestTurn({
    ...args, prevScopeState: base.nextScopeState,
    currRawMessages: [header, sysCard('Correction '.repeat(160)), sysCard('Noise A '.repeat(300)),
      sysCard('Noise B '.repeat(300)), start, answer, next, { ...start, memo: 'u3' }],
  });
  assert.equal(r.summary.refinedDroppedCount, 2);
  const delta = r.messages.find((m) => m.name === DELTA_MSG_NAME).content;
  assert.ok(delta.includes('Correction') && delta.includes(answer.content));
  assert.ok(!delta.includes('Noise'));
});

// A growing RP preset keeps replies while omitting successively older user prompts.
function rpTurn(n, hidden = [], prev = null, opts = {}) {
  const store = Array.from({ length: 2 * n - 1 }, (_, i) => {
    const memo = (i % 2 ? 'a' : 'u') + (1 + (i >> 1));
    const dbData = opts.text?.[memo] ?? memo;
    const content = i % 2 === 0 && opts.formatUser ? opts.formatUser(dbData, memo) : dbData;
    return { memo, role: i % 2 ? 'assistant' : 'user', dbData, content, removable: true };
  });
  const allChatIds = new Set(store.map((m) => m.memo));
  const chatMeta = {
    allChatIds, disabledChatIds: new Set(), storeMessageCount: store.length,
    chatIdToHash: new Map(store.map((m) => [m.memo, hashText(m.dbData)])),
  };
  const messages = store
    .filter((m) => !['u1', 'u2', ...hidden].includes(m.memo))
    .map(({ dbData: _ignored, ...m }) => m);
  messages.splice(-1, 0, ...(opts.cards || []));
  return {
    scopeKey: 'rp', prevScopeState: prev, chatMessageIds: allChatIds, chatMeta,
    apiKey: 'test', evaluateJevFn: makeMockJev(), hostContextBudget: 270000,
    settings: {
      ...DEFAULT_SETTINGS, preChatSystemPromotion: 'off', debugLogging: true,
      insertPosition: opts.position || 'before_last_user',
    },
    currRawMessages: [
      ...Array.from({ length: 38 }, (_, i) => ({
        role: i < 30 ? 'system' : 'user', content: i === 13 ? opts.status || 'day 1' : 'rule ' + i,
      })),
      ...messages,
    ],
  };
}

test('v0.6.12: 052635383 keeps segments 43/44, real edits and moving cards', async () => {
  const text = { u4: '가'.repeat(88), u5: '나'.repeat(53) };
  const cards = Array.from({ length: 2 }, () => ({ role: 'system', content: 'depth' }));
  let r = await processRequestTurn(rpTurn(8, [], null, { text, cards }));
  for (const n of [9, 10]) {
    const prev = r.nextScopeState;
    const hidden = n === 9 ? ['u4'] : ['u4', 'u5'];
    assert.equal(prev.lastRawMessages[n + 33].memo, hidden.at(-1));
    const args = rpTurn(n, hidden, prev, {
      text: { ...text, a6: 'edited ' + n }, cards, status: 'day ' + n,
    });
    const evaluate = args.evaluateJevFn;
    let seen;
    args.evaluateJevFn = (req) => { seen = req.hunks; return evaluate(req); };
    r = await processRequestTurn(args);
    assert.equal(r.diag.frontTrimmed, 0);
    assert.equal(r.diag.currChatCount, n + 5);
    assert.deepEqual(r.messages.slice(0, prev.frozenSentPrefix.length), prev.frozenSentPrefix);
    assert.deepEqual(r.nextScopeState.preservedHiddenUsers.map((x) => x.id), hidden);
    assert.ok(seen.every((h) => h.changeKind !== 'removed'));
    const edit = seen.find((h) => h.memo === 'a6');
    assert.equal(args.currRawMessages[edit.messageIndex].memo, 'a6');
    assert.equal(prev.lastRawMessages[edit.prevMessageIndex].memo, 'a6');
    assert.ok(r.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('edited ' + n)));
    assert.equal(r.messages.filter((m) => m.content === 'depth').length, 2);
    assert.deepEqual(r.messages.filter((m) => m.memo).slice(-2).map((m) => m.memo), ['a' + (n - 1), 'u' + n]);
  }
});

test('v0.6.12: hidden ledger anchors survive zero-hunk, append, replay and reroll', async () => {
  for (const position of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const turn = (n, prev, status = 'day 2') => processRequestTurn(
      rpTurn(n, n >= 11 ? ['u9'] : [], prev, { position, status })
    );
    const base = await turn(8, null, 'day 1');
    const delta = await turn(9, base.nextScopeState);
    const prior = await turn(10, delta.nextScopeState);
    const omitted = await turn(11, prior.nextScopeState);
    assert.equal(omitted.outcome, 'fast_path');
    const state = JSON.parse(JSON.stringify(omitted.nextScopeState));
    assert.deepEqual((await turn(11, state)).messages, omitted.messages);
    const redo = await turn(11, state, 'day 3');
    assert.equal(redo.nextScopeState.preservedHiddenUsers.length, 1);
    const quiet = await turn(12, redo.nextScopeState, 'day 3');
    assert.equal(quiet.reason, 'exact_prefix_match');
    assert.equal(quiet.messages.filter((m) => m.content.includes(delta.nextScopeState.ledger.turns[0].text)).length, 1);
    assert.equal(quiet.nextScopeState.preservedHiddenUsers.length, 1);
  }
});

test('v0.6.12: stale hidden users invalidate identical retries and reappearance', async () => {
  const base = await processRequestTurn(rpTurn(8));
  const r = await processRequestTurn(rpTurn(9, ['u4'], base.nextScopeState));
  for (const mode of ['delete', 'disable', 'edit', 'reappear', 'no-db']) {
    const args = rpTurn(9, mode === 'reappear' ? [] : ['u4'], r.nextScopeState);
    if (mode === 'delete') args.chatMeta.allChatIds.delete('u4');
    if (mode === 'disable') args.chatMeta.disabledChatIds.add('u4');
    if (mode === 'edit') args.chatMeta.chatIdToHash.set('u4', hashText('changed'));
    if (mode === 'no-db') args.chatMeta = null;
    const next = await processRequestTurn(args);
    assert.equal(next.reason, ['delete', 'disable'].includes(mode) ? 'past_chat_deleted' : 'hidden_user_state_changed');
    assert.equal(next.messages.filter((m) => m.memo === 'u4').length, Number(mode === 'reappear'));
    assert.ok(!next.nextScopeState.preservedHiddenUsers?.length);
  }
});

test('v0.6.12: require a single short, live, enabled user and verified growth', async () => {
  for (const mode of ['ok', 'chars', 'tokens', 'assistant', 'anon', 'pin', 'media',
    'no-db', 'no-hash', 'edited', 'capped', 'reorder', 'disabled', 'deleted']) {
    const text = { u4: mode === 'chars' ? 'x'.repeat(1501) : '가'.repeat(mode === 'tokens' ? 901 : 900) };
    const args = rpTurn(8, [], null, { text });
    const u = args.currRawMessages.find((m) => m.memo === 'u4');
    if (mode === 'anon') delete u.memo;
    if (mode === 'pin') u.cachePoint = true;
    if (mode === 'media') u.images = ['portrait'];
    const base = await processRequestTurn(args);
    const gap = mode === 'capped' ? ['u4', 'a4'] : [mode === 'assistant' ? 'a4' : 'u4'];
    const next = rpTurn(9, gap, base.nextScopeState, { text });
    if (mode === 'no-db') next.chatMeta = null;
    if (mode === 'no-hash') next.chatMeta.chatIdToHash = null;
    if (mode === 'edited') next.chatMeta.chatIdToHash.set('u4', hashText('changed'));
    if (mode === 'disabled') next.chatMeta.disabledChatIds.add('u4');
    if (mode === 'deleted') next.chatMeta.allChatIds.delete('u4');
    if (mode === 'reorder') next.currRawMessages.splice(40, 2, ...next.currRawMessages.slice(40, 42).reverse());
    const r = await processRequestTurn(next);
    assert.equal(Boolean(r.nextScopeState.preservedHiddenUsers?.length), mode === 'ok', mode);
    if (mode === 'deleted' || mode === 'disabled') assert.equal(r.reason, 'past_chat_deleted');
  }
});

test('v0.6.12: both epoch limits are inclusive and the next omission rebases', async () => {
  for (const limit of [24, 8]) {
    const text = Object.fromEntries(Array.from({ length: limit + 1 }, (_, i) =>
      ['u' + (i + 4), limit === 8 ? '가'.repeat(750) : 'short' + i]
    ));
    const hidden = [];
    let state;
    for (let i = 0; i <= limit + 1; i++) {
      if (i) hidden.push('u' + (i + 3));
      const r = await processRequestTurn(rpTurn(8 + i, hidden, state, { text }));
      state = r.nextScopeState;
      if (i === limit) assert.equal(state.preservedHiddenUsers?.length, limit);
      if (i > limit) assert.equal(r.reason, 'context_window_shifted');
    }
  }
});

test('v0.6.12: real sliding and budget cutoff after an omission rebuild from live input', async () => {
  const text = Object.fromEntries(Array.from({ length: 14 }, (_, i) => ['a' + (i + 1), '답'.repeat(3000) + i]));
  const base = await processRequestTurn(rpTurn(14, [], null, { text }));
  const r = await processRequestTurn(rpTurn(15, ['u4'], base.nextScopeState, { text }));
  assert.equal(r.diag.frontTrimmed, 0);
  for (const slide of [true, false]) {
    const next = rpTurn(16, slide ? ['a1', 'u4'] : ['u4'], r.nextScopeState, { text });
    if (slide) next.settings.historyCutoffEnabled = false;
    else next.hostContextBudget = historyTokens(next.currRawMessages);
    const fresh = await processRequestTurn(next);
    assert.equal(fresh.reason, slide ? 'context_window_shifted' : 'history_cutoff');
    assert.ok(!fresh.messages.some((m) => m.memo === 'u4'));
    assert.ok(!fresh.nextScopeState.preservedHiddenUsers?.length);
  }
});

test('v0.6.12: formatted user messages, repeated prompt pin isolation, and Continue immutability', async () => {
  const formatUser = (raw) => `user: <!--OOC--> ${raw}`;
  const text = { u4: '계속해', u9: '계속해' };
  const base = await processRequestTurn(rpTurn(8, [], null, { text, formatUser }));
  const nextArgs = rpTurn(9, ['u4'], base.nextScopeState, { text, formatUser });
  nextArgs.currRawMessages.find((m) => m.memo === 'u9').cache_control = { type: 'ephemeral' };
  const r = await processRequestTurn(nextArgs);
  assert.equal(r.diag.frontTrimmed, 0);
  assert.deepEqual(r.nextScopeState.preservedHiddenUsers.map((x) => x.id), ['u4']);
  const hiddenU4 = r.messages.find((m) => m.memo === 'u4');
  const pinnedU9 = r.messages.find((m) => m.memo === 'u9');
  assert.equal(hiddenU4.cache_control, undefined);
  assert.deepEqual(pinnedU9.cache_control, { type: 'ephemeral' });

  const contArgs = rpTurn(9, ['u4'], r.nextScopeState, { text, formatUser });
  contArgs.currRawMessages.push({ role: 'user', content: CONTINUE_SENTINEL });
  const cont = await processRequestTurn(contArgs);
  assert.equal(cont.outcome, 'continue_transient');
  assert.deepEqual(cont.nextScopeState.preservedHiddenUsers, r.nextScopeState.preservedHiddenUsers);

  const editedArgs = rpTurn(9, ['u4'], r.nextScopeState, { text: { ...text, u4: '수정됨' }, formatUser });
  const edited = await processRequestTurn(editedArgs);
  assert.equal(edited.reason, 'hidden_user_state_changed');
});

async function checkStaleTail(user, meta) {
  const { run } = tailTurns();
  const base = await run([rules, start, archive, sysCard('Cue'), footer]);
  assert.equal(base.nextScopeState.tailPlan.postCount, 3);
  const r = await run([rules, start, reply, archive, user, footer], base.nextScopeState, meta);
  assert.equal(r.reason, 'tail_plan_invalidated');
  assert.equal(r.prefixPreserved, false);
  assert.equal(r.nextScopeState.detectedPostCount, 0);
  assert.deepEqual(r.nextScopeState.lastPostMessages.map((m) => m.content), [footer.content]);
  assert.equal(r.messages.filter((m) => m.content === user.content).length, 1);
  assert.equal(r.nextScopeState.frozenSentPrefix.at(-1).content, user.content);
}

test('native fallback cannot cross a chat ID or removable turn', async () => {
  await checkStaleTail(next);
  await checkStaleTail({ role: 'user', content: next.content, removable: true });
});

test('native fallback cannot cross a rescued active turn', async () => {
  await checkStaleTail({ role: 'user', content: next.content }, {
    lastActiveUserChatId: next.memo, lastActiveUserData: next.content,
  });
});

test('native fallback permits anonymous cards, memory and missing chat boundaries', () => {
  for (const card of [
    { role: 'user', content: 'Anonymous directive' },
    { role: 'user', content: '[Memory] Old voyages', removable: true },
    footer,
  ]) {
    const raw = [rules, card];
    const part = partitionMessages(raw, new Set());
    assert.equal(cutsVerifiedChatTurn(raw, part, 1, { activeNeg: 1 }), false);
  }
});

test('a valid contracted native post reuses its original plan', async () => {
  const { run, calls } = tailTurns();
  const base = await run([rules, start, archive, sysCard('Cue'), footer]);
  const r = await run([rules, start, reply, next, archive, footer], base.nextScopeState);
  assert.equal(r.diag.lockedTailPost, 0);
  assert.equal(r.prefixPreserved, true);
  assert.equal(r.nextScopeState.frozenTailSlots.length, 1);
  assert.equal(calls(), 1);
});

test('a 1049 to 1048 token native post never expands the warm system', async () => {
  const { run, calls } = tailTurns();
  const post = (n) => [sysCard('r'.repeat(n)), sysCard('s'.repeat(197))];
  const base = await run([rules, start, ...post(3788)]);
  const r = await run([rules, start, reply, next, ...post(3784)], base.nextScopeState);
  assert.equal(base.diag.postTok, 1049);
  assert.equal(r.diag.postTok, 1048);
  assert.equal(calls(), 0);
  assert.equal(r.nextScopeState.tailPlan, null);
  assert.equal(r.prefixPreserved, true);
  assert.deepEqual(r.messages.slice(0, 2), base.messages.slice(0, 2));
  assert.equal(r.diag.topSystemChars, base.diag.topSystemChars);
});

test('a growing native post appends planned and budget bases once, then diffs updates', async () => {
  const { run, calls } = tailTurns();
  const memory = (s) => sysCard('Travel log\n' + 'Journey. '.repeat(80) + '\n' + s);
  const base = await run([rules, start, memory('Day one')]);
  const chat = [rules, start, reply, next];
  const r = await run([...chat, archive, memory('Day two')], base.nextScopeState);
  const st = r.nextScopeState;
  assert.equal(calls(), 1);
  assert.equal(r.prefixPreserved, true);
  assert.deepEqual(st.frozenPreChat, base.nextScopeState.frozenPreChat);
  assert.deepEqual(r.messages.slice(0, 2), base.messages.slice(0, 2));
  assert.equal(r.diag.newlyDynamicFrozen, 2);
  assert.deepEqual(st.frozenTailSlots.map((s) => s.dynamicAppend), [true, true]);
  assert.deepEqual(st.lastPostMessages, []);
  assert.deepEqual(r.messages.slice(4), [archive, memory('Day two')].map((m) => ({ ...m, role: 'user' })));
  const later = await run([...chat, { ...reply, memo: 'a2' }, { ...next, memo: 'u3' },
    archive, memory('Day two\nDay three')], st);
  assert.equal(calls(), 1);
  assert.equal(later.messages.filter((m) => m.content === archive.content).length, 1);
  assert.ok(later.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('Day three')));
});

async function shiftedTail(card) {
  const { run, calls } = tailTurns();
  const pre = [rules, sysCard('[Start a new chat]')];
  const user = (content) => ({ role: 'user', content });
  const suffix = (text) => [user('Depth cue'), user(text), card, user('Reply now')];
  const base = await run([...pre, ...suffix('First')]);
  const r = await run([...pre, user('First'), { role: 'assistant', content: 'Reply' },
    ...suffix('Second')], base.nextScopeState);
  assert.equal(r.diag.shiftedPost, 4);
  assert.equal(r.nextScopeState.detectedPostCount, 4);
  assert.equal(r.prefixPreserved, true);
  assert.deepEqual(r.messages.slice(0, 2), base.messages.slice(0, 2));
  assert.equal(r.messages.filter((m) => m.content === 'Second').length, 1);
  assert.equal(r.messages.filter((m) => m.content === card.content).length, 1);
  assert.equal(r.messages.slice(2).some((m) => m.role === 'system'), false);
  return { state: r.nextScopeState, calls: calls() };
}

test('heavy shifted post appends a sealed static base', async () => {
  const { state, calls } = await shiftedTail(archive);
  assert.equal(calls, 1);
  assert.equal(state.tailPlan.source, 'shifted_post');
  assert.equal(state.frozenTailSlots[0].dynamicAppend, true);
  assert.equal(state.frozenSentPrefix.at(-1).content, archive.content);
});

test('light shifted post keeps its detected boundary without a layout call', async () => {
  const { state, calls } = await shiftedTail(sysCard('World rules. '.repeat(30)));
  assert.equal(calls, 0);
  assert.equal(state.tailPlan, null);
  assert.equal(state.lastPostMessages.length, 4);
});

test('projected delta reset reports the new baseline tail counts', async () => {
  const { run } = tailTurns({ maxDeltaTokens: 500 });
  const policy = (s) => sysCard(rules.content.repeat(4) + '\n' + s.repeat(2400));
  const base = await run([policy('a'), start, footer]);
  const r = await run([policy('b'), start, reply, next, archive, footer], base.nextScopeState);
  assert.equal(r.reason, 'delta_tokens_limit_projected');
  assert.equal(r.diag.dynamicFrozenSlots, 0);
  assert.equal(r.diag.keptTailTokens, historyTokens(r.nextScopeState.lastPostMessages));
  assert.ok(!Object.hasOwn(r.diag, 'newlyDynamicFrozen'));
});

test('v0.3.0 Call #3 adaptive refinement shrinks bloated non-memory deltas, strictly protects memory_summary from drop, and enforces maxJevCallsPerTurn cap', async () => {
  const bigSectionA = (ver) =>
    `<MemoryLog>\n${'Older archived memory summary context line.\n'.repeat(35)}New Event v${ver}: Crucial revelation about the crown.\n</MemoryLog>`;
  const bigSectionB = (ver) =>
    `<DirectiveNotes>\n${'Long boilerplate style guideline text that did not change.\n'.repeat(35)}Tone tweak v${ver}\n</DirectiveNotes>`;
  const bigSectionC = (ver) =>
    `<TempCounter>\n${'Ephemeral turn diagnostic banner text.\n'.repeat(30)}Tick: ${ver}\n</TempCounter>`;

  const makeMsgs = (ver, extraTurns = []) => [
    {
      role: 'system',
      content: `${'Static core system prompt.\n'.repeat(80)}${bigSectionA(ver)}\n\n${bigSectionB(ver)}\n\n${bigSectionC(ver)}`,
    },
    { role: 'user', memo: 'u1', removable: true, content: 'Turn 1' },
    ...extraTurns,
  ];
  const chatIds = new Set(['u1', 'a1', 'u2']);

  const r0 = await processRequestTurn({
    scopeKey: 's_call3_refine',
    currRawMessages: makeMsgs(1),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => ({ ok: true, decisions: [], callCount: 0 }),
    nowMs: 1000,
  });

  let call2Count = 0;
  let call3Count = 0;
  const mockCall2 = async ({ hunks }) => {
    call2Count += 1;
    // Three bulky L2 sections put the delta above 1200 tokens with at least 350 tokens to save.
    return {
      ok: true,
      callCount: 1,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 100,
      usage: { inputTokens: 700, outputTokens: 20, costUsd: 0.00003 },
      decisions: hunks.map((h) => {
        const tag = h.hints?.enclosingTag || '';
        return {
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: 'L2_section',
          boundaryConfidence: 0.85,
          sourceCategory:
            tag === 'MemoryLog'
              ? 'memory_summary'
              : tag === 'DirectiveNotes'
                ? 'system_directive'
                : 'other_dynamic',
          sourceConfidence: 0.9,
          contradictionProb: 0.2,
          strongOverrideWarning: false,
          severeContradiction: false,
          priorityScore: 1.5,
        };
      }),
    };
  };

  const mockCall3 = async ({ candidates }) => {
    call3Count += 1;
    return {
      ok: true,
      callCount: 1,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 90,
      usage: { inputTokens: 500, outputTokens: 15, costUsd: 0.00002 },
      decisions: candidates.map((c) => {
        if (c.sourceCategory === 'memory_summary') {
          // Even if an upstream decision attempts to drop memory_summary, rebuilder MUST refuse!
          return {
            entryId: c.entryId,
            hunkId: c.hunkId,
            sourceCategory: c.sourceCategory,
            action: 'drop_redundant_noise',
            confidence: 0.99,
          };
        }
        if (c.sourceCategory === 'system_directive') {
          return {
            entryId: c.entryId,
            hunkId: c.hunkId,
            sourceCategory: c.sourceCategory,
            action: 'tighten_to_minimal',
            confidence: 0.92,
          };
        }
        return {
          entryId: c.entryId,
          hunkId: c.hunkId,
          sourceCategory: c.sourceCategory,
          action: 'drop_redundant_noise',
          confidence: 0.91,
        };
      }),
    };
  };

  const raw2 = makeMsgs(2, [
    { role: 'assistant', memo: 'a1', removable: true, content: 'Reply 1' },
    { role: 'user', memo: 'u2', removable: true, content: 'Turn 2' },
  ]);

  const r1 = await processRequestTurn({
    scopeKey: 's_call3_refine',
    currRawMessages: raw2,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 3, adaptiveTailRefinement: true },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockCall2,
    evaluateTailRefinementFn: mockCall3,
    nowMs: 2000,
  });

  assert.equal(r1.outcome, 'relocated');
  assert.equal(call2Count, 1);
  assert.equal(call3Count, 1);
  assert.equal(r1.summary.jevCallsUsed, 2);
  assert.equal(r1.summary.refinedTightenedCount, 1);
  assert.equal(r1.summary.refinedDroppedCount, 1);
  const deltaMsg = r1.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(deltaMsg);
  // memory_summary MUST still be intact (never dropped!)
  assert.ok(deltaMsg.content.includes('Crucial revelation about the crown'));
  // system_directive was tightened to minimal (contains Tone tweak v2 without 35 lines of boilerplate!)
  assert.ok(deltaMsg.content.includes('Tone tweak v2'));
  assert.ok(!deltaMsg.content.includes('Long boilerplate style guideline'));
  // other_dynamic noise was dropped!
  assert.ok(!deltaMsg.content.includes('Ephemeral turn diagnostic banner'));

  // Now verify strict maxJevCallsPerTurn: 1 skips Call #3 so total calls NEVER exceed 1!
  call2Count = 0;
  call3Count = 0;
  const rCap1 = await processRequestTurn({
    scopeKey: 's_call3_refine',
    currRawMessages: raw2,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxJevCallsPerTurn: 1, adaptiveTailRefinement: true },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockCall2,
    evaluateTailRefinementFn: mockCall3,
    nowMs: 3000,
  });
  assert.equal(call2Count, 1);
  assert.equal(call3Count, 0);
  assert.equal(rCap1.summary.jevCallsUsed, 1);
});

test('v0.3.1 sliding-window (currChatCount=1) + native postMessages (~14k tok): Call #1 hoists native post cards and prior sliding deltas stay append-only & byte-identical across turns', async () => {
  let layoutCalls = 0;
  let diffCalls = 0;

  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      callCount: 1,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 110,
      usage: { inputTokens: 1000, outputTokens: 25, costUsd: 0.000042 },
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        slotIdx: s.slotIdx,
        role: s.role,
        isStatic: s.isStatic,
        action: s.isStatic ? 'hoist_static_to_prefix' : 'freeze_base_and_diff',
        hoistRole: 'system',
        actionConfidence: 0.94,
        recencyProb: 0.1,
        locked: false,
      })),
    };
  };

  const mockDiff = async ({ hunks }) => {
    diffCalls += 1;
    return {
      ok: true,
      callCount: 1,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 130,
      usage: { inputTokens: 700, outputTokens: 20, costUsd: 0.000029 },
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.94,
        boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph')
          ? 'L1_paragraph'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.91,
        sourceCategory: h.isFrozenTailSlot ? 'memory_summary' : 'status_tracker',
        sourceConfidence: 0.93,
        contradictionProb: 0.2,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.6,
      })),
    };
  };

  const staticPostA = `## Post World Rules A\n${'Immutable post-history reference card A. '.repeat(90)}`;
  const staticPostB = `## Post World Rules B\n${'Immutable post-history reference card B. '.repeat(90)}`;
  const staticPostC = `## Post World Rules C\n${'Immutable post-history reference card C. '.repeat(90)}`;
  const memBase = '<memory>\nBase memory prologue archive. '.repeat(60);

  // Reproduces real RisuAI preset where `currChatCount === 1` (single removable active user turn)
  // followed by native `postMessages` (non-removable trailing cards + rolling memory + short footer).
  const makePrompt = ({ day, activeMemo, activeText, episodes }) => [
    { role: 'system', content: `<policy>Core Safety Policy</policy>\n${'Policy detail.\n'.repeat(30)}` },
    { role: 'user', content: `# Lorebook\n${'Static lore.\n'.repeat(40)}\nDay: ${day}\n${'Static lore end.\n'.repeat(20)}` },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'user', memo: activeMemo, removable: true, content: activeText },
    // Native postMessages (NOT removable, sit after chatEnd -> `currZone.postMessages.length === 5`)
    { role: 'assistant', content: staticPostA },
    { role: 'assistant', content: staticPostB },
    { role: 'assistant', content: staticPostC },
    { role: 'assistant', content: `${memBase}\n\n${episodes.join('\n\n')}\n</memory>` },
    { role: 'user', content: '[End] Keep reply vivid.' }, // tiny <160 chars -> locked keep_at_tail
  ];

  const allIds = new Set(['u0', 'u1', 'u2', 'u3']);
  const chatMeta = {
    allChatIds: allIds,
    disabledChatIds: new Set(),
    chatIdToIndex: new Map([['u0', 0], ['u1', 1], ['u2', 2], ['u3', 3]]),
    storeMessageCount: 4,
  };

  // Turn 0: Baseline
  const r0 = await processRequestTurn({
    scopeKey: 's_v031_sliding_post',
    currRawMessages: makePrompt({
      day: 1,
      activeMemo: 'u0',
      activeText: 'Turn 0 user action',
      episodes: ['Episode 1: Arrived at the gate.'],
    }),
    prevScopeState: null,
    chatMessageIds: allIds,
    liveChatMessageIds: allIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  // v0.3.5: heavy native postMessages (>= 1,200 tok) trigger Call #1 immediately on Turn 0
  // so `#1 system` is already in its final cached layout on Turn 0 (zero cold Turn 1 miss!).
  assert.equal(layoutCalls, 1);
  assert.equal(r0.diag.frozenMemorySlots, 4);
  assert.ok(r0.diag.keptTailTokens < 100, `Expected tiny kept tail on Turn 0, got ${r0.diag.keptTailTokens}`);

  // Turn 1: slidingWindow=true (u0 slid out, u1 is sole active turn), shiftedPost=0, nativePost=5!
  // Reuses Turn 0's tailPlan with 0 extra Call #1 calls AND preserves Turn 0's entire frozenPreChat!
  const r1 = await processRequestTurn({
    scopeKey: 's_v031_sliding_post',
    currRawMessages: makePrompt({
      day: 2,
      activeMemo: 'u1',
      activeText: 'Turn 1 user action',
      episodes: ['Episode 1: Arrived at the gate.', 'Episode 2: Met the captain.'],
    }),
    prevScopeState: r0.nextScopeState,
    chatMessageIds: allIds,
    liveChatMessageIds: allIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.summary.slidingWindow, true);
  assert.equal(r1.diag.shiftedPost, 0);
  assert.equal(r1.diag.nativePost, 5);
  assert.equal(layoutCalls, 1);
  assert.equal(diffCalls, 1);
  assert.equal(r1.diag.frozenMemorySlots, 4);
  assert.equal(
    findCommonPrefix(r0.nextScopeState.frozenPreChat, r1.messages).preserved,
    true,
    'Turn 0 frozenPreChat (including hoisted tail slots) MUST stay 100% byte-identical on Turn 1!'
  );
  assert.equal(r1.summary.turnLabel, 1);
  assert.equal(r1.summary.carriedCount, 0);
  assert.ok(r1.diag.keptTailTokens < 100, `Expected tiny kept tail, got ${r1.diag.keptTailTokens}`);
  assert.equal(r1.nextScopeState.lastPostMessages.length, 1);

  // Turn 2: Reuses tailPlan (0 Call #1 calls!). Turn 1 delta MUST stay pinned verbatim right after
  // frozenPreChat -> Turn 1 prefix through delta_T1 is 100% BYTE-IDENTICAL on Turn 2!
  const r2 = await processRequestTurn({
    scopeKey: 's_v031_sliding_post',
    currRawMessages: makePrompt({
      day: 3,
      activeMemo: 'u2',
      activeText: 'Turn 2 user action',
      episodes: [
        'Episode 1: Arrived at the gate.',
        'Episode 2: Met the captain.',
        'Episode 3: Discovered the secret map.',
      ],
    }),
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allIds,
    liveChatMessageIds: allIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(layoutCalls, 1); // ZERO extra Call #1 calls!
  assert.equal(r2.summary.turnLabel, 2); // Incremented cleanly (NOT reset to 1!)
  assert.equal(r2.summary.carriedCount, 0); // ZERO re-packing!
  assert.equal(r2.diag.pinnedSlidingTurns, 1);
  // Turn 1 messages except the last 2 ([u1, tinyFooter]) MUST be a 100% BYTE-EXACT prefix of Turn 2!
  assert.equal(findCommonPrefix(r1.messages.slice(0, -2), r2.messages).preserved, true);
  // Turn 2 delta contains ONLY Episode 3 & Day: 3 (with supersedes on Day: 2!)
  const deltas2 = r2.messages.filter((m) => m.name === DELTA_MSG_NAME);
  assert.equal(deltas2.length, 2);
  assert.ok(deltas2[0].content.includes('Day: 2'));
  assert.ok(deltas2[1].content.includes('Day: 3'));
  assert.ok(deltas2[1].content.includes('supersedes='));
  assert.ok(deltas2[1].content.includes('Episode 3'));

  // Turn 3: Turn 1 + Turn 2 deltas BOTH stay pinned verbatim byte-for-byte!
  const r3 = await processRequestTurn({
    scopeKey: 's_v031_sliding_post',
    currRawMessages: makePrompt({
      day: 4,
      activeMemo: 'u3',
      activeText: 'Turn 3 user action',
      episodes: [
        'Episode 1: Arrived at the gate.',
        'Episode 2: Met the captain.',
        'Episode 3: Discovered the secret map.',
        'Episode 4: Unlocked the inner vault.',
      ],
    }),
    prevScopeState: r2.nextScopeState,
    chatMessageIds: allIds,
    liveChatMessageIds: allIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(layoutCalls, 1);
  assert.equal(r3.summary.turnLabel, 3);
  assert.equal(r3.summary.carriedCount, 0);
  assert.equal(r3.diag.pinnedSlidingTurns, 2);
  // Turn 2 messages except the last 2 ([u2, tinyFooter]) MUST be a 100% BYTE-EXACT prefix of Turn 3!
  assert.equal(findCommonPrefix(r2.messages.slice(0, -2), r3.messages).preserved, true);
  const deltas3 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME);
  assert.equal(deltas3.length, 3);
  assert.ok(deltas3[2].content.includes('Episode 4'));

  // Routine TTL reset preserves native-post tailPlan with 0 extra Call #1 calls!
  const rTtl = await processRequestTurn({
    scopeKey: 's_v031_sliding_post',
    currRawMessages: makePrompt({
      day: 4,
      activeMemo: 'u3',
      activeText: 'Turn 3 after break',
      episodes: [
        'Episode 1: Arrived at the gate.',
        'Episode 2: Met the captain.',
        'Episode 3: Discovered the secret map.',
        'Episode 4: Unlocked the inner vault.',
      ],
    }),
    prevScopeState: r3.nextScopeState,
    chatMessageIds: allIds,
    liveChatMessageIds: allIds,
    chatMeta,
    settings: { ...DEFAULT_SETTINGS, implicitTtlSeconds: 60 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000 + 120_000,
  });
  assert.equal(rTtl.outcome, 'auto_rebase');
  assert.equal(rTtl.reason, 'implicit_ttl_expired');
  assert.equal(layoutCalls, 1);
  assert.equal(rTtl.nextScopeState.frozenTailSlots.length, 4);
  assert.equal(rTtl.nextScopeState.lastPostMessages.length, 1);
});

test('Call #2 reserves 1 call for Call #3 tail refinement when 20+ hunks fit within widened batches', async () => {
  let seenCall2MaxBatches = null;
  let call3Ran = false;

  const makeHeavySystem = (ver) => {
    const sections = [];
    for (let i = 0; i < 20; i++) {
      sections.push(
        `## Directive Block ${i}\nVersion=${ver} value_${i}=${ver * 10 + i}\n` +
          `Verbose boilerplate context for directive ${i}. `.repeat(8)
      );
    }
    return sections.join('\n\n') + '\n\n' + 'Static world anchor padding. '.repeat(260);
  };

  const mockDiff = async ({ hunks, maxBatches }) => {
    seenCall2MaxBatches = maxBatches;
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.find((c) => c.level === 'L2_section') ? 'L2_section' : 'L0_line',
        boundaryConfidence: 0.9,
        sourceCategory: 'system_directive',
        sourceConfidence: 0.9,
        contradictionProb: 0.25,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.5,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 1500, outputTokens: 80, costUsd: 0.000063 },
      latencyMs: 120,
      callCount: Math.min(maxBatches, Math.ceil(hunks.length / 12)),
    };
  };

  const mockRefine = async ({ candidates }) => {
    call3Ran = true;
    return {
      ok: true,
      decisions: candidates.map((c) => ({
        entryId: c.entryId,
        hunkId: c.hunkId,
        sourceCategory: c.sourceCategory,
        action: c.minimalText ? 'tighten_to_minimal' : 'keep_selected',
        confidence: 0.9,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 400, outputTokens: 20, costUsd: 0.0000168 },
      latencyMs: 80,
      callCount: 1,
    };
  };

  const raw0 = [
    { role: 'system', content: makeHeavySystem(1) },
    { role: 'user', memo: 'm1', removable: true, content: 'Turn 0' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 's_v032_budget_reserve',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(['m1']),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailRefinementFn: mockRefine,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');

  const raw1 = [
    { role: 'system', content: makeHeavySystem(2) },
    { role: 'user', memo: 'm1', removable: true, content: 'Turn 0' },
    { role: 'assistant', memo: 'm2', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'm3', removable: true, content: 'Turn 1' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_v032_budget_reserve',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['m1', 'm2', 'm3']),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailRefinementFn: mockRefine,
    nowMs: 2000,
  });

  assert.equal(r1.outcome, 'relocated');
  assert.equal(seenCall2MaxBatches, 2, 'must reserve 1 call out of 3 for Call #3 when 20 hunks fit in 2 widened batches');
  assert.equal(call3Ran, true, 'Call #3 tail refinement must run with reserved call');
  assert.ok(r1.summary.jevCallsUsed <= 3);
  assert.ok(r1.summary.refinedTightenedCount > 0);
});

test('v0.3.3: giant memory card quoting user prompt never hijacks activeUser, tailPlan stays locked across turns, and growing chat stays append-only', async () => {
  let layoutCalls = 0;

  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        action:
          slot.negOffset === 5 || slot.negOffset === 2
            ? 'freeze_base_and_diff'
            : 'keep_at_tail',
        hoistRole: slot.negOffset === 5 || slot.negOffset === 2 ? 'system' : 'keep_role',
        actionConfidence: 0.94,
        recencyProb: 0.25,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 900, outputTokens: 40, costUsd: 0.0000378 },
      latencyMs: 90,
      callCount: 1,
    };
  };

  const mockDiff = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.92,
      boundaryLevel: h.candidates.find((c) => c.level === 'L1_paragraph')
        ? 'L1_paragraph'
        : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.9,
      sourceCategory: String(h.id || '').startsWith('tail_') ? 'memory_summary' : 'status_tracker',
      sourceConfidence: 0.92,
      contradictionProb: 0.35,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.6,
    })),
    resolvedModel: 'typesafe/jev-1.14-test',
    usage: { inputTokens: 700, outputTokens: 30, costUsd: 0.0000294 },
    latencyMs: 80,
    callCount: 1,
  });

  const makePrompt = ({ day, turns, lastUserText, memNeg5Episodes, memNeg2Episodes, quoteActiveInNeg5 = false }) => [
    {
      role: 'system',
      content: `<policy>Platform instructions</policy>\nDay: ${day}\n${'Static world bible lore. '.repeat(200)}`,
    },
    ...turns,
    // 8-slot native postMessages mirroring live v0.3.2 layout:
    { role: 'user', content: '[Post-8] Compact card 8 '.repeat(4) },
    { role: 'user', content: '[Post-7] Compact card 7 '.repeat(4) },
    { role: 'user', content: '[Post-6] Compact card 6 '.repeat(4) },
    // negOffset 5: giant ~5,700-char rolling memory archive that on Turn 3 quotes the user's exact short prompt!
    {
      role: 'user',
      content:
        `## Rolling Memory Archive A\n${'Archived narrative details and world state log. '.repeat(120)}\n\n` +
        (quoteActiveInNeg5 ? `${lastUserText}\n\n` : '') +
        memNeg5Episodes.join('\n\n'),
    },
    { role: 'user', content: '[Post-4] Compact card 4 '.repeat(6) },
    { role: 'user', content: '[Post-3] Compact card 3' },
    // negOffset 2: giant ~7,000-char rolling memory archive B
    {
      role: 'user',
      content:
        `## Rolling Memory Archive B\n${'Archived character relationship and timeline entries. '.repeat(150)}\n\n` +
        memNeg2Episodes.join('\n\n'),
    },
    { role: 'user', content: '[Post-1] Tiny footer' },
  ];

  const makeMeta = (storeCount, lastActiveUserData, lastActiveUserChatId) => ({
    allChatIds: new Set(Array.from({ length: storeCount }, (_, i) => `c_${i}`)),
    disabledChatIds: new Set(),
    chatIdToIndex: new Map(Array.from({ length: storeCount }, (_, i) => [`c_${i}`, i])),
    storeMessageCount: storeCount,
    lastActiveUserData,
    lastActiveUserChatId,
  });

  // Turn 0 (Baseline): 4 chat turns (last turn has stripped memo -> anon)
  const raw0 = makePrompt({
    day: 1,
    turns: [
      { role: 'user', removable: true, content: 'Turn 0 opening' },
      { role: 'assistant', removable: true, content: 'Reply 0 '.repeat(30) },
      { role: 'user', removable: true, content: 'Turn 1 prompt (v0)' },
    ],
    lastUserText: 'Turn 1 prompt (v0)',
    memNeg5Episodes: ['Ep A1: Gate opened.'],
    memNeg2Episodes: ['Ep B1: Met Aria.'],
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v033_tail_lock',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(10, 'Turn 1 prompt (v0)', 'c_9'),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');

  // Turn 1: chat grows +2; previous trailing anon turn mutated slightly ("v0" -> "v0-formatted")
  const raw1 = makePrompt({
    day: 2,
    turns: [
      { role: 'user', removable: true, content: 'Turn 0 opening' },
      { role: 'assistant', removable: true, content: 'Reply 0 '.repeat(30) },
      { role: 'user', removable: true, content: 'Turn 1 prompt (v0-formatted)' },
      { role: 'assistant', removable: true, content: 'Reply 1 '.repeat(30) },
      { role: 'user', removable: true, content: 'Turn 2 prompt' },
    ],
    lastUserText: 'Turn 2 prompt',
    memNeg5Episodes: ['Ep A1: Gate opened.', 'Ep A2: Found silver key.'],
    memNeg2Episodes: ['Ep B1: Met Aria.', 'Ep B2: Formed alliance.'],
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v033_tail_lock',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(12, 'Turn 2 prompt', 'c_11'),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(layoutCalls, 1);
  assert.equal(r1.summary.slidingWindow, false, 'mutated trailing anon turn on growing chat must NOT trigger false slidingWindow');
  assert.equal(r1.summary.frozenMemorySlots, 2);
  assert.ok(r1.summary.keptTailTokens < 1200, `keptTailTokens (${r1.summary.keptTailTokens}) must stay well under 2049`);

  // Turn 2: user sends short prompt "다음 이어서 계속", which ALSO appears verbatim inside negOffset 5 memory!
  const raw2 = makePrompt({
    day: 3,
    turns: [
      { role: 'user', removable: true, content: 'Turn 0 opening' },
      { role: 'assistant', removable: true, content: 'Reply 0 '.repeat(30) },
      { role: 'user', removable: true, content: 'Turn 1 prompt (v0-formatted)' },
      { role: 'assistant', removable: true, content: 'Reply 1 '.repeat(30) },
      { role: 'user', removable: true, content: 'Turn 2 prompt (formatted)' },
      { role: 'assistant', removable: true, content: 'Reply 2 '.repeat(30) },
      { role: 'user', removable: true, content: '다음 이어서 계속' },
    ],
    lastUserText: '다음 이어서 계속',
    memNeg5Episodes: ['Ep A1: Gate opened.', 'Ep A2: Found silver key.', 'Ep A3: Crossed bridge.'],
    memNeg2Episodes: ['Ep B1: Met Aria.', 'Ep B2: Formed alliance.', 'Ep B3: Reached citadel.'],
    quoteActiveInNeg5: true,
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v033_tail_lock',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: makeMeta(14, '다음 이어서 계속', 'c_13'),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(layoutCalls, 1, 'tailPlan must be reused without extra Call #1');
  assert.equal(r2.summary.slidingWindow, false);
  assert.equal(r2.summary.pinnedSlidingTurns, 0);
  assert.equal(r2.summary.frozenMemorySlots, 2, 'tailPlan MUST stay intact even when negOffset 5 quotes user prompt!');
  assert.equal(r2.diag.shiftedPost || r2.diag.nativePost || r2.diag.lockedTailPost, 8);
  assert.ok(r2.summary.keptTailTokens < 1200, `keptTailTokens (${r2.summary.keptTailTokens}) must NOT leak 14k memory back to tail`);
  // Byte-exact prefix check: everything before the 6 tiny keptPostMessages in r1 must match r2 100%!
  const keptCount1 = r1.nextScopeState.lastPostMessages.length;
  assert.equal(
    findCommonPrefix(r1.messages.slice(0, -keptCount1), r2.messages).preserved,
    true,
    'Entire r1 prefix up to tiny keptPostMessages must be 100% byte-exact in r2!'
  );
  // Newly added memory episodes from BOTH frozen memory slots must appear in r2 delta
  const lastDelta2 = r2.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(lastDelta2 && lastDelta2.content.includes('Ep A3'));
  assert.ok(lastDelta2 && lastDelta2.content.includes('Ep B3'));
});

test('v0.3.4: growing chat with only the latest turn marked removable stays append-only so the ~3k-tok prior turn stays frozen and only ~1k keptPost sits after divergence', async () => {
  let layoutCalls = 0;
  const seenHunkIdsByTurn = [];

  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        action:
          slot.negOffset === 5 || slot.negOffset === 2
            ? 'freeze_base_and_diff'
            : 'keep_at_tail',
        hoistRole: slot.negOffset === 5 || slot.negOffset === 2 ? 'system' : 'keep_role',
        actionConfidence: 0.94,
        recencyProb: 0.25,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 800, outputTokens: 35, costUsd: 0.0000336 },
      latencyMs: 85,
      callCount: 1,
    };
  };

  const mockDiff = async ({ hunks }) => {
    seenHunkIdsByTurn.push(hunks.map((h) => h.id));
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.92,
        boundaryLevel: h.candidates.find((c) => c.level === 'L1_paragraph')
          ? 'L1_paragraph'
          : h.candidates[0]?.level || 'L0_line',
        boundaryConfidence: 0.9,
        sourceCategory: String(h.id || '').startsWith('tail_') ? 'memory_summary' : 'status_tracker',
        sourceConfidence: 0.92,
        contradictionProb: 0.35,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.6,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 600, outputTokens: 25, costUsd: 0.0000252 },
      latencyMs: 75,
      callCount: 1,
    };
  };

  // Mimics live v0.3.3 layout: sibling plugin strips `removable` from all older chat turns
  // and leaves ONLY the newest ~3,080-tok user/active message marked `removable: true`
  // (`prevChatCount: 1, currChatCount: 1`) while `totalMsgs` grows +2 each turn (58 -> 60 -> 62)!
  const makePrompt = ({ day, pastUnmarkedTurns, activeTurnText, memA, memB }) => [
    {
      role: 'system',
      content: `<policy>Static platform safety instructions</policy>\nDay: ${day}\n${'World lore text. '.repeat(220)}`,
    },
    ...pastUnmarkedTurns,
    // The ONLY message with `removable: true` (~3,000 tok / ~7,200 chars)
    {
      role: 'user',
      removable: true,
      content: activeTurnText,
    },
    // 8 native postMessages (neg5 & neg2 giant rolling memories; other 6 sum to ~1,000 tok)
    { role: 'user', content: '[Post-8] '.repeat(35) },
    { role: 'system', content: '[Post-7] '.repeat(30) },
    { role: 'user', content: '[Post-6] '.repeat(45) },
    {
      role: 'system',
      content: `## Memory A\n${'Long memory archive A text. '.repeat(120)}\n\n${memA.join('\n\n')}`,
    },
    { role: 'system', content: '[Post-4] '.repeat(120) },
    { role: 'system', content: '[Post-3] tiny' },
    {
      role: 'system',
      content: `## Memory B\n${'Long memory archive B text. '.repeat(150)}\n\n${memB.join('\n\n')}`,
    },
    { role: 'user', content: '[Post-1] tiny footer' },
  ];

  const heavyTurn = (n) =>
    `[Turn ${n} Active Payload]\n${`Detailed narrative turn ${n} content block. `.repeat(150)}`;

  // Turn 0 (Baseline)
  const raw0 = makePrompt({
    day: 1,
    pastUnmarkedTurns: [
      { role: 'system', content: 'Earlier summarized turn 0 '.repeat(30) },
    ],
    activeTurnText: heavyTurn(0),
    memA: ['Ep A0'],
    memB: ['Ep B0'],
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v034_single_marker_growth',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');

  // Turn 1 (+2 msgs: Turn 0 loses `removable`, Turn 0 reply appended, Turn 1 marked `removable`)
  const raw1 = makePrompt({
    day: 2,
    pastUnmarkedTurns: [
      { role: 'system', content: 'Earlier summarized turn 0 '.repeat(30) },
      { role: 'user', content: heavyTurn(0) },
      { role: 'assistant', content: 'Assistant reply 0 '.repeat(40) },
    ],
    activeTurnText: heavyTurn(1),
    memA: ['Ep A0', 'Ep A1'],
    memB: ['Ep B0', 'Ep B1'],
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v034_single_marker_growth',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(layoutCalls, 1);
  assert.equal(r1.summary.slidingWindow, false, 'growing 1-marker chat must stay append-only');
  assert.equal(r1.diag.growingMarkerShift, true);
  assert.equal(r1.summary.frozenMemorySlots, 2);
  assert.ok(r1.summary.keptTailTokens < 1200);

  // Turn 2 (+2 msgs: Turn 1 loses `removable`, Turn 1 reply appended, Turn 2 marked `removable`)
  const raw2 = makePrompt({
    day: 3,
    pastUnmarkedTurns: [
      { role: 'system', content: 'Earlier summarized turn 0 '.repeat(30) },
      { role: 'user', content: heavyTurn(0) },
      { role: 'assistant', content: 'Assistant reply 0 '.repeat(40) },
      { role: 'user', content: heavyTurn(1) },
      { role: 'assistant', content: 'Assistant reply 1 '.repeat(40) },
    ],
    activeTurnText: heavyTurn(2),
    memA: ['Ep A0', 'Ep A1', 'Ep A2'],
    memB: ['Ep B0', 'Ep B1', 'Ep B2'],
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v034_single_marker_growth',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.summary.slidingWindow, false);
  assert.equal(r2.summary.pinnedSlidingTurns, 0);
  assert.equal(r2.diag.growingMarkerShift, true);
  assert.equal(r2.summary.frozenMemorySlots, 2);
  assert.ok(r2.summary.keptTailTokens < 1200);

  // Turn 3 (+2 msgs)
  const raw3 = makePrompt({
    day: 4,
    pastUnmarkedTurns: [
      { role: 'system', content: 'Earlier summarized turn 0 '.repeat(30) },
      { role: 'user', content: heavyTurn(0) },
      { role: 'assistant', content: 'Assistant reply 0 '.repeat(40) },
      { role: 'user', content: heavyTurn(1) },
      { role: 'assistant', content: 'Assistant reply 1 '.repeat(40) },
      { role: 'user', content: heavyTurn(2) },
      { role: 'assistant', content: 'Assistant reply 2 '.repeat(40) },
    ],
    activeTurnText: heavyTurn(3),
    memA: ['Ep A0', 'Ep A1', 'Ep A2', 'Ep A3'],
    memB: ['Ep B0', 'Ep B1', 'Ep B2', 'Ep B3'],
  });
  const r3 = await processRequestTurn({
    scopeKey: 's_v034_single_marker_growth',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(r3.summary.slidingWindow, false);
  assert.equal(r3.summary.pinnedSlidingTurns, 0);
  assert.equal(r3.summary.frozenMemorySlots, 2);
  assert.ok(r3.summary.keptTailTokens < 1200);

  // CRITICAL: Every message in r2 EXCEPT the 6 tiny keptPostMessages (~1,000 tok) — INCLUDING
  // Turn 2's ~3,000-tok active turn (`heavyTurn(2)`) — MUST match r3 100% byte-for-byte!
  const keptCount2 = r2.nextScopeState.lastPostMessages.length;
  assert.equal(
    findCommonPrefix(r2.messages.slice(0, -keptCount2), r3.messages).preserved,
    true,
    'r2 prefix including its ~3,000-tok active turn MUST stay 100% byte-exact in r3 (leaving only ~1k keptPost < 2,049 deadzone)!'
  );
  // Newly appended turns must NOT be misclassified as `msg_*_added` prefix hunks!
  for (const hunkIds of seenHunkIdsByTurn) {
    assert.equal(
      hunkIds.some((id) => id.includes('_added_')),
      false,
      `unexpected added hunks: ${JSON.stringify(hunkIds)}`
    );
  }
});

test('v0.3.5: sliding-window LTM compression (17 trimmed turns + inter-chat summaries removed) diffs ONLY preChat + frozen tail slots without false change_ratio_exceeded, and genuine change_ratio_exceeded still carries tailPlan', async () => {
  let layoutCalls = 0;
  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        action:
          slot.estimatedTokens >= 400 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: slot.estimatedTokens >= 400 ? 'system' : 'keep_role',
        actionConfidence: 0.94,
        recencyProb: 0.25,
      })),
      resolvedModel: 'typesafe/jev-1.14',
      usage: { inputTokens: 600, outputTokens: 15, costUsd: 0.000025 },
      latencyMs: 90,
      callCount: 1,
    };
  };

  const mockDiff = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.94,
      boundaryLevel: h.candidates.some((c) => c.level === 'L0_line')
        ? 'L0_line'
        : h.candidates[0]?.level || 'L4_message',
      boundaryConfidence: 0.9,
      sourceCategory: h.isFrozenTailSlot ? 'memory_summary' : 'status_tracker',
      sourceConfidence: 0.92,
      contradictionProb: 0.25,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.5,
    })),
    resolvedModel: 'typesafe/jev-1.14',
    usage: { inputTokens: 700, outputTokens: 20, costUsd: 0.00003 },
    latencyMs: 110,
    callCount: 1,
  });

  const makePreChat = (withdrawal, overrideWorld = null) => [
    { role: 'system', content: `<policy>Platform Safety Instructions.</policy>\n${'Static safety rule.\n'.repeat(120)}` },
    { role: 'user', content: '[OOC] Keep continuity.' },
    { role: 'assistant', content: 'Understood.' },
    {
      role: 'user',
      content:
        overrideWorld ||
        `# World State\n${'Immutable encyclopedic world setting paragraph.\n'.repeat(220)}\n- Current Withdrawal Status: Lv.${withdrawal > 0 ? 1 : 0} (${withdrawal}/100) - [Strict Conservative Pacing Rule]:\n${'Static world closing line.\n'.repeat(100)}`,
    },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
  ];

  const makePost = (memA, memB) => [
    { role: 'user', content: '[Guide] Short formatting hint.' },
    { role: 'user', content: `[Memory Archive Alpha]\n${'Long archived story chapter A.\n'.repeat(180)}\n${memA.join('\n')}` },
    { role: 'user', content: `[Rule Card Beta]\n${'Persistent world rule clause B.\n'.repeat(60)}` },
    { role: 'user', content: '[Tiny A]' },
    { role: 'user', content: `[Memory Archive Gamma]\n${'Long archived story chapter C.\n'.repeat(200)}\n${memB.join('\n')}` },
    { role: 'user', content: '[End]' },
  ];

  // Build 24 chat turns interleaved with heavy non-chat `[System]` / `assistant: ## Response` blocks
  const buildInterleavedChat = (startIdx, endIdx) => {
    const out = [];
    for (let i = startIdx; i <= endIdx; i++) {
      if (i % 3 === 0) {
        out.push({
          role: 'system',
          content: `assistant: ## Response summary chunk ${i}\n${'Summarized historical dialogue record.\n'.repeat(45)}`,
        });
      }
      out.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        memo: `c${i}`,
        removable: true,
        content: `Dialogue turn ${i}: ${'Story prose content line. '.repeat(25)}`,
      });
    }
    return out;
  };

  const allChatIds = new Set(Array.from({ length: 30 }, (_, i) => `c${i}`));
  const chatIdToIndex = new Map([...allChatIds].map((id, idx) => [id, idx]));
  const chatMeta = {
    allChatIds,
    disabledChatIds: new Set(),
    chatIdToIndex,
    storeMessageCount: allChatIds.size,
  };

  // Turn 0 (Baseline): 24 chat turns (c0..c23) + interleaved heavy system blocks + heavy postMessages
  const raw0 = [
    ...makePreChat(10),
    ...buildInterleavedChat(0, 23),
    ...makePost(['Ep A1: Gate opened.'], ['Ep C1: Met Aria.']),
  ];
  const r0 = await processRequestTurn({
    scopeKey: 's_v035_ltm_compress',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: allChatIds,
    liveChatMessageIds: allChatIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(layoutCalls, 1, 'Heavy native postMessages must run Call #1 right on Baseline');
  assert.equal(r0.diag.frozenMemorySlots, 3);

  // Turn 1: Long-term memory compresses 17 oldest turns (c0..c16) AND drops all interleaved
  // heavy system summary blocks between them, leaving only c17..c25 + 1-line withdrawal change!
  const raw1 = [
    ...makePreChat(0),
    ...buildInterleavedChat(17, 25),
    ...makePost(['Ep A1: Gate opened.', 'Ep A2: Entered hall.'], ['Ep C1: Met Aria.', 'Ep C2: Took oath.']),
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_v035_ltm_compress',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: allChatIds,
    liveChatMessageIds: allChatIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated', `Must NOT falsely auto_rebase on LTM compression; got ${r1.outcome}/${r1.reason}`);
  assert.equal(r1.reason, 'jev_relocated_sliding_window');
  assert.equal(r1.diag.frontTrimmed, 17);
  assert.ok(r1.diag.hunkCount <= 6, `Expected tiny preChat+tail hunkCount, got ${r1.diag.hunkCount}`);
  assert.ok(r1.diag.changeRatio < 0.1, `Expected low changeRatio (< 0.1), got ${r1.diag.changeRatio}`);
  assert.equal(layoutCalls, 1, 'Must reuse Baseline tailPlan with 0 extra Call #1 calls');
  assert.equal(
    findCommonPrefix(r0.nextScopeState.frozenPreChat, r1.messages).preserved,
    true,
    'Entire #1 system + frozenPreChat MUST stay 100% byte-identical across LTM compression!'
  );
  const delta1 = r1.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta1 && delta1.content.includes('(0/100)'));
  assert.ok(delta1.content.includes('Ep A2: Entered hall.'));
  assert.ok(delta1.content.includes('Ep C2: Took oath.'));

  // Turn 2: Even if preChat genuinely mutates > 30% triggering `change_ratio_exceeded`,
  // `buildResetState` MUST still carry the validated `tailPlan` and report accurate frozenMemorySlots!
  const rewrittenWorld = `# Completely Replaced World\n${'Brand new alternate campaign lore.\n'.repeat(350)}`;
  const raw2 = [
    ...makePreChat(0, rewrittenWorld),
    ...buildInterleavedChat(17, 27),
    ...makePost(['Ep A1: Gate opened.', 'Ep A2: Entered hall.'], ['Ep C1: Met Aria.', 'Ep C2: Took oath.']),
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's_v035_ltm_compress',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allChatIds,
    liveChatMessageIds: allChatIds,
    chatMeta,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'auto_rebase');
  assert.equal(r2.reason, 'change_ratio_exceeded');
  assert.equal(layoutCalls, 1, 'Carried tailPlan across change_ratio_exceeded with 0 Call #1 calls');
  assert.equal(r2.nextScopeState.frozenTailSlots.length, 3);
  assert.equal(r2.diag.frozenMemorySlots, 3);
  assert.equal(r2.nextScopeState.lastPostMessages.length, 3); // Only the 3 tiny tail cards remain!
});

test('v0.3.5: Baseline immediate Call #1 + transient tail card disappearance (post 9 -> 8) preserves #1 system byte-identical via signature matching without clipping activeUser', async () => {
  let layoutCalls = 0;
  const seenDiffHunkIds = [];

  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        action: slot.estimatedTokens >= 400 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: slot.estimatedTokens >= 400 ? 'system' : 'keep_role',
        actionConfidence: 0.95,
        recencyProb: 0.25,
      })),
      resolvedModel: 'typesafe/jev-1.14',
      usage: { inputTokens: 600, outputTokens: 15, costUsd: 0.000025 },
      latencyMs: 90,
      callCount: 1,
    };
  };

  const mockDiff = async ({ hunks }) => {
    seenDiffHunkIds.push(hunks.map((h) => h.id));
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.92,
        boundaryLevel: h.candidates.some((c) => c.level === 'L0_line')
          ? 'L0_line'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.9,
        sourceCategory: h.isFrozenTailSlot ? 'memory_summary' : 'status_tracker',
        sourceConfidence: 0.9,
        contradictionProb: 0.2,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.5,
      })),
      resolvedModel: 'typesafe/jev-1.14',
      usage: { inputTokens: 500, outputTokens: 15, costUsd: 0.00002 },
      latencyMs: 85,
      callCount: 1,
    };
  };

  const makePrompt = ({ turns, memA, memC, includeTransientCard }) => {
    const post = [
      { role: 'user', content: '[Depth Note A] Tiny helper.' },
      { role: 'user', content: '[Depth Note B] Tiny cue.' },
      { role: 'user', content: '[Depth Note C] Keep pacing steady.' },
      { role: 'user', content: `[Memory Archive Alpha]\n${'Detailed long-term memory log A.\n'.repeat(180)}\n${memA.join('\n')}` },
      { role: 'user', content: `[Core World Rules Beta]\n${'Immutable campaign guideline B.\n'.repeat(65)}` },
      { role: 'user', content: '[Tiny Divider]' },
      { role: 'user', content: `[Memory Archive Gamma]\n${'Detailed long-term memory log C.\n'.repeat(200)}\n${memC.join('\n')}` },
    ];
    if (includeTransientCard) {
      post.push({
        role: 'user',
        content: `[Transient Event Banner]\n${'Conditional one-turn lorebook event detail.\n'.repeat(120)}`,
      });
    }
    post.push({ role: 'user', content: '[Footer] Continue naturally.' });

    return [
      { role: 'system', content: `<policy>Core Safety Policy</policy>\n${'Policy body.\n'.repeat(100)}` },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      ...turns,
      ...post,
    ];
  };

  const allIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2']);

  // Turn 0 (Baseline): postMessages has 9 items (includes Transient Event Banner at negOffset 2)
  const raw0 = makePrompt({
    turns: [{ role: 'user', memo: 'u0', removable: true, content: 'Turn 0 active user input' }],
    memA: ['Ep A1: Arrived at harbor.'],
    memC: ['Ep C1: Spoke to merchant.'],
    includeTransientCard: true,
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v035_transient_shift',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: allIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(layoutCalls, 1);
  assert.equal(r0.diag.frozenMemorySlots, 4); // Alpha, Beta, Gamma, Transient
  assert.ok(r0.diag.keptTailTokens < 600);

  // Turn 1: Transient Event Banner disappears -> postMessages shrinks 9 -> 8 (Alpha/Beta/Gamma shift -1)!
  const raw1 = makePrompt({
    turns: [
      { role: 'user', memo: 'u0', removable: true, content: 'Turn 0 active user input' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Turn 0 assistant reply' },
      { role: 'user', memo: 'u1', removable: true, content: 'Turn 1 active user input' },
    ],
    memA: ['Ep A1: Arrived at harbor.', 'Ep A2: Boarded the ferry.'],
    memC: ['Ep C1: Spoke to merchant.', 'Ep C2: Bought lantern.'],
    includeTransientCard: false,
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v035_transient_shift',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: allIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(layoutCalls, 1, 'tailPlan MUST remain valid via signature matching (0 extra Call #1!)');
  assert.ok(r1.summary.keptTailTokens < 600, `keptTailTokens (${r1.summary.keptTailTokens}) must stay tiny`);
  // CRITICAL: Turn 0 -> Turn 1 ENTIRE prefix (including #1 system with hoisted tail slots AND u0) MUST be 100% byte-identical!
  const keptCount0 = r0.nextScopeState.lastPostMessages.length;
  assert.equal(
    findCommonPrefix(r0.messages.slice(0, -keptCount0), r1.messages).preserved,
    true,
    'Turn 0 -> Turn 1 prefix (including #1 system) MUST be 100% byte-identical with ZERO cold Turn 1 miss!'
  );
  // Active turn u1 MUST stay inside frozenSentPrefix (NOT clipped into lastPostMessages!)
  assert.ok(r1.nextScopeState.frozenSentPrefix.some((m) => m.content === 'Turn 1 active user input'));
  assert.ok(!r1.nextScopeState.lastPostMessages.some((m) => m.content === 'Turn 1 active user input'));
  // Only the newly appended memory lines (Ep A2, Ep C2) + transient removal notice appear in delta
  const d1 = r1.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(d1 && d1.content.includes('Ep A2: Boarded the ferry.'));
  assert.ok(d1.content.includes('Ep C2: Bought lantern.'));
  assert.ok(!d1.content.includes('Immutable campaign guideline B.'));

  // Turn 2: Transient card stays absent -> NO repeated removal hunk, Turn 1 -> Turn 2 100% byte-exact!
  const raw2 = makePrompt({
    turns: [
      { role: 'user', memo: 'u0', removable: true, content: 'Turn 0 active user input' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Turn 0 assistant reply' },
      { role: 'user', memo: 'u1', removable: true, content: 'Turn 1 active user input' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'Turn 1 assistant reply' },
      { role: 'user', memo: 'u2', removable: true, content: 'Turn 2 active user input' },
    ],
    memA: ['Ep A1: Arrived at harbor.', 'Ep A2: Boarded the ferry.', 'Ep A3: Reached lighthouse.'],
    memC: ['Ep C1: Spoke to merchant.', 'Ep C2: Bought lantern.'],
    includeTransientCard: false,
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v035_transient_shift',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(layoutCalls, 1);
  const keptCount1 = r1.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r1.messages.slice(0, -keptCount1), r2.messages).preserved, true);
  // Turn 2 must NOT re-emit a `_removed_` hunk for the already-absent transient card!
  assert.equal(
    seenDiffHunkIds[1].some((id) => id.includes('_removed_')),
    false,
    `Turn 2 should not re-emit removal hunk: ${JSON.stringify(seenDiffHunkIds[1])}`
  );
});

test('v0.3.7: partial detectShiftedPostSuffix match (shiftedPost=2 on static last 2 cards) MUST NOT override validated 9-slot native_post Baseline tailPlan or cause system_appended / 14k tail leak', async () => {
  let layoutCalls = 0;
  const seenHunksByTurn = [];

  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        action: slot.estimatedTokens >= 400 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: slot.estimatedTokens >= 400 ? 'system' : 'keep_role',
        actionConfidence: 0.9,
        recencyProb: 0.32,
      })),
      resolvedModel: 'typesafe/jev-1.14',
      usage: { inputTokens: 600, outputTokens: 15, costUsd: 0.000025 },
      latencyMs: 90,
      callCount: 1,
    };
  };

  const mockDiff = async ({ hunks }) => {
    seenHunksByTurn.push(hunks.map((h) => h.id));
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.92,
        boundaryLevel: h.candidates.some((c) => c.level === 'L0_line')
          ? 'L0_line'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.9,
        sourceCategory: h.isFrozenTailSlot ? 'memory_summary' : 'status_tracker',
        sourceConfidence: 0.9,
        contradictionProb: 0.25,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.5,
      })),
      resolvedModel: 'typesafe/jev-1.14',
      usage: { inputTokens: 500, outputTokens: 15, costUsd: 0.00002 },
      latencyMs: 85,
      callCount: 1,
    };
  };

  // Reproduces exact v0.3.6 live tail shape:
  // [-9: u:138, -8: u:115, -7: u:185, -6: u:6023 (mutates), -5: u:558, -4: u:35 (mutates slightly),
  //  -3: u:7555 (mutates), -2: u:1977 (static!), -1: u:27 (static!)]
  // Because -2 and -1 are static while -3 and -4 both mutate on Turn 1, detectShiftedPostSuffix
  // returns `postCount = 2`! v0.3.7 MUST ignore that partial 2-slot match and preserve the 9-slot tailPlan!
  const makePrompt = ({ turns, mem6, tiny4, mem3, includeCard2 = true }) => {
    const post = [
      { role: 'user', content: '[Depth A] Short instruction helper.' },
      { role: 'user', content: '[Depth B] Short narrative reminder.' },
      { role: 'user', content: '[Depth C] Maintain continuity and pacing.' },
      { role: 'user', content: `[Memory Archive Alpha]\n${'Archived memory block A.\n'.repeat(220)}\n${mem6.join('\n')}` },
      { role: 'user', content: `[Rule Card Beta]\n${'Immutable campaign guideline clause B.\n'.repeat(65)}` },
      { role: 'user', content: `[Counter ${tiny4}]` },
      { role: 'user', content: `[Memory Archive Gamma]\n${'Archived memory block C.\n'.repeat(260)}\n${mem3.join('\n')}` },
    ];
    if (includeCard2) {
      post.push({
        role: 'user',
        content: `[Static Lore Card Delta]\n${'Static long reference sheet D.\n'.repeat(110)}`,
      });
    }
    post.push({ role: 'user', content: '[End] Reply naturally.' });

    return [
      { role: 'system', content: `<policy>Platform Safety Instructions.</policy>\n${'Policy body.\n'.repeat(80)}` },
      { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
      ...turns,
      ...post,
    ];
  };

  // Turn 0 (Baseline): 9 native postMessages -> Call #1 freezes 4 heavy slots (Alpha, Beta, Gamma, Delta)
  const raw0 = makePrompt({
    turns: [
      { role: 'user', removable: true, content: 'Turn 0 user action' },
      { role: 'assistant', removable: true, content: 'Turn 0 assistant reply' },
      { role: 'user', removable: true, content: 'Turn 1 user action' },
    ],
    mem6: ['Ep A1: Gate opened.'],
    tiny4: 't0',
    mem3: ['Ep C1: Met Aria.'],
    includeCard2: true,
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v037_no_partial_shifted_override',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(layoutCalls, 1);
  assert.equal(r0.diag.frozenMemorySlots, 4);
  assert.ok(r0.diag.keptTailTokens < 600);
  const baseLeadSysChars = r0.diag.topSystemChars;

  // Turn 1 (+2 turns): -2 (Delta) and -1 (End) stay byte-identical while -3 (Gamma) & -4 (Counter) mutate!
  // detectShiftedPostSuffix would return 2 here, which previously wiped the 4-slot tailPlan!
  const raw1 = makePrompt({
    turns: [
      { role: 'user', removable: true, content: 'Turn 0 user action' },
      { role: 'assistant', removable: true, content: 'Turn 0 assistant reply' },
      { role: 'user', removable: true, content: 'Turn 1 user action' },
      { role: 'assistant', removable: true, content: 'Turn 1 assistant reply' },
      { role: 'user', removable: true, content: 'Turn 2 user action' },
    ],
    mem6: ['Ep A1: Gate opened.', 'Ep A2: Entered courtyard.'],
    tiny4: 't1',
    mem3: ['Ep C1: Met Aria.', 'Ep C2: Took lantern.'],
    includeCard2: true,
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v037_no_partial_shifted_override',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.diag.shiftedPost, 0, 'Partial shiftedPost=2 must NOT override 9-slot native_post tailPlan!');
  assert.equal(layoutCalls, 1, 'Must NOT re-run Call #1 or duplicate frozenTailSlots into #1 system!');
  assert.equal(r1.diag.frozenMemorySlots, 4);
  assert.equal(r1.diag.hoistedTailSlots, 0);
  assert.equal(r1.diag.topSystemChars, baseLeadSysChars, '#1 system MUST stay 100% unchanged (no system_appended!)');
  assert.ok(r1.summary.keptTailTokens < 600, `keptTailTokens (${r1.summary.keptTailTokens}) must stay < 600, not leak 14k!`);
  // Entire Turn 0 prefix (including #1 system + all 3 turns, minus 5 tiny keptPost) MUST match Turn 1 100%!
  const keptCount0 = r0.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r0.messages.slice(0, -keptCount0), r1.messages).preserved, true);
  // Zero false msg_*_added / msg_*_removed hunks from mis-sliced postMessages!
  assert.equal(
    seenHunksByTurn[0].some((id) => id.startsWith('msg_')),
    false,
    `Unexpected prefix msg_* hunks: ${JSON.stringify(seenHunksByTurn[0])}`
  );

  // Turn 2 (+2 turns, Delta card disappears -> 9 -> 8): signature matching keeps all remaining slots frozen!
  const raw2 = makePrompt({
    turns: [
      { role: 'user', removable: true, content: 'Turn 0 user action' },
      { role: 'assistant', removable: true, content: 'Turn 0 assistant reply' },
      { role: 'user', removable: true, content: 'Turn 1 user action' },
      { role: 'assistant', removable: true, content: 'Turn 1 assistant reply' },
      { role: 'user', removable: true, content: 'Turn 2 user action' },
      { role: 'assistant', removable: true, content: 'Turn 2 assistant reply' },
      { role: 'user', removable: true, content: 'Turn 3 user action' },
    ],
    mem6: ['Ep A1: Gate opened.', 'Ep A2: Entered courtyard.', 'Ep A3: Climbed stairs.'],
    tiny4: 't2',
    mem3: ['Ep C1: Met Aria.', 'Ep C2: Took lantern.', 'Ep C3: Found map.'],
    includeCard2: false,
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v037_no_partial_shifted_override',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(layoutCalls, 1);
  assert.equal(r2.diag.frozenMemorySlots, 4);
  assert.ok(r2.summary.keptTailTokens < 600);
  const keptCount1 = r1.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r1.messages.slice(0, -keptCount1), r2.messages).preserved, true);
});

test('v0.3.8: re-ranked RAG frozen tail slots slash deltaTokens via order-invariant move dedup, Baseline-Slot refs, and Epoch content-hash mode:ref across 4 turns without auto_rebase', async () => {
  const mkRagChunk = (id) =>
    `[RAG Archive Chunk #${id}] In district ${id}, Clara inspected the weathered brass ledger left behind at the harbour warehouse, cross-referencing the courier manifest with the midnight ferry schedule and noting every discrepancy for the investigation.`;

  const makePrompt = ({ turns, ragA, ragB }) => [
    { role: 'system', content: '<policy>Static system instructions</policy>\n' + 'Core rule. '.repeat(120) },
    ...turns,
    { role: 'user', content: 'Tiny kept tail card A (140 tok). '.repeat(15) },
    { role: 'system', content: `<RAG_A>\n${ragA.join('\n\n')}\n</RAG_A>` },
    { role: 'system', content: 'Tiny kept tail card B (120 tok). '.repeat(12) },
    { role: 'system', content: `<RAG_B>\n${ragB.join('\n\n')}\n</RAG_B>` },
    { role: 'user', content: 'Tiny tail directive' },
  ];

  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 600, costUsd: 0.00003 },
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: s.estimatedTokens >= 800 ? 'system' : 'keep_role',
      actionConfidence: 0.92,
      recencyProb: 0.3,
    })),
  });

  const mockDiff = async ({ hunks }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 400, costUsd: 0.00002 },
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.9,
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.3,
      priorityScore: 1,
    })),
  });

  const baseA = Array.from({ length: 14 }, (_, i) => mkRagChunk(i + 1));
  const baseB = Array.from({ length: 14 }, (_, i) => mkRagChunk(100 + i + 1));

  // Turn 0: Baseline (immediate Call #1 freezes both ~1.2k+ tok RAG slots into #1 system)
  const raw0 = makePrompt({
    turns: [{ role: 'user', memo: 'u0', removable: true, content: 'Turn 0 input' }],
    ragA: baseA,
    ragB: baseB,
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v038_rag_rerank_epoch_ref',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3']),
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens: 5000 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.diag.frozenMemorySlots, 2);

  // Turn 1: Heavily re-rank ALL 14 chunks in both slots + drop chunk #1 & #101 + add ONLY #50 & #150!
  const raw1 = makePrompt({
    turns: [
      { role: 'user', memo: 'u0', removable: true, content: 'Turn 0 input' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Turn 0 reply' },
      { role: 'user', memo: 'u1', removable: true, content: 'Turn 1 input' },
    ],
    ragA: [...baseA.slice(1).reverse(), mkRagChunk(50)],
    ragB: [...baseB.slice(1).reverse(), mkRagChunk(150)],
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v038_rag_rerank_epoch_ref',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3']),
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens: 5000 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.ok(r1.summary.deltaTokens < 500, `Re-ranked RAG delta must stay <500 tok, got ${r1.summary.deltaTokens}`);
  assert.ok(Array.isArray(r1.diag.tailSlotDiff) && r1.diag.tailSlotDiff.length === 2);
  assert.ok(r1.diag.tailSlotDiff[0].moveSavedTok > 200, 'Diagnostics must report moveSavedTok');
  const r1Text = r1.messages.map((m) => m.content).join('\n');
  assert.ok(r1Text.includes('RAG Archive Chunk #50') && r1Text.includes('RAG Archive Chunk #150'));

  // Turn 2: Re-rank again + drop #50 + rotate baseline Chunk #1 (already in #1 system!) back in + add #51!
  const raw2 = makePrompt({
    turns: [
      ...raw1.slice(1, 4),
      { role: 'assistant', memo: 'a1', removable: true, content: 'Turn 1 reply' },
      { role: 'user', memo: 'u2', removable: true, content: 'Turn 2 input' },
    ],
    ragA: [mkRagChunk(1), ...baseA.slice(2), mkRagChunk(51)],
    ragB: [...baseB.slice(2), mkRagChunk(150)],
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v038_rag_rerank_epoch_ref',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3']),
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens: 5000 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.ok(r2.summary.refCount >= 1, `Expected Baseline-Slot ref on Turn 2, got refCount=${r2.summary.refCount}`);
  assert.ok(r2.summary.deltaTokens < 450, `Turn 2 delta must stay <450 tok, got ${r2.summary.deltaTokens}`);
  const r2Delta = r2.messages.find((m) => m.name === '__jevcache_delta__' && m.content.includes('turn="2"'));
  assert.ok(r2Delta && r2Delta.content.includes('Baseline-Slot-4'));
  assert.ok(r2Delta.content.includes('RAG Archive Chunk #51'));

  // Turn 3: Chunk #50 (emitted in Turn 1 as T1-1!) rotates back into RAG_A at a brand-new line position!
  // Epoch content-hash `mode: 'ref'` MUST reference T1-1 instead of re-emitting #50 verbatim!
  const raw3 = makePrompt({
    turns: [
      ...raw2.slice(1, 6),
      { role: 'assistant', memo: 'a2', removable: true, content: 'Turn 2 reply' },
      { role: 'user', memo: 'u3', removable: true, content: 'Turn 3 input' },
    ],
    ragA: [mkRagChunk(50), ...baseA.slice(2), mkRagChunk(51)],
    ragB: [...baseB.slice(2), mkRagChunk(150)],
  });
  const r3 = await processRequestTurn({
    scopeKey: 's_v038_rag_rerank_epoch_ref',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3']),
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens: 5000 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.ok(
    r3.reason === 'jev_ref_only' || r3.reason === 'blueprint_reused_ref_only',
    `Re-activated Turn-1 chunk must resolve via Epoch ref, got ${r3.reason}`
  );
  assert.equal(r3.summary.refCount, 1);
  assert.equal(r3.summary.relocatedCount, 0);
  assert.ok(r3.summary.deltaTokens < 160, `Ref-only delta must be tiny, got ${r3.summary.deltaTokens}`);
  const keptCount2 = r2.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r2.messages.slice(0, -keptCount2), r3.messages).preserved, true);
});

test('v0.3.8: growing chat inserting +2 turns before shifted [cardA, cardB, cardC, [Memory](removable)] emits zero fake added/removed hunks and never duplicates [Memory]', async () => {
  const mkMemory = (items) =>
    `[Memory]\n${items.map((x) => `- [Episode ${x}] Detailed summary of scene ${x} with full cast and location details.`).join('\n')}`;

  const makePrompt = ({ pastTurns, memItems, tailMem }) => [
    { role: 'system', content: '<policy>Platform rules</policy>\n' + 'Rule. '.repeat(120) },
    { role: 'system', content: 'Worldbook lore block\n' + 'Lore. '.repeat(80) },
    ...pastTurns,
    { role: 'system', content: '[Depth Card A] Static narrative pacing guidance '.repeat(5) },
    { role: 'system', content: '[Depth Card B] Static formatting checklist '.repeat(5) },
    { role: 'user', content: '[Depth Card C] Scene anchor note' },
    { role: 'user', removable: true, content: mkMemory(memItems) },
    { role: 'user', content: 'Post card 1 (138 tok). '.repeat(14) },
    { role: 'system', content: '<JevNameLine>Names</JevNameLine>' },
    { role: 'system', content: `<RollingTail>\n${tailMem.join('\n\n')}\n</RollingTail>` },
    { role: 'user', content: 'Tiny post directive' },
  ];

  const seenHunkIds = [];
  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 400, costUsd: 0.00002 },
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: s.estimatedTokens >= 800 ? 'system' : 'keep_role',
      actionConfidence: 0.9,
      recencyProb: 0.3,
    })),
  });
  const mockDiff = async ({ hunks }) => {
    seenHunkIds.push(hunks.map((h) => h.id));
    return {
      ok: true,
      resolvedModel: 'typesafe/jev-1.14',
      callCount: 1,
      usage: { inputTokens: 300, costUsd: 0.000015 },
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.9,
        boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
        sourceCategory: 'memory_summary',
        contradictionProb: 0.3,
        priorityScore: 1,
      })),
    };
  };

  const baseTailMem = Array.from(
    { length: 28 },
    (_, i) => `[Long Memory #${i}] Archival chronicle record ${i} with immutable background context for character motivation, district alliances, and plot history across the northern border.`
  );
  const baseMemItems = Array.from({ length: 30 }, (_, i) => i + 1);

  const raw0 = makePrompt({
    pastTurns: [
      { role: 'system', content: 'user: Turn 0 opening' },
      { role: 'system', content: 'assistant: Turn 0 reply' },
    ],
    memItems: baseMemItems,
    tailMem: baseTailMem,
  });
  const r0 = await processRequestTurn({
    scopeKey: 's_v038_shifted_prefix_tail',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');

  // Turn 1: +2 new turns inserted right BEFORE [Depth Card A, B, C, [Memory]]!
  const raw1 = makePrompt({
    pastTurns: [
      { role: 'system', content: 'user: Turn 0 opening' },
      { role: 'system', content: 'assistant: Turn 0 reply' },
      { role: 'system', content: 'assistant: BRAND_NEW_REPLY_TURN_1' },
      { role: 'user', content: 'BRAND_NEW_USER_TURN_1' },
    ],
    memItems: [...baseMemItems, 31],
    tailMem: [...baseTailMem, '[Long Memory #99] Brand new archival entry from turn 1.'],
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_v038_shifted_prefix_tail',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.diag.shiftedTailInPrefix, 4, 'Must detect the 4 shifted trailing cards before nativePost');
  // ZERO fake msg_*_added or msg_*_removed hunks!
  assert.equal(
    seenHunkIds[0].some((id) => id.includes('_added_') || id.includes('_removed_')),
    false,
    `Unexpected fake added/removed hunks: ${JSON.stringify(seenHunkIds[0])}`
  );
  // New turns must appear cleanly in outMessages, and `[Memory]` MUST NOT be duplicated!
  const r1Contents = r1.messages.map((m) => m.content);
  assert.ok(r1Contents.some((c) => c.includes('BRAND_NEW_REPLY_TURN_1')));
  assert.ok(r1Contents.some((c) => c.includes('BRAND_NEW_USER_TURN_1')));
  assert.equal(
    r1Contents.filter((c) => c.startsWith('[Memory]\n')).length,
    1,
    'Frozen [Memory] must NOT be duplicated at the tail!'
  );
  assert.ok(r1Contents.some((c) => c.includes('Episode 31')));
  const keptCount0 = r0.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r0.messages.slice(0, -keptCount0), r1.messages).preserved, true);

  // Turn 2: +2 more turns inserted right BEFORE [Depth Card A, B, C, [Memory]]!
  const raw2 = makePrompt({
    pastTurns: [
      { role: 'system', content: 'user: Turn 0 opening' },
      { role: 'system', content: 'assistant: Turn 0 reply' },
      { role: 'system', content: 'assistant: BRAND_NEW_REPLY_TURN_1' },
      { role: 'user', content: 'BRAND_NEW_USER_TURN_1' },
      { role: 'system', content: 'assistant: BRAND_NEW_REPLY_TURN_2' },
      { role: 'user', content: 'BRAND_NEW_USER_TURN_2' },
    ],
    memItems: [...baseMemItems, 31, 32],
    tailMem: [
      ...baseTailMem,
      '[Long Memory #99] Brand new archival entry from turn 1.',
      '[Long Memory #100] Brand new archival entry from turn 2.',
    ],
  });
  const r2 = await processRequestTurn({
    scopeKey: 's_v038_shifted_prefix_tail',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.diag.shiftedTailInPrefix, 4);
  assert.equal(
    seenHunkIds[1].some((id) => id.includes('_added_') || id.includes('_removed_')),
    false
  );
  assert.equal(
    r2.messages.filter((m) => String(m.content || '').startsWith('[Memory]\n')).length,
    1
  );
  const keptCount1 = r1.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r1.messages.slice(0, -keptCount1), r2.messages).preserved, true);
});

test('v0.3.8: low-confidence removed hunks (e.g. summarized old turns scrolling out of preChat) default to ignore_keep_frozen instead of vague removal stubs', async () => {
  const { interpretHunkDecision } = await import('../src/jev-client.js');
  const removedHunk = {
    id: 'msg_23_removed_4',
    changeKind: 'removed',
    prefixShare: 0.01,
    candidates: [],
    hints: { matchedLorebook: null },
  };
  const decLow = interpretHunkDecision(
    removedHunk,
    {
      h0_action: { choice: 'relocate_to_tail', confidence: 0.32 },
      h0_source: { choice: 'chat_correction', confidence: 0.7 },
      h0_contradiction: { noul: 0.35 },
      h0_priority: { score: 0.5 },
    },
    0,
    DEFAULT_SETTINGS
  );
  assert.equal(decLow.action, 'ignore_keep_frozen');
  assert.equal(decLow.lowActionConfidenceFallback, true);

  // High-confidence explicit removal STILL relocates when Jev is confident (>= threshold)!
  const decHigh = interpretHunkDecision(
    removedHunk,
    {
      h0_action: { choice: 'relocate_to_tail', confidence: 0.88 },
      h0_source: { choice: 'status_tracker', confidence: 0.9 },
      h0_contradiction: { noul: 0.65 },
      h0_priority: { score: 1.5 },
    },
    0,
    DEFAULT_SETTINGS
  );
  assert.equal(decHigh.action, 'relocate_to_tail');
  assert.equal(decHigh.lowActionConfidenceFallback, false);
});

test('v0.3.9: sealPostPreChatSystemRoles keeps OpenAI-to-Gemini proxy systemInstruction 100% byte-identical across 4 turns even when appended turns and mutating tail cards arrive as role:system', async () => {
  // Simulate an OpenAI-to-Gemini proxy that extracts ALL `role === "system"` messages anywhere in
  // `messages[]` into `systemInstruction` and places the rest into `contents[]`.
  const extractProxySystemInstruction = (msgs) =>
    msgs
      .filter((m) => m && m.role === 'system')
      .map((m) => String(m.content || ''))
      .join('\n\n');

  const mkMemory = (items) =>
    `[Memory]\n${items.map((x) => `- [Episode ${x}] Detailed summary of scene ${x} with cast and location notes.`).join('\n')}`;

  const makePrompt = ({ pastTurns, memItems, tailMem, tinyCounter }) => [
    { role: 'system', content: '<policy>Platform Safety Instructions</policy>\n' + 'Rule. '.repeat(120) },
    { role: 'user', content: '[OOC] Ready?' },
    { role: 'assistant', content: 'Ready.' },
    ...pastTurns,
    { role: 'system', content: '[Depth Card A] Static pacing rule '.repeat(5) },
    { role: 'system', content: '[Depth Card B] Static style rule '.repeat(5) },
    { role: 'user', content: '[Depth Card C] Anchor note' },
    { role: 'user', removable: true, content: mkMemory(memItems) },
    { role: 'user', content: 'Post card 1 (138 tok). '.repeat(14) },
    { role: 'system', content: '<JevNameLine>Character Names</JevNameLine>' },
    { role: 'system', content: `<RollingTail>\n${tailMem.join('\n\n')}\n</RollingTail>` },
    { role: 'system', content: `[Image Tag Check] Verify tags on turn ${tinyCounter}` },
    { role: 'user', content: 'Tiny post directive' },
  ];

  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 400, costUsd: 0.00002 },
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: s.estimatedTokens >= 800 ? 'system' : 'keep_role',
      actionConfidence: 0.9,
      recencyProb: 0.3,
    })),
  });
  const mockDiff = async ({ hunks }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 300, costUsd: 0.000015 },
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.9,
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.3,
      priorityScore: 1,
    })),
  });

  const baseTailMem = Array.from(
    { length: 42 },
    (_, i) => `[Long Memory #${i}] Archival chronicle record ${i} with immutable background context for character motivation and plot history.`
  );
  const baseMemItems = Array.from({ length: 24 }, (_, i) => i + 1);

  // Part A: Real RisuAI layout where `chatMessageIds` identifies pastTurns on Turn 0 ->
  // Call #1 warms `tailPlan` on Turn 0, so `systemInstruction` stays 100% byte-identical from Turn 0 -> 1 -> 2!
  const chatIdsA = new Set(['turn-0', 'turn-1a', 'turn-1u', 'turn-2a', 'turn-2u']);
  const rawA0 = makePrompt({
    pastTurns: [{ role: 'system', memo: 'turn-0', content: 'user: Opening turn 0' }],
    memItems: baseMemItems,
    tailMem: baseTailMem,
    tinyCounter: 1,
  });
  const rA0 = await processRequestTurn({
    scopeKey: 's_v039_seal_native_post',
    currRawMessages: rawA0,
    prevScopeState: null,
    chatMessageIds: chatIdsA,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(rA0.outcome, 'baseline_created');
  assert.equal(rA0.diag.frozenMemorySlots, 1);
  assert.ok(rA0.diag.sealedTailSystem >= 2, `Expected kept system tail cards sealed on Turn 0, got ${rA0.diag.sealedTailSystem}`);
  const sysA0 = extractProxySystemInstruction(rA0.messages);

  const rawA1 = makePrompt({
    pastTurns: [
      { role: 'system', memo: 'turn-0', content: 'user: Opening turn 0' },
      { role: 'system', memo: 'turn-1a', content: 'assistant: Reply turn 0 (formatted as system!)' },
      { role: 'system', memo: 'turn-1u', content: 'user: 이어서 계속 (formatted as system!)' },
    ],
    memItems: [...baseMemItems, 25],
    tailMem: [...baseTailMem, '[Long Memory #99] Turn 1 new memory.'],
    tinyCounter: 2,
  });
  const rA1 = await processRequestTurn({
    scopeKey: 's_v039_seal_native_post',
    currRawMessages: rawA1,
    prevScopeState: rA0.nextScopeState,
    chatMessageIds: chatIdsA,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(rA1.outcome, 'relocated');
  assert.equal(
    extractProxySystemInstruction(rA1.messages),
    sysA0,
    'OpenAI-to-Gemini proxy systemInstruction MUST stay 100% byte-identical on Turn 1 (nativePost)!'
  );
  assert.ok(rA1.diag.sealedTailSystem >= 4, `Expected >=4 sealed tail system msgs on Turn 1, got ${rA1.diag.sealedTailSystem}`);

  const rawA2 = makePrompt({
    pastTurns: [
      { role: 'system', memo: 'turn-0', content: 'user: Opening turn 0' },
      { role: 'system', memo: 'turn-1a', content: 'assistant: Reply turn 0 (formatted as system!)' },
      { role: 'system', memo: 'turn-1u', content: 'user: 이어서 계속 (formatted as system!)' },
      { role: 'system', memo: 'turn-2a', content: 'assistant: Reply turn 1 (formatted as system!)' },
      { role: 'system', memo: 'turn-2u', content: 'user: 다음이야기 (formatted as system!)' },
    ],
    memItems: [...baseMemItems, 25, 26],
    tailMem: [...baseTailMem, '[Long Memory #99] Turn 1 new memory.', '[Long Memory #100] Turn 2 new memory.'],
    tinyCounter: 3,
  });
  const rA2 = await processRequestTurn({
    scopeKey: 's_v039_seal_native_post',
    currRawMessages: rawA2,
    prevScopeState: rA1.nextScopeState,
    chatMessageIds: chatIdsA,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(rA2.outcome, 'relocated');
  assert.equal(
    extractProxySystemInstruction(rA2.messages),
    sysA0,
    'OpenAI-to-Gemini proxy systemInstruction MUST stay 100% byte-identical on Turn 2 (nativePost)!'
  );
  const firstNonSysA2 = rA2.messages.findIndex((m) => m.role !== 'system');
  assert.ok(firstNonSysA2 > 0);
  assert.equal(
    rA2.messages.slice(firstNonSysA2).some((m) => m.role === 'system'),
    false,
    'Zero role:system messages may leak after frozen leading system zone!'
  );
  const keptCountA1 = rA1.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(rA1.messages.slice(0, -keptCountA1), rA2.messages).preserved, true);

  // Part B: Pure anonymous turns (shiftedPost first discovered on Turn 1) ->
  // Turn 1 builds tailPlan (final sys1), and Turn 2 -> Turn 3 keep `systemInstruction` 100% identical!
  const rawB0 = makePrompt({
    pastTurns: [{ role: 'system', content: 'user: Opening turn 0' }],
    memItems: baseMemItems,
    tailMem: baseTailMem,
    tinyCounter: 1,
  });
  const rB0 = await processRequestTurn({
    scopeKey: 's_v039_seal_shifted_post',
    currRawMessages: rawB0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  const rawB1 = makePrompt({
    pastTurns: [
      { role: 'system', content: 'user: Opening turn 0' },
      { role: 'system', content: 'assistant: Reply turn 0 (formatted as system!)' },
      { role: 'system', content: 'user: 이어서 계속 (formatted as system!)' },
    ],
    memItems: [...baseMemItems, 25],
    tailMem: [...baseTailMem, '[Long Memory #99] Turn 1 new memory.'],
    tinyCounter: 2,
  });
  const rB1 = await processRequestTurn({
    scopeKey: 's_v039_seal_shifted_post',
    currRawMessages: rawB1,
    prevScopeState: rB0.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(rB1.outcome, 'relocated');
  assert.equal(rB1.diag.frozenMemorySlots, 1);
  const sysB1 = extractProxySystemInstruction(rB1.messages);

  const rawB2 = makePrompt({
    pastTurns: [
      { role: 'system', content: 'user: Opening turn 0' },
      { role: 'system', content: 'assistant: Reply turn 0 (formatted as system!)' },
      { role: 'system', content: 'user: 이어서 계속 (formatted as system!)' },
      { role: 'system', content: 'assistant: Reply turn 1 (formatted as system!)' },
      { role: 'system', content: 'user: 다음이야기 (formatted as system!)' },
    ],
    memItems: [...baseMemItems, 25, 26],
    tailMem: [...baseTailMem, '[Long Memory #99] Turn 1 new memory.', '[Long Memory #100] Turn 2 new memory.'],
    tinyCounter: 3,
  });
  const rB2 = await processRequestTurn({
    scopeKey: 's_v039_seal_shifted_post',
    currRawMessages: rawB2,
    prevScopeState: rB1.nextScopeState,
    chatMessageIds: new Set(),
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(rB2.outcome, 'relocated');
  assert.equal(
    extractProxySystemInstruction(rB2.messages),
    sysB1,
    'OpenAI-to-Gemini proxy systemInstruction MUST stay 100% byte-identical on Turn 2 (shiftedPost)!'
  );
  const firstNonSysB2 = rB2.messages.findIndex((m) => m.role !== 'system');
  assert.equal(rB2.messages.slice(firstNonSysB2).some((m) => m.role === 'system'), false);

  // Part C: Verify opt-out: when hoistSystemPreChat is false, post-preChat system roles stay untouched!
  const rOff = await processRequestTurn({
    scopeKey: 's_v039_seal_opt_out',
    currRawMessages: rawA0,
    prevScopeState: null,
    chatMessageIds: chatIdsA,
    settings: { ...DEFAULT_SETTINGS, hoistSystemPreChat: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(rOff.diag.sealedTailSystem, undefined);
  assert.ok(rOff.messages.slice(-4).some((m) => m.role === 'system' && m.content.includes('JevNameLine')));
});

test('v0.3.10: mid-Epoch newly appeared heavy tail cards (8k + 2k tok) are dynamically append-frozen beneath the 2,049-tok deadzone, matched across rewritten opening lines, survive transient disappearance, and promote into #1 system on rebase', async () => {
  const extractProxySystemInstruction = (msgs) =>
    msgs
      .filter((m) => m && m.role === 'system')
      .map((m) => String(m.content || ''))
      .join('\n\n');

  const mkPrimaryMem = (extra = '') =>
    `<PrimaryMem>\n${Array.from(
      { length: 44 },
      (_, i) => `- [Archive #${i}] Detailed static chronicle note ${i} about the northern guild and harbor watch.`
    ).join('\n')}${extra ? `\n${extra}` : ''}\n</PrimaryMem>`;

  const mkDynamic8kCard = ({ opening, uniqueEvent }) =>
    `${opening}\n${Array.from(
      { length: 72 },
      (_, i) => `- [Dynamic Lore ${i}] Extended world simulation context entry ${i} covering factions, trade routes, and ongoing intrigue.`
    ).join('\n')}\n- [Event] ${uniqueEvent}\n</DynamicLore>`;

  const mkTransient2kCard = (turnTag) =>
    `<TransientGuide>\n${Array.from(
      { length: 75 },
      (_, i) => `- [Guide Rule ${i}] Stylistic pacing guideline ${i} for scene choreography and dialogue cadence.`
    ).join('\n')}\n- Turn tag: ${turnTag}\n</TransientGuide>`;

  const chatIds = new Set(['t0', 't1a', 't1u', 't2a', 't2u', 't3a', 't3u', 't4a', 't4u', 't5a', 't5u']);

  const makePrompt = ({ turns, primaryExtra = '', dynCard = null, transientCard = null }) => [
    { role: 'system', content: '<policy>Platform Safety</policy>\n' + 'Rule. '.repeat(120) },
    { role: 'user', content: '[OOC] Ready?' },
    { role: 'assistant', content: 'Ready.' },
    ...turns,
    { role: 'user', content: 'Small card 138 tok. '.repeat(12) },
    { role: 'system', content: '<JevNameLine>Names</JevNameLine>' },
    { role: 'user', content: 'Small user card 185 tok. '.repeat(14) },
    { role: 'system', content: mkPrimaryMem(primaryExtra) },
    { role: 'system', content: '[Image Tag Check] Verify image tags cleanly. '.repeat(8) },
    { role: 'system', content: 'Counter: 14' },
    ...(dynCard ? [{ role: 'system', content: dynCard }] : []),
    { role: 'user', content: 'Tiny post directive' },
    ...(transientCard ? [{ role: 'system', content: transientCard }] : []),
  ];

  let layoutCalls = 0;
  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      resolvedModel: 'typesafe/jev-1.14',
      callCount: 1,
      usage: { inputTokens: 400, costUsd: 0.00002 },
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: s.estimatedTokens >= 900 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: s.estimatedTokens >= 900 ? 'system' : 'keep_role',
        actionConfidence: 0.9,
        recencyProb: 0.25,
      })),
    };
  };
  const mockDiff = async ({ hunks }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 300, costUsd: 0.000015 },
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.9,
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'memory_summary',
      contradictionProb: 0.3,
      priorityScore: 1,
    })),
  });

  // Turn 0 (Baseline): only PrimaryMem exists -> Call #1 freezes PrimaryMem -> keptTailTokens <= 1,200
  const turns0 = [{ role: 'user', memo: 't0', content: 'Start story.' }];
  const r0 = await processRequestTurn({
    scopeKey: 's_v0310_dynamic_tail',
    currRawMessages: makePrompt({ turns: turns0 }),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(layoutCalls, 1);
  assert.equal(r0.diag.frozenMemorySlots, 1);
  assert.ok(r0.diag.keptTailTokens <= 1200, `Baseline keptTailTokens should be <= 1200, got ${r0.diag.keptTailTokens}`);
  const sys0 = extractProxySystemInstruction(r0.messages);

  // Turn 1: Brand-new heavy 8k-scale card (`dynCard`) suddenly appears mid-Epoch!
  const turns1 = [
    ...turns0,
    { role: 'assistant', memo: 't1a', content: 'Chapter 1 begins.' },
    { role: 'user', memo: 't1u', content: 'Continue chapter 1.' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_v0310_dynamic_tail',
    currRawMessages: makePrompt({
      turns: turns1,
      primaryExtra: '- [Archive #101] Turn 1 update.',
      dynCard: mkDynamic8kCard({ opening: 'Initial opening paragraph version A.', uniqueEvent: 'Storm hits harbor' }),
    }),
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(layoutCalls, 1, 'Dynamic freezing must require ZERO extra Call #1 layout calls');
  assert.equal(r1.diag.newlyDynamicFrozen, 1);
  assert.equal(r1.diag.dynamicFrozenSlots, 1);
  assert.ok(r1.diag.keptTailTokens <= 1200, `Turn 1 keptTailTokens must stay <= 1200, got ${r1.diag.keptTailTokens}`);
  assert.equal(extractProxySystemInstruction(r1.messages), sys0, 'Turn 1 systemInstruction must stay 100% identical');
  const kept0 = r0.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r0.messages.slice(0, -kept0), r1.messages).preserved, true);

  // Turn 2: `dynCard` opening paragraph is COMPLETELY rewritten by auxiliary LLM + new unique event!
  // Must match slot 101 via closing tag / Pass 2.5 scale matching (NOT re-freeze as a 2nd slot!).
  const turns2 = [
    ...turns1,
    { role: 'assistant', memo: 't2a', content: 'Chapter 2 unfolds.' },
    { role: 'user', memo: 't2u', content: 'Continue chapter 2.' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 's_v0310_dynamic_tail',
    currRawMessages: makePrompt({
      turns: turns2,
      primaryExtra: '- [Archive #101] Turn 1 update.\n- [Archive #102] Turn 2 update.',
      dynCard: mkDynamic8kCard({ opening: 'Completely different opening prose version B without shared words!', uniqueEvent: 'Beacon lit at dawn' }),
    }),
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.diag.newlyDynamicFrozen, undefined, 'Existing dynamic slot must match & diff, NOT re-freeze');
  assert.equal(r2.diag.dynamicFrozenSlots, 1);
  assert.ok(r2.diag.keptTailTokens <= 1200, `Turn 2 keptTailTokens must stay <= 1200, got ${r2.diag.keptTailTokens}`);
  assert.equal(extractProxySystemInstruction(r2.messages), sys0, 'Turn 2 systemInstruction must stay 100% identical');
  const kept1 = r1.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r1.messages.slice(0, -kept1), r2.messages).preserved, true);
  const deltaMsg2 = r2.messages.find((m) => m.content.includes('Beacon lit at dawn'));
  assert.ok(deltaMsg2, 'Incremental diff of dynamically frozen 8k slot must appear in Turn 2 delta');
  assert.equal(
    r2.nextScopeState.lastPostMessages.some((m) => m.content.includes('Extended world simulation context')),
    false,
    'Full 8k dynamic card must be stripped from keptPostMessages'
  );

  // Turn 3: A SECOND heavy card (`transientCard`, ~1k+ tok) appears at the very end (`negOffset: 1`)!
  const turns3 = [
    ...turns2,
    { role: 'assistant', memo: 't3a', content: 'Chapter 3 progresses.' },
    { role: 'user', memo: 't3u', content: 'Continue chapter 3.' },
  ];
  const r3 = await processRequestTurn({
    scopeKey: 's_v0310_dynamic_tail',
    currRawMessages: makePrompt({
      turns: turns3,
      primaryExtra: '- [Archive #101] Turn 1 update.\n- [Archive #102] Turn 2 update.',
      dynCard: mkDynamic8kCard({ opening: 'Completely different opening prose version B without shared words!', uniqueEvent: 'Beacon lit at dawn' }),
      transientCard: mkTransient2kCard('T3'),
    }),
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000,
  });
  assert.equal(r3.prefixPreserved, true);
  assert.equal(r3.diag.newlyDynamicFrozen, 1);
  assert.equal(r3.diag.dynamicFrozenSlots, 2);
  assert.ok(r3.diag.keptTailTokens <= 1200, `Turn 3 keptTailTokens must stay <= 1200, got ${r3.diag.keptTailTokens}`);
  assert.equal(extractProxySystemInstruction(r3.messages), sys0, 'Turn 3 systemInstruction must stay 100% identical');
  const kept2 = r2.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r2.messages.slice(0, -kept2), r3.messages).preserved, true);

  // Turn 4: Transient card (`neg: 102`) disappears completely -> baseline tailPlan stays 100% valid!
  const turns4 = [
    ...turns3,
    { role: 'assistant', memo: 't4a', content: 'Chapter 4.' },
    { role: 'user', memo: 't4u', content: 'Continue chapter 4.' },
  ];
  const r4 = await processRequestTurn({
    scopeKey: 's_v0310_dynamic_tail',
    currRawMessages: makePrompt({
      turns: turns4,
      primaryExtra: '- [Archive #101] Turn 1 update.\n- [Archive #102] Turn 2 update.',
      dynCard: mkDynamic8kCard({ opening: 'Completely different opening prose version B without shared words!', uniqueEvent: 'Beacon lit at dawn' }),
      transientCard: null,
    }),
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 5000,
  });
  assert.equal(r4.prefixPreserved, true);
  assert.ok(r4.diag.keptTailTokens <= 1200);
  assert.equal(extractProxySystemInstruction(r4.messages), sys0, 'Turn 4 systemInstruction must stay 100% identical');
  const kept3 = r3.nextScopeState.lastPostMessages.length;
  assert.equal(findCommonPrefix(r3.messages.slice(0, -kept3), r4.messages).preserved, true);

  // Turn 5: Idle TTL triggers `auto_rebase` -> carried tailPlan promotes BOTH PrimaryMem AND Dynamic8kCard
  // straight into `#1 system` (dynamicAppend === false) on Epoch 2 Turn 0 with ZERO extra Call #1!
  const turns5 = [
    ...turns4,
    { role: 'assistant', memo: 't5a', content: 'Chapter 5.' },
    { role: 'user', memo: 't5u', content: 'Continue chapter 5.' },
  ];
  const r5 = await processRequestTurn({
    scopeKey: 's_v0310_dynamic_tail',
    currRawMessages: makePrompt({
      turns: turns5,
      primaryExtra: '- [Archive #101] Turn 1 update.\n- [Archive #102] Turn 2 update.',
      dynCard: mkDynamic8kCard({ opening: 'Completely different opening prose version B without shared words!', uniqueEvent: 'Beacon lit at dawn' }),
      transientCard: null,
    }),
    prevScopeState: r4.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: mockDiff,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 5000 + (DEFAULT_SETTINGS.implicitTtlSeconds + 60) * 1000,
  });
  assert.equal(r5.outcome, 'auto_rebase');
  assert.equal(r5.reason, 'implicit_ttl_expired');
  assert.equal(layoutCalls, 1, 'Carried tailPlan must promote both cards on rebase with ZERO extra Call #1');
  assert.equal(r5.diag.frozenMemorySlots, 2);
  assert.equal(
    r5.nextScopeState.frozenTailSlots.every((s) => s.dynamicAppend === false),
    true,
    'All carried dynamic slots matched on rebase must become first-class baseline slots'
  );
  const sys5 = extractProxySystemInstruction(r5.messages);
  assert.ok(sys5.includes('Extended world simulation context'), 'Epoch 2 #1 system must include carried 8k card');
});

test('v0.3.10: fast_path dynamically append-freezes a newly appeared heavy card in postMessages with 0 Jev calls', async () => {
  const chatIds = new Set(['f0', 'f1a', 'f1u']);
  const heavyCard = `<SuddenLore>\n${Array.from(
    { length: 75 },
    (_, i) => `- [Sudden Entry ${i}] Fresh worldbook details ${i} injected into postMessages mid-session.`
  ).join('\n')}\n</SuddenLore>`;

  const raw0 = [
    { role: 'system', content: 'Static system rules. '.repeat(80) },
    { role: 'user', memo: 'f0', content: 'Hello.' },
    { role: 'user', content: 'Tiny post directive' },
  ];
  const dummyLayout = async () => ({ ok: true, decisions: [] });
  const r0 = await processRequestTurn({
    scopeKey: 's_v0310_fast_dynamic',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('Should not call Jev on fast_path');
    },
    evaluateTailLayoutFn: dummyLayout,
    nowMs: 1000,
  });

  const raw1 = [
    { role: 'system', content: 'Static system rules. '.repeat(80) },
    { role: 'user', memo: 'f0', content: 'Hello.' },
    { role: 'assistant', memo: 'f1a', content: 'Hi there.' },
    { role: 'user', memo: 'f1u', content: 'Next turn.' },
    { role: 'system', content: heavyCard },
    { role: 'user', content: 'Tiny post directive' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 's_v0310_fast_dynamic',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('Should not call Jev on fast_path dynamic freeze');
    },
    evaluateTailLayoutFn: dummyLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'fast_path');
  assert.equal(r1.reason, 'dynamic_tail_frozen');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(r1.diag.jevCallsUsed, 0);
  assert.equal(r1.diag.newlyDynamicFrozen, 1);
  assert.ok(r1.diag.keptTailTokens <= 100, `Expected tiny kept tail after dynamic freeze, got ${r1.diag.keptTailTokens}`);
  assert.equal(r1.messages.slice(1).some((m) => m.role === 'system'), false, 'Dynamic frozen card must be sealed as role:user');
});

test('v0.6.5-B4: Call #3 uses selected memory savings and projected ledger usage', async () => {
  const { estimateTokens } = await import('../src/config.js');
  const chat = ['u1', 'a1', 'u2', 'a2', 'u3'].map((memo, i) => ({
    role: i % 2 ? 'assistant' : 'user', memo, content: memo,
  }));
  async function run(padding, changed, opts = {}) {
    const { count = 2, maxDeltaTokens = 16000, turns = 2, post = [] } = opts;
    const calls = [];
    let result;
    let savings;
    for (let v = 1; v <= turns; v++) {
      const line = String(v).padEnd(changed, 'x');
      const sections = Array.from({ length: count }, (_, i) =>
        `<Area${i}>\n${'p'.repeat(padding)}\n${line}\n</Area${i}>`
      );
      // Each section has the same size and the changed line is its minimal candidate.
      savings = Math.min(count, 8) * (estimateTokens(sections[0]) - estimateTokens(line));
      result = await processRequestTurn({
        scopeKey: 'b4',
        currRawMessages: [
          { role: 'system', content: LONG_STATIC_SYSTEM.repeat(20) + sections.join('\n\n') },
          ...chat.slice(0, 2 * v - 1), ...post,
        ],
        prevScopeState: result?.nextScopeState,
        chatMessageIds: new Set(chat.map((m) => m.memo)),
        settings: { ...DEFAULT_SETTINGS, maxDeltaTokens },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ sourceCategory: 'memory_summary', boundaryLevel: 'L2_section' }),
        evaluateTailRefinementFn: async ({ candidates }) => {
          calls.push([v, candidates.length]);
          return { ok: true, decisions: [] };
        },
      });
      if (v > 1) assert.equal(result.summary.relocatedCount, count);
    }
    return {
      delta: result.summary.deltaTokens, total: result.nextScopeState.ledger.totalDeltaTokens,
      savings, calls,
    };
  }

  const mid = await run(800, 700);
  assert.ok(mid.delta >= 950 && mid.delta <= 1100 && mid.savings >= 350);
  assert.deepEqual(mid.calls, []);

  const post = [{ role: 'system', content: 'x'.repeat(3420) }]; // 900 kept tokens
  assert.deepEqual((await run(800, 700, { post })).calls, [[2, 2]]);

  const low = await run(133, 380, { count: 9 });
  assert.ok(low.delta >= 1200);
  assert.equal(low.savings, 320); // Counting the ninth candidate would give 360.
  assert.deepEqual(low.calls, []);

  const enough = await run(648, 1400);
  assert.ok(enough.delta >= 1200);
  assert.equal(enough.savings, 350);
  assert.deepEqual(enough.calls, [[2, 2]]);
  assert.deepEqual((await run(150, 380, { count: 9 })).calls, [[2, 8]]);

  const near = await run(449, 1000, { maxDeltaTokens: 2504, turns: 3 });
  assert.ok(near.delta < 1200 && near.savings < 350);
  assert.equal(near.total, 1878);
  assert.equal(near.total, 2504 * 0.75);
  assert.deepEqual(near.calls, [[3, 2]]);

  const below = await run(449, 1000, { maxDeltaTokens: 2505, turns: 3 });
  assert.equal(below.total, 1878);
  assert.ok(below.total < 2505 * 0.75);
  assert.deepEqual(below.calls, []);
});

test('v0.7.0-H1: invalidating a dynamicAppend tailPlan triggers tail_plan_invalidated rebase instead of duplicating or leaking', async () => {
  const mkHeavyCard = (extra = '') =>
    `<DynMem>\n${Array.from(
      { length: 130 },
      (_, i) => `- [Dynamic Item ${i}] World simulation state chronicle record ${i} covering guild alliances and logistics.`
    ).join('\n')}${extra ? `\n${extra}` : ''}\n</DynMem>`;
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };
  const makeRaw = (turns, cardExtra = '', cardWithCacheControl = false) => [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    ...turns,
    {
      role: 'system',
      content: mkHeavyCard(cardExtra),
      ...(cardWithCacheControl ? { cache_control: { type: 'ephemeral' } } : {}),
    },
    { role: 'user', content: 'Tiny post directive' },
  ];

  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: 'keep_role',
      actionConfidence: 0.9,
      recencyProb: 0.3,
    })),
  });

  // Turn 0: light post (no tailPlan yet)
  const r0 = await processRequestTurn({
    scopeKey: 'v070-h1',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      { role: 'user', content: 'Tiny post directive' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.nextScopeState.tailPlan, null);

  // Turn 1: heavy card dynamically append-frozen (dynamicAppend: true, prevInsertedTailCount === 0)
  const r1 = await processRequestTurn({
    scopeKey: 'v070-h1',
    currRawMessages: makeRaw([
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'hi there' },
      { role: 'user', memo: 'u2', removable: true, content: 'continue' },
    ]),
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.ok(r1.nextScopeState.frozenTailSlots.length > 0);
  assert.equal(r1.nextScopeState.frozenTailSlots.every((s) => s.dynamicAppend), true);

  // Turn 2: newly added cache_control on that dynamically frozen slot invalidates tailPlan -> auto_rebase('tail_plan_invalidated')
  const r2 = await processRequestTurn({
    scopeKey: 'v070-h1',
    currRawMessages: makeRaw(
      [
        { role: 'user', memo: 'u1', removable: true, content: 'hello' },
        { role: 'assistant', memo: 'a1', removable: true, content: 'hi there' },
        { role: 'user', memo: 'u2', removable: true, content: 'continue' },
        { role: 'assistant', memo: 'a2', removable: true, content: 'next reply' },
        { role: 'user', memo: 'u3', removable: true, content: 'third turn' },
      ],
      '- [Dynamic Item 999] Updated',
      true
    ),
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'auto_rebase');
  assert.equal(r2.reason, 'tail_plan_invalidated');
});

test('v0.7.0-A3: simultaneous body edit + cache_control on Continue returns continue_passthrough_unchanged_state without mutating state', async () => {
  const mkHeavyCard = (tag) =>
    `<DynMem>\n${Array.from(
      { length: 130 },
      (_, i) => `- [Archive ${i}] Persistent world context entry ${i} (${tag}).`
    ).join('\n')}\n</DynMem>`;
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };
  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: 'keep_role',
      actionConfidence: 0.9,
      recencyProb: 0.3,
    })),
  });
  const baseRaw = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'first reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'next question' },
    { role: 'system', content: mkHeavyCard('v1') },
    { role: 'user', content: 'Tiny directive' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'v070-a3',
    currRawMessages: baseRaw,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.ok(r0.nextScopeState.tailPlan);
  assert.ok(r0.nextScopeState.frozenTailSlots.length > 0);

  // Continue with BOTH body edit AND cache_control on the frozen slot
  const contRaw = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'first reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'next question' },
    { role: 'system', content: mkHeavyCard('v2-edited'), cache_control: { type: 'ephemeral' } },
    { role: 'user', content: 'Tiny directive' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const rCont = await processRequestTurn({
    scopeKey: 'v070-a3',
    currRawMessages: contRaw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rCont.prefixPreserved, false);
  assert.deepEqual(rCont.messages, contRaw);
  assert.equal(rCont.nextScopeState, r0.nextScopeState);
});

test('v0.7.0-H2+A1: sliding trim ignores trimmed images, moved post detects newly added images (not text-only), and maxChangeRatio 0.95 still resets on added image', async () => {
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };
  const imgA = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }];
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const preChat = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
  ];

  // 1. Sliding window with multimodal image inside the trimmed chat turns does NOT trigger multimodal_changed
  const rSlide0 = await processRequestTurn({
    scopeKey: 'v070-h2-slide',
    currRawMessages: [
      ...preChat,
      { role: 'user', memo: 'u1', removable: true, content: 'turn 1 with img', multimodals: imgA },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
      { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const rSlide1 = await processRequestTurn({
    scopeKey: 'v070-h2-slide',
    currRawMessages: [
      ...preChat,
      { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' },
      { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
    ],
    prevScopeState: rSlide0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.notEqual(rSlide1.reason, 'multimodal_changed');
  assert.equal(rSlide1.prefixPreserved, true);

  // 2. Moved post: text-only edit does NOT trigger multimodal_changed, newly added image DOES
  const mkPost = (body, multimodals = null) => ({
    role: 'system',
    content: body,
    ...(multimodals ? { multimodals } : {}),
  });
  const rMove0 = await processRequestTurn({
    scopeKey: 'v070-h2-move',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      { role: 'user', memo: 'u1', removable: true, content: 'opening turn 0' },
      mkPost('[Memory Card] baseline text only content'),
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const rMoveText = await processRequestTurn({
    scopeKey: 'v070-h2-move',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      { role: 'user', memo: 'u1', removable: true, content: 'opening turn 0' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply turn 0' },
      { role: 'user', memo: 'u2', removable: true, content: 'turn 1' },
      mkPost('[Memory Card] edited text only content'),
    ],
    prevScopeState: rMove0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.notEqual(rMoveText.reason, 'multimodal_changed');

  const rMoveImg = await processRequestTurn({
    scopeKey: 'v070-h2-move',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      { role: 'user', memo: 'u1', removable: true, content: 'opening turn 0' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply turn 0' },
      { role: 'user', memo: 'u2', removable: true, content: 'turn 1' },
      mkPost('[Memory Card] baseline text only content', imgA),
    ],
    prevScopeState: rMove0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rMoveImg.outcome, 'auto_rebase');
  assert.equal(rMoveImg.reason, 'multimodal_changed');

  // 3. A1: even with maxChangeRatio: 0.95, adding an image to an existing text message resets with change_ratio_exceeded
  const highRatioSettings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    maxChangeRatio: 0.95,
  };
  const rA1_0 = await processRequestTurn({
    scopeKey: 'v070-a1',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM.repeat(5) },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: highRatioSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const rA1_1 = await processRequestTurn({
    scopeKey: 'v070-a1',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM.repeat(5) },
      { role: 'user', memo: 'u1', removable: true, content: 'hello', multimodals: imgA },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply' },
      { role: 'user', memo: 'u2', removable: true, content: 'next' },
    ],
    prevScopeState: rA1_0.nextScopeState,
    chatMessageIds: chatIds,
    settings: highRatioSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rA1_1.outcome, 'auto_rebase');
  assert.equal(rA1_1.reason, 'change_ratio_exceeded');
  assert.equal(rA1_1.diffSummary.multimodalPenaltyCount, 1);
});

test('v0.7.0-A2+M3: sendChatAsSystem + Depth-1 tail card validates without tail_plan_invalidated loop while cutting an earlier system turn fails', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const depthOneCard = {
    role: 'assistant',
    content: '<Memory Context>\nScene details and ongoing world notes.\n</Memory Context>',
  };
  const postSysCard = {
    role: 'system',
    content: '[Depth Note] Keep pacing tight and descriptive across every scene.',
  };
  const tailPlan = {
    version: 1,
    source: 'native_post',
    postCount: 3,
    slots: [
      {
        negOffset: 2,
        role: 'system',
        action: 'freeze_base_and_diff',
        estimatedTokens: 300,
        signature: {
          headText: '[Depth Note] Keep pacing tight and descriptive across every scene.',
          tailText: '[Depth Note] Keep pacing tight and descriptive across every scene.',
          chars: postSysCard.content.length,
        },
      },
    ],
  };
  const rawDepthOne = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
    { role: 'system', memo: 'u1', removable: true, content: 'user: hello' },
    { role: 'system', memo: 'a1', removable: true, content: 'assistant: reply' },
    depthOneCard,
    postSysCard,
    { role: 'system', memo: 'u2', removable: true, content: 'user: next prompt' },
  ];
  // fixedPostCount === 3 (depthOneCard + postSysCard + active u2): skipping chatEnd allows valid plan!
  assert.equal(
    validateTailPlan(tailPlan, rawDepthOne, 3, { chatMessageIds: chatIds }),
    true
  );

  // Cutting an earlier real systemized chat turn (a1 at index 3 when postCount=4) is still rejected!
  assert.equal(
    validateTailPlan({ ...tailPlan, postCount: 4 }, rawDepthOne, 4, { chatMessageIds: chatIds }),
    false
  );
});

test('v0.7.0-M2: lorebook_pool_limit exits early before Call #1/#2/#3 (with and without post) and still optimizes the reset epoch', async () => {
  const loreA = 'ChronicleA detail record. '.repeat(60);
  const loreB = 'ChronicleB detail record. '.repeat(60);
  const entries = [
    { id: 'c1', comment: 'Chronicle A', content: loreA, alwaysActive: false },
    { id: 'c2', comment: 'Chronicle B', content: loreB, alwaysActive: false },
  ];
  const makePost = (withPost) =>
    withPost
      ? [
          {
            role: 'system',
            content: `<HeavyPost>\n${Array.from(
              { length: 130 },
              (_, i) => `- [Post Entry ${i}] Static heavy background context record ${i}.`
            ).join('\n')}\n</HeavyPost>`,
          },
          { role: 'user', content: 'tiny directive' },
        ]
      : [];

  for (const withPost of [false, true]) {
    const calls = [];
    const evalLayout = async ({ candidateSlots }) => {
      calls.push('layout');
      return {
        ok: true,
        callCount: 1,
        decisions: candidateSlots.map((s) => ({
          negOffset: s.negOffset,
          action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
          hoistRole: 'keep_role',
          actionConfidence: 0.9,
          recencyProb: 0.3,
        })),
      };
    };
    const evalJev = async ({ hunks }) => {
      calls.push('diff');
      return {
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
          sourceCategory: 'status_tracker',
          contradictionProb: 0.2,
          priorityScore: 1,
        })),
      };
    };
    const evalRefine = async () => {
      calls.push('refine');
      return { ok: true, callCount: 1, decisions: [] };
    };
    const settings = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: true,
      lorebookPoolMinTokens: 100,
      maxLorebookPoolTokens: 20000,
      maxLorebookPoolEntries: 1,
    };
    const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
    const sliceChat = (n) => {
      const chat = [{ role: 'user', memo: 'u1', removable: true, content: 'user 1' }];
      for (let i = 2; i <= n; i++) {
        chat.push(
          { role: 'assistant', memo: `a${i - 1}`, removable: true, content: `reply ${i - 1}` },
          { role: 'user', memo: `u${i}`, removable: true, content: `user ${i}` }
        );
      }
      return chat;
    };
    const turn = async (n, loreMsg, prevState, sysContent = LONG_STATIC_SYSTEM, includePost = false) =>
      processRequestTurn({
        scopeKey: `v070-m2-${withPost}`,
        currRawMessages: [
          { role: 'system', content: sysContent },
          { role: 'system', content: loreMsg },
          ...sliceChat(n),
          ...makePost(includePost),
        ],
        prevScopeState: prevState,
        chatMessageIds: chatIds,
        lorebookEntries: entries,
        settings,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: evalJev,
        evaluateTailLayoutFn: evalLayout,
        evaluateTailRefinementFn: evalRefine,
        nowMs: 1000 * n,
      });

    // Promote c1 on turn 2, observe c2 on turn 3, exceed pool limit on turn 4
    let r = await turn(1, loreA, null);
    r = await turn(2, loreA, r.nextScopeState);
    assert.equal(r.diag.lorebookPoolPromoted, 1);
    r = await turn(3, loreB, r.nextScopeState);
    calls.length = 0;

    // On turn 4 (with a prefix edit so Call #2 would otherwise run), M2 exits before Call #1/#2/#3;
    // when heavy post is present on the new epoch, reset('lorebook_pool_limit') still runs Call #1!
    r = await turn(4, loreB, r.nextScopeState, `${LONG_STATIC_SYSTEM}\nStatus: turn 4 edit`, withPost);
    assert.equal(r.outcome, 'auto_rebase');
    assert.equal(r.reason, 'lorebook_pool_limit');
    assert.equal(calls.includes('diff'), false, `withPost=${withPost}: Call #2 must not run before pool_limit reset`);
    assert.equal(calls.includes('refine'), false, `withPost=${withPost}: Call #3 must not run before pool_limit reset`);
    assert.deepEqual(calls, withPost ? ['layout'] : []);
  }
});

test('v0.7.0-H5: shifted prefix tail ledger keys use shifted-<offset> without mutating hunk.messageIndex', async () => {
  const mkMemory = (items) =>
    `[Memory]\n${items.map((x) => `- [Episode ${x}] Detailed archival note ${x} for the guild watch and northern road.`).join('\n')}`;
  const baseMemItems = Array.from({ length: 30 }, (_, i) => i + 1);
  const baseTailMem = Array.from(
    { length: 28 },
    (_, i) => `[Long Memory #${i}] Archival chronicle record ${i} with immutable background context for character motivation, district alliances, and plot history across the northern border.`
  );
  const makeRaw = (pastTurns, memItems, tailMem) => [
    { role: 'system', content: '<policy>Platform Rules</policy>\n' + LONG_STATIC_SYSTEM.repeat(4) },
    { role: 'system', content: 'Worldbook lore block\n' + 'Lore. '.repeat(80) },
    ...pastTurns,
    { role: 'system', content: '[Depth Card A] Static rule A '.repeat(5) },
    { role: 'system', content: '[Depth Card B] Static rule B '.repeat(5) },
    { role: 'user', content: '[Depth Card C] Anchor note' },
    { role: 'user', removable: true, content: mkMemory(memItems) },
    { role: 'user', content: 'Post card 1 (138 tok). '.repeat(14) },
    { role: 'system', content: '<JevNameLine>Names</JevNameLine>' },
    { role: 'system', content: `<RollingTail>\n${tailMem.join('\n\n')}\n</RollingTail>` },
    { role: 'user', content: 'Tiny post directive' },
  ];
  const seenHunks = [];
  const evalLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: s.estimatedTokens >= 800 ? 'system' : 'keep_role',
      actionConfidence: 0.9,
      recencyProb: 0.3,
    })),
  });
  const evalJev = async ({ hunks }) => {
    seenHunks.push(...hunks.map((h) => ({ ...h })));
    return {
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.92,
        boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
        sourceCategory: 'memory_summary',
        contradictionProb: 0.25,
        priorityScore: 1,
      })),
    };
  };
  const r0 = await processRequestTurn({
    scopeKey: 'v070-h5',
    currRawMessages: makeRaw(
      [
        { role: 'system', content: 'user: turn 0' },
        { role: 'system', content: 'assistant: reply 0' },
      ],
      baseMemItems,
      baseTailMem
    ),
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: evalJev,
    evaluateTailLayoutFn: evalLayout,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v070-h5',
    currRawMessages: makeRaw(
      [
        { role: 'system', content: 'user: turn 0' },
        { role: 'system', content: 'assistant: reply 0' },
        { role: 'system', content: 'assistant: BRAND_NEW_REPLY_TURN_1' },
        { role: 'user', content: 'BRAND_NEW_USER_TURN_1' },
      ],
      [...baseMemItems, 31],
      [...baseTailMem, '[Long Memory #99] Brand new archival entry from turn 1.']
    ),
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: evalJev,
    evaluateTailLayoutFn: evalLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  const shiftedHunk = seenHunks.find((h) => h.shiftedPrefixTailOffset > 0);
  assert.ok(shiftedHunk, 'expected a shiftedPrefixTailOffset hunk');
  // In raw1, [Memory] keeps numeric messageIndex while its ledger key uses shifted-<offset>.
  assert.equal(typeof shiftedHunk.messageIndex, 'number');
  const ledgerKeys = (r1.nextScopeState.ledger.turns || []).flatMap((t) =>
    (t.items || []).map((it) => it.key)
  );
  const shiftedKey = ledgerKeys.find((k) => k.includes(`:shifted-${shiftedHunk.shiftedPrefixTailOffset}:`));
  assert.ok(shiftedKey, `expected ledger key with shifted-${shiftedHunk.shiftedPrefixTailOffset}, got ${JSON.stringify(ledgerKeys)}`);
});

test('v0.7.0-A3-residual: unchanged frozen card followed by trailing CONTINUE_SENTINEL passes through without duplicating, calling Jev, or mutating state', async () => {
  const mkHeavyCard = () =>
    `<DynMem>\n${Array.from(
      { length: 130 },
      (_, i) => `- [Archive ${i}] Persistent world context entry ${i} for continue sentinel check.`
    ).join('\n')}\n</DynMem>`;
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };
  let jevCalls = 0;
  const mockLayout = async ({ candidateSlots }) => {
    jevCalls += 1;
    return {
      ok: true,
      callCount: 1,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: 'keep_role',
        actionConfidence: 0.9,
        recencyProb: 0.3,
      })),
    };
  };
  const mockJev = async ({ hunks }) => {
    jevCalls += 1;
    return makeMockJev()({ hunks });
  };
  const baseRaw = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'user', memo: 'u1', removable: true, content: 'hello' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'first reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'next question' },
    { role: 'system', content: mkHeavyCard() },
    { role: 'user', content: 'Tiny directive' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'v070-a3-unchanged',
    currRawMessages: baseRaw,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: mockJev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.ok(r0.nextScopeState.frozenTailSlots.length > 0);
  jevCalls = 0;

  const contRaw = [...baseRaw, { role: 'user', content: CONTINUE_SENTINEL }];
  const rCont = await processRequestTurn({
    scopeKey: 'v070-a3-unchanged',
    currRawMessages: contRaw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: mockJev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rCont.prefixPreserved, false);
  assert.equal(jevCalls, 0);
  assert.equal(rCont.nextScopeState, r0.nextScopeState);
  assert.equal(
    rCont.messages.filter((m) => String(m.content || '').includes('<DynMem>')).length,
    1
  );
  assert.deepEqual(rCont.messages, contRaw);
});

test('v0.7.0-H1-residual: identical dynamic card changing role system -> user invalidates tailPlan while genuine disappearance stays valid', async () => {
  const mkHeavyCard = () =>
    `<DynMem>\n${Array.from(
      { length: 130 },
      (_, i) => `- [Dynamic Item ${i}] World simulation state chronicle record ${i} covering guild alliances and logistics.`
    ).join('\n')}\n</DynMem>`;
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };
  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: 'keep_role',
      actionConfidence: 0.9,
      recencyProb: 0.3,
    })),
  });
  const baseCard = { role: 'system', content: mkHeavyCard() };
  const makeTurns = (list) => list;

  // Turn 0: light post
  const r0 = await processRequestTurn({
    scopeKey: 'v070-h1-role',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      { role: 'user', content: 'Tiny post directive' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });

  // Turn 1: heavy dynamicAppend card frozen as role: 'system'
  const r1 = await processRequestTurn({
    scopeKey: 'v070-h1-role',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      ...makeTurns([
        { role: 'user', memo: 'u1', removable: true, content: 'hello' },
        { role: 'assistant', memo: 'a1', removable: true, content: 'hi there' },
        { role: 'user', memo: 'u2', removable: true, content: 'continue' },
      ]),
      baseCard,
      { role: 'user', content: 'Tiny post directive' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.nextScopeState.frozenTailSlots.length, 1);
  assert.equal(r1.nextScopeState.frozenTailSlots[0].dynamicAppend, true);

  // Genuine disappearance (card absent): tailPlan stays valid!
  assert.equal(
    validateTailPlan(
      r1.nextScopeState.tailPlan,
      [
        { role: 'system', content: LONG_STATIC_SYSTEM },
        { role: 'user', memo: 'u1', removable: true, content: 'hello' },
        { role: 'assistant', memo: 'a1', removable: true, content: 'hi there' },
        { role: 'user', memo: 'u2', removable: true, content: 'continue' },
        { role: 'user', content: 'Tiny post directive' },
      ],
      1,
      { chatMessageIds: chatIds, activeNeg: 2 }
    ),
    true
  );

  // Role change system -> user with identical content: must invalidate and rebase (no duplicate/double-freeze)!
  const r2 = await processRequestTurn({
    scopeKey: 'v070-h1-role',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM },
      { role: 'user', memo: 'u1', removable: true, content: 'hello' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'hi there' },
      { role: 'user', memo: 'u2', removable: true, content: 'continue' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'next reply' },
      { role: 'user', memo: 'u3', removable: true, content: 'third turn' },
      { role: 'user', content: baseCard.content },
      { role: 'user', content: 'Tiny post directive' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'auto_rebase');
  assert.equal(r2.reason, 'tail_plan_invalidated');
  assert.equal(
    r2.messages.filter((m) => String(m.content || '').includes('<DynMem>')).length,
    1
  );
  assert.equal(r2.nextScopeState.frozenTailSlots.length, 1);
  assert.equal(r2.nextScopeState.frozenTailSlots[0].role, 'user');
});

test('v0.7.0-H2-residual: shrinking sliding window (drop 4, append 2) preserves unchanged post image without false multimodal rebase', async () => {
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };
  const imgA = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,SHRINK' } }];
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const preChat = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
  ];
  const postImg = { role: 'system', content: '[Visual Anchor]', multimodals: imgA };

  const r0 = await processRequestTurn({
    scopeKey: 'v070-h2-shrink',
    currRawMessages: [
      ...preChat,
      { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
      { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' },
      { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
      { role: 'assistant', memo: 'a3', removable: true, content: 'reply 3' },
      { role: 'user', memo: 'u4', removable: true, content: 'turn 4' },
      postImg,
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });

  // Drop 4 (u1, a1, u2, a2) and append 2 (a4, u5) => growth = -2, unchanged postImg moved 9 -> 7
  const r1 = await processRequestTurn({
    scopeKey: 'v070-h2-shrink',
    currRawMessages: [
      ...preChat,
      { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
      { role: 'assistant', memo: 'a3', removable: true, content: 'reply 3' },
      { role: 'user', memo: 'u4', removable: true, content: 'turn 4' },
      { role: 'assistant', memo: 'a4', removable: true, content: 'reply 4' },
      { role: 'user', memo: 'u5', removable: true, content: 'turn 5' },
      postImg,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.notEqual(r1.reason, 'multimodal_changed');
  assert.equal(r1.prefixPreserved, true);
});

test('v0.7.1: removed card label remaps to emitted role/position and Call #3 receives remapped positionLabel', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(20) };
  const bigCard = (ch) => ({
    role: 'system',
    content: `<notes>\n${ch.repeat(5200)}\n</notes>`,
  });
  const rulesCard = {
    role: 'system',
    content: '<rules>\nTemporary mid-chat rule alpha that will be removed.\n</rules>',
  };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  let capturedCandidates = [];
  const settings = {
    ...DEFAULT_SETTINGS,
    adaptiveTailRefinement: true,
    maxDeltaTokens: 5000,
    maxChangeRatio: 0.9,
  };
  const evaluateJevFn = makeMockJev({
    sourceCategory: 'other_dynamic',
    boundaryLevel: 'L2_section',
  });
  const evaluateTailRefinementFn = async ({ candidates }) => {
    capturedCandidates = candidates;
    return { ok: true, decisions: [], callCount: 1 };
  };

  // Turn 0: baseline prefix [sysBase, bigCard(v1), u1, a1, u2]
  const r0 = await processRequestTurn({
    scopeKey: 'v071-removed-remap',
    currRawMessages: [
      sysBase,
      bigCard('a'),
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'reply 1' },
      { role: 'user', memo: 'u2', content: 'turn 2' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    evaluateTailRefinementFn,
    nowMs: 1000,
  });

  // Turn 1: modify bigCard -> inserts synthetic DELTA message into frozenSentPrefix
  const r1 = await processRequestTurn({
    scopeKey: 'v071-removed-remap',
    currRawMessages: [
      sysBase,
      bigCard('b'),
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'reply 1' },
      { role: 'user', memo: 'u2', content: 'turn 2' },
      { role: 'assistant', memo: 'a2', content: 'reply 2' },
      { role: 'user', memo: 'u3', content: 'turn 3' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    evaluateTailRefinementFn,
    nowMs: 2000,
  });

  // Turn 2: append a3, rulesCard (raw idx 8, System #9), u4 AFTER the synthetic DELTA
  const r2 = await processRequestTurn({
    scopeKey: 'v071-removed-remap',
    currRawMessages: [
      sysBase,
      bigCard('b'),
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'reply 1' },
      { role: 'user', memo: 'u2', content: 'turn 2' },
      { role: 'assistant', memo: 'a2', content: 'reply 2' },
      { role: 'user', memo: 'u3', content: 'turn 3' },
      { role: 'assistant', memo: 'a3', content: 'reply 3' },
      rulesCard,
      { role: 'user', memo: 'u4', content: 'turn 4' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    evaluateTailRefinementFn,
    nowMs: 3000,
  });
  const emittedIdx = r2.nextScopeState.frozenSentPrefix.findIndex(
    (m) => m.content === rulesCard.content
  );
  assert.ok(emittedIdx >= 0);
  assert.equal(r2.nextScopeState.frozenSentPrefix[emittedIdx].role, 'user');
  assert.equal(emittedIdx, 9, 'synthetic delta shifts raw idx 8 (System #9) to emitted idx 9 (User #10)');

  // Turn 3: remove rulesCard and modify bigCard heavily so Call #3 runs
  const r3 = await processRequestTurn({
    scopeKey: 'v071-removed-remap',
    currRawMessages: [
      sysBase,
      bigCard('c'),
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'reply 1' },
      { role: 'user', memo: 'u2', content: 'turn 2' },
      { role: 'assistant', memo: 'a2', content: 'reply 2' },
      { role: 'user', memo: 'u3', content: 'turn 3' },
      { role: 'assistant', memo: 'a3', content: 'reply 3' },
      { role: 'user', memo: 'u4', content: 'turn 4' },
      { role: 'assistant', memo: 'a4', content: 'reply 4' },
      { role: 'user', memo: 'u5', content: 'turn 5' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    evaluateTailRefinementFn,
    nowMs: 4000,
  });

  const expectedPos = `User #${emittedIdx + 1}`;
  const deltas = r3.messages.filter((m) => m.name === DELTA_MSG_NAME);
  const deltaText = deltas.at(-1).content;
  assert.match(deltaText, new RegExp(`제거/비활성화됨: .*\\\`<rules>\\\` · ${expectedPos}\\)`));
  assert.match(deltaText, new RegExp(`origin="[^"]*&lt;rules&gt; / ${expectedPos}"`));
  assert.match(deltaText, new RegExp(`### \\[.*\\\`<rules>\\\` · ${expectedPos}\\]`));
  assert.doesNotMatch(deltaText, /System #9/);
  const removedCand = capturedCandidates.find((c) => c.selectedText.includes('제거/비활성화됨'));
  assert.ok(removedCand, 'expected Call #3 refinement to inspect the removed card entry');
  assert.equal(removedCand.positionLabel, expectedPos);
});

test('v0.7.1: simultaneous preceding card removal and inner-line removal keep separate prevMessageIndex attribution', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) };
  const removedCard = {
    role: 'system',
    content: '<tempcard>\nTemporary preceding card removed this turn.\n</tempcard>',
  };
  const sharedHeader = 'Keep alpha line unchanged for strong alignment across turns.\nKeep beta line unchanged for strong alignment across turns.';
  const sharedFooter = 'Keep gamma line unchanged for strong alignment across turns.\nKeep delta line unchanged for strong alignment across turns.';
  const noteBefore = {
    role: 'user',
    content: `${sharedHeader}\nRemove only this specific inner status line.\n${sharedFooter}`,
  };
  const noteAfter = {
    role: 'user',
    content: `${sharedHeader}\n${sharedFooter}`,
  };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const settings = { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 };
  const evaluateJevFn = makeMockJev({
    sourceCategory: 'status_tracker',
    boundaryLevel: 'L2_section',
  });

  const r0 = await processRequestTurn({
    scopeKey: 'v071-prev-msg-idx',
    currRawMessages: [
      sysBase,
      removedCard,
      noteBefore,
      { role: 'user', memo: 'u1', content: 'start' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 1000,
  });

  const removedPos = r0.nextScopeState.frozenPreChat.findIndex((m) => m.content === removedCard.content);
  const notePos = r0.nextScopeState.frozenPreChat.findIndex((m) => m.content === noteBefore.content);
  assert.equal(removedPos, 1);
  assert.equal(notePos, 2);

  const r1 = await processRequestTurn({
    scopeKey: 'v071-prev-msg-idx',
    currRawMessages: [
      sysBase,
      noteAfter,
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 2000,
  });

  const deltaText = r1.messages.find((m) => m.name === DELTA_MSG_NAME).content;
  assert.match(deltaText, /제거\/비활성화됨: .*`<tempcard>` · System #2\)/);
  assert.match(deltaText, /제거\/비활성화됨: .*"Remove only this specific inner status line\." · User #3\)/);
  assert.doesNotMatch(deltaText, /"Remove only this specific inner status line\." · (?:User|System) #2/);
});

test('v0.7.1: duplicate removed cards without memo omit #N and keep cue or removedTag without Call #3 resurrecting raw #N', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(20) };
  const bigCard = (ch) => ({
    role: 'system',
    content: `<notes>\n${ch.repeat(5200)}\n</notes>`,
  });
  const dupPlain = {
    role: 'system',
    content: '`Old`   status alpha card without memo\nSecond line of duplicate card.',
  };
  const dupTagged = {
    role: 'system',
    content: '<rules>\nDuplicate tagged rule card without memo.\n</rules>',
  };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  let capturedCandidates = [];
  const settings = {
    ...DEFAULT_SETTINGS,
    adaptiveTailRefinement: true,
    maxDeltaTokens: 5000,
    maxChangeRatio: 0.9,
  };
  const evaluateJevFn = makeMockJev({
    sourceCategory: 'other_dynamic',
    boundaryLevel: 'L2_section',
  });
  const evaluateTailRefinementFn = async ({ candidates }) => {
    capturedCandidates = candidates;
    return { ok: true, decisions: [], callCount: 1 };
  };

  const r0 = await processRequestTurn({
    scopeKey: 'v071-dup-removed',
    currRawMessages: [
      sysBase,
      bigCard('a'),
      dupPlain,
      { ...dupPlain },
      dupTagged,
      { ...dupTagged },
      { role: 'user', memo: 'u1', content: 'start' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    evaluateTailRefinementFn,
    nowMs: 1000,
  });

  const r1 = await processRequestTurn({
    scopeKey: 'v071-dup-removed',
    currRawMessages: [
      sysBase,
      bigCard('b'),
      dupPlain,
      dupTagged,
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    evaluateTailRefinementFn,
    nowMs: 2000,
  });

  const deltaText = r1.messages.find((m) => m.name === DELTA_MSG_NAME).content;
  assert.match(deltaText, /제거\/비활성화됨: .*"'Old' status alpha card without memo"\)/);
  assert.match(deltaText, /origin="&quot;'Old' status alpha card without memo&quot;"/);
  assert.match(deltaText, /제거\/비활성화됨: .*`<rules>`\)/);
  assert.doesNotMatch(deltaText, /System #[3456]/);

  const plainCand = capturedCandidates.find((c) => c.selectedText.includes("'Old' status alpha card without memo"));
  const tagCand = capturedCandidates.find((c) => c.selectedText.includes('`<rules>`'));
  assert.ok(plainCand);
  assert.ok(tagCand);
  assert.equal(plainCand.positionLabel, null);
  assert.equal(tagCand.positionLabel, null);
});

test('v0.7.1: removedTag does not pollute enclosingTag, stableKeySeed, computeSlotKey, or buildBlockKey', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) };
  const rulesText = '<rules>\nKeep stable key hash unchanged.\n</rules>';
  const rulesCard = { role: 'system', content: rulesText };
  const chatIds = new Set(['u1', 'a1', 'u2']);

  const diff = extractPrefixDiff(
    [sysBase, rulesCard, { role: 'user', memo: 'u1', content: 'start' }],
    [sysBase, { role: 'user', memo: 'u1', content: 'start' }],
    { chatMessageIds: chatIds }
  );
  const removed = diff.hunks.find((h) => h.changeKind === 'removed');
  assert.ok(removed);
  assert.equal(removed.hints.enclosingTag, null);
  assert.equal(removed.hints.enclosingHeading, null);
  assert.equal(removed.hints.removedTag, 'rules');
  const expectedSeed = `system:1:${hashText(rulesText.slice(0, 64))}`;
  assert.equal(removed.hints.stableKeySeed, expectedSeed);
  assert.equal(computeSlotKey(removed), 'system:1:removed');

  const evaluateJevFn = makeMockJev({
    sourceCategory: 'other_dynamic',
    boundaryLevel: 'L2_section',
  });
  const r0 = await processRequestTurn({
    scopeKey: 'v071-key-stability',
    currRawMessages: [sysBase, rulesCard, { role: 'user', memo: 'u1', content: 'start' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v071-key-stability',
    currRawMessages: [
      sysBase,
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 2000,
  });
  const item = r1.nextScopeState.ledger.turns[0].items[0];
  assert.equal(item.key, `other_dynamic:system:1:${expectedSeed}`);
});

test('debugLogging: budget-off dynamic lorebook turn does not falsely emit excessTok from clean vs messages', async () => {
  const loreA = 'ChronicleAlpha dynamic lorebook record. '.repeat(60);
  const entries = [{ id: 'lb1', comment: 'Chronicle Alpha', content: loreA, alwaysActive: false }];
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: true,
    debugLogging: true,
    lorebookPoolMinTokens: 10000,
  };
  const raw0 = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'system', content: loreA },
    { role: 'user', memo: 'u1', content: 'start' },
  ];
  const raw1 = [
    { role: 'system', content: LONG_STATIC_SYSTEM },
    { role: 'system', content: loreA },
    { role: 'user', memo: 'u1', content: 'start' },
    { role: 'assistant', memo: 'a1', content: 'reply' },
    { role: 'user', memo: 'u2', content: 'next' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'diag-lore-excess',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: chatIds,
    lorebookEntries: entries,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'diag-lore-excess',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: entries,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  const clean1 = [raw1[0], ...raw1.slice(2)];
  assert.equal(r1.diag.historyCutoffActive, undefined);
  assert.ok(r1.diag.activeTok > 0);
  // excessTok must be computed from raw (view.original), never stripped clean.
  assert.equal(r1.diag.excessTok, historyTokens(r1.messages) - historyTokens(raw1));
  assert.ok(r1.diag.excessTok < historyTokens(r1.messages) - historyTokens(clean1));
  assert.ok(r1.diag.excessTok < r1.diag.activeTok);
});

test('debugLogging: depth-1 mutated large inline non_chat card emits movingCardMiss and excessTok > 0 only when enabled', async () => {
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'first turn' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'assistant reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'second turn' };
  const oldCard = { role: 'system', content: 'HEAD-OLD-'.repeat(20) + 'A'.repeat(2600) };
  const newCard = { role: 'system', content: 'HEAD-NEW-'.repeat(20) + 'B'.repeat(2600) };

  for (const debugLogging of [true, false]) {
    const settings = {
      ...DEFAULT_SETTINGS,
      debugLogging,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      maxChangeRatio: 0.9,
      maxDeltaTokens: 16000,
    };
    const r0 = await processRequestTurn({
      scopeKey: `diag-depth1-miss-${debugLogging}`,
      currRawMessages: [
        { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) },
        a0,
        oldCard,
        u1,
      ],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `diag-depth1-miss-${debugLogging}`,
      currRawMessages: [
        { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) },
        a0,
        u1,
        a1,
        newCard,
        u2,
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
      nowMs: 2000,
    });

    if (debugLogging) {
      assert.equal(r1.outcome, 'relocated');
      assert.equal(r1.diag.movingCardMiss.prevLarge, 1);
      assert.equal(r1.diag.movingCardMiss.currLarge, 1);
      assert.equal(r1.diag.movingCardMiss.headMismatch, 1);
      assert.equal(r1.diag.movingCardMiss.maxLcpPct, 0);
      assert.ok(r1.diag.movingCardMiss.currLargeTok > 0);
      assert.ok(r1.diag.excessTok > 0);
    } else {
      assert.equal(r1.diag.movingCardMiss, undefined);
      assert.equal(r1.diag.excessTok, undefined);
    }
  }
});

test('v0.7.3-P1: recordJevStage exposes zero-PII batchHunks, batchQuestions, and errorCode on HTTP 400 failure', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(10) };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const r0 = await processRequestTurn({
    scopeKey: 'v073-p1-diag',
    currRawMessages: [
      sysBase,
      { role: 'system', content: 'Rule A v1' },
      { role: 'user', memo: 'u1', content: 'start' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v073-p1-diag',
    currRawMessages: [
      sysBase,
      { role: 'system', content: 'Rule A v2 modified' },
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'assistant', memo: 'a1', content: 'reply' },
      { role: 'user', memo: 'u2', content: 'next' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async () => ({
      ok: false,
      reason: 'http_error',
      httpStatus: 400,
      batchBytes: 15369,
      batchHunks: 16,
      batchQuestions: 64,
      errorCode: 'too_many_questions',
      error: 'Too many questions',
      latencyMs: 320,
      callCount: 3,
      usage: { inputTokens: 7019, outputTokens: 0, costUsd: 0.000147 },
    }),
    nowMs: 2000,
  });

  assert.equal(r1.outcome, 'fail_open');
  assert.equal(r1.jevResult.stages[0].httpStatus, 400);
  assert.equal(r1.jevResult.stages[0].batchBytes, 15369);
  assert.equal(r1.jevResult.stages[0].batchHunks, 16);
  assert.equal(r1.jevResult.stages[0].batchQuestions, 64);
  assert.equal(r1.jevResult.stages[0].errorCode, 'too_many_questions');
});

test('v0.7.3-P2: edited anonymous opening stays in assistant role during sliding window without dropping or becoming delta', async () => {
  const pre = Array.from({ length: 9 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Static system rule text. '.repeat(25),
  }));
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const post = [{ role: 'user', content: 'Final output directive' }];
  const openingA = { role: 'assistant', removable: true, content: 'Opening greeting version A. '.repeat(12) };
  const openingB = { role: 'assistant', removable: true, content: 'Opening greeting version B edited. '.repeat(12) };
  const baseMsgs = [
    ...pre,
    openingA,
    { role: 'user', content: 'Mid inline context card alpha' },
    { role: 'user', memo: 'u1', content: 'First player turn' },
    ...post,
  ];
  const turn2Msgs = [
    ...pre,
    openingB,
    { role: 'user', memo: 'u1', content: 'First player turn' },
    { role: 'assistant', memo: 'a1', content: 'Assistant response one' },
    { role: 'user', content: 'Mid inline context card alpha' },
    { role: 'user', memo: 'u2', content: 'Second player turn' },
    ...post,
  ];

  // Case 1: edited anonymous opening stays assistant right after preChat (even if JEV would ignore_keep_frozen)
  const r0 = await processRequestTurn({
    scopeKey: 'v073-p2-edited',
    currRawMessages: baseMsgs,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v073-p2-edited',
    currRawMessages: turn2Msgs,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(r1.prefixPreserved, true);
  assert.deepEqual(
    r1.messages.filter((m) => m.content === openingB.content).map((m) => m.role),
    ['assistant']
  );
  assert.equal(r1.messages.filter((m) => m.content === openingA.content).length, 0);
  assert.equal(r1.messages.slice(0, 9).every((m, i) => m.content === pre[i].content), true);
  assert.equal(r1.messages[9].content, openingB.content);
  assert.equal(r1.messages[9].role, 'assistant');
  assert.equal(r1.diag.hunkCount || 0, 0);

  // Case 2: normal sliding where anonymous opening genuinely disappears omits opening cleanly
  const rGone = await processRequestTurn({
    scopeKey: 'v073-p2-edited',
    currRawMessages: [
      ...pre,
      { role: 'user', memo: 'u1', content: 'First player turn' },
      { role: 'assistant', memo: 'a1', content: 'Assistant response one' },
      { role: 'user', memo: 'u2', content: 'Second player turn' },
      ...post,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'relocate_to_tail' }),
    nowMs: 2000,
  });
  assert.equal(rGone.prefixPreserved, true);
  assert.equal(rGone.messages.filter((m) => m.content === openingA.content).length, 0);
  assert.equal(rGone.messages.filter((m) => m.content === openingB.content).length, 0);

  // Case 3: regular system directive inserted before surviving u1 when anon A is trimmed stays in preChat diff
  const injectedSys = { role: 'system', content: 'New global directive inserted before chat' };
  let capturedHunks = [];
  const rSys = await processRequestTurn({
    scopeKey: 'v073-p2-edited',
    currRawMessages: [
      ...pre,
      injectedSys,
      { role: 'user', memo: 'u1', content: 'First player turn' },
      { role: 'assistant', memo: 'a1', content: 'Assistant response one' },
      { role: 'user', memo: 'u2', content: 'Second player turn' },
      ...post,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async (args) => {
      capturedHunks = args.hunks;
      return makeMockJev({ action: 'relocate_to_tail' })(args);
    },
    nowMs: 2000,
  });
  assert.equal(rSys.prefixPreserved, true);
  assert.ok(capturedHunks.some((h) => h.afterText.includes(injectedSys.content)));

  // Case 4: surviving pinned opening already in workingFrozenPreChat emits exactly once
  const pinChatIds = new Set(['o1', 'u1', 'a1', 'u2']);
  const p0 = await processRequestTurn({
    scopeKey: 'v073-p2-pinned',
    currRawMessages: [
      ...pre,
      { role: 'assistant', memo: 'o1', content: 'Pinned opening' },
      { role: 'user', removable: true, content: 'Old anon user turn' },
      { role: 'user', memo: 'u1', content: 'First player turn' },
      ...post,
    ],
    prevScopeState: null,
    chatMessageIds: pinChatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'relocate_to_tail' }),
    nowMs: 1000,
  });
  const p1 = await processRequestTurn({
    scopeKey: 'v073-p2-pinned',
    currRawMessages: [
      ...pre,
      { role: 'assistant', memo: 'o1', content: 'Pinned opening' },
      { role: 'user', removable: true, content: 'Different anon user turn' },
      { role: 'user', memo: 'u1', content: 'First player turn' },
      { role: 'assistant', memo: 'a1', content: 'Reply' },
      { role: 'user', memo: 'u2', content: 'Next' },
      ...post,
    ],
    prevScopeState: p0.nextScopeState,
    chatMessageIds: pinChatIds,
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'relocate_to_tail' }),
    nowMs: 2000,
  });
  assert.equal(p1.messages.filter((m) => m.content === 'Pinned opening').length, 1);
});

test('v0.7.3-P3: baseline_turn_rerolled emits sealedTailSystem matching baseline_created', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(8) };
  const chatIds = new Set(['u1']);
  const postSys = [
    { role: 'system', content: 'Tail directive one' },
    { role: 'system', content: 'Tail directive two' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'v073-p3-reroll',
    currRawMessages: [sysBase, { role: 'user', memo: 'u1', content: 'Prompt v1' }, ...postSys],
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 1, allChatIds: chatIds, disabledChatIds: new Set() },
    settings: { ...DEFAULT_SETTINGS, hoistSystemPreChat: true, preChatSystemPromotion: 'smart' },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v073-p3-reroll',
    currRawMessages: [sysBase, { role: 'user', memo: 'u1', content: 'Prompt v2 rerolled' }, ...postSys],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 1, allChatIds: chatIds, disabledChatIds: new Set() },
    settings: { ...DEFAULT_SETTINGS, hoistSystemPreChat: true, preChatSystemPromotion: 'smart' },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });

  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.diag.sealedTailSystem, 2);
  assert.equal(r1.outcome, 'baseline_created');
  assert.equal(r1.reason, 'baseline_turn_rerolled');
  assert.equal(r1.diag.sealedTailSystem, 2);
});

test('v0.7.4-P1: processRequestTurn enforces maxJevCallsPerTurn across HTTP 400 split retries and records splitRetried', async () => {
  const { evaluateHunksWithJev } = await import('../src/jev-client.js');
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(25) };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const makeCards = (count, tag) =>
    Array.from({ length: count }, (_, i) => ({
      role: 'system',
      content: `Dynamic card ${i} header\nValue: ${tag}-${i}\nShared footer line`,
    }));
  const runCase = async ({ count, maxJevCallsPerTurn, maxHunksPerBatch, fetchFn }) => {
    const settings = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      adaptiveTailRefinement: false,
      maxChangeRatio: 0.95,
      maxDeltaTokens: 50000,
      maxJevCallsPerTurn,
      maxHunksPerBatch,
    };
    const r0 = await processRequestTurn({
      scopeKey: `v074-p1-${count}-${maxJevCallsPerTurn}`,
      currRawMessages: [sysBase, ...makeCards(count, 'old'), { role: 'user', memo: 'u1', content: 'start' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: (req) => evaluateHunksWithJev({ ...req, fetchFn }),
      nowMs: 1000,
    });
    return processRequestTurn({
      scopeKey: `v074-p1-${count}-${maxJevCallsPerTurn}`,
      currRawMessages: [
        sysBase,
        ...makeCards(count, 'new'),
        { role: 'user', memo: 'u1', content: 'start' },
        { role: 'assistant', memo: 'a1', content: 'ok' },
        { role: 'user', memo: 'u2', content: 'next' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: (req) => evaluateHunksWithJev({ ...req, fetchFn }),
      nowMs: 2000,
    });
  };

  // cap=1, 7 hunks -> HTTP 400 stays at 1 call
  const r1 = await runCase({
    count: 7,
    maxJevCallsPerTurn: 1,
    maxHunksPerBatch: 8,
    fetchFn: async () =>
      new Response(JSON.stringify({ error: { message: 'Too many questions' } }), { status: 400 }),
  });
  assert.equal(r1.outcome, 'fail_open');
  assert.equal(r1.diag.jevCallsUsed, 1);
  assert.equal(r1.jevResult.callCount, 1);
  assert.equal(r1.jevResult.stages[0].splitRetried, undefined);

  // cap=3, 69 hunks -> 3x12 batches, HTTP 400 stays strictly at 3 calls (never 5 or 9)
  const seen69 = [];
  const r69 = await runCase({
    count: 69,
    maxJevCallsPerTurn: 3,
    maxHunksPerBatch: 12,
    fetchFn: async (_url, opts) => {
      seen69.push(JSON.parse(opts.body).state.hunks.length);
      return new Response(JSON.stringify({ error: { message: 'Too many questions' } }), { status: 400 });
    },
  });
  assert.deepEqual(seen69, [12, 12, 12]);
  assert.equal(r69.outcome, 'fail_open');
  assert.equal(r69.diag.jevCallsUsed, 3);
  assert.equal(r69.jevResult.callCount, 3);
  assert.equal(r69.jevResult.stages[0].splitRetried, undefined);

  // cap=3, 12 hunks -> initial 12-hunk HTTP 400 splits to 6+6 and recovers cleanly
  const seen12 = [];
  const r12 = await runCase({
    count: 12,
    maxJevCallsPerTurn: 3,
    maxHunksPerBatch: 12,
    fetchFn: async (_url, opts) => {
      const n = JSON.parse(opts.body).state.hunks.length;
      seen12.push(n);
      if (n === 12) {
        return new Response(JSON.stringify({ error: { message: 'Too many questions' } }), { status: 400 });
      }
      const answers = {};
      for (let i = 0; i < n; i++) {
        answers[`h${i}_action`] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.9 };
        answers[`h${i}_source`] = { type: 'choice', choice: 'status_tracker', confidence: 0.9 };
        answers[`h${i}_contradiction`] = { type: 'noul', noul: 0.1 };
      }
      return Response.json({
        model: 'typesafe/jev-1.16-test',
        answers,
        usage: { input_tokens: 100 * n, output_tokens: 0, cost: 0.001 * n },
      });
    },
  });
  assert.deepEqual(seen12, [12, 6, 6]);
  assert.equal(r12.outcome, 'relocated');
  assert.equal(r12.diag.jevCallsUsed, 3);
  assert.equal(r12.jevResult.stages[0].splitRetried, 1);
});

test('v0.7.4-P3a: non-reroll auto_rebase paths emit sealedTailSystem when tail system messages are sealed', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) };
  const postSys = [
    { role: 'system', content: 'Tail directive one' },
    { role: 'system', content: 'Tail directive two' },
  ];
  const baseChatIds = new Set(['u1', 'a1', 'u2']);
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    hoistSystemPreChat: true,
    preChatSystemPromotion: 'smart',
    maxChangeRatio: 0.3,
  };
  const r0 = await processRequestTurn({
    scopeKey: 'v074-p3a-sealed',
    currRawMessages: [
      sysBase,
      { role: 'user', memo: 'u1', content: 'Turn 1' },
      { role: 'assistant', memo: 'a1', content: 'Reply 1' },
      { role: 'user', memo: 'u2', content: 'Turn 2' },
      ...postSys,
    ],
    prevScopeState: null,
    chatMessageIds: baseChatIds,
    chatMeta: { storeMessageCount: 3, allChatIds: baseChatIds, disabledChatIds: new Set() },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  assert.equal(r0.diag.sealedTailSystem, 2);

  // Early reset: hook_order_stabilized (avoids baseline_turn_rerolled)
  const rEarly = await processRequestTurn({
    scopeKey: 'v074-p3a-sealed',
    currRawMessages: [
      sysBase,
      { role: 'user', memo: 'u1', content: 'Turn 1' },
      { role: 'assistant', memo: 'a1', content: 'Reply 1' },
      { role: 'user', memo: 'u2', content: 'Turn 2' },
      ...postSys,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: baseChatIds,
    chatMeta: { storeMessageCount: 3, allChatIds: baseChatIds, disabledChatIds: new Set() },
    hookOrderShifted: true,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rEarly.outcome, 'auto_rebase');
  assert.equal(rEarly.reason, 'hook_order_stabilized');
  assert.equal(rEarly.diag.sealedTailSystem, 2);

  // Pre-JEV reset: change_ratio_exceeded (new turn appended so it does not hit baseline_turn_rerolled)
  const nextChatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const rPre = await processRequestTurn({
    scopeKey: 'v074-p3a-sealed',
    currRawMessages: [
      { role: 'system', content: 'Completely rewritten system prompt. '.repeat(120) },
      { role: 'user', memo: 'u1', content: 'Turn 1' },
      { role: 'assistant', memo: 'a1', content: 'Reply 1' },
      { role: 'user', memo: 'u2', content: 'Turn 2' },
      { role: 'assistant', memo: 'a2', content: 'Reply 2' },
      { role: 'user', memo: 'u3', content: 'Turn 3' },
      ...postSys,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: nextChatIds,
    chatMeta: { storeMessageCount: 5, allChatIds: nextChatIds, disabledChatIds: new Set() },
    settings: { ...settings, maxChangeRatio: 0.05 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 3000,
  });
  assert.equal(rPre.outcome, 'auto_rebase');
  assert.equal(rPre.reason, 'change_ratio_exceeded');
  assert.equal(rPre.diag.sealedTailSystem, 2);

  // Post-JEV reset: severe_contradiction_detected
  const postChatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const rPost = await processRequestTurn({
    scopeKey: 'v074-p3a-sealed',
    currRawMessages: [
      { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) + '\nNew rule override.' },
      { role: 'user', memo: 'u1', content: 'Turn 1' },
      { role: 'assistant', memo: 'a1', content: 'Reply 1' },
      { role: 'user', memo: 'u2', content: 'Turn 2' },
      { role: 'assistant', memo: 'a2', content: 'Reply 2' },
      { role: 'user', memo: 'u3', content: 'Turn 3' },
      ...postSys,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: postChatIds,
    chatMeta: { storeMessageCount: 5, allChatIds: postChatIds, disabledChatIds: new Set() },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'rebase_reset', contradictionProb: 0.99 }),
    nowMs: 4000,
  });
  assert.equal(rPost.outcome, 'auto_rebase');
  assert.equal(rPost.reason, 'jev_rebase_reset');
  assert.equal(rPost.diag.sealedTailSystem, 2);
});

test('v0.7.4-P3d: top-edited rolling card matches via continuity fallback while low-continuity halfPrefixFail reports maxLineOverlapPct', async () => {
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'first turn' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'assistant reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'second turn' };
  const sharedHeadLines = [
    'Header line zero: ' + 'H'.repeat(130),
    'Header line one: ' + 'I'.repeat(130),
  ];
  const sharedTailLines = Array.from(
    { length: 20 },
    (_, i) => `Shared body line ${i}: ` + 'S'.repeat(110)
  );
  const oldCard = {
    role: 'system',
    content: [...sharedHeadLines, 'Edited A: OLD-MARKER-1', 'Edited B: OLD-MARKER-2', ...sharedTailLines].join('\n'),
  };
  const newCard = {
    role: 'system',
    content: [...sharedHeadLines, 'Edited A: NEW-MARKER-1', 'Edited B: NEW-MARKER-2', ...sharedTailLines].join('\n'),
  };
  const settings = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    maxChangeRatio: 0.3,
    maxDeltaTokens: 16000,
  };
  const r0 = await processRequestTurn({
    scopeKey: 'v074-p3d-half-prefix',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, oldCard, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v074-p3d-half-prefix',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, u1, a1, newCard, u2],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 2000,
  });
  assert.notEqual(r1.reason, 'change_ratio_exceeded');
  assert.equal(r1.diag.movingCardMiss, undefined);
  assert.ok(r1.diag.changeRatio < 0.05, `expected small changeRatio, got ${r1.diag.changeRatio}`);

  // Large ~40K-char top-edited moving card also avoids change_ratio_exceeded under default 0.30 threshold
  const largeSharedLines = Array.from(
    { length: 40 },
    (_, i) => `Large body line ${i}: ` + String.fromCharCode(65 + (i % 26)).repeat(950)
  );
  const largeOld = {
    role: 'system',
    content: [...sharedHeadLines, 'Edited A: LARGE-OLD-1', 'Edited B: LARGE-OLD-2', ...largeSharedLines].join('\n'),
  };
  const largeNew = {
    role: 'system',
    content: [...sharedHeadLines, 'Edited A: LARGE-NEW-1', 'Edited B: LARGE-NEW-2', ...largeSharedLines].join('\n'),
  };
  const l0 = await processRequestTurn({
    scopeKey: 'v0717-p2-large-card',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, largeOld, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 1000,
  });
  const l1 = await processRequestTurn({
    scopeKey: 'v0717-p2-large-card',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, u1, a1, largeNew, u2],
    prevScopeState: l0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 2000,
  });
  assert.notEqual(l1.reason, 'change_ratio_exceeded');
  assert.equal(l1.diag.movingCardMiss, undefined);
  assert.ok(l1.diag.changeRatio < 0.02, `expected tiny changeRatio, got ${l1.diag.changeRatio}`);

  // Genuinely low-continuity card (8/24 shared lines = 33%) still reports halfPrefixFail + maxLineOverlapPct
  const lowSharedTail = Array.from({ length: 6 }, (_, i) => `Shared tail ${i}: ` + 'S'.repeat(110));
  const lowOld = {
    role: 'system',
    content: [...sharedHeadLines, ...Array.from({ length: 16 }, (_, i) => `Old line ${i}: ` + 'O'.repeat(110)), ...lowSharedTail].join('\n'),
  };
  const lowNew = {
    role: 'system',
    content: [...sharedHeadLines, ...Array.from({ length: 16 }, (_, i) => `New line ${i}: ` + 'N'.repeat(110)), ...lowSharedTail].join('\n'),
  };
  const lowSettings = { ...settings, maxChangeRatio: 0.9 };
  const lw0 = await processRequestTurn({
    scopeKey: 'v074-p3d-low-continuity',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, lowOld, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: lowSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 1000,
  });
  const lw1 = await processRequestTurn({
    scopeKey: 'v074-p3d-low-continuity',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, u1, a1, lowNew, u2],
    prevScopeState: lw0.nextScopeState,
    chatMessageIds: chatIds,
    settings: lowSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 2000,
  });
  assert.equal(lw1.diag.movingCardMiss.halfPrefixFail, 1);
  assert.ok(lw1.diag.movingCardMiss.maxLcpPct < 20);
  assert.equal(lw1.diag.movingCardMiss.maxLineOverlapPct, Math.floor((8 * 100) / 24));

  // Without halfPrefixFail (head mismatch), maxLineOverlapPct is omitted
  const headOld = { role: 'system', content: 'HEAD-OLD-'.repeat(20) + 'A'.repeat(2600) };
  const headNew = { role: 'system', content: 'HEAD-NEW-'.repeat(20) + 'B'.repeat(2600) };
  const h0 = await processRequestTurn({
    scopeKey: 'v074-p3d-head-mismatch',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, headOld, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: lowSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 1000,
  });
  const h1 = await processRequestTurn({
    scopeKey: 'v074-p3d-head-mismatch',
    currRawMessages: [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) }, a0, u1, a1, headNew, u2],
    prevScopeState: h0.nextScopeState,
    chatMessageIds: chatIds,
    settings: lowSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L4_message', sourceCategory: 'memory_summary' }),
    nowMs: 2000,
  });
  assert.equal(h1.diag.movingCardMiss.headMismatch, 1);
  assert.equal(h1.diag.movingCardMiss.halfPrefixFail, undefined);
  assert.equal(h1.diag.movingCardMiss.maxLineOverlapPct, undefined);
});

test('v0.7.17-M1/M2: cross-section quest move preserves removal/addition across turns and FIFO update names the specific expired entry', async () => {
  const { DELTA_MSG_NAME } = await import('../src/scope.js');
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'start' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const a2 = { role: 'assistant', memo: 'a2', content: 'another reply' };
  const u3 = { role: 'user', memo: 'u3', content: 'go' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2', 'a2', 'u3']);
  const staticSys = {
    role: 'system',
    content: 'You are a storyteller. Maintain continuity and respect the relevant details of the story. '.repeat(33),
  };
  const head =
    '# Long-term Memory\n' +
    'Session instructions: Use this archive to track the party and its quests as they move through the region. '.repeat(3);
  const bodyLines = Array.from(
    { length: 30 },
    (_, i) =>
      `Day ${i + 1}. The group negotiated a price for the next voyage and returned to the north gate for inspection. The guard noted the safe return of all the crew in the notebook.`
  );
  const body = bodyLines.join('\n');
  const quest =
    '- Retrieve the surveyor’s notes from the library and bring them back to the navigator at the port.';
  const q2 =
    '- Ask the captain about the mysterious ship that passed through the bay last week.';
  const q3 =
    '- Pick up the shipment of rare medicines from the apothecary outside the city walls.';
  const makeRelocateJev = (counter) => async ({ hunks }) => {
    counter.calls += 1;
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.94,
        boundaryLevel: h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.95,
        sourceCategory: 'memory_summary',
        sourceConfidence: 0.95,
        contradictionProb: 0.15,
        priorityScore: 1.8,
      })),
      callCount: 1,
    };
  };

  // M1: Cross-section quest move (## Active Quests -> ## Completed Quests) across 3 turns, both debug modes
  const questOld = [head, '## Active Quests', quest, q2, '## Completed Quests', q3, '## Journal', body].join('\n');
  const questNew = [head, '## Active Quests', q2, '## Completed Quests', quest, q3, '## Journal', body].join('\n');
  for (const debugLogging of [true, false]) {
    const counter = { calls: 0 };
    const settings = { ...DEFAULT_SETTINGS, debugLogging };
    const r0 = await processRequestTurn({
      scopeKey: `v0717-m1-${debugLogging}`,
      currRawMessages: [staticSys, a0, { role: 'system', content: questOld }, u1],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeRelocateJev(counter),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `v0717-m1-${debugLogging}`,
      currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: questNew }, u2],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeRelocateJev(counter),
      nowMs: 2000,
    });
    assert.notEqual(r1.outcome, 'fast_path', 'cross-section quest move must not silently collapse to fast_path');
    assert.equal(counter.calls, 1, 'must invoke JEV for cross-section quest move');
    const delta1 = r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.match(delta1, /일부 항목 제거됨: .*Active Quests/);
    assert.ok(delta1.includes(quest), 'delta must include moved quest text');
    assert.match(delta1, /Completed Quests/);

    const r2 = await processRequestTurn({
      scopeKey: `v0717-m1-${debugLogging}`,
      currRawMessages: [staticSys, a0, u1, a1, u2, a2, { role: 'system', content: questNew }, u3],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeRelocateJev(counter),
      nowMs: 3000,
    });
    const emitted2 = r2.messages.map((m) => m.content).join('\n');
    assert.match(emitted2, /Completed Quests/);
    assert.ok(emitted2.includes(quest), 'turn 2 must preserve completed quest delta');
  }

  // M2: FIFO rolling update drops Day 1 and appends Day 31 -> low change ratio, names Day 1, no unqualified whole-card notice
  const fifoOld = [head, ...bodyLines].join('\n');
  const fifoNew = [
    head,
    ...bodyLines.slice(1),
    'Day 31. The group boarded the ship in time to leave on the morning tide.',
  ].join('\n');
  const fifoCounter = { calls: 0 };
  const f0 = await processRequestTurn({
    scopeKey: 'v0717-m2-fifo',
    currRawMessages: [staticSys, a0, { role: 'system', content: fifoOld }, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(fifoCounter),
    nowMs: 1000,
  });
  const f1 = await processRequestTurn({
    scopeKey: 'v0717-m2-fifo',
    currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: fifoNew }, u2],
    prevScopeState: f0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(fifoCounter),
    nowMs: 2000,
  });
  assert.notEqual(f1.reason, 'change_ratio_exceeded');
  assert.ok(f1.diag.changeRatio < 0.1, `expected low changeRatio, got ${f1.diag.changeRatio}`);
  const fifoDelta = f1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(fifoDelta.includes('Day 31.'), 'delta must include newly appended Day 31 entry');
  assert.match(fifoDelta, /이전 컨텍스트의 일부 항목 제거됨: [^\n]*Long-term Memory[^\n]*\nDay 1\./);
  assert.doesNotMatch(fifoDelta, /이전 컨텍스트에서 제거\/비활성화됨: 기억·요약 · Trailing-Slot -1 \(System\)/);
});

test('v0.7.5-P1: isolated dynamic-lorebook 401 short-circuits Call #2, suppresses upgrade oscillation during 5m cooldown, handles probe 401, and recovers cleanly', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: true,
    tailOptimizationEnabled: true,
    preChatSystemPromotion: 'smart',
    maxJevCallsPerTurn: 3,
  };
  const loreText = 'Ancient kingdom rules and guilds. '.repeat(25);
  const loreEntries = [
    {
      key: 'kingdom',
      name: 'Kingdom Lore',
      content: loreText,
      alwaysActive: false,
      insertorder: 100,
    },
  ];
  const baseSys = 'World system instructions. '.repeat(180);
  const heavyPost = 'Dynamic memory tracker card. '.repeat(500);
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6']);

  let tailCalls = 0;
  let diffCalls = 0;
  let jevMode = '401';
  const evaluateTailLayoutFn = async ({ candidateSlots }) => {
    tailCalls += 1;
    if (jevMode === '401') {
      return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
    }
    return {
      ok: true,
      callCount: 1,
      decisions: candidateSlots.map((s) => ({
        slotIndex: s.slotIndex,
        negOffset: s.negOffset,
        action: 'keep_at_tail',
        hoistRole: 'system',
        updateMode: 'replace_state',
        actionConfidence: 0.9,
        recencyProb: 0.8,
      })),
    };
  };
  const evaluateJevFn = async ({ hunks }) => {
    diffCalls += 1;
    if (jevMode === '401') {
      return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
    }
    return makeMockJev({ boundaryLevel: 'L0_line', sourceCategory: 'status_tracker' })({ hunks });
  };

  // Turn 1: isolated baseline (small post establishes native post slot without calling Call #1)
  const r0 = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: [
      { role: 'system', content: `${baseSys}\nHP: 100` },
      { role: 'system', content: loreText },
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'system', content: 'Tiny note.' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: 0,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.nextScopeState.lorebookIsolatedBaseline, true);

  // Turn 2 (t = 0): Call #1 hits 401 -> MUST short-circuit Call #2
  const t2Raw = [
    { role: 'system', content: `${baseSys}\nHP: 90` },
    { role: 'system', content: loreText },
    { role: 'user', memo: 'u1', content: 'start' },
    { role: 'assistant', memo: 'a1', content: 'ok' },
    { role: 'user', memo: 'u2', content: 'next' },
    { role: 'system', content: heavyPost },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: t2Raw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: 0,
  });
  assert.equal(r1.outcome, 'fail_open');
  assert.equal(r1.reason, 'auth_error');
  assert.equal(r1.jevResult.ok, false);
  assert.equal(r1.jevResult.callCount, 1);
  assert.equal(tailCalls, 1);
  assert.equal(diffCalls, 0, 'Call #2 MUST be short-circuited after Call #1 401');
  assert.equal(r1.nextScopeState.lorebookIsolatedBaseline, false);
  assert.equal(r1.nextScopeState.authFailCooldownUntil, AUTH_ERROR_COOLDOWN_MS);

  // Turns 3 & 4 (t = 60s, 120s): MUST NOT trigger dynamic_lorebook_baseline_upgrade or extend cooldown
  const r2 = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: [
      ...t2Raw.slice(0, 5),
      { role: 'assistant', memo: 'a2', content: 'ok2' },
      { role: 'user', memo: 'u3', content: 'step3' },
      { role: 'system', content: heavyPost },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: 60_000,
  });
  assert.equal(r2.outcome, 'fail_open');
  assert.equal(r2.reason, 'auth_error');
  assert.equal(r2.diag.authCooldown, true);
  assert.equal(tailCalls, 1);
  assert.equal(diffCalls, 0);
  assert.equal(r2.nextScopeState.authFailCooldownUntil, AUTH_ERROR_COOLDOWN_MS);

  const r3 = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: [
      ...t2Raw.slice(0, 5),
      { role: 'assistant', memo: 'a2', content: 'ok2' },
      { role: 'user', memo: 'u3', content: 'step3' },
      { role: 'assistant', memo: 'a3', content: 'ok3' },
      { role: 'user', memo: 'u4', content: 'step4' },
      { role: 'system', content: heavyPost },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: 120_000,
  });
  assert.equal(r3.outcome, 'fail_open');
  assert.equal(r3.reason, 'auth_error');
  assert.equal(r3.diag.authCooldown, true);
  assert.equal(tailCalls, 1);
  assert.equal(r3.nextScopeState.authFailCooldownUntil, AUTH_ERROR_COOLDOWN_MS);

  // Turn 5a (t = 300s): 5-min probe still hits 401 -> stays raw fail_open (no oscillation) & refreshes deadline
  const t5Raw = [
    ...t2Raw.slice(0, 5),
    { role: 'assistant', memo: 'a2', content: 'ok2' },
    { role: 'user', memo: 'u3', content: 'step3' },
    { role: 'assistant', memo: 'a3', content: 'ok3' },
    { role: 'user', memo: 'u4', content: 'step4' },
    { role: 'assistant', memo: 'a4', content: 'ok4' },
    { role: 'user', memo: 'u5', content: 'step5' },
    { role: 'system', content: heavyPost },
  ];
  const r4Probe = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: t5Raw,
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: AUTH_ERROR_COOLDOWN_MS,
  });
  assert.equal(r4Probe.outcome, 'fail_open');
  assert.equal(r4Probe.reason, 'auth_error');
  assert.equal(tailCalls, 2);
  assert.equal(diffCalls, 0);
  assert.equal(r4Probe.nextScopeState.lorebookIsolatedBaseline, false);
  assert.equal(r4Probe.nextScopeState.authFailCooldownUntil, AUTH_ERROR_COOLDOWN_MS * 2);

  // Turn 5b: recovery via new apiKey (even inside cooldown window) upgrades cleanly
  jevMode = 'ok';
  const r5Key = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: t5Raw,
    prevScopeState: r4Probe.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-good',
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: AUTH_ERROR_COOLDOWN_MS + 10_000,
  });
  assert.equal(r5Key.outcome, 'auto_rebase');
  assert.equal(r5Key.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(r5Key.nextScopeState.lorebookIsolatedBaseline, true);
  assert.equal(r5Key.nextScopeState.authFailCooldownUntil, undefined);

  // Turn 5c: recovery via authVerifiedAt > authFailAt (same key) also upgrades cleanly
  const r5Verified = await processRequestTurn({
    scopeKey: 'v075-p1-iso',
    currRawMessages: t5Raw,
    prevScopeState: r4Probe.nextScopeState,
    chatMessageIds: chatIds,
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings,
    apiKey: 'sk-or-v1-bad',
    authVerifiedAt: AUTH_ERROR_COOLDOWN_MS + 1,
    evaluateJevFn,
    evaluateTailLayoutFn,
    nowMs: AUTH_ERROR_COOLDOWN_MS + 10_000,
  });
  assert.equal(r5Verified.outcome, 'auto_rebase');
  assert.equal(r5Verified.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(r5Verified.nextScopeState.lorebookIsolatedBaseline, true);
  assert.equal(r5Verified.nextScopeState.authFailCooldownUntil, undefined);
});

test('v0.7.5-P1: non-isolated room suppresses promotion_mode_changed oscillation during 401 cooldown', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    preChatSystemPromotion: 'smart',
  };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const longSys = 'World system instructions and rules. '.repeat(25);
  let diffCalls = 0;
  const evaluateJevFn = async () => {
    diffCalls += 1;
    return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
  };

  const r0 = await processRequestTurn({
    scopeKey: 'v075-p1-noniso',
    currRawMessages: [
      { role: 'system', content: `${longSys}\nHP: 100` },
      { role: 'user', memo: 'u1', content: 'hi' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    nowMs: 0,
  });
  assert.equal(r0.outcome, 'baseline_created');

  const r1 = await processRequestTurn({
    scopeKey: 'v075-p1-noniso',
    currRawMessages: [
      { role: 'system', content: `${longSys}\nHP: 80` },
      { role: 'user', memo: 'u1', content: 'hi' },
      { role: 'assistant', memo: 'a1', content: 'hello' },
      { role: 'user', memo: 'u2', content: 'next' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    nowMs: 0,
  });
  assert.equal(r1.outcome, 'fail_open');
  assert.equal(r1.reason, 'auth_error');
  assert.equal(diffCalls, 1);
  assert.equal(r1.nextScopeState.authFailCooldownUntil, AUTH_ERROR_COOLDOWN_MS);

  const r2 = await processRequestTurn({
    scopeKey: 'v075-p1-noniso',
    currRawMessages: [
      { role: 'system', content: `${longSys}\nHP: 60` },
      { role: 'user', memo: 'u1', content: 'hi' },
      { role: 'assistant', memo: 'a1', content: 'hello' },
      { role: 'user', memo: 'u2', content: 'next' },
      { role: 'assistant', memo: 'a2', content: 'ok' },
      { role: 'user', memo: 'u3', content: 'third' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn,
    nowMs: 60_000,
  });
  assert.equal(r2.outcome, 'fail_open');
  assert.equal(r2.reason, 'auth_error');
  assert.equal(r2.diag.authCooldown, true);
  assert.equal(diffCalls, 1, 'No JEV call or promotion_mode_changed oscillation during cooldown');
  assert.equal(r2.nextScopeState.authFailCooldownUntil, AUTH_ERROR_COOLDOWN_MS);
});

test('v0.7.5-M1: same-turn Call #1 401 short-circuits pre-JEV change_ratio_exceeded reset and confirmed blueprint relocation', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: true,
    preChatSystemPromotion: 'smart',
    maxJevCallsPerTurn: 3,
  };
  const baseSys = 'World system instructions. '.repeat(180);
  const altSys = 'Completely rewritten setting and rules in a distant metropolis. '.repeat(100);
  const heavyPost = 'Dynamic memory tracker card. '.repeat(500);
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);

  // M1a: Call #1 401 + large system rewrite (would trigger change_ratio_exceeded)
  {
    let tailCalls = 0;
    let diffCalls = 0;
    const r0 = await processRequestTurn({
      scopeKey: 'v075-m1a',
      currRawMessages: [
        { role: 'system', content: `${baseSys}\nHP: 100` },
        { role: 'user', memo: 'u1', content: 'start' },
        { role: 'system', content: 'tiny' },
      ],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-bad',
      evaluateJevFn: async () => {
        diffCalls += 1;
        return { ok: false, reason: 'auth_error', httpStatus: 401, callCount: 1 };
      },
      evaluateTailLayoutFn: async () => {
        tailCalls += 1;
        return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
      },
      nowMs: 1_000,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'v075-m1a',
      currRawMessages: [
        { role: 'system', content: `${altSys}\nHP: 90` },
        { role: 'user', memo: 'u1', content: 'start' },
        { role: 'assistant', memo: 'a1', content: 'ok' },
        { role: 'user', memo: 'u2', content: 'next' },
        { role: 'system', content: heavyPost },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-bad',
      evaluateJevFn: async () => {
        diffCalls += 1;
        return { ok: false, reason: 'auth_error', httpStatus: 401, callCount: 1 };
      },
      evaluateTailLayoutFn: async () => {
        tailCalls += 1;
        return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
      },
      nowMs: 2_000,
    });
    assert.equal(r1.outcome, 'fail_open');
    assert.equal(r1.reason, 'auth_error');
    assert.equal(r1.jevResult.ok, false);
    assert.equal(tailCalls, 1, 'Pre-JEV reset must NOT invoke tail_layout a second time');
    assert.equal(diffCalls, 0);
  }

  // M1b: Call #1 401 on a nonzero-hunk turn with a learned/confirmed blueprint
  {
    let tailCalls = 0;
    let diffCalls = 0;
    let mode = 'ok';
    const okJev = makeMockJev({ boundaryLevel: 'L0_line', sourceCategory: 'status_tracker' });
    const evaluateJevFn = async (args) => {
      diffCalls += 1;
      if (mode === '401') {
        return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
      }
      return okJev(args);
    };
    const evaluateTailLayoutFn = async () => {
      tailCalls += 1;
      return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
    };
    let st = (
      await processRequestTurn({
        scopeKey: 'v075-m1b',
        currRawMessages: [
          { role: 'system', content: `${baseSys}\nHP: 100` },
          { role: 'user', memo: 'u1', content: 't1' },
          { role: 'system', content: 'tiny' },
        ],
        prevScopeState: null,
        chatMessageIds: chatIds,
        settings,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn,
        evaluateTailLayoutFn,
        nowMs: 1_000,
      })
    ).nextScopeState;
    for (let i = 1; i <= 3; i++) {
      const msgs = [{ role: 'system', content: `${baseSys}\nHP: ${100 - i * 10}` }];
      for (let t = 1; t <= i + 1; t++) {
        if (t > 1) msgs.push({ role: 'assistant', memo: `a${t - 1}`, content: `r${t - 1}` });
        msgs.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      }
      msgs.push({ role: 'system', content: 'tiny' });
      const res = await processRequestTurn({
        scopeKey: 'v075-m1b',
        currRawMessages: msgs,
        prevScopeState: st,
        chatMessageIds: chatIds,
        settings,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn,
        evaluateTailLayoutFn,
        nowMs: 1_000 + i * 1_000,
      });
      st = res.nextScopeState;
    }
    // Reset ledger via implicit TTL while preserving the learned/confirmed blueprint (turns.length === 0)
    const ttlReset = await processRequestTurn({
      scopeKey: 'v075-m1b',
      currRawMessages: [
        { role: 'system', content: `${baseSys}\nHP: 70` },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
        { role: 'assistant', memo: 'a3', content: 'r3' },
        { role: 'user', memo: 'u4', content: 't4' },
        { role: 'assistant', memo: 'a4', content: 'r4' },
        { role: 'user', memo: 'u5', content: 't5' },
        { role: 'system', content: 'tiny' },
      ],
      prevScopeState: st,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn,
      evaluateTailLayoutFn,
      nowMs: 10_000 + 2 * 60 * 60_000,
    });
    assert.equal(ttlReset.outcome, 'auto_rebase');
    assert.equal(ttlReset.reason, 'implicit_ttl_expired');
    st = ttlReset.nextScopeState;

    mode = '401';
    const diffCallsBefore = diffCalls;
    const rFail = await processRequestTurn({
      scopeKey: 'v075-m1b',
      currRawMessages: [
        { role: 'system', content: `${baseSys}\nHP: 60` },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
        { role: 'assistant', memo: 'a3', content: 'r3' },
        { role: 'user', memo: 'u4', content: 't4' },
        { role: 'assistant', memo: 'a4', content: 'r4' },
        { role: 'user', memo: 'u5', content: 't5' },
        { role: 'assistant', memo: 'a5', content: 'r5' },
        { role: 'user', memo: 'u6', content: 't6' },
        { role: 'system', content: heavyPost },
      ],
      prevScopeState: st,
      chatMessageIds: new Set([...chatIds, 'a5', 'u6']),
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn,
      evaluateTailLayoutFn,
      nowMs: 11_000 + 2 * 60 * 60_000,
    });
    assert.equal(rFail.outcome, 'fail_open');
    assert.equal(rFail.reason, 'auth_error');
    assert.equal(rFail.jevResult.ok, false);
    assert.equal(tailCalls, 1);
    assert.equal(diffCalls, diffCallsBefore);
  }
});

test('v0.7.5-M2: failed non-isolated promotion_mode_changed probe stores raw off-baseline so retry and next zero-hunk turn match raw role layout', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: true,
    preChatSystemPromotion: 'smart',
  };
  const baseSys = 'World system instructions. '.repeat(180);
  const heavyPost = 'Dynamic memory tracker card. '.repeat(500);
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const authFail = { ok: false, reason: 'auth_error', error: 'Unauthorized', httpStatus: 401, callCount: 1 };
  const makeRaw = (n, hp, post) => [
    { role: 'system', content: `${baseSys}\nHP: ${hp}` },
    ...Array.from({ length: n }, (_, i) => [
      ...(i ? [{ role: 'assistant', memo: `a${i}`, content: `reply ${i}` }] : []),
      { role: 'user', memo: `u${i + 1}`, content: `Next ${i + 1}` },
    ]).flat(),
    { role: 'system', content: post },
  ];

  const r0 = await processRequestTurn({
    scopeKey: 'v075-m2',
    currRawMessages: makeRaw(1, 100, 'tiny'),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn: async () => authFail,
    evaluateTailLayoutFn: async () => authFail,
    nowMs: 1_000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v075-m2',
    currRawMessages: makeRaw(2, 90, heavyPost),
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn: async () => authFail,
    evaluateTailLayoutFn: async () => authFail,
    nowMs: 2_000,
  });
  assert.equal(r1.outcome, 'fail_open');

  // Cooldown expires at 302_000 -> probe fails 401 again
  const probeRaw = makeRaw(4, 70, heavyPost);
  const rProbe = await processRequestTurn({
    scopeKey: 'v075-m2',
    currRawMessages: probeRaw,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn: async () => authFail,
    evaluateTailLayoutFn: async () => authFail,
    nowMs: 2_000 + AUTH_ERROR_COOLDOWN_MS,
  });
  assert.equal(rProbe.outcome, 'fail_open');
  assert.equal(rProbe.reason, 'auth_error');
  assert.equal(rProbe.nextScopeState.preChatPromotionMode, 'off');
  assert.equal(rProbe.nextScopeState.hoistSystemPreChat, false);
  assert.equal(rProbe.nextScopeState.tailOptimizationEnabled, false);
  assert.equal(rProbe.messages.at(-1).role, 'system');

  // Identical retry 1s later and subsequent 0-hunk turn MUST keep exact raw role layout ending in system
  const rRetry = await processRequestTurn({
    scopeKey: 'v075-m2',
    currRawMessages: probeRaw,
    prevScopeState: rProbe.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn: async () => authFail,
    evaluateTailLayoutFn: async () => authFail,
    nowMs: 3_000 + AUTH_ERROR_COOLDOWN_MS,
  });
  assert.deepEqual(
    rRetry.messages.map((m) => m.role),
    probeRaw.map((m) => m.role)
  );
  assert.equal(rRetry.messages.at(-1).role, 'system');

  const nextRaw = makeRaw(5, 70, heavyPost);
  const rNext = await processRequestTurn({
    scopeKey: 'v075-m2',
    currRawMessages: nextRaw,
    prevScopeState: rRetry.nextScopeState,
    chatMessageIds: chatIds,
    settings,
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn: async () => authFail,
    evaluateTailLayoutFn: async () => authFail,
    nowMs: 10_000 + AUTH_ERROR_COOLDOWN_MS,
  });
  assert.equal(rNext.messages.at(-1).role, 'system');
  assert.deepEqual(
    rNext.messages.map((m) => m.role),
    nextRaw.map((m) => m.role)
  );
});

test('v0.7.5-M3: active history_cutoff defers pending rebuild during auth cooldown without oscillating and recovers after expiry', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    preChatSystemPromotion: 'smart',
    historyCutoffEnabled: true,
  };
  const preChat = [
    { role: 'system', content: 'World rules and static system prompt for cache baseline.' },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
  ];
  const makePair = (i) => [
    { role: 'user', memo: `hu-${i}`, removable: true, content: `user turn ${i}` },
    {
      role: 'assistant',
      memo: `ha-${i}`,
      removable: true,
      content: `하은: [장면 ${i}] ${'서사 기록과 감정 묘사가 길게 이어진다. '.repeat(22)}`,
    },
  ];
  const allPairs = Array.from({ length: 40 }, (_, i) => makePair(i)).flat();
  const mem = (hp) => ({ role: 'system', content: `[Memory Context]\nHP: ${hp}\n상태: 정상` });
  const active = { role: 'user', memo: 'hu-active', content: '계속 진행' };
  const chatIds = new Set(['hu-active', ...allPairs.map((m) => m.memo)]);

  let jevCalls = 0;
  let mode = '401';
  const evaluateJevFn = async ({ hunks }) => {
    jevCalls += 1;
    if (mode === '401') {
      return { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 };
    }
    return makeMockJev({ boundaryLevel: 'L0_line', sourceCategory: 'status_tracker' })({ hunks });
  };

  // Turn 0 baseline: 30 pairs (60 msgs)
  const r0 = await processRequestTurn({
    scopeKey: 'v075-m3',
    currRawMessages: [...preChat, ...allPairs.slice(0, 60), mem(100), active],
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 61 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 10_000,
  });
  // Turn 1 slides by 2 -> activates history_cutoff
  const r1 = await processRequestTurn({
    scopeKey: 'v075-m3',
    currRawMessages: [...preChat, ...allPairs.slice(2, 62), mem(100), active],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 63 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 20_000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'history_cutoff');
  assert.ok(r1.messages.length < 64);

  // Turn 2: memory HP changes -> Call #2 hits 401 -> full raw fallback + historyCutoffPending
  const raw2 = [...preChat, ...allPairs.slice(4, 64), mem(80), active];
  const r2 = await processRequestTurn({
    scopeKey: 'v075-m3',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 65 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 30_000,
  });
  assert.equal(r2.outcome, 'fail_open');
  assert.equal(r2.reason, 'auth_error');
  assert.equal(r2.messages.length, raw2.length);
  assert.equal(r2.nextScopeState.historyCutoffPending, true);
  assert.equal(r2.nextScopeState.authFailCooldownUntil, 30_000 + AUTH_ERROR_COOLDOWN_MS);
  assert.equal(jevCalls, 1);

  // Turns 3 & 4 inside cooldown: MUST stay raw fail_open with 0 calls (zero history_cutoff oscillation!)
  const raw3 = [...preChat, ...allPairs.slice(6, 66), mem(70), active];
  const r3 = await processRequestTurn({
    scopeKey: 'v075-m3',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 67 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 60_000,
  });
  assert.equal(r3.outcome, 'fail_open');
  assert.equal(r3.reason, 'auth_error');
  assert.equal(r3.diag.authCooldown, true);
  assert.equal(r3.messages.length, raw3.length);
  assert.equal(r3.nextScopeState.historyCutoffPending, true);
  assert.equal(r3.nextScopeState.authFailCooldownUntil, 30_000 + AUTH_ERROR_COOLDOWN_MS);
  assert.equal(jevCalls, 1);

  const raw4 = [...preChat, ...allPairs.slice(8, 68), mem(60), active];
  const r4 = await processRequestTurn({
    scopeKey: 'v075-m3',
    currRawMessages: raw4,
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 69 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 120_000,
  });
  assert.equal(r4.outcome, 'fail_open');
  assert.equal(r4.reason, 'auth_error');
  assert.equal(r4.diag.authCooldown, true);
  assert.equal(r4.messages.length, raw4.length);
  assert.equal(r4.nextScopeState.historyCutoffPending, true);
  assert.equal(r4.nextScopeState.authFailCooldownUntil, 30_000 + AUTH_ERROR_COOLDOWN_MS);
  assert.equal(jevCalls, 1);

  // After cooldown expiry, pending cutoff recovers cleanly
  mode = 'ok';
  const raw5 = [...preChat, ...allPairs.slice(10, 70), mem(50), active];
  const r5 = await processRequestTurn({
    scopeKey: 'v075-m3',
    currRawMessages: raw5,
    prevScopeState: r4.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 71 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn,
    nowMs: 30_000 + AUTH_ERROR_COOLDOWN_MS,
  });
  assert.equal(r5.outcome, 'auto_rebase');
  assert.equal(r5.reason, 'history_cutoff');
  assert.ok(r5.messages.length < raw5.length);
  assert.equal(r5.nextScopeState.authFailCooldownUntil, undefined);
});

test('v0.7.6-P2-1: preChat depth cards moving into growing chat tail trigger clean one-time baseline rebuild without duplication', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_BASE_${i}: ` + 'Static instruction block. '.repeat(25),
  }));
  const cards = Array.from({ length: 7 }, (_, i) => ({
    role: 'user',
    content: `DEPTH_CARD_${i}: ` + `World context payload ${i}. `.repeat(35),
  }));
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const post = Array.from({ length: 5 }, (_, i) => ({
    role: 'user',
    content: `POST_${i}: output directive`,
  }));
  const opening = { role: 'assistant', removable: true, content: 'Opening greeting scene. '.repeat(12) };
  const baseMsgs = [
    ...pre,
    ...cards,
    opening,
    { role: 'user', memo: 'u1', content: 'First player prompt' },
    ...post,
  ];
  const turn1Msgs = [
    ...pre,
    opening,
    { role: 'user', memo: 'u1', content: 'First player prompt' },
    ...cards,
    { role: 'assistant', memo: 'a1', content: 'Assistant turn one reply. '.repeat(20) },
    { role: 'user', memo: 'u2', content: 'Second player prompt' },
    ...post,
  ];

  // Case A: contiguous 7 depth cards move from preChat into growing tail -> clean baseline rebuild
  const r0 = await processRequestTurn({
    scopeKey: 'v076-p2-1-contiguous',
    currRawMessages: baseMsgs,
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 1 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v076-p2-1-contiguous',
    currRawMessages: turn1Msgs,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 3 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'prechat_cards_moved_to_chat');
  assert.equal(r1.diag.preChatMovedToChat?.count, 7);
  assert.equal(r1.diag.preChatCount, 8);
  assert.equal(r1.diag.jevCallsUsed, 0);
  assert.equal(r1.messages.length, turn1Msgs.length);
  for (const card of cards) {
    assert.equal(r1.messages.filter((m) => m.content === card.content).length, 1);
  }

  // Turn 2 normal append keeps prefixPreserved and zero card duplication
  const turn2Msgs = [
    ...pre,
    opening,
    { role: 'user', memo: 'u1', content: 'First player prompt' },
    ...cards,
    { role: 'assistant', memo: 'a1', content: 'Assistant turn one reply. '.repeat(20) },
    { role: 'user', memo: 'u2', content: 'Second player prompt' },
    { role: 'assistant', memo: 'a2', content: 'Assistant turn two reply. '.repeat(20) },
    { role: 'user', memo: 'u3', content: 'Third player prompt' },
    ...post,
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'v076-p2-1-contiguous',
    currRawMessages: turn2Msgs,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 5 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 3000,
  });
  assert.equal(r2.prefixPreserved, true);
  for (const card of cards) {
    assert.equal(r2.messages.filter((m) => m.content === card.content).length, 1);
  }

  // Case B: split cards around a1 still detected cleanly
  const turn1Split = [
    ...pre,
    opening,
    { role: 'user', memo: 'u1', content: 'First player prompt' },
    ...cards.slice(0, 4),
    { role: 'assistant', memo: 'a1', content: 'Assistant turn one reply. '.repeat(20) },
    ...cards.slice(4),
    { role: 'user', memo: 'u2', content: 'Second player prompt' },
    ...post,
  ];
  const rs = await processRequestTurn({
    scopeKey: 'v076-p2-1-split',
    currRawMessages: turn1Split,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 3 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(rs.outcome, 'auto_rebase');
  assert.equal(rs.reason, 'prechat_cards_moved_to_chat');
  assert.equal(rs.diag.preChatMovedToChat?.count, 7);
  assert.equal(rs.messages.length, turn1Split.length);

  // Negative control 1: tiny 10-char separator card does NOT trigger prechat_cards_moved_to_chat
  const tinyCard = { role: 'user', content: '----------' };
  const t0 = await processRequestTurn({
    scopeKey: 'v076-p2-1-tiny',
    currRawMessages: [
      ...pre,
      tinyCard,
      opening,
      { role: 'user', memo: 'u1', content: 'First player prompt' },
      ...post,
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 1 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 1000,
  });
  const t1 = await processRequestTurn({
    scopeKey: 'v076-p2-1-tiny',
    currRawMessages: [
      ...pre,
      opening,
      { role: 'user', memo: 'u1', content: 'First player prompt' },
      tinyCard,
      { role: 'assistant', memo: 'a1', content: 'Assistant turn one reply.' },
      { role: 'user', memo: 'u2', content: 'Second player prompt' },
      ...post,
    ],
    prevScopeState: t0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 3 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.notEqual(t1.reason, 'prechat_cards_moved_to_chat');

  // Negative control 2: card still present in preChat (duplicated, not moved) does NOT trigger
  const d1 = await processRequestTurn({
    scopeKey: 'v076-p2-1-dup',
    currRawMessages: [
      ...pre,
      ...cards,
      opening,
      { role: 'user', memo: 'u1', content: 'First player prompt' },
      ...cards,
      { role: 'assistant', memo: 'a1', content: 'Assistant turn one reply. '.repeat(20) },
      { role: 'user', memo: 'u2', content: 'Second player prompt' },
      ...post,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 3 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.notEqual(d1.reason, 'prechat_cards_moved_to_chat');
});

test('v0.7.6-M3/m2: moved preChat card triggers clean rebuild even when same-role replacement occupies its slot and reports fresh preChatCount', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_BASE_${i}: ` + 'Static instruction block. '.repeat(25),
  }));
  const movedCard = {
    role: 'user',
    content: 'MOVED_DEPTH_CARD: ' + 'Substantial world state card text. '.repeat(65),
  };
  const replacementCard = {
    role: 'user',
    content: 'NEW_LOREBOOK_SLOT: ' + 'Fresh replacement rule at same index. '.repeat(25),
  };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const post = [{ role: 'user', content: 'Final output directive' }];
  const opening = { role: 'assistant', removable: true, content: 'Opening greeting scene. '.repeat(12) };

  const r0 = await processRequestTurn({
    scopeKey: 'v076-m3',
    currRawMessages: [
      ...pre,
      movedCard,
      opening,
      { role: 'user', memo: 'u1', content: 'First player prompt' },
      ...post,
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 1 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v076-m3',
    currRawMessages: [
      ...pre,
      replacementCard,
      opening,
      { role: 'user', memo: 'u1', content: 'First player prompt' },
      movedCard,
      { role: 'assistant', memo: 'a1', content: 'Assistant reply one. '.repeat(20) },
      { role: 'user', memo: 'u2', content: 'Second player prompt' },
      ...post,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 3 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'prechat_cards_moved_to_chat');
  assert.equal(r1.diag.preChatMovedToChat?.count, 1);
  assert.equal(r1.diag.preChatCount, 9);
  assert.equal(r1.messages.filter((m) => m.content === movedCard.content).length, 1);
  assert.equal(r1.messages.filter((m) => m.content === replacementCard.content).length, 1);
});

test('v0.7.6-B1: anonymous chat with minor opening edit and moving depth card preserves assistant reply and avoids duplication', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Static system rule text. '.repeat(35),
  }));
  const openingBefore = 'The adventure begins... '.repeat(11) + ' [aging-tag-that-will-be-stripped] ' + 'Everyone was silent. '.repeat(23);
  const openingAfter = 'The adventure begins... '.repeat(11) + ' ' + 'Everyone was silent. '.repeat(23);
  const depth = { role: 'system', content: 'World lore ' + 'A large block of context. '.repeat(24) };
  const u1 = { role: 'user', removable: true, content: 'User turn 1 go on.' };
  const a1 = { role: 'assistant', removable: true, content: 'Assistant reply 1. ' + 'Scene description. '.repeat(21) };
  const u2 = { role: 'user', removable: true, content: 'User turn 2 go on.' };
  const a2 = { role: 'assistant', removable: true, content: 'Assistant reply 2. ' + 'Unique plot twist. '.repeat(21) };
  const u3 = { role: 'user', removable: true, content: 'User turn 3 go on.' };
  const a3 = { role: 'assistant', removable: true, content: 'Assistant reply 3. ' + 'Follow-up detail. '.repeat(21) };
  const u4 = { role: 'user', removable: true, content: 'User turn 4 go on.' };

  for (const post of [[], [{ role: 'user', content: 'Final output directive' }]]) {
    for (const action of ['ignore_keep_frozen', 'relocate_to_tail']) {
      const r0 = await processRequestTurn({
        scopeKey: `v076-b1-${post.length}-${action}`,
        currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingBefore }, u1, a1, depth, u2, ...post],
        prevScopeState: null,
        chatMessageIds: new Set(),
        chatMeta: { storeMessageCount: 4 },
        settings: { ...DEFAULT_SETTINGS },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ action }),
        nowMs: 1000,
      });
      const r1 = await processRequestTurn({
        scopeKey: `v076-b1-${post.length}-${action}`,
        currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, u1, a1, u2, a2, depth, u3, ...post],
        prevScopeState: r0.nextScopeState,
        chatMessageIds: new Set(),
        chatMeta: { storeMessageCount: 6 },
        settings: { ...DEFAULT_SETTINGS },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ action }),
        nowMs: 2000,
      });
      assert.equal(r1.diag.frontTrimmed, 0);
      assert.equal(r1.diag.anonOpeningMutated, true);
      assert.ok(r1.messages.some((m) => m.role === 'assistant' && m.content === a2.content));
      assert.equal(r1.messages.filter((m) => m.content === u2.content).length, 1);
      assert.equal(r1.messages.filter((m) => m.content === depth.content).length, 1);

      const r2 = await processRequestTurn({
        scopeKey: `v076-b1-${post.length}-${action}`,
        currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, u1, a1, u2, a2, u3, a3, depth, u4, ...post],
        prevScopeState: r1.nextScopeState,
        chatMessageIds: new Set(),
        chatMeta: { storeMessageCount: 8 },
        settings: { ...DEFAULT_SETTINGS },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ action }),
        nowMs: 3000,
      });
      assert.ok(r2.messages.some((m) => m.role === 'assistant' && m.content === a2.content));
      assert.equal(r2.messages.filter((m) => m.content === u2.content).length, 1);
      assert.equal(r2.messages.filter((m) => m.content === depth.content).length, 1);
    }
  }
});

test('v0.7.6-M1: split-window sliding after anon opening aging retains unabsorbed opening exactly once', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Static system rule text. '.repeat(30),
  }));
  const openingBefore = 'A'.repeat(247) + ' [aging-tag-that-will-be-stripped] ' + 'B'.repeat(492);
  const openingAfter = 'A'.repeat(247) + ' ' + 'B'.repeat(492);
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const post = [{ role: 'user', content: 'Final output directive' }];
  const u = (i) => ({ role: 'user', memo: `u${i}`, removable: true, content: `User turn ${i}` });
  const a = (i) => ({ role: 'assistant', memo: `a${i}`, removable: true, content: `Assistant reply ${i}. `.repeat(30) });

  for (const action of ['ignore_keep_frozen', 'relocate_to_tail']) {
    const r0 = await processRequestTurn({
      scopeKey: `v076-m1-${action}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingBefore }, u(1), a(1), u(2), ...post],
      prevScopeState: null,
      chatMessageIds: chatIds,
      chatMeta: { storeMessageCount: 3, allChatIds: chatIds, disabledChatIds: new Set() },
      settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `v076-m1-${action}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, u(1), a(1), u(2), a(2), u(3), ...post],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      chatMeta: { storeMessageCount: 5, allChatIds: chatIds, disabledChatIds: new Set() },
      settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 2000,
    });
    assert.equal(r1.diag.anonOpeningMutated, true);

    const r2 = await processRequestTurn({
      scopeKey: `v076-m1-${action}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, u(2), a(2), u(3), a(3), u(4), ...post],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      chatMeta: { storeMessageCount: 7, allChatIds: chatIds, disabledChatIds: new Set() },
      settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 3000,
    });
    assert.equal(r2.messages.filter((m) => m.role === 'assistant' && m.content === openingAfter).length, 1);
    assert.equal(r2.messages.some((m) => m.memo === 'u1' || m.memo === 'a1'), false);

    const r3 = await processRequestTurn({
      scopeKey: `v076-m1-${action}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, u(2), a(2), u(3), a(3), u(4), a(4), u(5), ...post],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      chatMeta: { storeMessageCount: 9, allChatIds: chatIds, disabledChatIds: new Set() },
      settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 4000,
    });
    assert.equal(r3.messages.filter((m) => m.role === 'assistant' && m.content === openingAfter).length, 1);
    assert.equal(r3.messages.some((m) => m.memo === 'u1' || m.memo === 'a1'), false);
  }
});

test('v0.7.6-M2: deleted memo-only historical user triggers past_chat_deleted even alongside minor anon opening aging', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Static system rule text. '.repeat(30),
  }));
  const openingBefore = 'A'.repeat(247) + ' [aging-tag-that-will-be-stripped] ' + 'B'.repeat(492);
  const openingAfter = 'A'.repeat(247) + ' ' + 'B'.repeat(492);
  const post = [{ role: 'user', content: 'Final output directive' }];
  // Memo-only historical user (NO removable: true)
  const u1 = { role: 'user', memo: 'u1', content: 'Deleted historical player turn secret' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'Assistant reply 1. '.repeat(20) };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'User turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'Assistant reply 2. '.repeat(20) };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'User turn 3' };
  const a3 = { role: 'assistant', memo: 'a3', removable: true, content: 'Assistant reply 3. '.repeat(20) };
  const u4 = { role: 'user', memo: 'u4', removable: true, content: 'User turn 4' };

  const prevIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const prevHashes = new Map([
    ['u1', hashText(u1.content)],
    ['u2', hashText(u2.content)],
    ['u3', hashText(u3.content)],
  ]);
  const r0 = await processRequestTurn({
    scopeKey: 'v076-m2',
    currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingBefore }, u1, a1, u2, a2, u3, ...post],
    prevScopeState: null,
    chatMessageIds: prevIds,
    chatMeta: {
      storeMessageCount: 5,
      allChatIds: prevIds,
      disabledChatIds: new Set(),
      chatIdToHash: prevHashes,
      chatIdToIndex: new Map([['u1', 0], ['a1', 1], ['u2', 2], ['a2', 3], ['u3', 4]]),
    },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 1000,
  });

  // Store deletes u1 while adding a3 and u4 (count 5 -> 6) and opening ages
  const currIds = new Set(['a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const currHashes = new Map([
    ['u2', hashText(u2.content)],
    ['u3', hashText(u3.content)],
    ['u4', hashText(u4.content)],
  ]);
  const r1 = await processRequestTurn({
    scopeKey: 'v076-m2',
    currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, a1, u2, a2, u3, a3, u4, ...post],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: currIds,
    chatMeta: {
      storeMessageCount: 6,
      allChatIds: currIds,
      disabledChatIds: new Set(),
      chatIdToHash: currHashes,
      chatIdToIndex: new Map([['a1', 0], ['u2', 1], ['a2', 2], ['u3', 3], ['a3', 4], ['u4', 5]]),
    },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'past_chat_deleted');
  assert.equal(r1.messages.some((m) => m.memo === 'u1' || m.content === u1.content), false);
});

test('v0.7.6-P2-2: minor in-place anon opening aging edit routes through diff + JEV instead of false frontTrim sliding window', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Static system rule text. '.repeat(30),
  }));
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const post = [{ role: 'user', content: 'Final output directive' }];
  const openingBefore =
    'A'.repeat(247) + ' [aging-tag-that-will-be-stripped] ' + 'B'.repeat(492);
  const openingAfter = 'A'.repeat(247) + ' ' + 'B'.repeat(492);
  const openingWholesale = 'Completely rewritten opening dialogue scene. '.repeat(18);

  const turn2Msgs = [
    ...pre,
    { role: 'assistant', removable: true, content: openingBefore },
    { role: 'user', memo: 'u1', content: 'User turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Assistant turn 1. '.repeat(40) },
    { role: 'user', memo: 'u2', content: 'User turn 2' },
    ...post,
  ];
  const turn3MinorMsgs = [
    ...pre,
    { role: 'assistant', removable: true, content: openingAfter },
    { role: 'user', memo: 'u1', content: 'User turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Assistant turn 1. '.repeat(40) },
    { role: 'user', memo: 'u2', content: 'User turn 2' },
    { role: 'assistant', memo: 'a2', content: 'Assistant turn 2. '.repeat(40) },
    { role: 'user', memo: 'u3', content: 'User turn 3' },
    ...post,
  ];
  const turn4Msgs = [
    ...pre,
    { role: 'assistant', removable: true, content: openingAfter },
    { role: 'user', memo: 'u1', content: 'User turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Assistant turn 1. '.repeat(40) },
    { role: 'user', memo: 'u2', content: 'User turn 2' },
    { role: 'assistant', memo: 'a2', content: 'Assistant turn 2. '.repeat(40) },
    { role: 'user', memo: 'u3', content: 'User turn 3' },
    { role: 'assistant', memo: 'a3', content: 'Assistant turn 3. '.repeat(40) },
    { role: 'user', memo: 'u4', content: 'User turn 4' },
    ...post,
  ];

  // Case A: JEV ignores aging noise -> stays frozen, no false frontTrim, Turn 4 hits fast_path
  const r2 = await processRequestTurn({
    scopeKey: 'v076-p2-2-ignore',
    currRawMessages: turn2Msgs,
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 3 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 1000,
  });
  const r3 = await processRequestTurn({
    scopeKey: 'v076-p2-2-ignore',
    currRawMessages: turn3MinorMsgs,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 5 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(r3.outcome, 'frozen_noise_ignored');
  assert.equal(r3.diag.frontTrimmed, 0);
  assert.equal(r3.diag.anonOpeningMutated, true);
  assert.equal(r3.prefixPreserved, true);
  assert.equal(r3.messages.some((m) => m.content === openingBefore), true);

  const r4 = await processRequestTurn({
    scopeKey: 'v076-p2-2-ignore',
    currRawMessages: turn4Msgs,
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 7 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 3000,
  });
  assert.equal(r4.outcome, 'fast_path');
  assert.equal(r4.reason, 'exact_prefix_match');
  assert.equal(r4.prefixPreserved, true);

  // Case B: JEV relocates meaningful small plot edit to delta tail while preserving prefix
  const r3Reloc = await processRequestTurn({
    scopeKey: 'v076-p2-2-reloc',
    currRawMessages: turn3MinorMsgs,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 5 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'relocate_to_tail' }),
    nowMs: 2000,
  });
  assert.equal(r3Reloc.outcome, 'relocated');
  assert.equal(r3Reloc.diag.frontTrimmed, 0);
  assert.equal(r3Reloc.diag.anonOpeningMutated, true);
  assert.equal(r3Reloc.prefixPreserved, true);

  // Negative control: wholesale opening rewrite (< 75% common prefix+suffix) still uses sliding window
  const turn3WholesaleMsgs = [
    ...pre,
    { role: 'assistant', removable: true, content: openingWholesale },
    { role: 'user', memo: 'u1', content: 'User turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Assistant turn 1. '.repeat(40) },
    { role: 'user', memo: 'u2', content: 'User turn 2' },
    { role: 'assistant', memo: 'a2', content: 'Assistant turn 2. '.repeat(40) },
    { role: 'user', memo: 'u3', content: 'User turn 3' },
    ...post,
  ];
  const rw = await processRequestTurn({
    scopeKey: 'v076-p2-2-wholesale',
    currRawMessages: turn3WholesaleMsgs,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: { storeMessageCount: 5 },
    settings: { ...DEFAULT_SETTINGS, maxChangeRatio: 0.9 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
    nowMs: 2000,
  });
  assert.equal(rw.reason, 'sliding_window_prechat_match');
  assert.equal(rw.diag.frontTrimmed, 1);
  assert.equal(rw.diag.anonOpeningMutated, undefined);
  assert.equal(rw.messages.filter((m) => m.content === openingWholesale).length, 1);
  assert.equal(rw.messages.filter((m) => m.content === openingBefore).length, 0);
});

test('v0.7.6-B2: delayed shifted-post detection declines mismatching frozen trim and preserves assistant reply without duplicating moving card', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const opening = { role: 'assistant', removable: true, content: 'Opening scene. '.repeat(25) };
  const depth = { role: 'system', content: 'World lore ' + 'A large block of context. '.repeat(24) };
  const u = (i) => ({ role: 'user', removable: true, content: `User turn ${i} go on.` });
  const a = (i) => ({
    role: 'assistant',
    removable: true,
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const chats = (n) => Array.from({ length: n * 2 - 1 }, (_, i) => (i % 2 ? a((i + 1) / 2) : u(1 + i / 2)));

  let r = null;
  for (let n = 2; n <= 5; n++) {
    const raw = [
      ...pre,
      opening,
      ...chats(n).slice(0, -1),
      depth,
      u(n),
      { role: 'user', content: `Current date: 2026-12-${n === 2 ? '21' : '22'}` },
    ];
    r = await processRequestTurn({
      scopeKey: 'v076-b2',
      currRawMessages: raw,
      prevScopeState: r?.nextScopeState || null,
      chatMessageIds: new Set(),
      chatMeta: { storeMessageCount: n * 2 - 1 },
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
      nowMs: n * 1000,
    });
    if (n >= 3) {
      assert.ok(r.messages.some((m) => m.role === 'assistant' && m.content === a(2).content));
    }
    if (n >= 4) {
      assert.ok(r.messages.some((m) => m.role === 'assistant' && m.content === a(3).content));
    }
    assert.equal(r.messages.filter((m) => m.content === depth.content).length, 1);
  }
});

test('v0.7.6-B3: marker-stripped NewChat fallback rejects anonOpeningMutated on aging turn and preserves aging-turn assistant reply without extra duplication', async () => {
  const pre = [
    ...Array.from({ length: 8 }, (_, i) => ({
      role: 'system',
      content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
    })),
    { role: 'system', memo: 'NewChat', content: '[Start a new chat]' },
  ];
  const opening = (aged) => ({
    role: 'assistant',
    content:
      'The adventure begins... '.repeat(11) +
      (aged ? ' ' : ' [aging-tag-that-will-be-stripped] ') +
      'Everyone was silent. '.repeat(23),
  });
  const depth = { role: 'system', content: 'World lore ' + 'A large block of context. '.repeat(24) };
  const u = (i) => ({ role: 'user', content: `User turn ${i} go on.` });
  const a = (i) => ({
    role: 'assistant',
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const chats = (n) => Array.from({ length: n * 2 - 1 }, (_, i) => (i % 2 ? a((i + 1) / 2) : u(1 + i / 2)));

  for (const action of ['ignore_keep_frozen', 'relocate_to_tail']) {
    let r = null;
    for (let n = 2; n <= 3; n++) {
      const raw = [...pre, opening(n > 2), ...chats(n).slice(0, -1), depth, u(n)];
      r = await processRequestTurn({
        scopeKey: `v076-b3-${action}`,
        currRawMessages: raw,
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: new Set(),
        chatMeta: { storeMessageCount: n * 2 - 1 },
        settings: { ...DEFAULT_SETTINGS },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ action }),
        nowMs: n * 1000,
      });
      if (n === 3) {
        assert.equal(r.diag.anonOpeningMutated, undefined);
        assert.equal(r.diag.frontTrimmed, 1);
        assert.equal(r.messages.filter((m) => m.role === 'assistant' && m.content === a(2).content).length, 1);
        assert.equal(r.messages.filter((m) => m.content === depth.content).length, 1);
      }
    }
  }
});

test('v0.7.6-M4: Continue after anon opening aging and split-window slide retains unabsorbed opening exactly once', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const openingBefore =
    'The adventure begins... '.repeat(11) +
    ' [aging-tag-that-will-be-stripped] ' +
    'Everyone was silent. '.repeat(23);
  const openingAfter = 'The adventure begins... '.repeat(11) + ' ' + 'Everyone was silent. '.repeat(23);
  const post = [{ role: 'user', content: 'Final output directive' }];
  const u = (i) => ({ role: 'user', memo: `u${i}`, removable: true, content: `User turn ${i} go on.` });
  const a = (i) => ({
    role: 'assistant',
    memo: `a${i}`,
    removable: true,
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const makeMeta = (list) => {
    const ids = new Set(list.map((m) => m.memo));
    return {
      ids,
      meta: {
        storeMessageCount: list.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToIndex: new Map(list.map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(list.map((m) => [m.memo, hashText(m.content)])),
      },
    };
  };

  for (const action of ['ignore_keep_frozen', 'relocate_to_tail']) {
    const c2 = [u(1), a(1), u(2)];
    const m2 = makeMeta(c2);
    const r0 = await processRequestTurn({
      scopeKey: `v076-m4-${action}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingBefore }, ...c2, ...post],
      prevScopeState: null,
      chatMessageIds: m2.ids,
      chatMeta: m2.meta,
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 1000,
    });

    const c3 = [u(1), a(1), u(2), a(2), u(3)];
    const m3 = makeMeta(c3);
    const r1 = await processRequestTurn({
      scopeKey: `v076-m4-${action}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, ...c3, ...post],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: m3.ids,
      chatMeta: m3.meta,
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 2000,
    });
    assert.equal(r1.diag.anonOpeningMutated, true);

    const cCont = [u(1), a(1), u(2), a(2), u(3), a(3)];
    const mCont = makeMeta(cCont);
    const rc = await processRequestTurn({
      scopeKey: `v076-m4-${action}`,
      currRawMessages: [
        ...pre,
        { role: 'assistant', removable: true, content: openingAfter },
        u(2),
        a(2),
        u(3),
        a(3),
        { role: 'user', content: CONTINUE_SENTINEL },
        ...post,
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: mCont.ids,
      chatMeta: { ...mCont.meta, lastActiveUserChatId: 'u3', lastActiveUserData: u(3).content },
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: 3000,
    });
    assert.equal(rc.outcome, 'continue_transient');
    assert.equal(
      rc.messages.filter((m) => m.role === 'assistant' && m.content === openingAfter).length,
      1
    );
    assert.equal(rc.messages.some((m) => m.memo === 'u1' || m.memo === 'a1'), false);
  }
});

test('v0.7.6-M5/m3: deleted historical assistant or user triggers past_chat_deleted with exact midDeleted=1 regardless of historyCutoffEnabled or removable', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const opening = (aged) => ({
    role: 'assistant',
    removable: true,
    content:
      'The adventure begins... '.repeat(11) +
      (aged ? ' ' : ' [aging-tag-that-will-be-stripped] ') +
      'Everyone was silent. '.repeat(23),
  });
  const post = [{ role: 'user', content: 'Final output directive' }];
  const u = (i, rem) => ({ role: 'user', memo: `u${i}`, removable: rem, content: `User turn ${i} go on.` });
  const a = (i, rem) => ({
    role: 'assistant',
    memo: `a${i}`,
    removable: rem,
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const chats = (n, rem) =>
    Array.from({ length: n * 2 - 1 }, (_, i) => (i % 2 ? a((i + 1) / 2, rem) : u(1 + i / 2, rem)));

  for (const historyCutoffEnabled of [true, false]) {
    for (const deleted of ['a1', 'u2']) {
      for (const rem of [true, false]) {
        const runTurn = (n, prev, drop) => {
          const all = chats(n, rem).filter((m) => m.memo !== drop);
          const ids = new Set(all.map((m) => m.memo));
          const store = {
            storeMessageCount: all.length,
            allChatIds: ids,
            disabledChatIds: new Set(),
            chatIdToIndex: new Map(all.map((m, i) => [m.memo, i])),
            chatIdToHash: new Map(all.map((m) => [m.memo, hashText(m.content)])),
          };
          return processRequestTurn({
            scopeKey: `v076-m5-${historyCutoffEnabled}-${deleted}-${rem}`,
            currRawMessages: [...pre, opening(Boolean(drop)), ...all, ...post],
            prevScopeState: prev?.nextScopeState || null,
            chatMessageIds: ids,
            liveChatMessageIds: ids,
            chatMeta: store,
            settings: { ...DEFAULT_SETTINGS, historyCutoffEnabled },
            apiKey: 'sk-or-v1-test',
            evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
            nowMs: n * 1000,
          });
        };
        const r0 = await runTurn(3, null, null);
        const r1 = await runTurn(4, r0, deleted);
        assert.equal(r1.outcome, 'auto_rebase');
        assert.equal(r1.reason, 'past_chat_deleted');
        assert.equal(r1.diag.midDeleted, 1);
        assert.equal(r1.messages.some((m) => m.memo === deleted), false);
        assert.equal(r1.nextScopeState.frozenSentPrefix.some((m) => m.memo === deleted), false);
      }
    }
  }
});

test('v0.7.6-B4: invalidated shifted-post suffix rebuilds cleanly without dropping previous user or depth card', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const opening = (aged) => ({
    role: 'assistant',
    removable: true,
    content:
      'The adventure begins... '.repeat(11) +
      (aged ? ' ' : ' [aging-tag-that-will-be-stripped] ') +
      'Everyone was silent. '.repeat(23),
  });
  const depth = { role: 'system', content: 'World lore ' + 'A large block of context. '.repeat(24) };
  const u = (i) => ({ role: 'user', removable: true, content: `User turn ${i} go on.` });
  const a = (i) => ({
    role: 'assistant',
    removable: true,
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const chats = (n) => Array.from({ length: n * 2 - 1 }, (_, i) => (i % 2 ? a((i + 1) / 2) : u(1 + i / 2)));

  for (const aged of [false, true]) {
    let r = null;
    for (let n = 2; n <= 5; n++) {
      const raw = [
        ...pre,
        opening(aged && n >= 4),
        ...chats(n).slice(0, -1),
        depth,
        u(n),
        { role: 'user', content: `Current date: 2026-12-${n < 4 ? '21' : '22'}` },
      ];
      r = await processRequestTurn({
        scopeKey: `v076-b4-${aged}`,
        currRawMessages: raw,
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: new Set(),
        chatMeta: { storeMessageCount: n * 2 - 1 },
        settings: { ...DEFAULT_SETTINGS },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
        nowMs: n * 1000,
      });
      if (n === 3) assert.equal(r.diag.shiftedPost, 3);
      if (n === 4) {
        assert.equal(r.outcome, 'auto_rebase');
        assert.equal(r.reason, 'shifted_post_invalidated');
      }
      assert.equal(r.messages.filter((m) => m.content === depth.content).length, 1);
      for (const m of chats(n)) {
        assert.equal(r.messages.filter((x) => x.content === m.content).length, 1);
      }
    }
  }
});

test('v0.7.6-M6: minor anon opening aging on Continue itself preserves transient state without committing sentinel or calling JEV', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const openingBefore =
    'The adventure begins... '.repeat(11) +
    ' [aging-tag-that-will-be-stripped] ' +
    'Everyone was silent. '.repeat(23);
  const openingAfter = 'The adventure begins... '.repeat(11) + ' ' + 'Everyone was silent. '.repeat(23);
  const u = (i) => ({ role: 'user', memo: `u${i}`, removable: true, content: `User turn ${i} go on.` });
  const a = (i) => ({
    role: 'assistant',
    memo: `a${i}`,
    removable: true,
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const makeMeta = (list) => {
    const ids = new Set(list.map((m) => m.memo));
    return {
      ids,
      meta: {
        storeMessageCount: list.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToIndex: new Map(list.map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(list.map((m) => [m.memo, hashText(m.content)])),
      },
    };
  };

  for (const post of [[], [{ role: 'user', content: 'Final output directive' }]]) {
    let jevCalls = 0;
    const c2 = [u(1), a(1), u(2)];
    const m2 = makeMeta(c2);
    const r0 = await processRequestTurn({
      scopeKey: `v076-m6-${post.length}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingBefore }, ...c2, ...post],
      prevScopeState: null,
      chatMessageIds: m2.ids,
      chatMeta: m2.meta,
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async (args) => {
        jevCalls += 1;
        return makeMockJev({ action: 'relocate_to_tail' })(args);
      },
      nowMs: 1000,
    });

    const cCont = [u(1), a(1), u(2), a(2)];
    const mCont = makeMeta(cCont);
    const rc = await processRequestTurn({
      scopeKey: `v076-m6-${post.length}`,
      currRawMessages: [
        ...pre,
        { role: 'assistant', removable: true, content: openingAfter },
        ...cCont,
        { role: 'user', content: CONTINUE_SENTINEL },
        ...post,
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: mCont.ids,
      chatMeta: { ...mCont.meta, lastActiveUserChatId: 'u2', lastActiveUserData: u(2).content },
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async (args) => {
        jevCalls += 1;
        return makeMockJev({ action: 'relocate_to_tail' })(args);
      },
      nowMs: 2000,
    });
    assert.equal(rc.outcome, 'continue_transient');
    assert.equal(rc.reason, 'continue_passthrough_unchanged_state');
    assert.equal(rc.nextScopeState, r0.nextScopeState);
    assert.equal(rc.nextScopeState.ledger.turns.length, 0);
    assert.equal(jevCalls, 0);
    assert.equal(rc.messages.filter((m) => m.content === openingAfter).length, 1);

    // Following ordinary turn processes cleanly from unchanged r0 state
    const c3 = [u(1), a(1), u(2), a(2), u(3)];
    const m3 = makeMeta(c3);
    const r2 = await processRequestTurn({
      scopeKey: `v076-m6-${post.length}`,
      currRawMessages: [...pre, { role: 'assistant', removable: true, content: openingAfter }, ...c3, ...post],
      prevScopeState: rc.nextScopeState,
      chatMessageIds: m3.ids,
      chatMeta: m3.meta,
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async (args) => {
        jevCalls += 1;
        return makeMockJev({ action: 'ignore_keep_frozen' })(args);
      },
      nowMs: 3000,
    });
    assert.equal(r2.outcome, 'frozen_noise_ignored');
    assert.equal(r2.diag.anonOpeningMutated, true);
    assert.equal(r2.messages.some((m) => m.content === CONTINUE_SENTINEL), false);
  }
});

test('v0.7.6-B5/M7: growing post-chat cards and Continue after shifted-post adoption preserve previous user and depth card', async () => {
  const pre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const opening = (aged) => ({
    role: 'assistant',
    removable: true,
    content:
      'The adventure begins... '.repeat(11) +
      (aged ? ' ' : ' [aging-tag-that-will-be-stripped] ') +
      'Everyone was silent. '.repeat(23),
  });
  const depth = { role: 'system', content: 'World lore ' + 'A large block of context. '.repeat(24) };
  const u = (i) => ({ role: 'user', removable: true, content: `User turn ${i} go on.` });
  const a = (i) => ({
    role: 'assistant',
    removable: true,
    content: `Assistant reply ${i}. ` + 'Scene depiction description. '.repeat(21),
  });
  const chats = (n) => Array.from({ length: n * 2 - 1 }, (_, i) => (i % 2 ? a((i + 1) / 2) : u(1 + i / 2)));

  // B5: two extra post-chat cards appear on n=4 while footer stays unchanged (with and without opening aging)
  for (const aged of [false, true]) {
    let r = null;
    for (let n = 2; n <= 5; n++) {
      const extras =
        n >= 4
          ? [
              { role: 'system', content: '[Memory] Previous scene summary.' },
              { role: 'user', content: '[Lore] New event rules.' },
            ]
          : [];
      const raw = [
        ...pre,
        opening(aged && n >= 4),
        ...chats(n).slice(0, -1),
        depth,
        u(n),
        ...extras,
        { role: 'user', content: 'Current date: 2026-12-21' },
      ];
      r = await processRequestTurn({
        scopeKey: `v076-b5-${aged}`,
        currRawMessages: raw,
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: new Set(),
        chatMeta: { storeMessageCount: n * 2 - 1 },
        settings: { ...DEFAULT_SETTINGS },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
        nowMs: n * 1000,
      });
      if (n === 3) assert.equal(r.diag.shiftedPost, 3);
      if (n === 4) {
        assert.equal(r.outcome, 'auto_rebase');
        assert.equal(r.reason, 'shifted_post_invalidated');
      }
      assert.equal(r.messages.filter((m) => m.content === depth.content).length, 1);
      for (const m of chats(n)) {
        assert.equal(r.messages.filter((x) => x.content === m.content).length, 1);
      }
    }
  }

  // M7: Continue after 3-msg shifted-post adoption falls back to unchanged-state passthrough retaining U3 and depth
  let jevCalls = 0;
  let prev = null;
  for (let n = 2; n <= 3; n++) {
    prev = await processRequestTurn({
      scopeKey: 'v076-m7',
      currRawMessages: [
        ...pre,
        opening(false),
        ...chats(n).slice(0, -1),
        depth,
        u(n),
        { role: 'user', content: 'Current date: 2026-12-21' },
      ],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: new Set(),
      chatMeta: { storeMessageCount: n * 2 - 1 },
      settings: { ...DEFAULT_SETTINGS },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async (args) => {
        jevCalls += 1;
        return makeMockJev({ action: 'ignore_keep_frozen' })(args);
      },
      nowMs: n * 1000,
    });
  }
  assert.equal(prev.diag.shiftedPost, 3);

  const rc = await processRequestTurn({
    scopeKey: 'v076-m7',
    currRawMessages: [
      ...pre,
      opening(false),
      ...chats(3).slice(0, -1),
      depth,
      u(3),
      a(3),
      { role: 'user', content: CONTINUE_SENTINEL },
      { role: 'user', content: 'Current date: 2026-12-21' },
    ],
    prevScopeState: prev.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 6 },
    settings: { ...DEFAULT_SETTINGS },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async (args) => {
      jevCalls += 1;
      return makeMockJev({ action: 'ignore_keep_frozen' })(args);
    },
    nowMs: 4000,
  });
  assert.equal(rc.outcome, 'continue_transient');
  assert.equal(rc.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rc.nextScopeState, prev.nextScopeState);
  assert.equal(jevCalls, 0);
  assert.equal(rc.messages.filter((m) => m.content === u(3).content).length, 1);
  assert.equal(rc.messages.filter((m) => m.content === depth.content).length, 1);
});

test('v0.7.13-P1-1: growingMarkerShift recovers verified memo-backed ledger turns and still rebases on unsafe changes', async () => {
  const sysBase = { role: 'system', content: 'World rules. '.repeat(120) };
  const status = (hp) => ({ role: 'system', content: `HP=${hp}\nLocation=Keep` });
  const m0 = { role: 'user', memo: 'm0', removable: true, content: 'Opening move.' };
  const a0 = { role: 'assistant', memo: 'a0', removable: true, content: 'Opening reply.' };
  const m1Text = 'Go north carefully past the watchtower.';
  const m2Text = 'Knock twice on the oak gate.';
  const m3Text = 'Ask the captain for the seal.';
  const m1 = { role: 'user', memo: 'm1', removable: true, content: m1Text };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'You reach the gate.' };
  const m2 = { role: 'user', memo: 'm2', removable: true, content: m2Text };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'The gate opens.' };
  const m3 = { role: 'user', memo: 'm3', removable: true, content: m3Text };

  const baseTexts = {
    m0: m0.content,
    a0: a0.content,
    m1: m1Text,
    a1: a1.content,
    m2: m2Text,
    a2: a2.content,
    m3: m3Text,
  };
  const makeMeta = (ids, hashes, disabled = new Set(), texts = baseTexts) => {
    const activeUserIds = ids.filter((id) => id.startsWith('m') && !disabled.has(id));
    const lastUid = activeUserIds.at(-1) || '';
    const storeTurnFingerprints = new Set(
      ids
        .filter((id) => !disabled.has(id) && typeof texts[id] === 'string' && texts[id].trim())
        .map(
          (id) =>
            `${id.startsWith('a') || id.startsWith('ra') ? 'assistant' : 'user'}\0${texts[id].trim()}`
        )
    );
    return {
      allChatIds: new Set(ids),
      storeMessageCount: ids.length,
      disabledChatIds: disabled,
      storeTurnFingerprints,
      chatIdToHash: new Map(
        Object.entries(hashes).filter(([id]) => ids.includes(id) && !disabled.has(id))
      ),
      chatIdToIndex: new Map(ids.map((id, i) => [id, i])),
      lastActiveUserData: texts[lastUid] || '',
      lastActiveUserChatId: lastUid,
    };
  };
  const baseHashes = {
    m0: hashText(m0.content),
    a0: hashText(a0.content),
    m1: hashText(m1Text),
    a1: hashText(a1.content),
    m2: hashText(m2Text),
    a2: hashText(a2.content),
    m3: hashText(m3Text),
  };
  const cfg = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    debugLogging: true,
  };
  const jev = makeMockJev({
    action: 'relocate_to_tail',
    boundaryLevel: 'L0_line',
    sourceCategory: 'status_tracker',
  });

  // 1) Plain user stripped memo across 3 turns (T1 -> T2 -> T3), verifying sourceDbHash carries recovery.
  const t0 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [sysBase, status(100), m0],
    prevScopeState: null,
    chatMessageIds: new Set(['m0']),
    chatMeta: makeMeta(['m0'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const t1 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [sysBase, status(90), m0, a0, m1],
    prevScopeState: t0.nextScopeState,
    chatMessageIds: new Set(['m0', 'a0', 'm1']),
    chatMeta: makeMeta(['m0', 'a0', 'm1'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(t1.outcome, 'relocated');
  assert.equal(t1.nextScopeState.ledger.turns[0].id, 'm1');
  assert.equal(t1.nextScopeState.ledger.turns[0].sourceDbHash, baseHashes.m1);

  const stripped = (m) => ({ role: m.role, content: m.content });
  const t2 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [sysBase, status(90), stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.notEqual(t2.outcome, 'auto_rebase');
  assert.equal(t2.prefixPreserved, true);
  assert.equal(t2.diag.growingMarkerShift, true);

  const t3 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [
      sysBase,
      status(80),
      stripped(m0),
      stripped(a0),
      stripped(m1),
      stripped(a1),
      stripped(m2),
      stripped(a2),
      m3,
    ],
    prevScopeState: t2.nextScopeState,
    chatMessageIds: new Set(['m3']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.notEqual(t3.outcome, 'auto_rebase');
  assert.equal(t3.prefixPreserved, true);
  assert.equal(t3.diag.growingMarkerShift, true);

  // 2) sendChatAsSystem stripped role:'system' variant recovers cleanly.
  const sysM1 = { role: 'system', memo: 'm1', removable: true, content: `User: ${m1Text}` };
  const sysHashes = { ...baseHashes, m1: hashText(sysM1.content) };
  const sysTexts = { ...baseTexts, m1: sysM1.content };
  const s0 = await processRequestTurn({
    scopeKey: 'p1-1-sys',
    currRawMessages: [sysBase, status(100), m0],
    prevScopeState: null,
    chatMessageIds: new Set(['m0']),
    chatMeta: makeMeta(['m0'], sysHashes, new Set(), sysTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const s1 = await processRequestTurn({
    scopeKey: 'p1-1-sys',
    currRawMessages: [sysBase, status(90), m0, a0, sysM1],
    prevScopeState: s0.nextScopeState,
    chatMessageIds: new Set(['m0', 'a0', 'm1']),
    chatMeta: makeMeta(['m0', 'a0', 'm1'], sysHashes, new Set(), sysTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(s1.outcome, 'relocated');
  const s2 = await processRequestTurn({
    scopeKey: 'p1-1-sys',
    currRawMessages: [sysBase, status(90), stripped(m0), stripped(a0), stripped(sysM1), stripped(a1), m2],
    prevScopeState: s1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], sysHashes, new Set(), sysTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.notEqual(s2.outcome, 'auto_rebase');
  assert.equal(s2.prefixPreserved, true);
  assert.equal(s2.diag.growingMarkerShift, true);

  // 2a-bis) Multi-turn sendChatAsSystem disabled turn (with earlier unmarked systemized sysM1 visible): MUST rebase as past_chat_deleted.
  const s3DisSys = await processRequestTurn({
    scopeKey: 'p1-1-sys',
    currRawMessages: [
      sysBase,
      status(90),
      stripped(sysM1),
      stripped(a1),
      stripped(a2),
      m3,
    ],
    prevScopeState: s2.nextScopeState,
    chatMessageIds: new Set(['m3']),
    chatMeta: makeMeta(
      ['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'],
      sysHashes,
      new Set(['m0', 'a0', 'm2']),
      sysTexts
    ),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(s3DisSys.outcome, 'auto_rebase');
  assert.equal(s3DisSys.reason, 'past_chat_deleted');
  assert.ok(s3DisSys.diag.midDeleted >= 1);

  // 2b) Pre-chat card added during growingMarkerShift (t1 -> t2 -> t3): no duplicated m1, a1 stays assistant, card relocated.
  const addedCard = { role: 'system', content: 'The active location is the tower.' };
  const t2CardAdd = await processRequestTurn({
    scopeKey: 'p1-1-card-add',
    currRawMessages: [sysBase, addedCard, status(90), stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(t2CardAdd.outcome, 'relocated');
  assert.equal(t2CardAdd.prefixPreserved, true);
  assert.equal(t2CardAdd.diag.growingMarkerShift, true);
  assert.equal(
    t2CardAdd.messages.filter((m) => typeof m.content === 'string' && m.content.includes(m1Text)).length,
    1
  );
  assert.equal(
    t2CardAdd.messages.some((m) => m.role === 'assistant' && m.content === a1.content),
    true
  );
  assert.ok(t2CardAdd.nextScopeState.ledger.turns.at(-1).text.includes('The active location is the tower.'));

  const t3CardAdd = await processRequestTurn({
    scopeKey: 'p1-1-card-add',
    currRawMessages: [
      sysBase,
      addedCard,
      status(90),
      stripped(m0),
      stripped(a0),
      stripped(m1),
      stripped(a1),
      stripped(m2),
      stripped(a2),
      m3,
    ],
    prevScopeState: t2CardAdd.nextScopeState,
    chatMessageIds: new Set(['m3']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.notEqual(t3CardAdd.outcome, 'auto_rebase');
  assert.equal(t3CardAdd.prefixPreserved, true);
  assert.equal(
    t3CardAdd.messages.filter((m) => typeof m.content === 'string' && m.content.includes(m1Text)).length,
    1
  );

  // 2c) Pre-chat card removed during growingMarkerShift (t1 -> t2): a1 stays assistant (never relocated into delta).
  const t2CardRm = await processRequestTurn({
    scopeKey: 'p1-1-card-rm',
    currRawMessages: [sysBase, stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.notEqual(t2CardRm.outcome, 'auto_rebase');
  assert.equal(t2CardRm.prefixPreserved, true);
  assert.equal(t2CardRm.diag.growingMarkerShift, true);
  assert.equal(
    t2CardRm.messages.some((m) => m.role === 'assistant' && m.content === a1.content),
    true
  );
  assert.equal(
    t2CardRm.nextScopeState.ledger.turns.some((t) => (t.text || '').includes(a1.content)),
    false
  );
  assert.equal(
    t2CardRm.messages.filter((m) => typeof m.content === 'string' && m.content.includes(m1Text)).length,
    1
  );

  // 2c-bis) Reroll after card-removal growingMarkerShift MUST preserve growingShiftHistoryStart and relocate cleanly.
  const m2Edited = { ...m2, content: 'Knock three times instead.' };
  const t2CardRmReroll = await processRequestTurn({
    scopeKey: 'p1-1-card-rm',
    currRawMessages: [sysBase, stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2Edited],
    prevScopeState: t2CardRm.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(
      ['m0', 'a0', 'm1', 'a1', 'm2'],
      { ...baseHashes, m2: hashText(m2Edited.content) },
      new Set(),
      { ...baseTexts, m2: m2Edited.content }
    ),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3500,
  });
  assert.equal(t2CardRmReroll.outcome, 'relocated');
  assert.equal(t2CardRmReroll.prefixPreserved, true);

  // 2d) Omitted short "Continue" turn with unrelated system prompt containing "Continue the story" MUST rebase.
  const m1Cont = { role: 'user', memo: 'm1', removable: true, content: 'Continue' };
  const contSys = { role: 'system', content: 'Always Continue the story vividly.' };
  const contHashes = { ...baseHashes, m1: hashText(m1Cont.content) };
  const contTexts = { ...baseTexts, m1: m1Cont.content };
  const c0 = await processRequestTurn({
    scopeKey: 'p1-1-continue',
    currRawMessages: [sysBase, contSys, status(100), m0],
    prevScopeState: null,
    chatMessageIds: new Set(['m0']),
    chatMeta: makeMeta(['m0'], contHashes, new Set(), contTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const c1 = await processRequestTurn({
    scopeKey: 'p1-1-continue',
    currRawMessages: [sysBase, contSys, status(90), m0, a0, m1Cont],
    prevScopeState: c0.nextScopeState,
    chatMessageIds: new Set(['m0', 'a0', 'm1']),
    chatMeta: makeMeta(['m0', 'a0', 'm1'], contHashes, new Set(), contTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(c1.outcome, 'relocated');
  const c2Omit = await processRequestTurn({
    scopeKey: 'p1-1-continue',
    currRawMessages: [sysBase, contSys, status(90), stripped(m0), stripped(a0), stripped(a1), m2],
    prevScopeState: c1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], contHashes, new Set(), contTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(c2Omit.outcome, 'auto_rebase');
  assert.equal(c2Omit.reason, 'ledger_turn_evicted');

  // 2e) Duplicate "Continue." turns (m0 & m1 identical): omitting m1 on t1->t2 AND t2->t3 MUST rebase.
  const dm0 = { role: 'user', memo: 'm0', removable: true, content: 'Continue.' };
  const dm1 = { role: 'user', memo: 'm1', removable: true, content: 'Continue.' };
  const dupHashes = { ...baseHashes, m0: hashText('Continue.'), m1: hashText('Continue.') };
  const dupTexts = { ...baseTexts, m0: 'Continue.', m1: 'Continue.' };
  const d0 = await processRequestTurn({
    scopeKey: 'p1-1-dup-cont',
    currRawMessages: [sysBase, status(100), dm0],
    prevScopeState: null,
    chatMessageIds: new Set(['m0']),
    chatMeta: makeMeta(['m0'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const d1 = await processRequestTurn({
    scopeKey: 'p1-1-dup-cont',
    currRawMessages: [sysBase, status(90), dm0, a0, dm1],
    prevScopeState: d0.nextScopeState,
    chatMessageIds: new Set(['m0', 'a0', 'm1']),
    chatMeta: makeMeta(['m0', 'a0', 'm1'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(d1.outcome, 'relocated');
  const d2Omit = await processRequestTurn({
    scopeKey: 'p1-1-dup-cont',
    currRawMessages: [sysBase, status(90), stripped(dm0), stripped(a0), stripped(a1), m2],
    prevScopeState: d1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(d2Omit.outcome, 'auto_rebase');
  assert.equal(d2Omit.reason, 'ledger_turn_evicted');
  const d2 = await processRequestTurn({
    scopeKey: 'p1-1-dup-cont',
    currRawMessages: [sysBase, status(90), stripped(dm0), stripped(a0), stripped(dm1), stripped(a1), m2],
    prevScopeState: d1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.notEqual(d2.outcome, 'auto_rebase');
  const d3Omit = await processRequestTurn({
    scopeKey: 'p1-1-dup-cont',
    currRawMessages: [
      sysBase,
      status(80),
      stripped(dm0),
      stripped(a0),
      stripped(a1),
      stripped(m2),
      stripped(a2),
      m3,
    ],
    prevScopeState: d2.nextScopeState,
    chatMessageIds: new Set(['m3']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(d3Omit.outcome, 'auto_rebase');
  assert.equal(d3Omit.reason, 'ledger_turn_evicted');

  // 2f) Single-marker repeated "Continue." baseline: clean append keeps exact_prefix_match, and omitting m1 rebases without duplicating a0.
  let repState = null;
  for (let n = 2; n <= 4; n++) {
    const repChat = Array.from({ length: n * 2 + 1 }, (_, i) =>
      i % 2
        ? { role: 'assistant', memo: `ra${i}`, removable: true, content: `Reply ${i}` }
        : { role: 'user', memo: `rm${i}`, removable: true, content: 'Continue.' }
    );
    const repIds = repChat.map((m) => m.memo);
    const repHashes = Object.fromEntries(repChat.map((m) => [m.memo, hashText(m.content)]));
    const repTexts = Object.fromEntries(repChat.map((m) => [m.memo, m.content]));
    const repRaw = [sysBase, ...repChat.slice(0, -1).map(stripped), repChat.at(-1)];
    const repRes = await processRequestTurn({
      scopeKey: 'p1-1-single-marker-rep',
      currRawMessages: repRaw,
      prevScopeState: repState,
      chatMessageIds: new Set([repChat.at(-1).memo]),
      chatMeta: makeMeta(repIds, repHashes, new Set(), repTexts),
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: n * 1000,
    });
    if (n === 2) {
      assert.equal(repRes.outcome, 'baseline_created');
    } else {
      assert.equal(repRes.outcome, 'fast_path');
      assert.equal(repRes.reason, 'exact_prefix_match');
      assert.equal(repRes.prefixPreserved, true);
    }
    repState = repRes.nextScopeState;
  }

  const smBase = await processRequestTurn({
    scopeKey: 'p1-1-single-marker-omit',
    currRawMessages: [sysBase, status(90), stripped(dm0), stripped(a0), dm1],
    prevScopeState: null,
    chatMessageIds: new Set(['m1']),
    chatMeta: makeMeta(['m0', 'a0', 'm1'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const smOmit = await processRequestTurn({
    scopeKey: 'p1-1-single-marker-omit',
    currRawMessages: [sysBase, status(90), stripped(dm0), stripped(a0), stripped(a1), m2],
    prevScopeState: smBase.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(smOmit.outcome, 'auto_rebase');
  assert.equal(
    smOmit.messages.filter((m) => m.content === a0.content).length,
    1
  );

  // 3) Negative cases: edited DB hash, disabled ID, deleted ID, and omitted text MUST still rebase.
  const t1NegCases = [
    {
      name: 'edited_hash',
      raw: [sysBase, status(90), stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2],
      meta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], { ...baseHashes, m1: hashText('edited content') }),
      reason: 'ledger_turn_evicted',
    },
    {
      name: 'disabled_id_from_t1',
      raw: [sysBase, status(90), stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2],
      meta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes, new Set(['m1'])),
      reason: 'past_chat_deleted',
    },
    {
      name: 'deleted_id_from_t1',
      raw: [sysBase, status(90), stripped(m0), stripped(a0), stripped(m1), stripped(a1), m2],
      meta: makeMeta(['m0', 'a0', 'a1', 'm2'], baseHashes),
      reason: 'past_chat_deleted',
    },
    {
      name: 'omitted_text',
      raw: [
        sysBase,
        status(90),
        stripped(m0),
        stripped(a0),
        { role: 'user', content: 'Completely unrelated pre-chat replacement text.' },
        stripped(a1),
        m2,
      ],
      meta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes),
      reason: 'ledger_turn_evicted',
    },
  ];
  for (const nc of t1NegCases) {
    const res = await processRequestTurn({
      scopeKey: 'p1-1-plain',
      currRawMessages: nc.raw,
      prevScopeState: t1.nextScopeState,
      chatMessageIds: new Set(['m2']),
      chatMeta: nc.meta,
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    assert.equal(res.outcome, 'auto_rebase', nc.name);
    assert.equal(res.reason, nc.reason, nc.name);
  }

  // Branch from t2 (m1 already stripped, m2 alive -> growingMarkerShift === true on T3):
  // disabling or deleting m1 directly hits evaluatePreJevEpochReset's memo recovery guard.
  const t3Raw = [
    sysBase,
    status(80),
    stripped(m0),
    stripped(a0),
    stripped(m1),
    stripped(a1),
    stripped(m2),
    stripped(a2),
    m3,
  ];
  for (const nc of [
    {
      name: 'disabled_id_on_growing_shift',
      meta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], baseHashes, new Set(['m1'])),
    },
    {
      name: 'deleted_id_on_growing_shift',
      meta: makeMeta(['m0', 'a0', 'a1', 'm2', 'a2', 'm3'], baseHashes),
    },
  ]) {
    const res = await processRequestTurn({
      scopeKey: 'p1-1-plain',
      currRawMessages: t3Raw,
      prevScopeState: t2.nextScopeState,
      chatMessageIds: new Set(['m3']),
      chatMeta: nc.meta,
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: 4000,
    });
    assert.equal(res.outcome, 'auto_rebase', nc.name);
    assert.equal(res.reason, 'ledger_turn_evicted', nc.name);
  }

  // 4) Mid-window disabled turn WITH production chatIdToIndex MUST rebase as past_chat_deleted.
  const midDisT2 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [sysBase, status(90), stripped(m0), stripped(a0), stripped(a1), m2],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes, new Set(['m1'])),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(midDisT2.outcome, 'auto_rebase');
  assert.equal(midDisT2.reason, 'past_chat_deleted');
  assert.ok(midDisT2.diag.midDeleted >= 1);

  const midDisT3 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [
      sysBase,
      status(80),
      stripped(m0),
      stripped(a0),
      stripped(m1),
      stripped(a1),
      stripped(a2),
      m3,
    ],
    prevScopeState: t2.nextScopeState,
    chatMessageIds: new Set(['m3']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], baseHashes, new Set(['m2'])),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(midDisT3.outcome, 'auto_rebase');
  assert.equal(midDisT3.reason, 'past_chat_deleted');
  assert.ok(midDisT3.diag.midDeleted >= 1);

  // 5) Legitimate HypaMemory / allBefore prefix disable WITH production chatIdToIndex stays sliding window.
  const prefixDisT2 = await processRequestTurn({
    scopeKey: 'p1-1-plain',
    currRawMessages: [sysBase, status(90), stripped(a1), stripped(m2), stripped(a2), m3],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(['m3']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], baseHashes, new Set(['m0', 'a0', 'm1'])),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(prefixDisT2.outcome, 'relocated');
  assert.equal(prefixDisT2.reason, 'jev_relocated_sliding_window');
  assert.equal(prefixDisT2.diag.frontTrimmed, 3);
  assert.equal(prefixDisT2.diag.midDeleted, 0);

  // 6) Partially surviving markers: disabled turn before firstSurvivingPos while older unmarked dialogue remains visible MUST rebase.
  const t2Partial = await processRequestTurn({
    scopeKey: 'p1-1-partial-strip',
    currRawMessages: [sysBase, status(90), stripped(m0), stripped(a0), m1, a1, m2],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(['m1', 'a1', 'm2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.notEqual(t2Partial.outcome, 'auto_rebase');
  const t3Partial = await processRequestTurn({
    scopeKey: 'p1-1-partial-strip',
    currRawMessages: [sysBase, status(90), stripped(m0), stripped(a0), a1, m2, a2, m3],
    prevScopeState: t2Partial.nextScopeState,
    chatMessageIds: new Set(['a1', 'm2', 'a2', 'm3']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2', 'a2', 'm3'], baseHashes, new Set(['m1'])),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(t3Partial.outcome, 'auto_rebase');
  assert.equal(t3Partial.reason, 'past_chat_deleted');
  assert.ok(t3Partial.diag.midDeleted >= 1);

  const t3PartialDel = await processRequestTurn({
    scopeKey: 'p1-1-partial-strip',
    currRawMessages: [sysBase, status(90), stripped(m0), stripped(a0), a1, m2, a2, m3],
    prevScopeState: t2Partial.nextScopeState,
    chatMessageIds: new Set(['a1', 'm2', 'a2', 'm3']),
    chatMeta: makeMeta(['m0', 'a0', 'a1', 'm2', 'a2', 'm3'], baseHashes),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(t3PartialDel.outcome, 'auto_rebase');
  assert.equal(t3PartialDel.reason, 'past_chat_deleted');
  assert.ok(t3PartialDel.diag.midDeleted >= 1);

  // 7) Dynamic user-role pre-chat cards immediately before stripped dialogue MUST NOT cause false context_window_shifted rebases.
  const fullSeq = [m0, a0, m1, a1, m2, a2, m3];
  const fullIds = fullSeq.map((m) => m.memo);
  const cardVariants = [
    {
      scopeKey: 'p1-1-user-hypa-card',
      card: (day) => ({ role: 'user', memo: 'hypaMemory', content: `Summary day ${day}` }),
    },
    {
      scopeKey: 'p1-1-user-lore-card',
      card: (day) => ({ role: 'user', content: `Lorebook\n<Status>\nDay: ${day}\n</Status>\nTail` }),
    },
  ];
  for (const cv of cardVariants) {
    let prevCardState = null;
    for (let turn = 1; turn <= 3; turn++) {
      const chat = fullSeq.slice(0, turn * 2 + 1);
      const ids = fullIds.slice(0, turn * 2 + 1);
      const raw = [sysBase, cv.card(turn), ...chat.slice(0, -1).map(stripped), chat.at(-1)];
      const res = await processRequestTurn({
        scopeKey: cv.scopeKey,
        currRawMessages: raw,
        prevScopeState: prevCardState,
        chatMessageIds: new Set([chat.at(-1).memo]),
        chatMeta: makeMeta(ids, baseHashes, new Set(), baseTexts),
        settings: cfg,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: jev,
        nowMs: turn * 1000,
      });
      if (turn === 1) {
        assert.equal(res.outcome, 'baseline_created', cv.scopeKey);
      } else {
        assert.equal(res.outcome, 'relocated', `${cv.scopeKey} turn ${turn}: ${res.reason}`);
        assert.equal(res.prefixPreserved, true, `${cv.scopeKey} turn ${turn}`);
      }
      prevCardState = res.nextScopeState;
    }
  }

  // Omitting an earlier duplicate "Continue." after a changing unmarked user-role card MUST still rebase cleanly without duplicating a0.
  const loreCard = (day) => ({ role: 'user', content: `Lorebook\n<Status>\nDay: ${day}\n</Status>\nTail` });
  const smCardBase = await processRequestTurn({
    scopeKey: 'p1-1-user-card-omit',
    currRawMessages: [sysBase, loreCard(1), stripped(dm0), stripped(a0), dm1],
    prevScopeState: null,
    chatMessageIds: new Set(['m1']),
    chatMeta: makeMeta(['m0', 'a0', 'm1'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const smCardOmit = await processRequestTurn({
    scopeKey: 'p1-1-user-card-omit',
    currRawMessages: [sysBase, loreCard(2), stripped(dm0), stripped(a0), stripped(a1), m2],
    prevScopeState: smCardBase.nextScopeState,
    chatMessageIds: new Set(['m2']),
    chatMeta: makeMeta(['m0', 'a0', 'm1', 'a1', 'm2'], dupHashes, new Set(), dupTexts),
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(smCardOmit.outcome, 'auto_rebase');
  assert.equal(smCardOmit.messages.filter((m) => m.content === a0.content).length, 1);
});

test('v0.7.13-P2-1: budget-aware lossless memory_summary tightening prefers L1_paragraph, falls back to L0_line, and rolls back on unsafe/impossible cases', async () => {
  const fillerTop = Array.from({ length: 130 }, (_, i) => `Archive entry ${i}: quiet market day in the capital.`).join('\n');
  const fillerBot = Array.from({ length: 130 }, (_, i) => `Archive note ${i}: harbor taxes stayed unchanged.`).join('\n');
  const paraContext =
    `${'Paragraph context line A. '.repeat(23)}\n${'Paragraph context line B. '.repeat(23)}`;
  const changedLine = (loc) => `Current location: ${loc}. ${'Detail record note. '.repeat(72)}`;
  const makeMem = (loc) =>
    `<memory>\n${fillerTop}\n\n${paraContext}\n${changedLine(loc)}\n\n${fillerBot}\n</memory>`;

  const baseSys = { role: 'system', content: 'Narrator instructions. '.repeat(120) };
  const c0 = { role: 'user', memo: 'c0', removable: true, content: 'Start.' };
  const a0 = { role: 'assistant', memo: 'a0', removable: true, content: 'Started.' };
  const c1 = { role: 'user', memo: 'c1', removable: true, content: 'Travel onward.' };
  const ids0 = new Set(['c0']);
  const ids1 = new Set(['c0', 'a0', 'c1']);

  const runPair = async ({ maxDeltaTokens, sourceCategory = 'memory_summary', severeContradiction = false }) => {
    const cfg = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      adaptiveTailRefinement: false,
      debugLogging: true,
      maxDeltaTokens,
    };
    const jev = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.9,
        boundaryLevel: 'L2_section',
        boundaryConfidence: 0.9,
        sourceCategory,
        sourceConfidence: 0.9,
        contradictionProb: severeContradiction ? 0.95 : 0.05,
        strongOverrideWarning: severeContradiction,
        severeContradiction,
        priorityScore: 1,
      })),
      raw: {},
      model: 'mock-jev',
      provider: 'openrouter',
      latencyMs: 5,
      inputTokens: 100,
      costUsd: 0,
    });
    const r0 = await processRequestTurn({
      scopeKey: `p2-1-${maxDeltaTokens}-${sourceCategory}-${severeContradiction}`,
      currRawMessages: [baseSys, { role: 'system', content: makeMem('Silverwood Keep') }, c0],
      prevScopeState: null,
      chatMessageIds: ids0,
      chatMeta: { storeMessageCount: 1, allChatIds: ids0, disabledChatIds: new Set() },
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    return processRequestTurn({
      scopeKey: `p2-1-${maxDeltaTokens}-${sourceCategory}-${severeContradiction}`,
      currRawMessages: [baseSys, { role: 'system', content: makeMem('Ironhaven Port') }, c0, a0, c1],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: ids1,
      chatMeta: { storeMessageCount: 3, allChatIds: ids1, disabledChatIds: new Set() },
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
  };

  // A) Fits with L1_paragraph -> prefers paragraph over bare L0_line.
  const rPara = await runPair({ maxDeltaTokens: 1200 });
  assert.equal(rPara.outcome, 'relocated');
  assert.equal(rPara.prefixPreserved, true);
  assert.equal(rPara.diag.budgetTightenedCount, 1);
  const paraDeltaText = rPara.nextScopeState.ledger.turns[0].text;
  assert.ok(paraDeltaText.includes('Paragraph context line A.'));
  assert.ok(paraDeltaText.includes('Current location: Ironhaven Port'));

  // B) Tighter budget where L1_paragraph does not fit -> falls back to L0_line.
  const rLine = await runPair({ maxDeltaTokens: 650 });
  assert.equal(rLine.outcome, 'relocated');
  assert.equal(rLine.prefixPreserved, true);
  assert.equal(rLine.diag.budgetTightenedCount, 1);
  const lineDeltaText = rLine.nextScopeState.ledger.turns[0].text;
  assert.equal(lineDeltaText.includes('Paragraph context line A.'), false);
  assert.ok(lineDeltaText.includes('Current location: Ironhaven Port'));

  // C) severeContradiction must NOT be tightened.
  const rSevere = await runPair({ maxDeltaTokens: 1200, severeContradiction: true });
  assert.equal(rSevere.outcome, 'auto_rebase');
  assert.equal(rSevere.reason, 'delta_tokens_limit_projected');
  assert.equal(rSevere.diag.budgetTightenedCount, undefined);

  // D) Non-memory_summary must NOT be tightened.
  const rDir = await runPair({ maxDeltaTokens: 1200, sourceCategory: 'system_directive' });
  assert.equal(rDir.outcome, 'auto_rebase');
  assert.equal(rDir.reason, 'delta_tokens_limit_projected');
  assert.equal(rDir.diag.budgetTightenedCount, undefined);

  // E) Even L0_line exceeds ceiling -> rolls back cleanly to original L2_section and records oversizedMinTok.
  const rImpossible = await runPair({ maxDeltaTokens: 300 });
  assert.equal(rImpossible.outcome, 'auto_rebase');
  assert.equal(rImpossible.reason, 'delta_tokens_limit_projected');
  assert.equal(rImpossible.diag.budgetTightenedCount, undefined);
  assert.equal(rImpossible.diag.budgetTightenDiag?.stop, 'insufficient_savings');
  assert.ok(rImpossible.diag.oversizedMinTok > 0);
  assert.ok(rImpossible.diag.maxBlockTok >= 4000);

  // Helper for F–I tests.
  const runMemTurn = async ({ scopeKey, prev, memContent, turnIdx, maxDeltaTokens, pickLevel }) => {
    const turns = [
      c0,
      a0,
      c1,
      { role: 'assistant', memo: 'a1', removable: true, content: 'Arrived.' },
      { role: 'user', memo: 'c2', removable: true, content: 'Look around.' },
      { role: 'assistant', memo: 'a2', removable: true, content: 'Quiet.' },
      { role: 'user', memo: 'c3', removable: true, content: 'Head east.' },
    ];
    const chat = turns.slice(0, turnIdx * 2 + 1);
    const ids = new Set(chat.map((m) => m.memo));
    const cfg = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      adaptiveTailRefinement: false,
      debugLogging: true,
      maxDeltaTokens,
    };
    const jev = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h, i) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.9,
        boundaryLevel: typeof pickLevel === 'function' ? pickLevel(h, i) : pickLevel || 'L2_section',
        boundaryConfidence: 0.9,
        sourceCategory: 'memory_summary',
        sourceConfidence: 0.9,
        contradictionProb: 0.05,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1,
      })),
      raw: {},
      model: 'mock-jev',
      provider: 'openrouter',
      latencyMs: 5,
      inputTokens: 100,
      costUsd: 0,
    });
    return processRequestTurn({
      scopeKey,
      currRawMessages: [baseSys, { role: 'system', content: memContent }, ...chat],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: ids,
      chatMeta: { storeMessageCount: chat.length, allChatIds: ids, disabledChatIds: new Set() },
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: (turnIdx + 1) * 1000,
    });
  };

  // F) Dual <memory> sections (same turn): Elara oversized L2_section + Tobias L0_line with identical "Current location:" label.
  const dualMem = (elaraLoc, tobiasLoc) =>
    `<memory>\nCharacter: Elara\n${fillerTop}\n\n${paraContext}\n${changedLine(elaraLoc)}\n\n${fillerBot}\n</memory>\n\n<memory>\nCharacter: Tobias\n\nCurrent location: ${tobiasLoc}.\n\nRecent activity: Resting.\n</memory>`;
  const f0 = await runMemTurn({
    scopeKey: 'p2-1-dual-same',
    prev: null,
    memContent: dualMem('Silverwood Keep', 'Harbor'),
    turnIdx: 0,
    maxDeltaTokens: 720,
  });
  const f1 = await runMemTurn({
    scopeKey: 'p2-1-dual-same',
    prev: f0,
    memContent: dualMem('Ironhaven Port', 'Crown Plaza'),
    turnIdx: 1,
    maxDeltaTokens: 720,
    pickLevel: (h, i) => (i ? 'L0_line' : 'L2_section'),
  });
  assert.equal(f1.outcome, 'relocated');
  assert.equal(f1.diag.budgetTightenedCount, 1);
  assert.equal(f1.messages.some((m) => typeof m.content === 'string' && m.content.includes('Ironhaven Port')), true);
  assert.equal(f1.messages.some((m) => typeof m.content === 'string' && m.content.includes('Crown Plaza')), true);
  const f1Items = f1.nextScopeState.ledger.turns.at(-1).items;
  assert.equal(new Set(f1Items.map((it) => it.key)).size, f1Items.length);
  assert.equal(validateLedgerIntegrity(f1.nextScopeState.ledger, null).valid, true);

  // G) Dual <memory> sections (multi-turn supersedes): Elara tightening does NOT supersede Tobias's T1-1, and Turn 3 updates Elara's T2-1.
  const g0 = await runMemTurn({
    scopeKey: 'p2-1-dual-multi',
    prev: null,
    memContent: dualMem('Silverwood Keep', 'Harbor'),
    turnIdx: 0,
    maxDeltaTokens: 720,
  });
  const g1 = await runMemTurn({
    scopeKey: 'p2-1-dual-multi',
    prev: g0,
    memContent: dualMem('Silverwood Keep', 'Crown Plaza'),
    turnIdx: 1,
    maxDeltaTokens: 720,
    pickLevel: () => 'L0_line',
  });
  assert.equal(g1.outcome, 'relocated');
  assert.equal(g1.nextScopeState.ledger.turns.at(-1).items[0].contentLabel, 'T1-1');
  const g2 = await runMemTurn({
    scopeKey: 'p2-1-dual-multi',
    prev: g1,
    memContent: dualMem('Ironhaven Port', 'Crown Plaza'),
    turnIdx: 2,
    maxDeltaTokens: 720,
    pickLevel: () => 'L2_section',
  });
  assert.equal(g2.outcome, 'relocated');
  assert.equal(g2.diag.budgetTightenedCount, 1);
  const g2Item = g2.nextScopeState.ledger.turns.at(-1).items[0];
  assert.equal(g2Item.contentLabel, 'T2-1');
  assert.equal(g2Item.mode, 'full');
  assert.equal(g2Item.replaces, undefined);
  const g3 = await runMemTurn({
    scopeKey: 'p2-1-dual-multi',
    prev: g2,
    memContent: dualMem('Faraway', 'Crown Plaza'),
    turnIdx: 3,
    maxDeltaTokens: 1300,
    pickLevel: () => 'L2_section',
  });
  assert.equal(g3.outcome, 'relocated');
  const g3Item = g3.nextScopeState.ledger.turns.at(-1).items[0];
  assert.equal(g3Item.contentLabel, 'T3-1');
  assert.equal(g3Item.mode, 'update');
  assert.equal(g3Item.replaces, 'T2-1');
  assert.equal(validateLedgerIntegrity(g3.nextScopeState.ledger, null).valid, true);

  // H) Foreign replaces rollback guard: Tobias first (secIdx=0), Elara oversized second (secIdx=1); removing Tobias shifts Elara to secIdx=0 and MUST roll back through delta_tokens_limit_projected.
  const tobiasFirstDual = (tobiasLoc, elaraLoc) =>
    `<memory>\nCharacter: Tobias\n\nCurrent location: ${tobiasLoc}.\n\nRecent activity: Resting.\n</memory>\n\n<memory>\nCharacter: Elara\n${fillerTop}\n\n${paraContext}\n${changedLine(elaraLoc)}\n\n${fillerBot}\n</memory>`;
  const elaraOnly = (elaraLoc) =>
    `<memory>\nCharacter: Elara\n${fillerTop}\n\n${paraContext}\n${changedLine(elaraLoc)}\n\n${fillerBot}\n</memory>`;
  const h0 = await runMemTurn({
    scopeKey: 'p2-1-foreign-replaces',
    prev: null,
    memContent: tobiasFirstDual('Harbor', 'Silverwood Keep'),
    turnIdx: 0,
    maxDeltaTokens: 720,
  });
  const h1 = await runMemTurn({
    scopeKey: 'p2-1-foreign-replaces',
    prev: h0,
    memContent: tobiasFirstDual('Crown Plaza', 'Silverwood Keep'),
    turnIdx: 1,
    maxDeltaTokens: 720,
    pickLevel: () => 'L0_line',
  });
  assert.equal(h1.outcome, 'relocated');
  assert.equal(h1.nextScopeState.ledger.turns.at(-1).items[0].contentLabel, 'T1-1');
  const h2 = await runMemTurn({
    scopeKey: 'p2-1-foreign-replaces',
    prev: h1,
    memContent: elaraOnly('Ironhaven Port'),
    turnIdx: 2,
    maxDeltaTokens: 850,
    pickLevel: () => 'L2_section',
  });
  assert.equal(h2.outcome, 'auto_rebase');
  assert.equal(h2.reason, 'delta_tokens_limit_projected');
  assert.equal(h2.diag.budgetTightenedCount, undefined);
  assert.equal(h2.diag.budgetTightenDiag?.stop, 'unsafe');
  assert.equal(h2.diag.budgetTightenDiag?.safetyReason, 'replace_mismatch');
  const h2Turns = h2.nextScopeState.ledger.turns;
  const wrongSupersedes = h2Turns.some((t) =>
    (t.items || []).some(
      (it) => it.replaces === 'T1-1' && typeof it.text === 'string' && it.text.includes('Ironhaven Port')
    )
  );
  assert.equal(wrongSupersedes, false);

  // I) Two separated hunks inside ONE oversized <memory> section both selecting L2_section tighten iteratively and fit within 1500 tok.
  const twoHunkMem = (loc, weather) =>
    `<memory>\n${fillerTop}\n\n${paraContext}\n${changedLine(loc)}\n\n${fillerBot}\n\nWeather: ${weather}. ${'The current temperature is mild. '.repeat(47)}\n</memory>`;
  const i0 = await runMemTurn({
    scopeKey: 'p2-1-two-hunks',
    prev: null,
    memContent: twoHunkMem('Silverwood Keep', 'warm'),
    turnIdx: 0,
    maxDeltaTokens: 1500,
  });
  const i1 = await runMemTurn({
    scopeKey: 'p2-1-two-hunks',
    prev: i0,
    memContent: twoHunkMem('Ironhaven Port', 'snowing'),
    turnIdx: 1,
    maxDeltaTokens: 1500,
    pickLevel: () => 'L2_section',
  });
  assert.equal(i1.outcome, 'relocated');
  assert.equal(i1.diag.budgetTightenedCount, 2);
  assert.ok(i1.diag.projectedDeltaTok <= 1500);
  assert.equal(i1.messages.some((m) => typeof m.content === 'string' && m.content.includes('Ironhaven Port')), true);
  assert.equal(i1.messages.some((m) => typeof m.content === 'string' && m.content.includes('snowing')), true);
  assert.equal(validateLedgerIntegrity(i1.nextScopeState.ledger, null).valid, true);
});

test('Stage 1-A: formatDeltaMarkdown compacts wrapper and removes redundant heading metadata while preserving semantics', () => {
  const md = formatDeltaMarkdown(3, [
    {
      mode: 'update',
      contentLabel: 'T3-1',
      replaces: 'T1-1',
      sourceCategory: 'status_tracker',
      sourceLabel: '상태창 · 출처: `<status>`',
      plainOrigin: '<status>',
      priority: 1,
      strongOverrideWarning: true,
      text: 'HP: 60/100',
    },
    {
      mode: 'full',
      contentLabel: 'T3-2',
      sourceCategory: 'lorebook',
      sourceLabel: '로어북 · 출처: `Cave`',
      plainOrigin: 'Cave',
      priority: 0.5,
      strongOverrideWarning: false,
      text: 'Cold cavern.',
    },
    {
      mode: 'ref',
      contentLabel: 'T2-1',
      shortLabel: '기억 · 요약',
    },
  ]);

  assert.ok(md.includes('<turn_context_updates turn="3" authority="latest_overrides_earlier">'));
  assert.ok(md.includes('> System reference (not user speech): newly active or updated context relocated for caching.'));
  assert.ok(md.includes('> Entries with `supersedes` replace the referenced earlier entry.'));
  assert.ok(md.includes('id="T3-1" category="status_tracker" origin="&lt;status&gt;" priority="normal" supersedes="T1-1" conflict_override="true"'));
  assert.ok(md.includes('### [상태창 · 출처: `<status>`] (override)'));
  assert.ok(md.includes('### [로어북 · 출처: `Cave`]\n'));
  assert.ok(!md.includes('`ref: T3-1`'));
  assert.ok(!md.includes('`supersedes: T1-1`'));
  assert.ok(md.includes('<retained_references>\nStill active (unchanged): `T2-1` (기억 · 요약)\n</retained_references>'));
  assert.ok(md.includes('</turn_context_updates>'));
});

test('Stage 1-B: evaluatePostJevEpochReset and validateTailPlan expose zero-PII diagnostic reasons', () => {
  const rebase = evaluatePostJevEpochReset(
    [{ id: 'msg_1_hunk_0', changeKind: 'modified', prefixShare: 0.12345 }],
    [{ action: 'rebase_reset', sourceCategory: 'system_directive', actionConfidence: 0.716, contradictionProb: 0.614 }],
    DEFAULT_SETTINGS
  );
  assert.equal(rebase.shouldReset, true);
  assert.equal(rebase.reason, 'jev_rebase_reset');
  assert.deepEqual(rebase.diag, {
    hunkId: 'msg_1_hunk_0',
    source: 'system_directive',
    changeKind: 'modified',
    actionConf: 0.72,
    contradiction: 0.61,
    prefixShare: 0.1235,
  });

  const severe = evaluatePostJevEpochReset(
    [{ id: 'a', prefixShare: 0.05 }, { id: 'b', prefixShare: 0.06 }],
    [
      { action: 'relocate_to_tail', severeContradiction: true },
      { action: 'relocate_to_tail', severeContradiction: true },
    ],
    DEFAULT_SETTINGS
  );
  assert.equal(severe.reason, 'jev_severe_contradiction');
  assert.deepEqual(severe.diag, { severeCount: 2, rebaseShare: 0.11 });

  const d1 = {};
  assert.equal(validateTailPlan(null, [], 0, null, d1), false);
  assert.equal(d1.reason, 'invalid_args');

  const d2 = {};
  const plan = {
    version: 1,
    postCount: 2,
    slots: [
      {
        slotIdx: 0,
        negOffset: 2,
        role: 'system',
        action: 'freeze_base_and_diff',
        signature: { headText: '[Memory] old unique header block text', chars: 1200 },
      },
    ],
  };
  const raw = [
    { role: 'system', content: 'Root rules' },
    { role: 'user', content: 'Hello', memo: 'u1', removable: true },
    { role: 'system', content: '[Memory] old unique header block text', cachePoint: true },
    { role: 'user', content: 'Footer' },
  ];
  assert.equal(validateTailPlan(plan, raw, 2, { chatMessageIds: new Set(['u1']) }, d2), false);
  assert.equal(d2.reason, 'cache_breakpoint_added');

  const d3 = {};
  const rawRole = [...raw.slice(0, 2), { role: 'user', content: '[Memory] old unique header block text' }, raw[3]];
  assert.equal(validateTailPlan(plan, rawRole, 2, { chatMessageIds: new Set(['u1']) }, d3), false);
  assert.equal(d3.reason, 'role_changed');
});

test('Stage 2-A: resolveEffectiveMaxDeltaTokens grants bounded +20% headroom only on healthy large-budget contexts', () => {
  const s28 = { maxDeltaTokens: 28000 };
  const s12 = { maxDeltaTokens: 12000 };
  assert.equal(resolveEffectiveMaxDeltaTokens(s28, null), 28000);
  assert.equal(resolveEffectiveMaxDeltaTokens(s28, { historyBudget: 90000, projectedContextTokens: 50000 }), 28000);
  assert.equal(resolveEffectiveMaxDeltaTokens(s28, { historyBudget: 200000, projectedContextTokens: 150000, reactiveOnly: true }), 28000);
  assert.equal(resolveEffectiveMaxDeltaTokens(s28, { historyBudget: 200000, projectedContextTokens: 190000 }), 28000);
  assert.equal(resolveEffectiveMaxDeltaTokens(s12, { historyBudget: 200000, projectedContextTokens: 100000 }), 12000);
  // Healthy 200k budget below 95%: +20% = 33600 (<= 25% of 200k = 50000)
  assert.equal(resolveEffectiveMaxDeltaTokens(s28, { historyBudget: 200000, projectedContextTokens: 150000 }), 33600);
  // Capped at 25% of budget when base * 1.2 exceeds it (120k * 0.25 = 30k < 33.6k)
  assert.equal(resolveEffectiveMaxDeltaTokens(s28, { historyBudget: 120000, projectedContextTokens: 80000 }), 30000);
});

test('Stage 2-A: end-to-end healthy 200k budget avoids premature delta_tokens_limit_projected between base and base*1.2', async () => {
  const rules = (n) => `World Rules.\n${'Static guide. '.repeat(200)}\nState: turn-${n}`;
  const makeTurns = (k) =>
    Array.from({ length: k }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i}`,
    }));
  const largeDeltaBody = 'Long updated world status record. '.repeat(500);
  const run = async (prevScopeState, n, maxDeltaTokens, hostContextBudget, { bigUpdate = false, turnSuffix = '' } = {}) => {
    const chat = makeTurns(n);
    const ids = new Set(chat.map((c) => c.memo));
    const sysContent = bigUpdate
      ? `World Rules.\n${'Static guide. '.repeat(200)}\n<status>\n${largeDeltaBody}${turnSuffix}\n</status>`
      : rules(n);
    return processRequestTurn({
      scopeKey: 'stage2a-headroom',
      prevScopeState,
      currRawMessages: [{ role: 'system', content: sysContent }, ...chat],
      chatMessageIds: ids,
      hostContextBudget,
      settings: {
        ...DEFAULT_SETTINGS,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        maxDeltaTokens,
        debugLogging: true,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'status_tracker' }),
      nowMs: 1000 + n * 1000,
    });
  };

  // Establish baseline with large static prefix so the ~17k delta stays under maxChangeRatio (0.30)
  const filler = 'Delta status line. '.repeat(3500);
  const staticPad = 'Static lorebook reference sentence for ratio stability. '.repeat(6000);
  const t0 = await processRequestTurn({
    scopeKey: 'stage2a-e2e',
    prevScopeState: null,
    currRawMessages: [{ role: 'system', content: `${staticPad}\n<status>\nInit.\n</status>` }, ...makeTurns(1)],
    chatMessageIds: new Set(['m0']),
    hostContextBudget: 200000,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, adaptiveTailRefinement: false, maxDeltaTokens: 16000, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'status_tracker' }),
    nowMs: 1000,
  });
  const t1 = await processRequestTurn({
    scopeKey: 'stage2a-e2e',
    prevScopeState: t0.nextScopeState,
    currRawMessages: [{ role: 'system', content: `${staticPad}\n<status>\n${filler}\n</status>` }, ...makeTurns(3)],
    chatMessageIds: new Set(['m0', 'm1', 'm2']),
    hostContextBudget: 200000,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, adaptiveTailRefinement: false, maxDeltaTokens: 16000, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'status_tracker' }),
    nowMs: 2000,
  });
  // First delta sits in (16000, 19200]
  assert.ok(t1.diag.projectedDeltaTok > 16000 && t1.diag.projectedDeltaTok <= 19200, `expected projectedDeltaTok in (16000, 19200], got ${t1.diag.projectedDeltaTok}`);
  assert.equal(t1.outcome, 'relocated');
  assert.equal(t1.diag.effectiveMaxDeltaTokens, 19200);

  // Without a 100k+ budget, the exact same delta triggers delta_tokens_limit_projected at 16000
  const t1NoBudget = await processRequestTurn({
    scopeKey: 'stage2a-e2e-nobudget',
    prevScopeState: t0.nextScopeState,
    currRawMessages: [{ role: 'system', content: `${staticPad}\n<status>\n${filler}\n</status>` }, ...makeTurns(3)],
    chatMessageIds: new Set(['m0', 'm1', 'm2']),
    hostContextBudget: 80000,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false, adaptiveTailRefinement: false, maxDeltaTokens: 16000, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'status_tracker' }),
    nowMs: 2000,
  });
  assert.equal(t1NoBudget.outcome, 'auto_rebase');
  assert.equal(t1NoBudget.reason, 'delta_tokens_limit_projected');
  void run;
});

test('Stage 1-B: buildDiag emits keptTailDiag for large kept post slots', async () => {
  const bigCard = 'Long kept assistant card. '.repeat(200);
  const turns = [
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Reply' },
    { role: 'user', memo: 'u1', removable: true, content: 'Next' },
  ];
  const makeRaw = (n, hp) => [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\nHP=${hp}` },
    ...turns.slice(0, n),
    { role: 'assistant', content: bigCard },
  ];
  const settings = {
    ...DEFAULT_SETTINGS,
    tailOptimizationEnabled: true,
    adaptiveTailRefinement: false,
    debugLogging: true,
  };
  const r0 = await processRequestTurn({
    scopeKey: 'kept-tail-diag',
    prevScopeState: null,
    currRawMessages: makeRaw(1, 100),
    chatMessageIds: new Set(['u0']),
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'kept-tail-diag',
    prevScopeState: r0.nextScopeState,
    currRawMessages: makeRaw(3, 80),
    chatMessageIds: new Set(['u0', 'a0', 'u1']),
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.ok(r1.diag.keptTailDiag);
  assert.ok(r1.diag.keptTailDiag.assistantLockedTok >= 400);
  assert.equal(r1.diag.keptTailDiag.churnKeepTok, 0);
});

test('Astra M1: shrinking frozen memory card revokes headroom when actual assembled prompt hits 95% of budget', async () => {
  const makeTurns = (n) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i} `.padEnd(45, 'd'),
    }));
  const sys = (loc, weather, rainCount) => [
    { role: 'system', content: 'Static instructions and character descriptions. '.repeat(4450) },
    {
      role: 'system',
      content:
        '<memory>\n' +
        'A long entry about a quest. '.repeat(1100) +
        `\n\nLocation: ${loc} ` +
        'Recent activity for this character. '.repeat(180) +
        '\n\nAdditional context line.\n</memory>',
    },
    {
      role: 'system',
      content:
        '<memory>\n' +
        'Another long entry about lore. '.repeat(400) +
        `\n\nWeather: ${weather} ` +
        'Rain swept the city. '.repeat(rainCount) +
        '\n\n' +
        'Additional information. '.repeat(120) +
        '\n</memory>',
    },
  ];
  const run = async (prev, n, loc, weather, rainCount) => {
    const chat = makeTurns(n);
    const ids = new Set(chat.map((m) => m.memo));
    const currRawMessages = [...sys(loc, weather, rainCount), ...chat];
    const res = await processRequestTurn({
      scopeKey: 'astra-m1',
      prevScopeState: prev,
      currRawMessages,
      chatMessageIds: ids,
      chatMeta: {
        storeMessageCount: chat.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
      },
      hostContextBudget: 100000,
      settings: {
        ...DEFAULT_SETTINGS,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        debugLogging: true,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'status_tracker' }),
      nowMs: 1000 * n,
    });
    return { res, currRawMessages };
  };
  const { res: t0 } = await run(null, 1, 'City', 'Cloudy', 2200);
  const { res: t1 } = await run(t0.nextScopeState, 3, 'Beach', 'Cloudy', 2200);
  const { res: t2, currRawMessages: t2Raw } = await run(t1.nextScopeState, 5, 'Beach', 'Sunny', 800);
  const newDelta = t2.diag.projectedDeltaTok - t1.nextScopeState.ledger.totalDeltaTokens;
  const naiveProj = historyTokens(t2Raw) + (t1.nextScopeState.historyTokenDelta || 0) + newDelta;
  assert.ok(naiveProj < 95000, `naive projection ${naiveProj} should be below 95% of 100k budget`);
  assert.ok(historyTokens(t1.messages) + newDelta > 100000, 'actual assembled prompt would exceed 100k budget if relocated');
  assert.ok(t2.diag.projectedDeltaTok > 16000 && t2.diag.projectedDeltaTok <= 19200);
  assert.equal(t2.outcome, 'auto_rebase');
  assert.equal(t2.reason, 'delta_tokens_limit_projected');
  assert.equal(t2.diag.effectiveMaxDeltaTokens, undefined);
  assert.ok(historyTokens(t2.messages) <= 100000);
});

test('Astra M1-b: simultaneous memory shrink and dynamic lorebook activation revokes headroom to stay within budget', async () => {
  const makeTurns = (n) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i} `.padEnd(i % 2 ? 1100 : 48, 'd'),
    }));
  const archive = (loc, size, pad = 3930) => [
    'Static instructions and character descriptions. '.repeat(pad),
    '<memory>\n' +
      'A long entry about a quest. '.repeat(980) +
      `\n\nLocation: ${loc} ` +
      'Recent activity for this character. '.repeat(200) +
      '\n\nAdditional context line.\n</memory>',
    '<memory>\n' +
      'A recap of the previous session. '.repeat(3500).slice(0, Math.round(3.8 * size)) +
      '\n</memory>',
  ];
  const entries = ['Dragon', 'Knight', 'Castle', 'Raven'].map((tag) => ({
    id: tag,
    comment: tag,
    key: tag,
    alwaysActive: false,
    content: (
      `[${tag} Lorebook Entry] The ancient guild of ${tag} guards the eastern sea routes with strict maritime treaties and lantern beacons across every cliffside tower.\n`
    )
      .repeat(41)
      .trim(),
  }));
  const run = async (prev, n, loc, size, activateLore) => {
    const chat = makeTurns(n);
    const ids = new Set(chat.map((m) => m.memo));
    const sys = [
      ...archive(loc, size),
      ...(activateLore ? entries.map((e) => e.content) : []),
    ].map((content) => ({ role: 'system', content }));
    return processRequestTurn({
      scopeKey: 'astra-m1b',
      prevScopeState: prev,
      currRawMessages: [...sys, ...chat],
      chatMessageIds: ids,
      chatMeta: {
        storeMessageCount: chat.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
      },
      lorebookEntries: entries,
      hostContextBudget: 100000,
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'memory_summary' }),
      nowMs: 1000 * n,
    });
  };
  const t0 = await run(null, 19, 'City', 15200, false);
  const t1 = await run(t0.nextScopeState, 21, 'Beach', 15200, false);
  const t2 = await run(t1.nextScopeState, 23, 'Beach', 8000, true);
  assert.equal(t2.outcome, 'auto_rebase');
  assert.equal(t2.reason, 'delta_tokens_limit_projected');
  assert.equal(t2.diag.effectiveMaxDeltaTokens, undefined);
  assert.ok(historyTokens(t2.messages) <= 100000);
});

test('Astra M1-c: dynamic lorebook deactivation does not count stale previous active lorebook into pre-Jev reset', async () => {
  const makeTurns = (n) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i} `.padEnd(i % 2 ? (i === 23 ? 2700 : 1100) : 48, 'd'),
    }));
  const archive = (loc, size, hp, swapRecap = false, pad = 3930) => {
    const cards = [
      'Static instructions and character descriptions. '.repeat(pad) + `\n<status>\nHP: ${hp}\n</status>`,
      '<memory>\n' +
        'A long entry about a quest. '.repeat(980) +
        `\n\nLocation: ${loc} ` +
        'Recent activity for this character. '.repeat(200) +
        '\n\nAdditional context line.\n</memory>',
      '<memory>\n' +
        'A recap of the previous session. '.repeat(3500).slice(0, Math.round(3.8 * size)) +
        '\n</memory>',
    ];
    if (swapRecap) cards[2] = cards[2].replace('A recap', 'A story');
    return cards;
  };
  const entries = ['Dragon', 'Knight', 'Castle', 'Raven'].map((tag) => ({
    id: tag,
    comment: tag,
    key: tag,
    alwaysActive: false,
    content: (
      `[${tag} Lorebook Entry] The ancient guild of ${tag} guards the eastern sea routes with strict maritime treaties and lantern beacons across every cliffside tower.\n`
    )
      .repeat(41)
      .trim(),
  }));
  const run = async (prev, n, loc, hp, { swapRecap = false, activateLore = false, budget = 100000 } = {}) => {
    const chat = makeTurns(n);
    const ids = new Set(chat.map((m) => m.memo));
    const sys = [
      ...archive(loc, 8000, hp, swapRecap),
      ...(activateLore ? entries.map((e) => e.content) : []),
    ].map((content) => ({ role: 'system', content }));
    return processRequestTurn({
      scopeKey: 'astra-m1c',
      prevScopeState: prev,
      currRawMessages: [...sys, ...chat],
      chatMessageIds: ids,
      chatMeta: {
        storeMessageCount: chat.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
      },
      lorebookEntries: entries,
      hostContextBudget: budget,
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'memory_summary' }),
      nowMs: 1000 * n,
    });
  };
  const t0 = await run(null, 19, 'City', 98);
  const t1 = await run(t0.nextScopeState, 21, 'Beach', 98);
  const t2 = await run(t1.nextScopeState, 23, 'Beach', 98, { swapRecap: true, activateLore: true });
  assert.equal(t2.outcome, 'relocated');
  assert.ok(t2.diag.projectedDeltaTok > 16000 && t2.diag.projectedDeltaTok <= 19200);
  const t3 = await run(t2.nextScopeState, 25, 'Beach', 99, { swapRecap: true, activateLore: false });
  assert.equal(t3.outcome, 'relocated');
  assert.equal(t3.prefixPreserved, true);
  assert.ok(historyTokens(t3.messages) < 95000);
});

test('Astra M2: sourceCategory allowlist blocks prompt text from entering jevRebaseDiag.source', async () => {
  const secret = 'Mira met Theo at the pier';
  const res = await evaluateHunksWithJev({
    hunks: [
      {
        id: 'h0',
        changeKind: 'modified',
        messageIndex: 0,
        prefixShare: 0.05,
        afterPreview: secret,
        candidates: [{ level: 'L2_section', text: secret, start: 0, end: 1 }],
        hints: {},
      },
    ],
    settings: { ...DEFAULT_SETTINGS },
    apiKey: 'sk-or-v1-test',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          h0_action: { choice: 'rebase_reset', confidence: 0.95 },
          h0_source: { choice: secret, confidence: 0.9 },
        },
      }),
    }),
  });
  assert.equal(res.decisions[0].sourceCategory, 'other_dynamic');

  const direct = evaluatePostJevEpochReset(
    [{ id: 'h0', changeKind: 'modified', prefixShare: 0.05 }],
    [
      {
        action: 'rebase_reset',
        actionConfidence: 0.95,
        sourceCategory: secret,
        contradictionProb: 0.2,
      },
    ],
    DEFAULT_SETTINGS
  );
  assert.equal(direct.shouldReset, true);
  assert.equal(direct.diag.source, null);
});

test('Astra m3: tightening loop recalculates effective limit as candidate shrinks below 95% budget', async () => {
  const makeTurns = (n) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i} `.padEnd(45, 'd'),
    }));
  const sys = (loc, weather) => [
    { role: 'system', content: 'Static instructions and character descriptions. '.repeat(4350) },
    {
      role: 'system',
      content:
        '<memory>\n' +
        'A long entry about a quest. '.repeat(1300) +
        `\n\nLocation: ${loc} ` +
        'Recent activity for this character. '.repeat(220) +
        '\n\nAdditional context line.\n</memory>',
    },
    {
      role: 'system',
      content:
        '<memory>\n' +
        'Another long entry about lore. '.repeat(550) +
        `\n\nWeather: ${weather} ` +
        'Rain swept the city. '.repeat(910) +
        '\n\n' +
        'Additional information. '.repeat(200) +
        '\n</memory>',
    },
  ];
  const run = async (prev, n, loc, weather, level = 'L2_section') => {
    const chat = makeTurns(n);
    const ids = new Set(chat.map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 'astra-m3',
      prevScopeState: prev,
      currRawMessages: [...sys(loc, weather), ...chat],
      chatMessageIds: ids,
      chatMeta: {
        storeMessageCount: chat.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
      },
      hostContextBudget: 100000,
      settings: {
        ...DEFAULT_SETTINGS,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        debugLogging: true,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: level, sourceCategory: 'memory_summary' }),
      nowMs: 1000 * n,
    });
  };
  const t0 = await run(null, 1, 'City', 'Cloudy');
  const t1 = await run(t0.nextScopeState, 3, 'Beach', 'Cloudy');
  const t2 = await run(t1.nextScopeState, 5, 'Beach', 'Sunny', 'L2_section');
  assert.equal(t2.outcome, 'relocated');
  assert.ok(t2.diag.budgetTightenedCount >= 1);
  assert.ok(historyTokens(t2.messages) < 95000);
  assert.equal(t2.diag.effectiveMaxDeltaTokens, 19200);
});

test('Astra m4: evaluatePreJevEpochReset matches inclusive limit semantics at exact effective ceiling', () => {
  const raw = [
    { role: 'system', content: 'rules' },
    { role: 'user', memo: 'u0', removable: true, content: 'hi' },
  ];
  const baseState = {
    frozenSentPrefix: raw,
    lastRawMessages: raw,
    lastRawHash: 'h',
    createdAtMs: 1000,
    lastRequestAtMs: 1000,
    ledger: {
      version: 1,
      turns: [{ id: 'u0', tokens: 19200, text: 'd' }],
      totalDeltaTokens: 19200,
      frozenTurnCount: 1,
    },
  };
  const budgetCtx = { historyBudget: 200000, projectedContextTokens: 100000, reactiveOnly: false };
  const atLimit = evaluatePreJevEpochReset({
    prevScopeState: baseState,
    currRawMessages: raw,
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens: 16000 },
    historyBudgetContext: budgetCtx,
    nowMs: 2000,
  });
  assert.equal(atLimit.shouldReset, false);

  const overLimit = evaluatePreJevEpochReset({
    prevScopeState: {
      ...baseState,
      ledger: { ...baseState.ledger, totalDeltaTokens: 19201 },
    },
    currRawMessages: raw,
    settings: { ...DEFAULT_SETTINGS, maxDeltaTokens: 16000 },
    historyBudgetContext: budgetCtx,
    nowMs: 2000,
  });
  assert.equal(overLimit.shouldReset, true);
  assert.equal(overLimit.reason, 'delta_tokens_limit');
});

test('Astra m5: keptTailDiag classifies explicitly kept interior assistant cards under explicitKeepTok', async () => {
  const rulesCard = `[Rules]\n${'Core formatting directive line. '.repeat(80)}`;
  const card1 = `[Log A]\n${'Recorded assistant summary line A. '.repeat(160)}`;
  const card2 = `[Log B]\n${'Recorded assistant summary line B. '.repeat(160)}`;
  const turns = [
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Reply' },
    { role: 'user', memo: 'u1', removable: true, content: 'Next' },
  ];
  const ids = new Set(turns.map((t) => t.memo));
  const makeChatMeta = (list) => ({
    allChatIds: ids,
    storeMessageCount: list.length,
    storeTurnFingerprints: new Set(list.map((m) => `${m.role}\0${m.content.trim()}`)),
  });
  const makeRaw = (n, hp) => [
    { role: 'system', content: `${LONG_STATIC_SYSTEM}\nHP=${hp}` },
    ...turns.slice(0, n),
    { role: 'system', content: rulesCard },
    { role: 'assistant', content: card1 },
    { role: 'system', content: 'Cue note' },
    { role: 'assistant', content: card2 },
    { role: 'user', content: 'Continue prompt directive' },
  ];
  const settings = {
    ...DEFAULT_SETTINGS,
    tailOptimizationEnabled: true,
    adaptiveTailRefinement: false,
    debugLogging: true,
  };
  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      slotIdx: s.slotIdx,
      action: 'keep_at_tail',
      hoistRole: 'keep_role',
      actionConfidence: 0.95,
      recencyProb: 0.8,
      riskLevel: 'high',
      riskConfidence: 0.9,
    })),
    callCount: 1,
  });
  const r0 = await processRequestTurn({
    scopeKey: 'kept-tail-explicit-assistant',
    prevScopeState: null,
    currRawMessages: makeRaw(1, 100),
    chatMessageIds: new Set(['u0']),
    chatMeta: makeChatMeta(turns.slice(0, 1)),
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'kept-tail-explicit-assistant',
    prevScopeState: r0.nextScopeState,
    currRawMessages: makeRaw(3, 80),
    chatMessageIds: ids,
    chatMeta: makeChatMeta(turns),
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.ok(r1.diag.keptTailDiag);
  assert.ok(r1.diag.keptTailDiag.explicitKeepTok >= 2400, `expected explicitKeepTok >= 2400, got ${JSON.stringify(r1.diag.keptTailDiag)}`);
  assert.equal(r1.diag.keptTailDiag.assistantLockedTok, 0);
});

test('v0.7.16: past_chat_deleted emits zero-PII deleteDiag across rewritten_history, replaced_active_user, invalidated_chapter_anchor, preserved_hidden_user', async () => {
  const secretToken = 'SECRET_USER_PAYLOAD_XYZ_987';
  const makeChatMeta = (list, disabled = new Set()) => {
    const all = new Set(list.map((m) => m.memo));
    return {
      allChatIds: all,
      storeMessageCount: all.size,
      disabledChatIds: disabled,
      chatIdToIndex: new Map(list.map((m, i) => [m.memo, i])),
      chatIdToHash: new Map(list.map((m) => [m.memo, hashText(m.content)])),
    };
  };
  const pre = [{ role: 'system', content: LONG_STATIC_SYSTEM.repeat(4) }];
  const makeMsgs = (arr) => [...pre, ...arr];
  const baseSettings = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    debugLogging: true,
  };
  const turns = [
    { role: 'user', memo: 'uuid-secret-u0', removable: true, content: `hello ${secretToken} 0` },
    { role: 'assistant', memo: 'uuid-secret-a0', removable: true, content: `reply ${secretToken} 0` },
    { role: 'user', memo: 'uuid-secret-u1', removable: true, content: `hello ${secretToken} 1` },
    { role: 'assistant', memo: 'uuid-secret-a1', removable: true, content: `reply ${secretToken} 1` },
    { role: 'user', memo: 'uuid-secret-u2', removable: true, content: `hello ${secretToken} 2` },
  ];
  const t0 = await processRequestTurn({
    scopeKey: 'del-diag',
    currRawMessages: makeMsgs(turns),
    chatMessageIds: new Set(turns.map((m) => m.memo)),
    chatMeta: makeChatMeta(turns),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  assert.equal(t0.diag?.deleteDiag, undefined);

  // Normal append -> no deleteDiag
  const turnsGrow = [
    ...turns,
    { role: 'assistant', memo: 'uuid-secret-a2', removable: true, content: `reply ${secretToken} 2` },
    { role: 'user', memo: 'uuid-secret-u3', removable: true, content: `hello ${secretToken} 3` },
  ];
  const tGrow = await processRequestTurn({
    scopeKey: 'del-diag',
    prevScopeState: t0.nextScopeState,
    currRawMessages: makeMsgs(turnsGrow),
    chatMessageIds: new Set(turnsGrow.map((m) => m.memo)),
    chatMeta: makeChatMeta(turnsGrow),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(tGrow.diag?.deleteDiag, undefined);

  // 1) Replaced active removable memo user (rewritten_history, posFromEnd: 0, replacedAtPos: true, storeDelta: 0)
  const turnsReplacedActive = [
    ...turns.slice(0, 4),
    { role: 'user', memo: 'uuid-secret-u2-new', removable: true, content: `replaced ${secretToken}` },
  ];
  const rTailReplaced = await processRequestTurn({
    scopeKey: 'del-diag',
    prevScopeState: t0.nextScopeState,
    currRawMessages: makeMsgs(turnsReplacedActive),
    chatMessageIds: new Set(turnsReplacedActive.map((m) => m.memo)),
    chatMeta: makeChatMeta(turnsReplacedActive),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rTailReplaced.outcome, 'auto_rebase');
  assert.equal(rTailReplaced.reason, 'past_chat_deleted');
  assert.deepEqual(rTailReplaced.diag.deleteDiag, {
    source: 'rewritten_history',
    subreason: 'final_user_replaced',
    firstSurvivingPos: 0,
    lastSurvivingPos: 3,
    storeDelta: 0,
    entries: [
      {
        branch: 'live_store',
        idKind: 'memo',
        role: 'user',
        pos: 4,
        posFromEnd: 0,
        storeStatus: 'missing',
        prevSurvived: true,
        nextSurvived: null,
        replacedAtPos: true,
      },
    ],
  });
  const tailJson = JSON.stringify(rTailReplaced.diag.deleteDiag);
  assert.ok(!tailJson.includes(secretToken));
  assert.ok(!tailJson.includes('uuid-secret'));

  // 1b) Replaced active memo-only user (earlyReason: replaced_active_user) with storeDelta: 0
  const memoOnlyTurns = turns.map(({ removable: _r, ...rest }) => rest);
  const tMemoOnly = await processRequestTurn({
    scopeKey: 'del-diag-memo-only',
    currRawMessages: makeMsgs(memoOnlyTurns),
    chatMessageIds: new Set(memoOnlyTurns.map((m) => m.memo)),
    chatMeta: makeChatMeta(memoOnlyTurns),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const memoOnlyReplaced = [
    ...memoOnlyTurns.slice(0, 4),
    { role: 'user', memo: 'uuid-secret-u2-new', content: `replaced ${secretToken}` },
  ];
  const rEarlyReplaced = await processRequestTurn({
    scopeKey: 'del-diag-memo-only',
    prevScopeState: tMemoOnly.nextScopeState,
    currRawMessages: makeMsgs(memoOnlyReplaced),
    chatMessageIds: new Set(memoOnlyReplaced.map((m) => m.memo)),
    chatMeta: makeChatMeta(memoOnlyReplaced),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rEarlyReplaced.outcome, 'auto_rebase');
  assert.equal(rEarlyReplaced.reason, 'past_chat_deleted');
  assert.deepEqual(rEarlyReplaced.diag.deleteDiag, {
    source: 'replaced_active_user',
    subreason: 'final_user_replaced',
    storeDelta: 0,
    prevActiveIdKind: 'memo',
    activeIdKind: 'memo',
  });
  const earlyJson = JSON.stringify(rEarlyReplaced.diag.deleteDiag);
  assert.ok(!earlyJson.includes(secretToken));
  assert.ok(!earlyJson.includes('uuid-secret'));

  // 2) Interior mid-chat deletion (rewritten_history, storeDelta: -1)
  const turnsMidDel = [
    turns[0], // u0
    turns[1], // a0
    turns[3], // a1 (u1 deleted between a0 and a1)
    { role: 'assistant', memo: 'uuid-secret-a2', removable: true, content: `reply ${secretToken} 2` }, // u2 deleted between a1 and a2
    { role: 'user', memo: 'uuid-secret-u3', removable: true, content: `hello ${secretToken} 3` },
    { role: 'user', memo: 'uuid-secret-u4', removable: true, content: `hello ${secretToken} 4` }, // new active user avoids reroll rollback
  ]; // store 7 -> 6 (storeDelta: -1)
  const rMidDel = await processRequestTurn({
    scopeKey: 'del-diag',
    prevScopeState: tGrow.nextScopeState,
    currRawMessages: makeMsgs(turnsMidDel),
    chatMessageIds: new Set(turnsMidDel.map((m) => m.memo)),
    chatMeta: makeChatMeta(turnsMidDel),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 3000,
  });
  assert.equal(rMidDel.outcome, 'auto_rebase');
  assert.equal(rMidDel.reason, 'past_chat_deleted');
  assert.equal(rMidDel.diag.deleteDiag.source, 'rewritten_history');
  assert.equal(rMidDel.diag.deleteDiag.storeDelta, -1);
  assert.equal(rMidDel.diag.deleteDiag.entries.length, 2);
  assert.deepEqual(rMidDel.diag.deleteDiag.entries[0], {
    branch: 'live_store',
    idKind: 'memo',
    role: 'user',
    pos: 2,
    posFromEnd: 4,
    storeStatus: 'missing',
    prevSurvived: true,
    nextSurvived: true,
    replacedAtPos: false,
  });
  assert.deepEqual(rMidDel.diag.deleteDiag.entries[1], {
    branch: 'live_store',
    idKind: 'memo',
    role: 'user',
    pos: 4,
    posFromEnd: 2,
    storeStatus: 'missing',
    prevSurvived: true,
    nextSurvived: true,
    replacedAtPos: false,
  });

  // 3) Replaced tail memo user directly via evaluatePreJevEpochReset (live_store, posFromEnd: 0, replacedAtPos: true)
  const prevRaw = makeMsgs(turns);
  const currRawReplaced = makeMsgs(turnsReplacedActive);
  const rwTail = {
    rewrittenCount: 0,
    deletedCount: 1,
    midDeletedCount: 1,
    frontTrimmedCount: 0,
    chatCleared: false,
    deleteDiag: {
      source: 'rewritten_history',
      firstSurvivingPos: 0,
      lastSurvivingPos: 3,
      storeDelta: 0,
      entries: [
        {
          branch: 'live_store',
          idKind: 'memo',
          role: 'user',
          pos: 4,
          posFromEnd: 0,
          storeStatus: 'missing',
          prevSurvived: true,
          nextSurvived: null,
          replacedAtPos: true,
        },
      ],
    },
  };
  const preEval = evaluatePreJevEpochReset({
    prevScopeState: t0.nextScopeState,
    currRawMessages: currRawReplaced,
    diffSummary: { hunks: [], changeRatio: 0 },
    rewrittenHistory: rwTail,
    chatMessageIds: new Set(turnsReplacedActive.map((m) => m.memo)),
    chatMeta: makeChatMeta(turnsReplacedActive),
    settings: baseSettings,
  });
  assert.equal(preEval.shouldReset, true);
  assert.equal(preEval.reason, 'past_chat_deleted');
  assert.deepEqual(preEval.deleteDiag, rwTail.deleteDiag);

  // 4) Entries capped at 4 and zero PII even when >4 turns deleted
  const many = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: `uuid-many-${i}`,
    removable: true,
    content: `${secretToken}-${i}`,
  }));
  const manyBase = await processRequestTurn({
    scopeKey: 'del-diag-many',
    currRawMessages: makeMsgs(many),
    chatMessageIds: new Set(many.map((m) => m.memo)),
    chatMeta: makeChatMeta(many),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const manyAfter = [
    many[0],
    many[1],
    many[10],
    many[11],
    { role: 'assistant', memo: 'uuid-many-12', removable: true, content: `${secretToken}-12` },
    { role: 'user', memo: 'uuid-many-13', removable: true, content: `${secretToken}-13` },
  ]; // 8 interior deleted while advancing to new active turn
  const rMany = await processRequestTurn({
    scopeKey: 'del-diag-many',
    prevScopeState: manyBase.nextScopeState,
    currRawMessages: makeMsgs(manyAfter),
    chatMessageIds: new Set(manyAfter.map((m) => m.memo)),
    chatMeta: makeChatMeta(manyAfter),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rMany.reason, 'past_chat_deleted');
  assert.equal(rMany.diag.deleteDiag.entries.length, 4);
  const manyJson = JSON.stringify(rMany.diag.deleteDiag);
  assert.ok(!manyJson.includes(secretToken));
  assert.ok(!manyJson.includes('uuid-many'));
  assert.ok(!manyJson.includes(hashText(many[2].content)));

  // 5) Invalidated chapter anchor (earlyReason)
  const prevChapter = structuredClone(t0.nextScopeState);
  prevChapter.ledger.turns.push({
    id: 'uuid-secret-ch-miss',
    chapterId: 1,
    role: 'assistant',
    rawIndex: 1,
    messageHash: 'h',
  });
  prevChapter.ledger.turns.push({
    id: 'uuid-secret-u1',
    chapterId: 2,
    role: 'user',
    rawIndex: 2,
    messageHash: 'h2',
  });
  const rCh = await processRequestTurn({
    scopeKey: 'del-diag',
    prevScopeState: prevChapter,
    currRawMessages: prevRaw,
    chatMessageIds: new Set(turns.map((m) => m.memo)),
    chatMeta: makeChatMeta(turns, new Set(['uuid-secret-u1'])),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rCh.outcome, 'auto_rebase');
  assert.equal(rCh.reason, 'past_chat_deleted');
  assert.deepEqual(rCh.diag.deleteDiag, {
    source: 'invalidated_chapter_anchor',
    subreason: 'chapter_invalidated',
    storeDelta: 0,
    missingCount: 1,
    disabledCount: 1,
  });

  // 6) Preserved hidden user deleted/disabled
  const prevHidden = structuredClone(t0.nextScopeState);
  prevHidden.preservedHiddenUsers = [
    { id: 'uuid-hidden-missing', sourceHash: 'h1' },
    { id: 'uuid-secret-u0', sourceHash: hashText(turns[0].content) },
  ];
  const rHidden = await processRequestTurn({
    scopeKey: 'del-diag',
    prevScopeState: prevHidden,
    currRawMessages: makeMsgs(turns.slice(1)),
    chatMessageIds: new Set(turns.map((m) => m.memo)),
    chatMeta: makeChatMeta(turns, new Set(['uuid-secret-u0'])),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(rHidden.outcome, 'auto_rebase');
  assert.equal(rHidden.reason, 'past_chat_deleted');
  assert.deepEqual(rHidden.diag.deleteDiag, {
    source: 'preserved_hidden_user',
    subreason: 'hidden_user_deleted',
    storeDelta: 0,
    missingCount: 1,
    disabledCount: 1,
  });

  // 7) Live storeDelta is null when storeMessageCount metadata is absent
  const metaNoCount = makeChatMeta(turnsMidDel);
  delete metaNoCount.storeMessageCount;
  const rNullDelta = await processRequestTurn({
    scopeKey: 'del-diag',
    prevScopeState: { ...tGrow.nextScopeState, lastStoreMessageCount: null },
    currRawMessages: makeMsgs(turnsMidDel),
    chatMessageIds: new Set(turnsMidDel.map((m) => m.memo)),
    chatMeta: metaNoCount,
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 3000,
  });
  assert.equal(rNullDelta.reason, 'past_chat_deleted');
  assert.equal(rNullDelta.diag.deleteDiag.storeDelta, null);

  // 8) m1: minor anon-opening aging + deletion of removable DB-backed historical turn emits 1 entry (no duplicate prior_live)
  const anonPre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Rich world description. '.repeat(35),
  }));
  const anonOpening = (aged) => ({
    role: 'assistant',
    removable: true,
    content:
      'The adventure begins... '.repeat(11) +
      (aged ? ' ' : ' [aging-tag-that-will-be-stripped] ') +
      'Everyone was silent. '.repeat(23),
  });
  const anonChats = (n) =>
    Array.from({ length: n * 2 - 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'ma' : 'mu') + (i % 2 ? (i + 1) / 2 : 1 + i / 2),
      removable: true,
      content: i % 2 ? 'Scene depiction. '.repeat(21) : `Turn ${i}`,
    }));
  const runAnonTurn = (n, prev, drop) => {
    const all = anonChats(n).filter((m) => m.memo !== drop);
    const ids = new Set(all.map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 'del-diag-m1',
      currRawMessages: [...anonPre, anonOpening(Boolean(drop)), ...all, { role: 'user', content: 'Directive' }],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      chatMeta: {
        storeMessageCount: all.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToIndex: new Map(all.map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(all.map((m) => [m.memo, hashText(m.content)])),
      },
      settings: baseSettings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ action: 'ignore_keep_frozen' }),
      nowMs: n * 1000,
    });
  };
  const aBase = await runAnonTurn(3, null, null);
  const aDel = await runAnonTurn(4, aBase, 'ma1');
  assert.equal(aDel.outcome, 'auto_rebase');
  assert.equal(aDel.reason, 'past_chat_deleted');
  assert.equal(aDel.diag.midDeleted, 1);
  assert.equal(aDel.diag.deleteDiag.entries.length, 1);
  assert.equal(aDel.diag.deleteDiag.entries[0].branch, 'live_store');

  // 9) m2: baseline created without store metadata (lastStoreMessageCount: 0) -> restored metadata reports storeDelta: null
  const noMetaBase = await processRequestTurn({
    scopeKey: 'del-diag-m2',
    currRawMessages: makeMsgs(turns),
    chatMessageIds: new Set(turns.map((m) => m.memo)),
    chatMeta: null,
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  assert.equal(noMetaBase.nextScopeState.lastStoreMessageCount, 0);
  const noMetaDel = await processRequestTurn({
    scopeKey: 'del-diag-m2',
    prevScopeState: noMetaBase.nextScopeState,
    currRawMessages: makeMsgs(turnsMidDel),
    chatMessageIds: new Set(turnsMidDel.map((m) => m.memo)),
    chatMeta: makeChatMeta(turnsMidDel),
    settings: baseSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(noMetaDel.outcome, 'auto_rebase');
  assert.equal(noMetaDel.reason, 'past_chat_deleted');
  assert.equal(noMetaDel.diag.deleteDiag.storeDelta, null);

  // 10) S1: direct evaluatePreJevEpochReset() with deleted preserved hidden user attaches deleteDiag
  const directHidden = evaluatePreJevEpochReset({
    prevScopeState: prevHidden,
    currRawMessages: makeMsgs(turns),
    diffSummary: { hunks: [], changeRatio: 0 },
    rewrittenHistory: { midDeletedCount: 0, chatCleared: false, frontTrimmedCount: 0 },
    chatMessageIds: new Set(turns.map((m) => m.memo)),
    chatMeta: makeChatMeta(turns, new Set(['uuid-secret-u0'])),
    settings: baseSettings,
  });
  assert.equal(directHidden.shouldReset, true);
  assert.equal(directHidden.reason, 'past_chat_deleted');
  assert.deepEqual(directHidden.deleteDiag, {
    source: 'preserved_hidden_user',
    subreason: 'hidden_user_deleted',
    storeDelta: 0,
    missingCount: 1,
    disabledCount: 1,
  });
});

test('v0.7.17-R2: multi-removal collision fix, section-scoped content-hash ref fix, and innermost destination labels', async () => {
  const { DELTA_MSG_NAME } = await import('../src/scope.js');
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', content: 'turn 3' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2', 'a2', 'u3']);
  const staticSys = {
    role: 'system',
    content: 'You are a storyteller. Maintain continuity and respect the relevant details of the story. '.repeat(33),
  };
  const makeRelocateJev = () => async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.94,
      boundaryLevel: h.candidates[0]?.level || 'L4_message',
      boundaryConfidence: 0.95,
      sourceCategory: 'memory_summary',
      sourceConfidence: 0.95,
      contradictionProb: 0.15,
      priorityScore: 1.8,
    })),
    callCount: 1,
  });
  const filler = (label, n) =>
    Array.from(
      { length: n },
      (_, i) => `- ${label} ${i + 1}: Routine archive entry recording the patrol route and lantern count.`
    ).join('\n');

  // MAJOR #1: Removing two non-adjacent items from ## Inventory must emit BOTH removals and persist cleanly
  const invHead =
    '# Inventory Archive\n' +
    'Session note: Track carried equipment accurately across every chapter of the journey. '.repeat(3);
  const invItem1 = '- Brass key engraved with the harbor lighthouse crest and salt tarnish.';
  const invItem2 = '- Bottle of red ink stoppered with beeswax inside a leather satchel.';
  const invMid = filler('Pack', 14);
  const invOld = [invHead, '## Inventory', invItem1, invMid, invItem2, '## Journal', filler('Day', 20)].join('\n');
  const invNew = [invHead, '## Inventory', invMid, '## Journal', filler('Day', 20)].join('\n');
  const m0 = await processRequestTurn({
    scopeKey: 'v0717-r2-major1',
    currRawMessages: [staticSys, a0, { role: 'system', content: invOld }, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(),
    nowMs: 1000,
  });
  const m1 = await processRequestTurn({
    scopeKey: 'v0717-r2-major1',
    currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: invNew }, u2],
    prevScopeState: m0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(),
    nowMs: 2000,
  });
  const m1Delta = m1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(m1Delta.includes('Brass key'), 'first removed inventory item must be present');
  assert.ok(m1Delta.includes('Bottle of red ink'), 'second removed inventory item must not be dropped by blockKey collision');
  const m2 = await processRequestTurn({
    scopeKey: 'v0717-r2-major1',
    currRawMessages: [staticSys, a0, u1, a1, u2, a2, { role: 'system', content: invNew }, u3],
    prevScopeState: m1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(),
    nowMs: 3000,
  });
  const m2All = m2.messages.map((m) => m.content).join('\n');
  assert.ok(m2All.includes('Brass key') && m2All.includes('Bottle of red ink'), 'both removals must persist into Turn 2');

  // MAJOR #2: Long (~59-token) quest added in Turn 1 under ## Active Quests, moved verbatim in Turn 2 to ## Completed Quests
  const longQuest =
    '- Recover the stolen astronomical brass ledger from the flooded vault beneath the old cathedral before the equinox tide rises, verify every star chart against the navigator seal, and deliver the intact satchel directly to the port master waiting inside the north lighthouse watchtower.';
  const cardHead =
    'Session instructions: Use this archive to track the party and its quests as they move through the region. '.repeat(3);
  const qHead = `# Campaign Ledger\n${cardHead}`;
  const qJournal = '## Journal\n' + filler('Entry', 24);
  const qBase = [qHead, '## Active Quests', filler('Act', 5), '## Completed Quests', filler('Done', 5), qJournal].join('\n');
  const qTurn1 = [qHead, '## Active Quests', longQuest, filler('Act', 5), '## Completed Quests', filler('Done', 5), qJournal].join('\n');
  const qTurn2 = [qHead, '## Active Quests', filler('Act', 5), '## Completed Quests', longQuest, filler('Done', 5), qJournal].join('\n');

  const q0 = await processRequestTurn({
    scopeKey: 'v0717-r2-major2',
    currRawMessages: [staticSys, a0, { role: 'system', content: qBase }, u1],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(),
    nowMs: 1000,
  });
  const q1 = await processRequestTurn({
    scopeKey: 'v0717-r2-major2',
    currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: qTurn1 }, u2],
    prevScopeState: q0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(),
    nowMs: 2000,
  });
  const q1Delta = q1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(q1Delta.includes('Active Quests') && q1Delta.includes('astronomical brass ledger'));

  const q2 = await processRequestTurn({
    scopeKey: 'v0717-r2-major2',
    currRawMessages: [staticSys, a0, u1, a1, u2, a2, { role: 'system', content: qTurn2 }, u3],
    prevScopeState: q1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeRelocateJev(),
    nowMs: 3000,
  });
  const q2Delta = q2.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1)?.content || '';
  assert.match(q2Delta, /turn="2"/, 'expected Turn 2 delta envelope');
  assert.match(q2Delta, /일부 항목 제거됨: .*Active Quests/);
  assert.match(q2Delta, /origin="Completed Quests/, 'Turn 2 must emit destination entry under Completed Quests');
  assert.doesNotMatch(q2Delta, /Still active \(unchanged\):[^\n]*Active Quests/, 'cross-section move must NOT collapse into Still active (unchanged)');
  assert.ok(q2Delta.includes('astronomical brass ledger'));

  // MAJOR #3 (e2e): Destination labels survive for [Completed], large ## Completed Quests, large <completed>, and <memory>-wrapped ## Completed Quests
  const shortQuest = '- Escort the cartographer across the basalt causeway before the lantern convoy departs at dusk.';
  const dstCases = [
    {
      name: 'bracket',
      prev: `${cardHead}\n[Active]\n${shortQuest}\n${filler('Active', 22)}\n[Completed]\n${filler('Done', 22)}`,
      curr: `${cardHead}\n[Active]\n${filler('Active', 22)}\n[Completed]\n${shortQuest}\n${filler('Done', 22)}`,
      expectedOrigin: 'origin="Completed / ',
      expectedRem: /일부 항목 제거됨: .*Active/,
    },
    {
      name: 'large-md',
      prev: `# Archive\n${cardHead}\n## Active Quests\n${shortQuest}\n${filler('Active', 45)}\n## Completed Quests\n${filler('Done', 45)}`,
      curr: `# Archive\n${cardHead}\n## Active Quests\n${filler('Active', 45)}\n## Completed Quests\n${shortQuest}\n${filler('Done', 45)}`,
      expectedOrigin: 'origin="Completed Quests / ',
      expectedRem: /일부 항목 제거됨: .*Active Quests/,
    },
    {
      name: 'large-xml',
      prev: `<archive>\n${cardHead}\n<active>\n${shortQuest}\n${filler('Active', 45)}\n</active>\n<completed>\n${filler('Done', 45)}\n</completed>\n</archive>`,
      curr: `<archive>\n${cardHead}\n<active>\n${filler('Active', 45)}\n</active>\n<completed>\n${shortQuest}\n${filler('Done', 45)}\n</completed>\n</archive>`,
      expectedOrigin: 'origin="&lt;completed&gt; / ',
      expectedRem: /일부 항목 제거됨: .*<active>/,
    },
    {
      name: 'wrapped-md',
      prev: `<memory>\n${cardHead}\n## Active Quests\n${shortQuest}\n${filler('Active', 22)}\n## Completed Quests\n${filler('Done', 22)}\n</memory>`,
      curr: `<memory>\n${cardHead}\n## Active Quests\n${filler('Active', 22)}\n## Completed Quests\n${shortQuest}\n${filler('Done', 22)}\n</memory>`,
      expectedOrigin: 'origin="Completed Quests / ',
      expectedRem: /일부 항목 제거됨: .*Active Quests/,
    },
  ];

  for (const c of dstCases) {
    const d0 = await processRequestTurn({
      scopeKey: `v0717-r2-major3-${c.name}`,
      currRawMessages: [staticSys, a0, { role: 'system', content: c.prev }, u1],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeRelocateJev(),
      nowMs: 1000,
    });
    const d1 = await processRequestTurn({
      scopeKey: `v0717-r2-major3-${c.name}`,
      currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: c.curr }, u2],
      prevScopeState: d0.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeRelocateJev(),
      nowMs: 2000,
    });
    const d1Delta = d1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.match(d1Delta, c.expectedRem, `${c.name}: removal label mismatch`);
    assert.ok(d1Delta.includes(c.expectedOrigin), `${c.name}: expected ${c.expectedOrigin} in delta:\n${d1Delta}`);
    assert.ok(d1Delta.includes(shortQuest), `${c.name}: moved quest text missing`);
  }
});

test('v0.7.17-R3: direct ledger-key reuse checks sectionOrigin for same-ordinal XML <entry> moves', async () => {
  const { DELTA_MSG_NAME } = await import('../src/scope.js');
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', content: 'turn 3' };
  const a3 = { role: 'assistant', memo: 'a3', content: 'reply 3' };
  const u4 = { role: 'user', memo: 'u4', content: 'turn 4' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const staticSys = {
    role: 'system',
    content: 'You are a storyteller. Maintain continuity and respect the relevant details of the story. '.repeat(33),
  };
  const head =
    '# Long-term Memory\n' +
    'Session instructions: Use this archive to track the party and its quests as they move through the region. '.repeat(3);
  const body = Array.from(
    { length: 30 },
    (_, i) =>
      `Day ${i + 1}. The group negotiated a price for the next voyage and returned to the north gate for inspection. The guard noted the safe return of all the crew in the notebook.`
  ).join('\n');
  const q2 =
    '- Ask the captain about the mysterious ship that passed through the bay last week.';
  const q3 =
    '- Pick up the shipment of rare medicines from the apothecary outside the city walls.';
  const longQuest =
    '- Retrieve the surveyor’s notes from the library and bring them back to the navigator at the port. The surveyor mentioned a second set of notes hidden in a locked desk in the captain’s quarters. Bring the matching brass key.';
  const entry = (t) => `<entry>${t}</entry>`;
  const makeBoard = (phase) =>
    [
      head,
      '<memory>',
      '<active>',
      entry(q2),
      ...(phase === 1 ? [entry(longQuest)] : []),
      '</active>',
      '<completed>',
      ...(phase === 2 ? [entry(longQuest)] : []),
      entry(q3),
      '</completed>',
      '</memory>',
      '## Journal',
      body,
    ].join('\n');

  const makeL2RelocateJev = () => async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.96,
      boundaryLevel: h.candidates.find((c) => c.level === 'L2_section')?.level || h.candidates[0]?.level || 'L4_message',
      boundaryConfidence: 0.95,
      sourceCategory: 'memory_summary',
      sourceConfidence: 0.95,
      contradictionProb: 0.15,
      priorityScore: 1.8,
    })),
    callCount: 1,
  });

  for (const debugLogging of [true, false]) {
    const settings = { ...DEFAULT_SETTINGS, debugLogging };
    const r0 = await processRequestTurn({
      scopeKey: `v0717-r3-xml-ord-${debugLogging}`,
      currRawMessages: [staticSys, a0, { role: 'system', content: makeBoard(0) }, u1],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeL2RelocateJev(),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `v0717-r3-xml-ord-${debugLogging}`,
      currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: makeBoard(1) }, u2],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeL2RelocateJev(),
      nowMs: 2000,
    });
    const d1 = r1.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1)?.content || '';
    assert.ok(d1.includes('origin="&lt;active&gt; / '), `turn 1 origin mismatch (debug=${debugLogging}):\n${d1}`);
    assert.ok(d1.includes(longQuest), `turn 1 missing quest text (debug=${debugLogging})`);

    const r2 = await processRequestTurn({
      scopeKey: `v0717-r3-xml-ord-${debugLogging}`,
      currRawMessages: [staticSys, a0, u1, a1, u2, a2, { role: 'system', content: makeBoard(2) }, u3],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeL2RelocateJev(),
      nowMs: 3000,
    });
    const d2 = r2.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1)?.content || '';
    assert.match(d2, /일부 항목 제거됨: .*<active>/, `turn 2 must report removal from <active> (debug=${debugLogging})`);
    assert.ok(d2.includes('origin="&lt;completed&gt; / '), `turn 2 must emit <completed> destination (debug=${debugLogging}):\n${d2}`);
    assert.ok(d2.includes('supersedes="T1-1"'), `turn 2 must supersede T1-1 (debug=${debugLogging}):\n${d2}`);
    assert.ok(d2.includes(longQuest), `turn 2 missing moved quest text (debug=${debugLogging})`);
    assert.doesNotMatch(d2, /Still active \(unchanged\)/, `turn 2 must NOT collapse into Still active (debug=${debugLogging})`);

    const r3 = await processRequestTurn({
      scopeKey: `v0717-r3-xml-ord-${debugLogging}`,
      currRawMessages: [staticSys, a0, u1, a1, u2, a2, u3, a3, { role: 'system', content: makeBoard(2) }, u4],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeL2RelocateJev(),
      nowMs: 4000,
    });
    const d3 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1)?.content || '';
    assert.equal(d3, d2, `turn 3 must preserve turn 2 delta cleanly (debug=${debugLogging})`);
  }
});

test('v0.7.18-P1/P2/P3: ordinary hunk coalescing, narrow overflow fallback, lossless compact multi-entry delta, and diagnostics', async () => {
  const { DELTA_MSG_NAME } = await import('../src/scope.js');
  const { estimateTokens } = await import('../src/config.js');
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const staticTail = { role: 'system', content: 'Tail static note. '.repeat(20) };

  // 1) P1: 40 scattered edits in large msg_0 coalesce to <=12 hunks and prevent batch saturation
  const makeMsg0 = (edited) => {
    const out = ['# Giant World Doc'];
    for (let s = 0; s < 2; s++) {
      out.push(`## Section_${s}`);
      for (let i = 0; i < 20; i++) {
        out.push(`- Item ${s}_${i}: ${edited ? `UPDATED_${s}_${i}` : `ORIGINAL_${s}_${i}`}`);
        for (let k = 0; k < 5; k++) {
          out.push(`  Padding line ${s}_${i}_${k}: unchanged background archive lore entry.`);
        }
      }
    }
    return out.join('\n');
  };
  let seenHunkCount = 0;
  const r0 = await processRequestTurn({
    scopeKey: 'v0718-p1-coalesce',
    currRawMessages: [{ role: 'system', content: makeMsg0(false) }, staticTail, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => {
      seenHunkCount = hunks.length;
      return {
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: h.candidates[0]?.level || 'L4_message',
          boundaryConfidence: 0.9,
          sourceCategory: 'memory_summary',
          sourceConfidence: 0.9,
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      };
    },
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'v0718-p1-coalesce',
    currRawMessages: [{ role: 'system', content: makeMsg0(true) }, staticTail, a0, u1],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => {
      seenHunkCount = hunks.length;
      return {
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: h.candidates[0]?.level || 'L4_message',
          boundaryConfidence: 0.9,
          sourceCategory: 'memory_summary',
          sourceConfidence: 0.9,
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      };
    },
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.ok(seenHunkCount <= 12, `expected coalesced <=12 hunks sent to JEV, got ${seenHunkCount}`);
  assert.equal(r1.diag.overflowFallbackCount ?? 0, 0);
  const d1 = r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  for (let s = 0; s < 2; s++) {
    for (let i = 0; i < 20; i++) {
      assert.ok(d1.includes(`UPDATED_${s}_${i}`), `missing UPDATED_${s}_${i} in delta`);
    }
  }

  // 2) P1 + P3: Forced overflow picks narrow L0_line/small L1_paragraph over giant L2_section and emits debug-only metrics
  const makeMultiSec = (edited) => {
    const out = ['# Multi'];
    for (let s = 0; s < 14; s++) {
      out.push(`## BigSec_${s}`);
      out.push(`- Flag_${s}: ${edited ? `ON_${s}` : `OFF_${s}`}`);
      out.push('');
      for (let k = 0; k < 28; k++) {
        out.push(`  Unchanged detail ${s}_${k}: long narrative background text repeating steady facts for size.`);
      }
    }
    return out.join('\n');
  };
  let offMsgs;
  let onMsgs;
  for (const debugLogging of [true, false]) {
    const o0 = await processRequestTurn({
      scopeKey: `v0718-p1-overflow-${debugLogging}`,
      currRawMessages: [{ role: 'system', content: makeMultiSec(false) }, a0],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging, maxJevCallsPerTurn: 1 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.slice(0, 12).map(() => null) }),
      nowMs: 1000,
    });
    const o1 = await processRequestTurn({
      scopeKey: `v0718-p1-overflow-${debugLogging}`,
      currRawMessages: [{ role: 'system', content: makeMultiSec(true) }, a0, u1],
      prevScopeState: o0.nextScopeState,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging, maxJevCallsPerTurn: 1 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: [] }),
      nowMs: 2000,
    });
    assert.equal(o1.outcome, 'relocated');
    const delta = o1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.ok(estimateTokens(delta) < 1200, `narrow overflow fallback must stay compact, got ${estimateTokens(delta)} tok`);
    for (let s = 0; s < 14; s++) {
      assert.ok(delta.includes(`ON_${s}`), `missing ON_${s}`);
    }
    if (debugLogging) {
      assert.equal(o1.diag.overflowFallbackCount, 14);
      assert.ok(o1.diag.overflowFallbackTok > 0 && o1.diag.overflowFallbackTok < 1200);
      onMsgs = o1.messages;
    } else {
      assert.equal(o1.diag.overflowFallbackCount, undefined);
      assert.equal(o1.diag.overflowFallbackTok, undefined);
      offMsgs = o1.messages;
    }
  }
  assert.deepEqual(onMsgs, offMsgs, 'debugLogging must not alter emitted messages');

  // 3) P2: formatDeltaMarkdown stays unchanged for <8 items and compacts losslessly for >=8 items
  const sampleItems = Array.from({ length: 12 }, (_, i) => ({
    mode: i === 0 ? 'update' : 'full',
    contentLabel: `T2-${i + 1}`,
    ...(i === 0 ? { replaces: 'T1-1' } : {}),
    sourceCategory: 'memory_summary',
    sourceLabel: `기억·요약 · 출처: \`Active\` · System #${i + 1}`,
    plainOrigin: `Active / System #${i + 1}`,
    priority: i === 1 ? 1.8 : 1,
    strongOverrideWarning: i === 1,
    text: `Fact ${i + 1}: steady entry value.`,
  }));
  const normalMd = formatDeltaMarkdown(2, sampleItems, { compact: false });
  const compactMd = formatDeltaMarkdown(2, sampleItems);
  assert.ok(normalMd.includes('### [기억·요약'), 'non-compact mode preserves ### heading');
  assert.ok(!compactMd.includes('### [기억·요약'), 'compact mode (>=8 active) omits duplicate ### heading');
  assert.ok(compactMd.includes('supersedes="T1-1"'));
  assert.ok(compactMd.includes('priority="high"'));
  assert.ok(compactMd.includes('conflict_override="true"'));
  assert.ok(!compactMd.includes('priority="normal"'), 'compact mode omits default priority="normal"');
  for (const it of sampleItems) {
    assert.ok(compactMd.includes(it.text), `compact mode must be lossless: missing ${it.text}`);
    assert.ok(compactMd.includes(`origin="${it.plainOrigin}"`));
  }
  assert.ok(estimateTokens(compactMd) < estimateTokens(normalMd), 'compact mode must save tokens');

  // Verify a 16-entry delta stays relocated when compact formatting fits under maxDeltaTokens while verbose would exceed it
  const sixteenItems = Array.from({ length: 16 }, (_, i) => ({
    mode: 'full',
    contentLabel: `T1-${i + 1}`,
    sourceCategory: 'memory_summary',
    sourceLabel: `기억·요약 · 출처: \`BigSec_${i}\` · System #1`,
    plainOrigin: `BigSec_${i} / System #1`,
    priority: 1,
    strongOverrideWarning: false,
    text: `- Flag_${i}: ON_${i}`,
  }));
  const verbose16Tok = estimateTokens(formatDeltaMarkdown(1, sixteenItems, { compact: false }));
  const compact16Tok = estimateTokens(formatDeltaMarkdown(1, sixteenItems));
  assert.ok(compact16Tok < verbose16Tok, `expected compact16 (${compact16Tok}) < verbose16 (${verbose16Tok})`);

  // 4) P3: continuityFallbackMatched surfaces only when debugLogging=true
  const head = 'Session instructions: Use this archive to track the party and its quests across the region. '.repeat(3);
  const body = Array.from(
    { length: 36 },
    (_, i) => `Day ${i + 1}. Steady expedition record stored in the logbook with port watch details.`
  ).join('\n');
  const staticSys = { role: 'system', content: 'STATIC_SYS '.repeat(40) };
  let cfOnMsgs;
  let cfOffMsgs;
  for (const debugLogging of [true, false]) {
    const c0 = await processRequestTurn({
      scopeKey: `v0718-p3-cf-${debugLogging}`,
      currRawMessages: [staticSys, a0, { role: 'system', content: [head, 'Loc: Inn', body].join('\n') }, u1],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: h.candidates[0]?.level || 'L4_message',
          boundaryConfidence: 0.9,
          sourceCategory: 'memory_summary',
          sourceConfidence: 0.9,
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      }),
      nowMs: 1000,
    });
    const c1 = await processRequestTurn({
      scopeKey: `v0718-p3-cf-${debugLogging}`,
      currRawMessages: [staticSys, a0, u1, a1, { role: 'system', content: [head, 'Loc: Pier', body].join('\n') }, u2],
      prevScopeState: c0.nextScopeState,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.9,
          boundaryLevel: h.candidates[0]?.level || 'L4_message',
          boundaryConfidence: 0.9,
          sourceCategory: 'memory_summary',
          sourceConfidence: 0.9,
          contradictionProb: 0.1,
          priorityScore: 1,
        })),
      }),
      nowMs: 2000,
    });
    if (debugLogging) {
      assert.equal(c1.diag.continuityFallbackMatched, 1);
      cfOnMsgs = c1.messages;
    } else {
      assert.equal(c1.diag.continuityFallbackMatched, undefined);
      cfOffMsgs = c1.messages;
    }
  }
  assert.deepEqual(cfOnMsgs, cfOffMsgs);
});

test('v0.7.18-round2: B1, M1-M6, N1-N2, and S1 regressions', async () => {
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', content: 'turn 3' };
  const a3 = { role: 'assistant', memo: 'a3', content: 'reply 3' };
  const u4 = { role: 'user', memo: 'u4', content: 'turn 4' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const reloc = (h, level = 'L0_line', cat = 'other_dynamic') => ({
    hunkId: h.id,
    action: 'relocate_to_tail',
    actionConfidence: 0.95,
    boundaryLevel: level,
    boundaryConfidence: 0.95,
    sourceCategory: cat,
    sourceConfidence: 0.95,
    contradictionProb: 0.05,
    priorityScore: 1,
  });

  // B1: 38 hunks with 3-call limit (evaluateHunksWithJev real batching [12, 12, 12] + 2 overflow)
  // Two overflow additions in shifted rolling memory share their first 64 chars -> both kept & ref on re-retrieval
  const sharedHeader =
    'Campaign Log 2026-12-25 | Source: Harbor Watch Dispatch Archive — ';
  const memHead =
    'Session rolling memory ledger tracking harbor watch events across turns. '.repeat(3);
  const memFillA = Array.from(
    { length: 20 },
    (_, i) => `Static record A${i}: steady patrol report stored at the northern stone quay.`
  ).join('\n');
  const memFillB = Array.from(
    { length: 12 },
    (_, i) => `Static record B${i}: steady patrol report stored at the southern stone quay.`
  ).join('\n');
  const memFillC = Array.from(
    { length: 4 },
    (_, i) => `Static record C${i}: steady patrol report stored at the eastern stone quay.`
  ).join('\n');
  const memFillD = Array.from(
    { length: 4 },
    (_, i) => `Static record D${i}: steady patrol report stored at the western stone quay.`
  ).join('\n');
  const tailSections = Array.from({ length: 36 }, (_, i) => [
    `## Sec${i}`,
    `Value ${i}: steady baseline text before edit.`,
  ]);
  const makeB1Raw = (mode) => {
    const sysMsgs = tailSections.map(([h, line], i) => ({
      role: 'system',
      content: `${h}\n${mode >= 1 ? `Value ${i}: edited entry ${mode} value.` : line}\n${'Padding detail for section. '.repeat(4)}`,
    }));
    const hasExtras = mode === 1 || mode === 3;
    const memText = [
      memHead,
      memFillA,
      ...(hasExtras ? [`${sharedHeader}Episode Alpha: northern gate opened.`] : []),
      memFillB,
      ...(hasExtras ? [`${sharedHeader}Episode Beta: harbor beacon lit.`] : []),
      memFillC,
      ...(mode === 2 ? [`${sharedHeader}Episode Gamma: lantern signal sent.`] : []),
      memFillD,
    ].join('\n');
    return [
      ...sysMsgs,
      a0,
      ...(mode === 0
        ? [{ role: 'system', content: memText }, u1]
        : mode === 1
          ? [u1, a1, { role: 'system', content: memText }, u2]
          : mode === 2
            ? [u1, a1, u2, a2, { role: 'system', content: memText }, u3]
            : [u1, a1, u2, a2, u3, a3, { role: 'system', content: memText }, u4]),
    ];
  };
  const b1BatchSizes = [];
  const b1Fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const ids = new Set();
    for (const qk of Object.keys(body.questions || {})) {
      const m = /^(h\d+)_/.exec(qk);
      if (m) ids.add(m[1]);
    }
    b1BatchSizes.push(ids.size);
    const answers = {};
    for (const qk of Object.keys(body.questions || {})) {
      if (qk.endsWith('_action')) answers[qk] = { choice: 'relocate_to_tail', confidence: 0.95 };
      else if (qk.endsWith('_boundary')) answers[qk] = { choice: 'L0_line', confidence: 0.95 };
      else if (qk.endsWith('_source')) answers[qk] = { choice: 'memory_summary', confidence: 0.95 };
      else if (qk.endsWith('_contradiction')) answers[qk] = { choice: 'false', confidence: 0.95 };
      else if (qk.endsWith('_priority')) answers[qk] = { choice: 'normal', confidence: 0.95 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ model: 'mock-jev', answers, usage: { input_tokens: 10, cost: 0 } });
      },
    };
  };
  const b1Settings = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    maxJevCallsPerTurn: 3,
    adaptiveTailRefinement: false,
    maxChangeRatio: 0.8,
  };
  const b1r0 = await processRequestTurn({
    scopeKey: 'v0718-b1',
    currRawMessages: makeB1Raw(0),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: b1Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: b1Fetch }),
    nowMs: 1000,
  });
  const b1r1 = await processRequestTurn({
    scopeKey: 'v0718-b1',
    currRawMessages: makeB1Raw(1),
    prevScopeState: b1r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: b1Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: b1Fetch }),
    nowMs: 2000,
  });
  assert.equal(b1r1.outcome, 'relocated');
  assert.deepEqual(b1BatchSizes, [12, 12, 12], 'expected 3x12 batching with 2 overflow');
  const b1Delta = b1r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(b1Delta.includes('Episode Alpha'), 'first shared-prefix overflow entry must be kept');
  assert.ok(b1Delta.includes('Episode Beta'), 'second shared-prefix overflow entry must not be dropped');
  assert.equal(b1r1.diag.overflowFallbackCount, 2);
  // T2 drops both entries, T3 re-retrieves both exact entries -> both hit mode: 'ref'
  const b1r2 = await processRequestTurn({
    scopeKey: 'v0718-b1',
    currRawMessages: makeB1Raw(2),
    prevScopeState: b1r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: b1Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L0_line', 'other_dynamic')) }),
    nowMs: 3000,
  });
  const b1r3 = await processRequestTurn({
    scopeKey: 'v0718-b1',
    currRawMessages: makeB1Raw(3),
    prevScopeState: b1r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: b1Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L0_line', 'other_dynamic')) }),
    nowMs: 4000,
  });
  const b1r3Items = b1r3.nextScopeState.ledger.turns.at(-1).items;
  assert.ok(b1r3Items.filter((i) => i.mode === 'ref').length >= 2, 're-retrieved shared-prefix entries must hit mode: ref');

  // M1: 16 scattered HP edits + unchanged biographies stay relocated
  const stats = (v) =>
    [
      '## Party',
      ...Array.from({ length: 16 }, (_, i) => [
        `Member ${i} HP: ${v ? 70 : 90}`,
        `Biography ${i}: ${'A member of the southern guard, trained at the old keep and a veteran of several expeditions. '.repeat(2)}`,
      ]).flat(),
    ].join('\n');
  const m1r0 = await processRequestTurn({
    scopeKey: 'v0718-m1',
    currRawMessages: [{ role: 'system', content: stats(0) }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
    nowMs: 1000,
  });
  const m1r1 = await processRequestTurn({
    scopeKey: 'v0718-m1',
    currRawMessages: [{ role: 'system', content: stats(1) }, a0, u1],
    prevScopeState: m1r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
    nowMs: 2000,
  });
  assert.equal(m1r1.outcome, 'relocated');
  assert.ok(m1r1.diag.changeRatio < 0.1, `expected raw changeRatio < 0.1, got ${m1r1.diag.changeRatio}`);

  // M2: 24 distinct inventory items removed under ## Inventory keep every item name in compact removals
  const inv = (more) =>
    [
      '## Inventory',
      ...Array.from({ length: 24 }, (_, i) => [
        ...(more ? [`- Expired potion ${i}`] : []),
        `- Journal ${i}: Unchanged account of past travels and meetings from the first campaign in the northern coastal region.`,
      ]).flat(),
    ].join('\n');
  const m2r0 = await processRequestTurn({
    scopeKey: 'v0718-m2',
    currRawMessages: [{ role: 'system', content: inv(true) }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
    nowMs: 1000,
  });
  const m2r1 = await processRequestTurn({
    scopeKey: 'v0718-m2',
    currRawMessages: [{ role: 'system', content: inv(false) }, a0, u1],
    prevScopeState: m2r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
    nowMs: 2000,
  });
  assert.equal(m2r1.outcome, 'relocated');
  const m2Delta = m2r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(m2Delta.includes('Inventory'), 'removal must keep section origin');
  for (let i = 0; i < 24; i++) {
    assert.ok(m2Delta.includes(`Expired potion ${i}`), `missing removed item Expired potion ${i}`);
  }

  // M3: changing compact group membership must NOT supersede still-active facts (including after blueprint reuse)
  const partyDoc = (v, skip = -1) =>
    [
      '## Party',
      ...Array.from({ length: 24 }, (_, i) => [
        `Member ${i} HP: ${i === skip ? 60 : v}`,
        ...Array.from({ length: 5 }, (_, j) => `Backstory ${i}-${j}: original character record`),
      ]).flat(),
    ].join('\n');
  const m3Turns = [partyDoc(50), partyDoc(60), partyDoc(70, 1), partyDoc(80, 1), partyDoc(90, 1)];
  let m3Prev = null;
  const m3Results = [];
  const m3Chat = [[a0], [a0, u1], [a0, u1, a1, u2], [a0, u1, a1, u2, a2, u3], [a0, u1, a1, u2, a2, u3, a3, u4]];
  for (let t = 0; t < m3Turns.length; t++) {
    const r = await processRequestTurn({
      scopeKey: 'v0718-m3',
      currRawMessages: [{ role: 'system', content: m3Turns[t] }, ...m3Chat[t]],
      prevScopeState: m3Prev,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
      nowMs: 1000 + t * 1000,
    });
    m3Prev = r.nextScopeState;
    m3Results.push(r);
  }
  const m3t1Item = m3Results[1].nextScopeState.ledger.turns.at(-1).items.find((i) => i.text?.startsWith('Member 0 '));
  const m3t2Item = m3Results[2].nextScopeState.ledger.turns.at(-1).items.find((i) => i.text?.startsWith('Member 0 '));
  const m3t3Item = m3Results[3].nextScopeState.ledger.turns.at(-1).items.find((i) => i.text?.startsWith('Member 0 '));
  const m3t4Item = m3Results[4].nextScopeState.ledger.turns.at(-1).items.find((i) => i.text?.startsWith('Member 0 '));
  assert.equal(m3t2Item.replaces, undefined, 'T2 group with different members must not supersede T1');
  assert.equal(m3t3Item.replaces, m3t2Item.contentLabel, 'T3 group with identical members should supersede T2');
  assert.equal(m3t4Item.replaces, m3t3Item.contentLabel, 'T4 (blueprint reuse) should still supersede T3');
  assert.notEqual(m3t1Item.key, m3t2Item.key);

  // M5: adjacent headings without blank line & single-line XML with oversized paragraph
  const makeM5Doc = (v) => {
    const active = `## Active\nQuest A: ${v ? 'Defend the bridge now.' : 'Hold the western gate.'}`;
    const completed = `## Completed\nQuest B: Deliver letter.`;
    const giantPara = `<status>${v ? 'HP 77' : 'HP 88'}</status>\n${'Long lore paragraph sentence without any blank line separator. '.repeat(45)}`;
    const fillers = Array.from({ length: 13 }, (_, i) => `## Extra_${i}\nFlag_${i}: ${v ? 'ON' : 'OFF'}`).join('\n\n');
    return [active, completed, giantPara, fillers].join('\n\n').replace(`${active}\n\n${completed}`, `${active}\n${completed}`);
  };
  const m5r0 = await processRequestTurn({
    scopeKey: 'v0718-m5',
    currRawMessages: [{ role: 'system', content: makeM5Doc(false) }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxJevCallsPerTurn: 1 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async () => ({ ok: true, callCount: 1, decisions: [] }),
    nowMs: 1000,
  });
  const m5r1 = await processRequestTurn({
    scopeKey: 'v0718-m5',
    currRawMessages: [{ role: 'system', content: makeM5Doc(true) }, a0, u1],
    prevScopeState: m5r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxJevCallsPerTurn: 1 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async () => ({ ok: true, callCount: 1, decisions: [] }),
    nowMs: 2000,
  });
  const m5Delta = m5r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(m5Delta.includes('Defend the bridge now.'));
  assert.equal(m5Delta.includes('Quest B: Deliver letter.'), false, 'overflow must not cross into ## Completed');
  assert.ok(m5Delta.includes('<status>HP 77</status>'));
  assert.equal(m5Delta.includes('Long lore paragraph sentence'), false, 'deduplicated L0 XML must pick compact L2 over giant paragraph');

  // M6: overflow L0 <-> L1 boundary changes & mixed L0 -> L2 -> L0 never emit stale ref
  const m6Static = { role: 'system', content: 'Archive world lore unchanged. '.repeat(120) };
  const makeM6Doc = (loc, step) => {
    const pad = Array.from(
      { length: 14 },
      (_, i) => `## Pad_${i}\nKey_${i}: ${step}`
    ).join('\n\n');
    return `## Scene\nLocation: ${loc}\nWeather: cloudy with light rain.\n\nSupplies in good condition, weather favorable, no sign of raiders. ${'Trail steady. '.repeat(8)}\n\n${pad}`;
  };
  const m6LongLoc = 'The abandoned watch tower by the pier';
  // T0 baseline has Initial; T1 Cliffs (L0), T2 long watch tower (L1), T3 Cliffs (L0)
  const m6Docs = [
    makeM6Doc('Initial', 0),
    makeM6Doc('Cliffs', 1),
    makeM6Doc(m6LongLoc, 2),
    makeM6Doc('Cliffs', 3),
  ];
  let m6Prev = null;
  const m6Out = [];
  for (let t = 0; t < m6Docs.length; t++) {
    const r = await processRequestTurn({
      scopeKey: 'v0718-m6',
      currRawMessages: [m6Static, { role: 'system', content: m6Docs[t] }, ...m3Chat[t]],
      prevScopeState: m6Prev,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxJevCallsPerTurn: 1 },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async () => ({ ok: true, callCount: 1, decisions: [] }),
      nowMs: 1000 + t * 1000,
    });
    m6Prev = r.nextScopeState;
    m6Out.push(r);
  }
  const m6Items = (idx) =>
    m6Out[idx].nextScopeState.ledger.turns.at(-1).items.filter((i) => i.plainOrigin?.includes('Scene'));
  const t1Loc = m6Items(1)[0];
  const t2Loc = m6Items(2)[0];
  const t3Loc = m6Items(3)[0];
  assert.equal(t1Loc.text.includes('Weather:'), false, 'T1 Cliffs must select L0_line');
  assert.equal(t2Loc.text.includes('Weather:'), true, 'T2 long watch tower must select L1_paragraph');
  assert.equal(t3Loc.text.includes('Weather:'), false, 'T3 Cliffs must select L0_line');
  assert.equal(t1Loc.mode, 'full');
  assert.equal(t2Loc.mode, 'update');
  assert.equal(t2Loc.replaces, t1Loc.contentLabel);
  assert.equal(t3Loc.mode, 'update', 'returning to Cliffs after intervening watchtower must NOT emit stale ref');
  assert.equal(t3Loc.replaces, t2Loc.contentLabel);

  // Mixed boundary L0 -> L2 -> L0 must also refuse stale ref
  const makeMixDoc = (loc, extra) =>
    `## Scene\nLocation: ${loc}\nNote: ${extra}\n\n${'Background archive text line. '.repeat(90)}`;
  const mx0 = await processRequestTurn({
    scopeKey: 'v0718-m6-mix',
    currRawMessages: [{ role: 'system', content: makeMixDoc('Inn', 'calm') }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L0_line')) }),
    nowMs: 1000,
  });
  const mx1 = await processRequestTurn({
    scopeKey: 'v0718-m6-mix',
    currRawMessages: [{ role: 'system', content: makeMixDoc('Cliffs', 'calm') }, a0, u1],
    prevScopeState: mx0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L0_line')) }),
    nowMs: 2000,
  });
  const mx2 = await processRequestTurn({
    scopeKey: 'v0718-m6-mix',
    currRawMessages: [{ role: 'system', content: makeMixDoc('Harbor', 'windy') }, a0, u1, a1, u2],
    prevScopeState: mx1.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L2_section')) }),
    nowMs: 3000,
  });
  const mx3 = await processRequestTurn({
    scopeKey: 'v0718-m6-mix',
    currRawMessages: [{ role: 'system', content: makeMixDoc('Cliffs', 'windy') }, a0, u1, a1, u2, a2, u3],
    prevScopeState: mx2.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L0_line')) }),
    nowMs: 4000,
  });
  const mx3Loc = mx3.nextScopeState.ledger.turns.at(-1).items.find((i) => i.plainOrigin?.includes('Scene'));
  assert.notEqual(mx3Loc?.mode, 'ref', 'L0->L2->L0 must refuse stale ref');

  // N1: compact groups covered by a selected contiguous L2_section deduplicate to 1 entry and stay under maxDeltaTokens: 1000
  const n1Doc = (v) =>
    [
      '## Party',
      ...Array.from({ length: 23 }, (_, i) => [
        `Member ${i} HP: ${v ? 70 : 60}`,
        ...Array.from({ length: 5 }, (_, j) => `Notes ${i}-${j}: on duty`),
      ]).flat(),
    ].join('\n');
  assert.ok(n1Doc(false).length < 4000, `expected <4000 chars for L2_section candidate, got ${n1Doc(false).length}`);
  const n1r0 = await processRequestTurn({
    scopeKey: 'v0718-n1',
    currRawMessages: [{ role: 'system', content: n1Doc(false) }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxDeltaTokens: 1000 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => reloc(h, h.candidates.some((c) => c.level === 'L2_section') ? 'L2_section' : 'L0_line')),
    }),
    nowMs: 1000,
  });
  const n1r1 = await processRequestTurn({
    scopeKey: 'v0718-n1',
    currRawMessages: [{ role: 'system', content: n1Doc(true) }, a0, u1],
    prevScopeState: n1r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxDeltaTokens: 1000 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => reloc(h, h.candidates.some((c) => c.level === 'L2_section') ? 'L2_section' : 'L0_line')),
    }),
    nowMs: 2000,
  });
  const n1Delta = n1r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.equal(n1r1.outcome, 'relocated');
  assert.equal(n1r1.nextScopeState.ledger.turns.at(-1).items.length, 1, 'L2_section must deduplicate compact groups to 1 entry');
  assert.ok(n1r1.diag.projectedDeltaTok <= 1000, `expected <=1000 delta tok, got ${n1r1.diag.projectedDeltaTok}`);
  assert.equal((n1Delta.match(/Member 0 HP: 70/g) || []).length, 1, 'Member 0 must appear exactly once');

  // N2: overflowFallbackCount counts all assigned overflow decisions even when ref-only (overflowFallbackTok === 0)
  const n2Static = Array.from({ length: 12 }, (_, i) => ({
    role: 'system',
    content: `## Town ${i}\nPassage: open\nEstablished location ${i}: ${'Standing orders for the northern sentry. '.repeat(3)}`,
  }));
  const n2Edited = (step) =>
    n2Static.map((m, i) => ({
      role: 'system',
      content: m.content.replace('Passage: open', `Passage: step_${step}_${i}`),
    }));
  const n2Common = '- [Royal expedition record | Day 16 | Northern capital | Patrol report] ';
  const n2Card = (hasEntries) =>
    [
      '# Patrol log',
      'The party is stationed in the northern capital. '.repeat(48),
      '## Reports',
      ...Array.from({ length: 10 }, (_, i) => [
        ...(hasEntries && i === 1 ? [`${n2Common}Alina recovered the key.`] : []),
        ...(hasEntries && i === 8 ? [`${n2Common}Marek is missing.`] : []),
        `Archive note ${i}: the watch continues at dawn on every day of the week.`,
      ]).flat(),
    ].join('\n');
  const n2Raw = (t) => [
    ...n2Edited(t),
    a0,
    ...(t === 0
      ? [{ role: 'system', content: n2Card(false) }, u1]
      : t === 1
        ? [u1, a1, { role: 'system', content: n2Card(true) }, u2]
        : t === 2
          ? [u1, a1, u2, a2, { role: 'system', content: n2Card(false) }, u3]
          : [u1, a1, u2, a2, u3, a3, { role: 'system', content: n2Card(true) }, u4]),
  ];
  const n2Fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const answers = {};
    for (const qk of Object.keys(body.questions || {})) {
      if (qk.endsWith('_action')) answers[qk] = { choice: 'relocate_to_tail', confidence: 0.98 };
      else if (qk.endsWith('_boundary')) answers[qk] = { choice: 'L0_line', confidence: 0.98 };
      else if (qk.endsWith('_source')) answers[qk] = { choice: 'other_dynamic', confidence: 0.98 };
      else if (qk.endsWith('_contradiction')) answers[qk] = { choice: 'false', confidence: 0.98 };
      else if (qk.endsWith('_priority')) answers[qk] = { choice: 'normal', confidence: 0.98 };
    }
    return { ok: true, status: 200, async text() { return JSON.stringify({ model: 'mock-jev', answers, usage: { input_tokens: 10, cost: 0 } }); } };
  };
  const n2Settings = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    maxJevCallsPerTurn: 1,
    adaptiveTailRefinement: false,
    blueprintReuseEnabled: false,
  };
  const n2r0 = await processRequestTurn({
    scopeKey: 'v0718-n2',
    currRawMessages: n2Raw(0),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: n2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: n2Fetch }),
    nowMs: 1000,
  });
  const n2r1 = await processRequestTurn({
    scopeKey: 'v0718-n2',
    currRawMessages: n2Raw(1),
    prevScopeState: n2r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: n2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: n2Fetch }),
    nowMs: 2000,
  });
  assert.equal(n2r1.diag.overflowFallbackCount, 2);
  assert.ok(n2r1.diag.overflowFallbackTok > 0);
  const n2r2 = await processRequestTurn({
    scopeKey: 'v0718-n2',
    currRawMessages: n2Raw(2),
    prevScopeState: n2r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: n2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: n2Fetch }),
    nowMs: 3000,
  });
  const n2r3 = await processRequestTurn({
    scopeKey: 'v0718-n2',
    currRawMessages: n2Raw(3),
    prevScopeState: n2r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: n2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: n2Fetch }),
    nowMs: 4000,
  });
  const n2r3Shifted = n2r3.nextScopeState.ledger.turns.at(-1).items.filter((i) => i.key.includes('shifted'));
  assert.equal(n2r3Shifted.length, 2);
  assert.ok(n2r3Shifted.every((i) => i.mode === 'ref'), 'both re-retrieved overflow entries must be ref');
  assert.equal(n2r3.diag.overflowFallbackCount, 2);
  assert.equal(n2r3.diag.overflowFallbackTok, 0, 'reference-only overflow must report 0 active overflow tokens');

  // S1: real 16-entry processRequestTurn budget stays relocated under ceiling where verbose would rebase
  const s1Static = { role: 'system', content: 'Archive static rules. '.repeat(120) };
  const s1Doc = (v) =>
    Array.from({ length: 16 }, (_, i) => `## Sec_${i}\n- Flag_${i}: ${v ? `ON_${i}` : `OFF_${i}`}`).join('\n\n');
  const s1Items = Array.from({ length: 16 }, (_, i) => ({
    mode: 'full',
    contentLabel: `T1-${i + 1}`,
    sourceCategory: 'memory_summary',
    sourceLabel: `기억·요약 · 출처: \`Sec_${i}\` · System #1`,
    plainOrigin: `Sec_${i} / System #1`,
    priority: 1,
    strongOverrideWarning: false,
    text: `- Flag_${i}: ON_${i}`,
  }));
  const s1VerboseTok = estimateTokens(formatDeltaMarkdown(1, s1Items, { compact: false }));
  const s1CompactTok = estimateTokens(formatDeltaMarkdown(1, s1Items));
  const s1Ceiling = Math.floor((s1VerboseTok + s1CompactTok) / 2);
  const s1r0 = await processRequestTurn({
    scopeKey: 'v0718-s1',
    currRawMessages: [s1Static, { role: 'system', content: s1Doc(false) }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxDeltaTokens: s1Ceiling, maxJevCallsPerTurn: 2 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => reloc(h, 'L0_line', 'memory_summary')),
    }),
    nowMs: 1000,
  });
  const s1r1 = await processRequestTurn({
    scopeKey: 'v0718-s1',
    currRawMessages: [s1Static, { role: 'system', content: s1Doc(true) }, a0, u1],
    prevScopeState: s1r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, maxDeltaTokens: s1Ceiling, maxJevCallsPerTurn: 2 },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => reloc(h, 'L0_line', 'memory_summary')),
    }),
    nowMs: 2000,
  });
  assert.equal(s1r1.outcome, 'relocated', `expected relocated under ceiling ${s1Ceiling} (compact=${s1CompactTok}, verbose=${s1VerboseTok})`);
});

test('v0.7.18-round3: bracketed multi-section identity (B1), sparse/grouped + equals + unlabeled conflict checks (M1), multi-field overflow non-supersession (M2)', async () => {
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', content: 'turn 3' };
  const a3 = { role: 'assistant', memo: 'a3', content: 'reply 3' };
  const u4 = { role: 'user', memo: 'u4', content: 'turn 4' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const chatHist = [
    [a0],
    [a0, u1],
    [a0, u1, a1, u2],
    [a0, u1, a1, u2, a2, u3],
    [a0, u1, a1, u2, a2, u3, a3, u4],
  ];
  const reloc = (h, level = 'L0_line', cat = 'other_dynamic') => ({
    hunkId: h.id,
    action: 'relocate_to_tail',
    actionConfidence: 0.95,
    boundaryLevel: level,
    boundaryConfidence: 0.95,
    sourceCategory: cat,
    sourceConfidence: 0.95,
    contradictionProb: 0.05,
    priorityScore: 1,
  });

  // B1: 8 bracketed [Member 1]..[Member 8] sections under ## Party with identical HP/Mana layouts
  const makeBracketSheet = (v) =>
    [
      '## Party',
      ...Array.from({ length: 8 }, (_, i) => {
        const n = i + 1;
        return [
          `[Member ${n}]`,
          `HP: ${v ? 70 + i : 90 + i}`,
          `Biography ${n}: ${'Veteran guard trained at the southern watchtower who accompanied the expedition across the coastal ridge. '.repeat(3)}`,
          `Mana: ${v ? 40 + i : 60 + i}`,
          '',
        ].join('\n');
      }),
    ].join('\n');
  assert.ok(makeBracketSheet(false).length >= 2400, `expected >=2400 chars, got ${makeBracketSheet(false).length}`);
  for (const level of ['L0_line', 'L1_paragraph']) {
    const b0 = await processRequestTurn({
      scopeKey: `v0718-r3-b1-${level}`,
      currRawMessages: [{ role: 'system', content: makeBracketSheet(false) }, a0],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, level)) }),
      nowMs: 1000,
    });
    const b1 = await processRequestTurn({
      scopeKey: `v0718-r3-b1-${level}`,
      currRawMessages: [{ role: 'system', content: makeBracketSheet(true) }, a0, u1],
      prevScopeState: b0.nextScopeState,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, level)) }),
      nowMs: 2000,
    });
    assert.equal(b1.outcome, 'relocated');
    const items = b1.nextScopeState.ledger.turns.at(-1).items;
    assert.equal(items.length, 8, `${level}: all 8 bracketed member groups must survive`);
    assert.equal(new Set(items.map((it) => it.key)).size, 8, `${level}: all 8 keys must be distinct`);
    const delta = b1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    for (let i = 0; i < 8; i++) {
      assert.ok(delta.includes(`HP: ${70 + i}`), `${level}: missing HP ${70 + i}`);
      assert.ok(delta.includes(`Mana: ${40 + i}`), `${level}: missing Mana ${40 + i}`);
      assert.ok(
        items.some((it) => it.sectionOrigin === `Member ${i + 1}`),
        `${level}: missing innermost Member ${i + 1} origin`
      );
    }
  }

  // M1 (1): 24-member >5KB ## Party sheet alternating sparse -> grouped -> sparse refuses stale ref
  const makeParty = (vals) =>
    [
      '## Party',
      ...Array.from({ length: 24 }, (_, i) => [
        `Member ${i} HP: ${vals(i)}`,
        ...Array.from({ length: 5 }, (_, j) => `Backstory ${i}-${j}: original character record`),
      ]).flat(),
    ].join('\n');
  assert.ok(makeParty(() => 50).length > 5000);
  const m1Docs = [
    makeParty(() => 50),
    makeParty((i) => (i <= 1 ? 60 : 50)),
    makeParty(() => 70),
    makeParty((i) => (i <= 1 ? 60 : 70)),
  ];
  let m1Prev = null;
  const m1Out = [];
  for (let t = 0; t < m1Docs.length; t++) {
    const r = await processRequestTurn({
      scopeKey: 'v0718-r3-m1-party',
      currRawMessages: [{ role: 'system', content: m1Docs[t] }, ...chatHist[t]],
      prevScopeState: m1Prev,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
      nowMs: 1000 + t * 1000,
    });
    m1Prev = r.nextScopeState;
    m1Out.push(r);
  }
  const m1t3Items = m1Out[3].nextScopeState.ledger.turns.at(-1).items;
  assert.ok(
    m1t3Items.length >= 2 && m1t3Items.every((it) => it.mode !== 'ref'),
    `sparse->grouped->sparse must NOT emit stale ref: ${JSON.stringify(m1t3Items.map((i) => [i.mode, i.key]))}`
  );

  // M1 (2): equals-delimited HP = 60 with blueprint reuse refuses stale ref
  const makeEqDoc = (hp, note) =>
    `## Status\nMember 0 HP = ${hp}\nNote = ${note}\n\n${'Static lore archive sentence for size. '.repeat(90)}`;
  const eqDocs = [
    makeEqDoc(50, 'calm'),
    makeEqDoc(60, 'calm'),
    makeEqDoc(70, 'alert'),
    makeEqDoc(60, 'alert'),
  ];
  let eqPrev = null;
  const eqOut = [];
  for (let t = 0; t < eqDocs.length; t++) {
    const r = await processRequestTurn({
      scopeKey: 'v0718-r3-m1-eq',
      currRawMessages: [{ role: 'system', content: eqDocs[t] }, ...chatHist[t]],
      prevScopeState: eqPrev,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => reloc(h, t === 2 ? 'L2_section' : 'L0_line')),
      }),
      nowMs: 1000 + t * 1000,
    });
    eqPrev = r.nextScopeState;
    eqOut.push(r);
  }
  const eqT3 = eqOut[3].nextScopeState.ledger.turns.at(-1).items.find((i) => i.plainOrigin?.includes('Status'));
  assert.notEqual(eqT3?.mode, 'ref', 'equals-delimited field reversal after intervening L2 update must refuse stale ref');

  // M1 (3): unlabeled positional lines alternating sparse -> grouped -> sparse refuse stale ref
  const makeUnlab = (vals) =>
    [
      '## Supplies',
      ...Array.from({ length: 24 }, (_, i) => [
        `Member ${i} carries ${vals(i)} torches`,
        ...Array.from({ length: 5 }, (_, j) => `Crate ${i}-${j} stays sealed in storage`),
      ]).flat(),
    ].join('\n');
  const unDocs = [
    makeUnlab(() => 3),
    makeUnlab((i) => (i <= 1 ? 5 : 3)),
    makeUnlab(() => 7),
    makeUnlab((i) => (i <= 1 ? 5 : 7)),
  ];
  let unPrev = null;
  const unOut = [];
  for (let t = 0; t < unDocs.length; t++) {
    const r = await processRequestTurn({
      scopeKey: 'v0718-r3-m1-unlab',
      currRawMessages: [{ role: 'system', content: unDocs[t] }, ...chatHist[t]],
      prevScopeState: unPrev,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
      nowMs: 1000 + t * 1000,
    });
    unPrev = r.nextScopeState;
    unOut.push(r);
  }
  const unT3Items = unOut[3].nextScopeState.ledger.turns.at(-1).items;
  assert.ok(
    unT3Items.length >= 2 && unT3Items.every((it) => it.mode !== 'ref'),
    `unlabeled sparse->grouped->sparse must NOT emit stale ref: ${JSON.stringify(unT3Items.map((i) => [i.mode, i.key]))}`
  );

  // M1 (4): distinct ## Member 1 and ## Member 2 both having HP: do NOT false-conflict on valid mode: 'ref'
  // (for BOTH L0_line and L2_section intervening updates on Member 2!)
  const makeTwoRef = (includeM1, m1Hp, m2Hp) =>
    [
      '# Party',
      ...(includeM1
        ? ['## Member 1', `HP: ${m1Hp}`, 'Bio 1: steady guard record kept unchanged.', '']
        : []),
      '## Member 2',
      `HP: ${m2Hp}`,
      'Bio 2: steady guard record kept unchanged.',
      '',
      'Common archive padding sentence. '.repeat(60),
    ].join('\n');
  for (const m2Level of ['L0_line', 'L2_section']) {
    const tr0 = await processRequestTurn({
      scopeKey: `v0718-r3-m1-sibref-${m2Level}`,
      currRawMessages: [{ role: 'system', content: makeTwoRef(false, 80, 90) }, a0],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h)) }),
      nowMs: 1000,
    });
    const tr1 = await processRequestTurn({
      scopeKey: `v0718-r3-m1-sibref-${m2Level}`,
      currRawMessages: [{ role: 'system', content: makeTwoRef(true, 80, 90) }, a0, u1],
      prevScopeState: tr0.nextScopeState,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L2_section')) }),
      nowMs: 2000,
    });
    const tr2 = await processRequestTurn({
      scopeKey: `v0718-r3-m1-sibref-${m2Level}`,
      currRawMessages: [{ role: 'system', content: makeTwoRef(false, 80, 70) }, a0, u1, a1, u2],
      prevScopeState: tr1.nextScopeState,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, m2Level)) }),
      nowMs: 3000,
    });
    const tr3 = await processRequestTurn({
      scopeKey: `v0718-r3-m1-sibref-${m2Level}`,
      currRawMessages: [{ role: 'system', content: makeTwoRef(true, 80, 70) }, a0, u1, a1, u2, a2, u3],
      prevScopeState: tr2.nextScopeState,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L2_section')) }),
      nowMs: 4000,
    });
    const tr1M1 = tr1.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Member 1');
    const tr2M2 = tr2.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Member 2');
    const tr3M1 = tr3.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Member 1');
    assert.ok(tr1M1 && tr2M2 && tr3M1, `${m2Level}: expected Member 1 & Member 2 items`);
    assert.equal(tr3M1.mode, 'ref', `${m2Level}: sibling [Member 2] HP update must NOT false-conflict with [Member 1] ref`);
    assert.equal(tr3M1.contentLabel, tr1M1.contentLabel);
  }

  // Round 3 M1: bracketed sparse -> grouped -> sparse AND grouped -> sparse -> grouped refuse stale ref
  const makeBrSeq = (hp, mana, others, otherMana) =>
    [
      '## Party',
      ...Array.from({ length: 8 }, (_, i) =>
        [
          `[Member ${i + 1}]`,
          `HP: ${i ? others + i : hp}`,
          `Biography ${i}: ${'A member of the southern guard, trained at the old keep and a veteran of several expeditions. '.repeat(2)}`,
          `Mana: ${i ? otherMana + i : mana}`,
          `Specialty ${i}: Trained in combat and skilled in the use of swords, bows and shields.`,
          '',
        ].join('\n')
      ),
    ].join('\n');
  for (const [label, seq, levels, expectedHp, expectedMana] of [
    [
      'sparse->grouped->sparse',
      [
        makeBrSeq(90, 60, 90, 60),
        makeBrSeq(80, 60, 90, 60),
        makeBrSeq(70, 40, 70, 40),
        makeBrSeq(80, 40, 70, 40),
      ],
      ['L0_line'],
      'HP: 80',
      null,
    ],
    [
      'grouped->sparse->grouped(16->2->16)',
      [
        makeBrSeq(90, 60, 90, 60),
        makeBrSeq(70, 40, 70, 40),
        makeBrSeq(80, 50, 70, 40),
        makeBrSeq(70, 40, 60, 30),
      ],
      ['L0_line', 'L1_paragraph'],
      'HP: 70',
      'Mana: 40',
    ],
  ]) {
    for (const level of levels) {
      let prev = null;
      let last = null;
      for (let t = 0; t < seq.length; t++) {
        last = await processRequestTurn({
          scopeKey: `v0718-r3-m1-br-${label}-${level}`,
          currRawMessages: [{ role: 'system', content: seq[t] }, ...chatHist[t]],
          prevScopeState: prev,
          chatMessageIds: chatIds,
          settings: { ...DEFAULT_SETTINGS, debugLogging: true },
          apiKey: 'sk-or-v1-test',
          evaluateJevFn: async ({ hunks }) => ({
            ok: true,
            callCount: 1,
            decisions: hunks.map((h) => reloc(h, level, 'status_tracker')),
          }),
          nowMs: 1000 + t * 1000,
        });
        prev = last.nextScopeState;
      }
      const items = last.nextScopeState.ledger.turns.at(-1).items;
      const m1Item = items.find((i) => i.sectionOrigin === 'Member 1' || i.text?.includes(expectedHp));
      assert.ok(m1Item && m1Item.mode === 'update', `${label} (${level}): Member 1 T3 must be update, got ${m1Item?.mode}`);
      assert.ok(m1Item.text.includes(expectedHp), `${label} (${level}): missing ${expectedHp}`);
      if (expectedMana) {
        assert.ok(m1Item.text.includes(expectedMana), `${label} (${level}): missing ${expectedMana}`);
      }
      assert.equal(last.reason === 'jev_ref_only', false, `${label} (${level}): T3 must NOT be jev_ref_only`);
    }
  }

  // Round 4 M1: whole-section L2_section selection records Party conflict scope (default blueprint reuse)
  const makeBrCustom = (m1Hp, m1Mana, othersHp, othersMana, m8Hp = othersHp, m8Mana = othersMana) =>
    [
      '## Party',
      ...Array.from({ length: 8 }, (_, i) => {
        const hp = i === 0 ? m1Hp : i === 7 ? m8Hp : othersHp + i;
        const mana = i === 0 ? m1Mana : i === 7 ? m8Mana : othersMana + i;
        return [
          `[Member ${i + 1}]`,
          `HP: ${hp}`,
          `Biography ${i}: ${'A member of the southern guard, trained at the old keep and a veteran of several expeditions. '.repeat(2)}`,
          `Mana: ${mana}`,
          `Specialty ${i}: Trained in combat and skilled in the use of swords, bows and shields.`,
          '',
        ].join('\n');
      }),
    ].join('\n');
  const r4m1Seq = [
    makeBrCustom(90, 60, 90, 60),
    makeBrCustom(80, 50, 80, 50),
    makeBrCustom(70, 40, 70, 40),
    makeBrCustom(80, 50, 80, 50, 70, 40),
  ];
  let r4m1Prev = null;
  const r4m1Out = [];
  for (let t = 0; t < r4m1Seq.length; t++) {
    const r = await processRequestTurn({
      scopeKey: 'v0718-r4-m1',
      currRawMessages: [{ role: 'system', content: r4m1Seq[t] }, ...chatHist[t]],
      prevScopeState: r4m1Prev,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) =>
          reloc(
            h,
            t === 2 && h.hints?.enclosingHeading === 'Member 8' ? 'L2_section' : 'L0_line',
            'status_tracker'
          )
        ),
      }),
      nowMs: 1000 + t * 1000,
    });
    r4m1Prev = r.nextScopeState;
    r4m1Out.push(r);
  }
  const r4t2Items = r4m1Out[2].nextScopeState.ledger.turns.at(-1).items;
  assert.equal(r4t2Items.length, 1);
  assert.equal(r4t2Items[0].sectionOrigin, 'Party', 'L2_section selection must record Party conflict scope');
  const r4t3Items = r4m1Out[3].nextScopeState.ledger.turns.at(-1).items;
  assert.notEqual(r4m1Out[3].reason, 'blueprint_reused_ref_only', 'T3 must NOT emit stale blueprint_reused_ref_only');
  assert.equal(r4t3Items.length, 7);
  assert.ok(r4t3Items.every((i) => i.mode === 'update'), 'all 7 restored members must emit explicit updates');

  // M2: narrower single-field update must NOT supersede a multi-field overflow entry
  const m2Static = Array.from({ length: 12 }, (_, i) => ({
    role: 'system',
    content: `## Town ${i}\nPassage: open\nEstablished location ${i}: ${'Standing orders for the northern sentry. '.repeat(3)}`,
  }));
  const m2Towns = (step) =>
    m2Static.map((m, i) => ({
      role: 'system',
      content: m.content.replace('Passage: open', `Passage: step_${step}_${i}`),
    }));
  const m2Camp = (loc, weather) =>
    `## Camp\nLocation: ${loc}\nWeather: ${weather}\n\nSupplies in good condition, weather favorable, no sign of raiders. ${'Trail steady. '.repeat(8)}`;
  const m2Fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const answers = {};
    for (const qk of Object.keys(body.questions || {})) {
      if (qk.endsWith('_action')) answers[qk] = { choice: 'relocate_to_tail', confidence: 0.98 };
      else if (qk.endsWith('_boundary')) answers[qk] = { choice: 'L0_line', confidence: 0.98 };
      else if (qk.endsWith('_source')) answers[qk] = { choice: 'other_dynamic', confidence: 0.98 };
      else if (qk.endsWith('_contradiction')) answers[qk] = { choice: 'false', confidence: 0.98 };
      else if (qk.endsWith('_priority')) answers[qk] = { choice: 'normal', confidence: 0.98 };
    }
    return { ok: true, status: 200, async text() { return JSON.stringify({ model: 'mock-jev', answers, usage: { input_tokens: 10, cost: 0 } }); } };
  };
  const m2Settings = { ...DEFAULT_SETTINGS, debugLogging: true, maxJevCallsPerTurn: 1, adaptiveTailRefinement: false };
  const m2r0 = await processRequestTurn({
    scopeKey: 'v0718-r3-m2',
    currRawMessages: [...m2Towns(0), { role: 'system', content: m2Camp('Inn', 'Sunny') }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: m2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch }),
    nowMs: 1000,
  });
  const m2r1 = await processRequestTurn({
    scopeKey: 'v0718-r3-m2',
    currRawMessages: [...m2Towns(1), { role: 'system', content: m2Camp('The abandoned watch tower by the pier', 'Cloudy with light rain') }, a0, u1],
    prevScopeState: m2r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: m2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch }),
    nowMs: 2000,
  });
  const m2r2 = await processRequestTurn({
    scopeKey: 'v0718-r3-m2',
    currRawMessages: [...m2Towns(2), { role: 'system', content: m2Camp('Cliffs', 'Cloudy with light rain') }, a0, u1, a1, u2],
    prevScopeState: m2r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: m2Settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch }),
    nowMs: 3000,
  });
  const m2t1Camp = m2r1.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Camp');
  const m2t2Camp = m2r2.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Camp');
  assert.ok(m2t1Camp && m2t1Camp.text.includes('Weather: Cloudy with light rain'), 'T1 must include both changed fields');
  assert.ok(m2t2Camp && m2t2Camp.text.includes('Location: Cliffs'), 'T2 must include Location: Cliffs');
  assert.equal(
    m2t2Camp.replaces,
    undefined,
    'narrower single-field T2 update must NOT supersede multi-field T1 entry containing Weather'
  );

  // Round 3 M2: equals-delimited (1-call & 3-call) and unheaded colon-delimited multi-field overflow L0_line
  for (const [label, townCount, maxCalls, cardFn, findItem] of [
    [
      'equals-1call',
      12,
      1,
      (loc, weather) => `## Camp\nLocation = ${loc}\nWeather = ${weather}`,
      (items) => items.find((i) => i.sectionOrigin === 'Camp'),
    ],
    [
      'equals-3call',
      36,
      3,
      (loc, weather) => `## Camp\nLocation = ${loc}\nWeather = ${weather}`,
      (items) => items.find((i) => i.sectionOrigin === 'Camp'),
    ],
    [
      'unheaded-colon-1call',
      12,
      1,
      (loc, weather) => `Location: ${loc}\nWeather: ${weather}`,
      (items) => items.find((i) => i.key.includes('system:12:')),
    ],
  ]) {
    const towns = (step) =>
      Array.from({ length: townCount }, (_, i) => ({
        role: 'system',
        content: `## Town ${i}\nPassage: step_${step}_${i}\nEstablished location ${i}: ${'Standing orders for the northern sentry. '.repeat(3)}`,
      }));
    const cfg = { ...DEFAULT_SETTINGS, debugLogging: true, maxJevCallsPerTurn: maxCalls, adaptiveTailRefinement: false };
    const e0 = await processRequestTurn({
      scopeKey: `v0718-r3-m2-${label}`,
      currRawMessages: [...towns(0), { role: 'system', content: cardFn('Inn', 'Sunny') }, a0],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch }),
      nowMs: 1000,
    });
    const e1 = await processRequestTurn({
      scopeKey: `v0718-r3-m2-${label}`,
      currRawMessages: [...towns(1), { role: 'system', content: cardFn('The abandoned watch tower by the pier', 'Cloudy with light rain') }, a0, u1],
      prevScopeState: e0.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch }),
      nowMs: 2000,
    });
    const e2 = await processRequestTurn({
      scopeKey: `v0718-r3-m2-${label}`,
      currRawMessages: [...towns(2), { role: 'system', content: cardFn('Cliffs', 'Cloudy with light rain') }, a0, u1, a1, u2],
      prevScopeState: e1.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch }),
      nowMs: 3000,
    });
    const t1It = findItem(e1.nextScopeState.ledger.turns.at(-1).items);
    const t2It = findItem(e2.nextScopeState.ledger.turns.at(-1).items);
    assert.ok(t1It && t1It.text.includes('Cloudy with light rain'), `${label}: T1 must include Weather`);
    assert.ok(t2It && t2It.text.includes('Cliffs'), `${label}: T2 must include Cliffs`);
    assert.equal(t2It.replaces, undefined, `${label}: narrower T2 update must NOT supersede multi-field T1 entry`);
  }

  // Round 4 N1: unheaded multi-field value-length changes preserve full -> update -> update chain
  const r4n1Turns = [
    ['Inn', 'Sunny'],
    ['The abandoned watch tower by the pier', 'Cloudy with light rain'],
    ['Cliffs', 'Cold'],
    ['The old pier', 'Heavy rain'],
  ];
  for (const mode of ['ordinary', 'overflow']) {
    const towns = (step) =>
      mode === 'overflow'
        ? Array.from({ length: 12 }, (_, i) => ({
            role: 'system',
            content: `## Town ${i}\nPassage: step_${step}_${i}\nEstablished location ${i}: ${'Standing orders for the northern sentry. '.repeat(3)}`,
          }))
        : [{ role: 'system', content: 'Static archive prefix. '.repeat(40) }];
    const cardIdx = mode === 'overflow' ? 12 : 1;
    const cfg =
      mode === 'overflow'
        ? { ...DEFAULT_SETTINGS, debugLogging: true, maxJevCallsPerTurn: 1, adaptiveTailRefinement: false }
        : { ...DEFAULT_SETTINGS, debugLogging: true };
    const evalFn =
      mode === 'overflow'
        ? (args) => evaluateHunksWithJev({ ...args, fetchFn: m2Fetch })
        : async ({ hunks }) => ({ ok: true, callCount: 1, decisions: hunks.map((h) => reloc(h, 'L0_line')) });
    let prev = null;
    const res = [];
    for (let t = 0; t < r4n1Turns.length; t++) {
      const [loc, w] = r4n1Turns[t];
      const r = await processRequestTurn({
        scopeKey: `v0718-r4-n1-${mode}`,
        currRawMessages: [...towns(t), { role: 'system', content: `Location: ${loc}\nWeather: ${w}` }, ...chatHist[t]],
        prevScopeState: prev,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: evalFn,
        nowMs: 1000 + t * 1000,
      });
      prev = r.nextScopeState;
      res.push(r);
    }
    const pick = (r) =>
      r.nextScopeState.ledger.turns.at(-1).items.find((i) => i.key.includes(`system:${cardIdx}:`));
    const u1It = pick(res[1]);
    const u2It = pick(res[2]);
    const u3It = pick(res[3]);
    assert.equal(u1It?.mode, 'full', `${mode}: T1 must be full`);
    assert.equal(u2It?.mode, 'update', `${mode}: T2 must be update`);
    assert.equal(u2It?.replaces, u1It?.contentLabel, `${mode}: T2 must supersede T1`);
    assert.equal(u3It?.mode, 'update', `${mode}: T3 must be update`);
    assert.equal(u3It?.replaces, u2It?.contentLabel, `${mode}: T3 must supersede T2`);
  }
});

// Helper wrapping rpTurn with chronological DB `chatIdToIndex` matching live RisuAI chatMeta.
function rpTurnIndexed(n, hidden = [], prev = null, opts = {}) {
  const args = rpTurn(n, hidden, prev, opts);
  const chatIdToIndex = new Map();
  for (let i = 0; i < 2 * n - 1; i++) {
    const memo = (i % 2 ? 'a' : 'u') + (1 + (i >> 1));
    chatIdToIndex.set(memo, i);
  }
  args.chatMeta.chatIdToIndex = chatIdToIndex;
  return args;
}

test('v0.7.18-P2: hidden just-answered active user avoids ledger_turn_evicted across all insert positions', async () => {
  for (const position of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const turn = (n, hidden, prev, status = 'day 2', opts = {}) =>
      processRequestTurn(
        rpTurnIndexed(n, hidden, prev, { position, status, ...opts })
      );

    const base = await turn(8, [], null, 'day 1');
    // Turn 9 anchors a ledger delta on active user `u9`.
    const withDelta = await turn(9, [], base.nextScopeState, 'day 2');
    assert.equal(withDelta.outcome, 'relocated');
    const deltaText = withDelta.nextScopeState.ledger.turns.at(-1).text;
    assert.equal(withDelta.nextScopeState.ledger.turns.at(-1).id, 'u9');

    // Turn 10 hides `u9` right after `a9` answers while growing DB by `[a9, u10]`.
    const hiddenU9 = await turn(10, ['u9'], withDelta.nextScopeState, 'day 2');
    assert.notEqual(hiddenU9.reason, 'ledger_turn_evicted', position);
    assert.equal(hiddenU9.prefixPreserved, true, position);
    assert.equal(hiddenU9.diag.frontTrimmed, 0, position);
    assert.deepEqual(
      hiddenU9.nextScopeState.preservedHiddenUsers.map((u) => u.id),
      ['u9'],
      position
    );
    assert.equal(
      hiddenU9.messages.filter((m) => m.content.includes(deltaText)).length,
      1,
      position
    );

    // Zero-hunk follow-up keeping `u9` hidden preserves prefix and ledger intact.
    const quiet = await turn(11, ['u9'], hiddenU9.nextScopeState, 'day 2');
    assert.equal(quiet.outcome, 'fast_path', position);
    assert.equal(quiet.prefixPreserved, true, position);
    assert.equal(
      quiet.messages.filter((m) => m.content.includes(deltaText)).length,
      1,
      position
    );

    // Reroll on Turn 11 keeps `u9` hidden cleanly.
    const reroll = await turn(11, ['u9'], quiet.nextScopeState, 'day 3');
    assert.notEqual(reroll.reason, 'ledger_turn_evicted', position);
    assert.equal(reroll.prefixPreserved, true, position);
    assert.deepEqual(
      reroll.nextScopeState.preservedHiddenUsers.map((u) => u.id),
      ['u9'],
      position
    );

    // Consecutive multi-turn active-user hiding (`u10` then `u11` hidden immediately after answer).
    const hiddenU10 = await turn(12, ['u9', 'u10'], reroll.nextScopeState, 'day 3');
    assert.notEqual(hiddenU10.reason, 'ledger_turn_evicted', position);
    assert.equal(hiddenU10.prefixPreserved, true, position);
    assert.deepEqual(
      hiddenU10.nextScopeState.preservedHiddenUsers.map((u) => u.id),
      ['u9', 'u10'],
      position
    );
    const hiddenU11 = await turn(13, ['u9', 'u10', 'u11'], hiddenU10.nextScopeState, 'day 3');
    assert.notEqual(hiddenU11.reason, 'ledger_turn_evicted', position);
    assert.equal(hiddenU11.prefixPreserved, true, position);
    assert.deepEqual(
      hiddenU11.nextScopeState.preservedHiddenUsers.map((u) => u.id),
      ['u9', 'u10', 'u11'],
      position
    );
  }
});

test('v0.7.18-P2: deferred active user + hidden active user + moving card + growing preChat avoids ledger_turn_evicted', async () => {
  const loreText = 'DYNAMIC_LORE_ENTRY: Ancient harbor watchtower notes. '.repeat(8);
  const loreEntries = [{ id: 'lb-harbor', content: loreText, keys: ['harbor'], constant: false }];
  const cardV1 = 'MOVING_STATUS_CARD_HEADER '.repeat(100) + '\nLocation: Old Harbor\nMood: Calm';
  const cardV2 = 'MOVING_STATUS_CARD_HEADER '.repeat(100) + '\nLocation: Old Harbor\nMood: Alert';
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const buildMeta = (n) => {
    const ids = [];
    for (let i = 1; i <= n; i++) {
      ids.push(`u${i}`);
      if (i < n) ids.push(`a${i}`);
    }
    const chatIdToIndex = new Map(ids.map((id, i) => [id, i]));
    const chatIdToHash = new Map(ids.map((id) => [id, hashText(id)]));
    return {
      allChatIds: new Set(ids),
      disabledChatIds: new Set(),
      storeMessageCount: ids.length,
      chatIdToIndex,
      chatIdToHash,
    };
  };
  const cfg = {
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: true,
    preChatSystemPromotion: 'off',
    insertPosition: 'before_last_user',
    debugLogging: true,
  };
  const basePre = [
    { role: 'system', content: 'STATIC_RULE_0: ' + 'World rules text. '.repeat(40) },
    { role: 'system', content: 'STATIC_RULE_1: ' + 'Formatting directive. '.repeat(20) },
  ];

  const r0 = await processRequestTurn({
    scopeKey: 'v0718-p2-deferred-hidden',
    currRawMessages: [
      ...basePre,
      { role: 'user', memo: 'u1', content: 'u1', removable: true },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: buildMeta(1),
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });

  // Turn 1 activates dynamic lorebook -> defers active user `u2` into `lastDeferredTailMessages`
  // and modifies `basePre[1]` so a ledger delta is anchored to `u2`, with a moving card between `a1` and `u2`.
  const r1Pre = [
    basePre[0],
    { role: 'system', content: 'STATIC_RULE_1: ' + 'Formatting directive. '.repeat(20) + '\nDay: 2' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'v0718-p2-deferred-hidden',
    currRawMessages: [
      ...r1Pre,
      { role: 'system', content: loreText },
      { role: 'user', memo: 'u1', content: 'u1', removable: true },
      { role: 'assistant', memo: 'a1', content: 'a1_v1', removable: true },
      { role: 'system', content: cardV1 },
      { role: 'user', memo: 'u2', content: 'u2', removable: true },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: buildMeta(2),
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.nextScopeState.lastDeferredTailMessages.some((m) => m.memo === 'u2'), true);
  assert.equal(r1.nextScopeState.ledger.turns.at(-1).id, 'u2');

  // Turn 2 hides `u2`, grows preChat (shifting indexes forward!), edits `a1`, and moves+updates card before `u3`.
  let seenHunks = [];
  const r2 = await processRequestTurn({
    scopeKey: 'v0718-p2-deferred-hidden',
    currRawMessages: [
      ...r1Pre,
      { role: 'system', content: 'PRECHAT_SHIFTED_NOTE: Extra guideline inserted before chat.' },
      { role: 'system', content: loreText },
      { role: 'user', memo: 'u1', content: 'u1', removable: true },
      { role: 'assistant', memo: 'a1', content: 'a1_v2_edited', removable: true },
      { role: 'assistant', memo: 'a2', content: 'a2', removable: true },
      { role: 'system', content: cardV2 },
      { role: 'user', memo: 'u3', content: 'u3', removable: true },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    chatMeta: buildMeta(3),
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: cfg,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async (req) => {
      seenHunks = req.hunks;
      return makeMockJev()(req);
    },
    nowMs: 3000,
  });

  assert.notEqual(r2.reason, 'ledger_turn_evicted');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.diag.frontTrimmed, 0);
  assert.deepEqual(r2.nextScopeState.preservedHiddenUsers.map((u) => u.id), ['u2']);
  assert.ok(seenHunks.every((h) => h.memo !== 'u2' || h.changeKind !== 'removed'));
  assert.ok(seenHunks.some((h) => h.memo === 'a1' && h.changeKind === 'modified'));
  assert.ok(seenHunks.some((h) => h.afterText?.includes('Mood: Alert')));
  assert.equal(r2.diag.shiftedTailInPrefix, 1);
  // Moving card must NOT falsely match shifted preChat as stationary or duplicate `PRECHAT_SHIFTED_NOTE` as card edit.
  assert.equal(
    r2.messages.filter((m) => typeof m.content === 'string' && m.content.includes('MOVING_STATUS_CARD_HEADER')).length,
    1
  );
});

test('v0.7.18-P2: hidden just-answered active user rejects unsafe edge cases', async () => {
  for (const mode of ['deleted', 'disabled', 'edited', 'chars', 'tokens', 'pin', 'media', 'out_of_order']) {
    const text = { u9: mode === 'chars' ? 'x'.repeat(1501) : '가'.repeat(mode === 'tokens' ? 901 : 120) };
    const baseArgs = rpTurnIndexed(9, [], null, { text });
    baseArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const u9 = baseArgs.currRawMessages.find((m) => m.memo === 'u9');
    if (mode === 'pin') u9.cachePoint = true;
    if (mode === 'media') u9.images = ['portrait'];
    const base = await processRequestTurn(baseArgs);

    const nextArgs = rpTurnIndexed(10, ['u9'], base.nextScopeState, { text });
    nextArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    if (mode === 'deleted') nextArgs.chatMeta.allChatIds.delete('u9');
    if (mode === 'disabled') nextArgs.chatMeta.disabledChatIds.add('u9');
    if (mode === 'edited') nextArgs.chatMeta.chatIdToHash.set('u9', hashText('tampered'));
    if (mode === 'out_of_order') {
      // Place `u9` before surviving `a8` in DB order -> invalid chronological order.
      nextArgs.chatMeta.chatIdToIndex.set('u9', nextArgs.chatMeta.chatIdToIndex.get('a8') - 1);
    }
    const r = await processRequestTurn(nextArgs);
    assert.ok(!r.nextScopeState.preservedHiddenUsers?.length, `${mode}: must not preserve hidden u9`);
    assert.equal(r.outcome, 'auto_rebase', `${mode}: must cleanly rebase instead of leaving frozen user untracked`);
    if (mode === 'deleted' || mode === 'disabled') {
      assert.equal(r.reason, 'past_chat_deleted', mode);
    } else if (mode === 'media') {
      assert.equal(r.reason, 'multimodal_changed', mode);
    } else {
      assert.equal(r.reason, 'context_window_shifted', mode);
    }
    assert.equal(
      r.messages.filter((m) => m.memo === 'u9' || m.content === text.u9).length,
      0,
      `${mode}: rejected u9 must not remain in outgoing messages`
    );
    assert.equal(
      r.messages.filter((m) => m.role === 'assistant' && m.memo === 'a9').length,
      1,
      `${mode}: a9 must be emitted as a proper assistant message`
    );
    assert.equal(
      r.messages.filter((m) => m.memo === 'u10').length,
      1,
      `${mode}: u10 must appear exactly once`
    );
  }

  // `prevEntries.length === 1` (`firstSurvivingPos === -1`): must NOT falsely preserve hidden user.
  const singleChatIds = new Set(['u1', 'a1', 'u2']);
  const buildSingleMeta = (n) => {
    const ids = n === 1 ? ['u1'] : ['u1', 'a1', 'u2'];
    return {
      allChatIds: new Set(ids),
      disabledChatIds: new Set(),
      storeMessageCount: ids.length,
      chatIdToIndex: new Map(ids.map((id, i) => [id, i])),
      chatIdToHash: new Map(ids.map((id) => [id, hashText(id)])),
    };
  };
  const s0 = await processRequestTurn({
    scopeKey: 'v0718-p2-single-prev',
    currRawMessages: [
      { role: 'system', content: 'Rules. '.repeat(20) },
      { role: 'user', memo: 'u1', content: 'u1', removable: true },
    ],
    prevScopeState: null,
    chatMessageIds: singleChatIds,
    chatMeta: buildSingleMeta(1),
    settings: { ...DEFAULT_SETTINGS, preChatSystemPromotion: 'off' },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
  });
  const s1 = await processRequestTurn({
    scopeKey: 'v0718-p2-single-prev',
    currRawMessages: [
      { role: 'system', content: 'Rules. '.repeat(20) },
      { role: 'assistant', memo: 'a1', content: 'a1', removable: true },
      { role: 'user', memo: 'u2', content: 'u2', removable: true },
    ],
    prevScopeState: s0.nextScopeState,
    chatMessageIds: singleChatIds,
    chatMeta: buildSingleMeta(2),
    settings: { ...DEFAULT_SETTINGS, preChatSystemPromotion: 'off' },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
  });
  assert.ok(!s1.nextScopeState.preservedHiddenUsers?.length);
});

test('v0.7.18-P3: finalizeJevTracker reports ok=false on auth_error and all-failed optional stages while keeping partial success ok=true', async () => {
  const heavyPost = 'Dynamic memory tracker card. '.repeat(500);
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(4) };
  const chatIds = new Set(['u1', 'a1', 'u2']);

  // 1) baseline_created with heavy post tail where tail_layout returns HTTP 401 auth_error
  const b0 = await processRequestTurn({
    scopeKey: 'v0718-p3-baseline-401',
    currRawMessages: [
      sysBase,
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'system', content: heavyPost },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: true, debugLogging: true },
    apiKey: 'sk-or-v1-bad',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: async () => ({
      ok: false,
      reason: 'auth_error',
      httpStatus: 401,
      error: 'Unauthorized',
      callCount: 1,
      latencyMs: 120,
    }),
    nowMs: 1000,
  });
  assert.equal(b0.outcome, 'baseline_created');
  assert.equal(b0.jevResult.ok, false);
  assert.equal(b0.jevResult.reason, 'auth_error');
  assert.equal(b0.jevResult.httpStatus, 401);
  assert.equal(b0.jevResult.stages[0].ok, false);
  assert.equal(b0.nextScopeState.authFailCooldownUntil, 1000 + AUTH_ERROR_COOLDOWN_MS);

  // 2) diff_decisions succeeds, optional tail_refinement fails with transient 500 -> ok stays true;
  //    tail_refinement fails with 401 auth_error -> ok becomes false with reason=auth_error.
  for (const refFail of [
    { ok: false, reason: 'http_error', httpStatus: 500, error: 'Server error', callCount: 1 },
    { ok: false, reason: 'auth_error', httpStatus: 401, error: 'Unauthorized', callCount: 1 },
  ]) {
    const header = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(72) };
    const refChatIds = new Set(['u1', 'a1', 'u2', 'u3']);
    const base = await processRequestTurn({
      scopeKey: `v0718-p3-ref-${refFail.httpStatus}`,
      currRawMessages: [
        header,
        { role: 'user', memo: 'u1', content: 'start' },
        { role: 'user', memo: 'u2', content: 'next' },
      ],
      prevScopeState: null,
      chatMessageIds: refChatIds,
      settings: { ...DEFAULT_SETTINGS, adaptiveTailRefinement: true, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev(),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `v0718-p3-ref-${refFail.httpStatus}`,
      currRawMessages: [
        header,
        { role: 'system', content: 'Correction '.repeat(160) },
        { role: 'system', content: 'Noise A '.repeat(300) },
        { role: 'system', content: 'Noise B '.repeat(300) },
        { role: 'user', memo: 'u1', content: 'start' },
        { role: 'assistant', memo: 'a1', content: 'reply' },
        { role: 'user', memo: 'u2', content: 'next' },
        { role: 'user', memo: 'u3', content: 'follow' },
      ],
      prevScopeState: base.nextScopeState,
      chatMessageIds: refChatIds,
      settings: { ...DEFAULT_SETTINGS, adaptiveTailRefinement: true, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: async (args) => {
        const res = await makeMockJev({ sourceCategory: 'other_dynamic' })(args);
        res.decisions[0].sourceCategory = 'chat_correction';
        return res;
      },
      evaluateTailRefinementFn: async () => refFail,
      nowMs: 2000,
    });
    assert.equal(r1.outcome, 'relocated');
    assert.equal(r1.jevResult.stages.some((s) => s.stage === 'tail_refinement' && s.ok === false), true);
    if (refFail.httpStatus === 500) {
      assert.equal(r1.jevResult.ok, true);
    } else {
      assert.equal(r1.jevResult.ok, false);
      assert.equal(r1.jevResult.reason, 'auth_error');
      assert.equal(r1.jevResult.httpStatus, 401);
      // N1: mixed auth failure must preserve scope-level cooldown even though diff_decisions succeeded.
      assert.equal(r1.nextScopeState.authFailCooldownUntil, 2000 + AUTH_ERROR_COOLDOWN_MS);
      let nextJevCalled = 0;
      const r2 = await processRequestTurn({
        scopeKey: `v0718-p3-ref-${refFail.httpStatus}`,
        currRawMessages: [
          header,
          { role: 'system', content: 'Correction '.repeat(160) },
          { role: 'system', content: 'Noise A '.repeat(300) },
          { role: 'system', content: 'Noise B '.repeat(300) },
          { role: 'system', content: 'New dynamic note '.repeat(80) },
          { role: 'user', memo: 'u1', content: 'start' },
          { role: 'assistant', memo: 'a1', content: 'reply' },
          { role: 'user', memo: 'u2', content: 'next' },
          { role: 'user', memo: 'u3', content: 'follow' },
        ],
        prevScopeState: r1.nextScopeState,
        chatMessageIds: refChatIds,
        settings: { ...DEFAULT_SETTINGS, adaptiveTailRefinement: true, debugLogging: true },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: async (args) => {
          nextJevCalled += 1;
          return makeMockJev()(args);
        },
        nowMs: 3000,
      });
      assert.equal(nextJevCalled, 0, 'scope cooldown must skip JEV on subsequent turn without global auth metadata');
      assert.equal(r2.outcome, 'fail_open');
      assert.equal(r2.reason, 'auth_error');
      assert.equal(r2.diag.authCooldown, true);
    }
  }
});

test('v0.7.18-R2-M1: marker-stripped just-answered user is emitted exactly once (including +1 raw growth)', async () => {
  for (const dropPreChatCard of [false, true]) {
    const prompt = 'I set down my lantern and open the gates.';
    const text = { u9: prompt };
    const baseArgs = rpTurnIndexed(9, [], null, { text, status: 'day 1' });
    baseArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    if (dropPreChatCard) {
      baseArgs.currRawMessages.splice(1, 0, { role: 'system', content: 'TEMP_PRECHAT_CARD '.repeat(10) });
    }
    const base = await processRequestTurn(baseArgs);

    const turn10Args = rpTurnIndexed(10, [], base.nextScopeState, { text, status: 'day 2' });
    turn10Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const u9 = turn10Args.currRawMessages.find((m) => m.memo === 'u9');
    delete u9.removable;
    delete u9.memo;
    if (dropPreChatCard) {
      assert.equal(turn10Args.currRawMessages.length, baseArgs.currRawMessages.length + 1);
    }
    const r10 = await processRequestTurn(turn10Args);
    assert.ok(!r10.nextScopeState.preservedHiddenUsers?.length, `dropPreChat=${dropPreChatCard}: must not classify marker-stripped u9 as hidden`);
    assert.equal(
      r10.messages.filter((m) => typeof m.content === 'string' && m.content.includes(prompt)).length,
      1,
      `dropPreChat=${dropPreChatCard}: marker-stripped u9 must appear exactly once`
    );
    assert.equal(
      r10.messages.filter((m) => m.role === 'assistant' && m.memo === 'a9').length,
      1,
      `dropPreChat=${dropPreChatCard}: a9 must remain an assistant message`
    );

    const turn11Args = rpTurnIndexed(11, [], r10.nextScopeState, { text, status: 'day 2' });
    turn11Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const u9Next = turn11Args.currRawMessages.find((m) => m.memo === 'u9');
    delete u9Next.removable;
    delete u9Next.memo;
    const r11 = await processRequestTurn(turn11Args);
    assert.equal(
      r11.messages.filter((m) => typeof m.content === 'string' && m.content.includes(prompt)).length,
      1,
      `dropPreChat=${dropPreChatCard}: subsequent turn must retain exact 1 copy`
    );
  }
});

test('v0.7.18-R2-M2: depth-2 moving [Memory] card stays at 1 copy across 4 hidden-user turns and non-hidden edited follow-up', async () => {
  const prompt = 'I set down my lantern and open the gates.';
  const body = '[Memory]\n' + 'The crew arrived at the harbor.\n'.repeat(100);
  const text = { u9: prompt };

  for (const position of ['before_last_user', 'after_last_user', 'append_last_user']) {
    let state = null;
    for (const [n, day] of [
      [8, 1],
      [9, 2],
      [10, 2],
      [11, 2],
      [12, 2],
    ]) {
      const hidden = Array.from({ length: Math.max(n - 9, 0) }, (_, i) => 'u' + (9 + i));
      const args = rpTurnIndexed(n, hidden, state, { text, status: `day ${day}`, position });
      args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
      args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day 2` });
      let seenHunks = [];
      const mock = args.evaluateJevFn;
      args.evaluateJevFn = (req) => {
        seenHunks = req.hunks || [];
        return mock(req);
      };
      const r = await processRequestTurn(args);
      assert.notEqual(r.reason, 'ledger_turn_evicted', `${position} turn ${n}`);
      assert.equal(
        r.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith(body)).length,
        1,
        `${position} turn ${n}: [Memory] card must appear exactly once`
      );
      if (n >= 9) {
        assert.equal(
          r.messages.filter((m) => typeof m.content === 'string' && m.content.includes(prompt)).length,
          1,
          `${position} turn ${n}: u9 prompt must appear exactly once`
        );
      }
      assert.ok(
        !seenHunks.some((h) => h.changeKind === 'removed' && String(h.beforeText || '').includes('[Memory]')),
        `${position} turn ${n}: must not emit false [Memory] removal hunk`
      );
      state = r.nextScopeState;
    }
  }

  // Follow-up turn that does NOT hide `u10` (while `u9` stays in preservedHiddenUsers) with edited [Memory].
  let state = null;
  for (const [n, hidden, day, memDay] of [
    [8, [], 1, 2],
    [9, [], 2, 2],
    [10, ['u9'], 2, 2],
    [11, ['u9'], 2, 3],
  ]) {
    const args = rpTurnIndexed(n, hidden, state, { text, status: `day ${day}`, position: 'before_last_user' });
    args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day ${memDay}` });
    let seenHunks = [];
    const mock = args.evaluateJevFn;
    args.evaluateJevFn = (req) => {
      seenHunks = req.hunks || [];
      return mock(req);
    };
    const r = await processRequestTurn(args);
    state = r.nextScopeState;
    if (n === 11) {
      assert.equal(state.preservedHiddenUsers?.length, 1);
      assert.equal(
        r.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith(body)).length,
        1,
        'edited [Memory] card on non-hidden follow-up must stay at 1 copy'
      );
      assert.equal(seenHunks.length, 1, 'should emit a single small modified hunk for the edited [Memory] card');
      assert.equal(seenHunks[0].changeKind, 'modified');
      assert.equal(seenHunks[0].afterText, 'Day 3');
    }
  }
});

test('v0.7.18-R2-M3: overflow L1_paragraph uses group key for multi-hunk updates separated by unchanged line, field key for single hunk', async () => {
  const [a0, u1, a1, u2] = ['a0', 'u1', 'a1', 'u2'].map((memo) => ({
    memo,
    role: memo.startsWith('a') ? 'assistant' : 'user',
    content: memo,
  }));
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const makeCamp = (loc, weather) =>
    `## Camp\nLocation: ${loc}\nTime: Noon\nWeather: ${weather}\n\nSupplies in good condition, weather favorable, no sign of raiders. ${'Trail steady. '.repeat(8)}`;
  const makeFetch = () => async (_url, init) => {
    const body = JSON.parse(init.body);
    const answers = {};
    for (const qk of Object.keys(body.questions || {})) {
      if (qk.endsWith('_action')) answers[qk] = { choice: 'relocate_to_tail', confidence: 0.98 };
      else if (qk.endsWith('_boundary')) answers[qk] = { choice: 'L0_line', confidence: 0.98 };
      else if (qk.endsWith('_source')) answers[qk] = { choice: 'other_dynamic', confidence: 0.98 };
      else if (qk.endsWith('_contradiction')) answers[qk] = { choice: 'false', confidence: 0.98 };
      else if (qk.endsWith('_priority')) answers[qk] = { choice: 'normal', confidence: 0.98 };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ model: 'mock-jev', answers, usage: { input_tokens: 10, cost: 0 } });
      },
    };
  };

  for (const [label, townCount, maxCalls] of [
    ['1-call', 12, 1],
    ['3-call', 36, 3],
  ]) {
    const towns = (step) =>
      Array.from({ length: townCount }, (_, i) => ({
        role: 'system',
        content: `## Town ${i}\nPassage: step_${step}_${i}\nEstablished location ${i}: ${'Standing orders for the northern sentry. '.repeat(3)}`,
      }));
    const settings = {
      ...DEFAULT_SETTINGS,
      debugLogging: true,
      maxJevCallsPerTurn: maxCalls,
      adaptiveTailRefinement: false,
    };
    const r0 = await processRequestTurn({
      scopeKey: `v0718-r2-m3-${label}`,
      currRawMessages: [...towns(0), { role: 'system', content: makeCamp('Inn', 'Sunny') }, a0],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: makeFetch() }),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `v0718-r2-m3-${label}`,
      currRawMessages: [
        ...towns(1),
        { role: 'system', content: makeCamp('The abandoned watch tower by the pier', 'Cloudy with light rain') },
        a0,
        u1,
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: makeFetch() }),
      nowMs: 2000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `v0718-r2-m3-${label}`,
      currRawMessages: [
        ...towns(2),
        { role: 'system', content: makeCamp('Cliffs', 'Cloudy with light rain') },
        a0,
        u1,
        a1,
        u2,
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: makeFetch() }),
      nowMs: 3000,
    });
    const t1Camp = r1.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Camp');
    const t2Camp = r2.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Camp');
    assert.ok(t1Camp?.key.includes(':group:'), `${label}: multi-hunk overflow L1_paragraph must use :group: key`);
    assert.ok(t1Camp?.text.includes('Weather: Cloudy with light rain'), `${label}: T1 must include Weather`);
    assert.ok(t2Camp?.key.includes(':field:'), `${label}: single-field T2 must use :field: key`);
    assert.equal(t2Camp?.replaces, undefined, `${label}: T2 Location edit must NOT supersede T1 group containing Weather`);
  }

  // Single-hunk overflow inside the same 3-line paragraph must retain :field: identity and supersede cleanly.
  const singleTowns = (step) =>
    Array.from({ length: 12 }, (_, i) => ({
      role: 'system',
      content: `## Town ${i}\nPassage: step_${step}_${i}\nEstablished location ${i}: ${'Standing orders for the northern sentry. '.repeat(3)}`,
    }));
  const singleSettings = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    maxJevCallsPerTurn: 1,
    adaptiveTailRefinement: false,
  };
  const s0 = await processRequestTurn({
    scopeKey: 'v0718-r2-m3-single',
    currRawMessages: [...singleTowns(0), { role: 'system', content: makeCamp('Inn', 'Sunny') }, a0],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: singleSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: makeFetch() }),
    nowMs: 1000,
  });
  const s1 = await processRequestTurn({
    scopeKey: 'v0718-r2-m3-single',
    currRawMessages: [...singleTowns(1), { role: 'system', content: makeCamp('Harbor', 'Sunny') }, a0, u1],
    prevScopeState: s0.nextScopeState,
    chatMessageIds: chatIds,
    settings: singleSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: makeFetch() }),
    nowMs: 2000,
  });
  const s2 = await processRequestTurn({
    scopeKey: 'v0718-r2-m3-single',
    currRawMessages: [...singleTowns(2), { role: 'system', content: makeCamp('Cliffs', 'Sunny') }, a0, u1, a1, u2],
    prevScopeState: s1.nextScopeState,
    chatMessageIds: chatIds,
    settings: singleSettings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: (args) => evaluateHunksWithJev({ ...args, fetchFn: makeFetch() }),
    nowMs: 3000,
  });
  const st1 = s1.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Camp');
  const st2 = s2.nextScopeState.ledger.turns.at(-1).items.find((i) => i.sectionOrigin === 'Camp');
  assert.ok(st1?.key.includes(':field:'), 'single-hunk overflow paragraph must keep :field: key');
  assert.equal(st2?.replaces, st1?.contentLabel, 'single-hunk T2 must cleanly supersede T1');
});

test('v0.7.18-R2-S1: standalone HTTP 500 optional tail_layout failure sets ok=false without auth cooldown', async () => {
  const heavyPost = 'Dynamic memory tracker card. '.repeat(500);
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(4) };
  const chatIds = new Set(['u1', 'a1', 'u2']);

  const r = await processRequestTurn({
    scopeKey: 'v0718-r2-s1-baseline-500',
    currRawMessages: [
      sysBase,
      { role: 'user', memo: 'u1', content: 'start' },
      { role: 'system', content: heavyPost },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: true, debugLogging: true },
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: makeMockJev(),
    evaluateTailLayoutFn: async () => ({
      ok: false,
      reason: 'http_error',
      httpStatus: 500,
      error: 'Internal Server Error',
      callCount: 1,
      latencyMs: 95,
    }),
    nowMs: 1000,
  });
  assert.equal(r.outcome, 'baseline_created');
  assert.equal(r.jevResult.ok, false);
  assert.equal(r.jevResult.reason, 'http_error');
  assert.equal(r.jevResult.httpStatus, 500);
  assert.equal(r.nextScopeState.authFailCooldownUntil, undefined);
});

test('v0.7.18-R3-M1: wrapped, systemized, and CRLF marker-stripped users emit 1 copy while archive cards stay excluded', async () => {
  for (const [label, prompt, transform] of [
    [
      'wrapped-user',
      'I set down my lantern and open the gates.',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = `[Player input]\n${p}`;
      },
    ],
    [
      'systemized-user',
      'I set down my lantern and open the gates.',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.role = 'system';
        m.content = `User: ${p}`;
      },
    ],
    [
      'crlf-multiline-user',
      'I set down my lantern.\nI open the gates.',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = p.replace(/\n/g, '\r\n');
      },
    ],
  ]) {
    const text = { u9: prompt };
    const baseArgs = rpTurnIndexed(9, [], null, { text, status: 'day 1' });
    baseArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const base = await processRequestTurn(baseArgs);

    const turn10Args = rpTurnIndexed(10, [], base.nextScopeState, { text, status: 'day 2' });
    turn10Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    transform(turn10Args.currRawMessages.find((m) => m.memo === 'u9'), prompt);
    const r10 = await processRequestTurn(turn10Args);
    assert.ok(!r10.nextScopeState.preservedHiddenUsers?.length, `${label}: must not preserve wrapped/reformatted user as hidden`);
    const markerText = prompt.replace(/\n/g, '\r\n').split('\r\n')[0];
    assert.equal(
      r10.messages.filter((m) => typeof m.content === 'string' && m.content.includes(markerText)).length,
      1,
      `${label}: transition turn must emit exact 1 copy`
    );
    assert.equal(
      r10.messages.filter((m) => m.role === 'assistant' && m.memo === 'a9').length,
      1,
      `${label}: a9 must remain an assistant message`
    );

    const turn11Args = rpTurnIndexed(11, [], r10.nextScopeState, { text, status: 'day 2' });
    turn11Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    transform(turn11Args.currRawMessages.find((m) => m.memo === 'u9'), prompt);
    const r11 = await processRequestTurn(turn11Args);
    assert.equal(
      r11.messages.filter((m) => typeof m.content === 'string' && m.content.includes(markerText)).length,
      1,
      `${label}: following turn must retain exact 1 copy`
    );
  }

  // Negative guard: short English & Korean archive cards quoting hidden `u9` must NOT cancel preservation.
  const prompt = 'I set down my lantern and open the gates.';
  const text = { u9: prompt };
  for (const heading of ['[Memory]', '[장기기억]', '[로어북]', '## Summary', '## 요약']) {
    const negBaseArgs = rpTurnIndexed(9, [], null, { text, status: 'day 1' });
    negBaseArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const negBase = await processRequestTurn(negBaseArgs);

    const neg10Args = rpTurnIndexed(10, ['u9'], negBase.nextScopeState, { text, status: 'day 2' });
    neg10Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    neg10Args.currRawMessages.splice(-2, 0, { role: 'user', content: `${heading}\n${prompt}` });
    const neg10 = await processRequestTurn(neg10Args);
    assert.notEqual(neg10.outcome, 'auto_rebase', `${heading}: archive card must not trigger rebase`);
    assert.deepEqual(
      neg10.nextScopeState.preservedHiddenUsers?.map((u) => u.id),
      ['u9'],
      `${heading}: archive card in gap must not be mistaken for marker-stripped u9`
    );
  }
});

test('v0.7.18-R4-M1: short wrapped replies and reformatted DB text wrapped as historical user emit 1 copy', async () => {
  // 1) Short wrapped replies (`계속해`, `Yes`, `문을 연다`)
  for (const [label, prompt, transform] of [
    [
      'short-kr-bracket-header',
      '계속해',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = `[Player input]\n${p}`;
      },
    ],
    [
      'short-en-bracket-header',
      'Yes',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = `[Player input]\n${p}`;
      },
    ],
    [
      'short-kr-bracket-pair',
      '문을 연다',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = `[Player input]\n${p}\n[/Player input]`;
      },
    ],
  ]) {
    const text = { u9: prompt };
    const baseArgs = rpTurnIndexed(9, [], null, { text, status: 'day 1' });
    baseArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const base = await processRequestTurn(baseArgs);

    const turn10Args = rpTurnIndexed(10, [], base.nextScopeState, { text, status: 'day 2' });
    turn10Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    transform(turn10Args.currRawMessages.find((m) => m.memo === 'u9'), prompt);
    const r10 = await processRequestTurn(turn10Args);
    assert.ok(!r10.nextScopeState.preservedHiddenUsers?.length, `${label}: must not preserve wrapped short user as hidden`);
    assert.equal(
      r10.messages.filter((m) => typeof m.content === 'string' && m.content.includes(prompt)).length,
      1,
      `${label}: transition turn must emit exact 1 copy`
    );
    assert.equal(
      r10.messages.filter((m) => m.role === 'assistant' && m.memo === 'a9').length,
      1,
      `${label}: a9 must remain an assistant message`
    );

    const turn11Args = rpTurnIndexed(11, [], r10.nextScopeState, { text, status: 'day 2' });
    turn11Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    transform(turn11Args.currRawMessages.find((m) => m.memo === 'u9'), prompt);
    const r11 = await processRequestTurn(turn11Args);
    assert.equal(
      r11.messages.filter((m) => typeof m.content === 'string' && m.content.includes(prompt)).length,
      1,
      `${label}: following turn must retain exact 1 copy`
    );
  }

  // 2) Turn 9 rendered with `user: <!--OOC--> <text>`, Turn 10+ wrapped using underlying DB text
  const dbPrompt = '문을 열고 안으로 들어간다.';
  const oocFormat = (d, memo) => (memo === 'u9' ? `user: <!--OOC--> ${d}` : d);
  for (const [label, transform] of [
    [
      'db-to-system-speaker',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.role = 'system';
        m.content = `User: ${p}`;
      },
    ],
    [
      'db-to-bracket-header',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = `[Player input]\n${p}`;
      },
    ],
    [
      'db-to-tag-wrapper',
      (m, p) => {
        delete m.removable;
        delete m.memo;
        m.content = `<user>${p}</user>`;
      },
    ],
  ]) {
    const text = { u9: dbPrompt };
    const baseArgs = rpTurnIndexed(9, [], null, { text, status: 'day 1', formatUser: oocFormat });
    baseArgs.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    const base = await processRequestTurn(baseArgs);

    const turn10Args = rpTurnIndexed(10, [], base.nextScopeState, { text, status: 'day 2', formatUser: oocFormat });
    turn10Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    transform(turn10Args.currRawMessages.find((m) => m.memo === 'u9'), dbPrompt);
    const r10 = await processRequestTurn(turn10Args);
    assert.ok(!r10.nextScopeState.preservedHiddenUsers?.length, `${label}: must match wrapped DB payload`);
    assert.equal(
      r10.messages.filter((m) => typeof m.content === 'string' && m.content.includes(dbPrompt)).length,
      1,
      `${label}: transition turn must emit exact 1 copy`
    );
    assert.equal(
      r10.messages.filter((m) => m.role === 'assistant' && m.memo === 'a9').length,
      1,
      `${label}: a9 must remain an assistant message`
    );

    const turn11Args = rpTurnIndexed(11, [], r10.nextScopeState, { text, status: 'day 2', formatUser: oocFormat });
    turn11Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    transform(turn11Args.currRawMessages.find((m) => m.memo === 'u9'), dbPrompt);
    const r11 = await processRequestTurn(turn11Args);
    assert.equal(
      r11.messages.filter((m) => typeof m.content === 'string' && m.content.includes(dbPrompt)).length,
      1,
      `${label}: following turn must retain exact 1 copy`
    );
  }
});

test('v0.7.18-R3-M2: depth-2 moving [Memory] card stays at 1 copy after fresh baseline and post-M4 rebase', async () => {
  const body = '[Memory]\n' + 'The crew arrived at the harbor.\n'.repeat(100);

  for (const position of ['before_last_user', 'after_last_user', 'append_last_user']) {
    // 1) Fresh baseline where historical users (`u1`, `u2`, `u3`) are already omitted.
    let state = null;
    for (const [n, hidden, day] of [
      [4, ['u3'], 1],
      [5, ['u3', 'u4'], 2],
      [6, ['u3', 'u4', 'u5'], 2],
    ]) {
      const args = rpTurnIndexed(n, hidden, state, { status: `day ${day}`, position });
      args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
      args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day 2` });
      let seenHunks = [];
      const mock = args.evaluateJevFn;
      args.evaluateJevFn = (req) => {
        seenHunks = req.hunks || [];
        return mock(req);
      };
      const r = await processRequestTurn(args);
      assert.equal(
        r.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith(body)).length,
        1,
        `fresh-baseline ${position} turn ${n}: [Memory] card must stay at 1 copy`
      );
      assert.ok(
        !seenHunks.some((h) => h.changeKind === 'removed' && String(h.beforeText || '').includes('[Memory]')),
        `fresh-baseline ${position} turn ${n}: must not emit false [Memory] removal hunk`
      );
      state = r.nextScopeState;
    }

    // 2) Post-M4 rebase after rejecting pinned `u9`, tested with `u10` both hidden and visible.
    const r8Args = rpTurnIndexed(8, [], null, { status: 'day 1', position });
    r8Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    r8Args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day 2` });
    const r8 = await processRequestTurn(r8Args);

    const r9Args = rpTurnIndexed(9, [], r8.nextScopeState, { status: 'day 1', position });
    r9Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    r9Args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day 2` });
    r9Args.currRawMessages.find((m) => m.memo === 'u9').cachePoint = true;
    const r9 = await processRequestTurn(r9Args);

    const r10Args = rpTurnIndexed(10, ['u9'], r9.nextScopeState, { status: 'day 1', position });
    r10Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
    r10Args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day 2` });
    const r10 = await processRequestTurn(r10Args);
    assert.equal(r10.outcome, 'auto_rebase');
    assert.equal(r10.reason, 'context_window_shifted');

    for (const [branch, hidden11] of [
      ['u10-hidden', ['u9', 'u10']],
      ['u10-visible', ['u9']],
    ]) {
      const r11Args = rpTurnIndexed(11, hidden11, r10.nextScopeState, { status: 'day 1', position });
      r11Args.currRawMessages[0].content = LONG_STATIC_SYSTEM.repeat(40);
      r11Args.currRawMessages.splice(-2, 0, { role: 'user', content: `${body}Day 2` });
      let seenHunks = [];
      const mock = r11Args.evaluateJevFn;
      r11Args.evaluateJevFn = (req) => {
        seenHunks = req.hunks || [];
        return mock(req);
      };
      const r11 = await processRequestTurn(r11Args);
      assert.equal(
        r11.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith(body)).length,
        1,
        `post-M4 ${position} ${branch}: [Memory] card must stay at 1 copy`
      );
      assert.ok(
        !seenHunks.some((h) => h.changeKind === 'removed' && String(h.beforeText || '').includes('[Memory]')),
        `post-M4 ${position} ${branch}: must not emit false [Memory] removal hunk`
      );
    }
  }
});

test('v0.7.19-P1-2: sliding trim retiring expired preservedHiddenUsers preserves sliding window and enforces safety guards', async () => {
  const mkTurn = (n, hidden, prev, status, opts = {}) =>
    rpTurnIndexed(n, hidden, prev, {
      status,
      text: { u4: 'short hidden user prompt', ...(opts.text || {}) },
      ...opts,
    });

  // Anchor a ledger delta on u4 (base at turn 3, delta turn at turn 4).
  const base3 = await processRequestTurn(mkTurn(3, [], null, 'day 1'));
  const anchored4 = await processRequestTurn(mkTurn(4, [], base3.nextScopeState, 'day 2'));
  assert.equal(anchored4.outcome, 'relocated');
  assert.equal(anchored4.nextScopeState.ledger.turns.at(-1).id, 'u4');

  // Hide u4 on turn 5 (DB still intact) -> preservedHiddenUsers holds u4.
  const hidden5 = await processRequestTurn(mkTurn(5, ['u4'], anchored4.nextScopeState, 'day 2'));
  assert.equal(hidden5.outcome, 'fast_path');
  assert.deepEqual(hidden5.nextScopeState.preservedHiddenUsers?.map((u) => u.id), ['u4']);

  // Grow cleanly to turn 9 while u4 stays hidden.
  let state = hidden5.nextScopeState;
  for (const n of [6, 7, 8, 9]) {
    const r = await processRequestTurn(mkTurn(n, ['u4'], state, 'day 2'));
    assert.equal(r.outcome, 'fast_path');
    state = r.nextScopeState;
  }

  const frontTrimTo9 = ['a1', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6', 'a6', 'u7', 'a7', 'u8', 'a8'];

  // 1) Fast-path sliding trim (unchanged status) retires u4 safely and pins u4's delta.
  const slideFast = await processRequestTurn(mkTurn(10, frontTrimTo9, state, 'day 2'));
  assert.equal(slideFast.outcome, 'fast_path');
  assert.equal(slideFast.reason, 'sliding_window_prechat_match');
  assert.equal(slideFast.prefixPreserved, true);
  assert.ok(!slideFast.messages.some((m) => m.memo === 'u4'));
  assert.ok(slideFast.messages.some((m) => typeof m.content === 'string' && m.content.includes('day 2')));
  assert.equal(slideFast.nextScopeState.preservedHiddenUsers, undefined);
  assert.deepEqual(
    slideFast.nextScopeState.beforeLastTurn.preservedHiddenUsers?.map((u) => u.id),
    ['u4']
  );

  // Replay on the sliding turn stays clean and keeps preservedHiddenUsers cleared.
  const rerollFast = await processRequestTurn(
    mkTurn(10, frontTrimTo9, slideFast.nextScopeState, 'day 2')
  );
  assert.equal(rerollFast.reason, 'identical_request_replay');
  assert.equal(rerollFast.nextScopeState.preservedHiddenUsers, undefined);

  // Real changed-content sliding reroll reconstructs via beforeLastTurn without leaking u4.
  {
    const changedRerollArgs = mkTurn(10, frontTrimTo9, slideFast.nextScopeState, 'day 2');
    changedRerollArgs.currRawMessages.at(-1).content = 'edited current turn 10';
    const changedReroll = await processRequestTurn(changedRerollArgs);
    assert.equal(changedReroll.reason, 'reroll_fast_path');
    assert.equal(changedReroll.prefixPreserved, true);
    assert.ok(!changedReroll.messages.some((m) => m.memo === 'u4'));
    assert.ok(
      !changedReroll.messages.some(
        (m) => typeof m.content === 'string' && m.content.includes('short hidden user prompt')
      )
    );
    assert.equal(
      changedReroll.messages.filter((m) => m.content === anchored4.nextScopeState.ledger.turns[0].text).length,
      1
    );
    assert.equal(changedReroll.nextScopeState.preservedHiddenUsers, undefined);
  }

  // Zero-hunk sliding path (M4): post-chat instruction change clears preservedHiddenUsers so later DB edit won't reset.
  {
    const postArgs = mkTurn(10, frontTrimTo9, state, 'day 2');
    postArgs.currRawMessages.push({ role: 'system', content: "Use today's weather." });
    const zeroHunkSlide = await processRequestTurn(postArgs);
    assert.equal(zeroHunkSlide.outcome, 'fast_path');
    assert.equal(zeroHunkSlide.reason, 'post_chat_only_change');
    assert.equal(zeroHunkSlide.nextScopeState.preservedHiddenUsers, undefined);
    assert.ok(!zeroHunkSlide.messages.some((m) => m.memo === 'u4'));
    assert.ok(zeroHunkSlide.messages.some((m) => typeof m.content === 'string' && m.content.includes('day 2')));

    const followArgs = mkTurn(11, frontTrimTo9, zeroHunkSlide.nextScopeState, 'day 2');
    followArgs.currRawMessages.push({ role: 'system', content: "Use today's weather." });
    followArgs.chatMeta.chatIdToHash.set('u4', hashText('edited after retirement'));
    const follow = await processRequestTurn(followArgs);
    assert.notEqual(follow.reason, 'hidden_user_state_changed');
    assert.equal(follow.prefixPreserved, true);
  }

  // 2) Relocated sliding trim (new status edit) retires u4 safely and pins u4's delta.
  const slideReloc = await processRequestTurn(mkTurn(10, frontTrimTo9, state, 'day 3'));
  assert.equal(slideReloc.outcome, 'relocated');
  assert.equal(slideReloc.reason, 'jev_relocated_sliding_window');
  assert.equal(slideReloc.prefixPreserved, true);
  assert.ok(!slideReloc.messages.some((m) => m.memo === 'u4'));
  assert.ok(slideReloc.messages.some((m) => typeof m.content === 'string' && m.content.includes('day 2')));
  assert.ok(slideReloc.messages.some((m) => typeof m.content === 'string' && m.content.includes('day 3')));
  assert.equal(slideReloc.nextScopeState.preservedHiddenUsers, undefined);

  // 3) Negative guard: u4 deleted from DB -> past_chat_deleted with deleteDiag.
  {
    const args = mkTurn(10, frontTrimTo9, state, 'day 2');
    args.chatMeta.allChatIds = new Set([...args.chatMeta.allChatIds].filter((id) => id !== 'u4'));
    const delRes = await processRequestTurn(args);
    assert.equal(delRes.reason, 'past_chat_deleted');
    assert.equal(delRes.diag.deleteDiag?.source, 'preserved_hidden_user');
  }

  // 4) Negative guard: u4 edited in DB -> hidden_user_state_changed (or context_window_shifted).
  {
    const args = mkTurn(10, frontTrimTo9, state, 'day 2');
    args.chatMeta.chatIdToHash.set('u4', hashText('edited hidden user prompt'));
    const editRes = await processRequestTurn(args);
    assert.equal(editRes.reason, 'hidden_user_state_changed');
  }

  // 5) Negative guard: retained window still includes message older than u4 (a2 < u4) -> context_window_shifted.
  {
    const partialSlide = await processRequestTurn(mkTurn(10, ['a1', 'u3', 'a3', 'u4'], state, 'day 2'));
    assert.equal(partialSlide.reason, 'context_window_shifted');
  }

  // 6) Negative guard: chatIdToIndex missing or retained window lacks memo mapping -> context_window_shifted.
  {
    const argsNoMap = mkTurn(10, frontTrimTo9, state, 'day 2');
    delete argsNoMap.chatMeta.chatIdToIndex;
    const noMapRes = await processRequestTurn(argsNoMap);
    assert.equal(noMapRes.reason, 'context_window_shifted');

    const argsAnon = mkTurn(10, frontTrimTo9, state, 'day 2');
    const firstChat = argsAnon.currRawMessages.find((m) => m.memo === 'u9');
    delete firstChat.memo;
    const anonRes = await processRequestTurn(argsAnon);
    assert.equal(anonRes.reason, 'context_window_shifted');
  }
});

test('v0.7.19-P1-3: aggregate delta-budget tightening shrinks multiple sub-remaining memory_summary blocks and keeps safety guards', async () => {
  const fillerTop = Array.from({ length: 45 }, (_, i) => `Archive entry ${i}: quiet market day in the capital.`).join('\n');
  const fillerBot = Array.from({ length: 45 }, (_, i) => `Archive note ${i}: harbor taxes stayed unchanged.`).join('\n');
  const paraContext = `${'Paragraph context line A. '.repeat(12)}\n${'Paragraph context line B. '.repeat(12)}`;
  const changedLine = (label, val) => `Current ${label}: ${val}. ${'Detail record note. '.repeat(35)}`;
  const makeDualMem = (loc, weather) =>
    `<memory>\nCharacter: Elara\n${fillerTop}\n\n${paraContext}\n${changedLine('location', loc)}\n\n${fillerBot}\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n${fillerTop}\n\n${paraContext}\n${changedLine('weather', weather)}\n\n${fillerBot}\n</memory>`;

  const baseSys = { role: 'system', content: 'Narrator instructions. '.repeat(120) };
  const c0 = { role: 'user', memo: 'c0', removable: true, content: 'Start.' };
  const a0 = { role: 'assistant', memo: 'a0', removable: true, content: 'Started.' };
  const c1 = { role: 'user', memo: 'c1', removable: true, content: 'Continue.' };
  const ids0 = new Set(['c0']);
  const ids1 = new Set(['c0', 'a0', 'c1']);

  const runDual = async ({ maxDeltaTokens, sourceCategory = 'memory_summary', severeContradiction = false, mem0, mem1 }) => {
    const cfg = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      adaptiveTailRefinement: false,
      debugLogging: true,
      maxDeltaTokens,
    };
    const jev = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.9,
        boundaryLevel: 'L2_section',
        boundaryConfidence: 0.9,
        sourceCategory,
        sourceConfidence: 0.9,
        contradictionProb: severeContradiction ? 0.95 : 0.05,
        strongOverrideWarning: severeContradiction,
        severeContradiction,
        priorityScore: 1,
      })),
      raw: {},
      model: 'mock-jev',
      provider: 'openrouter',
      latencyMs: 5,
      inputTokens: 100,
      costUsd: 0,
    });
    const r0 = await processRequestTurn({
      scopeKey: `v0719-p1-3-${maxDeltaTokens}-${sourceCategory}-${severeContradiction}`,
      currRawMessages: [baseSys, { role: 'system', content: mem0 }, c0],
      prevScopeState: null,
      chatMessageIds: ids0,
      chatMeta: { storeMessageCount: 1, allChatIds: ids0, disabledChatIds: new Set() },
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    return processRequestTurn({
      scopeKey: `v0719-p1-3-${maxDeltaTokens}-${sourceCategory}-${severeContradiction}`,
      currRawMessages: [baseSys, { role: 'system', content: mem1 }, c0, a0, c1],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: ids1,
      chatMeta: { storeMessageCount: 3, allChatIds: ids1, disabledChatIds: new Set() },
      settings: cfg,
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
  };

  const m0 = makeDualMem('Silverwood Keep', 'rainy');
  const m1 = makeDualMem('Ironhaven Port', 'sunny');

  // Measure untightened per-block sizes so we pick a ceiling above each single block but below their sum.
  const probe = await runDual({ maxDeltaTokens: 10000, mem0: m0, mem1: m1 });
  const totalTok = probe.diag.projectedDeltaTok;
  const maxBlk = probe.diag.maxBlockTok;
  assert.ok(maxBlk >= 1000 && maxBlk < 4000, `expected sub-4000 >=1000 block, got maxBlk=${maxBlk}`);
  assert.ok(totalTok > maxBlk, `expected sum ${totalTok} > maxBlk ${maxBlk}`);
  const ceiling = Math.max(maxBlk + 200, totalTok - 600);
  assert.ok(ceiling > maxBlk && ceiling < totalTok, `expected ${maxBlk} < ${ceiling} < ${totalTok}`);

  // 1) Aggregate overflow tightens memory_summary blocks that individually fit within ceiling.
  const tightened = await runDual({ maxDeltaTokens: ceiling, mem0: m0, mem1: m1 });
  assert.equal(tightened.outcome, 'relocated');
  assert.equal(tightened.prefixPreserved, true);
  assert.ok(tightened.diag.budgetTightenedCount >= 1);
  assert.ok(tightened.diag.projectedDeltaTok <= ceiling);
  assert.ok(tightened.messages.some((m) => typeof m.content === 'string' && m.content.includes('Ironhaven Port')));
  assert.ok(tightened.messages.some((m) => typeof m.content === 'string' && m.content.includes('sunny')));
  assert.equal(validateLedgerIntegrity(tightened.nextScopeState.ledger, null).valid, true);

  // 2) severeContradiction must NOT be tightened.
  const sev = await runDual({ maxDeltaTokens: ceiling, severeContradiction: true, mem0: m0, mem1: m1 });
  assert.equal(sev.outcome, 'auto_rebase');
  assert.ok(['jev_severe_contradiction', 'delta_tokens_limit_projected'].includes(sev.reason));
  assert.equal(sev.diag.budgetTightenedCount, undefined);

  // 3) Non-memory_summary must NOT be tightened.
  const dir = await runDual({ maxDeltaTokens: ceiling, sourceCategory: 'system_directive', mem0: m0, mem1: m1 });
  assert.equal(dir.outcome, 'auto_rebase');
  assert.equal(dir.reason, 'delta_tokens_limit_projected');
  assert.equal(dir.diag.budgetTightenedCount, undefined);

  // 4) Impossible aggregate excess rolls back cleanly.
  const imp = await runDual({ maxDeltaTokens: 300, mem0: m0, mem1: m1 });
  assert.equal(imp.outcome, 'auto_rebase');
  assert.equal(imp.reason, 'delta_tokens_limit_projected');
  assert.equal(imp.diag.budgetTightenedCount, undefined);

  // 5) Blocks strictly under 250 tokens must NOT be tightened.
  const smallTop = Array.from({ length: 12 }, (_, i) => `Small archive ${i}: calm market.`).join('\n');
  const smallBot = Array.from({ length: 12 }, (_, i) => `Small note ${i}: calm harbor.`).join('\n');
  const mkSmall = (loc, weather) =>
    `<memory>\nCharacter: Elara\n${smallTop}\n\nCurrent location: ${loc}.\n\n${smallBot}\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n${smallTop}\n\nCurrent weather: ${weather}.\n\n${smallBot}\n</memory>`;
  const smProbe = await runDual({
    maxDeltaTokens: 10000,
    mem0: mkSmall('Alpha', 'cold'),
    mem1: mkSmall('Beta', 'warm'),
  });
  assert.ok(smProbe.diag.maxBlockTok < 250, `expected <250 block, got ${smProbe.diag.maxBlockTok}`);
  const smTight = await runDual({
    maxDeltaTokens: smProbe.diag.projectedDeltaTok - 100,
    mem0: mkSmall('Alpha', 'cold'),
    mem1: mkSmall('Beta', 'warm'),
  });
  assert.equal(smTight.outcome, 'auto_rebase');
  assert.equal(smTight.reason, 'delta_tokens_limit_projected');
  assert.equal(smTight.diag.budgetTightenedCount, undefined);
  assert.equal(smTight.diag.budgetTightenDiag?.stop, 'no_eligible');
  assert.equal(smTight.diag.budgetTightenDiag?.belowMinTok, 2);

  // 6) M1: dual <memory> sections updating the same field preserve character attribution headers when tightened.
  const makeSameFieldDual = (elaraLoc, tobiasLoc, withHeaders = true) =>
    `<memory>\n${withHeaders ? 'Character: Elara\n' : ''}${fillerTop}\n\n${paraContext}\n${changedLine('location', elaraLoc)}\n\n${fillerBot}\n</memory>\n\n` +
    `<memory>\n${withHeaders ? 'Character: Tobias\n' : ''}${fillerTop}\n\n${paraContext}\n${changedLine('location', tobiasLoc)}\n\n${fillerBot}\n</memory>`;

  const attrRes = await runDual({
    maxDeltaTokens: 1600,
    mem0: makeSameFieldDual('Silverwood Keep', 'River Docks', true),
    mem1: makeSameFieldDual('Ironhaven Port', 'Northgate', true),
  });
  assert.equal(attrRes.outcome, 'relocated');
  assert.ok(attrRes.diag.budgetTightenedCount >= 1);
  const attrDelta = attrRes.nextScopeState.ledger.turns.at(-1).text;
  assert.ok(attrDelta.includes('Character: Elara'), 'must retain Elara attribution header');
  assert.ok(attrDelta.includes('Character: Tobias'), 'must retain Tobias attribution header');
  assert.ok(attrDelta.includes('Ironhaven Port'));
  assert.ok(attrDelta.includes('Northgate'));

  const attrItems = attrRes.nextScopeState.ledger.turns.at(-1).items;
  assert.ok(
    attrItems.some((it) => it.text.includes('Character: Elara') && it.text.includes('Ironhaven Port')),
    'must pair Elara with Ironhaven Port in same emitted item'
  );
  assert.ok(
    attrItems.some((it) => it.text.includes('Character: Tobias') && it.text.includes('Northgate')),
    'must pair Tobias with Northgate in same emitted item'
  );

  // 7) M1: headerless dual <memory> sections updating the same field roll back instead of emitting ambiguous updates.
  const ambigRes = await runDual({
    maxDeltaTokens: 1600,
    mem0: makeSameFieldDual('Silverwood Keep', 'River Docks', false),
    mem1: makeSameFieldDual('Ironhaven Port', 'Northgate', false),
  });
  assert.equal(ambigRes.outcome, 'auto_rebase');
  assert.equal(ambigRes.reason, 'delta_tokens_limit_projected');
  assert.equal(ambigRes.diag.budgetTightenedCount, undefined);

  // 8) MAJOR-1: full-width colon and equals-sign attribution formats preserve headers or roll back when headerless.
  for (const [label, charSep, locSep, elara, tobias] of [
    ['fullwidth', '인물：', '현재 위치：', 'Elara', 'Tobias'],
    ['equals', 'Character = ', 'Current location = ', 'Elara', 'Tobias'],
  ]) {
    const mkFmt = (eLoc, tLoc, withHdr) =>
      `<memory>\n${withHdr ? `${charSep}${elara}\n` : ''}${fillerTop}\n\n${paraContext}\n${locSep}${eLoc}. ${'Detail record note. '.repeat(35)}\n\n${fillerBot}\n</memory>\n\n` +
      `<memory>\n${withHdr ? `${charSep}${tobias}\n` : ''}${fillerTop}\n\n${paraContext}\n${locSep}${tLoc}. ${'Detail record note. '.repeat(35)}\n\n${fillerBot}\n</memory>`;

    const okFmt = await runDual({
      maxDeltaTokens: 1600,
      mem0: mkFmt('Silverwood Keep', 'River Docks', true),
      mem1: mkFmt('Ironhaven Port', 'Northgate', true),
    });
    assert.equal(okFmt.outcome, 'relocated', label);
    const items = okFmt.nextScopeState.ledger.turns.at(-1).items;
    assert.ok(
      items.some((it) => it.text.includes(`${charSep}${elara}`) && it.text.includes('Ironhaven Port')),
      `${label}: must pair Elara with Ironhaven Port`
    );
    assert.ok(
      items.some((it) => it.text.includes(`${charSep}${tobias}`) && it.text.includes('Northgate')),
      `${label}: must pair Tobias with Northgate`
    );

    const badFmt = await runDual({
      maxDeltaTokens: 1600,
      mem0: mkFmt('Silverwood Keep', 'River Docks', false),
      mem1: mkFmt('Ironhaven Port', 'Northgate', false),
    });
    assert.equal(badFmt.outcome, 'auto_rebase', `${label}: headerless must roll back`);
    assert.equal(badFmt.reason, 'delta_tokens_limit_projected', label);
    assert.equal(badFmt.diag.budgetTightenedCount, undefined, label);
  }

  // 9) MINOR-1: already-included distinct character header in shortened L1_paragraph passes without false rollback.
  const mkAlreadyIncluded = (eLoc, tLoc) =>
    `<memory>\nCharacter: Elara\n${paraContext}\n${changedLine('location', eLoc)}\n\n${fillerTop}\n${fillerBot}\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n${paraContext}\n${changedLine('location', tLoc)}\n\n${fillerTop}\n${fillerBot}\n</memory>`;
  for (const cap of [1600, 900]) {
    const incRes = await runDual({
      maxDeltaTokens: cap,
      mem0: mkAlreadyIncluded('Silverwood Keep', 'River Docks'),
      mem1: mkAlreadyIncluded('Ironhaven Port', 'Northgate'),
    });
    assert.equal(incRes.outcome, 'relocated', `already-included cap=${cap}`);
    const incItems = incRes.nextScopeState.ledger.turns.at(-1).items;
    assert.ok(incItems.some((it) => it.text.includes('Character: Elara') && it.text.includes('Ironhaven Port')));
    assert.ok(incItems.some((it) => it.text.includes('Character: Tobias') && it.text.includes('Northgate')));
  }

  // 10) Round 3 MAJOR-1: second-section-only update under L4_message (direct and low-confidence promotion)
  // preserves enclosing Tobias attribution, never emits Elara, and rolls back when headerless or shared-header.
  const runThreeTurnL4 = async ({ scopeKey, memFn, decideFn }) => {
    const turns = [
      c0,
      a0,
      c1,
      { role: 'assistant', memo: 'a1', removable: true, content: 'Arrived.' },
      { role: 'user', memo: 'c2', removable: true, content: 'Look around.' },
    ];
    const cfg = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      adaptiveTailRefinement: false,
      debugLogging: true,
      maxDeltaTokens: 1600,
    };
    const jev = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h, i) => decideFn(h, i, cfg)),
      raw: {},
      model: 'mock-jev',
      provider: 'openrouter',
      latencyMs: 5,
      inputTokens: 100,
      costUsd: 0,
    });
    let prev = null;
    for (const [turnIdx, eLoc, tLoc] of [
      [0, 'Harbor', 'River Docks'],
      [1, 'Silverwood Keep', 'River Docks'],
      [2, 'Silverwood Keep', 'Northgate'],
    ]) {
      const chat = turns.slice(0, turnIdx * 2 + 1);
      const ids = new Set(chat.map((m) => m.memo));
      prev = await processRequestTurn({
        scopeKey,
        currRawMessages: [baseSys, { role: 'system', content: memFn(eLoc, tLoc) }, ...chat],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: ids,
        chatMeta: { storeMessageCount: chat.length, allChatIds: ids, disabledChatIds: new Set() },
        settings: cfg,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: jev,
        nowMs: (turnIdx + 1) * 1000,
      });
    }
    return prev;
  };

  const krEntry = (name, loc, { withHeader = true, sharedPrefix = '' } = {}) =>
    `<memory>\n${sharedPrefix}${withHeader ? `Character: ${name}\n` : ''}` +
    '북부시장거리에서일어났던사건을조사하고도서관으로돌아갔다. '.repeat(16) +
    `\n\nCurrent location: ${loc}\n\n` +
    '다음날에는항구주변의친구들에게소식을전달하기로약속했다. '.repeat(16) +
    '\n</memory>';
  const krMem = (eLoc, tLoc, opts) =>
    `${krEntry('Elara', eLoc, opts)}\n\n${krEntry('Tobias', tLoc, opts)}`;

  const directL4 = (h) => ({
    hunkId: h.id,
    action: 'relocate_to_tail',
    actionConfidence: 0.95,
    boundaryLevel: 'L4_message',
    boundaryConfidence: 0.95,
    sourceCategory: 'memory_summary',
    sourceConfidence: 0.95,
    contradictionProb: 0.05,
    strongOverrideWarning: false,
    severeContradiction: false,
    priorityScore: 1,
  });

  let promotedLowConf = false;
  const promotedL4 = (h, i, cfg) => {
    const ans = {
      [`h${i}_action`]: { choice: 'relocate_to_tail', confidence: 0.95 },
      [`h${i}_boundary`]: { choice: 'L2_section', confidence: 0.45 },
      [`h${i}_source`]: { choice: 'memory_summary', confidence: 0.95 },
    };
    const dec = interpretHunkDecision(h, ans, i, cfg);
    if (dec.lowBoundaryConfidencePromoted && dec.boundaryLevel === 'L4_message') {
      promotedLowConf = true;
    }
    return dec;
  };

  for (const [mode, decideFn] of [
    ['direct-L4', directL4],
    ['low-conf-promoted-L4', promotedL4],
  ]) {
    const r2 = await runThreeTurnL4({
      scopeKey: `v0719-r3-major1-${mode}`,
      memFn: (e, t) => krMem(e, t),
      decideFn,
    });
    assert.equal(r2.outcome, 'relocated', mode);
    assert.equal(r2.diag.budgetTightenedCount, 1, mode);
    assert.ok(r2.diag.projectedDeltaTok <= 1600, mode);
    const items = r2.nextScopeState.ledger.turns.at(-1).items;
    assert.ok(
      items.some((it) => it.text.includes('Character: Tobias') && it.text.includes('Northgate')),
      `${mode}: must attribute Northgate to Tobias`
    );
    assert.ok(
      !items.some((it) => it.text.includes('Character: Elara')),
      `${mode}: must never emit Elara header for Tobias-only update`
    );
    assert.equal(validateLedgerIntegrity(r2.nextScopeState.ledger, null).valid, true, mode);
  }
  assert.equal(promotedLowConf, true, 'expected confidence 0.45 L2_section to promote to L4_message');

  // Headerless second-section-only update under L4_message -> safe rollback.
  const rHeaderless = await runThreeTurnL4({
    scopeKey: 'v0719-r3-major1-headerless',
    memFn: (e, t) => krMem(e, t, { withHeader: false }),
    decideFn: directL4,
  });
  assert.equal(rHeaderless.outcome, 'auto_rebase');
  assert.equal(rHeaderless.reason, 'delta_tokens_limit_projected');
  assert.equal(rHeaderless.diag.budgetTightenedCount, undefined);

  // Shared non-unique header (### Status) at top of both <memory> sections -> safe rollback.
  const rSharedHdr = await runThreeTurnL4({
    scopeKey: 'v0719-r3-major1-shared-hdr',
    memFn: (e, t) => krMem(e, t, { withHeader: true, sharedPrefix: '### Status\n' }),
    decideFn: directL4,
  });
  assert.equal(rSharedHdr.outcome, 'auto_rebase');
  assert.equal(rSharedHdr.reason, 'delta_tokens_limit_projected');
  assert.equal(rSharedHdr.diag.budgetTightenedCount, undefined);

  // 11) Round 4 MAJOR-1/2/3: nested Markdown, status-first fields, and shifted/dynamic frozen tail slots.
  // 11a) MAJOR-1: nested Markdown (## Elara ... ### Status / ## Tobias ... ### Status) tightening from L4/L3 to L2.
  const nestedMdEntry = (name, place, n, parentHeading = name, subHeading = 'Status') => {
    const story = '북부 시장 거리에서 일어났던 사건을 조사하고 도서관으로 돌아갔다. '.repeat(n);
    const others = '다음 날에는 항구 주변의 친구들에게 소식을 전달하기로 약속했다. '.repeat(n);
    return `## ${parentHeading}\n\n${story}\n\n${others}\n\n### ${subHeading}\n\nCurrent location: ${place}\nCondition: Healthy`;
  };
  for (const [label, n, pickBoundary, conf] of [
    ['md-direct-L4', 13, 'L4_message', 0.95],
    ['md-direct-L3', 26, 'L3_parent', 0.95],
    ['md-promoted-L3', 26, 'L2_section', 0.45],
  ]) {
    let sawExpected = false;
    const res = await runThreeTurnL4({
      scopeKey: `v0719-r4-major1-${label}`,
      memFn: (e, t) => `${nestedMdEntry('Elara', e, n)}\n\n${nestedMdEntry('Tobias', t, n)}`,
      decideFn: (h, i, cfg) => {
        const dec = interpretHunkDecision(
          h,
          {
            [`h${i}_action`]: { choice: 'relocate_to_tail', confidence: 0.95 },
            [`h${i}_boundary`]: { choice: pickBoundary, confidence: conf },
            [`h${i}_source`]: { choice: 'memory_summary', confidence: 0.95 },
          },
          i,
          cfg
        );
        if (
          (label === 'md-direct-L4' && dec.boundaryLevel === 'L4_message') ||
          (label === 'md-direct-L3' && dec.boundaryLevel === 'L3_parent') ||
          (label === 'md-promoted-L3' &&
            dec.lowBoundaryConfidencePromoted &&
            dec.boundaryLevel === 'L3_parent')
        ) {
          sawExpected = true;
        }
        return dec;
      },
    });
    assert.equal(sawExpected, true, `${label}: expected target boundary decision`);
    assert.equal(res.outcome, 'relocated', label);
    assert.equal(res.diag.budgetTightenedCount, 1, label);
    assert.ok(res.diag.projectedDeltaTok <= 1600, label);
    const items = res.nextScopeState.ledger.turns.at(-1).items;
    assert.ok(
      items.some((it) => it.text.includes('## Tobias') && it.text.includes('Northgate')),
      `${label}: must preserve ## Tobias with Northgate`
    );
    assert.ok(
      !items.some((it) => it.text.includes('Elara')),
      `${label}: must never include Elara`
    );
    assert.equal(validateLedgerIntegrity(res.nextScopeState.ledger, null).valid, true, label);
  }
  const resRepeatedParent = await runThreeTurnL4({
    scopeKey: 'v0719-r4-major1-repeated-parent',
    memFn: (e, t) =>
      `${nestedMdEntry('Elara', e, 26, 'Status', 'Details')}\n\n${nestedMdEntry('Tobias', t, 26, 'Status', 'Details')}`,
    decideFn: (h) => ({ ...directL4(h), boundaryLevel: 'L3_parent' }),
  });
  assert.equal(resRepeatedParent.outcome, 'auto_rebase');
  assert.equal(resRepeatedParent.reason, 'delta_tokens_limit_projected');
  assert.equal(resRepeatedParent.diag.budgetTightenedCount, undefined);

  // 11b) MAJOR-2: status-first layout (<memory>\nCurrent location: ...\nCharacter: ...) MUST roll back safely.
  const statusFirstEntry = (name, loc) =>
    krEntry(name, loc, { withHeader: true })
      .replace(`\n\nCurrent location: ${loc}`, '')
      .replace('<memory>\n', `<memory>\nCurrent location: ${loc}\n`);
  for (const [label, wrap, decideFn] of [
    ['sf-direct-L4', (s) => s, directL4],
    ['sf-promoted-L4', (s) => s, promotedL4],
    ['sf-L3-wrapper', (s) => `<memories>\n${s}\n</memories>`, (h) => ({ ...directL4(h), boundaryLevel: 'L3_parent' })],
  ]) {
    const sfRes = await runThreeTurnL4({
      scopeKey: `v0719-r4-major2-${label}`,
      memFn: (e, t) => wrap(`${statusFirstEntry('Elara', e)}\n\n${statusFirstEntry('Tobias', t)}`),
      decideFn,
    });
    assert.equal(sfRes.outcome, 'auto_rebase', label);
    assert.equal(sfRes.reason, 'delta_tokens_limit_projected', label);
    assert.equal(sfRes.diag.budgetTightenedCount, undefined, label);
  }

  // 11c) MAJOR-3: shifted (-2 with transient card) and dynamic (-101) frozen-tail slots.
  const tailCard = (e, t, headerMode) => {
    const one = (name, place) => {
      const story = '북부 시장 거리에서 일어났던 사건을 조사하고 도서관으로 돌아갔다. '.repeat(17);
      const recap = '항구를 떠나기 전에 오래된 성벽 근처에서 정찰을 마치고 동료들과 다음 이동 장소를 정했다. '.repeat(10);
      const others = '다음 날에는 항구 주변의 친구들에게 소식을 전달하기로 약속했다. '.repeat(17);
      return (
        '<memory>\n' +
        (headerMode === 'shared' ? '**Status**\n' : '') +
        (headerMode !== 'absent' ? `Character: ${name}\n` : '') +
        `${story}\n\nRecent events: ${place}. ${recap}\n\n${others}\n</memory>`
      );
    };
    return { role: 'system', content: `${one('Elara', e)}\n\n${one('Tobias', t)}` };
  };
  const tailSys = { role: 'system', content: 'Static system rules. '.repeat(120) };
  const tailTurns = ['u0', 'a1', 'u1', 'a2', 'u2'].map((memo, i) => ({
    memo,
    role: i % 2 ? 'assistant' : 'user',
    removable: true,
    content: memo,
  }));
  const tailPost1 = { role: 'user', content: 'Tiny post directive' };
  const tailTransient = { role: 'system', content: 'The local weather is rainy today.' };
  const tailMockLayout = async ({ candidateSlots }) => ({
    ok: true,
    resolvedModel: 'typesafe/jev-1.14',
    callCount: 1,
    usage: { inputTokens: 600, costUsd: 0.00003 },
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
      hoistRole: s.estimatedTokens >= 800 ? 'system' : 'keep_role',
      actionConfidence: 0.92,
      recencyProb: 0.3,
    })),
  });
  const runFrozenTailCase = async ({ headerMode, shift, dynamic }) => {
    const cfg = {
      ...DEFAULT_SETTINGS,
      maxDeltaTokens: 900,
      debugLogging: true,
      adaptiveTailRefinement: false,
      dynamicLorebookIsolation: false,
    };
    const jev = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h, i) =>
        interpretHunkDecision(
          h,
          {
            [`h${i}_action`]: { choice: 'relocate_to_tail', confidence: 0.95 },
            [`h${i}_boundary`]: { choice: 'L2_section', confidence: 0.9 },
            [`h${i}_source`]: { choice: 'memory_summary', confidence: 0.95 },
          },
          i,
          cfg
        )
      ),
      model: 'mock-jev',
      provider: 'openrouter',
      latencyMs: 5,
      inputTokens: 100,
      costUsd: 0,
      callCount: 1,
    });
    let prev = null;
    for (let idx = dynamic ? 0 : 1; idx <= 2; idx += 1) {
      const chat = tailTurns.slice(0, idx * 2 + 1);
      const ids = new Set(chat.map((m) => m.memo));
      const eLoc = idx === 2 && headerMode === 'unique' ? 'Northgate' : 'Silverwood Keep';
      const tLoc = idx === 2 && headerMode !== 'unique' ? 'Northgate' : 'River Docks';
      const currRawMessages = [
        tailSys,
        ...chat,
        ...(idx > 0 ? [tailCard(eLoc, tLoc, headerMode)] : []),
        ...(idx === 2 && shift ? [tailTransient] : []),
        tailPost1,
      ];
      prev = await processRequestTurn({
        scopeKey: `v0719-r4-major3-${headerMode}-${shift}-${dynamic}`,
        currRawMessages,
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: ids,
        chatMeta: { storeMessageCount: chat.length, allChatIds: ids, disabledChatIds: new Set() },
        settings: cfg,
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: jev,
        evaluateTailLayoutFn: dynamic ? async () => ({ ok: true, decisions: [] }) : tailMockLayout,
        nowMs: (idx + 1) * 1000,
      });
      if (idx === 1) {
        const expectedNeg = dynamic ? 101 : 2;
        assert.ok(
          prev.nextScopeState.frozenTailSlots.some((s) => s.negOffset === expectedNeg),
          `expected slot -${expectedNeg} for header=${headerMode} shift=${shift} dynamic=${dynamic}`
        );
      }
    }
    return prev;
  };

  for (const [headerMode, shift, dynamic] of [
    ['unique', false, false],
    ['unique', true, false],
    ['unique', false, true],
    ['shared', true, false],
    ['shared', false, true],
    ['absent', true, false],
    ['absent', false, true],
  ]) {
    const label = `tail-${headerMode}-shift${shift}-dyn${dynamic}`;
    const res = await runFrozenTailCase({ headerMode, shift, dynamic });
    if (headerMode === 'unique') {
      assert.equal(res.outcome, 'relocated', label);
      assert.ok(res.diag.budgetTightenedCount >= 1, label);
      const items = res.nextScopeState.ledger.turns.at(-1).items;
      assert.ok(
        items.some((it) => it.text.includes('Character: Elara') && it.text.includes('Northgate')),
        `${label}: must preserve Character: Elara with Northgate`
      );
      assert.ok(!items.some((it) => it.text.includes('Tobias')), `${label}: must not emit Tobias`);
      assert.equal(validateLedgerIntegrity(res.nextScopeState.ledger, null).valid, true, label);
    } else {
      assert.equal(res.outcome, 'auto_rebase', label);
      assert.equal(res.reason, 'delta_tokens_limit_projected', label);
      assert.equal(res.diag.budgetTightenedCount, undefined, label);
    }
  }
});

test('v0.7.19-C1: deep sliding window pulls back interior non_chat card run without explosion or duplication', async () => {
  const sysPrefix = { role: 'system', content: 'SYSTEM RULES '.repeat(80) };
  const makeCard = (i) => ({
    role: 'system',
    content: `MEMORY CARD ${String(i).padStart(2, '0')}: stable structured lore content block ${'x'.repeat(24)}`,
  });
  const makeChat = (i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    memo: `chat-${i}`,
    content: `Chat turn ${i}: discussion content ${'y'.repeat(20)}`,
  });
  const interiorCards = Array.from({ length: 36 }, (_, i) => makeCard(i));
  const chats19 = Array.from({ length: 19 }, (_, i) => makeChat(i + 1));
  const chatIds = new Set(chats19.map((m) => m.memo));
  const makeMeta = (ids) => ({
    storeMessageCount: ids.size,
    allChatIds: new Set(ids),
    disabledChatIds: new Set(),
    recentTexts: [],
  });
  const cfg = { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false };

  // 1) Deep slide 19 -> 2 with 36 interior non_chat cards between trimmed and surviving chats.
  const baseMsgs = [sysPrefix, ...chats19.slice(0, 17), ...interiorCards, ...chats19.slice(17)];
  const base = await processRequestTurn({
    scopeKey: 'c1-deep',
    currRawMessages: baseMsgs,
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: makeMeta(chatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  assert.equal(base.outcome, 'baseline_created');

  const nextUser = { role: 'user', memo: 'chat-20', content: 'New active user turn 20' };
  const slideChatIds = new Set([...chatIds, 'chat-20']);
  const slideMsgs = [sysPrefix, ...interiorCards, ...chats19.slice(17), nextUser];
  const slide = await processRequestTurn({
    scopeKey: 'c1-deep',
    currRawMessages: slideMsgs,
    prevScopeState: base.nextScopeState,
    chatMessageIds: slideChatIds,
    chatMeta: makeMeta(slideChatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(slide.diag.slidingSplitDiag.pulledBack, 36);
  assert.equal(slide.diag.slidingSplitDiag.matchedInterior, 36);
  assert.equal(slide.diag.slidingSplitDiag.reconciled, true);
  assert.notEqual(slide.outcome, 'auto_rebase');
  assert.ok((slide.diag.changeRatio ?? 0) < 0.1, `expected low changeRatio, got ${slide.diag.changeRatio}`);
  // Ensure every interior card appears at most once in the emitted messages.
  for (let i = 0; i < 36; i++) {
    const needle = `MEMORY CARD ${String(i).padStart(2, '0')}:`;
    const count = slide.messages.filter((m) => String(m.content || '').includes(needle)).length;
    assert.equal(count, 1, `expected exactly 1 emission of card ${i}, got ${count}`);
  }

  // 2) All-19-trimmed variant (only new chat-20 survives after the 36 interior cards).
  const allTrimmedMsgs = [sysPrefix, ...interiorCards, nextUser];
  const allTrimmed = await processRequestTurn({
    scopeKey: 'c1-all-trimmed',
    currRawMessages: allTrimmedMsgs,
    prevScopeState: base.nextScopeState,
    chatMessageIds: slideChatIds,
    chatMeta: makeMeta(slideChatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2500,
  });
  assert.equal(allTrimmed.diag.slidingSplitDiag.pulledBack, 36);
  assert.equal(allTrimmed.diag.slidingSplitDiag.matchedInterior, 36);
  assert.equal(allTrimmed.diag.slidingSplitDiag.reconciled, true);

  // 3) Negative guard 1: 12 brand-new preChat messages before surviving chats must NOT pull back.
  const newPreCards = Array.from({ length: 12 }, (_, i) => ({
    role: 'system',
    content: `BRAND NEW PRECHAT ${i}: completely unseen lore block ${'z'.repeat(24)}`,
  }));
  const newPreMsgs = [sysPrefix, ...newPreCards, ...chats19.slice(17), nextUser];
  const newPre = await processRequestTurn({
    scopeKey: 'c1-new-pre',
    currRawMessages: newPreMsgs,
    prevScopeState: base.nextScopeState,
    chatMessageIds: slideChatIds,
    chatMeta: makeMeta(slideChatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 3000,
  });
  assert.equal(newPre.diag.slidingSplitDiag.pulledBack, 0);
  assert.equal(newPre.outcome, 'auto_rebase');

  // 4) Negative guard 2: frozenPreChat message between interior cards stops backward walk without duplication.
  const frozenGuard = {
    role: 'system',
    content: 'FROZEN GUARD ANCHOR: this exact prechat message must never be duplicated across split.',
  };
  const guardBaseMsgs = [
    sysPrefix,
    frozenGuard,
    ...chats19.slice(0, 17),
    ...interiorCards,
    ...chats19.slice(17),
  ];
  const guardBase = await processRequestTurn({
    scopeKey: 'c1-frozen-guard',
    currRawMessages: guardBaseMsgs,
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta: makeMeta(chatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 4000,
  });
  const guardSlideMsgs = [
    sysPrefix,
    ...interiorCards.slice(0, 10),
    frozenGuard,
    ...interiorCards.slice(10),
    ...chats19.slice(17),
    nextUser,
  ];
  const guardSlide = await processRequestTurn({
    scopeKey: 'c1-frozen-guard',
    currRawMessages: guardSlideMsgs,
    prevScopeState: guardBase.nextScopeState,
    chatMessageIds: slideChatIds,
    chatMeta: makeMeta(slideChatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 5000,
  });
  assert.equal(guardSlide.diag.slidingSplitDiag.pulledBack, 26);
  assert.equal(guardSlide.diag.slidingSplitDiag.matchedInterior, 26);
  const guardCount = guardSlide.messages.filter((m) =>
    String(m.content || '').includes('FROZEN GUARD ANCHOR:')
  ).length;
  assert.equal(guardCount, 1, 'frozenPreChat guard must appear exactly once');

  // 5) Distant matched card separated by 8 brand-new preChat messages must NOT invalidate
  //    or widen the valid 3-card contiguous interior run right before origSplit.
  const gapNewPre = Array.from({ length: 8 }, (_, i) => ({
    role: 'system',
    content: `GAP NEW PRECHAT ${i}: unseen prechat block ${'q'.repeat(24)}`,
  }));
  const gapSlideMsgs = [
    sysPrefix,
    interiorCards[0],
    ...gapNewPre,
    ...interiorCards.slice(33, 36),
    ...chats19.slice(17),
    nextUser,
  ];
  const gapSlide = await processRequestTurn({
    scopeKey: 'c1-gap',
    currRawMessages: gapSlideMsgs,
    prevScopeState: base.nextScopeState,
    chatMessageIds: slideChatIds,
    chatMeta: makeMeta(slideChatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 6000,
  });
  assert.equal(gapSlide.diag.slidingSplitDiag.pulledBack, 3);
  assert.equal(gapSlide.diag.slidingSplitDiag.matchedInterior, 3);

  // 6) m1: Longer 12-card contiguous interior run must NOT subsidize an 8-card unseen gap to a distant card.
  const longGapSlideMsgs = [
    sysPrefix,
    interiorCards[0],
    ...gapNewPre,
    ...interiorCards.slice(24, 36),
    ...chats19.slice(17),
    nextUser,
  ];
  const longGapSlide = await processRequestTurn({
    scopeKey: 'c1-gap-long',
    currRawMessages: longGapSlideMsgs,
    prevScopeState: base.nextScopeState,
    chatMessageIds: slideChatIds,
    chatMeta: makeMeta(slideChatIds),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 7000,
  });
  assert.equal(longGapSlide.diag.slidingSplitDiag.pulledBack, 12);
  assert.equal(longGapSlide.diag.slidingSplitDiag.matchedInterior, 12);
  assert.equal(
    longGapSlide.messages.some((m) => String(m.content || '').includes('GAP NEW PRECHAT') && m.role === 'user'),
    false,
    'unseen preChat system messages must not be demoted into sliding chat'
  );
});

test('v0.7.19-audit-regressions: M1 sliding Continue keeps anchored updates, M2 prevents moving-card duplication, M3 guards plain L4 attribution', async () => {
  // M1: Sliding Continue must emit ordinary anchored ledger updates, not just pinnedToPrefix ones.
  {
    const prefix = (loc) => ({
      role: 'system',
      content: 'You narrate an adventure in the mountains. '.repeat(40) + `\n\nLocation: ${loc}\nTime: Morning`,
    });
    const ch = Array.from({ length: 12 }, (_, j) => ({
      role: j % 2 ? 'assistant' : 'user',
      memo: `c${j + 1}`,
      removable: true,
      content: `Chat turn ${j + 1} about the quest.`,
    }));
    const cards = [1, 2, 3].map((i) => ({
      role: 'system',
      content: `LORE CARD ${i} describes the local culture in the capital city in spring.`,
    }));
    const makeArgs = (currRawMessages, n, prev) => {
      const store = ch.slice(0, n);
      const ids = new Set(store.map((m) => m.memo));
      return {
        scopeKey: 'audit-m1',
        currRawMessages,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          disabledChatIds: new Set(),
          storeMessageCount: n,
          chatIdToIndex: new Map(store.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(store.map((m) => [m.memo, hashText(m.content)])),
        },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false },
        apiKey: 'local',
        evaluateJevFn: makeMockJev(),
        prevScopeState: prev?.nextScopeState || null,
        nowMs: 1000 * n,
      };
    };
    const r1 = await processRequestTurn(makeArgs([prefix('River Docks'), ...ch.slice(0, 2), ...cards, ...ch.slice(2, 5)], 5));
    const r2 = await processRequestTurn(makeArgs([prefix('Northgate'), ...ch.slice(0, 2), ...cards, ...ch.slice(2, 7)], 7, r1));
    const cont = [prefix('Northgate'), ...cards, ...ch.slice(2, 8), { role: 'user', content: CONTINUE_SENTINEL }];
    const r3 = await processRequestTurn(makeArgs(cont, 8, r2));
    assert.equal(r3.reason, 'continue_prefix_preserved');
    assert.ok(
      r3.messages.some((m) => String(m.content || '').includes('Northgate')),
      'sliding Continue must preserve anchored ledger update containing Northgate'
    );
  }

  // M2: Moving interior lore card must not duplicate across consecutive slides.
  {
    const pre = { role: 'system', content: 'STATIC PRECHAT RULES '.repeat(40) };
    const card = {
      role: 'system',
      content: 'MOVING LORE CARD: fixed-depth world note that floats between visible chat turns.',
    };
    const ch = Array.from({ length: 18 }, (_, j) => ({
      role: j % 2 ? 'assistant' : 'user',
      memo: `m2-${j + 1}`,
      removable: true,
      content: `Turn ${j + 1} content ${'w'.repeat(16)}`,
    }));
    const run = async (currRawMessages, n, prev) => {
      const store = ch.slice(0, n);
      const ids = new Set(store.map((m) => m.memo));
      return processRequestTurn({
        scopeKey: 'audit-m2',
        currRawMessages,
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          disabledChatIds: new Set(),
          storeMessageCount: n,
          chatIdToIndex: new Map(store.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(store.map((m) => [m.memo, hashText(m.content)])),
        },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false },
        apiKey: 'local',
        evaluateJevFn: makeMockJev(),
        nowMs: 1000 * n,
      });
    };
    const countCard = (res) =>
      res.messages.filter((m) => String(m.content || '').includes('MOVING LORE CARD:')).length;

    const b0 = await run([pre, ...ch.slice(0, 2), card, ...ch.slice(2, 5)], 5, null);
    const s1 = await run([pre, card, ...ch.slice(2, 7)], 7, b0);
    const s2 = await run([pre, ch[3], card, ...ch.slice(4, 9)], 9, s1);
    const fp = await run([pre, ch[3], card, ...ch.slice(4, 11)], 11, s2);
    assert.equal(countCard(b0), 1);
    assert.equal(countCard(s1), 1);
    assert.equal(countCard(s2), 1, 'second slide must not duplicate moving card');
    assert.equal(countCard(fp), 1, 'following fast path must not duplicate moving card');

    // M2-R2: Consecutive leading positions across multiple slides before returning to interior.
    const r0 = await run([pre, ...ch.slice(0, 2), card, ...ch.slice(2, 7)], 7, null);
    const r1 = await run([pre, card, ...ch.slice(4, 9)], 9, r0);
    const r2 = await run([pre, card, ...ch.slice(6, 11)], 11, r1);
    const r3 = await run([pre, ch[7], card, ...ch.slice(8, 13)], 13, r2);
    const r4 = await run([pre, ch[9], card, ...ch.slice(10, 15)], 15, r3);
    const r5 = await run([pre, ch[9], card, ...ch.slice(10, 17)], 17, r4);
    for (const [label, res] of [['r0', r0], ['r1', r1], ['r2', r2], ['r3', r3], ['r4', r4], ['r5', r5]]) {
      assert.equal(countCard(res), 1, `M2-R2 ${label}: moving card must appear exactly once`);
      assert.equal(res.nextScopeState.frozenPreChat.length, 1, `M2-R2 ${label}: leading card must not be absorbed into frozenPreChat`);
    }

    // M2-R3: Editing a reconciled leading card preserves full unchanged status card content
    // (under both relocate_to_tail/L0_line and ignore_keep_frozen timestamp edits).
    const statusCard = (loc, stamp = '12:00') => ({
      role: 'system',
      content:
        `Character: Elara\nCompanion: Tobias\nInventory: Lantern, Silver Key\nRefresh: ${stamp}\nCurrent location: ${loc}`,
    });
    const runWithJev = async (currRawMessages, n, prev, jevFn) => {
      const store = ch.slice(0, n);
      const ids = new Set(store.map((m) => m.memo));
      return processRequestTurn({
        scopeKey: 'audit-m2-r3',
        currRawMessages,
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          disabledChatIds: new Set(),
          storeMessageCount: n,
          chatIdToIndex: new Map(store.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(store.map((m) => [m.memo, hashText(m.content)])),
        },
        settings: { ...DEFAULT_SETTINGS, debugLogging: true, tailOptimizationEnabled: false },
        apiKey: 'local',
        evaluateJevFn: jevFn,
        nowMs: 1000 * n,
      });
    };
    const l0Jev = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === 'L0_line')
          ? 'L0_line'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.95,
        sourceCategory: 'status_tracker',
        sourceConfidence: 0.95,
        contradictionProb: 0.1,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.5,
      })),
      resolvedModel: 'mock',
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0 },
      latencyMs: 10,
      callCount: 1,
    });
    const ignoreJev = makeMockJev({ action: 'ignore_keep_frozen' });

    for (const [mode, jevFn, stamp2, loc2] of [
      ['l0-edit', l0Jev, '12:00', 'Northgate'],
      ['ignore-timestamp', ignoreJev, '12:05', 'Harbor'],
    ]) {
      const e0 = await runWithJev([pre, ...ch.slice(0, 2), statusCard('Harbor'), ...ch.slice(2, 7)], 7, null, jevFn);
      const e1 = await runWithJev([pre, statusCard('Harbor'), ...ch.slice(4, 9)], 9, e0, jevFn);
      const e2 = await runWithJev([pre, statusCard(loc2, stamp2), ...ch.slice(6, 11)], 11, e1, jevFn);
      const e3 = await runWithJev([pre, ch[7], statusCard(loc2, stamp2), ...ch.slice(8, 13)], 13, e2, jevFn);
      const e4 = await runWithJev([pre, ch[9], statusCard('Castle', '12:10'), ...ch.slice(10, 15)], 15, e3, jevFn);
      for (const [step, res, expectedLoc] of [
        ['e2', e2, loc2],
        ['e3', e3, loc2],
        ['e4', e4, 'Castle'],
      ]) {
        const joined = res.messages.map((m) => String(m.content || '')).join('\n');
        assert.ok(joined.includes('Character: Elara'), `M2-R3 ${mode} ${step}: must preserve Character`);
        assert.ok(joined.includes('Companion: Tobias'), `M2-R3 ${mode} ${step}: must preserve Companion`);
        assert.ok(joined.includes('Inventory: Lantern, Silver Key'), `M2-R3 ${mode} ${step}: must preserve Inventory`);
        assert.ok(joined.includes(`Current location: ${expectedLoc}`), `M2-R3 ${mode} ${step}: must include ${expectedLoc}`);
        const exactCount = res.messages.filter((m) => String(m.content || '').includes(`Current location: ${expectedLoc}`)).length;
        assert.equal(exactCount, 1, `M2-R3 ${mode} ${step}: expected 1 copy of ${expectedLoc}, got ${exactCount}`);
      }
      if (mode === 'l0-edit') {
        const e4Joined = e4.messages.map((m) => String(m.content || '')).join('\n');
        assert.ok(!e4Joined.includes('Northgate'), 'M2-R3 e4: must not emit stale Northgate update');
      }
    }

    // M2-R3 / M4-R4 fallback: edited leading reconciled card + extra unseen preChat card safely rebases,
    // and when the frozen card subsequently moves back into sliding chat interior, resets via prechat_cards_moved_to_chat.
    const fb0 = await runWithJev([pre, ...ch.slice(0, 2), statusCard('Harbor'), ...ch.slice(2, 7)], 7, null, l0Jev);
    const fb1 = await runWithJev([pre, statusCard('Harbor'), ...ch.slice(4, 9)], 9, fb0, l0Jev);
    const extraPre = { role: 'system', content: 'UNSEEN PRECHAT INSERT: brand new system note block.' };
    const fb2 = await runWithJev([pre, extraPre, statusCard('Northgate'), ...ch.slice(6, 11)], 11, fb1, l0Jev);
    assert.equal(fb2.outcome, 'auto_rebase');
    assert.equal(fb2.reason, 'context_window_shifted');
    assert.equal(fb2.messages.filter((m) => String(m.content || '').includes('Current location: Northgate')).length, 1);
    const fb3 = await runWithJev([pre, extraPre, ch[7], statusCard('Northgate'), ...ch.slice(8, 13)], 13, fb2, l0Jev);
    assert.equal(fb3.outcome, 'auto_rebase');
    assert.equal(fb3.reason, 'prechat_cards_moved_to_chat');
    assert.equal(fb3.messages.filter((m) => String(m.content || '').includes('Current location: Northgate')).length, 1);
    const fb4 = await runWithJev([pre, extraPre, ch[9], statusCard('Castle'), ...ch.slice(10, 15)], 15, fb3, l0Jev);
    assert.equal(fb4.messages.filter((m) => String(m.content || '').includes('Current location: Castle')).length, 1);
    assert.equal(fb4.messages.some((m) => String(m.content || '').includes('Northgate')), false);

    // M1-R5: frozen card edited (timestamp 12:00 -> 12:05 or location change) while moving back into sliding interior.
    for (const [label, jevFn, loc3] of [
      ['m1r5-l0-ts', l0Jev, 'Northgate'],
      ['m1r5-l0-loc', l0Jev, 'Castle'],
      ['m1r5-ignore-ts', ignoreJev, 'Northgate'],
    ]) {
      const f3e = await runWithJev([pre, extraPre, ch[7], statusCard(loc3, '12:05'), ...ch.slice(8, 13)], 13, fb2, jevFn);
      assert.equal(f3e.outcome, 'auto_rebase', `${label}: must detect edited moved card`);
      assert.equal(f3e.reason, 'prechat_cards_moved_to_chat', `${label}`);
      assert.equal(f3e.messages.filter((m) => String(m.content || '').includes('Inventory: Lantern, Silver Key')).length, 1, `${label} f3e`);
      const f4e = await runWithJev([pre, extraPre, ch[9], statusCard('Castle', '12:10'), ...ch.slice(10, 15)], 15, f3e, jevFn);
      assert.equal(f4e.messages.filter((m) => String(m.content || '').includes('Inventory: Lantern, Silver Key')).length, 1, `${label} f4e`);
      assert.equal(f4e.messages.some((m) => String(m.content || '').includes('제거/비활성화됨')), false, `${label} no removal delta`);
      if (loc3 === 'Northgate') {
        assert.equal(f4e.messages.some((m) => String(m.content || '').includes('Northgate')), false, `${label} no stale Northgate`);
      }
    }

    // M2-R5: editing a status card (timestamp 12:00 -> 12:05) on its FIRST leading slide.
    for (const [label, jevFn] of [['m2r5-l0', l0Jev], ['m2r5-ignore', ignoreJev]]) {
      const s0 = await runWithJev([pre, ...ch.slice(0, 2), statusCard('Harbor', '12:00'), ...ch.slice(2, 7)], 7, null, jevFn);
      const s1 = await runWithJev([pre, statusCard('Harbor', '12:05'), ...ch.slice(4, 9)], 9, s0, jevFn);
      const s2 = await runWithJev([pre, ch[5], statusCard('Harbor', '12:05'), ...ch.slice(6, 11)], 11, s1, jevFn);
      const s3 = await runWithJev([pre, ch[7], statusCard('Castle', '12:10'), ...ch.slice(8, 13)], 13, s2, jevFn);
      assert.equal(s1.diag?.slidingSplitDiag?.finalSplit, 1, `${label} s1 finalSplit`);
      for (const [step, res, expectedLoc] of [['s1', s1, 'Harbor'], ['s2', s2, 'Harbor'], ['s3', s3, 'Castle']]) {
        assert.equal(res.messages.filter((m) => String(m.content || '').includes('Inventory: Lantern, Silver Key')).length, 1, `${label} ${step}`);
        assert.equal(res.messages.filter((m) => String(m.content || '').includes(`Current location: ${expectedLoc}`)).length, 1, `${label} ${step} loc`);
      }
      assert.equal(s3.messages.some((m) => String(m.content || '').includes('Harbor')), false, `${label} no stale Harbor`);
    }

    // M3-R5: inserting unrelated extraPre while unchanged Harbor card is already in currTailRawFps
    // must NOT demote extraPre to user role or track it in reconciledInteriorFps.
    const u3 = await runWithJev([pre, extraPre, ch[5], statusCard('Harbor'), ...ch.slice(6, 11)], 11, fb1, l0Jev);
    assert.equal(u3.outcome, 'auto_rebase');
    assert.equal(u3.reason, 'context_window_shifted');
    const extraPreOut = u3.messages.filter((m) => String(m.content || '').includes('UNSEEN PRECHAT INSERT:'));
    assert.equal(extraPreOut.length, 1);
    assert.equal(extraPreOut[0].role, 'system', 'M3-R5: unrelated pre-chat system instruction must remain system role');
    assert.equal(u3.messages.filter((m) => String(m.content || '').includes('Current location: Harbor')).length, 1);
    assert.equal(u3.nextScopeState.reconciledInteriorFps, undefined);

    // M1-R6: changing a reconciled leading card during non-sliding growth safely rebases
    // so subsequent sliding edits never drop the card or its fields.
    for (const [label, jevFn] of [['m1r6-l0', l0Jev], ['m1r6-ignore', ignoreJev]]) {
      const g0 = await runWithJev([pre, ...ch.slice(0, 2), statusCard('Harbor', '12:00'), ...ch.slice(2, 7)], 7, null, jevFn);
      const g1 = await runWithJev([pre, statusCard('Harbor', '12:00'), ...ch.slice(6, 9)], 9, g0, jevFn);
      const g2 = await runWithJev([pre, statusCard('Harbor', '12:05'), ...ch.slice(6, 11)], 11, g1, jevFn);
      assert.equal(g2.outcome, 'auto_rebase', `${label} g2 must rebase`);
      assert.equal(g2.reason, 'context_window_shifted', `${label} g2`);
      const g3 = await runWithJev([pre, statusCard('Harbor', '12:10'), ...ch.slice(8, 13)], 13, g2, jevFn);
      const g4 = await runWithJev([pre, ch[9], statusCard('Harbor', '12:15'), ...ch.slice(10, 15)], 15, g3, jevFn);
      assert.equal(g4.outcome, 'auto_rebase', `${label} g4 must detect moved card`);
      assert.equal(g4.reason, 'prechat_cards_moved_to_chat', `${label} g4`);
      for (const [step, res, stamp] of [
        ['g2', g2, '12:05'],
        ['g3', g3, label === 'm1r6-ignore' ? '12:05' : '12:10'],
        ['g4', g4, '12:15'],
      ]) {
        const joined = res.messages.map((m) => String(m.content || '')).join('\n');
        assert.ok(joined.includes('Character: Elara'), `${label} ${step}: Character preserved`);
        assert.ok(joined.includes('Companion: Tobias'), `${label} ${step}: Companion preserved`);
        assert.ok(joined.includes('Inventory: Lantern, Silver Key'), `${label} ${step}: Inventory preserved`);
        assert.ok(joined.includes('Current location: Harbor'), `${label} ${step}: location preserved`);
        assert.equal(
          res.messages.filter((m) => String(m.content || '').includes(`Refresh: ${stamp}`)).length,
          1,
          `${label} ${step}: exactly 1 copy of ${stamp}`
        );
      }
    }

    // M2-R6: exact match consumes its previous interior card so a second similar card
    // cannot double-match it via continuity and get demoted to role 'user'.
    const elaraStatus = {
      role: 'system',
      content:
        'Region: Silverwood Crossing\nWeather: Steady Autumn Rain\nLocal Time: 14:30\nCharacter: Elara\nActivity: Checking the north gate ledger.',
    };
    const tobiasStatus = {
      role: 'system',
      content:
        'Region: Silverwood Crossing\nWeather: Steady Autumn Rain\nLocal Time: 14:30\nCharacter: Tobias\nActivity: Inspecting the east watchtower lanterns.',
    };
    // Case A: exact copy right before origSplit.
    const r6BaseA = await runWithJev([pre, ...ch.slice(0, 2), elaraStatus, ...ch.slice(2, 7)], 7, null, l0Jev);
    const r6CurrA = await runWithJev([pre, tobiasStatus, elaraStatus, ...ch.slice(4, 9)], 9, r6BaseA, l0Jev);
    assert.equal(r6CurrA.diag.slidingSplitDiag.origSplit, 3);
    assert.equal(r6CurrA.diag.slidingSplitDiag.finalSplit, 2);
    assert.equal(r6CurrA.diag.slidingSplitDiag.pulledBack, 1);
    assert.equal(r6CurrA.diag.slidingSplitDiag.matchedInterior, 1);
    const tobiasOutA = r6CurrA.messages.filter((m) => String(m.content || '').includes('Character: Tobias'));
    assert.equal(tobiasOutA.length, 1);
    assert.equal(
      tobiasOutA[0].role === 'system' || tobiasOutA[0].name === DELTA_MSG_NAME,
      true,
      'M2-R6 Case A: Tobias must not be demoted into sliding chat as a standalone user message'
    );
    assert.equal(r6CurrA.nextScopeState.reconciledInteriorFps?.length, 1);
    // Case B: exact copy already inside the current sliding tail.
    const r6CurrB = await runWithJev([pre, tobiasStatus, ch[4], elaraStatus, ...ch.slice(5, 9)], 9, r6BaseA, l0Jev);
    assert.equal(r6CurrB.diag.slidingSplitDiag.pulledBack, 0);
    const tobiasOutB = r6CurrB.messages.filter((m) => String(m.content || '').includes('Character: Tobias'));
    assert.equal(tobiasOutB.length, 1);
    assert.equal(
      tobiasOutB[0].role === 'system' || tobiasOutB[0].name === DELTA_MSG_NAME,
      true,
      'M2-R6 Case B: Tobias must not be demoted into sliding chat as a standalone user message'
    );

    // M1-R7: previously relocated unabsorbed pre-chat card must not duplicate on the following slides or Continue.
    const assertSingleDelta = (res, content, label) => {
      const hits = res.messages.filter((m) => String(m.content || '').includes(content));
      assert.equal(hits.length, 1, `${label}: expected exactly 1 copy`);
      assert.equal(hits[0].name, DELTA_MSG_NAME, `${label}: expected delta emission, not standalone message`);
    };
    const assertSingleElara = (res, label) => {
      assert.equal(
        res.messages.filter((m) => String(m.content || '').includes(elaraStatus.content)).length,
        1,
        `${label}: expected exactly 1 copy of Elara`
      );
    };

    // Case A follow-up slides & Continue
    const r1A = await runWithJev([pre, tobiasStatus, elaraStatus, ...ch.slice(6, 11)], 11, r6CurrA, l0Jev);
    assert.equal(r1A.prefixPreserved, true, 'M1-R7 Case A r1: prefix preserved');
    assert.equal(r1A.diag.slidingSplitDiag.finalSplit, 2, 'M1-R7 Case A r1: finalSplit stays 2');
    assertSingleDelta(r1A, tobiasStatus.content, 'M1-R7 Case A r1');
    assertSingleElara(r1A, 'M1-R7 Case A r1');

    const r2A = await runWithJev([pre, tobiasStatus, ch[7], elaraStatus, ...ch.slice(8, 13)], 13, r1A, l0Jev);
    assert.equal(r2A.prefixPreserved, true, 'M1-R7 Case A r2: prefix preserved');
    assertSingleDelta(r2A, tobiasStatus.content, 'M1-R7 Case A r2');
    assertSingleElara(r2A, 'M1-R7 Case A r2');

    const r2AFront = await runWithJev([pre, tobiasStatus, elaraStatus, ...ch.slice(8, 13)], 13, r1A, l0Jev);
    assert.equal(r2AFront.prefixPreserved, true, 'M1-R7 Case A r2Front: prefix preserved');
    assertSingleDelta(r2AFront, tobiasStatus.content, 'M1-R7 Case A r2Front');
    assertSingleElara(r2AFront, 'M1-R7 Case A r2Front');

    const contA = await runWithJev(
      [pre, tobiasStatus, elaraStatus, ...ch.slice(6, 10), { role: 'user', content: CONTINUE_SENTINEL }],
      10,
      r6CurrA,
      l0Jev
    );
    assert.equal(contA.reason, 'continue_prefix_preserved', 'M1-R7 Case A Continue');
    assertSingleDelta(contA, tobiasStatus.content, 'M1-R7 Case A Continue');
    assertSingleElara(contA, 'M1-R7 Case A Continue');
    assert.equal(contA.nextScopeState, r6CurrA.nextScopeState, 'M1-R7 Case A Continue: state unchanged');

    // Case B follow-up slides & Continue
    const r1B = await runWithJev([pre, tobiasStatus, ch[6], elaraStatus, ...ch.slice(7, 11)], 11, r6CurrB, l0Jev);
    assert.equal(r1B.prefixPreserved, true, 'M1-R7 Case B r1: prefix preserved');
    assertSingleDelta(r1B, tobiasStatus.content, 'M1-R7 Case B r1');
    assertSingleElara(r1B, 'M1-R7 Case B r1');

    const r2B = await runWithJev([pre, tobiasStatus, ch[7], elaraStatus, ...ch.slice(8, 13)], 13, r1B, l0Jev);
    assert.equal(r2B.prefixPreserved, true, 'M1-R7 Case B r2: prefix preserved');
    assertSingleDelta(r2B, tobiasStatus.content, 'M1-R7 Case B r2');
    assertSingleElara(r2B, 'M1-R7 Case B r2');

    const r1BFront = await runWithJev([pre, tobiasStatus, elaraStatus, ...ch.slice(6, 11)], 11, r6CurrB, l0Jev);
    assert.equal(r1BFront.prefixPreserved, true, 'M1-R7 Case B r1Front: prefix preserved');
    assertSingleDelta(r1BFront, tobiasStatus.content, 'M1-R7 Case B r1Front');
    assertSingleElara(r1BFront, 'M1-R7 Case B r1Front');

    const contB = await runWithJev(
      [pre, tobiasStatus, ch[6], elaraStatus, ...ch.slice(7, 10), { role: 'user', content: CONTINUE_SENTINEL }],
      10,
      r6CurrB,
      l0Jev
    );
    assert.equal(contB.reason, 'continue_prefix_preserved', 'M1-R7 Case B Continue');
    assertSingleDelta(contB, tobiasStatus.content, 'M1-R7 Case B Continue');
    assertSingleElara(contB, 'M1-R7 Case B Continue');
    assert.equal(contB.nextScopeState, r6CurrB.nextScopeState, 'M1-R7 Case B Continue: state unchanged');

    // Edit, removal, and ignoreJev safety
    const tobiasStatusV2 = {
      role: 'system',
      content: tobiasStatus.content.replace(
        'Inspecting the east watchtower lanterns.',
        'Locking the south gate vault.'
      ),
    };
    for (const [label, prevRes, nextMain, nextCont] of [
      [
        'Case A',
        r6CurrA,
        [pre, tobiasStatusV2, elaraStatus, ...ch.slice(6, 11)],
        [pre, tobiasStatusV2, elaraStatus, ...ch.slice(6, 10), { role: 'user', content: CONTINUE_SENTINEL }],
      ],
      [
        'Case B',
        r6CurrB,
        [pre, tobiasStatusV2, ch[6], elaraStatus, ...ch.slice(7, 11)],
        [pre, tobiasStatusV2, ch[6], elaraStatus, ...ch.slice(7, 10), { role: 'user', content: CONTINUE_SENTINEL }],
      ],
    ]) {
      const editRes = await runWithJev(nextMain, 11, prevRes, l0Jev);
      assert.equal(editRes.reason, 'context_window_shifted', `M1-R7 ${label} edit reset`);
      assert.equal(
        editRes.messages.filter((m) => String(m.content || '').includes(tobiasStatusV2.content)).length,
        1,
        `M1-R7 ${label} edit: 1 copy of V2`
      );
      assert.equal(
        editRes.messages.filter((m) => String(m.content || '').includes(tobiasStatus.content)).length,
        0,
        `M1-R7 ${label} edit: 0 copies of V1`
      );
      assertSingleElara(editRes, `M1-R7 ${label} edit`);

      const editCont = await runWithJev(nextCont, 10, prevRes, l0Jev);
      assert.equal(editCont.reason, 'continue_passthrough_unchanged_state', `M1-R7 ${label} edit Continue`);
      assert.equal(
        editCont.messages.filter((m) => String(m.content || '').includes(tobiasStatusV2.content)).length,
        1,
        `M1-R7 ${label} edit Continue: 1 copy of V2`
      );
      assert.equal(
        editCont.messages.filter((m) => String(m.content || '').includes(tobiasStatus.content)).length,
        0,
        `M1-R7 ${label} edit Continue: 0 copies of V1`
      );
      assert.equal(editCont.nextScopeState, prevRes.nextScopeState, `M1-R7 ${label} edit Continue: state unchanged`);
    }

    const removedB = await runWithJev([pre, ch[6], elaraStatus, ...ch.slice(7, 11)], 11, r6CurrB, l0Jev);
    assert.equal(removedB.reason, 'context_window_shifted', 'M1-R7 Case B removed reset');
    assert.equal(
      removedB.messages.filter((m) => String(m.content || '').includes('Character: Tobias')).length,
      0,
      'M1-R7 Case B removed: 0 copies of Tobias'
    );
    assertSingleElara(removedB, 'M1-R7 Case B removed');

    const ignBase = await runWithJev([pre, ...ch.slice(0, 2), elaraStatus, ...ch.slice(2, 7)], 7, null, ignoreJev);
    const ignCurrA = await runWithJev([pre, tobiasStatus, elaraStatus, ...ch.slice(4, 9)], 9, ignBase, ignoreJev);
    const ignNextA = await runWithJev([pre, tobiasStatus, elaraStatus, ...ch.slice(6, 11)], 11, ignCurrA, ignoreJev);
    assert.equal(
      ignNextA.messages.filter((m) => String(m.content || '').includes('Character: Tobias')).length,
      0,
      'M1-R7 Case A ignoreJev: 0 copies of ignored Tobias'
    );
    assertSingleElara(ignNextA, 'M1-R7 Case A ignoreJev');

    const ignCurrB = await runWithJev([pre, tobiasStatus, ch[4], elaraStatus, ...ch.slice(5, 9)], 9, ignBase, ignoreJev);
    const ignNextB = await runWithJev([pre, tobiasStatus, ch[6], elaraStatus, ...ch.slice(7, 11)], 11, ignCurrB, ignoreJev);
    assert.equal(
      ignNextB.messages.filter((m) => String(m.content || '').includes('Character: Tobias')).length,
      0,
      'M1-R7 Case B ignoreJev: 0 copies of ignored Tobias'
    );
    assertSingleElara(ignNextB, 'M1-R7 Case B ignoreJev');

    // M1-R4: sliding directly to a chat-only window (currSlidingStartIdx === 0) must not throw TDZ ReferenceError.
    const tdz0 = await runWithJev([pre, ...ch.slice(0, 2), statusCard('Harbor'), ...ch.slice(2, 7)], 7, null, l0Jev);
    const tdz1 = await runWithJev([pre, statusCard('Harbor'), ...ch.slice(4, 9)], 9, tdz0, l0Jev);
    const tdz2 = await runWithJev([...ch.slice(6, 11)], 11, tdz1, l0Jev);
    assert.ok(tdz2 && Array.isArray(tdz2.messages));
    const tdzCont = await runWithJev([...ch.slice(6, 11), { role: 'user', content: CONTINUE_SENTINEL }], 11, tdz1, l0Jev);
    assert.ok(tdzCont && Array.isArray(tdzCont.messages));

    // M2-R4: 2 leading reconciled cards where card 1 is edited and card 2 is unchanged must preserve both 1x.
    const extraLore = { role: 'system', content: 'Travel rule: No weapons allowed inside the temple walls.' };
    for (const [label, jevFn, stamp2, loc2] of [
      ['m2r4-l0', l0Jev, '12:00', 'Northgate'],
      ['m2r4-ignore', ignoreJev, '12:05', 'Harbor'],
    ]) {
      const m0 = await runWithJev([pre, ...ch.slice(0, 2), statusCard('Harbor'), extraLore, ...ch.slice(2, 7)], 7, null, jevFn);
      const m1 = await runWithJev([pre, statusCard('Harbor'), extraLore, ...ch.slice(4, 9)], 9, m0, jevFn);
      const m2 = await runWithJev([pre, statusCard(loc2, stamp2), extraLore, ...ch.slice(6, 11)], 11, m1, jevFn);
      const m3 = await runWithJev([pre, ch[7], statusCard(loc2, stamp2), extraLore, ...ch.slice(8, 13)], 13, m2, jevFn);
      const m4 = await runWithJev([pre, ch[9], statusCard('Castle', '12:10'), extraLore, ...ch.slice(10, 15)], 15, m3, jevFn);
      assert.equal(m2.diag.slidingSplitDiag.finalSplit, 1, `${label} m2 finalSplit`);
      for (const [step, res, expectedLoc] of [['m2', m2, loc2], ['m3', m3, loc2], ['m4', m4, 'Castle']]) {
        assert.equal(
          res.messages.filter((m) => String(m.content || '').includes(`Current location: ${expectedLoc}`)).length,
          1,
          `${label} ${step}: status card must appear exactly once`
        );
        assert.equal(
          res.messages.filter((m) => String(m.content || '').includes('No weapons allowed')).length,
          1,
          `${label} ${step}: extra lore card must appear exactly once`
        );
      }
      if (label === 'm2r4-l0') {
        assert.equal(m4.messages.some((m) => String(m.content || '').includes('Northgate')), false);
      }
    }

    // M3-R4: append-only growth between leading slides keeps reconciledInteriorFps and prevents duplication.
    const a0 = await run([pre, ...ch.slice(0, 2), card, ...ch.slice(2, 7)], 7, null);
    const a1 = await run([pre, card, ...ch.slice(6, 9)], 9, a0);
    const a2 = await run([pre, card, ...ch.slice(6, 11)], 11, a1); // append-only
    const a3 = await run([pre, card, ...ch.slice(8, 13)], 13, a2);
    const a4 = await run([pre, ch[9], card, ...ch.slice(10, 15)], 15, a3);
    const a5 = await run([pre, ch[11], card, ...ch.slice(12, 17)], 17, a4);
    assert.ok(a2.nextScopeState.reconciledInteriorFps?.length >= 1, 'M3-R4: append-only must retain reconciledInteriorFps');
    for (const [step, res] of [['a0', a0], ['a1', a1], ['a2', a2], ['a3', a3], ['a4', a4], ['a5', a5]]) {
      assert.equal(countCard(res), 1, `M3-R4 ${step}: card must appear exactly once`);
      assert.equal(res.nextScopeState.frozenPreChat.length, 1, `M3-R4 ${step}: frozenPreChat must stay 1`);
    }

    // m1-R3: removing the reconciled card clears reconciledInteriorFps completely (no stale carryover).
    const c0 = await run([pre, ...ch.slice(0, 2), card, ...ch.slice(2, 7)], 7, null);
    const c1 = await run([pre, card, ...ch.slice(4, 9)], 9, c0);
    assert.ok(c1.nextScopeState.reconciledInteriorFps?.length >= 1);
    const c2 = await run([pre, ...ch.slice(6, 11)], 11, c1);
    assert.equal(c2.nextScopeState.reconciledInteriorFps, undefined, 'm1-R3: removed card must clear reconciledInteriorFps');
    const c3 = await run([pre, ...ch.slice(6, 13)], 13, c2);
    assert.equal(c3.nextScopeState.reconciledInteriorFps, undefined, 'm1-R3: must remain cleared on follow-up fast path');
  }

  // M3: Plain/bracketed multi-character L4 message must NOT tighten away character attribution.
  {
    const baseSys = { role: 'system', content: 'Base world rules '.repeat(60) };
    const plainEntry = (name, loc) =>
      `Character: ${name}\n` +
      '북부시장거리에서일어났던사건을조사하고도서관으로돌아갔다. '.repeat(16) +
      `\n\nCurrent location: ${loc}\n\n` +
      '다음날에는항구주변의친구들에게소식을전달하기로약속했다. '.repeat(16);
    const bracketEntry = (name, loc) =>
      `[${name}]\n` +
      '북부시장거리에서일어났던사건을조사하고도서관으로돌아갔다. '.repeat(16) +
      `\n\nCurrent location: ${loc}\n\n` +
      '다음날에는항구주변의친구들에게소식을전달하기로약속했다. '.repeat(16);
    const turns = [
      { role: 'user', memo: 'm3-c0', removable: true, content: 'Start' },
      { role: 'assistant', memo: 'm3-a0', removable: true, content: 'Moved.' },
      { role: 'user', memo: 'm3-c1', removable: true, content: 'Continue.' },
      { role: 'assistant', memo: 'm3-a1', removable: true, content: 'Arrived.' },
      { role: 'user', memo: 'm3-c2', removable: true, content: 'Look around.' },
    ];
    const cfg = {
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      tailOptimizationEnabled: false,
      adaptiveTailRefinement: false,
      debugLogging: true,
      maxDeltaTokens: 1600,
    };
    const directL4 = async ({ hunks }) => ({
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === 'L4_message')
          ? 'L4_message'
          : h.candidates.some((c) => c.level === 'L2_section')
            ? 'L2_section'
            : h.candidates.at(-1)?.level || 'L4_message',
        boundaryConfidence: 0.95,
        sourceCategory: 'memory_summary',
        sourceConfidence: 0.95,
        contradictionProb: 0.05,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1,
      })),
      raw: {},
      model: 'mock-jev',
      provider: 'openrouter',
      latencyMs: 5,
      inputTokens: 100,
      costUsd: 0,
    });
    const plainMultiline = (name, loc) =>
      `Character: ${name}\n` +
      '북부시장거리에서일어났던사건을조사하고도서관으로돌아갔다. '.repeat(16) +
      `\n\nThey just arrived in ${loc}.\nCurrent location: ${loc}\n\n` +
      '다음날에는항구주변의친구들에게소식을전달하기로약속했다. '.repeat(16);
    const bracketMultiline = (name, loc) =>
      `[${name}]\n` +
      '북부시장거리에서일어났던사건을조사하고도서관으로돌아갔다. '.repeat(16) +
      `\n\nThey just arrived in ${loc}.\nCurrent location: ${loc}\n\n` +
      '다음날에는항구주변의친구들에게소식을전달하기로약속했다. '.repeat(16);
    for (const [label, memFn] of [
      ['plain', (eLoc, tLoc) => `${plainEntry('Elara', eLoc)}\n\n${plainEntry('Tobias', tLoc)}`],
      ['bracket', (eLoc, tLoc) => `${bracketEntry('Elara', eLoc)}\n\n${bracketEntry('Tobias', tLoc)}`],
      ['plain-multiline', (eLoc, tLoc) => `${plainMultiline('Elara', eLoc)}\n\n${plainMultiline('Tobias', tLoc)}`],
      ['bracket-multiline', (eLoc, tLoc) => `${bracketMultiline('Elara', eLoc)}\n\n${bracketMultiline('Tobias', tLoc)}`],
      ['shared-party-heading', (eLoc, tLoc) => `## Party\n${bracketMultiline('Elara', eLoc)}\n\n${bracketMultiline('Tobias', tLoc)}`],
    ]) {
      let prev = null;
      for (const [turnIdx, eLoc, tLoc] of [
        [0, 'Harbor', 'River Docks'],
        [1, 'Silverwood Keep', 'River Docks'],
        [2, 'Silverwood Keep', 'Northgate'],
      ]) {
        const chat = turns.slice(0, turnIdx * 2 + 1);
        const ids = new Set(chat.map((m) => m.memo));
        prev = await processRequestTurn({
          scopeKey: `audit-m3-${label}`,
          currRawMessages: [baseSys, { role: 'system', content: memFn(eLoc, tLoc) }, ...chat],
          prevScopeState: prev?.nextScopeState || null,
          chatMessageIds: ids,
          chatMeta: { storeMessageCount: chat.length, allChatIds: ids, disabledChatIds: new Set() },
          settings: cfg,
          apiKey: 'sk-or-v1-test',
          evaluateJevFn: directL4,
          nowMs: (turnIdx + 1) * 1000,
        });
      }
      assert.equal(prev.outcome, 'auto_rebase', `${label}: must safely rebase instead of dropping attribution`);
      assert.equal(prev.reason, 'delta_tokens_limit_projected', `${label}`);
      assert.equal(prev.diag?.budgetTightenedCount, undefined, `${label}`);
    }
  }
});

test('v0.7.19-C2: cutoffDiag.transition and assembledOverBudget emit accurately under debugLogging', async () => {
  const sys = { role: 'system', content: 'SYSTEM RULES '.repeat(60) };
  const makeMsg = (role, memo, text) => ({ role, memo, content: text });
  const hist = [];
  for (let i = 1; i <= 20; i++) {
    hist.push(makeMsg(i % 2 === 1 ? 'user' : 'assistant', `m${i}`, `Message ${i}: ${'word '.repeat(500)}`));
  }
  const active = makeMsg('user', 'm21', 'Active question');
  const ids = new Set([...hist.map((m) => m.memo), 'm21']);
  const meta = {
    storeMessageCount: ids.size,
    allChatIds: ids,
    disabledChatIds: new Set(),
    recentTexts: [],
  };
  const msgs = [sys, ...hist, active];
  const fullTok = historyTokens(msgs);

  // 1) Activated transition when over budget (keep rawSize <= budget * 1.15 so it is not reactive_only).
  const activeBudget = Math.floor(fullTok * 0.9);
  const act = projectHistory(msgs, msgs, null, ids, meta, activeBudget, true, 'h1', true, 4);
  assert.equal(act.cutoffDiag?.transition, 'activated');

  // 2) Retained transition on same input with existing anchor (when cutoffDiag is emitted).
  const ret = projectHistory(msgs, msgs, act.state, ids, meta, activeBudget, true, 'h1', true, 4);
  if (ret.cutoffDiag) assert.equal(ret.cutoffDiag.transition, 'retained');

  // 3) Cleared transition when feature is disabled with existing anchor.
  const clr = projectHistory(msgs, msgs, act.state, ids, meta, activeBudget, false, 'h2', true, 4);
  assert.equal(clr.cutoffDiag?.transition, 'cleared');

  // 4) assembledOverBudget emitted only when debugLogging is true AND outTokens > hostContextBudget.
  const smallBudget = Math.floor(fullTok * 0.4);
  const cfgDebug = { ...DEFAULT_SETTINGS, debugLogging: true, historyCutoffEnabled: false };
  const overRes = await processRequestTurn({
    scopeKey: 'c2-over',
    currRawMessages: msgs,
    prevScopeState: null,
    hostContextBudget: smallBudget,
    chatMessageIds: ids,
    chatMeta: meta,
    settings: cfgDebug,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  assert.ok(overRes.diag.assembledOverBudget > 0);
  assert.equal(overRes.diag.assembledOverBudget, historyTokens(overRes.messages) - smallBudget);

  const underRes = await processRequestTurn({
    scopeKey: 'c2-under',
    currRawMessages: msgs,
    prevScopeState: null,
    hostContextBudget: fullTok + 50000,
    chatMessageIds: ids,
    chatMeta: meta,
    settings: cfgDebug,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(underRes.diag.assembledOverBudget, undefined);

  const noDebugRes = await processRequestTurn({
    scopeKey: 'c2-nodebug',
    currRawMessages: msgs,
    prevScopeState: null,
    hostContextBudget: smallBudget,
    chatMessageIds: ids,
    chatMeta: meta,
    settings: { ...cfgDebug, debugLogging: false },
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 3000,
  });
  assert.equal(noDebugRes.diag?.assembledOverBudget, undefined);
});

test('v0.7.20-F2: returning reconciled depth cards require strict 1-to-1 shiftedTailPairs coverage', async () => {
  const pre = { role: 'system', content: 'static world rules '.repeat(3500) };
  const tinyCard = { role: 'user', content: 'Now' };
  const makeBigCard = (day, lineOverrides = {}) => ({
    role: 'user',
    content: [
      `Day ${day}`,
      ...Array.from({ length: 45 }, (_, i) => lineOverrides[i] ?? `lore field ${i} persistent state record value alpha beta gamma delta`),
    ].join('\n'),
  });
  const ch = Array.from({ length: 12 }, (_, i) => ({
    memo: `f2-ch${i}`,
    role: i % 2 ? 'assistant' : 'user',
    removable: true,
    content: `chat turn ${i} dialogue`,
  }));
  const cfg = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
  };
  const run = (raw, n, prev, action = 'ignore_keep_frozen') => {
    const ids = new Set(ch.slice(0, n).map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 'v0720-f2',
      currRawMessages: raw,
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        disabledChatIds: new Set(),
        storeMessageCount: n,
        chatIdToIndex: new Map(ch.slice(0, n).map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(ch.slice(0, n).map((m) => [m.memo, hashText(m.content)])),
      },
      settings: cfg,
      apiKey: 'sk-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: n * 1000,
    });
  };
  const bigV1 = makeBigCard(1);
  const bigV2Cont = makeBigCard(2, { 0: 'lore field 0 updated live continuity marker' }); // top changed, rest identical -> continuity matches
  const bigV2Rewritten = { role: 'user', content: 'Completely unrelated brand new content '.repeat(80) };

  const t1 = await run([pre, ...ch.slice(0, 6), tinyCard, bigV1, ch[6]], 7, null);
  const t2 = await run([pre, tinyCard, bigV1, ch[8]], 9, t1);
  assert.equal(t2.diag.slidingSplitDiag.pulledBack, 2);
  assert.equal(t2.nextScopeState.reconciledInteriorFps?.length, 2);

  // 1) Both exact return -> preserves prefix (no context_window_shifted), 1 copy each
  const exactRet = await run([pre, ch[8], ch[9], tinyCard, bigV1, ch[10]], 11, t2);
  assert.notEqual(exactRet.reason, 'context_window_shifted');
  assert.equal(exactRet.diag.shiftedTailInPrefix, 2);
  assert.equal(exactRet.messages.filter((m) => String(m.content || '').includes('lore field 44')).length, 1);

  // 2) One exact + one edited (continuity fallback) -> preserves prefix, 0 fake removal delta
  for (const act of ['ignore_keep_frozen', 'relocate_to_tail']) {
    const editRet = await run([pre, ch[8], ch[9], tinyCard, bigV2Cont, ch[10]], 11, t2, act);
    assert.notEqual(editRet.reason, 'context_window_shifted', `continuity ${act} must preserve prefix`);
    assert.equal(editRet.diag.shiftedTailInPrefix, 2);
    assert.equal(editRet.messages.some((m) => String(m.content || '').includes('제거/비활성화됨')), false);
    if (act === 'relocate_to_tail') {
      assert.equal(editRet.messages.some((m) => String(m.content || '').includes('updated live continuity marker')), true);
    }
  }

  // 3) One exact + one completely rewritten -> MUST still reset via context_window_shifted (reconciled_leading_edited)
  const rewRet = await run([pre, ch[8], ch[9], tinyCard, bigV2Rewritten, ch[10]], 11, t2, 'ignore_keep_frozen');
  assert.equal(rewRet.outcome, 'auto_rebase');
  assert.equal(rewRet.reason, 'context_window_shifted');
  assert.equal(rewRet.diag.contextShiftReason, 'reconciled_leading_edited');
  assert.equal(rewRet.messages.filter((m) => String(m.content || '').includes('Completely unrelated')).length, 1);
  assert.equal(rewRet.messages.some((m) => String(m.content || '').includes('lore field 44')), false);

  // 4) One deleted -> MUST still reset via context_window_shifted (reconciled_leading_edited)
  const delRet = await run([pre, ch[8], ch[9], tinyCard, ch[10]], 11, t2, 'ignore_keep_frozen');
  assert.equal(delRet.outcome, 'auto_rebase');
  assert.equal(delRet.reason, 'context_window_shifted');
  assert.equal(delRet.diag.contextShiftReason, 'reconciled_leading_edited');
  assert.equal(delRet.messages.some((m) => String(m.content || '').includes('lore field 44')), false);

  // 5) Identity mismatch (Elara/lorebookA -> Tobias/lorebookB) MUST reset and emit Tobias, never stale Elara
  const elaraCard = { ...bigV1, name: 'Elara', memo: 'lorebookA' };
  const tobiasBase = { ...bigV1, name: 'Tobias', memo: 'lorebookB' };
  const id1 = await run([pre, ...ch.slice(0, 6), tinyCard, elaraCard, ch[6]], 7, null);
  const id2 = await run([pre, tinyCard, elaraCard, ch[8]], 9, id1);
  for (const act of ['ignore_keep_frozen', 'relocate_to_tail']) {
    for (const tobiasCard of [tobiasBase, { ...bigV2Cont, name: 'Tobias', memo: 'lorebookB' }]) {
      const idRet = await run([pre, ch[8], ch[9], tinyCard, tobiasCard, ch[10]], 11, id2, act);
      assert.equal(idRet.outcome, 'auto_rebase');
      assert.equal(idRet.reason, 'context_window_shifted');
      assert.equal(idRet.diag.contextShiftReason, 'reconciled_leading_edited');
      assert.ok(idRet.messages.some((m) => m.name === 'Tobias' && m.memo === 'lorebookB'));
      assert.equal(idRet.messages.some((m) => m.name === 'Elara' || m.memo === 'lorebookA'), false);
    }
  }

  // 6) Exact-content memo-only identity change (lorebookA->lorebookB, hypaMemory->lorebook) MUST reset and emit new memo
  for (const [oldMemo, newMemo] of [['lorebookA', 'lorebookB'], ['hypaMemory', 'lorebook']]) {
    const prevMemoCard = { ...bigV1, memo: oldMemo };
    const currMemoCard = { ...bigV1, memo: newMemo };
    const m1 = await run([pre, ...ch.slice(0, 6), tinyCard, prevMemoCard, ch[6]], 7, null);
    const m2 = await run([pre, tinyCard, prevMemoCard, ch[8]], 9, m1);
    for (const act of ['ignore_keep_frozen', 'relocate_to_tail']) {
      const mRet = await run([pre, ch[8], ch[9], tinyCard, currMemoCard, ch[10]], 11, m2, act);
      assert.equal(mRet.outcome, 'auto_rebase');
      assert.equal(mRet.reason, 'context_window_shifted');
      assert.equal(mRet.diag.contextShiftReason, 'reconciled_leading_edited');
      assert.ok(mRet.messages.some((m) => m.memo === newMemo));
      assert.equal(mRet.messages.some((m) => m.memo === oldMemo), false);
    }
  }
});

test('v0.7.20-F2: subsequent sliding window retires reconciled-leading ledger items without touching unrelated deltas', async () => {
  const pre = { role: 'system', content: 'static world rules '.repeat(3500) };
  const unrelatedPre = { role: 'system', content: 'Unrelated faction status: Neutral.' };
  const unrelatedPreUpdated = { role: 'system', content: 'Unrelated faction status: Allied!' };
  const tinyCard = { role: 'user', content: 'Now' };
  const makeBigCard = (day, lineOverrides = {}) => ({
    role: 'user',
    content: [
      `Day ${day}`,
      ...Array.from({ length: 45 }, (_, i) => lineOverrides[i] ?? `lore field ${i} persistent state record value alpha beta gamma delta`),
    ].join('\n'),
  });
  const ch = Array.from({ length: 16 }, (_, i) => ({
    memo: `f2s-ch${i}`,
    role: i % 2 ? 'assistant' : 'user',
    removable: true,
    content: `chat turn ${i} dialogue`,
  }));
  const cfg = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
  };
  const run = (raw, n, prev, action = 'relocate_to_tail') => {
    const ids = new Set(ch.slice(0, n).map((m) => m.memo));
    return processRequestTurn({
      scopeKey: 'v0720-f2-slide',
      currRawMessages: raw,
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        disabledChatIds: new Set(),
        storeMessageCount: n,
        chatIdToIndex: new Map(ch.slice(0, n).map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(ch.slice(0, n).map((m) => [m.memo, hashText(m.content)])),
      },
      settings: cfg,
      apiKey: 'sk-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: n * 1000,
    });
  };
  const bigV1 = makeBigCard(1);
  const bigV2 = makeBigCard(2, { 0: 'lore field 0 updated live continuity marker' });
  const bigV2b = makeBigCard(2, {
    0: 'lore field 0 updated live continuity marker',
    10: 'lore field 10 intermediate turn update',
  });
  const bigV3 = makeBigCard(3, { 0: 'lore field 0 updated once more' });

  const t1 = await run([pre, unrelatedPre, ...ch.slice(0, 6), tinyCard, bigV1, ch[6]], 7, null);
  const t2 = await run([pre, unrelatedPre, tinyCard, bigV1, ch[8]], 9, t1);
  const t3 = await run([pre, unrelatedPre, ch[8], ch[9], tinyCard, bigV2, ch[10]], 11, t2);
  assert.notEqual(t3.reason, 'context_window_shifted');

  // (a) Next slide with Day 3 live card retires stale Day 2 delta; Day 3 appears once
  const t4WithV3 = await run([pre, unrelatedPre, ch[10], ch[11], tinyCard, bigV3, ch[12]], 13, t3);
  const deltaV3 = t4WithV3.messages.filter((m) => m.name === DELTA_MSG_NAME);
  assert.equal(deltaV3.some((m) => String(m.content || '').includes('updated live continuity marker')), false);
  assert.equal(t4WithV3.messages.filter((m) => String(m.content || '').includes('updated once more')).length, 1);

  // (a') Next slide with card removed drops stale Day 2 delta completely
  const t4Removed = await run([pre, unrelatedPre, ch[10], ch[11], tinyCard, ch[12]], 13, t3);
  assert.equal(t4Removed.messages.some((m) => String(m.content || '').includes('updated live continuity marker')), false);
  assert.equal(t4Removed.messages.some((m) => String(m.content || '').includes('lore field 44')), false);

  // (b) Mixed turn: unrelated pre-chat delta IS preserved while returning Day 2 delta is retired
  const t3Mixed = await run([pre, unrelatedPreUpdated, ch[8], ch[9], tinyCard, bigV2, ch[10]], 11, t2);
  assert.ok(t3Mixed.messages.some((m) => m.name === DELTA_MSG_NAME && String(m.content || '').includes('Allied!')));
  assert.ok(t3Mixed.messages.some((m) => m.name === DELTA_MSG_NAME && String(m.content || '').includes('updated live continuity marker')));
  const t4Mixed = await run([pre, unrelatedPreUpdated, ch[10], ch[11], tinyCard, bigV3, ch[12]], 13, t3Mixed);
  const mixedDeltas = t4Mixed.messages.filter((m) => m.name === DELTA_MSG_NAME);
  assert.equal(mixedDeltas.some((m) => String(m.content || '').includes('Allied!')), true);
  assert.equal(mixedDeltas.some((m) => String(m.content || '').includes('updated live continuity marker')), false);
  assert.equal(t4Mixed.messages.filter((m) => String(m.content || '').includes('updated once more')).length, 1);

  // (c) Intermediate non-sliding turn update (Day 2b) is also tagged and retired on slide
  const t3b = await run([pre, unrelatedPre, ch[8], ch[9], ch[10], ch[11], tinyCard, bigV2b, ch[12]], 13, t3);
  assert.notEqual(t3b.reason, 'context_window_shifted');
  assert.ok(t3b.messages.some((m) => m.name === DELTA_MSG_NAME && String(m.content || '').includes('intermediate turn update')));
  const t4AfterMid = await run([pre, unrelatedPre, ch[10], ch[11], ch[12], ch[13], tinyCard, bigV3, ch[14]], 15, t3b);
  const midDeltas = t4AfterMid.messages.filter((m) => m.name === DELTA_MSG_NAME);
  assert.equal(midDeltas.some((m) => String(m.content || '').includes('updated live continuity marker')), false);
  assert.equal(midDeltas.some((m) => String(m.content || '').includes('intermediate turn update')), false);
  assert.equal(t4AfterMid.messages.filter((m) => String(m.content || '').includes('updated once more')).length, 1);
});

test('v0.7.20-F2: provenance isolates persistent pre-chat dedup, keeps ignored/shifted edits, and retires removal notices', async () => {
  const pre = { role: 'system', content: 'static world rules '.repeat(3500) };
  const unrelatedPre = { role: 'system', content: 'Unrelated faction status: Neutral.' };
  const tinyCard = { role: 'user', content: 'Now' };
  const makeBigCard = (day, lineOverrides = {}) => ({
    role: 'user',
    content: [
      `Day ${day}`,
      ...Array.from({ length: 45 }, (_, i) => lineOverrides[i] ?? `lore field ${i} persistent state record value alpha beta gamma delta`),
    ].join('\n'),
  });
  const ch = Array.from({ length: 16 }, (_, i) => ({
    memo: `f2p-ch${i}`,
    role: i % 2 ? 'assistant' : 'user',
    removable: true,
    content: `chat turn ${i} dialogue`,
  }));
  const makeRun = (debugLogging) => (raw, n, prev, action = 'relocate_to_tail') => {
    const ids = new Set(ch.slice(0, n).map((m) => m.memo));
    return processRequestTurn({
      scopeKey: `v0720-f2-prov-${debugLogging}`,
      currRawMessages: raw,
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        disabledChatIds: new Set(),
        storeMessageCount: n,
        chatIdToIndex: new Map(ch.slice(0, n).map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(ch.slice(0, n).map((m) => [m.memo, hashText(m.content)])),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
      },
      apiKey: 'sk-test',
      evaluateJevFn: makeMockJev({ action }),
      nowMs: n * 1000,
    });
  };
  const bigV1 = makeBigCard(1);

  // 1) Cross-lifetime content-hash dedup MUST NOT retire a persistent pre-chat update
  const guildText =
    'Current party status: Elara and Tobias have reached the northern gates. All guards were alerted after the attempted raid. Access to the upper levels is restricted to members carrying a guild permit.';
  const guildCard = makeBigCard(1, { 0: guildText });
  const savedSys = { role: 'system', content: guildText };
  for (const debugLogging of [false, true]) {
    const run = makeRun(debugLogging);
    const r1 = await run([pre, unrelatedPre, ...ch.slice(0, 6), tinyCard, bigV1, ch[6]], 7, null);
    const r2 = await run([pre, unrelatedPre, tinyCard, bigV1, ch[8]], 9, r1);
    const r3 = await run([pre, unrelatedPre, ch[8], ch[9], tinyCard, guildCard, ch[10]], 11, r2);
    const r4 = await run([pre, savedSys, ...ch.slice(8, 12), tinyCard, guildCard, ch[12]], 13, r3);
    const r5 = await run([pre, savedSys, ...ch.slice(10, 14), tinyCard, ch[14]], 15, r4);
    assert.equal(
      r5.messages.some((m) => String(m.content || '').includes('guild permit')),
      true,
      `persistent pre-chat update must survive slide when debugLogging=${debugLogging}`
    );
  }

  // 2) Ignored timestamp edit and offset-shifting note MUST retain provenance and retire later edits
  const timeCard = (time, gate) => ({
    role: 'user',
    memo: 'lorebook',
    content: [
      `Updated at ${time}`,
      ...Array.from({ length: 45 }, (_, i) =>
        i === 10
          ? `North gate: ${gate}`
          : `lore field ${i} persistent state record value alpha beta gamma delta`
      ),
    ].join('\n'),
  });
  const first = timeCard('12:00', 'locked');
  const second = timeCard('12:05', 'locked');
  const third = timeCard('12:05', 'unlocked');
  const current = timeCard('12:10', 'locked');
  const runNoDebug = makeRun(false);
  for (const [act, extra] of [
    ['ignore_keep_frozen', []],
    ['relocate_to_tail', [{ role: 'user', content: 'Local scene note' }]],
  ]) {
    const m1 = await runNoDebug([pre, ...ch.slice(0, 6), first, ch[6]], 7, null);
    const m2 = await runNoDebug([pre, first, ch[8]], 9, m1);
    const m3 = await runNoDebug([pre, ch[8], ch[9], second, ch[10]], 11, m2, act);
    const m4 = await runNoDebug([pre, ...ch.slice(8, 12), third, ...extra, ch[12]], 13, m3);
    const m5Live = await runNoDebug([pre, ...ch.slice(10, 14), current, ...extra, ch[14]], 15, m4);
    const m5Gone = await runNoDebug([pre, ...ch.slice(10, 14), ...extra, ch[14]], 15, m4);
    assert.equal(
      m5Live.messages.some((m) => String(m.content || '').includes('North gate: unlocked')),
      false,
      `${act}: stale unlocked delta must retire when live card returns`
    );
    assert.equal(
      m5Gone.messages.some((m) => String(m.content || '').includes('North gate: unlocked')),
      false,
      `${act}: stale unlocked delta must retire when card is removed`
    );
  }

  // 3) Intermediate removal notice for a reconciled card MUST retire when the card returns on slide
  const runDebug = makeRun(true);
  const p0 = await runDebug([pre, unrelatedPre, ...ch.slice(0, 6), tinyCard, bigV1, ch[6]], 7, null);
  const p1 = await runDebug([pre, unrelatedPre, tinyCard, bigV1, ch[8]], 9, p0);
  const p2 = await runDebug([pre, unrelatedPre, ch[8], ch[9], tinyCard, bigV1, ch[10]], 11, p1);
  const p3 = await runDebug([pre, unrelatedPre, ...ch.slice(8, 12), tinyCard, ch[12]], 13, p2);
  assert.ok(
    p3.messages.some((m) => m.name === DELTA_MSG_NAME && String(m.content || '').includes('제거/비활성화됨')),
    'precondition: intermediate removal should emit removal notice'
  );
  const p4 = await runDebug([pre, unrelatedPre, ...ch.slice(10, 14), tinyCard, bigV1, ch[14]], 15, p3);
  assert.equal(p4.messages.filter((m) => String(m.content || '').includes('lore field 44')).length, 1);
  assert.equal(
    p4.messages.some((m) => String(m.content || '').includes('제거/비활성화됨')),
    false,
    'stale removal notice must be retired when the reconciled card returns on slide'
  );

  // 4) Direct removal of a reconciled leading card on T3 (without returning to tail first)
  //    MUST retire its removal notice on T4 while preserving unrelated persistent updates.
  const unrelatedPreUpdated = { role: 'system', content: 'Unrelated faction status: Allied!' };
  const directCard = {
    ...bigV1,
    memo: 'lorebook',
    content: bigV1.content.replace('Day 1', 'Northern gate access rules'),
  };
  for (const debugLogging of [false, true]) {
    const runDefault = (raw, n, prev, action = 'relocate_to_tail') => {
      const ids = new Set(ch.slice(0, n).map((m) => m.memo));
      return processRequestTurn({
        scopeKey: `v0720-f2-direct-rem-${debugLogging}`,
        currRawMessages: raw,
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          disabledChatIds: new Set(),
          storeMessageCount: n,
          chatIdToIndex: new Map(ch.slice(0, n).map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(ch.slice(0, n).map((m) => [m.memo, hashText(m.content)])),
        },
        settings: {
          ...DEFAULT_SETTINGS,
          debugLogging,
        },
        apiKey: 'sk-test',
        evaluateJevFn: makeMockJev({ action }),
        nowMs: n * 1000,
      });
    };
    const d1 = await runDefault([pre, unrelatedPre, ...ch.slice(0, 6), directCard, ch[6]], 7, null);
    const d2 = await runDefault([pre, unrelatedPre, directCard, ch[8]], 9, d1);
    for (const persistent of [unrelatedPre, unrelatedPreUpdated]) {
      const d3 = await runDefault([pre, persistent, ch[8], ch[9], ch[10]], 11, d2);
      assert.ok(
        d3.messages.some((m) => m.name === DELTA_MSG_NAME && String(m.content || '').includes('제거/비활성화됨')),
        `precondition: direct removal on T3 should emit removal notice (debugLogging=${debugLogging})`
      );
      const d4 = await runDefault([pre, persistent, ch[10], ch[11], directCard, ch[12]], 13, d3);
      assert.equal(
        d4.messages.some((m) => String(m.content || '').includes('제거/비활성화됨')),
        false,
        `direct removal notice must retire on T4 slide (debugLogging=${debugLogging})`
      );
      assert.equal(
        d4.messages.filter((m) => String(m.content || '').includes('lore field 44')).length,
        1,
        `exactly one live card must remain on T4 (debugLogging=${debugLogging})`
      );
      assert.equal(
        d4.messages.some((m) => String(m.content || '').includes('Allied!')),
        persistent === unrelatedPreUpdated,
        `unrelated persistent update must be preserved (debugLogging=${debugLogging})`
      );
    }
  }
});

test('v0.7.20-F3: baseline_turn_rerolled reuses verified single-turn tailPlan and rejects stale/changed plans', async () => {
  const sys = { role: 'system', content: 'Base system rules '.repeat(60) };
  const active = { role: 'user', memo: 'rr-u1', removable: true, content: 'Tell me a story' };
  const memCard = (tag) => ({
    role: 'system',
    content: `[Memory ${tag}] ` + 'Long world state memory details. '.repeat(260),
  });
  const keepNote = { role: 'user', content: 'Short style hint' };
  let layoutCalls = 0;
  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: 'freeze_base_and_diff',
        updateMode: 'diff',
        hoistRole: 'keep_role',
        actionConfidence: 0.95,
        recencyProb: 0.1,
      })),
      resolvedModel: 'mock-jev',
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0 },
      latencyMs: 5,
      callCount: 1,
    };
  };
  const cfg = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: true,
  };
  const ids = new Set(['rr-u1']);
  const meta = { storeMessageCount: 1, allChatIds: ids, disabledChatIds: new Set() };
  const run = (raw, prev, budget = 200_000) =>
    processRequestTurn({
      scopeKey: 'v0720-f3',
      currRawMessages: raw,
      prevScopeState: prev,
      chatMessageIds: ids,
      chatMeta: meta,
      settings: cfg,
      apiKey: 'sk-test',
      hostContextBudget: budget,
      evaluateJevFn: makeMockJev(),
      evaluateTailLayoutFn: mockLayout,
      nowMs: Date.now(),
    });

  // Baseline turn 0 runs tail_layout once and stamps singleTurnInputHash
  const r0Raw = [sys, active, memCard('A'), keepNote];
  const r0 = await run(r0Raw, null);
  assert.equal(layoutCalls, 1);
  assert.ok(typeof r0.nextScopeState.tailPlan?.singleTurnInputHash === 'string');

  // 1) Identical baseline reroll (active user changed, post identical) reuses tailPlan with 0 JEV calls and preserves real pending churn 2
  const realChurnKey = [...tailChurnIndices([memCard('A')]).keys()][0];
  assert.ok(realChurnKey);
  const r0WithPending = {
    ...r0.nextScopeState,
    tailChurn: { [realChurnKey]: 2 },
  };
  const r1Raw = [sys, { ...active, content: 'Tell me another story' }, memCard('A'), keepNote];
  const r1 = await run(r1Raw, r0WithPending);
  assert.equal(r1.reason, 'baseline_turn_rerolled');
  assert.equal(r1.diag.jevCallsUsed, 0);
  assert.equal(r1.diag.tailPlanReusedOnReroll, true);
  assert.equal(layoutCalls, 1);
  assert.equal(r1.nextScopeState.tailChurn?.[realChurnKey], 2, 'pending churn 2 must NOT be promoted on reroll');

  // 1b) Active user systemized (fixedPostCount null -> 0) MUST NOT reuse tailPlan
  const r1SysActive = await run([sys, { ...active, role: 'system', content: 'user: new input' }, memCard('A'), keepNote], r1.nextScopeState);
  assert.equal(r1SysActive.reason, 'baseline_turn_rerolled');
  assert.equal(r1SysActive.diag.tailPlanReusedOnReroll, undefined);
  assert.equal(layoutCalls, 2);

  // 2) Changed candidate slot (with unchanged layout fixedPostCount null -> null) -> does NOT reuse
  const r2Raw = [sys, { ...active, content: 'Try 3' }, memCard('B'), keepNote];
  const r2 = await run(r2Raw, r1.nextScopeState);
  assert.equal(r2.reason, 'baseline_turn_rerolled');
  assert.equal(r2.diag.tailPlanReusedOnReroll, undefined);
  assert.equal(layoutCalls, 3);

  // 3) Inherited plan without singleTurnInputHash -> does NOT reuse
  const inheritedPrev = structuredClone(r2.nextScopeState);
  delete inheritedPrev.tailPlan.singleTurnInputHash;
  const r3 = await run([sys, { ...active, content: 'Try 4' }, memCard('B'), keepNote], inheritedPrev);
  assert.equal(r3.diag.tailPlanReusedOnReroll, undefined);
  assert.equal(layoutCalls, 4);

  // 4) shifted_post source -> does NOT reuse
  const shiftedPrev = structuredClone(r3.nextScopeState);
  shiftedPrev.tailPlan.source = 'shifted_post';
  const r4 = await run([sys, { ...active, content: 'Try 5' }, memCard('B'), keepNote], shiftedPrev);
  assert.equal(r4.diag.tailPlanReusedOnReroll, undefined);
  assert.equal(layoutCalls, 5);
});

test('v0.7.20-D1/D2/D4: emits contextShiftReason, budgetTightenDiag, mmDiag, and depthDiag under debugLogging', async () => {
  const cfg = {
    ...DEFAULT_SETTINGS,
    debugLogging: true,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    adaptiveTailRefinement: false,
  };

  // D1: first_chat_id_changed
  const sys = { role: 'system', content: 'World rules '.repeat(50) };
  const t0Turns = [
    { role: 'user', memo: 'd1-u1', removable: true, content: 'Hello 1' },
    { role: 'assistant', memo: 'd1-a1', removable: true, content: 'Reply 1' },
    { role: 'user', memo: 'd1-u2', removable: true, content: 'Hello 2' },
  ];
  const d1Base = await processRequestTurn({
    scopeKey: 'v0720-d1',
    currRawMessages: [sys, ...t0Turns],
    prevScopeState: null,
    chatMessageIds: new Set(t0Turns.map((m) => m.memo)),
    chatMeta: { storeMessageCount: 3, allChatIds: new Set(t0Turns.map((m) => m.memo)), disabledChatIds: new Set() },
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const d1ShiftedState = structuredClone(d1Base.nextScopeState);
  d1ShiftedState.ledger.firstChatId = 'd1-other-first';
  const d1Res = evaluatePreJevEpochReset({
    prevScopeState: d1ShiftedState,
    currRawMessages: [sys, ...t0Turns],
    diffSummary: { hunks: [], changeRatio: 0 },
    rewrittenHistory: { frontTrimmedCount: 0, midDeletedCount: 0, chatCleared: false },
    chatMessageIds: new Set(t0Turns.map((m) => m.memo)),
    chatMeta: { storeMessageCount: 3, allChatIds: new Set(t0Turns.map((m) => m.memo)), disabledChatIds: new Set() },
    settings: cfg,
  });
  assert.equal(d1Res.reason, 'context_window_shifted');
  assert.equal(d1Res.contextShiftReason, 'first_chat_id_changed');

  // D2: budgetTightenDiag 'applied' and 'no_eligible'
  const fillerTop = Array.from({ length: 130 }, (_, i) => `Archive entry ${i}: quiet market day.`).join('\n');
  const fillerBot = Array.from({ length: 130 }, (_, i) => `Archive note ${i}: harbor taxes unchanged.`).join('\n');
  const paraCtx = `${'Paragraph context line A. '.repeat(23)}\n${'Paragraph context line B. '.repeat(23)}`;
  const bigMem = (loc) =>
    `<memory>\n${fillerTop}\n\n${paraCtx}\nCurrent location: ${loc}. ${'Detail record note. '.repeat(72)}\n\n${fillerBot}\n</memory>`;
  const bigSys = { role: 'system', content: 'World rules '.repeat(1200) };
  const directL2 = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: 'L2_section',
      boundaryConfidence: 0.95,
      sourceCategory: 'memory_summary',
      sourceConfidence: 0.95,
      contradictionProb: 0.05,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1,
    })),
    resolvedModel: 'mock-jev',
    usage: { inputTokens: 100, outputTokens: 20, costUsd: 0 },
    latencyMs: 5,
    callCount: 1,
  });
  const d2Cfg = { ...cfg, maxDeltaTokens: 1200 };
  const d2t0 = await processRequestTurn({
    scopeKey: 'v0720-d2',
    currRawMessages: [bigSys, { role: 'system', content: bigMem('Harbor') }, t0Turns[0]],
    prevScopeState: null,
    chatMessageIds: new Set(['d1-u1']),
    chatMeta: { storeMessageCount: 1, allChatIds: new Set(['d1-u1']), disabledChatIds: new Set() },
    settings: d2Cfg,
    apiKey: 'sk-test',
    evaluateJevFn: directL2,
    nowMs: 1000,
  });
  const d2t1 = await processRequestTurn({
    scopeKey: 'v0720-d2',
    currRawMessages: [bigSys, { role: 'system', content: bigMem('Castle') }, ...t0Turns],
    prevScopeState: d2t0.nextScopeState,
    chatMessageIds: new Set(t0Turns.map((m) => m.memo)),
    chatMeta: { storeMessageCount: 3, allChatIds: new Set(t0Turns.map((m) => m.memo)), disabledChatIds: new Set() },
    settings: d2Cfg,
    apiKey: 'sk-test',
    evaluateJevFn: directL2,
    nowMs: 2000,
  });
  assert.equal(d2t1.diag?.budgetTightenDiag?.stop, 'applied');
  assert.ok(d2t1.diag?.budgetTightenDiag?.savedTok > 0);
  assert.ok(d2t1.diag?.budgetTightenDiag?.eligible >= 1);

  const d2NoElig = await processRequestTurn({
    scopeKey: 'v0720-d2-noelig',
    currRawMessages: [sys, { role: 'system', content: 'Tiny note alpha' }, t0Turns[0]],
    prevScopeState: null,
    chatMessageIds: new Set(['d1-u1']),
    chatMeta: { storeMessageCount: 1, allChatIds: new Set(['d1-u1']), disabledChatIds: new Set() },
    settings: { ...cfg, maxDeltaTokens: 5 },
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev({ action: 'relocate_to_tail', sourceCategory: 'other' }),
    nowMs: 1000,
  });
  const d2NoElig2 = await processRequestTurn({
    scopeKey: 'v0720-d2-noelig',
    currRawMessages: [sys, { role: 'system', content: 'Tiny note beta updated' }, ...t0Turns],
    prevScopeState: d2NoElig.nextScopeState,
    chatMessageIds: new Set(t0Turns.map((m) => m.memo)),
    chatMeta: { storeMessageCount: 3, allChatIds: new Set(t0Turns.map((m) => m.memo)), disabledChatIds: new Set() },
    settings: { ...cfg, maxDeltaTokens: 5 },
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev({ action: 'relocate_to_tail', sourceCategory: 'other' }),
    nowMs: 2000,
  });
  assert.equal(d2NoElig2.diag?.budgetTightenDiag?.stop, 'no_eligible');

  // D4: mmDiag on multimodal_changed (prechat added)
  const mmBase = await processRequestTurn({
    scopeKey: 'v0720-mm',
    currRawMessages: [sys, t0Turns[0]],
    prevScopeState: null,
    chatMessageIds: new Set(['d1-u1']),
    chatMeta: { storeMessageCount: 1, allChatIds: new Set(['d1-u1']), disabledChatIds: new Set() },
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const mmRes = await processRequestTurn({
    scopeKey: 'v0720-mm',
    currRawMessages: [
      { role: 'system', content: [{ type: 'text', text: 'Rules' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] },
      ...t0Turns,
    ],
    prevScopeState: mmBase.nextScopeState,
    chatMessageIds: new Set(t0Turns.map((m) => m.memo)),
    chatMeta: { storeMessageCount: 3, allChatIds: new Set(t0Turns.map((m) => m.memo)), disabledChatIds: new Set() },
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(mmRes.reason, 'multimodal_changed');
  assert.deepEqual(mmRes.diag.mmDiag, { zone: 'prechat', kind: 'added' });

  // D4: depthDiag on genuine systemized Depth-1 transition (unconditional assertion)
  const depthSys = (c, extra = {}) => ({ role: 'system', content: c, ...extra });
  const depthPre = depthSys('Lorebook rules '.repeat(600));
  const depthNewChat = depthSys('[Start a new chat]');
  const depthCard = { role: 'assistant', content: '[Memory Context]\nCurrent scene: harbor pier at dusk.' };
  const depthTailMem = depthSys('[Memory Summary]\nCurrent state: resting.');
  const depthBase = await processRequestTurn({
    scopeKey: 'v0720-depth',
    currRawMessages: [
      depthPre,
      depthNewChat,
      depthSys('진솔: 첫 번째 입력', { removable: true }),
      depthSys('하은: 첫 번째 응답', { removable: true }),
      depthSys('진솔: 두 번째 입력', { removable: true }),
      depthSys('하은: 두 번째 응답', { removable: true }),
      depthCard,
      depthSys('진솔: 세 번째 입력', { removable: true }),
      depthTailMem,
    ],
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const depthRes = await processRequestTurn({
    scopeKey: 'v0720-depth',
    currRawMessages: [
      depthPre,
      depthNewChat,
      depthSys('진솔: 첫 번째 입력', { removable: true }),
      depthSys('하은: 첫 번째 응답', { removable: true }),
      depthSys('진솔: 두 번째 입력', { removable: true }),
      depthSys('하은: 두 번째 응답', { removable: true }),
      depthSys('진솔: 세 번째 입력', { removable: true }),
      depthSys('하은: 세 번째 응답', { removable: true }),
      depthSys('진솔: 네 번째 입력', { removable: true }),
      depthTailMem,
    ],
    prevScopeState: depthBase.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(depthRes.reason, 'depth_layout_changed');
  assert.deepEqual(depthRes.diag.depthDiag, {
    prevFixedPost: 3,
    currFixedPost: 0,
    prevDetectedPost: 3,
  });

  // D4: memo-only 5-message history deletions classify subreason accurately
  const memoHist = [
    { role: 'user', memo: 'm-u1', content: 'memo user 1' },
    { role: 'assistant', memo: 'm-a1', content: 'memo assistant 1' },
    { role: 'user', memo: 'm-u2', content: 'memo user 2' },
    { role: 'assistant', memo: 'm-a2', content: 'memo assistant 2' },
    { role: 'user', memo: 'm-u3', content: 'memo user 3' },
  ];
  const makeMemoMeta = (list) => {
    const all = new Set(list.map((m) => m.memo));
    return {
      allChatIds: all,
      storeMessageCount: all.size,
      disabledChatIds: new Set(),
      chatIdToIndex: new Map(list.map((m, i) => [m.memo, i])),
      chatIdToHash: new Map(list.map((m) => [m.memo, hashText(m.content)])),
    };
  };
  const memoBase = await processRequestTurn({
    scopeKey: 'v0720-memo-del',
    currRawMessages: [sys, ...memoHist],
    prevScopeState: null,
    chatMessageIds: new Set(memoHist.map((m) => m.memo)),
    chatMeta: makeMemoMeta(memoHist),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 1000,
  });
  const memoDelPair = memoHist.slice(0, 3);
  const memoDelPairRes = await processRequestTurn({
    scopeKey: 'v0720-memo-del',
    currRawMessages: [sys, ...memoDelPair],
    prevScopeState: memoBase.nextScopeState,
    chatMessageIds: new Set(memoDelPair.map((m) => m.memo)),
    chatMeta: makeMemoMeta(memoDelPair),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(memoDelPairRes.reason, 'past_chat_deleted');
  assert.equal(memoDelPairRes.diag.deleteDiag.source, 'replaced_active_user');
  assert.equal(memoDelPairRes.diag.deleteDiag.subreason, 'historical_deletion');
  assert.equal(memoDelPairRes.diag.deleteDiag.storeDelta, -2);

  const memoCleared = [{ role: 'user', memo: 'm-new-1', content: 'fresh start' }];
  const memoClearedRes = await processRequestTurn({
    scopeKey: 'v0720-memo-del',
    currRawMessages: [sys, ...memoCleared],
    prevScopeState: memoBase.nextScopeState,
    chatMessageIds: new Set(memoCleared.map((m) => m.memo)),
    chatMeta: makeMemoMeta(memoCleared),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(memoClearedRes.reason, 'past_chat_deleted');
  assert.equal(memoClearedRes.diag.deleteDiag.source, 'replaced_active_user');
  assert.equal(memoClearedRes.diag.deleteDiag.subreason, 'chat_cleared');
  assert.equal(memoClearedRes.diag.deleteDiag.storeDelta, -4);

  const memoReplacedLast = [...memoHist.slice(0, 4), { role: 'user', memo: 'm-u3-new', content: 'replaced last' }];
  const memoReplacedRes = await processRequestTurn({
    scopeKey: 'v0720-memo-del',
    currRawMessages: [sys, ...memoReplacedLast],
    prevScopeState: memoBase.nextScopeState,
    chatMessageIds: new Set(memoReplacedLast.map((m) => m.memo)),
    chatMeta: makeMemoMeta(memoReplacedLast),
    settings: cfg,
    apiKey: 'sk-test',
    evaluateJevFn: makeMockJev(),
    nowMs: 2000,
  });
  assert.equal(memoReplacedRes.reason, 'past_chat_deleted');
  assert.equal(memoReplacedRes.diag.deleteDiag.source, 'replaced_active_user');
  assert.equal(memoReplacedRes.diag.deleteDiag.subreason, 'final_user_replaced');
  assert.equal(memoReplacedRes.diag.deleteDiag.storeDelta, 0);
});

test('v0.7.23-B2: 250-token memory tightening floor, candidate-first diagnostics, and unattributed L2_section guard', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) };
  const makeMeta = (chat) => {
    const ids = new Set(chat.map((m) => m.memo));
    return { ids, meta: { storeMessageCount: chat.length, allChatIds: ids, disabledChatIds: new Set() } };
  };
  const cfg = (maxDeltaTokens) => ({
    ...DEFAULT_SETTINGS,
    dynamicLorebookIsolation: false,
    tailOptimizationEnabled: false,
    adaptiveTailRefinement: false,
    debugLogging: true,
    maxDeltaTokens,
  });
  const makeJev = (pickLevel) => async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h, i) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: typeof pickLevel === 'function' ? pickLevel(h, i) : pickLevel,
      boundaryConfidence: 0.95,
      sourceCategory: 'memory_summary',
      sourceConfidence: 0.95,
      contradictionProb: 0.05,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1,
    })),
  });
  const runPair = async ({ scopeKey, mem0, mem1, maxDeltaTokens, pickLevel = 'L2_section' }) => {
    const chat0 = [{ role: 'user', memo: 'u1', content: 'start' }];
    const m0 = makeMeta(chat0);
    const r0 = await processRequestTurn({
      scopeKey,
      currRawMessages: [sysBase, { role: 'system', content: mem0 }, ...chat0],
      prevScopeState: null,
      chatMessageIds: m0.ids,
      chatMeta: m0.meta,
      settings: cfg(maxDeltaTokens),
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeJev(pickLevel),
      nowMs: 1000,
    });
    const chat1 = [
      ...chat0,
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ];
    const m1 = makeMeta(chat1);
    return processRequestTurn({
      scopeKey,
      currRawMessages: [sysBase, { role: 'system', content: mem1 }, ...chat1],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: m1.ids,
      chatMeta: m1.meta,
      settings: cfg(maxDeltaTokens),
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeJev(pickLevel),
      nowMs: 2000,
    });
  };

  // (a) Multiple 300-600 token memory_summary L2_section blocks tighten together to prevent rebase
  const medFill = Array.from({ length: 30 }, (_, i) => `Archive record ${i}: harbor quiet.`).join('\n');
  const medDual = (loc, weather) =>
    `<memory>\nCharacter: Elara\n${medFill}\n\nCurrent location: ${loc}.\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n${medFill}\n\nCurrent weather: ${weather}.\n</memory>`;
  const aProbe = await runPair({
    scopeKey: 'v0723-b2-med-probe',
    mem0: medDual('Alpha', 'clear'),
    mem1: medDual('Beta', 'rainy'),
    maxDeltaTokens: 10000,
  });
  assert.ok(aProbe.diag.maxBlockTok >= 250 && aProbe.diag.maxBlockTok < 1000);
  const aTight = await runPair({
    scopeKey: 'v0723-b2-med-tight',
    mem0: medDual('Alpha', 'clear'),
    mem1: medDual('Beta', 'rainy'),
    maxDeltaTokens: 200,
  });
  assert.equal(aTight.outcome, 'relocated');
  assert.equal(aTight.diag.budgetTightenDiag?.stop, 'applied');
  assert.equal(aTight.diag.budgetTightenedCount, 2);
  assert.ok(aTight.diag.budgetTightenDiag?.savedTok > 0);
  const aText = aTight.nextScopeState.ledger.turns[0].text;
  assert.ok(aText.includes('Beta') && aText.includes('rainy'));

  // (b) Candidate-first diagnostics: ~220-tok L2_section with smaller cand -> belowMinTok=1,
  //     and L0_line-only <250-tok block -> noSmallerCand=1 (NOT belowMinTok)
  const tinyFill = Array.from({ length: 12 }, (_, i) => `Note ${i}: calm port.`).join('\n');
  const bMem = (loc, weather) =>
    `<memory>\nCharacter: Elara\n${tinyFill}\n\nCurrent location: ${loc}.\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n${tinyFill}\n\nCurrent weather: ${weather}.\n</memory>`;
  const bRes = await runPair({
    scopeKey: 'v0723-b2-diag',
    mem0: bMem('OldPort', 'foggy'),
    mem1: bMem('NewPort', 'sunny'),
    maxDeltaTokens: 50,
    pickLevel: (_h, i) => (i === 0 ? 'L2_section' : 'L0_line'),
  });
  assert.equal(bRes.outcome, 'auto_rebase');
  assert.equal(bRes.reason, 'delta_tokens_limit_projected');
  const bt = bRes.diag.budgetTightenDiag;
  assert.equal(bt?.stop, 'no_eligible');
  assert.equal(bt?.memoryEntries, 2);
  assert.equal(bt?.belowMinTok, 1);
  assert.equal(bt?.noSmallerCand, 1);
  assert.equal(bt?.eligible, 0);
  assert.equal(bt?.memoryEntries, bt.belowMinTok + bt.noSmallerCand + bt.eligible);

  // (c) Unattributed multi-section L2_section narrative change MUST be rejected with multi_section_missing_attr
  const narrFill = Array.from({ length: 42 }, (_, i) => `Log ${i}: quiet evening in the district.`).join('\n');
  const makeUnattrNarr = (sentence) =>
    `<memory>\n**Status**\n${narrFill}\n\nShe stayed inside the inn.\n</memory>\n\n` +
    `<memory>\n**Status**\n${narrFill}\n\n${sentence}\n</memory>`;
  const cUnsafe = await runPair({
    scopeKey: 'v0723-b2-narr-unsafe',
    mem0: makeUnattrNarr('She was last seen at Harbor.'),
    mem1: makeUnattrNarr('She was last seen at Northgate.'),
    maxDeltaTokens: 200,
  });
  assert.equal(cUnsafe.outcome, 'auto_rebase');
  assert.equal(cUnsafe.reason, 'delta_tokens_limit_projected');
  assert.equal(cUnsafe.diag.budgetTightenDiag?.stop, 'unsafe');
  assert.equal(cUnsafe.diag.budgetTightenDiag?.safetyReason, 'multi_section_missing_attr');

  // With unique character attribution headers, tightening succeeds safely with header preserved
  const makeAttrNarr = (sentence) =>
    `<memory>\nCharacter: Elara\n**Status**\n${narrFill}\n\nShe stayed inside the inn.\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n**Status**\n${narrFill}\n\n${sentence}\n</memory>`;
  const cSafe = await runPair({
    scopeKey: 'v0723-b2-narr-safe',
    mem0: makeAttrNarr('She was last seen at Harbor.'),
    mem1: makeAttrNarr('She was last seen at Northgate.'),
    maxDeltaTokens: 200,
  });
  assert.equal(cSafe.outcome, 'relocated');
  assert.equal(cSafe.diag.budgetTightenDiag?.stop, 'applied');
  const cText = cSafe.nextScopeState.ledger.turns[0].text;
  assert.ok(cText.includes('Character: Tobias') && cText.includes('Northgate'));

  // R1 MAJOR-1: incidental timestamp colon and unchanged contextual field in narrative MUST still be rejected without attribution
  for (const [label, prefix, suffix] of [
    ['timestamp', '', ' at 18:30'],
    ['contextual_field', 'Weather: Rainy\n', ''],
  ]) {
    const makeVariant = (loc, withHeaders) =>
      `<memory>\n${withHeaders ? 'Character: Elara\n' : ''}**Status**\nElara is a spy.\n${narrFill}\n\nShe stayed inside the inn.\n</memory>\n\n` +
      `<memory>\n${withHeaders ? 'Character: Mira\n' : ''}**Status**\nMira is a courier.\n${narrFill}\n\n${prefix}She was last seen at ${loc}${suffix}.\n</memory>`;
    const unsafeVar = await runPair({
      scopeKey: `v0723-b2-r1-${label}-unsafe`,
      mem0: makeVariant('Harbor', false),
      mem1: makeVariant('Northgate', false),
      maxDeltaTokens: 500,
    });
    assert.equal(unsafeVar.outcome, 'auto_rebase', `${label}: unattributed narrative must rebase`);
    assert.equal(unsafeVar.reason, 'delta_tokens_limit_projected', `${label}: expected delta_tokens_limit_projected`);
    assert.equal(unsafeVar.diag.budgetTightenDiag?.stop, 'unsafe', `${label}: must fail safety check`);
    assert.equal(unsafeVar.diag.budgetTightenDiag?.safetyReason, 'multi_section_missing_attr', `${label}: must report multi_section_missing_attr`);
  }

  // With unique character attribution headers, narrative containing both contextual field and timestamp still tightens safely
  const makeBothAttr = (loc) =>
    `<memory>\nCharacter: Elara\n**Status**\nElara is a spy.\n${narrFill}\n\nShe stayed inside the inn.\n</memory>\n\n` +
    `<memory>\nCharacter: Mira\n**Status**\nMira is a courier.\n${narrFill}\n\nWeather: Rainy\nShe was last seen at ${loc} at 18:30.\n</memory>`;
  const safeBoth = await runPair({
    scopeKey: 'v0723-b2-r1-both-safe',
    mem0: makeBothAttr('Harbor'),
    mem1: makeBothAttr('Northgate'),
    maxDeltaTokens: 500,
  });
  assert.equal(safeBoth.outcome, 'relocated');
  assert.equal(safeBoth.diag.budgetTightenDiag?.stop, 'applied');
  const safeBothText = safeBoth.nextScopeState.ledger.turns[0].text;
  assert.ok(safeBothText.includes('Character: Mira') && safeBothText.includes('Northgate at 18:30'));
});

test('v0.7.24-P1: bounded one-shot delta grace (C07/C09), strict deltaGracePending reset, reroll overhead restore, and negative guards', async () => {
  const makeStatic = (tok) => 'Static lorebook reference sentence for ratio stability. '.repeat(Math.ceil((tok * 4) / 50)).slice(0, Math.round(tok * 3.8));
  const makeMemMsg = (label, bodyTok) => ({
    role: 'system',
    content: `<memory>\n${label}: ${bodyTok > 0 ? 'Delta status line. '.repeat(Math.ceil((bodyTok * 4) / 18)).slice(0, Math.round(bodyTok * 3.8)) : 'init'}\n</memory>`,
  });
  const makeChat = (n, padLen = 40) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i} `.padEnd(padLen, 'd'),
    }));
  const makeMeta = (chat) => {
    const ids = new Set(chat.map((m) => m.memo));
    return {
      ids,
      meta: {
        storeMessageCount: chat.length,
        allChatIds: ids,
        disabledChatIds: new Set(),
        chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
      },
    };
  };
  const runDelta = async ({
    scopeKey,
    prev = null,
    chat,
    staticTok,
    mems,
    budget,
    maxDeltaTokens,
    debugLogging = true,
    jevFn = null,
    nowMs = 1000,
    extraSettings = {},
    prevMutate = null,
  }) => {
    const mm = makeMeta(chat);
    const pState = prevMutate && prev ? prevMutate(prev) : prev;
    return processRequestTurn({
      scopeKey,
      prevScopeState: pState,
      currRawMessages: [{ role: 'system', content: makeStatic(staticTok) }, ...mems, ...chat],
      chatMessageIds: mm.ids,
      chatMeta: mm.meta,
      hostContextBudget: budget,
      settings: {
        ...DEFAULT_SETTINGS,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        dynamicLorebookIsolation: false,
        maxDeltaTokens,
        debugLogging,
        ...extraSettings,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jevFn || makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'memory_summary' }),
      nowMs,
    });
  };
  // Helper: tune exact delta size using a probe turn against a generous ceiling
  const calibrateCharLen = async ({ baseTok, targetTotalTok, prev, staticTok, memA, memBLabel, chat, budget, maxDeltaTokens, seedChars }) => {
    let chars = seedChars;
    for (let step = 0; step < 6; step += 1) {
      const memB = { role: 'system', content: `<memory>\n${memBLabel}: ${'Delta status line. '.repeat(Math.ceil(chars / 18)).slice(0, chars)}\n</memory>` };
      const probe = await runDelta({
        scopeKey: `calib-${step}`,
        prev,
        chat,
        staticTok,
        mems: [memA, memB],
        budget,
        maxDeltaTokens: 60000,
        nowMs: 5000 + step,
      });
      const got = probe.diag.projectedDeltaTok;
      if (got === targetTotalTok) return chars;
      const diffTok = targetTotalTok - got;
      chars = Math.max(20, Math.round(chars + diffTok * 3.8));
    }
    return chars;
  };
  void baseTokOrUnused();
  function baseTokOrUnused() {}

  // (1) C07-style 200K saturated active-cutoff grace (+12 tok over 28,000 when assembled > 200K):
  //     must grant grace once, set deltaGracePending=true, and force pre-Jev delta_tokens_limit on BOTH
  //     unchanged fast_path and changed-prefix next turns even when effective ceiling returns to 33,600.
  const c07Jev = makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'memory_summary' });
  const c07Chat0 = makeChat(16, 4200);
  const c07Chat1 = [
    ...c07Chat0,
    { role: 'assistant', memo: 'm16', removable: true, content: 'a '.padEnd(4200, 'd') },
    { role: 'user', memo: 'm17', removable: true, content: 'u '.padEnd(4200, 'd') },
  ];
  const c07Chat2 = [
    ...c07Chat1.slice(8),
    { role: 'assistant', memo: 'm18', removable: true, content: 'a '.padEnd(4200, 'd') },
    { role: 'user', memo: 'm19', removable: true, content: 'u '.padEnd(4200, 'd') },
  ];
  const c07Chat3 = [
    ...c07Chat2.slice(2),
    { role: 'assistant', memo: 'm20', removable: true, content: 'a '.padEnd(4200, 'd') },
    { role: 'user', memo: 'm21', removable: true, content: 'u '.padEnd(4200, 'd') },
  ];
  const c07T0 = await runDelta({
    scopeKey: 'v0724-c07',
    chat: c07Chat0,
    staticTok: 173000,
    mems: [makeMemMsg('Loc', 0), makeMemMsg('Arc', 0)],
    budget: 200000,
    maxDeltaTokens: 28000,
    jevFn: c07Jev,
    nowMs: 1000,
  });
  const c07MemA1 = makeMemMsg('Loc', 10050);
  const c07T1 = await runDelta({
    scopeKey: 'v0724-c07',
    prev: c07T0.nextScopeState,
    chat: c07Chat1,
    staticTok: 173000,
    mems: [c07MemA1, makeMemMsg('Arc', 0)],
    budget: 200000,
    maxDeltaTokens: 28000,
    jevFn: c07Jev,
    nowMs: 2000,
  });
  assert.equal(c07T1.outcome, 'relocated');
  assert.ok(c07T1.nextScopeState.historyCutoff, 'C07 fixture must have active historyCutoff');
  const c07PrevD = c07T1.nextScopeState.ledger.totalDeltaTokens;
  const c07Chars = await calibrateCharLen({
    targetTotalTok: 28012,
    prev: c07T1.nextScopeState,
    staticTok: 173000,
    memA: c07MemA1,
    memBLabel: 'Arc',
    chat: c07Chat2,
    budget: 200000,
    maxDeltaTokens: 28000,
    seedChars: Math.round((28012 - c07PrevD) * 3.8),
  });
  const c07MemB2 = {
    role: 'system',
    content: `<memory>\nArc: ${'Delta status line. '.repeat(Math.ceil(c07Chars / 18)).slice(0, c07Chars)}\n</memory>`,
  };
  const c07T2 = await runDelta({
    scopeKey: 'v0724-c07',
    prev: c07T1.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 200000,
    maxDeltaTokens: 28000,
    jevFn: c07Jev,
    nowMs: 3000,
  });
  assert.equal(c07T2.outcome, 'relocated', `expected grace relocate at ~28012, got ${c07T2.outcome}/${c07T2.reason} proj=${c07T2.diag?.projectedDeltaTok} eff=${c07T2.diag?.effectiveMaxDeltaTokens}`);
  assert.ok(c07T2.diag.deltaGraceUsedTok > 0 && c07T2.diag.deltaGraceUsedTok <= 500);
  assert.equal(c07T2.nextScopeState.ledger.deltaGracePending, true);
  assert.ok(historyTokens(c07T2.messages) > 200000 && historyTokens(c07T2.messages) <= 216000);

  // Exact identical retry hits fast_path_replay and preserves deltaGracePending
  const c07Replay = await runDelta({
    scopeKey: 'v0724-c07',
    prev: c07T2.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 200000,
    maxDeltaTokens: 28000,
    jevFn: c07Jev,
    nowMs: 3500,
  });
  assert.equal(c07Replay.outcome, 'fast_path_replay');
  assert.equal(c07Replay.nextScopeState.ledger.deltaGracePending, true);

  // Next turn (unchanged prefix / fast_path) with high budget (effective ceiling 33,600 > 28,012) MUST reset pre-Jev
  const callsBeforeFast = c07Jev.getCallCount();
  const c07NextFast = await runDelta({
    scopeKey: 'v0724-c07',
    prev: c07T2.nextScopeState,
    chat: c07Chat3,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 300000,
    maxDeltaTokens: 28000,
    jevFn: c07Jev,
    nowMs: 4000,
  });
  assert.equal(c07NextFast.outcome, 'auto_rebase');
  assert.equal(c07NextFast.reason, 'delta_tokens_limit');
  assert.equal(c07NextFast.diag.deltaGraceReset, true);
  assert.equal(c07Jev.getCallCount(), callsBeforeFast);

  // Next turn (changed prefix) with high budget (effective ceiling 33,600 > 28,012) MUST also reset pre-Jev
  const callsBeforeDiff = c07Jev.getCallCount();
  const c07NextDiff = await runDelta({
    scopeKey: 'v0724-c07',
    prev: c07T2.nextScopeState,
    chat: c07Chat3,
    staticTok: 173000,
    mems: [c07MemA1, { role: 'system', content: `${c07MemB2.content}\n<extra>Note</extra>` }],
    budget: 300000,
    maxDeltaTokens: 28000,
    jevFn: c07Jev,
    nowMs: 4000,
  });
  assert.equal(c07NextDiff.outcome, 'auto_rebase');
  assert.equal(c07NextDiff.reason, 'delta_tokens_limit');
  assert.equal(c07NextDiff.diag.deltaGraceReset, true);
  assert.equal(c07Jev.getCallCount(), callsBeforeDiff);

  // Debug disabled: deltaGracePending STILL enforces reset, debug keys omitted
  const c07T2Quiet = await runDelta({
    scopeKey: 'v0724-c07-quiet',
    prev: c07T1.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 200000,
    maxDeltaTokens: 28000,
    debugLogging: false,
    nowMs: 3000,
  });
  assert.equal(c07T2Quiet.outcome, 'relocated');
  assert.equal(c07T2Quiet.diag?.deltaGraceUsedTok, undefined);
  assert.equal(c07T2Quiet.diag?.budgetTightenDiag, undefined);
  assert.equal(c07T2Quiet.nextScopeState.ledger.deltaGracePending, true);
  const c07NextQuiet = await runDelta({
    scopeKey: 'v0724-c07-quiet',
    prev: c07T2Quiet.nextScopeState,
    chat: c07Chat3,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 300000,
    maxDeltaTokens: 28000,
    debugLogging: false,
    nowMs: 4000,
  });
  assert.equal(c07NextQuiet.outcome, 'auto_rebase');
  assert.equal(c07NextQuiet.reason, 'delta_tokens_limit');
  assert.equal(c07NextQuiet.diag?.deltaGraceReset, undefined);

  // Saturated cutoff negative guards: inactive cutoff OR <180K budget OR >500 excess -> MUST rebase
  const c07NoCutoff = await runDelta({
    scopeKey: 'v0724-c07-nocut',
    prev: c07T1.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 200000,
    maxDeltaTokens: 28000,
    prevMutate: (p) => ({ ...p, historyCutoff: null }),
    nowMs: 3000,
  });
  assert.equal(c07NoCutoff.outcome, 'auto_rebase');
  assert.equal(c07NoCutoff.reason, 'delta_tokens_limit_projected');
  const c07Sub180 = await runDelta({
    scopeKey: 'v0724-c07-sub180',
    prev: c07T1.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: 170000,
    maxDeltaTokens: 28000,
    nowMs: 3000,
  });
  assert.equal(c07Sub180.outcome, 'auto_rebase');
  assert.equal(c07Sub180.reason, 'delta_tokens_limit_projected');
  const c07Over500Chars = await calibrateCharLen({
    targetTotalTok: 28501,
    prev: c07T1.nextScopeState,
    staticTok: 173000,
    memA: c07MemA1,
    memBLabel: 'Arc',
    chat: c07Chat2,
    budget: 200000,
    maxDeltaTokens: 28000,
    seedChars: c07Chars + 1900,
  });
  const c07Over500 = await runDelta({
    scopeKey: 'v0724-c07-over500',
    prev: c07T1.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, { role: 'system', content: `<memory>\nArc: ${'Delta status line. '.repeat(Math.ceil(c07Over500Chars / 18)).slice(0, c07Over500Chars)}\n</memory>` }],
    budget: 200000,
    maxDeltaTokens: 28000,
    nowMs: 3000,
  });
  assert.equal(c07Over500.outcome, 'auto_rebase');
  assert.equal(c07Over500.reason, 'delta_tokens_limit_projected');
  const c07T2Assembled = historyTokens(c07T2.messages);
  const c07Over108Budget = Math.floor(c07T2Assembled / 1.08) - 200;
  assert.ok(c07Over108Budget >= 180000, `expected over108 budget >= 180000, got ${c07Over108Budget}`);
  const c07Over108 = await runDelta({
    scopeKey: 'v0724-c07-over108',
    prev: c07T1.nextScopeState,
    chat: c07Chat2,
    staticTok: 173000,
    mems: [c07MemA1, c07MemB2],
    budget: c07Over108Budget,
    maxDeltaTokens: 28000,
    nowMs: 3000,
  });
  assert.equal(c07Over108.outcome, 'auto_rebase');
  assert.equal(c07Over108.reason, 'delta_tokens_limit_projected');

  // (2) C09 ordinary grace boundary (230K budget, maxDeltaTokens=16000, effective=19200, cap=768):
  //     exact 19,968 (+768) accepted, 19,969 (+769) rejected
  const c09T0 = await runDelta({
    scopeKey: 'v0724-c09',
    chat: makeChat(2, 40),
    staticTok: 86000,
    mems: [makeMemMsg('Status', 0)],
    budget: 230000,
    maxDeltaTokens: 16000,
    nowMs: 1000,
  });
  const mkC09Mem = (chars) => ({
    role: 'system',
    content: `<memory>\nStatus: ${'Delta status line. '.repeat(Math.ceil(chars / 18)).slice(0, chars)}\n</memory>`,
  });
  const c09Seed = async (target) => {
    let chars = Math.round(target * 3.8);
    for (let s = 0; s < 6; s += 1) {
      const p = await runDelta({
        scopeKey: `c09-cal-${target}-${s}`,
        prev: c09T0.nextScopeState,
        chat: makeChat(4, 40),
        staticTok: 86000,
        mems: [mkC09Mem(chars)],
        budget: 230000,
        maxDeltaTokens: 60000,
        nowMs: 2000 + s,
      });
      const got = p.diag.projectedDeltaTok;
      if (got === target) return chars;
      chars = Math.max(20, chars + Math.round((target - got) * 4));
    }
    return chars;
  };
  for (const [target, expectGrace] of [
    [19631, true],
    [19709, true],
    [19777, true],
    [19968, true],
    [19969, false],
  ]) {
    const ch = await c09Seed(target);
    const res = await runDelta({
      scopeKey: `v0724-c09-${target}`,
      prev: c09T0.nextScopeState,
      chat: makeChat(4, 40),
      staticTok: 86000,
      mems: [mkC09Mem(ch)],
      budget: 230000,
      maxDeltaTokens: 16000,
      nowMs: 2000,
    });
    if (expectGrace) {
      assert.equal(res.outcome, 'relocated', `C09 target ${target} must relocate with grace`);
      assert.equal(res.diag.effectiveMaxDeltaTokens, 19200);
      assert.equal(res.diag.deltaGraceUsedTok, res.diag.projectedDeltaTok - 19200);
      assert.equal(res.nextScopeState.ledger.deltaGracePending, true);
    } else {
      assert.equal(res.outcome, 'auto_rebase', `C09 target ${target} must rebase`);
      assert.equal(res.reason, 'delta_tokens_limit_projected');
    }
  }

  // (3) MAJOR-3: edited reroll after grace restores beforeLastTurn.historyTokenDelta (no ghost-overhead rebase)
  const rrChat0 = makeChat(2, 40);
  const rrT0 = await runDelta({
    scopeKey: 'v0724-reroll',
    chat: rrChat0,
    staticTok: 82000,
    mems: [makeMemMsg('Status', 0)],
    budget: 128000,
    maxDeltaTokens: 16000,
    nowMs: 1000,
  });
  let rrChars = Math.round(19777 * 3.8);
  for (let s = 0; s < 6; s += 1) {
    const p = await runDelta({
      scopeKey: `v0724-rr-cal-${s}`,
      prev: rrT0.nextScopeState,
      chat: makeChat(4, 40),
      staticTok: 82000,
      mems: [mkC09Mem(rrChars)],
      budget: 128000,
      maxDeltaTokens: 60000,
      nowMs: 2000 + s,
    });
    if (p.diag.projectedDeltaTok === 19777) break;
    rrChars = Math.max(20, rrChars + Math.round((19777 - p.diag.projectedDeltaTok) * 4));
  }
  const rrFirst = await runDelta({
    scopeKey: 'v0724-reroll',
    prev: rrT0.nextScopeState,
    chat: makeChat(4, 40),
    staticTok: 82000,
    mems: [mkC09Mem(rrChars)],
    budget: 128000,
    maxDeltaTokens: 16000,
    nowMs: 2000,
  });
  assert.equal(rrFirst.outcome, 'relocated');
  assert.equal(rrFirst.nextScopeState.ledger.deltaGracePending, true);
  assert.ok(Number.isFinite(rrFirst.nextScopeState.beforeLastTurn.historyTokenDelta));
  const rrChatEdited = makeChat(4, 40);
  rrChatEdited[3] = { ...rrChatEdited[3], content: rrChatEdited[3].content.replace('Dialogue', 'Modified') };
  const rrRetry = await runDelta({
    scopeKey: 'v0724-reroll',
    prev: rrFirst.nextScopeState,
    chat: rrChatEdited,
    staticTok: 82000,
    mems: [mkC09Mem(rrChars)],
    budget: 128000,
    maxDeltaTokens: 16000,
    nowMs: 2500,
  });
  assert.equal(rrRetry.outcome, 'relocated', 'edited reroll must restore beforeLastTurn.historyTokenDelta');
  assert.equal(rrRetry.diag.effectiveMaxDeltaTokens, 19200);
  assert.equal(rrRetry.nextScopeState.ledger.deltaGracePending, true);

  // (4) MAJOR-2 negative guards: M1-b archive-size 7000 variant, null budget (latched reactiveOnly), reactiveOnly, <100K budget
  const m1bTurns = (n) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `m${i}`,
      removable: true,
      content: `Dialogue turn ${i} `.padEnd(i % 2 ? 1100 : 48, 'd'),
    }));
  const m1bArchive = (loc, size, pad = 3930) => [
    'Static instructions and character descriptions. '.repeat(pad),
    '<memory>\n' + 'A long entry about a quest. '.repeat(980) + `\n\nLocation: ${loc} ` + 'Recent activity for this character. '.repeat(200) + '\n\nAdditional context line.\n</memory>',
    '<memory>\n' + 'A recap of the previous session. '.repeat(3500).slice(0, Math.round(3.8 * size)) + '\n</memory>',
  ];
  const m1bEntries = ['Dragon', 'Knight', 'Castle', 'Raven'].map((tag) => ({
    id: tag,
    comment: tag,
    key: tag,
    alwaysActive: false,
    content: (`[${tag} Lorebook Entry] The ancient guild of ${tag} guards the eastern sea routes with strict maritime treaties and lantern beacons across every cliffside tower.\n`).repeat(41).trim(),
  }));
  const runM1b = async (prev, n, loc, size, activateLore) => {
    const ch = m1bTurns(n);
    const mm = makeMeta(ch);
    const sys = [...m1bArchive(loc, size), ...(activateLore ? m1bEntries.map((e) => e.content) : [])].map((content) => ({ role: 'system', content }));
    return processRequestTurn({
      scopeKey: 'v0724-m1b-7000',
      prevScopeState: prev,
      currRawMessages: [...sys, ...ch],
      chatMessageIds: mm.ids,
      chatMeta: mm.meta,
      lorebookEntries: m1bEntries,
      hostContextBudget: 100000,
      settings: { ...DEFAULT_SETTINGS, debugLogging: true },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeMockJev({ boundaryLevel: 'L2_section', sourceCategory: 'memory_summary' }),
      nowMs: 1000 * n,
    });
  };
  const m1b0 = await runM1b(null, 19, 'City', 15200, false);
  const m1b1 = await runM1b(m1b0.nextScopeState, 21, 'Beach', 15200, false);
  const m1b2 = await runM1b(m1b1.nextScopeState, 23, 'Beach', 7000, true);
  assert.equal(m1b2.outcome, 'auto_rebase', 'M1-b 7000 exceeding 100K budget must NOT receive ordinary grace');
  assert.equal(m1b2.reason, 'delta_tokens_limit_projected');

  const negMem16400 = mkC09Mem(await c09Seed(16400));
  for (const [label, bVal, reactive, expectGrace] of [
    ['valid_100k', 100000, false, true],
    ['sub_100k', 99000, false, false],
    ['missing_budget', undefined, false, false],
    ['null_budget', null, false, false],
    ['reactive_100k', 100000, true, false],
    ['reactive_230k', 230000, true, false],
  ]) {
    const negBase = await runDelta({
      scopeKey: `v0724-neg-${label}`,
      chat: makeChat(3, 40),
      staticTok: 82000,
      mems: [makeMemMsg('Status', 0)],
      budget: bVal,
      maxDeltaTokens: 16000,
      nowMs: 1000,
    });
    const neg = await runDelta({
      scopeKey: `v0724-neg-${label}`,
      prev: negBase.nextScopeState,
      chat: makeChat(5, 40),
      staticTok: 82000,
      mems: [negMem16400],
      budget: bVal,
      maxDeltaTokens: 16000,
      prevMutate: reactive ? (p) => ({ ...p, historyBudgetReactiveOnly: true }) : null,
      nowMs: 2000,
    });
    assert.equal(neg.diag.projectedDeltaTok, 16400, `${label} projectedDeltaTok`);
    if (expectGrace) {
      assert.equal(neg.outcome, 'relocated', `${label} must relocate with grace`);
      assert.equal(neg.diag.deltaGraceUsedTok, 400, `${label} deltaGraceUsedTok`);
      assert.equal(neg.nextScopeState.ledger.deltaGracePending, true, `${label} deltaGracePending`);
    } else {
      assert.equal(neg.outcome, 'auto_rebase', `${label} must rebase`);
      assert.equal(neg.reason, 'delta_tokens_limit_projected', `${label} reason`);
    }
  }

  // (5) Sliding-window protected prefix check: <80K workingFrozenPreChat MUST rebase even if sentPrefix >= 80K; >=80K allowed
  const swChat = (start, len) =>
    Array.from({ length: len }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: `sw${start + i}`,
      removable: true,
      content: `SW turn ${start + i} `.padEnd(i % 2 ? 12000 : 120, 's'),
    }));
  for (const [label, staticTok, expectGrace] of [
    ['below_80k', 70000, false],
    ['above_80k', 86000, true],
  ]) {
    const t0 = await runDelta({
      scopeKey: `v0724-sw-${label}`,
      chat: swChat(0, 10),
      staticTok,
      mems: [makeMemMsg('Status', 0)],
      budget: 230000,
      maxDeltaTokens: 16000,
      nowMs: 1000,
    });
    let swChars = Math.round(19600 * 3.8);
    for (let s = 0; s < 5; s += 1) {
      const p = await runDelta({
        scopeKey: `v0724-sw-cal-${label}-${s}`,
        prev: t0.nextScopeState,
        chat: swChat(2, 10),
        staticTok,
        mems: [mkC09Mem(swChars)],
        budget: 230000,
        maxDeltaTokens: 60000,
        nowMs: 2000 + s,
      });
      if (p.diag.projectedDeltaTok >= 19400 && p.diag.projectedDeltaTok <= 19800) break;
      swChars = Math.max(20, swChars + Math.round((19600 - p.diag.projectedDeltaTok) * 4));
    }
    const t1 = await runDelta({
      scopeKey: `v0724-sw-${label}`,
      prev: t0.nextScopeState,
      chat: swChat(2, 10),
      staticTok,
      mems: [mkC09Mem(swChars)],
      budget: 230000,
      maxDeltaTokens: 16000,
      nowMs: 2000,
    });
    if (expectGrace) {
      assert.equal(t1.outcome, 'relocated', `sliding ${label} must relocate with grace`);
      assert.ok(t1.diag.deltaGraceUsedTok > 0);
    } else {
      assert.equal(t1.outcome, 'auto_rebase', `sliding ${label} must rebase`);
      assert.equal(t1.reason, 'delta_tokens_limit_projected');
    }
  }

  // (6) tightening failure + grace preserves original safe builtDelta and emits both diagnostics:
  //     (6a) insufficient_savings + grace (excess ~400 > max tightening saving ~330)
  //     (6b) unsafe (multi_section_missing_attr) rollback + grace (excess ~150 <= max tightening saving ~330)
  const unsafeFill = Array.from({ length: 42 }, (_, i) => `Log ${i}: quiet evening in the district.`).join('\n');
  const unsafeMem = (loc) =>
    `<memory>\n**Status**\n${unsafeFill}\n\nShe stayed inside the inn.\n</memory>\n\n` +
    `<memory>\n**Status**\n${unsafeFill}\n\n${loc}\n</memory>`;
  const uT0 = await runDelta({
    scopeKey: 'v0724-unsafe-grace',
    chat: makeChat(2, 40),
    staticTok: 86000,
    mems: [
      { role: 'system', content: unsafeMem('She was last seen at Harbor.') },
      makeMemMsg('Pad', 0),
    ],
    budget: 230000,
    maxDeltaTokens: 16000,
    nowMs: 1000,
  });
  const calibrateUnsafePad = async (tag, target, lo, hi) => {
    let padChars = Math.round((target - 1600) * 3.8);
    for (let s = 0; s < 6; s += 1) {
      const p = await runDelta({
        scopeKey: `v0724-u-cal-${tag}-${s}`,
        prev: uT0.nextScopeState,
        chat: makeChat(4, 40),
        staticTok: 86000,
        mems: [
          { role: 'system', content: unsafeMem('She was last seen at Northgate.') },
          mkC09Mem(padChars),
        ],
        budget: 230000,
        maxDeltaTokens: 60000,
        nowMs: 2000 + s,
      });
      if (p.diag.projectedDeltaTok >= lo && p.diag.projectedDeltaTok <= hi) return padChars;
      padChars = Math.max(20, padChars + Math.round((target - p.diag.projectedDeltaTok) * 4));
    }
    return padChars;
  };

  // (6a) insufficient_savings + grace
  const uInsuffChars = await calibrateUnsafePad('insuff', 19600, 19500, 19750);
  const uInsuff = await runDelta({
    scopeKey: 'v0724-unsafe-grace-insuff',
    prev: uT0.nextScopeState,
    chat: makeChat(4, 40),
    staticTok: 86000,
    mems: [
      { role: 'system', content: unsafeMem('She was last seen at Northgate.') },
      mkC09Mem(uInsuffChars),
    ],
    budget: 230000,
    maxDeltaTokens: 16000,
    nowMs: 2000,
  });
  assert.equal(uInsuff.outcome, 'relocated');
  assert.equal(uInsuff.diag.budgetTightenDiag?.stop, 'insufficient_savings');
  assert.ok(uInsuff.diag.deltaGraceUsedTok > 0);
  assert.equal(validateLedgerIntegrity(uInsuff.nextScopeState.ledger, null).valid, true);
  assert.ok(uInsuff.nextScopeState.ledger.turns[0].text.includes('Northgate'));
  assert.ok(uInsuff.nextScopeState.ledger.turns[0].text.includes('Log 0:'));

  // (6b) unsafe (multi_section_missing_attr) rollback + grace
  const uUnsafeChars = await calibrateUnsafePad('unsafe', 19350, 19220, 19450);
  const uT1 = await runDelta({
    scopeKey: 'v0724-unsafe-grace',
    prev: uT0.nextScopeState,
    chat: makeChat(4, 40),
    staticTok: 86000,
    mems: [
      { role: 'system', content: unsafeMem('She was last seen at Northgate.') },
      mkC09Mem(uUnsafeChars),
    ],
    budget: 230000,
    maxDeltaTokens: 16000,
    nowMs: 2000,
  });
  assert.equal(uT1.outcome, 'relocated');
  assert.equal(uT1.diag.budgetTightenDiag?.stop, 'unsafe');
  assert.equal(uT1.diag.budgetTightenDiag?.safetyReason, 'multi_section_missing_attr');
  assert.ok(uT1.diag.deltaGraceUsedTok > 0);
  assert.equal(validateLedgerIntegrity(uT1.nextScopeState.ledger, null).valid, true);
  assert.ok(uT1.nextScopeState.ledger.turns[0].text.includes('Northgate'));
  assert.ok(uT1.nextScopeState.ledger.turns[0].text.includes('Log 0:'));
});

test('v0.7.24-P2: budgetTightenDiag.noSmallerReasons partitions noSmallerCand exhaustively across all 4 reasons', async () => {
  const sysBase = { role: 'system', content: LONG_STATIC_SYSTEM.repeat(12) };
  const makeMeta = (chat) => {
    const ids = new Set(chat.map((m) => m.memo));
    return { ids, meta: { storeMessageCount: chat.length, allChatIds: ids, disabledChatIds: new Set() } };
  };
  const runCase = async ({ scopeKey, mems0, mems1, maxDeltaTokens, pickLevel, debugLogging = true }) => {
    const chat0 = [{ role: 'user', memo: 'u1', content: 'start' }];
    const m0 = makeMeta(chat0);
    const makeJev = async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h, i) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: typeof pickLevel === 'function' ? pickLevel(h, i) : pickLevel,
        boundaryConfidence: 0.95,
        sourceCategory: 'memory_summary',
        sourceConfidence: 0.95,
        contradictionProb: 0.05,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1,
      })),
    });
    const r0 = await processRequestTurn({
      scopeKey,
      currRawMessages: [sysBase, ...mems0, ...chat0],
      prevScopeState: null,
      chatMessageIds: m0.ids,
      chatMeta: m0.meta,
      settings: {
        ...DEFAULT_SETTINGS,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        debugLogging,
        maxDeltaTokens,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeJev,
      nowMs: 1000,
    });
    const chat1 = [
      ...chat0,
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ];
    const m1 = makeMeta(chat1);
    return processRequestTurn({
      scopeKey,
      currRawMessages: [sysBase, ...mems1, ...chat1],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: m1.ids,
      chatMeta: m1.meta,
      settings: {
        ...DEFAULT_SETTINGS,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        debugLogging,
        maxDeltaTokens,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: makeJev,
      nowMs: 2000,
    });
  };
  const sumReasons = (r) => r.noAltLevel + r.alreadySmallest + r.ratioBlocked + r.tokNotReduced;

  // (a) no_eligible with noAltLevel (added message) + alreadySmallest (L0_line) + ratioBlocked (compact paragraph slightly shorter than section)
  const paraFill = Array.from({ length: 10 }, (_, i) => `Record ${i}: calm port.`).join('\n');
  const aRes = await runCase({
    scopeKey: 'v0724-p2-a',
    mems0: [
      { role: 'system', content: `<memory>\nCharacter: Elara\n${paraFill}\n\nLoc: Old\n</memory>` },
      { role: 'system', content: `<memory>\nTitle: Harbor\n${'x'.repeat(240)}\n\nStatus: Calm\n</memory>` },
    ],
    mems1: [
      { role: 'system', content: `<memory>\nCharacter: Elara\n${paraFill}\n\nLoc: New\n</memory>` },
      { role: 'system', content: `<memory>\nTitle: Harbor\n${'x'.repeat(240)}\n\nStatus: Storm\n</memory>` },
      { role: 'system', content: '<memory>\nAdded note: beacon lit.\n</memory>' },
    ],
    maxDeltaTokens: 50,
    pickLevel: (h) => (h.changeKind === 'added' ? 'L4_message' : h.afterText.includes('New') ? 'L0_line' : 'L2_section'),
  });
  assert.equal(aRes.outcome, 'auto_rebase');
  const btA = aRes.diag.budgetTightenDiag;
  assert.equal(btA.stop, 'no_eligible');
  assert.equal(btA.noSmallerCand, sumReasons(btA.noSmallerReasons));
  assert.ok(btA.noSmallerReasons.noAltLevel >= 1, 'added L4_message must count as noAltLevel');
  assert.ok(btA.noSmallerReasons.alreadySmallest >= 1, 'L0_line must count as alreadySmallest');

  // (b) ratioBlocked: single-line content inside <memory> tag -> L1_paragraph/L0_line >= 75% of L2_section
  const rb = (v) => `<memory>\nLong single line record alpha beta gamma delta epsilon zeta eta theta iota kappa lambda ${v}\n</memory>`;
  const bRes = await runCase({
    scopeKey: 'v0724-p2-b',
    mems0: [{ role: 'system', content: rb('old') }],
    mems1: [{ role: 'system', content: rb('new') }],
    maxDeltaTokens: 5,
    pickLevel: 'L2_section',
  });
  assert.equal(bRes.outcome, 'auto_rebase');
  const btB = bRes.diag.budgetTightenDiag;
  assert.equal(btB.stop, 'no_eligible');
  assert.equal(btB.noSmallerCand, sumReasons(btB.noSmallerReasons));
  assert.ok(btB.noSmallerReasons.ratioBlocked >= 1, `expected ratioBlocked >= 1, got ${JSON.stringify(btB.noSmallerReasons)}`);

  // (c) tokNotReduced: candidate passes strict <0.75 char ratio, yet estimateTokens(cand) === estimateTokens(entry.blockText)
  //     (compact 3-char ASCII L1_paragraph "a\nb" est=1 vs 1-char L0_line "b" est=1)
  const cRes = await runCase({
    scopeKey: 'v0724-p2-c',
    mems0: [{ role: 'system', content: '<memory>\n\na\nx\n\n</memory>' }],
    mems1: [{ role: 'system', content: '<memory>\n\na\nb\n\n</memory>' }],
    maxDeltaTokens: 1,
    pickLevel: 'L1_paragraph',
  });
  const btC = cRes.diag.budgetTightenDiag;
  assert.equal(btC.stop, 'no_eligible');
  assert.equal(btC.noSmallerCand, sumReasons(btC.noSmallerReasons));
  assert.ok(btC.noSmallerReasons.tokNotReduced >= 1, `expected tokNotReduced >= 1, got ${JSON.stringify(btC.noSmallerReasons)}`);
  assert.equal(btC.memoryEntries, btC.belowMinTok + btC.noSmallerCand + btC.eligible);

  // (d) applied path + multi-iter + debugLogging:false omission
  const appliedFill = Array.from({ length: 30 }, (_, i) => `Archive record ${i}: harbor quiet.`).join('\n');
  const appliedDual = (loc, weather) =>
    `<memory>\nCharacter: Elara\n${appliedFill}\n\nCurrent location: ${loc}.\n</memory>\n\n` +
    `<memory>\nCharacter: Tobias\n${appliedFill}\n\nCurrent weather: ${weather}.\n</memory>`;
  const dRes = await runCase({
    scopeKey: 'v0724-p2-applied',
    mems0: [
      { role: 'system', content: appliedDual('Alpha', 'clear') },
      { role: 'system', content: '<memory>\nShort: old\n</memory>' },
    ],
    mems1: [
      { role: 'system', content: appliedDual('Beta', 'rainy') },
      { role: 'system', content: '<memory>\nShort: new\n</memory>' },
    ],
    maxDeltaTokens: 240,
    pickLevel: (h) => (h.afterText.includes('new') ? 'L0_line' : 'L2_section'),
  });
  assert.equal(dRes.outcome, 'relocated');
  const btD = dRes.diag.budgetTightenDiag;
  assert.equal(btD.stop, 'applied');
  assert.ok(btD.noSmallerCand >= 1);
  assert.equal(btD.noSmallerCand, sumReasons(btD.noSmallerReasons));
  assert.equal(btD.memoryEntries, btD.belowMinTok + btD.noSmallerCand + btD.eligible);

  const dQuiet = await runCase({
    scopeKey: 'v0724-p2-quiet',
    mems0: [
      { role: 'system', content: appliedDual('Alpha', 'clear') },
      { role: 'system', content: '<memory>\nShort: old\n</memory>' },
    ],
    mems1: [
      { role: 'system', content: appliedDual('Beta', 'rainy') },
      { role: 'system', content: '<memory>\nShort: new\n</memory>' },
    ],
    maxDeltaTokens: 240,
    pickLevel: (h) => (h.afterText.includes('new') ? 'L0_line' : 'L2_section'),
    debugLogging: false,
  });
  assert.equal(dQuiet.outcome, 'relocated');
  assert.equal(dQuiet.diag?.budgetTightenDiag, undefined);
});

test('B1: C008 cross-boundary sliding pin reconciliation preserves pins across flush, replay, reroll, Continue, growth, routine resets, and >64 cards', async () => {
  const sys = (c, extra = {}) => ({ role: 'system', content: c, ...extra });
  const usr = (c, extra = {}) => ({ role: 'user', content: c, ...extra });
  const bot = (c, extra = {}) => ({ role: 'assistant', content: c, ...extra });
  const stampOf = (m) => {
    if (!m || typeof m !== 'object') return '';
    const pts = [];
    if (m.cachePoint !== undefined) pts.push(`cp:${m.cachePoint}`);
    if (m.cache_control) pts.push(`cc:${JSON.stringify(m.cache_control)}`);
    if (Array.isArray(m.content)) {
      m.content.forEach((p, idx) => {
        if (p && typeof p === 'object' && p.cache_control) {
          pts.push(`p${idx}:${JSON.stringify(p.cache_control)}`);
        }
      });
    }
    return pts.join('|');
  };
  const countStamped = (msgs) => (msgs || []).filter((m) => Boolean(stampOf(m))).length;
  const mkChatMeta = (ids, activeData = 'Active turn') => ({
    allChatIds: new Set(ids),
    disabledChatIds: new Set(),
    chatIdToIndex: new Map(ids.map((id, i) => [id, i])),
    storeMessageCount: ids.length,
    lastActiveUserData: activeData,
    lastActiveUserChatId: ids[ids.length - 1],
  });
  const baseSettings = {
    ...DEFAULT_SETTINGS,
    enabled: true,
    debugLogging: true,
    preChatSystemPromotion: 'smart',
    hoistSystemPreChat: true,
    tailOptimizationEnabled: true,
    apiProvider: 'openrouter',
    implicitTtlSeconds: 3600,
    maxDeltaTokens: 28000,
  };
  const apiKey = 'sk-or-v1-b1testkey1234567890';
  const jevRelocate = async (arg) => ({
    ok: true,
    decisions: (arg.hunks || []).map((h) => ({
      id: h.id,
      action: 'relocate_to_tail',
      actionConf: 0.9,
      boundary: 'L4_message',
      source: 'memory_summary',
      contradiction: 0.1,
    })),
    usage: { inputTokens: 100, costUsd: 0 },
    latencyMs: 30,
    calls: 1,
  });
  const jevTailLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: (candidateSlots || []).map((s, idx) => ({
      negOffset: s.negOffset,
      action: idx < 5 ? 'hoist_static_to_prefix' : 'keep_at_tail',
      hoistRole: 'system',
      updateMode: 'static_reference',
      actionConfidence: 0.92,
      recency: 0.1,
    })),
    usage: { inputTokens: 80, costUsd: 0 },
    latencyMs: 25,
  });

  // Build production-shaped C008 layout: 13 raw pre-chat (including NewChat), 58 interior non-chat cards
  // with 2 pinned user cards (cachePoint: true), and 5 hoisted tail slots -> frozenPreChat.length === 18.
  const pre = [
    sys('World & rules '.repeat(300)),
    sys('Summary v1 '.repeat(180)),
    ...Array.from({ length: 10 }, (_, i) => sys(`Lore ${i} ` + 'x'.repeat(150))),
    sys('[Start a new chat]', { memo: 'NewChat' }),
  ];
  const makeInteriorCards = (n = 58, pinFactory = null) =>
    Array.from({ length: n }, (_, i) => {
      if (i === 0) return pinFactory ? pinFactory(0) : usr('Pinned context card A ' + 'a'.repeat(120), { cachePoint: true });
      if (i === 1) return pinFactory ? pinFactory(1) : usr('Pinned context card B ' + 'b'.repeat(120), { cachePoint: true });
      return usr(`Non-chat lore card ${i}\nStable body line A ${i}\nStable body line B ${i}\nStatus: active ` + 'n'.repeat(40));
    });
  const interior = makeInteriorCards(58);
  const hoistedTail = Array.from({ length: 5 }, (_, i) =>
    sys(`Static hoisted rule card ${i} ` + 'h'.repeat(1600))
  );
  const postFooter = [usr('Active footer rule ' + 'f'.repeat(40))];
  const post = [...hoistedTail, ...postFooter];

  // 1) Production-shaped flush (T0 -> T1 delta -> T2 flush -> replay -> T2b reroll -> Continue -> T3 -> T4)
  const ids0 = ['m1', 'm2', 'm3'];
  const raw0 = [
    ...pre,
    usr('Turn 1 user', { memo: 'm1' }),
    bot('Turn 1 bot', { memo: 'm2' }),
    ...interior,
    usr('Turn 2 user', { memo: 'm3' }),
    ...post,
  ];
  const t0 = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'Turn 2 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 10_000,
  });
  assert.equal(t0.outcome, 'baseline_created');
  const frozenLenBase = t0.nextScopeState.frozenPreChat.length;
  assert.equal(frozenLenBase, 18, 'expected 13 raw pre-chat + 5 hoisted tail slots = 18');

  const pre1 = [...pre];
  pre1[1] = sys('Summary v1 '.repeat(180) + '\nSummary delta v2 '.repeat(120));
  const ids1 = [...ids0, 'm3b', 'm4'];
  const raw1 = [
    ...pre1,
    usr('Turn 1 user', { memo: 'm1' }),
    bot('Turn 1 bot', { memo: 'm2' }),
    ...interior,
    usr('Turn 2 user', { memo: 'm3' }),
    bot('Turn 2 bot', { memo: 'm3b' }),
    usr('Turn 3 user', { memo: 'm4' }),
    ...post,
  ];
  const t1 = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw1,
    prevScopeState: t0.nextScopeState,
    chatMessageIds: new Set(ids1),
    chatMeta: mkChatMeta(ids1, 'Turn 3 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 20_000,
  });
  assert.equal(t1.outcome, 'relocated');
  assert.equal(countStamped(t1.messages), 2);
  assert.equal(countStamped(t1.nextScopeState.frozenSentPrefix), 2);

  // T2 flush: m1..m4 evicted, summary updated in pre[1], only m5 remains AFTER the 58 interior cards (chatStart jumps 13 -> 71)
  const pre2 = [...pre1];
  pre2[1] = sys('Summary v1 '.repeat(180) + '\nSummary delta v2 '.repeat(120) + '\nSummary flush v3 '.repeat(8));
  const ids2 = [...ids1, 'm4b', 'm5'];
  const raw2 = [...pre2, ...interior, usr('Turn 4 active after flush', { memo: 'm5' }), ...post];
  const t2 = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw2,
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 30_000,
  });
  assert.notEqual(t2.reason, 'cache_breakpoint_changed', 'T2 flush must NOT trigger cache_breakpoint_changed');
  assert.equal(t2.outcome, 'relocated');
  assert.equal(t2.nextScopeState.frozenPreChat.length, 18);
  assert.equal(t2.nextScopeState.reconciledRawPreChatEnd, 13);
  assert.equal(countStamped(t2.messages), 2, 'T2 returned messages must retain BOTH reconciled interior pins');
  assert.equal(countStamped(t2.nextScopeState.frozenSentPrefix), 2, 'T2 frozenSentPrefix must retain BOTH pins');
  assert.equal(
    t2.messages.filter((m) => m.content === interior[0].content).length,
    1,
    'pinned card A must appear exactly once'
  );

  // Identical replay immediately after T2 flush
  const t2Replay = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw2,
    prevScopeState: t2.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 35_000,
  });
  assert.equal(t2Replay.reason, 'identical_request_replay');
  assert.equal(countStamped(t2Replay.messages), 2);

  // T2b changed-post reroll with an edited ordinary card in the interior (unchanged pins)
  const interiorReroll = interior.map((m, i) =>
    i === 10 ? usr('Non-chat lore card 10 edited on reroll ' + 'r'.repeat(80)) : m
  );
  const raw2b = [
    ...pre2,
    ...interiorReroll,
    usr('Turn 4 active after flush', { memo: 'm5' }),
    ...hoistedTail,
    usr('Active footer rule rerolled ' + 'f'.repeat(40)),
  ];
  const t2b = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw2b,
    prevScopeState: t2.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 40_000,
  });
  assert.notEqual(t2b.reason, 'cache_breakpoint_changed', 'T2b reroll with edited ordinary card must NOT rebase');
  assert.equal(t2b.nextScopeState.frozenPreChat.length, 18);
  assert.equal(countStamped(t2b.messages), 2);

  // Non-sliding Continue immediately after reconciled flush (1-card postFooter so CONTINUE_SENTINEL sits in last 3 msgs)
  const contIds = [...ids2, 'm5_partial'];
  const cBase0 = await processRequestTurn({
    scopeKey: 'b1-cont',
    currRawMessages: [
      ...pre,
      usr('Turn 1 user', { memo: 'm1' }),
      bot('Turn 1 bot', { memo: 'm2' }),
      ...interior,
      usr('Turn 2 user', { memo: 'm3' }),
      ...postFooter,
    ],
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'Turn 2 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 41_000,
  });
  const cFlush = await processRequestTurn({
    scopeKey: 'b1-cont',
    currRawMessages: [
      ...pre,
      ...interior,
      usr('Turn 4 active after flush', { memo: 'm5' }),
      ...postFooter,
    ],
    prevScopeState: cBase0.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 42_000,
  });
  assert.notEqual(cFlush.reason, 'cache_breakpoint_changed');
  assert.equal(cFlush.nextScopeState.reconciledRawPreChatEnd, 13);

  const rawCont = [
    ...pre,
    ...interior,
    usr('Turn 4 active after flush', { memo: 'm5' }),
    bot('Partial reply to continue', { memo: 'm5_partial' }),
    usr(CONTINUE_SENTINEL),
    ...postFooter,
  ];
  const t2Cont = await processRequestTurn({
    scopeKey: 'b1-cont',
    currRawMessages: rawCont,
    prevScopeState: cFlush.nextScopeState,
    chatMessageIds: new Set(contIds),
    chatMeta: mkChatMeta(contIds, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 45_000,
  });
  assert.equal(t2Cont.outcome, 'continue_transient', 'genuine CONTINUE_SENTINEL must hit continue_transient');
  assert.equal(t2Cont.reason, 'continue_prefix_preserved');
  assert.equal(countStamped(t2Cont.messages), 2, 'Continue after reconciled flush must retain BOTH pins');
  assert.equal(
    t2Cont.messages.some((m) => m.content === interior[0].content && m.cachePoint === true),
    true,
    'Continue must retain pin on interior card A'
  );
  assert.equal(
    t2Cont.messages.some((m) => m.content === interior[1].content && m.cachePoint === true),
    true,
    'Continue must retain pin on interior card B'
  );
  assert.equal(
    t2Cont.nextScopeState.reconciledRawPreChatEnd,
    13,
    'Continue must preserve reconciledRawPreChatEnd unchanged'
  );

  // T3 return to interior (chatStart jumps 71 -> 13) + T4 exact prefix match
  const ids3 = [...ids2, 'm5b', 'm6'];
  const raw3 = [
    ...pre2,
    usr('Turn 4 active after flush', { memo: 'm5' }),
    bot('Turn 4 reply', { memo: 'm5b' }),
    ...interior,
    usr('Turn 5 user', { memo: 'm6' }),
    ...post,
  ];
  const t3 = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw3,
    prevScopeState: t2.nextScopeState,
    chatMessageIds: new Set(ids3),
    chatMeta: mkChatMeta(ids3, 'Turn 5 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 50_000,
  });
  assert.notEqual(t3.reason, 'cache_breakpoint_changed', 'T3 return to interior must NOT rebase');
  assert.equal(t3.nextScopeState.frozenPreChat.length, 18);
  assert.equal(t3.nextScopeState.reconciledRawPreChatEnd, undefined);
  assert.equal(countStamped(t3.messages), 2);
  assert.equal(t3.messages.filter((m) => m.content === interior[0].content).length, 1);

  const ids4 = [...ids3, 'm6b', 'm7'];
  const raw4 = [
    ...pre2,
    usr('Turn 4 active after flush', { memo: 'm5' }),
    bot('Turn 4 reply', { memo: 'm5b' }),
    ...interior,
    usr('Turn 5 user', { memo: 'm6' }),
    bot('Turn 5 reply', { memo: 'm6b' }),
    usr('Turn 6 user', { memo: 'm7' }),
    ...post,
  ];
  const t4 = await processRequestTurn({
    scopeKey: 'b1-main',
    currRawMessages: raw4,
    prevScopeState: t3.nextScopeState,
    chatMessageIds: new Set(ids4),
    chatMeta: mkChatMeta(ids4, 'Turn 6 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 60_000,
  });
  assert.equal(t4.outcome, 'fast_path');
  assert.equal(t4.reason, 'exact_prefix_match');
  assert.equal(countStamped(t4.messages), 2);

  // 2) Append-only growth while cards stay leading + >64 distinct cards (66 cards) -> return to interior
  const interior66 = makeInteriorCards(66);
  const g0Ids = ['g1', 'g2', 'g3'];
  const g0Raw = [...pre, usr('G1', { memo: 'g1' }), bot('G1b', { memo: 'g2' }), ...interior66, usr('G2', { memo: 'g3' }), ...post];
  const g0 = await processRequestTurn({
    scopeKey: 'b1-66',
    currRawMessages: g0Raw,
    prevScopeState: null,
    chatMessageIds: new Set(g0Ids),
    chatMeta: mkChatMeta(g0Ids, 'G2'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 100_000,
  });
  const g1Ids = [...g0Ids, 'g3b', 'g4'];
  const g1Raw = [...pre, ...interior66, usr('G3 leading', { memo: 'g4' }), ...post];
  const g1 = await processRequestTurn({
    scopeKey: 'b1-66',
    currRawMessages: g1Raw,
    prevScopeState: g0.nextScopeState,
    chatMessageIds: new Set(g1Ids),
    chatMeta: mkChatMeta(g1Ids, 'G3 leading'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 110_000,
  });
  assert.notEqual(g1.reason, 'cache_breakpoint_changed');
  assert.equal(g1.nextScopeState.reconciledRawPreChatEnd, 13);
  assert.equal(countStamped(g1.messages), 2);
  // Non-sliding append while 66 cards stay leading
  const g2Ids = [...g1Ids, 'g4b', 'g5'];
  const g2Raw = [...pre, ...interior66, usr('G3 leading', { memo: 'g4' }), bot('G3b', { memo: 'g4b' }), usr('G4', { memo: 'g5' }), ...post];
  const g2 = await processRequestTurn({
    scopeKey: 'b1-66',
    currRawMessages: g2Raw,
    prevScopeState: g1.nextScopeState,
    chatMessageIds: new Set(g2Ids),
    chatMeta: mkChatMeta(g2Ids, 'G4'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 120_000,
  });
  assert.notEqual(g2.reason, 'cache_breakpoint_changed');
  assert.equal(g2.nextScopeState.reconciledRawPreChatEnd, 13, 'reconciledRawPreChatEnd must persist across append-only growth >64 cards');
  assert.equal(countStamped(g2.messages), 2);
  // Consecutive slide with one ordinary card edited
  const interior66Edit = interior66.map((m, i) =>
    i === 20
      ? usr(`Non-chat lore card ${i}\nStable body line A ${i}\nStable body line B ${i}\nStatus: updated ` + 'e'.repeat(40))
      : m
  );
  const g3Ids = [...g2Ids, 'g5b', 'g6'];
  const g3Raw = [...pre, ...interior66Edit, usr('G5 after slide', { memo: 'g6' }), ...post];
  const g3 = await processRequestTurn({
    scopeKey: 'b1-66',
    currRawMessages: g3Raw,
    prevScopeState: g2.nextScopeState,
    chatMessageIds: new Set(g3Ids),
    chatMeta: mkChatMeta(g3Ids, 'G5 after slide'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 130_000,
  });
  assert.notEqual(g3.reason, 'cache_breakpoint_changed');
  assert.equal(countStamped(g3.messages), 2);
  // Return to interior
  const g4Ids = [...g3Ids, 'g6b', 'g7'];
  const g4Raw = [...pre, usr('G5 after slide', { memo: 'g6' }), bot('G5b', { memo: 'g6b' }), ...interior66Edit, usr('G6', { memo: 'g7' }), ...post];
  const g4 = await processRequestTurn({
    scopeKey: 'b1-66',
    currRawMessages: g4Raw,
    prevScopeState: g3.nextScopeState,
    chatMessageIds: new Set(g4Ids),
    chatMeta: mkChatMeta(g4Ids, 'G6'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 140_000,
  });
  assert.notEqual(g4.reason, 'cache_breakpoint_changed');
  assert.notEqual(g4.outcome, 'auto_rebase', 'G4 return-to-interior with >64 cards must not auto_rebase');
  assert.equal(g4.nextScopeState.epochId, g3.nextScopeState.epochId, 'G4 must keep same epochId');
  assert.equal(countStamped(g4.messages), 2);
  // G4 reroll with changed footer must not trigger context_window_shifted rebase
  const g4RerollRaw = [...g4Raw.slice(0, -1), usr('G6 rerolled footer ' + 'r'.repeat(40))];
  const g4Reroll = await processRequestTurn({
    scopeKey: 'b1-66',
    currRawMessages: g4RerollRaw,
    prevScopeState: g4.nextScopeState,
    chatMessageIds: new Set(g4Ids),
    chatMeta: mkChatMeta(g4Ids, 'G6'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 145_000,
  });
  assert.notEqual(g4Reroll.outcome, 'auto_rebase', 'G4 reroll must not auto_rebase');
  assert.notEqual(g4Reroll.reason, 'context_window_shifted', 'G4 reroll must not trigger context_window_shifted');
  assert.equal(g4Reroll.nextScopeState.epochId, g4.nextScopeState.epochId, 'G4 reroll must keep same epochId');
  assert.equal(countStamped(g4Reroll.messages), 2);

  // 3) Routine implicit_ttl_expired and delta_tokens_limit resets preserve reconciledPreChatEnd === 18
  for (const [label, nowDelta, customSettings] of [
    ['ttl', 7_200_000, baseSettings],
    ['delta', 10_000, { ...baseSettings, maxDeltaTokens: 500 }],
  ]) {
    const rT2 = await processRequestTurn({
      scopeKey: `b1-reset-${label}`,
      currRawMessages: raw2,
      prevScopeState: t1.nextScopeState,
      chatMessageIds: new Set(ids2),
      chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
      settings: customSettings,
      apiKey,
      evaluateJevFn: jevRelocate,
      evaluateTailLayoutFn: jevTailLayout,
      nowMs: 20_000 + nowDelta,
    });
    assert.equal(rT2.outcome, 'auto_rebase', `${label} should trigger routine rebase`);
    assert.notEqual(rT2.reason, 'cache_breakpoint_changed');
    assert.equal(rT2.nextScopeState.frozenPreChat.length, 18, `${label} reset must keep frozenPreChat.length === 18`);
    assert.equal(rT2.nextScopeState.reconciledRawPreChatEnd, 13);
    assert.equal(countStamped(rT2.messages), 2);

    const rT3 = await processRequestTurn({
      scopeKey: `b1-reset-${label}`,
      currRawMessages: raw3,
      prevScopeState: rT2.nextScopeState,
      chatMessageIds: new Set(ids3),
      chatMeta: mkChatMeta(ids3, 'Turn 5 user'),
      settings: baseSettings,
      apiKey,
      evaluateJevFn: jevRelocate,
      evaluateTailLayoutFn: jevTailLayout,
      nowMs: 30_000 + nowDelta,
    });
    assert.notEqual(rT3.reason, 'cache_breakpoint_changed', `${label} T3 return must NOT trigger secondary rebase`);
    assert.equal(countStamped(rT3.messages), 2);
  }

  // 4) Message-level & content-part cache_control, duplicate tail reservation, and changed pin stamp
  const ccInterior = makeInteriorCards(58, (idx) =>
    idx === 0
      ? usr('Msg CC card A ' + 'a'.repeat(120), { cache_control: { type: 'ephemeral' } })
      : {
          role: 'user',
          content: [{ type: 'text', text: 'Part CC card B ' + 'b'.repeat(120), cache_control: { type: 'ephemeral' } }],
        }
  );
  const cc0 = await processRequestTurn({
    scopeKey: 'b1-cc',
    currRawMessages: [...pre, usr('C1', { memo: 'm1' }), bot('C1b', { memo: 'm2' }), ...ccInterior, usr('C2', { memo: 'm3' }), ...post],
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'C2'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 200_000,
  });
  const ccFlush = await processRequestTurn({
    scopeKey: 'b1-cc',
    currRawMessages: [...pre, ...ccInterior, usr('C3', { memo: 'm5' }), ...post],
    prevScopeState: cc0.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'C3'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 210_000,
  });
  assert.notEqual(ccFlush.reason, 'cache_breakpoint_changed');
  assert.equal(countStamped(ccFlush.messages), 2);

  // Changed pin stamp MUST still trigger cache_breakpoint_changed
  const ccChanged = ccInterior.map((m, i) =>
    i === 0 ? usr('Msg CC card A ' + 'a'.repeat(120), { cache_control: { type: 'ephemeral', ttl: '1h' } }) : m
  );
  const ccRebase = await processRequestTurn({
    scopeKey: 'b1-cc',
    currRawMessages: [...pre, ...ccChanged, usr('C3', { memo: 'm5' }), ...post],
    prevScopeState: cc0.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'C3'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 210_000,
  });
  assert.equal(ccRebase.reason, 'cache_breakpoint_changed', 'changed cache_control stamp must still rebase');

  // Duplicate leading pin reusing an occurrence still inside sliding tail MUST be rejected
  const dupCard = usr('Dup pinned card ' + 'd'.repeat(120), { cachePoint: true });
  const dupInterior = [dupCard, ...Array.from({ length: 10 }, (_, i) => usr(`Filler ${i} ` + 'z'.repeat(80)))];
  const d0 = await processRequestTurn({
    scopeKey: 'b1-dup',
    currRawMessages: [...pre, usr('D1', { memo: 'm1' }), bot('D1b', { memo: 'm2' }), ...dupInterior, usr('D2', { memo: 'm3' }), ...post],
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'D2'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 220_000,
  });
  const dDup = await processRequestTurn({
    scopeKey: 'b1-dup',
    currRawMessages: [...pre, ...dupInterior, usr('D3a', { memo: 'm4' }), dupCard, usr('D3', { memo: 'm5' }), ...post],
    prevScopeState: d0.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'D3'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 230_000,
  });
  assert.equal(dDup.reason, 'cache_breakpoint_changed', 'duplicate leading pin reusing tail occurrence must rebase');

  // 5) Negative control: 211829968-shaped contraction with missing pin still rebases with consistent raw pinDiag
  const negPre = [sys('S0'), sys('S1'), sys('S2')];
  const negPin = usr('Vanishing pin card ' + 'v'.repeat(100), { cachePoint: true });
  const neg0Ids = ['n1', 'n2'];
  const neg0 = await processRequestTurn({
    scopeKey: 'b1-neg',
    currRawMessages: [...negPre, negPin, usr('N1', { memo: 'n1' }), bot('N1b', { memo: 'n2' }), ...post],
    prevScopeState: null,
    chatMessageIds: new Set(neg0Ids),
    chatMeta: mkChatMeta(neg0Ids, 'N1'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 300_000,
  });
  const neg1Ids = ['n1', 'n2', 'n3'];
  const neg1 = await processRequestTurn({
    scopeKey: 'b1-neg',
    currRawMessages: [...negPre, usr('N1', { memo: 'n1' }), bot('N1b', { memo: 'n2' }), usr('N2', { memo: 'n3' }), ...post],
    prevScopeState: neg0.nextScopeState,
    chatMessageIds: new Set(neg1Ids),
    chatMeta: mkChatMeta(neg1Ids, 'N2'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 310_000,
  });
  assert.equal(neg1.reason, 'cache_breakpoint_changed');
  assert.equal(neg1.diag.pinSyncFail, 'current_missing');
  assert.equal(neg1.diag.pinDiag.inCurrPreMatches, 0);
  assert.equal(neg1.diag.pinDiag.inCurrChatMatches, 0);
  // Concurrent real pre-chat pin removal (content changed) during valid interior pullback keeps raw pinDiag consistent
  const preRemovedPin = [...pre];
  preRemovedPin[0] = sys('World & rules REPLACED '.repeat(300)); // pin target removed/changed
  const preWithPin = [...pre];
  preWithPin[0] = sys('World & rules '.repeat(300), { cachePoint: true });
  const c0 = await processRequestTurn({
    scopeKey: 'b1-pindiag',
    currRawMessages: [...preWithPin, usr('P1', { memo: 'm1' }), bot('P1b', { memo: 'm2' }), ...interior, usr('P2', { memo: 'm3' }), ...post],
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'P2'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 400_000,
  });
  const c1 = await processRequestTurn({
    scopeKey: 'b1-pindiag',
    currRawMessages: [...preRemovedPin, ...interior, usr('P3', { memo: 'm5' }), ...post],
    prevScopeState: c0.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'P3'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 410_000,
  });
  assert.equal(c1.reason, 'cache_breakpoint_changed');
  assert.equal(c1.diag.pinDiag.currChatStart, 71);
  assert.equal(c1.diag.pinDiag.currPrePins, 2, 'raw pinDiag must count interior pins in currPrePins consistently with currChatStart');
  assert.equal(c1.diag.pinDiag.effectiveCurrChatStart, 13);

  // 6) R2 regression M1: pre-chat grows by +1 ordinary card on T2 flush (reconciledRawPreChatEnd=14 > rawFrozenEnd=13)
  const pre2Grown = [
    ...pre2.slice(0, -1),
    sys('Extra pre-chat ordinary card inserted on T2 ' + 'g'.repeat(80)),
    pre2.at(-1),
  ];
  const raw2Grown = [...pre2Grown, ...interior, usr('Turn 4 active grown', { memo: 'm5' }), ...post];
  const m1T2 = await processRequestTurn({
    scopeKey: 'b1-m1',
    currRawMessages: raw2Grown,
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active grown'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 500_000,
  });
  assert.notEqual(m1T2.reason, 'cache_breakpoint_changed');
  assert.equal(m1T2.nextScopeState.reconciledRawPreChatEnd, 14);
  assert.equal(countStamped(m1T2.messages), 2);

  // Subsequent append with grown pre-chat keeps reconciledRawPreChatEnd=14 and exact 2 pins
  const m1Ids3 = [...ids2, 'm5b', 'm6'];
  const m1Raw3 = [
    ...pre2Grown,
    ...interior,
    usr('Turn 4 active grown', { memo: 'm5' }),
    bot('Turn 4 reply grown', { memo: 'm5b' }),
    usr('Turn 5 user grown', { memo: 'm6' }),
    ...post,
  ];
  const m1T3 = await processRequestTurn({
    scopeKey: 'b1-m1',
    currRawMessages: m1Raw3,
    prevScopeState: m1T2.nextScopeState,
    chatMessageIds: new Set(m1Ids3),
    chatMeta: mkChatMeta(m1Ids3, 'Turn 5 user grown'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 510_000,
  });
  assert.notEqual(m1T3.reason, 'cache_breakpoint_changed');
  assert.equal(m1T3.nextScopeState.reconciledRawPreChatEnd, 14);
  assert.equal(countStamped(m1T3.messages), 2);
  assert.equal(
    m1T3.messages.some((m) => m.content === interior[0].content && m.cachePoint === true),
    true
  );
  assert.equal(
    m1T3.messages.some((m) => m.content === interior[1].content && m.cachePoint === true),
    true
  );

  // R2 M1 reroll regression: append with +1 pre-chat card from t2 -> reroll changed footer -> replay
  const nextGrown = [
    ...pre2Grown,
    ...interior,
    usr('Turn 4 active after flush', { memo: 'm5' }),
    bot('Turn 4 reply', { memo: 'm5b' }),
    usr('Turn 5 user', { memo: 'm6' }),
    ...post,
  ];
  const grown = await processRequestTurn({
    scopeKey: 'b1-m1-reroll-after-grow',
    currRawMessages: nextGrown,
    prevScopeState: structuredClone(t2.nextScopeState),
    chatMessageIds: new Set(ids3),
    chatMeta: mkChatMeta(ids3, 'Turn 5 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 505_000,
  });
  assert.equal(grown.nextScopeState.reconciledRawPreChatEnd, 14);
  assert.equal(countStamped(grown.messages), 2);

  const grownRerollRaw = [
    ...nextGrown.slice(0, -1),
    usr('A changed post instruction '.repeat(3)),
  ];
  const grownReroll = await processRequestTurn({
    scopeKey: 'b1-m1-reroll-after-grow',
    currRawMessages: grownRerollRaw,
    prevScopeState: grown.nextScopeState,
    chatMessageIds: new Set(ids3),
    chatMeta: mkChatMeta(ids3, 'Turn 5 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 506_000,
  });
  assert.equal(
    grownReroll.nextScopeState.reconciledRawPreChatEnd,
    14,
    'reroll after pre-chat growth must keep reconciledRawPreChatEnd=14'
  );
  assert.equal(countStamped(grownReroll.messages), 2, 'reroll after pre-chat growth must retain both outgoing pins');
  assert.equal(
    countStamped(grownReroll.nextScopeState.frozenSentPrefix),
    2,
    'reroll after pre-chat growth must retain both frozenSentPrefix pins'
  );
  assert.equal(
    grownReroll.messages.some((m) => m.content === interior[0].content && m.cachePoint === true),
    true
  );
  assert.equal(
    grownReroll.messages.some((m) => m.content === interior[1].content && m.cachePoint === true),
    true
  );

  const grownReplay = await processRequestTurn({
    scopeKey: 'b1-m1-reroll-after-grow',
    currRawMessages: grownRerollRaw,
    prevScopeState: grownReroll.nextScopeState,
    chatMessageIds: new Set(ids3),
    chatMeta: mkChatMeta(ids3, 'Turn 5 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 507_000,
  });
  assert.equal(grownReplay.reason, 'identical_request_replay');
  assert.equal(countStamped(grownReplay.messages), 2);

  // Real CONTINUE_SENTINEL immediately after grown-pre-chat flush keeps exact 2 pins (1-card postFooter)
  const m1ContIds = [...ids2, 'm5_part'];
  const m1cBase0 = await processRequestTurn({
    scopeKey: 'b1-m1-cont',
    currRawMessages: [
      ...pre2,
      usr('Turn 1 user', { memo: 'm1' }),
      bot('Turn 1 bot', { memo: 'm2' }),
      ...interior,
      usr('Turn 2 user', { memo: 'm3' }),
      ...postFooter,
    ],
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'Turn 2 user'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 511_000,
  });
  const m1cFlush = await processRequestTurn({
    scopeKey: 'b1-m1-cont',
    currRawMessages: [
      ...pre2Grown,
      ...interior,
      usr('Turn 4 active grown', { memo: 'm5' }),
      ...postFooter,
    ],
    prevScopeState: m1cBase0.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active grown'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 512_000,
  });
  assert.notEqual(m1cFlush.reason, 'cache_breakpoint_changed');
  assert.equal(m1cFlush.nextScopeState.reconciledRawPreChatEnd, 14);

  const m1ContRaw = [
    ...pre2Grown,
    ...interior,
    usr('Turn 4 active grown', { memo: 'm5' }),
    bot('Partial grown reply', { memo: 'm5_part' }),
    usr(CONTINUE_SENTINEL),
    ...postFooter,
  ];
  const m1Cont = await processRequestTurn({
    scopeKey: 'b1-m1-cont',
    currRawMessages: m1ContRaw,
    prevScopeState: m1cFlush.nextScopeState,
    chatMessageIds: new Set(m1ContIds),
    chatMeta: mkChatMeta(m1ContIds, 'Turn 4 active grown'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 515_000,
  });
  assert.equal(m1Cont.outcome, 'continue_transient');
  assert.equal(m1Cont.reason, 'continue_prefix_preserved');
  assert.equal(countStamped(m1Cont.messages), 2);
  assert.equal(
    m1Cont.messages.some((m) => m.content === interior[0].content && m.cachePoint === true),
    true
  );
  assert.equal(
    m1Cont.messages.some((m) => m.content === interior[1].content && m.cachePoint === true),
    true
  );
  assert.equal(m1Cont.nextScopeState.reconciledRawPreChatEnd, 14);

  // 7) R2 regression M2: shared memo='lorebook' cards reordered or new leading card inserted
  const lbA = usr('Shared lorebook card ALPHA ' + 'a'.repeat(120), { memo: 'lorebook', cachePoint: true });
  const lbB = usr('Shared lorebook card BETA ' + 'b'.repeat(120), { memo: 'lorebook' });
  const lbC = usr('Shared lorebook card GAMMA ' + 'c'.repeat(120), { memo: 'lorebook' });
  const lbX = usr('Shared lorebook card NEW_X ' + 'x'.repeat(120), { memo: 'lorebook' });
  const lbInterior = [lbA, lbB, lbC, ...Array.from({ length: 10 }, (_, i) => usr(`LB filler ${i} ` + 'l'.repeat(80)))];
  const m2Base = await processRequestTurn({
    scopeKey: 'b1-m2',
    currRawMessages: [...pre, usr('L1', { memo: 'm1' }), bot('L1b', { memo: 'm2' }), ...lbInterior, usr('L2', { memo: 'm3' }), ...post],
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'L2'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 520_000,
  });
  assert.equal(countStamped(m2Base.messages), 1);
  // First perform an unchanged flush so subsequent turns are non-sliding with reconciled leading cards
  const m2Flush = await processRequestTurn({
    scopeKey: 'b1-m2',
    currRawMessages: [...pre, ...lbInterior, usr('L3', { memo: 'm5' }), ...post],
    prevScopeState: m2Base.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'L3'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 525_000,
  });
  assert.notEqual(m2Flush.reason, 'cache_breakpoint_changed');
  assert.equal(m2Flush.nextScopeState.reconciledRawPreChatEnd, 13);
  assert.equal(
    m2Flush.messages.some((m) => m.content === lbA.content && m.cachePoint === true),
    true,
    'unchanged flush must keep cachePoint on ALPHA'
  );
  const m2AppendSeq = [
    usr('L3', { memo: 'm5' }),
    bot('L3b', { memo: 'm5b' }),
    usr('L4', { memo: 'm6' }),
    ...post,
  ];
  // (a) Non-sliding reorder after unchanged flush: [lbB, lbA(stamped), lbC]
  const m2Reordered = await processRequestTurn({
    scopeKey: 'b1-m2',
    currRawMessages: [...pre, lbB, lbA, lbC, ...lbInterior.slice(3), ...m2AppendSeq],
    prevScopeState: structuredClone(m2Flush.nextScopeState),
    chatMessageIds: new Set(ids3),
    chatMeta: mkChatMeta(ids3, 'L4'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 530_000,
  });
  assert.notEqual(m2Reordered.reason, 'cache_breakpoint_changed');
  assert.equal(countStamped(m2Reordered.messages), 1);
  assert.equal(
    m2Reordered.messages.some((m) => m.content === lbA.content && m.cachePoint === true),
    true,
    'non-sliding reordered shared-memo card ALPHA must keep its cachePoint'
  );
  assert.equal(
    m2Reordered.messages.some((m) => m.content === lbB.content && m.cachePoint === true),
    false,
    'unstamped shared-memo card BETA must NOT steal cachePoint'
  );
  // (b) Non-sliding newly inserted leading shared-memo card after unchanged flush: [lbX, lbA(stamped), lbB, lbC]
  const m2Inserted = await processRequestTurn({
    scopeKey: 'b1-m2',
    currRawMessages: [...pre, lbX, lbA, lbB, lbC, ...lbInterior.slice(3), ...m2AppendSeq],
    prevScopeState: structuredClone(m2Flush.nextScopeState),
    chatMessageIds: new Set(ids3),
    chatMeta: mkChatMeta(ids3, 'L4'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 540_000,
  });
  assert.notEqual(m2Inserted.reason, 'cache_breakpoint_changed');
  assert.equal(countStamped(m2Inserted.messages), 1);
  assert.equal(
    m2Inserted.messages.some((m) => m.content === lbA.content && m.cachePoint === true),
    true,
    'shared-memo card ALPHA must keep its cachePoint when lbX is inserted ahead'
  );
  assert.equal(
    m2Inserted.messages.some((m) => m.content === lbX.content && m.cachePoint === true),
    false,
    'newly inserted shared-memo card lbX must NOT steal cachePoint'
  );

  // 8) R2 regression M3: TTL reset + 2 new genuine pre-chat system cards keeps Lore 9 as role='system'
  const lore9A = sys('Lore 9 extra card A ' + 'q'.repeat(120));
  const lore9B = sys('Lore 9 extra card B ' + 'w'.repeat(120));
  const prePlus2 = [...pre2.slice(0, -1), lore9A, lore9B, pre2.at(-1)];
  const rawM3 = [...prePlus2, ...interior, usr('Turn 4 active after flush', { memo: 'm5' }), ...post];
  const m3Res = await processRequestTurn({
    scopeKey: 'b1-m3',
    currRawMessages: rawM3,
    prevScopeState: t2.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 30_000 + 7_200_000,
  });
  assert.equal(m3Res.outcome, 'auto_rebase');
  assert.equal(m3Res.reason, 'implicit_ttl_expired');
  assert.equal(m3Res.nextScopeState.reconciledRawPreChatEnd, 15);
  assert.equal(
    m3Res.nextScopeState.frozenPreChat.some((m) => m.content.includes('Lore 9 extra card A') && m.role === 'system'),
    true,
    'Lore 9 extra card A must remain in frozenPreChat with role=system'
  );
  assert.equal(
    m3Res.nextScopeState.frozenPreChat.some((m) => m.content.includes('Lore 9 extra card B') && m.role === 'system'),
    true,
    'Lore 9 extra card B must remain in frozenPreChat with role=system'
  );
  assert.equal(countStamped(m3Res.messages), 2);

  // 9) R2 regression m1: early routine resets & TTL -> changed-footer baseline_turn_rerolled preserve split & pins
  const isoLorebook = [
    {
      key: 'location',
      comment: 'Location',
      content: 'A neighboring district not active in the current scene. '.repeat(4),
      alwaysActive: false,
    },
  ];
  const iso0 = await processRequestTurn({
    scopeKey: 'b1-m1-iso',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(ids0),
    chatMeta: mkChatMeta(ids0, 'Turn 2 user'),
    lorebookEntries: isoLorebook,
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 600_000,
  });
  const iso1 = await processRequestTurn({
    scopeKey: 'b1-m1-iso',
    currRawMessages: raw1,
    prevScopeState: iso0.nextScopeState,
    chatMessageIds: new Set(ids1),
    chatMeta: mkChatMeta(ids1, 'Turn 3 user'),
    lorebookEntries: isoLorebook,
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 610_000,
  });
  const iso2 = await processRequestTurn({
    scopeKey: 'b1-m1-iso',
    currRawMessages: raw2,
    prevScopeState: iso1.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    lorebookEntries: isoLorebook,
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 620_000,
  });
  assert.equal(iso2.nextScopeState.reconciledRawPreChatEnd, 13);

  for (const [label, overrideSettings, expectedReason] of [
    ['tail_opt_off', { ...baseSettings, tailOptimizationEnabled: false }, 'tail_optimization_toggled'],
    ['promo_off', { ...baseSettings, preChatSystemPromotion: 'off', hoistSystemPreChat: false }, 'promotion_mode_changed'],
    ['insert_pos', { ...baseSettings, insertPosition: 'after_last_user' }, 'insert_position_changed'],
    ['dyn_lb_toggle', { ...baseSettings, dynamicLorebookIsolation: false }, 'dynamic_lorebook_toggled'],
  ]) {
    const rEarly = await processRequestTurn({
      scopeKey: `b1-m1-early-${label}`,
      currRawMessages: raw2,
      prevScopeState: structuredClone(iso2.nextScopeState),
      chatMessageIds: new Set(ids2),
      chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
      lorebookEntries: isoLorebook,
      settings: overrideSettings,
      apiKey,
      evaluateJevFn: jevRelocate,
      evaluateTailLayoutFn: jevTailLayout,
      nowMs: 630_000,
    });
    assert.equal(rEarly.outcome, 'auto_rebase', `${label} must trigger auto_rebase`);
    assert.equal(rEarly.reason, expectedReason, `${label} must hit ${expectedReason}`);
    assert.equal(rEarly.nextScopeState.reconciledRawPreChatEnd, 13, `${label} must preserve reconciledRawPreChatEnd=13`);
    assert.equal(countStamped(rEarly.messages), 2, `${label} must preserve both interior pins`);
  }

  // TTL reset -> immediately followed by baseline_turn_rerolled (changed footer)
  const ttlBaseline = await processRequestTurn({
    scopeKey: 'b1-m1-reroll',
    currRawMessages: raw2,
    prevScopeState: t1.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 20_000 + 7_200_000,
  });
  assert.equal(ttlBaseline.outcome, 'auto_rebase');
  assert.equal(ttlBaseline.nextScopeState.reconciledRawPreChatEnd, 13);
  const raw2RerollFooter = [
    ...raw2.slice(0, -1),
    usr('Active footer rule changed for baseline reroll ' + 'z'.repeat(40)),
  ];
  const baseReroll = await processRequestTurn({
    scopeKey: 'b1-m1-reroll',
    currRawMessages: raw2RerollFooter,
    prevScopeState: ttlBaseline.nextScopeState,
    chatMessageIds: new Set(ids2),
    chatMeta: mkChatMeta(ids2, 'Turn 4 active after flush'),
    settings: baseSettings,
    apiKey,
    evaluateJevFn: jevRelocate,
    evaluateTailLayoutFn: jevTailLayout,
    nowMs: 25_000 + 7_200_000,
  });
  assert.equal(baseReroll.reason, 'baseline_turn_rerolled');
  assert.equal(baseReroll.nextScopeState.reconciledRawPreChatEnd, 13);
  assert.equal(countStamped(baseReroll.messages), 2);
});

test('A3(a) e2e: mixed relocate+ignore under same <Inventory> tag preserves live gold balance through Turn 4 and Turn 5', async () => {
  const sequences = [
    { name: 'seq1', pairs: [[100, 1], [200, 2], [300, 3], [300, 4], [400, 4]], expectMixedTurns: [2, 3] },
    { name: 'seq2', pairs: [[100, 1], [200, 1], [200, 2], [200, 3], [400, 3]], expectMixedTurns: [] },
  ];

  for (const { name, pairs, expectMixedTurns } of sequences) {
    let state = null;
    for (let turn = 1; turn <= pairs.length; turn++) {
      const [gold, refresh] = pairs[turn - 1];
      const ids = new Set(Array.from({ length: turn }, (_, i) => `m${i + 1}`));
      const raw = [
        { role: 'system', content: 'World rules and lore. '.repeat(120) },
        {
          role: 'system',
          content: `<Inventory>\nGold: ${gold}\nCompass: equipped\nRefresh: 12:0${refresh}\n</Inventory>`,
        },
        ...Array.from({ length: turn - 1 }, (_, i) => [
          { role: 'user', content: `Turn ${i + 1}`, memo: `m${i + 1}` },
          { role: 'assistant', content: `Reply ${i + 1}`, memo: `a${i + 1}` },
        ]).flat(),
        { role: 'user', content: `Turn ${turn}`, memo: `m${turn}` },
      ];
      for (let i = 1; i < turn; i++) ids.add(`a${i}`);
      const seenHunkCounts = [];
      const jev = async ({ hunks }) => {
        seenHunkCounts.push(hunks.length);
        return {
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: (h.afterText || '').includes('Gold:') ? 'relocate_to_tail' : 'ignore_keep_frozen',
            boundaryLevel: 'L0_line',
            sourceCategory: 'status_tracker',
            actionConfidence: 0.92,
            boundaryConfidence: 0.92,
            sourceConfidence: 0.92,
            contradictionProb: 0.1,
          })),
          usage: { inputTokens: 50, costUsd: 0 },
          latencyMs: 20,
        };
      };
      const res = await processRequestTurn({
        scopeKey: `a3-e2e-${name}`,
        currRawMessages: raw,
        prevScopeState: state,
        chatMessageIds: ids,
        settings: { ...DEFAULT_SETTINGS, enabled: true, blueprintReuseEnabled: true, apiProvider: 'openrouter' },
        apiKey: 'sk-or-v1-a3e2ekey1234567890',
        evaluateJevFn: jev,
        nowMs: turn * 10_000,
      });
      state = res.nextScopeState;
      if (expectMixedTurns.includes(turn)) {
        assert.deepEqual(seenHunkCounts, [2], `${name} turn ${turn} must evaluate 2 separate hunks`);
      }
      if (turn === 5) {
        const joined = res.messages.map((m) => String(m.content || '')).join('\n');
        assert.ok(joined.includes(`Gold: ${gold}`), `${name} Turn 5 must still include live Gold: ${gold}`);
      }
    }
  }
});

test('A4: sliding-window assembly preserves rescued and disambiguated anon#N anchor positions across insert modes', async () => {
  const ids = new Set(Array.from({ length: 12 }, (_, i) => `m${i}`));
  const jev = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'status_tracker',
      actionConfidence: 0.92,
      boundaryConfidence: 0.92,
      sourceConfidence: 0.92,
    })),
    usage: { inputTokens: 30, costUsd: 0 },
    latencyMs: 15,
  });
  const m = (n, anon = false) => ({
    role: n % 2 ? 'assistant' : 'user',
    ...(anon ? { removable: true } : { memo: `m${n}` }),
    content: n % 2 ? `assistant ${n}` : 'go next',
  });
  const pre = (t) => [
    { role: 'system', content: 'World setting. '.repeat(150) },
    { role: 'system', content: `<TurnMeta>\nDay: ${t}\n</TurnMeta>` },
  ];

  for (const insertPosition of ['before_last_user', 'append_last_user', 'after_last_user']) {
    for (const kind of ['rescued', 'repeated']) {
      const anon = kind === 'repeated';
      const chatMeta = { lastActiveUserData: 'go next', lastActiveUserChatId: 'm6' };
      const settings = {
        ...DEFAULT_SETTINGS,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition,
      };
      const r1 = await processRequestTurn({
        scopeKey: `a4-${insertPosition}-${kind}`,
        currRawMessages: [...pre(1), m(1), m(2, anon), m(3), m(4, anon)],
        prevScopeState: null,
        chatMessageIds: ids,
        chatMeta: null,
        settings,
        apiKey: 'sk-or-v1-a4testkey1234567890',
        evaluateJevFn: jev,
        nowMs: 1000,
      });
      const activeUserMsg =
        kind === 'rescued'
          ? { role: 'user', content: 'go next' }
          : m(6, true);
      const curr = [...pre(2), m(3), m(4, anon), m(5), activeUserMsg];
      const r2 = await processRequestTurn({
        scopeKey: `a4-${insertPosition}-${kind}`,
        currRawMessages: curr,
        prevScopeState: r1.nextScopeState,
        chatMessageIds: ids,
        chatMeta,
        settings,
        apiKey: 'sk-or-v1-a4testkey1234567890',
        evaluateJevFn: jev,
        nowMs: 2000,
      });
      assert.equal(r2.reason, 'jev_relocated_sliding_window');
      const deltaIndices = r2.messages
        .map((msg, idx) => (msg.name === DELTA_MSG_NAME ? idx : -1))
        .filter((idx) => idx >= 0);
      const lastUserIdx = r2.messages.map((msg) => msg.role).lastIndexOf('user');
      if (insertPosition === 'before_last_user') {
        assert.equal(deltaIndices.length, 1, `${kind}/${insertPosition}: expected single delta`);
        assert.equal(r2.messages.at(-1).content, 'go next', `${kind}/before_last_user: active user must stay last`);
        assert.equal(deltaIndices[0], lastUserIdx - 1, `${kind}/before_last_user: delta must sit immediately before active user`);
      } else if (insertPosition === 'append_last_user') {
        assert.equal(deltaIndices.length, 0, `${kind}/append_last_user: delta must merge into active user`);
        assert.ok(String(r2.messages[lastUserIdx].content).includes('Day: 2'), `${kind}/append_last_user: merged delta expected`);
      } else {
        assert.equal(deltaIndices.length, 1, `${kind}/after_last_user: expected single delta`);
        assert.equal(deltaIndices[0], r2.messages.length - 1, `${kind}/after_last_user: delta must sit after active user`);
      }
    }
  }
});

test('A4-M2: sliding repeated anon user turns preserve chronological delta order (Day 2 -> Day 3) across all insert modes', async () => {
  const ids = new Set(Array.from({ length: 20 }, (_, i) => `m${i}`));
  const jev = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      boundaryLevel: h.candidates?.[0]?.level || 'L0_line',
      sourceCategory: 'status_tracker',
      actionConfidence: 0.92,
      boundaryConfidence: 0.92,
      sourceConfidence: 0.92,
    })),
    usage: { inputTokens: 30, costUsd: 0 },
    latencyMs: 15,
  });
  const m = (n) => ({
    role: n % 2 ? 'assistant' : 'user',
    ...(n % 2 ? { memo: `m${n}` } : { removable: true }),
    content: n % 2 ? `assistant ${n}` : 'go next',
  });
  const pre = (day) => [
    { role: 'system', content: 'World setting. '.repeat(150) },
    { role: 'system', content: `<TurnMeta>\nDay: ${day}\n</TurnMeta>` },
  ];

  for (const insertPosition of ['before_last_user', 'append_last_user', 'after_last_user']) {
    const settings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition,
    };
    const r1 = await processRequestTurn({
      scopeKey: `a4-m2-${insertPosition}`,
      currRawMessages: [...pre(1), m(1), m(2)],
      prevScopeState: null,
      chatMessageIds: ids,
      settings,
      apiKey: 'sk-or-v1-a4m2key1234567890',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `a4-m2-${insertPosition}`,
      currRawMessages: [...pre(2), m(1), m(2), m(3), m(4)],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: ids,
      settings,
      apiKey: 'sk-or-v1-a4m2key1234567890',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    assert.equal(r2.outcome, 'relocated', insertPosition);
    const r3 = await processRequestTurn({
      scopeKey: `a4-m2-${insertPosition}`,
      currRawMessages: [...pre(3), m(1), m(2), m(3), m(4), m(5), m(6)],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: ids,
      settings,
      apiKey: 'sk-or-v1-a4m2key1234567890',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    assert.equal(r3.outcome, 'relocated', insertPosition);
    const r4 = await processRequestTurn({
      scopeKey: `a4-m2-${insertPosition}`,
      currRawMessages: [...pre(3), m(3), m(4), m(5), m(6), m(7), m(8)],
      prevScopeState: r3.nextScopeState,
      chatMessageIds: ids,
      settings,
      apiKey: 'sk-or-v1-a4m2key1234567890',
      evaluateJevFn: jev,
      nowMs: 4000,
    });
    assert.equal(r4.reason, 'sliding_window_prechat_match', insertPosition);
    const joined = r4.messages.map((msg) => String(msg.content || '')).join('\n');
    const idx2 = joined.indexOf('Day: 2');
    const idx3 = joined.indexOf('Day: 3');
    assert.ok(idx2 >= 0, `${insertPosition}: Day 2 must remain emitted`);
    assert.ok(idx3 >= 0, `${insertPosition}: Day 3 must remain emitted`);
    assert.ok(idx2 < idx3, `${insertPosition}: Day 2 must precede Day 3 (got ${idx2} vs ${idx3})`);
  }
});









