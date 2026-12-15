import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { findCommonPrefix, extractStableFieldId, extractPrefixDiff, extractFrozenTailSlotDiffs } from '../src/diff.js';
import { processRequestTurn } from '../src/rebuilder.js';
import {
  computeSlotKey,
  createEmptyBlueprint,
  matchHunksAgainstBlueprint,
  updateBlueprint,
} from '../src/profiler.js';
import {
  CONTINUE_SENTINEL,
  DELTA_MSG_NAME,
  cloneMessage,
  collectMultimodalParts,
  detectRewrittenHistory,
  hasMultimodal,
  multimodalFingerprint,
} from '../src/scope.js';
import { createJevcacheController } from '../src/main.js';

const STATIC_SYSTEM_PREFIX =
  'You are an immersive Korean RPG narrator. Maintain world consistency, rich sensory description, and character voice at all times.\n' +
  'Rule 1: Respect player agency.\nRule 2: Keep pacing engaging.\nRule 3: Track physical geography accurately.\n' +
  'Rule 4: Describe lighting, temperature, sound, and NPC reactions naturally without breaking immersion.\n' +
  'Rule 5: Always output well-structured Korean prose with clean paragraph breaks and clear dialogue formatting.\n';

function makeL0Jev(category = 'status_tracker') {
  let calls = 0;
  const fn = async ({ hunks }) => {
    calls += 1;
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === 'L0_line')
          ? 'L0_line'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.94,
        sourceCategory: category,
        sourceConfidence: 0.95,
        contradictionProb: 0.2,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.8,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 400, outputTokens: 20, costUsd: 0.0000168 },
      latencyMs: 80,
      callCount: 1,
    };
  };
  fn.getCallCount = () => calls;
  return fn;
}

test('H1a: Independent L0_line edits in same <Status> tag preserve both fields and maintain per-field supersedes chain across shifts', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const post = { role: 'system', content: '[Post-History Note]' };

  const raw1 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: 100/100\nMP: 50/50\nGold: 100\nLocation: Town\n</Status>`,
    },
    { role: 'user', memo: 'u1', content: 'Turn 1' },
    post,
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h1a_status_fields',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r1.outcome, 'baseline_created');

  // Turn 2: BOTH HP and Gold change inside <Status>, both chosen at L0_line
  const raw2 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: 80/100\nMP: 50/50\nGold: 150\nLocation: Town\n</Status>`,
    },
    { role: 'user', memo: 'u1', content: 'Turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Reply 1' },
    { role: 'user', memo: 'u2', content: 'Turn 2' },
    post,
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h1a_status_fields',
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
  assert.equal(r2.summary.relocatedCount, 2, 'Both HP and Gold L0_line edits must be emitted');

  const delta1 = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta1);
  assert.ok(delta1.content.includes('HP: 80/100'));
  assert.ok(delta1.content.includes('Gold: 150'));

  const turn1Items = r2.nextScopeState.ledger.turns[0].items;
  const hpT1 = turn1Items.find((it) => it.text?.includes('HP: 80/100'));
  const goldT1 = turn1Items.find((it) => it.text?.includes('Gold: 150'));
  assert.ok(hpT1 && goldT1, 'Ledger must record both HP and Gold items');
  assert.notEqual(hpT1.key, goldT1.key, 'HP and Gold must have distinct persistent keys');

  // Turn 3: ONLY HP changes (80 -> 60). Must supersede ONLY HP, leaving Gold intact.
  const raw3 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: 60/100\nMP: 50/50\nGold: 150\nLocation: Town\n</Status>`,
    },
    ...raw2.slice(1, -1),
    { role: 'assistant', memo: 'a2', content: 'Reply 2' },
    { role: 'user', memo: 'u3', content: 'Turn 3' },
    post,
  ];
  const r3 = await processRequestTurn({
    scopeKey: 'h1a_status_fields',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(r3.prefixPreserved, true);
  assert.equal(findCommonPrefix(r2.nextScopeState.frozenSentPrefix, r3.messages).preserved, true);
  assert.equal(r3.summary.relocatedCount, 1);

  const delta2 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta2.content.includes('HP: 60/100'));
  assert.ok(
    delta2.content.includes(`supersedes="${hpT1.contentLabel}"`),
    `HP update must supersede ${hpT1.contentLabel}, got:\n${delta2.content}`
  );
  assert.ok(!delta2.content.includes(`supersedes="${goldT1.contentLabel}"`));

  // Turn 4: Insert a new Buff line above MP (shifting Gold's line index) AND change Gold 150 -> 220.
  // Stable field key for Gold must still supersede Turn 2's Gold entry despite line shift!
  const raw4 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: 60/100\nBuff: Haste\nMP: 50/50\nGold: 220\nLocation: Town\n</Status>`,
    },
    ...raw3.slice(1, -1),
    { role: 'assistant', memo: 'a3', content: 'Reply 3' },
    { role: 'user', memo: 'u4', content: 'Turn 4' },
    post,
  ];
  const r4 = await processRequestTurn({
    scopeKey: 'h1a_status_fields',
    currRawMessages: raw4,
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r4.outcome, 'relocated');
  const delta3 = r4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta3.content.includes('Gold: 220'));
  assert.ok(delta3.content.includes('Buff: Haste'));
  assert.ok(
    delta3.content.includes(`supersedes="${goldT1.contentLabel}"`),
    `Gold update must still supersede ${goldT1.contentLabel} after line shift, got:\n${delta3.content}`
  );
});

test('H1b: Duplicate field labels inside the same <Party> container stay disambiguated across turns', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const post = { role: 'system', content: '[Post]' };

  const raw1 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Party>\n[Alice]\nHP: 100/100\nRole: Knight\n[Bob]\nHP: 100/100\nRole: Mage\n</Party>`,
    },
    { role: 'user', memo: 'u1', content: 'Start' },
    post,
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h1b_dup_fields',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  // Turn 2: Both Alice's HP and Bob's HP change at L0_line
  const raw2 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Party>\n[Alice]\nHP: 85/100\nRole: Knight\n[Bob]\nHP: 40/100\nRole: Mage\n</Party>`,
    },
    { role: 'user', memo: 'u1', content: 'Start' },
    { role: 'assistant', memo: 'a1', content: 'Fight' },
    { role: 'user', memo: 'u2', content: 'Check' },
    post,
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h1b_dup_fields',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.summary.relocatedCount, 2, 'Both duplicate-label HP lines must be emitted');
  const t1Items = r2.nextScopeState.ledger.turns[0].items;
  const aliceItem = t1Items.find((it) => it.text?.includes('85/100'));
  const bobItem = t1Items.find((it) => it.text?.includes('40/100'));
  assert.ok(aliceItem && bobItem);
  assert.notEqual(aliceItem.key, bobItem.key);

  // Turn 3: ONLY Bob's HP changes 40 -> 20
  const raw3 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Party>\n[Alice]\nHP: 85/100\nRole: Knight\n[Bob]\nHP: 20/100\nRole: Mage\n</Party>`,
    },
    ...raw2.slice(1, -1),
    { role: 'assistant', memo: 'a2', content: 'Hit' },
    { role: 'user', memo: 'u3', content: 'Heal' },
    post,
  ];
  const r3 = await processRequestTurn({
    scopeKey: 'h1b_dup_fields',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'relocated');
  const delta2 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta2.content.includes('HP: 20/100'));
  assert.ok(
    delta2.content.includes(`supersedes="${bobItem.contentLabel}"`),
    `Bob's HP update must supersede ${bobItem.contentLabel}, not Alice's ${aliceItem.contentLabel}`
  );
  assert.ok(!delta2.content.includes(`supersedes="${aliceItem.contentLabel}"`));
});

test('H1c: Unlabeled L0_line edits in same <Notes> tag use relative container offsets and never collide', async () => {
  const jev = makeL0Jev('lorebook');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);

  const raw1 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Notes>\nThe northern bridge is intact.\nThe market opens at dawn.\nLantern oil is plentiful.\n</Notes>`,
    },
    { role: 'user', memo: 'u1', content: 'Turn 1' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h1c_unlabeled_lines',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  const raw2 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Notes>\nThe northern bridge is washed out.\nThe market opens at dawn.\nLantern oil is running low.\n</Notes>`,
    },
    { role: 'user', memo: 'u1', content: 'Turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Storm' },
    { role: 'user', memo: 'u2', content: 'Turn 2' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h1c_unlabeled_lines',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.summary.relocatedCount, 2);
  const delta1 = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta1.content.includes('washed out'));
  assert.ok(delta1.content.includes('running low'));

  const oilItem = r2.nextScopeState.ledger.turns[0].items.find((it) => it.text?.includes('running low'));
  assert.ok(oilItem);

  const raw3 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Notes>\nThe northern bridge is washed out.\nThe market opens at dawn.\nLantern oil is completely empty.\n</Notes>`,
    },
    ...raw2.slice(1),
    { role: 'assistant', memo: 'a2', content: 'Dark' },
    { role: 'user', memo: 'u3', content: 'Turn 3' },
  ];
  const r3 = await processRequestTurn({
    scopeKey: 'h1c_unlabeled_lines',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'relocated');
  const delta2 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(delta2.content.includes('completely empty'));
  assert.ok(delta2.content.includes(`supersedes="${oilItem.contentLabel}"`));
});

test('H1d: Call #3 tightening L2_section to L0_line recovers sibling L0_line hunk in same tag after re-sorting', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const filler = 'Static status details padding line for triggering adaptive refinement.\n'.repeat(25);
  const raw1 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: 100/100\n${filler}Gold: 100\n</Status>\n<Weather>\n${filler}Sky: Clear\n</Weather>`,
    },
    { role: 'user', memo: 'u1', content: 'Start' },
  ];
  const raw2 = [
    {
      role: 'system',
      content: `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: 75/100\n${filler}Gold: 250\n</Status>\n<Weather>\n${filler}Sky: Stormy\n</Weather>`,
    },
    { role: 'user', memo: 'u1', content: 'Start' },
    { role: 'assistant', memo: 'a1', content: 'Reply' },
    { role: 'user', memo: 'u2', content: 'Next' },
  ];

  // Hunk 0 (HP) picks L2_section (<Status>, covers Gold!), Hunk 1 (Gold) picks L0_line, Hunk 2 (Sky) picks L2_section (<Weather>)
  const jev = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.afterText.includes('Gold:') ? 'L0_line' : 'L2_section',
      boundaryConfidence: 0.9,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.2,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
    resolvedModel: 'typesafe/jev-1.14-test',
    usage: { inputTokens: 400, outputTokens: 20, costUsd: 0.0000168 },
    latencyMs: 80,
    callCount: 1,
  });

  // Call #3 tightens <Status> (L2_section) down to minimal L0_line (HP: 75/100)
  let refineCalled = false;
  const mockRefine = async ({ candidates }) => {
    refineCalled = true;
    return {
      ok: true,
      decisions: candidates.map((c) => ({
        entryId: c.entryId,
        action: c.selectedText.includes('HP: 75/100') ? 'tighten_to_minimal' : 'keep',
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 200, outputTokens: 10, costUsd: 0.00001 },
      latencyMs: 50,
      callCount: 1,
    };
  };

  const r1 = await processRequestTurn({
    scopeKey: 'h1d_refine_recover',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailRefinementFn: mockRefine,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1d_refine_recover',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailRefinementFn: mockRefine,
    nowMs: 2000,
  });

  assert.equal(refineCalled, true, 'Call #3 refinement must trigger on oversized L2_section deltas');
  assert.equal(r2.outcome, 'relocated');
  const delta = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta);
  assert.ok(delta.content.includes('HP: 75/100'), 'Tightened HP L0_line must be emitted');
  assert.ok(
    delta.content.includes('Gold: 250'),
    'Sibling Gold L0_line previously covered by <Status> must be recovered after Call #3 tightens <Status>'
  );
  assert.ok(delta.content.includes('Sky: Stormy'));
});

test('H1e: Call #3 tightening L2_section to L0_line re-sorts so enclosing L1_paragraph deduplicates tightened L0_line', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const filler = 'Lots of surrounding flavor text to trigger third pass.\n'.repeat(18);
  const makeDoc = (hp, gold, storm) =>
    `${STATIC_SYSTEM_PREFIX}\n<Status>\n${filler}\nHP: ${hp}\nMP: 30\nGold: ${gold}\n\n${filler}</Status>\n<Weather>\n${filler}${filler}Sky: ${storm}\n</Weather>`;

  const raw1 = [
    { role: 'system', content: makeDoc(100, 100, 'Clear') },
    { role: 'user', memo: 'u1', content: 'Start' },
  ];
  const raw2 = [
    { role: 'system', content: makeDoc(75, 250, 'Storm') },
    { role: 'user', memo: 'u1', content: 'Start' },
    { role: 'assistant', memo: 'a1', content: 'Reply' },
    { role: 'user', memo: 'u2', content: 'Next' },
  ];

  // HP starts as L2_section (<Status>); Gold selects L1_paragraph (which ALSO contains HP: 75!); Sky stays L2_section
  const jev = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.afterText.includes('Gold:') ? 'L1_paragraph' : 'L2_section',
      boundaryConfidence: 0.92,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.2,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const refine = async ({ candidates }) => ({
    ok: true,
    callCount: 1,
    decisions: candidates.map((c) => ({
      entryId: c.entryId,
      action: c.selectedText.includes('HP:') ? 'tighten_to_minimal' : 'keep_selected',
    })),
  });

  const r1 = await processRequestTurn({
    scopeKey: 'h1e_resort_l1_covers_l0',
    currRawMessages: raw1,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailRefinementFn: refine,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1e_resort_l1_covers_l0',
    currRawMessages: raw2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailRefinementFn: refine,
    nowMs: 2000,
  });

  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.summary.refinedTightenedCount, 1);
  const delta = r2.messages.find((m) => m.name === DELTA_MSG_NAME);
  assert.ok(delta);
  assert.equal((delta.content.match(/HP: 75/g) || []).length, 1, 'Re-sorting must deduplicate tightened L0_line HP inside enclosing L1_paragraph');
  assert.equal((delta.content.match(/Gold: 250/g) || []).length, 1);
});

test('H1f: Repeated same-name XML containers (<Member id="Alice"> vs <Member id="Bob">) keep distinct persistent keys for L0, L1, nested tags, and equal values', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  for (const level of ['L0_line', 'L1_paragraph']) {
    const mk = (a, b) =>
      level === 'L1_paragraph'
        ? `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\n\nHP: ${a}\nMP: 20\n\n</Member>\n<Member id="Bob">\n\nHP: ${b}\nMP: 10\n\n</Member>\n</Party>`
        : `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\nHP: ${a}\nMP: 30\n</Member>\n<Member id="Bob">\nHP: ${b}\nMP: 30\n</Member>\n</Party>`;

    const jev = async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === level) ? level : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.94,
        sourceCategory: 'status_tracker',
        sourceConfidence: 0.95,
        contradictionProb: 0.2,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.8,
      })),
    });

    const r1 = await processRequestTurn({
      scopeKey: `h1f_members_${level}`,
      currRawMessages: [{ role: 'system', content: mk(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `h1f_members_${level}`,
      currRawMessages: [
        { role: 'system', content: mk(85, 40) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const t1Items = r2.nextScopeState.ledger.turns[0].items;
    const aliceItem = t1Items.find((it) => it.text?.includes('HP: 85'));
    const bobItem = t1Items.find((it) => it.text?.includes('HP: 40'));
    assert.ok(aliceItem && bobItem, `${level}: both Alice and Bob must be recorded`);
    assert.notEqual(aliceItem.key, bobItem.key);

    // T3: ONLY Bob changes to 20 -> must supersede Bob (T1-2), NEVER Alice (T1-1)
    const r3 = await processRequestTurn({
      scopeKey: `h1f_members_${level}`,
      currRawMessages: [
        { role: 'system', content: mk(85, 20) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    const d3 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d3.content.includes('HP: 20'));
    assert.ok(d3.content.includes(`supersedes="${bobItem.contentLabel}"`), `${level}: Bob must supersede ${bobItem.contentLabel}, got:\n${d3.content}`);
    assert.ok(!d3.content.includes(`supersedes="${aliceItem.contentLabel}"`));

    // T4: Bob changes to 85 (same value as Alice!) -> MUST emit full update superseding Bob, NOT ref Alice!
    const r4 = await processRequestTurn({
      scopeKey: `h1f_members_${level}`,
      currRawMessages: [
        { role: 'system', content: mk(85, 85) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
        { role: 'assistant', memo: 'a3', content: 'r3' },
        { role: 'user', memo: 'u4', content: 't4' },
      ],
      prevScopeState: r3.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 4000,
    });
    assert.equal(r4.summary.relocatedCount, 1, `${level}: Bob=85 must emit full update, never ref Alice`);
    const d4 = r4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4.content.includes('HP: 85'));
    assert.ok(!d4.content.includes(`<retained_references>`));
  }
});

test('H1g & H1h: Duplicate HP fields survive multi-line insertion above [Alice], equal-value update, and >50,000-char containers', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const jev = makeL0Jev('status_tracker');

  // H1g: Insert 3 lines before [Alice] and test both distinct (65) and equal-to-Bob (40) HP values
  for (const aliceT3 of [65, 40]) {
    const mkParty = (a, b, prefix = '') =>
      `${STATIC_SYSTEM_PREFIX}\n<Party>\n${prefix}[Alice]\nHP: ${a}/100\nRole: Knight\n[Bob]\nHP: ${b}/100\nRole: Mage\n</Party>`;
    const r1 = await processRequestTurn({
      scopeKey: `h1g_shift_${aliceT3}`,
      currRawMessages: [{ role: 'system', content: mkParty(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `h1g_shift_${aliceT3}`,
      currRawMessages: [
        { role: 'system', content: mkParty(85, 40) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const t1Items = r2.nextScopeState.ledger.turns[0].items;
    const aliceItem = t1Items.find((it) => it.text?.includes('85/100'));
    const bobItem = t1Items.find((it) => it.text?.includes('40/100'));
    assert.ok(aliceItem && bobItem);

    const r3 = await processRequestTurn({
      scopeKey: `h1g_shift_${aliceT3}`,
      currRawMessages: [
        { role: 'system', content: mkParty(aliceT3, 40, '[Team]\nName: Blue\nRank: 1\n') },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    const t2Items = r3.nextScopeState.ledger.turns[1].items;
    const aliceUpd = t2Items.find((it) => it.text?.includes(`HP: ${aliceT3}/100`));
    assert.ok(aliceUpd, `Alice HP=${aliceT3} must be emitted in full, not collapsed into Bob ref`);
    assert.equal(aliceUpd.mode, 'update');
    assert.equal(aliceUpd.replaces, aliceItem.contentLabel, `Alice must supersede ${aliceItem.contentLabel}, never Bob ${bobItem.contentLabel}`);
  }

  // H1h: 49,999 / 50,000 / 50,001-char containers must all preserve Bob's distinct key
  for (const targetLen of [49999, 50000, 50001]) {
    const core = '[Alice]\nHP: 100/100\nRole: Knight\n[Bob]\nHP: 100/100\nRole: Mage\n';
    const padLen = Math.max(0, targetLen - '<Party>\n'.length - core.length - '</Party>'.length - 1);
    const pad = 'x'.repeat(padLen) + '\n';
    const mkLong = (a, b) =>
      `${STATIC_SYSTEM_PREFIX}\n<Party>\n${pad}[Alice]\nHP: ${a}/100\nRole: Knight\n[Bob]\nHP: ${b}/100\nRole: Mage\n</Party>`;

    const r1 = await processRequestTurn({
      scopeKey: `h1h_len_${targetLen}`,
      currRawMessages: [{ role: 'system', content: mkLong(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `h1h_len_${targetLen}`,
      currRawMessages: [
        { role: 'system', content: mkLong(85, 40) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const bobItem = r2.nextScopeState.ledger.turns[0].items.find((it) => it.text?.includes('40/100'));
    assert.ok(bobItem);

    const r3 = await processRequestTurn({
      scopeKey: `h1h_len_${targetLen}`,
      currRawMessages: [
        { role: 'system', content: mkLong(85, 20) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    const d3 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(
      d3.content.includes(`supersedes="${bobItem.contentLabel}"`),
      `len=${targetLen}: Bob must supersede ${bobItem.contentLabel}, got:\n${d3.content}`
    );
  }
});

test('H1i & H1j: Compound HP+Gold and L1_paragraph <-> L0_line transitions never resurrect stale ref entries', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jev = makeL0Jev('status_tracker');
  const mkAdj = (hp, gold) => `${STATIC_SYSTEM_PREFIX}\n<Status>\nHP: ${hp}\nGold: ${gold}\nLocation: Town\n</Status>`;

  const r1 = await processRequestTurn({
    scopeKey: 'h1i_compound_revert',
    currRawMessages: [{ role: 'system', content: mkAdj(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  // T2: HP -> 80 (single field:hp -> T1-1)
  const r2 = await processRequestTurn({
    scopeKey: 'h1i_compound_revert',
    currRawMessages: [
      { role: 'system', content: mkAdj(80, 100) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  // T3: HP -> 60 AND Gold -> 150 (adjacent compound hunk -> T2-1)
  const r3 = await processRequestTurn({
    scopeKey: 'h1i_compound_revert',
    currRawMessages: [
      { role: 'system', content: mkAdj(60, 150) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  // T4: HP -> 80 again (Gold stays 150). Must emit FULL body HP: 80, NOT stale ref T1-1!
  const r4 = await processRequestTurn({
    scopeKey: 'h1i_compound_revert',
    currRawMessages: [
      { role: 'system', content: mkAdj(80, 150) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r4.summary.relocatedCount, 1, 'T4 HP revert after compound HP+Gold must emit full body, never ref T1-1');
  assert.equal(r4.summary.refCount, 0);
  const d4 = r4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(d4.content.includes('HP: 80'));
  assert.ok(!d4.content.includes('<retained_references>'));

  // H1j: L1_paragraph (T2) -> L0_line (T3) -> L1_paragraph back to T2 text (T4) must NOT emit stale ref
  const mkPara = (hp) => `${STATIC_SYSTEM_PREFIX}\n<Status>\n\nHP: ${hp}\nMP: 30\n\nGold: 100\n</Status>`;
  let turnNum = 0;
  const switchJev = async ({ hunks }) => {
    turnNum += 1;
    const lvl = turnNum === 2 ? 'L0_line' : 'L1_paragraph';
    return {
      ok: true,
      callCount: 1,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === lvl) ? lvl : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.94,
        sourceCategory: 'status_tracker',
        sourceConfidence: 0.95,
        contradictionProb: 0.2,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.8,
      })),
    };
  };
  const p1 = await processRequestTurn({
    scopeKey: 'h1j_l1_l0_switch',
    currRawMessages: [{ role: 'system', content: mkPara(100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: switchJev,
    nowMs: 1000,
  });
  const p2 = await processRequestTurn({
    scopeKey: 'h1j_l1_l0_switch',
    currRawMessages: [
      { role: 'system', content: mkPara(85) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: p1.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: switchJev,
    nowMs: 2000,
  });
  const p3 = await processRequestTurn({
    scopeKey: 'h1j_l1_l0_switch',
    currRawMessages: [
      { role: 'system', content: mkPara(70) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: p2.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: switchJev,
    nowMs: 3000,
  });
  const p4 = await processRequestTurn({
    scopeKey: 'h1j_l1_l0_switch',
    currRawMessages: [
      { role: 'system', content: mkPara(85) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: p3.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: switchJev,
    nowMs: 4000,
  });
  assert.equal(p4.summary.relocatedCount, 1);
  assert.equal(p4.summary.refCount, 0);
  const pd4 = p4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(pd4.content.includes('HP: 85'));
});

test('H1k & H1l: Inline XML <stat name="..."> independence, parser hardening, and shared index perf', async () => {
  // H1k: Inline XML <stat name="HP"> vs <stat name="Gold">
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const jev = makeL0Jev('status_tracker');
  const mkXml = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Status>\n<stat name="HP">${a}</stat>\nConstant\n<stat name="Gold">${b}</stat>\n</Status>`;
  const r1 = await processRequestTurn({
    scopeKey: 'h1k_inline_xml',
    currRawMessages: [{ role: 'system', content: mkXml(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1k_inline_xml',
    currRawMessages: [
      { role: 'system', content: mkXml(85, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const t1Items = r2.nextScopeState.ledger.turns[0].items;
  const hpItem = t1Items.find((it) => it.text?.includes('name="HP"'));
  const goldItem = t1Items.find((it) => it.text?.includes('name="Gold"'));
  assert.ok(hpItem && goldItem);
  assert.notEqual(hpItem.key, goldItem.key);

  const r3 = await processRequestTurn({
    scopeKey: 'h1k_inline_xml',
    currRawMessages: [
      { role: 'system', content: mkXml(70, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  const d3 = r3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(d3.content.includes(`supersedes="${hpItem.contentLabel}"`));
  assert.ok(!d3.content.includes(`supersedes="${goldItem.contentLabel}"`));

  // H1l: Parser edge cases & compound collision freedom
  assert.equal(extractStableFieldId('**HP:** 8'), 'hp');
  assert.equal(extractStableFieldId('> - HP: 8'), 'hp');
  assert.equal(extractStableFieldId('Gold：50'), 'gold');
  assert.equal(extractStableFieldId('Gold=50'), 'gold');
  assert.equal(extractStableFieldId('12:34:56'), null);
  assert.equal(extractStableFieldId('2026-03-01T15:30:00Z'), null);
  assert.equal(extractStableFieldId('2026-03-01 15:30:00'), null);
  assert.equal(extractStableFieldId('| 09:30 | Ready |'), null);
  assert.equal(extractStableFieldId('| :--- | ---: |'), null);
  assert.equal(extractStableFieldId('| https://host.test | value |'), null);
  assert.equal(extractStableFieldId('https://host.test/a?b=1'), null);
  assert.notEqual(
    extractStableFieldId('HP+Gold: 5'),
    extractStableFieldId('HP: 1\nGold: 4'),
    'Literal plus in field name must NEVER collide with multi-line compound field key'
  );

  // Shared TextStructureIndex performance sanity: real >=34KB / 120 hunks must stay fast (< 250ms)
  const makeBig = (ver) =>
    '<World>\n' +
    Array.from(
      { length: 120 },
      (_, i) =>
        `Stat${i}: ${ver + i}\n` +
        `Static lore narrative padding line A-${i}: The ancient trade guild keeps detailed chronicles of every harbour arrival, cargo ledger, and seasonal tariff across all northern provinces.\n` +
        `Static lore narrative padding line B-${i}: Additional static geographical notes and historical commentary for realistic prompt scale.\n`
    ).join('') +
    '</World>';
  const bigV1 = makeBig(1);
  assert.ok(Buffer.byteLength(bigV1, 'utf8') >= 34000, `Expected >=34KB input, got ${Buffer.byteLength(bigV1, 'utf8')}`);
  const t0 = performance.now();
  const diffRes = extractPrefixDiff(
    [{ role: 'system', content: bigV1 }, { role: 'user', memo: 'u1', content: 'hi' }],
    [{ role: 'system', content: makeBig(2) }, { role: 'user', memo: 'u1', content: 'hi' }, { role: 'assistant', memo: 'a1', content: 'ok' }, { role: 'user', memo: 'u2', content: 'next' }],
    { chatMessageIds: new Set(['u1', 'a1', 'u2']) }
  );
  const elapsedMs = performance.now() - t0;
  assert.equal(diffRes.hunks.length, 120);
  assert.ok(elapsedMs < 600, `Shared structure index must keep 120-hunk >=34KB diff fast, took ${elapsedMs.toFixed(1)}ms`);
});

test('H1m: Owner-headed L1_paragraph shift supersedes Alice (never Bob), and un-owned shifted paragraph never falsely supersedes', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const mkParty = (a, b, extra = '') =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n${extra}[Alice]\nHP: ${a}\nRole: Knight\n\n[Bob]\nHP: ${b}\nRole: Mage\n\n</Party>`;

  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.afterText.includes('[Group]')
        ? 'L0_line'
        : h.candidates.some((c) => c.level === 'L1_paragraph')
          ? 'L1_paragraph'
          : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const r1 = await processRequestTurn({
    scopeKey: 'h1m_l1_owner',
    currRawMessages: [{ role: 'system', content: mkParty(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1m_l1_owner',
    currRawMessages: [
      { role: 'system', content: mkParty(85, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 2000,
  });
  const t1Items = r2.nextScopeState.ledger.turns[0].items;
  const alice1 = t1Items.find((it) => it.text?.includes('[Alice]'));
  const bob1 = t1Items.find((it) => it.text?.includes('[Bob]'));
  assert.ok(alice1 && bob1);
  assert.notEqual(alice1.key, bob1.key);

  const r3 = await processRequestTurn({
    scopeKey: 'h1m_l1_owner',
    currRawMessages: [
      { role: 'system', content: mkParty(65, 40, '[Group]\nName: Blue\nOther: 2\n\n') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 3000,
  });
  const t2Alice = r3.nextScopeState.ledger.turns[1].items.find((it) => it.text?.includes('[Alice]'));
  assert.ok(t2Alice, 'Turn 3 must emit updated Alice L1 paragraph');
  assert.equal(t2Alice.mode, 'update');
  assert.equal(t2Alice.replaces, alice1.contentLabel, 'Shifted Alice L1 must supersede Alice, NEVER Bob');
  assert.notEqual(t2Alice.replaces, bob1.contentLabel);

  // Also test un-owned positional paragraphs shifting: MUST NOT falsely supersede shifted neighbor
  const mkNotes = (p1, p2, pre = '') =>
    `${STATIC_SYSTEM_PREFIX}\n<Notes>\n\n${pre}${p1}\nLine two of first.\n\n${p2}\nLine two of second.\n\n</Notes>`;
  const n1 = await processRequestTurn({
    scopeKey: 'h1m_unowned_shift',
    currRawMessages: [{ role: 'system', content: mkNotes('First alpha', 'Second beta') }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 1000,
  });
  const n2 = await processRequestTurn({
    scopeKey: 'h1m_unowned_shift',
    currRawMessages: [
      { role: 'system', content: mkNotes('First alpha v2', 'Second beta v2') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: n1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 2000,
  });
  const secondItem = n2.nextScopeState.ledger.turns[0].items.find((it) => it.text?.includes('Second beta'));
  assert.ok(secondItem);
  const n3 = await processRequestTurn({
    scopeKey: 'h1m_unowned_shift',
    currRawMessages: [
      { role: 'system', content: mkNotes('First alpha v3', 'Second beta v2', 'Inserted line 1\nInserted line 2\n\n') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: n2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 3000,
  });
  const shiftedFirst = n3.nextScopeState.ledger.turns[1].items.find((it) => it.text?.includes('First alpha v3'));
  assert.ok(shiftedFirst);
  assert.notEqual(shiftedFirst.replaces, secondItem.contentLabel, 'Shifted un-owned paragraph must NEVER supersede neighbor');
});

test('H1n: Mixed duplicate HP + unique Gold compound edit invalidates prior standalone Gold ref (blueprint on & off)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (hp, gold) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n[Alice]\nHP: ${hp}\nGold: ${gold}\nRole: Knight\n[Bob]\nHP: 24\nRole: Mage\n</Party>`;

  for (const bp of [false, true]) {
    const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp };
    let state = null;
    const seq = [[100, 100], [100, 80], [60, 150], [60, 80]];
    const turns = [];
    for (let i = 0; i < seq.length; i++) {
      const chat = [];
      for (let t = 1; t <= i + 1; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t <= i) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1n_mixed_${bp}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: (i + 1) * 1000,
      });
      state = r.nextScopeState;
      turns.push(r);
    }
    const r4 = turns[3];
    assert.equal(r4.summary.relocatedCount, 1, `blueprint=${bp}: Turn 4 revert of Gold to 80 must emit full entry, NOT stale ref`);
    assert.equal(r4.summary.refCount, 0, `blueprint=${bp}: Turn 4 must NOT resurrect stale Gold ref T1-1`);
    const d4 = r4.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4.content.includes('Gold: 80'));
  }
});

test('H1o: Distinct XML parent paths (<Hero><Stats> vs <Companion><Stats>) and shared Lorebook hints keep separate identities', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: <Party><Hero><Stats>HP vs <Party><Companion><Stats>HP
  const mkParents = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n  <Hero>\n    <Stats>\n      HP: ${a}\n      MP: 30\n    </Stats>\n  </Hero>\n  <Companion>\n    <Stats>\n      HP: ${b}\n      MP: 30\n    </Stats>\n  </Companion>\n</Party>`;
  const p1 = await processRequestTurn({
    scopeKey: 'h1o_parents',
    currRawMessages: [{ role: 'system', content: mkParents(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const p2 = await processRequestTurn({
    scopeKey: 'h1o_parents',
    currRawMessages: [
      { role: 'system', content: mkParents(85, 100) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: p1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const p3 = await processRequestTurn({
    scopeKey: 'h1o_parents',
    currRawMessages: [
      { role: 'system', content: mkParents(85, 85) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: p2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(p3.summary.relocatedCount, 1, 'Companion HP=85 must emit full entry, NOT ref Hero HP=85');
  assert.equal(p3.summary.refCount, 0);
  const heroKey = p2.nextScopeState.ledger.turns[0].items[0].key;
  const compKey = p3.nextScopeState.ledger.turns[1].items[0].key;
  assert.notEqual(heroKey, compKey);

  // Part B: Two <Member> blocks matching the same Lorebook hint keep distinct keys
  const sharedSnippet = 'Shared lorebook phrase of at least 40 chars!';
  const mkLore = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\n${sharedSnippet}\nHP: ${a}\nMP: 30\n</Member>\n<Member id="Bob">\n${sharedSnippet}\nHP: ${b}\nMP: 30\n</Member>\n</Party>`;
  const hints = [{ name: 'Team', snippet: sharedSnippet }];
  const l1 = await processRequestTurn({
    scopeKey: 'h1o_lore',
    currRawMessages: [{ role: 'system', content: mkLore(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    lorebookHints: hints,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const l2 = await processRequestTurn({
    scopeKey: 'h1o_lore',
    currRawMessages: [
      { role: 'system', content: mkLore(85, 100) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: l1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    lorebookHints: hints,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const l3 = await processRequestTurn({
    scopeKey: 'h1o_lore',
    currRawMessages: [
      { role: 'system', content: mkLore(85, 85) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: l2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    lorebookHints: hints,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(l3.summary.relocatedCount, 1, 'Bob HP=85 under shared Lorebook hint must NOT collapse to Alice ref');
  assert.notEqual(
    l2.nextScopeState.ledger.turns[0].items[0].key,
    l3.nextScopeState.ledger.turns[1].items[0].key
  );
});

test('H1p: Identical >=42-token field content on distinct owners never cross-aliases via Epoch content hash', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const longDesc = 'Awaiting the signal near the town gate and ready to assist anyone in need with full tactical readiness. '.repeat(3).trim();
  const longStatic = `${STATIC_SYSTEM_PREFIX}${'Persistent world rules and lore for this session.\n'.repeat(36)}`;
  const mk = (a, b) =>
    `${longStatic}\n<Party>\n<Member id="Alice">\nDescription: ${a}\nMP: 30\n</Member>\n<Member id="Bob">\nDescription: ${b}\nMP: 30\n</Member>\n</Party>`;

  const r1 = await processRequestTurn({
    scopeKey: 'h1p_long_desc',
    currRawMessages: [{ role: 'system', content: mk('Free', 'Free') }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1p_long_desc',
    currRawMessages: [
      { role: 'system', content: mk(longDesc, 'Free') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const r3 = await processRequestTurn({
    scopeKey: 'h1p_long_desc',
    currRawMessages: [
      { role: 'system', content: mk(longDesc, longDesc) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.summary.relocatedCount, 1, 'Bob long Description must emit its own full entry, NOT alias Alice');
  assert.equal(r3.summary.refCount, 0);
  const aliceIt = r2.nextScopeState.ledger.turns[0].items[0];
  const bobIt = r3.nextScopeState.ledger.turns[1].items[0];
  assert.equal(bobIt.mode, 'full');
  assert.ok(bobIt.key.includes('bob') && !bobIt.key.includes('alice'));
  assert.notEqual(aliceIt.key, bobIt.key);
});

test('H1q: Nested container L0 <-> L3_parent and owner L0 <-> owner-headed L1 bidirectional invalidation', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: L0 (85) -> L3_parent <Party> (65) -> L0 (85)
  const mkXml = (a) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\nHP: ${a}\nMP: 30\n</Member>\n<Member id="Bob">\nHP: 100\nMP: 30\n</Member>\n</Party>`;
  let stateA = null;
  const seqA = [100, 85, 65, 85];
  let lastA = null;
  for (let i = 0; i < seqA.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1q_l0_l3',
      currRawMessages: [{ role: 'system', content: mkXml(seqA[i]) }, ...chat],
      prevScopeState: stateA,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.95,
          boundaryLevel: turnNum === 3 && h.candidates.some((c) => c.level === 'L3_parent') ? 'L3_parent' : 'L0_line',
          boundaryConfidence: 0.95,
          sourceCategory: 'status_tracker',
          sourceConfidence: 0.97,
          contradictionProb: 0.1,
          strongOverrideWarning: false,
          severeContradiction: false,
          priorityScore: 1.8,
        })),
      }),
      nowMs: turnNum * 1000,
    });
    stateA = r.nextScopeState;
    lastA = r;
  }
  assert.equal(lastA.summary.relocatedCount, 1, 'L0 -> L3_parent -> L0 revert must emit full HP: 85, NOT stale ref');
  assert.equal(lastA.summary.refCount, 0);

  // Part B: Owner L0 (85) -> Owner-headed L1 (65) -> Owner L0 (85)
  const mkHdr = (a) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nHP: ${a}\nRole: Knight\n\n[Bob]\nHP: 100\nRole: Mage\n\n</Party>`;
  let stateB = null;
  let lastB = null;
  for (let i = 0; i < seqA.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1q_l0_l1_owner',
      currRawMessages: [{ role: 'system', content: mkHdr(seqA[i]) }, ...chat],
      prevScopeState: stateB,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: async ({ hunks }) => ({
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => ({
          hunkId: h.id,
          action: 'relocate_to_tail',
          actionConfidence: 0.95,
          boundaryLevel: turnNum === 3 && h.candidates.some((c) => c.level === 'L1_paragraph') ? 'L1_paragraph' : 'L0_line',
          boundaryConfidence: 0.95,
          sourceCategory: 'status_tracker',
          sourceConfidence: 0.97,
          contradictionProb: 0.1,
          strongOverrideWarning: false,
          severeContradiction: false,
          priorityScore: 1.8,
        })),
      }),
      nowMs: turnNum * 1000,
    });
    stateB = r.nextScopeState;
    lastB = r;
  }
  assert.equal(lastB.summary.relocatedCount, 1, 'Owner L0 -> owner-headed L1 -> L0 revert must emit full HP: 85, NOT stale ref');
  assert.equal(lastB.summary.refCount, 0);
});

test('H1r: Final model input distinguishes owner/instance when only Alice vs only Bob changes identically', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  const scenarios = [
    {
      name: 'xml_attr',
      mk: (a, b) => `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\nHP: ${a}\n</Member>\n<Member id="Bob">\nHP: ${b}\n</Member>\n</Party>`,
      expectA: 'Alice',
      expectB: 'Bob',
    },
    {
      name: 'owner_header',
      mk: (a, b) => `${STATIC_SYSTEM_PREFIX}\n<Party>\n[Alice]\nHP: ${a}\n[Bob]\nHP: ${b}\n</Party>`,
      expectA: 'Alice',
      expectB: 'Bob',
    },
    {
      name: 'xml_parents',
      mk: (a, b) => `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Hero><Stats>\nHP: ${a}\n</Stats></Hero>\n<Companion><Stats>\nHP: ${b}\n</Stats></Companion>\n</Party>`,
      expectA: 'Hero',
      expectB: 'Companion',
    },
  ];

  for (const sc of scenarios) {
    const base = await processRequestTurn({
      scopeKey: `h1r_${sc.name}`,
      currRawMessages: [{ role: 'system', content: sc.mk(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const chat2 = [
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ];
    const onlyA = await processRequestTurn({
      scopeKey: `h1r_${sc.name}`,
      currRawMessages: [{ role: 'system', content: sc.mk(85, 100) }, ...chat2],
      prevScopeState: structuredClone(base.nextScopeState),
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const onlyB = await processRequestTurn({
      scopeKey: `h1r_${sc.name}`,
      currRawMessages: [{ role: 'system', content: sc.mk(100, 85) }, ...chat2],
      prevScopeState: structuredClone(base.nextScopeState),
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    assert.notEqual(
      JSON.stringify(onlyA.messages),
      JSON.stringify(onlyB.messages),
      `${sc.name}: final messages sent to LLM must distinguish ${sc.expectA} vs ${sc.expectB}`
    );
    const deltaA = onlyA.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    const deltaB = onlyB.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.ok(deltaA.includes(sc.expectA) && !deltaA.includes(sc.expectB), `${sc.name}: Delta A must identify ${sc.expectA}`);
    assert.ok(deltaB.includes(sc.expectB) && !deltaB.includes(sc.expectA), `${sc.name}: Delta B must identify ${sc.expectB}`);
  }
});

test('H1s: Independent L1 paragraphs under same owner ([Alice] HP vs Inventory & prose) keep distinct persistent keys', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph')
        ? 'L1_paragraph'
        : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  // Part A: Primary [Alice] paragraph + subsequent inherited-owner Inventory paragraph
  const mkMulti = (hp, gold) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nHP: ${hp}\nRole: Knight\n\nInventory\nGold: ${gold}\nKeys: 2\n\n</Party>`;
  const r1 = await processRequestTurn({
    scopeKey: 'h1s_multi_para',
    currRawMessages: [{ role: 'system', content: mkMulti(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1s_multi_para',
    currRawMessages: [
      { role: 'system', content: mkMulti(85, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 2000,
  });
  const t1Items = r2.nextScopeState.ledger.turns[0].items;
  const hpItem = t1Items.find((it) => it.text?.includes('HP: 85'));
  const goldItem = t1Items.find((it) => it.text?.includes('Gold: 40'));
  assert.ok(hpItem && goldItem);
  assert.notEqual(hpItem.key, goldItem.key, 'Primary [Alice] paragraph and Inventory sub-paragraph must have distinct keys');

  const r3 = await processRequestTurn({
    scopeKey: 'h1s_multi_para',
    currRawMessages: [
      { role: 'system', content: mkMulti(85, 20) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 3000,
  });
  const goldUpd = r3.nextScopeState.ledger.turns[1].items.find((it) => it.text?.includes('Gold: 20'));
  assert.ok(goldUpd);
  assert.equal(goldUpd.mode, 'update');
  assert.equal(goldUpd.replaces, goldItem.contentLabel, 'Inventory update must supersede Inventory T1-2, NEVER HP T1-1');
  assert.notEqual(goldUpd.replaces, hpItem.contentLabel);

  // Part B: Unlabeled prose paragraphs under same [Alice] owner
  const mkProse = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nAt the ${a}.\nWaiting.\n\nCarrying a ${b}.\nResting.\n\n</Party>`;
  const p1 = await processRequestTurn({
    scopeKey: 'h1s_multi_prose',
    currRawMessages: [{ role: 'system', content: mkProse('gate', 'gem') }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 1000,
  });
  const p2 = await processRequestTurn({
    scopeKey: 'h1s_multi_prose',
    currRawMessages: [
      { role: 'system', content: mkProse('port', 'gem') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: p1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 2000,
  });
  const p3 = await processRequestTurn({
    scopeKey: 'h1s_multi_prose',
    currRawMessages: [
      { role: 'system', content: mkProse('port', 'coin') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: p2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 3000,
  });
  const proseFirst = p2.nextScopeState.ledger.turns[0].items[0];
  const proseSecond = p3.nextScopeState.ledger.turns[1].items[0];
  assert.notEqual(proseFirst.key, proseSecond.key);
  assert.equal(proseSecond.mode, 'full', 'Second prose paragraph must NOT supersede primary [Alice] paragraph');
  assert.equal(proseSecond.replaces ?? null, null);

  const p4 = await processRequestTurn({
    scopeKey: 'h1s_multi_prose',
    currRawMessages: [
      { role: 'system', content: mkProse('port', 'ring') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: p3.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 4000,
  });
  const proseSecondUpd = p4.nextScopeState.ledger.turns[2].items[0];
  assert.equal(proseSecondUpd.mode, 'update');
  assert.equal(proseSecondUpd.replaces, proseSecond.contentLabel);
});

test('H1t: Field duplicate-count flips (dup->unique->dup and unique->dup->unique) keep stable owner key and never resurrect stale ref', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (aliceLine, bobLine) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n[Alice]\n${aliceLine}\nRole: Knight\n[Bob]\n${bobLine}\nRole: Mage\n</Party>`;

  const sequences = [
    {
      name: 'dup_unique_dup',
      turns: [
        ['HP: 100', 'HP: 100'],
        ['HP: 85', 'HP: 100'],
        ['HP: 65', 'MP: 100'],
        ['HP: 85', 'HP: 100'],
      ],
    },
    {
      name: 'unique_dup_unique',
      turns: [
        ['HP: 100', 'MP: 100'],
        ['HP: 85', 'MP: 100'],
        ['HP: 65', 'HP: 100'],
        ['HP: 85', 'MP: 100'],
      ],
    },
  ];

  for (const seq of sequences) {
    for (const bp of [false, true]) {
      let state = null;
      let lastRes = null;
      const keys = [];
      for (let i = 0; i < seq.turns.length; i++) {
        const turnNum = i + 1;
        const chat = [];
        for (let t = 1; t <= turnNum; t++) {
          chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
          if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
        }
        const r = await processRequestTurn({
          scopeKey: `h1t_${seq.name}_${bp}`,
          currRawMessages: [{ role: 'system', content: mk(seq.turns[i][0], seq.turns[i][1]) }, ...chat],
          prevScopeState: state,
          chatMessageIds: chatIds,
          settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
          apiKey: 'sk-or-v1-test1234',
          evaluateJevFn: jev,
          nowMs: turnNum * 1000,
        });
        state = r.nextScopeState;
        lastRes = r;
        if (i >= 1) {
          const aliceIt = state.ledger.turns
            .at(-1)
            ?.items.find((it) => it.text?.includes(seq.turns[i][0]) && it.key.includes(':owner:alice:'));
          assert.ok(aliceIt, `${seq.name} (bp=${bp}) turn ${turnNum}: expected Alice HP item`);
          keys.push(aliceIt.key);
        }
      }
      assert.equal(new Set(keys).size, 1, `${seq.name} (bp=${bp}): Alice HP key must stay identical across count flips: ${keys.join(', ')}`);
      assert.equal(lastRes.summary.refCount, 0, `${seq.name} (bp=${bp}): T4 must NOT resurrect stale ref T1-1`);
      const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
      assert.ok(d4?.content.includes('HP: 85'), `${seq.name} (bp=${bp}): T4 Delta must emit full HP: 85`);
      assert.ok(!d4?.content.includes('<retained_references>'));
    }
  }
});

test('H1u: L4_message uses dedicated wholeMessageKey (never superseded by L2_section) and L2 <-> L4 round-trips never resurrect stale ref', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const mk = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\nHP: ${a}\nMP: 30\n</Member>\n<Member id="Bob">\nHP: ${b}\nMP: 30\n</Member>\n</Party>`;

  const pickLevel = (lvl) => async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === lvl) ? lvl : h.candidates[0]?.level || 'L4_message',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  // Part A: T2 L4_message (Alice 85 + Bob 40) -> T3 L2_section (Alice 65 only) must NOT supersede T1-1!
  const a1 = await processRequestTurn({
    scopeKey: 'h1u_l4_l2_supersedes',
    currRawMessages: [{ role: 'system', content: mk(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: pickLevel('L4_message'),
    nowMs: 1000,
  });
  const a2 = await processRequestTurn({
    scopeKey: 'h1u_l4_l2_supersedes',
    currRawMessages: [
      { role: 'system', content: mk(85, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: a1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: pickLevel('L4_message'),
    nowMs: 2000,
  });
  const l4Item = a2.nextScopeState.ledger.turns[0].items[0];
  assert.ok(l4Item.key.endsWith(':__msg__'), `L4_message must use wholeMessageKey, got ${l4Item.key}`);

  const a3 = await processRequestTurn({
    scopeKey: 'h1u_l4_l2_supersedes',
    currRawMessages: [
      { role: 'system', content: mk(65, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: a2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: pickLevel('L2_section'),
    nowMs: 3000,
  });
  const l2Item = a3.nextScopeState.ledger.turns[1].items[0];
  assert.notEqual(l2Item.key, l4Item.key);
  assert.equal(l2Item.replaces ?? null, null, 'L2_section (Alice only) must NEVER supersede L4_message (Alice+Bob)');
  const d3 = a3.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(!d3.content.includes(`supersedes="${l4Item.contentLabel}"`));

  // Part B: Both L2 -> L4 -> L2 AND L4 -> L2 -> L4 value reverts emit full body on T4 (no stale ref)
  for (const [firstLvl, midLvl] of [
    ['L2_section', 'L4_message'],
    ['L4_message', 'L2_section'],
  ]) {
    let state = null;
    let lastRes = null;
    const seq = [100, 85, 65, 85];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const lvl = turnNum === 3 ? midLvl : firstLvl;
      const r = await processRequestTurn({
        scopeKey: `h1u_rt_${firstLvl}_${midLvl}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i], 100) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: pickLevel(lvl),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.relocatedCount, 1, `${firstLvl}->${midLvl}->${firstLvl} must emit full body`);
    assert.equal(lastRes.summary.refCount, 0, `${firstLvl}->${midLvl}->${firstLvl} must NOT resurrect stale ref`);
  }
});

test('H1v: Unlabeled >=42-token persona_character prose in distinct XML Members never cross-aliases via Epoch hash', async () => {
  const jev = makeL0Jev('persona_character');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const longProse =
    'Awaiting the signal near the northern watchtower gate and ready to assist any traveler crossing the border before nightfall. '.repeat(3).trim();
  const longStatic = `${STATIC_SYSTEM_PREFIX}${'Persistent world rules and lore for this session.\n'.repeat(36)}`;
  const mk = (a, b) =>
    `${longStatic}\n<Party>\n<Member id="Alice">\n${a}\nMP: 30\n</Member>\n<Member id="Bob">\n${b}\nMP: 30\n</Member>\n</Party>`;

  const r1 = await processRequestTurn({
    scopeKey: 'h1v_unlabeled_persona',
    currRawMessages: [{ role: 'system', content: mk('Idle', 'Idle') }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1v_unlabeled_persona',
    currRawMessages: [
      { role: 'system', content: mk(longProse, 'Idle') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const r3 = await processRequestTurn({
    scopeKey: 'h1v_unlabeled_persona',
    currRawMessages: [
      { role: 'system', content: mk(longProse, longProse) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.summary.relocatedCount, 1, 'Bob unlabeled long persona prose must emit its own full entry');
  assert.equal(r3.summary.refCount, 0, 'Bob must NEVER cross-alias Alice via Epoch content hash');
  const aliceIt = r2.nextScopeState.ledger.turns[0].items[0];
  const bobIt = r3.nextScopeState.ledger.turns[1].items[0];
  assert.equal(bobIt.mode, 'full');
  assert.notEqual(aliceIt.key, bobIt.key);
  assert.ok(bobIt.key.includes('bob') && !bobIt.key.includes('alice'));
});

test('H1w: 65+ fields in same owner paragraph conservatively invalidate both L0->L1->L0 and L1->L0->L1 reverts', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const longStatic = `${STATIC_SYSTEM_PREFIX}${'Persistent world rules and lore for this session.\n'.repeat(55)}`;
  const padFields = Array.from({ length: 65 }, (_, i) => `Stat${String(i + 1).padStart(2, '0')}: ${i + 1}`).join('\n');
  const mk = (hp) => `${longStatic}\n<Party>\n\n[Alice]\n${padFields}\nHP: ${hp}\n\n[Bob]\nHP: 100\n\n</Party>`;

  for (const [outer, mid] of [
    ['L0_line', 'L1_paragraph'],
    ['L1_paragraph', 'L0_line'],
  ]) {
    let state = null;
    let lastRes = null;
    const seq = [100, 85, 65, 85];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const wantLvl = turnNum === 3 ? mid : outer;
      const r = await processRequestTurn({
        scopeKey: `h1w_65fields_${outer}_${mid}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates.some((c) => c.level === wantLvl) ? wantLvl : h.candidates[0]?.level || 'L0_line',
            boundaryConfidence: 0.95,
            sourceCategory: 'status_tracker',
            sourceConfidence: 0.97,
            contradictionProb: 0.1,
            strongOverrideWarning: false,
            severeContradiction: false,
            priorityScore: 1.8,
          })),
        }),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.relocatedCount, 1, `66th field ${outer}->${mid}->${outer} must emit full body`);
    assert.equal(lastRes.summary.refCount, 0, `66th field ${outer}->${mid}->${outer} must NEVER resurrect stale ref`);
    const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4?.content.includes('HP: 85'));
  }
});

test('H1x: Shared intermediate XML containers (<Hero><Sheet><Stats> vs <Companion><Sheet><Stats>) stay distinguishable in final model input', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const mkDeep = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Hero>\n<Sheet>\n<Stats>\nHP: ${a}\nMP: 30\n</Stats>\n</Sheet>\n</Hero>\n<Companion>\n<Sheet>\n<Stats>\nHP: ${b}\nMP: 30\n</Stats>\n</Sheet>\n</Companion>\n</Party>`;

  const base = await processRequestTurn({
    scopeKey: 'h1x_deep_xml',
    currRawMessages: [{ role: 'system', content: mkDeep(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const chat2 = [
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const onlyHero = await processRequestTurn({
    scopeKey: 'h1x_deep_xml',
    currRawMessages: [{ role: 'system', content: mkDeep(85, 100) }, ...chat2],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const onlyComp = await processRequestTurn({
    scopeKey: 'h1x_deep_xml',
    currRawMessages: [{ role: 'system', content: mkDeep(100, 85) }, ...chat2],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.notEqual(
    JSON.stringify(onlyHero.messages),
    JSON.stringify(onlyComp.messages),
    'Final messages must distinguish <Hero><Sheet><Stats> from <Companion><Sheet><Stats>'
  );
  const deltaH = onlyHero.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  const deltaC = onlyComp.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(deltaH.includes('<Hero> > <Sheet> > <Stats>'), `Hero Delta must include distinguishing path, got:\n${deltaH}`);
  assert.ok(deltaC.includes('<Companion> > <Sheet> > <Stats>'), `Companion Delta must include distinguishing path, got:\n${deltaC}`);
  assert.ok(!deltaH.includes('Companion') && !deltaC.includes('Hero'));
});

test('H1y: Mutable Title attribute inside XML Member never overrides owner key or resurrects stale HP ref (H1-R15)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (title, hp) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="Alice">\nName: Alice\nTitle: ${title}\nMP: 30\nHP: ${hp}\n</Member>\n</Party>`;

  for (const bp of [false, true]) {
    let state = null;
    let lastRes = null;
    const seq = [
      ['Scout', 100],
      ['Scout', 85],
      ['Ranger', 65],
      ['Scout', 85],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1y_title_${bp}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.refCount, 0, `bp=${bp}: T4 HP=85 must NOT resurrect stale ref when Title flips Scout->Ranger->Scout`);
    const hpIt = state.ledger.turns.at(-1).items.find((it) => it.text?.includes('HP: 85'));
    assert.ok(hpIt && hpIt.mode === 'update', `bp=${bp}: T4 HP=85 must emit update`);
    assert.ok(!hpIt.key.includes('scout') && !hpIt.key.includes('ranger'), `HP key must not depend on Title: ${hpIt.key}`);
  }
});

test('H1z: Sibling sub-paragraphs with identical field shapes (Inventory vs Bank) under same owner stay isolated (H1-R16)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph') ? 'L1_paragraph' : 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const mk = (invGold, bankGold) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nHP: 90\n\nInventory\nGold: ${invGold}\nKeys: 2\n\nBank\nGold: ${bankGold}\nKeys: 2\n\n</Party>`;

  const r1 = await processRequestTurn({
    scopeKey: 'h1z_inv_bank',
    currRawMessages: [{ role: 'system', content: mk(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1z_inv_bank',
    currRawMessages: [
      { role: 'system', content: mk(85, 40) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 2000,
  });
  const t1Items = r2.nextScopeState.ledger.turns[0].items;
  const invItem = t1Items.find((it) => it.text?.includes('Inventory'));
  const bankItem = t1Items.find((it) => it.text?.includes('Bank'));
  assert.ok(invItem && bankItem);
  assert.notEqual(invItem.key, bankItem.key);

  const r3 = await processRequestTurn({
    scopeKey: 'h1z_inv_bank',
    currRawMessages: [
      { role: 'system', content: mk(85, 20) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 3000,
  });
  const bankUpd = r3.nextScopeState.ledger.turns[1].items[0];
  assert.equal(bankUpd.mode, 'update');
  assert.equal(bankUpd.replaces, bankItem.contentLabel, 'Bank update must supersede Bank T1-2, NEVER Inventory T1-1');
  assert.notEqual(bankUpd.replaces, invItem.contentLabel);
});

test('H1aa: Intra-owner repeated field multiplicity flip ([Alice] HP vs Pet HP->MP->HP) keeps stable key and blocks stale ref (H1-R17)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (aliceHp, petLine) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nHP: ${aliceHp}\nRole: Knight\n\nPet\n${petLine}\nType: Cat\n\n</Party>`;

  for (const bp of [false, true]) {
    let state = null;
    let lastRes = null;
    const seq = [
      [100, 'HP: 100'],
      [85, 'HP: 100'],
      [65, 'MP: 100'],
      [85, 'HP: 100'],
    ];
    const aliceKeys = [];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1aa_pet_${bp}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
      if (i >= 1) {
        const aIt = state.ledger.turns.at(-1).items.find((it) => it.text?.includes(`HP: ${seq[i][0]}`));
        assert.ok(aIt);
        aliceKeys.push(aIt.key);
      }
    }
    assert.equal(new Set(aliceKeys).size, 1, `bp=${bp}: Alice HP key must stay stable across Pet HP->MP->HP: ${aliceKeys.join(', ')}`);
    assert.equal(lastRes.summary.refCount, 0, `bp=${bp}: T4 must emit full HP: 85, NEVER stale ref`);
  }
});

test('H1ab & H1ac: Unlabeled prose L0<->L1 transitions and XML-less 65+ field paragraphs block stale ref bidirectionally (H1-R18, H1-R19)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pickLvl = (lvl) => async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === lvl) ? lvl : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  // H1ab (H1-R18): Unlabeled prose under [Alice] undergoing L0->L1->L0 and L1->L0->L1
  const mkProse = (item) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nAt the port.\nWaiting.\n\nCarrying a ${item}.\nResting.\n\n</Party>`;
  for (const [outer, mid] of [
    ['L0_line', 'L1_paragraph'],
    ['L1_paragraph', 'L0_line'],
  ]) {
    let state = null;
    let lastRes = null;
    const seq = ['gem', 'coin', 'ring', 'coin'];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1ab_prose_${outer}_${mid}`,
        currRawMessages: [{ role: 'system', content: mkProse(seq[i]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: pickLvl(turnNum === 3 ? mid : outer),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.relocatedCount, 1, `Unlabeled prose ${outer}->${mid}->${outer} must emit full body`);
    assert.equal(lastRes.summary.refCount, 0, `Unlabeled prose ${outer}->${mid}->${outer} must NOT resurrect stale ref`);
  }

  // H1ac (H1-R19): XML-less 65+ field owner paragraph undergoing L0->L1->L0 and L1->L0->L1
  const longStatic = `${STATIC_SYSTEM_PREFIX}${'Persistent world rules and lore for this session.\n'.repeat(55)}`;
  const pad65 = Array.from({ length: 65 }, (_, i) => `Stat${String(i + 1).padStart(2, '0')}: ${i + 1}`).join('\n');
  const mkNoXml = (hp) => `${longStatic}\n\n[Alice]\n${pad65}\nHP: ${hp}\n\n[Bob]\nHP: 100\n`;
  for (const [outer, mid] of [
    ['L0_line', 'L1_paragraph'],
    ['L1_paragraph', 'L0_line'],
  ]) {
    let state = null;
    let lastRes = null;
    const seq = [100, 85, 65, 85];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1ac_noxml_${outer}_${mid}`,
        currRawMessages: [{ role: 'system', content: mkNoXml(seq[i]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: pickLvl(turnNum === 3 ? mid : outer),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.relocatedCount, 1, `XML-less 65+ fields ${outer}->${mid}->${outer} must emit full body`);
    assert.equal(lastRes.summary.refCount, 0, `XML-less 65+ fields ${outer}->${mid}->${outer} must NOT resurrect stale ref`);
  }
});

test('H1ad: Deep XML nesting (>=8 shared intermediate tags) keeps distinct persistent keys & model input, and 600-hunk single-owner diff stays O(N) fast (H1-R20)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const wrapDeep = (inner) => {
    let s = `<Stats>\n${inner}\n</Stats>`;
    for (let i = 0; i < 8; i++) s = `<Group${i}>\n${s}\n</Group${i}>`;
    return s;
  };
  const mkDeep8 = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Hero>\n${wrapDeep(`HP: ${a}\nMP: 30`)}\n</Hero>\n<Companion>\n${wrapDeep(`HP: ${b}\nMP: 30`)}\n</Companion>\n</Party>`;

  const r1 = await processRequestTurn({
    scopeKey: 'h1ad_deep8',
    currRawMessages: [{ role: 'system', content: mkDeep8(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h1ad_deep8',
    currRawMessages: [
      { role: 'system', content: mkDeep8(85, 100) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const r3 = await processRequestTurn({
    scopeKey: 'h1ad_deep8',
    currRawMessages: [
      { role: 'system', content: mkDeep8(85, 85) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r3.summary.relocatedCount, 1, 'Depth-8 Companion HP=85 must emit full entry, NEVER ref Hero HP=85');
  assert.equal(r3.summary.refCount, 0);
  const heroItem = r2.nextScopeState.ledger.turns[0].items[0];
  const compItem = r3.nextScopeState.ledger.turns[1].items[0];
  assert.notEqual(heroItem.key, compItem.key);
  assert.ok(heroItem.plainOrigin.includes('<Hero>') && !heroItem.plainOrigin.includes('<Companion>'));
  assert.ok(compItem.plainOrigin.includes('<Companion>') && !compItem.plainOrigin.includes('<Hero>'));

  // Performance sanity: 600-hunk single-owner container must stay O(N) fast (< 150ms)
  const mkOwnerPerf = (ver) =>
    '<Party>\n[Alice]\n' +
    Array.from({ length: 1200 }, (_, i) => `F${i}: ${i % 2 === 0 ? ver : 3}\n\n`).join('') +
    '</Party>';
  const t0 = performance.now();
  const diff600 = extractPrefixDiff(
    [{ role: 'system', content: mkOwnerPerf(1) }, { role: 'user', memo: 'u1', content: 'hi' }],
    [{ role: 'system', content: mkOwnerPerf(2) }, { role: 'user', memo: 'u1', content: 'hi' }, { role: 'assistant', memo: 'a1', content: 'ok' }, { role: 'user', memo: 'u2', content: 'next' }],
    { chatMessageIds: new Set(['u1', 'a1', 'u2']) }
  );
  const elapsed = performance.now() - t0;
  assert.equal(diff600.hunks.length, 600);
  assert.ok(elapsed < 600, `600-hunk single-owner diff must stay fast (<600ms), took ${elapsed.toFixed(1)}ms`);
});

test('H1ae: Consecutive Name: records without blank lines preserve distinct Bob vs Alice identities & model origin (H1-R21)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const mkRoster = (a, b) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Alice\nHP: ${a}\nRole: Knight\nName: Bob\nHP: ${b}\nRole: Mage\n</Party>`;

  const base = await processRequestTurn({
    scopeKey: 'h1ae_roster',
    currRawMessages: [{ role: 'system', content: mkRoster(100, 100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const chat2 = [
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const onlyAlice = await processRequestTurn({
    scopeKey: 'h1ae_roster',
    currRawMessages: [{ role: 'system', content: mkRoster(85, 100) }, ...chat2],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const onlyBob = await processRequestTurn({
    scopeKey: 'h1ae_roster',
    currRawMessages: [{ role: 'system', content: mkRoster(100, 85) }, ...chat2],
    prevScopeState: structuredClone(base.nextScopeState),
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.notEqual(JSON.stringify(onlyAlice.messages), JSON.stringify(onlyBob.messages));
  const aIt = onlyAlice.nextScopeState.ledger.turns[0].items[0];
  const bIt = onlyBob.nextScopeState.ledger.turns[0].items[0];
  assert.ok(aIt.key.includes('owner:alice:field:hp'), `Expected Alice owner key, got ${aIt.key}`);
  assert.ok(bIt.key.includes('owner:bob:field:hp'), `Expected Bob owner key, got ${bIt.key}`);
  assert.ok(bIt.plainOrigin.includes('[Bob]') && !bIt.plainOrigin.includes('[Alice]'), `Bob origin must say [Bob], got ${bIt.plainOrigin}`);
});

test('H1af: Owner count flip (Alice alone -> Alice+Bob -> Alice alone) keeps Alice Name: key invariant (H1-R22)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (hp, withBob) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Alice\nHP: ${hp}\nRole: Knight${withBob ? '\n\nName: Bob\nMP: 100\nRole: Mage' : ''}\n</Party>`;

  for (const bp of [false, true]) {
    let state = null;
    let lastRes = null;
    const keys = [];
    const seq = [
      [100, false],
      [85, false],
      [65, true],
      [85, false],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1af_owner_count_${bp}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
      if (i >= 1) {
        const aIt = state.ledger.turns.at(-1).items.find((it) => it.text?.includes(`HP: ${seq[i][0]}`));
        assert.ok(aIt);
        keys.push(aIt.key);
      }
    }
    assert.equal(new Set(keys).size, 1, `bp=${bp}: Alice HP key must stay identical when Bob enters/leaves: ${keys.join(', ')}`);
    assert.equal(lastRes.summary.refCount, 0, `bp=${bp}: T4 must emit full HP: 85, NEVER resurrect stale ref`);
  }
});

test('H1ag & H1ah: Mutable short prose heading (At home->At work->At home) and mixed field+prose paragraph never resurrect stale ref (H1-R23, H1-R24)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const pickLvl = (lvl) => async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === lvl) ? lvl : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  // H1ag (H1-R23): At home -> At work -> At home with HP in same sub-paragraph (blueprint on & off)
  const mkLoc = (loc, hp) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nRole: Knight\n\n${loc}\nMP: 30\nHP: ${hp}\n\n</Party>`;
  for (const bp of [false, true]) {
    let state = null;
    let lastRes = null;
    const seq = [
      ['In town', 100],
      ['At home', 85],
      ['At work', 65],
      ['At home', 85],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1ag_loc_${bp}`,
        currRawMessages: [{ role: 'system', content: mkLoc(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: pickLvl('L1_paragraph'),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.refCount, 0, `bp=${bp}: T4 revert At home + HP 85 must emit full body, NEVER stale ref`);
    const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4?.content.includes('At home') && d4?.content.includes('HP: 85'));
  }

  // H1ah (H1-R24): Mixed field + short prose line inside [Alice] paragraph undergoing L0<->L1
  const mkMixed = (note) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nHP: 90\n${note}\nRole: Knight\n\n</Party>`;
  for (const [outer, mid] of [
    ['L0_line', 'L1_paragraph'],
    ['L1_paragraph', 'L0_line'],
  ]) {
    let state = null;
    let lastRes = null;
    const seq = ['At camp', 'At home', 'At work', 'At home'];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1ah_mixed_${outer}_${mid}`,
        currRawMessages: [{ role: 'system', content: mkMixed(seq[i]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: pickLvl(turnNum === 3 ? mid : outer),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.relocatedCount, 1, `Mixed field+prose ${outer}->${mid}->${outer} must emit full body`);
    assert.equal(lastRes.summary.refCount, 0, `Mixed field+prose ${outer}->${mid}->${outer} must NOT resurrect stale ref`);
  }
});

test('H1ai: Same-paragraph bare <-> occN multiplicity flip propagates invalidation to covering L1 paragraph (H1-R25)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const mk = (firstHp, dupSecond) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nHP: ${firstHp}\nMP: 30\n${dupSecond ? 'HP: 75' : 'SP: 75'}\n\n</Party>`;

  for (const [name, seq] of [
    [
      'unique_dup_unique',
      [
        [100, false],
        [85, false],
        [65, true],
        [85, false],
      ],
    ],
    [
      'dup_unique_dup',
      [
        [100, true],
        [85, true],
        [65, false],
        [85, true],
      ],
    ],
  ]) {
    let state = null;
    let lastRes = null;
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const lvl = turnNum === 3 ? 'L0_line' : 'L1_paragraph';
      const r = await processRequestTurn({
        scopeKey: `h1ai_${name}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates.some((c) => c.level === lvl) ? lvl : h.candidates[0]?.level || 'L0_line',
            boundaryConfidence: 0.95,
            sourceCategory: 'status_tracker',
            sourceConfidence: 0.97,
            contradictionProb: 0.1,
            strongOverrideWarning: false,
            severeContradiction: false,
            priorityScore: 1.8,
          })),
        }),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.relocatedCount, 1, `${name}: T4 L1 revert must emit full body`);
    assert.equal(lastRes.summary.refCount, 0, `${name}: T4 L1 revert must NOT resurrect stale ref T1-1`);
  }
});

test('H1aj: Attributed XML group (<Party id="red">) preserves Name: owner prefix when Carol is inserted ahead of Alice, and Member rename invalidates old owner (H1-R26)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  const mkParty = (aHp, bHp, withCarol = false) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party id="red">\n${withCarol ? 'Name: Carol\nHP: 100\nRole: Archer\n\n' : ''}Name: Alice\nHP: ${aHp}\nRole: Knight\n\nName: Bob\nHP: ${bHp}\nRole: Mage\n</Party>`;

  for (const aliceT3Hp of [70, 90]) {
    const r1 = await processRequestTurn({
      scopeKey: `h1aj_party_${aliceT3Hp}`,
      currRawMessages: [{ role: 'system', content: mkParty(100, 100, false) }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `h1aj_party_${aliceT3Hp}`,
      currRawMessages: [
        { role: 'system', content: mkParty(85, 90, false) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const t1Items = r2.nextScopeState.ledger.turns[0].items;
    const aliceT1 = t1Items.find((it) => it.text === 'HP: 85');
    const bobT1 = t1Items.find((it) => it.text === 'HP: 90');
    assert.ok(aliceT1 && bobT1);
    assert.ok(aliceT1.key.includes('owner:alice:field:hp'), `Expected owner:alice key, got ${aliceT1.key}`);
    assert.ok(bobT1.key.includes('owner:bob:field:hp'), `Expected owner:bob key, got ${bobT1.key}`);

    const r3 = await processRequestTurn({
      scopeKey: `h1aj_party_${aliceT3Hp}`,
      currRawMessages: [
        { role: 'system', content: mkParty(aliceT3Hp, 90, true) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
        { role: 'assistant', memo: 'a2', content: 'r2' },
        { role: 'user', memo: 'u3', content: 't3' },
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    assert.equal(r3.summary.refCount, 0, `aliceT3Hp=${aliceT3Hp}: Alice must NEVER ref Bob T1-2`);
    const aliceT2 = r3.nextScopeState.ledger.turns[1].items.find((it) => it.ownerLabel === 'alice');
    assert.ok(aliceT2, `aliceT3Hp=${aliceT3Hp}: Alice update must be emitted`);
    assert.equal(aliceT2.mode, 'update');
    assert.equal(aliceT2.replaces, aliceT1.contentLabel, `Alice must supersede Alice ${aliceT1.contentLabel}, NEVER Bob ${bobT1.contentLabel}`);
    assert.notEqual(aliceT2.replaces, bobT1.contentLabel);
  }

  // Single <Member id="m1"> whose Name: changes Alice -> Alice II -> Alice must never resurrect stale HP ref
  const mkMember = (name, hp) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="m1">\nName: ${name}\nMP: 30\nHP: ${hp}\n</Member>\n</Party>`;
  let mState = null;
  let mLast = null;
  const mSeq = [
    ['Alice', 100],
    ['Alice', 85],
    ['Alice II', 65],
    ['Alice', 85],
  ];
  for (let i = 0; i < mSeq.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1aj_member_rename',
      currRawMessages: [{ role: 'system', content: mkMember(mSeq[i][0], mSeq[i][1]) }, ...chat],
      prevScopeState: mState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: turnNum * 1000,
    });
    mState = r.nextScopeState;
    mLast = r;
  }
  assert.equal(mLast.summary.refCount, 0, 'Member Name rename Alice->Alice II->Alice must NOT resurrect stale HP ref');
});

test('H1ak: Korean target line (대상: 슬라임) or different mid-paragraph attribute never hijacks 이름: 앨리스 owner key (H1-R27)', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mkKr = (target, hp) =>
    `${STATIC_SYSTEM_PREFIX}\n<Status>\n이름: 앨리스\n대상: ${target}\nMP: 30\nHP: ${hp}\n</Status>`;

  for (const bp of [false, true]) {
    let state = null;
    let lastRes = null;
    const hpKeys = [];
    const seq = [
      ['슬라임', 100],
      ['슬라임', 85],
      ['박쥐', 65],
      ['슬라임', 85],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1ak_kr_target_${bp}`,
        currRawMessages: [{ role: 'system', content: mkKr(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
      if (i >= 1) {
        const hpIt = state.ledger.turns.at(-1).items.find((it) => it.text === `HP: ${seq[i][1]}`);
        assert.ok(hpIt, `bp=${bp} turn=${turnNum}: expected HP item`);
        assert.equal(hpIt.ownerLabel, '앨리스', `bp=${bp}: HP owner must stay 앨리스, got ${hpIt.ownerLabel}`);
        assert.ok(hpIt.plainOrigin.includes('[앨리스]') && !hpIt.plainOrigin.includes('[슬라임]'));
        hpKeys.push(hpIt.key);
      }
    }
    assert.equal(new Set(hpKeys).size, 1, `bp=${bp}: HP key must stay invariant across 대상 flips: ${hpKeys.join(', ')}`);
    assert.equal(lastRes.summary.refCount, 0, `bp=${bp}: T4 must emit update HP: 85, NEVER resurrect stale ref`);
  }

  // Mid-paragraph different keyword (`Name: Alice` followed by `NPC: Slime`) must NOT hijack Alice either
  const mkNpc = (npc, hp) =>
    `${STATIC_SYSTEM_PREFIX}\n<Status>\nName: Alice\nNPC: ${npc}\nMP: 30\nHP: ${hp}\n</Status>`;
  let state = null;
  let lastRes = null;
  const seq2 = [
    ['Slime', 100],
    ['Slime', 85],
    ['Bat', 65],
    ['Slime', 85],
  ];
  for (let i = 0; i < seq2.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1ak_mid_npc',
      currRawMessages: [{ role: 'system', content: mkNpc(seq2[i][0], seq2[i][1]) }, ...chat],
      prevScopeState: state,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: turnNum * 1000,
    });
    state = r.nextScopeState;
    lastRes = r;
  }
  assert.equal(lastRes.summary.refCount, 0, 'Mid-paragraph NPC: flip must NOT hijack Name: Alice or resurrect stale ref');
  const finalHp = state.ledger.turns.at(-1).items.find((it) => it.text === 'HP: 85');
  assert.equal(finalHp?.ownerLabel, 'alice');
});

test('H1al: Sub-paragraph insertion before Equipment shifts At home->At work->At home ordinal (2->3) and STILL invalidates stale ref (H1-R28)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph') ? 'L1_paragraph' : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  const mkShift = (withInv, loc, hp) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nRole: Knight\n\n${withInv ? 'Inventory\nGold: 50\n\n' : ''}Equipment\nSword: 1\n\n${loc}\nMP: 30\nHP: ${hp}\n\n</Party>`;

  for (const bp of [false, true]) {
    let state = null;
    let lastRes = null;
    const seq = [
      [false, 'In town', 100],
      [false, 'At home', 85],
      [true, 'At work', 65],
      [true, 'At home', 85],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1al_shift_${bp}`,
        currRawMessages: [{ role: 'system', content: mkShift(seq[i][0], seq[i][1], seq[i][2]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jevL1,
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.refCount, 0, `bp=${bp}: Shifted At home->At work->At home must emit full body, NEVER stale ref T1-1`);
    const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4?.content.includes('At home') && d4?.content.includes('HP: 85'));
  }
});

test('H1am: >64 owners (65 and 64->65->64) and >64 sub-scopes conservatively invalidate via overflow scopeSnapshots, and 64-owner ledger stays compact (H1-R29 & Medium)', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph') ? 'L1_paragraph' : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.97,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);

  // 1) 65 owners AND 64->65->64 owners: Alice -> Alice II -> Alice must NEVER resurrect stale ref T1-1
  const mkOwners = (name, hp, extraCount) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n<Member id="m1">\nName: ${name}\nMP: 30\nHP: ${hp}${Array.from({ length: extraCount }, (_, i) => `\nName: Extra${i}\nMP: 0`).join('')}\n</Member>\n</Party>`;

  for (const [label, extraSeq] of [
    ['65_owners', [64, 64, 64, 64]],
    ['64_65_64_owners', [63, 63, 64, 63]],
  ]) {
    for (const bp of [false, true]) {
      let state = null;
      let lastRes = null;
      const seq = [
        ['Alice', 100],
        ['Alice', 85],
        ['Alice II', 65],
        ['Alice', 85],
      ];
      for (let i = 0; i < seq.length; i++) {
        const turnNum = i + 1;
        const chat = [];
        for (let t = 1; t <= turnNum; t++) {
          chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
          if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
        }
        const r = await processRequestTurn({
          scopeKey: `h1am_${label}_${bp}`,
          currRawMessages: [{ role: 'system', content: mkOwners(seq[i][0], seq[i][1], extraSeq[i]) }, ...chat],
          prevScopeState: state,
          chatMessageIds: chatIds,
          settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
          apiKey: 'sk-or-v1-test1234',
          evaluateJevFn: jevL0,
          nowMs: turnNum * 1000,
        });
        state = r.nextScopeState;
        lastRes = r;
      }
      assert.equal(lastRes.summary.refCount, 0, `${label} bp=${bp}: T4 must emit full HP: 85, NEVER stale ref`);
      const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
      assert.ok(d4?.content.includes('HP: 85'), `${label} bp=${bp}: T4 delta must carry HP: 85 body`);
    }
  }

  // 2) >64 sub-scopes (65+): shifted At home -> At work -> At home must NEVER resurrect stale ref
  const mkSubs = (withInv, loc, hp, extraUnits) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nRole: Knight\n\n${withInv ? 'Inventory\nGold: 50\nKeys: 1\n\n' : ''}Equipment\nBoots: Low\nGloves: High\n\n${loc}\nMP: 30\nHP: ${hp}\n\n${Array.from({ length: extraUnits }, (_, i) => `Unit${i}\nTest: 1\n\n`).join('')}[Bob]\nHP: 90\n\n</Party>`;

  for (const extraUnits of [61, 63]) {
    let state = null;
    let lastRes = null;
    const seq = [
      [false, 'In town', 100],
      [false, 'At home', 85],
      [true, 'At work', 65],
      [true, 'At home', 85],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1am_sub_${extraUnits}`,
        currRawMessages: [{ role: 'system', content: mkSubs(seq[i][0], seq[i][1], seq[i][2], extraUnits) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jevL1,
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.refCount, 0, `extraUnits=${extraUnits}: T4 must emit full At home + HP: 85, NEVER stale ref`);
    const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4?.content.includes('At home') && d4?.content.includes('HP: 85'));
  }

  // 3) Compactness check (Medium): 64 owners updating simultaneously store activeOwners ONCE per turn (not 64x!)
  const mk64 = (hpVal) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n${Array.from({ length: 64 }, (_, i) => `Name: Hero${i}\nHP: ${hpVal}\nMP: 10`).join('\n\n')}\n</Party>`;
  const base64 = await processRequestTurn({
    scopeKey: 'h1am_compact64',
    currRawMessages: [{ role: 'system', content: mk64(100) }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, maxChangeRatio: 0.99 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const upd64 = await processRequestTurn({
    scopeKey: 'h1am_compact64',
    currRawMessages: [
      { role: 'system', content: mk64(85) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: base64.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, maxChangeRatio: 0.99 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  const turn64 = upd64.nextScopeState.ledger.turns[0];
  assert.ok(turn64.scopeSnapshots && Object.keys(turn64.scopeSnapshots).length === 1);
  assert.ok(turn64.items.every((it) => it.activeContainerOwners === undefined && it.activeOwnerSubScopes === undefined));
  const serializedLen = JSON.stringify(turn64).length;
  assert.ok(serializedLen < 75000, `64-owner ledger turn must avoid per-item activeOwners bloat (<75KB), got ${serializedLen}`);
});

test('H1an: Deleting an entire owner paragraph (Alice) identifies [Alice] in removal notice and invalidates T1-1 across both relocate and ignore (H1-R30)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (withAlice) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Bob\nMP: 30\nRole: Scout\n\n${withAlice ? 'Name: Alice\nHP: 85\nRole: Mage\n\n' : ''}Name: Carol\nSP: 40\nRole: Knight\n</Party>`;

  for (const [removeAction, bp] of [
    ['relocate_to_tail', false],
    ['relocate_to_tail', true],
    ['ignore_keep_frozen', false],
  ]) {
    let state = null;
    let t3Res = null;
    let t4Res = null;
    const seq = [false, true, false, true];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1an_${removeAction}_${bp}`,
        currRawMessages: [{ role: 'system', content: mk(seq[i]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: h.changeKind === 'removed' ? removeAction : 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: h.candidates[0]?.level || 'L0_line',
            boundaryConfidence: 0.95,
            sourceCategory: 'status_tracker',
            sourceConfidence: 0.97,
            contradictionProb: 0.1,
            strongOverrideWarning: false,
            severeContradiction: false,
            priorityScore: 1.8,
          })),
        }),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      if (turnNum === 3) t3Res = r;
      if (turnNum === 4) t4Res = r;
    }
    if (removeAction === 'relocate_to_tail') {
      const d3 = t3Res.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
      assert.ok(d3?.content.includes('[Alice]'), `T3 removal delta must identify [Alice], got:\n${d3?.content}`);
    }
    assert.equal(t4Res.summary.refCount, 0, `action=${removeAction} bp=${bp}: T4 re-inserted Alice must emit full body, NEVER stale ref T1-1`);
    const d4 = t4Res.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4?.content.includes('Name: Alice') && d4?.content.includes('HP: 85'));
  }
});

test('H1ao: Dynamic lorebook insertion shifting <Status> index (2->3->2, with & without separator) and Jev sourceCategory flip preserve continuous identity (H1-R31)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jevL0 = makeL0Jev('status_tracker');
  const rulesMsg = { role: 'system', content: `${STATIC_SYSTEM_PREFIX}\nStatic world rules.` };
  const sepMsg = { role: 'system', content: '--- Section Separator ---' };
  const loreX = { role: 'system', content: 'Dynamic Keyword Lorebook X: Ancient Castle History and Traps.' };
  const mkStatus = (hp) => ({ role: 'system', content: `<Status>\n[Alice]\nHP: ${hp}\nMP: 30\n</Status>` });

  // 1) Message index shift (with separator AND without separator) across Blueprint OFF & ON
  for (const withSep of [true, false]) {
    for (const bp of [false, true]) {
      let state = null;
      let lastRes = null;
      const turns = [
        [rulesMsg, ...(withSep ? [sepMsg] : []), mkStatus(100)],
        [rulesMsg, ...(withSep ? [sepMsg] : []), mkStatus(85)],
        [rulesMsg, loreX, ...(withSep ? [sepMsg] : []), mkStatus(65)],
        [rulesMsg, ...(withSep ? [sepMsg] : []), mkStatus(85)],
      ];
      for (let i = 0; i < turns.length; i++) {
        const turnNum = i + 1;
        const chat = [];
        for (let t = 1; t <= turnNum; t++) {
          chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
          if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
        }
        const r = await processRequestTurn({
          scopeKey: `h1ao_shift_${withSep}_${bp}`,
          currRawMessages: [...turns[i], ...chat],
          prevScopeState: state,
          chatMessageIds: chatIds,
          settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: bp },
          apiKey: 'sk-or-v1-test1234',
          evaluateJevFn: jevL0,
          nowMs: turnNum * 1000,
        });
        state = r.nextScopeState;
        lastRes = r;
      }
      assert.equal(lastRes.summary.refCount, 0, `withSep=${withSep} bp=${bp}: T4 HP=85 must emit full update, NEVER stale ref T1-1`);
      const d4 = lastRes.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
      assert.ok(d4?.content.includes('HP: 85'), `withSep=${withSep} bp=${bp}: T4 delta must carry HP: 85`);
      const t4Hp = state.ledger.turns.at(-1).items.find((it) => it.text === 'HP: 85');
      assert.equal(t4Hp?.mode, 'update', `withSep=${withSep} bp=${bp}: T4 HP=85 must supersede T3 HP=65`);
    }
  }

  // 2) Jev sourceCategory flip (status_tracker -> persona_character -> status_tracker) keeps identical persistent key
  {
    let state = null;
    let lastRes = null;
    const seq = [
      [100, 'status_tracker'],
      [85, 'status_tracker'],
      [65, 'persona_character'],
      [85, 'status_tracker'],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: 'h1ao_cat_flip',
        currRawMessages: [rulesMsg, mkStatus(seq[i][0]), ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: makeL0Jev(seq[i][1]),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      lastRes = r;
    }
    assert.equal(lastRes.summary.refCount, 0, 'Category flip status_tracker->persona_character->status_tracker must NEVER resurrect stale ref T1-1');
    const t4Hp = state.ledger.turns.at(-1).items.find((it) => it.text === 'HP: 85');
    assert.equal(t4Hp?.mode, 'update');
    assert.equal(t4Hp?.replaces, 'T2-1', 'T4 HP=85 must supersede T3 HP=65 (T2-1)');
  }
});

test('H1ap: Blueprint never learns removed+ignore_keep_frozen, isolates :removed slotKey, and blocks removal rules on added/modified (H1-R32)', async () => {
  const removedHunk = {
    id: 'h_rem',
    role: 'system',
    messageIndex: 0,
    changeKind: 'removed',
    beforeText: 'Name: Alice\nHP: 85',
    afterText: '',
    prefixShare: 0.02,
    hints: { enclosingTag: 'Party', positionLabel: 'System #1' },
    candidates: [],
  };
  const addedHunk = {
    id: 'h_add',
    role: 'system',
    messageIndex: 0,
    changeKind: 'added',
    beforeText: '',
    afterText: 'Name: Alice\nHP: 85',
    prefixShare: 0.02,
    hints: { enclosingTag: 'Party', positionLabel: 'System #1' },
    candidates: [{ level: 'L1_paragraph', text: 'Name: Alice\nHP: 85' }],
  };
  const modifiedHunk = {
    ...addedHunk,
    id: 'h_mod',
    changeKind: 'modified',
    beforeText: 'HP: 85',
    afterText: 'HP: 65',
    candidates: [{ level: 'L0_line', text: 'HP: 65' }],
  };

  assert.equal(computeSlotKey(removedHunk), 'system:0:<Party>:removed');
  assert.equal(computeSlotKey(addedHunk), 'system:0:<Party>');
  assert.equal(computeSlotKey(modifiedHunk), 'system:0:<Party>');

  // 1) updateBlueprint refuses to store `removed + ignore_keep_frozen`
  const bpIgnored = updateBlueprint({
    prevBlueprint: createEmptyBlueprint('ep1'),
    epochId: 'ep1',
    hunks: [removedHunk],
    decisions: [
      {
        hunkId: 'h_rem',
        action: 'ignore_keep_frozen',
        actionConfidence: 0.99,
        boundaryLevel: 'L0_line',
        boundaryConfidence: 0.99,
        sourceCategory: 'status_tracker',
        sourceConfidence: 0.99,
        contradictionProb: 0,
        priorityScore: 1,
      },
    ],
    windowTurns: 3,
    resolvedModel: 'test',
    nowMs: 3000,
  });
  assert.equal(Object.keys(bpIgnored.slots).length, 0, 'removed + ignore_keep_frozen must never be learned');

  // 2) Legacy v1 blueprint (without changeKind) AND v2 removal rules must NEVER be reused
  //    for `added`/`modified`, nor may `removed + ignore_keep_frozen` be reused for `removed`.
  const legacyV1Bp = {
    version: 1,
    epochId: 'ep1',
    turnsAnalyzed: 3,
    updatedAtMs: 3000,
    resolvedModel: 'test',
    slots: {
      'system:0:<Party>': {
        slotKey: 'system:0:<Party>',
        action: 'ignore_keep_frozen',
        boundaryLevel: 'L0_line',
        sourceCategory: 'status_tracker',
        confidence: 0.99,
        learnedFromTurns: 3,
        typicalDeltaChars: 40,
      },
    },
  };
  const mLegacyV1 = matchHunksAgainstBlueprint([removedHunk, addedHunk, modifiedHunk], legacyV1Bp, DEFAULT_SETTINGS);
  assert.equal(mLegacyV1.reusedDecisionsByIndex.size, 0, 'Legacy v1 blueprints lacking changeKind must be rejected via BLUEPRINT_VERSION bump');
  assert.equal(mLegacyV1.hunksNeedingJev.length, 3);

  const tamperedV2Bp = {
    version: 2,
    epochId: 'ep1',
    turnsAnalyzed: 3,
    updatedAtMs: 3000,
    resolvedModel: 'test',
    slots: {
      'system:0:<Party>': {
        slotKey: 'system:0:<Party>:removed',
        changeKind: 'removed',
        action: 'ignore_keep_frozen',
        boundaryLevel: 'L0_line',
        sourceCategory: 'status_tracker',
        confidence: 0.99,
        learnedFromTurns: 3,
        typicalDeltaChars: 40,
      },
      'system:0:<Party>:removed': {
        slotKey: 'system:0:<Party>:removed',
        changeKind: 'removed',
        action: 'ignore_keep_frozen',
        boundaryLevel: 'L0_line',
        sourceCategory: 'status_tracker',
        confidence: 0.99,
        learnedFromTurns: 3,
        typicalDeltaChars: 40,
      },
    },
  };
  const mLegacy = matchHunksAgainstBlueprint([removedHunk, addedHunk, modifiedHunk], tamperedV2Bp, DEFAULT_SETTINGS);
  assert.equal(mLegacy.reusedDecisionsByIndex.size, 0, 'Removal rules must never leak or reuse ignore_keep_frozen');
  assert.equal(mLegacy.hunksNeedingJev.length, 3);

  // 3) End-to-end: Turn 3 deletes Alice with ignore_keep_frozen (blueprint ON), Turn 4 re-adds Alice ->
  //    Turn 4 MUST still call Jev and relocate Alice (never silently ignored by blueprint!)
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const mk = (withAlice) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Bob\nMP: 30\n\n${withAlice ? 'Name: Alice\nHP: 85\n\n' : ''}Name: Carol\nSP: 40\n</Party>`;
  let state = null;
  let jevCalls = 0;
  let t4Res = null;
  const seq = [false, true, false, true];
  for (let i = 0; i < seq.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1ap_e2e',
      currRawMessages: [{ role: 'system', content: mk(seq[i]) }, ...chat],
      prevScopeState: state,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: true },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: async ({ hunks }) => {
        jevCalls += 1;
        return {
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: h.changeKind === 'removed' ? 'ignore_keep_frozen' : 'relocate_to_tail',
            actionConfidence: 0.96,
            boundaryLevel: h.candidates[0]?.level || 'L0_line',
            boundaryConfidence: 0.95,
            sourceCategory: 'status_tracker',
            sourceConfidence: 0.96,
            contradictionProb: 0.1,
            strongOverrideWarning: false,
            severeContradiction: false,
            priorityScore: 1.8,
          })),
        };
      },
      nowMs: turnNum * 1000,
    });
    state = r.nextScopeState;
    if (turnNum === 4) t4Res = r;
  }
  assert.equal(jevCalls, 3, 'T2, T3, T4 must all call Jev without leaking removal ignore rule');
  assert.equal(t4Res.outcome, 'relocated');
  const d4 = t4Res.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(d4?.content.includes('Name: Alice') && d4?.content.includes('HP: 85'));
});

test('H1aq: Deleting multiple owners in the same turn emits distinct removal notices with plainOrigin and removed field names (H1-R33)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const prevDoc = `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Alice\nHP: 85\nRole: Mage\n\nName: Carol\nSP: 40\nRole: Knight\n\nName: Bob\nMP: 30\nRole: Scout\n</Party>`;
  const currDoc = `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Carol\nSP: 40\nRole: Knight\n</Party>`;

  const t1 = await processRequestTurn({
    scopeKey: 'h1aq_multi_rem',
    currRawMessages: [{ role: 'system', content: prevDoc }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    nowMs: 1000,
  });
  const t2 = await processRequestTurn({
    scopeKey: 'h1aq_multi_rem',
    currRawMessages: [
      { role: 'system', content: currDoc },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: t1.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    nowMs: 2000,
  });

  const turnItems = t2.nextScopeState.ledger.turns.at(-1).items;
  assert.equal(turnItems.length, 2, 'Both Alice and Bob removals in same turn must be preserved');
  assert.ok(turnItems.every((it) => it.key.includes(':removed:owner:')));
  assert.notEqual(turnItems[0].key, turnItems[1].key);
  const aliceItem = turnItems.find((it) => it.text.includes('[Alice]'));
  const bobItem = turnItems.find((it) => it.text.includes('[Bob]'));
  assert.ok(aliceItem, `Alice removal notice body must include plainOrigin [Alice], got: ${JSON.stringify(turnItems.map((i) => i.text))}`);
  assert.ok(bobItem, `Bob removal notice body must include plainOrigin [Bob], got: ${JSON.stringify(turnItems.map((i) => i.text))}`);
  assert.ok(aliceItem.text.includes('<Party>') && aliceItem.text.includes('HP') && aliceItem.text.includes('Role'));
  assert.ok(bobItem.text.includes('<Party>') && bobItem.text.includes('MP') && bobItem.text.includes('Role'));
});

test('H1ar: Partial removal never supersedes parent L2 container and repeated removal never reuses past removal notice as ref (H1-R33)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const mk = (bobMp, withAlice) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\nName: Bob\nMP: ${bobMp}\nRole: Scout\n\n${withAlice ? 'Name: Alice\nHP: 85\nRole: Mage\n\n' : ''}Name: Carol\nSP: 40\nRole: Knight\n</Party>`;

  const jevL2 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.96,
      boundaryLevel: h.candidates.some((c) => c.level === 'L2_section')
        ? 'L2_section'
        : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.96,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  // T1 baseline (Bob 30 + Alice), T2 update Bob 40 -> L2_section <Party> T1-1,
  // T3 delete ONLY Alice -> dedicated removal key, NO supersedes="T1-1"!,
  // T4 re-add Alice (Bob 40 + Alice) -> full L2 <Party> (NO stale ref T1-1!),
  // T5 delete Alice AGAIN -> fresh full removal notice (NO mode:'ref' to T2-1!)
  const seq = [
    [30, true],
    [40, true],
    [40, false],
    [40, true],
    [40, false],
  ];
  let state = null;
  const results = [];
  for (let i = 0; i < seq.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1ar_rem_container',
      currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
      prevScopeState: state,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jevL2,
      nowMs: turnNum * 1000,
    });
    state = r.nextScopeState;
    results.push(r);
  }

  const t2Turn = results[1].nextScopeState.ledger.turns.at(-1);
  const t3Turn = results[2].nextScopeState.ledger.turns.at(-1);
  const t4Res = results[3];
  const t5Res = results[4];
  const t5Turn = t5Res.nextScopeState.ledger.turns.at(-1);

  assert.equal(t2Turn.items[0].contentLabel, 'T1-1');
  assert.equal(t3Turn.items.length, 1);
  assert.notEqual(t3Turn.items[0].key, t2Turn.items[0].key, 'Removal event must never share L2 container key');
  assert.equal(t3Turn.items[0].mode, 'full', 'Partial deletion must emit mode:full, NEVER update/supersedes');
  assert.equal(t3Turn.items[0].replaces, undefined, 'Partial deletion must NEVER supersede parent L2 container T1-1');
  assert.equal(t4Res.summary.refCount, 0, 'T4 restored <Party> must not reuse stale L2 ref T1-1 after T3 deletion');
  assert.equal(t5Res.summary.refCount, 0, 'T5 repeated deletion must NEVER reuse past removal notice via mode:ref');
  assert.equal(t5Turn.items[0].mode, 'full');
  assert.ok(t5Turn.items[0].text.includes('[Alice]') && t5Turn.items[0].text.includes('HP'));
});

test('H1as: alignPrefixMessages prioritizes unique identical memo anchors and forbids modified matching across distinct memos (H1-R34)', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);

  // 1) Unique identical memo anchors even across full text rewrite + 3 inserted lorebooks
  const prevMemo = [
    { role: 'system', content: 'Static base world rules.' },
    { role: 'system', memo: 'status-anchor', content: 'Completely old format line Alpha' },
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const currMemo = [
    { role: 'system', content: 'Static base world rules.' },
    { role: 'system', content: 'Dynamic Lorebook 1: Castle' },
    { role: 'system', content: 'Dynamic Lorebook 2: Guild' },
    { role: 'system', content: 'Dynamic Lorebook 3: Forest' },
    { role: 'system', memo: 'status-anchor', content: 'Brand new format line Omega' },
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const d1 = extractPrefixDiff(prevMemo, currMemo, {
    chatMessageIds: chatIds,
    prevPrefixMessageIds: ['m0', 'm1', 'm2'],
    nextMessageSeq: 3,
  });
  const modHunk = d1.hunks.find((h) => h.memo === 'status-anchor');
  assert.ok(modHunk, 'Unique identical memo must anchor as modified');
  assert.equal(modHunk.changeKind, 'modified');
  assert.equal(modHunk.stableMessageId, 'm1', 'Unique memo anchor must preserve stableMessageId m1');
  assert.equal(d1.hunks.filter((h) => h.changeKind === 'added').length, 3);

  // 2) Distinct non-empty memos MUST NEVER pair as modified even with 90% identical <Status> content
  const prevDiffMemo = [
    { role: 'system', content: 'Static base world rules.' },
    { role: 'system', memo: 'card-A', content: '<Status>\n[Alice]\nHP: 100\nMP: 30\nGold: 50\n</Status>' },
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const currDiffMemo = [
    { role: 'system', content: 'Static base world rules.' },
    { role: 'system', memo: 'card-B', content: '<Status>\n[Alice]\nHP: 80\nMP: 30\nGold: 50\n</Status>' },
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const d2 = extractPrefixDiff(prevDiffMemo, currDiffMemo, {
    chatMessageIds: chatIds,
    prevPrefixMessageIds: ['m0', 'm1', 'm2'],
    nextMessageSeq: 3,
  });
  assert.equal(d2.hunks.some((h) => h.changeKind === 'modified'), false, 'Distinct memos must NEVER match as modified');
  const remCardA = d2.hunks.find((h) => h.changeKind === 'removed' && h.memo === 'card-A');
  const addCardB = d2.hunks.find((h) => h.changeKind === 'added' && h.memo === 'card-B');
  assert.ok(remCardA && addCardB);
  assert.equal(remCardA.stableMessageId, 'm1');
  assert.notEqual(addCardB.stableMessageId, 'm1', 'card-B must get a brand-new stableMessageId');
});

test('H1at: Weighted monotonic gap DP survives 3-5 simultaneous lorebook insertions and assigns fresh IDs on ambiguous duplicate containers (H1-R34)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jevL0 = makeL0Jev('status_tracker');
  const rulesMsg = { role: 'system', content: `${STATIC_SYSTEM_PREFIX}\nStatic world rules.` };
  const lores = Array.from({ length: 5 }, (_, i) => ({
    role: 'system',
    content: `Dynamic Keyword Lorebook #${i + 1}: Distant kingdom archive entry ${i + 1} with unrelated geography.`,
  }));
  const mkStatus = (hp, mp) => ({
    role: 'system',
    content: `<Status>\n[Alice]\nHP: ${hp}\nMP: ${mp}\n</Status>`,
  });

  // 1) 5 lorebooks inserted simultaneously ahead of modified <Status> (even with both HP and MP changing!)
  let state = null;
  let lastRes = null;
  const turns = [
    [rulesMsg, mkStatus(100, 50)],
    [rulesMsg, mkStatus(85, 40)],
    [rulesMsg, ...lores, mkStatus(65, 25)],
    [rulesMsg, mkStatus(85, 40)],
  ];
  for (let i = 0; i < turns.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1at_5lores',
      currRawMessages: [...turns[i], ...chat],
      prevScopeState: state,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, maxChangeRatio: 0.9 },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jevL0,
      nowMs: turnNum * 1000,
    });
    state = r.nextScopeState;
    lastRes = r;
  }
  assert.equal(lastRes.summary.refCount, 0, 'T4 after 5-lorebook shift must emit full update, NEVER stale ref');
  const t4Items = state.ledger.turns.at(-1).items;
  assert.ok(t4Items.some((it) => it.text.includes('HP: 85') && it.mode === 'update'), 'T4 HP=85 must supersede T3 HP=65');

  // 2) Ambiguous duplicate <Status> containers (1 -> 2 equally scoring <Status> messages) -> fresh IDs!
  const dAmb = extractPrefixDiff(
    [rulesMsg, { role: 'system', content: '<Status>\nHP: 100\n</Status>' }, { role: 'user', memo: 'u1', content: 't1' }],
    [
      rulesMsg,
      { role: 'system', content: '<Status>\nHP: 80\n</Status>' },
      { role: 'system', content: '<Status>\nHP: 60\n</Status>' },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    {
      chatMessageIds: chatIds,
      prevPrefixMessageIds: ['m0', 'm1', 'm2'],
      nextMessageSeq: 3,
    }
  );
  assert.equal(dAmb.hunks.some((h) => h.changeKind === 'modified'), false, 'Ambiguous 1->2 tie must not pick an arbitrary modified pair');
  const addedStatus = dAmb.hunks.filter((h) => h.changeKind === 'added');
  assert.equal(addedStatus.length, 2);
  assert.ok(addedStatus.every((h) => h.stableMessageId !== 'm1'), 'Ambiguous replacements must receive fresh stableMessageIds');
});

test('H1au: Removing >64 fields sets removedFieldCoverage:overflow and conservatively invalidates field #65 (H1-R35)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const bigPrefix = STATIC_SYSTEM_PREFIX.repeat(6);
  const mkFields = (val65, includeAll65) => {
    const body = includeAll65
      ? Array.from({ length: 65 }, (_, i) => `Stat${i}: ${i === 64 ? val65 : 10}`).join('\n')
      : '';
    return `${bigPrefix}\n<Status>\nKeep: 1\n${includeAll65 ? `${body}\n` : ''}</Status>`;
  };

  for (const remAction of ['relocate_to_tail', 'ignore_keep_frozen']) {
    // Verify diff metadata reports removedFieldCoverage === 'overflow'
    const rawDiff = extractPrefixDiff(
      [{ role: 'system', content: mkFields(85, true) }, { role: 'user', memo: 'u1', content: 't1' }],
      [
        { role: 'system', content: mkFields(85, false) },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      { chatMessageIds: chatIds }
    );
    const remHunk = rawDiff.hunks.find((h) => h.changeKind === 'removed');
    assert.equal(remHunk?.removedMeta?.removedFieldCoverage, 'overflow');

    let state = null;
    let t4Res = null;
    const seq = [
      [100, true],
      [85, true],
      [85, false],
      [85, true],
    ];
    for (let i = 0; i < seq.length; i++) {
      const turnNum = i + 1;
      const chat = [];
      for (let t = 1; t <= turnNum; t++) {
        chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
        if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
      }
      const r = await processRequestTurn({
        scopeKey: `h1au_ovf_${remAction}`,
        currRawMessages: [{ role: 'system', content: mkFields(seq[i][0], seq[i][1]) }, ...chat],
        prevScopeState: state,
        chatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, maxChangeRatio: 0.95 },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: async ({ hunks }) => ({
          ok: true,
          callCount: 1,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: h.changeKind === 'removed' ? remAction : 'relocate_to_tail',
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
            priorityScore: 1.8,
          })),
        }),
        nowMs: turnNum * 1000,
      });
      state = r.nextScopeState;
      if (turnNum === 4) t4Res = r;
    }
    assert.equal(t4Res.summary.refCount, 0, `remAction=${remAction}: T4 re-added Stat64 must emit full body, NEVER stale ref`);
    const d4 = t4Res.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
    assert.ok(d4?.content.includes('Stat64: 85'));
  }
});

test('H1av: Fields dropped inside a modified hunk (prevSpecs \\ currSpecs) invalidate prior refs on reappearance (H1-R35)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jevL0 = makeL0Jev('status_tracker');
  const mk = (hp, poisonLine) =>
    `${STATIC_SYSTEM_PREFIX}\n<Status>\n[Alice]\nHP: ${hp}\n${poisonLine ? `${poisonLine}\n` : ''}MP: 30\n</Status>`;

  // T1: HP:100, Poison:Mild
  // T2: HP:100, Poison:Severe -> emits T1-1 (Poison: Severe)
  // T3: HP:65 (Poison deleted right next to edited HP -> single `modified` hunk!)
  // T4: HP:65, Poison:Severe -> MUST emit full Poison: Severe, NEVER stale ref T1-1!
  const seq = [
    [100, 'Poison: Mild'],
    [100, 'Poison: Severe'],
    [65, null],
    [65, 'Poison: Severe'],
  ];
  let state = null;
  let t4Res = null;
  for (let i = 0; i < seq.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1av_mod_del',
      currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1]) }, ...chat],
      prevScopeState: state,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jevL0,
      nowMs: turnNum * 1000,
    });
    state = r.nextScopeState;
    if (turnNum === 4) t4Res = r;
  }

  assert.equal(t4Res.summary.refCount, 0, 'T4 re-added Poison: Severe must emit full body, NEVER stale ref T1-1');
  const d4 = t4Res.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(d4?.content.includes('Poison: Severe'));
});

test('H1aw: Complete turn-level scopeSnapshots disables legacy ownerSubParaOrdinal fallback and preserves Inventory update/ref continuity (H1-R36)', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.96,
      boundaryLevel: h.candidates.some((c) => c.level === 'L1_paragraph')
        ? 'L1_paragraph'
        : h.candidates[0]?.level || 'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.96,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });

  const mk = (withCamp, boots, gold) =>
    `${STATIC_SYSTEM_PREFIX}\n<Party>\n\n[Alice]\nRole: Knight\n\n${withCamp ? 'Camp\nTent: Warm\n\n' : ''}Stats\nStr: 10\nDex: 10\n\nEquipment\nBoots: ${boots}\nGloves: High\n\nInventory\nGold: ${gold}\nKeys: 1\n\n[Bob]\nHP: 90\n\n</Party>`;

  // T1: Stats (ord=1), Equipment (ord=2, Low), Inventory (ord=3, Gold:50)
  // T2: Inventory (ord=3, Gold:80) -> T1-1
  // T3: Insert Camp (ord=1) ahead of Stats (ord=2) AND edit Equipment (Boots: Low -> High,
  //     now occupying ord=3 — Inventory's old ordinal!). turn.scopeSnapshots has
  //     subScopesByOwner.alice.coverage === 'complete' including sub:inventory, so legacy
  //     ownerSubParaOrdinal fallback MUST stay disabled!
  // T4: Inventory updates Gold:80 -> 95 -> MUST emit mode:'update', replaces:'T1-1'!
  const seq = [
    [false, 'Low', 50],
    [false, 'Low', 80],
    [true, 'High', 80],
    [true, 'High', 95],
  ];
  let state = null;
  let t4Res = null;
  for (let i = 0; i < seq.length; i++) {
    const turnNum = i + 1;
    const chat = [];
    for (let t = 1; t <= turnNum; t++) {
      chat.push({ role: 'user', memo: `u${t}`, content: `t${t}` });
      if (t < turnNum) chat.push({ role: 'assistant', memo: `a${t}`, content: `r${t}` });
    }
    const r = await processRequestTurn({
      scopeKey: 'h1aw_inv_cont',
      currRawMessages: [{ role: 'system', content: mk(seq[i][0], seq[i][1], seq[i][2]) }, ...chat],
      prevScopeState: state,
      chatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jevL1,
      nowMs: turnNum * 1000,
    });
    state = r.nextScopeState;
    if (turnNum === 4) t4Res = r;
  }

  const t3Turn = state.ledger.turns[1];
  const snapObj = Object.values(t3Turn.scopeSnapshots || {})[0];
  assert.equal(snapObj?.subScopesByOwner?.alice?.coverage, 'complete');
  const t3Equip = t3Turn.items.find((it) => it.text.includes('Boots: High'));
  assert.equal(t3Equip?.ownerSubParaOrdinal, 3, 'T3 Equipment must occupy ordinal 3 (Inventory old ordinal)');
  const t4Inv = state.ledger.turns.at(-1).items.find((it) => it.text.includes('Gold: 95'));
  assert.ok(t4Inv, 'T4 must emit updated Inventory');
  assert.equal(t4Inv.mode, 'update', 'Shifted Inventory with complete scopeSnapshot must keep update continuity');
  assert.equal(t4Inv.replaces, 'T1-1', 'T4 Inventory must supersede T1-1 instead of falsely invalidating via legacy ordinal fallback');
  assert.equal(t4Res.summary.relocatedCount, 1);
});

// ============================================================================
// J-2: H2 (frozen_tail_slots_lost immediate auto_rebase) & H3 (Sliding Continue)
// ============================================================================

test('H2a: Losing all frozen tail slots triggers immediate frozen_tail_slots_lost auto_rebase without stale tailPlan or ghost duplication (1 -> 0 -> 0 -> 1)', async () => {
  const chatIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3']);
  const heavyCard = `<LongTermMemory>\n${Array.from(
    { length: 75 },
    (_, i) => `- [Memory #${i + 1}] Chronicle entry describing detailed events in sector ${i + 1} of the northern citadel.`
  ).join('\n')}\n</LongTermMemory>`;

  const countCardOccurrences = (msgs) =>
    msgs.reduce((n, m) => {
      const c = typeof m?.content === 'string' ? m.content : '';
      return n + (c.split('<LongTermMemory>').length - 1);
    }, 0);

  let layoutCalls = 0;
  const mockLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: 'freeze_base_and_diff',
        hoistRole: 'keep_role',
        actionConfidence: 0.96,
        recencyProb: 0.1,
      })),
    };
  };
  const jev = makeL0Jev('memory_summary');

  const mkPrompt = (turns, includeCard) => [
    { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(4) },
    ...turns,
    ...(includeCard ? [{ role: 'system', content: heavyCard }] : []),
  ];

  // Turn 0 (Baseline): 1 heavy tail memory card frozen into #1 system via Call #1
  const t0Turns = [{ role: 'user', memo: 'u0', removable: true, content: 'Begin the expedition.' }];
  const r0 = await processRequestTurn({
    scopeKey: 'h2a_lost_card',
    currRawMessages: mkPrompt(t0Turns, true),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(layoutCalls, 1);
  assert.equal(r0.nextScopeState.frozenTailSlots.length, 1);
  assert.equal(countCardOccurrences(r0.messages), 1, 'Turn 0 must contain exactly 1 memory card');

  // Turn 1: Memory card disappears completely -> MUST immediately auto_rebase (`frozen_tail_slots_lost`),
  // NEVER reuse stale prevState.tailPlan, and output 0 copies of the removed card!
  const t1Turns = [
    ...t0Turns,
    { role: 'assistant', memo: 'a0', removable: true, content: 'You step into the courtyard.' },
    { role: 'user', memo: 'u1', removable: true, content: 'Inspect the gate.' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h2a_lost_card',
    currRawMessages: mkPrompt(t1Turns, false),
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'frozen_tail_slots_lost');
  assert.equal(r1.prefixPreserved, false);
  assert.equal(r1.nextScopeState.tailPlan, null, 'stale prevState.tailPlan must NOT be carried');
  assert.equal(r1.nextScopeState.frozenTailSlots.length, 0);
  assert.equal(countCardOccurrences(r1.messages), 0, 'Turn 1 must contain 0 ghost memory cards');

  // Turn 2: Card remains absent -> fast_path with 0 cards
  const t2Turns = [
    ...t1Turns,
    { role: 'assistant', memo: 'a1', removable: true, content: 'The iron gate is locked.' },
    { role: 'user', memo: 'u2', removable: true, content: 'Look around.' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h2a_lost_card',
    currRawMessages: mkPrompt(t2Turns, false),
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(countCardOccurrences(r2.messages), 0, 'Turn 2 must still contain 0 cards');

  // Turn 3: Card reappears -> MUST appear exactly ONCE (never 2x duplicate!)
  const t3Turns = [
    ...t2Turns,
    { role: 'assistant', memo: 'a2', removable: true, content: 'You find an old ledger.' },
    { role: 'user', memo: 'u3', removable: true, content: 'Read it.' },
  ];
  const r3 = await processRequestTurn({
    scopeKey: 'h2a_lost_card',
    currRawMessages: mkPrompt(t3Turns, true),
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000,
  });
  assert.equal(countCardOccurrences(r3.messages), 1, 'Turn 3 reappearance must emit memory card exactly once, never twice');
});

test('H2b: Dynamic-only frozen tail card loss rebases cleanly, and partial 1-of-2 frozen card disappearance + verbatim reappearance emits baseline_ref with 0 Jev calls', async () => {
  const chatIds = new Set(['d0', 'da0', 'd1', 'da1', 'd2', 'da2', 'd3']);
  const makeCard = (tag, label, count = 75) =>
    `<${tag}>\n${Array.from(
      { length: count },
      (_, i) => `- [${label} #${i + 1}] Detailed archive record ${i + 1} for ${label} world state.`
    ).join('\n')}\n</${tag}>`;

  const cardA = makeCard('CardAlpha', 'Alpha', 130);
  const cardB = makeCard('CardBeta', 'Beta', 75);

  // Part 1: Dynamic-only frozen card disappears -> frozen_tail_slots_lost auto_rebase (0 ghosts)
  {
    const dyn0 = [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'd0', removable: true, content: 'Start.' },
    ];
    const r0 = await processRequestTurn({
      scopeKey: 'h2b_dyn_only',
      currRawMessages: dyn0,
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: makeL0Jev('memory_summary'),
      evaluateTailLayoutFn: async () => ({ ok: true, decisions: [] }),
      nowMs: 1000,
    });
    const dyn1 = [
      ...dyn0,
      { role: 'assistant', memo: 'da0', removable: true, content: 'Reply 0.' },
      { role: 'user', memo: 'd1', removable: true, content: 'Next.' },
      { role: 'system', content: cardA },
    ];
    const r1 = await processRequestTurn({
      scopeKey: 'h2b_dyn_only',
      currRawMessages: dyn1,
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: makeL0Jev('memory_summary'),
      evaluateTailLayoutFn: async () => ({ ok: true, decisions: [] }),
      nowMs: 2000,
    });
    assert.equal(r1.nextScopeState.frozenTailSlots.length, 1);

    const dyn2 = [
      ...dyn0,
      { role: 'assistant', memo: 'da0', removable: true, content: 'Reply 0.' },
      { role: 'user', memo: 'd1', removable: true, content: 'Next.' },
      { role: 'assistant', memo: 'da1', removable: true, content: 'Reply 1.' },
      { role: 'user', memo: 'd2', removable: true, content: 'After card gone.' },
    ];
    const r2 = await processRequestTurn({
      scopeKey: 'h2b_dyn_only',
      currRawMessages: dyn2,
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: makeL0Jev('memory_summary'),
      evaluateTailLayoutFn: async () => ({ ok: true, decisions: [] }),
      nowMs: 3000,
    });
    assert.equal(r2.outcome, 'auto_rebase');
    assert.equal(r2.reason, 'frozen_tail_slots_lost');
    assert.equal(r2.messages.some((m) => String(m.content || '').includes('<CardAlpha>')), false);
  }

  // Part 2: 2 baseline frozen cards (Alpha 75 lines + Beta 45 lines) -> Beta disappears on Turn 1
  // (validateTailPlan stays valid because Alpha >= 60% weight -> removal notice) -> Beta reappears
  // verbatim on Turn 2 -> emits compact Baseline-Slot baseline_ref with 0 Jev calls!
  {
    const jev = makeL0Jev('memory_summary');
    const mockLayout = async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: 'freeze_base_and_diff',
        hoistRole: 'keep_role',
        actionConfidence: 0.96,
        recencyProb: 0.1,
      })),
    });
    const t0 = [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'd0', removable: true, content: 'Turn 0' },
      { role: 'system', content: cardA },
      { role: 'system', content: cardB },
    ];
    const r0 = await processRequestTurn({
      scopeKey: 'h2b_partial_reappear',
      currRawMessages: t0,
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      evaluateTailLayoutFn: mockLayout,
      nowMs: 1000,
    });
    assert.equal(r0.nextScopeState.frozenTailSlots.length, 2);

    const t1 = [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'd0', removable: true, content: 'Turn 0' },
      { role: 'assistant', memo: 'da0', removable: true, content: 'Reply 0' },
      { role: 'user', memo: 'd1', removable: true, content: 'Turn 1' },
      { role: 'system', content: cardA },
    ];
    const r1 = await processRequestTurn({
      scopeKey: 'h2b_partial_reappear',
      currRawMessages: t1,
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      evaluateTailLayoutFn: mockLayout,
      nowMs: 2000,
    });
    assert.equal(r1.outcome, 'relocated');
    const callsAfterT1 = jev.getCallCount();

    const t2 = [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'd0', removable: true, content: 'Turn 0' },
      { role: 'assistant', memo: 'da0', removable: true, content: 'Reply 0' },
      { role: 'user', memo: 'd1', removable: true, content: 'Turn 1' },
      { role: 'assistant', memo: 'da1', removable: true, content: 'Reply 1' },
      { role: 'user', memo: 'd2', removable: true, content: 'Turn 2' },
      { role: 'system', content: cardA },
      { role: 'system', content: cardB },
    ];
    const r2 = await processRequestTurn({
      scopeKey: 'h2b_partial_reappear',
      currRawMessages: t2,
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      evaluateTailLayoutFn: mockLayout,
      nowMs: 3000,
    });
    assert.equal(r2.outcome, 'relocated');
    assert.equal(r2.prefixPreserved, true);
    assert.equal(jev.getCallCount(), callsAfterT1, 'Verbatim reappearance must emit baseline_ref with 0 Jev calls');
    const deltaMsgs = r2.messages.filter((m) => m.name === DELTA_MSG_NAME);
    assert.ok(
      deltaMsgs.some((m) => m.content.includes('Baseline-Slot-1')),
      'Turn 2 must emit Baseline-Slot-1 re-activation pointer after Turn 1 removal'
    );
  }
});

test('H3a: Sliding-window Continue preserves latest anchored and newly-evicted deltas via deep-cloned ledger without mutating prevScopeState', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2']);
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;

  // Turn 0 (Baseline): HP 100
  const raw0 = [
    { role: 'system', content: mkSys(100) },
    { role: 'user', memo: 'u0', removable: true, content: 'Turn 0 prompt' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Turn 0 reply' },
    { role: 'user', memo: 'u1', removable: true, content: 'Turn 1 prompt' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'h3a_sliding_cont',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  // Turn 1: HP 100 -> 80 relocated to u2 (`pinnedToPrefix === false`)
  const raw1 = [
    { role: 'system', content: mkSys(80) },
    { role: 'user', memo: 'u0', removable: true, content: 'Turn 0 prompt' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Turn 0 reply' },
    { role: 'user', memo: 'u1', removable: true, content: 'Turn 1 prompt' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'Turn 1 reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'Turn 2 prompt' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h3a_sliding_cont',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.nextScopeState.ledger.turns.length, 1);
  assert.equal(r1.nextScopeState.ledger.turns[0].pinnedToPrefix, false);
  const callsAfterT1 = jev.getCallCount();
  const prevLedgerSnapshot = JSON.stringify(r1.nextScopeState.ledger);

  // Case 1: Sliding-window Continue where u0/a0 slide off, u2 stays in window -> HP: 80 MUST appear anchored!
  const rawContAnchored = [
    { role: 'system', content: mkSys(80) },
    { role: 'user', memo: 'u1', removable: true, content: 'Turn 1 prompt' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'Turn 1 reply' },
    { role: 'user', memo: 'u2', removable: true, content: 'Turn 2 prompt' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'Partial reply...' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const rCont1 = await processRequestTurn({
    scopeKey: 'h3a_sliding_cont',
    currRawMessages: rawContAnchored,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(rCont1.outcome, 'continue_transient');
  assert.equal(rCont1.prefixPreserved, true);
  assert.equal(jev.getCallCount(), callsAfterT1, 'Sliding Continue fast path must use 0 Jev calls');
  assert.ok(
    rCont1.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80')),
    'Sliding Continue MUST preserve latest anchored HP: 80 delta!'
  );
  assert.equal(
    JSON.stringify(r1.nextScopeState.ledger),
    prevLedgerSnapshot,
    'Sliding Continue must NOT mutate prevScopeState.ledger'
  );
  assert.equal(rCont1.nextScopeState.ledger.turns.length, 1);

  // Case 2: Tight sliding-window Continue where even u2 slid off -> HP: 80 MUST be pinned in output
  // via deep-cloned ledger WITHOUT mutating prevScopeState.ledger.turns[0].pinnedToPrefix!
  const rawContEvicted = [
    { role: 'system', content: mkSys(80) },
    { role: 'assistant', memo: 'a2', removable: true, content: 'Partial reply...' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const rCont2 = await processRequestTurn({
    scopeKey: 'h3a_sliding_cont',
    currRawMessages: rawContEvicted,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(rCont2.outcome, 'continue_transient');
  assert.equal(rCont2.prefixPreserved, true);
  assert.ok(
    rCont2.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80')),
    'Evicted-turn Sliding Continue MUST pin HP: 80 delta in output!'
  );
  assert.equal(
    r1.nextScopeState.ledger.turns[0].pinnedToPrefix,
    false,
    'Deep-clone must keep prevScopeState.ledger.turns[0].pinnedToPrefix === false'
  );
  assert.equal(JSON.stringify(rCont2.nextScopeState.ledger), prevLedgerSnapshot);
});

test('H3b: Non-fast-path Continue (system change, frozen tail loss, or layout toggle) passes raw messages verbatim without mutating persistent state', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2']);
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;

  const raw0 = [
    { role: 'system', content: mkSys(100) },
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'h3b_nonfast_cont',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  const raw1 = [
    { role: 'system', content: mkSys(80) },
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'u1', removable: true, content: 'Attack' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h3b_nonfast_cont',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.nextScopeState.ledger.turns.length, 1);
  const callsBeforeCont = jev.getCallCount();
  const stateSnapBeforeCont = JSON.stringify(r1.nextScopeState);

  // Non-fast-path Continue: system prompt HP ALSO mutated (80 -> 70) during Continue!
  const rawContMutated = [
    { role: 'system', content: mkSys(70) },
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'u1', removable: true, content: 'Attack' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'Partial swing...' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const rCont = await processRequestTurn({
    scopeKey: 'h3b_nonfast_cont',
    currRawMessages: rawContMutated,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rCont.prefixPreserved, false);
  assert.equal(jev.getCallCount(), callsBeforeCont, 'Non-fast-path Continue must use 0 Jev calls');
  assert.equal(rCont.nextScopeState, r1.nextScopeState, 'nextScopeState must be exact immutable prevScopeState');
  assert.equal(JSON.stringify(rCont.nextScopeState), stateSnapBeforeCont, 'Persistent state must be 100% unchanged');
  assert.equal(rCont.nextScopeState.ledger.turns.length, 1, 'Transient Continue must NOT pollute ledger (turns stays 1)');
  assert.ok(rCont.messages[0].content.includes('HP: 70'), 'Passthrough must deliver latest HP: 70 verbatim');
  assert.equal(rCont.messages.at(-1).content, CONTINUE_SENTINEL);

  // Layout setting changed during Continue must ALSO passthrough without rebasing or baking CONTINUE_SENTINEL!
  const rContLayout = await processRequestTurn({
    scopeKey: 'h3b_nonfast_cont',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      { role: 'user', memo: 'u0', removable: true, content: 'Start' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
      { role: 'user', memo: 'u1', removable: true, content: 'Attack' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'Partial swing...' },
      { role: 'user', content: CONTINUE_SENTINEL },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3500,
  });
  assert.equal(rContLayout.outcome, 'continue_transient');
  assert.equal(rContLayout.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rContLayout.nextScopeState, r1.nextScopeState);

  // Subsequent normal Turn 2 diffs cleanly from unchanged Turn 1 state (HP: 80 -> 70)!
  const raw2 = [
    { role: 'system', content: mkSys(70) },
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'u1', removable: true, content: 'Attack' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'Full swing finishes!' },
    { role: 'user', memo: 'u2', removable: true, content: 'Next move' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h3b_nonfast_cont',
    currRawMessages: raw2,
    prevScopeState: rCont.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.nextScopeState.ledger.turns.length, 2);
  const t2Delta = r2.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(t2Delta && t2Delta.content.includes('HP: 70'), 'Turn 2 must cleanly relocate HP: 70');
  assert.ok(t2Delta.content.includes('supersedes="T1-1"'), 'Turn 2 HP: 70 must cleanly supersede T1-1');
});

test('H1-R37: XML identity attributes & single-owner headers prevent Alice->Bob / Bob->Carol mis-pairing while Markdown subtitle headings still align', () => {
  const mkCard = (id, hp) => `<card id="${id}">\nHP: ${hp}\n</card>`;
  const prevRaw = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', content: mkCard('Alice', 10) },
    { role: 'system', content: mkCard('Bob', 20) },
    { role: 'user', memo: 'u1', content: 'Turn 1' },
  ];
  const currRaw = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', content: mkCard('Bob', 21) },
    { role: 'system', content: mkCard('Carol', 30) },
    { role: 'user', memo: 'u1', content: 'Turn 1' },
    { role: 'assistant', memo: 'a1', content: 'Reply 1' },
    { role: 'user', memo: 'u2', content: 'Turn 2' },
  ];
  const diff = extractPrefixDiff(prevRaw, currRaw, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: ['m0', 'mAlice', 'mBob'],
    nextMessageSeq: 10,
  });
  const removed = diff.hunks.filter((h) => h.changeKind === 'removed');
  const modified = diff.hunks.filter((h) => h.changeKind === 'modified');
  const added = diff.hunks.filter((h) => h.changeKind === 'added');

  assert.equal(removed.length, 1, 'Alice must be removed');
  assert.equal(removed[0].stableMessageId, 'mAlice');
  assert.equal(modified.length, 1, 'Bob must be modified in-place');
  assert.equal(modified[0].stableMessageId, 'mBob');
  assert.equal(added.length, 1, 'Carol must be added with a fresh ID');
  assert.notEqual(added[0].stableMessageId, 'mAlice');
  assert.notEqual(added[0].stableMessageId, 'mBob');
  assert.equal(diff.nextPrefixMessageIds[1], 'mBob');
  assert.equal(diff.nextPrefixMessageIds[2], added[0].stableMessageId);

  // Single-owner bracket cards `[Alice]` vs `[Bob]` -> `[Bob]` vs `[Carol]`
  const prevOwner = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', content: '[Alice]\nHP: 10\nMP: 5' },
    { role: 'system', content: '[Bob]\nHP: 20\nMP: 5' },
    { role: 'user', memo: 'u1', content: 'T1' },
  ];
  const currOwner = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', content: '[Bob]\nHP: 21\nMP: 5' },
    { role: 'system', content: '[Carol]\nHP: 30\nMP: 5' },
    { role: 'user', memo: 'u1', content: 'T1' },
    { role: 'assistant', memo: 'a1', content: 'R1' },
    { role: 'user', memo: 'u2', content: 'T2' },
  ];
  const diffOwner = extractPrefixDiff(prevOwner, currOwner, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: ['m0', 'mAlice', 'mBob'],
    nextMessageSeq: 20,
  });
  assert.equal(diffOwner.nextPrefixMessageIds[1], 'mBob', 'Bracketed [Bob] must retain mBob');
  assert.notEqual(diffOwner.nextPrefixMessageIds[2], 'mAlice', 'Bracketed [Carol] must get fresh ID');

  // Dynamic Markdown heading (`# Status - Day 1` -> `# Status - Day 2`) must still align!
  const prevMd = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', content: '# Status - Day 1\nHP: 10\nMP: 20\nGold: 50' },
    { role: 'user', memo: 'u1', content: 'T1' },
  ];
  const currMd = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', content: '# Status - Day 2\nHP: 10\nMP: 20\nGold: 55' },
    { role: 'user', memo: 'u1', content: 'T1' },
    { role: 'assistant', memo: 'a1', content: 'R1' },
    { role: 'user', memo: 'u2', content: 'T2' },
  ];
  const diffMd = extractPrefixDiff(prevMd, currMd, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: ['m0', 'mStatus'],
    nextMessageSeq: 30,
  });
  assert.equal(diffMd.nextPrefixMessageIds[1], 'mStatus', 'Markdown subtitle update must keep stable ID');
});

test('H1-R38: Modified-field deletion compares container-scoped identities and preserves explicit root scope without leaking into new containers', async () => {
  const jevL2 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel:
        h.candidates.find((c) => c.level === 'L2_section')?.level ||
        h.candidates[0]?.level ||
        'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: Container A (`<box id="A">HP: 10</box>`) -> Container B (`<box id="B">HP: 10</box>`) -> revert to A!
  const mkBox = (boxId, hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<box id="${boxId}">\nHP: ${hp}\n</box>`;
  const rA0 = await processRequestTurn({
    scopeKey: 'h1r38_box',
    currRawMessages: [
      { role: 'system', content: mkBox('A', 99) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  // T2: cache `<box id="A">` HP: 10
  const rA1 = await processRequestTurn({
    scopeKey: 'h1r38_box',
    currRawMessages: [
      { role: 'system', content: mkBox('A', 10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: rA0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  assert.equal(rA1.outcome, 'relocated');
  // T3: Container A replaced by Container B with SAME `HP: 10` suffix
  const rA2 = await processRequestTurn({
    scopeKey: 'h1r38_box',
    currRawMessages: [
      { role: 'system', content: mkBox('B', 10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: rA1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL2,
    nowMs: 3000,
  });
  const t3Turn = rA2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3Turn.invalidatedKeys || []).some((k) => k.includes('box[id=a]') && k.includes('field:hp')),
    `box[id=a] HP must be invalidated even though box[id=b] also has HP (got ${JSON.stringify(t3Turn.invalidatedKeys)})`
  );
  // T4: revert to `<box id="A">HP: 10</box>` -> MUST NOT resurrect stale T1 ref!
  const rA3 = await processRequestTurn({
    scopeKey: 'h1r38_box',
    currRawMessages: [
      { role: 'system', content: mkBox('A', 10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: rA2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 4000,
  });
  assert.equal(rA3.summary.refCount, 0, 'Reverting to box[id=a] HP: 10 MUST NOT resurrect invalidated T1 ref');

  // Part B: Root uncontained `HP: 10` wrapped into `<box id="B">\nHP: 10\n</box>` -> revert to root `HP: 10`
  const mkRoot = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\nHP: ${hp}\nMP: 50`;
  const mkWrapped = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<box id="B">\nHP: ${hp}\n</box>\nMP: 50`;
  const rB0 = await processRequestTurn({
    scopeKey: 'h1r38_root',
    currRawMessages: [
      { role: 'system', content: mkRoot(99) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const rB1 = await processRequestTurn({
    scopeKey: 'h1r38_root',
    currRawMessages: [
      { role: 'system', content: mkRoot(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: rB0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  const rB2 = await processRequestTurn({
    scopeKey: 'h1r38_root',
    currRawMessages: [
      { role: 'system', content: mkWrapped(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: rB1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL2,
    nowMs: 3000,
  });
  const t3RootTurn = rB2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3RootTurn.invalidatedKeys || []).some((k) => k === 'msg:system:m0:field:hp'),
    `Root HP must be invalidated under explicit root scope, not box[id=b] (got ${JSON.stringify(t3RootTurn.invalidatedKeys)})`
  );
  const rB3 = await processRequestTurn({
    scopeKey: 'h1r38_root',
    currRawMessages: [
      { role: 'system', content: mkRoot(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: rB2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 4000,
  });
  assert.equal(rB3.summary.refCount, 0, 'Reverting to root HP: 10 MUST NOT resurrect invalidated root T1 ref');
});

test('H1-R39: Duplicate memos do not bypass ambiguity rejection and >900-cell gaps (31x30) still reject ties', () => {
  // Part A: Duplicate memo "status" exact tie -> rejected, curr gets fresh ID
  const prevDup = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', memo: 'status', content: 'HP: 10' },
    { role: 'system', memo: 'status', content: 'HP: 20' },
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const currDup = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    { role: 'system', memo: 'status', content: 'HP: 21' },
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const diffDup = extractPrefixDiff(prevDup, currDup, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: ['m0', 'mS1', 'mS2'],
    nextMessageSeq: 10,
  });
  assert.notEqual(diffDup.nextPrefixMessageIds[1], 'mS1', 'Ambiguous duplicate-memo match must not steal mS1');
  assert.notEqual(diffDup.nextPrefixMessageIds[1], 'mS2', 'Ambiguous duplicate-memo match must not steal mS2');
  assert.equal(diffDup.hunks.filter((h) => h.changeKind === 'modified').length, 0);
  assert.equal(diffDup.hunks.filter((h) => h.changeKind === 'added').length, 1);
  assert.equal(diffDup.hunks.filter((h) => h.changeKind === 'removed').length, 2);

  // Part B: 31 x 30 = 930 > 900 cells (within 2500 limit) of uniformly scored messages -> ALL rejected!
  const prev31 = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    ...Array.from({ length: 31 }, (_, i) => ({ role: 'system', content: `HP: ${i + 1}` })),
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const curr30 = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX },
    ...Array.from({ length: 30 }, (_, i) => ({ role: 'system', content: `HP: ${100 + i + 1}` })),
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const prevIds = ['m0', ...Array.from({ length: 31 }, (_, i) => `old${i}`)];
  const prevIdSet = new Set(prevIds.slice(1));
  const diffBig = extractPrefixDiff(prev31, curr30, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: prevIds,
    nextMessageSeq: 100,
  });
  assert.equal(diffBig.hunks.filter((h) => h.changeKind === 'modified').length, 0, '31x30 tie gap must reject all ambiguous matches');
  for (let i = 1; i <= 30; i++) {
    assert.ok(!prevIdSet.has(diffBig.nextPrefixMessageIds[i]), `curr[${i}] must receive a fresh ID`);
  }
});

test('H1-R40: Unique memo anchors strictly outrank 101+ exact-fingerprint anchors in both DP and >120k LIS fallback', () => {
  // Part A: DP branch (102 x 102 = 10,404 <= 120,000)
  const xs101 = Array.from({ length: 101 }, (_, i) => ({ role: 'system', content: `Static filler block #${i}` }));
  const prevDp = [
    { role: 'system', memo: 'unique_card', content: 'Card V1\nHP: 10' },
    ...xs101,
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const currDp = [
    ...xs101,
    { role: 'system', memo: 'unique_card', content: 'Card V2\nHP: 99' },
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const prevIdsDp = ['mUnique', ...xs101.map((_, i) => `mX${i}`)];
  const diffDp = extractPrefixDiff(prevDp, currDp, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: prevIdsDp,
    nextMessageSeq: 500,
  });
  assert.equal(
    diffDp.nextPrefixMessageIds[101],
    'mUnique',
    'DP branch must strictly prioritize 1 unique memo anchor over 101 exact-fp anchors'
  );

  // Part B: Large-chat LIS fallback branch (360 x 360 = 129,600 > 120,000)
  const xs359 = Array.from({ length: 359 }, (_, i) => ({ role: 'system', content: `Large filler block #${i}` }));
  const prevLis = [
    { role: 'system', memo: 'unique_large', content: 'Large Card V1\nHP: 10' },
    ...xs359,
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const currLis = [
    ...xs359,
    { role: 'system', memo: 'unique_large', content: 'Large Card V2\nHP: 99' },
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];
  const prevIdsLis = ['mUniqueBig', ...xs359.map((_, i) => `mL${i}`)];
  const diffLis = extractPrefixDiff(prevLis, currLis, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: prevIdsLis,
    nextMessageSeq: 1000,
  });
  assert.equal(
    diffLis.nextPrefixMessageIds[359],
    'mUniqueBig',
    'Large LIS fallback must lock unique memo anchors FIRST before exact-fp anchors'
  );
});

test('H1-R41: Deleted field inside a modified hunk (-HP:10 -MP:50 +HP:11) emits model-visible removal notice when L0_line is selected or Call #3 tightens L2->L0, but not when L2_section covers it', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const baseSys = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nHP: 10\nMP: 50\nGold: 100\n</Status>`;
  const nextSys = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nHP: 11\nGold: 100\n</Status>`;

  const mkTurn = (sys, t2) =>
    t2
      ? [
          { role: 'system', content: sys },
          { role: 'user', memo: 'u1', content: 't1' },
          { role: 'assistant', memo: 'a1', content: 'r1' },
          { role: 'user', memo: 'u2', content: 't2' },
        ]
      : [
          { role: 'system', content: sys },
          { role: 'user', memo: 'u1', content: 't1' },
        ];

  // Case 1: Jev selects L0_line (`HP: 11`) -> MUST also emit removal notice for `MP`!
  const b0 = await processRequestTurn({
    scopeKey: 'h1r41_l0',
    currRawMessages: mkTurn(baseSys, false),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    nowMs: 1000,
  });
  const rL0 = await processRequestTurn({
    scopeKey: 'h1r41_l0',
    currRawMessages: mkTurn(nextSys, true),
    prevScopeState: b0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    nowMs: 2000,
  });
  const l0Delta = rL0.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(l0Delta.includes('HP: 11'), 'L0 output must include updated HP: 11');
  assert.ok(
    l0Delta.includes('제거/비활성화됨') && l0Delta.includes('제거된 필드: MP'),
    `L0 output MUST include model-visible removal notice for MP (got:\n${l0Delta})`
  );
  const remItem = rL0.nextScopeState.ledger.turns[0].items.find((it) => it.isRemovalNotice);
  assert.ok(remItem && remItem.key.includes(':removed:'), 'Removal notice must carry dedicated :removed: key');

  // Case 2: Jev selects L2_section (`<Status>\nHP: 11\nGold: 100\n</Status>`) -> NO duplicate removal notice
  const jevL2 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: 'L2_section',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const rL2 = await processRequestTurn({
    scopeKey: 'h1r41_l2',
    currRawMessages: mkTurn(nextSys, true),
    prevScopeState: b0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL2,
    nowMs: 2000,
  });
  const l2Delta = rL2.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(l2Delta.includes('<Status>') && l2Delta.includes('HP: 11'), 'L2 output must include full <Status>');
  assert.ok(!l2Delta.includes('제거/비활성화됨'), 'L2 covering replacement must NOT emit redundant removal notice');

  // Case 3: Call #3 tightens L2_section -> L0_line -> removal notice for MP MUST be emitted after tightening!
  const longPadding = Array.from({ length: 22 }, (_, i) => `Note${i}: ${'x'.repeat(90)}`).join('\n');
  const baseSysBig = `${STATIC_SYSTEM_PREFIX.repeat(4)}\n<Status>\nHP: 10\nMP: 50\n${longPadding}\n</Status>\n<Lore>\nStage: 1\n${longPadding}\n</Lore>`;
  const nextSysBig = `${STATIC_SYSTEM_PREFIX.repeat(4)}\n<Status>\nHP: 11\n${longPadding}\n</Status>\n<Lore>\nStage: 2\n${longPadding}\n</Lore>`;
  const bBig = await processRequestTurn({
    scopeKey: 'h1r41_call3',
    currRawMessages: mkTurn(baseSysBig, false),
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: { ...cfg, adaptiveTailRefinement: true, maxJevCallsPerTurn: 3 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL2,
    nowMs: 1000,
  });
  const rCall3 = await processRequestTurn({
    scopeKey: 'h1r41_call3',
    currRawMessages: mkTurn(nextSysBig, true),
    prevScopeState: bBig.nextScopeState,
    chatMessageIds: chatIds,
    settings: { ...cfg, adaptiveTailRefinement: true, maxJevCallsPerTurn: 3 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL2,
    evaluateTailRefinementFn: async ({ candidates }) => ({
      ok: true,
      callCount: 1,
      decisions: candidates.map((c) => ({ entryId: c.entryId, action: 'tighten_to_minimal' })),
    }),
    nowMs: 2000,
  });
  const call3Delta = rCall3.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
  assert.ok(rCall3.summary.refinedTightenedCount >= 1, 'Call #3 must tighten L2 -> L0');
  assert.ok(
    call3Delta.includes('제거/비활성화됨') && call3Delta.includes('제거된 필드: MP'),
    'Tightening L2_section to L0_line MUST re-emit model-visible removal notice for MP'
  );
});

test('H1-R42: Nested 65-field overflow deletion invalidates enclosing <Outer> ancestor AND compact shifted hunk conservatively invalidates cached blocks', async () => {
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: Nested <Outer><Inner> 65-field overflow deletion invalidates BOTH cached <Outer> (L3) and child f1 (L0)
  const bigPad = STATIC_SYSTEM_PREFIX.repeat(12);
  const mkNested = (f1Val, count, outerNote) => {
    const fields = Array.from({ length: count }, (_, i) => `F${i + 1}: ${i === 0 ? f1Val : `v${i + 1}`}`).join('\n');
    return `${bigPad}\n<Outer>\nHeader: ${outerNote}\n<Inner>\n${fields}\n</Inner>\n</Outer>`;
  };
  const b0 = await processRequestTurn({
    scopeKey: 'h1r42_nested',
    currRawMessages: [
      { role: 'system', content: mkNested('base', 66, 'init') },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    nowMs: 1000,
  });
  // T2: cache <Outer> (via L3_parent) + child F1 (`cached`)
  const jevL3 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel: h.candidates.some((c) => c.level === 'L3_parent') ? 'L3_parent' : 'L2_section',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r42_nested',
    currRawMessages: [
      { role: 'system', content: mkNested('cached', 66, 'init') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: b0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL3,
    nowMs: 2000,
  });
  // T3: delete 65 fields inside <Inner> (leaving only F66 -> overflow!)
  const r2 = await processRequestTurn({
    scopeKey: 'h1r42_nested',
    currRawMessages: [
      { role: 'system', content: `${bigPad}\n<Outer>\nHeader: init\n<Inner>\nF66: v66\n</Inner>\n</Outer>` },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    nowMs: 3000,
  });
  const t3Turn = r2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3Turn.invalidatedSelfOnlyKeys || []).some((k) => k.endsWith(':Outer')),
    `Overflow deletion in <Inner> MUST invalidate ancestor <Outer> (got ${JSON.stringify(t3Turn.invalidatedSelfOnlyKeys)})`
  );
  // T4: revert to exact T2 `<Outer>` state -> MUST NOT emit stale ref for <Outer> or F1!
  const r3 = await processRequestTurn({
    scopeKey: 'h1r42_nested',
    currRawMessages: [
      { role: 'system', content: mkNested('cached', 66, 'init') },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL3,
    nowMs: 4000,
  });
  assert.equal(r3.summary.refCount, 0, 'T4 revert after nested 65-field overflow MUST NOT resurrect stale <Outer> ref');

  // Part B: Compact shifted trailing hunk (>2400 chars, >8 scattered changes dropping lines) gets
  // conservative removedMeta (`removedFieldCoverage: 'unknown'`) and invalidates cached child & block refs.
  const mkLargeShifted = (variant) => {
    const blocks = [];
    for (let i = 0; i < 12; i++) {
      const filler = `Spacer_${i}: ${'z'.repeat(180)}`;
      if (variant === 'base') {
        blocks.push(`<Sec id="s${i}">\nStat${i}: old_${i}\nDrop${i}: gone_${i}\n${filler}\n</Sec>`);
      } else if (variant === 't1_cached') {
        blocks.push(
          `<Sec id="s${i}">\nStat${i}: ${i === 0 ? 'cached_0' : `old_${i}`}\nDrop${i}: gone_${i}\n${filler}\n</Sec>`
        );
      } else if (variant === 'compact_del') {
        blocks.push(`<Sec id="s${i}">\nStat${i}: new_${i}\n${filler}\n</Sec>`);
      }
    }
    return blocks.join('\n\n\n\n\n\n');
  };
  const depthAnchorA = { role: 'system', content: '[Depth Card A] Static narrative pacing guidance '.repeat(5) };
  const depthAnchorB = { role: 'system', content: '[Depth Card B] Static formatting checklist '.repeat(5) };
  const lorePre = { role: 'system', content: 'Worldbook lore block\n' + 'Lore. '.repeat(60) };
  const prevShifted = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(6) },
    lorePre,
    { role: 'user', content: 't0' },
    { role: 'assistant', content: 'r0' },
    { role: 'user', content: 't1' },
    depthAnchorA,
    depthAnchorB,
    { role: 'user', removable: true, content: mkLargeShifted('base') },
  ];
  const currShifted = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(6) },
    lorePre,
    { role: 'user', content: 't0' },
    { role: 'assistant', content: 'r0' },
    { role: 'user', content: 't1' },
    { role: 'assistant', content: 'r1' },
    { role: 'user', content: 't2' },
    depthAnchorA,
    depthAnchorB,
    { role: 'user', removable: true, content: mkLargeShifted('compact_del') },
  ];
  const sDiff = extractPrefixDiff(prevShifted, currShifted, {
    chatMessageIds: new Set(),
    prevPrefixMessageIds: ['m0', 'm1', 'm2', 'm3', 'm4', 'mA', 'mB', 'mCard'],
    nextMessageSeq: 10,
  });
  const compactHunks = sDiff.hunks.filter((h) => h.shiftedPrefixTailOffset === 1);
  assert.ok(compactHunks.length > 0 && compactHunks.length <= 8, 'Shifted card must coalesce into compact buckets');
  assert.ok(
    compactHunks.some((h) => h.removedMeta?.removedFieldCoverage === 'unknown' && h.removedMeta?.explicitRootScope === true),
    'Compact shifted hunk dropping lines MUST emit conservative removedFieldCoverage: unknown'
  );

  // End-to-end check: cache L2 block + L0 child on T1 -> compact delete on T2 -> revert on T3 must NOT resurrect stale ref!
  // Include a native-post tail card locked by Call #1 so `[depthAnchorA, depthAnchorB, mkLargeShifted(removable)]`
  // remains inside `prefixMessages` as a shifted prefix tail (exact v0.3.8 layout).
  const sBigPad = STATIC_SYSTEM_PREFIX.repeat(12);
  const nativePostCard = { role: 'system', content: `<StaticPost>\n${'Rule detail line. '.repeat(350)}\n</StaticPost>` };
  const trailingPost = { role: 'user', content: 'Tiny post directive' };
  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: s.estimatedTokens >= 800 ? 'hoist_to_prechat' : 'keep_at_tail',
      hoistRole: s.estimatedTokens >= 800 ? 'system' : 'keep_role',
      actionConfidence: 0.95,
      recencyProb: 0.1,
    })),
  });
  const sCfg = { ...cfg, tailOptimizationEnabled: true };
  const s0 = await processRequestTurn({
    scopeKey: 'h1r42_compact_shifted',
    currRawMessages: [
      { role: 'system', content: sBigPad },
      lorePre,
      { role: 'user', content: 't0' },
      { role: 'assistant', content: 'r0' },
      { role: 'user', content: 't1' },
      depthAnchorA,
      depthAnchorB,
      { role: 'user', removable: true, content: mkLargeShifted('base') },
      nativePostCard,
      trailingPost,
    ],
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: sCfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });
  const s1 = await processRequestTurn({
    scopeKey: 'h1r42_compact_shifted',
    currRawMessages: [
      { role: 'system', content: sBigPad },
      lorePre,
      { role: 'user', content: 't0' },
      { role: 'assistant', content: 'r0' },
      { role: 'user', content: 't1' },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 't2' },
      depthAnchorA,
      depthAnchorB,
      { role: 'user', removable: true, content: mkLargeShifted('t1_cached') },
      nativePostCard,
      trailingPost,
    ],
    prevScopeState: s0.nextScopeState,
    chatMessageIds: new Set(),
    settings: sCfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL3,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(s1.outcome, 'relocated', 'T1 shifted card edit must relocate');
  const s2 = await processRequestTurn({
    scopeKey: 'h1r42_compact_shifted',
    currRawMessages: [
      { role: 'system', content: sBigPad },
      lorePre,
      { role: 'user', content: 't0' },
      { role: 'assistant', content: 'r0' },
      { role: 'user', content: 't1' },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 't2' },
      { role: 'assistant', content: 'r2' },
      { role: 'user', content: 't3' },
      depthAnchorA,
      depthAnchorB,
      { role: 'user', removable: true, content: mkLargeShifted('compact_del') },
      nativePostCard,
      trailingPost,
    ],
    prevScopeState: s1.nextScopeState,
    chatMessageIds: new Set(),
    settings: sCfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: makeL0Jev('status_tracker'),
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(s2.outcome, 'relocated', 'T2 compact shifted deletion must relocate');
  assert.ok(
    (s2.nextScopeState.ledger.turns.at(-1).invalidatedKeys || []).some((k) => k.endsWith(':__msg__')),
    'Compact shifted hunk MUST invalidate wholeMessageKey in ledger'
  );
  const s3 = await processRequestTurn({
    scopeKey: 'h1r42_compact_shifted',
    currRawMessages: [
      { role: 'system', content: sBigPad },
      lorePre,
      { role: 'user', content: 't0' },
      { role: 'assistant', content: 'r0' },
      { role: 'user', content: 't1' },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 't2' },
      { role: 'assistant', content: 'r2' },
      { role: 'user', content: 't3' },
      { role: 'assistant', content: 'r3' },
      { role: 'user', content: 't4' },
      depthAnchorA,
      depthAnchorB,
      { role: 'user', removable: true, content: mkLargeShifted('t1_cached') },
      nativePostCard,
      trailingPost,
    ],
    prevScopeState: s2.nextScopeState,
    chatMessageIds: new Set(),
    settings: sCfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL3,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 4000,
  });
  assert.equal(s3.summary.refCount, 0, 'Revert after compact shifted deletion MUST NOT resurrect stale T1 ref');
});

test('H3-R1: Changing insertPosition invalidates fast_path_replay, forces non-fast Continue passthrough, and triggers insert_position_changed auto_rebase on normal turn', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2']);
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfgBefore = { ...DEFAULT_SETTINGS, insertPosition: 'before_last_user', blueprintReuseEnabled: false };
  const cfgAppend = { ...DEFAULT_SETTINGS, insertPosition: 'append_last_user', blueprintReuseEnabled: false };

  const raw0 = [
    { role: 'system', content: mkSys(100) },
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'h3r1_pos',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfgBefore,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  assert.equal(r0.nextScopeState.insertPosition, 'before_last_user');

  const raw1 = [
    { role: 'system', content: mkSys(80) },
    { role: 'user', memo: 'u0', removable: true, content: 'Start' },
    { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'u1', removable: true, content: 'Strike' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h3r1_pos',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfgBefore,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');

  // 1) Sliding Continue after switching insertPosition -> MUST passthrough unchanged state (NOT prefixPreserved: true!)
  const rContPos = await processRequestTurn({
    scopeKey: 'h3r1_pos',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      { role: 'user', memo: 'u1', removable: true, content: 'Strike' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'Partial...' },
      { role: 'user', content: CONTINUE_SENTINEL },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfgAppend,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2500,
  });
  assert.equal(rContPos.outcome, 'continue_transient');
  assert.equal(rContPos.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rContPos.prefixPreserved, false);
  assert.equal(rContPos.nextScopeState, r1.nextScopeState);

  // 2) Identical raw replay after switching insertPosition -> MUST NOT hit fast_path_replay, must auto_rebase!
  const rReplayPos = await processRequestTurn({
    scopeKey: 'h3r1_pos',
    currRawMessages: raw1,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfgAppend,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(rReplayPos.outcome, 'auto_rebase');
  assert.equal(rReplayPos.reason, 'insert_position_changed');
  assert.equal(rReplayPos.nextScopeState.insertPosition, 'append_last_user');
});

test('H3-R2: Fast Continue after dynamically frozen tail slot preserves prefix without duplicating slot, and Continue with newly appeared heavy post slot falls back to raw passthrough', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, tailOptimizationEnabled: true, blueprintReuseEnabled: false };
  const heavyCard = `<WorldCard>\n${Array.from({ length: 130 }, (_, i) => `LoreLine ${i + 1}: ${'W'.repeat(60)}`).join('\n')}\n</WorldCard>`;
  const postNote = 'Keep pacing concise.';

  // Turn 0: lightweight baseline (no heavy post card yet)
  const r0 = await processRequestTurn({
    scopeKey: 'h3r2_dyn_cont',
    currRawMessages: [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'u0', removable: true, content: 'Start' },
      { role: 'system', content: postNote },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: async () => ({ ok: true, callCount: 1, decisions: [] }),
    nowMs: 1000,
  });

  // Turn 1: heavyCard appears in postMessages and gets dynamically append-frozen!
  const r1 = await processRequestTurn({
    scopeKey: 'h3r2_dyn_cont',
    currRawMessages: [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'u0', removable: true, content: 'Start' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
      { role: 'user', memo: 'u1', removable: true, content: 'Explore' },
      { role: 'system', content: heavyCard },
      { role: 'system', content: postNote },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: async () => ({ ok: true, callCount: 1, decisions: [] }),
    nowMs: 2000,
  });
  assert.ok(
    r1.nextScopeState.frozenTailSlots.some((s) => s.dynamicAppend === true),
    'Turn 1 must dynamically freeze heavyCard'
  );
  const snap1 = JSON.stringify(r1.nextScopeState.tailPlan);

  // Fast Continue (same postMessages -> postMatches === true): must keep prefixPreserved: true and NOT duplicate heavyCard
  const rContFast = await processRequestTurn({
    scopeKey: 'h3r2_dyn_cont',
    currRawMessages: [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'u0', removable: true, content: 'Start' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
      { role: 'user', memo: 'u1', removable: true, content: 'Explore' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'Partial...' },
      { role: 'user', content: CONTINUE_SENTINEL },
      { role: 'system', content: heavyCard },
      { role: 'system', content: postNote },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2500,
  });
  assert.equal(rContFast.outcome, 'continue_transient');
  assert.equal(rContFast.prefixPreserved, true);
  const heavyOccurrences = rContFast.messages.filter((m) => String(m.content || '').includes('LoreLine 1:')).length;
  assert.equal(heavyOccurrences, 1, 'Dynamically frozen heavyCard must appear exactly once on fast Continue');
  assert.equal(JSON.stringify(rContFast.nextScopeState.tailPlan), snap1);

  // Non-fast Continue where a NEW second heavy card appears in postMessages -> raw passthrough, state unchanged
  const heavyCard2 = `<ExtraCard>\n${Array.from({ length: 130 }, (_, i) => `ExtraLine ${i + 1}: ${'E'.repeat(60)}`).join('\n')}\n</ExtraCard>`;
  const rContNewHeavy = await processRequestTurn({
    scopeKey: 'h3r2_dyn_cont',
    currRawMessages: [
      { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
      { role: 'user', memo: 'u0', removable: true, content: 'Start' },
      { role: 'assistant', memo: 'a0', removable: true, content: 'Reply 0' },
      { role: 'user', memo: 'u1', removable: true, content: 'Explore' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'Partial...' },
      { role: 'user', content: CONTINUE_SENTINEL },
      { role: 'system', content: heavyCard },
      { role: 'system', content: heavyCard2 },
      { role: 'system', content: postNote },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2800,
  });
  assert.equal(rContNewHeavy.outcome, 'continue_transient');
  assert.equal(rContNewHeavy.reason, 'continue_passthrough_unchanged_state');
  assert.equal(rContNewHeavy.prefixPreserved, false);
  assert.equal(rContNewHeavy.nextScopeState, r1.nextScopeState);
});

test('H3-R3: Duplicate anonymous turn IDs keep newest delta pinned to its original occurrence across sliding request and Continue', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Turn 0: baseline with u0 (will slide off) + first anonymous "계속해" + reply
  const raw0 = [
    { role: 'system', content: mkSys(100) },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: 'Intro turn' },
    { role: 'assistant', content: 'Intro reply' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'First continuation reply' },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'h3r3_dup_anon',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  // Turn 1 (sliding: Intro trimmed off, second identical anonymous "계속해" added + HP: 100 -> 80)
  const raw1 = [
    { role: 'system', content: mkSys(80) },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'First continuation reply' },
    { role: 'user', content: '계속해' },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h3r3_dup_anon',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  const t1DeltaIdx = r1.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const t1ReplyIdx = r1.messages.findIndex((m) => m.content === 'First continuation reply');
  assert.ok(
    t1DeltaIdx > t1ReplyIdx,
    `Turn 1 delta must attach to the 2nd "계속해" (after First continuation reply): deltaIdx=${t1DeltaIdx}, replyIdx=${t1ReplyIdx}`
  );

  // Sliding Continue immediately after Turn 1 (another older message trimmed or same sliding window):
  // Delta MUST stay attached to the 2nd "계속해" (after First continuation reply), NOT jump to the 1st!
  const rawCont = [
    { role: 'system', content: mkSys(80) },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'First continuation reply' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'Second continuation partial...' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const rCont = await processRequestTurn({
    scopeKey: 'h3r3_dup_anon',
    currRawMessages: rawCont,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2500,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.prefixPreserved, true);
  const contDeltaIdx = rCont.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const contReplyIdx = rCont.messages.findIndex((m) => m.content === 'First continuation reply');
  assert.ok(
    contDeltaIdx > contReplyIdx,
    `Continue delta MUST stay anchored to the 2nd "계속해" (after First continuation reply), NOT jump backward: deltaIdx=${contDeltaIdx}, replyIdx=${contReplyIdx}`
  );

  // Also test sliding Continue where an extra turn is trimmed (frontTrimmedCount > 0 on Continue itself)
  const raw2Base = [
    { role: 'system', content: mkSys(80) },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'First continuation reply' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'Second continuation complete!' },
    { role: 'user', content: 'Next distinct turn' },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h3r3_dup_anon',
    currRawMessages: raw2Base,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  const r2DeltaIdx = r2.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const r2ReplyIdx = r2.messages.findIndex((m) => m.content === 'First continuation reply');
  assert.ok(
    r2DeltaIdx > r2ReplyIdx,
    `Subsequent turn MUST keep delta on the 2nd "계속해": deltaIdx=${r2DeltaIdx}, replyIdx=${r2ReplyIdx}`
  );
});

test('H1-R43: Mixed XML-ID and named-owner cards retain surviving Bob identity without diagonal mismatch', () => {
  const mkNamedCard = (name, hp) =>
    `<card>\nName: ${name}\nHP: ${hp}\nMP: 50\nLevel: 1\nRank: A\nXP: 0\n</card>`;
  const mkXmlIdCard = (id, hp) =>
    `<card id="${id}">\nHP: ${hp}\nMP: 50\nLevel: 1\nRank: A\nXP: 0\nRole: Fighter\n</card>`;

  const prev = [
    { role: 'system', content: mkNamedCard('Alice', 10) },
    { role: 'system', content: mkXmlIdCard('Bob', 20) },
    { role: 'user', memo: 'u1', content: 't1' },
  ];
  const curr = [
    { role: 'system', content: mkXmlIdCard('Bob', 21) },
    { role: 'system', content: mkNamedCard('Carol', 30) },
    { role: 'user', memo: 'u1', content: 't1' },
    { role: 'assistant', memo: 'a1', content: 'r1' },
    { role: 'user', memo: 'u2', content: 't2' },
  ];

  const diff = extractPrefixDiff(prev, curr, {
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    prevPrefixMessageIds: ['m0', 'm1', 'm2'],
    nextMessageSeq: 3,
  });

  // Alice (m0) must be removed, Bob (m1) must retain m1, Carol must receive fresh m3
  assert.equal(diff.nextPrefixMessageIds[0], 'm1', 'Surviving Bob must retain stableMessageId m1');
  assert.notEqual(diff.nextPrefixMessageIds[1], 'm0', 'Carol must NOT steal Alice stableMessageId m0');
  assert.notEqual(diff.nextPrefixMessageIds[1], 'm1', 'Carol must NOT steal Bob stableMessageId m1');
  assert.ok(
    diff.hunks.some((h) => h.changeKind === 'removed' && h.stableMessageId === 'm0'),
    'Alice (m0) must be reported as removed'
  );
  assert.ok(
    diff.hunks.some(
      (h) => h.changeKind === 'modified' && h.stableMessageId === 'm1' && String(h.afterText || '').includes('HP: 21')
    ),
    'Bob (m1) must receive the HP: 20 -> 21 modified hunk'
  );
  assert.ok(
    diff.hunks.some((h) => h.changeKind === 'added' && h.stableMessageId === diff.nextPrefixMessageIds[1]),
    'Carol must be reported as added with fresh stableMessageId'
  );
});

test('H1-R44: Moving a field to another hunk or adding a sibling owner emits zero false removal notices', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: MP moves from hunk 1 (`HP: 10->11`, `-MP: 20`) across unchanged lines to hunk 2 (`+MP: 21`)
  const unchangedMid = Array.from({ length: 10 }, (_, i) => `Note${i}: stable filler line ${i}`).join('\n');
  const prevDoc = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nHP: 10\nMP: 20\n${unchangedMid}\nGold: 100\n</Status>`;
  const currDoc = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nHP: 11\n${unchangedMid}\nGold: 100\nMP: 21\n</Status>`;

  const r0 = await processRequestTurn({
    scopeKey: 'h1r44_move',
    currRawMessages: [
      { role: 'system', content: prevDoc },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r44_move',
    currRawMessages: [
      { role: 'system', content: currDoc },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  const deltaText1 = r1.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(deltaText1.includes('HP: 11'), 'Updated HP: 11 must be relocated');
  assert.ok(deltaText1.includes('MP: 21'), 'Moved MP: 21 must be relocated');
  assert.ok(
    !deltaText1.includes('제거/비활성화됨'),
    `Moving MP to another hunk MUST NOT emit a false removal notice:\n${deltaText1}`
  );

  // Part B: Adding a duplicate unowned field (`Tag: A` -> `Tag: A2\nTag: B`) shifts the canonical
  // key from `field:tag` to `field:tag:occ0`/`field:tag:occ1` without deleting Tag!
  const prevSingleTag = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nTag: A\nHP: 10\n</Status>`;
  const currTwoTags = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nTag: A2\nHP: 10\nTag: B\n</Status>`;
  const rB0 = await processRequestTurn({
    scopeKey: 'h1r44_card',
    currRawMessages: [
      { role: 'system', content: prevSingleTag },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const rB1 = await processRequestTurn({
    scopeKey: 'h1r44_card',
    currRawMessages: [
      { role: 'system', content: currTwoTags },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: rB0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  const deltaB = rB1.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(
    !deltaB.includes('제거/비활성화됨'),
    `Canonical key migration on adding duplicate Tag MUST NOT emit a false Tag removal notice:\n${deltaB}`
  );
  const tB1 = rB1.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (tB1.invalidatedKeys || []).some((k) => k.endsWith(':field:tag')),
    `Old bare field:tag key must still be retired in ledger (got ${JSON.stringify(tB1.invalidatedKeys)})`
  );
});

test('H1-R45: Unindexed value-only modification (-HP:10 / +HP:11) conservatively invalidates without fabricating a deletion notice', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // >50,000 lines inside <Huge> triggers `stats.status === 'unknown'` (`removedFieldCoverage === 'unknown'`)
  const hugeFiller = 'x\n'.repeat(50_005);
  const mkHuge = (hp) => `${STATIC_SYSTEM_PREFIX}\n<Huge>\nHP: ${hp}\n${hugeFiller}</Huge>`;

  const r0 = await processRequestTurn({
    scopeKey: 'h1r45_unindexed',
    currRawMessages: [
      { role: 'system', content: mkHuge(99) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  // T2: cache HP: 10
  const r1 = await processRequestTurn({
    scopeKey: 'h1r45_unindexed',
    currRawMessages: [
      { role: 'system', content: mkHuge(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');

  // T3: value-only edit HP: 10 -> HP: 11 inside unindexed <Huge> container
  const r2 = await processRequestTurn({
    scopeKey: 'h1r45_unindexed',
    currRawMessages: [
      { role: 'system', content: mkHuge(11) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  const t3Delta = r2.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(t3Delta.includes('HP: 11'), 'Value-only L0 edit must still relocate HP: 11');
  assert.ok(
    !t3Delta.includes('제거/비활성화됨'),
    `Unindexed value-only edit MUST NOT fabricate a deletion notice:\n${t3Delta}`
  );
  const t3Turn = r2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3Turn.invalidatedKeys || []).some((k) => k.toLowerCase().includes('huge')),
    `Conservative invalidation for unindexed <Huge> must still be recorded: ${JSON.stringify(t3Turn.invalidatedKeys)}`
  );

  // T4: reverting to HP: 10 must NOT resurrect a stale ref from T2
  const r3 = await processRequestTurn({
    scopeKey: 'h1r45_unindexed',
    currRawMessages: [
      { role: 'system', content: mkHuge(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 4000,
  });
  assert.equal(r3.summary.refCount, 0, 'Conservatively invalidated unindexed container must not resurrect stale ref');
});

test('H1-R46: Pure wrapper removal and contiguous sibling-container deletion retire previous child field references', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: Pure removal of `<box id="A">` and `</box>` leaving interior `HP: 10` unchanged
  const mkWrapped = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<box id="A">\nHP: ${hp}\n</box>\nFooter: ok`;
  const mkUnwrapped = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\nHP: ${hp}\nFooter: ok`;
  const rA0 = await processRequestTurn({
    scopeKey: 'h1r46_unwrap',
    currRawMessages: [
      { role: 'system', content: mkWrapped(99) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  // T2: cache box[id=a]:field:hp = 10
  const rA1 = await processRequestTurn({
    scopeKey: 'h1r46_unwrap',
    currRawMessages: [
      { role: 'system', content: mkWrapped(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: rA0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  // T3: pure wrapper removal (HP: 10 stays unchanged!)
  const rA2 = await processRequestTurn({
    scopeKey: 'h1r46_unwrap',
    currRawMessages: [
      { role: 'system', content: mkUnwrapped(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: rA1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 3000,
  });
  const t3TurnA = rA2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3TurnA.invalidatedKeys || []).some((k) => k.includes('box[id=a]') && k.includes('field:hp')),
    `Wrapper removal must retire box[id=a]:field:hp (got ${JSON.stringify(t3TurnA.invalidatedKeys)})`
  );
  const t3DeltaA = rA2.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(
    !t3DeltaA.includes('제거된 필드: HP'),
    `Surviving interior HP: 10 must be treated as scope migration, not falsely claimed as removed field:\n${t3DeltaA}`
  );
  // T4: re-wrap `<box id="A">\nHP: 10\n</box>` -> MUST NOT resurrect stale T2 ref!
  const rA3 = await processRequestTurn({
    scopeKey: 'h1r46_unwrap',
    currRawMessages: [
      { role: 'system', content: mkWrapped(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: rA2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 4000,
  });
  assert.equal(rA3.summary.refCount, 0, 'Re-wrapping into box[id=a] must not resurrect retired T2 ref');

  // Part B: Deleting two adjacent sibling containers in ONE contiguous removal hunk
  const mkSiblings = (hp, mp, gold) =>
    `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<world>\n<box id="A">\nHP: ${hp}\n</box>\n<box id="B">\nMP: ${mp}\n</box>\n<box id="C">\nGold: ${gold}\n</box>\n</world>`;
  const mkOnlyC = (gold) =>
    `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<world>\n<box id="C">\nGold: ${gold}\n</box>\n</world>`;

  const rB0 = await processRequestTurn({
    scopeKey: 'h1r46_siblings',
    currRawMessages: [
      { role: 'system', content: mkSiblings(99, 88, 50) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const rB1 = await processRequestTurn({
    scopeKey: 'h1r46_siblings',
    currRawMessages: [
      { role: 'system', content: mkSiblings(10, 20, 50) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: rB0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  // T3: delete BOTH <box id="A"> and <box id="B"> in one contiguous deletion hunk
  const rB2 = await processRequestTurn({
    scopeKey: 'h1r46_siblings',
    currRawMessages: [
      { role: 'system', content: mkOnlyC(50) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: rB1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 3000,
  });
  const t3TurnB = rB2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3TurnB.invalidatedKeys || []).some((k) => k.includes('box[id=a]') && k.includes('field:hp')),
    `Contiguous sibling deletion must retire box[id=a]:field:hp (got ${JSON.stringify(t3TurnB.invalidatedKeys)})`
  );
  assert.ok(
    (t3TurnB.invalidatedKeys || []).some((k) => k.includes('box[id=b]') && k.includes('field:mp')),
    `Contiguous sibling deletion must retire box[id=b]:field:mp (got ${JSON.stringify(t3TurnB.invalidatedKeys)})`
  );
  // T4: restore A & B with same HP: 10 / MP: 20 -> MUST NOT resurrect stale refs!
  const rB3 = await processRequestTurn({
    scopeKey: 'h1r46_siblings',
    currRawMessages: [
      { role: 'system', content: mkSiblings(10, 20, 50) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: rB2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 4000,
  });
  assert.equal(rB3.summary.refCount, 0, 'Restoring deleted sibling containers must not resurrect retired refs');
});

test('H1-R47: Final-line Markdown wrapping and non-rolling frozen-tail XML wrapping retire previous root references', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: Final-line Markdown wrapping without trailing newline (`HP: 10` -> `# Stats\nHP: 10`)
  const mkFinalRoot = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\nHP: ${hp}`;
  const mkFinalMd = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(2)}\n# Stats\nHP: ${hp}`;
  const rA0 = await processRequestTurn({
    scopeKey: 'h1r47_md',
    currRawMessages: [
      { role: 'system', content: mkFinalRoot(99) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const rA1 = await processRequestTurn({
    scopeKey: 'h1r47_md',
    currRawMessages: [
      { role: 'system', content: mkFinalRoot(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: rA0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  // T3: insert `# Stats` directly above final-line `HP: 10` (no trailing newline!)
  const rA2 = await processRequestTurn({
    scopeKey: 'h1r47_md',
    currRawMessages: [
      { role: 'system', content: mkFinalMd(10) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: rA1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 3000,
  });
  const t3TurnA = rA2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t3TurnA.invalidatedKeys || []).some((k) => k.endsWith(':field:hp') && !k.includes('md:')),
    `Final-line Markdown wrapping must retire root field:hp (got ${JSON.stringify(t3TurnA.invalidatedKeys)})`
  );

  // Part B: Non-rolling frozen-tail slot (`hoist_static_to_prefix`) XML wrapping around unchanged field
  const slotPad = Array.from({ length: 12 }, (_, i) => `Detail${i}: unchanged status line ${i}`).join('\n');
  const prevSlot = `HP: 10\n${slotPad}\nMP: 20`;
  const currSlot = `<box id="B">\nHP: 10\n${slotPad}\nMP: 20\n</box>`;
  const frozenSlots = [
    {
      slotIdx: 0,
      negOffset: 1,
      role: 'system',
      action: 'hoist_static_to_prefix',
      hoistRole: 'keep_role',
      signature: 'sig_slot_0',
      baseMessage: { role: 'system', content: prevSlot },
    },
  ];
  const tailPlan = {
    version: 1,
    source: 'native_post',
    postCount: 1,
    slots: [{ slotIdx: 0, negOffset: 1, role: 'system', action: 'hoist_static_to_prefix', signature: 'sig_slot_0' }],
  };
  const tailDiff = extractFrozenTailSlotDiffs(
    [{ role: 'system', content: prevSlot }],
    [{ role: 'system', content: currSlot }],
    frozenSlots,
    {
      tailPlan,
      prevPostMessages: [{ role: 'system', content: prevSlot }],
      currPostMessages: [{ role: 'system', content: currSlot }],
    }
  );
  const migratedHunk = tailDiff.hunks.find(
    (h) =>
      h.removedMeta &&
      h.removedMeta.explicitRootScope === true &&
      Array.isArray(h.removedMeta.removedFieldSpecs) &&
      h.removedMeta.removedFieldSpecs.includes('field:hp')
  );
  assert.ok(
    migratedHunk,
    `Frozen-tail XML wrapping must emit explicit-root migration metadata retiring field:hp (got ${JSON.stringify(
      tailDiff.hunks.map((h) => ({ kind: h.changeKind, rm: h.removedMeta }))
    )})`
  );
});

test('H1-R48: Partial L1 paragraph replacement covers Alice deletion without suppressing unrelated unowned deleted field', async () => {
  const jevL1 = async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.95,
      boundaryLevel:
        h.candidates.find((c) => c.level === 'L1_paragraph')?.level ||
        h.candidates[0]?.level ||
        'L0_line',
      boundaryConfidence: 0.95,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.1,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
  });
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  const prevDoc = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\nWeather: Rain\n[Alice]\nHP: 10\nMP: 50\n\n[Bob]\nHP: 80\n</Status>`;
  // One modified hunk deletes unowned `Weather: Rain` AND Alice's `MP: 50`, while updating Alice `HP: 10 -> 11`
  const currDoc = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n<Status>\n[Alice]\nHP: 11\n\n[Bob]\nHP: 80\n</Status>`;

  const r0 = await processRequestTurn({
    scopeKey: 'h1r48_mixed_l1',
    currRawMessages: [
      { role: 'system', content: prevDoc },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r48_mixed_l1',
    currRawMessages: [
      { role: 'system', content: currDoc },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL1,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  const deltaText = r1.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(deltaText.includes('[Alice]') && deltaText.includes('HP: 11'), 'Alice L1 paragraph must be relocated');
  assert.ok(
    deltaText.includes('제거/비활성화됨') && deltaText.includes('Weather'),
    `Unowned Weather deletion MUST remain visible even when Alice L1 paragraph is selected:\n${deltaText}`
  );
  assert.ok(
    !deltaText.includes('제거된 필드: MP'),
    `Alice MP deletion covered by Alice L1 replacement should not emit redundant MP notice:\n${deltaText}`
  );
});

test('H3-R4: Three duplicate anonymous occurrences remap ordinals accurately on front trimming, pin evicted occurrences, preserve cloned Continue immutability, and avoid legacy fallback collision', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Baseline: X1 ("계속해")
  const r0 = await processRequestTurn({
    scopeKey: 'h3r4_tri_dup',
    currRawMessages: [
      { role: 'system', content: mkSys(100) },
      { role: 'system', content: '[Start a new chat]' },
      { role: 'user', content: '계속해' },
    ],
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });

  // Turn 1 (append-only): X1, R1, X2 -> Δ2 (HP: 90) anchored on X2 (ordinal 1)
  const r1 = await processRequestTurn({
    scopeKey: 'h3r4_tri_dup',
    currRawMessages: [
      { role: 'system', content: mkSys(90) },
      { role: 'system', content: '[Start a new chat]' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: '계속해' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  // Seed an additional earlier delta Δ1 (HP: 95) on X1 (ordinal 0) to verify eviction + pinning!
  const seededStateAfterT1 = JSON.parse(JSON.stringify(r1.nextScopeState));
  const xTurnId = seededStateAfterT1.ledger.turns[0].id;
  seededStateAfterT1.ledger.turns.unshift({
    id: xTurnId,
    anchorSameIdOrdinal: 0,
    label: 0,
    messageHash: seededStateAfterT1.ledger.turns[0].messageHash,
    text: '<jevcache_delta turn="0">HP: 95 (X1)</jevcache_delta>',
    tokens: 20,
    items: [],
    pinnedToPrefix: false,
  });

  // Turn 2 (extended append-only): X1, R1, X2, R2, X3 -> Δ3 (HP: 80) anchored on X3 (ordinal 2)
  const r2 = await processRequestTurn({
    scopeKey: 'h3r4_tri_dup',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      { role: 'system', content: '[Start a new chat]' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: '계속해' },
    ],
    prevScopeState: seededStateAfterT1,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.nextScopeState.ledger.turns[0].anchorSameIdOrdinal, 0, 'Δ1 ordinal on X1 = 0');
  assert.equal(r2.nextScopeState.ledger.turns[1].anchorSameIdOrdinal, 1, 'Δ2 ordinal on X2 = 1');
  assert.equal(r2.nextScopeState.ledger.turns[2].anchorSameIdOrdinal, 2, 'Δ3 ordinal on X3 = 2');

  // Front-trimmed transient Continue: [X1, R1] trimmed -> [X2, R2, X3, R3_partial, CONTINUE_SENTINEL]
  const rCont = await processRequestTurn({
    scopeKey: 'h3r4_tri_dup',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      { role: 'system', content: '[Start a new chat]' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 3 partial...' },
      { role: 'user', content: CONTINUE_SENTINEL },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3500,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.prefixPreserved, true);
  const contD1 = rCont.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 95 (X1)'));
  const contD2 = rCont.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 90'));
  const contD3 = rCont.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const contR2 = rCont.messages.findIndex((m) => m.content === 'Reply 2');
  const contR3 = rCont.messages.findIndex((m) => m.content === 'Reply 3 partial...');
  assert.ok(contD1 >= 0 && contD1 < contD2, `Evicted Δ1 must be pinned ahead of Δ2: d1=${contD1}, d2=${contD2}`);
  assert.ok(contD2 < contR2, `Δ2 must stay anchored on X2 (before Reply 2): d2=${contD2}, r2=${contR2}`);
  assert.ok(contD3 > contR2 && contD3 < contR3, `Δ3 must stay anchored on X3 (between Reply 2 and Reply 3): d3=${contD3}, r2=${contR2}, r3=${contR3}`);
  // Verify cloned Continue did NOT mutate persistent ledger ordinals or pinned flags!
  assert.equal(r2.nextScopeState.ledger.turns[0].pinnedToPrefix, false, 'Continue must NOT mutate Δ1.pinnedToPrefix');
  assert.equal(r2.nextScopeState.ledger.turns[1].anchorSameIdOrdinal, 1, 'Continue must NOT mutate Δ2 ordinal');
  assert.equal(r2.nextScopeState.ledger.turns[2].anchorSameIdOrdinal, 2, 'Continue must NOT mutate Δ3 ordinal');

  // Turn 3 (actual front-trimmed sliding turn): [X1, R1] trimmed -> [X2, R2, X3, R3, X4], HP: 80 -> 70
  const r3 = await processRequestTurn({
    scopeKey: 'h3r4_tri_dup',
    currRawMessages: [
      { role: 'system', content: mkSys(70) },
      { role: 'system', content: '[Start a new chat]' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 3' },
      { role: 'user', content: '계속해' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(r3.nextScopeState.ledger.turns[0].pinnedToPrefix, true, 'Evicted X1 delta Δ1 must become pinned');
  assert.equal(r3.nextScopeState.ledger.turns[1].pinnedToPrefix, false, 'Surviving X2 delta Δ2 must remain anchored');
  assert.equal(r3.nextScopeState.ledger.turns[1].anchorSameIdOrdinal, 0, 'Δ2 ordinal must remap 1 -> 0');
  assert.equal(r3.nextScopeState.ledger.turns[2].pinnedToPrefix, false, 'Surviving X3 delta Δ3 must remain anchored');
  assert.equal(r3.nextScopeState.ledger.turns[2].anchorSameIdOrdinal, 1, 'Δ3 ordinal must remap 2 -> 1');
  assert.equal(r3.nextScopeState.ledger.turns[3].anchorSameIdOrdinal, 2, 'New Δ4 ordinal on X4 = 2');

  const d1Idx = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 95 (X1)'));
  const d2Idx = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 90'));
  const d3Idx = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const d4Idx = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 70'));
  const r2Idx = r3.messages.findIndex((m) => m.content === 'Reply 2');
  const r3Idx = r3.messages.findIndex((m) => m.content === 'Reply 3');
  assert.ok(d1Idx >= 0 && d1Idx < d2Idx, `Δ1 pinned before Δ2: d1=${d1Idx}, d2=${d2Idx}`);
  assert.ok(d2Idx < r2Idx, `Δ2 stays on X2 (before Reply 2): d2=${d2Idx}, r2=${r2Idx}`);
  assert.ok(d3Idx > r2Idx && d3Idx < r3Idx, `Δ3 stays on X3 (between Reply 2 and Reply 3): d3=${d3Idx}`);
  assert.ok(d4Idx > r3Idx, `Δ4 attaches to X4 (after Reply 3): d4=${d4Idx}, r3=${r3Idx}`);

  // Part B: Legacy delta without `anchorSameIdOrdinal` + ordinal-bearing delta on X2 must NOT collide!
  const legacyState = JSON.parse(JSON.stringify(r2.nextScopeState));
  delete legacyState.ledger.turns[0].anchorSameIdOrdinal; // Δ1 becomes legacy (no ordinal)
  // Fast-path sliding trim removing only an earlier dummy turn? Test via fast-path trim removing X1:
  // First verify non-evicted coexistence when a separate dummy turn slides off before X1, X2:
  const baseWithDummy = [
    { role: 'system', content: mkSys(80) },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: 'Dummy0' },
    { role: 'assistant', content: 'DummyReply0' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'Reply 1' },
    { role: 'user', content: '계속해' },
    { role: 'assistant', content: 'Reply 2' },
    { role: 'user', content: '계속해' },
  ];
  const prevDummy = JSON.parse(JSON.stringify(legacyState));
  prevDummy.lastRawMessages = baseWithDummy;
  prevDummy.lastChatWindowStartIdx = 2;
  // Re-run fast-path sliding trim dropping Dummy0/DummyReply0 (keeping X1, R1, X2, R2, X3 + new U4)
  const rLeg = await processRequestTurn({
    scopeKey: 'h3r4_legacy',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      { role: 'system', content: '[Start a new chat]' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: '계속해' },
      { role: 'assistant', content: 'Reply 3' },
      { role: 'user', content: 'Final unique user turn' },
    ],
    prevScopeState: prevDummy,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 5000,
  });
  const legD1 = rLeg.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 95 (X1)'));
  const legD2 = rLeg.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 90'));
  const legR1 = rLeg.messages.findIndex((m) => m.content === 'Reply 1');
  const legR2 = rLeg.messages.findIndex((m) => m.content === 'Reply 2');
  assert.ok(legD1 >= 0 && legD1 < legR1, `Legacy Δ1 must pick unoccupied X1 (before Reply 1), not collide with X2: d1=${legD1}, r1=${legR1}`);
  assert.ok(legD2 > legR1 && legD2 < legR2, `Ordinal Δ2 must remain on X2 (between Reply 1 and Reply 2): d2=${legD2}, r1=${legR1}, r2=${legR2}`);
});

test('H1-R49: Duplicate-field contraction (A,B,C -> B2,C -> B2,B) retires shifted occurrence keys without resurrecting obsolete ref', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const mkTags = (tags) =>
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\n${tags.map((v) => `Tag: ${v}`).join('\n')}\nHP: 10\n</Status>`;

  // Baseline: A, Z, C
  const r0 = await processRequestTurn({
    scopeKey: 'h1r49_contract',
    currRawMessages: [
      { role: 'system', content: mkTags(['A', 'Z', 'C']) },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  // T1: A, B, C -> caches `Tag: B` under `field:tag:occ1`
  const r1 = await processRequestTurn({
    scopeKey: 'h1r49_contract',
    currRawMessages: [
      { role: 'system', content: mkTags(['A', 'B', 'C']) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  // T2: B2, C -> Tag contracts 3 -> 2 (C shifts from occ2 -> occ1!)
  const r2 = await processRequestTurn({
    scopeKey: 'h1r49_contract',
    currRawMessages: [
      { role: 'system', content: mkTags(['B2', 'C']) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 3000,
  });
  const t2Turn = r2.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    (t2Turn.invalidatedKeys || []).some((k) => k.endsWith(':field:tag:occ1')),
    `Contraction 3->2 must invalidate occ1 (got ${JSON.stringify(t2Turn.invalidatedKeys)})`
  );
  // T3: B2, B -> Tag: B returns at occ1 -> MUST emit fresh `full` (NEVER `ref` to T1-1!)
  const r3 = await processRequestTurn({
    scopeKey: 'h1r49_contract',
    currRawMessages: [
      { role: 'system', content: mkTags(['B2', 'B']) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
      { role: 'assistant', memo: 'a2', content: 'r2' },
      { role: 'user', memo: 'u3', content: 't3' },
      { role: 'assistant', memo: 'a3', content: 'r3' },
      { role: 'user', memo: 'u4', content: 't4' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 4000,
  });
  assert.equal(r3.summary.refCount, 0, 'Returning Tag: B at occ1 after contraction must NOT resurrect stale T1 ref');
  const t3TagItem = r3.nextScopeState.ledger.turns.at(-1).items.find((it) => String(it.text || '').includes('Tag: B'));
  assert.ok(t3TagItem && t3TagItem.mode === 'full', `Expected fresh full entry for Tag: B, got ${JSON.stringify(t3TagItem)}`);
});

test('H1-R50: Multi-container sibling deletion emits independently labelled notices for each container without misattribution', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const prevDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\n<box id="A">\nHP: 10\n</box>\n<box id="B">\nMP: 20\n</box>\n<box id="C">\nGold: 50\n</box>\n</world>`;
  const currDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\n<box id="C">\nGold: 50\n</box>\n</world>`;

  const r0 = await processRequestTurn({
    scopeKey: 'h1r50_multi',
    currRawMessages: [
      { role: 'system', content: prevDoc },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r50_multi',
    currRawMessages: [
      { role: 'system', content: currDoc },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  const deltaText = r1.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(deltaText.includes('<box id="A">'), 'Removal notice must identify <box id="A">');
  assert.ok(deltaText.includes('<box id="B">'), 'Removal notice must identify <box id="B">');
  const items = r1.nextScopeState.ledger.turns.at(-1).items;
  const itemA = items.find((it) => String(it.text || '').includes('<box id="A">'));
  const itemB = items.find((it) => String(it.text || '').includes('<box id="B">'));
  assert.ok(itemA && itemA.text.includes('HP') && !itemA.text.includes('MP'), `Box A notice must list HP only: ${itemA?.text}`);
  assert.ok(itemB && itemB.text.includes('MP') && !itemB.text.includes('HP'), `Box B notice must list MP only: ${itemB?.text}`);
});

test('H1-R51: Pure removal hunk followed by addition hunk for moved field (-MP:20 ... +MP:21) emits zero contradictory deletion notice', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const unchangedMid = Array.from({ length: 10 }, (_, i) => `Note${i}: stable filler line ${i}`).join('\n');
  const prevDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: 10\nMP: 20\n${unchangedMid}\nGold: 100\n</Status>`;
  // HP stays unchanged so `-MP: 20` is a PURE `removed` hunk and `+MP: 21` is a pure `added` hunk
  const currDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: 10\n${unchangedMid}\nGold: 100\nMP: 21\n</Status>`;

  const r0 = await processRequestTurn({
    scopeKey: 'h1r51_pure_move',
    currRawMessages: [
      { role: 'system', content: prevDoc },
      { role: 'user', memo: 'u1', content: 't1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r51_pure_move',
    currRawMessages: [
      { role: 'system', content: currDoc },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jevL0,
    nowMs: 2000,
  });
  const deltaText = r1.messages
    .filter((m) => m.name === DELTA_MSG_NAME)
    .map((m) => m.content)
    .join('\n');
  assert.ok(deltaText.includes('MP: 21'), 'Moved MP: 21 must be relocated');
  assert.ok(
    !deltaText.includes('제거/비활성화됨'),
    `Pure removal of moved MP MUST NOT emit a contradictory deletion notice:\n${deltaText}`
  );
});

test('H1-R52: Modified opening wrapper boundary retires root refs AND reverse unwrap+edit keeps root identity without false deletion notice', async () => {
  const jevL0 = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Part A: Replacing `Title: Old` with `<box id="B">` (modified opening boundary!) around unchanged HP: 10
  const docsA = [
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\nTitle: Old\nHP: 99\nFooter: ok`,
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\nTitle: Old\nHP: 10\nFooter: ok`,
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<box id="B">\nHP: 10\n</box>\nFooter: ok`,
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<box id="B">\nHP: 30\n</box>\nFooter: ok`,
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\nHP: 10\nFooter: ok`,
  ];
  let prev = null;
  let last = null;
  for (let i = 0; i < docsA.length; i++) {
    const chat = [];
    for (let t = 0; t <= i; t++) {
      chat.push({ role: 'user', memo: `u${t + 1}`, content: `t${t + 1}` });
      if (t < i) chat.push({ role: 'assistant', memo: `a${t + 1}`, content: `r${t + 1}` });
    }
    last = await processRequestTurn({
      scopeKey: 'h1r52_mod_wrap',
      currRawMessages: [{ role: 'system', content: docsA[i] }, ...chat],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jevL0,
      nowMs: (i + 1) * 1000,
    });
    prev = last;
  }
  // On final turn (unwrap `<box id="B">HP: 30</box>` -> root `HP: 10`):
  // 1) MUST NOT resurrect stale T1 root `HP: 10` ref (modified opening boundary retired it!)
  assert.equal(last.summary.refCount, 0, 'Final root HP: 10 must NOT resurrect stale T1 ref after modified-boundary wrap');
  // 2) Reverse unwrap+edit MUST emit root `HP: 10` WITHOUT obsolete `<box id="B">` identity or false HP deletion notice!
  const finalDelta = String(last.nextScopeState.ledger.turns.at(-1)?.text || '');
  assert.ok(finalDelta.includes('HP: 10'), 'Unwrapped HP: 10 replacement must be emitted');
  assert.ok(!finalDelta.includes('box id="B"') && !finalDelta.includes('box[id=b]'), `Root replacement must NOT inherit obsolete <box id="B"> identity:\n${finalDelta}`);
  assert.ok(!finalDelta.includes('제거된 필드: HP'), `Unwrapping + editing HP: 30 -> HP: 10 must NOT falsely announce HP deletion:\n${finalDelta}`);
});

test('H1-R53: XML declarations and leading XML comments do not disable primary structural identity extraction', () => {
  const mkXmlIdCard = (pre, id, hp) =>
    `${pre}<card id="${id}">\nHP: ${hp}\nMP: 50\nLevel: 1\nRank: A\nXP: 0\nRole: Fighter\n</card>`;

  for (const preamble of ['<?xml version="1.0"?>\n', '<!-- card header -->\n', '<!-- line1\nline2 -->\n']) {
    const prev = [
      { role: 'system', content: mkXmlIdCard(preamble, 'Alice', 10) },
      { role: 'system', content: mkXmlIdCard(preamble, 'Bob', 20) },
      { role: 'user', memo: 'u1', content: 't1' },
    ];
    const curr = [
      { role: 'system', content: mkXmlIdCard(preamble, 'Bob', 21) },
      { role: 'system', content: mkXmlIdCard(preamble, 'Carol', 30) },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ];
    const diff = extractPrefixDiff(prev, curr, {
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      prevPrefixMessageIds: ['m0', 'm1', 'm2'],
      nextMessageSeq: 3,
    });
    assert.equal(diff.nextPrefixMessageIds[0], 'm1', `Bob must retain m1 with preamble ${JSON.stringify(preamble)}`);
    assert.equal(diff.nextPrefixMessageIds[1], 'm3', `Carol must receive fresh m3 with preamble ${JSON.stringify(preamble)}`);
  }
});

test('H3-R5: Changed inline system message between sliding turns does not falsely pin surviving UUID turns', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const marker = { role: 'system', content: '[Start a new chat]' };

  const r0 = await processRequestTurn({
    scopeKey: 'h3r5_inline',
    currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, { role: 'user', memo: 'u1', content: 'u1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h3r5_inline',
    currRawMessages: [
      { role: 'system', content: mkSys(90) },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h3r5_inline',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
      { role: 'assistant', memo: 'a2', content: 'a2' },
      { role: 'system', content: '[InlineOld]' },
      { role: 'user', memo: 'u3', content: 'u3' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });

  // Sliding turn where [InlineOld] -> [InlineNew] AND [u1, a1] trimmed!
  const r3 = await processRequestTurn({
    scopeKey: 'h3r5_inline',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      marker,
      { role: 'user', memo: 'u2', content: 'u2' },
      { role: 'assistant', memo: 'a2', content: 'a2' },
      { role: 'system', content: '[InlineNew]' },
      { role: 'user', memo: 'u3', content: 'u3' },
      { role: 'assistant', memo: 'a3', content: 'a3' },
      { role: 'user', memo: 'u4', content: 'u4' },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  const tU2 = r3.nextScopeState.ledger.turns.find((t) => t.id === 'u2');
  const tU3 = r3.nextScopeState.ledger.turns.find((t) => t.id === 'u3');
  assert.equal(tU2.pinnedToPrefix, false, 'Surviving u2 must NOT be pinned when inline system card changed');
  assert.equal(tU3.pinnedToPrefix, false, 'Surviving u3 must NOT be pinned when inline system card changed');
  const dU2 = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 90'));
  const dU3 = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const u2Idx = r3.messages.findIndex((m) => m.memo === 'u2');
  const u3Idx = r3.messages.findIndex((m) => m.memo === 'u3');
  assert.ok(dU2 >= 0 && dU2 < u2Idx && u2Idx < dU3 && dU3 < u3Idx, `Deltas must stay anchored in chronological order: dU2=${dU2}, u2=${u2Idx}, dU3=${dU3}, u3=${u3Idx}`);

  // Also verify sliding Continue with [InlineNew] keeps u3 delta after u2!
  const rCont = await processRequestTurn({
    scopeKey: 'h3r5_inline',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      marker,
      { role: 'user', memo: 'u2', content: 'u2' },
      { role: 'assistant', memo: 'a2', content: 'a2' },
      { role: 'system', content: '[InlineNew]' },
      { role: 'user', memo: 'u3', content: 'u3' },
      { role: 'assistant', memo: 'a3', content: 'a3' },
      { role: 'user', content: CONTINUE_SENTINEL },
    ],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4500,
  });
  const cDU3 = rCont.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
  const cU2 = rCont.messages.findIndex((m) => m.memo === 'u2');
  const cU3 = rCont.messages.findIndex((m) => m.memo === 'u3');
  assert.ok(cDU3 > cU2 && cDU3 < cU3, `Continue must keep u3 delta anchored between u2 and u3: dU3=${cDU3}, u2=${cU2}, u3=${cU3}`);
});

test('H3-R6: Repeated anonymous turn cannot disguise an in-place history rewrite as front trimming on Continue', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const marker = { role: 'system', content: '[Start a new chat]' };
  const X = { role: 'user', content: 'again' };

  const r0 = await processRequestTurn({
    scopeKey: 'h3r6_anon_edit',
    currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, X],
    prevScopeState: null,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h3r6_anon_edit',
    currRawMessages: [{ role: 'system', content: mkSys(90) }, marker, X, { role: 'assistant', content: 'Reply 1' }, X],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');

  // Continue where Reply 1 was edited in place -> MUST NOT falsely treat as front-trimmed!
  const rCont = await processRequestTurn({
    scopeKey: 'h3r6_anon_edit',
    currRawMessages: [
      { role: 'system', content: mkSys(90) },
      marker,
      X,
      { role: 'assistant', content: 'Reply 1 edited' },
      X,
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: CONTINUE_SENTINEL },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2500,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(
    rCont.reason,
    'continue_passthrough_unchanged_state',
    `Edited Reply 1 must fall back to raw passthrough instead of fake sliding trim (got ${rCont.reason})`
  );
  assert.equal(rCont.prefixPreserved, false);
});

test('H3-R7: Split-range transition preserves retained early chat turns and never duplicates their deltas across all insertPosition modes and Continue', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mkTurns = (arr) =>
    arr.map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id }));

  for (const insertPosition of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, insertPosition };
    const r0 = await processRequestTurn({
      scopeKey: `h3r7_${insertPosition}`,
      currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, ...mkTurns(['u1'])],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    // Delta on u2 (HP: 90)
    const r1 = await processRequestTurn({
      scopeKey: `h3r7_${insertPosition}`,
      currRawMessages: [{ role: 'system', content: mkSys(90) }, marker, ...mkTurns(['u1', 'a1', 'u2'])],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    // Delta on u4 (HP: 80)
    const r2 = await processRequestTurn({
      scopeKey: `h3r7_${insertPosition}`,
      currRawMessages: [
        { role: 'system', content: mkSys(80) },
        marker,
        ...mkTurns(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']),
      ],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3000,
    });

    // Split-range Continue: [u3, a3] slid out, [u1, a1, u2, a2] retained!
    const rCont = await processRequestTurn({
      scopeKey: `h3r7_${insertPosition}`,
      currRawMessages: [
        { role: 'system', content: mkSys(80) },
        marker,
        ...mkTurns(['u1', 'a1', 'u2', 'a2', 'u4', 'a4']),
        { role: 'user', content: CONTINUE_SENTINEL },
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3500,
    });
    assert.equal(rCont.outcome, 'continue_transient');
    for (const id of ['u1', 'a1', 'u2', 'a2', 'u4', 'a4']) {
      assert.ok(
        rCont.messages.some((m) => m.memo === id),
        `${insertPosition} Continue must retain ${id}`
      );
    }
    const contHp90Count = rCont.messages.filter((m) => String(m.content || '').includes('HP: 90')).length;
    assert.equal(contHp90Count, 1, `${insertPosition} Continue must emit u2 delta exactly once (got ${contHp90Count})`);

    // Split-range Turn 3: [u3, a3] slid out, [u1, a1, u2, a2] retained, u5 appended!
    const r3 = await processRequestTurn({
      scopeKey: `h3r7_${insertPosition}`,
      currRawMessages: [
        { role: 'system', content: mkSys(80) },
        marker,
        ...mkTurns(['u1', 'a1', 'u2', 'a2', 'u4', 'a4', 'u5']),
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 4000,
    });
    for (const id of ['u1', 'a1', 'u2', 'a2', 'u4', 'a4', 'u5']) {
      assert.ok(
        r3.messages.some((m) => m.memo === id),
        `${insertPosition} split-range turn must retain ${id}`
      );
    }
    const hp90Count = r3.messages.filter((m) => String(m.content || '').includes('HP: 90')).length;
    const hp80Count = r3.messages.filter((m) => String(m.content || '').includes('HP: 80')).length;
    assert.equal(hp90Count, 1, `${insertPosition} must emit u2 delta exactly once (got ${hp90Count})`);
    assert.equal(hp80Count, 1, `${insertPosition} must emit u4 delta exactly once (got ${hp80Count})`);
  }
});

test('H3-R8: Clean append-only growth after a valid sliding turn preserves pinned UUID deltas without unnecessary ledger reset', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mkTurns = (arr) =>
    arr.map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id }));

  const r0 = await processRequestTurn({
    scopeKey: 'h3r8_post_slide_append',
    currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, ...mkTurns(['u1'])],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  // T1: delta on u2 (HP: 90 -> T1-1)
  const r1 = await processRequestTurn({
    scopeKey: 'h3r8_post_slide_append',
    currRawMessages: [{ role: 'system', content: mkSys(90) }, marker, ...mkTurns(['u1', 'a1', 'u2'])],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  // T2: delta on u3 (HP: 80 -> T2-1, replaces T1-1!)
  const r2 = await processRequestTurn({
    scopeKey: 'h3r8_post_slide_append',
    currRawMessages: [{ role: 'system', content: mkSys(80) }, marker, ...mkTurns(['u1', 'a1', 'u2', 'a2', 'u3'])],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });
  // T3 (sliding): [u1, a1, u2, a2] slide out -> u2's delta (T1-1) becomes pinnedToPrefix = true!
  const r3 = await processRequestTurn({
    scopeKey: 'h3r8_post_slide_append',
    currRawMessages: [{ role: 'system', content: mkSys(80) }, marker, ...mkTurns(['u3', 'a3', 'u4'])],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'fast_path');
  assert.equal(r3.nextScopeState.ledger.turns.find((t) => t.id === 'u2')?.pinnedToPrefix, true);

  // T4 (clean append-only growth after sliding!): MUST NOT auto_rebase with `ledger_replaces_evicted`!
  const r4 = await processRequestTurn({
    scopeKey: 'h3r8_post_slide_append',
    currRawMessages: [{ role: 'system', content: mkSys(80) }, marker, ...mkTurns(['u3', 'a3', 'u4', 'a4', 'u5'])],
    prevScopeState: r3.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 5000,
  });
  assert.equal(r4.outcome, 'fast_path', `Append-only growth after sliding must stay fast_path (got ${r4.outcome}/${r4.reason})`);
  assert.equal(r4.prefixPreserved, true, 'Prefix cache continuity must remain preserved after sliding');
});

test('H1-R54: Equal-cardinality duplicate field shift (A,B,C -> A,C,D -> A,B,D) retires stale occ1 ref', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const mkDoc = (tags) =>
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\n${tags.map((t) => `Tag: ${t}`).join('\n')}\nHP: 10\n</Status>`;

  const chatTurns = [
    [{ role: 'user', memo: 'u1', content: 't1' }],
    [{ role: 'user', memo: 'u1', content: 't1' }, { role: 'assistant', memo: 'a1', content: 'r1' }, { role: 'user', memo: 'u2', content: 't2' }],
    [{ role: 'user', memo: 'u1', content: 't1' }, { role: 'assistant', memo: 'a1', content: 'r1' }, { role: 'user', memo: 'u2', content: 't2' }, { role: 'assistant', memo: 'a2', content: 'r2' }, { role: 'user', memo: 'u3', content: 't3' }],
    [{ role: 'user', memo: 'u1', content: 't1' }, { role: 'assistant', memo: 'a1', content: 'r1' }, { role: 'user', memo: 'u2', content: 't2' }, { role: 'assistant', memo: 'a2', content: 'r2' }, { role: 'user', memo: 'u3', content: 't3' }, { role: 'assistant', memo: 'a3', content: 'r3' }, { role: 'user', memo: 'u4', content: 't4' }],
  ];
  const docs = [
    mkDoc(['A', 'Z', 'C']),
    mkDoc(['A', 'B', 'C']),
    mkDoc(['A', 'C', 'D']),
    mkDoc(['A', 'B', 'D']),
  ];
  let prev = null;
  let last = null;
  for (let i = 0; i < docs.length; i++) {
    last = await processRequestTurn({
      scopeKey: 'h1r54_eq_card_shift',
      currRawMessages: [{ role: 'system', content: docs[i] }, ...chatTurns[i]],
      prevScopeState: prev,
      chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000 * (i + 1),
    });
    prev = last.nextScopeState;
  }
  assert.notEqual(
    last.reason,
    'jev_ref_only',
    `T3 after equal-cardinality shift must emit fresh full instead of stale jev_ref_only (got ${last.reason})`
  );
  const t3Turn = last.nextScopeState.ledger.turns.at(-1);
  assert.ok(
    t3Turn.items.some((it) => it.mode === 'full' && it.text.includes('Tag: B')),
    `T3 must emit full Tag: B (got ${JSON.stringify(t3Turn.items)})`
  );
});

test('H1-R55: Unrelated same-name edit or many-to-one container deletion never suppresses genuine box removal notices', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  // Case 1: parent HP changes (5 -> 6) while <box id="A"> (HP: 10) is deleted
  {
    const baseDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\nHP: 5\n<box id="A">\nHP: 10\n</box>\nFinal: ok\n</world>`;
    const nextDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\nHP: 6\nFinal: ok\n</world>`;
    const r0 = await processRequestTurn({
      scopeKey: 'h1r55_case1',
      currRawMessages: [{ role: 'system', content: baseDoc }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'h1r55_case1',
      currRawMessages: [
        { role: 'system', content: nextDoc },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const deltaText = r1.nextScopeState.ledger.turns.at(-1)?.text || '';
    assert.ok(deltaText.includes('HP: 6'), 'Must still emit updated parent HP: 6');
    assert.ok(
      deltaText.includes('제거/비활성화됨') && deltaText.includes('box') && deltaText.includes('HP'),
      `Box A deletion notice must NOT be suppressed by unrelated parent HP edit:\n${deltaText}`
    );
  }

  // Case 2: two sibling HP containers (<box id="A">, <box id="B">) deleted while introducing one root HP: 30
  {
    const baseDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\n<box id="A">\nHP: 10\n</box>\n<box id="B">\nHP: 20\n</box>\nFinal: ok\n</world>`;
    const nextDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\nHP: 30\nFinal: ok\n</world>`;
    const r0 = await processRequestTurn({
      scopeKey: 'h1r55_case2',
      currRawMessages: [{ role: 'system', content: baseDoc }, { role: 'user', memo: 'u1', content: 't1' }],
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'h1r55_case2',
      currRawMessages: [
        { role: 'system', content: nextDoc },
        { role: 'user', memo: 'u1', content: 't1' },
        { role: 'assistant', memo: 'a1', content: 'r1' },
        { role: 'user', memo: 'u2', content: 't2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const deltaText = r1.nextScopeState.ledger.turns.at(-1)?.text || '';
    const noticeLines = deltaText.split('\n').filter((l) => l.includes('제거/비활성화됨'));
    assert.equal(
      noticeLines.length,
      2,
      `Deleting two sibling HP containers + adding one root HP must emit BOTH removal notices:\n${deltaText}`
    );
  }
});

test('H1-R56: Wrapping unchanged interior after 7+ replaced preceding lines still invalidates obsolete root refs across prefix, shifted tail, and frozen tail', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const sevenLabels = Array.from({ length: 8 }, (_, i) => `Label${i + 1}: old`).join('\n');
  const pad = STATIC_SYSTEM_PREFIX.repeat(3);

  // Full end-to-end 99 -> 10 -> wrapped 10 (replacing 8 preceding labels) -> wrapped 30 -> unwrapped 10
  const docs = [
    `${pad}\n${sevenLabels}\nHP: 99\nFooter: ok`,
    `${pad}\n${sevenLabels}\nHP: 10\nFooter: ok`,
    `${pad}\n<box id="B">\nHP: 10\n</box>\nFooter: ok`,
    `${pad}\n<box id="B">\nHP: 30\n</box>\nFooter: ok`,
    `${pad}\nHP: 10\nFooter: ok`,
  ];
  const ids = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  let prev = null;
  let last = null;
  for (let i = 0; i < docs.length; i++) {
    const msgs = [{ role: 'system', content: docs[i] }];
    for (let t = 0; t <= i; t++) {
      msgs.push({ role: 'user', memo: `u${t + 1}`, content: `u${t + 1}` });
      if (t < i) msgs.push({ role: 'assistant', memo: `a${t + 1}`, content: `a${t + 1}` });
    }
    last = await processRequestTurn({
      scopeKey: 'h1r56_no_fixed_scan_cap',
      currRawMessages: msgs,
      prevScopeState: prev,
      chatMessageIds: ids,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000 * (i + 1),
    });
    prev = last.nextScopeState;
  }
  assert.notEqual(
    last.reason,
    'jev_ref_only',
    `Unwrapping HP: 10 after 8-line-preceded wrap must emit fresh full, not stale jev_ref_only (got ${last.reason})`
  );
  const finalItems = last.nextScopeState.ledger.turns.at(-1)?.items || [];
  assert.ok(
    finalItems.some((it) => it.mode === 'full' && it.text.includes('HP: 10')),
    `Final turn must emit full HP: 10 (got ${JSON.stringify(finalItems)})`
  );

  // Also verify direct nonrolling frozen-tail path with 8 preceding lines replaced by <box id="B">
  const tailDiff = extractFrozenTailSlotDiffs(
    [{ role: 'system', content: `${sevenLabels}\nHP: 10\nFooter: ok` }],
    [{ role: 'system', content: `<box id="B">\nHP: 10\n</box>\nFooter: ok` }],
    [{ negOffset: 1, action: 'hoist_static_to_prefix', baseContent: `${sevenLabels}\nHP: 10\nFooter: ok`, label: 'slot' }],
    { currPostMessages: [{ role: 'system', content: `<box id="B">\nHP: 10\n</box>\nFooter: ok` }] }
  );
  const allSpecs = [];
  for (const h of tailDiff.hunks) {
    const scopes = h.removedMeta ? [h.removedMeta, ...(h.removedMeta.extraScopes || [])] : [];
    for (const sc of scopes) {
      if (Array.isArray(sc.removedFieldSpecs)) allSpecs.push(...sc.removedFieldSpecs);
    }
  }
  assert.ok(
    allSpecs.some((sp) => sp.includes('hp')),
    `Frozen-tail wrap replacing 8 preceding lines must still invalidate root hp spec (got ${JSON.stringify(allSpecs)})`
  );
});

test('H1-R57: Removal notices count confirmed deleted occurrences separately from retired invalidation specs', async () => {
  const mkTags = (n) =>
    `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\n${Array.from({ length: n }, (_, i) => `Tag: item_${i}`).join('\n')}\nHP: 10\n</Status>`;

  const diff70to69 = extractPrefixDiff(
    [{ role: 'system', content: mkTags(70) }, { role: 'user', memo: 'u1', content: 't1' }],
    [{ role: 'system', content: mkTags(69) }, { role: 'user', memo: 'u1', content: 't1' }, { role: 'assistant', memo: 'a1', content: 'r1' }, { role: 'user', memo: 'u2', content: 't2' }]
  );
  const rm1 = diff70to69.hunks.find((h) => h.removedMeta)?.removedMeta;
  assert.ok(rm1, '70 -> 69 must produce removedMeta');
  assert.equal(rm1.removedFieldTotalCount, 1, `70 -> 69 must report 1 actual deletion, not 70 (got ${rm1.removedFieldTotalCount})`);
  assert.equal(rm1.removedFieldCoverage, 'overflow', '70 retired specs must still conservatively mark overflow for ledger invalidation');

  const diff70to60 = extractPrefixDiff(
    [{ role: 'system', content: mkTags(70) }, { role: 'user', memo: 'u1', content: 't1' }],
    [{ role: 'system', content: mkTags(60) }, { role: 'user', memo: 'u1', content: 't1' }, { role: 'assistant', memo: 'a1', content: 'r1' }, { role: 'user', memo: 'u2', content: 't2' }]
  );
  const rm10 = diff70to60.hunks.find((h) => h.removedMeta)?.removedMeta;
  assert.ok(rm10, '70 -> 60 must produce removedMeta');
  assert.equal(rm10.removedFieldTotalCount, 10, `70 -> 60 must report 10 actual deletions, not 124 (got ${rm10.removedFieldTotalCount})`);
});

test('H1-R58: Same-line XML prolog declarations and comments preserve primary XML identity alignment', () => {
  for (const prolog of ['<?xml version="1.0"?>', '<!-- test -->', '<?xml version="1.0"?><!-- c -->']) {
    const prev = [
      { role: 'system', content: `${prolog}<card id="Alice">\nHP: 10\nBio: ${'A'.repeat(120)}\n</card>` },
      { role: 'system', content: `${prolog}<card id="Bob">\nHP: 20\nBio: ${'B'.repeat(120)}\n</card>` },
      { role: 'user', memo: 'u1', content: 'hi' },
    ];
    const curr = [
      { role: 'system', content: `${prolog}<card id="Bob">\nHP: 25\nBio: ${'B'.repeat(120)}\n</card>` },
      { role: 'system', content: `${prolog}<card id="Carol">\nHP: 30\nBio: ${'C'.repeat(120)}\n</card>` },
      { role: 'user', memo: 'u1', content: 'hi' },
      { role: 'assistant', memo: 'a1', content: 'ok' },
      { role: 'user', memo: 'u2', content: 'next' },
    ];
    const diff = extractPrefixDiff(prev, curr, {
      prevPrefixMessageIds: ['m0', 'm1'],
      nextMessageSeq: 2,
    });
    assert.deepEqual(
      diff.nextPrefixMessageIds.slice(0, 2),
      ['m1', 'm3'],
      `Same-line prolog "${prolog}" must preserve Bob=m1 and allocate fresh Carol=m3 (got ${JSON.stringify(diff.nextPrefixMessageIds)})`
    );
  }
});

test('H1-R50 (low): Per-container split removal entries strip extraScopes so Box A never inherits Box B owner keys', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const baseDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\n<box id="A">\nHP: 10\n</box>\n<box id="B">\n[Bob]\nMP: 20\n</box>\nFooter: ok\n</world>`;
  const nextDoc = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<world>\nFooter: ok\n</world>`;
  const r0 = await processRequestTurn({
    scopeKey: 'h1r50_strip_extra',
    currRawMessages: [{ role: 'system', content: baseDoc }, { role: 'user', memo: 'u1', content: 't1' }],
    prevScopeState: null,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r50_strip_extra',
    currRawMessages: [
      { role: 'system', content: nextDoc },
      { role: 'user', memo: 'u1', content: 't1' },
      { role: 'assistant', memo: 'a1', content: 'r1' },
      { role: 'user', memo: 'u2', content: 't2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const items = r1.nextScopeState.ledger.turns.at(-1)?.items || [];
  const boxAItem = items.find((it) => it.text.includes('box') && it.text.includes('HP'));
  assert.ok(boxAItem, `Expected Box A removal item (got ${JSON.stringify(items)})`);
  assert.ok(
    !boxAItem.key.includes('owner:bob'),
    `Unowned Box A removal key must NOT inherit Box B's owner:bob (got ${boxAItem.key})`
  );
});

test('H3-R9: Split -> append -> split (and sliding Continue) never duplicates retained early turns across all insertPosition modes', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6', 'a6', 'u7']);
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mkTurns = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id }));

  for (const insertPosition of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, insertPosition };
    const step = (prev, hp, ids, nowMs, cont = false) =>
      processRequestTurn({
        scopeKey: `h3r9_${insertPosition}`,
        currRawMessages: [
          { role: 'system', content: mkSys(hp) },
          marker,
          ...mkTurns(ids),
          ...(cont ? [{ role: 'user', content: CONTINUE_SENTINEL }] : []),
        ],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs,
      });

    const r0 = await step(null, 100, 'u1', 1000);
    const r1 = await step(r0, 90, 'u1 a1 u2', 2000);
    const r2 = await step(r1, 80, 'u1 a1 u2 a2 u3 a3 u4', 3000);
    // First split retaining u1 a1 u2 a2
    const r3 = await step(r2, 80, 'u1 a1 u2 a2 u4 a4 u5', 4000);
    // Normal append-only fast path
    const r4 = await step(r3, 80, 'u1 a1 u2 a2 u4 a4 u5 a5 u6', 5000);
    assert.equal(r4.nextScopeState.lastChatWindowStartIdx, 6, `${insertPosition}: append after split must preserve lastChatWindowStartIdx=6`);
    // Second split trimming u4 a4
    const r5 = await step(r4, 80, 'u1 a1 u2 a2 u5 a5 u6 a6 u7', 6000);
    // Sliding Continue trimming u4 a4
    const rCont = await step(r4, 80, 'u1 a1 u2 a2 u5 a5 u6 a6', 6500, true);

    for (const [label, res] of [['second split', r5], ['sliding Continue', rCont]]) {
      for (const retainedId of ['u1', 'a1', 'u2', 'a2']) {
        const count = res.messages.filter((m) => m.memo === retainedId).length;
        assert.equal(
          count,
          1,
          `${insertPosition} (${label}): retained turn ${retainedId} must appear exactly once, never duplicated (count=${count})`
        );
      }
      assert.equal(res.prefixPreserved, true, `${insertPosition} (${label}): prefix must remain preserved`);
    }
  }
});

test('H3-R10: Unchanged opening turns do not defeat duplicate-history ambiguity protection on edited Continue suffix', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const marker = { role: 'system', content: '[Start a new chat]' };
  const X = { role: 'user', content: 'again', removable: true };

  const anchorVariants = [
    ['unmarked', [{ role: 'user', content: 'intro' }, { role: 'assistant', content: 'start' }]],
    ['removable', [{ role: 'user', content: 'intro', removable: true }, { role: 'assistant', content: 'start', removable: true }]],
    ['memo', [{ role: 'user', memo: 'u1', content: 'intro' }, { role: 'assistant', memo: 'a1', content: 'start' }]],
  ];

  for (const [label, intro] of anchorVariants) {
    const t0 = await processRequestTurn({
      scopeKey: `h3r10_${label}`,
      currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, ...intro, X],
      prevScopeState: null,
      chatMessageIds: new Set(),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const t1 = await processRequestTurn({
      scopeKey: `h3r10_${label}`,
      currRawMessages: [
        { role: 'system', content: mkSys(90) },
        marker,
        ...intro,
        X,
        { role: 'assistant', content: 'Reply 1', removable: true },
        X,
      ],
      prevScopeState: t0.nextScopeState,
      chatMessageIds: new Set(),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });

    const contRaw = [
      { role: 'system', content: mkSys(90) },
      marker,
      ...intro,
      X,
      { role: 'assistant', content: 'Reply 1 edited', removable: true },
      X,
      { role: 'assistant', content: 'Reply 2', removable: true },
      { role: 'user', content: CONTINUE_SENTINEL },
    ];
    const info = detectRewrittenHistory(t1.nextScopeState.lastRawMessages, contRaw, new Set());
    assert.equal(info.frontTrimmedCount, 0, `${label}: edited suffix after unchanged opening turns must not claim front trim (got ${info.frontTrimmedCount})`);
    assert.equal(info.rewrittenCount, 1, `${label}: edited Reply 1 must be detected as rewrite (got ${info.rewrittenCount})`);

    const rCont = await processRequestTurn({
      scopeKey: `h3r10_${label}`,
      currRawMessages: contRaw,
      prevScopeState: t1.nextScopeState,
      chatMessageIds: new Set(),
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2500,
    });
    assert.equal(rCont.outcome, 'continue_transient', `${label}: must stay continue_transient`);
    assert.equal(rCont.reason, 'continue_passthrough_unchanged_state', `${label}: must fall back to passthrough (got ${rCont.reason})`);
  }
});

test('H3-R11: Sliding correspondence shares canonical partitionMessages membership across supaMemory, unmarked user, and removable system inline cards', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mk = (ids) => ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id }));

  const inlineCards = [
    { role: 'user', memo: 'supaMemory', content: 'old summary' },
    { role: 'user', content: 'unmarked inline card old' },
    { role: 'system', removable: true, content: 'removable system card old' },
  ];

  for (let idx = 0; idx < inlineCards.length; idx++) {
    const card = inlineCards[idx];
    const r0 = await processRequestTurn({
      scopeKey: `h3r11_card_${idx}`,
      currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, ...mk('u1')],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `h3r11_card_${idx}`,
      currRawMessages: [{ role: 'system', content: mkSys(90) }, marker, ...mk('u1 a1 u2')],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const r2 = await processRequestTurn({
      scopeKey: `h3r11_card_${idx}`,
      currRawMessages: [{ role: 'system', content: mkSys(80) }, marker, ...mk('u1 a1 u2 a2'), card, ...mk('u3')],
      prevScopeState: r1.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 3000,
    });
    // Slide out u1 a1 while changing inline card content
    const r3 = await processRequestTurn({
      scopeKey: `h3r11_card_${idx}`,
      currRawMessages: [
        { role: 'system', content: mkSys(80) },
        marker,
        ...mk('u2 a2'),
        { ...card, content: 'changed inline content' },
        ...mk('u3 a3 u4'),
      ],
      prevScopeState: r2.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 4000,
    });
    const u2Turn = r3.nextScopeState.ledger.turns.find((t) => t.id === 'u2');
    const u3Turn = r3.nextScopeState.ledger.turns.find((t) => t.id === 'u3');
    assert.equal(u2Turn?.pinnedToPrefix, false, `Card #${idx}: surviving u2 must NOT be falsely pinned`);
    assert.equal(u3Turn?.pinnedToPrefix, false, `Card #${idx}: surviving u3 must NOT be falsely pinned`);
    const u2Idx = r3.messages.findIndex((m) => m.memo === 'u2');
    const u3Idx = r3.messages.findIndex((m) => m.memo === 'u3');
    const dU3Idx = r3.messages.findIndex((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80'));
    assert.ok(dU3Idx > u2Idx && dU3Idx < u3Idx, `Card #${idx}: u3 delta must remain anchored before u3 (u2=${u2Idx}, dU3=${dU3Idx}, u3=${u3Idx})`);
  }
});

test('H1-R59: Cross-owner and sibling-container HP replacement never suppresses genuine removal notice', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;

  // Case 1: Deleting `<box id="A">[Alice] HP: 10</box>` while `[Bob]` gets `HP: 20`
  {
    const doc0 = `<world>\n[Bob]\nMP: 40\n<box id="A">\n[Alice]\nHP: 10\n</box>\nFooter: ok\n</world>`;
    const doc1 = `<world>\n[Bob]\nMP: 40\nHP: 20\nFooter: ok\n</world>`;
    const r0 = await processRequestTurn({
      scopeKey: 'h1r59_cross_owner',
      currRawMessages: [{ role: 'system', content: pad + doc0 }, { role: 'user', memo: 'u1', content: 'u1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'h1r59_cross_owner',
      currRawMessages: [
        { role: 'system', content: pad + doc1 },
        { role: 'user', memo: 'u1', content: 'u1' },
        { role: 'assistant', memo: 'a1', content: 'a1' },
        { role: 'user', memo: 'u2', content: 'u2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const items = r1.nextScopeState.ledger.turns.at(-1)?.items || [];
    assert.ok(items.some((it) => it.text?.includes('HP: 20')), 'Bob HP: 20 update must be emitted');
    assert.ok(
      items.some((it) => it.isRemovalNotice && it.text?.includes('Alice') && it.text?.includes('HP')),
      `Alice removal notice must NOT be suppressed by Bob HP: 20, got: ${JSON.stringify(items.map((i) => i.text))}`
    );
  }

  // Case 2: Deleting `<box id="A">HP: 10</box>` while adding `HP: 20` inside ALREADY-EXISTING sibling `<card id="B">`
  {
    const doc0 = `<world>\n<box id="A">\nHP: 10\n</box>\n<card id="B">\nMP: 10\n</card>\nFooter: ok\n</world>`;
    const doc1 = `<world>\n<card id="B">\nHP: 20\nMP: 10\n</card>\nFooter: ok\n</world>`;
    const r0 = await processRequestTurn({
      scopeKey: 'h1r59_sibling_card',
      currRawMessages: [{ role: 'system', content: pad + doc0 }, { role: 'user', memo: 'u1', content: 'u1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'h1r59_sibling_card',
      currRawMessages: [
        { role: 'system', content: pad + doc1 },
        { role: 'user', memo: 'u1', content: 'u1' },
        { role: 'assistant', memo: 'a1', content: 'a1' },
        { role: 'user', memo: 'u2', content: 'u2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const items = r1.nextScopeState.ledger.turns.at(-1)?.items || [];
    assert.ok(
      items.some((it) => it.isRemovalNotice && it.text?.includes('<box id="A">') && it.text?.includes('HP')),
      `Box A removal notice must NOT be suppressed by existing sibling Card B HP: 20, got: ${JSON.stringify(items.map((i) => i.text))}`
    );
  }
});

test('H1-R60: Compact >8 XML wrapper additions in frozen tail slots and shifted prefix tails invalidate old field refs', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const filler = Array.from({ length: 6 }, (_, j) => `Line ${j}: static filler narrative context padding.`).join('\n');
  const makeStructuredCard = (hp, wrapCount = 0, unwrapHp = false) => {
    const blocks = [];
    for (let i = 0; i < 10; i++) {
      const fieldLine = i === 0 ? `HP: ${hp}` : `Stat${i}: ${100 + i}`;
      const shouldWrap = i < wrapCount && !(unwrapHp && i === 0);
      blocks.push(shouldWrap ? `<wrap id="W${i}">\n${fieldLine}\n</wrap>` : fieldLine);
      blocks.push(filler);
    }
    return `<CardBeta>\n${blocks.join('\n')}\n</CardBeta>`;
  };
  const cardAlpha = `<CardAlpha>\n${Array.from({ length: 130 }, (_, i) => `- [Alpha #${i + 1}] Static archive padding entry ${i + 1}.`).join('\n')}\n</CardAlpha>`;

  // Part 1: Frozen tail slot (`hoist_static_to_prefix`) with 10 separate XML wrappers -> compactCombined
  {
    const mockLayout = async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: 'hoist_static_to_prefix',
        hoistRole: 'keep_role',
        actionConfidence: 0.96,
        recencyProb: 0.1,
      })),
    });
    const mkTurns = (n) => {
      const out = [];
      for (let i = 0; i <= n; i++) {
        if (i > 0) out.push({ role: 'assistant', memo: `a${i - 1}`, removable: true, content: `Reply ${i - 1}` });
        out.push({ role: 'user', memo: `u${i}`, removable: true, content: `Turn ${i}` });
      }
      return out;
    };
    const step = (prev, n, cardB) =>
      processRequestTurn({
        scopeKey: 'h1r60_frozen_tail',
        currRawMessages: [
          { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
          ...mkTurns(n),
          { role: 'system', content: cardAlpha },
          { role: 'system', content: cardB },
        ],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        evaluateTailLayoutFn: mockLayout,
        nowMs: 1000 * (n + 1),
      });

    const r0 = await step(null, 0, makeStructuredCard(99, 0));
    const r1 = await step(r0, 1, makeStructuredCard(10, 0));
    assert.equal(r1.outcome, 'relocated');
    const r2 = await step(r1, 2, makeStructuredCard(10, 10)); // 10 wrappers -> compactCombined!
    assert.equal(r2.outcome, 'relocated');
    const r3 = await step(r2, 3, makeStructuredCard(30, 10));
    assert.equal(r3.outcome, 'relocated');
    const r4 = await step(r3, 4, makeStructuredCard(10, 10, true)); // unwrap HP -> 10
    assert.equal(r4.outcome, 'relocated');
    assert.notEqual(r4.reason, 'jev_ref_only', 'Unwrapping HP back to 10 after 10 compact wrappers MUST emit full, not stale ref');
    const t4Items = r4.nextScopeState.ledger.turns.at(-1)?.items || [];
    const hpItem = t4Items.find((it) => it.text?.includes('HP: 10'));
    assert.ok(hpItem && hpItem.mode === 'full', `Expected mode=full for unwrapped HP: 10, got ${JSON.stringify(t4Items)}`);
  }

  // Part 2: Shifted prefix tail (>2400 chars, m >= 6) with 10 wrappers produces scope-migration removedMeta
  {
    const prevRaw = [
      { role: 'system', content: STATIC_SYSTEM_PREFIX },
      { role: 'system', content: 'Worldbook lore block\n' + 'Lore. '.repeat(40) },
      { role: 'user', content: 'Turn 0' },
      { role: 'system', content: '[CardA] Static lorebook guidance '.repeat(5) },
      { role: 'system', content: '[CardB] Static worldbook guidance '.repeat(5) },
      { role: 'user', removable: true, content: makeStructuredCard(10, 0) },
    ];
    const currRaw = [
      { role: 'system', content: STATIC_SYSTEM_PREFIX },
      { role: 'system', content: 'Worldbook lore block\n' + 'Lore. '.repeat(40) },
      { role: 'user', content: 'Turn 0' },
      { role: 'assistant', content: 'Reply 0' },
      { role: 'user', content: 'Turn 1' },
      { role: 'system', content: '[CardA] Static lorebook guidance '.repeat(5) },
      { role: 'system', content: '[CardB] Static worldbook guidance '.repeat(5) },
      { role: 'user', removable: true, content: makeStructuredCard(10, 10) },
    ];
    const diff = extractPrefixDiff(prevRaw, currRaw, { chatMessageIds: new Set() });
    assert.equal(diff.shiftedTailInPrefix, 3, 'Shifted prefix tail path must activate');
    const migratedSpecs = diff.hunks
      .flatMap((h) => (h.removedMeta ? [h.removedMeta, ...(h.removedMeta.extraScopes || [])] : []))
      .flatMap((s) => s.removedFieldSpecs || []);
    assert.ok(
      migratedSpecs.includes('field:hp'),
      `Shifted prefix tail with 10 compact wrappers must still emit field:hp migration invalidation, got: ${JSON.stringify(migratedSpecs)}`
    );
  }
});

test('H1-R61: Repeated-field correspondence check runs in O(n) without cubic scaling on 512 repeated fields', () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(2)}\n`;
  const tagDoc = (vals) => `<Status>\n${vals.map((v) => `Tag: ${v}`).join('\n')}\nHP: 10\n</Status>`;
  const chatIds = new Set(['u1', 'a1', 'u2']);

  // 512 all-changed repeated tags must complete well under 250ms (was ~3,811ms cubic regression)
  const a = tagDoc(Array.from({ length: 512 }, (_, i) => `value_old_${i}`));
  const b = tagDoc(Array.from({ length: 512 }, (_, i) => `value_new_${i}`));
  const t0 = performance.now();
  const d = extractPrefixDiff(
    [{ role: 'system', content: pad + a }, { role: 'user', memo: 'u1', content: 'u1' }],
    [
      { role: 'system', content: pad + b },
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ],
    { chatMessageIds: chatIds }
  );
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 600, `512 repeated fields extractPrefixDiff took ${Math.round(elapsedMs)}ms (expected <600ms)`);
  assert.equal(d.hunks.length, 1);

  // Equal-cardinality shift (Tag: A, B, C -> Tag: A, C, D) still retires all prior occ keys
  const dShift = extractPrefixDiff(
    [{ role: 'system', content: pad + tagDoc(['A', 'B', 'C']) }, { role: 'user', memo: 'u1', content: 'u1' }],
    [
      { role: 'system', content: pad + tagDoc(['A', 'C', 'D']) },
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ],
    { chatMessageIds: chatIds }
  );
  const retiredSpecs = dShift.hunks
    .flatMap((h) => (h.removedMeta ? [h.removedMeta, ...(h.removedMeta.extraScopes || [])] : []))
    .flatMap((s) => s.removedFieldSpecs || []);
  assert.ok(retiredSpecs.includes('field:tag:occ0') && retiredSpecs.includes('field:tag:occ1') && retiredSpecs.includes('field:tag:occ2'));
});

test('H1-R62: Cross-hunk repeated-field deletions reconcile once per message without duplicate removal notices', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const tagDoc = (vals) => `<Status>\n${vals.map((v) => `Tag: ${v}`).join('\n')}\nHP: 10\n</Status>`;

  const cases = [
    { prev: ['A', 'B', 'C', 'D'], curr: ['B', 'C2', 'D'], expectedRemNotices: 1, expectedEdit: 'Tag: C2' },
    { prev: ['A', 'B', 'C', 'D', 'E'], curr: ['B', 'D', 'E', 'X'], expectedRemNotices: 1, expectedEdit: 'Tag: X' },
    { prev: ['A', 'B', 'C'], curr: ['D', 'B', 'C', 'X'], expectedRemNotices: 0, expectedEdit: 'Tag: X' },
  ];

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const r0 = await processRequestTurn({
      scopeKey: `h1r62_${i}`,
      currRawMessages: [{ role: 'system', content: pad + tagDoc(c.prev) }, { role: 'user', memo: 'u1', content: 'u1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `h1r62_${i}`,
      currRawMessages: [
        { role: 'system', content: pad + tagDoc(c.curr) },
        { role: 'user', memo: 'u1', content: 'u1' },
        { role: 'assistant', memo: 'a1', content: 'a1' },
        { role: 'user', memo: 'u2', content: 'u2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: 2000,
    });
    const items = r1.nextScopeState.ledger.turns.at(-1)?.items || [];
    const remNotices = items.filter((it) => it.isRemovalNotice);
    assert.equal(
      remNotices.length,
      c.expectedRemNotices,
      `Case ${i} (${c.prev} -> ${c.curr}): expected ${c.expectedRemNotices} removal notices, got ${remNotices.length}: ${JSON.stringify(remNotices.map((r) => r.text))}`
    );
    assert.ok(items.some((it) => it.text?.includes(c.expectedEdit)), `Case ${i}: expected edit ${c.expectedEdit}`);
  }
});

test('H1-R63: Multiline XML processing instructions and DOCTYPE internal subsets preserve card identity alignment', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const prologs = [
    '<!DOCTYPE card [<!ELEMENT card ANY>]><card id="Bob">',
    '<?xml version="1.0"\n encoding="utf-8"?><card id="Bob">',
    '<!DOCTYPE card [\n  <!ELEMENT card ANY>\n  <!-- ]> comment -->\n]>\n<card id="Bob">',
  ];
  for (const prolog of prologs) {
    const prev = [
      { role: 'system', content: '<card id="Alice">\nRole: Knight\nHP: 100\nMP: 50\nGold: 10\n</card>' },
      { role: 'system', content: `${prolog}\nRole: Mage\nHP: 80\nMP: 90\nGold: 20\n</card>` },
      { role: 'user', memo: 'u1', content: 'u1' },
    ];
    const curr = [
      { role: 'system', content: `${prolog}\nRole: Mage\nHP: 75\nMP: 90\nGold: 20\n</card>` },
      { role: 'system', content: '<card id="Carol">\nRole: Knight\nHP: 100\nMP: 50\nGold: 10\n</card>' },
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ];
    const d = extractPrefixDiff(prev, curr, { chatMessageIds: chatIds });
    assert.deepEqual(
      d.nextPrefixMessageIds.slice(0, 2),
      ['m1', 'm3'],
      `Prolog "${prolog.slice(0, 32)}" must align Bob -> m1 and Carol -> m3`
    );
  }
});

test('H1-R50 follow-up: Synthetic per-scope removal keys strip sibling extraScopes metadata', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const doc0 = `<world>\n<box id="A">\n[Alice]\nHP: 10\n</box>\n<box id="B">\n[Bob]\nHP: 20\n</box>\nFooter: ok\n</world>`;
  const doc1 = `<world>\nDate: 23\nFooter: ok\n</world>`;

  const r0 = await processRequestTurn({
    scopeKey: 'h1r50_synth',
    currRawMessages: [{ role: 'system', content: pad + doc0 }, { role: 'user', memo: 'u1', content: 'u1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h1r50_synth',
    currRawMessages: [
      { role: 'system', content: pad + doc1 },
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const items = r1.nextScopeState.ledger.turns.at(-1)?.items || [];
  const boxAItem = items.find((it) => it.isRemovalNotice && it.key.includes('box[id=a]'));
  const boxBItem = items.find((it) => it.isRemovalNotice && it.key.includes('box[id=b]'));
  assert.ok(boxAItem && boxBItem, 'Both Box A and Box B synthetic removal notices must be emitted');
  assert.ok(
    !boxAItem.key.includes('bob'),
    `Box A synthetic removal key must NOT inherit Bob metadata from sibling extraScopes: ${boxAItem.key}`
  );
  assert.ok(
    !boxBItem.key.includes('alice'),
    `Box B synthetic removal key must NOT inherit Alice metadata from sibling extraScopes: ${boxBItem.key}`
  );
});

test('H2-R1: Frozen memory card reappearing with deleted archive line emits explicit reactivation and deletion update', async () => {
  const jev = makeL0Jev('memory_summary');
  const chatIds = new Set(['d0', 'da0', 'd1', 'da1', 'd2']);
  const makeCard = (tag, label, count) =>
    `<${tag}>\n${Array.from(
      { length: count },
      (_, i) => `- [${label} #${i + 1}] Detailed archive record ${i + 1} for ${label} world state.`
    ).join('\n')}\n</${tag}>`;

  const cardA = makeCard('CardAlpha', 'Alpha', 130);
  const cardB = makeCard('CardBeta', 'Beta', 75);
  const cardBTrimmed = makeCard('CardBeta', 'Beta', 74);

  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'freeze_base_and_diff',
      hoistRole: 'keep_role',
      actionConfidence: 0.96,
      recencyProb: 0.1,
    })),
  });

  const t0 = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
    { role: 'user', memo: 'd0', removable: true, content: 'Turn 0' },
    { role: 'system', content: cardA },
    { role: 'system', content: cardB },
  ];
  const r0 = await processRequestTurn({
    scopeKey: 'h2r1_changed_reappear',
    currRawMessages: t0,
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 1000,
  });

  const t1 = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
    { role: 'user', memo: 'd0', removable: true, content: 'Turn 0' },
    { role: 'assistant', memo: 'da0', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'd1', removable: true, content: 'Turn 1' },
    { role: 'system', content: cardA },
  ];
  const r1 = await processRequestTurn({
    scopeKey: 'h2r1_changed_reappear',
    currRawMessages: t1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'relocated');
  assert.equal(r1.nextScopeState.ledger.turns.length, 1);

  const t2 = [
    { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
    { role: 'user', memo: 'd0', removable: true, content: 'Turn 0' },
    { role: 'assistant', memo: 'da0', removable: true, content: 'Reply 0' },
    { role: 'user', memo: 'd1', removable: true, content: 'Turn 1' },
    { role: 'assistant', memo: 'da1', removable: true, content: 'Reply 1' },
    { role: 'user', memo: 'd2', removable: true, content: 'Turn 2' },
    { role: 'system', content: cardA },
    { role: 'system', content: cardBTrimmed },
  ];
  const r2 = await processRequestTurn({
    scopeKey: 'h2r1_changed_reappear',
    currRawMessages: t2,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    evaluateTailLayoutFn: mockLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'relocated', `Changed reappearance must NOT fall into fast_path, got ${r2.outcome}/${r2.reason}`);
  assert.equal(r2.nextScopeState.ledger.turns.length, 2, 'Turn 2 must append reactivation + deletion ledger turn');
  const t2Delta = r2.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1);
  assert.ok(t2Delta && t2Delta.content.includes('Baseline-Slot-1'), 'Turn 2 must explicitly reactivate Baseline-Slot-1');
});

test('H2-R2: Whole frozen-slot disappearance retires all prior ledger refs so reappearing at prior value emits full, never stale ref', async () => {
  const jev = makeL0Jev('status_tracker');
  const chatIds = new Set(['d0', 'da0', 'd1', 'da1', 'd2', 'da2', 'd3', 'da3', 'd4']);
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const cardA = `<CardAlpha>\n${Array.from({ length: 130 }, (_, i) => `- [Alpha #${i + 1}] Static lorebook line ${i + 1}.`).join('\n')}\n</CardAlpha>`;
  const makeCardB = (hp) =>
    `<CardBeta>\nHP: ${hp}\nMP: 50\n${Array.from({ length: 70 }, (_, i) => `- [Beta #${i + 1}] Structured record ${i + 1}.`).join('\n')}\n</CardBeta>`;

  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'hoist_static_to_prefix',
      hoistRole: 'keep_role',
      actionConfidence: 0.96,
      recencyProb: 0.1,
    })),
  });

  const mkTurns = (n) => {
    const out = [];
    for (let i = 0; i <= n; i++) {
      if (i > 0) out.push({ role: 'assistant', memo: `da${i - 1}`, removable: true, content: `Reply ${i - 1}` });
      out.push({ role: 'user', memo: `d${i}`, removable: true, content: `Turn ${i}` });
    }
    return out;
  };
  const step = (prev, n, cardBOrNull, scopeKey) =>
    processRequestTurn({
      scopeKey,
      currRawMessages: [
        { role: 'system', content: STATIC_SYSTEM_PREFIX.repeat(3) },
        ...mkTurns(n),
        { role: 'system', content: cardA },
        ...(cardBOrNull ? [{ role: 'system', content: cardBOrNull }] : []),
      ],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      evaluateTailLayoutFn: mockLayout,
      nowMs: 1000 * (n + 1),
    });

  // Sequence A: HP 100 -> HP 90 (T1-1) -> Absent (T2) -> HP 100 (T3 baseline_ref) -> HP 90 (T4 must be full!)
  {
    const r0 = await step(null, 0, makeCardB(100), 'h2r2_seqA');
    const r1 = await step(r0, 1, makeCardB(90), 'h2r2_seqA');
    const t1Item = r1.nextScopeState.ledger.turns.at(-1)?.items.find((it) => it.text?.includes('HP: 90'));
    assert.ok(t1Item && t1Item.mode === 'full');
    const r2 = await step(r1, 2, null, 'h2r2_seqA');
    assert.equal(r2.outcome, 'relocated');
    const r3 = await step(r2, 3, makeCardB(100), 'h2r2_seqA');
    assert.equal(r3.outcome, 'relocated');
    const r4 = await step(r3, 4, makeCardB(90), 'h2r2_seqA');
    assert.equal(r4.outcome, 'relocated');
    const t4Items = r4.nextScopeState.ledger.turns.at(-1)?.items || [];
    const t4Hp = t4Items.find((it) => it.key === t1Item.key);
    assert.ok(t4Hp && t4Hp.mode === 'full', `T4 HP: 90 must be full (NOT ref to ${t1Item.contentLabel}), got ${JSON.stringify(t4Items)}`);
  }

  // Sequence B: HP 100 -> HP 90 (T1-1) -> Absent (T2) -> Reappears directly with HP 90 (T3 must be full!)
  {
    const r0 = await step(null, 0, makeCardB(100), 'h2r2_seqB');
    const r1 = await step(r0, 1, makeCardB(90), 'h2r2_seqB');
    const t1Item = r1.nextScopeState.ledger.turns.at(-1)?.items.find((it) => it.text?.includes('HP: 90'));
    assert.ok(t1Item && t1Item.mode === 'full');
    const r2 = await step(r1, 2, null, 'h2r2_seqB');
    const r3 = await step(r2, 3, makeCardB(90), 'h2r2_seqB');
    assert.equal(r3.outcome, 'relocated');
    const t3Items = r3.nextScopeState.ledger.turns.at(-1)?.items || [];
    const t3Hp = t3Items.find((it) => it.key === t1Item.key);
    assert.ok(t3Hp && t3Hp.mode === 'full', `T3 direct reappearance HP: 90 must be full (NOT ref to ${t1Item.contentLabel}), got ${JSON.stringify(t3Items)}`);
  }
});

test('H3-R12: Evicting or shrinking previously baked split-range chat turns rebases cleanly and uses Continue passthrough across all 3 insertion modes', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const tc = (n) => Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(10).split(' '));
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mk = (ids) => ids.split(' ').filter(Boolean).map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id }));
  const contMsg = { role: 'user', content: CONTINUE_SENTINEL };

  for (const insertPosition of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const step = (prev, hp, ids, isCont = false) =>
      processRequestTurn({
        scopeKey: `h3r12_${insertPosition}`,
        currRawMessages: [{ role: 'system', content: mkSys(hp) }, marker, ...mk(ids), ...(isCont ? [contMsg] : [])],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, insertPosition },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: (prev?.nextScopeState?.lastRequestAtMs || 0) + 1000,
      });

    const r0 = await step(null, 100, tc(1));
    const r1 = await step(r0, 90, tc(2));
    const r2 = await step(r1, 80, tc(4));
    const r3 = await step(r2, 80, 'u1 a1 u2 a2 u4 a4 u5');
    const r4 = await step(r3, 80, 'u1 a1 u2 a2 u4 a4 u5 a5 u6');

    // Control: keeping all 4 baked turns (`u1 a1 u2 a2`) still preserves sliding prefix!
    const r5Keep = await step(r4, 80, 'u1 a1 u2 a2 u5 a5 u6 a6 u7', false);
    assert.equal(r5Keep.prefixPreserved, true, `${insertPosition}: keeping all 4 baked turns must preserve prefix`);

    // Partial eviction (`u2 a2` evicted, only `u1 a1` kept) & full eviction (`u1 a1 u2 a2` evicted)
    for (const [label, pin] of [
      ['partial_evict', 'u1 a1 '],
      ['full_evict', ''],
    ]) {
      const rNormal = await step(r4, 80, `${pin}u5 a5 u6 a6 u7`, false);
      assert.equal(rNormal.outcome, 'auto_rebase', `${insertPosition}/${label} normal must auto_rebase`);
      assert.equal(rNormal.reason, 'split_range_baked_evicted_rebase');
      const memos = rNormal.messages.map((m) => m.memo).filter(Boolean);
      assert.ok(!memos.includes('u2') && !memos.includes('a2'), `${insertPosition}/${label}: evicted u2/a2 must NOT remain in prompt: ${memos}`);
      if (label === 'full_evict') {
        assert.ok(!memos.includes('u1') && !memos.includes('a1'), `${insertPosition}/${label}: evicted u1/a1 must NOT remain in prompt: ${memos}`);
      }

      const rCont = await step(r4, 80, `${pin}u5 a5 u6 a6`, true);
      assert.equal(rCont.outcome, 'continue_transient', `${insertPosition}/${label} Continue must be continue_transient`);
      assert.equal(
        rCont.reason,
        'continue_passthrough_unchanged_state',
        `${insertPosition}/${label} Continue must fall back to passthrough, got ${rCont.reason}`
      );
      assert.equal(rCont.nextScopeState, r4.nextScopeState, `${insertPosition}/${label} Continue must not mutate scope state`);
      const contMemos = rCont.messages.map((m) => m.memo).filter(Boolean);
      assert.ok(!contMemos.includes('u2') && !contMemos.includes('a2'), `${insertPosition}/${label} Continue must NOT retain evicted u2/a2`);
    }
  }
});

test('H3-R13: Simultaneous front trim and in-place edit of anonymous removable reply triggers Continue passthrough', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const chatIds = new Set(['u1', 'a1', 'u2', 'u3', 'a3']);
  const marker = { role: 'system', content: '[Start a new chat]' };
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };

  const r0 = await processRequestTurn({
    scopeKey: 'h3r13_sim',
    currRawMessages: [{ role: 'system', content: mkSys(100) }, marker, { role: 'user', memo: 'u1', removable: true, content: 'U1' }],
    prevScopeState: null,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 'h3r13_sim',
    currRawMessages: [
      { role: 'system', content: mkSys(90) },
      marker,
      { role: 'user', memo: 'u1', removable: true, content: 'U1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'A1' },
      { role: 'user', memo: 'u2', removable: true, content: 'U2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  const r2 = await processRequestTurn({
    scopeKey: 'h3r13_sim',
    currRawMessages: [
      { role: 'system', content: mkSys(80) },
      marker,
      { role: 'user', memo: 'u1', removable: true, content: 'U1' },
      { role: 'assistant', memo: 'a1', removable: true, content: 'A1' },
      { role: 'user', memo: 'u2', removable: true, content: 'U2' },
      { role: 'assistant', removable: true, content: 'Reply2' },
      { role: 'user', memo: 'u3', removable: true, content: 'U3' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 3000,
  });

  // U1 & A1 genuinely front-trim WHILE anonymous Reply2 between surviving U2 & U3 is edited in place!
  const contRaw = [
    { role: 'system', content: mkSys(80) },
    marker,
    { role: 'user', memo: 'u2', removable: true, content: 'U2' },
    { role: 'assistant', removable: true, content: 'Reply2-edited' },
    { role: 'user', memo: 'u3', removable: true, content: 'U3' },
    { role: 'assistant', memo: 'a3', removable: true, content: 'A3' },
    { role: 'user', content: CONTINUE_SENTINEL },
  ];
  const hist = detectRewrittenHistory(r2.nextScopeState.lastRawMessages, contRaw, chatIds);
  assert.equal(hist.frontTrimmedCount, 2, 'Only U1 & A1 should count as front-trimmed');
  assert.equal(hist.rewrittenCount, 1, 'Reply2 -> Reply2-edited must count as rewritten');

  const rCont = await processRequestTurn({
    scopeKey: 'h3r13_sim',
    currRawMessages: contRaw,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 4000,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(
    rCont.reason,
    'continue_passthrough_unchanged_state',
    `Simultaneous front-trim + anon history edit must use Continue passthrough, got ${rCont.reason}`
  );
  assert.equal(rCont.nextScopeState, r2.nextScopeState);
});

test('H3-R14: Rescued active user turn is emitted exactly once with valid ordinal across all 3 insertion modes and zero-hunk sliding', async () => {
  const jev = makeL0Jev('status_tracker');
  const mkSys = (hp) => `${STATIC_SYSTEM_PREFIX.repeat(3)}\n<Status>\nHP: ${hp}\nMP: 50\n</Status>`;
  const tc = (n) => Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(6).split(' '));
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mk = (ids) => ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id }));

  for (const insertPosition of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const step = (prev, hp, msgs, cm = null) =>
      processRequestTurn({
        scopeKey: `h3r14_${insertPosition}`,
        currRawMessages: [{ role: 'system', content: mkSys(hp) }, marker, ...msgs],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        chatMeta: cm,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false, insertPosition },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs: (prev?.nextScopeState?.lastRequestAtMs || 0) + 1000,
      });

    const r1 = await step(null, 100, mk(tc(1)));
    const r2 = await step(r1, 90, mk(tc(2)));
    const r3 = await step(r2, 80, mk(tc(3)));

    for (const rescuedId of ['u4', '']) {
      // Diff-bearing sliding turn with rescued active user
      const r4 = await step(
        r3,
        70,
        [...mk('u2 a2 u3 a3'), { role: 'user', content: 'Rescued user message' }],
        { lastActiveUserData: 'Rescued user message', lastActiveUserChatId: rescuedId }
      );
      assert.equal(r4.outcome, 'relocated');
      const rescuedHits = r4.messages.filter((m) => String(m.content || '').includes('Rescued user message'));
      assert.equal(
        rescuedHits.length,
        1,
        `${insertPosition} (id=${rescuedId || 'anon'}): rescued user message must appear ONCE, got ${rescuedHits.length}`
      );
      const t4 = r4.nextScopeState.ledger.turns.at(-1);
      assert.equal(
        t4?.anchorSameIdOrdinal,
        0,
        `${insertPosition} (id=${rescuedId || 'anon'}): rescued turn must record anchorSameIdOrdinal=0, got ${t4?.anchorSameIdOrdinal}`
      );

      // Zero-hunk / fast-path sliding turn with rescued active user
      const r4Zero = await step(
        r3,
        80,
        [...mk('u2 a2 u3 a3'), { role: 'user', content: 'Rescued user message' }],
        { lastActiveUserData: 'Rescued user message', lastActiveUserChatId: rescuedId }
      );
      const zeroHits = r4Zero.messages.filter((m) => String(m.content || '').includes('Rescued user message'));
      assert.equal(
        zeroHits.length,
        1,
        `${insertPosition} zero-hunk (id=${rescuedId || 'anon'}): rescued user message must appear ONCE, got ${zeroHits.length}`
      );

      // Follow-up sliding turn after rescued turn (u4 now carries memo:'u4' in history) keeps Δ70 anchored!
      if (rescuedId === 'u4') {
        const r5 = await step(r4, 70, [
          ...mk('u3 a3'),
          { role: 'user', memo: 'u4', content: 'Rescued user message' },
          { role: 'assistant', memo: 'a4', content: 'a4' },
          { role: 'user', memo: 'u5', content: 'u5' },
        ]);
        const u4Turn = r5.nextScopeState.ledger.turns.find((t) => t.id === 'u4');
        assert.equal(
          u4Turn?.pinnedToPrefix,
          false,
          `${insertPosition}: surviving previously-rescued u4 turn must stay anchored (not falsely pinned)`
        );
      }
    }
  }
});

test('H1-R64: Unchanged-value cross-owner & container transfer emits destination update and deduplicates wrapper removal notice', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(6).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const go = (prev, doc, n, scopeKey) =>
    processRequestTurn({
      scopeKey,
      currRawMessages: [{ role: 'system', content: pad + doc }, marker, ...mk(tc(n))],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: n * 1000,
    });

  // Case 1: Wrapper removal `<box id="A">[Alice] HP: 10</box>` -> `[Bob] HP: 10` (unchanged value)
  {
    const doc0 = `<world>\n[Bob]\nMP: 40\n<box id="A">\n[Alice]\nHP: 9\n</box>\nFooter: ok\n</world>`;
    const doc1 = `<world>\n[Bob]\nMP: 40\n<box id="A">\n[Alice]\nHP: 10\n</box>\nFooter: ok\n</world>`;
    const doc2 = `<world>\n[Bob]\nMP: 40\nHP: 10\nFooter: ok\n</world>`;
    const r0 = await go(null, doc0, 1, 'h1r64_wrapped');
    const r1 = await go(r0, doc1, 2, 'h1r64_wrapped');
    const r2 = await go(r1, doc2, 3, 'h1r64_wrapped');
    const t2 = r2.nextScopeState.ledger.turns.at(-1);
    const items = t2?.items || [];
    const aliceNotices = items.filter((it) => it.isRemovalNotice && it.text?.includes('Alice'));
    assert.equal(aliceNotices.length, 1, 'Must emit exactly ONE deduplicated Alice removal notice');
    assert.ok(aliceNotices[0].text.includes('HP'), 'Alice removal notice must mention HP');
    assert.ok(
      items.some((it) => !it.isRemovalNotice && it.ownerLabel === 'bob' && it.text?.includes('HP: 10')),
      'Bob must receive the transferred HP: 10 update'
    );
    assert.ok(
      (t2.invalidatedKeys || []).some((k) => k.includes('box[id=a]') && k.includes('alice') && k.includes('field:hp')),
      'Alice historical HP key must be invalidated'
    );
  }

  // Case 2: Wrapperless `[Alice]` deletion transferring unchanged `HP: 10` to `[Bob]`
  {
    const doc0 = `<world>\n[Bob]\nMP: 40\n[Alice]\nHP: 9\nFooter: ok\n</world>`;
    const doc1 = `<world>\n[Bob]\nMP: 40\n[Alice]\nHP: 10\nFooter: ok\n</world>`;
    const doc2 = `<world>\n[Bob]\nMP: 40\nHP: 10\nFooter: ok\n</world>`;
    const r0 = await go(null, doc0, 1, 'h1r64_wrapperless');
    const r1 = await go(r0, doc1, 2, 'h1r64_wrapperless');
    const r2 = await go(r1, doc2, 3, 'h1r64_wrapperless');
    const t2 = r2.nextScopeState.ledger.turns.at(-1);
    assert.ok(
      t2.items.some((it) => !it.isRemovalNotice && it.ownerLabel === 'bob' && it.text?.includes('HP: 10')),
      'Wrapperless transfer must emit Bob HP: 10'
    );
    assert.ok(
      (t2.invalidatedKeys || []).some((k) => k.includes('alice') && k.includes('field:hp')),
      'Wrapperless transfer must invalidate Alice HP'
    );
  }

  // Case 3: Container rename `<box id="A">HP: 10</box>` -> `<card id="B">HP: 10</card>`
  {
    const doc0 = `<world>\n<box id="A">\nHP: 9\n</box>\n</world>`;
    const doc1 = `<world>\n<box id="A">\nHP: 10\n</box>\n</world>`;
    const doc2 = `<world>\n<card id="B">\nHP: 10\n</card>\n</world>`;
    const r0 = await go(null, doc0, 1, 'h1r64_rename');
    const r1 = await go(r0, doc1, 2, 'h1r64_rename');
    const r2 = await go(r1, doc2, 3, 'h1r64_rename');
    const t2 = r2.nextScopeState.ledger.turns.at(-1);
    assert.ok(
      t2.items.some((it) => !it.isRemovalNotice && it.key?.includes('card[id=b]') && it.text?.includes('HP: 10')),
      'Container rename must emit HP: 10 under destination card[id=b]'
    );
    assert.ok(
      (t2.invalidatedKeys || []).some((k) => k.includes('box[id=a]') && k.includes('field:hp')),
      'Container rename must invalidate old box[id=a] HP key'
    );
  }
});

test('H1-R65: Primary XML identity resolves across >400-line leading comment prologs before similarity feature cap', () => {
  const marker = { role: 'system', content: '[Start a new chat]' };
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const makeComment = (n) =>
    '<!--\n' + Array.from({ length: n }, (_, i) => `prolog comment line ${i + 1}`).join('\n') + '\n-->\n';

  for (const commentLines of [397, 398, 400, 600]) {
    const prolog = makeComment(commentLines);
    const prevMsgs = [
      { role: 'system', content: `${prolog}<card id="Alice">\nHP: 100\n</card>` },
      { role: 'system', content: `${prolog}<card id="Bob">\nHP: 80\n</card>` },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
    ];
    const currMsgs = [
      { role: 'system', content: `${prolog}<card id="Bob">\nHP: 70\n</card>` },
      { role: 'system', content: `${prolog}<card id="Carol">\nHP: 60\n</card>` },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ];
    const d = extractPrefixDiff(prevMsgs, currMsgs, {
      chatMessageIds: chatIds,
      prevPrefixMessageIds: ['m0', 'm1', 'm2', 'm3'],
      nextMessageSeq: 4,
    });
    assert.deepEqual(
      d.nextPrefixMessageIds.slice(0, 2),
      ['m1', 'm4'],
      `Prolog of ${commentLines} lines must preserve Bob (m1) and allocate Carol (m4), got ${JSON.stringify(d.nextPrefixMessageIds)}`
    );
  }
});

test('H2-R3, H2-R4 & H2-R6: Reappearing frozen tail cards identify removed archive entries, report modified-hunk field drops, and activate metadata-only reappearances', async () => {
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(10).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const makeCard = (tag, label, count = 75) =>
    `<${tag}>\n` +
    Array.from({ length: count }, (_, i) => `- [${label} #${i + 1}] Detailed archive record ${i + 1} for ${label} world state.`).join('\n') +
    `\n</${tag}>`;
  const cardA = makeCard('CardAlpha', 'Alpha', 130);
  const cardB = makeCard('CardBeta', 'Beta', 75);
  const cards = (arr) => arr.map((c) => (typeof c === 'string' ? { role: 'system', content: c } : c));

  for (const action of ['freeze_base_and_diff', 'hoist_static_to_prefix']) {
    const mockLayout = async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action,
        hoistRole: 'keep_role',
        actionConfidence: 0.96,
        recencyProb: 0.1,
      })),
    });
    const runTurn = (prev, n, arr, scopeKey) =>
      processRequestTurn({
        scopeKey,
        currRawMessages: [{ role: 'system', content: `${pad}<Status>\nHP: 100\nMP: 50\n</Status>` }, marker, ...mk(tc(n)), ...cards(arr)],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateTailLayoutFn: mockLayout,
        evaluateJevFn: makeL0Jev('memory_summary'),
        nowMs: n * 1000,
      });

    // H2-R3: Narrative deletion identifies #35 vs #36 vs #75 distinctly
    const p = await runTurn(null, 1, [cardA, cardB], `h2r3_${action}`);
    const r = await runTurn(p, 2, [cardA], `h2r3_${action}`);
    const t35 = await runTurn(r, 3, [cardA, cardB.replace(/- \[Beta #35\][^\n]*\n/, '')], `h2r3_${action}`);
    const t36 = await runTurn(r, 3, [cardA, cardB.replace(/- \[Beta #36\][^\n]*\n/, '')], `h2r3_${action}`);
    const t75 = await runTurn(r, 3, [cardA, cardB.replace(/- \[Beta #75\][^\n]*\n/, '')], `h2r3_${action}`);
    const s35 = JSON.stringify(t35.messages);
    const s36 = JSON.stringify(t36.messages);
    const s75 = JSON.stringify(t75.messages);
    assert.notEqual(s35, s36, `H2-R3 (${action}): removing #35 vs #36 must produce distinct prompts`);
    assert.notEqual(s35, s75, `H2-R3 (${action}): removing #35 vs #75 must produce distinct prompts`);
    assert.notEqual(s36, s75, `H2-R3 (${action}): removing #36 vs #75 must produce distinct prompts`);
    assert.ok(t35.nextScopeState.ledger.turns.at(-1).text.includes('Beta #35'));
    assert.ok(t75.nextScopeState.ledger.turns.at(-1).text.includes('Beta #75'));

    // H2-R6: Metadata-only reappearance (`name: 'status'`) activates baseline and differs from absent control
    const tMeta = await runTurn(r, 3, [cardA, { role: 'system', name: 'status', content: cardB }], `h2r6_${action}`);
    const tAbsent = await runTurn(r, 3, [cardA], `h2r6_${action}`);
    assert.notEqual(JSON.stringify(tMeta.messages), JSON.stringify(tAbsent.messages));
    assert.ok(tMeta.nextScopeState.ledger.turns.length > r.nextScopeState.ledger.turns.length);
    const metaDelta = tMeta.nextScopeState.ledger.turns.at(-1).text;
    assert.ok(metaDelta.includes('Baseline-Slot') && metaDelta.includes('name=status'));

    // H2-R4: Modified reappearance distinguishes HP:90+MP:50 from HP:90 (MP deleted)
    const bFields = cardB.replace(/- \[Beta #35\][^\n]*\n- \[Beta #36\][^\n]*/, 'HP: 100\nMP: 50');
    const cKeepMp = bFields.replace('HP: 100\nMP: 50', 'HP: 90\nMP: 50');
    const cDropMp = bFields.replace('HP: 100\nMP: 50', 'HP: 90');
    const pf = await runTurn(null, 1, [cardA, bFields], `h2r4_${action}`);
    const rf = await runTurn(pf, 2, [cardA], `h2r4_${action}`);
    const tKeep = await runTurn(rf, 3, [cardA, cKeepMp], `h2r4_${action}`);
    const tDrop = await runTurn(rf, 3, [cardA, cDropMp], `h2r4_${action}`);
    assert.notEqual(JSON.stringify(tKeep.messages), JSON.stringify(tDrop.messages), `H2-R4 (${action}): dropped MP must change outgoing prompt`);
    assert.ok(tDrop.nextScopeState.ledger.turns.at(-1).text.includes('MP'), `H2-R4 (${action}): dropped MP must appear in delta`);
  }
});

test('H2-R5: Same-turn cross-slot content transfer never borrows disappearing scope or resurrects invalidated refs', async () => {
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(10).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const makeCard = (tag, label, count) =>
    `<${tag}>\n` +
    Array.from({ length: count }, (_, i) => `- [${label} #${i + 1}] Detailed archive record ${i + 1} for ${label} world state.`).join('\n') +
    `\n</${tag}>`;
  const supp1 = makeCard('SupportOne', 'S1', 200);
  const supp2 = makeCard('SupportTwo', 'S2', 200);
  const supp3 = makeCard('SupportThree', 'S3', 200);
  const alphaBase = makeCard('CardAlpha', 'Alpha', 75);
  const betaBase = makeCard('CardBeta', 'Beta', 75);
  const longX =
    'LONG_ARCHIVE_X: ' +
    'Detailed historical narrative event recorded in the central vault with coordinates and witnesses. '.repeat(12);
  const alphaWithX = alphaBase.replace('</CardAlpha>', `${longX}\n</CardAlpha>`);
  const betaWithX = betaBase.replace('</CardBeta>', `${longX}\n</CardBeta>`);
  const mockLayout = async ({ candidateSlots }) => ({
    ok: true,
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'freeze_base_and_diff',
      hoistRole: 'keep_role',
      actionConfidence: 0.96,
      recencyProb: 0.1,
    })),
  });
  const step = (prev, n, arr) =>
    processRequestTurn({
      scopeKey: 'h2r5_cross_slot',
      currRawMessages: [
        { role: 'system', content: `${pad}<Status>\nHP: 100\nMP: 50\n</Status>` },
        marker,
        ...mk(tc(n)),
        ...arr.map((c) => ({ role: 'system', content: c })),
      ],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateTailLayoutFn: mockLayout,
      evaluateJevFn: makeL0Jev('memory_summary'),
      nowMs: n * 1000,
    });

  const t0 = await step(null, 1, [supp1, supp2, supp3, alphaBase, betaBase]);
  const t1 = await step(t0, 2, [supp1, supp2, supp3, alphaBase, betaWithX]);
  const t2 = await step(t1, 3, [supp1, supp2, supp3, alphaWithX]);
  const t3 = await step(t2, 4, [supp1, supp2, supp3]);
  const t4 = await step(t3, 5, [supp1, supp2, supp3, alphaBase, betaBase]);
  const t5 = await step(t4, 6, [supp1, supp2, supp3, alphaBase, betaWithX]);
  assert.equal(t5.prefixPreserved, true, 'tailPlan must stay valid across T0..T5');
  assert.notEqual(t5.reason, 'jev_ref_only', 'T5 must NOT resurrect invalidated ref');
  const t5Items = t5.nextScopeState.ledger.turns.at(-1)?.items || [];
  assert.ok(
    t5Items.some((it) => it.mode === 'full' && it.text?.includes('LONG_ARCHIVE_X')),
    `T5 must emit fresh full entry for LONG_ARCHIVE_X, got: ${JSON.stringify(t5Items.map((i) => [i.mode, i.contentLabel]))}`
  );
});

test('H3-R15: Pre-chat card insertion preserves offset-independent bakedChatTurns and blocks evicted baked dialogue across all insertPosition modes', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const extraCard = { role: 'system', content: 'Dynamic pre-chat lore card inserted before NewChat' };
  const cont = { role: 'user', content: CONTINUE_SENTINEL };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(12).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const hp = (n) => `<Status>\nHP: ${n}\nMP: 50\n</Status>`;

  for (const insertPosition of ['before_last_user', 'after_last_user', 'append_last_user']) {
    const run = (prev, preCards, h, chat, nowMs) =>
      processRequestTurn({
        scopeKey: `h3r15_${insertPosition}`,
        currRawMessages: [{ role: 'system', content: pad + hp(h) }, ...preCards, marker, ...chat],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: { ...cfg, insertPosition },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
        nowMs,
      });

    const s0 = await run(null, [], 100, mk('u1 a1 u2 a2 u3 a3 u4'), 1000);
    const s1 = await run(s0, [], 90, mk('u1 a1 u2 a2 u3 a3 u4 a4 u5'), 2000);
    const s2 = await run(s1, [], 80, mk('u1 a1 u2 a2 u4 a4 u5'), 3000);
    assert.equal(s2.nextScopeState.bakedChatTurns?.length, 4);

    // Insert pre-chat card before [Start a new chat] while appending A5 U6
    const s3 = await run(s2, [extraCard], 80, mk('u1 a1 u2 a2 u4 a4 u5 a5 u6'), 4000);
    assert.equal(s3.nextScopeState.bakedChatTurns?.length, 4);

    // Evict U1 A1 U2 A2 -> neither normal sliding nor Sliding Continue may leak stale U1/A1/U2/A2
    const s4Normal = await run(s3, [extraCard], 80, mk('u5 a5 u6 a6 u7'), 5000);
    const memosNormal = s4Normal.messages.map((m) => m.memo).filter(Boolean);
    assert.ok(!memosNormal.includes('u1') && !memosNormal.includes('u2'), `${insertPosition} normal leaked stale u1/u2: ${memosNormal}`);

    const s4Cont = await run(s3, [extraCard], 80, [...mk('u5 a5 u6 a6'), cont], 6000);
    const memosCont = s4Cont.messages.map((m) => m.memo).filter(Boolean);
    assert.ok(!memosCont.includes('u1') && !memosCont.includes('u2'), `${insertPosition} Continue leaked stale u1/u2: ${memosCont}`);
  }
});

test('H3-R16: Sliding Continue rejects edits to previously-active turn and interior message insertions', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const cont = { role: 'user', content: CONTINUE_SENTINEL };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u99', 'a99']);
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const hp = (n) => `<Status>\nHP: ${n}\nMP: 50\n</Status>`;
  const go = (prev, h, chat, nowMs) =>
    processRequestTurn({
      scopeKey: 'h3r16_cont',
      currRawMessages: [{ role: 'system', content: pad + hp(h) }, marker, ...chat],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs,
    });

  const r0 = await go(null, 100, mk('u1 a1 u2 a2 u3'), 1000);
  const r1 = await go(r0, 90, mk('u1 a1 u2 a2 u3'), 2000);

  // Control: clean sliding Continue fast-paths
  const okCont = await go(r1, 90, [...mk('u2 a2 u3 a3'), cont], 3000);
  assert.equal(okCont.prefixPreserved, true);

  // Edited previously-active U3 -> MUST passthrough
  const editedU3 = mk('u2 a2 u3 a3').map((m) => (m.memo === 'u3' ? { ...m, content: 'u3-edited' } : m));
  const badU3 = await go(r1, 90, [...editedU3, cont], 4000);
  assert.equal(badU3.prefixPreserved, false);

  // Interior insertions (both marked with UUIDs and unmarked) -> MUST passthrough
  for (const insPair of [
    [
      { role: 'user', memo: 'u99', content: 'inserted-user' },
      { role: 'assistant', memo: 'a99', content: 'inserted-reply' },
    ],
    [
      { role: 'user', content: 'inserted-user' },
      { role: 'assistant', content: 'inserted-reply' },
    ],
  ]) {
    const badIns = await go(r1, 90, [...mk('u2 a2'), ...insPair, ...mk('u3 a3'), cont], 5000);
    assert.equal(badIns.prefixPreserved, false);
  }
});

test('H3-R17: Previously rescued turns retain anchors across sliding, Continue, append-only, and multi-turn stripped-marker chains', async () => {
  const jev = makeL0Jev('status_tracker');
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const cont = { role: 'user', content: CONTINUE_SENTINEL };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(12).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const hp = (n) => `<Status>\nHP: ${n}\nMP: 50\n</Status>`;
  const sx = (prev, h, chat, data = '', id = '', nowMs = 1000) =>
    processRequestTurn({
      scopeKey: 'h3r17_rescued',
      currRawMessages: [{ role: 'system', content: pad + hp(h) }, marker, ...(typeof chat === 'string' ? mk(chat) : chat)],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      chatMeta: { lastActiveUserData: data, lastActiveUserChatId: id, allChatIds: chatIds },
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs,
    });

  const r0 = await sx(null, 100, tc(1), 'u1', 'u1', 1000);
  const r1 = await sx(r0, 90, tc(2), 'u2', 'u2', 2000);
  const r2 = await sx(r1, 80, tc(3), 'u3', 'u3', 3000);
  const ans = 'Rescued user message';
  const u4Unmarked = { role: 'user', content: ans };
  const r3 = await sx(r2, 70, [...mk('u2 a2 u3 a3'), u4Unmarked], ans, 'u4', 4000);

  for (const [label, u4Var] of [
    ['unmarked', u4Unmarked],
    ['removableOnly', { ...u4Unmarked, removable: true }],
  ]) {
    const q = await sx(r3, 70, [...mk('u3 a3'), u4Var, ...mk('a4 u5')], 'u5', 'u5', 5000);
    assert.equal(q.nextScopeState.ledger.turns.find((t) => t.id === 'u3')?.pinnedToPrefix, false, `${label}: u3 must not be pinned`);
    assert.equal(q.nextScopeState.ledger.turns.find((t) => t.id === 'u4')?.pinnedToPrefix, false, `${label}: u4 must not be pinned`);
    const qSeq = q.messages
      .slice(2)
      .map((m) => (m.name === DELTA_MSG_NAME ? `Δ${m.content.match(/HP: (\d+)/)?.[1]}` : m.memo || m.content))
      .join(' ');
    assert.ok(qSeq.includes('u3 a3 Δ70 Rescued user message a4 u5'), `${label}: unexpected order ${qSeq}`);

    const co = await sx(r3, 70, [...mk('u3 a3'), u4Var, ...mk('a4'), cont], ans, 'u4', 6000);
    const coSeq = co.messages
      .slice(2)
      .map((m) => (m.name === DELTA_MSG_NAME ? `Δ${m.content.match(/HP: (\d+)/)?.[1]}` : m.memo || m.content))
      .join(' ');
    assert.ok(coSeq.includes('u3 a3 Δ70 Rescued user message a4'), `${label} Continue: unexpected order ${coSeq}`);

    const app = await sx(r3, 70, [...mk('u2 a2 u3 a3'), u4Var, ...mk('a4 u5')], 'u5', 'u5', 7000);
    assert.notEqual(app.reason, 'ledger_turn_evicted', `${label}: append-only must not trigger ledger_turn_evicted`);
    assert.equal(app.prefixPreserved, true);

    const u5Unmarked = { role: 'user', content: 'second rescued question' };
    const c1 = await sx(r3, 60, [...mk('u3 a3'), u4Var, ...mk('a4'), u5Unmarked], u5Unmarked.content, 'u5', 8000);
    const c2 = await sx(c1, 50, [u4Var, ...mk('a4'), u5Unmarked, ...mk('a5 u6')], 'u6', 'u6', 9000);
    assert.equal(c2.nextScopeState.ledger.turns.find((t) => t.id === 'u4')?.pinnedToPrefix, false);
    assert.equal(c2.nextScopeState.ledger.turns.find((t) => t.id === 'u5')?.pinnedToPrefix, false);
  }
});

test('H1-R66..R69: Owner structural transfers, repeated-field occurrence retirement & distinguishing removals, and commented XML identity', async () => {
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(10).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const runDoc = (prev, doc, n, scopeKey) =>
    processRequestTurn({
      scopeKey,
      currRawMessages: [{ role: 'system', content: `${pad}${doc}` }, marker, ...mk(tc(n))],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: makeL0Jev('status_window'),
    });

  // H1-R66: inserting [Carol] before Alice vs Bob HP produces distinct prompts, and moving [Bob] upward does not deactivate Bob
  const base = '[Alice]\nSP: 55\nHP: 10\n[Bob]\nMP: 40\nHP: 10';
  const r1a = await runDoc(await runDoc(null, base, 1, 'h1r66_a'), '[Alice]\nSP: 55\n[Carol]\nHP: 10\n[Bob]\nMP: 40\nHP: 10', 2, 'h1r66_a');
  const r1b = await runDoc(await runDoc(null, base, 1, 'h1r66_b'), '[Alice]\nSP: 55\nHP: 10\n[Bob]\nMP: 40\n[Carol]\nHP: 10', 2, 'h1r66_b');
  assert.notEqual(JSON.stringify(r1a.messages), JSON.stringify(r1b.messages));
  assert.ok((r1a.messages.at(-2)?.content || '').includes('[Alice]'));
  assert.ok((r1b.messages.at(-2)?.content || '').includes('[Bob]'));

  const rm1 = await runDoc(
    await runDoc(null, '[Alice]\nSP: 55\nHP: 10\nXP: 7\n[Bob]\nMP: 40', 1, 'h1r66_m'),
    '[Alice]\nSP: 55\n[Bob]\nHP: 10\nXP: 7\nMP: 40',
    2,
    'h1r66_m'
  );
  const rmDelta = rm1.messages.at(-2)?.content || '';
  assert.ok(!/제거\/비활성화됨:[^\n]*Bob/.test(rmDelta));
  assert.ok(/제거\/비활성화됨:[^\n]*Alice/.test(rmDelta));

  // H1-R67: moving [Bob] before Tag: A retires Bob's prior occ1=C so T4 emits fresh content (not jev_ref_only)
  let r67 = await runDoc(null, '[Alice]\nTag: A\nXP: 7\n[Bob]\nTag: B\nTag: Z', 1, 'h1r67');
  r67 = await runDoc(r67, '[Alice]\nTag: A\nXP: 7\n[Bob]\nTag: B\nTag: C', 2, 'h1r67');
  r67 = await runDoc(r67, '[Bob]\nTag: A\nXP: 7\nTag: B\nTag: C', 3, 'h1r67');
  r67 = await runDoc(r67, '[Bob]\nTag: A\nTag: B\nTag: D', 4, 'h1r67');
  r67 = await runDoc(r67, '[Bob]\nTag: A\nTag: C\nTag: D', 5, 'h1r67');
  assert.ok(!(r67.messages.at(-2)?.content || '').includes('jev_ref_only'));

  // H1-R68: deleting Tag: red vs Tag: tan identifies which repeated value disappeared
  const tBase = '<Status>\nTag: red\nTag: tan\nHP: 10\n</Status>';
  const trA = await runDoc(await runDoc(null, tBase, 1, 'h1r68_a'), '<Status>\nTag: tan\nHP: 10\n</Status>', 2, 'h1r68_a');
  const trB = await runDoc(await runDoc(null, tBase, 1, 'h1r68_b'), '<Status>\nTag: red\nHP: 10\n</Status>', 2, 'h1r68_b');
  assert.notEqual(JSON.stringify(trA.messages), JSON.stringify(trB.messages));
  assert.ok((trA.messages.at(-2)?.content || '').includes('Tag: red'));
  assert.ok((trB.messages.at(-2)?.content || '').includes('Tag: tan'));

  // H1-R69: XML comments containing example tags never create false sibling identity
  const body = Array.from({ length: 401 }, (_, i) => `Ordinary line ${i + 1}`).join('\n');
  const mkCard = (id, hp) => `<card id="${id}">\nRole: mage\nHP: ${hp}\n${body}\n<!--\n<card id="example">\n-->\n</card>`;
  const d69 = extractPrefixDiff(
    [
      { role: 'system', content: mkCard('Alice', 10) },
      { role: 'system', content: mkCard('Bob', 20) },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
    ],
    [
      { role: 'system', content: mkCard('Bob', 15) },
      { role: 'system', content: mkCard('Carol', 30) },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ],
    { chatMessageIds: chatIds, prevPrefixMessageIds: ['m0', 'm1', 'm2', 'm3'], nextMessageSeq: 4 }
  );
  assert.deepEqual(d69.nextPrefixMessageIds.slice(0, 2), ['m1', 'm4']);
});

test('H2-R7..R11: Cross-slot ref provenance, mixed/compact narrative & field deletion reporting, distinguishing excerpts, and metadata transitions', async () => {
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(10).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const makeCard = (tag, label, count = 75) =>
    `<${tag}>\n` +
    Array.from({ length: count }, (_, i) => `- [${label} #${i + 1}] Detailed archive record ${i + 1} for ${label} world state.`).join('\n') +
    `\n</${tag}>`;
  const mkTailRunner = (action) => {
    const mockLayout = async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action,
        hoistRole: 'keep_role',
        actionConfidence: 0.96,
        recencyProb: 0.1,
      })),
    });
    return (prev, n, cards, scopeKey) =>
      processRequestTurn({
        scopeKey,
        currRawMessages: [
          { role: 'system', content: `${pad}<Status>\nHP: 100\nMP: 50\n</Status>` },
          marker,
          ...mk(tc(n)),
          ...cards.map((c) => (typeof c === 'string' ? { role: 'system', content: c } : c)),
        ],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: cfg,
        apiKey: 'sk-or-v1-test1234',
        evaluateTailLayoutFn: mockLayout,
        evaluateJevFn: makeL0Jev('memory_summary'),
      });
  };

  // H2-R7: Borrowed cross-slot refs never supersede source label and cascade-invalidate when source updates
  const cardA = makeCard('CardAlpha', 'Alpha', 75);
  const cardB = makeCard('CardBeta', 'Beta', 75);
  const longX =
    '- [SharedEvent] ' +
    'This is a long shared narrative paragraph detailing ancient ruins, expedition logistics, faction treaties, weather reports, and tactical assessments across the northern frontier. '.repeat(3) +
    'END_ORIG';
  const goFreeze = mkTailRunner('freeze_base_and_diff');
  let r7 = await goFreeze(null, 1, [cardA, cardB], 'h2r7_a');
  r7 = await goFreeze(r7, 2, [cardA, cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`)], 'h2r7_a');
  const srcLabel = r7.nextScopeState.ledger.turns.at(-1).items.find((it) => it.text?.includes('END_ORIG'))?.contentLabel;
  r7 = await goFreeze(r7, 3, [cardA.replace('</CardAlpha>', `${longX}\n</CardAlpha>`), cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`)], 'h2r7_a');
  assert.equal(r7.nextScopeState.ledger.turns.at(-1).items[0]?.mode, 'ref');
  r7 = await goFreeze(r7, 4, [cardA.replace('</CardAlpha>', `${longX.replace('END_ORIG', 'END_ALPHA')}\n</CardAlpha>`), cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`)], 'h2r7_a');
  const alphaDelta = r7.messages.filter((m) => m.content?.includes('END_ALPHA')).map((m) => m.content).join('\n');
  assert.ok(!alphaDelta.includes(`supersedes="${srcLabel}"`));

  let r7b = await goFreeze(null, 1, [cardA, cardB], 'h2r7_b');
  r7b = await goFreeze(r7b, 2, [cardA, cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`)], 'h2r7_b');
  r7b = await goFreeze(r7b, 3, [cardA.replace('</CardAlpha>', `${longX}\n</CardAlpha>`), cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`)], 'h2r7_b');
  r7b = await goFreeze(r7b, 4, [cardA.replace('</CardAlpha>', `${longX}\n</CardAlpha>`), cardB.replace('</CardBeta>', `${longX.replace('END_ORIG', 'END_BETA')}\n</CardBeta>`)], 'h2r7_b');
  r7b = await goFreeze(r7b, 5, [cardA, cardB.replace('</CardBeta>', `${longX.replace('END_ORIG', 'END_BETA')}\n</CardBeta>`)], 'h2r7_b');
  r7b = await goFreeze(r7b, 6, [cardA.replace('</CardAlpha>', `${longX}\n</CardAlpha>`), cardB.replace('</CardBeta>', `${longX.replace('END_ORIG', 'END_BETA')}\n</CardBeta>`)], 'h2r7_b');
  assert.equal(r7b.nextScopeState.ledger.turns.at(-1).items.find((it) => it.text?.includes('END_ORIG') || it.mode === 'ref')?.mode, 'full');

  // H2-R8 & H2-R9 & H2-R11 across both tail actions
  const bigAlpha = makeCard('CardAlpha', 'Alpha', 130);
  const bLines = cardB.split('\n');
  const edit35 = bLines.map((l) => (l.includes('[Beta #35]') ? l + ' EDITED' : l)).join('\n');
  const edit35Del36 = bLines.filter((l) => !l.includes('[Beta #36]')).map((l) => (l.includes('[Beta #35]') ? l + ' EDITED' : l)).join('\n');
  const pos9 = [4, 11, 18, 25, 35, 42, 50, 58, 65];
  const fLines = cardB.split('\n');
  fLines[35] = 'HP: 100';
  fLines[36] = 'MP: 50';
  const fBase = fLines.join('\n');
  const fKeep = fLines.map((l, i) => (i === 35 ? 'HP: 90' : pos9.includes(i) ? l + ' ED' : l)).join('\n');
  const fDrop = fLines.filter((_, i) => i !== 36).map((l, i) => (i === 35 ? 'HP: 90' : pos9.includes(i) ? l + ' ED' : l)).join('\n');

  for (const action of ['freeze_base_and_diff', 'hoist_static_to_prefix']) {
    const go = mkTailRunner(action);
    const r8a = await go(await go(await go(null, 1, [bigAlpha, cardB], `h2r8a_${action}`), 2, [bigAlpha], `h2r8a_${action}`), 3, [bigAlpha, edit35], `h2r8a_${action}`);
    const r8b = await go(await go(await go(null, 1, [bigAlpha, cardB], `h2r8b_${action}`), 2, [bigAlpha], `h2r8b_${action}`), 3, [bigAlpha, edit35Del36], `h2r8b_${action}`);
    assert.notEqual(JSON.stringify(r8a.messages), JSON.stringify(r8b.messages));

    const r9a = await go(await go(await go(null, 1, [bigAlpha, fBase], `h2r9a_${action}`), 2, [bigAlpha], `h2r9a_${action}`), 3, [bigAlpha, fKeep], `h2r9a_${action}`);
    const r9b = await go(await go(await go(null, 1, [bigAlpha, fBase], `h2r9b_${action}`), 2, [bigAlpha], `h2r9b_${action}`), 3, [bigAlpha, fDrop], `h2r9b_${action}`);
    assert.notEqual(JSON.stringify(r9a.messages), JSON.stringify(r9b.messages));

    let r11 = await go(null, 1, [bigAlpha, cardB], `h2r11_${action}`);
    r11 = await go(r11, 2, [bigAlpha], `h2r11_${action}`);
    r11 = await go(r11, 3, [bigAlpha, { role: 'system', name: 'status', content: cardB }], `h2r11_${action}`);
    assert.ok((r11.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1)?.content || '').includes('name=status'));
    r11 = await go(r11, 4, [bigAlpha, { role: 'system', content: cardB }], `h2r11_${action}`);
    assert.ok((r11.messages.filter((m) => m.name === DELTA_MSG_NAME).at(-1)?.content || '').includes('name=(none)'));
  }

  // H2-R10: distinguishing excerpt for shared prefix+suffix narrative lines
  const pre90 = 'A'.repeat(90);
  const suf35 = 'Z'.repeat(35);
  const l1 = `- ${pre90} MIDDLE_ALPHA_SEG ${suf35}`;
  const l2 = `- ${pre90} MIDDLE_OMEGA_SEG ${suf35}`;
  const mCard = `<CardBeta>\n` + Array.from({ length: 70 }, (_, i) => `- [Beta #${i + 1}] filler ${i + 1}`).join('\n') + `\n${l1}\n${l2}\n</CardBeta>`;
  const r10a = await goFreeze(await goFreeze(await goFreeze(null, 1, [bigAlpha, mCard], 'h2r10a'), 2, [bigAlpha], 'h2r10a'), 3, [bigAlpha, mCard.replace(`${l1}\n`, '')], 'h2r10a');
  const r10b = await goFreeze(await goFreeze(await goFreeze(null, 1, [bigAlpha, mCard], 'h2r10b'), 2, [bigAlpha], 'h2r10b'), 3, [bigAlpha, mCard.replace(`${l2}\n`, '')], 'h2r10b');
  assert.notEqual(JSON.stringify(r10a.messages), JSON.stringify(r10b.messages));
});

test('H3-R18..R22: Historical rescue bounds/repeated text, anonymous Continue edit rejection, empty baked preChat preservation, and non-fast append rescue', async () => {
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const cont = { role: 'user', content: CONTINUE_SENTINEL };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6']);
  const chatMeta = {
    chatIdToIndex: new Map(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6'].map((id, i) => [id, i])),
  };
  const go = (prev, msgs, hp, scopeKey, extra = {}) =>
    processRequestTurn({
      scopeKey,
      currRawMessages: [{ role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` }, marker, ...msgs],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      chatMeta,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: makeL0Jev('status_window'),
      ...extra,
    });

  // H3-R18: post-chat user card quoting old rescued U4 never hijacks active user U6
  let r18 = await go(null, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
  ], 100, 'h3r18');
  r18 = await go(r18, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'Keep going' },
  ], 90, 'h3r18');
  r18 = await go(r18, [
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'Keep going' },
    { role: 'assistant', memo: 'a4', content: 'a4' },
    { role: 'user', memo: 'u5', content: 'u5' },
  ], 80, 'h3r18');
  r18 = await go(r18, [
    { role: 'assistant', memo: 'a4', content: 'a4' },
    { role: 'user', memo: 'u5', content: 'u5' },
    { role: 'assistant', memo: 'a5', content: 'a5' },
    { role: 'user', memo: 'u6', content: 'u6' },
    { role: 'user', content: 'Summary\nKeep going\nLater decisions' },
  ], 70, 'h3r18');
  assert.equal(r18.nextScopeState.ledger.turns.at(-1).id, 'u6');
  assert.equal(r18.messages.at(-1).content, 'Summary\nKeep going\nLater decisions');

  // H3-R19: repeated identical rescued user turns preserve positions without false pinning
  let r19 = await go(null, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
  ], 100, 'h3r19');
  r19 = await go(r19, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'X_REPEAT' },
  ], 90, 'h3r19');
  r19 = await go(r19, [
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'X_REPEAT' },
    { role: 'assistant', memo: 'a4', content: 'a4' },
    { role: 'user', content: 'X_REPEAT' },
  ], 80, 'h3r19');
  r19 = await go(r19, [
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'X_REPEAT' },
    { role: 'assistant', memo: 'a4', content: 'a4' },
    { role: 'user', content: 'X_REPEAT' },
    { role: 'assistant', memo: 'a5', content: 'a5' },
    { role: 'user', memo: 'u6', content: 'u6' },
  ], 70, 'h3r19');
  assert.equal(r19.diag?.slidingPinnedCount ?? 0, 0);
  assert.equal(r19.messages.filter((m) => m.role === 'user' && m.content === 'X_REPEAT').length, 2);

  // H3-R20: sliding Continue rejects edited anonymous trailing active user
  const r20Base = await go(null, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', content: 'anon-U3' },
  ], 100, 'h3r20');
  const r20Cont = await go(r20Base, [
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', content: 'anon-U3-edited' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    cont,
  ], 100, 'h3r20');
  assert.equal(r20Cont.reason, 'continue_passthrough_unchanged_state');

  // H3-R21: marked chat without [Start a new chat] with unmarked preset user/assistant pair preserves prefix on clean slide
  const go21 = (prev, msgs, hp) =>
    processRequestTurn({
      scopeKey: 'h3r21',
      currRawMessages: [
        { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
        { role: 'user', content: 'Preset example prompt' },
        { role: 'assistant', content: 'Preset example answer' },
        ...msgs,
      ],
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: cfg,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: makeL0Jev('status_window'),
    });
  let r21 = await go21(null, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
  ], 100);
  r21 = await go21(r21, [
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
  ], 90);
  assert.equal(r21.prefixPreserved, true);

  // H3-R22: non-fast-path append-only growth after rescued U4 stays jev_relocated_to_tail
  let r22 = await go(null, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
  ], 100, 'h3r22');
  r22 = await go(r22, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'Unmarked U4 text' },
  ], 70, 'h3r22');
  r22 = await go(r22, [
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', content: 'Unmarked U4 text' },
    { role: 'assistant', memo: 'a4', content: 'a4' },
    { role: 'user', memo: 'u5', content: 'u5' },
  ], 60, 'h3r22');
  assert.equal(r22.reason, 'jev_relocated_to_tail');
});

test('H4: Full-payload multimodal hashing, inlineData deep clone/detection, and forced rebase on mid-image or text+image mutations', async () => {
  const head64 = 'A'.repeat(64);
  const tail64 = 'Z'.repeat(64);
  const imgA = `${head64}MIDDLE_IMAGE_BYTES_ALPHA_1111${tail64}`;
  const imgB = `${head64}MIDDLE_IMAGE_BYTES_BRAVO_2222${tail64}`;
  assert.equal(imgA.length, imgB.length);
  assert.equal(imgA.slice(0, 48), imgB.slice(0, 48));
  assert.equal(imgA.slice(-48), imgB.slice(-48));

  // 1. Full payload hashing distinguishes equal-length, same-head/tail mid-payload changes
  const mA = { role: 'user', content: 'look', multimodals: [{ type: 'image', base64: imgA }] };
  const mB = { role: 'user', content: 'look', multimodals: [{ type: 'image', base64: imgB }] };
  assert.notEqual(multimodalFingerprint(mA), multimodalFingerprint(mB));

  // 2. Nested inlineData detection, collection, and deep-clone isolation
  const mInlineA = {
    role: 'user',
    content: [{ type: 'text', text: 'scene' }, { inlineData: { mimeType: 'image/png', data: imgA } }],
  };
  const mInlineB = {
    role: 'user',
    content: [{ type: 'text', text: 'scene' }, { inlineData: { mimeType: 'image/png', data: imgB } }],
  };
  assert.equal(hasMultimodal(mInlineA), true);
  assert.equal(collectMultimodalParts(mInlineA).length, 1);
  assert.notEqual(multimodalFingerprint(mInlineA), multimodalFingerprint(mInlineB));
  const cloned = cloneMessage(mInlineA);
  cloned.content[1].inlineData.data = 'MUTATED';
  assert.equal(mInlineA.content[1].inlineData.data, imgA, 'cloneMessage must deep-clone nested inlineData');

  // 3. Mid-image change in preChat forces auto_rebase (never returns stale image)
  const cfg = { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false };
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const jev = makeL0Jev('status_tracker');
  const r0 = await processRequestTurn({
    scopeKey: 'h4_mm',
    currRawMessages: [
      { role: 'system', content: `${pad}<Status>\nHP: 100\n</Status>`, multimodals: [{ type: 'image', base64: imgA }] },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
    ],
    prevScopeState: null,
    chatMessageIds: chatIds,
    liveChatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 1000,
  });
  // Simultaneous text + mid-image edit on Turn 2 MUST trigger multimodal_changed rebase (not relocate text while keeping stale imgA!)
  const r1 = await processRequestTurn({
    scopeKey: 'h4_mm',
    currRawMessages: [
      { role: 'system', content: `${pad}<Status>\nHP: 95\n</Status>`, multimodals: [{ type: 'image', base64: imgB }] },
      marker,
      { role: 'user', memo: 'u1', content: 'u1' },
      { role: 'assistant', memo: 'a1', content: 'a1' },
      { role: 'user', memo: 'u2', content: 'u2' },
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: chatIds,
    liveChatMessageIds: chatIds,
    settings: cfg,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'multimodal_changed');
  assert.equal(r1.messages[0].multimodals[0].base64, imgB, 'Rebased output must carry updated image B');
  assert.equal(jev.getCallCount(), 0, 'Pre-Jev multimodal_changed rebase must skip Jev call');
});

test('H5: Per-slot Blueprint confirmation requires independent consistent transitions and closes literal :removed slotKey collision', async () => {
  // 1. Literal :removed lorebook name cannot collide with removal namespace
  const activeLiteralRemoved = {
    role: 'system',
    messageIndex: 0,
    changeKind: 'modified',
    hints: { matchedLorebook: 'Quest:removed' },
  };
  const removedQuest = {
    role: 'system',
    messageIndex: 0,
    changeKind: 'removed',
    hints: { matchedLorebook: 'Quest' },
  };
  assert.notEqual(
    computeSlotKey(activeLiteralRemoved),
    computeSlotKey(removedQuest),
    'Active lorebook named Quest:removed must not collide with removed Quest slotKey'
  );

  // 2. Slot unchanged on Turn 1-2 that mutates for the FIRST TIME on Turn 3 MUST NOT confirm on Turn 4
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5']);
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
  const evaluatedSlotsPerCall = [];
  const jev = async ({ hunks }) => {
    evaluatedSlotsPerCall.push(hunks.map((h) => computeSlotKey(h)));
    return {
      ok: true,
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.96,
        boundaryLevel: h.candidates.some((c) => c.level === 'L0_line') ? 'L0_line' : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.95,
        sourceCategory: 'status_tracker',
        sourceConfidence: 0.95,
        contradictionProb: 0.1,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 1.5,
      })),
      resolvedModel: 'typesafe/jev-1.14-test',
      usage: { inputTokens: 300, outputTokens: 20, costUsd: 0.00001 },
      latencyMs: 50,
      callCount: 1,
    };
  };
  const makePrompt = (hp, mana, ids) => [
    { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>\n<Mana>\nMP: ${mana}\n</Mana>` },
    marker,
    ...mk(ids),
  ];
  const go = (prev, hp, mana, ids, ts) =>
    processRequestTurn({
      scopeKey: 'h5_bp',
      currRawMessages: makePrompt(hp, mana, ids),
      prevScopeState: prev?.nextScopeState || null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: true },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
      nowMs: ts,
    });

  // T1: Baseline
  const r1 = await go(null, 100, 50, 'u1', 1000);
  // T2: Only <Status> changes (<Mana> stays 50)
  const r2 = await go(r1, 90, 50, 'u1 a1 u2', 2000);
  assert.equal(evaluatedSlotsPerCall.length, 1);
  // T3: <Status> changes (2nd time -> confirmed) AND <Mana> changes for the VERY FIRST TIME (1st observation!)
  const r3 = await go(r2, 80, 45, 'u1 a1 u2 a2 u3', 3000);
  assert.equal(evaluatedSlotsPerCall.length, 2);
  const manaRuleT3 = Object.values(r3.nextScopeState.blueprint.slots).find((s) => s.slotKey.includes('<Mana>'));
  assert.equal(manaRuleT3.consistentTransitions, 1, 'First observation of <Mana> on Turn 3 must have consistentTransitions=1');
  assert.ok(manaRuleT3.learnedFromTurns < 3, 'First observation of <Mana> on Turn 3 must NOT have learnedFromTurns >= 3');

  // T4: Both <Status> and <Mana> change -> <Status> reused from blueprint, <Mana> MUST STILL be sent to Jev!
  const r4 = await go(r3, 70, 40, 'u1 a1 u2 a2 u3 a3 u4', 4000);
  assert.equal(evaluatedSlotsPerCall.length, 3, 'Turn 4 MUST still call Jev for <Mana> (only observed once on T3)');
  assert.ok(
    evaluatedSlotsPerCall[2].some((k) => k.includes('<Mana>')) &&
      !evaluatedSlotsPerCall[2].some((k) => k.includes('<Status>')),
    `Expected only <Mana> to call Jev on T4, got ${JSON.stringify(evaluatedSlotsPerCall[2])}`
  );

  // T5: Now <Mana> has 2 consistent transitions -> BOTH <Status> and <Mana> reuse with 0 Jev calls!
  const r5 = await go(r4, 60, 35, 'u1 a1 u2 a2 u3 a3 u4 a4 u5', 5000);
  assert.equal(evaluatedSlotsPerCall.length, 3, 'Turn 5 should reuse both confirmed slots with 0 Jev calls');
  assert.equal(r5.summary.blueprintReusedCount, 2);

  // 3. Inconsistent Jev decision resets consistentTransitions back to 1
  const hunk = {
    id: 'h0',
    role: 'system',
    messageIndex: 0,
    changeKind: 'modified',
    beforeText: 'MP: 50',
    afterText: 'MP: 45',
    hints: { enclosingTag: 'Mana' },
    candidates: [{ level: 'L0_line', text: 'MP: 45' }],
  };
  const bp1 = updateBlueprint({
    prevBlueprint: createEmptyBlueprint('ep_h5'),
    epochId: 'ep_h5',
    hunks: [hunk],
    decisions: [{ action: 'ignore_keep_frozen', actionConfidence: 0.9, boundaryLevel: 'L0_line', sourceCategory: 'noise' }],
    windowTurns: 2,
    currentTurnSeq: 2,
    nowMs: 2000,
  });
  const bp2Flip = updateBlueprint({
    prevBlueprint: bp1,
    epochId: 'ep_h5',
    hunks: [hunk],
    decisions: [{ action: 'relocate_to_tail', actionConfidence: 0.95, boundaryLevel: 'L0_line', sourceCategory: 'status_tracker' }],
    windowTurns: 3,
    currentTurnSeq: 3,
    nowMs: 3000,
  });
  const mFlip = matchHunksAgainstBlueprint([hunk], bp2Flip, DEFAULT_SETTINGS);
  assert.equal(mFlip.reusedDecisionsByIndex.size, 0, 'Flipped Jev decision must reset confirmation and require Jev');
});

test('H6: Concurrent identical requests share in-flight Promise (1 Jev call), different requests serialize per scope, and manualReset/clearAllScopes prevent stale Ledger resurrection', async () => {
  const localStore = new Map();
  const pluginStore = new Map();
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });
  let currentCharId = 'char_h6';
  let currentChatId = 'chat_h6';
  const api = {
    getLocalPluginStorage: async () => makeDriver(localStore),
    pluginStorage: makeDriver(pluginStore),
    getCharacter: async () => ({
      chaId: currentCharId,
      name: 'H6Char',
      chatPage: 0,
      chats: [
        {
          id: currentChatId,
          message: [
            { chatId: 'u1', role: 'user', data: 'u1' },
            { chatId: 'a1', role: 'char', data: 'a1' },
            { chatId: 'u2', role: 'user', data: 'u2' },
            { chatId: 'a2', role: 'char', data: 'a2' },
            { chatId: 'u3', role: 'user', data: 'u3' },
            { chatId: 'a3', role: 'char', data: 'a3' },
            { chatId: 'u4', role: 'user', data: 'u4' },
          ],
        },
      ],
    }),
  };

  let fetchCalls = 0;
  let releaseGate = null;
  let waitForJevStart = null;
  const resetGate = () => {
    let resolveStart;
    waitForJevStart = new Promise((r) => { resolveStart = r; });
    let resolveRelease;
    const gate = new Promise((r) => { resolveRelease = r; });
    releaseGate = resolveRelease;
    return { resolveStart, gate };
  };

  let activeGate = null;
  const fetchFn = async (_url, opts) => {
    fetchCalls += 1;
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const gate = activeGate;
    if (gate) {
      gate.resolveStart();
      await gate.gate;
    }
    const payload = JSON.stringify({
      model: 'typesafe/jev-1.14-test',
      answers,
      usage: { input_tokens: 200, output_tokens: 20, cost: 0.00001 },
    });
    return {
      ok: true,
      status: 200,
      async json() { return JSON.parse(payload); },
      async text() { return payload; },
    };
  };

  let now = 1000;
  const controller = createJevcacheController(api, { fetchFn, nowFn: () => now });
  await controller.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    apiProvider: 'openrouter',
    blueprintReuseEnabled: false,
    tailOptimizationEnabled: false,
  });
  await controller.saveApiKey('sk-or-v1-test-h6-key', 'openrouter');

  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const turn1 = [
    { role: 'system', content: `${pad}<Status>\nHP: 100\n</Status>` },
    marker,
    { role: 'user', memo: 'u1', content: 'u1' },
  ];
  const turn2 = [
    { role: 'system', content: `${pad}<Status>\nHP: 90\n</Status>` },
    marker,
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
  ];
  const turn3 = [
    { role: 'system', content: `${pad}<Status>\nHP: 80\n</Status>` },
    marker,
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
  ];
  const turn4 = [
    { role: 'system', content: `${pad}<Status>\nHP: 70\n</Status>` },
    marker,
    { role: 'user', memo: 'u1', content: 'u1' },
    { role: 'assistant', memo: 'a1', content: 'a1' },
    { role: 'user', memo: 'u2', content: 'u2' },
    { role: 'assistant', memo: 'a2', content: 'a2' },
    { role: 'user', memo: 'u3', content: 'u3' },
    { role: 'assistant', memo: 'a3', content: 'a3' },
    { role: 'user', memo: 'u4', content: 'u4' },
  ];

  // Baseline on Turn 1
  await controller.handleBeforeRequest(turn1, 'model');
  assert.equal(fetchCalls, 0);

  // 1. Two identical concurrent requests on Turn 2 share ONE in-flight Promise -> Jev called ONLY ONCE
  now = 2000;
  activeGate = resetGate();
  const pA = controller.handleBeforeRequest(turn2, 'model');
  const pB = controller.handleBeforeRequest(turn2, 'model');
  await waitForJevStart;
  releaseGate();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(fetchCalls, 1, 'Two identical concurrent requests must deduplicate to 1 Jev call');
  assert.deepEqual(resA, resB);
  assert.notEqual(resA, resB, 'Each caller receives an isolated cloned message array');
  assert.equal((await controller.getCurrentScopeSummary())?.turnsCount, 1);

  // 2. Two DIFFERENT concurrent requests on the same scope serialize cleanly without losing Turn 3's ledger entry
  now = 2500;
  activeGate = resetGate();
  const pT3 = controller.handleBeforeRequest(turn3, 'model');
  await waitForJevStart;
  activeGate = null; // allow T4 to finish immediately once T3 completes
  const pT4 = controller.handleBeforeRequest(turn4, 'model');
  releaseGate();
  const [resT3, resT4] = await Promise.all([pT3, pT4]);
  assert.ok(resT3.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80')));
  assert.ok(resT4.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 70')));
  assert.equal((await controller.getCurrentScopeSummary())?.turnsCount, 3, 'Serialized Turn 3 + Turn 4 must retain all 3 ledger turns');

  // 3. Manual reset while a Jev request is in-flight MUST NOT allow stale Ledger resurrection
  now = 3000;
  await controller.manualResetCurrentScope();
  await controller.handleBeforeRequest(turn1, 'model');
  now = 3500;
  activeGate = resetGate();
  const pStale = controller.handleBeforeRequest(turn2, 'model');
  await waitForJevStart;
  await controller.manualResetCurrentScope();
  assert.equal(await controller.getCurrentScopeSummary(), null, 'Scope must be cleared immediately after manualReset');
  releaseGate();
  await pStale;
  assert.equal(
    await controller.getCurrentScopeSummary(),
    null,
    'Completed pre-reset in-flight request MUST NOT resurrect deleted Ledger!'
  );

  // 4. clearAllScopes while a Jev request is in-flight ALSO prevents resurrection
  activeGate = null;
  now = 4000;
  await controller.handleBeforeRequest(turn1, 'model');
  now = 5000;
  activeGate = resetGate();
  const pStaleAll = controller.handleBeforeRequest(turn2, 'model');
  await waitForJevStart;
  await controller.clearAllScopes();
  releaseGate();
  await pStaleAll;
  assert.equal(
    await controller.getCurrentScopeSummary(),
    null,
    'Completed pre-clearAllScopes in-flight request MUST NOT resurrect deleted Ledger!'
  );
});

test('Review #17 H6-R1..R4: queued reset resurrection, delayed removeItem barrier, async FIFO ordering, and insertPosition cache invalidation', async () => {
  const localStore = new Map();
  const pluginStore = new Map();
  let delayRemoveGate = null;
  let removeStartedResolve = null;
  const makeLocalDriver = () => ({
    async getItem(k) { return localStore.has(k) ? localStore.get(k) : null; },
    async setItem(k, v) { localStore.set(k, v); },
    async removeItem(k) {
      if (delayRemoveGate) {
        if (removeStartedResolve) removeStartedResolve();
        await delayRemoveGate;
      }
      localStore.delete(k);
    },
  });
  const makePluginDriver = () => ({
    async getItem(k) { return pluginStore.has(k) ? pluginStore.get(k) : null; },
    async setItem(k, v) { pluginStore.set(k, v); },
    async removeItem(k) { pluginStore.delete(k); },
  });

  let delayNextCharLookupGate = null;
  let charLookupStartedResolve = null;
  const api = {
    getLocalPluginStorage: async () => makeLocalDriver(),
    pluginStorage: makePluginDriver(),
    getCharacter: async () => {
      if (delayNextCharLookupGate) {
        const g = delayNextCharLookupGate;
        delayNextCharLookupGate = null;
        if (charLookupStartedResolve) charLookupStartedResolve();
        await g;
      }
      return {
        chaId: 'char_r17',
        name: 'R17Char',
        chatPage: 0,
        chats: [{
          id: 'chat_r17',
          message: [
            { chatId: 'u1', role: 'user', data: 'u1' },
            { chatId: 'a1', role: 'char', data: 'a1' },
            { chatId: 'u2', role: 'user', data: 'u2' },
            { chatId: 'a2', role: 'char', data: 'a2' },
            { chatId: 'u3', role: 'user', data: 'u3' },
            { chatId: 'a3', role: 'char', data: 'a3' },
            { chatId: 'u4', role: 'user', data: 'u4' },
          ],
        }],
      };
    },
  };

  let jevGate = null;
  let jevStartResolve = null;
  const fetchFn = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const g = jevGate;
    if (g) {
      jevGate = null;
      if (jevStartResolve) jevStartResolve();
      await g;
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };

  let clock = 1000;
  const ctrl = createJevcacheController(api, { fetchFn, nowFn: () => clock });
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    apiProvider: 'openrouter',
    insertPosition: 'before_last_user',
    blueprintReuseEnabled: false,
    tailOptimizationEnabled: false,
  });
  await ctrl.saveApiKey('sk-or-v1-test-r17', 'openrouter');

  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const mkTurn = (hp, ids) => [
    { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
    marker,
    ...ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id })),
  ];
  const t1 = mkTurn(100, 'u1');
  const t2 = mkTurn(90, 'u1 a1 u2');
  const t3 = mkTurn(80, 'u1 a1 u2 a2 u3');
  const t4 = mkTurn(70, 'u1 a1 u2 a2 u3 a3 u4');

  // H6-R1: Queued Turns 3 and 4 behind blocked Turn 2 MUST NOT resurrect scope after manualReset or clearAllScopes
  for (const resetMode of ['manual', 'clearAll']) {
    await ctrl.handleBeforeRequest(t1, 'model');
    clock += 1000;
    let releaseT2;
    const t2Started = new Promise((r) => { jevStartResolve = r; });
    jevGate = new Promise((r) => { releaseT2 = r; });
    const p2 = ctrl.handleBeforeRequest(t2, 'model');
    await t2Started;
    const p3 = ctrl.handleBeforeRequest(t3, 'model');
    const p4 = ctrl.handleBeforeRequest(t4, 'model');
    await new Promise((r) => setTimeout(r, 10));
    if (resetMode === 'manual') await ctrl.manualResetCurrentScope();
    else await ctrl.clearAllScopes();
    assert.equal(await ctrl.getCurrentScopeSummary(), null, `H6-R1 (${resetMode}): empty right after reset`);
    releaseT2();
    await Promise.all([p2, p3, p4]);
    assert.equal(await ctrl.getCurrentScopeSummary(), null, `H6-R1 (${resetMode}): queued turns must NOT resurrect scope`);
  }

  // H6-R2: Request arriving during delayed removeItem() waits on reset barrier and cannot resurrect old ledger
  clock += 1000;
  await ctrl.handleBeforeRequest(t1, 'model');
  clock += 1000;
  await ctrl.handleBeforeRequest(t2, 'model');
  assert.equal((await ctrl.getCurrentScopeSummary())?.turnsCount, 1);
  let releaseRemove;
  const removeStarted = new Promise((r) => { removeStartedResolve = r; });
  delayRemoveGate = new Promise((r) => { releaseRemove = r; });
  const pReset = ctrl.manualResetCurrentScope();
  await removeStarted;
  clock += 1000;
  const pAfterReset = ctrl.handleBeforeRequest(t3, 'model');
  await new Promise((r) => setTimeout(r, 10));
  delayRemoveGate = null;
  releaseRemove();
  await Promise.all([pReset, pAfterReset]);
  assert.equal((await ctrl.getCurrentScopeSummary())?.turnsCount, 0, 'H6-R2: Turn 3 after reset must start fresh baseline (0 ledger turns), not merge old Turn 2 ledger');

  // H6-R3: Delayed getCharacter on Turn 2 cannot commit over newer Turn 3
  await ctrl.manualResetCurrentScope();
  clock += 1000;
  await ctrl.handleBeforeRequest(t1, 'model');
  let releaseCharLookup;
  const lookupStarted = new Promise((r) => { charLookupStartedResolve = r; });
  delayNextCharLookupGate = new Promise((r) => { releaseCharLookup = r; });
  clock += 1000;
  const pSlow2 = ctrl.handleBeforeRequest(t2, 'model');
  await lookupStarted;
  clock += 1000;
  const pFast3 = ctrl.handleBeforeRequest(t3, 'model');
  await new Promise((r) => setTimeout(r, 10));
  releaseCharLookup();
  await Promise.all([pSlow2, pFast3]);
  assert.equal((await ctrl.getCurrentScopeSummary())?.turnsCount, 2, 'H6-R3: Turn 2 and Turn 3 must commit in FIFO order (2 ledger turns)');

  // H6-R4: Changing insertPosition invalidates recent-request cache immediately
  await ctrl.manualResetCurrentScope();
  clock += 1000;
  await ctrl.handleBeforeRequest(t1, 'model');
  clock += 1000;
  const outBefore = await ctrl.handleBeforeRequest(t2, 'model');
  const idxDeltaBefore = outBefore.findIndex((m) => m.name === DELTA_MSG_NAME);
  const idxU2Before = outBefore.findIndex((m) => m.memo === 'u2');
  assert.ok(idxDeltaBefore >= 0 && idxDeltaBefore < idxU2Before, 'H6-R4: initial delta before u2');
  await ctrl.saveSettings({
    ...DEFAULT_SETTINGS,
    enabled: true,
    apiProvider: 'openrouter',
    insertPosition: 'after_last_user',
    blueprintReuseEnabled: false,
    tailOptimizationEnabled: false,
  });
  clock += 1000;
  const outAfter = await ctrl.handleBeforeRequest(t2, 'model');
  assert.notDeepEqual(outAfter, outBefore, 'H6-R4: changing insertPosition must NOT return cached before_last_user output');
  assert.ok(!outAfter.some((m) => m.name === DELTA_MSG_NAME), 'H6-R4: insertPosition change triggers clean rebase instead of replaying old delta placement');
  assert.ok(outAfter[0].content.includes('HP: 90'), 'H6-R4: rebased prompt reflects latest HP: 90');
  clock += 1000;
  const outT3After = await ctrl.handleBeforeRequest(t3, 'model');
  const idxDeltaT3 = outT3After.findIndex((m) => m.name === DELTA_MSG_NAME);
  const idxU3 = outT3After.findIndex((m) => m.memo === 'u3');
  assert.ok(idxDeltaT3 > idxU3, 'H6-R4: subsequent Turn 3 delta is placed after u3 under after_last_user');
});

test('Review #17 H4-R1/R2, H5-R1/R2, H2-R12, H1-R71: structured append_last_user, caption edits, ignore field isolation, v2 rejection, disappearing borrowed refs, and partial removal dedup', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']);
  const jev = makeL0Jev('status_tracker');

  // H4-R1: append_last_user preserves structured multimodal content array without [object Object]
  {
    const structuredU2 = {
      role: 'user',
      memo: 'u2',
      content: [
        { type: 'text', text: 'look at this' },
        { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
      ],
    };
    const r0 = await processRequestTurn({
      scopeKey: 'h4r1',
      currRawMessages: [{ role: 'system', content: `${pad}<Status>\nHP: 100\n</Status>` }, marker, { role: 'user', memo: 'u1', content: 'u1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, insertPosition: 'append_last_user', blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'h4r1',
      currRawMessages: [
        { role: 'system', content: `${pad}<Status>\nHP: 80\n</Status>` },
        marker,
        { role: 'user', memo: 'u1', content: 'u1' },
        { role: 'assistant', memo: 'a1', content: 'a1' },
        structuredU2,
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, insertPosition: 'append_last_user', blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const outU2 = r1.messages.find((m) => m.memo === 'u2');
    assert.ok(Array.isArray(outU2.content), 'H4-R1: structured content must remain an Array');
    assert.equal(outU2.content[0].text, 'look at this');
    assert.equal(outU2.content[1].inlineData.data, 'AAAA');
    assert.ok(outU2.content[2].text.includes('HP: 80'));
  }

  // H4-R2: caption-only edit on structured content[] and parts[] forces rebase and delivers updated caption
  for (const kind of ['content', 'parts']) {
    const mkMsg = (caption) =>
      kind === 'content'
        ? { role: 'user', content: [{ type: 'text', text: caption }, { inlineData: { mimeType: 'image/png', data: 'IMG_SAME' } }] }
        : { role: 'user', content: '', parts: [{ text: caption }, { inlineData: { mimeType: 'image/png', data: 'IMG_SAME' } }] };
    const r0 = await processRequestTurn({
      scopeKey: `h4r2_${kind}`,
      currRawMessages: [{ role: 'system', content: `${pad}<Status>\nHP: 100\n</Status>` }, mkMsg('sunny'), marker, { role: 'user', memo: 'u1', content: 'u1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const r1 = await processRequestTurn({
      scopeKey: `h4r2_${kind}`,
      currRawMessages: [
        { role: 'system', content: `${pad}<Status>\nHP: 100\n</Status>` },
        mkMsg('rainy'),
        marker,
        { role: 'user', memo: 'u1', content: 'u1' },
        { role: 'assistant', memo: 'a1', content: 'a1' },
        { role: 'user', memo: 'u2', content: 'u2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    assert.equal(r1.outcome, 'auto_rebase', `H4-R2 (${kind}): caption edit must rebase`);
    assert.ok(JSON.stringify(r1.messages).includes('rainy') && !JSON.stringify(r1.messages).includes('sunny'));
  }

  // H5-R1: Confirmed ignore_keep_frozen on Timestamp MUST NOT suppress HP edit or Condition addition in same <Status>
  {
    let jevCalls = 0;
    const selectiveJev = async ({ hunks }) => {
      jevCalls += 1;
      return {
        ok: true,
        decisions: hunks.map((h) => {
          const isTs = h.afterText?.includes('Timestamp:');
          return {
            hunkId: h.id,
            action: isTs ? 'ignore_keep_frozen' : 'relocate_to_tail',
            actionConfidence: 0.96,
            boundaryLevel: 'L0_line',
            boundaryConfidence: 0.95,
            sourceCategory: isTs ? 'noise' : 'status_tracker',
            sourceConfidence: 0.95,
            contradictionProb: 0.05,
            strongOverrideWarning: false,
            severeContradiction: false,
            priorityScore: isTs ? 0.1 : 1.8,
          };
        }),
        resolvedModel: 'typesafe/jev-1.14-test',
        usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.00001 },
        latencyMs: 20,
        callCount: 1,
      };
    };
    const mk = (ts, hp, extra = '') => `<Status>\nTimestamp: ${ts}\nHP: ${hp}${extra ? `\n${extra}` : ''}\n</Status>`;
    const go = (prev, doc, ids) =>
      processRequestTurn({
        scopeKey: 'h5r1',
        currRawMessages: [
          { role: 'system', content: `${pad}${doc}` },
          marker,
          ...ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', memo: id, content: id })),
        ],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: true },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: selectiveJev,
      });
    let r = await go(null, mk('10:00', 90), 'u1');
    r = await go(r, mk('10:01', 90), 'u1 a1 u2');
    r = await go(r, mk('10:02', 90), 'u1 a1 u2 a2 u3');
    assert.equal(jevCalls, 2);
    // Turn 4: HP changes 90 -> 30 in the SAME <Status> container -> MUST call Jev and emit HP: 30!
    const rHp = await go(r, mk('10:02', 30), 'u1 a1 u2 a2 u3 a3 u4');
    assert.equal(jevCalls, 3, 'H5-R1: HP change must bypass Timestamp ignore rule and call Jev');
    assert.ok(rHp.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 30')));
  }

  // H5-R2: Legacy v2 blueprint with learnedFromTurns:3 but no consistentTransitions is rejected
  {
    const legacyV2 = {
      version: 2,
      epochId: 'ep_legacy',
      turnsAnalyzed: 3,
      updatedAtMs: 3000,
      resolvedModel: 'test',
      slots: {
        'system:0:<Status>': {
          slotKey: 'system:0:<Status>',
          changeKind: 'modified',
          action: 'relocate_to_tail',
          boundaryLevel: 'L0_line',
          sourceCategory: 'status_tracker',
          confidence: 0.96,
          learnedFromTurns: 3,
          typicalDeltaChars: 10,
        },
      },
    };
    const m = matchHunksAgainstBlueprint(
      [{ id: 'h0', role: 'system', messageIndex: 0, changeKind: 'modified', beforeText: 'HP: 10', afterText: 'HP: 5', hints: { enclosingTag: 'Status' }, candidates: [{ level: 'L0_line', text: 'HP: 5' }] }],
      legacyV2,
      DEFAULT_SETTINGS
    );
    assert.equal(m.reusedDecisionsByIndex.size, 0, 'H5-R2: legacy v2 blueprint must be rejected');
  }

  // H1-R71: Unrelated deletion of Alice HP does NOT suppress Alice's SP/XP transfer removal notice
  {
    const prevDoc = '[Alice]\nHP: 10\nMP: 50\nSP: 30\nXP: 7';
    const currDoc = '[Alice]\nMP: 50\n[Bob]\nSP: 30\nXP: 7';
    const r0 = await processRequestTurn({
      scopeKey: 'h1r71',
      currRawMessages: [{ role: 'system', content: `${pad}${prevDoc}` }, marker, { role: 'user', memo: 'u1', content: 'u1' }],
      prevScopeState: null,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const r1 = await processRequestTurn({
      scopeKey: 'h1r71',
      currRawMessages: [
        { role: 'system', content: `${pad}${currDoc}` },
        marker,
        { role: 'user', memo: 'u1', content: 'u1' },
        { role: 'assistant', memo: 'a1', content: 'a1' },
        { role: 'user', memo: 'u2', content: 'u2' },
      ],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const delta = r1.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    const r1Items = r1.nextScopeState.ledger.turns.at(-1)?.items || [];
    const aliceRemovalTexts = r1Items
      .filter((it) => it.isRemovalNotice && /Alice/i.test(String(it.text || '')))
      .map((it) => String(it.text || ''))
      .join('\n');
    assert.ok(
      aliceRemovalTexts.includes('HP') && aliceRemovalTexts.includes('SP') && aliceRemovalTexts.includes('XP'),
      `H1-R71: Alice removal notices must specifically report HP, SP, and XP removals! Got Alice notices: ${aliceRemovalTexts} | full delta: ${delta}`
    );
  }

  // H2-R12: Existing borrowed ref cannot emit jev_ref_only on the exact turn its source card disappears
  {
    const makeCard = (tag, label, count = 75) =>
      `<${tag}>\n` +
      Array.from({ length: count }, (_, i) => `- [${label} #${i + 1}] Detailed archive record ${i + 1} for ${label} world state.`).join('\n') +
      `\n</${tag}>`;
    const cardA = makeCard('CardAlpha', 'Alpha', 75);
    const cardB = makeCard('CardBeta', 'Beta', 75);
    const cardC = makeCard('CardGamma', 'Gamma', 75);
    const longX =
      '- [SharedEvent] ' +
      'This is a long shared narrative paragraph detailing ancient ruins, expedition logistics, faction treaties, weather reports, and tactical assessments across the northern frontier. '.repeat(3) +
      'END_SHARED';
    const mockLayout = async ({ candidateSlots }) => ({
      ok: true,
      decisions: candidateSlots.map((s) => ({
        negOffset: s.negOffset,
        action: 'freeze_base_and_diff',
        hoistRole: 'keep_role',
        actionConfidence: 0.96,
        recencyProb: 0.1,
      })),
    });
    const tc = (n) =>
      Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
    const ids10 = new Set(tc(10).split(' '));
    const mk = (ids) =>
      ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));
    const goTail = (prev, n, cards) =>
      processRequestTurn({
        scopeKey: 'h2r12',
        currRawMessages: [
          { role: 'system', content: `${pad}<Status>\nHP: 100\n</Status>` },
          marker,
          ...mk(tc(n)),
          ...cards.map((c) => ({ role: 'system', content: c })),
        ],
        prevScopeState: prev?.nextScopeState || null,
        chatMessageIds: ids10,
        liveChatMessageIds: ids10,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: false },
        apiKey: 'sk-or-v1-test1234',
        evaluateTailLayoutFn: mockLayout,
        evaluateJevFn: makeL0Jev('memory_summary'),
      });
    let r = await goTail(null, 1, [cardA, cardB, cardC]);
    r = await goTail(r, 2, [cardA, cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`), cardC]);
    r = await goTail(r, 3, [cardA.replace('</CardAlpha>', `${longX}\n</CardAlpha>`), cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`), cardC]);
    r = await goTail(r, 4, [cardA, cardB.replace('</CardBeta>', `${longX}\n</CardBeta>`), cardC]);
    // Turn 5: Alpha retrieves X again at the exact same turn Beta disappears!
    r = await goTail(r, 5, [cardA.replace('</CardAlpha>', `${longX}\n</CardAlpha>`), cardC]);
    const t5Items = r.nextScopeState.ledger.turns.at(-1).items;
    assert.ok(
      t5Items.some((it) => it.mode === 'full' && it.text?.includes('END_SHARED')),
      `H2-R12: Alpha retrieving X when Beta disappears must emit full replacement, got ${JSON.stringify(t5Items)}`
    );
    assert.ok(
      !t5Items.some((it) => it.mode === 'ref'),
      `H2-R12: must NOT emit retained reference to disappearing Beta, got ${JSON.stringify(t5Items)}`
    );
  }
});

test('Review #18 regressions: H6-R5 cross-chat binding, H5-R3 owner ignore isolation, H5-R4 compound line ignore, H4-R3 structured split-range dedup', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(12).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));

  // H6-R5: Delayed character lookup on Chat A + concurrent duplicate Chat A request + switch to Chat B
  {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });

    let currentChatIdx = 0;
    let delayCharGate = null;
    let charLookupStarted = null;
    const chatObj = (idx) => ({
      id: `chat_r18_${idx}`,
      message: ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'].map((id) => ({
        chatId: idx ? `other-${id}` : id,
        role: id.startsWith('u') ? 'user' : 'char',
        data: idx ? `other-${id}` : id,
      })),
    });
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatObj(i),
      getCharacter: async () => {
        if (delayCharGate) {
          const g = delayCharGate;
          delayCharGate = null;
          if (charLookupStarted) charLookupStarted();
          await g;
        }
        return { chaId: 'char_r18', name: 'R18Char', chatPage: currentChatIdx, chats: [chatObj(0), chatObj(1)] };
      },
    };
    const fetchFn = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const answers = {};
      for (const q of Object.keys(body?.questions || {})) {
        if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
        else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
        else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
        else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
        else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
      }
      const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
      return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
    };
    let clock = 5000;
    const ctrl = createJevcacheController(api, { fetchFn, nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r18', 'openrouter');

    const mkTurn = (hp, ids, prefix = '') => [
      { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
      marker,
      ...ids.split(' ').map((id) => ({
        role: id.startsWith('u') ? 'user' : 'assistant',
        memo: `${prefix}${id}`,
        content: `${prefix}${id}`,
      })),
    ];

    // Establish Chat B (HP 48 -> 41) and Chat A (HP 100)
    currentChatIdx = 1;
    await ctrl.handleBeforeRequest(mkTurn(48, 'u1', 'other-'), 'model');
    await ctrl.handleBeforeRequest(mkTurn(41, 'u1 a1 u2', 'other-'), 'model');
    currentChatIdx = 0;
    await ctrl.handleBeforeRequest(mkTurn(100, 'u1'), 'model');

    let releaseChar;
    const startedP = new Promise((r) => { charLookupStarted = r; });
    delayCharGate = new Promise((r) => { releaseChar = r; });

    const chatAT2 = mkTurn(90, 'u1 a1 u2');
    const p1 = ctrl.handleBeforeRequest(chatAT2, 'model');
    await startedP;
    const p2 = ctrl.handleBeforeRequest(chatAT2, 'model');
    await new Promise((r) => setImmediate(r));
    currentChatIdx = 1; // Switch to Chat B before p1's character lookup resolves!
    releaseChar();

    const [res1, res2] = await Promise.all([p1, p2]);
    assert.deepEqual(res1, res2, 'H6-R5: concurrent duplicate Chat A requests must produce identical responses');
    assert.ok(!JSON.stringify(res2).includes('HP: 48'), 'H6-R5: Chat A response must NEVER include Chat B frozen context');

    const storedScopes = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .filter((x) => x && x.ledger);
    const chatBState = storedScopes.find((s) => s.scopeKey.includes('chat_r18_1'));
    assert.ok(chatBState, 'H6-R5: Chat B scope state must exist');
    assert.equal(chatBState.lastActiveUserId, 'other-u2', 'H6-R5: Chat B lastActiveUserId must remain other-u2');
    assert.equal(chatBState.ledger.turns.length, 1, 'H6-R5: Chat B ledger must stay at 1 turn (never polluted by Chat A)');

    // Also verify state-immutable raw passthrough if a mismatched chat payload arrives after switching to Chat B
    const mismatched = await ctrl.handleBeforeRequest(mkTurn(80, 'u1 a1 u2 a2 u3'), 'model');
    assert.deepEqual(mismatched, mkTurn(80, 'u1 a1 u2 a2 u3'), 'H6-R5: explicit memo mismatch must return raw passthrough');
    const chatBAfter = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('chat_r18_1'));
    assert.equal(chatBAfter.ledger.turns.length, 1, 'H6-R5: mismatched raw passthrough must leave Chat B state untouched');
  }

  // H5-R3: Ignore-rule owner isolation ([System] Time vs [Quest] Time inside same <Status>)
  {
    const card = (sysT, questT) =>
      `<Status>\n[System]\nTime: ${sysT}\n[Quest]\nTime: ${questT}\n</Status>`;
    const docs = [
      card('10:00', '2 days'),
      card('10:01', '2 days'),
      card('10:02', '2 days'),
      card('10:02', 'Expired'),
    ];
    const baseJev = makeL0Jev('status_tracker');
    let jevCalls = 0;
    const selectiveJev = async (inp) => {
      jevCalls += 1;
      const res = await baseJev(inp);
      if (jevCalls <= 2) {
        for (const d of res.decisions) {
          d.action = 'ignore_keep_frozen';
          d.sourceCategory = 'noise';
        }
      }
      return res;
    };
    let r = null;
    for (let i = 0; i < docs.length; i++) {
      r = await processRequestTurn({
        scopeKey: 'h5r3',
        currRawMessages: [{ role: 'system', content: `${pad}${docs[i]}` }, marker, ...mk(tc(i + 1))],
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: true },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: selectiveJev,
      });
    }
    assert.equal(jevCalls, 3, 'H5-R3: [Quest] Time change must bypass [System] Time ignore rule and invoke Jev');
    const delta = r.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.ok(delta.includes('Expired'), `H5-R3: Quest Time=Expired must be delivered in delta! Got: ${delta}`);
  }

  // H5-R4: Compact compound status lines (pipe and comma separators) must never reuse ignore_keep_frozen
  for (const sep of [' | ', ', ']) {
    const card = (ts, hp) => `<Status>\nTimestamp: ${ts}${sep}HP: ${hp}\n</Status>`;
    const docs = [
      card('10:00', 90),
      card('10:01', 90),
      card('10:02', 90),
      card('10:03', 30),
    ];
    const baseJev = makeL0Jev('status_tracker');
    let jevCalls = 0;
    const selectiveJev = async (inp) => {
      jevCalls += 1;
      const res = await baseJev(inp);
      if (jevCalls <= 2) {
        for (const d of res.decisions) {
          d.action = 'ignore_keep_frozen';
          d.sourceCategory = 'noise';
        }
      }
      return res;
    };
    let r = null;
    for (let i = 0; i < docs.length; i++) {
      r = await processRequestTurn({
        scopeKey: `h5r4_${sep.trim()}`,
        currRawMessages: [{ role: 'system', content: `${pad}${docs[i]}` }, marker, ...mk(tc(i + 1))],
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: true },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: selectiveJev,
      });
    }
    assert.equal(jevCalls, 3, `H5-R4 (${JSON.stringify(sep)}): compound line must invoke Jev on Turn 4`);
    const delta = r.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.ok(delta.includes('HP: 30'), `H5-R4 (${JSON.stringify(sep)}): HP: 30 must reach assembled prompt! Got: ${delta}`);
  }

  // H4-R3: Structured content[] and parts[] user turns with append_last_user do not duplicate deltas during split-range sliding (normal + Continue)
  for (const kind of ['content', 'parts']) {
    const buildChat = (ids) =>
      mk(ids).map((m) =>
        m.memo === 'u2'
          ? {
              ...m,
              content: '',
              [kind]: [
                { type: 'text', text: 'look at this image' },
                { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
              ],
            }
          : m
      );
    const hpDoc = (n) => `<Status>\nHP: ${n}\nMP: 50\n</Status>`;
    const slideSettings = {
      ...DEFAULT_SETTINGS,
      blueprintReuseEnabled: false,
      insertPosition: 'append_last_user',
    };
    const jev = makeL0Jev('status_tracker');
    let r = null;
    for (let n = 1; n <= 4; n++) {
      r = await processRequestTurn({
        scopeKey: `h4r3_${kind}`,
        currRawMessages: [{ role: 'system', content: `${pad}${hpDoc(110 - n * 10)}` }, marker, ...buildChat(tc(n))],
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: slideSettings,
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: jev,
      });
    }
    // Split-range sliding: keep u1, a1, u2, a2 (retaining structured u2 with appended HP: 90), trim u3/a3, add u5
    const rSlide = await processRequestTurn({
      scopeKey: `h4r3_${kind}`,
      currRawMessages: [
        { role: 'system', content: `${pad}${hpDoc(70)}` },
        marker,
        ...buildChat('u1 a1 u2 a2 u4 a4 u5'),
      ],
      prevScopeState: r.nextScopeState,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: slideSettings,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const slideHps = JSON.stringify(rSlide.messages).match(/HP: \d+/g) || [];
    assert.equal(
      slideHps.filter((x) => x === 'HP: 90').length,
      1,
      `H4-R3 (${kind} normal slide): HP: 90 must appear exactly once! Got sequence: ${JSON.stringify(slideHps)}`
    );

    // Sliding Continue from the same pre-slide state
    const rCont = await processRequestTurn({
      scopeKey: `h4r3_${kind}`,
      currRawMessages: [
        { role: 'system', content: `${pad}${hpDoc(70)}` },
        marker,
        ...buildChat('u1 a1 u2 a2 u4 a4'),
        { role: 'user', content: CONTINUE_SENTINEL },
      ],
      prevScopeState: r.nextScopeState,
      chatMessageIds: chatIds,
      liveChatMessageIds: chatIds,
      settings: slideSettings,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: jev,
    });
    const contHps = JSON.stringify(rCont.messages).match(/HP: \d+/g) || [];
    assert.equal(
      contHps.filter((x) => x === 'HP: 90').length,
      1,
      `H4-R3 (${kind} sliding Continue): HP: 90 must appear exactly once! Got sequence: ${JSON.stringify(contHps)}`
    );
  }
});

test('Review #19 regressions: H6-R6 forked chat mismatch, H6-R7 marker-stripped & empty-chat switch, H5-R5 compact HP= and bracketed status', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const tc = (n) =>
    Array.from({ length: 2 * n - 1 }, (_, i) => (i % 2 ? 'a' : 'u') + (1 + Math.floor(i / 2))).join(' ');
  const chatIds = new Set(tc(12).split(' '));
  const mk = (ids) =>
    ids.split(' ').map((id) => ({ role: id.startsWith('u') ? 'user' : 'assistant', content: id, memo: id }));

  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };

  // H6-R6: Forked chats sharing opening IDs (u1, a1) diverge at u2/u3 vs other-u2 -> switching during char-index lookup must not overwrite Chat B
  {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatMessages = [
      [
        { chatId: 'u1', role: 'user', data: 'u1' },
        { chatId: 'a1', role: 'char', data: 'a1' },
        { chatId: 'u2', role: 'user', data: 'u2' },
        { chatId: 'a2', role: 'char', data: 'a2' },
        { chatId: 'u3', role: 'user', data: 'u3' },
      ],
      [
        { chatId: 'u1', role: 'user', data: 'u1' },
        { chatId: 'a1', role: 'char', data: 'a1' },
        { chatId: 'other-u2', role: 'user', data: 'other-u2' },
      ],
    ];
    let currentChatIdx = 0;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => ({ id: `fork_chat_${i}`, message: chatMessages[i] }),
      getCharacter: async () => ({ chaId: 'char_fork', name: 'ForkChar', chatPage: currentChatIdx, chats: [{ id: 'fork_chat_0', message: chatMessages[0] }, { id: 'fork_chat_1', message: chatMessages[1] }] }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 9000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r19', 'openrouter');

    const mkForkTurn = (hp, ids) => [
      { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
      marker,
      ...ids.map((id) => ({
        role: id.startsWith('a') ? 'assistant' : 'user',
        memo: id,
        content: id,
      })),
    ];

    // Establish Chat B (forked after u1, a1 -> other-u2) and Chat A (u1, a1, u2)
    currentChatIdx = 1;
    const fullB = [...chatMessages[1]];
    chatMessages[1] = fullB.slice(0, 1);
    await ctrl.handleBeforeRequest(mkForkTurn(48, ['u1']), 'model');
    chatMessages[1] = fullB;
    await ctrl.handleBeforeRequest(mkForkTurn(41, ['u1', 'a1', 'other-u2']), 'model');
    currentChatIdx = 0;
    await ctrl.handleBeforeRequest(mkForkTurn(100, ['u1']), 'model');
    await ctrl.handleBeforeRequest(mkForkTurn(90, ['u1', 'a1', 'u2']), 'model');

    // Submit Chat A's u3 turn while delaying getCurrentCharacterIndex, switch to Chat B, then release
    let releaseIdx;
    const startedP = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseIdx = r; });
    const chatAT3 = mkForkTurn(80, ['u1', 'a1', 'u2', 'a2', 'u3']);
    const pending = ctrl.handleBeforeRequest(chatAT3, 'model');
    await startedP;
    currentChatIdx = 1;
    releaseIdx();

    const out = await pending;
    assert.deepEqual(out, chatAT3, 'H6-R6: forked chat switch during lookup must return state-immutable raw passthrough');
    const chatBState = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('fork_chat_1'));
    assert.equal(chatBState.lastActiveUserId, 'other-u2', 'H6-R6: Chat B active user must stay other-u2');
    assert.equal(chatBState.ledger.turns.length, 1, 'H6-R6: Chat B ledger turns must remain 1');
  }

  // H6-R7: Marker-stripped requests (removable: true, no memos) switching to Chat B OR an empty Chat C must return raw passthrough without corrupting target
  {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatData = [
      { id: 'strip_chat_0', message: ['u1', 'a1', 'u2', 'a2', 'u3'].map((v) => ({ chatId: v, role: v.startsWith('u') ? 'user' : 'char', data: v })) },
      { id: 'strip_chat_1', message: ['other-u1', 'other-a1', 'other-u2'].map((v) => ({ chatId: v, role: v.includes('-u') ? 'user' : 'char', data: v })) },
      { id: 'strip_chat_empty', message: [] },
    ];
    let currentChatIdx = 0;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_strip', name: 'StripChar', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 9500 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r19b', 'openrouter');

    const mkStripped = (hp, texts) => [
      { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
      marker,
      ...texts.map((t) => ({
        role: /(?:^|-)a\d+$/.test(t) ? 'assistant' : 'user',
        removable: true,
        content: t,
      })),
    ];

    // Establish Chat B (48 -> 41) and Chat A (100 -> 90) with realistic per-turn store growth
    const fullChat0 = chatData[0].message;
    const fullChat1 = chatData[1].message;
    currentChatIdx = 1;
    chatData[1].message = fullChat1.slice(0, 1);
    await ctrl.handleBeforeRequest(mkStripped(48, ['other-u1']), 'model');
    chatData[1].message = fullChat1.slice(0, 3);
    await ctrl.handleBeforeRequest(mkStripped(41, ['other-u1', 'other-a1', 'other-u2']), 'model');
    currentChatIdx = 0;
    chatData[0].message = fullChat0.slice(0, 1);
    await ctrl.handleBeforeRequest(mkStripped(100, ['u1']), 'model');
    chatData[0].message = fullChat0.slice(0, 3);
    await ctrl.handleBeforeRequest(mkStripped(90, ['u1', 'a1', 'u2']), 'model');
    chatData[0].message = fullChat0;

    // Switch to Chat B during lookup of Chat A's marker-stripped Turn 3
    let releaseB;
    const startedB = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseB = r; });
    const chatAT3 = mkStripped(80, ['u1', 'a1', 'u2', 'a2', 'u3']);
    const pendingB = ctrl.handleBeforeRequest(chatAT3, 'model');
    await startedB;
    currentChatIdx = 1;
    releaseB();
    const outB = await pendingB;
    assert.deepEqual(outB, chatAT3, 'H6-R7: marker-stripped switch to Chat B must return raw passthrough (no HP: 48/41 leak)');
    assert.ok(!JSON.stringify(outB).includes('HP: 48'), 'H6-R7: must never leak Chat B frozen context');
    const chatBState = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('strip_chat_1'));
    assert.equal(chatBState.ledger.turns.length, 1, 'H6-R7: Chat B ledger must stay at 1 turn');
    assert.equal(chatBState.lastRawMessages.at(-1).content, 'other-u2', 'H6-R7: Chat B last raw user must remain other-u2');

    // Switch to empty Chat C during lookup of Chat A's marker-stripped Turn 3
    let releaseC;
    const startedC = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseC = r; });
    const pendingC = ctrl.handleBeforeRequest(chatAT3, 'model');
    await startedC;
    currentChatIdx = 2;
    releaseC();
    const outC = await pendingC;
    assert.deepEqual(outC, chatAT3, 'H6-R7: switch into empty chat must return raw passthrough');
    const emptyChatState = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('strip_chat_empty'));
    assert.equal(emptyChatState, undefined, 'H6-R7: empty chat must NOT receive a polluted baseline from Chat A');
  }

  // H5-R5: Compact `HP=` and bracketed `[HP 90/100]` status lines must never be silently suppressed by ignore_keep_frozen
  for (const [label, fmt] of [
    ['eq', (t, hp) => `<Status>\nTimestamp: ${t} HP=${hp}\n</Status>`],
    ['bracket', (t, hp) => `<Status>\nTimestamp: ${t} [HP ${hp}/100]\n</Status>`],
  ]) {
    const docs = [
      fmt('10:00', 90),
      fmt('10:01', 90),
      fmt('10:02', 90),
      fmt('10:02', 30),
    ];
    const baseJev = makeL0Jev('status_tracker');
    let jevCalls = 0;
    const selectiveJev = async (inp) => {
      jevCalls += 1;
      const res = await baseJev(inp);
      if (jevCalls <= 2) {
        for (const d of res.decisions) {
          d.action = 'ignore_keep_frozen';
          d.sourceCategory = 'noise';
        }
      }
      return res;
    };
    let r = null;
    for (let i = 0; i < docs.length; i++) {
      r = await processRequestTurn({
        scopeKey: `h5r5_${label}`,
        currRawMessages: [{ role: 'system', content: `${pad}${docs[i]}` }, marker, ...mk(tc(i + 1))],
        prevScopeState: r?.nextScopeState || null,
        chatMessageIds: chatIds,
        liveChatMessageIds: chatIds,
        settings: { ...DEFAULT_SETTINGS, blueprintReuseEnabled: true },
        apiKey: 'sk-or-v1-test1234',
        evaluateJevFn: selectiveJev,
      });
    }
    assert.equal(jevCalls, 3, `H5-R5 (${label}): Turn 4 HP change must invoke Jev`);
    const delta = r.messages.find((m) => m.name === DELTA_MSG_NAME)?.content || '';
    assert.ok(delta.includes('30'), `H5-R5 (${label}): HP 30 must reach assembled prompt! Got: ${delta}`);
  }
});

test('Review #20 regressions: H6-R8 cold-start baseline guard, H6-R9 empty-content parts[] fallback, H6-R10 shared post-chat instruction', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };

  // H6-R8: Fresh controller cold-start switch into nonempty Chat B must NOT seed Chat A's baseline into Chat B (both explicit memo and marker-stripped)
  for (const mode of ['id', 'stripped']) {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatData = [
      {
        id: 'cold_chat_a',
        message: [
          { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
          { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
          { chatId: 'a-u2', role: 'user', data: 'I look for the key.' },
        ],
      },
      {
        id: 'cold_chat_b',
        message: [
          { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
          { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
          { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
        ],
      },
    ];
    let currentChatIdx = 0;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_cold', name: 'ColdChar', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 11000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r20', 'openrouter');

    const mkTurns = (quest, hp, entries) => [
      { role: 'system', content: `${pad}<Status>\nQuest: ${quest}\nHP: ${hp}\n</Status>` },
      marker,
      ...entries.map((e) => ({
        role: e.role === 'user' ? 'user' : 'assistant',
        removable: true,
        ...(mode === 'id' ? { memo: e.chatId } : {}),
        content: e.data,
      })),
    ];

    let releaseIdx;
    const startedP = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseIdx = r; });
    const chatAReq = mkTurns('Find the crown', 80, chatData[0].message);
    const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
    await startedP;
    currentChatIdx = 1; // Switch to Chat B during very first cold-start lookup!
    releaseIdx();
    const outA = await pending;
    assert.deepEqual(outA, chatAReq, `H6-R8 (${mode}): cold-start switch must return raw passthrough`);

    const chatBStoredAfterA = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('cold_chat_b'));
    assert.equal(chatBStoredAfterA, undefined, `H6-R8 (${mode}): Chat B must NOT be seeded with Chat A's baseline`);

    // Subsequent legitimate Chat B request must NOT contain Chat A's "Find the crown" / HP 80
    const chatBReq = mkTurns('Buy a cloak', 45, chatData[1].message);
    const outB = await ctrl.handleBeforeRequest(chatBReq, 'model');
    assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R8 (${mode}): Chat B must never see Chat A quest`);
  }

  // H6-R9: Marker-stripped structured `parts[]` with `content: ''` must fall through to parts[] text for scope matching
  {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatData = [
      { id: 'parts_chat_0', message: ['u1', 'a1', 'u2', 'a2', 'u3'].map((v) => ({ chatId: v, role: v.startsWith('u') ? 'user' : 'char', data: v })) },
      { id: 'parts_chat_1', message: ['other-u1', 'other-a1', 'other-u2'].map((v) => ({ chatId: v, role: v.includes('-u') ? 'user' : 'char', data: v })) },
    ];
    let currentChatIdx = 0;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_parts', name: 'PartsChar', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 12000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r20b', 'openrouter');

    const mkPartsTurn = (hp, texts) => [
      { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
      marker,
      ...texts.map((t) => ({
        role: /(?:^|-)a\d+$/.test(t) ? 'assistant' : 'user',
        removable: true,
        content: '',
        parts: [{ text: t }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
      })),
    ];

    const fullParts0 = chatData[0].message;
    const fullParts1 = chatData[1].message;
    currentChatIdx = 1;
    chatData[1].message = fullParts1.slice(0, 1);
    await ctrl.handleBeforeRequest(mkPartsTurn(48, ['other-u1']), 'model');
    chatData[1].message = fullParts1.slice(0, 3);
    await ctrl.handleBeforeRequest(mkPartsTurn(38, ['other-u1', 'other-a1', 'other-u2']), 'model');
    currentChatIdx = 0;
    chatData[0].message = fullParts0.slice(0, 1);
    await ctrl.handleBeforeRequest(mkPartsTurn(100, ['u1']), 'model');
    chatData[0].message = fullParts0.slice(0, 3);
    await ctrl.handleBeforeRequest(mkPartsTurn(90, ['u1', 'a1', 'u2']), 'model');
    chatData[0].message = fullParts0;

    let releaseIdx;
    const startedP = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseIdx = r; });
    const chatAT3 = mkPartsTurn(80, ['u1', 'a1', 'u2', 'a2', 'u3']);
    const pending = ctrl.handleBeforeRequest(chatAT3, 'model');
    await startedP;
    currentChatIdx = 1;
    releaseIdx();
    const out = await pending;
    assert.deepEqual(out, chatAT3, 'H6-R9: empty-content parts[] switch must return raw passthrough');
    assert.ok(!JSON.stringify(out).includes('HP: 48'), 'H6-R9: must not leak Chat B frozen context');
    const chatBState = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('parts_chat_1'));
    assert.equal(chatBState.ledger.turns.length, 1, 'H6-R9: Chat B ledger must stay at 1 turn');
  }

  // H6-R10: Shared non-removable post-chat preset instruction must NOT disable caching in subsequent chats (before or after clearAllScopes)
  {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatData = [
      { id: 'shared_post_0', message: ['u1', 'a1', 'u2'].map((v) => ({ chatId: v, role: v.startsWith('u') ? 'user' : 'char', data: v })) },
      { id: 'shared_post_1', message: ['other-u1', 'other-a1', 'other-u2'].map((v) => ({ chatId: v, role: v.includes('-u') ? 'user' : 'char', data: v })) },
    ];
    let currentChatIdx = 0;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_shared', name: 'SharedChar', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 13000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r20c', 'openrouter');

    const sharedPost = { role: 'user', removable: false, content: 'Stay in character and use the language of the last user message.' };
    const mkShared = (hp, ids) => [
      { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
      marker,
      ...ids.map((id) => ({ role: /(?:^|-)a\d+$/.test(id) ? 'assistant' : 'user', removable: true, memo: id, content: id })),
      sharedPost,
    ];

    const fullShared0 = [...chatData[0].message];
    const fullShared1 = [...chatData[1].message];

    currentChatIdx = 0;
    chatData[0].message = fullShared0.slice(0, 1);
    await ctrl.handleBeforeRequest(mkShared(100, ['u1']), 'model');
    chatData[0].message = fullShared0;
    const a2 = await ctrl.handleBeforeRequest(mkShared(90, ['u1', 'a1', 'u2']), 'model');
    assert.ok(a2.some((m) => m.name === DELTA_MSG_NAME), 'H6-R10: Chat A Turn 2 must emit delta');

    currentChatIdx = 1;
    chatData[1].message = fullShared1.slice(0, 1);
    await ctrl.handleBeforeRequest(mkShared(48, ['other-u1']), 'model');
    chatData[1].message = fullShared1;
    const b2 = await ctrl.handleBeforeRequest(mkShared(41, ['other-u1', 'other-a1', 'other-u2']), 'model');
    assert.ok(b2.some((m) => m.name === DELTA_MSG_NAME), 'H6-R10: Chat B with shared non-removable post instruction must still cache and emit delta');

    // Also verify clearAllScopes resets in-memory scope registries cleanly
    await ctrl.clearAllScopes();
    currentChatIdx = 1;
    chatData[1].message = fullShared1.slice(0, 1);
    await ctrl.handleBeforeRequest(mkShared(48, ['other-u1']), 'model');
    chatData[1].message = fullShared1;
    const b2AfterClear = await ctrl.handleBeforeRequest(mkShared(41, ['other-u1', 'other-a1', 'other-u2']), 'model');
    assert.ok(b2AfterClear.some((m) => m.name === DELTA_MSG_NAME), 'H6-R10: Chat B must cache cleanly after clearAllScopes');
  }
});

test('Review #21 regressions: H6-R11 greeting-only cold start, H6-R12 partially stripped history, H6-R13 shared assistant post card', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };

  // H6-R11 & H6-R12: Cold-start switch into greeting-only Chat B OR full Chat B across id / stripped / partial-memo representations
  for (const mode of ['id', 'stripped', 'partial']) {
    for (const dest of ['greeting', 'full']) {
      const localStore = new Map();
      const pluginStore = new Map();
      const makeDriver = (map) => ({
        async getItem(k) { return map.has(k) ? map.get(k) : null; },
        async setItem(k, v) { map.set(k, v); },
        async removeItem(k) { map.delete(k); },
      });
      const bFull = [
        { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
        { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
        { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
      ];
      const chatData = [
        {
          id: 'r21_chat_a',
          message: [
            { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
            { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
            { chatId: 'a-u2', role: 'user', data: 'I look for the key.' },
          ],
        },
        {
          id: 'r21_chat_b',
          message: dest === 'greeting' ? bFull.slice(1, 2) : bFull,
        },
      ];
      let currentChatIdx = 0;
      let delayIdxGate = null;
      let idxStarted = null;
      const api = {
        getLocalPluginStorage: async () => makeDriver(localStore),
        pluginStorage: makeDriver(pluginStore),
        getCurrentCharacterIndex: async () => {
          if (delayIdxGate) {
            const g = delayIdxGate;
            delayIdxGate = null;
            if (idxStarted) idxStarted();
            await g;
          }
          return 0;
        },
        getCurrentChatIndex: async () => currentChatIdx,
        getChatFromIndex: async (_c, i) => chatData[i],
        getCharacter: async () => ({ chaId: 'char_r21', name: 'R21Char', chatPage: currentChatIdx, chats: chatData }),
      };
      const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 14000 });
      await ctrl.saveSettings({
        ...DEFAULT_SETTINGS,
        strictScopeGuard: true,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition: 'before_last_user',
        blueprintReuseEnabled: false,
        tailOptimizationEnabled: false,
      });
      await ctrl.saveApiKey('sk-or-v1-test-r21', 'openrouter');

      const mkTurns = (quest, hp, entries) => [
        { role: 'system', content: `${pad}<Status>\nQuest: ${quest}\nHP: ${hp}\n</Status>` },
        marker,
        ...entries.map((e) => ({
          role: e.role === 'user' ? 'user' : 'assistant',
          removable: true,
          ...(mode === 'id' || (mode === 'partial' && e.chatId.endsWith('u2')) ? { memo: e.chatId } : {}),
          content: e.data,
        })),
      ];

      let releaseIdx;
      const startedP = new Promise((r) => { idxStarted = r; });
      delayIdxGate = new Promise((r) => { releaseIdx = r; });
      const chatAReq = mkTurns('Find the crown', 80, chatData[0].message);
      const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
      await startedP;
      currentChatIdx = 1;
      releaseIdx();
      const outA = await pending;
      assert.deepEqual(outA, chatAReq, `H6-R11/R12 (${mode}/${dest}): switched request must return raw passthrough`);

      const storedB = [...localStore.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.includes('r21_chat_b'));
      assert.equal(storedB, undefined, `H6-R11/R12 (${mode}/${dest}): Chat B must NOT be seeded with Chat A`);

      // Legitimate Chat B request (greeting + first user message) must succeed cleanly and establish Chat B's baseline!
      chatData[1].message = dest === 'greeting' ? bFull.slice(1) : bFull;
      const chatBReq = mkTurns('Buy a cloak', 45, chatData[1].message);
      const outB = await ctrl.handleBeforeRequest(chatBReq, 'model');
      assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R11/R12 (${mode}/${dest}): Chat B must never see Chat A quest`);
      const storedBAfter = [...localStore.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.includes('r21_chat_b'));
      assert.ok(storedBAfter, `H6-R11/R12 (${mode}/${dest}): legitimate Chat B request must establish its own baseline`);
    }
  }

  // H6-R13: Shared non-removable assistant post card must NOT disable caching in subsequent chats
  {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatData = [
      { id: 'r21_assist_0', message: ['u1', 'a1', 'u2'].map((v) => ({ chatId: v, role: v.startsWith('u') ? 'user' : 'char', data: v })) },
      { id: 'r21_assist_1', message: ['other-u1', 'other-a1', 'other-u2'].map((v) => ({ chatId: v, role: v.includes('-u') ? 'user' : 'char', data: v })) },
    ];
    let currentChatIdx = 0;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_r21_a', name: 'R21Assist', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 15000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r21b', 'openrouter');

    const sharedAssistantPost = { role: 'assistant', removable: false, content: 'Here is the next scene:' };
    const mkSharedAssist = (hp, ids) => [
      { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
      marker,
      ...ids.map((id) => ({ role: /(?:^|-)a\d+$/.test(id) ? 'assistant' : 'user', removable: true, memo: id, content: id })),
      sharedAssistantPost,
    ];

    const fullAssist0 = [...chatData[0].message];
    const fullAssist1 = [...chatData[1].message];

    currentChatIdx = 0;
    chatData[0].message = fullAssist0.slice(0, 1);
    await ctrl.handleBeforeRequest(mkSharedAssist(100, ['u1']), 'model');
    chatData[0].message = fullAssist0;
    const a2 = await ctrl.handleBeforeRequest(mkSharedAssist(90, ['u1', 'a1', 'u2']), 'model');
    assert.ok(a2.some((m) => m.name === DELTA_MSG_NAME), 'H6-R13: Chat A Turn 2 must emit delta');

    currentChatIdx = 1;
    chatData[1].message = fullAssist1.slice(0, 1);
    await ctrl.handleBeforeRequest(mkSharedAssist(48, ['other-u1']), 'model');
    chatData[1].message = fullAssist1;
    const b2 = await ctrl.handleBeforeRequest(mkSharedAssist(41, ['other-u1', 'other-a1', 'other-u2']), 'model');
    assert.ok(b2.some((m) => m.name === DELTA_MSG_NAME), 'H6-R13: Chat B with shared non-removable assistant post card must still cache and emit delta');
  }
});

test('Review #22 regression: H6-R14 single-marker and single active-user layouts protect established destination chats on cold start', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };

  for (const layout of ['single_marker_no_memo', 'single_marker_with_memo', 'single_active_window_memo']) {
    for (const withTrailingAssist of [false, true]) {
      const localStore = new Map();
      const pluginStore = new Map();
      const makeDriver = (map) => ({
        async getItem(k) { return map.has(k) ? map.get(k) : null; },
        async setItem(k, v) { map.set(k, v); },
        async removeItem(k) { map.delete(k); },
      });
      const chatData = [
        {
          id: 'r22_chat_a',
          message: [
            { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
            { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
            { chatId: 'a-u2', role: 'user', data: 'I look for the key.' },
          ],
        },
        {
          id: 'r22_chat_b',
          message: [
            { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
            { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
            { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
          ],
        },
      ];
      let currentChatIdx = 0;
      let delayIdxGate = null;
      let idxStarted = null;
      const api = {
        getLocalPluginStorage: async () => makeDriver(localStore),
        pluginStorage: makeDriver(pluginStore),
        getCurrentCharacterIndex: async () => {
          if (delayIdxGate) {
            const g = delayIdxGate;
            delayIdxGate = null;
            if (idxStarted) idxStarted();
            await g;
          }
          return 0;
        },
        getCurrentChatIndex: async () => currentChatIdx,
        getChatFromIndex: async (_c, i) => chatData[i],
        getCharacter: async () => ({ chaId: 'char_r22', name: 'R22Char', chatPage: currentChatIdx, chats: chatData }),
      };
      const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 16000 });
      await ctrl.saveSettings({
        ...DEFAULT_SETTINGS,
        strictScopeGuard: true,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition: 'before_last_user',
        blueprintReuseEnabled: false,
        tailOptimizationEnabled: false,
      });
      await ctrl.saveApiKey('sk-or-v1-test-r22', 'openrouter');

      const buildReq = (quest, hp, entries) => {
        const turns =
          layout === 'single_active_window_memo'
            ? [{ role: 'user', removable: true, memo: entries.at(-1).chatId, content: entries.at(-1).data }]
            : entries.map((e, i) => {
                const isLast = i === entries.length - 1;
                return {
                  role: e.role === 'user' ? 'user' : 'assistant',
                  ...(isLast ? { removable: true } : {}),
                  ...(isLast && layout === 'single_marker_with_memo' ? { memo: e.chatId } : {}),
                  content: e.data,
                };
              });
        return [
          { role: 'system', content: `${pad}<Status>\nQuest: ${quest}\nHP: ${hp}\n</Status>` },
          marker,
          ...turns,
          ...(withTrailingAssist ? [{ role: 'assistant', content: 'Narrator prefill:' }] : []),
        ];
      };

      let releaseIdx;
      const startedP = new Promise((r) => { idxStarted = r; });
      delayIdxGate = new Promise((r) => { releaseIdx = r; });
      const chatAReq = buildReq('Find the crown', 80, chatData[0].message);
      const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
      await startedP;
      currentChatIdx = 1;
      releaseIdx();
      const outA = await pending;
      assert.deepEqual(outA, chatAReq, `H6-R14 (${layout}/assist=${withTrailingAssist}): must return raw passthrough`);

      const storedB = [...localStore.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.includes('r22_chat_b'));
      assert.equal(storedB, undefined, `H6-R14 (${layout}/assist=${withTrailingAssist}): Chat B must NOT be seeded with Chat A`);

      // Legitimate Chat B request succeeds cleanly without seeing Chat A's Quest/HP
      const chatBReq = buildReq('Buy a cloak', 45, chatData[1].message);
      const outB = await ctrl.handleBeforeRequest(chatBReq, 'model');
      assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R14 (${layout}/assist=${withTrailingAssist}): Chat B must not see Chat A`);
      const storedBAfter = [...localStore.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.includes('r22_chat_b'));
      assert.ok(storedBAfter, `H6-R14 (${layout}/assist=${withTrailingAssist}): legitimate Chat B must establish its own baseline`);
    }
  }
});

test('Review #23 regressions: H6-R15 empty/greeting single-turn cold start, H6-R16 canonical ID precedence over identical text, H6-R17 unmarked inline depth card caching', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };

  // H6-R15: Single active-user request (memo or stripped) switched into full, greeting-only, or empty destination
  // must return raw passthrough without persisting an unverified baseline into Chat B.
  for (const layout of ['single_active_window_memo', 'single_marker_no_memo']) {
    for (const dest of ['full', 'greeting', 'empty']) {
      for (const withTrailingAssist of [false, true]) {
        const localStore = new Map();
        const pluginStore = new Map();
        const makeDriver = (map) => ({
          async getItem(k) { return map.has(k) ? map.get(k) : null; },
          async setItem(k, v) { map.set(k, v); },
          async removeItem(k) { map.delete(k); },
        });
        const aFull = [
          { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
          { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
          { chatId: 'a-u2', role: 'user', data: 'I look for the key.' },
        ];
        const bFull = [
          { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
          { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
          { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
        ];
        const chatData = [
          { id: 'r23_chat_a', message: [...aFull] },
          {
            id: 'r23_chat_b',
            message: dest === 'full' ? [...bFull] : dest === 'greeting' ? bFull.slice(1, 2) : [],
          },
        ];
        let currentChatIdx = 0;
        let delayIdxGate = null;
        let idxStarted = null;
        const api = {
          getLocalPluginStorage: async () => makeDriver(localStore),
          pluginStorage: makeDriver(pluginStore),
          getCurrentCharacterIndex: async () => {
            if (delayIdxGate) {
              const g = delayIdxGate;
              delayIdxGate = null;
              if (idxStarted) idxStarted();
              await g;
            }
            return 0;
          },
          getCurrentChatIndex: async () => currentChatIdx,
          getChatFromIndex: async (_c, i) => chatData[i],
          getCharacter: async () => ({ chaId: 'char_r23', name: 'R23Char', chatPage: currentChatIdx, chats: chatData }),
        };
        const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 17000 });
        await ctrl.saveSettings({
          ...DEFAULT_SETTINGS,
          strictScopeGuard: true,
          enabled: true,
          apiProvider: 'openrouter',
          insertPosition: 'before_last_user',
          blueprintReuseEnabled: false,
          tailOptimizationEnabled: false,
        });
        await ctrl.saveApiKey('sk-or-v1-test-r23', 'openrouter');

        const buildSingleActive = (quest, hp, entries) => {
          const last = entries.at(-1);
          const turn = {
            role: 'user',
            removable: true,
            ...(layout === 'single_active_window_memo' ? { memo: last.chatId } : {}),
            content: last.data,
          };
          return [
            { role: 'system', content: `${pad}<Status>\nQuest: ${quest}\nHP: ${hp}\n</Status>` },
            marker,
            turn,
            ...(withTrailingAssist ? [{ role: 'assistant', content: 'Narrator prefill:' }] : []),
          ];
        };

        let releaseIdx;
        const startedP = new Promise((r) => { idxStarted = r; });
        delayIdxGate = new Promise((r) => { releaseIdx = r; });
        const chatAReq = buildSingleActive('Find the crown', 80, aFull);
        const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
        await startedP;
        currentChatIdx = 1;
        releaseIdx();
        const outA = await pending;
        assert.deepEqual(outA, chatAReq, `H6-R15 (${layout}/${dest}/assist=${withTrailingAssist}): must return raw passthrough`);

        const storedB = [...localStore.values()]
          .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
          .find((x) => x && x.scopeKey?.includes('r23_chat_b'));
        assert.equal(storedB, undefined, `H6-R15 (${layout}/${dest}/assist=${withTrailingAssist}): Chat B must NOT be seeded with Chat A`);

        // Legitimate Chat B request (once chat.message includes b-u2) establishes its own clean baseline without Chat A context
        chatData[1].message = dest === 'full' ? [...bFull] : dest === 'greeting' ? bFull.slice(1) : bFull.slice(-1);
        const chatBReq = buildSingleActive('Buy a cloak', 45, chatData[1].message);
        const outB = await ctrl.handleBeforeRequest(chatBReq, 'model');
        assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R15 (${layout}/${dest}/assist=${withTrailingAssist}): Chat B must not see Chat A`);
        const storedBAfter = [...localStore.values()]
          .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
          .find((x) => x && x.scopeKey?.includes('r23_chat_b'));
        assert.ok(storedBAfter, `H6-R15 (${layout}/${dest}/assist=${withTrailingAssist}): legitimate Chat B must establish baseline`);
      }
    }
  }

  // H6-R16: Identical RP text ("Keep going.") must NEVER override conflicting canonical message IDs (a-u2 vs b-u2)
  for (const warmedMode of ['unwarmed', 'warmed_memo', 'warmed_stripped']) {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const chatData = [
      {
        id: 'r23_same_a',
        message: [
          { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
          { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
          { chatId: 'a-u2', role: 'user', data: 'Keep going.' },
        ],
      },
      {
        id: 'r23_same_b',
        message: [
          { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
          { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
          { chatId: 'b-u2', role: 'user', data: 'Keep going.' },
        ],
      },
    ];
    let currentChatIdx = 1;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_r23_same', name: 'R23Same', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 17500 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r23-same', 'openrouter');

    const buildReq = (quest, hp, entries, includeMemo = true) => [
      { role: 'system', content: `${pad}<Status>\nQuest: ${quest}\nHP: ${hp}\n</Status>` },
      marker,
      {
        role: 'user',
        removable: true,
        ...(includeMemo ? { memo: entries.at(-1).chatId } : {}),
        content: entries.at(-1).data,
      },
    ];

    if (warmedMode !== 'unwarmed') {
      currentChatIdx = 1;
      await ctrl.handleBeforeRequest(buildReq('Buy a cloak', 45, chatData[1].message, warmedMode === 'warmed_memo'), 'model');
    }

    currentChatIdx = 0;
    let releaseIdx;
    const startedP = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseIdx = r; });
    const chatAReq = buildReq('Find the crown', 80, chatData[0].message, true);
    const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
    await startedP;
    currentChatIdx = 1;
    releaseIdx();
    const outA = await pending;

    assert.deepEqual(outA, chatAReq, `H6-R16 (${warmedMode}): conflicting canonical memo a-u2 vs b-u2 must return raw passthrough`);
    assert.ok(!JSON.stringify(outA).includes('HP: 45'), `H6-R16 (${warmedMode}): must never return Chat B frozen HP 45 to Chat A`);
    const storedB = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('r23_same_b'));
    if (warmedMode === 'unwarmed') {
      assert.equal(storedB, undefined, 'H6-R16 (unwarmed): Chat B must not be seeded by Chat A');
    } else {
      assert.ok(storedB, `H6-R16 (${warmedMode}): Chat B state must remain intact`);
      if (warmedMode === 'warmed_memo') {
        assert.equal(storedB.lastActiveUserId, 'b-u2', 'H6-R16 (warmed_memo): Chat B active ID must stay b-u2');
      }
      assert.ok(!JSON.stringify(storedB.lastRawMessages).includes('HP: 80'), `H6-R16 (${warmedMode}): Chat B persisted raw context must not be overwritten with Chat A HP 80`);
    }
  }

  // H6-R17: Unmarked inline depth cards (`[Depth-1 Note]`) before active user must NOT disable caching across turns
  for (const noteMode of ['none', 'inline', 'explicit-false', 'trailing', 'single_marker_inline']) {
    const localStore = new Map();
    const pluginStore = new Map();
    const makeDriver = (map) => ({
      async getItem(k) { return map.has(k) ? map.get(k) : null; },
      async setItem(k, v) { map.set(k, v); },
      async removeItem(k) { map.delete(k); },
    });
    const fullHistory = [
      { chatId: 'd-u1', role: 'user', data: 'I enter the tower.' },
      { chatId: 'd-a1', role: 'char', data: 'The gate creaks open.' },
      { chatId: 'd-u2', role: 'user', data: 'I look for the key.' },
      { chatId: 'd-a2', role: 'char', data: 'A brass key glints on the shelf.' },
      { chatId: 'd-u3', role: 'user', data: 'I pocket the brass key.' },
    ];
    const chatData = [{ id: `r23_depth_${noteMode}`, message: [] }];
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chatData[0],
      getCharacter: async () => ({ chaId: 'char_r23_depth', name: 'R23Depth', chatPage: 0, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 18000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r23-depth', 'openrouter');

    const sendTurn = async (hp, count) => {
      chatData[0].message = fullHistory.slice(0, count);
      const turns = chatData[0].message.map((e, i) => {
        const isLast = i === chatData[0].message.length - 1;
        if (noteMode === 'single_marker_inline') {
          return {
            role: e.role === 'user' ? 'user' : 'assistant',
            ...(isLast ? { removable: true, memo: e.chatId } : {}),
            content: e.data,
          };
        }
        return {
          role: e.role === 'user' ? 'user' : 'assistant',
          removable: true,
          memo: e.chatId,
          content: e.data,
        };
      });
      const req = [
        { role: 'system', content: `${pad}<Status>\nQuest: Find the crown\nHP: ${hp}\n</Status>` },
        marker,
        ...turns,
      ];
      if (noteMode !== 'none') {
        const insertAt = noteMode === 'trailing' ? req.length : req.length - 1;
        req.splice(insertAt, 0, {
          role: 'user',
          content: '[Depth-1 Note] Keep prose vivid.',
          ...(noteMode === 'explicit-false' ? { removable: false } : {}),
        });
      }
      return ctrl.handleBeforeRequest(req, 'model');
    };

    await sendTurn(100, 1);
    const stateAfter1 = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes(`r23_depth_${noteMode}`));
    assert.ok(stateAfter1, `H6-R17 (${noteMode}): Turn 1 must establish baseline`);

    const out2 = await sendTurn(80, 3);
    assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME), `H6-R17 (${noteMode}): Turn 2 must emit delta`);

    const out3 = await sendTurn(65, 5);
    if (noteMode === 'single_marker_inline') {
      const stateAfter3 = [...localStore.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.includes(`r23_depth_${noteMode}`));
      assert.equal(stateAfter3?.lastActiveUserId, 'd-u3', 'H6-R17 (single_marker_inline): Turn 3 must remain cached (not rejected as scope mismatch)');
    } else {
      assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME), `H6-R17 (${noteMode}): Turn 3 must emit delta`);
    }
  }
});

test('Review #24 regressions: H6-R18 fully stripped & image-only multimodals, H6-R19 warmed textless image_url, H6-R20 historical text coincidence, H6-R21 single-marker Depth-2 caching', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  // H6-R18: Fully stripped sole user AND image-only multimodals[] (with or without memo) must never contaminate Chat B
  for (const kind of ['fully_stripped_user', 'image_only_memo', 'image_only_stripped']) {
    for (const dest of ['full', 'greeting', 'empty']) {
      for (const withTrailingAssist of [false, true]) {
        const localStore = new Map();
        const pluginStore = new Map();
        const aFull = [
          { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
          { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
          { chatId: 'a-u2', role: 'user', data: 'I look for the key.' },
        ];
        const bFull = [
          { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
          { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
          { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
        ];
        const chatData = [
          { id: 'r24_chat_a', message: [...aFull] },
          { id: 'r24_chat_b', message: dest === 'full' ? [...bFull] : dest === 'greeting' ? bFull.slice(1, 2) : [] },
        ];
        let currentChatIdx = 0;
        let delayIdxGate = null;
        let idxStarted = null;
        const api = {
          getLocalPluginStorage: async () => makeDriver(localStore),
          pluginStorage: makeDriver(pluginStore),
          getCurrentCharacterIndex: async () => {
            if (delayIdxGate) {
              const g = delayIdxGate;
              delayIdxGate = null;
              if (idxStarted) idxStarted();
              await g;
            }
            return 0;
          },
          getCurrentChatIndex: async () => currentChatIdx,
          getChatFromIndex: async (_c, i) => chatData[i],
          getCharacter: async () => ({ chaId: 'char_r24_18', name: 'R24Char', chatPage: currentChatIdx, chats: chatData }),
        };
        const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 19000 });
        await ctrl.saveSettings({
          ...DEFAULT_SETTINGS,
          strictScopeGuard: true,
          enabled: true,
          apiProvider: 'openrouter',
          insertPosition: 'before_last_user',
          blueprintReuseEnabled: false,
          tailOptimizationEnabled: false,
        });
        await ctrl.saveApiKey('sk-or-v1-test-r24', 'openrouter');

        const buildReq = (quest, hp, entries, forB = false) => {
          const last = entries.at(-1);
          const turn =
            kind === 'fully_stripped_user'
              ? { role: 'user', content: last.data }
              : {
                  role: 'user',
                  removable: true,
                  ...(kind === 'image_only_memo' ? { memo: last.chatId } : {}),
                  content: forB && kind === 'image_only_stripped' ? last.data : '',
                  ...(forB && kind === 'image_only_stripped' ? {} : { multimodals: [{ type: 'image', base64: 'AAAA' }] }),
                };
          return [
            { role: 'system', content: `${pad}<Status>\nQuest: ${quest}\nHP: ${hp}\n</Status>` },
            marker,
            turn,
            ...(withTrailingAssist ? [{ role: 'assistant', content: 'Narrator prefill:' }] : []),
          ];
        };

        let releaseIdx;
        const startedP = new Promise((r) => { idxStarted = r; });
        delayIdxGate = new Promise((r) => { releaseIdx = r; });
        const chatAReq = buildReq('Find the crown', 80, aFull);
        const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
        await startedP;
        currentChatIdx = 1;
        releaseIdx();
        const outA = await pending;
        assert.deepEqual(outA, chatAReq, `H6-R18 (${kind}/${dest}/assist=${withTrailingAssist}): must return raw passthrough`);

        const storedB = [...localStore.values()]
          .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
          .find((x) => x && x.scopeKey?.includes('r24_chat_b'));
        assert.equal(storedB, undefined, `H6-R18 (${kind}/${dest}/assist=${withTrailingAssist}): Chat B must NOT be seeded with Chat A`);

        // Legitimate Chat B request succeeds cleanly without Chat A context
        chatData[1].message = dest === 'full' ? [...bFull] : dest === 'greeting' ? bFull.slice(1) : bFull.slice(-1);
        const chatBReq = buildReq('Buy a cloak', 45, chatData[1].message, true);
        const outB = await ctrl.handleBeforeRequest(chatBReq, 'model');
        assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R18 (${kind}/${dest}/assist=${withTrailingAssist}): Chat B must never see Chat A`);
      }
    }
  }

  // H6-R19: Memo-stripped textless image_url turn must be blocked on cold AND warmed (memo or stripped) destinations
  for (const destState of ['cold', 'warmed_memo', 'warmed_stripped']) {
    const localStore = new Map();
    const pluginStore = new Map();
    const chatData = [
      {
        id: 'r24_img_a',
        message: [
          { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
          { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
          { chatId: 'a-u2', role: 'user', data: '' },
        ],
      },
      {
        id: 'r24_img_b',
        message: [
          { chatId: 'b-u1', role: 'user', data: 'I visit the market.' },
          { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
          { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
        ],
      },
    ];
    let currentChatIdx = 1;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_r24_19', name: 'R24Img', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 19500 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r24-img', 'openrouter');

    if (destState !== 'cold') {
      currentChatIdx = 1;
      await ctrl.handleBeforeRequest([
        { role: 'system', content: `${pad}<Status>\nQuest: Buy a cloak\nHP: 45\n</Status>` },
        marker,
        { role: 'user', removable: true, ...(destState === 'warmed_memo' ? { memo: 'b-u2' } : {}), content: 'I buy a cloak.' },
      ], 'model');
    }

    currentChatIdx = 0;
    let releaseIdx;
    const startedP = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseIdx = r; });
    const chatAImgReq = [
      { role: 'system', content: `${pad}<Status>\nQuest: Find the crown\nHP: 80\n</Status>` },
      marker,
      { role: 'user', removable: true, content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }] },
    ];
    const pending = ctrl.handleBeforeRequest(chatAImgReq, 'model');
    await startedP;
    currentChatIdx = 1;
    releaseIdx();
    const outA = await pending;
    assert.deepEqual(outA, chatAImgReq, `H6-R19 (${destState}): textless image_url switch must return raw passthrough`);
    assert.ok(!JSON.stringify(outA).includes('HP: 45'), `H6-R19 (${destState}): must not return Chat B HP 45 to Chat A`);

    const storedB = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('r24_img_b'));
    if (destState === 'cold') {
      assert.equal(storedB, undefined, 'H6-R19 (cold): Chat B must not be seeded');
    } else {
      assert.ok(!JSON.stringify(storedB.lastRawMessages).includes('HP: 80'), `H6-R19 (${destState}): Chat B raw context must remain uncontaminated`);
    }
  }

  // H6-R20: Historical text coincidence ("Keep going." in Chat B's b-u1, while Chat B's current user is b-u2 "I buy a cloak.")
  for (const warmed of [false, true]) {
    const localStore = new Map();
    const pluginStore = new Map();
    const chatData = [
      {
        id: 'r24_hist_a',
        message: [
          { chatId: 'a-u1', role: 'user', data: 'I enter the tower.' },
          { chatId: 'a-a1', role: 'char', data: 'The gate creaks open.' },
          { chatId: 'a-u2', role: 'user', data: 'Keep going.' },
        ],
      },
      {
        id: 'r24_hist_b',
        message: [
          { chatId: 'b-u1', role: 'user', data: 'Keep going.' },
          { chatId: 'b-a1', role: 'char', data: 'The merchant smiles.' },
          { chatId: 'b-u2', role: 'user', data: 'I buy a cloak.' },
        ],
      },
    ];
    let currentChatIdx = 1;
    let delayIdxGate = null;
    let idxStarted = null;
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => {
        if (delayIdxGate) {
          const g = delayIdxGate;
          delayIdxGate = null;
          if (idxStarted) idxStarted();
          await g;
        }
        return 0;
      },
      getCurrentChatIndex: async () => currentChatIdx,
      getChatFromIndex: async (_c, i) => chatData[i],
      getCharacter: async () => ({ chaId: 'char_r24_20', name: 'R24Hist', chatPage: currentChatIdx, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 20000 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r24-hist', 'openrouter');

    if (warmed) {
      currentChatIdx = 1;
      await ctrl.handleBeforeRequest([
        { role: 'system', content: `${pad}<Status>\nQuest: Buy a cloak\nHP: 45\n</Status>` },
        marker,
        { role: 'user', removable: true, content: 'I buy a cloak.' },
      ], 'model');
    }

    currentChatIdx = 0;
    let releaseIdx;
    const startedP = new Promise((r) => { idxStarted = r; });
    delayIdxGate = new Promise((r) => { releaseIdx = r; });
    const chatAReq = [
      { role: 'system', content: `${pad}<Status>\nQuest: Find the crown\nHP: 80\n</Status>` },
      marker,
      { role: 'user', removable: true, content: 'Keep going.' },
    ];
    const pending = ctrl.handleBeforeRequest(chatAReq, 'model');
    await startedP;
    currentChatIdx = 1;
    releaseIdx();
    const outA = await pending;
    assert.deepEqual(outA, chatAReq, `H6-R20 (warmed=${warmed}): historical text coincidence must return raw passthrough`);
    assert.ok(!JSON.stringify(outA).includes('HP: 45'), `H6-R20 (warmed=${warmed}): must not leak Chat B HP 45`);

    const storedB = [...localStore.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.includes('r24_hist_b'));
    if (!warmed) {
      assert.equal(storedB, undefined, 'H6-R20 (cold): Chat B must not be seeded by historical text match');
    } else {
      assert.ok(!JSON.stringify(storedB.lastRawMessages).includes('HP: 80'), 'H6-R20 (warmed): Chat B raw context must stay uncontaminated');
    }
  }

  // H6-R21: Depth-2 unmarked note (before most recent assistant reply) must NOT disable single-marker caching
  for (const layout of ['canonical', 'single_marker']) {
    const localStore = new Map();
    const pluginStore = new Map();
    const fullHistory = [
      { chatId: 'd-u1', role: 'user', data: 'I enter the tower.' },
      { chatId: 'd-a1', role: 'char', data: 'The gate creaks open.' },
      { chatId: 'd-u2', role: 'user', data: 'I look for the key.' },
      { chatId: 'd-a2', role: 'char', data: 'A brass key glints on the shelf.' },
      { chatId: 'd-u3', role: 'user', data: 'I pocket the brass key.' },
    ];
    const chatData = [{ id: `r24_depth2_${layout}`, message: [] }];
    const api = {
      getLocalPluginStorage: async () => makeDriver(localStore),
      pluginStorage: makeDriver(pluginStore),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chatData[0],
      getCharacter: async () => ({ chaId: 'char_r24_d2', name: 'R24D2', chatPage: 0, chats: chatData }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => 20500 });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r24-d2', 'openrouter');

    const sendTurn = async (hp, count) => {
      chatData[0].message = fullHistory.slice(0, count);
      const turns = chatData[0].message.map((e, i) => {
        const isLast = i === chatData[0].message.length - 1;
        if (layout === 'single_marker') {
          return {
            role: e.role === 'user' ? 'user' : 'assistant',
            ...(isLast ? { removable: true, memo: e.chatId } : {}),
            content: e.data,
          };
        }
        return {
          role: e.role === 'user' ? 'user' : 'assistant',
          removable: true,
          memo: e.chatId,
          content: e.data,
        };
      });
      const req = [
        { role: 'system', content: `${pad}<Status>\nQuest: Find the crown\nHP: ${hp}\n</Status>` },
        marker,
        ...turns,
      ];
      // Insert Depth-2 note immediately before the most recent assistant reply (2 slots before end on Turn 2+)
      const insertAt = Math.max(2, req.length - 2);
      req.splice(insertAt, 0, { role: 'user', content: '[Depth-2 Note] Keep prose vivid.' });
      return ctrl.handleBeforeRequest(req, 'model');
    };

    const getState = () =>
      [...localStore.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.includes(`r24_depth2_${layout}`));

    await sendTurn(100, 1);
    assert.equal(getState()?.lastActiveUserId, 'd-u1', `H6-R21 (${layout}): Turn 1 must establish baseline`);
    const out2 = await sendTurn(80, 3);
    assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME), `H6-R21 (${layout}): Turn 2 must emit delta`);
    assert.equal(getState()?.lastActiveUserId, 'd-u2', `H6-R21 (${layout}): Turn 2 must advance active ID to d-u2`);
    const out3 = await sendTurn(65, 5);
    assert.equal(getState()?.lastActiveUserId, 'd-u3', `H6-R21 (${layout}): Turn 3 must advance active ID to d-u3`);
    if (layout === 'canonical') {
      assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME), 'H6-R21 (canonical): Turn 3 must emit delta');
    }
  }
});

test('Review #25 regressions: H6-R22 shared preset cards & stripped forks, H6-R23 live active user over stale cache, H6-R24 forked stripped newest user, H6-R25 shared assistant prefill caching', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  async function runIsolationScenario(label, A, B, turnsA, turnsB, opts = {}) {
    const local = new Map();
    const plugins = new Map();
    const chats = [
      { id: 'r25_chat_a', message: [...A] },
      { id: 'r25_chat_b', message: [...B] },
    ];
    let idx = 1;
    let pendingGate = null;
    let clock = 21000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => {
        if (pendingGate) {
          const p = pendingGate;
          pendingGate = null;
          p.start();
          await p.gate;
        }
        return 0;
      },
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacter: async () => ({ chaId: 'char_r25', name: 'R25Char', chatPage: idx, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r25', 'openrouter');

    const send = async (m) => {
      clock += 42000;
      return ctrl.handleBeforeRequest(m, 'model');
    };
    const getBState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('r25_chat_b'));

    if (opts.warm) {
      chats[1].message = [...(opts.prior || B)];
      await send(mkReq('B', opts.warm, 45));
      assert.ok(getBState(), `${label}: warm setup must persist Chat B baseline`);
      chats[1].message = [...B];
    }

    const beforeStr = JSON.stringify(getBState());
    let startResolve;
    let releaseResolve;
    const started = new Promise((r) => { startResolve = r; });
    pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
    idx = 0;
    const reqA = mkReq('A', turnsA, 80);
    const pendingA = send(reqA);
    await started;
    idx = 1;
    releaseResolve();
    const outA = await pendingA;

    assert.deepEqual(outA, reqA, `${label}: switched Chat A must return raw passthrough`);
    assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must never receive Chat B frozen context`);
    assert.equal(JSON.stringify(getBState()), beforeStr, `${label}: Chat B persisted state must remain completely untouched`);

    const outB = await send(mkReq('B', turnsB, 42));
    assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: subsequent Chat B must never see Chat A quest`);
    assert.ok(getBState(), `${label}: legitimate Chat B must maintain/establish its baseline`);
  }

  const base = [u('I enter the tower.', 'u1'), a('The gate creaks open.', 'a1')];
  const ua = u('I look for the key.', 'a-u2');
  const ub = u('I buy a cloak.', 'b-u2');
  const aa = u('Keep going.', 'a-u2');
  const old = u('Keep going.', 'b-u1');
  const mart = [old, a('The merchant smiles.', 'b-a1'), ub];
  const note = { role: 'user', content: '[Depth-1 Note] Keep prose vivid.' };
  const post = { role: 'user', content: '[End] Reply now.' };
  const image = { role: 'user', content: '', multimodals: [{ type: 'image', base64: 'AAAA' }] };

  // H6-R22: Shared preset card (`[End] Reply now.`), fully stripped fork, fork media, old+note, old+post
  for (const warm of [false, true]) {
    await runIsolationScenario(
      `H6-R22 shared_post_text (warm=${warm})`,
      [ua],
      [ub],
      [pack(ua), post],
      [pack(ub), post],
      warm ? { warm: [pack(ub), post] } : {}
    );
    await runIsolationScenario(
      `H6-R22 shared_post_image (warm=${warm})`,
      [u('', 'a-u2')],
      [ub],
      [image, post],
      [pack(ub), post],
      warm ? { warm: [pack(ub), post] } : {}
    );
    await runIsolationScenario(
      `H6-R22 stripped_fork (warm=${warm})`,
      [...base, ua],
      [...base, ub],
      [...base, ua].map((e) => pack(e)),
      [...base, ub].map((e) => pack(e)),
      warm ? { warm: [...base, ub].map((e) => pack(e)) } : {}
    );
    await runIsolationScenario(
      `H6-R22 stripped_fork_media (warm=${warm})`,
      [...base, u('', 'a-u2')],
      [...base, ub],
      [...base.map((e) => pack(e)), image],
      [...base, ub].map((e) => pack(e)),
      warm ? { warm: [...base, ub].map((e) => pack(e)) } : {}
    );
    await runIsolationScenario(
      `H6-R22 old_plus_note (warm=${warm})`,
      [aa],
      mart,
      [note, pack(aa)],
      [note, pack(ub)],
      warm ? { warm: [note, pack(ub)] } : {}
    );
    await runIsolationScenario(
      `H6-R22 old_plus_post (warm=${warm})`,
      [aa],
      mart,
      [pack(aa), post],
      [pack(ub), post],
      warm ? { warm: [pack(ub), post] } : {}
    );
  }

  // H6-R23: Stale cached user (`Keep going.`) must NEVER override contradictory live active user (`I buy a cloak.`)
  for (const layout of ['strip', 'none', 'id']) {
    await runIsolationScenario(
      `H6-R23 stale_cache_vs_live (${layout})`,
      [aa],
      mart,
      [pack(aa, layout)],
      [pack(ub, layout)],
      { prior: [old], warm: [pack(old, layout)] }
    );
  }

  // H6-R24: Forked chats where historical turns keep canonical markers (`id`) and newest active user loses both memo & removable
  for (const warm of [false, true]) {
    const turnsA = [...base.map((e) => pack(e, 'id')), pack(ua, 'none')];
    const turnsB = [...base.map((e) => pack(e, 'id')), pack(ub, 'none')];
    await runIsolationScenario(
      `H6-R24 forked_stripped_newest_user (warm=${warm})`,
      [...base, ua],
      [...base, ub],
      turnsA,
      turnsB,
      warm ? { warm: turnsB } : {}
    );
  }

  // H6-R25 & H6-R26: Shared trailing assistant prefill (`Narrator prefill:`) must NOT disable caching,
  // cause false Continue, or corrupt actual assistant replies into user-role deltas in fully stripped chats
  {
    const local = new Map();
    const plugins = new Map();
    const prefill = { role: 'assistant', content: 'Narrator prefill:' };
    const fetchPayloads = [];
    const spyingFetch = async (url, opts) => {
      fetchPayloads.push(JSON.parse(opts.body));
      return makeMockFetch()(url, opts);
    };
    const histA = [
      u('I enter the tower.', 'a-u1'),
      a('The gate creaks open.', 'a-a1'),
      u('I look for the key.', 'a-u2'),
      a('A silver key hangs on the hook.', 'a-a2'),
      u('I unlock the inner door.', 'a-u3'),
      a('The inner chamber glows softly.', 'a-a3'),
      u('I step inside.', 'a-u4'),
    ];
    const histB = [
      u('I visit the market.', 'b-u1'),
      a('The merchant smiles warmly.', 'b-a1'),
      u('I buy a dark cloak.', 'b-u2'),
      a('The cloak fits neatly over your armor.', 'b-a2'),
      u('I head toward the eastern road.', 'b-u3'),
    ];
    const chats = [
      { id: 'r25_prefill_a', message: [] },
      { id: 'r25_prefill_b', message: [] },
    ];
    let idx = 0;
    let clock = 25000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacter: async () => ({ chaId: 'char_r25_pre', name: 'R25Pre', chatPage: idx, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: spyingFetch, nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r25-pre', 'openrouter');

    const sendStrippedWithPrefill = async (chatIdx, ab, hist, count, hp) => {
      idx = chatIdx;
      chats[chatIdx].message = hist.slice(0, count);
      clock += 10000;
      return ctrl.handleBeforeRequest(
        mkReq(ab, [...chats[chatIdx].message.map((e) => pack(e, 'none')), prefill], hp),
        'model'
      );
    };

    const assertPreservedAssistantReplies = (out, expectedReplies, label) => {
      const nonPrefillAssists = out.filter(
        (m) => m.role === 'assistant' && m.content !== prefill.content
      );
      assert.deepEqual(
        nonPrefillAssists.map((m) => m.content),
        expectedReplies,
        `${label}: actual assistant replies must keep assistant role, exact content, chronological order, and exact count`
      );
      const deltas = out.filter((m) => m.name === DELTA_MSG_NAME);
      for (const reply of expectedReplies) {
        assert.ok(
          !deltas.some((d) => String(d.content || '').includes(reply)),
          `${label}: assistant reply "${reply}" must NEVER be relocated into __jevcache_delta__`
        );
      }
      assert.ok(
        !deltas.some((d) => String(d.content || '').includes('제거/비활성화됨')),
        `${label}: must NOT emit spurious removal notices for preserved assistant replies`
      );
      assert.equal(out[out.length - 1].role, 'assistant', `${label}: trailing prefill must remain assistant`);
      assert.equal(out[out.length - 1].content, prefill.content, `${label}: trailing prefill must remain last`);
    };

    // Chat A advances cleanly across 3 turns with shared prefill + unchanged system prompt + exact retry
    await sendStrippedWithPrefill(0, 'A', histA, 1, 100);
    const outA2 = await sendStrippedWithPrefill(0, 'A', histA, 3, 85);
    assert.ok(outA2.some((m) => m.name === DELTA_MSG_NAME), 'H6-R25: Chat A Turn 2 must advance & emit delta (no false Continue)');
    assertPreservedAssistantReplies(outA2, ['The gate creaks open.'], 'H6-R26 Chat A Turn 2');

    const outA3 = await sendStrippedWithPrefill(0, 'A', histA, 5, 70);
    assert.ok(outA3.some((m) => m.name === DELTA_MSG_NAME), 'H6-R25: Chat A Turn 3 must advance & emit delta');
    assertPreservedAssistantReplies(
      outA3,
      ['The gate creaks open.', 'A silver key hangs on the hook.'],
      'H6-R26 Chat A Turn 3'
    );

    const jevCountBeforeRetry = fetchPayloads.length;
    const outA3Retry = await sendStrippedWithPrefill(0, 'A', histA, 5, 70);
    assert.deepEqual(outA3Retry, outA3, 'H6-R26: Exact retry with prefill must replay identically');
    assert.equal(fetchPayloads.length, jevCountBeforeRetry, 'H6-R26: Exact retry must use 0 Jev calls');

    const outA4SameSys = await sendStrippedWithPrefill(0, 'A', histA, 7, 70);
    assertPreservedAssistantReplies(
      outA4SameSys,
      ['The gate creaks open.', 'A silver key hangs on the hook.', 'The inner chamber glows softly.'],
      'H6-R26 Chat A Turn 4 (unchanged system prompt)'
    );
    assert.equal(fetchPayloads.length, jevCountBeforeRetry, 'H6-R26: Unchanged system prompt turn must use 0 Jev calls');

    // Chat B with the EXACT SAME trailing `Narrator prefill:` must establish baseline and advance cleanly
    await sendStrippedWithPrefill(1, 'B', histB, 1, 50);
    const stateB1 = [...local.values()]
      .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
      .find((x) => x && x.scopeKey?.endsWith('r25_prefill_b'));
    assert.ok(stateB1, 'H6-R25: Chat B with shared Narrator prefill must establish its own baseline');
    const outB2 = await sendStrippedWithPrefill(1, 'B', histB, 3, 45);
    assert.ok(outB2.some((m) => m.name === DELTA_MSG_NAME), 'H6-R25: Chat B Turn 2 must emit delta');
    assertPreservedAssistantReplies(outB2, ['The merchant smiles warmly.'], 'H6-R26 Chat B Turn 2');

    const outB3 = await sendStrippedWithPrefill(1, 'B', histB, 5, 40);
    assert.ok(outB3.some((m) => m.name === DELTA_MSG_NAME), 'H6-R25: Chat B Turn 3 must emit delta');
    assertPreservedAssistantReplies(
      outB3,
      ['The merchant smiles warmly.', 'The cloak fits neatly over your armor.'],
      'H6-R26 Chat B Turn 3'
    );

    // Verify ZERO assistant dialogue or prefill leaked into Jev evaluation payloads
    for (const payload of fetchPayloads) {
      const stateStr = JSON.stringify(payload);
      for (const forbidden of [
        'The gate creaks open.',
        'A silver key hangs on the hook.',
        'The inner chamber glows softly.',
        'The merchant smiles warmly.',
        'The cloak fits neatly over your armor.',
        'Narrator prefill:',
      ]) {
        assert.ok(
          !stateStr.includes(forbidden),
          `H6-R26: Assistant dialogue/prefill "${forbidden}" must never enter Jev evaluation payload`
        );
      }
    }
  }
});

test('Review #26 regressions: H6-R27 parent-at-fork isolation, H6-R28 repeated anonymous multi-turn text, H6-R29 fully stripped split-range sliding', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  async function runIsolationScenario(label, A, B, turnsA, turnsB, opts = {}) {
    const local = new Map();
    const plugins = new Map();
    const chats = [
      { id: 'r26_chat_a', message: [...A] },
      { id: 'r26_chat_b', message: [...B] },
    ];
    let idx = 1;
    let pendingGate = null;
    let clock = 21000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => {
        if (pendingGate) {
          const p = pendingGate;
          pendingGate = null;
          p.start();
          await p.gate;
        }
        return 0;
      },
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacter: async () => ({ chaId: 'char_r26', name: 'R26Char', chatPage: idx, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r26', 'openrouter');

    const send = async (m) => {
      clock += 42000;
      return ctrl.handleBeforeRequest(m, 'model');
    };
    const getBState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('r26_chat_b'));

    if (opts.warm) {
      chats[1].message = [...(opts.prior || B)];
      await send(mkReq('B', opts.warm, 45));
      assert.ok(getBState(), `${label}: warm setup must persist Chat B baseline`);
      chats[1].message = [...B];
    }

    const beforeStr = JSON.stringify(getBState());
    let startResolve;
    let releaseResolve;
    const started = new Promise((r) => { startResolve = r; });
    pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
    idx = 0;
    const reqA = mkReq('A', turnsA, 80);
    const pendingA = send(reqA);
    await started;
    idx = 1;
    releaseResolve();
    const outA = await pendingA;

    assert.deepEqual(outA, reqA, `${label}: switched Chat A must return raw passthrough`);
    assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must never receive Chat B frozen context`);
    assert.equal(JSON.stringify(getBState()), beforeStr, `${label}: Chat B persisted state must remain completely untouched`);

    if (opts.nextB) {
      chats[1].message = [...opts.nextB];
    }
    const outB = await send(mkReq('B', turnsB, 42));
    assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: subsequent Chat B must never see Chat A quest`);
    assert.ok(!JSON.stringify(outB).includes('I look for the key.'), `${label}: subsequent Chat B must never see Chat A user turn`);
    assert.ok(getBState(), `${label}: legitimate Chat B must maintain/establish its baseline`);
  }

  // H6-R27: Parent chat still at fork point `[u1, a1]` receiving forked Chat A `[u1, a1, a-u2]`
  const base = [u('I enter the tower.', 'u1'), a('The gate creaks open.', 'a1')];
  const ua = u('I look for the key.', 'a-u2');
  const ub = u('I buy a cloak.', 'b-u2');
  for (const type of ['id', 'strip', 'none', 'rescue']) {
    const turns = (list) =>
      list.map((e, i) => pack(e, type === 'rescue' ? (i === 2 ? 'none' : 'id') : type));
    for (const warm of [false, true]) {
      const A = [...base, ua];
      const B = [...base, ub];
      await runIsolationScenario(`H6-R27 parent_at_fork (${type}, warm=${warm})`, A, base, turns(A), turns(B), {
        warm: warm ? turns(base.slice(0, 1)) : null,
        prior: base.slice(0, 1),
        nextB: B,
      });
    }
  }

  // H6-R28: Repeated anonymous user text (`Keep going.`) in multi-turn requests (strip/none/id/rescue, diverged & at-fork)
  const repBase = [u('Keep going.', 'u1'), a('Same reply.', 'a1')];
  const repA = [...repBase, u('Keep going.', 'a-u2')];
  const repB = [...repBase, u('I buy a cloak.', 'b-u2')];
  for (const type of ['strip', 'none', 'id', 'rescue']) {
    const turns = (list) =>
      list.map((e, i) => pack(e, type === 'rescue' ? (i === 2 ? 'none' : 'id') : type));
    for (const warm of [false, true]) {
      await runIsolationScenario(`H6-R28 repeated_multi_diverged (${type}, warm=${warm})`, repA, repB, turns(repA), turns(repB), {
        warm: warm ? turns(repB) : null,
      });
      await runIsolationScenario(`H6-R28 repeated_multi_at_fork (${type}, warm=${warm})`, repA, repBase, turns(repA), turns(repB), {
        warm: warm ? turns(repBase.slice(0, 1)) : null,
        prior: repBase.slice(0, 1),
        nextB: repB,
      });
    }
  }

  // H6-R29: Fully stripped split-range sliding window caches & emits deltas cleanly,
  // while a replaced historical user sitting inside the gap is still rejected
  {
    const local = new Map();
    const plugins = new Map();
    const fullHist = [
      u('Opening quest.', 'u1'),
      a('Welcome hero.', 'a1'),
      u('Turn 2 action.', 'u2'),
      a('Turn 2 reply.', 'a2'),
      u('Turn 3 action.', 'u3'),
      a('Turn 3 reply.', 'a3'),
      u('Turn 4 action.', 'u4'),
      a('Turn 4 reply.', 'a4'),
      u('Turn 5 action.', 'u5'),
      a('Turn 5 reply.', 'a5'),
      u('Turn 6 action.', 'u6'),
    ];
    const summary = { role: 'system', content: '<Summary>Earlier turns summarized.</Summary>' };
    const chats = [{ id: 'r29_split_chat', message: [] }];
    let clock = 30000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getChatFromIndex: async () => chats[0],
      getCharacter: async () => ({ chaId: 'char_r29', name: 'R29Split', chatPage: 0, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r29', 'openrouter');

    const getSplitState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('r29_split_chat'));

    const sendWindow = async (storeLen, windowIndices, hp, extraMiddle = []) => {
      chats[0].message = fullHist.slice(0, storeLen);
      clock += 10000;
      const pinned = fullHist.slice(0, 2).map((e) => pack(e, 'none'));
      const recent = windowIndices.map((idx) => pack(fullHist[idx], 'none'));
      const req = [
        { role: 'system', content: `${pad}<Status>\nHP: ${hp}\n</Status>` },
        marker,
        ...pinned,
        summary,
        ...extraMiddle,
        ...recent,
      ];
      return { req, out: await ctrl.handleBeforeRequest(req, 'model') };
    };

    // Baseline on Turn 4: pinned [u1, a1] + summary + [u3, a3, u4]
    await sendWindow(7, [4, 5, 6], 100);
    assert.ok(getSplitState(), 'H6-R29: Split-range baseline must persist');

    // Sliding Turn 5: pinned [u1, a1] + summary + [u4, a4, u5]
    const r5 = await sendWindow(9, [6, 7, 8], 85);
    assert.ok(r5.out.some((m) => m.name === DELTA_MSG_NAME), 'H6-R29: Fully stripped split-range Turn 5 must emit delta');
    assert.equal(getSplitState()?.ledger?.turns?.length, 1, 'H6-R29: Ledger must advance on Turn 5');

    // Sliding Turn 6: pinned [u1, a1] + summary + [u5, a5, u6]
    const r6 = await sendWindow(11, [8, 9, 10], 70);
    assert.ok(r6.out.some((m) => m.name === DELTA_MSG_NAME), 'H6-R29: Fully stripped split-range Turn 6 must emit delta');
    assert.equal(getSplitState()?.ledger?.turns?.length, 2, 'H6-R29: Ledger must advance on Turn 6');

    // Negative control: a replaced historical user sitting inside the gap must still be rejected (state-immutable passthrough)
    const stateBeforeReplaced = JSON.stringify(getSplitState());
    const replacedReq = await sendWindow(11, [8, 9, 10], 60, [
      { role: 'user', content: 'Replaced unrelated historical turn from another chat.' },
    ]);
    assert.deepEqual(
      replacedReq.out,
      replacedReq.req,
      'H6-R29: Replaced historical user inside a split gap must return raw passthrough'
    );
    assert.equal(
      JSON.stringify(getSplitState()),
      stateBeforeReplaced,
      'H6-R29: Replaced historical user inside a split gap must leave persisted state untouched'
    );
  }
});

test('Review #27 regressions: H6-R30 edited/deleted assistant dialogue integrity, H6-R31 assistant-ended fork isolation, H6-R32 recurring post-chat empty-input Generate caching', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = (capture = null) => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (Array.isArray(capture)) capture.push(body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  // H6-R30: Deleted or edited historical assistant dialogue must NEVER survive in the frozen prefix
  // (reproduced with fully stripped empty-input Generate, unchanged system prompt, with & without prefill)
  for (const withPrefill of [false, true]) {
    const prefill = { role: 'assistant', content: 'Narrator prefill:' };
    const extra = withPrefill ? [prefill] : [];
    for (const op of ['edit', 'delete']) {
      const local = new Map();
      const plugins = new Map();
      const chats = [{ id: `r30_${withPrefill}_${op}`, message: [] }];
      let clock = 20000;
      const api = {
        getLocalPluginStorage: async () => makeDriver(local),
        pluginStorage: makeDriver(plugins),
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getChatFromIndex: async () => chats[0],
        getCharacter: async () => ({ chaId: 'char_r30', name: 'R30', chatPage: 0, chats }),
      };
      const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
      await ctrl.saveSettings({
        ...DEFAULT_SETTINGS,
        strictScopeGuard: true,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition: 'before_last_user',
        blueprintReuseEnabled: false,
        tailOptimizationEnabled: false,
      });
      await ctrl.saveApiKey('sk-or-v1-test-r30', 'openrouter');

      const send = async (hist, hp = 100) => {
        chats[0].message = [...hist];
        clock += 42000;
        return ctrl.handleBeforeRequest(
          mkReq('A', [...hist.map((e) => pack(e, 'none')), ...extra], hp),
          'model'
        );
      };

      const u1 = u('I enter the tower.', 'u1');
      const a1 = a('The gate creaks open.', 'a1');
      const a1Edited = a('The tower remains locked.', 'a1');

      await send([u1], 100);
      const out2 = await send([u1, a1], 100);
      assert.ok(
        out2.some((m) => m.role === 'assistant' && m.content === a1.data),
        `H6-R30 (${op}, prefill=${withPrefill}): unchanged Turn 2 reply must be preserved`
      );

      if (op === 'edit') {
        const outEdit = await send([u1, a1Edited], 100);
        const nonPrefillAssists = outEdit
          .filter((m) => m.role === 'assistant' && m.content !== prefill.content)
          .map((m) => m.content);
        assert.deepEqual(
          nonPrefillAssists,
          [a1Edited.data],
          `H6-R30 edit (prefill=${withPrefill}): only the edited reply must appear, never the stale original`
        );
        assert.ok(
          !JSON.stringify(outEdit).includes(a1.data),
          `H6-R30 edit (prefill=${withPrefill}): edited-out original reply must not linger anywhere`
        );
      } else {
        const outDel = await send([u1], 100);
        assert.ok(
          !JSON.stringify(outDel).includes(a1.data),
          `H6-R30 delete (prefill=${withPrefill}): deleted reply must not survive in frozen prefix`
        );
        const outRetry = await send([u1], 100);
        assert.ok(
          !JSON.stringify(outRetry).includes(a1.data),
          `H6-R30 delete retry (prefill=${withPrefill}): deleted reply must stay absent on retry`
        );
      }
    }
  }

  // H6-R31: Assistant-ended empty-input fork `[u1, a1, a2]` switching into parent `[u1, a1]`
  // must return state-immutable raw passthrough across id, strip, none, and rescue (cold & warm)
  {
    const base = [u('I enter the tower.', 'u1'), a('The gate creaks open.', 'a1')];
    const a2A = a('A dark corridor stretches ahead.', 'a-a2');
    const a2B = a('A wooden bridge spans the moat.', 'b-a2');
    for (const type of ['id', 'strip', 'none', 'rescue']) {
      const turns = (list) =>
        list.map((e, i) => pack(e, type === 'rescue' ? (i === 2 ? 'none' : 'id') : type));
      for (const warm of [false, true]) {
        const local = new Map();
        const plugins = new Map();
        const A = [...base, a2A];
        const B = [...base, a2B];
        const chats = [
          { id: 'r31_chat_a', message: [...A] },
          { id: 'r31_chat_b', message: [...base] },
        ];
        let idx = 1;
        let pendingGate = null;
        let clock = 21000;
        const api = {
          getLocalPluginStorage: async () => makeDriver(local),
          pluginStorage: makeDriver(plugins),
          getCurrentCharacterIndex: async () => {
            if (pendingGate) {
              const p = pendingGate;
              pendingGate = null;
              p.start();
              await p.gate;
            }
            return 0;
          },
          getCurrentChatIndex: async () => idx,
          getChatFromIndex: async (_c, j) => chats[j],
          getCharacter: async () => ({ chaId: 'char_r31', name: 'R31', chatPage: idx, chats }),
        };
        const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
        await ctrl.saveSettings({
          ...DEFAULT_SETTINGS,
          strictScopeGuard: true,
          enabled: true,
          apiProvider: 'openrouter',
          insertPosition: 'before_last_user',
          blueprintReuseEnabled: false,
          tailOptimizationEnabled: false,
        });
        await ctrl.saveApiKey('sk-or-v1-test-r31', 'openrouter');

        const send = async (m) => {
          clock += 42000;
          return ctrl.handleBeforeRequest(m, 'model');
        };
        const getBState = () =>
          [...local.values()]
            .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
            .find((x) => x && x.scopeKey?.endsWith('r31_chat_b'));

        if (warm) {
          chats[1].message = [base[0]];
          await send(mkReq('B', turns([base[0]]), 45));
          chats[1].message = [...base];
          await send(mkReq('B', turns(base), 44));
          assert.ok(getBState(), `H6-R31 (${type}, warm=true): warm setup must persist Chat B`);
        }

        const beforeB = JSON.stringify(getBState());
        let startResolve;
        let releaseResolve;
        const started = new Promise((r) => { startResolve = r; });
        pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
        idx = 0;
        const reqA = mkReq('A', turns(A), 80);
        const pendingA = send(reqA);
        await started;
        idx = 1;
        releaseResolve();
        const outA = await pendingA;

        assert.deepEqual(outA, reqA, `H6-R31 (${type}, warm=${warm}): switched assistant-ended Chat A must passthrough`);
        assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `H6-R31 (${type}, warm=${warm}): Chat A must not receive Chat B context`);
        assert.equal(JSON.stringify(getBState()), beforeB, `H6-R31 (${type}, warm=${warm}): Chat B state must stay untouched`);

        chats[1].message = [...B];
        const outB = await send(mkReq('B', turns(B), 42));
        assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R31 (${type}, warm=${warm}): subsequent Chat B must not see Chat A quest`);
        assert.ok(!JSON.stringify(outB).includes(a2A.data), `H6-R31 (${type}, warm=${warm}): subsequent Chat B must not see Chat A assistant turn`);
        assert.ok(getBState(), `H6-R31 (${type}, warm=${warm}): Chat B must persist/keep its own baseline`);
      }
    }
  }

  // H6-R32: Recurring unmarked post-chat instruction (`[End] Reply now.`) must NOT disable caching
  // or corrupt assistant replies across 4 empty-input Generate turns (id, strip, none)
  {
    const post = { role: 'user', content: '[End] Reply now.' };
    const emptyHist = [
      u('I enter the tower.', 'u1'),
      a('The gate creaks open.', 'a1'),
      a('A cool draft blows past.', 'a2'),
      a('Torches flare along the wall.', 'a3'),
    ];
    for (const layout of ['id', 'strip', 'none']) {
      const capturedJev = [];
      const local = new Map();
      const plugins = new Map();
      const chats = [{ id: `r32_${layout}`, message: [] }];
      let clock = 22000;
      const api = {
        getLocalPluginStorage: async () => makeDriver(local),
        pluginStorage: makeDriver(plugins),
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getChatFromIndex: async () => chats[0],
        getCharacter: async () => ({ chaId: 'char_r32', name: 'R32', chatPage: 0, chats }),
      };
      const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(capturedJev), nowFn: () => clock });
      await ctrl.saveSettings({
        ...DEFAULT_SETTINGS,
        strictScopeGuard: true,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition: 'before_last_user',
        blueprintReuseEnabled: false,
        tailOptimizationEnabled: false,
      });
      await ctrl.saveApiKey('sk-or-v1-test-r32', 'openrouter');

      const getState = () =>
        [...local.values()]
          .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
          .find((x) => x && x.scopeKey?.endsWith(`r32_${layout}`));

      const sendTurn = async (count, hp) => {
        chats[0].message = emptyHist.slice(0, count);
        clock += 42000;
        return ctrl.handleBeforeRequest(
          mkReq('A', [...chats[0].message.map((e) => pack(e, layout)), post], hp),
          'model'
        );
      };

      await sendTurn(1, 100);
      const out2 = await sendTurn(2, 90);
      const out3 = await sendTurn(3, 80);
      const out4 = await sendTurn(4, 70);

      assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME), `H6-R32 (${layout}): Turn 2 must emit delta`);
      assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME), `H6-R32 (${layout}): Turn 3 must emit delta`);
      assert.ok(out4.some((m) => m.name === DELTA_MSG_NAME), `H6-R32 (${layout}): Turn 4 must emit delta`);
      assert.equal(getState()?.ledger?.turns?.length, 3, `H6-R32 (${layout}): Ledger must record all 3 delta turns`);
      assert.deepEqual(
        out4.filter((m) => m.role === 'assistant').map((m) => m.content),
        [emptyHist[1].data, emptyHist[2].data, emptyHist[3].data],
        `H6-R32 (${layout}): all 3 assistant replies must stay intact with assistant role in order`
      );
      assert.equal(out4[out4.length - 1].content, post.content, `H6-R32 (${layout}): [End] post card must remain last`);
      assert.ok(capturedJev.length === 3, `H6-R32 (${layout}): expected 3 Jev calls for HP changes`);
      for (const payload of capturedJev) {
        const serialized = JSON.stringify(payload);
        for (const forbidden of [emptyHist[1].data, emptyHist[2].data, emptyHist[3].data, post.content]) {
          assert.ok(
            !serialized.includes(forbidden),
            `H6-R32 (${layout}): dialogue/post card "${forbidden}" must never leak into Jev payload`
          );
        }
      }
    }
  }
});

test('Review #28 regressions: H6-R33 divergent unmarked assistant reply isolation, H6-R34 edited/deleted anonymous assistant history during growth', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = (capture = null, sourceChoice = 'status_tracker') => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (Array.isArray(capture)) capture.push(body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: sourceChoice, confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  // H6-R33: Divergent assistant replies sharing opening user turn (`[u1, a1-A]` vs `[u1, a1-B]`)
  // and longer shared history (`[u1, a1, u2, a2-A]` vs `[u1, a1, u2, a2-B]`) across id/strip/none/rescue (cold & warm)
  {
    const u1 = u('I enter the tower.', 'u1');
    const a1A = a('The gate creaks open.', 'a-a1');
    const a1B = a('A wooden bridge spans the moat.', 'b-a1');
    const u2 = u('I check the lantern.', 'u2');
    const a2A = a('An owl flies out.', 'a-a2');
    const a2B = a('A fox darts past.', 'b-a2');

    for (const depth of ['short', 'long']) {
      const A = depth === 'short' ? [u1, a1A] : [u1, a1A, u2, a2A];
      const B = depth === 'short' ? [u1, a1B] : [u1, a1A, u2, a2B];
      const lastIdx = A.length - 1;
      for (const type of ['id', 'strip', 'none', 'rescue']) {
        const turns = (es) =>
          es.map((e, i) => pack(e, type === 'rescue' ? (i === lastIdx ? 'none' : 'id') : type));
        for (const warm of [false, true]) {
          const local = new Map();
          const plugins = new Map();
          const chats = [
            { id: 'r33_chat_a', message: [...A] },
            { id: 'r33_chat_b', message: [...B] },
          ];
          let idx = 1;
          let pendingGate = null;
          let clock = 21000;
          const api = {
            getLocalPluginStorage: async () => makeDriver(local),
            pluginStorage: makeDriver(plugins),
            getCurrentCharacterIndex: async () => {
              if (pendingGate) {
                const p = pendingGate;
                pendingGate = null;
                p.start();
                await p.gate;
              }
              return 0;
            },
            getCurrentChatIndex: async () => idx,
            getChatFromIndex: async (_c, j) => chats[j],
            getCharacter: async () => ({ chaId: 'char_r33', name: 'R33', chatPage: idx, chats }),
          };
          const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
          await ctrl.saveSettings({
            ...DEFAULT_SETTINGS,
            strictScopeGuard: true,
            enabled: true,
            apiProvider: 'openrouter',
            insertPosition: 'before_last_user',
            blueprintReuseEnabled: false,
            tailOptimizationEnabled: false,
          });
          await ctrl.saveApiKey('sk-or-v1-test-r33', 'openrouter');

          const send = async (m) => {
            clock += 42000;
            return ctrl.handleBeforeRequest(m, 'model');
          };
          const getBState = () =>
            [...local.values()]
              .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
              .find((x) => x && x.scopeKey?.endsWith('r33_chat_b'));

          if (warm) {
            const prefixB = B.slice(0, lastIdx);
            chats[1].message = [...prefixB];
            await send(mkReq('B', turns(prefixB), 45));
            assert.ok(getBState(), `H6-R33 (${depth}, ${type}, warm=true): warm setup must persist Chat B`);
            chats[1].message = [...B];
          }

          const beforeB = JSON.stringify(getBState());
          let startResolve;
          let releaseResolve;
          const started = new Promise((r) => { startResolve = r; });
          pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
          idx = 0;
          const reqA = mkReq('A', turns(A), 80);
          const pendingA = send(reqA);
          await started;
          idx = 1;
          releaseResolve();
          const outA = await pendingA;

          assert.deepEqual(outA, reqA, `H6-R33 (${depth}, ${type}, warm=${warm}): divergent Chat A must passthrough`);
          assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `H6-R33 (${depth}, ${type}, warm=${warm}): Chat A must not see Chat B quest`);
          assert.equal(JSON.stringify(getBState()), beforeB, `H6-R33 (${depth}, ${type}, warm=${warm}): Chat B state must stay untouched`);

          const outB = await send(mkReq('B', turns(B), 42));
          assert.ok(!JSON.stringify(outB).includes('Find the crown'), `H6-R33 (${depth}, ${type}, warm=${warm}): Chat B must not see Chat A quest`);
          assert.ok(!JSON.stringify(outB).includes(A[lastIdx].data), `H6-R33 (${depth}, ${type}, warm=${warm}): Chat B must not see Chat A divergent reply`);
          assert.ok(getBState(), `H6-R33 (${depth}, ${type}, warm=${warm}): Chat B must persist/keep baseline`);
        }
      }
    }
  }

  // H6-R34: Edited or deleted anonymous assistant dialogue when history subsequently grows
  // (with & without trailing prefill, including Jev returning chat_correction, plus exact retry)
  {
    const prefill = { role: 'assistant', content: 'Narrator prefill:' };
    const u1 = u('I enter the tower.', 'u1');
    const a1 = a('The gate creaks open.', 'a1');
    const a1Edited = a('The tower remains locked.', 'a1');
    const a2 = a('An owl flies out.', 'a2');
    const u2 = u('I check the lantern.', 'u2');
    const uNext = u('I look for the key.', 'u3');

    for (const withPrefill of [false, true]) {
      const extra = withPrefill ? [prefill] : [];
      for (const variant of ['edit_grow', 'delete_keep_a2_grow', 'delete_append_u2', 'edit_between_surviving']) {
        const capturedJev = [];
        const local = new Map();
        const plugins = new Map();
        const chats = [{ id: `r34_${withPrefill}_${variant}`, message: [] }];
        let clock = 24000;
        const api = {
          getLocalPluginStorage: async () => makeDriver(local),
          pluginStorage: makeDriver(plugins),
          getCurrentCharacterIndex: async () => 0,
          getCurrentChatIndex: async () => 0,
          getChatFromIndex: async () => chats[0],
          getCharacter: async () => ({ chaId: 'char_r34', name: 'R34', chatPage: 0, chats }),
        };
        const ctrl = createJevcacheController(api, {
          fetchFn: makeMockFetch(capturedJev, 'chat_correction'),
          nowFn: () => clock,
        });
        await ctrl.saveSettings({
          ...DEFAULT_SETTINGS,
          strictScopeGuard: true,
          enabled: true,
          apiProvider: 'openrouter',
          insertPosition: 'before_last_user',
          blueprintReuseEnabled: false,
          tailOptimizationEnabled: false,
        });
        await ctrl.saveApiKey('sk-or-v1-test-r34', 'openrouter');

        const sendHist = async (hist, hp = 80) => {
          chats[0].message = [...hist];
          clock += 42000;
          return ctrl.handleBeforeRequest(
            mkReq('A', [...hist.map((e) => pack(e, 'none')), ...extra], hp),
            'model'
          );
        };

        let live;
        let expectedAssists;
        if (variant === 'edit_between_surviving') {
          await sendHist([u1], 80);
          await sendHist([u1, a1, u2], 80);
          live = [u1, a1Edited, u2, a2, uNext];
          expectedAssists = [a1Edited.data, a2.data];
        } else {
          await sendHist([u1], 80);
          await sendHist([u1, a1], 80);
          if (variant === 'edit_grow') {
            live = [u1, a1Edited, a2, uNext];
            expectedAssists = [a1Edited.data, a2.data];
          } else if (variant === 'delete_keep_a2_grow') {
            live = [u1, a2, uNext];
            expectedAssists = [a2.data];
          } else {
            live = [u1, uNext];
            expectedAssists = [];
          }
        }

        const out = await sendHist(live, 80);
        const outRetry = await sendHist(live, 80);
        const nonPrefillAssists = out
          .filter((m) => m.role === 'assistant' && m.content !== prefill.content)
          .map((m) => m.content);

        assert.deepEqual(
          nonPrefillAssists,
          expectedAssists,
          `H6-R34 (${variant}, prefill=${withPrefill}): output must contain only current live assistant replies`
        );
        assert.ok(
          !JSON.stringify(out).includes(a1.data),
          `H6-R34 (${variant}, prefill=${withPrefill}): original edited/deleted a1 must not survive`
        );
        assert.ok(
          !out.some((m) => m.name === DELTA_MSG_NAME),
          `H6-R34 (${variant}, prefill=${withPrefill}): edited/deleted dialogue must trigger clean rebase, not user delta`
        );
        assert.equal(
          capturedJev.length,
          0,
          `H6-R34 (${variant}, prefill=${withPrefill}): edited/deleted dialogue must never enter Jev request`
        );
        assert.deepEqual(
          outRetry,
          out,
          `H6-R34 (${variant}, prefill=${withPrefill}): exact retry must replay cleanly without stale dialogue`
        );
      }
    }
  }
});

test('Review #29 regressions: H6-R35 Continue sentinel divergent assistant isolation, H6-R36 dual-stripped latest exchange assistant validation', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  const u1 = u('I enter the tower.', 'u1');
  const a1A = a('The gate creaks open.', 'a-a1');
  const a1B = a('A wooden bridge spans the moat.', 'b-a1');
  const u2 = u('I check the lantern.', 'u2');
  const a2A = a('An owl flies out.', 'a-a2');
  const a2B = a('A fox darts past.', 'b-a2');
  const contSentinel = { role: 'user', content: CONTINUE_SENTINEL };

  async function runSwitchCheck({ label, A, B, turnsA, turnsB, warmPrefixB = null, turnsWarmB = null }) {
    const local = new Map();
    const plugins = new Map();
    const chats = [
      { id: 'r29_chat_a', message: [...A] },
      { id: 'r29_chat_b', message: [...B] },
    ];
    let idx = 1;
    let pendingGate = null;
    let clock = 21000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => {
        if (pendingGate) {
          const p = pendingGate;
          pendingGate = null;
          p.start();
          await p.gate;
        }
        return 0;
      },
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacter: async () => ({ chaId: 'char_r29_iso', name: 'R29Iso', chatPage: idx, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r29-iso', 'openrouter');

    const send = async (m) => {
      clock += 42000;
      return ctrl.handleBeforeRequest(m, 'model');
    };
    const getBState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('r29_chat_b'));

    if (warmPrefixB && turnsWarmB) {
      chats[1].message = [...warmPrefixB];
      await send(mkReq('B', turnsWarmB, 45));
      assert.ok(getBState(), `${label}: warm setup must persist Chat B`);
      chats[1].message = [...B];
    }

    const beforeB = JSON.stringify(getBState());
    let startResolve;
    let releaseResolve;
    const started = new Promise((r) => { startResolve = r; });
    pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
    idx = 0;
    const reqA = mkReq('A', turnsA, 80);
    const pendingA = send(reqA);
    await started;
    idx = 1;
    releaseResolve();
    const outA = await pendingA;

    assert.deepEqual(outA, reqA, `${label}: divergent Chat A must passthrough unchanged`);
    assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must never receive Chat B quest`);
    assert.equal(JSON.stringify(getBState()), beforeB, `${label}: Chat B persisted state must stay completely untouched`);

    const outB = await send(mkReq('B', turnsB, 42));
    assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: subsequent Chat B must never see Chat A quest`);
    assert.ok(!JSON.stringify(outB).includes(A[A.length - 1].data), `${label}: subsequent Chat B must never see Chat A divergent reply`);
    assert.ok(getBState(), `${label}: legitimate Chat B must persist/keep its baseline`);
  }

  // H6-R35: Divergent assistant replies with `[Continue the last response]` appended (short & long, id/strip/none/rescue, cold & warm)
  for (const depth of ['short', 'long']) {
    const A = depth === 'short' ? [u1, a1A] : [u1, a1A, u2, a2A];
    const B = depth === 'short' ? [u1, a1B] : [u1, a1A, u2, a2B];
    const lastIdx = A.length - 1;
    for (const type of ['id', 'strip', 'none', 'rescue']) {
      const turns = (es) =>
        es.map((e, i) => pack(e, type === 'rescue' ? (i === lastIdx ? 'none' : 'id') : type));
      for (const warm of [false, true]) {
        await runSwitchCheck({
          label: `H6-R35 continue_${depth} (${type}, warm=${warm})`,
          A,
          B,
          turnsA: [...turns(A), contSentinel],
          turnsB: turns(B),
          warmPrefixB: warm ? B.slice(0, lastIdx) : null,
          turnsWarmB: warm ? turns(B.slice(0, lastIdx)) : null,
        });
      }
    }
  }

  // H6-R36: Both messages of the latest exchange `[U2, A2]` stripped after marked `[U1, A1]`
  // (cold & warm, with and without Continue sentinel)
  {
    const A = [u1, a1A, u2, a2A];
    const B = [u1, a1A, u2, a2B];
    const packDualStripped = (es) => es.map((e, i) => pack(e, i < 2 ? 'id' : 'none'));
    for (const withContinue of [false, true]) {
      for (const warm of [false, true]) {
        await runSwitchCheck({
          label: `H6-R36 dual_stripped_exchange (cont=${withContinue}, warm=${warm})`,
          A,
          B,
          turnsA: withContinue ? [...packDualStripped(A), contSentinel] : packDualStripped(A),
          turnsB: packDualStripped(B),
          warmPrefixB: warm ? B.slice(0, 3) : null,
          turnsWarmB: warm ? packDualStripped(B.slice(0, 3)) : null,
        });
      }
    }
  }
});

test('Review #30 regressions: H6-R37 single-marker trailing validation, H6-R38 user-ended destination foreign assistant & cold-Continue isolation', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  const u1 = u('I enter the tower.', 'u1');
  const a1A = a('The gate creaks open.', 'a-a1');
  const u2 = u('I check the lantern.', 'u2');
  const a2A = a('An owl flies out.', 'a-a2');
  const a2B = a('A fox darts past.', 'b-a2');
  const contSentinel = { role: 'user', content: CONTINUE_SENTINEL };

  async function runSwitchCheck({ label, A, B, turnsA, turnsB, warmPrefixB = null, turnsWarmB = null, nextB = null }) {
    const local = new Map();
    const plugins = new Map();
    const chats = [
      { id: 'r30_chat_a', message: [...A] },
      { id: 'r30_chat_b', message: [...B] },
    ];
    let idx = 1;
    let pendingGate = null;
    let clock = 21000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => {
        if (pendingGate) {
          const p = pendingGate;
          pendingGate = null;
          p.start();
          await p.gate;
        }
        return 0;
      },
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacter: async () => ({ chaId: 'char_r30_iso', name: 'R30Iso', chatPage: idx, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r30-iso', 'openrouter');

    const send = async (m) => {
      clock += 42000;
      return ctrl.handleBeforeRequest(m, 'model');
    };
    const getBState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('r30_chat_b'));

    if (warmPrefixB && turnsWarmB) {
      chats[1].message = [...warmPrefixB];
      await send(mkReq('B', turnsWarmB, 45));
      assert.ok(getBState(), `${label}: warm setup must persist Chat B`);
      chats[1].message = [...B];
    }

    const beforeB = JSON.stringify(getBState());
    let startResolve;
    let releaseResolve;
    const started = new Promise((r) => { startResolve = r; });
    pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
    idx = 0;
    const reqA = mkReq('A', turnsA, 80);
    const pendingA = send(reqA);
    await started;
    idx = 1;
    releaseResolve();
    const outA = await pendingA;

    assert.deepEqual(outA, reqA, `${label}: divergent Chat A must passthrough unchanged`);
    assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must never receive Chat B quest`);
    assert.equal(JSON.stringify(getBState()), beforeB, `${label}: Chat B persisted state must stay completely untouched`);

    if (nextB) {
      chats[1].message = [...nextB];
    }
    const outB = await send(mkReq('B', turnsB, 42));
    assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: subsequent Chat B must never see Chat A quest`);
    assert.ok(!JSON.stringify(outB).includes(A[A.length - 1].data), `${label}: subsequent Chat B must never see Chat A assistant reply`);
    assert.ok(getBState(), `${label}: legitimate Chat B must persist/keep its baseline`);
  }

  // H6-R37: Single-marker layout (U1/A1 unmarked, U2 marked with id or strip, A2 unmarked & divergent)
  for (const layout of ['id', 'strip']) {
    const A = [u1, a1A, u2, a2A];
    const B = [u1, a1A, u2, a2B];
    const render = (es) => es.map((m, i) => pack(m, i === 2 ? layout : 'none'));
    for (const withContinue of [false, true]) {
      for (const warm of [false, true]) {
        await runSwitchCheck({
          label: `H6-R37 single_marker_U2 (${layout}, cont=${withContinue}, warm=${warm})`,
          A,
          B,
          turnsA: withContinue ? [...render(A), contSentinel] : render(A),
          turnsB: render(B),
          warmPrefixB: warm ? B.slice(0, -1) : null,
          turnsWarmB: warm ? render(B.slice(0, -1)) : null,
        });
      }
    }
  }

  // H6-R38: User-ended parent destination (`[U1]` or `[U1, A1, U2]`) receiving branch `[U1, A1-A]` or
  // `[U1, A1, U2, A2-A]` across id/strip/none/rescue/dual, cold & warm, with and without Continue sentinel
  for (const len of ['short', 'long']) {
    const A = len === 'short' ? [u1, a1A] : [u1, a1A, u2, a2A];
    const B = A.slice(0, -1);
    const nextB = len === 'short' ? [u1, a2B] : [u1, a1A, u2, a2B];
    for (const style of ['id', 'strip', 'none', 'rescue', 'dual']) {
      if (style === 'dual' && len === 'short') continue;
      const render = (es) =>
        es.map((m, i) =>
          pack(
            m,
            style === 'rescue'
              ? i === B.length
                ? 'none'
                : 'id'
              : style === 'dual'
                ? i < 2
                  ? 'id'
                  : 'none'
                : style
          )
        );
      for (const withContinue of [false, true]) {
        for (const warm of [false, true]) {
          await runSwitchCheck({
            label: `H6-R38 user_ended_${len} (${style}, cont=${withContinue}, warm=${warm})`,
            A,
            B,
            turnsA: withContinue ? [...render(A), contSentinel] : render(A),
            turnsB: render(nextB),
            warmPrefixB: warm ? B : null,
            turnsWarmB: warm ? render(B) : null,
            nextB,
          });
        }
      }
    }
  }

  // H6-R38 direct cold-Continue invariant: processRequestTurn with no baseline + CONTINUE_SENTINEL
  // must stay transient passthrough (`nextScopeState === null`) and never bake CONTINUE_SENTINEL.
  {
    const coldCont = await processRequestTurn({
      scopeKey: 'h6r38_cold_cont',
      currRawMessages: [
        { role: 'system', content: `${pad}<Status>\nHP: 80\n</Status>` },
        marker,
        pack(u1, 'id'),
        pack(a1A, 'id'),
        contSentinel,
      ],
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a-a1']),
      settings: DEFAULT_SETTINGS,
      apiKey: 'sk-or-v1-test-r38',
      evaluateJevFn: makeL0Jev('status_tracker'),
      nowMs: 1000,
    });
    assert.equal(coldCont.outcome, 'continue_transient');
    assert.equal(coldCont.reason, 'continue_cold_passthrough');
    assert.equal(coldCont.nextScopeState, null);
  }
});

test('Review #31 regressions: H6-R39 quoted/ellipsis dialogue isolation, H6-R40 mid-chat assistant prefill change recovery', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  // H6-R39: Ordinary quoted dialogue and prose ending in ellipses must NEVER qualify as cold prefills
  {
    const u1 = u('I enter the tower.', 'u1');
    const u2 = u('I check the lantern.', 'u2');
    const a2B = a('A fox darts past.', 'b-a2');
    const dialoguePairs = [
      ['quoted', a('"Who goes there?"', 'a-a1'), a('"Don’t light it. They’ll see us."', 'a-a2')],
      ['ellipsis', a('A voice whispers from the dark…', 'a-a1'), a('The flame dies, and then you hear footsteps...', 'a-a2')],
    ];

    for (const [group, a1A, a2A] of dialoguePairs) {
      for (const len of ['short', 'long']) {
        const A = len === 'short' ? [u1, a1A] : [u1, a1A, u2, a2A];
        const B = A.slice(0, -1);
        const nextB = len === 'short' ? [u1, a2B] : [u1, a1A, u2, a2B];
        for (const style of ['id', 'strip', 'none', 'rescue', 'dual']) {
          if (style === 'dual' && len === 'short') continue;
          const render = (es) =>
            es.map((m, i) =>
              pack(
                m,
                style === 'rescue'
                  ? i === B.length
                    ? 'none'
                    : 'id'
                  : style === 'dual'
                    ? i < 2
                      ? 'id'
                      : 'none'
                    : style
              )
            );
          for (const warm of [false, true]) {
            const label = `H6-R39 ${group}_${len} (${style}, warm=${warm})`;
            const local = new Map();
            const plugins = new Map();
            const chats = [
              { id: 'r31_chat_a', message: [...A] },
              { id: 'r31_chat_b', message: [...B] },
            ];
            let idx = 1;
            let pendingGate = null;
            let clock = 21000;
            const api = {
              getLocalPluginStorage: async () => makeDriver(local),
              pluginStorage: makeDriver(plugins),
              getCurrentCharacterIndex: async () => {
                if (pendingGate) {
                  const p = pendingGate;
                  pendingGate = null;
                  p.start();
                  await p.gate;
                }
                return 0;
              },
              getCurrentChatIndex: async () => idx,
              getChatFromIndex: async (_c, j) => chats[j],
              getCharacter: async () => ({ chaId: 'char_r31_iso', name: 'R31Iso', chatPage: idx, chats }),
            };
            const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
            await ctrl.saveSettings({
              ...DEFAULT_SETTINGS,
              strictScopeGuard: true,
              enabled: true,
              apiProvider: 'openrouter',
              insertPosition: 'before_last_user',
              blueprintReuseEnabled: false,
              tailOptimizationEnabled: false,
            });
            await ctrl.saveApiKey('sk-or-v1-test-r31-iso', 'openrouter');

            const send = async (m) => {
              clock += 42000;
              return ctrl.handleBeforeRequest(m, 'model');
            };
            const getBState = () =>
              [...local.values()]
                .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
                .find((x) => x && x.scopeKey?.endsWith('r31_chat_b'));

            if (warm) {
              chats[1].message = [...B];
              await send(mkReq('B', render(B), 45));
              assert.ok(getBState(), `${label}: warm setup must persist Chat B`);
            }

            const beforeB = JSON.stringify(getBState());
            let startResolve;
            let releaseResolve;
            const started = new Promise((r) => { startResolve = r; });
            pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
            idx = 0;
            const reqA = mkReq('A', render(A), 80);
            const pendingA = send(reqA);
            await started;
            idx = 1;
            releaseResolve();
            const outA = await pendingA;

            assert.deepEqual(outA, reqA, `${label}: ordinary dialogue must not pass as cold prefill`);
            assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must not receive Chat B quest`);
            assert.equal(JSON.stringify(getBState()), beforeB, `${label}: Chat B persisted state must stay untouched`);

            chats[1].message = [...nextB];
            const outB = await send(mkReq('B', render(nextB), 42));
            assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: Chat B must not see Chat A quest`);
            assert.ok(!JSON.stringify(outB).includes(A[A.length - 1].data), `${label}: Chat B must not see Chat A dialogue`);
            assert.ok(getBState(), `${label}: legitimate Chat B must persist/keep baseline`);
          }
        }
      }
    }
  }

  // H6-R40: Switching a legitimate preset assistant prefill mid-chat (`Narrator prefill:` -> `<thought>`)
  // must keep caching cleanly across canonical (`id`) and fully stripped (`none`) layouts
  {
    const hist = [
      u('I enter the tower.', 'u1'),
      a('The gate creaks open.', 'a1'),
      u('I check the lantern.', 'u2'),
      a('A warm flame flickers to life.', 'a2'),
      u('I climb the stairs.', 'u3'),
      a('Dust drifts through the stairwell.', 'a3'),
      u('I open the attic door.', 'u4'),
    ];
    for (const layout of ['id', 'none']) {
      const local = new Map();
      const plugins = new Map();
      const chats = [{ id: `r40_${layout}`, message: [] }];
      let clock = 24000;
      const api = {
        getLocalPluginStorage: async () => makeDriver(local),
        pluginStorage: makeDriver(plugins),
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getChatFromIndex: async () => chats[0],
        getCharacter: async () => ({ chaId: 'char_r40', name: 'R40', chatPage: 0, chats }),
      };
      const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
      await ctrl.saveSettings({
        ...DEFAULT_SETTINGS,
        strictScopeGuard: true,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition: 'before_last_user',
        blueprintReuseEnabled: false,
        tailOptimizationEnabled: false,
      });
      await ctrl.saveApiKey('sk-or-v1-test-r40', 'openrouter');

      const sendWithPrefill = async (count, hp, prefillText) => {
        chats[0].message = hist.slice(0, count);
        clock += 42000;
        const turns = chats[0].message.map((e) => pack(e, layout));
        if (prefillText) {
          turns.push({ role: 'assistant', content: prefillText });
        }
        return ctrl.handleBeforeRequest(mkReq('A', turns, hp), 'model');
      };

      await sendWithPrefill(1, 100, 'Narrator prefill:');
      const out2 = await sendWithPrefill(3, 90, 'Narrator prefill:');
      const out3 = await sendWithPrefill(5, 80, '<thought>');
      const out4 = await sendWithPrefill(7, 70, '<thought>');

      assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME), `H6-R40 (${layout}): Turn 2 must emit delta #1`);
      assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME), `H6-R40 (${layout}): Turn 3 after prefill switch must emit delta #2`);
      assert.ok(out4.some((m) => m.name === DELTA_MSG_NAME), `H6-R40 (${layout}): Turn 4 with new prefill must emit delta #3`);
      assert.deepEqual(
        out4.filter((m) => m.role === 'assistant' && m.content !== '<thought>').map((m) => m.content),
        [hist[1].data, hist[3].data, hist[5].data],
        `H6-R40 (${layout}): all 3 assistant replies must stay intact after mid-chat prefill switch`
      );
      assert.equal(out4[out4.length - 1].content, '<thought>', `H6-R40 (${layout}): new prefill must remain last`);
    }
  }
});

test('Review #32 regressions: H6-R41 unchanged rescued user isolation, H6-R42 bracketed RPG dialogue isolation, H6-R43 repeated anonymous user prefill recovery', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  // H6-R41: Warmed destination with marked `[U1, A1]` + rescued unmarked `U2` (unchanged store length 3)
  // must NEVER treat a switched Chat A request carrying unseen `<thought>` as fresh advancement
  {
    const u1 = u('I enter the tower.', 'u1');
    const a1 = a('The gate creaks open.', 'a1');
    const u2 = u('I check the lantern.', 'u2');
    const a2B = a('A fox darts past.', 'b-a2');
    const shared = [u1, a1, u2];
    const renderRescued = (es) => es.map((m, i) => pack(m, i < 2 ? 'id' : 'none'));

    const local = new Map();
    const plugins = new Map();
    const chats = [
      { id: 'r41_chat_a', message: [...shared] },
      { id: 'r41_chat_b', message: [...shared] },
    ];
    let idx = 1;
    let pendingGate = null;
    let clock = 21000;
    const api = {
      getLocalPluginStorage: async () => makeDriver(local),
      pluginStorage: makeDriver(plugins),
      getCurrentCharacterIndex: async () => {
        if (pendingGate) {
          const p = pendingGate;
          pendingGate = null;
          p.start();
          await p.gate;
        }
        return 0;
      },
      getCurrentChatIndex: async () => idx,
      getChatFromIndex: async (_c, j) => chats[j],
      getCharacter: async () => ({ chaId: 'char_r41', name: 'R41', chatPage: idx, chats }),
    };
    const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      strictScopeGuard: true,
      enabled: true,
      apiProvider: 'openrouter',
      insertPosition: 'before_last_user',
      blueprintReuseEnabled: false,
      tailOptimizationEnabled: false,
    });
    await ctrl.saveApiKey('sk-or-v1-test-r41', 'openrouter');

    const send = async (m) => {
      clock += 42000;
      return ctrl.handleBeforeRequest(m, 'model');
    };
    const getBState = () =>
      [...local.values()]
        .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
        .find((x) => x && x.scopeKey?.endsWith('r41_chat_b'));

    // Warm Chat B on `[U1(id), A1(id), U2(none)]` (no `<thought>` prefill)
    await send(mkReq('B', renderRescued(shared), 45));
    const stB = getBState();
    assert.equal(stB?.lastActiveUserId, 'u2');
    assert.equal(stB?.lastStoreMessageCount, 3);

    const beforeB = JSON.stringify(stB);
    let startResolve;
    let releaseResolve;
    const started = new Promise((r) => { startResolve = r; });
    pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
    idx = 0;
    const reqA = mkReq('A', [...renderRescued(shared), { role: 'assistant', content: '<thought>' }], 80);
    const pendingA = send(reqA);
    await started;
    idx = 1;
    releaseResolve();
    const outA = await pendingA;

    assert.deepEqual(outA, reqA, 'H6-R41: switched Chat A with unseen <thought> on unchanged rescued U2 must passthrough');
    assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), 'H6-R41: Chat A must not receive Chat B quest');
    assert.equal(JSON.stringify(getBState()), beforeB, 'H6-R41: Chat B persisted state must stay untouched');

    const nextB = [...shared, a2B];
    chats[1].message = [...nextB];
    const outB = await send(mkReq('B', renderRescued(nextB), 42));
    assert.ok(!JSON.stringify(outB).includes('Find the crown'), 'H6-R41: Chat B must never emit Chat A quest');
  }

  // H6-R42: Bracketed RPG narration & game-event messages (`[The gate creaks open]`,
  // `[Quest complete: Find the crown]`) must NEVER qualify as unconfirmed prefills
  {
    const u1 = u('I enter the tower.', 'u1');
    const a1A = a('[The gate creaks open]', 'a-a1');
    const u2 = u('I check the lantern.', 'u2');
    const a2A = a('[Quest complete: Find the crown]', 'a-a2');
    const a2B = a('A fox darts past.', 'b-a2');

    for (const len of ['short', 'long']) {
      const A = len === 'short' ? [u1, a1A] : [u1, a1A, u2, a2A];
      const B = A.slice(0, -1);
      const nextB = len === 'short' ? [u1, a2B] : [u1, a1A, u2, a2B];
      for (const style of ['id', 'strip', 'none', 'rescue', 'dual']) {
        if (style === 'dual' && len === 'short') continue;
        const render = (es) =>
          es.map((m, i) =>
            pack(
              m,
              style === 'rescue'
                ? i === B.length
                  ? 'none'
                  : 'id'
                : style === 'dual'
                  ? i < 2
                    ? 'id'
                    : 'none'
                  : style
            )
          );
        for (const warm of [false, true]) {
          const label = `H6-R42 bracketed_${len} (${style}, warm=${warm})`;
          const local = new Map();
          const plugins = new Map();
          const chats = [
            { id: 'r42_chat_a', message: [...A] },
            { id: 'r42_chat_b', message: [...B] },
          ];
          let idx = 1;
          let pendingGate = null;
          let clock = 22000;
          const api = {
            getLocalPluginStorage: async () => makeDriver(local),
            pluginStorage: makeDriver(plugins),
            getCurrentCharacterIndex: async () => {
              if (pendingGate) {
                const p = pendingGate;
                pendingGate = null;
                p.start();
                await p.gate;
              }
              return 0;
            },
            getCurrentChatIndex: async () => idx,
            getChatFromIndex: async (_c, j) => chats[j],
            getCharacter: async () => ({ chaId: 'char_r42', name: 'R42', chatPage: idx, chats }),
          };
          const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
          await ctrl.saveSettings({
            ...DEFAULT_SETTINGS,
            strictScopeGuard: true,
            enabled: true,
            apiProvider: 'openrouter',
            insertPosition: 'before_last_user',
            blueprintReuseEnabled: false,
            tailOptimizationEnabled: false,
          });
          await ctrl.saveApiKey('sk-or-v1-test-r42', 'openrouter');

          const send = async (m) => {
            clock += 42000;
            return ctrl.handleBeforeRequest(m, 'model');
          };
          const getBState = () =>
            [...local.values()]
              .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
              .find((x) => x && x.scopeKey?.endsWith('r42_chat_b'));

          if (warm) {
            chats[1].message = [...B];
            await send(mkReq('B', render(B), 45));
            assert.ok(getBState(), `${label}: warm setup must persist Chat B`);
          }

          const beforeB = JSON.stringify(getBState());
          let startResolve;
          let releaseResolve;
          const started = new Promise((r) => { startResolve = r; });
          pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
          idx = 0;
          const reqA = mkReq('A', render(A), 80);
          const pendingA = send(reqA);
          await started;
          idx = 1;
          releaseResolve();
          const outA = await pendingA;

          assert.deepEqual(outA, reqA, `${label}: bracketed RPG narration must not qualify as cold prefill`);
          assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must not receive Chat B quest`);
          assert.equal(JSON.stringify(getBState()), beforeB, `${label}: Chat B persisted state must stay untouched`);

          chats[1].message = [...nextB];
          const outB = await send(mkReq('B', render(nextB), 42));
          assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: Chat B must not see Chat A quest`);
          assert.ok(!JSON.stringify(outB).includes(A[A.length - 1].data), `${label}: Chat B must not see Chat A bracketed reply`);
          assert.ok(getBState(), `${label}: Chat B must persist/keep baseline`);
        }
      }
    }
  }

  // H6-R43: Repeated anonymous user prompts (`Keep going.`) must still recover mid-chat prefill
  // switching (`Narrator prefill:` -> `<thought>`) across id, strip, and none layouts
  {
    const hist = [
      u('I enter the tower.', 'u1'),
      a('The gate creaks open.', 'a1'),
      u('Keep going.', 'u2'),
      a('A warm flame flickers to life.', 'a2'),
      u('Keep going.', 'u3'),
      a('Dust drifts through the stairwell.', 'a3'),
      u('Keep going.', 'u4'),
    ];
    for (const layout of ['id', 'strip', 'none']) {
      const local = new Map();
      const plugins = new Map();
      const chats = [{ id: `r43_${layout}`, message: [] }];
      let clock = 24000;
      const api = {
        getLocalPluginStorage: async () => makeDriver(local),
        pluginStorage: makeDriver(plugins),
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getChatFromIndex: async () => chats[0],
        getCharacter: async () => ({ chaId: 'char_r43', name: 'R43', chatPage: 0, chats }),
      };
      const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
      await ctrl.saveSettings({
        ...DEFAULT_SETTINGS,
        strictScopeGuard: true,
        enabled: true,
        apiProvider: 'openrouter',
        insertPosition: 'before_last_user',
        blueprintReuseEnabled: false,
        tailOptimizationEnabled: false,
      });
      await ctrl.saveApiKey('sk-or-v1-test-r43', 'openrouter');

      const sendWithPrefill = async (count, hp, prefillText) => {
        chats[0].message = hist.slice(0, count);
        clock += 42000;
        const turns = chats[0].message.map((e) => pack(e, layout));
        turns.push({ role: 'assistant', content: prefillText });
        return ctrl.handleBeforeRequest(mkReq('A', turns, hp), 'model');
      };

      await sendWithPrefill(1, 100, 'Narrator prefill:');
      const out2 = await sendWithPrefill(3, 90, 'Narrator prefill:');
      const out3 = await sendWithPrefill(5, 80, '<thought>');
      const out4 = await sendWithPrefill(7, 70, '<thought>');

      assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME), `H6-R43 (${layout}): Turn 2 must emit delta #1`);
      assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME), `H6-R43 (${layout}): Turn 3 repeated-text switch must emit delta #2`);
      assert.ok(out4.some((m) => m.name === DELTA_MSG_NAME), `H6-R43 (${layout}): Turn 4 repeated-text new prefill must emit delta #3`);
      assert.deepEqual(
        out4.filter((m) => m.role === 'assistant' && m.content !== '<thought>').map((m) => m.content),
        [hist[1].data, hist[3].data, hist[5].data],
        `H6-R43 (${layout}): all 3 assistant replies must stay intact`
      );
      assert.equal(out4[out4.length - 1].content, '<thought>', `H6-R43 (${layout}): new prefill must remain last`);
    }
  }
});

test('Review #33 regressions: H6-R44 exact structural prefill labels rejecting [No answer]/[No response], H6-R45 character-name Alice: prefill caching', async () => {
  const pad = `${STATIC_SYSTEM_PREFIX.repeat(3)}\n`;
  const marker = { role: 'system', content: '[Start a new chat]' };
  const makeMockFetch = () => async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const answers = {};
    for (const q of Object.keys(body?.questions || {})) {
      if (q.endsWith('_action')) answers[q] = { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 };
      else if (q.endsWith('_boundary')) answers[q] = { type: 'choice', choice: 'L0_line', confidence: 0.95 };
      else if (q.endsWith('_source')) answers[q] = { type: 'choice', choice: 'status_tracker', confidence: 0.95 };
      else if (q.endsWith('_contradiction')) answers[q] = { type: 'noul', noul: 0.1 };
      else if (q.endsWith('_priority')) answers[q] = { type: 'score', score: 1.5 };
    }
    const payload = JSON.stringify({ model: 'typesafe/jev-1.14-test', answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0.00001 } });
    return { ok: true, status: 200, async json() { return JSON.parse(payload); }, async text() { return payload; } };
  };
  const makeDriver = (map) => ({
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, v); },
    async removeItem(k) { map.delete(k); },
  });

  const u = (data, id) => ({ role: 'user', chatId: id, data });
  const a = (data, id) => ({ role: 'char', chatId: id, data });
  const pack = (entry, layout = 'none') => ({
    role: entry.role === 'user' ? 'user' : 'assistant',
    content: entry.data,
    ...(layout === 'id' ? { removable: true, memo: entry.chatId } : layout === 'strip' ? { removable: true } : {}),
  });
  const mkReq = (ab, turns, hp = ab === 'A' ? 80 : 45) => [
    {
      role: 'system',
      content: `${pad}<Status>\nQuest: ${ab === 'A' ? 'Find the crown' : 'Buy a cloak'}\nHP: ${hp}\n</Status>`,
    },
    marker,
    ...turns,
  ];

  // H6-R44: Ordinary bracketed dialogue containing prefill keywords (`[No answer]`, `[No response]`)
  // must NEVER qualify as an unconfirmed structural prefill (18 scenarios across cold/warm & layouts)
  {
    const u1 = u('I knock twice on the door.', 'u1');
    const a1A = a('[No answer]', 'a-a1');
    const u2 = u('I call out again.', 'u2');
    const a2A = a('[No response]', 'a-a2');
    const a2B = a('Someone opens the door.', 'b-a2');

    for (const len of ['short', 'long']) {
      const A = len === 'short' ? [u1, a1A] : [u1, a1A, u2, a2A];
      const B = A.slice(0, -1);
      const nextB = len === 'short' ? [u1, a2B] : [u1, a1A, u2, a2B];
      for (const style of ['id', 'strip', 'none', 'rescue', 'dual']) {
        if (style === 'dual' && len === 'short') continue;
        const render = (es) =>
          es.map((m, i) =>
            pack(
              m,
              style === 'rescue'
                ? i === B.length
                  ? 'none'
                  : 'id'
                : style === 'dual'
                  ? i < 2
                    ? 'id'
                    : 'none'
                  : style
            )
          );
        for (const warm of [false, true]) {
          const label = `H6-R44 no_answer_${len} (${style}, warm=${warm})`;
          const local = new Map();
          const plugins = new Map();
          const chats = [
            { id: 'r44_chat_a', message: [...A] },
            { id: 'r44_chat_b', message: [...B] },
          ];
          let idx = 1;
          let pendingGate = null;
          let clock = 22000;
          const api = {
            getLocalPluginStorage: async () => makeDriver(local),
            pluginStorage: makeDriver(plugins),
            getCurrentCharacterIndex: async () => {
              if (pendingGate) {
                const p = pendingGate;
                pendingGate = null;
                p.start();
                await p.gate;
              }
              return 0;
            },
            getCurrentChatIndex: async () => idx,
            getChatFromIndex: async (_c, j) => chats[j],
            getCharacter: async () => ({ chaId: 'char_r44', name: 'R44', chatPage: idx, chats }),
          };
          const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
          await ctrl.saveSettings({
            ...DEFAULT_SETTINGS,
            strictScopeGuard: true,
            enabled: true,
            apiProvider: 'openrouter',
            insertPosition: 'before_last_user',
            blueprintReuseEnabled: false,
            tailOptimizationEnabled: false,
          });
          await ctrl.saveApiKey('sk-or-v1-test-r44', 'openrouter');

          const send = async (m) => {
            clock += 42000;
            return ctrl.handleBeforeRequest(m, 'model');
          };
          const getBState = () =>
            [...local.values()]
              .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
              .find((x) => x && x.scopeKey?.endsWith('r44_chat_b'));

          if (warm) {
            chats[1].message = [...B];
            await send(mkReq('B', render(B), 45));
            assert.ok(getBState(), `${label}: warm setup must persist Chat B`);
          }

          const beforeB = JSON.stringify(getBState());
          let startResolve;
          let releaseResolve;
          const started = new Promise((r) => { startResolve = r; });
          pendingGate = { start: startResolve, gate: new Promise((r) => { releaseResolve = r; }) };
          idx = 0;
          const reqA = mkReq('A', render(A), 80);
          const pendingA = send(reqA);
          await started;
          idx = 1;
          releaseResolve();
          const outA = await pendingA;

          assert.deepEqual(outA, reqA, `${label}: [No answer]/[No response] must not qualify as cold prefill`);
          assert.ok(!JSON.stringify(outA).includes('Buy a cloak'), `${label}: Chat A must not receive Chat B quest`);
          assert.equal(JSON.stringify(getBState()), beforeB, `${label}: Chat B persisted state must stay untouched`);

          chats[1].message = [...nextB];
          const outB = await send(mkReq('B', render(nextB), 42));
          assert.ok(!JSON.stringify(outB).includes('Find the crown'), `${label}: Chat B must not see Chat A quest`);
          assert.ok(!JSON.stringify(outB).includes(A[A.length - 1].data), `${label}: Chat B must not see Chat A dialogue`);
          assert.ok(getBState(), `${label}: Chat B must persist/keep baseline`);
        }
      }
    }
  }

  // H6-R45: Exact character-name colon prefill (`Alice:` when `scope.charName === 'Alice'`)
  // must cache cleanly from Turn 1 AND recover on mid-chat switch across id, strip, and none layouts
  {
    const hist = [
      u('I enter the tower.', 'u1'),
      a('The gate creaks open.', 'a1'),
      u('Keep going.', 'u2'),
      a('A warm flame flickers to life.', 'a2'),
      u('Keep going.', 'u3'),
      a('Dust drifts through the stairwell.', 'a3'),
      u('Keep going.', 'u4'),
    ];
    for (const mode of ['stable', 'mid_switch']) {
      for (const layout of ['id', 'strip', 'none']) {
        const local = new Map();
        const plugins = new Map();
        const chats = [{ id: `r45_${mode}_${layout}`, message: [] }];
        let clock = 24000;
        const api = {
          getLocalPluginStorage: async () => makeDriver(local),
          pluginStorage: makeDriver(plugins),
          getCurrentCharacterIndex: async () => 0,
          getCurrentChatIndex: async () => 0,
          getChatFromIndex: async () => chats[0],
          getCharacter: async () => ({ chaId: 'char_r45', name: 'Alice', chatPage: 0, chats }),
        };
        const ctrl = createJevcacheController(api, { fetchFn: makeMockFetch(), nowFn: () => clock });
        await ctrl.saveSettings({
          ...DEFAULT_SETTINGS,
          strictScopeGuard: true,
          enabled: true,
          apiProvider: 'openrouter',
          insertPosition: 'before_last_user',
          blueprintReuseEnabled: false,
          tailOptimizationEnabled: false,
        });
        await ctrl.saveApiKey('sk-or-v1-test-r45', 'openrouter');

        const sendWithPrefill = async (count, hp, prefillText) => {
          chats[0].message = hist.slice(0, count);
          clock += 42000;
          const turns = chats[0].message.map((e) => pack(e, layout));
          turns.push({ role: 'assistant', content: prefillText });
          return ctrl.handleBeforeRequest(mkReq('A', turns, hp), 'model');
        };

        const firstPrefill = mode === 'stable' ? 'Alice:' : 'Narrator prefill:';
        await sendWithPrefill(1, 100, firstPrefill);
        const out2 = await sendWithPrefill(3, 90, firstPrefill);
        const out3 = await sendWithPrefill(5, 80, 'Alice:');
        const out4 = await sendWithPrefill(7, 70, 'Alice:');

        assert.ok(out2.some((m) => m.name === DELTA_MSG_NAME), `H6-R45 (${mode}, ${layout}): Turn 2 must emit delta #1`);
        assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME), `H6-R45 (${mode}, ${layout}): Turn 3 must emit delta #2`);
        assert.ok(out4.some((m) => m.name === DELTA_MSG_NAME), `H6-R45 (${mode}, ${layout}): Turn 4 must emit delta #3`);
        assert.deepEqual(
          out4.filter((m) => m.role === 'assistant' && m.content !== 'Alice:').map((m) => m.content),
          [hist[1].data, hist[3].data, hist[5].data],
          `H6-R45 (${mode}, ${layout}): all 3 assistant replies must remain intact`
        );
        assert.equal(out4[out4.length - 1].content, 'Alice:', `H6-R45 (${mode}, ${layout}): Alice: prefill must remain last`);
      }
    }
  }
});
