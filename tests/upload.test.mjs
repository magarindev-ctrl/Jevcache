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

test('wire-only prefix drop triggers even with a high cache hit', async () => {
  const { ctrl, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true });
  await ctrl.requestFetchLogsPermission();
  const messages = [{ role: 'system', content: 'rule '.repeat(20) }, ...first];
  await report(await ctrl.handleBeforeRequest(messages), 0);
  const replay = await ctrl.handleBeforeRequest(messages);
  await report([{ role: 'system', content: 'extra' }, ...replay], 90);
  assert.equal(sent[0].meta.metrics.outboundPrefixCharPct, 100);
  assert.equal(sent[0].meta.metrics.wirePrefixCharPct, 0);
});

test('low outbound prefix waits for telemetry, including a failed match', async (t) => {
  const { ctrl, report, sent } = fixture();
  await ctrl.saveSettings({ autoUploadLogs: true });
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
