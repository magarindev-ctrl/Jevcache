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

test('A3: same-slot multi-hunk aggregation prevents ignore overwrites, invalidates conflicts, and guards ignore size drift', () => {
  const mkHunk = (id, delta = 'Gold: 100', overrides = {}) => ({
    id,
    changeKind: 'modified',
    messageIndex: 1,
    role: 'system',
    hints: { enclosingTag: 'Inventory' },
    prefixShare: 0.002,
    beforeText: 'old',
    afterText: delta,
    candidates: [{ level: 'L0_line', text: delta }],
    ...overrides,
  });
  const h1 = mkHunk('inv_0', 'Gold: 200');
  const h2 = mkHunk('inv_1', 'Refreshed: 12:01');
  const trajs = {
    inv_0: { observedInRecentTurns: 3 },
    inv_1: { observedInRecentTurns: 3 },
  };
  const slotKey = computeSlotKey(h1);
  assert.equal(slotKey, computeSlotKey(h2));

  // Mixed [relocate_to_tail, ignore_keep_frozen] in both orders must NOT persist ignore or relocate
  for (const decs of [
    [
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.92 },
      { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
    ],
    [
      { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.92 },
    ],
  ]) {
    const bp = updateBlueprint({
      prevBlueprint: createEmptyBlueprint('a3-mix'),
      epochId: 'a3-mix',
      hunks: [h1, h2],
      decisions: decs,
      windowTurns: 3,
      hunkTrajectories: trajs,
    });
    assert.equal(bp.slots[slotKey], undefined, 'mixed same-slot decisions must not persist a rule');
  }

  // Conflicting mixed evidence invalidates an existing confirmed ignore rule
  const confirmedIgnoreBp = createEmptyBlueprint('a3-inv');
  confirmedIgnoreBp.slots[slotKey] = {
    slotKey,
    action: 'ignore_keep_frozen',
    boundaryLevel: 'L0_line',
    sourceCategory: 'status_tracker',
    confidence: 0.95,
    learnedFromTurns: 3,
    isRemoved: false,
    typicalDeltaChars: 40,
    hitCount: 2,
    lastSeenAtMs: 1000,
  };
  // Legacy persisted ignore rule with >1 current-turn hunks in same slot must force Jev re-eval
  const legacyMatch = matchHunksAgainstBlueprint([h1, h2], confirmedIgnoreBp, DEFAULT_SETTINGS);
  assert.equal(legacyMatch.reusedDecisionsByIndex.size, 0);
  assert.equal(legacyMatch.hunksNeedingJev.length, 2);

  const invalidated = updateBlueprint({
    prevBlueprint: confirmedIgnoreBp,
    epochId: 'a3-inv',
    hunks: [h1, h2],
    decisions: [
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.9 },
      { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
    ],
    windowTurns: 3,
    hunkTrajectories: trajs,
  });
  assert.equal(invalidated.slots[slotKey], undefined);

  // Unanimous multi-hunk group learns once per turn with min confidence and max contradiction
  const unanimous = updateBlueprint({
    prevBlueprint: createEmptyBlueprint('a3-uni'),
    epochId: 'a3-uni',
    hunks: [h1, h2],
    decisions: [
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95, contradictionProb: 0.1 },
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.72, contradictionProb: 0.4 },
    ],
    windowTurns: 2,
    hunkTrajectories: { inv_0: { observedInRecentTurns: 2 }, inv_1: { observedInRecentTurns: 2 } },
  });
  assert.equal(unanimous.slots[slotKey].action, 'relocate_to_tail');
  assert.equal(unanimous.slots[slotKey].confidence, 0.72);
  assert.equal(unanimous.slots[slotKey].contradictionProb, 0.4);
  assert.equal(unanimous.slots[slotKey].learnedFromTurns, 2);

  // Overflow fallback mixed with real Jev must not confirm a rule
  const overflowMixed = updateBlueprint({
    prevBlueprint: createEmptyBlueprint('a3-ovf'),
    epochId: 'a3-ovf',
    hunks: [h1, h2],
    decisions: [
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.9 },
      { action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'other_dynamic', actionConfidence: 0.5, overflowFallback: true },
    ],
    windowTurns: 3,
    hunkTrajectories: trajs,
  });
  assert.equal(overflowMixed.slots[slotKey], undefined);

  // A3(b): ignore_keep_frozen re-verifies on deltaChars > baseline*4 && deltaChars >= 1200,
  // and anomalous reuse does not drift typicalDeltaChars upward
  const bigIgnoreHunk = mkHunk('inv_big', 'x'.repeat(1300), { prefixShare: 0.008 });
  const bigIgnoreMatch = matchHunksAgainstBlueprint([bigIgnoreHunk], confirmedIgnoreBp, DEFAULT_SETTINGS);
  assert.equal(bigIgnoreMatch.reusedDecisionsByIndex.size, 0);
  assert.equal(bigIgnoreMatch.hunksNeedingJev.length, 1);

  const reuseBp = createEmptyBlueprint('a3-drift');
  reuseBp.slots[slotKey] = {
    slotKey,
    action: 'relocate_to_tail',
    boundaryLevel: 'L0_line',
    sourceCategory: 'status_tracker',
    confidence: 0.95,
    learnedFromTurns: 3,
    isRemoved: false,
    typicalDeltaChars: 100,
    hitCount: 0,
    lastSeenAtMs: 1000,
  };
  const afterDrift = updateBlueprint({
    prevBlueprint: reuseBp,
    epochId: 'a3-drift',
    hunks: [mkHunk('inv_d', 'y'.repeat(1500))],
    decisions: [{ action: 'relocate_to_tail', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95, fromBlueprint: true }],
    windowTurns: 4,
    nowMs: 2000,
  });
  assert.equal(afterDrift.slots[slotKey].typicalDeltaChars, 100, 'anomalous reuse must not drift typicalDeltaChars upward');
  assert.equal(afterDrift.slots[slotKey].hitCount, 1);

  // M1: mixed invalidation blocks stale observations from accelerating ignore_keep_frozen confirmation
  const afterMixedIgnore1 = updateBlueprint({
    prevBlueprint: invalidated,
    epochId: 'a3-inv',
    hunks: [h2],
    decisions: [
      { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
    ],
    windowTurns: 3,
    hunkTrajectories: { inv_1: { observedInRecentTurns: 3 } },
    nowMs: 3000,
  });
  assert.equal(afterMixedIgnore1.slots[slotKey].learnedFromTurns, 1);
  assert.equal(afterMixedIgnore1.invalidatedSlots?.[slotKey]?.blockIgnoreReuse, true);
  assert.equal(matchHunksAgainstBlueprint([h2], afterMixedIgnore1, DEFAULT_SETTINGS).reusedDecisionsByIndex.size, 0);

  let afterMixedIgnore = afterMixedIgnore1;
  for (let i = 0; i < 3; i++) {
    afterMixedIgnore = updateBlueprint({
      prevBlueprint: afterMixedIgnore,
      epochId: 'a3-inv',
      hunks: [h2],
      decisions: [
        { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
      ],
      windowTurns: 3,
      hunkTrajectories: { inv_1: { observedInRecentTurns: 3 } },
      nowMs: 4000 + i * 1000,
    });
  }
  assert.ok(afterMixedIgnore.slots[slotKey].learnedFromTurns <= 2);
  assert.equal(matchHunksAgainstBlueprint([h2], afterMixedIgnore, DEFAULT_SETTINGS).reusedDecisionsByIndex.size, 0);

  // M1: rule flip relocate_to_tail -> ignore_keep_frozen stays unconfirmed even with observedInRecentTurns=3
  const flippedToIgnore1 = updateBlueprint({
    prevBlueprint: reuseBp,
    epochId: 'a3-drift',
    hunks: [h2],
    decisions: [
      { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
    ],
    windowTurns: 3,
    hunkTrajectories: { inv_1: { observedInRecentTurns: 3 } },
    nowMs: 3000,
  });
  assert.equal(flippedToIgnore1.slots[slotKey].learnedFromTurns, 1);
  const flippedToIgnore2 = updateBlueprint({
    prevBlueprint: flippedToIgnore1,
    epochId: 'a3-drift',
    hunks: [h2],
    decisions: [
      { action: 'ignore_keep_frozen', boundaryLevel: 'L0_line', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
    ],
    windowTurns: 3,
    hunkTrajectories: { inv_1: { observedInRecentTurns: 3 } },
    nowMs: 4000,
  });
  assert.ok(flippedToIgnore2.slots[slotKey].learnedFromTurns <= 2);
  assert.equal(matchHunksAgainstBlueprint([h2], flippedToIgnore2, DEFAULT_SETTINGS).reusedDecisionsByIndex.size, 0);

  // M1: rule flip within relocate_to_tail (L0_line -> L2_section) re-learns strictly 1 -> 2 -> 3 and clears guard
  const flipBoundaryHunk = mkHunk('inv_b', 'Gold: 300', {
    candidates: [
      { level: 'L0_line', text: 'Gold: 300' },
      { level: 'L2_section', text: '<Inventory>\nGold: 300\n</Inventory>' },
    ],
  });
  let flipBoundaryBp = reuseBp;
  for (const expectedTurns of [1, 2, 3]) {
    flipBoundaryBp = updateBlueprint({
      prevBlueprint: flipBoundaryBp,
      epochId: 'a3-drift',
      hunks: [flipBoundaryHunk],
      decisions: [
        { action: 'relocate_to_tail', boundaryLevel: 'L2_section', sourceCategory: 'status_tracker', actionConfidence: 0.95 },
      ],
      windowTurns: 3,
      hunkTrajectories: { inv_b: { observedInRecentTurns: 3 } },
      nowMs: 5000 + expectedTurns * 1000,
    });
    assert.equal(flipBoundaryBp.slots[slotKey].learnedFromTurns, expectedTurns);
  }
  assert.equal(flipBoundaryBp.invalidatedSlots, undefined);
  assert.equal(matchHunksAgainstBlueprint([flipBoundaryHunk], flipBoundaryBp, DEFAULT_SETTINGS).reusedDecisionsByIndex.size, 1);
});
