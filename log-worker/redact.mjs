const SENSITIVE = new Set([
  'authorization',
  'proxyauthorization',
  'auth',
  'cookie',
  'setcookie',
  'headers',
  'requestheaders',
  'apikey',
  'xapikey',
  'openrouterapikey',
  'typesafeapikey',
  'customapikey',
  'ollamaapikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'ingesttoken',
  'xingesttoken',
  'pullapitoken',
  'secret',
  'password',
  'privatekey',
  'endpoint',
  'ip',
  'ipaddress',
  'clientip',
  'remoteaddr',
  'cfconnectingip',
  'xforwardedfor',
  'xrealip',
]);

function redactString(text) {
  return text
    .replace(/\bsk-or-[a-z0-9_-]{8,}/gi, 'sk-or-[REDACTED]')
    .replace(/\b(?:sk|ts)[-_](?:(?:live|test|proj|key|v\d+)[-_]?)?[a-z0-9_-]{14,}/gi, 'sk-[REDACTED]')
    .replace(/\bBearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(https?:\/\/)[^\s/@<>"'?#]+@/gi, '$1[REDACTED]@')
    .replace(/(https?:\/\/[^\s<>"'?#]+)\?[^\s<>"']+/gi, '$1?[REDACTED]');
}

export function redactBatch({ logs, client = null, meta = null }) {
  // Scope aliases are shared only within this upload.
  const scopes = new Map();

  function visit(value, depth = 0) {
    if (depth > 12) return '[MaxDepth]';
    if (typeof value === 'string') return redactString(value);
    if (value === null || typeof value !== 'object') return value;

    if (Array.isArray(value)) {
      return value.map((item) => visit(item, depth + 1));
    }

    const out = {};

    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__') continue;

      // Match complete normalized names so token usage metrics survive.
      const name = key.toLowerCase().replace(/[-_]/g, '');

      if (SENSITIVE.has(name)) {
        out[key] = '[REDACTED]';
      } else if (name === 'scopekey' && typeof item === 'string' && item) {
        if (!scopes.has(item)) {
          scopes.set(item, `scope-${scopes.size + 1}`);
        }
        out[key] = scopes.get(item);
      } else {
        out[key] = visit(item, depth + 1);
      }
    }

    return out;
  }

  return {
    logs: logs.map((entry) => visit(entry)),
    client: visit(client),
    meta: visit(meta),
  };
}
