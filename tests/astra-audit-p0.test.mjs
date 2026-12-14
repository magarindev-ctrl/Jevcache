import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { findCommonPrefix, extractStableFieldId, extractPrefixDiff } from '../src/diff.js';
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

  // Shared TextStructureIndex performance sanity: 34KB / 120 hunks must stay fast (< 250ms)
  const makeBig = (ver) =>
    '<World>\n' +
    Array.from({ length: 120 }, (_, i) => `Stat${i}: ${ver + i}\nStatic context line ${i} padding text for scale test.\nStatic context line ${i}b padding text.\n`).join('') +
    '</World>';
  const t0 = performance.now();
  const diffRes = extractPrefixDiff(
    [{ role: 'system', content: makeBig(1) }, { role: 'user', memo: 'u1', content: 'hi' }],
    [{ role: 'system', content: makeBig(2) }, { role: 'user', memo: 'u1', content: 'hi' }, { role: 'assistant', memo: 'a1', content: 'ok' }, { role: 'user', memo: 'u2', content: 'next' }],
    { chatMessageIds: new Set(['u1', 'a1', 'u2']) }
  );
  const elapsedMs = performance.now() - t0;
  assert.equal(diffRes.hunks.length, 120);
  assert.ok(elapsedMs < 250, `Shared structure index must keep 120-hunk 34KB diff fast, took ${elapsedMs.toFixed(1)}ms`);
});
