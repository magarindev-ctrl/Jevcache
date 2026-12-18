import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SELF = fileURLToPath(import.meta.url);
const ROOT = dirname(SELF);
const ENV_FILE = resolve(ROOT, '../log-worker/.env.pull');
const KEY =
  /^logs\/v1\/(\d{4}-\d{2}-\d{2})\/((?:[01]\d|2[0-3])(?:[0-5]\d){2}\d{3})-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const MODE = 0o600;

class CollectorError extends Error {}

function check(ok, message) {
  if (!ok) throw new CollectorError(message);
}

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new CollectorError('Invalid JSON');
  }
}

export function parseEnvFile(text) {
  const pairs = [];

  for (const line of text.split(/\r?\n/)) {
    const m = line.match(
      /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^'"\s#]\S*|))\s*(?:#.*)?$/
    );
    if (m) pairs.push([m[1], m[2] ?? m[3] ?? m[4]]);
  }

  return Object.fromEntries(pairs);
}

function credentials(env, envFile) {
  let base = env.WORKER_BASE_URL?.trim();
  let token = env.PULL_API_TOKEN?.trim();

  if (!base || !token) {
    const file = parseEnvFile(read(envFile) ?? '');
    base ||= file.WORKER_BASE_URL?.trim();
    token ||= file.PULL_API_TOKEN?.trim();
  }

  check(base && token, 'Missing Worker URL or pull credential');

  let url;

  try {
    url = new URL(base);
  } catch {
    throw new CollectorError('Invalid Worker URL');
  }

  check(
    ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
    'Invalid Worker URL'
  );

  return { url, token };
}

function validDay(day) {
  return (
    typeof day === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day
  );
}

export function computeOverlapStartAfter(lastCheckpointMs) {
  const iso = new Date(lastCheckpointMs - 120_000).toISOString();
  return `logs/v1/${iso.slice(0, 10)}/${iso.slice(11, 23).replace(/[:.]/g, '')}`;
}

function keyInfo(key) {
  const m = typeof key === 'string' && KEY.exec(key);
  check(m && validDay(m[1]), 'Invalid object key');

  const [, day, time, id] = m;
  const at = `${day}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.${time.slice(6)}Z`;

  return { day, at, id, name: `${time}-${id}.json` };
}

function atomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: MODE });
  fs.renameSync(tmp, file);
}

function validTotals(obj) {
  return [obj?.totalBatches, obj?.totalEvents].every(
    (n) => Number.isSafeInteger(n) && n >= 0
  );
}

export function readState(dir) {
  const text = read(join(dir, 'state.json'));

  if (text === null) {
    return {
      schemaVersion: 1,
      checkpointKey: null,
      checkpointAt: null,
      lastRunAt: null,
      totalBatches: 0,
      totalEvents: 0,
    };
  }

  const state = json(text);

  check(
    state?.schemaVersion === 1 &&
      validTotals(state) &&
      (state.checkpointKey === null
        ? state.checkpointAt === null
        : keyInfo(state.checkpointKey).at === state.checkpointAt),
    'Invalid state'
  );

  return state;
}

function dead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

function acquire(file) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  const create = () => fs.openSync(file, 'wx', MODE);
  let fd;

  try {
    fd = create();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;

    const old = fs.statSync(file);

    check(
      Date.now() - old.mtimeMs > 30 * 60_000 || dead(Number(read(file))),
      'Collector already running'
    );

    check(fs.statSync(file).ino === old.ino, 'Lock changed');

    fs.unlinkSync(file);
    fd = create();
  }

  try {
    fs.writeFileSync(fd, String(process.pid));
    return fd;
  } catch (err) {
    release(file, fd);
    throw err;
  }
}

function release(file, fd) {
  try {
    if (fs.fstatSync(fd).nlink) fs.unlinkSync(file);
  } finally {
    fs.closeSync(fd);
  }
}

function parseBatch(text, info) {
  const b = json(text);

  check(
    b?.schemaVersion === 1 &&
      b.id === info.id &&
      b.receivedAt === info.at &&
      Array.isArray(b.logs) &&
      b.count === b.logs.length &&
      b.count > 0 &&
      b.logs.every((e) => typeof e?.event === 'string' && e.event.trim()),
    'Invalid batch'
  );

  return b;
}

const size = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const rawPath = (dir, info) => join(dir, 'raw', info.day, info.name);
const eventPath = (dir, info) => join(dir, 'events', `${info.day}.ndjson`);

// The journal holds absolute totals and the file length BEFORE the last batch.
// A restart can finish even a partial UTF-8 write using the immutable raw file.
function append(events, { key, offset }, batch, totals) {
  const rows = batch.logs.map((entry) =>
    JSON.stringify({
      ...entry,
      _key: key,
      _batchId: batch.id,
      _receivedAt: batch.receivedAt,
      _client: batch.client ?? null,
      _meta: batch.meta ?? null,
    })
  );

  const bytes = Buffer.from(`${rows.join('\n')}\n`);
  const written = size(events) - offset;

  check(written >= 0 && written <= bytes.length, 'Unexpected NDJSON size');

  if (written < bytes.length) {
    fs.mkdirSync(dirname(events), { recursive: true, mode: 0o700 });
    fs.appendFileSync(events, bytes.subarray(written), { mode: MODE });
  }

  totals.totalBatches += 1;
  totals.totalEvents += batch.count;
}

function recover(dir, journal, state) {
  const text = read(journal);

  if (text === null) {
    return {
      totalBatches: state.totalBatches,
      totalEvents: state.totalEvents,
    };
  }

  const p = json(text);

  check(
    validTotals(p) && Number.isSafeInteger(p.offset) && p.offset >= 0,
    'Invalid journal'
  );

  const info = keyInfo(p.key);
  const totals = {
    totalBatches: p.totalBatches,
    totalEvents: p.totalEvents,
  };

  const body = read(rawPath(dir, info));

  if (body !== null) {
    append(eventPath(dir, info), p, parseBatch(body, info), totals);
  }

  return totals;
}

export async function pullOnce({
  env = process.env,
  envFile = ENV_FILE,
  dataDir = env.COLLECTOR_DATA_DIR || join(ROOT, 'data'),
  fetchImpl = globalThis.fetch,
  reconcileDate,
  dryRun = false,
} = {}) {
  check(
    reconcileDate === undefined || validDay(reconcileDate),
    'Invalid UTC date'
  );

  const { url, token } = credentials(env, envFile);
  const dir = resolve(dataDir);
  const lock = join(dir, '.lock');
  const journal = join(dir, '.pending.json');
  const fd = dryRun ? null : acquire(lock);

  async function get(path, params) {
    const target = new URL(path, url);
    target.search = new URLSearchParams(params).toString();

    let response;
    let body;

    try {
      response = await fetchImpl(target, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });

      body = await response.text();
    } catch {
      throw new CollectorError('Worker request failed');
    }

    check(response.ok, `Worker HTTP ${Number(response.status)}`);

    // Refresh the lock during long initial scans.
    if (fd !== null) {
      check(fs.fstatSync(fd).nlink, 'Lock lost');

      const now = new Date();
      fs.futimesSync(fd, now, now);
    }

    return body;
  }

  try {
    const state = readState(dir);
    const totals = dryRun ? null : recover(dir, journal, state);

    const report = {
      dryRun,
      reconcileDate: reconcileDate ?? null,
      listed: 0,
      unseen: 0,
      savedBatches: 0,
      savedEvents: 0,
    };

    let cursor;

    do {
      const params = { limit: '100' };

      if (reconcileDate) params.date = reconcileDate;

      if (cursor) {
        params.cursor = cursor;
      } else if (!reconcileDate && state.checkpointAt) {
        params.startAfter = computeOverlapStartAfter(
          Date.parse(state.checkpointAt)
        );
      }

      const page = json(await get('/v1/logs', params));

      check(
        Array.isArray(page?.objects) &&
          typeof page.truncated === 'boolean' &&
          (!page.truncated ||
            (typeof page.cursor === 'string' &&
              page.cursor.trim() &&
              page.cursor !== cursor)),
        'Invalid list page'
      );

      for (const object of page.objects) {
        const key = object?.key;
        const info = keyInfo(key);

        check(
          !reconcileDate || info.day === reconcileDate,
          'Unexpected UTC date'
        );

        report.listed += 1;

        if (
          !reconcileDate &&
          (!state.checkpointKey || key > state.checkpointKey)
        ) {
          state.checkpointKey = key;
          state.checkpointAt = info.at;
        }

        const raw = rawPath(dir, info);

        if (fs.statSync(raw, { throwIfNoEntry: false })) continue;

        report.unseen += 1;

        if (dryRun) continue;

        const body = await get('/v1/logs/object', { key });
        const batch = parseBatch(body, info);
        const events = eventPath(dir, info);

        const pending = {
          key,
          offset: size(events),
          ...totals,
        };

        fs.mkdirSync(dirname(raw), { recursive: true, mode: 0o700 });

        // Preserve recovery information before making the raw file visible.
        atomic(journal, JSON.stringify(pending));
        atomic(raw, body);
        append(events, pending, batch, totals);

        report.savedBatches += 1;
        report.savedEvents += batch.count;
      }

      cursor = page.truncated ? page.cursor : null;
    } while (cursor);

    if (!dryRun) {
      Object.assign(state, totals, {
        lastRunAt: new Date().toISOString(),
      });

      atomic(join(dir, 'state.json'), `${JSON.stringify(state)}\n`);
      fs.rmSync(journal, { force: true });
    }

    return report;
  } finally {
    if (fd !== null) release(lock, fd);
  }
}

export async function main(args = process.argv.slice(2), env = process.env) {
  let flags;

  try {
    ({ values: flags } = parseArgs({
      args,
      options: {
        once: { type: 'boolean' },
        status: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'reconcile-date': { type: 'string' },
        'env-file': { type: 'string' },
        'data-dir': { type: 'string' },
      },
    }));
  } catch {
    throw new CollectorError('Invalid arguments');
  }

  const dataDir =
    flags['data-dir'] ?? (env.COLLECTOR_DATA_DIR || join(ROOT, 'data'));

  if (flags.status) return readState(dataDir);

  return pullOnce({
    env,
    dataDir,
    envFile: flags['env-file'],
    reconcileDate: flags['reconcile-date'],
    dryRun: flags['dry-run'],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (err) {
    console.error(
      err instanceof CollectorError
        ? err.message
        : 'Collector file operation failed'
    );

    process.exitCode = 1;
  }
}
