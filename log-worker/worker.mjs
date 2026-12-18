import { redactBatch } from './redact.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 200;
const PREFIX = 'logs/v1/';
const KEY =
  /^logs\/v1\/(\d{4}-\d{2}-\d{2})\/(?:[01]\d|2[0-3])(?:[0-5]\d){2}\d{3}(-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json)?$/;
const JSON_TYPE = 'application/json; charset=utf-8';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Ingest-Token, Authorization',
  'Access-Control-Max-Age': '86400',
};

function fail(status, error, extra = {}) {
  const headers = status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {};
  return Response.json({ ok: false, error, ...extra }, { status, headers });
}

function methodNotAllowed(allow) {
  const response = fail(405, 'method_not_allowed');
  response.headers.set('Allow', allow);
  return response;
}

const encoder = new TextEncoder();
const digest = (token) => crypto.subtle.digest('SHA-256', encoder.encode(token));

async function matches(expected, supplied) {
  if (!expected || !supplied) return false;

  const [a, b] = await Promise.all([digest(expected), digest(supplied)]);

  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(a, b);
  }

  // Node Web Crypto fallback. Both SHA-256 digests are exactly 32 bytes.
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < 32; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function readJson(request) {
  const length = request.headers.get('Content-Length');
  if (length && /^\d+$/.test(length) && Number(length) > MAX_BYTES) {
    return fail(413, 'payload_too_large');
  }
  if (!request.body) return fail(400, 'invalid_json');

  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return fail(413, 'payload_too_large');
      }

      text += decoder.decode(value, { stream: true });
    }

    return JSON.parse(text + decoder.decode());
  } catch {
    return fail(400, 'invalid_json');
  }
}

function normalize(data) {
  if (Array.isArray(data)) return { logs: data };
  if (!data || typeof data !== 'object') return null;

  // Explicit envelope fields take precedence over a top-level event.
  const fields = ['logs', 'entries'].filter((key) => Object.hasOwn(data, key));
  if (!fields.length) return { logs: [data] };

  const logs = data[fields[0]];
  if (fields.length !== 1 || !Array.isArray(logs)) return null;

  return { logs, client: data.client, meta: data.meta };
}

function validEntry(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    typeof entry.event === 'string' &&
    entry.event.trim() !== ''
  );
}

async function ingest(request, bucket) {
  const data = await readJson(request);
  if (data instanceof Response) return data;

  const batch = normalize(data);
  if (!batch) return fail(400, 'invalid_payload');

  const count = batch.logs.length;
  if (count > MAX_ENTRIES) return fail(413, 'too_many_entries');
  if (!count) return Response.json({ ok: true, accepted: 0 });

  const index = batch.logs.findIndex((entry) => !validEntry(entry));
  if (index !== -1) return fail(400, 'invalid_entry', { index });

  const clean = redactBatch(batch);
  const receivedAt = new Date().toISOString();
  const id = crypto.randomUUID();
  const day = receivedAt.slice(0, 10);
  const time = receivedAt.slice(11, 23).replace(/[:.]/g, '');
  const key = `${PREFIX}${day}/${time}-${id}.json`;

  const body = JSON.stringify({
    schemaVersion: 1,
    id,
    receivedAt,
    count,
    ...clean,
  });

  await bucket.put(key, body, {
    httpMetadata: { contentType: JSON_TYPE },
  });

  return Response.json(
    { ok: true, id, receivedAt, accepted: count },
    { status: 201 }
  );
}

function validDate(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;

  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function validKey(key, allowStem = false) {
  if (typeof key !== 'string') return false;
  const match = KEY.exec(key);
  return Boolean(match) && validDate(match[1]) && (allowStem || Boolean(match[2]));
}

async function list(bucket, params) {
  const date = params.get('date');
  const cursor = params.get('cursor');
  const startAfter = params.get('startAfter');
  const limit = params.get('limit') ?? '100';

  if (date !== null && !validDate(date)) return fail(400, 'invalid_date');
  if (!/^(?:[1-9]\d{0,2}|1000)$/.test(limit)) return fail(400, 'invalid_limit');

  if (cursor !== null && (!cursor.trim() || startAfter !== null)) {
    return fail(400, 'invalid_cursor');
  }

  if (startAfter !== null && !validKey(startAfter, true)) {
    return fail(400, 'invalid_start_after');
  }

  const options = {
    prefix: date ? `${PREFIX}${date}/` : PREFIX,
    limit: Number(limit),
  };

  if (cursor) options.cursor = cursor;
  if (startAfter) options.startAfter = startAfter;

  const page = await bucket.list(options);

  return Response.json({
    objects: page.objects.map(({ key, size, uploaded, etag }) => ({
      key,
      size,
      uploaded,
      etag,
    })),
    truncated: page.truncated,
    cursor: page.truncated ? page.cursor : null,
  });
}

async function getObject(bucket, key) {
  if (!validKey(key)) return fail(400, 'invalid_key');

  const object = await bucket.get(key);
  if (!object) return fail(404, 'not_found');

  return new Response(object.body, {
    headers: { 'Content-Type': JSON_TYPE },
  });
}

async function route(request, env, { pathname, searchParams }) {
  const { method, headers } = request;

  if (pathname === '/health') {
    return method === 'GET'
      ? Response.json({ ok: true })
      : methodNotAllowed('GET');
  }

  const collection = pathname === '/v1/logs';

  if (!collection && pathname !== '/v1/logs/object') {
    return fail(404, 'not_found');
  }

  if (collection && method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  const ingestToken = env.INGEST_TOKEN?.trim();
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get('Authorization') || '')?.[1];

  if (collection && method === 'POST') {
    if (
      ingestToken &&
      !(await matches(ingestToken, headers.get('X-Ingest-Token')?.trim())) &&
      !(await matches(ingestToken, bearer))
    ) {
      return fail(401, 'unauthorized');
    }

    return ingest(request, env.LOG_BUCKET);
  }

  if (method !== 'GET') {
    return methodNotAllowed(collection ? 'GET, POST, OPTIONS' : 'GET');
  }

  // Pull always requires a distinct, non-empty server credential.
  const pullToken = env.PULL_API_TOKEN?.trim();

  if (!pullToken || (await matches(pullToken, ingestToken))) {
    return fail(503, 'pull_unavailable');
  }

  if (!(await matches(pullToken, bearer))) {
    return fail(401, 'unauthorized');
  }

  return collection
    ? list(env.LOG_BUCKET, searchParams)
    : getObject(env.LOG_BUCKET, searchParams.get('key'));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let response;

    try {
      response = await route(request, env, url);
    } catch {
      response = fail(503, 'unavailable');
    }

    response.headers.set('Cache-Control', 'no-store');

    if (url.pathname === '/v1/logs' && ['POST', 'OPTIONS'].includes(request.method)) {
      for (const [key, value] of Object.entries(CORS)) {
        response.headers.set(key, value);
      }
    }

    return response;
  },
};
