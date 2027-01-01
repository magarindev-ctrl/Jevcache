import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SETTINGS,
  RECOMMENDED_300K_SETTINGS,
  LOREBOOK_ISOLATION_VERSION,
  HISTORY_CUTOFF_KEEP_RATIO,
  HISTORY_CUTOFF_MIN_KEEP_MESSAGES,
  HISTORY_CUTOFF_MIN_KEEP_MIN,
  HISTORY_CUTOFF_MIN_KEEP_MAX,
  normalizeSettings,
  estimateTokens,
  hashText,
} from '../src/config.js';
import { createStorage } from '../src/storage.js';
import { extractDynamicLorebooksFromPreChat } from '../src/lorebook.js';
import { processRequestTurn } from '../src/rebuilder.js';
import { findCommonPrefix } from '../src/diff.js';
import { createJevcacheController } from '../src/main.js';
import { CONTINUE_SENTINEL, historyTokens, projectHistory, rawMessagesHash } from '../src/scope.js';

function makeHeavyReply(turnIdx, words = 260) {
  return `하은: [장면 ${turnIdx}] 어두운 복도 끝 창문으로 비가 들이쳤다. 진솔과 나눈 ${turnIdx}번째 대화의 여운이 남았다. ${`세부 서사 기록 ${turnIdx}번 단락의 감정과 행동 묘사가 길게 이어진다. `.repeat(Math.max(1, Math.floor(words / 12)))}`;
}

function makeSystemizedBlock(pairCount, { repeatedUser = true, withUuid = false } = {}) {
  const out = [];
  for (let i = 0; i < pairCount; i++) {
    const u = {
      role: withUuid ? 'user' : 'system',
      content: repeatedUser ? 'user: 이어서 계속' : `user: 질문 번호 ${i}`,
      removable: true,
      ...(withUuid ? { memo: `uuid-u-${i}` } : {}),
    };
    const a = {
      role: withUuid ? 'assistant' : 'system',
      content: withUuid ? makeHeavyReply(i) : `assistant: ${makeHeavyReply(i)}`,
      removable: true,
      ...(withUuid ? { memo: `uuid-a-${i}` } : {}),
    };
    out.push(u, a);
  }
  return out;
}

const PRE_CHAT = [
  { role: 'system', content: 'World rules and static system prompt for cache baseline.' },
  { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
];

const DEPTH_ONE_MEMORY = {
  role: 'assistant',
  content:
    '[Memory Context]\n장면: 교실 창가\n시간: 저녁 7시\n상태: 정상\n위치: 구관 3층\n메모: 대화 지속 중\n진행: 자연스럽게 이어가기',
};

test('H1-H4: 80-msg anonymous sendChatAsSystem sliding window triggers one 20% cutoff, stays append-only for 30+ turns, then advances cleanly on anchor eviction', async () => {
  const block = makeSystemizedBlock(100, { repeatedUser: true });
  const activeUser = { role: 'system', content: 'user: 이어서 계속', removable: true };
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };

  // Turn 0 (baseline): 80 messages (indices 0..79) + active user
  const raw0 = [...PRE_CHAT, ...block.slice(0, 80), DEPTH_ONE_MEMORY, activeUser];
  const r0 = await processRequestTurn({
    scopeKey: 's_cutoff_anon_80',
    currRawMessages: raw0,
    prevScopeState: null,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 81 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 10_000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.nextScopeState.historyCutoff, null);

  // Turn 1: host slides by 2 (indices 2..81) -> triggers single history_cutoff keeping ~20% (>= 8 msgs)
  const raw1 = [...PRE_CHAT, ...block.slice(2, 82), DEPTH_ONE_MEMORY, activeUser];
  const r1 = await processRequestTurn({
    scopeKey: 's_cutoff_anon_80',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 83 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 20_000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'history_cutoff');
  assert.ok(r1.nextScopeState.historyCutoff?.key, 'must persist fingerprint-pair anchor');
  assert.ok(r1.diag.historyCutoffActive, 'diag must report active cutoff');
  assert.ok(r1.diag.historyCutoffRemoved >= 50, `expected ~80% removed, got ${r1.diag.historyCutoffRemoved}`);
  assert.ok(
    r1.messages.length < raw1.length * 0.4,
    `retained prompt should be much shorter after 20% cut (${r1.messages.length} vs ${raw1.length})`
  );
  // Exact retry on cutoff turn replays identically
  const replay1 = await processRequestTurn({
    scopeKey: 's_cutoff_anon_80',
    currRawMessages: raw1,
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 83 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 21_000,
  });
  assert.equal(replay1.outcome, 'fast_path_replay');
  assert.deepEqual(replay1.messages, r1.messages);

  // Next 30+ turns: host slides 2 messages every turn; Jevcache strips pre-anchor -> 0 front trims, exact prefix match!
  let prev = r1.nextScopeState;
  const initialAnchorKey = prev.historyCutoff.key;
  let appendTurns = 0;
  let rolloverCount = 0;
  let rolloverAnchorKey = null;

  for (let step = 2; step <= 40; step++) {
    const rawStep = [...PRE_CHAT, ...block.slice(step * 2, step * 2 + 80), DEPTH_ONE_MEMORY, activeUser];
    const r = await processRequestTurn({
      scopeKey: 's_cutoff_anon_80',
      currRawMessages: rawStep,
      prevScopeState: prev,
      chatMessageIds: new Set(),
      chatMeta: { storeMessageCount: 81 + step * 2 },
      settings,
      apiKey: 'sk-or-v1-test1234',
      evaluateJevFn: async () => {
        throw new Error('unexpected Jev call');
      },
      nowMs: 20_000 + step * 5000,
    });

    if (r.outcome === 'auto_rebase' && r.reason === 'history_cutoff') {
      rolloverCount += 1;
      rolloverAnchorKey = r.nextScopeState.historyCutoff?.key;
      assert.notEqual(rolloverAnchorKey, initialAnchorKey, 'rollover must pick a newer anchor');
      prev = r.nextScopeState;
      break;
    }

    assert.equal(r.outcome, 'fast_path', `step ${step} must stay fast_path, got ${r.outcome}/${r.reason}`);
    assert.equal(r.reason, 'exact_prefix_match');
    assert.equal(r.diag.frontTrimmed, 0);
    assert.equal(findCommonPrefix(prev.frozenSentPrefix, r.messages).preserved, true);
    assert.equal(r.nextScopeState.historyCutoff.key, initialAnchorKey);
    appendTurns += 1;
    prev = r.nextScopeState;
  }

  assert.ok(appendTurns >= 28, `expected >=28 uninterrupted append-only turns before eviction, got ${appendTurns}`);
  assert.equal(rolloverCount, 1, 'host evicting anchor must trigger exactly one clean replacement cutoff');
});

test('H5: UUID-bearing chat anchors by id:<memo> and remains append-only across sliding window', async () => {
  const block = makeSystemizedBlock(70, { repeatedUser: false, withUuid: true });
  const ids = new Set(block.map((m) => m.memo));
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };

  const r0 = await processRequestTurn({
    scopeKey: 's_cutoff_uuid',
    currRawMessages: [...PRE_CHAT, ...block.slice(0, 61)],
    prevScopeState: null,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, storeMessageCount: 61 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });

  const r1 = await processRequestTurn({
    scopeKey: 's_cutoff_uuid',
    currRawMessages: [...PRE_CHAT, ...block.slice(2, 63)],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, storeMessageCount: 63 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'history_cutoff');
  assert.ok(r1.nextScopeState.historyCutoff.key.startsWith('id:uuid-u-'));

  const r2 = await processRequestTurn({
    scopeKey: 's_cutoff_uuid',
    currRawMessages: [...PRE_CHAT, ...block.slice(4, 65)],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, storeMessageCount: 65 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 3000,
  });
  assert.equal(r2.outcome, 'fast_path');
  assert.equal(r2.diag.frontTrimmed, 0);
  assert.equal(r2.nextScopeState.historyCutoff.key, r1.nextScopeState.historyCutoff.key);
});

test('C05: fail-open passes raw history once and recovers the same cutoff', async () => {
  const block = makeSystemizedBlock(34, { withUuid: true });
  const ids = new Set(block.map((m) => m.memo));
  for (const isolated of [true, false]) {
    const turn = (raw, prevScopeState) => processRequestTurn({
      scopeKey: 'cutoff-recovery',
      currRawMessages: raw,
      prevScopeState,
      chatMessageIds: ids,
      chatMeta: { allChatIds: ids, storeMessageCount: raw.length - PRE_CHAT.length },
      settings: {
        ...DEFAULT_SETTINGS, dynamicLorebookIsolation: isolated,
        preChatSystemPromotion: 'off', tailOptimizationEnabled: false,
      },
      lorebookEntries: [{ key: 'harbor', content: 'The harbor closes at sunset.', alwaysActive: false }],
      apiKey: 'test',
      evaluateJevFn: async () => ({ ok: false, reason: 'http_error', callCount: 1 }),
    });
    const base = await turn([...PRE_CHAT, ...block.slice(0, 61)]);
    const cut = await turn([...PRE_CHAT, ...block.slice(2, 63)], base.nextScopeState);
    const anchor = cut.nextScopeState.historyCutoff;
    assert.ok(anchor?.key);
    const raw = [{ role: 'system', content: 'Changed world rules.' }, PRE_CHAT[1], ...block.slice(2, 65)];
    const failed = await turn(raw, cut.nextScopeState);
    assert.equal(failed.outcome, 'fail_open');
    assert.equal(failed.reason, 'http_error');
    assert.deepEqual(failed.messages, raw);
    assert.equal(failed.nextScopeState.lorebookIsolatedBaseline, false);
    assert.deepEqual(failed.nextScopeState.historyCutoff, anchor);

    for (const next of [raw, [...raw, ...block.slice(65, 67)]]) {
      const recovered = await turn(next, failed.nextScopeState);
      assert.equal(recovered.reason, isolated ? 'dynamic_lorebook_baseline_upgrade' : 'history_cutoff');
      assert.deepEqual(recovered.nextScopeState.historyCutoff, anchor);
      assert.equal(recovered.messages.length, next.length - cut.diag.historyCutoffRemoved);
      assert.deepEqual(recovered.messages.at(-1), next.at(-1));
      assert.equal((await turn(next, recovered.nextScopeState)).outcome, 'fast_path_replay');
    }
  }
});

test('H6-H8: proactive 95% maxContext budget cuts before host slides; PocketRisu 115% latch suppresses stale global budget until budget changes', async () => {
  const { historyTokens } = await import('../src/scope.js');
  const block = makeSystemizedBlock(40, { repeatedUser: true });
  // Make each assistant reply ~1,000+ tok so 20 pairs easily exceed 8,000 history tokens
  for (let i = 1; i < block.length; i += 2) {
    block[i].content = `assistant: ${makeHeavyReply(i, 900)}`;
  }
  const active = { role: 'system', content: 'user: 이어서 계속', removable: true };
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };

  const raw0 = [...PRE_CHAT, ...block.slice(0, 20), active];
  const raw1 = [...PRE_CHAT, ...block.slice(0, 40), active];
  const tok0 = historyTokens(raw0);
  const tok1 = historyTokens(raw1);
  assert.ok(tok1 > 12_000, `expected >12k tokens in raw1, got ${tok1}`);

  // Turn 0: budget comfortably above raw0 -> no cut
  const comfortableBudget = Math.ceil(tok0 * 2.5);
  const r0 = await processRequestTurn({
    scopeKey: 's_cutoff_budget',
    currRawMessages: raw0,
    prevScopeState: null,
    hostContextBudget: comfortableBudget,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 21 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  assert.equal(r0.outcome, 'baseline_created');
  assert.equal(r0.nextScopeState.historyCutoff, null);
  assert.equal(r0.diag.historyBudget, comfortableBudget);

  // Turn 1: raw1 hits ~98% of budget (> 95%, <= 115%) -> proactive cut BEFORE host slides!
  const tightBudget = Math.ceil(tok1 / 0.98);
  const r1 = await processRequestTurn({
    scopeKey: 's_cutoff_budget',
    currRawMessages: raw1,
    prevScopeState: r0.nextScopeState,
    hostContextBudget: tightBudget,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 41 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'history_cutoff');
  assert.ok(r1.nextScopeState.historyCutoff?.key);
  assert.equal(r1.nextScopeState.historyBudgetReactiveOnly, false);

  // PocketRisu stale-global guard: global budget well below raw0 (raw0 > budget * 1.15) -> latch reactive-only, NO proactive cut!
  const staleBudget = Math.floor(tok0 / 1.35);
  const rStale0 = await processRequestTurn({
    scopeKey: 's_cutoff_stale_budget',
    currRawMessages: raw0,
    prevScopeState: null,
    hostContextBudget: staleBudget,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 21 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  assert.equal(rStale0.nextScopeState.historyCutoff, null);
  assert.equal(rStale0.nextScopeState.historyBudgetReactiveOnly, true);
  assert.equal(rStale0.diag.historyBudgetReactiveOnly, true);

  // Subsequent request with the SAME stale global budget stays latched reactive-only even if prompt drops to 98% of staleBudget
  const rawSmaller = [...PRE_CHAT, ...block.slice(0, 14), active];
  const rStale1 = await processRequestTurn({
    scopeKey: 's_cutoff_stale_budget',
    currRawMessages: rawSmaller,
    prevScopeState: rStale0.nextScopeState,
    hostContextBudget: staleBudget,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 15 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 2000,
  });
  assert.equal(rStale1.nextScopeState.historyBudgetReactiveOnly, true);
  assert.equal(rStale1.nextScopeState.historyCutoff, null);

  // When global budget changes to a valid value matching the prompt (tightBudget), old latch clears and proactive cut works!
  const rRecovered = await processRequestTurn({
    scopeKey: 's_cutoff_stale_budget',
    currRawMessages: raw1,
    prevScopeState: rStale1.nextScopeState,
    hostContextBudget: tightBudget,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 41 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 3000,
  });
  assert.equal(rRecovered.outcome, 'auto_rebase');
  assert.equal(rRecovered.reason, 'history_cutoff');
  assert.equal(rRecovered.nextScopeState.historyBudgetReactiveOnly, false);
});

test('H9: main.js readHostContextBudget caches 5m on success, caches denial for session, and never blocks on pending permission dialog', async () => {
  let dbCalls = 0;
  let now = 100_000;
  const makeApi = (getDatabase, storeMap) => ({
    pluginStorage: {
      getItem: async (k) => storeMap.get(k) ?? null,
      setItem: async (k, v) => storeMap.set(k, v),
      removeItem: async (k) => storeMap.delete(k),
    },
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacter: async () => ({
      chaId: 'c1',
      name: 'Haeun',
      chats: [
        {
          id: 'ch1',
          message: [
            { role: 'user', data: 'hello', chatId: 'm1' },
            { role: 'char', data: 'hi', chatId: 'm2' },
            { role: 'user', data: 'next', chatId: 'm3' },
          ],
        },
      ],
    }),
    getDatabase,
  });

  const baseMsg = [
    { role: 'system', content: 'System rules' },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
    { role: 'user', content: 'hello', memo: 'm1' },
    { role: 'assistant', content: 'hi', memo: 'm2' },
    { role: 'user', content: 'next', memo: 'm3' },
  ];

  // Case 1: valid budget cached across turns within 5m, refreshed after 5m
  const apiOk = makeApi(async (keys) => {
    dbCalls += 1;
    assert.deepEqual(keys, ['maxContext', 'maxResponse']);
    return { maxContext: 300_000, maxResponse: 60_000 };
  }, new Map());
  const ctrlOk = createJevcacheController(apiOk, {
    nowFn: () => now,
    budgetTimeoutMs: 50,
  });
  await ctrlOk.saveApiKey('sk-or-v1-test1234', 'openrouter');
  await ctrlOk.handleBeforeRequest(baseMsg, 'model');
  await ctrlOk.handleBeforeRequest(
    [...baseMsg, { role: 'assistant', content: 'ok', memo: 'm4' }, { role: 'user', content: 'more', memo: 'm5' }],
    'model'
  );
  assert.equal(dbCalls, 1, 'valid budget must be cached for 5 minutes');
  now += 301_000;
  await ctrlOk.handleBeforeRequest(
    [
      ...baseMsg,
      { role: 'assistant', content: 'ok', memo: 'm4' },
      { role: 'user', content: 'more', memo: 'm5' },
      { role: 'assistant', content: 'sure', memo: 'm6' },
      { role: 'user', content: 'again', memo: 'm7' },
    ],
    'model'
  );
  assert.equal(dbCalls, 2, 'valid budget must refresh after 5 minutes');

  // Case 2: permission denial (null) cached for entire session (never re-prompts!)
  let deniedCalls = 0;
  const apiDeny = makeApi(async () => {
    deniedCalls += 1;
    return null;
  }, new Map());
  const ctrlDeny = createJevcacheController(apiDeny, {
    nowFn: () => now,
    budgetTimeoutMs: 50,
  });
  await ctrlDeny.saveApiKey('sk-or-v1-test1234', 'openrouter');
  await ctrlDeny.handleBeforeRequest(baseMsg, 'model');
  now += 600_000;
  await ctrlDeny.handleBeforeRequest(
    [...baseMsg, { role: 'assistant', content: 'ok', memo: 'm4' }, { role: 'user', content: 'more', memo: 'm5' }],
    'model'
  );
  assert.equal(deniedCalls, 1, 'denied getDatabase must NOT re-prompt within session');

  // Case 3: pending permission dialog must never block beforeRequest and shares 1 lookup
  let pendingCalls = 0;
  let resolveDialog = null;
  const apiPend = makeApi(
    () =>
      new Promise((resolve) => {
        pendingCalls += 1;
        resolveDialog = resolve;
      }),
    new Map()
  );
  const ctrlPend = createJevcacheController(apiPend, {
    nowFn: () => now,
    budgetTimeoutMs: 20,
  });
  await ctrlPend.saveApiKey('sk-or-v1-test1234', 'openrouter');
  const t0 = Date.now();
  const outPend = await ctrlPend.handleBeforeRequest(baseMsg, 'model');
  assert.ok(Array.isArray(outPend) && outPend.length > 0);
  assert.ok(Date.now() - t0 < 500, 'pending permission dialog must not block request');
  assert.equal(pendingCalls, 1);
  resolveDialog({ maxContext: 200_000, maxResponse: 40_000 });
});

test('H10-H14: cutoff works with dynamic lorebooks, split-range pinned opening, Continue, TTL reset preservation, and clean disable restoration', async () => {
  const dynLore = `# Character Profile: Amane\n${'Detailed backstory and relic lore entry line. '.repeat(20)}`;
  const loreEntries = [{ id: 'amane_dyn', content: dynLore, alwaysActive: false }];
  const block = makeSystemizedBlock(60, { repeatedUser: true });
  const pinnedOpening = [
    { role: 'system', content: 'user: 오프닝 장면 고정 턴 1', removable: true },
    { role: 'system', content: 'assistant: 오프닝 장면 고정 응답 1 — 절대 잘리면 안 됨.', removable: true },
  ];
  const active = { role: 'system', content: 'user: 이어서 계속', removable: true };
  const makePre = (hp) => [
    { role: 'system', content: `World rules. HP=${hp}/100.` },
    { role: 'system', content: dynLore, memo: 'lorebook', removable: true },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
  ];

  // Baseline + slide -> cutoff with lorebook isolation + pinned opening turns
  const r0 = await processRequestTurn({
    scopeKey: 's_cutoff_combo',
    currRawMessages: [...makePre(100), ...pinnedOpening, ...block.slice(0, 60), DEPTH_ONE_MEMORY, active],
    prevScopeState: null,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 63 },
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  const r1 = await processRequestTurn({
    scopeKey: 's_cutoff_combo',
    currRawMessages: [...makePre(100), ...pinnedOpening, ...block.slice(2, 62), DEPTH_ONE_MEMORY, active],
    prevScopeState: r0.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 65 },
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 2000,
  });
  assert.equal(r1.outcome, 'auto_rebase');
  assert.equal(r1.reason, 'history_cutoff');
  assert.equal(r1.diag.lorebookPatternA, 1);
  assert.equal(r1.nextScopeState.historyCutoff.pinned, 2, 'must preserve pinned opening turns before sliding suffix');
  assert.ok(
    r1.messages.some((m) => typeof m.content === 'string' && m.content.includes('오프닝 장면 고정 응답 1')),
    'pinned opening turn must survive projection'
  );
  const anchorKey = r1.nextScopeState.historyCutoff.key;

  // Continue keeps cutoff and does not mutate scope state
  const rCont = await processRequestTurn({
    scopeKey: 's_cutoff_combo',
    currRawMessages: [
      ...makePre(100),
      ...pinnedOpening,
      ...block.slice(2, 62),
      DEPTH_ONE_MEMORY,
      { role: 'system', content: '[Continue the last response]' },
    ],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 65 },
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 2500,
  });
  assert.equal(rCont.outcome, 'continue_transient');
  assert.equal(rCont.nextScopeState.historyCutoff.key, anchorKey);

  // Accumulate 1 small delta turn so ledger.turns.length > 0, then trigger TTL expiry
  const rDelta = await processRequestTurn({
    scopeKey: 's_cutoff_combo',
    currRawMessages: [...makePre(85), ...pinnedOpening, ...block.slice(4, 64), DEPTH_ONE_MEMORY, active],
    prevScopeState: r1.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 67 },
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: { ...DEFAULT_SETTINGS, implicitTtlSeconds: 60 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      latencyMs: 20,
      resolvedModel: 'typesafe/jev-test',
      usage: { inputTokens: 400, outputTokens: 30, costUsd: 0.0001 },
      decisions: hunks.map((h) => ({
        hunkId: h.hunkId,
        action: 'relocate_to_tail',
        actionConfidence: 0.9,
        boundary: 'L0_line',
        boundaryConfidence: 0.9,
        sourceCategory: 'status_tracker',
        contradictionScore: 0.2,
      })),
    }),
    nowMs: 10_000,
  });
  assert.equal(rDelta.outcome, 'relocated');
  assert.equal(rDelta.nextScopeState.historyCutoff?.key, anchorKey);

  // Ordinary TTL expiry rebase MUST preserve the active historyCutoff anchor
  const rTtl = await processRequestTurn({
    scopeKey: 's_cutoff_combo',
    currRawMessages: [...makePre(85), ...pinnedOpening, ...block.slice(6, 66), DEPTH_ONE_MEMORY, active],
    prevScopeState: rDelta.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 69 },
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: { ...DEFAULT_SETTINGS, implicitTtlSeconds: 60 },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 200_000,
  });
  assert.equal(rTtl.outcome, 'auto_rebase');
  assert.equal(rTtl.reason, 'implicit_ttl_expired');
  assert.equal(rTtl.nextScopeState.historyCutoff?.key, anchorKey, 'TTL reset must preserve historyCutoff');

  // Disabling historyCutoffEnabled clears anchor and restores full history via one controlled rebase
  const rOff = await processRequestTurn({
    scopeKey: 's_cutoff_combo',
    currRawMessages: [...makePre(85), ...pinnedOpening, ...block.slice(6, 66), DEPTH_ONE_MEMORY, active],
    prevScopeState: rTtl.nextScopeState,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 69 },
    lorebookEntries: loreEntries,
    lorebookCatalogLoaded: true,
    settings: { ...DEFAULT_SETTINGS, historyCutoffEnabled: false },
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 205_000,
  });
  assert.equal(rOff.outcome, 'auto_rebase');
  assert.equal(rOff.reason, 'history_cutoff');
  assert.equal(rOff.nextScopeState.historyCutoff, null);
  assert.ok(rOff.messages.length >= 60, 'disabling cutoff must restore full retained history');
});

test('H15 (v0.5.6 Fix A): dynamic_lorebook_baseline_upgrade runs tail_layout immediately on the upgrade turn', async () => {
  const dynLore = `# Character Profile: Amane\n${'Detailed backstory and relic lore entry line. '.repeat(20)}`;
  const heavyMemory = `[Memory]\n${'사건 요약: 주인공 일행이 구관 옥상에서 유물 반응을 추적하고 상태를 기록했다.\n'.repeat(100)}`;
  const raw = [
    { role: 'system', content: 'World rules.' },
    { role: 'system', content: dynLore, memo: 'lorebook', removable: true },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
    { role: 'system', content: 'user: 첫 인사', removable: true },
    { role: 'system', content: 'assistant: 응답입니다.', removable: true },
    { role: 'system', content: 'user: 다음 질문', removable: true },
    DEPTH_ONE_MEMORY,
    { role: 'system', content: heavyMemory },
    { role: 'system', content: 'Post guideline card.' },
    { role: 'user', content: '최신 지시' },
  ];
  const chatIds = new Set();

  let layoutCalls = 0;
  const mockTailLayout = async ({ candidateSlots }) => {
    layoutCalls += 1;
    return {
      ok: true,
      callCount: 1,
      latencyMs: 50,
      resolvedModel: 'typesafe/jev-test',
      usage: { inputTokens: 1200, outputTokens: 100, costUsd: 0.0002 },
      decisions: candidateSlots.map((slot) => ({
        negOffset: slot.negOffset,
        slotIdx: slot.slotIdx,
        role: slot.role,
        isStatic: slot.isStatic,
        action: slot.estimatedTokens >= 800 ? 'freeze_base_and_diff' : 'keep_at_tail',
        hoistRole: 'system',
        actionConfidence: 0.92,
        recencyProb: 0.2,
        locked: false,
      })),
    };
  };

  const chatMeta = { lastActiveUserData: '다음 질문', storeMessageCount: 3 };
  // Simulate an older v0.5.5 scope state (old lorebookIsolationVersion, no tailPlan yet)
  const rOld = await processRequestTurn({
    scopeKey: 's_upgrade_tail',
    currRawMessages: raw,
    prevScopeState: null,
    chatMessageIds: chatIds,
    chatMeta,
    lorebookEntries: [{ id: 'amane_dyn', content: dynLore, alwaysActive: false }],
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateTailLayoutFn: null,
    nowMs: 1000,
  });
  const stalePrev = {
    ...rOld.nextScopeState,
    lorebookIsolationVersion: LOREBOOK_ISOLATION_VERSION - 1,
    tailPlan: null,
    frozenTailSlots: [],
  };

  const rUpgrade = await processRequestTurn({
    scopeKey: 's_upgrade_tail',
    currRawMessages: raw,
    prevScopeState: stalePrev,
    chatMessageIds: chatIds,
    chatMeta,
    lorebookEntries: [{ id: 'amane_dyn', content: dynLore, alwaysActive: false }],
    lorebookCatalogLoaded: true,
    settings: DEFAULT_SETTINGS,
    apiKey: 'sk-or-v1-test1234',
    evaluateTailLayoutFn: mockTailLayout,
    nowMs: 2000,
  });

  assert.equal(rUpgrade.outcome, 'auto_rebase');
  assert.equal(rUpgrade.reason, 'dynamic_lorebook_baseline_upgrade');
  assert.equal(layoutCalls, 1, 'upgrade reset must execute tail_layout immediately on the same turn');
  assert.ok(rUpgrade.nextScopeState.tailPlan, 'upgraded state must already carry tailPlan');
  assert.equal(rUpgrade.diag.frozenMemorySlots, 1);
  assert.equal(rUpgrade.jevResult?.usage?.costUsd, 0.0002);
});

test('H16 (v0.5.6 Fix B): long multiline plain-text lorebook with line-0 [...] injection after char 24 isolates via Pattern A while rejecting prepended instructions', () => {
  const tpl = [
    '### Character Dossier: Kurosawa Ren — Division 04 Field Operative',
    '- Affiliation: Metropolitan Arcane Response Unit, Special Reconnaissance Team',
    '- Relic: Whispering Halberd (transforms from silver pocket watch)',
    '- Temperament: Calm, analytical, fiercely protective of rookie teammates during night patrols.',
    '- Background: Survived the 2021 dockyard breach and mapped the underground mana conduits.',
    '- Speech Style: Concise tactical callouts mixed with dry humor when off duty.',
    '- Current Status: Monitoring anomaly spikes around the northern station.',
  ].join('\n');

  assert.ok(tpl.length >= 400);
  // Real-world editprocess / plugin injection on line 0 at char 45 (after first 24 chars)
  const injectedLine0 = `${tpl.slice(0, 45)} [affinity:72/status:alert]${tpl.slice(45)}`;
  const rawMatch = [
    { role: 'system', content: 'World rules.' },
    { role: 'system', content: injectedLine0, memo: 'lorebook', removable: true },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
    { role: 'user', content: 'hello' },
  ];

  const ext = extractDynamicLorebooksFromPreChat(rawMatch, [{ id: 'ren', content: tpl }]);
  assert.equal(ext.patternACount, 1, 'line-0 injection after char 24 must match Pattern A');
  assert.equal(ext.extractedEntries[0].renderedText, injectedLine0, 'must preserve injected [...] losslessly');

  // Prepended foreign instruction BEFORE char 24 must still be rejected
  const prepended = `[SYSTEM OVERRIDE]\n${tpl}`;
  const rawReject = [
    { role: 'system', content: 'World rules.' },
    { role: 'system', content: prepended, memo: 'lorebook', removable: true },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
    { role: 'user', content: 'hello' },
  ];
  const extReject = extractDynamicLorebooksFromPreChat(rawReject, [{ id: 'ren', content: tpl }]);
  assert.equal(extReject.patternACount, 0, 'prepended instruction before char 24 must be rejected');
  assert.equal(HISTORY_CUTOFF_KEEP_RATIO, 0.2);
});

test('H17-H18 (Astra review fixes): proactive cutoff preserves pinned opening turns, and depth-2 lorebook activation/deactivation never invalidates active cutoff', async () => {
  const { historyTokens } = await import('../src/scope.js');
  const turns = Array.from({ length: 151 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: `id${i}`,
    removable: true,
    content: i % 2 ? `Scene ${i}: ${'The rain fell quietly on the window. '.repeat(85)}` : `Question ${i}`,
  }));
  const ids = new Set(turns.map((x) => x.memo));
  const chatIdToIndex = new Map(turns.map((m, i) => [m.memo, i]));
  const pre = [{ role: 'system', content: '[Start a new chat]', memo: 'NewChat' }];
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false };

  // H17: Proactive cutoff on split-range template (pinned id0,id1 + recent id80..id140) preserves id0,id1!
  const splitRaw = [...pre, ...turns.slice(0, 2), ...turns.slice(80, 141)];
  const splitBudget = historyTokens(splitRaw);
  const rSplit = await processRequestTurn({
    scopeKey: 's_split_proactive',
    currRawMessages: splitRaw,
    prevScopeState: null,
    hostContextBudget: splitBudget,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, chatIdToIndex, storeMessageCount: 141 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  assert.equal(rSplit.nextScopeState.historyCutoff?.pinned, 2, 'must preserve 2 pinned opening turns on proactive cut');
  assert.ok(rSplit.messages.some((m) => m.memo === 'id0'), 'id0 must be retained');
  assert.ok(rSplit.messages.some((m) => m.memo === 'id1'), 'id1 must be retained');
  assert.ok(!rSplit.messages.some((m) => m.memo === 'id80'), 'old sliding turn id80 must be trimmed');

  // Short split-range window (2 pinned + 10 recent = 12 total) must detect pinned=2 and skip cutting (<12 non-pinned)
  const shortSplitRaw = [...pre, ...turns.slice(0, 2), ...turns.slice(130, 141)];
  const rShortSplit = await processRequestTurn({
    scopeKey: 's_split_short',
    currRawMessages: shortSplitRaw,
    prevScopeState: null,
    hostContextBudget: historyTokens(shortSplitRaw),
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, chatIdToIndex, storeMessageCount: 141 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  assert.equal(rShortSplit.nextScopeState.historyCutoff, null, 'must not cut when non-pinned history < 12');
  assert.ok(rShortSplit.messages.some((m) => m.memo === 'id0'), 'short split id0 must be retained');
  assert.ok(rShortSplit.messages.some((m) => m.memo === 'id1'), 'short split id1 must be retained');

  // H18: Depth-2 lorebook activates and deactivates while cutoff is active -> anchor stays valid, NO rebase storm!
  const rawBase = [...pre, ...turns.slice(80, 141)];
  const baseBudget = historyTokens(rawBase);
  const rA = await processRequestTurn({
    scopeKey: 's_depth2_cutoff',
    currRawMessages: rawBase,
    prevScopeState: null,
    hostContextBudget: baseBudget,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, chatIdToIndex, storeMessageCount: 141 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  assert.ok(rA.nextScopeState.historyCutoff?.key, 'initial proactive cutoff must activate');
  const anchor = rA.nextScopeState.historyCutoff.key;

  const depth2Lore = { role: 'system', memo: 'lorebook', content: 'A depth 2 lore entry' };
  const rawWithDepth2 = [...pre, ...turns.slice(80, 141), depth2Lore, ...turns.slice(141, 143)];
  const rB = await processRequestTurn({
    scopeKey: 's_depth2_cutoff',
    currRawMessages: rawWithDepth2,
    prevScopeState: rA.nextScopeState,
    hostContextBudget: baseBudget,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, chatIdToIndex, storeMessageCount: 143 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      latencyMs: 10,
      resolvedModel: 'typesafe/jev-test',
      usage: { inputTokens: 200, outputTokens: 20, costUsd: 0.0001 },
      decisions: hunks.map((h) => ({
        hunkId: h.hunkId,
        action: 'relocate_to_tail',
        actionConfidence: 0.9,
        boundary: 'L4_message',
        boundaryConfidence: 0.9,
        sourceCategory: 'lorebook',
        contradictionScore: 0.2,
      })),
    }),
    nowMs: 2000,
  });
  assert.notEqual(rB.reason, 'history_cutoff', 'depth-2 lorebook activation must NOT invalidate cutoff');
  assert.equal(rB.nextScopeState.historyCutoff?.key, anchor, 'cutoff anchor must survive depth-2 lorebook');
  assert.ok(historyTokens(rB.messages) < 10_000, `history must stay cut (~6k), got ${historyTokens(rB.messages)}`);
  assert.ok(
    rB.messages.some((m) => typeof m.content === 'string' && m.content.includes('A depth 2 lore entry')),
    'depth-2 lorebook itself must remain present'
  );

  // Deactivate depth-2 lorebook on next turn -> still keeps same anchor, no rebase!
  const rawDeact = [...pre, ...turns.slice(82, 145)];
  const rC = await processRequestTurn({
    scopeKey: 's_depth2_cutoff',
    currRawMessages: rawDeact,
    prevScopeState: rB.nextScopeState,
    hostContextBudget: baseBudget,
    chatMessageIds: ids,
    chatMeta: { allChatIds: ids, chatIdToIndex, storeMessageCount: 145 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async ({ hunks }) => ({
      ok: true,
      callCount: 1,
      latencyMs: 10,
      resolvedModel: 'typesafe/jev-test',
      usage: { inputTokens: 200, outputTokens: 20, costUsd: 0.0001 },
      decisions: hunks.map((h) => ({
        hunkId: h.hunkId,
        action: 'ignore_keep_frozen',
        actionConfidence: 0.9,
        boundary: 'L4_message',
        boundaryConfidence: 0.9,
        sourceCategory: 'lorebook',
        contradictionScore: 0.1,
      })),
    }),
    nowMs: 3000,
  });
  assert.notEqual(rC.reason, 'history_cutoff', 'depth-2 lorebook deactivation must NOT trigger extra cutoff');
  assert.equal(rC.nextScopeState.historyCutoff?.key, anchor);
  assert.ok(historyTokens(rC.messages) < 10_000);
});

test('v0.5.18-A: assistant-only chapter cutoff supports caps 8..12 with minKeep=4, respects 20%/8k guards, preserves pinned opening, and leaves ordinary chat unchanged', () => {
  const pre = [{ role: 'system', content: 'World rules.' }];
  const mkAsst = (n, rep = 900) => ({
    role: 'assistant',
    memo: `a${n}`,
    removable: true,
    content: `Chapter ${n}: ${'narrative text '.repeat(rep)}`,
  });
  const mkUser = (n) => ({ role: 'user', memo: `u${n}`, removable: true, content: `Continue ${n}` });

  // 1. Parameterized chapter caps 8..12: no cutoff on baseline, first slide retains 4 equal chapters
  for (const cap of [8, 9, 10, 11, 12]) {
    const ids0 = new Set([...Array.from({ length: cap }, (_, i) => `a${i + 1}`), 'u0']);
    const raw0 = [...pre, ...Array.from({ length: cap }, (_, i) => mkAsst(i + 1)), mkUser(0)];
    const meta0 = { allChatIds: ids0, disabledChatIds: new Set(), storeMessageCount: ids0.size };
    const v0 = projectHistory(raw0, raw0, null, ids0, meta0, 270_000, true, 'h0');
    assert.equal(v0.state.historyCutoff, null, `cap=${cap}: baseline must not cut`);

    const ids1 = new Set([...ids0, `a${cap + 1}`, 'u1']);
    const raw1 = [...pre, ...Array.from({ length: cap }, (_, i) => mkAsst(i + 2)), mkUser(1)];
    const meta1 = { allChatIds: ids1, disabledChatIds: new Set(), storeMessageCount: ids1.size };
    const prev = { lastRawMessages: raw0, lastRawHash: 'h0', detectedPostCount: 0, historyCutoff: null };
    const v1 = projectHistory(raw1, raw1, prev, ids1, meta1, 270_000, true, 'h1');
    assert.deepEqual(
      v1.state.historyCutoff,
      { key: `id:a${cap - 2}`, pinned: 0, chapters: true },
      `cap=${cap}: first slide must anchor 4 chapters from end`
    );
    assert.equal(v1.removedCount, cap - 4, `cap=${cap}: must drop cap-4 oldest chapters`);
  }

  // 2. Cap=7 (below minRun=8) and <8k tokens remain untouched
  const ids7 = new Set([...Array.from({ length: 8 }, (_, i) => `a${i + 1}`), 'u0', 'u1']);
  const meta7 = { allChatIds: ids7, disabledChatIds: new Set(), storeMessageCount: ids7.size };
  const raw7_0 = [...pre, ...Array.from({ length: 7 }, (_, i) => mkAsst(i + 1)), mkUser(0)];
  const raw7_1 = [...pre, ...Array.from({ length: 7 }, (_, i) => mkAsst(i + 2)), mkUser(1)];
  const v7 = projectHistory(raw7_1, raw7_1, { lastRawMessages: raw7_0, lastRawHash: 'h0' }, ids7, meta7, 270_000, true, 'h1');
  assert.equal(v7.state.historyCutoff, null, '7 chapters must not trigger cutoff');

  const idsTiny = new Set([...Array.from({ length: 13 }, (_, i) => `a${i + 1}`), 'u0', 'u1']);
  const metaTiny = { allChatIds: idsTiny, disabledChatIds: new Set(), storeMessageCount: idsTiny.size };
  const rawTiny0 = [...pre, ...Array.from({ length: 12 }, (_, i) => mkAsst(i + 1, 5)), mkUser(0)];
  const rawTiny1 = [...pre, ...Array.from({ length: 12 }, (_, i) => mkAsst(i + 2, 5)), mkUser(1)];
  const vTiny = projectHistory(rawTiny1, rawTiny1, { lastRawMessages: rawTiny0, lastRawHash: 'h0' }, idsTiny, metaTiny, 270_000, true, 'h1');
  assert.equal(vTiny.state.historyCutoff, null, 'histories under 8k tokens must not cut');

  // 3. Uneven chapters retain >=20% of historical tokens even when >4 chapters are needed
  const rawUneven0 = [
    ...pre,
    ...Array.from({ length: 6 }, (_, i) => mkAsst(i + 1, 2000)),
    ...Array.from({ length: 6 }, (_, i) => mkAsst(i + 7, 150)),
    mkUser(0),
  ];
  const rawUneven1 = [
    ...pre,
    ...Array.from({ length: 5 }, (_, i) => mkAsst(i + 2, 2000)),
    ...Array.from({ length: 7 }, (_, i) => mkAsst(i + 7, 150)),
    mkUser(1),
  ];
  const vUneven = projectHistory(rawUneven1, rawUneven1, { lastRawMessages: rawUneven0, lastRawHash: 'h0' }, idsTiny, metaTiny, 270_000, true, 'h1');
  assert.ok(vUneven.state.historyCutoff?.chapters === true);
  assert.ok(vUneven.removedCount < 8, `uneven chapters must retain >4 chapters for 20% ratio, dropped ${vUneven.removedCount}`);

  // 4. Ordinary alternating chat (10 messages < 12) stays untouched
  const altSeq = Array.from({ length: 6 }, (_, i) => [
    { role: 'user', memo: `au${i}`, removable: true, content: `Q${i} ${'word '.repeat(200)}` },
    { role: 'assistant', memo: `aa${i}`, removable: true, content: `A${i} ${'word '.repeat(600)}` },
  ]).flat();
  const altIds = new Set([...altSeq.map((m) => m.memo), 'au_act0', 'au_act1']);
  const altMeta = { allChatIds: altIds, disabledChatIds: new Set(), storeMessageCount: altIds.size };
  const alt0 = [...pre, ...altSeq.slice(0, 10), { role: 'user', memo: 'au_act0', removable: true, content: 'go' }];
  const alt1 = [...pre, ...altSeq.slice(2, 12), { role: 'user', memo: 'au_act1', removable: true, content: 'go2' }];
  const vAlt = projectHistory(alt1, alt1, { lastRawMessages: alt0, lastRawHash: 'h0' }, altIds, altMeta, 270_000, true, 'h1');
  assert.equal(vAlt.state.historyCutoff, null, 'ordinary alternating chat <12 historical messages must keep minRun=12');

  // 5. Pinned assistant opening survives reactive slide
  const pinned0 = [...pre, mkAsst(1), ...Array.from({ length: 11 }, (_, i) => mkAsst(i + 2)), mkUser(0)];
  const pinned1 = [...pre, mkAsst(1), ...Array.from({ length: 11 }, (_, i) => mkAsst(i + 3)), mkUser(1)];
  const idsPin = new Set([...Array.from({ length: 14 }, (_, i) => `a${i + 1}`), 'u0', 'u1']);
  const metaPin = { allChatIds: idsPin, disabledChatIds: new Set(), storeMessageCount: idsPin.size };
  const vPin = projectHistory(pinned1, pinned1, { lastRawMessages: pinned0, lastRawHash: 'h0' }, idsPin, metaPin, 270_000, true, 'h1');
  assert.equal(vPin.state.historyCutoff?.chapters, true);
  assert.equal(vPin.state.historyCutoff?.pinned, 1, 'pinned opening chapter must be preserved');
  assert.ok(vPin.clean.some((m) => m.memo === 'a1'), 'pinned opening chapter a1 must remain in clean output');
});

test('v0.6.4-B2: constant-step chapters survive growth, rollover and replay', async () => {
  for (const [base, step, ord] of [
    [12, -1, 'neg1'],
    [-1, -1, 'one'],
    [11, -1, 'neg0'],
    [1, 2, 'one'],
    [2, 2, 'step'],
    [24, -2, 'negStep'],
  ]) {
    for (const paired of [true, false]) {
      const chapter = (id, n) => ({
        role: 'assistant',
        memo: 'a' + id,
        removable: true,
        content: `<${n}>chapter ${id} ${'x'.repeat(3000)}` + (paired ? `</${n}>` : ''),
      });
      let prev = null;
      for (let t = 0; t <= 12; t += 1) {
        // Grow from 12 to 13 without sliding on turn 3, then resume sliding.
        const last = 12 + t;
        const count = t < 3 ? 12 : 13;
        const first = last - count + 1;
        const start = ord.startsWith('neg') ? base - (count - 12) * step : base;
        const hist = Array.from({ length: count }, (_, i) => chapter(first + i, start + i * step));
        const user = { role: 'user', memo: 'u' + (last + 1), content: 'write ' + last, removable: true };
        const raw = [...PRE_CHAT, ...hist, user];
        const ids = new Set(Array.from({ length: last }, (_, i) => ['u' + (i + 1), 'a' + (i + 1)]).flat());
        ids.add(user.memo);
        const req = {
          scopeKey: 'v064-b2',
          currRawMessages: structuredClone(raw),
          prevScopeState: prev,
          hostContextBudget: 270_000,
          chatMessageIds: ids,
          chatMeta: { allChatIds: ids, storeMessageCount: ids.size },
          settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, tailOptimizationEnabled: false },
          apiKey: 'sk-or-v1-test',
          nowMs: 100_000 + t * 60_000,
        };
        const result = await processRequestTurn(req);
        const state = result.nextScopeState;
        const kept = t === 0 ? 1 : t < 11 ? 10 : 20;
        const expected = Array.from({ length: last - kept + 1 }, (_, i) =>
          chapter(kept + i, base + (kept + i - 1) * step)
        );
        const label = [ord, step, paired, t].join('/');
        assert.deepEqual(result.messages.filter((m) => m.role === 'assistant'), expected, label);
        if (t === 0) {
          assert.equal(state.historyCutoff, null);
        } else {
          const anchor = { key: 'id:a' + kept, pinned: 0, chapters: true, step };
          if (ord !== 'one') anchor.ord = ord;
          assert.deepEqual(state.historyCutoff, anchor, label);
          if (t === 1 || t === 11) assert.equal(result.reason, 'history_cutoff', label);
          else assert.equal(result.prefixPreserved, true, label);
        }
        const replay = await processRequestTurn({ ...req, prevScopeState: structuredClone(state) });
        assert.equal(replay.outcome, 'fast_path_replay', label);
        assert.deepEqual(replay.messages, result.messages, label);
        assert.deepEqual(replay.nextScopeState.historyCutoff, state.historyCutoff, label);
        assert.deepEqual(req.currRawMessages, raw, label);
        prev = state;
      }
    }
  }
});

test('v0.6.4-B2: exact chapter rejection diagnostics with and without debug', () => {
  const chapter = (id, n) => ({
    role: 'assistant',
    memo: 'a' + id,
    content: `<${n}>private ${id} ${'x'.repeat(3000)}</${n}>`,
  });
  const make = (first, base = 1, step = 2) => [
    { role: 'system', content: 'World rules.' },
    ...Array.from({ length: 12 }, (_, i) => chapter(first + i, base + i * step)),
    { role: 'user', memo: 'u' + first, content: 'write ' + first },
  ];
  const check = (before, raw, plain, extra, historyCutoff = null) => {
    const prev = { lastRawMessages: before, lastRawHash: 'h0', historyCutoff };
    const ids = new Set([...before.slice(1), ...raw.slice(1)].map((m) => m.memo));
    const meta = { allChatIds: ids, storeMessageCount: ids.size };
    const original = structuredClone(raw);
    for (const debug of [undefined, false, true]) {
      const view = projectHistory(raw, raw, prev, ids, meta, 270_000, true, 'h1', debug);
      assert.deepEqual(view.cutoffDiag?.proj, debug ? { ...plain, ...extra } : plain);
      assert.equal(view.state.historyCutoff, null);
      assert.deepEqual(view.clean, original);
      assert.deepEqual(raw, original);
    }
  };

  const baseline = make(1);
  const curr = { side: 'curr', n0: 1, n1: 3, n: 1, step: 2 };
  check(baseline, make(2, 1, 0), { stop: 'sequence', ch: 2 }, {
    side: 'curr', n0: 1, n1: 1, n: 1, step: 0,
  });
  const gap = make(2);
  gap[3] = chapter(4, 6);
  check(baseline, gap, { stop: 'sequence', ch: 3 }, { ...curr, n: 6 });
  check(gap, make(3), { stop: 'sequence', ch: 3 }, { ...curr, side: 'prev', n: 6 });

  const mode = { stop: 'mode', ch: 1 };
  check(baseline, make(2, 1, 1), mode, { ...curr, n1: 2, step: 1, expectedStep: 2 });
  check(baseline, make(2, 2), mode, { side: 'curr', n0: 2, n1: 4, n: 2, step: 2, prev0: 1 });
  check(make(1, 3), make(2), mode, { side: 'prev', n0: 3, n1: 5, n: 3, step: 2 });
  const legacy = { key: 'id:a1', pinned: 0, chapters: true };
  check(baseline, make(2), mode, { ...curr, side: 'prev', expectedStep: 1 }, legacy);

  check(baseline, make(12), { stop: 'alignment' }, { ...curr, ch: 1, end: 0, start: 0, shift: 11 });
  const growing = make(1);
  growing.splice(-1, 0, chapter(13, 25));
  check(baseline, growing, { stop: 'alignment' }, { ...curr, ch: 1, end: 11, start: 0, shift: 0 });
  check(
    make(1, 0), make(2), { stop: 'alignment' },
    { ...curr, ch: 11, n: 21, end: 10, start: 0, shift: 1, offset: 1 },
    { ...legacy, step: 2 }
  );

  const edited = make(2);
  edited[3].content = edited[3].content.replace('private', 'changed');
  const len = baseline[4].content.length;
  check(baseline, edited, { stop: 'body', ch: 3, off: 3, prevLen: len, currLen: len, tailDiff: false });
});

test('v0.6.5-A1: DB-verified chapter aging, replay, edits and rollover', async (t) => {
  const { hashText } = await import('../src/config.js');
  const { resolveChatScope, rawMessagesHash } = await import('../src/scope.js');
  const status = '<status>' + 's'.repeat(386) + '</status>\n';
  const body = (i) => (' chapter ' + i + ' ').padEnd(7111, 'x');
  const user = (i) => ({ role: 'user', chatId: 'u' + i, data: 'write ' + i });
  const settings = {
    ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false, tailOptimizationEnabled: false,
  };
  const chat = { id: 'aging', message: [] };
  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getChatFromIndex: async () => chat,
  };
  const scope = () => resolveChatScope(api, [], settings);
  const view = async (raw, prev) => {
    const { chatMessageIds, chatMeta } = await scope();
    return projectHistory(raw, raw, prev, chatMessageIds, chatMeta, 270_000, true, rawMessagesHash(raw), true);
  };
  const ctrl = createJevcacheController(api, { nowFn: () => 100_000 });
  const send = (raw) => ctrl.handleBeforeRequest(raw, 'model');
  t.after(() => ctrl.disposeTelemetry());
  await ctrl.saveSettings(settings);
  await ctrl.saveApiKey('sk-or-v1-test');

  for (const once of ['', '<mood>live</mood>']) {
    let prev = null;
    for (let turn = 0; turn <= 10; turn += 1) {
      const last = 12 + turn;
      chat.message = [];
      for (let i = 1; i <= last; i += 1) {
        chat.message.push(user(i), { role: 'char', chatId: 'a' + i, data: body(i) + status + once });
      }
      const active = user(last + 1);
      chat.message.push(active);
      const hist = Array.from({ length: 12 }, (_, j) => {
        const i = turn + j + 1;
        const content = '<' + (j + 1) + '>' + body(i) + (j >= 10 ? status : '') + (j === 11 ? once : '');
        return { role: 'assistant', memo: 'a' + i, removable: true, content };
      });
      const raw = [...PRE_CHAT, ...hist, { role: 'user', memo: active.chatId, content: active.data, removable: true }];
      const req = {
        ...await scope(), currRawMessages: raw, prevScopeState: prev, settings,
        apiKey: 'sk-or-v1-test', hostContextBudget: 270_000, nowMs: 100_000 + turn * 60_000,
      };
      const result = await processRequestTurn(req);
      const state = result.nextScopeState;
      const sent = (memo) => result.messages.find((m) => m.memo === memo).content;
      if (!turn) {
        assert.equal(result.outcome, 'baseline_created');
        assert.equal(result.diag.carriedChapters, undefined);
        assert.equal(sent('a11').length, 7519);
        assert.deepEqual(state.chapterSourceHashes, Object.fromEntries(
          chat.message.filter((e) => e.role === 'char').map((e) => [e.chatId, hashText(e.data)])
        ));
      } else if (turn === 1 || turn === 10) {
        assert.equal(result.reason, 'history_cutoff');
        assert.equal(state.historyCutoff.key, turn === 1 ? 'id:a10' : 'id:a19');
        assert.equal(sent(hist[9].memo), '<' + (turn + 10) + '>' + body(turn + 10));
        assert.equal(sent(hist[9].memo).length, 7115);
        assert.equal(sent(hist[10].memo).length, 7519);
        assert.deepEqual(state.carriedChapterMemos, []);
        assert.equal(result.diag.carriedChapters, 0);
      } else {
        assert.equal(result.reason, 'sliding_window_prechat_match');
        assert.equal(result.prefixPreserved, true);
        assert.equal(state.historyCutoff.key, 'id:a10');
        // The trailing active user changes each turn.
        const frozen = prev.frozenSentPrefix.slice(0, -1);
        assert.deepEqual(result.messages.slice(0, frozen.length), frozen);
        assert.equal(sent('a12').length, 7519);
        const count = once ? turn : turn - 1;
        assert.equal(result.diag.carriedChapters, count);
        if (turn === 2) {
          const quiet = await processRequestTurn({ ...req, settings: { ...settings, debugLogging: false } });
          assert.equal(quiet.diag.carriedChapters, undefined);
          assert.deepEqual(quiet.messages, result.messages);
        }
        assert.deepEqual(state.carriedChapterMemos, Array.from({ length: count }, (_, i) => 'a' + (12 + i)));
      }
      const replay = await processRequestTurn({ ...req, prevScopeState: state });
      assert.equal(replay.outcome, 'fast_path_replay');
      assert.deepEqual(replay.messages, result.messages);
      assert.deepEqual(replay.nextScopeState.frozenSentPrefix, state.frozenSentPrefix);
      assert.deepEqual(replay.nextScopeState.carriedChapterMemos, state.carriedChapterMemos);

      if (!once && turn <= 2) assert.deepEqual(await send(raw), result.messages);
      if (!once && (turn === 1 || turn === 2)) {
        const entry = chat.message.find((e) => e.chatId === hist[9].memo);
        const saved = entry.data;
        const edit = body(turn + 10).slice(0, -1) + '!';
        entry.data = edit + status;
        const changed = raw.map((m) => m.memo === entry.chatId ? { ...m, content: '<10>' + edit } : m);
        const rejected = await view(changed, prev);
        assert.equal(rejected.cutoffDiag.proj.ch, 10);
        assert.equal(rejected.cutoffDiag.proj.stop, 'body');
        assert.equal(rejected.cutoffDiag.proj.sourceHashMatch, false);
        assert.ok(rejected.clean.find((m) => m.memo === entry.chatId).content.endsWith('!'));
        entry.data = saved;

        if (turn === 2) {
          assert.deepEqual(await send(raw), result.messages);
          assert.equal((await ctrl.getStats()).totalRequests, 3);
          // Only the stripped final newline changes. The request bytes stay identical.
          entry.data = saved.slice(0, -1) + ' ';
          const stale = await view(raw, state);
          assert.equal(stale.cutoffDiag.stop, 'stale_carry');
          assert.equal(stale.cutoffDiag.proj.sourceHashMatch, false);
          assert.equal(stale.state.historyCutoff, null);
          assert.deepEqual(stale.state.carriedChapterMemos, []);
          assert.deepEqual(await send(raw), raw);
          const stats = await ctrl.getStats();
          assert.equal(stats.totalRequests, 4);
          assert.equal(stats.autoRebaseCount, 2);
        }
      }
      prev = replay.nextScopeState;
    }
  }
});

test('v0.6.5-A2: global regex changes reject at chapter 1 with content-free diagnostics', async () => {
  const { hashText } = await import('../src/config.js');
  const body = (i) => ('private ' + i).padEnd(3000, 'x');
  const ids = new Set(['u1', 'u2']);
  const chatIdToHash = new Map();
  for (let i = 1; i <= 13; i += 1) {
    ids.add('a' + i);
    chatIdToHash.set('a' + i, hashText(body(i)));
  }
  const meta = { allChatIds: ids, chatIdToHash };
  const make = (first, suffix) => [
    ...PRE_CHAT,
    ...Array.from({ length: 12 }, (_, j) => ({
      role: 'assistant', memo: 'a' + (first + j),
      content: '<' + (j + 1) + '>' + body(first + j) + suffix + '</' + (j + 1) + '>',
    })),
    { role: 'user', memo: 'u' + first, content: 'write ' + first },
  ];
  for (const [before, after, diffType] of [['xx', '', 'delete'], ['', 'xx', 'insert'], ['xx', 'y', 'replace']]) {
    const prior = make(1, before);
    const raw = make(2, after);
    const base = projectHistory(prior, prior, null, ids, meta, null, true, 'h0');
    for (const [debug, hasPriorHashes] of [[false, true], [true, true], [true, false]]) {
      const prev = { ...(hasPriorHashes && base.state), lastRawMessages: prior, lastRawHash: 'h0' };
      const view = projectHistory(raw, raw, prev, ids, meta, null, true, 'h1', debug);
      assert.equal(view.state.historyCutoff, null);
      assert.deepEqual(view.clean, raw);
      assert.deepEqual(view.cutoffDiag.proj, {
        stop: 'body', ch: 1, off: 3003, prevLen: 3007 + before.length,
        currLen: 3007 + after.length, tailDiff: !before,
        ...(debug && {
          commonSuffixLen: 4, deletedLen: before.length, insertedLen: after.length,
          diffType, sourceHashMatch: hasPriorHashes ? true : null,
        }),
      });
    }
  }
});

function mixedTurn(last, prevScopeState, mode = 'plain', count = 12, step = 1) {
  const chat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
    content: i % 2 ? ('private reply ' + i).padEnd(4100, 'x') : 'ask ' + i,
  }));
  const ids = new Set(chat.map((m) => m.memo));
  const raw = chat.slice(-count * 2 - 1).map((m, i) => {
    if (i === count * 2 || mode === 'plain' || (mode === 'assistant' && !(i % 2))) return { ...m };
    const n = (1 + (mode === 'all' ? i : i >> 1)) * step;
    return { ...m, content: '<' + n + ' date="day">' + m.content + '</' + n + '>' };
  });
  return {
    scopeKey: 'mixed', currRawMessages: [...PRE_CHAT, ...raw], prevScopeState, chatMessageIds: ids,
    chatMeta: {
      allChatIds: ids, storeMessageCount: ids.size, disabledChatIds: new Set(),
      chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
    },
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false, tailOptimizationEnabled: false },
    apiKey: 'test', hostContextBudget: 270000,
  };
}

function mixedView({ currRawMessages: raw, prevScopeState, chatMessageIds, chatMeta }) {
  return projectHistory(raw, raw, prevScopeState, chatMessageIds, chatMeta, null, true, rawMessagesHash(raw), true);
}

test('v0.6.13: greeting eviction, plain aging and mixed projection rejection', async () => {
  for (const mode of ['plain', 'assistant']) {
    const greeting = mixedTurn(11, null, mode, 11);
    greeting.currRawMessages.splice(2, 0, { role: 'user', removable: true, content: 'intro' });
    const prev = (await processRequestTurn(greeting)).nextScopeState;
    const args = mixedTurn(12, prev, mode);
    for (const m of args.currRawMessages.slice(-5, -3)) m.content += ' aged';
    const cut = mixedView(args);
    assert.equal(cut.state.historyCutoff?.mixed, mode);
    assert.equal(cut.cutoffDiag.shift, 1);
    assert.equal(cut.cutoffDiag.proj.offset, 0);
    assert.equal(cut.cutoffDiag.rewritten, 2);
  }

  const prev = (await processRequestTurn(mixedTurn(12))).nextScopeState;
  for (const n of [1, 2, 3, 4, 5, 9, 22]) {
    const args = mixedTurn(13, prev);
    for (const m of args.currRawMessages.slice(-3 - n, -3)) m.content += ' aged';
    const v = mixedView(args);
    if (n <= 4) {
      assert.deepEqual(v.state.historyCutoff, { key: 'id:u10', pinned: 0, mixed: 'plain' });
      assert.deepEqual(v.state.carriedChapterMemos, []);
      assert.deepEqual(v.clean.slice(-3 - n), args.currRawMessages.slice(-3 - n));
    } else {
      assert.equal(v.state.historyCutoff, null);
      assert.equal(v.cutoffDiag.proj.stop, n === 5 ? 'carry_limit' : 'outside_tail');
      assert.deepEqual(v.clean, args.currRawMessages);
    }
  }
  // Plain emoticon `<3` without closing `>` never triggers numbered-tag rejection.
  const heart = mixedTurn(13, prev);
  heart.currRawMessages[heart.currRawMessages.length - 3].content = '<3 love';
  const heartView = mixedView(heart);
  assert.equal(heartView.state.historyCutoff?.mixed, 'plain');
  // DB deletion of an evicted removable chat message is rejected instead of skipped as a greeting.
  const prevRem = structuredClone(prev);
  prevRem.lastRawMessages[4].removable = true;
  const deleted = mixedTurn(14, prevRem);
  deleted.chatMeta.allChatIds.delete('u2');
  deleted.chatMeta.chatIdToHash.delete('u2');
  assert.equal(mixedView(deleted).cutoffDiag.proj.stop, 'missing');

  const short = mixedTurn(21, prev);
  for (const m of short.currRawMessages.slice(2, 5)) m.content += ' aged';
  assert.equal(mixedView(short).cutoffDiag.proj.stop, 'insufficient_exact');
  const hidden = mixedTurn(13, { ...prev, preservedHiddenUsers: [{ id: 'hidden' }] });
  hidden.currRawMessages.at(-4).content += ' aged';
  assert.equal(mixedView(hidden).cutoffDiag.proj, undefined);
});

test('v0.6.13: mixed ordinals survive growth, rollover and replay, reject partial tags', async () => {
  for (const [mode, step] of [['assistant', 1], ['assistant', -2], ['all', 2]]) {
    let prev;
    for (let i = 0; i <= 11; i++) {
      const args = mixedTurn(12 + i, prev, mode, i < 3 ? 12 : 13, step);
      if (i === 1) {
        const bad = structuredClone(args);
        bad.currRawMessages[3].content = '<01>private';
        const v = mixedView(bad);
        assert.equal(v.cutoffDiag.proj.stop, 'open');
        assert.doesNotMatch(JSON.stringify(v.cutoffDiag), /private|date|u10|a12/);
        assert.equal(v.state.historyCutoff, null);
      }
      const v = mixedView(args);
      const start = i === 0 ? 1 : i < 11 ? 10 : 20;
      assert.equal(v.clean[2].memo, 'u' + start);
      const n = (mode === 'all' ? 2 * start : start) * step;
      assert.ok(v.clean[3].content.startsWith('<' + n + ' date="day">'));
      assert.ok(v.clean[3].content.endsWith('</' + n + '>'));
      if (i) {
        assert.equal(v.state.historyCutoff.mixed, mode);
        assert.equal(v.state.historyCutoff.chapters, undefined);
        assert.equal(v.changed, i === 1 || i === 11);
      }
      prev = { ...v.state, lastRawMessages: v.clean, lastRawHash: rawMessagesHash(args.currRawMessages) };
      assert.deepEqual(mixedView({ ...args, prevScopeState: prev }).clean, v.clean);
    }
  }
});

test('v0.6.13: verified carries, retry, Continue, reroll, fail-open and DB invalidation', async (t) => {
  const base = (await processRequestTurn(mixedTurn(12))).nextScopeState;
  const cut = (await processRequestTurn(mixedTurn(13, base))).nextScopeState;
  const req = mixedTurn(14, cut);
  for (const m of req.currRawMessages.slice(-5, -3)) m.content += ' aged';
  const r = await processRequestTurn(req);
  const state = r.nextScopeState;
  assert.deepEqual(state.carriedChapterMemos, ['u13', 'a13']);
  assert.equal(r.diag.carriedChapters, 2);
  const retry = { ...req, prevScopeState: state };
  const replay = await processRequestTurn(retry);
  assert.equal(replay.outcome, 'fast_path_replay');
  assert.deepEqual(replay.messages, r.messages);
  const cont = { role: 'user', content: CONTINUE_SENTINEL };
  const continued = await processRequestTurn({ ...retry, currRawMessages: [...retry.currRawMessages, cont] });
  assert.equal(continued.nextScopeState, state);
  assert.equal(continued.outcome, 'continue_transient');
  const redo = structuredClone(retry);
  redo.currRawMessages.at(-1).content += ' again';
  const reroll = await processRequestTurn(redo);
  assert.deepEqual(reroll.nextScopeState.carriedChapterMemos, state.carriedChapterMemos);
  assert.equal(reroll.messages.at(-1).content, redo.currRawMessages.at(-1).content);
  for (const id of state.carriedChapterMemos) {
    for (const action of ['edit', 'delete', 'disable', 'missing']) {
      const bad = structuredClone(retry);
      const meta = bad.chatMeta;
      if (action === 'edit') meta.chatIdToHash.set(id, hashText('edited'));
      if (action === 'delete') meta.allChatIds.delete(id);
      if (action === 'disable') meta.disabledChatIds.add(id);
      if (action === 'missing') meta.chatIdToHash.delete(id);
      const stale = await processRequestTurn(bad);
      assert.equal(stale.nextScopeState.historyCutoff, null);
      assert.deepEqual(stale.nextScopeState.carriedChapterMemos, []);
      assert.deepEqual(stale.messages, bad.currRawMessages);
      bad.currRawMessages.push(cont);
      assert.deepEqual((await processRequestTurn(bad)).messages, bad.currRawMessages);
    }
  }
  const failed = {
    ...req,
    currRawMessages: [{ role: 'system', content: 'new rules' }, ...req.currRawMessages.slice(1)],
    evaluateJevFn: async () => ({ ok: false, reason: 'http_error', callCount: 1 }),
  };
  const fallback = await processRequestTurn(failed);
  assert.equal(fallback.outcome, 'fail_open');
  assert.deepEqual(fallback.messages, failed.currRawMessages);
  const recovered = await processRequestTurn({ ...failed, prevScopeState: fallback.nextScopeState });
  assert.equal(recovered.reason, 'history_cutoff');
  assert.deepEqual(recovered.nextScopeState.historyCutoff, cut.historyCutoff);

  const chat = { id: 'mixed', message: [] };
  const ctrl = createJevcacheController({
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getChatFromIndex: async () => chat,
  }, { nowFn: () => 10000 });
  t.after(() => ctrl.disposeTelemetry());
  await ctrl.saveSettings(req.settings);
  await ctrl.saveApiKey('sk-or-v1-test');
  const send = (raw) => ctrl.handleBeforeRequest(raw, 'model');
  for (const args of [mixedTurn(12), mixedTurn(13), req]) {
    chat.message = [...args.chatMessageIds].map((chatId) => ({
      chatId, role: chatId.startsWith('u') ? 'user' : 'char', data: chatId,
    }));
    await send(args.currRawMessages);
  }
  assert.deepEqual(await send(req.currRawMessages), r.messages);
  assert.equal((await ctrl.getStats()).totalRequests, 3);
  chat.message.find((m) => m.chatId === 'u13').data += ' change';
  assert.deepEqual(await send(req.currRawMessages), req.currRawMessages);
  assert.equal((await ctrl.getStats()).totalRequests, 4);
});

function partialTurn(last, prev, pin = false, toggle = '') {
  const args = mixedTurn(last, prev);
  let n = 0;
  for (const m of args.currRawMessages.slice(2, -1)) {
    if (m.role === 'user' && (Number(m.memo.slice(1)) % 2 === 1) !== (m.memo === toggle)) continue;
    n += 1;
    m.content = '<' + n + '>' + m.content + '</' + n + '>';
  }
  if (pin) {
    args.currRawMessages.splice(2, 0, { role: 'user', memo: 'intro', content: 'welcome' });
    args.chatMessageIds.add('intro');
    args.chatMeta.chatIdToHash.set('intro', hashText('welcome'));
  }
  return args;
}

test('v0.6.15: partial user tags preserve verified openings through rollover', () => {
  for (const pin of [false, true]) {
    let prev;
    for (let last = 12; last <= 22; last++) {
      const args = partialTurn(last, prev, pin);
      const v = mixedView(args);
      if (prev) {
        const first = last < 22 ? 10 : 19;
        assert.deepEqual(v.state.historyCutoff, { key: 'id:u' + first, pinned: +pin, mixed: 'all' });
        if (pin) assert.deepEqual(v.clean[2], args.currRawMessages[2]);
        assert.equal(v.clean[2 + pin].memo, 'u' + first);
        assert.ok(v.clean[3 + pin].content.startsWith(first === 10 ? '<15>' : '<28>'));
        if (last === 13) assert.deepEqual(v.cutoffDiag.proj.plainUsers, [6 + pin, 6 + pin]);
      }
      prev = { ...v.state, lastRawMessages: v.clean, lastRawHash: rawMessagesHash(args.currRawMessages) };
    }
  }
});

test('v0.6.15: reject changed sources, malformed tags and overlap tag switches', async () => {
  const base = (await processRequestTurn(partialTurn(12, null, true))).nextScopeState;
  for (const [last, toggle] of [[13, 'u2'], [14, 'u3']]) {
    assert.equal(mixedView(partialTurn(last, base, true, toggle)).cutoffDiag.proj.stop, 'tag_state');
  }
  const bad = partialTurn(13, base, true);
  bad.currRawMessages.find((m) => m.memo === 'u11').content = '<01>bad';
  assert.equal(mixedView(bad).cutoffDiag.proj.stop, 'open');
  const cut = (await processRequestTurn(partialTurn(13, base, true))).nextScopeState;
  for (const id of ['intro', 'u11']) {
    const retry = partialTurn(13, cut, true);
    retry.chatMeta.chatIdToHash.set(id, hashText('edited'));
    assert.equal(mixedView(retry).state.historyCutoff, null);
  }
  const changed = partialTurn(14, cut, true);
  changed.currRawMessages[2].cachePoint = true;
  assert.equal(mixedView(changed).cutoffDiag.proj.stop, 'pinned');
});

function budgetView(args) {
  const { currRawMessages: raw, prevScopeState, chatMessageIds, chatMeta, hostContextBudget, settings } = args;
  return projectHistory(
    raw,
    raw,
    prevScopeState,
    chatMessageIds,
    chatMeta,
    hostContextBudget,
    true,
    rawMessagesHash(raw),
    true,
    settings?.historyCutoffMinKeepMessages,
    settings?.maxDeltaTokens ?? DEFAULT_SETTINGS.maxDeltaTokens
  );
}

function cardTurn(last = 8, pairs = last) {
  const args = mixedTurn(last, null, 'plain', pairs);
  args.hostContextBudget = 170_000;
  const raw = args.currRawMessages;
  raw[0] = { role: 'system', content: '가'.repeat(72_200) };
  raw.splice(4, 0, { role: 'user', content: '나'.repeat(157_500) }); // 105k tokens
  return args;
}

async function advanceCard(delta) {
  const { nextScopeState: prev } = await processRequestTurn(cardTurn(20));
  assert.equal(prev.historyCutoff.key, 'id:u17');
  const args = cardTurn(24);
  args.prevScopeState = { ...prev, historyTokenDelta: delta };
  return budgetView(args);
}

test('P1-1: count only new savings and keep the existing anchor', async () => {
  const v = await advanceCard(0);
  assert.equal(v.sourceTokens, 161_789);
  assert.equal(v.cutoffDiag.stop, 'low_saving');
  assert.equal(v.state.historyCutoff.key, 'id:u17');
  assert.equal(v.removedCount, 32);
  assert.equal(v.changed, false);
});

test('P1-2: projected 171189 advances the anchor despite saving only 4324 tokens', async () => {
  const v = await advanceCard(9400);
  assert.equal(v.state.historyCutoff.key, 'id:u21');
  assert.equal(v.removedCount, 40);
  assert.equal(161_789 - v.sourceTokens, 4324);
});

test('P1-3: a real slide still cuts with a dominant inline card', async () => {
  const base = await processRequestTurn(cardTurn());
  assert.equal(base.nextScopeState.historyCutoff, null);
  const r = await processRequestTurn({ ...cardTurn(9, 8), prevScopeState: base.nextScopeState });
  assert.equal(r.reason, 'history_cutoff');
  assert.equal(r.diag.cutoffDiag.shift, 2);
  assert.equal(r.diag.historyCutoffRemoved, 8);
});

test('P1-4: pre-chat and post-chat cards allow proactive cutoff', () => {
  for (const side of ['unshift', 'push']) {
    const args = cardTurn();
    const raw = args.currRawMessages;
    raw[side](...raw.splice(4, 1));
    assert.equal(budgetView(args).state.historyCutoff.key, 'id:u5');
  }
});

test('P1-5: replacing the inline card still rebases at changeRatio 0.85', async () => {
  const start = cardTurn(7);
  const raw = start.currRawMessages;
  const other = raw.reduce((n, m) => n + m.content.length, 0) - raw[4].content.length;
  raw[4].content = '다'.repeat(185_300 - other);
  const next = cardTurn();
  next.currRawMessages[4].content = '나'.repeat(185_300 * 0.85);
  next.prevScopeState = (await processRequestTurn(start)).nextScopeState;
  const r = await processRequestTurn(next);
  assert.equal(r.outcome, 'auto_rebase');
  assert.equal(r.reason, 'change_ratio_exceeded');
  assert.equal(r.diffSummary.changeRatio, 0.85);
});

function shortTurn(last, prev, pairs = 4) {
  const args = mixedTurn(last, prev, 'plain', pairs);
  args.hostContextBudget = pairs * 1100;
  return args;
}

async function observeTwo(pairs = 4) {
  let prev;
  for (let i = 0; i <= 2; i++) {
    const r = await processRequestTurn(shortTurn(pairs + i, prev, pairs));
    prev = r.nextScopeState;
    assert.equal(prev.historyCutoff, null);
    assert.equal(prev.shortSlides, i || undefined);
    if (i) {
      const d = r.diag.cutoffDiag;
      assert.deepEqual([d.shape, d.run, d.shift, d.stop], [4, pairs * 2, 2, 'short_run']);
    }
  }
  return prev;
}

async function checkRollover(pairs, removed) {
  let prev = await observeTwo(pairs);
  for (const [i, n] of removed.entries()) {
    const r = await processRequestTurn(shortTurn(pairs + 3 + i, prev, pairs));
    const state = r.nextScopeState;
    assert.equal(state.shortSlides, 3);
    assert.equal(state.historyCutoff.mixed, 'plain');
    assert.equal(r.diag.historyCutoffRemoved ?? 0, n);
    const renewed = n === removed[0];
    assert.equal(r.reason, renewed ? 'history_cutoff' : 'exact_prefix_match');
    assert.equal(state.historyCutoff.key !== prev.historyCutoff?.key, renewed);
    if (renewed) {
      assert.equal(r.diag?.cutoffDiag?.stop, 'activated');
      assert.equal(r.diag?.cutoffDiag?.cfgMinKeep, 8);
      assert.equal(r.diag?.cutoffDiag?.minKeep, 4);
    }
    prev = state;
  }
}

test('P2-1: eight messages activate on slide three and roll over', () => checkRollover(4, [4, 2, 0, 4]));
test('P2-2: ten messages activate on slide three and roll over', () => checkRollover(5, [6, 4, 2, 0, 6]));

test('P2-3: Group A trims twelve at 93% and grows without activation', async () => {
  let prev = (await processRequestTurn(mixedTurn(9, null, 'plain', 9))).nextScopeState;
  for (let pairs = 4; pairs <= 6; pairs++) {
    const args = shortTurn(pairs + 6, prev, pairs);
    args.hostContextBudget = 4673; // 4346 tokens after the batch trim
    const r = await processRequestTurn(args);
    assert.equal(r.diag.frontTrimmed, pairs === 4 ? 12 : 0);
    prev = r.nextScopeState;
    assert.equal(prev.historyCutoff, null);
    assert.ok(!('shortSlides' in prev));
  }
});

test('P2-4: a seven-message shift explicitly clears two observations', async () => {
  const args = shortTurn(10, await observeTwo(5), 5);
  args.currRawMessages.splice(PRE_CHAT.length, 1);
  const r = await processRequestTurn(args);
  assert.equal(r.diag.frontTrimmed, 7);
  assert.equal(r.nextScopeState.historyCutoff, null);
  assert.equal(r.nextScopeState.shortSlides, 0);
});

test('P2-5: identical retries preserve the count and rerolls cannot advance it', async () => {
  let prev = await observeTwo();
  for (let i = 0; i < 3; i++) {
    const r = await processRequestTurn(shortTurn(6, prev));
    assert.equal(r.outcome, 'fast_path_replay');
    prev = r.nextScopeState;
    assert.equal(prev.shortSlides, 2);
  }
  for (let i = 0; i < 3; i++) {
    const args = shortTurn(6, prev);
    args.currRawMessages.at(-1).content += ' edit ' + i;
    prev = (await processRequestTurn(args)).nextScopeState;
    assert.equal(prev.historyCutoff, null);
    assert.equal(prev.shortSlides, 0);
  }
});

test('P2-6: changed or missing DB hashes block activation and release an active anchor', async () => {
  const seen = await observeTwo();
  const active = (await processRequestTurn(shortTurn(7, seen))).nextScopeState;
  assert.ok(active.historyCutoff);
  for (const [last, prev] of [[7, seen], [8, active]]) {
    for (const missing of [false, true]) {
      const args = shortTurn(last, prev);
      if (missing) delete args.chatMeta.chatIdToHash;
      else args.chatMeta.chatIdToHash.set(args.currRawMessages.at(-4).memo, hashText('edited'));
      const v = budgetView(args);
      assert.equal(v.state.historyCutoff, null);
      assert.equal(v.state.shortSlides, 0);
      assert.deepEqual(v.clean, args.currRawMessages);
    }
  }
});

test('P2-7: growth and sub-4k histories stay uncut', async () => {
  let prev;
  for (let pairs = 3; pairs <= 5; pairs++) {
    prev = (await processRequestTurn(shortTurn(pairs, prev, pairs))).nextScopeState;
    assert.equal(prev.historyCutoff, null);
    assert.ok(!('shortSlides' in prev));
  }

  // The same 3718-token window is below 90% at 4400 and eligible for observation at 3800.
  for (const budget of [4400, 3800]) {
    let state;
    for (let last = 4; last <= 7; last++) {
      const args = shortTurn(last, state);
      args.hostContextBudget = budget;
      for (const m of args.currRawMessages) {
        if (m.role === 'assistant') m.content = m.content.slice(0, 3500);
      }
      const r = await processRequestTurn(args);
      state = r.nextScopeState;
      assert.equal(state.historyCutoff, null);
      if (budget === 4400) assert.ok(!('shortSlides' in state));
      else if (last === 7) assert.equal(r.diag.cutoffDiag.stop, 'small_history');
    }
  }
});

test('v0.7.0-B2: debug cutoffDiag exposes boundary and token metrics for both activated and low_saving', async () => {
  const { nextScopeState: prev } = await processRequestTurn({
    ...cardTurn(20),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true },
  });
  assert.equal(prev.historyCutoff.key, 'id:u17');

  // low_saving case (debugLogging: true)
  const lowArgs = {
    ...cardTurn(24),
    prevScopeState: { ...prev, historyTokenDelta: 0 },
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true },
  };
  const lowRes = await processRequestTurn(lowArgs);
  assert.equal(lowRes.diag.cutoffDiag.stop, 'low_saving');
  assert.equal(lowRes.diag.cutoffDiag.slide, false);
  for (const field of ['from', 'cut', 'rawSize', 'projected', 'retainedTokens', 'dropTokens']) {
    assert.equal(typeof lowRes.diag.cutoffDiag[field], 'number', `missing numeric ${field} on low_saving`);
  }
  assert.ok(lowRes.diag.cutoffDiag.cut > lowRes.diag.cutoffDiag.from);
  assert.ok(lowRes.diag.cutoffDiag.dropTokens > 0);
  assert.ok(lowRes.diag.cutoffDiag.retainedTokens > 0);

  // activated case (non-slide proactive activation with debugLogging: true)
  const actRes = await processRequestTurn({
    ...cardTurn(24),
    prevScopeState: { ...prev, historyTokenDelta: 9400 },
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true },
  });
  assert.equal(actRes.reason, 'history_cutoff');
  assert.equal(actRes.diag.cutoffDiag.stop, 'activated');
  assert.equal(actRes.diag.cutoffDiag.slide, false);
  for (const field of ['from', 'cut', 'rawSize', 'projected', 'retainedTokens', 'dropTokens']) {
    assert.equal(typeof actRes.diag.cutoffDiag[field], 'number', `missing numeric ${field} on activated`);
  }
  assert.equal(actRes.diag.cutoffDiag.projected, 171_189);
  assert.ok(actRes.diag.cutoffDiag.cut > actRes.diag.cutoffDiag.from);

  // activated slide case (projected is null when slide === true)
  const slideBase = await processRequestTurn({
    ...cardTurn(),
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true },
  });
  const slideRes = await processRequestTurn({
    ...cardTurn(9, 8),
    prevScopeState: slideBase.nextScopeState,
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true },
  });
  assert.equal(slideRes.diag.cutoffDiag.stop, 'activated');
  assert.equal(slideRes.diag.cutoffDiag.slide, true);
  assert.equal(slideRes.diag.cutoffDiag.projected, null);

  // debugLogging: false hides cutoffDiag for activated
  const quietRes = await processRequestTurn({
    ...cardTurn(24),
    prevScopeState: { ...prev, historyTokenDelta: 9400 },
    settings: { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: false },
  });
  assert.equal(quietRes.diag?.cutoffDiag, undefined);
});

test('v0.7.4-P3b: history_cutoff release preserves cutoffDiag under debugLogging', async () => {
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true };
  const active = await processRequestTurn({ ...cardTurn(20), settings });
  assert.equal(active.nextScopeState.historyCutoff.key, 'id:u17');

  // Replace the sliding run with non-overlapping messages to trigger cutoff release.
  const replacementBlock = makeSystemizedBlock(10, { repeatedUser: false });
  const released = await processRequestTurn({
    scopeKey: 'card-cutoff',
    currRawMessages: [
      ...PRE_CHAT,
      ...replacementBlock,
      { role: 'user', memo: 'u_new', content: 'fresh topic' },
    ],
    prevScopeState: active.nextScopeState,
    chatMessageIds: new Set(['u_new']),
    chatMeta: { storeMessageCount: 21 },
    settings,
    apiKey: 'sk-or-v1-test',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 30_000,
  });
  assert.equal(released.outcome, 'auto_rebase');
  assert.equal(released.reason, 'history_cutoff');
  assert.equal(released.nextScopeState.historyCutoff, null);
  assert.equal(released.diag.historyCutoffActive, undefined);
  assert.ok(released.diag.cutoffDiag, 'cutoff release must preserve cutoffDiag under debugLogging');
  assert.equal(typeof released.diag.cutoffDiag.stop, 'string');
});

test('v0.7.4-P3c: stale global budget reactive-only latch reports cutoffDiag.stop as reactive_only', async () => {
  const block = makeSystemizedBlock(20, { repeatedUser: true });
  for (let i = 1; i < block.length; i += 2) {
    block[i].content = `assistant: ${makeHeavyReply(i, 900)}`;
  }
  const active = { role: 'system', content: 'user: 이어서 계속', removable: true };
  const raw0 = [...PRE_CHAT, ...block.slice(0, 20), active];
  const settings = { ...DEFAULT_SETTINGS, dynamicLorebookIsolation: false, debugLogging: true };
  const tok0 = historyTokens(raw0);
  const staleBudget = Math.floor(tok0 / 1.35);

  const view = projectHistory(
    raw0,
    raw0,
    null,
    new Set(),
    { storeMessageCount: 21 },
    staleBudget,
    true,
    rawMessagesHash(raw0),
    true
  );
  assert.equal(view.state.historyBudgetReactiveOnly, true);
  assert.equal(view.cutoffDiag?.stop, 'reactive_only');

  const res = await processRequestTurn({
    scopeKey: 'v074-p3c-reactive-only',
    currRawMessages: raw0,
    prevScopeState: null,
    hostContextBudget: staleBudget,
    chatMessageIds: new Set(),
    chatMeta: { storeMessageCount: 21 },
    settings,
    apiKey: 'sk-or-v1-test1234',
    evaluateJevFn: async () => {
      throw new Error('unexpected Jev call');
    },
    nowMs: 1000,
  });
  assert.equal(res.nextScopeState.historyBudgetReactiveOnly, true);
  assert.equal(res.nextScopeState.historyCutoff, null);
  assert.equal(res.diag.historyBudgetReactiveOnly, true);
});

test('v0.7.9: historyCutoffMinKeepMessages defaults to 8, normalizes safely, controls retention, guards shortProbe, and scales chapters', async () => {
  // 1) normalizeSettings clamping & blank/invalid fallback
  assert.equal(HISTORY_CUTOFF_MIN_KEEP_MESSAGES, 8);
  assert.equal(HISTORY_CUTOFF_MIN_KEEP_MIN, 6);
  assert.equal(HISTORY_CUTOFF_MIN_KEEP_MAX, 100);
  assert.equal(DEFAULT_SETTINGS.historyCutoffMinKeepMessages, 8);
  assert.equal(normalizeSettings({}).historyCutoffMinKeepMessages, 8);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: null }).historyCutoffMinKeepMessages, 8);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: '' }).historyCutoffMinKeepMessages, 8);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: Number.NaN }).historyCutoffMinKeepMessages, 8);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: 1 }).historyCutoffMinKeepMessages, 6);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: 5 }).historyCutoffMinKeepMessages, 6);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: 150 }).historyCutoffMinKeepMessages, 100);
  assert.equal(normalizeSettings({ historyCutoffMinKeepMessages: 14.8 }).historyCutoffMinKeepMessages, 14);

  // 2) Custom higher minKeep (20) on an 80-message sliding window (where 20% = 16) retains 20 messages
  const block80 = makeSystemizedBlock(50, { repeatedUser: true });
  const activeSys = { role: 'system', content: 'user: 이어서 계속', removable: true };
  const raw0 = [...PRE_CHAT, ...block80.slice(0, 80), activeSys];
  const raw1 = [...PRE_CHAT, ...block80.slice(2, 82), activeSys];
  const prev80 = { lastRawMessages: raw0, lastRawHash: rawMessagesHash(raw0), lastStoreMessageCount: 81 };
  const vDefault = projectHistory(raw1, raw1, prev80, new Set(), { storeMessageCount: 83 }, 270_000, true, rawMessagesHash(raw1), true);
  const vCustom20 = projectHistory(raw1, raw1, prev80, new Set(), { storeMessageCount: 83 }, 270_000, true, rawMessagesHash(raw1), true, 20);
  const retainedDefault = 80 - vDefault.removedCount;
  const retainedCustom20 = 80 - vCustom20.removedCount;
  assert.ok(vCustom20.state.historyCutoff?.key, 'custom minKeep=20 must activate a cutoff anchor');
  assert.ok(vCustom20.removedCount > 0, 'custom minKeep=20 must drop past messages');
  assert.ok(retainedDefault >= 8 && retainedDefault < 20, `expected default retained < 20, got ${retainedDefault}`);
  assert.equal(retainedCustom20, 20, `expected custom minKeep=20 to retain 20, got ${retainedCustom20}`);
  assert.ok(vCustom20.removedCount < vDefault.removedCount);
  assert.equal(vDefault.cutoffDiag?.stop, 'activated');
  assert.equal(vDefault.cutoffDiag?.cfgMinKeep, 8);
  assert.equal(vDefault.cutoffDiag?.minKeep, 8);
  assert.equal(vCustom20.cutoffDiag?.stop, 'activated');
  assert.equal(vCustom20.cutoffDiag?.cfgMinKeep, 20);
  assert.equal(vCustom20.cutoffDiag?.minKeep, 20);

  // 3) Custom minimum minKeep (6) on a 10-message sliding run (>= 8000 tokens) activates immediately without shortProbe; direct lower value (2) clamps to 6
  const heavyBlock = makeSystemizedBlock(10, { repeatedUser: false, withUuid: true });
  for (let i = 1; i < heavyBlock.length; i += 2) {
    heavyBlock[i].content = makeHeavyReply(i, 1200);
  }
  const ids10 = new Set([...heavyBlock.map((m) => m.memo), 'u_act0', 'u_act1']);
  const meta10 = { allChatIds: ids10, disabledChatIds: new Set(), storeMessageCount: ids10.size };
  const r10_0 = [...PRE_CHAT, ...heavyBlock.slice(0, 10), { role: 'user', memo: 'u_act0', removable: true, content: 'go0' }];
  const r10_1 = [...PRE_CHAT, ...heavyBlock.slice(2, 12), { role: 'user', memo: 'u_act1', removable: true, content: 'go1' }];
  const vLow6 = projectHistory(
    r10_1,
    r10_1,
    { lastRawMessages: r10_0, lastRawHash: rawMessagesHash(r10_0), lastStoreMessageCount: 11 },
    ids10,
    meta10,
    270_000,
    true,
    rawMessagesHash(r10_1),
    true,
    6
  );
  assert.ok(vLow6.state.historyCutoff?.key, 'minKeep=6 must activate immediately on 10-msg slide');
  assert.equal(10 - vLow6.removedCount, 6, 'minKeep=6 must retain 6 past messages');
  const vLow2 = projectHistory(
    r10_1,
    r10_1,
    { lastRawMessages: r10_0, lastRawHash: rawMessagesHash(r10_0), lastStoreMessageCount: 11 },
    ids10,
    meta10,
    270_000,
    true,
    rawMessagesHash(r10_1),
    true,
    2
  );
  assert.ok(vLow2.state.historyCutoff?.key, 'clamped minKeep=2 -> 6 must activate immediately on 10-msg slide');
  assert.equal(10 - vLow2.removedCount, 6, 'direct minKeep=2 must clamp safely to 6');
  assert.equal(vLow2.cutoffDiag?.stop, 'activated');
  assert.equal(vLow2.cutoffDiag?.cfgMinKeep, 6);
  assert.equal(vLow2.cutoffDiag?.minKeep, 6);

  // 4) Custom higher minKeep (12) on a 10-message 3-slide shortTurn window is NOT overridden down to 4 by shortProbe
  let prevShort;
  for (let i = 0; i <= 3; i += 1) {
    const args = shortTurn(5 + i, prevShort, 5);
    args.settings = { ...args.settings, historyCutoffMinKeepMessages: 12 };
    const r = await processRequestTurn(args);
    prevShort = r.nextScopeState;
    assert.equal(prevShort.historyCutoff, null, `slide ${i}: minKeep=12 must not be overridden by shortProbe`);
  }

  // 5) Assistant-only chapter preset scales proportionally (half of baseMinKeep)
  const preCh = [{ role: 'system', content: 'Chapter preset rules.' }];
  const mkAsst = (n) => ({
    role: 'assistant',
    memo: `ch${n}`,
    removable: true,
    content: `Chapter ${n}: ${'narrative text '.repeat(260)}`,
  });
  const mkUser = (n) => ({ role: 'user', memo: `cu${n}`, removable: true, content: `Continue ${n}` });
  const chIds = new Set([...Array.from({ length: 14 }, (_, i) => `ch${i + 1}`), 'cu0', 'cu1']);
  const chMeta = { allChatIds: chIds, disabledChatIds: new Set(), storeMessageCount: chIds.size };
  const ch0 = [...preCh, ...Array.from({ length: 12 }, (_, i) => mkAsst(i + 1)), mkUser(0)];
  const ch1 = [...preCh, ...Array.from({ length: 12 }, (_, i) => mkAsst(i + 2)), mkUser(1)];
  const chPrev = { lastRawMessages: ch0, lastRawHash: rawMessagesHash(ch0), detectedPostCount: 0, historyCutoff: null };
  const vCh6 = projectHistory(ch1, ch1, chPrev, chIds, chMeta, 270_000, true, rawMessagesHash(ch1), true, 6);
  const vChDefault = projectHistory(ch1, ch1, chPrev, chIds, chMeta, 270_000, true, rawMessagesHash(ch1), true, 8);
  const vCh12 = projectHistory(ch1, ch1, chPrev, chIds, chMeta, 270_000, true, rawMessagesHash(ch1), true, 12);
  assert.equal(vCh6.state.historyCutoff?.chapters, true);
  assert.equal(12 - vCh6.removedCount, 3, 'min 6 must keep 3 chapters');
  assert.equal(vChDefault.state.historyCutoff?.chapters, true);
  assert.equal(12 - vChDefault.removedCount, 4, 'default 8 must keep 4 chapters');
  assert.equal(vCh12.state.historyCutoff?.chapters, true);
  assert.ok(12 - vCh12.removedCount >= 6, `custom 12 must keep >= 6 chapters, got ${12 - vCh12.removedCount}`);
  assert.equal(vCh6.cutoffDiag?.cfgMinKeep, 6);
  assert.equal(vCh6.cutoffDiag?.minKeep, 3);
  assert.equal(vChDefault.cutoffDiag?.cfgMinKeep, 8);
  assert.equal(vChDefault.cutoffDiag?.minKeep, 4);
  assert.equal(vCh12.cutoffDiag?.cfgMinKeep, 12);
  assert.equal(vCh12.cutoffDiag?.minKeep, 6);

  // 6) DB-backed mixed lifecycle at minimum 6: activation, identical retry, 1-pair aging, hold, and rollover without insufficient_exact
  const mixedMin6Turn = (last, prevScopeState, agedTailMemos = [], nowMs = 1_000) => {
    const count = 5;
    const chat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
      content: i % 2 ? ('private reply ' + i).padEnd(7000, 'x') : 'ask ' + i,
    }));
    const ids = new Set(chat.map((m) => m.memo));
    const agedSet = new Set(agedTailMemos);
    const chatIdToHash = new Map(chat.map((m) => [m.memo, hashText(m.content)]));
    const raw = chat.slice(-count * 2 - 1).map((m) => (
      agedSet.has(m.memo) ? { ...m, content: `${m.content} aged` } : { ...m }
    ));
    return {
      scopeKey: 'v079-mixed-min6',
      currRawMessages: [...PRE_CHAT, ...raw],
      prevScopeState,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash,
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        historyCutoffMinKeepMessages: 6,
      },
      apiKey: 'test',
      hostContextBudget: 270_000,
      nowMs,
    };
  };

  const t0 = await processRequestTurn(mixedMin6Turn(5, null, [], 1_000));
  assert.equal(t0.nextScopeState.historyCutoff, null);

  const t1 = await processRequestTurn(mixedMin6Turn(6, t0.nextScopeState, [], 100_000));
  assert.deepEqual(t1.nextScopeState.historyCutoff, { key: 'id:u4', pinned: 0, mixed: 'plain' });
  assert.equal(t1.diag.historyCutoffRemoved, 4);
  assert.equal(t1.nextScopeState.lastRawMessages.length, 9);
  assert.equal(t1.diag?.cutoffDiag?.cfgMinKeep, 6);
  assert.equal(t1.diag?.cutoffDiag?.minKeep, 6);

  const t2 = await processRequestTurn(mixedMin6Turn(6, t1.nextScopeState, [], 200_000));
  assert.equal(t2.outcome, 'fast_path_replay');
  assert.equal(t2.reason, 'identical_request_replay');
  assert.equal(t2.prefixPreserved, true);
  assert.deepEqual(t2.nextScopeState.historyCutoff, { key: 'id:u4', pinned: 0, mixed: 'plain' });
  assert.notEqual(t2.diag?.cutoffDiag?.proj?.stop, 'insufficient_exact');

  const t3 = await processRequestTurn(mixedMin6Turn(7, t2.nextScopeState, ['u6', 'a6'], 300_000));
  assert.deepEqual(t3.nextScopeState.historyCutoff, { key: 'id:u4', pinned: 0, mixed: 'plain' });
  assert.deepEqual([...t3.nextScopeState.carriedChapterMemos].sort(), ['a6', 'u6']);
  assert.notEqual(t3.diag?.cutoffDiag?.proj?.stop, 'insufficient_exact');
  assert.notEqual(t3.outcome, 'auto_rebase');

  const t4 = await processRequestTurn(mixedMin6Turn(8, t3.nextScopeState, ['u6', 'a6'], 400_000));
  assert.deepEqual(t4.nextScopeState.historyCutoff, { key: 'id:u4', pinned: 0, mixed: 'plain' });
  assert.notEqual(t4.diag?.cutoffDiag?.proj?.stop, 'insufficient_exact');

  const t5 = await processRequestTurn(mixedMin6Turn(9, t4.nextScopeState, ['u6', 'a6'], 500_000));
  assert.deepEqual(t5.nextScopeState.historyCutoff, { key: 'id:u7', pinned: 0, mixed: 'plain' });
  assert.deepEqual(t5.nextScopeState.carriedChapterMemos, []);
  assert.equal(t5.nextScopeState.lastRawMessages.length, 9);
  assert.notEqual(t5.diag?.cutoffDiag?.stop, 'projection_failed');
  assert.notEqual(t5.diag?.cutoffDiag?.proj?.stop, 'insufficient_exact');

  // 7) Two-pair rendering aging (4 verified changes) at minKeep=6 raises effective floor to 8 without continuous rebasing
  const mockAgingJev = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'relocate_to_tail',
      actionConfidence: 0.94,
      boundaryLevel: h.candidates[0]?.level || 'L4_message',
      boundaryConfidence: 0.9,
      sourceCategory: 'status_tracker',
      sourceConfidence: 0.95,
      contradictionProb: 0.25,
      strongOverrideWarning: false,
      severeContradiction: false,
      priorityScore: 1.8,
    })),
    resolvedModel: 'typesafe/jev-1.14-test',
    usage: { inputTokens: 600, outputTokens: 40, costUsd: 0.0000252 },
    latencyMs: 120,
    callCount: 1,
  });
  const twoPairAgingTurn = (scopeKey, last, prevScopeState, pairs, size, nowMs) => {
    const chat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
      content: i % 2 ? ('private reply ' + i).padEnd(size, 'x') : 'ask ' + i,
    }));
    const ids = new Set(chat.map((m) => m.memo));
    const chatIdToHash = new Map(chat.map((m) => [m.memo, hashText(m.content)]));
    const raw = chat.slice(-pairs * 2 - 1).map((m) => ({ ...m }));
    const hist = raw.slice(0, -1);
    for (const m of hist.slice(-2)) m.content = `[Last turn] ${m.content}`;
    for (const m of hist.slice(-4, -2)) m.content = `[Previous turn] ${m.content}`;
    return {
      scopeKey,
      currRawMessages: [...PRE_CHAT, ...raw],
      prevScopeState,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash,
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        historyCutoffMinKeepMessages: 6,
      },
      apiKey: 'test',
      hostContextBudget: 270_000,
      nowMs,
      evaluateJevFn: mockAgingJev,
    };
  };

  // 7a) 16-message sliding window: Slide 1 retains 8 with carryKeep=8, Slides 2..5 hold same anchor (only 1 auto_rebase total)
  let prev16 = null;
  let slide1Key = null;
  let rebases16 = 0;
  for (let i = 0; i <= 5; i += 1) {
    const r = await processRequestTurn(twoPairAgingTurn('v079-two-pair-16', 8 + i, prev16, 8, 4100, 1_000 + i * 60_000));
    prev16 = r.nextScopeState;
    if (r.outcome === 'auto_rebase') rebases16 += 1;
    if (i === 0) {
      assert.equal(prev16.historyCutoff, null);
    } else if (i === 1) {
      assert.equal(r.outcome, 'auto_rebase');
      assert.equal(prev16.historyCutoff?.carryKeep, 8);
      assert.equal(r.diag.historyCutoffRemoved, 8);
      assert.equal(prev16.lastRawMessages.length, 11);
      assert.equal(r.diag?.cutoffDiag?.cfgMinKeep, 6);
      assert.equal(r.diag?.cutoffDiag?.minKeep, 8);
      slide1Key = prev16.historyCutoff.key;
    } else {
      assert.equal(prev16.historyCutoff?.key, slide1Key, `slide ${i}: anchor must hold across two-pair aging`);
      assert.notEqual(r.outcome, 'auto_rebase', `slide ${i}: must not rebase`);
      assert.notEqual(r.diag?.cutoffDiag?.proj?.stop, 'insufficient_exact');
    }
  }
  assert.equal(rebases16, 1, '16-msg two-pair aging at minKeep=6 must rebase only once across Slides 1..5');

  // 7b) 10-message sliding window: avoids cutting to 6 when 4 messages age (short_run)
  const s0 = await processRequestTurn(twoPairAgingTurn('v079-two-pair-10', 5, null, 5, 7000, 1_000));
  assert.equal(s0.nextScopeState.historyCutoff, null);
  const s1 = await processRequestTurn(twoPairAgingTurn('v079-two-pair-10', 6, s0.nextScopeState, 5, 7000, 61_000));
  assert.equal(s1.nextScopeState.historyCutoff, null);
  assert.equal(s1.diag.cutoffDiag?.stop, 'short_run');
});

test('v0.7.13-P1-2: large-turn 10-message sliding window enters shortProbe at 70-90% budget and survives transient null budget', async () => {
  const buildLargeTurn = (last, prevScopeState, budget) => {
    const count = 5; // 10 history messages (+ active user = 11)
    const chat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
      content: i % 2 ? (`large reply ${i} `).padEnd(52_000, 'x') : `ask ${i}`,
    }));
    const ids = new Set(chat.map((m) => m.memo));
    const raw = chat.slice(-count * 2 - 1);
    return {
      scopeKey: 'v0713-shortprobe-large',
      currRawMessages: [...PRE_CHAT, ...raw],
      prevScopeState,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
      },
      apiKey: 'test',
      hostContextBudget: budget,
    };
  };

  // ~69k estimated tokens vs 90k budget (~76.7%) with ~13.7k max pair -> enters shortProbe
  const t0 = await processRequestTurn(buildLargeTurn(5, null, 90_000));
  assert.equal(t0.nextScopeState.historyCutoff, null);

  const t1 = await processRequestTurn(buildLargeTurn(6, t0.nextScopeState, 90_000));
  assert.equal(t1.nextScopeState.historyCutoff, null);
  assert.equal(t1.nextScopeState.shortSlides, 1);
  assert.equal(t1.diag.cutoffDiag?.stop, 'short_run');

  // Transient null budget falls back to prev.historyBudgetKey (90_000) without dropping shortSlides.
  const t2 = await processRequestTurn(buildLargeTurn(7, t1.nextScopeState, null));
  assert.equal(t2.nextScopeState.historyCutoff, null);
  assert.equal(t2.nextScopeState.shortSlides, 2);
  assert.equal(t2.diag.cutoffDiag?.stop, 'short_run');

  const t3 = await processRequestTurn(buildLargeTurn(8, t2.nextScopeState, 90_000));
  assert.equal(t3.outcome, 'auto_rebase');
  assert.equal(t3.reason, 'history_cutoff');
  assert.equal(t3.nextScopeState.shortSlides, 3);
  assert.ok(t3.nextScopeState.historyCutoff?.key);
  assert.equal(t3.diag.cutoffDiag?.stop, 'activated');
});

test('v0.7.16: active mixed cutoff survives DB-less greeting re-entering dropped prefix (shape 12)', async () => {
  const mockJev = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'ignore_noise',
      actionConfidence: 0.95,
      boundaryLevel: 'L4_message',
      boundaryConfidence: 0.9,
      sourceCategory: 'other',
      sourceConfidence: 0.9,
      contradictionProb: 0.1,
      priorityScore: 0.5,
    })),
    resolvedModel: 'typesafe/jev-test',
    usage: { inputTokens: 100, outputTokens: 10, costUsd: 0 },
    latencyMs: 5,
    callCount: 1,
  });
  const makeDbTurn = (last, count, prevScopeState, extraPrefix = [], opts = {}) => {
    const chat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
      content: i % 2 ? ('private reply ' + i).padEnd(4100, 'x') : 'ask ' + i,
    }));
    const ids = new Set(chat.map((m) => m.memo));
    const slice = chat.slice(-count * 2 - 1);
    const raw = slice.map((m, i) => {
      if (i === slice.length - 1 || !opts.mode || opts.mode === 'plain') return { ...m };
      if (opts.mode === 'assistant' && m.role !== 'assistant') return { ...m };
      const n = 1 + (i >> 1);
      return { ...m, content: `<${n}>${m.content}</${n}>` };
    });
    return {
      scopeKey: opts.scopeKey || 'v0716-greeting-reentry',
      currRawMessages: [...PRE_CHAT, ...extraPrefix, ...raw],
      prevScopeState,
      chatMessageIds: new Set(ids),
      chatMeta: {
        allChatIds: new Set(ids),
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        historyCutoffMinKeepMessages: 14,
      },
      apiKey: 'test',
      hostContextBudget: 126_000,
      evaluateJevFn: mockJev,
    };
  };

  // End-to-end mixed: 'plain' reproducing reporter attempts 18 -> 21 -> 22 -> 23
  const t0 = await processRequestTurn(makeDbTurn(14, 14, null));
  assert.equal(t0.nextScopeState.historyCutoff, null);
  // Slide window forward so mixed: 'plain' activates (like attempt 18)
  const t1 = await processRequestTurn(makeDbTurn(16, 14, t0.nextScopeState));
  assert.equal(t1.outcome, 'auto_rebase');
  assert.equal(t1.reason, 'history_cutoff');
  assert.equal(t1.nextScopeState.historyCutoff?.mixed, 'plain');
  const anchorKey = t1.nextScopeState.historyCutoff.key;
  const frozenPre = t1.nextScopeState.frozenPreChat;

  // Next turn grows normally (like attempt 21)
  const t2 = await processRequestTurn(makeDbTurn(17, 15, t1.nextScopeState));
  assert.equal(t2.nextScopeState.historyCutoff?.key, anchorKey);
  assert.notEqual(t2.outcome, 'auto_rebase');

  // Transient maxContext expansion re-admits [Start a new chat] + DB-less greeting (shape: 12, like attempt 22)
  const greeting = { role: 'assistant', removable: true, content: 'Opening greeting scene without DB memo.' };
  const newChatMarker = { role: 'system', content: '[Start a new chat]' };
  const t3Args = makeDbTurn(18, 16, t2.nextScopeState, [newChatMarker, greeting]);
  const t3View = projectHistory(
    t3Args.currRawMessages,
    t3Args.currRawMessages,
    t2.nextScopeState,
    t3Args.chatMessageIds,
    t3Args.chatMeta,
    t3Args.hostContextBudget,
    true,
    rawMessagesHash(t3Args.currRawMessages),
    true,
    14
  );
  assert.equal(t3View.cutoffDiag?.shape, 12);
  assert.notEqual(t3View.cutoffDiag?.stop, 'projection_failed');
  assert.deepEqual(t3View.state.historyCutoff, t2.nextScopeState.historyCutoff);
  assert.equal(t3View.changed, false);
  assert.ok(!t3View.clean.some((m) => m.content === greeting.content));

  const t3 = await processRequestTurn(t3Args);
  assert.notEqual(t3.outcome, 'auto_rebase', 'DB-less greeting in dropped prefix must NOT cause auto_rebase');
  assert.equal(t3.nextScopeState.historyCutoff?.key, anchorKey);
  assert.deepEqual(t3.nextScopeState.frozenPreChat, frozenPre);

  // Subsequent turn when greeting exits again (like attempt 23) — no cascade rebase!
  const t4 = await processRequestTurn(makeDbTurn(19, 17, t3.nextScopeState));
  assert.notEqual(t4.outcome, 'auto_rebase', 'turn after greeting exit must NOT cascade-rebase');
  assert.equal(t4.nextScopeState.historyCutoff?.key, anchorKey);

  // User-role DB-less greeting in mixed: 'plain' also survives cleanly
  const userGreetingArgs = makeDbTurn(18, 16, t2.nextScopeState, [
    newChatMarker,
    { role: 'user', removable: true, content: 'User opening card without DB memo.' },
  ]);
  const ugView = mixedView(userGreetingArgs);
  assert.equal(ugView.cutoffDiag?.shape, 12);
  assert.notEqual(ugView.cutoffDiag?.stop, 'projection_failed');
  assert.deepEqual(ugView.state.historyCutoff, t2.nextScopeState.historyCutoff);

  // Negative safety checks on t3Args:
  // 1) Missing DB memo inside KEPT history (pos >= found) MUST still fail
  const badKept = makeDbTurn(18, 16, t2.nextScopeState);
  const keptMemo = badKept.currRawMessages[badKept.currRawMessages.length - 5].memo;
  badKept.chatMeta.allChatIds.delete(keptMemo);
  const badKeptView = mixedView(badKept);
  assert.equal(badKeptView.cutoffDiag?.shape, 12);
  assert.equal(badKeptView.state.historyCutoff, null);
  assert.equal(badKeptView.cutoffDiag?.stop, 'projection_failed');

  // 2) Previously DB-backed message (in chapterSourceHashes) deleted from DB even at pos < found MUST still fail
  const badDeleted = makeDbTurn(18, 16, t2.nextScopeState);
  const droppedMemo = badDeleted.currRawMessages[PRE_CHAT.length].memo;
  assert.ok(t2.nextScopeState.chapterSourceHashes?.[droppedMemo], 'dropped memo should be in prior chapterSourceHashes');
  badDeleted.chatMeta.allChatIds.delete(droppedMemo);
  const badDeletedView = mixedView(badDeleted);
  assert.equal(badDeletedView.cutoffDiag?.shape, 12);
  assert.equal(badDeletedView.state.historyCutoff, null);
  assert.equal(badDeletedView.cutoffDiag?.stop, 'projection_failed');

  // 3) Missing DB memo inside pinned opening (pos < pinned) MUST still fail
  const pinnedPrev = structuredClone(t2.nextScopeState);
  pinnedPrev.historyCutoff = { ...pinnedPrev.historyCutoff, pinned: 1 };
  const badPinned = makeDbTurn(18, 16, pinnedPrev, [greeting]);
  const badPinnedView = mixedView(badPinned);
  assert.equal(badPinnedView.state.historyCutoff, null);
  assert.equal(badPinnedView.cutoffDiag?.stop, 'projection_failed');

  // 4) Non-plain mode ('assistant'): plain DB-less greeting accepted, numbered DB-less greeting rejected
  const a0 = await processRequestTurn(makeDbTurn(14, 14, null, [], { mode: 'assistant', scopeKey: 'v0716-asst-greeting' }));
  const a1 = await processRequestTurn(makeDbTurn(16, 14, a0.nextScopeState, [], { mode: 'assistant', scopeKey: 'v0716-asst-greeting' }));
  assert.equal(a1.nextScopeState.historyCutoff?.mixed, 'assistant');
  const a2Ok = mixedView(makeDbTurn(17, 15, a1.nextScopeState, [greeting], { mode: 'assistant', scopeKey: 'v0716-asst-greeting' }));
  assert.equal(a2Ok.cutoffDiag?.shape, 12);
  assert.notEqual(a2Ok.cutoffDiag?.stop, 'projection_failed');
  assert.deepEqual(a2Ok.state.historyCutoff, a1.nextScopeState.historyCutoff);

  const a2Num = mixedView(
    makeDbTurn(17, 15, a1.nextScopeState, [{ role: 'assistant', removable: true, content: '<1>numbered greeting</1>' }], {
      mode: 'assistant',
      scopeKey: 'v0716-asst-greeting',
    })
  );
  assert.equal(a2Num.state.historyCutoff, null);
  assert.equal(a2Num.cutoffDiag?.stop, 'projection_failed');

  // 5) Pure chapters mode (assistant-only numbered turns): plain DB-less assistant greeting re-entering < found survives
  const makeChaptersTurn = (last, count, prevScopeState, extraPrefix = []) => {
    const msgs = Array.from({ length: last }, (_, i) => ({
      role: 'assistant',
      memo: 'ch' + (i + 1),
      content: `<${i + 1}>` + ('chapter body ' + i).padEnd(4100, 'x') + `</${i + 1}>`,
    }));
    const active = { role: 'user', memo: 'u-act-' + last, content: 'continue' };
    const all = [...msgs, active];
    const ids = new Set(all.map((m) => m.memo));
    const slice = msgs.slice(-count);
    return {
      scopeKey: 'v0716-chapters-greeting',
      currRawMessages: [...PRE_CHAT, ...extraPrefix, ...slice, active],
      prevScopeState,
      chatMessageIds: new Set(ids),
      chatMeta: {
        allChatIds: new Set(ids),
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(all.map((m) => [m.memo, hashText(m.content)])),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        historyCutoffMinKeepMessages: 10,
      },
      apiKey: 'test',
      hostContextBudget: 120_000,
    };
  };
  const ch0 = await processRequestTurn(makeChaptersTurn(10, 10, null));
  const ch1 = await processRequestTurn(makeChaptersTurn(12, 10, ch0.nextScopeState));
  assert.equal(ch1.nextScopeState.historyCutoff?.chapters, true);
  const ch2View = mixedView(makeChaptersTurn(13, 11, ch1.nextScopeState, [greeting]));
  assert.notEqual(ch2View.cutoffDiag?.stop, 'projection_failed');
  assert.notEqual(ch2View.cutoffDiag?.stop, 'shape_changed');
  assert.deepEqual(ch2View.state.historyCutoff, ch1.nextScopeState.historyCutoff);
  assert.ok(!ch2View.clean.some((m) => m.content === greeting.content));
});

test('v0.7.16-B1/M1: greeting re-entry rejects deleted retained memo-only history and survives pure-chapter reroll/retry', async () => {
  const mockJev = async ({ hunks }) => ({
    ok: true,
    decisions: hunks.map((h) => ({
      hunkId: h.id,
      action: 'ignore_noise',
      actionConfidence: 0.95,
      boundaryLevel: 'L4_message',
      boundaryConfidence: 0.9,
      sourceCategory: 'other',
      sourceConfidence: 0.9,
      contradictionProb: 0.1,
      priorityScore: 0.5,
    })),
    resolvedModel: 'typesafe/jev-test',
    usage: { inputTokens: 100, outputTokens: 10, costUsd: 0 },
    latencyMs: 5,
    callCount: 1,
  });
  const greeting = { role: 'assistant', removable: true, content: 'Opening greeting scene.' };
  const newChatMarker = { role: 'system', content: '[Start a new chat]', memo: 'NewChat' };

  // B1: live-DB deletion removes message from currRawMessages, chatMessageIds, AND allChatIds
  const makeLiveDbTurn = (last, count, prevScopeState, opts = {}) => {
    const allChat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
      content: i % 2 ? ('private reply ' + i).padEnd(4100, 'x') : `secret ask ${1 + (i >> 1)}`,
    })).filter((m) => m.memo !== opts.deletedMemo);
    const ids = new Set(allChat.map((m) => m.memo));
    const slice = allChat.slice(-count * 2 - 1);
    const extra = opts.greet ? [newChatMarker, greeting] : [];
    return {
      scopeKey: 'v0716-b1-live-delete',
      currRawMessages: [...PRE_CHAT, ...extra, ...slice],
      prevScopeState,
      chatMessageIds: new Set(ids),
      chatMeta: {
        allChatIds: new Set(ids),
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(allChat.map((m) => [m.memo, hashText(m.content)])),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        historyCutoffMinKeepMessages: 14,
      },
      apiKey: 'test',
      hostContextBudget: 126_000,
      evaluateJevFn: opts.evaluateJevFn || mockJev,
    };
  };

  const b0 = await processRequestTurn(makeLiveDbTurn(14, 14, null));
  const b1 = await processRequestTurn(makeLiveDbTurn(16, 14, b0.nextScopeState));
  const b2 = await processRequestTurn(makeLiveDbTurn(17, 15, b1.nextScopeState));
  assert.equal(b2.nextScopeState.historyCutoff?.mixed, 'plain');
  assert.ok(b2.nextScopeState.lastRawMessages.some((m) => m.memo === 'u12'));

  // Deleting retained memo-only `u12` when greeting returns MUST reject & rebase (no leak to Jev or main prompt)
  const jevHunks = [];
  const delReq = makeLiveDbTurn(18, 18, b2.nextScopeState, {
    deletedMemo: 'u12',
    greet: true,
    evaluateJevFn: async (args) => {
      jevHunks.push(...(args.hunks || []));
      return mockJev(args);
    },
  });
  const delView = projectHistory(
    delReq.currRawMessages,
    delReq.currRawMessages,
    b2.nextScopeState,
    delReq.chatMessageIds,
    delReq.chatMeta,
    delReq.hostContextBudget,
    true,
    rawMessagesHash(delReq.currRawMessages),
    true,
    14
  );
  assert.equal(delView.state.historyCutoff, null);
  assert.equal(delView.cutoffDiag?.proj?.stop, 'missing');

  const delRes = await processRequestTurn(delReq);
  assert.equal(delRes.outcome, 'auto_rebase');
  assert.equal(delRes.reason, 'history_cutoff');
  assert.ok(!delRes.messages.some((m) => m.memo === 'u12' || String(m.content || '').includes('secret ask 12')));
  assert.ok(!JSON.stringify(jevHunks).includes('secret ask 12'));

  // Deleting already-discarded pre-cutoff `u4` (not in b2.lastRawMessages) when greeting returns MUST keep cutoff
  assert.ok(!b2.nextScopeState.lastRawMessages.some((m) => m.memo === 'u4'));
  const oldDelReq = makeLiveDbTurn(18, 18, b2.nextScopeState, { deletedMemo: 'u4', greet: true });
  const oldDelRes = await processRequestTurn(oldDelReq);
  assert.notEqual(oldDelRes.outcome, 'auto_rebase');
  assert.equal(oldDelRes.nextScopeState.historyCutoff?.key, b2.nextScopeState.historyCutoff?.key);

  // M1: pure window-relative numbered chapters + returning plain greeting + zero-offset reroll/retry
  const numberedChapters = (last, count, prevScopeState, greet = false, revise = '') => {
    const db = [];
    const raw = [PRE_CHAT[0]];
    if (greet) raw.push(newChatMarker, greeting);
    for (let j = 1; j <= last; j++) {
      const u = { role: 'user', memo: 'cu' + j, content: 'Chapter ' + j, removable: true };
      const a = { role: 'assistant', memo: 'ca' + j, content: ('chapter ' + j).padEnd(4100, 'x'), removable: true };
      const n = j - last + count;
      db.push(u, a);
      if (n > 0) raw.push({ ...a, content: `<${n}>${a.content}</${n}>` });
    }
    const active = { role: 'user', memo: 'cu' + (last + 1), removable: true, content: 'continue ' + last + revise };
    db.push(active);
    raw.push(active);
    const ids = new Set(db.map((m) => m.memo));
    return {
      scopeKey: 'v0716-m1-chapters-reroll',
      currRawMessages: raw,
      prevScopeState,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToHash: new Map(db.map((m) => [m.memo, hashText(m.content)])),
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        historyCutoffMinKeepMessages: 10,
      },
      apiKey: 'test',
      hostContextBudget: 120_000,
      evaluateJevFn: mockJev,
    };
  };

  let prev = null;
  let rerollOut = null;
  const seq = [
    [12, 12, false, ''],
    [13, 12, false, ''],
    [13, 13, true, ' revised'],
    [13, 13, true, ' revised'],
    [14, 14, true, ''],
    [14, 14, true, ''],
    [14, 14, true, ' rev2'],
  ];
  for (let i = 0; i < seq.length; i++) {
    const [last, count, greet, revise] = seq[i];
    const req = numberedChapters(last, count, prev, greet, revise);
    const res = await processRequestTurn({ ...req, nowMs: 100_000 + i * 60_000 });
    assert.ok(res.outcome);
    assert.notEqual(res.outcome, 'fail_open');
    assert.notEqual(res.reason, 'shifted_post_invalidated');
    assert.equal(res.nextScopeState.detectedPostCount || 0, 0);
    if (i === 2) rerollOut = res.messages;
    if (i === 3) {
      assert.notEqual(res.outcome, 'auto_rebase');
      assert.deepEqual(res.messages, rerollOut);
      assert.equal(res.nextScopeState.historyCutoff?.chapters, true);
    }
    prev = res.nextScopeState;
  }
  assert.equal(prev.historyCutoff?.chapters, true);

  // M2: controller-level check (60s gap > 30s recent cache) for pure chapters AND mixed plain
  // across none, DEPTH_ONE_MEMORY, and two trailing post-chat cards, with tail opt off & on.
  const makeCtrl = async (minKeep, tailOptimizationEnabled = false) => {
    let clock = 100_000;
    const chat = { id: 'm2-room', message: [] };
    const ctrl = createJevcacheController(
      {
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getChatFromIndex: async () => chat,
      },
      {
        nowFn: () => clock,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                h0_action: { type: 'choice', choice: 'ignore_keep_frozen', confidence: 0.94 },
                h0_boundary: { type: 'choice', choice: 'L4_message', confidence: 0.94 },
                h0_source: { type: 'choice', choice: 'other_dynamic', confidence: 0.95 },
                h0_contradiction: { type: 'noul', noul: 0.1 },
                h0_priority: { type: 'score', score: 0.5 },
              },
              model: 'typesafe/jev-test',
              usage: { input_tokens: 50, output_tokens: 5, cost: 0 },
            }),
        }),
      }
    );
    await ctrl.saveSettings({
      ...DEFAULT_SETTINGS,
      dynamicLorebookIsolation: false,
      serverCacheTelemetry: false,
      tailOptimizationEnabled,
      historyCutoffMinKeepMessages: minKeep,
    });
    await ctrl.saveApiKey('test');
    const send = async (raw, dbRows) => {
      clock += 60_000;
      chat.message = dbRows.map((m) => ({
        chatId: m.memo,
        role: m.role === 'assistant' ? 'char' : 'user',
        data: m.content,
      }));
      const out = await ctrl.handleBeforeRequest(raw, 'model');
      return { out, log: (await ctrl.getLogs())[0] };
    };
    return { ctrl, send };
  };

  const chDb = (last, revise = '') => {
    const db = [];
    for (let j = 1; j <= last; j++) {
      db.push(
        { role: 'user', memo: 'cu' + j, content: 'Chapter ' + j },
        { role: 'assistant', memo: 'ca' + j, content: ('chapter ' + j).padEnd(4100, 'x') }
      );
    }
    db.push({ role: 'user', memo: 'cu' + (last + 1), content: 'continue ' + last + revise });
    return db;
  };
  const mkRawAndDb = (last, count, greet, revise = '') => {
    const db = makeLiveDbTurn(last, last, null).currRawMessages.slice(PRE_CHAT.length);
    db.at(-1).content += revise;
    const allNoMarker = makeLiveDbTurn(last, count, null, { greet }).currRawMessages;
    const raw = [PRE_CHAT[0], ...allNoMarker.slice(PRE_CHAT.length)];
    raw.at(-1).content += revise;
    return { raw, db };
  };
  const postSys = { role: 'system', content: '[OOC] Preserve continuity and stay in character.' };
  const postAsst = { role: 'assistant', content: '[OOC] Respond in character.' };
  const preMemCard = { role: 'system', content: '[Memory] Amane remembers the events in the old lighthouse.' };
  const variants = [
    ['none', () => {}],
    ['depth1', (raw) => raw.splice(-1, 0, DEPTH_ONE_MEMORY)],
    ['postPair', (raw) => raw.push(postSys, postAsst)],
    ['preMemOnReroll', (raw, stepIdx) => { if (stepIdx >= 2) raw.splice(1, 0, preMemCard); }],
    ['preMemAfterMarker', (raw, stepIdx) => {
      if (stepIdx >= 2) {
        const mIdx = raw.findIndex((m) => m.memo === 'NewChat');
        raw.splice(mIdx >= 0 ? mIdx + 1 : 1, 0, preMemCard);
      }
    }],
  ];

  for (const tailOpt of [false, true]) {
    for (const [label, mutate] of variants) {
      // Pure chapters via controller
      const chCtrl = await makeCtrl(10, tailOpt);
      try {
        const chStep = (last, count, greet, revise = '', stepIdx = 0) => {
          const raw = numberedChapters(last, count, null, greet, revise).currRawMessages;
          mutate(raw, stepIdx);
          return { raw, db: chDb(last, revise) };
        };
        const s0 = chStep(12, 12, false, '', 0);
        await chCtrl.send(s0.raw, s0.db);
        const s1 = chStep(13, 12, false, '', 1);
        const ch1Res = await chCtrl.send(s1.raw, s1.db);
        assert.equal(ch1Res.log.details.reason, 'history_cutoff', `chapter/${label}/${tailOpt} step 1`);
        const s2 = chStep(13, 13, true, ' revised', 2);
        const ch2Res = await chCtrl.send(s2.raw, s2.db);
        assert.notEqual(ch2Res.log.details.reason, 'post_chat_only_change', `chapter/${label}/${tailOpt} step 2`);
        assert.equal(ch2Res.log.details.diag?.shiftedPost || 0, 0, `chapter/${label}/${tailOpt} shiftedPost`);
        const s3 = chStep(13, 13, true, ' revised', 3);
        const ch3Res = await chCtrl.send(s3.raw, s3.db);
        assert.notEqual(ch3Res.log.event, 'request.auto_rebase', `chapter/${label}/${tailOpt} step 3`);
        assert.deepEqual(ch3Res.out, ch2Res.out, `chapter/${label}/${tailOpt} retry equality`);
        assert.equal(ch3Res.log.event, 'request.fast_path_replay', `chapter/${label}/${tailOpt} replay`);
        const s4 = chStep(14, 14, true, '', 4);
        const ch4Res = await chCtrl.send(s4.raw, s4.db);
        assert.notEqual(ch4Res.log.details.reason, 'shifted_post_invalidated', `chapter/${label}/${tailOpt} step 4`);
        assert.equal(ch4Res.log.details.diag?.historyCutoffActive, true, `chapter/${label}/${tailOpt} cutoff active`);
      } finally {
        chCtrl.ctrl.disposeTelemetry();
      }

      // Mixed plain via controller
      const mxCtrl = await makeCtrl(8, tailOpt);
      try {
        const mxStep = (last, count, greet, revise = '', stepIdx = 0) => {
          const step = mkRawAndDb(last, count, greet, revise);
          mutate(step.raw, stepIdx);
          return step;
        };
        const m0 = mxStep(14, 14, false, '', 0);
        await mxCtrl.send(m0.raw, m0.db);
        const m1 = mxStep(16, 14, false, '', 1);
        const m1Res = await mxCtrl.send(m1.raw, m1.db);
        assert.equal(m1Res.log.details.reason, 'history_cutoff', `plain/${label}/${tailOpt} step 1`);
        const m2 = mxStep(16, 16, true, ' revised', 2);
        const m2Res = await mxCtrl.send(m2.raw, m2.db);
        assert.notEqual(m2Res.log.details.reason, 'post_chat_only_change', `plain/${label}/${tailOpt} step 2`);
        assert.equal(m2Res.log.details.diag?.shiftedPost || 0, 0, `plain/${label}/${tailOpt} shiftedPost`);
        const m3 = mxStep(16, 16, true, ' revised', 3);
        const m3Res = await mxCtrl.send(m3.raw, m3.db);
        assert.notEqual(m3Res.log.event, 'request.auto_rebase', `plain/${label}/${tailOpt} step 3`);
        assert.deepEqual(m3Res.out, m2Res.out, `plain/${label}/${tailOpt} retry equality`);
        assert.equal(m3Res.log.event, 'request.fast_path_replay', `plain/${label}/${tailOpt} replay`);
        const m4 = mxStep(17, 17, true, '', 4);
        const m4Res = await mxCtrl.send(m4.raw, m4.db);
        assert.notEqual(m4Res.log.details.reason, 'shifted_post_invalidated', `plain/${label}/${tailOpt} step 4`);
        assert.equal(m4Res.log.details.diag?.historyCutoffActive, true, `plain/${label}/${tailOpt} cutoff active`);
      } finally {
        mxCtrl.ctrl.disposeTelemetry();
      }
    }
  }
});

test('v0.7.20-F1A/F1B/F4/D5: retained_slide preserves equivalent anchor, clears invalidated chapters, supports mixed reroll carry, counts F4 overhead once, and emits budget_not_reached diag', async () => {
  const pre = [{ role: 'system', content: 'World rules '.repeat(240) }];
  const mkPair = (n, bodyLen = 4000) => [
    { role: 'user', memo: `u${n}`, content: `ask ${n}` },
    { role: 'assistant', memo: `a${n}`, content: (`reply ${n} `).padEnd(bodyLen, 'x') },
  ];

  // 1) F1-A: host slide into short_run (run=8) retains equivalent anchor (changed: false, transition: 'retained_slide')
  const makeMixedMsgs = (startTurn, endTurn, bodyLen = 4000) => {
    const msgs = [...pre];
    for (let t = startTurn; t <= endTurn; t++) msgs.push(...mkPair(t, bodyLen));
    msgs.push({ role: 'user', memo: `u${endTurn + 1}`, content: 'active question' });
    return msgs;
  };
  const allMeta = (allMsgs) => {
    const ids = new Set(allMsgs.map((m) => m.memo).filter(Boolean));
    return {
      ids,
      meta: {
        allChatIds: ids,
        disabledChatIds: new Set(),
        storeMessageCount: ids.size,
        chatIdToHash: new Map(allMsgs.filter((m) => m.memo).map((m) => [m.memo, hashText(m.content)])),
      },
    };
  };
  const prevRaw = makeMixedMsgs(1, 6, 4000);
  const currRawShort = makeMixedMsgs(4, 7, 4000); // 8 history msgs (u4..a7), shift=2
  const agedCurr = structuredClone(currRawShort);
  agedCurr[1].content += ' aged';
  const prevMeta = allMeta(prevRaw);
  const currMeta = allMeta([...currRawShort, ...prevRaw]); // keep prevRaw DB hash for u4 (render-aged, DB unchanged)
  const prevMixedState = {
    lastRawMessages: prevRaw,
    lastRawHash: rawMessagesHash(prevRaw),
    lastStoreMessageCount: prevMeta.meta.storeMessageCount,
    historyCutoff: { key: 'id:u1', pinned: 0, mixed: 'plain' },
    chapterSourceHashes: Object.fromEntries(prevMeta.meta.chatIdToHash.entries()),
    carriedChapterMemos: [],
  };
  const slideRet = projectHistory(agedCurr, agedCurr, prevMixedState, currMeta.ids, currMeta.meta, 50_000, true, rawMessagesHash(agedCurr), true, 8);
  assert.equal(slideRet.changed, false);
  assert.equal(slideRet.cutoffDiag?.stop, 'short_run');
  assert.equal(slideRet.cutoffDiag?.transition, 'retained_slide');
  assert.equal(slideRet.state.historyCutoff?.key, 'id:u4');
  assert.equal(slideRet.state.historyCutoff?.mixed, 'plain');
  assert.deepEqual(slideRet.state.carriedChapterMemos, ['u4']);
  assert.equal(slideRet.clean[1].content, prevRaw[7].content, 'retained_slide must keep carried projected text');

  // 2) F1-A: small_history on plain slide also retains equivalent anchor, advancing shortSlides until 3rd slide
  const smallPrevRaw = makeMixedMsgs(1, 8, 900);
  const smallCurrRaw = makeMixedMsgs(4, 9, 900); // run=12, shift=2, total < 8000 -> small_history
  const smallMeta = allMeta([...smallPrevRaw, ...smallCurrRaw]);
  const smallPrevState = {
    lastRawMessages: smallPrevRaw,
    lastRawHash: rawMessagesHash(smallPrevRaw),
    lastStoreMessageCount: smallMeta.meta.storeMessageCount,
    historyCutoff: { key: 'id:u1', pinned: 0 },
  };
  const smallRet = projectHistory(smallCurrRaw, smallCurrRaw, smallPrevState, smallMeta.ids, smallMeta.meta, 200_000, true, rawMessagesHash(smallCurrRaw), true, 8);
  assert.equal(smallRet.changed, false);
  assert.equal(smallRet.cutoffDiag?.stop, 'small_history');
  assert.equal(smallRet.cutoffDiag?.transition, 'retained_slide');
  assert.equal(smallRet.state.historyCutoff?.key, 'id:u4');

  // 3) F1-A: shortProbe progression under retained_slide advances shortSlides 1 -> 2 -> 3
  const sp0 = makeMixedMsgs(1, 5, 52_000);
  const sp1 = makeMixedMsgs(2, 6, 52_000);
  const sp2 = makeMixedMsgs(3, 7, 52_000);
  const sp3 = makeMixedMsgs(4, 8, 52_000);
  const spMeta = allMeta([...sp0, ...sp1, ...sp2, ...sp3]);
  const spState0 = {
    lastRawMessages: sp0,
    lastRawHash: rawMessagesHash(sp0),
    lastStoreMessageCount: 11,
    historyCutoff: { key: 'id:u1', pinned: 0, mixed: 'plain' },
    chapterSourceHashes: Object.fromEntries(spMeta.meta.chatIdToHash.entries()),
  };
  const s1 = projectHistory(sp1, sp1, spState0, spMeta.ids, { ...spMeta.meta, storeMessageCount: 13 }, 90_000, true, rawMessagesHash(sp1), true, 8);
  assert.equal(s1.changed, false);
  assert.equal(s1.cutoffDiag?.transition, 'retained_slide');
  assert.equal(s1.state.shortSlides, 1);
  const s2 = projectHistory(sp2, sp2, { ...spState0, ...s1.state, lastRawMessages: sp1, lastRawHash: rawMessagesHash(sp1), lastStoreMessageCount: 13 }, spMeta.ids, { ...spMeta.meta, storeMessageCount: 15 }, 90_000, true, rawMessagesHash(sp2), true, 8);
  assert.equal(s2.changed, false);
  assert.equal(s2.cutoffDiag?.transition, 'retained_slide');
  assert.equal(s2.state.shortSlides, 2);
  const s3 = projectHistory(sp3, sp3, { ...spState0, ...s2.state, lastRawMessages: sp2, lastRawHash: rawMessagesHash(sp2), lastStoreMessageCount: 15 }, spMeta.ids, { ...spMeta.meta, storeMessageCount: 17 }, 90_000, true, rawMessagesHash(sp3), true, 8);
  assert.equal(s3.cutoffDiag?.stop, 'activated');
  assert.equal(s3.cutoffDiag?.transition, 'advanced');
  assert.equal(s3.state.shortSlides, 3);

  // 4) F1-A M3 safety guard: old.chapters with deleted or disabled chapter MUST still clear!
  const mkCh = (start) => [
    { role: 'system', content: 'World rules' },
    ...Array.from({ length: 9 }, (_, i) => ({
      role: 'assistant',
      memo: `ch${start + i}`,
      removable: true,
      content: `Chapter ${start + i}`,
    })),
    { role: 'user', memo: `cu${start}`, content: `Continue ${start}`, removable: true },
  ];
  const chPrev = mkCh(1);
  const chCurr = mkCh(2);
  const chPrevState = {
    lastRawMessages: chPrev,
    lastStoreMessageCount: 10,
    historyCutoff: { key: 'id:ch1', pinned: 0, chapters: true },
    chapterSourceHashes: Object.fromEntries(chPrev.slice(1, -1).map((m) => [m.memo, hashText(m.content)])),
  };
  for (const mode of ['missing', 'disabled']) {
    const chIds = new Set([...chPrev, ...chCurr].map((m) => m.memo).filter(Boolean));
    if (mode === 'missing') chIds.delete('ch1');
    const chMeta = {
      allChatIds: chIds,
      disabledChatIds: new Set(mode === 'disabled' ? ['ch1'] : []),
      storeMessageCount: chIds.size,
      chatIdToHash: new Map([...chPrev, ...chCurr].filter((m) => chIds.has(m.memo)).map((m) => [m.memo, hashText(m.content)])),
    };
    const cleared = projectHistory(chCurr, chCurr, chPrevState, chIds, chMeta, 270_000, true, 'ch-h1', true);
    assert.equal(cleared.changed, true, `old.chapters ${mode} must clear`);
    assert.equal(cleared.state.historyCutoff, null, `old.chapters ${mode} anchor must be null`);
    assert.equal(cleared.cutoffDiag?.transition, 'cleared', `old.chapters ${mode} transition`);
    assert.equal(cleared.cutoffDiag?.proj?.stop, mode);
  }

  // 5) F1-B: active mixed cutoff reroll aging carry allowed only on matching activeId and no store growth
  const rerollBase = makeMixedMsgs(1, 7, 4000);
  const rerollCurr = structuredClone(rerollBase);
  rerollCurr[rerollCurr.length - 2].content += ' render-aged'; // assistant before active user
  const rerollMeta = allMeta(rerollBase);
  const rerollPrev = {
    lastRawMessages: rerollBase,
    lastRawHash: rawMessagesHash(rerollBase),
    lastActiveUserId: 'u8',
    lastStoreMessageCount: rerollMeta.meta.storeMessageCount,
    historyCutoff: { key: 'id:u1', pinned: 0, mixed: 'plain' },
    chapterSourceHashes: Object.fromEntries(rerollMeta.meta.chatIdToHash.entries()),
    carriedChapterMemos: [],
  };
  const rrAllowed = projectHistory(rerollCurr, rerollCurr, rerollPrev, rerollMeta.ids, rerollMeta.meta, 200_000, true, rawMessagesHash(rerollCurr), true, 8);
  assert.equal(rrAllowed.changed, false);
  assert.equal(rrAllowed.cutoffDiag?.stop, 'reroll');
  assert.equal(rrAllowed.state.historyCutoff?.key, 'id:u1');
  assert.deepEqual(rrAllowed.state.carriedChapterMemos, ['a7']);

  const rrDiffUser = structuredClone(rerollCurr);
  rrDiffUser.at(-1).memo = 'u9';
  const rrDiffMeta = allMeta([...rerollBase, rrDiffUser.at(-1)]);
  const rrDiffRes = projectHistory(rrDiffUser, rrDiffUser, rerollPrev, rrDiffMeta.ids, { ...rrDiffMeta.meta, storeMessageCount: rerollMeta.meta.storeMessageCount }, 200_000, true, rawMessagesHash(rrDiffUser), true, 8);
  assert.equal(rrDiffRes.state.historyCutoff, null, 'replaced active user must NOT use reroll carry');
  assert.equal(rrDiffRes.cutoffDiag?.proj?.stop, 'reroll');

  const rrGrew = projectHistory(rerollCurr, rerollCurr, rerollPrev, rerollMeta.ids, { ...rerollMeta.meta, storeMessageCount: rerollMeta.meta.storeMessageCount + 2 }, 200_000, true, rawMessagesHash(rerollCurr), true, 8);
  assert.equal(rrGrew.state.historyCutoff, null, 'positive store growth must NOT use reroll carry');
  assert.equal(rrGrew.cutoffDiag?.proj?.stop, 'reroll');

  // 6) F4: shortProbe counts positive historyTokenDelta once (no 1.15x multiplier on overhead)
  const f4Prev = makeMixedMsgs(1, 5, 10_000);
  const f4Curr = makeMixedMsgs(2, 6, 10_000);
  const f4Meta = allMeta([...f4Prev, ...f4Curr]);
  const f4Below = projectHistory(
    f4Curr,
    f4Curr,
    {
      lastRawMessages: f4Prev,
      lastRawHash: rawMessagesHash(f4Prev),
      lastStoreMessageCount: 11,
      chapterSourceHashes: Object.fromEntries(f4Meta.meta.chatIdToHash.entries()),
      historyTokenDelta: 2900,
    },
    f4Meta.ids,
    { ...f4Meta.meta, storeMessageCount: 13 },
    24_000,
    true,
    rawMessagesHash(f4Curr),
    true,
    8
  );
  assert.equal(f4Below.state.shortSlides, undefined, '2900 overhead must stay below 90% boundary');
  const f4Res = projectHistory(
    f4Curr,
    f4Curr,
    {
      lastRawMessages: f4Prev,
      lastRawHash: rawMessagesHash(f4Prev),
      lastStoreMessageCount: 11,
      chapterSourceHashes: Object.fromEntries(f4Meta.meta.chatIdToHash.entries()),
      historyTokenDelta: 3000,
    },
    f4Meta.ids,
    { ...f4Meta.meta, storeMessageCount: 13 },
    24_000,
    true,
    rawMessagesHash(f4Curr),
    true,
    8
  );
  assert.equal(f4Res.state.shortSlides, 1, '3000 overhead must cross 90% boundary');

  // 7) D5: budget_not_reached emits rawSize, projected, overhead under debugLogging
  const d5Prev = makeMixedMsgs(1, 8, 2000);
  const d5Curr = makeMixedMsgs(1, 9, 2000);
  const d5Meta = allMeta(d5Curr);
  const d5Res = projectHistory(
    d5Curr,
    d5Curr,
    {
      lastRawMessages: d5Prev,
      lastRawHash: rawMessagesHash(d5Prev),
      lastStoreMessageCount: 17,
      historyTokenDelta: 4321,
      historyCutoff: { key: 'id:u1', pinned: 0 },
    },
    d5Meta.ids,
    d5Meta.meta,
    300_000,
    true,
    rawMessagesHash(d5Curr),
    true,
    8
  );
  assert.equal(d5Res.cutoffDiag?.stop, 'budget_not_reached');
  assert.equal(d5Res.cutoffDiag?.overhead, 4321);
  assert.equal(typeof d5Res.cutoffDiag?.rawSize, 'number');
  assert.equal(d5Res.cutoffDiag?.projected, d5Res.sourceTokens + 4321);

  // 8) D5: null host budget MUST NOT emit budget_not_reached
  const d5NoBudget = projectHistory(
    d5Curr,
    d5Curr,
    {
      lastRawMessages: d5Prev,
      lastRawHash: rawMessagesHash(d5Prev),
      lastStoreMessageCount: 17,
      historyCutoff: { key: 'id:u1', pinned: 0 },
    },
    d5Meta.ids,
    d5Meta.meta,
    null,
    true,
    rawMessagesHash(d5Curr),
    true,
    8
  );
  assert.notEqual(d5NoBudget.cutoffDiag?.stop, 'budget_not_reached');
  assert.equal(d5NoBudget.cutoffDiag?.stop, undefined);
  const d5NullProc = await processRequestTurn({
    scopeKey: 'v0720-no-budget',
    currRawMessages: makeMixedMsgs(1, 8, 500),
    prevScopeState: null,
    chatMessageIds: allMeta(makeMixedMsgs(1, 8, 500)).ids,
    chatMeta: allMeta(makeMixedMsgs(1, 8, 500)).meta,
    settings: { ...DEFAULT_SETTINGS, debugLogging: true, dynamicLorebookIsolation: false, tailOptimizationEnabled: false },
    hostContextBudget: null,
    apiKey: 'test',
    nowMs: 1000,
  });
  assert.equal(d5NullProc.diag?.cutoffDiag?.stop, undefined);
});

test('v0.7.20-F1A: invalidated old.chapters clear immediately on large sliding window instead of reactivating', async () => {
  const mk = (last, prev, mode = '', len = 9, pad = 6000) => {
    const chat = Array.from({ length: last * 2 + 1 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
      removable: true,
      content: i % 2 ? ('Chapter ' + (1 + (i >> 1))).padEnd(pad, 'x') : 'Next ' + i,
    }));
    const raw = [...PRE_CHAT, ...chat.filter((m) => m.role === 'assistant').slice(-len), chat.at(-1)];
    const store = chat.filter((m) => !(mode === 'missing' && m.memo === 'a7'));
    const ids = new Set(store.map((m) => m.memo));
    return {
      scopeKey: 'v0720-f1a-chapter-inv',
      prevScopeState: prev,
      currRawMessages: raw,
      chatMessageIds: ids,
      liveChatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        disabledChatIds: new Set(mode === 'disabled' ? ['a7'] : []),
        chatIdToIndex: new Map(store.map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(store.map((m) => [m.memo, hashText(m.content)])),
        storeMessageCount: store.length,
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
      },
      hostContextBudget: 270000,
      apiKey: 'test',
      nowMs: last * 60000,
    };
  };
  let prev = null;
  for (let i = 9; i <= 15; i += 1) {
    const r = await processRequestTurn(mk(i, prev));
    prev = r.nextScopeState;
  }
  assert.ok(prev?.historyCutoff?.chapters, 'precondition: chapters cutoff must be active by turn 15');
  for (const mode of ['missing', 'disabled']) {
    const res = await processRequestTurn(mk(16, prev, mode));
    assert.equal(res.nextScopeState.historyCutoff, null, `${mode} chapter must clear cutoff without reactivating`);
    assert.equal(res.diag?.cutoffDiag?.stop, 'projection_failed');
    assert.equal(res.diag?.cutoffDiag?.transition, 'cleared');
    assert.equal(res.diag?.cutoffDiag?.proj?.stop, mode);
  }
});

test('v0.7.21-B1: mixed all-mode sequence failure emits zero-PII step, untaggedBetween, and role diagnostics only under debug', async () => {
  const sysMsg = { role: 'system', content: 'System rules for mixed numbering' };
  const tagged = (role, n, memo, body) => ({
    role,
    memo,
    removable: true,
    content: `<${n}>${body}</${n}>`,
  });
  const plainUser = (memo, body) => ({ role: 'user', memo, removable: true, content: body });
  const prevRaw = [
    sysMsg,
    tagged('user', 1, 'u1', 'private one'),
    tagged('assistant', 2, 'a1', 'private two'),
    plainUser('pu1', 'private plain user note'),
    tagged('assistant', 4, 'a2', 'private four after gap'),
    tagged('user', 5, 'u2', 'private five'),
  ];
  const currRaw = [
    sysMsg,
    tagged('user', 1, 'u1', 'private one'),
    tagged('assistant', 2, 'a1', 'private two'),
    plainUser('pu1', 'private plain user note'),
    tagged('assistant', 4, 'a2', 'private four after gap'),
    tagged('user', 5, 'u2', 'private five'),
    plainUser('u3', 'latest active turn'),
  ];
  const all = [...currRaw.slice(1)];
  const ids = new Set(all.map((m) => m.memo));
  const meta = {
    allChatIds: ids,
    disabledChatIds: new Set(),
    chatIdToIndex: new Map(all.map((m, i) => [m.memo, i])),
    chatIdToHash: new Map(all.map((m) => [m.memo, hashText(m.content)])),
    storeMessageCount: all.length,
  };
  const prevState = {
    historyCutoff: { key: 'id:u1', pinned: 0, mixed: 'all' },
    lastRawMessages: prevRaw,
    lastRawHash: rawMessagesHash(prevRaw),
    lastStoreMessageCount: prevRaw.length - 1,
    chapterSourceHashes: Object.fromEntries(prevRaw.slice(1).map((m) => [m.memo, hashText(m.content)])),
  };

  const dbgView = projectHistory(
    currRaw,
    currRaw,
    prevState,
    ids,
    meta,
    270_000,
    true,
    rawMessagesHash(currRaw),
    true
  );
  assert.equal(dbgView.state.historyCutoff, null);
  assert.equal(dbgView.cutoffDiag?.stop, 'projection_failed');
  assert.deepEqual(dbgView.cutoffDiag?.proj, {
    stop: 'sequence',
    ch: 3,
    mode: 'all',
    side: 'prev',
    n0: 1,
    n1: 2,
    nPrev: 2,
    n: 4,
    step: 1,
    observedStep: 2,
    untaggedBetween: 1,
    prevRole: 'assistant',
    currRole: 'assistant',
    pinned: 0,
    taggedUsers: [1, 2],
    plainUsers: [1, 1],
    taggedAssistants: [2, 2],
  });
  assert.ok(!JSON.stringify(dbgView.cutoffDiag?.proj).includes('private'));

  const quietView = projectHistory(
    currRaw,
    currRaw,
    prevState,
    ids,
    meta,
    270_000,
    true,
    rawMessagesHash(currRaw),
    false
  );
  assert.equal(quietView.state.historyCutoff, null);
  assert.equal(quietView.cutoffDiag?.proj?.stop, 'sequence');
  assert.equal(quietView.cutoffDiag?.proj?.mode, 'all');
  assert.equal(Object.hasOwn(quietView.cutoffDiag?.proj || {}, 'side'), false);
  assert.equal(Object.hasOwn(quietView.cutoffDiag?.proj || {}, 'n0'), false);
  assert.equal(Object.hasOwn(quietView.cutoffDiag?.proj || {}, 'observedStep'), false);
  assert.equal(Object.hasOwn(quietView.cutoffDiag?.proj || {}, 'untaggedBetween'), false);
  assert.equal(Object.hasOwn(quietView.cutoffDiag?.proj || {}, 'prevRole'), false);
  assert.equal(Object.hasOwn(quietView.cutoffDiag?.proj || {}, 'currRole'), false);

  // R1 MINOR-1: mixed 'assistant' mode counts untagged user messages between assistant tags on both sides
  const makeAsstSeq = (broken, live) => [
    sysMsg,
    plainUser('au0', 'plain before first'),
    tagged('assistant', 1, 'aa1', 'asst one'),
    plainUser('au1', 'plain between 1 and 2'),
    tagged('assistant', 2, 'aa2', 'asst two'),
    plainUser('au2', 'plain between 2 and 4'),
    tagged('assistant', broken ? 4 : 3, 'aa3', 'asst three'),
    plainUser('au3', live ? 'latest active turn' : 'prev active turn'),
  ];
  for (const side of ['prev', 'curr']) {
    const aPrev = makeAsstSeq(side === 'prev', false);
    const aCurr = makeAsstSeq(side === 'curr', true);
    const aAll = aCurr.slice(1);
    const aIds = new Set(aAll.map((m) => m.memo));
    const aMeta = {
      allChatIds: aIds,
      disabledChatIds: new Set(),
      chatIdToIndex: new Map(aAll.map((m, i) => [m.memo, i])),
      chatIdToHash: new Map(aAll.map((m) => [m.memo, hashText(m.content)])),
      storeMessageCount: aAll.length,
    };
    const aPrevState = {
      historyCutoff: { key: 'id:au0', pinned: 0, mixed: 'assistant' },
      lastRawMessages: aPrev,
      lastRawHash: rawMessagesHash(aPrev),
      lastStoreMessageCount: aPrev.length - 1,
      chapterSourceHashes: Object.fromEntries(aPrev.slice(1).map((m) => [m.memo, hashText(m.content)])),
    };
    const aDbg = projectHistory(aCurr, aCurr, aPrevState, aIds, aMeta, 270_000, true, rawMessagesHash(aCurr), true);
    assert.equal(aDbg.cutoffDiag?.proj?.stop, 'sequence');
    assert.equal(aDbg.cutoffDiag?.proj?.mode, 'assistant');
    assert.equal(aDbg.cutoffDiag?.proj?.side, side);
    assert.equal(aDbg.cutoffDiag?.proj?.n0, 1);
    assert.equal(aDbg.cutoffDiag?.proj?.n1, 2);
    assert.equal(aDbg.cutoffDiag?.proj?.nPrev, 2);
    assert.equal(aDbg.cutoffDiag?.proj?.n, 4);
    assert.equal(aDbg.cutoffDiag?.proj?.step, 1);
    assert.equal(aDbg.cutoffDiag?.proj?.observedStep, 2);
    assert.equal(aDbg.cutoffDiag?.proj?.untaggedBetween, 1);
    assert.equal(aDbg.cutoffDiag?.proj?.prevRole, 'assistant');
    assert.equal(aDbg.cutoffDiag?.proj?.currRole, 'assistant');

    const aQuiet = projectHistory(aCurr, aCurr, aPrevState, aIds, aMeta, 270_000, true, rawMessagesHash(aCurr), false);
    assert.equal(aQuiet.cutoffDiag?.proj?.stop, 'sequence');
    assert.equal(aQuiet.cutoffDiag?.proj?.mode, 'assistant');
    assert.equal(Object.hasOwn(aQuiet.cutoffDiag?.proj || {}, 'untaggedBetween'), false);
    assert.equal(Object.hasOwn(aQuiet.cutoffDiag?.proj || {}, 'observedStep'), false);
    assert.equal(Object.hasOwn(aQuiet.cutoffDiag?.proj || {}, 'side'), false);
    assert.equal(Object.hasOwn(aQuiet.cutoffDiag?.proj || {}, 'n0'), false);
  }
});

test('v0.7.23-B1: saturated static-base low_saving suppresses Neon post-rebase thrashing while preserving overhead recovery, slides, and >=10% cuts', async () => {
  // Helper: 200K Neon-style saturated static base (preChat >= 75% of budget)
  const makeSatTurn = (last, prev = null, pairs = last, staticKoLen = 260_000, msgPadLen = 6000) => {
    const args = mixedTurn(last, prev, 'plain', pairs);
    args.hostContextBudget = 200_000;
    args.currRawMessages[0] = { role: 'system', content: '가'.repeat(staticKoLen) };
    for (const m of args.currRawMessages) {
      if (m.role === 'user' || m.role === 'assistant') {
        m.content = `${m.content}\n${'x'.repeat(msgPadLen)}`;
      }
    }
    return args;
  };

  // (a) Established epoch, zero ledger delta, negative overhead (-21), keptSourceTokens > budget (< 1.15x),
  //     staticBase >= 75%, postCutSource >= 85%, drop < 10% -> suppressed as low_saving!
  const aBase = await processRequestTurn(makeSatTurn(8, null, 8, 260_000, 6000));
  const aAnchor = aBase.nextScopeState.historyCutoff;
  assert.ok(aAnchor, 'setup (a) must establish an active cutoff anchor');
  const aArgs = makeSatTurn(11, aBase.nextScopeState, 11, 260_000, 6000);
  aArgs.prevScopeState = {
    ...aBase.nextScopeState,
    historyTokenDelta: -21,
    ledger: { ...aBase.nextScopeState.ledger, totalDeltaTokens: 0 },
  };
  const aView = budgetView(aArgs);
  assert.equal(aView.cutoffDiag.stop, 'low_saving', 'saturated empty-ledger slight overshoot must hold anchor');
  assert.equal(aView.changed, false);
  assert.equal(aView.state.historyCutoff.key, aAnchor.key);
  assert.equal(typeof aView.cutoffDiag.staticBase, 'number');
  assert.equal(typeof aView.cutoffDiag.postCutSource, 'number');
  assert.ok(aView.cutoffDiag.projected > aArgs.hostContextBudget);
  assert.ok(aView.cutoffDiag.projected < aArgs.hostContextBudget * 1.15);
  assert.ok(aView.cutoffDiag.staticBase >= aArgs.hostContextBudget * 0.75);
  assert.ok(aView.cutoffDiag.postCutSource >= aArgs.hostContextBudget * 0.85);
  assert.ok(aView.cutoffDiag.dropTokens < aArgs.hostContextBudget * 0.10);

  // (b) Established epoch with projected <= budget (95%-100%), static mass purely in preChat (no inline dominantCard)
  const bBase = await processRequestTurn(makeSatTurn(8, null, 8, 240_000, 6000));
  assert.ok(bBase.nextScopeState.historyCutoff, 'setup (b) must establish an active cutoff anchor');
  const bArgs = makeSatTurn(11, bBase.nextScopeState, 11, 240_000, 6000);
  bArgs.prevScopeState = { ...bBase.nextScopeState, historyTokenDelta: 0 };
  const bView = budgetView(bArgs);
  assert.equal(bView.cutoffDiag.stop, 'low_saving', 'saturated preChat base <= budget with <10% drop must stay low_saving');
  assert.ok(bView.cutoffDiag.projected <= bArgs.hostContextBudget);
  assert.ok(bView.cutoffDiag.staticBase >= bArgs.hostContextBudget * 0.75);
  assert.ok(bView.cutoffDiag.postCutSource >= bArgs.hostContextBudget * 0.85);
  assert.equal(bView.changed, false);

  // (c) Positive accumulated overhead pushing projected > budget (Client I 80K pattern) -> MUST still cut!
  const cArgs = makeSatTurn(11, bBase.nextScopeState, 11, 240_000, 6000);
  cArgs.prevScopeState = {
    ...bBase.nextScopeState,
    historyTokenDelta: 15_000,
    ledger: { ...bBase.nextScopeState.ledger, totalDeltaTokens: 15_000 },
  };
  const cView = budgetView(cArgs);
  assert.equal(cView.cutoffDiag.stop, 'activated', 'positive accumulated overhead over budget must still cut');
  assert.equal(cView.changed, true);

  // (d) Drop tokens >= 10% of budget -> MUST cut!
  const dBase = await processRequestTurn(makeSatTurn(8, null, 8, 240_000, 6000));
  const dArgs = makeSatTurn(14, dBase.nextScopeState, 14, 240_000, 6000);
  dArgs.prevScopeState = { ...dBase.nextScopeState, historyTokenDelta: 0 };
  const dView = budgetView(dArgs);
  assert.equal(dView.cutoffDiag.stop, 'activated', 'dropTokens >= 10% of budget must cut normally');
  assert.ok(dView.cutoffDiag.dropTokens >= dArgs.hostContextBudget * 0.10);

  // (e) Real host slide (slide === true) -> MUST still cut!
  const eArgs = makeSatTurn(12, bBase.nextScopeState, 7, 240_000, 6000);
  eArgs.prevScopeState = { ...bBase.nextScopeState, historyTokenDelta: 0 };
  const eView = budgetView(eArgs);
  assert.equal(eView.cutoffDiag.stop, 'activated', 'real host slide must never be suppressed');
  assert.equal(eView.cutoffDiag.slide, true);

  // (f) projected >= budget * 1.15 -> MUST still cut!
  const fArgs = makeSatTurn(11, bBase.nextScopeState, 11, 240_000, 6000);
  fArgs.prevScopeState = {
    ...bBase.nextScopeState,
    historyTokenDelta: 40_000,
    ledger: { ...bBase.nextScopeState.ledger, totalDeltaTokens: 0 },
  };
  const fView = budgetView(fArgs);
  assert.equal(fView.cutoffDiag.stop, 'activated', 'projected >= 1.15x budget must still cut');
  assert.ok(fView.cutoffDiag.projected >= fArgs.hostContextBudget * 1.15);
});

test('v0.7.24-P1B: C07 200K multi-turn keeps empty-ledger <=200K low_saving retained and preserves empty-ledger overhead-recovery cut', async () => {
  const makeC07Turn = (last, prev = null, pairs = last) => {
    const args = mixedTurn(last, prev, 'plain', pairs);
    args.hostContextBudget = 200_000;
    args.currRawMessages[0] = { role: 'system', content: '가'.repeat(240_000) };
    for (const m of args.currRawMessages) {
      if (m.role === 'user' || m.role === 'assistant') {
        m.content = `${m.content}\n${'x'.repeat(6000)}`;
      }
    }
    return args;
  };
  const base = await processRequestTurn(makeC07Turn(8, null, 8));
  assert.ok(base.nextScopeState.historyCutoff, 'C07 fixture must establish active cutoff');

  // Empty-ledger <=200K case: projected <= 200K, drop < 10% -> retained as low_saving
  const holdArgs = makeC07Turn(11, base.nextScopeState, 11);
  holdArgs.prevScopeState = {
    ...base.nextScopeState,
    historyTokenDelta: 0,
    ledger: { ...base.nextScopeState.ledger, totalDeltaTokens: 0 },
  };
  const holdView = budgetView(holdArgs);
  assert.equal(holdView.cutoffDiag.stop, 'low_saving');
  assert.equal(holdView.changed, false);
  assert.ok(holdView.cutoffDiag.projected <= 200_000);
  assert.ok(holdView.cutoffDiag.dropTokens < 20_000);

  // Conservative empty-ledger (ledger.turns.length === 0) overhead-recovery case:
  // positive historyTokenDelta (13,033) pushes projected > 200K with drop < 10% -> still cuts.
  // (The real 1-turn populated-ledger att=10/16/21 cases are tested in v0.7.25-B1 below.)
  const cutArgs = makeC07Turn(11, base.nextScopeState, 11);
  cutArgs.prevScopeState = {
    ...base.nextScopeState,
    historyTokenDelta: 13_033,
    ledger: { ...base.nextScopeState.ledger, totalDeltaTokens: 13_033 },
  };
  const cutView = budgetView(cutArgs);
  assert.equal(cutArgs.prevScopeState.ledger.turns.length, 0);
  assert.equal(cutView.cutoffDiag.stop, 'activated');
  assert.equal(cutView.changed, true);
  assert.ok(cutView.cutoffDiag.projected > 200_000);
  assert.ok(cutView.cutoffDiag.dropTokens < 20_000);
});

test('v0.7.25-B1: saturatedOverheadHold resolves 200K Neon att=10/16/21 sawtooth with bounded 1-turn hysteresis and provisional cutoff fallback', async () => {
  const fillTok = (msg, targetTok, tag = msg.memo || 'Static') => {
    let len = Math.max(tag.length, Math.floor(targetTok * 3.8));
    while (estimateTokens(tag.padEnd(len, 'x')) < targetTok) len += 1;
    while (len > tag.length && estimateTokens(tag.padEnd(len, 'x')) > targetTok) len -= 1;
    msg.content = tag.padEnd(len, 'x');
    assert.equal(estimateTokens(msg.content), targetTok, `token fill mismatch for ${tag}`);
  };

  // Exact reconstructed traces from 104818908..121555404 (200K budget, maxDeltaTokens=28000):
  // [att, rawSize, projected, oldCutTok, dropTok, retainedTok, overhead, ledgerDeltaTok, ledgerTurns, expectStop]
  const traces = [
    [8, 199434, 211956, 0, 20190, 24805, 12522, 13910, 1, 'activated'],
    [10, 211401, 201472, 20190, 13728, 25467, 10261, 13033, 1, 'low_saving'],
    [14, 198786, 220152, 0, 19758, 26041, 21366, 25456, 1, 'activated'],
    [16, 202798, 200057, 19758, 12572, 24956, 17017, 12958, 1, 'low_saving'],
    [19, 190461, 214432, 0, 12121, 24743, 23971, 25455, 2, 'activated'],
    [21, 209466, 207385, 12121, 13020, 24032, 10040, 12089, 1, 'low_saving'],
  ];

  const makeTrace = ([att, rs, , oldTok, dr, ret, o, ld, n], overrides = {}) => {
    const x = ({ 8: 0, 10: 3, 14: 0, 16: 3, 19: 0, 21: 2 })[att];
    const y = [8, 14].includes(att) ? 3 : 2;
    const z = 4;
    const last = x + y + z;
    const args = mixedTurn(last, null, 'plain', last);
    const raw = args.currRawMessages;
    const chat = raw.slice(2);
    let cursor = 0;
    for (const [pairs, total] of [[x, oldTok], [y, dr], [z, ret]]) {
      for (let j = 0; j < pairs; j += 1) {
        fillTok(chat[cursor], 200);
        cursor += 1;
        const partTok = Math.floor((total * (j + 1)) / pairs) - Math.floor((total * j) / pairs) - 200;
        fillTok(chat[cursor], partTok);
        cursor += 1;
      }
    }
    fillTok(chat.at(-1), 120);
    fillTok(raw[0], rs - historyTokens(raw.slice(1)));
    const prevRaw = raw.slice(0, 2).concat(chat.slice(x * 2, -2));
    const hashes = new Map(chat.map((m) => [m.memo, hashText(m.content)]));
    args.chatMeta.chatIdToHash = hashes;
    args.prevScopeState = {
      historyCutoff: { key: 'id:' + chat[x * 2].memo, pinned: 0, mixed: 'plain' },
      lastRawMessages: prevRaw,
      chapterSourceHashes: Object.fromEntries(hashes),
      lastRawHash: rawMessagesHash(raw.slice(0, -2)),
      lastActiveUserId: chat.at(-3).memo,
      lastStoreMessageCount: chat.length - 2,
      historyTokenDelta: overrides.overhead ?? o,
      ledger: {
        turns: Array.from({ length: overrides.turns ?? n }, (_, i) => ({ id: chat.at(-3 - i * 2).memo })),
        totalDeltaTokens: overrides.ledgerDeltaTok ?? ld,
        ...(overrides.deltaGracePending ? { deltaGracePending: true } : {}),
      },
    };
    args.hostContextBudget = overrides.budget ?? 200_000;
    args.settings = {
      ...args.settings,
      maxDeltaTokens: overrides.maxDeltaTokens ?? 28_000,
    };
    return args;
  };

  for (const row of traces) {
    const args = makeTrace(row);
    const v = projectHistory(
      args.currRawMessages,
      args.currRawMessages,
      args.prevScopeState,
      args.chatMessageIds,
      args.chatMeta,
      args.hostContextBudget,
      true,
      rawMessagesHash(args.currRawMessages),
      true,
      8,
      args.settings.maxDeltaTokens
    );
    const expectStop = row[9];
    assert.equal(v.cutoffDiag.stop, expectStop, `att=${row[0]} stop`);
    assert.equal(v.cutoffDiag.rawSize, row[1], `att=${row[0]} rawSize`);
    assert.equal(v.cutoffDiag.projected, row[2], `att=${row[0]} projected`);
    assert.equal(v.cutoffDiag.dropTokens, row[4], `att=${row[0]} dropTokens`);
    assert.equal(v.cutoffDiag.retainedTokens, row[5], `att=${row[0]} retainedTokens`);
    if (expectStop === 'low_saving') {
      assert.equal(v.cutoffDiag.holdKind, 'saturated_overhead', `att=${row[0]} holdKind`);
      assert.equal(v.saturatedOverheadHold, true, `att=${row[0]} saturatedOverheadHold`);
      assert.equal(typeof v.resolveProvisionalCutoff, 'function');
      assert.equal(v.changed, false);
    } else {
      assert.equal(v.saturatedOverheadHold, undefined, `att=${row[0]} must not hold`);
      assert.equal(v.changed, true);
    }
  }

  // Negative guards on att=16 / att=10 shape (all populated 1-turn ledgers -> MUST cut)
  const att16Row = traces[3];
  const runView = (args, cap = args.settings.maxDeltaTokens) =>
    projectHistory(
      args.currRawMessages,
      args.currRawMessages,
      args.prevScopeState,
      args.chatMessageIds,
      args.chatMeta,
      args.hostContextBudget,
      true,
      rawMessagesHash(args.currRawMessages),
      true,
      8,
      cap
    );

  // Omitted delta cap (11th arg omitted or null) -> MUST cut
  {
    const omittedArgs = makeTrace(att16Row);
    const omittedView = projectHistory(
      omittedArgs.currRawMessages,
      omittedArgs.currRawMessages,
      omittedArgs.prevScopeState,
      omittedArgs.chatMessageIds,
      omittedArgs.chatMeta,
      omittedArgs.hostContextBudget,
      true,
      rawMessagesHash(omittedArgs.currRawMessages),
      true,
      8
    );
    assert.equal(omittedView.cutoffDiag.stop, 'activated');
  }
  assert.equal(runView(makeTrace(att16Row), null).cutoffDiag.stop, 'activated');
  // Default 16,000 cap with 12,958 (> 65% = 10,400) -> MUST cut
  assert.equal(runView(makeTrace(att16Row, { maxDeltaTokens: 16_000 })).cutoffDiag.stop, 'activated');
  // Budget < 180,000 (80K and 170K, all other hold conditions satisfied!) -> MUST cut
  for (const [b, dr, ret, st, ov] of [
    [170_000, 10_000, 20_000, 135_000, 6_000],
    [80_000, 5_000, 10_000, 62_000, 4_000],
  ]) {
    const a = makeTrace([8, st + dr + ret + 120, st + dr + ret + 120 + ov, 0, dr, ret, ov, ov, 1, 'activated']);
    a.hostContextBudget = b;
    a.settings.maxDeltaTokens = 28_000;
    const v = runView(a);
    assert.equal(v.cutoffDiag.stop, 'activated', `budget=${b} must still cut`);
  }
  // overhead > budget * 0.09 (18,001 > 18,000) -> MUST cut
  assert.equal(runView(makeTrace(att16Row, { overhead: 18_001 })).cutoffDiag.stop, 'activated');
  // ledgerDeltaTok > budget * 0.08 (16,001 > 16,000) -> MUST cut
  assert.equal(runView(makeTrace(att16Row, { ledgerDeltaTok: 16_001 })).cutoffDiag.stop, 'activated');
  // projected > budget * 1.05 (keptSourceTokens=197,345 on att=21 + overhead=12,656 => 210,001) -> MUST cut
  assert.equal(runView(makeTrace(traces[5], { overhead: 12_656 })).cutoffDiag.stop, 'activated');
  // deltaGracePending: true -> MUST cut
  assert.equal(runView(makeTrace(att16Row, { deltaGracePending: true })).cutoffDiag.stop, 'activated');
  // turns === 2 -> MUST cut
  assert.equal(runView(makeTrace(att16Row, { turns: 2 })).cutoffDiag.stop, 'activated');
  // keptSourceTokens > budget -> MUST cut
  {
    const overKept = makeTrace(traces[5]);
    fillTok(overKept.currRawMessages[0], 163_500);
    overKept.prevScopeState.historyTokenDelta = 500;
    assert.equal(runView(overKept).cutoffDiag.stop, 'activated');
  }
  // staticBase < 0.72 * budget -> MUST cut (shift tokens from static preChat into chat history)
  {
    const lowStatic = makeTrace(traces[5]);
    fillTok(lowStatic.currRawMessages[0], 140_000);
    const addToChat = 20_293;
    fillTok(lowStatic.currRawMessages.at(-2), estimateTokens(lowStatic.currRawMessages.at(-2).content) + addToChat);
    assert.equal(runView(lowStatic).cutoffDiag.stop, 'activated');
  }
  // postCutSource < 0.85 * budget -> MUST cut (isolated boundary at 18,000 overhead on 200K fixture)
  {
    const mkPostCut = (staticTok) => {
      const a = makeTrace(traces[5], { overhead: 18_000 });
      fillTok(a.currRawMessages[0], staticTok);
      return a;
    };
    const cutView = runView(mkPostCut(145_842));
    assert.equal(cutView.cutoffDiag.stop, 'activated');
    assert.equal(cutView.cutoffDiag.projected - 18_000 - cutView.cutoffDiag.dropTokens, 169_999);
    const holdView = runView(mkPostCut(145_843));
    assert.equal(holdView.cutoffDiag.postCutSource, 170_000);
    assert.equal(holdView.cutoffDiag.stop, 'low_saving');
    assert.equal(holdView.saturatedOverheadHold, true);
  }

  // End-to-end processRequestTurn scenarios (200K Neon-style saturated epoch with dynamic memory delta)
  const makeMockRelocateJev = () => {
    let calls = 0;
    const fn = async ({ hunks }) => {
      calls += 1;
      return {
        ok: true,
        callCount: 1,
        decisions: hunks.map((h) => {
          const l2 = h.candidates.find((c) => c.level === 'L2_section') || h.candidates[0];
          return {
            hunkId: h.id,
            action: 'relocate_to_tail',
            actionConfidence: 0.95,
            boundaryLevel: l2.level,
            sourceCategory: 'memory_summary',
            contradictionProbability: 0.05,
          };
        }),
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
        latencyMs: 5,
      };
    };
    fn.getCallCount = () => calls;
    return fn;
  };

  const buildE2eArgs = ({ scopeKey, prev, last, memLabel, memBodyTok, staticTok, budget = 200_000, maxDeltaTokens = 28_000, debugLogging = true, jevFn, nowMs, pairTok = 6000 }) => {
    const chatCount = last * 2 + 1;
    const chat = Array.from({ length: chatCount }, (_, i) => {
      const m = {
        role: i % 2 ? 'assistant' : 'user',
        memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
        content: '',
      };
      fillTok(m, i === chatCount - 1 ? 120 : (i % 2 ? pairTok - 200 : 200), m.memo + ' ');
      return m;
    });
    const sysStatic = { role: 'system', content: '' };
    fillTok(sysStatic, staticTok, 'Static rules ');
    const memMsg = { role: 'system', content: '' };
    if (memBodyTok > 0) {
      let bodyLen = Math.max(10, Math.floor(memBodyTok * 3.8));
      const mk = (n) => `<memory>\n${memLabel}: ${'Delta status line. '.repeat(Math.ceil(n / 18)).slice(0, n)}\n</memory>`;
      while (estimateTokens(mk(bodyLen)) < memBodyTok) bodyLen += 1;
      while (bodyLen > 10 && estimateTokens(mk(bodyLen)) > memBodyTok) bodyLen -= 1;
      memMsg.content = mk(bodyLen);
    } else {
      memMsg.content = `<memory>\n${memLabel}: init\n</memory>`;
    }
    const ids = new Set(chat.map((m) => m.memo));
    return {
      scopeKey,
      prevScopeState: prev,
      currRawMessages: [sysStatic, memMsg, ...chat],
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: ids.size,
        disabledChatIds: new Set(),
        chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
        chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
      },
      hostContextBudget: budget,
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        maxDeltaTokens,
      },
      apiKey: 'sk-or-v1-test',
      evaluateJevFn: jevFn,
      nowMs,
    };
  };

  // Helper to attach a stable pre-chat memory card that mutates without inflating rawSize
  const makeMutableLog = (tag, tok, variant) => {
    const m = { role: 'system', content: '' };
    const prefix = `<memory>\n${tag}: ${variant} `;
    let len = Math.max(20, Math.floor(tok * 3.8));
    const build = (n) => `${prefix}${(variant === 'A' ? 'Alpha calm record. ' : 'Bravo changed note. ').repeat(Math.ceil(n / 19)).slice(0, n)}\n</memory>`;
    while (estimateTokens(build(len)) < tok) len += 1;
    while (len > 20 && estimateTokens(build(len)) > tok) len -= 1;
    m.content = build(len);
    return m;
  };
  const makeE2eWithMem = ({ scopeKey, prev, last, staticTok, memMsg, extraMem = null, maxDeltaTokens = 28_000, debugLogging = true, jevFn, nowMs }) => {
    const a = buildE2eArgs({ scopeKey, prev, last, memLabel: 'Arc', memBodyTok: 0, staticTok, maxDeltaTokens, debugLogging, jevFn, nowMs });
    a.currRawMessages[1] = memMsg;
    if (extraMem) a.currRawMessages.splice(2, 0, extraMem);
    return a;
  };

  // E2E (1): Hold -> 2nd relocation (turns === 2) -> next turn normal cutoff + storage omits transient fields
  {
    const jev = makeMockRelocateJev();
    const s = createStorage(null);
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const logExtra = { role: 'system', content: `<memory>\nLog: ${'Quiet camp. '.repeat(300)}\n</memory>` };
    const t0 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-1', prev: null, last: 7, staticTok: 139_500, memMsg: arcA, jevFn: jev, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, 'e2e-1 t0 establishes cutoff');
    const t1 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-1', prev: t0.nextScopeState, last: 8, staticTok: 139_500, memMsg: arcB, jevFn: jev, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    assert.equal(t1.nextScopeState.ledger.turns.length, 1);
    const t2 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-1', prev: t1.nextScopeState, last: 9, staticTok: 139_500, memMsg: arcB, extraMem: logExtra, jevFn: jev, nowMs: 3000 }));
    assert.equal(t2.outcome, 'relocated', `e2e-1 t2 expected hold relocate, got ${t2.outcome}/${t2.reason}`);
    assert.equal(t2.diag.cutoffDiag?.holdKind, 'saturated_overhead');
    assert.equal(t2.nextScopeState.ledger.turns.length, 2);
    assert.equal(Object.hasOwn(t2.nextScopeState, 'saturatedOverheadHold'), false);
    assert.equal(Object.hasOwn(t2.nextScopeState, 'resolveProvisionalCutoff'), false);
    await s.saveScopeState('b1-e2e-1', t2.nextScopeState);
    const persisted = await s.getScopeState('b1-e2e-1');
    assert.equal(Object.hasOwn(persisted, 'saturatedOverheadHold'), false);
    assert.equal(Object.hasOwn(persisted, 'resolveProvisionalCutoff'), false);
    assert.equal(persisted.ledger.turns.length, 2);
    // Next turn has turns === 2 -> normal history_cutoff rebase fires!
    const t3 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-1', prev: persisted, last: 10, staticTok: 139_500, memMsg: arcB, extraMem: logExtra, jevFn: jev, nowMs: 4000 }));
    assert.equal(t3.outcome, 'auto_rebase');
    assert.equal(t3.reason, 'history_cutoff');
  }

  // E2E (2): Provisional fallback on delta_tokens_limit_projected -> ONE single history_cutoff rebase (no consecutive rebases)
  {
    const jev = makeMockRelocateJev();
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const logA = makeMutableLog('HugeLog', 19_000, 'A');
    const logB = makeMutableLog('HugeLog', 19_000, 'B');
    const t0 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-2', prev: null, last: 7, staticTok: 121_500, memMsg: arcA, extraMem: logA, jevFn: jev, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, 'e2e-2 t0 establishes cutoff');
    const t1 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-2', prev: t0.nextScopeState, last: 8, staticTok: 121_500, memMsg: arcB, extraMem: logA, jevFn: jev, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const callsBefore = jev.getCallCount();
    const t2 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-2', prev: t1.nextScopeState, last: 9, staticTok: 121_500, memMsg: arcB, extraMem: logB, jevFn: jev, nowMs: 3000 }));
    assert.equal(t2.outcome, 'auto_rebase');
    assert.equal(t2.reason, 'history_cutoff', 'must upgrade delta_tokens_limit_projected to provisional history_cutoff');
    assert.ok(jev.getCallCount() > callsBefore, 'must have evaluated Jev before fallback');
    assert.equal(t2.diag.jevCallsUsed, jev.getCallCount() - callsBefore, 'must preserve Jev call accounting');
    assert.equal(t2.diag.cutoffDiag?.stop, 'activated');
    // Immediately following turn relocates cleanly (ZERO consecutive rebases)
    const t3 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-2', prev: t2.nextScopeState, last: 10, staticTok: 121_500, memMsg: arcB, extraMem: logB, jevFn: jev, nowMs: 4000 }));
    assert.equal(t3.outcome, 'relocated', `expected clean relocate after provisional cutoff, got ${t3.outcome}/${t3.reason}`);
  }

  // E2E (3): 110% assembled ceiling (> 220,000) falls back to provisional history_cutoff regardless of debugLogging
  for (const debugLogging of [true, false]) {
    const jev = makeMockRelocateJev();
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const sceneA = makeMutableLog('SceneLog', 14_500, 'A');
    const sceneB = makeMutableLog('SceneLog', 14_500, 'B');
    const t0 = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-3-${debugLogging}`, prev: null, last: 7, staticTok: 132_500, memMsg: arcA, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, `e2e-3-${debugLogging} t0 establishes cutoff`);
    const t1 = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-3-${debugLogging}`, prev: t0.nextScopeState, last: 8, staticTok: 132_500, memMsg: arcB, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const t2 = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-3-${debugLogging}`, prev: t1.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 3000 }));
    assert.equal(t2.outcome, 'auto_rebase');
    assert.equal(t2.reason, 'history_cutoff', `debugLogging=${debugLogging} must enforce 110% ceiling`);
    assert.equal(t2.diag.deltaGraceUsedTok, undefined, 'saturatedHoldTooLarge must never emit deltaGraceUsedTok');
    const t3 = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-3-${debugLogging}`, prev: t2.nextScopeState, last: 10, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 4000 }));
    assert.equal(t3.outcome, 'relocated');
  }

  // E2E (4): Interaction with v0.7.24 P1 grace (28,012 tok <= 1.08x) survives replay + storage round-trip and resets next turn
  {
    const jev = makeMockRelocateJev();
    const s = createStorage(null);
    const arcA = makeMutableLog('Arc', 12_600, 'A');
    const arcB = makeMutableLog('Arc', 12_600, 'B');
    const gBaseTok = 16_000;
    const makeGracePair = (mutTok) => {
      const staticPart = gBaseTok - mutTok;
      const head = `GraceLog: A ${'Alpha calm record. '.repeat(Math.ceil((staticPart * 3.8) / 19)).slice(0, Math.max(20, Math.round(staticPart * 3.8)))}`;
      const tailA = `Section: ${'Alpha detail note. '.repeat(Math.ceil((mutTok * 3.8) / 19)).slice(0, Math.max(20, Math.round(mutTok * 3.8)))}`;
      const tailB = `Section: ${'Bravo changed line. '.repeat(Math.ceil((mutTok * 3.8) / 20)).slice(0, Math.max(20, Math.round(mutTok * 3.8)))}`;
      return {
        before: { role: 'system', content: `<memory>\n${head}\n</memory>\n\n<memory>\n${tailA}\n</memory>` },
        after: { role: 'system', content: `<memory>\n${head}\n</memory>\n\n<memory>\n${tailB}\n</memory>` },
      };
    };
    let mutTok = 14_700;
    let gMem = null;
    for (let step = 0; step < 6; step += 1) {
      const pair = makeGracePair(mutTok);
      const t0Cal = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-4-cal-${step}`, prev: null, last: 7, staticTok: 123_000, memMsg: arcA, extraMem: pair.before, maxDeltaTokens: 60_000, jevFn: jev, nowMs: 1000 }));
      const t1Cal = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-4-cal-${step}`, prev: t0Cal.nextScopeState, last: 8, staticTok: 123_000, memMsg: arcB, extraMem: pair.before, maxDeltaTokens: 60_000, jevFn: jev, nowMs: 2000 }));
      const probe = await processRequestTurn(makeE2eWithMem({ scopeKey: `b1-e2e-4-cal-${step}`, prev: t1Cal.nextScopeState, last: 9, staticTok: 123_000, memMsg: arcB, extraMem: pair.after, maxDeltaTokens: 60_000, jevFn: jev, nowMs: 2500 + step }));
      const got = probe.diag.projectedDeltaTok;
      gMem = pair;
      if (got === 28_012) break;
      mutTok = Math.max(500, Math.min(gBaseTok - 500, mutTok + (28_012 - got)));
    }
    const t0 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-4', prev: null, last: 7, staticTok: 123_000, memMsg: arcA, extraMem: gMem.before, jevFn: jev, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, 'e2e-4 t0 establishes cutoff');
    const t1 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-4', prev: t0.nextScopeState, last: 8, staticTok: 123_000, memMsg: arcB, extraMem: gMem.before, jevFn: jev, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const t2 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-4', prev: t1.nextScopeState, last: 9, staticTok: 123_000, memMsg: arcB, extraMem: gMem.after, jevFn: jev, nowMs: 3000 }));
    assert.equal(t2.outcome, 'relocated', `expected P1 grace on held turn, got ${t2.outcome}/${t2.reason} proj=${t2.diag?.projectedDeltaTok} overB=${t2.diag?.assembledOverBudget}`);
    assert.equal(t2.diag.deltaGraceUsedTok, 12);
    assert.equal(t2.nextScopeState.ledger.deltaGracePending, true);
    // Exact identical replay preserves pending grace
    const replay = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-4', prev: t2.nextScopeState, last: 9, staticTok: 123_000, memMsg: arcB, extraMem: gMem.after, jevFn: jev, nowMs: 3200 }));
    assert.equal(replay.outcome, 'fast_path_replay');
    assert.equal(replay.nextScopeState.ledger.deltaGracePending, true);
    await s.saveScopeState('b1-e2e-4', replay.nextScopeState);
    const reloaded = await s.getScopeState('b1-e2e-4');
    assert.equal(reloaded.ledger.deltaGracePending, true);
    // Next turn MUST reset (never grant a second hold or grace)
    const t3 = await processRequestTurn(makeE2eWithMem({ scopeKey: 'b1-e2e-4', prev: reloaded, last: 10, staticTok: 123_000, memMsg: arcB, extraMem: gMem.after, jevFn: jev, nowMs: 4000 }));
    assert.equal(t3.outcome, 'auto_rebase');
    assert.ok(['history_cutoff', 'delta_tokens_limit'].includes(t3.reason), `unexpected reset reason ${t3.reason}`);
    assert.equal(t3.nextScopeState.ledger.deltaGracePending, undefined);
  }

  // E2E (5) (MAJOR-1): Fast-path / lorebook pool pin restoration pushing > 110% ceiling must trigger provisional history_cutoff
  for (const debugLogging of [true, false]) {
    const jev = makeMockRelocateJev();
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const poolEntries = Array.from({ length: 6 }, (_, i) => {
      const body = `LoreEntry_${i}: ${`Ancient charter clause ${i}. `.repeat(345)}`;
      return {
        id: `lb-pool-${i}`,
        key: `lore_key_${i}`,
        content: body,
        alwaysActive: false,
      };
    });
    const poolMsgs = poolEntries.map((e) => ({ role: 'system', content: e.content }));
    const makePoolTurn = ({ prev, last, memMsg, includeLore, nowMs }) => {
      const chatCount = last * 2 + 1;
      const chat = Array.from({ length: chatCount }, (_, i) => {
        const m = {
          role: i % 2 ? 'assistant' : 'user',
          memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
          content: '',
        };
        fillTok(m, i % 2 ? 5800 : 120, m.memo + ' ');
        return m;
      });
      const sysStatic = { role: 'system', content: '' };
      fillTok(sysStatic, 146_000, 'Static rules ');
      const ids = new Set(chat.map((m) => m.memo));
      return {
        scopeKey: `b1-e2e-5-${debugLogging}`,
        prevScopeState: prev,
        currRawMessages: [
          sysStatic,
          memMsg,
          ...(includeLore ? poolMsgs.map((m) => ({ ...m })) : []),
          ...chat,
        ],
        lorebookEntries: poolEntries,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          disabledChatIds: new Set(),
          chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        },
        hostContextBudget: 200_000,
        settings: {
          ...DEFAULT_SETTINGS,
          ...RECOMMENDED_300K_SETTINGS,
          debugLogging,
          dynamicLorebookIsolation: true,
          tailOptimizationEnabled: false,
          adaptiveTailRefinement: false,
          maxDeltaTokens: 28_000,
        },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: jev,
        nowMs,
      };
    };
    const t0 = await processRequestTurn(makePoolTurn({ prev: null, last: 7, memMsg: arcA, includeLore: true, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, `e2e-5-${debugLogging} t0 establishes cutoff`);
    assert.equal(t0.nextScopeState.lorebookIsolatedBaseline, true);
    const t1 = await processRequestTurn(makePoolTurn({ prev: t0.nextScopeState, last: 8, memMsg: arcB, includeLore: true, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    assert.ok(t1.nextScopeState.lorebookPool?.totalPoolTokens >= 14_000, 'pool must accumulate all 6 entries');
    // Turn 2: dynamic lorebooks disappear from raw while pooled pins stay restored -> fast_path would exceed 220K without guard
    const t2 = await processRequestTurn(makePoolTurn({ prev: t1.nextScopeState, last: 9, memMsg: arcB, includeLore: false, nowMs: 3000 }));
    assert.equal(t2.outcome, 'auto_rebase', `debugLogging=${debugLogging} expected auto_rebase on >110% fast_path`);
    assert.equal(t2.reason, 'history_cutoff');
    assert.equal(t2.diag.jevCallsUsed, 0, 'fast_path ceiling fallback must not invoke Jev');
    assert.ok(historyTokens(t2.messages) <= 220_000, `debugLogging=${debugLogging} output ${historyTokens(t2.messages)} must be <= 220000`);
    if (debugLogging) {
      assert.equal(t2.diag.cutoffDiag?.stop, 'activated');
    }
    const t3 = await processRequestTurn(makePoolTurn({ prev: t2.nextScopeState, last: 10, memMsg: arcB, includeLore: false, nowMs: 4000 }));
    assert.equal(t3.outcome, 'fast_path', `expected clean next turn after cutoff rebase, got ${t3.outcome}/${t3.reason}`);
  }

  // E2E (6) (MAJOR-2): Edited reroll on a provisionally held turn must re-evaluate hold & enforce 110% ceiling
  for (const debugLogging of [true, false]) {
    const jev = makeMockRelocateJev();
    const s = createStorage(null);
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const sceneA = makeMutableLog('SceneLog', 14_500, 'A');
    const sceneB = makeMutableLog('SceneLog', 14_500, 'B');
    const scopeKey = `b1-e2e-6-${debugLogging}`;
    const t0 = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: null, last: 7, staticTok: 132_500, memMsg: arcA, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, `e2e-6-${debugLogging} t0 establishes cutoff`);
    const t1 = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: t0.nextScopeState, last: 8, staticTok: 132_500, memMsg: arcB, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const t2Args = makeE2eWithMem({ scopeKey, prev: t1.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 3000 });
    const t2Held = await processRequestTurn(t2Args);
    assert.ok(historyTokens(t2Held.messages) <= 220_000, `held sceneA output ${historyTokens(t2Held.messages)} must be <= 220000`);
    assert.equal(t2Held.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true);
    // Identical replay of sceneA must hit fast_path_replay
    const replay = await processRequestTurn({ ...t2Args, prevScopeState: t2Held.nextScopeState, nowMs: 3200 });
    assert.equal(replay.outcome, 'fast_path_replay');
    // Edited reroll (sceneA -> sceneB on same turn) pushing > 220K must trigger provisional history_cutoff
    const rerollArgs = makeE2eWithMem({ scopeKey, prev: replay.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 3500 });
    const reroll = await processRequestTurn(rerollArgs);
    assert.equal(reroll.outcome, 'auto_rebase', `debugLogging=${debugLogging} reroll must rebase`);
    assert.equal(reroll.reason, 'history_cutoff');
    assert.ok(historyTokens(reroll.messages) <= 220_000, `debugLogging=${debugLogging} reroll output ${historyTokens(reroll.messages)} must be <= 220000`);
    await s.saveScopeState(scopeKey, reroll.nextScopeState);
    const persistedJson = JSON.stringify(await s.getScopeState(scopeKey));
    assert.equal(persistedJson.includes('saturatedOverheadHold'), false);
    assert.equal(persistedJson.includes('resolveProvisionalCutoff'), false);
    const t3 = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: reroll.nextScopeState, last: 10, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 4000 }));
    assert.equal(t3.outcome, 'relocated', `debugLogging=${debugLogging} t3 expected relocated, got ${t3.outcome}/${t3.reason}`);
  }

  // E2E (7) (R2 MAJOR-1 Case A): Lorebook deactivation during an edited reroll whose re-projection returns ordinary low_saving
  for (const debugLogging of [true, false]) {
    const jev = makeMockRelocateJev();
    const s = createStorage(null);
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const sceneA = makeMutableLog('SceneLog', 14_500, 'A');
    const sceneB = makeMutableLog('SceneLog', 14_500, 'B');
    const entries = Array.from({ length: 4 }, (_, idx) => ({
      id: `r2-lb-${idx}`,
      key: `knights_${idx}`,
      comment: `Northern province ${idx}`,
      content: `[Northern Province ${idx}] ${'Royal paladins stationed at the northern citadel. '.repeat(190)}`.slice(
        0,
        Math.floor(2250 * 3.8)
      ),
      alwaysActive: false,
    }));
    const scopeKey = `b1-e2e-7-${debugLogging}`;
    const mkTurn = ({ prev, last, memMsg, extraMem, activeLore, nowMs }) => {
      const a = makeE2eWithMem({
        scopeKey,
        prev,
        last,
        staticTok: 123_500,
        memMsg,
        extraMem,
        debugLogging,
        jevFn: jev,
        nowMs,
      });
      if (activeLore) {
        a.currRawMessages.splice(3, 0, ...entries.map((e) => ({ role: 'system', content: e.content })));
      }
      a.lorebookEntries = entries;
      a.lorebookCatalogLoaded = true;
      a.settings = {
        ...DEFAULT_SETTINGS,
        ...RECOMMENDED_300K_SETTINGS,
        debugLogging,
        dynamicLorebookIsolation: true,
        tailOptimizationEnabled: false,
        adaptiveTailRefinement: false,
        maxDeltaTokens: 28_000,
      };
      return a;
    };
    const t0 = await processRequestTurn(mkTurn({ prev: null, last: 7, memMsg: arcA, extraMem: sceneA, activeLore: true, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, `e2e-7-${debugLogging} t0 establishes cutoff`);
    const t1 = await processRequestTurn(mkTurn({ prev: t0.nextScopeState, last: 8, memMsg: arcB, extraMem: sceneA, activeLore: true, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const t2a = await processRequestTurn(mkTurn({ prev: t1.nextScopeState, last: 9, memMsg: arcB, extraMem: sceneA, activeLore: true, nowMs: 3000 }));
    assert.ok(historyTokens(t2a.messages) <= 220_000, `t2a held output ${historyTokens(t2a.messages)} must be <= 220000`);
    assert.equal(t2a.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true);
    // Edited reroll: sceneA -> sceneB AND all 4 pooled dynamic lorebooks disappear
    const t2b = await processRequestTurn(mkTurn({ prev: t2a.nextScopeState, last: 9, memMsg: arcB, extraMem: sceneB, activeLore: false, nowMs: 3500 }));
    assert.equal(t2b.outcome, 'auto_rebase', `debugLogging=${debugLogging} e2e-7 reroll must rebase`);
    assert.equal(t2b.reason, 'history_cutoff');
    assert.ok(historyTokens(t2b.messages) <= 220_000, `debugLogging=${debugLogging} e2e-7 reroll output ${historyTokens(t2b.messages)} must be <= 220000`);
    await s.saveScopeState(scopeKey, t2b.nextScopeState);
    const persistedJson = JSON.stringify(await s.getScopeState(scopeKey));
    assert.equal(persistedJson.includes('saturatedOverheadHold'), false);
    assert.equal(persistedJson.includes('resolveProvisionalCutoff'), false);
    const t3 = await processRequestTurn(mkTurn({ prev: t2b.nextScopeState, last: 10, memMsg: arcB, extraMem: sceneB, activeLore: false, nowMs: 4000 }));
    assert.notEqual(t3.outcome, 'auto_rebase', `debugLogging=${debugLogging} e2e-7 t3 expected non-rebase, got ${t3.outcome}/${t3.reason}`);
  }

  // E2E (8) (R2 MAJOR-1 Case B): Consecutive edited rerolls (Held -> shorter scene -> replay -> sceneB) must preserve ceiling
  for (const debugLogging of [true, false]) {
    const jev = makeMockRelocateJev();
    const s = createStorage(null);
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const sceneA = makeMutableLog('SceneLog', 14_500, 'A');
    const sceneShort = makeMutableLog('SceneLog', 5_500, 'A');
    const sceneB = makeMutableLog('SceneLog', 14_500, 'B');
    const scopeKey = `b1-e2e-8-${debugLogging}`;
    const t0 = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: null, last: 7, staticTok: 132_500, memMsg: arcA, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 1000 }));
    const t1 = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: t0.nextScopeState, last: 8, staticTok: 132_500, memMsg: arcB, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 2000 }));
    const t2Held = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: t1.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneA, debugLogging, jevFn: jev, nowMs: 3000 }));
    assert.ok(historyTokens(t2Held.messages) <= 220_000);
    assert.equal(t2Held.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true);
    const directB = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: t2Held.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 3100 }));
    assert.equal(directB.reason, 'history_cutoff');
    const shortArgs = makeE2eWithMem({ scopeKey, prev: t2Held.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneShort, debugLogging, jevFn: jev, nowMs: 3200 });
    const t2Short = await processRequestTurn(shortArgs);
    assert.ok(historyTokens(t2Short.messages) <= 220_000, `intermediate shorter reroll ${historyTokens(t2Short.messages)} must be <= 220000`);
    assert.equal(t2Short.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true, 'intermediate reroll must preserve provisionalCutoffHold');
    await s.saveScopeState(scopeKey, t2Short.nextScopeState);
    const reloadedShort = await s.getScopeState(scopeKey);
    const shortReplay = await processRequestTurn({ ...shortArgs, prevScopeState: reloadedShort, nowMs: 3300 });
    assert.equal(shortReplay.outcome, 'fast_path_replay');
    assert.equal(shortReplay.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true);
    const t2c = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: shortReplay.nextScopeState, last: 9, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 3500 }));
    assert.equal(t2c.outcome, 'auto_rebase', `debugLogging=${debugLogging} e2e-8 final reroll must rebase`);
    assert.equal(t2c.reason, 'history_cutoff');
    assert.equal(historyTokens(t2c.messages), historyTokens(directB.messages), 'must match direct Held -> sceneB output');
    assert.ok(historyTokens(t2c.messages) <= 220_000);
    const t3 = await processRequestTurn(makeE2eWithMem({ scopeKey, prev: t2c.nextScopeState, last: 10, staticTok: 132_500, memMsg: arcB, extraMem: sceneB, debugLogging, jevFn: jev, nowMs: 4000 }));
    assert.notEqual(t3.outcome, 'auto_rebase', `debugLogging=${debugLogging} e2e-8 t3 expected non-rebase, got ${t3.outcome}/${t3.reason}`);
  }

  // E2E (9) (R3 MAJOR-1): Late ceiling fallback when forced projection returns null (reactive-only safeguard)
  for (const debugLogging of [true, false]) {
    const jev = makeMockRelocateJev();
    const s = createStorage(null);
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const sceneA = makeMutableLog('SceneLog', 14_500, 'A');
    const entries = Array.from({ length: 5 }, (_, idx) => ({
      id: `r3-lb-${idx}`,
      key: `citadel_${idx}`,
      comment: `Northern province ${idx}`,
      content: `[Northern Province ${idx}] ${'Royal paladins stationed at the northern citadel of Eldoria. '.repeat(200)}`.slice(
        0,
        Math.floor(2500 * 3.8)
      ),
      alwaysActive: false,
    }));
    const scopeKey = `b1-e2e-9-${debugLogging}`;
    const mkTurn = ({ prev, last, memMsg, activeLore, nowMs }) => {
      const chatCount = last * 2 + 1;
      const chat = Array.from({ length: chatCount }, (_, i) => {
        const m = {
          role: i % 2 ? 'assistant' : 'user',
          memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
          content: '',
        };
        fillTok(m, i % 2 ? 7800 : 200, m.memo + ' ');
        return m;
      });
      const sysStatic = { role: 'system', content: '' };
      fillTok(sysStatic, 120_600, 'Static rules ');
      const ids = new Set(chat.map((m) => m.memo));
      return {
        scopeKey,
        prevScopeState: prev,
        currRawMessages: [
          sysStatic,
          memMsg,
          sceneA,
          ...activeLore.map((e) => ({ role: 'system', content: e.content })),
          ...chat,
        ],
        lorebookEntries: entries,
        lorebookCatalogLoaded: true,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          disabledChatIds: new Set(),
          chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
          chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
        },
        hostContextBudget: 200_000,
        settings: {
          ...DEFAULT_SETTINGS,
          ...RECOMMENDED_300K_SETTINGS,
          debugLogging,
          dynamicLorebookIsolation: true,
          tailOptimizationEnabled: false,
          adaptiveTailRefinement: false,
          maxDeltaTokens: 28_000,
        },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: jev,
        nowMs,
      };
    };
    const t0 = await processRequestTurn(mkTurn({ prev: null, last: 8, memMsg: arcA, activeLore: entries.slice(0, 4), nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff, `e2e-9-${debugLogging} t0 establishes cutoff`);
    const t1 = await processRequestTurn(mkTurn({ prev: t0.nextScopeState, last: 9, memMsg: arcB, activeLore: entries.slice(0, 4), nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const t2a = await processRequestTurn(mkTurn({ prev: t1.nextScopeState, last: 10, memMsg: arcB, activeLore: [], nowMs: 3000 }));
    assert.ok(historyTokens(t2a.messages) <= 220_000, `t2a held output ${historyTokens(t2a.messages)} must be <= 220000`);
    assert.equal(t2a.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true);
    const t2bArgs = mkTurn({ prev: t2a.nextScopeState, last: 10, memMsg: arcB, activeLore: entries.slice(4), nowMs: 3500 });
    assert.ok(historyTokens(t2bArgs.currRawMessages) > 230_000, 't2b raw must exceed reactive-only threshold (230K)');
    const t2b = await processRequestTurn(t2bArgs);
    assert.equal(t2b.outcome, 'auto_rebase', `debugLogging=${debugLogging} e2e-9 must rebase`);
    assert.equal(t2b.reason, 'saturated_hold_assembled_limit');
    assert.ok(historyTokens(t2b.messages) <= 220_000, `debugLogging=${debugLogging} e2e-9 output ${historyTokens(t2b.messages)} must be <= 220000`);
    assert.equal(t2b.nextScopeState.historyCutoff?.key, t2a.nextScopeState.historyCutoff?.key);
    assert.equal(t2b.nextScopeState.beforeLastTurn, null);
    assert.equal(t2b.messages.filter((m) => m.memo === 'u11').length, 1);
    await s.saveScopeState(scopeKey, t2b.nextScopeState);
    const reloaded = await s.getScopeState(scopeKey);
    const persistedJson = JSON.stringify(reloaded);
    assert.equal(persistedJson.includes('saturatedOverheadHold'), false);
    assert.equal(persistedJson.includes('resolveProvisionalCutoff'), false);
    const replay = await processRequestTurn({ ...t2bArgs, prevScopeState: reloaded, nowMs: 3800 });
    assert.equal(replay.outcome, 'fast_path_replay');
    assert.deepEqual(replay.messages, t2b.messages);
    assert.ok(historyTokens(replay.messages) <= 220_000);
  }
});

test('LIVE-1: assistant-active mixed history_cutoff preserves anchor, slides safely, and enforces B1/M1/m1/m2 guards', async () => {
  const makeRelocateJev = () => async ({ hunks }) => ({
    ok: true,
    callCount: 1,
    decisions: hunks.map((h) => {
      const l2 = h.candidates.find((c) => c.level === 'L2_section') || h.candidates[0];
      return {
        hunkId: h.id,
        action: 'relocate_to_tail',
        actionConfidence: 0.95,
        boundaryLevel: l2.level,
        sourceCategory: 'memory_summary',
        contradictionProbability: 0.05,
      };
    }),
    usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
    latencyMs: 5,
  });

  const makeTurn = (chat, prev, opts = {}) => {
    const {
      start = 0,
      mode = 'plain',
      step = 1,
      db = chat,
      post = [],
      budget = 270_000,
      rem = false,
      age = [],
      settings = {},
      prefix = PRE_CHAT,
      extraRaw = null,
      disabledIds = [],
      evaluateJevFn = makeRelocateJev(),
      nowMs = 1000,
    } = opts;
    const ids = new Set(db.map((m) => m.memo));
    const lastU = db.findLast((m) => m.role === 'user');
    let entries = chat.slice(start).map((m) => ({ ...m, ...(rem ? { removable: true } : {}) }));
    const tags = entries.filter(
      (m) =>
        (mode === 'all' || (mode === 'assistant' && m.role === 'assistant')) &&
        !(m === entries.at(-1) && m.role === 'user')
    );
    for (const m of entries) {
      if (age.includes(m.memo)) m.content += ' aged';
      if (!tags.includes(m)) continue;
      const n = (1 + tags.indexOf(m)) * step;
      m.content = `<${n} date="day">${m.content}</${n}>`;
    }
    if (extraRaw) entries = extraRaw(entries);
    return {
      scopeKey: 'live1-test',
      currRawMessages: [...prefix, ...entries, ...post],
      prevScopeState: prev,
      chatMessageIds: ids,
      chatMeta: {
        allChatIds: ids,
        storeMessageCount: db.length,
        disabledChatIds: new Set(disabledIds),
        chatIdToHash: new Map(db.map((m) => [m.memo, hashText(m.content)])),
        chatIdToIndex: new Map(db.map((m, i) => [m.memo, i])),
        lastActiveUserData: lastU?.content,
        lastActiveUserChatId: lastU?.memo,
      },
      settings: {
        ...DEFAULT_SETTINGS,
        debugLogging: true,
        dynamicLorebookIsolation: false,
        tailOptimizationEnabled: false,
        ...settings,
      },
      apiKey: 'test',
      hostContextBudget: budget,
      evaluateJevFn,
      nowMs,
    };
  };

  const runView = (args) =>
    projectHistory(
      args.currRawMessages,
      args.currRawMessages,
      args.prevScopeState,
      args.chatMessageIds,
      args.chatMeta,
      args.hostContextBudget,
      true,
      rawMessagesHash(args.currRawMessages),
      true,
      args.settings.historyCutoffMinKeepMessages,
      args.settings.maxDeltaTokens
    );

  const history = mixedTurn(13, null, 'plain', 13).currRawMessages.slice(2);
  const mkMsg = (memo, text) => ({
    role: memo[0] === 'a' ? 'assistant' : 'user',
    memo,
    content: text ?? `new ${memo}`,
  });
  const a14 = mkMsg('a14', 'reply a14 '.padEnd(4100, 'x'));
  const a15 = mkMsg('a15', 'reply a15 '.padEnd(4100, 'x'));
  const u15 = mkMsg('u15', 'next user u15');
  const h2 = [...history, a14];
  const h3a = [...h2, a15];
  const h3u = [...h3a, u15];
  const postCards = [
    { role: 'user', content: 'post card u1' },
    { role: 'assistant', content: 'post card a1' },
    { role: 'user', content: 'post card u2' },
  ];

  // 1) Retention (shape: 20), retained-slide (shape: 20), and consecutive assistant -> user transitions
  {
    const p0 = (await processRequestTurn(makeTurn(history.slice(0, -2), null))).nextScopeState;
    const baseArgs = makeTurn(history, p0, { start: 2, post: postCards });
    const baseRes = await processRequestTurn(baseArgs);
    assert.equal(baseRes.reason, 'history_cutoff');
    const anchor = baseRes.nextScopeState.historyCutoff;
    assert.equal(anchor?.mixed, 'plain');

    // U -> A (anchor found, shape 20) retains cutoff without rebase
    const t2Args = makeTurn(h2, baseRes.nextScopeState, { start: 4, post: postCards });
    const t2View = runView(t2Args);
    assert.equal(t2View.cutoffDiag.shape, 20);
    assert.equal(t2View.cutoffDiag.transition, 'retained');
    assert.equal(t2View.changed, false);
    assert.equal(t2View.state.historyCutoff?.key, anchor.key);
    assert.ok(t2View.state.chapterSourceHashes?.a14);
    const t2Res = await processRequestTurn(t2Args);
    assert.notEqual(t2Res.reason, 'history_cutoff');
    assert.equal(t2Res.prefixPreserved, true);
    assert.equal(t2Res.nextScopeState.historyCutoff?.key, anchor.key);
    assert.equal(t2Res.messages.at(-1)?.role, 'user', 'post cards preserve non-assistant tail');

    // Consecutive A1 -> A2 -> U2 keeps anchor and stores both assistant source hashes
    const t3aArgs = makeTurn(h3a, t2Res.nextScopeState, { start: 4, post: postCards });
    const t3aView = runView(t3aArgs);
    assert.equal(t3aView.cutoffDiag.shape, 20);
    assert.equal(t3aView.cutoffDiag.transition, 'retained');
    assert.equal(t3aView.changed, false);
    assert.ok(t3aView.state.chapterSourceHashes?.a14);
    assert.ok(t3aView.state.chapterSourceHashes?.a15);
    const t3aRes = await processRequestTurn(t3aArgs);
    assert.equal(t3aRes.nextScopeState.historyCutoff?.key, anchor.key);

    const t4uArgs = makeTurn(h3u, t3aRes.nextScopeState, { start: 4, post: postCards });
    const t4uView = runView(t4uArgs);
    assert.equal(t4uView.cutoffDiag.transition, 'retained');
    assert.equal(t4uView.state.historyCutoff?.key, anchor.key);

    // U -> A with anchor evicted by front-slide (shape 20) yields retained_slide on short run
    const slideStart = h2.findIndex((m) => `id:${m.memo}` === anchor.key) + 1;
    assert.ok(slideStart > 4, 'precondition: anchor must exist inside h2');
    const slideArgs = makeTurn(h2, baseRes.nextScopeState, { start: slideStart, post: postCards });
    const slideView = runView(slideArgs);
    assert.equal(slideView.cutoffDiag.shape, 20);
    assert.equal(slideView.cutoffDiag.transition, 'retained_slide');
    assert.equal(slideView.changed, false);
  }

  // 2) Fresh activation & advancement across all 3 mixed modes + plain non-mixed overlap_changed recovery
  const longHist = mixedTurn(40, null, 'plain', 40).currRawMessages.slice(2);
  const longH2 = [...longHist, mkMsg('a41', 'reply a41 '.padEnd(4100, 'x'))];
  const longH3u = [...longH2, mkMsg('u42', 'next user u42')];
  for (const mode of ['plain', 'assistant', 'all']) {
    const p0 = (await processRequestTurn(makeTurn(history.slice(0, -2), null, { mode }))).nextScopeState;
    const u1Args = makeTurn(history, p0, { mode, start: 2 });
    const u1Res = await processRequestTurn(u1Args);
    assert.equal(u1Res.nextScopeState.historyCutoff?.mixed, mode);

    // Fresh activation on assistant-active front-slide (no prior anchor)
    const freshSlideArgs = makeTurn(h2, p0, { mode, start: 4 });
    const freshView = runView(freshSlideArgs);
    assert.equal(freshView.cutoffDiag.shape, 20);
    assert.equal(freshView.cutoffDiag.transition, 'activated');
    assert.equal(freshView.state.historyCutoff?.mixed, mode);
    assert.ok(freshView.clean.some((m) => m.memo === 'a14'), `${mode} fresh activation must retain active assistant`);
    assert.ok(freshView.state.chapterSourceHashes?.a14, `${mode} fresh activation stores active assistant hash`);

    // Advancement on assistant-active front-slide preserves live ordinals on following user turn
    const p0Long = (await processRequestTurn(makeTurn(longHist.slice(0, -2), null, { mode }))).nextScopeState;
    const u1LongRes = await processRequestTurn(makeTurn(longHist, p0Long, { mode, start: 2 }));
    assert.equal(u1LongRes.nextScopeState.historyCutoff?.mixed, mode);
    const advStart = longH2.findIndex((m) => `id:${m.memo}` === u1LongRes.nextScopeState.historyCutoff.key) + 2;
    assert.ok(advStart > 2, 'precondition: cutoff anchor must exist inside longH2');
    const advArgs = makeTurn(longH2, u1LongRes.nextScopeState, { mode, start: advStart });
    const advView = runView(advArgs);
    assert.equal(advView.cutoffDiag.shape, 20);
    assert.equal(advView.cutoffDiag.transition, 'advanced');
    assert.equal(advView.state.historyCutoff?.mixed, mode);
    assert.ok(advView.clean.some((m) => m.memo === 'a41'), `${mode} advance must retain active assistant`);
    assert.ok(advView.state.chapterSourceHashes?.a41, `${mode} advance stores active assistant hash`);
    const advRes = await processRequestTurn(advArgs);
    const nextUserArgs = makeTurn(longH3u, advRes.nextScopeState, { mode, start: advStart });
    const nextUserView = runView(nextUserArgs);
    assert.equal(nextUserView.cutoffDiag.transition, 'retained');
    assert.equal(nextUserView.changed, false);
  }
  {
    // Non-mixed plain cutoff encountering overlap_changed front-slide on assistant-active turn recovers
    const baseChat = history.slice(0, -2);
    const pPlain = makeTurn(baseChat, null);
    const nonMixedAnchor = { key: 'id:u2', pinned: 0 };
    const prevPlain = {
      lastRawMessages: pPlain.currRawMessages,
      lastRawHash: rawMessagesHash(pPlain.currRawMessages),
      lastStoreMessageCount: baseChat.length,
      historyCutoff: nonMixedAnchor,
      chapterSourceHashes: Object.fromEntries(baseChat.map((m) => [m.memo, hashText(m.content)])),
    };
    const agedCurr = makeTurn(h2, prevPlain, { start: 4, age: ['a10'] });
    const recView = runView(agedCurr);
    assert.equal(recView.cutoffDiag.shape, 20);
    assert.equal(recView.cutoffDiag.transition, 'recovered');
    assert.equal(recView.state.historyCutoff?.mixed, 'plain');
    assert.equal(recView.cutoffDiag.proj?.recoveredOverlap, true);
  }

  // 3) B1 regression: deleted pending user (memo-only AND removable:true, with and without post cards)
  for (const rem of [false, true]) {
    for (const post of [[], postCards]) {
      const p0 = (await processRequestTurn(makeTurn(history.slice(0, -2), null, { rem, post }))).nextScopeState;
      const t1Res = await processRequestTurn(makeTurn(history, p0, { rem, post, start: 2 }));
      assert.equal(t1Res.nextScopeState.historyCutoff?.mixed, 'plain');
      const deletedMemo = history.at(-1).memo; // u14
      const dbWithoutU14 = h2.filter((m) => m.memo !== deletedMemo);
      const t2Args = makeTurn(dbWithoutU14, t1Res.nextScopeState, { rem, post, start: 4, db: dbWithoutU14 });
      const t2Res = await processRequestTurn(t2Args);
      assert.equal(t2Res.outcome, 'auto_rebase', `B1 rem=${rem} post=${post.length} must rebase`);
      assert.equal(t2Res.reason, 'past_chat_deleted', `B1 rem=${rem} post=${post.length} reason`);
      assert.equal(t2Res.messages.some((m) => m.memo === deletedMemo), false, 'deleted u14 must not appear in T2');
      const hNext = [...dbWithoutU14, a15];
      const t3Res = await processRequestTurn(
        makeTurn(hNext, t2Res.nextScopeState, { rem, post, start: 4, db: hNext })
      );
      assert.equal(t3Res.messages.some((m) => m.memo === deletedMemo), false, 'deleted u14 must not reappear in T3');
    }
  }

  // 4) M1 regression: same-ID active assistant render aging vs genuine DB edit
  {
    const p0 = (await processRequestTurn(makeTurn(history.slice(0, -2), null))).nextScopeState;
    const t1Res = await processRequestTurn(makeTurn(history, p0, { start: 2 }));
    const t2Res = await processRequestTurn(makeTurn(h2, t1Res.nextScopeState, { start: 4 }));

    // Render aging with unchanged DB hash must preserve live rendered text
    const agedArgs = makeTurn(h2, t2Res.nextScopeState, { start: 4, age: ['a14'] });
    const agedView = runView(agedArgs);
    assert.equal(agedView.transient, true);
    assert.equal(agedView.cutoffDiag.stop, 'continue');
    assert.equal(agedView.cutoffDiag.proj?.stop, 'reroll');
    assert.equal(
      agedView.clean.find((m) => m.memo === 'a14')?.content.endsWith(' aged'),
      true,
      'M1 must keep live rendered active assistant text'
    );
    assert.equal(
      Boolean(agedView.state.carriedChapterMemos?.includes('a14')),
      false,
      'M1 must never carry active assistant'
    );
    const agedRes = await processRequestTurn(agedArgs);
    assert.equal(agedRes.outcome, 'continue_transient');
    assert.equal(agedRes.reason, 'continue_passthrough_unchanged_state');
    assert.equal(agedRes.messages.find((m) => m.memo === 'a14')?.content.endsWith(' aged'), true);

    // Genuine DB edit on same-ID active assistant rejects with 'source' and preserves live text
    const editedH2 = [...history, mkMsg('a14', 'user edited a14 body '.padEnd(4100, 'y'))];
    const editArgs = makeTurn(editedH2, t2Res.nextScopeState, { start: 4 });
    const editView = runView(editArgs);
    assert.equal(editView.transient, true);
    assert.equal(editView.cutoffDiag.stop, 'continue');
    assert.equal(editView.cutoffDiag.proj?.stop, 'source');
    assert.equal(
      editView.clean.find((m) => m.memo === 'a14')?.content.startsWith('user edited a14 body'),
      true
    );
    const editRes = await processRequestTurn(editArgs);
    assert.equal(editRes.outcome, 'continue_transient');
    assert.equal(editRes.reason, 'continue_passthrough_unchanged_state');
    assert.equal(
      editRes.messages.find((m) => m.memo === 'a14')?.content.startsWith('user edited a14 body'),
      true
    );
  }

  // 5) m1 regression: identical retry after mixed assistant fail_open recovers once then replays
  {
    const mutatedPrefix = [
      { role: 'system', content: `${PRE_CHAT[0].content}\n\n## Live Update\nchanged pre-chat memory block` },
      PRE_CHAT[1],
    ];
    const p0 = (await processRequestTurn(makeTurn(history.slice(0, -2), null))).nextScopeState;
    const t1Res = await processRequestTurn(makeTurn(history, p0, { start: 2 }));
    const failJev = async () => ({
      ok: false,
      reason: 'http_error',
      httpStatus: 503,
      callCount: 1,
      error: 'transient 503',
    });
    const t2FailArgs = makeTurn(h2, t1Res.nextScopeState, {
      start: 4,
      prefix: mutatedPrefix,
      evaluateJevFn: failJev,
      nowMs: 2000,
    });
    const t2Fail = await processRequestTurn(t2FailArgs);
    assert.equal(t2Fail.outcome, 'fail_open');
    assert.equal(t2Fail.nextScopeState.historyCutoffPending, true);

    const changedPrefix = [
      { role: 'system', content: `${PRE_CHAT[0].content}\n\n## Live Update\nchanged pre-chat memory block 16:01` },
      PRE_CHAT[1],
    ];
    let changedContCalls = 0;
    const changedCont = await processRequestTurn(
      makeTurn(h2, t2Fail.nextScopeState, {
        start: 4,
        prefix: changedPrefix,
        evaluateJevFn: async () => {
          changedContCalls += 1;
          return failJev();
        },
        nowMs: 2500,
      })
    );
    assert.equal(changedCont.outcome, 'continue_transient');
    assert.equal(changedCont.reason, 'continue_passthrough_unchanged_state');
    assert.equal(changedContCalls, 0);
    assert.equal(changedCont.nextScopeState, t2Fail.nextScopeState);
    assert.equal(changedCont.nextScopeState.historyCutoffPending, true);

    const t2Retry1 = await processRequestTurn(
      makeTurn(h2, t2Fail.nextScopeState, { start: 4, prefix: mutatedPrefix, nowMs: 3000 })
    );
    assert.equal(t2Retry1.outcome, 'auto_rebase');
    assert.equal(t2Retry1.reason, 'history_cutoff');
    assert.equal(Boolean(t2Retry1.nextScopeState.historyCutoffPending), false);

    const t2Retry2 = await processRequestTurn(
      makeTurn(h2, t2Retry1.nextScopeState, { start: 4, prefix: mutatedPrefix, nowMs: 4000 })
    );
    assert.equal(t2Retry2.outcome, 'fast_path_replay');
  }

  // 6) m2 regression: transient same-ID assistant Continue skips provisional reroll recovery
  {
    const fillTok = (msg, targetTok, tag = msg.memo || 'Static') => {
      let len = Math.max(tag.length, Math.floor(targetTok * 3.8));
      while (estimateTokens(tag.padEnd(len, 'x')) < targetTok) len += 1;
      while (len > tag.length && estimateTokens(tag.padEnd(len, 'x')) > targetTok) len -= 1;
      msg.content = tag.padEnd(len, 'x');
      assert.equal(estimateTokens(msg.content), targetTok, `token fill mismatch for ${tag}`);
    };
    const makeMutableLog = (tag, tok, variant) => {
      const m = { role: 'system', content: '' };
      const prefix = `<memory>\n${tag}: ${variant} `;
      let len = Math.max(20, Math.floor(tok * 3.8));
      const build = (n) =>
        `${prefix}${(variant === 'A' ? 'Alpha calm record. ' : 'Bravo changed note. ').repeat(Math.ceil(n / 19)).slice(0, n)}\n</memory>`;
      while (estimateTokens(build(len)) < tok) len += 1;
      while (len > 20 && estimateTokens(build(len)) > tok) len -= 1;
      m.content = build(len);
      return m;
    };
    const makeM2Args = ({ prev, last, memMsg, extraMem, staticTok, asAssistant = false, nowMs }) => {
      const chatLen = last * 2 + (asAssistant ? 0 : 1);
      const chat = Array.from({ length: chatLen }, (_, i) => {
        const m = {
          role: i % 2 ? 'assistant' : 'user',
          memo: (i % 2 ? 'a' : 'u') + (1 + (i >> 1)),
          content: '',
        };
        fillTok(m, i % 2 ? 5800 : 200, `${m.memo} `);
        return m;
      });
      const ids = new Set(chat.map((m) => m.memo));
      const sysStatic = { role: 'system', content: '' };
      fillTok(sysStatic, staticTok, 'Static rules ');
      return {
        scopeKey: 'live1-m2',
        currRawMessages: [sysStatic, memMsg, ...(extraMem ? [extraMem] : []), ...chat],
        prevScopeState: prev,
        chatMessageIds: ids,
        chatMeta: {
          allChatIds: ids,
          storeMessageCount: ids.size,
          disabledChatIds: new Set(),
          chatIdToHash: new Map(chat.map((m) => [m.memo, hashText(m.content)])),
          chatIdToIndex: new Map(chat.map((m, i) => [m.memo, i])),
        },
        hostContextBudget: 200_000,
        settings: {
          ...DEFAULT_SETTINGS,
          debugLogging: true,
          dynamicLorebookIsolation: false,
          tailOptimizationEnabled: false,
          adaptiveTailRefinement: false,
          maxDeltaTokens: 28_000,
        },
        apiKey: 'sk-or-v1-test',
        evaluateJevFn: makeRelocateJev(),
        nowMs,
      };
    };
    const arcA = makeMutableLog('Arc', 12_500, 'A');
    const arcB = makeMutableLog('Arc', 12_500, 'B');
    const sceneA = makeMutableLog('Scene', 14_500, 'A');
    const sceneB = makeMutableLog('Scene', 14_500, 'B');
    const t0 = await processRequestTurn(makeM2Args({ prev: null, last: 7, memMsg: arcA, extraMem: sceneA, staticTok: 132_500, nowMs: 1000 }));
    assert.ok(t0.nextScopeState.historyCutoff);
    const t1 = await processRequestTurn(makeM2Args({ prev: t0.nextScopeState, last: 8, memMsg: arcB, extraMem: sceneA, staticTok: 132_500, nowMs: 2000 }));
    assert.equal(t1.outcome, 'relocated');
    const t2 = await processRequestTurn(makeM2Args({ prev: t1.nextScopeState, last: 9, memMsg: arcB, extraMem: sceneA, staticTok: 132_500, asAssistant: true, nowMs: 3000 }));
    assert.equal(t2.nextScopeState.beforeLastTurn?.provisionalCutoffHold, true);
    const contArgs = makeM2Args({ prev: t2.nextScopeState, last: 9, memMsg: arcB, extraMem: sceneB, staticTok: 132_500, asAssistant: true, nowMs: 3500 });
    const contView = runView(contArgs);
    assert.equal(contView.transient, true, 'same-ID assistant request must be classified transient');
    const fail503 = async () => ({
      ok: false,
      reason: 'http_error',
      httpStatus: 503,
      callCount: 1,
      error: 'transient 503',
    });
    for (const [label, fn] of [['ok', contArgs.evaluateJevFn], ['http_503', fail503]]) {
      let contJevCalls = 0;
      const contRes = await processRequestTurn({
        ...contArgs,
        evaluateJevFn: async (input) => {
          contJevCalls += 1;
          return fn(input);
        },
      });
      assert.equal(contRes.outcome, 'continue_transient', `m2 ${label} outcome`);
      assert.equal(contRes.reason, 'continue_passthrough_unchanged_state', `m2 ${label} reason`);
      assert.equal(contJevCalls, 0, `m2 ${label} must invoke 0 Jev calls`);
      assert.equal(contRes.nextScopeState, t2.nextScopeState, `m2 ${label} must keep prev state read-only`);
      assert.ok(historyTokens(contRes.messages) <= 220_000, `m2 ${label} transient Continue must stay within 110% ceiling`);
    }
  }

  // 7) Guard invariants: duplicate active ID, disabled active ID, and old.chapters shape_changed
  {
    const p0 = (await processRequestTurn(makeTurn(history.slice(0, -2), null))).nextScopeState;
    const t1Res = await processRequestTurn(makeTurn(history, p0, { start: 2 }));

    const disView = runView(makeTurn(h2, t1Res.nextScopeState, { start: 4, disabledIds: ['a14'] }));
    assert.equal(disView.cutoffDiag.proj?.stop, 'active');
    assert.equal(disView.state.historyCutoff, null);

    const dupView = runView(
      makeTurn(h2, t1Res.nextScopeState, {
        start: 4,
        extraRaw: (entries) => [{ role: 'assistant', memo: 'a14', content: 'dup earlier' }, ...entries],
      })
    );
    assert.equal(dupView.cutoffDiag.proj?.stop, 'active');
    assert.equal(dupView.state.historyCutoff, null);

    const chPrev = [
      { role: 'system', content: 'sys' },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: 'assistant',
        memo: `ch${i + 1}`,
        content: `<${i + 1}>chapter ${i + 1}</${i + 1}>`,
      })),
      { role: 'user', memo: 'cu1', content: 'go' },
    ];
    const chCurr = [...chPrev, { role: 'assistant', memo: 'ch11', content: '<11>chapter 11</11>' }];
    const chIds = new Set(chCurr.map((m) => m.memo).filter(Boolean));
    const chState = {
      lastRawMessages: chPrev,
      lastRawHash: rawMessagesHash(chPrev),
      historyCutoff: { key: 'id:ch1', pinned: 0, chapters: true },
      chapterSourceHashes: Object.fromEntries(chPrev.slice(1, -1).map((m) => [m.memo, hashText(m.content)])),
    };
    const chRes = projectHistory(
      chCurr,
      chCurr,
      chState,
      chIds,
      {
        allChatIds: chIds,
        disabledChatIds: new Set(),
        storeMessageCount: chIds.size,
        chatIdToHash: new Map(chCurr.filter((m) => m.memo).map((m) => [m.memo, hashText(m.content)])),
      },
      270_000,
      true,
      rawMessagesHash(chCurr),
      true
    );
    assert.equal(chRes.state.historyCutoff, null);
    assert.equal(chRes.cutoffDiag.stop, 'shape_changed');
  }
});
