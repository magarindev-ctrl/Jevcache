import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import {
  DEFAULT_SETTINGS,
  LOG_UPLOAD_URL,
  STORAGE_KEYS,
  VERSION,
  normalizeSettings,
} from '../src/config.js';
import { createJevcacheController } from '../src/main.js';
import { createCacheTelemetry } from '../src/telemetry.js';

const user = (content) => ({ role: 'user', content, memo: content.at(-1) });
const first = [user('a'.repeat(100))];
const changed = [user('b'.repeat(100))];
const ok = { ok: true, status: 201 };

function fixture(options = {}) {
  const wire = [];
  const sent = [];
  const ctrl = createJevcacheController(
    { getFetchLogs: async () => wire },
    {
      fetchFn: async (url, init) => {
        sent.push({ url, ...JSON.parse(init.body) });
        return ok;
      },
      ...options,
    }
  );
  async function report(messages, cached) {
    wire.unshift({
      url: 'https://example.org/chat',
      body: { messages },
      response: {
        id: String(wire.length),
        usage: {
          prompt_tokens: 100,
          prompt_tokens_details: { cached_tokens: cached },
        },
      },
    });
    assert.equal((await ctrl.scanServerCacheNow()).matched, 1);
    await flush();
  }
  return { ctrl, sent, wire, report };
}

test('v0.6.18: upload preserves numeric churn costs and pin enum, omitting private fields', async () => {
  const diag = {
    pinSyncFail: 'frozen_missing', churnDemotedSlots: 2,
    tailSlotDiff: [12345, 0, null].map((deltaTok, i) => ({ neg: [101, 1, 5][i], deltaTok })),
  };
  const details = {
    scopeKey: 'private', error: 'private', chatId: 'private',
    diag: { ...diag, text: 'private', tailSlotDiff: diag.tailSlotDiff.map((s) => ({ ...s, content: 'private' })) },
  };
  const sent = [];
  const logs = [{ event: 'request.auto_rebase', details }];
  const ctrl = createJevcacheController({
    pluginStorage: { getItem: (k) => k === STORAGE_KEYS.logs ? logs : null, setItem: () => true },
    nativeFetch: (_, init) => { sent.push(JSON.parse(init.body)); return ok; },
  });
  assert.equal((await ctrl.uploadLogs()).ok, true);
  assert.deepEqual(sent[0].logs[0].details, { diag });
});

test('manual upload uses nativeFetch, masks stored data and never logs itself', async () => {
  const store = new Map();
  const calls = [];
  const ctrl = createJevcacheController({
    pluginStorage: { getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) },
    nativeFetch(url, init) {
      calls.push({ url, ...init });
      return ok;
    },
  });
  assert.match((await ctrl.uploadLogs()).error, /없습니다/);
  assert.equal(calls.length, 0);
  await ctrl.saveSettings({ apiProvider: 'custom', debugLogging: false });
  store.set(STORAGE_KEYS.stats, {
    totalRequests: 7,
    lastResolvedModel: 'private',
    userId: 123,
  });
  const details = {
    apiKey: 'private',
    scopeKey: 'private',
    error: 'private',
    content: 'private',
    nested: { note: 'Bearer private-secret' },
    diag: {
      chatTailShape: [
        [41, 'a', 9000, 'non_chat'],
        [42, 'u', 20, 'active'],
      ],
      carriedChapters: 2,
    },
  };
  store.set(STORAGE_KEYS.logs, [{ event: 'request.fail_open', details }]);
  assert.equal((await ctrl.uploadLogs()).ok, true);
  const [req] = calls;
  assert.equal(req.url, LOG_UPLOAD_URL);
  assert.equal(req.method, 'POST');
  assert.deepEqual(req.headers, { 'Content-Type': 'application/json' });
  assert.equal(req.credentials, undefined);
  assert.doesNotMatch(req.body, /private|userId/);
  const { client, meta, logs } = JSON.parse(req.body);
  assert.deepEqual(client, { name: 'Jevcache', version: VERSION });
  assert.equal(meta.trigger, 'manual');
  assert.equal(meta.provider, 'custom');
  assert.equal(meta.debugLogging, false);
  assert.equal(meta.stats.totalRequests, 7);
  assert.equal(logs[0].details.apiKey, '[REDACTED]');
  assert.deepEqual(logs[0].details.diag, details.diag);
  assert.deepEqual(await ctrl.getLogs(), [{ event: 'request.fail_open', details }]);
});

test('browser fallback omits credentials and returns Korean HTTP, network and timeout errors', async (t) => {
  let reply;
  let init;
  t.mock.method(globalThis, 'fetch', (_, options) => {
    init = options;
    return reply();
  });
  const ctrl = createJevcacheController({});
  await ctrl.logHook('hook.test', 'test');
  for (const [status, message] of [
    [413, /너무 큽니다/],
    [401, /인증/],
    [429, /너무 많/],
    [503, /서버/],
  ]) {
    reply = () => ({ ok: false, status });
    assert.match((await ctrl.uploadLogs()).error, message);
  }
  assert.equal(init.credentials, 'omit');
  reply = () => {
    throw new Error('private');
  };
  assert.match((await ctrl.uploadLogs()).error, /네트워크/);
  reply = () => new Promise(() => {});
  t.mock.method(globalThis, 'setTimeout', (fn) => queueMicrotask(fn));
  assert.match((await ctrl.uploadLogs()).error, /초과/);
  assert.equal(init.signal.aborted, true);
  assert.equal((await ctrl.getLogs()).length, 1);
});

test('auto upload requires explicit opt-in and logging', async () => {
  assert.equal(DEFAULT_SETTINGS.autoUploadLogs, false);
  assert.equal(normalizeSettings({ autoUploadLogs: 'true' }).autoUploadLogs, false);
  for (const settings of [{}, { autoUploadLogs: true, debugLogging: false }]) {
    const { ctrl, sent, report } = fixture();
    await ctrl.logHook('hook.test', 'older');
    await ctrl.saveSettings(settings);
    await ctrl.saveApiKey('local-only');
    await ctrl.handleBeforeRequest(first);
    await ctrl.handleBeforeRequest(changed);
    await flush();
    assert.equal(sent.length, 0);
    await ctrl.requestFetchLogsPermission();
    await report(changed, 40);
    assert.equal(sent.length, 0);
  }
});

test('cold start and 80/60 boundaries stay quiet, reported 59% uploads both events', async () => {
  const { ctrl, wire, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true });
  await ctrl.saveApiKey('local-only');
  let reads = 0;
  wire.push({
    url: LOG_UPLOAD_URL,
    get response() {
      reads += 1;
    },
  });
  await ctrl.requestFetchLogsPermission();
  assert.equal(reads, 0);
  const start = await ctrl.handleBeforeRequest(first);
  assert.equal((await ctrl.getLogs())[0].event, 'request.baseline_created');
  wire.push({ url: LOG_UPLOAD_URL, body: { messages: start }, response: { usage: {} } });
  assert.equal((await ctrl.scanServerCacheNow()).matched, 0);
  assert.equal(reads, 0);
  await report(start, 0);
  await report(await ctrl.handleBeforeRequest([user('a'.repeat(80) + 'b'.repeat(20))]), 60);
  assert.equal((await ctrl.getLogs())[0].details.wirePrefixCharPct, 80);
  assert.equal(sent.length, 0);
  await report(await ctrl.handleBeforeRequest([user('a'.repeat(80) + 'c'.repeat(20))]), 59);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.reason, 'low_cache_hit');
  assert.equal(sent[0].url, LOG_UPLOAD_URL);
  assert.equal(sent[0].meta.metrics.hitPct, 59);
  assert.equal(sent[0].logs[0].event, 'response.cache_usage');
  assert.match(sent[0].logs[1].event, /^request\./);
});

test('missing keys suppress only automatic uploads across telemetry states', async () => {
  for (const mode of ['granted', 'ungranted', 'disabled']) {
    const { ctrl, sent, report } = fixture();
    await ctrl.saveSettings({ autoUploadLogs: true, serverCacheTelemetry: mode !== 'disabled' });
    if (mode === 'granted') await ctrl.requestFetchLogsPermission();
    const base = await ctrl.handleBeforeRequest(first);
    if (mode === 'granted') await report(base, 0);
    const out = await ctrl.handleBeforeRequest(changed);
    const [failure] = await ctrl.getLogs();
    assert.equal(failure.event, 'request.fail_open');
    assert.equal(failure.details.reason, 'missing_api_key');
    if (mode === 'granted') {
      await report(out, 0);
      assert.equal((await ctrl.getLogs())[0].details.hitPct, 0);
    }
    await flush();
    assert.equal(sent.length, 0);
    assert.equal((await ctrl.uploadLogs()).ok, true);
    assert.equal(sent[0].meta.trigger, 'manual');
  }
});

test('HTTP fail-open still uploads a low prefix', async () => {
  const uploads = [];
  const { ctrl } = fixture({
    fetchFn: async (url, init) => {
      if (url !== LOG_UPLOAD_URL) return { ok: false, status: 500 };
      uploads.push(JSON.parse(init.body));
      return ok;
    },
  });
  await ctrl.saveApiKey('local-only');
  await ctrl.saveSettings({ autoUploadLogs: true, serverCacheTelemetry: false });
  const rules = (day) => ({ role: 'system', content: 'Day ' + day + '\n' + 'rule '.repeat(80) });
  await ctrl.handleBeforeRequest([rules(1), ...first]);
  const reply = { role: 'assistant', memo: 'r', content: 'ok' };
  await ctrl.handleBeforeRequest([rules(2), ...first, reply, ...changed]);
  await flush();
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].logs[0].details.reason, 'http_error');
  const stage = uploads[0].logs[0].details.jev.stages[0];
  assert.equal(stage.httpStatus, 500);
  assert.ok(stage.batchBytes > 0);
  assert.equal(uploads[0].meta.reason, 'low_prefix');
});

test('wire-only prefix drop triggers even with a high cache hit', async () => {
  const { ctrl, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true });
  await ctrl.saveApiKey('local-only');
  await ctrl.requestFetchLogsPermission();
  const messages = [{ role: 'system', content: 'rule '.repeat(20) }, ...first];
  await report(await ctrl.handleBeforeRequest(messages), 0);
  const replay = await ctrl.handleBeforeRequest(messages);
  await report([{ role: 'system', content: 'extra' }, ...replay], 90);
  assert.equal(sent[0].meta.metrics.outboundPrefixCharPct, 100);
  assert.equal(sent[0].meta.metrics.wirePrefixCharPct, 0);
});

test('v0.6.14: [79] a stale wire across a gap cannot trigger low_prefix', async () => {
  const { ctrl, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true });
  await ctrl.saveApiKey('local-only');
  await ctrl.requestFetchLogsPermission();
  await report(await ctrl.handleBeforeRequest(changed), 0);
  const missed = [user('a'.repeat(97))];
  await ctrl.handleBeforeRequest(missed);
  const reply = { role: 'assistant', memo: 'r', content: 'ok' };
  await report(await ctrl.handleBeforeRequest([...missed, reply, user('c')]), 96);
  const [usage, req] = await ctrl.getLogs();
  assert.equal(req.details.diag.prefix.prefixCharPct, 97);
  assert.equal(usage.details.hitPct, 96);
  assert.equal(usage.details.wirePrefixCharPct, null);
  assert.equal(sent.length, 0);
});

test('low outbound prefix waits for telemetry, including a failed match', async (t) => {
  const { ctrl, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true });
  await ctrl.saveApiKey('local-only');
  await ctrl.requestFetchLogsPermission();
  await report(await ctrl.handleBeforeRequest(first), 0);
  await ctrl.handleBeforeRequest(changed);
  await flush();
  assert.equal(sent.length, 0);
  const timeout = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) =>
    ms < 3000 ? queueMicrotask(fn) : timeout(fn, ms)
  );
  assert.equal(ctrl.handleAfterRequest('reply'), 'reply');
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.metrics.outboundPrefixCharPct, 0);
  assert.equal(sent[0].logs[0].details.evidence, 'unavailable');
});

test('ungranted or disabled telemetry uploads immediately without blocking, with shared dedupe', async () => {
  for (const serverCacheTelemetry of [true, false]) {
    let clock = 0;
    const calls = [];
    let finish;
    const { ctrl } = fixture({
      nowFn: () => clock,
      fetchFn: (_, init) => {
        calls.push(JSON.parse(init.body));
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    await ctrl.saveSettings({ autoUploadLogs: true, serverCacheTelemetry });
    await ctrl.saveApiKey('local-only');
    await ctrl.handleBeforeRequest(first);
    await ctrl.handleBeforeRequest(changed);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].meta.trigger, 'auto');
    assert.equal(calls[0].meta.reason, 'low_prefix');
    assert.equal((await ctrl.uploadLogs()).ok, false);
    finish(ok);
    await flush();
    const auto = {
      trigger: 'auto',
      reason: 'low_prefix',
      metrics: { outboundPrefixCharPct: 0 },
    };
    clock = 60_000;
    assert.equal((await ctrl.uploadLogs(auto)).ok, false);
    await ctrl.logHook('hook.new', 'test');
    const next = ctrl.uploadLogs(auto);
    await flush();
    assert.equal(calls.length, 2);
    finish(ok);
    await next;
    clock += 59_999;
    await ctrl.handleBeforeRequest(first);
    await flush();
    assert.equal(calls.length, 2);
  }
});

async function autoFixture(mode) {
  const { ctrl, sent, report } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true, serverCacheTelemetry: mode !== 'disabled' });
  await ctrl.saveApiKey('local-only');
  if (mode === 'granted') await ctrl.requestFetchLogsPermission();

  async function send(messages, reason, hit = 99) {
    const out = await ctrl.handleBeforeRequest(messages);
    assert.equal((await ctrl.getLogs())[0].details.reason, reason);
    await flush();
    if (mode === 'granted' && hit !== null) await report(out, hit);
    return out;
  }
  const toggle = async (enabled) =>
    ctrl.saveSettings({ ...(await ctrl.getSettings()), tailOptimizationEnabled: enabled });
  await send(first, 'no_previous_baseline', 0);
  return { ctrl, sent, report, send, toggle };
}

test('baseline rerolls and isolated expected rebases suppress both low metrics', async () => {
  for (const mode of ['granted', 'ungranted', 'disabled']) {
    const { send, toggle, sent } = await autoFixture(mode);
    await send([user('x'.repeat(99) + 'a')], 'baseline_turn_rerolled', 0);
    assert.equal(sent.length, 0);
    await toggle(false);
    await send(changed, 'tail_optimization_toggled', 0);
    assert.equal(sent.length, 0);
  }
});

test('v0.7.6-m1: single prechat_cards_moved_to_chat rebase suppresses low-prefix auto-upload', async () => {
  const pre = Array.from({ length: 4 }, (_, i) => ({
    role: 'system',
    content: `SYS_${i}: ` + 'Static rule. '.repeat(12),
  }));
  const card = {
    role: 'user',
    content: 'MOVED_CARD: ' + 'Substantial moved depth card content. '.repeat(55),
  };
  const opening = { role: 'assistant', removable: true, content: 'Opening scene. '.repeat(10) };
  const u1 = { role: 'user', memo: 'u1', content: 'Turn 1' };
  const a1 = { role: 'assistant', memo: 'a1', content: 'Reply 1' };
  const u2 = { role: 'user', memo: 'u2', content: 'Turn 2' };
  const post = [{ role: 'user', content: 'Post directive' }];

  const { ctrl, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true, serverCacheTelemetry: false });
  await ctrl.saveApiKey('local-only');
  await ctrl.handleBeforeRequest([...pre, card, opening, u1, ...post]);
  await ctrl.handleBeforeRequest([...pre, opening, u1, card, a1, u2, ...post]);
  await flush();
  const topLog = (await ctrl.getLogs())[0];
  assert.equal(topLog.event, 'request.auto_rebase');
  assert.equal(topLog.details.reason, 'prechat_cards_moved_to_chat');
  assert.ok(topLog.details.diag.prefix.prefixCharPct < 80);
  assert.equal(sent.length, 0);
});

test('one suspicious rebase still uploads on a low prefix', async () => {
  for (const mode of ['granted', 'disabled']) {
    const { send, sent } = await autoFixture(mode);
    await send(changed, 'context_window_shifted');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].meta.reason, 'low_prefix');
    assert.equal(sent[0].meta.metrics.rebaseReason, 'context_window_shifted');
  }
});

async function rebasePair(mode, pattern) {
  const f = await autoFixture(mode);
  const chat = [...changed];
  await f.toggle(false);
  await f.send(chat, 'tail_optimization_toggled', 0);
  if (pattern === 'alternating') {
    chat.push({ role: 'assistant', content: 'ok', memo: 'a1' }, user('c'));
    await f.send(chat, 'exact_prefix_match');
  }
  assert.equal(f.sent.length, 0);
  await f.toggle(true);
  chat.push({ role: 'assistant', content: 'yes', memo: 'a2' }, user('d'));
  const out = await f.send(chat, 'tail_optimization_toggled', null);
  return { ...f, out };
}

test('repeated rebases upload at high prefix and hit rates, waiting only when granted', async () => {
  for (const mode of ['granted', 'ungranted', 'disabled']) {
    for (const pattern of ['consecutive', 'alternating']) {
      const { out, report, send, sent } = await rebasePair(mode, pattern);
      if (mode === 'granted') {
        assert.equal(sent.length, 0);
        // Advance the same scope before the pending rebase response arrives.
        await send(
          [...out, { role: 'assistant', content: 'ok', memo: 'a3' }, user('e')],
          'exact_prefix_match',
          null
        );
        await report(out, 99);
        assert.equal(sent[0].logs[0].event, 'response.cache_usage');
      }
      assert.equal(sent.length, 1);
      const { reason, metrics } = sent[0].meta;
      assert.equal(reason, 'rebase_' + pattern);
      assert.ok(metrics.outboundPrefixCharPct >= 80);
      assert.equal(metrics.rebasePattern, pattern);
      assert.equal(metrics.rebaseReason, 'tail_optimization_toggled');
    }
  }
});

test('postLogBatch preserves safe match diagnostics for all three output hooks', async (t) => {
  const timeout = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) =>
    ms < 3000 ? queueMicrotask(fn) : timeout(fn, ms)
  );
  for (const [trigger, hook] of [
    ['chat_output', 'handleChatOutput'],
    ['after_request', 'handleAfterRequest'],
    ['script_output', 'handleScriptOutput'],
  ]) {
    const { ctrl, wire, sent } = fixture();
    t.after(() => ctrl.disposeTelemetry());
    await ctrl.requestFetchLogsPermission();
    await ctrl.handleBeforeRequest(first);
    await ctrl.scanServerCacheNow();
    wire.push(
      { url: 'https://private.example', body: { prompt_chat: 'private-text' } },
      { body: { messages: [user('private-content')] }, response: { id: 'private-id' } }
    );
    ctrl[hook](trigger === 'chat_output' ? {} : 'private-reply');
    await flush();
    const { matchDiag } = (await ctrl.getLogs())[0].details;
    assert.equal(matchDiag.trigger, trigger);
    assert.equal(matchDiag.unparsed.prompt_chat, 1);
    assert.deepEqual(matchDiag.wireShapes, [['openai', 1, 0]]);
    assert.equal((await ctrl.uploadLogs()).ok, true);
    assert.deepEqual(sent[0].logs[0].details.matchDiag, matchDiag);
    assert.doesNotMatch(JSON.stringify(sent[0]), /private/);
  }
});

test('failed telemetry match keeps the original rebase pattern and usage reason', async (t) => {
  const { ctrl, sent } = await rebasePair('granted', 'consecutive');
  assert.equal(sent.length, 0);
  const timeout = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) =>
    ms < 3000 ? queueMicrotask(fn) : timeout(fn, ms)
  );
  ctrl.handleAfterRequest('reply');
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.reason, 'rebase_consecutive');
  assert.equal(sent[0].meta.metrics.rebaseReason, 'tail_optimization_toggled');
  assert.equal(sent[0].logs[0].details.evidence, 'unavailable');
  assert.equal(sent[0].logs[0].details.reason, 'no_matching_fetch_log');
});

test('v0.7.17-m4: upload serialization strips legacy string room hashes while retaining numeric room IDs', async () => {
  const { STORAGE_KEYS, hashText } = await import('../src/config.js');
  const legacyHash = hashText('char:demo:chat:legacy-room');
  const logs = [
    {
      time: '2026-12-24T01:00:00.000Z',
      severity: 'warn',
      event: 'scope.save_failed',
      details: { v: '0.7.16', room: legacyHash },
    },
    {
      time: '2026-12-25T01:00:00.000Z',
      severity: 'warn',
      event: 'scope.save_failed',
      details: { v: '0.7.17', room: 1 },
    },
  ];
  let uploadedRaw = '';
  let uploaded = null;
  const ctrl = createJevcacheController({
    pluginStorage: {
      getItem: (k) => (k === STORAGE_KEYS.logs ? logs : null),
      setItem: () => true,
    },
    nativeFetch: async (_url, init) => {
      uploadedRaw = init.body;
      uploaded = JSON.parse(init.body);
      return { ok: true, status: 201 };
    },
  });
  const res = await ctrl.uploadLogs();
  assert.equal(res.ok, true);
  assert.equal(uploadedRaw.includes(legacyHash), false, 'legacy 16-hex room hash must be stripped on upload');
  assert.equal(Object.hasOwn(uploaded.logs[0].details, 'room'), false);
  assert.equal(uploaded.logs[1].details.room, 1);
  await ctrl.disposeTelemetry();
});

test('manual reset discards a pending pattern before the next baseline', async () => {
  const { ctrl, send, toggle, sent } = await rebasePair('granted', 'consecutive');
  assert.equal(ctrl.getTelemetryStatus().pendingAttempts, 1);
  await ctrl.manualResetCurrentScope();
  assert.equal(ctrl.getTelemetryStatus().pendingAttempts, 0);
  await send(first, 'no_previous_baseline', 0);
  await toggle(false);
  await send(changed, 'tail_optimization_toggled', 0);
  assert.equal(sent.length, 0);
});

test('only real turns advance scoped rebase history, and TTL and resets break it', () => {
  let now = 0;
  const tele = createCacheTelemetry({ nowFn: () => now });
  const settings = { autoUploadLogs: true, implicitTtlSeconds: 60 };
  const turn = (outcome, requestReason, scopeKey = 'A') =>
    tele.observeOutbound({ scopeKey, messages: first, outcome, requestReason, settings })
      .uploadInfo.rebasePattern;
  const rebase = (key = 'A') => turn('auto_rebase', 'history_cutoff', key);

  assert.equal(rebase(), null);
  assert.equal(rebase('B'), null);
  for (const outcome of [
    'recent_replay',
    'fast_path_replay',
    'continue_transient',
    'reentrant_own_output_sealed',
    'auxiliary_plugin_request',
  ]) {
    assert.equal(turn(outcome), null);
  }
  turn('fast_path', 'reroll_fast_path');
  turn('baseline_created', 'baseline_turn_rerolled');
  assert.equal(rebase(), 'consecutive');
  turn('relocated');
  turn('recent_replay');
  assert.equal(turn('auto_rebase', 'delta_tokens_limit'), 'alternating');
  turn('fast_path');
  turn('frozen_noise_ignored');
  assert.equal(rebase(), null);
  assert.equal(turn('auto_rebase', 'implicit_ttl_expired'), null);
  assert.equal(rebase(), null);
  tele.resetScope('A');
  assert.equal(rebase(), null);
  assert.equal(rebase('B'), 'consecutive');
  tele.resetScope();
  assert.equal(rebase('B'), null);
  now += 60_000;
  assert.equal(rebase('B'), null);
  settings.implicitTtlSeconds = 0;
  now += 60_000;
  assert.equal(rebase('B'), 'consecutive');
  for (let i = 0; i < 30; i++) rebase('room' + i);
  assert.equal(rebase('B'), null);
});

test('header, shared busy buttons, saved opt-in and recommended reset', async (t) => {
  function node(tag) {
    return {
      tag,
      children: [],
      appendChild(child) {
        this.children.push(child);
      },
      addEventListener(type, fn) {
        this[type] = fn;
      },
      setAttribute(k, v) {
        this[k] = v;
      },
    };
  }
  const body = node('body');
  t.after(() => {
    delete globalThis.document;
  });
  globalThis.document = {
    body,
    head: node('head'),
    getElementById: () => null,
    createElement: node,
    createDocumentFragment: node,
    createTextNode: (textContent) => ({ ...node('text'), textContent }),
  };
  const walk = (el) => [el, ...el.children.flatMap(walk)];
  const all = () => walk(body.children.at(-1));
  const find = (text) => all().find((el) => el.textContent === text);
  let finish;
  const { ctrl } = fixture({
    fetchFn: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await ctrl.openPanel();
  const header = all().find((el) => el.className === 'jc-header');
  assert.ok(walk(header).includes(find('로그 송신')));
  assert.equal(find('로그 송신').disabled, true);
  await ctrl.logHook('hook.test', 'test');
  await ctrl.openPanel();
  const label = all().find((el) =>
    el.children.some((c) => c.textContent?.startsWith('저캐싱 자동'))
  );
  const box = label.children[0];
  assert.equal(box.checked, false);
  box.change({ target: { checked: true } });
  await find('설정 저장').click();
  await find('추천 설정 초기화 (300K/60K)').click();
  assert.equal((await ctrl.getSettings()).autoUploadLogs, true);
  await find('진단 로그 (1)').click();
  const buttons = all().filter((el) => el.textContent === '로그 송신');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].click, buttons[1].click);
  const pending = buttons[0].click();
  await flush();
  assert.ok(buttons.every((b) => b.disabled && b.textContent === '송신 중…'));
  finish(ok);
  await pending;
  assert.ok(buttons.every((b) => !b.disabled && b.textContent === '로그 송신'));
});

test('v0.7.0-B3: suppresses high-prefix normal history_cutoff alternating rebase while keeping consecutive and non-cutoff alternating', async () => {
  const pre = [
    { role: 'system', content: 'P'.repeat(250_000) },
    { role: 'system', content: '[Start a new chat]', memo: 'NewChat' },
  ];
  const block = Array.from({ length: 240 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn-${i} ` + 'narrative '.repeat(40),
    memo: `m${i}`,
    removable: true,
  }));
  const active = { role: 'user', content: 'continue scene', memo: 'u_active', removable: true };

  for (const mode of ['granted', 'disabled']) {
    const { ctrl, sent, report } = fixture();
    await ctrl.saveSettings({
      autoUploadLogs: true,
      serverCacheTelemetry: mode !== 'disabled',
      tailOptimizationEnabled: false,
      dynamicLorebookIsolation: false,
    });
    await ctrl.saveApiKey('local-only');
    if (mode === 'granted') await ctrl.requestFetchLogsPermission();

    const send = async (messages, expectedReason, hit = 99) => {
      const out = await ctrl.handleBeforeRequest(messages);
      const log = (await ctrl.getLogs())[0];
      assert.equal(log.details.reason, expectedReason);
      await flush();
      if (mode === 'granted' && hit !== null) await report(out, hit);
      return out;
    };

    // Case 1: alternating history_cutoff with high prefix & high hit -> suppressed!
    await send([...pre, ...block.slice(0, 80), active], 'no_previous_baseline', 0);
    await send([...pre, ...block.slice(2, 82), active], 'history_cutoff', 95);
    assert.equal(sent.length, 0);

    const active2 = { role: 'user', content: 'continue scene 2', memo: 'u_active2', removable: true };
    // One successful turn bridges gap=1
    await send([...pre, ...block.slice(2, 82), active, active2], 'exact_prefix_match', 95);
    assert.equal(sent.length, 0);

    // Second history_cutoff (evicts previous cutoff anchor) -> alternating with high prefix & high hit -> suppressed!
    await send([...pre, ...block.slice(70, 150), active, active2], 'history_cutoff', 95);
    assert.equal(sent.length, 0, `${mode}: high-Out normal history_cutoff alternating must not auto-upload`);

    // Case 2: immediate consecutive history_cutoff -> still uploads!
    const f2 = fixture();
    await f2.ctrl.saveSettings({
      autoUploadLogs: true,
      serverCacheTelemetry: mode !== 'disabled',
      tailOptimizationEnabled: false,
      dynamicLorebookIsolation: false,
    });
    await f2.ctrl.saveApiKey('local-only');
    if (mode === 'granted') await f2.ctrl.requestFetchLogsPermission();
    const send2 = async (messages, expectedReason, hit = 99) => {
      const out = await f2.ctrl.handleBeforeRequest(messages);
      const log = (await f2.ctrl.getLogs())[0];
      assert.equal(log.details.reason, expectedReason);
      await flush();
      if (mode === 'granted' && hit !== null) await f2.report(out, hit);
      return out;
    };
    await send2([...pre, ...block.slice(0, 80), active], 'no_previous_baseline', 0);
    await send2([...pre, ...block.slice(2, 82), active], 'history_cutoff', 95);
    assert.equal(f2.sent.length, 0);
    await send2([...pre, ...block.slice(70, 150), active], 'history_cutoff', 95);
    assert.equal(f2.sent.length, 1, `${mode}: consecutive history_cutoff must still auto-upload`);
    assert.equal(f2.sent[0].meta.reason, 'rebase_consecutive');
    assert.equal(f2.sent[0].meta.metrics.rebaseReason, 'history_cutoff');
  }
});

test('v0.7.11: low-prefix reentrant_own_output_sealed does not trigger auto-upload in local or telemetry mode', async () => {
  const sys = (content, extra = {}) => ({ role: 'system', content, ...extra });
  const usr = (content, extra = {}) => ({ role: 'user', content, ...extra });
  const NEW_CHAT = sys('[Start a new chat]', { memo: 'NewChat' });
  const pre = [
    sys('Base rules. '.repeat(200)),
    usr('Static block A. '.repeat(40)),
    usr('Static block B. '.repeat(40)),
    usr('Static block C. '.repeat(40)),
    usr('Static block D. '.repeat(40)),
    usr('Static block E. '.repeat(40)),
    NEW_CHAT,
  ];
  const active = usr('Hello scene', { memo: 'u1', removable: true });

  for (const mode of ['disabled', 'granted']) {
    const { ctrl, sent, report } = fixture();
    await ctrl.saveSettings({
      autoUploadLogs: true,
      debugLogging: true,
      serverCacheTelemetry: mode === 'granted',
      tailOptimizationEnabled: false,
      dynamicLorebookIsolation: false,
    });
    await ctrl.saveApiKey('local-only');
    if (mode === 'granted') await ctrl.requestFetchLogsPermission();

    const baseOut = await ctrl.handleBeforeRequest([...pre, active], 'model');
    assert.equal((await ctrl.getLogs())[0].details.reason, 'no_previous_baseline');
    assert.equal(baseOut.slice(0, 7).every((m) => m.role === 'system'), true);
    await flush();
    if (mode === 'granted') await report(baseOut, 0);

    // Mutate leading system message so outbound prefix drops well below 50% while staying re-entrant.
    const sib = baseOut.map((m, i) => (i === 0 ? { ...m, content: 'Sibling override. '.repeat(180) } : m));
    await ctrl.handleBeforeRequest(sib, 'model');
    const reLog = (await ctrl.getLogs())[0];
    assert.equal(reLog.event, 'request.passthrough');
    assert.equal(reLog.details.reason, 'reentrant_own_output_sealed');
    assert.ok(reLog.details.prefix.prefixCharPct < 50);
    await flush();

    if (mode === 'granted') await report(sib, 0);
    assert.equal(sent.length, 0, `${mode}: reentrant_own_output_sealed must never trigger auto-upload`);
  }
});

test('v0.7.19-P2: compact wire lower bound suppresses low_prefix-only upload when outbound >= 80 while keeping low_cache_hit and non-compact drops', async () => {
  const sysPrefix = { role: 'system', content: 'P'.repeat(700) };
  const chatTurn = { role: 'user', memo: 'u1', content: 'hi' };
  const post1 = { role: 'user', content: 'A'.repeat(250) + '1'.repeat(50) };
  const post2 = { role: 'user', content: 'A'.repeat(250) + '2'.repeat(50) };

  const runCompactScenario = async (hitPct) => {
    const local = new Map();
    const plugin = new Map();
    const wire = [];
    const sent = [];
    const driver = {
      async getItem(k) {
        return local.has(k) ? structuredClone(local.get(k)) : null;
      },
      async setItem(k, v) {
        local.set(k, structuredClone(v));
        return true;
      },
      async removeItem(k) {
        local.delete(k);
        return true;
      },
    };
    const pluginStorage = {
      async getItem(k) {
        return plugin.has(k) ? structuredClone(plugin.get(k)) : null;
      },
      async setItem(k, v) {
        plugin.set(k, structuredClone(v));
        return true;
      },
    };
    const makeCtrl = () =>
      createJevcacheController(
        { getFetchLogs: async () => wire, getLocalPluginStorage: async () => driver, pluginStorage },
        {
          fetchFn: async (url, init) => {
            sent.push({ url, ...JSON.parse(init.body) });
            return ok;
          },
        }
      );
    const report = async (ctrl, messages, cached) => {
      wire.unshift({
        url: 'https://example.org/chat',
        body: { messages },
        response: {
          id: String(wire.length),
          usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: cached } },
        },
      });
      assert.equal((await ctrl.scanServerCacheNow()).matched, 1);
      await flush();
    };

    const c1 = makeCtrl();
    await c1.saveSettings({ autoUploadLogs: true, debugLogging: true, serverCacheTelemetry: true, tailOptimizationEnabled: false });
    await c1.saveApiKey('local-only');
    await c1.requestFetchLogsPermission();
    const a1 = { role: 'assistant', memo: 'a1', content: 'ok' };
    const u2 = { role: 'user', memo: 'u2', content: 'go' };
    await c1.handleBeforeRequest([sysPrefix, chatTurn, post1]);
    const out1 = await c1.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, post1]);
    await report(c1, out1, 0);
    sent.length = 0; // isolate turn 2 upload decision

    // Simulate reload so turn 2 compares against the compact persisted wire snapshot.
    const c2 = makeCtrl();
    await c2.requestFetchLogsPermission();
    const out2 = await c2.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, post2]);
    await report(c2, out2, hitPct);
    const usage = (await c2.getLogs()).find((e) => e.event === 'response.cache_usage');
    return { sent, usage };
  };

  // 1) Healthy hit (75%) + outbound >= 80% + compact wire < 80% -> NO upload.
  const okCase = await runCompactScenario(75);
  assert.equal(okCase.usage.details.wireFirstDiff?.compact, true);
  assert.ok(okCase.usage.details.wirePrefixCharPct < 80);
  assert.equal(okCase.sent.length, 0);

  // 2) Low hit (45%) + compact wire < 80% -> still uploads as low_cache_hit.
  const lowHitCase = await runCompactScenario(45);
  assert.equal(lowHitCase.usage.details.wireFirstDiff?.compact, true);
  assert.equal(lowHitCase.sent.length, 1);
  assert.equal(lowHitCase.sent[0].meta.reason, 'low_cache_hit');

  // 3) Non-compact wire drop (< 80%, compact absent) + high hit -> still uploads as low_prefix.
  const { ctrl, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true, serverCacheTelemetry: true });
  await ctrl.saveApiKey('local-only');
  await ctrl.requestFetchLogsPermission();
  const baseOut = await ctrl.handleBeforeRequest([sysPrefix, ...first]);
  await report(baseOut, 0);
  const nextOut = await ctrl.handleBeforeRequest([sysPrefix, ...first]);
  await report([{ role: 'system', content: 'extra' }, ...nextOut], 85);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.reason, 'low_prefix');
});

test('v0.7.19-C3: healthy low_prefix auto-uploads are suppressed per scope for 60m until health changes', async () => {
  let now = 1_000_000;
  let uploadOk = true;
  let activeChatIdx = 0;
  const wire = [];
  const sent = [];
  const ctrl = createJevcacheController(
    {
      getFetchLogs: async () => wire,
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => activeChatIdx,
      getChatFromIndex: async (_, idx) => ({
        id: idx === 0 ? 'room-a' : 'room-b',
        message: [],
      }),
    },
    {
      nowFn: () => now,
      fetchFn: async (url, init) => {
        sent.push({ url, ...JSON.parse(init.body) });
        return uploadOk ? ok : { ok: false, status: 500 };
      },
    }
  );
  await ctrl.saveSettings({
    autoUploadLogs: true,
    debugLogging: true,
    serverCacheTelemetry: true,
    tailOptimizationEnabled: false,
  });
  await ctrl.saveApiKey('local-only');
  await ctrl.requestFetchLogsPermission();

  const reportAt = async (messages, cached, prompt = 100) => {
    wire.unshift({
      url: 'https://example.org/chat',
      body: { messages },
      response: {
        id: `id-${wire.length}-${now}`,
        usage:
          cached === null
            ? { prompt_tokens: prompt }
            : { prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: cached } },
      },
    });
    assert.equal((await ctrl.scanServerCacheNow()).matched, 1);
    await flush();
  };

  // Helper matching Cluster #7: healthy hit (>= 60%) with outbound & wire prefix both below 80%
  // (e.g. ~70% prefix due to dynamic post tail changing each turn, zero wire drop below outbound).
  const sysPrefix = { role: 'system', content: 'S'.repeat(120) };
  const chatTurn = { role: 'user', memo: 'c1', content: 'C'.repeat(16) };
  const a1 = { role: 'assistant', memo: 'a1', content: 'ok' };
  const u2 = { role: 'user', memo: 'u2', content: 'go' };
  const postOf = (ch) => ({ role: 'system', content: ch.repeat(60) });
  const postOfDrop = (ch) => ({ role: 'system', content: ch.repeat(76) }); // ~64.8% prefix

  // Baseline + Turn 1 on room-a (establishes prefix_kept epoch without baseline_turn_rerolled).
  const baseA = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, postOf('A')]);
  await reportAt(baseA, 0);
  sent.length = 0;

  // 1) First upload fails -> must NOT suppress next healthy low_prefix upload.
  uploadOk = false;
  now += 6 * 60 * 1000;
  const out1 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('B')]);
  await reportAt(out1, 76); // outbound & wire prefix ~70%, hit 76%
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.reason, 'low_prefix');

  // 2) Upload succeeds -> records suppression for room-a (minPrefix ~70, hit 76).
  uploadOk = true;
  now += 6 * 60 * 1000;
  const out2 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('C')]);
  await reportAt(out2, 76);
  assert.equal(sent.length, 2);

  // 3) Repeated healthy low_prefix within 60m (prefix ~70 >= 65, hit 70 >= 66) -> SUPPRESSED.
  now += 6 * 60 * 1000;
  const out3 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('D')]);
  await reportAt(out3, 70);
  assert.equal(sent.length, 2);

  // 4) Different scope (room-b) is isolated -> UPLOADS.
  activeChatIdx = 1;
  now += 6 * 60 * 1000;
  const bBase = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, postOf('A')]);
  await reportAt(bBase, 0);
  const bOut = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('B')]);
  await reportAt(bOut, 76);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].meta.reason, 'low_prefix');

  // 5) Back on room-a: prefix drops >= 5pp (~64.8 < ~70 - 5) -> RESUMES upload.
  activeChatIdx = 0;
  now += 6 * 60 * 1000;
  const out5 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOfDrop('E')]);
  await reportAt(out5, 76);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].meta.reason, 'low_prefix');

  // 6) Hit drops >= 10pp (65 < 76 - 10) -> RESUMES upload.
  now += 6 * 60 * 1000;
  const out6 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOfDrop('F')]);
  await reportAt(out6, 65);
  assert.equal(sent.length, 5);
  assert.equal(sent[4].meta.reason, 'low_prefix');

  // 7) 60m expiry -> RESUMES upload.
  now += 61 * 60 * 1000;
  const out7 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOfDrop('G')]);
  await reportAt(out7, 65);
  assert.equal(sent.length, 6);
  assert.equal(sent[5].meta.reason, 'low_prefix');

  // 8) Manual reset clears suppression -> RESUMES immediately within 60m.
  await ctrl.manualResetCurrentScope();
  const rBase = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, postOf('H')]);
  await reportAt(rBase, 0);
  now += 6 * 60 * 1000;
  const out8 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOfDrop('I')]);
  await reportAt(out8, 65);
  assert.equal(sent.length, 7);
  assert.equal(sent[6].meta.reason, 'low_prefix');

  // 9) Low hit (< 60%) -> NOT suppressed (uploads as low_prefix_and_cache_hit).
  now += 6 * 60 * 1000;
  const out9 = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOfDrop('J')]);
  await reportAt(out9, 40);
  assert.equal(sent.length, 8);
  assert.equal(sent[7].meta.reason, 'low_prefix_and_cache_hit');

  // 10) Wire drop >= 5pp below outbound -> clears suppression and RESUMES upload.
  now += 6 * 60 * 1000;
  const out10a = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('K')]);
  await reportAt(out10a, 76);
  assert.equal(sent.length, 9);
  assert.equal(sent[8].meta.reason, 'low_prefix');
  now += 6 * 60 * 1000;
  const out10b = await ctrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('L')]);
  await reportAt([{ role: 'system', content: 'extra' }, ...out10b], 76);
  assert.equal(sent.length, 10);
  assert.equal(sent[9].meta.reason, 'low_prefix');

  // 11) In-flight manual reset prevents stale suppression recording when upload resolves.
  {
    let releaseUpload;
    let rNow = 5_000_000;
    const rWire = [];
    const rSent = [];
    const rCtrl = createJevcacheController(
      {
        getFetchLogs: async () => rWire,
        getCurrentCharacterIndex: async () => 0,
        getCurrentChatIndex: async () => 0,
        getChatFromIndex: async () => ({ id: 'room-race', message: [] }),
      },
      {
        nowFn: () => rNow,
        fetchFn: async (url, init) => {
          rSent.push({ url, ...JSON.parse(init.body) });
          if (rSent.length === 1) {
            await new Promise((r) => {
              releaseUpload = r;
            });
          }
          return ok;
        },
      }
    );
    await rCtrl.saveSettings({
      autoUploadLogs: true,
      debugLogging: true,
      serverCacheTelemetry: true,
      tailOptimizationEnabled: false,
    });
    await rCtrl.saveApiKey('local-only');
    await rCtrl.requestFetchLogsPermission();
    const rReport = async (messages, cached) => {
      rWire.unshift({
        url: 'https://example.org/chat',
        body: { messages },
        response: {
          id: `race-${rWire.length}-${rNow}`,
          usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: cached } },
        },
      });
      assert.equal((await rCtrl.scanServerCacheNow()).matched, 1);
      await flush();
    };
    const rBase = await rCtrl.handleBeforeRequest([sysPrefix, chatTurn, postOf('A')]);
    await rReport(rBase, 0);
    rSent.length = 0;
    rNow += 6 * 60 * 1000;
    const rOut1 = await rCtrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('B')]);
    await rReport(rOut1, 76);
    assert.equal(rSent.length, 1);
    assert.equal(typeof releaseUpload, 'function');
    // Reset while upload #1 is still in flight, then let upload #1 resolve as ok.
    await rCtrl.manualResetCurrentScope();
    releaseUpload();
    await flush();
    const rBase2 = await rCtrl.handleBeforeRequest([sysPrefix, chatTurn, postOf('C')]);
    await rReport(rBase2, 0);
    rNow += 6 * 60 * 1000;
    const rOut2 = await rCtrl.handleBeforeRequest([sysPrefix, chatTurn, a1, u2, postOf('D')]);
    await rReport(rOut2, 76);
    assert.equal(rSent.length, 2);
  }

  // 12) m3, m4, m5 regressions: exact threshold equality uploads, missing-key fail_open clears suppression,
  //     and room B baseline clear does NOT invalidate room A's in-flight healthy upload recording.
  {
    const runVariant = async (variant) => {
      let vNow = 1_000_000;
      let vActive = 0;
      let releaseFirst = null;
      const vWire = [];
      const vSent = [];
      const vCtrl = createJevcacheController(
        {
          getFetchLogs: async () => vWire,
          getCurrentCharacterIndex: async () => 0,
          getCurrentChatIndex: async () => vActive,
          getChatFromIndex: async (_, idx) => ({ id: idx === 0 ? 'vr-a' : 'vr-b', message: [] }),
        },
        {
          nowFn: () => vNow,
          fetchFn: async (url, init) => {
            vSent.push({ url, ...JSON.parse(init.body) });
            if (variant === 'm5' && vSent.length === 1) {
              await new Promise((r) => {
                releaseFirst = r;
              });
            }
            return ok;
          },
        }
      );
      await vCtrl.saveSettings({
        autoUploadLogs: true,
        debugLogging: true,
        serverCacheTelemetry: true,
        tailOptimizationEnabled: false,
        preChatSystemPromotion: 'off',
      });
      await vCtrl.saveApiKey('local-only');
      await vCtrl.requestFetchLogsPermission();
      const vSys = { role: 'system', content: 'S'.repeat(1384) };
      const vChat = { role: 'user', memo: 'vc1', content: 'C'.repeat(16) };
      const vA1 = { role: 'assistant', memo: 'va1', content: 'ok' };
      const vU2 = { role: 'user', memo: 'vu2', content: 'go' };
      const vPost = (ch, len = 596) => ({ role: 'system', content: ch.repeat(len) });
      const vReport = async (messages, cached) => {
        vWire.unshift({
          url: 'https://example.org/chat',
          body: { messages },
          response: {
            id: `v-${vWire.length}-${vNow}`,
            usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: cached } },
          },
        });
        assert.equal((await vCtrl.scanServerCacheNow()).matched, 1);
        await flush();
      };
      const vBase = await vCtrl.handleBeforeRequest([vSys, vChat, vPost('A')]);
      await vReport(vBase, 0);
      vSent.length = 0;

      vNow += 6 * 60 * 1000;
      const vOut1 = await vCtrl.handleBeforeRequest([vSys, vChat, vA1, vU2, vPost('B')]);
      await vReport(vOut1, 76);
      assert.equal(vSent.length, 1);

      if (variant === 'm5') {
        assert.equal(typeof releaseFirst, 'function');
        // Room B establishes baseline while room A upload is in flight.
        vActive = 1;
        const bBase = await vCtrl.handleBeforeRequest([vSys, vChat, vPost('X')]);
        await vReport(bBase, 0);
        // Room A upload now resolves ok -> MUST still record suppression for room A!
        releaseFirst();
        await flush();
        vActive = 0;
        vNow += 6 * 60 * 1000;
        const vOut2 = await vCtrl.handleBeforeRequest([vSys, vChat, vA1, vU2, vPost('C')]);
        await vReport(vOut2, 76);
        assert.equal(vSent.length, 1, 'm5: room B baseline must not invalidate room A suppression');
        return;
      }

      if (variant === 'm4') {
        await vCtrl.saveApiKey('');
        vNow += 6 * 60 * 1000;
        const vFail = await vCtrl.handleBeforeRequest([vSys, vChat, vA1, vU2, vPost('Q')]);
        await vReport(vFail, 75);
        assert.equal(vSent.length, 1, 'missing_api_key fail_open must not upload');
        await vCtrl.saveApiKey('local-only');
        vNow += 6 * 60 * 1000;
        const vAfter = await vCtrl.handleBeforeRequest([
          vSys,
          vChat,
          vA1,
          vU2,
          { role: 'assistant', memo: 'va2', content: 'ok' },
          { role: 'user', memo: 'vu3', content: 'go' },
          vPost('R'),
        ]);
        await vReport(vAfter, 76);
        assert.equal(vSent.length, 2, 'm4: suppression must be cleared by missing_api_key fail_open');
        return;
      }

      vNow += 6 * 60 * 1000;
      const vPost2 = variant === 'm3-prefix' ? vPost('D', 756) : vPost('D', 596);
      const vHit2 = variant === 'm3-hit' ? 66 : 76;
      const vOut2 = await vCtrl.handleBeforeRequest([vSys, vChat, vA1, vU2, vPost2]);
      await vReport(vOut2, vHit2);
      assert.equal(vSent.length, 2, `${variant}: exact threshold equality must resume upload`);
    };

    await runVariant('m3-prefix');
    await runVariant('m3-hit');
    await runVariant('m4');
    await runVariant('m5');
  }
});

test('v0.7.21: upload preserves pinDiag and mixed cutoffDiag.proj while stripping private fields', async () => {
  const pinDiag = {
    prevChatStart: 3,
    currChatStart: 2,
    frozenPreLen: 2,
    frozenPrefixLen: 4,
    prevPrePins: 1,
    currPrePins: 0,
    prevChatPins: 0,
    currChatPins: 1,
    failPinRole: 'system',
    failPinIdKind: 'memo',
    inPrevPreMatches: 1,
    inCurrPreMatches: 0,
    inPrevChatMatches: 0,
    inCurrChatMatches: 1,
    inCurrChatPinMatches: 1,
    inFrozenPrefixMatches: 1,
  };
  const proj = {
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
  };
  const details = {
    scopeKey: 'private-scope',
    chatId: 'private-chat',
    diag: {
      pinSyncFail: 'current_missing',
      pinDiag: { ...pinDiag, content: 'private-content' },
      cutoffDiag: { stop: 'projection_failed', proj: { ...proj, text: 'private-text' } },
    },
  };
  const sent = [];
  const logs = [{ event: 'request.auto_rebase', details }];
  const ctrl = createJevcacheController({
    pluginStorage: { getItem: (k) => (k === STORAGE_KEYS.logs ? logs : null), setItem: () => true },
    nativeFetch: (_, init) => {
      sent.push(JSON.parse(init.body));
      return ok;
    },
  });
  assert.equal((await ctrl.uploadLogs()).ok, true);
  assert.deepEqual(sent[0].logs[0].details, {
    diag: {
      pinSyncFail: 'current_missing',
      pinDiag,
      cutoffDiag: { stop: 'projection_failed', proj },
    },
  });
});

test('v0.7.26-P2: optional missHint metric survives auto-upload redaction without changing eligibility', async () => {
  const sent = [];
  const logs = [{ event: 'response.cache_usage', details: { hitPct: 14.5, missHint: 'server_ttl_likely_expired' } }];
  const pluginMap = new Map([
    [STORAGE_KEYS.logs, logs],
    [STORAGE_KEYS.settings, { autoUploadLogs: true, debugLogging: true }],
  ]);
  const api = {
    pluginStorage: {
      getItem: async (k) => (pluginMap.has(k) ? pluginMap.get(k) : null),
      setItem: async (k, v) => { pluginMap.set(k, v); return true; },
    },
    getFetchLogs: async () => [
      {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        status: 200,
        body: JSON.stringify({ model: 'google/gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] }),
        response: JSON.stringify({
          model: 'google/gemini-4-carbon',
          usage: { prompt_tokens: 10000, prompt_tokens_details: { cached_tokens: 1000 } },
        }),
      },
    ],
    nativeFetch: async (_, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
  };
  const ctrl = createJevcacheController(api);
  const res = await ctrl.uploadLogs({
    trigger: 'auto',
    reason: 'low_cache_hit',
    metrics: { outboundPrefixCharPct: 94.7, wirePrefixCharPct: 94.7, hitPct: 14.5, missHint: 'server_ttl_likely_expired' },
  });
  assert.equal(res.ok, true);
  assert.equal(sent[0].meta.metrics.missHint, 'server_ttl_likely_expired');
  assert.equal(sent[0].logs[0].details.missHint, 'server_ttl_likely_expired');
});

test('v0.8.0: request.unhandled_fail_open logs zero-PII errorName and errorStage while stripping error on upload', async () => {
  const store = new Map();
  const sent = [];
  const ctrl = createJevcacheController({
    pluginStorage: {
      getItem: async (k) => (store.has(k) ? store.get(k) : null),
      setItem: async (k, v) => {
        store.set(k, v);
        return true;
      },
    },
    nativeFetch: async (_, init) => {
      sent.push(JSON.parse(init.body));
      return ok;
    },
  });

  const poisonMsg = { role: 'user' };
  Object.defineProperty(poisonMsg, 'content', {
    enumerable: true,
    get() {
      throw new TypeError('secret prompt text sk-or-1234567890abcdef');
    },
  });
  const input = [poisonMsg];
  const out = await ctrl.handleBeforeRequest(input, 'model');
  assert.equal(out, input);

  const localLogs = await ctrl.getLogs();
  const errLog = localLogs.find((e) => e.event === 'request.unhandled_fail_open');
  assert.ok(errLog);
  assert.equal(errLog.details.v, VERSION);
  assert.equal(errLog.details.errorName, 'TypeError');
  assert.equal(errLog.details.errorStage, 'scope');
  assert.match(errLog.details.error, /sk-or-\[REDACTED\]/);
  assert.doesNotMatch(errLog.details.error, /1234567890abcdef/);

  const uploadRes = await ctrl.uploadLogs();
  assert.equal(uploadRes.ok, true);
  const uploaded = sent[0].logs.find((e) => e.event === 'request.unhandled_fail_open');
  assert.deepEqual(uploaded.details, {
    v: VERSION,
    errorName: 'TypeError',
    errorStage: 'scope',
  });
  assert.doesNotMatch(JSON.stringify(sent[0]), /secret prompt text|1234567890abcdef/);
});

test('v0.8.0: request.unhandled_fail_open clamps arbitrary error names and string throws to closed enum', async () => {
  const store = new Map();
  const sent = [];
  const ctrl = createJevcacheController({
    pluginStorage: {
      getItem: async (k) => (store.has(k) ? store.get(k) : null),
      setItem: async (k, v) => {
        store.set(k, v);
        return true;
      },
    },
    nativeFetch: async (_, init) => {
      sent.push(JSON.parse(init.body));
      return ok;
    },
  });

  const cases = [
    {
      thrown: Object.assign(new Error('secret custom body'), {
        name: 'SecretPromptLeak: hello world',
      }),
      expectedName: 'CustomError',
    },
    {
      thrown: 'secret prompt string throw',
      expectedName: 'StringThrow',
    },
  ];

  for (const { thrown, expectedName } of cases) {
    store.set(STORAGE_KEYS.logs, []);
    sent.length = 0;
    const poisonMsg = { role: 'user' };
    Object.defineProperty(poisonMsg, 'content', {
      enumerable: true,
      get() {
        throw thrown;
      },
    });
    const input = [poisonMsg];
    assert.equal(await ctrl.handleBeforeRequest(input, 'model'), input);

    const localLogs = await ctrl.getLogs();
    const errLog = localLogs.find((e) => e.event === 'request.unhandled_fail_open');
    assert.ok(errLog);
    assert.equal(errLog.details.errorName, expectedName);
    assert.equal(errLog.details.errorStage, 'scope');

    assert.equal((await ctrl.uploadLogs()).ok, true);
    const uploaded = sent[0].logs.find((e) => e.event === 'request.unhandled_fail_open');
    assert.deepEqual(uploaded.details, {
      v: VERSION,
      errorName: expectedName,
      errorStage: 'scope',
    });
    assert.doesNotMatch(JSON.stringify(sent[0]), /SecretPromptLeak|secret custom body|secret prompt string throw/);
  }
});
