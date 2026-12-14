import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { findCommonPrefix } from '../src/diff.js';
import { processRequestTurn } from '../src/rebuilder.js';
import { DELTA_MSG_NAME } from '../src/scope.js';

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
