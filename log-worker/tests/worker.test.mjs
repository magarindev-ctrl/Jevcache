import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

const LOGS = '/v1/logs';
const OBJECT = `${LOGS}/object`;
const AUTH = { Authorization: 'bEaReR pull' };
const STEM = 'logs/v1/2026-12-01/010203004';
const ID = '550e8400-e29b-41d4-a716-446655440000';
const KEY = `${STEM}-${ID}.json`;
const ENTRY = { event: 'scope.clear_all', severity: 'warn', details: {} };

class MockR2 {
  rows = new Map();
  calls = 0;

  async put(key, text, options) {
    this.calls += 1;
    this.rows.set(key, text);
    this.options = options;
  }

  async get(key) {
    this.calls += 1;
    return this.rows.has(key)
      ? { body: new Response(this.rows.get(key)).body }
      : null;
  }

  async list({ prefix, limit, cursor, startAfter }) {
    this.calls += 1;
    this.limit = limit;

    const after = cursor ? cursor.slice(1) : startAfter || '';
    const keys = [...this.rows.keys()]
      .filter((k) => k.startsWith(prefix) && k > after)
      .sort();

    const objects = keys.slice(0, limit).map((key) => ({
      key,
      size: Buffer.byteLength(this.rows.get(key)),
      uploaded: new Date(0),
      etag: 'abc',
    }));

    const truncated = keys.length > limit;

    return {
      objects,
      truncated,
      cursor: truncated ? `+${objects.at(-1).key}` : undefined,
    };
  }
}

const setup = () => ({
  LOG_BUCKET: new MockR2(),
  PULL_API_TOKEN: ' pull ',
});

const send = (env, path, init) =>
  worker.fetch(new Request(`https://test.local${path}`, init), env);

const post = (env, data, headers = {}) =>
  send(env, LOGS, {
    method: 'POST',
    body: JSON.stringify(data),
    headers,
  });

const pull = (env, params = {}, path = LOGS) =>
  send(env, `${path}?${new URLSearchParams(params)}`, { headers: AUTH });

const stored = (env) => JSON.parse([...env.LOG_BUCKET.rows.values()].at(-1));

test('health, unknown route and method-specific Allow', async () => {
  assert.deepEqual(await (await send({}, '/health')).json(), { ok: true });
  assert.equal((await send({}, '/missing')).status, 404);

  for (const [path, allow] of [
    ['/health', 'GET'],
    [LOGS, 'GET, POST, OPTIONS'],
    [OBJECT, 'GET'],
  ]) {
    const res = await send({}, path, { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('Allow'), allow);
  }
});

test('preflight and ingest errors allow WebViews, Pull has no CORS', async () => {
  const env = { ...setup(), INGEST_TOKEN: 'secret' };
  const headers = {
    Origin: 'null',
    'Access-Control-Request-Method': 'POST',
  };

  const res = await send(env, LOGS, { method: 'OPTIONS', headers });

  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
  assert.match(
    res.headers.get('Access-Control-Allow-Headers'),
    /X-Ingest-Token, Authorization/
  );
  assert.equal(res.headers.has('Access-Control-Allow-Credentials'), false);

  const denied = await post(env, ENTRY, { Origin: 'http://localhost:3000' });
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), '*');

  assert.equal((await pull(env)).headers.has('Access-Control-Allow-Origin'), false);
});

test('ingest accepts either token header, trims secrets and authenticates before parsing', async () => {
  const env = { ...setup(), INGEST_TOKEN: ' write ' };

  assert.equal((await send(env, LOGS, { method: 'POST', body: '{' })).status, 401);
  assert.equal((await post(env, ENTRY, AUTH)).status, 401);
  assert.equal(env.LOG_BUCKET.calls, 0);

  assert.equal(
    (await post(env, ENTRY, { 'X-Ingest-Token': 'write' })).status,
    201
  );

  const both = {
    'X-Ingest-Token': 'bad',
    Authorization: 'beARer write',
  };
  assert.equal((await post(env, ENTRY, both)).status, 201);

  env.INGEST_TOKEN = ' ';
  assert.equal((await post(env, ENTRY)).status, 201);
});

test('both Pull routes fail closed before any R2 access', async () => {
  const env = { ...setup(), INGEST_TOKEN: ' write ' };

  for (const path of [LOGS, `${OBJECT}?key=${KEY}`]) {
    for (const token of [undefined, ' ', 'write']) {
      const res = await send(
        { ...env, PULL_API_TOKEN: token },
        path,
        { headers: AUTH }
      );
      assert.equal(res.status, 503);
    }

    for (const headers of [
      {},
      { 'X-Ingest-Token': 'pull' },
      { Authorization: 'Bearer write' },
      { Authorization: 'Basic pull' },
      { Authorization: 'Bearer pull extra' },
    ]) {
      assert.equal((await send(env, path, { headers })).status, 401);
    }
  }

  assert.equal(env.LOG_BUCKET.calls, 0);
});

test('UI export, single event, envelopes and future fields survive normalization', async () => {
  const env = setup();

  const future = {
    event: 'new.event',
    severity: 'trace',
    time: 123,
    details: null,
    extra: [1, 'a'],
  };

  const logs = [future, ...Array(79).fill(ENTRY)];

  const res = await send(env, LOGS, {
    method: 'POST',
    body: JSON.stringify(logs, null, 2),
    headers: { 'Content-Type': 'application/x-webview' },
  });

  assert.equal(res.status, 201);
  assert.equal((await res.json()).accepted, 80);
  assert.deepEqual(stored(env).logs, logs);

  for (const data of [
    future,
    { logs: [future] },
    { event: 'outer', entries: [future] },
  ]) {
    assert.equal((await post(env, data)).status, 201);
    assert.deepEqual(stored(env).logs, [future]);
  }

  assert.deepEqual(await (await post(env, [])).json(), {
    ok: true,
    accepted: 0,
  });
  assert.equal(env.LOG_BUCKET.rows.size, 4);
});

test('malformed JSON, ambiguous envelopes and invalid entries never partially write', async () => {
  const env = setup();

  const bad = await send(env, LOGS, { method: 'POST', body: '{' });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { ok: false, error: 'invalid_json' });

  for (const data of [
    null,
    1,
    {},
    { event: ' ' },
    { event: 1 },
    [null],
    [[]],
    { event: 'outer', logs: {} },
    { logs: [], entries: [] },
    { entries: null },
  ]) {
    assert.equal((await post(env, data)).status, 400);
  }

  const invalid = await post(env, [ENTRY, false]);
  assert.deepEqual(await invalid.json(), {
    ok: false,
    error: 'invalid_entry',
    index: 1,
  });

  assert.equal((await post(env, Array(201).fill(ENTRY))).status, 413);
  assert.equal(env.LOG_BUCKET.calls, 0);
  assert.equal((await post(env, Array(200).fill(ENTRY))).status, 201);
});

test('2 MiB byte limit, early rejection and split UTF-8 sequences', async () => {
  const env = setup();
  const max = 2 * 1024 * 1024;
  const text = JSON.stringify({ event: '복사' });
  const full = text + ' '.repeat(max - Buffer.byteLength(text));

  const raw = (body, headers) =>
    send(env, LOGS, { method: 'POST', body, headers, duplex: 'half' });

  assert.equal(
    (await raw(text, { 'Content-Length': String(max + 1) })).status,
    413
  );
  assert.equal((await raw(`${full} `)).status, 413);
  assert.equal((await raw(full)).status, 201);
  assert.equal((await raw(Uint8Array.of(0xff))).status, 400);

  const stream = new ReadableStream({
    start(controller) {
      for (const byte of Buffer.from(text)) {
        controller.enqueue(Uint8Array.of(byte));
      }
      controller.close();
    },
  });

  assert.equal((await raw(stream)).status, 201);
  assert.equal(stored(env).logs[0].event, '복사');
});

test('redaction covers metadata, credentials and scopes without hiding usage metrics', async () => {
  const env = setup();

  const metrics = {
    promptTokens: 42,
    cachedTokens: 30,
    inputTokens: 7,
    costUsd: 0.02,
  };

  const details = {
    ...metrics,
    scopeKey: 'char:hidden',
    custom_api_key: 'hidden',
    endpoint: 'https://hidden',
    nested: [
      {
        'X-API-Key': 'hidden',
        authorization: 'hidden',
        cookie: 'hidden',
      },
    ],
    note: 'sk-or-hidden1234 ts_live_hidden123456789 Bearer hidden123 https://u:hidden@test/path?q=hidden',
    ['__proto__']: { hidden: true },
  };

  const data = {
    client: { ip: 'hidden', accessToken: 'hidden' },
    meta: { scopeKey: 'char:hidden', password: 'hidden' },
    logs: [
      { ...ENTRY, details },
      { ...ENTRY, details: { scopeKey: 'second' } },
    ],
  };

  await post(env, data, {
    Cookie: 'hidden',
    Authorization: 'Bearer hidden',
    'CF-Connecting-IP': 'hidden',
  });

  const batch = stored(env);
  assert.doesNotMatch(JSON.stringify(batch), /hidden|__proto__|second/);

  const clean = batch.logs[0].details;

  for (const [key, value] of Object.entries(metrics)) {
    assert.equal(clean[key], value);
  }

  assert.equal(clean.scopeKey, 'scope-1');
  assert.equal(batch.meta.scopeKey, clean.scopeKey);
  assert.equal(batch.logs[1].details.scopeKey, 'scope-2');
  assert.equal(batch.client.ip, '[REDACTED]');
  assert.match(clean.note, /https:\/\/\[REDACTED\]@test\/path\?\[REDACTED\]/);

  // A new upload starts a fresh scope map.
  await post(env, data.logs[1]);
  assert.equal(stored(env).logs[0].details.scopeKey, 'scope-1');
});

test('depth 12 is preserved and deeper values are masked', async () => {
  const env = setup();

  let details = { keep: 1, deeper: { value: 2 } };
  for (let i = 0; i < 10; i += 1) details = [details];

  await post(env, { event: 'deep', details });

  let value = stored(env).logs[0].details;
  for (let i = 0; i < 10; i += 1) value = value[0];

  assert.deepEqual(value, {
    keep: 1,
    deeper: { value: '[MaxDepth]' },
  });
});

test('concurrent same-ms writes have distinct keys and stream back exact JSON', async (t) => {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-12-01T01:02:03.004Z'),
  });

  const env = setup();
  const responses = await Promise.all([post(env, ENTRY), post(env, ENTRY)]);

  assert.equal(env.LOG_BUCKET.rows.size, 2);
  assert.equal(
    env.LOG_BUCKET.options.httpMetadata.contentType,
    'application/json; charset=utf-8'
  );

  for (const res of responses) {
    const { id, receivedAt } = await res.json();
    const key = `${STEM}-${id}.json`;
    const read = await pull(env, { key }, OBJECT);

    assert.equal(read.status, 200);
    assert.equal(read.headers.get('Cache-Control'), 'no-store');
    assert.equal(read.headers.get('Content-Type'), 'application/json; charset=utf-8');

    assert.deepEqual(await read.json(), {
      schemaVersion: 1,
      id,
      receivedAt,
      count: 1,
      logs: [ENTRY],
      client: null,
      meta: null,
    });
  }
});

test('invalid list parameters and object keys are rejected before R2', async () => {
  const env = setup();

  for (const params of [
    { date: '2026-02-31' },
    { date: '2026-2-01' },
    { date: '2025-02-29' },
    { cursor: 'x', startAfter: KEY },
    { cursor: '' },
    { startAfter: 'outside' },
    { startAfter: `${STEM}x` },
    ...['', '0', '-1', '1.5', '1e2', '1001'].map((limit) => ({ limit })),
  ]) {
    assert.equal((await pull(env, params)).status, 400);
  }

  for (const key of [
    '',
    STEM,
    `../${KEY}`,
    `${KEY}/more`,
    KEY.replace('010203', '240000'),
    KEY.replace('logs/v1', 'private'),
    KEY.replace('12-01', '02-31'),
  ]) {
    assert.equal((await pull(env, { key }, OBJECT)).status, 400);
  }

  assert.equal((await send(env, OBJECT, { headers: AUTH })).status, 400);
  assert.equal(env.LOG_BUCKET.calls, 0);
  assert.equal((await pull(env, { key: KEY }, OBJECT)).status, 404);
  assert.equal((await pull(env, { date: '2024-02-29', limit: 1000 })).status, 200);
  assert.equal(env.LOG_BUCKET.limit, 1000);
});

test('date prefix, opaque cursor, exclusive key and overlap recover a late write', async () => {
  const env = setup();
  const { rows } = env.LOG_BUCKET;

  const later = KEY.replace('010203004', '010300000');
  const tomorrow = KEY.replace('12-01', '12-02');

  for (const key of [tomorrow, later, KEY, 'private/file']) {
    rows.set(key, '{}');
  }

  const list = async (params) => (await pull(env, params)).json();

  const page = await list({ date: '2026-12-01', limit: 1 });

  assert.equal(page.truncated, true);
  assert.deepEqual(page.objects, [
    {
      key: KEY,
      size: 2,
      uploaded: new Date(0).toISOString(),
      etag: 'abc',
    },
  ]);

  const next = await list({
    date: '2026-12-01',
    cursor: page.cursor,
  });

  assert.deepEqual(
    next.objects.map((o) => o.key),
    [later]
  );
  assert.equal(next.cursor, null);
  assert.equal(env.LOG_BUCKET.limit, 100);

  // A concurrent upload finishes after the previous listing.
  const late = KEY.replace('010203004', '010250000');
  rows.set(late, '{}');

  assert.deepEqual(
    (await list({ startAfter: later })).objects.map((o) => o.key),
    [tomorrow]
  );

  // Rewind two minutes and deduplicate already persisted keys.
  const overlap = await list({
    startAfter: STEM.replace('010203004', '010100000'),
  });

  const seen = new Set([KEY, later]);

  assert.deepEqual(
    overlap.objects.map((o) => o.key).filter((k) => !seen.has(k)),
    [late, tomorrow]
  );
});

test('R2 failures never return success or expose exception details', async () => {
  const env = setup();

  const broken = async () => {
    throw new Error('private');
  };

  env.LOG_BUCKET = {
    put: broken,
    get: broken,
    list: broken,
  };

  for (const res of [
    await post(env, ENTRY),
    await pull(env),
    await pull(env, { key: KEY }, OBJECT),
  ]) {
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /private/);
  }
});
