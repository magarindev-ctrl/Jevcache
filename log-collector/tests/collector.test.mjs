import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../../log-worker/worker.mjs';

import {
  computeOverlapStartAfter,
  main,
  parseEnvFile,
  pullOnce,
  readState,
} from '../collector.mjs';

const env = {
  WORKER_BASE_URL: 'https://worker.test/',
  PULL_API_TOKEN: 'fixture',
};

const day = '2026-12-01';
const first = `${day}T23:59:59.004Z`;
const next = '2026-12-02T00:00:15.123Z';

const raw = (dir, key) => join(dir, 'raw', key.slice('logs/v1/'.length));
const events = (dir, date = day) => join(dir, 'events', `${date}.ndjson`);
const read = (file) => fs.readFileSync(file, 'utf8');
const lines = (file) =>
  read(file)
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));

function setup(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'collector-'));

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dir = join(root, 'data');
  const rows = new Map();
  const queries = [];
  const gets = [];

  function add(receivedAt, logs = [{ event: '저장' }]) {
    const id =
      '550e8400-e29b-41d4-a716-' +
      String(rows.size + 1).padStart(12, '0');

    const time = receivedAt.slice(11, 23).replace(/[:.]/g, '');
    const key = `logs/v1/${receivedAt.slice(0, 10)}/${time}-${id}.json`;

    rows.set(
      key,
      JSON.stringify({
        schemaVersion: 1,
        id,
        receivedAt,
        count: logs.length,
        client: { version: '1' },
        meta: { os: 'linux' },
        logs,
      })
    );

    return key;
  }

  // Return one object per page to exercise pagination with small fixtures.
  const bucket = {
    async list({ prefix, cursor, startAfter }) {
      const after = cursor ? cursor.slice(2) : startAfter ?? '';

      const keys = [...rows.keys()]
        .filter((k) => k.startsWith(prefix) && k > after)
        .sort();

      return {
        objects: keys.slice(0, 1).map((key) => ({ key })),
        truncated: keys.length > 1,
        cursor: `+=${keys[0]}`,
      };
    },

    async get(key) {
      gets.push(key);
      return rows.has(key) ? { body: rows.get(key) } : null;
    },
  };

  function fetchImpl(input, init) {
    const url = new URL(input);

    if (url.pathname === '/v1/logs') {
      queries.push(Object.fromEntries(url.searchParams));
    }

    return worker.fetch(new Request(url, init), {
      ...env,
      LOG_BUCKET: bucket,
    });
  }

  const run = (options) =>
    pullOnce({
      env,
      dataDir: dir,
      fetchImpl,
      ...options,
    });

  return { dir, root, rows, queries, gets, add, run, fetchImpl };
}

test('dotenv, per-variable precedence, CLI paths and offline status', async (t) => {
  assert.deepEqual(
    parseEnvFile("# x\r\nexport A='a # b'\r\nB = \"c\" # ok\nC=x=y"),
    {
      A: 'a # b',
      B: 'c',
      C: 'x=y',
    }
  );

  const { root, dir, add, fetchImpl, gets } = setup(t);
  const file = join(root, 'test.env');

  fs.writeFileSync(
    file,
    'WORKER_BASE_URL=https://worker.test\nPULL_API_TOKEN=wrong\n'
  );

  const key = add(first);

  t.mock.method(globalThis, 'fetch', fetchImpl);

  const args = ['--env-file', file, '--data-dir', dir];

  const mixed = {
    PULL_API_TOKEN: env.PULL_API_TOKEN,
    COLLECTOR_DATA_DIR: join(root, 'other'),
  };

  assert.equal((await main([...args, '--dry-run'], mixed)).unseen, 1);
  assert.equal((await main([...args, '--once'], mixed)).savedBatches, 1);
  assert.deepEqual(gets, [key]);

  assert.equal(
    (await main(['--status'], { COLLECTOR_DATA_DIR: dir })).checkpointKey,
    key
  );

  assert.equal(
    (await main([], { ...env, COLLECTOR_DATA_DIR: dir })).unseen,
    0
  );
});

test('first scan, midnight overlap, opaque cursor, same-ms keys and envelope', async (t) => {
  const { run, dir, add, rows, queries, gets } = setup(t);

  const a = add(first, [
    { event: 'a', _key: 'bad' },
    { event: 'b' },
  ]);

  const b = add(next);
  const result = await run();

  assert.equal(result.savedEvents, 3);

  assert.deepEqual(queries, [
    { limit: '100' },
    { limit: '100', cursor: `+=${a}` },
  ]);

  assert.equal(read(raw(dir, a)), rows.get(a));
  assert.equal(fs.statSync(raw(dir, a)).mode & 0o777, 0o600);

  const batch = JSON.parse(rows.get(a));

  assert.deepEqual(
    lines(events(dir)),
    ['a', 'b'].map((event) => ({
      event,
      _key: a,
      _batchId: batch.id,
      _receivedAt: first,
      _client: batch.client,
      _meta: batch.meta,
    }))
  );

  const stem = 'logs/v1/2026-12-01/235815123';

  assert.equal(computeOverlapStartAfter(Date.parse(next)), stem);

  // An upload at the exact overlap boundary must still be included.
  const late = add(`${day}T23:58:15.123Z`);
  const same = add(next);

  assert.equal((await run()).unseen, 2);

  assert.deepEqual(queries[2], {
    limit: '100',
    startAfter: stem,
  });

  assert.deepEqual(queries[3], {
    limit: '100',
    cursor: `+=${late}`,
  });

  assert.equal((await run()).savedBatches, 0);
  assert.deepEqual(gets, [a, b, late, same]);

  assert.equal(lines(events(dir)).length, 3);
  assert.equal(lines(events(dir, '2026-12-02')).length, 2);

  const state = readState(dir);

  assert.ok(Number.isFinite(Date.parse(state.lastRunAt)));

  assert.deepEqual(state, {
    schemaVersion: 1,
    checkpointKey: same,
    checkpointAt: next,
    lastRunAt: state.lastRunAt,
    totalBatches: 4,
    totalEvents: 5,
  });
});

test('dry-run writes nothing, even before initialization', async (t) => {
  const { run, dir, add, gets } = setup(t);

  add(first);
  add(next);

  assert.equal((await run({ dryRun: true })).unseen, 2);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(gets, []);

  await run();

  const before = readState(dir);

  add(next);

  assert.equal((await run({ dryRun: true })).unseen, 1);
  assert.deepEqual(readState(dir), before);
  assert.equal(gets.length, 2);
});

test('reconciliation preserves date on every page and leaves checkpoint alone', async (t) => {
  const { run, dir, add, queries, gets } = setup(t);

  const b = add(next);

  await run();

  const a = add(`${day}T00:00:00.000Z`);
  const c = add(first);

  assert.equal((await run({ reconcileDate: day })).savedBatches, 2);

  assert.deepEqual(queries.slice(1), [
    { date: day, limit: '100' },
    { date: day, limit: '100', cursor: `+=${a}` },
  ]);

  assert.equal(readState(dir).checkpointKey, b);
  assert.equal((await run({ reconcileDate: day })).unseen, 0);
  assert.deepEqual(gets, [b, a, c]);

  await assert.rejects(
    run({ reconcileDate: '2026-02-30' }),
    /Invalid UTC date/
  );
});

test('failed page leaves prior state intact, retry counts persisted batches once', async (t) => {
  const { run, dir, add, gets, fetchImpl } = setup(t);

  await run();

  const before = readState(dir);
  const a = add(first);
  const b = add(next);

  await assert.rejects(
    run({
      fetchImpl: (url, init) =>
        url.searchParams.has('cursor')
          ? new Response('error', { status: 503 })
          : fetchImpl(url, init),
    }),
    /HTTP 503/
  );

  assert.deepEqual(readState(dir), before);
  assert.equal(fs.existsSync(join(dir, '.lock')), false);

  await run();

  assert.deepEqual(gets, [a, b]);
  assert.equal(lines(events(dir)).length, 1);
  assert.equal(readState(dir).totalBatches, 2);
  assert.equal(readState(dir).totalEvents, 2);
});

test('failure before raw rename preserves earlier batches and retries only missing raw', async (t) => {
  const { run, dir, add, gets } = setup(t);

  const a = add(first);
  const b = add(next);

  const rename = fs.renameSync;

  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === raw(dir, b)) throw new Error('interrupted');
    rename(from, to);
  });

  await assert.rejects(run(), /interrupted/);

  mock.mock.restore();

  assert.equal(fs.existsSync(raw(dir, b)), false);
  assert.equal(fs.existsSync(join(dir, 'state.json')), false);

  await run();

  // The second object was downloaded but never persisted on the first run.
  assert.deepEqual(gets, [a, b, b]);
  assert.equal(readState(dir).totalBatches, 2);
  assert.equal(readState(dir).totalEvents, 2);
});

for (const cut of [0, 11]) {
  test(`resume after ${cut} NDJSON bytes without downloading again`, async (t) => {
    const { run, dir, add, gets } = setup(t);

    const a = add(first);

    await run();

    const b = add(first);
    const append = fs.appendFileSync;

    const mock = t.mock.method(
      fs,
      'appendFileSync',
      (file, bytes, opts) => {
        if (cut) append(file, bytes.subarray(0, cut), opts);
        throw new Error('interrupted');
      }
    );

    await assert.rejects(run(), /interrupted/);

    mock.mock.restore();

    assert.ok(fs.existsSync(raw(dir, b)));
    assert.equal(readState(dir).totalBatches, 1);

    await run();

    assert.deepEqual(gets, [a, b]);

    assert.deepEqual(
      lines(events(dir)).map((e) => [e._key, e.event]),
      [
        [a, '저장'],
        [b, '저장'],
      ]
    );

    assert.equal(readState(dir).totalEvents, 2);
  });
}

test('crash after state rename does not double count', async (t) => {
  const { run, dir, add } = setup(t);

  add(first);

  const mock = t.mock.method(fs, 'rmSync', () => {
    throw new Error('interrupted');
  });

  await assert.rejects(run(), /interrupted/);

  mock.mock.restore();

  await run();

  assert.equal(readState(dir).totalBatches, 1);
  assert.equal(lines(events(dir)).length, 1);
});

test('live lock blocks a writer, expired and dead PID locks are reclaimed', async (t) => {
  const { run, dir } = setup(t);
  const lock = join(dir, '.lock');

  const active = run();

  await assert.rejects(run(), /already running/);
  await active;

  fs.writeFileSync(lock, String(process.pid));
  fs.utimesSync(lock, 0, 0);

  await run();

  fs.writeFileSync(lock, '99999999');

  await run();

  assert.equal(fs.existsSync(lock), false);
});

test('bad pages, invalid objects and transport errors fail without exposing credentials', async (t) => {
  const { run, dir, add, rows } = setup(t);

  for (const page of [
    { objects: [], truncated: true },
    { objects: [{ key: 'logs/v1/../../outside' }], truncated: false },
  ]) {
    await assert.rejects(
      run({ fetchImpl: () => Response.json(page) }),
      /Invalid/
    );
  }

  const secret = env.PULL_API_TOKEN;

  for (const fetchImpl of [
    () => {
      throw new Error(secret);
    },
    () => new Response(secret, { status: 401 }),
    () => new Response(secret),
  ]) {
    await assert.rejects(
      run({ fetchImpl }),
      (e) => !e.message.includes(secret)
    );
  }

  const a = add(first);

  rows.set(a, '{}');

  await assert.rejects(run(), /Invalid batch/);

  assert.equal(fs.existsSync(raw(dir, a)), false);
  assert.equal(fs.existsSync(join(dir, 'state.json')), false);
});
