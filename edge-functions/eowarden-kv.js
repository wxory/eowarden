// EdgeOne Makers KV bridge for eowarden.
//
// Makers KV is only reachable from Edge Functions, while the eowarden API runs
// in Cloud Functions. When NW_STORAGE=kv, the Cloud Function sends signed
// requests to this route to read and update vault tables stored in KV.
//
// Each table is one KV value under `eowarden_t_<table>`: {"v":1,"rows":{pk:row}}.
// Commits carry row-level changes and are merged into the latest stored value,
// so concurrent requests that touch different rows do not overwrite each other.
//
// Bind the KV namespace to the project with the variable name NW_KV and set the
// same NW_KV_SECRET project variable that the Cloud Functions use.

const KEY_PREFIX = 'eowarden_t_';
const TABLE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_CLOCK_SKEW_MS = 120_000;
const MIN_SECRET_LENGTH = 32;

function jsonResponse(status, body) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function validTables(tables) {
  return Array.isArray(tables) && tables.length > 0 && tables.length <= 64
    && tables.every((table) => typeof table === 'string' && TABLE_NAME.test(table));
}

async function loadTables(kv, tables) {
  const values = await Promise.all(tables.map((table) => kv.get(KEY_PREFIX + table)));
  // Stored values are JSON written by this bridge; splice them in without re-parsing.
  const parts = tables.map((table, index) => JSON.stringify(table) + ':' + (values[index] || 'null'));
  return '{"tables":{' + parts.join(',') + '}}';
}

async function commitTable(kv, table, change) {
  const key = KEY_PREFIX + table;
  const raw = await kv.get(key);
  const stored = raw ? JSON.parse(raw) : null;
  const rows = stored && stored.rows && typeof stored.rows === 'object' ? stored.rows : {};
  for (const pk of Array.isArray(change.del) ? change.del : []) delete rows[pk];
  const put = change.put && typeof change.put === 'object' ? change.put : {};
  for (const pk of Object.keys(put)) rows[pk] = put[pk];
  await kv.put(key, JSON.stringify({ v: 1, rows }));
}

export async function handleKvBridgeRequest(request, env, kv) {
  const secret = env && env.NW_KV_SECRET;
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    return jsonResponse(404, { error: 'Not found' });
  }
  if (request.method !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return jsonResponse(503, { error: 'KV namespace binding NW_KV is missing' });
  }

  const timestamp = request.headers.get('X-NW-KV-Timestamp') || '';
  const signature = request.headers.get('X-NW-KV-Signature') || '';
  const body = await request.text();
  const sentAt = Number(timestamp);
  if (!/^\d{1,16}$/.test(timestamp) || Math.abs(Date.now() - sentAt) > MAX_CLOCK_SKEW_MS) {
    return jsonResponse(401, { error: 'Invalid request' });
  }
  const expected = await hmacHex(secret, timestamp + '\n' + body);
  if (!constantTimeEqual(signature, expected)) return jsonResponse(401, { error: 'Invalid request' });

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON' });
  }

  try {
    if (payload && payload.op === 'load' && validTables(payload.tables)) {
      return jsonResponse(200, await loadTables(kv, payload.tables));
    }
    if (payload && payload.op === 'commit' && payload.changes && typeof payload.changes === 'object') {
      const tables = Object.keys(payload.changes);
      if (!validTables(tables)) return jsonResponse(400, { error: 'Invalid table' });
      await Promise.all(tables.map((table) => commitTable(kv, table, payload.changes[table] || {})));
      return jsonResponse(200, { ok: true });
    }
  } catch {
    return jsonResponse(500, { error: 'KV operation failed' });
  }
  return jsonResponse(400, { error: 'Invalid operation' });
}

export function onRequest(context) {
  // The KV binding is a global variable named after the binding (NW_KV).
  const kv = typeof NW_KV === 'undefined' ? undefined : NW_KV;
  return handleKvBridgeRequest(context.request, context.env, kv);
}
