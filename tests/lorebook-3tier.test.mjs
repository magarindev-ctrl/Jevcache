import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DEFAULT_SETTINGS,
  LOREBOOK_POOL_MSG_NAME,
} from '../src/config.js';
import {
  normalizeLorebookEntry,
  collectDynamicLorebookCatalog,
  reconstructPatternBMessage,
  splitPatternBLorebooksInMessage,
  extractDynamicLorebooksFromPreChat,
  escapeLorebookTagContent,
} from '../src/lorebook.js';
import { DELTA_MSG_NAME, CONTINUE_SENTINEL } from '../src/scope.js';
import { processRequestTurn } from '../src/rebuilder.js';
import { createJevcacheController } from '../src/main.js';

const TEST_API_KEY = 'sk-or-v1-test-3tier';

function makeSettings(overrides = {}) {
  return {
    ...DEFAULT_SETTINGS,
    tailOptimizationEnabled: false,
    adaptiveTailRefinement: false,
    preChatSystemPromotion: 'smart',
    hoistSystemPreChat: true,
    dynamicLorebookIsolation: true,
    lorebookPoolEnabled: true,
    lorebookPoolMinTokens: 400,
    maxLorebookPoolTokens: 12000,
    maxLorebookPoolEntries: 24,
    ...overrides,
  };
}

function makeChatMeta(turns) {
  const allChatIds = new Set();
  const storeTurnFingerprints = new Set();
  const storeTurnSequence = [];
  let lastActiveUserData = '';
  let lastActiveUserChatId = '';
  for (const t of turns) {
    if (t.memo) allChatIds.add(t.memo);
    const role = t.role === 'assistant' ? 'assistant' : 'user';
    const fp = `${role}\0${String(t.content || '').trim()}`;
    storeTurnFingerprints.add(fp);
    storeTurnSequence.push({ id: t.memo || '', role, fp });
    if (role === 'user') {
      lastActiveUserData = String(t.content || '').trim();
      lastActiveUserChatId = t.memo || '';
    }
  }
  return {
    allChatIds,
    storeMessageCount: turns.length,
    storeTurnFingerprints,
    storeTurnSequence,
    lastActiveUserData,
    lastActiveUserChatId,
  };
}

function makeStatusJevMock(callsLog = []) {
  return async ({ hunks }) => {
    callsLog.push(hunks.map((h) => ({ id: h.id, afterText: h.afterText, beforeText: h.beforeText })));
    return {
      ok: true,
      callCount: 1,
      succeededCallCount: 1,
      failedCallCount: 0,
      resolvedModel: 'typesafe/jev-1.14',
      latencyMs: 20,
      usage: { inputTokens: 100, outputTokens: 5, costUsd: 0.00001 },
      decisions: hunks.map((h) => ({
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: h.candidates.some((c) => c.level === 'L2_section')
          ? 'L2_section'
          : h.candidates[0]?.level || 'L4_message',
        boundaryConfidence: 0.95,
        sourceCategory: 'status_tracker',
        sourceConfidence: 0.95,
        contradictionProb: 0.1,
        strongOverrideWarning: false,
        severeContradiction: false,
        priorityScore: 2,
      })),
    };
  };
}

function makeLargeLoreText(tag, repeatCount = 45) {
  const base = `[${tag} Lorebook Entry] The ancient guild of ${tag} guards the eastern sea routes with strict maritime treaties and lantern beacons across every cliffside tower.\n`;
  return base.repeat(repeatCount).trim();
}

// ============================================================================
// T1: Pattern A Activation & Deactivation (Physical Removal + 0 Jev Calls)
// ============================================================================
test('T1 (P1-2): Pattern A dynamic lorebook activates in Tier 3 and physically disappears on deactivation with 0 Jev calls', async () => {
  const loreText = 'Arcadia Knights Lore: Elite royal paladins stationed at the northern citadel of Eldoria.';
  const lorebookEntries = [
    { id: 'lb-knights', comment: 'Arcadia Knights', key: 'knights', content: loreText, alwaysActive: false },
  ];
  const settings = makeSettings();
  const jevCalls = [];
  const evalJev = makeStatusJevMock(jevCalls);

  const sysMsg = { role: 'system', content: 'You are a narrator in a fantasy world.\nStatic world rules apply.' };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Hello world.' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'Welcome traveler.' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'Tell me about the knights.' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'They guard the north.' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'Let us eat dinner.' };

  // Turn 0: baseline without dynamic lorebook
  const r0 = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: [sysMsg, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), false);

  // Turn 1: Pattern A dynamic lorebook activates as standalone preChat message
  const r1 = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1, a1, u2],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'fast_path');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(jevCalls.length, 0, 'Dynamic lorebook activation must cost 0 Jev calls');
  const activeIdx1 = r1.messages.findIndex((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  const u2Idx1 = r1.messages.findIndex((m) => m.memo === 'u2');
  assert.ok(activeIdx1 >= 0, 'Tier 3 active lorebook message must be present');
  assert.equal(activeIdx1, u2Idx1 - 1, 'Tier 3 must sit directly before latest user message');
  assert.ok(r1.messages[activeIdx1].content.includes(loreText));
  assert.equal(
    r1.nextScopeState.frozenSentPrefix.some((m) => String(m.content || '').includes(loreText)),
    false,
    'Tier 3 lorebook must NOT be baked into frozenSentPrefix'
  );

  // Turn 2: Dynamic lorebook deactivates
  const r2 = await processRequestTurn({
    scopeKey: 's1',
    currRawMessages: [sysMsg, u1, a1, u2, a2, u3],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    chatMeta: makeChatMeta([u1, a1, u2, a2, u3]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(jevCalls.length, 0, 'Dynamic lorebook deactivation must cost 0 Jev calls');
  assert.equal(
    r2.messages.some((m) => String(m.content || '').includes(loreText)),
    false,
    'Deactivated dynamic lorebook must be physically removed from outgoing messages'
  );
  assert.equal(
    r2.messages.filter((m) => m.memo === 'u2').length,
    1,
    'Deferred user message u2 must appear exactly once in chronological order'
  );
  // Byte-exact prefix verification between Turn 1 and Turn 2
  const sharedLen = r1.nextScopeState.frozenSentPrefix.length;
  for (let i = 0; i < sharedLen; i++) {
    assert.deepEqual(r2.messages[i], r1.messages[i], `Prefix index ${i} must stay byte-identical`);
  }
});

// ============================================================================
// T2: Active on Baseline Turn 0 -> Deactivated on Turn 1 (Never Frozen on Turn 0)
// ============================================================================
test('T2 (P1-2): Dynamic lorebook active on Turn 0 baseline is isolated to Tier 3 and physically absent on Turn 1', async () => {
  const loreText = 'Frost Spire Lore: The frozen tower opens only when the aurora illuminates the valley.';
  const lorebookEntries = [
    { id: 'lb-spire', comment: 'Frost Spire', key: 'aurora', content: loreText, alwaysActive: false },
  ];
  const settings = makeSettings();
  const sysMsg = { role: 'system', content: 'Base system instructions for the chronicle.' };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Look at the aurora!' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'The spire shimmers.' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'Walk back to town.' };

  const r0 = await processRequestTurn({
    scopeKey: 's2',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.nextScopeState.frozenPreChat.length, 1, 'Dynamic lorebook must NOT be frozen in frozenPreChat');
  assert.equal(r0.nextScopeState.frozenSentPrefix.length, 1, 'u1 deferred after Tier 3 so frozenSentPrefix ends before Tier 3');
  assert.equal(r0.messages.length, 3);
  assert.equal(r0.messages[1].name, ACTIVE_LOREBOOK_MSG_NAME);
  assert.equal(r0.messages[2].memo, 'u1');

  const r1 = await processRequestTurn({
    scopeKey: 's2',
    currRawMessages: [sysMsg, u1, a1, u2],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'fast_path');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(r1.messages.some((m) => String(m.content || '').includes(loreText)), false);
  assert.deepEqual(
    r1.messages.slice(1).map((m) => m.memo),
    ['u1', 'a1', 'u2'],
    'u1, a1, u2 must appear once each in exact chronological order'
  );
});

// ============================================================================
// T3: alwaysActive vs Conditional vs Probabilistic vs Folder & Decorators
// ============================================================================
test('T3 (P1-1): alwaysActive stays in Tier 1, probabilistic/decorated dynamic entries isolate cleanly, folders/short ignored', async () => {
  const staticLore = 'Core World Axiom: Gravity pulls downward and magic requires mana crystals.';
  const probLore = 'Rare Encounter Lore: A travelling merchant offers forbidden clockwork relics.';
  const decoratedLore = 'Guild Charter: Members must register quests at the bronze counter before dusk.';

  const rawEntries = [
    { id: 'f1', mode: 'folder', comment: 'Folder', content: 'Folder description text that is long enough' },
    { id: 's1', comment: 'Short', content: 'Too short' },
    { id: 'c1', comment: 'Core Axiom', content: staticLore, alwaysActive: true },
    { id: 'p1', comment: 'Rare Merchant', content: probLore, alwaysActive: true, activationPercent: 40 },
    {
      id: 'd1',
      comment: 'Guild Charter',
      content: '@@depth 0\n@@position pt_lore\n@@role system\n' + decoratedLore,
      alwaysActive: false,
    },
  ];

  const normStatic = normalizeLorebookEntry(rawEntries[2]);
  assert.equal(normStatic.alwaysActive, true);
  assert.equal(normStatic.isDynamic, false);

  const catalog = collectDynamicLorebookCatalog(rawEntries);
  assert.equal(catalog.length, 2, 'Only probabilistic and decorated dynamic entries belong in dynamic catalog');
  assert.ok(catalog.some((e) => e.name === 'Rare Merchant'));
  assert.ok(catalog.some((e) => e.name === 'Guild Charter' && e.cleanedTemplate === decoratedLore));

  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Enter guild.' };
  const ext = extractDynamicLorebooksFromPreChat(
    [
      { role: 'system', content: staticLore },
      { role: 'system', content: probLore },
      { role: 'system', content: decoratedLore },
      u1,
    ],
    rawEntries,
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(ext.extractedEntries.length, 2);
  assert.equal(ext.strippedMessages.length, 2, 'Static alwaysActive lore + u1 remain in strippedMessages');
  assert.equal(ext.strippedMessages[0].content, staticLore);
  assert.equal(ext.strippedMessages[1].memo, 'u1');
});

// ============================================================================
// T4: Pre-Diff Isolation from Jev / Blueprint / changeRatio + Simultaneous Status Edit
// ============================================================================
test('T4 (P1-3): Giant dynamic lorebook + simultaneous status edit never triggers change_ratio_exceeded and keeps Tier 1 -> Tier 2 -> Tier 3 -> User order', async () => {
  const giantLore = makeLargeLoreText('DragonEmpire', 60); // much larger than static prefix!
  const lorebookEntries = [
    { id: 'lb-dragon', comment: 'Dragon Empire', key: 'dragon', content: giantLore, alwaysActive: false },
  ];
  const settings = makeSettings({ maxChangeRatio: 0.25 });
  const jevCalls = [];
  const evalJev = makeStatusJevMock(jevCalls);

  const basePad = 'Static campaign primer line.\n'.repeat(25);
  const sysV1 = { role: 'system', content: `${basePad}\n<Status>\nHP: 100/100\nLocation: Town\n</Status>` };
  const sysV2 = { role: 'system', content: `${basePad}\n<Status>\nHP: 80/100\nLocation: Town\n</Status>` };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Start.' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'Ready.' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'Fight dragon!' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'Dragon retreats.' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'Rest.' };

  const r0 = await processRequestTurn({
    scopeKey: 's4',
    currRawMessages: [sysV1, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 1000,
  });

  const r1 = await processRequestTurn({
    scopeKey: 's4',
    currRawMessages: [sysV2, { role: 'system', content: giantLore }, u1, a1, u2],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 2000,
  });

  assert.equal(r1.outcome, 'relocated', 'Giant dynamic lorebook must NOT cause change_ratio_exceeded auto_rebase');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(jevCalls.length, 1);
  assert.equal(jevCalls[0].length, 1, 'Jev must see ONLY the Status hunk, zero lorebook hunks');
  assert.ok(jevCalls[0][0].afterText.includes('HP: 80/100'));
  assert.equal(
    JSON.stringify(jevCalls[0]).includes('DragonEmpire'),
    false,
    'Giant dynamic lorebook must never reach Jev diff'
  );

  // Verify strict 3-tier order: Tier 1 -> Tier 2 Delta -> Tier 3 Active Lorebook -> Latest User
  const deltaIdx = r1.messages.findIndex((m) => m.name === DELTA_MSG_NAME);
  const activeIdx = r1.messages.findIndex((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  const u2Idx = r1.messages.findIndex((m) => m.memo === 'u2');
  assert.ok(deltaIdx > 0 && activeIdx === deltaIdx + 1 && u2Idx === activeIdx + 1);

  // Turn 2: lorebook deactivates while status stays at HP: 80/100 -> fast_path (0 extra Jev calls)
  const r2 = await processRequestTurn({
    scopeKey: 's4',
    currRawMessages: [sysV2, u1, a1, u2, a2, u3],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    chatMeta: makeChatMeta([u1, a1, u2, a2, u3]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(jevCalls.length, 1, 'No additional Jev call on Turn 2');
  assert.ok(r2.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 80/100')));
  assert.equal(r2.messages.some((m) => String(m.content || '').includes('DragonEmpire')), false);
  assert.equal(r2.messages.filter((m) => m.memo === 'u2').length, 1);
});

// ============================================================================
// T5: Pattern B Lossless In-Message Split (Start / Middle / End / Multi / CRLF)
// ============================================================================
test('T5 (P1-4): Pattern B lossless split verifies reconstruct === original across start/middle/end/multi/XML/CRLF and keeps residual byte-identical', async () => {
  const loreA = 'Lorebook Alpha: The silver harbor closes its sea gates whenever mist rolls in.';
  const loreB = 'Lorebook Beta: Night watchmen carry blue phosphorus lanterns along the docks.';
  const entries = [
    { id: 'a', comment: 'Alpha', content: loreA, alwaysActive: false },
    { id: 'b', comment: 'Beta', content: loreB, alwaysActive: false },
  ];
  const catalog = collectDynamicLorebookCatalog(entries);

  const cases = [
    { label: 'start', raw: `${loreA}\n\nStatic Footer Block.`, expectedResidual: 'Static Footer Block.' },
    { label: 'end', raw: `Static Header Block.\n\n${loreA}`, expectedResidual: 'Static Header Block.' },
    {
      label: 'middle',
      raw: `Static Header Block.\n\n${loreA}\n\nStatic Footer Block.`,
      expectedResidual: 'Static Header Block.\n\nStatic Footer Block.',
    },
    {
      label: 'multi_double_nl',
      raw: `Static Header Block.\n\n${loreA}\n\n${loreB}\n\nStatic Footer Block.`,
      expectedResidual: 'Static Header Block.\n\nStatic Footer Block.',
    },
    {
      label: 'multi_tight_inner_nl',
      raw: `Static Header Block.\n\n${loreA}\n${loreB}\n\nStatic Footer Block.`,
      expectedResidual: 'Static Header Block.\n\nStatic Footer Block.',
    },
    {
      label: 'xml_wrapper',
      raw: `<lore>${loreA}</lore>`,
      expectedResidual: '<lore></lore>',
    },
    {
      label: 'crlf',
      raw: `Static Header Block.\r\n\r\n${loreA}\r\n\r\nStatic Footer Block.`,
      expectedResidual: 'Static Header Block.\r\n\r\nStatic Footer Block.',
    },
    {
      label: 'all_dynamic',
      raw: `${loreA}\n\n${loreB}`,
      expectedResidual: '',
      expectDrop: true,
    },
  ];

  for (const tc of cases) {
    const res = splitPatternBLorebooksInMessage(tc.raw, catalog);
    assert.equal(res.matched, true, `${tc.label} must match`);
    assert.equal(res.verified, true, `${tc.label} must verify`);
    assert.equal(
      reconstructPatternBMessage(res.residualPieces, res.extractedSpans),
      tc.raw,
      `${tc.label} reconstruct === original must hold byte-for-byte`
    );
    assert.equal(res.residualText, tc.expectedResidual, `${tc.label} residual mismatch`);
    if (tc.expectDrop) {
      assert.equal(res.dropResidualMessage, true);
    }
  }

  // End-to-end 4-turn Pattern B stability: {} -> {A, B} -> {B} -> {}
  const settings = makeSettings();
  const jevCalls = [];
  const evalJev = makeStatusJevMock(jevCalls);
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 't1' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'r1' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 't2' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'r2' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 't3' };
  const a3 = { role: 'assistant', memo: 'a3', removable: true, content: 'r3' };
  const u4 = { role: 'user', memo: 'u4', removable: true, content: 't4' };

  const r0 = await processRequestTurn({
    scopeKey: 's5',
    currRawMessages: [{ role: 'system', content: 'Static Header.\n\nStatic Footer.' }, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 1000,
  });

  const r1 = await processRequestTurn({
    scopeKey: 's5',
    currRawMessages: [
      { role: 'system', content: `Static Header.\n\n${loreA}\n\n${loreB}\n\nStatic Footer.` },
      u1,
      a1,
      u2,
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'fast_path');
  assert.equal(r1.diag.lorebookPatternB, 2);
  assert.equal(r1.messages[0].content, 'Static Header.\n\nStatic Footer.');

  const r2 = await processRequestTurn({
    scopeKey: 's5',
    currRawMessages: [
      { role: 'system', content: `Static Header.\n\n${loreB}\n\nStatic Footer.` },
      u1,
      a1,
      u2,
      a2,
      u3,
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    chatMeta: makeChatMeta([u1, a1, u2, a2, u3]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.messages.some((m) => String(m.content || '').includes(loreA)), false);
  assert.equal(r2.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreB)), true);

  const r3 = await processRequestTurn({
    scopeKey: 's5',
    currRawMessages: [{ role: 'system', content: 'Static Header.\n\nStatic Footer.' }, u1, a1, u2, a2, u3, a3, u4],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4']),
    chatMeta: makeChatMeta([u1, a1, u2, a2, u3, a3, u4]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'fast_path');
  assert.equal(r3.prefixPreserved, true);
  assert.equal(jevCalls.length, 0);
  assert.equal(r3.messages.some((m) => String(m.content || '').includes(loreB)), false);
});

// ============================================================================
// T6: CBS Templates (Literal Anchor + {{#if}}), Pure-CBS Fallback & Non-PreChat Safety
// ============================================================================
test('T6 (P1-4): Pattern B CBS + {{#if}} templates isolate cleanly, pure-CBS safely skips, chat/multimodal untouched', () => {
  const cbsTemplate = [
    '# Moonlight Tavern Rules',
    'Keeper: {{char}}',
    '{{#if {{? {{getvar::rank}}>2}}}}VIP cellar access granted.{{/if}}',
    'Standard curfew starts at midnight sharp.',
  ].join('\n');
  const pureCbsTemplate = '{{getvar::live_status_window}}';

  const entries = [
    { id: 'cbs1', comment: 'Moonlight Tavern', content: cbsTemplate, alwaysActive: false },
    { id: 'cbs2', comment: 'Pure CBS Status', content: pureCbsTemplate, alwaysActive: false },
  ];

  const normPure = normalizeLorebookEntry(entries[1]);
  assert.equal(normPure.hasDynamicCbs, true);
  assert.equal(normPure.canMatchSafely, false, 'Pure-CBS template must NOT be isolated by matcher');

  const normSafe = normalizeLorebookEntry(entries[0]);
  assert.equal(normSafe.hasDynamicCbs, true);
  assert.equal(normSafe.canMatchSafely, true);

  // Test both true and false conditional renderings in Pattern B
  const renderedTrue =
    '# Moonlight Tavern Rules\nKeeper: Lyra\nVIP cellar access granted.\nStandard curfew starts at midnight sharp.';
  const renderedFalse =
    '# Moonlight Tavern Rules\nKeeper: Lyra\nStandard curfew starts at midnight sharp.';

  for (const rendered of [renderedTrue, renderedFalse]) {
    const combined = `Intro paragraph.\n\n${rendered}\n\nOutro paragraph.`;
    const ext = extractDynamicLorebooksFromPreChat(
      [
        { role: 'system', content: combined },
        // Multimodal preChat message containing same text must NEVER be stripped
        { role: 'system', content: rendered, images: [{ data: 'base64img', mimeType: 'image/png' }] },
        // Chat message containing same text must NEVER be stripped
        { role: 'user', memo: 'u1', removable: true, content: rendered },
      ],
      entries,
      { chatMessageIds: new Set(['u1']) }
    );
    assert.equal(ext.extractedEntries.length, 1);
    assert.equal(ext.strippedMessages[0].content, 'Intro paragraph.\n\nOutro paragraph.');
    assert.equal(ext.strippedMessages[1].content, rendered, 'Multimodal message must remain untouched');
    assert.equal(ext.strippedMessages[2].content, rendered, 'Chat message must remain untouched');
  }
});

// ============================================================================
// T7: Sliding Window + Pinned Frozen Pool + Active Tier 3 Lorebook
// ============================================================================
test('T7 (P1-5): Sliding window pins promoted Frozen Pool LP-1 after frozenPreChat and keeps Tier 3 clean', async () => {
  const bigLore = makeLargeLoreText('SilverOrder', 40); // >= 400 tokens
  const lorebookEntries = [
    { id: 'lb-silver', comment: 'Silver Order', key: 'silver', content: bigLore, alwaysActive: false },
  ];
  const settings = makeSettings({ lorebookPoolMinTokens: 200 });
  const sysMsg = { role: 'system', content: 'Campaign core instructions.' };
  const turns = [
    { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
    { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' },
    { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
    { role: 'assistant', memo: 'a3', removable: true, content: 'reply 3' },
    { role: 'user', memo: 'u4', removable: true, content: 'turn 4' },
    { role: 'assistant', memo: 'a4', removable: true, content: 'reply 4' },
    { role: 'user', memo: 'u5', removable: true, content: 'turn 5' },
  ];
  const allIds = new Set(turns.map((t) => t.memo));
  const evalJev = makeStatusJevMock();

  // Turn 0: baseline
  const r0 = await processRequestTurn({
    scopeKey: 's7',
    currRawMessages: [sysMsg, turns[0]],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(turns.slice(0, 1)),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 1000,
  });

  // Turn 1: 1st observation -> verbatim in Tier 3, NOT pooled yet
  const r1 = await processRequestTurn({
    scopeKey: 's7',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, ...turns.slice(0, 3)],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(turns.slice(0, 3)),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 2000,
  });
  assert.equal(r1.nextScopeState.lorebookPool.totalPoolEntries, 0);

  // Turn 2: 2nd identical observation -> promoted to Frozen Pool LP-1!
  const r2 = await processRequestTurn({
    scopeKey: 's7',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, ...turns.slice(0, 5)],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(turns.slice(0, 5)),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.nextScopeState.lorebookPool.totalPoolEntries, 1);
  assert.ok(r2.messages.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('id="LP-1"')));
  assert.ok(r2.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes('active_lorebook_ref id="LP-1"')));

  // Turn 3: Sliding window evicts u1, a1 (keeps u2..u4) while bigLore stays active
  const r3 = await processRequestTurn({
    scopeKey: 's7',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, ...turns.slice(2, 7)],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(turns.slice(0, 7)),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 4000,
  });
  assert.equal(r3.outcome, 'fast_path');
  assert.equal(r3.prefixPreserved, true);
  const poolMsgs = r3.messages.filter((m) => m.name === LOREBOOK_POOL_MSG_NAME);
  assert.equal(poolMsgs.length, 1, 'LP-1 pool message must stay pinned exactly once in sliding window');
  assert.equal(r3.messages[1].name, LOREBOOK_POOL_MSG_NAME, 'Pinned pool message sits right after frozenPreChat');
  assert.ok(r3.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes('LP-1')));

  // Turn 4: Sliding window evicts u2, a2 while bigLore deactivates
  const r4 = await processRequestTurn({
    scopeKey: 's7',
    currRawMessages: [sysMsg, ...turns.slice(4, 9)],
    prevScopeState: r3.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(turns.slice(0, 9)),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 5000,
  });
  assert.equal(r4.outcome, 'fast_path');
  assert.equal(r4.prefixPreserved, true);
  assert.equal(r4.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), false);
});

// ============================================================================
// T8: Continue Transient (Fast Path Read-Only Pool & Non-Fast-Path Raw Passthrough)
// ============================================================================
test('T8 (P1-5): Continue transient uses readOnly pool (never mutates state) on fast path and raw passthrough on non-fast path', async () => {
  const bigLore = makeLargeLoreText('ContinueLore', 35);
  const lorebookEntries = [
    { id: 'lb-cont', comment: 'Continue Lore', content: bigLore, alwaysActive: false },
  ];
  const settings = makeSettings({ lorebookPoolMinTokens: 200 });
  const sysMsg = { role: 'system', content: 'Base world system.' };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Tell a story.' };
  const a1Partial = { role: 'assistant', memo: 'a1', removable: true, content: 'Once upon a time...' };
  const contMsg = { role: 'user', content: CONTINUE_SENTINEL };

  // Turn 0 baseline WITH bigLore active (observedCount = 1, u1 deferred)
  const r0 = await processRequestTurn({
    scopeKey: 's8',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1', 'a1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  assert.equal(r0.nextScopeState.lorebookPool.totalPoolEntries, 0);
  const poolSnapshotBefore = JSON.stringify(r0.nextScopeState.lorebookPool);

  // Fast-path Continue with bigLore STILL active: must NOT promote LP-1 or bump observedCount!
  const rCont = await processRequestTurn({
    scopeKey: 's8',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, u1, a1Partial, contMsg],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1']),
    chatMeta: makeChatMeta([u1, a1Partial]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.reason, 'continue_prefix_preserved');
  assert.equal(rCont.prefixPreserved, true);
  assert.equal(JSON.stringify(rCont.nextScopeState.lorebookPool), poolSnapshotBefore, 'Continue must NOT mutate lorebookPool');
  assert.equal(rCont.messages.filter((m) => m.memo === 'u1').length, 1, 'Deferred u1 included exactly once');
  assert.ok(rCont.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(bigLore)));

  // Non-fast-path Continue (system prompt mutated): must pass through ORIGINAL unstripped rawList!
  const mutatedRaw = [{ role: 'system', content: 'MUTATED SYSTEM!' }, { role: 'system', content: bigLore }, u1, a1Partial, contMsg];
  const rContNonFast = await processRequestTurn({
    scopeKey: 's8',
    currRawMessages: mutatedRaw,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1']),
    chatMeta: makeChatMeta([u1, a1Partial]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 3000,
  });
  assert.equal(rContNonFast.outcome, 'continue_transient');
  assert.equal(rContNonFast.reason, 'continue_passthrough_unchanged_state');
  assert.deepEqual(rContNonFast.messages, mutatedRaw, 'Non-fast-path Continue must return original unstripped messages');
  assert.equal(rContNonFast.nextScopeState, r0.nextScopeState);
});

// ============================================================================
// T9: Reroll (Regenerate) Rollback of Pool Promotion, Deferred Tail & Active Lorebook
// ============================================================================
test('T9 (P1-5): Reroll cleanly rolls back lorebookPool promotion and deferred tail without duplicating LP-1', async () => {
  const bigLore = makeLargeLoreText('RerollCitadel', 35);
  const lorebookEntries = [
    { id: 'lb-reroll', comment: 'Reroll Citadel', content: bigLore, alwaysActive: false },
  ];
  const settings = makeSettings({ lorebookPoolMinTokens: 200 });
  const sysMsg = { role: 'system', content: 'Base world.' };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 't1' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'r1' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 't2 about citadel' };
  const u2Edited = { role: 'user', memo: 'u2', removable: true, content: 't2 about tavern instead' };

  // Turn 0: baseline with bigLore (1st obs)
  const r0 = await processRequestTurn({
    scopeKey: 's9',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });

  // Turn 1: 2nd obs -> promotes LP-1!
  const r1 = await processRequestTurn({
    scopeKey: 's9',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, u1, a1, u2],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(r1.nextScopeState.lorebookPool.totalPoolEntries, 1);

  // Reroll Turn 1 WITHOUT bigLore active (same active user memo 'u2', same store count)
  const r1RerollOff = await processRequestTurn({
    scopeKey: 's9',
    currRawMessages: [sysMsg, u1, a1, u2Edited],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2Edited]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 3000,
  });
  assert.equal(r1RerollOff.outcome, 'fast_path');
  assert.equal(r1RerollOff.reason, 'reroll_fast_path');
  assert.equal(r1RerollOff.nextScopeState.lorebookPool.totalPoolEntries, 0, 'LP-1 promotion must roll back on reroll');
  assert.equal(r1RerollOff.messages.some((m) => m.name === LOREBOOK_POOL_MSG_NAME), false);
  assert.equal(r1RerollOff.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), false);

  // Reroll Turn 1 again WITH bigLore active -> promotes LP-1 cleanly once!
  const r1RerollOn = await processRequestTurn({
    scopeKey: 's9',
    currRawMessages: [sysMsg, { role: 'system', content: bigLore }, u1, a1, u2],
    prevScopeState: r1RerollOff.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 4000,
  });
  assert.equal(r1RerollOn.outcome, 'fast_path');
  assert.equal(r1RerollOn.nextScopeState.lorebookPool.totalPoolEntries, 1);
  assert.equal(r1RerollOn.messages.filter((m) => m.name === LOREBOOK_POOL_MSG_NAME).length, 1);
});

// ============================================================================
// T10: Shifted Post Suffix + frozenTailSlots Compatibility
// ============================================================================
test('T10 (P1-5): Dynamic lorebook isolation coexists cleanly with shifted post-chat suffix & frozenTailSlots', async () => {
  const loreText = 'Crystal Cavern Lore: Echoes inside the cavern amplify whispered incantations.';
  const lorebookEntries = [
    { id: 'lb-cavern', comment: 'Crystal Cavern', content: loreText, alwaysActive: false },
  ];
  const settings = makeSettings({ tailOptimizationEnabled: true });
  const sysMsg = { role: 'system', content: 'Base system instructions.' };
  const staticPostCard = { role: 'user', content: 'Static style guideline and formatting rules.\n'.repeat(160) };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Enter cave.' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'Crystals glow.' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'Cast light.' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'Bright flash.' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'Leave cave.' };

  const evalTailLayout = async ({ candidateSlots }) => ({
    ok: true,
    callCount: 1,
    succeededCallCount: 1,
    failedCallCount: 0,
    resolvedModel: 'typesafe/jev-1.14',
    latencyMs: 15,
    usage: { inputTokens: 120, outputTokens: 5, costUsd: 0.00001 },
    decisions: candidateSlots.map((s) => ({
      negOffset: s.negOffset,
      action: 'hoist_static_to_prefix',
      hoistRole: 'promote_system',
      actionConfidence: 0.95,
      recencyProb: 0.1,
    })),
  });

  // Turn 0: baseline with native post card -> immediate Call #1 hoists staticPostCard into frozenPreChat
  const r0 = await processRequestTurn({
    scopeKey: 's10',
    currRawMessages: [sysMsg, u1, staticPostCard],
    prevScopeState: null,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    evaluateTailLayoutFn: evalTailLayout,
    nowMs: 1000,
  });
  assert.equal(r0.nextScopeState.frozenTailSlots.length, 1);

  // Turn 1: dynamic lorebook activates alongside kept frozenTailSlots -> 0 Jev calls!
  const jevCalls = [];
  const r1 = await processRequestTurn({
    scopeKey: 's10',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1, a1, u2, staticPostCard],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(jevCalls),
    evaluateTailLayoutFn: evalTailLayout,
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'fast_path');
  assert.equal(r1.prefixPreserved, true);
  assert.equal(jevCalls.length, 0);
  assert.equal(r1.nextScopeState.frozenTailSlots.length, 1);
  assert.ok(r1.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreText)));

  // Turn 2: dynamic lorebook deactivates
  const r2 = await processRequestTurn({
    scopeKey: 's10',
    currRawMessages: [sysMsg, u1, a1, u2, a2, u3, staticPostCard],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2', 'a2', 'u3']),
    chatMeta: makeChatMeta([u1, a1, u2, a2, u3]),
    lorebookEntries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(jevCalls),
    evaluateTailLayoutFn: evalTailLayout,
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.prefixPreserved, true);
  assert.equal(r2.messages.some((m) => String(m.content || '').includes(loreText)), false);

  // Shifted post-chat suffix (stripped-memo `[Start a new chat]` layout with depth card + active user + static cards)
  const newChatMarker = { role: 'system', memo: 'NewChat', content: '[Start a new chat]' };
  const depthCard = { role: 'user', content: '[Depth-1 Note] Maintain vivid pacing.' };
  const postStatic1 = { role: 'user', content: '[Rule Card] Never break character perspective.' };
  const postStatic2 = { role: 'user', content: '[Style Card] Keep dialogue crisp and grounded.' };
  const postStatic3 = { role: 'user', content: '[End] Write the next scene.' };
  const sSettings = makeSettings({ tailOptimizationEnabled: false });
  const su1 = { role: 'user', content: 'Enter cave.' };
  const sa1 = { role: 'assistant', content: 'Crystals glow.' };
  const su2 = { role: 'user', content: 'Cast light.' };
  const sa2 = { role: 'assistant', content: 'Bright flash.' };
  const su3 = { role: 'user', content: 'Leave cave.' };

  const sr0 = await processRequestTurn({
    scopeKey: 's10-shifted',
    currRawMessages: [
      sysMsg,
      { role: 'system', content: loreText },
      newChatMarker,
      su1,
      sa1,
      depthCard,
      su2,
      postStatic1,
      postStatic2,
      postStatic3,
    ],
    prevScopeState: null,
    chatMessageIds: new Set(),
    lorebookEntries,
    settings: sSettings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  const sr1 = await processRequestTurn({
    scopeKey: 's10-shifted',
    currRawMessages: [
      sysMsg,
      { role: 'system', content: loreText },
      newChatMarker,
      su1,
      sa1,
      su2,
      sa2,
      depthCard,
      su3,
      postStatic1,
      postStatic2,
      postStatic3,
    ],
    prevScopeState: sr0.nextScopeState,
    chatMessageIds: new Set(),
    lorebookEntries,
    settings: sSettings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(sr1.outcome, 'fast_path');
  assert.ok(sr1.nextScopeState.detectedPostCount >= 5, 'Shifted post suffix detected');
  assert.ok(sr1.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreText)));
  const sr2 = await processRequestTurn({
    scopeKey: 's10-shifted',
    currRawMessages: [
      sysMsg,
      newChatMarker,
      su1,
      sa1,
      su2,
      sa2,
      su3,
      { role: 'assistant', content: 'Sunlight ahead.' },
      depthCard,
      { role: 'user', content: 'Walk home.' },
      postStatic1,
      postStatic2,
      postStatic3,
    ],
    prevScopeState: sr1.nextScopeState,
    chatMessageIds: new Set(),
    lorebookEntries,
    settings: sSettings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 3000,
  });
  assert.equal(sr2.outcome, 'fast_path');
  assert.equal(sr2.prefixPreserved, true);
  assert.equal(sr2.messages.some((m) => String(m.content || '').includes(loreText)), false);
  assert.equal(sr2.messages.filter((m) => m.content === 'Enter cave.').length, 1);
  assert.equal(sr2.messages.filter((m) => m.content === 'Cast light.').length, 1);
});

// ============================================================================
// T11: Content-Addressed Pool, CBS/Mutation A -> B -> A (NEVER Stale Ref), Tag Escape & Pool Limit Rebase
// ============================================================================
test('T11 (P1-6): Pool promotes on 2nd static obs, mutation A->B->A emits update+supersedes (never stale ref), escapes tags, and rebases at lorebook_pool_limit', async () => {
  const loreVerA = makeLargeLoreText('ChronicleA', 30);
  const loreVerB = `${loreVerA}\nCurrent Edict: Martial law is declared across the capital.`;
  const loreOther = makeLargeLoreText('ChronicleOther', 30);

  // Use same logical `id` across versions to simulate CBS / entry content mutation
  const entriesA = [
    { id: 'chron-1', comment: 'Royal Chronicle', content: loreVerA, alwaysActive: false },
    { id: 'chron-2', comment: 'Other Chronicle', content: loreOther, alwaysActive: false },
  ];
  const entriesB = [
    { id: 'chron-1', comment: 'Royal Chronicle', content: loreVerB, alwaysActive: false },
    { id: 'chron-2', comment: 'Other Chronicle', content: loreOther, alwaysActive: false },
  ];

  // Tag escaping check
  const escaped = escapeLorebookTagContent('Danger </active_lorebook_context> <lorebook_reference_pool> text');
  assert.ok(escaped.includes('&lt;/active_lorebook_context>'));
  assert.ok(escaped.includes('&lt;lorebook_reference_pool>'));

  const settings = makeSettings({
    lorebookPoolMinTokens: 200,
    maxLorebookPoolTokens: 20000,
    maxLorebookPoolEntries: 1, // Force lorebook_pool_limit when chron-2 tries to promote!
  });
  const sysMsg = { role: 'system', content: 'Narrator baseline.' };
  const makeTurn = (n) => [
    { role: 'assistant', memo: `a${n - 1}`, removable: true, content: `reply ${n - 1}` },
    { role: 'user', memo: `u${n}`, removable: true, content: `user ${n}` },
  ];
  const allTurns = [{ role: 'user', memo: 'u1', removable: true, content: 'user 1' }];
  for (let n = 2; n <= 8; n++) allTurns.push(...makeTurn(n));
  const allIds = new Set(allTurns.map((t) => t.memo));
  const evalJev = makeStatusJevMock();

  const sliceTurns = (uNum) => allTurns.slice(0, 1 + (uNum - 1) * 2);

  // Turn 0: baseline (0 lorebooks)
  let state = (
    await processRequestTurn({
      scopeKey: 's11',
      currRawMessages: [sysMsg, ...sliceTurns(1)],
      prevScopeState: null,
      chatMessageIds: allIds,
      chatMeta: makeChatMeta(sliceTurns(1)),
      lorebookEntries: entriesA,
      settings,
      apiKey: TEST_API_KEY,
      evaluateJevFn: evalJev,
      nowMs: 1000,
    })
  ).nextScopeState;

  // Turn 1: chron-1 (A) 1st observation -> NOT pooled yet
  const r1 = await processRequestTurn({
    scopeKey: 's11',
    currRawMessages: [sysMsg, { role: 'system', content: loreVerA }, ...sliceTurns(2)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(sliceTurns(2)),
    lorebookEntries: entriesA,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 2000,
  });
  assert.equal(r1.nextScopeState.lorebookPool.totalPoolEntries, 0);
  state = r1.nextScopeState;

  // Turn 2: chron-1 (A) 2nd observation -> promoted to LP-1!
  const r2 = await processRequestTurn({
    scopeKey: 's11',
    currRawMessages: [sysMsg, { role: 'system', content: loreVerA }, ...sliceTurns(3)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(sliceTurns(3)),
    lorebookEntries: entriesA,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 3000,
  });
  assert.equal(r2.nextScopeState.lorebookPool.totalPoolEntries, 1);
  assert.equal(r2.diag.lorebookPoolPromoted, 1);
  assert.ok(r2.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes('active_lorebook_ref id="LP-1"')));
  state = r2.nextScopeState;

  // Turn 3: chron-1 mutates A -> B! Must invalidate LP-1 and emit verbatim update + supersedes="LP-1"
  const r3 = await processRequestTurn({
    scopeKey: 's11',
    currRawMessages: [sysMsg, { role: 'system', content: loreVerB }, ...sliceTurns(4)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(sliceTurns(4)),
    lorebookEntries: entriesB,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 4000,
  });
  const active3 = r3.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  assert.ok(active3);
  assert.ok(active3.content.includes('mode="update"'));
  assert.ok(active3.content.includes('supersedes="LP-1"'));
  assert.ok(active3.content.includes('Martial law is declared'));
  assert.equal(active3.content.includes('active_lorebook_ref'), false);
  state = r3.nextScopeState;

  // Turn 4: chron-1 reverts B -> A (A -> B -> A)! MUST emit full verbatim update + supersedes="LP-1", NEVER stale ref LP-1!
  const r4 = await processRequestTurn({
    scopeKey: 's11',
    currRawMessages: [sysMsg, { role: 'system', content: loreVerA }, ...sliceTurns(5)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(sliceTurns(5)),
    lorebookEntries: entriesA,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 5000,
  });
  const active4 = r4.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  assert.ok(active4);
  assert.equal(active4.content.includes('active_lorebook_ref'), false, 'A -> B -> A must NEVER emit stale ref LP-1');
  assert.ok(active4.content.includes('mode="update"'));
  assert.ok(active4.content.includes('supersedes="LP-1"'));
  assert.ok(active4.content.includes(loreVerA), 'A -> B -> A must emit full verbatim content');
  state = r4.nextScopeState;

  // Turn 5: chron-2 1st obs (still within maxLorebookPoolEntries: 1 because not promoted yet)
  const r5 = await processRequestTurn({
    scopeKey: 's11',
    currRawMessages: [sysMsg, { role: 'system', content: loreOther }, ...sliceTurns(6)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(sliceTurns(6)),
    lorebookEntries: entriesA,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 6000,
  });
  assert.equal(r5.outcome, 'fast_path');
  state = r5.nextScopeState;

  // Turn 6: chron-2 2nd obs -> would exceed maxLorebookPoolEntries: 1 -> routine auto_rebase (lorebook_pool_limit)!
  const r6 = await processRequestTurn({
    scopeKey: 's11',
    currRawMessages: [sysMsg, { role: 'system', content: loreOther }, ...sliceTurns(7)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(sliceTurns(7)),
    lorebookEntries: entriesA,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 7000,
  });
  assert.equal(r6.outcome, 'auto_rebase');
  assert.equal(r6.reason, 'lorebook_pool_limit');
  assert.equal(r6.nextScopeState.lorebookPool.totalPoolEntries, 0, 'Fresh Epoch starts with empty pool');
  assert.ok(r6.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreOther)));
});

// ============================================================================
// T12: fast_path_replay, insertPosition, !providerReady, Toggle Off & Controller E2E
// ============================================================================
test('T12: fast_path_replay, insertPosition modes, !providerReady, toggle off, and full controller E2E with getCurrentLorebookEntries', async () => {
  const loreText = 'Moon Guild Lore: Silver coins minted before the eclipse hold double value.';
  const entries = [
    { id: 'lb-moon', comment: 'Moon Guild', key: 'moon', content: loreText, alwaysActive: false },
  ];
  const sysMsg = { role: 'system', content: 'Base system narrative rules.' };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Check coin.' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'It shines.' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'Ask guild.' };

  // 1. !providerReady returns original unstripped messages
  const rUnconf = await processRequestTurn({
    scopeKey: 's12-unconf',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    settings: makeSettings(),
    apiKey: '',
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  assert.equal(rUnconf.messages.length, 3);
  assert.equal(rUnconf.messages[1].content, loreText, 'Unconfigured provider must pass original unstripped messages');

  // 2. fast_path_replay replays exact tiered messages (including activeLorebookMsg + deferredTail)
  const r0 = await processRequestTurn({
    scopeKey: 's12',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    settings: makeSettings(),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  const rReplay = await processRequestTurn({
    scopeKey: 's12',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    settings: makeSettings(),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1500,
  });
  assert.equal(rReplay.outcome, 'fast_path_replay');
  assert.deepEqual(rReplay.messages, r0.messages);

  // 3. Toggling dynamicLorebookIsolation OFF triggers clean routine auto_rebase (dynamic_lorebook_toggled)
  const rOff = await processRequestTurn({
    scopeKey: 's12',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1, a1, u2],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    settings: makeSettings({ dynamicLorebookIsolation: false }),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(rOff.outcome, 'auto_rebase');
  assert.equal(rOff.reason, 'dynamic_lorebook_toggled');
  assert.equal(rOff.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), false);

  // 4. insertPosition: 'after_last_user' places Tier 3 after u_curr while still physically removing on deactivation
  const rAfter0 = await processRequestTurn({
    scopeKey: 's12-after',
    currRawMessages: [sysMsg, u1],
    prevScopeState: null,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    settings: makeSettings({ insertPosition: 'after_last_user' }),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  const rAfter1 = await processRequestTurn({
    scopeKey: 's12-after',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1, a1, u2],
    prevScopeState: rAfter0.nextScopeState,
    chatMessageIds: new Set(['u1', 'a1', 'u2']),
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    settings: makeSettings({ insertPosition: 'after_last_user' }),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(rAfter1.outcome, 'fast_path');
  assert.equal(rAfter1.messages[rAfter1.messages.length - 1].name, ACTIVE_LOREBOOK_MSG_NAME);
  assert.equal(rAfter1.messages[rAfter1.messages.length - 2].memo, 'u2');

  // 5. Full controller E2E using api.getCurrentLorebookEntries()
  const pluginStore = new Map();
  const localStore = new Map();
  const mockApi = {
    pluginStorage: {
      getItem: (k) => (pluginStore.has(k) ? pluginStore.get(k) : null),
      setItem: (k, v) => { pluginStore.set(k, v); },
      removeItem: (k) => { pluginStore.delete(k); },
    },
    getLocalPluginStorage: async () => ({
      getItem: async (k) => (localStore.has(k) ? localStore.get(k) : null),
      setItem: async (k, v) => { localStore.set(k, v); },
      removeItem: async (k) => { localStore.delete(k); },
    }),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'char-3tier', name: 'Lyra' }),
    getChatFromIndex: async () => ({
      id: 'chat-3tier',
      message: [
        { chatId: 'u1', role: 'user', data: 'Check coin.' },
        { chatId: 'a1', role: 'char', data: 'It shines.' },
        { chatId: 'u2', role: 'user', data: 'Ask guild.' },
      ],
    }),
    getCurrentLorebookEntries: async () => entries,
  };
  let clock = 10000;
  const ctrl = createJevcacheController(mockApi, { nowFn: () => clock });
  await ctrl.saveApiKey(TEST_API_KEY);
  await ctrl.saveSettings(makeSettings());

  const out0 = await ctrl.handleBeforeRequest([sysMsg, u1], 'model');
  assert.equal(out0.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), false);

  clock += 1000;
  const out1 = await ctrl.handleBeforeRequest(
    [sysMsg, { role: 'system', content: loreText }, u1, a1, u2],
    'model'
  );
  assert.ok(out1.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreText)));
  const summary = await ctrl.getCurrentScopeSummary();
  assert.equal(summary.lorebookPoolEntries, 0);
  const stats = await ctrl.getStats();
  assert.equal(stats.jevCalls, 0, 'Controller E2E dynamic lorebook activation must cost 0 Jev calls');
});
