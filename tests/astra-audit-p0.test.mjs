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
  assert.ok(elapsedMs < 250, `Shared structure index must keep 120-hunk >=34KB diff fast, took ${elapsedMs.toFixed(1)}ms`);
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
  assert.ok(elapsed < 150, `600-hunk single-owner diff must stay fast (<150ms), took ${elapsed.toFixed(1)}ms`);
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
