import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { findCommonPrefix } from '../src/diff.js';
import {
  processRequestTurn,
  escapeDeltaTagContent,
  validateLedgerIntegrity,
} from '../src/rebuilder.js';
import { CONTINUE_SENTINEL, DELTA_MSG_NAME } from '../src/scope.js';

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
  assert.ok(delta1.content.includes('ref: T1-1'));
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

  // 1) Inactivity > implicitTtlSeconds (600s) with accumulated delta -> Auto Epoch Reset!
  const raw3 = [
    ...raw2,
    { role: 'assistant', memo: 'a2', content: '답2' },
    { role: 'user', memo: 'u3', content: '15분 뒤 3턴' },
  ];
  const r3Ttl = await processRequestTurn({
    scopeKey: 's_reset',
    currRawMessages: raw3,
    prevScopeState: r2.nextScopeState,
    chatMessageIds: chatIds,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: jev,
    nowMs: 2000 + 700_000, // 700s elapsed > 600s TTL
  });
  assert.equal(r3Ttl.outcome, 'auto_rebase');
  assert.equal(r3Ttl.reason, 'implicit_ttl_expired');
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
    nowMs: 5000 + 700_000,
  });
  assert.equal(r6Ttl.outcome, 'auto_rebase');
  assert.equal(r6Ttl.reason, 'implicit_ttl_expired');
  assert.ok(Object.keys(r6Ttl.nextScopeState.blueprint.slots).length >= 2);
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
  // All 7 pre-sliding segments (policy, TurnMeta, NewChat, p1, p2, systemized, [System]) MUST stay byte-exact frozen!
  assert.equal(r2.nextScopeState.frozenPreChat.length, 7);
  assert.equal(findCommonPrefix(raw1.slice(0, 7), r2.messages).preserved, true);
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





