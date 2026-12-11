import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findCommonPrefix,
  checkFastPath,
  diffTextHunks,
  buildCandidateBoundaries,
  extractPrefixDiff,
} from '../src/diff.js';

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

