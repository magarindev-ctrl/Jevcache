import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_LOREBOOK_MSG_NAME,
  DEFAULT_SETTINGS,
  LOREBOOK_POOL_MSG_NAME,
  RECOMMENDED_300K_SETTINGS,
  estimateTokens,
  normalizeSettings,
} from '../src/config.js';
import { createStorage } from '../src/storage.js';
import {
  normalizeLorebookEntry,
  collectDynamicLorebookCatalog,
  reconstructPatternBMessage,
  splitPatternBLorebooksInMessage,
  extractDynamicLorebooksFromPreChat,
  escapeLorebookTagContent,
  formatActiveLorebookMessage,
  collectVerifiedPoolHashes,
  evaluateLorebookPoolTransition,
} from '../src/lorebook.js';
import { DELTA_MSG_NAME, CONTINUE_SENTINEL, resolveChatScope } from '../src/scope.js';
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

// ============================================================================
// T13 (P1-LB-R1): Protect Historical Assistant & Unmarked Dialogue After NewChat / In Store
// ============================================================================
test('T13 (P1-LB-R1): Single-marker historical assistant dialogue quoting an inactive lorebook is never extracted into Tier 3', async () => {
  const quotedLore = 'The Crimson Guild watches the northern harbor after sunset every winter.';
  const entries = [
    { id: 'lb-crimson', comment: 'Crimson Guild', key: 'crimson', content: quotedLore, alwaysActive: false },
  ];
  const sysMsg = { role: 'system', content: 'Narrator instructions for the harbor.' };
  const newChat = { role: 'system', memo: 'NewChat', content: '[Start a new chat]' };
  const u1 = { role: 'user', content: 'What did the rumor say?' };
  const a1Inline = { role: 'assistant', content: `She whispered carefully:\n${quotedLore}\nThen stepped back.` };
  const a1Exact = { role: 'assistant', content: quotedLore };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'Let us head inland.' };

  // Case A: [Start a new chat] with unmarked U1/A1 (inline quote) and marked U2
  const extInline = extractDynamicLorebooksFromPreChat(
    [sysMsg, newChat, u1, a1Inline, u2],
    entries,
    { chatMessageIds: new Set(['u2']), chatMeta: makeChatMeta([u1, a1Inline, u2]) }
  );
  assert.equal(extInline.extractedEntries.length, 0);
  assert.equal(extInline.strippedMessages.length, 5);
  assert.equal(extInline.strippedMessages[3].content, a1Inline.content);

  // Case B: [Start a new chat] with exact standalone assistant quote
  const extExact = extractDynamicLorebooksFromPreChat(
    [sysMsg, newChat, u1, a1Exact, u2],
    entries,
    { chatMessageIds: new Set(['u2']), chatMeta: makeChatMeta([u1, a1Exact, u2]) }
  );
  assert.equal(extExact.extractedEntries.length, 0);
  assert.equal(extExact.strippedMessages.length, 5);
  assert.equal(extExact.strippedMessages[3].content, quotedLore);

  // Case C: Without [Start a new chat], store-confirmed unmarked U1/A1 before marked U2
  const extNoMarker = extractDynamicLorebooksFromPreChat(
    [sysMsg, { role: 'user', content: quotedLore }, a1Exact, u2],
    entries,
    {
      chatMessageIds: new Set(['u2']),
      chatMeta: makeChatMeta([{ role: 'user', content: quotedLore }, a1Exact, u2]),
    }
  );
  assert.equal(extNoMarker.extractedEntries.length, 0);
  assert.equal(extNoMarker.strippedMessages.length, 4);
});

// ============================================================================
// T14 (P1-LB-R2): Legacy v0.3.13 Upgrade, Catalog Failure & Jev Fail-Open Recovery
// ============================================================================
test('T14 (P1-LB-R2): Legacy v0.3.13 baselines, catalog-unavailable baselines, and Jev fail_open raw baselines cleanly rebase once catalog is available', async () => {
  const loreText = 'The Crimson Guild watches the northern harbor after sunset.';
  const entries = [
    { id: 'lb-crimson', comment: 'Crimson Guild', key: 'crimson', content: loreText, alwaysActive: false },
  ];
  const sysMsg = { role: 'system', content: 'You are a fantasy narrator.\n' + 'Static lore pad.\n'.repeat(25) };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'turn 3' };
  const allIds = new Set(['u1', 'a1', 'u2', 'a2', 'u3']);

  // 1. Legacy v0.3.13 baseline (no lorebookIsolationVersion / lorebookIsolatedBaseline)
  const rLegacyRaw = await processRequestTurn({
    scopeKey: 's14-legacy',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: [],
    settings: makeSettings({ dynamicLorebookIsolation: false }),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  const simulatedV0313State = JSON.parse(JSON.stringify(rLegacyRaw.nextScopeState));
  delete simulatedV0313State.dynamicLorebookIsolation;
  delete simulatedV0313State.lorebookPoolEnabled;
  delete simulatedV0313State.lorebookIsolationVersion;
  delete simulatedV0313State.lorebookIsolatedBaseline;
  delete simulatedV0313State.lorebookPool;

  // 1a. Deactivated on first v0.4.0 turn -> rebases, purges old lorebook from frozen prefix, 0 Jev calls
  const jevCallsLegacy = [];
  const rUpDeact = await processRequestTurn({
    scopeKey: 's14-legacy',
    currRawMessages: [sysMsg, u1, a1, u2],
    prevScopeState: simulatedV0313State,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    lorebookCatalogLoaded: true,
    settings: makeSettings(),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(jevCallsLegacy),
    nowMs: 2000,
  });
  assert.equal(rUpDeact.outcome, 'auto_rebase');
  assert.equal(rUpDeact.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(jevCallsLegacy.length, 0);
  assert.equal(rUpDeact.messages.some((m) => String(m.content || '').includes(loreText)), false);

  // 1b. Kept active on first v0.4.0 turn -> rebases, isolates to Tier 3 once (zero duplication!)
  const rUpKeep = await processRequestTurn({
    scopeKey: 's14-legacy',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1, a1, u2],
    prevScopeState: simulatedV0313State,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    lorebookCatalogLoaded: true,
    settings: makeSettings(),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(rUpKeep.outcome, 'auto_rebase');
  assert.equal(rUpKeep.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(rUpKeep.messages.filter((m) => String(m.content || '').includes(loreText)).length, 1);
  assert.equal(rUpKeep.nextScopeState.frozenSentPrefix.some((m) => String(m.content || '').includes(loreText)), false);

  // 2. Temporary catalog-unavailable Turn 0 -> Turn 1 with catalog rebases cleanly
  const rCatFail0 = await processRequestTurn({
    scopeKey: 's14-cat',
    currRawMessages: [sysMsg, { role: 'system', content: loreText }, u1],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: [],
    lorebookCatalogLoaded: false,
    settings: makeSettings(),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  assert.equal(rCatFail0.nextScopeState.lorebookIsolatedBaseline, false);
  const rCatRecover1 = await processRequestTurn({
    scopeKey: 's14-cat',
    currRawMessages: [sysMsg, u1, a1, u2],
    prevScopeState: rCatFail0.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    lorebookCatalogLoaded: true,
    settings: makeSettings(),
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(rCatRecover1.outcome, 'auto_rebase');
  assert.equal(rCatRecover1.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(rCatRecover1.messages.some((m) => String(m.content || '').includes(loreText)), false);

  // 3. Jev fail_open saved raw unisolated baseline -> next turn cleanly rebases & purges deactivated lorebook
  const offSettings = makeSettings({ preChatSystemPromotion: 'off', tailOptimizationEnabled: false });
  const rFo0 = await processRequestTurn({
    scopeKey: 's14-fo',
    currRawMessages: [sysMsg, { role: 'system', content: '<Stats>\nHP: 90\n</Stats>' }, u1],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    lorebookCatalogLoaded: true,
    settings: offSettings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  const rFo1 = await processRequestTurn({
    scopeKey: 's14-fo',
    currRawMessages: [
      sysMsg,
      { role: 'system', content: loreText },
      { role: 'system', content: '<Stats>\nHP: 70\n</Stats>' },
      u1,
      a1,
      u2,
    ],
    prevScopeState: rFo0.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1, u2]),
    lorebookEntries: entries,
    lorebookCatalogLoaded: true,
    settings: offSettings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: async () => ({ ok: false, callCount: 1, reason: 'timeout' }),
    nowMs: 2000,
  });
  assert.equal(rFo1.outcome, 'fail_open');
  assert.equal(rFo1.nextScopeState.lorebookIsolatedBaseline, false);
  const rFo2 = await processRequestTurn({
    scopeKey: 's14-fo',
    currRawMessages: [sysMsg, { role: 'system', content: '<Stats>\nHP: 70\n</Stats>' }, u1, a1, u2, a2, u3],
    prevScopeState: rFo1.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1, u2, a2, u3]),
    lorebookEntries: entries,
    lorebookCatalogLoaded: true,
    settings: offSettings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 3000,
  });
  assert.equal(rFo2.outcome, 'auto_rebase');
  assert.equal(rFo2.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(rFo2.messages.some((m) => String(m.content || '').includes(loreText)), false);
});

// ============================================================================
// T15 (P1-LB-R3): CBS Edge Placeholders Preserve Surrounding Instructions & XML Tags
// ============================================================================
test('T15 (P1-LB-R3): CBS leading/trailing placeholders never swallow surrounding system instructions or XML delimiters', () => {
  const leadingEntry = {
    id: 'cbs-lead',
    comment: 'Guard',
    content: '{{char}} guards the Moonlight Tavern from the soldiers of the Black Legion.',
    alwaysActive: false,
  };
  const trailingEntry = {
    id: 'cbs-trail',
    comment: 'Harbor Gate',
    content: 'The harbor gate opens only for guild members of rank {{getvar::rank}}',
    alwaysActive: false,
  };
  const bothEntry = {
    id: 'cbs-both',
    comment: 'Both',
    content: '{{char}} guards the Moonlight Tavern from the soldiers of {{getvar::army}}',
    alwaysActive: false,
  };
  const rule = 'Answer only in Korean. Never narrate the user’s actions.';
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Hello.' };

  // 1. Leading CBS preceded by permanent system instructions must NOT trigger Pattern A; Pattern B keeps instructions!
  const leadRendered = 'Luna guards the Moonlight Tavern from the soldiers of the Black Legion.';
  const leadExt = extractDynamicLorebooksFromPreChat(
    [{ role: 'system', content: `${rule}\n\n${leadRendered}` }, u1],
    [leadingEntry],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(leadExt.patternACount, 0, 'Must NOT swallow permanent system instructions as Pattern A');
  assert.equal(leadExt.patternBCount, 1);
  assert.equal(leadExt.strippedMessages[0].content, rule);
  assert.equal(leadExt.extractedEntries[0].renderedText, leadRendered);

  // 2. Trailing CBS followed by permanent instructions
  const trailRendered = 'The harbor gate opens only for guild members of rank Captain';
  const trailExt = extractDynamicLorebooksFromPreChat(
    [{ role: 'system', content: `${trailRendered}\n\n${rule}` }, u1],
    [trailingEntry],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(trailExt.patternACount, 0);
  assert.equal(trailExt.patternBCount, 1);
  assert.equal(trailExt.strippedMessages[0].content, rule);
  assert.equal(trailExt.extractedEntries[0].renderedText, trailRendered);

  // 3. Both leading & trailing CBS surrounded by permanent instructions
  const bothRendered = 'Luna guards the Moonlight Tavern from the soldiers of Raven Guard';
  const bothExt = extractDynamicLorebooksFromPreChat(
    [{ role: 'system', content: `${rule}\n\n${bothRendered}\n\n${rule}` }, u1],
    [bothEntry],
    { chatMessageIds: new Set(['u1']) }
  );
  assert.equal(bothExt.patternACount, 0);
  assert.equal(bothExt.patternBCount, 1);
  assert.equal(bothExt.strippedMessages[0].content, `${rule}\n\n${rule}`);
  assert.equal(bothExt.extractedEntries[0].renderedText, bothRendered);

  // 4. XML wrapper preservation for BOTH leading and trailing CBS
  const xmlTrail = splitPatternBLorebooksInMessage(
    `<lore>${trailRendered}</lore>`,
    collectDynamicLorebookCatalog([trailingEntry])
  );
  assert.equal(xmlTrail.matched, true);
  assert.equal(xmlTrail.residualText, '<lore></lore>');
  assert.equal(xmlTrail.extractedSpans[0].text, trailRendered);

  const xmlLead = splitPatternBLorebooksInMessage(
    `<lore>${leadRendered}</lore>`,
    collectDynamicLorebookCatalog([leadingEntry])
  );
  assert.equal(xmlLead.matched, true);
  assert.equal(xmlLead.residualText, '<lore></lore>');
  assert.equal(xmlLead.extractedSpans[0].text, leadRendered);
});

// ============================================================================
// T16 (P1-LB-R4): Rapid A -> B -> A Rerolls Keep Persisted Pool & Storage Synchronized
// ============================================================================
test('T16 (P1-LB-R4): Rapid A -> B -> A rerolls evict stale recentRawCache entries so storage and Turn 3 stay synced to A', async () => {
  const silverLore = makeLargeLoreText('SilverFleet', 25);
  const crimsonLore = makeLargeLoreText('CrimsonFleet', 25);
  const entries = [
    { id: 'lb-silver', comment: 'Silver Fleet', content: silverLore, alwaysActive: false },
    { id: 'lb-crimson', comment: 'Crimson Fleet', content: crimsonLore, alwaysActive: false },
  ];
  const pad = 'Static world foundation.\n'.repeat(30);
  const mkSys = (hp) => ({ role: 'system', content: `${pad}\n<Status>\nHP: ${hp}/100\n</Status>` });
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'turn 3' };

  const pluginStore = new Map();
  const localStore = new Map();
  let liveMessages = [
    { chatId: 'u1', role: 'user', data: 'turn 1' },
  ];
  let jevFetchCount = 0;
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
    getCharacterFromIndex: async () => ({ chaId: 'char-r4', name: 'Lyra' }),
    getChatFromIndex: async () => ({ id: 'chat-r4', message: liveMessages }),
    getCurrentLorebookEntries: async () => entries,
    nativeFetch: async () => {
      jevFetchCount += 1;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
              h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
              h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
              h0_contradiction: { type: 'noul', noul: 0.1 },
              h0_priority: { type: 'score', score: 2 },
            },
            usage: { inputTokens: 200, outputTokens: 10, cost: 0.00001 },
          });
        },
      };
    },
  };

  let clock = 10_000;
  const ctrl = createJevcacheController(mockApi, { nowFn: () => clock });
  await ctrl.saveApiKey(TEST_API_KEY);
  await ctrl.saveSettings(makeSettings({ lorebookPoolMinTokens: 200 }));

  // Turn 1: Silver + Crimson both active (observedCount = 1), HP 100
  await ctrl.handleBeforeRequest(
    [mkSys(100), { role: 'system', content: silverLore }, { role: 'system', content: crimsonLore }, u1],
    'model'
  );

  // Turn 2A: Silver active (promotes Silver LP-1), HP 90
  liveMessages = [
    { chatId: 'u1', role: 'user', data: 'turn 1' },
    { chatId: 'a1', role: 'char', data: 'reply 1' },
    { chatId: 'u2', role: 'user', data: 'turn 2' },
  ];
  const req2A = [mkSys(90), { role: 'system', content: silverLore }, u1, a1, u2];
  clock += 3_000;
  const out2A = await ctrl.handleBeforeRequest(req2A, 'model');
  assert.ok(out2A.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('SilverFleet')));
  const jevAfter2A = jevFetchCount;

  // Consecutive identical retry of 2A (1s later) STILL hits recentRawCache (0 extra Jev calls!)
  clock += 1_000;
  const out2ARetryImmediate = await ctrl.handleBeforeRequest(req2A, 'model');
  assert.equal(jevFetchCount, jevAfter2A, 'Consecutive identical retry must keep recentRawCache deduplication');
  assert.deepEqual(out2ARetryImmediate, out2A);

  // Turn 2B (3s later): Reroll to Crimson (promotes Crimson LP-1), HP 60
  const req2B = [mkSys(60), { role: 'system', content: crimsonLore }, u1, a1, u2];
  clock += 3_000;
  const out2B = await ctrl.handleBeforeRequest(req2B, 'model');
  assert.ok(out2B.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('CrimsonFleet')));

  // Turn 2A again (3s later — within 30s TTL!): MUST miss recentRawCache and re-commit Silver + HP 90!
  clock += 3_000;
  const out2AAgain = await ctrl.handleBeforeRequest(req2A, 'model');
  assert.ok(out2AAgain.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('SilverFleet')));
  assert.equal(out2AAgain.some((m) => String(m.content || '').includes('CrimsonFleet')), false);

  // Turn 3 (3s later): Neither lorebook active, HP 90 -> MUST carry Silver LP-1 + HP 90 (ZERO Crimson / HP 60!)
  liveMessages = [
    { chatId: 'u1', role: 'user', data: 'turn 1' },
    { chatId: 'a1', role: 'char', data: 'reply 1' },
    { chatId: 'u2', role: 'user', data: 'turn 2' },
    { chatId: 'a2', role: 'char', data: 'reply 2' },
    { chatId: 'u3', role: 'user', data: 'turn 3' },
  ];
  clock += 3_000;
  const out3 = await ctrl.handleBeforeRequest([mkSys(90), u1, a1, u2, a2, u3], 'model');
  assert.equal(out3.some((m) => String(m.content || '').includes('CrimsonFleet')), false, 'Discarded Crimson pool must NOT leak into Turn 3');
  assert.equal(out3.some((m) => String(m.content || '').includes('HP: 60/100')), false, 'Discarded HP 60 delta must NOT leak into Turn 3');
  assert.ok(out3.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('SilverFleet')));
  assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 90/100')));
});

// ============================================================================
// T17 (P1-LB-R5): No Perpetual Pool Rebase + Enforced Lowered Pool Ceiling
// ============================================================================
test('T17 (P1-LB-R5): Continuously active entries exceeding maxLorebookPoolTokens avoid perpetual rebasing, and lowered ceilings trigger one clean rebase', async () => {
  const big1 = makeLargeLoreText('Sapphire', 14); // ~600 tokens
  const big2 = makeLargeLoreText('Emerald', 14);  // ~600 tokens
  const huge1 = makeLargeLoreText('Indigo', 36);  // ~1500 tokens (> 1000 ceiling alone)
  const entriesBoth = [
    { id: 'sapphire', comment: 'Sapphire', content: big1, alwaysActive: false },
    { id: 'emerald', comment: 'Emerald', content: big2, alwaysActive: false },
  ];
  const entriesHuge = [
    { id: 'indigo', comment: 'Indigo', content: huge1, alwaysActive: false },
  ];
  const sysMsg = { role: 'system', content: 'Narrator baseline instructions.' };
  const allTurns = [{ role: 'user', memo: 'u1', removable: true, content: 'u1' }];
  for (let n = 2; n <= 6; n++) {
    allTurns.push(
      { role: 'assistant', memo: `a${n - 1}`, removable: true, content: `a${n - 1}` },
      { role: 'user', memo: `u${n}`, removable: true, content: `u${n}` }
    );
  }
  const allIds = new Set(allTurns.map((t) => t.memo));
  const sliceTurns = (n) => allTurns.slice(0, 1 + (n - 1) * 2);

  // 1. Two continuously active ~600-tok entries under maxLorebookPoolTokens: 1000 -> NO perpetual rebase!
  let state = null;
  for (let n = 1; n <= 5; n++) {
    const res = await processRequestTurn({
      scopeKey: 's17-two',
      currRawMessages: [sysMsg, { role: 'system', content: big1 }, { role: 'system', content: big2 }, ...sliceTurns(n)],
      prevScopeState: state,
      chatMessageIds: allIds,
      chatMeta: makeChatMeta(sliceTurns(n)),
      lorebookEntries: entriesBoth,
      settings: makeSettings({ maxLorebookPoolTokens: 1000 }),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
      nowMs: n * 1000,
    });
    if (n === 1) {
      assert.equal(res.outcome, 'baseline_created');
    } else {
      assert.equal(res.outcome, 'fast_path', `Turn ${n} must stay fast_path (no perpetual rebase)`);
      assert.equal(res.prefixPreserved, true);
      assert.equal(res.nextScopeState.lorebookPool.totalPoolEntries, 1, 'Entry 1 stays pooled in LP-1');
      assert.ok(res.nextScopeState.lorebookPool.totalPoolTokens <= 1000);
      const active = res.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
      assert.ok(active && active.content.includes('active_lorebook_ref id="LP-1"'));
      assert.ok(active && active.content.includes(big2), 'Overflow Entry 2 stays full verbatim in Tier 3');
    }
    state = res.nextScopeState;
  }

  // 2. Single entry larger than maxLorebookPoolTokens never rebases
  let hugeState = null;
  for (let n = 1; n <= 3; n++) {
    const res = await processRequestTurn({
      scopeKey: 's17-huge',
      currRawMessages: [sysMsg, { role: 'system', content: huge1 }, ...sliceTurns(n)],
      prevScopeState: hugeState,
      chatMessageIds: allIds,
      chatMeta: makeChatMeta(sliceTurns(n)),
      lorebookEntries: entriesHuge,
      settings: makeSettings({ maxLorebookPoolTokens: 1000 }),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
      nowMs: n * 1000,
    });
    if (n > 1) {
      assert.equal(res.outcome, 'fast_path');
      assert.equal(res.nextScopeState.lorebookPool.totalPoolEntries, 0);
    }
    hugeState = res.nextScopeState;
  }

  // 3. Lowering maxLorebookPoolTokens from 12000 -> 1000 on an existing 1216-tok pool triggers ONE clean rebase then stabilizes
  let lowState = null;
  for (let n = 1; n <= 4; n++) {
    const maxTok = n <= 2 ? 12000 : 1000;
    const res = await processRequestTurn({
      scopeKey: 's17-lower',
      currRawMessages: [sysMsg, { role: 'system', content: big1 }, { role: 'system', content: big2 }, ...sliceTurns(n)],
      prevScopeState: lowState,
      chatMessageIds: allIds,
      chatMeta: makeChatMeta(sliceTurns(n)),
      lorebookEntries: entriesBoth,
      settings: makeSettings({ maxLorebookPoolTokens: maxTok }),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
      nowMs: n * 1000,
    });
    if (n === 2) {
      assert.equal(res.nextScopeState.lorebookPool.totalPoolEntries, 2);
      assert.ok(res.nextScopeState.lorebookPool.totalPoolTokens > 1000);
    } else if (n === 3) {
      assert.equal(res.outcome, 'auto_rebase', 'Lowering ceiling below existing pool must rebase');
      assert.equal(res.reason, 'lorebook_pool_limit');
      assert.equal(res.nextScopeState.lorebookPool.totalPoolEntries, 0);
    } else if (n === 4) {
      assert.equal(res.outcome, 'fast_path', 'Turn after lowered-ceiling rebase must stabilize with 0 loop');
      assert.equal(res.nextScopeState.lorebookPool.totalPoolEntries, 1);
      assert.ok(res.nextScopeState.lorebookPool.totalPoolTokens <= 1000);
    }
    lowState = res.nextScopeState;
  }
});

// ============================================================================
// T18 (P1-LB-R6): Empty-Input Generate Preserves Chronological Order After Deferred Tail
// ============================================================================
test('T18 (P1-LB-R6): Empty-input Generate with deferred Turn 1 user appends new delta & active lorebook AFTER [U1, A1]', async () => {
  const loreText = 'Harbor Lighthouse Lore: The brass foghorn sounds three times when warships approach.';
  const entries = [
    { id: 'lb-horn', comment: 'Lighthouse', content: loreText, alwaysActive: false },
  ];
  const pad = 'Static world foundation.\n'.repeat(25);
  const mkSys = (hp) => ({ role: 'system', content: `${pad}\n<Status>\nHP: ${hp}/100\n</Status>` });
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'Watch the harbor.' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'A ship looms in the fog.' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'The foghorn booms thrice.' };
  const allIds = new Set(['u1', 'a1', 'a2']);
  const settings = makeSettings({ insertPosition: 'before_last_user' });
  const evalJev = makeStatusJevMock();

  // Turn 1: U1 active WITH lorebook -> U1 is deferred in lastDeferredTailMessages
  const r1 = await processRequestTurn({
    scopeKey: 's18',
    currRawMessages: [mkSys(100), { role: 'system', content: loreText }, u1],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 1000,
  });
  assert.equal(r1.nextScopeState.lastDeferredTailMessages.length, 1);

  // Turn 2: Empty-input Generate (only A1 added, HP -> 80, lorebook active)
  const r2 = await processRequestTurn({
    scopeKey: 's18',
    currRawMessages: [mkSys(80), { role: 'system', content: loreText }, u1, a1],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 2000,
  });
  assert.equal(r2.outcome, 'relocated');
  assert.equal(r2.prefixPreserved, true);
  const u1Idx2 = r2.messages.findIndex((m) => m.memo === 'u1');
  const a1Idx2 = r2.messages.findIndex((m) => m.memo === 'a1');
  const deltaIdx2 = r2.messages.findIndex((m) => m.name === DELTA_MSG_NAME);
  const activeIdx2 = r2.messages.findIndex((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  assert.ok(
    u1Idx2 >= 0 && a1Idx2 === u1Idx2 + 1 && deltaIdx2 === a1Idx2 + 1 && activeIdx2 === deltaIdx2 + 1,
    `Expected System -> U1 -> A1 -> Delta -> ActiveLorebook, got indices ${JSON.stringify({ u1Idx2, a1Idx2, deltaIdx2, activeIdx2 })}`
  );

  // Turn 3: Second consecutive empty-input Generate (A2 added, HP -> 60)
  const r3 = await processRequestTurn({
    scopeKey: 's18',
    currRawMessages: [mkSys(60), { role: 'system', content: loreText }, u1, a1, a2],
    prevScopeState: r2.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta([u1, a1, a2]),
    lorebookEntries: entries,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 3000,
  });
  assert.equal(r3.outcome, 'relocated');
  assert.equal(r3.prefixPreserved, true);
  const a2Idx3 = r3.messages.findIndex((m) => m.memo === 'a2');
  const lastDeltaIdx3 = r3.messages.findLastIndex((m) => m.name === DELTA_MSG_NAME);
  const activeIdx3 = r3.messages.findIndex((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  assert.ok(a2Idx3 > deltaIdx2 && lastDeltaIdx3 === a2Idx3 + 1 && activeIdx3 === lastDeltaIdx3 + 1);
});

// ============================================================================
// T19 (P1-LB-R7): Colliding / Ambiguous Entry Metadata Excluded From Pooling (No Stale Ref)
// ============================================================================
test('T19 (P1-LB-R7): Untitled entries sharing the same key stay isolated in Tier 3 without pooling and never emit stale ref on A->A->B->A', async () => {
  const entryA1 = makeLargeLoreText('HarborNorth', 18);
  const entryA1Edited = `${entryA1}\nUpdate: The northern drawbridge is raised until dawn.`;
  const entryA2 = makeLargeLoreText('HarborSouth', 18);

  // Two entries with NO id, NO comment, and identical key: 'harbor'
  const entriesInitial = [
    { key: 'harbor', content: entryA1, alwaysActive: false },
    { key: 'harbor', content: entryA2, alwaysActive: false },
  ];
  const entriesEdited = [
    { key: 'harbor', content: entryA1Edited, alwaysActive: false },
    { key: 'harbor', content: entryA2, alwaysActive: false },
  ];

  const settings = makeSettings({ lorebookPoolMinTokens: 200 });
  const sysMsg = { role: 'system', content: 'Narrator baseline.' };
  const allTurns = [{ role: 'user', memo: 'u1', removable: true, content: 'u1' }];
  for (let n = 2; n <= 5; n++) {
    allTurns.push(
      { role: 'assistant', memo: `a${n - 1}`, removable: true, content: `a${n - 1}` },
      { role: 'user', memo: `u${n}`, removable: true, content: `u${n}` }
    );
  }
  const allIds = new Set(allTurns.map((t) => t.memo));
  const sliceTurns = (n) => allTurns.slice(0, 1 + (n - 1) * 2);

  // Turn 1 (A), Turn 2 (A), Turn 3 (B), Turn 4 (A)
  const sequence = [
    { n: 1, content: entryA1, catalog: entriesInitial },
    { n: 2, content: entryA1, catalog: entriesInitial },
    { n: 3, content: entryA1Edited, catalog: entriesEdited },
    { n: 4, content: entryA1, catalog: entriesInitial },
  ];
  let state = null;
  for (const step of sequence) {
    const res = await processRequestTurn({
      scopeKey: 's19',
      currRawMessages: [sysMsg, { role: 'system', content: step.content }, ...sliceTurns(step.n)],
      prevScopeState: state,
      chatMessageIds: allIds,
      chatMeta: makeChatMeta(sliceTurns(step.n)),
      lorebookEntries: step.catalog,
      settings,
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
      nowMs: step.n * 1000,
    });
    assert.equal(res.nextScopeState.lorebookPool.totalPoolEntries, 0, 'Ambiguous metadata entries must not enter Frozen Pool');
    const active = res.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
    assert.ok(active && active.content.includes(step.content), `Turn ${step.n} must emit full verbatim content in Tier 3`);
    assert.equal(active.content.includes('active_lorebook_ref'), false, `Turn ${step.n} must never emit stale pool ref`);
    state = res.nextScopeState;
  }
});

// ============================================================================
// T20 (P1-LB-R8): Mid-Epoch Catalog Lookup Failure Uses State-Immutable Fail-Open
// ============================================================================
test('T20 (P1-LB-R8): Mid-epoch catalog lookup failure passes raw messages through without contaminating delta ledger or sending lorebook to Jev', async () => {
  const loreBody = 'The lighthouse at the Crimson Guild is guarded by three dragons after sunset.';
  const card = { id: 'red', comment: 'Crimson', content: loreBody, alwaysActive: false };
  const pad = 'Follow the harbor storyline. Always write in the third person.\n'.repeat(25);
  const sysMsg = { role: 'system', content: `${pad}<Status>\nHP: 100/100\n</Status>` };
  const turns = [
    { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
    { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' },
    { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
    { role: 'assistant', memo: 'a3', removable: true, content: 'reply 3' },
    { role: 'user', memo: 'u4', removable: true, content: 'turn 4' },
  ];

  const pluginStore = new Map();
  const localStore = new Map();
  let failCatalog = false;
  let liveMessages = [];
  const jevPayloads = [];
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
    getCharacterFromIndex: async () => ({ chaId: 'char-r8', name: 'Lyra' }),
    getChatFromIndex: async () => ({ id: 'chat-r8', message: liveMessages }),
    getCurrentLorebookEntries: async () => {
      if (failCatalog) throw new Error('temporary catalog failure');
      return [card];
    },
    nativeFetch: async (_url, opts) => {
      jevPayloads.push(String(opts?.body || ''));
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
              h0_boundary: { type: 'choice', choice: 'L4_message', confidence: 0.95 },
              h0_source: { type: 'choice', choice: 'lorebook', confidence: 0.95 },
              h0_contradiction: { type: 'noul', noul: 0.1 },
              h0_priority: { type: 'score', score: 1 },
            },
            usage: { inputTokens: 150, outputTokens: 5, costUsd: 0.00001 },
          });
        },
      };
    },
  };

  let clock = 10_000;
  const ctrl = createJevcacheController(mockApi, { nowFn: () => clock });
  await ctrl.saveApiKey(TEST_API_KEY);
  await ctrl.saveSettings(makeSettings());

  const runTurn = async (n, { includeLore = true, fail = false } = {}) => {
    failCatalog = fail;
    const chat = turns.slice(0, 2 * n - 1);
    liveMessages = chat.map((t) => ({
      role: t.role === 'user' ? 'user' : 'char',
      chatId: t.memo,
      data: t.content,
    }));
    clock += 3_000;
    const raw = [sysMsg, ...(includeLore ? [{ role: 'system', content: loreBody }] : []), ...chat];
    return { raw, out: await ctrl.handleBeforeRequest(raw, 'model') };
  };

  // Turn 1: catalog available -> isolated into Tier 3
  const t1 = await runTurn(1, { includeLore: true, fail: false });
  assert.ok(t1.out.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreBody)));

  // Turn 2: catalog lookup throws -> state-immutable raw passthrough, 0 Jev calls!
  const t2 = await runTurn(2, { includeLore: true, fail: true });
  assert.deepEqual(t2.out, t2.raw, 'Mid-epoch catalog failure must pass raw messages through untouched');
  assert.equal(jevPayloads.length, 0, 'Unidentified dynamic lorebook must NEVER be sent to Jev');

  // Turn 3: catalog recovers with lore active -> clean Tier 3 isolation, ZERO delta contamination, 0 Jev calls!
  const t3 = await runTurn(3, { includeLore: true, fail: false });
  assert.equal(t3.out.filter((m) => String(m.content || '').includes(loreBody)).length, 1);
  assert.equal(t3.out.some((m) => m.name === DELTA_MSG_NAME), false);
  assert.ok(t3.out.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(loreBody)));
  assert.equal(jevPayloads.length, 0);

  // Turn 4: catalog recovers with lore inactive -> 100% physically absent!
  const t4 = await runTurn(4, { includeLore: false, fail: false });
  assert.equal(t4.out.some((m) => String(m.content || '').includes(loreBody)), false);
  assert.equal(t4.out.some((m) => m.name === DELTA_MSG_NAME), false);
  assert.equal(jevPayloads.length, 0);
});

// ============================================================================
// T21 (P1-LB-R9): Overlapping A -> B -> A Rerolls Serialize Through Scope FIFO Queue
// ============================================================================
test('T21 (P1-LB-R9): Overlapping A -> B (in-flight) -> A reroll waits in FIFO queue and leaves storage synced to A', async () => {
  const silverLore = makeLargeLoreText('SilverFleet', 25);
  const crimsonLore = makeLargeLoreText('CrimsonFleet', 25);
  const entries = [
    { id: 'lb-silver', comment: 'Silver Fleet', content: silverLore, alwaysActive: false },
    { id: 'lb-crimson', comment: 'Crimson Fleet', content: crimsonLore, alwaysActive: false },
  ];
  const pad = 'Static world foundation.\n'.repeat(30);
  const mkSys = (hp) => ({ role: 'system', content: `${pad}\n<Status>\nHP: ${hp}/100\n</Status>` });
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'turn 2' };
  const a2 = { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' };
  const u3 = { role: 'user', memo: 'u3', removable: true, content: 'turn 3' };

  const pluginStore = new Map();
  const localStore = new Map();
  let liveMessages = [{ chatId: 'u1', role: 'user', data: 'turn 1' }];
  let pauseNextFetch = false;
  let resolveGate = null;
  let resolveStarted = null;
  const startedPromise = new Promise((r) => { resolveStarted = r; });
  const gatePromise = new Promise((r) => { resolveGate = r; });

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
    getCharacterFromIndex: async () => ({ chaId: 'char-r9', name: 'Lyra' }),
    getChatFromIndex: async () => ({ id: 'chat-r9', message: liveMessages }),
    getCurrentLorebookEntries: async () => entries,
    nativeFetch: async () => {
      if (pauseNextFetch) {
        pauseNextFetch = false;
        resolveStarted();
        await gatePromise;
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: 'typesafe/jev-1.14',
            answers: {
              h0_action: { type: 'choice', choice: 'relocate_to_tail', confidence: 0.95 },
              h0_boundary: { type: 'choice', choice: 'L2_section', confidence: 0.95 },
              h0_source: { type: 'choice', choice: 'status_tracker', confidence: 0.95 },
              h0_contradiction: { type: 'noul', noul: 0.1 },
              h0_priority: { type: 'score', score: 2 },
            },
            usage: { inputTokens: 200, outputTokens: 10, costUsd: 0.00001 },
          });
        },
      };
    },
  };

  let clock = 10_000;
  const ctrl = createJevcacheController(mockApi, { nowFn: () => clock });
  await ctrl.saveApiKey(TEST_API_KEY);
  await ctrl.saveSettings(makeSettings({ lorebookPoolMinTokens: 200 }));

  // Turn 1: baseline with Silver + Crimson, HP 100
  await ctrl.handleBeforeRequest(
    [mkSys(100), { role: 'system', content: silverLore }, { role: 'system', content: crimsonLore }, u1],
    'model'
  );

  // Turn 2A commits Silver + HP 90
  liveMessages = [
    { chatId: 'u1', role: 'user', data: 'turn 1' },
    { chatId: 'a1', role: 'char', data: 'reply 1' },
    { chatId: 'u2', role: 'user', data: 'turn 2' },
  ];
  const req2A = [mkSys(90), { role: 'system', content: silverLore }, u1, a1, u2];
  const req2B = [mkSys(60), { role: 'system', content: crimsonLore }, u1, a1, u2];
  clock += 3_000;
  await ctrl.handleBeforeRequest(req2A, 'model');

  // Start Turn 2B (paused awaiting Jev HTTP)
  clock += 3_000;
  pauseNextFetch = true;
  const pB = ctrl.handleBeforeRequest(req2B, 'model');
  await startedPromise;

  // While 2B is in-flight, submit 2A again -> MUST wait behind 2B instead of bypassing via recentRawCache!
  clock += 250;
  let aResolvedEarly = false;
  const pA = ctrl.handleBeforeRequest(req2A, 'model').then((res) => {
    aResolvedEarly = true;
    return res;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(aResolvedEarly, false, 'Overlapping A reroll must NOT bypass pending B via recentRawCache');

  resolveGate();
  const [outB, outA] = await Promise.all([pB, pA]);
  assert.ok(outB.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('CrimsonFleet')));
  assert.ok(outA.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('SilverFleet')));
  assert.equal(outA.some((m) => String(m.content || '').includes('CrimsonFleet')), false);

  // Turn 3 MUST observe persisted 2A (Silver + HP 90), NOT discarded 2B (Crimson + HP 60)!
  liveMessages = [
    { chatId: 'u1', role: 'user', data: 'turn 1' },
    { chatId: 'a1', role: 'char', data: 'reply 1' },
    { chatId: 'u2', role: 'user', data: 'turn 2' },
    { chatId: 'a2', role: 'char', data: 'reply 2' },
    { chatId: 'u3', role: 'user', data: 'turn 3' },
  ];
  clock += 3_000;
  const out3 = await ctrl.handleBeforeRequest([mkSys(90), u1, a1, u2, a2, u3], 'model');
  assert.equal(out3.some((m) => String(m.content || '').includes('CrimsonFleet')), false);
  assert.equal(out3.some((m) => String(m.content || '').includes('HP: 60/100')), false);
  assert.ok(out3.some((m) => m.name === LOREBOOK_POOL_MSG_NAME && m.content.includes('SilverFleet')));
  assert.ok(out3.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('HP: 90/100')));
});

// ============================================================================
// T22 (P1-LB-R10): CBS Edge Placeholders Reject Compound Inline Fields & Instructions
// ============================================================================
test('T22 (P1-LB-R10): CBS edge placeholders decline inline compound status fields and inline instructions instead of swallowing them', async () => {
  const trailEntry = {
    id: 'trail',
    comment: 'Harbor Gate',
    content: 'The harbor gate opens only for guild members of rank {{getvar::rank}}',
    alwaysActive: false,
  };
  const leadEntry = {
    id: 'lead',
    comment: 'Tavern Guard',
    content: '{{char}} guards the Moonlight Tavern from the soldiers of the Black Legion.',
    alwaysActive: false,
  };
  const u1 = { role: 'user', memo: 'u1', removable: true, content: 'turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' };
  const u2 = { role: 'user', memo: 'u2', removable: true, content: 'turn 2' };

  const compoundCases = [
    {
      entry: trailEntry,
      text: 'The harbor gate opens only for guild members of rank Captain | HP: 90/100 | Location: West Pier',
    },
    {
      entry: trailEntry,
      text: 'You are the narrator.\nThe harbor gate opens only for guild members of rank Captain — Never write dialogue for the user.',
    },
    {
      entry: leadEntry,
      text: 'Reply in Korean only | Luna guards the Moonlight Tavern from the soldiers of the Black Legion.',
    },
    {
      entry: leadEntry,
      text: 'You are the narrator.\nReply in Korean only | Luna guards the Moonlight Tavern from the soldiers of the Black Legion.',
    },
    // P1-LB-R12: Bracketed RPG status fields & leading [OOC: ...] instructions
    {
      entry: trailEntry,
      text: 'The harbor gate opens only for guild members of rank Captain [HP: 90/100]',
    },
    {
      entry: trailEntry,
      text: 'The harbor gate opens only for guild members of rank Captain [HP 90/100]',
    },
    {
      entry: trailEntry,
      text: 'The harbor gate opens only for guild members of rank Captain [HP=90]',
    },
    {
      entry: trailEntry,
      text: 'The harbor gate opens only for guild members of rank Captain [체력: 90/100]',
    },
    {
      entry: trailEntry,
      text: 'You are the narrator.\nThe harbor gate opens only for guild members of rank Captain [HP: 90/100]',
    },
    {
      entry: leadEntry,
      text: '[OOC: Reply in Korean only] Luna guards the Moonlight Tavern from the soldiers of the Black Legion.',
    },
    {
      entry: leadEntry,
      text: 'You are the narrator.\n[OOC: Reply in Korean only] Luna guards the Moonlight Tavern from the soldiers of the Black Legion.',
    },
    // P1-LB-R14: Compact comma-separated RPG status fields
    {
      entry: trailEntry,
      text: 'The harbor gate opens only for guild members of rank Captain, HP 90, MP 40',
    },
    {
      entry: trailEntry,
      text: 'You are the narrator.\nThe harbor gate opens only for guild members of rank Captain, HP 90, MP 40',
    },
  ];

  for (const tc of compoundCases) {
    const ext = extractDynamicLorebooksFromPreChat(
      [{ role: 'system', content: tc.text }, u1],
      [tc.entry],
      { chatMessageIds: new Set(['u1']) }
    );
    assert.equal(ext.extractedEntries.length, 0, `Ambiguous inline compound line must NOT be extracted: ${tc.text}`);
    assert.equal(ext.strippedMessages[0].content, tc.text);
  }

  // P1-LB-R13: Legitimate abbreviated character names (`Dr. Elena Vance`, `Prof. J. K. Vance`) isolate & deactivate cleanly
  const drLore = leadEntry.content.replace('{{char}}', 'Dr. Elena Vance');
  for (const embedded of [false, true]) {
    const padDr = 'Static world rules.\n'.repeat(20);
    const sysBase = { role: 'system', content: padDr };
    const preOn = embedded
      ? [{ role: 'system', content: `${padDr}\n\n${drLore}` }]
      : [sysBase, { role: 'system', content: drLore }];
    const jevCallsDr = [];
    const rd0 = await processRequestTurn({
      scopeKey: `s22-dr-${embedded}`,
      currRawMessages: [...preOn, u1],
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      chatMeta: makeChatMeta([u1]),
      lorebookEntries: [leadEntry],
      lorebookCatalogLoaded: true,
      settings: makeSettings(),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(jevCallsDr),
      nowMs: 1000,
    });
    assert.ok(rd0.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME && m.content.includes(drLore)));
    assert.equal(rd0.nextScopeState.frozenSentPrefix.some((m) => String(m.content || '').includes(drLore)), false);
    const rd1 = await processRequestTurn({
      scopeKey: `s22-dr-${embedded}`,
      currRawMessages: [sysBase, u1, a1, u2],
      prevScopeState: rd0.nextScopeState,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      chatMeta: makeChatMeta([u1, a1, u2]),
      lorebookEntries: [leadEntry],
      lorebookCatalogLoaded: true,
      settings: makeSettings(),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(jevCallsDr),
      nowMs: 2000,
    });
    assert.equal(rd1.outcome, 'fast_path');
    assert.equal(jevCallsDr.length, 0);
    assert.equal(rd1.messages.some((m) => String(m.content || '').includes(drLore)), false);
  }

  // End-to-end: inline HP updates (pipe, bracketed, AND compact comma-separated `Captain, HP 90, MP 40`) flow to Jev!
  for (const fmt of [
    '| HP: $/100 | Location: West Pier',
    '[HP: $/100]',
    '[HP $/100]',
    '[체력: $/100]',
    ', HP $, MP 40',
  ]) {
    const jevCalls = [];
    const pad = 'Static background rules.\n'.repeat(25);
    const mkCompoundSys = (hp) => ({
      role: 'system',
      content: `${pad}\nThe harbor gate opens only for guild members of rank Captain${fmt.startsWith(',') ? '' : ' '}${fmt.replace('$', String(hp))}`,
    });
    const r0 = await processRequestTurn({
      scopeKey: `s22-${fmt}`,
      currRawMessages: [mkCompoundSys(100), u1],
      prevScopeState: null,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      chatMeta: makeChatMeta([u1]),
      lorebookEntries: [trailEntry],
      lorebookCatalogLoaded: true,
      settings: makeSettings(),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(jevCalls),
      nowMs: 1000,
    });
    const r1 = await processRequestTurn({
      scopeKey: `s22-${fmt}`,
      currRawMessages: [mkCompoundSys(90), u1, a1, u2],
      prevScopeState: r0.nextScopeState,
      chatMessageIds: new Set(['u1', 'a1', 'u2']),
      chatMeta: makeChatMeta([u1, a1, u2]),
      lorebookEntries: [trailEntry],
      lorebookCatalogLoaded: true,
      settings: makeSettings(),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(jevCalls),
      nowMs: 2000,
    });
    assert.equal(r1.outcome, 'relocated', `Format ${fmt} must route HP change to relocated delta`);
    assert.equal(jevCalls.length, 1, `HP mutation on ${fmt} must reach Jev`);
    assert.ok(r1.messages.some((m) => m.name === DELTA_MSG_NAME && m.content.includes('90')));
    assert.equal(r1.messages.some((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME), false);
  }
});

// ============================================================================
// T23 (P1-LB-R11): Sliding-Window & Cold Baseline Empty-Input Generate Ordering
// ============================================================================
test('T23 (P1-LB-R11): Sliding-window and cold baseline empty-input Generate place Tier 3 AFTER assistant reply & delta with empty deferred tail', async () => {
  const loreBody = 'The lighthouse at the Crimson Guild is guarded by three dragons after sunset.';
  const card = { id: 'red', comment: 'Crimson', content: loreBody, alwaysActive: false };
  const pad = 'Follow the harbor storyline. Always write in the third person.\n'.repeat(25);
  const mkSys = (hp) => ({ role: 'system', content: `${pad}<Status>\nHP: ${hp}/100\n</Status>` });
  const chat = [
    { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
    { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' },
    { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
    { role: 'assistant', memo: 'a3', removable: true, content: 'reply 3' },
  ];
  const allIds = new Set(chat.map((m) => m.memo));
  const settings = makeSettings({ insertPosition: 'before_last_user' });
  const evalJev = makeStatusJevMock();

  // 1. Cold baseline ending on assistant reply (`[u1, a1, u2, a2]`)
  const rCold = await processRequestTurn({
    scopeKey: 's23-cold',
    currRawMessages: [mkSys(100), { role: 'system', content: loreBody }, ...chat.slice(0, 4)],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(chat.slice(0, 4)),
    lorebookEntries: [card],
    lorebookCatalogLoaded: true,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 1000,
  });
  assert.equal(rCold.nextScopeState.lastDeferredTailMessages.length, 0, 'Cold assistant-ended baseline must not defer historical user');
  assert.equal(rCold.messages[rCold.messages.length - 1].name, ACTIVE_LOREBOOK_MSG_NAME);
  assert.equal(rCold.messages[rCold.messages.length - 2].memo, 'a2');

  // 2. Sliding-window empty-input Generate (evicts u1/a1, keeps [u2, a2, u3, a3], HP 100 -> 70)
  let state = null;
  for (const n of [1, 2, 3]) {
    const slice = chat.slice(0, n * 2 - 1);
    const res = await processRequestTurn({
      scopeKey: 's23-slide',
      currRawMessages: [mkSys(100), { role: 'system', content: loreBody }, ...slice],
      prevScopeState: state,
      chatMessageIds: allIds,
      chatMeta: makeChatMeta(slice),
      lorebookEntries: [card],
      lorebookCatalogLoaded: true,
      settings,
      apiKey: TEST_API_KEY,
      evaluateJevFn: evalJev,
      nowMs: n * 1000,
    });
    state = res.nextScopeState;
  }

  const rSlideGen = await processRequestTurn({
    scopeKey: 's23-slide',
    currRawMessages: [mkSys(70), { role: 'system', content: loreBody }, ...chat.slice(2, 6)],
    prevScopeState: state,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(chat.slice(0, 6)),
    lorebookEntries: [card],
    lorebookCatalogLoaded: true,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: evalJev,
    nowMs: 4000,
  });
  assert.equal(rSlideGen.outcome, 'relocated');
  assert.equal(rSlideGen.prefixPreserved, true);
  assert.equal(rSlideGen.nextScopeState.lastDeferredTailMessages.length, 0, 'Sliding assistant-ended Generate must have empty deferred tail');
  const u3Idx = rSlideGen.messages.findIndex((m) => m.memo === 'u3');
  const a3Idx = rSlideGen.messages.findIndex((m) => m.memo === 'a3');
  const deltaIdx = rSlideGen.messages.findIndex((m) => m.name === DELTA_MSG_NAME);
  const activeIdx = rSlideGen.messages.findIndex((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  assert.ok(
    u3Idx >= 0 && a3Idx === u3Idx + 1 && deltaIdx === a3Idx + 1 && activeIdx === deltaIdx + 1,
    `Expected ... -> U3 -> A3 -> Delta -> Tier 3, got ${JSON.stringify({ u3Idx, a3Idx, deltaIdx, activeIdx })}`
  );
});

test('v0.5.7: formatActiveLorebookMessage keeps 8 pooled refs compact (<180 tok) to stay safely under Gemini 4 tail deadzone', () => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    mode: 'pool_ref',
    contentLabel: `LP-${i + 1}`,
    name: `Hibiki Amane (히비키 아마네) / Celesphonia Character Profile Entry ${i + 1}`,
  }));
  const msg = formatActiveLorebookMessage(items);
  assert.ok(msg && msg.name === ACTIVE_LOREBOOK_MSG_NAME);
  for (let i = 1; i <= 8; i++) {
    assert.ok(msg.content.includes(`<active_lorebook_ref id="LP-${i}" />`));
  }
  assert.ok(msg.content.length < 500, `expected <500 chars for 8 refs, got ${msg.content.length}`);
  assert.ok(estimateTokens(msg.content) < 180, `expected <180 est tokens, got ${estimateTokens(msg.content)}`);
});

test('v0.5.8: routine rebase warm-promotes verified unchanged pooled lorebooks on Turn 0 so Turn 1 preserves prefix immediately while rejecting mutated/unseen/inactive entries', async () => {
  const loreA = makeLargeLoreText('WarmStaticA', 30);
  const loreB = makeLargeLoreText('WarmStaticB', 30);
  const loreInactive = makeLargeLoreText('WarmInactive', 30);
  const loreMutatedV1 = makeLargeLoreText('WarmMutate', 30);
  const loreMutatedV2 = `${loreMutatedV1}\nStatus changed right on rebase turn.`;
  const loreBrandNew = makeLargeLoreText('WarmBrandNew', 30);

  const catalogBase = [
    { id: 'warm-a', comment: 'WarmStaticA', content: loreA, alwaysActive: false },
    { id: 'warm-b', comment: 'WarmStaticB', content: loreB, alwaysActive: false },
    { id: 'warm-inactive', comment: 'WarmInactive', content: loreInactive, alwaysActive: false },
    { id: 'warm-mut', comment: 'WarmMutate', content: loreMutatedV1, alwaysActive: false },
    { id: 'warm-new', comment: 'WarmBrandNew', content: loreBrandNew, alwaysActive: false },
  ];
  const catalogRebase = catalogBase.map((e) =>
    e.id === 'warm-mut' ? { ...e, content: loreMutatedV2 } : e
  );

  const sysMsg = (hp) => ({
    role: 'system',
    content: `${'Static world rules and narrator baseline paragraph. '.repeat(25)}\nStatus HP=${hp}/100.`,
  });
  const turns = [{ role: 'user', memo: 'u1', removable: true, content: 'turn 1' }];
  for (let n = 2; n <= 6; n++) {
    turns.push(
      { role: 'assistant', memo: `a${n - 1}`, removable: true, content: `reply ${n - 1}` },
      { role: 'user', memo: `u${n}`, removable: true, content: `turn ${n}` }
    );
  }
  const allIds = new Set(turns.map((t) => t.memo));
  const slice = (u) => turns.slice(0, 1 + (u - 1) * 2);
  const settings = makeSettings({
    lorebookPoolMinTokens: 200,
    maxLorebookPoolTokens: 20000,
    maxLorebookPoolEntries: 12,
    implicitTtlSeconds: 60,
  });

  // Turn 0 (baseline): 1st observation of A, B, Inactive, MutV1
  const r0 = await processRequestTurn({
    scopeKey: 's_v058_warm_pool',
    currRawMessages: [
      sysMsg(100),
      { role: 'system', content: loreA },
      { role: 'system', content: loreB },
      { role: 'system', content: loreInactive },
      { role: 'system', content: loreMutatedV1 },
      ...slice(1),
    ],
    prevScopeState: null,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(slice(1)),
    lorebookEntries: catalogBase,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 1000,
  });
  assert.equal(r0.diag.lorebookPoolPromoted, 0);

  // Turn 1: 2nd unchanged observation + small status delta -> promotes all 4 into prev epoch pool
  const r1 = await processRequestTurn({
    scopeKey: 's_v058_warm_pool',
    currRawMessages: [
      sysMsg(90),
      { role: 'system', content: loreA },
      { role: 'system', content: loreB },
      { role: 'system', content: loreInactive },
      { role: 'system', content: loreMutatedV1 },
      ...slice(2),
    ],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(slice(2)),
    lorebookEntries: catalogBase,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 2000,
  });
  assert.equal(r1.diag.lorebookPoolPromoted, 4);
  assert.equal(r1.nextScopeState.lorebookPool.totalPoolEntries, 4);

  // Turn 2 (TTL routine rebase): A & B unchanged (warm-promoted immediately!), Inactive absent (reclaimed!),
  // MutatedV2 hash changed (NOT warm-promoted!), BrandNew unseen (NOT warm-promoted!).
  const rRebase = await processRequestTurn({
    scopeKey: 's_v058_warm_pool',
    currRawMessages: [
      sysMsg(90),
      { role: 'system', content: loreA },
      { role: 'system', content: loreB },
      { role: 'system', content: loreMutatedV2 },
      { role: 'system', content: loreBrandNew },
      ...slice(3),
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(slice(3)),
    lorebookEntries: catalogRebase,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 200_000,
  });
  assert.equal(rRebase.outcome, 'auto_rebase');
  assert.equal(rRebase.reason, 'implicit_ttl_expired');
  assert.equal(rRebase.diag.lorebookPoolPromoted, 2, 'only unchanged verified A & B warm-promote on rebase turn');
  assert.equal(rRebase.diag.lorebookPoolRefs, 2);
  assert.equal(rRebase.nextScopeState.lorebookPool.totalPoolEntries, 2);

  const rebasePoolMsg = rRebase.messages.find((m) => m.name === LOREBOOK_POOL_MSG_NAME);
  assert.ok(rebasePoolMsg && rebasePoolMsg.content.includes(loreA) && rebasePoolMsg.content.includes(loreB));
  assert.equal(rebasePoolMsg.content.includes(loreInactive), false, 'inactive entry must not carry over');
  assert.equal(rebasePoolMsg.content.includes(loreMutatedV2), false, 'mutated entry must not warm-promote');
  assert.equal(rebasePoolMsg.content.includes(loreBrandNew), false, 'unseen entry must not warm-promote');

  const rebaseActiveMsg = rRebase.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME);
  assert.ok(rebaseActiveMsg.content.includes('<active_lorebook_ref id="LP-1" />'));
  assert.ok(rebaseActiveMsg.content.includes('<active_lorebook_ref id="LP-2" />'));
  assert.ok(rebaseActiveMsg.content.includes(loreMutatedV2), 'mutated entry stays verbatim in Tier 3');
  assert.ok(rebaseActiveMsg.content.includes(loreBrandNew), 'unseen entry stays verbatim in Tier 3');

  // Turn 3 (immediately after rebase): A & B stay in frozenSentPrefix byte-identically with 0 extra promotion turn!
  const rAfter = await processRequestTurn({
    scopeKey: 's_v058_warm_pool',
    currRawMessages: [
      sysMsg(90),
      { role: 'system', content: loreA },
      { role: 'system', content: loreB },
      ...slice(4),
    ],
    prevScopeState: rRebase.nextScopeState,
    chatMessageIds: allIds,
    chatMeta: makeChatMeta(slice(4)),
    lorebookEntries: catalogRebase,
    settings,
    apiKey: TEST_API_KEY,
    evaluateJevFn: makeStatusJevMock(),
    nowMs: 205_000,
  });
  assert.equal(rAfter.outcome, 'fast_path');
  assert.equal(rAfter.prefixPreserved, true);
  assert.equal(rAfter.diag.lorebookPoolPromoted, 0);
  assert.equal(rAfter.diag.lorebookPoolRefs, 2);
  const rAfterPrefix = rRebase.nextScopeState.frozenSentPrefix;
  for (let i = 0; i < rAfterPrefix.length; i++) {
    assert.deepEqual(rAfter.messages[i], rAfterPrefix[i], `prefix message #${i} must stay byte-identical right after rebase`);
  }

  // Shifted-post + warm TTL rebase + baseline_turn_rerolled + next normal turn MUST NOT duplicate suffix cards!
  const spLore = makeLargeLoreText('ShiftedCrystal', 30);
  const spCatalog = [{ id: 'sp-lb', comment: 'ShiftedCrystal', content: spLore, alwaysActive: false }];
  const spNewChat = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };
  const spDepth = { role: 'user', content: '[Depth-1 Note] Maintain vivid pacing.' };
  const spPost1 = { role: 'user', content: '[Rule Card] Never break character perspective.' };
  const spPost2 = { role: 'user', content: '[Style Card] Keep dialogue crisp and grounded.' };
  const spPost3 = { role: 'user', content: '[End] Write the next scene.' };
  const spTurns = [
    { role: 'user', content: 'Enter cave.' },
    { role: 'assistant', content: 'Torch flickers.' },
    { role: 'user', content: 'Cast light.' },
    { role: 'assistant', content: 'Crystals glow.' },
    { role: 'user', content: 'Step forward.' },
    { role: 'assistant', content: 'Sunlight ahead.' },
    { role: 'user', content: 'Walk home.' },
    { role: 'assistant', content: 'Safe arrival.' },
    { role: 'user', content: 'Sleep.' },
  ];
  let spPrev = null;
  let spLast = null;
  for (const [n, time, hp] of [
    [2, 1000, 100],
    [4, 2000, 80],
    [6, 200_000, 80], // TTL warm rebase (detectedPostCount=5 preserved, warm-promotes LP-1)
    [6, 201_000, 60], // baseline_turn_rerolled (must NOT warm-promote & break suffix trim)
    [8, 202_000, 60], // subsequent normal turn -> suffix must appear exactly ONCE
  ]) {
    spLast = await processRequestTurn({
      scopeKey: 's_v058_shifted_reroll',
      currRawMessages: [
        { role: 'system', content: `${'Rules and prompts. '.repeat(100)}\nHP=${hp}` },
        { role: 'system', content: spLore },
        spNewChat,
        ...spTurns.slice(0, n),
        spDepth,
        spTurns[n],
        spPost1,
        spPost2,
        spPost3,
      ],
      prevScopeState: spPrev,
      chatMessageIds: new Set(),
      lorebookEntries: spCatalog,
      settings: makeSettings({ implicitTtlSeconds: 60 }),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
      nowMs: time,
    });
    spPrev = spLast.nextScopeState;
  }
  assert.equal(spLast.messages.filter((m) => m.content === spDepth.content).length, 1, 'depth card must appear once');
  assert.equal(spLast.messages.filter((m) => m.content === 'Walk home.').length, 1, 'prior user turn must appear once');
  assert.equal(spLast.messages.filter((m) => m.content === spPost1.content).length, 1, 'post1 must appear once');
  assert.equal(spLast.messages.filter((m) => m.content === spPost2.content).length, 1, 'post2 must appear once');
  assert.equal(spLast.messages.filter((m) => m.content === spPost3.content).length, 1, 'post3 must appear once');
});

test('v0.6.4-A2: 5→6 window expansion warms verified active lore unless the shifted post is lost', async () => {
  const turns = Array.from({ length: 7 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 'm' + i,
    removable: true,
    content: 'Message ' + i,
  }));
  const [a, inactive, b, old] = ['North', 'South', 'East', 'West'].map((id) => ({
    id, comment: id, content: makeLargeLoreText(id, 15), alwaysActive: false,
  }));
  const edited = { ...old, content: old.content.replace('ancient guild', 'new guild') };
  const meta = makeChatMeta(turns);
  const sys = (content) => ({ role: 'system', content });

  for (const losePost of [false, true]) {
    const run = (prevScopeState, start, end, nowMs, expand = false) => {
      const chatMeta = end === turns.length ? meta : makeChatMeta(turns.slice(0, end));
      const entries = [a, inactive, b, expand ? edited : old];
      // Learn a shifted suffix, retain it after the host strips the marker, then drop it.
      const post = losePost && !expand
        ? [
            sys('Maintain continuity.'),
            { role: 'user', content: 'Follow the rules.', removable: start === 0 },
          ]
        : [];
      return processRequestTurn({
        scopeKey: 'v064-warm-' + losePost,
        currRawMessages: [
          sys('World rules.'),
          ...entries.filter((e) => !expand || e !== inactive).map((e) => sys(e.content)),
          ...turns.slice(start, end),
          ...post,
        ],
        prevScopeState,
        chatMessageIds: chatMeta.allChatIds,
        liveChatMessageIds: chatMeta.allChatIds,
        chatMeta,
        lorebookEntries: entries,
        settings: makeSettings(),
        apiKey: TEST_API_KEY,
        evaluateJevFn: makeStatusJevMock(),
        nowMs,
      });
    };
    const first = await run(null, 0, 3, 1000);
    const pooled = await run(first.nextScopeState, 0, 5, 2000);
    assert.equal(pooled.diag.lorebookPoolPromoted, 4);
    const slide = await run(pooled.nextScopeState, 2, 7, 3000);
    assert.equal(slide.reason, 'sliding_window_prechat_match');
    assert.equal(slide.diag.frontTrimmed, 2);
    assert.equal(slide.diag.lorebookPoolRefs, 4);
    const prev = slide.nextScopeState;
    assert.equal(prev.detectedPostCount, losePost ? 2 : 0);

    const r = await run(prev, 1, 7, 4000, true);
    const state = r.nextScopeState;
    assert.equal(r.outcome, 'auto_rebase');
    assert.equal(r.reason, 'context_window_shifted');
    assert.deepEqual([r.diag.prevChatCount, r.diag.currChatCount], [5, 6]);
    assert.deepEqual([r.diag.frontTrimmed, r.diag.midDeleted], [0, 0]);
    assert.equal(state.lastStoreMessageCount, prev.lastStoreMessageCount);
    assert.equal(state.detectedPostCount, 0);
    assert.notEqual(state.epochId, prev.epochId);
    assert.equal(state.lorebookPool.epochId, state.epochId);
    assert.equal(state.turnHistory.length, 1);
    const expected = losePost ? 0 : 2;
    assert.equal(r.diag.lorebookPoolPromoted, expected);
    assert.equal(r.diag.lorebookPoolRefs, expected);
    assert.equal(state.lorebookPool.totalPoolEntries, expected);
    const pools = r.messages.filter((m) => m.name === LOREBOOK_POOL_MSG_NAME);
    const active = r.messages.find((m) => m.name === ACTIVE_LOREBOOK_MSG_NAME).content;
    assert.equal(pools.length, losePost ? 0 : 1);
    assert.ok(active.includes(edited.content));
    for (const entry of [inactive, old]) {
      assert.equal(r.messages.some((m) => m.content.includes(entry.content)), false);
    }
    if (losePost) {
      assert.ok(active.includes(a.content) && active.includes(b.content));
      assert.doesNotMatch(active, /<active_lorebook_ref /);
    } else {
      assert.ok(pools[0].content.includes(a.content) && pools[0].content.includes(b.content));
      assert.equal(pools[0].content.includes(edited.content), false);
      assert.ok(active.includes('<active_lorebook_ref id="LP-1" />'));
      assert.ok(active.includes('<active_lorebook_ref id="LP-2" />'));
      assert.equal(active.includes(a.content) || active.includes(b.content), false);
    }
  }
});

test('v0.6.12: migrate only legacy pool defaults and 300K presets', () => {
  for (const [version, min, tokens, entries, expected] of [
    [2, 400, 12000, 24, [100, 50000, 200]],
    [2, '400', '24000', '36', [100, 64000, 256]],
    [2, 400, 12000, 36, [400, 12000, 36]],
    [2, 200, 24000, 36, [200, 24000, 36]],
    [3, 400, 12000, 24, [400, 12000, 24]],
  ]) {
    const cfg = normalizeSettings({
      settingsVersion: version,
      lorebookPoolEnabled: false,
      implicitTtlSeconds: 600,
      lorebookPoolMinTokens: min,
      maxLorebookPoolTokens: tokens,
      maxLorebookPoolEntries: entries,
    });
    assert.equal(cfg.settingsVersion, 4);
    assert.equal(cfg.lorebookPoolEnabled, false);
    assert.equal(cfg.implicitTtlSeconds, 600);
    assert.deepEqual(
      [cfg.lorebookPoolMinTokens, cfg.maxLorebookPoolTokens, cfg.maxLorebookPoolEntries],
      expected
    );
    assert.deepEqual(normalizeSettings(cfg), cfg);
  }
});

test('v0.6.12: 55 small Pattern B entries promote on their second observation', () => {
  const catalog = Array.from({ length: 55 }, (_, i) => ({
    id: 'port-' + i,
    content: makeLargeLoreText('Port' + i, 5),
  }));
  const messages = catalog.map(({ content }) => ({ role: 'system', content: 'Rules\n\n' + content }));
  const { extractedEntries, patternBCount } = extractDynamicLorebooksFromPreChat(messages, catalog);
  assert.equal(patternBCount, 55);
  assert.ok(extractedEntries.every((e) => e.tokens >= 200 && e.tokens < 250));
  const first = evaluateLorebookPoolTransition(null, extractedEntries, DEFAULT_SETTINGS);
  assert.equal(first.promotedCount, 0);
  const second = evaluateLorebookPoolTransition(first.nextPool, extractedEntries, DEFAULT_SETTINGS);
  assert.equal(second.promotedCount, 55);
  assert.equal(second.pooledRefCount, 55);
});

const gateLore = {
  id: 'gate',
  content: makeLargeLoreText('Harbor', 5) + '\nGate: {{getvar::gate}}. Guards patrol at dawn.',
};
const gateMessage = (value) => ({
  role: 'system',
  content: gateLore.content.replace('{{getvar::gate}}', value),
});

test('v0.6.12: stable CBS promotes, mutations invalidate through reversion, ambiguous CBS stays full', () => {
  const run = (prev, value, catalog = [gateLore]) => {
    const { extractedEntries } = extractDynamicLorebooksFromPreChat([gateMessage(value)], catalog);
    assert.equal(extractedEntries[0].hasDynamicCbs, true);
    return evaluateLorebookPoolTransition(prev?.nextPool, extractedEntries, DEFAULT_SETTINGS);
  };
  const first = run(null, 'open');
  assert.equal(first.activeRenderItems[0].mode, 'full');
  const pooled = run(first, 'open');
  assert.equal(pooled.promotedCount, 1);
  assert.equal(pooled.activeRenderItems[0].mode, 'pool_ref');
  let prev = pooled;
  for (const value of ['closed', 'open']) {
    prev = run(prev, value);
    const [item] = prev.activeRenderItems;
    assert.equal(item.mode, 'update');
    assert.equal(item.supersedes, 'LP-1');
    assert.equal(item.renderedText, gateMessage(value).content);
    assert.equal(collectVerifiedPoolHashes(prev.nextPool).size, 0);
  }
  prev = first;
  for (const value of ['closed', 'locked', 'open']) {
    prev = run(prev, value);
    assert.equal(prev.nextPool.totalPoolEntries, 0);
  }
  const ambiguous = [gateLore, { ...gateLore, content: makeLargeLoreText('Castle', 5) }];
  const repeated = run(run(null, 'open', ambiguous), 'open', ambiguous);
  assert.equal(repeated.activeRenderItems[0].mode, 'full');
  assert.equal(repeated.promotedCount, 0);
});

test('v0.6.12: TTL rebase warms only matching CBS hashes and preserves classification', async () => {
  const turns = Array.from({ length: 5 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 'm' + i,
    content: 'Turn ' + i,
    removable: true,
  }));
  const run = (prevScopeState, n, nowMs, value) => {
    const chat = turns.slice(0, n);
    const chatMeta = makeChatMeta(chat);
    // TTL expiry requires an accumulated delta.
    const rules = 'World rules. '.repeat(80) + '\nHP=' + (n === 1 ? 100 : 90);
    return processRequestTurn({
      scopeKey: 'cbs-ttl',
      prevScopeState,
      nowMs,
      chatMeta,
      chatMessageIds: chatMeta.allChatIds,
      currRawMessages: [{ role: 'system', content: rules }, gateMessage(value), ...chat],
      lorebookEntries: [gateLore],
      settings: makeSettings({ implicitTtlSeconds: 60, lorebookPoolMinTokens: 100 }),
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
    });
  };
  const first = await run(null, 1, 1000, 'open');
  const pooled = await run(first.nextScopeState, 3, 2000, 'open');
  assert.equal(pooled.diag.lorebookPoolPromoted, 1);
  for (const value of ['open', 'closed']) {
    const r = await run(pooled.nextScopeState, 5, 200000, value);
    assert.equal(r.reason, 'implicit_ttl_expired');
    const expected = value === 'open' ? 1 : 0;
    assert.equal(r.diag.lorebookPoolPromoted, expected);
    assert.equal(r.diag.lorebookPoolRefs, expected);
    assert.equal(Object.values(r.nextScopeState.lorebookPool.seenByKey)[0].hasDynamicCbs, true);
  }
});

test('v0.6.14: pool rejection counts are per key and leave promotion unchanged', () => {
  const settings = makeSettings({ lorebookPoolMinTokens: 150, maxLorebookPoolEntries: 1 });
  const item = (key, tokens = 200) => ({
    logicalKey: key, renderedText: key, renderedHash: key, tokens,
  });
  const seed = [item('a'), item('b'), item('c')];
  const prev = evaluateLorebookPoolTransition(null, seed, settings).nextPool;
  const entries = [seed[0], seed[1], { ...seed[2], renderedHash: 'changed' },
    item('d'), item('d'), item('small', 120), { ...item('unstable'), poolEligible: false }];
  const diag = {};
  const result = evaluateLorebookPoolTransition(prev, entries, settings, { diag });
  assert.deepEqual(result, evaluateLorebookPoolTransition(prev, entries, settings));
  assert.deepEqual(diag, {
    enabled: true, minTok: 150, belowMin: 1, unstableId: 1, firstSeen: 1, mutated: 1, poolLimit: 1,
  });
});

test('v0.6.14: emit effective pool settings only in debug logs', async () => {
  const user = { role: 'user', memo: 'u', content: 'Go', removable: true };
  const chatMeta = makeChatMeta([user]);
  for (const debugLogging of [true, false]) {
    const { diag } = await processRequestTurn({
      scopeKey: 'pool', currRawMessages: [gateMessage('open'), user], lorebookEntries: [gateLore],
      chatMeta, chatMessageIds: chatMeta.allChatIds, apiKey: TEST_API_KEY,
      settings: makeSettings({ debugLogging, lorebookPoolEnabled: false }),
    });
    assert.equal(Object.hasOwn(diag, 'lbPool'), debugLogging);
    if (debugLogging) assert.deepEqual(diag.lbPool, {
      enabled: false, minTok: 400, belowMin: 0, unstableId: 0, firstSeen: 0, mutated: 0, poolLimit: 0,
    });
  }
});

test('v0.6.12: pack largest first, fill gaps, preserve order and rebase only for reclaimable space', () => {
  const items = [400, 300, 700, 300, 200].map((tokens, i) => ({
    logicalKey: 'k' + i,
    name: 'n' + i,
    renderedHash: 'h' + i,
    renderedText: 'text' + i,
    tokens,
  }));
  const cfg = makeSettings({ lorebookPoolMinTokens: 100, maxLorebookPoolTokens: 1000 });
  const first = evaluateLorebookPoolTransition(null, items, cfg);
  const cold = evaluateLorebookPoolTransition(first.nextPool, items, cfg);
  const all = evaluateLorebookPoolTransition(first.nextPool, items, DEFAULT_SETTINGS);
  const warm = evaluateLorebookPoolTransition(null, items, cfg, {
    warmPoolHashes: collectVerifiedPoolHashes(all.nextPool),
  });
  for (const r of [cold, warm]) {
    assert.equal(r.poolLimitExceeded, false);
    assert.equal(r.nextPool.totalPoolTokens, 1000);
    assert.deepEqual(
      r.newlyPooledItems.map((e) => e.logicalKey),
      ['k1', 'k2']
    );
    assert.deepEqual(
      r.activeRenderItems.map((e) => e.logicalKey),
      items.map((e) => e.logicalKey)
    );
    assert.deepEqual(
      r.activeRenderItems.map((e) => e.mode),
      ['full', 'pool_ref', 'pool_ref', 'full', 'full']
    );
    assert.deepEqual(
      r.newlyPooledItems.map((e) => e.contentLabel),
      ['LP-1', 'LP-2']
    );
  }
  assert.equal(evaluateLorebookPoolTransition(cold.nextPool, items, cfg).poolLimitExceeded, false);
  const overflow = evaluateLorebookPoolTransition(cold.nextPool, items.slice(2), cfg);
  assert.equal(overflow.poolLimitExceeded, true);
  assert.equal(overflow.nextPool, cold.nextPool);
});

test('v0.6.14: scope merges source copies and preserves activation variants', async () => {
  const a = { key: 'gate', content: gateLore.content };
  const copy = { ...a, id: '', content: a.content.replace(/\n/g, '\r\n') + ' ' };
  const variants = [
    { secondkey: 'k' },
    { folder: 'f' },
    { alwaysActive: true },
    { mode: 'constant' },
    { selective: true },
    { activationPercent: 40 },
  ];
  const rows = [a, ...variants.map((v) => ({ ...a, ...v }))];
  const { lorebookEntries } = await resolveChatScope(
    {
      getCurrentLorebookEntries: async () => rows,
      getCharacter: async () => ({ globalLore: [copy] }),
    },
    [],
    DEFAULT_SETTINGS
  );
  assert.deepEqual(lorebookEntries, rows);
});

test('v0.6.14: duplicate templates promote on turn two, collisions stay excluded', () => {
  const a = gateLore;
  const copy = { ...a, selective: true };
  const diag = {};
  const rows = [{ ...a, alwaysActive: true }, { ...a, content: '{{getvar::gate}}' }, a, copy];
  const cat = collectDynamicLorebookCatalog(rows, diag);
  assert.deepEqual(diag, { lbAlwaysActive: 1, lbCbsUnsafe: 1 });
  assert.deepEqual(
    cat.map((e) => e.poolEligible),
    [true]
  );
  const content = '{{ char }}{{ user }}{{ br }}{{ newline }}{{ space }}{{ trim }}';
  assert.equal(normalizeLorebookEntry({ content }).hasDynamicCbs, false);
  assert.equal(cat[0].hasDynamicCbs, true);
  const clash = collectDynamicLorebookCatalog([...rows, { ...a, content: 'A different template.' }]);
  assert.deepEqual(
    clash.map((e) => e.poolEligible),
    [false, false]
  );
  const { extractedEntries } = extractDynamicLorebooksFromPreChat([gateMessage('open')], rows);
  const turn = (prev) => evaluateLorebookPoolTransition(prev, extractedEntries, DEFAULT_SETTINGS);
  const first = turn(null);
  assert.equal(first.promotedCount, 0);
  assert.equal(turn(first.nextPool).promotedCount, 1);
});

test('v0.7.13-P2-3: jev_rebase_reset warm-carries verified unchanged lorebook pool hashes and skips mutated entries', async () => {
  const turns = Array.from({ length: 5 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 'jr' + i,
    content: 'Turn ' + i,
    removable: true,
  }));
  const run = (prevScopeState, n, nowMs, value, rebaseReset = false) => {
    const chat = turns.slice(0, n);
    const chatMeta = makeChatMeta(chat);
    const rules = 'World rules. '.repeat(80) + '\nHP=' + (n === 1 ? 100 : n === 3 ? 90 : 80);
    const evalJev = rebaseReset
      ? async ({ hunks }) => ({
          ok: true,
          decisions: hunks.map((h) => ({
            hunkId: h.id,
            action: 'rebase_reset',
            actionConfidence: 0.95,
            boundaryLevel: 'L0_line',
            boundaryConfidence: 0.9,
            sourceCategory: 'system_directive',
            sourceConfidence: 0.9,
            contradictionProb: 0.9,
            strongOverrideWarning: true,
            severeContradiction: true,
            priorityScore: 2,
          })),
          raw: {},
          model: 'mock-jev',
          provider: 'openrouter',
          latencyMs: 5,
          inputTokens: 100,
          costUsd: 0,
        })
      : makeStatusJevMock();
    return processRequestTurn({
      scopeKey: 'jev-reset-warm',
      prevScopeState,
      nowMs,
      chatMeta,
      chatMessageIds: chatMeta.allChatIds,
      currRawMessages: [{ role: 'system', content: rules }, gateMessage(value), ...chat],
      lorebookEntries: [gateLore],
      settings: makeSettings({ lorebookPoolMinTokens: 100 }),
      apiKey: TEST_API_KEY,
      evaluateJevFn: evalJev,
    });
  };
  const first = await run(null, 1, 1000, 'open');
  const pooled = await run(first.nextScopeState, 3, 2000, 'open');
  assert.equal(pooled.diag.lorebookPoolPromoted, 1);
  assert.equal(pooled.diag.lorebookPoolRefs, 1);

  for (const value of ['open', 'closed']) {
    const r = await run(pooled.nextScopeState, 5, 3000, value, true);
    assert.equal(r.outcome, 'auto_rebase');
    assert.equal(r.reason, 'jev_rebase_reset');
    const expected = value === 'open' ? 1 : 0;
    assert.equal(r.diag.lorebookPoolPromoted, expected);
    assert.equal(r.diag.lorebookPoolRefs, expected);
  }
});

test('P3: baseline_turn_rerolled preserves verified unchanged lorebook pool entries and skips mutated ones', async () => {
  const alphaText = makeLargeLoreText('AlphaVault', 20);
  const betaText = makeLargeLoreText('BetaArchive', 20);
  const gammaText = makeLargeLoreText('GammaLedger', 20);
  const gammaMutated = gammaText.replace('ancient guild', 'shattered order');
  const catalog = [
    { id: 'lb-alpha', comment: 'AlphaVault', content: alphaText, alwaysActive: false },
    { id: 'lb-beta', comment: 'BetaArchive', content: betaText, alwaysActive: false },
    { id: 'lb-gamma', comment: 'GammaLedger', content: gammaText, alwaysActive: false },
  ];
  const mutatedCatalog = [
    catalog[0],
    catalog[1],
    { ...catalog[2], content: gammaMutated },
  ];
  const heavyPost = {
    role: 'system',
    content: 'Long post-history rule note. '.repeat(260),
  };
  const turns = Array.from({ length: 7 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: 'br' + i,
    content: 'Turn ' + i,
    removable: true,
  }));
  const settings = makeSettings({
    tailOptimizationEnabled: true,
    lorebookPoolMinTokens: 100,
    implicitTtlSeconds: 60,
    debugLogging: true,
  });
  let capturedPostBudget = null;
  const mockTailLayout = async ({ candidateSlots, contextInfo }) => {
    capturedPostBudget = contextInfo?.postBudgetTokens ?? null;
    return {
      ok: true,
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        slotIdx: slot.slotIdx,
        role: slot.role,
        isStatic: Boolean(slot.isStatic),
        action: 'keep_at_tail',
        hoistRole: 'keep_role',
        updateMode: null,
        actionConfidence: 0.95,
        recencyProb: 0.9,
        locked: false,
        fallbackReason: null,
      })),
      resolvedModel: 'mock-jev',
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0 },
      latencyMs: 5,
      callCount: 1,
    };
  };

  const run = (prevScopeState, n, nowMs, { hp = 100, loreMsgs = [alphaText, betaText, gammaText], entries = catalog } = {}) => {
    const chat = turns.slice(0, n);
    const chatMeta = makeChatMeta(chat);
    const rules = 'World rules. '.repeat(80) + '\nHP=' + hp;
    return processRequestTurn({
      scopeKey: 'baseline-reroll-warm-pool',
      prevScopeState,
      nowMs,
      chatMeta,
      chatMessageIds: chatMeta.allChatIds,
      currRawMessages: [
        { role: 'system', content: rules },
        ...loreMsgs.map((content) => ({ role: 'system', content })),
        ...chat,
        heavyPost,
      ],
      lorebookEntries: entries,
      settings,
      apiKey: TEST_API_KEY,
      evaluateJevFn: makeStatusJevMock(),
      evaluateTailLayoutFn: mockTailLayout,
    });
  };

  const t0 = await run(null, 1, 1000);
  const t1 = await run(t0.nextScopeState, 3, 2000, { hp: 95 });
  assert.equal(t1.diag.lorebookPoolPromoted, 3);
  assert.equal(t1.diag.lorebookPoolRefs, 3);

  // Trigger routine TTL warm rebase -> baseline state with beforeLastTurn === null & detectedPostCount === 0
  const rebased = await run(t1.nextScopeState, 5, 200_000, { hp: 90 });
  assert.equal(rebased.outcome, 'auto_rebase');
  assert.equal(rebased.reason, 'implicit_ttl_expired');
  assert.equal(rebased.nextScopeState.beforeLastTurn, null);
  assert.equal(rebased.nextScopeState.detectedPostCount, 0);
  assert.equal(rebased.diag.lorebookPoolRefs, 3);

  // Immediate same-turn reroll: Alpha & Beta unchanged, Gamma mutated
  capturedPostBudget = null;
  const rerolled = await run(rebased.nextScopeState, 5, 201_000, {
    hp: 75,
    loreMsgs: [alphaText, betaText, gammaMutated],
    entries: mutatedCatalog,
  });
  assert.equal(rerolled.outcome, 'baseline_created');
  assert.equal(rerolled.reason, 'baseline_turn_rerolled');
  assert.equal(rerolled.diag.lorebookPoolRefs, 2, 'unchanged verified entries stay warm-promoted on baseline reroll');
  assert.equal(rerolled.diag.lorebookPoolPromoted, 2);
  assert.equal(rerolled.diag.lbPool.firstSeen, 1, 'only mutated Gamma is treated as first-seen');
  const rerollActive = rerolled.nextScopeState.lastActiveLorebookMsg;
  assert.ok(rerollActive && typeof rerollActive.content === 'string');
  assert.ok(!rerollActive.content.includes(alphaText), 'Alpha must stay pooled, not dumped verbatim');
  assert.ok(!rerollActive.content.includes(betaText), 'Beta must stay pooled, not dumped verbatim');
  assert.ok(rerollActive.content.includes(gammaMutated), 'mutated Gamma must render verbatim, not stale ref');
  assert.ok(
    typeof capturedPostBudget === 'number' && capturedPostBudget > 0 && capturedPostBudget < 1500,
    `postBudgetFor must account for mutated active lorebook msg (got ${capturedPostBudget})`
  );

  // Advancing one normal turn preserves prefix without re-promoting Alpha/Beta from scratch
  const next = await run(rerolled.nextScopeState, 7, 202_000, {
    hp: 75,
    loreMsgs: [alphaText, betaText, gammaMutated],
    entries: mutatedCatalog,
  });
  assert.equal(next.prefixPreserved, true);
  assert.equal(next.diag.lorebookPoolRefs, 3);
  assert.equal(next.diag.lorebookPoolPromoted, 1, 'only newly stabilized mutated Gamma promotes on the next turn');
});

test('Stage 1-B: debugLogging emits poolRestoredCount and poolRestoredTok when pinned pool splices back in sliding window', async () => {
  const bigLore = makeLargeLoreText('SilverOrderDiag', 40);
  const lorebookEntries = [
    { id: 'lb-silver-diag', comment: 'Silver Order Diag', key: 'silver', content: bigLore, alwaysActive: false },
  ];
  const settings = makeSettings({ lorebookPoolMinTokens: 200, debugLogging: true });
  const sysMsg = { role: 'system', content: 'Campaign core instructions.' };
  const turns = [
    { role: 'user', memo: 'u1', removable: true, content: 'turn 1' },
    { role: 'assistant', memo: 'a1', removable: true, content: 'reply 1' },
    { role: 'user', memo: 'u2', removable: true, content: 'turn 2' },
    { role: 'assistant', memo: 'a2', removable: true, content: 'reply 2' },
    { role: 'user', memo: 'u3', removable: true, content: 'turn 3' },
    { role: 'assistant', memo: 'a3', removable: true, content: 'reply 3' },
    { role: 'user', memo: 'u4', removable: true, content: 'turn 4' },
  ];
  const allIds = new Set(turns.map((t) => t.memo));
  const evalJev = makeStatusJevMock();
  const base = { scopeKey: 's7-diag', chatMessageIds: allIds, lorebookEntries, settings, apiKey: TEST_API_KEY, evaluateJevFn: evalJev };

  const r0 = await processRequestTurn({ ...base, currRawMessages: [sysMsg, turns[0]], prevScopeState: null, chatMeta: makeChatMeta(turns.slice(0, 1)), nowMs: 1000 });
  const r1 = await processRequestTurn({ ...base, currRawMessages: [sysMsg, { role: 'system', content: bigLore }, ...turns.slice(0, 3)], prevScopeState: r0.nextScopeState, chatMeta: makeChatMeta(turns.slice(0, 3)), nowMs: 2000 });
  const r2 = await processRequestTurn({ ...base, currRawMessages: [sysMsg, { role: 'system', content: bigLore }, ...turns.slice(0, 5)], prevScopeState: r1.nextScopeState, chatMeta: makeChatMeta(turns.slice(0, 5)), nowMs: 3000 });
  const r3 = await processRequestTurn({ ...base, currRawMessages: [sysMsg, { role: 'system', content: bigLore }, ...turns.slice(2, 7)], prevScopeState: r2.nextScopeState, chatMeta: makeChatMeta(turns.slice(0, 7)), nowMs: 4000 });

  assert.equal(r3.outcome, 'fast_path');
  assert.equal(r3.diag.poolRestoredCount, 1);
  assert.ok(r3.diag.poolRestoredTok > 0);
});

test('v0.7.25-B2: settingsVersion 4 migrates legacy default 4000ms timeout to 10000ms while preserving custom and v4 values', async () => {
  assert.equal(DEFAULT_SETTINGS.settingsVersion, 4);
  assert.equal(DEFAULT_SETTINGS.timeoutMs, 10000);
  assert.equal(RECOMMENDED_300K_SETTINGS.timeoutMs, 10000);

  const cases = [
    // [version, inputTimeoutMs, expectedTimeoutMs]
    [undefined, undefined, 10000],
    [undefined, 4000, 10000],
    [undefined, '4000', 10000],
    [undefined, 6500, 6500],
    [undefined, null, 10000],
    [undefined, '', 10000],
    [undefined, 0, 1000],
    [undefined, 31000, 30000],
    [3, undefined, 10000],
    [3, 4000, 10000],
    [3, '4000', 10000],
    [3, 6500, 6500],
    [3, null, 10000],
    [3, '', 10000],
    [3, 0, 1000],
    [3, 31000, 30000],
    [4, undefined, 10000],
    [4, 4000, 4000],
    [4, '4000', 4000],
    [4, null, 10000],
    [4, '', 10000],
    [4, 0, 1000],
    [4, 31000, 30000],
    [5, 4000, 4000],
  ];
  for (const [version, timeoutMs, expected] of cases) {
    const raw = {
      ...(version !== undefined ? { settingsVersion: version } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    const cfg = normalizeSettings(raw);
    assert.equal(cfg.settingsVersion, 4);
    assert.equal(cfg.timeoutMs, expected, `version=${version} timeoutMs=${String(timeoutMs)}`);
    assert.deepEqual(normalizeSettings(cfg), cfg, 'normalizeSettings must be idempotent');
  }

  // Persistence round-trip: legacy load migrates to 10000; explicit v4 4000 survives save/reload
  const storage = createStorage(null);
  await storage.saveSettings({ settingsVersion: 3, timeoutMs: 4000 });
  const reloadedMigrated = await storage.getSettings();
  assert.equal(reloadedMigrated.settingsVersion, 4);
  assert.equal(reloadedMigrated.timeoutMs, 10000);

  await storage.saveSettings({ settingsVersion: 4, timeoutMs: 4000 });
  const reloadedExplicit = await storage.getSettings();
  assert.equal(reloadedExplicit.settingsVersion, 4);
  assert.equal(reloadedExplicit.timeoutMs, 4000);
});
