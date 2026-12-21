import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { extractPrefixDiff } from '../src/diff.js';
import {
  MAX_TURN_HISTORY,
  computeSlotKey,
  createTurnHistoryEntry,
  nextTurnSeq,
  appendTurnHistory,
  buildThreeTurnProfile,
  createEmptyBlueprint,
  matchHunksAgainstBlueprint,
  updateBlueprint,
} from '../src/profiler.js';

test('a learned L1 is re-evaluated when a growing paragraph loses that boundary', () => {
  const diff = (size) => {
    const raw = (value) => [
      { role: 'system', content: 'x'.repeat(size) + '\n' + value + '\n\nend' },
      { role: 'user', memo: 'u', content: 'go' },
    ];
    return extractPrefixDiff(raw('old'), raw('new'), { chatMessageIds: new Set(['u']) }).hunks;
  };
  const small = diff(3000);
  const large = diff(12000);
  const bp = createEmptyBlueprint();
  assert.equal(computeSlotKey(small[0]), computeSlotKey(large[0]));
  bp.slots[computeSlotKey(small[0])] = {
    action: 'relocate_to_tail',
    boundaryLevel: 'L1_paragraph',
    confidence: 0.9,
    learnedFromTurns: 3,
  };
  assert.equal(matchHunksAgainstBlueprint(small, bp, DEFAULT_SETTINGS).reusedDecisionsByIndex.size, 1);
  assert.equal(matchHunksAgainstBlueprint(large, bp, DEFAULT_SETTINGS).hunksNeedingJev.length, 1);
});

test('3-turn rolling history ring buffer caps at 3 entries with monotonic turnSeq', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  let history = [];
  for (let i = 1; i <= 5; i++) {
    const raw = [
      { role: 'system', content: 'Static system rules' },
      { role: 'user', memo: 'u1', content: `Turn ${i}` },
    ];
    const seq = nextTurnSeq(history);
    assert.equal(seq, i);
    const entry = createTurnHistoryEntry({
      currRawMessages: raw,
      chatMessageIds: chatIds,
      turnSeq: seq,
      nowMs: i * 1000,
    });
    history = appendTurnHistory(history, entry);
  }
  assert.equal(history.length, MAX_TURN_HISTORY);
  assert.deepEqual(
    history.map((h) => h.turnSeq),
    [3, 4, 5]
  );
});

test('buildThreeTurnProfile compresses consecutive static segments and flags habitual volatile slots', () => {
  const chatIds = new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  const makePrompt = (day, chatSlice) => [
    { role: 'system', content: 'Static #1 policy prompt' },
    { role: 'user', content: 'Static #2 OOC rules' },
    { role: 'user', content: 'Static #3 world lorebook' },
    { role: 'user', content: `Character sheet\n<TurnMeta>\nDay: ${day}\n</TurnMeta>\nFooter.` },
    ...chatSlice,
  ];

  const t1 = makePrompt(1, [
    { role: 'assistant', memo: 'm1', content: 'A1' },
    { role: 'user', memo: 'm2', content: 'U1' },
  ]);
  const t2 = makePrompt(2, [
    { role: 'assistant', memo: 'm1', content: 'A1' },
    { role: 'user', memo: 'm2', content: 'U1' },
    { role: 'assistant', memo: 'm3', content: 'A2' },
    { role: 'user', memo: 'm4', content: 'U2' },
  ]);
  const t3 = makePrompt(3, [
    { role: 'assistant', memo: 'm3', content: 'A2' },
    { role: 'user', memo: 'm4', content: 'U2' },
    { role: 'assistant', memo: 'm5', content: 'A3' },
    { role: 'user', memo: 'm6', content: 'U3' },
  ]);

  const h1 = appendTurnHistory(
    [],
    createTurnHistoryEntry({ currRawMessages: t1, chatMessageIds: chatIds, turnSeq: 1, nowMs: 1000 })
  );

  const diff2 = extractPrefixDiff(t1, t2, { chatMessageIds: chatIds });
  const prof2 = buildThreeTurnProfile({
    prevTurnHistory: h1,
    currRawMessages: t2,
    chatMessageIds: chatIds,
    diffSummary: diff2,
    slidingWindow: false,
    nowMs: 2000,
  });
  assert.equal(prof2.windowTurns, 2);
  assert.equal(prof2.chatWindowPattern, 'growing');

  const diff3 = extractPrefixDiff(t2, t3, {
    chatMessageIds: chatIds,
    frontTrimmedIds: new Set(['m1', 'm2']),
  });
  const prof3 = buildThreeTurnProfile({
    prevTurnHistory: prof2.nextTurnHistory,
    currRawMessages: t3,
    chatMessageIds: chatIds,
    diffSummary: diff3,
    slidingWindow: true,
    nowMs: 3000,
  });

  assert.equal(prof3.windowTurns, 3);
  assert.equal(prof3.chatWindowPattern, 'sliding_window');
  // Segments #1..#3 should be compressed into a single stable_3of3 run
  assert.equal(prof3.stabilityMap[0].range, '#1..#3');
  assert.equal(prof3.stabilityMap[0].status, 'stable_3of3');
  assert.equal(prof3.stabilityMap[0].segments, 3);
  // Segment #4 mutated every turn (2 transitions across 3 turns)
  assert.equal(prof3.stabilityMap[1].range, '#4');
  assert.equal(prof3.stabilityMap[1].status, 'mutated_every_turn_2of2');
  // Chat tail marked as sliding_chat_window
  assert.equal(prof3.stabilityMap[2].status, 'sliding_chat_window');

  const h0 = diff3.hunks[0];
  assert.ok(h0);
  const traj = prof3.hunkTrajectories[h0.id];
  assert.equal(traj.isHabitualVolatile, true);
  assert.equal(traj.observedInRecentTurns, 2);
  assert.equal(traj.recentTransitions.length, 2);
});

test('matchHunksAgainstBlueprint enforces 3-turn confirmation, anomaly size guard, and boundary check', () => {
  const hunk = {
    id: 'h0',
    role: 'user',
    messageIndex: 3,
    changeKind: 'modified',
    beforeText: 'Day: 2',
    afterText: 'Day: 3',
    prefixShare: 0.01,
    hints: { enclosingTag: 'TurnMeta', positionLabel: 'User #4' },
    candidates: [
      { level: 'L0_line', text: 'Day: 3' },
      { level: 'L2_section', text: '<TurnMeta>\nDay: 3\n</TurnMeta>' },
    ],
  };

  const slotKey = computeSlotKey(hunk);
  assert.equal(slotKey, 'user:3:<TurnMeta>');

  const dec = {
    hunkId: 'h0',
    action: 'relocate_to_tail',
    actionConfidence: 0.94,
    boundaryLevel: 'L2_section',
    boundaryConfidence: 0.91,
    sourceCategory: 'status_tracker',
    sourceConfidence: 0.95,
    contradictionProb: 0.15,
    strongOverrideWarning: false,
    priorityScore: 1.7,
  };

  // After 2 turns only -> NOT yet confirmed, still needs Jev on Turn 3
  const bp2 = updateBlueprint({
    prevBlueprint: createEmptyBlueprint('ep1'),
    epochId: 'ep1',
    hunks: [hunk],
    decisions: [dec],
    windowTurns: 2,
    resolvedModel: 'typesafe/jev-1.14',
    nowMs: 2000,
  });
  const m2 = matchHunksAgainstBlueprint([hunk], bp2, DEFAULT_SETTINGS);
  assert.equal(m2.reusedDecisionsByIndex.size, 0);
  assert.equal(m2.hunksNeedingJev.length, 1);

  // After 3 turns -> confirmed! Turn 4 matches with 0 Jev calls
  const bp3 = updateBlueprint({
    prevBlueprint: bp2,
    epochId: 'ep1',
    hunks: [hunk],
    decisions: [dec],
    windowTurns: 3,
    resolvedModel: 'typesafe/jev-1.14',
    nowMs: 3000,
  });
  const m4 = matchHunksAgainstBlueprint([hunk], bp3, DEFAULT_SETTINGS);
  assert.equal(m4.reusedDecisionsByIndex.size, 1);
  assert.equal(m4.hunksNeedingJev.length, 0);
  assert.equal(m4.reusedDecisionsByIndex.get(0).fromBlueprint, true);
  assert.equal(m4.reusedDecisionsByIndex.get(0).boundaryLevel, 'L2_section');

  // Re-updating blueprint with reused decision increments hitCount
  const bp4 = updateBlueprint({
    prevBlueprint: bp3,
    epochId: 'ep1',
    hunks: [hunk],
    decisions: [m4.reusedDecisionsByIndex.get(0)],
    windowTurns: 3,
    resolvedModel: '',
    nowMs: 4000,
  });
  assert.equal(bp4.slots[slotKey].hitCount, 1);

  // Disabled setting forces Jev
  const mDisabled = matchHunksAgainstBlueprint([hunk], bp3, {
    ...DEFAULT_SETTINGS,
    blueprintReuseEnabled: false,
  });
  assert.equal(mDisabled.reusedDecisionsByIndex.size, 0);
  assert.equal(mDisabled.hunksNeedingJev.length, 1);

  // Anomaly guard: sudden huge size explosion (>4x typical + high prefixShare) forces Jev re-check
  const explodedHunk = {
    ...hunk,
    afterText: 'X'.repeat(2000),
    prefixShare: 0.2,
  };
  const mExploded = matchHunksAgainstBlueprint([explodedHunk], bp3, DEFAULT_SETTINGS);
  assert.equal(mExploded.reusedDecisionsByIndex.size, 0);
  assert.equal(mExploded.hunksNeedingJev.length, 1);

  // Boundary guard: missing learned L2_section forces Jev re-check
  const missingBoundaryHunk = {
    ...hunk,
    candidates: [{ level: 'L0_line', text: 'Day: 4' }],
  };
  const mMissing = matchHunksAgainstBlueprint([missingBoundaryHunk], bp3, DEFAULT_SETTINGS);
  assert.equal(mMissing.reusedDecisionsByIndex.size, 0);
  assert.equal(mMissing.hunksNeedingJev.length, 1);
});

test('v0.6.5-B5: blueprint confirmation counts distinct turns per slot', () => {
  const chatMessageIds = new Set(['u1']);
  const prompt = (turn) => [
    {
      role: 'system',
      content: [
        '<Time>', 'Day: ' + Math.min(turn, 3), '</Time>',
        ...(turn < 4
          ? ['<Shop>', 'Coins: 3', 'Compass', 'Maps: 1', 'Torch', 'Keys: 1', '</Shop>']
          : ['<Inventory>', 'Coins: ' + turn, 'Compass', 'Maps: 2', 'Torch', 'Keys: 0', '</Inventory>']),
      ].join('\n'),
    },
    { role: 'user', memo: 'u1', content: 'Start' },
  ];
  let history = [createTurnHistoryEntry({ currRawMessages: prompt(1), chatMessageIds })];
  let bp = createEmptyBlueprint('b5');
  for (const [turn, hits, learned] of [
    [2, 1, 2], [3, 2, 3], // Time already existed on Turn 1.
    [4, 1, 1], [5, 2, 2], [6, 3, 3], // Inventory first appears on Turn 4.
  ]) {
    const currRawMessages = prompt(turn);
    const diffSummary = extractPrefixDiff(prompt(turn - 1), currRawMessages, { chatMessageIds });
    const { hunks } = diffSummary;
    const profile = buildThreeTurnProfile({
      prevTurnHistory: history, currRawMessages, chatMessageIds, diffSummary,
    });
    history = profile.nextTurnHistory;
    const { windowTurns, hunkTrajectories } = profile;
    assert.equal(windowTurns, Math.min(3, turn));
    assert.equal(hunks.length, turn === 4 ? 3 : 1);
    const key = turn < 4 ? 'system:0:<Time>' : 'system:0:<Inventory>';
    for (const h of hunks) {
      assert.equal(computeSlotKey(h), key);
      assert.equal(hunkTrajectories[h.id].observedInRecentTurns, hits);
      assert.equal(hunkTrajectories[h.id].isHabitualVolatile, hits >= 2);
    }
    const match = matchHunksAgainstBlueprint(hunks, bp, DEFAULT_SETTINGS);
    assert.equal(match.hunksNeedingJev.length, hunks.length);
    bp = updateBlueprint({
      prevBlueprint: bp, windowTurns, hunkTrajectories, hunks,
      decisions: hunks.map(() => ({
        action: 'relocate_to_tail', actionConfidence: 0.95, boundaryLevel: 'L2_section',
      })),
    });
    assert.equal(bp.slots[key].learnedFromTurns, learned);
    const next = matchHunksAgainstBlueprint([hunks[0]], bp, DEFAULT_SETTINGS);
    assert.equal(next.reusedDecisionsByIndex.size, learned === 3 ? 1 : 0);
  }
});

test('v0.7.0-H5+H6: computeSlotKey uses shifted-<offset> and :removed suffix, and blueprint guards isRemoved/legacy ignore_keep_frozen', () => {
  // H5: positive integer shiftedPrefixTailOffset overrides messageIndex
  assert.equal(
    computeSlotKey({
      role: 'user',
      messageIndex: 19,
      shiftedPrefixTailOffset: 3,
      changeKind: 'modified',
      hints: { enclosingTag: 'Memory' },
    }),
    'user:shifted-3:<Memory>'
  );
  // Zero/negative/non-integer falls back to messageIndex
  assert.equal(
    computeSlotKey({ role: 'user', messageIndex: 5, shiftedPrefixTailOffset: 0, changeKind: 'modified', hints: {} }),
    'user:5:body'
  );

  // H6: :removed suffix appended when anchor !== 'removed', not doubled when anchor === 'removed'
  const removedLore = {
    id: 'r1',
    role: 'system',
    messageIndex: 2,
    changeKind: 'removed',
    beforeText: 'Lore entry',
    afterText: '',
    prefixShare: 0.02,
    hints: { matchedLorebook: 'DragonLore' },
    candidates: [],
  };
  const addedLore = {
    ...removedLore,
    id: 'a1',
    changeKind: 'added',
    beforeText: '',
    afterText: 'Lore entry',
    candidates: [{ level: 'L4_message', text: 'Lore entry' }],
  };
  const removedPlain = {
    ...removedLore,
    id: 'r2',
    hints: {},
  };
  assert.equal(computeSlotKey(removedLore), 'system:2:DragonLore:removed');
  assert.equal(computeSlotKey(addedLore), 'system:2:DragonLore');
  assert.equal(computeSlotKey(removedPlain), 'system:2:removed');

  // updateBlueprint saves isRemoved accurately
  const bp = updateBlueprint({
    prevBlueprint: createEmptyBlueprint('h6'),
    epochId: 'h6',
    hunks: [removedLore, addedLore],
    decisions: [
      { action: 'ignore_keep_frozen', actionConfidence: 0.95, boundaryLevel: 'L4_message' },
      { action: 'relocate_to_tail', actionConfidence: 0.95, boundaryLevel: 'L4_message' },
    ],
    windowTurns: 3,
    hunkTrajectories: { r1: { observedInRecentTurns: 3 }, a1: { observedInRecentTurns: 3 } },
  });
  assert.equal(bp.slots['system:2:DragonLore:removed'].isRemoved, true);
  assert.equal(bp.slots['system:2:DragonLore'].isRemoved, false);

  // Explicit isRemoved mismatch rejects reuse even if placed under the same key
  const mismatchedBp = createEmptyBlueprint('h6-mismatch');
  mismatchedBp.slots['system:2:DragonLore'] = {
    action: 'ignore_keep_frozen',
    boundaryLevel: 'L4_message',
    confidence: 0.95,
    learnedFromTurns: 3,
    isRemoved: true,
  };
  assert.equal(matchHunksAgainstBlueprint([addedLore], mismatchedBp, DEFAULT_SETTINGS).hunksNeedingJev.length, 1);

  // Legacy v0.6.19 blueprint (isRemoved undefined + ignore_keep_frozen) must NOT suppress non-removed hunk
  const legacyBp = createEmptyBlueprint('h6-legacy');
  legacyBp.slots['system:2:DragonLore'] = {
    action: 'ignore_keep_frozen',
    boundaryLevel: 'L4_message',
    confidence: 0.95,
    learnedFromTurns: 3,
  };
  legacyBp.slots['system:2:removed'] = {
    action: 'ignore_keep_frozen',
    boundaryLevel: 'L4_message',
    confidence: 0.95,
    learnedFromTurns: 3,
  };
  const mLegacyAdded = matchHunksAgainstBlueprint([addedLore], legacyBp, DEFAULT_SETTINGS);
  assert.equal(mLegacyAdded.reusedDecisionsByIndex.size, 0);
  assert.equal(mLegacyAdded.hunksNeedingJev.length, 1);

  const mLegacyRemoved = matchHunksAgainstBlueprint([removedPlain], legacyBp, DEFAULT_SETTINGS);
  assert.equal(mLegacyRemoved.reusedDecisionsByIndex.size, 1);
  assert.equal(mLegacyRemoved.hunksNeedingJev.length, 0);
});
