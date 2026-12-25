import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens } from '../src/config.js';
import {
  findCommonPrefix,
  checkFastPath,
  diffTextHunks,
  buildCandidateBoundaries,
  extractPrefixDiff,
  extractFrozenTailSlotDiffs,
  filterReorderedFrozenTailHunks,
  detectInsertedSliceBeforeShiftedTail,
} from '../src/diff.js';
import { detectShiftedPostSuffix } from '../src/scope.js';

test('checkFastPath detects clean append-only extension with trailing post-chat instructions', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const prev = [
    { role: 'system', content: 'System rules' },
    { role: 'user', memo: 'u1', content: '안녕' },
    { role: 'system', content: '[Post-History Instruction]' },
  ];
  const curr = [
    { role: 'system', content: 'System rules' },
    { role: 'user', memo: 'u1', content: '안녕' },
    { role: 'assistant', memo: 'a1', content: '안녕하세요!' },
    { role: 'user', memo: 'u2', content: '오늘 날씨 어때?' },
    { role: 'system', content: '[Post-History Instruction]' },
  ];

  const fast = checkFastPath(prev, curr, chatIds);
  assert.equal(fast.isFastPath, true);
  assert.equal(fast.prefixLength, 2);
  assert.equal(fast.newTailMessages.length, 2);
  assert.equal(fast.postMessages.length, 1);
});

test('v0.6.11: anonymous +1 and +2 appends keep repeated dialogue past moving depth cards', () => {
  const chat = (content) => ({ role: 'system', removable: true, content });
  const cards = [{ role: 'user', content: 'Depth' }, { role: 'system', content: 'Status' }];
  const turns = [chat('Again'), chat('First reply'), chat('Again')];
  const prev = [...turns.slice(0, 2), ...cards, turns[2]];
  for (const tail of [[chat('Second reply')], [chat('Second reply'), chat('Again')]]) {
    const curr = [...turns, ...tail.slice(0, -1), ...cards, tail.at(-1)];
    const diff = extractPrefixDiff(prev, curr);
    assert.equal(diff.shiftedTailInPrefix, 2);
    assert.deepEqual(diff.newTailMessages, tail);
    assert.deepEqual(diff.hunks, []);

    curr[1] = chat('Edited history');
    assert.equal(extractPrefixDiff(prev, curr).shiftedTailInPrefix, 0);
  }
});

test('moving cards pair individually and leave edited neighbors in the new tail', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'again' };
  const a1 = { ...a0, memo: 'a1' };
  const u2 = { ...u1, memo: 'u2' };
  const header = { role: 'user', content: 'old'.padEnd(53, '.') };
  const edited = { ...header, content: 'new'.padEnd(53, '.') };
  const archive = { role: 'system', content: 'x'.repeat(46356) }; // 12,199 tokens
  const end = { role: 'system', content: 'end'.padEnd(15, '.') };
  const post = { role: 'system', content: 'post' };
  const prev = [a0, header, archive, end, u1, post];
  const curr = [a0, u1, a1, edited, archive, end, u2, post];
  const diff = extractPrefixDiff(prev, curr, { chatMessageIds });
  assert.equal(diff.shiftedTailInPrefix, 2);
  assert.deepEqual(diff.newTailMessages, [a1, edited, u2]);
  assert.deepEqual(diff.postMessages, [post]);
  assert.deepEqual(diff.hunks.map((h) => h.id), ['msg_1_removed_0']);
  assert.equal(diff.changedChars, header.content.length);
  assert.equal(diff.totalPrevChars, prev.slice(0, -1).reduce((n, m) => n + m.content.length, 0));
  assert.ok(diff.changeRatio < 0.01);

  curr[1] = { ...u1, content: 'Player: again' };
  const { hunks } = extractPrefixDiff(prev, curr, { chatMessageIds });
  assert.equal(hunks[1].prevMessageIndex, 4);
  assert.equal(hunks[1].messageIndex, 1);
});

test('a changed cache breakpoint or a card still at its old position stays in the tail', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a = { role: 'assistant', memo: 'a0', content: 'ok' };
  const u = { role: 'user', memo: 'u1', content: 'go' };
  const card = { role: 'system', content: 'depth' };
  const prev = [a, card, u];
  for (const stayed of [true, false]) {
    const next = stayed ? card : { ...card, cachePoint: true };
    const tail = [{ ...a, memo: 'a1' }, next, { ...u, memo: 'u2' }];
    const curr = [...(stayed ? prev : [a, u]), ...tail];
    assert.deepEqual(extractPrefixDiff(prev, curr, { chatMessageIds }).newTailMessages, tail);
  }
});

test('checkFastPath returns false when system prefix mutates', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const prev = [
    { role: 'system', content: 'Rules\n<Status>\nHP: 100\n</Status>' },
    { role: 'user', memo: 'u1', content: '공격한다' },
  ];
  const curr = [
    { role: 'system', content: 'Rules\n<Status>\nHP: 80\n</Status>' },
    { role: 'user', memo: 'u1', content: '공격한다' },
    { role: 'assistant', memo: 'a1', content: '명중했다.' },
    { role: 'user', memo: 'u2', content: '다음 행동' },
  ];

  const fast = checkFastPath(prev, curr, chatIds);
  assert.equal(fast.isFastPath, false);
  assert.equal(fast.firstMismatchIndex, 0);
});

test('C04: only a unique rolling card with unchanged cache metadata pairs', () => {
  const a = { role: 'assistant', memo: 'a', content: 'start' };
  const u = { role: 'user', memo: 'u', content: 'go' };
  const reply = { ...a, memo: 'b' };
  const active = { ...u, memo: 'v' };
  const end = { role: 'system', content: 'End of context' };
  const diff = (before, after) => extractPrefixDiff(
    [a, ...before, end, u], [a, u, reply, ...after, end, active],
    { chatMessageIds: new Set(['a', 'u', 'b', 'v']) }
  );
  const body = '[Memory]\n' + 'The crew arrived at the harbor.\n'.repeat(100);
  const old = { role: 'user', removable: true, content: body + 'Day 1' };
  const next = { ...old, content: body + 'Day 2' };
  const paired = diff([old], [next]);
  assert.deepEqual(paired.newTailMessages, [reply, active]);
  assert.equal(paired.shiftedTailInPrefix, 2);
  assert.equal(paired.hunks.length, 1);
  assert.equal(paired.hunks[0].isFrozenTailSlot, true);
  assert.equal(paired.hunks[0].afterText.trim(), 'Day 2');

  const intro = '<lorebook>\n' + 'Shared instructions. '.repeat(20);
  const lore = (place) => ({ role: 'system', content: intro + place.repeat(500) + '\n</lorebook>' });
  for (const [before, after] of [
    [[lore('north')], [lore('south')]],
    [[old], [{ ...next, cache_control: { type: 'ephemeral' } }]],
    [[old], [{ ...next, images: ['map'] }]],
    [[old, { ...old, content: body + 'Day 0' }], [next]],
    [[old], [next, { ...next, content: body + 'Day 3' }]],
  ]) {
    assert.deepEqual(diff(before, after).newTailMessages, [reply, ...after, active]);
  }
});

test('v0.6.13: moving cards pair independently on both sides of the reply', () => {
  const [u, a, v, b, w] = ['u', 'a', 'v', 'b', 'w'].map((memo, i) => ({
    role: i % 2 ? 'assistant' : 'user', memo, content: memo,
  }));
  const body = '[Memory]\n' + 'story line\n'.repeat(300);
  const card = (n) => ({ role: 'user', content: body + n });
  const end = { role: 'assistant', content: 'end' };
  const diff = (before, after, final = []) => extractPrefixDiff(
    [u, ...before, a, end, v], [u, a, v, ...after, b, ...final, end, w],
    { chatMessageIds: new Set(['u', 'a', 'v', 'b', 'w']) }
  );
  const paired = diff([card(1)], [card(2)]);
  assert.deepEqual(paired.newTailMessages, [b, w]);
  assert.equal(paired.shiftedTailInPrefix, 2);
  assert.equal(paired.hunks[0].shiftedPrefixTailOffset, 3);
  assert.deepEqual(diff([card(1)], [], [card(1)]).newTailMessages, [b, card(1), w]);
  assert.deepEqual(diff([card(1), card(2)], [card(3)]).newTailMessages, [card(3), b, w]);
  const pinned = { ...card(2), cache_control: { type: 'ephemeral' } };
  assert.deepEqual(diff([card(1)], [pinned]).newTailMessages, [pinned, b, w]);
});

test('v0.6.15: interior moving depth cards pair across chat turns with preChat shift and strict exclusions', () => {
  const turns = Array.from({ length: 13 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 't' + i,
    content: 'Chat turn ' + i,
  }));
  const chatMessageIds = new Set(turns.map((m) => m.memo));
  const body = '[Memory]\n' + 'Chronicle entry line.\n'.repeat(160);
  const card = (suffix, extra = {}) => ({ role: 'system', content: body + suffix, ...extra });

  // 1. Identical interior depth card moving +2 across chat turns, even when preChat length shifts by +10
  const preA = [{ role: 'system', content: 'Rules' }];
  const preB = [{ role: 'system', content: 'Rules' }, ...Array.from({ length: 10 }, (_, i) => ({ role: 'system', content: 'Extra lore ' + i }))];
  const prevExact = [...preA, ...turns.slice(0, 4), card('Day 1'), ...turns.slice(4, 11)];
  const currExact = [...preB, ...turns.slice(0, 6), card('Day 1'), ...turns.slice(6, 13)];
  const dExact = extractPrefixDiff(prevExact, currExact, { chatMessageIds });
  assert.equal(dExact.interiorMovedExact, 1);
  assert.equal(dExact.interiorMovedEdited, 0);
  assert.equal(dExact.hunks.filter((h) => !h.inPreChat).length, 0);

  // 2. Edited large interior moving card becomes a tiny modified diff (no L4 added/removed bloat)
  const prevEdit = [...preA, ...turns.slice(0, 4), card('Day 1'), ...turns.slice(4, 11)];
  const currEdit = [...preA, ...turns.slice(0, 6), card('Day 2'), ...turns.slice(6, 13)];
  const dEdit = extractPrefixDiff(prevEdit, currEdit, { chatMessageIds });
  assert.equal(dEdit.interiorMovedExact, 0);
  assert.equal(dEdit.interiorMovedEdited, 1);
  assert.equal(dEdit.hunks.length, 1);
  assert.equal(dEdit.hunks[0].changeKind, 'modified');
  assert.equal(dEdit.hunks[0].afterText, 'Day 2');

  // 3. Safety exclusions: cache-pinned, multimodal, ordinary removable, live chat UUID, stationary duplicate veto, far jump (>8)
  const cases = [
    [card('Day 1', { cachePoint: true }), card('Day 1', { cachePoint: true })],
    [card('Day 1', { cache_control: { type: 'ephemeral' } }), card('Day 1', { cache_control: { type: 'ephemeral' } })],
    [card('Day 1', { images: ['img'] }), card('Day 1', { images: ['img'] })],
    [{ role: 'system', removable: true, content: 'Transient note\n' + 'x'.repeat(2500) }, { role: 'system', removable: true, content: 'Transient note\n' + 'x'.repeat(2500) }],
  ];
  for (const [pCard, cCard] of cases) {
    const p = [...preA, ...turns.slice(0, 4), pCard, ...turns.slice(4, 11)];
    const c = [...preA, ...turns.slice(0, 6), cCard, ...turns.slice(6, 13)];
    const d = extractPrefixDiff(p, c, { chatMessageIds });
    assert.equal(d.interiorMovedExact, 0);
    assert.equal(d.interiorMovedEdited, 0);
    assert.ok(d.hunks.some((h) => h.changeKind === 'added' || h.changeKind === 'removed'));
  }

  // Stationary aligned duplicate vetoes ambiguous move
  const dupPrev = [...preA, turns[0], card('Dup'), ...turns.slice(1, 4), card('Dup'), ...turns.slice(4, 11)];
  const dupCurr = [...preA, turns[0], card('Dup'), ...turns.slice(1, 6), card('Dup'), ...turns.slice(6, 13)];
  const dDup = extractPrefixDiff(dupPrev, dupCurr, { chatMessageIds });
  assert.equal(dDup.interiorMovedExact, 0);
  assert.ok(dDup.hunks.some((h) => h.changeKind === 'added'));
});

test('blank changes in a large message never copy the document or lose a deletion', () => {
  const text = 'x'.repeat(93900) + '\n\n \n\nend';
  const pos = text.indexOf(' ');
  for (const forFrozenTailSlot of [false, true]) {
    assert.deepEqual(buildCandidateBoundaries(text, pos, pos + 1, { forFrozenTailSlot }), []);
  }
  const raw = (content) => [{ role: 'system', content }, { role: 'user', memo: 'u', content: 'go' }];
  const { hunks } = extractPrefixDiff(raw(text.replace(' ', 'old')), raw(text), {
    chatMessageIds: new Set(['u']),
  });
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0].changeKind, 'removed');
  assert.equal(hunks[0].beforeText, 'old');
  assert.equal(hunks[0].afterText, '');
  assert.deepEqual(hunks[0].candidates, []);
  assert.deepEqual(diffTextHunks('a\nb', 'a\n\nb'), []);
});

test('large prefix bounds paragraphs and forbids L4 even above 35% change', () => {
  const levels = (pad, edit) =>
    buildCandidateBoundaries('e'.repeat(edit) + '\n' + 'p'.repeat(pad) + '\n\nend', 0, edit).map(
      (c) => c.level
    );
  assert.deepEqual(levels(93000, 10), ['L0_line']);
  assert.ok(levels(3600, 10).includes('L1_paragraph'));
  assert.deepEqual(levels(3000, 2000), ['L0_line', 'L1_paragraph']);
  assert.ok(levels(2000, 10).includes('L4_message'));
});

test('buildCandidateBoundaries builds distinct L0..L4 candidates for nested XML and Markdown', () => {
  const doc = [
    '# Character Prompt',
    'Static intro paragraph.',
    '',
    '<GameState>',
    '<Status>',
    'HP: 70/100',
    'MP: 50/50',
    '</Status>',
    '<Inventory>',
    '- Iron Sword',
    '</Inventory>',
    '</GameState>',
  ].join('\n');

  const hpIdx = doc.indexOf('HP: 70/100');
  const candidates = buildCandidateBoundaries(doc, hpIdx, hpIdx + 'HP: 70/100'.length);
  const byLevel = new Map(candidates.map((c) => [c.level, c]));

  assert.equal(byLevel.get('L0_line')?.text, 'HP: 70/100');
  assert.equal(byLevel.get('L2_section')?.enclosingTag, 'Status');
  assert.match(byLevel.get('L2_section')?.text, /^<Status>[\s\S]*<\/Status>$/);
  assert.equal(byLevel.get('L3_parent')?.enclosingTag, 'GameState');
  assert.equal(byLevel.get('L4_message')?.text, doc);
});

test('buildCandidateBoundaries extracts Markdown heading section as L2_section', () => {
  const doc = [
    '## 기본 규칙',
    '항상 한국어로 답하라.',
    '',
    '## 현재 퀘스트',
    '- 고블린 3마리 처치 (2/3)',
    '- 마을 장로에게 보고',
    '',
    '## 말투',
    '친절하게.',
  ].join('\n');

  const idx = doc.indexOf('- 고블린 3마리 처치 (2/3)');
  const candidates = buildCandidateBoundaries(doc, idx, idx + 18);
  const l2 = candidates.find((c) => c.level === 'L2_section');
  assert.ok(l2);
  assert.equal(l2.enclosingHeading, '현재 퀘스트');
  assert.ok(l2.text.includes('## 현재 퀘스트'));
  assert.ok(l2.text.includes('마을 장로에게 보고'));
  assert.ok(!l2.text.includes('## 말투'));
});

test('diffTextHunks separates two distant modified hunks cleanly', () => {
  const before = [
    'Line 1',
    'HP: 100',
    'Line 3',
    'Line 4',
    'Line 5',
    'Gold: 50',
    'Line 7',
  ].join('\n');
  const after = [
    'Line 1',
    'HP: 80',
    'Line 3',
    'Line 4',
    'Line 5',
    'Gold: 95',
    'Line 7',
  ].join('\n');

  const hunks = diffTextHunks(before, after);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0].beforeText, 'HP: 100');
  assert.equal(hunks[0].afterText, 'HP: 80');
  assert.equal(hunks[1].beforeText, 'Gold: 50');
  assert.equal(hunks[1].afterText, 'Gold: 95');
});

test('extractPrefixDiff aligns newly inserted lorebook message without breaking later messages', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  const prev = [
    { role: 'system', content: 'Base system instructions for the world.' },
    { role: 'user', memo: 'u1', content: '성문으로 향한다.' },
  ];
  const curr = [
    { role: 'system', content: 'Base system instructions for the world.' },
    { role: 'system', content: '아르카디아 기사단은 왕실 직속 정예 부대이며 은빛 갑옷을 입는다.' },
    { role: 'user', memo: 'u1', content: '성문으로 향한다.' },
    { role: 'assistant', memo: 'a1', content: '성문 앞에 기사들이 서 있다.' },
    { role: 'user', memo: 'u2', content: '기사에게 말을 건다.' },
  ];

  const diff = extractPrefixDiff(prev, curr, {
    chatMessageIds: chatIds,
    lorebookHints: [
      { name: '아르카디아 기사단', snippet: '아르카디아 기사단은 왕실 직속 정예 부대이며 은빛 갑옷을 입는다.' },
    ],
  });

  assert.equal(diff.hunks.length, 1);
  assert.equal(diff.hunks[0].changeKind, 'added');
  assert.equal(diff.hunks[0].hints.matchedLorebook, '아르카디아 기사단');
  assert.equal(diff.newTailMessages.length, 2);
  assert.equal(findCommonPrefix(prev, prev).preserved, true);
});

test('buildCandidateBoundaries excludes giant L4_message and oversized outer wrappers on small edits inside large docs', () => {
  const filler = 'Static lorebook and world setting paragraph.\n'.repeat(400); // ~18,000 chars
  const doc = `<World>\n${filler}\n<TurnMeta>\nDay: 42\nMood: Calm\n</TurnMeta>\n\n${filler}\n</World>`;
  const idx = doc.indexOf('Day: 42');
  const cands = buildCandidateBoundaries(doc, idx, idx + 'Day: 42'.length);
  const levels = cands.map((c) => c.level);

  assert.ok(levels.includes('L0_line'));
  assert.ok(levels.includes('L2_section'));
  assert.ok(!levels.includes('L4_message')); // Must NEVER copy entire 36KB doc!
  assert.ok(!levels.includes('L3_parent'));  // Giant <World> wrapper must be excluded!
  assert.ok(cands.every((c) => c.text.length < 500));
});

test('detectShiftedPostSuffix identifies 5-card post suffix and rejects distinct chat UUIDs or trivial short repeated chats', () => {
  // Positive: 5-card shifted post-chat suffix [C, D, E, mutatingMemory, F] without depth card
  const prev5 = [
    { role: 'system', content: 'System rules' },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: 'Turn 0 user' },
    { role: 'assistant', content: '[Static Card C] '.repeat(8) },
    { role: 'system', content: '[Static Card D] '.repeat(8) },
    { role: 'assistant', content: '[Static Card E] '.repeat(8) },
    { role: 'system', content: '[Memory v0] Old summary' },
    { role: 'user', content: '[Static User Card F] '.repeat(6) },
  ];
  const curr5 = [
    { role: 'system', content: 'System rules' },
    { role: 'system', content: '[Start a new chat]' },
    { role: 'user', content: 'Turn 0 user' },
    { role: 'assistant', content: 'Turn 0 assistant reply' },
    { role: 'user', content: 'Turn 1 user' },
    { role: 'assistant', content: '[Static Card C] '.repeat(8) },
    { role: 'system', content: '[Static Card D] '.repeat(8) },
    { role: 'assistant', content: '[Static Card E] '.repeat(8) },
    { role: 'system', content: '[Memory v1] Updated summary' },
    { role: 'user', content: '[Static User Card F] '.repeat(6) },
  ];
  const res5 = detectShiftedPostSuffix(prev5, curr5, new Set());
  assert.equal(res5.postCount, 5);

  // Negative 1: Distinct live chat UUIDs with identical text must NEVER be classified as shifted suffix
  const chatIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);
  const prevUuid = [
    { role: 'system', content: 'System rules' },
    { role: 'user', memo: 'u1', content: 'A very long repeated chat message '.repeat(6) },
    { role: 'assistant', memo: 'a1', content: 'A very long repeated reply '.repeat(6) },
    { role: 'user', memo: 'u2', content: 'A very long repeated chat message '.repeat(6) },
  ];
  const currUuid = [
    ...prevUuid,
    { role: 'assistant', memo: 'a2', content: 'A very long repeated reply '.repeat(6) },
    { role: 'user', memo: 'u3', content: 'A very long repeated chat message '.repeat(6) },
  ];
  assert.equal(detectShiftedPostSuffix(prevUuid, currUuid, chatIds).postCount, 0);

  // Negative 2: Short repeated user/assistant lines ("hi"/"ok") with stripped memos -> postCount 0
  const prevShort = [
    { role: 'system', content: 'System rules' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'hi' },
  ];
  const currShort = [
    ...prevShort,
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'hi' },
  ];
  assert.equal(detectShiftedPostSuffix(prevShort, currShort, new Set()).postCount, 0);

  // Also verify extractPrefixDiff never lets an anon: repeated user message swallow newTailMessages
  const diffShort = extractPrefixDiff(prevShort, currShort, { chatMessageIds: new Set() });
  assert.equal(diffShort.hunks.length, 0);
  assert.equal(diffShort.newTailMessages.length, 2);
});

test('v0.3.6: extractFrozenTailSlotDiffs losslessly coalesces 24 scattered edits in a 7.5k-tok memory slot into <=8 compact hunks with zero L4_message bloat', () => {
  const prevLines = ['<MemoryArchive>'];
  const currLines = ['<MemoryArchive>'];
  for (let i = 0; i < 24; i++) {
    for (let j = 0; j < 8; j++) {
      const staticLine = `Archived immutable memory record block ${i}-${j}: detailed background context that stayed unchanged.`;
      prevLines.push(staticLine);
      currLines.push(staticLine);
    }
    prevLines.push(`Dynamic entry #${i}: old state v1`);
    currLines.push(`Dynamic entry #${i}: UPDATED_TOKEN_${i}_V2`);
  }
  prevLines.push('</MemoryArchive>');
  currLines.push('</MemoryArchive>');

  const prevDoc = prevLines.join('\n');
  const currDoc = currLines.join('\n');
  assert.ok(currDoc.length > 15000, `Expected large doc > 15k chars, got ${currDoc.length}`);

  const prevMsgs = [{ role: 'system', content: 'Prefix' }, { role: 'system', content: prevDoc }];
  const currMsgs = [{ role: 'system', content: 'Prefix' }, { role: 'system', content: currDoc }];
  const frozenSlots = [
    {
      negOffset: 1,
      role: 'system',
      action: 'freeze_base_and_diff',
      baseMessage: prevMsgs[1],
    },
  ];

  const res = extractFrozenTailSlotDiffs(prevMsgs, currMsgs, frozenSlots, {
    totalPrevChars: prevDoc.length,
  });

  // Must coalesce 24 fragmented edits into <= 8 hunks (fitting Call #2 in 1 batch!)
  assert.ok(res.hunks.length >= 1 && res.hunks.length <= 8, `Expected <= 8 hunks, got ${res.hunks.length}`);

  // Zero L4_message candidates anywhere, and total candidate text must be tiny compared to the 15k+ doc!
  let combinedCandidateChars = 0;
  let combinedText = '';
  for (const h of res.hunks) {
    const levels = h.candidates.map((c) => c.level);
    assert.ok(!levels.includes('L4_message'), `Frozen tail hunk ${h.id} must NEVER emit L4_message`);
    const best = h.candidates[0];
    assert.ok(best && best.text.length < 1500);
    combinedCandidateChars += best.text.length;
    combinedText += `\n${best.text}`;
  }
  assert.ok(
    combinedCandidateChars < currDoc.length * 0.2,
    `Expected compact delta (<20% of doc), got ${combinedCandidateChars}/${currDoc.length}`
  );
  // 100% lossless: EVERY SINGLE ONE of the 24 updated memory entries MUST survive!
  for (let i = 0; i < 24; i++) {
    assert.ok(
      combinedText.includes(`UPDATED_TOKEN_${i}_V2`),
      `Missing updated memory line #${i} after coalescing!`
    );
  }
});

test('v0.3.8: diffTextHunks Patience-Diff splits 500-line (>120k LCS cells) documents into exact 2 tiny hunks', () => {
  const baseLines = Array.from(
    { length: 500 },
    (_, i) => `Line ${i}: Unique immutable archival chronicle entry #${i} describing historical event ${i * 7}.`
  );
  const nextLines = [...baseLines];
  nextLines[4] = 'Line 4: UPDATED_TOP_ENTRY with revised witness account.';
  nextLines[494] = 'Line 494: UPDATED_BOTTOM_ENTRY with newly unlocked secret.';

  const hunks = diffTextHunks(baseLines.join('\n'), nextLines.join('\n'));
  assert.equal(hunks.length, 2, `Expected 2 exact hunks via Patience-Diff, got ${hunks.length}`);
  assert.ok(hunks[0].afterText.includes('UPDATED_TOP_ENTRY'));
  assert.ok(hunks[1].afterText.includes('UPDATED_BOTTOM_ENTRY'));
  assert.ok(hunks[0].afterText.length < 200 && hunks[1].afterText.length < 200);
});

test('v0.3.8: filterReorderedFrozenTailHunks eliminates RAG re-ranking churn, extracts baseline refs, suppresses removed fragments, and preserves status reverts', () => {
  const mkChunk = (id) =>
    `[Memory Episode #${id}] On the evening of the autumn festival, Elena met Marcus near the clocktower bridge and exchanged the sealed bronze dossier containing details about vault sector ${id} and the northern rail timetable.`;

  const baseDoc = [mkChunk(1), mkChunk(2), mkChunk(3), mkChunk(4), mkChunk(5), mkChunk(6)].join('\n\n');
  // Turn 1: Chunk 6 dropped out, Chunk 7 added, and remaining chunks re-ranked heavily!
  const prevDoc = [
    mkChunk(5),
    mkChunk(2),
    '- Current Withdrawal Status: Lv.1 (10/100) - [Strict Conservative Pacing Rule]: active',
    mkChunk(7),
    mkChunk(1),
    mkChunk(4),
    mkChunk(3),
  ].join('\n\n');
  // Turn 2: Heavy re-ranking again + Chunk 6 (from Turn 0 baseline!) rotated back in +
  // brand-new Chunk 8 added + status REVERTED back to Lv.0 (0/100)!
  const currDoc = [
    mkChunk(3),
    mkChunk(6),
    '- Current Withdrawal Status: Lv.0 (0/100) - [Strict Conservative Pacing Rule]: active',
    mkChunk(1),
    mkChunk(8),
    mkChunk(5),
    mkChunk(4),
    mkChunk(2),
  ].join('\n\n');

  const rawHunks = diffTextHunks(prevDoc, currDoc);
  const filtered = filterReorderedFrozenTailHunks(rawHunks, currDoc, {
    baseText: baseDoc,
    slotNeg: 6,
    suppressRemovedFragments: true,
  });

  // Reordered chunks 1..5 MUST be stripped (large move savings!)
  assert.ok(filtered.reorderedSavedChars >= 500, `Expected >=500 moved chars saved, got ${filtered.reorderedSavedChars}`);
  // Chunk 6 (verbatim in Turn 0 baseline `#1 system`!) MUST become a compact baselineRef, not full text!
  assert.equal(filtered.baselineRefs.length, 1);
  assert.equal(filtered.baselineRefs[0].slotNeg, 6);
  assert.ok(filtered.baselineRefs[0].snippet.includes('Memory Episode #6'));
  assert.ok(filtered.baselineRefSavedChars >= 200);
  // Zero pure `removed` fragment stubs!
  assert.equal(filtered.hunks.some((h) => h.changeKind === 'removed'), false);

  const combinedAfter = filtered.hunks.map((h) => h.afterText).join('\n');
  // Brand-new Chunk 8 MUST survive 100% verbatim!
  assert.ok(combinedAfter.includes('Memory Episode #8'), 'New memory chunk #8 must survive');
  // Reverted status line MUST survive 100% verbatim!
  assert.ok(combinedAfter.includes('Lv.0 (0/100)'), 'Reverted status line must never be suppressed');
  // Re-ranked Chunk 1, 2, 3, 4, 5 and baseline Chunk 6 MUST NOT be re-emitted in full!
  assert.equal(combinedAfter.includes('Memory Episode #6'), false);
  assert.equal(combinedAfter.includes('Memory Episode #1'), false);
  assert.equal(combinedAfter.includes('Memory Episode #5'), false);

  // Also verify detectInsertedSliceBeforeShiftedTail detects +2 inserted turns before 4 shifted cards
  const prevPref = [
    { role: 'system', content: 'Rule 0' },
    { role: 'system', content: 'Rule 1' },
    { role: 'system', content: 'Past Turn 0' },
    { role: 'system', content: 'Past Turn 1' },
    { role: 'system', content: 'Shifted Card A: static depth rule '.repeat(4) },
    { role: 'system', content: 'Shifted Card B: static formatting rule '.repeat(4) },
    { role: 'user', content: 'Shifted Card C: dynamic tracker v1' },
    { role: 'user', removable: true, content: '[Memory]\nOld memory block v1' },
  ];
  const currPref = [
    ...prevPref.slice(0, 4),
    { role: 'assistant', content: 'New Assistant Reply Turn 2' },
    { role: 'user', content: 'New User Input Turn 2' },
    prevPref[4],
    prevPref[5],
    { role: 'user', content: 'Shifted Card C: dynamic tracker v2' },
    { role: 'user', removable: true, content: '[Memory]\nUpdated memory block v2' },
  ];
  const detected = detectInsertedSliceBeforeShiftedTail(prevPref, currPref, new Set());
  assert.ok(detected);
  assert.equal(detected.insertStart, 4);
  assert.equal(detected.insertEnd, 6);
  assert.equal(detected.tailLen, 4);
});

test('v0.3.9: CJK/Korean token-based thresholds deduplicate re-ranked 30-char Korean memory bullets and 95-char baseline paragraphs while keeping true token metrics', () => {
  const koBasePara =
    '가을 축제 저녁 시계탑 다리에서 엘레나가 마르쿠스에게 봉인된 청동 서류 가방을 건네며 북부 철도 시간표와 금고 구역 비밀을 공유했던 핵심 기록이다.';
  const koLineA = '- 앨리스가 항구 창고에서 오래된 황동 장부를 발견했다.';
  const koLineB = '- 마르쿠스가 자정 연락선 승객 명단을 몰래 복사해 두었다.';
  const koNew = '- [신규 기억] 클라라가 지하 서고의 숨겨진 통로 열쇠를 손에 넣었다.';

  const baseDoc = [koBasePara, koLineA, koLineB].join('\n\n');
  const prevDoc = [
    koLineB,
    '- Current Withdrawal Status: Lv.1 (10/100) - [Strict Conservative Pacing Rule]: active',
    koLineA,
  ].join('\n\n');
  const currDoc = [
    koLineA,
    koBasePara,
    '- Current Withdrawal Status: Lv.0 (0/100) - [Strict Conservative Pacing Rule]: active',
    koNew,
    koLineB,
  ].join('\n\n');

  const rawHunks = diffTextHunks(prevDoc, currDoc);
  const filtered = filterReorderedFrozenTailHunks(rawHunks, currDoc, {
    baseText: baseDoc,
    slotNeg: 6,
    suppressRemovedFragments: true,
  });

  // Short 30-char Korean memory bullets (>= 18 tok!) must be stripped as pure reorders!
  assert.ok(filtered.reorderedSavedTokens >= 18, `Expected Korean move savings >= 18 tok, got ${filtered.reorderedSavedTokens}`);
  // 85-char Korean baseline paragraph (>= 55 tok!) must become a compact baselineRef!
  assert.equal(filtered.baselineRefs.length, 1);
  assert.ok(filtered.baselineRefSavedTokens >= 40);

  const combined = filtered.hunks.map((h) => h.afterText).join('\n');
  assert.ok(combined.includes('신규 기억'));
  assert.ok(combined.includes('Lv.0 (0/100)'));
  assert.equal(combined.includes('가을 축제 저녁 시계탑'), false);
});

test('v0.7.0-A1: multimodal change always adds penalty even when text also changed (normal prefix and shifted tail)', () => {
  const chatIds = new Set(['u1', 'a1', 'u2']);
  // 1. Normal prefix: text + multimodal both changed
  const prevNormal = [
    { role: 'system', content: 'Base world instructions '.repeat(10), images: ['img_v1'] },
    { role: 'user', memo: 'u1', content: 'Start' },
  ];
  const currNormal = [
    { role: 'system', content: 'Edited world instructions '.repeat(10), images: ['img_v2'] },
    { role: 'user', memo: 'u1', content: 'Start' },
    { role: 'assistant', memo: 'a1', content: 'Reply' },
    { role: 'user', memo: 'u2', content: 'Next' },
  ];
  const dNormal = extractPrefixDiff(prevNormal, currNormal, { chatMessageIds: chatIds });
  assert.equal(dNormal.multimodalPenaltyCount, 1);
  assert.equal(dNormal.hunks.length, 1);
  const textDelta = Math.max(prevNormal[0].content.length, currNormal[0].content.length);
  assert.ok(
    dNormal.changedChars >= Math.ceil(dNormal.totalPrevChars * 0.4) + textDelta,
    `Expected penalty + text delta, got ${dNormal.changedChars}`
  );

  // Text identical + multimodal changed continues with 0 hunks
  const currImgOnly = [
    { ...prevNormal[0], images: ['img_v2'] },
    ...currNormal.slice(1),
  ];
  const dImgOnly = extractPrefixDiff(prevNormal, currImgOnly, { chatMessageIds: chatIds });
  assert.equal(dImgOnly.multimodalPenaltyCount, 1);
  assert.equal(dImgOnly.hunks.length, 0);
  assert.equal(dImgOnly.changedChars, Math.ceil(dImgOnly.totalPrevChars * 0.4));

  // 2. Shifted tail (via detectInsertedSliceBeforeShiftedTail): text + multimodal both changed
  const prevShift = [
    { role: 'system', content: 'Rule 0' },
    { role: 'system', content: 'Rule 1' },
    { role: 'system', content: 'Past Turn 0' },
    { role: 'system', content: 'Past Turn 1' },
    { role: 'system', content: 'Shifted Card A: static depth rule '.repeat(4) },
    { role: 'system', content: 'Shifted Card B: static formatting rule '.repeat(4) },
    { role: 'user', content: 'Shifted Card C: dynamic tracker v1', images: ['card_v1'] },
    { role: 'user', removable: true, content: '[Memory]\nStable memory block v1' },
  ];
  const currShift = [
    ...prevShift.slice(0, 4),
    { role: 'assistant', content: 'New Reply Turn 2' },
    { role: 'user', content: 'New Input Turn 2' },
    prevShift[4],
    prevShift[5],
    { role: 'user', content: 'Shifted Card C: dynamic tracker v2', images: ['card_v2'] },
    prevShift[7],
  ];
  const dShift = extractPrefixDiff(prevShift, currShift, { chatMessageIds: new Set() });
  assert.equal(dShift.shiftedTailInPrefix, 4);
  assert.equal(dShift.multimodalPenaltyCount, 1);
  assert.equal(dShift.hunks.length, 1);
  const shiftPenalty = Math.ceil(dShift.totalPrevChars * 0.4);
  assert.ok(
    dShift.changedChars >= shiftPenalty + 'Shifted Card C: dynamic tracker v2'.length,
    `Expected shifted penalty + text delta, got ${dShift.changedChars}`
  );
});

test('v0.7.0-M5: duplicate, lorebook, and NON_CHAT_MEMOS do not bypass DP; unique chat memo does', () => {
  const anchorA = { role: 'system', content: 'Anchor A unchanged rule block.' };
  const anchorB = { role: 'system', content: 'Anchor B unchanged rule block.' };
  const chatEnd = { role: 'user', memo: 'u1', content: 'go' };

  // Duplicate memo, 'lorebook', and NON_CHAT_MEMOS ('supaMemory') must fall back to DP
  // so inserting a new message with the same memo produces 'added', NOT a greedy 'modified' cascade.
  for (const memo of ['dup_memo', 'lorebook', 'supaMemory']) {
    const first = { role: 'system', memo, content: 'Existing card one content.' };
    const second = { role: 'system', memo, content: 'Existing card two content.' };
    const inserted = { role: 'system', memo, content: 'Newly injected entry before existing cards.' };
    const prev = [anchorA, first, second, anchorB, chatEnd];
    const curr = [anchorA, inserted, first, second, anchorB, chatEnd];
    const diff = extractPrefixDiff(prev, curr, { chatMessageIds: new Set(['u1']) });
    assert.equal(diff.hunks.length, 1, `memo=${memo} should align via DP into 1 added hunk`);
    assert.equal(diff.hunks[0].changeKind, 'added');
    assert.equal(diff.hunks[0].afterText, inserted.content);
  }

  // Unique chat memo bypasses DP even when both its text and an adjacent card change
  const prevUnique = [
    { role: 'system', content: 'Card old text' },
    { role: 'user', memo: 'unique-turn-1', content: 'Old user text' },
    { role: 'assistant', memo: 'a1', content: 'Reply' },
  ];
  const currUnique = [
    { role: 'system', content: 'Card new text' },
    { role: 'user', memo: 'unique-turn-1', content: 'Edited user text' },
    { role: 'assistant', memo: 'a1', content: 'Reply' },
    { role: 'user', memo: 'u2', content: 'Next' },
  ];
  const dUnique = extractPrefixDiff(prevUnique, currUnique, {
    chatMessageIds: new Set(['unique-turn-1', 'a1', 'u2']),
  });
  const modHunk = dUnique.hunks.find((h) => h.memo === 'unique-turn-1');
  assert.ok(modHunk);
  assert.equal(modHunk.changeKind, 'modified');
  assert.equal(modHunk.prevMessageIndex, 1);
  assert.equal(modHunk.messageIndex, 1);
});

test('v0.7.0-M12: bilateral pure-reorder cancels to 0 hunks, preserves genuine deletions, avoids beforeText truncation, and keeps shiftedTail removals', () => {
  const blockA =
    '[Record A] On Monday morning Elena inspected the northern harbor gates and recorded every inbound cargo manifest in the iron ledger.';
  const blockB =
    '[Record B] On Tuesday evening Marcus crossed the stone aqueduct carrying sealed dispatches from the western citadel garrison.';
  const blockD =
    '[Record D] On Wednesday noon Clara archived the royal survey maps inside the lower vault behind the clocktower stairs.';

  // 1. Pure A -> B to B -> A swap emits 0 hunks even with suppressRemovedFragments: false
  const prevSwap = `${blockA}\n\n${blockB}`;
  const currSwap = `${blockB}\n\n${blockA}`;
  const resSwap = filterReorderedFrozenTailHunks(diffTextHunks(prevSwap, currSwap), currSwap, {
    suppressRemovedFragments: false,
  });
  assert.equal(resSwap.hunks.length, 0);
  assert.ok(resSwap.reorderedSavedChars >= blockA.length);

  // 2. Genuine deletion D alongside pure reorder A <-> B preserves only D
  const prevDel = `${blockA}\n\n${blockD}\n\n${blockB}`;
  const currDel = `${blockB}\n\n${blockA}`;
  const resDel = filterReorderedFrozenTailHunks(diffTextHunks(prevDel, currDel), currDel, {
    suppressRemovedFragments: false,
  });
  assert.equal(resDel.hunks.length, 1);
  assert.equal(resDel.hunks[0].changeKind, 'removed');
  assert.equal(resDel.hunks[0].beforeText, blockD);
  assert.equal(resDel.hunks[0].afterText, '');

  // 3. Modified hunk where afterText partially strips reordered blockA must NOT truncate beforeText to nextAfter.length
  const fullLongBefore = 'GENUINELY_REPLACED_LONG_BEFORE_DESCRIPTION_THAT_MUST_NOT_BE_TRUNCATED_AT_ALL';
  const resNoTrunc = filterReorderedFrozenTailHunks(
    [
      {
        changeKind: 'modified',
        beforeText: fullLongBefore,
        afterText: `${blockA}\n\nNEW`,
        afterStart: 0,
        afterEnd: blockA.length + 5,
        bLineStart: 0,
        bLineEnd: 3,
      },
      {
        changeKind: 'removed',
        beforeText: blockA,
        afterText: '',
        afterStart: 0,
        afterEnd: 0,
        bLineStart: 3,
        bLineEnd: 3,
      },
    ],
    `${blockA}\n\nNEW`,
    { suppressRemovedFragments: false }
  );
  assert.equal(resNoTrunc.hunks.length, 1);
  assert.equal(resNoTrunc.hunks[0].afterText, 'NEW');
  assert.equal(resNoTrunc.hunks[0].beforeText, fullLongBefore);

  // 4. Shifted tail rolling card (>= 2400 chars) keeps genuine deletion and drops pure reorder
  const filler = 'Static immutable archive context line for rolling card padding.\n'.repeat(45);
  const prevCard = `${filler}\n${blockA}\n\n${blockD}\n\n${blockB}`;
  const currCard = `${filler}\n${blockB}\n\n${blockA}`;
  assert.ok(currCard.length >= 2400);
  const prevMsgs = [
    { role: 'system', content: 'Rule 0' },
    { role: 'system', content: 'Rule 1' },
    { role: 'system', content: 'Past 0' },
    { role: 'system', content: 'Past 1' },
    { role: 'system', content: 'Static Depth Card A '.repeat(4) },
    { role: 'system', content: 'Static Depth Card B '.repeat(4) },
    { role: 'user', content: prevCard },
    { role: 'user', removable: true, content: '[Memory]\nStable' },
  ];
  const currMsgs = [
    ...prevMsgs.slice(0, 4),
    { role: 'assistant', content: 'New reply' },
    { role: 'user', content: 'New input' },
    prevMsgs[4],
    prevMsgs[5],
    { role: 'user', content: currCard },
    prevMsgs[7],
  ];
  const dShiftDel = extractPrefixDiff(prevMsgs, currMsgs, { chatMessageIds: new Set() });
  assert.equal(dShiftDel.shiftedTailInPrefix, 4);
  assert.equal(dShiftDel.hunks.length, 1);
  assert.equal(dShiftDel.hunks[0].changeKind, 'removed');
  assert.equal(dShiftDel.hunks[0].beforeText, blockD);
});

test('v0.7.0-L1: buildCandidateBoundaries handles CRLF markdown headings and preserves offsets', () => {
  const doc = '## 기본 규칙\r\n항상 한국어로 답하라.\r\n\r\n## 현재 퀘스트\r\n- 고블린 처치\r\n\r\n## 말투\r\n친절하게.\r\n';
  const target = '- 고블린 처치';
  const idx = doc.indexOf(target);
  const cands = buildCandidateBoundaries(doc, idx, idx + target.length);
  const l2 = cands.find((c) => c.level === 'L2_section');
  assert.ok(l2);
  assert.equal(l2.enclosingHeading, '현재 퀘스트');
  assert.equal(doc.slice(l2.start, l2.end), '## 현재 퀘스트\r\n- 고블린 처치');
  assert.equal(l2.text, '## 현재 퀘스트\r\n- 고블린 처치');
});

test('v0.7.0-M12a: paragraph-first reorder cancellation prevents double-cancelling a shared line in a new entry', () => {
  const sharedHeader =
    '[Equipment Ledger] Standard iron expedition pack issued by the northern garrison quartermaster for scouting missions.';
  const movedBody =
    'Includes dry rations, flint striker, brass compass, oil lantern, and sealed dispatch satchel bound with leather straps.';
  const newBody = 'Added enchanted silver rapier and moonlight cloak assigned exclusively to Elena.';
  const movedPara = `${sharedHeader}\n${movedBody}`;
  const newPara = `${sharedHeader}\n${newBody}`;
  const anchor =
    '[Record Anchor] Unchanged archival summary block separating moved equipment entries from the newly appended section.';

  // Earlier added hunk contains a NEW entry reusing `sharedHeader`; later added hunk is the moved `movedPara`.
  // Pass 2a must reserve `movedPara` whole first so `sharedHeader` is NOT cancelled twice and `newPara` survives intact.
  const res = filterReorderedFrozenTailHunks(
    [
      {
        changeKind: 'added',
        beforeText: '',
        afterText: `${newPara}\n\n${anchor}`,
        afterStart: 0,
        afterEnd: newPara.length + anchor.length + 2,
        bLineStart: 0,
        bLineEnd: 4,
      },
      {
        changeKind: 'added',
        beforeText: '',
        afterText: movedPara,
        afterStart: newPara.length + anchor.length + 4,
        afterEnd: newPara.length + anchor.length + 4 + movedPara.length,
        bLineStart: 5,
        bLineEnd: 7,
      },
      {
        changeKind: 'removed',
        beforeText: movedPara,
        afterText: '',
        afterStart: 0,
        afterEnd: 0,
        bLineStart: 7,
        bLineEnd: 7,
      },
    ],
    `${newPara}\n\n${anchor}\n\n${movedPara}`,
    { suppressRemovedFragments: false }
  );

  assert.equal(res.hunks.length, 1);
  assert.equal(res.hunks[0].changeKind, 'added');
  assert.equal(res.hunks[0].afterText, `${newPara}\n\n${anchor}`);

  // Pure A -> B to B -> A swap still emits 0 hunks
  const swapPrev = `${movedPara}\n\n${anchor}`;
  const swapCurr = `${anchor}\n\n${movedPara}`;
  const swapRes = filterReorderedFrozenTailHunks(diffTextHunks(swapPrev, swapCurr), swapCurr, {
    suppressRemovedFragments: false,
  });
  assert.equal(swapRes.hunks.length, 0);
});

test('v0.7.0-M12b: compactCombined hunks count large beforeText length in changedChars and changeRatio', () => {
  const movedA =
    '[Moved Block A] Archival expedition note describing the northern harbor supply lines and lighthouse signals across winter.';
  const movedB =
    '[Moved Block B] Archival garrison note recording western citadel patrol schedules and courier changeover stations.';
  const largeReplaced = Array.from(
    { length: 30 },
    (_, i) => `Legacy replaced record #${i}: obsolete chronicle details that were completely rewritten on this turn.`
  ).join('\n');
  assert.ok(largeReplaced.length > 2500);
  const replacement = 'Short new state.';
  const filler = 'Static immutable archive context line for rolling card padding.\n'.repeat(40);

  // 1. Shifted tail rolling card in extractPrefixDiff (produces 1 compactCombined modified hunk with huge beforeText and 16-char afterText)
  const prevCard = `${filler}\n${largeReplaced}\n\n${movedB}\n\n${movedA}`;
  const currCard = `${filler}\n${movedA}\n\n${replacement}\n\n${movedB}`;
  assert.ok(currCard.length >= 2400);
  const direct = filterReorderedFrozenTailHunks(diffTextHunks(prevCard, currCard), currCard, {
    suppressRemovedFragments: false,
  });
  assert.equal(direct.hunks.length, 1);
  assert.equal(direct.hunks[0].compactCombined, true);
  assert.equal(direct.hunks[0].afterText, replacement);
  assert.ok(direct.hunks[0].beforeText.length >= largeReplaced.length);

  const prevMsgs = [
    { role: 'system', content: 'Rule 0' },
    { role: 'system', content: 'Rule 1' },
    { role: 'system', content: 'Past 0' },
    { role: 'system', content: 'Past 1' },
    { role: 'system', content: 'Static Depth Card A '.repeat(4) },
    { role: 'system', content: 'Static Depth Card B '.repeat(4) },
    { role: 'user', content: prevCard },
    { role: 'user', removable: true, content: '[Memory]\nStable' },
  ];
  const currMsgs = [
    ...prevMsgs.slice(0, 4),
    { role: 'assistant', content: 'New reply' },
    { role: 'user', content: 'New input' },
    prevMsgs[4],
    prevMsgs[5],
    { role: 'user', content: currCard },
    prevMsgs[7],
  ];
  const dShift = extractPrefixDiff(prevMsgs, currMsgs, { chatMessageIds: new Set() });
  assert.equal(dShift.shiftedTailInPrefix, 4);
  assert.equal(dShift.hunks.length, 1);
  assert.ok(
    dShift.changedChars >= largeReplaced.length,
    `Expected shifted tail changedChars >= ${largeReplaced.length}, got ${dShift.changedChars}`
  );
  assert.ok(dShift.changeRatio >= 0.3, `Expected changeRatio >= 0.3, got ${dShift.changeRatio}`);

  // 2. extractFrozenTailSlotDiffs with compactCombined hunk
  const frozenPrev = [{ role: 'system', content: 'Prefix' }, { role: 'system', content: prevCard }];
  const frozenCurr = [{ role: 'system', content: 'Prefix' }, { role: 'system', content: currCard }];
  const dFrozen = extractFrozenTailSlotDiffs(
    frozenPrev,
    frozenCurr,
    [{ negOffset: 1, role: 'system', action: 'freeze_base_and_diff', updateMode: 'replace_state', baseMessage: frozenPrev[1] }],
    { totalPrevChars: prevCard.length }
  );
  assert.equal(dFrozen.hunks.length, 1);
  assert.ok(
    dFrozen.changedChars >= largeReplaced.length,
    `Expected frozen tail changedChars >= ${largeReplaced.length}, got ${dFrozen.changedChars}`
  );
  assert.ok(
    dFrozen.changedChars / prevCard.length >= 0.3,
    `Expected frozen tail ratio >= 0.3, got ${dFrozen.changedChars / prevCard.length}`
  );
});

test('movingCardMiss: omitted/false debugLogging skips diagnostics and returns null', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const prevCard = { role: 'system', content: 'ALPHA-'.repeat(450) };
  const currCard = { role: 'system', content: 'OMEGA-'.repeat(450) };
  const prev = [a0, prevCard, u1];
  const curr = [a0, u1, a1, currCard, u2];

  assert.equal(extractPrefixDiff(prev, curr, { chatMessageIds }).movingCardMiss, null);
  assert.equal(
    extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: false }).movingCardMiss,
    null
  );
});

test('movingCardMiss: single-side early-return gap still reports unmatched large card', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const shared = { role: 'system', content: 'S'.repeat(120) };
  const addedLarge = { role: 'system', content: 'L'.repeat(2600) };

  const prev = [a0, shared, u1];
  const curr = [a0, u1, a1, shared, addedLarge, u2];
  const diff = extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: true });
  assert.equal(diff.shiftedTailInPrefix, 1);
  assert.deepEqual(diff.movingCardMiss, {
    prevLarge: 0,
    currLarge: 1,
    currLargeTok: estimateTokens(addedLarge.content),
  });
});

test('movingCardMiss: two-gap merge sums counters and merges maxLcpPct', () => {
  const u0 = { role: 'user', memo: 'u0', content: 'hello' };
  const a0 = { role: 'assistant', memo: 'a0', content: 'hi' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'ok' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const chatMessageIds = new Set(['u0', 'a0', 'u1', 'a1', 'u2']);

  // Between-turns gap (gap 2): headMismatch (~20% LCP, < 260 chars shared)
  const g2Prev = { role: 'system', content: 'H'.repeat(50) + 'A'.repeat(2450) };
  const g2Curr = { role: 'system', content: 'H'.repeat(50) + 'B'.repeat(2450) };
  // Trailing depth gap (gap 1): halfPrefixFail (~40% LCP, >= 260 chars shared, < 50% shared)
  const g1Prev = { role: 'system', content: 'P'.repeat(1000) + 'X'.repeat(1500) };
  const g1Curr = { role: 'system', content: 'P'.repeat(1000) + 'Y'.repeat(1500) };

  const prev = [u0, g2Prev, a0, g1Prev, u1];
  const curr = [u0, a0, u1, g2Curr, a1, g1Curr, u2];
  const diff = extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: true });

  assert.equal(diff.shiftedTailInPrefix, 0);
  assert.deepEqual(diff.movingCardMiss, {
    prevLarge: 2,
    currLarge: 2,
    currLargeTok: estimateTokens(g2Curr.content) + estimateTokens(g1Curr.content),
    halfPrefixFail: 1,
    headMismatch: 1,
    maxLcpPct: 40,
    maxLineOverlapPct: 0,
  });

  // Flip LCP dominance so gap 2 (headMismatch at 8%, wait 300 > 260 so test gap 1 lower)
  const g2LowPrev = { role: 'system', content: 'Q'.repeat(200) + 'A'.repeat(2300) }; // 8%
  const g2LowCurr = { role: 'system', content: 'Q'.repeat(200) + 'B'.repeat(2300) };
  const g1HighPrev = { role: 'system', content: 'R'.repeat(1100) + 'X'.repeat(1400) }; // 44%
  const g1HighCurr = { role: 'system', content: 'R'.repeat(1100) + 'Y'.repeat(1400) };
  const dFlip = extractPrefixDiff(
    [u0, g2LowPrev, a0, g1HighPrev, u1],
    [u0, a0, u1, g2LowCurr, a1, g1HighCurr, u2],
    { chatMessageIds, debugLogging: true }
  );
  assert.equal(dFlip.movingCardMiss.maxLcpPct, 44);
  assert.equal(dFlip.movingCardMiss.halfPrefixFail, 1);
  assert.equal(dFlip.movingCardMiss.headMismatch, 1);
});

test('movingCardMiss: excludes pre-chat static blocks (i < chatStart) and pre-chat-only ambiguous keys', () => {
  const preHeader = 'STATIC-PRECHAT-'.repeat(25);
  const pre1 = { role: 'system', content: preHeader + '1'.repeat(2200) };
  const pre2 = { role: 'system', content: preHeader + '2'.repeat(2200) };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'ok' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const chatMessageIds = new Set(['u1', 'a1', 'u2']);

  const prev = [pre1, pre2, u1];
  const curr = [pre1, pre2, u1, a1, u2];
  const diff = extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: true });
  assert.equal(diff.movingCardMiss, null);
});

test('movingCardMiss: reports headMismatch, halfPrefixFail, removableBlocked, ambiguousHead, and stationaryCopy accurately without altering diff output', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };

  const hmPrev = { role: 'system', name: 'hm', content: 'M'.repeat(100) + 'A'.repeat(2400) };
  const hmCurr = { role: 'system', name: 'hm', content: 'M'.repeat(100) + 'B'.repeat(2400) };
  const hpPrev = { role: 'system', name: 'hp', content: 'K'.repeat(900) + 'C'.repeat(1600) };
  const hpCurr = { role: 'system', name: 'hp', content: 'K'.repeat(900) + 'D'.repeat(1600) };
  const remPrev = { role: 'system', memo: 'lorebook', name: 'rem', removable: true, content: 'Z'.repeat(2500) };
  const remCurr = { role: 'system', memo: 'lorebook', name: 'rem', removable: true, content: 'W'.repeat(2500) };
  const ambHead = 'AMB-HEAD-'.repeat(35);
  const ambPrev1 = { role: 'system', name: 'amb', content: ambHead + '1'.repeat(2300) };
  const ambPrev2 = { role: 'system', name: 'amb', content: ambHead + '2'.repeat(2300) };
  const ambCurr = { role: 'system', name: 'amb', content: ambHead + '3'.repeat(2300) };

  const prev = [a0, hmPrev, hpPrev, remPrev, ambPrev1, ambPrev2, u1];
  const curr = [a0, u1, a1, hmCurr, hpCurr, remCurr, ambCurr, u2];
  const baseDiff = extractPrefixDiff(prev, curr, { chatMessageIds });
  const diagDiff = extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: true });

  assert.equal(diagDiff.shiftedTailInPrefix, baseDiff.shiftedTailInPrefix);
  assert.deepEqual(diagDiff.hunks, baseDiff.hunks);
  assert.deepEqual(diagDiff.movingCardMiss, {
    prevLarge: 5,
    currLarge: 4,
    currLargeTok:
      estimateTokens(hmCurr.content) +
      estimateTokens(hpCurr.content) +
      estimateTokens(remCurr.content) +
      estimateTokens(ambCurr.content),
    removableBlocked: 2,
    ambiguousHead: 1,
    halfPrefixFail: 1,
    headMismatch: 1,
    maxLcpPct: 36,
    maxLineOverlapPct: 0,
  });
  // Verify zero-PII numeric-only values
  for (const val of Object.values(diagDiff.movingCardMiss)) {
    assert.equal(typeof val, 'number');
  }

  // Stationary copy case: card stays at prevIdx=1 while edited copy appears in curr gap
  const statPrev = { role: 'system', name: 'st', content: 'ST-'.repeat(120) + '1'.repeat(2200) };
  const statCurr = { role: 'system', name: 'st', content: 'ST-'.repeat(120) + '2'.repeat(2200) };
  const dStat = extractPrefixDiff(
    [a0, statPrev, u1],
    [a0, statPrev, u1, a1, statCurr, u2],
    { chatMessageIds, debugLogging: true }
  );
  assert.deepEqual(dStat.movingCardMiss, {
    prevLarge: 1,
    currLarge: 1,
    currLargeTok: estimateTokens(statCurr.content),
    stationaryCopy: 1,
  });
});

test('movingCardMiss: reordered identical cards and stationary duplicate copies do not miscount headMismatch', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };

  // 1. Reordered identical large cards: [a0, A, B, u1] -> [a0, u1, a1, B, A, u2]
  const cardA = { role: 'system', name: 'card', content: 'CARD-A-'.repeat(400) };
  const cardB = { role: 'system', name: 'card', content: 'CARD-B-'.repeat(400) };
  const reorderPrev = [a0, cardA, cardB, u1];
  const reorderCurr = [a0, u1, a1, cardB, cardA, u2];
  const reorderBase = extractPrefixDiff(reorderPrev, reorderCurr, { chatMessageIds, debugLogging: false });
  const reorderDiag = extractPrefixDiff(reorderPrev, reorderCurr, { chatMessageIds, debugLogging: true });
  assert.equal(reorderDiag.shiftedTailInPrefix, reorderBase.shiftedTailInPrefix);
  assert.deepEqual(reorderDiag.movingCardMiss, {
    prevLarge: 1,
    currLarge: 1,
    currLargeTok: estimateTokens(cardB.content),
  });
  assert.equal(reorderDiag.movingCardMiss.headMismatch, undefined);
  assert.equal(reorderDiag.movingCardMiss.maxLcpPct, undefined);

  // 2. Stationary duplicate copy: [a0, card, u1] -> [a0, card, u1, a1, card, u2]
  const dupCard = { role: 'system', name: 'dup', content: 'DUP-CARD-'.repeat(300) };
  const dupPrev = [a0, dupCard, u1];
  const dupCurr = [a0, dupCard, u1, a1, dupCard, u2];
  const dupBase = extractPrefixDiff(dupPrev, dupCurr, { chatMessageIds, debugLogging: false });
  const dupDiag = extractPrefixDiff(dupPrev, dupCurr, { chatMessageIds, debugLogging: true });
  assert.equal(dupDiag.shiftedTailInPrefix, dupBase.shiftedTailInPrefix);
  assert.deepEqual(dupDiag.movingCardMiss, {
    prevLarge: 1,
    currLarge: 1,
    currLargeTok: estimateTokens(dupCard.content),
    stationaryCopy: 1,
  });
  assert.equal(dupDiag.movingCardMiss.headMismatch, undefined);
  assert.equal(dupDiag.movingCardMiss.maxLcpPct, undefined);
});

test('v0.7.7-P1: matchCardGap pairs moved cards even when omitted===0 and prevIdx >= foundIdx (no tail duplicate or fake removal)', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const sys0 = { role: 'system', name: 'base', content: 'BASE-'.repeat(400) };
  const drop1 = { role: 'system', name: 'drop1', content: 'DROP1-'.repeat(20) };
  const drop2 = { role: 'system', name: 'drop2', content: 'DROP2-'.repeat(20) };
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const cardA = { role: 'system', name: 'cA', content: 'CARD-A-'.repeat(400) };
  const cardB = { role: 'system', name: 'cB', content: 'CARD-B-'.repeat(400) };
  const cardC = { role: 'system', name: 'cC', content: 'CARD-C-'.repeat(400) };

  // Earlier system messages drop so foundIdx (index of u1 in curr) moves to 2,
  // while prevIdx for cardA/cardB/cardC in prev is 4/5/6.
  // Two new messages (u1@2, a1@3) precede the moved cards in curr -> cardA/cardB/cardC
  // land at indices 4/5/6 — the exact same absolute indices as in prev, yet >= foundIdx!
  const prev = [sys0, drop1, drop2, a0, cardA, cardB, cardC, u1];
  const curr = [sys0, a0, u1, a1, cardA, cardB, cardC, u2];

  const diff = extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: true });
  assert.equal(diff.shiftedTailInPrefix, 3);
  assert.deepEqual(
    diff.newTailMessages.map((m) => m.memo || m.name),
    ['a1', 'u2']
  );
  assert.equal(
    diff.hunks.filter((h) => h.changeKind === 'removed' && (h.beforeText || '').includes('CARD-')).length,
    0
  );
  assert.equal(diff.movingCardMiss, null);
});

test('v0.7.7-P1: matchCardGap prevents changeRatio inflation when omitted===0 and edited card lands at same index >= foundIdx', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const sys0 = { role: 'system', name: 'base', content: 'BASE-'.repeat(400) };
  const drop1 = { role: 'system', name: 'drop1', content: 'DROP1-'.repeat(10) };
  const drop2 = { role: 'system', name: 'drop2', content: 'DROP2-'.repeat(10) };
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const sharedHead = 'MEM-HEAD-'.repeat(40);
  const cardsPrev = Array.from({ length: 4 }, (_, i) => ({
    role: 'system',
    name: `m${i}`,
    content: sharedHead + '\n' + Array.from({ length: 50 }, (_, j) => `SLOT-${i}-LINE-${j}`).join('\n').padEnd(2800, 'x'),
  }));
  const cardsCurr = cardsPrev.map((c, i) =>
    i === 0 ? { ...c, content: c.content + '\nUPDATED_LINE_123' } : c
  );

  // foundIdx = 2 (u1 in curr); prev indices 4..7 match curr indices 4..7 (>= foundIdx)
  const prev = [sys0, drop1, drop2, a0, ...cardsPrev, u1];
  const curr = [sys0, a0, u1, a1, ...cardsCurr, u2];

  const diff = extractPrefixDiff(prev, curr, { chatMessageIds, debugLogging: true });
  assert.equal(diff.shiftedTailInPrefix, 4);
  assert.deepEqual(
    diff.newTailMessages.map((m) => m.memo || m.name),
    ['a1', 'u2']
  );
  assert.ok(diff.changeRatio < 0.05, `expected low changeRatio, got ${diff.changeRatio}`);
  assert.equal(diff.movingCardMiss, null);
});

test('v0.7.17-P2: order-preserving moving-card continuity fallback matches top-edited and FIFO cards and rejects unsafe candidates', () => {
  const chatMessageIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const sys0 = { role: 'system', content: 'S'.repeat(8000) };
  const a0 = { role: 'assistant', memo: 'a0', content: 'start' };
  const u1 = { role: 'user', memo: 'u1', content: 'go' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply' };
  const u2 = { role: 'user', memo: 'u2', content: 'next' };
  const head = 'MEMORY-HEADER: ' + 'H'.repeat(280);

  // 1) Positive: large top-edited moving card (~40K chars, LCP < 10%, > 95% ordered survival)
  const bodyLines = Array.from({ length: 42 }, (_, i) => `Body paragraph ${i}: ` + String.fromCharCode(65 + (i % 26)).repeat(920));
  const topOld = { role: 'system', content: [head, 'TOP_LINE_A: old_value_1', 'TOP_LINE_B: old_value_2', ...bodyLines].join('\n') };
  const topNew = { role: 'system', content: [head, 'TOP_LINE_A: new_value_1', 'TOP_LINE_B: new_value_2', ...bodyLines].join('\n') };
  const posNoDiag = extractPrefixDiff([sys0, a0, topOld, u1], [sys0, a0, u1, a1, topNew, u2], { chatMessageIds, debugLogging: false });
  const posDiag = extractPrefixDiff([sys0, a0, topOld, u1], [sys0, a0, u1, a1, topNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(posDiag.shiftedTailInPrefix, 1);
  assert.equal(posDiag.movingCardMiss, null);
  assert.equal(posDiag.hunks.length, 1);
  assert.ok(posDiag.changeRatio < 0.02, `expected tiny changeRatio, got ${posDiag.changeRatio}`);
  assert.deepEqual(posDiag.hunks, posNoDiag.hunks);
  assert.equal(posDiag.shiftedTailInPrefix, posNoDiag.shiftedTailInPrefix);
  assert.equal(posDiag.changeRatio, posNoDiag.changeRatio);

  // 2) Positive: FIFO rolling-window moving card (top line dropped + bottom line appended, ~90% survival)
  const fifoLines = Array.from({ length: 20 }, (_, i) => `FIFO-${i}: ` + 'F'.repeat(160));
  const fifoOld = { role: 'system', content: [head, 'FIFO-OLD-FIRST: ' + 'O'.repeat(160), ...fifoLines].join('\n') };
  const fifoNew = { role: 'system', content: [head, ...fifoLines, 'FIFO-NEW-LAST: ' + 'N'.repeat(160)].join('\n') };
  const fifoDiff = extractPrefixDiff([sys0, a0, fifoOld, u1], [sys0, a0, u1, a1, fifoNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(fifoDiff.shiftedTailInPrefix, 1);
  assert.equal(fifoDiff.movingCardMiss, null);
  assert.ok(fifoDiff.changeRatio < 0.1, `expected low changeRatio, got ${fifoDiff.changeRatio}`);

  // 3) Negative: reversed/shuffled lines (100% unordered overlap, broken order) must be rejected
  const shufLines = Array.from({ length: 16 }, (_, i) => `SHUF-${i}: ` + 'X'.repeat(160));
  const shufOld = { role: 'system', content: [head, ...shufLines].join('\n') };
  const shufNew = { role: 'system', content: [head, ...[...shufLines].reverse()].join('\n') };
  const shufDiff = extractPrefixDiff([sys0, a0, shufOld, u1], [sys0, a0, u1, a1, shufNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(shufDiff.shiftedTailInPrefix, 0);
  assert.equal(shufDiff.movingCardMiss.halfPrefixFail, 1);
  assert.equal(shufDiff.movingCardMiss.maxLineOverlapPct, 100);

  // 4) Negative: repetitive filler lines + large rewritten narrative (>25% chars changed despite >75% line overlap)
  const fillerLines = Array.from({ length: 20 }, (_, i) => `---`);
  const narrOld = { role: 'system', content: [head, ...fillerLines, 'OLD_NARRATIVE: ' + 'A'.repeat(2800)].join('\n') };
  const narrNew = { role: 'system', content: [head, ...fillerLines, 'NEW_NARRATIVE: ' + 'B'.repeat(2800)].join('\n') };
  const narrDiff = extractPrefixDiff([sys0, a0, narrOld, u1], [sys0, a0, u1, a1, narrNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(narrDiff.shiftedTailInPrefix, 0);
  assert.equal(narrDiff.movingCardMiss.halfPrefixFail, 1);
  assert.ok(narrDiff.movingCardMiss.maxLineOverlapPct >= 75);

  // 5) Negative: low-overlap heavy rewrite (~30% overlap) must be rejected
  const shared8 = Array.from({ length: 8 }, (_, i) => `Keep-${i}: ` + 'K'.repeat(130));
  const lowOld = { role: 'system', content: [head, ...Array.from({ length: 16 }, (_, i) => `Old-${i}: ` + 'O'.repeat(130)), ...shared8].join('\n') };
  const lowNew = { role: 'system', content: [head, ...Array.from({ length: 16 }, (_, i) => `New-${i}: ` + 'N'.repeat(130)), ...shared8].join('\n') };
  const lowDiff = extractPrefixDiff([sys0, a0, lowOld, u1], [sys0, a0, u1, a1, lowNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(lowDiff.shiftedTailInPrefix, 0);
  assert.equal(lowDiff.movingCardMiss.halfPrefixFail, 1);

  // 6) Negative: length ratio violation (minLen / maxLen < 0.75) must be rejected when falling back past halfPrefix
  const lenBase = Array.from({ length: 18 }, (_, i) => `Len-${i}: ` + 'L'.repeat(140));
  const lenOld = { role: 'system', content: [head, 'TOP: old', ...lenBase].join('\n') };
  const lenNew = { role: 'system', content: [head, 'TOP: new', ...lenBase, 'EXTRA: ' + 'E'.repeat(1600)].join('\n') };
  const lenDiff = extractPrefixDiff([sys0, a0, lenOld, u1], [sys0, a0, u1, a1, lenNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(lenDiff.shiftedTailInPrefix, 0);
  assert.equal(lenDiff.movingCardMiss.halfPrefixFail, 1);

  // 7) Negative: existing guards (ambiguous head, stationary copy, live chat memo, removable non-memory, multimodal)
  const ambOld1 = { ...topOld };
  const ambOld2 = { ...topOld, content: topOld.content + '\nDUP' };
  const ambDiff = extractPrefixDiff([sys0, a0, ambOld1, ambOld2, u1], [sys0, a0, u1, a1, topNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(ambDiff.shiftedTailInPrefix, 0);
  assert.equal(ambDiff.movingCardMiss.ambiguousHead, 1);

  const statDiff = extractPrefixDiff([sys0, a0, topOld, u1], [sys0, a0, topOld, u1, a1, topNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(statDiff.shiftedTailInPrefix, 0);
  assert.equal(statDiff.movingCardMiss.stationaryCopy, 1);

  const remOld = { ...topOld, memo: 'lorebook', removable: true };
  const remNew = { ...topNew, memo: 'lorebook', removable: true };
  const remDiff = extractPrefixDiff([sys0, a0, remOld, u1], [sys0, a0, u1, a1, remNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(remDiff.shiftedTailInPrefix, 0);
  assert.equal(remDiff.movingCardMiss.removableBlocked, 2);

  const mmOld = { ...topOld, multimodals: [{ type: 'image', base64: 'AAA' }] };
  const mmNew = { ...topNew, multimodals: [{ type: 'image', base64: 'AAA' }] };
  const mmDiff = extractPrefixDiff([sys0, a0, mmOld, u1], [sys0, a0, u1, a1, mmNew, u2], { chatMessageIds, debugLogging: true });
  assert.equal(mmDiff.shiftedTailInPrefix, 0);
});

test('v0.7.17-M1: filterReorderedFrozenTailHunks preserves cross-section moves when preserveCrossSectionMoves is enabled while cancelling same-section reorders', () => {
  const quest =
    '- Retrieve the surveyor’s notes from the library and bring them back to the navigator at the port.';
  const q2 =
    '- Ask the captain about the mysterious ship that passed through the bay last week.';
  const q3 =
    '- Pick up the shipment of rare medicines from the apothecary outside the city walls.';
  const jA =
    '- Journal Entry A: The crew repaired the starboard rudder before the northern storm arrived at dawn.';
  const jB =
    '- Journal Entry B: The quartermaster counted the remaining water barrels beside the lighthouse pier.';
  const prevDoc = [
    '# Memory',
    '## Active Quests',
    quest,
    q2,
    '## Completed Quests',
    q3,
    '## Journal',
    jA,
    '',
    jB,
  ].join('\n');
  const currDoc = [
    '# Memory',
    '## Active Quests',
    q2,
    '## Completed Quests',
    quest,
    q3,
    '## Journal',
    jB,
    '',
    jA,
  ].join('\n');
  const raw = diffTextHunks(prevDoc, currDoc);
  const res = filterReorderedFrozenTailHunks(raw, currDoc, {
    prevText: prevDoc,
    preserveCrossSectionMoves: true,
    suppressRemovedFragments: false,
  });
  assert.equal(
    res.hunks.some((h) => h.changeKind === 'removed' && h.beforeText.includes('surveyor’s notes')),
    true,
    'cross-section removal from Active Quests must be preserved'
  );
  assert.equal(
    res.hunks.some((h) => h.changeKind !== 'removed' && h.afterText.includes('surveyor’s notes')),
    true,
    'cross-section insertion into Completed Quests must be preserved'
  );
  assert.equal(
    res.hunks.some((h) => h.beforeText.includes('Journal Entry') || h.afterText.includes('Journal Entry')),
    false,
    'pure same-section reorder inside Journal must still cancel'
  );
});

test('v0.7.17-R2: XML sibling reorder cancels, cross-container XML move preserves, DP pure-insertion cursor is exact, and innermost destination hints survive', () => {
  // MINOR #4: Swapping two complete <entry> blocks inside <memory> cancels, moving across <active> -> <completed> preserves
  const entryA =
    '<entry id="1">The courier delivered the sealed harbor ledger before the lighthouse fogbell sounded at midnight.</entry>';
  const entryB =
    '<entry id="2">The quartermaster inspected the cedar crates stacked beside the eastern drydock gate at sunrise.</entry>';
  const entryC =
    '<entry id="3">The archivist catalogued three copper astrolabes wrapped inside oiled canvas on the upper shelf.</entry>';
  const xmlSwapPrev = `<memory>\n${entryA}\n\n${entryB}\n\n${entryC}\n</memory>`;
  const xmlSwapCurr = `<memory>\n${entryB}\n\n${entryA}\n\n${entryC}\n</memory>`;
  const xmlSwapRes = filterReorderedFrozenTailHunks(diffTextHunks(xmlSwapPrev, xmlSwapCurr), xmlSwapCurr, {
    prevText: xmlSwapPrev,
    preserveCrossSectionMoves: true,
    suppressRemovedFragments: false,
  });
  assert.equal(xmlSwapRes.hunks.length, 0, 'swapping sibling <entry> elements inside <memory> must cancel to 0 hunks');

  const xmlMovePrev = `<memory>\n<active>\n${entryA}\n\n${entryB}\n</active>\n<completed>\n${entryC}\n</completed>\n</memory>`;
  const xmlMoveCurr = `<memory>\n<active>\n${entryB}\n</active>\n<completed>\n${entryA}\n\n${entryC}\n</completed>\n</memory>`;
  const xmlMoveRes = filterReorderedFrozenTailHunks(diffTextHunks(xmlMovePrev, xmlMoveCurr), xmlMoveCurr, {
    prevText: xmlMovePrev,
    preserveCrossSectionMoves: true,
    suppressRemovedFragments: false,
  });
  assert.equal(
    xmlMoveRes.hunks.some((h) => h.changeKind === 'removed' && h.beforeText.includes('harbor ledger')),
    true,
    'moving <entry> from <active> to <completed> must preserve removal'
  );
  assert.equal(
    xmlMoveRes.hunks.some((h) => h.changeKind !== 'removed' && h.afterText.includes('harbor ledger')),
    true,
    'moving <entry> from <active> to <completed> must preserve insertion'
  );

  // MINOR #6: Multi-hunk DP diff reports exact beforeStart/beforeEnd on pure tail insertion
  const middleLines = Array.from({ length: 20 }, (_, i) => `Middle line ${i}: steady log entry for archive verification.`);
  const dpPrev = ['Top line removed during FIFO rotation.', ...middleLines].join('\n');
  const dpCurr = [...middleLines, 'Bottom line appended at the very end of the rolling card.'].join('\n');
  const dpHunks = diffTextHunks(dpPrev, dpCurr);
  const removedHunk = dpHunks.find((h) => h.changeKind === 'removed');
  const addedHunk = dpHunks.find((h) => h.changeKind === 'added');
  assert.ok(removedHunk, 'expected pure removal hunk');
  assert.ok(addedHunk, 'expected pure tail insertion hunk');
  assert.equal(removedHunk.afterStart, removedHunk.afterEnd, 'pure removal must have zero-length after span');
  assert.equal(addedHunk.beforeStart, dpPrev.length, 'pure tail insertion beforeStart must point at end of prevText');
  assert.equal(addedHunk.beforeEnd, dpPrev.length, 'pure tail insertion beforeEnd must point at end of prevText');

  // MAJOR #3 (unit): extractPrefixDiff preserves innermost section hints for [Bracket], large ## Heading, large <xml>, and <memory>-wrapped sections
  const sys0 = { role: 'system', content: 'STATIC_SYS '.repeat(40) };
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const movedQuest =
    '- Escort the cartographer across the basalt causeway before the lantern convoy departs at dusk.';
  const cardHead =
    'Session instructions: Use this archive to track the party and its quests as they move through the region. '.repeat(3);
  const filler = (label, n) =>
    Array.from(
      { length: n },
      (_, i) => `- ${label} ${i + 1}: Routine field report confirming supply wagons reached the northern ridge safely.`
    ).join('\n');

  const cases = [
    {
      name: 'bracket',
      prev: `${cardHead}\n[Active]\n${movedQuest}\n${filler('Active', 22)}\n[Completed]\n${filler('Done', 22)}`,
      curr: `${cardHead}\n[Active]\n${filler('Active', 22)}\n[Completed]\n${movedQuest}\n${filler('Done', 22)}`,
      srcKey: 'enclosingHeading',
      srcVal: 'Active',
      dstKey: 'enclosingHeading',
      dstVal: 'Completed',
    },
    {
      name: 'large-md',
      prev: `# Archive\n${cardHead}\n## Active Quests\n${movedQuest}\n${filler('Active', 45)}\n## Completed Quests\n${filler('Done', 45)}`,
      curr: `# Archive\n${cardHead}\n## Active Quests\n${filler('Active', 45)}\n## Completed Quests\n${movedQuest}\n${filler('Done', 45)}`,
      srcKey: 'enclosingHeading',
      srcVal: 'Active Quests',
      dstKey: 'enclosingHeading',
      dstVal: 'Completed Quests',
    },
    {
      name: 'large-xml',
      prev: `<archive>\n${cardHead}\n<active>\n${movedQuest}\n${filler('Active', 45)}\n</active>\n<completed>\n${filler('Done', 45)}\n</completed>\n</archive>`,
      curr: `<archive>\n${cardHead}\n<active>\n${filler('Active', 45)}\n</active>\n<completed>\n${movedQuest}\n${filler('Done', 45)}\n</completed>\n</archive>`,
      srcKey: 'enclosingTag',
      srcVal: 'active',
      dstKey: 'enclosingTag',
      dstVal: 'completed',
    },
    {
      name: 'xml-wrapped-md',
      prev: `<memory>\n${cardHead}\n## Active Quests\n${movedQuest}\n${filler('Active', 22)}\n## Completed Quests\n${filler('Done', 22)}\n</memory>`,
      curr: `<memory>\n${cardHead}\n## Active Quests\n${filler('Active', 22)}\n## Completed Quests\n${movedQuest}\n${filler('Done', 22)}\n</memory>`,
      srcKey: 'enclosingHeading',
      srcVal: 'Active Quests',
      dstKey: 'enclosingHeading',
      dstVal: 'Completed Quests',
    },
    {
      name: 'xml-wrapped-bracket',
      prev: `<memory>\n${cardHead}\n[Active]\n${movedQuest}\n${filler('Active', 22)}\n[Completed]\n${filler('Done', 22)}\n</memory>`,
      curr: `<memory>\n${cardHead}\n[Active]\n${filler('Active', 22)}\n[Completed]\n${movedQuest}\n${filler('Done', 22)}\n</memory>`,
      srcKey: 'enclosingHeading',
      srcVal: 'Active',
      dstKey: 'enclosingHeading',
      dstVal: 'Completed',
    },
  ];

  for (const c of cases) {
    const diff = extractPrefixDiff(
      [sys0, a0, { role: 'system', content: c.prev }, u1],
      [sys0, a0, u1, a1, { role: 'system', content: c.curr }, u2],
      { chatMessageIds: chatIds }
    );
    const rem = diff.hunks.find((h) => h.changeKind === 'removed' && h.beforeText.includes('cartographer'));
    const add = diff.hunks.find((h) => h.changeKind !== 'removed' && h.afterText.includes('cartographer'));
    assert.ok(rem, `${c.name}: removal hunk missing`);
    assert.ok(add, `${c.name}: addition hunk missing`);
    assert.equal(rem.hints[c.srcKey], c.srcVal, `${c.name}: removal hint mismatch`);
    assert.equal(add.hints[c.dstKey], c.dstVal, `${c.name}: addition hint mismatch`);
    if (c.dstKey === 'enclosingHeading') {
      assert.equal(add.hints.enclosingTag, null, `${c.name}: outer XML tag must not shadow inner heading`);
    }
  }
});

test('v0.7.18-P1: large ordinary msg_0 with 30 scattered edits across 2 sections coalesces to <=12 hunks losslessly without crossing sections', () => {
  const makeDoc = (edited) => {
    const chars = [];
    for (let i = 0; i < 15; i++) {
      chars.push(`- Character ${i}: ${edited ? `NEW_CHAR_STATUS_${i}` : `OLD_CHAR_STATUS_${i}`}`);
      chars.push(`  Unchanged character filler line A${i}: steady chronicle record in the archive ledger.`);
      chars.push(`  Unchanged character filler line B${i}: steady chronicle record in the archive ledger.`);
      chars.push(`  Unchanged character filler line C${i}: steady chronicle record in the archive ledger.`);
      chars.push(`  Unchanged character filler line D${i}: steady chronicle record in the archive ledger.`);
      chars.push(`  Unchanged character filler line E${i}: steady chronicle record in the archive ledger.`);
    }
    const world = [];
    for (let i = 0; i < 15; i++) {
      world.push(`- Region ${i}: ${edited ? `NEW_WORLD_STATE_${i}` : `OLD_WORLD_STATE_${i}`}`);
      world.push(`  Unchanged world filler line A${i}: constant geographic note stored in the compendium.`);
      world.push(`  Unchanged world filler line B${i}: constant geographic note stored in the compendium.`);
      world.push(`  Unchanged world filler line C${i}: constant geographic note stored in the compendium.`);
      world.push(`  Unchanged world filler line D${i}: constant geographic note stored in the compendium.`);
      world.push(`  Unchanged world filler line E${i}: constant geographic note stored in the compendium.`);
    }
    return ['# Archive', '## Characters', ...chars, '## World', ...world].join('\n');
  };
  const prevDoc = makeDoc(false);
  const currDoc = makeDoc(true);
  assert.ok(currDoc.length >= 4000, `expected large msg_0 doc, got ${currDoc.length}`);
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const chatIds = new Set(['a0', 'u1']);

  const diff = extractPrefixDiff(
    [{ role: 'system', content: prevDoc }, a0],
    [{ role: 'system', content: currDoc }, a0, u1],
    { chatMessageIds: chatIds }
  );
  assert.ok(diff.hunks.length > 0 && diff.hunks.length <= 12, `expected <=12 hunks, got ${diff.hunks.length}`);
  const allAfter = diff.hunks.map((h) => h.afterText).join('\n');
  for (let i = 0; i < 15; i++) {
    assert.ok(allAfter.includes(`NEW_CHAR_STATUS_${i}`), `missing NEW_CHAR_STATUS_${i}`);
    assert.ok(allAfter.includes(`NEW_WORLD_STATE_${i}`), `missing NEW_WORLD_STATE_${i}`);
  }
  for (const h of diff.hunks) {
    assert.ok(
      h.hints.enclosingHeading === 'Characters' || h.hints.enclosingHeading === 'World',
      `unexpected enclosingHeading: ${h.hints.enclosingHeading}`
    );
    const hasChar = h.afterText.includes('NEW_CHAR_STATUS_');
    const hasWorld = h.afterText.includes('NEW_WORLD_STATE_');
    assert.equal(hasChar && hasWorld, false, 'coalesced hunk must never cross section boundaries');
  }

  // <= 12 scattered edits must stay untouched (no coalescing)
  const makeSmall = (edited) => {
    const lines = ['# Archive', '## Characters'];
    for (let i = 0; i < 8; i++) {
      lines.push(`- Entry ${i}: ${edited ? `NEW_${i}` : `OLD_${i}`}`);
      for (let k = 0; k < 6; k++) {
        lines.push(`  Filler ${i}_${k}: unchanging archive padding line to exceed 4000 chars safely.`);
      }
    }
    return lines.join('\n');
  };
  const smallDiff = extractPrefixDiff(
    [{ role: 'system', content: makeSmall(false) }, a0],
    [{ role: 'system', content: makeSmall(true) }, a0, u1],
    { chatMessageIds: chatIds }
  );
  assert.equal(smallDiff.hunks.length, 8, '<=12 hunks must remain uncoalesced');
  assert.equal(smallDiff.hunks.some((h) => h.compactCombined), false);
});

test('v0.7.18-P3: extractPrefixDiff reports continuityFallbackMatched accurately', () => {
  const sys0 = { role: 'system', content: 'STATIC_SYS '.repeat(40) };
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);
  const head =
    'Session instructions: Use this archive to track the party and its quests across the region. '.repeat(3);
  const body = Array.from(
    { length: 36 },
    (_, i) => `Day ${i + 1}. Steady expedition record stored in the logbook with port watch details.`
  ).join('\n');

  // Continuity fallback case (top line edited right after head -> fails halfPrefix, passes continuity)
  const contPrev = [head, 'Location: Inn', body].join('\n');
  const contCurr = [head, 'Location: Pier', body].join('\n');
  const contDiff = extractPrefixDiff(
    [sys0, a0, { role: 'system', content: contPrev }, u1],
    [sys0, a0, u1, a1, { role: 'system', content: contCurr }, u2],
    { chatMessageIds: chatIds, debugLogging: true }
  );
  assert.equal(contDiff.shiftedTailInPrefix, 1);
  assert.equal(contDiff.continuityFallbackMatched, 1);

  // Normal half-prefix match case (edit only near bottom -> passes halfPrefix directly)
  const normPrev = [head, body, 'Tail: Alpha'].join('\n');
  const normCurr = [head, body, 'Tail: Beta'].join('\n');
  const normDiff = extractPrefixDiff(
    [sys0, a0, { role: 'system', content: normPrev }, u1],
    [sys0, a0, u1, a1, { role: 'system', content: normCurr }, u2],
    { chatMessageIds: chatIds, debugLogging: true }
  );
  assert.equal(normDiff.shiftedTailInPrefix, 1);
  assert.equal(normDiff.continuityFallbackMatched, 0);
});

test('v0.7.18-round2: M1 raw changedChars/changeRatio/prefixShare, M4 XML section boundaries & Pass 1 hints, N2 debugLogging gate', () => {
  const a0 = { role: 'assistant', memo: 'a0', content: 'opening' };
  const u1 = { role: 'user', memo: 'u1', content: 'turn 1' };
  const chatIds = new Set(['a0', 'u1', 'a1', 'u2']);

  // M1: 16 scattered HP edits separated by unchanged biographies keep raw changeRatio (~7%)
  const stats = (v) =>
    [
      '## Party',
      ...Array.from({ length: 16 }, (_, i) => [
        `Member ${i} HP: ${v ? 70 : 90}`,
        `Biography ${i}: ${'A member of the southern guard, trained at the old keep and a veteran of several expeditions. '.repeat(2)}`,
      ]).flat(),
    ].join('\n');
  const pStats = stats(0);
  const cStats = stats(1);
  const rawDelta = diffTextHunks(pStats, cStats).reduce(
    (sum, h) => sum + Math.max(h.beforeText.length, h.afterText.length),
    0
  );
  const statDiff = extractPrefixDiff(
    [{ role: 'system', content: pStats }, a0],
    [{ role: 'system', content: cStats }, a0, u1],
    { chatMessageIds: chatIds }
  );
  assert.equal(statDiff.changedChars, rawDelta, 'coalesced changedChars must match raw hunk delta');
  assert.ok(statDiff.changeRatio < 0.1, `expected low changeRatio, got ${statDiff.changeRatio}`);
  const shareSum = statDiff.hunks.reduce((sum, h) => sum + h.prefixShare, 0);
  assert.ok(Math.abs(shareSum - statDiff.changeRatio) < 1e-9, 'prefixShare sum must match raw changeRatio');
  assert.ok(statDiff.hunks.every((h) => h.hints.enclosingHeading === 'Party'), 'Pass 1 merged group must restore enclosingHeading');

  // M4: separate complete XML elements (<active> and <completed>) never coalesce together
  const xmlDoc = (v) => {
    const out = [
      `<active>Active task state version ${v ? 'two' : 'one'}</active>`,
      'Unchanged bridge line A between XML elements.',
      'Unchanged bridge line B between XML elements.',
      `<completed>Completed task state version ${v ? 'two' : 'one'}</completed>`,
      'Unchanged bridge line C after XML elements.',
    ];
    for (let i = 0; i < 12; i++) {
      out.push(`- Note ${i}: ${v ? `NEW_${i}` : `OLD_${i}`}`);
      for (let k = 0; k < 5; k++) {
        out.push(`  Filler ${i}_${k}: unchanging archive padding text to keep document large.`);
      }
    }
    return out.join('\n');
  };
  const xmlDiff = extractPrefixDiff(
    [{ role: 'system', content: xmlDoc(0) }, a0],
    [{ role: 'system', content: xmlDoc(1) }, a0, u1],
    { chatMessageIds: chatIds }
  );
  const activeHunk = xmlDiff.hunks.find((h) => h.afterText.includes('<active>'));
  const completedHunk = xmlDiff.hunks.find((h) => h.afterText.includes('<completed>'));
  assert.ok(activeHunk && completedHunk, 'both XML element hunks must be present');
  assert.notEqual(activeHunk, completedHunk, 'distinct complete XML elements must not coalesce');
  assert.equal(activeHunk.hints.enclosingTag, 'active');
  assert.equal(completedHunk.hints.enclosingTag, 'completed');

  // M4: rolling-memory sibling reorder filtering remains intact
  const sibA = '<entry>Alpha archive event that stays identical after reordering between turns for testing.</entry>';
  const sibB = '<entry>Beta archive event that stays identical after reordering between turns for testing.</entry>';
  const reorderPrev = `${sibA}\n${sibB}\nFooter unchanged.`;
  const reorderCurr = `${sibB}\n${sibA}\nFooter unchanged.`;
  const reordered = filterReorderedFrozenTailHunks(
    diffTextHunks(reorderPrev, reorderCurr),
    reorderCurr,
    { prevText: reorderPrev, preserveCrossSectionMoves: true }
  );
  assert.equal(reordered.hunks.length, 0, 'pure sibling XML reorder in rolling memory must still be filtered');

  // N2: debugLogging=false gates raw continuityFallbackMatched to 0
  const sys0 = { role: 'system', content: 'STATIC_SYS '.repeat(40) };
  const a1 = { role: 'assistant', memo: 'a1', content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'turn 2' };
  const head =
    'Session instructions: Use this archive to track the party and its quests across the region. '.repeat(3);
  const body = Array.from(
    { length: 36 },
    (_, i) => `Day ${i + 1}. Steady expedition record stored in the logbook with port watch details.`
  ).join('\n');
  const contDiffOff = extractPrefixDiff(
    [sys0, a0, { role: 'system', content: [head, 'Location: Inn', body].join('\n') }, u1],
    [sys0, a0, u1, a1, { role: 'system', content: [head, 'Location: Pier', body].join('\n') }, u2],
    { chatMessageIds: chatIds, debugLogging: false }
  );
  assert.equal(contDiffOff.continuityFallbackMatched, 0);
});

test('v0.7.18-R2-M2: stationary gap-2 card before anchor is not falsely paired during prevLastHidden', () => {
  const [u8, a8, u9, a9, u10] = ['u8', 'a8', 'u9', 'a9', 'u10'].map((memo, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo,
    content: memo,
  }));
  const body = '[Memory]\n' + 'Harbor watch log line.\n'.repeat(160);
  const card = { role: 'user', content: body + 'Day 2' };
  const lore = { role: 'system', content: 'Dynamic lorebook prelude' };
  const chatMessageIds = new Set(['u8', 'a8', 'u9', 'a9', 'u10']);

  // Check unchanged (0), +1 inserted pre-chat message, and -1 removed pre-chat message.
  for (const [label, prePrev, preCurr] of [
    ['shift-0', [], []],
    ['shift-+1', [], [lore]],
    ['shift--1', [lore], []],
  ]) {
    const d = extractPrefixDiff(
      [...prePrev, u8, card, a8, u9],
      [...preCurr, u8, card, a8, card, a9, u10],
      {
        chatMessageIds,
        hiddenLiveChatIds: new Set(['u9']),
        hasPreservedHiddenUsers: false,
      }
    );
    assert.equal(d.shiftedTailInPrefix, 0, `${label}: stationary gap-2 card must not pair with a later copy`);
    assert.deepEqual(d.newTailMessages, [card, a9, u10], label);
    assert.ok(
      !d.hunks.some((h) => String(h.afterText || '').includes('[Memory]')),
      `${label}: must not emit false added hunk for stationary gap-2 card`
    );
  }

  // Positive control: genuinely moving card pairs across +1 and -1 pre-chat shifts during prevLastHidden.
  for (const [label, prePrev, preCurr] of [
    ['move-shift-+1', [], [lore]],
    ['move-shift--1', [lore], []],
  ]) {
    const d = extractPrefixDiff(
      [...prePrev, u8, card, a8, u9],
      [...preCurr, u8, a8, card, a9, u10],
      {
        chatMessageIds,
        hiddenLiveChatIds: new Set(['u9']),
        hasPreservedHiddenUsers: false,
      }
    );
    assert.equal(d.shiftedTailInPrefix, 1, `${label}: genuinely moved gap-2 card must pair`);
    assert.deepEqual(d.newTailMessages, [a9, u10], label);
    assert.ok(
      !d.hunks.some(
        (h) => String(h.beforeText || '').includes('[Memory]') || String(h.afterText || '').includes('[Memory]')
      ),
      `${label}: must not emit [Memory] hunk when moving card paired`
    );
  }
});

